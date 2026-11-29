package herdr

import (
	"context"
	"encoding/json"
	"fmt"
	"io"

	"github.com/riba2534/herdrx/internal/agent"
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

// Directories runs the listing on the remote host: python3 through the login
// shell of a basic SSH host, the daemon's whitelisted name on Tailcat. The
// request goes on stdin, so the path never reaches a command line.
func (e *SSHEndpoint) Directories(ctx context.Context, request dirlist.Request) (dirlist.Result, error) {
	tailcat := e.host.Transport == "tailcat"
	command := dirlist.SSHCommand
	if tailcat {
		command = dirlist.Command
	} else if e.host.Transport != "" && e.host.Transport != "ssh" {
		return dirlist.Unsupported(dirlist.ReasonUnsupportedAgent), nil
	}
	payload, err := json.Marshal(request)
	if err != nil {
		return dirlist.Unsupported(dirlist.ReasonReadFailed), nil
	}
	runCtx, cancel := context.WithTimeout(ctx, dirlist.Timeout)
	defer cancel()
	timedOut := func() bool { return ctx.Err() == nil && runCtx.Err() != nil }
	session, err := e.newSession(runCtx)
	if err != nil {
		if timedOut() {
			return dirlist.Unsupported(dirlist.ReasonTimeout), nil
		}
		return dirlist.Unsupported(dirlist.ReasonReadFailed), fmt.Errorf("open SSH session for directory listing: %w", err)
	}
	defer session.Close()
	stop := context.AfterFunc(runCtx, func() { _ = session.Close() })
	defer stop()
	stdin, err := session.StdinPipe()
	if err != nil {
		return dirlist.Unsupported(dirlist.ReasonReadFailed), nil
	}
	stdout, err := session.StdoutPipe()
	if err != nil {
		return dirlist.Unsupported(dirlist.ReasonReadFailed), nil
	}
	stderr, err := tailcatStderr(session, tailcat)
	if err != nil {
		return dirlist.Unsupported(dirlist.ReasonReadFailed), nil
	}
	if err := session.Start(command); err != nil {
		switch {
		case timedOut():
			return dirlist.Unsupported(dirlist.ReasonTimeout), nil
		case tailcat:
			refusal, broken := tailcatStartFailure(err, stderr)
			switch {
			case broken != nil:
				return dirlist.Unsupported(dirlist.ReasonReadFailed), fmt.Errorf("start directory listing: %w", broken)
			case refusal == agent.RefusedAccess:
				return dirlist.Unsupported(dirlist.ReasonRevoked), nil
			}
			// A daemon from before the picker refuses the unknown name.
			return dirlist.Unsupported(dirlist.ReasonUnsupportedAgent), nil
		}
		return dirlist.Unsupported(dirlist.ReasonReadFailed), nil
	}
	go drain(stderr)
	go func() {
		_, _ = stdin.Write(payload)
		_ = stdin.Close()
	}()
	data, readErr := io.ReadAll(io.LimitReader(stdout, dirlist.MaxResponse+1))
	if len(data) > dirlist.MaxResponse {
		_ = session.Close()
	}
	waitErr := session.Wait()
	switch {
	case timedOut():
		return dirlist.Unsupported(dirlist.ReasonTimeout), nil
	case ctx.Err() != nil:
		return dirlist.Unsupported(dirlist.ReasonReadFailed), ctx.Err()
	case len(data) > dirlist.MaxResponse || readErr != nil:
		return dirlist.Unsupported(dirlist.ReasonReadFailed), nil
	case waitErr != nil:
		switch status := remoteExitStatus(waitErr); {
		case !tailcat && status == 127:
			return dirlist.Unsupported(dirlist.ReasonPythonUnavailable), nil
		case tailcat && status == agent.ExitRemoteReadTimeout:
			// The daemon gave up on a stuck read, or every read slot stayed busy.
			return dirlist.Unsupported(dirlist.ReasonTimeout), nil
		}
		return dirlist.Unsupported(dirlist.ReasonReadFailed), nil
	}
	var listing dirlist.Listing
	if !tailcat {
		// The login shell's startup files print to the same stdout before
		// python3 starts: only the framed reply counts.
		var ok bool
		if data, ok = dirlist.Unframe(data); !ok {
			return dirlist.Unsupported(dirlist.ReasonReadFailed), nil
		}
	}
	if json.Unmarshal(data, &listing) != nil {
		return dirlist.Unsupported(dirlist.ReasonReadFailed), nil
	}
	return dirlist.Found(listing), nil
}
