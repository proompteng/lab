package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/creack/pty"
	pb "github.com/proompteng/lab/services/nanoagent/internal/guestpb"
	"golang.org/x/sys/unix"
	"google.golang.org/grpc/codes"
)

const (
	maxTerminalSessions  = 4
	maxTerminalClients   = 4
	terminalBufferBytes  = 4 << 20
	terminalBufferChunks = 8192
	terminalIdleTimeout  = 2 * time.Hour
	terminalCleanupDelay = 2 * time.Second
	terminalQueueDepth   = 128
	terminalSessionEnv   = "TENGRI_TERMINAL_SESSION"
)

type terminalSessionView struct {
	ID             string    `json:"id"`
	CreationID     string    `json:"creationId"`
	Cwd            string    `json:"cwd"`
	CreatedAt      time.Time `json:"createdAt"`
	LastActivityAt time.Time `json:"lastActivityAt"`
	Attached       bool      `json:"attached"`
}

type terminalChunk struct {
	sequence uint32
	data     []byte
}

type terminalDelivery struct {
	messages   []*pb.TerminalOutput
	closeAfter bool
	status     codes.Code
	reason     string
}

type terminalWriter interface {
	Write(context.Context, *pb.TerminalOutput) error
	Close(codes.Code, string) error
	CloseNow() error
}

type terminalConnection struct {
	connection terminalWriter
	closed     atomic.Bool
	done       chan struct{}
	outbound   chan terminalDelivery
	token      string
}

func newTerminalConnection(connection terminalWriter, token string) *terminalConnection {
	result := &terminalConnection{
		connection: connection,
		done:       make(chan struct{}),
		outbound:   make(chan terminalDelivery, terminalQueueDepth),
		token:      token,
	}
	go result.writeLoop()
	return result
}

func (connection *terminalConnection) writeLoop() {
	for {
		select {
		case <-connection.done:
			return
		case delivery := <-connection.outbound:
			for _, message := range delivery.messages {
				if connection.closed.Load() {
					return
				}
				ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
				err := connection.connection.Write(ctx, message)
				cancel()
				if err != nil {
					connection.abort()
					return
				}
			}
			if delivery.closeAfter {
				connection.close(delivery.status, delivery.reason)
				return
			}
		}
	}
}

func (connection *terminalConnection) enqueue(messages ...*pb.TerminalOutput) bool {
	return connection.deliver(terminalDelivery{messages: messages})
}

func (connection *terminalConnection) closeAfter(status codes.Code, reason string, messages ...*pb.TerminalOutput) bool {
	return connection.deliver(terminalDelivery{messages: messages, closeAfter: true, status: status, reason: reason})
}

func (connection *terminalConnection) deliver(delivery terminalDelivery) bool {
	if connection.closed.Load() {
		return false
	}
	select {
	case <-connection.done:
		return false
	case connection.outbound <- delivery:
		return true
	default:
		connection.close(codes.ResourceExhausted, "Terminal client is too slow")
		return false
	}
}

func (connection *terminalConnection) close(status codes.Code, reason string) {
	if !connection.closed.CompareAndSwap(false, true) {
		return
	}
	close(connection.done)
	if connection.connection != nil {
		go func() { _ = connection.connection.Close(status, reason) }()
	}
}

func (connection *terminalConnection) abort() {
	if !connection.closed.CompareAndSwap(false, true) {
		return
	}
	close(connection.done)
	if connection.connection != nil {
		_ = connection.connection.CloseNow()
	}
}

type terminalSession struct {
	id                     string
	creationID             string
	cwd                    string
	createdAt              time.Time
	lastActivityAt         time.Time
	detachedAt             time.Time
	foregroundChangedAt    time.Time
	foregroundBusy         bool
	command                *exec.Cmd
	processSessionID       int
	processLeaderStartTime uint64
	processLeaderPIDFD     *os.File
	processLeaderPIDFDOnce sync.Once
	processCleanupOnce     sync.Once
	processCleanupDone     chan struct{}
	terminal               *os.File
	inputPermit            chan struct{}
	mu                     sync.Mutex
	ioMu                   sync.Mutex
	sequence               uint32
	bufferBytes            int
	buffer                 []terminalChunk
	connections            map[string]*terminalConnection
	closing                bool
	closed                 bool
	processExited          chan struct{}
	outputDrained          chan struct{}
}

type processIdentity struct {
	processID int
	sessionID int
	startTime uint64
}

type terminalManager struct {
	workspace workspace
	shell     string
	home      string
	mu        sync.RWMutex
	sessions  map[string]*terminalSession
	stop      chan struct{}
	stopOnce  sync.Once
	closed    bool

	procRoot        string
	killProcess     func(int, syscall.Signal) error
	signalProcess   func(string, processIdentity, syscall.Signal) error
	foregroundGroup func(*os.File) (int, error)
	cleanupDelay    time.Duration
}

