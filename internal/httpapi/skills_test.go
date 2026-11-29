package httpapi

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"

	"github.com/riba2534/herdrx/internal/agentlog"
	"github.com/riba2534/herdrx/internal/dirlist"
	"github.com/riba2534/herdrx/internal/herdr"
	"github.com/riba2534/herdrx/internal/store"
)

// skillsTestEndpoint 在对话记录的假端点上加 skill 读取能力。
type skillsTestEndpoint struct {
	transcriptTestEndpoint
	result     herdr.ClaudeSkillsResult
	err        error
	skillCalls int
	skillScope herdr.TranscriptScope
	session    string
}

func (e *skillsTestEndpoint) ClaudeSkills(_ context.Context, scope herdr.TranscriptScope, session string) (herdr.ClaudeSkillsResult, error) {
	e.skillCalls++
	e.skillScope = scope
	e.session = session
	return e.result, e.err
}

func (f *transcriptFixture) skillsURL(paneID, query string) string {
	target := f.server + "/api/hosts/" + f.host.ID + "/panes/" + url.PathEscape(paneID) + "/skills"
	if query != "" {
		target += "?" + query
	}
	return target
}

func TestSkillsScopeComesFromServerSidePaneFacts(t *testing.T) {
	cases := []struct{ cwd, foreground, want string }{
		{"/srv/fallback", "/srv/foreground", "/srv/foreground"},
		{"/srv/fallback", "", "/srv/fallback"},
		{"", "", ""},
	}
	for _, test := range cases {
		endpoint := &skillsTestEndpoint{
			transcriptTestEndpoint: transcriptTestEndpoint{snapshot: agentPane(agentlog.AgentClaude, test.cwd, test.foreground)},
			result:                 herdr.ClaudeSkillsResult{Skills: []agentlog.ClaudeSkill{{Name: "user-alpha", Description: "Synthetic skill."}, {Name: "example-plugin:review"}}},
		}
		fixture := newTranscriptFixture(t, endpoint)
		payload := requestJSON(t, fixture.client, "GET", fixture.skillsURL("w1:p1", "session=abc-DEF_123&cwd=/forged&agent=codex"), fixture.csrf, nil, 200)
		if endpoint.skillCalls != 1 || endpoint.session != "abc-DEF_123" {
			t.Fatalf("calls %d session %q", endpoint.skillCalls, endpoint.session)
		}
		if endpoint.skillScope != (herdr.TranscriptScope{PaneID: "w1:p1", Agent: agentlog.AgentClaude, CWD: test.want}) {
			t.Fatalf("scope escaped server-owned facts: %+v", endpoint.skillScope)
		}
		skills, ok := payload["skills"].([]any)
		if !ok || len(skills) != 2 || skills[0].(map[string]any)["description"] != "Synthetic skill." || skills[1].(map[string]any)["name"] != "example-plugin:review" {
			t.Fatalf("payload = %v", payload)
		}
		if _, present := payload["reason"]; present {
			t.Fatalf("payload = %v", payload)
		}
	}
}

func TestSkillsRejectsMalformedSessions(t *testing.T) {
	endpoint := &skillsTestEndpoint{transcriptTestEndpoint: transcriptTestEndpoint{snapshot: agentPane(agentlog.AgentClaude, "/srv/proj", "")}}
	fixture := newTranscriptFixture(t, endpoint)
	for _, broken := range []string{"session=a%2Fb", "session=x%20y", "session=..%2F..%2Fetc", "session=" + strings.Repeat("a", transcriptTokenMaxBytes+1)} {
		response := requestJSON(t, fixture.client, "GET", fixture.skillsURL("w1:p1", broken), fixture.csrf, nil, 400)
		if response["code"] != "invalid_session" {
			t.Fatalf("%s: %v", broken[:min(len(broken), 32)], response)
		}
	}
	if fixture.pool.opened != 0 || endpoint.skillCalls != 0 {
		t.Fatal("malformed session reached the host connection")
	}

	// 没带 session 交给能力层判 session_unavailable，接口不替它下结论。
	requestJSON(t, fixture.client, "GET", fixture.skillsURL("w1:p1", ""), fixture.csrf, nil, 200)
	if endpoint.skillCalls != 1 || endpoint.session != "" {
		t.Fatalf("calls %d session %q", endpoint.skillCalls, endpoint.session)
	}
}

