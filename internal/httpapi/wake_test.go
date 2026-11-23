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

	"github.com/riba2534/herdrx/internal/agent"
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
	pending   string   // typed at the prompt without Enter, as a prefill leaves it
}

// wakeTestEndpoint plays the hibernated pane w1:p2, its zsh (pid 41) back at
// the prompt. A line typed with Enter at a prompt runs: a resume does what
// resumeTo says — "claude" draws ready, "quit" prints an error and draws the
// prompt again, "slow" starts Claude without ever drawing its input box,
// "crash" starts it and has it quit a few reads later, "inline" starts it and
// leaves the typed line on screen until it draws ready a few reads later,
// "rc" first has a command from the shell's rc hold the foreground and exit,
// and only then starts Claude, which draws ready, "late" starts nothing until
// the test does. Enter runs what is pending at the prompt followed by the text
// sent with it; an empty line only draws the prompt again. Ctrl-U empties the
// line at the prompt unless keepLine is set.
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
	keepLine    bool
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
		if keys, _ := values["keys"].([]string); slices.Contains(keys, "Enter") && !pane.running {
			text, pane.pending = pane.pending+text, ""
			if text == "" {
				pane.screen += "\n" + hibernateTestPrompt
			}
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
	case "pane.send_keys":
		if keys, _ := values["keys"].([]string); slices.Contains(keys, "ctrl+u") && !pane.running && !e.keepLine {
			if prompt := strings.LastIndex(pane.screen, hibernateTestPrompt); prompt >= 0 {
				pane.screen, pane.pending = pane.screen[:prompt]+hibernateTestPrompt, ""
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
		"started here":     {"xcc", true, "acceptEdits", wakeTestLine},
		"unknown launcher": {"", false, "manual", "claude --permission-mode manual --resume " + hibernateTestSession},
		"bypassed":         {"xcc", true, "bypassPermissions", "xcc --allow-dangerously-skip-permissions --permission-mode bypassPermissions --resume " + hibernateTestSession},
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
			if err != nil || launch.PaneID != "w1:p2" || launch.TerminalID != "term_2" || launch.Launcher != strings.Fields(test.line)[0] || launch.Bypass {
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
		"prefilled line edited": {"prompt_changed", func(f *wakeFixture, t *testing.T) {
			f.put(t, func(row *store.AgentHibernation) { row.PrefillPrompt = promptHash(hibernateTestPrompt + wakeTestLine) })
			f.endpoint.panes["w1:p2"].screen += strings.Replace(wakeTestLine, "acceptEdits", "auto", 1)
		}},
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
			if row, err := f.row(t); err != nil || row.State != store.HibernationHibernated {
				t.Fatalf("row %+v, %v", row, err)
			}
		})
	}
}

// The line prefilled at hibernation still waits at the prompt, on one row or wrapped: only Enter goes in.
func TestWakeOnThePrefilledLinePressesOnlyEnter(t *testing.T) {
	for name, rows := range map[string]string{
		"one row": hibernateTestPrompt + wakeTestLine,
		"wrapped": hibernateTestPrompt + wakeTestLine[:40] + "\n" + wakeTestLine[40:],
	} {
		t.Run(name, func(t *testing.T) {
			f := newWakeFixture(t)
			f.put(t, func(row *store.AgentHibernation) { row.PrefillPrompt = promptHash(rows) })
			f.endpoint.panes["w1:p2"].screen, f.endpoint.panes["w1:p2"].pending = "● Done.\n"+rows, wakeTestLine
			if got := f.wake(t, map[string]any{}, 200); got["state"] != "awake" || got["pane_id"] != "w1:p2" {
				t.Fatalf("reply %v", got)
			}
			if typed := f.endpoint.typed(); !slices.Equal(typed, []string{`w1:p2||["Enter"]`}) {
				t.Fatalf("typed %q", typed)
			}
			if _, err := f.row(t); !errors.Is(err, store.ErrNotFound) {
				t.Fatalf("row stayed: %v", err)
			}
			if audits := f.audits(t); len(audits) != 1 || audits[0]["result"] != "awake" || audits[0]["prefilled"] != true {
				t.Fatalf("audits %v", audits)
			}
		})
	}
}

