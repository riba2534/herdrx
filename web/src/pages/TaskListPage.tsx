import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import { Bot, ChevronRight, Ellipsis, Folder, Inbox, ListTodo, LoaderCircle, MessageSquare, Moon, Pencil, Plus, Server, SquareTerminal, Trash2, TriangleAlert, X } from 'lucide-react'
import { syncAppBadge } from '../components/AgentOverviewLink'
import { HibernateIdleDialog, type IdleSession } from '../components/HibernateIdleDialog'
import { ContextMenu, type ContextMenuItem } from '../components/ContextMenu'
import { PromptDialog, type PromptState } from '../components/PromptDialog'
import { useConfirm } from '../components/useConfirm'
import { Button, EmptyState, StatusDot } from '../components/ui'
import { needsAttention, overviewStatus } from '../lib/agentStatus'
import { api } from '../lib/api'
import { loadCollapsedGroups, persistCollapsedGroups } from '../lib/collapsedGroups'
import { canHibernate, hibernateConfirmation, hibernateError, hibernateMenuEntry, idleHibernationCandidate, sessionStatusText, useClosedSession } from '../lib/hibernation'
import { callHost } from '../lib/hostCall'
import { lastPathSegment, overviewTitle } from '../lib/labels'
import { backPath, navigate } from '../lib/navigation'
import { useLongPress } from '../lib/useLongPress'
import { useVisiblePoll } from '../lib/useVisiblePoll'
import { workbenchPaneURL } from '../lib/workbenchDeepLink'
import { withWorkbenchMode } from '../lib/workbenchMode'
import { lastWorkbenchHost } from '../lib/workbenchSession'
import type { AgentOverview, AgentOverviewClosed, AgentOverviewHost, AgentOverviewItem, AgentOverviewTerminal, WakeResult } from '../types'
import './TaskListPage.css'

const REFRESH_MS = 5000
const COLLAPSED_STORAGE_KEY = 'herdrx.tasks.collapsed'

type View = 'tasks' | 'pending'
type Filter = { view: View; host: string; terminals: boolean }
type Task = { kind: 'agent'; item: AgentOverviewItem } | { kind: 'terminal'; item: AgentOverviewTerminal }
type Menu = { x: number; y: number; task: Task }
type TaskWorkspaceGroup = { key: string; label: string; hostName: string; agents: AgentOverviewItem[] }

// The filter lives in the URL so going back from a session returns to the same list.
function readFilter(): Filter {
  const params = new URLSearchParams(window.location.search)
  return { view: params.get('view') === 'pending' ? 'pending' : 'tasks', host: params.get('host') || '', terminals: params.get('kind') === 'terminals' }
}

function writeFilter(filter: Filter) {
  const params = new URLSearchParams()
  if (filter.view === 'pending') params.set('view', 'pending')
  if (filter.host) params.set('host', filter.host)
  if (filter.terminals) params.set('kind', 'terminals')
  const search = params.toString()
  window.history.replaceState(window.history.state, '', `${window.location.pathname}${search ? `?${search}` : ''}`)
}

const taskKey = (task: Task) => `${task.item.host_id}:${task.item.pane_id}`
// 主机列表和任务列表都是顶层页：互相切换时换掉当前页，系统返回不会在两页之间来回跳；从主机列表点主机压栈进来的，退回主机列表。
const toHosts = () => backPath() === '/' ? window.history.back() : navigate('/', { replace: true })

