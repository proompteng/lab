package main

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/creack/pty"
	pb "github.com/proompteng/lab/services/nanoagent/internal/guestpb"
	"golang.org/x/sys/unix"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func TestTerminalAppendPreservesOutputWhileSessionIsClosing(t *testing.T) {
	t.Parallel()
	session := &terminalSession{
		closing:     true,
		connections: make(map[string]*terminalConnection),
	}
	session.append([]byte("final output"))
	if len(session.buffer) != 1 || string(session.buffer[0].data) != "final output" {
		t.Fatalf("closing terminal buffer = %#v, want final output", session.buffer)
	}
}

func TestTerminalManagerEnforcesFourSessionLimit(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	workspace, err := newWorkspace(root)
	if err != nil {
		t.Fatalf("newWorkspace() error = %v", err)
	}
	// Capacity admission depends only on manager state; do not make it depend on concurrent PTY allocation.
	manager := &terminalManager{workspace: workspace, sessions: make(map[string]*terminalSession)}
	for index := 0; index < maxTerminalSessions; index++ {
		id := fmt.Sprintf("terminal-session-%02d", index)
		manager.sessions[id] = &terminalSession{id: id}
	}
	if _, _, err := manager.create("terminal-creation-overflow", "/workspace", 80, 24); err == nil || !strings.Contains(err.Error(), "four") {
		t.Fatalf("fifth terminal error = %v", err)
	}
}

func TestTerminalManagerReturnsIdempotentSessionBeforeEnforcingCapacity(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	workspace, err := newWorkspace(root)
	if err != nil {
		t.Fatalf("newWorkspace() error = %v", err)
	}
	// Idempotent lookup must win before any filesystem or PTY work is attempted.
	manager := &terminalManager{workspace: workspace, sessions: make(map[string]*terminalSession)}
	stable := &terminalSession{
		id:          "terminal-session-stable",
		creationID:  "terminal-creation-stable",
		cwd:         "/workspace",
		connections: make(map[string]*terminalConnection),
	}
	manager.sessions[stable.id] = stable
	for index := 1; index < maxTerminalSessions; index++ {
		id := fmt.Sprintf("terminal-session-%02d", index)
		manager.sessions[id] = &terminalSession{id: id}
	}
	replayed, replayCreated, err := manager.create("terminal-creation-stable", "/workspace/different", 200, 50)
	if err != nil {
		t.Fatalf("replay terminal creation: %v", err)
	}
	want := stable.view()
	if replayed.ID != want.ID || replayed.CreationID != want.CreationID {
		t.Fatalf("idempotent create = %#v, want %#v", replayed, want)
	}
	if replayCreated {
		t.Fatal("idempotent terminal replay was reported as a new creation")
	}
}

func TestTerminalManagerFallsBackToAvailablePOSIXShell(t *testing.T) {
	directory := t.TempDir()
	shell := filepath.Join(directory, "sh")
	if err := os.WriteFile(shell, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatalf("write shell fixture: %v", err)
	}
	t.Setenv("PATH", directory)

	if resolved := resolveTerminalShell(filepath.Join(directory, "missing-bash")); resolved != shell {
		t.Fatalf("resolveTerminalShell() = %q, want %q", resolved, shell)
	}
}

func TestTerminalReplayResetReasonPreservesContiguousCursor(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name        string
		since       uint32
		bufferStart uint32
		bufferEnd   uint32
		want        string
	}{
		{name: "initial replay", since: 0, bufferStart: 7, bufferEnd: 9},
		{name: "contiguous cursor", since: 6, bufferStart: 7, bufferEnd: 9},
		{name: "retained cursor", since: 7, bufferStart: 7, bufferEnd: 9},
		{name: "buffer gap", since: 5, bufferStart: 7, bufferEnd: 9, want: "buffer_miss"},
		{name: "future cursor", since: 10, bufferStart: 7, bufferEnd: 9, want: "invalid_cursor"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			t.Parallel()
			if actual := terminalReplayResetReason(test.since, test.bufferStart, test.bufferEnd); actual != test.want {
				t.Fatalf("terminalReplayResetReason() = %q, want %q", actual, test.want)
			}
		})
	}
}

func TestCreateTerminalCanBeReconciledAfterRequestCancellation(t *testing.T) {
	workspace, err := newWorkspace(t.TempDir())
	if err != nil {
		t.Fatalf("newWorkspace() error = %v", err)
	}
	manager := newTerminalManager(workspace, "/bin/sh", workspace.root)
	t.Cleanup(manager.close)
	server := &apiServer{terminals: manager}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, callErr := (&guestRPCServer{api: server}).CreateTerminal(ctx, &pb.TerminalCreate{CreationId: "terminal-creation-cancelled", Cwd: "/workspace", Columns: 80, Rows: 24})
	if status.Code(callErr) != codes.Canceled {
		t.Fatalf("canceled creation = %v", callErr)
	}

	sessions := manager.list()
	if len(sessions) != 1 {
		t.Fatalf("cancelled request retained %d terminal sessions, want one reconcilable session", len(sessions))
	}
	replayed, replayCreated, replayErr := manager.create("terminal-creation-cancelled", "/workspace", 80, 24)
	if replayErr != nil {
		t.Fatalf("reconcile cancelled creation: %v", replayErr)
	}
	if replayed.ID != sessions[0].ID {
		t.Fatalf("reconciled terminal ID = %q, want %q", replayed.ID, sessions[0].ID)
	}
	if replayCreated {
		t.Fatal("reconciled terminal was reported as newly created")
	}
}

func TestCreateTerminalReportsCreatedAndIdempotentReplay(t *testing.T) {
	workspace, err := newWorkspace(t.TempDir())
	if err != nil {
		t.Fatalf("newWorkspace() error = %v", err)
	}
	manager := newTerminalManager(workspace, "/bin/sh", workspace.root)
	t.Cleanup(manager.close)
	server := &apiServer{terminals: manager}
	request := &pb.TerminalCreate{CreationId: "terminal-creation-status", Cwd: "/workspace", Columns: 80, Rows: 24}
	rpc := &guestRPCServer{api: server}
	first, err := rpc.CreateTerminal(context.Background(), request)
	if err != nil || !first.Created {
		t.Fatalf("initial creation = %v, %v", first, err)
	}
	replayed, err := rpc.CreateTerminal(context.Background(), request)
	if err != nil || replayed.Created || replayed.Session.Id != first.Session.Id {
		t.Fatalf("replayed creation = %v, %v", replayed, err)
	}

}

