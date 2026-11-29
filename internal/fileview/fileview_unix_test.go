//go:build unix

package fileview

import (
	"bytes"
	"encoding/json"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/riba2534/herdrx/internal/dirlist"
	"github.com/riba2534/herdrx/internal/testpaths"
)

// readSoon fails the test when a read does not return: an open that waits for
// a FIFO writer would otherwise hang the whole run.
func readSoon(t *testing.T, path string) File {
	t.Helper()
	done := make(chan File, 1)
	go func() { done <- Read(Request{Path: path}) }()
	select {
	case file := <-done:
		return file
	case <-time.After(3 * time.Second):
		t.Fatalf("%s: read blocked", path)
		return File{}
	}
}

// unblockFIFO opens the write end once at cleanup, so a reader stuck in open
// can finish.
func unblockFIFO(t *testing.T, path string) {
	t.Cleanup(func() {
		if writer, err := os.OpenFile(path, os.O_WRONLY|syscall.O_NONBLOCK, 0); err == nil {
			_ = writer.Close()
		}
	})
}

// A socket cannot be opened at all and a FIFO without read permission cannot
// be opened by its owner either: both are refused by their type, before any
// open, in Go and in python alike.
func TestReadChecksTheTypeBeforeOpening(t *testing.T) {
	home := testpaths.ShortTempDir(t)
	socket := filepath.Join(home, "s")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	paths := []string{socket}
	if os.Geteuid() != 0 {
		locked := filepath.Join(home, "locked")
		if err := syscall.Mkfifo(locked, 0o000); err != nil {
			t.Fatal(err)
		}
		unblockFIFO(t, locked)
		paths = append(paths, locked)
	}
	_, python := exec.LookPath("python3")
	for _, path := range paths {
		if file := readSoon(t, path); file != (File{Error: "not_file"}) {
			t.Fatalf("%s: %+v", path, file)
		}
		if python == nil {
			if file := runPython(t, []byte(`{"path":"`+path+`"}`)); file != (File{Error: "not_file"}) {
				t.Fatalf("python %s: %+v", path, file)
			}
		}
	}
}

// A regular file can be swapped for a FIFO between the type check and the
// open. The open must not wait for a writer, and the fstat after it must
// still refuse what was opened.
func TestReadRefusesAFIFOSwappedInAfterTheCheck(t *testing.T) {
	home := tree(t)
	target := filepath.Join(home, "notes.md")
	pipe := filepath.Join(home, "fifo")
	unblockFIFO(t, pipe)
	swapBeforeOpen(t, target, pipe)
	if file := readSoon(t, target); file != (File{Error: "not_file"}) {
		t.Fatalf("file %+v", file)
	}
}

func swapBeforeOpen(t *testing.T, target, replacement string) {
	t.Helper()
	beforeOpen = func(path string) {
		if path == target {
			_ = os.Remove(target)
			_ = os.Symlink(replacement, target)
		}
	}
	t.Cleanup(func() { beforeOpen = nil })
}

// pythonSwap wraps the python reader so that os.stat swaps target for a
// symlink to replacement right after checking it, as beforeOpen does for Read.
// The script prints the framed reply on stdout and on stderr whether the
// process ended with a controlling terminal.
const pythonSwap = `import os, sys
_target, _replacement = os.environ["SWAP_TARGET"], os.environ.get("SWAP_TO", "")
if _replacement == "pty":
    _master, _slave = os.openpty()
    _replacement = os.ttyname(_slave)
    os.close(_slave)
_stat = os.stat
def _swap(path, *args, **kwargs):
    info = _stat(path, *args, **kwargs)
    if path == _target:
        os.unlink(_target)
        os.symlink(_replacement, _target)
    return info
os.stat = _swap
def _ctty():
    try:
        os.close(os.open("/dev/tty", os.O_RDONLY | os.O_NOCTTY))
        return "ctty"
    except OSError:
        return "no-ctty"
_before = _ctty()
`

const pythonCTTY = `
sys.stderr.write(_before + " " + _ctty())
`

func runPythonSwap(t *testing.T, target, replacement string, attr *syscall.SysProcAttr) (File, string) {
	t.Helper()
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 is not installed")
	}
	command := exec.Command("python3", "-I", "-B", "-c", pythonSwap+pythonReader+pythonCTTY)
	command.Env = append(os.Environ(), "SWAP_TARGET="+target, "SWAP_TO="+replacement)
	command.Stdin = strings.NewReader(`{"path":"` + target + `"}`)
	command.SysProcAttr = attr
	var stdout, stderr bytes.Buffer
	command.Stdout, command.Stderr = &stdout, &stderr
	done := make(chan error, 1)
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	go func() { done <- command.Wait() }()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("python reader: %v %s", err, stderr.String())
		}
	case <-time.After(5 * time.Second):
		_ = command.Process.Kill()
		<-done
		t.Fatal("python reader blocked")
	}
	reply, ok := dirlist.Unframe(stdout.Bytes())
	if !ok {
		t.Fatalf("unframed reply %q", stdout.String())
	}
	var file File
	if err := json.Unmarshal(reply, &file); err != nil {
		t.Fatal(err)
	}
	return file, stderr.String()
}

func TestPythonReaderRefusesAFIFOSwappedInAfterTheCheck(t *testing.T) {
	home := tree(t)
	pipe := filepath.Join(home, "fifo")
	unblockFIFO(t, pipe)
	if file, _ := runPythonSwap(t, filepath.Join(home, "notes.md"), pipe, nil); file != (File{Error: "not_file"}) {
		t.Fatalf("file %+v", file)
	}
}
