import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'

export type ContextMenuItem = {
  id: string
  label: string
  icon?: ReactNode
  disabled?: boolean
  danger?: boolean
  separatorBefore?: boolean
  /** Group title shown above this item. */
  heading?: string
  /** Right-aligned text: a shortcut or a state such as 未安装. */
  hint?: string
  /** A single key that selects the item while the menu is open. */
  accessKey?: string
  tooltip?: string
  onSelect: () => void
}

/** `sheet`: phones get a bottom sheet with a title and 取消 instead of a menu at the pointer. */
export function ContextMenu({ x, y, label, items, onClose, sheet = false, title }: { x: number; y: number; label: string; items: ContextMenuItem[]; onClose: () => void; sheet?: boolean; title?: string }) {
  const menuRef = useRef<HTMLDivElement>(null)
  const previousFocus = useRef<HTMLElement | null>(null)
  const [position, setPosition] = useState({ left: x, top: y })

  useLayoutEffect(() => {
    if (!previousFocus.current) previousFocus.current = document.activeElement as HTMLElement | null
    const menu = menuRef.current
    if (!menu) return
    if (sheet) {
      menu.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
      return
    }
    const rect = menu.getBoundingClientRect()
    const gutter = 8
    setPosition({
      left: Math.max(gutter, Math.min(x, window.innerWidth - rect.width - gutter)),
      top: Math.max(gutter, Math.min(y, window.innerHeight - rect.height - gutter)),
    })
    menu.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
  }, [x, y, items, sheet])

  useEffect(() => {
    return () => {
      const opener = previousFocus.current
      requestAnimationFrame(() => { if (opener?.isConnected) opener.focus() })
    }
  }, [])

  useEffect(() => {
    const pointerDown = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) onClose()
    }
    const close = () => onClose()
    // A long sheet scrolls inside itself; only scrolling the page behind it closes the menu.
    const scroll = (event: Event) => { if (!menuRef.current?.contains(event.target as Node)) onClose() }
    document.addEventListener('pointerdown', pointerDown, true)
    window.addEventListener('blur', close)
    window.addEventListener('resize', close)
    window.addEventListener('scroll', scroll, true)
    return () => {
      document.removeEventListener('pointerdown', pointerDown, true)
      window.removeEventListener('blur', close)
      window.removeEventListener('resize', close)
      window.removeEventListener('scroll', scroll, true)
    }
  }, [onClose])

  const moveFocus = (direction: 1 | -1) => {
    const buttons = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') || [])]
    if (!buttons.length) return
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement)
    buttons[(current + direction + buttons.length) % buttons.length].focus()
  }

  const menu = <div
    ref={menuRef}
    className={sheet ? 'context-menu context-menu-sheet' : 'context-menu'}
    role="menu"
    aria-label={label}
    style={sheet ? undefined : position}
    onContextMenu={(event) => event.preventDefault()}
    onKeyDown={(event) => {
      if (event.key === 'Escape') { event.preventDefault(); onClose() }
      else if (event.key === 'ArrowDown') { event.preventDefault(); moveFocus(1) }
      else if (event.key === 'ArrowUp') { event.preventDefault(); moveFocus(-1) }
      else if (event.key === 'Home') { event.preventDefault(); menuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus() }
      else if (event.key === 'End') { event.preventDefault(); [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') || [])].at(-1)?.focus() }
      else if (!event.metaKey && !event.ctrlKey && !event.altKey) {
        const item = items.find((candidate) => candidate.accessKey === event.key && !candidate.disabled)
        if (item) { event.preventDefault(); item.onSelect(); onClose() }
      }
    }}
  >
    {sheet && title && <div className="context-menu-sheet-title" role="presentation">{title}</div>}
    {items.map((item) => <div className={item.separatorBefore ? 'context-menu-entry context-menu-separated' : 'context-menu-entry'} key={item.id}>
      {item.heading && <div className="context-menu-heading" role="presentation">{item.heading}</div>}
      <button
        type="button"
        role="menuitem"
        className={item.danger ? 'context-menu-item context-menu-danger' : 'context-menu-item'}
        disabled={item.disabled}
        data-tooltip={item.tooltip}
        onClick={() => { item.onSelect(); onClose() }}
      >
        <span className="context-menu-icon" aria-hidden="true">{item.icon}</span>
        <span>{item.label}</span>
        {item.hint && <span className="context-menu-hint">{item.hint}</span>}
      </button>
    </div>)}
    {sheet && <button type="button" role="menuitem" className="context-menu-item context-menu-cancel" onClick={onClose}><span/><span>取消</span></button>}
  </div>
  return sheet ? <><div className="context-menu-backdrop" aria-hidden="true"/>{menu}</> : menu
}
