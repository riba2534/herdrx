import { currentSessionID, onAuthEvent } from './api'
import { normalizeStructuredChatResponse } from './structuredChat'
import { STRUCTURED_CHAT_DEFAULT_PAGE, STRUCTURED_CHAT_INITIAL_WINDOW_BYTES, type ChatRecord, type StructuredChatState } from './structuredChatTypes'
import type { Pane } from '../types'

// 对话的离线副本：页面重开后、首屏会话记录读回来之前，先显示上次读到的尾部。
// 只存契约里的记录，按登录会话隔离，登出清空；由页面直接读写，不经过 Service Worker。
const DB_NAME = 'herdrx-chat-copy'
const STORE = 'copies'
export const CHAT_COPY_SCHEMA = 1
const MAX_RECORDS = STRUCTURED_CHAT_DEFAULT_PAGE
const MAX_BYTES = STRUCTURED_CHAT_INITIAL_WINDOW_BYTES
const MAX_COPIES = 50
// 防抖：Claude 一直在输出时不频繁写盘，转入后台或切到别的对话时另外立即写。
export const CHAT_COPY_WRITE_DELAY_MS = 10_000

export type ChatOfflineCopy = {
  schema: number
  login: string
  host: string
  sessionID: string
  paneID: string
  agent: string
  cwd: string
  /** ISO 时间，按字符串比较即按时间先后。 */
  savedAt: string
  records: ChatRecord[]
}

export type ChatCopyPane = Pick<Pane, 'pane_id' | 'agent' | 'cwd'>

export function chatCopyKey(login: string, hostID: string, sessionID: string) {
  return `${encodeURIComponent(login)}/${encodeURIComponent(hostID)}/${encodeURIComponent(sessionID)}`
}

const encoder = new TextEncoder()

/** 和首屏窗口一样只留尾部；截过的话从一轮的提问开始，免得第一轮缺提问。 */
export function chatCopyTail(records: readonly ChatRecord[]): ChatRecord[] {
  let start = records.length
  let bytes = 2
  while (start > 0 && records.length - start < MAX_RECORDS) {
    const size = encoder.encode(JSON.stringify(records[start - 1])).length + 1
    if (bytes + size > MAX_BYTES) break
    bytes += size
    start--
  }
  if (start === 0) return records.slice()
  const turn = records.findIndex((record, index) => index >= start && record.role === 'user' && !record.queued)
  return records.slice(turn < 0 ? start : turn)
}

const COPY_TEXT_FIELDS = ['login', 'host', 'sessionID', 'paneID', 'agent', 'cwd', 'savedAt'] as const

/** 版本或形状不对就当作没有副本：契约改了也不会把旧数据交给渲染。 */
export function parseChatCopy(value: unknown): ChatOfflineCopy | undefined {
  if (!value || typeof value !== 'object') return undefined
  const raw = value as Record<string, unknown>
  if (raw.schema !== CHAT_COPY_SCHEMA || !Array.isArray(raw.records) || !raw.records.length) return undefined
  if (!COPY_TEXT_FIELDS.every((field) => typeof raw[field] === 'string')) return undefined
  const records = normalizeStructuredChatResponse({ supported: true, messages: raw.records }).messages
  if (records.length !== raw.records.length) return undefined
  const text = raw as Record<(typeof COPY_TEXT_FIELDS)[number], string>
  return { schema: CHAT_COPY_SCHEMA, login: text.login, host: text.host, sessionID: text.sessionID, paneID: text.paneID, agent: text.agent, cwd: text.cwd, savedAt: text.savedAt, records }
}

export type ChatCopyDecision = 'show' | 'hide' | 'discard'

/**
 * 副本只填首屏读回来之前的空白，从不和实时记录合并。discard 之后这次挂载不再用它，
 * 副本还没读出来时也照样判，免得读得慢的副本在之后的刷新里冒出来。
 * 未绑定但服务端已经给出结论（候选、等待、不支持）时同样丢弃；pane 对不上只是暂不显示。
 * 断线时轮询暂停、状态停在原处，所以不用单看连接。
 */
export function decideChatCopy({ copy, state, error, candidates, pane }: {
  copy: ChatOfflineCopy | undefined
  state: StructuredChatState
  error: string
  candidates: number
  pane: ChatCopyPane
}): ChatCopyDecision {
  if (state.session !== undefined || candidates) return 'discard'
  if (!error && state.status !== 'idle' && state.status !== 'loading') return 'discard'
  if (!copy || copy.paneID !== pane.pane_id || copy.agent !== (pane.agent ?? '') || copy.cwd !== (pane.cwd ?? '')) return 'hide'
  return 'show'
}

