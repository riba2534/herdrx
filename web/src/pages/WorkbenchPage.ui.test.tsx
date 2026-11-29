import { useEffect, useState, type MouseEventHandler, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { act, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HibernationStatus, Pane, SeenRounds, Snapshot } from '../types'
import { WorkbenchPage } from './WorkbenchPage'
import { api, APIError } from '../lib/api'
import { clearComposerDrafts } from '../lib/composerDrafts'
import { clearPaneViewModes, readPaneViewMode, writePaneViewMode } from '../lib/paneViewMode'
import { resetWorkbenchModeForTest, WORKBENCH_MODE_STORAGE_KEY } from '../lib/workbenchMode'
import { cacheWorkbenchSession, resetWorkbenchSessionCache } from '../lib/workbenchSession'
import { resetFirstMessagesForTest } from '../components/workbench-ui/firstMessage'
import { resetWakesForTest } from '../lib/wake'
import { rememberDirectory } from '../components/workbench-ui/DirectoryField'
import { launcherStorageKey } from '../components/workbench-ui/NewSessionComposer'

const { call, snapshotListeners, stateListeners } = vi.hoisted(() => ({ call: vi.fn().mockResolvedValue({}), snapshotListeners: [] as Array<(value: Snapshot, seen: SeenRounds, hibernation?: HibernationStatus) => void>, stateListeners: [] as Array<(state: string) => void> }))
let snapshot: Snapshot
// 首份快照同一条消息里带的休眠状态。
let firstHibernation: HibernationStatus | undefined
let connectionState = 'ready'

vi.mock('../lib/workbench', () => ({
  createClientID: () => crypto.randomUUID(),
  WorkbenchClient: class {
    call = call
    onSnapshot(handler: (value: Snapshot, seen: SeenRounds, hibernation?: HibernationStatus) => void) {
      snapshotListeners.push(handler)
      handler(snapshot, {}, firstHibernation)
      return () => { snapshotListeners.splice(snapshotListeners.indexOf(handler), 1) }
    }
    onState(handler: (state: string) => void) {
      stateListeners.push(handler)
      handler(connectionState)
      return () => { stateListeners.splice(stateListeners.indexOf(handler), 1) }
    }
    onEpoch() { return () => {} }
    connect() {}
    retryNow() {}
    dispose() {}
    hasOpenTerminals() { return false }
  },
}))
vi.mock('../lib/api', () => ({
  api: {
    host: vi.fn().mockResolvedValue({ host: { id: 'host', name: 'Local', transport: 'local' } }),
    hosts: vi.fn().mockResolvedValue({ hosts: [{ id: 'host', name: 'Local', transport: 'local' }] }),
    workbenchSession: vi.fn().mockResolvedValue({ session: null }),
    saveWorkbenchSession: vi.fn().mockResolvedValue({ session: { host_id: 'host' } }),
    pushSubscriptionStatus: vi.fn().mockResolvedValue({ subscribed: false }),
    panePrompt: vi.fn(),
    paneDialog: vi.fn(),
    launchers: vi.fn(),
    hostAgents: vi.fn(),
    startSession: vi.fn(),
    markAgentSeen: vi.fn(),
    hibernate: vi.fn(),
    wake: vi.fn(),
    dismissHibernation: vi.fn(),
  },
  APIError: class APIError extends Error {
    constructor(public status: number, public code: string, message: string, public details?: unknown) { super(message) }
  },
  currentSessionID: () => 'ui-session',
  onAuthEvent: () => () => {},
}))
vi.mock('../components/TerminalPane', () => ({
  TerminalPane: (props: { pane: Pane; active: boolean; viewMode?: string; compact?: boolean; controlsOpen?: boolean; headerControls?: ReactNode; toolsTarget?: HTMLElement | null; hibernation?: string; onContextMenu?: MouseEventHandler<HTMLElement> }) => <div data-testid={`terminal-pane-${props.pane.pane_id}`} data-active={String(props.active)} data-view-mode={props.viewMode} data-hibernation={props.hibernation} data-compact={String(Boolean(props.compact))} data-controls-open={String(Boolean(props.controlsOpen))} onContextMenu={props.onContextMenu}>{props.headerControls}{props.toolsTarget && createPortal(<button type="button">终端工具</button>, props.toolsTarget)}</div>,
}))
vi.mock('../components/ChatView', () => ({
  ChatView: (props: { pane: Pane; variant?: string; onSwitchToTerminal: () => void; renderHeader?: (items: []) => ReactNode; readOnly?: boolean }) => <div role="region" aria-label="对话视图" data-variant={props.variant} data-read-only={props.readOnly ? 'true' : 'false'}>
    {props.renderHeader?.([])}{props.pane.pane_id}<textarea aria-label="对话输入内容" className="composer-input"/><button onClick={props.onSwitchToTerminal}>对话里的切到终端</button>
  </div>,
}))
vi.mock('../components/ScreenView', () => ({
  ScreenView: (props: { pane: Pane }) => <div role="region" aria-label="画面视图">{props.pane.pane_id}</div>,
}))

const pane = (id: string, tab: string, patch: Partial<Pane> = {}): Pane => ({ pane_id: id, workspace_id: 'w1', tab_id: tab, terminal_id: id, focused: false, revision: 1, agent_status: 'idle', ...patch })
const layout = (tab: string, ids: string[]) => ({ workspace_id: 'w1', tab_id: tab, focused_pane_id: ids[0], splits: [], zoomed: false, area: { x: 0, y: 0, width: 80, height: 40 }, panes: ids.map((pane_id, index) => ({ pane_id, focused: index === 0, rect: { x: index * 40, y: 0, width: 40, height: 40 } })) })

// 侧栏的会话行：名称后面跟着状态或所在工作区。
const sessionRow = (name: RegExp) => within(screen.getByRole('navigation', { name: '会话' })).getByRole('button', { name })
const phone = () => vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }))
// 照 App 的路由：地址换了主机就按新主机重建页面。
function RoutedWorkbench() {
  const [path, setPath] = useState(window.location.pathname)
  useEffect(() => {
    const update = () => setPath(window.location.pathname)
    window.addEventListener('popstate', update)
    return () => window.removeEventListener('popstate', update)
  }, [])
  const id = decodeURIComponent(path.slice('/h/'.length))
  return <WorkbenchPage key={id} hostID={id}/>
}

function publish(next: Snapshot) {
  snapshot = next
  act(() => snapshotListeners.forEach((listener) => listener(next, {})))
}

function setConnection(state: string) {
  act(() => stateListeners.forEach((listener) => listener(state)))
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  resetWorkbenchModeForTest()
  resetWorkbenchSessionCache()
  resetFirstMessagesForTest()
  resetWakesForTest()
  clearComposerDrafts()
  clearPaneViewModes()
  firstHibernation = undefined
  connectionState = 'ready'
  snapshotListeners.length = 0
  stateListeners.length = 0
  call.mockReset().mockResolvedValue({})
  vi.mocked(api.hosts).mockReset().mockResolvedValue({ hosts: [{ id: 'host', name: 'Local', transport: 'local', created_at: '', updated_at: '' }] })
  vi.mocked(api.panePrompt).mockReset().mockResolvedValue({ delivered: 'sent' })
  vi.mocked(api.paneDialog).mockReset().mockResolvedValue({ dialog: null })
  vi.mocked(api.launchers).mockReset().mockResolvedValue({ supported: true, launchers: [{ name: 'xcc', bypass: true, fullscreen: true, teammate: true }] })
  vi.mocked(api.startSession).mockReset()
  vi.mocked(api.markAgentSeen).mockReset().mockResolvedValue({ ok: true })
  vi.mocked(api.hostAgents).mockReset().mockResolvedValue({ supported: true, agents: [
    { kind: 'claude', name: 'Claude Code', command: 'claude', installed: true },
    { kind: 'codex', name: 'Codex', command: 'codex', installed: true },
    { kind: 'pi', name: 'Pi', command: 'pi', installed: false },
    { kind: 'opencode', name: 'OpenCode', command: 'opencode', installed: true },
    { kind: 'cursor', name: 'Cursor', command: 'agent', installed: false },
    { kind: 'amp', name: 'Amp', command: 'amp', installed: false },
  ] })
  snapshot = {
    version: 'test', protocol: 1, focused_workspace_id: 'w1', focused_tab_id: 't1', focused_pane_id: 'p1',
    workspaces: [{ workspace_id: 'w1', label: 'alpha', number: 1, active_tab_id: 't1', agent_status: 'idle', focused: true, pane_count: 2, tab_count: 1 }],
    tabs: [{ tab_id: 't1', workspace_id: 'w1', label: 'main', number: 1, pane_count: 2, agent_status: 'idle', focused: true }],
    panes: [pane('p1', 't1', { agent: 'claude', label: 'Claude 会话', cwd: '/srv/app' }), pane('p2', 't1', { label: '构建', cwd: '/srv/app' })],
    layouts: [layout('t1', ['p1', 'p2'])],
    agents: [{ name: 'claude', agent: 'claude', agent_status: 'idle', pane_id: 'p1', workspace_id: 'w1', tab_id: 't1', focused: true }],
  }
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  window.history.replaceState(null, '', '/')
})

