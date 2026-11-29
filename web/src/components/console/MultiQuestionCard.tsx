import { useEffect, useRef, useState } from 'react'
import { ListChecks, MessageCircle, SquareTerminal } from 'lucide-react'
import { questionView, type AskQuestion } from '../../lib/console/interaction'
import { multiActionLabels, questionOptionLabels } from '../../lib/labels'
import type { PaneDialogAction } from '../../types'
import { answeringAt, CardStatus, type CardProps, type OpenTerminal } from './cardParts'
import { InteractionCardShell } from './InteractionCardShell'

/** 一页的勾选（升序编号）和自由项的字。 */
type Picks = { checked: number[]; text: string }
/** 卡片里改过的一页；base 是改之前读到的终端状态。 */
type Draft = Picks & { base: Picks }

// 草稿按页存在本页内存里：收起再展开、切走再回来都不丢，终端里的勾选或字一变就作废。
const drafts = new Map<string, Draft>()

const samePicks = (a: Picks, b: Picks) => a.text === b.text && a.checked.length === b.checked.length && a.checked.every((index, position) => index === b.checked[position])

/**
 * Claude 多选题的一页：勾选和填字只改卡片里的草稿，点主按钮时服务端逐键按好并翻页。终端里已经有的字
 * 只能勾或不勾；空的自由项打了字才算勾上。没有取消、Esc 和上一题，也不设数字快捷键。
 */