func TestTerminalManagerRunsInteractiveShell(t *testing.T) {
	workspace, err := newWorkspace(t.TempDir())
	if err != nil {
		t.Fatalf("newWorkspace() error = %v", err)
	}
	manager := newTerminalManager(workspace, "/bin/sh", workspace.root)
	t.Cleanup(manager.close)

	view, _, err := manager.create("terminal-creation-shell", "/workspace", 80, 24)
	if err != nil {
		t.Fatalf("create terminal: %v", err)
	}
	session, found := manager.get(view.ID)
	if !found {
		t.Fatal("created terminal session was not retained")
	}

	const marker = "tengri-pty-ready-42"
	session.input([]byte("printf '" + marker + "\\n'\n"))
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		session.mu.Lock()
		var output strings.Builder
		for _, chunk := range session.buffer {
			output.Write(chunk.data)
		}
		session.mu.Unlock()
		if strings.Contains(output.String(), marker) {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("interactive PTY did not return shell output")
}

func TestTerminalManagerDrainsFinalOutputBeforeExit(t *testing.T) {
	root := t.TempDir()
	script := filepath.Join(root, "burst-output.sh")
	content := "#!/bin/sh\nIFS= read -r ignored\ni=0\nwhile [ \"$i\" -lt 10000 ]; do printf 'output-%05d\\n' \"$i\"; i=$((i + 1)); done\nprintf 'tengri-final-output-marker\\n'\n"
	if err := os.WriteFile(script, []byte(content), 0o700); err != nil {
		t.Fatalf("write output fixture: %v", err)
	}
	workspace, err := newWorkspace(root)
	if err != nil {
		t.Fatalf("newWorkspace() error = %v", err)
	}
	manager := newTerminalManager(workspace, script, workspace.root)
	t.Cleanup(manager.close)

	view, _, err := manager.create("terminal-creation-output", "/workspace", 80, 24)
	if err != nil {
		t.Fatalf("create terminal: %v", err)
	}
	session, found := manager.get(view.ID)
	if !found {
		t.Fatal("created terminal session was not retained")
	}
	session.input([]byte("start\r"))
	select {
	case <-session.outputDrained:
	case <-time.After(10 * time.Second):
		exited := false
		select {
		case <-session.processExited:
			exited = true
		default:
		}
		session.mu.Lock()
		var buffered strings.Builder
		for _, chunk := range session.buffer {
			buffered.Write(chunk.data)
		}
		session.mu.Unlock()
		output := buffered.String()
		if len(output) > 512 {
			output = output[len(output)-512:]
		}
		t.Fatalf("PTY output reader did not drain after shell exit (processExited=%t tail=%q)", exited, output)
	}

	session.mu.Lock()
	var output strings.Builder
	for _, chunk := range session.buffer {
		output.Write(chunk.data)
	}
	session.mu.Unlock()
	if !strings.Contains(output.String(), "tengri-final-output-marker") {
		t.Fatal("terminal replay buffer lost output written immediately before process exit")
	}
}

func TestTerminalManagerMapsCanonicalWorkspaceRoot(t *testing.T) {
	root := t.TempDir()
	workspace, err := newWorkspace(root)
	if err != nil {
		t.Fatalf("newWorkspace() error = %v", err)
	}
	manager := newTerminalManager(workspace, "/bin/sh", workspace.root)
	t.Cleanup(manager.close)

	if _, _, err := manager.create("terminal-creation-empty", "", 80, 24); err == nil {
		t.Fatal("terminal accepted a missing workspace path")
	}
	view, _, err := manager.create("terminal-creation-home", "/workspace", 80, 24)
	if err != nil {
		t.Fatalf("create terminal: %v", err)
	}
	session, found := manager.get(view.ID)
	if !found {
		t.Fatal("created terminal session was not retained")
	}
	if session.command.Dir != workspace.realRoot || view.Cwd != "/workspace" {
		t.Fatalf("default terminal cwd = physical %q virtual %q", session.command.Dir, view.Cwd)
	}
}

func TestTerminalManagerSetsConfiguredHome(t *testing.T) {
	root := t.TempDir()
	home := filepath.Join(root, "home")
	workspaceRoot := filepath.Join(root, "workspace")
	if err := os.MkdirAll(home, 0o700); err != nil {
		t.Fatalf("create home: %v", err)
	}
	if err := os.MkdirAll(workspaceRoot, 0o700); err != nil {
		t.Fatalf("create workspace: %v", err)
	}
	workspace, err := newWorkspace(workspaceRoot)
	if err != nil {
		t.Fatalf("newWorkspace() error = %v", err)
	}
	manager := newTerminalManager(workspace, "/bin/sh", home)
	t.Cleanup(manager.close)

	view, _, err := manager.create("terminal-creation-process", "/workspace", 80, 24)
	if err != nil {
		t.Fatalf("create terminal: %v", err)
	}
	session, found := manager.get(view.ID)
	if !found {
		t.Fatal("created terminal session was not retained")
	}

	homeEntries := 0
	for _, entry := range session.command.Env {
		if strings.HasPrefix(entry, "HOME=") {
			homeEntries++
			if entry != "HOME="+home {
				t.Fatalf("terminal HOME = %q, want %q", entry, "HOME="+home)
			}
		}
	}
	if homeEntries != 1 {
		t.Fatalf("terminal HOME entries = %d, want 1", homeEntries)
	}
}

func TestTerminalManagerCloseIsIdempotent(t *testing.T) {
	t.Parallel()
	workspace, err := newWorkspace(t.TempDir())
	if err != nil {
		t.Fatalf("newWorkspace() error = %v", err)
	}
	manager := newTerminalManager(workspace, "/bin/sh", workspace.root)
	manager.close()
	manager.close()
}

func TestStaleTerminalDetachDoesNotRemoveReconnectedClient(t *testing.T) {
	t.Parallel()
	token := strings.Repeat("a", 24)
	previous := &terminalConnection{token: token}
	current := &terminalConnection{token: token}
	session := &terminalSession{connections: map[string]*terminalConnection{token: current}}

	session.detach(previous)
	if session.connections[token] != current {
		t.Fatal("stale detach removed the replacement terminal connection")
	}
	session.detach(current)
	if len(session.connections) != 0 {
		t.Fatal("current terminal connection was not detached")
	}
}

func attachTestTerminal(t *testing.T, client pb.NanoagentServiceClient, id, token string, since uint32) grpc.BidiStreamingClient[pb.TerminalInput, pb.TerminalOutput] {
	t.Helper()
	stream, err := client.AttachTerminal(rpcTestContext(t))
	if err != nil {
		t.Fatal(err)
	}
	if err := stream.Send(&pb.TerminalInput{Action: &pb.TerminalInput_Attach{Attach: &pb.TerminalAttach{Id: id, ReconnectToken: token, Since: since}}}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = stream.CloseSend() })
	return stream
}
func assertTerminalReady(t *testing.T, stream grpc.BidiStreamingClient[pb.TerminalInput, pb.TerminalOutput], token string) {
	t.Helper()
	message, err := stream.Recv()
	if err != nil || message.GetReady().GetToken() != token {
		t.Fatalf("terminal ready = %v, %v", message, err)
	}
}
func assertTerminalOutput(t *testing.T, stream grpc.BidiStreamingClient[pb.TerminalInput, pb.TerminalOutput], sequence uint32, output string) {
	t.Helper()
	message, err := stream.Recv()
	if err != nil || message.GetOutput().GetSequence() != sequence || string(message.GetOutput().GetData()) != output {
		t.Fatalf("terminal output = %v, %v", message, err)
	}
}
func TestTerminalReconnectReplacesDuplicateClientAndReplaysFromCursor(t *testing.T) {
	api := testAPIServer(t)
	token := strings.Repeat("a", 24)
	session := &terminalSession{id: strings.Repeat("s", 24), sequence: 2, bufferBytes: 6, buffer: []terminalChunk{{sequence: 1, data: []byte("one")}, {sequence: 2, data: []byte("two")}}, connections: make(map[string]*terminalConnection)}
	api.terminals.sessions[session.id] = session
	client, _ := rpcTestClient(t, api)
	first := attachTestTerminal(t, client, session.id, token, 0)
	assertTerminalReady(t, first, token)
	assertTerminalOutput(t, first, 1, "one")
	assertTerminalOutput(t, first, 2, "two")
	second := attachTestTerminal(t, client, session.id, token, 1)
	assertTerminalReady(t, second, token)
	assertTerminalOutput(t, second, 2, "two")
	session.mu.Lock()
	connections := len(session.connections)
	session.mu.Unlock()
	if connections != 1 {
		t.Fatalf("terminal connections = %d, want 1", connections)
	}
	if _, err := first.Recv(); err == nil {
		t.Fatal("replaced terminal client remained connected")
	}
}
func TestTerminalReconnectResetsCursorOutsideReplayBuffer(t *testing.T) {
	api := testAPIServer(t)
	session := &terminalSession{id: strings.Repeat("s", 24), sequence: 7, bufferBytes: 5, buffer: []terminalChunk{{sequence: 7, data: []byte("fresh")}}, connections: make(map[string]*terminalConnection), lastActivityAt: time.Now().UTC()}
	api.terminals.sessions[session.id] = session
	client, _ := rpcTestClient(t, api)
	token := strings.Repeat("b", 24)
	stream := attachTestTerminal(t, client, session.id, token, 3)
	assertTerminalReady(t, stream, token)
	reset, err := stream.Recv()
	if err != nil || reset.GetReset_().GetReason() != "buffer_miss" {
		t.Fatalf("terminal reset = %v, %v", reset, err)
	}
	assertTerminalOutput(t, stream, 7, "fresh")
}

