package herdr

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/riba2534/herdrx/internal/store"
)

func TestClaudeLogReadsFromOffset(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	cwd := "/srv/project"
	lines := []string{claudeUser("u-1", cwd, "first"), claudeUser("u-2", cwd, "second")}
	writeLines(t, claudeSessionPath(home, cwd, "sess-1"), lines)
	whole, err := os.ReadFile(claudeSessionPath(home, cwd, "sess-1"))
	if err != nil {
		t.Fatal(err)
	}
	endpoints := map[string]ClaudeLogEndpoint{
		"local":   &LocalEndpoint{},
		"tailcat": &SSHEndpoint{host: store.Host{Transport: "tailcat"}, client: &tailcatLiveTransport{}},
	}
	for name, endpoint := range endpoints {
		chunk, err := endpoint.ClaudeLog(context.Background(), cwd, "sess-1", 0)
		if err != nil || string(chunk.Data) != string(whole) || chunk.Size != int64(len(whole)) || chunk.Identity == "" {
			t.Fatalf("%s: whole = %+v %v", name, chunk, err)
		}
		offset := int64(len(lines[0]) + 1)
		chunk, err = endpoint.ClaudeLog(context.Background(), cwd, "sess-1", offset)
		if err != nil || string(chunk.Data) != string(whole[offset:]) {
			t.Fatalf("%s: tail = %q %v", name, chunk.Data, err)
		}
		chunk, err = endpoint.ClaudeLog(context.Background(), cwd, "sess-1", int64(len(whole)))
		if err != nil || len(chunk.Data) != 0 || chunk.Size != int64(len(whole)) {
			t.Fatalf("%s: end = %+v %v", name, chunk, err)
		}
		if _, err := endpoint.ClaudeLog(context.Background(), cwd, "sess-2", 0); !errors.Is(err, ErrClaudeLogMissing) {
			t.Fatalf("%s: missing session err = %v", name, err)
		}
		if _, err := endpoint.ClaudeLog(context.Background(), "/srv/other", "sess-1", 0); !errors.Is(err, ErrClaudeLogMissing) {
			t.Fatalf("%s: other cwd err = %v", name, err)
		}
		for _, session := range []string{"../sess-1", ".hidden", ""} {
			if _, err := endpoint.ClaudeLog(context.Background(), cwd, session, 0); err == nil || errors.Is(err, ErrClaudeLogMissing) {
				t.Fatalf("%s: session %q err = %v", name, session, err)
			}
		}
	}
}

func TestClaudeLogMatchesTheOtherHomeSpelling(t *testing.T) {
	base := t.TempDir()
	real := filepath.Join(base, "real-home")
	if err := os.MkdirAll(real, 0o700); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(base, "home-link")
	if err := os.Symlink(real, link); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	resolved, err := filepath.EvalSymlinks(link)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", link)
	writeLines(t, claudeSessionPath(real, resolved+"/proj", "sess-real"), []string{claudeUser("u-1", resolved+"/proj", "真实写法")})
	endpoint := &SSHEndpoint{host: store.Host{Transport: "tailcat"}, client: &tailcatLiveTransport{}}
	if chunk, err := endpoint.ClaudeLog(context.Background(), link+"/proj", "sess-real", 0); err != nil || len(chunk.Data) == 0 {
		t.Fatalf("chunk = %+v %v", chunk, err)
	}
}
