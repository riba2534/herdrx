import { FolderLock, ListChecks, TriangleAlert } from 'lucide-react'
import { findOption, reviewAnswers, reviewNotes } from '../../lib/console/interaction'
import type { DialogSession } from '../../lib/console/useDialogSession'
import type { PaneDialog, PaneDialogOption } from '../../types'
import { answeringAt, CardStatus, KeyBadge, type CardProps } from './cardParts'
import { InteractionCardShell } from './InteractionCardShell'
import { useDigitShortcuts } from './shortcuts'

type Choice = { option: PaneDialogOption; label: string; primary: boolean }

/** 认出的两个动作；屏幕文字对不上时按屏幕原文列出全部选项。 */
function choices(dialog: PaneDialog, known: Array<{ pattern: RegExp; label: string; primary: boolean }>): Choice[] {
  const matched = known.flatMap(({ pattern, label, primary }) => {
    const option = findOption(dialog, pattern)
    return option ? [{ option, label, primary }] : []
  })
  if (matched.length === known.length) return matched
  return dialog.options.map((option) => ({ option, label: option.label, primary: false }))
}

function ChoiceButtons({ items, session, numbered }: { items: Choice[]; session: DialogSession; numbered: boolean }) {
  return <div className="console-choice-row">
    {items.map(({ option, label, primary }) => <button
      type="button"
      key={option.index}
      className={`console-button${primary ? ' console-button-primary' : ''}`}
      disabled={session.busy}
      aria-busy={answeringAt(session, option.index) || undefined}
      data-tooltip={option.label}
      onClick={() => void session.answer(option.index)}
    >{label}{numbered && <KeyBadge index={option.index}/>}</button>)}
  </div>
}

/**
 * 多题提问最后的确认页：列出每题的回答，提交或取消。问答对以外的行（如 `⚠ Some questions are unanswered`）
 * 照屏幕原文列出；有题没答时在最上面醒目提示，并列出页签行里还没答的题。
 */
export function ReviewCard({ dialog, session, collapsed, onCollapsedChange }: CardProps) {
  const items = choices(dialog, [
    { pattern: /^submit answers?\b/i, label: '提交答案', primary: true },
    { pattern: /^cancel\b/i, label: '取消', primary: false },
  ])
  const pairs = reviewAnswers(dialog)
  const { notes, missing, unanswered } = reviewNotes(dialog)
  // 有题没答时不开数字键、不显示编号：只能看过提示后点按钮提交。
  useDigitShortcuts(!collapsed && !session.busy && !unanswered, items.map(({ option }) => option.index), (index) => void session.answer(index))
  return <InteractionCardShell
    label="确认你的回答"
    collapsed={collapsed}
    onCollapsedChange={onCollapsedChange}
    barTitle={unanswered ? 'Claude 在等你确认回答，还有题没答' : 'Claude 在等你确认回答'}
    header={<><span className={`console-chip${unanswered ? ' console-chip-warning' : ''}`}><ListChecks size={13} aria-hidden="true"/>确认回答</span><span className="console-card-title">{unanswered ? '还有题没答，仍要提交吗？' : '提交这些回答吗？'}</span></>}
    pinned={<ChoiceButtons items={items} session={session} numbered={!unanswered}/>}
    footer={<CardStatus session={session}/>}
  >
    {unanswered && <div className="console-review-warning" role="alert">
      <TriangleAlert size={14} aria-hidden="true"/>
      <p><strong>{missing.length > 0 ? `还有 ${missing.length} 题没有回答：${missing.join('、')}` : '还有题没有回答'}</strong>现在提交，没答的题不会带上答案。要补答请到终端里按 ← 切回那一题。</p>
    </div>}
    {notes.length > 0 && <div className="console-card-lines">{notes.map((line, index) => <p key={index}>{line}</p>)}</div>}
    {pairs.length > 0
      ? <dl className="console-review">{pairs.map((pair, index) => <div key={index}><dt>{pair.question}</dt><dd>{pair.answer || '（未回答）'}</dd></div>)}</dl>
      : notes.length === 0 && <div className="console-card-lines">{dialog.lines.map((line, index) => <p key={index}>{line}</p>)}</div>}
  </InteractionCardShell>
}

/** 首次进入目录时的信任确认。不开数字键：默认的第一项是退出。 */
export function TrustCard({ dialog, session, collapsed, onCollapsedChange }: CardProps) {
  const items = choices(dialog, [
    { pattern: /^yes,? i trust/i, label: '信任此目录并继续', primary: true },
    { pattern: /^no,? exit/i, label: '退出', primary: false },
  ])
  const folder = dialog.lines.map((line) => line.trim()).find((line) => /^[/~]/.test(line))
  return <InteractionCardShell
    label="要信任这个目录吗"
    collapsed={collapsed}
    onCollapsedChange={onCollapsedChange}
    barTitle="Claude 在等你确认是否信任这个目录"
    header={<><span className="console-chip console-chip-warning"><FolderLock size={13} aria-hidden="true"/>信任目录</span><span className="console-card-title">要信任这个目录吗？</span></>}
    pinned={<ChoiceButtons items={items} session={session} numbered={false}/>}
    footer={<CardStatus session={session}/>}
  >
    {folder && <p className="console-card-path">{folder}</p>}
    <p className="console-card-note">信任后 Claude Code 可以读取、修改并执行这个目录里的文件。确认是你自己的代码或可信来源后再继续；选「退出」会结束这次 Claude。</p>
  </InteractionCardShell>
}
