import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HibernationStatus, SeenRounds, Snapshot } from '../types'
import { WorkbenchPage } from './WorkbenchPage'
import { api } from '../lib/api'
import { clearComposerDrafts } from '../lib/composerDrafts'
import { KEY_REPEAT_DELAY_MS, KEY_REPEAT_INTERVAL_MS } from '../lib/terminalKeys'
import { clearPaneViewModes } from '../lib/paneViewMode'
import { resetWorkbenchSessionCache } from '../lib/workbenchSession'

const { call, connection, retryNow, snapshotListeners, paneInput } = vi.hoisted(() => ({
  call: vi.fn().mockResolvedValue({}),
  connection: { state: 'ready' as string, message: '', retryAt: 0 },
  retryNow: vi.fn(),
  snapshotListeners: [] as Array<(value: Snapshot, seen: SeenRounds, hibernation?: HibernationStatus, finishedInIdle?: Record<string, boolean>) => void>,
  // 辅助键栏把字节交给终端面板注册进来的发送函数；这里替身记录收到的原始字节。
  paneInput: [] as string[],
}))
const snapshot: Snapshot = {
  version: 'test', protocol: 1,
  focused_workspace_id: 'w1', focused_tab_id: 'w1:t1', focused_pane_id: 'w1:p1',
  workspaces: ['alpha', 'beta'].map((label, i) => ({ workspace_id: `w${i + 1}`, label, number: i + 1, active_tab_id: `w${i + 1}:t1`, agent_status: 'idle', focused: i === 0, pane_count: 1, tab_count: 1 })),
  tabs: [
    { tab_id: 'w1:t1', workspace_id: 'w1', label: '1', number: 1, pane_count: 1, agent_status: 'idle', focused: true },
    { tab_id: 'w1:t2', workspace_id: 'w1', label: '2', number: 2, pane_count: 1, agent_status: 'idle', focused: false },
    { tab_id: 'w2:t1', workspace_id: 'w2', label: '1', number: 1, pane_count: 1, agent_status: 'idle', focused: false },
  ],
  panes: [
    { pane_id: 'w1:p1', workspace_id: 'w1', tab_id: 'w1:t1', terminal_id: 'term1', agent_status: 'idle', focused: true, revision: 1 },
    { pane_id: 'w1:p2', workspace_id: 'w1', tab_id: 'w1:t2', terminal_id: 'term3', agent_status: 'idle', focused: false, revision: 1 },
    { pane_id: 'w2:p1', workspace_id: 'w2', tab_id: 'w2:t1', terminal_id: 'term2', agent_status: 'idle', focused: false, revision: 1 },
  ],
  layouts: [],
  agents: [1, 2].map((i) => ({ name: `agent${i}`, agent: 'codex', agent_status: 'idle', pane_id: `w${i}:p1`, workspace_id: `w${i}`, tab_id: `w${i}:t1`, focused: i === 1 })),
}

vi.mock('../lib/workbench', () => ({
  WorkbenchClient: class {
    call = call
    onSnapshot(handler: (value: Snapshot, seen: SeenRounds, hibernation?: HibernationStatus, finishedInIdle?: Record<string, boolean>) => void) {
      snapshotListeners.push(handler)
      handler(snapshot, {})
      return () => {
        const index = snapshotListeners.indexOf(handler)
        if (index >= 0) snapshotListeners.splice(index, 1)
      }
    }
    onState(handler: (state: string, message?: string, retryAt?: number) => void) { handler(connection.state, connection.message, connection.retryAt); return () => {} }
    onEpoch() { return () => {} }
    connect() {}
    retryNow = retryNow
    dispose() {}
    hasOpenTerminals() { return false }
  },
}))
vi.mock('../lib/api', () => ({
  api: {
    pushSubscriptionStatus: vi.fn().mockResolvedValue({ subscribed: false }),
    host: vi.fn().mockResolvedValue({ host: { id: 'host', name: 'Local', transport: 'local' } }),
    hosts: vi.fn().mockResolvedValue({ hosts: [{ id: 'host', name: 'Local', transport: 'local' }, { id: 'host-other', name: 'Office', transport: 'ssh' }] }),
    renameHost: vi.fn().mockImplementation(async (id: string, name: string) => ({ host: { id, name, transport: 'local' } })),
    workbenchSession: vi.fn().mockResolvedValue({ session: null }),
    saveWorkbenchSession: vi.fn().mockResolvedValue({ session: { host_id: 'host' } }),
    panePrompt: vi.fn().mockResolvedValue({ delivered: 'sent' }),
    paneDialog: vi.fn().mockResolvedValue({ dialog: null }),
    hibernation: vi.fn().mockResolvedValue({ settings: { enabled: false, idle_minutes: 60, allow_unknown_launcher: false, updated_at: '' }, keep_awake: [] }),
    agents: vi.fn(),
    markAgentSeen: vi.fn(),
  },
  APIError: class APIError extends Error {},
  currentSessionID: () => 'workbench-session',
  onAuthEvent: () => () => {},
}))
// 用可观察的替身替代真实 xterm 面板：暴露收到的 connected 和直接输入状态。
vi.mock('../components/TerminalPane', () => ({
  TerminalPane: (props: { pane: { pane_id: string }; connected: boolean; active: boolean; directInput?: boolean; onDirectInput?: () => void; onControlReady?: (send: ((data: string) => void) | null, sendKey?: (key: string) => void) => void; transformInput?: (data: string) => string }) => <div
    data-testid={`terminal-pane-${props.pane.pane_id}`}
    data-connected={props.connected ? 'true' : 'false'}
    data-active={props.active ? 'true' : 'false'}
    data-direct-input={props.directInput ? 'true' : 'false'}
  >
    <button aria-label={`点 ${props.pane.pane_id} 终端直接输入`} onClick={() => props.onDirectInput?.()}>点终端</button>
    <button aria-label={`${props.pane.pane_id} 接通终端输入`} onClick={() => props.onControlReady?.((data) => { paneInput.push(data) }, (key) => { paneInput.push(`key:${key}`) })}>接通</button>
    {/* 软键盘在 xterm 里键入一个字母：真实组件在 onData 里先过 transformInput 再发送。 */}
    <button aria-label={`${props.pane.pane_id} 软键盘输入 a`} onClick={() => paneInput.push(props.transformInput ? props.transformInput('a') : 'a')}>a</button>
    <button aria-label={`${props.pane.pane_id} 软键盘回车`} onClick={() => { const data = props.transformInput ? props.transformInput('\r') : '\r'; if (data) paneInput.push(data) }}>回车</button>
  </div>,
}))
vi.mock('../components/ScreenView', () => ({
  ScreenView: (props: { pane: { pane_id: string } }) => <div role="region" aria-label="画面视图">{props.pane.pane_id}</div>,
}))

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  clearComposerDrafts()
  clearPaneViewModes()
  resetWorkbenchSessionCache()
  snapshotListeners.length = 0
  retryNow.mockClear()
  connection.state = 'ready'
  connection.message = ''
  connection.retryAt = 0
  snapshot.focused_workspace_id = 'w1'
  snapshot.focused_tab_id = 'w1:t1'
  snapshot.focused_pane_id = 'w1:p1'
  snapshot.workspaces = ['alpha', 'beta'].map((label, i) => ({ workspace_id: `w${i + 1}`, label, number: i + 1, active_tab_id: `w${i + 1}:t1`, agent_status: 'idle' as const, focused: i === 0, pane_count: 1, tab_count: 1 }))
  snapshot.tabs = [
    { tab_id: 'w1:t1', workspace_id: 'w1', label: '1', number: 1, pane_count: 1, agent_status: 'idle', focused: true },
    { tab_id: 'w1:t2', workspace_id: 'w1', label: '2', number: 2, pane_count: 1, agent_status: 'idle', focused: false },
    { tab_id: 'w2:t1', workspace_id: 'w2', label: '1', number: 1, pane_count: 1, agent_status: 'idle', focused: false },
  ]
  snapshot.panes = [
    { pane_id: 'w1:p1', workspace_id: 'w1', tab_id: 'w1:t1', terminal_id: 'term1', agent_status: 'idle', focused: true, revision: 1 },
    { pane_id: 'w1:p2', workspace_id: 'w1', tab_id: 'w1:t2', terminal_id: 'term3', agent_status: 'idle', focused: false, revision: 1 },
    { pane_id: 'w2:p1', workspace_id: 'w2', tab_id: 'w2:t1', terminal_id: 'term2', agent_status: 'idle', focused: false, revision: 1 },
  ]
  snapshot.agents = [1, 2].map((i) => ({ name: `agent${i}`, agent: 'codex', agent_status: 'idle', pane_id: `w${i}:p1`, workspace_id: `w${i}`, tab_id: `w${i}:t1`, focused: i === 1 }))
  snapshot.layouts = []
  vi.mocked(api.workbenchSession).mockReset()
  vi.mocked(api.saveWorkbenchSession).mockReset()
  vi.mocked(api.workbenchSession).mockResolvedValue({ session: null })
  vi.mocked(api.saveWorkbenchSession).mockResolvedValue({ session: { host_id: 'host' } })
  call.mockReset()
  call.mockResolvedValue({})
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function waitForRestoredWorkbench() {
  await waitFor(() => {
    expect(document.querySelector('.session-row-main[aria-current="true"]')).toBeTruthy()
  })
}

