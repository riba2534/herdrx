import type { HibernationStatus, SeenRounds, Snapshot } from '../types'
import { APIError, api, authenticationGeneration, invalidateAuthentication } from './api'
import type { ScreenFrame } from './ansiScreen'
import { installForegroundResume } from './foregroundResume'
import { noHibernation } from './hibernation'

const KIND = 0x74
const VERSION = 1
const HEADER_SIZE = 16
const OP_FRAME = 1
const OP_ACK = 2
const OP_INPUT = 3
const OP_RELEASE = 6
const FLAG_FULL = 1
const pageVisible = () => document.visibilityState !== 'hidden'
/** 回前台探测等待 pong 的默认时长；超时视为半开连接。 */
export const RESUME_PROBE_TIMEOUT_MS = 4000
/** 仍有请求未完成时探测最多等这么久，避免慢主机上的 terminal.open/call 让 pong 迟到而误断。 */
export const RESUME_PROBE_MAX_MS = 30_000

export type ConnectionState = 'connecting' | 'ready' | 'degraded' | 'offline'
export type TerminalControlState = { pane_id: string; terminal_id?: string; state: 'available' | 'pending' | 'owned' | 'other' | 'blocked'; stream_id?: number; stream_epoch?: string; control_generation?: string; reason?: string }
export type TerminalResizeStatus = { stream_id: number; stream_epoch: string; control_generation: string; resize_seq: number; status: 'submitted' | 'observed'; cols: number; rows: number }
type TerminalLease = { stream_epoch: string; control_generation: string }
type StreamMetadata = { paneID: string; epoch: string; resizeSeq: number }
type TerminalFrame = { streamID: number; seq: bigint; full: boolean; cols: number; rows: number; ansi: Uint8Array }
type TerminalHandler = (frame: TerminalFrame) => void
type TerminalCloseHandler = (reason: string) => void
type StateHandler = (state: ConnectionState, message?: string, retryAt?: number) => void

export type ScreenError = { code: string; message: string }
type ScreenWatch = {
  requestID: string
  gen: number
  onFrame: (frame: ScreenFrame) => void
  onError: (error: ScreenError) => void
}

type PendingRequest = {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: number
}

function persistentID(storage: Storage | undefined, key: string) {
  let value: string | null = null
  try {
    value = storage?.getItem(key) ?? null
  } catch {
    // ignore storage access errors
  }
  if (!value) {
    value = createClientID()
    try {
      storage?.setItem(key, value)
    } catch {
      // ignore storage access errors
    }
  }
  return value
}

