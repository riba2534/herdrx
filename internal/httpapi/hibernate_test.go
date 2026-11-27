package httpapi

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/riba2534/herdrx/internal/herdr"
	"github.com/riba2534/herdrx/internal/store"
)

const (
	hibernateTestSession = "4720c859-4662-4415-ad2d-8cb5e4ff2ecc"
	// hibernateTestMarker stands in for whatever an alias expansion puts on the
	// command line; it must never reach the database or the audit log.
	hibernateTestMarker = "argv-marker-not-for-storage"
	hibernateTestPrompt = "user@host ~/proj $ "
)

func promptHash(line string) string {
	sum := sha256.Sum256([]byte(line))
	return hex.EncodeToString(sum[:])
}

// hibernateTestEndpoint plays one Claude pane w1:p2 whose zsh (pid 41) runs
// Claude (pid 52) until /exit and Enter arrive. exitTo picks what that does:
// "shell" returns to zsh, "blocked" shows the background-work confirmation,
// "stuck" changes nothing, "closed" closes the pane with Claude. Esc on the
// confirmation restores the idle screen.
// hintReads keeps Claude's resume hint as the last line for that many reads
// after the exit, before the shell draws its prompt.
// Text typed at the shell prompt shows after it, followed by suggest (what zsh
// autosuggestions would draw); rejectFill has Herdr refuse that input.
// afterExit runs once Claude has returned to the shell.
type hibernateTestEndpoint struct {
	mu          sync.Mutex
	snapshot    herdr.Snapshot
	screen      string
	idle        string
	blocked     string
	running     bool
	argv        []string
	exitTo      string
	closed      bool
	rejectExit  bool
	typed       string
	hintReads   int
	suggest     string
	rejectFill  bool
	afterExit   func(*hibernateTestEndpoint)
	log         []byte // Claude 会话记录；nil 表示没有
	calls       []promptCall
	snapshotErr error // Snapshot fails with it when set
}

func newHibernateTestEndpoint(screen string) *hibernateTestEndpoint {
	return &hibernateTestEndpoint{
		snapshot: herdr.Snapshot{
			FocusedTabID: "w1:t1",
			Panes: []herdr.Pane{{ID: "w1:p2", WorkspaceID: "w1", TabID: "w1:t2", TerminalID: "term_2", Agent: "claude", AgentStatus: "idle", CWD: "/srv/proj",
				TerminalTitleStripped: "Fix login", AgentSession: &herdr.AgentSession{Source: "herdr:claude", Agent: "claude", Kind: "id", Value: hibernateTestSession}}},
			Agents: []herdr.Agent{{Name: "claude", Agent: "claude", AgentStatus: "idle", PaneID: "w1:p2", WorkspaceID: "w1", TabID: "w1:t2", StateChangeSeq: 7}},
		},
		screen:  screen,
		idle:    screen,
		running: true,
		argv:    []string{"claude", "--settings", `{"apiKeyHelper":"echo ` + hibernateTestMarker + `"}`, "--allow-dangerously-skip-permissions", "--session-id", hibernateTestSession},
		exitTo:  "shell",
		log:     []byte(`{"type":"user","timestamp":"2026-11-20T10:00:00.000Z","message":{"content":"fix the login"}}` + "\n"),
	}
}

func (e *hibernateTestEndpoint) Snapshot(context.Context) (herdr.Snapshot, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.snapshotErr != nil {
		return herdr.Snapshot{}, e.snapshotErr
	}
	return e.snapshot, nil
}