/** 键按保存时间从旧到新排好，返回超出上限、要删掉的那些。 */
export function chatCopiesToEvict<T>(keysOldestFirst: readonly T[], limit = MAX_COPIES): T[] {
  return keysOldestFirst.slice(0, Math.max(0, keysOldestFirst.length - limit))
}

/** 不属于这个登录会话的键；login 为空时是全部。 */
export function chatCopyKeysOutside<T>(keys: readonly T[], login: string): T[] {
  const prefix = `${encodeURIComponent(login)}/`
  return login ? keys.filter((key) => !String(key).startsWith(prefix)) : keys.slice()
}

let opening: Promise<IDBDatabase | undefined> | undefined
let warned = false
let listening = false

function warnOnce() {
  if (warned) return
  warned = true
  console.warn('无法读写对话的离线副本；重新打开页面时要等会话记录读回来才能看到对话。')
}

function database() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(undefined)
  opening ??= new Promise<IDBDatabase | undefined>((resolve) => {
    const fail = () => { warnOnce(); resolve(undefined) }
    try {
      const request = indexedDB.open(DB_NAME, 1)
      request.onupgradeneeded = () => {
        const store = request.result.createObjectStore(STORE)
        store.createIndex('pane', ['login', 'host', 'paneID'])
        store.createIndex('savedAt', 'savedAt')
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = fail
      request.onblocked = fail
    } catch {
      fail()
    }
  })
  return opening
}

function run(db: IDBDatabase, work: (store: IDBObjectStore) => void) {
  return new Promise<boolean>((resolve) => {
    try {
      const transaction = db.transaction(STORE, 'readwrite')
      transaction.oncomplete = () => resolve(true)
      transaction.onabort = () => { warnOnce(); resolve(false) }
      work(transaction.objectStore(STORE))
    } catch {
      warnOnce()
      resolve(false)
    }
  })
}

async function retainChatCopies(login: string) {
  const db = await database()
  if (!db) return
  await run(db, (store) => {
    if (!login) { store.clear(); return }
    const keys = store.getAllKeys()
    keys.onsuccess = () => { for (const key of chatCopyKeysOutside(keys.result, login)) store.delete(key) }
  })
}

function ensureAuthListener() {
  if (listening) return
  listening = true
  onAuthEvent((event) => { void retainChatCopies(event.kind === 'expired' ? '' : event.sessionID) })
  // 订阅之前已经发生过的登录切换也要清：库里只留当前登录会话的副本。
  const login = currentSessionID()
  if (login) void retainChatCopies(login)
}

/** 这个 pane 上次保存的副本，取最新的一份；版本或形状不对的顺手删掉。 */
export async function readChatCopy(hostID: string, paneID: string): Promise<ChatOfflineCopy | undefined> {
  ensureAuthListener()
  const login = currentSessionID()
  if (!login) return undefined
  const db = await database()
  if (!db || currentSessionID() !== login) return undefined
  let newest: ChatOfflineCopy | undefined
  const ok = await run(db, (store) => {
    const cursor = store.index('pane').openCursor(IDBKeyRange.only([login, hostID, paneID]))
    cursor.onsuccess = () => {
      const current = cursor.result
      if (!current) return
      const copy = parseChatCopy(current.value)
      if (!copy) current.delete()
      else if (!newest || copy.savedAt > newest.savedAt) newest = copy
      current.continue()
    }
  })
  return ok ? newest : undefined
}

export async function writeChatCopy({ login, hostID, pane, sessionID, records }: {
  /** 读出实时记录时的登录会话；登出或换了登录之后迟到的写入不落库。 */
  login: string
  hostID: string
  pane: ChatCopyPane
  sessionID: string
  records: readonly ChatRecord[]
}) {
  ensureAuthListener()
  if (!login || !sessionID) return
  const db = await database()
  if (!db || currentSessionID() !== login) return
  const tail = chatCopyTail(records)
  if (!tail.length) return
  const copy: ChatOfflineCopy = { schema: CHAT_COPY_SCHEMA, login, host: hostID, sessionID, paneID: pane.pane_id, agent: pane.agent ?? '', cwd: pane.cwd ?? '', savedAt: new Date().toISOString(), records: tail }
  await run(db, (store) => {
    store.put(copy, chatCopyKey(login, hostID, sessionID))
    const keys = store.index('savedAt').getAllKeys()
    keys.onsuccess = () => { for (const key of chatCopiesToEvict(keys.result)) store.delete(key) }
  })
}
