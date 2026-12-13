package main

import (
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"unicode/utf8"
)

// Only an explicit HTML build is copied. The registry contains data, never
// a shell command to be executed when a conversation is reopened.
func savePreview(port int, appPath, path string) (string, error) {
	if path == "" {
		return "", nil
	}
	return persistPreview(workspacePath, port, appPath, path)
}

func persistPreview(root string, port int, appPath, path string) (string, error) {
	if !strings.EqualFold(filepath.Ext(path), ".html") {
		return "", errors.New("a saved preview requires a standalone .html build under /workspace")
	}
	w, err := newWorkspace(root)
	if err != nil {
		return "", err
	}
	defer w.close()
	server := apiServer{workspace: w}
	snapshot, err := server.readFileSnapshot(path)
	if err != nil || !utf8.Valid(snapshot.content) || !strings.HasPrefix(http.DetectContentType(snapshot.content), "text/html") {
		return "", errors.New("use a readable HTML document under /workspace, at most 4 MiB")
	}
	const folder = ".tengri-previews"
	if err := w.safeRoot.Mkdir(folder, 0700); err != nil && !errors.Is(err, os.ErrExist) {
		return "", err
	}
	info, err := w.safeRoot.Lstat(folder)
	if err != nil || !info.IsDir() {
		return "", errors.New("invalid preview directory")
	}
	if err := writePreviewFile(w, folder, snapshot.revision+".html", snapshot.content); err != nil {
		return "", err
	}
	// The MCP server can outlive an individual turn. Resolve the registration
	// through its structured tool result, never a process-wide thread ID.
	manifest, err := json.Marshal(map[string]any{"port": port, "path": appPath, "snapshot": snapshot.revision})
	if err != nil {
		return "", err
	}
	// Two routes may use the same single-page build on the same port.
	key := revisionForContent(manifest) + "-" + strconv.Itoa(port)
	if err := writePreviewFile(w, folder, key+".json", manifest); err != nil {
		return "", err
	}
	return key, nil
}

func writePreviewFile(w workspace, folder, name string, content []byte) error {
	tmp, file, err := createWorkspaceTemporaryFile(w, folder, 0600)
	if err != nil {
		return err
	}
	defer w.safeRoot.Remove(tmp)
	_, err = file.Write(content)
	closeErr := file.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return w.safeRoot.Rename(tmp, filepath.Join(folder, name))
}
