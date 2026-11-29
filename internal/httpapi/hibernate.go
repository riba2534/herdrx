package httpapi

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"path"
	"slices"
	"strings"
	"sync"
	"time"
	"uuid"

	"github.com/go-chi/chi/v5"
	"github.com/riba2534/herdrx/internal/herdr"
	"github.com/riba2534/herdrx/internal/hostruntime"
	"github.com/riba2534/herdrx/internal/screenparse"
	"github.com/riba2534/herdrx/internal/store"
)

// 手动休眠：用户在会话菜单或任务列表里点「休眠此会话」并确认后，核对画面、进程和会话记录，让这个 Claude
// /exit 退出、释放进程；pane 和 shell 都保留，会话编号、启动器名字和权限模式记进 agent_hibernations，之后在同一个
// shell 里用 `<启动器> --resume <会话>` 恢复。工作台不会自己休眠任何会话，也不看浏览器在不在。
//
// 只在核对过后输入一次 /exit 加回车，结果不确定不重按。行在 /exit 之前写下，
// 从那一刻起发往这个 pane 的 Claude 输入一律拦住，免得落进 shell。
// 前台进程的 argv 可能是 alias 展开后的完整命令（含网关地址和密钥），只在内存里解析启动参数，
// 不进数据库、日志、审计和错误信息。

const (
	// 拿到 pane 锁之后，从核对到确认 Claude 退出的预算。
	hibernationPaneBudget = 30 * time.Second
	// 连主机、读快照等读会话记录和持锁核对之外的余量。
	hibernationRequestSlack = 10 * time.Second
	// 对账一行记录的预算，含等锁。
	hibernationReconcileTimeout = 20 * time.Second
	// 休眠和恢复都在持锁的请求里、各自的预算内收尾；记录停在 hibernating 或 waking 超过这么久，是服务中途重启留下的。
	hibernationStale = 2 * time.Minute
	// 对账后没对上的 pane（读不到进程、锁被占着、Claude 还在退）这么久内不再查进程。
	hibernationRecheck = 30 * time.Second
)

// /exit 之后等前台回到 shell，Esc 之后等确认框消失；提示符行要这么久不变才算画完。只有测试会缩短这些值。
var (
	hibernationExitWait     = 15 * time.Second
	hibernationExitPoll     = 200 * time.Millisecond
	hibernationPromptSettle = 2 * time.Second
)

const hibernatedInputMessage = "这个会话已休眠，输入没有发出去，免得落进 shell。需要时可切到终端视图直接操作"

// hibernationTransitionMessage 是休眠或恢复进行中时终端输入被拦下的说明。
const hibernationTransitionMessage = "这个会话正在休眠或恢复，输入没有发出去，免得打断它。请几秒后再试"

// hibernationPaneClosed 是原来的终端已经不在的失败码：/exit 后 pane 跟着关掉（根进程不是交互 shell，如 `sh -c 'claude; exit'`），
// 或 pane 换了终端（Herdr 重启后恢复的和新开的分不清）。这种行留着给界面提示在新标签页恢复，直到用户恢复或忽略。
const hibernationPaneClosed = "pane_closed"

func hibernationKey(hostID, paneID string) string { return hostID + "\x00" + paneID }

// hibernationBlocksInput：除了 failed（Claude 多半还在），其余状态下 Claude 已经或正在离开 pane，Web UI 发的 Claude 输入要拦住。
func hibernationBlocksInput(state string) bool { return state != store.HibernationFailed }

// paneLockWait 是休眠、恢复、忽略和对账等 pane 锁的上限：等不到就回 pane_busy，请求不挂着。
const paneLockWait = time.Second

// lockPane 等 pane 锁最多 paneLockWait。
func (a *API) lockPane(ctx context.Context, hostID, paneID string) (func(), error) {
	lockCtx, cancel := context.WithTimeout(ctx, paneLockWait)
	defer cancel()
	return a.prompts.answers.lock(lockCtx, hostID+"\x00"+paneID)
}

// paneTransitions 记着正在休眠或恢复的 pane，按主机和 pane：从写下 hibernating、或恢复开始核对原来的终端，到这次请求收尾。
// Claude 正在离开或回到 pane，这时的终端按键、图片粘贴和 RPC 输入会落进 shell、混进记下的提示符，或和恢复命令拼在一起，一律拦住。
// 已休眠和恢复失败时终端照常可用：用户要能按 Esc、Ctrl+C 和粘贴。只在内存里，每次按键查它不碰数据库；
// 服务重启后中途停下的记录由对账收尾，不再拦输入。
type paneTransitions struct {
	mu    sync.Mutex
	panes map[string]int
}

// begin 记下 pane 开始休眠或恢复，返回的函数结束它，可以重复调用。
func (t *paneTransitions) begin(hostID, paneID string) func() {
	key := hibernationKey(hostID, paneID)
	t.mu.Lock()
	if t.panes == nil {
		t.panes = make(map[string]int)
	}
	t.panes[key]++
	t.mu.Unlock()
	var once sync.Once
	return func() {
		once.Do(func() {
			t.mu.Lock()
			defer t.mu.Unlock()
			if t.panes[key]--; t.panes[key] <= 0 {
				delete(t.panes, key)
			}
		})
	}
}

// active：pane 正在休眠或恢复，发往它的输入要拦住。
func (t *paneTransitions) active(hostID, paneID string) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.panes[hibernationKey(hostID, paneID)] > 0
}

// exitUnconfirmed：/exit 可能已经发出，只是没等到 Claude 退出；它之后才退的话，字会落进 shell。
func exitUnconfirmed(row store.AgentHibernation) bool {
	return row.State == store.HibernationFailed && row.ErrorCode != hibernationPaneClosed
}

