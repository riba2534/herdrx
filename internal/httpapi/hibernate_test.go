package httpapi

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/riba2534/herdrx/internal/herdr"
	"github.com/riba2534/herdrx/internal/hostruntime"
	"github.com/riba2534/herdrx/internal/store"
	"github.com/riba2534/herdrx/internal/terminalwire"
	"github.com/riba2534/herdrx/internal/testpaths"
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
// rejectExit has Herdr refuse the /exit, loseExit and loseEnter lose the
// connection while sending /exit or Enter. onSnapshot runs on every snapshot
// with the mutex held.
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
	loseExit    bool
	loseEnter   bool
	typed       string
	hintReads   int
	log         []byte        // Claude 会话记录；nil 表示没有
	logErr      error         // ClaudeLog fails with it when set
	logChunk    int           // bytes per ClaudeLog read; 0 for the rest of the file
	logDelay    time.Duration // how long each ClaudeLog read takes
	logOffsets  []int64       // offsets ClaudeLog was asked for, in order
	calls       []promptCall
	snapshotErr error // Snapshot fails with it when set
	snapshots   int
	onSnapshot  func(*hibernateTestEndpoint)
	onRead      func(*hibernateTestEndpoint) // runs on every pane.read with the mutex held
	onExit      func()                       // runs once /exit is typed, with the mutex held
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
	e.snapshots++
	if e.onSnapshot != nil {
		e.onSnapshot(e)
	}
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
		if e.onRead != nil {
			e.onRead(e)
		}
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
		keys, _ := values["keys"].([]string)
		switch {
		case e.rejectExit && values["text"] == "/exit":
			return nil, &herdr.APIError{Code: "pane_not_found", Message: "pane not found"}
		case e.loseExit && values["text"] == "/exit", e.loseEnter && slices.Contains(keys, "Enter"):
			return nil, errors.New("connection lost")
		}
		e.typed += values["text"].(string)
		if values["text"] == "/exit" && e.onExit != nil {
			e.onExit()
		}
		if slices.Contains(keys, "Enter") {
			if e.typed == "/exit" {
				switch e.exitTo {
				case "shell":
					e.running, e.screen = false, hibernateTestPrompt
					if e.hintReads > 0 {
						e.screen = "Resume this session with:\nclaude --resume " + hibernateTestSession + "\n"
					}
				case "blocked":
					e.screen = e.blocked
				case "closed":
					e.closed, e.snapshot.Panes, e.snapshot.Agents = true, nil, nil
				}
			}
			e.typed = ""
		} else if !e.running {
			e.screen = hibernateTestPrompt + e.typed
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
	delay := e.logDelay
	e.mu.Unlock()
	time.Sleep(delay)
	e.mu.Lock()
	defer e.mu.Unlock()
	e.logOffsets = append(e.logOffsets, offset)
	if e.logErr != nil {
		return herdr.ClaudeLogChunk{}, e.logErr
	}
	if e.log == nil || cwd != "/srv/proj" || sessionID != hibernateTestSession {
		return herdr.ClaudeLogChunk{}, herdr.ErrClaudeLogMissing
	}
	data := e.log[min(offset, int64(len(e.log))):]
	if e.logChunk > 0 {
		data = data[:min(len(data), e.logChunk)]
	}
	return herdr.ClaudeLogChunk{Data: data, Size: int64(len(e.log)), Identity: "1:2"}, nil
}

func (*hibernateTestEndpoint) OpenTerminal(context.Context, herdr.TerminalOpen) (herdr.TerminalProcess, error) {
	return nil, errors.New("hibernation must not open a terminal stream")
}
func (*hibernateTestEndpoint) StageImage(context.Context, string, io.Reader) (string, error) {
	return "", errors.New("unexpected")
}
func (*hibernateTestEndpoint) Close() error { return nil }

// edit changes the endpoint under its lock, for tests that change it between requests.
func (e *hibernateTestEndpoint) edit(change func(*hibernateTestEndpoint)) {
	e.mu.Lock()
	defer e.mu.Unlock()
	change(e)
}

type hibernateFixture struct {
	*sessionFixture
	host     store.Host
	endpoint *hibernateTestEndpoint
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
	return &hibernateFixture{sessionFixture: base, host: host, endpoint: endpoint}
}

// hibernate asks to hibernate w1:p2 as the menu does, and checks the status.
func (f *hibernateFixture) hibernate(t *testing.T, want int) map[string]any {
	t.Helper()
	return requestJSON(t, f.client, "POST", f.url(f.host.ID, "/panes/"+url.PathEscape("w1:p2")+"/hibernate"), f.csrf, map[string]any{}, want)
}

