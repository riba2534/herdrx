import { Modal } from '../components/Modal'
import { useConfirm } from '../components/useConfirm'
import { Input } from '../components/Form'
import { Select, SelectOption } from '../components/Select'
import { BrandIcon } from '../components/Brand'
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ChangeEvent, type MouseEvent as ReactMouseEvent, type ReactNode, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { AlarmClock, ArrowDown, ArrowUp, Bell, Bot, ClipboardPaste, Copy, Ellipsis, Folder, FolderOpen, GitBranchPlus, Image as ImageIcon, Keyboard, Menu, MessageSquare, MessageSquarePlus, MoreHorizontal, PanelLeftClose, PanelLeftOpen, Pencil, Plus, RefreshCw, ScrollText, Search, Server, Settings, Square, SquareTerminal, TextSelect, Trash2, X } from 'lucide-react'
import { ContextMenu, type ContextMenuItem } from '../components/ContextMenu'
import { PromptDialog, type PromptState } from '../components/PromptDialog'
import { Button, StatusDot } from '../components/ui'
import { TerminalPane, type PaneSurfaceHandle } from '../components/TerminalPane'
import { ConsoleSurface, consoleShowsChat } from '../components/workbench-ui/ConsoleSurface'
import { launcherStorageKey, NewSessionComposer, type SessionLocation } from '../components/workbench-ui/NewSessionComposer'
import { SessionGroup, type SessionGroupReorder } from '../components/workbench-ui/SessionGroup'
import { SessionHeader } from '../components/workbench-ui/SessionHeader'
import { HibernationSettingsForm } from '../components/workbench-ui/HibernationSettings'
import { queueFirstMessage, useFirstMessages } from '../components/workbench-ui/firstMessage'
import { createClientID } from '../lib/workbench'
import { isLocalInputTarget, isModifierKey, isPrefixChord, keymapHelpGroups, matchPrefixAction, prefixModeBarItems } from '../lib/keymap'
import { Composer } from '../components/Composer'
import { DialogCard } from '../components/DialogCard'
import { StartHerdrButton, type HerdrStartFeedback } from '../components/StartHerdr'
import { DisplaySettings, DisplayToolbar } from '../components/DisplayControls'
import { AppearanceToggle } from '../components/AppearanceToggle'
import { AgentBadgeSync, AgentOverviewLink, refreshAgentAttention } from '../components/AgentOverviewLink'
import { documentFocused, useAgentSeen } from '../lib/useAgentSeen'
import { withSeenRounds } from '../lib/agentStatus'
import { useTerminalDisplay, useWorkbenchViewport } from '../lib/displayPreferences'
import { needsHomeScreenForNotifications } from '../lib/pwa'
import { api } from '../lib/api'
import { hibernationMode, keptAwake, paneHibernation, sessionStatusText, wakesOnOpen, withKeepAwake, withoutClosed } from '../lib/hibernation'
import { wakePane } from '../lib/wake'
import { applyModifiers, hasModifiers, herdrKeyFor, isModifiableKey, KEY_REPEAT_DELAY_MS, KEY_REPEAT_INTERVAL_MS, NO_MODIFIERS, pasteTextTooLarge, sanitizePasteText, STICKY_MODIFIER_KEYS, TERMINAL_AUXILIARY_EXTRA_KEYS, TERMINAL_AUXILIARY_KEYS, type StickyModifiers } from '../lib/terminalKeys'
import { readPaneViewMode, subscribePaneViewModes, writePaneViewMode, type PaneViewMode } from '../lib/paneViewMode'
import { backPath, cameFromApp, navigate, navigateBack } from '../lib/navigation'
import { usePaneDeepLink, workbenchPaneURL } from '../lib/workbenchDeepLink'
import { WorkbenchClient } from '../lib/workbench'
import { agentDisplayName, agentNotificationTitle, connectionLabel, contextMenuLabel, hostConnectionText, sessionTitle, workspaceSwitcherDetail } from '../lib/labels'
import { applyAttachWindowForm, cacheWorkbenchSession, matchWorkbenchLocation, peekWorkbenchSession, workbenchClientClass, workbenchLocationFromSession, workbenchWindowForm, type WorkbenchLocation } from '../lib/workbenchSession'
import { readWorkbenchSession, useWorkbenchSessionPersistence } from '../lib/workbenchSessionPersistence'
import { workspaceBranchText, workspaceGroupHasChildren } from '../lib/workspaceGroups'
import { useWorkspaceBranches } from '../lib/useWorkspaceBranches'
import { loadCollapsedGroups, persistCollapsedGroups } from '../lib/collapsedGroups'
import { terminalThemes } from '../lib/themes'
import type { HibernationStatus, HostAgentsResult, Host, HostAgent, Layout, Pane, SeenRounds, Snapshot, StartSessionResult, Tab, Workspace } from '../types'