func TestTerminalReplayBufferBoundsBytesAndChunkCount(t *testing.T) {
	t.Parallel()
	session := &terminalSession{connections: make(map[string]*terminalConnection)}
	for index := 0; index < terminalBufferChunks+10; index++ {
		session.append([]byte("x"))
	}
	if len(session.buffer) != terminalBufferChunks {
		t.Fatalf("buffer chunks = %d, want %d", len(session.buffer), terminalBufferChunks)
	}

	session = &terminalSession{connections: make(map[string]*terminalConnection)}
	session.append(make([]byte, terminalBufferBytes+1))
	if len(session.buffer) != 1 || session.bufferBytes != terminalBufferBytes+1 {
		t.Fatalf("single oversized buffer = %d chunks, %d bytes", len(session.buffer), session.bufferBytes)
	}
	session.append([]byte("y"))
	if len(session.buffer) != 1 || session.bufferBytes != 1 {
		t.Fatalf("trimmed buffer = %d chunks, %d bytes", len(session.buffer), session.bufferBytes)
	}
}

func TestTerminalConnectionQueueRejectsSlowClient(t *testing.T) {
	t.Parallel()
	connection := &terminalConnection{
		connection: nil,
		done:       make(chan struct{}),
		outbound:   make(chan terminalDelivery, 1),
		token:      strings.Repeat("a", 24),
	}
	if !connection.enqueue(&pb.TerminalOutput{Event: &pb.TerminalOutput_Error{Error: "first"}}) {
		t.Fatal("first terminal delivery was rejected")
	}
	if connection.enqueue(&pb.TerminalOutput{Event: &pb.TerminalOutput_Error{Error: "second"}}) {
		t.Fatal("full terminal queue accepted another delivery")
	}
	if !connection.closed.Load() {
		t.Fatal("slow terminal connection was not marked closed")
	}
}