// 侧栏的会话行：Agent 会话以状态开头，普通终端以名称开头。
const sessionRow = (name: RegExp) => within(screen.getByRole('navigation', { name: '会话' })).getByRole('button', { name })

// 原地终端按 pane 记在本标签页；要用 xterm、本地输入框或辅助键的用例先把它打开。
function openTerminalInPlace(...paneIDs: string[]) {
  sessionStorage.setItem('herdrx.ui-terminal-panes.host', JSON.stringify(paneIDs.length ? paneIDs : ['w1:p1']))
}

function press(key: string, init: KeyboardEventInit = {}) {
  fireEvent.keyDown(window, { key, ctrlKey: false, altKey: false, metaKey: false, ...init })
}

function emitSnapshot(value: Snapshot = snapshot, hibernation?: HibernationStatus) {
  for (const handler of snapshotListeners) handler(value, {}, hibernation)
}

const savedW2 = { host_id: 'host', workspace_id: 'w2', tab_id: 'w2:t1', pane_id: 'w2:p1', device_id: 'phone-1', client_class: 'mobile' as const }

describe('workbench page notifications', () => {
  afterEach(() => {
    Reflect.deleteProperty(navigator, 'serviceWorker')
    Reflect.deleteProperty(document, 'visibilityState')
    vi.restoreAllMocks()
  })

  async function renderWithPageNotifications(subscription: object | null, status?: { subscribed: boolean } | Error) {
    vi.mocked(api.pushSubscriptionStatus).mockReset()
    if (status instanceof Error) vi.mocked(api.pushSubscriptionStatus).mockRejectedValue(status)
    else vi.mocked(api.pushSubscriptionStatus).mockResolvedValue(status ?? { subscribed: false })
    const showNotification = vi.fn(async () => {})
    const registration = { showNotification, pushManager: { getSubscription: vi.fn(async () => subscription) } }
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { ready: Promise.resolve(registration), addEventListener() {}, removeEventListener() {} } })
    vi.stubGlobal('Notification', Object.assign(vi.fn(), { permission: 'granted' }))
    render(<WorkbenchPage hostID="host"/>)
    await waitForRestoredWorkbench()
    return registration
  }

  function emitAgent(status: 'working' | 'blocked' | 'done', seq: number, seen: SeenRounds = {}, finishedInIdle: Record<string, boolean> = {}) {
    const value = { ...snapshot, agents: snapshot.agents.map((agent) => agent.pane_id === 'w1:p1' ? { ...agent, agent_status: status, state_change_seq: seq } : agent) }
    act(() => { for (const handler of snapshotListeners) handler(value, seen, undefined, finishedInIdle) })
  }

  async function blockAgentInBackground(subscription: object | null, status?: { subscribed: boolean } | Error) {
    const registration = await renderWithPageNotifications(subscription, status)
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    act(() => emitSnapshot({ ...snapshot, agents: snapshot.agents.map((agent) => agent.pane_id === 'w1:p1' ? { ...agent, agent_status: 'blocked' as const } : agent) }))
    await act(async () => { await registration.pushManager.getSubscription.mock.results[0]?.value })
    await waitFor(() => expect(registration.pushManager.getSubscription).toHaveBeenCalled())
    return registration.showNotification
  }

  // 窗口被别的窗口挡住时页面仍算可见，但人不在看，和已读标记用同一个判断。
  it('notifies a window that is visible but not focused', async () => {
    const { showNotification } = await renderWithPageNotifications(null)
    vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    emitAgent('blocked', 1)
    await waitFor(() => expect(showNotification).toHaveBeenCalledWith('agent1 需要你', expect.anything()))
  })

  it('waits a minute before saying a round is done, like the push, and skips it once seen', async () => {
    const registration = await renderWithPageNotifications(null)
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    vi.useFakeTimers()
    emitAgent('working', 1)
    emitAgent('done', 2)
    await act(async () => { await vi.advanceTimersByTimeAsync(59_000) })
    expect(registration.pushManager.getSubscription).not.toHaveBeenCalled()
    // 另一台设备上看过这一轮：到时间也不再提醒。
    emitAgent('done', 2, { 'w1:p1': 2 })
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
    expect(registration.pushManager.getSubscription).not.toHaveBeenCalled()

    // 一分钟内又开始工作，这一轮的提醒作废，下一轮重新计时。
    emitAgent('working', 3)
    emitAgent('done', 4)
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
    emitAgent('working', 5)
    emitAgent('done', 6)
    await act(async () => { await vi.advanceTimersByTimeAsync(59_000) })
    expect(registration.pushManager.getSubscription).not.toHaveBeenCalled()
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
    vi.useRealTimers()
    await waitFor(() => expect(registration.showNotification).toHaveBeenCalledTimes(1))
    expect(registration.showNotification).toHaveBeenCalledWith('agent1 已完成', expect.anything())
  })

  // Herdr 给聚焦的 pane 报 idle，服务端认作完成：只显示，用户正在 Herdr 里看着，不提醒。
  it('does not notify a round the server only saw finish in idle', async () => {
    const registration = await renderWithPageNotifications(null)
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    vi.useFakeTimers()
    emitAgent('working', 1)
    emitAgent('done', 2, {}, { 'w1:p1': true })
    await act(async () => { await vi.advanceTimersByTimeAsync(61_000) })
    expect(registration.pushManager.getSubscription).not.toHaveBeenCalled()

    emitAgent('working', 3)
    emitAgent('done', 4)
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
    vi.useRealTimers()
    await waitFor(() => expect(registration.showNotification).toHaveBeenCalledTimes(1))
  })

  it('leaves background notifications to the debounced server push when the server confirms the subscription', async () => {
    const showNotification = await blockAgentInBackground({ endpoint: 'https://push.example.test/sub' }, { subscribed: true })
    await waitFor(() => expect(api.pushSubscriptionStatus).toHaveBeenCalledWith('https://push.example.test/sub'))
    await act(async () => { await Promise.resolve() })
    expect(showNotification).not.toHaveBeenCalled()
    // 60 秒内的下一次变化复用结果，不再请求。
    emitAgent('working', 1)
    emitAgent('blocked', 2)
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(api.pushSubscriptionStatus).toHaveBeenCalledTimes(1)
    expect(showNotification).not.toHaveBeenCalled()
  })

  it('still notifies when the browser subscription belongs to another user or was deleted', async () => {
    const showNotification = await blockAgentInBackground({ endpoint: 'https://push.example.test/stale' }, { subscribed: false })
    await waitFor(() => expect(showNotification).toHaveBeenCalledTimes(1))
  })

  it('still notifies when the subscription status cannot be read', async () => {
    const showNotification = await blockAgentInBackground({ endpoint: 'https://push.example.test/offline' }, new Error('offline'))
    await waitFor(() => expect(showNotification).toHaveBeenCalledTimes(1))
  })

  it('falls back to a page notification with the pane deep link when not subscribed', async () => {
    const showNotification = await blockAgentInBackground(null)
    await waitFor(() => expect(showNotification).toHaveBeenCalledTimes(1))
    expect(showNotification).toHaveBeenCalledWith('agent1 需要你', expect.objectContaining({ data: { url: '/h/host?pane=w1%3Ap1' } }))
  })
})

