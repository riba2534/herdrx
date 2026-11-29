package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/riba2534/herdrx/internal/herdr"
	"github.com/riba2534/herdrx/internal/store"
)

const wakeTestLine = "xcc --allow-dangerously-skip-permissions --permission-mode acceptEdits --resume " + hibernateTestSession

type wakeTestPane struct {
	screen    string
	running   bool
	argv      []string // the running Claude's command line
	quitIn    int      // process reads before a crashing Claude returns to the prompt
	drawAfter int      // process reads before an inline Claude draws ready
	rcLeft    int      // process reads before Claude starts after the shell's rc
}

// wakeTestEndpoint plays the hibernated pane w1:p2, its zsh (pid 41) back at
// the prompt. A line typed with Enter at a prompt runs: a resume does what
// resumeTo says — "claude" draws ready, "quit" prints an error and draws the
// prompt again, "slow" starts Claude without ever drawing its input box,
// "crash" starts it and has it quit a few reads later, "inline" starts it and
// leaves the typed line on screen until it draws ready a few reads later,
// "rc" first has a command from the shell's rc hold the foreground and exit,
// and only then starts Claude, which draws ready, "late" starts nothing until
// the test does. An empty line only draws the prompt again.
// The started Claude's argv is the typed line with the launcher expanded.
// tab.create opens w1:p5 at its prompt in the requested directory.
type wakeTestEndpoint struct {
	mu          sync.Mutex
	snapshot    herdr.Snapshot
	panes       map[string]*wakeTestPane
	resumeTo    string
	ready       string
	rejectInput bool
	loseInput   bool
	onCall      func(method string) // runs on every call with the mutex held
	calls       []promptCall
}

func newWakeTestEndpoint(ready string) *wakeTestEndpoint {
	return &wakeTestEndpoint{
		snapshot: herdr.Snapshot{
			FocusedTabID: "w1:t1",
			Workspaces:   []herdr.Workspace{{ID: "w1"}},
			Panes:        []herdr.Pane{{ID: "w1:p2", WorkspaceID: "w1", TabID: "w1:t2", TerminalID: "term_2", CWD: "/srv/proj", ForegroundCWD: "/srv/proj"}},
		},
		panes:    map[string]*wakeTestPane{"w1:p2": {screen: "● Done.\n" + hibernateTestPrompt}},
		resumeTo: "claude",
		ready:    ready,
	}
}

func (e *wakeTestEndpoint) Snapshot(context.Context) (herdr.Snapshot, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.snapshot, nil
}

