import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ClipboardEvent as ReactClipboardEvent } from 'react'
import { ChevronUp, Keyboard, SquareTerminal } from 'lucide-react'
import { Button } from './ui'
import { clipboardImages } from '../lib/imagePaste'
import { composerInFlight, composerStatusText, idleComposerSend, readComposerDraft, readComposerSend, refuseComposerSend, runComposerPrompt, subscribeComposer, writeComposerDraft, type ComposerSendState } from '../lib/composerDrafts'
import type { PaneDialog } from '../types'
import { DialogCard, usePrimaryDialogCard } from './DialogCard'
import { useConfirm } from './useConfirm'
import type { ComposerMediaHost } from '../lib/chatMediaTypes'
import type { SkillTarget } from '../lib/skillCompletion'
import { useSkillCompletion } from './SkillCompletion'
import './Composer.css'

function composing(event: ReactKeyboardEvent<HTMLTextAreaElement>) {
  return event.nativeEvent.isComposing || event.key === 'Process' || event.nativeEvent.keyCode === 229
}

const idleSend: ComposerSendState = { status: 'idle', error: '', revision: 0 }

function resizeCompactInput(textarea: HTMLTextAreaElement) {
  const short = Boolean(textarea.closest('.workbench-short'))
  const min = short ? 36 : 44
  const max = short ? 36 : 104
  textarea.style.height = `${min}px`
  const contentHeight = textarea.scrollHeight + 2
  textarea.style.height = `${Math.max(min, Math.min(max, contentHeight))}px`
  textarea.style.overflowY = contentHeight > max ? 'auto' : 'hidden'
}

function InputModeMenu({ directInput, onDirectInput, onLocalInput }: {
  directInput: boolean
  onDirectInput: () => void
  onLocalInput: () => void
}) {
  const [open, setOpen] = useState(false)
  const menuID = useId()
  const containerRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    if (open) menuRef.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus()
  }, [open])

  useEffect(() => {
    if (!open) return
    const closeOutside = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', closeOutside)
    return () => document.removeEventListener('pointerdown', closeOutside)
  }, [open])

  const menuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      setOpen(false)
      triggerRef.current?.focus()
      return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    event.stopPropagation()
    const buttons = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('button') || [])]
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement)
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (current + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length
    buttons[next]?.focus()
  }

  return <div className="composer-mode-picker" ref={containerRef} onBlur={(event) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false)
  }}>
    <button
      ref={triggerRef}
      type="button"
      className="composer-mode-trigger"
      aria-label={`输入方式：${directInput ? '直接输入终端' : '本地输入'}`}
      aria-haspopup="menu"
      aria-expanded={open}
      aria-controls={open ? menuID : undefined}
      onClick={() => setOpen(!open)}
      onKeyDown={(event) => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); setOpen(true) }
      }}
    >
      {directInput ? <SquareTerminal size={18} aria-hidden="true"/> : <Keyboard size={18} aria-hidden="true"/>}
      <ChevronUp size={10} aria-hidden="true"/>
    </button>
    {/* 按下菜单项时不挪焦点：WebKit 点按钮不给按钮焦点，焦点从菜单项掉到 body 会触发上面的 onBlur，
        菜单在 click 之前就关掉了。外部点击照旧由 pointerdown 监听关闭。 */}
    {open && <div id={menuID} ref={menuRef} className="composer-mode-menu" role="menu" aria-label="输入方式" data-ui-overlay="composer-mode" onKeyDown={menuKeyDown} onMouseDown={(event) => event.preventDefault()}>
      <button type="button" role="menuitemradio" aria-checked={!directInput} onClick={() => { setOpen(false); onLocalInput() }}>
        <Keyboard size={18} aria-hidden="true"/><span>本地输入<small>编辑后整段发送</small></span>
      </button>
      <button type="button" role="menuitemradio" aria-checked={directInput} onClick={() => { setOpen(false); onDirectInput() }}>
        <SquareTerminal size={18} aria-hidden="true"/><span>直接输入终端<small>键入即时进入终端</small></span>
      </button>
    </div>}
  </div>
}

