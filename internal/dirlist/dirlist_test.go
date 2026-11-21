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
	var listing Listing
	if err := json.Unmarshal(output, &listing); err != nil {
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
	home := tree(t)
	// Apple's python3 caches bytecode under $HOME/Library, adding a directory to this fresh home.
	t.Setenv("PYTHONDONTWRITEBYTECODE", "1")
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
	inner := strings.TrimSuffix(strings.TrimPrefix(SSHCommand, "python3 -c '"), "'")
	if strings.ContainsAny(inner, "'$`\\") {
		t.Fatal("the base64 command carries shell syntax")
	}
}
