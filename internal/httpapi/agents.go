package httpapi

import (
	"cmp"
	"context"
	"errors"
	"net/http"
	"slices"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/riba2534/herdrx/internal/agentstate"
	"github.com/riba2534/herdrx/internal/herdr"
	"github.com/riba2534/herdrx/internal/hostruntime"
	"github.com/riba2534/herdrx/internal/store"
)

// The overview reads every host of the user on each refresh. Bound both the
// fan-out and each host, so one slow or dead host only costs its own row.
var agentOverviewHostTimeout = 8 * time.Second

const agentOverviewWorkers = 4

type agentOverviewItem struct {
	HostID         string `json:"host_id"`
	HostName       string `json:"host_name"`
	PaneID         string `json:"pane_id"`
	WorkspaceID    string `json:"workspace_id"`
	TabID          string `json:"tab_id"`
	WorkspaceLabel string `json:"workspace_label,omitempty"`
	WorkspaceIndex int    `json:"workspace_index"` // Position in Herdr's workspace list, the order the desktop sidebar shows.
	TabLabel       string `json:"tab_label,omitempty"`
	Agent          string `json:"agent"`
	Name           string `json:"name,omitempty"`
	Label          string `json:"label,omitempty"`
	Title          string `json:"title,omitempty"`
	AgentStatus    string `json:"agent_status"`
	Attention      string `json:"attention"`
	StateChangeSeq int64  `json:"state_change_seq"`
	CWD            string `json:"cwd,omitempty"`
	Hibernation    string `json:"hibernation,omitempty"` // Hibernation state; empty while Claude runs.
	SessionID      string `json:"session_id,omitempty"`  // Claude session Herdr reports, as hibernationSessionID reads it; hibernate requests carry it.

	activeAt                   time.Time
	workspaceNumber, tabNumber int
}

// agentOverviewTerminal is a pane without an Agent, listed so phones can open
// plain terminals from the same overview.
type agentOverviewTerminal struct {
	HostID         string `json:"host_id"`
	HostName       string `json:"host_name"`
	PaneID         string `json:"pane_id"`
	WorkspaceID    string `json:"workspace_id"`
	TabID          string `json:"tab_id"`
	WorkspaceLabel string `json:"workspace_label,omitempty"`
	TabLabel       string `json:"tab_label,omitempty"`
	Label          string `json:"label,omitempty"`
	Title          string `json:"title,omitempty"`
	CWD            string `json:"cwd,omitempty"`
}

// agentOverviewClosed is a hibernated session whose pane closed with it; phones
// offer to resume it in a new tab.
type agentOverviewClosed struct {
	HostID   string `json:"host_id"`
	HostName string `json:"host_name"`
	closedHibernation
}

type agentOverviewHost struct {
	HostID   string `json:"host_id"`
	HostName string `json:"host_name"`
	Status   string `json:"status"`
	Error    string `json:"error,omitempty"`
}

func (a *API) agentRoutes(router chi.Router) {
	router.Get("/", a.listAgents)
	router.With(a.requireCSRF).Post("/seen", a.markAgentSeen)
}

// listAgents only reads Herdr snapshots and never changes a Herdr session. It
// writes to the database only to prune the user's own read markers of panes
// that are gone, and to bring hibernation records up to date with what it read
// (reconciledOverlay): a session resumed in the terminal, an exit confirmed
// late, a pane that closed or changed terminal.
func (a *API) listAgents(writer http.ResponseWriter, request *http.Request) {
	ctx := request.Context()
	userID := userFromContext(ctx).ID
	hosts, err := a.store.ListHosts(ctx, userID)
	if err != nil {
		writeError(writer, http.StatusInternalServerError, "database_error", "无法读取主机列表，请稍后重试")
		return
	}
	seen, err := a.store.AgentSeenForUser(ctx, userID)
	if err != nil {
		writeError(writer, http.StatusInternalServerError, "database_error", "无法读取已读标记，请稍后重试")
		return
	}
	now := time.Now()
	results := make([]agentOverviewHost, len(hosts))
	agents := make([][]agentOverviewItem, len(hosts))
	terminals := make([][]agentOverviewTerminal, len(hosts))
	indexes := make(chan int)
	var workers sync.WaitGroup
	for range min(agentOverviewWorkers, len(hosts)) {
		workers.Go(func() {
			for index := range indexes {
				results[index], agents[index], terminals[index] = a.collectHostAgents(ctx, userID, hosts[index], seen, now)
			}
		})
	}
	for index := range hosts {
		indexes <- index
	}
	close(indexes)
	workers.Wait()

	items := []agentOverviewItem{}
	for _, hostAgents := range agents {
		items = append(items, hostAgents...)
	}
	sortAgentOverview(items)
	terminalItems := []agentOverviewTerminal{}
	for _, hostTerminals := range terminals {
		terminalItems = append(terminalItems, hostTerminals...)
	}
	attention := 0
	for _, item := range items {
		if agentstate.NeedsAttention(item.Attention) {
			attention++
		}
	}
	closed := []agentOverviewClosed{}
	for _, host := range hosts {
		for _, item := range a.closedHibernations(ctx, host.ID) {
			closed = append(closed, agentOverviewClosed{HostID: host.ID, HostName: host.Name, closedHibernation: item})
		}
	}
	writeJSON(writer, http.StatusOK, map[string]any{"agents": items, "terminals": terminalItems, "hosts": results, "attention_count": attention, "closed": closed})
}