func (e *wakeTestEndpoint) Call(ctx context.Context, method string, params any) (json.RawMessage, error) {
	if method == "pane.send_input" && ctx.Err() != nil {
		return nil, ctx.Err()
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	values, _ := params.(map[string]any)
	e.calls = append(e.calls, promptCall{method, values})
	if e.onCall != nil {
		e.onCall(method)
	}
	paneID, _ := values["pane_id"].(string)
	pane := e.panes[paneID]
	switch method {
	case "pane.read":
		if pane == nil {
			return nil, &herdr.APIError{Code: "pane_not_found", Message: "pane not found"}
		}
		return json.Marshal(map[string]any{"type": "pane_read", "read": map[string]any{"text": pane.screen}})
	case "pane.process_info":
		if pane.quitIn > 0 {
			if pane.quitIn--; pane.quitIn == 0 {
				pane.running, pane.screen = false, "Error: session file is corrupt\n"+hibernateTestPrompt
			}
		}
		if pane.drawAfter > 0 {
			if pane.drawAfter--; pane.drawAfter == 0 {
				pane.screen = e.ready
			}
		}
		if pane.rcLeft > 0 {
			if pane.rcLeft--; pane.rcLeft == 0 {
				pane.running, pane.screen = true, e.ready
			}
		}
		group, leader := 41, map[string]any{"pid": 41, "name": "zsh", "argv": []string{"-zsh"}}
		if pane.rcLeft > 2 {
			group, leader = 60, map[string]any{"pid": 60, "name": "bash", "argv": []string{"bash", "-c", "true"}}
		} else if pane.running {
			group, leader = 52, map[string]any{"pid": 52, "name": "claude", "argv": pane.argv}
		}
		return json.Marshal(map[string]any{"type": "pane_process_info", "process_info": map[string]any{"pane_id": paneID, "shell_pid": 41, "foreground_process_group_id": group, "foreground_processes": []any{leader}}})
	case "pane.send_input":
		if e.rejectInput {
			return nil, &herdr.APIError{Code: "pane_not_found", Message: "pane not found"}
		}
		if e.loseInput {
			return nil, errors.New("connection lost")
		}
		text, _ := values["text"].(string)
		if keys, _ := values["keys"].([]string); slices.Contains(keys, "Enter") && !pane.running && text == "" {
			pane.screen += "\n" + hibernateTestPrompt
		}
		if keys, _ := values["keys"].([]string); slices.Contains(keys, "Enter") && !pane.running && strings.Contains(text, " --resume ") {
			pane.argv = append([]string{"claude"}, strings.Fields(text)[1:]...)
			switch e.resumeTo {
			case "claude":
				pane.running, pane.screen = true, e.ready
			case "quit":
				pane.screen += text + "\nNo conversation found with session ID: " + hibernateTestSession + "\n" + hibernateTestPrompt
			case "slow":
				pane.running, pane.screen = true, ""
			case "crash":
				pane.running, pane.screen, pane.quitIn = true, "", 3
			case "inline":
				pane.running, pane.screen, pane.drawAfter = true, pane.screen+text+"\n", 3
			case "rc":
				pane.screen, pane.rcLeft = pane.screen+text+"\n", 5
			}
		}
		return json.RawMessage(`{}`), nil
	case "tab.create":
		cwd, _ := values["cwd"].(string)
		workspaceID, _ := values["workspace_id"].(string)
		created := herdr.Pane{ID: "w1:p5", WorkspaceID: workspaceID, TabID: "w1:t5", TerminalID: "term_5", CWD: cwd, ForegroundCWD: cwd}
		e.snapshot.Panes = append(slices.Clone(e.snapshot.Panes), created)
		e.panes[created.ID] = &wakeTestPane{screen: hibernateTestPrompt}
		return json.Marshal(map[string]any{"tab": herdr.Tab{ID: created.TabID, WorkspaceID: workspaceID}, "root_pane": created})
	case "pane.rename":
		return json.RawMessage(`{}`), nil
	}
	return nil, errors.New("unexpected method " + method)
}

// typed lists the lines sent to a terminal, as "pane|text|keys".
func (e *wakeTestEndpoint) typed() []string {
	e.mu.Lock()
	defer e.mu.Unlock()
	var out []string
	for _, call := range e.calls {
		if call.method == "pane.send_input" || call.method == "pane.send_keys" {
			keys, _ := json.Marshal(call.params["keys"])
			out = append(out, fmt.Sprintf("%v|%v|%s", call.params["pane_id"], call.params["text"], keys))
		}
	}
	return out
}

func (e *wakeTestEndpoint) called(method string) []map[string]any {
	e.mu.Lock()
	defer e.mu.Unlock()
	var out []map[string]any
	for _, call := range e.calls {
		if call.method == method {
			out = append(out, call.params)
		}
	}
	return out
}

func (*wakeTestEndpoint) OpenTerminal(context.Context, herdr.TerminalOpen) (herdr.TerminalProcess, error) {
	return nil, errors.New("waking must not open a terminal stream")
}
func (*wakeTestEndpoint) StageImage(context.Context, string, io.Reader) (string, error) {
	return "", errors.New("unexpected")
}
func (*wakeTestEndpoint) Close() error { return nil }

type wakeFixture struct {
	*sessionFixture
	endpoint *wakeTestEndpoint
}

// newWakeFixture is the session fixture's host with w1:p2 hibernated from an
// xcc session in accept-edits mode.
func newWakeFixture(t *testing.T) *wakeFixture {
	t.Helper()
	savedWait, savedPoll, savedForeground := hibernationWakeWait, hibernationExitPoll, sessionForegroundWait
	hibernationWakeWait, hibernationExitPoll, sessionForegroundWait = 300*time.Millisecond, 10*time.Millisecond, 300*time.Millisecond
	t.Cleanup(func() {
		hibernationWakeWait, hibernationExitPoll, sessionForegroundWait = savedWait, savedPoll, savedForeground
	})
	base := newSessionFixture(t)
	endpoint := newWakeTestEndpoint(claudeScreen(t, "idle-accept-edits"))
	base.pool.endpoint = endpoint
	f := &wakeFixture{sessionFixture: base, endpoint: endpoint}
	f.put(t, func(*store.AgentHibernation) {})
	return f
}

// put saves w1:p2's row after edit changes it.
func (f *wakeFixture) put(t *testing.T, edit func(*store.AgentHibernation)) {
	t.Helper()
	row := store.AgentHibernation{HostID: "session-host", PaneID: "w1:p2", TerminalID: "term_2", WorkspaceID: "w1", TabID: "w1:t2", SessionID: hibernateTestSession, CWD: "/srv/proj",
		Launcher: "xcc", AllowBypass: true, PermissionMode: "acceptEdits", ShellPrompt: promptHash("user@host ~/proj $"), Name: "claude", Title: "Fix login",
		AgentStatus: "idle", StateChangeSeq: 7, State: store.HibernationHibernated}
	edit(&row)
	if err := f.db.PutAgentHibernation(context.Background(), row); err != nil {
		t.Fatal(err)
	}
}

func (f *wakeFixture) wake(t *testing.T, body map[string]any, want int) map[string]any {
	t.Helper()
	return requestJSON(t, f.client, "POST", f.url("session-host", "/panes/"+url.PathEscape("w1:p2")+"/wake"), f.csrf, body, want)
}

func (f *wakeFixture) row(t *testing.T) (store.AgentHibernation, error) {
	t.Helper()
	return f.db.AgentHibernation(context.Background(), "session-host", "w1:p2")
}

func (f *wakeFixture) audits(t *testing.T) []map[string]any {
	t.Helper()
	entries, err := f.db.ListAudit(context.Background(), store.AuditFilter{Page: store.Page{Limit: 20}, Action: "agent.wake"})
	if err != nil {
		t.Fatal(err)
	}
	var out []map[string]any
	for _, entry := range entries {
		var details map[string]any
		if err := json.Unmarshal(entry.Details, &details); err != nil {
			t.Fatal(err)
		}
		out = append(out, details)
	}
	return out
}

func TestWakeResumesInPlaceWithTheLauncherAndModeItHad(t *testing.T) {
	for name, test := range map[string]struct {
		launcher    string
		allowBypass bool
		mode, line  string
	}{
		"started here":       {"xcc", true, "acceptEdits", wakeTestLine},
		"bypass not allowed": {"xcc", false, "manual", "xcc --permission-mode manual --resume " + hibernateTestSession},
		"bypassed":           {"xcc", true, "bypassPermissions", "xcc --allow-dangerously-skip-permissions --permission-mode bypassPermissions --resume " + hibernateTestSession},
	} {
		t.Run(name, func(t *testing.T) {
			f := newWakeFixture(t)
			f.put(t, func(row *store.AgentHibernation) {
				row.Launcher, row.AllowBypass, row.PermissionMode = test.launcher, test.allowBypass, test.mode
			})
			got := f.wake(t, map[string]any{}, 200)
			if got["state"] != "awake" || got["pane_id"] != "w1:p2" || got["tab_id"] != "w1:t2" {
				t.Fatalf("reply %v", got)
			}
			if typed := f.endpoint.typed(); !slices.Equal(typed, []string{"w1:p2|" + test.line + `|["Enter"]`}) {
				t.Fatalf("typed %q", typed)
			}
			if _, err := f.row(t); !errors.Is(err, store.ErrNotFound) {
				t.Fatalf("row stayed: %v", err)
			}
			launch, err := f.db.AgentLaunch(context.Background(), "session-host", hibernateTestSession)
			if err != nil || launch.PaneID != "w1:p2" || launch.TerminalID != "term_2" || launch.Launcher != strings.Fields(test.line)[0] || launch.Bypass || launch.AllowBypass != test.allowBypass {
				t.Fatalf("launch %+v, %v", launch, err)
			}
			audits := f.audits(t)
			if len(audits) != 1 || audits[0]["result"] != "awake" || audits[0]["pane_id"] != "w1:p2" || audits[0]["new_tab"] != false {
				t.Fatalf("audits %v", audits)
			}
		})
	}
}

func TestWakeAuditsAModeOtherThanTheOneItHad(t *testing.T) {
	f := newWakeFixture(t)
	f.endpoint.ready = claudeScreen(t, "idle-dontask-fullscreen")
	f.wake(t, map[string]any{}, 200)
	if audits := f.audits(t); len(audits) != 1 || audits[0]["permission_mode"] != "acceptEdits" || audits[0]["permission_mode_seen"] != "dontAsk" {
		t.Fatalf("audits %v", audits)
	}
}

func TestWakeTypesNothingIntoAShellThatMayNotTakeTheLine(t *testing.T) {
	for name, test := range map[string]struct {
		reason string
		setup  func(*wakeFixture, *testing.T)
	}{
		"typed after the prompt": {"prompt_changed", func(f *wakeFixture, _ *testing.T) { f.endpoint.panes["w1:p2"].screen += "git sta" }},
		"prompt never seen": {"prompt_unknown", func(f *wakeFixture, t *testing.T) {
			f.put(t, func(row *store.AgentHibernation) { row.ShellPrompt = "" })
		}},
		"another program": {"shell_busy", func(f *wakeFixture, _ *testing.T) { f.endpoint.panes["w1:p2"].running = true }},
		"moved away": {"cwd_changed", func(f *wakeFixture, _ *testing.T) {
			f.endpoint.snapshot.Panes[0].CWD, f.endpoint.snapshot.Panes[0].ForegroundCWD = "/srv", "/srv"
		}},
		"another terminal": {"terminal_changed", func(f *wakeFixture, _ *testing.T) { f.endpoint.snapshot.Panes[0].TerminalID = "term_9" }},
		// Typed but not run: Enter would run that line, not the one the wake would type.
		"resume line typed by hand": {"prompt_changed", func(f *wakeFixture, _ *testing.T) { f.endpoint.panes["w1:p2"].screen += wakeTestLine }},
	} {
		t.Run(name, func(t *testing.T) {
			f := newWakeFixture(t)
			test.setup(f, t)
			got := f.wake(t, map[string]any{}, 409)
			if details, _ := got["details"].(map[string]any); got["code"] != "wake_needs_new_tab" || details["reason"] != test.reason {
				t.Fatalf("reply %v", got)
			}
			if typed := f.endpoint.typed(); len(typed) != 0 {
				t.Fatalf("typed %q", typed)
			}
			// A new tab opens only when the request asks for one.
			if created := f.endpoint.called("tab.create"); len(created) != 0 {
				t.Fatalf("tab.create %v", created)
			}
			if row, err := f.row(t); err != nil || row.State != store.HibernationHibernated {
				t.Fatalf("row %+v, %v", row, err)
			}
		})
	}
}

func TestWakeInANewTabLeavesTheOldShellAlone(t *testing.T) {
	f := newWakeFixture(t)
	f.endpoint.panes["w1:p2"].screen += "git sta"
	got := f.wake(t, map[string]any{"new_tab": true}, 200)
	if got["state"] != "awake" || got["pane_id"] != "w1:p5" || got["tab_id"] != "w1:t5" || got["workspace_id"] != "w1" {
		t.Fatalf("reply %v", got)
	}
	if created := f.endpoint.called("tab.create"); len(created) != 1 || created[0]["workspace_id"] != "w1" || created[0]["cwd"] != "/srv/proj" || created[0]["focus"] != false {
		t.Fatalf("tab.create %v", created)
	}
	if typed := f.endpoint.typed(); !slices.Equal(typed, []string{"w1:p5|" + wakeTestLine + `|["Enter"]`}) {
		t.Fatalf("typed %q", typed)
	}
	if _, err := f.row(t); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("row stayed: %v", err)
	}
	if launch, err := f.db.AgentLaunch(context.Background(), "session-host", hibernateTestSession); err != nil || launch.PaneID != "w1:p5" || launch.TerminalID != "term_5" || launch.Launcher != "xcc" {
		t.Fatalf("launch %+v, %v", launch, err)
	}
	if audits := f.audits(t); len(audits) != 1 || audits[0]["new_tab"] != true || audits[0]["target_pane_id"] != "w1:p5" || audits[0]["result"] != "awake" {
		t.Fatalf("audits %v", audits)
	}
}

