package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"path"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/riba2534/herdrx/internal/herdr"
	"github.com/riba2534/herdrx/internal/hostruntime"
	"github.com/riba2534/herdrx/internal/screenparse"
	"github.com/riba2534/herdrx/internal/store"
)

// 唤醒休眠的会话：在 shell 里输入一行 `<启动器> [--allow-dangerously-skip-permissions] --permission-mode <模式>
// --resume <会话>` 并回车，等 Claude 画出输入框。--dangerously-skip-permissions 会压过 --permission-mode，
// 恢复时绝不输入它。
//
// 只在用户点「恢复」、或往已休眠的会话发消息时恢复。原处恢复先确认原来的 shell 能原样接住这一行：终端没换、
// 前台是 shell、目录没变、最后一行和休眠时记下的提示符行相同（Herdr 读屏不带光标，提示符行没变才说明输入行是空的）。
// 任一不符就什么都不输入，由用户选「在新标签页恢复」；只有请求带 new_tab 才开新标签页。
// 输入结果不确定或 Claude 没起来时行记为 wake_failed，之后只有用户显式重试才再输入。

const hibernationWakeTimeout = 90 * time.Second // 整个唤醒的预算，含等锁；要短于 hibernationStale

// 输入恢复命令后等 Claude 画出输入框。只有测试会缩短。
var hibernationWakeWait = 45 * time.Second

const paneClosedMessage = "原来的终端已经关闭，可以在新标签页恢复这个会话"

var wakeNeedsNewTabMessages = map[string]string{
	"terminal_changed": "原来的终端已不是休眠时那一个，没有在原处恢复。可以在新标签页恢复",
	"shell_busy":       "原来的终端里正在运行别的程序，没有在原处恢复。可以在新标签页恢复",
	"cwd_changed":      "原来的终端已不在会话的目录，没有在原处恢复。可以在新标签页恢复",
	"prompt_unknown":   "无法确认原来终端的输入行是空的，没有在原处恢复，免得和已有内容拼在一起。可以在新标签页恢复",
	"prompt_changed":   "原来终端的输入行可能有内容，没有在原处恢复，免得和已有内容拼在一起。可以在新标签页恢复",
}

// resumeCommand 是恢复会话输入的一行。只有认得出启动器的会话才休眠，启动器不会为空。
func resumeCommand(row store.AgentHibernation) (launcher, line string) {
	launcher = row.Launcher
	line = launcher
	if row.AllowBypass {
		line += " --allow-dangerously-skip-permissions"
	}
	if row.PermissionMode != "" {
		line += " --permission-mode " + row.PermissionMode
	}
	return launcher, line + " --resume " + row.SessionID
}

// wakeReply 是一次唤醒的响应和审计结果。
type wakeReply struct {
	status   int
	body     any
	result   string
	code     string
	target   string // 输入恢复命令的 pane，和原来的不同时才有
	modeSeen string // Claude 起来后模式行上的模式，和记下的不同时才有
}

func wakeError(status int, code, message string) wakeReply {
	return wakeReply{status: status, body: apiError{Error: message, Code: code}, result: "unchanged", code: code}
}

func awakeBody(pane herdr.Pane) map[string]any {
	return map[string]any{"state": "awake", "workspace_id": pane.WorkspaceID, "tab_id": pane.TabID, "pane_id": pane.ID}
}

