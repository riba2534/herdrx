import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../lib/api'
import { callHost } from '../lib/hostCall'
import { navigate } from '../lib/navigation'
import { readWorkbenchMode, resetWorkbenchModeForTest, WORKBENCH_MODE_STORAGE_KEY } from '../lib/workbenchMode'
import { cacheWorkbenchSession, rememberHostLocation, resetWorkbenchSessionCache } from '../lib/workbenchSession'
import type { AgentOverview, AgentOverviewClosed, AgentOverviewItem, HibernateResult } from '../types'
import { TaskListPage } from './TaskListPage'

vi.mock('../lib/api', () => ({ api: { agents: vi.fn(), wake: vi.fn(), dismissHibernation: vi.fn(), hibernate: vi.fn() } }))
vi.mock('../lib/navigation', async (importOriginal) => ({ ...await importOriginal<typeof import('../lib/navigation')>(), navigate: vi.fn() }))
vi.mock('../lib/hostCall', () => ({ callHost: vi.fn() }))

const item = (overrides: Partial<AgentOverviewItem>): AgentOverviewItem => ({
  host_id: 'h1', host_name: '开发机', pane_id: 'w1:p1', workspace_id: 'w1', tab_id: 'w1:t1', workspace_label: '后端', workspace_index: 1, tab_label: '1',
  agent: 'claude', agent_status: 'idle', attention: 'seen', state_change_seq: 1, cwd: '/srv/herdrx', ...overrides,
})

const closedSession: AgentOverviewClosed = { host_id: 'h1', host_name: '开发机', pane_id: 'w1:p7', workspace_id: 'w1', session_id: 'session-7', title: '旧会话', cwd: '/srv/herdrx', closed_at: '2026-11-20T08:00:00Z' }

// 服务端按是否需要你排序；分组不能沿用这个顺序。
const overview: AgentOverview = {
  agents: [
    item({ host_id: 'h2', host_name: '构建机', pane_id: 'w9:p1', workspace_id: 'w9', tab_id: 'w9:t1', workspace_label: '发布', workspace_index: 0, agent_status: 'done', attention: 'unseen_done', title: '跑发布' }),
    item({ pane_id: 'w1:p1', agent_status: 'blocked', attention: 'needs_you', label: '修登录', state_change_seq: 5 }),
    item({ pane_id: 'w2:p1', workspace_id: 'w2', tab_id: 'w2:t1', workspace_label: 'herdrx', workspace_index: 0, agent_status: 'working', attention: 'working', name: 'reviewer' }),
    item({ pane_id: 'w1:p3', title: '整理文档', state_change_seq: 9, session_id: '33333333-3333-4333-8333-333333333333' }),
  ],
  terminals: [{ host_id: 'h1', host_name: '开发机', pane_id: 'w1:p9', workspace_id: 'w1', tab_id: 'w1:t2', workspace_label: '后端', title: 'zsh' }],
  hosts: [{ host_id: 'h1', host_name: '开发机', status: 'ok' }, { host_id: 'h2', host_name: '构建机', status: 'ok' }],
  attention_count: 2,
  closed: [],
}

const group = (name: RegExp) => screen.getByRole('region', { name })
const row = (title: string) => screen.getByText(title).closest('button') as HTMLElement
const badges = (title: string) => [...row(title).querySelectorAll('.agent-badge')].map((badge) => badge.textContent)

beforeEach(() => {
  localStorage.clear()
  resetWorkbenchModeForTest()
  window.history.replaceState(null, '', '/agents')
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  vi.mocked(api.agents).mockResolvedValue(overview)
  vi.mocked(callHost).mockResolvedValue({})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.mocked(api.agents).mockReset()
  vi.mocked(callHost).mockReset()
  vi.mocked(navigate).mockReset()
  vi.mocked(api.wake).mockReset()
  vi.mocked(api.dismissHibernation).mockReset()
  vi.mocked(api.hibernate).mockReset()
})

async function renderPage() {
  const view = render(<TaskListPage/>)
  await act(async () => {})
  return view
}

const groupTitles = () => screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent)

