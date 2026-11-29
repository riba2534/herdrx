package launchers

import (
	"context"
	"strings"
)

// KnownAgent is one agent the new menu can start: the name it is shown by and
// the command typed into a new pane to start it.
type KnownAgent struct {
	Kind    string `json:"kind"`
	Name    string `json:"name"`
	Command string `json:"command"`
}

// KnownAgents is the menu order.
var KnownAgents = []KnownAgent{
	{"claude", "Claude Code", "claude"},
	{"codex", "Codex", "codex"},
	{"pi", "Pi", "pi"},
	{"opencode", "OpenCode", "opencode"},
	{"cursor", "Cursor", "agent"},
	{"copilot", "Copilot", "copilot"},
	{"amp", "Amp", "amp"},
	{"gemini", "Gemini", "gemini"},
	{"grok", "Grok", "grok"},
	{"antigravity", "Antigravity", "agy"},
	{"hermes", "Hermes", "hermes"},
	{"kimi", "Kimi", "kimi"},
	{"kiro", "Kiro", "kiro-cli"},
	{"omp", "oh-my-pi", "omp"},
	{"qoder", "Qoder", "qodercli"},
}

// HostAgent is HostAgent in web/src/types.ts.
type HostAgent struct {
	KnownAgent
	// Installed: the shell of a new pane knows the command.
	Installed bool `json:"installed"`
}

// AgentsResult is HostAgentsResult in web/src/types.ts. Like Result, every
// failure is a result with Supported false and a Reason; Agents then lists the
// known agents with Installed false.
type AgentsResult struct {
	Agents    []HostAgent `json:"agents"`
	Supported bool        `json:"supported"`
	Reason    string      `json:"reason,omitempty"`
}

func hostAgents(installed map[string]bool) []HostAgent {
	list := make([]HostAgent, len(KnownAgents))
	for index, agent := range KnownAgents {
		list[index] = HostAgent{KnownAgent: agent, Installed: installed[agent.Kind]}
	}
	return list
}

// AgentsUnsupported returns the result for a host that could not be asked.
func AgentsUnsupported(reason string) AgentsResult {
	return AgentsResult{Agents: hostAgents(nil), Supported: false, Reason: reason}
}

// AgentsFound wraps the kinds a host reported.
func AgentsFound(installed map[string]bool) AgentsResult {
	return AgentsResult{Agents: hostAgents(installed), Supported: true}
}

// DiscoverAgents runs the probe on this machine and parses what it printed.
func DiscoverAgents(ctx context.Context) AgentsResult {
	output, err := RunAgents(ctx)
	if err != nil {
		return AgentsUnsupported(ReasonOf(err))
	}
	return AgentsFound(ParseAgents(output))
}

// AgentsDaemonCommand is the exact exec name the access daemon accepts for
// the agent probe, with no arguments, like AgentCommand.
const AgentsDaemonCommand = "herdrx-agents"

// agentLinePrefix starts every line AgentsScript prints.
const agentLinePrefix = "herdrx-agent "

// AgentsScript asks a shell whether it knows each agent's command (a file on
// PATH, an alias or a function) and prints, on file descriptor 3 only, one
// `herdrx-agent <kind>` line for those it does. It is a single line every
// POSIX shell and fish read the same way. A quoted command word is never
// alias-expanded, and like Script the text has no single quote or backslash.
var AgentsScript = func() string {
	var builder strings.Builder
	for _, agent := range KnownAgents {
		builder.WriteString(`"type" ` + agent.Command + ` >/dev/null 2>&1 && "echo" herdrx-agent ` + agent.Kind + ` >&3; `)
	}
	return builder.String() + `"true"`
}()

// ParseAgents keeps the known kinds among the probe's lines and drops
// everything else.
func ParseAgents(output []byte) map[string]bool {
	installed := make(map[string]bool)
	for _, line := range strings.Split(string(output), "\n") {
		kind, ok := strings.CutPrefix(strings.TrimRight(line, "\r"), agentLinePrefix)
		if !ok {
			continue
		}
		for _, agent := range KnownAgents {
			if agent.Kind == kind {
				installed[kind] = true
			}
		}
	}
	return installed
}

// FormatAgents writes the installed kinds in the probe's own line format, so
// the daemon re-emits only what it parsed.
func FormatAgents(installed map[string]bool) []byte {
	var builder strings.Builder
	for _, agent := range KnownAgents {
		if installed[agent.Kind] {
			builder.WriteString(agentLinePrefix + agent.Kind + "\n")
		}
	}
	return []byte(builder.String())
}

// AgentsSSHCommand is the probe for a basic SSH host: the same wrapper as
// SSHCommand around the login shell ($SHELL, sh without it).
var AgentsSSHCommand = "sh -c '" + sshWrapper("", `"${SHELL:-sh}"`) + "' herdrx-agents '" + AgentsScript + "'"
