import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../lib/api'
import { callHost } from '../lib/hostCall'
import { navigate } from '../lib/navigation'
import { readWorkbenchMode, resetWorkbenchModeForTest, WORKBENCH_MODE_STORAGE_KEY } from '../lib/workbenchMode'
import type { AgentOverview, AgentOverviewItem } from '../types'
import { TaskListPage } from './TaskListPage'

vi.mock('../lib/api', () => ({ api: { agents: vi.fn() } }))
vi.mock('../lib/navigation', () => ({ navigate: vi.fn() }))
vi.mock('../lib/hostCall', () => ({ callHost: vi.fn() }))

const item = (overrides: Partial<AgentOverviewItem>): AgentOverviewItem => ({
  host_id: 'h1', host_name: '开发机', pane_id: 'w1:p1', workspace_id: 'w1', tab_id: 'w1:t1', workspace_label: '后端', tab_label: '1',
  agent: 'claude', agent_status: 'idle', attention: 'seen', state_change_seq: 1, cwd: '/srv/herdrx', ...overrides,
})

const overview: AgentOverview = {
  agents: [
    item({ pane_id: 'w1:p1', agent_status: 'blocked', attention: 'needs_you', label: '修登录' }),
    item({ pane_id: 'w1:p2', agent_status: 'working', attention: 'working', name: 'reviewer', workspace_label: 'herdrx' }),
    item({ pane_id: 'w1:p3', title: '整理文档' }),
    item({ host_id: 'h2', host_name: '构建机', pane_id: 'w9:p1', workspace_label: '发布', agent_status: 'done', attention: 'unseen_done', title: '跑发布' }),
  ],
  terminals: [{ host_id: 'h1', host_name: '开发机', pane_id: 'w1:p9', workspace_id: 'w1', tab_id: 'w1:t2', workspace_label: '后端', title: 'zsh' }],
  hosts: [{ host_id: 'h1', host_name: '开发机', status: 'ok' }, { host_id: 'h2', host_name: '构建机', status: 'ok' }],
  attention_count: 2,
}

const group = (name: RegExp) => screen.getByRole('region', { name })
const row = (title: string) => screen.getByText(title).closest('button') as HTMLElement

beforeEach(() => {
  localStorage.clear()
  resetWorkbenchModeForTest()
  window.history.replaceState(null, '', '/agents')
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  vi.mocked(api.agents).mockResolvedValue(overview)
  vi.mocked(callHost).mockResolvedValue({})
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.mocked(api.agents).mockReset()
  vi.mocked(callHost).mockReset()
  vi.mocked(navigate).mockReset()
})

async function renderPage() {
  render(<TaskListPage/>)
  await act(async () => {})
}

describe('TaskListPage', () => {
  it('groups sessions from every host by whether they need the user', async () => {
    await renderPage()
    expect(within(group(/^需要你/)).getByText('修登录')).toBeInTheDocument()
    expect(within(group(/^需要你/)).getByText('跑发布')).toBeInTheDocument()
    expect(within(group(/^需要你/)).getByText('构建机 · 发布 · herdrx')).toBeInTheDocument()
    expect(within(group(/^进行中/)).getByText('reviewer')).toBeInTheDocument()
    expect(within(group(/^进行中/)).getByText('开发机 · herdrx')).toBeInTheDocument()
    expect(within(group(/^其他/)).getByText('整理文档')).toBeInTheDocument()
    expect(screen.queryByText('zsh')).not.toBeInTheDocument()

    fireEvent.click(within(screen.getByRole('navigation', { name: '任务导航' })).getByRole('button', { name: /待处理/ }))
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('待处理')
    expect(screen.getByText('修登录')).toBeInTheDocument()
    expect(screen.queryByText('reviewer')).not.toBeInTheDocument()
    expect(window.location.search).toBe('?view=pending')
  })

  it('filters by host and lists plain terminals on their own', async () => {
    await renderPage()
    const chips = screen.getByRole('navigation', { name: '筛选' })
    fireEvent.click(within(chips).getByRole('button', { name: '构建机' }))
    expect(screen.getByText('跑发布')).toBeInTheDocument()
    expect(screen.queryByText('修登录')).not.toBeInTheDocument()
    // 只看一台主机时不再重复主机名。
    expect(screen.getByText('发布 · herdrx')).toBeInTheDocument()
    expect(window.location.search).toBe('?host=h2')

    fireEvent.click(within(chips).getByRole('button', { name: '终端' }))
    expect(screen.getByText('zsh')).toBeInTheDocument()
    expect(screen.queryByText('跑发布')).not.toBeInTheDocument()
  })

  it('opens a session in Web UI even after the last one was opened in Shell', async () => {
    localStorage.setItem(WORKBENCH_MODE_STORAGE_KEY, 'shell')
    resetWorkbenchModeForTest()
    await renderPage()
    fireEvent.click(row('修登录'))
    expect(navigate).toHaveBeenCalledWith('/h/h1?pane=w1%3Ap1', { state: { from: 'tasks' } })
    expect(readWorkbenchMode()).toBe('ui')

    fireEvent.click(screen.getByRole('button', { name: '整理文档 的操作' }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '在 Shell 中打开' }))
    expect(navigate).toHaveBeenLastCalledWith('/h/h1?pane=w1%3Ap3', { state: { from: 'tasks' } })
    expect(readWorkbenchMode()).toBe('shell')
  })

  it('renames and closes a session from its menu, closing only after confirmation', async () => {
    await renderPage()
    fireEvent.click(screen.getByRole('button', { name: '修登录 的操作' }))
    const menu = screen.getByRole('menu', { name: '会话操作' })
    expect(menu).toHaveClass('context-menu-sheet')
    expect(within(menu).getAllByRole('menuitem').map((entry) => entry.textContent)).toEqual(['打开', '重命名', '清除名称', '在 Shell 中打开', '关闭会话', '取消'])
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

  it('explains a failed action without leaving the list', async () => {
    vi.mocked(callHost).mockRejectedValue(new Error('主机暂时不可用，请打开这台主机查看连接状态'))
    await renderPage()
    fireEvent.click(screen.getByRole('button', { name: '修登录 的操作' }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '清除名称' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('主机暂时不可用')
    expect(screen.getByText('修登录')).toBeInTheDocument()
  })

  it('starts a new session on the filtered host, else the first reachable one', async () => {
    await renderPage()
    const tabbar = screen.getByRole('navigation', { name: '任务导航' })
    fireEvent.click(within(tabbar).getByRole('button', { name: '新建' }))
    expect(navigate).toHaveBeenLastCalledWith('/h/h1?new=1', { state: { from: 'tasks' } })
    fireEvent.click(within(screen.getByRole('navigation', { name: '筛选' })).getByRole('button', { name: '构建机' }))
    fireEvent.click(within(tabbar).getByRole('button', { name: '新建' }))
    expect(navigate).toHaveBeenLastCalledWith('/h/h2?new=1', { state: { from: 'tasks' } })
  })
})
