package herdr

import (
	"context"
	"errors"
	"fmt"
	"io"
	"strings"
	"testing"

	"github.com/riba2534/herdrx/internal/dirlist"
	"github.com/riba2534/herdrx/internal/fileview"
	"github.com/riba2534/herdrx/internal/launchers"
	"github.com/riba2534/herdrx/internal/store"
)

// framed is what the python reader prints on a basic SSH host, between what
// the login shell's startup files print.
func framed(reply string) string {
	return `zshenv {"path":"/etc/passwd","entries":[]}` + "\n" + dirlist.ReplyBegin + reply + dirlist.ReplyEnd + "logout {}\n"
}

func TestSSHFilePicksTheCommandForTheTransport(t *testing.T) {
	output := `{"path":"/srv/notes.md","size":3,"content":"abc"}`
	for transport, want := range map[string]string{"ssh": fileview.SSHCommand, "": fileview.SSHCommand, "tailcat": fileview.Command} {
		session := replied(output)
		if transport != "tailcat" {
			session = replied(framed(output))
		}
		result, err := launcherEndpoint(transport, session).File(context.Background(), fileview.Request{Path: "/srv/notes.md"})
		if err != nil || session.command != want {
			t.Fatalf("%q: command %.40q err %v", transport, session.command, err)
		}
		if result != fileview.Found(fileview.File{Path: "/srv/notes.md", Size: 3, Content: "abc"}) {
			t.Fatalf("%q: result %+v", transport, result)
		}
	}
	result, err := launcherEndpoint("future", replied("")).File(context.Background(), fileview.Request{Path: "/srv/notes.md"})
	if err != nil || result != fileview.Unsupported(fileview.ReasonUnsupportedAgent) {
		t.Fatalf("unknown transport: %+v %v", result, err)
	}
}

func TestSSHFileClassifiesFailures(t *testing.T) {
	cases := []struct {
		name      string
		transport string
		session   *launcherSession
		reason    string
	}{
		{"old daemon refuses the name", "tailcat", refused(errors.New("ssh: command herdrx-file failed")), fileview.ReasonUnsupportedAgent},
		{"ssh without python3", "ssh", exited(t, "127"), fileview.ReasonPythonUnavailable},
		{"daemon exit 127 is not python", "tailcat", exited(t, "127"), fileview.ReasonReadFailed},
		{"daemon gave up on the read", "tailcat", exited(t, "124"), fileview.ReasonTimeout},
		{"ssh exit 124 is not the daemon", "ssh", exited(t, "124"), fileview.ReasonReadFailed},
		{"ssh refused exec", "ssh", refused(errors.New("refused")), fileview.ReasonReadFailed},
		{"other exit status", "ssh", exited(t, "1"), fileview.ReasonReadFailed},
		{"not json", "ssh", replied(framed("not-json")), fileview.ReasonReadFailed},
		{"ssh reply without frames", "ssh", replied(`{"path":"/srv/notes.md","size":3,"content":"abc"}`), fileview.ReasonReadFailed},
		{"daemon reply in frames", "tailcat", replied(framed(`{"path":"/srv/notes.md","size":3,"content":"abc"}`)), fileview.ReasonReadFailed},
		{"oversized reply", "ssh", replied(strings.Repeat("x", fileview.MaxResponse+1)), fileview.ReasonReadFailed},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			result, err := launcherEndpoint(tc.transport, tc.session).File(context.Background(), fileview.Request{Path: "/srv/notes.md"})
			if err != nil || result != fileview.Unsupported(tc.reason) {
				t.Fatalf("result %+v err %v", result, err)
			}
		})
	}
}

// refusingSession is a Tailcat session whose exec request the daemon refused,
// leaving notice on stderr.
type refusingSession struct {
	launcherSession
	notice string
}

func (s *refusingSession) StderrPipe() (io.Reader, error) { return strings.NewReader(s.notice), nil }

func tailcatEndpoint(session sshSession) *SSHEndpoint {
	return &SSHEndpoint{host: store.Host{Transport: "tailcat"}, client: sessionTransport{session}}
}

// A refused request on Tailcat is an older daemon only when the daemon says
// it does not know the command; a connection it no longer accepts is revoked,
// and a request that got no answer at all is a broken transport, returned as
// an error so that the shared connection is dropped. The reasons are the same
// for every remote read.
func TestTailcatReadsTellRefusalsApart(t *testing.T) {
	reads := map[string]func(*SSHEndpoint) (string, error){
		fileview.Command: func(e *SSHEndpoint) (string, error) {
			result, err := e.File(context.Background(), fileview.Request{Path: "/srv/a.md"})
			return result.Reason, err
		},
		dirlist.Command: func(e *SSHEndpoint) (string, error) {
			result, err := e.Directories(context.Background(), dirlist.Request{})
			return result.Reason, err
		},
		launchers.AgentsDaemonCommand: func(e *SSHEndpoint) (string, error) {
			result, err := e.Agents(context.Background())
			return result.Reason, err
		},
		launchers.AgentCommand: func(e *SSHEndpoint) (string, error) {
			result, err := e.Launchers(context.Background())
			return result.Reason, err
		},
	}
	for command, read := range reads {
		refused := func(notice string) *refusingSession {
			return &refusingSession{launcherSession: launcherSession{startErr: fmt.Errorf("ssh: command %s failed", command)}, notice: notice}
		}
		for _, tc := range []struct {
			name, reason string
			session      sshSession
		}{
			{"older daemon", fileview.ReasonUnsupportedAgent, refused("command is not allowed\n")},
			{"legacy listener says nothing", fileview.ReasonUnsupportedAgent, refused("")},
			{"revoked or older epoch", fileview.ReasonRevoked, refused("connection epoch expired or agent revoked\n")},
			{"pairing credential", fileview.ReasonRevoked, refused("command prohibited before binding is active\n")},
		} {
			reason, err := read(tailcatEndpoint(tc.session))
			if err != nil || reason != tc.reason {
				t.Fatalf("%s, %s: reason %q err %v", command, tc.name, reason, err)
			}
		}
		reason, err := read(tailcatEndpoint(&launcherSession{startErr: io.EOF}))
		if !errors.Is(err, io.EOF) || reason != fileview.ReasonReadFailed {
			t.Fatalf("%s, broken transport: reason %q err %v", command, reason, err)
		}
	}
	// Basic SSH keeps its own classification: no daemon, no notice.
	result, err := launcherEndpoint("ssh", &launcherSession{startErr: errors.New("ssh: command x failed")}).File(context.Background(), fileview.Request{Path: "/srv/a.md"})
	if err != nil || result != fileview.Unsupported(fileview.ReasonReadFailed) {
		t.Fatalf("ssh: %+v %v", result, err)
	}
}
