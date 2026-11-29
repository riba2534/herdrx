import { Modal } from '../components/Modal'
import { useConfirm } from '../components/useConfirm'
import { Input } from '../components/Form'
import { Select, SelectOption } from '../components/Select'
import { BrandIcon } from '../components/Brand'
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ChangeEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { ArrowDown, ArrowUp, Bell, Bot, ChevronDown, ChevronRight, ClipboardPaste, Columns2, Copy, Ellipsis, Folder, FolderOpen, GitBranchPlus, Image as ImageIcon, Keyboard, Maximize2, Menu, Minimize2, MessageSquare, MessageSquarePlus, Moon, MoreHorizontal, Move, PanelLeftClose, PanelLeftOpen, Pencil, Plus, RefreshCw, Rows2, ScrollText, Search, Server, Settings, Square, SquareTerminal, TextSelect, Trash2, X, ZoomIn } from 'lucide-react'
import { ContextMenu, type ContextMenuItem } from '../components/ContextMenu'
import { PromptDialog, type PromptState } from '../components/PromptDialog'
import { Button, StatusDot } from '../components/ui'
import { TerminalPane, type PaneSurfaceHandle } from '../components/TerminalPane'
import { PaneViewToggle } from '../components/PaneViewToggle'
import { ModeSwitch } from '../components/workbench-ui/ModeSwitch'
import { ConsoleSurface, consoleShowsChat } from '../components/workbench-ui/ConsoleSurface'
import { launcherStorageKey, NewSessionComposer, type SessionLocation } from '../components/workbench-ui/NewSessionComposer'
import { SessionGroup, type SessionGroupReorder } from '../components/workbench-ui/SessionGroup'
import { SessionHeader } from '../components/workbench-ui/SessionHeader'
import { queueFirstMessage, useFirstMessages } from '../components/workbench-ui/firstMessage'
import { createClientID } from '../lib/workbench'
import { isLocalInputTarget, isModifierKey, isPrefixChord, keymapHelpGroups, matchPrefixAction, prefixModeBarItems, type PrefixAction } from '../lib/keymap'
import { ratioFromPointer, resizeModeBarItems, RESIZE_DIRECTIONS, splitHandleStyle, splitPathFromId, type LayoutSplit } from '../lib/layoutSplit'
import { Composer } from '../components/Composer'
import { DialogCard } from '../components/DialogCard'
import { StartHerdrButton, type HerdrStartFeedback } from '../components/StartHerdr'
import { DisplaySettings, DisplayToolbar } from '../components/DisplayControls'
import { AppearanceToggle } from '../components/AppearanceToggle'
import { AgentBadgeSync, AgentOverviewLink, followLink, refreshAgentAttention } from '../components/AgentOverviewLink'
import { documentFocused, useAgentSeen } from '../lib/useAgentSeen'
import { statusPriority, withSeenRounds } from '../lib/agentStatus'
import { useTerminalDisplay, useWorkbenchViewport } from '../lib/displayPreferences'
import { needsHomeScreenForNotifications } from '../lib/pwa'
import { api } from '../lib/api'
import { CONTROLLED_HOST_REVOKED_TEXT, herdrMethodUnsupported } from '../lib/herdrErrors'
import { canHibernate, hibernateConfirmation, hibernateError, hibernateMenuEntry, hibernationMode, paneHibernation, reportedClaudeSession, sessionStatusText, withHibernated, withoutClosed } from '../lib/hibernation'
import { applyModifiers, hasModifiers, herdrKeyFor, isModifiableKey, KEY_REPEAT_DELAY_MS, KEY_REPEAT_INTERVAL_MS, NO_MODIFIERS, pasteTextTooLarge, sanitizePasteText, STICKY_MODIFIER_KEYS, TERMINAL_AUXILIARY_EXTRA_KEYS, TERMINAL_AUXILIARY_KEYS, type StickyModifiers } from '../lib/terminalKeys'
import { readPaneViewMode, subscribePaneViewModes, writePaneViewMode, type PaneViewMode } from '../lib/paneViewMode'
import { openWorkbenchMode, readWorkbenchMode, useWorkbenchMode, type WorkbenchMode } from '../lib/workbenchMode'
import { backPath, cameFromApp, navigate, navigateBack } from '../lib/navigation'
import { usePaneDeepLink, workbenchPaneURL } from '../lib/workbenchDeepLink'
import { WorkbenchClient } from '../lib/workbench'
import { agentDisplayName, agentNotificationTitle, connectionLabel, contextMenuLabel, hostConnectionText, sessionTitle, terminalCountLabel, workspaceCountLabel, workspaceSwitcherDetail } from '../lib/labels'
import { applyAttachWindowForm, cacheWorkbenchSession, matchWorkbenchLocation, peekWorkbenchSession, workbenchClientClass, workbenchLocationFromSession, workbenchWindowForm, type WorkbenchLocation } from '../lib/workbenchSession'
import { readWorkbenchSession, useWorkbenchSessionPersistence } from '../lib/workbenchSessionPersistence'
import { gitWorkspaceFetchKey, isLinkedWorktree, visibleWorkspaceGroups, workspaceBranchText, workspaceGroupHasChildren, workspaceGroupKey, workspaceRepoKey } from '../lib/workspaceGroups'
import { useWorkspaceBranches } from '../lib/useWorkspaceBranches'
import { loadCollapsedGroups, persistCollapsedGroups } from '../lib/collapsedGroups'
import { terminalThemes } from '../lib/themes'
import type { Agent, HibernationStatus, HostAgentsResult, Host, HostAgent, Layout, LaunchersResult, Pane, SeenRounds, Snapshot, StartSessionResult, Tab, Workspace } from '../types'


type ContextTarget =
  | { kind: 'sidebar' }
  | { kind: 'workspace'; workspace: Workspace }
  | { kind: 'tab'; tab: Tab }
  | { kind: 'pane'; pane: Pane; sourcePaneID?: string }
  | { kind: 'new' }
  | { kind: 'session'; pane: Pane }
  | { kind: 'session-group'; workspace: Workspace }

