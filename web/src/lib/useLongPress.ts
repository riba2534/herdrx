import { useEffect, useRef, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react'

export const LONG_PRESS_MS = 500
const MOVE_TOLERANCE = 10

/**
 * 触屏长按：iOS 长按不触发 contextmenu，只能自己计时。手指移动超过 10px 视为滚动，取消；
 * 长按触发后吞掉随之而来的 click，免得松手时又打开了这一行。鼠标仍走右键菜单。
 */
export function useLongPress(onLongPress: (point: { x: number; y: number }) => void) {
  const timer = useRef(0)
  const origin = useRef<{ x: number; y: number } | null>(null)
  const fired = useRef(false)
  const latest = useRef(onLongPress)
  latest.current = onLongPress
  const cancel = () => { window.clearTimeout(timer.current); origin.current = null }
  useEffect(() => () => window.clearTimeout(timer.current), [])
  return {
    onPointerDown: (event: ReactPointerEvent) => {
      if (event.pointerType === 'mouse') return
      fired.current = false
      const point = { x: event.clientX, y: event.clientY }
      origin.current = point
      window.clearTimeout(timer.current)
      timer.current = window.setTimeout(() => {
        origin.current = null
        fired.current = true
        latest.current(point)
      }, LONG_PRESS_MS)
    },
    onPointerMove: (event: ReactPointerEvent) => {
      const start = origin.current
      if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > MOVE_TOLERANCE) cancel()
    },
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onClickCapture: (event: ReactMouseEvent) => {
      if (!fired.current) return
      fired.current = false
      event.preventDefault()
      event.stopPropagation()
    },
    // Android 长按会发 contextmenu：系统菜单不要，计时器已经负责打开我们的菜单。
    onContextMenu: (event: ReactMouseEvent) => { if (origin.current || fired.current) event.preventDefault() },
  }
}
