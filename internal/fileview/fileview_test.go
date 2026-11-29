package fileview

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/riba2534/herdrx/internal/dirlist"
)

const notes = "# 标题\n\n正文 <b>&\n"

// tree builds a home with text, binary and oversized files, a directory, a
// FIFO, an unreadable file and a symlink.
func tree(t *testing.T) string {
	t.Helper()
	home, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	write := func(name string, data []byte, mode os.FileMode) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(home, name), data, mode); err != nil {
			t.Fatal(err)
		}
	}
	write("notes.md", []byte(notes), 0o600)
	write("nul.txt", []byte("a\x00b"), 0o600)
	write("latin1.txt", []byte("caf\xe9"), 0o600)
	write("exact.txt", bytes.Repeat([]byte("a"), MaxContent), 0o600)
	// The limit falls inside the first character of 中文.
	write("big.txt", append(bytes.Repeat([]byte("a"), MaxContent-1), "中文"...), 0o600)
	write("secret.txt", []byte("x"), 0o000)
	if err := os.Mkdir(filepath.Join(home, "dir"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Mkfifo(filepath.Join(home, "fifo"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(home, "notes.md"), filepath.Join(home, "link.md")); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	return home
}

func TestReadReturnsText(t *testing.T) {
	home := tree(t)
	want := File{Path: filepath.Join(home, "notes.md"), Size: int64(len(notes)), Content: notes}
	if file := Read(Request{Path: "~/notes.md"}); file != want {
		t.Fatalf("file %+v", file)
	}
	// A path through a symlink comes back resolved.
	if file := Read(Request{Path: home + "/link.md"}); file != want {
		t.Fatalf("link %+v", file)
	}
	if file := Read(Request{Path: "~/exact.txt"}); file.Error != "" || file.Truncated || len(file.Content) != MaxContent {
		t.Fatalf("exact size: error %q truncated %v length %d", file.Error, file.Truncated, len(file.Content))
	}
}

func TestReadTruncatesOnACharacterBoundary(t *testing.T) {
	tree(t)
	file := Read(Request{Path: "~/big.txt"})
	if file.Error != "" || !file.Truncated || file.Size != MaxContent-1+int64(len("中文")) {
		t.Fatalf("error %q truncated %v size %d", file.Error, file.Truncated, file.Size)
	}
	if file.Content != strings.Repeat("a", MaxContent-1) {
		t.Fatalf("content ends with %q", file.Content[max(0, len(file.Content)-8):])
	}
}

func TestReadClassifiesFailures(t *testing.T) {
	home := tree(t)
	cases := map[string]string{
		home + "/missing.md": "not_found",
		home + "/notes.md/x": "not_found",
		home + "/dir":        "not_file",
		home + "/fifo":       "not_file",
		home + "/nul.txt":    "binary",
		home + "/latin1.txt": "binary",
		"~":                  "not_file",
		"":                   "bad_request",
		"relative.md":        "bad_request",
		"/tmp/a\nb.md":       "bad_request",
		"~user/a.md":         "bad_request",
	}
	if os.Geteuid() != 0 {
		cases[home+"/secret.txt"] = "denied"
	}
	for path, want := range cases {
		done := make(chan File, 1)
		go func() { done <- Read(Request{Path: path}) }()
		select {
		case file := <-done:
			if file != (File{Error: want}) {
				t.Fatalf("%q: %+v", path, file)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("%q: read blocked", path)
		}
	}
	t.Setenv("HOME", "relative")
	if file := Read(Request{Path: "~/notes.md"}); file.Error != "home_unavailable" {
		t.Fatalf("no home: %+v", file)
	}
}

func TestFoundDropsWhatAPreviewCannotHold(t *testing.T) {
	if result := Found(File{Path: "/srv/a.md", Size: 1, Content: "x"}); !result.Supported || result.Content != "x" {
		t.Fatalf("result %+v", result)
	}
	if result := Found(File{Path: "relative.md", Content: "x"}); result.File != (File{Error: "read_failed"}) {
		t.Fatalf("relative path %+v", result)
	}
	if result := Found(File{Path: "/srv/a.md", Error: "whatever", Content: "x"}); result.File != (File{Error: "read_failed"}) {
		t.Fatalf("unknown error %+v", result)
	}
	if result := Found(File{Path: "/srv/a.md", Size: 3, Error: "binary", Content: "x"}); result.File != (File{Error: "binary"}) {
		t.Fatalf("binary %+v", result)
	}
}

func runPython(t *testing.T, raw []byte) File {
	t.Helper()
	command := exec.Command("/bin/sh", "-c", SSHCommand)
	command.Stdin = bytes.NewReader(raw)
	output, err := command.Output()
	if err != nil {
		t.Fatalf("python reader: %v", err)
	}
	reply, ok := dirlist.Unframe(output)
	if !ok {
		t.Fatalf("unframed reply %.200q", output)
	}
	var file File
	if err := json.Unmarshal(reply, &file); err != nil {
		t.Fatalf("decode %.200q: %v", output, err)
	}
	return file
}

func TestPythonReaderMatchesServe(t *testing.T) {
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 is not installed")
	}
	// The reader must leave the home as it was: Apple's python3 would otherwise cache bytecode under ~/Library.
	home := tree(t)
	requests := []string{
		``, `{}`, `null`, `{"path":"~"}`, `{"path":"~/notes.md"}`, `{"path":"~/link.md"}`,
		`{"path":"` + home + `/exact.txt"}`, `{"path":"` + home + `/big.txt"}`, `{"path":"` + home + `/missing.md"}`,
		`{"path":"` + home + `/notes.md/x"}`, `{"path":"` + home + `/dir"}`, `{"path":"` + home + `/fifo"}`,
		`{"path":"` + home + `/nul.txt"}`, `{"path":"` + home + `/latin1.txt"}`,
		`{"path":"relative.md"}`, `{"path":7}`, `[1]`, `not json`, `{"path":"~/` + strings.Repeat("a", MaxRequest) + `"}`,
	}
	if os.Geteuid() != 0 {
		requests = append(requests, `{"path":"~/secret.txt"}`)
	}
	for _, raw := range requests {
		want, got := Serve([]byte(raw)), runPython(t, []byte(raw))
		if !reflect.DeepEqual(want, got) {
			t.Fatalf("request %.60q\n go     %.200v\n python %.200v", raw, want, got)
		}
	}
}

func TestSSHCommandIsOneQuotedWord(t *testing.T) {
	inner, ok := strings.CutPrefix(SSHCommand, "python3 -I -B -c '")
	if !ok || !strings.HasSuffix(inner, "'") || strings.ContainsAny(strings.TrimSuffix(inner, "'"), "'$`\\") {
		t.Fatal("the base64 command carries shell syntax")
	}
}

// The reader runs in the remote home with the user's environment. Neither a
// module there nor PYTHONPATH may replace the standard library it imports.
func TestPythonReaderIgnoresPlantedModules(t *testing.T) {
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 is not installed")
	}
	home := tree(t)
	for _, name := range []string{"base64.py", "json.py", "codecs.py"} {
		if err := os.WriteFile(filepath.Join(home, name), []byte("raise SystemExit(42)\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	command := exec.Command("/bin/sh", "-c", SSHCommand)
	command.Dir = home
	command.Env = append(os.Environ(), "PYTHONPATH="+home)
	command.Stdin = strings.NewReader(`{"path":"~/notes.md"}`)
	output, err := command.Output()
	if err != nil {
		t.Fatalf("python reader: %v", err)
	}
	reply, ok := dirlist.Unframe(output)
	var file File
	if !ok || json.Unmarshal(reply, &file) != nil || file.Content != notes {
		t.Fatalf("reply %q", output)
	}
}
