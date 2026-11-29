// Adapted from Cindy (https://github.com/makecindy/cindy, Apache-2.0) apps/desktop/src/renderer/components/new-chat/AskUserQuestionPrompt.tsx@19dad9c225
import { MessageCircle, Pencil, SquareTerminal } from 'lucide-react'
import { questionView, type AskQuestion } from '../../lib/console/interaction'
import { questionOptionLabels } from '../../lib/labels'
import { answeringAt, CardStatus, FreeTextEntry, KeyBadge, typingAt, type CardProps, type OpenTerminal } from './cardParts'
import { InteractionCardShell } from './InteractionCardShell'
import { useDigitShortcuts } from './shortcuts'

/** 读屏认不出的多选题只能说明并引导去终端；认出的由 MultiQuestionCard 作答。 */
export function MultiSelectNotice({ openTerminal }: { openTerminal?: OpenTerminal }) {
  return <div className="console-card-note">
    <p>这道题可以多选，需要到终端里勾选后提交，处理完这里会自动更新。</p>
    {openTerminal && <button type="button" className="console-button" onClick={openTerminal.onOpen}><SquareTerminal size={14} aria-hidden="true"/>{openTerminal.label}</button>}
  </div>
}

/** AskUserQuestion 的一题：题目和选项说明取对话记录，作答按读屏的编号。 */
export function QuestionCard({ dialog, questions, session, collapsed, onCollapsedChange, draftScope, openTerminal }: CardProps & {
  questions: readonly AskQuestion[]
  /** 自由填写草稿的键前缀（这次交互）。 */
  draftScope: string
  openTerminal?: OpenTerminal
}) {
  const view = questionView(dialog, questions)
  const { position, question, options } = view
  const free = options.find((option) => option.role === 'free')
  const chat = options.find((option) => option.role === 'chat')
  const typing = typingAt(session, free?.index)
  const multiple = Boolean(question?.multiSelect)
  const title = view.title || '终端在等你回答'
  const page = questions.length > 1 && position >= 0 ? `第 ${position + 1}/${questions.length} 题` : ''
  const choose = (index: number) => void session.answer(index, { typing: index === free?.index })
  useDigitShortcuts(!collapsed && !session.busy && !typing && !multiple, options.map((option) => option.index), choose)

  return <InteractionCardShell
    label={`Claude 在问：${title}`}
    collapsed={collapsed}
    onCollapsedChange={onCollapsedChange}
    barTitle={`Claude 在等你回答：${view.header || title}`}
    barMeta={page}
    header={<>
      <span className="console-chip">{view.header || '提问'}</span>
      {page && <span className="console-card-page">{page}</span>}
    </>}
    pinned={!multiple && free && (typing
      ? <FreeTextEntry draftKey={`${draftScope}:${position}`} label="自己填写的答案" placeholder="输入你的答案，回车提交" submitLabel="提交答案" session={session}/>
      : <button type="button" className="console-option console-option-free" disabled={session.busy} onClick={() => choose(free.index)}>
        <Pencil size={15} aria-hidden="true"/>
        <span className="console-option-text"><span className="console-option-label">{questionOptionLabels.free}</span></span>
        <KeyBadge index={free.index}/>
      </button>)}
    footer={<>
      {!multiple && chat && <button type="button" className="console-link-button" disabled={session.busy} data-tooltip="不选任何答案，回到对话里和 Claude 说明" onClick={() => choose(chat.index)}>
        <MessageCircle size={14} aria-hidden="true"/>{questionOptionLabels.chat}<KeyBadge index={chat.index}/>
      </button>}
      <CardStatus session={session}/>
      {session.stuck && !session.busy && openTerminal && <div className="console-card-note">
        <button type="button" className="console-button" onClick={openTerminal.onOpen}><SquareTerminal size={14} aria-hidden="true"/>{openTerminal.label}</button>
      </div>}
    </>}
  >
    {view.lines.length > 0 && <div className="console-card-lines">{view.lines.map((line, index) => <p key={index}>{line}</p>)}</div>}
    <p className="console-card-question">{title}</p>
    {multiple
      ? <MultiSelectNotice openTerminal={openTerminal}/>
      : <div className="console-options" role="list" aria-label="选项">
        {options.filter((option) => option.role === 'answer').map((option) => <div role="listitem" key={option.index}>
          <button type="button" className="console-option" disabled={session.busy} aria-busy={answeringAt(session, option.index) || undefined} data-tooltip={option.label} onClick={() => choose(option.index)}>
            <span className="console-option-text">
              <span className="console-option-label">{option.label}</span>
              {option.description && <span className="console-option-description">{option.description}</span>}
            </span>
            <KeyBadge index={option.index}/>
          </button>
        </div>)}
      </div>}
  </InteractionCardShell>
}
