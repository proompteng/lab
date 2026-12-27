package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	pb "github.com/proompteng/lab/services/nanoagent/internal/guestpb"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func TestDownloadReadsOneRevisionWithinDownloads(t *testing.T) {
	api := testAPIServer(t)
	client, _ := rpcTestClient(t, api)
	dir := filepath.Join(api.workspace.root, "Downloads")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "June and Bai.mp4")
	bytes1 := bytes.Repeat([]byte{0, 1, 255}, maxFileBytes/3+10)
	if err := os.WriteFile(path, bytes1, 0600); err != nil {
		t.Fatal(err)
	}
	const link = "/workspace/Downloads/June and Bai.mp4"
	read := func(path string, at uint64, n uint32, version string, want codes.Code) *pb.FileContent {
		t.Helper()
		response, err := client.ReadFile(rpcTestContext(t), &pb.FileRead{Path: path, Download: &pb.DownloadRange{Offset: at, Length: n, Version: version}})
		if status.Code(err) != want {
			t.Fatalf("%q at %d: got %v, want %v", path, at, err, want)
		}
		return response
	}
	if _, err := client.ReadFile(rpcTestContext(t), &pb.FileRead{Path: link}); status.Code(err) != codes.ResourceExhausted {
		t.Fatalf("editor bound: %v", err)
	}
	chunk := read(link, 0, maxFileBytes, "", codes.OK)
	if chunk.Download == nil || chunk.Download.Size != uint64(len(bytes1)) || chunk.Download.Version == "" || chunk.Revision != revisionForContent(bytes1[:maxFileBytes]) || !bytes.Equal(chunk.Content, bytes1[:maxFileBytes]) {
		t.Fatal("wrong first range")
	}
	version := chunk.Download.Version
	end := read(link, maxFileBytes, 1024, version, codes.OK)
	if end.Download.Offset != maxFileBytes || end.Download.Version != version || !bytes.Equal(end.Content, bytes1[maxFileBytes:]) || end.Revision != revisionForContent(end.Content) {
		t.Fatal("wrong last range")
	}
	read(link, 10, 0, version, codes.InvalidArgument)
	read(link, 10, maxFileBytes+1, "", codes.InvalidArgument)
	read(link, ^uint64(0), 1, "", codes.InvalidArgument)
	read(link, 0, 1, "not-a-version", codes.InvalidArgument)
	read(link, 0, 1, strings.Repeat("c", 64), codes.Aborted)
	for _, p := range []string{"/workspace/lab/README.md", "/workspace/Downloads/../lab/README.md", "/workspace/Downloads/.hidden", "/workspace/Downloads/a/.b", "/workspace/Downloads/x?y"} {
		read(p, 0, 1, "", codes.InvalidArgument)
	}
	if err := os.Symlink("June and Bai.mp4", filepath.Join(dir, "pointer")); err != nil {
		t.Fatal(err)
	}
	read("/workspace/Downloads/pointer", 0, 1, "", codes.InvalidArgument)
	if err := os.Mkdir(filepath.Join(dir, "output"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "output", "film"), []byte("film"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("output", filepath.Join(dir, "shortcut")); err != nil {
		t.Fatal(err)
	}
	read("/workspace/Downloads/output", 0, 1, "", codes.InvalidArgument)
	read("/workspace/Downloads/shortcut/film", 0, 1, "", codes.InvalidArgument)
	read("/workspace/Downloads/output/film", 0, 1, "", codes.OK)
	if err := os.WriteFile(path+".next", bytes1, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(path+".next", path); err != nil {
		t.Fatal(err)
	}
	read(link, 4, 8, version, codes.Aborted)
	next := read(link, 4, 8, "", codes.OK)
	if err := os.Truncate(path, 0); err != nil {
		t.Fatal(err)
	}
	read(link, 4, 8, next.Download.Version, codes.Aborted)
	empty := read(link, 0, 8, "", codes.OK)
	if len(empty.Content) != 0 || empty.Download.Size != 0 || empty.Revision != revisionForContent(nil) {
		t.Fatal("invalid empty download")
	}
}