// The new tab carries the name the session has on the web page.
func TestWakeInANewTabNamesTheTabAfterTheSession(t *testing.T) {
	for name, test := range map[string]struct {
		paneLabel, agentName, title string
		label                       any
	}{
		"name given in herdrx": {"修登录", "review", "Fix login", "修登录"},
		"topic":                {"", "", "Fix login", "Fix login"},
		"agent name":           {"", "review", "Fix login", "review"},
		"no topic yet":         {"", "", "Claude Code", nil},
		"nothing to name":      {"", "", "", nil},
		"too long":             {"", "", strings.Repeat("长", sessionLabelMaxRune+1), nil},
	} {
		t.Run(name, func(t *testing.T) {
			f := newWakeFixture(t)
			f.endpoint.snapshot.Panes[0].Label = test.paneLabel
			f.put(t, func(row *store.AgentHibernation) { row.Name, row.Title = test.agentName, test.title })
			f.wake(t, map[string]any{"new_tab": true}, 200)
			if created := f.endpoint.called("tab.create"); len(created) != 1 || created[0]["label"] != test.label {
				t.Fatalf("tab.create %v", created)
			}
		})
	}
}

// A name given in herdrx is read from the old pane while it is there, and from the hibernation record once it has closed.
func TestWakeInANewTabKeepsTheNameGivenInHerdrx(t *testing.T) {
	f := newWakeFixture(t)
	f.endpoint.snapshot.Panes[0].Label = "修登录"
	f.put(t, func(row *store.AgentHibernation) { row.PaneLabel = "旧名字" })
	f.wake(t, map[string]any{"new_tab": true}, 200)
	if renamed := f.endpoint.called("pane.rename"); len(renamed) != 1 || renamed[0]["pane_id"] != "w1:p5" || renamed[0]["label"] != "修登录" {
		t.Fatalf("pane.rename %v", renamed)
	}

	closed := newWakeFixture(t)
	closed.endpoint.snapshot.Panes = nil
	delete(closed.endpoint.panes, "w1:p2")
	closed.put(t, func(row *store.AgentHibernation) {
		row.State, row.ErrorCode, row.PaneLabel = store.HibernationFailed, hibernationPaneClosed, "修登录"
	})
	closed.wake(t, map[string]any{"new_tab": true}, 200)
	if renamed := closed.endpoint.called("pane.rename"); len(renamed) != 1 || renamed[0]["pane_id"] != "w1:p5" || renamed[0]["label"] != "修登录" {
		t.Fatalf("pane.rename %v", renamed)
	}
	if created := closed.endpoint.called("tab.create"); len(created) != 1 || created[0]["label"] != "修登录" {
		t.Fatalf("tab.create %v", created)
	}
}