func (e *hibernateTestEndpoint) Call(ctx context.Context, method string, params any) (json.RawMessage, error) {
	if (method == "pane.send_input" || method == "pane.send_keys") && ctx.Err() != nil {
		return nil, ctx.Err()
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	values, _ := params.(map[string]any)
	e.calls = append(e.calls, promptCall{method, values})
	if e.closed {
		return nil, &herdr.APIError{Code: "pane_not_found", Message: "pane not found"}
	}
	switch method {
	case "pane.read":
		screen := e.screen
		if !e.running && e.hintReads > 0 {
			if e.hintReads--; e.hintReads == 0 {
				e.screen = hibernateTestPrompt
			}
		}
		return json.Marshal(map[string]any{"type": "pane_read", "read": map[string]any{"text": screen}})
	case "pane.process_info":
		group, leader := 41, map[string]any{"pid": 41, "name": "zsh", "argv": []string{"-zsh"}}
		if e.running {
			group, leader = 52, map[string]any{"pid": 52, "name": "claude", "argv": e.argv}
		}
		return json.Marshal(map[string]any{"type": "pane_process_info", "process_info": map[string]any{"pane_id": "w1:p2", "shell_pid": 41, "foreground_process_group_id": group, "foreground_processes": []any{leader}}})
	case "pane.send_input":
		if (e.rejectExit && values["text"] == "/exit") || (e.rejectFill && !e.running) {
			return nil, &herdr.APIError{Code: "pane_not_found", Message: "pane not found"}
		}
		e.typed += values["text"].(string)
		if keys, _ := values["keys"].([]string); slices.Contains(keys, "Enter") {
			if e.typed == "/exit" {
				switch e.exitTo {
				case "shell":
					e.running, e.screen = false, hibernateTestPrompt
					if e.hintReads > 0 {
						e.screen = "Resume this session with:\nclaude --resume " + hibernateTestSession + "\n"
					}
					if e.afterExit != nil {
						e.afterExit(e)
					}
				case "blocked":
					e.screen = e.blocked
				case "closed":
					e.closed, e.snapshot.Panes, e.snapshot.Agents = true, nil, nil
				}
			}
			e.typed = ""
		} else if !e.running {
			e.screen = hibernateTestPrompt + e.typed + e.suggest
		}
		return json.RawMessage(`{}`), nil
	case "pane.send_keys":
		if keys, _ := values["keys"].([]string); slices.Contains(keys, "esc") && e.blocked != "" && e.screen == e.blocked {
			e.screen = e.idle
		}
		return json.RawMessage(`{}`), nil
	}
	return nil, errors.New("unexpected method " + method)
}

// inputs lists what reached the terminal in order: "text|keys" for
// send_input and "keys[...]" for send_keys.
func (e *hibernateTestEndpoint) inputs() []string {
	e.mu.Lock()
	defer e.mu.Unlock()
	var out []string
	for _, call := range e.calls {
		keys, _ := json.Marshal(call.params["keys"])
		switch call.method {
		case "pane.send_input":
			out = append(out, call.params["text"].(string)+"|"+string(keys))
		case "pane.send_keys":
			out = append(out, "keys"+string(keys))
		}
	}
	return out
}

func (e *hibernateTestEndpoint) callsOf(method string) []promptCall {
	e.mu.Lock()
	defer e.mu.Unlock()
	var out []promptCall
	for _, call := range e.calls {
		if call.method == method {
			out = append(out, call)
		}
	}
	return out
}

func (e *hibernateTestEndpoint) ClaudeLog(_ context.Context, cwd, sessionID string, offset int64) (herdr.ClaudeLogChunk, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.log == nil || cwd != "/srv/proj" || sessionID != hibernateTestSession {
		return herdr.ClaudeLogChunk{}, herdr.ErrClaudeLogMissing
	}
	return herdr.ClaudeLogChunk{Data: e.log[min(offset, int64(len(e.log))):], Size: int64(len(e.log)), Identity: "1:2"}, nil
}

func (*hibernateTestEndpoint) OpenTerminal(context.Context, herdr.TerminalOpen) (herdr.TerminalProcess, error) {
	return nil, errors.New("hibernation must not open a terminal stream")
}
func (*hibernateTestEndpoint) StageImage(context.Context, string, io.Reader) (string, error) {
	return "", errors.New("unexpected")
}
func (*hibernateTestEndpoint) Close() error { return nil }

type hibernateFixture struct {
	*sessionFixture
	host      store.Host
	endpoint  *hibernateTestEndpoint
	candidate herdr.Agent
}

// newHibernateFixture is the session fixture's host with one idle Claude pane
// started from the Web client through the xcc launcher.
func newHibernateFixture(t *testing.T, screen string) *hibernateFixture {
	t.Helper()
	base := newSessionFixture(t)
	endpoint := newHibernateTestEndpoint(screen)
	base.pool.endpoint = endpoint
	ctx := context.Background()
	host, err := base.db.HostByID(ctx, base.owner, "session-host")
	if err != nil {
		t.Fatal(err)
	}
	if err := base.db.RecordAgentLaunch(ctx, store.AgentLaunch{HostID: host.ID, SessionID: hibernateTestSession, PaneID: "w1:p2", TerminalID: "term_2", Launcher: "xcc"}); err != nil {
		t.Fatal(err)
	}
	return &hibernateFixture{sessionFixture: base, host: host, endpoint: endpoint, candidate: endpoint.snapshot.Agents[0]}
}

func (f *hibernateFixture) hibernate(settings store.HibernationSettings) string {
	outcome, _ := f.api.hibernatePane(context.Background(), f.host, settings, f.endpoint, f.candidate)
	return outcome
}

func (f *hibernateFixture) row(t *testing.T) (store.AgentHibernation, error) {
	t.Helper()
	return f.db.AgentHibernation(context.Background(), f.host.ID, "w1:p2")
}

func (f *hibernateFixture) audits(t *testing.T) []store.AuditEntry {
	t.Helper()
	entries, err := f.db.ListAudit(context.Background(), store.AuditFilter{Page: store.Page{Limit: 20}, Action: "agent.hibernate"})
	if err != nil {
		t.Fatal(err)
	}
	return entries
}

// assertNoArgv fails when anything from the command line beyond the launcher
// name was kept.
func (f *hibernateFixture) assertNoArgv(t *testing.T) {
	t.Helper()
	rows, err := f.db.AgentHibernations(context.Background(), f.host.ID)
	if err != nil {
		t.Fatal(err)
	}
	kept := fmt.Sprintf("%+v", rows)
	for _, entry := range f.audits(t) {
		kept += string(entry.Details)
	}
	if strings.Contains(kept, hibernateTestMarker) || strings.Contains(kept, "--settings") {
		t.Fatalf("argv was kept: %s", kept)
	}
}

func shortenHibernationWaits(t *testing.T, wait time.Duration) {
	t.Helper()
	savedWait, savedPoll, savedSettle := hibernationExitWait, hibernationExitPoll, hibernationPromptSettle
	hibernationExitWait, hibernationExitPoll, hibernationPromptSettle = wait, 10*time.Millisecond, 30*time.Millisecond
	t.Cleanup(func() {
		hibernationExitWait, hibernationExitPoll, hibernationPromptSettle = savedWait, savedPoll, savedSettle
	})
}

var hibernateOn = store.HibernationSettings{Enabled: true, IdleMinutes: 60, CollabHours: 24}

func TestHibernationScreenReadsTheFixtures(t *testing.T) {
	for name, want := range map[string][2]string{
		"idle-accept-edits":           {"", "acceptEdits"},
		"idle-dontask-fullscreen":     {"", "dontAsk"},
		"background-shell":            {"background", ""},
		"background-shell-fullscreen": {"background", ""},
		"plan-dialog":                 {"dialog", ""},
		"question-multi":              {"dialog", ""},
		"question-multiselect":        {"dialog", ""},
		"trust":                       {"dialog", ""},
		"idle":                        {"", "bypassPermissions"},
	} {
		if reason, mode := hibernationScreen(claudeScreen(t, name)); reason != want[0] || mode != want[1] {
			t.Errorf("%s: reason=%q mode=%q", name, reason, mode)
		}
	}
	if reason, _ := hibernationScreen(draftScreen); reason != "draft" {
		t.Errorf("draft: reason=%q", reason)
	}
	if reason, _ := hibernationScreen(idleScreen); reason != "mode_unknown" {
		t.Errorf("shortcuts footer only: reason=%q", reason)
	}
}

func TestHibernationSessionIDAcceptsOnlyCanonicalClaudeEvidence(t *testing.T) {
	evidence := func(source, kind, value string) *herdr.AgentSession {
		return &herdr.AgentSession{Source: source, Agent: "claude", Kind: kind, Value: value}
	}
	for name, test := range map[string]struct {
		pane, agent *herdr.AgentSession
		want        string
	}{
		"id":             {pane: evidence("herdr:claude", "id", hibernateTestSession), want: hibernateTestSession},
		"path":           {pane: evidence("herdr:claude", "path", "/home/u/.claude/projects/-srv-proj/"+hibernateTestSession+".jsonl"), want: hibernateTestSession},
		"agent fallback": {agent: evidence("herdr:claude", "id", hibernateTestSession), want: hibernateTestSession},
		"upper case":     {pane: evidence("herdr:claude", "id", strings.ToUpper(hibernateTestSession))},
		"shell text":     {pane: evidence("herdr:claude", "id", hibernateTestSession+"; ls")},
		"other source":   {pane: evidence("herdr:codex", "id", hibernateTestSession)},
		"unknown kind":   {pane: evidence("herdr:claude", "name", hibernateTestSession)},
		"no evidence":    {},
	} {
		got := hibernationSessionID(herdr.Pane{AgentSession: test.pane}, herdr.Agent{AgentSession: test.agent})
		if got != test.want {
			t.Errorf("%s: got %q", name, got)
		}
	}
}

func TestClaudeLaunchFlagsReadOnlySessionAndBypassFlags(t *testing.T) {
	for _, test := range []struct {
		argv            []string
		session, resume string
		skip, allowSkip bool
	}{
		{argv: []string{"claude", "--settings", "x", "--session-id", "S", "--allow-dangerously-skip-permissions"}, session: "S", allowSkip: true},
		{argv: []string{"claude", "--session-id=S", "--dangerously-skip-permissions"}, session: "S", skip: true},
		{argv: []string{"claude", "--resume=R"}, resume: "R"},
		{argv: []string{"claude", "-r", "R"}, resume: "R"},
		{argv: []string{"claude", "--resume"}},
		{argv: nil},
	} {
		session, resume, skip, allowSkip := claudeLaunchFlags(test.argv)
		if session != test.session || resume != test.resume || skip != test.skip || allowSkip != test.allowSkip {
			t.Errorf("%q: %q %q %v %v", test.argv, session, resume, skip, allowSkip)
		}
	}
}

func TestHibernationLauncherKnowsSessionsStartedOrResumedHere(t *testing.T) {
	f := newHibernateFixture(t, "")
	ctx := context.Background()
	pane := f.endpoint.snapshot.Panes[0]
	for name, test := range map[string]struct {
		argv []string
		pane herdr.Pane
		want hibernationLaunch
	}{
		"started here":           {argv: []string{"claude", "--allow-dangerously-skip-permissions", "--session-id", hibernateTestSession}, pane: pane, want: hibernationLaunch{launcher: "xcc", allowBypass: true, known: true}},
		"started here bypassed":  {argv: []string{"claude", "--dangerously-skip-permissions", "--session-id", hibernateTestSession}, pane: pane, want: hibernationLaunch{launcher: "xcc", bypass: true, allowBypass: true, known: true}},
		"resumed in its pane":    {argv: []string{"claude", "--resume", hibernateTestSession}, pane: pane, want: hibernationLaunch{launcher: "xcc", known: true}},
		"resumed elsewhere":      {argv: []string{"claude", "--resume", hibernateTestSession}, pane: herdr.Pane{ID: "w1:p3", TerminalID: "term_3"}},
		"unknown session":        {argv: []string{"claude", "--session-id", "8a7d0c4e-0000-4000-8000-000000000000", "--dangerously-skip-permissions"}, pane: pane, want: hibernationLaunch{bypass: true, allowBypass: true}},
		"typed by hand":          {argv: []string{"claude"}, pane: pane},
		"allowed bypass by hand": {argv: []string{"claude", "--allow-dangerously-skip-permissions"}, pane: pane, want: hibernationLaunch{allowBypass: true}},
	} {
		if got := f.api.hibernationLauncher(ctx, f.host.ID, test.pane, test.argv); got != test.want {
			t.Errorf("%s: got %+v", name, got)
		}
	}
}

func TestHibernationCandidatesAreTheLongestIdleOutsideTheFocusedTab(t *testing.T) {
	now := time.Now()
	agent := func(pane, tab, kind string) herdr.Agent {
		return herdr.Agent{Agent: kind, PaneID: pane, TabID: tab, AgentStatus: "idle"}
	}
	snapshot := herdr.Snapshot{FocusedTabID: "w1:t1", Agents: []herdr.Agent{
		agent("a", "w1:t2", "claude"), agent("focused", "w1:t1", "claude"), agent("codex", "w1:t3", "codex"), agent("recent", "w1:t4", "claude"),
		agent("oldest", "w1:t5", "claude"), agent("kept", "w1:t6", "claude"), agent("second", "w1:t7", "claude"), agent("third", "w1:t8", "claude"), agent("busy", "w1:t9", "claude"),
	}}
	since := map[string]time.Time{
		"a": now.Add(-90 * time.Minute), "focused": now.Add(-3 * time.Hour), "codex": now.Add(-3 * time.Hour), "recent": now.Add(-30 * time.Minute),
		"oldest": now.Add(-120 * time.Minute), "kept": now.Add(-5 * time.Hour), "second": now.Add(-100 * time.Minute), "third": now.Add(-95 * time.Minute),
	}
	var got []string
	for _, candidate := range hibernationCandidates(snapshot, since, map[string]bool{"kept": true}, time.Hour, now) {
		got = append(got, candidate.PaneID)
	}
	if strings.Join(got, ",") != "oldest,second,third" {
		t.Fatalf("candidates = %v", got)
	}
}

func TestHibernationStateRestartsTheClockOnActivity(t *testing.T) {
	state := newHibernationState()
	t0 := time.Now()
	idle := func(pane string, seq int64) herdr.Agent {
		return herdr.Agent{PaneID: pane, AgentStatus: "idle", StateChangeSeq: seq}
	}
	since := state.observe("h1", []herdr.Agent{idle("p1", 1), {PaneID: "p2", AgentStatus: "working"}}, t0)
	if len(since) != 1 || !since["p1"].Equal(t0) {
		t.Fatalf("since = %v", since)
	}
	state.backoff[hibernationKey("h1", "p1")] = hibernationSkip{until: t0.Add(hibernationBackoff), seq: 1}
	if since = state.observe("h1", []herdr.Agent{idle("p1", 1)}, t0.Add(time.Minute)); !since["p1"].Equal(t0) || len(state.backoff) != 1 {
		t.Fatalf("an unchanged session restarted: %v %v", since, state.backoff)
	}
	t2 := t0.Add(2 * time.Minute)
	if since = state.observe("h1", []herdr.Agent{idle("p1", 2)}, t2); !since["p1"].Equal(t2) || len(state.backoff) != 0 {
		t.Fatalf("activity kept the old clock or backoff: %v %v", since, state.backoff)
	}
	// A poll that catches the session working forgets its idle clock; the backoff still goes once it is idle again.
	state.backoff[hibernationKey("h1", "p1")] = hibernationSkip{until: t2.Add(hibernationBackoff), seq: 2}
	state.observe("h1", []herdr.Agent{{PaneID: "p1", AgentStatus: "working", StateChangeSeq: 3}}, t2.Add(time.Minute))
	if since = state.observe("h1", []herdr.Agent{idle("p1", 4)}, t2.Add(2*time.Minute)); !since["p1"].Equal(t2.Add(2*time.Minute)) || len(state.backoff) != 0 {
		t.Fatalf("work in between kept the backoff: %v %v", since, state.backoff)
	}
	state.observe("h2", []herdr.Agent{idle("p1", 1)}, t2)
	if since = state.observe("h1", nil, t2); len(since) != 0 || len(state.idle) != 1 {
		t.Fatalf("a gone session was remembered: %v %v", since, state.idle)
	}
	state.forgetHosts(map[string]bool{"h1": true})
	if len(state.idle) != 0 {
		t.Fatalf("a dropped host was remembered: %v", state.idle)
	}
}

func activeSince(at time.Time) *viewerActivity {
	activity := &viewerActivity{}
	activity.set(at)
	return activity
}

func TestPaneViewersCountEveryWindow(t *testing.T) {
	var viewers paneViewers
	since := time.Now().Add(-time.Hour)
	first := viewers.enter("h", "p", activeSince(time.Now()))
	second := viewers.enter("h", "p", activeSince(time.Now()))
	first()
	if !viewers.watched("h", "p", since) || viewers.watched("h", "q", since) {
		t.Fatal("one window left and the pane looked unwatched")
	}
	second()
	if viewers.watched("h", "p", since) {
		t.Fatal("the pane stayed watched after every window left")
	}
}

func TestPaneViewersCountOnlyWindowsUsedSince(t *testing.T) {
	var viewers paneViewers
	now := time.Now()
	since := now.Add(-time.Hour)
	idle := activeSince(now.Add(-2 * time.Hour))
	t.Cleanup(viewers.enter("h", "p", idle))
	if viewers.watched("h", "p", since) {
		t.Fatal("a window nobody used within the idle time kept the pane watched")
	}
	used := activeSince(now.Add(-time.Minute))
	leave := viewers.enter("h", "p", used)
	if !viewers.watched("h", "p", since) {
		t.Fatal("a window used within the idle time did not count next to an idle one")
	}
	// A page that reconnects reports a use from long ago.
	used.set(now.Add(-2 * time.Hour))
	if viewers.watched("h", "p", since) {
		t.Fatal("a report that moved the last use back kept the pane watched")
	}
	used.set(now)
	leave()
	if viewers.watched("h", "p", since) {
		t.Fatal("a window that left still counted")
	}
}

func TestHibernationNextFollowsThePane(t *testing.T) {
	now := time.Now()
	base := store.AgentHibernation{PaneID: "p", TerminalID: "term_1", CWD: "/srv/proj", StateChangeSeq: 7, State: store.HibernationHibernated, UpdatedAt: now}
	with := func(change func(*store.AgentHibernation)) store.AgentHibernation {
		row := base
		change(&row)
		return row
	}
	shell := &herdr.Pane{ID: "p", TerminalID: "term_1", CWD: "/srv/proj"}
	claude := &herdr.Pane{ID: "p", TerminalID: "term_1", CWD: "/srv/proj", Agent: "claude"}
	agent := &herdr.Agent{PaneID: "p", Agent: "claude", StateChangeSeq: 7}
	for name, test := range map[string]struct {
		row      store.AgentHibernation
		pane     *herdr.Pane
		agent    *herdr.Agent
		running  bool
		restored bool
		state    string
		code     string
		term     string
		action   hibernationAction
	}{
		"pane gone":               {row: base, action: hibernationDelete},
		"claude is back":          {row: base, pane: claude, agent: agent, running: true, action: hibernationDelete},
		"failed exit still there": {row: with(func(r *store.AgentHibernation) { r.State, r.ErrorCode = store.HibernationFailed, "exit_timeout" }), pane: claude, agent: agent, running: true, state: store.HibernationFailed, code: "exit_timeout", action: hibernationKeep},
		"failed exit then used":   {row: with(func(r *store.AgentHibernation) { r.State = store.HibernationFailed; r.StateChangeSeq = 6 }), pane: claude, agent: agent, running: true, action: hibernationDelete},
		"stale herdr agent":       {row: with(func(r *store.AgentHibernation) { r.State = store.HibernationHibernating }), pane: claude, agent: agent, state: store.HibernationHibernated, action: hibernationPut},
		"failed exit did finish":  {row: with(func(r *store.AgentHibernation) { r.State, r.ErrorCode = store.HibernationFailed, "exit_timeout" }), pane: shell, state: store.HibernationHibernated, action: hibernationPut},
		"settled":                 {row: base, pane: shell, state: store.HibernationHibernated, action: hibernationKeep},
		"herdr restarted":         {row: base, pane: &herdr.Pane{ID: "p", TerminalID: "term_2", CWD: "/srv/proj"}, restored: true, state: store.HibernationHibernated, term: "term_2", action: hibernationPut},
		// The same directory alone is no proof: without a restart seen by the loop the session counts as closed.
		"new shell unproven": {row: base, pane: &herdr.Pane{ID: "p", TerminalID: "term_2", CWD: "/srv/proj"}, state: store.HibernationFailed, code: hibernationPaneClosed, term: "term_2", action: hibernationUnbind},
		"waking, new shell unproven": {row: with(func(r *store.AgentHibernation) { r.State = store.HibernationWaking }), pane: &herdr.Pane{ID: "p", TerminalID: "term_2", CWD: "/srv/proj"},
			state: store.HibernationFailed, code: hibernationPaneClosed, term: "term_2", action: hibernationUnbind},
		"new shell elsewhere":     {row: base, pane: &herdr.Pane{ID: "p", TerminalID: "term_2", CWD: "/srv/other"}, restored: true, action: hibernationSupersede},
		"new shell without a cwd": {row: base, pane: &herdr.Pane{ID: "p", TerminalID: "term_2"}, action: hibernationSupersede},
		"wake never finished": {row: with(func(r *store.AgentHibernation) {
			r.State, r.UpdatedAt = store.HibernationWaking, now.Add(-3*time.Minute)
		}), pane: shell, state: store.HibernationWakeFailed, code: "wake_timeout", action: hibernationPut},
		"waking": {row: with(func(r *store.AgentHibernation) { r.State = store.HibernationWaking }), pane: shell, state: store.HibernationWaking, action: hibernationKeep},
		"pane closed with claude": {row: with(func(r *store.AgentHibernation) { r.State, r.ErrorCode = store.HibernationFailed, hibernationPaneClosed }),
			state: store.HibernationFailed, code: hibernationPaneClosed, action: hibernationKeep},
		// A closed row keeps the terminal that held the id when it was marked, and goes once the id changes hands.
		"closed, same terminal": {row: with(func(r *store.AgentHibernation) { r.State, r.ErrorCode = store.HibernationFailed, hibernationPaneClosed }), pane: shell,
			state: store.HibernationFailed, code: hibernationPaneClosed, action: hibernationKeep},
		"closed pane id reused": {row: with(func(r *store.AgentHibernation) { r.State, r.ErrorCode = store.HibernationFailed, hibernationPaneClosed }),
			pane: &herdr.Pane{ID: "p", TerminalID: "term_2", CWD: "/srv/proj"}, restored: true, action: hibernationSupersede},
	} {
		next, action := hibernationNext(test.row, test.pane, test.agent, test.running, test.restored, now)
		if action != test.action {
			t.Errorf("%s: action %d", name, action)
			continue
		}
		if action == hibernationDelete || action == hibernationSupersede {
			continue
		}
		term := test.term
		if term == "" {
			term = "term_1"
		}
		if next.State != test.state || next.ErrorCode != test.code || next.TerminalID != term {
			t.Errorf("%s: next %+v", name, next)
		}
	}
}

func TestHibernatePaneExitsAnIdleClaudeOnce(t *testing.T) {
	for name, mode := range map[string]string{"idle-accept-edits": "acceptEdits", "idle-dontask-fullscreen": "dontAsk"} {
		t.Run(name, func(t *testing.T) {
			shortenHibernationWaits(t, 2*time.Second)
			f := newHibernateFixture(t, claudeScreen(t, name))
			f.endpoint.snapshot.Panes[0].Label = "Login fix"
			if got := f.hibernate(hibernateOn); got != store.HibernationHibernated {
				t.Fatalf("outcome %q", got)
			}
			// The resume command waits at the prompt without Enter, so one Enter in the TUI brings the session back.
			line := "xcc --allow-dangerously-skip-permissions --permission-mode " + mode + " --resume " + hibernateTestSession
			if got := strings.Join(f.endpoint.inputs(), ","); got != `/exit|[],|["Enter"],`+line+`|[]` {
				t.Fatalf("inputs %s", got)
			}
			row, err := f.row(t)
			if err != nil || row.State != store.HibernationHibernated || row.ErrorCode != "" || row.SessionID != hibernateTestSession || row.Launcher != "xcc" || !row.AllowBypass ||
				row.PermissionMode != mode || row.ShellPrompt != promptHash("user@host ~/proj $") || row.PrefillPrompt != promptHash(hibernateTestPrompt+line) || row.TerminalID != "term_2" || row.TabID != "w1:t2" || row.CWD != "/srv/proj" || row.PaneLabel != "Login fix" || row.Title != "Fix login" || row.StateChangeSeq != 7 || row.AgentStatus != "idle" || row.ClaudePID != 52 {
				t.Fatalf("row %+v, %v", row, err)
			}
			audits := f.audits(t)
			if len(audits) != 1 || audits[0].UserID != f.owner || audits[0].TargetID != f.host.ID {
				t.Fatalf("audits %+v", audits)
			}
			var details map[string]any
			_ = json.Unmarshal(audits[0].Details, &details)
			if details["result"] != store.HibernationHibernated || details["launcher"] != "xcc" || details["permission_mode"] != mode || details["session_id"] != hibernateTestSession || details["pane_id"] != "w1:p2" || details["claude_pid"] != float64(52) || details["prefilled"] != true {
				t.Fatalf("details %v", details)
			}
			f.assertNoArgv(t)
		})
	}
}

// The resume command goes in only where nobody is looking, and only once: a refusal, or a line the shell drew
// otherwise, leaves it unconfirmed and the wake falls back to the empty prompt or a new tab.
func TestHibernatePaneLeavesAPrefillItCannotConfirmUnrecorded(t *testing.T) {
	for name, test := range map[string]struct {
		prepare func(*testing.T, *hibernateFixture)
		inputs  int
	}{
		"focused after the exit": {prepare: func(_ *testing.T, f *hibernateFixture) {
			f.endpoint.afterExit = func(e *hibernateTestEndpoint) { e.snapshot.FocusedTabID = "w1:t2" }
		}, inputs: 2},
		"watched after the exit": {prepare: func(t *testing.T, f *hibernateFixture) {
			f.endpoint.afterExit = func(*hibernateTestEndpoint) {
				t.Cleanup(f.api.viewers.enter(f.host.ID, "w1:p2", activeSince(time.Now())))
			}
		}, inputs: 2},
		"refused":                   {prepare: func(_ *testing.T, f *hibernateFixture) { f.endpoint.rejectFill = true }, inputs: 3},
		"suggestion drawn after it": {prepare: func(_ *testing.T, f *hibernateFixture) { f.endpoint.suggest = " --verbose" }, inputs: 3},
	} {
		t.Run(name, func(t *testing.T) {
			shortenHibernationWaits(t, 300*time.Millisecond)
			f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
			test.prepare(t, f)
			if got := f.hibernate(hibernateOn); got != store.HibernationHibernated {
				t.Fatalf("outcome %q", got)
			}
			if got := len(f.endpoint.inputs()); got != test.inputs {
				t.Fatalf("inputs %v", f.endpoint.inputs())
			}
			row, err := f.row(t)
			if err != nil || row.State != store.HibernationHibernated || row.ShellPrompt != promptHash("user@host ~/proj $") || row.PrefillPrompt != "" {
				t.Fatalf("row %+v, %v", row, err)
			}
			if audits := f.audits(t); len(audits) != 1 || strings.Contains(string(audits[0].Details), "prefilled") {
				t.Fatalf("audits %+v", audits)
			}
		})
	}
}

func TestHibernatePaneSkipsWhatItCannotRestore(t *testing.T) {
	bypassScreen := func(t *testing.T) string {
		return strings.Replace(claudeScreen(t, "idle-accept-edits"), "accept edits on", "bypass permissions on", 1)
	}
	for name, test := range map[string]struct {
		screen   func(*testing.T) string
		settings store.HibernationSettings
		prepare  func(*testing.T, *hibernateFixture)
		want     string
	}{
		"background work":            {screen: func(t *testing.T) string { return claudeScreen(t, "background-shell") }, want: "background"},
		"background work fullscreen": {screen: func(t *testing.T) string { return claudeScreen(t, "background-shell-fullscreen") }, want: "background"},
		"plan approval":              {screen: func(t *testing.T) string { return claudeScreen(t, "plan-dialog") }, want: "dialog"},
		"draft":                      {screen: func(*testing.T) string { return draftScreen }, want: "draft"},
		"mode unreadable":            {screen: func(*testing.T) string { return idleScreen }, want: "mode_unknown"},
		"not under the shell":        {prepare: func(_ *testing.T, f *hibernateFixture) { f.endpoint.running = false }, want: "not_child"},
		"no session evidence":        {prepare: func(_ *testing.T, f *hibernateFixture) { f.endpoint.snapshot.Panes[0].AgentSession = nil }, want: "no_session"},
		"unknown launcher":           {prepare: func(_ *testing.T, f *hibernateFixture) { f.endpoint.argv = []string{"claude"} }, want: "launcher_unknown"},
		"bypass not restorable": {screen: bypassScreen, settings: store.HibernationSettings{Enabled: true, IdleMinutes: 60, AllowUnknownLauncher: true},
			prepare: func(_ *testing.T, f *hibernateFixture) { f.endpoint.argv = []string{"claude"} }, want: "bypass_unrestorable"},
		// The flag may come from the alias; it beats --permission-mode, so the session would come back bypassed.
		"bypass flag under another mode": {prepare: func(_ *testing.T, f *hibernateFixture) {
			f.endpoint.argv = []string{"claude", "--dangerously-skip-permissions", "--session-id", hibernateTestSession}
		}, want: "mode_unrestorable"},
		"watched": {prepare: func(t *testing.T, f *hibernateFixture) {
			t.Cleanup(f.api.viewers.enter(f.host.ID, "w1:p2", activeSince(time.Now())))
		}, want: "watched"},
		"active again": {prepare: func(_ *testing.T, f *hibernateFixture) { f.endpoint.snapshot.Agents[0].StateChangeSeq = 8 }, want: "changed"},
		"working":      {prepare: func(_ *testing.T, f *hibernateFixture) { f.endpoint.snapshot.Agents[0].AgentStatus = "working" }, want: "changed"},
		"already recorded": {prepare: func(t *testing.T, f *hibernateFixture) {
			if err := f.db.PutAgentHibernation(context.Background(), store.AgentHibernation{HostID: f.host.ID, PaneID: "w1:p2", SessionID: hibernateTestSession, State: store.HibernationFailed}); err != nil {
				t.Fatal(err)
			}
		}, want: "changed"},
		"another input in flight": {prepare: func(t *testing.T, f *hibernateFixture) {
			unlock, err := f.api.prompts.answers.lock(context.Background(), f.host.ID+"\x00w1:p2")
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(unlock)
		}, want: "busy"},
	} {
		t.Run(name, func(t *testing.T) {
			screen := claudeScreen(t, "idle-accept-edits")
			if test.screen != nil {
				screen = test.screen(t)
			}
			f := newHibernateFixture(t, screen)
			if test.prepare != nil {
				test.prepare(t, f)
			}
			settings := test.settings
			if settings.IdleMinutes == 0 {
				settings = hibernateOn
			}
			if got := f.hibernate(settings); got != test.want {
				t.Fatalf("outcome %q", got)
			}
			if inputs := f.endpoint.inputs(); len(inputs) != 0 {
				t.Fatalf("typed %v", inputs)
			}
			if name != "already recorded" {
				if row, err := f.row(t); !errors.Is(err, store.ErrNotFound) {
					t.Fatalf("row %+v, %v", row, err)
				}
			}
		})
	}
}

// A page left open longer than the idle time without anyone using it holds back neither the exit nor the prefill.
func TestHibernatePaneIgnoresAWindowNobodyUsed(t *testing.T) {
	shortenHibernationWaits(t, 2*time.Second)
	f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
	idle := time.Duration(hibernateOn.IdleMinutes) * time.Minute
	t.Cleanup(f.api.viewers.enter(f.host.ID, "w1:p2", activeSince(time.Now().Add(-idle-time.Minute))))
	if got := f.hibernate(hibernateOn); got != store.HibernationHibernated {
		t.Fatalf("outcome %q", got)
	}
	if row, err := f.row(t); err != nil || row.PrefillPrompt == "" {
		t.Fatalf("row %+v, %v", row, err)
	}
}

func TestHibernatePaneKeepsThePromptOnlyOnceTheShellDrewIt(t *testing.T) {
	shortenHibernationWaits(t, 2*time.Second)
	f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
	// Long enough to look settled; the hint names the session, so it is not the prompt.
	f.endpoint.hintReads = 20
	if got := f.hibernate(hibernateOn); got != store.HibernationHibernated {
		t.Fatalf("outcome %q", got)
	}
	if row, err := f.row(t); err != nil || row.ShellPrompt != promptHash("user@host ~/proj $") {
		t.Fatalf("row %+v, %v", row, err)
	}
}

func TestHibernatePaneTakesUnknownLaunchersOnlyWhenAllowed(t *testing.T) {
	shortenHibernationWaits(t, 2*time.Second)
	f := newHibernateFixture(t, strings.Replace(claudeScreen(t, "idle-accept-edits"), "accept edits on", "bypass permissions on", 1))
	f.endpoint.argv = []string{"claude", "--dangerously-skip-permissions", "--settings", hibernateTestMarker}
	if got := f.hibernate(store.HibernationSettings{Enabled: true, IdleMinutes: 60, AllowUnknownLauncher: true}); got != store.HibernationHibernated {
		t.Fatalf("outcome %q", got)
	}
	row, err := f.row(t)
	if err != nil || row.Launcher != "" || !row.AllowBypass || row.PermissionMode != "bypassPermissions" {
		t.Fatalf("row %+v, %v", row, err)
	}
	f.assertNoArgv(t)
}

func TestHibernatePaneCancelsAnExitBlockedByBackgroundWork(t *testing.T) {
	for _, name := range []string{"exit-background", "exit-background-fullscreen"} {
		t.Run(name, func(t *testing.T) {
			shortenHibernationWaits(t, 2*time.Second)
			f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
			f.endpoint.exitTo, f.endpoint.blocked = "blocked", claudeScreen(t, name)
			if got := f.hibernate(hibernateOn); got != "exit_blocked" {
				t.Fatalf("outcome %q", got)
			}
			// Enter on the confirmation would end the background tasks; only Esc is allowed.
			if got := strings.Join(f.endpoint.inputs(), ","); got != `/exit|[],|["Enter"],keys["esc"]` {
				t.Fatalf("inputs %s", got)
			}
			if row, err := f.row(t); !errors.Is(err, store.ErrNotFound) {
				t.Fatalf("row %+v, %v", row, err)
			}
			if audits := f.audits(t); len(audits) != 1 || !strings.Contains(string(audits[0].Details), `"result":"exit_blocked"`) {
				t.Fatalf("audits %+v", audits)
			}
		})
	}
}

func TestHibernatePaneNeverPressesEnterTwice(t *testing.T) {
	shortenHibernationWaits(t, 100*time.Millisecond)
	f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
	f.endpoint.exitTo = "stuck"
	if got := f.hibernate(hibernateOn); got != store.HibernationFailed {
		t.Fatalf("outcome %q", got)
	}
	if got := strings.Join(f.endpoint.inputs(), ","); got != `/exit|[],|["Enter"]` {
		t.Fatalf("inputs %s", got)
	}
	// Claude may still leave later, so input to the pane stays refused until the loop sees it.
	row, err := f.row(t)
	if err != nil || row.State != store.HibernationFailed || row.ErrorCode != "exit_timeout" {
		t.Fatalf("row %+v, %v", row, err)
	}
}

// Claude left only after the exit wait: a later visit records the hibernation once, and the
// divider takes the time of the unconfirmed exit, which is what lies close to the /exit.
func TestAnExitThatFinishesAfterTheWaitIsAuditedWhenReconciled(t *testing.T) {
	shortenHibernationWaits(t, 100*time.Millisecond)
	f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
	f.endpoint.exitTo = "stuck"
	if got := f.hibernate(hibernateOn); got != store.HibernationFailed {
		t.Fatalf("outcome %q", got)
	}
	f.endpoint.mu.Lock()
	f.endpoint.running, f.endpoint.screen = false, hibernateTestPrompt
	f.endpoint.snapshot.Panes[0].Agent, f.endpoint.snapshot.Agents = "", nil
	f.endpoint.mu.Unlock()
	ctx := context.Background()
	if _, err := f.db.SetHibernationSettings(ctx, f.owner, f.host.ID, hibernateOn); err != nil {
		t.Fatal(err)
	}
	hosts, err := f.db.HibernationHosts(ctx)
	if err != nil || len(hosts) != 1 {
		t.Fatalf("hosts %+v, %v", hosts, err)
	}
	for range 2 {
		f.api.hibernateHost(ctx, newHibernationState(), hosts[0], time.Now())
	}
	if row, err := f.row(t); err != nil || row.State != store.HibernationHibernated || row.ErrorCode != "" {
		t.Fatalf("row %+v, %v", row, err)
	}
	audits := f.audits(t)
	if len(audits) != 2 {
		t.Fatalf("audits %+v", audits)
	}
	var details map[string]any
	if err := json.Unmarshal(audits[0].Details, &details); err != nil {
		t.Fatal(err)
	}
	if details["result"] != store.HibernationHibernated || details["reconciled_from"] != "exit_timeout" || details["session_id"] != hibernateTestSession ||
		details["claude_pid"] != float64(52) || details["launcher"] != "xcc" || details["pane_id"] != "w1:p2" {
		t.Fatalf("reconciled audit %s", audits[0].Details)
	}
	got := requestJSON(t, f.client, "GET", f.url(f.host.ID, "/sessions/"+hibernateTestSession+"/hibernations"), f.csrf, nil, 200)
	events := got["events"].([]any)
	if len(events) != 1 || events[0].(map[string]any)["kind"] != "hibernated" {
		t.Fatalf("events %v", events)
	}
	if at, err := time.Parse(time.RFC3339Nano, events[0].(map[string]any)["at"].(string)); err != nil || !at.Equal(audits[1].CreatedAt) {
		t.Fatalf("divider at %v, want the failed exit at %v", events[0], audits[1].CreatedAt)
	}
}

// The pane's root process was not an interactive shell, so it closed when Claude left.
func TestHibernatePaneRecordsAPaneThatClosedWithClaude(t *testing.T) {
	shortenHibernationWaits(t, 2*time.Second)
	f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
	f.endpoint.exitTo = "closed"
	if got := f.hibernate(hibernateOn); got != store.HibernationFailed {
		t.Fatalf("outcome %q", got)
	}
	if got := strings.Join(f.endpoint.inputs(), ","); got != `/exit|[],|["Enter"]` {
		t.Fatalf("inputs %s", got)
	}
	row, err := f.row(t)
	if err != nil || row.State != store.HibernationFailed || row.ErrorCode != hibernationPaneClosed || row.ShellPrompt != "" {
		t.Fatalf("row %+v, %v", row, err)
	}
	if audits := f.audits(t); len(audits) != 1 || !strings.Contains(string(audits[0].Details), `"error_code":"pane_closed"`) {
		t.Fatalf("audits %+v", audits)
	}
	// The loop keeps the row while the pane stays gone, and never types anywhere.
	ctx := context.Background()
	if _, err := f.db.SetHibernationSettings(ctx, f.owner, f.host.ID, hibernateOn); err != nil {
		t.Fatal(err)
	}
	hosts, err := f.db.HibernationHosts(ctx)
	if err != nil || len(hosts) != 1 {
		t.Fatalf("hosts %+v, %v", hosts, err)
	}
	f.api.hibernateHost(ctx, newHibernationState(), hosts[0], time.Now())
	if row, err := f.row(t); err != nil || row.ErrorCode != hibernationPaneClosed {
		t.Fatalf("after a visit: row %+v, %v", row, err)
	}
	if got := len(f.endpoint.inputs()); got != 2 {
		t.Fatalf("typed %v", f.endpoint.inputs())
	}
}

// Herdr numbers workspaces from the highest one left when it restarts, so a closed pane's id can come back on
// another terminal. The record goes, and the audit names the session it held.
func TestAClosedPaneWhoseIDComesBackIsAuditedAsSuperseded(t *testing.T) {
	shortenHibernationWaits(t, 2*time.Second)
	f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
	f.endpoint.exitTo = "closed"
	if got := f.hibernate(hibernateOn); got != store.HibernationFailed {
		t.Fatalf("outcome %q", got)
	}
	f.endpoint.mu.Lock()
	f.endpoint.closed, f.endpoint.running, f.endpoint.screen = false, false, hibernateTestPrompt
	f.endpoint.snapshot.Panes = []herdr.Pane{{ID: "w1:p2", WorkspaceID: "w1", TabID: "w1:t1", TerminalID: "term_9", CWD: "/srv/proj"}}
	f.endpoint.mu.Unlock()
	ctx := context.Background()
	if _, err := f.db.SetHibernationSettings(ctx, f.owner, f.host.ID, hibernateOn); err != nil {
		t.Fatal(err)
	}
	hosts, err := f.db.HibernationHosts(ctx)
	if err != nil || len(hosts) != 1 {
		t.Fatalf("hosts %+v, %v", hosts, err)
	}
	f.api.hibernateHost(ctx, newHibernationState(), hosts[0], time.Now())
	if row, err := f.row(t); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("row %+v, %v", row, err)
	}
	audits := f.audits(t)
	if len(audits) != 2 || !strings.Contains(string(audits[0].Details), `"result":"superseded"`) || !strings.Contains(string(audits[0].Details), `"session_id":"`+hibernateTestSession+`"`) ||
		!strings.Contains(string(audits[0].Details), `"pane_id":"w1:p2"`) {
		t.Fatalf("audits %+v", audits)
	}
	if got := len(f.endpoint.inputs()); got != 2 {
		t.Fatalf("typed %v", f.endpoint.inputs())
	}
}

