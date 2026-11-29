import { useEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent, type ReactNode } from 'react'
import type { ITheme } from '@xterm/xterm'
import { Clock3, MessageSquarePlus, Moon, SquareTerminal } from 'lucide-react'
import { ChatView } from '../ChatView'
import { ScreenView } from '../ScreenView'
import { DialogCard, usePrimaryDialogCard } from '../DialogCard'
import { useConfirm } from '../useConfirm'
import { Button } from '../ui'
import type { ContextMenuItem } from '../ContextMenu'
import { composerInFlight, composerStatusText, idleComposerSend, readComposerDraft, readComposerSend, runComposerPrompt, subscribeComposer, writeComposerDraft } from '../../lib/composerDrafts'
import { useAppearance } from '../../lib/appearance'
import type { ConsoleMode } from '../../lib/console/claudeScreen'
import { hibernationBanner, useClosedSession, wakesOnOpen } from '../../lib/hibernation'
import { clearWakeFailure, readWakeState, useWakeState, wakePane } from '../../lib/wake'
import { terminalThemes } from '../../lib/themes'
import type { WorkbenchClient } from '../../lib/workbench'
import type { ClosedHibernation, HibernationState, Pane, PaneDialog } from '../../types'
import { cancelFirstMessage, useFirstMessageState } from './firstMessage'
import type { SessionLocation } from './NewSessionComposer'
import './workbench-ui.css'

/** Web UI 模式用对话视图显示的 pane（v1 只支持 Claude）；其余 pane 显示只读画面。 */
export const consoleShowsChat = (pane: Pane) => pane.agent === 'claude'

/** 只读画面的配色：底色和正文跟随控制台，ANSI 色板按深浅外观取一套终端主题。 */
function useConsoleScreenTheme(): ITheme {
  const [appearance] = useAppearance('workbench')
  return useMemo(() => ({
    ...terminalThemes[appearance === 'dark' ? 'GitHub Dark' : 'Catppuccin Latte'],
    background: 'var(--console-code-bg)',
    foreground: 'var(--console-text)',
  }), [appearance])
}

/**
 * 非 Claude pane 的单行命令输入：与 Shell 模式的本地输入框共用同一份草稿和发送事务
 * （服务端读屏防护、固定的消息编号、结果不确定不重发）。Enter 发送，Shift+Enter 换行。
 */
function ConsoleCommandInput({ hostID, paneID, connected, onOpenTerminal }: { hostID: string; paneID: string; connected: boolean; onOpenTerminal: () => void }) {
  const [value, setValue] = useState(() => readComposerDraft(hostID, paneID))
  const [send, setSend] = useState(() => readComposerSend(hostID, paneID))
  // 发送因对话框被拒绝：显示答题卡片（工作台已有主卡片时不重复）。
  const [refusedDialog, setRefusedDialog] = useState<PaneDialog | null>()
  const primaryCard = usePrimaryDialogCard(hostID, paneID)
  const { confirm, dialog: confirmDialog } = useConfirm(`${hostID}\n${paneID}`)

  useEffect(() => subscribeComposer(() => {
    setValue(readComposerDraft(hostID, paneID))
    setSend(readComposerSend(hostID, paneID))
  }), [hostID, paneID])
  useEffect(() => {
    if (send.status !== 'delivered') return
    const timer = window.setTimeout(() => idleComposerSend(hostID, paneID), 3500)
    return () => window.clearTimeout(timer)
  }, [send.status, send.revision, hostID, paneID])

  // 确认框在发送结果回来之后才弹：按此刻的连接状态判断，不用发起时的快照。
  const connectedRef = useRef(connected)
  connectedRef.current = connected
  const sending = send.status === 'sending' || composerInFlight(hostID, paneID)
  const submit = (force = false) => {
    if (!connectedRef.current || !readComposerDraft(hostID, paneID).trim() || composerInFlight(hostID, paneID)) return
    setRefusedDialog(undefined)
    void runComposerPrompt(hostID, paneID, { force }).then(async (result) => {
      if (result.kind === 'dialog') setRefusedDialog(result.dialog)
      if (result.kind === 'draft' && await confirm('终端的命令行里已有没发出的内容。仍要发送的话，这段文字会接在那段内容后面一起提交。', { title: '终端里有未发送的输入，仍要发送吗？', confirmLabel: '仍要发送', danger: false })) submit(true)
    })
  }
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.key === 'Process' || event.nativeEvent.keyCode === 229) return
    if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.repeat) return
    event.preventDefault()
    submit()
  }
  return <div className="console-command" role="region" aria-label="命令输入">
    {refusedDialog !== undefined && !primaryCard && <DialogCard hostID={hostID} paneID={paneID} initial={refusedDialog} onClose={() => setRefusedDialog(undefined)}/>}
    <div className="console-command-row">
      <span className="console-command-prompt" aria-hidden="true">$</span>
      <textarea
        className="console-command-input"
        aria-label="发送到终端的命令"
        rows={1}
        value={value}
        placeholder={connected ? '输入一行命令，Enter 发送到这个终端' : '主机未连接，暂不能发送'}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        enterKeyHint="send"
        onChange={(event) => { setValue(event.target.value); writeComposerDraft(hostID, paneID, event.target.value) }}
        onKeyDown={onKeyDown}
      />
      <Button className="console-button console-button-primary" disabled={!connected || !value.trim() || sending} pending={sending} onClick={() => submit()}>发送</Button>
    </div>
    <div className="console-command-meta">
      <span role="status" aria-live="polite">{send.status === 'idle' ? '只读画面；输入会整段发送到这个终端，不会自动重发。' : composerStatusText(send, true)}</span>
      <button type="button" className="console-link" onClick={onOpenTerminal}><SquareTerminal size={13} aria-hidden="true"/>打开终端</button>
    </div>
    {confirmDialog}
  </div>
}