// hibernationRefusals 是不能休眠的原因和给用户的说明，都是 409、什么都没有输入；前端原样显示说明。
var hibernationRefusals = map[string]string{
	"not_claude":              "这个终端里没有在运行 Claude，不需要休眠",
	"no_session":              "认不出这个 Claude 的会话编号，休眠后无法恢复。如需释放资源，请在终端里手动退出",
	"terminal_unknown":        "Herdr 没有报出这个终端的编号，恢复时无法确认还是原来的终端。如需释放资源，请在终端里手动退出",
	"session_changed":         "核对期间会话有了新动静，什么都没有输入。请确认 Claude 空闲后再试",
	"working":                 "Claude 正在工作，请等这一轮结束后再休眠",
	"dialog":                  "Claude 正在等你回答提问或确认，请先处理完再休眠",
	"draft":                   "Claude 的输入框里有还没发出的文字，请先发出或清空后再休眠",
	"background":              "Claude 还有后台任务在运行，休眠会结束它们。请等后台任务结束后再休眠",
	"agents":                  "Claude 还带着队友或后台 Agent，休眠后它们会失去联系。请等它们结束后再休眠",
	"mode_unknown":            "读不出 Claude 画面底部的权限模式，恢复后可能和现在不同。请切到终端视图确认画面底部显示着模式后再试，或在终端里手动退出",
	"not_child":               "这个 Claude 不是在 shell 里启动的，退出后终端会跟着关闭。如需释放资源，请在终端里手动退出",
	"launcher_unknown":        "这个会话不是从工作台新建的，工作台不知道该用哪个启动器恢复它。如需释放资源，请在终端里手动退出",
	"bypass_unrestorable":     "Claude 正处于免授权模式，但启动时没有允许切到免授权，恢复后回不到这个模式。请先切到其他模式再休眠",
	"mode_unrestorable":       "这个会话的启动参数带着免授权，恢复后会比现在的模式更宽。请先切到免授权模式再休眠，或在终端里手动退出",
	"collaborating":           "这个会话最近 24 小时内和其他 Claude 会话互发过消息，休眠后会收不到回信。请在协作结束后再休眠",
	"scheduled":               "这个会话排了还没触发的定时任务，休眠会错过它们。请等任务触发或删掉后再休眠",
	"log_missing":             "找不到这个会话的记录文件，休眠后无法恢复。如需释放资源，请在终端里手动退出",
	"log_unsupported":         "这台主机读不了 Claude 会话记录，无法确认休眠是否安全。如需释放资源，请在终端里手动退出",
	"log_scanning":            "会话记录较长，还没读完，什么都没有输入。请稍后再试，会接着读",
	"exit_blocked":            "输入 /exit 后 Claude 提示还有后台任务在运行，已按 Esc 取消，Claude 仍在运行。请等后台任务结束后再休眠",
	"already_hibernated":      "这个会话已经休眠，需要时点「恢复」",
	"pane_hibernating":        "这个会话正在休眠，请稍后刷新查看",
	"hibernation_unconfirmed": "这个会话上一次休眠或恢复还没有确认结果，什么都没有输入。请切到终端视图查看，稍后再试",
	"pane_busy":               "这个会话正在处理另一个操作，什么都没有输入，请稍后重试",
}

// hibernateReply 是一次手动休眠的响应和审计细节。
type hibernateReply struct {
	status  int
	body    any
	details map[string]any
}

func hibernateFailed(status int, paneID, sessionID, code, message string) hibernateReply {
	details := map[string]any{"pane_id": paneID, "result": code}
	if sessionID != "" {
		details["session_id"] = sessionID
	}
	return hibernateReply{status: status, body: apiError{Error: message, Code: code}, details: details}
}

func hibernateRefused(paneID, sessionID, code string) hibernateReply {
	return hibernateFailed(http.StatusConflict, paneID, sessionID, code, hibernationRefusals[code])
}

func hibernateCheckFailed(paneID, sessionID string) hibernateReply {
	return hibernateFailed(http.StatusBadGateway, paneID, sessionID, "check_failed", "没能核对这个会话，什么都没有输入，请重试")
}

// hibernateSession 是用户确认后的「休眠此会话」，一次只休眠这一个 pane。
func (a *API) hibernateSession(writer http.ResponseWriter, request *http.Request) {
	host, paneID, ok := a.paneTarget(writer, request)
	if !ok {
		return
	}
	// session_id 是页面上看到的会话编号；带了就要和 pane 里现在的会话一致。
	var input struct {
		SessionID string `json:"session_id"`
	}
	if err := decodeJSON(request, &input); err != nil {
		writeError(writer, http.StatusBadRequest, "invalid_request", "请求内容无效，请刷新页面后重试")
		return
	}
	// 要往终端里打字：不随浏览器断开截断，但随访问授权撤销停止。
	ctx, release, err := a.inputContext(request, host.ID, hibernationScanBudget+hibernationPaneBudget+hibernationRequestSlack)
	if err != nil {
		a.authenticationError(writer, err)
		return
	}
	defer release()
	reply := a.hibernatePane(ctx, host, paneID, input.SessionID)
	auditCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), sessionAuditTimeout)
	defer cancel()
	a.audit(request.WithContext(auditCtx), "agent.hibernate", "host", host.ID, reply.details)
	writeJSON(writer, reply.status, reply.body)
}

// hibernatePane 找到 pane 里的 Claude 会话，读过会话记录后持 pane 锁核对、让它退出。expected 是页面上看到的会话编号，为空时不核对。
func (a *API) hibernatePane(ctx context.Context, host store.Host, paneID, expected string) hibernateReply {
	endpoint, err := a.hosts.Open(ctx, host)
	if err != nil {
		return hibernateFailed(http.StatusBadGateway, paneID, "", "herdr_unavailable", "无法连接远程主机上的 Herdr，什么都没有输入："+hostruntime.DescribeError(err).Error())
	}
	defer endpoint.Close()
	snapshot, err := endpoint.Snapshot(ctx)
	if err != nil {
		return hibernateFailed(http.StatusBadGateway, paneID, "", "herdr_unavailable", "读取远程主机上的 Herdr 状态失败，什么都没有输入。请检查主机连接后重试")
	}
	pane, agent := hibernationTarget(snapshot, paneID)
	if pane == nil {
		return hibernateFailed(http.StatusNotFound, paneID, "", "pane_not_found", "这个终端已经不在了，请刷新工作台")
	}
	if agent == nil || agent.Agent != "claude" {
		return hibernateRefused(paneID, "", "not_claude")
	}
	sessionID := hibernationSessionID(*pane, *agent)
	if sessionID == "" {
		return hibernateRefused(paneID, "", "no_session")
	}
	if expected != "" && expected != sessionID {
		return hibernateFailed(http.StatusConflict, paneID, sessionID, "session_changed", "这个终端里已经换成了别的 Claude 会话，请刷新后重新选择")
	}
	// 读会话记录可能要好几秒，不能占着锁。
	if reply, refused := a.hibernationActivity(ctx, host.ID, endpoint, *pane, sessionID); refused {
		return reply
	}
	ctx, cancel := context.WithTimeout(ctx, hibernationPaneBudget)
	defer cancel()
	// 和带防护的发送、卡片作答、恢复共用一把锁：核对画面到输入 /exit 之间不能有别的输入插进来。
	unlock, err := a.lockPane(ctx, host.ID, paneID)
	if err != nil {
		return hibernateRefused(paneID, sessionID, "pane_busy")
	}
	defer unlock()
	return a.exitForHibernation(ctx, host, endpoint, paneID, sessionID, agent.StateChangeSeq)
}