func (a *API) collectHostAgents(ctx context.Context, userID string, host store.Host, seen map[string]store.AgentSeen, now time.Time) (agentOverviewHost, []agentOverviewItem, []agentOverviewTerminal) {
	result := agentOverviewHost{HostID: host.ID, HostName: host.Name, Status: "ok"}
	ctx, cancel := context.WithTimeout(ctx, agentOverviewHostTimeout)
	defer cancel()
	endpoint, err := a.hosts.OpenUnlessFailing(ctx, host)
	if err != nil {
		result.Status, result.Error = "error", agentOverviewConnectError(ctx, err)
		return result, nil, nil
	}
	defer endpoint.Close()
	snapshot, err := endpoint.Snapshot(ctx)
	if err != nil {
		result.Status = "error"
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			result.Error = "读取 Herdr 状态超时，请打开主机查看连接状态"
		} else {
			result.Error = "无法读取 Herdr 状态，请打开主机确认 Herdr 正在运行"
		}
		return result, nil, nil
	}
	view, overlaid := a.reconciledOverlay(ctx, userID, host.ID, endpoint, snapshot)
	snapshot, activeAt, _ := a.observeAgents(host.ID, view, now)
	panes := make(map[string]herdr.Pane, len(snapshot.Panes))
	for _, pane := range snapshot.Panes {
		panes[pane.ID] = pane
	}
	// Markers were loaded already; only touch the database when one is stale.
	// Failing to prune only leaves stale rows behind; the overview is still right.
	for _, marker := range seen {
		if _, ok := panes[marker.PaneID]; marker.HostID == host.ID && !ok {
			live := make(map[string]bool, len(panes))
			for paneID := range panes {
				live[paneID] = true
			}
			_ = a.store.PruneAgentSeen(ctx, userID, host.ID, live)
			break
		}
	}
	items := hostAgentItems(host, snapshot, panes, seen)
	for index := range items {
		items[index].activeAt = activeAt[items[index].PaneID]
		items[index].Hibernation = overlaid[items[index].PaneID].State
	}
	return result, items, hostTerminalItems(host, snapshot)
}

func agentOverviewConnectError(ctx context.Context, err error) string {
	detail := hostruntime.DescribeError(err)
	switch {
	case detail.Code == "host_key_unknown":
		return "需要确认 SSH 主机指纹，请打开主机核对后再查看"
	case detail.Permanent || detail.Code == "host_capacity":
		return detail.Error()
	case errors.Is(ctx.Err(), context.DeadlineExceeded):
		return "连接主机超时，请打开主机查看连接状态"
	default:
		return "无法连接主机，请打开主机查看连接状态"
	}
}

func hostAgentItems(host store.Host, snapshot herdr.Snapshot, panes map[string]herdr.Pane, seen map[string]store.AgentSeen) []agentOverviewItem {
	workspaces := make(map[string]herdr.Workspace, len(snapshot.Workspaces))
	workspaceIndexes := make(map[string]int, len(snapshot.Workspaces))
	for index, workspace := range snapshot.Workspaces {
		workspaces[workspace.ID] = workspace
		workspaceIndexes[workspace.ID] = index
	}
	tabs := make(map[string]herdr.Tab, len(snapshot.Tabs))
	for _, tab := range snapshot.Tabs {
		tabs[tab.ID] = tab
	}
	items := make([]agentOverviewItem, 0, len(snapshot.Agents))
	for _, agent := range snapshot.Agents {
		seenSeq := int64(-1)
		if marker, ok := seen[store.AgentSeenKey(host.ID, agent.PaneID)]; ok {
			seenSeq = marker.StateChangeSeq
		}
		pane := panes[agent.PaneID]
		cwd := agent.CWD
		if cwd == "" {
			cwd = pane.CWD
		}
		workspace, tab := workspaces[agent.WorkspaceID], tabs[agent.TabID]
		items = append(items, agentOverviewItem{
			HostID: host.ID, HostName: host.Name, PaneID: agent.PaneID,
			WorkspaceID: agent.WorkspaceID, TabID: agent.TabID,
			WorkspaceLabel: workspace.Label, WorkspaceIndex: workspaceIndexes[agent.WorkspaceID], TabLabel: tab.Label,
			Agent: agent.Agent, Name: agent.Name, Label: pane.Label, Title: pane.TerminalTitleStripped,
			AgentStatus: agent.AgentStatus, StateChangeSeq: agent.StateChangeSeq, CWD: cwd, SessionID: hibernationSessionID(pane, agent),
			Attention:       agentstate.Classify(agent.AgentStatus, agent.StateChangeSeq, seenSeq),
			workspaceNumber: workspace.Number, tabNumber: tab.Number,
		})
	}
	return items
}

