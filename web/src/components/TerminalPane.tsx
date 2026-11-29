import { useConfirm } from './useConfirm'
import { Input, Form } from './Form'
import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { SearchAddon } from '@xterm/addon-search'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { Terminal, type ITheme } from '@xterm/xterm'
import { Copy, History, ImagePlus, Keyboard, MoreHorizontal, ScrollText, Search, Type, X } from 'lucide-react'
import { ChatView } from './ChatView'
import { ScreenView } from './ScreenView'
import { PaneViewToggle } from './PaneViewToggle'
import { api } from '../lib/api'
import { clipboardImages, MAX_IMAGE_SIZE, ownsImagePaste } from '../lib/imagePaste'
import { AUTO_FIT_MIN_FONT_SIZE, autoFitLayout, COMPACT_AUTO_FIT_MIN_FONT_SIZE, createFontMeasure, fittedTerminalFont, responsiveTerminalSize, resolvedTerminalFontFamily, whenFontsReady } from '../lib/terminalFit'
import { Modal } from './Modal'
import { PaneDisplayMenu, type PaneDisplayTone, type PaneDisplayUndersized } from './PaneDisplayMenu'
import { attachTerminalTouch } from '../lib/terminalTouch'
import { DEFAULT_DISPLAY, type TerminalDisplay } from '../lib/displayPreferences'
import { isLocalInputTarget } from '../lib/keymap'
import { sessionTitle } from '../lib/labels'
import type { ConsoleMode } from '../lib/console/claudeScreen'
import type { PaneViewMode } from '../lib/paneViewMode'
import type { TerminalControlState, TerminalResizeStatus, WorkbenchClient } from '../lib/workbench'
import type { HibernationState, Pane } from '../types'
import { Button, StatusDot } from './ui'

// Only the workbench passes a display profile; anything else must not silently
// fall back to the cropped fixed-size view this component once shipped.
const pageVisible = () => document.visibilityState !== 'hidden'
const defaultDisplay: TerminalDisplay = { ...DEFAULT_DISPLAY.desktop }
// 终端输入没有真正发出时的统一提示：断线期间的输入不暂存、不补发。
const INPUT_NOT_SENT = '终端未连接，输入未发送，请等待重连后重新输入'
// Coalesce a controller's viewport changes into one remote resize: agents such
// as Claude Code and Codex repaint their whole transcript on every SIGWINCH.
const RESIZE_SETTLE_MS = 250
// Pinch changes the local font within the same range as the font control; a
// pinch well below it asks for the complete grid instead.
const PINCH_MIN_FONT = 10
const PINCH_MAX_FONT = 28
// 远端行或列不超过本窗口容量的这个比例时，角标提示“较小”。
const UNDERSIZED_RATIO = 0.6
// 仍挂着的原生 Herdr 客户端会在释放后 0.5 秒内收回尺寸，但观察画布要等快照轮询
// （每 2 秒）触发的几何探测才更新，第一次探测还可能早于收回，所以观察两轮。
const RECLAIM_WATCH_MS = 4000
type Grid = { cols: number; rows: number }
type GridView = Grid & { fontSize: number; fit: number | null; cropX: boolean; cropY: boolean; capacity: Grid | null }

export type PaneSurfaceHandle = {
  copy: () => Promise<void>
  paste: () => Promise<void>
  selectAll: () => void
  clearSelection: () => void
  openSearch: () => void
  hasSelection: () => boolean
}

function clipboardBlocked() {
  return !window.isSecureContext || !navigator.clipboard
}

const HISTORY_READ_LINES = 1000

