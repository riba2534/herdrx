package herdr

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"strings"
	"time"

	"github.com/riba2534/herdrx/internal/agent"
	"github.com/riba2534/herdrx/internal/dirlist"
)

// remoteReader is one framed python reader (dirlist, fileview): python3
// through the login shell of a basic SSH host, the daemon's whitelisted name
// on Tailcat, the request as JSON on stdin.
type remoteReader struct {
	sshCommand, daemonCommand string
	timeout                   time.Duration
	maxResponse               int
	// what names the reader in transport errors.
	what string
}

// read runs the reader and returns its JSON reply. A classified failure is a
// dirlist reason (fileview shares the values); the error is set only when the
// transport itself failed.
func (e *SSHEndpoint) read(ctx context.Context, reader remoteReader, request any) ([]byte, string, error) {
	tailcat := e.host.Transport == "tailcat"
	command := reader.sshCommand
	if tailcat {
		command = reader.daemonCommand
	} else if e.host.Transport != "" && e.host.Transport != "ssh" {
		return nil, dirlist.ReasonUnsupportedAgent, nil
	}
	payload, err := json.Marshal(request)
	if err != nil {
		return nil, dirlist.ReasonReadFailed, nil
	}
	runCtx, cancel := context.WithTimeout(ctx, reader.timeout)
	defer cancel()
	timedOut := func() bool { return ctx.Err() == nil && runCtx.Err() != nil }
	session, err := e.newSession(runCtx)
	if err != nil {
		if timedOut() {
			return nil, dirlist.ReasonTimeout, nil
		}
		return nil, dirlist.ReasonReadFailed, fmt.Errorf("open SSH session for %s: %w", reader.what, err)
	}
	defer session.Close()
	stop := context.AfterFunc(runCtx, func() { _ = session.Close() })
	defer stop()
	stdin, err := session.StdinPipe()
	if err != nil {
		return nil, dirlist.ReasonReadFailed, nil
	}
	stdout, err := session.StdoutPipe()
	if err != nil {
		return nil, dirlist.ReasonReadFailed, nil
	}
	stderr, err := tailcatStderr(session, tailcat)
	if err != nil {
		return nil, dirlist.ReasonReadFailed, nil
	}
	if err := session.Start(command); err != nil {
		switch {
		case timedOut():
			return nil, dirlist.ReasonTimeout, nil
		case tailcat:
			refusal, broken := tailcatStartFailure(err, stderr)
			switch {
			case broken != nil:
				return nil, dirlist.ReasonReadFailed, fmt.Errorf("start %s: %w", reader.what, broken)
			case refusal == agent.RefusedAccess:
				return nil, dirlist.ReasonRevoked, nil
			}
			// A daemon from before this reader refuses the unknown name.
			return nil, dirlist.ReasonUnsupportedAgent, nil
		}
		return nil, dirlist.ReasonReadFailed, nil
	}
	go drain(stderr)
	go func() {
		_, _ = stdin.Write(payload)
		_ = stdin.Close()
	}()
	data, readErr := io.ReadAll(io.LimitReader(stdout, int64(reader.maxResponse)+1))
	if len(data) > reader.maxResponse {
		_ = session.Close()
	}
	waitErr := session.Wait()
	switch {
	case timedOut():
		return nil, dirlist.ReasonTimeout, nil
	case ctx.Err() != nil:
		return nil, dirlist.ReasonReadFailed, ctx.Err()
	case len(data) > reader.maxResponse || readErr != nil:
		return nil, dirlist.ReasonReadFailed, nil
	case waitErr != nil:
		switch status := remoteExitStatus(waitErr); {
		case !tailcat && status == 127:
			return nil, dirlist.ReasonPythonUnavailable, nil
		case tailcat && status == agent.ExitRemoteReadTimeout:
			// The daemon gave up on a stuck read, or every read slot stayed busy.
			return nil, dirlist.ReasonTimeout, nil
		}
		return nil, dirlist.ReasonReadFailed, nil
	}
	if !tailcat {
		// The login shell's startup files print to the same stdout before
		// python3 starts: only the framed reply counts.
		var ok bool
		if data, ok = dirlist.Unframe(data); !ok {
			return nil, dirlist.ReasonReadFailed, nil
		}
	}
	return data, "", nil
}

// tailcatStderr opens stderr before Start on a Tailcat host: when the daemon
// refuses the exec request, the reason is written there, and the ssh library
// only copies stderr of a session that started. Basic SSH hosts keep the
// default of discarding it.
func tailcatStderr(session sshSession, tailcat bool) (io.Reader, error) {
	if !tailcat {
		return nil, nil
	}
	return session.StderrPipe()
}

// drain discards what a started session writes to an opened stderr, so it
// never holds the channel window.
func drain(stderr io.Reader) {
	if stderr != nil {
		_, _ = io.Copy(io.Discard, stderr)
	}
}

// tailcatStartFailure sorts out a failed Start on a Tailcat host. The ssh
// library reports a refused exec request as "ssh: command ... failed", and
// the daemon says why on stderr: an unknown command (an older daemon) or a
// connection it no longer accepts. Any other error means the request got no
// answer at all. The transport is broken then, and the error goes back so
// that the shared connection is dropped.
func tailcatStartFailure(err error, stderr io.Reader) (agent.ExecRefusal, error) {
	message := err.Error()
	if !strings.HasPrefix(message, "ssh: command ") || !strings.HasSuffix(message, " failed") {
		return 0, err
	}
	notice, _ := io.ReadAll(io.LimitReader(stderr, 4<<10))
	return agent.ClassifyRefusal(notice), nil
}