// herdrDown is how a Tailcat or SSH host answers while Herdr itself is not running.
var herdrDown = errors.New("forward remote herdr socket: ssh: rejected: connect failed (Herdr socket is unavailable)")

// newRestartFixture hibernates w1:p2, lets Herdr stop reporting Claude there, and returns a visit that runs one
// round of the loop on the state it is given, as monitorHibernation does every interval.
func newRestartFixture(t *testing.T) (*hibernateFixture, func(*hibernationState)) {
	t.Helper()
	shortenHibernationWaits(t, 2*time.Second)
	f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
	if got := f.hibernate(hibernateOn); got != store.HibernationHibernated {
		t.Fatalf("outcome %q", got)
	}
	f.endpoint.mu.Lock()
	f.endpoint.snapshot.Panes[0].Agent, f.endpoint.snapshot.Agents = "", nil
	f.endpoint.mu.Unlock()
	ctx := context.Background()
	if _, err := f.db.SetHibernationSettings(ctx, f.owner, f.host.ID, hibernateOn); err != nil {
		t.Fatal(err)
	}
	visit := func(loop *hibernationState) {
		t.Helper()
		hosts, err := f.db.HibernationHosts(ctx)
		if err != nil || len(hosts) != 1 {
			t.Fatalf("hosts %+v, %v", hosts, err)
		}
		f.api.hibernateHost(ctx, loop, hosts[0], time.Now())
	}
	return f, visit
}

