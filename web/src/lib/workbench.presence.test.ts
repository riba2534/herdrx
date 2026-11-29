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

// 休眠只由用户显式触发：页面不报告有没有人在用，服务端也不据此判断。
it('says nothing in hello about when the page was last used', () => {
  vi.advanceTimersByTime(3000)
  socket.onopen?.()
  expect(socket.messages('hello')[0]).not.toHaveProperty('idle_ms')
})

it('keeps the presence ping a bare heartbeat, whatever the user does', () => {
  socket.onopen?.()
  vi.advanceTimersByTime(7000)
  use()
  vi.advanceTimersByTime(3000)
  expect(socket.messages('presence')).toEqual([{ t: 'presence' }, { t: 'presence' }])
})
