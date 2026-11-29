import { describe, expect, it, vi } from 'vitest'
import { api, apiErrorMessage } from './api'

describe('apiErrorMessage', () => {
  it('keeps Chinese API errors', () => {
    expect(apiErrorMessage({ error: '未登录', code: 'unauthorized' })).toBe('未登录')
  })

  it('adds a Chinese fallback for English-only errors', () => {
    expect(apiErrorMessage({ error: 'boom' })).toBe('boom。请求失败，请检查网络后重试')
  })

  it('falls back when the payload has no message', () => {
    expect(apiErrorMessage({})).toBe('请求失败，请检查网络后重试')
    expect(apiErrorMessage({ code: 'request_failed' })).toBe('请求失败，请检查网络后重试')
  })
})

describe('api.launchers', () => {
  it('sends the CSRF header, since listing launchers runs a script on the remote host', async () => {
    const fetchMock = vi.fn(async (path: string) => new Response(JSON.stringify(path === '/api/me'
      ? { user: { id: 'u' }, csrf_token: 'csrf-launchers', session_id: 'launchers-session' }
      : { supported: true, launchers: [] }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    try {
      await api.me()
      await api.launchers('host one', { headers: { 'X-Extra': '1' } })
      const [path, init] = fetchMock.mock.calls[1] as unknown as [string, RequestInit]
      expect(path).toBe('/api/hosts/host%20one/launchers')
      const headers = new Headers(init.headers)
      expect(headers.get('X-CSRF-Token')).toBe('csrf-launchers')
      expect(headers.get('X-Extra')).toBe('1')
      expect(init.method).toBeUndefined()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('api.paneSkills', () => {
  it('sends the CSRF header, since listing skills lists directories on the remote host', async () => {
    const fetchMock = vi.fn(async (path: string) => new Response(JSON.stringify(path === '/api/me'
      ? { user: { id: 'u' }, csrf_token: 'csrf-skills', session_id: 'skills-session' }
      : { skills: [] }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    try {
      await api.me()
      await api.paneSkills('host one', 'w1:p2', 'token')
      const [path, init] = fetchMock.mock.calls[1] as unknown as [string, RequestInit]
      expect(path).toBe('/api/hosts/host%20one/panes/w1%3Ap2/skills?session=token')
      expect(new Headers(init.headers).get('X-CSRF-Token')).toBe('csrf-skills')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('api.hibernate', () => {
  it('puts the session the user confirmed in the body, and sends an empty body without one', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ state: 'hibernated', pane_id: 'p1', session_id: 's' }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    try {
      await api.hibernate('host', 'w1:p1', '0f8fad5b-d9cb-469f-a165-70867728950e')
      await api.hibernate('host', 'w1:p1')
      const [path, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
      expect(path).toBe('/api/hosts/host/panes/w1%3Ap1/hibernate')
      expect(init.method).toBe('POST')
      expect(JSON.parse(String(init.body))).toEqual({ session_id: '0f8fad5b-d9cb-469f-a165-70867728950e' })
      expect(JSON.parse(String((fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1].body))).toEqual({})
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