// report sets what the next snapshot returns: err, or else these panes.
func (e *hibernateTestEndpoint) report(err error, panes ...herdr.Pane) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.snapshotErr = err
	if err == nil {
		e.snapshot.Panes = panes
	}
}

// The loop saw the pane on its old terminal before Herdr stopped, and the first snapshot after it came back has
// the same panes in the same tabs on new terminals: that is Herdr restoring its workspaces, and the session
// stays hibernated on the pane's new terminal.
func TestAHerdrRestartTheLoopSawFollowsThePane(t *testing.T) {
	f, visit := newRestartFixture(t)
	loop := newHibernationState()
	visit(loop)
	f.endpoint.report(herdrDown)
	visit(loop)
	f.endpoint.report(nil, herdr.Pane{ID: "w1:p2", WorkspaceID: "w1", TabID: "w1:t2", TerminalID: "term_9", CWD: "/srv/proj"})
	visit(loop)
	if row, err := f.row(t); err != nil || row.State != store.HibernationHibernated || row.TerminalID != "term_9" {
		t.Fatalf("row %+v, %v", row, err)
	}
	overview := requestJSON(t, f.client, "GET", f.server+"/api/agents", f.csrf, nil, 200)
	agents := overview["agents"].([]any)
	if len(agents) != 1 || agents[0].(map[string]any)["hibernation"] != store.HibernationHibernated || len(overview["closed"].([]any)) != 0 {
		t.Fatalf("overview %v", overview)
	}
	if audits := f.audits(t); len(audits) != 1 {
		t.Fatalf("audits %+v", audits)
	}
	if got := len(f.endpoint.inputs()); got != 3 {
		t.Fatalf("typed %v", f.endpoint.inputs())
	}
}

