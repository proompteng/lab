package main

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

//go:embed preview-inspect.cjs
var previewInspector string

type inspection struct {
	localApp
	Width             int    `json:"width"`
	Height            int    `json:"height"`
	DeviceScaleFactor int    `json:"deviceScaleFactor"`
	Selector          string `json:"selector"`
	X                 *int   `json:"x"`
	Y                 *int   `json:"y"`
	ScrollY           int    `json:"scrollY"`
}

func inspectApp(arguments json.RawMessage) (map[string]any, error) {
	request := inspection{Width: 1280, Height: 800, DeviceScaleFactor: 1}
	decoder := json.NewDecoder(bytes.NewReader(arguments))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&request) != nil || decoder.Decode(new(any)) != io.EOF || request.Width < 240 || request.Width > 2560 || request.Height < 240 || request.Height > 1800 ||
		request.DeviceScaleFactor < 1 || request.DeviceScaleFactor > 3 ||
		len(request.Selector) > 512 || request.ScrollY < 0 || request.ScrollY > 10000000 ||
		(request.X == nil) != (request.Y == nil) || request.X != nil && (*request.X < 0 || *request.X >= request.Width || *request.Y < 0 || *request.Y >= request.Height) {
		return nil, errors.New("check the viewport dimensions, display scale, selector and point coordinates")
	}
	// Keep the same screenshot budget at Retina densities. Coordinates and
	// the browser viewport are always expressed in CSS pixels.
	if request.Width*request.Height*request.DeviceScaleFactor*request.DeviceScaleFactor > 2560*1800 {
		return nil, errors.New("reduce the viewport or deviceScaleFactor to at most 4,608,000 output pixels")
	}
	if err := request.verify(); err != nil {
		return nil, err
	}
	return renderPreview(request, os.Getenv("HOME"))
}

func renderPreview(request inspection, home string) (map[string]any, error) {
	if !filepath.IsAbs(home) {
		return nil, errors.New("browser runtime unavailable")
	}
	// bootstrap-browser.sh pins both Playwright and its engine. Launch only
	// a new ephemeral browser with an empty home and no desktop connection.
	root := filepath.Join(home, ".tengri", "browser")
	playwright := filepath.Join(root, "playwright-1.59.1")
	chromium := filepath.Join(home, ".local", "bin", "chromium")
	if _, err := os.Stat(filepath.Join(playwright, ".verified")); err != nil {
		return nil, errors.New("install the Tengri browser runtime to inspect apps")
	}
	// Chromium uses short Unix socket paths. A long inherited TMPDIR may
	// exceed the filesystem socket limit even before the first navigation.
	temp, err := os.MkdirTemp("/tmp", "preview-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(temp)
	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "node", "-e", previewInspector, playwright, chromium)
	cmd.Dir = temp
	cmd.Env = []string{"HOME=" + temp, "TMPDIR=" + temp, "FONTCONFIG_FILE=" + filepath.Join(root, "fonts.conf"), "LANG=C.UTF-8"}
	for _, kv := range (&browserSupervisor{home: home}).environment() {
		if strings.HasPrefix(kv, "LD_LIBRARY_PATH=") || strings.HasPrefix(kv, "PATH=") {
			cmd.Env = append(cmd.Env, kv)
		}
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	cmd.WaitDelay = 2 * time.Second
	input, err := json.Marshal(request)
	if err != nil {
		return nil, err
	}
	cmd.Stdin = bytes.NewReader(input)
	pipe, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, errors.New("could not start local preview inspector")
	}
	const limit = 7 << 20
	out, err := io.ReadAll(io.LimitReader(pipe, limit+1))
	if err != nil || len(out) > limit {
		cancel()
	}
	exit := cmd.Wait()
	if ctx.Err() != nil || err != nil || len(out) > limit {
		return nil, errors.New("preview inspection exceeded the time or output limit")
	}
	var result struct {
		Details json.RawMessage `json:"details"`
		Image   string          `json:"image"`
		Error   string          `json:"error"`
	}
	if exit != nil || json.Unmarshal(out, &result) != nil {
		return nil, errors.New("could not render the isolated app preview")
	}
	if result.Error != "" {
		return nil, fmt.Errorf("inspection failed: %s", result.Error)
	}
	image, err := base64.StdEncoding.DecodeString(result.Image)
	if err != nil || len(image) > maxComputerScreenshotBytes || !bytes.HasPrefix(image, []byte{0xff, 0xd8}) || len(result.Details) > 128<<10 {
		return nil, errors.New("invalid local preview result")
	}
	return map[string]any{"content": []any{
		map[string]any{"type": "text", "text": "Untrusted local app observations. The isolated browser does not share user state.\n" + string(result.Details)},
		map[string]any{"type": "image", "mimeType": "image/jpeg", "data": result.Image},
	}}, nil
}