describe('workbench task count', () => {
  afterEach(() => {
    vi.mocked(api.agents).mockReset()
    vi.mocked(api.markAgentSeen).mockReset()
    vi.restoreAllMocks()
  })

  const overview = (count: number) => ({ agents: [], terminals: [], hosts: [], attention_count: count, closed: [] })

  function emitAgent(paneID: string, status: 'working' | 'blocked' | 'done', seq: number) {
    const value = { ...snapshot, agents: snapshot.agents.map((agent) => agent.pane_id === paneID ? { ...agent, agent_status: status, state_change_seq: seq } : agent) }
    act(() => { for (const handler of snapshotListeners) handler(value, {}, undefined, {}) })
  }

  // 计数每 30 秒才轮询一次；在这里看完一轮，入口上的数字要马上跟着变。
  it('reads the task count again as soon as a finished round is marked seen', async () => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    vi.mocked(api.markAgentSeen).mockResolvedValue({ ok: true })
    vi.mocked(api.agents).mockImplementation(async () => overview(vi.mocked(api.markAgentSeen).mock.calls.some(([, , seq]) => seq === 2) ? 0 : 1))
    snapshot.layouts = [{
      workspace_id: 'w1', tab_id: 'w1:t1', focused_pane_id: 'w1:p1', splits: [], zoomed: false,
      area: { x: 0, y: 0, width: 80, height: 40 },
      panes: [{ pane_id: 'w1:p1', focused: true, rect: { x: 0, y: 0, width: 80, height: 40 } }],
    }]
    render(<WorkbenchPage hostID="host"/>)
    await waitForRestoredWorkbench()
    await screen.findByRole('link', { name: '任务，1 个需要你处理' })
    emitAgent('w1:p1', 'done', 2)
    await waitFor(() => expect(api.markAgentSeen).toHaveBeenCalledWith('host', 'w1:p1', 2), { timeout: 3000 })
    await screen.findByRole('link', { name: '任务' })
  })

  it('reads the task count again when an agent here starts needing the user', async () => {
    // 窗口没有焦点就不会记已读，只剩状态变化这一条路。
    vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    vi.mocked(api.agents).mockResolvedValueOnce(overview(0)).mockResolvedValue(overview(1))
    render(<WorkbenchPage hostID="host"/>)
    await waitForRestoredWorkbench()
    await waitFor(() => expect(api.agents).toHaveBeenCalledTimes(1))
    emitAgent('w2:p1', 'blocked', 3)
    await screen.findByRole('link', { name: '任务，1 个需要你处理' })
  })
})

describe('workbench pane deep link', () => {
  afterEach(() => window.history.replaceState(null, '', '/'))

  it('opens the pane named by ?pane= over the restored location and clears the parameter', async () => {
    vi.mocked(api.workbenchSession).mockResolvedValue({ session: savedW2 })
    window.history.replaceState(null, '', '/h/host?pane=w1%3Ap2')
    render(<WorkbenchPage hostID="host"/>)
    await waitFor(() => expect(sessionRow(/^w1:p2\s*alpha$/)).toHaveAttribute('aria-current', 'true'))
    expect(window.location.pathname + window.location.search).toBe('/h/host')
    await waitFor(() => expect(api.saveWorkbenchSession).toHaveBeenCalledWith(expect.objectContaining({ workspace_id: 'w1', tab_id: 'w1:t2', pane_id: 'w1:p2' })))
  })

  it('tells the user when the pane has been closed', async () => {
    window.history.replaceState(null, '', '/h/host?pane=w9%3Ap9')
    render(<WorkbenchPage hostID="host"/>)
    expect(await screen.findByText('该 Agent 所在的 pane 已关闭')).toBeInTheDocument()
    expect(window.location.search).toBe('')
  })
})

describe('workbench session restore', () => {
  it('lands on the last workspace after a PC ↔ phone handoff', async () => {
    vi.mocked(api.workbenchSession).mockResolvedValue({ session: savedW2 })
    render(<WorkbenchPage hostID="host"/>)
    await waitFor(() => expect(sessionRow(/^空闲\s*agent2/)).toHaveAttribute('aria-current', 'true'))
    expect(sessionRow(/^空闲\s*agent1/)).not.toHaveAttribute('aria-current')
    await waitFor(() => expect(api.saveWorkbenchSession).toHaveBeenCalledWith(expect.objectContaining({
      host_id: 'host', workspace_id: 'w2', tab_id: 'w2:t1', pane_id: 'w2:p1', client_class: 'desktop',
    })))
    expect(api.saveWorkbenchSession).not.toHaveBeenCalledWith(expect.objectContaining({ workspace_id: 'w1' }))
  })

  it('uses the large desktop shell after a mobile-written session, not leftover compact chrome', async () => {
    localStorage.setItem('herdrx.sidebar-open', 'false')
    vi.mocked(api.workbenchSession).mockResolvedValue({ session: savedW2 })
    render(<WorkbenchPage hostID="host"/>)
    await waitFor(() => expect(sessionRow(/^空闲\s*agent2/)).toHaveAttribute('aria-current', 'true'))
    const bench = document.querySelector('.workbench')
    expect(bench).toHaveAttribute('data-window-form', 'large')
    expect(bench).not.toHaveClass('workbench-compact')
    expect(bench).not.toHaveClass('workbench-sidebar-closed')
    expect(screen.getByRole('button', { name: '收起侧边栏' })).toBeInTheDocument()
    expect(document.querySelector('.hostbar')).toBeTruthy()
  })

  it('uses compact chrome when the attaching client is a phone, even if the snapshot was written on desktop', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }))
    vi.mocked(api.workbenchSession).mockResolvedValue({
      session: { host_id: 'host', workspace_id: 'w2', tab_id: 'w2:t1', pane_id: 'w2:p1', device_id: 'pc-1', client_class: 'desktop' as const },
    })
    render(<WorkbenchPage hostID="host"/>)
    expect(await screen.findByRole('region', { name: '画面视图' })).toHaveTextContent('w2:p1')
    const bench = document.querySelector('.workbench')
    expect(bench).toHaveAttribute('data-window-form', 'compact')
    expect(bench).toHaveClass('workbench-compact')
    expect(screen.queryByRole('button', { name: '收起侧边栏' })).not.toBeInTheDocument()
  })

  it('applies the saved workspace after a later snapshot and never persists Herdr focused_* first', async () => {
    snapshot.workspaces = []
    snapshot.tabs = []
    snapshot.panes = []
    snapshot.agents = []
    vi.mocked(api.workbenchSession).mockResolvedValue({ session: savedW2 })
    render(<WorkbenchPage hostID="host"/>)
    await waitFor(() => expect(api.workbenchSession).toHaveBeenCalled())
    expect(document.querySelector('.session-row-main[aria-current="true"]')).toBeNull()
    expect(api.saveWorkbenchSession).not.toHaveBeenCalled()

    emitSnapshot({
      ...snapshot,
      focused_workspace_id: 'w1',
      workspaces: ['alpha', 'beta'].map((label, i) => ({ workspace_id: `w${i + 1}`, label, number: i + 1, active_tab_id: `w${i + 1}:t1`, agent_status: 'idle', focused: i === 0, pane_count: 1, tab_count: 1 })),
      tabs: [
        { tab_id: 'w1:t1', workspace_id: 'w1', label: '1', number: 1, pane_count: 1, agent_status: 'idle', focused: true },
        { tab_id: 'w1:t2', workspace_id: 'w1', label: '2', number: 2, pane_count: 1, agent_status: 'idle', focused: false },
        { tab_id: 'w2:t1', workspace_id: 'w2', label: '1', number: 1, pane_count: 1, agent_status: 'idle', focused: false },
      ],
      panes: [
        { pane_id: 'w1:p1', workspace_id: 'w1', tab_id: 'w1:t1', terminal_id: 'term1', agent_status: 'idle', focused: true, revision: 1 },
        { pane_id: 'w1:p2', workspace_id: 'w1', tab_id: 'w1:t2', terminal_id: 'term3', agent_status: 'idle', focused: false, revision: 1 },
        { pane_id: 'w2:p1', workspace_id: 'w2', tab_id: 'w2:t1', terminal_id: 'term2', agent_status: 'idle', focused: false, revision: 1 },
      ],
      agents: [1, 2].map((i) => ({ name: `agent${i}`, agent: 'codex', agent_status: 'idle', pane_id: `w${i}:p1`, workspace_id: `w${i}`, tab_id: `w${i}:t1`, focused: i === 1 })),
    })

    await waitFor(() => expect(sessionRow(/^空闲\s*agent2/)).toHaveAttribute('aria-current', 'true'))
    await waitFor(() => expect(api.saveWorkbenchSession).toHaveBeenCalledWith(expect.objectContaining({
      workspace_id: 'w2', tab_id: 'w2:t1', pane_id: 'w2:p1',
    })))
    expect(api.saveWorkbenchSession).not.toHaveBeenCalledWith(expect.objectContaining({ workspace_id: 'w1' }))
  })

  it('does not adopt Herdr focused_* while the session fetch is in flight', async () => {
    let finish!: (value: { session: typeof savedW2 }) => void
    vi.mocked(api.workbenchSession).mockReturnValue(new Promise((resolve) => { finish = resolve }))
    render(<WorkbenchPage hostID="host"/>)
    await waitFor(() => expect(document.querySelector('.session-row-main')).toBeTruthy())
    expect(document.querySelector('.session-row-main[aria-current="true"]')).toBeNull()
    expect(api.saveWorkbenchSession).not.toHaveBeenCalled()
    finish({ session: savedW2 })
    await waitFor(() => expect(sessionRow(/^空闲\s*agent2/)).toHaveAttribute('aria-current', 'true'))
    expect(vi.mocked(api.saveWorkbenchSession).mock.calls.every(([payload]) => payload.workspace_id !== 'w1')).toBe(true)
  })

  it('falls back to the first workspace when Herdr focuses one that is gone', async () => {
    snapshot.focused_workspace_id = 'w-gone'
    snapshot.focused_tab_id = 'w-gone:t1'
    snapshot.focused_pane_id = 'w-gone:p1'
    render(<WorkbenchPage hostID="host"/>)
    await waitFor(() => expect(sessionRow(/^空闲\s*agent1/)).toHaveAttribute('aria-current', 'true'))
    expect(sessionRow(/^空闲\s*agent2/)).not.toHaveAttribute('aria-current')
  })
})