// The user closed the workspace and a new one opened in the same directory after a Herdr restart takes the
// pane id. Whether or not the loop saw the close, nothing binds to the new shell and nothing is typed.
func TestANewWorkspaceInTheSameDirectoryAfterARestartIsNotBound(t *testing.T) {
	reborn := []herdr.Pane{
		{ID: "w1:p1", WorkspaceID: "w1", TabID: "w1:t1", TerminalID: "term_8", CWD: "/srv/proj"},
		{ID: "w1:p2", WorkspaceID: "w1", TabID: "w1:t1", TerminalID: "term_9", CWD: "/srv/proj"},
	}
	t.Run("close seen", func(t *testing.T) {
		f, visit := newRestartFixture(t)
		loop := newHibernationState()
		visit(loop)
		f.endpoint.report(nil)
		visit(loop)
		f.endpoint.report(herdrDown)
		visit(loop)
		f.endpoint.report(nil, reborn...)
		visit(loop)
		if row, err := f.row(t); !errors.Is(err, store.ErrNotFound) {
			t.Fatalf("row %+v, %v", row, err)
		}
		if got := len(f.endpoint.inputs()); got != 3 {
			t.Fatalf("typed %v", f.endpoint.inputs())
		}
	})
	t.Run("close unseen", func(t *testing.T) {
		f, visit := newRestartFixture(t)
		loop := newHibernationState()
		visit(loop)
		f.endpoint.report(nil, reborn...)
		visit(loop)
		row, err := f.row(t)
		if err != nil || row.State != store.HibernationFailed || row.ErrorCode != hibernationPaneClosed || row.TerminalID != "term_9" {
			t.Fatalf("row %+v, %v", row, err)
		}
		if audits := f.audits(t); len(audits) != 2 || !strings.Contains(string(audits[0].Details), `"reason":"not_restored"`) {
			t.Fatalf("audits %+v", audits)
		}
		if got := len(f.endpoint.inputs()); got != 3 {
			t.Fatalf("typed %v", f.endpoint.inputs())
		}
	})
}

// Nobody watched while the pane changed terminal: the controlled end dropped, or the workbench itself was down.
// The session moves to the ones whose terminal closed, with an audit naming it and why, and is never typed into.
func TestATerminalChangeAcrossAnObservationGapClosesTheSession(t *testing.T) {
	for name, gap := range map[string]func(f *hibernateFixture, loop *hibernationState, visit func(*hibernationState)) *hibernationState{
		"controlled end dropped": func(f *hibernateFixture, loop *hibernationState, visit func(*hibernationState)) *hibernationState {
			f.endpoint.report(fmt.Errorf("read herdr reply: %w", io.ErrUnexpectedEOF))
			visit(loop)
			return loop
		},
		"workbench restarted": func(*hibernateFixture, *hibernationState, func(*hibernationState)) *hibernationState {
			return newHibernationState()
		},
	} {
		t.Run(name, func(t *testing.T) {
			f, visit := newRestartFixture(t)
			loop := newHibernationState()
			visit(loop)
			loop = gap(f, loop, visit)
			f.endpoint.report(nil, herdr.Pane{ID: "w1:p2", WorkspaceID: "w1", TabID: "w1:t2", TerminalID: "term_9", CWD: "/srv/proj"})
			visit(loop)
			row, err := f.row(t)
			if err != nil || row.State != store.HibernationFailed || row.ErrorCode != hibernationPaneClosed || row.TerminalID != "term_9" {
				t.Fatalf("row %+v, %v", row, err)
			}
			audits := f.audits(t)
			if len(audits) != 2 {
				t.Fatalf("audits %+v", audits)
			}
			var details map[string]any
			if err := json.Unmarshal(audits[0].Details, &details); err != nil || details["result"] != "terminal_changed" || details["reason"] != "observation_gap" ||
				details["session_id"] != hibernateTestSession || details["pane_id"] != "w1:p2" {
				t.Fatalf("audit %s, %v", audits[0].Details, err)
			}
			overview := requestJSON(t, f.client, "GET", f.server+"/api/agents", f.csrf, nil, 200)
			if closed := overview["closed"].([]any); len(closed) != 1 || closed[0].(map[string]any)["session_id"] != hibernateTestSession {
				t.Fatalf("overview %v", overview)
			}
			// The next round keeps it, and the shell now at the pane id is an ordinary terminal.
			visit(loop)
			if row, err := f.row(t); err != nil || row.ErrorCode != hibernationPaneClosed || row.TerminalID != "term_9" {
				t.Fatalf("next round: row %+v, %v", row, err)
			}
			if got := len(f.audits(t)); got != 2 {
				t.Fatalf("audits after the next round: %d", got)
			}
			if got := len(f.endpoint.inputs()); got != 3 {
				t.Fatalf("typed %v", f.endpoint.inputs())
			}
		})
	}
}

func TestAPaneClosedWithClaudeIsListedUntilDismissed(t *testing.T) {
	shortenHibernationWaits(t, 2*time.Second)
	f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
	f.endpoint.exitTo = "closed"
	f.endpoint.snapshot.Panes[0].Label = "Login fix"
	if got := f.hibernate(hibernateOn); got != store.HibernationFailed {
		t.Fatalf("outcome %q", got)
	}
	overview := requestJSON(t, f.client, "GET", f.server+"/api/agents", f.csrf, nil, 200)
	closed := overview["closed"].([]any)
	if len(closed) != 1 || len(overview["agents"].([]any)) != 0 {
		t.Fatalf("overview %v", overview)
	}
	if item := closed[0].(map[string]any); item["host_id"] != f.host.ID || item["host_name"] != f.host.Name || item["pane_id"] != "w1:p2" || item["workspace_id"] != "w1" ||
		item["session_id"] != hibernateTestSession || item["label"] != "Login fix" || item["title"] != "Fix login" || item["cwd"] != "/srv/proj" || item["closed_at"] == "" {
		t.Fatalf("closed %v", item)
	}

	dismiss := f.url(f.host.ID, "/panes/"+url.PathEscape("w1:p2")+"/hibernation")
	other := f.addMemberHost(t)
	if got := requestJSON(t, f.client, "DELETE", f.url(other, "/panes/"+url.PathEscape("w1:p2")+"/hibernation"), f.csrf, nil, 404); got["code"] != "host_not_found" {
		t.Fatalf("other host: %v", got)
	}
	requestJSON(t, f.client, "DELETE", dismiss, f.csrf, nil, 200)
	if row, err := f.row(t); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("row %+v, %v", row, err)
	}
	if audits := f.audits(t); len(audits) != 2 || !strings.Contains(string(audits[0].Details), `"result":"dismissed"`) {
		t.Fatalf("audits %+v", audits)
	}
	requestJSON(t, f.client, "DELETE", dismiss, f.csrf, nil, 200)
	if closed := requestJSON(t, f.client, "GET", f.server+"/api/agents", f.csrf, nil, 200)["closed"].([]any); len(closed) != 0 {
		t.Fatalf("closed %v", closed)
	}
	if got := len(f.endpoint.inputs()); got != 2 {
		t.Fatalf("typed %v", f.endpoint.inputs())
	}
}

// Only a closed pane's row may go: any other row is what keeps input out of the shell.
func TestDismissKeepsARowWhosePaneIsStillThere(t *testing.T) {
	shortenHibernationWaits(t, 2*time.Second)
	f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
	if got := f.hibernate(hibernateOn); got != store.HibernationHibernated {
		t.Fatalf("outcome %q", got)
	}
	if got := requestJSON(t, f.client, "DELETE", f.url(f.host.ID, "/panes/"+url.PathEscape("w1:p2")+"/hibernation"), f.csrf, nil, 409); got["code"] != "hibernation_active" {
		t.Fatalf("reply %v", got)
	}
	if row, err := f.row(t); err != nil || row.State != store.HibernationHibernated {
		t.Fatalf("row %+v, %v", row, err)
	}
}

func TestHibernatePaneDropsTheRowWhenHerdrRefusesTheExit(t *testing.T) {
	f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
	f.endpoint.rejectExit = true
	if got := f.hibernate(hibernateOn); got != "exit_send_failed" {
		t.Fatalf("outcome %q", got)
	}
	if row, err := f.row(t); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("row %+v, %v", row, err)
	}
}

func TestHibernateHostWaitsForTheThresholdAndKeepsTheRowInSync(t *testing.T) {
	shortenHibernationWaits(t, 2*time.Second)
	f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
	ctx := context.Background()
	loop := newHibernationState()
	visit := func(at time.Time) {
		t.Helper()
		hosts, err := f.db.HibernationHosts(ctx)
		if err != nil || len(hosts) != 1 {
			t.Fatalf("hosts %+v, %v", hosts, err)
		}
		f.api.hibernateHost(ctx, loop, hosts[0], at)
	}
	if _, err := f.db.SetHibernationSettings(ctx, f.owner, f.host.ID, hibernateOn); err != nil {
		t.Fatal(err)
	}
	t0 := time.Now()
	visit(t0)
	visit(t0.Add(59 * time.Minute))
	if inputs := f.endpoint.inputs(); len(inputs) != 0 {
		t.Fatalf("hibernated before the threshold: %v", inputs)
	}
	if err := f.db.SetKeepAwake(ctx, f.owner, f.host.ID, "w1:p2", true); err != nil {
		t.Fatal(err)
	}
	visit(t0.Add(61 * time.Minute))
	if inputs := f.endpoint.inputs(); len(inputs) != 0 {
		t.Fatalf("hibernated a keep-awake pane: %v", inputs)
	}
	if err := f.db.SetKeepAwake(ctx, f.owner, f.host.ID, "w1:p2", false); err != nil {
		t.Fatal(err)
	}
	visit(t0.Add(62 * time.Minute))
	if row, err := f.row(t); err != nil || row.State != store.HibernationHibernated {
		t.Fatalf("row %+v, %v", row, err)
	}

	// Turned off, the host is still visited while it has a row; Herdr dropping the agent keeps it.
	if _, err := f.db.SetHibernationSettings(ctx, f.owner, f.host.ID, store.HibernationSettings{IdleMinutes: 60, CollabHours: 24}); err != nil {
		t.Fatal(err)
	}
	f.endpoint.mu.Lock()
	f.endpoint.snapshot.Agents, f.endpoint.snapshot.Panes[0].Agent = nil, ""
	f.endpoint.mu.Unlock()
	visit(t0.Add(63 * time.Minute))
	if row, err := f.row(t); err != nil || row.State != store.HibernationHibernated {
		t.Fatalf("row %+v, %v", row, err)
	}
	// Someone started Claude in the pane again by hand: the row goes.
	f.endpoint.mu.Lock()
	f.endpoint.running, f.endpoint.snapshot.Panes[0].Agent = true, "claude"
	f.endpoint.snapshot.Agents = []herdr.Agent{{Agent: "claude", AgentStatus: "working", PaneID: "w1:p2", TabID: "w1:t2", StateChangeSeq: 9}}
	f.endpoint.mu.Unlock()
	visit(t0.Add(64 * time.Minute))
	if row, err := f.row(t); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("row %+v, %v", row, err)
	}
	if got := len(f.endpoint.inputs()); got != 3 {
		t.Fatalf("inputs %v", f.endpoint.inputs())
	}
}

