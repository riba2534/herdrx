import { useRef, type DragEvent as ReactDragEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import { ChevronRight, Ellipsis } from 'lucide-react'

// 只接受组头拖动，拖进来的文件等不算。
const SESSION_GROUP_DRAG_TYPE = 'application/x-herdrx-session-group'

export type SessionGroupReorder = {
  /** 拖动中悬停在本组时的落点。 */
  dropAt?: 'before' | 'after'
  dragging: boolean
  onDragStart: () => void
  onDragOver: (after: boolean) => void
  onDrop: (after: boolean) => void
  onDragEnd: () => void
}

/** 会话侧栏的一组：点组名折叠或展开，传了 reorder 时可拖动组头调整顺序。 */
export function SessionGroup({ label, detail, icon, className, collapsed, onToggle, onMenu, reorder, children }: {
  label: string
  /** 区分组的种类：工作区或普通终端。 */
  icon: ReactNode
  className?: string
  detail?: string
  collapsed: boolean
  onToggle: () => void
  onMenu?: (event: ReactMouseEvent<HTMLElement>, atPointer: boolean) => void
  reorder?: SessionGroupReorder
  children: ReactNode
}) {
  const headRef = useRef<HTMLDivElement>(null)
  const accepts = (event: ReactDragEvent) => Boolean(reorder) && Array.from(event.dataTransfer?.types || []).includes(SESSION_GROUP_DRAG_TYPE)
  // 组头上半部分插到本组前面，组头下半部分和组内会话插到后面。
  const after = (event: ReactDragEvent) => {
    const head = headRef.current?.getBoundingClientRect()
    return !head || event.clientY > head.top + head.height / 2
  }
  const classes = ['session-group', className, reorder?.dragging && 'session-group-dragging', reorder?.dropAt && `session-group-drop-${reorder.dropAt}`].filter(Boolean).join(' ')
  return <section className={classes} aria-label={label}
    onDragOver={reorder && ((event) => {
      if (!accepts(event)) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'move'
      reorder.onDragOver(after(event))
    })}
    onDrop={reorder && ((event) => {
      if (!accepts(event)) return
      event.preventDefault()
      reorder.onDrop(after(event))
    })}>
    <div ref={headRef} className="session-group-head" draggable={reorder ? true : undefined} onContextMenu={onMenu && ((event) => onMenu(event, true))}
      onDragStart={reorder && ((event) => {
        event.dataTransfer.effectAllowed = 'move'
        event.dataTransfer.setData(SESSION_GROUP_DRAG_TYPE, label)
        reorder.onDragStart()
      })}
      onDragEnd={reorder?.onDragEnd}>
      <button type="button" className="session-group-title" aria-expanded={!collapsed} data-tooltip={detail ? `${label} · ${detail}` : label} onClick={onToggle}>
        <ChevronRight className="session-group-chevron" size={12} aria-hidden="true"/><span className="session-group-icon" aria-hidden="true">{icon}</span><strong>{label}</strong>{detail && <small>{detail}</small>}
      </button>
      {onMenu && <button type="button" className="session-more" aria-label={`${label} 的操作`} aria-haspopup="menu" onClick={(event) => onMenu(event, false)}><Ellipsis size={15} aria-hidden="true"/></button>}
    </div>
    {!collapsed && children}
  </section>
}
