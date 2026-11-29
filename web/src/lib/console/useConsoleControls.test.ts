import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { APIError, api } from '../api'
import type { WorkbenchClient } from '../workbench'
import type { ConsoleMode } from './claudeScreen'
import { MODE_CHANGE_TIMEOUT_MS, useConsoleControls } from './useConsoleControls'

function mount(call = vi.fn().mockResolvedValue({})) {
  const client = { call } as unknown as WorkbenchClient
  const view = renderHook((props: { mode: ConsoleMode | null }) => useConsoleControls({ client, hostID: 'host', paneID: 'p1', ...props }), { initialProps: { mode: 'bypass' } })
  return { call, view }
}

let dialog: MockInstance<typeof api.paneDialog>

beforeEach(() => {
  dialog = vi.spyOn(api, 'paneDialog').mockResolvedValue({ dialog: null })
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('useConsoleControls', () => {
  it('interrupts with one Esc and explains an uncertain delivery without resending', async () => {
    const { call, view } = mount(vi.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('请求超时')))
    await act(() => view.result.current.interrupt())
    expect(call).toHaveBeenCalledWith('pane.send_keys', { pane_id: 'p1', keys: ['esc'] })
    await expect(view.result.current.interrupt()).rejects.toThrow('没有确认 Esc 已送达（请求超时），不会自动重发')
    expect(call).toHaveBeenCalledTimes(2)
  })

  it('reads the screen first and presses nothing while a dialog is up or the read fails', async () => {
    const { call, view } = mount()
    // 计划批准框里光标停在反馈项时，Shift+Tab 会直接批准计划。
    dialog.mockResolvedValueOnce({ dialog: { fingerprint: 'f', kind: 'plan', lines: [], options: [] } })
    await expect(view.result.current.cycleMode()).rejects.toThrow('终端正弹着对话框，没有按 Shift+Tab')
    dialog.mockResolvedValueOnce({ dialog: { fingerprint: 'f', kind: 'question', lines: [], options: [] } })
    await expect(view.result.current.interrupt()).rejects.toThrow('终端正弹着对话框，没有按 Esc')
    // 认不出的对话框照样不按。
    dialog.mockResolvedValueOnce({ dialog: null, looks_like_dialog: true })
    await expect(view.result.current.interrupt()).rejects.toThrow('终端正弹着对话框，没有按 Esc')
    dialog.mockRejectedValueOnce(new Error('pane_read_failed'))
    await expect(view.result.current.cycleMode()).rejects.toThrow('读不到终端画面，没有按 Shift+Tab')
    dialog.mockRejectedValueOnce(new Error('pane_read_failed'))
    await expect(view.result.current.interrupt()).rejects.toThrow('读不到终端画面，没有按 Esc')
    expect(dialog).toHaveBeenCalledWith('host', 'p1')
    expect(call).not.toHaveBeenCalled()
  })

  it('cycles the mode with one Shift+Tab and resolves once the mode line changes', async () => {
    vi.useFakeTimers()
    const { call, view } = mount()
    let settled = false
    let cycling: Promise<void> = Promise.resolve()
    await act(async () => { cycling = view.result.current.cycleMode().then(() => { settled = true }) })
    expect(call).toHaveBeenCalledWith('pane.send_keys', { pane_id: 'p1', keys: ['shift+tab'] })
    expect(settled).toBe(false)
    view.rerender({ mode: 'auto' })
    await act(() => cycling)
    expect(settled).toBe(true)
    expect(call).toHaveBeenCalledTimes(1)
  })

  it('accepts a mode change that arrives before the key press is acknowledged', async () => {
    let acknowledge: () => void = () => {}
    const { call, view } = mount(vi.fn(() => new Promise((resolve) => { acknowledge = () => resolve({}) })))
    let cycling: Promise<void> = Promise.resolve()
    act(() => { cycling = view.result.current.cycleMode() })
    await vi.waitFor(() => expect(call).toHaveBeenCalled())
    view.rerender({ mode: 'auto' })
    acknowledge()
    await act(() => cycling)
  })

  it('reports no change after three seconds and does not press again', async () => {
    vi.useFakeTimers()
    const { call, view } = mount()
    let failure: unknown
    await act(async () => { void view.result.current.cycleMode().catch((error) => { failure = error }) })
    await act(async () => { await vi.advanceTimersByTimeAsync(MODE_CHANGE_TIMEOUT_MS - 1) })
    expect(failure).toBeUndefined()
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(String(failure)).toContain('已按 Shift+Tab，但 3 秒内没看到模式变化，不会再按')
    // 超时之后模式行才变：不算数，也不再按。
    view.rerender({ mode: 'auto' })
    await act(async () => { await vi.advanceTimersByTimeAsync(MODE_CHANGE_TIMEOUT_MS * 3) })
    expect(call).toHaveBeenCalledTimes(1)
  })

  it('sends the queue now with one guarded Ctrl+Enter and no text', async () => {
    const prompt = vi.spyOn(api, 'panePrompt').mockResolvedValue({ delivered: 'sent' })
    const { call, view } = mount()
    await act(() => view.result.current.sendNow())
    await act(() => view.result.current.sendNow())
    const [first, second] = prompt.mock.calls
    expect(first).toEqual(['host', 'p1', { text: '', submit: true, now: true, client_msg_id: expect.stringMatching(/^[A-Za-z0-9_-]{1,64}$/) }])
    // 每按一次是一条新请求，服务端不会把第二次当成重复。
    expect(second[2].client_msg_id).not.toBe(first[2].client_msg_id)
    // 读屏和草稿检查都在服务端那次发送里做。
    expect(dialog).not.toHaveBeenCalled()
    expect(call).not.toHaveBeenCalled()
  })

  it('explains a refused or uncertain send-now and never resends it', async () => {
    const prompt = vi.spyOn(api, 'panePrompt')
    const { view } = mount()
    prompt.mockRejectedValueOnce(new APIError(409, 'pane_dialog', '终端正弹着一个选择对话框'))
    await expect(view.result.current.sendNow()).rejects.toThrow('终端正弹着对话框，没有按 Ctrl+Enter')
    prompt.mockRejectedValueOnce(new APIError(409, 'pane_draft', '电脑上的输入框里有未发送的内容'))
    await expect(view.result.current.sendNow()).rejects.toThrow('电脑上的输入框里有未发送的内容，没有按 Ctrl+Enter')
    prompt.mockRejectedValueOnce(new APIError(409, 'pane_hibernated', '会话已休眠，请先唤醒'))
    await expect(view.result.current.sendNow()).rejects.toThrow('会话已休眠，请先唤醒')
    prompt.mockRejectedValueOnce(new APIError(502, 'delivery_unknown', '正文已送入终端，但提交回车未确认'))
    await expect(view.result.current.sendNow()).rejects.toThrow(/^没有确认 Ctrl\+Enter 已送达，不会自动重发/)
    prompt.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await expect(view.result.current.sendNow()).rejects.toThrow('没有确认 Ctrl+Enter 已送达（Failed to fetch），不会自动重发')
    expect(prompt).toHaveBeenCalledTimes(5)
  })
})