// 和电脑侧栏一致：工作区沿用 Herdr 的顺序，组内最后活跃在前；state_change_seq 只在同一台主机内可比，主机之间按主机列表排。
function taskWorkspaceGroups(agents: AgentOverviewItem[], hosts: AgentOverviewHost[]) {
  const hostOrder = new Map(hosts.map((host, index) => [host.host_id, index]))
  const sorted = [...agents].sort((a, b) => hostOrder.get(a.host_id)! - hostOrder.get(b.host_id)! || a.workspace_index - b.workspace_index || b.state_change_seq - a.state_change_seq)
  const groups = new Map<string, TaskWorkspaceGroup>()
  for (const agent of sorted) {
    const key = `${agent.host_id}:${agent.workspace_id}`
    const group = groups.get(key) || { key, label: agent.workspace_label || agent.workspace_id, hostName: agent.host_name, agents: [] }
    group.agents.push(agent)
    groups.set(key, group)
  }
  return [...groups.values()]
}

function TaskRow({ task, showHost, inGroup, onOpen, onMenu }: { task: Task; showHost: boolean; inGroup: boolean; onOpen: (task: Task) => void; onMenu: (task: Task, point: { x: number; y: number }) => void }) {
  const { item } = task
  const title = overviewTitle(item)
  const longPress = useLongPress((point) => onMenu(task, point))
  const cwdName = lastPathSegment(item.cwd)
  const folder = cwdName === title ? '' : cwdName // 没有别的名字时，标题就是目录名。
  // 组头已写主机和工作区；工作区默认以目录命名，同名只写一次。
  const place = inGroup
    ? folder === item.workspace_label ? '' : folder
    : [...new Set([showHost && item.host_name, item.workspace_label, folder].filter(Boolean))].join(' · ')
  const agent = task.kind === 'agent' ? task.item : null
  // 一行一个徽标：休眠中写休眠状态，否则写要留意的状态；看过且没休眠的不标。
  const badge = agent && (agent.hibernation || agent.attention !== 'seen') ? sessionStatusText(agent.hibernation, overviewStatus(agent)) : ''
  const openMenuAt = (event: ReactMouseEvent<HTMLButtonElement>) => {
    const rect = event.currentTarget.getBoundingClientRect()
    onMenu(task, { x: rect.right, y: rect.bottom })
  }
  return <li className={`task-row${agent ? ` task-row-${agent.attention}` : ''}`}>
    <button
      type="button"
      className="task-row-main"
      {...longPress}
      onClick={() => onOpen(task)}
      onContextMenu={(event) => {
        longPress.onContextMenu(event)
        if (event.defaultPrevented) return
        event.preventDefault()
        onMenu(task, { x: event.clientX, y: event.clientY })
      }}
    >
      {agent ? <StatusDot status={overviewStatus(agent)}/> : <SquareTerminal className="task-row-icon" size={16} aria-hidden="true"/>}
      <span className="task-row-text"><strong>{title}</strong>{place && <small>{place}</small>}</span>
      {agent && badge && <span className={`agent-badge${agent.hibernation ? '' : ` agent-badge-${agent.attention}`}`}>{badge}</span>}
    </button>
    <button type="button" className="task-row-more" aria-label={`${title} 的操作`} onClick={openMenuAt}><Ellipsis size={18} aria-hidden="true"/></button>
  </li>
}

function TaskGroup({ id, title, detail, tasks, showHost, collapsed = false, onToggle, onOpen, onMenu }: { id: string; title?: string; detail?: string; tasks: Task[]; showHost: boolean; collapsed?: boolean; onToggle?: () => void; onOpen: (task: Task) => void; onMenu: (task: Task, point: { x: number; y: number }) => void }) {
  if (tasks.length === 0) return null
  const list = <ul className="task-list">{tasks.map((task) => <TaskRow key={taskKey(task)} task={task} showHost={showHost} inGroup={Boolean(title)} onOpen={onOpen} onMenu={onMenu}/>)}</ul>
  if (!title) return list
  return <section className={`task-group${collapsed ? ' task-group-collapsed' : ''}`} aria-labelledby={id}>
    <h2 id={id}><button type="button" className="task-group-toggle" aria-expanded={!collapsed} onClick={onToggle}>
      <ChevronRight className="task-group-chevron" size={14} aria-hidden="true"/><Folder size={14} aria-hidden="true"/><span className="task-group-name">{title}</span>{detail && <small>{detail}</small>}<span className="task-count">{tasks.length}</span>
    </button></h2>
    {!collapsed && list}
  </section>
}

