//go:build linux || darwin

package herdr

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/riba2534/herdrx/internal/fileview"
)

func TestFileOverEachTransport(t *testing.T) {
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 is not installed")
	}
	home, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	content := "# 标题 <b>&\n"
	if err := os.WriteFile(filepath.Join(home, "notes.md"), []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	endpoints := map[string]FileEndpoint{
		"local":   &LocalEndpoint{},
		"ssh":     dialLauncherEndpoint(t, "ssh"),
		"tailcat": dialLauncherEndpoint(t, "tailcat"),
	}
	for name, endpoint := range endpoints {
		t.Run(name, func(t *testing.T) {
			result, err := endpoint.File(context.Background(), fileview.Request{Path: "~/notes.md"})
			want := fileview.Result{Supported: true, File: fileview.File{Path: filepath.Join(home, "notes.md"), Size: int64(len(content)), Content: content}}
			if err != nil || result != want {
				t.Fatalf("result %+v err %v", result, err)
			}
			missing, err := endpoint.File(context.Background(), fileview.Request{Path: home + "/nope.md"})
			if err != nil || missing != (fileview.Result{Supported: true, File: fileview.File{Error: "not_found"}}) {
				t.Fatalf("missing %+v err %v", missing, err)
			}
		})
	}
}

func TestFileWithoutPython(t *testing.T) {
	endpoint := dialLauncherEndpoint(t, "ssh")
	t.Setenv("PATH", t.TempDir())
	result, err := endpoint.File(context.Background(), fileview.Request{Path: "~/notes.md"})
	if err != nil || result != fileview.Unsupported(fileview.ReasonPythonUnavailable) {
		t.Fatalf("result %+v err %v", result, err)
	}
}
