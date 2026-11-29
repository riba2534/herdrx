import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DirectoryListing, LaunchersResult, Snapshot, StartSessionInput } from '../../types'
import { api, APIError } from '../../lib/api'
import { launcherStorageKey, NewSessionComposer } from './NewSessionComposer'

vi.mock('../../lib/api', () => ({
  api: { launchers: vi.fn(), startSession: vi.fn(), directories: vi.fn() },
  APIError: class APIError extends Error {
    constructor(public status: number, public code: string, message: string, public details?: unknown) { super(message) }
  },
}))

const snapshot = {
  protocol: 1, version: 'test', focused_workspace_id: 'w1', focused_tab_id: 't1', focused_pane_id: 'p1',
  workspaces: [{ workspace_id: 'w1', label: 'alpha', number: 1, active_tab_id: 't1', agent_status: 'idle', focused: true, pane_count: 2, tab_count: 1 }],
  tabs: [], layouts: [], agents: [],
  panes: [
    { pane_id: 'p1', workspace_id: 'w1', tab_id: 't1', terminal_id: 'a', cwd: '/srv/app', agent_status: 'idle', focused: true, revision: 1 },
    { pane_id: 'p2', workspace_id: 'w1', tab_id: 't1', terminal_id: 'b', cwd: '/srv/app', agent_status: 'idle', focused: false, revision: 1 },
    { pane_id: 'p3', workspace_id: 'w1', tab_id: 't1', terminal_id: 'c', cwd: '/home/user/notes', agent_status: 'idle', focused: false, revision: 1 },
  ],
} as Snapshot
// w2 的活动标签是 t2、焦点在 p6；p4 在另一个标签。
const otherPane = { agent_status: 'idle', focused: false, revision: 1 } as const
const twoWorkspaces = {
  ...snapshot,
  workspaces: [...snapshot.workspaces, { workspace_id: 'w2', label: 'beta', number: 2, active_tab_id: 't2', agent_status: 'idle', focused: false, pane_count: 3, tab_count: 2 }],
  layouts: [{ workspace_id: 'w2', tab_id: 't2', focused_pane_id: 'p6' }],
  panes: [...snapshot.panes,
    { ...otherPane, pane_id: 'p4', workspace_id: 'w2', tab_id: 't3', terminal_id: 'd', cwd: '/srv/beta-old' },
    { ...otherPane, pane_id: 'p5', workspace_id: 'w2', tab_id: 't2', terminal_id: 'e', cwd: '/srv/beta/web' },
    { ...otherPane, pane_id: 'p6', workspace_id: 'w2', tab_id: 't2', terminal_id: 'f', cwd: '/srv/beta' },
  ],
} as Snapshot
const launchers: LaunchersResult = { supported: true, launchers: [
  { name: 'ccplain', bypass: false, fullscreen: false, teammate: false },
  { name: 'xcc', bypass: true, fullscreen: true, teammate: true },
] }
const result = { workspace_id: 'w9', tab_id: 't9', pane_id: 'p9', session_id: 'session-uuid', launcher: 'xcc' }

function open(props: Partial<Parameters<typeof NewSessionComposer>[0]> = {}) {
  const handlers = { onClose: vi.fn(), onStarted: vi.fn(), onOpenTerminal: vi.fn() }
  render(<NewSessionComposer hostID="host" snapshot={snapshot} workspaceID="" defaultCwd="/srv/app" {...handlers} {...props}/>)
  return handlers
}
const submit = () => fireEvent.click(screen.getByRole('button', { name: '新建会话' }))
const cwdField = () => screen.getByRole('combobox', { name: '目录' })
function chooseLocation(text: string) {
  fireEvent.keyDown(screen.getByRole('combobox', { name: '新会话的位置' }), { key: 'ArrowDown' })
  fireEvent.click(within(document.querySelector('[data-ui-overlay="select"]') as HTMLElement).getByText(text))
}
const sentInput = (call = 0) => vi.mocked(api.startSession).mock.calls[call][1] as StartSessionInput
// 两个复选框的名字都含「免授权」，按开头区分。
const bypassBox = () => screen.queryByRole('checkbox', { name: /^免授权/ })
const allowLaterBox = () => screen.queryByRole('checkbox', { name: /^之后允许切到免授权/ })

