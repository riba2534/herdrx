import { useCallback, useEffect, useRef, useState } from 'react'
import { APIError, api } from '../api'
import { useVisiblePoll } from '../useVisiblePoll'
import { createClientID } from '../workbench'
import type { PaneDialog, PaneMultiAnswer } from '../../types'

/** 有待处理交互时读屏的间隔。 */
export const INTERACTION_POLL_MS = 1500
/** 作答后最多等这么久确认对话框变化；超时只提示，绝不重按。 */
export const RECEIPT_TIMEOUT_MS = 15_000

// 作答的状态机：
//   idle → answering（按键请求中）→ confirming（等读屏看到对话框变化或消失）→ idle
//   选自由填写项时 confirming 等的是光标停到该项，确认后进入 typing（卡片里出现输入框），
//   typing → sending（panePrompt 中）→ confirming → idle。
//   Claude 多选页一次作答：answering → confirming（等翻页或对话框消失）→ idle；index 是 0（动作行没有编号），
//   选「Chat about this」时是它的编号。
// 只有在作答之后才开始的读屏才能确认结果（按读屏序号判断），作答前发出、作答后才回来的旧读屏不算。
export type DialogPhase =
  | { kind: 'idle' }
  | { kind: 'answering'; index: number }
  | { kind: 'confirming'; fingerprint: string; title: string; index: number; since: number; after: number; expect: 'change' | 'select' }
  | { kind: 'typing'; fingerprint: string; title: string; index: number }
  | { kind: 'sending'; fingerprint: string; title: string; index: number }

export type DialogSession = {
  /** 最近一次读到的对话框；没有对话框或还没读到时为 null。 */
  dialog: PaneDialog | null
  /** 最近一次读屏时画面像对话框（认不出、出不了卡片的也算）。 */
  looksLikeDialog: boolean
  /** 这一轮读屏至少完成过一次。 */
  loaded: boolean
  /** 连续读到“没有对话框、画面也不像对话框”的次数；读到对话框或停止读屏时归零。 */
  misses: number
  phase: DialogPhase
  /** 正在按键、确认或提交：卡片上的作答按钮此时不可点。 */
  busy: boolean
  /** 给用户看的结果说明（失败、超时、对话框已变化）。 */
  notice: string
  /** notice 说的是按键停在半路或结果不确定，要到终端里看。 */
  stuck: boolean
  /** 按编号作答；`typing` 表示这是自由填写项，确认后进入输入状态。 */
  answer: (index: number, options?: { typing?: boolean }) => Promise<void>
  /** 在 typing 状态下把文字送进对话框自己的输入框并回车；返回是否已送达。 */
  submitText: (text: string) => Promise<boolean>
  /** Claude 多选页一次作答（指纹取当前对话框）；返回服务端是否已按完。 */
  answerMulti: (input: Omit<PaneMultiAnswer, 'fingerprint'>) => Promise<boolean>
  cancelTyping: () => void
  refresh: () => void
}

const IDLE: DialogPhase = { kind: 'idle' }

const answerErrors: Record<string, string> = {
  dialog_changed: '对话框已变化，请重新选择',
  dialog_gone: '对话框已经关闭，可能已在电脑上回答',
}

const isBusy = (phase: DialogPhase) => phase.kind === 'answering' || phase.kind === 'confirming' || phase.kind === 'sending'

/**
 * 读屏对话框 + 作答。`enabled` 为 false 且没有进行中的作答时停止读屏并清空对话框。
 * 结果不确定的按键和输入一律不自动重发：只说明情况，由用户看过终端后自己决定。
 */