func TestTerminalReconnectTokensAreSecureAndValidated(t *testing.T) {
	t.Parallel()
	token, err := randomToken(24)
	if err != nil {
		t.Fatalf("randomToken() error = %v", err)
	}
	if len(token) != 24 || validateReconnectToken(token) != nil {
		t.Fatalf("generated reconnect token = %q", token)
	}
	for _, invalid := range []string{"short", strings.Repeat("a", 129), strings.Repeat("a", 23) + "!"} {
		if validateReconnectToken(invalid) == nil {
			t.Fatalf("validateReconnectToken(%q) succeeded", invalid)
		}
	}
}

func TestTerminalDimensionsAreBounded(t *testing.T) {
	t.Parallel()
	if got := clampTerminalDimension(0, 120, 20, 400); got != 120 {
		t.Fatalf("fallback dimension = %d", got)
	}
	if got := clampTerminalDimension(2, 120, 20, 400); got != 20 {
		t.Fatalf("minimum dimension = %d", got)
	}
	if got := clampTerminalDimension(500, 120, 20, 400); got != 400 {
		t.Fatalf("maximum dimension = %d", got)
	}
}

func TestTerminalResizeChangesPTYDimensions(t *testing.T) {
	workspace, err := newWorkspace(t.TempDir())
	if err != nil {
		t.Fatalf("newWorkspace() error = %v", err)
	}
	manager := newTerminalManager(workspace, "/bin/sh", workspace.root)
	t.Cleanup(manager.close)
	view, _, err := manager.create("terminal-creation-replay", "/workspace", 80, 24)
	if err != nil {
		t.Fatalf("create terminal: %v", err)
	}
	session, found := manager.get(view.ID)
	if !found {
		t.Fatal("created terminal session was not retained")
	}

	session.resize(177, 55)
	connection, err := session.terminal.SyscallConn()
	if err != nil {
		t.Fatalf("open PTY syscall connection: %v", err)
	}
	var size *unix.Winsize
	var sizeErr error
	if err := connection.Control(func(fd uintptr) {
		size, sizeErr = unix.IoctlGetWinsize(int(fd), unix.TIOCGWINSZ)
	}); err != nil {
		t.Fatalf("inspect PTY dimensions: %v", err)
	}
	if sizeErr != nil {
		t.Fatalf("read PTY dimensions: %v", sizeErr)
	}
	if size.Col != 177 || size.Row != 55 {
		t.Fatalf("PTY dimensions = %dx%d, want 177x55", size.Col, size.Row)
	}
}

func TestTerminalSignalsReachTheProcessGroup(t *testing.T) {
	directory := t.TempDir()
	shell := filepath.Join(directory, "signal-shell")
	script := "#!/bin/sh\ntrap 'exit 0' TERM\nwhile :; do sleep 1; done\n"
	if err := os.WriteFile(shell, []byte(script), 0o700); err != nil {
		t.Fatalf("write signal shell: %v", err)
	}
	workspace, err := newWorkspace(directory)
	if err != nil {
		t.Fatalf("newWorkspace() error = %v", err)
	}
	manager := newTerminalManager(workspace, shell, workspace.root)
	t.Cleanup(manager.close)
	view, _, err := manager.create("terminal-creation-signal", "/workspace", 80, 24)
	if err != nil {
		t.Fatalf("create terminal: %v", err)
	}
	session, found := manager.get(view.ID)
	if !found {
		t.Fatal("created terminal session was not retained")
	}
	if err := session.signal("terminate"); err != nil {
		t.Fatalf("signal terminal: %v", err)
	}
	select {
	case <-session.processExited:
	case <-time.After(3 * time.Second):
		t.Fatal("terminal process did not exit after SIGTERM")
	}
	if _, err := terminalSignal("kill"); err == nil {
		t.Fatal("unsupported terminal signal was accepted")
	}
}

func TestTerminalInputPreservesBytesUnderBackpressure(t *testing.T) {
	master, slave, err := pty.Open()
	if err != nil {
		t.Fatalf("open PTY: %v", err)
	}
	t.Cleanup(func() { _ = master.Close() })
	t.Cleanup(func() { _ = slave.Close() })
	command := exec.Command("stty", "raw", "-echo")
	command.Stdin = slave
	if output, err := command.CombinedOutput(); err != nil {
		t.Fatalf("configure raw PTY: %v: %s", err, output)
	}
	terminal, err := prepareTerminal(master)
	if err != nil {
		t.Fatalf("prepare PTY master: %v", err)
	}
	t.Cleanup(func() { _ = terminal.Close() })
	reader, err := prepareTerminal(slave)
	if err != nil {
		t.Fatalf("prepare PTY slave: %v", err)
	}
	t.Cleanup(func() { _ = reader.Close() })
	deadline := time.Now().Add(5 * time.Second)
	if err := terminal.SetWriteDeadline(deadline); err != nil {
		t.Fatalf("set input deadline: %v", err)
	}
	if err := reader.SetReadDeadline(deadline); err != nil {
		t.Fatalf("set read deadline: %v", err)
	}
	payload := bytes.Repeat([]byte("TENGRI_INPUT_0123"), 1<<16)
	session := &terminalSession{terminal: terminal}
	inputDone := make(chan struct{})
	go func() {
		session.input(payload)
		close(inputDone)
	}()
	select {
	case <-inputDone:
		t.Fatal("input returned before the full PTY buffer could drain")
	case <-time.After(100 * time.Millisecond):
	}
	received := make([]byte, len(payload))
	if _, err := io.ReadFull(reader, received); err != nil {
		t.Fatalf("read complete terminal input: %v", err)
	}
	select {
	case <-inputDone:
	case <-time.After(time.Second):
		t.Fatal("input did not finish after the PTY buffer drained")
	}
	if !bytes.Equal(received, payload) {
		t.Fatal("terminal input changed under backpressure")
	}
}

