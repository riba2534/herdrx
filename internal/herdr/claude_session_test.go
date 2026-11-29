package herdr

import (
	"encoding/json"
	"strings"
	"testing"
)

const testClaudeSession = "4720c859-4662-4415-ad2d-8cb5e4ff2ecc"

func TestClaudeSessionIDAcceptsOnlyCanonicalClaudeEvidence(t *testing.T) {
	evidence := func(source, agent, kind, value string) *AgentSession {
		return &AgentSession{Source: source, Agent: agent, Kind: kind, Value: value}
	}
	for name, test := range map[string]struct {
		evidence *AgentSession
		want     string
	}{
		"id":           {evidence("herdr:claude", "claude", "id", testClaudeSession), testClaudeSession},
		"path":         {evidence("herdr:claude", "claude", "path", "/home/u/.claude/projects/-srv-proj/"+testClaudeSession+".jsonl"), testClaudeSession},
		"upper case":   {evidence("herdr:claude", "claude", "id", strings.ToUpper(testClaudeSession)), ""},
		"shell text":   {evidence("herdr:claude", "claude", "id", testClaudeSession+"; ls"), ""},
		"other file":   {evidence("herdr:claude", "claude", "path", "/tmp/"+testClaudeSession+".json"), ""},
		"other source": {evidence("herdr:codex", "claude", "id", testClaudeSession), ""},
		"other agent":  {evidence("herdr:claude", "codex", "id", testClaudeSession), ""},
		"unknown kind": {evidence("herdr:claude", "claude", "name", testClaudeSession), ""},
		"none":         {nil, ""},
	} {
		if got := ClaudeSessionID(test.evidence); got != test.want {
			t.Errorf("%s: got %q", name, got)
		}
	}
}

// The browser gets the session id the server reads from Herdr's evidence, never the evidence and its path.
func TestPaneJSONCarriesTheClaudeSessionIDInsteadOfTheEvidence(t *testing.T) {
	pane := Pane{ID: "p1", AgentSession: &AgentSession{Source: "herdr:claude", Agent: "claude", Kind: "path", Value: "/home/u/.claude/projects/-srv-proj/" + testClaudeSession + ".jsonl"}}
	encoded, err := json.Marshal(pane)
	if err != nil {
		t.Fatal(err)
	}
	var fields map[string]any
	if err := json.Unmarshal(encoded, &fields); err != nil {
		t.Fatal(err)
	}
	if fields["claude_session_id"] != testClaudeSession || fields["agent_session"] != nil || strings.Contains(string(encoded), "/home/u") {
		t.Fatalf("pane JSON %s", encoded)
	}
	encoded, _ = json.Marshal(Pane{ID: "p2", AgentSession: &AgentSession{Source: "herdr:codex", Agent: "codex", Kind: "id", Value: "x"}})
	if strings.Contains(string(encoded), "claude_session_id") {
		t.Fatalf("pane JSON %s", encoded)
	}
}
