import { createRef } from 'react'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConsoleLive } from '../../lib/console/useConsoleLive'
import { CONSOLE_MODE_LABELS, ConsoleStatusBar, formatConsoleElapsed, formatConsoleTokens, STATUS_FADE_MS, STATUS_LINGER_MS } from './ConsoleStatusBar'
import { WORKING_STATUS_FADE_MS } from './WorkingStatusText'

const spinner = (verb: string, seconds = 15) => ({ verb, seconds, tokens: 1200, thinking: true, raw: `✻ ${verb}… (${seconds}s · ↓ 1.2k tokens · thinking)` })
const live = (patch: Partial<ConsoleLive> = {}): ConsoleLive => ({ spinner: spinner('Wibbling'), mode: 'bypass', queued: null, preview: ['● Update(calc.py)', '  ⎿  Added 1 line'], ...patch })
const noop = () => Promise.resolve()

beforeEach(() => { localStorage.clear() })
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('ConsoleStatusBar', () => {
  it('shows the spinner verb, the elapsed time, tokens, the mode and the interrupt button while working', () => {
    render(<ConsoleStatusBar live={live()} working onInterrupt={noop} onCycleMode={noop} onSendNow={noop}/>)
    expect(screen.getByText('Wibbling…')).toBeInTheDocument()
    expect(screen.getByText('15 秒')).toBeInTheDocument()
    expect(screen.getByText('1.2k tokens')).toBeInTheDocument()
    expect(screen.getByText('思考中')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '当前模式：免授权。点击切换到下一个模式' })).toHaveAttribute('data-tooltip', '切换到下一个模式（相当于按一次 Shift+Tab）')
    expect(screen.getByRole('button', { name: '中断' })).toBeEnabled()
  })

  it('shows a visible spinner as running and keeps the last one through a frame without it', () => {
    const view = render(<ConsoleStatusBar live={live()} working={false} onInterrupt={noop} onCycleMode={noop} onSendNow={noop}/>)
    expect(screen.getByRole('button', { name: '中断' })).toBeInTheDocument()
    view.rerender(<ConsoleStatusBar live={live({ spinner: null })} working onInterrupt={noop} onCycleMode={noop} onSendNow={noop}/>)
    expect(screen.getByText('Wibbling…')).toBeInTheDocument()
    expect(screen.getByText('15 秒')).toBeInTheDocument()
  })

  it('locks the mode pill and interrupt while a dialog is up, and interrupts on Herdr working or a visible spinner', () => {
    const view = render(<ConsoleStatusBar live={live()} working locked="终端正弹着对话框" onInterrupt={noop} onCycleMode={noop} onSendNow={noop}/>)
    const pill = screen.getByRole('button', { name: /当前模式/ })
    expect(pill).toBeDisabled()
    expect(pill).toHaveAttribute('data-tooltip', '终端正弹着对话框')
    expect(screen.getByRole('button', { name: '中断' })).toBeDisabled()
    // Herdr 状态滞后、只读到 spinner：照样可以中断。
    view.rerender(<ConsoleStatusBar live={live()} working={false} onInterrupt={noop} onCycleMode={noop} onSendNow={noop}/>)
    expect(screen.getByRole('button', { name: '中断' })).toBeEnabled()
    expect(screen.getByRole('button', { name: /当前模式/ })).toBeEnabled()
    view.rerender(<ConsoleStatusBar live={live({ spinner: null })} working onInterrupt={noop} onCycleMode={noop} onSendNow={noop}/>)
    expect(screen.getByRole('button', { name: '中断' })).toBeEnabled()
  })

  it('interrupts with Esc while running, and leaves Esc to open menus, dialogs and locked or idle states', async () => {
    const onInterrupt = vi.fn(noop)
    const view = render(<ConsoleStatusBar live={live()} working onInterrupt={onInterrupt} onCycleMode={noop} onSendNow={noop}/>)
    fireEvent.keyDown(document.body, { key: 'Escape', shiftKey: true })
    const menu = document.createElement('div')
    menu.setAttribute('role', 'menu')
    document.body.append(menu)
    fireEvent.keyDown(document.body, { key: 'Escape' })
    menu.remove()
    expect(onInterrupt).not.toHaveBeenCalled()
    await act(async () => { fireEvent.keyDown(document.body, { key: 'Escape' }) })
    expect(onInterrupt).toHaveBeenCalledTimes(1)

    view.rerender(<ConsoleStatusBar live={live()} working locked="终端正弹着对话框" onInterrupt={onInterrupt} onCycleMode={noop} onSendNow={noop}/>)
    fireEvent.keyDown(document.body, { key: 'Escape' })
    view.rerender(<ConsoleStatusBar live={live({ spinner: null })} working={false} onInterrupt={onInterrupt} onCycleMode={noop} onSendNow={noop}/>)
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(onInterrupt).toHaveBeenCalledTimes(1)
  })

  it('interrupts only the selected pane with Esc when several status bars are up', async () => {
    const left = vi.fn(noop)
    const right = vi.fn(noop)
    const bars = (selected: 'left' | 'right') => <>
      <ConsoleStatusBar live={live()} working selected={selected === 'left'} onInterrupt={left} onCycleMode={noop} onSendNow={noop}/>
      <ConsoleStatusBar live={live()} working selected={selected === 'right'} onInterrupt={right} onCycleMode={noop} onSendNow={noop}/>
    </>
    const view = render(bars('left'))
    await act(async () => { fireEvent.keyDown(document.body, { key: 'Escape' }) })
    expect([left.mock.calls.length, right.mock.calls.length]).toEqual([1, 0])
    view.rerender(bars('right'))
    await act(async () => { fireEvent.keyDown(document.body, { key: 'Escape' }) })
    expect([left.mock.calls.length, right.mock.calls.length]).toEqual([1, 1])
  })

  it('leaves Esc to the input method while it is composing', async () => {
    const onInterrupt = vi.fn(noop)
    render(<ConsoleStatusBar live={live()} working onInterrupt={onInterrupt} onCycleMode={noop} onSendNow={noop}/>)
    fireEvent.keyDown(document.body, { key: 'Escape', keyCode: 229 })
    fireEvent.keyDown(document.body, { key: 'Escape', isComposing: true })
    expect(onInterrupt).not.toHaveBeenCalled()
    await act(async () => { fireEvent.keyDown(document.body, { key: 'Escape', keyCode: 27 }) })
    expect(onInterrupt).toHaveBeenCalledTimes(1)
  })

  it('leaves Esc to a focused input with a draft, and to open overlays and completion lists', async () => {
    const onInterrupt = vi.fn(noop)
    render(<><textarea aria-label="对话输入内容"/><input aria-label="搜索"/><ConsoleStatusBar live={live()} working onInterrupt={onInterrupt} onCycleMode={noop} onSendNow={noop}/></>)
    const composer = screen.getByRole('textbox', { name: '对话输入内容' })
    const search = screen.getByRole('textbox', { name: '搜索' })
    composer.focus()
    fireEvent.change(composer, { target: { value: '还没发的草稿' } })
    fireEvent.keyDown(composer, { key: 'Escape' })
    search.focus()
    fireEvent.change(search, { target: { value: 'x' } })
    fireEvent.keyDown(search, { key: 'Escape' })
    expect(onInterrupt).not.toHaveBeenCalled()
    // 焦点不在输入框里，但开着补全列表、确认框或下拉层：Esc 归它们。
    search.blur()
    for (const attribute of [['role', 'listbox'], ['role', 'alertdialog'], ['data-ui-overlay', 'select']]) {
      const layer = document.createElement('div')
      layer.setAttribute(attribute[0], attribute[1])
      document.body.append(layer)
      fireEvent.keyDown(document.body, { key: 'Escape' })
      layer.remove()
    }
    expect(onInterrupt).not.toHaveBeenCalled()
    // 输入框空着、或焦点不在输入框里：中断。
    fireEvent.change(composer, { target: { value: '' } })
    composer.focus()
    await act(async () => { fireEvent.keyDown(composer, { key: 'Escape' }) })
    expect(onInterrupt).toHaveBeenCalledTimes(1)
    fireEvent.change(composer, { target: { value: '草稿' } })
    composer.blur()
    await act(async () => { fireEvent.keyDown(document.body, { key: 'Escape' }) })
    expect(onInterrupt).toHaveBeenCalledTimes(2)
  })

  it('interrupts once per click and explains a failure without retrying', async () => {
    let finish: () => void = () => {}
    const onInterrupt = vi.fn(() => new Promise<void>((resolve) => { finish = resolve }))
    render(<ConsoleStatusBar live={live()} working onInterrupt={onInterrupt} onCycleMode={noop} onSendNow={noop}/>)
    const button = screen.getByRole('button', { name: '中断' })
    fireEvent.click(button)
    fireEvent.click(button)
    expect(onInterrupt).toHaveBeenCalledTimes(1)
    expect(button).toBeDisabled()
    await act(async () => finish())
    expect(button).toBeEnabled()
    onInterrupt.mockImplementationOnce(() => Promise.reject(new Error('主机连接尚未就绪')))
    await act(async () => { fireEvent.click(button) })
    expect(screen.getByRole('alert')).toHaveTextContent('主机连接尚未就绪')
    expect(onInterrupt).toHaveBeenCalledTimes(2)
  })

  it('cycles the mode through the caller and labels every mode', async () => {
    const onCycleMode = vi.fn(() => Promise.reject(new Error('')))
    const view = render(<ConsoleStatusBar live={live({ mode: 'plan' })} working={false} onInterrupt={noop} onCycleMode={onCycleMode} onSendNow={noop}/>)
    const pill = screen.getByRole('button', { name: /当前模式：计划/ })
    expect(pill).toHaveAttribute('data-mode', 'plan')
    await act(async () => { fireEvent.click(pill) })
    expect(onCycleMode).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('alert')).toHaveTextContent('切换模式没有完成，请到终端里按 Shift+Tab')
    for (const [mode, label] of Object.entries(CONSOLE_MODE_LABELS)) {
      view.rerender(<ConsoleStatusBar live={live({ mode: mode as ConsoleLive['mode'] })} working={false} onInterrupt={noop} onCycleMode={noop} onSendNow={noop}/>)
      expect(screen.getByRole('button', { name: new RegExp(`当前模式：${label}`) })).toBeInTheDocument()
    }
    view.rerender(<ConsoleStatusBar live={live({ mode: null })} working={false} onInterrupt={noop} onCycleMode={noop} onSendNow={noop}/>)
    expect(screen.queryByRole('button', { name: /当前模式/ })).toBeNull()
  })

  it('holds the finished state for a second, fades it out and then hides it', () => {
    vi.useFakeTimers()
    const view = render(<ConsoleStatusBar live={live()} working onInterrupt={noop} onCycleMode={noop} onSendNow={noop}/>)
    const root = view.container.querySelector('.console-status')!
    view.rerender(<ConsoleStatusBar live={live({ spinner: null })} working={false} onInterrupt={noop} onCycleMode={noop} onSendNow={noop}/>)
    expect(root).toHaveAttribute('data-state', 'linger')
    expect(screen.getByText('本轮已结束')).toBeInTheDocument()
    expect(screen.getByText('15 秒')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '中断' })).toBeNull()
    act(() => { vi.advanceTimersByTime(STATUS_LINGER_MS - 1) })
    expect(root).toHaveAttribute('data-state', 'linger')
    act(() => { vi.advanceTimersByTime(1) })
    expect(root).toHaveAttribute('data-state', 'fading')
    act(() => { vi.advanceTimersByTime(STATUS_FADE_MS) })
    expect(root).toHaveAttribute('data-state', 'idle')
    expect(screen.queryByText('本轮已结束')).toBeNull()
    // 新一轮开始时不带上一轮的动词。
    view.rerender(<ConsoleStatusBar live={live({ spinner: null })} working onInterrupt={noop} onCycleMode={noop} onSendNow={noop}/>)
    expect(screen.getByText('正在运行…')).toBeInTheDocument()
  })

  it('keeps each verb for at least a second and fades between them', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
    const view = render(<ConsoleStatusBar live={live()} working onInterrupt={noop} onCycleMode={noop} onSendNow={noop}/>)
    view.rerender(<ConsoleStatusBar live={live({ spinner: spinner('Herding', 16) })} working onInterrupt={noop} onCycleMode={noop} onSendNow={noop}/>)
    // 计时立刻更新，动词等满 1 秒。
    expect(screen.getByText('16 秒')).toBeInTheDocument()
    act(() => { vi.advanceTimersByTime(999) })
    expect(screen.getByText('Wibbling…')).not.toHaveAttribute('data-fading')
    act(() => { vi.advanceTimersByTime(1) })
    expect(screen.getByText('Wibbling…')).toHaveAttribute('data-fading', 'true')
    act(() => { vi.advanceTimersByTime(WORKING_STATUS_FADE_MS) })
    expect(screen.getByText('Herding…')).not.toHaveAttribute('data-fading')
  })

  it('shows the live screen only while working', () => {
    vi.useFakeTimers()
    const view = render(<ConsoleStatusBar live={live({ spinner: null })} working={false} onInterrupt={noop} onCycleMode={noop} onSendNow={noop}/>)
    expect(screen.queryByRole('button', { name: /实时画面/ })).toBeNull()
    expect(view.container.querySelector('.console-status')).toHaveAttribute('data-state', 'idle')
    view.rerender(<ConsoleStatusBar live={live()} working onInterrupt={noop} onCycleMode={noop} onSendNow={noop}/>)
    expect(screen.getByRole('button', { name: /实时画面/ })).toBeInTheDocument()
    // 一结束就收起，不等淡出。
    view.rerender(<ConsoleStatusBar live={live({ spinner: null })} working={false} onInterrupt={noop} onCycleMode={noop} onSendNow={noop}/>)
    expect(screen.queryByRole('button', { name: /实时画面/ })).toBeNull()
    act(() => { vi.advanceTimersByTime(STATUS_LINGER_MS) })
    act(() => { vi.advanceTimersByTime(STATUS_FADE_MS) })
    expect(view.container.querySelector('.console-status')).toHaveAttribute('data-state', 'idle')
  })

  it('folds the live screen into one line and expands it on this device only', () => {
    const view = render(<ConsoleStatusBar live={live()} working onInterrupt={noop} onCycleMode={noop} onSendNow={noop}/>)
    const toggle = screen.getByRole('button', { name: /实时画面/ })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(toggle).toHaveTextContent('⎿ Added 1 line')
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByLabelText('终端实时画面').textContent).toBe('● Update(calc.py)\n  ⎿  Added 1 line')
    expect(localStorage.getItem('herdrx.console.live-preview.v1')).toBe('true')
    view.rerender(<ConsoleStatusBar live={live({ preview: [], error: '这个 Pane 已不存在' })} working onInterrupt={noop} onCycleMode={noop} onSendNow={noop}/>)
    expect(screen.getByLabelText('终端实时画面')).toHaveTextContent('读不到实时画面：这个 Pane 已不存在')
    view.rerender(<ConsoleStatusBar live={live({ preview: [] })} working onInterrupt={noop} onCycleMode={noop} onSendNow={noop}/>)
    expect(screen.queryByRole('button', { name: /实时画面/ })).toBeNull()
  })

  it('shows the queued messages under the live screen and sends them now once per click', async () => {
    let finish: () => void = () => {}
    const onSendNow = vi.fn(() => new Promise<void>((resolve) => { finish = resolve }))
    const view = render(<ConsoleStatusBar live={live({ queued: ['先跑一遍测试', '跑完把失败的\n列出来'] })} working onInterrupt={noop} onCycleMode={noop} onSendNow={onSendNow}/>)
    const region = screen.getByRole('region', { name: '排队中的消息' })
    expect(within(region).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['先跑一遍测试', '跑完把失败的\n列出来'])
    expect(screen.getByRole('button', { name: /实时画面/ }).compareDocumentPosition(region) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(region.compareDocumentPosition(screen.getByText('Wibbling…')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(region).toHaveTextContent('立即发送会打断正在生成的回复；正在跑的命令不会中止，转到后台继续')
    const send = within(region).getByRole('button', { name: '立即发送：现在就发给 Claude。正在生成的回复会被打断，带上排队的消息重来；正在跑的命令不会中止，转到后台继续' })
    expect(send).toHaveAttribute('data-tooltip', '现在就发给 Claude：正在生成的回复会被打断，带上排队的消息重来；正在跑的命令不会中止，转到后台跑完再通知 Claude · Ctrl/Cmd+Enter')
    fireEvent.click(send)
    fireEvent.click(send)
    expect(onSendNow).toHaveBeenCalledTimes(1)
    expect(send).toBeDisabled()
    await act(async () => finish())
    expect(send).toBeEnabled()
    onSendNow.mockImplementationOnce(() => Promise.reject(new Error('没有确认 Ctrl+Enter 已送达，不会自动重发。请查看终端后再决定')))
    await act(async () => { fireEvent.click(send) })
    expect(screen.getByRole('alert')).toHaveTextContent('没有确认 Ctrl+Enter 已送达，不会自动重发')
    expect(onSendNow).toHaveBeenCalledTimes(2)
    // 读到排队提示、认不出是哪几条：只说在排队。
    view.rerender(<ConsoleStatusBar live={live({ queued: [] })} working onInterrupt={noop} onCycleMode={noop} onSendNow={onSendNow}/>)
    expect(within(screen.getByRole('region', { name: '排队中的消息' })).queryAllByRole('listitem')).toHaveLength(0)
    view.rerender(<ConsoleStatusBar live={live({ queued: null })} working onInterrupt={noop} onCycleMode={noop} onSendNow={onSendNow}/>)
    expect(screen.queryByRole('region', { name: '排队中的消息' })).toBeNull()
  })

  it('keeps the queue through a frame without a spinner and drops it once the hint is gone or the run ends', () => {
    const view = render(<ConsoleStatusBar live={live({ queued: ['先跑一遍测试'] })} working onInterrupt={noop} onCycleMode={noop} onSendNow={noop}/>)
    view.rerender(<ConsoleStatusBar live={live({ spinner: null, queued: null })} working onInterrupt={noop} onCycleMode={noop} onSendNow={noop}/>)
    expect(screen.getByRole('region', { name: '排队中的消息' })).toHaveTextContent('先跑一遍测试')
    view.rerender(<ConsoleStatusBar live={live({ queued: null })} working onInterrupt={noop} onCycleMode={noop} onSendNow={noop}/>)
    expect(screen.queryByRole('region', { name: '排队中的消息' })).toBeNull()
    view.rerender(<ConsoleStatusBar live={live({ queued: ['先跑一遍测试'] })} working onInterrupt={noop} onCycleMode={noop} onSendNow={noop}/>)
    expect(screen.getByRole('region', { name: '排队中的消息' })).toBeInTheDocument()
    view.rerender(<ConsoleStatusBar live={live({ spinner: null, queued: ['先跑一遍测试'] })} working={false} onInterrupt={noop} onCycleMode={noop} onSendNow={noop}/>)
    expect(screen.queryByRole('region', { name: '排队中的消息' })).toBeNull()
  })

  it('picks up a queue read without a spinner, as while Claude streams text', () => {
    const view = render(<ConsoleStatusBar live={live({ spinner: null })} working onInterrupt={noop} onCycleMode={noop} onSendNow={noop}/>)
    expect(screen.queryByRole('region', { name: '排队中的消息' })).toBeNull()
    view.rerender(<ConsoleStatusBar live={live({ spinner: null, queued: ['先跑一遍测试'] })} working onInterrupt={noop} onCycleMode={noop} onSendNow={noop}/>)
    expect(screen.getByRole('region', { name: '排队中的消息' })).toHaveTextContent('先跑一遍测试')
  })

  it('lets an empty composer send the queue now only while something is queued and nothing is locked', async () => {
    const onSendNow = vi.fn(noop)
    const ref = createRef<() => void>()
    const bar = (patch: Partial<ConsoleLive>, extra: { working?: boolean; locked?: string } = {}) => <ConsoleStatusBar live={live(patch)} working={extra.working ?? true} locked={extra.locked} onInterrupt={noop} onCycleMode={noop} onSendNow={onSendNow} sendQueuedRef={ref}/>
    const view = render(bar({ queued: ['先跑一遍测试'] }))
    expect(ref.current).toBeTypeOf('function')
    await act(async () => { ref.current?.() })
    expect(onSendNow).toHaveBeenCalledTimes(1)
    view.rerender(bar({ queued: ['先跑一遍测试'] }, { locked: '终端正弹着对话框' }))
    expect(ref.current).toBeNull()
    expect(screen.getByRole('button', { name: /^立即发送/ })).toBeDisabled()
    expect(screen.getByRole('button', { name: /^立即发送/ })).toHaveAttribute('data-tooltip', '终端正弹着对话框')
    view.rerender(bar({ queued: ['先跑一遍测试'] }))
    expect(ref.current).toBeTypeOf('function')
    view.rerender(bar({ queued: null }))
    expect(ref.current).toBeNull()
    view.rerender(bar({ spinner: null, queued: ['先跑一遍测试'] }, { working: false }))
    expect(ref.current).toBeNull()
    view.rerender(bar({ queued: ['先跑一遍测试'] }))
    expect(ref.current).toBeTypeOf('function')
    view.unmount()
    expect(ref.current).toBeNull()
    expect(onSendNow).toHaveBeenCalledTimes(1)
  })
})

describe('status formatting', () => {
  it('formats elapsed time and token counts compactly', () => {
    expect(formatConsoleElapsed(15)).toBe('15 秒')
    expect(formatConsoleElapsed(65)).toBe('1 分 05 秒')
    expect(formatConsoleElapsed(3723)).toBe('1 小时 02 分')
    expect(formatConsoleTokens(300)).toBe('300')
    expect(formatConsoleTokens(1200)).toBe('1.2k')
    expect(formatConsoleTokens(1000)).toBe('1k')
    expect(formatConsoleTokens(123_456)).toBe('123k')
    expect(formatConsoleTokens(2_500_000)).toBe('2.5M')
  })
})
