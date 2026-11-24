import type { ReactNode } from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ClosedHibernation, Pane } from '../../types'
import type { WorkbenchClient } from '../../lib/workbench'
import { APIError, api } from '../../lib/api'
import { clearComposerDrafts, readComposerDraft, writeComposerDraft } from '../../lib/composerDrafts'
import { resetWakesForTest } from '../../lib/wake'
import { ConsoleSurface, type ConsoleSurfaceProps } from './ConsoleSurface'
import { queueFirstMessage, resetFirstMessagesForTest } from './firstMessage'

vi.mock('../../lib/api', () => ({
  api: { panePrompt: vi.fn(), paneDialog: vi.fn(), wake: vi.fn(), dismissHibernation: vi.fn() },
  APIError: class APIError extends Error {
    constructor(public status: number, public code: string, message: string, public details?: unknown) { super(message) }
  },
  currentSessionID: () => 'console-session',
  onAuthEvent: () => () => {},
}))
// 对话视图和画面视图各有自己的测试；这里只确认控制台把哪个 pane 交给谁、带什么参数。
vi.mock('../ChatView', () => ({
  ChatView: (props: { pane: Pane; variant?: string; compact: boolean; onSwitchToTerminal: () => void; renderHeader?: (items: unknown[]) => ReactNode }) => <div role="region" aria-label="对话视图" data-variant={props.variant} data-compact={String(props.compact)}>
    {props.renderHeader?.([])}{props.pane.pane_id}<textarea aria-label="对话输入内容" className="composer-input"/><button onClick={props.onSwitchToTerminal}>对话里的切到终端</button>
  </div>,
}))
vi.mock('../ScreenView', async () => {
  const { createPortal } = await import('react-dom')
  return {
    ScreenView: (props: { pane: Pane; onSwitchToTerminal?: () => void; toolsTarget?: HTMLElement | null }) => <div role="region" aria-label="画面视图" data-switch={String(Boolean(props.onSwitchToTerminal))}>
      {props.toolsTarget && createPortal(<span>画面工具</span>, props.toolsTarget)}{props.pane.pane_id}
    </div>,
  }
})

const pane = (id: string, patch: Partial<Pane> = {}): Pane => ({ pane_id: id, workspace_id: 'w1', tab_id: 't1', terminal_id: id, focused: false, revision: 1, agent_status: 'idle', ...patch })
const claude = pane('p1', { agent: 'claude', label: 'Claude 会话' })
const shell = pane('p2', { label: '构建', agent_status: 'working' })
const closedSession: ClosedHibernation = { pane_id: 'p7', workspace_id: 'w1', session_id: 'session-7', title: '修登录', cwd: '/srv/proj', closed_at: '2026-11-20T08:00:00Z' }

function show(props: Partial<ConsoleSurfaceProps> = {}) {
  const handlers = { onOpenTerminal: vi.fn(), onNewSession: vi.fn(), onNewTerminal: vi.fn(), onMoved: vi.fn() }
  const view = render(<ConsoleSurface hostID="host" client={{} as WorkbenchClient} pane={claude} compact={false} connected connectionEpoch={0} loading={false} {...handlers} {...props}/>)
  return { ...handlers, ...view }
}

beforeEach(() => {
  clearComposerDrafts()
  resetFirstMessagesForTest()
  resetWakesForTest()
  vi.mocked(api.wake).mockReset().mockResolvedValue({ state: 'awake', pane_id: 'p1' })
  vi.mocked(api.panePrompt).mockReset().mockResolvedValue({ delivered: 'sent' })
  vi.mocked(api.paneDialog).mockReset().mockResolvedValue({ dialog: null })
  vi.mocked(api.dismissHibernation).mockReset().mockResolvedValue({ pane_id: 'p7' })
})

