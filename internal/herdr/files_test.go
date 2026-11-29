package herdr

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/riba2534/herdrx/internal/dirlist"
	"github.com/riba2534/herdrx/internal/fileview"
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