/** 首条消息还在等 Claude 就绪：说明一下，并允许取消（原文放回输入框）。 */
function FirstMessageBanner({ hostID, paneID }: { hostID: string; paneID: string }) {
  const state = useFirstMessageState(hostID, paneID)
  if (!state) return null
  return <div className="console-banner" role="status">
    <Clock3 size={14} aria-hidden="true"/>
    <span>{state === 'sending' ? '正在发送首条消息…' : '首条消息会在 Claude 就绪、没有待答对话框时自动发送一次。'}</span>
    <button type="button" className="console-link" disabled={state === 'sending'} onClick={() => cancelFirstMessage(hostID, paneID)}>取消自动发送</button>
  </div>
}

/** 休眠会话的提示和恢复按钮。 */
function HibernationBanner({ hostID, paneID, state, onMoved }: { hostID: string; paneID: string; state: HibernationState; onMoved: (location: SessionLocation) => void }) {
  const wake = useWakeState(hostID, paneID)
  useEffect(() => clearWakeFailure(hostID, paneID), [hostID, paneID, state])
  const banner = hibernationBanner(state, wake)
  const resume = (newTab: boolean) => void wakePane(hostID, paneID, { newTab, retry: banner.retry }).then((result) => {
    if (!result.ok || result.location.pane_id === paneID) return
    const location = result.location
    // 原来的 pane 成了普通终端：草稿跟着会话走，免得留在它的命令输入里。
    const draft = readComposerDraft(hostID, paneID)
    if (draft && !readComposerDraft(hostID, location.pane_id)) {
      writeComposerDraft(hostID, location.pane_id, draft)
      writeComposerDraft(hostID, paneID, '')
    }
    onMoved({ workspace_id: location.workspace_id || '', tab_id: location.tab_id || '', pane_id: location.pane_id })
  })
  return <div className="console-banner" role="status">
    <Moon size={14} aria-hidden="true"/>
    <span>{banner.text}</span>
    {banner.canResume && <>
      <button type="button" className="console-link" onClick={() => resume(false)}>恢复</button>
      <button type="button" className="console-link" onClick={() => resume(true)}>在新标签页恢复</button>
    </>}
  </div>
}

/** 休眠时终端跟着关掉的会话：原处没有终端了，只能在新标签页恢复或忽略。 */
function ClosedSessionBanner({ hostID, session, onMoved, onGone }: { hostID: string; session: ClosedHibernation; onMoved: (location: SessionLocation) => void; onGone?: (paneID: string) => void }) {
  const closed = useClosedSession(hostID, session, {
    onResumed: (location) => {
      onGone?.(session.pane_id)
      onMoved({ workspace_id: location.workspace_id || '', tab_id: location.tab_id || '', pane_id: location.pane_id })
    },
    onDismissed: () => onGone?.(session.pane_id),
  })
  return <div className="console-banner" role="status">
    <Moon size={14} aria-hidden="true"/>
    <span>「{closed.title}」{closed.text}</span>
    {!closed.resuming && !closed.dismissing && <>
      <button type="button" className="console-link" onClick={closed.resume}>在新标签页恢复</button>
      <button type="button" className="console-link" onClick={closed.dismiss}>忽略</button>
    </>}
  </div>
}

export type ConsoleSurfaceProps = {
  hostID: string
  client: WorkbenchClient
  /** 选中的 pane；没有时显示空状态。 */
  pane?: Pane
  /** 选中 pane 的休眠状态；Claude 在运行时为空。 */
  hibernation?: HibernationState
  /** 选中 pane 休眠前记下的模式。 */
  hibernationMode?: ConsoleMode | null
  /** 这台主机上休眠时终端跟着关掉的会话，看哪个会话都提示。 */
  closed?: ClosedHibernation[]
  /** 终端已关闭的会话恢复或忽略了，先从列表里拿掉，不等下一份快照。 */
  onClosedGone?: (paneID: string) => void
  compact: boolean
  connected: boolean
  connectionEpoch: number
  /** 还没收到第一份快照。 */
  loading: boolean
  onOpenTerminal: (paneID: string) => void
  onNewSession: () => void
  onNewTerminal: () => void
  /** 会话在新标签页恢复后跳过去。 */
  onMoved: (location: SessionLocation) => void
  /** 标题栏：对话视图交来会话记录的菜单项，画面视图交来它的工具；没有 pane 时也画，手机靠它返回。 */
  renderHeader?: (pane: Pane | undefined, extra: { items: ContextMenuItem[]; actions?: ReactNode }) => ReactNode
  /** Claude 会话改看只读画面。 */
  screen?: boolean
  /** 就地打开的终端，替换对话或画面。 */
  terminal?: ReactNode
  /** 连接横幅与离线遮罩，与 Shell 模式同一份。 */
  overlay?: ReactNode
  /** 断线期间对话视图只留阅读和滚动。 */
  readOnly?: boolean
}

