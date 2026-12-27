package main

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strconv"
	"strings"
	"sync"

	"github.com/proompteng/lab/services/nanoagent/internal/guestauth"
)

var dangerousForwardHeaders = []string{
	"Authorization",
	"Forwarded",
	nanoagentAuthFailureHeader,
	"Proxy-Authorization",
	"X-Forwarded-For",
	"X-Forwarded-Host",
	"X-Forwarded-Proto",
	guestauth.ContextHeader,
	guestauth.SignatureHeader,
	guestClaimUIDHeader,
	guestClaimEpochHeader,
	guestRuntimeEpochHeader,
	"X-Tengri-Leader-Owner",
	"X-Tengri-Leader-Generation",
}

type previewRequestTracker struct {
	mu     sync.Mutex
	closed bool
	nextID uint64
	active map[uint64]context.CancelFunc
}

func newPreviewRequestTracker() *previewRequestTracker {
	return &previewRequestTracker{active: make(map[uint64]context.CancelFunc)}
}

func (tracker *previewRequestTracker) track(parent context.Context) (context.Context, func(), bool) {
	ctx, cancel := context.WithCancel(parent)
	tracker.mu.Lock()
	if tracker.closed {
		tracker.mu.Unlock()
		cancel()
		return ctx, func() {}, false
	}
	tracker.nextID++
	id := tracker.nextID
	tracker.active[id] = cancel
	tracker.mu.Unlock()

	var releaseOnce sync.Once
	release := func() {
		releaseOnce.Do(func() {
			tracker.mu.Lock()
			delete(tracker.active, id)
			tracker.mu.Unlock()
			cancel()
		})
	}
	return ctx, release, true
}

func (tracker *previewRequestTracker) close() {
	tracker.mu.Lock()
	tracker.closed = true
	cancellations := make([]context.CancelFunc, 0, len(tracker.active))
	for id, cancel := range tracker.active {
		cancellations = append(cancellations, cancel)
		delete(tracker.active, id)
	}
	tracker.mu.Unlock()
	for _, cancel := range cancellations {
		cancel()
	}
}

func (server *apiServer) handlePreview(writer http.ResponseWriter, request *http.Request) {
	port, err := strconv.Atoi(request.PathValue("port"))
	if err != nil || (port != browserPort && validatePreviewPort(port) != nil) {
		writeAPIError(writer, http.StatusBadRequest, "invalid preview port")
		return
	}
	path := request.PathValue("path")
	if path == "" {
		path = "/"
	} else if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	if strings.ContainsRune(path, '\x00') {
		writeAPIError(writer, http.StatusBadRequest, "invalid preview path")
		return
	}
	if port == editorPort && !allowedEditorProxyPath(path) {
		writeAPIError(writer, http.StatusForbidden, "this guest port is reserved")
		return
	}
	if port == editorPort && path == "/_tengri/editor-bridge" {
		if server.editor == nil {
			writeAPIError(writer, http.StatusServiceUnavailable, "VS Code is unavailable")
			return
		}
		server.editor.bridge.browser(writer, request)
		return
	}
	previewContext, release, tracked := server.previewRequests.track(request.Context())
	if !tracked {
		writeAPIError(writer, http.StatusServiceUnavailable, "Nanoagent is shutting down")
		return
	}
	defer release()
	request = request.WithContext(previewContext)
	if port == browserPort {
		if server.browser == nil {
			writeAPIError(writer, http.StatusServiceUnavailable, "Chromium is unavailable")
			return
		}
		server.browser.serve(writer, request, path)
		return
	}
	target, _ := url.Parse(fmt.Sprintf("http://%s", loopbackAddress(port)))
	proxy := httputil.NewSingleHostReverseProxy(target)
	proxy.Transport = server.previewTransport
	if port == editorPort && server.editor != nil {
		proxy.Transport = server.editor.transport
	}
	originalDirector := proxy.Director
	proxy.Director = func(upstream *http.Request) {
		originalDirector(upstream)
		upstream.URL.Path = path
		upstream.URL.RawPath = ""
		upstream.Host = target.Host
		if upstream.Header.Get("Origin") != "" {
			upstream.Header.Set("Origin", target.Scheme+"://"+target.Host)
		}
		for _, header := range dangerousForwardHeaders {
			upstream.Header.Del(header)
		}
		// A nil value prevents ReverseProxy from synthesizing the caller's address after Director returns.
		upstream.Header["X-Forwarded-For"] = nil
		upstream.Header.Set("X-Tengri-Preview", "1")
	}
	proxy.ModifyResponse = func(response *http.Response) error {
		// This marker is reserved for Nanoagent's own authentication middleware. Guest applications
		// must not be able to spoof an authentication failure and evict Tengri's cached guest binding.
		response.Header.Del(nanoagentAuthFailureHeader)
		response.Header.Del("Server")
		if port != editorPort {
			response.Header.Set("Cache-Control", "no-store")
		}
		return nil
	}
	proxy.ErrorHandler = func(writer http.ResponseWriter, req *http.Request, _ error) {
		// A failed top-level app navigation needs a document so the regular
		// gateway bridge can report the outage. Preserve the API error for fetches.
		if port != editorPort && req.Header.Get("Sec-Fetch-Dest") == "iframe" {
			writer.Header().Set("Content-Type", "text/html; charset=utf-8")
			writer.WriteHeader(http.StatusBadGateway)
			_, _ = writer.Write([]byte(`<!doctype html><html><head><meta name="tengri-app-unavailable"><title>App unavailable</title></head><body>The local app is unavailable.</body></html>`))
			return
		}
		writeAPIError(writer, http.StatusBadGateway, "preview service is unavailable inside the microVM")
	}
	proxy.ServeHTTP(writer, request)
}

func allowedEditorProxyPath(path string) bool {
	for _, prefix := range []string{"/proxy/", "/absproxy/"} {
		if portPath, ok := strings.CutPrefix(path, prefix); ok {
			portValue, _, _ := strings.Cut(portPath, "/")
			port, err := strconv.Atoi(portValue)
			return err == nil && validatePreviewPort(port) == nil && port != editorPort
		}
	}
	return true
}