func newTerminalManager(workspace workspace, shell string, home string) *terminalManager {
	shell = resolveTerminalShell(shell)
	home = strings.TrimSpace(home)
	if home == "" {
		home = workspace.root
	}
	manager := &terminalManager{
		workspace:     workspace,
		shell:         shell,
		home:          home,
		sessions:      make(map[string]*terminalSession),
		stop:          make(chan struct{}),
		procRoot:      "/proc",
		killProcess:   syscall.Kill,
		signalProcess: signalPinnedProcessIdentity,
		cleanupDelay:  terminalCleanupDelay,
	}
	go manager.reapIdle()
	return manager
}

func resolveTerminalShell(configured string) string {
	if shell := strings.TrimSpace(configured); shell != "" {
		if resolved, err := exec.LookPath(shell); err == nil {
			return resolved
		}
	}
	for _, candidate := range []string{"bash", "sh"} {
		if shell, err := exec.LookPath(candidate); err == nil {
			return shell
		}
	}
	return "/bin/sh"
}

func (manager *terminalManager) close() {
	manager.stopOnce.Do(func() {
		close(manager.stop)
		manager.mu.Lock()
		manager.closed = true
		sessions := make([]*terminalSession, 0, len(manager.sessions))
		for _, session := range manager.sessions {
			sessions = append(sessions, session)
		}
		manager.sessions = make(map[string]*terminalSession)
		manager.mu.Unlock()
		for _, session := range sessions {
			manager.terminateSession(session, "Nanoagent is shutting down")
		}
	})
}

func (manager *terminalManager) create(creationID, cwd string, columns, rows uint16) (terminalSessionView, bool, error) {
	manager.mu.Lock()
	defer manager.mu.Unlock()
	if manager.closed {
		return terminalSessionView{}, false, errors.New("terminal manager is closed")
	}
	if !validTerminalCreationID(creationID) {
		return terminalSessionView{}, false, errors.New("terminal creation ID is invalid")
	}
	for _, session := range manager.sessions {
		if session.creationID == creationID {
			return session.view(), false, nil
		}
	}
	if len(manager.sessions) >= maxTerminalSessions {
		return terminalSessionView{}, false, errors.New("at most four terminal sessions are allowed")
	}
	resolved, err := manager.workspace.resolveExisting(cwd)
	if err != nil {
		return terminalSessionView{}, false, err
	}
	info, err := os.Stat(resolved)
	if err != nil || !info.IsDir() {
		return terminalSessionView{}, false, errors.New("terminal cwd must be a directory")
	}
	columns = clampTerminalDimension(columns, 120, 20, 400)
	rows = clampTerminalDimension(rows, 32, 6, 200)
	id, err := randomToken(24)
	if err != nil {
		return terminalSessionView{}, false, fmt.Errorf("generate terminal session ID: %w", err)
	}
	command := exec.Command(manager.shell, "-l", "-i")
	command.Dir = resolved
	command.Env = childEnvironment(
		"HOME="+manager.home,
		"TERM=xterm-256color",
		"COLORTERM=truecolor",
		terminalSessionEnv+"="+id,
	)
	terminal, err := pty.StartWithSize(command, &pty.Winsize{Cols: columns, Rows: rows})
	if err != nil {
		return terminalSessionView{}, false, err
	}
	processLeaderPIDFD, err := pinProcessIdentity(command.Process.Pid)
	if err != nil {
		_ = terminal.Close()
		_ = command.Process.Kill()
		_ = command.Wait()
		return terminalSessionView{}, false, fmt.Errorf("pin terminal process identity: %w", err)
	}
	procRoot := manager.procRoot
	if procRoot == "" {
		procRoot = "/proc"
	}
	processLeaderStartTime, startTimeErr := processStartTime(procRoot, command.Process.Pid)
	if startTimeErr != nil && processLeaderPIDFD != nil {
		_ = processLeaderPIDFD.Close()
		_ = terminal.Close()
		_ = command.Process.Kill()
		_ = command.Wait()
		return terminalSessionView{}, false, fmt.Errorf("read terminal process identity: %w", startTimeErr)
	}
	now := time.Now().UTC()
	session := &terminalSession{
		id:                     id,
		creationID:             creationID,
		cwd:                    manager.workspace.displayPath(resolved),
		createdAt:              now,
		lastActivityAt:         now,
		command:                command,
		processSessionID:       command.Process.Pid,
		processLeaderStartTime: processLeaderStartTime,
		processLeaderPIDFD:     processLeaderPIDFD,
		processCleanupDone:     make(chan struct{}),
		terminal:               terminal,
		connections:            make(map[string]*terminalConnection),
		processExited:          make(chan struct{}),
		outputDrained:          make(chan struct{}),
	}
	preparedTerminal, err := prepareTerminal(terminal)
	if err != nil {
		session.releaseProcessIdentity()
		_ = terminal.Close()
		_ = command.Process.Kill()
		_ = command.Wait()
		return terminalSessionView{}, false, fmt.Errorf("set terminal nonblocking: %w", err)
	}
	session.terminal = preparedTerminal
	manager.sessions[id] = session
	go manager.readOutput(session)
	go manager.waitForExit(session)
	return session.view(), true, nil
}

