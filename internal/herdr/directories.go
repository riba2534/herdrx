package herdr

import (
	"context"
	"encoding/json"

	"github.com/riba2534/herdrx/internal/dirlist"
)

// DirectoryEndpoint is an optional capability like LauncherEndpoint: the
// endpoint lists the subdirectories of one directory on its host. Every
// classified failure (an older daemon, no python3, a timeout) is a Result with
// Supported false; the error is set only when the transport itself failed.
type DirectoryEndpoint interface {
	Directories(context.Context, dirlist.Request) (dirlist.Result, error)
}

// Directories lists directly: the local Herdr shares this machine and user.
// A listing stuck on a dead mount is abandoned at the timeout.
func (e *LocalEndpoint) Directories(ctx context.Context, request dirlist.Request) (dirlist.Result, error) {
	ctx, cancel := context.WithTimeout(ctx, dirlist.Timeout)
	defer cancel()
	done := make(chan dirlist.Listing, 1)
	go func() { done <- dirlist.List(request) }()
	select {
	case listing := <-done:
		return dirlist.Found(listing), nil
	case <-ctx.Done():
		return dirlist.Unsupported(dirlist.ReasonTimeout), nil
	}
}

// directoryReader lists on the remote host.
var directoryReader = remoteReader{
	sshCommand:    dirlist.SSHCommand,
	daemonCommand: dirlist.Command,
	timeout:       dirlist.Timeout,
	maxResponse:   dirlist.MaxResponse,
	what:          "directory listing",
}

// Directories runs the listing on the remote host: python3 through the login
// shell of a basic SSH host, the daemon's whitelisted name on Tailcat. The
// request goes on stdin, so the path never reaches a command line.
func (e *SSHEndpoint) Directories(ctx context.Context, request dirlist.Request) (dirlist.Result, error) {
	data, reason, err := e.read(ctx, directoryReader, request)
	if reason != "" {
		return dirlist.Unsupported(reason), err
	}
	var listing dirlist.Listing
	if json.Unmarshal(data, &listing) != nil {
		return dirlist.Unsupported(dirlist.ReasonReadFailed), nil
	}
	return dirlist.Found(listing), nil
}
