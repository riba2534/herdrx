import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Each load is a fresh page.
async function load() {
  vi.resetModules()
  return import('./userActivity')
}
const fire = (type: string) => document.body.dispatchEvent(new Event(type, { bubbles: true }))

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers(); document.body.replaceChildren() })

describe('userActivity', () => {
  it('counts loading the page as a use', async () => {
    const { idleMilliseconds } = await load()
    expect(idleMilliseconds()).toBe(0)
    vi.advanceTimersByTime(60_000)
    expect(idleMilliseconds()).toBe(60_000)
  })

  it.each(['keydown', 'pointerdown', 'touchstart', 'wheel'])('counts %s as a use', async (type) => {
    const { idleMilliseconds } = await load()
    vi.advanceTimersByTime(60_000)
    fire(type)
    expect(idleMilliseconds()).toBe(0)
  })

  it('counts the window gaining focus as a use', async () => {
    const { idleMilliseconds } = await load()
    vi.advanceTimersByTime(60_000)
    window.dispatchEvent(new FocusEvent('focus'))
    expect(idleMilliseconds()).toBe(0)
  })

  // The chat view scrolls itself to the bottom.
  it.each(['scroll', 'mousemove'])('does not count %s', async (type) => {
    const { idleMilliseconds } = await load()
    vi.advanceTimersByTime(60_000)
    fire(type)
    expect(idleMilliseconds()).toBe(60_000)
  })

  // A window uncovered by another one turns visible too.
  it('does not count the page turning visible', async () => {
    const { idleMilliseconds } = await load()
    vi.advanceTimersByTime(60_000)
    document.dispatchEvent(new Event('visibilitychange'))
    expect(idleMilliseconds()).toBe(60_000)
  })

  it('does not count the page focusing one of its own fields', async () => {
    const { idleMilliseconds } = await load()
    const input = document.createElement('input')
    document.body.append(input)
    vi.advanceTimersByTime(60_000)
    input.focus()
    expect(idleMilliseconds()).toBe(60_000)
  })

  it('tells listeners at once about the first use after an idle spell', async () => {
    const { onUseAfterIdle } = await load()
    const listener = vi.fn()
    const stop = onUseAfterIdle(listener)
    vi.advanceTimersByTime(4000)
    fire('keydown')
    expect(listener).not.toHaveBeenCalled()
    vi.advanceTimersByTime(5000)
    fire('keydown')
    fire('keydown')
    expect(listener).toHaveBeenCalledTimes(1)
    stop()
    vi.advanceTimersByTime(5000)
    fire('keydown')
    expect(listener).toHaveBeenCalledTimes(1)
  })
})