export function TerminalPane({ compact = false, controlsOpen, onControlsOpenChange, externalControlsTrigger, inputFocusRequest = 0, client, hostID = '', pane, title, connectionEpoch, active, connected = true, viewMode = 'terminal', onViewModeChange, sourceCols, sourceRows, layoutVersion, onFocus, onContextMenu, onControlReady, onSurfaceReady, theme, enhancedContrast, display = defaultDisplay, onFontSizeChange, onDisplayChange, headerControls, toolsTarget, directInput = true, onDirectInput, optionAsMeta = false, screenReaderMode = false, keyboardInset = 0, transformInput, hibernation, hibernationMode }: { compact?: boolean; externalControlsTrigger?: RefObject<HTMLButtonElement | null>; inputFocusRequest?: number; controlsOpen?: boolean; onControlsOpenChange?: (open: boolean) => void; client: WorkbenchClient; hostID?: string; pane: Pane; title?: string; connectionEpoch: number; active: boolean; connected?: boolean; viewMode?: PaneViewMode; onViewModeChange?: (mode: PaneViewMode) => void; sourceCols?: number; sourceRows?: number; layoutVersion?: number; onFocus: () => void; onContextMenu?: (event: ReactMouseEvent<HTMLElement>) => void; onControlReady?: (send: ((data: string) => void) | null, sendKey?: (key: string) => void) => void; onSurfaceReady?: (handle: PaneSurfaceHandle | null) => void; theme: ITheme; enhancedContrast: boolean; display?: TerminalDisplay; onFontSizeChange?: (size: number) => void; onDisplayChange?: (patch: Partial<TerminalDisplay>) => void; headerControls?: ReactNode; toolsTarget?: HTMLElement | null; directInput?: boolean; onDirectInput?: () => void; optionAsMeta?: boolean; screenReaderMode?: boolean; keyboardInset?: number; transformInput?: (data: string) => string; hibernation?: HibernationState; hibernationMode?: ConsoleMode | null }) {
  const { confirm, dialog: confirmationDialog } = useConfirm(client)
  const name = title || sessionTitle(pane)
  const [localControlsOpen, setLocalControlsOpen] = useState(false)
  const toolbarOpen = controlsOpen ?? localControlsOpen
  const setToolbarOpen = onControlsOpenChange ?? setLocalControlsOpen
  const toolbarRef = useRef<HTMLElement>(null)
  const controlsTriggerRef = useRef<HTMLButtonElement>(null)
  const toolbarOpenerRef = useRef<HTMLElement | null>(null)
  const setToolbarOpenRef = useRef(setToolbarOpen)
  setToolbarOpenRef.current = setToolbarOpen
  useLayoutEffect(() => {
    if (!toolbarOpen) return
    toolbarOpenerRef.current = document.activeElement as HTMLElement | null
    if (compact) return
    toolbarRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
  }, [toolbarOpen, compact])
  const restoreToolbarFocus = () => {
    const opener = externalControlsTrigger?.current || controlsTriggerRef.current || toolbarOpenerRef.current
    requestAnimationFrame(() => { if (opener?.isConnected) opener.focus() })
  }
  useEffect(() => {
    if (!toolbarOpen) return
    const outside = (event: PointerEvent) => {
      const target = event.target as HTMLElement
      if (toolbarRef.current?.contains(target) || target.closest('[data-terminal-controls-trigger], [data-ui-overlay], .terminal-search, .context-menu')) return
      setToolbarOpenRef.current(false)
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || (event.target as HTMLElement).closest('[data-ui-overlay], .terminal-search, .context-menu')) return
      event.preventDefault()
      event.stopPropagation()
      setToolbarOpenRef.current(false)
      restoreToolbarFocus()
    }
    document.addEventListener('pointerdown', outside, true)
    window.addEventListener('keydown', escape, true)
    return () => { document.removeEventListener('pointerdown', outside, true); window.removeEventListener('keydown', escape, true) }
  }, [toolbarOpen])
  const closeToolbar = () => { setToolbarOpen(false); restoreToolbarFocus() }
  const viewportRef = useRef<HTMLDivElement>(null)
  const hostRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const fontMeasureRef = useRef<ReturnType<typeof createFontMeasure> | null>(null)
  const streamRef = useRef<number | null>(null)
  const [controlState, setControlState] = useState<TerminalControlState>({ pane_id: pane.pane_id, state: 'available' })
  const controlStateRef = useRef(controlState)
  const [controlError, setControlError] = useState('')
  const [sizingNotice, setSizingNotice] = useState('')
  const [reclaimedGrid, setReclaimedGrid] = useState<Grid | null>(null)
  const [resizeStatus, setResizeStatus] = useState<TerminalResizeStatus | null>(null)
  const [observedGrid, setObservedGrid] = useState<{ cols: number; rows: number } | null>(null)
  const controlling = controlState.state === 'owned'
  const controlSupported = client.supportsTerminalControl()
  const releaseSizing = () => {
    sizingEpochRef.current++
    window.clearTimeout(resizeTimerRef.current)
    restoringRef.current = false
    if (streamRef.current !== null) client.releaseControl(streamRef.current)
    setResizeStatus(null)
  }
  // Resolve once Herdr's authoritative frames show the target grid, or give up
  // after a bounded wait; the caller then releases either way.
  const waitForGrid = (target: Grid, timeout = 2000) => new Promise<void>((resolve) => {
    const started = performance.now()
    const poll = () => {
      const grid = observedGridRef.current
      if (!mountedRef.current || (grid?.cols === target.cols && grid.rows === target.rows) || performance.now() - started >= timeout) { resolve(); return }
      window.setTimeout(poll, 50)
    }
    poll()
  })
  // Put the remote back to the grid it had before this window took control, so
  // a phone leaving does not strand desktop viewers on a phone-sized task.
  // A later release or acquisition ends this attempt: its delayed release must
  // never let go of control the user took again in the meantime.
  const stillSizing = (epoch: number, streamID: number) => sizingEpochRef.current === epoch && streamRef.current === streamID && controlStateRef.current.state === 'owned'
  // 释放刚由此窗口设定的网格，并观察一段时间：仍挂着的其他 Herdr 客户端（例如手机上的
  // 原生 Herdr）会收回尺寸，这时要明确提示而不是静默弹回。之后任何尺寸操作、本站其他
  // 窗口取得控制或终端流重开都会结束观察；观察本身从不释放控制。
  const releaseAndWatch = (streamID: number, advice = '') => {
    const kept = observedGridRef.current, asked = sentSizeRef.current
    releaseSizing()
    // 只有 Herdr 已经显示过的目标网格才谈得上被收回。
    if (!kept || kept.cols !== asked.cols || kept.rows !== asked.rows) return
    const epoch = sizingEpochRef.current, started = performance.now()
    const poll = () => {
      if (!mountedRef.current || sizingEpochRef.current !== epoch || streamRef.current !== streamID || controlStateRef.current.state !== 'available') return
      const grid = observedGridRef.current
      if (grid && (grid.cols !== kept.cols || grid.rows !== kept.rows)) {
        setReclaimedGrid(grid)
        setSizingNotice(`释放后，远端尺寸变为 ${grid.cols}×${grid.rows}，刚才的调整没有保留；可能受其他 Herdr 客户端（例如手机上的原生 Herdr）影响。${advice}`)
        return
      }
      if (performance.now() - started < RECLAIM_WATCH_MS) window.setTimeout(poll, 50)
    }
    poll()
  }
  const restoreAndRelease = async () => {
    const target = preControlGridRef.current, streamID = streamRef.current
    if (!target || streamID === null || controlStateRef.current.state !== 'owned') { releaseSizing(); return }
    const epoch = ++sizingEpochRef.current
    restoringRef.current = true
    window.clearTimeout(resizeTimerRef.current)
    setResizeStatus(null)
    client.resize(streamID, target.cols, target.rows)
    sentSizeRef.current = target
    await waitForGrid(target)
    if (stillSizing(epoch, streamID)) releaseAndWatch(streamID)
  }
  // Reflow the remote to this window once and return to observing.
  const resizeOnce = async () => {
    const streamID = streamRef.current
    await acquireSizing()
    if (streamID === null || streamRef.current !== streamID || controlStateRef.current.state !== 'owned') return
    const epoch = sizingEpochRef.current
    await waitForGrid(sentSizeRef.current)
    if (stillSizing(epoch, streamID)) releaseAndWatch(streamID, '如需按此窗口排版，请选择“使用此窗口尺寸”并保持控制。')
  }
  const acquireSizing = async () => {
    if (controlStateRef.current.state === 'pending') return
    const streamID = streamRef.current
    if (streamID === null || !connected || (compact && !activeRef.current) || overlayModeRef.current || !pageVisible()) return
    const transfer = controlStateRef.current.state === 'other'
    if (transfer && !await confirm('另一个本站窗口将恢复保持远端尺寸。此终端会按当前窗口重新排版，其他窗口也会看到变化。', { title: '转到此窗口控制尺寸', confirmLabel: '转到此窗口控制', danger: false })) return
    if (streamRef.current !== streamID || (compact && !activeRef.current) || !pageVisible() || overlayModeRef.current) return
    fitRef.current()
    const size = desiredSizeRef.current
    if (!size) { setControlError('窗口尺寸尚未就绪，请展开终端后重试。'); return }
    setControlError('')
    setSizingNotice('')
    setResizeStatus(null)
    sizingEpochRef.current++
    preControlGridRef.current = observedGridRef.current ? { ...observedGridRef.current } : null
    sentSizeRef.current = size
    try { await client.acquireControl(streamID, size.cols, size.rows, transfer) }
    catch (error) { if (mountedRef.current && streamRef.current === streamID) setControlError(error instanceof Error ? error.message : '无法取得尺寸控制，请重试。') }
  }
  const displayRef = useRef(display)
  displayRef.current = display
  const onDirectInputRef = useRef(onDirectInput)
  onDirectInputRef.current = onDirectInput
  const onDisplayChangeRef = useRef(onDisplayChange)
  onDisplayChangeRef.current = onDisplayChange
  const sourceColsRef = useRef(sourceCols)
  const sourceRowsRef = useRef(sourceRows)
  sourceColsRef.current = sourceCols
  sourceRowsRef.current = sourceRows
  const observedGridRef = useRef<Grid | null>(null)
  const preControlGridRef = useRef<Grid | null>(null)
  const restoringRef = useRef(false)
  const sizingEpochRef = useRef(0)
  // Another window of this site controlled the size and then let go: a grid it
  // left well inside this window is worth offering to put back.
  const [strandedByOther, setStrandedByOther] = useState(false)
  // A software keyboard (or its candidate strip) is covering the viewport, in
  // any step of its open or close animation.
  const coveredRef = useRef(keyboardInset > 0)
  coveredRef.current = keyboardInset > 0
  // The pane's height before a software keyboard covered part of it.
  const stableBoundsRef = useRef({ width: 0, height: 0 })
  const desiredSizeRef = useRef<Grid | null>(null)
  const sentSizeRef = useRef({ cols: 0, rows: 0 })
  const resizeTimerRef = useRef(0)
  const fitRef = useRef<() => void>(() => {})
  const connectionEpochRef = useRef(connectionEpoch)
  connectionEpochRef.current = connectionEpoch
  const [status, setStatus] = useState('正在连接终端…')
  const [streamFailed, setStreamFailed] = useState(false)
  const [textSelectMode, setTextSelectMode] = useState(false)
  const textSelectModeRef = useRef(false)
  textSelectModeRef.current = textSelectMode
  const [copyFallback, setCopyFallback] = useState<string | null>(null)
  const [copyStatus, setCopyStatus] = useState('')
  const inputBlockedRef = useRef(false)
  const directInputRef = useRef(directInput)
  const wasDirectInputRef = useRef(directInput)
  const wasActiveRef = useRef(false)
  const previousFocusRequest = useRef(inputFocusRequest)
  const activeRef = useRef(active)
  // 对话视图覆盖终端时，xterm 保持挂载并继续 ack，但不再接收键盘输入。
  const chatMode = viewMode === 'chat'
  const screenMode = viewMode === 'screen'
  // 对话与画面视图都覆盖在 xterm 之上：终端流照常保持，但不 fit、不申请尺寸、不抢焦点。
  const overlayMode = viewMode !== 'terminal'
  const overlayModeRef = useRef(overlayMode)
  overlayModeRef.current = overlayMode
  activeRef.current = active
  directInputRef.current = directInput
  // 休眠或恢复进行中：Claude 正在退出，或 shell 刚收到恢复命令，这时打进去的字会落进 shell 或半启动的
  // Claude。按键、粘贴和图片都不发，终端上说明稍等；服务端同样会拒绝。
  const transitionNotice = hibernation === 'hibernating' ? '正在休眠，稍等几秒' : hibernation === 'waking' ? '正在恢复，稍等几秒' : ''
  const transitionRef = useRef(transitionNotice)
  transitionRef.current = transitionNotice
  const applyStdin = () => {
    const terminal = termRef.current
    if (!terminal) return
    terminal.options.disableStdin = inputBlockedRef.current || !directInputRef.current || overlayModeRef.current || Boolean(transitionRef.current)
  }
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchResults, setSearchResults] = useState({ index: -1, count: 0 })
  const searchOpenRef = useRef(false)
  searchOpenRef.current = searchOpen
  const searchQueryRef = useRef('')
  searchQueryRef.current = searchQuery
  const [historyActive, setHistoryActive] = useState(false)
  const [historyError, setHistoryError] = useState('')
  const [streamGeneration, setStreamGeneration] = useState(0)
  const [gridView, setGridView] = useState<GridView | null>(null)
  const [displayMenuOpen, setDisplayMenuOpen] = useState(false)
  const historyRef = useRef({ active: false, loading: false, delta: 0, generation: 0 })
  const returnToLiveRef = useRef<() => void>(() => {})
  const scrollHistoryRef = useRef<(lines: number) => void>(() => {})
  const wheelPositionRef = useRef({ column: 0, row: 0 })
  const nativeScrollRef = useRef({ streamID: null as number | null, epoch: connectionEpoch, inFlight: 0, lines: 0, lastEvent: 0 })
  const scrollWheelRef = useRef<(lines: number) => void>(() => {})
  scrollWheelRef.current = (lines: number) => {
    // Fullscreen applications often have no host scrollback. Only Herdr knows
    // whether to deliver a mouse report, alternate-scroll keys or host scroll.
    if (historyRef.current.active || !pane.scroll || pane.scroll.max_offset_from_bottom > 0) {
      nativeScrollRef.current.lines = 0
      scrollHistoryRef.current(lines)
      return
    }
    if (nativeScrollRef.current.streamID !== streamRef.current || nativeScrollRef.current.epoch !== connectionEpochRef.current) nativeScrollRef.current = { streamID: streamRef.current, epoch: connectionEpochRef.current, inFlight: 0, lines: 0, lastEvent: 0 }
    const queue = nativeScrollRef.current
    if (lines) {
      if (queue.lines * lines < 0) queue.lines = 0
      queue.lines = Math.max(-100, Math.min(100, queue.lines + lines))
      queue.lastEvent = performance.now()
    } else if (performance.now() - queue.lastEvent > 120) {
      queue.lines = 0 // Do not keep scrolling after a slow connection catches up.
    }
    // Pipeline a bounded number of frame-sized gestures instead of waiting a
    // network round trip between each update. WebSocket preserves their order.
    if (queue.inFlight >= 8 || streamRef.current === null || !queue.lines) return
    const amount = queue.lines
    const streamID = streamRef.current
    queue.lines = 0
    queue.inFlight++
    void client.call('terminal.scroll', { stream_id: streamID, lines: amount, ...wheelPositionRef.current }).then(() => {
      queue.inFlight--
      if (!mountedRef.current || nativeScrollRef.current !== queue || streamRef.current !== streamID) return
      setHistoryError('')
      if (queue.lines) scrollWheelRef.current(0)
    }).catch((error) => {
      queue.inFlight--
      queue.lines = 0 // Never replay a gesture whose outcome is uncertain.
      if (mountedRef.current && nativeScrollRef.current === queue && streamRef.current === streamID) setHistoryError(error instanceof Error ? error.message : '终端滚动失败，请重试')
    })
  }
  const [imageFeedback, setImageFeedback] = useState<{ message: string; failed?: boolean; pending?: boolean; files?: File[] } | null>(null)
  const imageInputRef = useRef<HTMLInputElement>(null)
  const imageQueueRef = useRef<Promise<void>>(Promise.resolve())
  const uploadImagesRef = useRef<(files: File[]) => void>(() => {})
  const mountedRef = useRef(false)
  const writeSessionRef = useRef({ pending: 0, waiters: [] as Array<{ kind: 'frame' | 'fit' | 'history' | 'dispose', run: () => void, drop?: () => void }>, pumping: false, closed: false })
  const pumpTerminalIdle = () => {
    const session = writeSessionRef.current
    if (session.pumping) return
    session.pumping = true
    try {
      while (session.pending === 0 && session.waiters.length) session.waiters.shift()!.run()
    } finally {
      session.pumping = false
    }
  }
  const whenTerminalIdle = (run: () => void, options?: { kind?: 'frame' | 'fit' | 'history' | 'dispose', drop?: () => void }) => {
    const session = writeSessionRef.current
    const kind = options?.kind ?? 'frame'
    if (kind === 'fit' || kind === 'history') {
      // Local resizes and history jobs coalesce; terminal frames are never discarded.
      session.waiters = session.waiters.filter((waiter) => waiter.kind !== kind)
    }
    session.waiters.push({ kind, run, drop: options?.drop })
    pumpTerminalIdle()
  }
  const writeTerminal = (terminal: Terminal, data: string | Uint8Array, done?: () => void) => {
    const session = writeSessionRef.current
    if (session.closed || termRef.current !== terminal) {
      done?.()
      return
    }
    session.pending++
    terminal.write(data, () => {
      session.pending = Math.max(0, session.pending - 1)
      done?.()
      pumpTerminalIdle()
    })
  }
  const searchRef = useRef<SearchAddon | null>(null)
  // 只在本组件首次打开终端流之前暂存输入；流打开过以后，断流/重连期间的输入一律不暂存、不补发。
  // 断线前后远端状态不确定（之前的输入是否送达、屏幕是否已变化），重连后自动补发的按键
  // 可能落在用户没看到的界面上，所以只提示，让用户看清当前画面后再输入。
  const pendingInputRef = useRef<string[]>([])
  const pendingInputSizeRef = useRef(0)
  const streamOpenedRef = useRef(false)
  const revealCursorRef = useRef<() => void>(() => {})
  revealCursorRef.current = () => {
    const terminal = termRef.current, viewport = viewportRef.current
    const screen = hostRef.current?.querySelector<HTMLElement>('.xterm-screen')
    if (!terminal || !viewport || !screen || historyRef.current.active) return
    const screenRect = screen.getBoundingClientRect(), viewportRect = viewport.getBoundingClientRect()
    const cellWidth = screenRect.width / terminal.cols, cellHeight = screenRect.height / terminal.rows
    const left = screenRect.left - viewportRect.left + viewport.scrollLeft + terminal.buffer.active.cursorX * cellWidth
    const top = screenRect.top - viewportRect.top + viewport.scrollTop + terminal.buffer.active.cursorY * cellHeight
    if (left < viewport.scrollLeft) viewport.scrollLeft = left
    else if (left + cellWidth > viewport.scrollLeft + viewport.clientWidth) viewport.scrollLeft = left + cellWidth - viewport.clientWidth
    if (top < viewport.scrollTop) viewport.scrollTop = top
    else if (top + cellHeight > viewport.scrollTop + viewport.clientHeight) viewport.scrollTop = top + cellHeight - viewport.clientHeight
  }
  // 键栏粘滞修饰键只作用于本地 xterm 键入的下一个键；键栏自己的按键在工作台里换算。
  const transformInputRef = useRef(transformInput)
  transformInputRef.current = transformInput
  const requestInputRef = useRef<(data: string) => void>(() => {})
  requestInputRef.current = (data: string) => {
    if (inputBlockedRef.current || transitionRef.current) return
    if (historyRef.current.active) returnToLiveRef.current()
    revealCursorRef.current()
    if (streamRef.current == null) {
      if (streamOpenedRef.current) setHistoryError(INPUT_NOT_SENT)
      else if (pendingInputSizeRef.current + data.length <= 32 * 1024) {
        pendingInputRef.current.push(data)
        pendingInputSizeRef.current += data.length
      }
      return
    }
    // 主机连接断开后、新流打开前 streamRef 仍是旧流，发送会失败：同样只提示，不暂存。
    if (!client.sendInput(streamRef.current, data)) setHistoryError(INPUT_NOT_SENT)
  }

  // Herdr 按键接口（如 Shift+Enter）不经过终端流：硬件按键和键栏粘滞修饰键共用这一处。
  // 断流或尚未连上时不发，否则会排到还在等待的正文之前；只提示，不排队重放。
  const sendKeyRef = useRef<(key: string) => void>(() => {})
  sendKeyRef.current = (key: string) => {
    // 按实际按键描述（`shift+enter` → `Shift+Enter`），键栏也会经这里发其他组合键。
    const label = key.split('+').map((part) => part.length <= 1 ? part.toUpperCase() : part[0].toUpperCase() + part.slice(1)).join('+')
    if (transitionRef.current) return
    if (inputBlockedRef.current || streamRef.current == null) {
      setHistoryError(`终端未连接，${label} 未发送，请重连后重试`)
      return
    }
    if (historyRef.current.active) returnToLiveRef.current()
    revealCursorRef.current()
    void client.call('pane.send_keys', { pane_id: pane.pane_id, keys: [key] }).catch((error) => {
      if (mountedRef.current) setHistoryError(error instanceof Error ? error.message : `无法发送 ${label}，请检查连接后重试`)
    })
  }

  returnToLiveRef.current = () => {
    historyRef.current.generation++
    historyRef.current.active = false
    historyRef.current.loading = false
    historyRef.current.delta = 0
    setHistoryActive(false)
    if (streamRef.current !== null) {
      client.closeTerminal(streamRef.current)
      streamRef.current = null
    }
    // Live deltas were skipped in history. Reopen for a full authoritative frame.
    setStreamGeneration((value) => value + 1)
  }

  const loadHistorySnapshot = (lines = 0, after?: () => void) => {
    const terminal = termRef.current
    if (!terminal) return
    const history = historyRef.current
    if (history.active && !history.loading) { after?.(); return }
    if (history.loading) { history.delta += lines; return }
    history.active = true
    history.loading = true
    history.delta = lines
    const generation = ++history.generation
    setHistoryActive(true)
    setHistoryError('')
    // Herdr caps one pane.read at 1000 lines; asking for more returns the same 1000.
    void client.call<{ read: { text: string; truncated?: boolean } }>('pane.read', { pane_id: pane.pane_id, source: 'recent', format: 'ansi', lines: HISTORY_READ_LINES }).then(({ read }) => {
      if (!mountedRef.current || history.generation !== generation || termRef.current !== terminal) return
      whenTerminalIdle(() => {
        if (!mountedRef.current || history.generation !== generation || termRef.current !== terminal) return
        terminal.options.scrollback = 10000
        // Herdr's formatted snapshots use LF, while live PTY frames use explicit
        // cursor positioning. Restore CR only for snapshot line separators.
        writeTerminal(terminal, `\x1bc\x1b[?25l${read.text.replace(/\r?\n/g, '\r\n')}`, () => {
          if (history.generation !== generation || termRef.current !== terminal) return
          terminal.scrollToBottom()
          terminal.scrollLines(history.delta)
          history.loading = false
          history.delta = 0
          after?.()
          if (searchOpenRef.current && searchQueryRef.current) searchRef.current?.findNext(searchQueryRef.current)
        })
      }, { kind: 'history' })
    }).catch((error) => {
      if (!mountedRef.current || history.generation !== generation) return
      setHistoryError(error instanceof Error ? error.message : '无法读取历史记录，请重试')
      returnToLiveRef.current()
    })
  }

  scrollHistoryRef.current = (lines: number) => {
    const terminal = termRef.current
    if (!terminal) return
    const history = historyRef.current
    if (history.loading) { history.delta += lines; return }
    if (history.active) {
      terminal.scrollLines(lines)
      if (lines > 0 && terminal.buffer.active.viewportY >= terminal.buffer.active.baseY) returnToLiveRef.current()
      return
    }
    if (lines >= 0) return
    loadHistorySnapshot(lines)
  }

  const openSearch = () => {
    loadHistorySnapshot(0)
    setSearchOpen(true)
    setToolbarOpen(false)
  }

  const closeSearch = () => {
    setSearchOpen(false)
    setSearchResults({ index: -1, count: 0 })
    requestAnimationFrame(() => { if (directInputRef.current) termRef.current?.focus() })
  }

  const runSearch = (query: string, direction: 'next' | 'previous') => {
    if (!query) return
    setSearchQuery(query)
    searchQueryRef.current = query
    if (direction === 'previous') searchRef.current?.findPrevious(query)
    else searchRef.current?.findNext(query)
  }

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false; historyRef.current.generation++ }
  }, [])

  useEffect(() => {
    if (!imageFeedback || imageFeedback.failed || imageFeedback.pending) return
    const timer = window.setTimeout(() => setImageFeedback(null), 3500)
    return () => window.clearTimeout(timer)
  }, [imageFeedback])

  useEffect(() => {
    if (!copyStatus) return
    const timer = window.setTimeout(() => setCopyStatus(''), 3500)
    return () => window.clearTimeout(timer)
  }, [copyStatus])

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    for (const node of host.querySelectorAll<HTMLElement>('.xterm, .xterm-rows')) {
      node.style.userSelect = textSelectMode ? 'text' : ''
      node.style.setProperty('-webkit-user-select', textSelectMode ? 'text' : '')
    }
    if (!textSelectMode) window.getSelection()?.removeAllRanges()
  }, [textSelectMode])

  const copyScreen = async () => {
    try {
      const { read } = await client.call<{ read: { text: string } }>('pane.read', { pane_id: pane.pane_id, source: 'visible', format: 'text' })
      const text = read?.text || ''
      if (!text) { setCopyStatus('当前屏幕没有可复制的文本'); return }
      if (window.isSecureContext && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text)
        setCopyStatus('已复制屏幕文本')
        return
      }
      setCopyFallback(text)
    } catch (error) {
      setCopyStatus(error instanceof Error ? error.message : '无法读取屏幕文本，请重试')
    }
  }

  uploadImagesRef.current = (files: File[]) => {
    if (!files.length) return
    if (transitionRef.current) {
      setImageFeedback({ message: `${transitionRef.current}后再粘贴图片。`, failed: true, files })
      return
    }
    if (historyRef.current.active) returnToLiveRef.current()
    // Serialize paste gestures so slow uploads cannot reverse attachment order.
    imageQueueRef.current = imageQueueRef.current.then(async () => {
      if (!mountedRef.current) return
      if (files.some((file) => file.size > MAX_IMAGE_SIZE)) {
        setImageFeedback({ message: '图片大小超过 20MB 限制，请选择较小的图片。', failed: true })
        return
      }
      for (let index = 0; index < files.length; index++) {
        try {
          setImageFeedback({ message: `正在粘贴图片 ${index + 1}/${files.length}…`, pending: true })
          await api.pasteImage(client.getHostID(), pane.pane_id, files[index], true)
        } catch (error) {
          if (mountedRef.current) setImageFeedback({ message: error instanceof Error ? error.message : '图片粘贴失败，请重试。', failed: true, files: files.slice(index) })
          return
        }
      }
      if (mountedRef.current) setImageFeedback({ message: `${files.length} 张图片已粘贴` })
    })
  }

  const fitTerminal = () => {
    const terminal = termRef.current
    const host = hostRef.current
    const viewport = viewportRef.current
    // 对话视图覆盖时不动 xterm 尺寸，也不向远端发送 resize；切回终端时再补齐。
    if (!mountedRef.current || overlayModeRef.current || writeSessionRef.current.closed || !terminal || !host || !viewport || !fontMeasureRef.current) return
    const style = getComputedStyle(host)
    // Padding on the scroll viewport is not grid space either; the grid must
    // never claim columns hidden under a notch or the home indicator.
    const inset = getComputedStyle(viewport)
    const width = viewport.clientWidth - parseFloat(inset.paddingLeft || '0') - parseFloat(inset.paddingRight || '0') - parseFloat(style.paddingLeft || '0') - parseFloat(style.paddingRight || '0')
    const measuredHeight = viewport.clientHeight - parseFloat(inset.paddingTop || '0') - parseFloat(inset.paddingBottom || '0') - parseFloat(style.paddingTop || '0') - parseFloat(style.paddingBottom || '0')
    // A software keyboard only covers the pane: keep the rows and the font of
    // the uncovered pane and let the frame pan to the cursor instead of making
    // Herdr and the agent reflow twice for every keyboard toggle.
    const stable = stableBoundsRef.current
    const covered = coveredRef.current && stable.height > measuredHeight && Math.abs(stable.width - width) < 1
    if (!covered) stableBoundsRef.current = { width, height: measuredHeight }
    const bounds = {
      width,
      height: covered ? stable.height : measuredHeight,
      dpr: window.devicePixelRatio || 1,
      lineHeight: terminal.options.lineHeight || 1, letterSpacing: terminal.options.letterSpacing || 0,
    }
    // Font size and zoom are one budget: fitting searches up to 字号 × 缩放 and
    // the result is rendered as-is, so a raised zoom can never push the grid
    // past the pane. Below the zoom ceiling only the fixed-size view scrolls.
    const maxFontSize = display.fontSize * display.zoom / 100
    const size = responsiveTerminalSize(bounds, fontMeasureRef.current.measure, maxFontSize)
    desiredSizeRef.current = size
    const controlsSize = controlStateRef.current.state === 'owned'
    const observed = observedGridRef.current
    const cols = Math.max(10, observed?.cols || sourceCols || terminal.cols)
    const rows = Math.max(3, observed?.rows || sourceRows || terminal.rows)
    const grid = { ...bounds, cols, rows }
    // Auto keeps the complete terminal, else its full width, visible while the
    // fitted font stays readable; below the floor it keeps the fixed size.
    const auto = display.mode === 'auto' ? autoFitLayout(grid, fontMeasureRef.current.measure, maxFontSize, compact ? COMPACT_AUTO_FIT_MIN_FONT_SIZE : AUTO_FIT_MIN_FONT_SIZE) : null
    const fitted = display.mode === 'fit' ? fittedTerminalFont(grid, fontMeasureRef.current.measure, maxFontSize) : auto?.fontSize ?? null
    const cropToFixedSize = display.mode === 'fixed' || (display.mode === 'auto' && auto === null)
    const baseSize = controlsSize || cropToFixedSize ? maxFontSize : fitted
    const fontSize = baseSize === null ? null : Math.round(baseSize * 100) / 100
    if (fontSize !== null && terminal.options.fontSize !== fontSize) terminal.options.fontSize = fontSize
    const applyResize = () => {
      if (termRef.current !== terminal || writeSessionRef.current.closed) return
      if (terminal.cols !== cols || terminal.rows !== rows) terminal.resize(cols, rows)
    }
    // Only authoritative frames change the live grid, including while a
    // controller is waiting for Herdr to apply its newly measured target.
    if (!controlsSize || streamRef.current === null) {
      const sizeChanged = terminal.cols !== cols || terminal.rows !== rows
      const hasQueuedFit = writeSessionRef.current.waiters.some((waiter) => waiter.kind === 'fit')
      if (writeSessionRef.current.pending === 0) applyResize()
      else if (sizeChanged || hasQueuedFit) whenTerminalIdle(applyResize, { kind: 'fit' })
    }
    if (size && controlsSize && !restoringRef.current) {
      if (streamRef.current !== null && (sentSizeRef.current.cols !== size.cols || sentSizeRef.current.rows !== size.rows)) {
        window.clearTimeout(resizeTimerRef.current)
        resizeTimerRef.current = window.setTimeout(() => {
          if (streamRef.current === null || controlStateRef.current.state !== 'owned' || restoringRef.current || !pageVisible() || overlayModeRef.current) return
          const next = desiredSizeRef.current
          if (!next || (next.cols === sentSizeRef.current.cols && next.rows === sentSizeRef.current.rows)) return
          setResizeStatus(null)
          client.resize(streamRef.current, next.cols, next.rows)
          sentSizeRef.current = next
        }, RESIZE_SETTLE_MS)
      }
    }
    if (fontSize !== null) onFontSizeChange?.(fontSize)
    if (fontSize !== null && bounds.width > 0 && bounds.height > 0) {
      const metrics = fontMeasureRef.current.measure(fontSize)
      // Width decides whether text is cut off; a taller frame simply pans, and
      // a covered pane is expected to pan while the keyboard is up.
      const cropX = Boolean(!controlsSize && metrics && cols * metrics.width > bounds.width + 0.5)
      const cropY = Boolean(!controlsSize && metrics && rows * metrics.height > bounds.height + 0.5)
      // State the size the complete view would produce, so the jump below the
      // readable floor is a deliberate choice instead of a surprise.
      const fit = cropX || cropY ? fittedTerminalFont(grid, fontMeasureRef.current.measure, display.fontSize) : null
      const capacity = size ? { cols: size.cols, rows: size.rows } : null
      setGridView((current) => current && current.cols === cols && current.rows === rows && current.fontSize === fontSize && current.fit === fit && current.cropX === cropX && current.cropY === cropY && current.capacity?.cols === capacity?.cols && current.capacity?.rows === capacity?.rows
        ? current : { cols, rows, fontSize, fit, cropX, cropY, capacity })
    }
  }
  fitRef.current = fitTerminal

  // Fit the final sidebar layout before the next paint, so xterm's scheduled
  // render sees only the final font instead of several visible trial sizes.
  useLayoutEffect(() => { fitTerminal() }, [layoutVersion, sourceCols, sourceRows, display.fontSize, display.zoom, display.mode, active, overlayMode, controlling, compact, keyboardInset])
  // With the keyboard up the covered frame pans; keep the cursor, which is the
  // agent's input line, in the part that is still visible.
  useEffect(() => {
    if (!keyboardInset || !active) return
    const frame = window.requestAnimationFrame(() => revealCursorRef.current())
    return () => window.cancelAnimationFrame(frame)
  }, [keyboardInset, active])

  useEffect(() => {
    if (!hostRef.current) return
    const terminal = new Terminal({
      allowProposedApi: true, cursorBlink: true, cursorStyle: 'block', cursorInactiveStyle: 'outline',
      fontFamily: resolvedTerminalFontFamily(hostRef.current), fontSize: 14, lineHeight: 1,
      scrollback: 0, theme, minimumContrastRatio: enhancedContrast ? 4.5 : 1, convertEol: false,
      macOptionIsMeta: optionAsMeta, macOptionClickForcesSelection: optionAsMeta, screenReaderMode,
    })
    const unicode = new Unicode11Addon()
    const search = new SearchAddon()
    terminal.loadAddon(unicode)
    terminal.loadAddon(search)
    search.onDidChangeResults?.((result) => {
      if (mountedRef.current) setSearchResults({ index: result.resultIndex, count: result.resultCount })
    })
    terminal.loadAddon(new WebLinksAddon((event, uri) => {
      event.preventDefault()
      if (!(event.metaKey || event.ctrlKey)) return
      const url = new URL(uri)
      if (!['http:', 'https:'].includes(url.protocol)) return
      void confirm(`将在新窗口打开以下链接：\n${url.href}`, { title: '打开外部链接', confirmLabel: '打开链接', danger: false, onConfirm: () => { window.open(url.href, '_blank', 'noopener,noreferrer') } })
    }, {
      hover: () => { hostRef.current?.setAttribute('data-tooltip', 'Cmd/Ctrl+点击打开') },
      leave: () => { hostRef.current?.removeAttribute('data-tooltip') },
    }))
    terminal.unicode.activeVersion = '11'
    terminal.open(hostRef.current)
    const helper = hostRef.current.querySelector('textarea')
    if (helper) helper.setAttribute('aria-label', `${name} 终端输入`)
    void whenFontsReady().then(() => { if (mountedRef.current && termRef.current === terminal) fitRef.current() })
    terminal.attachCustomKeyEventHandler((event) => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && ['+', '=', '-', '0'].includes(event.key)) {
        return false // Preserve the browser's page zoom and reset shortcuts.
      }
      const openFind = (event.metaKey && !event.ctrlKey && !event.altKey && event.key.toLowerCase() === 'f')
        || (event.ctrlKey && event.shiftKey && !event.metaKey && event.key.toLowerCase() === 'f')
      if (openFind) {
        event.preventDefault()
        if (event.type === 'keydown' && activeRef.current) openSearch()
        return false
      }
      if (searchOpenRef.current && event.key === 'Escape') {
        event.preventDefault()
        if (event.type === 'keydown') closeSearch()
        return false
      }
      if (event.key === 'Enter' && event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey && !event.isComposing) {
        event.preventDefault()
        event.stopPropagation()
        if (event.type === 'keydown') sendKeyRef.current('shift+enter')
        return false
      }
      if ((event.ctrlKey || event.metaKey) && (event.key === 'v' || event.key === 'V')) {
        return false
      }
      return true
    })
    termRef.current = terminal
    writeSessionRef.current = { pending: 0, waiters: [], pumping: false, closed: false }
    fontMeasureRef.current = createFontMeasure(hostRef.current, terminal.options.fontFamily!)
    searchRef.current = search
    const inputDisposable = terminal.onData((data) => {
      // transformInput 可以把按键改走 Herdr 按键接口，此时返回空串，不再写字节。
      const next = transformInputRef.current?.(data) ?? data
      if (next) requestInputRef.current(next)
    })
    const host = hostRef.current
    const revealCursor = () => revealCursorRef.current()
    // Scroll gestures use the outer viewport and the public terminal APIs.
    // A delayed native inner-viewport event after RIS can divide by xterm's
    // temporarily zero row height and poison its visible offset with NaN.
    const ignoreInnerScroll = (event: Event) => {
      if (event.target instanceof Element && event.target.classList.contains('xterm-viewport')) event.stopImmediatePropagation()
    }
    host.addEventListener('focusin', revealCursor)
    host.addEventListener('scroll', ignoreInnerScroll, true)
    return () => {
      const session = writeSessionRef.current
      for (const waiter of session.waiters) waiter.drop?.()
      session.waiters = [{ kind: 'dispose', run: () => {
        session.closed = true
        session.waiters.length = 0
        inputDisposable.dispose()
        host.removeEventListener('focusin', revealCursor)
        host.removeEventListener('scroll', ignoreInnerScroll, true)
        fontMeasureRef.current?.dispose()
        fontMeasureRef.current = null
        if (streamRef.current != null) client.closeTerminal(streamRef.current)
        terminal.dispose()
        if (termRef.current === terminal) termRef.current = null
      } }]
      pumpTerminalIdle()
    }
  }, [])

  useEffect(() => {
    if (!onControlReady) return
    onControlReady((data) => requestInputRef.current(data), (key) => sendKeyRef.current(key))
    return () => onControlReady(null)
  }, [onControlReady])

  useEffect(() => {
    const helper = hostRef.current?.querySelector('textarea')
    if (helper) helper.setAttribute('aria-label', `${name} 终端输入`)
  }, [name])

  useEffect(() => {
    if (!onSurfaceReady) return
    onSurfaceReady({
      copy: async () => {
        const text = termRef.current?.getSelection() || ''
        if (!text) throw new Error('没有选中的终端文本。请先选择后再复制。')
        if (clipboardBlocked() || !navigator.clipboard.writeText) throw new Error('当前页面不能使用剪贴板。请改用 HTTPS 或 localhost，或使用系统复制快捷键。')
        await navigator.clipboard.writeText(text)
      },
      paste: async () => {
        if (clipboardBlocked() || !navigator.clipboard.readText) throw new Error('当前页面不能使用剪贴板。请改用 HTTPS 或 localhost，或使用系统粘贴快捷键。')
        const text = await navigator.clipboard.readText()
        if (text) requestInputRef.current(text)
      },
      selectAll: () => { termRef.current?.selectAll() },
      clearSelection: () => { termRef.current?.clearSelection() },
      openSearch: () => { onFocus(); openSearch() },
      hasSelection: () => termRef.current?.hasSelection() ?? false,
    })
    return () => onSurfaceReady(null)
  }, [onSurfaceReady, onFocus])

  useEffect(() => {
    if (!termRef.current) return
    termRef.current.options.theme = theme
    termRef.current.options.minimumContrastRatio = enhancedContrast ? 4.5 : 1
    termRef.current.options.macOptionIsMeta = optionAsMeta
    termRef.current.options.macOptionClickForcesSelection = optionAsMeta
    termRef.current.options.screenReaderMode = screenReaderMode
    termRef.current.refresh(0, termRef.current.rows - 1)
  }, [theme, enhancedContrast, optionAsMeta, screenReaderMode])

  useEffect(() => {
    const unsubscribe = client.onTerminalControl(pane.pane_id, (state) => {
      const previous = controlStateRef.current.state
      // 收到事件即让旧观察失效，即使其他窗口在下次轮询前已经释放。
      // 本窗口的 pending → owned 流程仍沿用原来的操作代次。
      if (state.state === 'other' || state.state === 'blocked') sizingEpochRef.current++
      if (state.state !== 'available') setReclaimedGrid(null)
      controlStateRef.current = state
      setControlState(state)
      if (previous === 'other' && state.state === 'available') setStrandedByOther(true)
      else if (state.state !== 'available') setStrandedByOther(false)
      if (state.state !== 'owned') {
        window.clearTimeout(resizeTimerRef.current)
        setResizeStatus(null)
      }
    })
    const unsubscribeResize = client.onTerminalResize((next) => {
      if (next.stream_id === streamRef.current) setResizeStatus(next)
    })
    return () => { unsubscribe(); unsubscribeResize() }
  }, [client, pane.pane_id, connectionEpoch])

  // 换到另一个 pane 等同于重新首开：旧 pane 的暂存输入不能发到新 pane。
  useEffect(() => () => {
    streamOpenedRef.current = false
    pendingInputRef.current = []
    pendingInputSizeRef.current = 0
  }, [pane.pane_id])

  useEffect(() => {
    if ((compact && !active) || overlayMode || !connected) releaseSizing()
  }, [active, compact, overlayMode, connected])

  useEffect(() => {
    const visibility = () => { if (!pageVisible()) releaseSizing() }
    const hide = () => releaseSizing()
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('pagehide', hide)
    const fit = () => fitRef.current()
    window.visualViewport?.addEventListener('resize', fit)
    return () => {
      document.removeEventListener('visibilitychange', visibility)
      window.removeEventListener('pagehide', hide)
      window.visualViewport?.removeEventListener('resize', fit)
    }
  }, [client])

  useEffect(() => {
    if (!connectionEpoch || !termRef.current) return
    let cancelled = false
    let firstFrame = true
    let resetStream = true
    let unsubscribe = () => {}
    const open = async () => {
      sizingEpochRef.current++
      if (streamRef.current != null) client.closeTerminal(streamRef.current)
      streamRef.current = null
      inputBlockedRef.current = false
      setStreamFailed(false)
      setStatus('正在连接终端…')
      observedGridRef.current = null
      setObservedGrid(null)
      setReclaimedGrid(null)
      setSizingNotice('')
      fitRef.current()
      const terminal = termRef.current!
      applyStdin()
      const failed = (reason: string) => {
        if (cancelled) return
        inputBlockedRef.current = true
        streamRef.current = null
        terminal.options.disableStdin = true
        pendingInputRef.current = []
        pendingInputSizeRef.current = 0
        setStatus('终端连接已关闭：' + reason)
        setStreamFailed(true)
      }
      try {
        const cols = Math.max(10, sourceColsRef.current || terminal.cols)
        const rows = Math.max(3, sourceRowsRef.current || terminal.rows)
        sentSizeRef.current = { cols, rows }
        const streamID = await client.openTerminal(pane.pane_id, cols, rows)
        if (cancelled) { client.closeTerminal(streamID); return }
        streamRef.current = streamID
        streamOpenedRef.current = true
        // 流已恢复，断线期间的“输入未发送”提示随之失效；其他提示保留。
        setHistoryError((current) => current === INPUT_NOT_SENT ? '' : current)
        setStatus('可输入')
        unsubscribe = client.onTerminal(streamID, (frame) => {
          if (historyRef.current.active) { client.acknowledge(streamID, frame.seq); return }
          const ack = () => client.acknowledge(streamID, frame.seq)
          const validFrame = frame.cols >= 10 && frame.rows >= 3
          if (resetStream && (!frame.full || !validFrame)) { ack(); return }
          const followObserved = validFrame
          const needsResize = validFrame && (terminal.cols !== frame.cols || terminal.rows !== frame.rows)
          const deliver = () => {
            if (cancelled || writeSessionRef.current.closed || termRef.current !== terminal) return
            if (historyRef.current.active) { ack(); return }
            if (followObserved) {
              observedGridRef.current = { cols: frame.cols, rows: frame.rows }
              setObservedGrid((current) => current?.cols === frame.cols && current.rows === frame.rows ? current : { cols: frame.cols, rows: frame.rows })
            }
            if (validFrame && (terminal.cols !== frame.cols || terminal.rows !== frame.rows)) {
              terminal.resize(frame.cols, frame.rows)
              if (followObserved) fitRef.current()
            }
            let bytes: string | Uint8Array = frame.ansi
            if (resetStream) {
              // Reset once, in the same parser write as the new stream's first
              // image. Synchronous reset() can paint a blank frame before write().
              // Later full frames are repaints and preserve terminal cursor modes.
              resetStream = false
              terminal.options.scrollback = 0
              bytes = new Uint8Array(frame.ansi.length + 2)
              bytes.set([0x1b, 0x63])
              bytes.set(frame.ansi, 2)
            }
            writeTerminal(terminal, bytes, () => {
              ack()
              if (firstFrame) { firstFrame = false; revealCursorRef.current() }
            })
          }
          const session = writeSessionRef.current
          if (session.pending !== 0 && (needsResize || resetStream || session.waiters.length > 0)) {
            whenTerminalIdle(deliver, { kind: 'frame', drop: ack })
            return
          }
          deliver()
        }, failed)
        fitRef.current() // The viewport may have changed while opening the stream.
        if (!inputBlockedRef.current && pendingInputRef.current.length > 0) {
          if (!pendingInputRef.current.every((data) => client.sendInput(streamID, data))) setHistoryError(INPUT_NOT_SENT)
          pendingInputRef.current = []
          pendingInputSizeRef.current = 0
        }
      } catch (reason) {
        failed(reason instanceof Error ? reason.message : '请检查远程 Herdr 后重试')
      }
    }
    void open()
    return () => {
      cancelled = true
      window.clearTimeout(resizeTimerRef.current)
      inputBlockedRef.current = true
      unsubscribe()
      if (streamRef.current != null) {
        client.closeTerminal(streamRef.current)
        streamRef.current = null
      }
    }
  }, [client, pane.pane_id, connectionEpoch, streamGeneration])

  useEffect(() => {
    applyStdin()
    const becameDirect = directInput && !wasDirectInputRef.current
    wasDirectInputRef.current = directInput
    const becameActive = active && !wasActiveRef.current
    wasActiveRef.current = active
    const focusRequested = inputFocusRequest !== previousFocusRequest.current
    previousFocusRequest.current = inputFocusRequest
    if (directInput && !overlayMode && (becameDirect || focusRequested || becameActive) && active && !inputBlockedRef.current && !isLocalInputTarget(document.activeElement)) {
      revealCursorRef.current()
      termRef.current?.focus()
    }
    const host = hostRef.current
    if (!host || directInput) return
    // Local and direct input work side by side: while the local box is in use,
    // tapping the terminal makes it the keyboard target, so keys, Tab
    // completion, arrows and Ctrl combinations go straight to the task. This
    // component never focuses the terminal itself in local mode, so any focus
    // here comes from the user. A chat overlay or a closed stream still refuse it.
    const claim = (event: FocusEvent) => {
      const target = event.target
      if (!(target instanceof HTMLTextAreaElement && target.classList.contains('xterm-helper-textarea'))) return
      if (inputBlockedRef.current || overlayModeRef.current || !onDirectInputRef.current) { target.blur(); return }
      onDirectInputRef.current()
    }
    host.addEventListener('focusin', claim)
    return () => host.removeEventListener('focusin', claim)
  }, [directInput, inputFocusRequest, connectionEpoch, streamGeneration, active, overlayMode])

  // 进入对话视图：停止光标闪烁、收起搜索、把焦点移出 xterm，并刷新一次尺寸；
  // 切回终端：恢复光标、重新 fit（期间远端尺寸未被改动）。不触碰 stream/ack。
  useEffect(() => {
    const terminal = termRef.current
    applyStdin()
    if (!overlayMode) {
      if (terminal) terminal.options.cursorBlink = true
      fitRef.current()
      return
    }
    if (terminal) terminal.options.cursorBlink = false
    setSearchOpen(false)
    const helper = hostRef.current?.querySelector('textarea')
    if (helper instanceof HTMLTextAreaElement) helper.blur()
  }, [overlayMode, connectionEpoch, streamGeneration])

  useEffect(() => { applyStdin() }, [transitionNotice])

  useEffect(() => {
    const viewport = viewportRef.current
    if (!viewport) return
    const observer = new ResizeObserver(() => fitTerminal())
    observer.observe(viewport)
    return () => { observer.disconnect() }
  }, [client, sourceCols, sourceRows, display.fontSize, display.zoom, display.mode, active, compact])

  useEffect(() => {
    const host = hostRef.current
    const viewport = viewportRef.current
    if (!host || !viewport) return
    let queuedLines = 0
    let pixels = 0
    let timer = 0
    let queueGeneration = ''
    const generation = () => `${connectionEpochRef.current}:${streamRef.current}`
    const flush = () => {
      timer = 0
      if (queueGeneration !== generation()) { queuedLines = 0; pixels = 0; return }
      const lines = Math.min(100, Math.abs(queuedLines))
      if (lines) scrollWheelRef.current(Math.sign(queuedLines) * lines)
      queuedLines -= Math.sign(queuedLines) * lines
      if (queuedLines) timer = window.requestAnimationFrame(flush)
    }
    const queuePixels = (deltaY: number, clientX: number, clientY: number) => {
      if (queueGeneration !== generation()) { queuedLines = 0; pixels = 0; queueGeneration = generation() }
      const screen = host.querySelector<HTMLElement>('.xterm-screen')?.getBoundingClientRect()
      const terminal = termRef.current
      if (screen && terminal && screen.width && screen.height) wheelPositionRef.current = {
        column: Math.max(0, Math.min(terminal.cols - 1, Math.floor((clientX - screen.left) * terminal.cols / screen.width))),
        row: Math.max(0, Math.min(terminal.rows - 1, Math.floor((clientY - screen.top) * terminal.rows / screen.height))),
      }
      const row = host.querySelector<HTMLElement>('.xterm-rows > div')
      const lineHeight = Math.max(1, row?.getBoundingClientRect().height || 16)
      if (pixels * deltaY < 0) pixels = 0
      if (queuedLines * deltaY < 0) queuedLines = 0
      pixels += deltaY
      const lines = Math.trunc(pixels / lineHeight)
      pixels -= lines * lineHeight
      queuedLines = Math.max(-100, Math.min(100, queuedLines + lines))
      if (queuedLines && !timer) timer = window.requestAnimationFrame(flush)
    }
    const canPan = (deltaY: number) => {
      const max = Math.max(0, viewport.scrollHeight - viewport.clientHeight)
      if (max <= 1) return false
      return deltaY < 0 ? viewport.scrollTop > 1 : viewport.scrollTop < max - 1
    }
    const screenClipped = (deltaY: number) => {
      const screen = host.querySelector<HTMLElement>('.xterm-screen')
      if (!screen?.getClientRects().length) return canPan(deltaY)
      const box = screen.getBoundingClientRect()
      const view = viewport.getBoundingClientRect()
      return deltaY < 0 ? box.top < view.top - 1 : box.bottom > view.bottom + 1
    }
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey) { event.stopImmediatePropagation(); return }
      if (!event.deltaY || event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) { event.stopImmediatePropagation(); return }
      if (canPan(event.deltaY) && screenClipped(event.deltaY)) {
        event.stopImmediatePropagation()
        return
      }
      event.preventDefault()
      event.stopImmediatePropagation()
      const lineHeight = Math.max(1, host.querySelector<HTMLElement>('.xterm-rows > div')?.getBoundingClientRect().height || 16)
      const unit = event.deltaMode === 1 ? lineHeight : event.deltaMode === 2 ? viewport.clientHeight : 1
      queuePixels(event.deltaY * unit, event.clientX, event.clientY)
    }
    viewport.addEventListener('wheel', wheel, { capture: true, passive: false })
    const cancelQueuedScroll = () => {
      pixels = 0
      queuedLines = 0
      window.cancelAnimationFrame(timer)
      timer = 0
      nativeScrollRef.current.lines = 0
    }
    // Pinch previews with a transform and commits one font change on release,
    // so a controller sends at most one remote resize per gesture.
    let pinch: { base: number; scale: number; anchor: { col: number; row: number; x: number; y: number } | null } | null = null
    const resetPinch = () => {
      host.style.transform = ''
      host.style.transformOrigin = ''
      host.style.willChange = ''
      pinch = null
    }
    const pinchBounds = (base: number) => ({ min: Math.max(0.25, 4 / base), max: PINCH_MAX_FONT / base })
    const detachTouch = attachTerminalTouch(viewport, {
      onScrollPixels: queuePixels, onGestureCancel: cancelQueuedScroll, getGeneration: generation,
      hasSelection: () => termRef.current?.hasSelection?.() ?? false,
      enabled: () => !textSelectModeRef.current,
      pinch: {
        start: (centerX, centerY) => {
          const terminal = termRef.current
          if (!terminal || overlayModeRef.current || !onDisplayChangeRef.current) return false
          const rect = host.getBoundingClientRect()
          const screen = host.querySelector<HTMLElement>('.xterm-screen')?.getBoundingClientRect()
          host.style.transformOrigin = `${centerX - rect.left}px ${centerY - rect.top}px`
          host.style.willChange = 'transform'
          pinch = {
            base: terminal.options.fontSize || displayRef.current.fontSize, scale: 1,
            anchor: screen && screen.width && screen.height ? { col: (centerX - screen.left) * terminal.cols / screen.width, row: (centerY - screen.top) * terminal.rows / screen.height, x: centerX, y: centerY } : null,
          }
          return true
        },
        update: (scale) => {
          if (!pinch) return
          const limits = pinchBounds(pinch.base)
          pinch.scale = Math.min(limits.max, Math.max(limits.min, scale))
          host.style.transform = `scale(${pinch.scale})`
        },
        end: () => {
          const done = pinch
          resetPinch()
          if (!done || Math.abs(done.scale - 1) < 0.05) return
          const target = done.base * done.scale
          // Pinching well below the smallest font asks for the whole grid.
          if (target < PINCH_MIN_FONT - 1) onDisplayChangeRef.current?.({ mode: 'fit', zoom: 100 })
          else onDisplayChangeRef.current?.({ mode: 'fixed', fontSize: Math.min(PINCH_MAX_FONT, Math.max(PINCH_MIN_FONT, Math.round(target))), zoom: 100 })
          // Keep the text that was under the fingers there once the new font lays out.
          const anchor = done.anchor
          if (!anchor) return
          window.requestAnimationFrame(() => window.requestAnimationFrame(() => {
            const terminal = termRef.current
            const screen = host.querySelector<HTMLElement>('.xterm-screen')?.getBoundingClientRect()
            if (!terminal || !screen?.width || !screen.height) return
            viewport.scrollLeft += screen.left + anchor.col * screen.width / terminal.cols - anchor.x
            viewport.scrollTop += screen.top + anchor.row * screen.height / terminal.rows - anchor.y
          }))
        },
        cancel: resetPinch,
      },
    })
    return () => { detachTouch(); resetPinch(); viewport.removeEventListener('wheel', wheel, true); window.cancelAnimationFrame(timer) }
  }, [client])

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const handlePaste = (event: ClipboardEvent) => {
      if (!ownsImagePaste(host, active, event)) return
      const files = clipboardImages(event.clipboardData)
      if (!files.length) return
      event.preventDefault()
      event.stopImmediatePropagation()
      onFocus()
      uploadImagesRef.current(files)
    }

    const handleDragOver = (event: DragEvent) => {
      if (event.dataTransfer?.types?.includes('Files')) {
        event.preventDefault()
      }
    }

    const handleDrop = (event: DragEvent) => {
      if (!event.dataTransfer?.types?.includes('Files')) return
      event.preventDefault()
      event.stopImmediatePropagation()
      const files = clipboardImages(event.dataTransfer)
      if (!files.length) { setImageFeedback({ message: '请选择 PNG、JPEG、WebP 或 GIF 图片。', failed: true }); return }
      onFocus()
      if (directInputRef.current) termRef.current?.focus()
      uploadImagesRef.current(files)
    }

    host.addEventListener('dragover', handleDragOver)
    host.addEventListener('drop', handleDrop, true)
    window.addEventListener('paste', handlePaste, true)

    return () => {
      host.removeEventListener('dragover', handleDragOver)
      host.removeEventListener('drop', handleDrop, true)
      window.removeEventListener('paste', handlePaste, true)
    }
  }, [client, pane.pane_id, active])

  const sizingDisabled = streamFailed || status !== '可输入' || overlayMode || !connected || (compact && !active)
  const preControlGrid = preControlGridRef.current
  const canRestoreSize = Boolean(preControlGrid && observedGrid && (preControlGrid.cols !== observedGrid.cols || preControlGrid.rows !== observedGrid.rows))
  // 尺寸偏小不能证明当前有其他客户端：刷新也会丢失本站控制历史。
  // 仅在本窗口确实观察到释放后变化、且网格仍匹配时，引导保持控制。
  const capacity = gridView?.capacity
  const fewerCols = Boolean(gridView && capacity && gridView.cols <= capacity.cols * UNDERSIZED_RATIO)
  const fewerRows = Boolean(gridView && capacity && gridView.rows <= capacity.rows * UNDERSIZED_RATIO)
  const stillReclaimed = reclaimedGrid && gridView?.cols === reclaimedGrid.cols && gridView.rows === reclaimedGrid.rows
  const undersized: PaneDisplayUndersized | null = !controlSupported || controlState.state !== 'available' ? null
    : strandedByOther && (fewerCols || (!compact && fewerRows)) ? 'site'
      : !compact && (fewerCols || fewerRows) ? stillReclaimed ? 'reclaimed' : 'unknown' : null
  const grid = gridView ? `${gridView.cols}×${gridView.rows}` : ''
  const chip: { label: string; tone: PaneDisplayTone } | null = !gridView || overlayMode || searchOpen ? null
    : controlling ? { label: `此窗口控制 ${grid}`, tone: 'owned' }
      : controlState.state === 'pending' ? { label: '正在申请尺寸…', tone: 'owned' }
        : controlState.state === 'other' ? { label: `其他窗口控制 ${grid}`, tone: 'other' }
          : gridView.cropX ? { label: `${grid} · 已裁切`, tone: 'warn' }
            : undersized ? { label: `远端 ${grid} · 较小`, tone: 'warn' }
              : compact ? { label: grid, tone: 'plain' } : null
  // The menu belongs to its chip: when a choice clears the crop, close it too so
  // it cannot reopen on its own the next time the chip appears.
  const chipShown = chip !== null
  useEffect(() => { if (!chipShown) setDisplayMenuOpen(false) }, [chipShown])
  const displayMenu = chip && <PaneDisplayMenu compact={compact} label={chip.label} tone={chip.tone} open={displayMenuOpen} onOpenChange={setDisplayMenuOpen}
    display={display} actualFontSize={gridView?.fontSize ?? null} fitFontSize={gridView?.fit ?? null} onDisplayChange={onDisplayChange}
    onChatView={compact && onViewModeChange ? () => onViewModeChange('chat') : undefined}
    onScreenView={compact && onViewModeChange ? () => onViewModeChange('screen') : undefined}
    sizing={{
      supported: controlSupported, state: controlState.state, reason: controlError || controlState.reason,
      grid: observedGrid, capacity: gridView?.capacity ?? null, previous: preControlGrid, undersized, disabled: sizingDisabled,
      onResizeOnce: () => void resizeOnce(), onTakeControl: () => void acquireSizing(), onRelease: releaseSizing, onRestoreAndRelease: () => void restoreAndRelease(),
    }}/>

  return <section className={`terminal-pane ${active ? 'terminal-pane-active' : ''} ${directInput ? '' : 'terminal-pane-composer'} ${toolbarOpen ? 'terminal-pane-tools-open' : ''} ${overlayMode ? 'terminal-pane-chat' : ''}${screenMode ? ' terminal-pane-screen' : ''} ${pane.right_click_passthrough ? 'terminal-pane-passthrough' : ''}`} data-terminal-status={status} onPointerDown={onFocus} onContextMenu={(event) => {
    const overTerminal = (event.target as HTMLElement).closest('.terminal-host')
    if (overTerminal && pane.right_click_passthrough && !event.shiftKey) {
      event.preventDefault()
      return
    }
    onContextMenu?.(event)
  }}>
    {/* Web UI 的原地终端（传了 toolsTarget）：电脑上挂进会话标题栏，手机由标题栏自己画终端工具按钮，
        尺寸状态放在画面角标。Shell 分屏（没传）：紧凑 header 固定在 pane 布局流中，Agent 名称可截断/隐藏，
        视图开关永远不会被它遮盖；手机单 pane 布局把视图开关放在顶栏，不再占一整行。 */}
    {toolsTarget !== undefined
      ? toolsTarget && createPortal(<>
        {controlling && <Button className="tool-button sizing-owner-badge" aria-label="释放尺寸控制" data-tooltip="由此窗口控制任务尺寸 · 点击释放，远端保持当前尺寸" onClick={releaseSizing}>此窗口控制尺寸</Button>}
        {onContextMenu && pane.right_click_passthrough && <Button className="tool-button" aria-label="终端操作" data-tooltip="终端操作 · Shift+右键" onClick={(event) => { event.stopPropagation(); onContextMenu(event) }}><MoreHorizontal size={16}/></Button>}
        <button type="button" ref={controlsTriggerRef} className="button tool-button" data-terminal-controls-trigger aria-label="终端工具" aria-expanded={toolbarOpen} data-tooltip="终端工具" onClick={() => setToolbarOpen(!toolbarOpen)}><MoreHorizontal size={16}/></button>
      </>, toolsTarget)
      : !compact && <div className="pane-header">
        {controlling && <Button className="tool-button sizing-owner-badge" aria-label="释放尺寸控制" data-tooltip="由此窗口控制任务尺寸 · 点击释放，远端保持当前尺寸" onClick={releaseSizing}>此窗口控制尺寸</Button>}
        <span className="pane-header-name" data-tooltip={name}><StatusDot status={pane.agent_status || 'unknown'}/><span>{name}</span></span>
        {onViewModeChange && <PaneViewToggle mode={viewMode} onChange={(mode) => { setToolbarOpen(false); onViewModeChange(mode) }}/>}
        <span className="pane-header-tools">
          {onContextMenu && pane.right_click_passthrough && <Button className="tool-button pane-menu-button pane-menu-standalone" aria-label="终端操作" data-tooltip="终端操作 · Shift+右键" onClick={(event) => { event.stopPropagation(); onContextMenu(event) }}><MoreHorizontal size={16}/></Button>}
          <button type="button" ref={controlsTriggerRef} className="tool-button pane-controls-toggle" data-terminal-controls-trigger aria-label="终端工具" aria-expanded={toolbarOpen} data-tooltip={`${name} · 终端工具`} onClick={() => setToolbarOpen(!toolbarOpen)}><MoreHorizontal size={16}/></button>
        </span>
      </div>}
    <div className="pane-body">
      <header ref={toolbarRef} className="terminal-titlebar" hidden={!toolbarOpen} aria-label="终端工具栏">
        <div className="terminal-title"><StatusDot status={pane.agent_status || 'unknown'} /><span data-tooltip={name}>{name}</span><small data-tooltip={pane.cwd}>{pane.cwd}</small></div>
        {headerControls}
        <div className="terminal-sizing" role="group" aria-label="任务尺寸" data-control-state={controlState.state}>
          <span className="terminal-sizing-state" aria-live="polite">{observedGrid ? `当前 ${observedGrid.cols}×${observedGrid.rows} · ` : ''}{controlling ? '由此窗口控制' : controlState.state === 'other' ? '本站其他窗口控制' : controlState.state === 'pending' ? '正在申请尺寸控制…' : controlState.state === 'blocked' ? '尺寸控制暂不可用' : '保持远端尺寸'}</span>
          {controlSupported ? <>
            {controlling || controlState.state === 'pending' ? <>
              {controlling && canRestoreSize && <Button className="tool-button" onClick={() => void restoreAndRelease()}>恢复为 {preControlGridRef.current!.cols}×{preControlGridRef.current!.rows} 并释放</Button>}
              <Button className="tool-button" onClick={releaseSizing}>{controlling ? '释放控制' : '取消申请'}</Button>
            </>
              : <Button className="tool-button" disabled={sizingDisabled} onClick={() => void acquireSizing()}>{controlState.state === 'other' ? '转到此窗口控制' : '使用此窗口尺寸'}</Button>}
            <small className="field-hint">{controlling ? '按所选字号调整任务；释放后远端保持当前尺寸，除非选择恢复。' : '会让此终端按当前窗口重新排版，其他窗口也会看到变化。'}</small>
          </> : <small className="field-hint">当前工作台不支持尺寸控制，请更新工作台后刷新页面。仍可查看和输入。</small>}
          <small className="terminal-sizing-progress" role="status">{resizeStatus ? `${resizeStatus.status === 'observed' ? '已观察到目标尺寸' : '已提交目标尺寸'} ${resizeStatus.cols}×${resizeStatus.rows}` : controlling ? '窗口变化时会自动调整任务尺寸' : ''}</small>
          {(controlError || controlState.reason) && <small className={controlError || controlState.state === 'blocked' ? 'field-error' : 'field-hint'} role={controlError || controlState.state === 'blocked' ? 'alert' : 'status'}>{controlError || controlState.reason}</small>}
        </div>
        <div className="terminal-tools">
          {status === '可输入' ? <Button className="tool-button" aria-label="聚焦终端输入" data-tooltip={directInput ? '回到光标并打开键盘' : '改为直接输入终端'} onClick={() => { setToolbarOpen(false); if (directInput) { revealCursorRef.current(); termRef.current?.focus() } else onDirectInput?.() }}><span role="img" aria-label={status}><Keyboard size={13}/></span></Button> : <span className="ownership" aria-live="polite">{streamFailed ? '已断开' : status}</span>}
          <Button className="tool-button" aria-label="选择文本" aria-pressed={textSelectMode} data-tooltip={textSelectMode ? '关闭文本选择' : '选择终端文本后可复制'} onClick={() => setTextSelectMode((value) => !value)}><Type size={14}/></Button>
          <Button className="tool-button" aria-label="复制屏幕" data-tooltip="复制当前屏幕文本" onClick={() => void copyScreen()}><Copy size={14}/></Button>
          {onViewModeChange && <Button className="tool-button" aria-label="画面视图" data-tooltip="画面视图：按窗口宽度重排终端文字，不改变远端尺寸" onClick={() => { setToolbarOpen(false); onViewModeChange('screen') }}><ScrollText size={14}/></Button>}
          <Button className="tool-button" aria-label="上传图片" data-tooltip="上传图片，也可直接粘贴或拖入图片" onClick={() => imageInputRef.current?.click()}><ImagePlus size={14}/></Button>
          {!historyActive && <Button className="tool-button" aria-label="查看终端历史" data-tooltip="向上查看终端内容" onClick={() => scrollWheelRef.current(-10)}><History size={14}/></Button>}
          <Button className="tool-button" onClick={(event) => { event.stopPropagation(); if (searchOpen) closeSearch(); else openSearch() }} aria-label="搜索终端"><Search size={14}/></Button>
          {onContextMenu && <Button className="tool-button pane-menu-button" aria-label="终端操作" onClick={(event) => { event.stopPropagation(); onContextMenu(event) }}><MoreHorizontal size={16}/></Button>}
          <Button className="tool-button" aria-label="收起终端工具" onClick={closeToolbar}><X size={14}/></Button>
        </div>
      </header>
      {/* 放在角标菜单之前：菜单打开时盖住提示，而不是被提示遮住。 */}
      {sizingNotice && <div className="image-paste-feedback" role="status" aria-label="尺寸提示"><span>{sizingNotice}</span><button aria-label="关闭尺寸提示" onClick={() => setSizingNotice('')}><X size={14}/></button></div>}
      {displayMenu}
      {!streamFailed && (transitionNotice || status !== '可输入') && <div className="terminal-pending" role="status">{transitionNotice || status}</div>}
      {streamFailed && <div className="terminal-connection-feedback" role="alert" aria-label="终端连接错误"><span>{status}</span><Button className="button-primary" onClick={() => setStreamGeneration((value) => value + 1)}>重连终端</Button></div>}
      {historyError && <div className="image-paste-feedback image-paste-error" role="alert"><span>{historyError}</span><button aria-label="关闭终端提示" onClick={() => setHistoryError('')}><X size={14}/></button></div>}
      <Input ref={imageInputRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden aria-label="选择图片" onChange={(event) => { uploadImagesRef.current(Array.from(event.target.files || [])); event.target.value = ''; if (directInputRef.current) termRef.current?.focus() }}/>
      {copyStatus && <div className="image-paste-feedback" role="status" aria-label="复制提示"><span>{copyStatus}</span><button aria-label="关闭复制提示" onClick={() => setCopyStatus('')}><X size={14}/></button></div>}
      {imageFeedback && <div className={`image-paste-feedback ${imageFeedback.failed ? 'image-paste-error' : ''}`} role={imageFeedback.failed ? 'alert' : 'status'} aria-label="图片粘贴提示">
        <span>{imageFeedback.message}</span>
        {imageFeedback.failed && imageFeedback.files && <button className="button-secondary" onClick={() => uploadImagesRef.current(imageFeedback.files!)}>重试</button>}
        {!imageFeedback.pending && <button aria-label="关闭图片提示" onClick={() => setImageFeedback(null)}><X size={14}/></button>}
      </div>}
      {searchOpen && <Form className="terminal-search" onSubmit={(event) => { event.preventDefault(); const query = String(new FormData(event.currentTarget).get('query') || ''); runSearch(query, 'next') }}><Input name="query" aria-label="搜索内容" autoFocus placeholder="搜索历史与当前缓冲…" defaultValue={searchQuery} onKeyDown={(event) => {
        if (event.key === 'Escape') { event.preventDefault(); closeSearch() }
        else if (event.key === 'Enter') { event.preventDefault(); runSearch(event.currentTarget.value, event.shiftKey ? 'previous' : 'next') }
      }}/><span className="terminal-search-count" aria-live="polite">{searchResults.count > 0 ? `第 ${searchResults.index + 1}/${searchResults.count} 个` : '无匹配'}</span><button type="submit">下一个</button><button type="button" onClick={(event) => { const form = (event.currentTarget as HTMLButtonElement).form; const query = String(new FormData(form!).get('query') || ''); runSearch(query, 'previous') }}>上一个</button><button type="button" aria-label="关闭搜索" onClick={closeSearch}><X size={14}/></button></Form>}
      {historyActive && <div className="history-navigation" role="toolbar" aria-label="终端历史导航"><Button className="tool-button" onClick={() => returnToLiveRef.current()}>返回实时</Button><Button className="tool-button" onClick={() => scrollHistoryRef.current(-Math.max(3, termRef.current?.rows || 24))}>上一屏</Button><Button className="tool-button" onClick={() => scrollHistoryRef.current(Math.max(3, termRef.current?.rows || 24))}>下一屏</Button></div>}
      <div className={`terminal-viewport${textSelectMode ? ' terminal-selecting' : ''}`} ref={viewportRef} tabIndex={overlayMode ? -1 : 0} role="region" aria-label="终端画面，可滚动查看" aria-hidden={overlayMode || undefined}><div className="terminal-host" ref={hostRef}/></div>
      {chatMode && <ChatView key={`${hostID}:${pane.pane_id}`} hostID={hostID} pane={pane} title={name} client={client} compact={compact} connected={connected} onSwitchToTerminal={() => onViewModeChange?.('terminal')} onFocus={onFocus} hibernation={hibernation} hibernationMode={hibernationMode} selected={active}/>}
      {screenMode && <ScreenView key={`${hostID}:${pane.pane_id}`} client={client} pane={pane} title={name} compact={compact} active={active} connected={connected} connectionEpoch={connectionEpoch} theme={theme} onSwitchToTerminal={onViewModeChange ? () => onViewModeChange('terminal') : undefined} onFocus={onFocus}/>}
    </div>
    {copyFallback !== null && <Modal title="复制屏幕文本" onClose={() => setCopyFallback(null)}><p>当前页面无法写入剪贴板，请全选下方文本后手动复制。</p><textarea className="input" readOnly value={copyFallback} rows={8} aria-label="屏幕文本" data-initial-focus onFocus={(event) => event.currentTarget.select()}/><div className="modal-actions"><Button className="button-primary" onClick={() => setCopyFallback(null)}>关闭</Button></div></Modal>}
    {confirmationDialog}
  </section>
}