describe('workbench sidebar context menus', () => {
  it('switches the current host from the top navigation', async () => {
    render(<WorkbenchPage hostID="host"/>)
    fireEvent.click(await screen.findByRole('link', { name: 'Office' }))
    expect(window.location.pathname).toBe('/h/host-other')
    window.history.replaceState({}, '', '/')
  })

  it('renames the current host from the top navigation', async () => {
    render(<WorkbenchPage hostID="host"/>)
    expect(await screen.findByRole('link', { name: 'Local' })).toHaveAttribute('aria-current', 'page')
    fireEvent.click(screen.getByRole('button', { name: '重命名当前主机' }))
    fireEvent.change(screen.getByRole('textbox', { name: '主机名称' }), { target: { value: 'Home workstation' } })
    fireEvent.click(screen.getByRole('button', { name: '保存名称' }))
    await screen.findByRole('link', { name: 'Home workstation' })
    expect(api.renameHost).toHaveBeenCalledWith('host', 'Home workstation')
  })

  it('handles blank sidebar space and opens settings from its menu', async () => {
    const { container } = render(<WorkbenchPage hostID="host"/>)
    await waitForRestoredWorkbench()
    const blank = container.querySelector('.session-sidebar')!
    expect(fireEvent.contextMenu(blank, { clientX: 40, clientY: 400 })).toBe(false)
    expect(screen.getByRole('menu', { name: '侧栏右键菜单' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: '新建工作区' })).toBeEnabled()
    expect(screen.queryByRole('menuitem', { name: '关闭工作区' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('menuitem', { name: '工作台设置' }))
    expect(screen.getByRole('dialog', { name: '工作台设置' })).toBeInTheDocument()
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('keeps the group and session menus instead of replacing them with the sidebar fallback', async () => {
    const { container } = render(<WorkbenchPage hostID="host"/>)
    await waitForRestoredWorkbench()
    expect(fireEvent.contextMenu(container.querySelector('.session-group-head strong')!)).toBe(false)
    expect(screen.getByRole('menu', { name: '工作区操作' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: '重命名工作区' })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: '新建工作区' })).not.toBeInTheDocument()
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    expect(fireEvent.contextMenu(sessionRow(/^空闲\s*agent1/).querySelector('strong')!)).toBe(false)
    expect(screen.getByRole('menu', { name: '会话操作' })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: '新建工作区' })).not.toBeInTheDocument()
  })

  it('targets the right-clicked session, not the previously selected pane', async () => {
    snapshot.agents[1] = { ...snapshot.agents[1], pane_id: 'w1:p2', workspace_id: 'w1', tab_id: 'w1:t2' }
    render(<WorkbenchPage hostID="host"/>)
    await waitForRestoredWorkbench()
    expect(fireEvent.contextMenu(sessionRow(/^空闲\s*agent2/).querySelector('strong')!)).toBe(false)
    expect(screen.getByRole('menu', { name: '会话操作' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('menuitem', { name: '重命名' }))
    fireEvent.change(screen.getByRole('textbox', { name: '名称' }), { target: { value: 'renamed-agent' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(call).toHaveBeenCalledWith('pane.rename', { pane_id: 'w1:p2', label: 'renamed-agent' }))
    expect(sessionRow(/^空闲\s*agent1/)).toHaveAttribute('aria-current', 'true')
  })

  it('shows a finished round the user has seen as idle in its session row', async () => {
    render(<WorkbenchPage hostID="host"/>)
    await waitForRestoredWorkbench()
    const finished: Snapshot = {
      ...snapshot,
      workspaces: snapshot.workspaces.map((workspace) => workspace.workspace_id === 'w1' ? { ...workspace, agent_status: 'done' } : workspace),
      tabs: snapshot.tabs.map((tab) => tab.tab_id === 'w1:t2' ? { ...tab, agent_status: 'done' } : tab),
      panes: snapshot.panes.map((pane) => pane.pane_id === 'w1:p2' ? { ...pane, agent_status: 'done' } : pane),
      agents: [...snapshot.agents, { name: 'agent3', agent: 'claude', agent_status: 'done', pane_id: 'w1:p2', workspace_id: 'w1', tab_id: 'w1:t2', focused: false, state_change_seq: 6 }],
    }
    const dot = () => sessionRow(/^\S+\s*agent3/).querySelector('.status-dot')?.getAttribute('aria-label')
    // The marker is for an earlier round: Herdr's status stays.
    act(() => { for (const handler of snapshotListeners) handler(finished, { 'w1:p2': 5 }) })
    expect(dot()).toBe('已完成')
    act(() => { for (const handler of snapshotListeners) handler(finished, { 'w1:p2': 6 }) })
    expect(dot()).toBe('空闲')
    expect(call).not.toHaveBeenCalledWith('pane.focus', expect.anything())
  })

  it('orders the switcher from workspace down to host and actions', async () => {
    render(<WorkbenchPage hostID="host"/>)
    await waitForRestoredWorkbench()
    press('b', { ctrlKey: true })
    press('w')
    const switcher = screen.getByRole('dialog', { name: '切换工作区或终端' })
    const titles = within(switcher).getAllByRole('heading', { level: 3 }).map((item) => item.textContent)
    expect(titles).toEqual(['工作区', '终端', '主机', '操作'])
    expect(within(switcher).queryByRole('button', { name: /agent2/ })).not.toBeInTheDocument()
  })
})

describe('workbench composer', () => {
  it('hides the local composer on desktop until it is opened, then submits the current pane once', async () => {
    const prompt = vi.mocked(api.panePrompt)
    prompt.mockClear()
    openTerminalInPlace()
    render(<WorkbenchPage hostID="host"/>)
    await screen.findByTestId('terminal-pane-w1:p1')
    expect(screen.queryByRole('region', { name: '本地输入' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '本地输入框' }))
    const box = screen.getByRole('textbox', { name: '本地输入内容' })
    fireEvent.change(box, { target: { value: '整段提交' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    // 经服务端读屏防护后整段提交一次，发给点击时的 pane；不再经工作台连接直接打字。
    await waitFor(() => expect(prompt).toHaveBeenCalledWith('host', 'w1:p1', expect.objectContaining({ text: '整段提交', submit: true })))
    expect(prompt).toHaveBeenCalledTimes(1)
    expect(call.mock.calls.filter((item) => item[0] === 'pane.send_input')).toHaveLength(0)
  })

  it('shows a dialog card only while the current pane is blocked', async () => {
    const dialog = { fingerprint: '0123456789abcdef', title: 'Do you want to proceed?', lines: [], options: [{ index: 1, label: 'Yes', selected: true }, { index: 2, label: 'No', selected: false }] }
    vi.mocked(api.paneDialog).mockResolvedValue({ dialog })
    snapshot.panes = snapshot.panes.map((pane) => pane.pane_id === 'w1:p2' ? { ...pane, agent_status: 'blocked' } : pane)
    render(<WorkbenchPage hostID="host"/>)
    await waitForRestoredWorkbench()
    // 别的 pane 在等选择时不在当前 pane 上出卡片。
    expect(screen.queryByRole('group', { name: 'Do you want to proceed?' })).not.toBeInTheDocument()
    act(() => snapshotListeners.forEach((listener) => listener({ ...snapshot, panes: snapshot.panes.map((pane) => pane.pane_id === 'w1:p1' ? { ...pane, agent_status: 'blocked' } : pane) }, {})))
    expect(await screen.findByRole('group', { name: 'Do you want to proceed?' })).toBeInTheDocument()
    expect(api.paneDialog).toHaveBeenCalledWith('host', 'w1:p1', expect.anything())
    act(() => snapshotListeners.forEach((listener) => listener({ ...snapshot, panes: snapshot.panes.map((pane) => ({ ...pane, agent_status: 'working' })) }, {})))
    await waitFor(() => expect(screen.queryByRole('group', { name: 'Do you want to proceed?' })).not.toBeInTheDocument())
  })

  it('shows the local composer by default on a phone', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }))
    openTerminalInPlace()
    render(<WorkbenchPage hostID="host"/>)
    expect(await screen.findByRole('region', { name: '本地输入' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '发送' })).toBeDisabled()
  })

  it('keeps a failed workspace creation visible inside the switcher', async () => {
    call.mockRejectedValueOnce(new Error('没有创建工作区的权限'))
    render(<WorkbenchPage hostID="host"/>)
    await waitForRestoredWorkbench()
    press('b', { ctrlKey: true })
    press('w')
    const switcher = screen.getByRole('dialog', { name: '切换工作区或终端' })
    fireEvent.click(within(switcher).getByRole('button', { name: '新建工作区' }))
    expect(await within(switcher).findByRole('alert')).toHaveTextContent('没有创建工作区的权限')
    expect(within(switcher).getByRole('button', { name: '新建工作区' })).toBeEnabled()
    expect(call).toHaveBeenCalledWith('workspace.create', expect.anything())
  })

  it('restores desktop direct input after a compact visit and keeps an explicit desktop composer', async () => {
    const media = { matches: false, listeners: [] as Array<() => void>, addEventListener(_type: string, fn: () => void) { this.listeners.push(fn) }, removeEventListener(_type: string, fn: () => void) { this.listeners = this.listeners.filter((item) => item !== fn) }, set(next: boolean) { this.matches = next; this.listeners.forEach((fn) => fn()) } }
    vi.stubGlobal('matchMedia', () => media)
    openTerminalInPlace()
    const { rerender } = render(<WorkbenchPage hostID="host"/>)
    await screen.findByTestId('terminal-pane-w1:p1')
    expect(screen.queryByRole('region', { name: '本地输入' })).not.toBeInTheDocument()
    await act(async () => { media.set(true); rerender(<WorkbenchPage hostID="host"/>) })
    expect(await screen.findByRole('region', { name: '本地输入' })).toBeInTheDocument()
    await act(async () => { media.set(false); rerender(<WorkbenchPage hostID="host"/>) })
    await screen.findByRole('button', { name: '本地输入框' })
    expect(screen.queryByRole('region', { name: '本地输入' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '本地输入框' }))
    expect(screen.getByRole('region', { name: '本地输入' })).toBeInTheDocument()
    await act(async () => { media.set(true); rerender(<WorkbenchPage hostID="host"/>) })
    expect(await screen.findByRole('region', { name: '本地输入' })).toBeInTheDocument()
    await act(async () => { media.set(false); rerender(<WorkbenchPage hostID="host"/>) })
    expect(await screen.findByRole('region', { name: '本地输入' })).toBeInTheDocument()
  })

  it('shows the iOS home-screen notice on the notification button', async () => {
    vi.spyOn(await import('../lib/pwa'), 'needsHomeScreenForNotifications').mockReturnValue(true)
    render(<WorkbenchPage hostID="host"/>)
    fireEvent.click(await screen.findByRole('button', { name: '工作台设置' }))
    expect(screen.getByRole('button', { name: '请先添加到主屏幕后再开启通知' })).toBeDisabled()
  })

  it('lets the user edit a pane draft while the host is still connecting', async () => {
    connection.state = 'connecting'
    openTerminalInPlace()
    render(<WorkbenchPage hostID="host"/>)
    fireEvent.click(await screen.findByRole('button', { name: '本地输入框' }))
    const box = screen.getByRole('textbox', { name: '本地输入内容' })
    expect(box).not.toBeDisabled()
    fireEvent.change(box, { target: { value: 'while connecting' } })
    expect(screen.getByRole('button', { name: '发送' })).toBeDisabled()
    expect(call).not.toHaveBeenCalledWith('pane.send_input', expect.anything())
  })

  it('maps connection and transport to Chinese and reconnects without reloading', async () => {
    render(<WorkbenchPage hostID="host"/>)
    expect(await screen.findByText('本机')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '重新连接' }))
    expect(retryNow).toHaveBeenCalled()
  })

  it('keeps the last frame visible on a degraded connection and offers an immediate retry', async () => {
    connection.state = 'degraded'
    connection.message = '链路不稳定'
    connection.retryAt = Date.now() + 5000
    openTerminalInPlace()
    render(<WorkbenchPage hostID="host"/>)
    await screen.findByTestId('terminal-pane-w1:p1')
    expect(screen.getByRole('status')).toHaveTextContent('连接受限')
    expect(screen.getByRole('status')).toHaveTextContent('链路不稳定')
    expect(screen.queryByRole('heading', { name: '主机暂时不可用' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '立即重连' }))
    expect(retryNow).toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '本地输入框' }))
    expect(screen.getByRole('textbox', { name: '本地输入内容' })).toHaveAttribute('placeholder', '主机未连接，暂不能发送')
  })

  it('uses an offline overlay with a primary retry action', async () => {
    connection.state = 'offline'
    connection.message = '连接已断开'
    render(<WorkbenchPage hostID="host"/>)
    expect(await screen.findByRole('heading', { name: '主机暂时不可用' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '立即重连' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '返回主机' })).toBeInTheDocument()
  })

  it('dismisses an action toast after five seconds', async () => {
    call.mockRejectedValueOnce(new Error('没有创建工作区的权限'))
    const { container } = render(<WorkbenchPage hostID="host"/>)
    await waitForRestoredWorkbench()
    fireEvent.contextMenu(container.querySelector('.session-sidebar')!)
    const create = screen.getByRole('menuitem', { name: '新建工作区' })
    vi.useFakeTimers()
    fireEvent.click(create)
    await act(async () => { await Promise.resolve() })
    expect(screen.getByRole('alert')).toHaveTextContent('没有创建工作区的权限')
    await act(async () => { vi.advanceTimersByTime(5000) })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})