describe('Web UI mode', () => {
  it('opens in Web UI mode by default: sessions in the sidebar, one conversation, no tabs or terminal tools', async () => {
    render(<WorkbenchPage hostID="host"/>)
    expect(await screen.findByRole('region', { name: '对话视图' })).toHaveAttribute('data-variant', 'console')
    const sessions = screen.getByRole('navigation', { name: '会话' })
    expect(within(within(sessions).getByRole('region', { name: 'alpha' })).getByRole('button', { name: /^空闲\s*Claude 会话\s*空闲$/ })).toHaveAttribute('aria-current', 'true')
    // 没有 Agent 的 pane 归到「终端」组。
    expect(within(within(sessions).getByRole('region', { name: '终端' })).getByRole('button', { name: /^构建\s*alpha$/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Claude 会话，点击重命名' })).toBeInTheDocument()
    expect(screen.queryByTestId('terminal-pane-p1')).not.toBeInTheDocument()
    for (const name of ['本地输入框', '切换工作区或终端']) expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()
    // 模式开关和 Shell 模式一样放在主机栏；侧栏底部另有进 Shell 的入口，以及快捷键和设置。
    expect(within(screen.getByRole('banner', { name: '主机导航' })).getByRole('radio', { name: /Web UI 模式/ })).toBeChecked()
    for (const name of ['Shell 工作台', '快捷键', '设置']) expect(within(screen.getByRole('complementary')).getByRole('button', { name })).toBeInTheDocument()
  })

  const twoWorkspaces = () => {
    snapshot = {
      ...snapshot,
      workspaces: [...snapshot.workspaces, { workspace_id: 'w2', label: 'beta', number: 2, active_tab_id: 't2', agent_status: 'idle', focused: false, pane_count: 1, tab_count: 1 }],
      tabs: [...snapshot.tabs, { tab_id: 't2', workspace_id: 'w2', label: 'main', number: 1, pane_count: 1, agent_status: 'idle', focused: false }],
      panes: [...snapshot.panes, pane('p3', 't1', { agent: 'claude', label: '新会话' }), pane('p4', 't2', { workspace_id: 'w2', agent: 'claude', label: '另一个' })],
      layouts: [layout('t1', ['p1', 'p2', 'p3']), { ...layout('t2', ['p4']), workspace_id: 'w2' }],
      agents: [
        { ...snapshot.agents[0], state_change_seq: 2 },
        { agent: 'claude', agent_status: 'idle', pane_id: 'p3', workspace_id: 'w1', tab_id: 't1', focused: false, state_change_seq: 5 },
        { agent: 'claude', agent_status: 'idle', pane_id: 'p4', workspace_id: 'w2', tab_id: 't2', focused: false, state_change_seq: 9 },
      ],
    }
  }
  const sessionGroup = (name: string) => within(screen.getByRole('navigation', { name: '会话' })).getByRole('region', { name })
  const groupDrag = () => {
    const types: string[] = []
    return { types, setData: (type: string) => { types.push(type) }, effectAllowed: '', dropEffect: '' }
  }
  // jsdom 没有 DragEvent，坐标要手动补上；组头高度为 0，clientY 0 落在上半部分（插到前面），更大就是后面。
  const dragAt = (kind: 'dragOver' | 'drop', element: Element, dataTransfer: object, clientY: number) => {
    const event = createEvent[kind](element, { dataTransfer })
    Object.defineProperty(event, 'clientY', { value: clientY })
    fireEvent(element, event)
  }

  it('keeps the Herdr workspace order and lists sessions in a group by last activity', async () => {
    twoWorkspaces()
    render(<WorkbenchPage hostID="host"/>)
    await screen.findByRole('region', { name: '对话视图' })
    const sessions = screen.getByRole('navigation', { name: '会话' })
    expect(within(sessions).getAllByRole('region').map((group) => group.getAttribute('aria-label'))).toEqual(['alpha', 'beta', '终端'])
    const rows = within(sessionGroup('alpha')).getAllByRole('button', { name: /^空闲/ })
    expect(rows.map((row) => row.textContent)).toEqual([expect.stringContaining('新会话'), expect.stringContaining('Claude 会话')])
  })

  it('reorders workspace groups by dragging their header, through Herdr', async () => {
    twoWorkspaces()
    render(<WorkbenchPage hostID="host"/>)
    await screen.findByRole('region', { name: '对话视图' })
    dragAt('dragOver', sessionGroup('alpha'), { types: ['Files'], dropEffect: '' }, 0)
    expect(sessionGroup('alpha').className).not.toContain('session-group-drop')
    const transfer = groupDrag()
    fireEvent.dragStart(sessionGroup('alpha').querySelector('.session-group-head')!, { dataTransfer: transfer })
    expect(sessionGroup('alpha')).toHaveClass('session-group-dragging')
    // 落到原位不算移动。
    dragAt('dragOver', sessionGroup('beta'), transfer, 0)
    expect(sessionGroup('beta').className).not.toContain('session-group-drop')
    dragAt('dragOver', sessionGroup('beta'), transfer, 10)
    expect(sessionGroup('beta')).toHaveClass('session-group-drop-after')
    dragAt('drop', sessionGroup('beta'), transfer, 10)
    expect(call).toHaveBeenCalledWith('workspace.move', { workspace_id: 'w1', insert_index: 2 })
    expect(sessionGroup('alpha')).not.toHaveClass('session-group-dragging')
    call.mockClear()
    fireEvent.dragStart(sessionGroup('alpha').querySelector('.session-group-head')!, { dataTransfer: transfer })
    dragAt('drop', sessionGroup('beta'), transfer, 0)
    expect(call).not.toHaveBeenCalledWith('workspace.move', expect.anything())
  })

  it('moves a workspace group up or down from its menu', async () => {
    twoWorkspaces()
    render(<WorkbenchPage hostID="host"/>)
    fireEvent.click(await screen.findByRole('button', { name: 'alpha 的操作' }))
    expect(within(screen.getByRole('menu')).getByRole('menuitem', { name: '上移' })).toBeDisabled()
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '下移' }))
    expect(call).toHaveBeenCalledWith('workspace.move', { workspace_id: 'w1', insert_index: 2 })
    fireEvent.click(screen.getByRole('button', { name: 'beta 的操作' }))
    expect(within(screen.getByRole('menu')).getByRole('menuitem', { name: '下移' })).toBeDisabled()
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '上移' }))
    expect(call).toHaveBeenCalledWith('workspace.move', { workspace_id: 'w2', insert_index: 0 })
  })

  it('asks to upgrade Herdr when it does not know how to move a workspace, instead of the raw error', async () => {
    twoWorkspaces()
    call.mockImplementation(async (method: string) => { if (method === 'workspace.move') throw Object.assign(new Error('invalid_request: unknown variant `workspace.move`, expected one of `workspace.create`'), { code: 'herdr_error' }); return {} })
    render(<WorkbenchPage hostID="host"/>)
    fireEvent.click(await screen.findByRole('button', { name: 'alpha 的操作' }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '下移' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('当前 Herdr 版本不支持调整工作区顺序，请在远程主机升级 Herdr 后重试')
    expect(screen.queryByText(/unknown variant/)).not.toBeInTheDocument()

    // 别的失败照原样说。
    call.mockImplementation(async (method: string) => { if (method === 'workspace.move') throw new Error('主机连接尚未就绪'); return {} })
    fireEvent.click(screen.getByRole('button', { name: 'beta 的操作' }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '上移' }))
    expect(await screen.findByText('主机连接尚未就绪')).toBeInTheDocument()
  })

  it('selects the session last used on this host after visiting another host', async () => {
    twoWorkspaces()
    const first = render(<WorkbenchPage hostID="host"/>)
    await screen.findByRole('region', { name: '对话视图' })
    fireEvent.click(sessionRow(/^空闲\s*另一个/))
    first.unmount()
    // 另一台主机成了服务端记下的最后位置。
    cacheWorkbenchSession({ host_id: 'other', workspace_id: 'w9', tab_id: 't9', pane_id: 'p9' })
    vi.mocked(api.workbenchSession).mockResolvedValueOnce({ session: { host_id: 'other', workspace_id: 'w9', tab_id: 't9', pane_id: 'p9' } })
    render(<WorkbenchPage hostID="host"/>)
    await waitFor(() => expect(sessionRow(/^空闲\s*另一个/)).toHaveAttribute('aria-current', 'true'))
  })

  it('collapses a workspace group on this device and expands it again', async () => {
    const group = () => within(screen.getByRole('navigation', { name: '会话' })).getByRole('region', { name: 'alpha' })
    const { unmount } = render(<WorkbenchPage hostID="host"/>)
    await screen.findByRole('region', { name: '对话视图' })
    fireEvent.click(within(group()).getByRole('button', { name: 'alpha' }))
    expect(within(group()).getByRole('button', { name: 'alpha' })).toHaveAttribute('aria-expanded', 'false')
    expect(within(group()).queryByRole('button', { name: /Claude 会话/ })).not.toBeInTheDocument()
    expect(sessionRow(/^构建\s*alpha$/)).toBeInTheDocument()

    unmount()
    render(<WorkbenchPage hostID="host"/>)
    await screen.findByRole('region', { name: '对话视图' })
    expect(within(group()).queryByRole('button', { name: /Claude 会话/ })).not.toBeInTheDocument()
    fireEvent.click(within(group()).getByRole('button', { name: 'alpha' }))
    expect(within(group()).getByRole('button', { name: 'alpha' })).toHaveAttribute('aria-expanded', 'true')
    expect(within(group()).getByRole('button', { name: /^空闲\s*Claude 会话\s*空闲$/ })).toBeInTheDocument()
  })

  it('opens the terminal of a session in place from its title bar and goes back to the conversation', async () => {
    render(<WorkbenchPage hostID="host"/>)
    await screen.findByRole('region', { name: '对话视图' })
    fireEvent.click(within(screen.getByRole('main')).getByRole('button', { name: '终端' }))
    expect(screen.getByTestId('terminal-pane-p1')).toHaveAttribute('data-active', 'true')
    expect(screen.queryByRole('region', { name: '对话视图' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '对话' }))
    expect(screen.getByRole('region', { name: '对话视图' })).toBeInTheDocument()
    expect(screen.queryByTestId('terminal-pane-p1')).not.toBeInTheDocument()
    expect(localStorage.getItem(WORKBENCH_MODE_STORAGE_KEY)).toBeNull()
  })

  it('keeps a Claude conversation readable under a banner while the host is offline', async () => {
    connectionState = 'offline'
    render(<WorkbenchPage hostID="host"/>)
    expect(await screen.findByRole('region', { name: '对话视图' })).toHaveAttribute('data-read-only', 'true')
    expect(screen.queryByRole('heading', { name: '主机暂时不可用' })).not.toBeInTheDocument()
    const banner = screen.getByRole('status')
    expect(banner).toHaveTextContent('已断开')
    expect(within(banner).getByRole('button', { name: '立即重连' })).toBeInTheDocument()
    expect(within(banner).getByRole('button', { name: '返回主机' })).toBeInTheDocument()
  })

  it('keeps the conversation read-only through reconnect attempts until the host is ready', async () => {
    connectionState = 'offline'
    render(<WorkbenchPage hostID="host"/>)
    await screen.findByRole('region', { name: '对话视图' })
    const emit = (state: string) => act(() => { for (const handler of stateListeners) handler(state) })
    const readOnly = () => screen.getByRole('region', { name: '对话视图' }).getAttribute('data-read-only')
    // 每次重试先报 connecting，失败回到 offline；连上了但主机还不可用时报 degraded。
    for (const state of ['connecting', 'offline', 'connecting', 'degraded']) {
      emit(state)
      expect(readOnly(), state).toBe('true')
      expect(screen.getByRole('status')).toBeInTheDocument()
      expect(screen.queryByRole('heading', { name: /正在连接主机|主机暂时不可用/ })).not.toBeInTheDocument()
    }
    emit('ready')
    expect(readOnly()).toBe('false')
    // 从 ready 直接重连（比如回前台发现连接半开）不加只读。
    emit('connecting')
    expect(readOnly()).toBe('false')
    expect(screen.getByRole('status')).toBeInTheDocument()
  })

  it('still covers the in-place terminal and the screen view with the offline overlay', async () => {
    connectionState = 'offline'
    render(<WorkbenchPage hostID="host"/>)
    await screen.findByRole('region', { name: '对话视图' })
    fireEvent.click(within(screen.getByRole('main')).getByRole('button', { name: '终端' }))
    expect(screen.getByTestId('terminal-pane-p1')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '主机暂时不可用' })).toBeInTheDocument()
    fireEvent.click(sessionRow(/^构建\s*alpha$/))
    expect(screen.getByRole('region', { name: '画面视图' })).toHaveTextContent('p2')
    expect(screen.getByRole('heading', { name: '主机暂时不可用' })).toBeInTheDocument()
  })

  it('names the screen as where the title bar goes back to from the terminal of a session shown as its screen', async () => {
    writePaneViewMode('host', 'p1', 'screen')
    render(<WorkbenchPage hostID="host"/>)
    await screen.findByRole('region', { name: '画面视图' })
    fireEvent.click(sessionRow(/^构建\s*alpha$/))
    fireEvent.click(within(screen.getByRole('main')).getByRole('button', { name: '终端' }))
    expect(await screen.findByTestId('terminal-pane-p2')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '对话' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '画面' })).toHaveAttribute('data-tooltip', '回到画面')
    fireEvent.click(screen.getByRole('button', { name: '画面' }))
    expect(screen.getByRole('region', { name: '画面视图' })).toHaveTextContent('p2')
    expect(screen.queryByTestId('terminal-pane-p2')).not.toBeInTheDocument()
    // Claude 会话改看画面后，同样回到画面。
    fireEvent.click(sessionRow(/^空闲\s*Claude 会话\s*空闲$/))
    fireEvent.click(within(screen.getByRole('main')).getByRole('button', { name: '终端' }))
    expect(screen.getByTestId('terminal-pane-p1')).toHaveAttribute('data-active', 'true')
    fireEvent.click(screen.getByRole('button', { name: '画面' }))
    expect(screen.getByRole('region', { name: '画面视图' })).toHaveTextContent('p1')
  })

  it('keeps the in-place terminal of each session open across session switches, host switches and a refresh', async () => {
    const first = render(<WorkbenchPage hostID="host"/>)
    await screen.findByRole('region', { name: '对话视图' })
    fireEvent.click(within(screen.getByRole('main')).getByRole('button', { name: '终端' }))
    fireEvent.click(sessionRow(/^构建\s*alpha$/))
    expect(screen.queryByTestId('terminal-pane-p1')).not.toBeInTheDocument()
    fireEvent.click(within(screen.getByRole('main')).getByRole('button', { name: '终端' }))
    expect(screen.getByTestId('terminal-pane-p2')).toHaveAttribute('data-active', 'true')
    fireEvent.click(sessionRow(/^空闲\s*Claude 会话\s*空闲$/))
    expect(screen.getByTestId('terminal-pane-p1')).toHaveAttribute('data-active', 'true')

    // 切换主机和刷新都会重建页面；别的主机上同名 pane 不受影响。
    first.unmount()
    const other = render(<WorkbenchPage hostID="other"/>)
    expect(await screen.findByRole('region', { name: '对话视图' })).toBeInTheDocument()
    expect(screen.queryByTestId('terminal-pane-p1')).not.toBeInTheDocument()
    other.unmount()
    render(<WorkbenchPage hostID="host"/>)
    expect(await screen.findByTestId('terminal-pane-p1')).toHaveAttribute('data-active', 'true')
  })

  it('folds the terminal display settings into a group unless settings are opened from the in-place terminal', async () => {
    render(<WorkbenchPage hostID="host"/>)
    await screen.findByRole('region', { name: '对话视图' })
    fireEvent.click(screen.getByRole('button', { name: /^设置$/ }))
    let dialog = screen.getByRole('dialog', { name: '工作台设置' })
    const group = () => within(screen.getByRole('dialog', { name: '工作台设置' })).getByText('终端显示').closest('details')
    expect(group()).not.toHaveAttribute('open')
    expect(group()).toContainElement(within(dialog).getByLabelText('终端主题'))
    expect(group()).not.toContainElement(within(dialog).getByText('Agent 通知'))
    fireEvent.click(within(dialog).getByRole('button', { name: '完成' }))

    fireEvent.click(within(screen.getByRole('main')).getByRole('button', { name: '终端' }))
    fireEvent.click(screen.getByRole('button', { name: '调整终端字号' }))
    dialog = screen.getByRole('dialog', { name: '工作台设置' })
    expect(group()).toHaveAttribute('open')
  })

  it('gives the in-place terminal on a computer the local input box, its tools in the session header and the terminal menu without split or view items', async () => {
    render(<WorkbenchPage hostID="host"/>)
    await screen.findByRole('region', { name: '对话视图' })
    expect(screen.queryByRole('button', { name: '本地输入框' })).not.toBeInTheDocument()
    fireEvent.click(within(screen.getByRole('main')).getByRole('button', { name: '终端' }))
    expect(screen.queryByRole('region', { name: '本地输入' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '本地输入框' }))
    expect(screen.getByRole('button', { name: '本地输入框' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('region', { name: '本地输入' })).toBeInTheDocument()
    // 终端自己的工具挂进会话标题栏，终端上面不再有第二行标题。
    expect(screen.getByRole('button', { name: '终端工具' }).closest('.session-header')).not.toBeNull()

    fireEvent.contextMenu(screen.getByTestId('terminal-pane-p1'))
    expect(within(screen.getByRole('menu')).getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['复制', '粘贴', '全选', '清除选区', '搜索', '重命名终端', '清除终端名称', '将右键发送给终端（Shift+右键仍打开本菜单）', '关闭终端'])
  })

  it('creates a terminal from the sidebar new menu or a workspace menu and opens it in place', async () => {
    call.mockImplementation(async (method: string) => method === 'tab.create' ? { tab: { tab_id: 't2', workspace_id: 'w1', label: '2', number: 2, pane_count: 1, agent_status: 'unknown', focused: false }, root_pane: pane('p3', 't2') } : {})
    render(<WorkbenchPage hostID="host"/>)
    await screen.findByRole('region', { name: '对话视图' })
    fireEvent.click(screen.getByRole('button', { name: '新建' }))
    const menu = screen.getByRole('menu', { name: '新建菜单' })
    await within(menu).findByRole('menuitem', { name: /Claude Code/ })
    expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['终端Ctrl+B C', 'Claude Code（claude）1', 'Codex2', 'OpenCode3', 'Pi未安装', 'Cursor未安装', '新建工作区', '新建 Worktree…', '打开 Worktree…'])
    fireEvent.click(within(menu).getByRole('menuitem', { name: /终端/ }))
    await waitFor(() => expect(call).toHaveBeenCalledWith('tab.create', { workspace_id: 'w1', focus: false }))
    publish({ ...snapshot, tabs: [...snapshot.tabs, { tab_id: 't2', workspace_id: 'w1', label: '2', number: 2, pane_count: 1, agent_status: 'unknown', focused: false }], panes: [...snapshot.panes, pane('p3', 't2', { cwd: '/srv/app' })], layouts: [...snapshot.layouts, layout('t2', ['p3'])] })
    expect(await screen.findByTestId('terminal-pane-p3')).toHaveAttribute('data-active', 'true')
    expect(screen.queryByRole('region', { name: '对话视图' })).not.toBeInTheDocument()

    call.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'alpha 的操作' }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '在此工作区新建终端' }))
    await waitFor(() => expect(call).toHaveBeenCalledWith('tab.create', { workspace_id: 'w1', focus: false }))
  })

  it('keeps a terminal made with Ctrl+B C in Shell out of the in-place terminals of Web UI', async () => {
    localStorage.setItem(WORKBENCH_MODE_STORAGE_KEY, 'shell')
    resetWorkbenchModeForTest()
    call.mockImplementation(async (method: string) => method === 'tab.create' ? { tab: { tab_id: 't2', workspace_id: 'w1', label: '2', number: 2, pane_count: 1, agent_status: 'unknown', focused: false }, root_pane: pane('p3', 't2') } : {})
    render(<WorkbenchPage hostID="host"/>)
    await screen.findByTestId('terminal-pane-p1')
    fireEvent.keyDown(document.body, { key: 'b', ctrlKey: true })
    fireEvent.keyDown(document.body, { key: 'c' })
    await waitFor(() => expect(call).toHaveBeenCalledWith('tab.create', { workspace_id: 'w1', focus: false }))
    publish({ ...snapshot, tabs: [...snapshot.tabs, { tab_id: 't2', workspace_id: 'w1', label: '2', number: 2, pane_count: 1, agent_status: 'unknown', focused: false }], panes: [...snapshot.panes, pane('p3', 't2', { cwd: '/srv/app' })], layouts: [...snapshot.layouts, layout('t2', ['p3'])] })
    await waitFor(() => expect(screen.getByTestId('terminal-pane-p3')).toHaveAttribute('data-active', 'true'))
    expect(sessionStorage.getItem('herdrx.ui-terminal-panes.host')).toBeNull()
    // 回到 Web UI：同一个 pane 显示它的画面，不自动打开原地终端。
    fireEvent.click(within(screen.getByRole('banner', { name: '主机导航' })).getByRole('radio', { name: /Web UI 模式/ }))
    expect(await screen.findByRole('region', { name: '画面视图' })).toHaveTextContent('p3')
    expect(screen.queryByTestId('terminal-pane-p3')).not.toBeInTheDocument()
  })

  it('shows the pane a terminal=1 link names in its terminal view in Shell, without an in-place terminal for Web UI', async () => {
    localStorage.setItem(WORKBENCH_MODE_STORAGE_KEY, 'shell')
    resetWorkbenchModeForTest()
    writePaneViewMode('host', 'p1', 'chat')
    window.history.replaceState(null, '', '/h/host?pane=p1&terminal=1')
    render(<WorkbenchPage hostID="host"/>)
    await waitFor(() => expect(screen.getByTestId('terminal-pane-p1')).toHaveAttribute('data-view-mode', 'terminal'))
    expect(window.location.search).toBe('')
    expect(sessionStorage.getItem('herdrx.ui-terminal-panes.host')).toBeNull()
  })

  it('offers a new terminal and the terminal display settings from the phone session menu', async () => {
    phone()
    window.history.replaceState(null, '', '/h/host')
    render(<WorkbenchPage hostID="host"/>)
    await screen.findByRole('region', { name: '对话视图' })
    fireEvent.click(screen.getByRole('button', { name: '会话操作' }))
    const menu = screen.getByRole('menu')
    expect(within(menu).getByRole('menuitem', { name: '在此工作区新建终端' })).toBeEnabled()
    fireEvent.click(within(menu).getByRole('menuitem', { name: '工作台设置' }))
    const dialog = await screen.findByRole('dialog', { name: '工作台设置' })
    expect(within(dialog).getByText('终端显示').closest('details')).toContainElement(within(dialog).getByLabelText('终端主题'))
  })

  it('shows a Claude session as its read-only screen from the session menu and remembers it per pane', async () => {
    // Shell 留下的「终端」值按默认的对话处理。
    writePaneViewMode('host', 'p1', 'terminal')
    const first = render(<WorkbenchPage hostID="host"/>)
    await screen.findByRole('region', { name: '对话视图' })
    fireEvent.click(screen.getByRole('button', { name: 'Claude 会话 的操作' }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '显示为画面' }))
    expect(screen.getByRole('region', { name: '画面视图' })).toHaveTextContent('p1')
    expect(screen.queryByRole('region', { name: '对话视图' })).not.toBeInTheDocument()
    expect(readPaneViewMode('host', 'p1')).toBe('screen')
    // 普通终端本来就显示画面，没有这一项。
    fireEvent.click(screen.getByRole('button', { name: '构建 的操作' }))
    expect(within(screen.getByRole('menu')).queryByRole('menuitem', { name: /^显示为/ })).not.toBeInTheDocument()
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })

    first.unmount()
    render(<WorkbenchPage hostID="host"/>)
    expect(await screen.findByRole('region', { name: '画面视图' })).toHaveTextContent('p1')
    fireEvent.click(screen.getByRole('button', { name: 'Claude 会话 的操作' }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '显示为对话' }))
    expect(screen.getByRole('region', { name: '对话视图' })).toBeInTheDocument()
  })

  it('renames a session from its title and closes it only after confirmation', async () => {
    render(<WorkbenchPage hostID="host"/>)
    fireEvent.click(await screen.findByRole('button', { name: 'Claude 会话，点击重命名' }))
    const prompt = screen.getByRole('dialog', { name: '重命名会话' })
    expect(within(prompt).getByLabelText('名称')).toHaveValue('Claude 会话')
    expect(within(prompt).getByLabelText('名称')).toHaveAttribute('placeholder', 'claude')
    fireEvent.change(within(prompt).getByLabelText('名称'), { target: { value: '修登录' } })
    fireEvent.click(within(prompt).getByRole('button', { name: '保存' }))
    await waitFor(() => expect(call).toHaveBeenCalledWith('pane.rename', { pane_id: 'p1', label: '修登录' }))
    await waitFor(() => expect(prompt).not.toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: 'Claude 会话 的操作' }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '关闭会话' }))
    const confirm = await screen.findByRole('alertdialog', { name: '关闭会话' })
    expect(call).not.toHaveBeenCalledWith('pane.close', expect.anything())
    fireEvent.click(within(confirm).getByRole('button', { name: '关闭会话' }))
    await waitFor(() => expect(call).toHaveBeenCalledWith('pane.close', { pane_id: 'p1' }))
  })

  it('opens the terminal of a session in place from its menu, and choosing it again keeps it open', async () => {
    render(<WorkbenchPage hostID="host"/>)
    fireEvent.click(await screen.findByRole('button', { name: 'Claude 会话 的操作' }))
    const menu = screen.getByRole('menu')
    expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['重命名', '清除名称', '休眠此会话', '显示为画面', '打开终端', '在 Shell 中打开', '关闭会话'])
    fireEvent.click(within(menu).getByRole('menuitem', { name: '打开终端' }))
    expect(await screen.findByTestId('terminal-pane-p1')).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: '对话视图' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Claude 会话 的操作' }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '打开终端' }))
    expect(screen.getByTestId('terminal-pane-p1')).toBeInTheDocument()
    expect(window.location.search).toBe('')
    expect(localStorage.getItem(WORKBENCH_MODE_STORAGE_KEY)).toBeNull()
  })

  it('keeps the in-place terminal open after a reload of this tab', async () => {
    const first = render(<WorkbenchPage hostID="host"/>)
    fireEvent.click(await screen.findByRole('button', { name: 'Claude 会话 的操作' }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '打开终端' }))
    expect(await screen.findByTestId('terminal-pane-p1')).toBeInTheDocument()
    await waitFor(() => expect(JSON.parse(sessionStorage.getItem('herdrx.ui-terminal-panes.host') || '[]')).toEqual(['p1']))
    first.unmount()
    render(<WorkbenchPage hostID="host"/>)
    expect(await screen.findByTestId('terminal-pane-p1')).toBeInTheDocument()
  })

  it('still opens the terminal in place when this tab cannot store it', async () => {
    // 本标签页的存储写不进：读照常（是空的），写就抛错。
    vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => { throw new DOMException('quota', 'QuotaExceededError') }, removeItem: () => {}, clear: () => {}, key: () => null, length: 0 })
    render(<WorkbenchPage hostID="host"/>)
    fireEvent.click(await screen.findByRole('button', { name: 'Claude 会话 的操作' }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '打开终端' }))
    expect(await screen.findByTestId('terminal-pane-p1')).toBeInTheDocument()
  })

  it('opens a session in Shell from its menu on the same pane, only this once and without calling Herdr', async () => {
    writePaneViewMode('host', 'p2', 'screen')
    render(<WorkbenchPage hostID="host"/>)
    await screen.findByRole('region', { name: '对话视图' })
    call.mockClear()
    fireEvent.click(screen.getByRole('button', { name: '构建 的操作' }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '在 Shell 中打开' }))
    await waitFor(() => expect(screen.getByTestId('terminal-pane-p2')).toHaveAttribute('data-active', 'true'))
    // Shell 里停在终端视图上，不停在画面或对话上。
    expect(screen.getByTestId('terminal-pane-p2')).toHaveAttribute('data-view-mode', 'terminal')
    expect(within(screen.getByRole('banner', { name: '主机导航' })).getByRole('radio', { name: /Web Shell 模式/ })).toBeChecked()
    expect(localStorage.getItem(WORKBENCH_MODE_STORAGE_KEY)).toBeNull()
    expect(call).not.toHaveBeenCalled()
  })

  it('hibernates a Claude session from its menu only after confirming, then marks it hibernated', async () => {
    vi.mocked(api.hibernate).mockReset().mockResolvedValue({ state: 'hibernated', pane_id: 'p1', session_id: '11111111-1111-4111-8111-111111111111' })
    // Herdr 只在 Agent 上报了会话文件路径：取文件名作会话编号。
    snapshot.agents = [{ ...snapshot.agents[0], agent_session: { source: 'herdr:claude', agent: 'claude', kind: 'path', value: '/home/u/.claude/projects/app/11111111-1111-4111-8111-111111111111.jsonl' } }]
    render(<WorkbenchPage hostID="host"/>)
    await screen.findByRole('region', { name: '对话视图' })
    fireEvent.click(screen.getByRole('button', { name: 'Claude 会话 的操作' }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '休眠此会话' }))
    const confirm = await screen.findByRole('alertdialog', { name: '休眠此会话' })
    expect(confirm).toHaveTextContent('Claude 会退出以释放远程主机资源，会话记录保留；之后点「恢复」或在这个会话里发消息，会在原终端恢复。如果这个终端是用「claude; exit」一类命令启动的，Claude 退出后终端会跟着关闭。')
    expect(api.hibernate).not.toHaveBeenCalled()
    fireEvent.click(within(confirm).getByRole('button', { name: '休眠' }))
    await waitFor(() => expect(api.hibernate).toHaveBeenCalledWith('host', 'p1', '11111111-1111-4111-8111-111111111111'))
    expect(await screen.findByText(/会话已休眠：Claude 已退出/)).toBeInTheDocument()
    expect(sessionRow(/Claude 会话\s*已休眠$/)).toBeInTheDocument()
    // 已休眠的会话不再给这一项；没有 Agent 的终端也没有。
    fireEvent.click(screen.getByRole('button', { name: 'Claude 会话 的操作' }))
    expect(within(screen.getByRole('menu')).queryByRole('menuitem', { name: '休眠此会话' })).not.toBeInTheDocument()
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    fireEvent.click(screen.getByRole('button', { name: '构建 的操作' }))
    expect(within(screen.getByRole('menu')).queryByRole('menuitem', { name: '休眠此会话' })).not.toBeInTheDocument()
    expect(within(screen.getByRole('menu')).queryByRole('menuitem', { name: /保持唤醒/ })).not.toBeInTheDocument()
  })

  it('shows the reason as given when a session cannot be hibernated, sending the session the user saw', async () => {
    vi.mocked(api.hibernate).mockReset().mockRejectedValue(new APIError(409, 'session_changed', '这个终端里已经换成了另一个 Claude 会话，什么都没有输入。请刷新后再确认'))
    // pane 自带的上报优先于 Agent 上的。
    snapshot.panes = snapshot.panes.map((item) => item.pane_id === 'p1' ? { ...item, agent_session: { source: 'herdr:claude', agent: 'claude', kind: 'id', value: '22222222-2222-4222-8222-222222222222' } } : item)
    snapshot.agents = [{ ...snapshot.agents[0], agent_session: { source: 'herdr:claude', agent: 'claude', kind: 'id', value: '33333333-3333-4333-8333-333333333333' } }]
    render(<WorkbenchPage hostID="host"/>)
    await screen.findByRole('region', { name: '对话视图' })
    fireEvent.click(screen.getByRole('button', { name: 'Claude 会话 的操作' }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '休眠此会话' }))
    fireEvent.click(within(await screen.findByRole('alertdialog', { name: '休眠此会话' })).getByRole('button', { name: '休眠' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('这个终端里已经换成了另一个 Claude 会话，什么都没有输入。请刷新后再确认')
    expect(api.hibernate).toHaveBeenCalledWith('host', 'p1', '22222222-2222-4222-8222-222222222222')
    expect(screen.queryByText(/会话已休眠/)).not.toBeInTheDocument()
  })

  it('tells the in-place terminal that its session is hibernating or waking, so it holds the input', async () => {
    render(<WorkbenchPage hostID="host"/>)
    fireEvent.click(await screen.findByRole('button', { name: 'Claude 会话 的操作' }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '打开终端' }))
    const terminal = await screen.findByTestId('terminal-pane-p1')
    expect(terminal).not.toHaveAttribute('data-hibernation')
    act(() => snapshotListeners.forEach((listener) => listener(snapshot, {}, { panes: { p1: 'waking' }, modes: {}, closed: [] })))
    expect(screen.getByTestId('terminal-pane-p1')).toHaveAttribute('data-hibernation', 'waking')
  })

  it('leaves a hibernated session hibernated when its terminal is opened from the title bar or the menu', async () => {
    vi.mocked(api.wake).mockReset().mockResolvedValue({ state: 'awake', pane_id: 'p1' })
    render(<WorkbenchPage hostID="host"/>)
    await screen.findByRole('region', { name: '对话视图' })
    act(() => snapshotListeners.forEach((listener) => listener(snapshot, {}, { panes: { p1: 'hibernated' }, modes: {}, closed: [] })))
    fireEvent.click(within(screen.getByRole('main')).getByRole('button', { name: '终端' }))
    expect(await screen.findByTestId('terminal-pane-p1')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '对话' }))
    fireEvent.click(screen.getByRole('button', { name: 'Claude 会话 的操作' }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '打开终端' }))
    expect(await screen.findByTestId('terminal-pane-p1')).toBeInTheDocument()
    expect(api.wake).not.toHaveBeenCalled()
  })

  it('tells about a session whose terminal closed while hibernated until it is dismissed', async () => {
    vi.mocked(api.dismissHibernation).mockReset().mockResolvedValue({ pane_id: 'p9' })
    render(<WorkbenchPage hostID="host"/>)
    await screen.findByRole('region', { name: '对话视图' })
    act(() => snapshotListeners.forEach((listener) => listener(snapshot, {}, { panes: {}, modes: {}, closed: [{ pane_id: 'p9', workspace_id: 'w1', session_id: 'session-9', title: '旧会话', closed_at: '2026-11-20T08:00:00Z' }] })))
    expect(screen.getByText(/「旧会话」休眠时终端跟着关掉了/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '忽略' }))
    await waitFor(() => expect(screen.queryByText(/「旧会话」/)).not.toBeInTheDocument())
    expect(api.dismissHibernation).toHaveBeenCalledWith('host', 'p9')
  })

  it('starts a new session in a workspace from its group menu', async () => {
    render(<WorkbenchPage hostID="host"/>)
    fireEvent.click(await screen.findByRole('button', { name: 'alpha 的操作' }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '在此工作区新建会话' }))
    const composer = screen.getByRole('region', { name: '新建会话' })
    expect(within(composer).getByRole('combobox', { name: '新会话的位置' })).toHaveTextContent('alpha（新标签）')
    expect(screen.queryByRole('region', { name: '对话视图' })).not.toBeInTheDocument()
    fireEvent.click(within(composer).getByRole('button', { name: '关闭新建会话' }))
    expect(await screen.findByRole('region', { name: '对话视图' })).toBeInTheDocument()
  })

  it('does not mark the session behind the new-session page as seen', async () => {
    // 点开新建页之前窗口没有焦点，什么都不会记；之后再给焦点。
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    const dwell = () => act(() => new Promise((resolve) => setTimeout(resolve, 1100)))
    render(<WorkbenchPage hostID="host"/>)
    await screen.findByRole('region', { name: '对话视图' })
    fireEvent.click(within(screen.getByRole('complementary')).getByRole('button', { name: '新建会话' }))
    const composer = screen.getByRole('region', { name: '新建会话' })
    focus.mockReturnValue(true)
    act(() => { window.dispatchEvent(new Event('focus')) })
    await dwell()
    expect(api.markAgentSeen).not.toHaveBeenCalled()

    fireEvent.click(within(composer).getByRole('button', { name: '关闭新建会话' }))
    await dwell()
    expect(api.markAgentSeen).toHaveBeenCalledWith('host', 'p1', 0)
  })

  it('opens the new-session page in Web UI for the task list link and drops the parameter', async () => {
    localStorage.setItem(WORKBENCH_MODE_STORAGE_KEY, 'shell')
    resetWorkbenchModeForTest()
    window.history.replaceState({ inApp: true }, '', '/h/host?new=1')
    render(<WorkbenchPage hostID="host"/>)
    expect(await screen.findByRole('region', { name: '新建会话' })).toBeInTheDocument()
    expect(window.location.search).toBe('?mode=ui')
    expect(window.history.state).toEqual({ inApp: true })
    expect(localStorage.getItem(WORKBENCH_MODE_STORAGE_KEY)).toBe('shell')
  })

  it.each([['desktop', false], ['phone', true]] as const)('stays on the new-session page when another host is picked on it (%s)', async (_, onPhone) => {
    if (onPhone) phone()
    vi.mocked(api.hosts).mockResolvedValue({ hosts: [{ id: 'host', name: 'Ubuntu', transport: 'ssh', created_at: '', updated_at: '' }, { id: 'mac', name: 'Mac', transport: 'tailcat', created_at: '', updated_at: '' }] })
    // 电脑从侧栏打开新建页，手机从任务列表的「新建」进来。
    window.history.replaceState(null, '', onPhone ? '/h/host?new=1' : '/h/host')
    render(<RoutedWorkbench/>)
    if (!onPhone) fireEvent.click(within(await screen.findByRole('complementary')).getByRole('button', { name: '新建会话' }))
    const composer = await screen.findByRole('region', { name: '新建会话' })
    fireEvent.keyDown(await within(composer).findByRole('combobox', { name: '主机' }), { key: 'ArrowDown' })
    fireEvent.click(within(document.querySelector('[data-ui-overlay="select"]') as HTMLElement).getByText('Mac'))

    expect(window.location.pathname).toBe('/h/mac')
    const next = await screen.findByRole('region', { name: '新建会话' })
    await waitFor(() => expect(within(next).getByRole('combobox', { name: '主机' })).toHaveTextContent('Mac'))
    expect(screen.queryByRole('region', { name: '对话视图' })).not.toBeInTheDocument()
    expect(window.location.search).toBe('')
  })

  it('keeps the restored pane out of the task list new-session page directories', async () => {
    snapshot = { ...snapshot, panes: [snapshot.panes[0], pane('p2', 't1', { label: '构建', cwd: '/srv/desk' })] }
    // 另一台设备最后停在 p2，新建页上看不到它。
    cacheWorkbenchSession({ host_id: 'host', workspace_id: 'w1', tab_id: 't1', pane_id: 'p2', device_id: 'desk' })
    rememberDirectory('host', '/srv/recent')
    window.history.replaceState(null, '', '/h/host?new=1')
    render(<WorkbenchPage hostID="host"/>)
    const composer = await screen.findByRole('region', { name: '新建会话' })
    const cwd = within(composer).getByRole('combobox', { name: '目录' })
    expect(cwd).toHaveValue('/srv/recent')
    const pick = (text: string) => {
      fireEvent.keyDown(within(composer).getByRole('combobox', { name: '新会话的位置' }), { key: 'ArrowDown' })
      fireEvent.click(within(document.querySelector('[data-ui-overlay="select"]') as HTMLElement).getByText(text))
    }
    pick('alpha（新标签）')
    pick('新工作区')
    expect(cwd).toHaveValue('/srv/recent')
  })

  it('gives a phone one session with a back button and a menu sheet instead of the Shell top bar', async () => {
    phone()
    window.history.replaceState(null, '', '/h/host')
    render(<WorkbenchPage hostID="host"/>)
    await screen.findByRole('region', { name: '对话视图' })
    expect(screen.queryByRole('banner', { name: '工作台导航' })).not.toBeInTheDocument()
    for (const name of ['会话', '切换终端']) expect(screen.queryByRole('navigation', { name })).not.toBeInTheDocument()
    // 手机 Web UI 没有模式开关：终端在原处打开，走标题栏的「终端」或菜单的「打开终端」。
    expect(screen.queryByRole('radiogroup', { name: '工作台模式' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '会话操作' }))
    const menu = screen.getByRole('menu')
    expect(menu).toHaveClass('context-menu-sheet')
    expect(within(menu).getByRole('menuitem', { name: '工作台设置' })).toBeInTheDocument()

    fireEvent.click(within(menu).getByRole('menuitem', { name: '打开终端' }))
    expect(await screen.findByTestId('terminal-pane-p1')).toHaveAttribute('data-compact', 'true')
    expect(screen.queryByRole('banner', { name: '工作台导航' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '终端工具' })).toBeInTheDocument()
  })

  it('shows the connection indicator in the phone Shell top bar only while not connected', async () => {
    phone()
    localStorage.setItem(WORKBENCH_MODE_STORAGE_KEY, 'shell')
    resetWorkbenchModeForTest()
    window.history.replaceState(null, '', '/h/host')
    render(<WorkbenchPage hostID="host"/>)
    const topbar = await screen.findByRole('banner', { name: '工作台导航' })
    // 连上时顶栏留给工作区名。
    expect(within(topbar).queryByLabelText('已连接')).not.toBeInTheDocument()
    for (const [state, label] of [['connecting', '连接中'], ['degraded', '连接受限'], ['offline', '已断开']]) {
      setConnection(state)
      expect(within(topbar).getByLabelText(label)).toBeInTheDocument()
    }
    setConnection('ready')
    expect(within(topbar).queryByLabelText(/连接|断开/)).not.toBeInTheDocument()
  })

  it('opens the terminal of a session in place on a phone too, with the local input, keys and tools of the Shell phone layout', async () => {
    phone()
    // Shell 里这个 pane 停在对话视图，不影响 Web UI 的终端。
    writePaneViewMode('host', 'p1', 'chat')
    window.history.replaceState(null, '', '/h/host')
    render(<WorkbenchPage hostID="host"/>)
    await screen.findByRole('region', { name: '对话视图' })
    expect(screen.queryByRole('region', { name: '本地输入' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '终端' }))
    const terminal = screen.getByTestId('terminal-pane-p1')
    expect(terminal).toHaveAttribute('data-active', 'true')
    expect(terminal).toHaveAttribute('data-compact', 'true')
    expect(screen.queryByRole('region', { name: '对话视图' })).not.toBeInTheDocument()
    expect(screen.getByRole('region', { name: '本地输入' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '终端工具' }))
    expect(terminal).toHaveAttribute('data-controls-open', 'true')
    fireEvent.click(screen.getByRole('button', { name: '终端辅助键' }))
    expect(screen.getByRole('toolbar', { name: '终端辅助键' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '对话' }))
    expect(screen.getByRole('region', { name: '对话视图' })).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: '本地输入' })).not.toBeInTheDocument()
    for (const name of ['终端工具', '终端辅助键']) expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()
    expect(screen.queryByRole('toolbar', { name: '终端辅助键' })).not.toBeInTheDocument()
    expect(localStorage.getItem(WORKBENCH_MODE_STORAGE_KEY)).toBeNull()
    // 再打开时终端工具是收起的。
    fireEvent.click(screen.getByRole('button', { name: '终端' }))
    expect(screen.getByTestId('terminal-pane-p1')).toHaveAttribute('data-controls-open', 'false')
  })

  it('goes back from a phone session to the task list', async () => {
    phone()
    window.history.replaceState(null, '', '/h/host')
    render(<WorkbenchPage hostID="host"/>)
    await screen.findByRole('region', { name: '对话视图' })
    fireEvent.click(screen.getByRole('button', { name: '返回任务列表' }))
    expect(window.location.pathname).toBe('/agents')
  })

  it('goes back from a phone session to whichever in-app page opened it, and names that page', async () => {
    phone()
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {})
    for (const [from, label] of [['/', '返回主机'], ['/agents', '返回任务列表'], ['/h/other', '返回']] as const) {
      window.history.replaceState({ inApp: true, from }, '', '/h/host')
      const { unmount } = render(<WorkbenchPage hostID="host"/>)
      await screen.findByRole('region', { name: '对话视图' })
      fireEvent.click(screen.getByRole('button', { name: label }))
      unmount()
    }
    expect(back).toHaveBeenCalledTimes(3)
    expect(window.location.pathname).toBe('/h/host')
  })

  it('switches to Shell and back on the same pane without calling Herdr, and remembers the choice', async () => {
    render(<WorkbenchPage hostID="host"/>)
    await screen.findByRole('region', { name: '对话视图' })
    fireEvent.click(sessionRow(/^构建\s*alpha$/))
    expect(screen.getByRole('region', { name: '画面视图' })).toHaveTextContent('p2')
    call.mockClear()

    fireEvent.click(within(screen.getByRole('banner', { name: '主机导航' })).getByRole('radio', { name: /Web Shell 模式/ }))
    await waitFor(() => expect(screen.getByTestId('terminal-pane-p2')).toHaveAttribute('data-active', 'true'))
    expect(screen.queryByRole('region', { name: '画面视图' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '本地输入框' })).toBeInTheDocument()
    expect(localStorage.getItem(WORKBENCH_MODE_STORAGE_KEY)).toBe('shell')

    fireEvent.click(screen.getByRole('radio', { name: /Web UI 模式/ }))
    expect(await screen.findByRole('region', { name: '画面视图' })).toHaveTextContent('p2')
    expect(localStorage.getItem(WORKBENCH_MODE_STORAGE_KEY)).toBe('ui')
    expect(call).not.toHaveBeenCalled()
  })

  it('enters Shell from the sidebar footer on the same pane and remembers it for this device', async () => {
    render(<WorkbenchPage hostID="host"/>)
    await screen.findByRole('region', { name: '对话视图' })
    fireEvent.click(sessionRow(/^构建\s*alpha$/))
    call.mockClear()
    fireEvent.click(within(screen.getByRole('complementary')).getByRole('button', { name: 'Shell 工作台' }))
    await waitFor(() => expect(screen.getByTestId('terminal-pane-p2')).toHaveAttribute('data-active', 'true'))
    expect(localStorage.getItem(WORKBENCH_MODE_STORAGE_KEY)).toBe('shell')
    // Shell 的侧栏没有这个入口，回 Web UI 走主机栏的开关。
    expect(screen.queryByRole('button', { name: 'Shell 工作台' })).not.toBeInTheDocument()
    expect(call).not.toHaveBeenCalled()
  })

  it('cycles through the sidebar sessions with Ctrl+B Tab, collapsed groups included, without calling Herdr', async () => {
    twoWorkspaces()
    render(<WorkbenchPage hostID="host"/>)
    await screen.findByRole('region', { name: '对话视图' })
    const press = (key: string, init: KeyboardEventInit = {}) => fireEvent.keyDown(document.body, { key, ...init })
    const cycle = (init: KeyboardEventInit = {}) => { press('b', { ctrlKey: true }); press('Tab', init) }
    call.mockClear()
    // 侧栏顺序：alpha 组按最后活跃是 新会话、Claude 会话，beta 组是 另一个，最后是「终端」组的 构建。
    expect(sessionRow(/^空闲\s*Claude 会话/)).toHaveAttribute('aria-current', 'true')
    cycle()
    expect(sessionRow(/^空闲\s*另一个/)).toHaveAttribute('aria-current', 'true')
    cycle()
    expect(sessionRow(/^构建\s*alpha$/)).toHaveAttribute('aria-current', 'true')
    cycle()
    expect(sessionRow(/^空闲\s*新会话/)).toHaveAttribute('aria-current', 'true')
    cycle({ shiftKey: true })
    expect(sessionRow(/^构建\s*alpha$/)).toHaveAttribute('aria-current', 'true')
    fireEvent.click(within(sessionGroup('beta')).getByRole('button', { name: 'beta', expanded: true }))
    cycle({ shiftKey: true })
    expect(await screen.findByRole('region', { name: '对话视图' })).toHaveTextContent('p4')
    expect(call).not.toHaveBeenCalledWith(expect.stringMatching(/^(pane|tab|workspace)\.(focus|select)/), expect.anything())
  })

  it('opens the terminal of a Claude pane in place when the chat asks for the terminal', async () => {
    writePaneViewMode('host', 'p1', 'chat')
    render(<WorkbenchPage hostID="host"/>)
    fireEvent.click(await screen.findByRole('button', { name: '对话里的切到终端' }))
    expect(await screen.findByTestId('terminal-pane-p1')).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: '对话视图' })).not.toBeInTheDocument()
    expect(readPaneViewMode('host', 'p1')).toBe('chat')
  })

  it('keeps the Herdr prefix keys out of the console inputs', async () => {
    render(<WorkbenchPage hostID="host"/>)
    const chatInput = await screen.findByRole('textbox', { name: '对话输入内容' })
    fireEvent.keyDown(chatInput, { key: 'b', ctrlKey: true })
    fireEvent.keyDown(chatInput, { key: 'x' })
    expect(screen.queryByText('前缀模式 PREFIX')).not.toBeInTheDocument()
    fireEvent.click(sessionRow(/^构建\s*alpha$/))
    const command = screen.getByRole('textbox', { name: '发送到终端的命令' })
    fireEvent.keyDown(command, { key: 'b', ctrlKey: true })
    fireEvent.keyDown(command, { key: 'v' })
    expect(screen.queryByText('前缀模式 PREFIX')).not.toBeInTheDocument()
    expect(call).not.toHaveBeenCalledWith('pane.split', expect.anything())
  })

  it('opens the terminal of a screen-view pane in place from its command line', async () => {
    render(<WorkbenchPage hostID="host"/>)
    await screen.findByRole('region', { name: '对话视图' })
    fireEvent.click(sessionRow(/^构建\s*alpha$/))
    fireEvent.click(screen.getByRole('button', { name: '打开终端' }))
    expect(await screen.findByTestId('terminal-pane-p2')).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: '画面视图' })).not.toBeInTheDocument()
  })

  it('opens the terminal of the pane a link names with terminal=1 without waking it, and drops the parameters', async () => {
    vi.mocked(api.wake).mockReset().mockResolvedValue({ state: 'awake', pane_id: 'p1' })
    window.history.replaceState(null, '', '/h/host?pane=p1&terminal=1')
    firstHibernation = { panes: { p1: 'hibernated' }, modes: {}, closed: [] }
    render(<WorkbenchPage hostID="host"/>)
    expect(await screen.findByTestId('terminal-pane-p1')).toBeInTheDocument()
    expect(window.location.search).toBe('')
    expect(api.wake).not.toHaveBeenCalled()
  })

  it('opens the pane a link names without its terminal when terminal=1 is missing', async () => {
    window.history.replaceState(null, '', '/h/host?pane=p2')
    render(<WorkbenchPage hostID="host"/>)
    expect(await screen.findByRole('region', { name: '画面视图' })).toHaveTextContent('p2')
    expect(screen.queryByTestId('terminal-pane-p2')).not.toBeInTheDocument()
    expect(window.location.search).toBe('')
  })

  it('creates a workspace from the empty state and opens its terminal in place', async () => {
    snapshot = { ...snapshot, workspaces: [], tabs: [], panes: [], layouts: [], agents: [] }
    const created = pane('p9', 't9', { workspace_id: 'w9' })
    call.mockImplementation(async (method: string) => method === 'workspace.create' ? { workspace: { workspace_id: 'w9', label: 'beta', number: 1, active_tab_id: 't9', agent_status: 'unknown', focused: false, pane_count: 1, tab_count: 1 }, tab: { tab_id: 't9', workspace_id: 'w9', label: '1', number: 1, pane_count: 1, agent_status: 'unknown', focused: false }, root_pane: created } : {})
    render(<WorkbenchPage hostID="host"/>)
    fireEvent.click(await screen.findByRole('button', { name: '新建终端' }))
    await waitFor(() => expect(call).toHaveBeenCalledWith('workspace.create', { focus: false }))
    publish({ ...snapshot,
      workspaces: [{ workspace_id: 'w9', label: 'beta', number: 1, active_tab_id: 't9', agent_status: 'unknown', focused: false, pane_count: 1, tab_count: 1 }],
      tabs: [{ tab_id: 't9', workspace_id: 'w9', label: '1', number: 1, pane_count: 1, agent_status: 'unknown', focused: false }],
      panes: [created], layouts: [{ ...layout('t9', ['p9']), workspace_id: 'w9' }] })
    expect(await screen.findByTestId('terminal-pane-p9')).toBeInTheDocument()
  })

  it('ignores the prefix keys that act on the hidden split layout, but keeps the others', async () => {
    render(<WorkbenchPage hostID="host"/>)
    await screen.findByRole('region', { name: '对话视图' })
    for (const key of ['z', 'r']) {
      fireEvent.keyDown(document.body, { key: 'b', ctrlKey: true })
      fireEvent.keyDown(document.body, { key })
    }
    expect(screen.queryByText('调整分屏 RESIZE')).not.toBeInTheDocument()
    expect(call).not.toHaveBeenCalledWith('pane.zoom', expect.anything())
    fireEvent.keyDown(document.body, { key: 'b', ctrlKey: true })
    fireEvent.keyDown(document.body, { key: 'w' })
    expect(await screen.findByRole('dialog', { name: '切换工作区或终端' })).toBeInTheDocument()
  })

  it('leaves the dialog card of a blocked Claude pane to the chat view but keeps it for other panes', async () => {
    snapshot.panes = snapshot.panes.map((item) => ({ ...item, agent_status: 'blocked' }))
    vi.mocked(api.paneDialog).mockResolvedValue({ dialog: { fingerprint: 'f1', title: 'Proceed?', lines: [], options: [{ index: 1, label: 'Yes', selected: true }] } })
    render(<WorkbenchPage hostID="host"/>)
    await screen.findByRole('region', { name: '对话视图' })
    expect(document.querySelector('.workbench-dialog-card')).toBeNull()
    fireEvent.click(sessionRow(/^构建\s*alpha$/))
    await waitFor(() => expect(document.querySelector('.workbench-dialog-card')).not.toBeNull())
  })

  it('keeps the dialog card for a blocked Claude session shown as its screen', async () => {
    snapshot.panes = snapshot.panes.map((item) => ({ ...item, agent_status: 'blocked' }))
    vi.mocked(api.paneDialog).mockResolvedValue({ dialog: { fingerprint: 'f1', title: 'Proceed?', lines: [], options: [{ index: 1, label: 'Yes', selected: true }] } })
    writePaneViewMode('host', 'p1', 'screen')
    render(<WorkbenchPage hostID="host"/>)
    expect(await screen.findByRole('region', { name: '画面视图' })).toHaveTextContent('p1')
    await waitFor(() => expect(document.querySelector('.workbench-dialog-card')).not.toBeNull())
  })

  it('starts a Claude session, moves to its pane once it appears, and sends the first message once', async () => {
    vi.mocked(api.startSession).mockResolvedValue({ workspace_id: 'w2', tab_id: 't2', pane_id: 'p9', session_id: 's', launcher: 'xcc' })
    vi.mocked(api.paneDialog).mockResolvedValue({ dialog: null, input_ready: true })
    render(<WorkbenchPage hostID="host"/>)
    fireEvent.click(await within(await screen.findByRole('complementary')).findByRole('button', { name: '新建会话' }))
    const composer = screen.getByRole('region', { name: '新建会话' })
    await within(composer).findByRole('radio', { name: /xcc/ })
    fireEvent.change(within(composer).getByLabelText('首条消息'), { target: { value: '先读 README' } })
    fireEvent.click(within(composer).getByRole('button', { name: '新建会话' }))
    await waitFor(() => expect(screen.queryByRole('region', { name: '新建会话' })).not.toBeInTheDocument())
    expect(vi.mocked(api.startSession).mock.calls[0][1]).toMatchObject({ target: { kind: 'workspace' } })
    const requestID = vi.mocked(api.startSession).mock.calls[0][1].request_id

    // 接口结果先到，快照随后才带上新 pane（此时还是 Shell，Claude 未就绪）。
    const created = pane('p9', 't2', { workspace_id: 'w2', cwd: '/srv/app', agent_status: 'unknown' })
    publish({
      ...snapshot,
      workspaces: [...snapshot.workspaces, { workspace_id: 'w2', label: 'app', number: 2, active_tab_id: 't2', agent_status: 'idle', focused: false, pane_count: 1, tab_count: 1 }],
      tabs: [...snapshot.tabs, { tab_id: 't2', workspace_id: 'w2', label: '1', number: 1, pane_count: 1, agent_status: 'idle', focused: false }],
      panes: [...snapshot.panes, created],
      layouts: [...snapshot.layouts, { ...layout('t2', ['p9']), workspace_id: 'w2' }],
    })
    expect(await screen.findByRole('region', { name: '画面视图' })).toHaveTextContent('p9')
    expect(screen.getByText(/首条消息会在 Claude 就绪/)).toBeInTheDocument()
    expect(api.panePrompt).not.toHaveBeenCalled()

    publish({ ...snapshot, panes: snapshot.panes.map((item) => item.pane_id === 'p9' ? { ...item, agent: 'claude', agent_status: 'idle' } : item) })
    expect(await screen.findByRole('region', { name: '对话视图' })).toHaveTextContent('p9')
    await waitFor(() => expect(api.panePrompt).toHaveBeenCalledTimes(1))
    expect(api.panePrompt).toHaveBeenCalledWith('host', 'p9', { text: '先读 README', submit: true, client_msg_id: `first-${requestID}` })
    publish({ ...snapshot, panes: snapshot.panes.map((item) => item.pane_id === 'p9' ? { ...item, revision: 2 } : item) })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(api.panePrompt).toHaveBeenCalledTimes(1)
  })

  it('says so when a new session started but its name did not stick', async () => {
    vi.mocked(api.startSession).mockResolvedValue({ workspace_id: 'w2', tab_id: 't2', pane_id: 'p9', session_id: 's', launcher: 'xcc', warning: '没能确认会话名称已设上，可以稍后在会话菜单里重命名。' })
    render(<WorkbenchPage hostID="host"/>)
    fireEvent.click(await within(await screen.findByRole('complementary')).findByRole('button', { name: '新建会话' }))
    const composer = screen.getByRole('region', { name: '新建会话' })
    await within(composer).findByRole('radio', { name: /xcc/ })
    fireEvent.change(within(composer).getByLabelText('会话名称可选'), { target: { value: 'review' } })
    fireEvent.click(within(composer).getByRole('button', { name: '新建会话' }))
    const toast = await screen.findByText('已新建会话，Claude 正在启动。没能确认会话名称已设上，可以稍后在会话菜单里重命名。')
    expect(toast.closest('.action-toast')).toHaveClass('action-toast-warn')
  })
})

