package store

import (
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

func hibernationStore(t *testing.T) *Store {
	t.Helper()
	dataStore, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { dataStore.Close() })
	ctx := context.Background()
	for _, user := range []User{
		{ID: "usr_a", Email: "a@example.test", PasswordHash: "hash", DisplayName: "A", Role: "user"},
		{ID: "usr_b", Email: "b@example.test", PasswordHash: "hash", DisplayName: "B", Role: "user"},
	} {
		if err := dataStore.CreateUser(ctx, user); err != nil {
			t.Fatal(err)
		}
	}
	for _, host := range []Host{
		{ID: "hst_a", OwnerID: "usr_a", Name: "A", Transport: "ssh", Hostname: "a.example.test", Port: 22},
		{ID: "hst_b", OwnerID: "usr_a", Name: "B", Transport: "ssh", Hostname: "b.example.test", Port: 22},
	} {
		if err := dataStore.CreateHost(ctx, host); err != nil {
			t.Fatal(err)
		}
	}
	return dataStore
}

func TestHibernationSettingsAreOwnerScopedAndDefaultOff(t *testing.T) {
	dataStore := hibernationStore(t)
	ctx := context.Background()
	settings, err := dataStore.HibernationSettings(ctx, "usr_a", "hst_a")
	if err != nil || settings.Enabled || settings.IdleMinutes != DefaultHibernateIdleMinutes || settings.CollabHours != DefaultHibernateCollabHours || settings.AllowUnknownLauncher || !settings.UpdatedAt.IsZero() {
		t.Fatalf("default = %+v, %v", settings, err)
	}
	if _, err := dataStore.HibernationSettings(ctx, "usr_b", "hst_a"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("other tenant read settings: %v", err)
	}
	if _, err := dataStore.SetHibernationSettings(ctx, "usr_b", "hst_a", HibernationSettings{Enabled: true, IdleMinutes: 5, CollabHours: 24}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("other tenant changed settings: %v", err)
	}
	if _, err := dataStore.SetHibernationSettings(ctx, "usr_a", "hst_a", HibernationSettings{Enabled: true, CollabHours: 24}); err == nil {
		t.Fatal("zero idle minutes were saved")
	}
	if _, err := dataStore.SetHibernationSettings(ctx, "usr_a", "hst_a", HibernationSettings{Enabled: true, IdleMinutes: 90}); err == nil {
		t.Fatal("zero collaboration hours were saved")
	}
	saved, err := dataStore.SetHibernationSettings(ctx, "usr_a", "hst_a", HibernationSettings{Enabled: true, IdleMinutes: 90, CollabHours: 6, AllowUnknownLauncher: true})
	if err != nil || saved.UpdatedAt.IsZero() {
		t.Fatalf("saved = %+v, %v", saved, err)
	}
	settings, err = dataStore.HibernationSettings(ctx, "usr_a", "hst_a")
	if err != nil || !settings.Enabled || settings.IdleMinutes != 90 || settings.CollabHours != 6 || !settings.AllowUnknownLauncher {
		t.Fatalf("settings = %+v, %v", settings, err)
	}
	hosts, err := dataStore.HibernationHosts(ctx)
	if err != nil || len(hosts) != 1 || hosts[0].Host.ID != "hst_a" || hosts[0].Host.OwnerID != "usr_a" || hosts[0].Settings.IdleMinutes != 90 {
		t.Fatalf("hosts = %+v, %v", hosts, err)
	}
	// A host with hibernation off is still visited while it has hibernated sessions.
	if _, err := dataStore.SetHibernationSettings(ctx, "usr_a", "hst_a", HibernationSettings{IdleMinutes: 90, CollabHours: 24}); err != nil {
		t.Fatal(err)
	}
	if err := dataStore.PutAgentHibernation(ctx, AgentHibernation{HostID: "hst_b", PaneID: "w1:p1", SessionID: "sess", State: HibernationHibernated}); err != nil {
		t.Fatal(err)
	}
	hosts, err = dataStore.HibernationHosts(ctx)
	if err != nil || len(hosts) != 1 || hosts[0].Host.ID != "hst_b" || hosts[0].Settings.Enabled {
		t.Fatalf("hosts = %+v, %v", hosts, err)
	}
}

