//go:build linux || darwin

package herdr

import (
	"context"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"sync/atomic"
	"testing"
	"time"

	"github.com/riba2534/herdrx/internal/testpaths"
)

// 新建会话和在新标签页恢复都靠 pane.rename 给新 pane 起名。
func TestPaneRenameOverEachTransport(t *testing.T) {
	dir := testpaths.ShortTempDir(t)
	t.Setenv("XDG_CONFIG_HOME", dir)
	socket := filepath.Join(dir, "herdr", "herdr.sock")
	if err := os.Mkdir(filepath.Dir(socket), 0o700); err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	var supported atomic.Bool
	renamed := make(chan map[string]any, 1)
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go func() {
				defer conn.Close()
				var request struct {
					Method string         `json:"method"`
					Params map[string]any `json:"params"`
				}
				if json.NewDecoder(conn).Decode(&request) != nil {
					return
				}
				if request.Method != "pane.rename" || !supported.Load() {
					_ = json.NewEncoder(conn).Encode(map[string]any{"id": "herdrx", "error": map[string]any{"code": "unknown_method", "message": request.Method}})
					return
				}
				renamed <- request.Params
				_ = json.NewEncoder(conn).Encode(map[string]any{"id": "herdrx", "result": map[string]any{}})
			}()
		}
	}()
	endpoints := map[string]Endpoint{
		"local":   &LocalEndpoint{SocketPath: socket},
		"ssh":     dialLauncherEndpoint(t, "ssh"),
		"tailcat": dialLauncherEndpoint(t, "tailcat"),
	}
	params := map[string]any{"pane_id": "w1:p1", "label": "整理 文档"}
	for name, endpoint := range endpoints {
		t.Run(name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			supported.Store(true)
			if _, err := endpoint.Call(ctx, "pane.rename", params); err != nil {
				t.Fatal(err)
			}
			if got := <-renamed; !reflect.DeepEqual(got, params) {
				t.Fatalf("Herdr got %v", got)
			}
			// 不认识 pane.rename 的 Herdr：错误原样回到调用方，由调用方降级。
			supported.Store(false)
			if _, err := endpoint.Call(ctx, "pane.rename", params); !IsUnsupportedError(err) {
				t.Fatalf("err %v", err)
			}
		})
	}
}