describe('ConsoleSurface', () => {
  it('shows a Claude pane as the console chat view, whose terminal switch opens its terminal', () => {
    const { onOpenTerminal } = show()
    const chat = screen.getByRole('region', { name: '对话视图' })
    expect(chat).toHaveAttribute('data-variant', 'console')
    expect(chat).toHaveTextContent('p1')
    expect(screen.queryByRole('region', { name: '画面视图' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '对话里的切到终端' }))
    expect(onOpenTerminal).toHaveBeenCalledWith('p1')
  })

  it('shows another pane as a read-only screen with a command line and an Open terminal button', () => {
    const { onOpenTerminal } = show({ pane: shell })
    expect(screen.getByRole('region', { name: '画面视图' })).toHaveTextContent('p2')
    expect(screen.queryByRole('region', { name: '对话视图' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '打开终端' }))
    expect(onOpenTerminal).toHaveBeenCalledWith('p2')
  })

  it('sends the command line once through the guarded prompt endpoint', async () => {
    show({ pane: shell })
    const input = screen.getByRole('textbox', { name: '发送到终端的命令' })
    fireEvent.change(input, { target: { value: 'pnpm test' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(api.panePrompt).toHaveBeenCalledTimes(1))
    expect(api.panePrompt).toHaveBeenCalledWith('host', 'p2', expect.objectContaining({ text: 'pnpm test', submit: true, client_msg_id: expect.any(String) }))
    await waitFor(() => expect(input).toHaveValue(''))
    // Shift+Enter 只换行，不发送。
    fireEvent.change(input, { target: { value: 'a' } })
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
    expect(api.panePrompt).toHaveBeenCalledTimes(1)
  })

  it('does not send while the host is disconnected', () => {
    show({ pane: shell, connected: false })
    const input = screen.getByRole('textbox', { name: '发送到终端的命令' })
    fireEvent.change(input, { target: { value: 'ls' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(api.panePrompt).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: '发送' })).toBeDisabled()
  })

  it('puts the session header above the chat, the screen with its tools, and the empty state', () => {
    const renderHeader = vi.fn((target: Pane | undefined, extra: { actions?: ReactNode }) => <header aria-label="会话标题栏">{target?.pane_id ?? '没有会话'}{extra.actions}</header>)
    const { rerender } = show({ renderHeader })
    expect(screen.getByRole('banner', { name: '会话标题栏' })).toHaveTextContent('p1')
    rerender(<ConsoleSurface hostID="host" client={{} as WorkbenchClient} pane={shell} compact={false} connected connectionEpoch={0} loading={false} onOpenTerminal={vi.fn()} onNewSession={vi.fn()} onNewTerminal={vi.fn()} onMoved={vi.fn()} renderHeader={renderHeader}/>)
    // 标题栏和对话、终端一样画在画面卡片外面，画面的工具挂进标题栏。
    const screenHeader = screen.getByRole('banner', { name: '会话标题栏' })
    expect(screenHeader).toHaveTextContent('p2画面工具')
    expect(screen.getByRole('region', { name: '画面视图' })).not.toContainElement(screenHeader)
    rerender(<ConsoleSurface hostID="host" client={{} as WorkbenchClient} compact={false} connected connectionEpoch={0} loading={false} onOpenTerminal={vi.fn()} onNewSession={vi.fn()} onNewTerminal={vi.fn()} onMoved={vi.fn()} renderHeader={renderHeader}/>)
    expect(screen.getByRole('banner', { name: '会话标题栏' })).toHaveTextContent('没有会话')
  })

  it('replaces the conversation with the terminal opened in place', () => {
    show({ renderHeader: () => <header aria-label="会话标题栏"/>, terminal: <div role="region" aria-label="终端">xterm</div> })
    expect(screen.getByRole('region', { name: '终端' })).toBeInTheDocument()
    expect(screen.getByRole('banner', { name: '会话标题栏' })).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: '对话视图' })).not.toBeInTheDocument()
  })

  it('tells the chat view it is on a phone', () => {
    show({ compact: true })
    expect(screen.getByRole('region', { name: '对话视图' })).toHaveAttribute('data-compact', 'true')
  })

  it('offers a new session and a new terminal when there is no pane', () => {
    const { onNewSession, onNewTerminal, rerender } = show({ pane: undefined })
    expect(screen.queryByText(/Shell/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '新建会话' }))
    expect(onNewSession).toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '新建终端' }))
    expect(onNewTerminal).toHaveBeenCalled()
    rerender(<ConsoleSurface hostID="host" client={{} as WorkbenchClient} compact={false} connected={false} connectionEpoch={0} loading={false} onOpenTerminal={vi.fn()} onNewSession={vi.fn()} onNewTerminal={vi.fn()} onMoved={vi.fn()}/>)
    expect(screen.getByRole('button', { name: '新建终端' })).toBeDisabled()
  })

  it('says a first message is waiting and lets the user take it back into the draft', () => {
    queueFirstMessage('host', 'p1', '先读 README', 'banner01')
    show()
    expect(screen.getByText(/首条消息会在 Claude 就绪/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '取消自动发送' }))
    expect(screen.queryByText(/首条消息会在 Claude 就绪/)).not.toBeInTheDocument()
    expect(readComposerDraft('host', 'p1')).toBe('先读 README')
  })

  it('resumes a hibernated session in place from its banner and hides the buttons meanwhile', async () => {
    let finish: (value: { state: 'awake'; pane_id: string }) => void = () => {}
    vi.mocked(api.wake).mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    const { onMoved } = show({ hibernation: 'hibernated' })
    expect(screen.getByText(/发消息或点「恢复」会在原来的终端里恢复它/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '恢复' }))
    expect(api.wake).toHaveBeenCalledWith('host', 'p1', { new_tab: undefined, retry: undefined })
    expect(await screen.findByText('正在恢复会话…')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '恢复' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '在新标签页恢复' })).not.toBeInTheDocument()
    finish({ state: 'awake', pane_id: 'p1' })
    await waitFor(() => expect(screen.getByRole('button', { name: '恢复' })).toBeInTheDocument())
    expect(onMoved).not.toHaveBeenCalled()
  })

  it('says why it did not resume in place and moves the draft along to a new tab', async () => {
    vi.mocked(api.wake)
      .mockRejectedValueOnce(new APIError(409, 'wake_needs_new_tab', '原来终端的输入行可能有内容。可以在新标签页恢复', { reason: 'prompt_changed' }))
      .mockResolvedValueOnce({ state: 'awake', workspace_id: 'w1', tab_id: 't5', pane_id: 'p5' })
    writeComposerDraft('host', 'p1', '继续写')
    const { onMoved } = show({ hibernation: 'hibernated' })
    fireEvent.click(screen.getByRole('button', { name: '恢复' }))
    expect(await screen.findByText('原来终端的输入行可能有内容。可以在新标签页恢复')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '在新标签页恢复' }))
    expect(api.wake).toHaveBeenLastCalledWith('host', 'p1', { new_tab: true, retry: undefined })
    await waitFor(() => expect(onMoved).toHaveBeenCalledWith({ workspace_id: 'w1', tab_id: 't5', pane_id: 'p5' }))
    expect(readComposerDraft('host', 'p5')).toBe('继续写')
    expect(readComposerDraft('host', 'p1')).toBe('')
  })

  it('types the resume command again only when the user retries a failed wake', async () => {
    show({ hibernation: 'wake_failed' })
    expect(screen.getByText(/上一次恢复没有确认成功/)).toBeInTheDocument()
    fireEvent.focus(screen.getByRole('textbox', { name: '对话输入内容' }))
    expect(api.wake).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '恢复' }))
    expect(api.wake).toHaveBeenCalledWith('host', 'p1', { new_tab: undefined, retry: true })
  })

  it('starts waking a hibernated session as soon as its composer gets focus', async () => {
    const { rerender } = show({ hibernation: 'hibernating' })
    expect(screen.queryByRole('button', { name: '恢复' })).not.toBeInTheDocument()
    fireEvent.focus(screen.getByRole('textbox', { name: '对话输入内容' }))
    expect(api.wake).not.toHaveBeenCalled()
    rerender(<ConsoleSurface hostID="host" client={{} as WorkbenchClient} pane={claude} hibernation="hibernated" compact={false} connected connectionEpoch={0} loading={false} onOpenTerminal={vi.fn()} onNewSession={vi.fn()} onNewTerminal={vi.fn()} onMoved={vi.fn()}/>)
    fireEvent.focus(screen.getByRole('button', { name: '对话里的切到终端' }))
    expect(api.wake).not.toHaveBeenCalled()
    fireEvent.focus(screen.getByRole('textbox', { name: '对话输入内容' }))
    fireEvent.focus(screen.getByRole('textbox', { name: '对话输入内容' }))
    expect(api.wake).toHaveBeenCalledTimes(1)
    expect(api.wake).toHaveBeenCalledWith('host', 'p1', { new_tab: undefined, retry: undefined })
  })

  it('offers a session whose terminal closed while hibernated only a new tab, even with no session open', async () => {
    vi.mocked(api.wake).mockResolvedValueOnce({ state: 'awake', workspace_id: 'w1', tab_id: 't8', pane_id: 'p8' })
    const onClosedGone = vi.fn()
    const { onMoved } = show({ pane: undefined, closed: [closedSession], onClosedGone })
    expect(screen.getByText('「修登录」休眠时终端跟着关掉了，会话记录还在，可以在新标签页恢复。')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '恢复' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '在新标签页恢复' }))
    expect(api.wake).toHaveBeenCalledWith('host', 'p7', { new_tab: true, retry: undefined })
    expect(await screen.findByText('「修登录」正在新标签页恢复…')).toBeInTheDocument()
    await waitFor(() => expect(onMoved).toHaveBeenCalledWith({ workspace_id: 'w1', tab_id: 't8', pane_id: 'p8' }))
    expect(onClosedGone).toHaveBeenCalledWith('p7')
  })

  it('dismisses a session whose terminal closed, and says so when that fails', async () => {
    vi.mocked(api.dismissHibernation).mockRejectedValueOnce(new APIError(500, 'database_error', '无法删除休眠记录，请重试'))
    const onClosedGone = vi.fn()
    show({ closed: [closedSession], onClosedGone })
    fireEvent.click(screen.getByRole('button', { name: '忽略' }))
    expect(api.dismissHibernation).toHaveBeenCalledWith('host', 'p7')
    expect(await screen.findByText('「修登录」无法删除休眠记录，请重试')).toBeInTheDocument()
    expect(onClosedGone).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '忽略' }))
    await waitFor(() => expect(onClosedGone).toHaveBeenCalledWith('p7'))
    expect(api.wake).not.toHaveBeenCalled()
  })
})
