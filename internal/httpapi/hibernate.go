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
	"sync/atomic"
	"time"
	"uuid"

	"github.com/go-chi/chi/v5"
	"github.com/riba2534/herdrx/internal/herdr"
	"github.com/riba2534/herdrx/internal/hostruntime"
	"github.com/riba2534/herdrx/internal/screenparse"
	"github.com/riba2534/herdrx/internal/store"
)

// 空闲休眠：主机开启后，后台循环把空闲超过阈值、没人在看的 Claude 会话 /exit 掉，释放进程；
// pane 和 shell 都保留，会话编号、启动器名字和权限模式记进 agent_hibernations，之后在同一个
// shell 里用 `<启动器> --resume <会话>` 恢复。
//
// 只在读屏和进程信息都核对过后输入一次 /exit 加回车，结果不确定不重按。行在 /exit 之前写下，
// 从那一刻起发往这个 pane 的 Claude 输入一律拦住，免得落进 shell。
// 前台进程的 argv 可能是 alias 展开后的完整命令（含网关地址和密钥），只在内存里解析启动参数，
// 不进数据库、日志、审计和错误信息。

const (
	hibernationInterval = 30 * time.Second
	hibernationPerRound = 3 // 每台主机每轮最多休眠几个，一次 /exit 要等好几秒
	// 因画面、进程或配置跳过的会话，这么久内不再尝试；会话有新动静时提前清掉。
	hibernationBackoff     = 6 * time.Hour
	hibernationPaneBudget  = 30 * time.Second
	hibernationOpenTimeout = 20 * time.Second
	hibernationWakeStale   = 2 * time.Minute
	hibernationMaxMinutes  = 7 * 24 * 60
)

// /exit 之后等前台回到 shell，Esc 之后等确认框消失；提示符行要这么久不变才算画完。只有测试会缩短这些值。
var (
	hibernationExitWait     = 15 * time.Second
	hibernationExitPoll     = 200 * time.Millisecond
	hibernationPromptSettle = 2 * time.Second
)

const hibernatedInputMessage = "这个会话已休眠，输入没有发出去，免得落进 shell。需要时可切到终端视图直接操作"

// hibernationPaneClosed 是原来的终端已经不在的失败码：/exit 后 pane 跟着关掉（根进程不是交互 shell，如 `sh -c 'claude; exit'`），
// 或 pane 换了终端却没有证据是 Herdr 重启后恢复的同一个。这种行留着给界面提示在新标签页恢复，直到用户恢复或忽略。
const hibernationPaneClosed = "pane_closed"

func hibernationKey(hostID, paneID string) string { return hostID + "\x00" + paneID }

// hibernationBlocksInput：除了 failed（Claude 多半还在），其余状态下 Claude 已经或正在离开 pane。
func hibernationBlocksInput(state string) bool { return state != store.HibernationFailed }

// exitUnconfirmed：/exit 可能已经发出，只是没等到 Claude 退出；它之后才退的话，字会落进 shell。
func exitUnconfirmed(row store.AgentHibernation) bool {
	return row.State == store.HibernationFailed && row.ErrorCode != hibernationPaneClosed
}

// viewerActivity 是一个页面最近一次有人操作的时刻（Unix 纳秒）。页面每次上报直接覆盖，可以往回改。
type viewerActivity struct{ at atomic.Int64 }

func (v *viewerActivity) set(at time.Time) { v.at.Store(at.UnixNano()) }

// paneViewers 记着哪些 pane 正开着画面视图或终端，各带所在页面的 viewerActivity；
// 页面开着、且 idle_minutes 内有人操作过的才算在看，不休眠。
type paneViewers struct {
	mu      sync.Mutex
	viewers map[string][]*viewerActivity
}

func (v *paneViewers) enter(hostID, paneID string, activity *viewerActivity) func() {
	key := hibernationKey(hostID, paneID)
	v.mu.Lock()
	if v.viewers == nil {
		v.viewers = make(map[string][]*viewerActivity)
	}
	v.viewers[key] = append(v.viewers[key], activity)
	v.mu.Unlock()
	return func() {
		v.mu.Lock()
		defer v.mu.Unlock()
		viewers := v.viewers[key]
		if i := slices.Index(viewers, activity); i >= 0 {
			viewers = slices.Delete(viewers, i, i+1)
		}
		if len(viewers) == 0 {
			delete(v.viewers, key)
		} else {
			v.viewers[key] = viewers
		}
	}
}