func TestWakeOfASessionWhosePaneClosedOnlyGoesToANewTab(t *testing.T) {
	f := newWakeFixture(t)
	f.endpoint.snapshot.Panes = nil
	delete(f.endpoint.panes, "w1:p2")
	f.put(t, func(row *store.AgentHibernation) {
		row.State, row.ErrorCode = store.HibernationFailed, hibernationPaneClosed
	})
	if got := f.wake(t, map[string]any{}, 409); got["code"] != hibernationPaneClosed {
		t.Fatalf("in place: %v", got)
	}
	if typed := f.endpoint.typed(); len(typed) != 0 {
		t.Fatalf("typed %q", typed)
	}
	if got := f.wake(t, map[string]any{"new_tab": true}, 200); got["state"] != "awake" || got["pane_id"] != "w1:p5" {
		t.Fatalf("new tab: %v", got)
	}
	if typed := f.endpoint.typed(); !slices.Equal(typed, []string{"w1:p5|" + wakeTestLine + `|["Enter"]`}) {
		t.Fatalf("typed %q", typed)
	}
	if _, err := f.row(t); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("row stayed: %v", err)
	}
	if audits := f.audits(t); len(audits) != 1 || audits[0]["target_pane_id"] != "w1:p5" || audits[0]["result"] != "awake" {
		t.Fatalf("audits %v", audits)
	}
}

