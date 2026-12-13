package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

func TestAppPreviewMCP(t *testing.T) {
	var requests atomic.Int32
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if r.Method != "GET" || r.URL.Path != "/menu" || r.Header.Get("Accept") != "text/html" || r.Header.Get("Cookie") != "" || r.Header.Get("Authorization") != "" {
			t.Errorf("unexpected app request %s %s", r.Method, r.URL.Path)
		}
		w.Header().Set("Content-Type", "text/html; charset=UTF-8")
		_, _ = io.WriteString(w, "<p>private contents</p>")
	}))
	defer app.Close()
	port := app.Listener.Addr().(*net.TCPAddr).Port
	rpc := fmt.Sprintf(`{"jsonrpc":"2.0","id":1,"method":"initialize"}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/list"}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"show_app","arguments":{"port":%d,"path":"/menu"}}}
{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"show_app","arguments":{"port":8080}}}
{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"computer","arguments":{}}}
`, port)
	var output bytes.Buffer
	if err := runAppPreviewMCP(strings.NewReader(rpc), &output); err != nil {
		t.Fatal(err)
	}
	if requests.Load() != 1 || strings.Contains(output.String(), "private contents") {
		t.Fatalf("unexpected preview activity: %d requests, %s", requests.Load(), output.String())
	}
	decoder := json.NewDecoder(&output)
	for i := 1; i <= 5; i++ {
		var response struct {
			ID     int
			Result struct {
				Instructions      string
				Tools             []struct{ Name string }
				StructuredContent *struct {
					Port int
					Path string
				}
				IsError bool
			}
			Error json.RawMessage
		}
		if err := decoder.Decode(&response); err != nil {
			t.Fatal(err)
		}
		if response.ID != i {
			t.Fatalf("wrong response id %d", response.ID)
		}
		result := response.Result
		switch i {
		case 1:
			if !strings.Contains(result.Instructions, "show_app") {
				t.Fatal("missing preview instructions")
			}
		case 2:
			if len(result.Tools) != 2 || result.Tools[0].Name != "show_app" || result.Tools[1].Name != "inspect_app" {
				t.Fatal("unexpected preview tools")
			}
		case 3:
			if result.IsError || result.StructuredContent == nil || result.StructuredContent.Port != port || result.StructuredContent.Path != "/menu" {
				t.Fatalf("invalid preview signal: %+v", result)
			}
		case 4:
			if !result.IsError || result.StructuredContent != nil {
				t.Fatal("failed call advertised an app")
			}
		case 5:
			if response.Error == nil {
				t.Fatal("browser tool unexpectedly available")
			}
		}
	}
}

func TestAppPreviewOnlyAnnouncesLocalHTML(t *testing.T) {
	var served atomic.Int32
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		switch r.URL.Path {
		case "/":
			served.Add(1)
			_, _ = io.WriteString(w, "<!doctype html>")
		case "/redirect":
			http.Redirect(w, r, "/", http.StatusFound)
		case "/error":
			w.WriteHeader(http.StatusInternalServerError)
		case "/empty":
			w.WriteHeader(http.StatusNoContent)
		case "/api":
			w.Header().Set("Content-Type", "application/json")
		default:
			t.Errorf("unexpected path reached server %q", r.URL.Path)
		}
	}))
	defer app.Close()
	port := app.Listener.Addr().(*net.TCPAddr).Port
	for _, p := range []int{0, 1023, 8080, 8443, editorPort, editorBridgePort, browserPort, 65536} {
		if _, err := showApp([]byte(fmt.Sprintf(`{"port":%d}`, p))); err == nil || !strings.Contains(err.Error(), "non-reserved") {
			t.Errorf("port %d: %v", p, err)
		}
	}
	for _, path := range []string{"https://example.com", "//example.com", "/\\host", "relative", "/%2fhost", "/a/../_tengri/bridge.js", "/_tengri/preview/open", "/?token=private", "/#account", "/a\nb", "/" + strings.Repeat("x", 4096), "/redirect", "/error", "/empty", "/api"} {
		args, _ := json.Marshal(map[string]any{"port": port, "path": path})
		if result, err := showApp(args); err == nil || result != nil {
			t.Errorf("unexpected preview for %q", path)
		}
	}
	args := []byte(fmt.Sprintf(`{"port":%d}`, port))
	if _, err := showApp(args); err != nil || served.Load() != 1 {
		t.Fatalf("expected only the explicit root request, got %d, %v", served.Load(), err)
	}
	app.Close()
	if _, err := showApp(args); err == nil {
		t.Error("announced a stopped app")
	}
}

func TestInspectRejectsNonLocalAndUnboundedInput(t *testing.T) {
	for _, input := range []string{
		`{"port":8080}`, `{"port":13337}`, `{"port":13338}`, `{"port":13339}`, `{"port":8443}`, `{"port":5173,"path":"//a.example/"}`,
		`{"port":5173,"path":"/?token=abc"}`, `{"port":5173,"x":99}`, `{"port":5173,"x":1280,"y":200}`, `{"port":5173,"width":32768}`, `{"port":5173,"height":1}`,
		`{"port":5173,"javascript":"doSomething()"}`, `{"port":5173,"scrollY":-1}`,
	} {
		if _, err := inspectApp(json.RawMessage(input)); err == nil || strings.Contains(err.Error(), "not responding") || strings.Contains(err.Error(), "browser") {
			t.Errorf("expected request validation for %s, got %v", input, err)
		}
	}
}

func TestSnapshotOnlyUsesBoundedWorkspaceHTML(t *testing.T) {
	root := t.TempDir()
	content := []byte("<!doctype html><title>My app</title>")
	hash := revisionForContent(content)
	if err := os.WriteFile(filepath.Join(root, "build.html"), content, 0600); err != nil {
		t.Fatal(err)
	}
	key, err := persistPreview(root, 5173, "/menu", "/workspace/build.html")
	if err != nil {
		t.Fatalf("persist: %s %v", key, err)
	}
	registry := filepath.Join(root, ".tengri-previews")
	manifest, err := os.ReadFile(filepath.Join(registry, key+".json"))
	if err != nil || key != revisionForContent(manifest)+"-5173" || string(manifest) != fmt.Sprintf(`{"path":"/menu","port":5173,"snapshot":"%s"}`, hash) {
		t.Fatalf("registration: %q %v", manifest, err)
	}
	other, err := persistPreview(root, 5173, "/cart", "/workspace/build.html")
	if err != nil || key == other {
		t.Fatal("distinct app routes cannot share a registration")
	}
	file, err := os.ReadFile(filepath.Join(registry, hash+".html"))
	if err != nil || !bytes.Equal(content, file) {
		t.Fatalf("snapshot: %q %v", file, err)
	}
	if err := os.Symlink(filepath.Join(t.TempDir(), "out.html"), filepath.Join(root, "escape.html")); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"/etc/secret.html", "/workspace/../outside.html", "/workspace/escape.html", "/workspace/.tengri/config.html", "/workspace/.env"} {
		if _, err := persistPreview(root, 5173, "/menu", path); err == nil {
			t.Fatal("accepted invalid build: " + path)
		}
	}
	if err := os.WriteFile(filepath.Join(root, "build.html"), []byte("SECRET_KEY=hidden"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := persistPreview(root, 5173, "/menu", "/workspace/build.html"); err == nil {
		t.Fatal("accepted non-HTML build")
	}
}