func (manager *terminalManager) list() []terminalSessionView {
	manager.mu.RLock()
	defer manager.mu.RUnlock()
	result := make([]terminalSessionView, 0, len(manager.sessions))
	for _, session := range manager.sessions {
		result = append(result, session.view())
	}
	sort.Slice(result, func(left, right int) bool {
		return result[left].CreatedAt.Before(result[right].CreatedAt) ||
			(result[left].CreatedAt.Equal(result[right].CreatedAt) && result[left].ID < result[right].ID)
	})
	return result
}

func (manager *terminalManager) get(id string) (*terminalSession, bool) {
	manager.mu.RLock()
	defer manager.mu.RUnlock()
	session, found := manager.sessions[id]
	return session, found
}

func (manager *terminalManager) terminate(id string) bool {
	manager.mu.Lock()
	session, found := manager.sessions[id]
	if found {
		delete(manager.sessions, id)
	}
	manager.mu.Unlock()
	if found {
		manager.terminateSession(session, "Terminal session terminated")
	}
	return found
}

func (manager *terminalManager) terminateSession(session *terminalSession, reason string) {
	session.mu.Lock()
	if session.closed || session.closing {
		session.mu.Unlock()
		return
	}
	session.closed = true
	connections := make([]*terminalConnection, 0, len(session.connections))
	for _, connection := range session.connections {
		connections = append(connections, connection)
	}
	session.connections = make(map[string]*terminalConnection)
	session.mu.Unlock()
	for _, connection := range connections {
		connection.close(codes.OK, reason)
	}
	manager.cleanupProcessSession(session)
	session.closeTerminal()
}

func (manager *terminalManager) cleanupProcessSession(session *terminalSession) <-chan struct{} {
	session.processCleanupOnce.Do(func() {
		if session.processCleanupDone == nil {
			session.processCleanupDone = make(chan struct{})
		}
		manager.startProcessSessionCleanup(session)
	})
	return session.processCleanupDone
}

func (manager *terminalManager) startProcessSessionCleanup(session *terminalSession) {
	finish := func() {
		close(session.processCleanupDone)
	}
	sessionID := session.processSessionID
	if sessionID <= 0 && session.command != nil && session.command.Process != nil {
		sessionID = session.command.Process.Pid
	}
	if sessionID <= 0 {
		finish()
		return
	}
	if session.processLeaderStartTime == 0 {
		manager.startProcessGroupCleanup(sessionID, finish)
		return
	}

	procRoot := manager.procRoot
	if procRoot == "" {
		procRoot = "/proc"
	}
	signalProcess := manager.signalProcess
	if signalProcess == nil {
		signalProcess = signalPinnedProcessIdentity
	}
	processes, err := originalProcessSession(
		procRoot,
		sessionID,
		session.processLeaderStartTime,
		session.id,
		nil,
	)
	if err != nil || len(processes) == 0 {
		finish()
		return
	}
	_ = signalProcessIdentities(processes, syscall.SIGTERM, func(identity processIdentity, signal syscall.Signal) error {
		return signalProcess(procRoot, identity, signal)
	})

	delay := manager.cleanupDelay
	if delay <= 0 {
		delay = terminalCleanupDelay
	}
	go func() {
		timer := time.NewTimer(delay)
		defer timer.Stop()
		<-timer.C
		remaining, err := originalProcessSession(
			procRoot,
			sessionID,
			session.processLeaderStartTime,
			session.id,
			processes,
		)
		if err == nil {
			_ = signalProcessIdentities(remaining, syscall.SIGKILL, func(identity processIdentity, signal syscall.Signal) error {
				return signalProcess(procRoot, identity, signal)
			})
		}
		finish()
	}()
}

func (manager *terminalManager) startProcessGroupCleanup(sessionID int, finish func()) {
	killProcess := manager.killProcess
	if killProcess == nil {
		killProcess = syscall.Kill
	}
	_ = killProcess(-sessionID, syscall.SIGTERM)
	delay := manager.cleanupDelay
	if delay <= 0 {
		delay = terminalCleanupDelay
	}
	go func() {
		timer := time.NewTimer(delay)
		defer timer.Stop()
		<-timer.C
		_ = killProcess(-sessionID, syscall.SIGKILL)
		finish()
	}()
}

func (session *terminalSession) releaseProcessIdentity() {
	session.processLeaderPIDFDOnce.Do(func() {
		if session.processLeaderPIDFD != nil {
			_ = session.processLeaderPIDFD.Close()
		}
	})
}

func (manager *terminalManager) readOutput(session *terminalSession) {
	defer close(session.outputDrained)
	buffer := make([]byte, 32<<10)
	for {
		read, err := session.terminal.Read(buffer)
		if read > 0 {
			payload := append([]byte(nil), buffer[:read]...)
			session.append(payload)
		}
		if err != nil {
			return
		}
	}
}