func TestSkillsErrors(t *testing.T) {
	endpoint := &skillsTestEndpoint{transcriptTestEndpoint: transcriptTestEndpoint{snapshot: agentPane(agentlog.AgentClaude, "/srv/proj", ""), snapshotErr: errors.New("dial failed")}}
	fixture := newTranscriptFixture(t, endpoint)

	response := requestJSON(t, fixture.client, "GET", fixture.skillsURL("w1:p1", "session=s1"), fixture.csrf, nil, 502)
	if response["code"] != "skills_unavailable" {
		t.Fatalf("snapshot failure payload = %v", response)
	}
	endpoint.snapshotErr = nil
	requestJSON(t, fixture.client, "GET", fixture.skillsURL("w9:p9", "session=s1"), fixture.csrf, nil, 404)
	requestJSON(t, fixture.client, "GET", fixture.skillsURL("-bad", "session=s1"), fixture.csrf, nil, 400)
	if endpoint.skillCalls != 0 {
		t.Fatal("capability layer called for a missing or invalid pane")
	}
	endpoint.err = errors.New("reader exploded")
	response = requestJSON(t, fixture.client, "GET", fixture.skillsURL("w1:p1", "session=s1"), fixture.csrf, nil, 502)
	if response["code"] != "skills_unavailable" {
		t.Fatalf("reader failure payload = %v", response)
	}
}

// 没有 skill 能力的端点照实回 unsupported_transport，不报 5xx。
func TestSkillsMissingCapabilityDegradesHonestly(t *testing.T) {
	for name, endpoint := range map[string]herdr.Endpoint{
		"plain":           &transcriptPlainEndpoint{snapshot: agentPane(agentlog.AgentClaude, "/srv/proj", "")},
		"transcript only": &transcriptTestEndpoint{snapshot: agentPane(agentlog.AgentClaude, "/srv/proj", "")},
	} {
		fixture := newTranscriptFixture(t, endpoint)
		payload := requestJSON(t, fixture.client, "GET", fixture.skillsURL("w1:p1", "session=s1"), fixture.csrf, nil, 200)
		if payload["reason"] != herdr.ChatReasonUnsupportedTransport {
			t.Fatalf("%s: payload = %v", name, payload)
		}
		if skills, ok := payload["skills"].([]any); !ok || len(skills) != 0 {
			t.Fatalf("%s: skills is not an empty array: %v", name, payload["skills"])
		}
	}
}

func TestSkillsResponseShape(t *testing.T) {
	endpoint := &skillsTestEndpoint{
		transcriptTestEndpoint: transcriptTestEndpoint{snapshot: agentPane(agentlog.AgentClaude, "/srv/proj", "")},
		result:                 herdr.ClaudeSkillsResult{Reason: herdr.ChatReasonSessionUnavailable},
	}
	fixture := newTranscriptFixture(t, endpoint)

	request, err := http.NewRequest(http.MethodGet, fixture.skillsURL("w1:p1", "session=s1"), nil)
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("X-CSRF-Token", fixture.csrf)
	response, err := fixture.client.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != 200 || response.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("status %d Cache-Control %q", response.StatusCode, response.Header.Get("Cache-Control"))
	}

	payload := requestJSON(t, fixture.client, "GET", fixture.skillsURL("w1:p1", "session=s1"), fixture.csrf, nil, 200)
	if payload["reason"] != herdr.ChatReasonSessionUnavailable {
		t.Fatalf("payload = %v", payload)
	}
	if skills, ok := payload["skills"].([]any); !ok || len(skills) != 0 {
		t.Fatalf("skills = %v", payload["skills"])
	}
	if _, present := payload["stale"]; present {
		t.Fatalf("payload = %v", payload)
	}

	endpoint.result = herdr.ClaudeSkillsResult{Skills: []agentlog.ClaudeSkill{{Name: "head-alpha"}}, Stale: true}
	payload = requestJSON(t, fixture.client, "GET", fixture.skillsURL("w1:p1", "session=s1"), fixture.csrf, nil, 200)
	if payload["stale"] != true {
		t.Fatalf("payload = %v", payload)
	}
}