// An open page holds the pane awake only until nobody has used it for the idle time.
func TestHibernateHostSkipsAWatchedPaneOnlyWhileItsPageIsUsed(t *testing.T) {
	shortenHibernationWaits(t, 2*time.Second)
	f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
	ctx := context.Background()
	loop := newHibernationState()
	visit := func(at time.Time) {
		t.Helper()
		hosts, err := f.db.HibernationHosts(ctx)
		if err != nil || len(hosts) != 1 {
			t.Fatalf("hosts %+v, %v", hosts, err)
		}
		f.api.hibernateHost(ctx, loop, hosts[0], at)
	}
	if _, err := f.db.SetHibernationSettings(ctx, f.owner, f.host.ID, hibernateOn); err != nil {
		t.Fatal(err)
	}
	page := activeSince(time.Now())
	t.Cleanup(f.api.viewers.enter(f.host.ID, "w1:p2", page))
	visit(time.Now().Add(-2 * time.Hour))
	visit(time.Now())
	if inputs := f.endpoint.inputs(); len(inputs) != 0 {
		t.Fatalf("hibernated a pane whose page was used within the idle time: %v", inputs)
	}
	page.set(time.Now().Add(-61 * time.Minute))
	visit(time.Now())
	if row, err := f.row(t); err != nil || row.State != store.HibernationHibernated {
		t.Fatalf("row %+v, %v", row, err)
	}
}

func TestHibernateHostAuditsASkipOnlyWhenTheReasonChanges(t *testing.T) {
	f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
	ctx := context.Background()
	if _, err := f.db.SetHibernationSettings(ctx, f.owner, f.host.ID, hibernateOn); err != nil {
		t.Fatal(err)
	}
	loop := newHibernationState()
	visit := func(at time.Time) {
		t.Helper()
		hosts, err := f.db.HibernationHosts(ctx)
		if err != nil || len(hosts) != 1 {
			t.Fatalf("hosts %+v, %v", hosts, err)
		}
		f.api.hibernateHost(ctx, loop, hosts[0], at)
	}
	// The session moved (ending the backoff) and then sat idle past the threshold again.
	idleAgain := func(from time.Time, seq int64, argv []string) time.Time {
		t.Helper()
		f.endpoint.mu.Lock()
		f.endpoint.snapshot.Agents[0].StateChangeSeq, f.endpoint.argv = seq, argv
		f.endpoint.mu.Unlock()
		visit(from)
		visit(from.Add(61 * time.Minute))
		return from.Add(61 * time.Minute)
	}
	unknown := []string{"claude"}
	bypass := []string{"claude", "--dangerously-skip-permissions", "--session-id", hibernateTestSession}

	at := idleAgain(time.Now(), 8, unknown)
	visit(at.Add(30 * time.Second))
	at = idleAgain(at.Add(time.Minute), 9, unknown)
	at = idleAgain(at.Add(time.Minute), 10, bypass)
	idleAgain(at.Add(time.Minute), 11, unknown)

	var results []string
	for _, entry := range slices.Backward(f.audits(t)) {
		var details map[string]any
		_ = json.Unmarshal(entry.Details, &details)
		if want := map[string]any{"pane_id": "w1:p2", "session_id": hibernateTestSession, "result": details["result"]}; !reflect.DeepEqual(details, want) {
			t.Fatalf("details %v", details)
		}
		results = append(results, details["result"].(string))
	}
	if want := []string{"launcher_unknown", "mode_unrestorable", "launcher_unknown"}; !reflect.DeepEqual(results, want) {
		t.Fatalf("audited %v, want %v", results, want)
	}
	if inputs := f.endpoint.inputs(); len(inputs) != 0 {
		t.Fatalf("inputs %v", inputs)
	}
}

func TestAResumeInTheTerminalIsAuditedAsAWake(t *testing.T) {
	for _, test := range []struct {
		name, state, code string
		audited           bool
	}{
		{"hibernated", store.HibernationHibernated, "", true},
		{"waking", store.HibernationWaking, "", true},
		{"wake failed", store.HibernationWakeFailed, "wake_timeout", true},
		{"exit never confirmed", store.HibernationFailed, "exit_timeout", false}, // That Claude never left.
	} {
		t.Run(test.name, func(t *testing.T) {
			f := newHibernateFixture(t, "")
			ctx := context.Background()
			if err := f.db.PutAgentHibernation(ctx, store.AgentHibernation{HostID: f.host.ID, PaneID: "w1:p2", TerminalID: "term_2", SessionID: hibernateTestSession,
				Launcher: "xcc", PermissionMode: "acceptEdits", StateChangeSeq: 6, State: test.state, ErrorCode: test.code}); err != nil {
				t.Fatal(err)
			}
			row, err := f.row(t)
			if err != nil {
				t.Fatal(err)
			}
			snapshot, _ := f.endpoint.Snapshot(ctx)
			if f.api.reconcileHibernation(ctx, f.owner, f.endpoint, snapshot, nil, row) {
				t.Fatal("kept the row of a pane running Claude")
			}
			wakes, err := f.db.ListAudit(ctx, store.AuditFilter{Page: store.Page{Limit: 20}, Action: "agent.wake"})
			if err != nil {
				t.Fatal(err)
			}
			if !test.audited {
				if len(wakes) != 0 {
					t.Fatalf("wakes %+v", wakes)
				}
				return
			}
			var details map[string]any
			if len(wakes) == 1 {
				_ = json.Unmarshal(wakes[0].Details, &details)
			}
			if want := map[string]any{"pane_id": "w1:p2", "session_id": hibernateTestSession, "launcher": "xcc", "permission_mode": "acceptEdits", "new_tab": false, "result": "resumed_in_terminal"}; !reflect.DeepEqual(details, want) {
				t.Fatalf("wakes %+v", wakes)
			}
		})
	}
}

func TestAnotherSessionInThePaneIsNotCountedAsAResume(t *testing.T) {
	const other = "9b1f2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d"
	for _, test := range []struct {
		name     string
		reported string // Herdr 上报的会话编号，空表示没报
		argv     []string
		replaced bool
	}{
		{"herdr reports it", other, []string{"claude"}, true},
		{"the command line carries it", "", []string{"claude", "--session-id", other}, true},
		{"neither knows", "", []string{"claude", "--resume", "--model"}, false},
		{"the command line resumes the recorded one", other, []string{"claude", "--resume", hibernateTestSession}, false},
	} {
		t.Run(test.name, func(t *testing.T) {
			f := newHibernateFixture(t, "")
			ctx := context.Background()
			f.endpoint.argv, f.endpoint.snapshot.Panes[0].AgentSession = test.argv, nil
			if test.reported != "" {
				f.endpoint.snapshot.Panes[0].AgentSession = &herdr.AgentSession{Source: "herdr:claude", Agent: "claude", Kind: "id", Value: test.reported}
			}
			putResumedHibernation(t, f.db, f.host.ID)
			row, err := f.row(t)
			if err != nil {
				t.Fatal(err)
			}
			snapshot, _ := f.endpoint.Snapshot(ctx)
			if f.api.reconcileHibernation(ctx, f.owner, f.endpoint, snapshot, nil, row) {
				t.Fatal("kept the row of a pane running Claude")
			}
			wakes, err := f.db.ListAudit(ctx, store.AuditFilter{Page: store.Page{Limit: 20}, Action: "agent.wake"})
			if err != nil {
				t.Fatal(err)
			}
			hibernations := f.audits(t)
			if !test.replaced {
				if len(wakes) != 1 || len(hibernations) != 0 {
					t.Fatalf("wakes %+v, hibernations %+v", wakes, hibernations)
				}
				return
			}
			var details map[string]any
			if len(hibernations) == 1 {
				_ = json.Unmarshal(hibernations[0].Details, &details)
			}
			if want := map[string]any{"pane_id": "w1:p2", "session_id": hibernateTestSession, "new_session_id": other, "result": "replaced"}; len(wakes) != 0 || !reflect.DeepEqual(details, want) {
				t.Fatalf("wakes %+v, hibernations %+v", wakes, hibernations)
			}
		})
	}
}

func TestHibernationSettingsAndKeepAwakeAreOwnerScoped(t *testing.T) {
	f := newHibernateFixture(t, "")
	settingsURL := f.url("session-host", "/hibernation")
	keepURL := f.url("session-host", "/panes/"+url.PathEscape("w1:p2")+"/keep-awake")
	got := requestJSON(t, f.client, "GET", settingsURL, f.csrf, nil, 200)
	if !reflect.DeepEqual(got["settings"], map[string]any{"enabled": false, "idle_minutes": float64(60), "collab_hours": float64(24), "allow_unknown_launcher": false, "updated_at": "0001-01-01T00:00:00Z"}) || len(got["keep_awake"].([]any)) != 0 {
		t.Fatalf("default %v", got)
	}
	for _, minutes := range []int{0, 10081} {
		if failed := requestJSON(t, f.client, "PUT", settingsURL, f.csrf, map[string]any{"enabled": true, "idle_minutes": minutes, "collab_hours": 24}, 400); failed["code"] != "invalid_idle_minutes" {
			t.Fatalf("minutes %d: %v", minutes, failed)
		}
	}
	for _, hours := range []int{0, 169} {
		if failed := requestJSON(t, f.client, "PUT", settingsURL, f.csrf, map[string]any{"enabled": true, "idle_minutes": 60, "collab_hours": hours}, 400); failed["code"] != "invalid_collab_hours" {
			t.Fatalf("hours %d: %v", hours, failed)
		}
	}
	saved := requestJSON(t, f.client, "PUT", settingsURL, f.csrf, map[string]any{"enabled": true, "idle_minutes": 90, "collab_hours": 6, "allow_unknown_launcher": true}, 200)
	if settings := saved["settings"].(map[string]any); settings["enabled"] != true || settings["idle_minutes"] != float64(90) || settings["collab_hours"] != float64(6) || settings["allow_unknown_launcher"] != true {
		t.Fatalf("saved %v", saved)
	}
	requestJSON(t, f.client, "PUT", keepURL, f.csrf, map[string]any{"on": true}, 200)
	if got = requestJSON(t, f.client, "GET", settingsURL, f.csrf, nil, 200); !reflect.DeepEqual(got["keep_awake"], []any{"w1:p2"}) {
		t.Fatalf("keep awake %v", got)
	}
	other := f.addMemberHost(t)
	for _, call := range []struct {
		method, url string
		body        map[string]any
	}{
		{"GET", f.url(other, "/hibernation"), nil},
		{"PUT", f.url(other, "/hibernation"), map[string]any{"enabled": true, "idle_minutes": 5, "collab_hours": 24}},
		{"PUT", f.url(other, "/panes/"+url.PathEscape("w1:p2")+"/keep-awake"), map[string]any{"on": true}},
	} {
		if failed := requestJSON(t, f.client, call.method, call.url, f.csrf, call.body, 404); failed["code"] != "host_not_found" {
			t.Fatalf("%s %s: %v", call.method, call.url, failed)
		}
	}
	if hosts, err := f.db.HibernationHosts(context.Background()); err != nil || len(hosts) != 1 || hosts[0].Host.ID != "session-host" {
		t.Fatalf("another user's host was changed: %+v, %v", hosts, err)
	}
	for _, action := range []string{"host.hibernation", "pane.keep_awake"} {
		if entries, err := f.db.ListAudit(context.Background(), store.AuditFilter{Action: action}); err != nil || len(entries) != 1 {
			t.Fatalf("%s audits %+v, %v", action, entries, err)
		}
	}
}

