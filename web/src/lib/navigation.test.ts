import { afterEach, describe, expect, it, vi } from 'vitest'
import { backPath, cameFromApp, navigate, navigateBack } from './navigation'

afterEach(() => {
  vi.restoreAllMocks()
  window.history.replaceState(null, '', '/')
})

describe('navigation', () => {
  it('marks pages pushed from inside the app and keeps the mark through a replace', () => {
    const popped = vi.fn()
    window.addEventListener('popstate', popped)
    navigate('/h/h1?pane=w1%3Ap1')
    window.removeEventListener('popstate', popped)
    expect(window.location.pathname).toBe('/h/h1')
    expect(cameFromApp()).toBe(true)
    expect(popped).toHaveBeenCalledTimes(1)

    navigate('/h/h2?new=1', { replace: true })
    expect(window.location.search).toBe('?new=1')
    expect(cameFromApp()).toBe(true)
  })

  it('does not mark a page opened directly', () => {
    window.history.replaceState(null, '', '/h/h1')
    navigate('/agents', { replace: true })
    expect(window.location.pathname).toBe('/agents')
    expect(cameFromApp()).toBe(false)
    expect(backPath()).toBeNull()
  })

  it('remembers which page pushed the current one, through a replace', () => {
    window.history.replaceState(null, '', '/agents')
    navigate('/h/h1')
    expect(backPath()).toBe('/agents')
    navigate('/h/h2', { replace: true })
    expect(backPath()).toBe('/agents')
  })

  it('goes back to the in-app page it came from', () => {
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {})
    navigate('/h/h1')
    navigateBack('/agents')
    expect(back).toHaveBeenCalledTimes(1)
    expect(window.location.pathname).toBe('/h/h1')
  })

  it('replaces with the fallback when there is no in-app page behind', () => {
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {})
    window.history.replaceState(null, '', '/h/h1')
    const length = window.history.length
    navigateBack('/agents')
    expect(back).not.toHaveBeenCalled()
    expect(window.location.pathname).toBe('/agents')
    expect(window.history.length).toBe(length)
  })
})