// 刚唤醒的会话：缓存里那份 snapshot 还是 shell，现取一次再读，不拿旧的报 unsupported_agent。
func TestSkillsRefreshesASnapshotThatLostTheAgent(t *testing.T) {
	endpoint := &skillsTestEndpoint{transcriptTestEndpoint: transcriptTestEndpoint{snapshot: agentPane("", "/srv/proj", "")}}
	fixture := newTranscriptFixture(t, endpoint)
	ctx := t.Context()
	if err := fixture.db.PutAgentHibernation(ctx, store.AgentHibernation{HostID: fixture.host.ID, PaneID: "w1:p1", SessionID: hibernateTestSession,
		Title: "t", AgentStatus: "done", StateChangeSeq: 1, State: store.HibernationHibernated}); err != nil {
		t.Fatal(err)
	}
	requestJSON(t, fixture.client, "GET", fixture.skillsURL("w1:p1", "session=s1"), fixture.csrf, nil, 200)
	if endpoint.skillScope.Agent != agentlog.AgentClaude || endpoint.snapshots != 1 {
		t.Fatalf("hibernated read: agent %q snapshots %d", endpoint.skillScope.Agent, endpoint.snapshots)
	}

	endpoint.snapshot = agentPane(agentlog.AgentClaude, "/srv/proj", "")
	fixture.api.dropHibernation(ctx, fixture.host.ID, "w1:p1")
	requestJSON(t, fixture.client, "GET", fixture.skillsURL("w1:p1", "session=s1"), fixture.csrf, nil, 200)
	if endpoint.skillScope.Agent != agentlog.AgentClaude || endpoint.snapshots != 2 {
		t.Fatalf("read after wake: agent %q snapshots %d", endpoint.skillScope.Agent, endpoint.snapshots)
	}
	requestJSON(t, fixture.client, "GET", fixture.skillsURL("w1:p1", "session=s1"), fixture.csrf, nil, 200)
	if endpoint.snapshots != 2 {
		t.Fatalf("snapshots = %d, want the fresh snapshot reused", endpoint.snapshots)
	}
}

// 非 owner 一律 404，且不打开任何连接。
func TestSkillsIsOwnerScoped(t *testing.T) {
	endpoint := &skillsTestEndpoint{transcriptTestEndpoint: transcriptTestEndpoint{snapshot: agentPane(agentlog.AgentClaude, "/srv/proj", "")}}
	fixture := newTranscriptFixture(t, endpoint)

	member, err := fixture.api.createUserRecord(credentialsRequest{Email: "member@example.test", Password: "fixture-member-password", DisplayName: "Member"}, "user")
	if err != nil {
		t.Fatal(err)
	}
	if err = fixture.db.CreateUser(context.Background(), member); err != nil {
		t.Fatal(err)
	}
	if err = fixture.db.CreateHost(context.Background(), store.Host{ID: "member-host", OwnerID: member.ID, Name: "Member", Transport: "ssh", Port: 22}); err != nil {
		t.Fatal(err)
	}

	for _, host := range []string{"member-host", "no-such-host"} {
		target := strings.Replace(fixture.skillsURL("w1:p1", "session=s1"), fixture.host.ID, host, 1)
		requestJSON(t, fixture.client, "GET", target, fixture.csrf, nil, 404)
	}
	if fixture.pool.opened != 0 || endpoint.skillCalls != 0 {
		t.Fatal("non-owner request reached the host")
	}
}

// 只记越界拒绝，且只有 pane；正常读取不记，也不冒充 transcript.opened。
func TestSkillsAuditsOnlyDenials(t *testing.T) {
	endpoint := &skillsTestEndpoint{
		transcriptTestEndpoint: transcriptTestEndpoint{snapshot: agentPane(agentlog.AgentClaude, "/srv/proj", "")},
		result:                 herdr.ClaudeSkillsResult{Skills: []agentlog.ClaudeSkill{{Name: "user-alpha", Description: "Synthetic skill."}}},
	}
	fixture := newTranscriptFixture(t, endpoint)

	requestJSON(t, fixture.client, "GET", fixture.skillsURL("w1:p1", "session=sealed-token"), fixture.csrf, nil, 200)
	for _, action := range []string{"skills.denied", "transcript.opened"} {
		rows, err := fixture.db.ListAudit(context.Background(), store.AuditFilter{Action: action})
		if err != nil || len(rows) != 0 {
			t.Fatalf("%s rows = %v %v", action, rows, err)
		}
	}

	endpoint.result = herdr.ClaudeSkillsResult{Reason: herdr.ChatReasonReadDenied}
	requestJSON(t, fixture.client, "GET", fixture.skillsURL("w1:p1", "session=sealed-token"), fixture.csrf, nil, 200)
	denied, err := fixture.db.ListAudit(context.Background(), store.AuditFilter{Action: "skills.denied"})
	if err != nil || len(denied) != 1 {
		t.Fatalf("denied audit = %v %v", denied, err)
	}
	if denied[0].UserID != fixture.owner || denied[0].TargetID != fixture.host.ID {
		t.Fatalf("denied audit = %+v", denied[0])
	}
	details := string(denied[0].Details)
	if !strings.Contains(details, `"w1:p1"`) || strings.Contains(details, "sealed-token") {
		t.Fatalf("denied audit details = %s", details)
	}
}

