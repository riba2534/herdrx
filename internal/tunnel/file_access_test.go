package tunnel

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/riba2534/herdrx/internal/agent"
	"github.com/riba2534/herdrx/internal/fileview"
)

// The permanent Tailcat daemon has its own dispatcher: herdrx-file must be
// served there too, and only to the formal credential.
func TestPermanentFileCommandReadsAFile(t *testing.T) {
	home, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, "notes.md"), []byte("# 标题\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)

	_, _, dial := permanentSSHFixture(t, false)
	prepared, err := dial()
	if err != nil {
		t.Fatal(err)
	}
	defer prepared.Close()
	if stdout, _, _, err := runPermanentExec(t, prepared, agent.FileCommand); err == nil || stdout != "" {
		t.Fatal("prepared connection read a file")
	}

	_, _, dial = permanentSSHFixture(t, true)
	active, err := dial()
	if err != nil {
		t.Fatal(err)
	}
	defer active.Close()
	if _, _, _, err := runPermanentExec(t, active, agent.FileCommand+" /etc/hosts"); err == nil {
		t.Fatal("active daemon accepted a path argument")
	}
	session, err := active.NewSession()
	if err != nil {
		t.Fatal(err)
	}
	defer session.Close()
	var stdout bytes.Buffer
	session.Stdin, session.Stdout = strings.NewReader(`{"path":"~/notes.md"}`), &stdout
	if err := session.Run(agent.FileCommand); err != nil {
		t.Fatalf("run: %v", err)
	}
	var file fileview.File
	if err := json.Unmarshal(stdout.Bytes(), &file); err != nil {
		t.Fatalf("decode %q: %v", stdout.String(), err)
	}
	if want := (fileview.File{Path: filepath.Join(home, "notes.md"), Size: int64(len("# 标题\n")), Content: "# 标题\n"}); file != want {
		t.Fatalf("file %+v", file)
	}
}
