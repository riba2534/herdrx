package agentcli

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/riba2534/herdrx/internal/agent"
)

const wakeTestSession = "4720c859-4662-4415-ad2d-8cb5e4ff2ecc"

func wakeTestEnv(t *testing.T) Environment {
	t.Helper()
	return Environment{HomeDir: t.TempDir(), RuntimeDir: shortTempDir(t)}
}

// writeClaudeSession 像 Claude 一样写会话信息；live 时 socket 真的在听，进程号是测试进程自己。
func writeClaudeSession(t *testing.T, env Environment, sessionID string, live bool) string {
	t.Helper()
	dir := filepath.Join(env.HomeDir, ".claude", "sessions")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	socketPath := filepath.Join(shortTempDir(t), "31337.sock")
	if live {
		_, socketPath = listenShortUnix(t, shortTempDir(t), "4242.sock")
	}
	data, _ := json.Marshal(map[string]any{"pid": os.Getpid(), "sessionId": sessionID, "messagingSocketPath": socketPath, "status": "idle"})
	if err := os.WriteFile(filepath.Join(dir, filepath.Base(socketPath)+".json"), data, 0o600); err != nil {
		t.Fatal(err)
	}
	return socketPath
}

// serveWakeIPC 扮演受控端的 /wake：用 reply 答复，返回的函数列出收到的请求。
func serveWakeIPC(t *testing.T, env Environment, reply func(agent.WakeRequest) agent.WakeReply) func() []agent.WakeRequest {
	t.Helper()
	var mu sync.Mutex
	var requests []agent.WakeRequest
	listener, _ := listenShortUnix(t, env.RuntimeDir, "control.sock")
	mux := http.NewServeMux()
	mux.HandleFunc("/wake", func(w http.ResponseWriter, r *http.Request) {
		var request agent.WakeRequest
		_ = json.NewDecoder(r.Body).Decode(&request)
		mu.Lock()
		requests = append(requests, request)
		answer := reply(request)
		mu.Unlock()
		_ = json.NewEncoder(w).Encode(answer)
	})
	server := &http.Server{Handler: mux}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close() })
	return func() []agent.WakeRequest {
		mu.Lock()
		defer mu.Unlock()
		return append([]agent.WakeRequest(nil), requests...)
	}
}

func runWakeCommand(env Environment, args ...string) (int, string, string) {
	var stdout, stderr bytes.Buffer
	code := Run(append([]string{"wake"}, args...), &stdout, &stderr, env)
	return code, stdout.String(), stderr.String()
}

func TestWakePrintsTheAddressOfASessionThatIsRunning(t *testing.T) {
	env := wakeTestEnv(t)
	socketPath := writeClaudeSession(t, env, wakeTestSession, true)
	for _, target := range []string{wakeTestSession, strings.ToUpper(wakeTestSession), "uds:" + socketPath} {
		if code, stdout, stderr := runWakeCommand(env, target); code != 0 || stdout != "uds:"+socketPath+"\n" {
			t.Fatalf("%s: %d %q %q", target, code, stdout, stderr)
		}
	}
}

func TestWakeAsksTheWorkbenchAndPrintsTheNewAddress(t *testing.T) {
	env := wakeTestEnv(t)
	oldPath := writeClaudeSession(t, env, wakeTestSession, false)
	var newPath string
	requests := serveWakeIPC(t, env, func(agent.WakeRequest) agent.WakeReply {
		newPath = writeClaudeSession(t, env, wakeTestSession, true)
		return agent.WakeReply{SessionID: wakeTestSession}
	})
	code, stdout, stderr := runWakeCommand(env, "uds:"+oldPath)
	if got := requests(); len(got) != 1 || got[0] != (agent.WakeRequest{PID: 31337}) {
		t.Fatalf("requests %+v", got)
	}
	if code != 0 || stdout != "uds:"+newPath+"\n" {
		t.Fatalf("%d %q %q", code, stdout, stderr)
	}
}

func TestWakeReportsTheWorkbenchRefusalWithoutWaiting(t *testing.T) {
	env := wakeTestEnv(t)
	serveWakeIPC(t, env, func(agent.WakeRequest) agent.WakeReply {
		return agent.WakeReply{Code: "not_hibernated", Message: "工作台在这台主机上没有这个会话的休眠记录，请确认会话编号或地址"}
	})
	started := time.Now()
	code, stdout, stderr := runWakeCommand(env, wakeTestSession)
	if code != 1 || stdout != "" || !strings.Contains(stderr, "没有这个会话的休眠记录") {
		t.Fatalf("%d %q %q", code, stdout, stderr)
	}
	if elapsed := time.Since(started); elapsed > wakeSocketWait/2 {
		t.Fatalf("took %v", elapsed)
	}
}

func TestWakeOfAnOldAddressWhoseSessionWasWokenElsewhere(t *testing.T) {
	env := wakeTestEnv(t)
	oldPath := writeClaudeSession(t, env, wakeTestSession, false)
	serveWakeIPC(t, env, func(agent.WakeRequest) agent.WakeReply {
		return agent.WakeReply{SessionID: wakeTestSession, Code: "awake"}
	})
	started := time.Now()
	if code, stdout, stderr := runWakeCommand(env, "uds:"+oldPath); code != 1 || stdout != "" || !strings.Contains(stderr, wakeTestSession) || !strings.Contains(stderr, "HerdRx 网页") {
		t.Fatalf("not running: %d %q %q", code, stdout, stderr)
	}
	if elapsed := time.Since(started); elapsed > wakeSocketWait/2 {
		t.Fatalf("took %v", elapsed)
	}
	newPath := writeClaudeSession(t, env, wakeTestSession, true)
	if code, stdout, stderr := runWakeCommand(env, "uds:"+oldPath); code != 0 || stdout != "uds:"+newPath+"\n" {
		t.Fatalf("running: %d %q %q", code, stdout, stderr)
	}
}

func TestWakeRejectsATargetItCannotName(t *testing.T) {
	env := wakeTestEnv(t)
	for _, args := range [][]string{{}, {"login-fix"}, {"uds:/tmp/example.sock"}, {wakeTestSession, "extra"}} {
		if code, stdout, _ := runWakeCommand(env, args...); code != 2 || stdout != "" {
			t.Fatalf("%q: %d %q", args, code, stdout)
		}
	}
}

func TestWakeIPCWithoutAWorkbenchConnection(t *testing.T) {
	server := &IPCServer{}
	for body, want := range map[string]int{
		`{"session_id":"` + wakeTestSession + `"}`: http.StatusOK,
		`{}`: http.StatusBadRequest,
		`{"session_id":"` + wakeTestSession + `","pid":4242}`: http.StatusBadRequest,
	} {
		recorder := httptest.NewRecorder()
		server.handleWake(recorder, httptest.NewRequest(http.MethodPost, "/wake", strings.NewReader(body)))
		if recorder.Code != want {
			t.Fatalf("%s: status %d", body, recorder.Code)
		}
		if want != http.StatusOK {
			continue
		}
		var reply agent.WakeReply
		if err := json.Unmarshal(recorder.Body.Bytes(), &reply); err != nil || reply.Code != "no_workbench" || !strings.Contains(reply.Message, "HerdRx 网页") {
			t.Fatalf("reply %+v, %v", reply, err)
		}
	}
}
