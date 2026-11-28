package agent

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/riba2534/herdrx/internal/fileview"
)

func TestFileCommandIsAnExactInternalCommand(t *testing.T) {
	spec, err := ParseCommand(FileCommand)
	if err != nil || spec.Internal != "file" || len(spec.Args) != 0 {
		t.Fatalf("spec=%+v err=%v", spec, err)
	}
	if command, err := ExecutableCommand(spec, "/opt/herdr"); err == nil || command != nil {
		t.Fatal("the file spec became a command")
	}
}

func TestSSHServerServesFile(t *testing.T) {
	home, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	content := "# 标题 <b>&\n"
	if err := os.WriteFile(filepath.Join(home, "notes.md"), []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	_, server, clientConfig, _, _ := setupTestSSH(t, true, false)
	client, err := dialLocalTCP(t, server, clientConfig)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()

	session, err := client.NewSession()
	if err != nil {
		t.Fatal(err)
	}
	defer session.Close()
	var stdout bytes.Buffer
	session.Stdin, session.Stdout = strings.NewReader(`{"path":"~/notes.md"}`), &stdout
	if err := session.Run(FileCommand); err != nil {
		t.Fatalf("run: %v", err)
	}
	if !strings.Contains(stdout.String(), "<b>&") {
		t.Fatalf("reply escaped the text: %q", stdout.String())
	}
	var file fileview.File
	if err := json.Unmarshal(stdout.Bytes(), &file); err != nil {
		t.Fatalf("decode %q: %v", stdout.String(), err)
	}
	if want := (fileview.File{Path: filepath.Join(home, "notes.md"), Size: int64(len(content)), Content: content}); file != want {
		t.Fatalf("file %+v", file)
	}
	if result := runExec(t, client, FileCommand+" /etc/hosts"); result.err == nil {
		t.Fatalf("daemon accepted an argument: %+v", result)
	}
}

func TestSSHServerRefusesFileBeforePairing(t *testing.T) {
	_, server, clientConfig, _, _ := setupTestSSH(t, false, false)
	client, err := dialLocalTCP(t, server, clientConfig)
	if err != nil {
		t.Skipf("unpaired handshake rejected: %v", err)
	}
	defer client.Close()
	if result := runExec(t, client, FileCommand); result.err == nil || result.stdout != "" {
		t.Fatalf("unpaired agent read a file: %+v", result)
	}
}