func TestWakeInANewTabThatFailsKeepsASessionWhosePaneClosed(t *testing.T) {
	for name, fail := range map[string]func(*wakeTestEndpoint){
		"claude did not start": func(e *wakeTestEndpoint) { e.resumeTo = "quit" },
		"input unknown":        func(e *wakeTestEndpoint) { e.loseInput = true },
	} {
		t.Run(name, func(t *testing.T) {
			f := newWakeFixture(t)
			f.endpoint.snapshot.Panes = nil
			delete(f.endpoint.panes, "w1:p2")
			f.put(t, func(row *store.AgentHibernation) {
				row.State, row.ErrorCode = store.HibernationFailed, hibernationPaneClosed
			})
			fail(f.endpoint)
			if got := f.wake(t, map[string]any{"new_tab": true}, 502); got["code"] != "wake_failed" {
				t.Fatalf("reply %v", got)
			}
			row, err := f.row(t)
			if err != nil || row.State != store.HibernationFailed || row.ErrorCode != hibernationPaneClosed {
				t.Fatalf("row %+v, %v", row, err)
			}
			// The next view keeps it among the sessions whose terminal closed.
			if f.api.reconcileHibernation(context.Background(), f.owner, f.endpoint, f.endpoint.snapshot, row) {
				t.Fatal("reconcile changed the session")
			}
			audits := f.audits(t)
			if len(audits) != 1 || audits[0]["result"] != "wake_failed" || audits[0]["new_tab"] != true || audits[0]["target_pane_id"] != "w1:p5" {
				t.Fatalf("audits %v", audits)
			}
			// The user may try again in another new tab.
			f.endpoint.resumeTo, f.endpoint.loseInput = "claude", false
			if got := f.wake(t, map[string]any{"new_tab": true}, 200); got["state"] != "awake" {
				t.Fatalf("retry %v", got)
			}
		})
	}
}

func TestWakeThatFailsWaitsForAnExplicitRetry(t *testing.T) {
	f := newWakeFixture(t)
	f.endpoint.resumeTo = "quit"
	if got := f.wake(t, map[string]any{}, 502); got["code"] != "wake_failed" {
		t.Fatalf("reply %v", got)
	}
	if row, err := f.row(t); err != nil || row.State != store.HibernationWakeFailed || row.ErrorCode != "resume_failed" {
		t.Fatalf("row %+v, %v", row, err)
	}
	// Focusing the composer or sending again must not type the command twice.
	if got := f.wake(t, map[string]any{}, 409); got["code"] != "wake_failed" {
		t.Fatalf("reply %v", got)
	}
	if typed := f.endpoint.typed(); len(typed) != 1 {
		t.Fatalf("typed %q", typed)
	}
	// The shell drew its prompt again after the error, so a retry goes in place.
	f.endpoint.resumeTo = "claude"
	if got := f.wake(t, map[string]any{"retry": true}, 200); got["state"] != "awake" {
		t.Fatalf("reply %v", got)
	}
	if typed := f.endpoint.typed(); len(typed) != 2 || typed[1] != "w1:p2|"+wakeTestLine+`|["Enter"]` {
		t.Fatalf("typed %q", typed)
	}
	audits := f.audits(t)
	if len(audits) != 2 || audits[1]["result"] != "wake_failed" || audits[1]["error_code"] != "resume_failed" || audits[0]["result"] != "awake" {
		t.Fatalf("audits %v", audits)
	}
}

func TestWakeFailsWhenClaudeQuitsRightAfterStarting(t *testing.T) {
	f := newWakeFixture(t)
	f.endpoint.resumeTo = "crash"
	if got := f.wake(t, map[string]any{}, 502); got["code"] != "wake_failed" {
		t.Fatalf("reply %v", got)
	}
	if row, err := f.row(t); err != nil || row.State != store.HibernationWakeFailed || row.ErrorCode != "resume_failed" {
		t.Fatalf("row %+v, %v", row, err)
	}
}

func TestWakeKnowsWhetherTheCommandWasTyped(t *testing.T) {
	f := newWakeFixture(t)
	f.endpoint.rejectInput = true
	if got := f.wake(t, map[string]any{}, 502); got["code"] != "wake_send_failed" {
		t.Fatalf("reply %v", got)
	}
	if row, err := f.row(t); err != nil || row.State != store.HibernationHibernated {
		t.Fatalf("refused: row %+v, %v", row, err)
	}
	f.endpoint.rejectInput, f.endpoint.loseInput = false, true
	if got := f.wake(t, map[string]any{}, 502); got["code"] != "wake_failed" {
		t.Fatalf("reply %v", got)
	}
	if row, err := f.row(t); err != nil || row.State != store.HibernationWakeFailed || row.ErrorCode != "input_unknown" {
		t.Fatalf("lost: row %+v, %v", row, err)
	}
}