describe('workbench prefix keymap and focus', () => {
  it('sends 0x02 on Ctrl+B Ctrl+B, ignores Shift cancel, and does not steal composer Ctrl+B', async () => {
    openTerminalInPlace()
    render(<WorkbenchPage hostID="host"/>)
    await screen.findByTestId('terminal-pane-w1:p1')
    press('b', { ctrlKey: true })
    expect(screen.getByText('前缀模式 PREFIX')).toBeInTheDocument()
    press('Shift', { shiftKey: true })
    expect(screen.getByText('前缀模式 PREFIX')).toBeInTheDocument()
    press('b', { ctrlKey: true })
    expect(screen.queryByText('前缀模式 PREFIX')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '本地输入框' }))
    const box = screen.getByRole('textbox', { name: '本地输入内容' })
    box.focus()
    fireEvent.keyDown(box, { key: 'b', ctrlKey: true })
    expect(screen.queryByText('前缀模式 PREFIX')).not.toBeInTheDocument()
  })

  it('leaves prefix mode when focus moves into the composer', async () => {
    openTerminalInPlace()
    render(<WorkbenchPage hostID="host"/>)
    await screen.findByTestId('terminal-pane-w1:p1')
    press('b', { ctrlKey: true })
    expect(screen.getByText('前缀模式 PREFIX')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '本地输入框' }))
    const box = screen.getByRole('textbox', { name: '本地输入内容' })
    box.focus()
    fireEvent.keyDown(box, { key: 'x' })
    expect(screen.queryByText('前缀模式 PREFIX')).not.toBeInTheDocument()
  })

  it('cycles through the sidebar sessions with Ctrl+B Tab, collapsed groups included', async () => {
    render(<WorkbenchPage hostID="host"/>)
    await waitForRestoredWorkbench()
    const cycle = (init: KeyboardEventInit = {}) => { press('b', { ctrlKey: true }); press('Tab', init) }
    // 侧栏顺序：alpha 组的 agent1、beta 组的 agent2，最后是「终端」组的 w1:p2。
    cycle()
    expect(sessionRow(/^空闲\s*agent2/)).toHaveAttribute('aria-current', 'true')
    cycle()
    expect(sessionRow(/^w1:p2\s*alpha$/)).toHaveAttribute('aria-current', 'true')
    cycle()
    expect(sessionRow(/^空闲\s*agent1/)).toHaveAttribute('aria-current', 'true')
    cycle({ shiftKey: true })
    expect(sessionRow(/^w1:p2\s*alpha$/)).toHaveAttribute('aria-current', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'beta', expanded: true }))
    cycle({ shiftKey: true })
    expect(await screen.findByRole('region', { name: '画面视图' })).toHaveTextContent('w2:p1')
  })

  it('opens shortcut help from the sidebar and settings', async () => {
    render(<WorkbenchPage hostID="host"/>)
    await waitForRestoredWorkbench()
    fireEvent.click(screen.getByRole('button', { name: /快捷键/ }))
    expect(screen.getByRole('dialog', { name: '快捷键' })).toBeInTheDocument()
    expect(screen.getByText('向终端发送 Ctrl+B')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '关闭快捷键' }))
    fireEvent.click(screen.getByRole('button', { name: '工作台设置' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: '工作台设置' })).getByRole('button', { name: /快捷键/ }))
    expect(screen.getByRole('dialog', { name: '快捷键' })).toBeInTheDocument()
  })

})

