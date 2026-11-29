import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatView } from './ChatView'
import { clearComposerDrafts, readComposerDraft } from '../lib/composerDrafts'
import { api, invalidateAuthentication } from '../lib/api'
import type { ScreenError, WorkbenchClient } from '../lib/workbench'
import type { ContextMenuItem } from './ContextMenu'
import type { ScreenFrame } from '../lib/ansiScreen'
import { formatChatTime } from '../lib/structuredChat'
import { CHAT_COPY_SCHEMA, readChatCopy, writeChatCopy, type ChatOfflineCopy } from '../lib/chatOfflineCopy'
import type { ChatRecord } from '../lib/structuredChatTypes'
import type { Pane, PaneDialog } from '../types'

/**
 * 语音替身：默认「未启用」，只有显式 enable() 的用例才会出现麦克风入口。
 * JSON 事件与 {t:'start'} 帧都不出浏览器，所以这里只需要契约里的 VoiceTransport 形状。
 */
const voiceMock = vi.hoisted(() => {
  const state = {
    capabilities: {
      enabled: false,
      protocol: 'openai-realtime' as const,
      model: '',
      inputSampleRate: 24000,
      outputSampleRate: 24000,
      audioReply: 'off' as const,
      maxSessionSeconds: 0,
    },
    events: [] as Array<(event: unknown) => void>,
    opened: [] as string[],
    closes: [] as string[],
  }
  return {
    state,
    enable() {
      state.capabilities = { ...state.capabilities, enabled: true, model: 'gpt-realtime', maxSessionSeconds: 600 }
    },
    reset() {
      state.capabilities = { ...state.capabilities, enabled: false, model: '', maxSessionSeconds: 0 }
      state.events = []
      state.opened = []
      state.closes = []
    },
    emit(event: unknown) {
      for (const handler of Array.from(state.events)) handler(event)
    },
  }
})

vi.mock('../lib/voiceClient', () => ({
  voiceTransport: {
    capabilities: async () => voiceMock.state.capabilities,
    open: async (input: { output: 'text' | 'audio' }) => {
      voiceMock.state.opened.push(input.output)
      return {
        sampleRate: 24000,
        sendAudio: () => {},
        commit: () => {},
        cancelResponse: () => {},
        close: (reason: string) => { voiceMock.state.closes.push(reason) },
        onEvent: (handler: (event: unknown) => void) => {
          voiceMock.state.events.push(handler)
          return () => { voiceMock.state.events = voiceMock.state.events.filter((item) => item !== handler) }
        },
        onAudio: () => () => {},
      }
    },
  },
}))

// 离线副本的读写换成替身；显示判定等纯函数照用真的。真实 IndexedDB 由浏览器脚本覆盖。
vi.mock('../lib/chatOfflineCopy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/chatOfflineCopy')>()),
  readChatCopy: vi.fn(),
  writeChatCopy: vi.fn(),
}))

vi.mock('../lib/voiceCapture', () => ({
  voiceSupport: () => ({ ok: true }),
  startVoiceCapture: async (options: { sampleRate: number; onFrame: (pcm: ArrayBuffer) => void }) => ({
    sampleRate: options.sampleRate,
    degraded: false,
    stop: () => {},
  }),
  createVoicePlayback: () => ({ push: () => {}, interrupt: () => {}, stop: () => {} }),
}))

function imageFile(name = 'shot.png', type = 'image/png') {
  return new File([new Uint8Array(1)], name, { type })
}

function dropData(files: File[]) {
  return { dataTransfer: { types: ['Files'], items: [], files, dropEffect: 'none' } }
}

const basePane: Pane = {
  pane_id: 'p1', workspace_id: 'w1', tab_id: 't1', terminal_id: 'term1',
  agent_status: 'idle', agent: 'claude', cwd: '/home/user/project', focused: true, revision: 1,
}

const candidatesPage = {
  supported: true,
  agent: 'claude',
  candidates: [
    { id: 'cand-1', agent: 'claude', session_id: 'aaaa1111bbbb', updated_at: '2026-09-13T04:00:00Z' },
    { id: 'cand-2', agent: 'claude', session_id: 'cccc2222dddd', updated_at: '2026-09-12T09:00:00Z' },
  ],
  messages: [],
}

function boundPage(messages: ChatRecord[], extra: Record<string, unknown> = {}) {
  return { supported: true, agent: 'claude', session_id: 'aaaa1111bbbb', binding: 'selected', messages, next_cursor: 'cur-1', ...extra }
}

/** 只返回结构化端点的响应；任何 `pane.read` 之类的调用都会走到兜底分支并被断言抓住。 */
function transcriptServer(handler: (url: string, index: number) => unknown) {
  let index = 0
  const mock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    const body = handler(url, index++)
    if (body instanceof Response) return body
    return new Response(JSON.stringify(body), { status: 200 })
  })
  vi.stubGlobal('fetch', mock)
  return mock
}

function sequence(...pages: unknown[]) {
  return (url: string, index: number) => {
    if (url.includes('/transcript') === false) return { supported: false, reason: 'internal_error', messages: [] }
    return pages[Math.min(index, pages.length - 1)]
  }
}

type ScreenWatch = { paneID: string; onFrame: (frame: ScreenFrame) => void; onError: (error: ScreenError) => void; stopped: boolean }

function createClient() {
  const watches: ScreenWatch[] = []
  return {
    watches,
    call: vi.fn().mockRejectedValue(new Error('Chat 视图不应调用任何 RPC')),
    getHostID: () => 'host',
    watchScreen: vi.fn((paneID: string, _lines: number, handlers: { onFrame: (frame: ScreenFrame) => void; onError: (error: ScreenError) => void }) => {
      const watch = { paneID, ...handlers, stopped: false }
      watches.push(watch)
      return () => { watch.stopped = true }
    }),
    onEpoch: vi.fn(() => () => true),
  } as unknown as WorkbenchClient & { watches: ScreenWatch[] }
}

/** 一帧 Claude 全屏画面：spinner（可选）、输入框和模式行。 */
function claudeScreen(mode: string, { spinner = '', seq = 1 } = {}) {
  const lines = ['● 正在改 calc.py', '', ...(spinner ? [spinner, ''] : []), '─'.repeat(40), '❯ ', '─'.repeat(40), `  ⏵⏵ ${mode} on (shift+tab to cycle)`]
  return { pane_id: 'p1', gen: 1, seq, full: true, lines, total: lines.length } satisfies ScreenFrame
}

function props(overrides: Record<string, unknown> = {}) {
  return {
    hostID: 'host', pane: basePane, connected: true, compact: false,
    client: createClient(),
    submit: vi.fn().mockResolvedValue(undefined),
    onSwitchToTerminal: vi.fn(),
    ...overrides,
  } as Parameters<typeof ChatView>[0]
}

function text(id: string, role: ChatRecord['role'], body: string): ChatRecord {
  return { id, role, blocks: [{ type: 'text', text: body }] }
}

const user = { id: 'user', email: 'user@example.test', role: 'user' as const, display_name: 'User' }

beforeEach(async () => {
  invalidateAuthentication()
  clearComposerDrafts()
  voiceMock.reset()
  localStorage.clear()
  sessionStorage.clear()
  vi.mocked(readChatCopy).mockReset().mockResolvedValue(undefined)
  vi.mocked(writeChatCopy).mockReset().mockResolvedValue(undefined)
  // Composer 的发送事务要求存在 Web 登录会话；结构化取数本身只依赖下面的 fetch 桩件。
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ user, csrf_token: 'csrf', session_id: 'login-session' }))))
  await api.login({ email: 'user@example.test', password: 'test' })
})

afterEach(() => {
  clearComposerDrafts()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('latest-message following', () => {
  function scrollGeometry(log: HTMLElement) {
    const size = { height: 1200, viewport: 400, top: 800 }
    Object.defineProperties(log, {
      scrollHeight: { configurable: true, get: () => size.height },
      clientHeight: { configurable: true, get: () => size.viewport },
      scrollTop: {
        configurable: true, get: () => size.top,
        set: (value: number) => { size.top = Math.max(0, Math.min(value, size.height - size.viewport)) },
      },
    })
    fireEvent.scroll(log)
    return size
  }

  async function openChat() {
    render(<ChatView {...props()}/>)
    fireEvent.click(await screen.findByRole('button', { name: /aaaa1111/ }))
    await screen.findByText('回答中')
    return screen.getByRole('log', { name: '对话记录' })
  }

  it('ignores small bottom gaps and uses separate leave/return thresholds', async () => {
    transcriptServer(sequence(candidatesPage, boundPage([text('a1', 'assistant', '回答中')])))
    const log = await openChat()
    const size = scrollGeometry(log)
    for (const gap of [0, 24, 48, 100, 128]) {
      size.top = 800 - gap
      fireEvent.scroll(log)
      expect(screen.queryByRole('button', { name: '跳到底部' })).not.toBeInTheDocument()
    }
    size.top = 500
    fireEvent.scroll(log)
    expect(screen.getByRole('button', { name: '跳到底部' })).toBeVisible()
    size.top = 710
    fireEvent.scroll(log)
    expect(screen.getByRole('button', { name: '跳到底部' })).toBeVisible()
    size.top = 750
    fireEvent.scroll(log)
    expect(screen.queryByRole('button', { name: '跳到底部' })).not.toBeInTheDocument()
  })

  it('does not resume following a small manual scroll when polling or resizing', async () => {
    transcriptServer(sequence(candidatesPage,
      boundPage([text('a1', 'assistant', '回答中')]),
      boundPage([text('a1', 'assistant', '手动上翻后更新')]),
    ))
    const log = await openChat()
    const size = scrollGeometry(log)
    fireEvent.wheel(log, { deltaY: -48 })
    size.top -= 48
    fireEvent.scroll(log)
    expect(screen.queryByRole('button', { name: '跳到底部' })).not.toBeInTheDocument()
    size.height = 1600
    fireEvent.click(screen.getByRole('button', { name: '刷新会话记录' }))
    await screen.findByText('手动上翻后更新')
    expect(size.top).toBe(752)
    expect(screen.getByRole('button', { name: '跳到底部' })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: '跳到底部' }))
    expect(size.top).toBe(1200)
  })

  it('stops following touch and keyboard navigation before a resize event', async () => {
    transcriptServer(sequence(candidatesPage, boundPage([text('a1', 'assistant', '回答中')])))
    const log = await openChat()
    const size = scrollGeometry(log)
    fireEvent.touchStart(log, { touches: [{ clientY: 200 }] })
    fireEvent.touchMove(log, { touches: [{ clientY: 250 }] })
    size.top = 750
    size.height = 1300
    fireEvent.scroll(log)
    expect(size.top).toBe(750)
    fireEvent.click(screen.getByRole('button', { name: '跳到底部' }))
    fireEvent.keyDown(log, { key: 'PageUp' })
    size.top = 850
    size.viewport = 250
    fireEvent.scroll(log)
    expect(size.top).toBe(850)
  })

  it('preserves upward scrollbar movement even when content geometry is stale', async () => {
    transcriptServer(sequence(candidatesPage, boundPage([text('a1', 'assistant', '回答中')])))
    const log = await openChat()
    const size = scrollGeometry(log)
    size.height = 1600
    size.top = 752
    fireEvent.scroll(log)
    expect(size.top).toBe(752)
    expect(log.dataset.following).toBe('false')
    fireEvent.click(screen.getByRole('button', { name: '跳到底部' }))
    expect(size.top).toBe(1200)
    expect(log.dataset.following).toBe('true')
    fireEvent.scroll(log)
    expect(log.dataset.following).toBe('true')
  })

  it('keeps following when document shrink clamps the scroll position', async () => {
    transcriptServer(sequence(candidatesPage, boundPage([text('a1', 'assistant', '回答中')])))
    const log = await openChat()
    const size = scrollGeometry(log)
    size.height = 1000
    size.top = 600
    fireEvent.scroll(log)
    size.height = 1400
    fireEvent.scroll(log)
    expect(size.top).toBe(1000)
  })

  it('measures pane-status commits without waiting for a transcript poll', async () => {
    transcriptServer(sequence(candidatesPage, boundPage([text('a1', 'assistant', '回答中')])))
    const viewProps = props()
    const view = render(<ChatView {...viewProps}/>)
    fireEvent.click(await screen.findByRole('button', { name: /aaaa1111/ }))
    await screen.findByText('回答中')
    const size = scrollGeometry(screen.getByRole('log', { name: '对话记录' }))
    size.height = 1400
    view.rerender(<ChatView {...viewProps} pane={{ ...basePane, agent_status: 'working' }}/>)
    expect(size.top).toBe(1000)
  })

  it('follows same-ID reply growth without relying on message count', async () => {
    transcriptServer(sequence(candidatesPage,
      boundPage([text('a1', 'assistant', '回答中')]),
      boundPage([text('a1', 'assistant', '回答已经变长')]),
    ))
    const log = await openChat()
    const size = scrollGeometry(log)
    size.height = 1700
    fireEvent.click(screen.getByRole('button', { name: '刷新会话记录' }))
    await screen.findByText('回答已经变长')
    expect(size.top).toBe(1300)
    expect(screen.queryByRole('button', { name: '跳到底部' })).not.toBeInTheDocument()
  })

  it('follows layout resizing but does not pull a historical reader to the bottom', async () => {
    const callbacks = new Set<() => void>()
    vi.stubGlobal('ResizeObserver', class {
      constructor(private callback: () => void) { callbacks.add(callback) }
      observe() {}
      unobserve() {}
      disconnect() { callbacks.delete(this.callback) }
    })
    transcriptServer(sequence(candidatesPage, boundPage([text('a1', 'assistant', '回答中')])))
    const log = await openChat()
    const size = scrollGeometry(log)
    size.viewport = 250
    act(() => { for (const callback of callbacks) callback() })
    expect(size.top).toBe(950)
    expect(screen.queryByRole('button', { name: '跳到底部' })).not.toBeInTheDocument()
    size.top = 400
    fireEvent.scroll(log)
    size.height = 1800
    act(() => { for (const callback of callbacks) callback() })
    expect(size.top).toBe(400)
    fireEvent.click(screen.getByRole('button', { name: '跳到底部' }))
    expect(size.top).toBe(1550)
    expect(screen.queryByRole('button', { name: '跳到底部' })).not.toBeInTheDocument()
  })
})