func (a *API) wakePane(writer http.ResponseWriter, request *http.Request) {
	host, paneID, ok := a.paneTarget(writer, request)
	if !ok {
		return
	}
	var input struct {
		NewTab bool `json:"new_tab"`
		Retry  bool `json:"retry"`
	}
	if err := decodeJSON(request, &input); err != nil {
		writeError(writer, http.StatusBadRequest, "invalid_request", "请求内容无效，请刷新页面后重试")
		return
	}
	// 要往终端里打字：不随浏览器断开截断，但随访问授权撤销停止。
	ctx, release, err := a.inputContext(request, host.ID, hibernationWakeTimeout)
	if err != nil {
		a.authenticationError(writer, err)
		return
	}
	defer release()
	// 和休眠、发送共用 pane 锁，最多等 paneLockWait，等不到回 pane_busy；同一会话的几次唤醒依次进行，后来的看到已经醒了直接返回。
	unlock, err := a.lockPane(ctx, host.ID, paneID)
	if err != nil {
		writeError(writer, http.StatusConflict, "pane_busy", "这个会话正在处理另一个操作，请稍后重试")
		return
	}
	defer unlock()
	row, err := a.store.AgentHibernation(ctx, host.ID, paneID)
	if errors.Is(err, store.ErrNotFound) {
		writeJSON(writer, http.StatusOK, map[string]any{"state": "awake", "pane_id": paneID})
		return
	} else if err != nil {
		writeError(writer, http.StatusInternalServerError, "database_error", "无法读取会话状态，什么都没有输入，请重试")
		return
	}
	switch row.State {
	case store.HibernationFailed:
		if row.ErrorCode == hibernationPaneClosed {
			if !input.NewTab {
				writeError(writer, http.StatusConflict, hibernationPaneClosed, paneClosedMessage)
				return
			}
			break
		}
		// 退出没成功，Claude 多半还在。
		writeJSON(writer, http.StatusOK, map[string]any{"state": "awake", "pane_id": paneID})
		return
	case store.HibernationHibernating:
		writeError(writer, http.StatusConflict, "pane_hibernating", "这个会话正在休眠，请几秒后再恢复")
		return
	case store.HibernationWaking, store.HibernationWakeFailed:
		// 上一次输入过恢复命令：再输入一次可能重复，只在用户点「恢复」时才做。
		if !input.Retry {
			writeError(writer, http.StatusConflict, "wake_failed", "上一次恢复没有确认成功，这次什么都没有输入。请切到终端视图查看，确认 Claude 没在运行后再点「恢复」")
			return
		}
	}
	reply := a.runWake(ctx, host, row, input.NewTab)
	auditCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), sessionAuditTimeout)
	defer cancel()
	a.audit(request.WithContext(auditCtx), "agent.wake", "host", host.ID, wakeAuditDetails(row, input.NewTab, reply))
	writeJSON(writer, reply.status, reply.body)
}

func wakeAuditDetails(row store.AgentHibernation, newTab bool, reply wakeReply) map[string]any {
	launcher, _ := resumeCommand(row)
	details := map[string]any{"pane_id": row.PaneID, "session_id": row.SessionID, "launcher": launcher, "permission_mode": row.PermissionMode, "new_tab": newTab, "result": reply.result}
	if reply.code != "" {
		details["error_code"] = reply.code
	}
	if reply.target != "" {
		details["target_pane_id"] = reply.target
	}
	if reply.modeSeen != "" {
		details["permission_mode_seen"] = reply.modeSeen
	}
	return details
}

