package herdr

import (
	"context"
	"encoding/json"

	"github.com/riba2534/herdrx/internal/fileview"
)

// FileEndpoint is an optional capability like DirectoryEndpoint: the endpoint
// reads one text file on its host for the chat view's preview. Every
// classified failure (an older daemon, no python3, a timeout) is a Result with
// Supported false; the error is set only when the transport itself failed.
type FileEndpoint interface {
	File(context.Context, fileview.Request) (fileview.Result, error)
}

// File reads directly: the local Herdr shares this machine and user. A read
// stuck on a dead mount is abandoned at the timeout.
func (e *LocalEndpoint) File(ctx context.Context, request fileview.Request) (fileview.Result, error) {
	ctx, cancel := context.WithTimeout(ctx, fileview.Timeout)
	defer cancel()
	done := make(chan fileview.File, 1)
	go func() { done <- fileview.Read(request) }()
	select {
	case file := <-done:
		return fileview.Found(file), nil
	case <-ctx.Done():
		return fileview.Unsupported(fileview.ReasonTimeout), nil
	}
}

// fileReader reads on the remote host the way directoryReader lists.
var fileReader = remoteReader{
	sshCommand:    fileview.SSHCommand,
	daemonCommand: fileview.Command,
	timeout:       fileview.Timeout,
	maxResponse:   fileview.MaxResponse,
	what:          "file preview",
}

// File reads on the remote host the way Directories lists: python3 through
// the login shell of a basic SSH host, the daemon's whitelisted name on
// Tailcat, the request on stdin.
func (e *SSHEndpoint) File(ctx context.Context, request fileview.Request) (fileview.Result, error) {
	data, reason, err := e.read(ctx, fileReader, request)
	if reason != "" {
		return fileview.Unsupported(reason), err
	}
	var file fileview.File
	if json.Unmarshal(data, &file) != nil {
		return fileview.Unsupported(fileview.ReasonReadFailed), nil
	}
	return fileview.Found(file), nil
}