describe('candidate selection', () => {
  it('lists candidates and never claims one automatically', async () => {
    const client = createClient()
    transcriptServer(sequence(candidatesPage))
    render(<ChatView {...props({ client })}/>)
    expect(await screen.findByText('选择此终端的会话记录')).toBeVisible()
    const buttons = await screen.findAllByRole('button', { name: /aaaa1111|cccc2222/ })
    expect(buttons).toHaveLength(2)
    expect(screen.getByText(/输入会发送到/)).toBeVisible()
    // 从未调用任何 Herdr RPC（包括 pane.read）。
    expect(client.call).not.toHaveBeenCalled()
  })

  it('reads only the selected candidate and shows two rounds in order', async () => {
    const records: ChatRecord[] = [
      text('u1', 'user', '帮我跑测试'),
      { id: 'a1', role: 'assistant', blocks: [{ type: 'text', text: '好的：\n\n**已开始**' }, { type: 'tool-call', call_id: 'call-1', name: 'Bash', input: { command: 'pnpm test', cwd: '/home/user/project' } }] },
      { id: 't1', role: 'tool', blocks: [{ type: 'tool-result', call_id: 'call-1', output: '2 passed', is_error: false }] },
      text('u2', 'user', '再跑一次'),
      text('a2', 'assistant', '第二次也通过了'),
    ]
    const client = createClient()
    const mock = transcriptServer(sequence(candidatesPage, boundPage(records)))
    render(<ChatView {...props({ client })}/>)
    fireEvent.click(await screen.findByRole('button', { name: /aaaa1111/ }))

    await waitFor(() => expect(document.querySelectorAll('.chat-message')).toHaveLength(4))
    const roles = Array.from(document.querySelectorAll('.chat-message')).map((node) => node.getAttribute('data-role'))
    expect(roles).toEqual(['user', 'assistant', 'user', 'assistant'])
    expect(document.querySelectorAll('.chat-turn')).toHaveLength(2)
    expect(document.querySelector('.chat-message-assistant strong')).toHaveTextContent('已开始')
    // 工具调用收进工作组，结果回填到同一行；展开后能看到真实命令与输出。
    fireEvent.click(screen.getByRole('button', { name: /运行 1 条命令/ }))
    const tool = document.querySelector('.chat-action[data-tool="Bash"]')
    expect(tool).toHaveAttribute('data-status', 'done')
    expect(tool?.querySelector('.chat-action-raw')).toHaveTextContent('pnpm test')
    fireEvent.click(within(tool as HTMLElement).getByRole('button', { name: /运行命令/ }))
    expect(tool?.querySelector('.chat-detail-input')).toHaveTextContent('$ pnpm test')
    expect(tool?.querySelector('.chat-output-pre')).toHaveTextContent('2 passed')

    // 第二次请求必须带上被选中的候选，且客户端永不自行拼路径或 cwd。
    const urls = mock.mock.calls.map((call) => String(call[0]))
    expect(urls[0]).toBe('/api/hosts/host/panes/p1/transcript')
    expect(urls[1]).toBe('/api/hosts/host/panes/p1/transcript?session=cand-1')
    expect(urls.every((url) => !url.includes('cwd'))).toBe(true)
    expect(client.call).not.toHaveBeenCalled()
  })

  it('keeps two identical prompts with different record ids', async () => {
    transcriptServer(sequence(candidatesPage, boundPage([text('u1', 'user', '跑测试'), text('u2', 'user', '跑测试')])))
    render(<ChatView {...props()}/>)
    fireEvent.click(await screen.findByRole('button', { name: /aaaa1111/ }))
    await waitFor(() => expect(document.querySelectorAll('.chat-message-user')).toHaveLength(2))
  })

  it('updates a repeated record id in place instead of appending a second copy', async () => {
    transcriptServer(sequence(
      candidatesPage,
      boundPage([text('u1', 'user', '原问题'), text('a1', 'assistant', '回答中…')]),
      boundPage([text('a1', 'assistant', '回答完成')], { next_cursor: 'cur-2' }),
    ))
    render(<ChatView {...props()}/>)
    fireEvent.click(await screen.findByRole('button', { name: /aaaa1111/ }))
    await waitFor(() => expect(screen.getByText('回答中…')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '刷新会话记录' }))
    await waitFor(() => expect(screen.getByText('回答完成')).toBeInTheDocument())
    expect(document.querySelectorAll('.chat-message-assistant')).toHaveLength(1)
    expect(screen.queryByText('回答中…')).toBeNull()
  })

  it('rebuilds the view when the server reports a reset', async () => {
    transcriptServer(sequence(
      candidatesPage,
      boundPage([text('old', 'user', '旧会话内容')]),
      boundPage([text('new', 'user', '轮转后的内容')], { reset: true, previous_cursor: undefined }),
    ))
    render(<ChatView {...props()}/>)
    fireEvent.click(await screen.findByRole('button', { name: /aaaa1111/ }))
    await waitFor(() => expect(screen.getByText('旧会话内容')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '刷新会话记录' }))
    await waitFor(() => expect(screen.getByText('轮转后的内容')).toBeInTheDocument())
    expect(screen.queryByText('旧会话内容')).toBeNull()
  })

  it('returns to the candidate list when the session expires', async () => {
    transcriptServer(sequence(
      candidatesPage,
      boundPage([text('u1', 'user', '问题')]),
      { supported: true, reason: 'session_unavailable', reset: true, messages: [], candidates: [candidatesPage.candidates[1]] },
    ))
    render(<ChatView {...props()}/>)
    fireEvent.click(await screen.findByRole('button', { name: /aaaa1111/ }))
    await waitFor(() => expect(screen.getByText('问题')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '刷新会话记录' }))
    await waitFor(() => expect(screen.getByText('该会话记录已失效')).toBeVisible())
    expect(await screen.findByRole('button', { name: /cccc2222/ })).toBeVisible()
    expect(screen.queryByText('问题')).toBeNull()
  })
})

describe('skill completion', () => {
  it('completes / with the skills of the bound session and asks only with its token', async () => {
    const pages = sequence(candidatesPage, boundPage([text('u1', 'user', '问题')]))
    let transcriptCalls = 0
    const mock = transcriptServer((url) => url.includes('/skills')
      ? { skills: [{ name: 'user-alpha', description: 'Synthetic skill.' }] }
      : pages(url, transcriptCalls++))
    render(<ChatView {...props()}/>)
    const box = screen.getByRole('textbox', { name: '对话输入内容' })
    // 还没对上会话记录：说明原因，不发请求。
    fireEvent.change(box, { target: { value: '/' } })
    expect(screen.getByText(/对上会话记录后才能列出 skill/)).toBeInTheDocument()
    fireEvent.change(box, { target: { value: '' } })

    fireEvent.click(await screen.findByRole('button', { name: /aaaa1111/ }))
    await waitFor(() => expect(screen.getByText('问题')).toBeInTheDocument())
    fireEvent.change(box, { target: { value: '/us' } })
    expect(await screen.findByRole('option', { name: /user-alpha/ })).toBeInTheDocument()
    const skillURLs = mock.mock.calls.map((call) => String(call[0])).filter((url) => url.includes('/skills'))
    expect(skillURLs).toEqual(['/api/hosts/host/panes/p1/skills?session=cand-1'])
  })
})