func TestSessionHibernationsComeFromTheAudit(t *testing.T) {
	f := newHibernateFixture(t, "")
	ctx := context.Background()
	other := f.addMemberHost(t)
	for _, entry := range []struct{ action, host, details string }{
		{"agent.hibernate", f.host.ID, `{"session_id":"` + hibernateTestSession + `","result":"hibernated"}`},
		{"transcript.opened", f.host.ID, `{"session_id":"` + hibernateTestSession + `"}`},
		{"agent.wake", f.host.ID, `{"session_id":"` + hibernateTestSession + `","result":"wake_failed"}`},
		{"agent.wake", f.host.ID, `{"session_id":"` + hibernateTestSession + `","result":"awake"}`},
		{"agent.hibernate", f.host.ID, `{"session_id":"` + hibernateTestSession + `","new_session_id":"another-session","result":"replaced"}`},
		{"agent.hibernate", f.host.ID, `{"session_id":"` + hibernateTestSession + `","result":"failed","error_code":"exit_timeout"}`},
		{"agent.hibernate", f.host.ID, `{"session_id":"` + hibernateTestSession + `","result":"failed","error_code":"pane_closed"}`},
		{"agent.hibernate", f.host.ID, `{"session_id":"` + hibernateTestSession + `","result":"failed","error_code":"escape_unknown"}`},
		// A row left hibernating by a restart has no exit audit of its own to borrow a time from.
		{"agent.hibernate", f.host.ID, `{"session_id":"` + hibernateTestSession + `","result":"hibernated","reconciled_from":"hibernating"}`},
		{"agent.wake", f.host.ID, `{"session_id":"` + hibernateTestSession + `","result":"resumed_in_terminal"}`},
		{"agent.hibernate", f.host.ID, `{"session_id":"another-session","result":"hibernated"}`},
		{"agent.hibernate", other, `{"session_id":"` + hibernateTestSession + `","result":"hibernated"}`},
	} {
		f.db.Audit(ctx, f.owner, entry.action, "host", entry.host, "", entry.details)
	}
	got := requestJSON(t, f.client, "GET", f.url(f.host.ID, "/sessions/"+hibernateTestSession+"/hibernations"), f.csrf, nil, 200)
	events := got["events"].([]any)
	kinds := make([]any, 0, len(events))
	for _, event := range events {
		if event.(map[string]any)["at"] == "" {
			t.Fatalf("events %v", events)
		}
		kinds = append(kinds, event.(map[string]any)["kind"])
	}
	if !reflect.DeepEqual(kinds, []any{"hibernated", "resumed", "hibernated", "hibernated", "resumed"}) {
		t.Fatalf("events %v", events)
	}
	entries, err := f.db.SessionAudit(ctx, f.host.ID, hibernateTestSession, "agent.hibernate")
	if err != nil {
		t.Fatal(err)
	}
	if at, err := time.Parse(time.RFC3339Nano, events[3].(map[string]any)["at"].(string)); err != nil || !at.Equal(entries[len(entries)-1].CreatedAt) {
		t.Fatalf("restart reconciled at %v, want its own time", events[3])
	}
	if failed := requestJSON(t, f.client, "GET", f.url(other, "/sessions/"+hibernateTestSession+"/hibernations"), f.csrf, nil, 404); failed["code"] != "host_not_found" {
		t.Fatalf("other host: %v", failed)
	}
	if failed := requestJSON(t, f.client, "GET", f.url(f.host.ID, "/sessions/bad!id/hibernations"), f.csrf, nil, 400); failed["code"] != "invalid_session_id" {
		t.Fatalf("bad id: %v", failed)
	}
}

func TestPromptToAHibernatedPaneIsRefusedWithoutTyping(t *testing.T) {
	f := newPromptFixture(t, idleScreen)
	ctx := context.Background()
	for _, state := range []string{store.HibernationHibernating, store.HibernationHibernated, store.HibernationWaking, store.HibernationWakeFailed} {
		if err := f.db.PutAgentHibernation(ctx, store.AgentHibernation{HostID: "prompt-host", PaneID: "w1:p1", SessionID: hibernateTestSession, State: state}); err != nil {
			t.Fatal(err)
		}
		if result := f.prompt(t, map[string]any{"text": "go on", "submit": true, "client_msg_id": "m-" + state}, 409); result["code"] != "pane_hibernated" {
			t.Fatalf("%s: %v", state, result)
		}
	}
	if len(f.endpoint.calls) != 0 {
		t.Fatalf("calls %+v", f.endpoint.calls)
	}
	// A failed exit usually leaves Claude in the pane; prompts go through as usual.
	if err := f.db.PutAgentHibernation(ctx, store.AgentHibernation{HostID: "prompt-host", PaneID: "w1:p1", SessionID: hibernateTestSession, State: store.HibernationFailed, ErrorCode: "exit_timeout"}); err != nil {
		t.Fatal(err)
	}
	f.endpoint.foreground = 77
	if result := f.prompt(t, map[string]any{"text": "go on", "submit": true, "client_msg_id": "m-failed"}, 200); result["delivered"] != "sent" {
		t.Fatalf("failed: %v", result)
	}
}

func TestPromptAfterAnUnconfirmedExitFindsClaudeGoneAndTypesNothing(t *testing.T) {
	f := newPromptFixture(t, promptScreen("$ "))
	ctx := context.Background()
	if err := f.db.PutAgentHibernation(ctx, store.AgentHibernation{HostID: "prompt-host", PaneID: "w1:p1", SessionID: hibernateTestSession, ClaudePID: 52, State: store.HibernationFailed, ErrorCode: "exit_timeout"}); err != nil {
		t.Fatal(err)
	}
	f.endpoint.processErr = errors.New("connection reset")
	if result := f.prompt(t, map[string]any{"text": "go on", "submit": true, "client_msg_id": "m-unknown"}, 502); result["code"] != "check_failed" {
		t.Fatalf("unknown: %v", result)
	}
	// Claude quit after the exit timed out: the shell is in front.
	f.endpoint.processErr, f.endpoint.foreground = nil, 41
	if result := f.prompt(t, map[string]any{"text": "go on", "submit": true, "client_msg_id": "m-gone"}, 409); result["code"] != "pane_hibernated" {
		t.Fatalf("gone: %v", result)
	}
	if sent := f.endpoint.callsOf("pane.send_input"); len(sent) != 0 || len(f.endpoint.callsOf("pane.send_keys")) != 0 {
		t.Fatalf("typed %+v", sent)
	}
	row, err := f.db.AgentHibernation(ctx, "prompt-host", "w1:p1")
	if err != nil || row.State != store.HibernationHibernated || row.ErrorCode != "" {
		t.Fatalf("row %+v err %v", row, err)
	}
	entries, err := f.db.ListAudit(ctx, store.AuditFilter{Page: store.Page{Limit: 20}, Action: "agent.hibernate"})
	if err != nil || len(entries) != 1 || !strings.Contains(string(entries[0].Details), `"result":"hibernated"`) ||
		!strings.Contains(string(entries[0].Details), `"reconciled_from":"exit_timeout"`) || !strings.Contains(string(entries[0].Details), `"claude_pid":52`) {
		t.Fatalf("audits %+v, %v", entries, err)
	}
}

func TestWorkbenchInputToAHibernatedPaneIsRefused(t *testing.T) {
	a, db, srv, client, admin := authFixture(t)
	endpoint := &screenTestEndpoint{}
	a.hosts.Close()
	a.hosts = screenTestPool{endpoint}
	owner := admin["user"].(map[string]any)["id"].(string)
	if err := db.CreateHost(t.Context(), store.Host{ID: "hst_fixture", OwnerID: owner, Name: "Screen", Transport: "ssh", Port: 22}); err != nil {
		t.Fatal(err)
	}
	if err := db.PutAgentHibernation(t.Context(), store.AgentHibernation{HostID: "hst_fixture", PaneID: "p_fixture", SessionID: hibernateTestSession, State: store.HibernationHibernated}); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	t.Cleanup(cancel)
	ws := fixtureSocketHello(t, ctx, srv, client, `{"t":"hello","protocol":1,"browser_instance_id":"hibernate-browser-instance"}`)
	defer ws.Close(websocket.StatusNormalClosure, "")
	browser := &screenBrowser{t: t, ctx: ctx, ws: ws}
	for _, method := range []string{"pane.send_input", "pane.send_keys"} {
		browser.send(map[string]any{"t": "call", "id": method, "method": method, "params": map[string]any{"pane_id": "p_fixture", "text": "ls", "keys": []string{"Enter"}}})
		if reply := browser.next("error", "res"); reply["t"] != "error" || reply["code"] != "pane_hibernated" || reply["id"] != method {
			t.Fatalf("%s reply %v", method, reply)
		}
	}
	if endpoint.inputs.Load() != 0 {
		t.Fatal("input reached a hibernated pane")
	}
	if err := db.PutAgentHibernation(t.Context(), store.AgentHibernation{HostID: "hst_fixture", PaneID: "p_fixture", SessionID: hibernateTestSession, State: store.HibernationFailed}); err != nil {
		t.Fatal(err)
	}
	browser.send(map[string]any{"t": "call", "id": "c2", "method": "pane.send_input", "params": map[string]any{"pane_id": "p_fixture", "text": "ls", "keys": []string{"Enter"}}})
	if reply := browser.next("res"); reply["id"] != "c2" || endpoint.inputs.Load() != 1 {
		t.Fatalf("reply %v inputs %d", reply, endpoint.inputs.Load())
	}
}

func TestHibernationOverlayShowsTheSessionThatLeft(t *testing.T) {
	shell := herdr.Snapshot{
		Panes: []herdr.Pane{
			{ID: "w1:p2", WorkspaceID: "w1", TabID: "w1:t2", TerminalID: "term_2", CWD: "/srv/proj", TerminalTitleStripped: "zsh"},
			{ID: "w1:p3", WorkspaceID: "w1", TabID: "w1:t2", TerminalID: "term_3"},
			{ID: "w1:p4", WorkspaceID: "w1", TabID: "w1:t2", TerminalID: "term_4", Agent: "claude", AgentStatus: "idle"},
			{ID: "w1:p5", WorkspaceID: "w1", TabID: "w1:t2", TerminalID: "term_5b"},
		},
		Agents: []herdr.Agent{{Agent: "claude", AgentStatus: "idle", PaneID: "w1:p4", StateChangeSeq: 3}},
	}
	row := func(pane, terminal, state string) store.AgentHibernation {
		return store.AgentHibernation{PaneID: pane, TerminalID: terminal, SessionID: hibernateTestSession, CWD: "/srv/proj", Name: "claude", Title: "Fix login", AgentStatus: "done", StateChangeSeq: 7, State: state}
	}
	view, overlaid := hibernationOverlay(shell, map[string]store.AgentHibernation{
		"w1:p2": row("w1:p2", "term_2", store.HibernationHibernated),
		"w1:p3": row("w1:p3", "term_3", store.HibernationFailed),
		"w1:p4": row("w1:p4", "term_4", store.HibernationHibernating), // Claude is still on its way out.
		"w1:p5": row("w1:p5", "term_5", store.HibernationHibernated),  // The terminal was replaced.
	})
	if !reflect.DeepEqual(overlaid, map[string]store.AgentHibernation{"w1:p2": row("w1:p2", "term_2", store.HibernationHibernated), "w1:p4": row("w1:p4", "term_4", store.HibernationHibernating)}) {
		t.Fatalf("overlaid %v", overlaid)
	}
	evidence := &herdr.AgentSession{Source: "herdr:claude", Agent: "claude", Kind: "id", Value: hibernateTestSession}
	want := shell.Panes[0]
	want.Agent, want.AgentStatus, want.AgentSession, want.TerminalTitleStripped = "claude", "done", evidence, "Fix login"
	if !reflect.DeepEqual(view.Panes[0], want) || !reflect.DeepEqual(view.Panes[1:], shell.Panes[1:]) {
		t.Fatalf("panes %+v", view.Panes)
	}
	agents := append(slices.Clone(shell.Agents), herdr.Agent{Name: "claude", Agent: "claude", AgentStatus: "done", PaneID: "w1:p2", WorkspaceID: "w1", TabID: "w1:t2", CWD: "/srv/proj", StateChangeSeq: 7, AgentSession: evidence})
	if !reflect.DeepEqual(view.Agents, agents) {
		t.Fatalf("agents %+v", view.Agents)
	}
	if shell.Panes[0].Agent != "" || len(shell.Agents) != 1 {
		t.Fatal("the overlay changed Herdr's snapshot")
	}
}