export function WorkbenchPage({ hostID }: { hostID: string }) {
  const { confirm, dialog: confirmationDialog } = useConfirm(hostID)
  const client = useMemo(() => new WorkbenchClient(hostID), [hostID])
  const { mobile, coarse, landscape, keyboardOpen, keyboardInset, height: viewportHeight, offsetTop: viewportOffsetTop } = useWorkbenchViewport()
  // Only phones and tablets rotate; a narrow desktop window keeps one profile.
  const { display, profile: displayProfile, update: updateDisplay, reset: resetDisplay } = useTerminalDisplay(mobile, coarse && landscape)
  // Tablets keep the desktop layout but have no Esc, Ctrl or arrow keys either.
  const touchKeys = mobile || coarse
  const [actualFontSize, setActualFontSize] = useState(display.fontSize)
  const [host, setHost] = useState<Host | null>(null)
  const [availableHosts, setAvailableHosts] = useState<Host[]>([])
  const [hostListError, setHostListError] = useState('')
  const hostTabsRef = useRef<HTMLElement>(null)
  const tabsRef = useRef<HTMLDivElement>(null)
  const [tabOverflow, setTabOverflow] = useState({ left: false, right: false })
  const [herdrSnapshot, setHerdrSnapshot] = useState<Snapshot | null>(null)
  // 看过的一轮显示为空闲：服务端标记随快照下发，本页刚标记的先在本地生效，不等下一份快照。
  const [seenRounds, setSeenRounds] = useState<SeenRounds>({})
  const [pageSeen, setPageSeen] = useState<SeenRounds>({})
  const [hibernation, setHibernation] = useState<HibernationStatus | null>(null)
  const snapshot = useMemo(() => herdrSnapshot && withSeenRounds(herdrSnapshot, [seenRounds, pageSeen]), [herdrSnapshot, seenRounds, pageSeen])
  const [connection, setConnection] = useState('connecting')
  const [offlineUntilReady, setOfflineUntilReady] = useState(false)
  const [message, setMessage] = useState('')
  const [retryAt, setRetryAt] = useState(0)
  const [now, setNow] = useState(() => Date.now())
  const [connectionEpoch, setConnectionEpoch] = useState(0)
  const [workspaceID, setWorkspaceID] = useState('')
  const [tabID, setTabID] = useState('')
  const [paneID, setPaneID] = useState('')
  // Web UI（默认）与 Web Shell 是看同一份 workspace / tab / pane 的两种方式：切换只换本地视图，
  // 保留当前选中的 pane，不调用任何 Herdr 接口。
  const [mode, setMode] = useWorkbenchMode()
  const uiMode = mode === 'ui'
  // 回调和接口返回后读当前模式，不用发起时闭包里的旧值。
  const uiModeRef = useRef(uiMode)
  uiModeRef.current = uiMode
  const [newSessionOpen, setNewSessionOpen] = useState(false)
  // 新建页面默认放进的工作区；空串是新建工作区。
  const [newSessionWorkspace, setNewSessionWorkspace] = useState('')
  const [newSessionSeq, setNewSessionSeq] = useState(0)
  // 从任务列表进来的新建页看不到当前 pane（它可能是别的设备恢复出来的），默认目录不取它。
  const [newSessionFromList, setNewSessionFromList] = useState(false)
  // 在标题栏就地打开终端的 pane，按主机记在本标签页，切换主机或刷新后还开着。
  const [uiTerminalPanes, setUiTerminalPanes] = useState<Set<string>>(() => loadUiTerminalPanes(hostID))
  // 存储放在 effect 里：updater 要保持纯函数，存储写不进（隐私模式、配额满）也只是刷新后不再记得。
  const savedTerminalPanes = useRef(uiTerminalPanes)
  useEffect(() => {
    if (savedTerminalPanes.current === uiTerminalPanes) return
    savedTerminalPanes.current = uiTerminalPanes
    try { sessionStorage.setItem(uiTerminalPanesKey(hostID), JSON.stringify([...uiTerminalPanes])) } catch { /* storage unavailable */ }
  }, [hostID, uiTerminalPanes])
  // 新建会话后要选中的位置：接口结果可能先于包含它的快照到达，最多等 10 秒。
  const pendingLocation = useRef<(SessionLocation & { until: number }) | null>(null)
  const [restore, setRestore] = useState<{ phase: 'loading' | 'ready'; location: WorkbenchLocation | null }>(() => {
    const cached = peekWorkbenchSession()
    if (cached === undefined) return { phase: 'loading', location: null }
    return { phase: 'ready', location: workbenchLocationFromSession(cached, hostID) }
  })
  const attachForm = workbenchWindowForm(workbenchClientClass(mobile))
  const [sidebarOpen, setSidebarOpen] = useState(() => applyAttachWindowForm(workbenchClientClass(mobile)).sidebarOpen)
  const [switcherOpen, setSwitcherOpen] = useState(false)
  const [auxiliaryKeysOpen, setAuxiliaryKeysOpen] = useState(false)
  const workbenchRef = useRef<HTMLDivElement>(null)
  const dockRef = useRef<HTMLDivElement>(null)
  const [mobileToolsOpen, setMobileToolsOpen] = useState(false)
  const mobileToolsTrigger = useRef<HTMLButtonElement>(null)
  const [terminalTools, setTerminalTools] = useState<HTMLElement | null>(null)
  const [inputFocusRequest, setInputFocusRequest] = useState(0)
  const [prefix, setPrefix] = useState(false)
  const [resizeMode, setResizeMode] = useState(false)
  const surfaceRef = useRef<HTMLElement>(null)
  const splitDragRef = useRef<{ split: LayoutSplit; path: boolean[]; ratio: number; area: Layout['area'] } | null>(null)
  const [splitDrag, setSplitDrag] = useState<{ id: string; ratio: number } | null>(null)
  const [terminalInput, setTerminalInput] = useState<((data: string) => void) | null>(null)
  const [desktopInput, setDesktopInput] = useState({ composerOpen: false, directInput: true })
  const [mobileInput, setMobileInput] = useState({ composerOpen: true, directInput: false })
  const composerOpen = mobile ? mobileInput.composerOpen : desktopInput.composerOpen
  const directInput = mobile ? mobileInput.directInput : desktopInput.directInput
  const patchInput = (patch: { composerOpen?: boolean; directInput?: boolean }) => {
    const apply = (current: { composerOpen: boolean; directInput: boolean }) => ({ ...current, ...patch })
    if (mobile) setMobileInput(apply)
    else setDesktopInput(apply)
  }
  // Touch keyboards have no Esc, Tab, arrows or Ctrl, so typing straight into
  // the terminal brings the auxiliary keys up, unless they were closed by hand.
  const keysDismissedRef = useRef(false)
  const focusDirectInput = () => {
    patchInput({ directInput: true })
    setInputFocusRequest((request) => request + 1)
    if (touchKeys && !keysDismissedRef.current) setAuxiliaryKeysOpen(true)
  }
  // 对话 / 终端视图按 pane 记录，键包含登录会话与主机；刷新后保留，新 pane 默认终端。
  const [paneModes, setPaneModes] = useState<Record<string, PaneViewMode>>({})
  useEffect(() => subscribePaneViewModes(() => setPaneModes({})), [])
  const paneModeFor = (targetPaneID: string) => paneModes[targetPaneID] ?? readPaneViewMode(hostID, targetPaneID)
  const setPaneMode = (targetPaneID: string, mode: PaneViewMode) => {
    setPaneModes((current) => ({ ...current, [targetPaneID]: mode }))
    writePaneViewMode(hostID, targetPaneID, mode)
  }
  // Web UI 里只有 Claude 会话能改看只读画面（手机上按屏宽折行看宽输出），存的其他值都按默认的对话。
  const showsScreen = (pane: Pane) => consoleShowsChat(pane) && paneModeFor(pane.pane_id) === 'screen'
  // 对话视图自带输入框：打开时收起工作台 dock，避免两个输入框同时存在。
  const chatOpen = !uiMode && Boolean(paneID) && paneModeFor(paneID) === 'chat'
  // 画面视图没有可聚焦的终端：本地输入框始终显示，并且只能本地输入。
  const screenOpen = !uiMode && Boolean(paneID) && paneModeFor(paneID) === 'screen'
  // 就地打开的终端沿用 Shell 的 dock（本地输入框和辅助键）。
  const uiTerminalOpen = uiMode && !newSessionOpen && uiTerminalPanes.has(paneID)
  const togglePaneMode = (targetPaneID: string, mode: PaneViewMode) => {
    setPaneMode(targetPaneID, mode)
    if (targetPaneID !== paneID) return
    setMobileToolsOpen(false)
    // 切回终端时用显式聚焦请求恢复输入焦点；切换本身不重开终端流。
    if (mode === 'terminal' && directInput) requestAnimationFrame(() => focusDirectInput())
  }
  const afterSelectLocation = (fromOverlay = false) => {
    if (!directInput) return
    if (fromOverlay) requestAnimationFrame(() => focusDirectInput())
    else focusDirectInput()
  }
  // 'terminal'：从原地终端打开，终端显示分组默认展开。
  const [settingsOpen, setSettingsOpen] = useState<boolean | 'terminal'>(false)
  const [helpOpen, setHelpOpen] = useState(false)
  const [themeName, setThemeName] = useState(() => localStorage.getItem('herdrx.terminal-theme') || 'Cobalt2')
  const terminalTheme = terminalThemes[themeName] || terminalThemes.Cobalt2
  const [enhancedContrast, setEnhancedContrast] = useState(() => localStorage.getItem('herdrx.enhanced-contrast') === 'true')
  const [optionAsMeta, setOptionAsMeta] = useState(() => {
    const stored = localStorage.getItem('herdrx.option-as-meta')
    if (stored === 'true') return true
    if (stored === 'false') return false
    return /Mac/.test(navigator.platform || '')
  })
  const [screenReaderMode, setScreenReaderMode] = useState(() => localStorage.getItem('herdrx.screen-reader-mode') === 'true')
  const paneSurfaces = useRef(new Map<string, PaneSurfaceHandle>())
  const [notificationPermission, setNotificationPermission] = useState<NotificationPermission>(() => 'Notification' in window ? Notification.permission : 'denied')
  const [actionError, setActionError] = useState('')
  // 非错误的操作结果（例如在远程主机启动了 Herdr）；出现原因所在的遮罩可能已随重连消失。
  const [notice, setNotice] = useState<HerdrStartFeedback | null>(null)
  const iosWithoutNotification = needsHomeScreenForNotifications()
  const notificationHint = iosWithoutNotification ? '请先添加到主屏幕后再开启通知' : notificationPermission === 'granted' ? '页面关闭后仍可接收等待确认 / 已完成推送' : '需要浏览器授权'
  const notificationButtonLabel = iosWithoutNotification ? '请先添加到主屏幕后再开启通知' : notificationPermission === 'granted' ? '已启用' : '启用'
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; target: ContextTarget } | null>(null)
  // retry：这次检测没成（超时、读取失败），照样显示，下次打开「＋」再查一次。
  const [hostAgents, setHostAgents] = useState<{ hostID: string; result: HostAgentsResult; retry: boolean } | null>(null)
  const agentsRequest = useRef('')
  // 「＋」里 Claude Code 用的启动器是不是免授权：要看远程主机上 alias 的正文，跟安装状态一样按主机在本页缓存。
  const [hostLaunchers, setHostLaunchers] = useState<{ hostID: string; result: LaunchersResult; retry: boolean } | null>(null)
  const launchersRequest = useRef('')
  const [prompt, setPrompt] = useState<PromptState | null>(null)
  const [workspaceBusy, setWorkspaceBusy] = useState(false)
  const creatingWorkspace = useRef(false)
  const pendingWorkspaceSelection = useRef<string | null>(null)
  const userPickedLocation = useRef(false)
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => loadCollapsedGroups(collapsedSpacesKey(hostID)))
  // 侧栏正在拖动的工作区组，以及悬停的组和落在它前面还是后面。
  const [groupDrag, setGroupDrag] = useState<{ workspaceID: string; over?: string; after?: boolean } | null>(null)
  const [rightClickTargets, setRightClickTargets] = useState<Record<string, 'herdr' | 'pane'>>(() => loadRightClickTargets(hostID))
  const { gitWorkspaces, workspaceBranches, refreshWorkspaceBranches } = useWorkspaceBranches(client, connection, snapshot?.workspaces || [], snapshot?.panes || [])
  useFirstMessages(hostID, snapshot?.panes, connection === 'ready', setNotice)
  const previousStatuses = useRef(new Map<string, string>())
  const pushStatusRef = useRef<PushStatusCache['current']>(null)
  const seenMarkers = useRef<SeenRounds[]>([])
  seenMarkers.current = [seenRounds, pageSeen]
  const pendingTabSelection = useRef<{ workspaceID: string; existing: Set<string> } | null>(null)
  // 长按重复的定时器在 render 之外运行，闭包会锁住当时的 state；用 ref 取当下的发送函数。
  const terminalInputRef = useRef<((data: string) => void) | null>(null)
  // 当前 pane 的 Herdr 按键通道，与硬件 Shift+Enter 同一段逻辑（断流不发、先回到实时画面）。
  const terminalKeyRef = useRef<((key: string) => void) | null>(null)
  const repeatTimersRef = useRef<{ delay: number; tick: number } | null>(null)
  const handleControlReady = useCallback((send: ((data: string) => void) | null, sendKey?: (key: string) => void) => {
    // `send` 是函数，直接塞进 state 会被 React 当成 updater 调用，所以 state 里存一层包装；
    // ref 存的必须是 `send` 本身，长按重复和键盘激活都直接调用它。
    terminalInputRef.current = send
    terminalKeyRef.current = send ? sendKey ?? null : null
    setTerminalInput(send ? () => send : null)
  }, [])
  const stopKeyRepeat = useCallback(() => {
    const timers = repeatTimersRef.current
    if (!timers) return
    window.clearTimeout(timers.delay)
    window.clearInterval(timers.tick)
    repeatTimersRef.current = null
  }, [])
  // 粘滞修饰键：按下后作用于下一个键（键栏或软键盘），生效后释放。ref 供定时器和 xterm 回调读取。
  const [stickyModifiers, setStickyModifiers] = useState<StickyModifiers>(NO_MODIFIERS)
  const stickyModifiersRef = useRef(NO_MODIFIERS)
  const updateStickyModifiers = useCallback((next: StickyModifiers) => { stickyModifiersRef.current = next; setStickyModifiers(next) }, [])
  // 返回要写入终端的字节；Shift+Enter 与硬件一样走 Herdr 按键接口，此时返回空串。
  const consumeModifiers = useCallback((data: string) => {
    const modifiers = stickyModifiersRef.current
    if (!hasModifiers(modifiers) || !isModifiableKey(data)) return data
    updateStickyModifiers(NO_MODIFIERS)
    const herdrKey = herdrKeyFor(data, modifiers)
    if (!herdrKey) return applyModifiers(data, modifiers)
    terminalKeyRef.current?.(herdrKey)
    return ''
  }, [updateStickyModifiers])
  // 与 orca 一致：⌫、Del 和方向键长按才连发，其余键按一下发一次，避免误触连发。
  const repeatOnHold = (key: string) => ({
    onPointerDown: () => {
      const send = terminalInputRef.current
      if (!send) return
      stopKeyRepeat()
      // 长按期间连发的是带修饰的同一个键，例如按住 Ctrl+← 连续按词左移。
      const data = consumeModifiers(key)
      send(data)
      const delay = window.setTimeout(() => {
        const tick = window.setInterval(() => terminalInputRef.current?.(data), KEY_REPEAT_INTERVAL_MS)
        if (repeatTimersRef.current) repeatTimersRef.current.tick = tick
      }, KEY_REPEAT_DELAY_MS)
      repeatTimersRef.current = { delay, tick: 0 }
    },
    onPointerUp: stopKeyRepeat,
    onPointerLeave: stopKeyRepeat,
    onPointerCancel: stopKeyRepeat,
    // 长按键没有 onClick（按下时已经发过一次），键盘激活要单独补上，
    // 否则用键盘/读屏操作时这几个键会完全失灵。
    onKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>) => {
      if (event.key !== 'Enter' && event.key !== ' ') return
      event.preventDefault()
      terminalInputRef.current?.(consumeModifiers(key))
    },
  })
  useEffect(() => stopKeyRepeat, [stopKeyRepeat])
  const fileInputRef = useRef<HTMLInputElement>(null)
  const pasteImages = async (files: File[]) => {
    if (!host || !paneID || !files.length) return
    if (files.some((file) => file.size > 20 * 1024 * 1024)) {
      setActionError('图片大小超过 20MB 限制')
      return
    }
    try {
      for (const file of files) await api.pasteImage(host.id, paneID, file, true)
      setActionError('')
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '图片上传失败')
    }
  }

  // 粘贴按钮把剪贴板正文整段送进点击那一刻选中的终端，**不追加回车**。
  // 分帧由 herdr 的 pane.send_input 按目标 pane 当前的 bracketed-paste 状态决定
  // （与图片粘贴同一条路径），本地 xterm 的粘贴模式可能与远端不同步，所以客户端
  // 绝不自己包 \x1b[200~；正文里的 ESC 由 sanitizePasteText 统一替换掉，防止提前结束粘贴框架。
  const pasteClipboardToTerminal = async () => {
    const target = paneID
    if (!target) return
    if (!window.isSecureContext || !navigator.clipboard?.readText) {
      setActionError('当前页面不能使用剪贴板。请改用 HTTPS 或 localhost，或直接在终端里粘贴。')
      return
    }
    try {
      // 只读一次；之后固定投递给这里的 target，用户在两腿之间切换 pane 也不会误投。
      const text = await navigator.clipboard.readText()
      if (!text) return
      // 超限如实报错，不静默截断：半截命令被回车提交和粘错一样危险。
      if (pasteTextTooLarge(text)) {
        setActionError('粘贴内容超过 256 KiB。请改用文件传输，或分几次粘贴到终端。')
        return
      }
      await client.call('pane.send_input', { pane_id: target, text: sanitizePasteText(text), keys: [] })
      setActionError('')
    } catch (error) {
      // 剪贴板被拒绝或远端拒收都如实报错，不伪装成功。
      setActionError(error instanceof Error ? `粘贴失败：${error.message}` : '粘贴失败')
    }
  }
  const handleImageUpload = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files || [])
    event.target.value = ''
    await pasteImages(files)
  }

  useEffect(() => {
    // A phone-written snapshot must not leave the next desktop attach in the
    // compact/collapsed chrome stored by the previous client.
    if (mobile) return
    setSidebarOpen(applyAttachWindowForm('desktop').sidebarOpen)
  }, [mobile])
  useEffect(() => {
    if (!actionError) return
    const timer = window.setTimeout(() => setActionError(''), 5000)
    return () => window.clearTimeout(timer)
  }, [actionError])
  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(null), notice.tone === 'warn' ? 15000 : 6000)
    return () => window.clearTimeout(timer)
  }, [notice])
  const shortWorkbench = mobile && viewportHeight < 500
  useLayoutEffect(() => {
    const workbench = workbenchRef.current
    const dock = dockRef.current
    if (!workbench) return
    const apply = () => workbench.style.setProperty('--dock-height', `${dock?.getBoundingClientRect().height || 0}px`)
    apply()
    if (!dock || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(apply)
    observer.observe(dock)
    return () => observer.disconnect()
  }, [composerOpen, auxiliaryKeysOpen, mobile, viewportHeight, chatOpen, screenOpen, uiTerminalOpen])

  useEffect(() => {
    const unload = (event: BeforeUnloadEvent) => {
      if (!client.hasOpenTerminals()) return
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', unload)
    return () => window.removeEventListener('beforeunload', unload)
  }, [client])




  useEffect(() => {
    hostTabsRef.current?.querySelector<HTMLElement>('[aria-current="page"]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [hostID, availableHosts, mobile])

  useEffect(() => {
    const tabs = hostTabsRef.current
    if (!tabs) return
    return attachHorizontalWheel(tabs)
  }, [mobile])

  useEffect(() => {
    if (!retryAt) return
    const tick = () => setNow(Date.now())
    tick()
    const timer = window.setInterval(tick, 250)
    return () => window.clearInterval(timer)
  }, [retryAt])

  useEffect(() => {
    tabsRef.current?.querySelector('.tab-active')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [tabID, workspaceID, snapshot])

  useEffect(() => {
    const scroller = tabsRef.current
    if (!scroller) return
    const update = () => {
      const left = scroller.scrollLeft > 1
      const right = scroller.scrollLeft + scroller.clientWidth < scroller.scrollWidth - 1
      // 快照每次推送都会重跑这里，没变就保留原对象，免得整页再渲染一遍。
      setTabOverflow((current) => current.left === left && current.right === right ? current : { left, right })
    }
    update()
    scroller.addEventListener('scroll', update)
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update)
    observer?.observe(scroller)
    const stopWheel = attachHorizontalWheel(scroller)
    return () => { scroller.removeEventListener('scroll', update); observer?.disconnect(); stopWheel() }
  }, [mobile, workspaceID, snapshot])

  useEffect(() => {
    let disposed = false
    const refreshHosts = () => {
      void api.hosts().then(({ hosts }) => {
        if (disposed) return
        setAvailableHosts(hosts ?? [])
        setHostListError('')
        const current = hosts?.find((item) => item.id === hostID)
        if (current) setHost(current)
      }).catch(() => { if (!disposed) setHostListError('无法读取主机列表，请重新连接') })
    }
    refreshHosts()
    window.addEventListener('focus', refreshHosts)
    return () => { disposed = true; window.removeEventListener('focus', refreshHosts) }
  }, [hostID])

  useEffect(() => {
    void api.host(hostID).then((result) => setHost(result.host)).catch((reason) => setMessage(reason instanceof Error ? reason.message : '无法读取主机'))
    let latest: Snapshot | null = null
    let attentionKey: string | undefined
    const doneTimers = new Map<string, number>()
    // 完成照推送的规则：等一会儿，这一轮仍是完成且没在哪台设备上看过才提醒。
    const notifyDoneLater = (paneID: string) => {
      window.clearTimeout(doneTimers.get(paneID))
      doneTimers.set(paneID, window.setTimeout(() => {
        doneTimers.delete(paneID)
        const agent = latest?.agents.find((item) => item.pane_id === paneID)
        if (!latest || agent?.agent_status !== 'done' || documentFocused()) return
        if (seenMarkers.current.some((marker) => marker[paneID] === (agent.state_change_seq || 0))) return
        void showAgentNotification(agentDisplayName(agent, latest.panes), 'done', hostID, paneID, pushStatusRef)
      }, PAGE_DONE_DELAY_MS))
    }
    const offSnapshot = client.onSnapshot((nextSnapshot, seen, nextHibernation, finishedInIdle) => {
      latest = nextSnapshot
      setHerdrSnapshot(nextSnapshot)
      setSeenRounds(seen)
      setHibernation(nextHibernation)
      for (const agent of nextSnapshot.agents) {
        const previous = previousStatuses.current.get(agent.pane_id)
        if (agent.agent_status !== 'done') {
          window.clearTimeout(doneTimers.get(agent.pane_id))
          doneTimers.delete(agent.pane_id)
        }
        if (previous && previous !== agent.agent_status) {
          if (agent.agent_status === 'blocked' && !documentFocused()) void showAgentNotification(agentDisplayName(agent, nextSnapshot.panes), 'blocked', hostID, agent.pane_id, pushStatusRef)
          // Herdr 给聚焦的 pane 报 idle、服务端认作完成的一轮只显示不提醒：用户正在 Herdr 里看着它。
          if (agent.agent_status === 'done' && !finishedInIdle[agent.pane_id]) notifyDoneLater(agent.pane_id)
        }
        previousStatuses.current.set(agent.pane_id, agent.agent_status)
      }
      // 这台主机上等待确认或完成的会话变了，任务计数立刻重读，不等它 30 秒一次的轮询。
      const nextAttentionKey = nextSnapshot.agents.filter((agent) => agent.agent_status === 'blocked' || agent.agent_status === 'done').map((agent) => `${agent.pane_id}:${agent.agent_status}:${agent.state_change_seq || 0}`).sort().join(' ')
      if (attentionKey !== undefined && nextAttentionKey !== attentionKey) refreshAgentAttention()
      attentionKey = nextAttentionKey
    })
    // 断线以后到重新 ready 之前都算断线：每次重试先报 connecting，不能让只读一会儿去掉一会儿加上。
    let offline = false
    const offState = client.onState((state, detail, nextRetry) => { offline = state === 'offline' || (offline && state !== 'ready'); setConnection(state); setOfflineUntilReady(offline); setMessage(detail || ''); setRetryAt(nextRetry || 0) })
    const offEpoch = client.onEpoch(setConnectionEpoch)
    client.connect()
    return () => {
      offSnapshot(); offState(); offEpoch(); client.dispose()
      for (const timer of doneTimers.values()) window.clearTimeout(timer)
    }
  }, [client, hostID])

  useEffect(() => {
    let cancelled = false
    userPickedLocation.current = false
    const cached = peekWorkbenchSession()
    setRestore(cached === undefined
      ? { phase: 'loading', location: null }
      : { phase: 'ready', location: workbenchLocationFromSession(cached, hostID) })
    void readWorkbenchSession().then(({ session }) => {
      if (cancelled) return
      cacheWorkbenchSession(session ?? null)
      setRestore({ phase: 'ready', location: workbenchLocationFromSession(session, hostID) })
    }).catch(() => {
      if (!cancelled) setRestore((current) => current.phase === 'ready' ? current : { phase: 'ready', location: null })
    })
    return () => { cancelled = true }
  }, [hostID])

  useWorkbenchSessionPersistence(restore.phase === 'ready' && !restore.location && workspaceID ? {
    host_id: hostID, workspace_id: workspaceID, tab_id: tabID, pane_id: paneID,
  } : null, mobile)

  useEffect(() => {
    setCollapsedGroups(loadCollapsedGroups(collapsedSpacesKey(hostID)))
  }, [hostID])

  const worktreeFetchKey = gitWorkspaceFetchKey(snapshot?.workspaces || [])

  useEffect(() => {
    const selected = snapshot?.workspaces.find((item) => item.workspace_id === workspaceID)
    const key = selected && isLinkedWorktree(selected) ? workspaceRepoKey(selected) : ''
    if (!key) return
    setCollapsedGroups((current) => {
      if (!current.has(key)) return current
      const next = new Set(current)
      next.delete(key)
      persistCollapsedGroups(collapsedSpacesKey(hostID), next)
      return next
    })
  }, [workspaceID, hostID, worktreeFetchKey])

  useEffect(() => {
    if (!snapshot) return
    const pendingTarget = pendingLocation.current
    if (pendingTarget) {
      const created = snapshot.panes.find((item) => item.pane_id === pendingTarget.pane_id)
      if (created) {
        pendingLocation.current = null
        setWorkspaceID(created.workspace_id)
        setTabID(created.tab_id)
        setPaneID(created.pane_id)
        return
      }
      if (Date.now() < pendingTarget.until) return
      pendingLocation.current = null
    }
    if (pendingWorkspaceSelection.current) {
      const created = snapshot.workspaces.find((item) => item.workspace_id === pendingWorkspaceSelection.current)
      if (!created) return // The RPC result can precede its snapshot.
      pendingWorkspaceSelection.current = null
      setWorkspaceID(created.workspace_id)
      setTabID(created.active_tab_id)
      const pane = snapshot.panes.find((item) => item.tab_id === created.active_tab_id)
      if (pane) setPaneID(pane.pane_id)
      return
    }
    const pendingTab = pendingTabSelection.current
    if (pendingTab) {
      const created = snapshot.tabs.find((item) => item.workspace_id === pendingTab.workspaceID && !pendingTab.existing.has(item.tab_id))
      if (created) {
        pendingTabSelection.current = null
        setWorkspaceID(created.workspace_id)
        setTabID(created.tab_id)
        const createdPane = snapshot.panes.find((item) => item.tab_id === created.tab_id)
        if (createdPane) setPaneID(createdPane.pane_id)
        return
      }
    }
    if (restore.phase !== 'ready') return
    if (restore.location && userPickedLocation.current) {
      // A manual choice consumes the restore attempt too; otherwise a late GET
      // leaves location set forever and disables all subsequent position saves.
      setRestore({ phase: 'ready', location: null })
    } else if (restore.location) {
      const restored = matchWorkbenchLocation(snapshot, restore.location)
      if (restored) {
        setWorkspaceID(restored.workspaceID)
        setTabID(restored.tabID)
        setPaneID(restored.paneID)
        setRestore({ phase: 'ready', location: null })
        return
      }
      if (snapshot.workspaces.length === 0) return
      setRestore({ phase: 'ready', location: null })
    }
    const workspace = snapshot.workspaces.find((item) => item.workspace_id === workspaceID)
      || snapshot.workspaces.find((item) => item.workspace_id === snapshot.focused_workspace_id)
      || snapshot.workspaces[0]
    if (!workspace) return
    if (workspace.workspace_id !== workspaceID) setWorkspaceID(workspace.workspace_id)
    const tab = snapshot.tabs.find((item) => item.tab_id === tabID && item.workspace_id === workspace.workspace_id)
      || snapshot.tabs.find((item) => item.tab_id === workspace.active_tab_id)
      || snapshot.tabs.find((item) => item.workspace_id === workspace.workspace_id)
    if (!tab) return
    if (tab.tab_id !== tabID) setTabID(tab.tab_id)
    const layout = snapshot.layouts.find((item) => item.tab_id === tab.tab_id)
    const pane = snapshot.panes.find((item) => item.pane_id === paneID && item.tab_id === tab.tab_id)
      || snapshot.panes.find((item) => item.pane_id === layout?.focused_pane_id)
      || snapshot.panes.find((item) => item.tab_id === tab.tab_id)
    if (pane && pane.pane_id !== paneID) setPaneID(pane.pane_id)
  }, [snapshot, workspaceID, tabID, paneID, restore])
  // 深链与通知点名的 pane 算作用户选择，上次位置的恢复随之让位。
  usePaneDeepLink(snapshot, (target, terminal) => {
    userPickedLocation.current = true
    setWorkspaceID(target.workspaceID)
    setTabID(target.tabID)
    setPaneID(target.paneID)
    // terminal=1：Web UI 原地打开终端；Shell 里把这个 pane 切到终端视图。
    if (terminal && uiModeRef.current) openInPlaceTerminal(target.paneID)
    else if (terminal && paneModeFor(target.paneID) !== 'terminal') setPaneMode(target.paneID, 'terminal')
  }, () => setNotice({ tone: 'warn', text: '该 Agent 所在的 pane 已关闭' }))
  // 任务列表的「新建」带 ?new=1 进来：打开新建页面后去掉参数，刷新不会再打开。新建页面属于 Web UI 模式。
  useEffect(() => {
    const fromURL = () => {
      const url = new URL(window.location.href)
      // 新建页上换主机时，旧主机的页面卸载前也会收到这次 popstate，参数要留给新主机的页面。
      if (url.pathname !== `/h/${encodeURIComponent(hostID)}` || url.searchParams.get('new') !== '1') return
      url.searchParams.delete('new')
      window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash)
      if (readWorkbenchMode() !== 'ui') openWorkbenchMode('ui')
      setNewSessionFromList(true)
      setNewSessionWorkspace('')
      setNewSessionSeq((value) => value + 1)
      setNewSessionOpen(true)
    }
    fromURL()
    window.addEventListener('popstate', fromURL)
    return () => window.removeEventListener('popstate', fromURL)
  }, [hostID])

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (isLocalInputTarget(event.target)) {
        if (prefix) setPrefix(false)
        return
      }
      if (isModifierKey(event)) return
      if (resizeMode) {
        if (isPrefixChord(event)) {
          if (event.repeat) return
          event.preventDefault()
          event.stopPropagation()
          setResizeMode(false)
          setPrefix(true)
          return
        }
        if (event.key === 'Escape' || event.key === 'Enter') {
          event.preventDefault()
          event.stopPropagation()
          setResizeMode(false)
          return
        }
        const direction = RESIZE_DIRECTIONS[event.key]
        if (direction && paneID) {
          event.preventDefault()
          event.stopPropagation()
          void client.call('pane.resize', { pane_id: paneID, direction, amount: 0.05 }).catch((reason) => {
            setActionError(reason instanceof Error ? reason.message : 'Herdr 操作失败')
          })
        }
        return
      }
      if (isPrefixChord(event)) {
        if (event.repeat) return
        event.preventDefault()
        event.stopPropagation()
        if (prefix) {
          setPrefix(false)
          terminalInput?.('\x02')
        } else {
          setPrefix(true)
        }
        return
      }
      if (!prefix) return
      event.preventDefault()
      event.stopPropagation()
      setPrefix(false)
      if (event.key === 'Escape') return
      void runPrefixAction(event)
    }
    const focusin = (event: FocusEvent) => {
      if (prefix && isLocalInputTarget(event.target)) setPrefix(false)
    }
    window.addEventListener('keydown', keydown, true)
    window.addEventListener('focusin', focusin, true)
    return () => {
      window.removeEventListener('keydown', keydown, true)
      window.removeEventListener('focusin', focusin, true)
    }
  }, [prefix, resizeMode, paneID, tabID, workspaceID, snapshot, terminalInput, directInput, client])

  const runPrefixAction = async (eventOrKey: KeyboardEvent | string) => {
    try {
      if (!snapshot || !paneID) return
      if (typeof eventOrKey === 'string') {
        if (eventOrKey === 'Escape') return
        if (eventOrKey === 'v') await client.call('pane.split', { workspace_id: workspaceID, target_pane_id: paneID, direction: 'right', ratio: 0.5, focus: false })
        else if (eventOrKey === '-') await client.call('pane.split', { workspace_id: workspaceID, target_pane_id: paneID, direction: 'down', ratio: 0.5, focus: false })
        else if (eventOrKey === 'z') await client.call('pane.zoom', { pane_id: paneID })
        else if (eventOrKey === 'x' && await confirm('关闭当前终端？其中运行的进程也会结束。', { title: '关闭终端', confirmLabel: '关闭终端' })) await client.call('pane.close', { pane_id: paneID })
        else if (['h', 'j', 'k', 'l'].includes(eventOrKey)) focusNeighbor(eventOrKey)
        else if (eventOrKey === 'c') await createTerminal(workspaceID)
        else if (eventOrKey === 'b') setSidebarOpen((value) => !value)
        else if (eventOrKey === 'w' || eventOrKey === 'g') setSwitcherOpen(true)
        setActionError('')
        return
      }
      const match = matchPrefixAction(eventOrKey)
      if (!match || !match.binding.implemented) { setActionError(''); return }
      const action = match.binding.action
      // 这些键操作的是 Shell 模式才看得见的分屏布局；Web UI 模式下不响应。
      if (uiMode && SHELL_ONLY_PREFIX_ACTIONS.has(action)) { setActionError(''); return }
      if (action === 'split-right') await client.call('pane.split', { workspace_id: workspaceID, target_pane_id: paneID, direction: 'right', ratio: 0.5, focus: false })
      else if (action === 'split-down') await client.call('pane.split', { workspace_id: workspaceID, target_pane_id: paneID, direction: 'down', ratio: 0.5, focus: false })
      else if (action === 'zoom') await client.call('pane.zoom', { pane_id: paneID })
      else if (action === 'close-pane' && await confirm('关闭当前终端？其中运行的进程也会结束。', { title: '关闭终端', confirmLabel: '关闭终端' })) await client.call('pane.close', { pane_id: paneID })
      else if (action === 'focus-left') focusNeighbor('h')
      else if (action === 'focus-down') focusNeighbor('j')
      else if (action === 'focus-up') focusNeighbor('k')
      else if (action === 'focus-right') focusNeighbor('l')
      else if (action === 'swap-left') await swapNeighbor('h')
      else if (action === 'swap-down') await swapNeighbor('j')
      else if (action === 'swap-up') await swapNeighbor('k')
      else if (action === 'swap-right') await swapNeighbor('l')
      else if (action === 'cycle-pane-next') cyclePane(1)
      else if (action === 'cycle-pane-previous') cyclePane(-1)
      else if (action === 'new-tab') await createTerminal(workspaceID)
      else if (action === 'close-tab') {
        const tab = snapshot.tabs.find((item) => item.tab_id === tabID)
        if (tab) await closeTab(tab)
      }
      else if (action === 'next-tab') cycleTab(1)
      else if (action === 'previous-tab') cycleTab(-1)
      else if (action === 'switch-tab' && match.tabIndex) {
        const workspaceTabs = snapshot.tabs.filter((item) => item.workspace_id === workspaceID)
        const next = workspaceTabs.find((item) => item.number === match.tabIndex) || workspaceTabs[match.tabIndex - 1]
        if (next) selectTab(next)
      }
      else if (action === 'toggle-sidebar') setSidebarOpen((value) => !value)
      else if (action === 'switcher') setSwitcherOpen(true)
      else if (action === 'new-workspace') await createWorkspace()
      else if (action === 'switch-workspace') cycleWorkspace()
      else if (action === 'close-workspace') {
        const workspace = snapshot.workspaces.find((item) => item.workspace_id === workspaceID)
        if (workspace && await confirm(`关闭工作区“${workspace.label}”？其中运行的进程也会结束。`, { title: '关闭工作区', confirmLabel: '关闭工作区' })) await client.call('workspace.close', { workspace_id: workspace.workspace_id, close_group: true })
      }
      else if (action === 'rename-tab') {
        const tab = snapshot.tabs.find((item) => item.tab_id === tabID)
        if (tab) openPrompt({ title: '重命名标签页', label: '名称', value: tab.label, submitLabel: '保存', onSubmit: async (label) => { await client.call('tab.rename', { tab_id: tab.tab_id, label }) } })
      }
      else if (action === 'rename-pane') {
        const pane = snapshot.panes.find((item) => item.pane_id === paneID)
        if (pane) openPrompt({ title: '重命名终端', label: '名称', value: pane.label || '', submitLabel: '保存', onSubmit: async (label) => { await client.call('pane.rename', { pane_id: pane.pane_id, label }) } })
      }
      else if (action === 'help') setHelpOpen(true)
      else if (action === 'settings') setSettingsOpen(true)
      else if (action === 'resize-mode') setResizeMode(true)
      setActionError('')
    } catch (reason) { setActionError(reason instanceof Error ? reason.message : 'Herdr 操作失败') }
  }

  const createTabFor = async (targetWorkspaceID: string) => {
    const existing = new Set((snapshot?.tabs || []).filter((tab) => tab.workspace_id === targetWorkspaceID).map((tab) => tab.tab_id))
    pendingTabSelection.current = { workspaceID: targetWorkspaceID, existing }
    try {
      const result = await client.call<{ tab?: Tab; root_pane?: Pane }>('tab.create', { workspace_id: targetWorkspaceID, focus: false })
      if (result.tab) {
        setWorkspaceID(result.tab.workspace_id)
        setTabID(result.tab.tab_id)
        if (result.root_pane) setPaneID(result.root_pane.pane_id)
      }
      return result.root_pane?.pane_id
    } catch (error) {
      pendingTabSelection.current = null
      throw error
    }
  }

  // 原地终端属于 Web UI：Shell 里新建的 pane 本来就在分屏里显示终端，不记进列表，切回 Web UI 也不会自动打开。
  // 新建要等接口返回，按那时的模式判断。
  const openInPlaceTerminal = (targetPaneID?: string) => {
    if (!targetPaneID || !uiModeRef.current) return
    setNewSessionOpen(false)
    setUiTerminalOpen(targetPaneID, true)
  }
  // 新建的终端是空 shell，只读画面没什么可看，直接打开原地终端。
  const createTerminal = async (targetWorkspaceID: string) => openInPlaceTerminal(await createTabFor(targetWorkspaceID))

  const closeTab = async (tab: Tab) => {
    if (!await confirm(`关闭标签页“${tab.label}”？其中运行的进程也会结束。`, { title: '关闭标签页', confirmLabel: '关闭标签页' })) return
    try {
      await client.call('tab.close', { tab_id: tab.tab_id })
      const next = tabs.find((candidate) => candidate.tab_id !== tab.tab_id)
      if (next) setTabID(next.tab_id)
      setActionError('')
    } catch (reason) { setActionError(reason instanceof Error ? reason.message : '无法关闭标签页') }
  }

  const createWorkspace = async () => {
    if (creatingWorkspace.current) return
    creatingWorkspace.current = true
    setWorkspaceBusy(true)
    try {
      const result = await client.call<{ workspace?: Workspace; tab?: Tab; root_pane?: Pane }>('workspace.create', { focus: false })
      if (result.workspace) {
        pendingWorkspaceSelection.current = result.workspace.workspace_id
        setWorkspaceID(result.workspace.workspace_id)
      }
      setSwitcherOpen(false)
      if (result.tab) setTabID(result.tab.tab_id)
      if (result.root_pane) setPaneID(result.root_pane.pane_id)
      setActionError('')
      return result.root_pane?.pane_id
    } catch (reason) { setActionError(reason instanceof Error ? reason.message : '无法创建工作区') }
    finally { creatingWorkspace.current = false; setWorkspaceBusy(false) }
  }

  const runAction = (action: () => Promise<void>) => {
    setContextMenu(null)
    void action().then(() => setActionError('')).catch((reason) => setActionError(reason instanceof Error ? reason.message : 'Herdr 操作失败'))
  }

  const openContextMenu = (event: ReactMouseEvent, target: ContextTarget) => {
    event.preventDefault()
    event.stopPropagation()
    setContextMenu({ x: event.clientX, y: event.clientY, target })
  }

  // 和 Herdr App 的「＋」一样：终端、启动 Agent、新建工作区与 Worktree。
  const openNewMenu = (event: ReactMouseEvent<HTMLElement>) => {
    const rect = event.currentTarget.getBoundingClientRect()
    setContextMenu({ x: rect.left, y: rect.bottom + 4, target: { kind: 'new' } })
    // 安装状态按主机在本页缓存：每次探测都要在远程主机上跑一次 shell。没查成的不缓存，下次打开再查。
    if ((hostAgents?.hostID !== hostID || hostAgents.retry) && agentsRequest.current !== hostID) {
      agentsRequest.current = hostID
      if (hostAgents?.retry) setHostAgents(null)
      void api.hostAgents(hostID)
        .then((result) => setHostAgents({ hostID, result, retry: transientProbeFailure(result) }))
        .catch(() => setHostAgents({ hostID, result: { agents: [], supported: false, reason: 'read_failed' }, retry: true }))
        .finally(() => { if (agentsRequest.current === hostID) agentsRequest.current = '' })
    }
    if ((hostLaunchers?.hostID !== hostID || hostLaunchers.retry) && launchersRequest.current !== hostID) {
      launchersRequest.current = hostID
      void api.launchers(hostID)
        .then((result) => setHostLaunchers({ hostID, result, retry: transientProbeFailure(result) }))
        .catch(() => setHostLaunchers({ hostID, result: { launchers: [], supported: false, reason: 'read_failed' }, retry: true }))
        .finally(() => { if (launchersRequest.current === hostID) launchersRequest.current = '' })
    }
  }

  // 快速启动沿用这台主机上次在新建会话里选的启动器，没选过就用 Agent 自己的命令。
  const quickLauncher = (agent: HostAgent) => {
    try { return localStorage.getItem(launcherStorageKey(hostID, agent.kind)) || agent.command } catch { return agent.command }
  }

  const startAgent = async (agent: HostAgent) => {
    const pane = snapshot?.panes.find((item) => item.pane_id === paneID)
    const cwd = pane?.cwd || pane?.foreground_cwd || ''
    if (!cwd.startsWith('/')) throw new Error('当前终端没有可用的目录。用「新建会话」填写目录后启动。')
    const launcher = quickLauncher(agent)
    const requestID = createClientID()
    const result = await api.startSession(hostID, {
      request_id: requestID,
      cwd,
      launcher,
      agent: agent.kind === 'claude' ? undefined : agent.kind,
      target: workspaceID ? { kind: 'tab', workspace_id: workspaceID } : { kind: 'workspace' },
    })
    sessionStarted(result, '', requestID)
  }

  const openWorkspaceContextMenu = (event: ReactMouseEvent, workspace: Workspace) => {
    openContextMenu(event, { kind: 'workspace', workspace })
    loadWorkspaceBranch(workspace)
  }

  // 侧栏会话组的 ⋯ 按钮：菜单贴着按钮弹出。
  const openMenuAt = (event: ReactMouseEvent<HTMLElement>, target: ContextTarget) => {
    event.stopPropagation()
    const rect = event.currentTarget.getBoundingClientRect()
    setContextMenu({ x: rect.left, y: rect.bottom + 4, target })
  }

  const loadWorkspaceBranch = (workspace: Workspace) => {
    const state = gitWorkspaces[workspace.workspace_id]
    // A successful lookup needs no call; a failed one is retried. The snapshot branch
    // does not count: Herdr refreshes it only while its TUI is attached.
    if (workspaceBranches[workspace.workspace_id] || state === true) return
    if (state === false && !workspace.worktree) return
    void refreshWorkspaceBranches(workspace.workspace_id)
  }

  const openAgentContextMenu = (event: ReactMouseEvent, agent: Agent) => {
    const pane = snapshot?.panes.find((item) => item.pane_id === agent.pane_id)
    if (!pane) {
      openContextMenu(event, { kind: 'sidebar' })
      return
    }
    const source = snapshot?.panes.find((item) => item.pane_id === paneID)
    selectAgent(agent)
    openContextMenu(event, {
      kind: 'pane',
      pane: { ...pane, right_click_passthrough: rightClickTargets[pane.pane_id] === 'pane' },
      sourcePaneID: source?.tab_id === pane.tab_id && source.pane_id !== pane.pane_id ? source.pane_id : undefined,
    })
  }

  const openPrompt = (next: PromptState) => {
    setContextMenu(null)
    setPrompt(next)
  }

  const selectCreatedLocation = (result: { workspace?: Workspace; tab?: Tab; root_pane?: Pane }) => {
    if (result.workspace) setWorkspaceID(result.workspace.workspace_id)
    if (result.tab) setTabID(result.tab.tab_id)
    if (result.root_pane) setPaneID(result.root_pane.pane_id)
  }

  const setPaneRightClickTarget = (targetPaneID: string, value: 'herdr' | 'pane') => {
    setRightClickTargets((current) => {
      const next = { ...current, [targetPaneID]: value }
      localStorage.setItem(`herdrx.right-click.${hostID}`, JSON.stringify(next))
      return next
    })
  }

  const toggleCollapsedGroup = (groupKey: string) => {
    setCollapsedGroups((current) => {
      const next = new Set(current)
      if (!next.delete(groupKey)) next.add(groupKey)
      persistCollapsedGroups(collapsedSpacesKey(hostID), next)
      return next
    })
  }

  const newMenuItems = (): ContextMenuItem[] => {
    const ready = connection === 'ready'
    const items: ContextMenuItem[] = [
      { id: 'new-tab', label: '终端', hint: 'Ctrl+B C', icon: <SquareTerminal size={15}/>, disabled: !ready || !workspaceID, onSelect: () => runAction(() => createTerminal(workspaceID)) },
    ]
    const result = hostAgents?.hostID === hostID ? hostAgents.result : null
    const heading = '启动 Agent'
    if (!result) {
      items.push({ id: 'agents-loading', heading, label: '正在检测已安装的 Agent…', icon: <RefreshCw size={15}/>, disabled: true, onSelect: () => {} })
    } else {
      // 检测不到时只给出 Claude Code 和 Codex，能否启动以终端里的结果为准。
      const known = result.supported ? result.agents : result.agents.filter((agent) => agent.kind === 'claude' || agent.kind === 'codex')
      const installed = result.supported ? known.filter((agent) => agent.installed) : known
      const missing = result.supported ? known.filter((agent) => !agent.installed).slice(0, 2) : []
      const launchers = hostLaunchers?.hostID === hostID ? hostLaunchers.result.launchers : []
      installed.forEach((agent, index) => {
        // Claude Code 写明用哪个启动器、它是不是免授权：点下去就启动，没有再确认的一步。
        const launcher = agent.kind === 'claude' ? quickLauncher(agent) : ''
        const bypass = Boolean(launcher && launchers.find((item) => item.name === launcher)?.bypass)
        items.push({
          id: `agent-${agent.kind}`, label: launcher ? `${agent.name}（${launcher}${bypass ? ' · 免授权' : ''}）` : agent.name, icon: <Bot size={15}/>, disabled: !ready,
          tooltip: launcher ? `用远程主机上的 ${launcher} 启动${bypass ? '；这个启动器自带免授权，Claude 执行命令、修改文件前不再询问' : ''}` : undefined,
          hint: index < 9 ? String(index + 1) : undefined, accessKey: index < 9 ? String(index + 1) : undefined,
          onSelect: () => runAction(() => startAgent(agent)),
        })
      })
      missing.forEach((agent) => items.push({ id: `agent-${agent.kind}`, label: agent.name, hint: '未安装', icon: <Bot size={15}/>, disabled: true, tooltip: `远程主机的登录 shell 里找不到 ${agent.command} 命令`, onSelect: () => {} }))
      if (!result.supported) items.push({ id: 'agents-unknown', label: '未检测安装状态', icon: <Bot size={15}/>, disabled: true, tooltip: agentsUnavailableText(result.reason), onSelect: () => {} })
      if (items.length > 1) items[1].heading = heading
      else items.push({ id: 'agents-none', heading, label: '没有找到已安装的 Agent', icon: <Bot size={15}/>, disabled: true, onSelect: () => {} })
    }
    const isGit = Boolean(activeWorkspace && (activeWorkspace.worktree || activeWorkspace.branch || gitWorkspaces[activeWorkspace.workspace_id]))
    const canWorktree = ready && isGit && !activeWorkspace?.worktree?.is_linked_worktree
    const worktreeTooltip = canWorktree ? undefined : '当前工作区不是 Git 仓库的主检出'
    items.push(
      { id: 'new-workspace', label: '新建工作区', icon: <Plus size={15}/>, separatorBefore: true, disabled: !ready || workspaceBusy, onSelect: () => void createWorkspace() },
      { id: 'new-worktree', label: '新建 Worktree…', icon: <GitBranchPlus size={15}/>, disabled: !canWorktree, tooltip: worktreeTooltip, onSelect: () => openPrompt({ title: '新建 Worktree', label: '分支名', value: '', placeholder: 'feature/my-change', submitLabel: '创建', onSubmit: async (branch) => { selectCreatedLocation(await client.call('worktree.create', { workspace_id: workspaceID, branch, focus: false })) } }) },
      { id: 'open-worktree', label: '打开 Worktree…', icon: <FolderOpen size={15}/>, disabled: !canWorktree, tooltip: worktreeTooltip, onSelect: () => openPrompt({ title: '打开 Worktree', label: '检出路径', value: '', placeholder: '/absolute/path/to/worktree', submitLabel: '打开', onSubmit: async (path) => { selectCreatedLocation(await client.call('worktree.open', { workspace_id: workspaceID, path, focus: false })) } }) },
    )
    return items
  }

  const paneTitle = (pane: Pane) => sessionTitle(pane, snapshot?.agents.find((agent) => agent.pane_id === pane.pane_id)?.name)

  // Web UI 模式的会话菜单：侧栏行、标题栏的 ⋮ 和手机的底部面板共用。
  const paneKind = (pane: Pane) => snapshot?.agents.some((agent) => agent.pane_id === pane.pane_id) ? '会话' : '终端'
  const renameSession = (pane: Pane) => openPrompt({ title: `重命名${paneKind(pane)}`, label: '名称', value: pane.label || '', placeholder: paneTitle({ ...pane, label: undefined }), submitLabel: '保存', onSubmit: async (label) => { await client.call('pane.rename', { pane_id: pane.pane_id, label }) } })
  const sessionStatusLabel = (pane: Pick<Pane, 'pane_id' | 'agent_status'>) => sessionStatusText(paneHibernation(hibernation, pane.pane_id), pane.agent_status)
  // 「休眠此会话」：只在用户确认后休眠，带上点这一项时看到的会话编号；不能休眠时原样显示服务端的原因。
  const hibernateSession = async (pane: Pane) => {
    const sessionID = reportedClaudeSession(pane.agent_session, snapshot?.agents.find((agent) => agent.pane_id === pane.pane_id)?.agent_session)
    const { message, ...options } = hibernateConfirmation
    if (!await confirm(message, options)) return
    setActionError('')
    try {
      await api.hibernate(hostID, pane.pane_id, sessionID || undefined)
      setHibernation((current) => withHibernated(current, pane.pane_id))
    } catch (reason) {
      setActionError(hibernateError(reason))
    }
  }

  const sessionItems = (pane: Pane): ContextMenuItem[] => {
    const what = paneKind(pane)
    const title = paneTitle(pane)
    const items: ContextMenuItem[] = [
      { id: 'rename', label: '重命名', icon: <Pencil size={15}/>, onSelect: () => renameSession(pane) },
    ]
    if (pane.label) items.push({ id: 'clear-name', label: '清除名称', icon: <X size={15}/>, onSelect: () => runAction(async () => { await client.call('pane.rename', { pane_id: pane.pane_id, label: null }) }) })
    if (canHibernate(pane.agent, paneHibernation(hibernation, pane.pane_id))) items.push({ ...hibernateMenuEntry, icon: <Moon size={15}/>, onSelect: () => void hibernateSession(pane) })
    if (consoleShowsChat(pane)) {
      const screen = showsScreen(pane)
      items.push({ id: 'view', label: screen ? '显示为对话' : '显示为画面', icon: screen ? <MessageSquare size={15}/> : <ScrollText size={15}/>, tooltip: screen ? undefined : '按屏幕宽度重排终端文字，不改远端尺寸', onSelect: () => setPaneMode(pane.pane_id, screen ? 'chat' : 'screen') })
    }
    items.push(
      { id: 'open-terminal', label: '打开终端', icon: <SquareTerminal size={15}/>, onSelect: () => openTerminal(pane) },
      { id: 'open-shell', label: '在 Shell 中打开', icon: <Columns2 size={15}/>, tooltip: '切到 Web Shell 并选中这个终端：分屏、Herdr 快捷键', onSelect: () => openInShell(pane) },
      { id: 'close', label: `关闭${what}`, icon: <Trash2 size={15}/>, danger: true, separatorBefore: true, onSelect: async () => { if (await confirm(`关闭${what}“${title}”？其中运行的进程也会结束。`, { title: `关闭${what}`, confirmLabel: `关闭${what}` })) runAction(async () => { await client.call('pane.close', { pane_id: pane.pane_id }) }) } },
    )
    return items
  }

  const contextItems = (target: ContextTarget): ContextMenuItem[] => {
    if (target.kind === 'new') return newMenuItems()
    if (target.kind === 'session') return sessionItems(target.pane)
    if (target.kind === 'session-group') {
      const [first, ...rest] = contextItems({ kind: 'workspace', workspace: target.workspace })
      const index = workspaces.findIndex((item) => item.workspace_id === target.workspace.workspace_id)
      return [
        { id: 'new-session', label: '在此工作区新建会话', icon: <MessageSquarePlus size={15}/>, disabled: connection !== 'ready', onSelect: () => openNewSession(target.workspace.workspace_id) },
        { id: 'new-terminal', label: '在此工作区新建终端', icon: <SquareTerminal size={15}/>, disabled: connection !== 'ready', onSelect: () => runAction(() => createTerminal(target.workspace.workspace_id)) },
        { id: 'move-up', label: '上移', icon: <ArrowUp size={15}/>, separatorBefore: true, disabled: connection !== 'ready' || index <= 0, onSelect: () => moveWorkspace(target.workspace.workspace_id, index - 1) },
        { id: 'move-down', label: '下移', icon: <ArrowDown size={15}/>, disabled: connection !== 'ready' || index < 0 || index >= workspaces.length - 1, onSelect: () => moveWorkspace(target.workspace.workspace_id, index + 2) },
        { ...first, separatorBefore: true },
        ...rest,
      ]
    }
    if (target.kind === 'sidebar') {
      return [
        { id: 'new-workspace', label: '新建工作区', icon: <Plus size={15}/>, disabled: connection !== 'ready', onSelect: () => void createWorkspace() },
        { id: 'switch', label: '切换工作区或终端', icon: <Menu size={15}/>, onSelect: () => setSwitcherOpen(true) },
        { id: 'collapse', label: '收起侧边栏', icon: <PanelLeftClose size={15}/>, separatorBefore: true, onSelect: () => setSidebarOpen(false) },
        { id: 'settings', label: '工作台设置', icon: <Settings size={15}/>, onSelect: () => setSettingsOpen(true) },
      ]
    }
    if (target.kind === 'workspace') {
      const workspace = target.workspace
      const groupKey = workspaceGroupKey(workspace)
      const hasChildren = workspaceGroupHasChildren(workspaces, workspace)
      const isGit = Boolean(workspace.worktree || workspace.branch || gitWorkspaces[workspace.workspace_id])
      // The group holding the active workspace stays expanded, so neither entry
      // point may offer a collapse that would hide the active row.
      const canCollapseGroup = Boolean(groupKey) && hasChildren && groupKey !== activeWorktreeGroupKey
      const items: ContextMenuItem[] = [
        { id: 'rename', label: '重命名工作区', icon: <Pencil size={15}/>, onSelect: () => openPrompt({ title: '重命名工作区', label: '名称', value: workspace.label, submitLabel: '保存', onSubmit: async (label) => { await client.call('workspace.rename', { workspace_id: workspace.workspace_id, label }) } }) },
        { id: 'close', label: hasChildren ? '关闭工作区组' : '关闭工作区', icon: <X size={15}/>, danger: true, onSelect: async () => { if (await confirm(`关闭${hasChildren ? '工作区组' : '工作区'}“${workspace.label}”？其中运行的进程也会结束。`, { title: hasChildren ? '关闭工作区组' : '关闭工作区', confirmLabel: hasChildren ? '关闭工作区组' : '关闭工作区' })) runAction(async () => { await client.call('workspace.close', { workspace_id: workspace.workspace_id, close_group: true }) }) } },
      ]
      if (!isGit) return items
      if (workspace.worktree?.is_linked_worktree) {
        items.push({ id: 'remove-worktree', label: '删除 Worktree 检出…', icon: <Trash2 size={15}/>, danger: true, separatorBefore: true, onSelect: async () => { if (await confirm(`删除 Worktree 检出“${workspace.worktree?.checkout_path}”？未提交的改动会阻止删除。`, { title: '删除 Worktree 检出', confirmLabel: '删除检出' })) runAction(async () => { await client.call('worktree.remove', { workspace_id: workspace.workspace_id, force: false }) }) } })
        return items
      }
      items.push(
        { id: 'new-worktree', label: '新建 Worktree…', icon: <GitBranchPlus size={15}/>, separatorBefore: true, onSelect: () => openPrompt({ title: '新建 Worktree', label: '分支名', value: '', placeholder: 'feature/my-change', submitLabel: '创建', onSubmit: async (branch) => { selectCreatedLocation(await client.call('worktree.create', { workspace_id: workspace.workspace_id, branch, focus: false })) } }) },
        { id: 'open-worktree', label: '打开 Worktree…', icon: <FolderOpen size={15}/>, onSelect: () => openPrompt({ title: '打开 Worktree', label: '检出路径', value: '', placeholder: '/absolute/path/to/worktree', submitLabel: '打开', onSubmit: async (path) => { selectCreatedLocation(await client.call('worktree.open', { workspace_id: workspace.workspace_id, path, focus: false })) } }) },
      )
      if (canCollapseGroup && groupKey) items.push({ id: 'toggle-group', label: collapsedGroups.has(groupKey) ? '展开 Worktree 组' : '收起 Worktree 组', icon: <PanelLeftClose size={15}/>, separatorBefore: true, onSelect: () => toggleCollapsedGroup(groupKey) })
      return items
    }
    if (target.kind === 'tab') {
      const tab = target.tab
      return [
        { id: 'new-tab', label: '新建标签页', icon: <Plus size={15}/>, onSelect: () => runAction(async () => { await createTabFor(tab.workspace_id) }) },
        { id: 'rename', label: '重命名标签页', icon: <Pencil size={15}/>, onSelect: () => openPrompt({ title: '重命名标签页', label: '名称', value: tab.label, submitLabel: '保存', onSubmit: async (label) => { await client.call('tab.rename', { tab_id: tab.tab_id, label }) } }) },
        { id: 'close', label: '关闭标签页', icon: <X size={15}/>, danger: true, separatorBefore: true, onSelect: () => void closeTab(tab) },
      ]
    }
    const pane = target.pane
    const surface = paneSurfaces.current.get(pane.pane_id)
    const items: ContextMenuItem[] = [
      { id: 'copy', label: '复制', icon: <Copy size={15}/>, disabled: !surface?.hasSelection(), onSelect: () => runAction(async () => { await surface?.copy() }) },
      { id: 'paste', label: '粘贴', icon: <ClipboardPaste size={15}/>, onSelect: () => runAction(async () => { await surface?.paste() }) },
      { id: 'select-all', label: '全选', icon: <TextSelect size={15}/>, onSelect: () => { surface?.selectAll() } },
      { id: 'clear-selection', label: '清除选区', icon: <Square size={15}/>, onSelect: () => { surface?.clearSelection() } },
      { id: 'search', label: '搜索', icon: <Search size={15}/>, separatorBefore: true, onSelect: () => { surface?.openSearch() } },
      { id: 'rename', label: '重命名终端', icon: <Pencil size={15}/>, separatorBefore: true, onSelect: () => openPrompt({ title: '重命名终端', label: '名称', value: pane.label || '', submitLabel: '保存', onSubmit: async (label) => { await client.call('pane.rename', { pane_id: pane.pane_id, label }) } }) },
    ]
    if (pane.label) items.push({ id: 'clear-name', label: '清除终端名称', icon: <X size={15}/>, onSelect: () => runAction(async () => { await client.call('pane.rename', { pane_id: pane.pane_id, label: null }) }) })
    if (target.sourcePaneID) items.push({ id: 'swap', label: '与当前终端互换', icon: <Move size={15}/>, onSelect: () => runAction(async () => { await client.call('pane.swap', { source_pane_id: target.sourcePaneID, target_pane_id: pane.pane_id }); setPaneID(target.sourcePaneID!) }) })
    items.push(paneModeFor(pane.pane_id) === 'chat'
      ? { id: 'view-terminal', label: '切换到终端视图', icon: <SquareTerminal size={15}/>, onSelect: () => { setPaneID(pane.pane_id); togglePaneMode(pane.pane_id, 'terminal') } }
      : { id: 'view-chat', label: '切换到对话视图', icon: <MessageSquare size={15}/>, onSelect: () => { setPaneID(pane.pane_id); togglePaneMode(pane.pane_id, 'chat') } })
    items.push(
      { id: 'split-right', label: '向右分屏', icon: <Columns2 size={15}/>, separatorBefore: true, onSelect: () => runAction(async () => { await client.call('pane.split', { workspace_id: pane.workspace_id, target_pane_id: pane.pane_id, direction: 'right', ratio: 0.5, focus: false }) }) },
      { id: 'split-down', label: '向下分屏', icon: <Rows2 size={15}/>, onSelect: () => runAction(async () => { await client.call('pane.split', { workspace_id: pane.workspace_id, target_pane_id: pane.pane_id, direction: 'down', ratio: 0.5, focus: false }) }) },
      currentLayout(snapshot, pane.tab_id)?.zoomed
        ? { id: 'zoom', label: '还原分屏', icon: <Minimize2 size={15}/>, onSelect: () => runAction(async () => { await client.call('pane.zoom', { pane_id: pane.pane_id, mode: 'off' }) }) }
        : { id: 'zoom', label: '最大化终端', icon: <Maximize2 size={15}/>, onSelect: () => runAction(async () => { await client.call('pane.zoom', { pane_id: pane.pane_id, mode: 'toggle' }) }) },
      { id: 'right-click', label: pane.right_click_passthrough ? '恢复 Herdrx 右键菜单' : '将右键发送给终端（Shift+右键仍打开本菜单）', icon: <Menu size={15}/>, separatorBefore: true, onSelect: () => runAction(async () => { const value = pane.right_click_passthrough ? 'herdr' : 'pane'; await client.call('pane.input.set', { pane_id: pane.pane_id, right_click: value }); setPaneRightClickTarget(pane.pane_id, value) }) },
      { id: 'close', label: '关闭终端', icon: <Trash2 size={15}/>, danger: true, separatorBefore: true, onSelect: async () => { if (await confirm('关闭这个终端？其中运行的进程也会结束。', { title: '关闭终端', confirmLabel: '关闭终端' })) runAction(async () => { await client.call('pane.close', { pane_id: pane.pane_id }) }) } },
    )
    // 原地终端没有分屏，也不在这里切对话视图。
    if (uiMode) return items.filter((item) => !SHELL_ONLY_PANE_ITEMS.has(item.id))
    return items
  }

  const neighborPaneID = (key: string) => {
    const layout = currentLayout(snapshot, tabID)
    const current = layout?.panes.find((item) => item.pane_id === paneID)
    if (!layout || !current) return ''
    const center = (rect: typeof current.rect) => ({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 })
    const from = center(current.rect)
    const candidates = layout.panes.filter((item) => item.pane_id !== paneID).map((item) => ({ item, point: center(item.rect) })).filter(({ point }) =>
      key === 'h' ? point.x < from.x : key === 'l' ? point.x > from.x : key === 'k' ? point.y < from.y : point.y > from.y)
    candidates.sort((left, right) => Math.hypot(left.point.x - from.x, left.point.y - from.y) - Math.hypot(right.point.x - from.x, right.point.y - from.y))
    return candidates[0]?.item.pane_id || ''
  }

  const focusNeighbor = (key: string) => {
    const next = neighborPaneID(key)
    if (!next) return
    setPaneID(next)
    afterSelectLocation()
  }

  const swapNeighbor = async (key: string) => {
    const next = neighborPaneID(key)
    if (!next) return
    await client.call('pane.swap', { source_pane_id: paneID, target_pane_id: next })
    setPaneID(next)
    afterSelectLocation()
  }

  const cyclePane = (direction: 1 | -1) => {
    // Web UI 一次只显示一个会话：按侧栏顺序轮换会话，折叠的组也算在内。
    if (uiMode) {
      const order = [...sessionGroups.flatMap((group) => group.panes), ...plainTerminals]
      if (!order.length) return
      const index = Math.max(0, order.findIndex((pane) => pane.pane_id === paneID))
      selectSession(order[(index + direction + order.length) % order.length])
      return
    }
    const ids = currentLayout(snapshot, tabID)?.panes.map((item) => item.pane_id) || []
    if (!ids.length) return
    const index = Math.max(0, ids.indexOf(paneID))
    setPaneID(ids[(index + direction + ids.length) % ids.length])
    afterSelectLocation()
  }

  const cycleTab = (direction: 1 | -1) => {
    const workspaceTabs = snapshot?.tabs.filter((item) => item.workspace_id === workspaceID) || []
    if (!workspaceTabs.length) return
    const index = Math.max(0, workspaceTabs.findIndex((item) => item.tab_id === tabID))
    selectTab(workspaceTabs[(index + direction + workspaceTabs.length) % workspaceTabs.length])
  }

  const cycleWorkspace = () => {
    const list = snapshot?.workspaces || []
    if (!list.length) return
    const index = Math.max(0, list.findIndex((item) => item.workspace_id === workspaceID))
    selectWorkspace(list[(index + 1) % list.length])
  }

  const selectWorkspace = (workspace: Workspace) => {
    const fromSwitcher = switcherOpen
    userPickedLocation.current = true
    setMobileToolsOpen(false)
    setWorkspaceID(workspace.workspace_id)
    setTabID(workspace.active_tab_id)
    setSwitcherOpen(false)
    afterSelectLocation(fromSwitcher)
  }
  const selectTab = (tab: Tab) => { const fromSwitcher = switcherOpen; userPickedLocation.current = true; setMobileToolsOpen(false); setWorkspaceID(tab.workspace_id); setTabID(tab.tab_id); setSwitcherOpen(false); afterSelectLocation(fromSwitcher) }
  const selectAgent = (agent: Agent) => { const fromSwitcher = switcherOpen; userPickedLocation.current = true; setMobileToolsOpen(false); setWorkspaceID(agent.workspace_id); setTabID(agent.tab_id); setPaneID(agent.pane_id); setSwitcherOpen(false); afterSelectLocation(fromSwitcher) }

  const enterMode = (next: WorkbenchMode, apply: (mode: WorkbenchMode) => void) => {
    if (next === mode) return
    setPrefix(false)
    setResizeMode(false)
    setMobileToolsOpen(false)
    apply(next)
  }
  // 显式切换记成设备偏好；「在 Shell 中打开」只管这一次。
  const switchMode = (next: WorkbenchMode) => enterMode(next, setMode)
  // 「在 Shell 中打开」：选中这个 pane 并切到 Shell 的终端视图（不停在对话或只读画面上）。只改网页视图，不调用 Herdr。
  const openInShell = (location: SessionLocation) => {
    goToLocation(location)
    if (paneModeFor(location.pane_id) !== 'terminal') setPaneMode(location.pane_id, 'terminal')
    setNewSessionOpen(false)
    enterMode('shell', openWorkbenchMode)
  }
  const goToLocation = (location: SessionLocation) => {
    userPickedLocation.current = true
    pendingLocation.current = { workspace_id: location.workspace_id, tab_id: location.tab_id, pane_id: location.pane_id, until: Date.now() + 10_000 }
    setWorkspaceID(location.workspace_id)
    setTabID(location.tab_id)
    setPaneID(location.pane_id)
  }
  // 打开终端只是换个视图看同一个 pane：休眠的会话照旧休眠，恢复只走「恢复」或发消息。
  const setUiTerminalOpen = (targetPaneID: string, open: boolean) => {
    setMobileToolsOpen(false)
    setUiTerminalPanes((current) => {
      const next = new Set(current)
      if (open) next.add(targetPaneID)
      else next.delete(targetPaneID)
      return next
    })
  }
  // 「打开终端」：选中这个 pane 并打开原地终端；已经开着就保持，不像标题栏的「终端」按钮那样来回切换。
  const openTerminal = (location: SessionLocation) => {
    goToLocation(location)
    openInPlaceTerminal(location.pane_id)
  }
  const openPaneTerminal = (targetPaneID: string) => {
    const pane = snapshot?.panes.find((item) => item.pane_id === targetPaneID)
    if (pane) openTerminal(pane)
  }
  // 空状态说明一个 pane 都没有，也就没有放终端的工作区：新建工作区，它自带的终端就是新终端。
  const createFirstTerminal = () => void createWorkspace().then(openInPlaceTerminal)
  const openNewSession = (targetWorkspace: string) => { setContextMenu(null); setSwitcherOpen(false); setNewSessionFromList(false); setNewSessionWorkspace(targetWorkspace); setNewSessionSeq((value) => value + 1); setNewSessionOpen(true) }
  const selectSession = (pane: Pane) => {
    userPickedLocation.current = true
    setNewSessionOpen(false)
    setWorkspaceID(pane.workspace_id)
    setTabID(pane.tab_id)
    setPaneID(pane.pane_id)
  }
  // 手机退回打开会话的那一页（任务列表或主机列表）；从通知或链接进来时换成任务列表。
  const backToTasks = () => navigateBack('/agents')
  const backTarget = cameFromApp() ? backPath() : '/agents'
  const back = { label: backTarget === '/agents' ? '返回任务列表' : backTarget === '/' ? '返回主机' : '返回', onClick: backToTasks }
  const sessionStarted = (result: StartSessionResult, firstMessage: string, requestID: string) => {
    setNewSessionOpen(false)
    goToLocation(result)
    queueFirstMessage(hostID, result.pane_id, firstMessage, requestID)
    const name = result.agent ? hostAgents?.result.agents.find((item) => item.kind === result.agent)?.name || result.agent : 'Claude'
    const text = firstMessage.trim() ? `已新建会话，${name} 正在启动；就绪后会自动发送首条消息。` : `已新建会话，${name} 正在启动。`
    setNotice(result.warning ? { tone: 'warn', text: text + result.warning } : { tone: 'ok', text })
  }

  const workspaces = snapshot?.workspaces || []
  const activeWorkspace = workspaces.find((workspace) => workspace.workspace_id === workspaceID)
  const activeWorktreeGroupKey = activeWorkspace && isLinkedWorktree(activeWorkspace) ? workspaceRepoKey(activeWorkspace) : ''
  const workspaceGroups = visibleWorkspaceGroups(workspaces, collapsedGroups, workspaceID)
  const showWorktreeGutter = workspaceGroups.some((group) => group.collapsible)
  const tabs = snapshot?.tabs.filter((tab) => tab.workspace_id === workspaceID) || []
  // Shell 侧栏的「Agent 状态」和切换面板列出所有工作区的 Agent（和 main 一样），标出所在工作区；Web UI 的会话侧栏另有分组。
  const agents = [...(snapshot?.agents || [])].sort((a, b) => statusPriority(b.agent_status) - statusPriority(a.agent_status))
  const layout = currentLayout(snapshot, tabID)
  const panes = layout?.panes.map((entry) => snapshot?.panes.find((pane) => pane.pane_id === entry.pane_id)).filter(Boolean) as Pane[] | undefined
  const activeTab = tabs.find((tab) => tab.tab_id === tabID)
  const activePane = panes?.find((pane) => pane.pane_id === paneID)
  // Herdr keeps every pane's split rect while a tab is zoomed. The desktop then
  // shows only the selected pane, across the whole tab, as a phone always does.
  const zoomed = !mobile && Boolean(layout?.zoomed)
  // Web UI 模式和手机一样一次只看一个 pane。
  const visiblePanes = mobile || zoomed || uiMode ? panes?.filter((pane) => pane.pane_id === paneID) : panes
  // 新建页盖住了会话，paneID 却还指着它，不能记成已读。
  useAgentSeen(hostID, uiMode && newSessionOpen ? [] : visiblePanes?.map((pane) => pane.pane_id), snapshot?.agents, (seenPaneID, seq) => setPageSeen((current) => current[seenPaneID] === seq ? current : { ...current, [seenPaneID]: seq }), refreshAgentAttention)
  // Take over the pane Herdr zooms, also when its zoom moves to another pane;
  // picking a pane afterwards stays local, like every other selection here.
  const zoomTarget = layout?.zoomed ? layout.focused_pane_id : ''
  useEffect(() => {
    if (!mobile && zoomTarget) setPaneID(zoomTarget)
  }, [mobile, zoomTarget])
  const hostEntries = availableHosts.some((item) => item.id === hostID) ? availableHosts : [{ id: hostID, name: host?.name || '加载主机…' }, ...availableHosts]
  const retrySeconds = retryAt > now ? Math.max(1, Math.ceil((retryAt - now) / 1000)) : 0
  const disconnected = connection === 'degraded' || connection === 'offline'
  // Herdr did not answer over a working SSH connection: offer to start it there.
  const herdrMayBeDown = host?.transport === 'ssh' && client.errorCode() === 'snapshot_failed'
  const selectedPane = snapshot?.panes.find((pane) => pane.pane_id === paneID)
  // Web UI 断线时内存里的对话还在：对话视图改用横幅，只留阅读和滚动；要启动 Herdr 时仍用遮罩。
  // Shell 的终端照旧用遮罩。
  // 从 ready 直接重连不加只读：inert 会让输入框失焦、收起手机键盘。
  const chatReadOnly = uiMode && offlineUntilReady && !herdrMayBeDown && !newSessionOpen && !uiTerminalOpen && Boolean(selectedPane && consoleShowsChat(selectedPane) && !showsScreen(selectedPane))
  const showBanner = connection === 'degraded' || (connection === 'connecting' && Boolean(snapshot)) || chatReadOnly
  const showOverlay = !chatReadOnly && (connection === 'offline' || (connection === 'connecting' && !snapshot && Boolean(message)))
  // Web UI 的侧栏：按工作区列出 Agent 会话，没有 Agent 的 pane 归到最后的「终端」组。
  // 组沿用 Herdr 的工作区顺序（拖动组头调整）；state_change_seq 在同一个 Herdr 内全局递增，组内倒序即最后活跃在前。
  const agentSeqs = new Map((snapshot?.agents || []).map((agent) => [agent.pane_id, agent.state_change_seq || 0]))
  const agentPaneIDs = new Set(agentSeqs.keys())
  const sessionGroups = workspaces
    .map((workspace) => ({ workspace, panes: (snapshot?.panes || []).filter((pane) => pane.workspace_id === workspace.workspace_id && agentPaneIDs.has(pane.pane_id)).sort((a, b) => agentSeqs.get(b.pane_id)! - agentSeqs.get(a.pane_id)!) }))
  // Herdr 的 insert_index 是移动前列表里的插入位置：插到第 index 项之前，等于长度时放到最后。
  const workspaceMoveTarget = (workspaceID: string, index: number) => {
    const from = workspaces.findIndex((item) => item.workspace_id === workspaceID)
    return from < 0 || index === from || index === from + 1 ? -1 : index
  }
  const moveWorkspace = (workspaceID: string, index: number) => {
    const target = workspaceMoveTarget(workspaceID, index)
    if (target < 0) return
    runAction(async () => {
      try {
        await client.call('workspace.move', { workspace_id: workspaceID, insert_index: target })
      } catch (reason) {
        // 旧版 Herdr 没有这个方法：说清楚要升级 Herdr，不显示原始的英文报错。
        if (herdrMethodUnsupported(reason, 'workspace.move')) throw new Error('当前 Herdr 版本不支持调整工作区顺序，请在远程主机升级 Herdr 后重试')
        throw reason
      }
    })
  }
  const groupReorder = (workspace: Workspace, index: number): SessionGroupReorder => ({
    dragging: groupDrag?.workspaceID === workspace.workspace_id,
    dropAt: groupDrag?.over === workspace.workspace_id && workspaceMoveTarget(groupDrag.workspaceID, index + (groupDrag.after ? 1 : 0)) >= 0 ? groupDrag.after ? 'after' : 'before' : undefined,
    onDragStart: () => setGroupDrag({ workspaceID: workspace.workspace_id }),
    onDragOver: (after) => setGroupDrag((current) => current && (current.over !== workspace.workspace_id || current.after !== after) ? { ...current, over: workspace.workspace_id, after } : current),
    onDrop: (after) => {
      if (groupDrag) moveWorkspace(groupDrag.workspaceID, index + (after ? 1 : 0))
      setGroupDrag(null)
    },
    onDragEnd: () => setGroupDrag(null),
  })
  const plainTerminals = (snapshot?.panes || []).filter((pane) => !agentPaneIDs.has(pane.pane_id))
  const otherPaneBlocked = (snapshot?.panes || []).some((pane) => pane.pane_id !== paneID && pane.agent_status === 'blocked')
  const beginSplitDrag = (event: ReactPointerEvent<HTMLElement>, split: LayoutSplit) => {
    if (mobile || event.pointerType === 'touch' || !layout) return
    event.preventDefault()
    event.stopPropagation()
    const session = { split, path: splitPathFromId(split.id), ratio: split.ratio, area: layout.area }
    splitDragRef.current = session
    setSplitDrag({ id: split.id, ratio: split.ratio })
    const onMove = (moveEvent: PointerEvent) => {
      const current = splitDragRef.current
      const surface = surfaceRef.current?.getBoundingClientRect()
      if (!current || !surface) return
      const ratio = ratioFromPointer(current.split, current.area, surface, moveEvent.clientX, moveEvent.clientY)
      current.ratio = ratio
      setSplitDrag({ id: current.split.id, ratio })
    }
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      const current = splitDragRef.current
      splitDragRef.current = null
      setSplitDrag(null)
      if (!current || !tabID) return
      void client.call('layout.set_split_ratio', { tab_id: tabID, path: current.path, ratio: current.ratio }).catch((reason) => {
        setActionError(reason instanceof Error ? reason.message : 'Herdr 操作失败')
      })
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }

  // 连接横幅与离线遮罩：两种模式共用，位于各自主区的最上层。
  const connectionNotices = <>
    {showBanner && <div className="connection-banner" role="status"><span>{connectionLabel(connection)}{message ? ` · ${message}` : ''}{retrySeconds ? ` · ${retrySeconds} 秒后重试` : ''}</span><Button className="button-primary" onClick={() => client.retryNow()}>立即重连</Button><Button className="button-secondary" onClick={() => navigate('/')}>返回主机</Button></div>}
    {showOverlay && <div className={`connection-overlay${connection === 'offline' ? ' connection-overlay-offline' : ''}`}><Server size={28}/><h2>{connection === 'connecting' ? '正在连接主机' : '主机暂时不可用'}</h2><p>{message || '正在建立安全连接…'}{retrySeconds ? ` ${retrySeconds} 秒后重试` : ''}</p><div className="connection-overlay-actions"><Button className="button-primary" onClick={() => client.retryNow()}>立即重连</Button><Button className="button-secondary" onClick={() => navigate('/')}>返回主机</Button></div>{herdrMayBeDown && host && <><p className="connection-overlay-hint">远程主机上的 Herdr 可能没有运行。</p><StartHerdrButton host={host} className="button-secondary" onStarted={(feedback) => { setNotice(feedback); client.retryNow() }}/>{uiMode && <Button className="button-secondary" onClick={() => openNewSession('')}><MessageSquarePlus size={15}/>新建会话</Button>}</>}</div>}
  </>
  // 终端的辅助键、本地输入和终端工具：Shell 放在顶栏或标签栏，Web UI 就地打开的终端放在会话标题栏。
  const mobileTerminalButtons = <>
    <Button className="tool-button" aria-label="终端辅助键" aria-expanded={auxiliaryKeysOpen} aria-controls="terminal-auxiliary-keys" onPointerDown={(event) => event.preventDefault()} onClick={() => setAuxiliaryKeysOpen((open) => {
      const next = !open
      keysDismissedRef.current = !next
      if (shortWorkbench && next) patchInput({ composerOpen: false })
      else if (shortWorkbench && !next) patchInput({ composerOpen: true })
      return next
    })}><Keyboard size={18}/></Button>
    <button type="button" ref={mobileToolsTrigger} className="button tool-button" aria-label="终端工具" data-terminal-controls-trigger aria-expanded={mobileToolsOpen} onClick={() => setMobileToolsOpen((value) => !value)}><MoreHorizontal size={20}/></button>
  </>
  const desktopTerminalButtons = <>
    {coarse && <Button className="tool-button" aria-label="终端辅助键" aria-expanded={auxiliaryKeysOpen} aria-controls="terminal-auxiliary-keys" data-tooltip="Esc、Ctrl、方向键等辅助键" onPointerDown={(event) => event.preventDefault()} onClick={() => setAuxiliaryKeysOpen((open) => { keysDismissedRef.current = open; return !open })}><Keyboard size={16}/></Button>}
    <Button className="tool-button" aria-label="本地输入框" aria-pressed={composerOpen} data-tooltip="在本地编辑后再整段发送" onClick={() => setDesktopInput((current) => ({ composerOpen: !current.composerOpen, directInput: current.composerOpen }))}>本地输入</Button>
    {/* Web UI 原地终端的工具按钮挂在这里；Shell 分屏的 pane 自己画 header。 */}
    {uiMode && <span className="console-terminal-tools" ref={setTerminalTools}/>}
  </>
  const sessionHeader = (pane: Pane | undefined, extra: { items: ContextMenuItem[]; actions?: ReactNode }) => {
    if (!pane) return mobile ? <SessionHeader title={host?.name || '工作台'} compact back={back} items={[{ id: 'settings', label: '工作台设置', icon: <Settings size={15}/>, onSelect: () => setSettingsOpen(true) }]}/> : null
    const workspace = workspaces.find((item) => item.workspace_id === pane.workspace_id)
    const items = [...extra.items, ...sessionItems(pane)]
    // 手机没有侧栏的工作区菜单，新建终端放在这里。
    if (mobile) items.splice(items.length - 1, 0,
      { id: 'new-terminal', label: '在此工作区新建终端', icon: <SquareTerminal size={15}/>, disabled: connection !== 'ready', separatorBefore: true, onSelect: () => runAction(() => createTerminal(pane.workspace_id)) },
      { id: 'settings', label: '工作台设置', icon: <Settings size={15}/>, onSelect: () => setSettingsOpen(true) })
    if (extra.items.length) items[extra.items.length] = { ...items[extra.items.length], separatorBefore: true }
    return <SessionHeader
      title={paneTitle(pane)}
      subtitle={[agentPaneIDs.has(pane.pane_id) && sessionStatusLabel(pane), mobile && host?.name, workspace?.label].filter(Boolean).join(' · ')}
      status={pane.agent_status}
      compact={mobile}
      back={mobile ? back : undefined}
      onRename={() => renameSession(pane)}
      terminal={{ open: uiTerminalPanes.has(pane.pane_id), returnsTo: consoleShowsChat(pane) && !showsScreen(pane) ? 'chat' : 'screen', onToggle: () => setUiTerminalOpen(pane.pane_id, !uiTerminalPanes.has(pane.pane_id)) }}
      actions={uiTerminalPanes.has(pane.pane_id) ? mobile ? mobileTerminalButtons : desktopTerminalButtons : extra.actions}
      items={items}
    />
  }
  const terminalSettings = <><DisplaySettings display={display} mobile={mobile} profile={displayProfile} onChange={updateDisplay} onReset={resetDisplay}/><label className="field"><span className="field-label">终端主题</span><Select aria-label="终端主题" className="input" value={themeName} onChange={(event) => { setThemeName(event.target.value); localStorage.setItem('herdrx.terminal-theme', event.target.value) }}>{Object.keys(terminalThemes).map((name) => <SelectOption key={name}>{name}</SelectOption>)}</Select></label><label className="setting-toggle"><Input type="checkbox" checked={enhancedContrast} onChange={(event) => { setEnhancedContrast(event.target.checked); localStorage.setItem('herdrx.enhanced-contrast', String(event.target.checked)) }}/><span><strong>增强终端对比度</strong><small>默认关闭，以免改写主题原色。开启后会提高低对比色的可读性。</small></span></label><label className="setting-toggle"><Input type="checkbox" checked={optionAsMeta} onChange={(event) => { setOptionAsMeta(event.target.checked); localStorage.setItem('herdrx.option-as-meta', String(event.target.checked)) }}/><span><strong>Option 作为 Meta</strong><small>Mac 默认开启。Option 组合键按 Meta 发送，并在按住 Option 点击时强制选择文本。</small></span></label><label className="setting-toggle"><Input type="checkbox" checked={screenReaderMode} onChange={(event) => { setScreenReaderMode(event.target.checked); localStorage.setItem('herdrx.screen-reader-mode', String(event.target.checked)) }}/><span><strong>屏幕阅读器模式</strong><small>让终端向辅助技术暴露可朗读的输出。</small></span></label><div className="setting-row"><span><strong>快捷键</strong><small>查看 Ctrl+B 前缀键位。</small></span><Button className="button-secondary" onClick={() => { setSettingsOpen(false); setHelpOpen(true) }}><Keyboard size={15}/>快捷键</Button></div></>
  const uiTerminalPane = selectedPane && { ...selectedPane, right_click_passthrough: rightClickTargets[selectedPane.pane_id] === 'pane' }
  const uiTerminal = uiTerminalOpen && selectedPane && uiTerminalPane && <TerminalPane
    inputFocusRequest={inputFocusRequest}
    externalControlsTrigger={mobile ? mobileToolsTrigger : undefined}
    compact={mobile}
    controlsOpen={mobile ? mobileToolsOpen : undefined}
    onControlsOpenChange={mobile ? setMobileToolsOpen : undefined}
    toolsTarget={mobile ? undefined : terminalTools}
    client={client}
    hostID={hostID}
    pane={uiTerminalPane}
    hibernation={paneHibernation(hibernation, selectedPane.pane_id)}
    onContextMenu={(event) => openContextMenu(event, { kind: 'pane', pane: uiTerminalPane })}
    title={paneTitle(selectedPane)}
    connectionEpoch={connectionEpoch}
    active
    connected={connection === 'ready'}
    sourceCols={layout?.panes.find((item) => item.pane_id === selectedPane.pane_id)?.rect.width}
    sourceRows={layout?.panes.find((item) => item.pane_id === selectedPane.pane_id)?.rect.height}
    layoutVersion={sidebarOpen ? 1 : 0}
    onFocus={() => {}}
    onControlReady={handleControlReady}
    onSurfaceReady={(handle) => { if (handle) paneSurfaces.current.set(selectedPane.pane_id, handle); else paneSurfaces.current.delete(selectedPane.pane_id) }}
    theme={terminalTheme}
    enhancedContrast={enhancedContrast}
    optionAsMeta={optionAsMeta}
    screenReaderMode={screenReaderMode}
    display={display}
    onFontSizeChange={setActualFontSize}
    onDisplayChange={updateDisplay}
    headerControls={mobile ? undefined : <DisplayToolbar display={display} actualFontSize={actualFontSize} onChange={updateDisplay} onSettings={() => setSettingsOpen('terminal')}/>}
    directInput={directInput}
    onDirectInput={focusDirectInput}
    keyboardInset={keyboardInset}
    transformInput={mobile ? consumeModifiers : undefined}
  />
  const sessionRow = (pane: Pane, detail: string) => {
    const active = pane.pane_id === paneID && !newSessionOpen
    const title = paneTitle(pane)
    return <div className={`session-row${active ? ' session-row-active' : ''}`} key={pane.pane_id} onContextMenu={(event) => openContextMenu(event, { kind: 'session', pane })}>
      <button type="button" className="session-row-main" aria-current={active ? 'true' : undefined} data-tooltip={title} onClick={() => selectSession(pane)}>
        {agentPaneIDs.has(pane.pane_id) ? <StatusDot status={pane.agent_status}/> : <SquareTerminal className="session-row-icon" size={14} aria-hidden="true"/>}
        <span className="session-row-text"><strong>{title}</strong>{detail && <small>{detail}</small>}</span>
      </button>
      <button type="button" className="session-more" aria-label={`${title} 的操作`} aria-haspopup="menu" onClick={(event) => openMenuAt(event, { kind: 'session', pane })}><Ellipsis size={15} aria-hidden="true"/></button>
    </div>
  }
  // Web UI 的侧栏底部多一个进 Shell 的入口（和主机栏的开关一样按设备记住）；Shell 侧栏底部写产品名。
  const sidebarFooter = <div className="sidebar-footer">{uiMode ? <button type="button" className="session-shell" data-tooltip="完整终端：分屏、Herdr 快捷键" onClick={() => switchMode('shell')}><SquareTerminal size={13}/>Shell 工作台</button> : <span>herdrx</span>}<span className="sidebar-footer-actions"><button data-tooltip="快捷键" onClick={() => setHelpOpen(true)}><Keyboard size={13}/>快捷键</button><button data-tooltip="工作台设置" onClick={() => setSettingsOpen(true)}><Settings size={13}/>设置</button></span></div>
  const openSessionGroupMenu = (event: ReactMouseEvent<HTMLElement>, workspace: Workspace, atPointer: boolean) => {
    if (atPointer) openContextMenu(event, { kind: 'session-group', workspace })
    else openMenuAt(event, { kind: 'session-group', workspace })
    loadWorkspaceBranch(workspace)
  }
  return <div ref={workbenchRef} className={`workbench ${mobile ? 'workbench-compact' : ''} ${uiMode ? 'workbench-ui' : ''} ${shortWorkbench ? 'workbench-short' : ''} ${keyboardOpen ? 'workbench-keyboard' : ''} ${!mobile && !sidebarOpen ? 'workbench-sidebar-closed' : ''}`} data-window-form={attachForm} style={{ '--workbench-height': `${viewportHeight}px`, '--workbench-offset-top': `${viewportOffsetTop}px`, '--terminal': terminalTheme.background, '--terminal-ink': terminalTheme.foreground, '--terminal-cursor': terminalTheme.cursor } as CSSProperties}>
    <h1 className="workbench-title">{host?.name || '工作台'}</h1>
    {/* 手机 Web UI 靠返回键回任务列表，没有任务入口，计数照常同步到应用图标。 */}
    {mobile && uiMode && <AgentBadgeSync/>}
    {mobile ? !uiMode && <header className="mobile-topbar mobile-topbar-shell" aria-label="工作台导航">
      <AgentOverviewLink compact/>
      <button className="mobile-location" aria-label="切换工作区或终端" aria-haspopup="dialog" onClick={() => setSwitcherOpen(true)}>
        <span className={`mobile-menu-wrap${otherPaneBlocked ? ' mobile-menu-blocked' : ''}`}><Menu size={18}/></span>
        <StatusDot status={activePane?.agent_status || 'unknown'}/>
        <span><strong>{activeWorkspace?.label || '工作区'}</strong><small>{host?.name || '连接中…'} · {activeTab?.label || '终端'}{(panes?.length || 0) > 1 ? ` · ${activePane ? paneTitle(activePane) : `${(panes?.findIndex((pane) => pane.pane_id === paneID) || 0) + 1}/${panes?.length}`}` : ''}</small></span>
      </button>
      {/* 连上是常态，这时把宽度留给工作区名。 */}
      {connection !== 'ready' && <div className={`connection connection-${connection}`} aria-label={connectionLabel(connection)} data-tooltip={connectionLabel(connection)}><span/><span>{connectionLabel(connection)}</span></div>}
      <ModeSwitch mode={mode} onChange={switchMode}/>
      {paneID && <PaneViewToggle className="mobile-view-toggle" mode={paneModeFor(paneID)} onChange={(mode) => togglePaneMode(paneID, mode)}/>}
      {mobileTerminalButtons}
    </header> : <header className="hostbar" aria-label="主机导航">
      <button className="hostbar-home" aria-label="返回主机列表" data-tooltip="管理主机" onClick={() => navigate('/')}><BrandIcon/><span>herdrx</span></button>
      <Button className="tool-button" aria-label={sidebarOpen ? '收起侧边栏' : '展开侧边栏'} data-tooltip="切换侧边栏 · Ctrl+B B" onClick={() => setSidebarOpen((value) => !value)}>{sidebarOpen ? <PanelLeftClose size={14}/> : <PanelLeftOpen size={14}/>}</Button>
      <nav className="host-tabs" ref={hostTabsRef} aria-label="选择主机">
        {hostEntries.map((item) => <a key={item.id} href={`/h/${encodeURIComponent(item.id)}`} className={`host-tab ${item.id === hostID ? 'host-tab-active' : ''}`} aria-current={item.id === hostID ? 'page' : undefined} data-tooltip={item.name} onClick={(event) => {
          if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
          event.preventDefault()
          navigate(`/h/${encodeURIComponent(item.id)}`)
        }}>{item.name}</a>)}
      </nav>
      <Button className="tool-button" aria-label="重命名当前主机" data-tooltip="重命名当前主机" disabled={!host} onClick={() => { if (host) openPrompt({ title: '重命名主机', label: '主机名称', value: host.name, submitLabel: '保存名称', onSubmit: async (name) => { const result = await api.renameHost(hostID, name); setHost(result.host); setAvailableHosts((current) => current.map((item) => item.id === hostID ? result.host : item)) } }) }}><Pencil size={13}/></Button>
      <div className={`connection connection-${connection}`} data-tooltip={hostListError || undefined}><span/><span>{hostConnectionText(connection, host?.transport, hostListError)}</span>{!uiMode && <Button className="tool-button hostbar-switcher" aria-label="切换工作区或终端" data-tooltip={`切换工作区或终端 · ${activeWorkspace?.label || ""} / ${activeTab?.label || ""} · Ctrl+B W`} onClick={() => setSwitcherOpen(true)}><Menu size={14}/></Button>}<Button className="tool-button" aria-label="工作台设置" data-tooltip="工作台设置" onClick={() => setSettingsOpen(true)}><Settings size={14}/></Button><Button className="tool-button hostbar-reconnect" aria-label="重新连接" data-tooltip="重新连接" onClick={() => client.retryNow()}><RefreshCw size={13}/></Button></div>
      {/* 放在连接状态右边：Shell 多出的切换按钮和状态文字的长短都不会挪动它。 */}
      <ModeSwitch mode={mode} onChange={switchMode}/>
      <AgentOverviewLink compact className="hostbar-agents"/>
    </header>}
    {mobile && !uiMode && (panes?.length || 0) > 1 && <nav className="mobile-pane-chips" aria-label="切换终端">{panes!.map((pane) => <button type="button" key={pane.pane_id} className={`mobile-pane-chip${pane.pane_id === paneID ? ' mobile-pane-chip-active' : ''}`} aria-pressed={pane.pane_id === paneID} onClick={() => { setPaneID(pane.pane_id); afterSelectLocation() }}><StatusDot status={pane.agent_status || 'unknown'}/>{paneTitle(pane)}</button>)}</nav>}
    {!mobile && uiMode && <aside className="workbench-sidebar session-sidebar" onContextMenu={(event) => openContextMenu(event, { kind: 'sidebar' })}>
      <div className="session-sidebar-top"><button type="button" className="session-new" disabled={connection !== 'ready'} onClick={() => openNewSession('')}><MessageSquarePlus size={15} aria-hidden="true"/>新建会话</button><button type="button" className="session-new session-new-menu" aria-label="新建" aria-haspopup="menu" aria-expanded={contextMenu?.target.kind === 'new'} data-tooltip="新建终端、Agent 或工作区" onClick={openNewMenu}><Plus size={15} aria-hidden="true"/></button></div>
      <nav className="session-list" aria-label="会话">
        {sessionGroups.map(({ workspace, panes: groupPanes }, index) => <SessionGroup key={workspace.workspace_id} label={workspace.label} icon={<Folder size={13}/>} detail={workspaceBranchText(workspace, workspaceBranches)} collapsed={collapsedGroups.has(`session:${workspace.workspace_id}`)} onToggle={() => toggleCollapsedGroup(`session:${workspace.workspace_id}`)} onMenu={(event, atPointer) => openSessionGroupMenu(event, workspace, atPointer)} reorder={groupReorder(workspace, index)}>
          {groupPanes.map((pane) => sessionRow(pane, sessionStatusLabel(pane)))}
        </SessionGroup>)}
        {plainTerminals.length > 0 && <SessionGroup label="终端" icon={<SquareTerminal size={13}/>} className="session-group-terminals" collapsed={collapsedGroups.has('session:terminals')} onToggle={() => toggleCollapsedGroup('session:terminals')}>
          {plainTerminals.map((pane) => sessionRow(pane, workspaces.find((item) => item.workspace_id === pane.workspace_id)?.label || ''))}
        </SessionGroup>}
      </nav>
      {sidebarFooter}
    </aside>}
    {!mobile && !uiMode && <aside className="workbench-sidebar" onContextMenu={(event) => openContextMenu(event, { kind: 'sidebar' })}>
      <SidebarSection title="工作区" action={<button className="workspace-create" aria-label="新建工作区" disabled={workspaceBusy || connection !== 'ready'} onClick={() => void createWorkspace()}><Plus size={14}/><span>{workspaceBusy ? '创建中…' : '新建'}</span></button>}>
        {workspaceGroups.map((group) => {
          // `group.key` is a repo path and need not be unique, so the React key and
          // the DOM id come from the parent workspace, which is emitted once.
          const groupID = `workspace-group-${group.parent.workspace_id}`
          const activeChildInGroup = group.children.some((workspace) => workspace.workspace_id === workspaceID)
          return <div className="workspace-group" key={group.parent.workspace_id} id={groupID}>
            {workspaceSidebarItem(group.parent, { selected: group.parent.workspace_id === workspaceID, child: false, gutter: showWorktreeGutter, groupID, toggleDisabled: activeChildInGroup, branch: workspaceBranchText(group.parent, workspaceBranches), collapsed: group.collapsed, collapsible: group.collapsible, onSelect: selectWorkspace, onContextMenu: openWorkspaceContextMenu, onToggle: group.collapsible ? () => toggleCollapsedGroup(group.key) : undefined })}
            {group.children.map((workspace) => workspaceSidebarItem(workspace, { selected: workspace.workspace_id === workspaceID, child: true, gutter: showWorktreeGutter, branch: workspaceBranchText(workspace, workspaceBranches), onSelect: selectWorkspace, onContextMenu: openWorkspaceContextMenu }))}
          </div>
        })}
      </SidebarSection>
      <SidebarSection title="Agent 状态">
        {agents.length === 0 ? <p className="sidebar-empty">暂无 Agent</p> : agents.map((agent) => <button className={`sidebar-row agent-row ${agent.pane_id === paneID ? 'sidebar-row-active' : ''}`} key={agent.pane_id} data-tooltip={`${agentDisplayName(agent, snapshot?.panes)} · ${workspaceName(workspaces, agent.workspace_id)} · ${sessionStatusLabel(agent)}`} aria-current={agent.pane_id === paneID ? 'true' : undefined} onClick={() => selectAgent(agent)} onContextMenu={(event) => openAgentContextMenu(event, agent)}><StatusDot status={agent.agent_status}/><span className="agent-meta"><strong>{agentDisplayName(agent, snapshot?.panes)}</strong><small>{workspaceName(workspaces, agent.workspace_id)}</small></span><span className="agent-state">{sessionStatusLabel(agent)}</span></button>)}
      </SidebarSection>
      {sidebarFooter}
    </aside>}

    <main className="workbench-main">
      {!mobile && !uiMode && <header className="tabbar">
        <div className={`tabs-scroller${tabOverflow.left ? ' tabs-overflow-left' : ''}${tabOverflow.right ? ' tabs-overflow-right' : ''}`}><div className="tabs" ref={tabsRef}>{tabs.map((tab) => <div className={tab.tab_id === tabID ? 'tab tab-active' : 'tab'} key={tab.tab_id} onContextMenu={(event) => openContextMenu(event, { kind: 'tab', tab })}><button className="tab-select" aria-pressed={tab.tab_id === tabID} data-tooltip={tab.label} onClick={() => selectTab(tab)}><StatusDot status={tab.agent_status}/>{tab.label !== String(tab.number) && <small className="tab-number">{tab.number}</small>}<span>{tab.label}{layout?.zoomed && tab.tab_id === tabID ? ' Z' : ''}</span></button><button className="tab-close" aria-label={`关闭标签页 ${tab.label}`} data-tooltip="关闭标签页" onClick={() => void closeTab(tab)}><X size={12}/></button></div>)}<button className="tab-add" aria-label="新建" aria-haspopup="menu" aria-expanded={contextMenu?.target.kind === 'new'} data-tooltip="新建终端、Agent 或工作区" onClick={openNewMenu}><Plus size={14}/></button></div></div>
        <span className="tabbar-summary" data-tooltip={activeWorkspace?.label}>{activeWorkspace?.label} · {terminalCountLabel(panes?.length || 0)}</span>
        {desktopTerminalButtons}
      </header>}

      {/* 从任务列表直接进新建页面时快照可能还没到：位置和目录的默认值都来自快照，先显示加载。 */}
      {uiMode ? newSessionOpen && snapshot ? <NewSessionComposer hostID={hostID} hosts={hostEntries} onHostChange={(id) => navigate(`/h/${encodeURIComponent(id)}?new=1`, { replace: true })} snapshot={snapshot} workspaceID={newSessionWorkspace} openSeq={newSessionSeq} defaultCwd={newSessionFromList ? undefined : selectedPane?.cwd} compact={mobile} onClose={mobile ? backToTasks : () => setNewSessionOpen(false)} onStarted={sessionStarted} onOpenTerminal={openTerminal}/>
        : <ConsoleSurface hostID={hostID} client={client} pane={selectedPane} hibernation={selectedPane && paneHibernation(hibernation, selectedPane.pane_id)} hibernationMode={selectedPane && hibernationMode(hibernation, selectedPane.pane_id)} closed={hibernation?.closed} onClosedGone={(closedPaneID) => setHibernation((current) => current && withoutClosed(current, closedPaneID))} compact={mobile} connected={connection === 'ready'} connectionEpoch={connectionEpoch} loading={!snapshot && !message} onOpenTerminal={openPaneTerminal} onNewSession={() => openNewSession('')} onNewTerminal={createFirstTerminal} onMoved={goToLocation} renderHeader={sessionHeader} screen={Boolean(selectedPane && showsScreen(selectedPane))} terminal={uiTerminal || undefined} overlay={connectionNotices} readOnly={chatReadOnly}/>
        : <section className="terminal-surface" aria-label="终端工作区" ref={surfaceRef}>
        {connectionNotices}
        {visiblePanes?.map((pane) => {
          const interactivePane = { ...pane, right_click_passthrough: rightClickTargets[pane.pane_id] === 'pane' }
          // Herdr resizes only the zoomed pane to the whole area; another pane
          // picked here keeps its split size.
          const sourceRect = zoomed && pane.pane_id === layout?.focused_pane_id ? layout.area : layout?.panes.find((item) => item.pane_id === pane.pane_id)?.rect
          return <div className="pane-position" key={`${connectionEpoch}:${pane.pane_id}`} style={mobile ? undefined : paneStyle(layout!, pane.pane_id)}>
            <TerminalPane inputFocusRequest={inputFocusRequest} externalControlsTrigger={mobile ? mobileToolsTrigger : undefined} compact={mobile} controlsOpen={mobile ? mobileToolsOpen : undefined} onControlsOpenChange={mobile ? setMobileToolsOpen : undefined} client={client} hostID={hostID} pane={interactivePane} title={paneTitle(pane)} connectionEpoch={connectionEpoch} active={pane.pane_id === paneID} connected={connection === 'ready'} viewMode={paneModeFor(pane.pane_id)} onViewModeChange={(mode) => togglePaneMode(pane.pane_id, mode)} hibernation={paneHibernation(hibernation, pane.pane_id)} hibernationMode={hibernationMode(hibernation, pane.pane_id)} sourceCols={sourceRect?.width} sourceRows={sourceRect?.height} layoutVersion={sidebarOpen ? 1 : 0} onFocus={() => setPaneID(pane.pane_id)} onContextMenu={(event) => { const sourcePaneID = paneID && paneID !== pane.pane_id ? paneID : undefined; setPaneID(pane.pane_id); openContextMenu(event, { kind: 'pane', pane: interactivePane, sourcePaneID }) }} onControlReady={pane.pane_id === paneID ? handleControlReady : undefined} onSurfaceReady={(handle) => { if (handle) paneSurfaces.current.set(pane.pane_id, handle); else paneSurfaces.current.delete(pane.pane_id) }} theme={terminalTheme} enhancedContrast={enhancedContrast} optionAsMeta={optionAsMeta} screenReaderMode={screenReaderMode} display={display} onFontSizeChange={pane.pane_id === paneID ? setActualFontSize : undefined} onDisplayChange={updateDisplay} headerControls={!mobile && pane.pane_id === paneID ? <DisplayToolbar display={display} actualFontSize={actualFontSize} onChange={updateDisplay} onSettings={() => setSettingsOpen(true)}/> : undefined} directInput={directInput} onDirectInput={focusDirectInput} keyboardInset={keyboardInset} transformInput={touchKeys && pane.pane_id === paneID ? consumeModifiers : undefined}/>
          </div>
        })}
        {!snapshot && !message && <div className="terminal-loading"><i/><span>加载 Herdr 会话…</span></div>}
        {!mobile && !layout?.zoomed && layout?.splits.map((split) => <div key={split.id} role="separator" aria-orientation={split.direction === 'right' ? 'vertical' : 'horizontal'} aria-label={split.direction === 'right' ? '左右调整分屏' : '上下调整分屏'} className={`split-resize-handle split-resize-handle-${split.direction}${splitDrag?.id === split.id ? ' split-resize-handle-active' : ''}`} style={splitHandleStyle(layout, split, splitDrag?.id === split.id ? splitDrag.ratio : undefined)} onPointerDown={(event) => beginSplitDrag(event, split)}/>)}
      </section>}

      {resizeMode && <div className="mode-bar"><strong>调整分屏 RESIZE</strong>{resizeModeBarItems().map((item) => <span key={item}>{item}</span>)}</div>}
      {prefix && !resizeMode && <div className="mode-bar"><strong>前缀模式 PREFIX</strong>{prefixModeBarItems().map((item) => <span key={item}>{item}</span>)}</div>}
      {notice && !actionError && !switcherOpen && <div className={`action-toast action-toast-${notice.tone}`} role="status"><span>{notice.text}</span><button aria-label="关闭提示" onClick={() => setNotice(null)}><X size={14}/></button></div>}
      {actionError && !switcherOpen && <div className="action-toast" role="alert"><span>{actionError}</span><button aria-label="关闭错误提示" onClick={() => setActionError('')}><X size={14}/></button></div>}
      {/* 当前 pane 的 Agent 在等选择时，浮出对话框答题卡片（认不出的对话框不出卡片）。 */}
      {/* Claude pane 的对话视图（Web UI 模式和 Shell 的对话视图）自己显示交互卡片。 */}
      {selectedPane?.agent_status === 'blocked' && connection === 'ready' && !(uiMode && newSessionOpen) && !((uiMode || chatOpen) && consoleShowsChat(selectedPane) && !showsScreen(selectedPane)) && <div className="workbench-dialog-card"><DialogCard key={`${hostID}\n${paneID}`} primary hostID={hostID} paneID={paneID}/></div>}
      {(!uiMode || uiTerminal) && ((!chatOpen && (composerOpen || mobile || screenOpen)) || (touchKeys && auxiliaryKeysOpen)) && <div className="workbench-dock" ref={dockRef}>
      {!chatOpen && <Composer compact={mobile} hostID={hostID} paneID={paneID} visible={composerOpen || screenOpen} directInput={directInput && !screenOpen} localOnly={screenOpen} sendDisabled={connection !== 'ready'} placeholder={disconnected ? '主机未连接，暂不能发送' : undefined} onDirectInput={focusDirectInput} onLocalInput={() => patchInput({ composerOpen: true, directInput: false })} onPasteImages={(files) => void pasteImages(files)}/>}
      {touchKeys && auxiliaryKeysOpen && <div id="terminal-auxiliary-keys" className="keybar" onPointerDown={(event) => { if ((event.target as HTMLElement).closest('button')) event.preventDefault() }} role="toolbar" aria-label="终端辅助键">
        {[...TERMINAL_AUXILIARY_KEYS, ...TERMINAL_AUXILIARY_EXTRA_KEYS].map((key) => <Fragment key={key.id}>
          {key.id === 'ctrlC' && STICKY_MODIFIER_KEYS.map((modifier) => <button key={modifier.id} className={stickyModifiers[modifier.id] ? 'key-active' : undefined} aria-label={modifier.aria} aria-pressed={stickyModifiers[modifier.id]} disabled={!terminalInput} onClick={() => updateStickyModifiers({ ...stickyModifiersRef.current, [modifier.id]: !stickyModifiersRef.current[modifier.id] })}>{modifier.label}</button>)}
          <button aria-label={key.aria} disabled={!terminalInput} onClick={key.repeatable ? undefined : () => { const data = consumeModifiers(key.bytes); if (data) terminalInput?.(data) }} {...(key.repeatable ? repeatOnHold(key.bytes) : {})}>{key.label}</button>
        </Fragment>)}
        <button aria-label="粘贴到终端，不自动回车" disabled={!paneID} data-tooltip="粘贴到终端，不自动回车" onClick={() => void pasteClipboardToTerminal()}>粘贴</button><button className={prefix ? 'key-active' : ''} aria-label="前缀键 Ctrl+B" onClick={() => setPrefix((value) => !value)}>⌘B</button><button disabled={!paneID} aria-label="上传图片" data-tooltip="上传图片" onClick={() => fileInputRef.current?.click()}><ImageIcon size={14}/></button>
      </div>}
      </div>}
      <Input ref={fileInputRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif" style={{ display: 'none' }} onChange={(event) => void handleImageUpload(event)} />
    </main>

    {switcherOpen && <Modal title="切换工作区或终端" className="switcher" closeLabel="关闭切换位置" onClose={() => setSwitcherOpen(false)}>
      <SwitcherGroup title="工作区">{uiMode && <button disabled={connection !== 'ready'} onClick={() => openNewSession('')}><MessageSquarePlus size={16}/><span><strong>新建会话</strong><small>在远程主机的目录里启动 Claude 或 Codex</small></span></button>}<button disabled={workspaceBusy || connection !== 'ready'} onClick={() => void createWorkspace()}><Plus size={16}/><span><strong>新建工作区</strong></span></button>{workspaces.map((workspace) => <button aria-current={workspace.workspace_id === workspaceID ? 'true' : undefined} key={workspace.workspace_id} onClick={() => selectWorkspace(workspace)}><StatusDot status={workspace.agent_status}/><span><strong>{workspace.number} · {workspace.label}</strong><small>{workspaceSwitcherDetail(workspace.pane_count, workspaceBranchText(workspace, workspaceBranches))}</small></span></button>)}</SwitcherGroup>
      {!uiMode && <SwitcherGroup title="标签页"><button onClick={() => { setSwitcherOpen(false); runAction(async () => { await createTabFor(workspaceID) }) }}><Plus size={16}/><span><strong>新建标签页</strong></span></button>{tabs.map((tab) => <button aria-pressed={tab.tab_id === tabID} key={tab.tab_id} onClick={() => selectTab(tab)}><StatusDot status={tab.agent_status}/><span><strong>{tab.number} · {tab.label}</strong><small>{terminalCountLabel(tab.pane_count)}</small></span></button>)}</SwitcherGroup>}
      <SwitcherGroup title="终端">{(uiMode ? snapshot?.panes.filter((pane) => pane.workspace_id === workspaceID) : panes)?.map((pane) => <button key={pane.pane_id} aria-pressed={pane.pane_id === paneID} onClick={() => { if (uiMode) selectSession(pane); else setPaneID(pane.pane_id); setSwitcherOpen(false); afterSelectLocation(true) }}><StatusDot status={pane.agent_status || 'unknown'}/><span><strong>{paneTitle(pane)}</strong><small>{pane.cwd}</small></span></button>)}</SwitcherGroup>
      {!uiMode && agents.length > 0 && <SwitcherGroup title="Agent">{agents.map((agent) => <button key={agent.pane_id} onClick={() => selectAgent(agent)}><StatusDot status={agent.agent_status}/><span><strong>{agentDisplayName(agent, snapshot?.panes)}</strong><small>{workspaceName(workspaces, agent.workspace_id)} · {sessionStatusLabel(agent)}</small></span></button>)}</SwitcherGroup>}
      <SwitcherGroup title="主机"><a className="switcher-host-manage" href="/" onClick={(event) => { if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; event.preventDefault(); navigate('/') }}><Server size={16}/><span><strong>管理主机</strong></span></a>{mobile && !uiMode && <a className="switcher-host-manage" href="/agents" onClick={followLink('/agents')}><Bot size={16}/><span><strong>任务</strong></span></a>}{hostEntries.map((item) => <a key={item.id} href={`/h/${encodeURIComponent(item.id)}`} className={item.id === hostID ? 'host-tab-active' : ''} aria-current={item.id === hostID ? 'page' : undefined} onClick={(event) => { if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; event.preventDefault(); setSwitcherOpen(false); navigate(`/h/${encodeURIComponent(item.id)}`) }}><Server size={16}/><span><strong>{item.name}</strong></span></a>)}</SwitcherGroup>
      <SwitcherGroup title="操作">{!uiMode && <>{paneID && <button aria-pressed={paneModeFor(paneID) === 'chat'} onClick={() => { togglePaneMode(paneID, paneModeFor(paneID) === 'chat' ? 'terminal' : 'chat'); setSwitcherOpen(false) }}>{paneModeFor(paneID) === 'chat' ? <SquareTerminal size={16}/> : <MessageSquare size={16}/>}<span><strong>{paneModeFor(paneID) === 'chat' ? '切换到终端视图' : '切换到对话视图'}</strong><small>{paneModeFor(paneID) === 'chat' ? '回到完整终端' : '读取终端文本并发送输入'}</small></span></button>}{paneID && <button aria-pressed={paneModeFor(paneID) === 'screen'} onClick={() => { togglePaneMode(paneID, paneModeFor(paneID) === 'screen' ? 'terminal' : 'screen'); setSwitcherOpen(false) }}>{paneModeFor(paneID) === 'screen' ? <SquareTerminal size={16}/> : <ScrollText size={16}/>}<span><strong>{paneModeFor(paneID) === 'screen' ? '切换到终端视图' : '切换到画面视图'}</strong><small>{paneModeFor(paneID) === 'screen' ? '回到完整终端' : '按屏幕宽度重排终端文字，不改远端尺寸'}</small></span></button>}{mobile && <button onClick={() => { patchInput({ composerOpen: !composerOpen }); setSwitcherOpen(false) }}><Keyboard size={16}/><span><strong>{composerOpen ? '收起输入框' : '打开输入框'}</strong></span></button>}<button onClick={() => void runPrefixAction('v')}><Columns2 size={16}/><span><strong>左右分屏</strong></span></button><button onClick={() => void runPrefixAction('-')}><Rows2 size={16}/><span><strong>上下分屏</strong></span></button><button onClick={() => void runPrefixAction('z')}><ZoomIn size={16}/><span><strong>聚焦当前终端</strong></span></button></>}<button onClick={() => { setSwitcherOpen(false); setSettingsOpen(true) }}><Settings size={16}/><span><strong>设置</strong></span></button></SwitcherGroup>
      {actionError && <div className="switcher-feedback" role="alert"><span>{actionError}</span><button aria-label="关闭错误提示" onClick={() => setActionError('')}><X size={16}/></button></div>}
    </Modal>}
    {settingsOpen && <Modal title="工作台设置" className="settings-modal" closeLabel="关闭设置" onClose={() => setSettingsOpen(false)}><div className="form-stack"><div className="setting-row"><span><strong>界面外观</strong><small>导航与弹窗配色；网站和终端主题单独设置。</small></span><AppearanceToggle scope="workbench"/></div>{uiMode ? <details className="setup-details" open={settingsOpen === 'terminal'}><summary>终端显示</summary><div className="form-stack">{terminalSettings}</div></details> : terminalSettings}<div className="setting-row"><span><strong>Agent 通知</strong><small>{notificationHint}</small></span><Button className="button-secondary" disabled={iosWithoutNotification || notificationPermission === 'denied'} onClick={async () => { setNotificationPermission(await enablePushNotifications()); pushStatusRef.current = null }}><Bell size={15}/>{notificationButtonLabel}</Button></div><Button className="button-primary" onClick={() => setSettingsOpen(false)}>完成</Button></div></Modal>}
    {helpOpen && <Modal title="快捷键" className="keymap-modal" closeLabel="关闭快捷键" onClose={() => setHelpOpen(false)}><div className="keymap-help">{keymapHelpGroups().map((group) => <section key={group.id} className="keymap-group"><h3>{group.title}</h3><ul>{group.entries.map((entry) => <li key={entry.chord} className={entry.implemented ? undefined : 'keymap-unimplemented'}><kbd>{entry.chord}</kbd><span>{entry.label}</span></li>)}</ul></section>)}</div></Modal>}
    {contextMenu && <ContextMenu x={contextMenu.x} y={contextMenu.y} sheet={mobile} label={contextMenuLabel(contextMenu.target.kind)} items={contextItems(contextMenu.target)} onClose={() => setContextMenu(null)}/>}
    {prompt && <PromptDialog prompt={prompt} onClose={() => setPrompt(null)}/>}
    {confirmationDialog}
  </div>
}

function workspaceSidebarItem(workspace: Workspace, options: {
  selected: boolean
  child: boolean
  gutter: boolean
  branch: string
  collapsed?: boolean
  collapsible?: boolean
  groupID?: string
  toggleDisabled?: boolean
  onSelect: (workspace: Workspace) => void
  onContextMenu: (event: ReactMouseEvent, workspace: Workspace) => void
  onToggle?: () => void
}) {
  const tooltip = `${workspace.label}${options.branch ? ` · ${options.branch}` : ''} · ${workspaceCountLabel(workspace.pane_count, workspace.tab_count)}`
  const collapseLabel = options.collapsed ? '展开' : '收起'
  return <div className={`workspace-item${options.child ? ' workspace-item-child' : ''}`} key={workspace.workspace_id} onContextMenu={(event) => options.onContextMenu(event, workspace)}>
    {options.gutter ? options.collapsible
      ? <button type="button" className="workspace-group-toggle" aria-expanded={!options.collapsed} aria-controls={options.groupID} aria-label={`${collapseLabel} ${workspace.label} 的 Worktree 组`} aria-disabled={options.toggleDisabled || undefined} data-tooltip={options.toggleDisabled ? '当前工作区在此组内' : undefined} onClick={(event) => { event.stopPropagation(); if (options.toggleDisabled) return; options.onToggle?.() }}>{options.collapsed ? <ChevronRight size={14} aria-hidden="true"/> : <ChevronDown size={14} aria-hidden="true"/>}</button>
      : <span className="workspace-group-spacer" aria-hidden="true"/>
    : null}
    <button type="button" className={`sidebar-row workspace-row${options.child ? ' workspace-row-child' : ''}${options.selected ? ' sidebar-row-active' : ''}`} aria-current={options.selected ? 'true' : undefined} data-tooltip={tooltip} onClick={() => options.onSelect(workspace)} onContextMenu={(event) => options.onContextMenu(event, workspace)}>
      <StatusDot status={workspace.agent_status}/>
      <span className="workspace-number">{workspace.number}</span>
      <span className="workspace-copy"><strong>{workspace.label}</strong>{options.branch ? <small className="workspace-branch">{options.branch}</small> : null}</span>
      {workspace.tab_count > 1 && <small className="workspace-count">{workspace.tab_count}</small>}
    </button>
  </div>
}

// Web UI 模式一次只看一个会话，没有分屏。
const SHELL_ONLY_PREFIX_ACTIONS = new Set<PrefixAction>(['split-right', 'split-down', 'zoom', 'resize-mode', 'swap-left', 'swap-down', 'swap-up', 'swap-right'])
const SHELL_ONLY_PANE_ITEMS = new Set(['view-terminal', 'view-chat', 'split-right', 'split-down', 'swap', 'zoom'])

function SidebarSection({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return <section className="sidebar-section"><div className="sidebar-section-title"><span>{title}</span>{action}</div><div className="sidebar-list">{children}</div></section>
}

function SwitcherGroup({ title, children }: { title: string; children: ReactNode }) {
  return <section className="switcher-group"><h3>{title}</h3><div>{children}</div></section>
}

function workspaceName(workspaces: Workspace[], id: string) { return workspaces.find((workspace) => workspace.workspace_id === id)?.label || id }
function currentLayout(snapshot: Snapshot | null, tabID: string): Layout | undefined { return snapshot?.layouts.find((layout) => layout.tab_id === tabID) }
function paneStyle(layout: Layout, paneID: string) {
  const pane = layout.panes.find((item) => item.pane_id === paneID)
  if (!pane || !layout.area.width || !layout.area.height) return {}
  if (layout.zoomed) return { left: 0, top: 0, width: '100%', height: '100%' }
  // Herdr's layout includes terminal-cell-sized separator gaps. Let each web
  // pane meet its neighbour; the CSS border supplies a single-pixel divider.
  const right = Math.min(layout.area.x + layout.area.width, ...layout.panes
    .filter((item) => item.rect.x >= pane.rect.x + pane.rect.width && item.rect.y < pane.rect.y + pane.rect.height && item.rect.y + item.rect.height > pane.rect.y)
    .map((item) => item.rect.x))
  const bottom = Math.min(layout.area.y + layout.area.height, ...layout.panes
    .filter((item) => item.rect.y >= pane.rect.y + pane.rect.height && item.rect.x < pane.rect.x + pane.rect.width && item.rect.x + item.rect.width > pane.rect.x)
    .map((item) => item.rect.y))
  return {
    left: `${((pane.rect.x - layout.area.x) / layout.area.width) * 100}%`,
    top: `${((pane.rect.y - layout.area.y) / layout.area.height) * 100}%`,
    width: `${((right - pane.rect.x) / layout.area.width) * 100}%`,
    height: `${((bottom - pane.rect.y) / layout.area.height) * 100}%`,
  }
}

// 和推送的完成延迟一样（push_monitor.go 的 pushDoneDelay）。
const PAGE_DONE_DELAY_MS = 60_000

async function showAgentNotification(name: string, status: string, hostID: string, paneID: string, pushStatus: PushStatusCache) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return
  const title = agentNotificationTitle(name, status)
  const options: NotificationOptions = { body: status === 'blocked' ? 'Agent 正在等待你的输入。' : 'Agent 已完成后台工作。', tag: `herdrx:${hostID}:${paneID}`, data: { url: workbenchPaneURL(hostID, paneID) } }
  if ('serviceWorker' in navigator) {
    const registration = await navigator.serviceWorker.ready
    // 服务端确认本浏览器的订阅仍属于当前用户时，由推送发同一条通知（有 60 秒完成延迟和
    // 已读判断），页内再发只会重复；换了用户、订阅已过期或被删除时页面自己兜底。
    if (await pushDeliversForThisUser(registration, pushStatus)) return
    await registration.showNotification(title, options)
  } else {
    new Notification(title, options)
  }
}

// 订阅状态按 endpoint 缓存 60 秒；读取失败当作未订阅，宁可重复也不漏通知。缓存属于
// 工作台实例，换登录会重新挂载工作台，不会把上一个用户的结果带过去。
const PUSH_STATUS_TTL_MS = 60_000
type PushStatusCache = { current: { endpoint: string; subscribed: boolean; at: number } | null }
async function pushDeliversForThisUser(registration: ServiceWorkerRegistration, cache: PushStatusCache) {
  const subscription = await registration.pushManager?.getSubscription().catch(() => null)
  if (!subscription) return false
  const { endpoint } = subscription
  const cached = cache.current
  if (cached?.endpoint === endpoint && Date.now() - cached.at < PUSH_STATUS_TTL_MS) return cached.subscribed
  const subscribed = await api.pushSubscriptionStatus(endpoint).then((result) => result.subscribed === true, () => false)
  cache.current = { endpoint, subscribed, at: Date.now() }
  return subscribed
}

async function enablePushNotifications(): Promise<NotificationPermission> {
  if (!('Notification' in window) || !('serviceWorker' in navigator)) return 'denied'
  const permission = await Notification.requestPermission()
  if (permission !== 'granted') return permission
  const registration = await navigator.serviceWorker.ready
  const config = await api.pushConfig()
  let subscription = await registration.pushManager.getSubscription()
  if (!subscription) {
    subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: decodeBase64URL(config.public_key) })
  }
  await api.subscribePush(subscription.toJSON())
  return permission
}