func (manager *terminalManager) waitForExit(session *terminalSession) {
	if session.processLeaderPIDFD != nil {
		defer session.releaseProcessIdentity()
		if err := waitForPinnedProcessExit(session.processLeaderPIDFD); err == nil {
			close(session.processExited)
			manager.beginProcessExit(session)
			<-manager.cleanupProcessSession(session)
			manager.drainTerminalOutput(session)
			session.closeTerminal()
			err = session.command.Wait()
			manager.finishExitedSession(session, terminalExitPayload(err))
			return
		}
	}

	err := session.command.Wait()
	close(session.processExited)
	manager.drainTerminalOutput(session)
	manager.finishExitedSession(session, terminalExitPayload(err))
}

func (manager *terminalManager) drainTerminalOutput(session *terminalSession) {
	select {
	case <-session.outputDrained:
	case <-time.After(2 * time.Second):
		session.closeTerminal()
		select {
		case <-session.outputDrained:
		case <-time.After(250 * time.Millisecond):
		}
	}
}

func terminalExitPayload(err error) *pb.TerminalOutput {
	exitCode := 0
	if err != nil {
		var exitError *exec.ExitError
		if errors.As(err, &exitError) {
			exitCode = exitError.ExitCode()
		} else {
			exitCode = -1
		}
	}
	return &pb.TerminalOutput{Event: &pb.TerminalOutput_ExitCode{ExitCode: int32(exitCode)}}
}

func (manager *terminalManager) beginProcessExit(session *terminalSession) {
	manager.mu.Lock()
	if manager.sessions[session.id] == session {
		delete(manager.sessions, session.id)
	}
	manager.mu.Unlock()

	session.mu.Lock()
	session.closing = true
	session.mu.Unlock()
}

func (manager *terminalManager) finishExitedSession(session *terminalSession, exitPayload *pb.TerminalOutput) {
	manager.beginProcessExit(session)
	session.mu.Lock()
	if session.closed {
		session.mu.Unlock()
		session.closeTerminal()
		return
	}
	session.closing = true
	session.closed = true
	connections := make([]*terminalConnection, 0, len(session.connections))
	for _, connection := range session.connections {
		connections = append(connections, connection)
	}
	session.connections = make(map[string]*terminalConnection)
	session.mu.Unlock()
	manager.cleanupProcessSession(session)
	session.closeTerminal()
	for _, connection := range connections {
		connection.closeAfter(
			codes.OK,
			"Terminal session exited",
			exitPayload,
		)
	}
}

func (manager *terminalManager) remove(id string) {
	manager.mu.Lock()
	session, found := manager.sessions[id]
	if found {
		delete(manager.sessions, id)
	}
	manager.mu.Unlock()
	if found {
		manager.terminateSession(session, "Terminal session exited")
	}
}

func (manager *terminalManager) reapIdle() {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-manager.stop:
			return
		case now := <-ticker.C:
			manager.reapIdleAt(now.UTC())
		}
	}
}

func (manager *terminalManager) foregroundProcessGroupFn() func(*os.File) (int, error) {
	if manager.foregroundGroup != nil {
		return manager.foregroundGroup
	}
	return terminalForegroundProcessGroup
}

func (session *terminalSession) foregroundState(
	now time.Time,
	probe func(*os.File) (int, error),
) (working bool, changedAt time.Time, unknown bool) {
	session.mu.Lock()
	if session.closed || session.closing {
		changed := session.foregroundChangedAt
		session.mu.Unlock()
		return false, changed, false
	}
	terminal := session.terminal
	leaderGroup := session.processSessionID
	session.mu.Unlock()

	session.ioMu.Lock()
	session.mu.Lock()
	if session.closed || session.closing {
		changed := session.foregroundChangedAt
		session.mu.Unlock()
		session.ioMu.Unlock()
		return false, changed, false
	}
	session.mu.Unlock()
	processGroup, err := probe(terminal)
	session.ioMu.Unlock()

	if err != nil {
		select {
		case <-session.processExited:
			session.mu.Lock()
			changed := session.foregroundChangedAt
			session.mu.Unlock()
			return false, changed, false
		default:
			return false, time.Time{}, true
		}
	}
	busy := leaderGroup > 0 && processGroup > 0 && processGroup != leaderGroup
	session.mu.Lock()
	if busy {
		session.foregroundBusy = true
		session.foregroundChangedAt = now
	} else if session.foregroundBusy {
		session.foregroundBusy = false
		session.foregroundChangedAt = now
	}
	changed := session.foregroundChangedAt
	session.mu.Unlock()
	return busy, changed, false
}

