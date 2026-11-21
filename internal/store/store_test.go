package store

import (
	"context"
	"errors"
	"testing"
	"time"
)

func TestDeleteEnrolledTailcatHostRemovesItsCredential(t *testing.T) {
	dataStore, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer dataStore.Close()
	ctx := context.Background()
	if err := dataStore.CreateUser(ctx, User{ID: "usr_a", Email: "a@example.test", PasswordHash: "hash", DisplayName: "A", Role: "user"}); err != nil {
		t.Fatal(err)
	}
	enroll := func(task, credential, agent string) {
		t.Helper()
		if err := dataStore.CreateEnrollmentStart(ctx, EnrollmentTask{ID: task, OwnerID: "usr_a", AgentID: agent, CredentialID: credential, Phase: "pending", ClaimToken: "claim-" + task},
			Credential{ID: credential, OwnerID: "usr_a", Kind: "tailcat", Ciphertext: []byte("sealed")}); err != nil {
			t.Fatal(err)
		}
	}
	enroll("task_host", "cred_host", "agent_host")
	if err := dataStore.SavePrepared(ctx, "usr_a", "task_host", "claim-task_host", "binding", "challenge", []byte("addr"), time.Now().Add(time.Hour), []byte("sealed")); err != nil {
		t.Fatal(err)
	}
	if err := dataStore.MarkCommitting(ctx, "usr_a", "task_host", "claim-task_host"); err != nil {
		t.Fatal(err)
	}
	host := Host{ID: "hst_tailcat", OwnerID: "usr_a", Name: "Tailcat", Transport: "tailcat", Port: 22, AuthMethod: "tailcat", CredentialID: "cred_host", RootSSHFingerprint: "fp"}
	if err := dataStore.FinalizeActive(ctx, "usr_a", "task_host", "claim-task_host", host, []byte("sealed")); err != nil {
		t.Fatal(err)
	}
	enroll("task_other", "cred_other", "agent_other")

	if err := dataStore.DeleteHost(ctx, "usr_a", host.ID); err != nil {
		t.Fatalf("delete enrolled host: %v", err)
	}
	if _, err := dataStore.HostByID(ctx, "usr_a", host.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("host survived: %v", err)
	}
	if _, err := dataStore.CredentialByID(ctx, "usr_a", "cred_host"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("credential left without a host: %v", err)
	}
	if _, err := dataStore.EnrollmentByID(ctx, "usr_a", "task_host"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("enrollment of the deleted host survived: %v", err)
	}
	if task, err := dataStore.EnrollmentByID(ctx, "usr_a", "task_other"); err != nil || task.Phase != "pending" {
		t.Fatalf("unrelated enrollment changed: %+v %v", task, err)
	}
	if _, err := dataStore.CredentialByID(ctx, "usr_a", "cred_other"); err != nil {
		t.Fatalf("unrelated credential removed: %v", err)
	}
}

func TestHostQueriesAreTenantScoped(t *testing.T) {
	dataStore, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer dataStore.Close()
	ctx := context.Background()
	for _, user := range []User{
		{ID: "usr_a", Email: "a@example.test", PasswordHash: "hash", DisplayName: "A", Role: "admin"},
		{ID: "usr_b", Email: "b@example.test", PasswordHash: "hash", DisplayName: "B", Role: "user"},
	} {
		if err := dataStore.CreateUser(ctx, user); err != nil {
			t.Fatal(err)
		}
	}
	if err := dataStore.CreateHost(ctx, Host{ID: "hst_a", OwnerID: "usr_a", Name: "A", Transport: "local", Port: 22}); err != nil {
		t.Fatal(err)
	}
	if _, err := dataStore.HostByID(ctx, "usr_b", "hst_a"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("other tenant accessed host: %v", err)
	}
	hosts, err := dataStore.ListHosts(ctx, "usr_b")
	if err != nil || len(hosts) != 0 {
		t.Fatalf("other tenant listed hosts: %#v, %v", hosts, err)
	}
	for _, transport := range []string{"local", "ssh", "tailcat"} {
		id := "hst_" + transport
		original := Host{ID: id, OwnerID: "usr_a", Name: "Original", Transport: transport, Hostname: "example.test", Port: 2222, Username: "tester", SessionName: "work", HostKey: "known-host-key", TailcatAddr: "tailcat-address"}
		if transport == "ssh" {
			original.ProxyJump = "jump@bastion.example:22"
		}
		if err := dataStore.CreateHost(ctx, original); err != nil {
			t.Fatal(err)
		}
		before, _ := dataStore.HostByID(ctx, "usr_a", id)
		if transport == "ssh" && before.ProxyJump != "jump@bastion.example:22" {
			t.Fatalf("proxy_jump not persisted: %+v", before)
		}
		if _, err := dataStore.RenameHost(ctx, "usr_b", id, "Intruder"); !errors.Is(err, ErrNotFound) {
			t.Fatalf("other tenant renamed host: %v", err)
		}
		renamed, err := dataStore.RenameHost(ctx, "usr_a", id, "新名称")
		if err != nil || renamed.Name != "新名称" {
			t.Fatalf("rename failed: %v", err)
		}
		before.Name = renamed.Name
		before.UpdatedAt = renamed.UpdatedAt
		if before != renamed {
			t.Fatalf("renaming changed connection settings: before=%+v after=%+v", before, renamed)
		}
		persisted, _ := dataStore.HostByID(ctx, "usr_a", id)
		if persisted.Name != renamed.Name {
			t.Fatal("new name was not persisted")
		}
	}
}
