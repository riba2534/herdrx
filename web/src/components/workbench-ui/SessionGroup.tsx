import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react'
import { ChevronRight, Ellipsis } from 'lucide-react'

/** 会话侧栏的一组：点组名折叠或展开。 */
export function SessionGroup({ label, detail, collapsed, onToggle, onMenu, children }: {
  label: string
  detail?: string
  collapsed: boolean
  onToggle: () => void
  onMenu?: (event: ReactMouseEvent<HTMLElement>, atPointer: boolean) => void
  children: ReactNode
}) {
  return <section className="session-group" aria-label={label}>
    <div className="session-group-head" onContextMenu={onMenu && ((event) => onMenu(event, true))}>
      <button type="button" className="session-group-title" aria-expanded={!collapsed} data-tooltip={detail ? `${label} · ${detail}` : label} onClick={onToggle}>
        <ChevronRight className="session-group-chevron" size={12} aria-hidden="true"/><strong>{label}</strong>{detail && <small>{detail}</small>}
      </button>
      {onMenu && <button type="button" className="session-more" aria-label={`${label} 的操作`} aria-haspopup="menu" onClick={(event) => onMenu(event, false)}><Ellipsis size={15} aria-hidden="true"/></button>}
    </div>
    {!collapsed && children}
  </section>
}