beforeEach(() => {
  localStorage.clear()
  vi.mocked(api.launchers).mockReset().mockResolvedValue(launchers)
  vi.mocked(api.startSession).mockReset().mockResolvedValue(result)
  vi.mocked(api.directories).mockReset().mockResolvedValue({ supported: false, reason: 'unsupported_agent', path: '', home: '', entries: [] })
})
const listing = (path: string, names: string[], home = '/home/u'): DirectoryListing => ({ supported: true, path, home, entries: names.map((name) => ({ name })) })

describe('NewSessionComposer', () => {
  it('lists the host launchers with their flags and defaults to the one used last on this host', async () => {
    localStorage.setItem(launcherStorageKey('host'), 'ccplain')
    open()
    const list = await screen.findByRole('radiogroup', { name: '启动器' })
    const xcc = within(list).getByRole('radio', { name: /xcc/ })
    expect(xcc).toHaveTextContent('免授权')
    expect(xcc).toHaveTextContent('全屏')
    expect(xcc).toHaveTextContent('队友')
    expect(within(list).getByRole('radio', { name: /ccplain/ })).toHaveAttribute('aria-checked', 'true')
    expect(within(list).getByRole('radio', { name: /ccplain/ })).not.toHaveTextContent('免授权')
  })

  it('prefers a bypass launcher when this host has no remembered choice, and remembers the started one', async () => {
    const handlers = open()
    expect(await screen.findByRole('radio', { name: /xcc/ })).toHaveAttribute('aria-checked', 'true')
    fireEvent.change(screen.getByLabelText('首条消息'), { target: { value: '先读 README' } })
    submit()
    await waitFor(() => expect(handlers.onStarted).toHaveBeenCalledTimes(1))
    const input = sentInput()
    expect(input).toEqual({ request_id: expect.stringMatching(/^[A-Za-z0-9_-]{8,64}$/), cwd: '/srv/app', launcher: 'xcc', target: { kind: 'workspace' }, label: undefined })
    expect(handlers.onStarted).toHaveBeenCalledWith(result, '先读 README', input.request_id)
    expect(localStorage.getItem(launcherStorageKey('host'))).toBe('xcc')
  })

  it('keeps the suggestions closed until asked, then offers the other directories', async () => {
    open()
    const cwd = cwdField()
    expect(cwd).toHaveValue('/srv/app')
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    fireEvent.click(cwd)
    expect(within(screen.getByRole('listbox')).getAllByRole('option').map((option) => option.textContent)).toEqual(['/home/user/notes'])
    fireEvent.change(cwd, { target: { value: '/srv' } })
    expect(within(screen.getByRole('listbox')).getAllByRole('option').map((option) => option.textContent)).toEqual(['/srv/app'])
  })

  it('suggests the snapshot directories once each and picks one with the keyboard', async () => {
    open({ defaultCwd: undefined })
    const cwd = cwdField()
    fireEvent.change(cwd, { target: { value: '' } })
    const options = within(screen.getByRole('listbox', { name: '目录建议' })).getAllByRole('option')
    expect(options.map((option) => option.textContent)).toEqual(['/srv/app', '/home/user/notes'])
    fireEvent.keyDown(cwd, { key: 'ArrowDown' })
    fireEvent.keyDown(cwd, { key: 'ArrowDown' })
    fireEvent.keyDown(cwd, { key: 'Enter' })
    expect(cwd).toHaveValue('/home/user/notes')
    expect(api.startSession).not.toHaveBeenCalled()
  })

  it('defaults to a new tab in the given workspace, and can still open a new workspace', async () => {
    open({ workspaceID: 'w1' })
    await screen.findByRole('radio', { name: /xcc/ })
    expect(screen.getByRole('combobox', { name: '新会话的位置' })).toHaveTextContent('alpha（新标签）')
    expect(screen.getByLabelText('首条消息')).toHaveFocus()
    fireEvent.change(screen.getByLabelText('会话名称可选'), { target: { value: 'review' } })
    submit()
    await waitFor(() => expect(api.startSession).toHaveBeenCalledTimes(1))
    expect(sentInput()).toMatchObject({ target: { kind: 'tab', workspace_id: 'w1' }, label: 'review' })
    chooseLocation('新工作区')
    submit()
    await waitFor(() => expect(api.startSession).toHaveBeenCalledTimes(2))
    expect(sentInput(1)).toMatchObject({ target: { kind: 'workspace' } })
  })

  it('defaults to the directory of the given workspace, not the selected pane or the last new session', async () => {
    localStorage.setItem('herdrx.recent-dirs.v1.host', JSON.stringify(['/opt/last-session']))
    open({ snapshot: twoWorkspaces, workspaceID: 'w2', defaultCwd: '/opt/last-session' })
    await screen.findByRole('radio', { name: /xcc/ })
    expect(cwdField()).toHaveValue('/srv/beta')
    submit()
    await waitFor(() => expect(api.startSession).toHaveBeenCalledTimes(1))
    expect(sentInput()).toMatchObject({ cwd: '/srv/beta', target: { kind: 'tab', workspace_id: 'w2' } })
  })

  it('moves the directory along with the chosen location', async () => {
    open({ snapshot: twoWorkspaces, defaultCwd: '/opt/last-session' })
    await screen.findByRole('radio', { name: /xcc/ })
    expect(cwdField()).toHaveValue('/opt/last-session')
    chooseLocation('beta（新标签）')
    expect(cwdField()).toHaveValue('/srv/beta')
    chooseLocation('alpha（新标签）')
    expect(cwdField()).toHaveValue('/srv/app')
    chooseLocation('新工作区')
    expect(cwdField()).toHaveValue('/opt/last-session')
  })

  it('switches to the workspace it is opened from again while open, keeping the first message', async () => {
    const props = { hostID: 'host', snapshot: twoWorkspaces, defaultCwd: '/opt/last-session', onClose: vi.fn(), onStarted: vi.fn(), onOpenTerminal: vi.fn() }
    const { rerender } = render(<NewSessionComposer {...props} workspaceID="w1" openSeq={1}/>)
    await screen.findByRole('radio', { name: /xcc/ })
    fireEvent.change(screen.getByLabelText('首条消息'), { target: { value: '先读 README' } })
    rerender(<NewSessionComposer {...props} workspaceID="w2" openSeq={2}/>)
    expect(screen.getByRole('combobox', { name: '新会话的位置' })).toHaveTextContent('beta（新标签）')
    expect(cwdField()).toHaveValue('/srv/beta')
    expect(screen.getByLabelText('首条消息')).toHaveValue('先读 README')
    chooseLocation('新工作区')
    rerender(<NewSessionComposer {...props} workspaceID="w2" openSeq={3}/>)
    expect(screen.getByRole('combobox', { name: '新会话的位置' })).toHaveTextContent('beta（新标签）')
    expect(cwdField()).toHaveValue('/srv/beta')
    rerender(<NewSessionComposer {...props} workspaceID="w2" openSeq={3} defaultCwd="/srv/other"/>)
    expect(cwdField()).toHaveValue('/srv/beta')
  })

  it('starts from the message box: Enter starts on a computer, Return adds a line on a phone', async () => {
    const view = open()
    await screen.findByRole('radio', { name: /xcc/ })
    fireEvent.change(screen.getByLabelText('首条消息'), { target: { value: '修一下测试' } })
    fireEvent.keyDown(screen.getByLabelText('首条消息'), { key: 'Enter', shiftKey: true })
    expect(api.startSession).not.toHaveBeenCalled()
    fireEvent.keyDown(screen.getByLabelText('首条消息'), { key: 'Enter' })
    await waitFor(() => expect(view.onStarted).toHaveBeenCalledWith(result, '修一下测试', expect.any(String)))
  })

  it('refuses a relative directory before calling the server', async () => {
    open()
    await screen.findByRole('radio', { name: /xcc/ })
    fireEvent.change(cwdField(), { target: { value: 'srv/app' } })
    submit()
    expect(await screen.findByText('请填写远程主机上的绝对路径，以 / 开头。')).toBeInTheDocument()
    expect(api.startSession).not.toHaveBeenCalled()
  })

  it('falls back to an editable claude launcher on an old controlled host and says how to upgrade', async () => {
    vi.mocked(api.launchers).mockResolvedValue({ supported: false, reason: 'unsupported_agent', launchers: [] })
    open()
    const field = await screen.findByLabelText('启动器')
    expect(field).toHaveValue('claude')
    expect(screen.getByText(/herdrx update/)).toBeInTheDocument()
    expect(screen.queryByRole('radiogroup', { name: '启动器' })).not.toBeInTheDocument()
    submit()
    await waitFor(() => expect(sentInput().launcher).toBe('claude'))
  })

  it('accepts a hand-typed alias when the host cannot list launchers', async () => {
    vi.mocked(api.launchers).mockResolvedValue({ supported: false, reason: 'shell_unavailable', launchers: [] })
    open()
    const field = await screen.findByLabelText('启动器')
    expect(screen.getByText(/可以在上面填写 zsh 里的 alias 名，或直接用 claude/)).toBeInTheDocument()
    fireEvent.change(field, { target: { value: 'xcc' } })
    submit()
    await waitFor(() => expect(sentInput().launcher).toBe('xcc'))
  })

  it('offers bypass only when the launcher does not already skip permissions', async () => {
    vi.mocked(api.launchers).mockResolvedValue({ supported: false, reason: 'shell_unavailable', launchers: [] })
    open()
    await screen.findByLabelText('启动器')
    fireEvent.click(bypassBox()!)
    submit()
    await waitFor(() => expect(sentInput()).toMatchObject({ launcher: 'claude', bypass_permissions: true }))
  })

  it('hides bypass for a bypass alias and leaves it out of the request', async () => {
    open()
    fireEvent.click(await screen.findByRole('radio', { name: /ccplain/ }))
    fireEvent.click(bypassBox()!)
    fireEvent.click(screen.getByRole('radio', { name: /xcc/ }))
    expect(bypassBox()).toBeNull()
    submit()
    await waitFor(() => expect(api.startSession).toHaveBeenCalledTimes(1))
    expect(sentInput().bypass_permissions).toBeUndefined()
  })

  it('offers switching to bypass later, unticked, and sends it only when ticked', async () => {
    open()
    fireEvent.click(await screen.findByRole('radio', { name: /ccplain/ }))
    const later = allowLaterBox()!
    expect(later).not.toBeChecked()
    expect(screen.getByText('勾选后可以在对话视图的模式胶囊或 Shift+Tab 里切到免授权；不勾时这个会话不能切到免授权。')).toBeInTheDocument()
    submit()
    await waitFor(() => expect(api.startSession).toHaveBeenCalledTimes(1))
    expect(sentInput().allow_bypass_later).toBeUndefined()
    fireEvent.click(later)
    submit()
    await waitFor(() => expect(api.startSession).toHaveBeenCalledTimes(2))
    expect(sentInput(1)).toMatchObject({ launcher: 'ccplain', allow_bypass_later: true })
    expect(sentInput(1).bypass_permissions).toBeUndefined()
    // 请求体变了：换新编号，免得被第一次的结果顶回来。
    expect(sentInput(1).request_id).not.toBe(sentInput(0).request_id)
  })

  it('also offers it when the host cannot list launchers', async () => {
    vi.mocked(api.launchers).mockResolvedValue({ supported: false, reason: 'shell_unavailable', launchers: [] })
    open()
    await screen.findByLabelText('启动器')
    fireEvent.click(allowLaterBox()!)
    submit()
    await waitFor(() => expect(sentInput()).toMatchObject({ launcher: 'claude', allow_bypass_later: true }))
  })

  it('hides switching to bypass later while bypass is ticked and leaves it out of the request', async () => {
    open()
    fireEvent.click(await screen.findByRole('radio', { name: /ccplain/ }))
    fireEvent.click(allowLaterBox()!)
    fireEvent.click(bypassBox()!)
    expect(allowLaterBox()).toBeNull()
    submit()
    await waitFor(() => expect(api.startSession).toHaveBeenCalledTimes(1))
    expect(sentInput()).toMatchObject({ launcher: 'ccplain', bypass_permissions: true })
    expect(sentInput().allow_bypass_later).toBeUndefined()
  })

  it('hides switching to bypass later for a bypass alias and leaves it out of the request', async () => {
    open()
    expect(await screen.findByRole('radio', { name: /xcc/ })).toHaveAttribute('aria-checked', 'true')
    expect(allowLaterBox()).toBeNull()
    fireEvent.click(screen.getByRole('radio', { name: /ccplain/ }))
    fireEvent.click(allowLaterBox()!)
    fireEvent.click(screen.getByRole('radio', { name: /xcc/ }))
    expect(allowLaterBox()).toBeNull()
    submit()
    await waitFor(() => expect(api.startSession).toHaveBeenCalledTimes(1))
    expect(sentInput().allow_bypass_later).toBeUndefined()
  })

  it('offers switching to bypass later only for Claude Code', async () => {
    vi.mocked(api.startSession).mockResolvedValue({ ...result, session_id: '', launcher: 'codex', agent: 'codex' })
    open()
    fireEvent.click(await screen.findByRole('radio', { name: /ccplain/ }))
    fireEvent.click(allowLaterBox()!)
    fireEvent.click(screen.getByRole('radio', { name: 'Codex' }))
    expect(allowLaterBox()).toBeNull()
    submit()
    await waitFor(() => expect(api.startSession).toHaveBeenCalledTimes(1))
    expect(sentInput()).toMatchObject({ launcher: 'codex', agent: 'codex' })
    expect(sentInput().allow_bypass_later).toBeUndefined()
  })

  it('does not remember switching to bypass later for the next session', async () => {
    const view = open()
    fireEvent.click(await screen.findByRole('radio', { name: /ccplain/ }))
    fireEvent.click(allowLaterBox()!)
    submit()
    await waitFor(() => expect(view.onStarted).toHaveBeenCalledTimes(1))
    expect(sentInput()).toMatchObject({ allow_bypass_later: true })
    cleanup()
    open()
    fireEvent.click(await screen.findByRole('radio', { name: /ccplain/ }))
    expect(allowLaterBox()).not.toBeChecked()
  })

  it('trims the directory before validating and sending it', async () => {
    open()
    await screen.findByRole('radio', { name: /xcc/ })
    fireEvent.change(cwdField(), { target: { value: '  /srv/app  ' } })
    submit()
    await waitFor(() => expect(sentInput().cwd).toBe('/srv/app'))
  })

  it('explains an empty launcher list and a failed read, and reads again on request', async () => {
    vi.mocked(api.launchers).mockResolvedValueOnce({ supported: true, launchers: [] })
    open()
    expect(await screen.findByText(/没有在 zsh 里找到调用 claude 的 alias/)).toBeInTheDocument()
    vi.mocked(api.launchers).mockRejectedValueOnce(new Error('网络错误'))
    fireEvent.click(screen.getByRole('button', { name: '重新读取' }))
    expect(await screen.findByText(/读取启动器失败：网络错误/)).toBeInTheDocument()
    expect(screen.getByLabelText('启动器')).toHaveValue('claude')
    fireEvent.click(screen.getByRole('button', { name: '重新读取' }))
    expect(await screen.findByRole('radiogroup', { name: '启动器' })).toBeInTheDocument()
  })

  it('keeps the same request id when the network drops, so a retry cannot start a second session', async () => {
    vi.mocked(api.startSession).mockRejectedValueOnce(new TypeError('Failed to fetch'))
    const handlers = open()
    await screen.findByRole('radio', { name: /xcc/ })
    submit()
    expect(await screen.findByText(/不确定会话是否已经创建/)).toBeInTheDocument()
    submit()
    await waitFor(() => expect(handlers.onStarted).toHaveBeenCalled())
    expect(sentInput(1).request_id).toBe(sentInput(0).request_id)
  })

  it('uses a new request id once any field changes, and reuses it for an unchanged retry', async () => {
    vi.mocked(api.startSession).mockRejectedValue(new TypeError('Failed to fetch'))
    open()
    await screen.findByRole('radio', { name: /xcc/ })
    submit()
    await waitFor(() => expect(api.startSession).toHaveBeenCalledTimes(1))
    const edits: Array<() => void> = [
      () => fireEvent.change(screen.getByLabelText('会话名称可选'), { target: { value: 'review' } }),
      () => fireEvent.change(cwdField(), { target: { value: '/home/user/notes' } }),
      () => fireEvent.click(screen.getByRole('radio', { name: /ccplain/ })),
      () => chooseLocation('alpha（新标签）'),
    ]
    for (const [index, change] of edits.entries()) {
      change()
      submit()
      await waitFor(() => expect(api.startSession).toHaveBeenCalledTimes(index + 2))
      expect(sentInput(index + 1).request_id).not.toBe(sentInput(index).request_id)
    }
    // 首条消息不在请求里：只改它不换编号。
    fireEvent.change(screen.getByLabelText('首条消息'), { target: { value: 'hi' } })
    submit()
    await waitFor(() => expect(api.startSession).toHaveBeenCalledTimes(6))
    expect(sentInput(5).request_id).toBe(sentInput(4).request_id)
  })

  it('offers the directory the terminal really opened in, with a new request id', async () => {
    vi.mocked(api.startSession).mockRejectedValueOnce(new APIError(409, 'cwd_mismatch', 'x', { code: 'cwd_mismatch', details: { workspace_id: 'w9', tab_id: 't9', pane_id: 'p9', actual_cwd: '/home/user' } }))
    const handlers = open()
    await screen.findByRole('radio', { name: /xcc/ })
    submit()
    expect(await screen.findByRole('alert')).toHaveTextContent('终端实际在 /home/user 打开，和填写的目录不一致（目录可能不存在，或填的是软链接）。新终端已保留，没有启动 Claude')
    fireEvent.click(screen.getByRole('button', { name: '打开终端' }))
    expect(handlers.onOpenTerminal).toHaveBeenCalledWith({ workspace_id: 'w9', tab_id: 't9', pane_id: 'p9' })
    fireEvent.click(screen.getByRole('button', { name: '改用 /home/user' }))
    expect(cwdField()).toHaveValue('/home/user')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    submit()
    await waitFor(() => expect(api.startSession).toHaveBeenCalledTimes(2))
    expect(sentInput(1)).toMatchObject({ cwd: '/home/user' })
    expect(sentInput(1).request_id).not.toBe(sentInput(0).request_id)
  })

  it('says which program took over the new terminal instead of zsh', async () => {
    vi.mocked(api.startSession).mockRejectedValueOnce(new APIError(409, 'shell_mismatch', 'x', { code: 'shell_mismatch', details: { workspace_id: 'w9', tab_id: 't9', pane_id: 'p9', foreground: 'tmux' } }))
    const handlers = open()
    await screen.findByRole('radio', { name: /xcc/ })
    submit()
    expect(await screen.findByRole('alert')).toHaveTextContent('新终端里正在运行 tmux，不是 zsh，没有输入启动命令')
    expect(screen.queryByRole('button', { name: /^改用/ })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '打开终端' }))
    expect(handlers.onOpenTerminal).toHaveBeenCalledWith({ workspace_id: 'w9', tab_id: 't9', pane_id: 'p9' })
  })

  it('resubmits once with a new request id when the server reports a request mismatch', async () => {
    vi.mocked(api.startSession).mockRejectedValueOnce(new APIError(409, 'request_mismatch', 'x'))
    const handlers = open()
    await screen.findByRole('radio', { name: /xcc/ })
    submit()
    await waitFor(() => expect(handlers.onStarted).toHaveBeenCalledTimes(1))
    expect(api.startSession).toHaveBeenCalledTimes(2)
    expect(sentInput(1).request_id).not.toBe(sentInput(0).request_id)
    expect(handlers.onStarted.mock.calls[0][2]).toBe(sentInput(1).request_id)
  })

  it('stops after one resubmission when the mismatch persists', async () => {
    vi.mocked(api.startSession).mockRejectedValue(new APIError(409, 'request_mismatch', 'x'))
    open()
    await screen.findByRole('radio', { name: /xcc/ })
    submit()
    expect(await screen.findByRole('alert')).toHaveTextContent('换了新的请求编号重新提交后仍然对不上')
    expect(api.startSession).toHaveBeenCalledTimes(2)
  })

  it('uses a fresh request id after a definite rejection and names the unknown launcher', async () => {
    vi.mocked(api.startSession).mockRejectedValueOnce(new APIError(409, 'launcher_unknown', 'launcher not found'))
    open()
    await screen.findByRole('radio', { name: /xcc/ })
    submit()
    expect(await screen.findByText(/没有名为“xcc”的启动器/)).toBeInTheDocument()
    submit()
    await waitFor(() => expect(api.startSession).toHaveBeenCalledTimes(2))
    expect(sentInput(1).request_id).not.toBe(sentInput(0).request_id)
  })

  it.each([
    ['herdr_unavailable', /Herdr 没有响应/],
    ['workspace_not_found', /所选工作区已经不存在/],
    ['invalid_cwd', /目录必须是远程主机上的绝对路径/],
  ])('shows a Chinese next step for %s', async (code, text) => {
    vi.mocked(api.startSession).mockRejectedValueOnce(new APIError(400, code, 'x'))
    open()
    await screen.findByRole('radio', { name: /xcc/ })
    submit()
    expect(await screen.findByRole('alert')).toHaveTextContent(text)
  })

  it('offers to open the half-started pane terminal when Claude could not be launched', async () => {
    vi.mocked(api.startSession).mockRejectedValueOnce(new APIError(502, 'start_failed', 'x', { code: 'start_failed', details: { workspace_id: 'w9', tab_id: 't9', pane_id: 'p9' } }))
    const handlers = open()
    await screen.findByRole('radio', { name: /xcc/ })
    submit()
    expect(await screen.findByText(/终端不会被关闭/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '打开终端' }))
    expect(handlers.onOpenTerminal).toHaveBeenCalledWith({ workspace_id: 'w9', tab_id: 't9', pane_id: 'p9' })
    expect(handlers.onStarted).not.toHaveBeenCalled()
  })

  it('starts Codex with an editable command, without the Claude launchers or a first message', async () => {
    vi.mocked(api.launchers).mockReturnValue(new Promise(() => {}))
    vi.mocked(api.startSession).mockResolvedValue({ ...result, session_id: '', launcher: 'codex-mobile', agent: 'codex' })
    const handlers = open()
    fireEvent.click(screen.getByRole('radio', { name: 'Codex' }))
    const command = screen.getByLabelText('启动命令')
    expect(command).toHaveValue('codex')
    expect(screen.getByLabelText('首条消息（Codex 不支持）')).toBeDisabled()
    fireEvent.change(command, { target: { value: 'codex-mobile' } })
    submit()
    await waitFor(() => expect(handlers.onStarted).toHaveBeenCalledTimes(1))
    expect(sentInput()).toMatchObject({ cwd: '/srv/app', launcher: 'codex-mobile', agent: 'codex', target: { kind: 'workspace' } })
    expect(handlers.onStarted.mock.calls[0][1]).toBe('')
    // 命令按主机记住，不覆盖 Claude 的启动器。
    expect(localStorage.getItem(launcherStorageKey('host', 'codex'))).toBe('codex-mobile')
    expect(localStorage.getItem(launcherStorageKey('host'))).toBeNull()
  })

  it('checks the Codex command name and says the terminal was not a shell', async () => {
    vi.mocked(api.startSession).mockRejectedValueOnce(new APIError(409, 'shell_mismatch', 'x', { code: 'shell_mismatch', details: { workspace_id: 'w9', tab_id: 't9', pane_id: 'p9', foreground: 'tmux' } }))
    open()
    await screen.findByRole('radio', { name: /xcc/ })
    fireEvent.click(screen.getByRole('radio', { name: 'Codex' }))
    fireEvent.change(screen.getByLabelText('启动命令'), { target: { value: 'co dex' } })
    submit()
    expect(await screen.findByText(/启动命令只能包含字母/)).toBeInTheDocument()
    expect(api.startSession).not.toHaveBeenCalled()
    fireEvent.change(screen.getByLabelText('启动命令'), { target: { value: 'codex' } })
    submit()
    expect(await screen.findByRole('alert')).toHaveTextContent('新终端里正在运行 tmux，不是 shell，没有输入启动命令')
  })

  it('suggests the directories this host started sessions in, and remembers the new one', async () => {
    localStorage.setItem('herdrx.recent-dirs.v1.host', JSON.stringify(['/opt/recent']))
    const handlers = open()
    await screen.findByRole('radio', { name: /xcc/ })
    fireEvent.click(cwdField())
    expect(within(screen.getByRole('listbox')).getAllByRole('option').map((option) => option.textContent)).toEqual(['/opt/recent', '/home/user/notes'])
    submit()
    await waitFor(() => expect(handlers.onStarted).toHaveBeenCalledTimes(1))
    expect(JSON.parse(localStorage.getItem('herdrx.recent-dirs.v1.host')!)).toEqual(['/srv/app', '/opt/recent'])
    expect(api.directories).not.toHaveBeenCalled()
  })

  it('completes a typed path from the subdirectories on the remote host', async () => {
    vi.mocked(api.directories).mockResolvedValue(listing('/srv', ['app', 'lib', 'zoo']))
    open()
    await screen.findByRole('radio', { name: /xcc/ })
    const cwd = cwdField()
    fireEvent.change(cwd, { target: { value: '/srv/l' } })
    const option = await screen.findByRole('option', { name: '/srv/lib/' })
    expect(api.directories).toHaveBeenCalledWith('host', { path: '/srv', hidden: false }, expect.anything())
    fireEvent.click(option)
    expect(cwd).toHaveValue('/srv/lib/')
    await waitFor(() => expect(api.directories).toHaveBeenCalledWith('host', { path: '/srv/lib', hidden: false }, expect.anything()))
    submit()
    await waitFor(() => expect(sentInput().cwd).toBe('/srv/lib'))
  })

  it('expands ~ with the remote home it learned while completing', async () => {
    vi.mocked(api.directories).mockResolvedValue(listing('/home/u', ['proj']))
    open()
    await screen.findByRole('radio', { name: /xcc/ })
    fireEvent.change(cwdField(), { target: { value: '~/p' } })
    await screen.findByRole('option', { name: '~/proj/' })
    fireEvent.change(cwdField(), { target: { value: '~/proj' } })
    submit()
    await waitFor(() => expect(sentInput().cwd).toBe('/home/u/proj'))
  })

  it('refuses ~ before the remote home is known', async () => {
    open()
    await screen.findByRole('radio', { name: /xcc/ })
    fireEvent.change(cwdField(), { target: { value: '~/proj' } })
    submit()
    expect(await screen.findByText(/还不知道远程主机的主目录/)).toBeInTheDocument()
    expect(api.startSession).not.toHaveBeenCalled()
  })

  it('browses the remote host level by level and picks the resolved directory', async () => {
    vi.mocked(api.directories).mockResolvedValueOnce(listing('/srv/app', ['src'])).mockResolvedValueOnce(listing('/srv/app/src', []))
    const handlers = open()
    await screen.findByRole('radio', { name: /xcc/ })
    fireEvent.click(screen.getByRole('button', { name: '浏览' }))
    const dialog = await screen.findByRole('dialog', { name: '选择目录' })
    expect(api.directories).toHaveBeenCalledWith('host', { path: '/srv/app', hidden: false }, expect.anything())
    fireEvent.click(await within(dialog).findByRole('button', { name: 'src' }))
    expect(await within(dialog).findByText('这里没有子目录。')).toBeInTheDocument()
    expect(api.directories).toHaveBeenLastCalledWith('host', { path: '/srv/app/src', hidden: false }, expect.anything())
    fireEvent.click(within(dialog).getByRole('button', { name: '选择此目录' }))
    expect(cwdField()).toHaveValue('/srv/app/src')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(handlers.onClose).not.toHaveBeenCalled()
  })

  it('explains an old controlled host in the browser and keeps the typed directory', async () => {
    open()
    await screen.findByRole('radio', { name: /xcc/ })
    fireEvent.click(screen.getByRole('button', { name: '浏览' }))
    const dialog = await screen.findByRole('dialog', { name: '选择目录' })
    expect(await within(dialog).findByText(/受控端版本较旧，列不出目录；在远程主机执行 herdrx update 升级后即可浏览/)).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: '选择此目录' })).toBeDisabled()
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(cwdField()).toHaveValue('/srv/app')
  })
})
