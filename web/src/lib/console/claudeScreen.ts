import { parseAnsiLine } from '../ansiScreen'

// 从 Claude Code 全屏界面的读屏纯文本里取四样东西：输入框上方的 spinner 行、屏幕底部的模式行、
// spinner 或输入框上方排队中的消息，以及再往上最近的几行正文（给「实时画面」折叠条）。读屏只用于展示状态，
// 不代替对话记录；认不出的一律返回空值，不猜。输入是去掉 ANSI 的行（见 ansiScreen.plainScreenLine）；
// 排队的消息和本轮刚提交的提示只差颜色，另看同一屏的 ANSI 原文。

// default：没开免授权时的默认模式，屏幕上没有模式行。
export type ConsoleMode = 'default' | 'bypass' | 'auto' | 'manual' | 'acceptEdits' | 'plan' | 'dontAsk'

export type ConsoleSpinner = {
  /** spinner 动词（Claude 随机挑选），不含省略号，如 `Wibbling`。 */
  verb: string
  /** 本轮已用时（秒）；括号里没有时省略。 */
  seconds?: number
  /** 本轮输出 token 数，`↓ 1.2k tokens` 记为 1200；没有时省略。 */
  tokens?: number
  /** 括号里带 `thinking`（如 `thinking with max effort`）。 */
  thinking: boolean
  /** 去掉首尾空白的原始行。 */
  raw: string
}

type ClaudeScreen = { spinner: ConsoleSpinner | null; mode: ConsoleMode | null; queued: string[] | null; preview: string[] }

/** 「实时画面」最多显示的行数。 */
const PREVIEW_LINES = 12
// spinner 行离输入框最多隔这么多行非空内容（中间可能有 todo 列表、提示行）。
const SPINNER_SEARCH_LINES = 12
// 模式行在屏幕最后几行非空内容里。
const MODE_SEARCH_LINES = 6

