package dirlist

import (
	"os"
	"os/exec"
	"strings"
	"syscall"
	"testing"

	"github.com/creack/pty"
)

const cttyChild = "HERDRX_DIRLIST_CTTY_CHILD"

func hasControllingTerminal() bool {
	tty, err := os.OpenFile("/dev/tty", os.O_RDONLY|syscall.O_NOCTTY, 0)
	if err != nil {
		return false
	}
	_ = tty.Close()
	return true
}

// Listing a device must not open it. A terminal is the visible case: a session
// leader without a controlling terminal, as the daemon runs, takes the first
// terminal it opens as its controlling one. The check runs in a child process
// that leads a new session.
func TestListDoesNotOpenATerminal(t *testing.T) {
	if os.Getenv(cttyChild) == "" {
		command := exec.Command(os.Args[0], "-test.run=^TestListDoesNotOpenATerminal$", "-test.v")
		command.Env = append(os.Environ(), cttyChild+"=1")
		command.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
		output, err := command.CombinedOutput()
		if strings.Contains(string(output), "--- SKIP") {
			t.Skipf("child skipped:\n%s", output)
		}
		if err != nil {
			t.Fatalf("child: %v\n%s", err, output)
		}
		return
	}
	master, slave, err := pty.Open()
	if err != nil {
		t.Skipf("no pseudo-terminal: %v", err)
	}
	defer master.Close()
	name := slave.Name()
	_ = slave.Close()
	if hasControllingTerminal() {
		t.Fatal("the child already has a controlling terminal")
	}
	if listing := List(Request{Path: name}); listing.Error != "not_directory" {
		t.Fatalf("listing %+v", listing)
	}
	if hasControllingTerminal() {
		t.Fatal("the listing opened the terminal")
	}
}