func (manager *terminalManager) activitySnapshot(now time.Time) (working bool, idleFor time.Duration, hasWork bool, unknown bool) {
	probe := manager.foregroundProcessGroupFn()
	for _, session := range manager.listSessionsForReap() {
		busy, changedAt, sessionUnknown := session.foregroundState(now, probe)
		if sessionUnknown {
			return false, 0, false, true
		}
		if busy {
			return true, 0, true, false
		}
		if !changedAt.IsZero() {
			idle := now.Sub(changedAt)
			if idle < 0 {
				idle = 0
			}
			if !hasWork || idle < idleFor {
				idleFor = idle
				hasWork = true
			}
		}
	}
	return false, idleFor, hasWork, false
}

func (manager *terminalManager) reapIdleAt(now time.Time) {
	probe := manager.foregroundProcessGroupFn()
	for _, session := range manager.listSessionsForReap() {
		busy, changedAt, sessionUnknown := session.foregroundState(now, probe)
		if busy || sessionUnknown {
			continue
		}
		session.mu.Lock()
		if session.closed || session.closing || len(session.connections) > 0 {
			session.mu.Unlock()
			continue
		}
		idleSince := session.lastActivityAt
		if session.detachedAt.After(idleSince) {
			idleSince = session.detachedAt
		}
		if changedAt.After(idleSince) {
			idleSince = changedAt
		}
		shouldReap := now.Sub(idleSince) >= terminalIdleTimeout
		if shouldReap {
			// Claim closing and closed under session.mu so neither a concurrent attach
			// nor a second termination can race with reap, then clean up the PTY and processes.
			session.closing = true
			session.closed = true
		}
		session.mu.Unlock()
		if shouldReap {
			manager.mu.Lock()
			if manager.sessions[session.id] == session {
				delete(manager.sessions, session.id)
			}
			manager.mu.Unlock()
			manager.cleanupProcessSession(session)
			session.closeTerminal()
		}
	}
}

func (manager *terminalManager) listSessionsForReap() []*terminalSession {
	manager.mu.RLock()
	defer manager.mu.RUnlock()
	result := make([]*terminalSession, 0, len(manager.sessions))
	for _, session := range manager.sessions {
		result = append(result, session)
	}
	return result
}

func (session *terminalSession) view() terminalSessionView {
	session.mu.Lock()
	defer session.mu.Unlock()
	return terminalSessionView{
		ID:             session.id,
		CreationID:     session.creationID,
		Cwd:            session.cwd,
		CreatedAt:      session.createdAt,
		LastActivityAt: session.lastActivityAt,
		Attached:       len(session.connections) > 0,
	}
}

func (session *terminalSession) append(payload []byte) {
	session.mu.Lock()
	if session.closed {
		session.mu.Unlock()
		return
	}
	session.sequence++
	chunk := terminalChunk{sequence: session.sequence, data: payload}
	session.buffer = append(session.buffer, chunk)
	session.bufferBytes += len(payload)
	for (session.bufferBytes > terminalBufferBytes || len(session.buffer) > terminalBufferChunks) &&
		len(session.buffer) > 1 {
		session.bufferBytes -= len(session.buffer[0].data)
		session.buffer = session.buffer[1:]
	}
	session.lastActivityAt = time.Now().UTC()
	connections := make([]*terminalConnection, 0, len(session.connections))
	for _, connection := range session.connections {
		connections = append(connections, connection)
	}
	session.mu.Unlock()
	frame := terminalOutput(chunk)
	for _, connection := range connections {
		connection.enqueue(frame)
	}
}

func (session *terminalSession) attach(connection terminalWriter, token string, since uint32) (*terminalConnection, error) {
	if err := validateReconnectToken(token); err != nil {
		return nil, err
	}
	if token == "" {
		generated, err := randomToken(24)
		if err != nil {
			return nil, fmt.Errorf("generate terminal reconnect token: %w", err)
		}
		token = generated
	}
	attached := newTerminalConnection(connection, token)
	session.mu.Lock()
	if session.closed || session.closing {
		session.mu.Unlock()
		attached.close(codes.OK, "Terminal session is closed")
		return nil, errors.New("terminal session is closed")
	}
	previous := session.connections[token]
	if previous == nil && len(session.connections) >= maxTerminalClients {
		session.mu.Unlock()
		attached.close(codes.ResourceExhausted, "Too many terminal clients")
		return nil, errors.New("at most four clients may attach to a terminal session")
	}
	session.connections[token] = attached
	session.detachedAt = time.Time{}
	session.lastActivityAt = time.Now().UTC()
	bufferStart := session.bufferStart()
	bufferEnd := session.sequence
	messages := []*pb.TerminalOutput{{Event: &pb.TerminalOutput_Ready{Ready: &pb.TerminalReady{SessionId: session.id, Token: token, BufferStart: bufferStart, BufferEnd: bufferEnd}}}}
	resetReason := terminalReplayResetReason(since, bufferStart, bufferEnd)
	if resetReason != "" {
		messages = append(messages, &pb.TerminalOutput{Event: &pb.TerminalOutput_Reset_{Reset_: &pb.TerminalReset{Reason: resetReason, BufferStart: bufferStart, BufferEnd: bufferEnd}}})
		since = 0
	}
	for _, chunk := range session.buffer {
		if chunk.sequence > since {
			messages = append(messages, terminalOutput(chunk))
		}
	}
	if !attached.enqueue(messages...) {
		delete(session.connections, token)
		session.mu.Unlock()
		return nil, errors.New("terminal connection could not be initialized")
	}
	session.mu.Unlock()
	if previous != nil {
		previous.close(codes.OK, "Reconnected")
	}
	return attached, nil
}

