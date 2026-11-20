import '@testing-library/jest-dom/vitest'
import { cleanup, configure } from '@testing-library/react'
import { afterEach, vi } from 'vitest'

// 整页渲染的用例在机器忙时慢到 4 倍：首次选中会话会超过默认 1 秒的等待，整条用例会超过 5 秒。
configure({ asyncUtilTimeout: 3000 })
vi.setConfig({ testTimeout: 15_000 })

if (typeof window !== 'undefined') {
  if (!window.ResizeObserver) {
    window.ResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof window.ResizeObserver
  }

  const createMemoryStorage = () => {
    const store = new Map<string, string>()
    return {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, String(value)),
      removeItem: (key: string) => store.delete(key),
      clear: () => store.clear(),
      key: (index: number) => Array.from(store.keys())[index] ?? null,
      get length() {
        return store.size
      },
    }
  }

  if (!window.localStorage) {
    Object.defineProperty(window, 'localStorage', { value: createMemoryStorage() })
  }
  if (!window.sessionStorage) {
    Object.defineProperty(window, 'sessionStorage', { value: createMemoryStorage() })
  }
}

afterEach(cleanup)

if (typeof HTMLElement !== 'undefined') {
  HTMLElement.prototype.scrollIntoView ||= () => {}
  HTMLElement.prototype.scrollTo ||= () => {}
  HTMLElement.prototype.hasPointerCapture ||= () => false
  HTMLElement.prototype.setPointerCapture ||= () => {}
  HTMLElement.prototype.releasePointerCapture ||= () => {}
}

// jsdom has no top layer. nwsapi 2.2.27 delegates these native states back to
// Element.matches and recurses; Floating UI probes them when positioning portals.
// Keep real positioning/keyboard checks in the three-engine browser suite.
if (typeof Element !== 'undefined') {
  const elementMatches = Element.prototype.matches
  Element.prototype.matches = function (selector: string) {
    if ([':modal', ':fullscreen', ':popover-open'].includes(selector)) return false
    return elementMatches.call(this, selector)
  }
}
