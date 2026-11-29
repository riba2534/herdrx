import { useEffect, useRef, useState, type RefObject } from 'react'
import { ArrowDown, Brain, Check, LoaderCircle, Sparkles, Square } from 'lucide-react'
import type { ConsoleMode, ConsoleSpinner } from '../../lib/console/claudeScreen'
import { errorText } from '../../lib/console/errorText'
import type { ConsoleLive } from '../../lib/console/useConsoleLive'
import { ConsoleLivePreview } from './ConsoleLivePreview'
import { ConsoleQueue } from './ConsoleQueue'
import { WorkingStatusText } from './WorkingStatusText'
import './console.css'
import './ConsoleStatusBar.css'

/** 运行结束后状态保持完全不透明的时长，随后淡出。 */
export const STATUS_LINGER_MS = 1000
/** 淡出时长，与 `--console-motion-slow` 一致。 */
export const STATUS_FADE_MS = 250

export const CONSOLE_MODE_LABELS: Record<ConsoleMode, string> = {
  default: '默认',
  bypass: '免授权',
  auto: '自动',
  manual: '手动确认',
  acceptEdits: '接受编辑',
  plan: '计划',
  dontAsk: '不询问',
}

export function formatConsoleElapsed(seconds: number) {
  if (seconds < 60) return `${seconds} 秒`
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分 ${String(seconds % 60).padStart(2, '0')} 秒`
  return `${Math.floor(seconds / 3600)} 小时 ${String(Math.floor((seconds % 3600) / 60)).padStart(2, '0')} 分`
}

export function formatConsoleTokens(tokens: number) {
  const short = (value: number) => (value >= 100 ? String(Math.round(value)) : value.toFixed(1).replace(/\.0$/, ''))
  if (tokens < 1000) return String(tokens)
  if (tokens < 1_000_000) return `${short(tokens / 1000)}k`
  return `${short(tokens / 1_000_000)}M`
}

/** 打开着的弹窗、菜单、补全列表和下拉层：有它们时 Esc 归它们。 */
const OPEN_LAYERS = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-ui-overlay]'
const NON_TEXT_INPUTS = new Set(['button', 'checkbox', 'color', 'file', 'image', 'radio', 'range', 'reset', 'submit'])

/** 焦点在有内容的输入框里（输入框里有草稿）。 */
function editingText(element: Element | null) {
  if (element instanceof HTMLTextAreaElement) return element.value !== ''
  if (element instanceof HTMLInputElement) return !NON_TEXT_INPUTS.has(element.type) && element.value !== ''
  return element instanceof HTMLElement && element.isContentEditable && Boolean(element.textContent)
}

/** 按钮动作：进行中禁用、失败时给出说明；不自动重试。 */
function useAction(run: () => Promise<void>, fallback: string) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!error) return
    const timer = window.setTimeout(() => setError(''), 6000)
    return () => window.clearTimeout(timer)
  }, [error])
  const trigger = async () => {
    if (pending) return
    setPending(true)
    setError('')
    try { await run() } catch (cause) { setError(errorText(cause, fallback)) } finally { setPending(false) }
  }
  return { pending, error, trigger }
}

export type ConsoleStatusBarProps = {
  live: ConsoleLive
  /** 调用方判断的「工作中」（如 Herdr 报 working）；读屏看到 spinner 时也算工作中（Herdr 状态可能滞后），都可以中断。 */
  working: boolean
  /** 有对话框时的说明：模式胶囊、「中断」和「立即发送」都停用，免得按键落进对话框。 */
  locked?: string
  /** 中断当前这一轮（调用方实现为发一次 Esc）。 */
  onInterrupt: () => Promise<void>
  /** 切到下一个模式（调用方实现为按一次 Shift+Tab，再等模式行变化）。 */
  onCycleMode: () => Promise<void>
  /** 把排队的消息立即发出去（调用方实现为按一次 Ctrl+Enter）。 */
  onSendNow: () => Promise<void>
  /** 给了就在有排队、没被锁住时填入立即发送，供输入框空着时的 Ctrl/Cmd+Enter 调用。 */
  sendQueuedRef?: RefObject<(() => void) | null>
  /** 这个 pane 是否选中：Shell 分屏时几个状态栏同时在，只有选中的那个接 Esc。不传时算选中。 */
  selected?: boolean
}

/**
 * 运行状态栏：工作中显示 spinner 动词、计时和 token（文案至少停留 1 秒再淡出淡入），
 * 结束后保持 1 秒再淡出；右侧是模式胶囊（点击循环到下一个模式）和「中断」。
 * 工作中上方还有「实时画面」折叠条；有消息排队时，实时画面下面是排队条，可以立即发送。
 * 数字全部来自读屏，不在本地计时。空闲时根节点 `data-state="idle"`，
 * 只剩模式胶囊，调用方可以把它停到输入区的工具行里。
 */
export function ConsoleStatusBar({ live, working, locked, onInterrupt, onCycleMode, onSendNow, sendQueuedRef, selected = true }: ConsoleStatusBarProps) {
  const active = working || Boolean(live.spinner)
  // 读屏偶尔有一帧没有 spinner（重绘中）：工作中保留上一次读到的内容。
  const [spinner, setHeld] = useState<ConsoleSpinner | null>(live.spinner)
  if (live.spinner && live.spinner !== spinner) setHeld(live.spinner)
  // 没有 spinner 的帧（输出正文时、重绘中）读到排队就更新，没读到时保留上一次的。
  const [queued, setQueued] = useState(live.queued)
  if ((live.spinner || live.queued) && live.queued !== queued) setQueued(live.queued)
  // tail：运行刚结束的 linger（不透明）与 fading（淡出）阶段。
  const [previousActive, setPreviousActive] = useState(active)
  const [tail, setTail] = useState<'linger' | 'fading' | null>(null)
  if (active !== previousActive) {
    setPreviousActive(active)
    setTail(active ? null : 'linger')
    if (active) {
      setHeld(live.spinner)
      setQueued(live.queued)
    }
  }
  useEffect(() => {
    if (!tail) return
    const timer = window.setTimeout(() => setTail(tail === 'linger' ? 'fading' : null), tail === 'linger' ? STATUS_LINGER_MS : STATUS_FADE_MS)
    return () => window.clearTimeout(timer)
  }, [tail])

  const interrupt = useAction(onInterrupt, '中断没有发出去，请到终端里按 Esc')
  const cycle = useAction(onCycleMode, '切换模式没有完成，请到终端里按 Shift+Tab')
  const send = useAction(onSendNow, '立即发送没有完成，请到终端里按 Ctrl+Enter')
  const error = interrupt.error || cycle.error || send.error
  // Esc 中断这一轮：只在这个 pane 选中、运行中、没有打开的弹窗、菜单和补全列表、焦点也不在有内容的
  // 输入框里时接管；其余时候 Esc 照常关闭弹层或留给输入框，免得想收起东西时把 Claude 停了，或者
  // 分屏时停了旁边那个。输入法组字时的 Esc 是取消候选。
  const interruptRef = useRef(interrupt.trigger)
  interruptRef.current = interrupt.trigger
  const escapable = active && !locked && selected
  useEffect(() => {
    if (!escapable) return
    const keydown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat) return
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
      if (document.querySelector(OPEN_LAYERS) || editingText(document.activeElement)) return
      event.preventDefault()
      void interruptRef.current()
    }
    window.addEventListener('keydown', keydown)
    return () => window.removeEventListener('keydown', keydown)
  }, [escapable])
  const queue = active ? queued : null
  // 输入框空着按 Ctrl/Cmd+Enter 时经 sendQueuedRef 立即发送：只在有排队、没被锁住时接手。
  const sendRef = useRef(send.trigger)
  sendRef.current = send.trigger
  const sendable = Boolean(queue) && !locked
  useEffect(() => {
    if (!sendQueuedRef || !sendable) return
    sendQueuedRef.current = () => void sendRef.current()
    return () => { sendQueuedRef.current = null }
  }, [sendQueuedRef, sendable])
  const showRun = active || tail !== null
  const mode = live.mode

  return <div className="console-status" data-state={active ? 'working' : tail || 'idle'}>
    {active && (live.preview.length > 0 || live.error) && <ConsoleLivePreview preview={live.preview} error={live.error}/>}
    {queue && <ConsoleQueue queued={queue} pending={send.pending} locked={locked} onSendNow={() => void send.trigger()}/>}
    <div className="console-status-row">
      <div className="console-status-run" aria-hidden={!showRun || undefined}>
        {showRun && (active
          ? <>
            <span className="console-status-icon" aria-hidden="true">{spinner?.thinking ? <Brain size={14}/> : <Sparkles size={14}/>}</span>
            <WorkingStatusText text={spinner ? `${spinner.verb}…` : '正在运行…'}/>
            {spinner?.seconds !== undefined && <span className="console-status-meta">{formatConsoleElapsed(spinner.seconds)}</span>}
            {spinner?.tokens !== undefined && <span className="console-status-meta console-status-tokens"><ArrowDown size={12} aria-hidden="true"/>{formatConsoleTokens(spinner.tokens)} tokens</span>}
            {spinner?.thinking && <span className="console-status-meta console-status-thinking">思考中</span>}
          </>
          : <>
            <span className="console-status-icon console-status-done" aria-hidden="true"><Check size={14}/></span>
            <span className="console-status-text">本轮已结束</span>
            {spinner?.seconds !== undefined && <span className="console-status-meta">{formatConsoleElapsed(spinner.seconds)}</span>}
          </>)}
      </div>
      <div className="console-status-actions">
        {mode && <button
          type="button"
          className="console-mode"
          data-mode={mode}
          disabled={cycle.pending || Boolean(locked)}
          aria-busy={cycle.pending || undefined}
          aria-label={`当前模式：${CONSOLE_MODE_LABELS[mode]}。点击切换到下一个模式`}
          data-tooltip={locked || '切换到下一个模式（相当于按一次 Shift+Tab）'}
          onClick={() => void cycle.trigger()}
        >
          {cycle.pending ? <LoaderCircle className="console-spin" size={13} aria-hidden="true"/> : <span className="console-mode-dot" aria-hidden="true"/>}
          {CONSOLE_MODE_LABELS[mode]}
        </button>}
        {active && <button
          type="button"
          className="console-button console-interrupt"
          disabled={interrupt.pending || Boolean(locked)}
          aria-busy={interrupt.pending || undefined}
          data-tooltip={locked || '中断这一轮 · Esc，不会关闭终端'}
          onClick={() => void interrupt.trigger()}
        >
          {interrupt.pending ? <LoaderCircle className="console-spin" size={13} aria-hidden="true"/> : <Square size={12} aria-hidden="true"/>}中断
        </button>}
      </div>
    </div>
    {error && <p className="console-status-error" role="alert">{error}</p>}
  </div>
}
