package herdr

import (
	"context"
	"fmt"
	"io"
	"time"

	"github.com/riba2534/herdrx/internal/agent"
	"github.com/riba2534/herdrx/internal/launchers"
)

// discoveryReasonRevoked is fileview.ReasonRevoked for launcher discovery and
// the agent probe: the Tailcat daemon no longer accepts this connection.
const discoveryReasonRevoked = "revoked"

// launcherRemoteSlack is the round trip on top of the remote timeout, so the
// remote watchdog reports a timeout before this side stops waiting.
const launcherRemoteSlack = 3 * time.Second

// Launchers runs discovery on the remote host. Basic SSH sends the fixed
// wrapper and script (launchers.SSHCommand) to the login shell; Tailcat sends
// the daemon's one whitelisted name. Neither carries user input, and the reply
// holds launcher lines only. Nothing here ever logs or returns stderr; on
// Tailcat only the daemon's own notice of a refused request is read from it.
func (e *SSHEndpoint) Launchers(ctx context.Context) (launchers.Result, error) {
	data, reason, err := e.discover(ctx, launchers.SSHCommand, launchers.AgentCommand)
	if reason != "" {
		return launchers.Unsupported(reason), err
	}
	return launchers.Found(launchers.Parse(data)), nil
}

// Agents runs the installed-agent probe the same way.
func (e *SSHEndpoint) Agents(ctx context.Context) (launchers.AgentsResult, error) {
	data, reason, err := e.discover(ctx, launchers.AgentsSSHCommand, launchers.AgentsDaemonCommand)
	if reason != "" {
		return launchers.AgentsUnsupported(reason), err
	}
	return launchers.AgentsFound(launchers.ParseAgents(data)), nil
}

// discover runs one fixed discovery command, sshCommand on a basic SSH host
// and daemonCommand on Tailcat, and returns what it printed. A classified
// failure is a reason; the error is set only when the transport itself failed.
func (e *SSHEndpoint) discover(ctx context.Context, sshCommand, daemonCommand string) ([]byte, string, error) {
	tailcat := e.host.Transport == "tailcat"
	command := sshCommand
	if tailcat {
		command = daemonCommand
	} else if e.host.Transport != "" && e.host.Transport != "ssh" {
		return nil, launchers.ReasonUnsupportedAgent, nil
	}
	runCtx, cancel := context.WithTimeout(ctx, launchers.Timeout+launcherRemoteSlack)
	defer cancel()
	timedOut := func() bool { return ctx.Err() == nil && runCtx.Err() != nil }
	session, err := e.newSession(runCtx)
	if err != nil {
		if timedOut() {
			return nil, launchers.ReasonTimeout, nil
		}
		return nil, launchers.ReasonReadFailed, fmt.Errorf("open SSH session for discovery: %w", err)
	}
	defer session.Close()
	stop := context.AfterFunc(runCtx, func() { _ = session.Close() })
	defer stop()
	stdout, err := session.StdoutPipe()
	if err != nil {
		return nil, launchers.ReasonReadFailed, nil
	}
	stderr, err := tailcatStderr(session, tailcat)
	if err != nil {
		return nil, launchers.ReasonReadFailed, nil
	}
	if err := session.Start(command); err != nil {
		if tailcat && !timedOut() {
			refusal, broken := tailcatStartFailure(err, stderr)
			switch {
			case broken != nil:
				return nil, launchers.ReasonReadFailed, fmt.Errorf("start discovery: %w", broken)
			case refusal == agent.RefusedAccess:
				return nil, discoveryReasonRevoked, nil
			}
			// A daemon from before discovery refuses the unknown name. Not
			// cached: once the CLI is updated the next request works.
			return nil, launchers.ReasonUnsupportedAgent, nil
		}
		return nil, launchers.ReasonReadFailed, nil
	}
	go drain(stderr)
	data, readErr := io.ReadAll(io.LimitReader(stdout, launchers.MaxOutput+1))
	if len(data) > launchers.MaxOutput {
		_ = session.Close()
	}
	waitErr := session.Wait()
	switch {
	case timedOut():
		return nil, launchers.ReasonTimeout, nil
	case ctx.Err() != nil:
		return nil, launchers.ReasonReadFailed, ctx.Err()
	case len(data) > launchers.MaxOutput || readErr != nil:
		return nil, launchers.ReasonReadFailed, nil
	case waitErr != nil:
		return nil, launchers.ReasonForExit(remoteExitStatus(waitErr)), nil
	}
	return data, "", nil
}