function decodeBase64URL(value: string) {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/')
  const decoded = atob(normalized + '='.repeat((4 - normalized.length % 4) % 4))
  return Uint8Array.from(decoded, (character) => character.charCodeAt(0))
}

function attachHorizontalWheel(element: HTMLElement) {
  const wheel = (event: WheelEvent) => {
    if (event.ctrlKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY) || element.scrollWidth <= element.clientWidth) return
    const previous = element.scrollLeft
    const unit = event.deltaMode === 1 ? 24 : event.deltaMode === 2 ? element.clientWidth : 1
    element.scrollLeft += event.deltaY * unit
    if (element.scrollLeft !== previous) event.preventDefault()
  }
  element.addEventListener('wheel', wheel, { passive: false })
  return () => element.removeEventListener('wheel', wheel)
}

function loadRightClickTargets(hostID: string): Record<string, 'herdr' | 'pane'> {
  try {
    const parsed = JSON.parse(localStorage.getItem(`herdrx.right-click.${hostID}`) || '{}') as Record<string, unknown>
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, 'herdr' | 'pane'] => entry[1] === 'herdr' || entry[1] === 'pane'))
  } catch {
    return {}
  }
}

function uiTerminalPanesKey(hostID: string) {
  return `herdrx.ui-terminal-panes.${hostID}`
}

function loadUiTerminalPanes(hostID: string) {
  try {
    const parsed = JSON.parse(sessionStorage.getItem(uiTerminalPanesKey(hostID)) || '[]') as unknown
    return new Set(Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [])
  } catch {
    return new Set<string>()
  }
}

function collapsedSpacesKey(hostID: string) {
  return `herdrx.collapsed-spaces.${hostID}`
}

// 超时和读取失败多半是一时的（登录 shell 加载慢、连接抖动）：不缓存，下次打开菜单再查。
function transientProbeFailure(result: { supported: boolean; reason?: string }) {
  return !result.supported && (result.reason === 'timeout' || result.reason === 'read_failed')
}

function agentsUnavailableText(reason?: HostAgentsResult['reason']) {
  if (reason === 'unsupported_agent') return '这台主机的受控端版本较旧，查不了已安装的 Agent；在远程主机执行 herdrx update 升级受控端后刷新页面即可检测。'
  if (reason === 'revoked') return CONTROLLED_HOST_REVOKED_TEXT
  if (reason === 'shell_unavailable') return '远程主机上没有可用的登录 shell。'
  if (reason === 'timeout') return '检测超时（登录 shell 加载较慢）。'
  return '检测失败。'
}
