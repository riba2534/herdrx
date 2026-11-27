import { useEffect, useMemo, useState } from 'react'
import { api } from './api'
import type { ConsoleMode } from './console/claudeScreen'
import { agentStatusLabel, overviewTitle } from './labels'
import { formatChatTime } from './structuredChat'
import type { ChatRecord } from './structuredChatTypes'
import { useWakeState, wakePane, type WakeState } from './wake'
import type { ClosedHibernation, HibernationEvent, HibernationState, HibernationStatus, WakeResult } from '../types'

/** 休眠在界面上的判断和文案只在这里：会话是否休眠、状态和横幅显示什么、终端已关闭的会话怎么提示、对话里的分隔线。 */

export const noHibernation: HibernationStatus = { enabled: false, panes: {}, modes: {}, keep_awake: [], closed: [] }

/** pane 的休眠状态；Claude 在运行时为空。 */
export function paneHibernation(status: HibernationStatus | null | undefined, paneID: string): HibernationState | undefined {
  return status?.panes[paneID]
}

const recordedModes: Partial<Record<string, ConsoleMode>> = { manual: 'manual', acceptEdits: 'acceptEdits', plan: 'plan', auto: 'auto', bypassPermissions: 'bypass' }

/** 休眠前记下的模式，换成状态栏的模式；状态栏不认的（don't ask）为空，不显示胶囊。 */
export function hibernationMode(status: HibernationStatus | null | undefined, paneID: string): ConsoleMode | null {
  return recordedModes[status?.modes[paneID] ?? ''] ?? null
}

export function keptAwake(status: HibernationStatus | null | undefined, paneID: string) {
  return Boolean(status?.keep_awake.includes(paneID))
}

export function withKeepAwake(status: HibernationStatus, paneID: string, on: boolean): HibernationStatus {
  return { ...status, keep_awake: on ? [...status.keep_awake.filter((id) => id !== paneID), paneID] : status.keep_awake.filter((id) => id !== paneID) }
}

/** 终端已关闭的会话恢复或忽略后先从本页拿掉，不等下一份快照。 */
export function withoutClosed(status: HibernationStatus, paneID: string): HibernationStatus {
  return { ...status, closed: status.closed.filter((session) => session.pane_id !== paneID) }
}

/** 打开会话的终端或聚焦输入框时顺手唤醒：只唤醒已经休眠好的，恢复失败过的留给用户先看终端。 */
export const wakesOnOpen = (state: HibernationState | undefined) => state === 'hibernated'

/** 会话的状态文字：休眠中按休眠状态说，否则按 Agent 状态。 */
export function sessionStatusText(state: HibernationState | undefined, agentStatus: string) {
  return agentStatusLabel(state || agentStatus)
}

const notices: Record<HibernationState, string> = {
  hibernating: 'Claude 空闲已久，正在退出休眠；会话记录仍可查看。',
  hibernated: '会话已休眠：Claude 已退出，会话记录仍可查看。发消息或点「恢复」会在原来的终端里恢复它。',
  waking: '正在恢复会话…',
  wake_failed: '上一次恢复没有确认成功。请先切到终端确认 Claude 没在运行，再点「恢复」。',
}

/** 休眠横幅：本页发起的唤醒的进度和失败原因优先于服务端的状态。 */
export function hibernationBanner(state: HibernationState, wake: WakeState) {
  return {
    text: wake.status === 'waking' ? notices.waking : wake.status === 'failed' ? wake.error : notices[state],
    canResume: wake.status !== 'waking' && state !== 'waking' && state !== 'hibernating',
    // 上一次可能已经输入过恢复命令：只有用户看过失败、再点按钮才带 retry。
    retry: state === 'wake_failed' || wake.code === 'wake_failed',
  }
}

export function closedSessionTitle(session: ClosedHibernation) {
  return overviewTitle({ label: session.label, name: session.name, agent: 'claude', title: session.title, pane_id: session.pane_id })
}