func hostTerminalItems(host store.Host, snapshot herdr.Snapshot) []agentOverviewTerminal {
	agentPanes := make(map[string]bool, len(snapshot.Agents))
	for _, agent := range snapshot.Agents {
		agentPanes[agent.PaneID] = true
	}
	workspaces := make(map[string]string, len(snapshot.Workspaces))
	for _, workspace := range snapshot.Workspaces {
		workspaces[workspace.ID] = workspace.Label
	}
	tabs := make(map[string]string, len(snapshot.Tabs))
	for _, tab := range snapshot.Tabs {
		tabs[tab.ID] = tab.Label
	}
	items := []agentOverviewTerminal{}
	for _, pane := range snapshot.Panes {
		if agentPanes[pane.ID] {
			continue
		}
		items = append(items, agentOverviewTerminal{
			HostID: host.ID, HostName: host.Name, PaneID: pane.ID,
			WorkspaceID: pane.WorkspaceID, TabID: pane.TabID,
			WorkspaceLabel: workspaces[pane.WorkspaceID], TabLabel: tabs[pane.TabID],
			Label: pane.Label, Title: pane.TerminalTitleStripped, CWD: pane.CWD,
		})
	}
	return items
}

// sortAgentOverview orders by attention rank, then by last activity. Herdr's
// state_change_seq only orders the panes of one host, so across hosts the
// time this server saw the change decides; panes whose last change happened
// before the server started share the zero time and fall back to host order.
func sortAgentOverview(items []agentOverviewItem) {
	slices.SortStableFunc(items, func(left, right agentOverviewItem) int {
		return cmp.Or(
			cmp.Compare(agentstate.Rank(left.Attention), agentstate.Rank(right.Attention)),
			right.activeAt.Compare(left.activeAt),
			cmp.Compare(left.HostName, right.HostName),
			cmp.Compare(left.HostID, right.HostID),
			cmp.Compare(right.StateChangeSeq, left.StateChangeSeq),
			cmp.Compare(left.workspaceNumber, right.workspaceNumber),
			cmp.Compare(left.tabNumber, right.tabNumber),
			cmp.Compare(left.PaneID, right.PaneID),
		)
	})
}

// agentActivity remembers when this server saw each pane's state_change_seq
// change. Herdr reports no timestamps, so this is the only clock comparable
// across hosts. It lives in memory: a restart loses the cross-host order and
// the rounds seen finishing in idle.
type agentActivity struct {
	mu    sync.Mutex
	panes map[agentActivityKey]agentActivityEntry
}

type agentActivityKey struct{ hostID, paneID string }

type agentActivityEntry struct {
	seq      int64
	at       time.Time // Zero when the pane was first seen: its last change predates us.
	status   string
	finished bool // Went idle at seq straight from working.
}

const agentActivityLimit = 65536

// observe records the host's current agents, forgets its panes that are gone
// and returns each live pane's last activity time, and the idle panes whose
// round it saw finish. Herdr reports idle instead of done when the pane it has
// focused finishes; an unfocused pane gets done for the same round. Blocked to
// idle does not count: answering the folder trust prompt of a new Claude does
// that, focused or not, and the first message waits for idle.
func (a *agentActivity) observe(hostID string, agents []herdr.Agent, now time.Time) (map[string]time.Time, map[string]bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.panes == nil {
		a.panes = make(map[agentActivityKey]agentActivityEntry)
	}
	live := make(map[string]time.Time, len(agents))
	finished := make(map[string]bool)
	for _, agent := range agents {
		key := agentActivityKey{hostID, agent.PaneID}
		entry, ok := a.panes[key]
		if ok && entry.seq != agent.StateChangeSeq {
			// A lower seq is a restarted Herdr, not the end of a round.
			ended := agent.StateChangeSeq > entry.seq && entry.status == "working" && agent.AgentStatus == "idle"
			entry = agentActivityEntry{seq: agent.StateChangeSeq, at: now, status: agent.AgentStatus, finished: ended}
		} else if !ok {
			entry = agentActivityEntry{seq: agent.StateChangeSeq, status: agent.AgentStatus}
		}
		if ok || len(a.panes) < agentActivityLimit {
			a.panes[key] = entry
		}
		live[agent.PaneID] = entry.at
		if entry.finished && agent.AgentStatus == "idle" {
			finished[agent.PaneID] = true
		}
	}
	for key := range a.panes {
		if _, ok := live[key.paneID]; key.hostID == hostID && !ok {
			delete(a.panes, key)
		}
	}
	return live, finished
}

