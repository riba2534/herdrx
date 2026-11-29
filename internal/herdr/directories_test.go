package herdr

import (
	"context"
	"reflect"
	"testing"

	"github.com/riba2534/herdrx/internal/dirlist"
)

func TestSSHDirectoriesPicksTheCommandForTheTransport(t *testing.T) {
	output := `{"path":"/srv","home":"/home/u","entries":[{"name":"proj"}]}`
	want := dirlist.Found(dirlist.Listing{Path: "/srv", Home: "/home/u", Entries: []dirlist.Entry{{Name: "proj"}}})
	for transport, command := range map[string]string{"ssh": dirlist.SSHCommand, "": dirlist.SSHCommand, "tailcat": dirlist.Command} {
		session := replied(output)
		if transport != "tailcat" {
			session = replied(framed(output))
		}
		result, err := launcherEndpoint(transport, session).Directories(context.Background(), dirlist.Request{Path: "/srv"})
		if err != nil || session.command != command || !reflect.DeepEqual(result, want) {
			t.Fatalf("%q: command %.40q result %+v err %v", transport, session.command, result, err)
		}
	}
	// Unframed output on a basic SSH host is a startup file talking, not the reader.
	result, err := launcherEndpoint("ssh", replied(output)).Directories(context.Background(), dirlist.Request{Path: "/srv"})
	if err != nil || !reflect.DeepEqual(result, dirlist.Unsupported(dirlist.ReasonReadFailed)) {
		t.Fatalf("unframed: %+v %v", result, err)
	}
}

func TestSSHDirectoriesClassifiesExitStatuses(t *testing.T) {
	for _, tc := range []struct {
		transport, status, reason string
	}{
		{"ssh", "127", dirlist.ReasonPythonUnavailable},
		{"tailcat", "127", dirlist.ReasonReadFailed},
		{"tailcat", "124", dirlist.ReasonTimeout},
		{"ssh", "124", dirlist.ReasonReadFailed},
		{"tailcat", "1", dirlist.ReasonReadFailed},
	} {
		result, err := launcherEndpoint(tc.transport, exited(t, tc.status)).Directories(context.Background(), dirlist.Request{})
		if err != nil || !reflect.DeepEqual(result, dirlist.Unsupported(tc.reason)) {
			t.Fatalf("%s exit %s: %+v %v", tc.transport, tc.status, result, err)
		}
	}
}
