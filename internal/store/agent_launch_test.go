package store

import (
	"context"
	"errors"
	"testing"
)

func TestAgentLaunchFollowsTheHost(t *testing.T) {
	dataStore, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer dataStore.Close()
	ctx := context.Background()
	if err := dataStore.CreateUser(ctx, User{ID: "usr_a", Email: "a@example.test", PasswordHash: "hash", DisplayName: "A", Role: "user"}); err != nil {
		t.Fatal(err)
	}
	if err := dataStore.CreateHost(ctx, Host{ID: "hst_a", OwnerID: "usr_a", Name: "A", Transport: "ssh", Hostname: "a.example.test", Port: 22}); err != nil {
		t.Fatal(err)
	}
	if _, err := dataStore.AgentLaunch(ctx, "hst_a", "sess-1"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("missing launch: %v", err)
	}
	if err := dataStore.RecordAgentLaunch(ctx, AgentLaunch{HostID: "hst_a", SessionID: "sess-1", PaneID: "w1:p2", TerminalID: "term_1", Launcher: "xcc", Bypass: true, AllowBypass: true}); err != nil {
		t.Fatal(err)
	}
	launch, err := dataStore.AgentLaunch(ctx, "hst_a", "sess-1")
	if err != nil || launch.PaneID != "w1:p2" || launch.TerminalID != "term_1" || launch.Launcher != "xcc" || !launch.Bypass || !launch.AllowBypass || launch.CreatedAt.IsZero() {
		t.Fatalf("launch = %+v, %v", launch, err)
	}
	// A session resumed in another terminal takes over the record.
	if err := dataStore.RecordAgentLaunch(ctx, AgentLaunch{HostID: "hst_a", SessionID: "sess-1", PaneID: "w2:p1", TerminalID: "term_2", Launcher: "claude"}); err != nil {
		t.Fatal(err)
	}
	if launch, err = dataStore.AgentLaunch(ctx, "hst_a", "sess-1"); err != nil || launch.PaneID != "w2:p1" || launch.TerminalID != "term_2" || launch.Launcher != "claude" || launch.Bypass || launch.AllowBypass {
		t.Fatalf("resumed launch = %+v, %v", launch, err)
	}
	if err := dataStore.RecordAgentLaunch(ctx, AgentLaunch{HostID: "hst_404", SessionID: "sess-2", PaneID: "w1:p2", Launcher: "xcc"}); err == nil {
		t.Fatal("a launch was recorded for a missing host")
	}
	if err := dataStore.DeleteHost(ctx, "usr_a", "hst_a"); err != nil {
		t.Fatal(err)
	}
	if _, err := dataStore.AgentLaunch(ctx, "hst_a", "sess-1"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("deleted host kept its launches: %v", err)
	}
}
