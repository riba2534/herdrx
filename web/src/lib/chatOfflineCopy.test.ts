import { fireEvent, render, screen, within } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChatTurn } from '../components/chat/ChatTurn'
import { workSummary } from '../components/chat/WorkGroup'
import { api, invalidateAuthentication } from './api'
import { buildChatTurns, type WorkBlock } from './chat/workRuns'
import { CHAT_COPY_SCHEMA, chatCopiesToEvict, chatCopyTail, chatCopyText, decideChatCopy, parseChatCopy, readChatCopy, writeChatCopy, type ChatOfflineCopy } from './chatOfflineCopy'
import { FakeIndexedDB } from './chatOfflineCopy.fakeIndexedDB'
import { chatCopyKey, chatCopyKeysOutside } from './chatOfflineCopyStore'
import { EMPTY_STRUCTURED_CHAT_STATE, STRUCTURED_CHAT_ELISION_PREFIX, STRUCTURED_CHAT_INITIAL_WINDOW_BYTES, type ChatRecord, type StructuredChatState } from './structuredChatTypes'

const record = (id: string, role: ChatRecord['role'], text = id, extra: Partial<ChatRecord> = {}): ChatRecord => ({ id, role, blocks: [{ type: 'text', text }], ...extra })
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length

const copy: ChatOfflineCopy = {
  schema: CHAT_COPY_SCHEMA,
  login: 'sess-a',
  host: 'h1',
  sessionID: 'aaaa1111-2222-4333-8444-555555555555',
  paneID: 'p1',
  agent: 'claude',
  cwd: '/workspace/example',
  savedAt: '2026-11-24T08:00:00.000Z',
  records: [record('u1', 'user'), record('a1', 'assistant')],
}
const pane = { pane_id: 'p1', agent: 'claude', cwd: '/workspace/example' }

function decide(state: Partial<StructuredChatState>, extra: { error?: string; candidates?: number; pane?: typeof pane; copy?: ChatOfflineCopy } = {}) {
  return decideChatCopy({ copy: 'copy' in extra ? extra.copy : copy, state: { ...EMPTY_STRUCTURED_CHAT_STATE, ...state }, error: extra.error ?? '', candidates: extra.candidates ?? 0, pane: extra.pane ?? pane })
}

// 一段带工具的对话：工具输入、工具结果、思考、系统提示和 `!` 命令输出里都带着「机密」。
const SECRET = 'sk-offline-copy-secret'
const at = (second: number) => `2026-11-24T08:00:${String(second).padStart(2, '0')}.000Z`
const transcript: ChatRecord[] = [
  { id: 'u1', role: 'user', at: at(0), blocks: [{ type: 'text', text: '看看配置' }] },
  { id: 'a1', role: 'assistant', at: at(1), blocks: [
    { type: 'thinking', text: `先读 .env：${SECRET}`, duration_ms: 1200 },
    { type: 'text', text: '我先看看配置文件。' },
    { type: 'tool-call', call_id: 'toolu_bash', name: 'Bash', input: { command: `cat .env # ${SECRET}`, description: '查看环境变量' } },
    { type: 'tool-call', call_id: 'toolu_write', name: 'Write', input: { file_path: '/workspace/example/.env', content: `TOKEN=${SECRET}` } },
    { type: 'text', text: `${STRUCTURED_CHAT_ELISION_PREFIX} 12 KB）` },
  ] },
  { id: 't1', role: 'tool', at: at(3), blocks: [
    { type: 'tool-result', call_id: 'toolu_bash', output: `TOKEN=${SECRET}`, is_error: false },
    { type: 'tool-result', call_id: 'toolu_write', output: 'File created', is_error: false },
  ] },
  { id: 's1', role: 'system', at: at(4), blocks: [{ type: 'text', text: `后台任务：${SECRET}` }] },
  { id: 'a2', role: 'assistant', at: at(5), blocks: [
    { type: 'text', text: '配置里有一个令牌。' },
    { type: 'text', text: `${STRUCTURED_CHAT_ELISION_PREFIX} 70 KB）` },
  ] },
  { id: 'u2', role: 'user', at: at(6), blocks: [{ type: 'text', text: '!cat .env' }] },
  { id: 'u3', role: 'user', at: at(7), blocks: [{ type: 'text', text: `<bash-stdout>TOKEN=${SECRET}</bash-stdout><bash-stderr></bash-stderr>` }] },
  { id: 'u4', role: 'user', at: at(8), queued: true, blocks: [{ type: 'text', text: '顺便看下权限' }, { type: 'tool-result', call_id: 'toolu_x', output: SECRET, is_error: true }] },
  { id: 'a3', role: 'assistant', at: at(9), blocks: [
    { type: 'tool-call', call_id: 'toolu_ask', name: 'AskUserQuestion', input: { questions: [{ question: `要删掉 ${SECRET} 吗？`, options: [{ label: '删' }] }] } },
    { type: 'tool-call', call_id: 'toolu_plan', name: 'ExitPlanMode', input: { plan: `轮换 ${SECRET}` } },
  ] },
]
const textOnly: ChatRecord[] = [
  { id: 'u1', role: 'user', at: at(0), blocks: [{ type: 'text', text: '看看配置' }] },
  { id: 'a1', role: 'assistant', at: at(1), blocks: [
    { type: 'text', text: '我先看看配置文件。' },
    { type: 'tool-call', call_id: '', name: 'Bash', input: undefined },
    { type: 'tool-call', call_id: '', name: 'Write', input: undefined },
  ] },
  { id: 'a2', role: 'assistant', at: at(5), blocks: [
    { type: 'text', text: '配置里有一个令牌。' },
    { type: 'text', text: `${STRUCTURED_CHAT_ELISION_PREFIX} 70 KB）` },
  ] },
  { id: 'u2', role: 'user', at: at(6), blocks: [{ type: 'text', text: '!cat .env' }] },
  { id: 'u4', role: 'user', at: at(8), queued: true, blocks: [{ type: 'text', text: '顺便看下权限' }] },
]
const leaks = (value: unknown) => ['sk-offline', 'toolu_', '.env：', 'TOKEN=', 'File created', '环境变量', '12 KB'].filter((needle) => JSON.stringify(value).includes(needle))