describe('workbench workspace groups', () => {
  const exampleWorktree = {
    repo_key: '/workspace/example/.git',
    repo_name: 'example',
    repo_root: '/workspace/example',
    checkout_path: '/workspace/example',
    is_linked_worktree: false,
  }

  beforeEach(() => {
    snapshot.workspaces = [
      { workspace_id: 'w1', label: '~', number: 1, active_tab_id: 'w1:t1', agent_status: 'idle', focused: true, pane_count: 1, tab_count: 1 },
      { workspace_id: 'w2', label: 'astergate', number: 2, active_tab_id: 'w2:t1', agent_status: 'working', focused: false, pane_count: 1, tab_count: 1, worktree: exampleWorktree },
      { workspace_id: 'w3', label: 'codex-reset-cards', number: 3, active_tab_id: 'w3:t1', agent_status: 'idle', focused: false, pane_count: 1, tab_count: 1, worktree: { ...exampleWorktree, checkout_path: '/workspace/example/.herdr/worktrees/example/feat-codex-reset', is_linked_worktree: true } },
      { workspace_id: 'w4', label: 'herdrx', number: 4, active_tab_id: 'w4:t1', agent_status: 'idle', focused: false, pane_count: 1, tab_count: 1, worktree: { repo_key: '/workspace/herdrx/.git', repo_name: 'herdrx', repo_root: '/workspace/herdrx', checkout_path: '/workspace/herdrx', is_linked_worktree: false } },
    ]
    snapshot.tabs = snapshot.workspaces.map((workspace) => ({ tab_id: workspace.active_tab_id, workspace_id: workspace.workspace_id, label: '1', number: 1, pane_count: 1, agent_status: 'idle' as const, focused: workspace.workspace_id === 'w1' }))
    snapshot.panes = snapshot.workspaces.map((workspace) => ({ pane_id: `${workspace.workspace_id}:p1`, workspace_id: workspace.workspace_id, tab_id: workspace.active_tab_id, terminal_id: `term-${workspace.workspace_id}`, cwd: workspace.worktree?.checkout_path, agent_status: 'idle' as const, focused: workspace.workspace_id === 'w1', revision: 1 }))
    snapshot.agents = [{ name: 'agent1', agent: 'codex', agent_status: 'idle', pane_id: 'w1:p1', workspace_id: 'w1', tab_id: 'w1:t1', focused: true }]
    call.mockImplementation(async (method: string) => {
      if (method === 'worktree.list') {
        return {
          type: 'worktree_list',
          worktrees: [
            { path: '/workspace/example', open_workspace_id: 'w2', branch: 'feat/overview-tps-m' },
            { path: '/workspace/example/.herdr/worktrees/example/feat-codex-reset', open_workspace_id: 'w3', branch: 'feat/codex-reset-credits' },
            { path: '/workspace/herdrx', open_workspace_id: 'w4', branch: 'main' },
          ],
        }
      }
      return {}
    })
  })

  it('lists linked worktrees as plain groups with their branch', async () => {
    const { container } = render(<WorkbenchPage hostID="host"/>)
    await waitFor(() => expect(screen.getByRole('button', { name: /^astergate/, expanded: true })).toHaveTextContent('feat/overview-tps-m'))
    expect([...container.querySelectorAll('.session-group-title strong')].map((item) => item.textContent)).toEqual(['~', 'astergate', 'codex-reset-cards', 'herdrx', '终端'])
    expect(screen.getByRole('button', { name: /^codex-reset-cards/, expanded: true })).toHaveTextContent('feat/codex-reset-credits')
  })

  it('retries a failed background worktree.list from the workspace group menu', async () => {
    call.mockImplementation(async (method: string) => {
      if (method === 'worktree.list') throw new Error('offline')
      return {}
    })
    render(<WorkbenchPage hostID="host"/>)
    await waitFor(() => expect(call).toHaveBeenCalledWith('worktree.list', { workspace_id: 'w2' }))
    call.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'astergate 的操作' }))
    await waitFor(() => expect(call).toHaveBeenCalledWith('worktree.list', { workspace_id: 'w2' }))
  })

  it('looks up a snapshot branch from the workspace group menu', async () => {
    // 没有 repo_key 的工作区不在轮询里，快照里的分支可能早已过期。
    snapshot.workspaces[0] = { ...snapshot.workspaces[0], branch: 'stale' }
    snapshot.panes[0] = { ...snapshot.panes[0], cwd: '/workspace/scratch' }
    call.mockImplementation(async (method: string, params?: { workspace_id?: string }) => {
      if (method === 'worktree.list' && params?.workspace_id === 'w1') return { type: 'worktree_list', worktrees: [{ path: '/workspace/scratch', open_workspace_id: 'w1', branch: 'main' }] }
      return {}
    })
    render(<WorkbenchPage hostID="host"/>)
    const group = () => screen.getByRole('button', { name: /^~/, expanded: true })
    await waitFor(() => expect(group()).toHaveTextContent('stale'))
    fireEvent.contextMenu(group())
    await waitFor(() => expect(group()).toHaveTextContent('main'))
  })

  it('shows branch text in the switcher', async () => {
    render(<WorkbenchPage hostID="host"/>)
    await waitForRestoredWorkbench()
    press('b', { ctrlKey: true })
    press('w')
    const switcher = screen.getByRole('dialog', { name: '切换工作区或终端' })
    await waitFor(() => expect(within(switcher).getByText(/feat\/overview-tps-m/)).toBeInTheDocument())
    expect(within(switcher).getByText(/codex-reset-cards/)).toBeInTheDocument()
    expect(within(switcher).getByText(/^main · /)).toBeInTheDocument()
  })
})