func terminalReplayResetReason(since, bufferStart, bufferEnd uint32) string {
	if since > bufferEnd {
		return "invalid_cursor"
	}
	if since > 0 && since < bufferStart && bufferStart-since > 1 {
		return "buffer_miss"
	}
	return ""
}

func (session *terminalSession) detach(connection *terminalConnection) {
	session.mu.Lock()
	defer session.mu.Unlock()
	if session.connections[connection.token] == connection {
		delete(session.connections, connection.token)
		if len(session.connections) == 0 {
			session.detachedAt = time.Now().UTC()
		}
	}
}

func (session *terminalSession) bufferStart() uint32 {
	if len(session.buffer) == 0 {
		return session.sequence + 1
	}
	return session.buffer[0].sequence
}

func (session *terminalSession) input(payload []byte) {
	_ = session.inputContext(context.Background(), payload)
}

func (session *terminalSession) inputContext(ctx context.Context, payload []byte) error {
	if len(payload) == 0 {
		return nil
	}
	session.mu.Lock()
	if session.closed || session.closing {
		session.mu.Unlock()
		return nil
	}
	session.lastActivityAt = time.Now().UTC()
	terminal := session.terminal
	if session.inputPermit == nil {
		session.inputPermit = make(chan struct{}, 1)
		session.inputPermit <- struct{}{}
	}
	permit := session.inputPermit
	session.mu.Unlock()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-permit:
	}
	defer func() { permit <- struct{}{} }()
	if err := ctx.Err(); err != nil {
		return err
	}
	// Keep terminal writes outside ioMu so closeTerminal can interrupt a
	// blocked PTY write during session shutdown. os.File permits concurrent
	// use of Write and Close; the control operations below still serialize
	// their descriptor access with Close.
	interrupted := make(chan struct{})
	stop := context.AfterFunc(ctx, func() {
		_ = terminal.SetWriteDeadline(time.Now())
		close(interrupted)
	})
	_, err := terminal.Write(payload)
	if !stop() {
		<-interrupted
	}
	_ = terminal.SetWriteDeadline(time.Time{})
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return err
}

func (session *terminalSession) resize(columns, rows uint16) {
	columns = clampTerminalDimension(columns, 120, 20, 400)
	rows = clampTerminalDimension(rows, 32, 6, 200)
	session.mu.Lock()
	if session.closed || session.closing {
		session.mu.Unlock()
		return
	}
	terminal := session.terminal
	session.mu.Unlock()
	session.ioMu.Lock()
	defer session.ioMu.Unlock()
	_ = setTerminalSize(terminal, columns, rows)
}

func (session *terminalSession) signal(name string) error {
	signal, err := terminalSignal(name)
	if err != nil {
		return err
	}
	session.mu.Lock()
	if session.closed || session.closing || session.command.Process == nil {
		session.mu.Unlock()
		return errors.New("terminal session is closed")
	}
	process := session.command.Process
	terminal := session.terminal
	session.lastActivityAt = time.Now().UTC()
	session.mu.Unlock()
	session.ioMu.Lock()
	defer session.ioMu.Unlock()
	err = signalTerminalForeground(terminal, process.Pid, signal, terminalForegroundProcessGroup, syscall.Kill)
	if err != nil && !errors.Is(err, syscall.ESRCH) {
		if fallbackErr := process.Signal(signal); fallbackErr != nil {
			return fmt.Errorf("signal terminal process: %w", fallbackErr)
		}
	}
	return nil
}

func (session *terminalSession) closeTerminal() {
	session.ioMu.Lock()
	defer session.ioMu.Unlock()
	_ = session.terminal.Close()
}

func prepareTerminal(terminal *os.File) (*os.File, error) {
	if terminal == nil {
		return nil, errors.New("terminal is nil")
	}
	connection, err := terminal.SyscallConn()
	if err != nil {
		return nil, fmt.Errorf("open terminal syscall connection: %w", err)
	}
	var duplicateFD int
	var controlErr error
	if err := connection.Control(func(fd uintptr) {
		duplicateFD, controlErr = unix.FcntlInt(fd, unix.F_DUPFD_CLOEXEC, 0)
	}); err != nil {
		return nil, fmt.Errorf("control terminal descriptor: %w", err)
	}
	if controlErr != nil {
		return nil, fmt.Errorf("duplicate terminal descriptor: %w", controlErr)
	}
	if err := unix.SetNonblock(duplicateFD, true); err != nil {
		_ = unix.Close(duplicateFD)
		return nil, fmt.Errorf("set terminal descriptor nonblocking: %w", err)
	}
	prepared := os.NewFile(uintptr(duplicateFD), terminal.Name())
	if prepared == nil {
		_ = unix.Close(duplicateFD)
		return nil, errors.New("wrap terminal descriptor")
	}
	if err := terminal.Close(); err != nil {
		_ = prepared.Close()
		return nil, fmt.Errorf("close original terminal descriptor: %w", err)
	}
	return prepared, nil
}