describe('explicit DSH read source', () => {
  const dshPane: Pane = { ...basePane, agent: '' }
  const dshCandidate = { id: 'cand-dsh', agent: 'dsh' as const, session_id: 'dsh-aaaa1111', updated_at: '2026-09-13T04:00:00Z' }

  function dshServer(handler: (url: string) => unknown) {
    return transcriptServer((url) => handler(url))
  }

  it('offers the DSH source for an unidentified program and never claims a plain shell', async () => {
    const mock = dshServer((url) => (url.includes('source=dsh')
      ? { supported: true, agent: 'dsh', candidates: [], reason: 'no_session_candidates', messages: [] }
      : { supported: false, reason: 'no_agent', messages: [] }))
    render(<ChatView {...props({ pane: dshPane })}/>)

    expect(await screen.findByText('暂不支持结构化会话记录')).toBeVisible()
    expect(screen.getByText(/未识别出这个终端里运行的程序/)).toBeVisible()
    expect(screen.getByText(/输入仍会发送到当前终端/)).toBeVisible()
    expect(screen.queryByText(/普通 Shell/)).toBeNull()

    // 在用户点击之前，客户端从不主动声明读取源，也从不猜 DSH。
    expect(mock.mock.calls.every(([url]) => !String(url).includes('source='))).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: '读取 DSH 会话记录' }))
    await waitFor(() => expect(mock.mock.calls.some(([url]) => String(url) === '/api/hosts/host/panes/p1/transcript?source=dsh')).toBe(true))
    // 只列候选：一个 session 参数都不许出现。
    expect(mock.mock.calls.every(([url]) => !String(url).includes('session='))).toBe(true)
    expect(await screen.findByText(/在 DSH 的会话目录/)).toBeVisible()
  })

  it('requires an explicit candidate click with exactly one DSH candidate and keeps the binding selected', async () => {
    const mock = dshServer((url) => {
      if (!url.includes('source=dsh')) return { supported: false, reason: 'no_agent', messages: [] }
      if (!url.includes('session=')) return { supported: true, agent: 'dsh', candidates: [dshCandidate], messages: [] }
      return { supported: true, agent: 'dsh', session_id: dshCandidate.session_id, binding: 'selected', messages: [text('u1', 'user', 'DSH 里的问题')] }
    })
    render(<ChatView {...props({ pane: dshPane })}/>)
    fireEvent.click(await screen.findByRole('button', { name: '读取 DSH 会话记录' }))
    const candidate = await screen.findByRole('button', { name: /dsh-aaaa/ })
    expect(document.querySelectorAll('.chat-message')).toHaveLength(0)
    expect(mock.mock.calls.every(([url]) => !String(url).includes('session='))).toBe(true)

    fireEvent.click(candidate)
    await screen.findByText('DSH 里的问题')
    const bound = mock.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('session='))
    expect(bound[0]).toBe('/api/hosts/host/panes/p1/transcript?session=cand-dsh&source=dsh')
    // 绑定来源就是用户显式选择，界面不升级、不暗示服务端已自动确认归属。
    expect(screen.getByRole('button', { name: '重新选择会话记录' })).toBeVisible()
    expect(screen.getByText('DSH')).toBeVisible()
    expect(screen.queryByText(/已自动/)).toBeNull()
  })

  it('rebuilds the view on a source switch and keeps the submit target and count unchanged', async () => {
    const submit = vi.fn().mockResolvedValue(undefined)
    const prompt = vi.spyOn(api, 'panePrompt').mockResolvedValue({ delivered: 'sent' })
    const client = createClient()
    let plain = 0
    const mock = dshServer((url) => {
      if (url.includes('source=dsh')) {
        if (url.includes('session=')) return { supported: true, agent: 'dsh', session_id: dshCandidate.session_id, binding: 'selected', previous_cursor: 'dsh-prev', messages: [text('u1', 'user', 'DSH 里的问题')] }
        return { supported: true, agent: 'dsh', candidates: [dshCandidate], messages: [] }
      }
      // 默认读取源先说"没识别出程序"，用户才会看到 DSH 入口；切回来之后按 claude 列候选。
      return plain++ === 0 ? { supported: false, reason: 'no_agent', messages: [] } : candidatesPage
    })
    render(<ChatView {...props({ submit, client, pane: dshPane })}/>)
    fireEvent.click(await screen.findByRole('button', { name: '读取 DSH 会话记录' }))
    fireEvent.click(await screen.findByRole('button', { name: /dsh-aaaa/ }))
    await screen.findByText('DSH 里的问题')
    expect(screen.getByRole('button', { name: '加载更早的记录' })).toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: '恢复默认读取源' }))
    await waitFor(() => expect(screen.queryByText('DSH 里的问题')).toBeNull())
    // 选择 / 游标 / 候选一起重建：不残留上一个读取源的会话与分页锚点。
    expect(screen.queryByRole('button', { name: '加载更早的记录' })).toBeNull()
    expect(await screen.findByRole('button', { name: /aaaa1111/ })).toBeVisible()

    // 切换读取源不发送、不重放任何输入；发送目标仍是这个 pane。
    expect(prompt).not.toHaveBeenCalled()
    const input = screen.getByRole('textbox', { name: '对话输入内容' })
    fireEvent.change(input, { target: { value: '继续' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    // 一次发送 = 两腿，不多不少：正文一腿 + 单独回车一腿，目标固定为这个 pane。
    await waitFor(() => expect(prompt).toHaveBeenCalledTimes(1))
    expect(prompt).toHaveBeenCalledWith('host', 'p1', expect.objectContaining({ text: '继续', submit: true }))
    expect(client.call).not.toHaveBeenCalled()
    expect(mock.mock.calls.every(([url]) => !String(url).includes('agent='))).toBe(true)
  })

  it('drops the DSH source when the pane turns into a recognized agent without touching the draft', async () => {
    const submit = vi.fn().mockResolvedValue(undefined)
    const prompt = vi.spyOn(api, 'panePrompt').mockResolvedValue({ delivered: 'sent' })
    const mock = dshServer((url) => (url.includes('source=dsh')
      ? { supported: true, agent: 'dsh', candidates: [dshCandidate], messages: [] }
      : { supported: false, reason: 'no_agent', messages: [] }))
    const view = render(<ChatView {...props({ submit, pane: { ...basePane, pane_id: 'p1', agent: '' } })}/>)
    fireEvent.click(await screen.findByRole('button', { name: '读取 DSH 会话记录' }))
    await screen.findByRole('button', { name: /dsh-aaaa/ })

    fireEvent.change(screen.getByRole('textbox', { name: '对话输入内容' }), { target: { value: '草稿要保留' } })

    // pane 现在被识别成 claude：服务端会拒绝 source=dsh，客户端必须立刻放弃它。
    const before = mock.mock.calls.length
    view.rerender(<ChatView {...props({ submit, pane: { ...basePane, pane_id: 'p1', agent: 'claude' } })}/>)
    await waitFor(() => expect(mock.mock.calls.slice(before).some(([url]) => String(url) === '/api/hosts/host/panes/p1/transcript')).toBe(true))
    expect(mock.mock.calls.slice(before).every(([url]) => !String(url).includes('source='))).toBe(true)
    expect(screen.queryByText('DSH')).toBeNull()
    expect(screen.queryByRole('button', { name: '恢复默认读取源' })).toBeNull()

    // 草稿与发送目标都不受影响。
    const input = screen.getByRole('textbox', { name: '对话输入内容' })
    expect(input).toHaveValue('草稿要保留')
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(prompt).toHaveBeenCalledTimes(1))
    expect(prompt).toHaveBeenCalledWith('host', 'p1', expect.objectContaining({ text: '草稿要保留', submit: true }))
  })

  it('scopes the remembered source and the send target per pane', async () => {
    const submit = vi.fn().mockResolvedValue(undefined)
    const prompt = vi.spyOn(api, 'panePrompt').mockResolvedValue({ delivered: 'sent' })
    const mock = dshServer((url) => (url.includes('source=dsh')
      ? { supported: true, agent: 'dsh', candidates: [dshCandidate], messages: [] }
      : { supported: false, reason: 'no_agent', messages: [] }))
    const view = render(<ChatView {...props({ submit, pane: { ...basePane, pane_id: 'p1', agent: '' } })}/>)
    fireEvent.click(await screen.findByRole('button', { name: '读取 DSH 会话记录' }))
    await waitFor(() => expect(mock.mock.calls.some(([url]) => String(url) === '/api/hosts/host/panes/p1/transcript?source=dsh')).toBe(true))

    // 另一个 pane 不继承这个选择，也不会把记录读成别人的。
    view.rerender(<ChatView {...props({ submit, pane: { ...basePane, pane_id: 'p2', agent: '' } })}/>)
    await waitFor(() => expect(mock.mock.calls.some(([url]) => String(url) === '/api/hosts/host/panes/p2/transcript')).toBe(true))
    const p2 = mock.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('/panes/p2/'))
    expect(p2.every((url) => !url.includes('source='))).toBe(true)

    // 回到原 pane：这个 pane 上显式选过的读取源仍然生效。
    view.rerender(<ChatView {...props({ submit, pane: { ...basePane, pane_id: 'p1', agent: '' } })}/>)
    await waitFor(() => expect(mock.mock.calls.some(([url]) => String(url) === '/api/hosts/host/panes/p1/transcript?source=dsh')).toBe(true))

    const input = screen.getByRole('textbox', { name: '对话输入内容' })
    fireEvent.change(input, { target: { value: '给 p1 的命令' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    // 两腿都发往 p1：pane 切换既不继承读取源，也不会把回车送到别的终端。
    await waitFor(() => expect(prompt).toHaveBeenCalledTimes(1))
    expect(prompt).toHaveBeenCalledWith('host', 'p1', expect.objectContaining({ text: '给 p1 的命令', submit: true }))
  })
})