func TestTerminalCloseInterruptsBlockedInput(t *testing.T) {
	master, slave, err := pty.Open()
	if err != nil {
		t.Fatalf("open PTY: %v", err)
	}
	t.Cleanup(func() { _ = master.Close() })
	t.Cleanup(func() { _ = slave.Close() })
	command := exec.Command("stty", "raw", "-echo")
	command.Stdin = slave
	if output, err := command.CombinedOutput(); err != nil {
		t.Fatalf("configure raw PTY: %v: %s", err, output)
	}

	terminal, err := prepareTerminal(master)
	if err != nil {
		t.Fatalf("prepare PTY: %v", err)
	}
	session := &terminalSession{terminal: terminal}
	t.Cleanup(session.closeTerminal)
	session.resize(80, 24)
	_, _ = terminalForegroundProcessGroup(terminal)
	connection, err := terminal.SyscallConn()
	if err != nil {
		t.Fatalf("open PTY syscall connection: %v", err)
	}
	var flags int
	var flagsErr error
	if err := connection.Control(func(fd uintptr) {
		flags, flagsErr = unix.FcntlInt(fd, unix.F_GETFL, 0)
	}); err != nil {
		t.Fatalf("inspect PTY flags: %v", err)
	}
	if flagsErr != nil {
		t.Fatalf("read PTY flags: %v", flagsErr)
	}
	if flags&unix.O_NONBLOCK == 0 {
		t.Fatal("PTY became blocking after control operations")
	}
	if err := terminal.SetWriteDeadline(time.Time{}); err != nil {
		t.Fatalf("PTY does not support interruptible writes: %v", err)
	}
	inputDone := make(chan struct{})
	go func() {
		session.input(bytes.Repeat([]byte{'x'}, 16<<20))
		close(inputDone)
	}()

	select {
	case <-inputDone:
		t.Fatal("PTY input did not block before close")
	case <-time.After(100 * time.Millisecond):
	}

	closeDone := make(chan struct{})
	go func() {
		session.closeTerminal()
		close(closeDone)
	}()
	select {
	case <-closeDone:
	case <-time.After(time.Second):
		t.Fatal("closing terminal blocked behind PTY input")
	}
	select {
	case <-inputDone:
	case <-time.After(time.Second):
		t.Fatal("blocked PTY input did not finish after close")
	}
}

func TestTerminalCanceledInputRetainsUsablePTY(t *testing.T) {
	master, slave, err := pty.Open()
	if err != nil {
		t.Fatal(err)
	}
	command := exec.Command("stty", "raw", "-echo")
	command.Stdin = slave
	if output, err := command.CombinedOutput(); err != nil {
		t.Fatalf("configure raw PTY: %v: %s", err, output)
	}
	terminal, err := prepareTerminal(master)
	if err != nil {
		t.Fatal(err)
	}
	reader, err := prepareTerminal(slave)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = reader.Close() })
	session := &terminalSession{terminal: terminal}
	t.Cleanup(session.closeTerminal)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	done := make(chan error, 1)
	go func() { done <- session.inputContext(ctx, bytes.Repeat([]byte{'x'}, 1<<20)) }()
	select {
	case err := <-done:
		t.Fatalf("input did not block: %v", err)
	case <-time.After(100 * time.Millisecond):
	}
	cancel()
	select {
	case err := <-done:
		if err != context.Canceled {
			t.Fatalf("canceled input: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("cancellation did not interrupt PTY input")
	}
	_ = reader.SetReadDeadline(time.Now().Add(time.Second))
	go func() { _, _ = io.Copy(io.Discard, reader) }()
	next, cancelNext := context.WithTimeout(context.Background(), time.Second)
	defer cancelNext()
	if err := session.inputContext(next, []byte("still usable")); err != nil {
		t.Fatalf("cancellation poisoned the retained PTY: %v", err)
	}
}

func TestTerminalSignalTargetsForegroundProcessGroup(t *testing.T) {
	var signaled []int
	err := signalTerminalForeground(
		nil,
		700,
		syscall.SIGINT,
		func(*os.File) (int, error) { return 701, nil },
		func(pid int, _ syscall.Signal) error {
			signaled = append(signaled, pid)
			return nil
		},
	)
	if err != nil {
		t.Fatalf("signalTerminalForeground() error = %v", err)
	}
	if got, want := fmt.Sprint(signaled), "[-701]"; got != want {
		t.Fatalf("signaled process groups = %s, want %s", got, want)
	}
}

func TestProcessIDsInSessionParsesProcStatWithComplexCommandNames(t *testing.T) {
	procRoot := t.TempDir()
	for _, fixture := range []struct {
		pid     int
		session int
		start   uint64
	}{
		{pid: 101, session: 77, start: 1001},
		{pid: 102, session: 88, start: 1002},
	} {
		writeProcStatFixture(t, procRoot, fixture.pid, fixture.session, fixture.start, "shell ) worker")
	}

	processIDs, err := processIDsInSession(procRoot, 77)
	if err != nil {
		t.Fatalf("processIDsInSession() error = %v", err)
	}
	if len(processIDs) != 1 || processIDs[0] != 101 {
		t.Fatalf("processIDsInSession() = %v, want [101]", processIDs)
	}
}

func TestTerminalCleanupSignalsEveryProcessInTheSession(t *testing.T) {
	procRoot := t.TempDir()
	for _, fixture := range []struct {
		pid     int
		session int
		start   uint64
	}{
		{pid: 700, session: 700, start: 1700},
		{pid: 701, session: 700, start: 1701},
		{pid: 702, session: 700, start: 1702},
		{pid: 800, session: 800, start: 1800},
	} {
		writeProcStatFixture(t, procRoot, fixture.pid, fixture.session, fixture.start, "terminal process")
		if fixture.session == 700 && fixture.pid != 702 {
			writeProcEnvironmentFixture(t, procRoot, fixture.pid, "terminal-session")
		}
	}

	processes, err := originalProcessSession(procRoot, 700, 1700, "terminal-session", nil)
	if err != nil {
		t.Fatalf("originalProcessSession() error = %v", err)
	}
	var signaled []int
	err = signalProcessIdentities(processes, syscall.SIGTERM, func(identity processIdentity, signal syscall.Signal) error {
		return signalProcessIdentity(procRoot, identity, signal, func(pid int, _ syscall.Signal) error {
			signaled = append(signaled, pid)
			return nil
		})
	})
	if err != nil {
		t.Fatalf("signalProcessIdentities() error = %v", err)
	}
	if got, want := fmt.Sprint(signaled), "[701 702 700]"; got != want {
		t.Fatalf("signaled process IDs = %s, want %s", got, want)
	}
}

func TestTerminalCleanupFallsBackToProcessGroupWithoutProcIdentity(t *testing.T) {
	t.Parallel()
	type signalEvent struct {
		processID int
		signal    syscall.Signal
	}
	signals := make(chan signalEvent, 2)
	manager := &terminalManager{
		killProcess: func(processID int, signal syscall.Signal) error {
			signals <- signalEvent{processID: processID, signal: signal}
			return nil
		},
		cleanupDelay: time.Millisecond,
	}
	session := &terminalSession{id: "terminal-session", processSessionID: 700}
	done := manager.cleanupProcessSession(session)
	for _, expectedSignal := range []syscall.Signal{syscall.SIGTERM, syscall.SIGKILL} {
		select {
		case actual := <-signals:
			if actual.processID != -700 || actual.signal != expectedSignal {
				t.Fatalf("fallback cleanup signal = %#v, want process group -700 signal %v", actual, expectedSignal)
			}
		case <-time.After(time.Second):
			t.Fatal("timed out waiting for process-group cleanup signal")
		}
	}
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("process-group cleanup did not complete")
	}
}