let idb: FakeIndexedDB | undefined
function useFakeIndexedDB() {
  idb = new FakeIndexedDB()
  vi.stubGlobal('indexedDB', idb)
  vi.stubGlobal('IDBKeyRange', idb.keyRange)
  return idb
}
async function signIn(session = 'sess-a') {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ user: { id: 'u', email: 'u@example.test', role: 'user', display_name: 'U' }, csrf_token: 'csrf', session_id: session }))))
  await api.login({ email: 'u@example.test', password: 'test' })
}

afterEach(() => {
  // 像别的标签页删库那样让模块放下连接，下一个用例重新打开。
  idb?.shutdown()
  idb = undefined
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  invalidateAuthentication()
})

describe('chat offline copy', () => {
  it('keys copies by login session, host and provider session', () => {
    expect(chatCopyKey('s/1', 'host 1', 'abc')).toBe('s%2F1/host%201/abc')
  })

  it('keeps a short conversation whole', () => {
    const records = [record('a0', 'assistant'), record('u1', 'user'), record('a1', 'assistant')]
    expect(chatCopyTail(records)).toEqual(records)
  })

  it('keeps at most 200 records and starts the tail at a question', () => {
    const records = Array.from({ length: 250 }, (_, index) => record(`r${index}`, index % 3 === 0 ? 'user' : 'assistant'))
    const tail = chatCopyTail(records)
    expect(tail[0].id).toBe('r51')
    expect(tail.at(-1)?.id).toBe('r249')
    expect(tail.length).toBe(199)
  })

  it('does not start the tail at a message queued into a running turn', () => {
    const records = [
      ...Array.from({ length: 199 }, (_, index) => record(`old${index}`, 'assistant')),
      record('a0', 'assistant'), record('q1', 'user', 'q1', { queued: true }), record('a1', 'assistant'), record('u2', 'user'), record('a2', 'assistant'),
    ]
    expect(chatCopyTail(records).map((item) => item.id)).toEqual(['u2', 'a2'])
  })

  it('stays within the first-screen byte window', () => {
    const records = Array.from({ length: 12 }, (_, index) => record(`r${index}`, 'user', 'x'.repeat(40 * 1024)))
    const tail = chatCopyTail(records)
    expect(tail.length).toBeLessThan(records.length)
    expect(bytes(tail)).toBeLessThanOrEqual(STRUCTURED_CHAT_INITIAL_WINDOW_BYTES)
    expect(bytes(records.slice(-(tail.length + 1)))).toBeGreaterThan(STRUCTURED_CHAT_INITIAL_WINDOW_BYTES)
  })

  it('keeps the cut point when the window has no question, and nothing for one oversized record', () => {
    const records = Array.from({ length: 205 }, (_, index) => record(`a${index}`, 'assistant'))
    expect(chatCopyTail(records)[0].id).toBe('a5')
    expect(chatCopyTail([record('big', 'assistant', 'x'.repeat(STRUCTURED_CHAT_INITIAL_WINDOW_BYTES))])).toEqual([])
  })

  it('reads back a stored copy and drops anything outside the contract', () => {
    expect(parseChatCopy(structuredClone(copy))).toEqual(copy)
    const stored = { ...copy, session: 'opaque-candidate', candidates: [{ id: 'c1' }], records: [{ ...copy.records[0], html: '<b>x</b>' }] }
    expect(parseChatCopy(stored)).toEqual({ ...copy, records: [copy.records[0]] })
  })

  it('keeps only user and assistant text, and tool names for the work-group summary', () => {
    const kept = chatCopyText(transcript)
    expect(kept).toEqual(textOnly)
    expect(leaks(kept)).toEqual([])
    // 已经只剩文本的副本再过一遍不变。
    expect(chatCopyText(kept)).toEqual(kept)
    // 只认用户和助手：别的角色即使夹着正文也不存。
    expect(chatCopyText([{ id: 'x', role: 'tool', blocks: [{ type: 'text', text: SECRET }] }])).toEqual([])
  })

  it('groups the text-only copy like the live transcript', () => {
    // 系统提示不进副本，比较时实时记录也不带它。
    const records = transcript.slice(0, 5).filter((item) => item.role !== 'system')
    const live = buildChatTurns(records, null)
    const copy = buildChatTurns(chatCopyText(records), null)
    expect(copy.map((turn) => turn.blocks.map((block) => block.kind))).toEqual(live.map((turn) => turn.blocks.map((block) => block.kind)))
    const summary = (turns: typeof live) => workSummary(turns[0].blocks.find((block): block is WorkBlock => block.kind === 'work')!)
    expect(summary(copy)).toBe(summary(live))
    expect(summary(copy)).toContain('运行 1 条命令和创建 1 个文件')
  })

  it('renders the text-only copy, expanded, without errors or tool content', () => {
    const [turn] = buildChatTurns(chatCopyText(transcript.slice(0, 5)), null)
    const { container } = render(createElement(ChatTurn, { turn, fade: () => undefined }))
    fireEvent.click(screen.getByRole('button', { name: /^已工作/ }))
    const group = screen.getByRole('region', { name: '工作过程' })
    for (const row of within(group).getAllByRole('button', { name: /（未完成）$/ })) fireEvent.click(row)
    expect(within(group).getByText('我先看看配置文件。')).toBeInTheDocument()
    expect(within(group).getByText('运行命令')).toBeInTheDocument()
    expect(screen.getByText('配置里有一个令牌。')).toBeInTheDocument()
    expect(leaks(container.textContent)).toEqual([])
  })

  it('treats another schema or a malformed copy as no copy', () => {
    expect(parseChatCopy(undefined)).toBeUndefined()
    expect(parseChatCopy({ ...copy, schema: CHAT_COPY_SCHEMA + 1 })).toBeUndefined()
    expect(parseChatCopy({ ...copy, cwd: undefined })).toBeUndefined()
    expect(parseChatCopy({ ...copy, records: [] })).toBeUndefined()
    expect(parseChatCopy({ ...copy, records: [{ id: 'x', role: 'narrator', blocks: [] }] })).toBeUndefined()
    expect(parseChatCopy({ ...copy, records: 'u1' })).toBeUndefined()
  })

  it('drops a copy saved in the first format, which kept tool input and output', () => {
    expect(CHAT_COPY_SCHEMA).toBe(2)
    expect(parseChatCopy({ ...copy, schema: 1, records: transcript })).toBeUndefined()
  })

  it('filters a stored copy by the same rules before it is shown', () => {
    expect(parseChatCopy({ ...copy, records: transcript })).toEqual({ ...copy, records: textOnly })
    expect(parseChatCopy({ ...copy, records: transcript.filter((item) => item.role === 'tool' || item.role === 'system') })).toBeUndefined()
  })

  it('shows the copy only while the first transcript read is outstanding', () => {
    expect(decide({ status: 'idle' })).toBe('show')
    expect(decide({ status: 'loading' })).toBe('show')
    expect(decide({ status: 'error' }, { error: '网关错误' })).toBe('show')
  })

  it('gives way to the live transcript once it is bound, whichever session it is', () => {
    expect(decide({ status: 'ready', session: 'c1', sessionID: copy.sessionID, messages: copy.records })).toBe('discard')
    expect(decide({ status: 'ready', session: 'c2', sessionID: 'bbbb1111-2222-4333-8444-555555555555', messages: [record('u9', 'user')] })).toBe('discard')
    expect(decide({ status: 'loading', session: 'c1', sessionID: copy.sessionID })).toBe('discard')
  })

  it('steps aside when the server says the pane is not bound', () => {
    expect(decide({ status: 'ready' }, { candidates: 2 })).toBe('discard')
    expect(decide({ status: 'loading' }, { candidates: 1 })).toBe('discard')
    expect(decide({ status: 'unavailable', reason: 'unsupported_agent' })).toBe('discard')
    expect(decide({ status: 'empty', reason: 'session_pending' })).toBe('discard')
    expect(decide({ status: 'error' }, { error: '网关错误', candidates: 1 })).toBe('discard')
  })

  it('does not show a copy saved for another program or directory in the pane', () => {
    expect(decide({ status: 'loading' }, { pane: { ...pane, agent: 'codex' } })).toBe('hide')
    expect(decide({ status: 'loading' }, { pane: { ...pane, cwd: '/workspace/other' } })).toBe('hide')
    expect(decide({ status: 'loading' }, { pane: { ...pane, pane_id: 'p2' } })).toBe('hide')
  })

  it('decides before the copy has been read, so a late read cannot bring it back', () => {
    expect(decide({ status: 'loading' }, { copy: undefined })).toBe('hide')
    expect(decide({ status: 'ready', session: 'c1', sessionID: copy.sessionID }, { copy: undefined })).toBe('discard')
    expect(decide({ status: 'ready' }, { copy: undefined, candidates: 1 })).toBe('discard')
  })

  it('evicts the oldest copies beyond the limit', () => {
    const keys = Array.from({ length: 52 }, (_, index) => `k${index}`)
    expect(chatCopiesToEvict(keys)).toEqual(['k0', 'k1'])
    expect(chatCopiesToEvict(keys.slice(0, 50))).toEqual([])
  })

  it('finds copies left by other login sessions', () => {
    const keys = [chatCopyKey('s/a', 'h1', 'x'), chatCopyKey('s-b', 'h1', 'y'), chatCopyKey('s/a', 'h2', 'z')]
    expect(chatCopyKeysOutside(keys, 's/a')).toEqual([keys[1]])
    expect(chatCopyKeysOutside(keys, '')).toEqual(keys)
  })

  it('stores only the text and reads it back', async () => {
    const db = useFakeIndexedDB()
    await signIn()
    await writeChatCopy({ login: 'sess-a', hostID: 'h1', pane, sessionID: copy.sessionID, records: transcript })
    const stored = db.dump('herdrx-chat-copy', 'copies')!
    expect(stored.map((entry) => entry.key)).toEqual([chatCopyKey('sess-a', 'h1', copy.sessionID)])
    expect(stored[0].value).toMatchObject({ schema: 2, login: 'sess-a', host: 'h1', paneID: 'p1', records: textOnly })
    expect(leaks(stored)).toEqual([])
    expect(db.version('herdrx-chat-copy')).toBe(2)
    await expect(readChatCopy('h1', 'p1')).resolves.toMatchObject({ sessionID: copy.sessionID, records: textOnly })
  })

  it('wipes copies saved in the first format when the store is upgraded, without waiting for their pane', async () => {
    const db = useFakeIndexedDB()
    const old = (paneID: string) => ({ ...copy, schema: 1, paneID, records: transcript })
    db.seed('herdrx-chat-copy', 1, 'copies', { pane: ['login', 'host', 'paneID'], savedAt: 'savedAt' }, [
      { key: chatCopyKey('sess-a', 'h1', 'one'), value: old('p1') },
      { key: chatCopyKey('sess-a', 'h1', 'two'), value: old('p9') },
    ])
    await signIn()
    await expect(readChatCopy('h1', 'p1')).resolves.toBeUndefined()
    expect(db.version('herdrx-chat-copy')).toBe(2)
    expect(db.dump('herdrx-chat-copy', 'copies')).toEqual([])
  })

  it('behaves as if there were no copy when the browser has no IndexedDB', async () => {
    await signIn()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(typeof indexedDB).toBe('undefined')
    await expect(readChatCopy('h1', 'p1')).resolves.toBeUndefined()
    await expect(writeChatCopy({ login: 'sess-a', hostID: 'h1', pane, sessionID: copy.sessionID, records: copy.records })).resolves.toBeUndefined()
    expect(warn).not.toHaveBeenCalled()
  })
})