// 标签栏的「＋」只在 Shell 模式出现。
describe('new menu', () => {
  beforeEach(() => {
    localStorage.setItem(WORKBENCH_MODE_STORAGE_KEY, 'shell')
    resetWorkbenchModeForTest()
  })
  const openMenu = async () => {
    render(<WorkbenchPage hostID="host"/>)
    fireEvent.click(await screen.findByRole('button', { name: '新建' }))
    const menu = screen.getByRole('menu', { name: '新建菜单' })
    await within(menu).findByRole('menuitem', { name: /Claude Code/ })
    return menu
  }

  it('lists installed agents with number keys and the first two missing ones greyed out', async () => {
    const menu = await openMenu()
    const names = within(menu).getAllByRole('menuitem').map((item) => item.textContent)
    expect(names).toEqual(['终端Ctrl+B C', 'Claude Code（claude）1', 'Codex2', 'OpenCode3', 'Pi未安装', 'Cursor未安装', '新建工作区', '新建 Worktree…', '打开 Worktree…'])
    expect(within(menu).getByText('启动 Agent')).toBeInTheDocument()
    expect(within(menu).getByRole('menuitem', { name: /Pi/ })).toBeDisabled()
    // alpha 不是 Git 仓库。
    expect(within(menu).getByRole('menuitem', { name: '新建 Worktree…' })).toBeDisabled()
    expect(api.hostAgents).toHaveBeenCalledTimes(1)
  })

  it('starts an agent in a new tab of the current workspace, in the current pane directory', async () => {
    vi.mocked(api.startSession).mockResolvedValue({ workspace_id: 'w1', tab_id: 't1', pane_id: 'p2', session_id: '', launcher: 'opencode', agent: 'opencode' })
    const menu = await openMenu()
    fireEvent.keyDown(menu, { key: '3' })
    await waitFor(() => expect(api.startSession).toHaveBeenCalledTimes(1))
    expect(vi.mocked(api.startSession).mock.calls[0][1]).toMatchObject({ cwd: '/srv/app', launcher: 'opencode', agent: 'opencode', target: { kind: 'tab', workspace_id: 'w1' } })
    expect(await screen.findByText(/OpenCode 正在启动/)).toBeInTheDocument()
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('starts Claude without an agent field and reuses the probe for the host', async () => {
    vi.mocked(api.startSession).mockResolvedValue({ workspace_id: 'w1', tab_id: 't1', pane_id: 'p2', session_id: 's', launcher: 'claude' })
    const menu = await openMenu()
    fireEvent.click(within(menu).getByRole('menuitem', { name: /Claude Code/ }))
    await waitFor(() => expect(api.startSession).toHaveBeenCalledTimes(1))
    expect(vi.mocked(api.startSession).mock.calls[0][1].agent).toBeUndefined()
    fireEvent.click(screen.getByRole('button', { name: '新建' }))
    expect(within(screen.getByRole('menu', { name: '新建菜单' })).getByRole('menuitem', { name: /Codex/ })).toBeEnabled()
    expect(api.hostAgents).toHaveBeenCalledTimes(1)
  })

  it('offers Claude Code and Codex when the host cannot check what is installed', async () => {
    vi.mocked(api.hostAgents).mockResolvedValue({ supported: false, reason: 'unsupported_agent', agents: [
      { kind: 'claude', name: 'Claude Code', command: 'claude', installed: false },
      { kind: 'codex', name: 'Codex', command: 'codex', installed: false },
      { kind: 'pi', name: 'Pi', command: 'pi', installed: false },
    ] })
    const menu = await openMenu()
    expect(within(menu).getByRole('menuitem', { name: /Codex/ })).toBeEnabled()
    expect(within(menu).queryByRole('menuitem', { name: /Pi/ })).not.toBeInTheDocument()
    expect(within(menu).getByRole('menuitem', { name: '未检测安装状态' })).toBeDisabled()
    expect(within(menu).getByRole('menuitem', { name: '未检测安装状态' })).toHaveAttribute('data-tooltip', '这台主机的受控端版本较旧，查不了已安装的 Agent；在远程主机执行 herdrx update 升级受控端后刷新页面即可检测。')
  })

  it('names the launcher of the Claude Code quick start and marks a bypass launcher', async () => {
    localStorage.setItem(launcherStorageKey('host'), 'xcc')
    vi.mocked(api.startSession).mockResolvedValue({ workspace_id: 'w1', tab_id: 't1', pane_id: 'p2', session_id: 's', launcher: 'xcc' })
    const menu = await openMenu()
    const claude = await within(menu).findByRole('menuitem', { name: /Claude Code（xcc · 免授权）/ })
    expect(claude).toHaveAttribute('data-tooltip', expect.stringContaining('免授权'))
    fireEvent.click(claude)
    await waitFor(() => expect(api.startSession).toHaveBeenCalledTimes(1))
    expect(vi.mocked(api.startSession).mock.calls[0][1]).toMatchObject({ launcher: 'xcc' })
  })

  it('leaves out the bypass mark for a launcher that asks before acting', async () => {
    localStorage.setItem(launcherStorageKey('host'), 'ccplain')
    vi.mocked(api.launchers).mockResolvedValue({ supported: true, launchers: [{ name: 'xcc', bypass: true, fullscreen: true, teammate: true }, { name: 'ccplain', bypass: false, fullscreen: false, teammate: false }] })
    const menu = await openMenu()
    await waitFor(() => expect(api.launchers).toHaveBeenCalledTimes(1))
    expect(within(menu).getByRole('menuitem', { name: /Claude Code（ccplain）/ })).toBeInTheDocument()
    expect(within(menu).queryByText(/免授权/)).not.toBeInTheDocument()
  })

  it('checks the installed agents again on the next open after a timeout or a failed read, but not after a result', async () => {
    vi.mocked(api.hostAgents).mockReset()
      .mockResolvedValueOnce({ supported: false, reason: 'timeout', agents: [] })
      .mockRejectedValueOnce(new Error('网络中断'))
      .mockResolvedValue({ supported: true, agents: [{ kind: 'claude', name: 'Claude Code', command: 'claude', installed: true }] })
    render(<WorkbenchPage hostID="host"/>)
    const open = async () => {
      fireEvent.click(await screen.findByRole('button', { name: '新建' }))
      return screen.getByRole('menu', { name: '新建菜单' })
    }
    expect(await within(await open()).findByRole('menuitem', { name: '未检测安装状态' })).toHaveAttribute('data-tooltip', '检测超时（登录 shell 加载较慢）。')
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    expect(await within(await open()).findByRole('menuitem', { name: '未检测安装状态' })).toHaveAttribute('data-tooltip', '检测失败。')
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    expect(await within(await open()).findByRole('menuitem', { name: /Claude Code/ })).toBeEnabled()
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    await open()
    expect(api.hostAgents).toHaveBeenCalledTimes(3)
  })

  it('still opens a plain terminal tab', async () => {
    const menu = await openMenu()
    fireEvent.click(within(menu).getByRole('menuitem', { name: /终端/ }))
    await waitFor(() => expect(call).toHaveBeenCalledWith('tab.create', { workspace_id: 'w1', focus: false }))
  })
})