// hibernationScreen 核对画面：有对话框、输入框里有字、有后台任务或队友、Claude 还在工作时返回不能休眠的原因；
// 否则返回模式行上的权限模式，读不出模式也不休眠（恢复时不能降级）。
func hibernationScreen(ansi string) (reason, mode string) {
	switch {
	case screenparse.ParseDialog(ansi) != nil || screenparse.LooksLikeDialog(ansi):
		return "dialog", ""
	case screenparse.HasDraft(ansi):
		return "draft", ""
	case screenparse.HasBackgroundWork(ansi):
		return "background", ""
	case screenparse.HasBackgroundAgents(ansi):
		return "agents", ""
	case screenparse.Working(ansi):
		return "working", ""
	}
	mode, ok := screenparse.PermissionMode(ansi)
	if !ok {
		return "mode_unknown", ""
	}
	return "", mode
}

// paneProcess 是 pane 的前台进程组与根 shell。argv 是前台进程组组长的完整命令行，只在内存里用。
type paneProcess struct {
	group, shellPID int
	argv            []string
}

func readPaneProcess(ctx context.Context, endpoint herdr.Endpoint, paneID string) (paneProcess, error) {
	raw, err := endpoint.Call(ctx, "pane.process_info", map[string]any{"pane_id": paneID})
	if err != nil {
		return paneProcess{}, err
	}
	var reply struct {
		Info struct {
			ShellPID  *int `json:"shell_pid"`
			Group     *int `json:"foreground_process_group_id"`
			Processes []struct {
				PID  int      `json:"pid"`
				Argv []string `json:"argv"`
			} `json:"foreground_processes"`
		} `json:"process_info"`
	}
	if err := json.Unmarshal(raw, &reply); err != nil {
		return paneProcess{}, errors.New("unreadable process info")
	}
	if reply.Info.ShellPID == nil || reply.Info.Group == nil {
		return paneProcess{}, errors.New("process info without shell or foreground group")
	}
	process := paneProcess{group: *reply.Info.Group, shellPID: *reply.Info.ShellPID}
	for _, item := range reply.Info.Processes {
		if item.PID == process.group {
			process.argv = item.Argv
		}
	}
	return process, nil
}

// claudeRunning：前台进程组不是根 shell，说明 shell 里还跑着程序。
func (p paneProcess) claudeRunning() bool { return p.group > 0 && p.group != p.shellPID }

// runsSession：前台进程组组长的 argv 带着这个会话编号（--session-id 或 --resume）。
func (p paneProcess) runsSession(sessionID string) bool {
	created, resumed, _, _ := claudeLaunchFlags(p.argv)
	return sessionID != "" && (created == sessionID || resumed == sessionID)
}

// hibernationSessionID 取 Herdr 集成上报的 Claude 会话编号。它之后会拼进 shell 命令行，
// 只接受规范的小写 UUID。
func hibernationSessionID(pane herdr.Pane, agent herdr.Agent) string {
	evidence := pane.AgentSession
	if evidence == nil {
		evidence = agent.AgentSession
	}
	if evidence == nil || evidence.Source != "herdr:claude" || evidence.Agent != "claude" {
		return ""
	}
	value := evidence.Value
	switch evidence.Kind {
	case "id":
	case "path":
		value = strings.TrimSuffix(path.Base(value), ".jsonl")
	default:
		return ""
	}
	if parsed, err := uuid.Parse(value); err != nil || parsed.String() != value {
		return ""
	}
	return value
}

// replacingSession 是 pane 里新起的别的会话的编号，只用已经读到的 Herdr 上报和 argv。
// 和 runsSession 一样，有一处是 recorded 就算原来的会话；都认不出时为空。
func replacingSession(pane herdr.Pane, agent *herdr.Agent, process paneProcess, recorded string) string {
	var evidence herdr.Agent
	if agent != nil {
		evidence = *agent
	}
	created, resumed, _, _ := claudeLaunchFlags(process.argv)
	replacing := ""
	for _, id := range []string{hibernationSessionID(pane, evidence), created, resumed} {
		if id == recorded {
			return ""
		}
		if parsed, err := uuid.Parse(id); replacing == "" && err == nil && parsed.String() == id {
			replacing = id
		}
	}
	return replacing
}

// hibernationLaunch 是恢复会话要用的启动方式。known 为 false 时启动器未知，不休眠。
// 两个免授权开关取自 argv（alias 正文里的也算）。
type hibernationLaunch struct {
	launcher    string
	bypass      bool
	allowBypass bool
	known       bool
}

// claudeLaunchFlags 从前台进程的 argv 里读出会话和免授权参数，其余内容不看。
func claudeLaunchFlags(argv []string) (sessionID, resumeID string, skip, allowSkip bool) {
	for index, arg := range argv {
		next := ""
		if index+1 < len(argv) {
			next = argv[index+1]
		}
		switch {
		case arg == "--session-id":
			sessionID = next
		case strings.HasPrefix(arg, "--session-id="):
			sessionID = strings.TrimPrefix(arg, "--session-id=")
		case arg == "--resume" || arg == "-r":
			resumeID = next
		case strings.HasPrefix(arg, "--resume="):
			resumeID = strings.TrimPrefix(arg, "--resume=")
		case arg == "--dangerously-skip-permissions":
			skip = true
		case arg == "--allow-dangerously-skip-permissions":
			allowSkip = true
		}
	}
	return sessionID, resumeID, skip, allowSkip
}

// hibernationLauncher 认出这个 Claude 是不是从 Web 新建（或恢复）的：argv 里的 --session-id 有启动记录，
// 或 --resume 的会话有同一终端里的启动记录。
func (a *API) hibernationLauncher(ctx context.Context, hostID string, pane herdr.Pane, argv []string) hibernationLaunch {
	sessionID, resumeID, skip, allowSkip := claudeLaunchFlags(argv)
	launch := hibernationLaunch{bypass: skip, allowBypass: skip || allowSkip}
	if sessionID != "" {
		if record, err := a.store.AgentLaunch(ctx, hostID, sessionID); err == nil {
			launch.launcher, launch.known = record.Launcher, true
			return launch
		}
	}
	if resumeID != "" {
		if record, err := a.store.AgentLaunch(ctx, hostID, resumeID); err == nil && record.TerminalID != "" && record.TerminalID == pane.TerminalID {
			launch.launcher, launch.known = record.Launcher, true
		}
	}
	return launch
}

