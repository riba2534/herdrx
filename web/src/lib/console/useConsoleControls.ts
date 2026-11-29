import { useCallback, useEffect, useRef } from 'react'
import { APIError, api } from '../api'
import { notSent } from '../composerDrafts'
import { createClientID, type WorkbenchClient } from '../workbench'
import type { ConsoleMode } from './claudeScreen'
import { errorText } from './errorText'

/** 按 Shift+Tab 之后最多等这么久，看模式行有没有变化。 */
export const MODE_CHANGE_TIMEOUT_MS = 3000

/**
 * 控制台对 Claude 的三个按键：中断（Esc）、切换模式（Shift+Tab）与立即发送（Ctrl+Enter）。每次只按一下；
 * 送达不确定或没看到变化时只报错，不重发——用户看过终端后自己决定。
 * 前两个走 Herdr 的按键接口，按键前先读一次屏：弹着对话框时 Esc 会取消它，Shift+Tab 会按下计划批准框里的
 * 「shift+tab to approve with this feedback」；有对话框（认不出但画面像也算）或读不到画面都不按。
 * 立即发送走服务端带防护的发送（同样读屏，另查电脑上的草稿），不带正文，只把排队的消息发出去。
 */
export function useConsoleControls({ client, hostID, paneID, mode }: { client: WorkbenchClient; hostID: string; paneID: string; mode: ConsoleMode | null }) {
  // 切换模式时等着的回调：模式行一变就调用。
  const waiterRef = useRef<(() => void) | null>(null)
  useEffect(() => { waiterRef.current?.() }, [mode])

  const press = useCallback(async (key: string, label: string) => {
    let dialog: unknown
    try {
      const screen = await api.paneDialog(hostID, paneID)
      dialog = screen.dialog || screen.looks_like_dialog
    } catch {
      throw new Error(`读不到终端画面，没有按 ${label}。请稍后再试，或到终端里操作`)
    }
    if (dialog) throw new Error(`终端正弹着对话框，没有按 ${label}。请先在卡片或终端里处理对话框`)
    try {
      await client.call('pane.send_keys', { pane_id: paneID, keys: [key] })
    } catch (error) {
      throw new Error(`没有确认 ${label} 已送达（${errorText(error, '没有收到回应')}），不会自动重发。请查看终端后再决定`)
    }
  }, [client, hostID, paneID])

  const interrupt = useCallback(() => press('esc', 'Esc'), [press])

  const cycleMode = useCallback(async () => {
    let changed: () => void = () => {}
    // 先登记再按键：按键回应到达之前画面可能已经变了。
    const seen = new Promise<true>((resolve) => { changed = () => resolve(true) })
    waiterRef.current = changed
    let timer = 0
    try {
      await press('shift+tab', 'Shift+Tab')
      const timeout = new Promise<false>((resolve) => { timer = window.setTimeout(() => resolve(false), MODE_CHANGE_TIMEOUT_MS) })
      if (!await Promise.race([seen, timeout])) throw new Error(`已按 Shift+Tab，但 ${MODE_CHANGE_TIMEOUT_MS / 1000} 秒内没看到模式变化，不会再按。请查看终端后再决定`)
    } finally {
      window.clearTimeout(timer)
      if (waiterRef.current === changed) waiterRef.current = null
    }
  }, [press])

  const sendNow = useCallback(async () => {
    try {
      await api.panePrompt(hostID, paneID, { text: '', submit: true, now: true, client_msg_id: createClientID() })
    } catch (error) {
      if (error instanceof APIError && error.code === 'pane_dialog') throw new Error('终端正弹着对话框，没有按 Ctrl+Enter。请先在卡片或终端里处理对话框')
      if (error instanceof APIError && error.code === 'pane_draft') throw new Error('电脑上的输入框里有未发送的内容，没有按 Ctrl+Enter，免得把它一起发出去。请到终端里处理')
      if (error instanceof APIError && notSent(error)) throw error
      // delivery_unknown 的原文说的是正文，这里没有正文。
      const detail = error instanceof APIError && error.code === 'delivery_unknown' ? '' : `（${errorText(error, '没有收到回应')}）`
      throw new Error(`没有确认 Ctrl+Enter 已送达${detail}，不会自动重发。请查看终端后再决定`)
    }
  }, [hostID, paneID])

  return { interrupt, cycleMode, sendNow }
}
