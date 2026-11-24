import { afterEach, describe, expect, it, vi } from 'vitest'
import { api, invalidateAuthentication } from './api'
import { CHAT_COPY_SCHEMA, chatCopiesToEvict, chatCopyKey, chatCopyKeysOutside, chatCopyTail, decideChatCopy, parseChatCopy, readChatCopy, writeChatCopy, type ChatOfflineCopy } from './chatOfflineCopy'
import { EMPTY_STRUCTURED_CHAT_STATE, STRUCTURED_CHAT_INITIAL_WINDOW_BYTES, type ChatRecord, type StructuredChatState } from './structuredChatTypes'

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

afterEach(() => {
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

  it('treats another schema or a malformed copy as no copy', () => {
    expect(parseChatCopy(undefined)).toBeUndefined()
    expect(parseChatCopy({ ...copy, schema: CHAT_COPY_SCHEMA + 1 })).toBeUndefined()
    expect(parseChatCopy({ ...copy, cwd: undefined })).toBeUndefined()
    expect(parseChatCopy({ ...copy, records: [] })).toBeUndefined()
    expect(parseChatCopy({ ...copy, records: [{ id: 'x', role: 'narrator', blocks: [] }] })).toBeUndefined()
    expect(parseChatCopy({ ...copy, records: 'u1' })).toBeUndefined()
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

  it('behaves as if there were no copy when the browser has no IndexedDB', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ user: { id: 'u', email: 'u@example.test', role: 'user', display_name: 'U' }, csrf_token: 'csrf', session_id: 'sess-a' }))))
    await api.login({ email: 'u@example.test', password: 'test' })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(typeof indexedDB).toBe('undefined')
    await expect(readChatCopy('h1', 'p1')).resolves.toBeUndefined()
    await expect(writeChatCopy({ login: 'sess-a', hostID: 'h1', pane, sessionID: copy.sessionID, records: copy.records })).resolves.toBeUndefined()
    expect(warn).not.toHaveBeenCalled()
  })
})
