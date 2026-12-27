package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func TestNavigateAppAndThreadPreview(t *testing.T) {
	root := t.TempDir()
	const thread = "0bba14e0-21ca-4e45-a4e5-887fc0a740d1"
	listen := func(route string) int {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != route || r.Header.Get("Accept") != "text/html" || r.Method != "GET" {
				http.NotFound(w, r)
				return
			}
			w.Header().Add("Content-Type", "text/html; charset=utf-8")
			fmt.Fprint(w, "<h1>Do not return page contents</h1>")
		}))
		t.Cleanup(server.Close)
		return server.Listener.Addr().(*net.TCPAddr).Port
	}
	first, second := listen("/"), listen("/play")
	address := "http://127.0.0.1:" + strconv.Itoa(second) + "/play"
	for _, route := range []string{address, strings.TrimPrefix(address, "http://"), fmt.Sprintf("localhost:%d/play", second), fmt.Sprintf("%d/play", second)} {
		var output bytes.Buffer
		rpc := fmt.Sprintf(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"navigate_app","arguments":{"address":%q}}}`, route)
		if err := runAppPreviewMCP(strings.NewReader(rpc+"\n"), &output); err != nil {
			t.Fatal(err)
		}
		var res struct {
			Result struct{ StructuredContent localApp }
		}
		if json.Unmarshal(output.Bytes(), &res) != nil || res.Result.StructuredContent.Port != second || res.Result.StructuredContent.Path != "/play" || strings.Contains(output.String(), "Do not return") {
			t.Fatalf("unexpected navigation %s", output.String())
		}
	}
	if err := openThreadPreview(root, thread, []string{strconv.Itoa(first)}); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(root, previewFolder, thread+".json")
	check := func(port int, path string) {
		raw, err := os.ReadFile(file)
		var data localApp
		if err != nil || json.Unmarshal(raw, &data) != nil || data != (localApp{port, path}) {
			t.Fatalf("incorrect registration %v: %q", err, raw)
		}
	}
	check(first, "/")
	for _, id := range []string{"", "../../bad", thread + "/other"} {
		if openThreadPreview(root, id, []string{address}) == nil {
			t.Fatal("accepted invalid thread")
		}
	}
	for _, bad := range []string{"0", "65536", "8080", "https://localhost:5174", "https://example.org", "http://me@localhost:5174", "127.0.0.2:5173", address + "?secret", address + "#hash", address + "/../_tengri/", address + "/missing", fmt.Sprintf("%d/.tengri-previews/build", second)} {
		if openThreadPreview(root, thread, []string{bad}) == nil {
			t.Fatalf("accepted %q", bad)
		}
	}
	check(first, "/")
	if err := os.WriteFile(filepath.Join(root, "site.html"), []byte("<!doctype html><title>App</title>"), 0600); err != nil {
		t.Fatal(err)
	}
	key, err := persistPreview(root, second, "/original", "/workspace/site.html", "")
	if err != nil {
		t.Fatal(err)
	}
	if err := openThreadPreview(root, thread, []string{address, key}); err != nil {
		t.Fatal(err)
	}
	check(second, "/play")
	if err := openThreadPreview(root, thread, []string{strconv.Itoa(first), key}); err == nil {
		t.Fatal("reused a different port's build")
	}
	raw, _ := os.ReadFile(file)
	saved := revisionForContent(raw) + "-" + strconv.Itoa(second)
	if !bytes.Contains(raw, []byte(`"snapshot":`)) || !bytes.Contains(raw, []byte(`"build":`)) {
		t.Fatal("lost prepared build")
	}
	if err := os.WriteFile(filepath.Join(root, previewFolder, key+".json"), []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	if openThreadPreview(root, thread, []string{address, key}) == nil {
		t.Fatal("accepted edited registration")
	}
	check(second, "/play")
	if err := openThreadPreview(root, thread, []string{strconv.Itoa(first)}); err != nil {
		t.Fatal(err)
	}
	check(first, "/")
	record, err := readPreparedApp(root, second, saved)
	if err != nil || saved == key || record["path"] != "/play" || record["build"] == nil || record["snapshot"] == nil {
		t.Fatalf("returning to the previous app lost its build or route: %v", err)
	}
	raw, _ = os.ReadFile(file)
	if bytes.Contains(raw, []byte("build")) || bytes.Contains(raw, []byte("snapshot")) {
		t.Fatal("carried a prepared build across ports")
	}
}
