package tunnel

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/riba2534/herdrx/internal/agent"
	"github.com/riba2534/herdrx/internal/dirlist"
)

// The permanent Tailcat daemon has its own dispatcher: herdrx-dirs must be
// served there too, with the request on stdin.
func TestPermanentDirsCommandListsSubdirectories(t *testing.T) {
	home, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for _, dir := range []string{"alpha", "beta"} {
		if err := os.Mkdir(filepath.Join(home, dir), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(home, "file.txt"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)

	_, _, dial := permanentSSHFixture(t, false)
	prepared, err := dial()
	if err != nil {
		t.Fatal(err)
	}
	defer prepared.Close()
	if stdout, _, _, err := runPermanentExec(t, prepared, agent.DirsCommand); err == nil || stdout != "" {
		t.Fatal("prepared connection listed directories")
	}

	_, _, dial = permanentSSHFixture(t, true)
	active, err := dial()
	if err != nil {
		t.Fatal(err)
	}
	defer active.Close()
	if _, _, _, err := runPermanentExec(t, active, agent.DirsCommand+" /etc"); err == nil {
		t.Fatal("active daemon accepted a path argument")
	}
	session, err := active.NewSession()
	if err != nil {
		t.Fatal(err)
	}
	defer session.Close()
	var stdout bytes.Buffer
	session.Stdin, session.Stdout = strings.NewReader(`{"path":"~"}`), &stdout
	if err := session.Run(agent.DirsCommand); err != nil {
		t.Fatalf("run: %v", err)
	}
	var listing dirlist.Listing
	if err := json.Unmarshal(stdout.Bytes(), &listing); err != nil {
		t.Fatalf("decode %q: %v", stdout.String(), err)
	}
	want := dirlist.Listing{Path: home, Home: home, Entries: []dirlist.Entry{{Name: "alpha"}, {Name: "beta"}}}
	if !reflect.DeepEqual(listing, want) {
		t.Fatalf("listing %+v", listing)
	}
}
