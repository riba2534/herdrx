import { currentSessionID } from './api'
import { INTERACTION_TOOLS } from './chat/toolDescriptor'
import { CHAT_COPY_SCHEMA, chatCopyDatabase, chatCopyKey, runChatCopies } from './chatOfflineCopyStore'
import { normalizeStructuredChatResponse } from './structuredChat'
import { STRUCTURED_CHAT_DEFAULT_PAGE, STRUCTURED_CHAT_ELISION_PREFIX, STRUCTURED_CHAT_INITIAL_WINDOW_BYTES, type ChatBlock, type ChatRecord, type StructuredChatState } from './structuredChatTypes'
import type { Pane } from '../types'

export { CHAT_COPY_SCHEMA }

// 对话的离线副本：页面重开后、首屏会话记录读回来之前，先显示上次读到的尾部。
// 只存用户和助手的正文，按登录会话隔离，登出清空（auth.tsx 在应用启动时订阅）；
// 由页面直接读写，不经过 Service Worker。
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

// Claude Code 的 `!` 命令把输出写成一条用户记录。
const SHELL_OUTPUT = /^\s*<bash-std(?:out|err)>/

/**
 * 副本只存文本：用户和助手的正文原样留下；思考、工具结果、系统提示和 `!` 命令的输出一概不存，
 * Claude 读过的 `.env`、凭据文件不能一直留在浏览器磁盘上。工具调用只留工具名、输入清空，
 * 工作组照样收起、折叠行照样计数；提问、计划这类要作答的工具连名字也不留，免得没有结果的
 * 调用在副本里显示成待回答。跟在被剥掉的块后面的截断说明一并去掉。
 */
export function chatCopyText(records: readonly ChatRecord[]): ChatRecord[] {
  const kept: ChatRecord[] = []
  for (const record of records) {
    if (record.role !== 'user' && record.role !== 'assistant') continue
    const blocks: ChatBlock[] = []
    let afterText = false
    for (const block of record.blocks) {
      let next: ChatBlock | undefined
      if (block.type === 'text') {
        const keep = block.text.startsWith(STRUCTURED_CHAT_ELISION_PREFIX) ? afterText : !SHELL_OUTPUT.test(block.text)
        if (keep) next = { type: 'text', text: block.text }
      } else if (block.type === 'tool-call' && record.role === 'assistant' && !INTERACTION_TOOLS.has(block.name)) {
        next = { type: 'tool-call', call_id: '', name: block.name, input: undefined }
      }
      if (next) blocks.push(next)
      afterText = next?.type === 'text'
    }
    if (!blocks.length) continue
    const copy: ChatRecord = record.at ? { id: record.id, role: record.role, at: record.at, blocks } : { id: record.id, role: record.role, blocks }
    if (record.queued) copy.queued = true
    kept.push(copy)
  }
  return kept
}

const COPY_TEXT_FIELDS = ['login', 'host', 'sessionID', 'paneID', 'agent', 'cwd', 'savedAt'] as const

/** 版本或形状不对就当作没有副本：契约改了也不会把旧数据交给渲染；读出来的也按只存文本的规则再过一遍。 */
export function parseChatCopy(value: unknown): ChatOfflineCopy | undefined {
  if (!value || typeof value !== 'object') return undefined
  const raw = value as Record<string, unknown>
  if (raw.schema !== CHAT_COPY_SCHEMA || !Array.isArray(raw.records) || !raw.records.length) return undefined
  if (!COPY_TEXT_FIELDS.every((field) => typeof raw[field] === 'string')) return undefined
  const records = normalizeStructuredChatResponse({ supported: true, messages: raw.records }).messages
  if (records.length !== raw.records.length) return undefined
  const kept = chatCopyText(records)
  if (!kept.length) return undefined
  const text = raw as Record<(typeof COPY_TEXT_FIELDS)[number], string>
  return { schema: CHAT_COPY_SCHEMA, login: text.login, host: text.host, sessionID: text.sessionID, paneID: text.paneID, agent: text.agent, cwd: text.cwd, savedAt: text.savedAt, records: kept }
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

/** 这个 pane 上次保存的副本，取最新的一份；版本或形状不对的顺手删掉。 */
export async function readChatCopy(hostID: string, paneID: string): Promise<ChatOfflineCopy | undefined> {
  const login = currentSessionID()
  if (!login) return undefined
  const db = await chatCopyDatabase()
  if (!db || currentSessionID() !== login) return undefined
  let newest: ChatOfflineCopy | undefined
  const ok = await runChatCopies(db, (store) => {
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
  if (!login || !sessionID) return
  const db = await chatCopyDatabase()
  if (!db || currentSessionID() !== login) return
  // 先按首屏窗口截尾、再剥离，副本和实时首屏覆盖同一段记录。
  const kept = chatCopyText(chatCopyTail(records))
  if (!kept.length) return
  const copy: ChatOfflineCopy = { schema: CHAT_COPY_SCHEMA, login, host: hostID, sessionID, paneID: pane.pane_id, agent: pane.agent ?? '', cwd: pane.cwd ?? '', savedAt: new Date().toISOString(), records: kept }
  await runChatCopies(db, (store) => {
    store.put(copy, chatCopyKey(login, hostID, sessionID))
    const keys = store.index('savedAt').getAllKeys()
    keys.onsuccess = () => { for (const key of chatCopiesToEvict(keys.result)) store.delete(key) }
  })
}
