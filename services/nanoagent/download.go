package main

import (
	"errors"
	"fmt"
	"os"
	"strings"

	pb "github.com/proompteng/lab/services/nanoagent/internal/guestpb"
	"golang.org/x/sys/unix"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// The file identity covers atomic replacement and edits in place. The SHA-256
// revision on FileContent still authenticates just the bytes in this response.
func downloadVersion(file *os.File) (uint64, string, error) {
	var s unix.Stat_t
	if err := unix.Fstat(int(file.Fd()), &s); err != nil {
		return 0, "", err
	}
	if s.Mode&unix.S_IFMT != unix.S_IFREG || s.Size < 0 {
		return 0, "", errNotRegularFile
	}
	key := fmt.Sprintf("%d/%d/%d/%d/%d/%d/%d", s.Dev, s.Ino, s.Size, s.Mtim.Sec, s.Mtim.Nsec, s.Ctim.Sec, s.Ctim.Nsec)
	return uint64(s.Size), revisionForContent([]byte(key)), nil
}

func (server *apiServer) readDownload(path string, part *pb.DownloadRange) (*pb.FileContent, error) {
	if part.Length == 0 || part.Length > maxFileBytes || (part.Version != "" && (part.Version == missingFileRevision || !isValidExpectedRevision(part.Version))) {
		return nil, status.Error(codes.InvalidArgument, "invalid download range")
	}
	server.fileMutationMu.RLock()
	defer server.fileMutationMu.RUnlock()
	relative, err := server.workspace.relative(path)
	if err != nil || !strings.HasPrefix(relative, "Downloads/") || strings.Contains(relative, "/.") || strings.ContainsAny(relative, "\\?#") {
		return nil, status.Error(codes.InvalidArgument, "choose a file in Downloads")
	}
	// Open the complete path in one operation. A terminal or application can
	// replace a parent directory independently of the editor's mutation lock.
	root, err := server.workspace.safeRoot.Open(".")
	if err != nil {
		return nil, rpcOperationError(err)
	}
	defer root.Close()
	fd, err := unix.Openat2(int(root.Fd()), relative, &unix.OpenHow{
		Flags:   unix.O_RDONLY | unix.O_CLOEXEC | unix.O_NONBLOCK | unix.O_NOCTTY,
		Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS,
	})
	if errors.Is(err, unix.ELOOP) || errors.Is(err, unix.EXDEV) || errors.Is(err, unix.ENOTDIR) {
		return nil, rpcOperationError(errNotRegularFile)
	}
	if err != nil {
		return nil, rpcOperationError(err)
	}
	file := os.NewFile(uintptr(fd), relative)
	defer file.Close()
	size, version, err := downloadVersion(file)
	if err != nil {
		return nil, rpcOperationError(err)
	}
	changed := status.Error(codes.Aborted, "the file changed during download")
	if part.Version != "" && part.Version != version {
		return nil, changed
	}
	if part.Offset > size || (part.Offset == size && size > 0) {
		return nil, status.Error(codes.InvalidArgument, "offset exceeds file size")
	}
	data := make([]byte, min(uint64(part.Length), size-part.Offset))
	if len(data) > 0 {
		if _, err := file.ReadAt(data, int64(part.Offset)); err != nil {
			return nil, changed
		}
	}
	_, after, err := downloadVersion(file)
	if err != nil {
		return nil, rpcOperationError(err)
	}
	if after != version {
		return nil, changed
	}
	return &pb.FileContent{Content: data, ContentType: "application/octet-stream", Revision: revisionForContent(data), Download: &pb.DownloadInfo{Offset: part.Offset, Size: size, Version: version}}, nil
}
