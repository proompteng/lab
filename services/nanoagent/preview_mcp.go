package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const appPreviewInstructions = "When building or editing a web app, start or reuse its local HTTP development server on 127.0.0.1 in the background and call show_app as soon as the page is ready so the user can interact with it while you work. Keep the server running for live updates. Only preview the app you are building. Never include secrets in the path."

// This server is local to Codex. A successful tool result travels with its
// native thread item. Only the signed-in desktop can request a preview grant.
func runAppPreviewMCP(input io.Reader, output io.Writer) error {
	server := singleToolMCP{
		name:         "tengri-preview",
		instructions: appPreviewInstructions,
		tool: map[string]any{
			"name":        "show_app",
			"description": "Open this workspace's running web app in the live preview beside Tengri chat. " + appPreviewInstructions,
			"annotations": map[string]any{"readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false},
			"inputSchema": map[string]any{
				"type": "object", "additionalProperties": false, "required": []string{"port"},
				"properties": map[string]any{
					"port": map[string]any{"type": "integer", "minimum": 1024, "maximum": 65535, "description": "Local HTTP port. Ports 8080, 8443 and 13337–13339 are reserved."},
					"path": map[string]any{"type": "string", "description": "App path beginning with / (defaults to /). No host, query or fragment."},
				},
			},
		},
	}
	return server.run(input, output, 64<<10, func(arguments json.RawMessage) (map[string]any, error) {
		result, err := showApp(arguments)
		if err != nil {
			return map[string]any{"isError": true, "content": []any{map[string]any{"type": "text", "text": err.Error()}}}, nil
		}
		return result, nil
	})
}

func showApp(arguments json.RawMessage) (map[string]any, error) {
	var app struct {
		Port int    `json:"port"`
		Path string `json:"path"`
	}
	decoder := json.NewDecoder(bytes.NewReader(arguments))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&app) != nil || validatePreviewPort(app.Port) != nil || app.Port == editorPort {
		return nil, errors.New("supply a non-reserved local HTTP port from 1024 to 65535")
	}
	if app.Path == "" {
		app.Path = "/"
	}
	path, err := url.ParseRequestURI(app.Path)
	if err != nil || len(app.Path) > 4096 || !strings.HasPrefix(app.Path, "/") || strings.HasPrefix(path.Path, "//") ||
		strings.HasPrefix(path.Path, "/_tengri/") || strings.ContainsAny(path.Path, "\\\x00\r\n") || strings.ContainsAny(app.Path, "?#") ||
		len(path.EscapedPath()) > 4096 || strings.Contains(path.Path+"/", "/../") || strings.Contains(path.Path+"/", "/./") {
		return nil, errors.New("supply an absolute app path without host, query or fragment")
	}
	// Never follow a redirect or pass credentials, proxy settings or response
	// content back to the agent. Check only the requested guest listener.
	client := http.Client{
		Transport:     &http.Transport{DisableKeepAlives: true},
		Timeout:       10 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	app.Path = path.EscapedPath()
	request, err := http.NewRequest(http.MethodGet, "http://"+loopbackAddress(app.Port)+app.Path, nil)
	if err != nil {
		return nil, errors.New("invalid app path")
	}
	request.Header.Set("Accept", "text/html")
	response, err := client.Do(request)
	if err != nil {
		return nil, fmt.Errorf("the app is not responding on 127.0.0.1:%d. Start the server and retry show_app", app.Port)
	}
	defer response.Body.Close()
	contentType, _, _ := mime.ParseMediaType(response.Header.Get("Content-Type"))
	if contentType != "text/html" || response.StatusCode < 200 || response.StatusCode >= 300 || response.StatusCode == http.StatusNoContent {
		return nil, fmt.Errorf("expected an HTML app page on port %d (HTTP %d). Check the server and path", app.Port, response.StatusCode)
	}
	return map[string]any{
		"content":           []any{map[string]any{"type": "text", "text": fmt.Sprintf("App ready for preview at localhost:%d%s", app.Port, app.Path)}},
		"structuredContent": app,
	}, nil
}