func TestHibernationSettingsSavedBeforeCollabHoursKeepTheDefault(t *testing.T) {
	dir := t.TempDir()
	dataStore, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if err := dataStore.CreateUser(ctx, User{ID: "usr_a", Email: "a@example.test", PasswordHash: "hash", DisplayName: "A", Role: "user"}); err != nil {
		t.Fatal(err)
	}
	if err := dataStore.CreateHost(ctx, Host{ID: "hst_a", OwnerID: "usr_a", Name: "A", Transport: "ssh", Hostname: "a.example.test", Port: 22}); err != nil {
		t.Fatal(err)
	}
	dataStore.Close()
	db, err := sql.Open("sqlite", filepath.Join(dir, "herdrx.db"))
	if err != nil {
		t.Fatal(err)
	}
	for _, query := range []string{
		`DROP TABLE host_hibernation`,
		`CREATE TABLE host_hibernation (
  host_id TEXT PRIMARY KEY REFERENCES hosts(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0,
  idle_minutes INTEGER NOT NULL DEFAULT 60 CHECK(idle_minutes > 0),
  allow_unknown_launcher INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
)`,
		`INSERT INTO host_hibernation VALUES('hst_a',1,30,0,'2026-11-20T00:00:00Z')`,
	} {
		if _, err := db.Exec(query); err != nil {
			t.Fatal(err)
		}
	}
	db.Close()
	dataStore, err = Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer dataStore.Close()
	settings, err := dataStore.HibernationSettings(ctx, "usr_a", "hst_a")
	if err != nil || !settings.Enabled || settings.IdleMinutes != 30 || settings.CollabHours != DefaultHibernateCollabHours {
		t.Fatalf("settings = %+v, %v", settings, err)
	}
}

// Rows from before pane_label and prefill_prompt keep working, and so does a binary from then: it names its columns and leaves both to the default.
func TestAgentHibernationsSavedBeforePaneLabelAndPrefill(t *testing.T) {
	dir := t.TempDir()
	dataStore, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if err := dataStore.CreateUser(ctx, User{ID: "usr_a", Email: "a@example.test", PasswordHash: "hash", DisplayName: "A", Role: "user"}); err != nil {
		t.Fatal(err)
	}
	if err := dataStore.CreateHost(ctx, Host{ID: "hst_a", OwnerID: "usr_a", Name: "A", Transport: "ssh", Hostname: "a.example.test", Port: 22}); err != nil {
		t.Fatal(err)
	}
	dataStore.Close()
	db, err := sql.Open("sqlite", filepath.Join(dir, "herdrx.db"))
	if err != nil {
		t.Fatal(err)
	}
	for _, query := range []string{
		`ALTER TABLE agent_hibernations DROP COLUMN pane_label`,
		`ALTER TABLE agent_hibernations DROP COLUMN prefill_prompt`,
		`INSERT INTO agent_hibernations(host_id,pane_id,session_id,state,created_at,updated_at) VALUES('hst_a','w1:p1','sess-1','hibernated','2026-11-20T00:00:00Z','2026-11-20T00:00:00Z')`,
	} {
		if _, err := db.Exec(query); err != nil {
			t.Fatal(err)
		}
	}
	db.Close()
	dataStore, err = Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer dataStore.Close()
	if row, err := dataStore.AgentHibernation(ctx, "hst_a", "w1:p1"); err != nil || row.SessionID != "sess-1" || row.PaneLabel != "" || row.PrefillPrompt != "" {
		t.Fatalf("row = %+v, %v", row, err)
	}
	if _, err := dataStore.db.ExecContext(ctx, `INSERT INTO agent_hibernations(host_id,pane_id,terminal_id,workspace_id,tab_id,session_id,cwd,launcher,allow_bypass,permission_mode,shell_prompt,name,title,agent_status,state_change_seq,claude_pid,state,error_code,created_at,updated_at)
VALUES('hst_a','w1:p2','','','','sess-2','','',0,'','','','','',0,0,'hibernated','','2026-11-21T00:00:00Z','2026-11-21T00:00:00Z')`); err != nil {
		t.Fatalf("an older binary's insert: %v", err)
	}
	if row, err := dataStore.AgentHibernation(ctx, "hst_a", "w1:p2"); err != nil || row.SessionID != "sess-2" || row.PaneLabel != "" || row.PrefillPrompt != "" {
		t.Fatalf("older binary's row = %+v, %v", row, err)
	}
}