type ContextTarget =
  | { kind: 'sidebar' }
  | { kind: 'pane'; pane: Pane }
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
  const [newSessionOpen, setNewSessionOpen] = useState(false)
  // 新建页面默认放进的工作区；空串是新建工作区。
  const [newSessionWorkspace, setNewSessionWorkspace] = useState('')
  const [newSessionSeq, setNewSessionSeq] = useState(0)
  // 从任务列表进来的新建页看不到当前 pane（它可能是别的设备恢复出来的），默认目录不取它。
  const [newSessionFromList, setNewSessionFromList] = useState(false)
  // 在标题栏就地打开终端的 pane，按主机记在本标签页，切换主机或刷新后还开着。
  const [uiTerminalPanes, setUiTerminalPanes] = useState<Set<string>>(() => loadUiTerminalPanes(hostID))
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
  // Claude 会话显示为对话还是画面，按 pane 记录，键包含登录会话与主机；刷新后保留。
  const [paneModes, setPaneModes] = useState<Record<string, PaneViewMode>>({})
  useEffect(() => subscribePaneViewModes(() => setPaneModes({})), [])
  const paneModeFor = (targetPaneID: string) => paneModes[targetPaneID] ?? readPaneViewMode(hostID, targetPaneID)
  const setPaneMode = (targetPaneID: string, mode: PaneViewMode) => {
    setPaneModes((current) => ({ ...current, [targetPaneID]: mode }))
    writePaneViewMode(hostID, targetPaneID, mode)
  }
  // 只有 Claude 会话能改看只读画面（手机上按屏宽折行看宽输出）。
  const showsScreen = (pane: Pane) => consoleShowsChat(pane) && paneModeFor(pane.pane_id) === 'screen'
  // 就地打开的终端带着工作台的 dock（本地输入框和辅助键）。
  const uiTerminalOpen = !newSessionOpen && uiTerminalPanes.has(paneID)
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
  const [hostAgents, setHostAgents] = useState<{ hostID: string; result: HostAgentsResult } | null>(null)
  const agentsRequest = useRef('')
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
  const pasteImagesTo = async (targetPaneID: string, files: File[]) => {
    if (!host || !targetPaneID || !files.length) return
    if (files.some((file) => file.size > 20 * 1024 * 1024)) {
      setActionError('图片大小超过 20MB 限制')
      return
    }
    try {
      for (const file of files) await api.pasteImage(host.id, targetPaneID, file, true)
      setActionError('')
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '图片上传失败')
    }
  }
  const pasteImages = (files: File[]) => pasteImagesTo(paneID, files)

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
  }, [composerOpen, auxiliaryKeysOpen, mobile, viewportHeight, uiTerminalOpen])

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
    if (terminal) openInPlaceTerminal(target.paneID)
  }, () => setNotice({ tone: 'warn', text: '该 Agent 所在的 pane 已关闭' }))
  // 任务列表的「新建」带 ?new=1 进来：打开新建页面后去掉参数，刷新不会再打开。
  useEffect(() => {
    const fromURL = () => {
      const url = new URL(window.location.href)
      // 新建页上换主机时，旧主机的页面卸载前也会收到这次 popstate，参数要留给新主机的页面。
      if (url.pathname !== `/h/${encodeURIComponent(hostID)}` || url.searchParams.get('new') !== '1') return
      url.searchParams.delete('new')
      window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash)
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
  }, [prefix, paneID, tabID, workspaceID, snapshot, terminalInput, directInput, client])

  const runPrefixAction = async (event: KeyboardEvent) => {
    try {
      if (!snapshot || !paneID) return
      const match = matchPrefixAction(event)
      if (!match || !match.binding.implemented) { setActionError(''); return }
      const action = match.binding.action
      if (action === 'close-pane' && await confirm('关闭当前终端？其中运行的进程也会结束。', { title: '关闭终端', confirmLabel: '关闭终端' })) await client.call('pane.close', { pane_id: paneID })
      else if (action === 'cycle-pane-next') cyclePane(1)
      else if (action === 'cycle-pane-previous') cyclePane(-1)
      else if (action === 'new-terminal') await createTerminal(workspaceID)
      else if (action === 'toggle-sidebar') setSidebarOpen((value) => !value)
      else if (action === 'switcher') setSwitcherOpen(true)
      else if (action === 'new-workspace') await createWorkspace()
      else if (action === 'switch-workspace') cycleWorkspace()
      else if (action === 'close-workspace') {
        const workspace = snapshot.workspaces.find((item) => item.workspace_id === workspaceID)
        if (workspace && await confirm(`关闭工作区“${workspace.label}”？其中运行的进程也会结束。`, { title: '关闭工作区', confirmLabel: '关闭工作区' })) await client.call('workspace.close', { workspace_id: workspace.workspace_id, close_group: true })
      }
      else if (action === 'rename-pane') {
        const pane = snapshot.panes.find((item) => item.pane_id === paneID)
        if (pane) openPrompt({ title: '重命名终端', label: '名称', value: pane.label || '', submitLabel: '保存', onSubmit: async (label) => { await client.call('pane.rename', { pane_id: pane.pane_id, label }) } })
      }
      else if (action === 'help') setHelpOpen(true)
      else if (action === 'settings') setSettingsOpen(true)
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

  const openInPlaceTerminal = (targetPaneID?: string) => {
    if (!targetPaneID) return
    setNewSessionOpen(false)
    setUiTerminalOpen(targetPaneID, true)
  }
  // 新建的终端是空 shell，只读画面没什么可看，直接打开原地终端。
  const createTerminal = async (targetWorkspaceID: string) => openInPlaceTerminal(await createTabFor(targetWorkspaceID))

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
    // 安装状态按主机在本页缓存：每次探测都要在远程主机上跑一次 shell。
    if (hostAgents?.hostID === hostID || agentsRequest.current === hostID) return
    agentsRequest.current = hostID
    void api.hostAgents(hostID)
      .then((result) => setHostAgents({ hostID, result }))
      .catch(() => setHostAgents({ hostID, result: { agents: [], supported: false, reason: 'read_failed' } }))
      .finally(() => { if (agentsRequest.current === hostID) agentsRequest.current = '' })
  }

  const startAgent = async (agent: HostAgent) => {
    const pane = snapshot?.panes.find((item) => item.pane_id === paneID)
    const cwd = pane?.cwd || pane?.foreground_cwd || ''
    if (!cwd.startsWith('/')) throw new Error('当前终端没有可用的目录。用「新建会话」填写目录后启动。')
    let launcher = agent.command
    try { launcher = localStorage.getItem(launcherStorageKey(hostID, agent.kind)) || launcher } catch { /* storage unavailable */ }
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
      installed.forEach((agent, index) => items.push({
        id: `agent-${agent.kind}`, label: agent.name, icon: <Bot size={15}/>, disabled: !ready,
        hint: index < 9 ? String(index + 1) : undefined, accessKey: index < 9 ? String(index + 1) : undefined,
        onSelect: () => runAction(() => startAgent(agent)),
      }))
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

  const sessionItems = (pane: Pane): ContextMenuItem[] => {
    const what = paneKind(pane)
    const title = paneTitle(pane)
    const items: ContextMenuItem[] = [
      { id: 'rename', label: '重命名', icon: <Pencil size={15}/>, onSelect: () => renameSession(pane) },
    ]
    if (pane.label) items.push({ id: 'clear-name', label: '清除名称', icon: <X size={15}/>, onSelect: () => runAction(async () => { await client.call('pane.rename', { pane_id: pane.pane_id, label: null }) }) })
    if (pane.agent === 'claude') {
      const on = keptAwake(hibernation, pane.pane_id)
      items.push({ id: 'keep-awake', label: '保持唤醒', icon: <AlarmClock size={15}/>, hint: on ? '已开启' : undefined, tooltip: '开启后空闲再久也不休眠这个会话', onSelect: () => runAction(async () => {
        await api.setKeepAwake(hostID, pane.pane_id, !on)
        setHibernation((current) => current && withKeepAwake(current, pane.pane_id, !on))
      }) })
    }
    if (consoleShowsChat(pane)) {
      const screen = showsScreen(pane)
      items.push({ id: 'view', label: screen ? '显示为对话' : '显示为画面', icon: screen ? <MessageSquare size={15}/> : <ScrollText size={15}/>, tooltip: screen ? undefined : '按屏幕宽度重排终端文字，不改远端尺寸', onSelect: () => setPaneMode(pane.pane_id, screen ? 'chat' : 'screen') })
    }
    items.push(
      { id: 'open-terminal', label: '打开终端', icon: <SquareTerminal size={15}/>, onSelect: () => openTerminal(pane) },
      { id: 'close', label: `关闭${what}`, icon: <Trash2 size={15}/>, danger: true, separatorBefore: true, onSelect: async () => { if (await confirm(`关闭${what}“${title}”？其中运行的进程也会结束。`, { title: `关闭${what}`, confirmLabel: `关闭${what}` })) runAction(async () => { await client.call('pane.close', { pane_id: pane.pane_id }) }) } },
    )
    return items
  }

  const workspaceItems = (workspace: Workspace): ContextMenuItem[] => {
    const hasChildren = workspaceGroupHasChildren(workspaces, workspace)
    const isGit = Boolean(workspace.worktree || workspace.branch || gitWorkspaces[workspace.workspace_id])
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
    return items
  }

  const contextItems = (target: ContextTarget): ContextMenuItem[] => {
    if (target.kind === 'new') return newMenuItems()
    if (target.kind === 'session') return sessionItems(target.pane)
    if (target.kind === 'session-group') {
      const [first, ...rest] = workspaceItems(target.workspace)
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
    items.push(
      { id: 'right-click', label: pane.right_click_passthrough ? '恢复 Herdrx 右键菜单' : '将右键发送给终端（Shift+右键仍打开本菜单）', icon: <Menu size={15}/>, separatorBefore: true, onSelect: () => runAction(async () => { const value = pane.right_click_passthrough ? 'herdr' : 'pane'; await client.call('pane.input.set', { pane_id: pane.pane_id, right_click: value }); setPaneRightClickTarget(pane.pane_id, value) }) },
      { id: 'close', label: '关闭终端', icon: <Trash2 size={15}/>, danger: true, separatorBefore: true, onSelect: async () => { if (await confirm('关闭这个终端？其中运行的进程也会结束。', { title: '关闭终端', confirmLabel: '关闭终端' })) runAction(async () => { await client.call('pane.close', { pane_id: pane.pane_id }) }) } },
    )
    return items
  }

  // 按侧栏的顺序轮换，收起的组也算在内。
  const cyclePane = (direction: 1 | -1) => {
    const order = [...sessionGroups.flatMap((group) => group.panes), ...plainTerminals]
    if (!order.length) return
    const index = Math.max(0, order.findIndex((pane) => pane.pane_id === paneID))
    selectSession(order[(index + direction + order.length) % order.length])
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
  const goToLocation = (location: SessionLocation) => {
    userPickedLocation.current = true
    pendingLocation.current = { workspace_id: location.workspace_id, tab_id: location.tab_id, pane_id: location.pane_id, until: Date.now() + 10_000 }
    setWorkspaceID(location.workspace_id)
    setTabID(location.tab_id)
    setPaneID(location.pane_id)
  }
  // 打开休眠会话的终端视图就恢复它；恢复失败过的留给用户先看终端。
  const wakeIfHibernated = (targetPaneID: string) => {
    if (wakesOnOpen(paneHibernation(hibernation, targetPaneID))) void wakePane(hostID, targetPaneID)
  }
  const setUiTerminalOpen = (targetPaneID: string, open: boolean) => {
    if (open) wakeIfHibernated(targetPaneID)
    setMobileToolsOpen(false)
    setUiTerminalPanes((current) => {
      const next = new Set(current)
      if (open) next.add(targetPaneID)
      else next.delete(targetPaneID)
      sessionStorage.setItem(uiTerminalPanesKey(hostID), JSON.stringify([...next]))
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
  const layout = currentLayout(snapshot, tabID)
  // 新建页盖住了会话，paneID 却还指着它，不能记成已读。
  useAgentSeen(hostID, newSessionOpen ? [] : [paneID], snapshot?.agents, (seenPaneID, seq) => setPageSeen((current) => current[seenPaneID] === seq ? current : { ...current, [seenPaneID]: seq }), refreshAgentAttention)
  const hostEntries = availableHosts.some((item) => item.id === hostID) ? availableHosts : [{ id: hostID, name: host?.name || '加载主机…' }, ...availableHosts]
  const retrySeconds = retryAt > now ? Math.max(1, Math.ceil((retryAt - now) / 1000)) : 0
  const disconnected = connection === 'degraded' || connection === 'offline'
  // Herdr did not answer over a working SSH connection: offer to start it there.
  const herdrMayBeDown = host?.transport === 'ssh' && client.errorCode() === 'snapshot_failed'
  const selectedPane = snapshot?.panes.find((pane) => pane.pane_id === paneID)
  // 断线时内存里的对话还在：对话视图改用横幅，只留阅读和滚动；要启动 Herdr 时仍用遮罩。
  // 从 ready 直接重连不加只读：inert 会让输入框失焦、收起手机键盘。
  const chatReadOnly = offlineUntilReady && !herdrMayBeDown && !newSessionOpen && !uiTerminalOpen && Boolean(selectedPane && consoleShowsChat(selectedPane) && !showsScreen(selectedPane))
  const showBanner = connection === 'degraded' || (connection === 'connecting' && Boolean(snapshot)) || chatReadOnly
  const showOverlay = !chatReadOnly && (connection === 'offline' || (connection === 'connecting' && !snapshot && Boolean(message)))
  // 侧栏：按工作区列出 Agent 会话，没有 Agent 的 pane 归到最后的「终端」组。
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
    if (target >= 0) runAction(async () => { await client.call('workspace.move', { workspace_id: workspaceID, insert_index: target }) })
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

  // 连接横幅与离线遮罩，位于主区的最上层。
  const connectionNotices = <>
    {showBanner && <div className="connection-banner" role="status"><span>{connectionLabel(connection)}{message ? ` · ${message}` : ''}{retrySeconds ? ` · ${retrySeconds} 秒后重试` : ''}</span><Button className="button-primary" onClick={() => client.retryNow()}>立即重连</Button><Button className="button-secondary" onClick={() => navigate('/')}>返回主机</Button></div>}
    {showOverlay && <div className={`connection-overlay${connection === 'offline' ? ' connection-overlay-offline' : ''}`}><Server size={28}/><h2>{connection === 'connecting' ? '正在连接主机' : '主机暂时不可用'}</h2><p>{message || '正在建立安全连接…'}{retrySeconds ? ` ${retrySeconds} 秒后重试` : ''}</p><div className="connection-overlay-actions"><Button className="button-primary" onClick={() => client.retryNow()}>立即重连</Button><Button className="button-secondary" onClick={() => navigate('/')}>返回主机</Button></div>{herdrMayBeDown && host && <><p className="connection-overlay-hint">远程主机上的 Herdr 可能没有运行。</p><StartHerdrButton host={host} className="button-secondary" onStarted={(feedback) => { setNotice(feedback); client.retryNow() }}/><Button className="button-secondary" onClick={() => openNewSession('')}><MessageSquarePlus size={15}/>新建会话</Button></>}</div>}
  </>
  // 原地终端的辅助键、本地输入和终端工具，放在会话标题栏。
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
    <span className="console-terminal-tools" ref={setTerminalTools}/>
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
    pane={uiTerminalPane}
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
  const sidebarFooter = <div className="sidebar-footer"><span>herdrx</span><span className="sidebar-footer-actions"><button data-tooltip="快捷键" onClick={() => setHelpOpen(true)}><Keyboard size={13}/>快捷键</button><button data-tooltip="工作台设置" onClick={() => setSettingsOpen(true)}><Settings size={13}/>设置</button></span></div>
  const openSessionGroupMenu = (event: ReactMouseEvent<HTMLElement>, workspace: Workspace, atPointer: boolean) => {
    if (atPointer) openContextMenu(event, { kind: 'session-group', workspace })
    else openMenuAt(event, { kind: 'session-group', workspace })
    loadWorkspaceBranch(workspace)
  }
  return <div ref={workbenchRef} className={`workbench ${mobile ? 'workbench-compact' : ''} workbench-ui ${shortWorkbench ? 'workbench-short' : ''} ${keyboardOpen ? 'workbench-keyboard' : ''} ${!mobile && !sidebarOpen ? 'workbench-sidebar-closed' : ''}`} data-window-form={attachForm} style={{ '--workbench-height': `${viewportHeight}px`, '--workbench-offset-top': `${viewportOffsetTop}px`, '--terminal': terminalTheme.background, '--terminal-ink': terminalTheme.foreground, '--terminal-cursor': terminalTheme.cursor } as CSSProperties}>
    <h1 className="workbench-title">{host?.name || '工作台'}</h1>
    {/* 手机靠返回键回任务列表，没有任务入口，计数照常同步到应用图标。 */}
    {mobile && <AgentBadgeSync/>}
    {!mobile && <header className="hostbar" aria-label="主机导航">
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
      <div className={`connection connection-${connection}`} data-tooltip={hostListError || undefined}><span/><span>{hostConnectionText(connection, host?.transport, hostListError)}</span><Button className="tool-button" aria-label="工作台设置" data-tooltip="工作台设置" onClick={() => setSettingsOpen(true)}><Settings size={14}/></Button><Button className="tool-button hostbar-reconnect" aria-label="重新连接" data-tooltip="重新连接" onClick={() => client.retryNow()}><RefreshCw size={13}/></Button></div>
      <AgentOverviewLink compact className="hostbar-agents"/>
    </header>}
    {!mobile && <aside className="workbench-sidebar session-sidebar" onContextMenu={(event) => openContextMenu(event, { kind: 'sidebar' })}>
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

    <main className="workbench-main">
      {/* 从任务列表直接进新建页面时快照可能还没到：位置和目录的默认值都来自快照，先显示加载。 */}
      {newSessionOpen && snapshot ? <NewSessionComposer hostID={hostID} hosts={hostEntries} onHostChange={(id) => navigate(`/h/${encodeURIComponent(id)}?new=1`, { replace: true })} snapshot={snapshot} workspaceID={newSessionWorkspace} openSeq={newSessionSeq} defaultCwd={newSessionFromList ? undefined : selectedPane?.cwd} compact={mobile} onClose={mobile ? backToTasks : () => setNewSessionOpen(false)} onStarted={sessionStarted} onOpenTerminal={openTerminal}/>
        : <ConsoleSurface hostID={hostID} client={client} pane={selectedPane} hibernation={selectedPane && paneHibernation(hibernation, selectedPane.pane_id)} hibernationMode={selectedPane && hibernationMode(hibernation, selectedPane.pane_id)} closed={hibernation?.closed} onClosedGone={(closedPaneID) => setHibernation((current) => current && withoutClosed(current, closedPaneID))} compact={mobile} connected={connection === 'ready'} connectionEpoch={connectionEpoch} loading={!snapshot && !message} onOpenTerminal={openPaneTerminal} onNewSession={() => openNewSession('')} onNewTerminal={createFirstTerminal} onMoved={goToLocation} renderHeader={sessionHeader} screen={Boolean(selectedPane && showsScreen(selectedPane))} terminal={uiTerminal || undefined} overlay={connectionNotices} readOnly={chatReadOnly}/>}

      {prefix && <div className="mode-bar"><strong>前缀模式 PREFIX</strong>{prefixModeBarItems().map((item) => <span key={item}>{item}</span>)}</div>}
      {notice && !actionError && !switcherOpen && <div className={`action-toast action-toast-${notice.tone}`} role="status"><span>{notice.text}</span><button aria-label="关闭提示" onClick={() => setNotice(null)}><X size={14}/></button></div>}
      {actionError && !switcherOpen && <div className="action-toast" role="alert"><span>{actionError}</span><button aria-label="关闭错误提示" onClick={() => setActionError('')}><X size={14}/></button></div>}
      {/* 当前 pane 的 Agent 在等选择时，浮出对话框答题卡片（认不出的对话框不出卡片）。 */}
      {/* Claude 会话的对话视图自己显示交互卡片。 */}
      {selectedPane?.agent_status === 'blocked' && connection === 'ready' && !newSessionOpen && !(consoleShowsChat(selectedPane) && !showsScreen(selectedPane)) && <div className="workbench-dialog-card"><DialogCard key={`${hostID}\n${paneID}`} primary hostID={hostID} paneID={paneID}/></div>}
      {uiTerminal && (composerOpen || mobile || (touchKeys && auxiliaryKeysOpen)) && <div className="workbench-dock" ref={dockRef}>
      <Composer compact={mobile} hostID={hostID} paneID={paneID} visible={composerOpen} directInput={directInput} sendDisabled={connection !== 'ready'} placeholder={disconnected ? '主机未连接，暂不能发送' : undefined} onDirectInput={focusDirectInput} onLocalInput={() => patchInput({ composerOpen: true, directInput: false })} onPasteImages={(files) => void pasteImages(files)}/>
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
      <SwitcherGroup title="工作区"><button disabled={connection !== 'ready'} onClick={() => openNewSession('')}><MessageSquarePlus size={16}/><span><strong>新建会话</strong><small>在远程主机的目录里启动 Claude 或 Codex</small></span></button><button disabled={workspaceBusy || connection !== 'ready'} onClick={() => void createWorkspace()}><Plus size={16}/><span><strong>新建工作区</strong></span></button>{workspaces.map((workspace) => <button aria-current={workspace.workspace_id === workspaceID ? 'true' : undefined} key={workspace.workspace_id} onClick={() => selectWorkspace(workspace)}><StatusDot status={workspace.agent_status}/><span><strong>{workspace.number} · {workspace.label}</strong><small>{workspaceSwitcherDetail(workspace.pane_count, workspaceBranchText(workspace, workspaceBranches))}</small></span></button>)}</SwitcherGroup>
      <SwitcherGroup title="终端">{snapshot?.panes.filter((pane) => pane.workspace_id === workspaceID).map((pane) => <button key={pane.pane_id} aria-pressed={pane.pane_id === paneID} onClick={() => { selectSession(pane); setSwitcherOpen(false); afterSelectLocation(true) }}><StatusDot status={pane.agent_status || 'unknown'}/><span><strong>{paneTitle(pane)}</strong><small>{pane.cwd}</small></span></button>)}</SwitcherGroup>
      <SwitcherGroup title="主机"><a className="switcher-host-manage" href="/" onClick={(event) => { if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; event.preventDefault(); navigate('/') }}><Server size={16}/><span><strong>管理主机</strong></span></a>{hostEntries.map((item) => <a key={item.id} href={`/h/${encodeURIComponent(item.id)}`} className={item.id === hostID ? 'host-tab-active' : ''} aria-current={item.id === hostID ? 'page' : undefined} onClick={(event) => { if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; event.preventDefault(); setSwitcherOpen(false); navigate(`/h/${encodeURIComponent(item.id)}`) }}><Server size={16}/><span><strong>{item.name}</strong></span></a>)}</SwitcherGroup>
      <SwitcherGroup title="操作"><button onClick={() => { setSwitcherOpen(false); setSettingsOpen(true) }}><Settings size={16}/><span><strong>设置</strong></span></button></SwitcherGroup>
      {actionError && <div className="switcher-feedback" role="alert"><span>{actionError}</span><button aria-label="关闭错误提示" onClick={() => setActionError('')}><X size={16}/></button></div>}
    </Modal>}
    {settingsOpen && <Modal title="工作台设置" className="settings-modal" closeLabel="关闭设置" onClose={() => setSettingsOpen(false)}><div className="form-stack"><div className="setting-row"><span><strong>界面外观</strong><small>导航与弹窗配色；网站和终端主题单独设置。</small></span><AppearanceToggle scope="workbench"/></div><details className="setup-details" open={settingsOpen === 'terminal'}><summary>终端显示</summary><div className="form-stack">{terminalSettings}</div></details><div className="setting-row"><span><strong>Agent 通知</strong><small>{notificationHint}</small></span><Button className="button-secondary" disabled={iosWithoutNotification || notificationPermission === 'denied'} onClick={async () => { setNotificationPermission(await enablePushNotifications()); pushStatusRef.current = null }}><Bell size={15}/>{notificationButtonLabel}</Button></div><HibernationSettingsForm hostID={hostID}/><Button className="button-primary" onClick={() => setSettingsOpen(false)}>完成</Button></div></Modal>}
    {helpOpen && <Modal title="快捷键" className="keymap-modal" closeLabel="关闭快捷键" onClose={() => setHelpOpen(false)}><div className="keymap-help">{keymapHelpGroups().map((group) => <section key={group.id} className="keymap-group"><h3>{group.title}</h3><ul>{group.entries.map((entry) => <li key={entry.chord} className={entry.implemented ? undefined : 'keymap-unimplemented'}><kbd>{entry.chord}</kbd><span>{entry.label}</span></li>)}</ul></section>)}</div></Modal>}
    {contextMenu && <ContextMenu x={contextMenu.x} y={contextMenu.y} sheet={mobile} label={contextMenuLabel(contextMenu.target.kind)} items={contextItems(contextMenu.target)} onClose={() => setContextMenu(null)}/>}
    {prompt && <PromptDialog prompt={prompt} onClose={() => setPrompt(null)}/>}
    {confirmationDialog}
  </div>
}

function SwitcherGroup({ title, children }: { title: string; children: ReactNode }) {
  return <section className="switcher-group"><h3>{title}</h3><div>{children}</div></section>
}

function currentLayout(snapshot: Snapshot | null, tabID: string): Layout | undefined { return snapshot?.layouts.find((layout) => layout.tab_id === tabID) }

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

function agentsUnavailableText(reason?: HostAgentsResult['reason']) {
  if (reason === 'unsupported_agent') return '这台主机的受控端版本较旧，查不了已安装的 Agent；升级受控端后刷新页面即可检测。'
  if (reason === 'shell_unavailable') return '远程主机上没有可用的登录 shell。'
  if (reason === 'timeout') return '检测超时（登录 shell 加载较慢）。'
  return '检测失败。'
}
