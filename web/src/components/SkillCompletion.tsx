import { useEffect, useId, useState, type KeyboardEvent as ReactKeyboardEvent, type SyntheticEvent } from 'react'
import { cachedPaneSkills, fillSkill, filterSkills, loadPaneSkills, skillQuery, skillsNote, type SkillTarget } from '../lib/skillCompletion'
import type { PaneSkill, PaneSkillsResult } from '../types'
import './SkillCompletion.css'

const UNBOUND_NOTE = '对上会话记录后才能列出 skill，可先发出第一条消息或选择会话记录。'

/**
 * 光标在开头或句中的 /xxx 上时弹出 skill 补全（规则见 skillQuery）。弹层从不拿走焦点：手机矮屏下输入框一失焦就会被隐藏。
 * target 缺席时什么都不做；Composer 负责把返回的处理函数接到 textarea 上，并在填入后把光标放到 caret。
 */
export function useSkillCompletion(target: SkillTarget | undefined, draft: string, fill: (text: string, caret: number) => void) {
  const listID = useId()
  const hostID = target?.hostID ?? ''
  const paneID = target?.paneID ?? ''
  const session = target?.session ?? ''
  const key = `${hostID}\n${paneID}\n${session}`
  const [caret, setCaret] = useState(draft.length)
  // 没聚焦或按过 Esc 时收起，再输入或再聚焦才打开。
  const [dismissed, setDismissed] = useState(true)
  const [composition, setComposition] = useState(false)
  const [active, setActive] = useState(0)
  const [loaded, setLoaded] = useState<{ key: string; result?: PaneSkillsResult; failed?: string }>()

  const query = target && !dismissed && !composition ? skillQuery(draft, caret) : null
  const open = query !== null && Boolean(session)
  useEffect(() => {
    if (!open) return
    let live = true
    loadPaneSkills({ hostID, paneID, session }).then(
      (result) => { if (live) setLoaded({ key, result }) },
      (failure: unknown) => { if (live) setLoaded({ key, failed: failure instanceof Error ? failure.message : '网络错误' }) },
    )
    return () => { live = false }
  }, [open, key, hostID, paneID, session])

  const current = loaded?.key === key ? loaded : undefined
  const result = (target && cachedPaneSkills(target)) || current?.result
  // 句中的 / 多半是路径：只按前缀匹配，免得句末的词被包含匹配误填；没有匹配项就整个不弹，说明行也会挡住输入框旁的按钮。
  const midline = query !== null && query.start > 0
  const options = query !== null && result ? filterSkills(result.skills, query.query, midline) : []
  let note = ''
  if (query !== null && (!midline || options.length > 0)) {
    if (!session) note = UNBOUND_NOTE
    // 有列表但一个都没对上（比如输入的是内置命令）就不弹，免得挡住视线。
    else if (result?.skills.length) note = options.length ? skillsNote(result) : ''
    else if (current?.failed) note = `读取 skill 列表失败：${current.failed}`
    else note = result ? skillsNote(result) : '正在读取 skill 列表…'
  }
  const shown = options.length > 0 || note !== ''
  const selected = Math.min(active, options.length - 1)
  const optionID = (index: number) => `${listID}-${index}`

  const pick = (skill: PaneSkill) => {
    if (query === null) return
    const next = fillSkill(draft, query, skill.name)
    // 后面是换行时光标停在名字后面，不收起的话这一段还会被当成查询再弹出来。
    setCaret(next.caret)
    setDismissed(true)
    fill(next.text, next.caret)
  }

  /** 弹层接管了这个按键时返回 true。 */
  const keyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (!shown) return false
    if (event.key === 'Escape') {
      // 拦下后状态栏不会把这次 Esc 当成中断。
      event.preventDefault()
      setDismissed(true)
      return true
    }
    if (!options.length || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const next = (selected + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length
      setActive(next)
      document.getElementById(optionID(next))?.scrollIntoView({ block: 'nearest' })
      return true
    }
    if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault()
      pick(options[selected])
      return true
    }
    return false
  }

  /** 输入或聚焦之后调用。 */
  const track = (textarea: HTMLTextAreaElement) => {
    if (!target) return
    setCaret(textarea.selectionStart)
    setDismissed(false)
    setActive(0)
  }

  const listed = shown && options.length > 0
  const inputProps = target ? {
    'aria-autocomplete': 'list' as const,
    'aria-controls': listed ? listID : undefined,
    'aria-activedescendant': listed ? optionID(selected) : undefined,
    onSelect: (event: SyntheticEvent<HTMLTextAreaElement>) => setCaret(event.currentTarget.selectionStart),
    onCompositionStart: () => setComposition(true),
    onCompositionEnd: () => setComposition(false),
    onBlur: () => setDismissed(true),
  } : {}

  // 拦 mousedown 而不是 pointerdown：触屏 WebKit 里 pointerdown 被拦后不再派发 click，点不中。
  const popup = shown ? <div className="skill-completion" onMouseDown={(event) => event.preventDefault()}>
    {listed && <ul id={listID} role="listbox" aria-label="skill 补全" className="skill-completion-list">
      {options.map((skill, index) => <li key={skill.name} id={optionID(index)} role="option" aria-selected={index === selected} className="skill-completion-option" onClick={() => pick(skill)}>
        <code className="skill-completion-name">/{skill.name}</code>
        {skill.manual && <span className="skill-completion-manual">手动调用</span>}
        {skill.description && <span className="skill-completion-description">{skill.description}</span>}
      </li>)}
    </ul>}
    {note && <p className="skill-completion-note" role="status">{note}</p>}
  </div> : null

  return { popup, keyDown, track, inputProps }
}
