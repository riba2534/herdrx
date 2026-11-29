import { useState, type ReactNode } from 'react'
import { ChevronLeft, EllipsisVertical, MessageSquare, ScrollText, SquareTerminal } from 'lucide-react'
import { ContextMenu, type ContextMenuItem } from '../ContextMenu'
import { Button, StatusDot } from '../ui'
import type { PaneViewMode } from '../../lib/paneViewMode'
import './workbench-ui.css'

/**
 * Web UI 模式的会话标题栏：返回（手机）、点击改名的标题、视图自带的工具、终端开关和 ⋮ 菜单。
 * 菜单在手机上是底部面板。
 */
export function SessionHeader({ title, subtitle, status, compact, back, onRename, terminal, actions, items }: {
  title: string
  subtitle?: string
  status?: string
  compact: boolean
  /** label 写明后退会回到哪一页。 */
  back?: { label: string; onClick: () => void }
  onRename?: () => void
  /** 就地打开这个会话的终端，再点回到 returnsTo 写明的视图。 */
  terminal?: { open: boolean; returnsTo: PaneViewMode; onToggle: () => void }
  actions?: ReactNode
  items: ContextMenuItem[]
}) {
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const viewLabel = terminal?.returnsTo === 'chat' ? '对话' : '画面'
  const heading = <>{status && <StatusDot status={status}/>}<span className="session-header-text"><strong>{title}</strong>{subtitle && <small>{subtitle}</small>}</span></>
  return <header className={`session-header${compact ? ' session-header-compact' : ''}`}>
    {back && <button type="button" className="session-header-back" aria-label={back.label} onClick={back.onClick}><ChevronLeft size={22} aria-hidden="true"/></button>}
    {onRename
      ? <button type="button" className="session-header-title" aria-label={`${title}，点击重命名`} data-tooltip="点击重命名" onClick={onRename}>{heading}</button>
      : <span className="session-header-title">{heading}</span>}
    <span className="session-header-actions">
      {actions}
      {terminal && <Button className="tool-button session-header-terminal" aria-pressed={terminal.open} data-tooltip={terminal.open ? `回到${viewLabel}` : '在这里打开这个会话的终端'} onClick={terminal.onToggle}>
        {terminal.open ? terminal.returnsTo === 'chat' ? <MessageSquare size={14} aria-hidden="true"/> : <ScrollText size={14} aria-hidden="true"/> : <SquareTerminal size={14} aria-hidden="true"/>}{terminal.open ? viewLabel : '终端'}
      </Button>}
      {items.length > 0 && <Button className="tool-button" aria-label="会话操作" aria-haspopup="menu" aria-expanded={Boolean(menu)} data-tooltip="会话操作" onClick={(event) => {
        const rect = event.currentTarget.getBoundingClientRect()
        setMenu({ x: rect.right - 240, y: rect.bottom + 4 })
      }}><EllipsisVertical size={compact ? 20 : 15} aria-hidden="true"/></Button>}
    </span>
    {menu && <ContextMenu x={menu.x} y={menu.y} sheet={compact} title={title} label="会话操作" items={items} onClose={() => setMenu(null)}/>}
  </header>
}