func TestOriginalProcessSessionRejectsReusedLeader(t *testing.T) {
	procRoot := t.TempDir()
	writeProcStatFixture(t, procRoot, 700, 700, 2700, "replacement terminal")
	writeProcStatFixture(t, procRoot, 701, 700, 1701, "replacement child")
	writeProcEnvironmentFixture(t, procRoot, 700, "replacement-session")
	writeProcEnvironmentFixture(t, procRoot, 701, "replacement-session")

	processes, err := originalProcessSession(procRoot, 700, 1700, "terminal-session", nil)
	if err == nil || !strings.Contains(err.Error(), "reused") {
		t.Fatalf("originalProcessSession() error = %v, want reused-session error", err)
	}
	if len(processes) != 0 {
		t.Fatalf("originalProcessSession() = %#v, want no replacement processes", processes)
	}
}

func TestSignalProcessIdentitiesSkipsReusedProcesses(t *testing.T) {
	procRoot := t.TempDir()
	writeProcStatFixture(t, procRoot, 700, 700, 1700, "original terminal")
	writeProcStatFixture(t, procRoot, 701, 700, 1701, "original child")
	writeProcEnvironmentFixture(t, procRoot, 700, "terminal-session")
	writeProcEnvironmentFixture(t, procRoot, 701, "terminal-session")
	processes, err := originalProcessSession(procRoot, 700, 1700, "terminal-session", nil)
	if err != nil {
		t.Fatalf("originalProcessSession() error = %v", err)
	}

	writeProcStatFixture(t, procRoot, 700, 700, 2700, "replacement terminal")
	writeProcStatFixture(t, procRoot, 701, 700, 2701, "replacement child")
	writeProcEnvironmentFixture(t, procRoot, 700, "replacement-session")
	writeProcEnvironmentFixture(t, procRoot, 701, "replacement-session")
	var signaled []int
	err = signalProcessIdentities(processes, syscall.SIGKILL, func(identity processIdentity, signal syscall.Signal) error {
		return signalProcessIdentity(procRoot, identity, signal, func(processID int, _ syscall.Signal) error {
			signaled = append(signaled, processID)
			return nil
		})
	})
	if err != nil {
		t.Fatalf("signalProcessIdentities() error = %v", err)
	}
	if len(signaled) != 0 {
		t.Fatalf("signalProcessIdentities() signaled replacement processes %v", signaled)
	}
}

func TestOriginalProcessSessionSkipsReusedLeaderlessSession(t *testing.T) {
	procRoot := t.TempDir()
	writeProcStatFixture(t, procRoot, 701, 700, 2701, "replacement child")
	writeProcEnvironmentFixture(t, procRoot, 701, "replacement-session")

	processes, err := originalProcessSession(procRoot, 700, 1700, "terminal-session", nil)
	if err != nil {
		t.Fatalf("originalProcessSession() error = %v", err)
	}
	if len(processes) != 0 {
		t.Fatalf("originalProcessSession() = %#v, want no replacement processes", processes)
	}
}

func TestDelayedTerminalCleanupSkipsReusedProcessIDs(t *testing.T) {
	procRoot := t.TempDir()
	writeProcStatFixture(t, procRoot, 700, 700, 1700, "original terminal")
	writeProcStatFixture(t, procRoot, 701, 700, 1701, "original child")
	writeProcEnvironmentFixture(t, procRoot, 700, "terminal-session")
	writeProcEnvironmentFixture(t, procRoot, 701, "terminal-session")

	terminal, err := os.OpenFile(os.DevNull, os.O_RDWR, 0)
	if err != nil {
		t.Fatalf("open terminal fixture: %v", err)
	}
	t.Cleanup(func() { _ = terminal.Close() })

	type signalEvent struct {
		processID int
		signal    syscall.Signal
	}
	signals := make(chan signalEvent, 4)
	manager := &terminalManager{
		sessions: make(map[string]*terminalSession),
		procRoot: procRoot,
		signalProcess: func(procRoot string, identity processIdentity, signal syscall.Signal) error {
			return signalProcessIdentity(procRoot, identity, signal, func(processID int, signal syscall.Signal) error {
				signals <- signalEvent{processID: processID, signal: signal}
				return nil
			})
		},
		cleanupDelay: 25 * time.Millisecond,
	}
	session := &terminalSession{
		id:                     "terminal-session",
		processSessionID:       700,
		processLeaderStartTime: 1700,
		terminal:               terminal,
		connections:            make(map[string]*terminalConnection),
	}
	manager.sessions[session.id] = session

	manager.finishExitedSession(session, &pb.TerminalOutput{Event: &pb.TerminalOutput_ExitCode{ExitCode: 0}})
	for _, expectedProcessID := range []int{701, 700} {
		select {
		case actual := <-signals:
			if actual.processID != expectedProcessID || actual.signal != syscall.SIGTERM {
				t.Fatalf("initial cleanup signal = %#v, want process %d SIGTERM", actual, expectedProcessID)
			}
		case <-time.After(time.Second):
			t.Fatal("timed out waiting for initial cleanup signal")
		}
	}

	writeProcStatFixture(t, procRoot, 700, 700, 2700, "replacement terminal")
	writeProcStatFixture(t, procRoot, 701, 700, 2701, "replacement child")
	writeProcEnvironmentFixture(t, procRoot, 700, "replacement-session")
	writeProcEnvironmentFixture(t, procRoot, 701, "replacement-session")
	select {
	case actual := <-signals:
		t.Fatalf("delayed cleanup signaled reused process: %#v", actual)
	case <-time.After(100 * time.Millisecond):
	}
}