// watched：开着这个 pane 的页面里，有一个在 since 之后有人操作过。
func (v *paneViewers) watched(hostID, paneID string, since time.Time) bool {
	v.mu.Lock()
	defer v.mu.Unlock()
	for _, activity := range v.viewers[hibernationKey(hostID, paneID)] {
		if activity.at.Load() > since.UnixNano() {
			return true
		}
	}
	return false
}

type hibernationIdle struct {
	seq   int64
	since time.Time
}

// hibernationSkip 是被跳过的会话的退避：到 until 为止不再检查，会话又有动静（seq 变了）就提前结束。
type hibernationSkip struct {
	until time.Time
	seq   int64
}

// hibernationReason 是一个 pane 上次被跳过的会话和原因。
type hibernationReason struct{ sessionID, reason string }

// panePlace 是 pane 所在的标签页和终端。
type panePlace struct{ tabID, terminalID string }

// hibernationState 是循环自己的记忆，只在它的 goroutine 里用：每个空闲会话从哪一刻起没动静，
// 被跳过的会话退避到什么时候、上次因为什么跳过，会话记录读到了哪里，以及每台主机上一次读到的各 pane 位置。服务重启后从头计时。
type hibernationState struct {
	idle    map[string]hibernationIdle
	backoff map[string]hibernationSkip
	reasons map[string]hibernationReason
	logs    map[string]*hibernationLog
	seen    map[string]map[string]panePlace
}

func newHibernationState() *hibernationState {
	return &hibernationState{idle: make(map[string]hibernationIdle), backoff: make(map[string]hibernationSkip), reasons: make(map[string]hibernationReason),
		logs: make(map[string]*hibernationLog), seen: make(map[string]map[string]panePlace)}
}

// observed 记下这次快照里各 pane 的位置，返回上一次的；刚启动或中间没看到时为 nil。
func (s *hibernationState) observed(hostID string, snapshot herdr.Snapshot) map[string]panePlace {
	previous := s.seen[hostID]
	current := make(map[string]panePlace, len(snapshot.Panes))
	for _, pane := range snapshot.Panes {
		current[pane.ID] = panePlace{tabID: pane.TabID, terminalID: pane.TerminalID}
	}
	s.seen[hostID] = current
	return previous
}

// unobserved 记下这一轮没看到 pane。Herdr 没在运行不算：那期间没有 pane 可变，重启后的第一次快照仍和停下前的对照。
func (s *hibernationState) unobserved(hostID string, err error) {
	if !hostruntime.HerdrSocketUnavailable(err) {
		delete(s.seen, hostID)
	}
}

func hibernationIdleStatus(status string) bool { return status == "idle" || status == "done" }

// observe 记下这台主机的会话，返回空闲会话（idle/done）各自的起始时间。state_change_seq 变了就重新计时；
// 和跳过时不同就清掉退避，中间忙过、没被看到空闲也算。
func (s *hibernationState) observe(hostID string, agents []herdr.Agent, now time.Time) map[string]time.Time {
	since := make(map[string]time.Time)
	live := make(map[string]bool, len(agents))
	for _, agent := range agents {
		key := hibernationKey(hostID, agent.PaneID)
		live[key] = true
		if skip, ok := s.backoff[key]; ok && skip.seq != agent.StateChangeSeq {
			delete(s.backoff, key)
		}
		if !hibernationIdleStatus(agent.AgentStatus) {
			delete(s.idle, key)
			continue
		}
		previous, ok := s.idle[key]
		if !ok || previous.seq != agent.StateChangeSeq {
			previous = hibernationIdle{seq: agent.StateChangeSeq, since: now}
			s.idle[key] = previous
		}
		since[agent.PaneID] = previous.since
	}
	prefix := hostID + "\x00"
	for key := range s.idle {
		if strings.HasPrefix(key, prefix) && !live[key] {
			delete(s.idle, key)
		}
	}
	for key, skip := range s.backoff {
		if strings.HasPrefix(key, prefix) && (!live[key] || !now.Before(skip.until)) {
			delete(s.backoff, key)
		}
	}
	for key := range s.reasons {
		if strings.HasPrefix(key, prefix) && !live[key] {
			delete(s.reasons, key)
		}
	}
	for key := range s.logs {
		if strings.HasPrefix(key, prefix) && !live[key] {
			delete(s.logs, key)
		}
	}
	return since
}

