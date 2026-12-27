package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"
)

const (
	previewFolder = ".tengri-previews"
	maxBuildFiles = 128
	maxBuildBytes = 12 << 20
)

type staticBuild struct {
	Key   string       `json:"key"`
	Name  string       `json:"name"`
	Files []staticFile `json:"files"`
}

type staticFile struct {
	Path     string `json:"path"`
	Revision string `json:"revision"`
	Size     int    `json:"size"`
}

var assetName = regexp.MustCompile(`^[A-Za-z0-9_@~-][A-Za-z0-9_@.~+-]*$`)

func staticAsset(name string) bool {
	switch strings.ToLower(name) {
	case "package.json", "package-lock.json", "tsconfig.json", "credentials.json", "secrets.json":
		return false
	}
	switch strings.ToLower(filepath.Ext(name)) {
	case ".html", ".css", ".js", ".mjs", ".json", ".webmanifest", ".wasm", ".svg", ".png", ".jpg", ".jpeg", ".webp", ".gif", ".ico", ".avif", ".woff", ".woff2", ".ttf", ".otf", ".glb", ".gltf", ".bin", ".mp3", ".ogg", ".wav", ".mp4", ".webm":
		return true
	}
	return false
}

// Publication always requires a separate owner action in the desktop. The
// guest can prepare a private build, never choose a host or publish anything.
func persistPreview(root string, port int, appPath, snapshot, buildDir string) (string, error) {
	if snapshot == "" && buildDir == "" {
		return "", nil
	}
	if snapshot != "" && buildDir != "" {
		return "", errors.New("choose either snapshot or buildDir")
	}
	w, err := newWorkspace(root)
	if err != nil {
		return "", err
	}
	defer w.close()
	source := snapshot
	if buildDir != "" {
		source = strings.TrimSuffix(buildDir, "/")
		if !slices.Contains([]string{"dist", "build", "out"}, filepath.Base(source)) {
			return "", errors.New("choose the generated dist, build or out folder under /workspace")
		}
	} else if !strings.EqualFold(filepath.Ext(snapshot), ".html") {
		return "", errors.New("a saved preview requires a standalone .html build under /workspace")
	}
	relative, err := w.relative(source)
	if err != nil {
		return "", errors.New("choose a generated build under /workspace")
	}
	parent := ""
	for _, part := range strings.Split(relative, "/") {
		parent = filepath.Join(parent, part)
		info, err := w.safeRoot.Lstat(parent)
		if err != nil || strings.HasPrefix(part, ".") || info.Mode()&os.ModeSymlink != 0 {
			return "", errors.New("build paths cannot include links or hidden folders")
		}
	}
	if err := preparePreviewFolder(w); err != nil {
		return "", err
	}

	// A rebuild or a port change should update the same site. A different
	// project's index.html on that port should get its own site.
	entry := relative
	if buildDir != "" {
		entry = filepath.Join(relative, "index.html")
	}
	name := strings.TrimSuffix(filepath.Base(entry), filepath.Ext(entry))
	if name == "index" {
		dir := filepath.Dir(entry)
		if slices.Contains([]string{"dist", "build", "out"}, filepath.Base(dir)) {
			dir = filepath.Dir(dir)
		}
		name = filepath.Base(dir)
	}
	if name == "." || len(name) > 100 || strings.IndexFunc(name, func(r rune) bool { return r < 32 || r == 127 }) >= 0 {
		name = "Web app"
	}
	build := staticBuild{Key: revisionForContent([]byte("v1\x00" + entry)), Name: name}
	server := apiServer{workspace: w}
	total := 0
	entries := 0
	foundIndex := false
	var collect func(string, string, int) error
	collect = func(file, path string, depth int) error {
		entries++
		if (depth == 1 && slices.Contains([]string{"api", "v1", "_tengri"}, path)) || entries > 2*maxBuildFiles || depth > 12 || len(path) > 320 || (path != "" && !assetName.MatchString(filepath.Base(path))) {
			return errors.New("use a small static build with URL-safe paths and no hidden files")
		}
		info, err := w.safeRoot.Lstat(file)
		if err != nil {
			return errors.New("could not read static build")
		}
		if info.IsDir() && buildDir != "" {
			dir, err := w.safeRoot.Open(file)
			if err != nil {
				return err
			}
			names, readErr := dir.Readdirnames(2*maxBuildFiles + 1)
			dir.Close()
			if readErr != nil && !errors.Is(readErr, io.EOF) {
				return readErr
			}
			slices.Sort(names)
			for _, name := range names {
				if err := collect(filepath.Join(file, name), filepath.Join(path, name), depth+1); err != nil {
					return err
				}
			}
			return nil
		}
		if !info.Mode().IsRegular() || !staticAsset(filepath.Base(path)) {
			return fmt.Errorf("unsupported static asset %q; remove links, source maps and non-public files", path)
		}
		if len(build.Files) >= maxBuildFiles || info.Size() > maxFileBytes || int64(total)+info.Size() > maxBuildBytes {
			return errors.New("build exceeds 128 files, 4 MiB per file or 12 MiB total")
		}
		data, err := server.readFileSnapshot(w.displayRelative(file))
		if err != nil || total+len(data.content) > maxBuildBytes {
			return errors.New("could not read bounded static asset")
		}
		total += len(data.content)
		if path == "index.html" {
			if !utf8.Valid(data.content) || !strings.HasPrefix(http.DetectContentType(data.content), "text/html") {
				return errors.New("use a UTF-8 HTML document for the build entry point")
			}
			foundIndex = true
		}
		suffix := ".asset"
		if path == "index.html" {
			suffix = ".html"
		}
		if err := writePreviewFile(w, previewFolder, data.revision+suffix, data.content); err != nil {
			return err
		}
		build.Files = append(build.Files, staticFile{path, data.revision, len(data.content)})
		return nil
	}
	path := "index.html"
	if buildDir != "" {
		path = ""
	}
	if err := collect(relative, path, 0); err != nil {
		return "", err
	}
	if !foundIndex {
		return "", errors.New("the static build must contain index.html")
	}
	data, err := json.Marshal(build)
	if err != nil {
		return "", err
	}
	digest := revisionForContent(data)
	if err := writePreviewFile(w, previewFolder, digest+".build.json", data); err != nil {
		return "", err
	}
	registration := map[string]any{"port": port, "path": appPath, "build": digest}
	if snapshot != "" {
		registration["snapshot"] = build.Files[0].Revision
	}
	manifest, err := json.Marshal(registration)
	if err != nil {
		return "", err
	}
	key := revisionForContent(manifest) + "-" + strconv.Itoa(port)
	if err := writePreviewFile(w, previewFolder, key+".json", manifest); err != nil {
		return "", err
	}
	return key, nil
}

func preparePreviewFolder(w workspace) error {
	if err := w.safeRoot.Mkdir(previewFolder, 0700); err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	info, err := w.safeRoot.Lstat(previewFolder)
	if err != nil || !info.IsDir() {
		return errors.New("invalid preview directory")
	}
	return nil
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