func (a *API) runWake(ctx context.Context, host store.Host, row store.AgentHibernation, newTab bool) wakeReply {
	// 核对原来的终端之前就拦住它的输入：核对到输入恢复命令之间敲的字会和恢复命令拼在一起。
	defer a.transitions.begin(host.ID, row.PaneID)()
	endpoint, err := a.hosts.Open(ctx, host)
	if err != nil {
		return wakeError(http.StatusBadGateway, "herdr_unavailable", "无法连接远程主机上的 Herdr，什么都没有输入："+hostruntime.DescribeError(err).Error())
	}
	defer endpoint.Close()
	snapshot, err := endpoint.Snapshot(ctx)
	if err != nil {
		return wakeError(http.StatusBadGateway, "herdr_unavailable", "读取远程主机上的 Herdr 状态失败，什么都没有输入。请检查主机连接后重试")
	}
	// 这个会话已经在某个 pane 里跑着（上次恢复超时后才起来，或在终端里手动恢复过）：认领它，不再输入。
	if running := sessionRunningIn(ctx, endpoint, snapshot, row.SessionID); running != nil {
		a.dropHibernation(ctx, host.ID, row.PaneID)
		reply := wakeReply{status: http.StatusOK, body: awakeBody(*running), result: "already_awake"}
		if running.ID != row.PaneID {
			reply.target = running.ID
		}
		return reply
	}
	pane, agent := hibernationTarget(snapshot, row.PaneID)
	if pane == nil {
		if newTab {
			return a.wakeInNewTab(ctx, endpoint, host, row, row.PaneLabel) // pane 关了，名字取休眠时记下的。
		}
		return wakeError(http.StatusNotFound, "pane_not_found", paneClosedMessage)
	}
	// 原来的 pane 里跑着别的程序（Herdr 还报着 Agent 也一样）不算醒了：sessionRunningIn 只认跑着这个会话的。
	if newTab {
		// `claude -c`、`-r` 手动恢复时 argv 里没有会话编号，认不出是不是同一个会话：原来的终端里在跑 Claude 就不另起一份。
		// 终端已关闭、pane 编号已归别的终端的会话不看它。
		if row.ErrorCode != hibernationPaneClosed && pane.TerminalID == row.TerminalID {
			process, err := readPaneProcess(ctx, endpoint, row.PaneID)
			if err != nil {
				return wakeError(http.StatusBadGateway, "check_failed", "没能核对原来的终端，什么都没有输入，请重试")
			}
			if process.claudeRunning() && (pane.Agent == "claude" || (agent != nil && agent.Agent == "claude") || len(process.argv) > 0 && path.Base(process.argv[0]) == "claude") {
				return wakeError(http.StatusConflict, "claude_running", "原来的终端里正在运行 Claude（可能是手动恢复的），请先打开原终端确认")
			}
		}
		return a.wakeInNewTab(ctx, endpoint, host, row, pane.Label)
	}
	reason, err := wakeInPlaceBlocked(ctx, endpoint, *pane, row)
	if err != nil {
		return wakeError(http.StatusBadGateway, "check_failed", "没能核对原来的终端，什么都没有输入，请重试")
	}
	if reason != "" {
		body := map[string]any{"code": "wake_needs_new_tab", "error": wakeNeedsNewTabMessages[reason], "details": map[string]string{"reason": reason}}
		return wakeReply{status: http.StatusConflict, body: body, result: "needs_new_tab", code: reason}
	}
	return a.resumeIn(ctx, endpoint, host, row, *pane)
}

// sessionRunningIn 找 Herdr 认出了 Agent、前台正跑着这个会话的 pane：组长 argv 带着会话编号，或 Herdr 报的
// agent_session 是它。Herdr 的状态会晚一拍，只凭它不算，前台还得跑着程序。
func sessionRunningIn(ctx context.Context, endpoint herdr.Endpoint, snapshot herdr.Snapshot, sessionID string) *herdr.Pane {
	for index := range snapshot.Panes {
		pane := &snapshot.Panes[index]
		_, agent := hibernationTarget(snapshot, pane.ID)
		if agent == nil && pane.Agent == "" {
			continue
		}
		process, err := readPaneProcess(ctx, endpoint, pane.ID)
		if err != nil {
			continue
		}
		var evidence herdr.Agent
		if agent != nil {
			evidence = *agent
		}
		if process.runsSession(sessionID) || (process.claudeRunning() && hibernationSessionID(*pane, evidence) == sessionID) {
			return pane
		}
	}
	return nil
}

// wakeInPlaceBlocked 核对原来的 shell 能不能原样接住恢复命令，返回不能的原因。
func wakeInPlaceBlocked(ctx context.Context, endpoint herdr.Endpoint, pane herdr.Pane, row store.AgentHibernation) (string, error) {
	if pane.TerminalID != row.TerminalID {
		return "terminal_changed", nil
	}
	process, err := readPaneProcess(ctx, endpoint, row.PaneID)
	if err != nil {
		return "", err
	}
	if process.claudeRunning() {
		return "shell_busy", nil
	}
	if row.CWD == "" || (pane.CWD != row.CWD && pane.ForegroundCWD != row.CWD) {
		return "cwd_changed", nil
	}
	if row.ShellPrompt == "" {
		return "prompt_unknown", nil
	}
	screen, err := readVisibleScreen(ctx, endpoint, row.PaneID)
	if err != nil {
		return "", err
	}
	if shellPromptHash(screenparse.LastLine(screen)) != row.ShellPrompt {
		return "prompt_changed", nil
	}
	return "", nil
}