func TestHibernatedSessionsStayInTheOverviewAndSnapshot(t *testing.T) {
	shortenHibernationWaits(t, 2*time.Second)
	f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
	if got := f.hibernate(hibernateOn); got != store.HibernationHibernated {
		t.Fatalf("outcome %q", got)
	}
	f.endpoint.mu.Lock()
	pane := &f.endpoint.snapshot.Panes[0]
	f.endpoint.snapshot.Agents, pane.Agent, pane.AgentStatus, pane.AgentSession, pane.TerminalTitleStripped = nil, "", "", nil, "zsh"
	f.endpoint.mu.Unlock()

	overview := requestJSON(t, f.client, "GET", f.server+"/api/agents", f.csrf, nil, 200)
	agents := overview["agents"].([]any)
	if len(agents) != 1 || len(overview["terminals"].([]any)) != 0 {
		t.Fatalf("overview %v", overview)
	}
	if agent := agents[0].(map[string]any); agent["pane_id"] != "w1:p2" || agent["agent"] != "claude" || agent["title"] != "Fix login" || agent["hibernation"] != store.HibernationHibernated || agent["state_change_seq"] != float64(7) {
		t.Fatalf("agent %v", agent)
	}
	snapshot := requestJSON(t, f.client, "GET", f.url("session-host", "/snapshot"), f.csrf, nil, 200)["snapshot"].(map[string]any)
	if pane := snapshot["panes"].([]any)[0].(map[string]any); pane["agent"] != "claude" || pane["terminal_title_stripped"] != "Fix login" {
		t.Fatalf("pane %v", pane)
	}
}

func TestAFocusedFinishStaysUnseenDoneAfterHibernating(t *testing.T) {
	shortenHibernationWaits(t, 2*time.Second)
	f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
	serve := func(status string, seq int64) {
		f.endpoint.mu.Lock()
		f.endpoint.snapshot.Panes[0].AgentStatus, f.endpoint.snapshot.Agents[0].AgentStatus, f.endpoint.snapshot.Agents[0].StateChangeSeq = status, status, seq
		f.endpoint.mu.Unlock()
	}
	attention := func() string {
		for _, agent := range requestJSON(t, f.client, "GET", f.server+"/api/agents", f.csrf, nil, 200)["agents"].([]any) {
			if agent := agent.(map[string]any); agent["pane_id"] == "w1:p2" {
				return fmt.Sprint(agent["attention"])
			}
		}
		return ""
	}
	serve("working", 6)
	attention()
	serve("idle", 7)
	if got := attention(); got != "unseen_done" {
		t.Fatalf("before hibernating: %q", got)
	}
	if got := f.hibernate(hibernateOn); got != store.HibernationHibernated {
		t.Fatalf("outcome %q", got)
	}
	if row, err := f.row(t); err != nil || row.AgentStatus != "done" || row.StateChangeSeq != 7 {
		t.Fatalf("row %+v, %v", row, err)
	}
	// Herdr 晚一拍：pane 还标着 claude，Agent 已经没了，内存里的这一轮跟着被忘掉。
	f.endpoint.mu.Lock()
	f.endpoint.snapshot.Agents = nil
	f.endpoint.mu.Unlock()
	attention()
	f.endpoint.mu.Lock()
	pane := &f.endpoint.snapshot.Panes[0]
	pane.Agent, pane.AgentStatus, pane.AgentSession, pane.TerminalTitleStripped = "", "", nil, "zsh"
	f.endpoint.mu.Unlock()
	if got := attention(); got != "unseen_done" {
		t.Fatalf("hibernated: %q", got)
	}
	requestJSON(t, f.client, "POST", f.server+"/api/agents/seen", f.csrf, map[string]any{"host_id": f.host.ID, "pane_id": "w1:p2", "state_change_seq": 7}, 200)
	if got := attention(); got != "seen" {
		t.Fatalf("after looking at it: %q", got)
	}
}

func TestWorkbenchSnapshotCarriesHibernation(t *testing.T) {
	a, db, srv, client, admin := authFixture(t)
	a.hosts.Close()
	a.hosts = screenTestPool{&screenTestEndpoint{}}
	owner := admin["user"].(map[string]any)["id"].(string)
	if err := db.CreateHost(t.Context(), store.Host{ID: "hst_fixture", OwnerID: owner, Name: "Screen", Transport: "ssh", Port: 22}); err != nil {
		t.Fatal(err)
	}
	if _, err := db.SetHibernationSettings(t.Context(), owner, "hst_fixture", hibernateOn); err != nil {
		t.Fatal(err)
	}
	if err := db.SetKeepAwake(t.Context(), owner, "hst_fixture", "p_fixture", true); err != nil {
		t.Fatal(err)
	}
	if err := db.PutAgentHibernation(t.Context(), store.AgentHibernation{HostID: "hst_fixture", PaneID: "p_fixture", TerminalID: "term_fixture", SessionID: hibernateTestSession,
		PermissionMode: "acceptEdits", Title: "Fix login", AgentStatus: "idle", StateChangeSeq: 7, State: store.HibernationHibernated}); err != nil {
		t.Fatal(err)
	}
	if err := db.PutAgentHibernation(t.Context(), store.AgentHibernation{HostID: "hst_fixture", PaneID: "p_closed", WorkspaceID: "w1", SessionID: hibernateTestSession,
		Title: "Old task", State: store.HibernationFailed, ErrorCode: hibernationPaneClosed}); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	t.Cleanup(cancel)
	ws := fixtureSocketHello(t, ctx, srv, client, `{"t":"hello","protocol":1,"browser_instance_id":"hibernate-browser-instance"}`)
	defer ws.Close(websocket.StatusNormalClosure, "")
	message := (&screenBrowser{t: t, ctx: ctx, ws: ws}).next("snapshot")
	snapshot := message["snapshot"].(map[string]any)
	if pane := snapshot["panes"].([]any)[0].(map[string]any); pane["agent"] != "claude" || pane["terminal_title_stripped"] != "Fix login" || len(snapshot["agents"].([]any)) != 1 {
		t.Fatalf("snapshot %v", snapshot)
	}
	hibernation := message["hibernation"].(map[string]any)
	closed, _ := hibernation["closed"].([]any)
	delete(hibernation, "closed")
	if want := map[string]any{"enabled": true, "panes": map[string]any{"p_fixture": store.HibernationHibernated}, "modes": map[string]any{"p_fixture": "acceptEdits"},
		"keep_awake": []any{"p_fixture"}}; !reflect.DeepEqual(hibernation, want) {
		t.Fatalf("hibernation %v", hibernation)
	}
	if len(closed) != 1 || closed[0].(map[string]any)["pane_id"] != "p_closed" || closed[0].(map[string]any)["title"] != "Old task" || closed[0].(map[string]any)["workspace_id"] != "w1" {
		t.Fatalf("closed %v", closed)
	}
}

// putResumedHibernation leaves a hibernated row on w1:p2 while the fixture's
// Herdr already reports Claude running there again.
func putResumedHibernation(t *testing.T, db *store.Store, hostID string) {
	t.Helper()
	if err := db.PutAgentHibernation(t.Context(), store.AgentHibernation{HostID: hostID, PaneID: "w1:p2", TerminalID: "term_2", SessionID: hibernateTestSession,
		Launcher: "xcc", PermissionMode: "acceptEdits", AgentStatus: "idle", StateChangeSeq: 6, State: store.HibernationHibernated}); err != nil {
		t.Fatal(err)
	}
}

func TestWorkbenchSnapshotReconcilesASessionResumedInTheTerminal(t *testing.T) {
	a, db, srv, client, admin := authFixture(t)
	a.stopBackground()
	a.hosts.Close()
	a.hosts = &sessionTestPool{endpoint: newHibernateTestEndpoint(claudeScreen(t, "idle-accept-edits"))}
	owner := admin["user"].(map[string]any)["id"].(string)
	if err := db.CreateHost(t.Context(), store.Host{ID: "hst_fixture", OwnerID: owner, Name: "Screen", Transport: "ssh", Port: 22}); err != nil {
		t.Fatal(err)
	}
	putResumedHibernation(t, db, "hst_fixture")
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	t.Cleanup(cancel)
	ws := fixtureSocketHello(t, ctx, srv, client, `{"t":"hello","protocol":1,"browser_instance_id":"hibernate-browser-instance"}`)
	defer ws.Close(websocket.StatusNormalClosure, "")
	message := (&screenBrowser{t: t, ctx: ctx, ws: ws}).next("snapshot")
	if panes := message["hibernation"].(map[string]any)["panes"]; !reflect.DeepEqual(panes, map[string]any{}) {
		t.Fatalf("hibernation %v", message["hibernation"])
	}
	if row, err := db.AgentHibernation(t.Context(), "hst_fixture", "w1:p2"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("row %+v, %v", row, err)
	}
}

func TestTheOverviewReconcilesASessionResumedInTheTerminal(t *testing.T) {
	f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
	putResumedHibernation(t, f.db, f.host.ID)
	agents := requestJSON(t, f.client, "GET", f.server+"/api/agents", f.csrf, nil, 200)["agents"].([]any)
	if len(agents) != 1 || agents[0].(map[string]any)["hibernation"] != nil {
		t.Fatalf("agents %v", agents)
	}
	if row, err := f.row(t); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("row %+v, %v", row, err)
	}
}

func TestAPaneThatDidNotMatchIsLeftToTheHibernationRound(t *testing.T) {
	f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
	f.endpoint.running = false // Herdr 还报着 Claude，进程已经是 shell。
	putResumedHibernation(t, f.db, f.host.ID)
	overview := func() {
		agents := requestJSON(t, f.client, "GET", f.server+"/api/agents", f.csrf, nil, 200)["agents"].([]any)
		if len(agents) != 1 || agents[0].(map[string]any)["hibernation"] != store.HibernationHibernated {
			t.Fatalf("agents %v", agents)
		}
	}
	overview()
	overview()
	if calls := f.endpoint.callsOf("pane.process_info"); len(calls) != 1 {
		t.Fatalf("process reads %d", len(calls))
	}
	f.api.resumeChecks.panes[hibernationKey(f.host.ID, "w1:p2")] = time.Now().Add(-hibernationInterval)
	overview()
	if calls := f.endpoint.callsOf("pane.process_info"); len(calls) != 2 {
		t.Fatalf("process reads after the interval %d", len(calls))
	}
	if _, err := f.row(t); err != nil {
		t.Fatal(err)
	}
}