// skillDirsTestEndpoint 再加上 skills 目录的列举；没登记的目录按不存在回。
type skillDirsTestEndpoint struct {
	skillsTestEndpoint
	listings map[string]dirlist.Result
	listErr  error
	listed   []string
}

func (e *skillDirsTestEndpoint) Directories(_ context.Context, request dirlist.Request) (dirlist.Result, error) {
	e.listed = append(e.listed, request.Path)
	if e.listErr != nil {
		return dirlist.Unsupported(dirlist.ReasonReadFailed), e.listErr
	}
	if listing, ok := e.listings[request.Path]; ok {
		return listing, nil
	}
	return dirlist.Found(dirlist.Listing{Error: "not_found"}), nil
}

func skillDirListing(dir string, names ...string) dirlist.Result {
	entries := make([]dirlist.Entry, 0, len(names))
	for _, name := range names {
		entries = append(entries, dirlist.Entry{Name: name, Link: true})
	}
	return dirlist.Found(dirlist.Listing{Path: dir, Home: "/home/u", Entries: entries})
}

func skillsPayload(t *testing.T, payload map[string]any) []string {
	t.Helper()
	var got []string
	for _, item := range payload["skills"].([]any) {
		skill := item.(map[string]any)
		entry := skill["name"].(string)
		if skill["manual"] == true {
			entry += " (manual)"
		}
		if description, ok := skill["description"].(string); ok {
			entry += ": " + description
		}
		got = append(got, entry)
	}
	return got
}

// 清单里没有的目录名补在后面、标手动调用、不带描述；用户和项目两处去重，清单里已有的不重复。
func TestSkillsFillsInManualSkillsFromSkillDirectories(t *testing.T) {
	endpoint := &skillDirsTestEndpoint{
		skillsTestEndpoint: skillsTestEndpoint{
			transcriptTestEndpoint: transcriptTestEndpoint{snapshot: agentPane(agentlog.AgentClaude, "/srv/fallback", "/srv/proj")},
			result:                 herdr.ClaudeSkillsResult{Skills: []agentlog.ClaudeSkill{{Name: "user-alpha", Description: "Synthetic skill."}, {Name: "example-plugin:review"}}},
		},
		listings: map[string]dirlist.Result{
			"~/.claude/skills":         skillDirListing("/home/u/.claude/skills", "manual-beta", "scratch-space", "user-alpha"),
			"/srv/proj/.claude/skills": skillDirListing("/srv/proj/.claude/skills", "manual-beta", "project-gamma"),
		},
	}
	fixture := newTranscriptFixture(t, endpoint)

	payload := requestJSON(t, fixture.client, "GET", fixture.skillsURL("w1:p1", "session=s1"), fixture.csrf, nil, 200)
	want := []string{"user-alpha: Synthetic skill.", "example-plugin:review", "manual-beta (manual)", "scratch-space (manual)", "project-gamma (manual)"}
	if got := skillsPayload(t, payload); !slices.Equal(got, want) {
		t.Fatalf("skills = %q, want %q", got, want)
	}
	if !slices.Equal(endpoint.listed, []string{"~/.claude/skills", "/srv/proj/.claude/skills"}) {
		t.Fatalf("listed = %q", endpoint.listed)
	}
	if _, present := payload["manual"]; present {
		t.Fatalf("payload = %v", payload)
	}

	// 项目没有自己的 skills 目录是常态，不算没列成。
	other := &skillDirsTestEndpoint{skillsTestEndpoint: endpoint.skillsTestEndpoint, listings: endpoint.listings}
	other.snapshot = agentPane(agentlog.AgentClaude, "/srv/other", "")
	fixture = newTranscriptFixture(t, other)
	payload = requestJSON(t, fixture.client, "GET", fixture.skillsURL("w1:p1", "session=s1"), fixture.csrf, nil, 200)
	if got := skillsPayload(t, payload); len(got) != 4 || got[3] != "scratch-space (manual)" {
		t.Fatalf("skills = %q", got)
	}
	if _, present := payload["manual"]; present || !slices.Equal(other.listed, []string{"~/.claude/skills", "/srv/other/.claude/skills"}) {
		t.Fatalf("payload = %v listed = %q", payload, other.listed)
	}
}