export function useDialogSession({ hostID, paneID, enabled }: { hostID: string; paneID: string; enabled: boolean }): DialogSession {
  const [dialog, setDialog] = useState<PaneDialog | null>(null)
  const [looksLikeDialog, setLooksLikeDialog] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [misses, setMisses] = useState(0)
  const [phase, setPhaseState] = useState<DialogPhase>(IDLE)
  const [notice, setNotice] = useState('')
  const [stuck, setStuck] = useState(false)
  const phaseRef = useRef<DialogPhase>(IDLE)
  const dialogRef = useRef<PaneDialog | null>(null)
  // 同一段文字重试时沿用同一个 client_msg_id，服务端据此认出已送达的那次。
  const messageRef = useRef<{ text: string; id: string } | null>(null)
  // 已发出的读屏个数：确认只认作答完成之后才发出的读屏。
  const readsRef = useRef(0)
  // 有读屏在途时又要求补读：等它回来后立刻再读一次，不等下一轮。
  const inFlightRef = useRef(false)
  const kickRef = useRef(false)
  const polling = enabled || phase.kind !== 'idle'
  const pollingRef = useRef(polling)
  pollingRef.current = polling

  const setPhase = useCallback((next: DialogPhase) => {
    phaseRef.current = next
    setPhaseState(next)
  }, [])

  const applyRead = useCallback((read: PaneDialog | null, looks: boolean, sequence: number) => {
    // 画面没变时沿用旧对象，卡片（含计划正文的 Markdown）不随每轮读屏重渲染。
    const next = read && dialogRef.current && JSON.stringify(read) === JSON.stringify(dialogRef.current) ? dialogRef.current : read
    dialogRef.current = next
    setDialog(next)
    setLooksLikeDialog(looks)
    setLoaded(true)
    setMisses((count) => (next || looks ? 0 : count + 1))
    const current = phaseRef.current
    if ((current.kind === 'typing' || current.kind === 'sending') && (!next || (next.title || '') !== current.title)) {
      // 输入期间对话框没了或换了题：输入框跟着收起（草稿由卡片保留）。发送中的请求自己收尾。
      if (current.kind === 'typing') setPhase(IDLE)
      return
    }
    if (current.kind !== 'confirming' || sequence <= current.after) return
    if (current.expect === 'change') {
      if (!next || next.fingerprint !== current.fingerprint) setPhase(IDLE)
      return
    }
    if (!next || (next.title || '') !== current.title) setPhase(IDLE)
    else if (next.options.some((option) => option.index === current.index && option.selected)) {
      setPhase({ kind: 'typing', fingerprint: next.fingerprint, title: current.title, index: current.index })
    }
  }, [setPhase])

  const run = useVisiblePoll(async (signal) => {
    if (!pollingRef.current || document.visibilityState === 'hidden') return
    const sequence = ++readsRef.current
    inFlightRef.current = true
    try {
      const result = await api.paneDialog(hostID, paneID, { signal })
      if (!signal.aborted && pollingRef.current) applyRead(result.dialog, Boolean(result.looks_like_dialog), sequence)
    } catch {
      // 读屏暂时失败：保留上一次的卡片，下一轮再试。
    } finally {
      inFlightRef.current = false
      if (kickRef.current && !signal.aborted) {
        kickRef.current = false
        window.setTimeout(() => void run())
      }
    }
  }, INTERACTION_POLL_MS)

  const refresh = useCallback(() => {
    if (inFlightRef.current) kickRef.current = true
    else void run()
  }, [run])

  const confirm = useCallback((base: { fingerprint: string; title: string; index: number }, expect: 'change' | 'select') => {
    setPhase({ kind: 'confirming', fingerprint: base.fingerprint, title: base.title, index: base.index, since: Date.now(), after: readsRef.current, expect })
    refresh()
  }, [refresh, setPhase])

  useEffect(() => {
    if (polling) {
      void run()
      return
    }
    dialogRef.current = null
    setDialog(null)
    setLooksLikeDialog(false)
    setLoaded(false)
    setMisses(0)
  }, [polling, run])

  // 对话记录已经有结果（或 pane 不再阻塞）：交互已结束，进行中的确认随之结束。
  useEffect(() => {
    if (!enabled && phaseRef.current.kind !== 'answering' && phaseRef.current.kind !== 'sending') setPhase(IDLE)
  }, [enabled, setPhase])

  useEffect(() => {
    if (phase.kind !== 'confirming') return
    const timer = window.setTimeout(() => {
      if (phaseRef.current !== phase) return
      setPhase(IDLE)
      setNotice('没有确认到结果，请查看终端后再决定')
      setStuck(true)
    }, Math.max(0, phase.since + RECEIPT_TIMEOUT_MS - Date.now()))
    return () => window.clearTimeout(timer)
  }, [phase, setPhase])

  const answer = useCallback(async (index: number, options: { typing?: boolean } = {}) => {
    const current = dialogRef.current
    if (!current || isBusy(phaseRef.current)) return
    const title = current.title || ''
    setNotice('')
    setStuck(false)
    if (options.typing && current.options.some((option) => option.index === index && option.selected)) {
      // 光标已经在自由填写项上，不用再按键。
      setPhase({ kind: 'typing', fingerprint: current.fingerprint, title, index })
      return
    }
    setPhase({ kind: 'answering', index })
    try {
      await api.answerPaneDialog(hostID, paneID, current.fingerprint, index)
      confirm({ fingerprint: current.fingerprint, title, index }, options.typing ? 'select' : 'change')
    } catch (error) {
      setPhase(IDLE)
      const code = error instanceof APIError ? error.code : ''
      setNotice(answerErrors[code] || (error instanceof APIError ? error.message : '没有收到服务端的回应，请查看终端后再决定'))
      // 带预览的提问框逐格移光标，停在半路时光标已经不在原处：和结果不确定一样，要到终端里看。
      setStuck(!(error instanceof APIError) || code === 'answer_partial' || code === 'answer_unknown')
      if (code === 'dialog_changed' || code === 'dialog_gone') refresh()
    }
  }, [confirm, hostID, paneID, refresh, setPhase])

  const submitText = useCallback(async (text: string) => {
    const current = phaseRef.current
    if (current.kind !== 'typing' || !text.trim()) return false
    if (messageRef.current?.text !== text) messageRef.current = { text, id: createClientID() }
    const id = messageRef.current.id
    setNotice('')
    setStuck(false)
    setPhase({ ...current, kind: 'sending' })
    try {
      await api.panePrompt(hostID, paneID, { text, submit: true, client_msg_id: id })
      messageRef.current = null
      confirm(current, 'change')
      return true
    } catch (error) {
      setPhase(current)
      if (!(error instanceof APIError)) {
        // 请求可能已经到达：保留同一个编号，用户看过终端后再点提交时服务端能去重。
        setNotice('网络中断，没有收到服务端的回应。请先查看终端，确认没有发出去再重新提交')
      } else if (error.code === 'pane_dialog') {
        setNotice('终端没有进入输入状态，这段文字没有发出去。请到终端里操作')
      } else {
        if (error.code === 'delivery_unknown') messageRef.current = null
        setNotice(error.message)
      }
      return false
    }
  }, [confirm, hostID, paneID, setPhase])

  const answerMulti = useCallback(async (input: Omit<PaneMultiAnswer, 'fingerprint'>) => {
    const current = dialogRef.current
    if (!current || isBusy(phaseRef.current)) return false
    const index = input.then === 'chat' ? current.chat_index || 0 : 0
    setNotice('')
    setStuck(false)
    setPhase({ kind: 'answering', index })
    try {
      await api.answerPaneMultiDialog(hostID, paneID, { fingerprint: current.fingerprint, ...input })
      confirm({ fingerprint: current.fingerprint, title: current.title || '', index }, 'change')
      return true
    } catch (error) {
      setPhase(IDLE)
      // 服务端的说明比 answerErrors 具体：终端里哪里变了、哪几步已经按好。
      setNotice(error instanceof APIError ? error.message : '没有收到服务端的回应，请查看终端后再决定')
      setStuck(!(error instanceof APIError) || error.code === 'answer_partial' || error.code === 'answer_unknown')
      refresh()
      return false
    }
  }, [confirm, hostID, paneID, refresh, setPhase])

  const cancelTyping = useCallback(() => {
    if (phaseRef.current.kind === 'typing') setPhase(IDLE)
  }, [setPhase])

  return { dialog, looksLikeDialog, loaded, misses, phase, busy: isBusy(phase), notice, stuck, answer, submitText, answerMulti, cancelTyping, refresh }
}
