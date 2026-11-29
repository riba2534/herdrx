import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AUTH_CHECK_TIMEOUT_MS, AuthProvider, useAuth } from './auth'
import { api, csrf, currentSessionID, invalidateAuthentication } from './lib/api'
import { FakeIndexedDB } from './lib/chatOfflineCopy.fakeIndexedDB'
import { chatCopyKey } from './lib/chatOfflineCopyStore'
import { lastWorkbenchHost, rememberHostLocation, retainHostLocations } from './lib/workbenchSession'

const user = { id: 'user-a', email: 'user@example.test', display_name: 'Member', role: 'user' as const }
const login = (id = 'login-a') => ({ user, csrf_token: 'csrf-' + id, session_id: id })
const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })
const fetchMock = vi.fn<typeof fetch>()
function Probe() {
  const auth = useAuth()
  return <><p data-testid="user">{auth.user?.id || 'anonymous'}</p><p data-testid="loading">{auth.loading ? 'yes' : 'no'}</p><p data-testid="error">{auth.error}</p><p role="status">{auth.notice}</p><button onClick={() => void auth.refresh()}>重新连接</button><button onClick={() => void auth.signOut().catch(() => {})}>退出</button></>
}
beforeEach(() => { invalidateAuthentication(); vi.stubGlobal('fetch', fetchMock); vi.stubGlobal('BroadcastChannel', undefined) })
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); fetchMock.mockReset() })
async function mountSignedIn() {
  fetchMock.mockResolvedValueOnce(response({ required: false, registration: 'invite' })).mockResolvedValueOnce(response(login()))
  render(<AuthProvider><Probe/></AuthProvider>)
  await waitFor(() => expect(screen.getByTestId('user')).toHaveTextContent('user-a'))
}