// forgetHosts 丢掉不再需要访问的主机的记忆。
func (s *hibernationState) forgetHosts(live map[string]bool) {
	for key := range s.idle {
		if hostID, _, _ := strings.Cut(key, "\x00"); !live[hostID] {
			delete(s.idle, key)
		}
	}
	for key := range s.backoff {
		if hostID, _, _ := strings.Cut(key, "\x00"); !live[hostID] {
			delete(s.backoff, key)
		}
	}
	for key := range s.reasons {
		if hostID, _, _ := strings.Cut(key, "\x00"); !live[hostID] {
			delete(s.reasons, key)
		}
	}
	for key := range s.logs {
		if hostID, _, _ := strings.Cut(key, "\x00"); !live[hostID] {
			delete(s.logs, key)
		}
	}
	for hostID := range s.seen {
		if !live[hostID] {
			delete(s.seen, hostID)
		}
	}
}

// hibernationCandidates 挑出空闲够久的 Claude 会话，最久没动静的在前，最多 hibernationPerRound 个。
// Herdr 自己聚焦的标签页可能正开在电脑上，不碰。
func hibernationCandidates(snapshot herdr.Snapshot, since map[string]time.Time, excluded map[string]bool, idleFor time.Duration, now time.Time) []herdr.Agent {
	var candidates []herdr.Agent
	for _, agent := range snapshot.Agents {
		started, ok := since[agent.PaneID]
		if !ok || agent.Agent != "claude" || now.Sub(started) < idleFor || agent.TabID == snapshot.FocusedTabID || excluded[agent.PaneID] {
			continue
		}
		candidates = append(candidates, agent)
	}
	slices.SortStableFunc(candidates, func(a, b herdr.Agent) int { return since[a.PaneID].Compare(since[b.PaneID]) })
	return candidates[:min(len(candidates), hibernationPerRound)]
}

func (a *API) monitorHibernation(ctx context.Context) {
	ticker := time.NewTicker(hibernationInterval)
	defer ticker.Stop()
	state := newHibernationState()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			a.hibernateHosts(ctx, state, time.Now())
		}
	}
}

// hibernateHosts 依次访问开启了休眠、或还有休眠记录的主机。
func (a *API) hibernateHosts(ctx context.Context, state *hibernationState, now time.Time) {
	hosts, err := a.store.HibernationHosts(ctx)
	if err != nil {
		a.logger.Warn("list hibernation hosts", "error", err)
		return
	}
	live := make(map[string]bool, len(hosts))
	for _, item := range hosts {
		if ctx.Err() != nil {
			return
		}
		live[item.Host.ID] = true
		a.hibernateHost(ctx, state, item, now)
	}
	state.forgetHosts(live)
}

func (a *API) hibernateHost(ctx context.Context, state *hibernationState, item store.HibernationHost, now time.Time) {
	host := item.Host
	lease, err := a.access.attach(ctx, host.OwnerID, "")
	if err != nil {
		state.unobserved(host.ID, err)
		return
	}
	defer lease.release()
	lease.hostID.Store(&host.ID)
	ctx = lease.ctx
	openCtx, cancel := context.WithTimeout(ctx, hibernationOpenTimeout)
	defer cancel()
	endpoint, err := a.hosts.Open(openCtx, host)
	if err != nil {
		state.unobserved(host.ID, err)
		return
	}
	defer endpoint.Close()
	snapshot, err := endpoint.Snapshot(openCtx)
	if err == nil {
		err = lease.check()
	}
	if err != nil {
		state.unobserved(host.ID, err)
		return
	}
	previous := state.observed(host.ID, snapshot)
	rows, err := a.store.AgentHibernations(ctx, host.ID)
	if err != nil {
		a.logger.Warn("load hibernations", "error", err, "host_id", host.ID)
		return
	}
	for paneID, row := range rows {
		if !a.reconcileHibernation(ctx, host.OwnerID, endpoint, snapshot, previous, row) {
			delete(rows, paneID)
		}
	}
	live := make(map[string]bool, len(snapshot.Panes))
	for _, pane := range snapshot.Panes {
		live[pane.ID] = true
	}
	if err := a.store.PruneKeepAwake(ctx, host.ID, live); err != nil {
		a.logger.Warn("prune keep-awake panes", "error", err, "host_id", host.ID)
	}
	since := state.observe(host.ID, snapshot.Agents, now)
	if !item.Settings.Enabled {
		return
	}
	keepAwake, err := a.store.KeepAwakePanes(ctx, host.ID)
	if err != nil {
		return
	}
	excluded := keepAwake
	for paneID := range rows {
		excluded[paneID] = true
	}
	idleFor := time.Duration(item.Settings.IdleMinutes) * time.Minute
	for _, agent := range snapshot.Agents {
		key := hibernationKey(host.ID, agent.PaneID)
		if _, ok := state.backoff[key]; ok || a.viewers.watched(host.ID, agent.PaneID, now.Add(-idleFor)) {
			excluded[agent.PaneID] = true
		}
	}
	for _, agent := range hibernationCandidates(snapshot, since, excluded, idleFor, now) {
		if ctx.Err() != nil {
			return
		}
		outcome, until := a.hibernationActivity(ctx, state, host, item.Settings, endpoint, snapshot, agent, now)
		audited := outcome != ""
		if outcome == "" {
			outcome, audited = a.hibernatePane(ctx, host, item.Settings, endpoint, agent)
			until = now.Add(hibernationBackoff)
		}
		switch outcome {
		case store.HibernationHibernated, store.HibernationFailed, "busy", "changed", "watched", "scanning":
		default:
			state.backoff[hibernationKey(host.ID, agent.PaneID)] = hibernationSkip{until: until, seq: agent.StateChangeSeq}
			a.logger.Info("hibernation skipped", "host_id", host.ID, "pane_id", agent.PaneID, "reason", outcome)
			a.auditSkip(ctx, state, host, snapshot, agent, outcome, audited)
		}
	}
}