// 字形在 · ✻ ✢ ✶ ✳ * 之间轮换；`●` 是消息行（`● Running 1 shell command…`），不算。
// 动词后必须紧跟省略号：完成行 `✻ Cooked for 18s · done 3:11` 没有省略号，不算进行中。
const SPINNER = /^([·✻✢✶✳✽✺*])\s+([^\s(…][^(…]{0,47}?)(?:…|\.\.\.)\s*(?:\((.*)\))?$/u
// 一轮结束后的完成行：`✻ Cooked for 18s · done 3:11`、`✻ Worked for 1m 3s`。
const FINISHED = /^[·✻✢✶✳✽✺*]\s+\S+ for (?:\d+h\s*)?(?:\d+m\s*)?\d+s\b/u
const DURATION = /^(?:(\d+)h)?\s*(?:(\d+)m)?\s*(?:(\d+)s)?$/
const TOKENS = /^(?:[↓↑]\s*)?(\d+(?:[.,]\d+)?)\s*([kKmM])?\s*tokens?$/
const MODE = /(?:⏵⏵|⏵|⏸)\s*(bypass permissions|auto mode|manual mode|accept edits|plan mode|don't ask)\s+on\b/i
const MODE_NAMES: Record<string, ConsoleMode> = {
  'bypass permissions': 'bypass',
  'auto mode': 'auto',
  'manual mode': 'manual',
  'accept edits': 'acceptEdits',
  'plan mode': 'plan',
  "don't ask": 'dontAsk',
}
// 横线：输入框上下边、计划视图的 ▔ 与 ╌ 分隔线；右侧可能带会话名（`──── rename ─`）。
const RULE = /^\s*[─━═▔▁╌┄-]{8,}/
// 输入框的第一行。对话框里光标所在的选项（`❯ 1. pytest`）不算。
const PROMPT = /^\s*❯(?!\s*\d+\.)/
// 排队消息下面的提示行 `⎿  Queued · ctrl+enter to send now`（按键随快捷键设置）；工具输出也用 ⎿，整句对上才认。
const QUEUED = /^\s*⎿\s+Queued · .+ to send now$/u

function seconds(text: string) {
  const match = DURATION.exec(text.trim())
  if (!match || (!match[1] && !match[2] && !match[3])) return undefined
  return Number(match[1] || 0) * 3600 + Number(match[2] || 0) * 60 + Number(match[3] || 0)
}

function tokens(text: string) {
  const match = TOKENS.exec(text.trim())
  if (!match) return undefined
  const value = Number(match[1].replace(',', '.'))
  const unit = match[2]?.toLowerCase()
  return Math.round(value * (unit === 'k' ? 1000 : unit === 'm' ? 1_000_000 : 1))
}

/** 解析一行 spinner；不是 spinner（含完成行）时返回 null。 */
export function parseSpinner(line: string): ConsoleSpinner | null {
  const raw = line.trim()
  const match = SPINNER.exec(raw)
  if (!match) return null
  const spinner: ConsoleSpinner = { verb: match[2].trim(), thinking: false, raw }
  for (const part of (match[3] || '').split('·')) {
    const elapsed = seconds(part)
    const count = elapsed === undefined ? tokens(part) : undefined
    if (elapsed !== undefined) spinner.seconds ??= elapsed
    else if (count !== undefined) spinner.tokens ??= count
    else if (/\bthinking\b/i.test(part)) spinner.thinking = true
  }
  return spinner
}

function clean(lines: readonly string[]) {
  return lines.map((line) => line.replace(/\r$/, '').trimEnd())
}

/** 输入框上边线的行号；没有输入框（对话框、非 Claude 程序）时返回 -1。 */
function promptTop(lines: readonly string[]) {
  for (let index = lines.length - 1; index > 0; index--) {
    if (PROMPT.test(lines[index]) && RULE.test(lines[index - 1])) return index - 1
  }
  return -1
}

function spinnerAt(lines: readonly string[], end: number) {
  let seen = 0
  for (let index = end - 1; index >= 0 && seen < SPINNER_SEARCH_LINES; index--) {
    if (!lines[index].trim()) continue
    seen++
    const spinner = parseSpinner(lines[index])
    if (spinner) return { spinner, index }
  }
  return null
}

// 排队的消息整行和 `❯` 同色（ANSI 里是一段）；本轮刚提交的提示 `❯` 和正文异色（2.1.326 实测）。
function queuedRow(line: string | undefined) {
  const first = line === undefined ? undefined : parseAnsiLine(line)[0]
  return Boolean(first?.text.startsWith('❯') && first.text.slice(1).trim())
}

/** 第 `below` 行（spinner，没有时是输入框上边线）上方紧挨着排队提示时，取排队的消息（按屏幕顺序）和最上面一条的行号；没有排队提示时返回 null。 */
function queuedAt(lines: readonly string[], raw: readonly string[], below: number) {
  let anchor = below - 1
  while (anchor >= 0 && !lines[anchor].trim()) anchor--
  if (anchor < 0 || !QUEUED.test(lines[anchor])) return null
  const queued: string[] = []
  let top = anchor
  // 自下而上收：续行缩进两格，消息之间隔空行，碰到别的内容就停。
  let rows: string[] = []
  for (let index = anchor - 1; index >= 0; index--) {
    const line = lines[index]
    if (!line.trim() || line.startsWith('  ')) {
      rows.unshift(line.slice(2))
      continue
    }
    if (!queuedRow(raw[index])) break
    rows.unshift(line.replace(/^❯\s?/, ''))
    while (rows.length && !rows[rows.length - 1].trim()) rows.pop()
    queued.unshift(rows.join('\n'))
    rows = []
    top = index
  }
  return { queued, top }
}

/** 读屏底部的模式行；屏幕上没有（对话框挡住、不是 Claude）时返回 null。 */
export function parseMode(lines: readonly string[]): ConsoleMode | null {
  let seen = 0
  for (let index = lines.length - 1; index >= 0 && seen < MODE_SEARCH_LINES; index--) {
    if (!lines[index].trim()) continue
    seen++
    const match = MODE.exec(lines[index])
    if (match) return MODE_NAMES[match[1].toLowerCase()]
  }
  return null
}

/**
 * `end` 之前最近的若干行正文：去掉空行、横线、右对齐提示、spinner 与完成行，按共同缩进左移。
 * 右对齐提示（`◈ max · /effort`、计划视图的 `↓`）贴着屏幕右边，前面的空白比内容还长。
 */
export function screenPreview(lines: readonly string[], end = lines.length, max = PREVIEW_LINES): string[] {
  const width = Math.max(0, ...lines.map((line) => line.length))
  const kept: string[] = []
  for (let index = end - 1; index >= 0 && kept.length < max; index--) {
    const line = lines[index]
    const indent = line.length - line.trimStart().length
    if (!line.trim() || RULE.test(line) || (indent * 2 > line.length && line.length >= width - 2)) continue
    if (FINISHED.test(line.trim()) || parseSpinner(line)) continue
    kept.push(line)
  }
  kept.reverse()
  const indent = Math.min(...kept.map((line) => line.length - line.trimStart().length))
  return kept.map((line) => line.slice(indent))
}

/** `raw` 是同一屏的 ANSI 原文；不给时只认得出有消息在排队，认不出是哪几条。 */
export function parseClaudeScreen(input: readonly string[], raw: readonly string[] = []): ClaudeScreen {
  const lines = clean(input)
  const top = promptTop(lines)
  const end = top < 0 ? lines.length : top
  const found = spinnerAt(lines, end)
  // 输出正文时 Claude 有时不画 spinner（2.1.326 实测），排队提示就直接在输入框上方。
  const queue = found ? queuedAt(lines, raw, found.index) : top >= 0 ? queuedAt(lines, raw, top) : null
  return {
    spinner: found?.spinner || null,
    // 没有模式行但有 Claude 的输入框：默认模式。被对话框挡住（没有输入框）时认不出，返回 null。
    mode: parseMode(lines) ?? (top >= 0 ? 'default' : null),
    queued: queue?.queued ?? null,
    preview: screenPreview(lines, queue ? queue.top : found ? found.index : end),
  }
}