func hibernationTarget(snapshot herdr.Snapshot, paneID string) (*herdr.Pane, *herdr.Agent) {
	var pane *herdr.Pane
	var agent *herdr.Agent
	for index := range snapshot.Panes {
		if snapshot.Panes[index].ID == paneID {
			pane = &snapshot.Panes[index]
		}
	}
	for index := range snapshot.Agents {
		if snapshot.Agents[index].PaneID == paneID {
			agent = &snapshot.Agents[index]
		}
	}
	return pane, agent
}

// exitForHibernation 持着 pane 锁核对这个会话还是读会话记录时那一个、能原样恢复，然后让它退出。seq 是读会话记录前
// Herdr 报的 state_change_seq：之后会话有过动静就不休眠，读到的记录可能已经过时。
func (a *API) exitForHibernation(ctx context.Context, host store.Host, endpoint herdr.Endpoint, paneID, sessionID string, seq int64) hibernateReply {
	if row, err := a.store.AgentHibernation(ctx, host.ID, paneID); err == nil {
		switch row.State {
		case store.HibernationHibernated:
			return hibernateRefused(paneID, sessionID, "already_hibernated")
		case store.HibernationHibernating:
			return hibernateRefused(paneID, sessionID, "pane_hibernating")
		default:
			return hibernateRefused(paneID, sessionID, "hibernation_unconfirmed")
		}
	} else if !errors.Is(err, store.ErrNotFound) {
		return hibernateFailed(http.StatusInternalServerError, paneID, sessionID, "database_error", "无法读取会话状态，什么都没有输入，请重试")
	}
	snapshot, err := endpoint.Snapshot(ctx)
	if err != nil {
		return hibernateCheckFailed(paneID, sessionID)
	}
	pane, agent := hibernationTarget(snapshot, paneID)
	if pane == nil || agent == nil || agent.Agent != "claude" || agent.StateChangeSeq != seq || hibernationSessionID(*pane, *agent) != sessionID {
		return hibernateRefused(paneID, sessionID, "session_changed")
	}
	if agent.AgentStatus == "working" || agent.AgentStatus == "blocked" {
		return hibernateRefused(paneID, sessionID, "working")
	}
	if pane.TerminalID == "" {
		return hibernateRefused(paneID, sessionID, "terminal_unknown")
	}
	screen, err := readVisibleScreen(ctx, endpoint, paneID)
	if err != nil {
		return hibernateCheckFailed(paneID, sessionID)
	}
	reason, mode := hibernationScreen(screen)
	if reason != "" {
		return hibernateRefused(paneID, sessionID, reason)
	}
	process, err := readPaneProcess(ctx, endpoint, paneID)
	if err != nil {
		return hibernateCheckFailed(paneID, sessionID)
	}
	// Claude 必须是 shell 里输入启动的，退出后 pane 才会留着。
	if !process.claudeRunning() {
		return hibernateRefused(paneID, sessionID, "not_child")
	}
	// 只恢复从工作台新建或恢复过的会话：裸 claude 不一定是原来的启动器，网关和密钥都可能不同。
	launch := a.hibernationLauncher(ctx, host.ID, *pane, process.argv)
	if !launch.known {
		return hibernateRefused(paneID, sessionID, "launcher_unknown")
	}
	if mode == "bypassPermissions" && !launch.allowBypass {
		return hibernateRefused(paneID, sessionID, "bypass_unrestorable")
	}
	// --dangerously-skip-permissions 压过 --permission-mode，恢复后会比休眠前宽。
	if launch.bypass && mode != "bypassPermissions" {
		return hibernateRefused(paneID, sessionID, "mode_unrestorable")
	}
	cwd := pane.CWD
	for _, fallback := range []string{pane.ForegroundCWD, agent.CWD} {
		if cwd == "" {
			cwd = fallback
		}
	}
	status := agent.AgentStatus
	// Herdr 给聚焦的 pane 报 idle：认作完成的一轮照非聚焦的 pane 存 done，完成未看不被休眠吞掉。
	if a.agentActivity.finishedInIdle(host.ID, paneID, agent.StateChangeSeq) {
		status = "done"
	}
	row := store.AgentHibernation{HostID: host.ID, PaneID: paneID, TerminalID: pane.TerminalID, WorkspaceID: pane.WorkspaceID, TabID: pane.TabID, SessionID: sessionID, CWD: cwd,
		Launcher: launch.launcher, AllowBypass: launch.allowBypass, PermissionMode: mode, PaneLabel: pane.Label, Name: agent.Name, Title: pane.TerminalTitleStripped,
		AgentStatus: status, StateChangeSeq: agent.StateChangeSeq, State: store.HibernationHibernating}
	// 从这里到记下结果，终端按键一律拦住：Claude 退出后 shell 画提示符那几秒里敲的字会被记成提示符，恢复命令就接在它后面。
	defer a.transitions.begin(host.ID, paneID)()
	if err := a.store.PutAgentHibernation(ctx, row); err != nil {
		return hibernateFailed(http.StatusInternalServerError, paneID, sessionID, "database_error", "无法记录会话状态，什么都没有输入，请重试")
	}
	// 行写下后 Web 的输入会被拦住；再读一屏，确认核对之后没人往输入框里打过字、Claude 也没开始干活。
	if screen, err := readVisibleScreen(ctx, endpoint, paneID); err != nil {
		a.dropHibernation(ctx, host.ID, paneID)
		return hibernateCheckFailed(paneID, sessionID)
	} else if again, _ := hibernationScreen(screen); again != "" {
		a.dropHibernation(ctx, host.ID, paneID)
		return hibernateRefused(paneID, sessionID, again)
	}
	state, code := exitClaude(ctx, endpoint, paneID, process.shellPID)
	if state == store.HibernationHibernated {
		row.ShellPrompt = settledShellPrompt(ctx, endpoint, paneID, sessionID)
	}
	// 退出的结果必须记下来，不随预算或访问授权取消。
	recordCtx, cancelRecord := context.WithTimeout(context.WithoutCancel(ctx), sessionAuditTimeout)
	defer cancelRecord()
	outcome := state
	if state == "" {
		a.dropHibernation(recordCtx, host.ID, paneID)
		outcome = code
	} else {
		row.State, row.ErrorCode = state, code
		if err := a.store.PutAgentHibernation(recordCtx, row); err != nil {
			a.logger.Warn("record hibernation", "error", err, "host_id", host.ID, "pane_id", paneID)
		}
	}
	reply := hibernateReply{status: http.StatusOK, body: map[string]any{"state": store.HibernationHibernated, "pane_id": paneID, "session_id": sessionID},
		details: map[string]any{"pane_id": paneID, "session_id": sessionID, "launcher": launch.launcher, "permission_mode": mode, "result": outcome}}
	if code != "" {
		reply.details["error_code"] = code
	}
	switch {
	case state == store.HibernationHibernated, code == hibernationPaneClosed:
		// 终端跟着关掉时 Claude 也退出了，会话在「终端已关闭」里等着去新标签页恢复。
	case code == "exit_blocked":
		reply.status, reply.body = http.StatusConflict, apiError{Error: hibernationRefusals[code], Code: code}
	case code == "exit_send_failed":
		reply.status, reply.body = http.StatusBadGateway, apiError{Error: "Herdr 拒绝输入 /exit，什么都没有输入，请重试", Code: code}
	default:
		reply.status, reply.body = http.StatusBadGateway, apiError{Error: "已输入 /exit，但没能确认 Claude 退出，不会再按一次。请切到终端视图查看", Code: "exit_unconfirmed"}
	}
	return reply
}