describe('TaskListPage', () => {
  it('groups sessions by workspace in Herdr order, most recently active first', async () => {
    await renderPage()
    expect(groupTitles()).toEqual(['herdrx开发机1', '后端开发机2', '发布构建机1'])
    expect(within(group(/^后端/)).getAllByRole('listitem').map((entry) => entry.querySelector('strong')?.textContent)).toEqual(['整理文档', '修登录'])
    // 组头已写主机和工作区，行里只补和工作区不同名的目录。
    expect(row('修登录').querySelector('small')?.textContent).toBe('herdrx')
    expect(row('reviewer').querySelector('small')).toBeNull()
    expect(screen.queryByText('zsh')).not.toBeInTheDocument()
  })

  it('labels each row once from the shared status table, leaving seen rows plain', async () => {
    await renderPage()
    expect(badges('修登录')).toEqual(['等待确认'])
    expect(badges('跑发布')).toEqual(['已完成'])
    expect(badges('reviewer')).toEqual(['工作中'])
    expect(badges('整理文档')).toEqual([])
  })

  it('marks a hibernated session in its row instead of its Agent status', async () => {
    vi.mocked(api.agents).mockResolvedValue({ ...overview, agents: overview.agents.map((agent) => agent.pane_id === 'w1:p3' || agent.pane_id === 'w9:p1' ? { ...agent, hibernation: 'hibernated' } : agent) })
    await renderPage()
    expect(badges('整理文档')).toEqual(['已休眠'])
    // 完成未看的仍由行首色条和圆点表示。
    expect(badges('跑发布')).toEqual(['已休眠'])
    expect(badges('修登录')).toEqual(['等待确认'])
  })

  it('lists a session whose terminal closed while hibernated and resumes it in a new tab', async () => {
    vi.mocked(api.agents).mockResolvedValue({ ...overview, closed: [closedSession] })
    vi.mocked(api.wake).mockResolvedValue({ state: 'awake', workspace_id: 'w1', tab_id: 'w1:t8', pane_id: 'w1:p8' })
    localStorage.setItem(WORKBENCH_MODE_STORAGE_KEY, 'shell')
    resetWorkbenchModeForTest()
    await renderPage()
    const closed = within(group(/^终端已关闭的会话/))
    expect(closed.getByText('旧会话')).toBeInTheDocument()
    expect(closed.getByText(/休眠时终端跟着关掉了/)).toHaveTextContent('开发机 · 休眠时终端跟着关掉了，会话记录还在，可以在新标签页恢复。')
    fireEvent.click(closed.getByRole('button', { name: '在新标签页恢复' }))
    expect(api.wake).toHaveBeenCalledWith('h1', 'w1:p7', { new_tab: true, retry: undefined })
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/h/h1?pane=w1%3Ap8'))
    expect(localStorage.getItem(WORKBENCH_MODE_STORAGE_KEY)).toBe('shell')
  })

  it('drops a dismissed session whose terminal closed on the next read', async () => {
    vi.mocked(api.agents).mockResolvedValueOnce({ ...overview, closed: [closedSession] }).mockResolvedValue(overview)
    vi.mocked(api.dismissHibernation).mockResolvedValue({ pane_id: 'w1:p7' })
    await renderPage()
    fireEvent.click(within(group(/^终端已关闭的会话/)).getByRole('button', { name: '忽略' }))
    expect(api.dismissHibernation).toHaveBeenCalledWith('h1', 'w1:p7')
    await waitFor(() => expect(screen.queryByText('旧会话')).not.toBeInTheDocument())
    expect(api.wake).not.toHaveBeenCalled()
  })

  it('splits the pending view into needs-you and working sections in server order', async () => {
    await renderPage()
    fireEvent.click(within(screen.getByRole('navigation', { name: '任务导航' })).getByRole('button', { name: /待处理/ }))
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('待处理')
    expect(groupTitles()).toEqual(['需要你处理2', '工作中1'])
    expect(within(group(/^需要你处理/)).getAllByRole('listitem').map((entry) => entry.querySelector('strong')?.textContent)).toEqual(['跑发布', '修登录'])
    expect(within(group(/^工作中/)).getAllByRole('listitem').map((entry) => entry.querySelector('strong')?.textContent)).toEqual(['reviewer'])
    expect(screen.queryByRole('button', { name: /^需要你处理/ })).not.toBeInTheDocument()
    // 不分组时行里写全主机、工作区和目录。
    expect(screen.getByText('构建机 · 发布 · herdrx')).toBeInTheDocument()
    expect(row('reviewer').querySelector('small')?.textContent).toBe('开发机 · herdrx')
    expect(within(row('reviewer')).getByText('工作中')).toBeInTheDocument()
    expect(window.location.search).toBe('?view=pending')
  })

  it('collapses a workspace group and remembers it on this device', async () => {
    const first = await renderPage()
    const toggle = screen.getByRole('button', { name: /^后端/ })
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('修登录')).not.toBeInTheDocument()
    expect(screen.getByText('reviewer')).toBeInTheDocument()
    expect(groupTitles()).toContain('后端开发机2')

    first.unmount()
    await renderPage()
    expect(screen.getByRole('button', { name: /^后端/ })).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('整理文档')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^后端/ }))
    expect(screen.getByText('整理文档')).toBeInTheDocument()
  })

  it('filters by host and lists plain terminals on their own', async () => {
    await renderPage()
    const chips = screen.getByRole('navigation', { name: '筛选' })
    fireEvent.click(within(chips).getByRole('button', { name: '构建机' }))
    expect(screen.getByText('跑发布')).toBeInTheDocument()
    expect(screen.queryByText('修登录')).not.toBeInTheDocument()
    // 只看一台主机时组头不再写主机名。
    expect(groupTitles()).toEqual(['发布1'])
    expect(window.location.search).toBe('?host=h2')

    fireEvent.click(within(chips).getByRole('button', { name: '全部' }))
    fireEvent.click(within(chips).getByRole('button', { name: '终端' }))
    expect(screen.getByText('zsh')).toBeInTheDocument()
    expect(screen.queryByText('跑发布')).not.toBeInTheDocument()
  })

  it('keeps the host filter when switching to plain terminals', async () => {
    await renderPage()
    const chips = screen.getByRole('navigation', { name: '筛选' })
    fireEvent.click(within(chips).getByRole('button', { name: '构建机' }))
    fireEvent.click(within(chips).getByRole('button', { name: '终端' }))
    expect(window.location.search).toBe('?host=h2&kind=terminals')
    expect(within(chips).getByRole('button', { name: '构建机' })).toHaveAttribute('aria-pressed', 'true')
    expect(within(chips).getByRole('button', { name: '终端' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByText('zsh')).not.toBeInTheDocument()
    expect(screen.getByText('没有普通终端')).toBeInTheDocument()
  })

  it('names a plain terminal after its folder and says which host it is on', async () => {
    vi.mocked(api.agents).mockResolvedValue({ ...overview, terminals: [...overview.terminals, { host_id: 'h2', host_name: '构建机', pane_id: 'w1:p1', workspace_id: 'w1', tab_id: 'w1:t1', workspace_label: '发布', cwd: '/srv/app' }] })
    window.history.replaceState(null, '', '/agents?kind=terminals')
    await renderPage()
    expect(row('app').querySelector('small')?.textContent).toBe('构建机 · 发布')
  })

  it('opens a session, or its terminal, in the mode this device remembers, like a push notification', async () => {
    // 偏好 Shell 的用户点进去仍是 Shell：链接里不带 mode，也不改设备上记的模式。
    localStorage.setItem(WORKBENCH_MODE_STORAGE_KEY, 'shell')
    resetWorkbenchModeForTest()
    await renderPage()
    fireEvent.click(row('修登录'))
    expect(navigate).toHaveBeenCalledWith('/h/h1?pane=w1%3Ap1')
    expect(localStorage.getItem(WORKBENCH_MODE_STORAGE_KEY)).toBe('shell')
    fireEvent.click(screen.getByRole('button', { name: '整理文档 的操作' }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '打开终端' }))
    expect(navigate).toHaveBeenLastCalledWith('/h/h1?pane=w1%3Ap3&terminal=1')
    fireEvent.click(row('整理文档'))
    expect(navigate).toHaveBeenLastCalledWith('/h/h1?pane=w1%3Ap3')
    expect(readWorkbenchMode()).toBe('shell')
  })

  it('renames and closes a session from its menu, closing only after confirmation', async () => {
    await renderPage()
    fireEvent.click(screen.getByRole('button', { name: '修登录 的操作' }))
    const menu = screen.getByRole('menu', { name: '会话操作' })
    expect(menu).toHaveClass('context-menu-sheet')
    expect(within(menu).getAllByRole('menuitem').map((entry) => entry.textContent)).toEqual(['打开', '重命名', '清除名称', '休眠此会话', '打开终端', '关闭会话', '取消'])
    fireEvent.click(within(menu).getByRole('menuitem', { name: '重命名' }))
    const prompt = screen.getByRole('dialog', { name: '重命名' })
    fireEvent.change(within(prompt).getByLabelText('名称'), { target: { value: '修登录页' } })
    fireEvent.click(within(prompt).getByRole('button', { name: '保存' }))
    await waitFor(() => expect(callHost).toHaveBeenCalledWith('h1', 'pane.rename', { pane_id: 'w1:p1', label: '修登录页' }))
    await waitFor(() => expect(prompt).not.toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: '修登录 的操作' }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '关闭会话' }))
    const confirm = await screen.findByRole('alertdialog', { name: '关闭会话' })
    expect(callHost).not.toHaveBeenCalledWith('h1', 'pane.close', expect.anything())
    fireEvent.click(within(confirm).getByRole('button', { name: '关闭会话' }))
    await waitFor(() => expect(callHost).toHaveBeenCalledWith('h1', 'pane.close', { pane_id: 'w1:p1' }))
  })

  it('leaves the rename box empty for a session without a name, with the automatic title as the hint', async () => {
    await renderPage()
    fireEvent.click(screen.getByRole('button', { name: '整理文档 的操作' }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '重命名' }))
    const input = within(screen.getByRole('dialog', { name: '重命名' })).getByLabelText('名称')
    expect(input).toHaveValue('')
    expect(input).toHaveAttribute('placeholder', '整理文档')
  })

  it('hibernates a Claude session from its menu only after confirming, and shows why it could not', async () => {
    vi.mocked(api.hibernate).mockResolvedValueOnce({ state: 'hibernated', pane_id: 'w1:p3', session_id: 's3' })
    await renderPage()
    fireEvent.click(screen.getByRole('button', { name: '整理文档 的操作' }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '休眠此会话' }))
    const confirm = await screen.findByRole('alertdialog', { name: '休眠此会话' })
    expect(confirm).toHaveTextContent('Claude 会退出以释放远程主机资源，会话记录保留；之后点「恢复」或在这个会话里发消息，会在原终端恢复。如果这个终端是用「claude; exit」一类命令启动的，Claude 退出后终端会跟着关闭。')
    expect(api.hibernate).not.toHaveBeenCalled()
    const loads = vi.mocked(api.agents).mock.calls.length
    fireEvent.click(within(confirm).getByRole('button', { name: '休眠' }))
    // 带上列表里这个会话的编号，服务端据此核对确认的还是不是它。
    await waitFor(() => expect(api.hibernate).toHaveBeenCalledWith('h1', 'w1:p3', '33333333-3333-4333-8333-333333333333'))
    await waitFor(() => expect(vi.mocked(api.agents).mock.calls.length).toBeGreaterThan(loads))

    // 取消就什么都不做。
    fireEvent.click(screen.getByRole('button', { name: '整理文档 的操作' }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '休眠此会话' }))
    fireEvent.click(within(await screen.findByRole('alertdialog', { name: '休眠此会话' })).getByRole('button', { name: '取消' }))
    expect(api.hibernate).toHaveBeenCalledTimes(1)

    vi.mocked(api.hibernate).mockRejectedValueOnce(new Error('Claude 正在工作，等这一轮结束后再休眠'))
    fireEvent.click(screen.getByRole('button', { name: '修登录 的操作' }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '休眠此会话' }))
    fireEvent.click(within(await screen.findByRole('alertdialog', { name: '休眠此会话' })).getByRole('button', { name: '休眠' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Claude 正在工作，等这一轮结束后再休眠')
  })

  it('offers no hibernation for a session already hibernating or a plain terminal, and has no keep-awake item', async () => {
    vi.mocked(api.agents).mockResolvedValue({ ...overview, agents: overview.agents.map((agent) => agent.pane_id === 'w1:p3' ? { ...agent, hibernation: 'hibernated' } : agent) })
    await renderPage()
    fireEvent.click(screen.getByRole('button', { name: '整理文档 的操作' }))
    const items = within(screen.getByRole('menu')).getAllByRole('menuitem').map((entry) => entry.textContent)
    expect(items).not.toContain('休眠此会话')
    expect(items.join()).not.toMatch(/保持唤醒/)
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '取消' }))
    fireEvent.click(screen.getByRole('button', { name: '终端' }))
    fireEvent.click(await screen.findByRole('button', { name: 'zsh 的操作' }))
    expect(within(screen.getByRole('menu')).queryByRole('menuitem', { name: '休眠此会话' })).not.toBeInTheDocument()
  })

  it('hibernates the chosen idle sessions one after another and reports each one', async () => {
    let finishFirst: (value: HibernateResult) => void = () => {}
    vi.mocked(api.hibernate)
      .mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve }))
      .mockRejectedValueOnce(new Error('会话在等你确认，处理完再休眠'))
    await renderPage()
    fireEvent.click(screen.getByRole('button', { name: '休眠空闲会话' }))
    const dialog = screen.getByRole('dialog', { name: '休眠空闲会话' })
    expect(dialog).toHaveAccessibleDescription(/如果终端是用「claude; exit」一类命令启动的，Claude 退出后终端会跟着关闭。/)
    // 只列空闲或已完成、还没休眠的 Claude 会话，默认全选；等你确认和工作中的不列。
    const list = within(dialog).getByRole('list', { name: '空闲会话' })
    expect(within(list).getAllByRole('listitem').map((entry) => entry.querySelector('strong')?.textContent)).toEqual(['跑发布', '整理文档'])
    expect(within(list).getAllByRole('checkbox').map((box) => (box as HTMLInputElement).checked)).toEqual([true, true])
    fireEvent.click(within(dialog).getByRole('button', { name: '休眠所选（2）' }))
    await waitFor(() => expect(api.hibernate).toHaveBeenCalledTimes(1))
    // 跑发布没有上报会话编号：不带，服务端照快照取。
    expect(api.hibernate).toHaveBeenLastCalledWith('h2', 'w9:p1', undefined)
    expect(within(dialog).getByText('正在休眠…')).toBeInTheDocument()
    expect(within(dialog).getByText('等待中')).toBeInTheDocument()
    // 一个一个来：前一个有结果才发下一个。
    await act(async () => { finishFirst({ state: 'hibernated', pane_id: 'w9:p1', session_id: 's' }) })
    await waitFor(() => expect(api.hibernate).toHaveBeenCalledTimes(2))
    expect(api.hibernate).toHaveBeenLastCalledWith('h1', 'w1:p3', '33333333-3333-4333-8333-333333333333')
    expect(await within(dialog).findByText('跳过：会话在等你确认，处理完再休眠')).toBeInTheDocument()
    expect(within(dialog).getByText('已休眠')).toBeInTheDocument()
    expect(within(list).getAllByRole('checkbox').every((box) => (box as HTMLInputElement).disabled)).toBe(true)
    fireEvent.click(within(dialog).getByRole('button', { name: '完成' }))
    expect(screen.queryByRole('dialog', { name: '休眠空闲会话' })).not.toBeInTheDocument()
  })

  it('hibernates only the idle sessions left checked', async () => {
    vi.mocked(api.hibernate).mockResolvedValue({ state: 'hibernated', pane_id: 'w1:p3', session_id: 's' })
    await renderPage()
    fireEvent.click(screen.getByRole('button', { name: '休眠空闲会话' }))
    const dialog = screen.getByRole('dialog', { name: '休眠空闲会话' })
    fireEvent.click(within(dialog).getAllByRole('checkbox')[0])
    fireEvent.click(within(dialog).getByRole('button', { name: '休眠所选（1）' }))
    expect(await within(dialog).findByText('已休眠')).toBeInTheDocument()
    expect(within(dialog).getByText('未选择')).toBeInTheDocument()
    expect(api.hibernate).toHaveBeenCalledTimes(1)
    expect(api.hibernate).toHaveBeenCalledWith('h1', 'w1:p3', '33333333-3333-4333-8333-333333333333')
  })

  it('says so when no idle session can be hibernated', async () => {
    vi.mocked(api.agents).mockResolvedValue({ ...overview, agents: overview.agents.filter((agent) => agent.agent_status !== 'idle' && agent.agent_status !== 'done') })
    await renderPage()
    fireEvent.click(screen.getByRole('button', { name: '休眠空闲会话' }))
    expect(screen.getByRole('dialog', { name: '休眠空闲会话' })).toHaveTextContent('没有可以休眠的会话')
    expect(api.hibernate).not.toHaveBeenCalled()
  })

  it('explains a failed action without leaving the list', async () => {
    vi.mocked(callHost).mockRejectedValue(new Error('主机暂时不可用，请打开这台主机查看连接状态'))
    await renderPage()
    fireEvent.click(screen.getByRole('button', { name: '修登录 的操作' }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '清除名称' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('主机暂时不可用')
    expect(screen.getByText('修登录')).toBeInTheDocument()
  })

  it('swaps itself for the host list instead of stacking it', async () => {
    await renderPage()
    fireEvent.click(screen.getByRole('button', { name: '管理主机' }))
    expect(navigate).toHaveBeenLastCalledWith('/', { replace: true })
    cleanup()

    vi.mocked(api.agents).mockResolvedValue({ agents: [], terminals: [], closed: [], hosts: [], attention_count: 0 })
    await renderPage()
    fireEvent.click(screen.getByRole('button', { name: '去添加主机' }))
    expect(navigate).toHaveBeenLastCalledWith('/', { replace: true })
    vi.mocked(navigate).mockClear()
    fireEvent.click(within(screen.getByRole('navigation', { name: '任务导航' })).getByRole('button', { name: '新建' }))
    expect(navigate).toHaveBeenCalledWith('/', { replace: true })
  })

  it('goes back to the host list that opened it, but not to a workbench', async () => {
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {})
    window.history.replaceState({ inApp: true, from: '/' }, '', '/agents?host=h2')
    await renderPage()
    fireEvent.click(screen.getByRole('button', { name: '管理主机' }))
    expect(back).toHaveBeenCalledTimes(1)
    expect(navigate).not.toHaveBeenCalled()

    window.history.replaceState({ inApp: true, from: '/h/h1' }, '', '/agents')
    fireEvent.click(screen.getByRole('button', { name: '管理主机' }))
    expect(navigate).toHaveBeenLastCalledWith('/', { replace: true })
    expect(back).toHaveBeenCalledTimes(1)
  })

  it('starts a new session on the host this device used last, not the one another device used', async () => {
    cacheWorkbenchSession({ host_id: 'h1', workspace_id: 'w1' })
    rememberHostLocation({ host_id: 'h2', workspace_id: 'w9' })
    await renderPage()
    fireEvent.click(within(screen.getByRole('navigation', { name: '任务导航' })).getByRole('button', { name: '新建' }))
    expect(navigate).toHaveBeenLastCalledWith('/h/h2?new=1')
    resetWorkbenchSessionCache()
  })

  it('refreshes every 5s only while visible and mirrors the count on the app badge', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] })
    let visibility: DocumentVisibilityState = 'visible'
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
    const badge = { setAppBadge: vi.fn(async () => {}), clearAppBadge: vi.fn(async () => {}) }
    Object.assign(navigator, badge)
    await renderPage()
    expect(api.agents).toHaveBeenCalledTimes(1)
    expect(badge.setAppBadge).toHaveBeenCalledWith(2)

    visibility = 'hidden'
    await act(async () => { vi.advanceTimersByTime(15_000) })
    expect(api.agents).toHaveBeenCalledTimes(1)

    vi.mocked(api.agents).mockResolvedValue({ ...overview, agents: overview.agents.map((agent) => ({ ...agent, attention: 'seen' })), attention_count: 0 })
    visibility = 'visible'
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(api.agents).toHaveBeenCalledTimes(2)
    expect(badge.clearAppBadge).toHaveBeenCalled()
    await act(async () => { vi.advanceTimersByTime(5000) })
    expect(api.agents).toHaveBeenCalledTimes(3)
  })

  it('keeps the last state visible when a refresh fails', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] })
    await renderPage()
    vi.mocked(api.agents).mockRejectedValue(new Error('网络中断'))
    await act(async () => { vi.advanceTimersByTime(5000) })
    expect(screen.getByRole('alert')).toHaveTextContent('刷新失败：网络中断')
    expect(screen.getByText('修登录')).toBeInTheDocument()
  })

  it('lets a host that could not be read be opened', async () => {
    vi.mocked(api.agents).mockResolvedValue({ ...overview, hosts: [...overview.hosts, { host_id: 'h3', host_name: '测试机', status: 'error', error: '无法连接主机，请打开主机查看连接状态' }] })
    await renderPage()
    const failed = group(/^无法读取的主机/)
    expect(within(failed).getByText('无法连接主机，请打开主机查看连接状态')).toBeInTheDocument()
    fireEvent.click(within(failed).getByRole('button', { name: '打开主机' }))
    expect(navigate).toHaveBeenCalledWith('/h/h3')
  })

  it('starts a new session on the filtered host, else the first reachable one', async () => {
    await renderPage()
    const tabbar = screen.getByRole('navigation', { name: '任务导航' })
    fireEvent.click(within(tabbar).getByRole('button', { name: '新建' }))
    expect(navigate).toHaveBeenLastCalledWith('/h/h1?new=1')
    fireEvent.click(within(screen.getByRole('navigation', { name: '筛选' })).getByRole('button', { name: '构建机' }))
    fireEvent.click(within(tabbar).getByRole('button', { name: '新建' }))
    expect(navigate).toHaveBeenLastCalledWith('/h/h2?new=1')
  })

  it('opens on the host picked in the host list, with its chip in view and one tap from all hosts', async () => {
    const scroll = vi.spyOn(HTMLElement.prototype, 'scrollIntoView')
    window.history.replaceState({ inApp: true, from: '/' }, '', '/agents?host=h2')
    await renderPage()
    expect(groupTitles()).toEqual(['发布1'])
    const chips = screen.getByRole('navigation', { name: '筛选' })
    const chip = within(chips).getByRole('button', { name: '构建机' })
    expect(chip).toHaveAttribute('aria-pressed', 'true')
    expect(scroll.mock.contexts).toContain(chip)

    fireEvent.click(within(chips).getByRole('button', { name: '全部' }))
    expect(window.location.search).toBe('')
    expect(screen.getByText('修登录')).toBeInTheDocument()
    // 清掉筛选后，返回仍回到主机列表。
    expect(window.history.state).toEqual({ inApp: true, from: '/' })
  })

  it('shows an empty host and keeps starting a new session on it', async () => {
    vi.mocked(api.agents).mockResolvedValue({ ...overview, hosts: [...overview.hosts, { host_id: 'h3', host_name: '测试机', status: 'ok' }] })
    window.history.replaceState(null, '', '/agents?host=h3')
    await renderPage()
    expect(screen.getByRole('heading', { name: '还没有会话' })).toBeInTheDocument()
    expect(screen.getByText('点下方「新建」开始一个 Claude Code 会话。')).toBeInTheDocument()
    fireEvent.click(within(screen.getByRole('navigation', { name: '任务导航' })).getByRole('button', { name: '新建' }))
    expect(navigate).toHaveBeenLastCalledWith('/h/h3?new=1')
  })

  it('says a filtered host cannot be read in every view instead of calling it empty', async () => {
    vi.mocked(api.agents).mockResolvedValue({ ...overview, hosts: [...overview.hosts, { host_id: 'h3', host_name: '测试机', status: 'error', error: '无法连接主机，请打开主机查看连接状态' }] })
    window.history.replaceState(null, '', '/agents?host=h3')
    await renderPage()
    const unreadable = () => screen.getByRole('heading', { name: '暂时无法读取这台主机' })
    expect(unreadable()).toBeInTheDocument()
    expect(screen.queryByText('还没有会话')).not.toBeInTheDocument()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(within(group(/^无法读取的主机/)).getByRole('button', { name: '打开主机' })).toBeInTheDocument()

    fireEvent.click(within(screen.getByRole('navigation', { name: '筛选' })).getByRole('button', { name: '终端' }))
    expect(unreadable()).toBeInTheDocument()
    expect(screen.queryByText('没有普通终端')).not.toBeInTheDocument()
    fireEvent.click(within(screen.getByRole('navigation', { name: '任务导航' })).getByRole('button', { name: /待处理/ }))
    expect(unreadable()).toBeInTheDocument()
    expect(screen.queryByText('没有待处理或工作中的会话')).not.toBeInTheDocument()
  })
})