describe('degraded states', () => {
  it('explains an unsupported agent and offers to switch back to the terminal', async () => {
    const onSwitchToTerminal = vi.fn()
    transcriptServer(sequence({ supported: false, reason: 'unsupported_agent', messages: [] }))
    render(<ChatView {...props({ onSwitchToTerminal, pane: { ...basePane, agent: 'gemini' } })}/>)
    expect(await screen.findByText('暂不支持结构化会话记录')).toBeVisible()
    expect(screen.getByText(/该终端运行的 gemini/)).toBeVisible()
    fireEvent.click(screen.getAllByRole('button', { name: '切回终端' })[0])
    expect(onSwitchToTerminal).toHaveBeenCalled()
  })

  it('shows the empty candidate hint without inventing a conversation', async () => {
    transcriptServer(sequence({ supported: true, agent: 'claude', reason: 'no_session_candidates', candidates: [], messages: [] }))
    render(<ChatView {...props()}/>)
    expect(await screen.findByText(/尚未找到这个终端的会话记录/)).toBeVisible()
    expect(document.querySelectorAll('.chat-message')).toHaveLength(0)
  })

  it('waits for the session Herdr reported instead of asking to pick an old one', async () => {
    const mock = transcriptServer((url) => url.includes('manual=1') ? candidatesPage : { ...candidatesPage, reason: 'session_pending' })
    render(<ChatView {...props()}/>)
    expect(await screen.findByText('这个会话还没有记录')).toBeVisible()
    expect(screen.getByText(/Herdr 已上报这个终端正在写的会话/)).toBeVisible()
    expect(screen.getByText(/写下第一条记录后自动打开/)).toBeVisible()
    expect(document.querySelectorAll('.chat-candidate')).toHaveLength(0)
    expect(screen.getByRole('textbox', { name: '对话输入内容' })).toBeEnabled()

    fireEvent.click(screen.getByRole('button', { name: '从列表选择会话记录' }))
    await waitFor(() => expect(String(mock.mock.calls.at(-1)?.[0])).toContain('manual=1'))
    expect(await screen.findByRole('button', { name: /aaaa1111/ })).toBeVisible()
    expect(screen.queryByText('这个会话还没有记录')).toBeNull()
  })

  it('offers no manual pick while waiting when there is nothing to pick', async () => {
    transcriptServer(sequence({ supported: true, agent: 'claude', reason: 'session_pending', candidates: [], messages: [] }))
    render(<ChatView {...props()}/>)
    expect(await screen.findByText('这个会话还没有记录')).toBeVisible()
    expect(screen.queryByRole('button', { name: '从列表选择会话记录' })).toBeNull()
  })

  it('reports a read limit instead of pretending the log is empty or corrupt', async () => {
    transcriptServer(sequence({ supported: false, reason: 'read_limit_exceeded', messages: [] }))
    render(<ChatView {...props()}/>)
    expect(await screen.findByText(/超出受限读取上限/)).toBeVisible()
    expect(screen.queryByText(/格式无法识别/)).toBeNull()
    expect(screen.queryByText(/压缩文件/)).toBeNull()
    // 读不下是这次读取的结果，不是"没识别出程序"，因此不提供 DSH 入口。
    expect(screen.queryByRole('button', { name: '读取 DSH 会话记录' })).toBeNull()
  })

  it('says an oversized line was cut short instead of calling it unrecognized', async () => {
    transcriptServer(sequence(candidatesPage,
      { supported: true, agent: 'codex', session_id: 'aaaa1111bbbb', binding: 'selected', truncated: 40, messages: [{ id: 'u1', role: 'user', blocks: [{ type: 'text', text: '问' }] }] }))
    render(<ChatView {...props()}/>)
    fireEvent.click(await screen.findByRole('button', { name: /aaaa1111/ }))
    expect(await screen.findByText('这一行记录过大，部分内容未显示，可在终端查看。')).toBeVisible()
    expect(screen.queryByText(/格式无法识别/)).toBeNull()
  })

  it('keeps the selected session on a read limit and does not call it empty', async () => {
    transcriptServer(sequence(candidatesPage,
      { supported: true, agent: 'claude', session_id: 'aaaa1111bbbb', binding: 'selected', reason: 'read_limit_exceeded', messages: [] }))
    render(<ChatView {...props()}/>)
    fireEvent.click(await screen.findByRole('button', { name: /aaaa1111/ }))
    expect(await screen.findByText(/超出受限读取上限/)).toBeVisible()
    expect(screen.queryByText('这个会话还没有记录')).toBeNull()
  })

  it('offers a retry on the degraded view that reads again', async () => {
    let reads = 0
    transcriptServer((url) => !url.includes('/transcript')
      ? { supported: false, reason: 'internal_error', messages: [] }
      : reads++ === 0 ? { supported: false, reason: 'read_limit_exceeded', messages: [] } : candidatesPage)
    render(<ChatView {...props()}/>)
    expect(await screen.findByText('暂不支持结构化会话记录')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByRole('button', { name: /aaaa1111/ })).toBeVisible()
    expect(screen.queryByText('暂不支持结构化会话记录')).toBeNull()
  })

  it('keeps the conversation through an unreadable read and drops the notice once reads recover', async () => {
    transcriptServer(sequence(
      candidatesPage,
      boundPage([text('u1', 'user', '问题')]),
      { supported: false, reason: 'no_agent', messages: [] },
      boundPage([text('a1', 'assistant', '回答')], { next_cursor: 'cur-2' }),
    ))
    render(<ChatView {...props()}/>)
    fireEvent.click(await screen.findByRole('button', { name: /aaaa1111/ }))
    await waitFor(() => expect(screen.getByText('问题')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '刷新会话记录' }))
    expect(await screen.findByText(/未识别出这个终端里运行的程序/)).toBeVisible()
    expect(screen.getByText('问题')).toBeInTheDocument()
    expect(screen.queryByText('暂不支持结构化会话记录')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '刷新会话记录' }))
    await waitFor(() => expect(screen.getByText('回答')).toBeInTheDocument())
    expect(screen.queryByText(/未识别出这个终端里运行的程序/)).toBeNull()
  })

  it('offers a retry beside the reason when a bound read is refused', async () => {
    transcriptServer(sequence(
      candidatesPage,
      boundPage([text('u1', 'user', '问题')]),
      { supported: false, reason: 'read_denied', messages: [] },
      boundPage([text('a1', 'assistant', '回答')], { next_cursor: 'cur-2' }),
    ))
    render(<ChatView {...props()}/>)
    fireEvent.click(await screen.findByRole('button', { name: /aaaa1111/ }))
    await waitFor(() => expect(screen.getByText('问题')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '刷新会话记录' }))
    expect(await screen.findByText(/读取会话记录被拒绝/)).toBeVisible()
    expect(screen.getByText('问题')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(screen.getByText('回答')).toBeInTheDocument())
    expect(screen.queryByText(/读取会话记录被拒绝/)).toBeNull()
  })

  it('keeps a note where the earlier button was once an earlier page hits the read limit, through forward polls', async () => {
    transcriptServer((url) => {
      if (!url.includes('/transcript')) return { supported: false, reason: 'internal_error', messages: [] }
      if (!url.includes('session=')) return candidatesPage
      if (url.includes('before=')) return { supported: false, reason: 'read_limit_exceeded', messages: [] }
      if (url.includes('cursor=')) return boundPage([text('a2', 'assistant', '新的回答')], { next_cursor: 'cur-2' })
      return boundPage([text('u1', 'user', '问题'), text('a1', 'assistant', '回答')], { previous_cursor: 'prev-1' })
    })
    render(<ChatView {...props()}/>)
    fireEvent.click(await screen.findByRole('button', { name: /aaaa1111/ }))
    fireEvent.click(await screen.findByRole('button', { name: '加载更早的记录' }))
    expect(await screen.findByText('更早的记录里有一行过大，无法继续往前加载。')).toBeVisible()
    expect(screen.queryByRole('button', { name: '加载更早的记录' })).toBeNull()
    expect(screen.getByText('问题')).toBeInTheDocument()
    expect(screen.queryByText('暂不支持结构化会话记录')).toBeNull()
    // 新到的助手正文可能按词拆开淡入，按记录查文字。
    await waitFor(() => expect(document.querySelector('.chat-assistant-text[data-record-id="a2"]')).toHaveTextContent('新的回答'), { timeout: 3000 })
    expect(screen.getByText('更早的记录里有一行过大，无法继续往前加载。')).toBeVisible()
    expect(screen.queryByRole('button', { name: '加载更早的记录' })).toBeNull()
  })

  it('reports a transport failure with a retry action', async () => {
    transcriptServer(() => new Response(JSON.stringify({ error: '网关错误' }), { status: 502 }))
    render(<ChatView {...props()}/>)
    expect(await screen.findByText('读取会话记录失败')).toBeVisible()
    expect(screen.getByRole('button', { name: '重试' })).toBeVisible()
  })

  it('keeps the conversation on screen when a later read fails', async () => {
    transcriptServer(sequence(
      candidatesPage,
      boundPage([text('u1', 'user', '问题'), text('a1', 'assistant', '回答')]),
      new Response(JSON.stringify({ error: '网关错误' }), { status: 502 }),
      boundPage([text('a2', 'assistant', '新的回答')], { next_cursor: 'cur-2' }),
    ))
    const onSwitchToTerminal = vi.fn()
    render(<ChatView {...props({ variant: 'console', onSwitchToTerminal })}/>)
    fireEvent.click(await screen.findByRole('button', { name: /aaaa1111/ }))
    await waitFor(() => expect(screen.getByText('回答')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '刷新会话记录' }))
    const line = await screen.findByRole('alert', { name: '读取会话记录失败' })
    expect(line).toHaveTextContent('网关错误')
    expect(screen.getByText('问题')).toBeVisible()
    expect(screen.getByText('回答')).toBeVisible()
    expect(screen.queryByText('读取会话记录失败')).toBeNull()
    fireEvent.click(within(line).getByRole('button', { name: '打开终端' }))
    expect(onSwitchToTerminal).toHaveBeenCalledTimes(1)
    fireEvent.click(within(line).getByRole('button', { name: '重试' }))
    await waitFor(() => expect(document.querySelector('.chat-assistant-text[data-record-id="a2"]')).toHaveTextContent('新的回答'))
    expect(screen.queryByRole('alert', { name: '读取会话记录失败' })).toBeNull()
    expect(screen.getByText('问题')).toBeInTheDocument()
  })

  it('treats a 401 as a login problem rather than an empty conversation', async () => {
    transcriptServer(() => new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 }))
    render(<ChatView {...props()}/>)
    expect(await screen.findByText('登录状态已失效，请重新登录后查看')).toBeVisible()
  })

  it('pauses reading and sending while the host is disconnected', async () => {
    transcriptServer(sequence(candidatesPage))
    render(<ChatView {...props({ connected: false })}/>)
    expect(screen.getByRole('alert')).toHaveTextContent('主机未连接')
    expect(screen.getByRole('button', { name: '发送' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '显示终端' })).toBeVisible()
  })

  it('leaves only the transcript operable while read-only', async () => {
    transcriptServer(sequence(candidatesPage))
    const view = render(<ChatView {...props({ connected: false })}/>)
    expect(document.querySelector('.chat-view [inert]')).toBeNull()
    view.rerender(<ChatView {...props({ connected: false, readOnly: true })}/>)
    expect(screen.getByRole('button', { name: '刷新会话记录' }).closest('[inert]')).not.toBeNull()
    expect(screen.getByRole('button', { name: '发送' }).closest('[inert]')).not.toBeNull()
    expect(screen.getByRole('log', { name: '对话记录' }).closest('[inert]')).toBeNull()
  })
})