func setTerminalSize(terminal *os.File, columns, rows uint16) error {
	if terminal == nil {
		return errors.New("terminal is nil")
	}
	connection, err := terminal.SyscallConn()
	if err != nil {
		return fmt.Errorf("open terminal syscall connection: %w", err)
	}
	var controlErr error
	if err := connection.Control(func(fd uintptr) {
		controlErr = unix.IoctlSetWinsize(int(fd), unix.TIOCSWINSZ, &unix.Winsize{
			Row: rows,
			Col: columns,
		})
	}); err != nil {
		return fmt.Errorf("control terminal descriptor: %w", err)
	}
	if controlErr != nil {
		return fmt.Errorf("set terminal size: %w", controlErr)
	}
	return nil
}

func signalTerminalForeground(
	terminal *os.File,
	fallbackProcessGroup int,
	signal syscall.Signal,
	foregroundProcessGroup func(*os.File) (int, error),
	kill func(int, syscall.Signal) error,
) error {
	processGroup, err := foregroundProcessGroup(terminal)
	if err == nil {
		err = kill(-processGroup, signal)
		if errors.Is(err, syscall.ESRCH) {
			return nil
		}
		return err
	}
	return kill(-fallbackProcessGroup, signal)
}

func terminalForegroundProcessGroup(terminal *os.File) (int, error) {
	if terminal == nil {
		return 0, errors.New("terminal is nil")
	}
	connection, err := terminal.SyscallConn()
	if err != nil {
		return 0, fmt.Errorf("open terminal syscall connection: %w", err)
	}
	var processGroup int
	var controlErr error
	if err := connection.Control(func(fd uintptr) {
		processGroup, controlErr = unix.IoctlGetInt(int(fd), unix.TIOCGPGRP)
	}); err != nil {
		return 0, fmt.Errorf("control terminal descriptor: %w", err)
	}
	if controlErr != nil {
		return 0, fmt.Errorf("read terminal foreground process group: %w", controlErr)
	}
	if processGroup <= 0 {
		return 0, errors.New("terminal has no foreground process group")
	}
	return processGroup, nil
}

func processIDsInSession(procRoot string, sessionID int) ([]int, error) {
	identities, err := processIdentitiesInSession(procRoot, sessionID)
	if err != nil {
		return nil, err
	}
	processIDs := make([]int, 0, len(identities))
	for _, identity := range identities {
		processIDs = append(processIDs, identity.processID)
	}
	return processIDs, nil
}

func originalProcessSession(
	procRoot string,
	sessionID int,
	leaderStartTime uint64,
	terminalSessionID string,
	known []processIdentity,
) ([]processIdentity, error) {
	if sessionID <= 0 || leaderStartTime == 0 || terminalSessionID == "" {
		return nil, errors.New("terminal process identity is unavailable")
	}
	identities, err := processIdentitiesInSession(procRoot, sessionID)
	if err != nil {
		return nil, err
	}
	authenticated := false
	for _, identity := range identities {
		if identity.processID == sessionID && identity.startTime != leaderStartTime {
			return nil, errors.New("terminal process session ID was reused")
		}
		if identity.processID == sessionID ||
			processHasTerminalSessionID(procRoot, identity.processID, terminalSessionID) ||
			containsProcessIdentity(known, identity) {
			authenticated = true
		}
	}
	if !authenticated {
		return nil, nil
	}
	// A Linux session ID remains attached to every member of that session. Once any original member authenticates
	// the session, include every member: descendants may legitimately replace or sanitize their environment.
	return identities, nil
}

func containsProcessIdentity(identities []processIdentity, candidate processIdentity) bool {
	for _, identity := range identities {
		if identity.processID == candidate.processID &&
			identity.sessionID == candidate.sessionID &&
			identity.startTime == candidate.startTime {
			return true
		}
	}
	return false
}

func processHasTerminalSessionID(procRoot string, processID int, terminalSessionID string) bool {
	contents, err := os.ReadFile(filepath.Join(procRoot, strconv.Itoa(processID), "environ"))
	if err != nil {
		return false
	}
	want := terminalSessionEnv + "=" + terminalSessionID
	for _, entry := range strings.Split(string(contents), "\x00") {
		if entry == want {
			return true
		}
	}
	return false
}