// backdate makes w1:p2's row look last changed that long ago.
func (f *hibernateFixture) backdate(t *testing.T, by time.Duration) {
	t.Helper()
	raw, err := sql.Open("sqlite", filepath.Join(f.api.config.DataDir, "herdrx.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer raw.Close()
	if _, err := raw.Exec(`UPDATE agent_hibernations SET updated_at=? WHERE host_id=? AND pane_id='w1:p2'`, time.Now().Add(-by).UTC().Format(time.RFC3339Nano), f.host.ID); err != nil {
		t.Fatal(err)
	}
}

// overview loads the task list, which reconciles the host's hibernation records.
func (f *hibernateFixture) overview(t *testing.T) map[string]any {
	t.Helper()
	return requestJSON(t, f.client, "GET", f.server+"/api/agents", f.csrf, nil, 200)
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

// auditDetails decodes the newest hibernation audit.
func (f *hibernateFixture) auditDetails(t *testing.T) map[string]any {
	t.Helper()
	audits := f.audits(t)
	if len(audits) == 0 {
		t.Fatal("no hibernation audit")
	}
	var details map[string]any
	if err := json.Unmarshal(audits[0].Details, &details); err != nil {
		t.Fatal(err)
	}
	return details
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

// workingScreen is Claude in accept-edits mode with its spinner above the input box.
// teammatesScreen 是带着正在跑的队友的空闲 Claude；`← 2 agents` 只是 Agent 面板入口（真实空闲会话也一直显示），不挡休眠。
var (
	teammatesScreen   = promptScreen("● 2", "", promptRule, "❯ ", promptRule, "  ⏵⏵ bypass permissions on (shift+tab to cycle) · 2 teammates")
	agentsEntryScreen = promptScreen("● 2", "", promptRule, "❯ ", promptRule, "  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 2 agents")
)

var workingScreen = promptScreen("● Reading the login handler", "", "✻ Wibbling… (16s · ↓ 1.3k tokens)", promptRule, "❯ ", promptRule, "  ⏵⏵ accept edits on (shift+tab to cycle)")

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
		"working-1":                   {"working", ""},
	} {
		if reason, mode := hibernationScreen(claudeScreen(t, name)); reason != want[0] || mode != want[1] {
			t.Errorf("%s: reason=%q mode=%q", name, reason, mode)
		}
	}
	for name, test := range map[string][2]string{
		"draft":                  {draftScreen, "draft"},
		"shortcuts footer only":  {idleScreen, "mode_unknown"},
		"spinner over the input": {workingScreen, "working"},
		"teammates running":      {teammatesScreen, "agents"},
		"agents panel entry":     {agentsEntryScreen, ""},
	} {
		if reason, _ := hibernationScreen(test[0]); reason != test[1] {
			t.Errorf("%s: reason=%q", name, reason)
		}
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
		row     store.AgentHibernation
		pane    *herdr.Pane
		agent   *herdr.Agent
		running bool
		state   string
		code    string
		term    string
		action  hibernationAction
	}{
		"pane gone":               {row: base, action: hibernationDelete},
		"claude is back":          {row: base, pane: claude, agent: agent, running: true, action: hibernationDelete},
		"failed exit still there": {row: with(func(r *store.AgentHibernation) { r.State, r.ErrorCode = store.HibernationFailed, "exit_timeout" }), pane: claude, agent: agent, running: true, state: store.HibernationFailed, code: "exit_timeout", action: hibernationKeep},
		"failed exit then used":   {row: with(func(r *store.AgentHibernation) { r.State = store.HibernationFailed; r.StateChangeSeq = 6 }), pane: claude, agent: agent, running: true, action: hibernationDelete},
		"stale herdr agent":       {row: with(func(r *store.AgentHibernation) { r.State = store.HibernationHibernating }), pane: claude, agent: agent, state: store.HibernationHibernated, action: hibernationPut},
		"failed exit did finish":  {row: with(func(r *store.AgentHibernation) { r.State, r.ErrorCode = store.HibernationFailed, "exit_timeout" }), pane: shell, state: store.HibernationHibernated, action: hibernationPut},
		"settled":                 {row: base, pane: shell, state: store.HibernationHibernated, action: hibernationKeep},
		// Herdr restoring its workspaces and a new pane in the same directory look alike: neither is bound.
		"new shell, same directory": {row: base, pane: &herdr.Pane{ID: "p", TerminalID: "term_2", CWD: "/srv/proj"}, state: store.HibernationFailed, code: hibernationPaneClosed, term: "term_2", action: hibernationUnbind},
		"waking, new shell": {row: with(func(r *store.AgentHibernation) { r.State = store.HibernationWaking }), pane: &herdr.Pane{ID: "p", TerminalID: "term_2", CWD: "/srv/proj"},
			state: store.HibernationFailed, code: hibernationPaneClosed, term: "term_2", action: hibernationUnbind},
		"new shell elsewhere":     {row: base, pane: &herdr.Pane{ID: "p", TerminalID: "term_2", CWD: "/srv/other"}, action: hibernationSupersede},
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
			pane: &herdr.Pane{ID: "p", TerminalID: "term_2", CWD: "/srv/proj"}, action: hibernationSupersede},
	} {
		next, action := hibernationNext(test.row, test.pane, test.agent, test.running, now)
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

func TestHibernateExitsAnIdleClaudeOnce(t *testing.T) {
	for name, mode := range map[string]string{"idle-accept-edits": "acceptEdits", "idle-dontask-fullscreen": "dontAsk"} {
		t.Run(name, func(t *testing.T) {
			shortenHibernationWaits(t, 2*time.Second)
			f := newHibernateFixture(t, claudeScreen(t, name))
			f.endpoint.snapshot.Panes[0].Label = "Login fix"
			got := f.hibernate(t, 200)
			if want := map[string]any{"state": store.HibernationHibernated, "pane_id": "w1:p2", "session_id": hibernateTestSession}; !reflect.DeepEqual(got, want) {
				t.Fatalf("reply %v", got)
			}
			// Nothing waits at the prompt afterwards: the shell is left as Claude left it.
			if got := strings.Join(f.endpoint.inputs(), ","); got != `/exit|[],|["Enter"]` {
				t.Fatalf("inputs %s", got)
			}
			row, err := f.row(t)
			if err != nil || row.State != store.HibernationHibernated || row.ErrorCode != "" || row.SessionID != hibernateTestSession || row.Launcher != "xcc" || !row.AllowBypass ||
				row.PermissionMode != mode || row.ShellPrompt != promptHash("user@host ~/proj $") || row.TerminalID != "term_2" || row.TabID != "w1:t2" || row.CWD != "/srv/proj" || row.PaneLabel != "Login fix" || row.Title != "Fix login" || row.StateChangeSeq != 7 || row.AgentStatus != "idle" {
				t.Fatalf("row %+v, %v", row, err)
			}
			audits := f.audits(t)
			if len(audits) != 1 || audits[0].UserID != f.owner || audits[0].TargetID != f.host.ID {
				t.Fatalf("audits %+v", audits)
			}
			if want := map[string]any{"pane_id": "w1:p2", "session_id": hibernateTestSession, "launcher": "xcc", "permission_mode": mode, "result": store.HibernationHibernated}; !reflect.DeepEqual(f.auditDetails(t), want) {
				t.Fatalf("details %v", f.auditDetails(t))
			}
			f.assertNoArgv(t)
		})
	}
}

// Every refusal answers 409 with its code and a next step, types nothing, leaves no row and is audited.
func TestHibernateRefusesWhatItCannotRestore(t *testing.T) {
	bypassScreen := func(t *testing.T) string {
		return strings.Replace(claudeScreen(t, "idle-accept-edits"), "accept edits on", "bypass permissions on", 1)
	}
	peer := `{"type":"assistant","timestamp":"` + time.Now().Add(-2*time.Hour).UTC().Format(time.RFC3339Nano) + `","message":{"content":[{"type":"tool_use","id":"t1","name":"SendMessage","input":{"to":"main","message":"hi"}}]}}` + "\n"
	cron := `{"type":"assistant","timestamp":"` + time.Now().Add(-3*time.Hour).UTC().Format(time.RFC3339Nano) + `","message":{"content":[{"type":"tool_use","id":"t2","name":"CronCreate","input":{"cron":"7 * * * *","prompt":"check"}}]}}` + "\n"
	for name, test := range map[string]struct {
		screen  func(*testing.T) string
		prepare func(*testing.T, *hibernateFixture)
		want    string
	}{
		"not claude":       {prepare: func(_ *testing.T, f *hibernateFixture) { f.endpoint.snapshot.Agents[0].Agent = "codex" }, want: "not_claude"},
		"no agent":         {prepare: func(_ *testing.T, f *hibernateFixture) { f.endpoint.snapshot.Agents = nil }, want: "not_claude"},
		"no session":       {prepare: func(_ *testing.T, f *hibernateFixture) { f.endpoint.snapshot.Panes[0].AgentSession = nil }, want: "no_session"},
		"herdr working":    {prepare: func(_ *testing.T, f *hibernateFixture) { f.endpoint.snapshot.Agents[0].AgentStatus = "working" }, want: "working"},
		"herdr blocked":    {prepare: func(_ *testing.T, f *hibernateFixture) { f.endpoint.snapshot.Agents[0].AgentStatus = "blocked" }, want: "working"},
		"spinner":          {screen: func(*testing.T) string { return workingScreen }, want: "working"},
		"teammates":        {screen: func(*testing.T) string { return teammatesScreen }, want: "agents"},
		"terminal unknown": {prepare: func(_ *testing.T, f *hibernateFixture) { f.endpoint.snapshot.Panes[0].TerminalID = "" }, want: "terminal_unknown"},
		"session changed": {prepare: func(_ *testing.T, f *hibernateFixture) {
			// Claude moved on while its log was read: the second snapshot, taken under the lock, has a newer round.
			f.endpoint.onSnapshot = func(e *hibernateTestEndpoint) {
				if e.snapshots == 2 {
					e.snapshot.Agents[0].StateChangeSeq++
				}
			}
		}, want: "session_changed"},
		"background work":            {screen: func(t *testing.T) string { return claudeScreen(t, "background-shell") }, want: "background"},
		"background work fullscreen": {screen: func(t *testing.T) string { return claudeScreen(t, "background-shell-fullscreen") }, want: "background"},
		"plan approval":              {screen: func(t *testing.T) string { return claudeScreen(t, "plan-dialog") }, want: "dialog"},
		"draft":                      {screen: func(*testing.T) string { return draftScreen }, want: "draft"},
		"mode unreadable":            {screen: func(*testing.T) string { return idleScreen }, want: "mode_unknown"},
		"not under the shell":        {prepare: func(_ *testing.T, f *hibernateFixture) { f.endpoint.running = false }, want: "not_child"},
		// Plain claude may not be what started it: the gateway and key may differ, so there is no fallback.
		"typed by hand": {prepare: func(_ *testing.T, f *hibernateFixture) { f.endpoint.argv = []string{"claude"} }, want: "launcher_unknown"},
		"bypass by hand": {screen: bypassScreen, prepare: func(_ *testing.T, f *hibernateFixture) {
			f.endpoint.argv = []string{"claude", "--dangerously-skip-permissions"}
		}, want: "launcher_unknown"},
		"bypass not allowed": {screen: bypassScreen, prepare: func(_ *testing.T, f *hibernateFixture) {
			f.endpoint.argv = []string{"claude", "--session-id", hibernateTestSession}
		}, want: "bypass_unrestorable"},
		// The flag may come from the alias; it beats --permission-mode, so the session would come back bypassed.
		"bypass flag under another mode": {prepare: func(_ *testing.T, f *hibernateFixture) {
			f.endpoint.argv = []string{"claude", "--dangerously-skip-permissions", "--session-id", hibernateTestSession}
		}, want: "mode_unrestorable"},
		"collaborating":   {prepare: func(_ *testing.T, f *hibernateFixture) { f.endpoint.log = []byte(peer) }, want: "collaborating"},
		"scheduled":       {prepare: func(_ *testing.T, f *hibernateFixture) { f.endpoint.log = []byte(cron) }, want: "scheduled"},
		"log missing":     {prepare: func(_ *testing.T, f *hibernateFixture) { f.endpoint.log = nil }, want: "log_missing"},
		"log unsupported": {prepare: func(_ *testing.T, f *hibernateFixture) { f.endpoint.logErr = herdr.ErrClaudeLogUnsupported }, want: "log_unsupported"},
		"another input in flight": {prepare: func(t *testing.T, f *hibernateFixture) {
			unlock, err := f.api.prompts.answers.lock(context.Background(), f.host.ID+"\x00w1:p2")
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(unlock)
		}, want: "pane_busy"},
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
			got := f.hibernate(t, 409)
			if got["code"] != test.want || got["error"] != hibernationRefusals[test.want] || got["error"] == "" {
				t.Fatalf("reply %v", got)
			}
			if inputs := f.endpoint.inputs(); len(inputs) != 0 {
				t.Fatalf("typed %v", inputs)
			}
			if row, err := f.row(t); !errors.Is(err, store.ErrNotFound) {
				t.Fatalf("row %+v, %v", row, err)
			}
			if details := f.auditDetails(t); details["result"] != test.want || details["pane_id"] != "w1:p2" {
				t.Fatalf("audit %v", details)
			}
			f.assertNoArgv(t)
		})
	}
}

// A record already on the pane is never overwritten, whatever state it is in.
func TestHibernateLeavesAnExistingRecordAlone(t *testing.T) {
	for state, want := range map[string]string{
		store.HibernationHibernated:  "already_hibernated",
		store.HibernationHibernating: "pane_hibernating",
		store.HibernationFailed:      "hibernation_unconfirmed",
		store.HibernationWaking:      "hibernation_unconfirmed",
		store.HibernationWakeFailed:  "hibernation_unconfirmed",
	} {
		t.Run(state, func(t *testing.T) {
			f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
			existing := store.AgentHibernation{HostID: f.host.ID, PaneID: "w1:p2", TerminalID: "term_2", SessionID: hibernateTestSession, Launcher: "xcc", State: state, ErrorCode: "exit_timeout"}
			if err := f.db.PutAgentHibernation(context.Background(), existing); err != nil {
				t.Fatal(err)
			}
			if got := f.hibernate(t, 409); got["code"] != want {
				t.Fatalf("reply %v", got)
			}
			if inputs := f.endpoint.inputs(); len(inputs) != 0 {
				t.Fatalf("typed %v", inputs)
			}
			if row, err := f.row(t); err != nil || row.State != state || row.ErrorCode != "exit_timeout" {
				t.Fatalf("row %+v, %v", row, err)
			}
		})
	}
}

func TestHibernateAnswersWhenThePaneOrHostIsNotThere(t *testing.T) {
	f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
	if got := requestJSON(t, f.client, "POST", f.url(f.host.ID, "/panes/"+url.PathEscape("w1:p9")+"/hibernate"), f.csrf, map[string]any{}, 404); got["code"] != "pane_not_found" {
		t.Fatalf("missing pane: %v", got)
	}
	f.endpoint.snapshotErr = errors.New("connection reset")
	if got := f.hibernate(t, 502); got["code"] != "herdr_unavailable" {
		t.Fatalf("herdr down: %v", got)
	}
	f.endpoint.snapshotErr = nil
	if got := requestJSON(t, f.client, "POST", f.url(f.host.ID, "/panes/"+url.PathEscape("w1:p2")+"/hibernate"), f.csrf, map[string]any{"idle_minutes": 5}, 400); got["code"] != "invalid_request" {
		t.Fatalf("unknown field: %v", got)
	}
	other := f.addMemberHost(t)
	if got := requestJSON(t, f.client, "POST", f.url(other, "/panes/"+url.PathEscape("w1:p2")+"/hibernate"), f.csrf, map[string]any{}, 404); got["code"] != "host_not_found" {
		t.Fatalf("other host: %v", got)
	}
	if inputs := f.endpoint.inputs(); len(inputs) != 0 {
		t.Fatalf("typed %v", inputs)
	}
}

// A log too long for one request keeps what was read, and the next request goes on from there.
func TestHibernateReadsALongLogAcrossRequests(t *testing.T) {
	shortenHibernationWaits(t, 2*time.Second)
	f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
	var log []byte
	for index := range 40 {
		log = fmt.Appendf(log, `{"type":"user","timestamp":"2026-11-20T10:%02d:00.000Z","message":{"content":"step %d"}}`+"\n", index, index)
	}
	f.endpoint.log, f.endpoint.logChunk, f.endpoint.logDelay = log, 100, 20*time.Millisecond
	saved := hibernationScanBudget
	hibernationScanBudget = 50 * time.Millisecond
	got := f.hibernate(t, 409)
	hibernationScanBudget = saved
	if got["code"] != "log_scanning" {
		t.Fatalf("reply %v", got)
	}
	f.endpoint.edit(func(e *hibernateTestEndpoint) { e.logOffsets, e.logDelay = nil, 0 })
	f.hibernate(t, 200)
	if offsets := f.endpoint.logOffsets; len(offsets) == 0 || offsets[0] == 0 {
		t.Fatalf("the second request read from %v", offsets)
	}
}

// The page sends the session it shows; a pane that has moved on to another Claude session is left alone.
func TestHibernateChecksTheSessionThePageShows(t *testing.T) {
	shortenHibernationWaits(t, 2*time.Second)
	f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
	target := f.url(f.host.ID, "/panes/"+url.PathEscape("w1:p2")+"/hibernate")
	got := requestJSON(t, f.client, "POST", target, f.csrf, map[string]any{"session_id": "9b1f2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d"}, 409)
	if got["code"] != "session_changed" || got["error"] != "这个终端里已经换成了别的 Claude 会话，请刷新后重新选择" {
		t.Fatalf("reply %v", got)
	}
	if inputs := f.endpoint.inputs(); len(inputs) != 0 {
		t.Fatalf("typed %v", inputs)
	}
	if row, err := f.row(t); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("row %+v, %v", row, err)
	}
	requestJSON(t, f.client, "POST", target, f.csrf, map[string]any{"session_id": hibernateTestSession}, 200)
}