// finishedInIdle reports whether observe saw the pane's round at seq finish in idle.
func (a *agentActivity) finishedInIdle(hostID, paneID string, seq int64) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	entry, ok := a.panes[agentActivityKey{hostID, paneID}]
	return ok && entry.finished && entry.seq == seq
}

// observeAgents feeds agentActivity with a fresh snapshot, already overlaid
// with hibernations, and shows the rounds it saw finish in idle as done. It
// also returns those panes: they are shown but never notified, since Herdr
// reports idle only for the pane it has focused, which the user is watching.
func (a *API) observeAgents(hostID string, snapshot herdr.Snapshot, now time.Time) (herdr.Snapshot, map[string]time.Time, map[string]bool) {
	activeAt, finished := a.agentActivity.observe(hostID, snapshot.Agents, now)
	return withFinishedRounds(snapshot, finished), activeAt, finished
}

// withFinishedRounds marks the finished panes done, as Herdr would have done
// had they not been focused, and rolls tabs and workspaces up again: done only
// yields to blocked. Returns a copy.
func withFinishedRounds(snapshot herdr.Snapshot, finished map[string]bool) herdr.Snapshot {
	if len(finished) == 0 {
		return snapshot
	}
	snapshot.Agents = slices.Clone(snapshot.Agents)
	for index := range snapshot.Agents {
		if finished[snapshot.Agents[index].PaneID] {
			snapshot.Agents[index].AgentStatus = "done"
		}
	}
	tabs, workspaces := make(map[string]bool), make(map[string]bool)
	snapshot.Panes = slices.Clone(snapshot.Panes)
	for index := range snapshot.Panes {
		if pane := &snapshot.Panes[index]; finished[pane.ID] {
			pane.AgentStatus = "done"
			tabs[pane.TabID], workspaces[pane.WorkspaceID] = true, true
		}
	}
	snapshot.Tabs = slices.Clone(snapshot.Tabs)
	for index := range snapshot.Tabs {
		if tab := &snapshot.Tabs[index]; tabs[tab.ID] && tab.AgentStatus != "blocked" {
			tab.AgentStatus = "done"
		}
	}
	snapshot.Workspaces = slices.Clone(snapshot.Workspaces)
	for index := range snapshot.Workspaces {
		if workspace := &snapshot.Workspaces[index]; workspaces[workspace.ID] && workspace.AgentStatus != "blocked" {
			workspace.AgentStatus = "done"
		}
	}
	return snapshot
}

// markAgentSeen records a Web read marker only; Herdr is never contacted.
func (a *API) markAgentSeen(writer http.ResponseWriter, request *http.Request) {
	var input struct {
		HostID         string `json:"host_id"`
		PaneID         string `json:"pane_id"`
		StateChangeSeq int64  `json:"state_change_seq"`
	}
	if err := decodeJSON(request, &input); err != nil {
		writeError(writer, http.StatusBadRequest, "invalid_input", "请求格式无效，请刷新页面后重试")
		return
	}
	if !safePaneID.MatchString(input.PaneID) {
		writeError(writer, http.StatusBadRequest, "invalid_pane_id", "终端标识无效，请刷新页面后重试")
		return
	}
	if input.StateChangeSeq < 0 {
		writeError(writer, http.StatusBadRequest, "invalid_input", "状态序号无效，请刷新页面后重试")
		return
	}
	err := a.store.MarkAgentSeen(request.Context(), userFromContext(request.Context()).ID, input.HostID, input.PaneID, input.StateChangeSeq)
	if errors.Is(err, store.ErrNotFound) {
		writeError(writer, http.StatusNotFound, "host_not_found", "主机不存在或无权访问")
		return
	}
	if err != nil {
		writeError(writer, http.StatusInternalServerError, "database_error", "无法保存已读标记，请稍后重试")
		return
	}
	writeJSON(writer, http.StatusOK, map[string]bool{"ok": true})
}
