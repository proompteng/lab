package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"path/filepath"
	"regexp"
	"strconv"
)

var localAddress = regexp.MustCompile(`(?i)^(?:(?:http://)?(?:localhost|127\.0\.0\.1):)?([1-9][0-9]{3,4})(/[^?#]*)?$`)
var previewThread = regexp.MustCompile(`^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$`)

type appLocation struct {
	Address      string `json:"address"`
	Registration string `json:"registration,omitempty"`
}

func (dest appLocation) target() (localApp, error) {
	parts := localAddress.FindStringSubmatch(dest.Address)
	if parts == nil {
		return localApp{}, errors.New("use a workspace port or a local HTTP address such as localhost:5174/menu")
	}
	port, _ := strconv.Atoi(parts[1])
	app := localApp{Port: port, Path: parts[2]}
	if err := app.verify(); err != nil {
		return localApp{}, err
	}
	return app, nil
}

func navigateApp(arguments json.RawMessage) (map[string]any, error) {
	var dest appLocation
	decoder := json.NewDecoder(bytes.NewReader(arguments))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&dest) != nil || decoder.Decode(new(any)) != io.EOF {
		return nil, errors.New("supply a local app address and optional registration")
	}
	app, err := dest.target()
	if err != nil {
		return nil, err
	}
	if dest.Registration != "" {
		if _, err := readPreparedApp(workspacePath, app.Port, dest.Registration); err != nil {
			return nil, err
		}
	}
	return previewResult(app, dest.Registration), nil
}

// A navigation never silently associates an old build with a new server
// that happens to be using the same port. Reuse requires the original ID.
func readPreparedApp(root string, port int, id string) (map[string]any, error) {
	bad := errors.New("use this port's exact registration from show_app or omit it for a live view")
	if len(id) < 65 || id[64:] != "-"+strconv.Itoa(port) {
		return nil, bad
	}
	for _, r := range id[:64] {
		if !(r >= '0' && r <= '9' || r >= 'a' && r <= 'f') {
			return nil, bad
		}
	}
	w, err := newWorkspace(root)
	if err != nil {
		return nil, err
	}
	defer w.close()
	path := filepath.Join(previewFolder, id+".json")
	info, err := w.safeRoot.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 32<<10 {
		return nil, bad
	}
	f, err := w.safeRoot.Open(path)
	if err != nil {
		return nil, bad
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, 32<<10))
	var record map[string]any
	if err != nil || revisionForContent(data) != id[:64] || json.Unmarshal(data, &record) != nil || record["port"] != float64(port) {
		return nil, bad
	}
	return record, nil
}

// Running workspaces can use this command even when their already-started
// Codex process has no preview MCP server. It can change only the current
// conversation's private pointer. The desktop verifies it through discovery.
func openThreadPreview(root, thread string, args []string) error {
	if !previewThread.MatchString(thread) || len(args) < 1 || len(args) > 2 {
		return errors.New("usage from a Codex thread: nanoagent preview <local-address> [registration]")
	}
	app, err := (appLocation{Address: args[0]}).target()
	if err != nil {
		return err
	}
	record := map[string]any{"port": app.Port}
	if len(args) == 2 {
		record, err = readPreparedApp(root, app.Port, args[1])
		if err != nil {
			return err
		}
	}
	record["path"] = app.Path
	manifest, err := json.Marshal(record)
	if err != nil {
		return err
	}
	w, err := newWorkspace(root)
	if err != nil {
		return err
	}
	defer w.close()
	if err := preparePreviewFolder(w); err != nil {
		return err
	}
	// The thread pointer changes with every command. Also keep this exact
	// route and its build under a stable key for the desktop's app switcher.
	id := revisionForContent(manifest) + "-" + strconv.Itoa(app.Port)
	if err := writePreviewFile(w, previewFolder, id+".json", manifest); err != nil {
		return err
	}
	if err := writePreviewFile(w, previewFolder, thread+".json", manifest); err != nil {
		return err
	}
	fmt.Printf("App ready for preview at localhost:%d%s\n", app.Port, app.Path)
	return nil
}
