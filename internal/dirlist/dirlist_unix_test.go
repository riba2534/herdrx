//go:build unix

package dirlist

import (
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"syscall"
	"testing"
	"time"
)

// fifo makes a FIFO in the home and, at cleanup, opens its write end once so
// a reader stuck in open (the bug this guards against) can finish.
func fifo(t *testing.T, home string) string {
	t.Helper()
	path := filepath.Join(home, "pipe")
	if err := syscall.Mkfifo(path, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if writer, err := os.OpenFile(path, os.O_WRONLY|syscall.O_NONBLOCK, 0); err == nil {
			_ = writer.Close()
		}
	})
	return path
}

// A FIFO has no writer: opening it for reading without O_NONBLOCK would wait
// for one forever. The listing refuses it at once, as the python reader does.
func TestListRefusesAFIFOWithoutBlocking(t *testing.T) {
	home := tree(t)
	path := fifo(t, home)
	done := make(chan Listing, 1)
	go func() { done <- List(Request{Path: path}) }()
	select {
	case listing := <-done:
		if listing.Error != "not_directory" || listing.Path != "" || len(listing.Entries) != 0 {
			t.Fatalf("listing %+v", listing)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("listing a FIFO blocked")
	}
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 is not installed")
	}
	raw := []byte(`{"path":"` + path + `"}`)
	if want, got := Serve(raw), runPython(t, raw); !reflect.DeepEqual(want, got) {
		t.Fatalf("go %+v python %+v", want, got)
	}
}
