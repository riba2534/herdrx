package fileview

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	"github.com/creack/pty"
)

const cttyChild = "HERDRX_FILEVIEW_CTTY_CHILD"

func hasControllingTerminal() bool {
	tty, err := os.OpenFile("/dev/tty", os.O_RDONLY|syscall.O_NOCTTY, 0)
	if err != nil {
		return false
	}
	_ = tty.Close()
	return true
}

// A session leader without a controlling terminal takes the first terminal it
// opens without O_NOCTTY as its controlling one. The daemon runs that way, so
// a file swapped for a terminal after the type check must not become one. The
// check runs in a child process that leads a new session.
func TestReadDoesNotTakeAControllingTerminal(t *testing.T) {
	if os.Getenv(cttyChild) == "" {
		command := exec.Command(os.Args[0], "-test.run=^TestReadDoesNotTakeAControllingTerminal$", "-test.v")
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
	target := filepath.Join(t.TempDir(), "notes.md")
	if err := os.WriteFile(target, []byte(notes), 0o600); err != nil {
		t.Fatal(err)
	}
	swapBeforeOpen(t, target, name)
	if file := Read(Request{Path: target}); file != (File{Error: "not_file"}) {
		t.Fatalf("file %+v", file)
	}
	if hasControllingTerminal() {
		t.Fatal("the read made the terminal the controlling one")
	}
}

func TestPythonReaderDoesNotTakeAControllingTerminal(t *testing.T) {
	if _, err := os.Stat("/dev/ptmx"); err != nil {
		t.Skip("no pseudo-terminal")
	}
	target := filepath.Join(t.TempDir(), "notes.md")
	if err := os.WriteFile(target, []byte(notes), 0o600); err != nil {
		t.Fatal(err)
	}
	file, ctty := runPythonSwap(t, target, "pty", &syscall.SysProcAttr{Setsid: true})
	if file != (File{Error: "not_file"}) || ctty != "no-ctty no-ctty" {
		t.Fatalf("file %+v, terminal before and after: %q", file, ctty)
	}
}