func TestAgentHibernationRowsReplaceAndFollowTheHost(t *testing.T) {
	dataStore := hibernationStore(t)
	ctx := context.Background()
	row := AgentHibernation{HostID: "hst_a", PaneID: "w1:p2", TerminalID: "term_1", WorkspaceID: "w1", TabID: "w1:t2", SessionID: "sess-1", CWD: "/srv/proj",
		Launcher: "xcc", AllowBypass: true, PermissionMode: "acceptEdits", ShellPrompt: "c0ffee", PrefillPrompt: "beef", PaneLabel: "Login fix", Name: "claude", Title: "Fix login", AgentStatus: "done", StateChangeSeq: 12, ClaudePID: 4242, State: HibernationHibernating}
	if err := dataStore.PutAgentHibernation(ctx, row); err != nil {
		t.Fatal(err)
	}
	if err := dataStore.PutAgentHibernation(ctx, AgentHibernation{HostID: "hst_a", PaneID: "w1:p2", State: "asleep"}); err == nil {
		t.Fatal("an unknown state was saved")
	}
	rows, err := dataStore.AgentHibernations(ctx, "hst_a")
	got := rows["w1:p2"]
	if err != nil || len(rows) != 1 || got.TerminalID != "term_1" || got.Launcher != "xcc" || !got.AllowBypass || got.PermissionMode != "acceptEdits" || got.ShellPrompt != "c0ffee" || got.PrefillPrompt != "beef" ||
		got.PaneLabel != "Login fix" || got.Title != "Fix login" || got.StateChangeSeq != 12 || got.ClaudePID != 4242 || got.State != HibernationHibernating || got.CreatedAt.IsZero() {
		t.Fatalf("rows = %+v, %v", rows, err)
	}
	if one, err := dataStore.AgentHibernation(ctx, "hst_a", "w1:p2"); err != nil || one.SessionID != "sess-1" || one.CWD != "/srv/proj" {
		t.Fatalf("row = %+v, %v", one, err)
	}
	if _, err := dataStore.AgentHibernation(ctx, "hst_a", "w1:p9"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("missing row: %v", err)
	}
	created := got.CreatedAt
	row.State, row.ErrorCode = HibernationFailed, "exit_timeout"
	if err := dataStore.PutAgentHibernation(ctx, row); err != nil {
		t.Fatal(err)
	}
	rows, _ = dataStore.AgentHibernations(ctx, "hst_a")
	if got = rows["w1:p2"]; got.State != HibernationFailed || got.ErrorCode != "exit_timeout" || !got.CreatedAt.Equal(created) {
		t.Fatalf("replaced = %+v", got)
	}
	if err := dataStore.DeleteAgentHibernation(ctx, "hst_a", "w1:p2"); err != nil {
		t.Fatal(err)
	}
	if rows, _ = dataStore.AgentHibernations(ctx, "hst_a"); len(rows) != 0 {
		t.Fatalf("deleted row stayed: %+v", rows)
	}
	if err := dataStore.PutAgentHibernation(ctx, row); err != nil {
		t.Fatal(err)
	}
	if err := dataStore.DeleteHost(ctx, "usr_a", "hst_a"); err != nil {
		t.Fatal(err)
	}
	if rows, _ = dataStore.AgentHibernations(ctx, "hst_a"); len(rows) != 0 {
		t.Fatalf("deleted host kept rows: %+v", rows)
	}
}

