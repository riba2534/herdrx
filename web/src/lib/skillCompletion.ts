import { api, currentSessionID, onAuthEvent } from './api'
import { CONTROLLED_HOST_REVOKED_TEXT } from './herdrErrors'
import type { PaneSkill, PaneSkillsResult } from '../types'

// 对话视图输入框的 skill 补全：取数、缓存、触发判断、过滤和填入。

/** 弹层再次打开时，离上次读取超过这么久就重读；服务端只读新增的字节，代价很小。 */
export const SKILL_REFRESH_MS = 30_000
export const SKILL_LIMIT = 50

export type SkillTarget = { hostID: string; paneID: string; session: string }

// 只放内存，按 Web 登录会话隔离：skill 名里可能有公司相关的名字，这个功能也用不着离线，不写浏览器存储。
type Entry = { at: number; result?: PaneSkillsResult; pending?: Promise<PaneSkillsResult> }
const entries = new Map<string, Entry>()
let listening = false

function ensureAuthListener() {
  if (listening) return
  listening = true
  onAuthEvent((event) => {
    if (event.kind === 'expired') {
      entries.clear()
      return
    }
    const keep = `${event.sessionID}\n`
    for (const key of Array.from(entries.keys())) {
      if (!key.startsWith(keep)) entries.delete(key)
    }
  })
}

function entryKey({ hostID, paneID, session }: SkillTarget) {
  const login = currentSessionID()
  return login && hostID && paneID && session ? `${login}\n${hostID}\n${paneID}\n${session}` : ''
}

// 空列表和带 reason 的结果每次打开都重读：发出第一条消息、换了会话之后要马上看到。
const reusable = (result: PaneSkillsResult) => !result.reason && result.skills.length > 0

export function cachedPaneSkills(target: SkillTarget): PaneSkillsResult | undefined {
  ensureAuthListener()
  const key = entryKey(target)
  return key ? entries.get(key)?.result : undefined
}

/** 30 秒内读过就用缓存，同一时刻只发一个请求；读取失败不留缓存，下次打开再试。 */
export function loadPaneSkills(target: SkillTarget, now = Date.now()): Promise<PaneSkillsResult> {
  ensureAuthListener()
  const key = entryKey(target)
  if (!key) return api.paneSkills(target.hostID, target.paneID, target.session)
  const entry = entries.get(key)
  if (entry?.pending) return entry.pending
  if (entry?.result && reusable(entry.result) && now - entry.at < SKILL_REFRESH_MS) return Promise.resolve(entry.result)
  const pending = api.paneSkills(target.hostID, target.paneID, target.session).then((result) => {
    if (entries.get(key)?.pending === pending) entries.set(key, { at: now, result })
    return result
  }, (failure: unknown) => {
    if (entries.get(key)?.pending === pending) entries.set(key, { at: entry?.at ?? 0, result: entry?.result })
    throw failure
  })
  entries.set(key, { at: entry?.at ?? 0, result: entry?.result, pending })
  return pending
}

/** 光标所在的那段 /xxx：start 是 / 的位置，end 是段尾，query 是 / 后面到段尾的部分。 */
export type SkillQuery = { query: string; start: number; end: number }

/**
 * 离光标最近的 / 前面是开头、空白或非 ASCII 字符（比如中文），并且 / 到光标之间只有 ASCII 可见字符时，返回这一段；否则 null。
 * 前面是 ASCII 可见字符时不算，a/b、http://、./x、~/x 都不弹。段尾同样到空白或非 ASCII 字符为止，`/re的要求` 只取 re。
 */
export function skillQuery(draft: string, caret: number): SkillQuery | null {
  if (caret < 1 || caret > draft.length) return null
  const start = draft.lastIndexOf('/', caret - 1)
  if (start < 0 || !/^[!-~]*$/.test(draft.slice(start + 1, caret))) return null
  if (start > 0 && /[!-~]/.test(draft[start - 1])) return null
  const rest = draft.slice(caret).search(/[^!-~]/)
  const end = rest < 0 ? draft.length : caret + rest
  return { query: draft.slice(start + 1, end), start, end }
}

/**
 * 把这一段换成 /名字，返回新草稿和填入后的光标位置。后面不是空白就补一个空格；
 * 前面不是开头或空白也补一个：Claude Code 只认前面是开头或空白的 /名字，紧贴中文时只能手动调用的 skill 会被拒。
 * 光标落在名字后面的空格之后；后面是换行时留在行尾。
 */
export function fillSkill(draft: string, { start, end }: SkillQuery, name: string): { text: string; caret: number } {
  const before = start > 0 && !/\s/.test(draft[start - 1]) ? ' ' : ''
  const rest = draft.slice(end)
  const after = /^\s/.test(rest) ? '' : ' '
  const head = `${draft.slice(0, start)}${before}/${name}${after}`
  return { text: head + rest, caret: head.length + (/^[^\S\n]/.test(rest) ? 1 : 0) }
}

/** 不分大小写，前缀匹配在前、包含匹配在后（prefixOnly 时不要包含匹配）；插件 skill 冒号后面那段也算前缀。各组保持原顺序。 */
export function filterSkills(skills: PaneSkill[], query: string, prefixOnly = false, limit = SKILL_LIMIT): PaneSkill[] {
  const needle = query.toLowerCase()
  const prefix: PaneSkill[] = []
  const contains: PaneSkill[] = []
  for (const skill of skills) {
    const name = skill.name.toLowerCase()
    if (name.startsWith(needle) || name.slice(name.indexOf(':') + 1).startsWith(needle)) prefix.push(skill)
    else if (!prefixOnly && name.includes(needle)) contains.push(skill)
  }
  return [...prefix, ...contains].slice(0, limit)
}

/** 弹层底部那行说明；列表完整可用时为空。 */
export function skillsNote(result: PaneSkillsResult): string {
  switch (result.reason) {
    case undefined:
    case '':
      if (!result.skills.length) return '发出第一条消息后才能列出 skill'
      if (result.manual === 'unsupported_agent') return '这台主机的受控端版本较旧，列不出只能手动调用的 skill；在远程主机执行 herdrx update 升级后即可补全。'
      if (result.manual === 'revoked') return CONTROLLED_HOST_REVOKED_TEXT
      return result.stale || result.manual ? '列表可能不全' : ''
    case 'unsupported_transport':
      return '当前接入方式读不到 skill 列表，可打开终端输入 / 查看。'
    case 'session_unavailable':
      return '会话记录已失效，重新选择会话记录后再试。'
    case 'read_denied':
      return '读取 skill 列表被拒绝，可打开终端输入 / 查看。'
    case 'unsupported_agent':
      return '只有 Claude 会话能列出 skill。'
    default:
      return '暂时读不到 skill 列表，请稍后再试。'
  }
}