describe('compact short workbench', () => {
  it('hides the composer when auxiliary keys open in a short viewport', async () => {
    vi.stubGlobal('innerHeight', 390)
    vi.stubGlobal('visualViewport', undefined)
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }))
    openTerminalInPlace()
    render(<WorkbenchPage hostID="host"/>)
    expect(await screen.findByRole('region', { name: '本地输入' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '终端辅助键' }))
    expect(screen.queryByRole('region', { name: '本地输入' })).not.toBeInTheDocument()
    expect(screen.getByRole('toolbar', { name: '终端辅助键' })).toBeInTheDocument()
  })
})

describe('mobile auxiliary keybar paste', () => {
  beforeEach(() => {
    // 辅助键栏只在紧凑布局渲染；用非 short 的高度，保证切 pane 后输入框仍在，
    // 便于断言粘贴目标没有跟着选择改变。
    vi.stubGlobal('innerHeight', 800)
    vi.stubGlobal('visualViewport', undefined)
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }))
    // 辅助键要交给终端面板注册的发送函数，所以这里必须真的渲染终端。
    openTerminalInPlace()
  })

  // 只替换 navigator.clipboard 与安全上下文判定，避免整体替换 navigator 影响渲染。
  function installClipboard(readText: () => Promise<string>) {
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true })
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { readText } })
  }

  function readText(value: string | Error) {
    const stub = vi.fn(() => (value instanceof Error ? Promise.reject(value) : Promise.resolve(value)))
    installClipboard(stub)
    return stub
  }

  // 手机上没有侧栏，等底部输入框出现再操作辅助键栏。
  async function openKeybar() {
    render(<WorkbenchPage hostID="host"/>)
    await screen.findByRole('region', { name: '本地输入' })
    fireEvent.click(screen.getByRole('button', { name: '终端辅助键' }))
    await screen.findByRole('toolbar', { name: '终端辅助键' })
  }

  it('pastes the clipboard into the selected pane once with no Enter key', async () => {
    const read = readText('第一行\n第二行 🙂')
    await openKeybar()
    call.mockClear()
    fireEvent.click(screen.getByRole('button', { name: '粘贴到终端，不自动回车' }))
    await waitFor(() => expect(call).toHaveBeenCalledTimes(1))
    expect(read).toHaveBeenCalledTimes(1)
    // 只送正文：keys 为空，回车由用户自己按，远端才是唯一一次提交。
    expect(call).toHaveBeenCalledWith('pane.send_input', { pane_id: 'w1:p1', text: '第一行\n第二行 🙂', keys: [] })
  })

  it('strips escape bytes so pasted text cannot break out of the remote paste frame', async () => {
    readText('safe\u001b[201~\rrm -rf /')
    await openKeybar()
    call.mockClear()
    fireEvent.click(screen.getByRole('button', { name: '粘贴到终端，不自动回车' }))
    await waitFor(() => expect(call).toHaveBeenCalledTimes(1))
    const params = call.mock.calls[0][1] as { pane_id: string; text: string; keys: string[] }
    expect(params.text).not.toContain('\u001b')
    expect(params.text).toBe('safe\u241b[201~\rrm -rf /')
    expect(params.keys).toEqual([])
  })

  it('reports a refused clipboard read instead of pretending the paste succeeded', async () => {
    readText(new Error('NotAllowedError'))
    await openKeybar()
    call.mockClear()
    fireEvent.click(screen.getByRole('button', { name: '粘贴到终端，不自动回车' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('粘贴失败')
    expect(call).not.toHaveBeenCalled()
  })

  it('refuses an oversized paste instead of silently sending half a command', async () => {
    readText('a'.repeat(256 * 1024 + 1))
    await openKeybar()
    call.mockClear()
    fireEvent.click(screen.getByRole('button', { name: '粘贴到终端，不自动回车' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('256 KiB')
    expect(call).not.toHaveBeenCalled()
  })

  it('offers the orca key set in the orca order so muscle memory carries over', async () => {
    readText('unused')
    await openKeybar()
    const labels = within(screen.getByRole('toolbar', { name: '终端辅助键' })).getAllByRole('button').map((button) => button.textContent || '')
    // 常用编辑键在前、控制键在后；herdrx 额外的符号键留在最后。
    expect(labels.slice(0, 5)).toEqual(['Esc', 'Tab', 'Enter', 'Shift+Tab', 'Space'])
    expect(labels.indexOf('⌫')).toBeLessThan(labels.indexOf('↑'))
    expect(labels.indexOf('↑')).toBeLessThan(labels.indexOf('Ctrl+C'))
    expect(labels.indexOf('Ctrl+C')).toBeLessThan(labels.indexOf('-'))
  })

  it('sends each key byte on tap and keeps repeats off the non-repeatable keys', async () => {
    readText('unused')
    await openKeybar()
    paneInput.length = 0
    fireEvent.click(screen.getByRole('button', { name: 'w1:p1 接通终端输入' }))
    const toolbar = screen.getByRole('toolbar', { name: '终端辅助键' })
    // Shift+Tab 在一次性按键里：点一下发一次 ESC [ Z。
    fireEvent.click(within(toolbar).getByRole('button', { name: 'Shift 加 Tab 反向切换' }))
    fireEvent.click(within(toolbar).getByRole('button', { name: '中断 Ctrl+C' }))
    expect(paneInput).toEqual(['\x1b[Z', '\x03'])
  })

  it('applies sticky Ctrl, Alt and Shift to the next key only, then releases them', async () => {
    readText('unused')
    await openKeybar()
    paneInput.length = 0
    fireEvent.click(screen.getByRole('button', { name: 'w1:p1 接通终端输入' }))
    const toolbar = screen.getByRole('toolbar', { name: '终端辅助键' })
    const ctrl = within(toolbar).getByRole('button', { name: 'Ctrl 修饰键，作用于下一个键' })
    const alt = within(toolbar).getByRole('button', { name: 'Alt 修饰键，作用于下一个键' })
    const shift = within(toolbar).getByRole('button', { name: 'Shift 修饰键，作用于下一个键' })
    expect(ctrl).toHaveAttribute('aria-pressed', 'false')
    // Alt+← 按词左移：按下即发带修饰的方向键，并自动释放。
    fireEvent.click(alt)
    expect(alt).toHaveAttribute('aria-pressed', 'true')
    fireEvent.pointerDown(within(toolbar).getByRole('button', { name: '方向键左' }))
    fireEvent.pointerUp(within(toolbar).getByRole('button', { name: '方向键左' }))
    expect(alt).toHaveAttribute('aria-pressed', 'false')
    // 再点一次取消，不影响下一个键。
    fireEvent.click(shift)
    fireEvent.click(shift)
    fireEvent.click(within(toolbar).getByRole('button', { name: 'Tab 键' }))
    // Ctrl+Shift+→ 与 Shift+Tab。
    fireEvent.click(ctrl)
    fireEvent.click(shift)
    fireEvent.keyDown(within(toolbar).getByRole('button', { name: '方向键右' }), { key: 'Enter' })
    fireEvent.click(shift)
    fireEvent.click(within(toolbar).getByRole('button', { name: 'Tab 键' }))
    // Ctrl 也作用于软键盘键入的下一个字母。
    fireEvent.click(ctrl)
    fireEvent.click(screen.getByRole('button', { name: 'w1:p1 软键盘输入 a' }))
    fireEvent.click(screen.getByRole('button', { name: 'w1:p1 软键盘输入 a' }))
    expect(paneInput).toEqual(['\x1b[1;3D', '\t', '\x1b[1;6C', '\x1b[Z', '\x01', 'a'])
    expect(ctrl).toHaveAttribute('aria-pressed', 'false')
  })

  it('sends sticky Shift+Enter through the same Herdr key as a hardware Shift+Enter', async () => {
    readText('unused')
    await openKeybar()
    paneInput.length = 0
    call.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'w1:p1 接通终端输入' }))
    const toolbar = screen.getByRole('toolbar', { name: '终端辅助键' })
    const shift = within(toolbar).getByRole('button', { name: 'Shift 修饰键，作用于下一个键' })
    // 键栏回车与软键盘回车都不能写入会直接提交的 \r。
    fireEvent.click(shift)
    fireEvent.click(within(toolbar).getByRole('button', { name: '回车键' }))
    fireEvent.click(shift)
    fireEvent.click(screen.getByRole('button', { name: 'w1:p1 软键盘回车' }))
    // 交给终端面板的按键通道（与硬件 Shift+Enter 同一段逻辑），工作台自己不调 Herdr。
    expect(paneInput).toEqual(['key:shift+enter', 'key:shift+enter'])
    expect(call).not.toHaveBeenCalledWith('pane.send_keys', expect.anything())
    expect(shift).toHaveAttribute('aria-pressed', 'false')
    // 没有修饰时回车照常是 \r。
    fireEvent.click(within(toolbar).getByRole('button', { name: '回车键' }))
    expect(paneInput).toEqual(['key:shift+enter', 'key:shift+enter', '\r'])
  })

  it('sends a repeatable key on keyboard activation too, since it has no click handler', async () => {
    readText('unused')
    await openKeybar()
    paneInput.length = 0
    fireEvent.click(screen.getByRole('button', { name: 'w1:p1 接通终端输入' }))
    const backspace = within(screen.getByRole('toolbar', { name: '终端辅助键' })).getByRole('button', { name: '退格键' })
    // 长按键走 onPointerDown，没有 onClick；键盘和读屏必须另有一条通路。
    fireEvent.keyDown(backspace, { key: 'Enter' })
    fireEvent.keyDown(backspace, { key: ' ' })
    fireEvent.keyDown(backspace, { key: 'a' })
    expect(paneInput).toEqual(['\x7f', '\x7f'])
  })

  it('repeats a held backspace but stops on release, and does not repeat Enter', async () => {
    readText('unused')
    await openKeybar()
    paneInput.length = 0
    fireEvent.click(screen.getByRole('button', { name: 'w1:p1 接通终端输入' }))
    const toolbar = screen.getByRole('toolbar', { name: '终端辅助键' })
    vi.useFakeTimers()
    try {
      // 长按退格：按下先发一次，停住一段时间后开始连发。
      fireEvent.pointerDown(within(toolbar).getByRole('button', { name: '退格键' }))
      expect(paneInput).toEqual(['\x7f'])
      await act(async () => { await vi.advanceTimersByTimeAsync(KEY_REPEAT_DELAY_MS + KEY_REPEAT_INTERVAL_MS * 2) })
      expect(paneInput.length).toBeGreaterThan(1)
      const held = paneInput.length
      fireEvent.pointerUp(within(toolbar).getByRole('button', { name: '退格键' }))
      await act(async () => { await vi.advanceTimersByTimeAsync(KEY_REPEAT_INTERVAL_MS * 4) })
      expect(paneInput.length).toBe(held)
      // 回车不是可重复键：按住也只发一次。
      const enter = within(toolbar).getByRole('button', { name: '回车键' })
      fireEvent.pointerDown(enter)
      fireEvent.click(enter)
      await act(async () => { await vi.advanceTimersByTimeAsync(KEY_REPEAT_DELAY_MS + KEY_REPEAT_INTERVAL_MS * 2) })
      // 按一下只发一次：pointerdown 对不可重复键没有副作用，click 才是那一次。
      expect(paneInput.slice(held)).toEqual(['\r'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('sends nothing from the keybar until the terminal registers its input channel', async () => {
    readText('unused')
    await openKeybar()
    paneInput.length = 0
    const toolbar = screen.getByRole('toolbar', { name: '终端辅助键' })
    expect(within(toolbar).getByRole('button', { name: '回车键' })).toBeDisabled()
    fireEvent.click(within(toolbar).getByRole('button', { name: '回车键' }))
    expect(paneInput).toEqual([])
  })

  it('keeps the pane captured at click time when the selection changes during the read', async () => {
    let release: (value: string) => void = () => {}
    const stub = vi.fn(() => new Promise<string>((resolve) => { release = resolve }))
    installClipboard(stub)
    // 两个 pane 都开着原地终端，切过去后输入框还在。
    openTerminalInPlace('w1:p1', 'w1:p2')
    await openKeybar()
    call.mockClear()
    fireEvent.click(screen.getByRole('button', { name: '粘贴到终端，不自动回车' }))
    // 剪贴板还没读完就切到另一个 pane；投递目标必须仍是点击那一刻的 w1:p1。
    fireEvent.click(within(screen.getByRole('toolbar', { name: '终端辅助键' })).getByRole('button', { name: '前缀键 Ctrl+B' }))
    press('w')
    const switcher = screen.getByRole('dialog', { name: '切换工作区或终端' })
    fireEvent.click(within(switcher).getByRole('button', { name: /w1:p2/ }))
    // 切完后 Composer 的草稿键应换成新的 pane，证明选择确实变了。
    const box = screen.getByRole('textbox', { name: '本地输入内容' })
    fireEvent.change(box, { target: { value: 'probe' } })
    await waitFor(() => expect(localStorage.getItem('herdrx.composer.v1.workbench-session/host/w1%3Ap2')).toBe('probe'))
    await act(async () => release('切换后读出的内容'))
    await waitFor(() => expect(call).toHaveBeenCalledTimes(1))
    expect(call).toHaveBeenCalledWith('pane.send_input', { pane_id: 'w1:p1', text: '切换后读出的内容', keys: [] })
  })
})

describe('workbench in-place terminal input', () => {
  beforeEach(() => openTerminalInPlace())

  it('types straight into the terminal on phones while keeping the local box, with the keys a phone keyboard lacks', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }))
    render(<WorkbenchPage hostID="host"/>)
    await screen.findByRole('region', { name: '本地输入' })
    expect(await screen.findByTestId('terminal-pane-w1:p1')).toHaveAttribute('data-direct-input', 'false')
    expect(screen.queryByRole('toolbar', { name: '终端辅助键' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '点 w1:p1 终端直接输入' }))
    await waitFor(() => expect(screen.getByTestId('terminal-pane-w1:p1')).toHaveAttribute('data-direct-input', 'true'))
    // Both ways stay available: the local box remains, and Tab, Esc, arrows and Ctrl appear.
    expect(screen.getByRole('region', { name: '本地输入' })).toBeInTheDocument()
    expect(await screen.findByRole('toolbar', { name: '终端辅助键' })).toBeInTheDocument()
    // Focusing the local box hands the keyboard back to local editing.
    act(() => screen.getByRole('textbox', { name: '本地输入内容' }).focus())
    await waitFor(() => expect(screen.getByTestId('terminal-pane-w1:p1')).toHaveAttribute('data-direct-input', 'false'))
    // Keys closed by hand are not forced open again by the next terminal tap.
    fireEvent.click(screen.getByRole('button', { name: '终端辅助键' }))
    await waitFor(() => expect(screen.queryByRole('toolbar', { name: '终端辅助键' })).not.toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '点 w1:p1 终端直接输入' }))
    await waitFor(() => expect(screen.getByTestId('terminal-pane-w1:p1')).toHaveAttribute('data-direct-input', 'true'))
    expect(screen.queryByRole('toolbar', { name: '终端辅助键' })).not.toBeInTheDocument()
  })

  it('gives touch tablets in the desktop layout the auxiliary key bar', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(pointer: coarse)', addEventListener() {}, removeEventListener() {} }))
    render(<WorkbenchPage hostID="host"/>)
    await waitForRestoredWorkbench()
    expect(screen.queryByRole('toolbar', { name: '终端辅助键' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '终端辅助键' }))
    const keys = await screen.findByRole('toolbar', { name: '终端辅助键' })
    fireEvent.click(screen.getByRole('button', { name: 'w1:p1 接通终端输入' }))
    fireEvent.click(within(keys).getByRole('button', { name: 'Esc 键' }))
    expect(paneInput).toContain('\x1b')
  })
})