func TestKeepAwakeIsOwnerScopedAndPruned(t *testing.T) {
	dataStore := hibernationStore(t)
	ctx := context.Background()
	if err := dataStore.SetKeepAwake(ctx, "usr_b", "hst_a", "w1:p1", true); !errors.Is(err, ErrNotFound) {
		t.Fatalf("other tenant marked a pane: %v", err)
	}
	for _, paneID := range []string{"w1:p1", "w1:p2"} {
		if err := dataStore.SetKeepAwake(ctx, "usr_a", "hst_a", paneID, true); err != nil {
			t.Fatal(err)
		}
	}
	// Marking twice is the same as once.
	if err := dataStore.SetKeepAwake(ctx, "usr_a", "hst_a", "w1:p1", true); err != nil {
		t.Fatal(err)
	}
	panes, err := dataStore.KeepAwakePanes(ctx, "hst_a")
	if err != nil || len(panes) != 2 || !panes["w1:p1"] {
		t.Fatalf("panes = %v, %v", panes, err)
	}
	if err := dataStore.SetKeepAwake(ctx, "usr_a", "hst_a", "w1:p1", false); err != nil {
		t.Fatal(err)
	}
	if err := dataStore.PruneKeepAwake(ctx, "hst_a", map[string]bool{"w1:p3": true}); err != nil {
		t.Fatal(err)
	}
	if panes, _ = dataStore.KeepAwakePanes(ctx, "hst_a"); len(panes) != 0 {
		t.Fatalf("panes = %v", panes)
	}
}

func TestAuditSessionsByPIDLooksBackOnlyOverThatHostAndAction(t *testing.T) {
	dataStore := hibernationStore(t)
	ctx := context.Background()
	for _, entry := range []struct{ host, action, details string }{
		{"hst_a", "agent.hibernate", `{"session_id":"sess-old","claude_pid":4242}`},
		{"hst_a", "agent.hibernate", `{"session_id":"sess-1","claude_pid":4242,"result":"failed"}`},
		{"hst_a", "agent.hibernate", `{"session_id":"sess-1","claude_pid":4242,"result":"hibernated"}`},
		{"hst_a", "agent.hibernate", `{"session_id":"sess-other-pid","claude_pid":4243}`},
		{"hst_a", "agent.hibernate", `not json`},
		{"hst_a", "agent.wake", `{"session_id":"sess-wake","claude_pid":4242}`},
		{"hst_b", "agent.hibernate", `{"session_id":"sess-other-host","claude_pid":4242}`},
	} {
		dataStore.Audit(ctx, "usr_a", entry.action, "host", entry.host, "", entry.details)
	}
	old := time.Now().Add(-48 * time.Hour).UTC().Format(timeFormat)
	if _, err := dataStore.db.Exec(`UPDATE audit_log SET created_at=? WHERE details LIKE '%sess-old%'`, old); err != nil {
		t.Fatal(err)
	}
	since := time.Now().Add(-24 * time.Hour)
	if sessions, err := dataStore.AuditSessionsByPID(ctx, "hst_a", "agent.hibernate", 4242, since); err != nil || !slices.Equal(sessions, []string{"sess-1"}) {
		t.Fatalf("sessions = %q, %v", sessions, err)
	}
	dataStore.Audit(ctx, "usr_a", "agent.hibernate", "host", "hst_a", "", `{"session_id":"sess-2","claude_pid":4242}`)
	if sessions, err := dataStore.AuditSessionsByPID(ctx, "hst_a", "agent.hibernate", 4242, since); err != nil || !slices.Equal(sessions, []string{"sess-2", "sess-1"}) {
		t.Fatalf("sessions = %q, %v", sessions, err)
	}
	if sessions, err := dataStore.AuditSessionsByPID(ctx, "hst_a", "agent.hibernate", 4242, since.Add(-48*time.Hour)); err != nil || len(sessions) != 3 {
		t.Fatalf("longer look-back = %q, %v", sessions, err)
	}
}