// An exit interrupted between /exit and Enter (the access was revoked, the budget ran out) presses nothing more:
// /exit stays in Claude's input box and the outcome is recorded as failed.
func TestExitClaudeDoesNotPressEnterOnceTheRequestEnds(t *testing.T) {
	endpoint := newHibernateTestEndpoint(claudeScreen(t, "idle-accept-edits"))
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	interrupting := &exitInterrupter{hibernateTestEndpoint: endpoint, cancel: cancel}
	state, code := exitClaude(ctx, interrupting, "w1:p2", 41)
	if state != store.HibernationFailed || code != "exit_interrupted" {
		t.Fatalf("state %q code %q", state, code)
	}
	if !slices.Equal(interrupting.sent, []string{"/exit"}) {
		t.Fatalf("sent %q", interrupting.sent)
	}
}

// exitInterrupter ends the request right after /exit goes in, and records every input it is asked to send.
type exitInterrupter struct {
	*hibernateTestEndpoint
	cancel context.CancelFunc
	sent   []string
}

func (e *exitInterrupter) Call(ctx context.Context, method string, params any) (json.RawMessage, error) {
	if method == "pane.send_input" {
		values, _ := params.(map[string]any)
		text, _ := values["text"].(string)
		if keys, _ := values["keys"].([]string); len(keys) > 0 {
			text += "+" + strings.Join(keys, "+")
		}
		e.sent = append(e.sent, text)
		if text == "/exit" {
			defer e.cancel()
		}
	}
	return e.hibernateTestEndpoint.Call(ctx, method, params)
}

