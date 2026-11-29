import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ContextMenu } from './ContextMenu'

describe('ContextMenu', () => {
  it('supports keyboard navigation, activation and closing', () => {
    const first = vi.fn()
    const second = vi.fn()
    const close = vi.fn()
    render(<ContextMenu x={20} y={30} label="Pane 菜单" onClose={close} items={[
      { id: 'first', label: '向右分屏', onSelect: first },
      { id: 'second', label: '关闭 Pane', danger: true, onSelect: second },
    ]}/>)

    const menu = screen.getByRole('menu', { name: 'Pane 菜单' })
    const items = screen.getAllByRole('menuitem')
    expect(items[0]).toHaveFocus()
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(items[1]).toHaveFocus()
    fireEvent.click(items[1])
    expect(second).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
  })

  it('shows a titled bottom sheet on a phone that a tap outside or 取消 closes', () => {
    const select = vi.fn()
    const close = vi.fn()
    const { container } = render(<ContextMenu x={0} y={0} sheet title="修登录" label="会话操作" onClose={close} items={[{ id: 'rename', label: '重命名', onSelect: select }]}/>)
    const menu = screen.getByRole('menu', { name: '会话操作' })
    expect(menu).toHaveClass('context-menu-sheet')
    expect(menu).toHaveTextContent('修登录')
    expect(screen.getByRole('menuitem', { name: '重命名' })).toHaveFocus()
    fireEvent.click(screen.getByRole('menuitem', { name: '取消' }))
    expect(close).toHaveBeenCalledOnce()
    fireEvent.pointerDown(container.querySelector('.context-menu-backdrop')!)
    expect(close).toHaveBeenCalledTimes(2)
    expect(select).not.toHaveBeenCalled()
  })

  it('closes with Escape', () => {
    const close = vi.fn()
    render(<ContextMenu x={0} y={0} label="菜单" onClose={close} items={[{ id: 'rename', label: '重命名', onSelect: vi.fn() }]}/>)
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    expect(close).toHaveBeenCalledOnce()
  })

  it('restores the previously focused element after close', async () => {
    const opener = document.createElement('button')
    opener.textContent = 'opener'
    document.body.append(opener)
    opener.focus()
    const close = vi.fn()
    const { unmount } = render(<ContextMenu x={0} y={0} label="菜单" onClose={close} items={[{ id: 'rename', label: '重命名', onSelect: vi.fn() }]}/>)
    expect(screen.getByRole('menuitem')).toHaveFocus()
    unmount()
    await Promise.resolve()
    await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)))
    expect(opener).toHaveFocus()
    opener.remove()
  })
})
