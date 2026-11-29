//go:build linux || darwin

package herdr

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/riba2534/herdrx/internal/dirlist"
)

func TestDirectoriesOverEachTransport(t *testing.T) {
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 is not installed")
	}
	home, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for _, dir := range []string{"alpha", "beta/inner", ".hidden"} {
		if err := os.MkdirAll(filepath.Join(home, dir), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(home, "file.txt"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	endpoints := map[string]DirectoryEndpoint{
		"local":   &LocalEndpoint{},
		"ssh":     dialLauncherEndpoint(t, "ssh"),
		"tailcat": dialLauncherEndpoint(t, "tailcat"),
	}
	for name, endpoint := range endpoints {
		t.Run(name, func(t *testing.T) {
			result, err := endpoint.Directories(context.Background(), dirlist.Request{Path: "~"})
			want := dirlist.Result{Supported: true, Listing: dirlist.Listing{Path: home, Home: home, Entries: []dirlist.Entry{{Name: "alpha"}, {Name: "beta"}}}}
			if err != nil || !reflect.DeepEqual(result, want) {
				t.Fatalf("result %+v err %v", result, err)
			}
			missing, err := endpoint.Directories(context.Background(), dirlist.Request{Path: home + "/nope"})
			if err != nil || !missing.Supported || missing.Error != "not_found" {
				t.Fatalf("missing %+v err %v", missing, err)
			}
		})
	}
}

func TestDirectoriesWithoutPython(t *testing.T) {
	endpoint := dialLauncherEndpoint(t, "ssh")
	t.Setenv("PATH", t.TempDir())
	result, err := endpoint.Directories(context.Background(), dirlist.Request{})
	if err != nil || result.Supported || result.Reason != dirlist.ReasonPythonUnavailable {
		t.Fatalf("result %+v err %v", result, err)
	}
}

func TestDirectoriesOverANoisyLoginShell(t *testing.T) {
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 is not installed")
	}
	home, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(home, "proj"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	result, err := dialFakeSSH(t, "ssh", noisyLoginShell).Directories(context.Background(), dirlist.Request{Path: "~"})
	want := dirlist.Result{Supported: true, Listing: dirlist.Listing{Path: home, Home: home, Entries: []dirlist.Entry{{Name: "proj"}}}}
	if err != nil || !reflect.DeepEqual(result, want) {
		t.Fatalf("result %+v err %v", result, err)
	}
}
