import type { ChatRecord, ChatToolCallBlock } from '../structuredChatTypes'
import type { PaneDialog, PaneDialogOption } from '../../types'

// 交互卡片的数据：哪些 Claude 工具调用还在等用户回答（来自对话记录），以及屏幕上认出的
// 对话框里每个选项该按哪个编号（来自读屏）。题目、选项说明以对话记录为准，作答只按读屏的编号。

export type AskOption = { label: string; description?: string }
export type AskQuestion = { question: string; header?: string; options: AskOption[]; multiSelect: boolean }

/** 对话记录里最后一个还没有结果的 AskUserQuestion / ExitPlanMode。 */
export type PendingInteraction =
  | { tool: 'AskUserQuestion'; callID: string; questions: AskQuestion[] }
  | { tool: 'ExitPlanMode'; callID: string; plan: string }

const INTERACTION_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode'])

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
const text = (value: unknown) => (typeof value === 'string' ? value : '')

export function parseQuestions(input: unknown): AskQuestion[] {
  const questions = record(input)?.questions
  if (!Array.isArray(questions)) return []
  return questions.flatMap((value) => {
    const item = record(value)
    const question = text(item?.question).trim()
    if (!item || !question) return []
    const options = (Array.isArray(item.options) ? item.options : []).flatMap((option) => {
      const entry = record(option)
      const label = text(entry?.label).trim()
      if (!label) return []
      const description = text(entry?.description).trim()
      return [description ? { label, description } : { label }]
    })
    const header = text(item.header).trim()
    return [{ question, ...(header ? { header } : {}), options, multiSelect: item.multiSelect === true }]
  })
}

/** 同一个 call_id 的 ExitPlanMode 可能出现多次，取带正文的那次。 */
function planFor(records: readonly ChatRecord[], callID: string, fallback: ChatToolCallBlock) {
  for (let index = records.length - 1; index >= 0; index--) {
    for (const block of records[index].blocks) {
      if (block.type === 'tool-call' && block.name === 'ExitPlanMode' && block.call_id === callID) {
        const plan = text(record(block.input)?.plan)
        if (plan.trim()) return plan
      }
    }
  }
  return text(record(fallback.input)?.plan)
}

export function findPendingInteraction(records: readonly ChatRecord[]): PendingInteraction | null {
  let call: ChatToolCallBlock | null = null
  let position = -1
  for (let index = 0; index < records.length; index++) {
    for (const block of records[index].blocks) {
      if (block.type === 'tool-call' && INTERACTION_TOOLS.has(block.name)) {
        call = block
        position = index
      }
    }
  }
  if (!call) return null
  for (let index = position; index < records.length; index++) {
    // 没有 call_id 时只能认它后面的结果。
    if (records[index].blocks.some((other) => other.type === 'tool-result' && other.call_id === call.call_id && (call.call_id || index > position))) return null
  }
  if (call.name === 'ExitPlanMode') return { tool: 'ExitPlanMode', callID: call.call_id, plan: planFor(records, call.call_id, call) }
  return { tool: 'AskUserQuestion', callID: call.call_id, questions: parseQuestions(call.input) }
}