func TestWakeCountsAClaudeThatStartedButNeverDrewItsInputBox(t *testing.T) {
	f := newWakeFixture(t)
	f.endpoint.resumeTo = "slow"
	if got := f.wake(t, map[string]any{}, 200); got["state"] != "awake" {
		t.Fatalf("reply %v", got)
	}
	if _, err := f.row(t); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("row stayed: %v", err)
	}
}

// Claude exiting without fullscreen leaves its old input box above the prompt.
func TestWakeWaitsForClaudeToDrawItsOwnInputBox(t *testing.T) {
	f := newWakeFixture(t)
	f.endpoint.resumeTo = "inline"
	f.endpoint.panes["w1:p2"].screen = claudeScreen(t, "exit-inline")
	f.put(t, func(row *store.AgentHibernation) { row.ShellPrompt = promptHash("➜  proj git:(main)") })
	if got := f.wake(t, map[string]any{}, 200); got["state"] != "awake" {
		t.Fatalf("reply %v", got)
	}
	f.endpoint.mu.Lock()
	defer f.endpoint.mu.Unlock()
	if left := f.endpoint.panes["w1:p2"].drawAfter; left != 0 {
		t.Fatalf("woke %d reads before Claude drew its input box", left)
	}
}

// A new tab's shell may still be running its rc when the line goes in; the
// shell runs the line once the rc is done.
func TestWakeIsNotFooledByTheShellsRcHoldingTheForeground(t *testing.T) {
	f := newWakeFixture(t)
	f.endpoint.snapshot.Panes = nil
	delete(f.endpoint.panes, "w1:p2")
	f.put(t, func(row *store.AgentHibernation) {
		row.State, row.ErrorCode = store.HibernationFailed, hibernationPaneClosed
	})
	f.endpoint.resumeTo = "rc"
	if got := f.wake(t, map[string]any{"new_tab": true}, 200); got["state"] != "awake" || got["pane_id"] != "w1:p5" {
		t.Fatalf("reply %v", got)
	}
	if typed := f.endpoint.typed(); !slices.Equal(typed, []string{"w1:p5|" + wakeTestLine + `|["Enter"]`}) {
		t.Fatalf("typed %q", typed)
	}
	if _, err := f.row(t); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("row stayed: %v", err)
	}
}

// runElsewhere adds w1:p7, a pane Herdr sees an agent in, with its foreground
// running argv, or back at its prompt when argv is nil.
func (f *wakeFixture) runElsewhere(argv []string, evidence *herdr.AgentSession) {
	f.endpoint.mu.Lock()
	defer f.endpoint.mu.Unlock()
	pane := herdr.Pane{ID: "w1:p7", WorkspaceID: "w1", TabID: "w1:t7", TerminalID: "term_7", CWD: "/srv/proj", Agent: "claude", AgentSession: evidence}
	f.endpoint.snapshot.Panes = append(slices.Clone(f.endpoint.snapshot.Panes), pane)
	f.endpoint.panes["w1:p7"] = &wakeTestPane{screen: f.endpoint.ready, running: argv != nil, argv: argv}
}

func TestWakeClaimsAPaneAlreadyRunningTheSession(t *testing.T) {
	evidence := &herdr.AgentSession{Source: "herdr:claude", Agent: "claude", Kind: "id", Value: hibernateTestSession}
	for name, test := range map[string]struct {
		argv       []string
		evidence   *herdr.AgentSession
		paneClosed bool
	}{
		"resumed by hand":           {argv: []string{"claude", "--resume", hibernateTestSession}},
		"reported by herdr":         {argv: []string{"claude"}, evidence: evidence},
		"terminal closed, by argv":  {argv: []string{"claude", "--resume=" + hibernateTestSession}, paneClosed: true},
		"terminal closed, by herdr": {argv: []string{"claude"}, evidence: evidence, paneClosed: true},
	} {
		t.Run(name, func(t *testing.T) {
			f := newWakeFixture(t)
			body := map[string]any{}
			if test.paneClosed {
				f.endpoint.snapshot.Panes = nil
				delete(f.endpoint.panes, "w1:p2")
				f.put(t, func(row *store.AgentHibernation) {
					row.State, row.ErrorCode = store.HibernationFailed, hibernationPaneClosed
				})
				body["new_tab"] = true
			}
			f.runElsewhere(test.argv, test.evidence)
			if got := f.wake(t, body, 200); got["state"] != "awake" || got["pane_id"] != "w1:p7" || got["tab_id"] != "w1:t7" {
				t.Fatalf("reply %v", got)
			}
			if typed := f.endpoint.typed(); len(typed) != 0 {
				t.Fatalf("typed %q", typed)
			}
			if created := f.endpoint.called("tab.create"); len(created) != 0 {
				t.Fatalf("tab.create %v", created)
			}
			if _, err := f.row(t); !errors.Is(err, store.ErrNotFound) {
				t.Fatalf("row stayed: %v", err)
			}
			if audits := f.audits(t); len(audits) != 1 || audits[0]["result"] != "already_awake" || audits[0]["target_pane_id"] != "w1:p7" {
				t.Fatalf("audits %v", audits)
			}
		})
	}
}