func processIdentitiesInSession(procRoot string, sessionID int) ([]processIdentity, error) {
	entries, err := os.ReadDir(procRoot)
	if err != nil {
		return nil, err
	}
	identities := make([]processIdentity, 0)
	for _, entry := range entries {
		processID, err := strconv.Atoi(entry.Name())
		if err != nil || processID <= 0 {
			continue
		}
		identity, err := readProcessIdentity(procRoot, processID)
		if err != nil {
			continue
		}
		if identity.sessionID == sessionID {
			identities = append(identities, identity)
		}
	}
	sort.Slice(identities, func(left, right int) bool {
		return identities[left].processID < identities[right].processID
	})
	return identities, nil
}

func processStartTime(procRoot string, processID int) (uint64, error) {
	identity, err := readProcessIdentity(procRoot, processID)
	if err != nil {
		return 0, err
	}
	return identity.startTime, nil
}

func readProcessIdentity(procRoot string, processID int) (processIdentity, error) {
	contents, err := os.ReadFile(filepath.Join(procRoot, strconv.Itoa(processID), "stat"))
	if err != nil {
		return processIdentity{}, err
	}
	sessionID, startTime, err := parseProcIdentity(contents)
	if err != nil {
		return processIdentity{}, err
	}
	return processIdentity{processID: processID, sessionID: sessionID, startTime: startTime}, nil
}

func parseProcIdentity(contents []byte) (int, uint64, error) {
	closingParenthesis := strings.LastIndexByte(string(contents), ')')
	if closingParenthesis < 0 || closingParenthesis+1 >= len(contents) {
		return 0, 0, errors.New("invalid proc stat command field")
	}
	fields := strings.Fields(string(contents[closingParenthesis+1:]))
	if len(fields) < 20 {
		return 0, 0, errors.New("invalid proc stat process fields")
	}
	sessionID, err := strconv.Atoi(fields[3])
	if err != nil || sessionID <= 0 {
		return 0, 0, errors.New("invalid proc stat session ID")
	}
	startTime, err := strconv.ParseUint(fields[19], 10, 64)
	if err != nil || startTime == 0 {
		return 0, 0, errors.New("invalid proc stat start time")
	}
	return sessionID, startTime, nil
}

func signalProcessIdentities(
	identities []processIdentity,
	signal syscall.Signal,
	signalProcess func(processIdentity, syscall.Signal) error,
) error {
	var firstError error
	for _, identity := range identities {
		if identity.processID == identity.sessionID {
			continue
		}
		if err := signalProcess(identity, signal); err != nil && firstError == nil {
			firstError = err
		}
	}
	for _, identity := range identities {
		if identity.processID != identity.sessionID {
			continue
		}
		if err := signalProcess(identity, signal); err != nil && firstError == nil {
			firstError = err
		}
	}
	return firstError
}

func signalProcessIdentity(
	procRoot string,
	identity processIdentity,
	signal syscall.Signal,
	kill func(int, syscall.Signal) error,
) error {
	current, err := readProcessIdentity(procRoot, identity.processID)
	if err != nil || current.sessionID != identity.sessionID || current.startTime != identity.startTime {
		return nil
	}
	if err := kill(identity.processID, signal); err != nil && !errors.Is(err, syscall.ESRCH) {
		return err
	}
	return nil
}

func terminalSignal(name string) (syscall.Signal, error) {
	switch name {
	case "hangup":
		return syscall.SIGHUP, nil
	case "interrupt":
		return syscall.SIGINT, nil
	case "quit":
		return syscall.SIGQUIT, nil
	case "terminate":
		return syscall.SIGTERM, nil
	default:
		return 0, errors.New("unsupported terminal signal")
	}
}

func terminalOutput(chunk terminalChunk) *pb.TerminalOutput {
	return &pb.TerminalOutput{Event: &pb.TerminalOutput_Output{Output: &pb.TerminalData{Sequence: chunk.sequence, Data: chunk.data}}}
}

func clampTerminalDimension(value, fallback, minimum, maximum uint16) uint16 {
	if value == 0 {
		value = fallback
	}
	if value < minimum {
		return minimum
	}
	if value > maximum {
		return maximum
	}
	return value
}

func validTerminalCreationID(value string) bool {
	if len(value) < 16 || len(value) > 128 {
		return false
	}
	for _, character := range value {
		if (character >= 'a' && character <= 'z') ||
			(character >= 'A' && character <= 'Z') ||
			(character >= '0' && character <= '9') ||
			character == '-' || character == '_' {
			continue
		}
		return false
	}
	return true
}

func randomToken(length int) (string, error) {
	if length < 16 {
		return "", errors.New("secure token length must be at least 16 characters")
	}
	bytes := make([]byte, length)
	if _, err := rand.Read(bytes); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(bytes)[:length], nil
}

func validateReconnectToken(token string) error {
	if token == "" {
		return nil
	}
	if len(token) < 16 || len(token) > 128 {
		return errors.New("terminal reconnect token has an invalid length")
	}
	for _, character := range token {
		if (character >= 'a' && character <= 'z') || (character >= 'A' && character <= 'Z') ||
			(character >= '0' && character <= '9') || character == '-' || character == '_' {
			continue
		}
		return errors.New("terminal reconnect token contains invalid characters")
	}
	return nil
}
