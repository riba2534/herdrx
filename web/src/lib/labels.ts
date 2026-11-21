export const connectionLabels = {
  connecting: '连接中',
  ready: '已连接',
  degraded: '连接受限',
  offline: '已断开',
} as const

export const transportLabels = {
  ssh: 'SSH',
  tailcat: 'Tailcat',
  local: '本机',
} as const

// 唯一的状态文案表：休眠是快照里叠加的字段，和 Agent 状态共用这张表；「需要你」是集合名，不在这里。
const statusLabels = {
  idle: '空闲',
  working: '工作中',
  blocked: '等待确认',
  done: '已完成',
  unknown: '未知',
  hibernating: '正在休眠',
  hibernated: '已休眠',
  waking: '正在恢复',
  wake_failed: '恢复失败',
} as const

// 提问框两个固定项的卡片文案，屏幕上是 `Type something.`（打过字时是那段文字）和 `Chat about this`。
export const questionOptionLabels = {
  free: '自己填写答案',
  chat: '不选，直接和 Claude 聊',
} as const

const contextMenuLabels = {
  sidebar: '侧栏右键菜单',
  workspace: '工作区右键菜单',
  tab: '标签页右键菜单',
  pane: '终端右键菜单',
  new: '新建菜单',
  session: '会话操作',
  'session-group': '工作区操作',
} as const

export function connectionLabel(state: string) {
  return connectionLabels[state as keyof typeof connectionLabels] || state
}

export function transportLabel(value?: string) {
  if (!value) return ''
  return transportLabels[value as keyof typeof transportLabels] || value
}

export function agentStatusLabel(status: string) {
  return statusLabels[status as keyof typeof statusLabels] || status
}

type PaneNameSource = { label?: string; agent?: string; terminal_title_stripped?: string; pane_id: string }

export function paneDisplayName(pane: PaneNameSource) {
  return pane.label || claudeSessionTitle(pane) || pane.agent || pane.terminal_title_stripped || pane.pane_id
}

// Claude Code titles its terminal with the session topic, and with its product name until it has one.
function claudeSessionTitle(pane: PaneNameSource) {
  const title = pane.agent === 'claude' ? pane.terminal_title_stripped?.trim() : ''
  return title && title !== 'Claude Code' ? title : ''
}

// A rename in herdrx sets the pane label, so it wins over the name the Agent reports.
export function sessionTitle(pane: PaneNameSource, agentName?: string) {
  return pane.label || agentName || paneDisplayName(pane)
}

export function overviewTitle(item: { label?: string; name?: string; agent?: string; title?: string; pane_id: string }) {
  return sessionTitle({ label: item.label, agent: item.agent, terminal_title_stripped: item.title, pane_id: item.pane_id }, item.name)
}

export function agentDisplayName(agent: { name?: string; agent: string; pane_id: string }, panes: PaneNameSource[] = []) {
  const pane = panes.find((item) => item.pane_id === agent.pane_id)
  return agent.name || (pane ? paneDisplayName(pane) : agent.agent)
}

export function terminalCountLabel(count: number) {
  return `${count} 个终端`
}

export function tabCountLabel(count: number) {
  return `${count} 个标签页`
}

export function workspaceCountLabel(paneCount: number, tabCount: number) {
  return `${terminalCountLabel(paneCount)} · ${tabCountLabel(tabCount)}`
}

export function workspaceBranchLine(branch?: string | null) {
  return (branch || '').trim()
}

export function workspaceSwitcherDetail(paneCount: number, branch?: string | null) {
  const count = terminalCountLabel(paneCount)
  const line = workspaceBranchLine(branch)
  return line ? `${line} · ${count}` : count
}

// 和推送的标题一致（push_monitor.go）。
export function agentNotificationTitle(name: string, status: string) {
  return status === 'blocked' ? `${name} 需要你` : `${name} 已完成`
}

export function contextMenuLabel(kind: string) {
  return contextMenuLabels[kind as keyof typeof contextMenuLabels] || '终端右键菜单'
}

export function hostConnectionText(connection: string, transport?: string, hostListError?: string) {
  if (hostListError) return '主机列表加载失败'
  if (connection === 'ready') return transportLabel(transport) || connectionLabel(connection)
  return connectionLabel(connection)
}
