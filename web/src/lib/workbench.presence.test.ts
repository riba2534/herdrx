import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WorkbenchClient } from './workbench'

class Socket {
  static OPEN = 1
  static instances: Socket[] = []
  readyState = 1
  onopen?: () => void
  onmessage?: (event: { data: string }) => void
  send = vi.fn()
  close = vi.fn()
  constructor() { Socket.instances.push(this) }
  messages(type: string) { return this.send.mock.calls.map(([data]) => typeof data === 'string' ? JSON.parse(data) : null).filter((m) => m?.t === type) }
}
const use = () => document.body.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true }))
let client: WorkbenchClient
let socket: Socket
beforeEach(() => {
  vi.useFakeTimers()
  Socket.instances = []
  vi.stubGlobal('WebSocket', Socket)
  use()
  client = new WorkbenchClient('host')
  client.connect()
  socket = Socket.instances[0]
})
afterEach(() => { client.dispose(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

it('says in hello how long ago the page was last used', () => {
  vi.advanceTimersByTime(3000)
  socket.onopen?.()
  expect(socket.messages('hello')[0].idle_ms).toBe(3000)
})

it('reports the idle time with every presence ping', () => {
  socket.onopen?.()
  vi.advanceTimersByTime(10_000)
  expect(socket.messages('presence').map((m) => m.idle_ms)).toEqual([5000, 10_000])
})

it('reports at once when someone comes back after an idle spell', () => {
  socket.onopen?.()
  vi.advanceTimersByTime(7000)
  use()
  expect(socket.messages('presence').map((m) => m.idle_ms)).toEqual([5000, 0])
  vi.advanceTimersByTime(1000)
  use()
  expect(socket.messages('presence')).toHaveLength(2)
})
