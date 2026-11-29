//go:build unix

package tunnel

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/riba2534/herdrx/internal/agent"
	"github.com/riba2534/herdrx/internal/dirlist"
	"github.com/riba2534/herdrx/internal/fileview"
)

// The formal endpoint hands file, dirs and agents to agent.ServeRemoteRead,
// so they share its slots. Agent probes whose login shell waits for a release
// file hold every slot; a preview and a listing then wait for one and finish
// once the probes do.
func TestPermanentRemoteReadsShareTheReadLimit(t *testing.T) {
	dir := t.TempDir()
	home := filepath.Join(dir, "home")
	if err := os.Mkdir(home, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, "notes.md"), []byte("# 标题\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	shell := filepath.Join(dir, "shell")
	script := "#!/bin/sh\n: > \"$PROBE_DIR/started.$$\"\nwhile [ ! -e \"$PROBE_DIR/release\" ]; do sleep 0.02; done\n"
	if err := os.WriteFile(shell, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	t.Setenv("SHELL", shell)
	t.Setenv("PROBE_DIR", dir)
	release := func() { _ = os.WriteFile(filepath.Join(dir, "release"), nil, 0o600) }
	t.Cleanup(release)

	_, _, dial := permanentSSHFixture(t, true)
	client, err := dial()
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	run := func(command, stdin string) <-chan string {
		done := make(chan string, 1)
		go func() {
			session, err := client.NewSession()
			if err != nil {
				done <- "session: " + err.Error()
				return
			}
			defer session.Close()
			var stdout bytes.Buffer
			session.Stdin, session.Stdout = strings.NewReader(stdin), &stdout
			if err := session.Run(command); err != nil {
				done <- "run: " + err.Error()
				return
			}
			done <- stdout.String()
		}()
		return done
	}

	var probes []<-chan string
	for range 4 {
		probes = append(probes, run(agent.AgentsCommand, ""))
	}
	deadline := time.Now().Add(4 * time.Second)
	for {
		started, _ := filepath.Glob(filepath.Join(dir, "started.*"))
		if len(started) == 4 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("%d of 4 probes started", len(started))
		}
		time.Sleep(10 * time.Millisecond)
	}
	preview, listing := run(agent.FileCommand, `{"path":"~/notes.md"}`), run(agent.DirsCommand, `{"path":"~"}`)
	select {
	case output := <-preview:
		t.Fatalf("the preview ran beside four reads: %q", output)
	case output := <-listing:
		t.Fatalf("the listing ran beside four reads: %q", output)
	case <-time.After(300 * time.Millisecond):
	}
	release()
	var file fileview.File
	if output := <-preview; json.Unmarshal([]byte(output), &file) != nil || file.Content != "# 标题\n" {
		t.Fatalf("preview %q", output)
	}
	var directories dirlist.Listing
	if output := <-listing; json.Unmarshal([]byte(output), &directories) != nil || directories.Path != home {
		t.Fatalf("listing %q", output)
	}
	for _, probe := range probes {
		if output := <-probe; strings.HasPrefix(output, "run:") || strings.HasPrefix(output, "session:") {
			t.Fatalf("probe %q", output)
		}
	}
}