func TestDelayedTerminalCleanupRescansForNewSessionMembers(t *testing.T) {
	procRoot := t.TempDir()
	writeProcStatFixture(t, procRoot, 700, 700, 1700, "original terminal")
	writeProcStatFixture(t, procRoot, 701, 700, 1701, "original child")
	writeProcEnvironmentFixture(t, procRoot, 700, "terminal-session")
	writeProcEnvironmentFixture(t, procRoot, 701, "terminal-session")

	type signalEvent struct {
		processID int
		signal    syscall.Signal
	}
	signals := make(chan signalEvent, 8)
	manager := &terminalManager{
		sessions: make(map[string]*terminalSession),
		procRoot: procRoot,
		signalProcess: func(procRoot string, identity processIdentity, signal syscall.Signal) error {
			return signalProcessIdentity(procRoot, identity, signal, func(processID int, signal syscall.Signal) error {
				if processID == 700 && signal == syscall.SIGTERM {
					// Add the survivor after initial enumeration, before the delayed rescan can start.
					if err := os.RemoveAll(filepath.Join(procRoot, "701")); err != nil {
						t.Fatalf("remove exited child fixture: %v", err)
					}
					writeProcStatFixture(t, procRoot, 702, 700, 1702, "late sanitized survivor")
				}
				signals <- signalEvent{processID: processID, signal: signal}
				return nil
			})
		},
		cleanupDelay: 25 * time.Millisecond,
	}
	session := &terminalSession{
		id:                     "terminal-session",
		processSessionID:       700,
		processLeaderStartTime: 1700,
		connections:            make(map[string]*terminalConnection),
	}

	manager.cleanupProcessSession(session)
	for _, expectedProcessID := range []int{701, 700} {
		select {
		case actual := <-signals:
			if actual.processID != expectedProcessID || actual.signal != syscall.SIGTERM {
				t.Fatalf("initial cleanup signal = %#v, want process %d SIGTERM", actual, expectedProcessID)
			}
		case <-time.After(time.Second):
			t.Fatal("timed out waiting for initial cleanup signal")
		}
	}

	for _, expectedProcessID := range []int{702, 700} {
		select {
		case actual := <-signals:
			if actual.processID != expectedProcessID || actual.signal != syscall.SIGKILL {
				t.Fatalf("delayed cleanup signal = %#v, want process %d SIGKILL", actual, expectedProcessID)
			}
		case <-time.After(time.Second):
			t.Fatal("timed out waiting for delayed cleanup signal")
		}
	}
}

func TestFinishExitedSessionCleansRemainingProcessSession(t *testing.T) {
	terminal, err := os.OpenFile(os.DevNull, os.O_RDWR, 0)
	if err != nil {
		t.Fatalf("open terminal fixture: %v", err)
	}
	t.Cleanup(func() { _ = terminal.Close() })

	type signalEvent struct {
		processID int
		signal    syscall.Signal
	}
	procRoot := t.TempDir()
	writeProcStatFixture(t, procRoot, 700, 700, 1700, "terminal process")
	writeProcEnvironmentFixture(t, procRoot, 700, "terminal-session")
	signals := make(chan signalEvent, 2)
	manager := &terminalManager{
		sessions: make(map[string]*terminalSession),
		procRoot: procRoot,
		signalProcess: func(procRoot string, identity processIdentity, signal syscall.Signal) error {
			return signalProcessIdentity(procRoot, identity, signal, func(processID int, signal syscall.Signal) error {
				signals <- signalEvent{processID: processID, signal: signal}
				return nil
			})
		},
		cleanupDelay: time.Millisecond,
	}
	session := &terminalSession{
		id:                     "terminal-session",
		processSessionID:       700,
		processLeaderStartTime: 1700,
		terminal:               terminal,
		connections:            make(map[string]*terminalConnection),
	}
	manager.sessions[session.id] = session

	manager.finishExitedSession(session, &pb.TerminalOutput{Event: &pb.TerminalOutput_ExitCode{ExitCode: 0}})

	for _, expected := range []syscall.Signal{syscall.SIGTERM, syscall.SIGKILL} {
		select {
		case actual := <-signals:
			if actual.processID != 700 {
				t.Fatalf("process ID = %d, want 700", actual.processID)
			}
			if actual.signal != expected {
				t.Fatalf("cleanup signal = %v, want %v", actual.signal, expected)
			}
		case <-time.After(time.Second):
			t.Fatalf("timed out waiting for cleanup signal %v", expected)
		}
	}
	if _, found := manager.get(session.id); found {
		t.Fatal("naturally exited terminal remained in the manager")
	}
	session.mu.Lock()
	closed := session.closed
	session.mu.Unlock()
	if !closed {
		t.Fatal("naturally exited terminal was not closed")
	}
}

type noopTerminalWriter struct{}