/** 终端已关闭的会话：在新标签页恢复（唤醒和原处恢复共用一份状态），或忽略（只删休眠记录）。 */
export function useClosedSession(hostID: string, session: ClosedHibernation, handlers: { onResumed: (location: WakeResult) => void; onDismissed: () => void }) {
  const wake = useWakeState(hostID, session.pane_id)
  const [dismissing, setDismissing] = useState(false)
  const [error, setError] = useState('')
  const resume = () => {
    setError('')
    void wakePane(hostID, session.pane_id, { newTab: true }).then((result) => { if (result.ok) handlers.onResumed(result.location) })
  }
  const dismiss = () => {
    setDismissing(true)
    setError('')
    void api.dismissHibernation(hostID, session.pane_id).then(handlers.onDismissed, (reason: unknown) => setError(reason instanceof Error ? reason.message : '没能忽略这个会话，请重试')).finally(() => setDismissing(false))
  }
  const resuming = wake.status === 'waking'
  const text = resuming ? '正在新标签页恢复…'
    : error || (wake.status === 'failed' ? wake.error : '休眠时终端跟着关掉了，会话记录还在，可以在新标签页恢复。')
  return { title: closedSessionTitle(session), text, resuming, dismissing, resume, dismiss }
}

const isExitCommand = (record: ChatRecord) =>
  record.role === 'user' && !record.queued && record.blocks.length === 1 && record.blocks[0].type === 'text' && record.blocks[0].text.trim() === '/exit'

// 休眠的审计在 Claude 退出、shell 画出提示符之后才写，晚于 /exit 那条记录。
const exitAuditLagMS = 2 * 60 * 1000
// /exit 的输出（「Catch you later!」之类）和它同时写下。
const exitOutputLagMS = 5 * 1000
const noEvents: HibernationEvent[] = []

// 系统提示本来就画成居中的分隔线。
function hibernationMark(id: string, label: string, at: string): ChatRecord {
  return { id: `hibernation:${id}`, role: 'system', at, blocks: [{ type: 'text', text: `${label} · ${formatChatTime(at)}` }] }
}

/**
 * 会话记录文件不动，只在显示时标出休眠：对得上休眠审计的 /exit 连同它的输出换成「已休眠 · 时间」，
 * 下一次休眠之前的那次恢复跟一条「已恢复 · 时间」；对不上的照原样显示。
 */
export function withHibernationMarks(messages: readonly ChatRecord[], events: readonly HibernationEvent[]): readonly ChatRecord[] {
  if (!events.length || !messages.some(isExitCommand)) return messages
  const times = events.map((event) => Date.parse(event.at))
  const used = new Set<number>()
  const marked: ChatRecord[] = []
  for (let index = 0; index < messages.length; index++) {
    const record = messages[index]
    const at = Date.parse(record.at || '')
    const slept = isExitCommand(record) && !Number.isNaN(at)
      ? events.findIndex((event, i) => event.kind === 'hibernated' && !used.has(i) && times[i] >= at - 1000 && times[i] - at <= exitAuditLagMS)
      : -1
    if (slept < 0) {
      marked.push(record)
      continue
    }
    used.add(slept)
    marked.push(hibernationMark(record.id, '已休眠', events[slept].at))
    const output = messages[index + 1]
    if (output?.role === 'system' && Math.abs(Date.parse(output.at || '') - at) <= exitOutputLagMS) index++
    const resumed = events[slept + 1]
    if (resumed?.kind === 'resumed') marked.push(hibernationMark(`${record.id}:resumed`, '已恢复', resumed.at))
  }
  return marked
}

/**
 * 给对话视图加上休眠分隔线。会话里有 /exit 时才向服务端要休眠和恢复的时间；/exit 之后来了新记录、
 * 或休眠状态变了，再要一次。要不到就照原样显示。
 */
export function useHibernationMarks(hostID: string, sessionID: string | undefined, messages: readonly ChatRecord[], hibernation: HibernationState | undefined) {
  const [loaded, setLoaded] = useState<{ sessionID: string; events: HibernationEvent[] }>()
  const exits = messages.filter(isExitCommand).map((record) => record.id).join('\n')
  let resumedSince = false
  for (let index = messages.length - 1; index >= 0 && !isExitCommand(messages[index]); index--) {
    if (messages[index].role !== 'system') resumedSince = true
  }
  useEffect(() => {
    if (!sessionID || !exits) return
    let current = true
    void api.sessionHibernations(hostID, sessionID).then((result) => { if (current) setLoaded({ sessionID, events: result.events }) }, () => {})
    return () => { current = false }
  }, [hostID, sessionID, exits, resumedSince, hibernation])
  const events = loaded && loaded.sessionID === sessionID ? loaded.events : noEvents
  return useMemo(() => withHibernationMarks(messages, events), [messages, events])
}