// The access ends between /exit and Enter: nothing more is pressed, and the user is told to clear the /exit
// left in Claude's input box.
func TestHibernateInterruptedBeforeEnterSaysToClearTheExit(t *testing.T) {
	shortenHibernationWaits(t, 2*time.Second)
	f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
	f.endpoint.onExit = func() {
		if err := f.api.access.change(f.owner, "", true, func() error { return nil }); err != nil {
			t.Error(err)
		}
	}
	got := f.hibernate(t, 502)
	if got["code"] != "exit_interrupted" || got["error"] != "已输入 /exit 但没有按回车：请打开终端，删掉输入框里的 /exit 后再试" {
		t.Fatalf("reply %v", got)
	}
	if inputs := strings.Join(f.endpoint.inputs(), ","); inputs != `/exit|[]` {
		t.Fatalf("inputs %s", inputs)
	}
	if row, err := f.row(t); err != nil || row.State != store.HibernationFailed || row.ErrorCode != "exit_interrupted" {
		t.Fatalf("row %+v, %v", row, err)
	}
}

// The workbench snapshot names the Claude session of each pane by its id alone, so the menu can send it with a
// hibernate request; Herdr's evidence and its path stay on the server.
func TestTheSnapshotNamesThePanesClaudeSession(t *testing.T) {
	shortenHibernationWaits(t, 2*time.Second)
	f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
	f.endpoint.snapshot.Panes[0].AgentSession = &herdr.AgentSession{Source: "herdr:claude", Agent: "claude", Kind: "path", Value: "/home/u/.claude/projects/-srv-proj/" + hibernateTestSession + ".jsonl"}
	snapshot := requestJSON(t, f.client, "GET", f.url(f.host.ID, "/snapshot"), f.csrf, nil, 200)["snapshot"].(map[string]any)
	pane := snapshot["panes"].([]any)[0].(map[string]any)
	if pane["claude_session_id"] != hibernateTestSession || pane["agent_session"] != nil {
		t.Fatalf("pane %v", pane)
	}
	requestJSON(t, f.client, "POST", f.url(f.host.ID, "/panes/"+url.PathEscape("w1:p2")+"/hibernate"), f.csrf, map[string]any{"session_id": pane["claude_session_id"]}, 200)
}

// Dismissing waits for the pane lock only briefly: a long hibernation or wake on the pane answers pane_busy.
func TestDismissDoesNotWaitLongForThePane(t *testing.T) {
	f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
	if err := f.db.PutAgentHibernation(context.Background(), store.AgentHibernation{HostID: f.host.ID, PaneID: "w1:p2", SessionID: hibernateTestSession, State: store.HibernationFailed, ErrorCode: hibernationPaneClosed}); err != nil {
		t.Fatal(err)
	}
	holdPaneLock(t, f.api, f.host.ID, "w1:p2", 3*time.Second)
	started := time.Now()
	if got := requestJSON(t, f.client, "DELETE", f.url(f.host.ID, "/panes/"+url.PathEscape("w1:p2")+"/hibernation"), f.csrf, nil, 409); got["code"] != "pane_busy" {
		t.Fatalf("reply %v", got)
	}
	if waited := time.Since(started); waited > 2*time.Second {
		t.Fatalf("waited %v for the pane", waited)
	}
	if _, err := f.row(t); err != nil {
		t.Fatal(err)
	}
}

// holdPaneLock takes the pane lock as a long request would and lets it go after hold.
func holdPaneLock(t *testing.T, api *API, hostID, paneID string, hold time.Duration) {
	t.Helper()
	unlock, err := api.prompts.answers.lock(context.Background(), hostID+"\x00"+paneID)
	if err != nil {
		t.Fatal(err)
	}
	timer := time.AfterFunc(hold, unlock)
	t.Cleanup(func() {
		if timer.Stop() {
			unlock()
		}
	})
}