// Herdr may still report the session for a pane whose Claude has quit.
func TestWakeDoesNotClaimAPaneWhoseClaudeHasQuit(t *testing.T) {
	f := newWakeFixture(t)
	f.runElsewhere(nil, &herdr.AgentSession{Source: "herdr:claude", Agent: "claude", Kind: "id", Value: hibernateTestSession})
	if got := f.wake(t, map[string]any{}, 200); got["pane_id"] != "w1:p2" {
		t.Fatalf("reply %v", got)
	}
	if typed := f.endpoint.typed(); !slices.Equal(typed, []string{"w1:p2|" + wakeTestLine + `|["Enter"]`}) {
		t.Fatalf("typed %q", typed)
	}
}

// A Claude that comes up only after the wake gave up is the one a retry gets.
func TestWakeRetryClaimsAClaudeThatCameUpLate(t *testing.T) {
	f := newWakeFixture(t)
	f.endpoint.snapshot.Panes = nil
	delete(f.endpoint.panes, "w1:p2")
	f.put(t, func(row *store.AgentHibernation) {
		row.State, row.ErrorCode = store.HibernationFailed, hibernationPaneClosed
	})
	f.endpoint.resumeTo = "late"
	if got := f.wake(t, map[string]any{"new_tab": true}, 502); got["code"] != "wake_failed" {
		t.Fatalf("reply %v", got)
	}
	f.endpoint.mu.Lock()
	f.endpoint.panes["w1:p5"].running, f.endpoint.panes["w1:p5"].screen = true, f.endpoint.ready
	f.endpoint.snapshot.Panes[0].Agent = "claude"
	f.endpoint.mu.Unlock()
	if got := f.wake(t, map[string]any{"new_tab": true}, 200); got["state"] != "awake" || got["pane_id"] != "w1:p5" {
		t.Fatalf("retry %v", got)
	}
	if created := f.endpoint.called("tab.create"); len(created) != 1 {
		t.Fatalf("tab.create %v", created)
	}
	if typed := f.endpoint.typed(); len(typed) != 1 {
		t.Fatalf("typed %q", typed)
	}
	if _, err := f.row(t); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("row stayed: %v", err)
	}
}

// Waiting for Claude can outlast the time a record may take.
func TestWakeRecordsTheOutcomeAfterALongWait(t *testing.T) {
	for name, test := range map[string]struct {
		resumeTo string
		status   int
		state    string // "" when the row goes
	}{
		"started":       {"slow", 200, ""},
		"never started": {"quit", 502, store.HibernationWakeFailed},
	} {
		t.Run(name, func(t *testing.T) {
			f := newWakeFixture(t)
			hibernationWakeWait = sessionAuditTimeout + 100*time.Millisecond
			f.endpoint.resumeTo = test.resumeTo
			f.wake(t, map[string]any{}, test.status)
			row, err := f.row(t)
			if test.state == "" && !errors.Is(err, store.ErrNotFound) || test.state != "" && (err != nil || row.State != test.state) {
				t.Fatalf("row %+v, %v", row, err)
			}
		})
	}
}

// Another program in the original pane is not the session coming back, even while Herdr still reports an agent there:
// the row stays, nothing is typed, and the session waits for a new tab.
func TestWakeDoesNotTakeAnotherProgramForTheSession(t *testing.T) {
	for name, argv := range map[string][]string{
		"a pager":              {"less", "notes.md"},
		"another claude":       {"claude", "--resume", "9b1f2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d"},
		"claude without an id": {"claude"},
	} {
		t.Run(name, func(t *testing.T) {
			f := newWakeFixture(t)
			f.endpoint.panes["w1:p2"].running, f.endpoint.panes["w1:p2"].argv = true, argv
			f.endpoint.snapshot.Panes[0].Agent = "claude"
			got := f.wake(t, map[string]any{}, 409)
			if details, _ := got["details"].(map[string]any); got["code"] != "wake_needs_new_tab" || details["reason"] != "shell_busy" {
				t.Fatalf("reply %v", got)
			}
			if row, err := f.row(t); err != nil || row.State != store.HibernationHibernated {
				t.Fatalf("row %+v, %v", row, err)
			}
			if typed := f.endpoint.typed(); len(typed) != 0 {
				t.Fatalf("typed %q", typed)
			}
		})
	}
}

// The original pane is held back from the first check of it: keys typed between that check and the resume
// command would run with it.
func TestWakeHoldsInputBackFromTheFirstCheck(t *testing.T) {
	f := newWakeFixture(t)
	var held []bool
	f.endpoint.onCall = func(method string) {
		if method == "pane.read" || method == "pane.process_info" {
			held = append(held, f.api.transitions.active("session-host", "w1:p2"))
		}
	}
	f.wake(t, map[string]any{}, 200)
	if len(held) == 0 || slices.Contains(held, false) {
		t.Fatalf("held back during the checks: %v", held)
	}
	if f.api.transitions.active("session-host", "w1:p2") {
		t.Fatal("input stayed held back after the wake")
	}
}