const PLAN_INTRO = /^here is claude's plan:?$/i
// 计划批准框里不属于计划正文的固定文案。
const PLAN_CHROME = /^(?:ready to code\?|here is claude's plan:?|claude has written up a plan\b.*|would you like to proceed\?)$/i
// 比较屏幕上的计划行与 Markdown 原文：屏幕已经渲染掉了标题、强调、代码标记和列表符号，表格画成
// 框线，长行也会折开；两边都去掉这些再比。
const squash = (value: string) => value.replace(/[\s#*_`>|~•·⎿\-─━│┃┌┐└┘├┤┬┴┼]/g, '')

/**
 * 屏幕上看得见的计划行（对话框说明行，以及读屏里问句上方的正文）是否出自这份计划：第一行可见
 * 正文去掉空白和 Markdown 符号后要能在计划原文里找到。屏幕上看不到任何正文时无从比对，返回 true。
 */
export function planShownOnScreen(plan: string, dialog: PaneDialog, preview: readonly string[] = []) {
  const title = squash(dialog.title || '')
  const question = title ? preview.findIndex((line) => squash(line).includes(title)) : -1
  const above = question >= 0 ? preview.slice(0, question) : []
  // 计划短时读屏窗口会带进更早的对话（如 `Thought for 1s`）：从最后一个「Here is Claude's plan:」之后取。
  let intro = above.length - 1
  while (intro >= 0 && !PLAN_INTRO.test(above[intro].trim())) intro--
  const visible = [...dialog.lines, ...above.slice(intro + 1)]
  const first = visible.map((line) => line.trim()).find((line) => squash(line) && !PLAN_CHROME.test(line))
  return first === undefined || squash(plan).includes(squash(first))
}

const normalize = (value: string) => value.replace(/\s+/g, ' ').trim()
// 提问框的页签行（`☐ 测试框架`、多题时的 `← ☐ … ✔ Submit →`），不属于题干。
const TAB_LINE = /^\s*(?:←\s*)?[☐☒✔]/

/**
 * 对话框当前页对应第几题；对不上时返回 -1。题目选项的标签要按顺序与屏幕上的前几项一致；读屏会把
 * 长题干拆成标题和说明行，所以屏幕上页签行以外的每一行（去掉空白和 Markdown 符号）都要出现在
 * 题干里。满足的必须恰好一题，否则卡片只用屏幕上的文字。
 */
export function matchQuestion(dialog: PaneDialog, questions: readonly AskQuestion[]) {
  const shown = [dialog.title || '', ...dialog.lines].filter((line) => !TAB_LINE.test(line)).map(squash).filter(Boolean)
  if (!shown.length) return -1
  const matches = questions.flatMap((question, position) => question.options.length > 0
    && question.options.every((option, index) => normalize(dialog.options[index]?.label || '') === normalize(option.label))
    && shown.every((line) => squash(question.question).includes(line)) ? [position] : [])
  return matches.length === 1 ? matches[0] : -1
}

export type OptionRole = 'answer' | 'free' | 'chat'
export type OptionView = { index: number; label: string; description?: string; role: OptionRole }

/** 提问框的自由填写项和 `Chat about this` 由服务端读屏认出，按编号对上。 */
export function optionRole(dialog: PaneDialog, index: number): OptionRole {
  if (index === dialog.chat_index) return 'chat'
  if (index === dialog.free_index) return 'free'
  return 'answer'
}

/**
 * 题目的选项：标签、编号取自屏幕。`question` 只在 matchQuestion 对上时传入，此时前几项与题目选项逐一
 * 相同，一律是普通选项，补上对话记录里的说明；紧随其后、不是 `Chat about this` 的一项是自由填写
 * （电脑上打过字时标签原地变成那段文字，服务端不给它编号）。对不上时自由填写项和 `Chat about this`
 * 按服务端读屏认出的编号。
 */
export function questionOptions(dialog: PaneDialog, question?: AskQuestion): OptionView[] {
  return dialog.options.map((option, position) => {
    const known = question?.options[position]
    let role: OptionRole = 'answer'
    if (!known) role = question && position === question.options.length && option.index !== dialog.chat_index ? 'free' : optionRole(dialog, option.index)
    const description = known?.description || option.description
    return { index: option.index, label: option.label, ...(description ? { description } : {}), role }
  })
}

export type QuestionView = { position: number; question?: AskQuestion; header?: string; title: string; lines: string[]; options: OptionView[] }

/** 两张提问卡片共用：对上对话记录里的题就用它完整的题干和选项说明，否则用屏幕上的文字；作答编号始终取屏幕。 */
export function questionView(dialog: PaneDialog, questions: readonly AskQuestion[] = []): QuestionView {
  const position = matchQuestion(dialog, questions)
  const question = position >= 0 ? questions[position] : undefined
  const header = question?.header || dialog.header
  // 单题的页签行只有 header 本身，已经显示成小标签。
  const repeatsHeader = (line: string) => Boolean(header) && TAB_LINE.test(line) && squash(line.replace(TAB_LINE, '')) === squash(header || '')
  return {
    position,
    question,
    header,
    title: question?.question || dialog.title || '',
    lines: question ? [] : dialog.lines.filter((line) => !repeatsHeader(line)),
    options: questionOptions(dialog, question),
  }
}

/** 多题确认页上每题的回答：`● 问题` 下面跟 `→ 回答`。 */
export function reviewAnswers(dialog: PaneDialog) {
  const pairs: Array<{ question: string; answer: string }> = []
  for (const line of dialog.lines) {
    const value = line.trim()
    if (/^[●•]/.test(value)) pairs.push({ question: value.replace(/^[●•]\s*/, ''), answer: '' })
    else if (value.startsWith('→') && pairs.length) pairs[pairs.length - 1].answer = value.replace(/^→\s*/, '')
  }
  return pairs
}

// 确认页的固定文案：标题（2.1.331 之前末尾还有一句问句）和有题没答时的提示。
const REVIEW_CHROME = /^(?:review your answers|ready to submit your answers\?)$/i
const UNANSWERED = /\bsome questions are unanswered\b/i

export type ReviewNotes = {
  /** 问答对以外的行，按屏幕原文，含 `⚠ Some questions are unanswered` 这类提示。 */
  notes: string[]
  /** 页签行里还没答的题（`☐ 颜色` 里的「颜色」）。 */
  missing: string[]
  /** 有题没答：Claude 给了提示，或页签行里还有没打勾的题。 */
  unanswered: boolean
}

/** 多题确认页上问答对之外的内容：屏幕上的提示行，以及页签行里哪几题还没答。 */
export function reviewNotes(dialog: PaneDialog): ReviewNotes {
  const notes: string[] = []
  const missing: string[] = []
  for (const line of [dialog.title || '', ...dialog.lines]) {
    const value = line.trim()
    if (!value || REVIEW_CHROME.test(value) || /^[●•→]/.test(value)) continue
    if (TAB_LINE.test(value)) {
      for (const tab of value.replace(/^←\s*/, '').replace(/\s*→$/, '').split(/\s{2,}/)) {
        if (tab.startsWith('☐')) missing.push(tab.slice(1).trim())
      }
      continue
    }
    notes.push(value)
  }
  return { notes, missing, unanswered: missing.length > 0 || notes.some((note) => UNANSWERED.test(note)) }
}

export function findOption(dialog: PaneDialog, pattern: RegExp): PaneDialogOption | undefined {
  return dialog.options.find((option) => pattern.test(option.label.trim()))
}

export type PlanAction = { index: number; label: string; screenLabel: string; tone: 'primary' | 'secondary'; free: boolean }

const FEEDBACK = { pattern: /^tell claude what to change/i, label: '提修改意见', tone: 'secondary' as const, free: true }
const PLAN_ACTIONS: Array<{ pattern: RegExp; label: string; tone: 'primary' | 'secondary'; free?: boolean }> = [
  { pattern: /^yes,? and switch to bypass/i, label: '批准并切换到免授权', tone: 'primary' },
  { pattern: /^yes,? manually approve edits/i, label: '批准，改动逐个确认', tone: 'secondary' },
  FEEDBACK,
]

/** 计划确认的动作；认不出的选项保留屏幕原文。电脑上打过字后「提修改意见」那项（光标所在的最后一项）会变成那段文字。 */
export function planActions(dialog: PaneDialog): PlanAction[] {
  const hasFree = dialog.options.some((option) => FEEDBACK.pattern.test(option.label.trim()))
  return dialog.options.map((option, position) => {
    const known = PLAN_ACTIONS.find((action) => action.pattern.test(option.label.trim()))
    if (known) return { index: option.index, label: known.label, screenLabel: option.label, tone: known.tone, free: Boolean(known.free) }
    const typed = !hasFree && option.selected && position === dialog.options.length - 1 && !/^yes\b/i.test(option.label.trim())
    return { index: option.index, label: typed ? FEEDBACK.label : option.label, screenLabel: option.label, tone: 'secondary', free: typed }
  })
}
