import { useSyncExternalStore } from 'react'
import { APIError, api } from './api'
import type { WakeResult } from '../types'

/**
 * 唤醒休眠的会话：服务端在 shell 里输入一次恢复命令并等 Claude 就绪。同一 pane 同时只有一次唤醒在路上，
 * 发送和横幅按钮共用它（只在用户点「恢复」或发消息时唤醒）；失败的原因留给横幅显示，直到下一次唤醒或休眠状态变化。
 */
export type WakeState = { status: 'idle' | 'waking' | 'failed'; error: string; code: string }
export type WakeOutcome = { ok: true; location: WakeResult } | { ok: false; error: string; code: string }

const idle: WakeState = { status: 'idle', error: '', code: '' }
const states = new Map<string, WakeState>()
const pending = new Map<string, Promise<WakeOutcome>>()
const listeners = new Set<() => void>()
const key = (hostID: string, paneID: string) => `${hostID}\n${paneID}`

function set(id: string, state: WakeState) {
  if (state === idle) states.delete(id)
  else states.set(id, state)
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function readWakeState(hostID: string, paneID: string) {
  return states.get(key(hostID, paneID)) || idle
}

export function useWakeState(hostID: string, paneID: string) {
  return useSyncExternalStore(subscribe, () => readWakeState(hostID, paneID))
}

export function wakeInFlight(hostID: string, paneID: string) {
  return pending.get(key(hostID, paneID))
}

/** 休眠状态变了（服务端已记下失败、或会话已醒）：横幅改按服务端的状态说。 */
export function clearWakeFailure(hostID: string, paneID: string) {
  const id = key(hostID, paneID)
  if (states.get(id)?.status === 'failed') set(id, idle)
}

/** `retry` 只在用户看过上一次失败、再点「恢复」时带上：上一次可能已经输入过恢复命令。 */
export function wakePane(hostID: string, paneID: string, options: { newTab?: boolean; retry?: boolean } = {}): Promise<WakeOutcome> {
  const id = key(hostID, paneID)
  const running = pending.get(id)
  if (running) return running
  set(id, { status: 'waking', error: '', code: '' })
  const promise = api.wake(hostID, paneID, { new_tab: options.newTab || undefined, retry: options.retry || undefined }).then((location): WakeOutcome => {
    set(id, idle)
    return { ok: true, location }
  }, (error): WakeOutcome => {
    const failure = error instanceof APIError ? { error: error.message, code: error.code } : { error: '没有收到服务端的回应，恢复结果不确定。请切到终端视图查看', code: 'wake_unknown' }
    set(id, { status: 'failed', ...failure })
    return { ok: false, ...failure }
  }).finally(() => pending.delete(id))
  pending.set(id, promise)
  return promise
}

export function resetWakesForTest() {
  states.clear()
  pending.clear()
}