func TestTheOverviewCarriesTheClaudeSessionID(t *testing.T) {
	for name, test := range map[string]struct {
		evidence *herdr.AgentSession
		want     any
	}{
		"id":           {&herdr.AgentSession{Source: "herdr:claude", Agent: "claude", Kind: "id", Value: hibernateTestSession}, hibernateTestSession},
		"path":         {&herdr.AgentSession{Source: "herdr:claude", Agent: "claude", Kind: "path", Value: "/home/u/.claude/projects/-srv-proj/" + hibernateTestSession + ".jsonl"}, hibernateTestSession},
		"upper case":   {&herdr.AgentSession{Source: "herdr:claude", Agent: "claude", Kind: "id", Value: strings.ToUpper(hibernateTestSession)}, nil},
		"other source": {&herdr.AgentSession{Source: "herdr:codex", Agent: "claude", Kind: "id", Value: hibernateTestSession}, nil},
		"none":         {nil, nil},
	} {
		t.Run(name, func(t *testing.T) {
			f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
			f.endpoint.snapshot.Panes[0].AgentSession = test.evidence
			agents := f.overview(t)["agents"].([]any)
			if len(agents) != 1 || agents[0].(map[string]any)["session_id"] != test.want {
				t.Fatalf("agents %v", agents)
			}
		})
	}
	// A hibernated session keeps its id in the list, so the page can still name it.
	shortenHibernationWaits(t, 2*time.Second)
	f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
	f.hibernate(t, 200)
	f.endpoint.edit(func(e *hibernateTestEndpoint) {
		e.snapshot.Agents, e.snapshot.Panes[0].Agent, e.snapshot.Panes[0].AgentSession = nil, "", nil
	})
	if agents := f.overview(t)["agents"].([]any); len(agents) != 1 || agents[0].(map[string]any)["session_id"] != hibernateTestSession {
		t.Fatalf("hibernated agents %v", agents)
	}
}

func TestHibernateKeepsThePromptOnlyOnceTheShellDrewIt(t *testing.T) {
	shortenHibernationWaits(t, 2*time.Second)
	f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
	// Long enough to look settled; the hint names the session, so it is not the prompt.
	f.endpoint.hintReads = 20
	f.hibernate(t, 200)
	if row, err := f.row(t); err != nil || row.ShellPrompt != promptHash("user@host ~/proj $") {
		t.Fatalf("row %+v, %v", row, err)
	}
}

func TestHibernateCancelsAnExitBlockedByBackgroundWork(t *testing.T) {
	for _, name := range []string{"exit-background", "exit-background-fullscreen"} {
		t.Run(name, func(t *testing.T) {
			shortenHibernationWaits(t, 2*time.Second)
			f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
			f.endpoint.exitTo, f.endpoint.blocked = "blocked", claudeScreen(t, name)
			if got := f.hibernate(t, 409); got["code"] != "exit_blocked" {
				t.Fatalf("reply %v", got)
			}
			// Enter on the confirmation would end the background tasks; only Esc is allowed.
			if got := strings.Join(f.endpoint.inputs(), ","); got != `/exit|[],|["Enter"],keys["esc"]` {
				t.Fatalf("inputs %s", got)
			}
			if row, err := f.row(t); !errors.Is(err, store.ErrNotFound) {
				t.Fatalf("row %+v, %v", row, err)
			}
			if details := f.auditDetails(t); details["result"] != "exit_blocked" || details["error_code"] != "exit_blocked" {
				t.Fatalf("audit %v", details)
			}
		})
	}
}

// Whatever leaves the exit unconfirmed, nothing is pressed again: not in that request, and not on a second one.
func TestHibernateNeverPressesAgainWhenTheExitIsUncertain(t *testing.T) {
	for name, test := range map[string]struct {
		prepare func(*hibernateTestEndpoint)
		inputs  string
		code    string
	}{
		"claude stays":      {func(e *hibernateTestEndpoint) { e.exitTo = "stuck" }, `/exit|[],|["Enter"]`, "exit_timeout"},
		"/exit may be lost": {func(e *hibernateTestEndpoint) { e.loseExit = true }, `/exit|[]`, "exit_unknown"},
		"enter may be lost": {func(e *hibernateTestEndpoint) { e.loseEnter = true }, `/exit|[],|["Enter"]`, "enter_unknown"},
	} {
		t.Run(name, func(t *testing.T) {
			shortenHibernationWaits(t, 100*time.Millisecond)
			f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
			test.prepare(f.endpoint)
			if got := f.hibernate(t, 502); got["code"] != "exit_unconfirmed" {
				t.Fatalf("reply %v", got)
			}
			if got := strings.Join(f.endpoint.inputs(), ","); got != test.inputs {
				t.Fatalf("inputs %s", got)
			}
			// Claude may still leave later, so the row stays until a view of the host settles it.
			row, err := f.row(t)
			if err != nil || row.State != store.HibernationFailed || row.ErrorCode != test.code {
				t.Fatalf("row %+v, %v", row, err)
			}
			if details := f.auditDetails(t); details["result"] != store.HibernationFailed || details["error_code"] != test.code {
				t.Fatalf("audit %v", details)
			}
			if got := f.hibernate(t, 409); got["code"] != "hibernation_unconfirmed" {
				t.Fatalf("second request %v", got)
			}
			if got := strings.Join(f.endpoint.inputs(), ","); got != test.inputs {
				t.Fatalf("the second request typed: %s", got)
			}
		})
	}
}

func TestHibernateDropsTheRowWhenHerdrRefusesTheExit(t *testing.T) {
	f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
	f.endpoint.rejectExit = true
	if got := f.hibernate(t, 502); got["code"] != "exit_send_failed" {
		t.Fatalf("reply %v", got)
	}
	if row, err := f.row(t); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("row %+v, %v", row, err)
	}
}

