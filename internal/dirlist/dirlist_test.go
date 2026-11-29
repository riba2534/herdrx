package dirlist

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

// tree builds a home with directories, a file, a hidden directory and
// symlinks to a directory and to a file.
func tree(t *testing.T) string {
	t.Helper()
	home, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for _, dir := range []string{"proj b", "proj a/src", ".hidden", "中文目录"} {
		if err := os.MkdirAll(filepath.Join(home, dir), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(home, "notes.txt"), []byte("secret file name"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(home, "proj a"), filepath.Join(home, "link")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(home, "notes.txt"), filepath.Join(home, "file-link")); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	return home
}

func names(listing Listing) []string {
	out := []string{}
	for _, entry := range listing.Entries {
		out = append(out, entry.Name)
	}
	return out
}

func TestListReturnsOnlyDirectories(t *testing.T) {
	home := tree(t)
	listing := List(Request{})
	if listing.Error != "" || listing.Path != home || listing.Home != home {
		t.Fatalf("listing %+v", listing)
	}
	if got := names(listing); !reflect.DeepEqual(got, []string{"link", "proj a", "proj b", "中文目录"}) {
		t.Fatalf("names %v", got)
	}
	if !listing.Entries[0].Link || listing.Entries[1].Link {
		t.Fatalf("link flags %+v", listing.Entries)
	}
	if got := names(List(Request{Path: "~", Hidden: true})); got[0] != ".hidden" {
		t.Fatalf("hidden %v", got)
	}
	// A path through a symlink comes back resolved.
	if listing := List(Request{Path: "~/link"}); listing.Path != filepath.Join(home, "proj a") || !reflect.DeepEqual(names(listing), []string{"src"}) {
		t.Fatalf("link listing %+v", listing)
	}
}

func TestListClassifiesFailures(t *testing.T) {
	home := tree(t)
	for path, want := range map[string]string{
		home + "/missing":   "not_found",
		home + "/notes.txt": "not_directory",
		"relative":          "bad_request",
		"/tmp/a\nb":         "bad_request",
		"~user":             "bad_request",
	} {
		if listing := List(Request{Path: path}); listing.Error != want || listing.Path != "" || len(listing.Entries) != 0 {
			t.Fatalf("%q: %+v", path, listing)
		}
	}
}

func TestFoundDropsWhatAListingCannotHold(t *testing.T) {
	result := Found(Listing{Path: "/srv", Home: "~", Entries: []Entry{{Name: "ok"}, {Name: "a/b"}, {Name: ".."}, {Name: "x\ny"}}})
	if !result.Supported || result.Home != "" || !reflect.DeepEqual(names(result.Listing), []string{"ok"}) {
		t.Fatalf("result %+v", result)
	}
	if result := Found(Listing{Path: "relative"}); result.Error != "read_failed" {
		t.Fatalf("relative path %+v", result)
	}
	if result := Found(Listing{Path: "/srv", Error: "whatever", Entries: []Entry{{Name: "x"}}}); result.Error != "read_failed" || result.Path != "" || len(result.Entries) != 0 {
		t.Fatalf("unknown error %+v", result)
	}
}

func runPython(t *testing.T, raw []byte) Listing {
	t.Helper()
	command := exec.Command("/bin/sh", "-c", SSHCommand)
	command.Stdin = bytes.NewReader(raw)
	output, err := command.Output()
	if err != nil {
		t.Fatalf("python reader: %v", err)
	}
	reply, ok := Unframe(output)
	if !ok {
		t.Fatalf("unframed reply %q", output)
	}
	var listing Listing
	if err := json.Unmarshal(reply, &listing); err != nil {
		t.Fatalf("decode %q: %v", output, err)
	}
	if listing.Entries == nil {
		listing.Entries = []Entry{}
	}
	return listing
}

func TestPythonReaderMatchesServe(t *testing.T) {
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 is not installed")
	}
	// The reader must leave the home as it was: Apple's python3 would otherwise cache bytecode under ~/Library.
	home := tree(t)
	requests := []string{
		``, `{}`, `null`, `{"path":"~"}`, `{"path":"~/link"}`, `{"path":"","hidden":true}`,
		`{"path":"` + home + `/proj a"}`, `{"path":"` + home + `/missing"}`, `{"path":"` + home + `/notes.txt"}`,
		`{"path":"relative"}`, `{"path":7}`, `{"hidden":"yes"}`, `[1]`, `not json`, `{"path":"~/` + strings.Repeat("a", MaxRequest) + `"}`,
	}
	for _, raw := range requests {
		want, got := Serve([]byte(raw)), runPython(t, []byte(raw))
		if !reflect.DeepEqual(want, got) {
			t.Fatalf("request %.60q\n go     %+v\n python %+v", raw, want, got)
		}
	}
}

func TestSSHCommandIsOneQuotedWord(t *testing.T) {
	inner, ok := strings.CutPrefix(SSHCommand, "python3 -I -B -c '")
	if !ok || !strings.HasSuffix(inner, "'") || strings.ContainsAny(strings.TrimSuffix(inner, "'"), "'$`\\") {
		t.Fatal("the base64 command carries shell syntax")
	}
}

// Startup files of the login shell print around the reader; only the framed
// reply counts, whatever the noise looks like.
func TestUnframeSkipsWhatTheShellPrinted(t *testing.T) {
	reply := `{"path":"/srv","home":"/home/u","entries":[]}`
	for _, output := range []string{
		ReplyBegin + reply + ReplyEnd,
		`welcome {"path":"/etc","entries":[{"name":"x"}]}` + "\n" + ReplyBegin + reply + ReplyEnd + "bye\n" + ReplyBegin + "{}" + ReplyEnd,
	} {
		if got, ok := Unframe([]byte(output)); !ok || string(got) != reply {
			t.Fatalf("%q: %q %v", output, got, ok)
		}
	}
	for _, output := range []string{reply, ReplyBegin + reply, reply + ReplyEnd, ReplyEnd + reply + ReplyBegin} {
		if got, ok := Unframe([]byte(output)); ok {
			t.Fatalf("%q: framed %q", output, got)
		}
	}
}

// The reader runs in the remote home with the user's environment. Neither a
// module there nor PYTHONPATH may replace the standard library it imports.
func TestPythonReaderIgnoresPlantedModules(t *testing.T) {
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 is not installed")
	}
	home := tree(t)
	planted := t.TempDir()
	for _, name := range []string{"base64.py", "json.py"} {
		if err := os.WriteFile(filepath.Join(planted, name), []byte("raise SystemExit(42)\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	for _, dir := range []string{home, planted} {
		command := exec.Command("/bin/sh", "-c", SSHCommand)
		command.Dir = dir
		command.Env = append(os.Environ(), "PYTHONPATH="+planted)
		command.Stdin = strings.NewReader(`{"path":"~"}`)
		output, err := command.Output()
		if err != nil {
			t.Fatalf("in %s: %v", dir, err)
		}
		if _, ok := Unframe(output); !ok {
			t.Fatalf("in %s: %q", dir, output)
		}
	}
}