export function MultiQuestionCard({ dialog, action, questions, session, collapsed, onCollapsedChange, draftScope, openTerminal }: CardProps & {
  action: PaneDialogAction
  questions: readonly AskQuestion[]
  /** 草稿键的前缀（这次交互）。 */
  draftScope: string
  openTerminal?: OpenTerminal
}) {
  const view = questionView(dialog, questions)
  const { position, options } = view
  const free = options.find((option) => option.role === 'free')
  const chat = options.find((option) => option.role === 'chat')
  const title = view.title || '终端在等你回答'
  const page = questions.length > 1 && position >= 0 ? `第 ${position + 1}/${questions.length} 题` : ''
  const screen: Picks = { checked: dialog.checked || [], text: dialog.free_text || '' }
  // 服务端的指纹含标签行里高亮的是第几题：相邻两题一字不差时草稿也不会串到下一题。
  const draftKey = `${draftScope}:${dialog.fingerprint}`
  const [, setVersion] = useState(0)
  const [refreshed, setRefreshed] = useState(false)
  // 按键和确认期间显示要按成的样子：中途的读屏和作答前的旧读屏都不算数。
  const [sent, setSent] = useState<Picks | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  const draft = drafts.get(draftKey)
  // 按键途中画面本来就在变，不算终端里有人改。
  const stale = draft !== undefined && !session.busy && !samePicks(draft.base, screen)
  const notice = session.notice
  useEffect(() => {
    if (!stale) return
    drafts.delete(draftKey)
    // 作答被拒时服务端的说明已经讲了终端变了，不再重复。
    setRefreshed(!notice)
  }, [stale, draftKey, notice])
  const state = session.busy && sent ? sent : draft && !stale ? draft : screen
  // 终端里自由项还没有字时，字在卡片里填。
  const editable = screen.text === ''
  const freeChecked = free !== undefined && (editable ? state.text.trim() !== '' : state.checked.includes(free.index))

  const update = (next: Picks) => {
    drafts.set(draftKey, { ...next, base: screen })
    setRefreshed(false)
    setVersion((version) => version + 1)
  }
  const toggle = (index: number) => update({
    ...state,
    checked: state.checked.includes(index) ? state.checked.filter((value) => value !== index) : [...state.checked, index].sort((a, b) => a - b),
  })
  const submit = async (then: 'advance' | 'chat') => {
    // 选 Chat 时勾选不会提交：按终端原样发，卡片里的改动作废。
    let wanted = screen
    if (then === 'advance') {
      wanted = editable && free && freeChecked
        ? { checked: [...state.checked, free.index].sort((a, b) => a - b), text: state.text.trim() }
        : { checked: state.checked, text: editable ? '' : screen.text }
    }
    setRefreshed(false)
    setSent(wanted)
    // 接口字段就叫 then，值是字符串，await 不会把它当成 Promise。
    // eslint-disable-next-line unicorn/no-thenable
    if (await session.answerMulti({ base: { checked: screen.checked, free_text: screen.text }, checked: wanted.checked, free_text: wanted.text, then })) drafts.delete(draftKey)
    else setSent(null)
  }

  return <InteractionCardShell
    label={`Claude 在问：${title}`}
    collapsed={collapsed}
    onCollapsedChange={onCollapsedChange}
    barTitle={`Claude 在等你回答：${view.header || title}`}
    barMeta={page}
    header={<>
      <span className="console-chip">{view.header || '提问'}</span>
      <span className="console-chip console-chip-info"><ListChecks size={13} aria-hidden="true"/>可多选</span>
      {page && <span className="console-card-page">{page}</span>}
    </>}
    pinned={<>
      {free && (editable
        ? <div className="console-option console-check console-option-free">
          <input type="checkbox" aria-label={`勾选${questionOptionLabels.free}`} checked={freeChecked} disabled={session.busy} onChange={() => freeChecked ? update({ ...state, text: '' }) : inputRef.current?.focus()}/>
          <input ref={inputRef} type="text" className="console-free-input" aria-label={questionOptionLabels.free} placeholder={`${questionOptionLabels.free}（有字才算选上）`} value={state.text} readOnly={session.busy} onChange={(event) => update({ ...state, text: event.target.value })}/>
        </div>
        : <label className="console-option console-check console-option-free" data-tooltip={screen.text}>
          <input type="checkbox" checked={freeChecked} disabled={session.busy} onChange={() => toggle(free.index)}/>
          <span className="console-option-text">
            <span className="console-option-label">{screen.text}</span>
            <span className="console-option-description">要改这段文字请到终端里改</span>
          </span>
        </label>)}
      <div className="console-choice-row">
        {state.checked.length === 0 && !freeChecked && <span className="console-multi-empty">这题还没选</span>}
        <button type="button" className="console-button console-button-primary" disabled={session.busy} aria-busy={answeringAt(session, 0) || undefined} data-tooltip={action.label} onClick={() => void submit('advance')}>{multiActionLabels[action.label]}</button>
      </div>
    </>}
    footer={<>
      {chat && <button type="button" className="console-link-button" disabled={session.busy} data-tooltip="不选任何答案，回到对话里和 Claude 说明" onClick={() => void submit('chat')}>
        <MessageCircle size={14} aria-hidden="true"/>{questionOptionLabels.chat}
      </button>}
      {refreshed && <p className="console-card-status console-card-status-notice" role="status">终端里的勾选有变化，卡片已按终端刷新</p>}
      <CardStatus session={session}/>
      {session.stuck && !session.busy && openTerminal && <div className="console-card-note">
        <button type="button" className="console-button" onClick={openTerminal.onOpen}><SquareTerminal size={14} aria-hidden="true"/>{openTerminal.label}</button>
      </div>}
    </>}
  >
    {view.lines.length > 0 && <div className="console-card-lines">{view.lines.map((line, index) => <p key={index}>{line}</p>)}</div>}
    <p className="console-card-question">{title}</p>
    <div className="console-options" role="list" aria-label="选项（可多选）">
      {options.filter((option) => option.role === 'answer').map((option) => <div role="listitem" key={option.index}>
        <label className="console-option console-check" data-tooltip={option.label}>
          <input type="checkbox" checked={state.checked.includes(option.index)} disabled={session.busy} onChange={() => toggle(option.index)}/>
          <span className="console-option-text">
            <span className="console-option-label">{option.label}</span>
            {option.description && <span className="console-option-description">{option.description}</span>}
          </span>
        </label>
      </div>)}
    </div>
  </InteractionCardShell>
}