/**
 * Web UI 模式的主区：一次显示一个会话，替换 Shell 模式的 BSP 分屏。只读取同一份快照，不调用任何
 * Herdr 接口；Claude pane 显示对话视图，其他 pane 显示只读画面加一行命令输入。
 */
export function ConsoleSurface({ hostID, client, pane, hibernation, hibernationMode, closed = [], onClosedGone, compact, connected, connectionEpoch, loading, onOpenTerminal, onNewSession, onNewTerminal, onMoved, renderHeader, screen, terminal, overlay, readOnly }: ConsoleSurfaceProps) {
  const theme = useConsoleScreenTheme()
  const [screenTools, setScreenTools] = useState<HTMLElement | null>(null)
  // 聚焦对话输入框就开始唤醒，打完字时多半已经醒了；失败过的等用户发送或点按钮。
  const preWake = (event: FocusEvent) => {
    if (!pane || !wakesOnOpen(hibernation) || !(event.target as Element).closest?.('.composer-input')) return
    if (readWakeState(hostID, pane.pane_id).status === 'idle') void wakePane(hostID, pane.pane_id)
  }
  const banner = <>
    {closed.map((session) => <ClosedSessionBanner key={session.pane_id} hostID={hostID} session={session} onMoved={onMoved} onGone={onClosedGone}/>)}
    {pane && <>
      {hibernation && <HibernationBanner hostID={hostID} paneID={pane.pane_id} state={hibernation} onMoved={onMoved}/>}
      <FirstMessageBanner hostID={hostID} paneID={pane.pane_id}/>
    </>}
  </>
  // 首条消息的提示紧跟在标题栏下面，对话视图的标题栏画在它自己里面。
  const head = renderHeader && ((extra: { items: ContextMenuItem[]; actions?: ReactNode }) => <>{renderHeader(pane, extra)}{banner}</>)
  let header: ReactNode = null
  let content: ReactNode
  if (loading) {
    header = renderHeader?.(undefined, { items: [] })
    content = <div className="console-empty" role="status"><p>加载 Herdr 会话…</p></div>
  } else if (!pane) {
    header = head?.({ items: [] })
    content = <div className="console-empty">
      <MessageSquarePlus size={28} aria-hidden="true"/>
      <h2>这里还没有会话</h2>
      <p>在这台主机上新建一个 Claude 或 Codex 会话，或者新建一个终端。</p>
      <div className="console-empty-actions">
        <Button className="console-button console-button-primary" onClick={onNewSession}><MessageSquarePlus size={15} aria-hidden="true"/>新建会话</Button>
        <Button className="console-button" disabled={!connected} onClick={onNewTerminal}><SquareTerminal size={15} aria-hidden="true"/>新建终端</Button>
      </div>
    </div>
  } else if (terminal) {
    header = head?.({ items: [] })
    content = <div className="console-terminal" key={pane.pane_id}>{terminal}</div>
  } else if (consoleShowsChat(pane) && !screen) {
    content = <ChatView key={pane.pane_id} variant="console" hostID={hostID} pane={pane} client={client} compact={compact} connected={connected} onSwitchToTerminal={() => onOpenTerminal(pane.pane_id)} renderHeader={head && ((items) => head({ items }))} hibernation={hibernation} hibernationMode={hibernationMode} readOnly={readOnly}/>
  } else {
    header = head?.({ items: [], actions: <span className="console-screen-tools" ref={setScreenTools}/> })
    content = <div className="console-screen" key={pane.pane_id}>
      <div className="console-screen-view"><ScreenView client={client} pane={pane} compact={compact} connected={connected} connectionEpoch={connectionEpoch} theme={theme} toolsTarget={head ? screenTools : undefined}/></div>
      <ConsoleCommandInput hostID={hostID} paneID={pane.pane_id} connected={connected} onOpenTerminal={() => onOpenTerminal(pane.pane_id)}/>
    </div>
  }
  return <section className={`console-surface${compact ? ' console-surface-compact' : ''}`} aria-label="Web UI 工作区">
    {overlay}
    {header}
    {!renderHeader && banner}
    <div className="console-main" onFocus={preWake}>{content}</div>
  </section>
}