describe('Web authentication lifecycle', () => {
  it('clears current user and CSRF on a protected API 401', async () => {
    await mountSignedIn()
    fetchMock.mockResolvedValueOnce(response({ code: 'unauthorized' }, 401))
    await act(async () => { await expect(api.hosts()).rejects.toMatchObject({ status: 401 }) })
    expect(screen.getByTestId('user')).toHaveTextContent('anonymous')
    expect(csrf()).toBe(''); expect(currentSessionID()).toBe('')
    expect(screen.getByRole('status')).toHaveTextContent('远程任务仍在运行')
  })
  it.each([403, 503])('keeps login after HTTP %s and surfaces logout failure', async (status) => {
    await mountSignedIn()
    fetchMock.mockResolvedValueOnce(response({ error: 'temporary error' }, status))
    await act(async () => { await expect(api.hosts()).rejects.toMatchObject({ status }) })
    expect(screen.getByTestId('user')).toHaveTextContent('user-a')
    fetchMock.mockResolvedValueOnce(response({}, status))
    fireEvent.click(screen.getByRole('button', { name: '退出' }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4))
    expect(screen.getByTestId('user')).toHaveTextContent('user-a')
  })
  it.each([200, 401])('finishes local logout when the server returns %s', async (status) => {
    await mountSignedIn()
    fetchMock.mockResolvedValueOnce(response({ ok: status === 200 }, status))
    fireEvent.click(screen.getByRole('button', { name: '退出' }))
    await waitFor(() => expect(screen.getByTestId('user')).toHaveTextContent('anonymous'))
    expect(csrf()).toBe('')
  })
  it('does not let a delayed old 401 erase a newer login', async () => {
    await mountSignedIn()
    let finish!: (value: Response) => void
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const old = api.hosts().catch((reason) => reason)
    fetchMock.mockResolvedValueOnce(response(login('login-b')))
    await act(async () => { await api.login({ email: user.email, password: 'test-password' }) })
    await act(async () => { finish(response({}, 401)); await old })
    expect(currentSessionID()).toBe('login-b')
    expect(screen.getByTestId('user')).toHaveTextContent('user-a')
  })
  it('ignores stale /me success and keeps invalid credentials separate from expiration', async () => {
    await mountSignedIn()
    let finish!: (value: Response) => void
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const old = api.me().catch((reason) => reason)
    fetchMock.mockResolvedValueOnce(response(login('login-b')))
    await act(async () => { await api.login({ email: user.email, password: 'test-password' }) })
    await act(async () => { finish(response(login())); expect(await old).toMatchObject({ code: 'auth_changed' }) })
    fetchMock.mockResolvedValueOnce(response({ code: 'invalid_credentials' }, 401))
    await expect(api.login({ email: user.email, password: 'wrong' })).rejects.toMatchObject({ code: 'invalid_credentials' })
    expect(currentSessionID()).toBe('login-b')
  })
  it('keeps current login during a network failure', async () => {
    await mountSignedIn()
    fetchMock.mockRejectedValueOnce(new TypeError('network unavailable'))
    await expect(api.hosts()).rejects.toThrow('network unavailable')
    expect(currentSessionID()).toBe('login-a')
  })
  it('leaves the boot spinner when the login check never returns', async () => {
    vi.useFakeTimers()
    try {
      fetchMock.mockImplementation(() => new Promise(() => {}))
      render(<AuthProvider><Probe/></AuthProvider>)
      expect(screen.getByTestId('loading')).toHaveTextContent('yes')
      const started = fetchMock.mock.calls.length
      await act(async () => {
        window.dispatchEvent(new Event('online'))
        window.dispatchEvent(new Event('focus'))
        document.dispatchEvent(new Event('visibilitychange'))
      })
      expect(fetchMock.mock.calls.length).toBe(started)
      const signal = fetchMock.mock.calls[0][1]?.signal
      expect(signal?.aborted).toBe(false)
      await act(async () => { await vi.advanceTimersByTimeAsync(AUTH_CHECK_TIMEOUT_MS) })
      expect(signal?.aborted).toBe(true)
      expect(screen.getByTestId('loading')).toHaveTextContent('no')
      expect(screen.getByTestId('user')).toHaveTextContent('anonymous')
      expect(screen.getByTestId('error')).toHaveTextContent('无法连接工作台，请重试')
    } finally {
      vi.useRealTimers()
    }
  })
  it('reconnects immediately while an automatic retry is stalled and ignores its late login', async () => {
    vi.useFakeTimers()
    try {
      fetchMock.mockRejectedValueOnce(new TypeError('network unavailable'))
      render(<AuthProvider><Probe/></AuthProvider>)
      await act(async () => {})
      expect(screen.getByTestId('error')).toHaveTextContent('network unavailable')
      let finish!: (value: Response) => void
      fetchMock.mockResolvedValueOnce(response({ required: false, registration: 'closed' }))
        .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
      await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
      const stalled = fetchMock.mock.calls[2][1]?.signal
      expect(stalled?.aborted).toBe(false)
      fetchMock.mockResolvedValueOnce(response({ required: false, registration: 'closed' }))
        .mockResolvedValueOnce(response({}, 401))
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: '重新连接' })) })
      expect(stalled?.aborted).toBe(true)
      expect(fetchMock).toHaveBeenCalledTimes(5)
      expect(screen.getByTestId('error')).toBeEmptyDOMElement()
      expect(screen.getByTestId('user')).toHaveTextContent('anonymous')
      await act(async () => { finish(response(login('late-login'))) })
      expect(currentSessionID()).toBe('')
      expect(screen.getByTestId('user')).toHaveTextContent('anonymous')
    } finally { vi.useRealTimers() }
  })
  it('aborts a timed-out /me response and recovers on the next periodic check', async () => {
    vi.useFakeTimers()
    try {
      let finish!: (value: Response) => void
      fetchMock.mockResolvedValueOnce(response({ required: false, registration: 'closed' }))
        .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
      render(<AuthProvider><Probe/></AuthProvider>)
      await act(async () => {})
      const stalled = fetchMock.mock.calls[1][1]?.signal
      await act(async () => { await vi.advanceTimersByTimeAsync(AUTH_CHECK_TIMEOUT_MS) })
      expect(stalled?.aborted).toBe(true)
      await act(async () => { finish(response(login('late-login'))) })
      expect(currentSessionID()).toBe('')
      expect(screen.getByTestId('error')).toHaveTextContent('无法连接工作台，请重试')
      fetchMock.mockResolvedValueOnce(response({ required: false, registration: 'closed' }))
        .mockResolvedValueOnce(response(login('recovered-login')))
      await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
      expect(currentSessionID()).toBe('recovered-login')
      expect(screen.getByTestId('error')).toBeEmptyDOMElement()
      expect(screen.getByTestId('user')).toHaveTextContent('user-a')
    } finally { vi.useRealTimers() }
  })
  it('cancels an abandoned mount and starts a fresh check during Strict Mode remount', async () => {
    fetchMock.mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValueOnce(response({ required: false, registration: 'closed' }))
      .mockResolvedValueOnce(response(login()))
    const mounted = render(<StrictMode><AuthProvider><Probe/></AuthProvider></StrictMode>)
    await waitFor(() => expect(screen.getByTestId('user')).toHaveTextContent('user-a'))
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true)
    fetchMock.mockImplementationOnce(() => new Promise(() => {}))
    fireEvent.click(screen.getByRole('button', { name: '重新连接' }))
    const pending = fetchMock.mock.calls.at(-1)?.[1]?.signal
    mounted.unmount()
    expect(pending?.aborted).toBe(true)
  })
})

