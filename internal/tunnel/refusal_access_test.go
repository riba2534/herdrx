package tunnel

import (
	"io"
	"testing"

	"github.com/riba2534/herdrx/internal/agent"
	"golang.org/x/crypto/ssh"
)

// refusalNotice runs command, expects the daemon to refuse it, and returns
// what the daemon wrote to stderr: the workbench reads it the same way.
func refusalNotice(t *testing.T, client *ssh.Client, command string) []byte {
	t.Helper()
	session, err := client.NewSession()
	if err != nil {
		t.Fatal(err)
	}
	defer session.Close()
	stderr, err := session.StderrPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := session.Start(command); err == nil || err.Error() != "ssh: command "+command+" failed" {
		t.Fatalf("%s: start %v, want a refusal", command, err)
	}
	notice, _ := io.ReadAll(stderr)
	return notice
}

// The workbench tells an older daemon from a connection the daemon no longer
// accepts by the notice the formal endpoint writes; these are its real ones.
func TestPermanentRefusalsAreClassified(t *testing.T) {
	_, _, dial := permanentSSHFixture(t, false)
	prepared, err := dial()
	if err != nil {
		t.Fatal(err)
	}
	defer prepared.Close()
	if notice := refusalNotice(t, prepared, agent.FileCommand); agent.ClassifyRefusal(notice) != agent.RefusedAccess {
		t.Fatalf("prepared: %q", notice)
	}

	_, store, dial := permanentSSHFixture(t, true)
	active, err := dial()
	if err != nil {
		t.Fatal(err)
	}
	defer active.Close()
	if notice := refusalNotice(t, active, "herdrx-from-the-future"); agent.ClassifyRefusal(notice) != agent.RefusedCommand {
		t.Fatalf("unknown command: %q", notice)
	}
	for name, change := range map[string]func(*agent.Config){
		"newer epoch": func(cfg *agent.Config) { cfg.Binding.Epoch++ },
		"revoked":     func(cfg *agent.Config) { cfg.Revoked = true },
	} {
		store.mu.Lock()
		saved := store.cfg
		change(&store.cfg)
		store.mu.Unlock()
		if notice := refusalNotice(t, active, agent.DirsCommand); agent.ClassifyRefusal(notice) != agent.RefusedAccess {
			t.Fatalf("%s: %q", name, notice)
		}
		store.mu.Lock()
		store.cfg = saved
		store.mu.Unlock()
	}
}