// Claude left only after the exit wait: the next view of the host records the hibernation once, and the
// divider takes the time of the unconfirmed exit, which is what lies close to the /exit.
func TestAnExitThatFinishesAfterTheWaitIsAuditedWhenReconciled(t *testing.T) {
	shortenHibernationWaits(t, 100*time.Millisecond)
	f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
	f.endpoint.exitTo = "stuck"
	f.hibernate(t, 502)
	f.endpoint.edit(func(e *hibernateTestEndpoint) {
		e.running, e.screen = false, hibernateTestPrompt
		e.snapshot.Panes[0].Agent, e.snapshot.Agents = "", nil
	})
	for range 2 {
		f.overview(t)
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
		details["launcher"] != "xcc" || details["pane_id"] != "w1:p2" {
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

// The pane's root process was not an interactive shell, so it closed when Claude left. Claude did leave, so the
// request succeeds, and the session waits among the closed ones to be resumed in a new tab.
func TestHibernateRecordsAPaneThatClosedWithClaude(t *testing.T) {
	shortenHibernationWaits(t, 2*time.Second)
	f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
	f.endpoint.exitTo = "closed"
	if got := f.hibernate(t, 200); got["state"] != store.HibernationHibernated {
		t.Fatalf("reply %v", got)
	}
	if got := strings.Join(f.endpoint.inputs(), ","); got != `/exit|[],|["Enter"]` {
		t.Fatalf("inputs %s", got)
	}
	row, err := f.row(t)
	if err != nil || row.State != store.HibernationFailed || row.ErrorCode != hibernationPaneClosed || row.ShellPrompt != "" {
		t.Fatalf("row %+v, %v", row, err)
	}
	if details := f.auditDetails(t); details["error_code"] != hibernationPaneClosed {
		t.Fatalf("audit %v", details)
	}
	// Views keep the row while the pane stays gone, and never type anywhere.
	f.overview(t)
	if row, err := f.row(t); err != nil || row.ErrorCode != hibernationPaneClosed {
		t.Fatalf("after a view: row %+v, %v", row, err)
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
	f.hibernate(t, 200)
	f.endpoint.edit(func(e *hibernateTestEndpoint) {
		e.closed, e.running, e.screen = false, false, hibernateTestPrompt
		e.snapshot.Panes = []herdr.Pane{{ID: "w1:p2", WorkspaceID: "w1", TabID: "w1:t1", TerminalID: "term_9", CWD: "/srv/proj"}}
	})
	f.overview(t)
	if row, err := f.row(t); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("row %+v, %v", row, err)
	}
	if details := f.auditDetails(t); details["result"] != "superseded" || details["session_id"] != hibernateTestSession || details["pane_id"] != "w1:p2" {
		t.Fatalf("audit %v", details)
	}
	if got := len(f.endpoint.inputs()); got != 2 {
		t.Fatalf("typed %v", f.endpoint.inputs())
	}
}

// The pane came back on another terminal in the same directory: Herdr restored it, or a new workspace took the
// id. Nothing tells the two apart, so the session moves to the ones whose terminal closed, with an audit naming
// it, and nothing is typed into the shell now at the pane id.
func TestATerminalChangeClosesTheSession(t *testing.T) {
	shortenHibernationWaits(t, 2*time.Second)
	f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
	f.hibernate(t, 200)
	f.endpoint.edit(func(e *hibernateTestEndpoint) {
		e.snapshot.Agents = nil
		e.snapshot.Panes = []herdr.Pane{{ID: "w1:p2", WorkspaceID: "w1", TabID: "w1:t2", TerminalID: "term_9", CWD: "/srv/proj"}}
	})
	overview := f.overview(t)
	row, err := f.row(t)
	if err != nil || row.State != store.HibernationFailed || row.ErrorCode != hibernationPaneClosed || row.TerminalID != "term_9" {
		t.Fatalf("row %+v, %v", row, err)
	}
	if want := map[string]any{"pane_id": "w1:p2", "session_id": hibernateTestSession, "result": "terminal_changed"}; !reflect.DeepEqual(f.auditDetails(t), want) {
		t.Fatalf("audit %v", f.auditDetails(t))
	}
	if closed := overview["closed"].([]any); len(closed) != 1 || closed[0].(map[string]any)["session_id"] != hibernateTestSession {
		t.Fatalf("overview %v", overview)
	}
	// The next view keeps it, and the shell now at the pane id is an ordinary terminal.
	f.overview(t)
	if row, err := f.row(t); err != nil || row.ErrorCode != hibernationPaneClosed || row.TerminalID != "term_9" {
		t.Fatalf("next view: row %+v, %v", row, err)
	}
	if got := len(f.audits(t)); got != 2 {
		t.Fatalf("audits after the next view: %d", got)
	}
	if got := len(f.endpoint.inputs()); got != 2 {
		t.Fatalf("typed %v", f.endpoint.inputs())
	}
}

// Rows a restart of the workbench left in the middle of a hibernation or a wake, and exits confirmed only after
// the request gave up, are settled by the next view: nothing else would ever touch them now that there is no loop.
func TestAViewSettlesRowsLeftByARestart(t *testing.T) {
	for name, test := range map[string]struct {
		row     func(*store.AgentHibernation)
		running bool // Claude is still in the pane
		state   string
		code    string
	}{
		"hibernating, claude gone":      {row: func(r *store.AgentHibernation) { r.State = store.HibernationHibernating }, state: store.HibernationHibernated},
		"hibernating, claude stays":     {row: func(r *store.AgentHibernation) { r.State, r.StateChangeSeq = store.HibernationHibernating, 6 }, running: true},
		"exit unconfirmed, claude gone": {row: func(r *store.AgentHibernation) { r.State, r.ErrorCode = store.HibernationFailed, "exit_timeout" }, state: store.HibernationHibernated},
		"waking long ago":               {row: func(r *store.AgentHibernation) { r.State = store.HibernationWaking }, state: store.HibernationWakeFailed, code: "wake_timeout"},
	} {
		t.Run(name, func(t *testing.T) {
			f := newHibernateFixture(t, hibernateTestPrompt)
			row := store.AgentHibernation{HostID: f.host.ID, PaneID: "w1:p2", TerminalID: "term_2", SessionID: hibernateTestSession, CWD: "/srv/proj", Launcher: "xcc", StateChangeSeq: 7}
			test.row(&row)
			if err := f.db.PutAgentHibernation(context.Background(), row); err != nil {
				t.Fatal(err)
			}
			f.backdate(t, hibernationStale+time.Minute)
			f.endpoint.edit(func(e *hibernateTestEndpoint) {
				e.running = test.running
				if !test.running {
					e.snapshot.Panes[0].Agent, e.snapshot.Agents = "", nil
				}
			})
			f.overview(t)
			got, err := f.row(t)
			if test.state == "" {
				if !errors.Is(err, store.ErrNotFound) {
					t.Fatalf("row %+v, %v", got, err)
				}
			} else if err != nil || got.State != test.state || got.ErrorCode != test.code {
				t.Fatalf("row %+v, %v", got, err)
			}
			if inputs := f.endpoint.inputs(); len(inputs) != 0 {
				t.Fatalf("typed %v", inputs)
			}
		})
	}
}

// A hibernation or wake under way holds the pane lock until it is done; views leave its row to it and do not
// wait for the lock.
func TestAViewLeavesAHibernationUnderWayToItsRequest(t *testing.T) {
	for _, state := range []string{store.HibernationHibernating, store.HibernationWaking} {
		t.Run(state, func(t *testing.T) {
			f := newHibernateFixture(t, hibernateTestPrompt)
			f.endpoint.running, f.endpoint.snapshot.Agents, f.endpoint.snapshot.Panes[0].Agent = false, nil, ""
			if err := f.db.PutAgentHibernation(context.Background(), store.AgentHibernation{HostID: f.host.ID, PaneID: "w1:p2", TerminalID: "term_2", SessionID: hibernateTestSession, Launcher: "xcc", State: state}); err != nil {
				t.Fatal(err)
			}
			unlock, err := f.api.prompts.answers.lock(context.Background(), f.host.ID+"\x00w1:p2")
			if err != nil {
				t.Fatal(err)
			}
			defer unlock()
			started := time.Now()
			f.overview(t)
			if waited := time.Since(started); waited > 500*time.Millisecond {
				t.Fatalf("the view waited %v for the pane lock", waited)
			}
			if row, err := f.row(t); err != nil || row.State != state {
				t.Fatalf("row %+v, %v", row, err)
			}
		})
	}
}

// A record whose pane is gone goes at the next view, so a later pane with the same id starts clean.
func TestAViewDropsTheRowOfAPaneThatIsGone(t *testing.T) {
	f := newHibernateFixture(t, hibernateTestPrompt)
	if err := f.db.PutAgentHibernation(context.Background(), store.AgentHibernation{HostID: f.host.ID, PaneID: "w1:p7", TerminalID: "term_7", SessionID: hibernateTestSession, State: store.HibernationHibernated}); err != nil {
		t.Fatal(err)
	}
	f.overview(t)
	if row, err := f.db.AgentHibernation(context.Background(), f.host.ID, "w1:p7"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("row %+v, %v", row, err)
	}
}

func TestAPaneClosedWithClaudeIsListedUntilDismissed(t *testing.T) {
	shortenHibernationWaits(t, 2*time.Second)
	f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
	f.endpoint.exitTo = "closed"
	f.endpoint.snapshot.Panes[0].Label = "Login fix"
	f.hibernate(t, 200)
	overview := f.overview(t)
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
	if details := f.auditDetails(t); details["result"] != "dismissed" {
		t.Fatalf("audit %v", details)
	}
	requestJSON(t, f.client, "DELETE", dismiss, f.csrf, nil, 200)
	if closed := f.overview(t)["closed"].([]any); len(closed) != 0 {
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
	f.hibernate(t, 200)
	if got := requestJSON(t, f.client, "DELETE", f.url(f.host.ID, "/panes/"+url.PathEscape("w1:p2")+"/hibernation"), f.csrf, nil, 409); got["code"] != "hibernation_active" {
		t.Fatalf("reply %v", got)
	}
	if row, err := f.row(t); err != nil || row.State != store.HibernationHibernated {
		t.Fatalf("row %+v, %v", row, err)
	}
}

// Hibernation has no settings or keep-awake routes: those paths answer as any unknown path.
func TestTheHibernationSettingsRoutesAreGone(t *testing.T) {
	f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
	for _, call := range []struct{ method, suffix string }{
		{"GET", "/hibernation"},
		{"PUT", "/hibernation"},
		{"PUT", "/panes/" + url.PathEscape("w1:p2") + "/keep-awake"},
	} {
		request, err := http.NewRequest(call.method, f.url(f.host.ID, call.suffix), strings.NewReader(`{"enabled":true,"idle_minutes":60,"on":true}`))
		if err != nil {
			t.Fatal(err)
		}
		request.Header.Set("Content-Type", "application/json")
		request.Header.Set("Origin", "http://example.test")
		request.Header.Set("X-CSRF-Token", f.csrf)
		response, err := f.client.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		response.Body.Close()
		if response.StatusCode != http.StatusNotFound && response.StatusCode != http.StatusMethodNotAllowed {
			t.Fatalf("%s %s: status %d", call.method, call.suffix, response.StatusCode)
		}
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
			if !f.api.reconcileHibernation(ctx, f.owner, f.endpoint, snapshot, row) {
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
			if !f.api.reconcileHibernation(ctx, f.owner, f.endpoint, snapshot, row) {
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
	if err := f.db.PutAgentHibernation(ctx, store.AgentHibernation{HostID: "prompt-host", PaneID: "w1:p1", SessionID: hibernateTestSession, State: store.HibernationFailed, ErrorCode: "exit_timeout"}); err != nil {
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
		!strings.Contains(string(entries[0].Details), `"reconciled_from":"exit_timeout"`) || strings.Contains(string(entries[0].Details), "claude_pid") {
		t.Fatalf("audits %+v, %v", entries, err)
	}
}

// Terminal input waits only while Claude is leaving or coming back; a hibernated pane is an ordinary shell,
// where Esc, Ctrl+C and pastes must work. What counts is the request under way, not the row: a row a restart
// left behind holds nothing back.
func TestWorkbenchInputIsRefusedOnlyWhileAHibernationOrWakeIsUnderWay(t *testing.T) {
	a, db, srv, client, admin := authFixture(t)
	endpoint := &screenTestEndpoint{}
	a.hosts.Close()
	a.hosts = screenTestPool{endpoint}
	owner := admin["user"].(map[string]any)["id"].(string)
	if err := db.CreateHost(t.Context(), store.Host{ID: "hst_fixture", OwnerID: owner, Name: "Screen", Transport: "ssh", Port: 22}); err != nil {
		t.Fatal(err)
	}
	if err := db.PutAgentHibernation(t.Context(), store.AgentHibernation{HostID: "hst_fixture", PaneID: "p_fixture", TerminalID: "term_fixture", SessionID: hibernateTestSession, State: store.HibernationHibernating}); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	t.Cleanup(cancel)
	ws := fixtureSocketHello(t, ctx, srv, client, `{"t":"hello","protocol":1,"browser_instance_id":"hibernate-browser-instance"}`)
	defer ws.Close(websocket.StatusNormalClosure, "")
	browser := &screenBrowser{t: t, ctx: ctx, ws: ws}
	sent := int32(0)
	for _, test := range []struct {
		name    string
		active  bool
		refused bool
	}{
		{"under way", true, true},
		{"row only", false, false},
	} {
		end := a.transitions.begin("hst_fixture", "other_pane")
		if test.active {
			end()
			end = a.transitions.begin("hst_fixture", "p_fixture")
		}
		for _, method := range []string{"pane.send_input", "pane.send_keys"} {
			id := test.name + "/" + method
			browser.send(map[string]any{"t": "call", "id": id, "method": method, "params": map[string]any{"pane_id": "p_fixture", "text": "ls", "keys": []string{"esc"}}})
			if test.refused {
				if reply := browser.next("error", "res"); reply["t"] != "error" || reply["code"] != "pane_hibernated" || reply["message"] != hibernationTransitionMessage || reply["id"] != id {
					t.Fatalf("%s reply %v", id, reply)
				}
				continue
			}
			if method == "pane.send_input" {
				sent++
			}
			// The fixture Herdr only knows send_input; what counts is that send_keys was not stopped here.
			if reply := browser.next("error", "res"); reply["id"] != id || reply["code"] == "pane_hibernated" {
				t.Fatalf("%s reply %v", id, reply)
			}
		}
		end()
		if got := endpoint.inputs.Load(); got != sent {
			t.Fatalf("%s: inputs %d, want %d", test.name, got, sent)
		}
	}
}

// Keys typed into a Web Shell terminal stop at the workbench with an error while the pane hibernates or wakes,
// without closing the terminal; afterwards they reach the pane again.
func TestTerminalKeysWaitWhileAHibernationIsUnderWay(t *testing.T) {
	dir := testpaths.ShortTempDir(t)
	t.Setenv("XDG_CONFIG_HOME", dir)
	if err := os.MkdirAll(filepath.Join(dir, "herdr"), 0700); err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("unix", filepath.Join(dir, "herdr", "herdr.sock"))
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	typed := make(chan string, 8)
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go func() {
				defer conn.Close()
				var request struct {
					Method string
					Params struct{ Text string }
				}
				if json.NewDecoder(conn).Decode(&request) != nil {
					return
				}
				if request.Method == "pane.send_text" {
					typed <- request.Params.Text
					_ = json.NewEncoder(conn).Encode(map[string]any{"result": map[string]any{}})
					return
				}
				_ = json.NewEncoder(conn).Encode(map[string]any{"result": map[string]any{"snapshot": map[string]any{"version": "0.9.1", "protocol": 22}}})
			}()
		}
	}()
	a, db, srv, client, admin := authFixture(t)
	observer := filepath.Join(dir, "observer")
	if err := os.WriteFile(observer, []byte("#!/bin/sh\nexec cat\n"), 0700); err != nil {
		t.Fatal(err)
	}
	a.hosts.(*hostruntime.Factory).Config.HerdrBinary = observer
	owner := admin["user"].(map[string]any)["id"].(string)
	if err := db.CreateHost(t.Context(), store.Host{ID: "hst_fixture", OwnerID: owner, Name: "Input fixture", Transport: "local", Port: 22}); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	ws := fixtureSocket(t, ctx, srv, client)
	browser := &screenBrowser{t: t, ctx: ctx, ws: ws}
	browser.send(map[string]any{"t": "terminal.open", "id": "input", "pane_id": "p_fixture", "mode": "observe", "cols": 80, "rows": 24})
	opened := browser.next("terminal.opened")
	streamID := uint32(opened["stream_id"].(float64))
	input := func(data string) {
		t.Helper()
		if err := ws.Write(ctx, websocket.MessageBinary, terminalwire.Encode(terminalwire.Frame{Opcode: terminalwire.OpcodeInput, StreamID: streamID, Payload: []byte(data)})); err != nil {
			t.Fatal(err)
		}
	}
	end := a.transitions.begin("hst_fixture", "p_fixture")
	input("ls")
	if reply := browser.next("error", "terminal.closed"); reply["t"] != "error" || reply["code"] != "pane_hibernated" || reply["stream_id"] != float64(streamID) || reply["pane_id"] != "p_fixture" ||
		reply["stream_epoch"] == nil || reply["stream_epoch"] != opened["stream_epoch"] {
		t.Fatalf("reply %v", reply)
	}
	browser.send(map[string]any{"t": "ping"})
	browser.next("pong")
	select {
	case text := <-typed:
		t.Fatalf("%q reached the pane while it hibernated", text)
	default:
	}
	end()
	input("ls")
	select {
	case text := <-typed:
		if text != "ls" {
			t.Fatalf("typed %q", text)
		}
	case <-ctx.Done():
		t.Fatal("input stayed stopped after the hibernation ended")
	}
}

// An image pasted while the pane hibernates or wakes is not even uploaded.
func TestPasteWaitsWhileAHibernationIsUnderWay(t *testing.T) {
	f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
	target := f.url(f.host.ID, "/panes/"+url.PathEscape("w1:p2")+"/paste-image")
	end := f.api.transitions.begin(f.host.ID, "w1:p2")
	if got := postMultipart(t, f.client, target, f.csrf, "file", "shot.png", []byte("\x89PNG\r\n\x1a\nfake"), http.StatusConflict); got["code"] != "pane_hibernated" {
		t.Fatalf("reply %v", got)
	}
	end()
	// The fixture refuses to stage, which shows the request got that far.
	if got := postMultipart(t, f.client, target, f.csrf, "file", "shot.png", []byte("\x89PNG\r\n\x1a\nfake"), http.StatusInternalServerError); got["code"] != "stage_image_failed" {
		t.Fatalf("reply %v", got)
	}
	if inputs := f.endpoint.inputs(); len(inputs) != 0 {
		t.Fatalf("typed %v", inputs)
	}
}

// From the hibernating row to the recorded result, the pane counts as under way: that covers the seconds the shell
// takes to draw its prompt, whose last line is what a resume later checks.
func TestHibernationHoldsInputBackUntilThePromptIsRecorded(t *testing.T) {
	shortenHibernationWaits(t, 2*time.Second)
	f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
	var held []bool
	f.endpoint.onRead = func(e *hibernateTestEndpoint) {
		if !e.running {
			held = append(held, f.api.transitions.active(f.host.ID, "w1:p2"))
		}
	}
	f.hibernate(t, 200)
	if len(held) == 0 || slices.Contains(held, false) {
		t.Fatalf("held back during the prompt reads: %v", held)
	}
	if f.api.transitions.active(f.host.ID, "w1:p2") {
		t.Fatal("input stayed held back after the request")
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
	if want := map[string]any{"panes": map[string]any{"p_fixture": store.HibernationHibernated}, "modes": map[string]any{"p_fixture": "acceptEdits"}}; !reflect.DeepEqual(hibernation, want) {
		t.Fatalf("hibernation %v", hibernation)
	}
	if len(closed) != 1 || closed[0].(map[string]any)["pane_id"] != "p_closed" || closed[0].(map[string]any)["title"] != "Old task" || closed[0].(map[string]any)["workspace_id"] != "w1" {
		t.Fatalf("closed %v", closed)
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
	f.hibernate(t, 200)
	f.endpoint.mu.Lock()
	pane := &f.endpoint.snapshot.Panes[0]
	f.endpoint.snapshot.Agents, pane.Agent, pane.AgentStatus, pane.AgentSession, pane.TerminalTitleStripped = nil, "", "", nil, "zsh"
	f.endpoint.mu.Unlock()

	overview := f.overview(t)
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
	f.hibernate(t, 200)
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
	agents := f.overview(t)["agents"].([]any)
	if len(agents) != 1 || agents[0].(map[string]any)["hibernation"] != nil {
		t.Fatalf("agents %v", agents)
	}
	if row, err := f.row(t); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("row %+v, %v", row, err)
	}
}

// A row whose pane did not match is checked again only after a while: each view would otherwise read the process.
func TestAPaneThatDidNotMatchIsRecheckedOnlyAfterAWhile(t *testing.T) {
	f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
	f.endpoint.running = false // Herdr 还报着 Claude，进程已经是 shell。
	putResumedHibernation(t, f.db, f.host.ID)
	overview := func() {
		agents := f.overview(t)["agents"].([]any)
		if len(agents) != 1 || agents[0].(map[string]any)["hibernation"] != store.HibernationHibernated {
			t.Fatalf("agents %v", agents)
		}
	}
	overview()
	overview()
	if calls := f.endpoint.callsOf("pane.process_info"); len(calls) != 1 {
		t.Fatalf("process reads %d", len(calls))
	}
	f.api.resumeChecks.panes[hibernationKey(f.host.ID, "w1:p2")] = time.Now().Add(-hibernationRecheck)
	overview()
	if calls := f.endpoint.callsOf("pane.process_info"); len(calls) != 2 {
		t.Fatalf("process reads after the interval %d", len(calls))
	}
	if _, err := f.row(t); err != nil {
		t.Fatal(err)
	}
}

// A hibernated session that sits on its terminal with Herdr no longer reporting Claude is settled: views neither
// wait for its pane lock nor read its process, even while a prompt to it holds the lock.
func TestASettledHibernationCostsTheViewsNothing(t *testing.T) {
	f := newHibernateFixture(t, hibernateTestPrompt)
	f.endpoint.running, f.endpoint.snapshot.Agents, f.endpoint.snapshot.Panes[0].Agent = false, nil, ""
	putResumedHibernation(t, f.db, f.host.ID)
	unlock, err := f.api.prompts.answers.lock(context.Background(), f.host.ID+"\x00w1:p2")
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()
	started := time.Now()
	for range 3 {
		f.overview(t)
	}
	if waited := time.Since(started); waited > 500*time.Millisecond {
		t.Fatalf("the views waited %v for the pane lock", waited)
	}
	if calls := f.endpoint.callsOf("pane.process_info"); len(calls) != 0 {
		t.Fatalf("process reads %d", len(calls))
	}
	if row, err := f.row(t); err != nil || row.State != store.HibernationHibernated {
		t.Fatalf("row %+v, %v", row, err)
	}
}