// wakeInNewTab 在会话的工作区新开一个标签页恢复，新 pane 沿用原 pane 的名字。任何失败都不关闭已经建好的 pane。
func (a *API) wakeInNewTab(ctx context.Context, endpoint herdr.Endpoint, host store.Host, row store.AgentHibernation, paneLabel string) wakeReply {
	params := map[string]any{"workspace_id": row.WorkspaceID, "cwd": row.CWD, "focus": false}
	if label := wakeTabLabel(paneLabel, row); label != "" {
		params["label"] = label
	}
	raw, err := endpoint.Call(ctx, "tab.create", params)
	if err != nil {
		var rejected *herdr.APIError
		if errors.As(err, &rejected) {
			return wakeError(http.StatusBadGateway, "start_failed", "Herdr 拒绝新建标签页（"+rejected.Message+"），什么都没有创建。请检查远程主机上的 Herdr 后重试")
		}
		return wakeReply{status: http.StatusBadGateway, body: apiError{Error: "创建结果不确定，不会自动重试。请先在工作台查看是否已出现新的标签页", Code: "start_failed"}, result: "create_unknown", code: "create_unknown"}
	}
	var created struct {
		Tab      herdr.Tab  `json:"tab"`
		RootPane herdr.Pane `json:"root_pane"`
	}
	_ = json.Unmarshal(raw, &created)
	launcher, _ := resumeCommand(row)
	result := startSessionResult{WorkspaceID: created.Tab.WorkspaceID, TabID: created.Tab.ID, PaneID: created.RootPane.ID, SessionID: row.SessionID, Launcher: launcher}
	if result.WorkspaceID == "" {
		result.WorkspaceID = row.WorkspaceID
	}
	if !safePaneID.MatchString(result.PaneID) {
		return wakeReply{status: http.StatusBadGateway, body: apiError{Error: "Herdr 的回应里没有新终端，不会自动重试。请先在工作台查看是否已出现新的标签页", Code: "start_failed"}, result: "pane_missing", code: "pane_missing"}
	}
	if paneLabel != "" {
		_, _ = endpoint.Call(ctx, "pane.rename", map[string]any{"pane_id": result.PaneID, "label": paneLabel}) // 没设上只是列表里显示自动标题，不影响恢复。
	}
	waitForShell(ctx, endpoint, result.PaneID)
	if outcome, reply := verifyNewPane(ctx, endpoint, startSessionInput{CWD: row.CWD, Launcher: launcher}, result); reply != nil {
		return wakeReply{status: reply.status, body: reply.body, result: outcome, code: outcome, target: result.PaneID}
	}
	target := herdr.Pane{ID: result.PaneID, WorkspaceID: result.WorkspaceID, TabID: result.TabID, TerminalID: created.RootPane.TerminalID}
	return a.resumeIn(ctx, endpoint, host, row, target)
}

// wakeTabLabel 是新标签页的标签，取网页上显示的会话名：pane 的名字、Agent 名，都没有时用 Claude 的终端标题
// （还没有主题时标题是 Claude Code）。超出新建会话标签的限制时不起名。
func wakeTabLabel(paneLabel string, row store.AgentHibernation) string {
	label := paneLabel
	if label == "" {
		label = row.Name
	}
	if title := strings.TrimSpace(row.Title); label == "" && title != "Claude Code" {
		label = title
	}
	if utf8.RuneCountInString(label) > sessionLabelMaxRune || hasControl(label) {
		return ""
	}
	return label
}