// auditReconciledHibernation 补记对账时才确认的休眠：退出当时没确认，或写结果前服务停了。
// reconciled_from 让统计能单独数出这类。
func (a *API) auditReconciledHibernation(ctx context.Context, ownerID string, previous store.AgentHibernation) {
	from := previous.ErrorCode
	if from == "" {
		from = previous.State
	}
	details := map[string]any{"pane_id": previous.PaneID, "session_id": previous.SessionID, "launcher": previous.Launcher, "permission_mode": previous.PermissionMode,
		"result": store.HibernationHibernated, "reconciled_from": from}
	encoded, _ := json.Marshal(details)
	a.store.Audit(ctx, ownerID, "agent.hibernate", "host", previous.HostID, "", string(encoded))
}

func (a *API) dropHibernation(ctx context.Context, hostID, paneID string) {
	if err := a.store.DeleteAgentHibernation(ctx, hostID, paneID); err != nil {
		a.logger.Warn("drop hibernation", "error", err, "host_id", hostID, "pane_id", paneID)
	}
}

// exitClaude 输入一次 /exit 加回车，等前台回到 shell。返回行的新状态与错误码；状态为空表示
// 确定什么都没变（Claude 还在，行要删掉）。绝不按第二次回车。
func exitClaude(ctx context.Context, endpoint herdr.Endpoint, paneID string, shellPID int) (string, string) {
	if _, err := endpoint.Call(ctx, "pane.send_input", map[string]any{"pane_id": paneID, "text": "/exit", "keys": []string{}}); err != nil {
		var rejected *herdr.APIError
		if errors.As(err, &rejected) {
			return "", "exit_send_failed"
		}
		return store.HibernationFailed, "exit_unknown"
	}
	// 请求结束（访问授权撤销、预算用完）时不再按回车：/exit 留在 Claude 的输入框里，按失败记下。
	select {
	case <-ctx.Done():
		return store.HibernationFailed, "exit_interrupted"
	case <-time.After(promptSubmitSettle):
	}
	if _, err := endpoint.Call(ctx, "pane.send_input", map[string]any{"pane_id": paneID, "text": "", "keys": []string{"Enter"}}); err != nil {
		return store.HibernationFailed, "enter_unknown"
	}
	deadline := time.Now().Add(hibernationExitWait)
	for {
		select {
		case <-ctx.Done():
			return store.HibernationFailed, "exit_timeout"
		case <-time.After(hibernationExitPoll):
		}
		process, err := readPaneProcess(ctx, endpoint, paneID)
		if err == nil && !process.claudeRunning() {
			return store.HibernationHibernated, ""
		}
		if err != nil && paneGone(ctx, endpoint, paneID) {
			return store.HibernationFailed, hibernationPaneClosed
		}
		if screen, err := readVisibleScreen(ctx, endpoint, paneID); err == nil && (screenparse.ExitBlockedByBackgroundWork(screen) || screenparse.LooksLikeDialog(screen)) {
			return cancelExit(ctx, endpoint, paneID)
		}
		if time.Now().After(deadline) {
			return store.HibernationFailed, "exit_timeout"
		}
	}
}

// paneGone：快照里已经没有这个 pane。读不到快照时不下结论。
func paneGone(ctx context.Context, endpoint herdr.Endpoint, paneID string) bool {
	snapshot, err := endpoint.Snapshot(ctx)
	if err != nil {
		return false
	}
	pane, _ := hibernationTarget(snapshot, paneID)
	return pane == nil
}

// settledShellPrompt 等 shell 画出提示符，返回那一行的哈希；等不到为空。Herdr 读屏不带光标，
// 唤醒时靠最后一行和它相同确认 shell 输入行是空的。Claude 退出时留下的 `claude --resume <会话>` 不算。
// 最后一行要连续 hibernationPromptSettle 不变才算画好。
func settledShellPrompt(ctx context.Context, endpoint herdr.Endpoint, paneID, sessionID string) string {
	var last string
	var since time.Time
	deadline := time.Now().Add(hibernationExitWait)
	for time.Now().Before(deadline) {
		select {
		case <-ctx.Done():
			return ""
		case <-time.After(hibernationExitPoll):
		}
		screen, err := readVisibleScreen(ctx, endpoint, paneID)
		if err != nil {
			continue
		}
		text := screenparse.LastLine(screen)
		if strings.Contains(text, sessionID) {
			text = ""
		}
		if text == "" {
			last = ""
			continue
		}
		if text != last {
			last, since = text, time.Now()
			continue
		}
		if time.Since(since) >= hibernationPromptSettle {
			return shellPromptHash(text)
		}
	}
	return ""
}

func shellPromptHash(line string) string {
	sum := sha256.Sum256([]byte(line))
	return hex.EncodeToString(sum[:])
}