describe('sending', () => {
  it('sends once through the existing submit prop without adding an optimistic bubble', async () => {
    const submit = vi.fn().mockResolvedValue(undefined)
    const prompt = vi.spyOn(api, 'panePrompt').mockResolvedValue({ delivered: 'sent' })
    transcriptServer(sequence(candidatesPage, boundPage([text('u1', 'user', '盘上的问题')])))
    render(<ChatView {...props({ submit })}/>)
    fireEvent.click(await screen.findByRole('button', { name: /aaaa1111/ }))
    await waitFor(() => expect(screen.getByText('盘上的问题')).toBeInTheDocument())
    const before = document.querySelectorAll('.chat-message-user').length

    const input = screen.getByRole('textbox', { name: '对话输入内容' })
    fireEvent.change(input, { target: { value: '继续' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    // 一次逻辑发送只有两腿：正文（不带键）与单独一次回车；正文里绝不含隐式回车。
    await waitFor(() => expect(prompt).toHaveBeenCalledTimes(1))
    expect(prompt).toHaveBeenCalledWith('host', 'p1', expect.objectContaining({ text: '继续', submit: true }))
    // 不追加乐观气泡：盘上的权威记录到了才显示。
    expect(document.querySelectorAll('.chat-message-user')).toHaveLength(before)
  })

  it('never sends two copies for a repeated Enter keydown', async () => {
    const submit = vi.fn().mockResolvedValue(undefined)
    transcriptServer(sequence(candidatesPage))
    render(<ChatView {...props({ submit })}/>)
    await screen.findByText('选择此终端的会话记录')
    const input = screen.getByRole('textbox', { name: '对话输入内容' })
    fireEvent.change(input, { target: { value: '命令' } })
    fireEvent.keyDown(input, { key: 'Enter', repeat: true })
    expect(submit).not.toHaveBeenCalled()
  })
})

describe('media and voice wiring', () => {
  function mediaServer(handler: (url: string) => unknown) {
    return transcriptServer((url) => (url.includes('paste-image') ? handler(url) : candidatesPage))
  }

  it('stages a dropped image with inject=false and sends text plus reference in one submission', async () => {
    const submit = vi.fn().mockResolvedValue(undefined)
    const prompt = vi.spyOn(api, 'panePrompt').mockResolvedValue({ delivered: 'sent' })
    const mock = mediaServer(() => ({ ok: true, path: '/remote/shot.png', injected: false }))
    const client = createClient()
    render(<ChatView {...props({ client, submit })}/>)
    await screen.findByText('选择此终端的会话记录')

    const wrapper = document.querySelector('.chat-media-composer') as HTMLElement
    fireEvent.drop(wrapper, dropData([imageFile('shot.png')]))
    // stage-only：上传 URL 必须带 inject=false，且拖拽本身绝不提交、绝不碰终端。
    await waitFor(() => expect(mock.mock.calls.some(([url]) => String(url).includes('paste-image?inject=false'))).toBe(true))
    expect(mock.mock.calls.every(([url]) => !String(url).includes('inject=true'))).toBe(true)
    expect(prompt).not.toHaveBeenCalled()
    expect(client.call).not.toHaveBeenCalled()
    await screen.findByText('已就绪')
    expect(readComposerDraft('host', 'p1')).toBe('')

    const input = screen.getByRole('textbox', { name: '对话输入内容' })
    fireEvent.change(input, { target: { value: '看这张图' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    // 正文与图片引用合成为第一腿的正文，回车仍单独走第二腿。
    await waitFor(() => expect(prompt).toHaveBeenCalledTimes(1))
    expect(prompt).toHaveBeenCalledWith('host', 'p1', expect.objectContaining({ text: '看这张图\n/remote/shot.png', submit: true }))
    expect(client.call).not.toHaveBeenCalled()
  })

  it('sends an image-only message: the reference line is the whole submission', async () => {
    const submit = vi.fn().mockResolvedValue(undefined)
    const prompt = vi.spyOn(api, 'panePrompt').mockResolvedValue({ delivered: 'sent' })
    mediaServer(() => ({ ok: true, path: '/remote/only.png', injected: false }))
    render(<ChatView {...props({ submit })}/>)
    await screen.findByText('选择此终端的会话记录')

    fireEvent.drop(document.querySelector('.chat-media-composer') as HTMLElement, dropData([imageFile('only.png')]))
    await screen.findByText('已就绪')
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    // 没有正文时第一腿只送引用行，第二腿照旧只送一次回车。
    await waitFor(() => expect(prompt).toHaveBeenCalledTimes(1))
    expect(prompt).toHaveBeenCalledWith('host', 'p1', expect.objectContaining({ text: '/remote/only.png', submit: true }))
  })

  it('appends the final voice transcript to the draft and never sends it', async () => {
    const submit = vi.fn().mockResolvedValue(undefined)
    transcriptServer(sequence(candidatesPage))
    voiceMock.enable()
    render(<ChatView {...props({ submit })}/>)
    await screen.findByText('选择此终端的会话记录')

    fireEvent.click(await screen.findByRole('button', { name: '开始语音输入' }))
    await waitFor(() => expect(voiceMock.state.events).toHaveLength(1))
    act(() => voiceMock.emit({ t: 'ready', protocol: 'openai-realtime', model: 'gpt-realtime', inputSampleRate: 24000, outputSampleRate: 24000, audioReply: false }))
    // 非最终结果只做内联显示，绝不写草稿。
    act(() => voiceMock.emit({ t: 'partial', text: '帮我看看' }))
    expect(readComposerDraft('host', 'p1')).toBe('')

    act(() => voiceMock.emit({ t: 'transcript', text: '帮我看看日志', final: true }))
    await waitFor(() => expect(screen.getByRole('textbox', { name: '对话输入内容' })).toHaveValue('帮我看看日志'))
    // 语音没有任何发送路径：草稿写好了，但一次都没提交。
    expect(submit).not.toHaveBeenCalled()
  })

  it('shows the voice assistant answer separately and never writes it to the draft or terminal', async () => {
    const submit = vi.fn().mockResolvedValue(undefined)
    transcriptServer(sequence(candidatesPage))
    voiceMock.enable()
    render(<ChatView {...props({ submit })}/>)
    await screen.findByText('选择此终端的会话记录')

    fireEvent.click(await screen.findByRole('button', { name: '开始语音输入' }))
    await waitFor(() => expect(voiceMock.state.events).toHaveLength(1))
    act(() => voiceMock.emit({ t: 'ready', protocol: 'openai-realtime', model: 'gpt-realtime', inputSampleRate: 24000, outputSampleRate: 24000, audioReply: false }))
    act(() => voiceMock.emit({ t: 'assistantText', text: '我建议先看报错', final: false }))
    act(() => voiceMock.emit({ t: 'assistantText', text: '我建议先看报错行', final: true }))

    expect(await screen.findByText('我建议先看报错行')).toBeVisible()
    expect(screen.getByText('语音助手（非终端 Agent）')).toBeVisible()
    expect(screen.getByRole('textbox', { name: '对话输入内容' })).toHaveValue('')
    expect(readComposerDraft('host', 'p1')).toBe('')
    expect(submit).not.toHaveBeenCalled()
  })
})

describe('verified binding and turn folding', () => {
  const work: ChatRecord[] = [
    { ...text('u1', 'user', '补测试'), at: '2026-10-01T08:00:00Z' },
    text('a1', 'assistant', '先看看'),
    { id: 'a2', role: 'assistant', blocks: [{ type: 'tool-call', call_id: 'call-1', name: 'Bash', input: { command: 'ls' } }] },
    { id: 't1', role: 'tool', blocks: [{ type: 'tool-result', call_id: 'call-1', output: 'a.go', is_error: false }] },
    { ...text('q1', 'user', '顺便看 README'), queued: true },
    { ...text('a3', 'assistant', '已补齐'), at: '2026-10-01T08:00:42Z' },
  ]

  it('opens the Herdr-verified session without a candidate click', async () => {
    const mock = transcriptServer(sequence(boundPage(work, { binding: 'verified', session: 'cand-1', candidates: candidatesPage.candidates })))
    render(<ChatView {...props()}/>)
    expect(await screen.findByText('已确认')).toBeVisible()
    expect(screen.getByText('已补齐')).toBeVisible()
    expect(screen.queryByText('选择此终端的会话记录')).toBeNull()
    await waitFor(() => expect(mock.mock.calls.length).toBeGreaterThan(1), { timeout: 3000 })
    expect(String(mock.mock.calls[1][0])).toContain('session=cand-1')

    fireEvent.click(screen.getByRole('button', { name: '重新选择会话记录' }))
    await waitFor(() => expect(String(mock.mock.calls.at(-1)?.[0])).toContain('manual=1'))
  })

  it('folds the intermediate steps of a finished turn into one expandable line', async () => {
    const timed = work.map((record) => record.id === 'q1' ? { ...record, at: '2026-10-01T08:00:30Z' } : record)
    transcriptServer(sequence(candidatesPage, boundPage(timed)))
    render(<ChatView {...props()}/>)
    fireEvent.click(await screen.findByRole('button', { name: /aaaa1111/ }))
    const fold = await screen.findByRole('button', { name: '已工作 30 秒 · 运行 1 条命令' })
    expect(fold).toHaveAttribute('aria-expanded', 'false')
    const ids = () => Array.from(document.querySelectorAll('.chat-message')).map((node) => node.getAttribute('data-record-id'))
    expect(ids()).toEqual(['u1', 'q1', 'a3'])
    expect(screen.getByText('工作中插入')).toBeVisible()
    expect(screen.queryByText('先看看')).toBeNull()

    fireEvent.click(fold)
    expect(fold).toHaveAttribute('aria-expanded', 'true')
    // 中间文字与工具调用按原顺序出现在工作组里，最终回复与插入的消息仍在外面。
    const body = document.querySelector('.chat-work-body') as HTMLElement
    expect(within(body).getByText('先看看')).toBeVisible()
    expect(body.querySelector('.chat-action[data-tool="Bash"]')).not.toBeNull()
    expect(ids()).toEqual(['u1', 'q1', 'a3'])
  })

  it('keeps the newest steps of a working turn open with a live timer', async () => {
    const live: ChatRecord[] = [
      ...work.slice(0, 4),
      { id: 'a4', role: 'assistant', blocks: [{ type: 'tool-call', call_id: 'call-2', name: 'Read', input: { file_path: '/srv/app/README.md' } }] },
    ]
    transcriptServer(sequence(candidatesPage, boundPage(live)))
    render(<ChatView {...props({ pane: { ...basePane, agent_status: 'working' } })}/>)
    fireEvent.click(await screen.findByRole('button', { name: /aaaa1111/ }))
    // 最新正文之后的动作不收起：还在跑的那一步显示运行中。
    expect(await screen.findByText('先看看')).toBeVisible()
    const group = screen.getByRole('region', { name: '正在进行的工作' })
    expect(group).toHaveTextContent('正在工作…')
    expect(within(group).getByRole('button', { name: /读取 README.md（运行中）/ })).toBeVisible()
    expect(within(group).getByRole('button', { name: /运行命令（已完成）/ })).toBeVisible()
    expect(group.querySelector('.chat-work-timer')).not.toBeNull()
  })

  it('shows a waiting state instead of a spinner while the agent is blocked', async () => {
    transcriptServer(sequence(candidatesPage, boundPage(work.slice(0, 4))))
    // blocked 的 Claude pane 会读对话框；不让它占掉会话记录的请求序号。
    vi.spyOn(api, 'paneDialog').mockResolvedValue({ dialog: null })
    render(<ChatView {...props({ pane: { ...basePane, agent_status: 'blocked' } })}/>)
    fireEvent.click(await screen.findByRole('button', { name: /aaaa1111/ }))
    await screen.findByText('先看看')
    expect(screen.getByRole('region', { name: '正在进行的工作' })).toHaveTextContent('等待处理…')
  })
})

describe('hibernation marks', () => {
  it('shows a hibernation /exit as a divider without touching the transcript', async () => {
    const records: ChatRecord[] = [
      { ...text('u1', 'user', '补测试'), at: '2026-10-01T08:00:00Z' },
      { ...text('a1', 'assistant', '已补齐'), at: '2026-10-01T08:00:40Z' },
      { ...text('x1', 'user', '/exit'), at: '2026-10-01T09:00:00Z' },
      { ...text('s1', 'system', 'Catch you later!'), at: '2026-10-01T09:00:00Z' },
      { ...text('u2', 'user', '继续'), at: '2026-10-01T10:00:00Z' },
    ]
    const events = [{ kind: 'hibernated', at: '2026-10-01T09:00:03Z' }, { kind: 'resumed', at: '2026-10-01T09:59:50Z' }]
    const mock = transcriptServer((url) => url.includes('/hibernations') ? { events } : boundPage(records, { binding: 'verified', session: 'cand-1' }))
    render(<ChatView {...props()}/>)
    expect(await screen.findByText(`已休眠 · ${formatChatTime('2026-10-01T09:00:03Z')}`)).toBeVisible()
    expect(screen.getByText(`已恢复 · ${formatChatTime('2026-10-01T09:59:50Z')}`)).toBeVisible()
    expect(screen.queryByText('/exit')).toBeNull()
    expect(screen.queryByText('Catch you later!')).toBeNull()
    expect(mock.mock.calls.map(([url]) => String(url))).toContain('/api/hosts/host/sessions/aaaa1111bbbb/hibernations')
  })

  it('asks for no hibernation times when the session never exited', async () => {
    const mock = transcriptServer(sequence(boundPage([text('u1', 'user', '补测试')], { binding: 'verified', session: 'cand-1' })))
    render(<ChatView {...props()}/>)
    expect(await screen.findByText('补测试')).toBeVisible()
    expect(mock.mock.calls.some(([url]) => String(url).includes('/hibernations'))).toBe(false)
  })
})

describe('console variant', () => {
  it('renders the centered console layout and opens the pane terminal', async () => {
    const onSwitchToTerminal = vi.fn()
    transcriptServer(sequence(boundPage([text('u1', 'user', '问'), text('a1', 'assistant', '答')], { binding: 'verified', session: 'cand-1' })))
    render(<ChatView {...props({ onSwitchToTerminal, variant: 'console' })}/>)
    await screen.findByText('答')
    const view = screen.getByRole('region', { name: '对话视图' })
    expect(view).toHaveAttribute('data-variant', 'console')
    expect(view.querySelector('.chat-log > .chat-column')).not.toBeNull()
    // 已绑定时不再重复「回答来自会话记录」的说明。
    expect(screen.queryByRole('note')).toBeNull()
    expect(screen.getByRole('button', { name: '打开终端' })).toHaveAttribute('data-tooltip', '在这里打开终端（任务不中断）')
    fireEvent.click(screen.getByRole('button', { name: '打开终端' }))
    expect(onSwitchToTerminal).toHaveBeenCalledTimes(1)
  })

  it('hands the session-record actions to the workbench header instead of drawing its own row', async () => {
    const mock = transcriptServer(sequence(boundPage([text('a1', 'assistant', '答')], { binding: 'verified', session: 'cand-1', candidates: candidatesPage.candidates })))
    // 工作台标题栏的替身：可点的菜单项画成按钮，不可点的那项连同提示（已确认、DSH）画成文字。
    const renderHeader = (items: ContextMenuItem[]) => <header data-testid="session-header">{items.map((item) => item.disabled
      ? <span key={item.id}>{item.label}{item.hint && <small>{item.hint}</small>}</span>
      : <button key={item.id} type="button" onClick={item.onSelect}>{item.label}</button>)}</header>
    render(<ChatView {...props({ variant: 'console', renderHeader })}/>)
    await screen.findByText('答')
    const header = screen.getByTestId('session-header')
    expect(within(header).getByText('已确认')).toBeVisible()
    expect(document.querySelector('.chat-head-bar')).toBeNull()
    expect(screen.queryByRole('button', { name: '显示终端' })).toBeNull()
    fireEvent.click(within(header).getByRole('button', { name: '重新选择会话记录' }))
    await waitFor(() => expect(String(mock.mock.calls.at(-1)?.[0])).toContain('manual=1'))
  })

  it('shows only the waiting state while the reported session has no records yet', async () => {
    transcriptServer(sequence({ supported: true, agent: 'claude', reason: 'session_pending', candidates: [], messages: [] }))
    render(<ChatView {...props({ variant: 'console' })}/>)
    expect(await screen.findByText('这个会话还没有记录')).toBeVisible()
    expect(screen.queryByRole('note')).toBeNull()
  })

  it('defaults to the pane variant, without the status bar or cards for panes other than Claude', async () => {
    transcriptServer(sequence(candidatesPage))
    const client = createClient()
    const dialog = vi.spyOn(api, 'paneDialog')
    render(<ChatView {...props({ client, pane: { ...basePane, agent: 'codex', agent_status: 'blocked' } })}/>)
    await screen.findByText('选择此终端的会话记录')
    expect(screen.getByRole('region', { name: '对话视图' })).toHaveAttribute('data-variant', 'pane')
    expect(screen.getByRole('button', { name: '显示终端' })).toBeVisible()
    expect(client.watchScreen).not.toHaveBeenCalled()
    expect(dialog).not.toHaveBeenCalled()
    expect(document.querySelector('.console-status')).toBeNull()
  })
})

describe('console status bar and interaction cards', () => {
  const ask: ChatRecord = { id: 'ask', role: 'assistant', blocks: [{ type: 'tool-call', call_id: 'call-ask', name: 'AskUserQuestion', input: { questions: [{ header: '测试框架', multiSelect: false, question: '测试框架用 pytest 还是 unittest？', options: [{ label: 'pytest', description: '使用 pytest' }, { label: 'unittest', description: '使用 unittest' }] }] } }] }
  const question: PaneDialog = { fingerprint: 'fp-q', kind: 'question', title: '测试框架用 pytest 还是 unittest？', lines: [], options: ['pytest', 'unittest', 'Type something.', 'Chat about this'].map((label, index) => ({ index: index + 1, label, selected: index === 0 })), free_index: 3, chat_index: 4 }
  const verified = (messages: ChatRecord[]) => boundPage(messages, { binding: 'verified', session: 'cand-1' })

  function setVisibility(state: DocumentVisibilityState) {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
    document.dispatchEvent(new Event('visibilitychange'))
  }

  afterEach(() => setVisibility('visible'))

  /** 渲染 console 变体，等第一条记录出来；返回假 client 与它的 `call`。 */
  async function renderConsole(messages: ChatRecord[], pane: Partial<Pane> = {}) {
    transcriptServer(sequence(verified(messages)))
    const client = createClient()
    const call = vi.mocked(client.call).mockResolvedValue({})
    render(<ChatView {...props({ client, variant: 'console', pane: { ...basePane, ...pane } })}/>)
    await screen.findByText((messages[0].blocks[0] as { text: string }).text)
    return { client, call }
  }

  it('shows the working status, the mode and the live screen above the input', async () => {
    const { client } = await renderConsole([text('u1', 'user', '改一下')], { agent_status: 'working' })
    expect(client.watchScreen).toHaveBeenCalledTimes(1)
    act(() => client.watches[0].onFrame(claudeScreen('bypass permissions', { spinner: '✻ Wibbling… (15s · ↓ 1.2k tokens)' })))
    // 计时立刻显示；动词按状态文案的节奏（至少停留 1 秒）替换掉「正在运行…」。
    expect(screen.getByText('15 秒')).toBeInTheDocument()
    expect(await screen.findByText('Wibbling…', {}, { timeout: 2000 })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /当前模式：免授权/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /实时画面/ })).toHaveTextContent('● 正在改 calc.py')
    // 状态栏在输入框上方，输入框照常可用。
    const compose = document.querySelector('.chat-compose')!
    expect(compose.querySelector('.console-status')).not.toBeNull()
    expect(screen.getByRole('textbox', { name: '对话输入内容' })).toBeVisible()
  })

  it('shows the mode recorded before hibernation instead of the default the leftover input box reads as', async () => {
    transcriptServer((url) => url.includes('/hibernations') ? { events: [] } : verified([text('u1', 'user', '改一下')]))
    const client = createClient()
    const view = render(<ChatView {...props({ client, variant: 'console', hibernation: 'hibernated', hibernationMode: 'acceptEdits' })}/>)
    await screen.findByText('改一下')
    const lines = ['● 正在改 calc.py', '', '─'.repeat(40), '❯ ', '─'.repeat(40), '  ? for shortcuts']
    act(() => client.watches[0].onFrame({ pane_id: 'p1', gen: 1, seq: 1, full: true, lines, total: lines.length }))
    expect(screen.getByRole('button', { name: /当前模式：接受编辑/ })).toBeInTheDocument()
    // 状态栏不认的模式（don't ask）不显示胶囊，也不显示「默认」。
    view.rerender(<ChatView {...props({ client, variant: 'console', hibernation: 'hibernated', hibernationMode: null })}/>)
    expect(screen.queryByRole('button', { name: /当前模式/ })).toBeNull()
    view.rerender(<ChatView {...props({ client, variant: 'console' })}/>)
    expect(screen.getByRole('button', { name: /当前模式：默认/ })).toBeInTheDocument()
  })

  it('only shows the mode while hibernated: clicking it sends nothing to the shell', async () => {
    transcriptServer((url) => url.includes('/hibernations') ? { events: [] } : verified([text('u1', 'user', '切模式')]))
    const client = createClient()
    const call = vi.mocked(client.call).mockResolvedValue({})
    render(<ChatView {...props({ client, variant: 'console', hibernation: 'hibernated', hibernationMode: 'bypass' })}/>)
    await screen.findByText('切模式')
    act(() => client.watches[0].onFrame(claudeScreen('bypass permissions')))
    const capsule = screen.getByRole('button', { name: /当前模式：免授权/ })
    expect(capsule).toBeDisabled()
    expect(capsule).toHaveAttribute('data-tooltip', '已休眠，唤醒后才能切换模式')
    fireEvent.click(capsule)
    expect(call).not.toHaveBeenCalledWith('pane.send_keys', expect.anything())
  })

  it('reads the screen only for a visible Claude pane', async () => {
    transcriptServer(sequence(verified([text('u1', 'user', '问')])))
    const client = createClient()
    const view = render(<ChatView {...props({ client, variant: 'console', pane: { ...basePane, agent: 'codex' } })}/>)
    await screen.findByText('问')
    expect(client.watchScreen).not.toHaveBeenCalled()
    view.rerender(<ChatView {...props({ client, variant: 'console' })}/>)
    expect(client.watchScreen).toHaveBeenCalledTimes(1)
    act(() => setVisibility('hidden'))
    expect(client.watches[0].stopped).toBe(true)
  })

  it('replaces the input with a question card and brings it back with the draft when the card folds', async () => {
    transcriptServer(sequence(verified([text('u1', 'user', '问我一个问题'), ask])))
    vi.spyOn(api, 'paneDialog').mockResolvedValue({ dialog: question })
    render(<ChatView {...props({ variant: 'console' })}/>)
    await screen.findByText('问我一个问题')
    fireEvent.change(screen.getByRole('textbox', { name: '对话输入内容' }), { target: { value: '没发出去的草稿' } })
    const card = await screen.findByRole('group', { name: 'Claude 在问：测试框架用 pytest 还是 unittest？' })
    expect(document.querySelector('.chat-console-controls[data-dock]')).toBeNull()
    expect(card).toHaveTextContent('使用 unittest')
    expect(screen.queryByRole('textbox', { name: '对话输入内容' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '收起卡片' }))
    expect(screen.getByRole('button', { name: /^展开卡片/ })).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: '对话输入内容' })).toHaveValue('没发出去的草稿')
    // 没有展开的卡片时，空闲状态栏停到输入区的工具行里。
    expect(document.querySelector('.chat-console-controls[data-dock] > .console-status[data-state="idle"]')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /^展开卡片/ }))
    expect(screen.queryByRole('textbox', { name: '对话输入内容' })).toBeNull()
    expect(readComposerDraft('host', 'p1')).toBe('没发出去的草稿')
  })

  it('locks the mode pill while a card is up, folded or not', async () => {
    vi.spyOn(api, 'paneDialog').mockResolvedValue({ dialog: question })
    const { client, call } = await renderConsole([text('u1', 'user', '问我一个问题'), ask])
    act(() => client.watches[0].onFrame(claudeScreen('bypass permissions')))
    await screen.findByRole('group', { name: /Claude 在问/ })
    expect(screen.getByRole('button', { name: /当前模式：免授权/ })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '收起卡片' }))
    expect(screen.getByRole('button', { name: /当前模式：免授权/ })).toBeDisabled()
    expect(call).not.toHaveBeenCalled()
  })

  it('opens the pane terminal from a multi-select question', async () => {
    const multi: ChatRecord = { ...ask, blocks: [{ type: 'tool-call', call_id: 'call-multi', name: 'AskUserQuestion', input: { questions: [{ question: '选哪些？', multiSelect: true, options: [{ label: 'a' }, { label: 'b' }] }] } }] }
    transcriptServer(sequence(verified([multi])))
    vi.spyOn(api, 'paneDialog').mockResolvedValue({ dialog: null })
    const onSwitchToTerminal = vi.fn()
    render(<ChatView {...props({ variant: 'console', onSwitchToTerminal })}/>)
    const card = await screen.findByRole('group', { name: 'Claude 在等你回答多选题' })
    expect(card).toHaveTextContent('这道题可以多选')
    fireEvent.click(within(card).getByRole('button', { name: '打开终端' }))
    expect(onSwitchToTerminal).toHaveBeenCalledTimes(1)
  })

  describe('in the Shell chat view', () => {
    it('replaces the input with the same question card as the Web UI', async () => {
      // 收起状态按这次提问记在模块里：换一个调用编号，不受前面收起过的卡片影响。
      const shellAsk: ChatRecord = { ...ask, blocks: [{ ...(ask.blocks[0] as Extract<ChatRecord['blocks'][number], { type: 'tool-call' }>), call_id: 'call-ask-shell' }] }
      transcriptServer(sequence(verified([text('u1', 'user', '问我一个问题'), shellAsk])))
      vi.spyOn(api, 'paneDialog').mockResolvedValue({ dialog: question })
      const client = createClient()
      render(<ChatView {...props({ client })}/>)
      await screen.findByText('问我一个问题')
      expect(screen.getByRole('region', { name: '对话视图' })).toHaveAttribute('data-variant', 'pane')
      const card = await screen.findByRole('group', { name: 'Claude 在问：测试框架用 pytest 还是 unittest？' })
      // 选项说明取对话记录，和 Web UI 一样。
      expect(card).toHaveTextContent('使用 unittest')
      await waitFor(() => expect(screen.queryByRole('textbox', { name: '对话输入内容' })).toBeNull())
      expect(document.querySelector('.chat-compose .console-status')).not.toBeNull()
      expect(client.watchScreen).toHaveBeenCalledTimes(1)
    })

    it('switches back to the terminal from a multi-select question', async () => {
      const multi: ChatRecord = { ...ask, blocks: [{ type: 'tool-call', call_id: 'call-multi', name: 'AskUserQuestion', input: { questions: [{ question: '选哪些？', multiSelect: true, options: [{ label: 'a' }, { label: 'b' }] }] } }] }
      transcriptServer(sequence(verified([multi])))
      vi.spyOn(api, 'paneDialog').mockResolvedValue({ dialog: null })
      const onSwitchToTerminal = vi.fn()
      render(<ChatView {...props({ onSwitchToTerminal })}/>)
      const card = await screen.findByRole('group', { name: 'Claude 在等你回答多选题' })
      expect(card).toHaveTextContent('需要到终端里勾选后提交')
      expect(card).not.toHaveTextContent('Shell')
      fireEvent.click(within(card).getByRole('button', { name: '切回终端' }))
      expect(onSwitchToTerminal).toHaveBeenCalledTimes(1)
    })

    it('only shows the mode while hibernated: clicking it sends nothing to the shell', async () => {
      transcriptServer((url) => url.includes('/hibernations') ? { events: [] } : verified([text('u1', 'user', '切模式')]))
      const client = createClient()
      const call = vi.mocked(client.call).mockResolvedValue({})
      render(<ChatView {...props({ client, hibernation: 'hibernated', hibernationMode: 'bypass' })}/>)
      await screen.findByText('切模式')
      act(() => client.watches[0].onFrame(claudeScreen('bypass permissions')))
      const capsule = screen.getByRole('button', { name: /当前模式：免授权/ })
      expect(capsule).toBeDisabled()
      expect(capsule).toHaveAttribute('data-tooltip', '已休眠，唤醒后才能切换模式')
      fireEvent.click(capsule)
      expect(call).not.toHaveBeenCalledWith('pane.send_keys', expect.anything())
    })
  })

  it('interrupts with one Esc key press and reports a failure without retrying', async () => {
    vi.spyOn(api, 'paneDialog').mockResolvedValue({ dialog: null })
    const { call } = await renderConsole([text('u1', 'user', '跑起来')], { agent_status: 'working' })
    fireEvent.click(screen.getByRole('button', { name: '中断' }))
    await waitFor(() => expect(call).toHaveBeenCalledWith('pane.send_keys', { pane_id: 'p1', keys: ['esc'] }))
    call.mockRejectedValueOnce(new Error('请求超时'))
    fireEvent.click(screen.getByRole('button', { name: '中断' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('没有确认 Esc 已送达（请求超时），不会自动重发')
    expect(call).toHaveBeenCalledTimes(2)
  })

  it('cycles the mode with one Shift+Tab and waits for the mode line to change', async () => {
    vi.spyOn(api, 'paneDialog').mockResolvedValue({ dialog: null })
    const { client, call } = await renderConsole([text('u1', 'user', '切模式')])
    act(() => client.watches[0].onFrame(claudeScreen('bypass permissions')))
    fireEvent.click(screen.getByRole('button', { name: /当前模式：免授权/ }))
    await waitFor(() => expect(call).toHaveBeenCalledWith('pane.send_keys', { pane_id: 'p1', keys: ['shift+tab'] }))
    expect(screen.getByRole('button', { name: /当前模式：免授权/ })).toBeDisabled()
    act(() => client.watches[0].onFrame(claudeScreen('auto mode', { seq: 2 })))
    await waitFor(() => expect(screen.getByRole('button', { name: /当前模式：自动/ })).toBeEnabled())
    expect(screen.queryByRole('alert')).toBeNull()
    expect(call).toHaveBeenCalledTimes(1)
  })

  it("shows don't ask and leaves it like any other mode", async () => {
    vi.spyOn(api, 'paneDialog').mockResolvedValue({ dialog: null })
    const { client, call } = await renderConsole([text('u1', 'user', '切模式')])
    act(() => client.watches[0].onFrame(claudeScreen("don't ask")))
    fireEvent.click(screen.getByRole('button', { name: /当前模式：不询问/ }))
    await waitFor(() => expect(call).toHaveBeenCalledWith('pane.send_keys', { pane_id: 'p1', keys: ['shift+tab'] }))
    // 实测 Shift+Tab 从不询问切到手动确认，之后的循环里不再有不询问。
    act(() => client.watches[0].onFrame(claudeScreen('manual mode', { seq: 2 })))
    await waitFor(() => expect(screen.getByRole('button', { name: /当前模式：手动确认/ })).toBeEnabled())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('shows what Claude has queued and sends now with Ctrl+Enter from an empty input or with new text', async () => {
    vi.spyOn(api, 'paneDialog').mockResolvedValue({ dialog: null })
    const prompt = vi.spyOn(api, 'panePrompt').mockResolvedValue({ delivered: 'sent' })
    const { client } = await renderConsole([text('u1', 'user', '跑起来')], { agent_status: 'working' })
    const lines = ['● 正在改 calc.py', '', '❯ 先看测试', '  ⎿  Queued · ctrl+enter to send now', '', '✻ Wibbling… (15s · ↓ 1.2k tokens)', '', '─'.repeat(40), '❯ ', '─'.repeat(40), '  ⏵⏵ bypass permissions on (shift+tab to cycle)']
    act(() => client.watches[0].onFrame({ pane_id: 'p1', gen: 1, seq: 1, full: true, lines, total: lines.length }))
    const queue = await screen.findByRole('region', { name: '排队中的消息' })
    expect(within(queue).getByRole('listitem')).toHaveTextContent('先看测试')
    // 输入框空着：交给排队条，只按一次 Ctrl+Enter，不带正文。
    const box = screen.getByRole('textbox', { name: '对话输入内容' })
    fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(prompt).toHaveBeenCalledTimes(1))
    expect(prompt).toHaveBeenLastCalledWith('host', 'p1', expect.objectContaining({ text: '', submit: true, now: true }))
    fireEvent.change(box, { target: { value: '顺便看下日志' } })
    fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(prompt).toHaveBeenCalledTimes(2))
    expect(prompt).toHaveBeenLastCalledWith('host', 'p1', expect.objectContaining({ text: '顺便看下日志', submit: true, now: true }))
  })
})

describe('new arrivals', () => {
  function scrolledAway(log: HTMLElement) {
    const size = { height: 1200, viewport: 400, top: 800 }
    Object.defineProperties(log, {
      scrollHeight: { configurable: true, get: () => size.height },
      clientHeight: { configurable: true, get: () => size.viewport },
      scrollTop: { configurable: true, get: () => size.top, set: (value: number) => { size.top = Math.max(0, Math.min(value, size.height - size.viewport)) } },
    })
    fireEvent.scroll(log)
    fireEvent.wheel(log, { deltaY: -300 })
    size.top = 300
    fireEvent.scroll(log)
    return size
  }

  it('counts replies that arrive while reading history and swaps the jump chip for it', async () => {
    transcriptServer(sequence(candidatesPage,
      boundPage([text('u1', 'user', '问题'), text('a1', 'assistant', '第一段回答')]),
      boundPage([{ id: 't1', role: 'tool', blocks: [] }, text('a2', 'assistant', '新回答一'), text('a3', 'assistant', '新回答二')], { next_cursor: 'cur-2' }),
    ))
    render(<ChatView {...props()}/>)
    fireEvent.click(await screen.findByRole('button', { name: /aaaa1111/ }))
    await screen.findByText('第一段回答')
    const size = scrolledAway(screen.getByRole('log', { name: '对话记录' }))
    expect(screen.getByRole('button', { name: '跳到底部' })).toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: '刷新会话记录' }))
    await waitFor(() => expect(document.querySelector('.chat-assistant-text[data-record-id="a3"]')).toHaveTextContent('新回答二'))
    // 同一轮的两条回复算一条新消息；有新消息时「跳到底部」让位。
    const unread = screen.getByRole('button', { name: '回到底部，查看 1 条新消息' })
    expect(unread).toHaveTextContent('1 条新消息')
    expect(screen.queryByRole('button', { name: '跳到底部' })).toBeNull()
    fireEvent.click(unread)
    expect(size.top).toBe(800)
    expect(screen.queryByRole('button', { name: /条新消息/ })).toBeNull()
    // 回到底部后计数清零：再次离开底部只显示「跳到底部」。
    fireEvent.wheel(screen.getByRole('log', { name: '对话记录' }), { deltaY: -300 })
    size.top = 300
    fireEvent.scroll(screen.getByRole('log', { name: '对话记录' }))
    expect(screen.getByRole('button', { name: '跳到底部' })).toBeVisible()
  })

  it('fades in only assistant text that arrives after the first page', async () => {
    transcriptServer(sequence(candidatesPage,
      boundPage([text('u1', 'user', '问题'), text('a1', 'assistant', '历史回答')]),
      boundPage([text('a2', 'assistant', '新到的回答')], { next_cursor: 'cur-2' }),
    ))
    render(<ChatView {...props()}/>)
    fireEvent.click(await screen.findByRole('button', { name: /aaaa1111/ }))
    await screen.findByText('历史回答')
    expect(document.querySelectorAll('.chat-word')).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: '刷新会话记录' }))
    // 新到的正文按词包装淡入；淡入不改变正文本身。
    const fresh = () => document.querySelector('.chat-assistant-text[data-record-id="a2"]')
    await waitFor(() => expect(fresh()?.querySelectorAll('.chat-word').length).toBeGreaterThan(1))
    expect(fresh()).toHaveTextContent('新到的回答')
    expect(document.querySelector('.chat-assistant-text[data-record-id="a1"] .chat-word')).toBeNull()
  })
})

