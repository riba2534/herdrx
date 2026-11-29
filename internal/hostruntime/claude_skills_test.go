package hostruntime

import (
	"context"
	"io"
	"testing"

	"github.com/riba2534/herdrx/internal/agentlog"
	"github.com/riba2534/herdrx/internal/herdr"
)

type claudeSkillsTestEndpoint struct {
	testEndpoint
	result herdr.ClaudeSkillsResult
	err    error
}

func (e *claudeSkillsTestEndpoint) ClaudeSkills(context.Context, herdr.TranscriptScope, string) (herdr.ClaudeSkillsResult, error) {
	return e.result, e.err
}

func TestSharedHandleForwardsClaudeSkills(t *testing.T) {
	scope := herdr.TranscriptScope{PaneID: "pane-1", Agent: agentlog.AgentClaude, CWD: "/srv/proj"}
	endpoint := &claudeSkillsTestEndpoint{result: herdr.ClaudeSkillsResult{Skills: []agentlog.ClaudeSkill{{Name: "user-alpha"}}}}
	_, handle := openShared(t, endpoint)
	reader, ok := herdr.AsClaudeSkillsEndpoint(handle)
	if !ok {
		t.Fatal("shared handle hides the skill listing")
	}
	if got, err := reader.ClaudeSkills(context.Background(), scope, "token"); err != nil || len(got.Skills) != 1 || got.Skills[0].Name != "user-alpha" {
		t.Fatalf("got %+v err %v", got, err)
	}
	// 读不了是结果，不是连接故障。
	endpoint.result = herdr.ClaudeSkillsResult{Reason: herdr.ChatReasonSessionUnavailable}
	if got, err := reader.ClaudeSkills(context.Background(), scope, "token"); err != nil || got.Reason != herdr.ChatReasonSessionUnavailable || endpoint.closes.Load() != 0 {
		t.Fatalf("got %+v err %v closes %d", got, err, endpoint.closes.Load())
	}
	endpoint.err = io.EOF
	if _, err := reader.ClaudeSkills(context.Background(), scope, "token"); err != io.EOF || endpoint.closes.Load() != 1 {
		t.Fatalf("err %v closes %d", err, endpoint.closes.Load())
	}
	_, plain := openShared(t, new(testEndpoint))
	reader, _ = herdr.AsClaudeSkillsEndpoint(plain)
	if got, err := reader.ClaudeSkills(context.Background(), scope, "token"); err != nil || got.Reason != herdr.ChatReasonUnsupportedTransport {
		t.Fatalf("plain got %+v err %v", got, err)
	}
}