// cancelExit 处理 /exit 弹出的确认框（核对之后才开始的后台任务）：默认选项会结束后台任务，
// 只按 Esc 取消，等确认框消失、Claude 仍在。
func cancelExit(ctx context.Context, endpoint herdr.Endpoint, paneID string) (string, string) {
	if process, err := readPaneProcess(ctx, endpoint, paneID); err != nil {
		return store.HibernationFailed, "escape_unknown"
	} else if !process.claudeRunning() {
		return store.HibernationHibernated, ""
	}
	if _, err := endpoint.Call(ctx, "pane.send_keys", map[string]any{"pane_id": paneID, "keys": []string{"esc"}}); err != nil {
		return store.HibernationFailed, "escape_unknown"
	}
	deadline := time.Now().Add(hibernationExitWait)
	for {
		select {
		case <-ctx.Done():
			return store.HibernationFailed, "escape_unknown"
		case <-time.After(hibernationExitPoll):
		}
		process, err := readPaneProcess(ctx, endpoint, paneID)
		if err == nil && !process.claudeRunning() {
			return store.HibernationHibernated, ""
		}
		screen, screenErr := readVisibleScreen(ctx, endpoint, paneID)
		if err == nil && screenErr == nil && !screenparse.ExitBlockedByBackgroundWork(screen) && !screenparse.LooksLikeDialog(screen) {
			return "", "exit_blocked"
		}
		if time.Now().After(deadline) {
			return store.HibernationFailed, "escape_unknown"
		}
	}
}

type hibernationAction int

const (
	hibernationKeep hibernationAction = iota
	hibernationPut
	hibernationDelete
	hibernationSupersede // 删掉，pane 编号已归另一个终端
	hibernationUnbind    // 改记成终端已关闭，pane 编号上现在是无关的 shell
)

// hibernationNext 是一行休眠记录对照 pane 现状的去向。running 只在 Herdr 还报着 Agent 时才查过：
// Herdr 的 Agent 状态可能比进程退出晚一拍。
func hibernationNext(row store.AgentHibernation, pane *herdr.Pane, agent *herdr.Agent, running bool, now time.Time) (store.AgentHibernation, hibernationAction) {
	if row.State == store.HibernationFailed && row.ErrorCode == hibernationPaneClosed {
		if pane == nil || pane.TerminalID == row.TerminalID {
			return row, hibernationKeep
		}
		return row, hibernationSupersede // Herdr 重启后会从现存最大的 workspace 往后编号，同一编号又换了终端就归了另一个会话
	}
	if pane == nil {
		return row, hibernationDelete
	}
	if (agent != nil || pane.Agent != "") && running {
		if row.State == store.HibernationFailed && agent != nil && agent.StateChangeSeq == row.StateChangeSeq {
			return row, hibernationKeep
		}
		return row, hibernationDelete
	}
	if pane.TerminalID != row.TerminalID {
		if pane.CWD == "" || pane.CWD != row.CWD {
			return row, hibernationSupersede
		}
		// 同一目录不算证据：Herdr 重启后恢复的 pane 和新开的分不清，改绑错了恢复命令会打进无关的 shell；
		// 当作终端已关闭只是换到新标签页恢复。
		row.State, row.ErrorCode, row.TerminalID = store.HibernationFailed, hibernationPaneClosed, pane.TerminalID
		return row, hibernationUnbind
	}
	action := hibernationKeep
	switch row.State {
	case store.HibernationHibernating, store.HibernationFailed:
		row.State, row.ErrorCode = store.HibernationHibernated, ""
		action = hibernationPut
	case store.HibernationWaking:
		if now.Sub(row.UpdatedAt) > hibernationStale {
			row.State, row.ErrorCode = store.HibernationWakeFailed, "wake_timeout"
			action = hibernationPut
		}
	}
	return row, action
}

// reconcileHibernation 让一行记录跟上 pane 的现状，返回记录是否和 row 不同了（改了、删了，或等锁时被别处改过）。
// 读不到进程信息或拿不到锁时原样保留。
func (a *API) reconcileHibernation(ctx context.Context, ownerID string, endpoint herdr.Endpoint, snapshot herdr.Snapshot, row store.AgentHibernation) bool {
	pane, agent := hibernationTarget(snapshot, row.PaneID)
	ctx, cancel := context.WithTimeout(ctx, hibernationReconcileTimeout)
	defer cancel()
	unlock, err := a.lockPane(ctx, row.HostID, row.PaneID)
	if err != nil {
		return false
	}
	defer unlock()
	current, err := a.store.AgentHibernation(ctx, row.HostID, row.PaneID)
	if errors.Is(err, store.ErrNotFound) {
		return true
	}
	if err != nil {
		return false
	}
	if !current.UpdatedAt.Equal(row.UpdatedAt) {
		return true
	}
	var process paneProcess
	if pane != nil && (agent != nil || pane.Agent != "") {
		if process, err = readPaneProcess(ctx, endpoint, row.PaneID); err != nil {
			return false
		}
	}
	running := process.claudeRunning()
	next, action := hibernationNext(current, pane, agent, running, time.Now())
	switch action {
	case hibernationDelete, hibernationSupersede:
		if err := a.store.DeleteAgentHibernation(ctx, row.HostID, row.PaneID); err != nil {
			return false
		}
		// 记下被顶掉的会话，免得它从「终端已关闭的会话」里无声消失。
		if action == hibernationSupersede {
			encoded, _ := json.Marshal(map[string]any{"pane_id": current.PaneID, "session_id": current.SessionID, "result": "superseded"})
			a.store.Audit(ctx, ownerID, "agent.hibernate", "host", current.HostID, "", string(encoded))
		}
		// 在终端里手动恢复的也算一次恢复，和网页唤醒一起进成功率。failed 的 Claude 没离开过，hibernating 的还没退完。
		// 同一 pane 新起了别的会话和 superseded 一样只记一笔，不进成功率；认不出新会话的编号时照恢复算。
		if running && current.State != store.HibernationHibernating && current.State != store.HibernationFailed {
			if replacing := replacingSession(*pane, agent, process, current.SessionID); replacing != "" {
				encoded, _ := json.Marshal(map[string]any{"pane_id": current.PaneID, "session_id": current.SessionID, "new_session_id": replacing, "result": "replaced"})
				a.store.Audit(ctx, ownerID, "agent.hibernate", "host", current.HostID, "", string(encoded))
			} else {
				encoded, _ := json.Marshal(wakeAuditDetails(current, false, wakeReply{result: "resumed_in_terminal"}))
				a.store.Audit(ctx, ownerID, "agent.wake", "host", current.HostID, "", string(encoded))
			}
		}
		return true
	case hibernationPut, hibernationUnbind:
		if err := a.store.PutAgentHibernation(ctx, next); err != nil {
			a.logger.Warn("update hibernation", "error", err, "host_id", row.HostID, "pane_id", row.PaneID)
			return false
		}
		if action == hibernationUnbind {
			encoded, _ := json.Marshal(map[string]any{"pane_id": current.PaneID, "session_id": current.SessionID, "result": "terminal_changed"})
			a.store.Audit(ctx, ownerID, "agent.hibernate", "host", current.HostID, "", string(encoded))
		} else if next.State == store.HibernationHibernated && current.State != store.HibernationHibernated {
			a.auditReconciledHibernation(ctx, ownerID, current)
		}
		return true
	}
	return false
}