describe('offline copy', () => {
  const savedAt = '2026-11-24T08:00:00.000Z'
  const saved = [text('cu1', 'user', '上次的问题'), text('ca1', 'assistant', '上次的回答')]
  const offline = (extra: Partial<ChatOfflineCopy> = {}): ChatOfflineCopy => ({
    schema: CHAT_COPY_SCHEMA, login: 'login-session', host: 'host', sessionID: 'aaaa1111bbbb', paneID: 'p1',
    agent: 'claude', cwd: '/home/user/project', savedAt, records: saved, ...extra,
  })
  const verified = (messages: ChatRecord[], extra: Record<string, unknown> = {}) => boundPage(messages, { binding: 'verified', session: 'cand-1', ...extra })

  /** 会话记录请求挂起，直到用例放行；其余请求一律报错，抓住副本触发的任何读屏请求。 */
  function heldTranscript() {
    const held: Array<(body: unknown) => void> = []
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      if (!String(input).includes('/transcript')) return Promise.resolve(new Response('{}', { status: 500 }))
      return new Promise<Response>((resolve) => { held.push((body) => resolve(new Response(JSON.stringify(body), { status: 200 }))) })
    })
    vi.stubGlobal('fetch', fetchMock)
    return { fetchMock, release: (body: unknown) => act(async () => { for (const resolve of held.splice(0)) resolve(body) }) }
  }

  it('shows the saved copy with a note while the first read is outstanding, then gives way to the live transcript', async () => {
    vi.mocked(readChatCopy).mockResolvedValue(offline())
    const { release } = heldTranscript()
    render(<ChatView {...props({ variant: 'console' })}/>)
    expect(await screen.findByText('上次的回答')).toBeVisible()
    expect(readChatCopy).toHaveBeenCalledWith('host', 'p1')
    expect(screen.getByRole('note')).toHaveTextContent(`离线副本 · 保存于 ${formatChatTime(savedAt)} · 只读，读到最新记录后自动替换`)
    expect(screen.queryByText('正在读取会话记录')).toBeNull()
    expect(screen.queryByText('选择此终端的会话记录')).toBeNull()
    expect(screen.queryByRole('button', { name: '加载更早的记录' })).toBeNull()
    await release(verified([text('u1', 'user', '最新的问题'), text('a1', 'assistant', '最新的回答')], { previous_cursor: 'before-1' }))
    expect(await screen.findByText('最新的回答')).toBeVisible()
    expect(screen.queryByText('上次的回答')).toBeNull()
    expect(screen.queryByRole('note')).toBeNull()
  })

  it('drops the copy for another session and does not bring it back on refresh', async () => {
    vi.mocked(readChatCopy).mockResolvedValue(offline())
    const { release } = heldTranscript()
    render(<ChatView {...props({ variant: 'console' })}/>)
    await screen.findByText('上次的回答')
    await release(verified([text('u9', 'user', '另一个会话')], { session_id: 'eeee3333ffff' }))
    expect(await screen.findByText('另一个会话')).toBeVisible()
    expect(screen.queryByText('上次的回答')).toBeNull()
    // verified 绑定下刷新会先回到未绑定的读取中，副本也不再出现。
    fireEvent.click(screen.getByRole('button', { name: '刷新会话记录' }))
    expect(await screen.findByText('正在读取会话记录')).toBeVisible()
    expect(screen.queryByText('上次的回答')).toBeNull()
  })

  it('keeps the copy with an error line when the first read fails', async () => {
    vi.mocked(readChatCopy).mockResolvedValue(offline())
    const onSwitchToTerminal = vi.fn()
    transcriptServer(() => new Response(JSON.stringify({ error: '网关错误' }), { status: 502 }))
    render(<ChatView {...props({ variant: 'console', onSwitchToTerminal })}/>)
    const line = await screen.findByRole('alert', { name: '读取会话记录失败' })
    await waitFor(() => expect(line).toHaveTextContent('读取最新记录失败（网关错误），上面是离线副本，会自动重试。'))
    expect(screen.getByText('上次的回答')).toBeVisible()
    expect(screen.getByRole('note')).toHaveTextContent('离线副本')
    expect(screen.queryByText('读取会话记录失败')).toBeNull()
    fireEvent.click(within(line).getByRole('button', { name: '打开终端' }))
    expect(onSwitchToTerminal).toHaveBeenCalledTimes(1)
  })

  it('stays away once the server lists candidates, even when the copy is read late', async () => {
    let resolveRead!: (copy: ChatOfflineCopy) => void
    vi.mocked(readChatCopy).mockReturnValue(new Promise((resolve) => { resolveRead = resolve }))
    transcriptServer(sequence(candidatesPage))
    render(<ChatView {...props()}/>)
    expect(await screen.findByText('选择此终端的会话记录')).toBeVisible()
    await act(async () => resolveRead(offline()))
    expect(screen.queryByText('上次的回答')).toBeNull()
    expect(screen.getByText('选择此终端的会话记录')).toBeVisible()
  })

  it('does not show a copy saved for another program or directory in the pane', async () => {
    vi.mocked(readChatCopy).mockResolvedValue(offline({ cwd: '/home/user/other' }))
    heldTranscript()
    render(<ChatView {...props()}/>)
    await waitFor(() => expect(readChatCopy).toHaveBeenCalled())
    await act(async () => {})
    expect(screen.getByText('正在读取会话记录')).toBeVisible()
    expect(screen.queryByText('上次的回答')).toBeNull()
  })

  it('never turns a pending question in the copy into an answerable card', async () => {
    const ask: ChatRecord = { id: 'ask', role: 'assistant', blocks: [{ type: 'tool-call', call_id: 'call-ask', name: 'AskUserQuestion', input: { questions: [{ question: '要怎么处理？', multiSelect: false, options: [{ label: '甲' }, { label: '乙' }] }] } }] }
    const multi: ChatRecord = { id: 'multi', role: 'assistant', blocks: [{ type: 'tool-call', call_id: 'call-multi', name: 'AskUserQuestion', input: { questions: [{ question: '选哪些？', multiSelect: true, options: [{ label: 'a' }, { label: 'b' }] }] } }] }
    vi.mocked(readChatCopy).mockResolvedValue(offline({ records: [text('cu1', 'user', '上次的问题'), multi, ask] }))
    const dialog = vi.spyOn(api, 'paneDialog').mockResolvedValue({ dialog: { fingerprint: 'fp', kind: 'question', title: '要怎么处理？', lines: [], options: [{ index: 1, label: '甲', selected: true }, { index: 2, label: '乙', selected: false }] } })
    const { fetchMock } = heldTranscript()
    render(<ChatView {...props({ pane: { ...basePane, agent_status: 'idle' } })}/>)
    expect(await screen.findByText('上次的问题')).toBeVisible()
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)) })
    expect(screen.queryByRole('group', { name: /^Claude 在/ })).toBeNull()
    expect(screen.queryByText('这道题可以多选')).toBeNull()
    expect(dialog).not.toHaveBeenCalled()
    expect(fetchMock.mock.calls.map(([input]) => String(input)).filter((url) => url.includes('/dialog'))).toEqual([])
  })

  it('saves the live transcript after ten quiet seconds, and right away when the page is hidden', async () => {
    const records = [text('u1', 'user', '问'), text('a1', 'assistant', '答')]
    transcriptServer((url) => (url.includes('cursor=') ? verified([]) : verified(records)))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const view = render(<ChatView {...props()}/>)
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      expect(screen.getByText('答')).toBeInTheDocument()
      await act(async () => { await vi.advanceTimersByTimeAsync(9_000) })
      expect(writeChatCopy).not.toHaveBeenCalled()
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
      expect(writeChatCopy).toHaveBeenCalledTimes(1)
      expect(writeChatCopy).toHaveBeenCalledWith({ login: 'login-session', hostID: 'host', pane: { pane_id: 'p1', agent: 'claude', cwd: '/home/user/project' }, sessionID: 'aaaa1111bbbb', records })
      // 之后没有新记录就不再写；切到别的对话时也没有待写的。
      view.unmount()
      expect(writeChatCopy).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
    vi.mocked(writeChatCopy).mockClear()
    transcriptServer(sequence(verified(records)))
    render(<ChatView {...props()}/>)
    await screen.findByText('答')
    expect(writeChatCopy).not.toHaveBeenCalled()
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
    try {
      document.dispatchEvent(new Event('visibilitychange'))
      expect(writeChatCopy).toHaveBeenCalledTimes(1)
      expect(vi.mocked(writeChatCopy).mock.calls[0][0]).toMatchObject({ sessionID: 'aaaa1111bbbb', records })
    } finally {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
    }
  })
})

