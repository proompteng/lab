package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"image/jpeg"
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
{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"reply_guide","arguments":{}}}
`, port)
	var output bytes.Buffer
	if err := runAppPreviewMCP(strings.NewReader(rpc), &output); err != nil {
		t.Fatal(err)
	}
	if requests.Load() != 1 || strings.Contains(output.String(), "private contents") {
		t.Fatalf("unexpected preview activity: %d requests, %s", requests.Load(), output.String())
	}
	decoder := json.NewDecoder(&output)
	for i := 1; i <= 6; i++ {
		var response struct {
			ID     int
			Result struct {
				Instructions      string
				Tools             []struct{ Name string }
				Content           []struct{ Text string }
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
			if !strings.Contains(result.Instructions, "show_app") || !strings.Contains(result.Instructions, "reply_guide") {
				t.Fatal("missing preview instructions")
			}
		case 2:
			if len(result.Tools) != 4 || result.Tools[0].Name != "show_app" || result.Tools[1].Name != "inspect_app" || result.Tools[2].Name != "navigate_app" || result.Tools[3].Name != "reply_guide" {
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
		case 6:
			if result.IsError || len(result.Content) != 1 || !strings.Contains(result.Content[0].Text, "calculator") || result.StructuredContent != nil {
				t.Fatal("guide must contain examples without advertising an app")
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
		`{"port":5173,"deviceScaleFactor":0}`, `{"port":5173,"deviceScaleFactor":4}`, `{"port":5173,"deviceScaleFactor":1.5}`,
		`{"port":5173,"width":1280,"height":901,"deviceScaleFactor":2}`, `{"port":5173,"width":320,"deviceScaleFactor":2,"x":320,"y":4}`,
		`{"port":5173,"javascript":"doSomething()"}`, `{"port":5173,"scrollY":-1}`,
	} {
		if _, err := inspectApp(json.RawMessage(input)); err == nil || strings.Contains(err.Error(), "not responding") || strings.Contains(err.Error(), "browser") {
			t.Errorf("expected request validation for %s, got %v", input, err)
		}
	}
}

// This exercises the same isolated runtime as a workspace inspection, when installed.
func TestInspectHydratedPreviewAtDisplayScale(t *testing.T) {
	if testing.Short() || os.Getenv("TENGRI_PREVIEW_TEST_BROWSER") != "1" {
		t.Skip("enable TENGRI_PREVIEW_TEST_BROWSER with the pinned browser runtime installed")
	}
	var writes atomic.Int32
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			writes.Add(1)
		}
		w.Header().Set("Content-Type", "text/html")
		_, _ = io.WriteString(w, `<!doctype html><style>
			body { margin: 0 }
			button { width: 140px; height: 48px; border: 0; display: block }
			button::before { content: ""; backdrop-filter: blur(9px) }
			input { display: block; height: 60px; background: red }
			</style>
			<body><input value="private">
			<script>
				fetch('/write', { method: 'POST' }).catch(() => {})
				setTimeout(() => {
					const button = document.createElement('button')
					button.textContent = 'Ready'
					document.body.prepend(button)
				}, 350)
			</script>`)
	}))
	defer app.Close()
	args := fmt.Sprintf(`{"port":%d,"width":365,"height":780,"deviceScaleFactor":2,"selector":"button","x":112,"y":32}`, app.Listener.Addr().(*net.TCPAddr).Port)
	result, err := inspectApp(json.RawMessage(args))
	if err != nil {
		t.Fatal(err)
	}
	parts := result["content"].([]any)
	report := parts[0].(map[string]any)["text"].(string)
	_, encoded, _ := strings.Cut(report, "\n")
	var observed struct {
		Viewport          [2]int
		DeviceScaleFactor int
		Matches           int
		Blocked           int
		Target            struct {
			Label  string
			Styles map[string]string
			Box    [4]int
		}
	}
	if err := json.Unmarshal([]byte(encoded), &observed); err != nil {
		t.Fatal(err)
	}
	if writes.Load() != 0 || observed.Blocked < 1 || strings.Contains(report, "private") {
		t.Fatal("inspection did not isolate or redact the form")
	}
	if observed.DeviceScaleFactor != 2 || observed.Viewport != [2]int{365, 780} || observed.Matches != 1 ||
		observed.Target.Label != "Ready" || observed.Target.Box != [4]int{0, 0, 140, 48} || observed.Target.Styles["beforeBackdropFilter"] != "blur(9px)" {
		t.Fatalf("unexpected layout: %+v", observed)
	}
	jpg := parts[1].(map[string]any)["data"].(string)
	pixels, err := jpeg.Decode(base64.NewDecoder(base64.StdEncoding, strings.NewReader(jpg)))
	if err != nil {
		t.Fatal(err)
	}
	if b := pixels.Bounds(); b.Dx() != 730 || b.Dy() != 1560 {
		t.Fatalf("unexpected screenshot size: %v", b)
	}
	// The red input must be grey in the returned image, including at 2x.
	r, g, b, _ := pixels.At(80, 160).RGBA()
	if r>>8 != 117 || g>>8 != 117 || b>>8 != 117 {
		t.Fatal("unmasked input")
	}
}

func TestSnapshotOnlyUsesBoundedWorkspaceHTML(t *testing.T) {
	root := t.TempDir()
	content := []byte("<!doctype html><title>My app</title>")
	hash := revisionForContent(content)
	if err := os.WriteFile(filepath.Join(root, "build.html"), content, 0600); err != nil {
		t.Fatal(err)
	}
	key, err := persistPreview(root, 5173, "/menu", "/workspace/build.html", "")
	if err != nil {
		t.Fatalf("persist: %s %v", key, err)
	}
	registry := filepath.Join(root, ".tengri-previews")
	manifest, err := os.ReadFile(filepath.Join(registry, key+".json"))
	var registration struct {
		Build, Path, Snapshot string
		Port                  int
	}
	if err != nil || key != revisionForContent(manifest)+"-5173" || json.Unmarshal(manifest, &registration) != nil || registration.Path != "/menu" || registration.Port != 5173 || registration.Snapshot != hash || len(registration.Build) != 64 {
		t.Fatalf("registration: %q %v", manifest, err)
	}
	other, err := persistPreview(root, 5173, "/cart", "/workspace/build.html", "")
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
		if _, err := persistPreview(root, 5173, "/menu", path, ""); err == nil {
			t.Fatal("accepted invalid build: " + path)
		}
	}
	if err := os.WriteFile(filepath.Join(root, "build.html"), []byte("SECRET_KEY=hidden"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := persistPreview(root, 5173, "/menu", "/workspace/build.html", ""); err == nil {
		t.Fatal("accepted non-HTML build")
	}
}

func TestPreparedStaticBuildIsScopedStableAndBounded(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "galaxy", "dist")
	if err := os.MkdirAll(filepath.Join(dir, "assets"), 0700); err != nil {
		t.Fatal(err)
	}
	write := func(path, content string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, path), []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	build := func(port int) (string, staticBuild) {
		t.Helper()
		reg, err := persistPreview(root, port, "/", "", "/workspace/galaxy/dist")
		if err != nil {
			t.Fatal(err)
		}
		read := func(path string) []byte {
			data, err := os.ReadFile(filepath.Join(root, previewFolder, path))
			if err != nil {
				t.Fatal(err)
			}
			return data
		}
		var entry struct {
			Build    string
			Snapshot string
		}
		if err := json.Unmarshal(read(reg+".json"), &entry); err != nil || entry.Snapshot != "" {
			t.Fatal("unexpected standalone registration", err)
		}
		data := read(entry.Build + ".build.json")
		var m staticBuild
		if revisionForContent(data) != entry.Build || json.Unmarshal(data, &m) != nil || m.Name != "galaxy" || len(m.Files) != 2 {
			t.Fatalf("invalid build: %s", data)
		}
		for _, file := range m.Files {
			ext := ".asset"
			if file.Path == "index.html" {
				ext = ".html"
			}
			content := read(file.Revision + ext)
			if len(content) != file.Size || revisionForContent(content) != file.Revision {
				t.Fatal("unverified asset")
			}
		}
		return entry.Build, m
	}
	write("index.html", `<!doctype html><script type="module" src="/assets/app.js"></script>`)
	write("assets/app.js", "export default 1")
	v1, b1 := build(5173)
	same, _ := build(4173)
	write("assets/app.js", "export default 2")
	v2, b2 := build(5173)
	if v1 != same || v1 == v2 || b1.Key != b2.Key || len(b1.Key) != 64 {
		t.Fatal("the project key must survive a rebuild and the version must track its content")
	}
	if _, err := persistPreview(root, 5173, "/", "/workspace/galaxy/dist/index.html", "/workspace/galaxy/dist"); err == nil {
		t.Fatal("ambiguous build")
	}
	for _, folder := range []string{"/workspace", "/workspace/galaxy", "/workspace/galaxy/dist/assets", "/workspace/../dist"} {
		if _, err := persistPreview(root, 5173, "/", "", folder); err == nil {
			t.Fatal("accepted source directory", folder)
		}
	}
	for _, name := range []string{".env", "assets/.private.json", "app.js.map", "package.json", "config.yaml", "secrets.json", "data with spaces.js", "too-large.js", "link.js"} {
		if name == "link.js" {
			if err := os.Symlink("assets/app.js", filepath.Join(dir, name)); err != nil {
				t.Fatal(err)
			}
		} else if name == "too-large.js" {
			write(name, strings.Repeat("a", maxFileBytes+1))
		} else {
			write(name, "no")
		}
		if _, err := persistPreview(root, 5173, "/", "", "/workspace/galaxy/dist"); err == nil {
			t.Fatal("accepted private or unsupported file", name)
		}
		if err := os.Remove(filepath.Join(dir, name)); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Remove(filepath.Join(dir, "index.html")); err != nil {
		t.Fatal(err)
	}
	if _, err := persistPreview(root, 5173, "/", "", "/workspace/galaxy/dist"); err == nil {
		t.Fatal("missing index.html")
	}
	write("index.html", "<html></html>")
	for i := 0; i < maxBuildFiles; i++ {
		write(fmt.Sprintf("assets/%d.png", i), "x")
	}
	if _, err := persistPreview(root, 5173, "/", "", "/workspace/galaxy/dist"); err == nil {
		t.Fatal("too many assets")
	}
}
