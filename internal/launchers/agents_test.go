package launchers_test

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"testing"

	"github.com/riba2534/herdrx/internal/launchers"
	"github.com/riba2534/herdrx/internal/launchers/launcherstest"
)

func TestAgentsScriptSurvivesSingleQuoting(t *testing.T) {
	if strings.ContainsAny(launchers.AgentsScript, "'\\\n") {
		t.Fatalf("script = %q", launchers.AgentsScript)
	}
	if !strings.HasPrefix(launchers.AgentsSSHCommand, "sh -c '") || strings.Count(launchers.AgentsSSHCommand, "'") != 4 || strings.Contains(launchers.AgentsSSHCommand, `\`) {
		t.Fatalf("SSH command quoting: %q", launchers.AgentsSSHCommand)
	}
	for _, agent := range launchers.KnownAgents {
		if !launchers.ValidName(agent.Command) || !launchers.ValidName(agent.Kind) {
			t.Fatalf("agent %+v cannot be typed into a pane as it is", agent)
		}
	}
}

func TestParseAndFormatAgentsKeepOnlyKnownKinds(t *testing.T) {
	installed := launchers.ParseAgents([]byte("rc noise\nherdrx-agent codex\r\nherdrx-agent nope\nherdrx-agent claude extra\n herdrx-agent pi\nherdrx-agent claude\n"))
	if len(installed) != 2 || !installed["codex"] || !installed["claude"] {
		t.Fatalf("installed = %v", installed)
	}
	if got := string(launchers.FormatAgents(installed)); got != "herdrx-agent claude\nherdrx-agent codex\n" {
		t.Fatalf("format = %q", got)
	}
}

func TestAgentsResultJSONMatchesTheFrontendContract(t *testing.T) {
	found := launchers.AgentsFound(map[string]bool{"codex": true})
	found.Agents = found.Agents[:2]
	encoded, _ := json.Marshal(found)
	if want := `{"agents":[{"kind":"claude","name":"Claude Code","command":"claude","installed":false},{"kind":"codex","name":"Codex","command":"codex","installed":true}],"supported":true}`; string(encoded) != want {
		t.Fatalf("json = %s", encoded)
	}
	unsupported := launchers.AgentsUnsupported(launchers.ReasonUnsupportedAgent)
	if unsupported.Supported || unsupported.Reason != launchers.ReasonUnsupportedAgent || len(unsupported.Agents) != len(launchers.KnownAgents) {
		t.Fatalf("unsupported = %+v", unsupported)
	}
}

func TestRunAgentsReportsWhatTheLoginShellKnows(t *testing.T) {
	for _, shell := range []string{"sh", "bash", "dash", "zsh", "fish"} {
		t.Run(shell, func(t *testing.T) {
			launcherstest.IsolateAgents(t, shell)
			output, err := launchers.RunAgents(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			// Exactly the kinds reach descriptor 3: no alias body, no startup-file noise.
			if string(output) != string(launchers.FormatAgents(launcherstest.InstalledAgents)) {
				t.Fatalf("output = %q", output)
			}
			result := launchers.DiscoverAgents(context.Background())
			if !result.Supported || len(result.Agents) != len(launchers.KnownAgents) {
				t.Fatalf("result = %+v", result)
			}
			for _, agent := range result.Agents {
				if agent.Installed != launcherstest.InstalledAgents[agent.Kind] {
					t.Fatalf("%s installed = %v", agent.Kind, agent.Installed)
				}
			}
		})
	}
}

func TestRunAgentsFallsBackToShAndReportsNoShell(t *testing.T) {
	_, bin := launcherstest.IsolateAgents(t, "sh")
	t.Setenv("SHELL", "")
	t.Setenv("PATH", bin+":"+toolDir(t, map[string]string{"sh": "sh"}))
	if output, err := launchers.RunAgents(context.Background()); err != nil || string(output) != string(launchers.FormatAgents(launcherstest.InstalledAgents)) {
		t.Fatalf("output %q err %v", output, err)
	}
	t.Setenv("PATH", bin)
	if _, err := launchers.RunAgents(context.Background()); launchers.ReasonOf(err) != launchers.ReasonShellUnavailable {
		t.Fatalf("err = %v", err)
	}
	if result := launchers.DiscoverAgents(context.Background()); result.Supported || result.Reason != launchers.ReasonShellUnavailable || len(result.Agents) != len(launchers.KnownAgents) {
		t.Fatalf("result = %+v", result)
	}
}

// The wrapper adds /usr/local/bin to PATH, so a development machine may report
// more than the isolated agents: the reply must hold those, as kind lines only.
func TestAgentsSSHCommandUnderEachLoginShell(t *testing.T) {
	for _, shell := range []string{"sh", "bash", "dash", "zsh"} {
		t.Run(shell, func(t *testing.T) {
			tools := toolDir(t, map[string]string{"sh": "sh", "sleep": "sleep"})
			path, bin := launcherstest.IsolateAgents(t, shell)
			t.Setenv("PATH", bin+":"+tools)
			command := exec.Command(path, "-c", launchers.AgentsSSHCommand)
			command.Env = os.Environ()
			command.Stdin = strings.NewReader("typed into the channel\n")
			command.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
			output, err := command.Output()
			if err != nil {
				t.Fatalf("output %q err %v", output, err)
			}
			installed := launchers.ParseAgents(output)
			if string(launchers.FormatAgents(installed)) != string(output) {
				t.Fatalf("output has more than kind lines: %q", output)
			}
			for kind := range launcherstest.InstalledAgents {
				if !installed[kind] {
					t.Fatalf("%s missing from %q", kind, output)
				}
			}
		})
	}
}
