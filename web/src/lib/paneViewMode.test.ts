import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api, invalidateAuthentication } from './api'
import { clearPaneViewModes, readPaneViewMode, retainPaneViewModes, subscribePaneViewModes, writePaneViewMode } from './paneViewMode'

const user = { id: 'user', email: 'user@example.test', role: 'user', display_name: 'User' }

async function login(sessionID: string) {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ user, csrf_token: `csrf-${sessionID}`, session_id: sessionID }))))
  await api.login({ email: 'user@example.test', password: 'test' })
}

beforeEach(async () => {
  invalidateAuthentication()
  clearPaneViewModes()
  localStorage.clear()
  sessionStorage.clear()
  await login('sess-a')
})
afterEach(() => {
  clearPaneViewModes()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('pane view mode isolation', () => {
  const keyFor = (session: string, host: string, pane: string) => `herdrx.pane-view.v1.${encodeURIComponent(session)}/${encodeURIComponent(host)}/${encodeURIComponent(pane)}`

  it('defaults every pane to the chat view', () => {
    expect(readPaneViewMode('host-1', 'pane-1')).toBe('chat')
  })

  it('reads a stored terminal view from before as chat', () => {
    localStorage.setItem(keyFor('sess-a', 'host-1', 'pane-1'), 'terminal')
    expect(readPaneViewMode('host-1', 'pane-1')).toBe('chat')
  })

  it('stores the screen view and removes it on switch back', () => {
    writePaneViewMode('host-1', 'pane-1', 'screen')
    expect(readPaneViewMode('host-1', 'pane-1')).toBe('screen')
    expect(localStorage.getItem(keyFor('sess-a', 'host-1', 'pane-1'))).toBe('screen')
    writePaneViewMode('host-1', 'pane-1', 'chat')
    expect(readPaneViewMode('host-1', 'pane-1')).toBe('chat')
    expect(localStorage.getItem(keyFor('sess-a', 'host-1', 'pane-1'))).toBeNull()
    clearPaneViewModes()
    expect(localStorage.length).toBe(0)
  })

  it('keeps the screen view per host and per pane', () => {
    writePaneViewMode('host-1', 'pane-1', 'screen')
    expect(readPaneViewMode('host-1', 'pane-1')).toBe('screen')
    expect(readPaneViewMode('host-1', 'pane-2')).toBe('chat')
    expect(readPaneViewMode('host-2', 'pane-1')).toBe('chat')
  })

  it('does not leak the screen view into another login session', async () => {
    writePaneViewMode('host-1', 'pane-1', 'screen')
    expect(localStorage.getItem(keyFor('sess-a', 'host-1', 'pane-1'))).toBe('screen')
    invalidateAuthentication()
    expect(readPaneViewMode('host-1', 'pane-1')).toBe('chat')
    await login('sess-b')
    expect(readPaneViewMode('host-1', 'pane-1')).toBe('chat')
    writePaneViewMode('host-2', 'pane-9', 'screen')
    retainPaneViewModes('sess-b')
    const remaining = [...Array(localStorage.length)].map((_, index) => localStorage.key(index)).filter((key) => key?.startsWith('herdrx.pane-view.v1.'))
    expect(remaining).toEqual([keyFor('sess-b', 'host-2', 'pane-9')])
  })

  it('ignores writes without a pane and notifies subscribers on change', () => {
    const listener = vi.fn()
    const unsubscribe = subscribePaneViewModes(listener)
    writePaneViewMode('host-1', '', 'screen')
    expect(readPaneViewMode('host-1', '')).toBe('chat')
    expect(listener).not.toHaveBeenCalled()
    writePaneViewMode('host-1', 'pane-1', 'screen')
    expect(listener).toHaveBeenCalled()
    unsubscribe()
  })
})