// 这些用例从不调用对话副本的读写：清理只能来自 AuthProvider 在启动时注册的登录事件。
describe('chat offline copy cleanup', () => {
  const DB = 'herdrx-chat-copy'
  const copy = (login: string, paneID = 'p1') => ({ schema: 2, login, host: 'h1', sessionID: `s-${login}`, paneID, agent: 'claude', cwd: '/workspace/example', savedAt: '2026-11-24T08:00:00.000Z', records: [{ id: 'u1', role: 'user', blocks: [{ type: 'text', text: '问' }] }] })
  let idb: FakeIndexedDB
  const keys = () => idb.dump(DB, 'copies')?.map((entry) => entry.key)
  beforeEach(() => {
    idb = new FakeIndexedDB()
    vi.stubGlobal('indexedDB', idb)
    vi.stubGlobal('IDBKeyRange', idb.keyRange)
    idb.seed(DB, 2, 'copies', { pane: ['login', 'host', 'paneID'], savedAt: 'savedAt' }, ['login-a', 'login-old'].map((id) => ({ key: chatCopyKey(id, 'h1', `s-${id}`), value: copy(id) })))
  })
  afterEach(() => { idb.shutdown() })

  it('keeps only the signed-in session\'s copies and deletes the store on sign-out', async () => {
    await mountSignedIn()
    await waitFor(() => expect(keys()).toEqual([chatCopyKey('login-a', 'h1', 's-login-a')]))
    fetchMock.mockResolvedValueOnce(response({ ok: true }))
    fireEvent.click(screen.getByRole('button', { name: '退出' }))
    await waitFor(() => expect(screen.getByTestId('user')).toHaveTextContent('anonymous'))
    await waitFor(() => expect(keys()).toBeUndefined())
  })

  it('deletes the store when a protected request finds the login expired or revoked', async () => {
    await mountSignedIn()
    await waitFor(() => expect(keys()).toHaveLength(1))
    fetchMock.mockResolvedValueOnce(response({ code: 'unauthorized' }, 401))
    await act(async () => { await expect(api.hosts()).rejects.toMatchObject({ status: 401 }) })
    await waitFor(() => expect(keys()).toBeUndefined())
  })

  it('deletes the store when the first login check is refused', async () => {
    fetchMock.mockResolvedValueOnce(response({ required: false, registration: 'closed' })).mockResolvedValueOnce(response({ code: 'unauthorized' }, 401))
    render(<AuthProvider><Probe/></AuthProvider>)
    await waitFor(() => expect(screen.getByTestId('loading')).toHaveTextContent('no'))
    await waitFor(() => expect(keys()).toBeUndefined())
  })

  it('drops the previous account\'s copies when another account signs in', async () => {
    await mountSignedIn()
    await waitFor(() => expect(keys()).toHaveLength(1))
    fetchMock.mockResolvedValueOnce(response(login('login-b')))
    await act(async () => { await api.login({ email: user.email, password: 'test-password' }) })
    await waitFor(() => expect(keys()).toEqual([]))
  })

  it('keeps the copies through a network failure at start-up', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('network unavailable'))
    render(<AuthProvider><Probe/></AuthProvider>)
    await waitFor(() => expect(screen.getByTestId('error')).toHaveTextContent('network unavailable'))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
    expect(keys()).toHaveLength(2)
  })
})

// 这些用例只经 AuthProvider 的登录事件：每台主机的位置和上次用的主机只属于登录的账号。
describe('workbench location cleanup', () => {
  const remembered = () => Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index) || '').filter((key) => key.startsWith('herdrx.workbench-location.') || key === 'herdrx.workbench-last-host').sort()
  // 记录是 owner 这个账号登录时留下的。
  const seed = (owner: string) => {
    retainHostLocations(owner)
    rememberHostLocation({ host_id: 'h1', workspace_id: 'w1', tab_id: 't1', pane_id: 'p1' })
    rememberHostLocation({ host_id: 'h2', workspace_id: 'w2' })
  }
  beforeEach(() => localStorage.clear())
  afterEach(() => localStorage.clear())

  it('keeps the records through a reload of the same account and clears them on sign-out', async () => {
    seed(user.id)
    await mountSignedIn()
    expect(remembered()).toEqual(['herdrx.workbench-last-host', 'herdrx.workbench-location.h1', 'herdrx.workbench-location.h2'])
    expect(lastWorkbenchHost()).toBe('h2')
    fetchMock.mockResolvedValueOnce(response({ ok: true }))
    fireEvent.click(screen.getByRole('button', { name: '退出' }))
    await waitFor(() => expect(screen.getByTestId('user')).toHaveTextContent('anonymous'))
    expect(remembered()).toEqual([])
  })

  it('clears them when a protected request finds the login expired', async () => {
    seed(user.id)
    await mountSignedIn()
    expect(remembered()).toHaveLength(3)
    fetchMock.mockResolvedValueOnce(response({ code: 'unauthorized' }, 401))
    await act(async () => { await expect(api.hosts()).rejects.toMatchObject({ status: 401 }) })
    expect(remembered()).toEqual([])
  })

  it('clears another account\'s records when this one signs in', async () => {
    seed('user-b')
    expect(remembered()).toHaveLength(3)
    await mountSignedIn()
    expect(remembered()).toEqual([])
    expect(lastWorkbenchHost()).toBe('')
  })
})
