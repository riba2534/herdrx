import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LONG_PRESS_MS, useLongPress } from './useLongPress'

// jsdom 没有 PointerEvent：用 MouseEvent 带上坐标，再补上 pointerType。
function pointer(target: Element, type: 'pointerdown' | 'pointermove' | 'pointerup', pointerType: string, clientX = 10, clientY = 20) {
  const event = new MouseEvent(type, { clientX, clientY, bubbles: true })
  Object.defineProperty(event, 'pointerType', { value: pointerType })
  fireEvent(target, event)
}

function Row({ onLongPress, onClick }: { onLongPress: (point: { x: number; y: number }) => void; onClick: () => void }) {
  return <button type="button" {...useLongPress(onLongPress)} onClick={onClick}>行</button>
}

describe('useLongPress', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }) })
  afterEach(() => { vi.useRealTimers() })

  it('opens on a held touch and swallows only the click that follows it', () => {
    const onLongPress = vi.fn()
    const onClick = vi.fn()
    render(<Row onLongPress={onLongPress} onClick={onClick}/>)
    const row = screen.getByRole('button')
    pointer(row, 'pointerdown', 'touch')
    act(() => { vi.advanceTimersByTime(LONG_PRESS_MS) })
    expect(onLongPress).toHaveBeenCalledWith({ x: 10, y: 20 })
    pointer(row, 'pointerup', 'touch')
    fireEvent.click(row)
    expect(onClick).not.toHaveBeenCalled()
    fireEvent.click(row)
    expect(onClick).toHaveBeenCalledOnce()
  })

  it('leaves scrolls, short taps and the mouse alone', () => {
    const onLongPress = vi.fn()
    const onClick = vi.fn()
    render(<Row onLongPress={onLongPress} onClick={onClick}/>)
    const row = screen.getByRole('button')
    pointer(row, 'pointerdown', 'touch')
    pointer(row, 'pointermove', 'touch', 10, 60)
    act(() => { vi.advanceTimersByTime(LONG_PRESS_MS) })
    pointer(row, 'pointerdown', 'touch')
    pointer(row, 'pointerup', 'touch')
    act(() => { vi.advanceTimersByTime(LONG_PRESS_MS) })
    fireEvent.click(row)
    pointer(row, 'pointerdown', 'mouse')
    act(() => { vi.advanceTimersByTime(LONG_PRESS_MS) })
    expect(onLongPress).not.toHaveBeenCalled()
    expect(onClick).toHaveBeenCalledOnce()
  })
})