// The prefilled line was cleared (Ctrl-C leaves it above a fresh prompt): the empty prompt takes the whole line.
func TestWakeTypesTheWholeLineWhenThePrefillWasCleared(t *testing.T) {
	f := newWakeFixture(t)
	f.put(t, func(row *store.AgentHibernation) { row.PrefillPrompt = promptHash(hibernateTestPrompt + wakeTestLine) })
	f.endpoint.panes["w1:p2"].screen += wakeTestLine + "\n" + hibernateTestPrompt
	if got := f.wake(t, map[string]any{}, 200); got["state"] != "awake" {
		t.Fatalf("reply %v", got)
	}
	if typed := f.endpoint.typed(); !slices.Equal(typed, []string{"w1:p2|" + wakeTestLine + `|["Enter"]`}) {
		t.Fatalf("typed %q", typed)
	}
	if audits := f.audits(t); len(audits) != 1 || audits[0]["result"] != "awake" || audits[0]["prefilled"] != nil {
		t.Fatalf("audits %v", audits)
	}
}

// The screen still shows the prefilled line but the shell no longer holds it (a restored screen over a new
// shell): Enter runs nothing, the wake fails, and only the explicit retry types the whole line.
func TestWakeOnAPrefillTheShellLostWaitsForARetry(t *testing.T) {
	f := newWakeFixture(t)
	rows := hibernateTestPrompt + wakeTestLine
	f.put(t, func(row *store.AgentHibernation) { row.PrefillPrompt = promptHash(rows) })
	f.endpoint.panes["w1:p2"].screen = "● Done.\n" + rows
	if got := f.wake(t, map[string]any{}, 502); got["code"] != "wake_failed" {
		t.Fatalf("reply %v", got)
	}
	if row, err := f.row(t); err != nil || row.State != store.HibernationWakeFailed || row.ErrorCode != "resume_failed" {
		t.Fatalf("row %+v, %v", row, err)
	}
	if got := f.wake(t, map[string]any{"retry": true}, 200); got["state"] != "awake" {
		t.Fatalf("reply %v", got)
	}
	if typed := f.endpoint.typed(); !slices.Equal(typed, []string{`w1:p2||["Enter"]`, "w1:p2|" + wakeTestLine + `|["Enter"]`}) {
		t.Fatalf("typed %q", typed)
	}
}

// The resume line waits at the prompt but its rows were not recorded (an autosuggestion or echo the prefill did
// not expect): it is cleared, and back at the recorded prompt the whole line goes in.
func TestWakeClearsAResumeLineItDidNotRecordBeforeTypingIt(t *testing.T) {
	f := newWakeFixture(t)
	shortenHibernationWaits(t, 300*time.Millisecond)
	old := f.endpoint.panes["w1:p2"]
	old.screen, old.pending = "● Done.\n"+hibernateTestPrompt+wakeTestLine, wakeTestLine
	if got := f.wake(t, map[string]any{}, 200); got["state"] != "awake" || got["pane_id"] != "w1:p2" {
		t.Fatalf("reply %v", got)
	}
	if typed := f.endpoint.typed(); !slices.Equal(typed, []string{`w1:p2|<nil>|["ctrl+u"]`, "w1:p2|" + wakeTestLine + `|["Enter"]`}) {
		t.Fatalf("typed %q", typed)
	}
	if want := append([]string{"claude"}, strings.Fields(wakeTestLine)[1:]...); !slices.Equal(old.argv, want) {
		t.Fatalf("argv %q", old.argv)
	}
	if audits := f.audits(t); len(audits) != 1 || audits[0]["result"] != "awake" || audits[0]["prefill_cleared"] != true || audits[0]["prefilled"] != nil {
		t.Fatalf("audits %v", audits)
	}
}