// A wake waits for the pane lock only briefly: a long operation on the pane answers pane_busy.
func TestWakeDoesNotWaitLongForThePane(t *testing.T) {
	f := newWakeFixture(t)
	holdPaneLock(t, f.api, "session-host", "w1:p2", 3*time.Second)
	started := time.Now()
	if got := f.wake(t, map[string]any{}, 409); got["code"] != "pane_busy" {
		t.Fatalf("reply %v", got)
	}
	if waited := time.Since(started); waited > 2*time.Second {
		t.Fatalf("waited %v for the pane", waited)
	}
	if typed := f.endpoint.typed(); len(typed) != 0 {
		t.Fatalf("typed %q", typed)
	}
}

// A Claude in the original terminal may be this session resumed by hand (`claude -c` and `-r` carry no id):
// no second copy starts in a new tab.
func TestWakeInANewTabLeavesAClaudeInTheOldTerminalAlone(t *testing.T) {
	for name, test := range map[string]struct {
		argv        []string
		herdrAgent  string
		paneClosed  bool
		status      int
		wantCreated int
	}{
		"continued by hand":        {argv: []string{"claude", "-c"}, herdrAgent: "claude", status: 409},
		"picked from the list":     {argv: []string{"/usr/local/bin/claude", "-r"}, status: 409},
		"reported by herdr":        {argv: []string{"node", "/opt/claude/cli.js"}, herdrAgent: "claude", status: 409},
		"a pager":                  {argv: []string{"less", "notes.md"}, status: 200, wantCreated: 1},
		"pane id of another shell": {argv: []string{"claude", "-c"}, herdrAgent: "claude", paneClosed: true, status: 200, wantCreated: 1},
	} {
		t.Run(name, func(t *testing.T) {
			f := newWakeFixture(t)
			if test.paneClosed {
				f.put(t, func(row *store.AgentHibernation) {
					row.State, row.ErrorCode = store.HibernationFailed, hibernationPaneClosed
				})
			}
			f.endpoint.panes["w1:p2"].running, f.endpoint.panes["w1:p2"].argv = true, test.argv
			f.endpoint.snapshot.Panes[0].Agent = test.herdrAgent
			got := f.wake(t, map[string]any{"new_tab": true}, test.status)
			if test.status == 409 && (got["code"] != "claude_running" || got["error"] != "原来的终端里正在运行 Claude（可能是手动恢复的），请先打开原终端确认") {
				t.Fatalf("reply %v", got)
			}
			if created := f.endpoint.called("tab.create"); len(created) != test.wantCreated {
				t.Fatalf("tab.create %v", created)
			}
			if test.status == 409 {
				if typed := f.endpoint.typed(); len(typed) != 0 {
					t.Fatalf("typed %q", typed)
				}
				if row, err := f.row(t); err != nil || row.State != store.HibernationHibernated {
					t.Fatalf("row %+v, %v", row, err)
				}
			}
		})
	}
}

func TestWakeOfASessionThatIsNotHibernated(t *testing.T) {
	f := newWakeFixture(t)
	ctx := context.Background()
	// Claude is back already (resumed by hand): only the row goes.
	f.endpoint.panes["w1:p2"].running, f.endpoint.panes["w1:p2"].argv = true, []string{"claude", "--resume", hibernateTestSession}
	f.endpoint.snapshot.Panes[0].Agent = "claude"
	if got := f.wake(t, map[string]any{}, 200); got["state"] != "awake" {
		t.Fatalf("running: %v", got)
	}
	if _, err := f.row(t); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("row stayed: %v", err)
	}
	if got := f.wake(t, map[string]any{}, 200); got["state"] != "awake" || got["pane_id"] != "w1:p2" {
		t.Fatalf("no row: %v", got)
	}
	f.put(t, func(row *store.AgentHibernation) { row.State = store.HibernationHibernating })
	if got := f.wake(t, map[string]any{}, 409); got["code"] != "pane_hibernating" {
		t.Fatalf("hibernating: %v", got)
	}
	// A failed exit left Claude in the pane.
	f.put(t, func(row *store.AgentHibernation) { row.State = store.HibernationFailed })
	if got := f.wake(t, map[string]any{}, 200); got["state"] != "awake" {
		t.Fatalf("failed: %v", got)
	}
	if row, err := f.db.AgentHibernation(ctx, "session-host", "w1:p2"); err != nil || row.State != store.HibernationFailed {
		t.Fatalf("failed row %+v, %v", row, err)
	}
	if typed := f.endpoint.typed(); len(typed) != 0 {
		t.Fatalf("typed %q", typed)
	}
	other := f.addMemberHost(t)
	if got := requestJSON(t, f.client, "POST", f.url(other, "/panes/"+url.PathEscape("w1:p2")+"/wake"), f.csrf, map[string]any{}, 404); got["code"] != "host_not_found" {
		t.Fatalf("other host: %v", got)
	}
}