/** 不按工作区分的一段：段头不折叠，行里写全位置。 */
function TaskSection({ id, title, tasks, showHost, onOpen, onMenu }: { id: string; title: string; tasks: Task[]; showHost: boolean; onOpen: (task: Task) => void; onMenu: (task: Task, point: { x: number; y: number }) => void }) {
  if (tasks.length === 0) return null
  return <section className="task-group" aria-labelledby={id}>
    <h2 id={id}>{title}<span className="task-count">{tasks.length}</span></h2>
    <TaskGroup id={`${id}-list`} tasks={tasks} showHost={showHost} onOpen={onOpen} onMenu={onMenu}/>
  </section>
}

/** 休眠时终端跟着关掉的会话：原处没有终端了，只能在新标签页恢复或忽略。 */
function ClosedSessionRow({ session, showHost, onResumed, onDismissed }: { session: AgentOverviewClosed; showHost: boolean; onResumed: (location: WakeResult) => void; onDismissed: () => void }) {
  const closed = useClosedSession(session.host_id, session, { onResumed, onDismissed })
  return <li className="task-host-error task-closed">
    <Moon size={16} aria-hidden="true"/>
    <span className="task-row-text"><strong>{closed.title}</strong><small>{showHost ? `${session.host_name} · ` : ''}{closed.text}</small></span>
    <Button className="button-secondary" pending={closed.resuming} disabled={closed.dismissing} onClick={closed.resume}>在新标签页恢复</Button>
    <Button className="button-secondary" pending={closed.dismissing} disabled={closed.resuming} onClick={closed.dismiss}>忽略</Button>
  </li>
}

