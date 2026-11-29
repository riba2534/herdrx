package herdr

import (
	"context"
	"encoding/json"
	"fmt"
	"io"

	"github.com/riba2534/herdrx/internal/agent"
	"github.com/riba2534/herdrx/internal/dirlist"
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

// File reads on the remote host the way Directories lists: python3 through
// the login shell of a basic SSH host, the daemon's whitelisted name on
// Tailcat, the request on stdin.
func (e *SSHEndpoint) File(ctx context.Context, request fileview.Request) (fileview.Result, error) {
	tailcat := e.host.Transport == "tailcat"
	command := fileview.SSHCommand
	if tailcat {
		command = fileview.Command
	} else if e.host.Transport != "" && e.host.Transport != "ssh" {
		return fileview.Unsupported(fileview.ReasonUnsupportedAgent), nil
	}
	payload, err := json.Marshal(request)
	if err != nil {
		return fileview.Unsupported(fileview.ReasonReadFailed), nil
	}
	runCtx, cancel := context.WithTimeout(ctx, fileview.Timeout)
	defer cancel()
	timedOut := func() bool { return ctx.Err() == nil && runCtx.Err() != nil }
	session, err := e.newSession(runCtx)
	if err != nil {
		if timedOut() {
			return fileview.Unsupported(fileview.ReasonTimeout), nil
		}
		return fileview.Unsupported(fileview.ReasonReadFailed), fmt.Errorf("open SSH session for file preview: %w", err)
	}
	defer session.Close()
	stop := context.AfterFunc(runCtx, func() { _ = session.Close() })
	defer stop()
	stdin, err := session.StdinPipe()
	if err != nil {
		return fileview.Unsupported(fileview.ReasonReadFailed), nil
	}
	stdout, err := session.StdoutPipe()
	if err != nil {
		return fileview.Unsupported(fileview.ReasonReadFailed), nil
	}
	if err := session.Start(command); err != nil {
		switch {
		case timedOut():
			return fileview.Unsupported(fileview.ReasonTimeout), nil
		case tailcat:
			// A daemon from before the preview refuses the unknown name.
			return fileview.Unsupported(fileview.ReasonUnsupportedAgent), nil
		}
		return fileview.Unsupported(fileview.ReasonReadFailed), nil
	}
	go func() {
		_, _ = stdin.Write(payload)
		_ = stdin.Close()
	}()
	data, readErr := io.ReadAll(io.LimitReader(stdout, fileview.MaxResponse+1))
	if len(data) > fileview.MaxResponse {
		_ = session.Close()
	}
	waitErr := session.Wait()
	switch {
	case timedOut():
		return fileview.Unsupported(fileview.ReasonTimeout), nil
	case ctx.Err() != nil:
		return fileview.Unsupported(fileview.ReasonReadFailed), ctx.Err()
	case len(data) > fileview.MaxResponse || readErr != nil:
		return fileview.Unsupported(fileview.ReasonReadFailed), nil
	case waitErr != nil:
		switch status := remoteExitStatus(waitErr); {
		case !tailcat && status == 127:
			return fileview.Unsupported(fileview.ReasonPythonUnavailable), nil
		case tailcat && status == agent.ExitRemoteReadTimeout:
			// The daemon gave up on a stuck read, or every read slot stayed busy.
			return fileview.Unsupported(fileview.ReasonTimeout), nil
		}
		return fileview.Unsupported(fileview.ReasonReadFailed), nil
	}
	var file fileview.File
	if !tailcat {
		// The login shell's startup files print to the same stdout before
		// python3 starts: only the framed reply counts.
		var ok bool
		if data, ok = dirlist.Unframe(data); !ok {
			return fileview.Unsupported(fileview.ReasonReadFailed), nil
		}
	}
	if json.Unmarshal(data, &file) != nil {
		return fileview.Unsupported(fileview.ReasonReadFailed), nil
	}
	return fileview.Found(file), nil
}