// hibernationOverlay 把休眠的会话放回快照：Claude 退出后 Herdr 只看到 shell，界面仍按原来的 Claude 会话显示，
// 会话记录也按记下的会话编号读。返回副本，以及叠上去的休眠记录。
func hibernationOverlay(snapshot herdr.Snapshot, rows map[string]store.AgentHibernation) (herdr.Snapshot, map[string]store.AgentHibernation) {
	overlaid := make(map[string]store.AgentHibernation)
	if len(rows) == 0 {
		return snapshot, overlaid
	}
	snapshot.Panes = slices.Clone(snapshot.Panes)
	snapshot.Agents = slices.Clone(snapshot.Agents)
	for index := range snapshot.Panes {
		pane := &snapshot.Panes[index]
		row, ok := rows[pane.ID]
		if !ok || row.State == store.HibernationFailed || row.TerminalID != pane.TerminalID {
			continue
		}
		overlaid[pane.ID] = row
		// Claude 还没完全离开，或 Herdr 的状态晚一拍：沿用 Herdr 的报告。
		if _, agent := hibernationTarget(snapshot, pane.ID); agent != nil || pane.Agent != "" {
			continue
		}
		evidence := &herdr.AgentSession{Source: "herdr:claude", Agent: "claude", Kind: "id", Value: row.SessionID}
		pane.Agent, pane.AgentStatus, pane.AgentSession, pane.TerminalTitleStripped = "claude", row.AgentStatus, evidence, row.Title
		snapshot.Agents = append(snapshot.Agents, herdr.Agent{Name: row.Name, Agent: "claude", AgentStatus: row.AgentStatus, PaneID: pane.ID, WorkspaceID: pane.WorkspaceID,
			TabID: pane.TabID, CWD: row.CWD, StateChangeSeq: row.StateChangeSeq, AgentSession: evidence})
	}
	return snapshot, overlaid
}

// overlayHibernations 读出主机的休眠记录叠到快照上；读不了数据库时原样返回 Herdr 的快照。
func (a *API) overlayHibernations(ctx context.Context, hostID string, snapshot herdr.Snapshot) (herdr.Snapshot, map[string]store.AgentHibernation) {
	rows, err := a.store.AgentHibernations(ctx, hostID)
	if err != nil {
		a.logger.Warn("load hibernations", "error", err, "host_id", hostID)
		return snapshot, map[string]store.AgentHibernation{}
	}
	return hibernationOverlay(snapshot, rows)
}

// reconciledOverlay 先对账再把主机的休眠记录叠到快照上，给工作台快照和任务列表用；读不了数据库时原样返回 Herdr 的快照。
func (a *API) reconciledOverlay(ctx context.Context, ownerID, hostID string, endpoint herdr.Endpoint, snapshot herdr.Snapshot) (herdr.Snapshot, map[string]store.AgentHibernation) {
	rows, err := a.store.AgentHibernations(ctx, hostID)
	if err == nil && a.reconcileHibernations(ctx, ownerID, endpoint, snapshot, rows) {
		rows, err = a.store.AgentHibernations(ctx, hostID)
	}
	if err != nil {
		a.logger.Warn("load hibernations", "error", err, "host_id", hostID)
		return snapshot, map[string]store.AgentHibernation{}
	}
	return hibernationOverlay(snapshot, rows)
}

// resumeChecks 记着对账后行还留着、但可能还要变的 pane（没对上或拿不到锁）：hibernationRecheck 内不再查，
// 每个 pane 每 30 秒最多多读一次进程。只在内存里，重启清空。
type resumeChecks struct {
	mu    sync.Mutex
	panes map[string]time.Time
}

// due 顺手清掉过期的。
func (c *resumeChecks) due(key string, now time.Time) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	for pane, at := range c.panes {
		if now.Sub(at) >= hibernationRecheck {
			delete(c.panes, pane)
		}
	}
	_, ok := c.panes[key]
	return !ok
}

func (c *resumeChecks) kept(key string, now time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.panes == nil {
		c.panes = make(map[string]time.Time)
	}
	c.panes[key] = now
}

// hibernationUnsettled：这行记录可能已经和 pane 的现状对不上，要对账。正在休眠或恢复的由持锁的请求收尾，不去等它的锁；
// 叠在原来终端上、Herdr 也没再报 Claude 的休眠是常态，不用查；终端已关闭的会话只在 pane 编号换了终端时才要查。
func hibernationUnsettled(row store.AgentHibernation, pane *herdr.Pane, agent *herdr.Agent, now time.Time) bool {
	switch {
	case row.State == store.HibernationHibernating || row.State == store.HibernationWaking:
		return now.Sub(row.UpdatedAt) > hibernationStale
	case row.State == store.HibernationFailed && row.ErrorCode == hibernationPaneClosed:
		return pane != nil && pane.TerminalID != row.TerminalID
	case pane == nil || pane.TerminalID != row.TerminalID, row.State == store.HibernationFailed:
		return true
	}
	return pane.Agent == "claude" || (agent != nil && agent.Agent == "claude")
}

// reconcileHibernations 在读到快照时让主机的休眠记录跟上 pane 的现状，返回是否有记录变了。没有后台循环：
// 在终端里手动恢复的会话在下一次快照里变回醒着；Claude 在退出等待之后才退、pane 关掉或换了终端、
// 服务在休眠或恢复中途重启留下的行，也在下一次有人打开工作台或任务列表时收尾。
func (a *API) reconcileHibernations(ctx context.Context, ownerID string, endpoint herdr.Endpoint, snapshot herdr.Snapshot, rows map[string]store.AgentHibernation) bool {
	changed, now := false, time.Now()
	for paneID, row := range rows {
		pane, agent := hibernationTarget(snapshot, paneID)
		if !hibernationUnsettled(row, pane, agent, now) {
			continue
		}
		key := hibernationKey(row.HostID, paneID)
		if !a.resumeChecks.due(key, now) {
			continue
		}
		if a.reconcileHibernation(ctx, ownerID, endpoint, snapshot, row) {
			changed = true
		} else {
			a.resumeChecks.kept(key, now)
		}
	}
	return changed
}