export function createClientID() {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID()
  const bytes = new Uint8Array(16)
  if (typeof globalThis.crypto?.getRandomValues === 'function') globalThis.crypto.getRandomValues(bytes)
  else for (let index = 0; index < bytes.length; index++) bytes[index] = Math.floor(Math.random() * 256)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export class WorkbenchClient {
  private socket: WebSocket | null = null
  private disposed = false
  private authGeneration = authenticationGeneration()
  private reconnectAttempt = 0
  private reconnectTimer = 0
  private presenceTimer = 0
  private connectionError = ''
  private connectionErrorCode = ''
  private retryAfter = 0
  private retryBlocked = false
  private retryGeneration = 0
  private nextRetryAt = 0
  private snapshotHandlers = new Set<(snapshot: Snapshot, seen: SeenRounds, hibernation: HibernationStatus, finishedInIdle: Record<string, boolean>) => void>()
  private stateHandlers = new Set<StateHandler>()
  private epochHandlers = new Set<(epoch: number) => void>()
  private terminalHandlers = new Map<number, TerminalHandler>()
  private terminalCloseHandlers = new Map<number, TerminalCloseHandler>()
  private terminalStreams = new Set<number>()
  private pendingTerminalClosures = new Map<number, string>()
  private pendingFrames = new Map<number, TerminalFrame[]>()
  private pending = new Map<string, PendingRequest>()
  private connectionEpoch = 0
  private features: Record<string, unknown> = {}
  private streamMetadata = new Map<number, StreamMetadata>()
  private controlLeases = new Map<number, TerminalLease>()
  private controlAttempts = new Map<number, number>()
  private controlStates = new Map<string, TerminalControlState>()
  private controlHandlers = new Map<string, Set<(state: TerminalControlState) => void>>()
  private resizeHandlers = new Set<(status: TerminalResizeStatus) => void>()
  private screenWatches = new Map<string, ScreenWatch>()
  private controlTimer = 0
  private nextControlAttempt = 0
  private handleVisibility = () => { if (!pageVisible()) this.releaseAllControls() }
  private handlePageHide = () => this.releaseAllControls()
  private uninstallResume: (() => void) | null = null
  private probeTimer = 0
  private deviceID = persistentID(localStorage, 'herdrx.device.v1')
  private browserID = persistentID(sessionStorage, 'herdrx.browser.v1')

  constructor(private hostID: string, private options: { probeTimeoutMs?: number } = {}) {}

  getHostID() {
    return this.hostID
  }

  /** Code of the last connection-level error, e.g. `snapshot_failed` when Herdr did not answer. */
  errorCode() {
    return this.connectionErrorCode
  }

  hasOpenTerminals() {
    return this.terminalStreams.size > 0
  }

  connect() {
    if (this.socket) return
    this.disposed = false
    this.retryBlocked = false
    window.clearTimeout(this.reconnectTimer)
    this.nextRetryAt = 0
    this.authGeneration = authenticationGeneration()
    document.addEventListener('visibilitychange', this.handleVisibility)
    window.addEventListener('pagehide', this.handlePageHide)
    this.uninstallResume ??= installForegroundResume(() => this.resume())
    this.openSocket()
  }

  /**
   * 回到前台（切回 App、网络恢复、设备唤醒）时调用。退避等待中立即重连；
   * 已连接则发 ping 探测，超时没有任何消息才视为半开连接并重建。
   * 不可重试的状态（登录失效、协议不兼容、主机拒绝）不会因此重连。
   */
  private resume() {
    if (this.disposed) return
    const socket = this.socket
    if (!socket) {
      // 只有 afterDisconnect 安排了退避重连时 nextRetryAt 才非零。
      if (this.nextRetryAt) this.retryNow()
      return
    }
    if (socket.readyState !== WebSocket.OPEN || this.probeTimer) return
    this.probe(Date.now())
  }

  private probe(startedAt: number) {
    this.sendJSON({ t: 'ping' })
    const remaining = RESUME_PROBE_MAX_MS - (Date.now() - startedAt)
    // 换连接、断开和 dispose 都会清掉这个定时器，触发时 socket 仍是当前连接。
    this.probeTimer = window.setTimeout(() => {
      this.probeTimer = 0
      // 服务端在同一读循环里同步处理 terminal.open 和 call，慢主机上 pong 会排在它们之后：
      // 还有请求未完成时再 ping 一轮，到总上限才判定半开。
      if (this.pending.size && Date.now() - startedAt < RESUME_PROBE_MAX_MS) this.probe(startedAt)
      else this.retryNow()
    }, Math.min(this.options.probeTimeoutMs ?? RESUME_PROBE_TIMEOUT_MS, remaining))
  }

  private clearProbe() {
    window.clearTimeout(this.probeTimer)
    this.probeTimer = 0
  }

  retryNow() {
    if (this.disposed) return
    this.retryGeneration++
    window.clearTimeout(this.reconnectTimer)
    this.reconnectTimer = 0
    this.nextRetryAt = 0
    this.retryBlocked = false
    this.reconnectAttempt = 0
    const socket = this.socket
    if (socket) {
      // 旧连接的 onclose 会因 socket !== this.socket 被忽略，这里同步清掉它的流和请求：
      // 新连接的 stream ID 从 1 重新编号，旧流 ID 不能再把输入发到新连接里的其他 pane。
      this.dropConnection()
      if (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CLOSING) {
        socket.close(1000, 'retry')
      }
    }
    this.openSocket()
  }

  dispose() {
    this.releaseAllControls()
    this.disposed = true
    this.retryGeneration++
    window.clearTimeout(this.reconnectTimer)
    window.clearInterval(this.presenceTimer)
    window.clearInterval(this.controlTimer)
    document.removeEventListener('visibilitychange', this.handleVisibility)
    window.removeEventListener('pagehide', this.handlePageHide)
    this.uninstallResume?.()
    this.uninstallResume = null
    this.clearProbe()
    this.socket?.close(1000, 'unmount')
    this.socket = null
    for (const request of this.pending.values()) {
      window.clearTimeout(request.timer)
      request.reject(new Error('连接已关闭'))
    }
    this.pending.clear()
    this.terminalHandlers.clear()
    this.terminalCloseHandlers.clear()
    this.terminalStreams.clear()
    this.pendingTerminalClosures.clear()
    this.pendingFrames.clear()
    this.screenWatches.clear()
    this.resetControls()
  }

  onSnapshot(handler: (snapshot: Snapshot, seen: SeenRounds, hibernation: HibernationStatus, finishedInIdle: Record<string, boolean>) => void) {
    this.snapshotHandlers.add(handler)
    return () => this.snapshotHandlers.delete(handler)
  }

  onState(handler: StateHandler) {
    this.stateHandlers.add(handler)
    return () => this.stateHandlers.delete(handler)
  }

  onEpoch(handler: (epoch: number) => void) {
    this.epochHandlers.add(handler)
    return () => this.epochHandlers.delete(handler)
  }

  onTerminal(streamID: number, handler: TerminalHandler, onClosed?: TerminalCloseHandler) {
    const closed = this.pendingTerminalClosures.get(streamID)
    if (closed !== undefined) {
      this.pendingTerminalClosures.delete(streamID)
      this.terminalStreams.delete(streamID)
      onClosed?.(closed)
      return () => {}
    }
    this.terminalHandlers.set(streamID, handler)
    if (onClosed) this.terminalCloseHandlers.set(streamID, onClosed)
    for (const frame of this.pendingFrames.get(streamID) || []) handler(frame)
    this.pendingFrames.delete(streamID)
    return () => {
      if (this.terminalHandlers.get(streamID) === handler) this.terminalHandlers.delete(streamID)
      if (this.terminalCloseHandlers.get(streamID) === onClosed) this.terminalCloseHandlers.delete(streamID)
    }
  }

  async openTerminal(paneID: string, cols: number, rows: number) {
    const response = await this.request<{ stream_id: number; stream_epoch?: string }>('terminal.open', { pane_id: paneID, mode: 'observe', cols, rows })
    if (!this.pendingTerminalClosures.has(response.stream_id) && !this.streamMetadata.has(response.stream_id)) this.streamMetadata.set(response.stream_id, { paneID, epoch: response.stream_epoch || '', resizeSeq: 0 })
    return response.stream_id
  }

  closeTerminal(streamID: number) {
    this.releaseControl(streamID)
    this.sendJSON({ t: 'terminal.close', stream_id: streamID })
    this.terminalHandlers.delete(streamID)
    this.terminalCloseHandlers.delete(streamID)
    this.terminalStreams.delete(streamID)
    this.pendingTerminalClosures.delete(streamID)
    this.pendingFrames.delete(streamID)
    this.streamMetadata.delete(streamID)
  }

  call<T = unknown>(method: string, params: unknown) {
    return this.request<T>('call', { method, params })
  }

  /**
   * Follow the rendered screen of one pane. The workbench polls Herdr and pushes
   * only changed lines; frames from an older watch generation are dropped, so a
   * re-watch (new line count, reconnect) never mixes two diff bases.
   */
  watchScreen(paneID: string, lines: number, handlers: { onFrame: (frame: ScreenFrame) => void; onError: (error: ScreenError) => void }) {
    const watch: ScreenWatch = { requestID: createClientID(), gen: -1, ...handlers }
    this.screenWatches.set(paneID, watch)
    this.request('screen.watch', { pane_id: paneID, lines }, watch.requestID).catch((error: Error & { code?: string }) => {
      if (this.screenWatches.get(paneID) === watch) handlers.onError({ code: error.code || 'screen_unavailable', message: error.message || '暂时读不到画面' })
    })
    return () => {
      if (this.screenWatches.get(paneID) !== watch) return
      this.screenWatches.delete(paneID)
      this.sendJSON({ t: 'screen.unwatch', pane_id: paneID })
    }
  }

  /** 返回输入是否真的写入了连接；连接未就绪或流已不在当前连接上时不发送，也不暂存。 */
  sendInput(streamID: number, data: string | Uint8Array) {
    if (!this.terminalStreams.has(streamID)) return false
    const payload = typeof data === 'string' ? new TextEncoder().encode(data) : data
    return this.sendFrame(OP_INPUT, streamID, 0n, payload)
  }

  supportsTerminalControl() {
    return this.features.terminal_control === 1 && this.features.terminal_resize_v2 === 1
  }

  onTerminalControl(paneID: string, handler: (state: TerminalControlState) => void) {
    const handlers = this.controlHandlers.get(paneID) || new Set()
    handlers.add(handler)
    this.controlHandlers.set(paneID, handlers)
    handler(this.controlStates.get(paneID) || { pane_id: paneID, state: 'available' })
    return () => { handlers.delete(handler); if (!handlers.size) this.controlHandlers.delete(paneID) }
  }

  onTerminalResize(handler: (status: TerminalResizeStatus) => void) {
    this.resizeHandlers.add(handler)
    return () => { this.resizeHandlers.delete(handler) }
  }

  async acquireControl(streamID: number, cols: number, rows: number, transfer = false) {
    const metadata = this.streamMetadata.get(streamID)
    if (!this.supportsTerminalControl() || !metadata?.epoch) throw new Error('当前工作台不支持尺寸控制，请更新工作台后刷新页面；仍可查看和输入。')
    if (!pageVisible()) throw new Error('请在前台窗口申请尺寸控制。')
    const attempt = ++this.nextControlAttempt
    this.controlAttempts.set(streamID, attempt)
    this.emitControl({ pane_id: metadata.paneID, state: 'pending' })
    try {
      const response = await this.request<TerminalLease & { stream_id: number }>('terminal.control.acquire', { stream_id: streamID, stream_epoch: metadata.epoch, cols, rows, ...(transfer ? { transfer: true } : {}) })
      const current = this.streamMetadata.get(streamID)
      if (this.controlAttempts.get(streamID) !== attempt || current !== metadata || response.stream_id !== streamID || response.stream_epoch !== metadata.epoch || !pageVisible()) {
        this.sendJSON({ t: 'terminal.control.release', stream_id: response.stream_id, stream_epoch: response.stream_epoch, control_generation: response.control_generation })
        return false
      }
      this.controlLeases.set(streamID, response)
      this.emitControl({ pane_id: metadata.paneID, state: 'owned', stream_id: streamID, stream_epoch: response.stream_epoch, control_generation: response.control_generation })
      return true
    } catch (error) {
      if (this.controlAttempts.get(streamID) === attempt) {
        this.controlAttempts.delete(streamID)
        this.controlLeases.delete(streamID)
        const code = (error as { code?: string }).code
        if (code === 'control_conflict' || code === 'control_unavailable') this.emitControl({ pane_id: metadata.paneID, state: code === 'control_conflict' ? 'other' : 'blocked', reason: error instanceof Error ? error.message : undefined })
        const state = this.controlStates.get(metadata.paneID)
        if (!state || state.state === 'pending' || state.state === 'owned') this.emitControl({ pane_id: metadata.paneID, state: 'available' })
      }
      throw error
    }
  }

  releaseControl(streamID: number) {
    this.controlAttempts.delete(streamID)
    const lease = this.controlLeases.get(streamID)
    this.controlLeases.delete(streamID)
    if (lease) this.sendJSON({ t: 'terminal.control.release', stream_id: streamID, stream_epoch: lease.stream_epoch, control_generation: lease.control_generation })
    const metadata = this.streamMetadata.get(streamID)
    const state = metadata && this.controlStates.get(metadata.paneID)
    if (metadata && (state?.state === 'owned' || state?.state === 'pending')) this.emitControl({ pane_id: metadata.paneID, state: 'available' })
  }

  resize(streamID: number, cols: number, rows: number) {
    const lease = this.controlLeases.get(streamID), metadata = this.streamMetadata.get(streamID)
    if (!lease || !metadata || !pageVisible()) return
    const resize_seq = ++metadata.resizeSeq
    this.sendJSON({ t: 'terminal.resize_v2', stream_id: streamID, stream_epoch: lease.stream_epoch, control_generation: lease.control_generation, resize_seq, cols, rows })
  }

  private releaseAllControls() {
    for (const streamID of new Set([...this.controlLeases.keys(), ...this.controlAttempts.keys()])) this.releaseControl(streamID)
  }

  private emitControl(state: TerminalControlState) {
    this.controlStates.set(state.pane_id, state)
    for (const handler of this.controlHandlers.get(state.pane_id) || []) handler(state)
  }

  private resetControls() {
    this.features = {}
    this.controlLeases.clear()
    this.controlAttempts.clear()
    this.streamMetadata.clear()
    for (const paneID of this.controlStates.keys()) this.emitControl({ pane_id: paneID, state: 'available' })
    this.controlStates.clear()
  }

  release(streamID: number) {
    this.sendFrame(OP_RELEASE, streamID, 0n, new Uint8Array())
  }

  acknowledge(streamID: number, seq: bigint) {
    this.sendFrame(OP_ACK, streamID, seq, new Uint8Array())
  }

  private openSocket() {
    if (this.disposed) return
    this.connectionError = ''
    this.connectionErrorCode = ''
    this.retryAfter = 0
    this.nextRetryAt = 0
    this.clearProbe()
    this.emitState('connecting')
    this.resetControls()
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    const socket = new WebSocket(`${protocol}//${window.location.host}/api/hosts/${encodeURIComponent(this.hostID)}/ws`)
    socket.binaryType = 'arraybuffer'
    this.socket = socket
    socket.onopen = () => {
      if (this.disposed || socket !== this.socket) return
      this.sendJSON({
        t: 'hello', protocol: 1, device_id: this.deviceID, browser_instance_id: this.browserID,
        client_type: 'browser', capabilities: { terminal_ack: 1, terminal_control: 1, terminal_resize_v2: 1 },
      })
      window.clearInterval(this.presenceTimer)
      this.presenceTimer = window.setInterval(() => this.sendJSON({ t: 'presence' }), 5000)
      window.clearInterval(this.controlTimer)
      this.controlTimer = window.setInterval(() => {
        if (!pageVisible()) { this.releaseAllControls(); return }
        for (const [streamID, lease] of this.controlLeases) this.sendJSON({ t: 'terminal.control.renew', stream_id: streamID, stream_epoch: lease.stream_epoch, control_generation: lease.control_generation })
      }, 5000)
    }
    socket.onmessage = (event) => {
      if (this.disposed || socket !== this.socket) return
      // 收到任何消息都说明连接仍然存活，回前台探测到此结束。
      this.clearProbe()
      if (typeof event.data === 'string') this.handleJSON(event.data)
      else if (event.data instanceof ArrayBuffer) this.handleBinary(event.data)
    }
    socket.onclose = (event) => {
      if (socket !== this.socket) return
      this.dropConnection()
      this.emitState('offline', this.connectionError || event.reason || '连接已断开')
      if (!this.disposed) void this.afterDisconnect(event.code)
    }
  }

  /** 丢弃当前连接上的一切状态：定时器、尺寸控制、未完成请求和终端流。 */
  private dropConnection() {
    this.socket = null
    window.clearInterval(this.presenceTimer)
    window.clearInterval(this.controlTimer)
    this.clearProbe()
    this.resetControls()
    for (const request of this.pending.values()) {
      window.clearTimeout(request.timer)
      request.reject(new Error('连接已断开'))
    }
    this.pending.clear()
    this.terminalHandlers.clear()
    this.terminalCloseHandlers.clear()
    this.terminalStreams.clear()
    this.pendingTerminalClosures.clear()
    this.pendingFrames.clear()
  }

  private async afterDisconnect(code: number) {
    const generation = this.retryGeneration
    if (code === 4401) {
      this.disposed = true
      invalidateAuthentication(this.authGeneration)
      return
    }
    if (code === 4002) { this.emitState('offline', '客户端协议不兼容，请刷新页面更新客户端后重试'); return }
    if (code === 4405 || this.retryBlocked) return
    // Browsers hide HTTP status when an upgrade is rejected. Check the login
    // before retrying, so an expired Cookie cannot cause an endless WS loop.
    try { await api.me() }
    catch (reason) {
      if (reason instanceof APIError && (reason.status === 401 || reason.code === 'auth_changed')) return
    }
    if (this.disposed || this.socket || generation !== this.retryGeneration || this.authGeneration !== authenticationGeneration()) return
    const ladder = [1000, 2000, 5000, 5000, 10_000, 30_000]
    const delay = Math.max(this.retryAfter, ladder[Math.min(this.reconnectAttempt++, ladder.length - 1)])
    const wait = delay * (0.9 + Math.random() * 0.2)
    this.nextRetryAt = Date.now() + wait
    this.emitState('offline', this.connectionError || '连接已断开', this.nextRetryAt)
    this.reconnectTimer = window.setTimeout(() => this.openSocket(), wait)
  }

  private handleJSON(encoded: string) {
    let message: Record<string, unknown>
    try { message = JSON.parse(encoded) as Record<string, unknown> } catch { return }
    if (message.t === 'terminal.opened' && typeof message.stream_id === 'number') {
      this.terminalStreams.add(message.stream_id)
      if (typeof message.pane_id === 'string' && typeof message.stream_epoch === 'string') this.streamMetadata.set(message.stream_id, { paneID: message.pane_id, epoch: message.stream_epoch, resizeSeq: 0 })
    } else if (message.t === 'terminal.closed' && typeof message.stream_id === 'number') {
      const streamID = message.stream_id
      if (!this.terminalStreams.has(streamID)) return
      this.releaseControl(streamID)
      this.streamMetadata.delete(streamID)
      const reason = String(message.reason || '终端观察连接已关闭')
      const onClosed = this.terminalCloseHandlers.get(streamID)
      this.terminalHandlers.delete(streamID)
      this.terminalCloseHandlers.delete(streamID)
      this.pendingFrames.delete(streamID)
      if (onClosed) {
        this.terminalStreams.delete(streamID)
        onClosed(reason)
      } else {
        // A process can fail between terminal.opened and UI subscription.
        this.pendingTerminalClosures.set(streamID, reason)
      }
    } else if (message.t === 'error' && !message.id && typeof message.stream_id === 'number') {
      const metadata = this.streamMetadata.get(message.stream_id), lease = this.controlLeases.get(message.stream_id)
      if (!metadata || metadata.epoch !== message.stream_epoch) return
      // 休眠或恢复进行中，服务端拦下了这条流的按键：尺寸控制不变，只把原因挂到这个终端上，几秒后撤掉。
      if (message.code === 'pane_hibernated') {
        const paneID = metadata.paneID, reason = String(message.message || '这个会话正在休眠或恢复，输入没有发出去，请几秒后再试')
        this.emitControl({ ...(this.controlStates.get(paneID) || { pane_id: paneID, state: 'available' }), reason })
        setTimeout(() => {
          const state = this.controlStates.get(paneID)
          if (state?.reason === reason) this.emitControl({ ...state, reason: undefined })
        }, 5000)
        return
      }
      if (!lease || lease.control_generation !== message.control_generation) return
      this.releaseControl(message.stream_id)
      this.emitControl({ pane_id: metadata.paneID, state: 'blocked', stream_id: message.stream_id, stream_epoch: metadata.epoch, reason: String(message.message || '尺寸控制已结束，请重新选择。') })
    } else if (message.t === 'error' && !message.id) {
      this.connectionError = String(message.message || '主机暂时无法连接')
      this.connectionErrorCode = String(message.code || '')
      this.retryBlocked = message.retryable === false
      this.retryAfter = typeof message.retry_after_ms === 'number' ? Math.min(120_000, Math.max(0, message.retry_after_ms)) : 0
      this.emitState('degraded', this.connectionError)
    } else if (message.t === 'snapshot') {
      this.reconnectAttempt = 0
      this.connectionError = ''
      this.connectionErrorCode = ''
      this.emitState('ready')
      for (const handler of this.snapshotHandlers) handler(message.snapshot as Snapshot, (message.seen || {}) as SeenRounds, (message.hibernation || noHibernation) as HibernationStatus, (message.finished_in_idle || {}) as Record<string, boolean>)
    } else if (message.t === 'conn') {
      this.emitState(message.state as ConnectionState, message.message as string | undefined)
    } else if (message.t === 'server_info') {
      this.features = message.features && typeof message.features === 'object' ? message.features as Record<string, unknown> : {}
      this.connectionEpoch++
      for (const handler of this.epochHandlers) handler(this.connectionEpoch)
    } else if (message.t === 'terminal.control.state' && typeof message.pane_id === 'string') {
      const state = message as TerminalControlState
      const target = state.stream_id === undefined ? undefined : this.streamMetadata.get(state.stream_id)
      if (!target || target.epoch !== state.stream_epoch || target.paneID !== state.pane_id) return
      if (state.state === 'pending' && !state.control_generation) {
        state.state = 'other'
        state.reason ||= '本站其他窗口正在申请尺寸控制，请稍后重试。'
      }
      if (state.state === 'owned' || state.state === 'pending') {
        const metadata = state.stream_id === undefined ? undefined : this.streamMetadata.get(state.stream_id)
        if (!metadata || metadata.epoch !== state.stream_epoch || !state.control_generation || !this.controlAttempts.has(state.stream_id!)) {
          if (state.stream_id !== undefined && state.stream_epoch && state.control_generation) this.sendJSON({ t: 'terminal.control.release', stream_id: state.stream_id, stream_epoch: state.stream_epoch, control_generation: state.control_generation })
          return
        }
        this.controlLeases.set(state.stream_id!, { stream_epoch: state.stream_epoch!, control_generation: state.control_generation })
      } else {
        for (const [streamID, metadata] of this.streamMetadata) if (metadata.paneID === state.pane_id) {
          if (this.controlLeases.has(streamID) || state.state === 'other' || state.state === 'blocked') this.controlAttempts.delete(streamID)
          this.controlLeases.delete(streamID)
        }
      }
      this.emitControl(state)
    } else if (message.t === 'screen.watching' && typeof message.pane_id === 'string') {
      const watch = this.screenWatches.get(message.pane_id)
      if (watch && watch.requestID === message.id && typeof message.gen === 'number') watch.gen = message.gen
    } else if ((message.t === 'screen' || message.t === 'screen.error') && typeof message.pane_id === 'string') {
      const watch = this.screenWatches.get(message.pane_id)
      if (!watch || watch.gen < 0 || message.gen !== watch.gen) return
      if (message.t === 'screen') watch.onFrame(message as unknown as ScreenFrame)
      else watch.onError({ code: String(message.code || 'screen_unavailable'), message: String(message.message || '暂时读不到画面') })
      return
    } else if (message.t === 'terminal.resize.status' && typeof message.stream_id === 'number') {
      const lease = this.controlLeases.get(message.stream_id), metadata = this.streamMetadata.get(message.stream_id)
      if (lease && metadata && message.stream_epoch === metadata.epoch && message.control_generation === lease.control_generation && message.resize_seq === metadata.resizeSeq) {
        for (const handler of this.resizeHandlers) handler(message as TerminalResizeStatus)
      }
    }
    const id = typeof message.id === 'string' ? message.id : ''
    if (id && this.pending.has(id)) {
      const pending = this.pending.get(id)!
      window.clearTimeout(pending.timer)
      this.pending.delete(id)
      if (message.t === 'error') pending.reject(Object.assign(new Error(String(message.message || '请求失败')), { code: message.code }))
      else pending.resolve(message)
    }
  }

  private handleBinary(buffer: ArrayBuffer) {
    if (buffer.byteLength < HEADER_SIZE) return
    const view = new DataView(buffer)
    if (view.getUint8(0) !== KIND || view.getUint8(1) !== VERSION || view.getUint8(2) !== OP_FRAME) return
    const streamID = view.getUint32(4, true)
    const payload = new Uint8Array(buffer, HEADER_SIZE)
    if (payload.byteLength < 4) return
    const frame: TerminalFrame = {
      streamID,
      seq: view.getBigUint64(8, true),
      full: (view.getUint8(3) & FLAG_FULL) !== 0,
      cols: new DataView(payload.buffer, payload.byteOffset).getUint16(0, true),
      rows: new DataView(payload.buffer, payload.byteOffset).getUint16(2, true),
      ansi: payload.slice(4),
    }
    const handler = this.terminalHandlers.get(streamID)
    if (handler) handler(frame)
    else {
      const queued = this.pendingFrames.get(streamID) || []
      if (queued.length < 8) queued.push(frame)
      this.pendingFrames.set(streamID, queued)
    }
  }

  private request<T>(type: string, fields: Record<string, unknown>, id = createClientID()): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
        reject(new Error('主机连接尚未就绪'))
        return
      }
      const timer = window.setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('请求超时'))
      }, 15_000)
      this.pending.set(id, {
        resolve: (message) => {
          const payload = message as Record<string, unknown>
          resolve((type === 'call' ? payload.result : payload) as T)
        }, reject, timer,
      })
      this.sendJSON({ t: type, id, ...fields })
    })
  }

  private sendJSON(message: unknown) {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message))
  }

  private sendFrame(opcode: number, streamID: number, seq: bigint, payload: Uint8Array) {
    if (this.socket?.readyState !== WebSocket.OPEN) return false
    const frame = new Uint8Array(HEADER_SIZE + payload.byteLength)
    const view = new DataView(frame.buffer)
    view.setUint8(0, KIND)
    view.setUint8(1, VERSION)
    view.setUint8(2, opcode)
    view.setUint32(4, streamID, true)
    view.setBigUint64(8, seq, true)
    frame.set(payload, HEADER_SIZE)
    this.socket.send(frame)
    return true
  }

  private emitState(state: ConnectionState, message?: string, retryAt = this.nextRetryAt) {
    for (const handler of this.stateHandlers) handler(state, message, retryAt || undefined)
  }
}
