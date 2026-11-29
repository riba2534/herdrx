package store

import (
	"context"
	"errors"
	"strings"
	"testing"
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

func TestAgentHibernationRowsReplaceAndFollowTheHost(t *testing.T) {
	dataStore := hibernationStore(t)
	ctx := context.Background()
	row := AgentHibernation{HostID: "hst_a", PaneID: "w1:p2", TerminalID: "term_1", WorkspaceID: "w1", TabID: "w1:t2", SessionID: "sess-1", CWD: "/srv/proj",
		Launcher: "xcc", AllowBypass: true, PermissionMode: "acceptEdits", ShellPrompt: "c0ffee", PaneLabel: "Login fix", Name: "claude", Title: "Fix login", AgentStatus: "done", StateChangeSeq: 12, State: HibernationHibernating}
	if err := dataStore.PutAgentHibernation(ctx, row); err != nil {
		t.Fatal(err)
	}
	if err := dataStore.PutAgentHibernation(ctx, AgentHibernation{HostID: "hst_a", PaneID: "w1:p2", State: "asleep"}); err == nil {
		t.Fatal("an unknown state was saved")
	}
	rows, err := dataStore.AgentHibernations(ctx, "hst_a")
	got := rows["w1:p2"]
	if err != nil || len(rows) != 1 || got.TerminalID != "term_1" || got.Launcher != "xcc" || !got.AllowBypass || got.PermissionMode != "acceptEdits" || got.ShellPrompt != "c0ffee" ||
		got.PaneLabel != "Login fix" || got.Title != "Fix login" || got.StateChangeSeq != 12 || got.State != HibernationHibernating || got.CreatedAt.IsZero() {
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

// The schema only grows: a database from the previous binary keeps working, and the version number stays.
func TestHibernationSchemaKeepsTheSchemaVersion(t *testing.T) {
	dir := t.TempDir()
	dataStore, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	var version int
	if err := dataStore.db.QueryRow("PRAGMA user_version").Scan(&version); err != nil || version != 3 {
		t.Fatalf("user_version = %d, %v", version, err)
	}
	for _, table := range []string{"host_hibernation", "agent_keep_awake"} {
		var count int
		if err := dataStore.db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?`, table).Scan(&count); err != nil || count != 0 {
			t.Fatalf("%s: %d, %v", table, count, err)
		}
	}
	dataStore.Close()
	if dataStore, err = Open(dir); err != nil {
		t.Fatalf("reopen: %v", err)
	}
	dataStore.Close()
}

// The hibernation dividers read one session's audit entries of a host; the index keeps that off a full scan.
func TestSessionAuditUsesTheTargetIndex(t *testing.T) {
	dataStore := hibernationStore(t)
	rows, err := dataStore.db.Query(`EXPLAIN QUERY PLAN SELECT id FROM audit_log WHERE target_type='host' AND target_id=? AND action IN (?,?)
AND json_valid(details) AND json_extract(details,'$.session_id')=? ORDER BY id DESC LIMIT 500`, "hst_a", "agent.hibernate", "agent.wake", "sess-1")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	plan := ""
	for rows.Next() {
		var id, parent, unused int
		var detail string
		if err := rows.Scan(&id, &parent, &unused, &detail); err != nil {
			t.Fatal(err)
		}
		plan += detail + "\n"
	}
	if !strings.Contains(plan, "audit_target_action") {
		t.Fatalf("plan:\n%s", plan)
	}
}