// auditSkip 把跳过的原因记进审计。同一会话原因变了才记：退避到期后又因为同样的原因跳过，不再记一条。
// audited 是这次已经自己记过（会话记录、退出时的结果），只更新记忆。
func (a *API) auditSkip(ctx context.Context, state *hibernationState, host store.Host, snapshot herdr.Snapshot, agent herdr.Agent, reason string, audited bool) {
	var pane herdr.Pane
	if found, _ := hibernationTarget(snapshot, agent.PaneID); found != nil {
		pane = *found
	}
	key, note := hibernationKey(host.ID, agent.PaneID), hibernationReason{sessionID: hibernationSessionID(pane, agent), reason: reason}
	if state.reasons[key] == note {
		return
	}
	state.reasons[key] = note
	if audited {
		return
	}
	encoded, _ := json.Marshal(map[string]any{"pane_id": agent.PaneID, "session_id": note.sessionID, "result": reason})
	a.store.Audit(ctx, host.OwnerID, "agent.hibernate", "host", host.ID, "", string(encoded))
}

// hibernationScreen 核对画面：有对话框、输入框里有字或有后台任务时返回跳过的原因；
// 否则返回模式行上的权限模式，读不出模式也跳过（恢复时不能降级）。
func hibernationScreen(ansi string) (reason, mode string) {
	switch {
	case screenparse.ParseDialog(ansi) != nil || screenparse.LooksLikeDialog(ansi):
		return "dialog", ""
	case screenparse.HasDraft(ansi):
		return "draft", ""
	case screenparse.HasBackgroundWork(ansi):
		return "background", ""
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

// hibernationLaunch 是恢复会话要用的启动方式。known 为 false 时启动器未知，恢复时用 claude。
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

// hibernatePane 核对一个候选会话后让它退出，返回结果：hibernated、failed，或跳过的原因；第二个值是这个结果自己记过审计（走到了退出那一步）。
func (a *API) hibernatePane(ctx context.Context, host store.Host, settings store.HibernationSettings, endpoint herdr.Endpoint, candidate herdr.Agent) (string, bool) {
	ctx, cancel := context.WithTimeout(ctx, hibernationPaneBudget)
	defer cancel()
	paneID := candidate.PaneID
	// 和带防护的发送、卡片作答共用一把锁：核对画面到输入 /exit 之间不能有别的输入插进来。
	lockCtx, cancelLock := context.WithTimeout(ctx, time.Second)
	unlock, err := a.prompts.answers.lock(lockCtx, host.ID+"\x00"+paneID)
	cancelLock()
	if err != nil {
		return "busy", false
	}
	defer unlock()
	if _, err := a.store.AgentHibernation(ctx, host.ID, paneID); err == nil {
		return "changed", false
	} else if !errors.Is(err, store.ErrNotFound) {
		return "database_error", false
	}
	snapshot, err := endpoint.Snapshot(ctx)
	if err != nil {
		return "read_failed", false
	}
	pane, agent := hibernationTarget(snapshot, paneID)
	if pane == nil || agent == nil || agent.Agent != "claude" || agent.StateChangeSeq != candidate.StateChangeSeq || !hibernationIdleStatus(agent.AgentStatus) || pane.TerminalID == "" {
		return "changed", false
	}
	screen, err := readVisibleScreen(ctx, endpoint, paneID)
	if err != nil {
		return "read_failed", false
	}
	reason, mode := hibernationScreen(screen)
	if reason != "" {
		return reason, false
	}
	process, err := readPaneProcess(ctx, endpoint, paneID)
	if err != nil {
		return "read_failed", false
	}
	// Claude 必须是 shell 里输入启动的，退出后 pane 才会留着。
	if !process.claudeRunning() {
		return "not_child", false
	}
	sessionID := hibernationSessionID(*pane, *agent)
	if sessionID == "" {
		return "no_session", false
	}
	launch := a.hibernationLauncher(ctx, host.ID, *pane, process.argv)
	if !launch.known && !settings.AllowUnknownLauncher {
		return "launcher_unknown", false
	}
	if mode == "bypassPermissions" && !launch.allowBypass {
		return "bypass_unrestorable", false
	}
	// --dangerously-skip-permissions 压过 --permission-mode，恢复后会比休眠前宽。
	if launch.bypass && mode != "bypassPermissions" {
		return "mode_unrestorable", false
	}
	idleFor := time.Duration(settings.IdleMinutes) * time.Minute
	if a.viewers.watched(host.ID, paneID, time.Now().Add(-idleFor)) {
		return "watched", false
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
		AgentStatus: status, StateChangeSeq: agent.StateChangeSeq, ClaudePID: process.group, State: store.HibernationHibernating}
	if err := a.store.PutAgentHibernation(ctx, row); err != nil {
		return "database_error", false
	}
	// 行写下后 Web 的输入会被拦住；再读一屏，确认核对之后没人往输入框里打过字。
	if screen, err := readVisibleScreen(ctx, endpoint, paneID); err != nil {
		a.dropHibernation(ctx, host.ID, paneID)
		return "read_failed", false
	} else if again, _ := hibernationScreen(screen); again != "" {
		a.dropHibernation(ctx, host.ID, paneID)
		return again, false
	}
	state, code := exitClaude(ctx, endpoint, paneID, process.shellPID)
	if state == store.HibernationHibernated {
		row.ShellPrompt = settledShellPrompt(ctx, endpoint, paneID, sessionID)
		if row.ShellPrompt != "" {
			row.PrefillPrompt = a.prefillResume(ctx, endpoint, row, idleFor)
		}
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
	// claude_pid 让唤醒后的旧 uds 地址还能找回会话。
	details := map[string]any{"pane_id": paneID, "session_id": sessionID, "launcher": launch.launcher, "permission_mode": mode, "result": outcome, "claude_pid": process.group}
	if code != "" {
		details["error_code"] = code
	}
	if row.PrefillPrompt != "" {
		details["prefilled"] = true
	}
	encoded, _ := json.Marshal(details)
	a.store.Audit(recordCtx, host.OwnerID, "agent.hibernate", "host", host.ID, "", string(encoded))
	return outcome, true
}

// auditReconciledHibernation 补记对账时才确认的休眠：退出当时没确认，或写结果前服务停了。
// reconciled_from 让统计能单独数出这类。
func (a *API) auditReconciledHibernation(ctx context.Context, ownerID string, previous store.AgentHibernation) {
	from := previous.ErrorCode
	if from == "" {
		from = previous.State
	}
	details := map[string]any{"pane_id": previous.PaneID, "session_id": previous.SessionID, "launcher": previous.Launcher, "permission_mode": previous.PermissionMode,
		"result": store.HibernationHibernated, "claude_pid": previous.ClaudePID, "reconciled_from": from}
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
	time.Sleep(promptSubmitSettle)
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
func settledShellPrompt(ctx context.Context, endpoint herdr.Endpoint, paneID, sessionID string) string {
	return settledHash(ctx, endpoint, paneID, func(screen string) string {
		if line := screenparse.LastLine(screen); !strings.Contains(line, sessionID) {
			return line
		}
		return ""
	})
}

// prefillResume 在没人看着的 shell 提示符后输入恢复命令、不按回车：用户在终端里按一次回车就恢复，网页唤醒只补回车。
// 返回输入后那几行的哈希；没有输入或画面对不上时为空，不重试。
func (a *API) prefillResume(ctx context.Context, endpoint herdr.Endpoint, row store.AgentHibernation, idleFor time.Duration) string {
	snapshot, err := endpoint.Snapshot(ctx)
	if err != nil {
		return ""
	}
	pane, _ := hibernationTarget(snapshot, row.PaneID)
	if pane == nil || pane.TerminalID != row.TerminalID || pane.TabID == snapshot.FocusedTabID || a.viewers.watched(row.HostID, row.PaneID, time.Now().Add(-idleFor)) {
		return ""
	}
	if process, err := readPaneProcess(ctx, endpoint, row.PaneID); err != nil || process.claudeRunning() {
		return ""
	}
	if screen, err := readVisibleScreen(ctx, endpoint, row.PaneID); err != nil || shellPromptHash(screenparse.LastLine(screen)) != row.ShellPrompt {
		return ""
	}
	_, line := resumeCommand(row)
	if _, err := endpoint.Call(ctx, "pane.send_input", map[string]any{"pane_id": row.PaneID, "text": line, "keys": []string{}}); err != nil {
		return ""
	}
	return settledHash(ctx, endpoint, row.PaneID, func(screen string) string { return screenparse.RowsEndingWith(screen, line) })
}

// settledHash 等 pick 从画面取出的文字连续 hibernationPromptSettle 不变，返回它的哈希；取不到或等不到为空。
func settledHash(ctx context.Context, endpoint herdr.Endpoint, paneID string, pick func(screen string) string) string {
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
		text := pick(screen)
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

// hibernationRestoreGap 说明换了终端的 pane 为什么不能认作 Herdr 重启后恢复的同一个，能认时为空。
// 只认循环连续看到的重启：上一次读到时它还是原来的终端，这次各 pane 原样回到原来的标签页，不多不少。
func hibernationRestoreGap(previous map[string]panePlace, snapshot herdr.Snapshot, row store.AgentHibernation) string {
	if place, ok := previous[row.PaneID]; !ok || place.terminalID != row.TerminalID {
		return "observation_gap"
	}
	if len(snapshot.Panes) != len(previous) {
		return "not_restored"
	}
	for _, pane := range snapshot.Panes {
		if place, ok := previous[pane.ID]; !ok || place.tabID != pane.TabID {
			return "not_restored"
		}
	}
	return ""
}

// hibernationNext 是一行休眠记录对照 pane 现状的去向。running 只在 Herdr 还报着 Agent 时才查过：
// Herdr 的 Agent 状态可能比进程退出晚一拍。restored 是 pane 换了终端时有没有 Herdr 重启并恢复原样的证据。
func hibernationNext(row store.AgentHibernation, pane *herdr.Pane, agent *herdr.Agent, running, restored bool, now time.Time) (store.AgentHibernation, hibernationAction) {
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
	action := hibernationKeep
	if pane.TerminalID != row.TerminalID {
		if pane.CWD == "" || pane.CWD != row.CWD {
			return row, hibernationSupersede
		}
		// 同一目录不算证据：改绑错了，恢复命令会打进无关的 shell；当作终端已关闭只是换到新标签页恢复。
		if !restored {
			row.State, row.ErrorCode, row.TerminalID = store.HibernationFailed, hibernationPaneClosed, pane.TerminalID
			return row, hibernationUnbind
		}
		row.TerminalID = pane.TerminalID
		action = hibernationPut
	}
	switch row.State {
	case store.HibernationHibernating, store.HibernationFailed:
		row.State, row.ErrorCode = store.HibernationHibernated, ""
		action = hibernationPut
	case store.HibernationWaking:
		if now.Sub(row.UpdatedAt) > hibernationWakeStale {
			row.State, row.ErrorCode = store.HibernationWakeFailed, "wake_timeout"
			action = hibernationPut
		}
	}
	return row, action
}

// reconcileHibernation 让一行记录跟上 pane 的现状，返回这行是否还在。读不到进程信息或拿不到锁时原样保留。
// previous 是上一次读到的各 pane 位置，用来认 Herdr 重启。
func (a *API) reconcileHibernation(ctx context.Context, ownerID string, endpoint herdr.Endpoint, snapshot herdr.Snapshot, previous map[string]panePlace, row store.AgentHibernation) bool {
	pane, agent := hibernationTarget(snapshot, row.PaneID)
	ctx, cancel := context.WithTimeout(ctx, hibernationOpenTimeout)
	defer cancel()
	lockCtx, cancelLock := context.WithTimeout(ctx, time.Second)
	unlock, err := a.prompts.answers.lock(lockCtx, row.HostID+"\x00"+row.PaneID)
	cancelLock()
	if err != nil {
		return true
	}
	defer unlock()
	current, err := a.store.AgentHibernation(ctx, row.HostID, row.PaneID)
	if errors.Is(err, store.ErrNotFound) {
		return false
	}
	if err != nil || !current.UpdatedAt.Equal(row.UpdatedAt) {
		return true
	}
	var process paneProcess
	if pane != nil && (agent != nil || pane.Agent != "") {
		if process, err = readPaneProcess(ctx, endpoint, row.PaneID); err != nil {
			return true
		}
	}
	running := process.claudeRunning()
	gap := hibernationRestoreGap(previous, snapshot, current)
	next, action := hibernationNext(current, pane, agent, running, gap == "", time.Now())
	switch action {
	case hibernationDelete, hibernationSupersede:
		if err := a.store.DeleteAgentHibernation(ctx, row.HostID, row.PaneID); err != nil {
			return true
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
		return false
	case hibernationPut, hibernationUnbind:
		if err := a.store.PutAgentHibernation(ctx, next); err != nil {
			a.logger.Warn("update hibernation", "error", err, "host_id", row.HostID, "pane_id", row.PaneID)
		} else if action == hibernationUnbind {
			encoded, _ := json.Marshal(map[string]any{"pane_id": current.PaneID, "session_id": current.SessionID, "result": "terminal_changed", "reason": gap})
			a.store.Audit(ctx, ownerID, "agent.hibernate", "host", current.HostID, "", string(encoded))
		} else if next.State == store.HibernationHibernated && current.State != store.HibernationHibernated {
			a.auditReconciledHibernation(ctx, ownerID, current)
		}
	}
	return true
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

// resumeChecks 记着当场对账后行还留着的 pane（没对上或拿不到锁）：一个休眠间隔内交给休眠循环，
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
		if now.Sub(at) >= hibernationInterval {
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

// reconcileResumed 在 Herdr 一报出 Agent 时就对账，不等休眠循环那一轮：在终端里手动恢复后，界面一两秒内变回醒着。
// 返回是否删掉了记录。叠上去的行终端都对得上，不需要上一次的位置；waking、hibernating 由持锁的那一方收尾。
func (a *API) reconcileResumed(ctx context.Context, ownerID string, endpoint herdr.Endpoint, snapshot herdr.Snapshot, overlaid map[string]store.AgentHibernation) bool {
	removed, now := false, time.Now()
	for paneID, row := range overlaid {
		if row.State != store.HibernationHibernated && row.State != store.HibernationWakeFailed {
			continue
		}
		pane, agent := hibernationTarget(snapshot, paneID)
		if pane == nil || (pane.Agent != "claude" && (agent == nil || agent.Agent != "claude")) {
			continue
		}
		key := hibernationKey(row.HostID, paneID)
		if !a.resumeChecks.due(key, now) {
			continue
		}
		if a.reconcileHibernation(ctx, ownerID, endpoint, snapshot, nil, row) {
			a.resumeChecks.kept(key, now)
		} else {
			removed = true
		}
	}
	return removed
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

// hibernationStatus 是工作台快照里附带的休眠信息：主机是否开启、各 pane 的休眠状态和休眠前的模式、保持唤醒的 pane、pane 已关闭的会话。
func (a *API) hibernationStatus(ctx context.Context, ownerID, hostID string, overlaid map[string]store.AgentHibernation) map[string]any {
	states, modes := make(map[string]string), make(map[string]string)
	for paneID, row := range overlaid {
		states[paneID], modes[paneID] = row.State, row.PermissionMode
	}
	settings, err := a.store.HibernationSettings(ctx, ownerID, hostID)
	keepAwake := []string{}
	if panes, keepErr := a.store.KeepAwakePanes(ctx, hostID); keepErr == nil {
		for paneID := range panes {
			keepAwake = append(keepAwake, paneID)
		}
		slices.Sort(keepAwake)
	}
	return map[string]any{"enabled": err == nil && settings.Enabled, "panes": states, "modes": modes, "keep_awake": keepAwake, "closed": a.closedHibernations(ctx, hostID)}
}

// dismissClosedHibernation 忽略一个 pane 已关闭的休眠会话：只删记录，会话记录文件不动。别的状态的行不能删，删了发往 shell 的输入就不拦了。
func (a *API) dismissClosedHibernation(writer http.ResponseWriter, request *http.Request) {
	host, paneID, ok := a.paneTarget(writer, request)
	if !ok {
		return
	}
	ctx := request.Context()
	unlock, err := a.prompts.answers.lock(ctx, host.ID+"\x00"+paneID)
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

// paneHibernated：这个 pane 的 Claude 已经或正在退出，发往它的 Claude 输入要拦住。读不了数据库时也拦。
func (a *API) paneHibernated(ctx context.Context, hostID, paneID string) bool {
	row, err := a.store.AgentHibernation(ctx, hostID, paneID)
	if errors.Is(err, store.ErrNotFound) {
		return false
	}
	return err != nil || hibernationBlocksInput(row.State)
}

func (a *API) hostHibernation(writer http.ResponseWriter, request *http.Request) {
	host, err := a.ownedHost(request)
	if err != nil {
		writeError(writer, http.StatusNotFound, "host_not_found", "主机不存在或无权访问")
		return
	}
	settings, err := a.store.HibernationSettings(request.Context(), host.OwnerID, host.ID)
	if err != nil {
		writeError(writer, http.StatusInternalServerError, "database_error", "无法读取休眠设置，请重试")
		return
	}
	panes, err := a.store.KeepAwakePanes(request.Context(), host.ID)
	if err != nil {
		writeError(writer, http.StatusInternalServerError, "database_error", "无法读取休眠设置，请重试")
		return
	}
	keepAwake := make([]string, 0, len(panes))
	for paneID := range panes {
		keepAwake = append(keepAwake, paneID)
	}
	slices.Sort(keepAwake)
	writeJSON(writer, http.StatusOK, map[string]any{"settings": settings, "keep_awake": keepAwake})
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

func (a *API) setHostHibernation(writer http.ResponseWriter, request *http.Request) {
	var input struct {
		Enabled              bool `json:"enabled"`
		IdleMinutes          int  `json:"idle_minutes"`
		CollabHours          int  `json:"collab_hours"`
		AllowUnknownLauncher bool `json:"allow_unknown_launcher"`
	}
	if err := decodeJSON(request, &input); err != nil {
		writeError(writer, http.StatusBadRequest, "invalid_request", "休眠设置无效，请检查后重试")
		return
	}
	if input.IdleMinutes < 1 || input.IdleMinutes > hibernationMaxMinutes {
		writeError(writer, http.StatusBadRequest, "invalid_idle_minutes", "空闲时间须为 1–10080 分钟")
		return
	}
	if input.CollabHours < 1 || input.CollabHours > hibernationMaxCollabHours {
		writeError(writer, http.StatusBadRequest, "invalid_collab_hours", "协作后保持唤醒的时间须为 1–168 小时")
		return
	}
	settings := store.HibernationSettings{Enabled: input.Enabled, IdleMinutes: input.IdleMinutes, CollabHours: input.CollabHours, AllowUnknownLauncher: input.AllowUnknownLauncher}
	saved, err := a.store.SetHibernationSettings(request.Context(), userFromContext(request.Context()).ID, chi.URLParam(request, "hostID"), settings)
	if errors.Is(err, store.ErrNotFound) {
		writeError(writer, http.StatusNotFound, "host_not_found", "主机不存在或无权修改")
		return
	}
	if err != nil {
		writeError(writer, http.StatusInternalServerError, "database_error", "无法保存休眠设置，请重试")
		return
	}
	a.audit(request, "host.hibernation", "host", chi.URLParam(request, "hostID"), saved)
	writeJSON(writer, http.StatusOK, map[string]any{"settings": saved})
}

func (a *API) setPaneKeepAwake(writer http.ResponseWriter, request *http.Request) {
	host, paneID, ok := a.paneTarget(writer, request)
	if !ok {
		return
	}
	var input struct {
		On bool `json:"on"`
	}
	if err := decodeJSON(request, &input); err != nil {
		writeError(writer, http.StatusBadRequest, "invalid_request", "设置无效，请刷新后重试")
		return
	}
	if err := a.store.SetKeepAwake(request.Context(), host.OwnerID, host.ID, paneID, input.On); err != nil {
		writeError(writer, http.StatusInternalServerError, "database_error", "无法保存「保持唤醒」，请重试")
		return
	}
	a.audit(request, "pane.keep_awake", "host", host.ID, map[string]any{"pane_id": paneID, "on": input.On})
	writeJSON(writer, http.StatusOK, map[string]any{"pane_id": paneID, "on": input.On})
}