func (noopTerminalWriter) Write(context.Context, *pb.TerminalOutput) error { return nil }
func (noopTerminalWriter) Close(codes.Code, string) error                  { return nil }
func (noopTerminalWriter) CloseNow() error                                 { return nil }

func TestTerminalReapGraceStartsAtDetachAndRespectsForegroundWork(t *testing.T) {
	root := t.TempDir()
	ws, err := newWorkspace(root)
	if err != nil {
		t.Fatalf("newWorkspace: %v", err)
	}
	manager := newTerminalManager(ws, "/bin/sh", root)
	manager.cleanupDelay = 20 * time.Millisecond
	t.Cleanup(func() { manager.close() })

	foreground := 700
	var probeErr error
	manager.foregroundGroup = func(*os.File) (int, error) {
		return foreground, probeErr
	}

	view, _, err := manager.create("terminal-creation-grace-test", "/workspace", 80, 24)
	if err != nil {
		t.Fatalf("create terminal: %v", err)
	}
	session, found := manager.get(view.ID)
	if !found {
		t.Fatal("created terminal missing from manager")
	}
	session.mu.Lock()
	leader := session.processSessionID
	foreground = leader
	session.mu.Unlock()

	attached, err := session.attach(noopTerminalWriter{}, "terminal-reconnect-token-01", 0)
	if err != nil {
		t.Fatalf("attach terminal: %v", err)
	}

	// Simulate an attached terminal that was quiet for 3 hours before detaching.
	session.mu.Lock()
	session.lastActivityAt = time.Now().UTC().Add(-3 * time.Hour)
	session.mu.Unlock()

	session.detach(attached)
	now := time.Now().UTC()
	manager.reapIdleAt(now)
	if _, stillPresent := manager.get(view.ID); !stillPresent {
		t.Fatal("quiet PTY must not be reaped immediately upon detach")
	}

	// Quiet foreground job (fgPgrp != leader) inhibits both VM sleep and detached PTY reap.
	foreground = leader + 1
	working, _, _, unknown := manager.activitySnapshot(now.Add(3 * time.Hour))
	if !working || unknown {
		t.Fatalf("foreground job must report working=true, unknown=false; got working=%v unknown=%v", working, unknown)
	}
	manager.reapIdleAt(now.Add(3 * time.Hour))
	if _, stillPresent := manager.get(view.ID); !stillPresent {
		t.Fatal("detached PTY running a foreground job must not be reaped")
	}

	// Unknown foreground probe error fails closed (defers sleep and skips reap).
	probeErr = fmt.Errorf("ioctl failed")
	working, _, _, unknown = manager.activitySnapshot(now.Add(3 * time.Hour))
	if working || !unknown {
		t.Fatalf("probe error must report unknown=true; got working=%v unknown=%v", working, unknown)
	}
	manager.reapIdleAt(now.Add(3 * time.Hour))
	if _, stillPresent := manager.get(view.ID); !stillPresent {
		t.Fatal("unknown foreground state must not reap terminal")
	}

	// Returning to a bare shell prompt starts a fresh idle interval from foreground completion,
	// then reaps once the full 2-hour detached grace period elapses.
	probeErr = nil
	foreground = leader
	finishedAt := now.Add(3 * time.Hour)
	working, idleFor, hasWork, unknown := manager.activitySnapshot(finishedAt)
	if working || unknown || !hasWork || idleFor != 0 {
		t.Fatalf("foreground completion must report idle=0, hasWork=true; got working=%v idle=%v hasWork=%v unknown=%v", working, idleFor, hasWork, unknown)
	}
	manager.reapIdleAt(finishedAt.Add(time.Hour))
	if _, stillPresent := manager.get(view.ID); !stillPresent {
		t.Fatal("detached PTY must survive for full 2-hour grace after foreground job finishes")
	}
	manager.reapIdleAt(finishedAt.Add(2*time.Hour + time.Second))
	if _, stillPresent := manager.get(view.ID); stillPresent {
		t.Fatal("bare idle detached PTY must be reaped after 2-hour grace period")
	}
	session.mu.Lock()
	closed := session.closed
	cleanupDone := session.processCleanupDone
	session.mu.Unlock()
	if !closed {
		t.Fatal("reaped idle terminal was not marked closed")
	}
	if cleanupDone == nil {
		t.Fatal("reaped idle terminal did not start process session cleanup")
	}
	select {
	case <-cleanupDone:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for reaped idle PTY process cleanup")
	}
	select {
	case <-session.processExited:
	case <-time.After(5 * time.Second):
		t.Fatal("reaped idle PTY shell process did not exit")
	}
}

func writeProcStatFixture(t *testing.T, procRoot string, processID, sessionID int, startTime uint64, command string) {
	t.Helper()
	directory := filepath.Join(procRoot, strconv.Itoa(processID))
	if err := os.MkdirAll(directory, 0o700); err != nil {
		t.Fatalf("create proc fixture: %v", err)
	}
	fields := make([]string, 20)
	for index := range fields {
		fields[index] = "0"
	}
	fields[0] = "S"
	fields[1] = "1"
	fields[2] = "2"
	fields[3] = strconv.Itoa(sessionID)
	fields[19] = strconv.FormatUint(startTime, 10)
	stat := fmt.Sprintf("%d (%s) %s\n", processID, command, strings.Join(fields, " "))
	if err := os.WriteFile(filepath.Join(directory, "stat"), []byte(stat), 0o600); err != nil {
		t.Fatalf("write proc fixture: %v", err)
	}
}

func writeProcEnvironmentFixture(t *testing.T, procRoot string, processID int, terminalSessionID string) {
	t.Helper()
	directory := filepath.Join(procRoot, strconv.Itoa(processID))
	if err := os.MkdirAll(directory, 0o700); err != nil {
		t.Fatalf("create proc fixture: %v", err)
	}
	environment := "PATH=/usr/bin\x00" + terminalSessionEnv + "=" + terminalSessionID + "\x00"
	if err := os.WriteFile(filepath.Join(directory, "environ"), []byte(environment), 0o600); err != nil {
		t.Fatalf("write proc environment fixture: %v", err)
	}
}
