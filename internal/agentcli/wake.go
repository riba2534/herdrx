package agentcli

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/riba2534/herdrx/internal/agent"
)

// herdrx wake：请工作台唤醒本机一个休眠的 Claude 会话，打印它新的 uds 地址，供其他会话发消息。
// 只有 Tailcat 受控端能把请求转给工作台。

const (
	wakeSocketWait   = 10 * time.Second  // 唤醒后等 Claude 写出新 uds 地址的上限
	wakeRelayTimeout = 100 * time.Second // 长于工作台整个唤醒的预算
)

var (
	wakeSessionID  = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	wakeSocketName = regexp.MustCompile(`^([0-9]+)\.sock$`) // Claude 的 socket 以进程号命名
)

// claudeSession 是 Claude 写在 ~/.claude/sessions/<pid>.json 的会话信息，只用这三个字段。
type claudeSession struct {
	PID        int    `json:"pid"`
	SessionID  string `json:"sessionId"`
	SocketPath string `json:"messagingSocketPath"`
}

// handleWake 把唤醒请求交给登记过的工作台连接，原样回传工作台的答复。
func (s *IPCServer) handleWake(w http.ResponseWriter, r *http.Request) {
	if err := s.checkConfigPathHeader(r); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var request agent.WakeRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 4<<10)).Decode(&request); err != nil || (request.SessionID == "") == (request.PID <= 0) {
		http.Error(w, "invalid wake request", http.StatusBadRequest)
		return
	}
	reply, err := s.wake.Wake(r.Context(), request)
	if errors.Is(err, agent.ErrNoWakeConnection) {
		reply = agent.WakeReply{Code: "no_workbench", Message: "工作台现在没有连着这台主机，或它的版本不支持唤醒。请在 HerdRx 网页上唤醒"}
	} else if err != nil {
		reply = agent.WakeReply{Code: "relay_failed", Message: "没有收到工作台的答复，不确定唤醒了没有，不会自动重试。请在 HerdRx 网页上查看"}
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(reply)
}

func runWake(args []string, stdout, stderr io.Writer, env Environment) int {
	fs := flag.NewFlagSet("wake", flag.ContinueOnError)
	fs.SetOutput(stderr)
	runtimeDir := fs.String("runtime-dir", "", "path to runtime dir")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if fs.NArg() != 1 {
		fmt.Fprintln(stderr, "usage: herdrx wake <会话编号 | uds:地址>")
		return 2
	}
	if *runtimeDir != "" {
		env.RuntimeDir = *runtimeDir
	}
	var request agent.WakeRequest
	var matches func(claudeSession) bool
	if socketPath, ok := strings.CutPrefix(fs.Arg(0), "uds:"); ok {
		name := wakeSocketName.FindStringSubmatch(filepath.Base(socketPath))
		if name == nil {
			fmt.Fprintln(stderr, "认不出这个 uds 地址，请改用会话编号")
			return 2
		}
		request.PID, _ = strconv.Atoi(name[1])
		matches = func(session claudeSession) bool { return session.SocketPath == socketPath }
	} else if sessionID := strings.ToLower(fs.Arg(0)); wakeSessionID.MatchString(sessionID) {
		request.SessionID = sessionID
		matches = func(session claudeSession) bool { return session.SessionID == sessionID }
	} else {
		fmt.Fprintln(stderr, "usage: herdrx wake <会话编号 | uds:地址>")
		return 2
	}
	sessionsDir := filepath.Join(env.HomeDir, ".claude", "sessions")
	if session, ok := liveClaudeSession(sessionsDir, matches); ok {
		fmt.Fprintln(stdout, "uds:"+session.SocketPath)
		return 0
	}
	ctx, cancel := context.WithTimeout(context.Background(), wakeRelayTimeout)
	defer cancel()
	var reply agent.WakeReply
	if err := clientCallIPCContext(ctx, filepath.Join(env.RuntimeDir, "control.sock"), http.MethodPost, "/wake", "", request, &reply); err != nil {
		fmt.Fprintf(stderr, "无法经受控端唤醒（%v）。请确认受控端服务在运行、版本支持唤醒，或在 HerdRx 网页上唤醒\n", err)
		return 1
	}
	woken := func(session claudeSession) bool { return session.SessionID == reply.SessionID }
	if reply.Code == "awake" {
		// 会话早已在别处唤醒，换了地址；不在运行就是已经退出，不用等。
		if session, ok := liveClaudeSession(sessionsDir, woken); ok {
			fmt.Fprintln(stdout, "uds:"+session.SocketPath)
			return 0
		}
		fmt.Fprintf(stderr, "这个地址原来属于会话 %s，它没有休眠，本机也没有找到它在运行，可能已经退出。请在 HerdRx 网页上查看\n", reply.SessionID)
		return 1
	}
	if reply.Code != "" {
		fmt.Fprintln(stderr, reply.Message)
		return 1
	}
	deadline := time.Now().Add(wakeSocketWait)
	for {
		if session, ok := liveClaudeSession(sessionsDir, woken); ok {
			fmt.Fprintln(stdout, "uds:"+session.SocketPath)
			return 0
		}
		if time.Now().After(deadline) {
			break
		}
		time.Sleep(200 * time.Millisecond)
	}
	fmt.Fprintf(stderr, "会话 %s 已唤醒，但 %d 秒内没有等到它的 uds 地址。稍后执行 herdrx wake %s 查看\n", reply.SessionID, int(wakeSocketWait/time.Second), reply.SessionID)
	return 1
}

// liveClaudeSession 找本机还在运行、uds 地址还在的 Claude 会话。
func liveClaudeSession(dir string, matches func(claudeSession) bool) (claudeSession, bool) {
	paths, _ := filepath.Glob(filepath.Join(dir, "*.json"))
	for _, path := range paths {
		data, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		var session claudeSession
		if json.Unmarshal(data, &session) != nil || session.PID <= 0 || session.SocketPath == "" || !matches(session) {
			continue
		}
		if info, err := os.Stat(session.SocketPath); err != nil || info.Mode()&os.ModeSocket == 0 {
			continue
		}
		if err := syscall.Kill(session.PID, 0); err != nil && !errors.Is(err, syscall.EPERM) {
			continue
		}
		return session, true
	}
	return claudeSession{}, false
}