// The unrecorded resume line will not clear, or clearing it shows a prompt other than the recorded one:
// nothing more goes in, and the session waits for a new tab.
func TestWakeSendsAResumeLineItCannotClearToANewTab(t *testing.T) {
	for name, test := range map[string]struct {
		setup func(*wakeFixture, *testing.T)
		audit string
	}{
		"line stays": {func(f *wakeFixture, _ *testing.T) { f.endpoint.keepLine = true }, "prefill_left"},
		"prompt changed": {func(f *wakeFixture, t *testing.T) {
			f.put(t, func(row *store.AgentHibernation) { row.ShellPrompt = promptHash("user@host ~/proj 10:42 $") })
		}, "prefill_cleared"},
	} {
		t.Run(name, func(t *testing.T) {
			f := newWakeFixture(t)
			shortenHibernationWaits(t, 300*time.Millisecond)
			test.setup(f, t)
			old := f.endpoint.panes["w1:p2"]
			old.screen, old.pending = "● Done.\n"+hibernateTestPrompt+wakeTestLine, wakeTestLine
			got := f.wake(t, map[string]any{}, 409)
			if details, _ := got["details"].(map[string]any); got["code"] != "wake_needs_new_tab" || details["reason"] != "prompt_changed" {
				t.Fatalf("reply %v", got)
			}
			if typed := f.endpoint.typed(); !slices.Equal(typed, []string{`w1:p2|<nil>|["ctrl+u"]`}) {
				t.Fatalf("typed %q", typed)
			}
			if row, err := f.row(t); err != nil || row.State != store.HibernationHibernated {
				t.Fatalf("row %+v, %v", row, err)
			}
			if audits := f.audits(t); len(audits) != 1 || audits[0]["result"] != "needs_new_tab" || audits[0][test.audit] != true {
				t.Fatalf("audits %v", audits)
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

// The resume line still at the old prompt, recorded or not, is cleared before the new tab opens: Enter there
// would start the same session a second time.
func TestWakeInANewTabFirstClearsTheResumeLineAtTheOldPrompt(t *testing.T) {
	for name, test := range map[string]struct {
		rows     string
		recorded bool
	}{
		"prefilled":    {hibernateTestPrompt + wakeTestLine, true},
		"wrapped":      {hibernateTestPrompt + wakeTestLine[:40] + "\n" + wakeTestLine[40:], true},
		"not recorded": {hibernateTestPrompt + wakeTestLine, false},
	} {
		t.Run(name, func(t *testing.T) {
			f := newWakeFixture(t)
			shortenHibernationWaits(t, 300*time.Millisecond)
			if test.recorded {
				f.put(t, func(row *store.AgentHibernation) { row.PrefillPrompt = promptHash(test.rows) })
			}
			old := f.endpoint.panes["w1:p2"]
			old.screen, old.pending = "● Done.\n"+test.rows, wakeTestLine
			if got := f.wake(t, map[string]any{"new_tab": true}, 200); got["state"] != "awake" || got["pane_id"] != "w1:p5" {
				t.Fatalf("reply %v", got)
			}
			if typed := f.endpoint.typed(); !slices.Equal(typed, []string{`w1:p2|<nil>|["ctrl+u"]`, "w1:p5|" + wakeTestLine + `|["Enter"]`}) {
				t.Fatalf("typed %q", typed)
			}
			var methods []string
			for _, call := range f.endpoint.calls {
				methods = append(methods, call.method)
			}
			if slices.Index(methods, "pane.send_keys") > slices.Index(methods, "tab.create") {
				t.Fatalf("calls %q", methods)
			}
			if old.pending != "" || old.screen != "● Done.\n"+hibernateTestPrompt {
				t.Fatalf("old pane %q, pending %q", old.screen, old.pending)
			}
			if audits := f.audits(t); len(audits) != 1 || audits[0]["result"] != "awake" || audits[0]["prefill_cleared"] != true || audits[0]["prefill_left"] != nil {
				t.Fatalf("audits %v", audits)
			}
		})
	}
}

// Keys go to the old prompt only while it is the same shell with nothing running; a line that will not clear
// stays, the session still resumes in the new tab, and the audit says the line may be left.
func TestWakeInANewTabClearsOnlyALineItCanConfirm(t *testing.T) {
	for name, test := range map[string]struct {
		setup func(*wakeFixture)
		typed []string
		left  bool
	}{
		"line stays":       {func(f *wakeFixture) { f.endpoint.keepLine = true }, []string{`w1:p2|<nil>|["ctrl+u"]`}, true},
		"another terminal": {func(f *wakeFixture) { f.endpoint.snapshot.Panes[0].TerminalID = "term_9" }, nil, false},
		"a program in the foreground": {func(f *wakeFixture) {
			f.endpoint.panes["w1:p2"].running, f.endpoint.panes["w1:p2"].argv = true, []string{"less", "notes.md"}
		}, nil, false},
	} {
		t.Run(name, func(t *testing.T) {
			f := newWakeFixture(t)
			shortenHibernationWaits(t, 300*time.Millisecond)
			old := f.endpoint.panes["w1:p2"]
			old.screen, old.pending = "● Done.\n"+hibernateTestPrompt+wakeTestLine, wakeTestLine
			test.setup(f)
			if got := f.wake(t, map[string]any{"new_tab": true}, 200); got["state"] != "awake" || got["pane_id"] != "w1:p5" {
				t.Fatalf("reply %v", got)
			}
			if typed := f.endpoint.typed(); !slices.Equal(typed, append(test.typed, "w1:p5|"+wakeTestLine+`|["Enter"]`)) {
				t.Fatalf("typed %q", typed)
			}
			audits := f.audits(t)
			if len(audits) != 1 || audits[0]["result"] != "awake" || audits[0]["prefill_cleared"] != nil || (audits[0]["prefill_left"] == true) != test.left {
				t.Fatalf("audits %v", audits)
			}
		})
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
			// The next round keeps it among the sessions whose terminal closed.
			if !f.api.reconcileHibernation(context.Background(), f.owner, f.endpoint, f.endpoint.snapshot, nil, row) {
				t.Fatal("reconcile dropped the session")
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

func TestWakeOfASessionThatIsNotHibernated(t *testing.T) {
	f := newWakeFixture(t)
	ctx := context.Background()
	// Claude is back already (resumed by hand): only the row goes.
	f.endpoint.panes["w1:p2"].running = true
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

func TestWakeFromHostResumesTheSessionNamedByIDOrOldPID(t *testing.T) {
	for name, request := range map[string]agent.WakeRequest{
		"session id": {SessionID: hibernateTestSession},
		"old pid":    {PID: 52},
	} {
		t.Run(name, func(t *testing.T) {
			f := newWakeFixture(t)
			f.put(t, func(row *store.AgentHibernation) { row.ClaudePID = 52 })
			if reply := f.api.wakeFromHost(context.Background(), "session-host", request); reply != (agent.WakeReply{SessionID: hibernateTestSession}) {
				t.Fatalf("reply %+v", reply)
			}
			if typed := f.endpoint.typed(); !slices.Equal(typed, []string{"w1:p2|" + wakeTestLine + `|["Enter"]`}) {
				t.Fatalf("typed %q", typed)
			}
			if _, err := f.row(t); !errors.Is(err, store.ErrNotFound) {
				t.Fatalf("row stayed: %v", err)
			}
			if audits := f.audits(t); len(audits) != 1 || audits[0]["result"] != "awake" || audits[0]["via"] != "cli" || audits[0]["new_tab"] != false {
				t.Fatalf("audits %v", audits)
			}
		})
	}
}

// The host comes from the connection the request arrived on, never from the request.
func TestWakeFromHostOnlyFindsSessionsOnThatHost(t *testing.T) {
	f := newWakeFixture(t)
	ctx := context.Background()
	if err := f.db.CreateHost(ctx, store.Host{ID: "other-host", OwnerID: f.owner, Name: "Other", Transport: "ssh", Port: 22}); err != nil {
		t.Fatal(err)
	}
	const otherSession = "9b2f8f4e-5c1d-4a57-9d3e-2f0c6a7b8e11"
	other := store.AgentHibernation{HostID: "other-host", PaneID: "w1:p2", TerminalID: "term_2", WorkspaceID: "w1", TabID: "w1:t2", SessionID: otherSession, CWD: "/srv/proj",
		Launcher: "xcc", PermissionMode: "acceptEdits", ShellPrompt: promptHash("user@host ~/proj $"), ClaudePID: 77, State: store.HibernationHibernated}
	if err := f.db.PutAgentHibernation(ctx, other); err != nil {
		t.Fatal(err)
	}
	f.db.Audit(ctx, f.owner, "agent.hibernate", "host", "other-host", "", `{"pane_id":"w1:p3","session_id":"`+otherSession+`","result":"hibernated","claude_pid":78}`)
	for _, request := range []agent.WakeRequest{{SessionID: otherSession}, {PID: 77}, {PID: 78}, {}} {
		if reply := f.api.wakeFromHost(ctx, "session-host", request); reply.Code != "not_hibernated" || reply.SessionID != "" {
			t.Fatalf("%+v: reply %+v", request, reply)
		}
	}
	if typed := f.endpoint.typed(); len(typed) != 0 {
		t.Fatalf("typed %q", typed)
	}
	if row, err := f.db.AgentHibernation(ctx, "other-host", "w1:p2"); err != nil || row.State != store.HibernationHibernated {
		t.Fatalf("other row %+v, %v", row, err)
	}
	if audits := f.audits(t); len(audits) != 0 {
		t.Fatalf("audits %v", audits)
	}
}

func TestWakeFromHostAnswersAtOnceWhenNothingIsHibernated(t *testing.T) {
	f := newWakeFixture(t)
	if err := f.db.DeleteAgentHibernation(context.Background(), "session-host", "w1:p2"); err != nil {
		t.Fatal(err)
	}
	if reply := f.api.wakeFromHost(context.Background(), "session-host", agent.WakeRequest{SessionID: hibernateTestSession}); reply.Code != "not_hibernated" || reply.Message == "" {
		t.Fatalf("reply %+v", reply)
	}
	if calls := f.endpoint.called("pane.process_info"); len(calls) != 0 {
		t.Fatalf("read the pane %v", calls)
	}
}

func TestWakeFromHostAsksForTheSessionIDWhenAnOldPIDIsShared(t *testing.T) {
	f := newWakeFixture(t)
	f.put(t, func(row *store.AgentHibernation) { row.ClaudePID = 52 })
	f.put(t, func(row *store.AgentHibernation) {
		row.PaneID, row.TerminalID, row.SessionID, row.ClaudePID = "w1:p3", "term_3", "0d6f3c1a-7b2e-4f5d-8a9c-1e2d3f4a5b6c", 52
	})
	if reply := f.api.wakeFromHost(context.Background(), "session-host", agent.WakeRequest{PID: 52}); reply.Code != "ambiguous" {
		t.Fatalf("reply %+v", reply)
	}
	if typed := f.endpoint.typed(); len(typed) != 0 {
		t.Fatalf("typed %q", typed)
	}
}

// hibernateAudit turns hibernation on and records w1:p2's session as hibernated from Claude pid.
func (f *wakeFixture) hibernateAudit(t *testing.T, sessionID string, pid int) {
	t.Helper()
	if _, err := f.db.SetHibernationSettings(context.Background(), f.owner, "session-host", hibernateOn); err != nil {
		t.Fatal(err)
	}
	f.db.Audit(context.Background(), f.owner, "agent.hibernate", "host", "session-host", "", fmt.Sprintf(`{"pane_id":"w1:p2","session_id":%q,"result":"hibernated","claude_pid":%d}`, sessionID, pid))
}

// Waking from the web page drops the row; the old address still names the session through its hibernate audit.
func TestWakeFromHostFindsTheSessionOfAnOldAddressWokenElsewhere(t *testing.T) {
	f := newWakeFixture(t)
	ctx := context.Background()
	f.put(t, func(row *store.AgentHibernation) { row.ClaudePID = 52 })
	f.hibernateAudit(t, hibernateTestSession, 52)
	f.wake(t, map[string]any{}, 200)
	if reply := f.api.wakeFromHost(ctx, "session-host", agent.WakeRequest{PID: 52}); reply != (agent.WakeReply{SessionID: hibernateTestSession, Code: "awake"}) {
		t.Fatalf("reply %+v", reply)
	}
	if typed := f.endpoint.typed(); len(typed) != 1 {
		t.Fatalf("typed %q", typed)
	}
	if audits := f.audits(t); len(audits) != 1 || audits[0]["via"] != nil {
		t.Fatalf("audits %v", audits)
	}
	if reply := f.api.wakeFromHost(ctx, "session-host", agent.WakeRequest{PID: 53}); reply.Code != "not_hibernated" {
		t.Fatalf("unknown pid: %+v", reply)
	}
}

func TestWakeFromHostWakesAnOldAddressWhoseSessionHibernatedAgain(t *testing.T) {
	f := newWakeFixture(t)
	f.put(t, func(row *store.AgentHibernation) { row.ClaudePID = 60 })
	f.hibernateAudit(t, hibernateTestSession, 52)
	if reply := f.api.wakeFromHost(context.Background(), "session-host", agent.WakeRequest{PID: 52}); reply != (agent.WakeReply{SessionID: hibernateTestSession}) {
		t.Fatalf("reply %+v", reply)
	}
	if typed := f.endpoint.typed(); !slices.Equal(typed, []string{"w1:p2|" + wakeTestLine + `|["Enter"]`}) {
		t.Fatalf("typed %q", typed)
	}
}

func TestWakeFromHostAsksForTheSessionIDWhenAnOldAddressHadSeveralSessions(t *testing.T) {
	f := newWakeFixture(t)
	if err := f.db.DeleteAgentHibernation(context.Background(), "session-host", "w1:p2"); err != nil {
		t.Fatal(err)
	}
	f.hibernateAudit(t, hibernateTestSession, 52)
	f.hibernateAudit(t, "0d6f3c1a-7b2e-4f5d-8a9c-1e2d3f4a5b6c", 52)
	if reply := f.api.wakeFromHost(context.Background(), "session-host", agent.WakeRequest{PID: 52}); reply.Code != "ambiguous" || reply.SessionID != "" || reply.Message == "" {
		t.Fatalf("reply %+v", reply)
	}
}

func TestWakeFromHostSendsWhatItCannotResumeInPlaceToTheWebPage(t *testing.T) {
	for name, test := range map[string]struct {
		setup func(*wakeFixture, *testing.T)
		code  string
	}{
		"typed after the prompt": {func(f *wakeFixture, _ *testing.T) { f.endpoint.panes["w1:p2"].screen += "git sta" }, "wake_needs_new_tab"},
		"pane gone": {func(f *wakeFixture, _ *testing.T) {
			f.endpoint.snapshot.Panes = nil
			delete(f.endpoint.panes, "w1:p2")
		}, "wake_needs_new_tab"},
		"pane closed": {func(f *wakeFixture, t *testing.T) {
			f.put(t, func(row *store.AgentHibernation) {
				row.State, row.ErrorCode = store.HibernationFailed, hibernationPaneClosed
			})
		}, "wake_needs_new_tab"},
		"still hibernating": {func(f *wakeFixture, t *testing.T) {
			f.put(t, func(row *store.AgentHibernation) { row.State = store.HibernationHibernating })
		}, "pane_hibernating"},
		"last wake unconfirmed": {func(f *wakeFixture, t *testing.T) {
			f.put(t, func(row *store.AgentHibernation) {
				row.State, row.ErrorCode = store.HibernationWakeFailed, "resume_failed"
			})
		}, "wake_failed"},
	} {
		t.Run(name, func(t *testing.T) {
			f := newWakeFixture(t)
			test.setup(f, t)
			before, err := f.row(t)
			if err != nil {
				t.Fatal(err)
			}
			reply := f.api.wakeFromHost(context.Background(), "session-host", agent.WakeRequest{SessionID: hibernateTestSession})
			if reply.Code != test.code || reply.SessionID != "" {
				t.Fatalf("reply %+v", reply)
			}
			if test.code == "wake_needs_new_tab" && reply.Message != "请在 HerdRx 网页上唤醒，会开新标签页" {
				t.Fatalf("message %q", reply.Message)
			}
			if typed := f.endpoint.typed(); len(typed) != 0 {
				t.Fatalf("typed %q", typed)
			}
			if created := f.endpoint.called("tab.create"); len(created) != 0 {
				t.Fatalf("tab.create %v", created)
			}
			if row, err := f.row(t); err != nil || row.State != before.State || row.ErrorCode != before.ErrorCode {
				t.Fatalf("row %+v, %v", row, err)
			}
		})
	}
}