describe('file preview', () => {
  const pane: Pane = { ...basePane, cwd: '/srv/proj' }
  const content = '# 说明\n\n预览里的正文\n\n另见 `docs/b.md`。\n'
  const records = [text('u1', 'user', '说明写在哪'), text('a1', 'assistant', '写在 `docs/a.md` 里。')]

  /** 会话记录和文件各回各的；点开回复里的引用，等内容出来。 */
  async function openPreview(overrides: Record<string, unknown> = {}, beforeOpen = () => {}) {
    transcriptServer((url) => url.endsWith('/file') ? { supported: true, path: '/srv/proj/docs/a.md', size: content.length, content }
      : url.includes('/transcript') ? boundPage(records, { binding: 'verified', session: 'cand-1' })
      : { supported: false, reason: 'internal_error', messages: [] })
    const read = vi.spyOn(api, 'previewFile')
    const client = createClient()
    const call = vi.mocked(client.call).mockResolvedValue({})
    render(<ChatView {...props({ client, pane, ...overrides })}/>)
    const reference = await screen.findByRole('button', { name: '预览 a.md' })
    beforeOpen()
    fireEvent.click(reference)
    await screen.findByText('预览里的正文')
    return { read, call }
  }

  /** 拖动窗口的替身：返回的函数把对话视图量到的宽度换掉，再触发一次 ResizeObserver。 */
  function resizableView() {
    const callbacks = new Set<() => void>()
    vi.stubGlobal('ResizeObserver', class {
      constructor(private callback: () => void) { callbacks.add(callback) }
      observe() {}
      unobserve() {}
      disconnect() { callbacks.delete(this.callback) }
    })
    return (width: number) => {
      Object.defineProperty(screen.getByRole('region', { name: '对话视图' }), 'clientWidth', { configurable: true, get: () => width })
      act(() => { for (const callback of callbacks) callback() })
    }
  }

  afterEach(() => window.history.replaceState(null, '', '/'))

  it('opens beside the conversation on a wide screen, where the chat can still be read and sent', async () => {
    const prompt = vi.spyOn(api, 'panePrompt').mockResolvedValue({ delivered: 'sent' })
    const { read } = await openPreview()
    expect(read).toHaveBeenCalledWith('host', '/srv/proj/docs/a.md', expect.objectContaining({ signal: expect.any(AbortSignal) }))
    const panel = screen.getByRole('region', { name: '文件预览' })
    expect(panel).toHaveFocus()
    expect(document.querySelector('.chat-main')).not.toHaveAttribute('inert')
    expect(document.querySelector('.chat-head')).not.toHaveAttribute('inert')
    // 预览里的路径不再是能点开的引用。
    expect(within(panel).getByText('docs/b.md').closest('button')).toBeNull()
    const input = screen.getByRole('textbox', { name: '对话输入内容' })
    fireEvent.change(input, { target: { value: '继续' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(prompt).toHaveBeenCalledWith('host', 'p1', expect.objectContaining({ text: '继续', submit: true })))
    expect(screen.getByRole('region', { name: '文件预览' })).toBeInTheDocument()
    fireEvent.click(within(panel).getByRole('button', { name: '关闭预览' }))
    await waitFor(() => expect(screen.queryByRole('region', { name: '文件预览' })).toBeNull())
  })

  it('covers the chat view on a phone, shuts out what is underneath and closes with Back', async () => {
    await openPreview({ compact: true })
    const dialog = screen.getByRole('dialog', { name: '文件预览' })
    expect(dialog).toHaveAttribute('aria-modal', 'true')
    expect(dialog).toHaveFocus()
    expect(document.querySelector('.chat-main')).toHaveAttribute('inert')
    expect(document.querySelector('.chat-head')).toHaveAttribute('inert')
    act(() => window.history.back())
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '文件预览' })).toBeNull())
    expect(document.querySelector('.chat-main')).not.toHaveAttribute('inert')
    expect(document.querySelector('.chat-head')).not.toHaveAttribute('inert')
  })

  it('covers the chat when the view is too narrow for the chat beside the panel, and turns back into a panel once widened', async () => {
    const resize = resizableView()
    const { read } = await openPreview({}, () => resize(700))
    const dialog = screen.getByRole('dialog', { name: '文件预览' })
    expect(dialog).toHaveAttribute('aria-modal', 'true')
    expect(dialog).toHaveFocus()
    expect(document.querySelector('.chat-main')).toHaveAttribute('inert')
    expect(document.querySelector('.chat-head')).toHaveAttribute('inert')
    const entry = window.history.state
    const depth = window.history.length
    resize(701)
    // 还是同一个面板：没重读文件，焦点没动，压的那条历史记录还在。
    expect(screen.getByRole('region', { name: '文件预览' })).toBe(dialog)
    expect(dialog).not.toHaveAttribute('aria-modal')
    expect(dialog).toHaveFocus()
    expect(document.querySelector('.chat-main')).not.toHaveAttribute('inert')
    expect(document.querySelector('.chat-head')).not.toHaveAttribute('inert')
    expect(read).toHaveBeenCalledTimes(1)
    expect(window.history.state).toEqual(entry)
    expect(window.history.length).toBe(depth)
    act(() => window.history.back())
    await waitFor(() => expect(screen.queryByRole('region', { name: '文件预览' })).toBeNull())
  })

  it('moves focus out of the covered input into the preview when narrowed, and gives it back on close', async () => {
    const resize = resizableView()
    await openPreview({}, () => resize(1000))
    const input = screen.getByRole('textbox', { name: '对话输入内容' })
    act(() => input.focus())
    resize(700)
    const dialog = screen.getByRole('dialog', { name: '文件预览' })
    expect(dialog).toHaveFocus()
    fireEvent.keyDown(dialog, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '文件预览' })).toBeNull())
    await waitFor(() => expect(input).toHaveFocus())
  })

  it('takes Esc inside the panel for itself instead of interrupting the turn', async () => {
    vi.spyOn(api, 'paneDialog').mockResolvedValue({ dialog: null })
    const { call } = await openPreview({ pane: { ...pane, agent_status: 'working' } })
    fireEvent.keyDown(screen.getByRole('region', { name: '文件预览' }), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('region', { name: '文件预览' })).toBeNull())
    expect(call).not.toHaveBeenCalledWith('pane.send_keys', expect.anything())
    // 预览关掉以后，Esc 照常中断这一轮。
    fireEvent.keyDown(document.body, { key: 'Escape' })
    await waitFor(() => expect(call).toHaveBeenCalledWith('pane.send_keys', { pane_id: 'p1', keys: ['esc'] }))
  })

  it('keeps the file content out of the offline copy', async () => {
    await openPreview()
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
    try {
      document.dispatchEvent(new Event('visibilitychange'))
    } finally {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
    }
    expect(writeChatCopy).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(vi.mocked(writeChatCopy).mock.calls)).not.toContain('预览里的正文')
  })
})