// closedHibernation 是 /exit 后 pane 跟着关掉的会话，界面据此提示在新标签页恢复。
type closedHibernation struct {
	PaneID      string    `json:"pane_id"`
	WorkspaceID string    `json:"workspace_id"`
	SessionID   string    `json:"session_id"`
	Label       string    `json:"label,omitempty"`
	Name        string    `json:"name,omitempty"`
	Title       string    `json:"title,omitempty"`
	CWD         string    `json:"cwd,omitempty"`
	ClosedAt    time.Time `json:"closed_at"`
}

// closedHibernations 列出主机上 pane 已关闭的休眠会话；读不了数据库时为空。
func (a *API) closedHibernations(ctx context.Context, hostID string) []closedHibernation {
	closed := []closedHibernation{}
	rows, err := a.store.AgentHibernations(ctx, hostID)
	if err != nil {
		return closed
	}
	for _, row := range rows {
		if row.State == store.HibernationFailed && row.ErrorCode == hibernationPaneClosed {
			closed = append(closed, closedHibernation{PaneID: row.PaneID, WorkspaceID: row.WorkspaceID, SessionID: row.SessionID, Label: row.PaneLabel, Name: row.Name, Title: row.Title, CWD: row.CWD, ClosedAt: row.UpdatedAt})
		}
	}
	slices.SortFunc(closed, func(left, right closedHibernation) int { return right.ClosedAt.Compare(left.ClosedAt) })
	return closed
}

// hibernationStatus 是工作台快照里附带的休眠信息：各 pane 的休眠状态和休眠前的模式、pane 已关闭的会话。
func (a *API) hibernationStatus(ctx context.Context, hostID string, overlaid map[string]store.AgentHibernation) map[string]any {
	states, modes := make(map[string]string), make(map[string]string)
	for paneID, row := range overlaid {
		states[paneID], modes[paneID] = row.State, row.PermissionMode
	}
	return map[string]any{"panes": states, "modes": modes, "closed": a.closedHibernations(ctx, hostID)}
}

// dismissClosedHibernation 忽略一个 pane 已关闭的休眠会话：只删记录，会话记录文件不动。别的状态的行不能删，删了发往 shell 的输入就不拦了。
func (a *API) dismissClosedHibernation(writer http.ResponseWriter, request *http.Request) {
	host, paneID, ok := a.paneTarget(writer, request)
	if !ok {
		return
	}
	ctx := request.Context()
	unlock, err := a.lockPane(ctx, host.ID, paneID)
	if err != nil {
		writeError(writer, http.StatusConflict, "pane_busy", "这个会话正在处理另一个操作，请稍后重试")
		return
	}
	defer unlock()
	row, err := a.store.AgentHibernation(ctx, host.ID, paneID)
	if errors.Is(err, store.ErrNotFound) {
		writeJSON(writer, http.StatusOK, map[string]any{"pane_id": paneID})
		return
	} else if err != nil {
		writeError(writer, http.StatusInternalServerError, "database_error", "无法读取会话状态，请重试")
		return
	}
	if row.State != store.HibernationFailed || row.ErrorCode != hibernationPaneClosed {
		writeError(writer, http.StatusConflict, "hibernation_active", "这个会话的终端还在，不能忽略。请在会话里恢复它")
		return
	}
	if err := a.store.DeleteAgentHibernation(ctx, host.ID, paneID); err != nil {
		writeError(writer, http.StatusInternalServerError, "database_error", "无法删除休眠记录，请重试")
		return
	}
	a.audit(request, "agent.hibernate", "host", host.ID, map[string]any{"pane_id": paneID, "session_id": row.SessionID, "result": "dismissed"})
	writeJSON(writer, http.StatusOK, map[string]any{"pane_id": paneID})
}

// sessionHibernations 列出一个会话休眠和恢复的时间，给对话视图画分隔线；时间取自审计，会话记录文件不动。
func (a *API) sessionHibernations(writer http.ResponseWriter, request *http.Request) {
	host, err := a.ownedHost(request)
	if err != nil {
		writeError(writer, http.StatusNotFound, "host_not_found", "主机不存在或无权访问")
		return
	}
	sessionID := chi.URLParam(request, "sessionID")
	if !sessionRequestID.MatchString(sessionID) { // Claude 的会话编号也是这个形状
		writeError(writer, http.StatusBadRequest, "invalid_session_id", "会话编号无效")
		return
	}
	entries, err := a.store.SessionAudit(request.Context(), host.ID, sessionID, "agent.hibernate", "agent.wake")
	if err != nil {
		writeError(writer, http.StatusInternalServerError, "database_error", "无法读取休眠记录，请刷新重试")
		return
	}
	events := make([]map[string]any, 0, len(entries))
	// 退出没确认的那条审计离 /exit 只差退出等待；之后对账补记的休眠按它的时间画分隔线。
	var unconfirmedCode string
	var unconfirmedAt time.Time
	for _, entry := range entries {
		var details struct {
			Result         string `json:"result"`
			ErrorCode      string `json:"error_code"`
			ReconciledFrom string `json:"reconciled_from"`
		}
		_ = json.Unmarshal(entry.Details, &details)
		switch {
		// 终端跟着关掉的也退出过 Claude，同样算休眠。
		case entry.Action == "agent.hibernate" && (details.Result == store.HibernationHibernated || details.ErrorCode == hibernationPaneClosed):
			at := entry.CreatedAt
			if details.ReconciledFrom != "" && details.ReconciledFrom == unconfirmedCode {
				at = unconfirmedAt
			}
			unconfirmedCode = ""
			events = append(events, map[string]any{"kind": "hibernated", "at": at})
		case entry.Action == "agent.hibernate" && details.Result == store.HibernationFailed:
			unconfirmedCode, unconfirmedAt = details.ErrorCode, entry.CreatedAt
		case entry.Action == "agent.wake" && (details.Result == "awake" || details.Result == "resumed_in_terminal"):
			events = append(events, map[string]any{"kind": "resumed", "at": entry.CreatedAt})
		}
	}
	writeJSON(writer, http.StatusOK, map[string]any{"events": events})
}