export function Composer({ hostID, paneID, visible, directInput, localOnly = false, compact = false, variant = 'dock', sendDisabled, placeholder, onDirectInput, onLocalInput, onPasteImages, mediaHost, skills, onSendQueued, working = false }: {
  hostID: string
  paneID: string
  visible: boolean
  directInput: boolean
  /** 画面视图没有可聚焦的终端：只保留本地输入，隐藏「直接输入终端」。 */
  localOnly?: boolean
  compact?: boolean
  /** `chat` 复用同一套草稿与发送事务，但按对话习惯让 Enter 直接发送。 */
  variant?: 'dock' | 'chat'
  sendDisabled?: boolean
  placeholder?: string
  onDirectInput: () => void
  onLocalInput: () => void
  onPasteImages?: (files: File[]) => void
  /**
   * 可选的媒体层接线点（图片附件）。缺席时本组件行为与接线前**逐字节一致**：
   * 空草稿一律不能发送、粘贴的图片交给 `onPasteImages`、不渲染附件占位区。
   * 见 docs/design/chat-media-contract.md §8.3。
   */
  mediaHost?: ComposerMediaHost
  /** 给了就在开头或句中的 / 后面补全这个会话能用的 skill；session 是对话视图拿着的会话令牌。 */
  skills?: SkillTarget
  /** Claude 会话：Claude 工作时 Ctrl/Cmd+Enter 立即发送、不排队；输入框空着时改为调用它，把已排队的消息立即发出去。 */
  onSendQueued?: () => void
  /** Claude 正在工作，Enter 发的消息会排队。只有这时 Ctrl/Cmd+Enter 才立即发送，空闲时和普通发送一样。 */
  working?: boolean
}) {
  const chat = variant === 'chat'
  const [value, setValue] = useState(() => readComposerDraft(hostID, paneID))
  const [send, setSend] = useState(() => readComposerSend(hostID, paneID))
  // 发送因对话框被拒绝后显示卡片：值是服务端带回的对话框（null 表示没带回，由卡片自己读取），
  // undefined 表示不显示。工作台已有主卡片时不再重复显示。
  const [refusedDialog, setRefusedDialog] = useState<PaneDialog | null>()
  const primaryCard = usePrimaryDialogCard(hostID, paneID)
  const { confirm, dialog: confirmDialog } = useConfirm(`${hostID}\n${paneID}`)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const hostRef = useRef(hostID)
  const paneRef = useRef(paneID)
  hostRef.current = hostID
  paneRef.current = paneID

  useEffect(() => {
    const sync = () => {
      setValue(readComposerDraft(hostRef.current, paneRef.current))
      setSend(readComposerSend(hostRef.current, paneRef.current))
    }
    sync()
    setRefusedDialog(undefined)
    return subscribeComposer(sync)
  }, [hostID, paneID])

  useEffect(() => {
    if (send.status !== 'delivered') return
    const timer = window.setTimeout(() => idleComposerSend(hostID, paneID), 3500)
    return () => window.clearTimeout(timer)
  }, [send.status, send.revision, hostID, paneID])

  useLayoutEffect(() => {
    const textarea = textareaRef.current
    if (!textarea) return
    if (compact) resizeCompactInput(textarea)
    else { textarea.style.removeProperty('height'); textarea.style.removeProperty('overflow-y') }
  }, [compact, value, visible])

  useEffect(() => {
    const textarea = textareaRef.current
    if (!compact || !textarea || typeof ResizeObserver === 'undefined') return
    let lastWidth = textarea.clientWidth
    const observer = new ResizeObserver(() => {
      if (textarea.clientWidth === lastWidth) return
      lastWidth = textarea.clientWidth
      resizeCompactInput(textarea)
    })
    observer.observe(textarea)
    return () => observer.disconnect()
  }, [compact, visible])

  const change = (text: string) => {
    setValue(text)
    writeComposerDraft(hostID, paneID, text)
  }
  // 受控 textarea 改值后光标会跳到末尾，句中填入要放回原处。不带依赖：填入的字和原来一样时 value 不变，靠收起弹层那次渲染。
  const fillCaret = useRef<number | null>(null)
  useLayoutEffect(() => {
    const caret = fillCaret.current
    fillCaret.current = null
    if (caret !== null) textareaRef.current?.setSelectionRange(caret, caret)
  })
  const skill = useSkillCompletion(skills, value, (text, caret) => {
    fillCaret.current = caret
    change(text)
  })

  // 最新的 props：确认框在发送结果回来之后才弹，必须按此刻的上传状态判断，不能用发起时的快照。
  const latest = useRef({ sendDisabled, mediaHost })
  latest.current = { sendDisabled, mediaHost }

  const sendNow = (options: { force?: boolean; now?: boolean } = {}) => {
    const { sendDisabled, mediaHost } = latest.current
    if (sendDisabled || !paneID || composerInFlight(hostID, paneID)) return
    // 「仅图片也能发」：没有正文但媒体层有已 staged 的附件时同样可发送。
    if (!readComposerDraft(hostID, paneID).trim() && !mediaHost?.canSend()) return
    if (mediaHost) {
      // 文本与图片引用合成为**一次**提交；null 表示本次放弃（正文与引用都为空）。
      const composed = mediaHost.compose(readComposerDraft(hostID, paneID))
      if (composed === null) return
      writeComposerDraft(hostID, paneID, composed)
    }
    setRefusedDialog(undefined)
    void runComposerPrompt(hostID, paneID, options).then(async (result) => {
      mediaHost?.onSettled?.(readComposerSend(hostID, paneID).status)
      // 结果回来前已切到别的终端：不在新终端上弹卡片或确认框，原终端的状态行仍记着这次结果。
      const stillHere = () => hostRef.current === hostID && paneRef.current === paneID
      if (!stillHere()) return
      if (result.kind === 'dialog') setRefusedDialog(result.dialog)
      if (result.kind !== 'draft') return
      // 确认框绑定在这个终端上：切换终端会让它以“取消”结束（useConfirm 的 scope）。
      if (!await confirm('电脑上的输入框里有未发送的内容。仍要发送的话，这段文字会接在那段内容后面一起提交。', { title: '电脑上有未发送的输入，仍要发送吗？', confirmLabel: '仍要发送', danger: false }) || !stillHere()) return
      // 确认期间又加了图片且仍在上传（或主机断开）：不发，免得这张图被悄悄漏掉。
      if (latest.current.sendDisabled) {
        refuseComposerSend(hostID, paneID, '暂时不能发送（图片仍在上传或主机未连接），请稍后再点发送')
        return
      }
      sendNow({ ...options, force: true })
    })
  }

  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (composing(event)) return
    if (skill.keyDown(event)) return
    if (event.key !== 'Enter') return
    // 长按 Enter 会持续产生 repeat keydown，这里一律不发送；发送中的重入由 composerInFlight 拦截。
    if (event.repeat) return
    if (event.ctrlKey || event.metaKey) {
      // 对话视图 Shift+Enter 优先换行，Ctrl/Cmd+Shift+Enter 也不发送。
      if (chat && event.shiftKey) return
      event.preventDefault()
      // 没有要发的内容：交给排队条把已排队的消息立即发出去。
      if (onSendQueued && !readComposerDraft(hostID, paneID).trim() && !mediaHost?.canSend()) {
        if (!sendDisabled) onSendQueued()
        return
      }
      // 「立即发送」只在排队成立时有意义；Claude 空闲时按普通发送，不把 Ctrl+Enter 送进它的输入框。
      sendNow({ now: Boolean(onSendQueued) && working })
      return
    }
    // 对话视图：Enter 发送；Shift+Enter 以及带其他修饰键的组合保持换行。手机的回车只换行，用发送按钮发出。
    if (chat && !compact && !event.shiftKey && !event.altKey) {
      event.preventDefault()
      sendNow()
    }
  }

  const onPaste = (event: ReactClipboardEvent<HTMLTextAreaElement>) => {
    const files = clipboardImages(event.clipboardData)
    if (!files.length) return
    event.preventDefault()
    // 有媒体层时，粘贴的图片只落占位并 stage-only 上传；绝不在这里发往终端。
    if (mediaHost) mediaHost.onFiles?.(files)
    else onPasteImages?.(files)
  }

  if (!visible) return null
  const current = send.status ? send : idleSend
  const sendingHere = current.status === 'sending' || composerInFlight(hostID, paneID)
  const empty = !value.trim()
  const canEdit = Boolean(paneID)
  const selectLocalInput = () => { onLocalInput(); textareaRef.current?.focus() }
  const dialogCard = refusedDialog !== undefined && !primaryCard && <div className="composer-dialog-card">
    <DialogCard key={`${hostID}\n${paneID}`} hostID={hostID} paneID={paneID} initial={refusedDialog} onClose={() => setRefusedDialog(undefined)}/>
  </div>
  return <>{dialogCard}<div className={`composer${compact ? ' composer-compact' : ''}${chat ? ' composer-chat' : ''}${localOnly ? ' composer-local-only' : ''}`} role="region" aria-label={chat ? '对话输入' : '本地输入'}>
    {compact && !chat && !localOnly && <InputModeMenu key={`${hostID}:${paneID}`} directInput={directInput} onDirectInput={onDirectInput} onLocalInput={selectLocalInput}/>}
    {skill.popup}
    {mediaHost?.tray && <div className="composer-media">{mediaHost.tray}</div>}
    <textarea
      {...skill.inputProps}
      ref={textareaRef}
      className="input composer-input"
      aria-label={chat ? '对话输入内容' : '本地输入内容'}
      rows={compact ? 1 : 2}
      value={value}
      placeholder={placeholder || (canEdit ? compact ? (chat ? '输入消息' : directInput ? '点此切回本地输入' : '本地输入，可换行') : chat ? '输入消息，Enter 发送，Shift+Enter 换行' : '在本地编辑，发送后整段进入当前终端' : '请先选择一个终端再编辑')}
      autoComplete="off"
      autoCorrect="off"
      autoCapitalize="off"
      spellCheck={false}
      enterKeyHint={chat && !compact ? 'send' : 'enter'}
      disabled={!canEdit}
      onChange={(event) => { change(event.target.value); skill.track(event.target) }}
      onFocus={(event) => { skill.track(event.target); onLocalInput() }}
      onKeyDown={onKeyDown}
      onPaste={onPaste}
    />
    <div className="composer-side">
      <Button className="button-primary composer-send" disabled={sendDisabled || (empty && !mediaHost?.canSend()) || sendingHere || !paneID} pending={sendingHere} onClick={() => sendNow()}>发送</Button>
    </div>
    {(!compact || current.status !== 'idle') && <div className="composer-meta">
      {!compact && !chat && !localOnly && <div className="composer-modes">
        <button type="button" className={directInput ? '' : 'composer-mode-active'} aria-pressed={!directInput} onClick={selectLocalInput}>本地输入</button>
        <button type="button" className={directInput ? 'composer-mode-active' : ''} aria-pressed={directInput} onClick={onDirectInput}>直接输入终端</button>
      </div>}
      <span className={`composer-status composer-status-${current.status}`} role="status" aria-live="polite">
        {compact ? composerStatusText(current, current.status === 'delivered') : <>
          <span className="composer-status-full">{composerStatusText(current)}</span>
          <span className="composer-status-compact">{composerStatusText(current, true)}</span>
        </>}
      </span>
    </div>}
  </div>{confirmDialog}</>
}