// 读不了会话记录或清单还没写出来时不去列目录。
func TestSkillsFillsInOnlyWhenTheListingExists(t *testing.T) {
	endpoint := &skillDirsTestEndpoint{
		skillsTestEndpoint: skillsTestEndpoint{transcriptTestEndpoint: transcriptTestEndpoint{snapshot: agentPane(agentlog.AgentClaude, "/srv/proj", "")}},
		listings:           map[string]dirlist.Result{"~/.claude/skills": skillDirListing("/home/u/.claude/skills", "manual-beta")},
	}
	fixture := newTranscriptFixture(t, endpoint)
	for _, result := range []herdr.ClaudeSkillsResult{{}, {Reason: herdr.ChatReasonSessionUnavailable}, {Reason: herdr.ChatReasonReadDenied}} {
		endpoint.result = result
		payload := requestJSON(t, fixture.client, "GET", fixture.skillsURL("w1:p1", "session=s1"), fixture.csrf, nil, 200)
		if skills := payload["skills"].([]any); len(skills) != 0 {
			t.Fatalf("%+v: skills = %v", result, skills)
		}
	}
	if len(endpoint.listed) != 0 {
		t.Fatalf("listed = %q", endpoint.listed)
	}
}

// 旧 Tailcat 受控端没有目录命令、传输失败时照常回清单，并说明手动调用的可能没补全。
func TestSkillsManualFillInDegradesHonestly(t *testing.T) {
	transcript := herdr.ClaudeSkillsResult{Skills: []agentlog.ClaudeSkill{{Name: "user-alpha"}}}
	oldDaemon := &skillDirsTestEndpoint{
		skillsTestEndpoint: skillsTestEndpoint{transcriptTestEndpoint: transcriptTestEndpoint{snapshot: agentPane(agentlog.AgentClaude, "/srv/proj", "")}, result: transcript},
		listings: map[string]dirlist.Result{
			"~/.claude/skills":         dirlist.Unsupported(dirlist.ReasonUnsupportedAgent),
			"/srv/proj/.claude/skills": dirlist.Unsupported(dirlist.ReasonUnsupportedAgent),
		},
	}
	broken := &skillDirsTestEndpoint{
		skillsTestEndpoint: skillsTestEndpoint{transcriptTestEndpoint: transcriptTestEndpoint{snapshot: agentPane(agentlog.AgentClaude, "/srv/proj", "")}, result: transcript},
		listErr:            errors.New("channel closed"),
	}
	noLister := &skillsTestEndpoint{transcriptTestEndpoint: transcriptTestEndpoint{snapshot: agentPane(agentlog.AgentClaude, "/srv/proj", "")}, result: transcript}
	for name, test := range map[string]struct {
		endpoint herdr.Endpoint
		want     string
	}{
		"old daemon":      {oldDaemon, dirlist.ReasonUnsupportedAgent},
		"transport error": {broken, dirlist.ReasonReadFailed},
		"no capability":   {noLister, dirlist.ReasonUnsupportedAgent},
	} {
		fixture := newTranscriptFixture(t, test.endpoint)
		payload := requestJSON(t, fixture.client, "GET", fixture.skillsURL("w1:p1", "session=s1"), fixture.csrf, nil, 200)
		if payload["manual"] != test.want || !slices.Equal(skillsPayload(t, payload), []string{"user-alpha"}) {
			t.Fatalf("%s: payload = %v", name, payload)
		}
		if _, present := payload["reason"]; present {
			t.Fatalf("%s: payload = %v", name, payload)
		}
	}
}