// resumeIn 在 target 里输入恢复命令并等 Claude 起来。输入前行记为 waking，发往原 pane 的输入照样拦住；
// 结果不确定或 Claude 没起来时记为 wake_failed。
func (a *API) resumeIn(ctx context.Context, endpoint herdr.Endpoint, host store.Host, row store.AgentHibernation, target herdr.Pane) wakeReply {
	moved := ""
	if target.ID != row.PaneID {
		moved = target.ID
	}
	if target.ID != row.PaneID {
		defer a.transitions.begin(host.ID, target.ID)()
	}
	launcher, line := resumeCommand(row)
	waking := row
	waking.State, waking.ErrorCode = store.HibernationWaking, ""
	if err := a.store.PutAgentHibernation(ctx, waking); err != nil {
		return wakeError(http.StatusInternalServerError, "database_error", "无法记录会话状态，什么都没有输入，请重试")
	}
	launch := store.AgentLaunch{HostID: host.ID, SessionID: row.SessionID, PaneID: target.ID, TerminalID: target.TerminalID, Launcher: launcher, AllowBypass: row.AllowBypass}
	if err := a.store.RecordAgentLaunch(ctx, launch); err != nil {
		a.logger.Warn("record agent launch", "error", err, "host_id", host.ID) // 记不下只是之后不能再休眠这个会话
	}
	// 输入的结果必须记下来，不随预算或访问授权取消；每次记录各自限时，等 Claude 的时间不算在内。
	recordContext := func() (context.Context, context.CancelFunc) {
		return context.WithTimeout(context.WithoutCancel(ctx), sessionAuditTimeout)
	}
	failed := func(code, message string) wakeReply {
		// 终端已关闭的会话退回原样，横幅留着可以重试或忽略；记成 wake_failed 会因为原 pane 不在被对账删掉。
		if row.State != store.HibernationFailed || row.ErrorCode != hibernationPaneClosed {
			row.State, row.ErrorCode = store.HibernationWakeFailed, code
		}
		recordCtx, cancelRecord := recordContext()
		defer cancelRecord()
		if err := a.store.PutAgentHibernation(recordCtx, row); err != nil {
			a.logger.Warn("record wake", "error", err, "host_id", host.ID, "pane_id", row.PaneID)
		}
		body := map[string]any{"code": "wake_failed", "error": message}
		if moved != "" {
			body["details"] = map[string]string{"workspace_id": target.WorkspaceID, "tab_id": target.TabID, "pane_id": target.ID}
		}
		return wakeReply{status: http.StatusBadGateway, body: body, result: "wake_failed", code: code, target: moved}
	}
	if _, err := endpoint.Call(ctx, "pane.send_input", map[string]any{"pane_id": target.ID, "text": line, "keys": []string{"Enter"}}); err != nil {
		var rejected *herdr.APIError
		if !errors.As(err, &rejected) {
			return failed("input_unknown", "恢复命令是否送达不确定，不会自动重试。请切到终端视图查看")
		}
		recordCtx, cancelRecord := recordContext()
		defer cancelRecord()
		if err := a.store.PutAgentHibernation(recordCtx, row); err != nil {
			a.logger.Warn("record wake", "error", err, "host_id", host.ID, "pane_id", row.PaneID)
		}
		reply := wakeError(http.StatusBadGateway, "wake_send_failed", "Herdr 拒绝输入恢复命令（"+rejected.Message+"），什么都没有输入，请重试")
		reply.target = moved
		return reply
	}
	mode, started := waitForResume(ctx, endpoint, target.ID, row.SessionID)
	if !started {
		return failed("resume_failed", "恢复命令已输入，但 Claude 没有启动起来。请切到终端视图查看原因")
	}
	recordCtx, cancelRecord := recordContext()
	defer cancelRecord()
	a.dropHibernation(recordCtx, host.ID, row.PaneID)
	reply := wakeReply{status: http.StatusOK, body: awakeBody(target), result: "awake", target: moved}
	if mode != "" && mode != row.PermissionMode {
		reply.modeSeen = mode
	}
	return reply
}

// waitForResume 等恢复的 Claude 画出输入框或对话框，返回模式行上的模式。Claude 起来过又退回 shell，或到时
// 都没起来，started 为 false；到时 Claude 还在跑但没认出输入框也算起来了。
// 前台组长的 argv 带着会话编号才算起来：新标签页的 shell 可能还在跑 rc，rc 里的命令也会占前台。
// 只看恢复命令那一行以下：非全屏退出的 Claude 把旧输入框留在了提示符上方。
func waitForResume(ctx context.Context, endpoint herdr.Endpoint, paneID, sessionID string) (mode string, started bool) {
	deadline := time.Now().Add(hibernationWakeWait)
	for {
		select {
		case <-ctx.Done():
			return "", started
		case <-time.After(hibernationExitPoll):
		}
		if process, err := readPaneProcess(ctx, endpoint, paneID); err == nil {
			if process.runsSession(sessionID) {
				started = true
			} else if started && !process.claudeRunning() {
				return "", false
			}
		}
		if started {
			if screen, err := readVisibleScreen(ctx, endpoint, paneID); err == nil {
				if fresh := screenparse.Below(screen, sessionID); screenparse.HasInputBox(fresh) || screenparse.LooksLikeDialog(fresh) {
					mode, _ = screenparse.PermissionMode(fresh)
					return mode, true
				}
			}
		}
		if time.Now().After(deadline) {
			return "", started
		}
	}
}