/** 任务列表（手机和电脑共用的 /agents）：所有主机上的会话按工作区分组，点开进入会话，长按、右键或 ⋯ 管理。 */
export function TaskListPage() {
  const [overview, setOverview] = useState<AgentOverview | null>(null)
  const [error, setError] = useState('')
  const [actionError, setActionError] = useState('')
  const [filter, setFilter] = useState(readFilter)
  const [menu, setMenu] = useState<Menu | null>(null)
  const [prompt, setPrompt] = useState<PromptState | null>(null)
  // 打开「休眠空闲会话」时定下候选，之后的刷新不改动正在确认的列表。
  const [idleSessions, setIdleSessions] = useState<IdleSession[] | null>(null)
  const [collapsed, setCollapsed] = useState(() => loadCollapsedGroups(COLLAPSED_STORAGE_KEY))
  const { confirm, dialog: confirmationDialog } = useConfirm()
  const chipsRef = useRef<HTMLElement>(null)

  const load = useVisiblePoll(async (signal) => {
    try {
      const result = await api.agents({ signal })
      setOverview(result)
      setError('')
      syncAppBadge(result.attention_count)
    } catch (reason) {
      if (signal.aborted) return
      setError(reason instanceof Error ? reason.message : '无法读取任务')
    }
  }, REFRESH_MS)

  const update = (next: Partial<Filter>) => {
    const value = { ...filter, ...next }
    if (value.view === 'pending') value.terminals = false
    writeFilter(value)
    setFilter(value)
  }

  // 「打开」进对话或画面，「打开终端」原地打开它的终端；都在 Web UI 里，只管这一次，不改设备上记的模式。
  const go = (task: Task, terminal: boolean) => navigate(withWorkbenchMode(workbenchPaneURL(task.item.host_id, task.item.pane_id, terminal), 'ui'))
  const open = (task: Task) => go(task, false)

  const run = (action: () => Promise<unknown>) => {
    setActionError('')
    void action().then(() => load()).catch((reason) => setActionError(reason instanceof Error ? reason.message : 'Herdr 操作失败'))
  }

  const close = async (task: Task) => {
    const { item } = task
    const what = task.kind === 'agent' ? '会话' : '终端'
    if (!await confirm(`关闭${what}“${overviewTitle(item)}”？其中运行的进程也会结束。`, { title: `关闭${what}`, confirmLabel: `关闭${what}` })) return
    run(() => callHost(item.host_id, 'pane.close', { pane_id: item.pane_id }))
  }

  // 「休眠此会话」：只在用户确认后休眠，带上列表里这个会话的编号；不能休眠时原样显示服务端的原因。
  const hibernate = async (item: AgentOverviewItem) => {
    const { message, ...options } = hibernateConfirmation
    if (!await confirm(message, options)) return
    setActionError('')
    try {
      await api.hibernate(item.host_id, item.pane_id, item.session_id)
    } catch (reason) {
      setActionError(hibernateError(reason))
    }
    void load()
  }

  const menuItems = (task: Task): ContextMenuItem[] => {
    const { item } = task
    const items: ContextMenuItem[] = [
      { id: 'open', label: '打开', icon: task.kind === 'agent' ? <MessageSquare size={15}/> : <SquareTerminal size={15}/>, onSelect: () => open(task) },
      { id: 'rename', label: '重命名', icon: <Pencil size={15}/>, onSelect: () => setPrompt({ title: '重命名', label: '名称', value: item.label || '', placeholder: overviewTitle({ ...item, label: undefined }), submitLabel: '保存', onSubmit: async (label) => { await callHost(item.host_id, 'pane.rename', { pane_id: item.pane_id, label }); await load() } }) },
    ]
    if (item.label) items.push({ id: 'clear-name', label: '清除名称', icon: <X size={15}/>, onSelect: () => run(() => callHost(item.host_id, 'pane.rename', { pane_id: item.pane_id, label: null })) })
    if (task.kind === 'agent' && canHibernate(task.item.agent, task.item.hibernation)) items.push({ ...hibernateMenuEntry, icon: <Moon size={15}/>, onSelect: () => void hibernate(task.item) })
    items.push(
      { id: 'open-terminal', label: '打开终端', icon: <SquareTerminal size={15}/>, onSelect: () => go(task, true) },
      { id: 'close', label: task.kind === 'agent' ? '关闭会话' : '关闭终端', icon: <Trash2 size={15}/>, danger: true, separatorBefore: true, onSelect: () => void close(task) },
    )
    return items
  }

  const openMenu = (task: Task, point: { x: number; y: number }) => setMenu({ ...point, task })

  const toggleCollapsed = (key: string) => {
    setCollapsed((current) => {
      const next = new Set(current)
      if (!next.delete(key)) next.add(key)
      persistCollapsedGroups(COLLAPSED_STORAGE_KEY, next)
      return next
    })
  }

  const hosts = overview?.hosts || []
  const showChips = hosts.length > 0
  // 从主机列表点主机进来时，选中的主机可能排在筛选栏屏幕外。
  useEffect(() => {
    chipsRef.current?.querySelector<HTMLElement>('[aria-pressed="true"]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [showChips])
  const startNew = () => {
    const known = (id?: string) => Boolean(id && hosts.some((host) => host.host_id === id))
    const host = [filter.host, lastWorkbenchHost()].find(known) || hosts.find((item) => item.status === 'ok')?.host_id || hosts[0]?.host_id
    if (!host) { toHosts(); return }
    navigate(`/h/${encodeURIComponent(host)}?new=1`)
  }

  const inHost = <T extends { host_id: string }>(items: T[]) => filter.host ? items.filter((item) => item.host_id === filter.host) : items
  const agents = inHost(overview?.agents || [])
  const asTasks = (items: AgentOverviewItem[]): Task[] => items.map((item) => ({ kind: 'agent', item }))
  const showHost = !filter.host && hosts.length > 1
  const rowProps = { showHost, onOpen: open, onMenu: openMenu }
  const failedHosts = inHost(hosts.filter((host) => host.status === 'error'))
  // 只看一台读不到的主机时，列表空着不代表它没有会话。
  const unreadable = Boolean(filter.host) && failedHosts.length > 0 && <EmptyState icon={<TriangleAlert size={32}/>} title="暂时无法读取这台主机" detail="请查看下方原因，主机恢复后这里会自动更新。"/>
  const closedSessions = inHost(overview?.closed || [])
  const openIdleHibernation = () => setIdleSessions(agents.filter(idleHibernationCandidate).map((item) => ({
    host_id: item.host_id, pane_id: item.pane_id, session_id: item.session_id, title: overviewTitle(item),
    place: [...new Set([showHost && item.host_name, item.workspace_label, lastPathSegment(item.cwd)].filter(Boolean))].join(' · '),
  })))
  const pendingCount = overview?.attention_count || 0

  let content
  if (!overview) {
    content = error
      ? <EmptyState icon={<Bot size={32}/>} title="无法读取任务，请检查网络后重试" detail={error} action={<Button className="button-primary" onClick={() => void load()}>重试</Button>}/>
      : <div role="status" className="skeleton-status"><LoaderCircle className="spin" size={16} aria-hidden="true"/>正在读取各主机的任务…</div>
  } else if (hosts.length === 0) {
    content = <EmptyState icon={<Server size={32}/>} title="还没有主机" detail="添加并接入一台运行 Herdr 的远程主机后，这里会列出它上面的会话。" action={<Button className="button-primary" onClick={toHosts}>去添加主机</Button>}/>
  } else if (filter.terminals) {
    const terminals: Task[] = inHost(overview.terminals).map((item) => ({ kind: 'terminal', item }))
    content = terminals.length
      ? <TaskGroup id="tasks-terminals" tasks={terminals} {...rowProps}/>
      : unreadable || <EmptyState icon={<SquareTerminal size={32}/>} title="没有普通终端" detail="没有运行 Agent 的终端会列在这里。"/>
  } else if (filter.view === 'pending') {
    // 段内沿用服务端顺序：等待确认在完成未看前面，同类最后活跃在前。
    const attention = asTasks(agents.filter(needsAttention))
    const working = asTasks(agents.filter((agent) => agent.attention === 'working'))
    content = attention.length || working.length
      ? <>
        <TaskSection id="tasks-attention" title="需要你处理" tasks={attention} {...rowProps}/>
        <TaskSection id="tasks-working" title="工作中" tasks={working} {...rowProps}/>
      </>
      : unreadable || <EmptyState icon={<Inbox size={32}/>} title="没有待处理或工作中的会话" detail="需要你确认、已完成未看和正在工作的会话会出现在这里。"/>
  } else {
    content = <>
      {taskWorkspaceGroups(agents, hosts).map((group, index) => <TaskGroup key={group.key} id={`tasks-workspace-${index}`} title={group.label} detail={showHost ? group.hostName : undefined} tasks={asTasks(group.agents)} collapsed={collapsed.has(group.key)} onToggle={() => toggleCollapsed(group.key)} {...rowProps}/>)}
      {agents.length === 0 && (unreadable || <EmptyState icon={<Bot size={32}/>} title="还没有会话" detail={failedHosts.length === hosts.length ? '暂时无法读取任何主机，请查看下方原因。' : '点下方「新建」开始一个 Claude Code 会话。'}/>)}
    </>
  }

  return <div className="task-page">
    <header className="task-header">
      <h1>{filter.view === 'pending' ? '待处理' : '任务'}</h1>
      <span className="task-header-actions">
        {hosts.length > 0 && <Button className="button-ghost task-header-button" aria-label="休眠空闲会话" data-tooltip="休眠空闲会话：选几个空闲的 Claude 会话一起休眠" onClick={openIdleHibernation}><Moon size={18} aria-hidden="true"/></Button>}
        <Button className="button-ghost task-header-button" aria-label="管理主机" data-tooltip="管理主机" onClick={toHosts}><Server size={18} aria-hidden="true"/></Button>
      </span>
    </header>
    {showChips && <nav ref={chipsRef} className="task-chips" aria-label="筛选">
      <button type="button" className="task-chip" aria-pressed={!filter.host && !filter.terminals} onClick={() => update({ host: '', terminals: false })}>全部</button>
      {hosts.map((host) => <button type="button" key={host.host_id} className="task-chip" aria-pressed={filter.host === host.host_id} onClick={() => update({ host: host.host_id, terminals: false })}>{host.status === 'error' && <TriangleAlert size={13} aria-hidden="true"/>}{host.host_name}</button>)}
      {filter.view === 'tasks' && <button type="button" className="task-chip" aria-pressed={filter.terminals} onClick={() => update({ terminals: true })}>终端</button>}
    </nav>}
    <main className="task-body">
      {overview && error && <div className="notice notice-error" role="alert">刷新失败：{error}。显示的是上一次读取的状态。</div>}
      {actionError && <div className="notice notice-error" role="alert">{actionError}</div>}
      {content}
      {closedSessions.length > 0 && <section className="task-group" aria-labelledby="tasks-closed">
        <h2 id="tasks-closed">终端已关闭的会话<span className="task-count">{closedSessions.length}</span></h2>
        <ul className="task-list">{closedSessions.map((session) => <ClosedSessionRow key={`${session.host_id}:${session.pane_id}`} session={session} showHost={showHost}
          onResumed={(location) => navigate(withWorkbenchMode(workbenchPaneURL(session.host_id, location.pane_id), 'ui'))}
          onDismissed={() => void load()}/>)}</ul>
      </section>}
      {overview && failedHosts.length > 0 && <section className="task-group" aria-labelledby="tasks-failed">
        <h2 id="tasks-failed">无法读取的主机<span className="task-count">{failedHosts.length}</span></h2>
        <ul className="task-list">{failedHosts.map((host) => <li key={host.host_id} className="task-host-error">
          <TriangleAlert size={16} aria-hidden="true"/>
          <span className="task-row-text"><strong>{host.host_name}</strong><small>{host.error || '无法读取 Herdr 状态，请打开主机查看'}</small></span>
          <Button className="button-secondary" onClick={() => navigate(`/h/${encodeURIComponent(host.host_id)}`)}>打开主机</Button>
        </li>)}</ul>
      </section>}
    </main>
    <nav className="task-tabbar" aria-label="任务导航">
      <button type="button" aria-current={filter.view === 'tasks' ? 'page' : undefined} onClick={() => update({ view: 'tasks' })}><ListTodo size={20} aria-hidden="true"/><span>任务</span></button>
      <button type="button" aria-current={filter.view === 'pending' ? 'page' : undefined} onClick={() => update({ view: 'pending' })}><span className="task-tab-icon"><Inbox size={20} aria-hidden="true"/>{pendingCount > 0 && <span className="task-tab-badge">{pendingCount}</span>}</span><span>待处理</span></button>
      <button type="button" onClick={startNew}><Plus size={20} aria-hidden="true"/><span>新建</span></button>
    </nav>
    {menu && <ContextMenu x={menu.x} y={menu.y} sheet title={overviewTitle(menu.task.item)} label="会话操作" items={menuItems(menu.task)} onClose={() => setMenu(null)}/>}
    {prompt && <PromptDialog prompt={prompt} onClose={() => setPrompt(null)}/>}
    {idleSessions && <HibernateIdleDialog sessions={idleSessions} onClose={() => setIdleSessions(null)} onDone={() => void load()}/>}
    {confirmationDialog}
  </div>
}
