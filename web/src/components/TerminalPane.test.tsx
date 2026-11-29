import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../lib/api'
import { WorkbenchClient, type TerminalControlState } from '../lib/workbench'
import type { Pane } from '../types'
import { TerminalPane } from './TerminalPane'

const terminalHarness = vi.hoisted(() => ({ linkHandler: null as null | ((event: MouseEvent, uri: string) => void), keyHandler: null as null | ((event: KeyboardEvent) => boolean), dataHandler: null as null | ((data: string) => void), scrolls: [] as number[], fontWrites: [] as number[], instances: 0, resets: 0, writes: [] as Array<string | Uint8Array>, deferWrites: false, writeCallbacks: [] as Array<() => void>, scrollbackDuringWrite: [] as number[], disposals: 0, disposalsWhileWrites: [] as number[], focuses: 0, searches: [] as Array<{ dir: string; query: string }>, last: null as { options: { disableStdin: boolean; macOptionIsMeta?: boolean; screenReaderMode?: boolean; minimumContrastRatio?: number }, cols: number, rows: number, focus: () => void } | null }))

vi.mock('@xterm/xterm', () => {
  return {
    Terminal: class MockTerminal {
      options = { fontSize: 14, theme: {}, minimumContrastRatio: 1, disableStdin: false, macOptionIsMeta: false, macOptionClickForcesSelection: false, screenReaderMode: false, scrollback: 0 }
      constructor(init: Record<string, unknown> = {}) {
        Object.assign(this.options, init)
        terminalHarness.instances++
        terminalHarness.last = this
        let size = Number(this.options.fontSize) || 14
        let scrollback = Number(this.options.scrollback) || 0
        Object.defineProperty(this.options, 'fontSize', { get: () => size, set: (value: number) => { size = value; terminalHarness.fontWrites.push(value) } })
        Object.defineProperty(this.options, 'scrollback', {
          configurable: true,
          get: () => scrollback,
          set: (value: number) => {
            if (terminalHarness.writeCallbacks.length) terminalHarness.scrollbackDuringWrite.push(value)
            scrollback = value
          },
        })
      }
      unicode = { activeVersion: '11' }
      cols = 80
      rows = 24
      buffer = { active: { viewportY: 0, baseY: 200 } }
      selection = ''
      loadAddon() {}
      open(el: HTMLElement) {
        const textarea = document.createElement('textarea')
        textarea.className = 'xterm-helper-textarea'
        el.appendChild(textarea)
        const div = document.createElement('div')
        div.className = 'xterm'
        const rows = document.createElement('div')
        rows.className = 'xterm-rows'
        div.appendChild(rows)
        el.appendChild(div)
      }
      fit() {}
      resize(cols: number, rows: number) { this.cols = cols; this.rows = rows }
      reset() { terminalHarness.resets++ }
      write(data: string | Uint8Array, callback?: () => void) {
        terminalHarness.writes.push(data)
        if (!callback) return
        if (terminalHarness.deferWrites) terminalHarness.writeCallbacks.push(callback)
        else callback()
      }
      scrollToBottom() { this.buffer.active.viewportY = this.buffer.active.baseY }
      scrollLines(lines: number) { terminalHarness.scrolls.push(lines); this.buffer.active.viewportY = Math.max(0, Math.min(this.buffer.active.baseY, this.buffer.active.viewportY + lines)) }
      refresh() {}
      dispose() {
        terminalHarness.disposals++
        terminalHarness.disposalsWhileWrites.push(terminalHarness.writeCallbacks.length)
      }
      focus() { terminalHarness.focuses++ }
      getSelection() { return this.selection }
      hasSelection() { return Boolean(this.selection) }
      selectAll() { this.selection = 'all' }
      clearSelection() { this.selection = '' }
      attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean) { terminalHarness.keyHandler = handler }
      onData(handler: (data: string) => void) {
        terminalHarness.dataHandler = handler
        return { dispose: () => {} }
      }
    },
  }
})

vi.mock('../lib/terminalFit', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/terminalFit')>(),
  createFontMeasure: () => ({ measure: (size: number) => ({ width: size * 0.6, height: size }), dispose() {} }),
}))

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit() {}
    proposeDimensions() {
      return { cols: 80, rows: 24 }
    }
  },
}))
vi.mock('@xterm/addon-search', () => ({
  SearchAddon: class {
    handler: ((result: { resultIndex: number; resultCount: number }) => void) | null = null
    findNext(query: string) { terminalHarness.searches.push({ dir: 'next', query }); this.handler?.({ resultIndex: 0, resultCount: 3 }) }
    findPrevious(query: string) { terminalHarness.searches.push({ dir: 'prev', query }); this.handler?.({ resultIndex: 1, resultCount: 3 }) }
    onDidChangeResults(handler: (result: { resultIndex: number; resultCount: number }) => void) { this.handler = handler; return { dispose() {} } }
  },
}))
vi.mock('@xterm/addon-unicode11', () => ({ Unicode11Addon: class {} }))
vi.mock('@xterm/addon-web-links', () => ({ WebLinksAddon: class { constructor(handler: (event: MouseEvent, uri: string) => void) { terminalHarness.linkHandler = handler } } }))

const mockPane: Pane = {
  pane_id: 'p1',
  workspace_id: 'w1',
  tab_id: 't1',
  terminal_id: 'term1',
  agent_status: 'idle',
  cwd: '/home/user',
  focused: true,
  revision: 1,
  right_click_passthrough: false,
}

function enableSizing(client: WorkbenchClient) {
  let handler: ((state: TerminalControlState) => void) | undefined
  vi.spyOn(client, 'supportsTerminalControl').mockReturnValue(true)
  vi.spyOn(client, 'onTerminalControl').mockImplementation((_pane, next) => {
    handler = next
    next({ pane_id: mockPane.pane_id, state: 'available' })
    return () => { handler = undefined }
  })
  const acquire = vi.spyOn(client, 'acquireControl').mockImplementation(async (stream_id) => {
    handler?.({ pane_id: mockPane.pane_id, state: 'owned', stream_id, stream_epoch: 'e1', control_generation: 'g1' })
    return true
  })
  const release = vi.spyOn(client, 'releaseControl').mockImplementation(() => handler?.({ pane_id: mockPane.pane_id, state: 'available' }))
  return { acquire, release, state: (state: TerminalControlState) => act(() => handler?.(state)) }
}

async function chooseWindowSize() {
  fireEvent.click(screen.getByRole('button', { name: '终端工具' }))
  const acquire = await screen.findByRole('button', { name: '使用此窗口尺寸' })
  await waitFor(() => expect(acquire).toBeEnabled())
  fireEvent.click(acquire)
  await screen.findByText(/由此窗口控制/)
}

describe('TerminalPane paste interception', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    terminalHarness.resets = 0
    terminalHarness.writes = []
    terminalHarness.deferWrites = false
    terminalHarness.writeCallbacks = []
    terminalHarness.scrollbackDuringWrite = []
    terminalHarness.disposals = 0
    terminalHarness.disposalsWhileWrites = []
    terminalHarness.focuses = 0
    terminalHarness.searches = []
  })
  it('opens links only from the custom confirmation click without restarting the terminal', async () => {
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const focus = vi.fn()
    const { unmount } = render(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active onFocus={focus} theme={{}} enhancedContrast={false}/>)
    const instances = terminalHarness.instances
    act(() => terminalHarness.linkHandler!(new MouseEvent('click'), 'https://example.test/docs'))
    expect(open).not.toHaveBeenCalled()
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    act(() => terminalHarness.linkHandler!(new MouseEvent('click', { ctrlKey: true }), 'https://example.test/docs'))
    expect(open).not.toHaveBeenCalled()
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '取消' }))
    expect(open).not.toHaveBeenCalled()
    act(() => terminalHarness.linkHandler!(new MouseEvent('click', { metaKey: true }), 'https://example.test/docs'))
    const accept = within(screen.getByRole('alertdialog')).getByRole('button', { name: '打开链接' })
    fireEvent.pointerDown(accept)
    expect(focus).not.toHaveBeenCalled()
    fireEvent.click(accept)
    expect(open).toHaveBeenCalledExactlyOnceWith('https://example.test/docs', '_blank', 'noopener,noreferrer')
    expect(terminalHarness.instances).toBe(instances)
    act(() => terminalHarness.linkHandler!(new MouseEvent('click', { ctrlKey: true }), 'https://example.test/unmounted'))
    unmount()
    await act(async () => {})
    expect(open).toHaveBeenCalledTimes(1)
  })
  it('resets only the first frame in each stream and preserves queued full and delta frames before parsing finishes', async () => {
    terminalHarness.deferWrites = true
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValueOnce(7).mockResolvedValue(8)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    const acknowledge = vi.spyOn(client, 'acknowledge').mockImplementation(() => {})
    const props = { client, pane: mockPane, active: true, onFocus: () => {}, theme: {}, enhancedContrast: false }
    const { rerender } = render(<TerminalPane {...props} connectionEpoch={1}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    const full = new TextEncoder().encode('\x1b[H首帧'), repaint = new TextEncoder().encode('\x1b[H重绘'), delta = new TextEncoder().encode('\x1b[2;1H增量')
    act(() => {
      frames.mock.calls[0][1]({ streamID: 7, seq: 1n, full: true, cols: 80, rows: 24, ansi: full })
      frames.mock.calls[0][1]({ streamID: 7, seq: 2n, full: true, cols: 80, rows: 24, ansi: repaint })
      frames.mock.calls[0][1]({ streamID: 7, seq: 3n, full: false, cols: 80, rows: 24, ansi: delta })
    })
    // xterm has accepted all three writes, but none of their parse callbacks
    // has fired. Consuming the reset flag in the callback would reset all three.
    expect(terminalHarness.writes).toHaveLength(3)
    expect(terminalHarness.writes[0]).toEqual(new Uint8Array([0x1b, 0x63, ...full]))
    expect(terminalHarness.writes[1]).toBe(repaint)
    expect(terminalHarness.writes[2]).toBe(delta)
    expect(terminalHarness.resets).toBe(0)
    expect(acknowledge).not.toHaveBeenCalled()
    act(() => { for (const callback of terminalHarness.writeCallbacks.splice(0)) callback() })
    expect(acknowledge.mock.calls).toEqual([[7, 1n], [7, 2n], [7, 3n]])

    rerender(<TerminalPane {...props} connectionEpoch={2}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(2))
    act(() => frames.mock.calls[1][1]({ streamID: 8, seq: 1n, full: true, cols: 80, rows: 24, ansi: full }))
    expect(terminalHarness.writes[3]).toEqual(new Uint8Array([0x1b, 0x63, ...full]))
    expect(terminalHarness.resets).toBe(0)
  })
  it('shows a closed terminal, retries only when requested and never replays input from the closed stream', async () => {
    const client = new WorkbenchClient('hst_test')
    const open = vi.spyOn(client, 'openTerminal').mockResolvedValueOnce(7).mockResolvedValue(8)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => {})
    const input = vi.spyOn(client, 'sendInput').mockReturnValue(true)
    const call = vi.spyOn(client, 'call')
    let send: ((data: string) => void) | null = null
    render(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active onFocus={() => {}} onControlReady={(handler) => { send = handler }} theme={{}} enhancedContrast={false} toolsTarget={document.body}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    act(() => send!('sent once'))
    act(() => frames.mock.calls[0][2]!('herdr: command not found'))
    expect(screen.getByText('终端连接已关闭：herdr: command not found')).toBeVisible()
    expect(screen.queryByRole('button', { name: '聚焦终端输入', hidden: true })).not.toBeInTheDocument()
    act(() => send!('discard while closed'))
    expect(open).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: '重连终端' }))
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(2))
    expect(input.mock.calls).toEqual([[7, 'sent once']])
    expect(call).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '终端工具' }))
    expect(screen.getByRole('button', { name: '聚焦终端输入' })).toBeVisible()
    act(() => send!('new explicit input'))
    expect(input).toHaveBeenLastCalledWith(8, 'new explicit input')
  })
  it('sends no keys, text or images while the session is hibernating or waking, and says to wait', async () => {
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => {})
    const input = vi.spyOn(client, 'sendInput').mockReturnValue(true)
    const call = vi.spyOn(client, 'call').mockResolvedValue({})
    const paste = vi.spyOn(api, 'pasteImage').mockResolvedValue({ ok: true, path: '/staged/a.png', injected: true })
    let send: ((data: string) => void) | null = null
    let sendKey: ((key: string) => void) | undefined
    const props = { client, pane: mockPane, connectionEpoch: 1, active: true, onFocus: () => {}, onControlReady: (handler: ((data: string) => void) | null, key?: (key: string) => void) => { send = handler; sendKey = key }, theme: {}, enhancedContrast: false, toolsTarget: document.body }
    const view = render(<TerminalPane {...props} hibernation="hibernating"/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('status')).toHaveTextContent('正在休眠，稍等几秒')
    const typeAll = () => {
      act(() => terminalHarness.dataHandler?.('typed'))
      act(() => send!('from the dock'))
      act(() => sendKey!('shift+enter'))
    }
    typeAll()
    const pasteImage = () => {
      const pasteEvent = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(pasteEvent, 'clipboardData', { value: { items: [{ kind: 'file', type: 'image/png', getAsFile: () => new File(['png'], 'a.png', { type: 'image/png' }) }] } })
      fireEvent(document.querySelector('.terminal-host')!, pasteEvent)
    }
    pasteImage()
    expect(await screen.findByText('正在休眠，稍等几秒后再粘贴图片。')).toBeInTheDocument()
    view.rerender(<TerminalPane {...props} hibernation="waking"/>)
    expect(screen.getByRole('status')).toHaveTextContent('正在恢复，稍等几秒')
    typeAll()
    await act(async () => {})
    expect(input).not.toHaveBeenCalled()
    expect(call).not.toHaveBeenCalledWith('pane.send_keys', expect.anything())
    expect(paste).not.toHaveBeenCalled()
    // 已休眠（shell 在前台）照常能打字。
    view.rerender(<TerminalPane {...props} hibernation="hibernated"/>)
    for (const text of ['正在休眠，稍等几秒', '正在恢复，稍等几秒']) expect(screen.queryByText(text)).not.toBeInTheDocument()
    act(() => terminalHarness.dataHandler?.('ls'))
    expect(input).toHaveBeenLastCalledWith(7, 'ls')
  })

  it('sends input typed before the first open, but never replays input typed while reconnecting', async () => {
    const client = new WorkbenchClient('hst_test')
    const resolvers: Array<(id: number) => void> = []
    vi.spyOn(client, 'openTerminal').mockImplementation(() => new Promise<number>((resolve) => { resolvers.push(resolve) }))
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => {})
    const input = vi.spyOn(client, 'sendInput').mockReturnValue(true)
    let send: ((data: string) => void) | null = null
    const props = { client, pane: mockPane, active: true, onFocus: () => {}, onControlReady: (handler: ((data: string) => void) | null) => { send = handler }, theme: {}, enhancedContrast: false }
    const view = render(<TerminalPane {...props} connectionEpoch={1}/>)
    await waitFor(() => expect(resolvers).toHaveLength(1))
    // 首次打开前的输入保留原有体验：流打开后发送一次。
    act(() => send!('typed early'))
    expect(input).not.toHaveBeenCalled()
    await act(async () => { resolvers[0](7) })
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    expect(input.mock.calls).toEqual([[7, 'typed early']])
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    // 主机连接已断开但新流还没打开：旧流发送失败，同样提示且不暂存。
    input.mockReturnValueOnce(false)
    act(() => send!('typed on a dropped socket'))
    expect(screen.getByRole('alert')).toHaveTextContent('终端未连接，输入未发送')
    fireEvent.click(screen.getByRole('button', { name: '关闭终端提示' }))
    // 主机连接重建：断流期间的输入既不排队也不补发，并提示用户。
    view.rerender(<TerminalPane {...props} connectionEpoch={2}/>)
    await waitFor(() => expect(resolvers).toHaveLength(2))
    act(() => send!('typed while reconnecting'))
    expect(screen.getByRole('alert')).toHaveTextContent('终端未连接，输入未发送')
    await act(async () => { resolvers[1](8) })
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(2))
    expect(input.mock.calls).toEqual([[7, 'typed early'], [7, 'typed on a dropped socket']])
    // 流恢复后“输入未发送”提示自动消失，其他提示不受影响。
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    act(() => send!('typed after reconnect'))
    expect(input).toHaveBeenLastCalledWith(8, 'typed after reconnect')
  })
  it('keeps the INPUT_NOT_SENT cleanup from hiding other terminal notices', async () => {
    const client = new WorkbenchClient('hst_test')
    const resolvers: Array<(id: number) => void> = []
    vi.spyOn(client, 'openTerminal').mockImplementation(() => new Promise<number>((resolve) => { resolvers.push(resolve) }))
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => {})
    let sendKey: ((key: string) => void) | undefined
    const props = { client, pane: mockPane, active: true, onFocus: () => {}, onControlReady: (_send: unknown, key?: (key: string) => void) => { sendKey = key }, theme: {}, enhancedContrast: false }
    render(<TerminalPane {...props} connectionEpoch={1}/>)
    await waitFor(() => expect(sendKey).toBeDefined())
    act(() => sendKey!('shift+enter'))
    await act(async () => { resolvers[0](7) })
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('alert')).toHaveTextContent('Shift+Enter 未发送')
  })
  it('treats a different pane as a fresh first open and never sends one pane\'s queued input to another', async () => {
    const client = new WorkbenchClient('hst_test')
    const resolvers: Array<(id: number) => void> = []
    vi.spyOn(client, 'openTerminal').mockImplementation(() => new Promise<number>((resolve) => { resolvers.push(resolve) }))
    vi.spyOn(client, 'closeTerminal').mockImplementation(() => {})
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => {})
    const input = vi.spyOn(client, 'sendInput').mockReturnValue(true)
    let send: ((data: string) => void) | null = null
    const props = { client, active: true, onFocus: () => {}, onControlReady: (handler: ((data: string) => void) | null) => { send = handler }, theme: {}, enhancedContrast: false, connectionEpoch: 1 }
    const view = render(<TerminalPane {...props} pane={mockPane}/>)
    await waitFor(() => expect(resolvers).toHaveLength(1))
    act(() => send!('for p1'))
    view.rerender(<TerminalPane {...props} pane={{ ...mockPane, pane_id: 'p2' }}/>)
    await waitFor(() => expect(resolvers).toHaveLength(2))
    await act(async () => { resolvers[0](7); resolvers[1](8) })
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    expect(input).not.toHaveBeenCalled()
    // 已打开过 p2 的流，再换到 p3：仍按首开处理，暂存并在打开后发送，不提示未连接。
    view.rerender(<TerminalPane {...props} pane={{ ...mockPane, pane_id: 'p3' }}/>)
    await waitFor(() => expect(resolvers).toHaveLength(3))
    act(() => send!('for p3'))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    await act(async () => { resolvers[2](9) })
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(2))
    expect(input.mock.calls).toEqual([[9, 'for p3']])
  })
  it('passes typed input through transformInput and sends nothing when it returns an empty string', async () => {
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => {})
    const input = vi.spyOn(client, 'sendInput').mockReturnValue(true)
    // 键栏粘滞修饰键的替身：a 变成 Ctrl+A，回车改走 Herdr 按键接口（返回空串）。
    const transformInput = (data: string) => data === 'a' ? '\x01' : data === '\r' ? '' : data
    render(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active onFocus={() => {}} theme={{}} enhancedContrast={false} transformInput={transformInput}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    act(() => { terminalHarness.dataHandler!('a'); terminalHarness.dataHandler!('\r'); terminalHarness.dataHandler!('b') })
    expect(input.mock.calls).toEqual([[7, '\x01'], [7, 'b']])
  })
  it('sends keybar Herdr keys through the hardware Shift+Enter path, only on a live stream', async () => {
    const client = new WorkbenchClient('hst_test')
    let resolveOpen: (id: number) => void = () => {}
    vi.spyOn(client, 'openTerminal').mockImplementation(() => new Promise<number>((resolve) => { resolveOpen = resolve }))
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => {})
    vi.spyOn(client, 'sendInput').mockReturnValue(true)
    const call = vi.spyOn(client, 'call').mockResolvedValue({})
    let sendKey: ((key: string) => void) | undefined
    render(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active onFocus={() => {}} onControlReady={(_send, key) => { sendKey = key }} theme={{}} enhancedContrast={false}/>)
    await waitFor(() => expect(sendKey).toBeDefined())
    // 终端流还没连上：不发送，避免排到待发正文之前，并提示用户。
    act(() => sendKey!('shift+enter'))
    expect(call).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent('Shift+Enter 未发送')
    // 其他按键的提示按实际按键描述。
    act(() => sendKey!('ctrl+c'))
    expect(screen.getByRole('alert')).toHaveTextContent('Ctrl+C 未发送')
    await act(async () => { resolveOpen(7) })
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    act(() => sendKey!('shift+enter'))
    expect(call).toHaveBeenCalledWith('pane.send_keys', { pane_id: mockPane.pane_id, keys: ['shift+enter'] })
    // 流失败后同样不发送。
    act(() => frames.mock.calls[0][2]!('stream lost'))
    call.mockClear()
    act(() => sendKey!('shift+enter'))
    expect(call).not.toHaveBeenCalled()
  })
  it('keeps xterm stdin disabled in composer mode so local typing is not sent as keystrokes', async () => {
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => {})
    const input = vi.spyOn(client, 'sendInput')
    render(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active onFocus={() => {}} theme={{}} enhancedContrast={false} directInput={false}/>)
    await waitFor(() => expect(frames).toHaveBeenCalled())
    expect(terminalHarness.last?.options.disableStdin).toBe(true)
    expect(input).not.toHaveBeenCalled()
  })
  it('lets a tap on the terminal take the keyboard from the local box, except over the chat view', async () => {
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => {})
    const onDirectInput = vi.fn()
    const props = { client, pane: mockPane, connectionEpoch: 1, active: true, onFocus: () => {}, theme: {}, enhancedContrast: false, directInput: false, onDirectInput }
    const { rerender } = render(<TerminalPane {...props} viewMode="terminal"/>)
    await waitFor(() => expect(frames).toHaveBeenCalled())
    const helper = document.querySelector('.xterm-helper-textarea') as HTMLTextAreaElement
    act(() => helper.focus())
    expect(onDirectInput).toHaveBeenCalledTimes(1)
    expect(helper).toHaveFocus()
    act(() => helper.blur())
    rerender(<TerminalPane {...props} viewMode="chat" onViewModeChange={() => {}}/>)
    act(() => helper.focus())
    expect(onDirectInput).toHaveBeenCalledTimes(1)
    expect(helper).not.toHaveFocus()
  })
  it('focuses the connected terminal again when direct input is explicitly selected in the same mode', async () => {
    const client = new WorkbenchClient('hst_test')
    const open = vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const close = vi.spyOn(client, 'closeTerminal').mockImplementation(() => {})
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => {})
    const input = vi.spyOn(client, 'sendInput')
    const props = { client, pane: mockPane, connectionEpoch: 1, active: true, onFocus: () => {}, theme: {}, enhancedContrast: false, directInput: true }
    const { rerender } = render(<TerminalPane {...props} inputFocusRequest={0}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    const focus = vi.spyOn(terminalHarness.last!, 'focus')
    rerender(<TerminalPane {...props} inputFocusRequest={1}/>)
    expect(focus).toHaveBeenCalledTimes(1)
    rerender(<TerminalPane {...props} inputFocusRequest={1}/>)
    expect(focus).toHaveBeenCalledTimes(1)
    rerender(<TerminalPane {...props} inputFocusRequest={2}/>)
    expect(focus).toHaveBeenCalledTimes(2)
    expect(terminalHarness.last?.options.disableStdin).toBe(false)
    expect(open).toHaveBeenCalledTimes(1)
    expect(close).not.toHaveBeenCalled()
    expect(input).not.toHaveBeenCalled()
  })
  it('replaces history and returning live content in-band while skipping live updates during history', async () => {
    terminalHarness.deferWrites = true
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValueOnce(7).mockResolvedValue(8)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    const acknowledge = vi.spyOn(client, 'acknowledge').mockImplementation(() => {})
    const read = vi.spyOn(client, 'call').mockResolvedValue({ read: { text: 'first\nsecond\r\nthird' } })
    render(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active onFocus={() => {}} theme={{}} enhancedContrast={false} toolsTarget={document.body}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    const live = new TextEncoder().encode('\x1b[Hlive')
    act(() => frames.mock.calls[0][1]({ streamID: 7, seq: 1n, full: true, cols: 80, rows: 24, ansi: live }))
    act(() => terminalHarness.writeCallbacks.shift()!())

    fireEvent.click(screen.getByRole('button', { name: '终端工具' }))
    fireEvent.click(screen.getByRole('button', { name: '查看终端历史' }))
    await waitFor(() => expect(terminalHarness.writes).toHaveLength(2))
    expect(read).toHaveBeenCalledExactlyOnceWith('pane.read', { pane_id: 'p1', source: 'recent', format: 'ansi', lines: 1000 })
    expect(terminalHarness.writes[1]).toBe('\x1bc\x1b[?25lfirst\r\nsecond\r\nthird')
    act(() => frames.mock.calls[0][1]({ streamID: 7, seq: 2n, full: true, cols: 80, rows: 24, ansi: live }))
    expect(terminalHarness.writes).toHaveLength(2)
    expect(acknowledge).toHaveBeenLastCalledWith(7, 2n)
    act(() => terminalHarness.writeCallbacks.shift()!())

    fireEvent.click(screen.getByRole('button', { name: '返回实时' }))
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(2))
    act(() => {
      frames.mock.calls[1][1]({ streamID: 8, seq: 1n, full: true, cols: 80, rows: 24, ansi: live })
      frames.mock.calls[1][1]({ streamID: 8, seq: 2n, full: false, cols: 80, rows: 24, ansi: live })
    })
    expect(terminalHarness.writes[2]).toEqual(new Uint8Array([0x1b, 0x63, ...live]))
    expect(terminalHarness.writes[3]).toBe(live)
    expect(terminalHarness.resets).toBe(0)
    act(() => { for (const callback of terminalHarness.writeCallbacks.splice(0)) callback() })
    expect(acknowledge.mock.calls).toEqual([[7, 1n], [7, 2n], [8, 1n], [8, 2n]])
  })
  it('does not change scrollback or dispose xterm while a parser write is still queued', async () => {
    terminalHarness.deferWrites = true
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValueOnce(7).mockResolvedValue(8)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    vi.spyOn(client, 'acknowledge').mockImplementation(() => {})
    vi.spyOn(client, 'call').mockResolvedValue({ read: { text: 'history line\nnext' } })
    const { unmount } = render(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active onFocus={() => {}} theme={{}} enhancedContrast={false} toolsTarget={document.body}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    const live = new TextEncoder().encode('\x1b[Hlive')
    act(() => frames.mock.calls[0][1]({ streamID: 7, seq: 1n, full: true, cols: 80, rows: 24, ansi: live }))
    act(() => terminalHarness.writeCallbacks.shift()!())

    fireEvent.click(screen.getByRole('button', { name: '终端工具' }))
    fireEvent.click(screen.getByRole('button', { name: '查看终端历史' }))
    await waitFor(() => expect(terminalHarness.writes).toHaveLength(2))
    fireEvent.click(screen.getByRole('button', { name: '返回实时' }))
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(2))
    act(() => frames.mock.calls[1][1]({ streamID: 8, seq: 1n, full: true, cols: 80, rows: 24, ansi: live }))
    expect(terminalHarness.scrollbackDuringWrite).toEqual([])
    expect(terminalHarness.writes).toHaveLength(2)

    act(() => terminalHarness.writeCallbacks.shift()!())
    await waitFor(() => expect(terminalHarness.writes).toHaveLength(3))
    expect(terminalHarness.writes[2]).toEqual(new Uint8Array([0x1b, 0x63, ...live]))
    expect(terminalHarness.scrollbackDuringWrite).toEqual([])

    act(() => frames.mock.calls[1][1]({ streamID: 8, seq: 2n, full: false, cols: 80, rows: 24, ansi: live }))
    expect(terminalHarness.writes).toHaveLength(4)
    expect(terminalHarness.writeCallbacks.length).toBeGreaterThan(0)
    const disposalsBeforeUnmount = terminalHarness.disposals
    unmount()
    expect(terminalHarness.disposals).toBe(disposalsBeforeUnmount)
    act(() => { for (const callback of terminalHarness.writeCallbacks.splice(0)) callback() })
    expect(terminalHarness.disposals).toBe(disposalsBeforeUnmount + 1)
    expect(terminalHarness.disposalsWhileWrites.at(-1)).toBe(0)
    expect(terminalHarness.scrollbackDuringWrite).toEqual([])
  })
  it('preserves frame order across shrinking and restoring columns while a write is queued', async () => {
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    vi.spyOn(client, 'acknowledge').mockImplementation(() => {})
    render(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active onFocus={() => {}} theme={{}} enhancedContrast={false} display={{ fontSize: 14, zoom: 100, mode: 'fixed' }}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    const encode = (text: string) => new TextEncoder().encode(text)
    const visible = (data: string | Uint8Array) => {
      const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data
      const start = bytes.length >= 2 && bytes[0] === 0x1b && bytes[1] === 0x63 ? 2 : 0
      return new TextDecoder().decode(bytes.subarray(start))
    }
    terminalHarness.last!.cols = 80
    terminalHarness.last!.rows = 24
    act(() => frames.mock.calls[0][1]({ streamID: 7, seq: 1n, full: true, cols: 80, rows: 24, ansi: encode('init') }))
    terminalHarness.deferWrites = true
    terminalHarness.writes = []
    act(() => {
      frames.mock.calls[0][1]({ streamID: 7, seq: 2n, full: true, cols: 80, rows: 24, ansi: encode('pending') })
      frames.mock.calls[0][1]({ streamID: 7, seq: 3n, full: true, cols: 40, rows: 24, ansi: encode('A') })
      frames.mock.calls[0][1]({ streamID: 7, seq: 4n, full: true, cols: 80, rows: 24, ansi: encode('B') })
    })
    expect(terminalHarness.writes.map(visible)).toEqual(['pending'])
    act(() => { while (terminalHarness.writeCallbacks.length) terminalHarness.writeCallbacks.shift()!() })
    expect(terminalHarness.writes.map(visible)).toEqual(['pending', 'A', 'B'])
    expect(terminalHarness.last!.cols).toBe(80)
    expect(terminalHarness.last!.rows).toBe(24)
  })
  it('keeps more than 32 queued terminal deltas instead of dropping the oldest with ACK', async () => {
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    const acknowledge = vi.spyOn(client, 'acknowledge').mockImplementation(() => {})
    render(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active onFocus={() => {}} theme={{}} enhancedContrast={false} display={{ fontSize: 14, zoom: 100, mode: 'fixed' }}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    const encode = (text: string) => new TextEncoder().encode(text)
    const visible = (data: string | Uint8Array) => {
      const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data
      const start = bytes.length >= 2 && bytes[0] === 0x1b && bytes[1] === 0x63 ? 2 : 0
      return new TextDecoder().decode(bytes.subarray(start))
    }
    terminalHarness.last!.cols = 80
    terminalHarness.last!.rows = 24
    act(() => frames.mock.calls[0][1]({ streamID: 7, seq: 1n, full: true, cols: 80, rows: 24, ansi: encode('init') }))
    terminalHarness.deferWrites = true
    terminalHarness.writes = []
    acknowledge.mockClear()
    act(() => {
      frames.mock.calls[0][1]({ streamID: 7, seq: 2n, full: true, cols: 80, rows: 24, ansi: encode('pending') })
      for (let index = 0; index < 40; index++) {
        frames.mock.calls[0][1]({ streamID: 7, seq: BigInt(index + 3), full: false, cols: 40, rows: 24, ansi: encode(`D${index}`) })
      }
    })
    expect(terminalHarness.writes.map(visible)).toEqual(['pending'])
    expect(acknowledge).not.toHaveBeenCalled()
    act(() => { while (terminalHarness.writeCallbacks.length) terminalHarness.writeCallbacks.shift()!() })
    const labels = Array.from({ length: 40 }, (_, index) => `D${index}`)
    expect(terminalHarness.writes.map(visible)).toEqual(['pending', ...labels])
    expect(acknowledge.mock.calls.map(([, seq]) => seq)).toEqual([2n, ...labels.map((_, index) => BigInt(index + 3))])
    expect(terminalHarness.last!.cols).toBe(40)
  })
  it('does not drop a queued history snapshot when many local resizes arrive during a pending write', async () => {
    let width = 479
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600)
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    vi.spyOn(client, 'acknowledge').mockImplementation(() => {})
    const read = vi.spyOn(client, 'call').mockResolvedValue({ read: { text: 'history-keep' } })
    const props = { client, pane: mockPane, connectionEpoch: 1, active: true, onFocus: () => {}, theme: {}, enhancedContrast: false, toolsTarget: document.body, display: { fontSize: 14, zoom: 100, mode: 'fixed' as const } }
    const { rerender } = render(<TerminalPane {...props} layoutVersion={0}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    const encode = (text: string) => new TextEncoder().encode(text)
    const visible = (data: string | Uint8Array) => {
      const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data
      const start = bytes.length >= 2 && bytes[0] === 0x1b && bytes[1] === 0x63 ? 2 : 0
      return new TextDecoder().decode(bytes.subarray(start))
    }
    terminalHarness.last!.cols = 80
    terminalHarness.last!.rows = 24
    act(() => frames.mock.calls[0][1]({ streamID: 7, seq: 1n, full: true, cols: 80, rows: 24, ansi: encode('init') }))
    terminalHarness.deferWrites = true
    terminalHarness.writes = []
    act(() => frames.mock.calls[0][1]({ streamID: 7, seq: 2n, full: true, cols: 80, rows: 24, ansi: encode('pending') }))
    fireEvent.click(screen.getByRole('button', { name: '终端工具' }))
    fireEvent.click(screen.getByRole('button', { name: '查看终端历史' }))
    await waitFor(() => expect(read).toHaveBeenCalled())
    expect(terminalHarness.writes.map(visible)).toEqual(['pending'])
    for (let index = 0; index < 40; index++) {
      width = 320 + index
      rerender(<TerminalPane {...props} layoutVersion={index + 1}/>)
    }
    act(() => { while (terminalHarness.writeCallbacks.length) terminalHarness.writeCallbacks.shift()!() })
    expect(terminalHarness.writes.map(visible).some((text) => text.includes('history-keep'))).toBe(true)
    expect(screen.getByRole('button', { name: '返回实时' })).toBeVisible()
    expect(screen.getByRole('toolbar', { name: '终端历史导航' })).toBeVisible()
  })
  it('keeps the current frame when the viewport returns to its grid before a pending write completes', async () => {
    let width = 673
    let height = 337
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => height)
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    vi.spyOn(client, 'acknowledge').mockImplementation(() => {})
    const props = { client, pane: mockPane, connectionEpoch: 1, active: true, onFocus: () => {}, theme: {}, enhancedContrast: false, display: { fontSize: 14, zoom: 100, mode: 'fixed' as const } }
    const { rerender } = render(<TerminalPane {...props} layoutVersion={0}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    expect(terminalHarness.last!.cols).toBe(80)
    expect(terminalHarness.last!.rows).toBe(24)
    const encode = (text: string) => new TextEncoder().encode(text)
    act(() => frames.mock.calls[0][1]({ streamID: 7, seq: 1n, full: true, cols: 80, rows: 24, ansi: encode('init') }))
    terminalHarness.deferWrites = true
    terminalHarness.writes = []
    act(() => frames.mock.calls[0][1]({ streamID: 7, seq: 2n, full: false, cols: 80, rows: 24, ansi: encode('pending') }))
    width = 337
    rerender(<TerminalPane {...props} layoutVersion={1}/>)
    expect(terminalHarness.last!.cols).toBe(80)
    width = 673
    rerender(<TerminalPane {...props} layoutVersion={2}/>)
    act(() => { while (terminalHarness.writeCallbacks.length) terminalHarness.writeCallbacks.shift()!() })
    expect(terminalHarness.last!.cols).toBe(80)
    expect(terminalHarness.last!.rows).toBe(24)
  })
  it('rejects deltas and invalid full frames until a valid full frame initializes this stream', async () => {
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => {})
    const ack = vi.spyOn(client, 'acknowledge').mockImplementation(() => {})
    render(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active onFocus={() => {}} theme={{}} enhancedContrast={false}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    const emit = (seq: bigint, full: boolean, cols: number) => act(() => frames.mock.calls[0][1]({ streamID: 7, seq, full, cols, rows: 24, ansi: new TextEncoder().encode(`frame-${seq}`) }))
    emit(1n, false, 80)
    emit(2n, true, 0)
    expect(terminalHarness.writes).toHaveLength(0)
    expect(ack).toHaveBeenCalledTimes(2)
    emit(3n, true, 80)
    expect(terminalHarness.writes).toHaveLength(1)
    emit(4n, false, 80)
    expect(terminalHarness.writes).toHaveLength(2)
  })

  it('waits for an authoritative controlled frame before changing the live terminal grid', async () => {
    let width = 673
    let height = 337
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => height)
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    enableSizing(client)
    const resize = vi.spyOn(client, 'resize').mockImplementation(() => {})
    vi.spyOn(client, 'acknowledge').mockImplementation(() => {})
    const props = { client, pane: mockPane, connectionEpoch: 1, active: true, onFocus: () => {}, theme: {}, enhancedContrast: false, toolsTarget: document.body, display: { fontSize: 14, zoom: 100, mode: 'fixed' as const } }
    const { rerender } = render(<TerminalPane {...props} layoutVersion={0}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    const emit = (seq: bigint, cols: number, rows: number) => act(() => frames.mock.calls[0][1]({ streamID: 7, seq, full: true, cols, rows, ansi: new TextEncoder().encode('authoritative frame') }))
    emit(1n, 80, 24)
    await chooseWindowSize()
    width = 337
    height = 169
    rerender(<TerminalPane {...props} layoutVersion={1}/>)
    // Changing only the local viewport must not truncate the existing frame
    // while the remote resize request is still waiting for its response.
    expect([terminalHarness.last!.cols, terminalHarness.last!.rows]).toEqual([80, 24])
    await waitFor(() => expect(resize).toHaveBeenLastCalledWith(7, 40, 12))
    emit(2n, 40, 12)
    expect([terminalHarness.last!.cols, terminalHarness.last!.rows]).toEqual([40, 12])
    width = 673
    height = 337
    rerender(<TerminalPane {...props} layoutVersion={2}/>)
    expect([terminalHarness.last!.cols, terminalHarness.last!.rows]).toEqual([40, 12])
    await waitFor(() => expect(resize).toHaveBeenLastCalledWith(7, 80, 24))
    emit(3n, 80, 24)
    expect([terminalHarness.last!.cols, terminalHarness.last!.rows]).toEqual([80, 24])
  })
  it('routes fullscreen application wheel through Herdr without freezing a snapshot or guessing input bytes', async () => {
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    const call = vi.spyOn(client, 'call').mockResolvedValue({ ok: true })
    const input = vi.spyOn(client, 'sendInput')
    render(<TerminalPane client={client} pane={{ ...mockPane, scroll: { max_offset_from_bottom: 0, offset_from_bottom: 0, viewport_rows: 40 } }} connectionEpoch={1} active onFocus={() => {}} theme={{}} enhancedContrast={false}/>)
    await waitFor(() => expect(frames).toHaveBeenCalled())
    fireEvent.wheel(document.querySelector('.terminal-viewport')!, { deltaY: -48, cancelable: true })
    await waitFor(() => expect(call).toHaveBeenCalledWith('terminal.scroll', { stream_id: 7, lines: -3, column: 0, row: 0 }))
    expect(call).toHaveBeenCalledTimes(1)
    expect(input).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: '返回实时' })).not.toBeInTheDocument()
  })
  it('pipelines continuous wheel frames with bounded requests and drops stale queued motion', async () => {
    let flush: FrameRequestCallback = () => {}
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => { flush = callback; return 1 })
    let now = 0
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    const replies: Array<() => void> = []
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    const call = vi.spyOn(client, 'call').mockImplementation(() => new Promise((resolve) => replies.push(() => resolve({ ok: true }))))
    render(<TerminalPane client={client} pane={{ ...mockPane, scroll: { max_offset_from_bottom: 0, offset_from_bottom: 0, viewport_rows: 40 } }} connectionEpoch={1} active onFocus={() => {}} theme={{}} enhancedContrast={false}/>)
    await waitFor(() => expect(frames).toHaveBeenCalled())
    const wheel = (delta: number) => {
      now += 16
      fireEvent.wheel(document.querySelector('.terminal-viewport')!, { deltaY: delta, cancelable: true })
      act(() => flush(now))
    }
    for (let i = 0; i < 10; i++) wheel(-48)
    expect(call).toHaveBeenCalledTimes(8) // Eight gestures proceeded without a single reply.
    await act(async () => replies[0]())
    expect(call).toHaveBeenCalledTimes(9)
    expect(call.mock.calls[8][1]).toMatchObject({ lines: -6 })
    wheel(-48)
    wheel(48) // Reverse direction; discard the older unsent upward movement.
    await act(async () => replies[1]())
    expect(call.mock.calls[9][1]).toMatchObject({ lines: 3 })
    wheel(-48)
    now += 121
    await act(async () => replies[2]())
    expect(call).toHaveBeenCalledTimes(10) // No delayed tail after the user stopped.
  })
  it('does not transfer queued motion or late replies to a reconnected terminal', async () => {
    let flush: FrameRequestCallback = () => {}
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => { flush = callback; return 1 })
    const replies: Array<() => void> = []
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValueOnce(7).mockResolvedValue(8)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    const call = vi.spyOn(client, 'call').mockImplementation(() => new Promise((resolve) => replies.push(() => resolve({ ok: true }))))
    const props = { client, pane: { ...mockPane, scroll: { max_offset_from_bottom: 0, offset_from_bottom: 0, viewport_rows: 40 } }, active: true, onFocus: () => {}, theme: {}, enhancedContrast: false }
    const { rerender } = render(<TerminalPane {...props} connectionEpoch={1}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    const wheel = () => {
      fireEvent.wheel(document.querySelector('.terminal-viewport')!, { deltaY: -48, cancelable: true })
      act(() => flush(performance.now()))
    }
    for (let i = 0; i < 9; i++) wheel()
    expect(call).toHaveBeenCalledTimes(8)
    rerender(<TerminalPane {...props} connectionEpoch={2}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(2))
    wheel()
    expect(call.mock.calls[8][1]).toMatchObject({ stream_id: 8, lines: -3 })
    await act(async () => { for (const reply of replies.slice(0, 8)) reply() })
    expect(call).toHaveBeenCalledTimes(9)
  })
  it('starts a fresh wheel queue when a reconnected WebSocket reuses the same stream ID', async () => {
    let flush: FrameRequestCallback = () => {}
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => { flush = callback; return 1 })
    vi.spyOn(performance, 'now').mockReturnValue(0)
    const replies: Array<{ resolve: () => void; reject: () => void }> = []
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    const call = vi.spyOn(client, 'call').mockImplementation(() => new Promise((resolve, reject) => replies.push({ resolve: () => resolve({ ok: true }), reject: () => reject(new Error('old connection closed')) })))
    const props = { client, pane: { ...mockPane, scroll: { max_offset_from_bottom: 0, offset_from_bottom: 0, viewport_rows: 40 } }, active: true, onFocus: () => {}, theme: {}, enhancedContrast: false }
    const { rerender } = render(<TerminalPane {...props} connectionEpoch={1}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    const wheel = () => {
      fireEvent.wheel(document.querySelector('.terminal-viewport')!, { deltaY: -48, cancelable: true })
      act(() => flush(0))
    }
    for (let i = 0; i < 9; i++) wheel()
    expect(call).toHaveBeenCalledTimes(8)

    rerender(<TerminalPane {...props} connectionEpoch={2}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(2))
    wheel()
    expect(call).toHaveBeenCalledTimes(9) // Old in-flight requests cannot stall the new connection.
    expect(call.mock.calls[8][1]).toMatchObject({ stream_id: 7, lines: -3 })
    for (let i = 0; i < 8; i++) wheel()
    expect(call).toHaveBeenCalledTimes(16) // Eight new requests plus one queued gesture.

    await act(async () => {
      for (const [index, reply] of replies.slice(0, 8).entries()) {
        if (index % 2) reply.reject()
        else reply.resolve()
      }
    })
    expect(call).toHaveBeenCalledTimes(16)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    await act(async () => replies[8].resolve())
    expect(call).toHaveBeenCalledTimes(17)
    expect(call.mock.calls[16][1]).toMatchObject({ stream_id: 7, lines: -3 })
  })
  it('changes font and zoom without sending remote resize/input or reopening the observation stream', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(390)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600)
    const client = new WorkbenchClient('hst_test')
    const open = vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const close = vi.spyOn(client, 'closeTerminal')
    const resize = vi.spyOn(client, 'resize')
    const input = vi.spyOn(client, 'sendInput')
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    const props = { client, pane: mockPane, connectionEpoch: 1, active: true, sourceCols: 150, sourceRows: 40, onFocus: () => {}, theme: {}, enhancedContrast: false }
    terminalHarness.instances = 0
    const { rerender } = render(<TerminalPane {...props}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    terminalHarness.fontWrites = []
    rerender(<TerminalPane {...props} display={{ fontSize: 20, zoom: 150, mode: 'fixed' }}/>)
    expect(terminalHarness.fontWrites).toEqual([30])
    rerender(<TerminalPane {...props} display={{ fontSize: 20, zoom: 100, mode: 'fit' }}/>)
    expect(terminalHarness.fontWrites.at(-1)).toBeLessThan(5)
    expect(open).toHaveBeenCalledExactlyOnceWith(mockPane.pane_id, 150, 40)
    expect(close).not.toHaveBeenCalled()
    expect(resize).not.toHaveBeenCalled()
    expect(input).not.toHaveBeenCalled()
    expect(terminalHarness.instances).toBe(1)
  })
  it('applies only the final font on sidebar changes without reopening the terminal', async () => {
    let width = 900
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600)
    const client = new WorkbenchClient('hst_test')
    const open = vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    const props = { client, pane: mockPane, connectionEpoch: 1, active: true, sourceCols: 150, sourceRows: 40, onFocus: () => {}, theme: {}, enhancedContrast: false, display: { fontSize: 14, zoom: 100, mode: 'fit' as const } }
    terminalHarness.instances = 0
    const { rerender } = render(<TerminalPane {...props} layoutVersion={0}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    terminalHarness.fontWrites = []
    width = 1080
    rerender(<TerminalPane {...props} layoutVersion={1}/>)
    expect(terminalHarness.fontWrites).toHaveLength(1)
    expect(terminalHarness.fontWrites[0]).toBeCloseTo(12, 1)
    expect(open).toHaveBeenCalledTimes(1)
    expect(terminalHarness.instances).toBe(1)
  })
  it('reflows a 295-column pane at readable font size and resizes without reopening on rotation or font changes', async () => {
    let width = 479, height = 600
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => height)
    const client = new WorkbenchClient('hst_test')
    const open = vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const sizing = enableSizing(client)
    const resize = vi.spyOn(client, 'resize').mockImplementation(() => {})
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => {})
    const font = vi.fn()
    const props = { client, pane: mockPane, connectionEpoch: 1, active: true, sourceCols: 295, sourceRows: 40, onFocus: () => {}, onFontSizeChange: font, theme: {}, enhancedContrast: false, toolsTarget: document.body }
    const { rerender, unmount } = render(<TerminalPane {...props} display={{ mode: 'fixed', fontSize: 14, zoom: 100 }}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    expect(open).toHaveBeenCalledExactlyOnceWith('p1', 295, 40)
    expect(sizing.acquire).not.toHaveBeenCalled()
    await chooseWindowSize()
    expect(sizing.acquire).toHaveBeenCalledWith(7, 56, 42, false)
    expect(font).toHaveBeenLastCalledWith(14)
    width = 320; height = 300
    rerender(<TerminalPane {...props} layoutVersion={1} display={{ mode: 'fixed', fontSize: 14, zoom: 100 }}/>)
    await waitFor(() => expect(resize).toHaveBeenLastCalledWith(7, 37, 21))
    expect(font).toHaveBeenLastCalledWith(14)
    rerender(<TerminalPane {...props} sourceCols={37} sourceRows={21} display={{ mode: 'fixed', fontSize: 18, zoom: 100 }}/>)
    await waitFor(() => expect(resize).toHaveBeenLastCalledWith(7, 29, 16))
    expect(open).toHaveBeenCalledTimes(1)
    expect(font).toHaveBeenLastCalledWith(18)
    unmount()
  })

  it('requires a custom confirmation for a known-site handoff and ignores cancellation', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(680)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(360)
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => {})
    const sizing = enableSizing(client)
    render(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active onFocus={() => {}} theme={{}} enhancedContrast={false} toolsTarget={document.body}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    sizing.state({ pane_id: 'p1', state: 'other' })
    fireEvent.click(screen.getByRole('button', { name: '终端工具' }))
    fireEvent.click(screen.getByRole('button', { name: '转到此窗口控制' }))
    expect(sizing.acquire).not.toHaveBeenCalled()
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '取消' }))
    expect(sizing.acquire).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '转到此窗口控制' }))
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '转到此窗口控制' }))
    await waitFor(() => expect(sizing.acquire).toHaveBeenCalledWith(7, expect.any(Number), expect.any(Number), true))
    expect(screen.getByRole('button', { name: '释放尺寸控制' })).toBeVisible()
  })

  it('keeps a visible desktop pane controlled across focus changes and releases on chat', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(680)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(360)
    const client = new WorkbenchClient('hst_test')
    const open = vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => {})
    const sizing = enableSizing(client)
    const props = { client, pane: mockPane, connectionEpoch: 1, active: true, onFocus: () => {}, theme: {}, enhancedContrast: false, toolsTarget: document.body }
    const { rerender } = render(<TerminalPane {...props}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    await chooseWindowSize()
    sizing.release.mockClear()
    rerender(<TerminalPane {...props} active={false}/>)
    expect(sizing.release).not.toHaveBeenCalled()
    rerender(<TerminalPane {...props}/>)
    expect(sizing.acquire).toHaveBeenCalledTimes(1)
    sizing.release.mockClear()
    rerender(<TerminalPane {...props} viewMode="chat"/>)
    expect(sizing.release).toHaveBeenCalledWith(7)
    rerender(<TerminalPane {...props}/>)
    expect(sizing.acquire).toHaveBeenCalledTimes(1)
    expect(open).toHaveBeenCalledTimes(1)
  })

  it('retains independent control and resize for two visible desktop panes after focus changes', async () => {
    let width = 680
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(360)
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'supportsTerminalControl').mockReturnValue(true)
    vi.spyOn(client, 'openTerminal').mockImplementation(async (pane) => pane === 'p1' ? 7 : 8)
    vi.spyOn(client, 'onTerminal').mockReturnValue(() => {})
    const handlers = new Map<string, (state: TerminalControlState) => void>()
    vi.spyOn(client, 'onTerminalControl').mockImplementation((paneID, handler) => { handlers.set(paneID, handler); return () => { handlers.delete(paneID) } })
    const acquire = vi.spyOn(client, 'acquireControl').mockImplementation(async (stream_id) => { const pane_id = stream_id === 7 ? 'p1' : 'p2'; handlers.get(pane_id)?.({ pane_id, state: 'owned', stream_id }); return true })
    const release = vi.spyOn(client, 'releaseControl').mockImplementation(() => {})
    const resize = vi.spyOn(client, 'resize').mockImplementation(() => {})
    const props = { client, connectionEpoch: 1, onFocus: () => {}, theme: {}, enhancedContrast: false }
    const tools = [document.createElement('span'), document.createElement('span')]
    document.body.append(...tools)
    const panes = (secondActive: boolean, layoutVersion = 0) => <><TerminalPane {...props} pane={mockPane} toolsTarget={tools[0]} active={!secondActive} layoutVersion={layoutVersion}/><TerminalPane {...props} pane={{ ...mockPane, pane_id: 'p2', terminal_id: 'term2' }} toolsTarget={tools[1]} active={secondActive} layoutVersion={layoutVersion}/></>
    const { rerender } = render(panes(false))
    const sections = document.querySelectorAll('.terminal-pane')
    for (const [index, section] of [...sections].entries()) {
      fireEvent.click(within(tools[index]).getByRole('button', { name: '终端工具' }))
      const action = within(section as HTMLElement).getByRole('button', { name: '使用此窗口尺寸' })
      await waitFor(() => expect(action).toBeEnabled())
      fireEvent.click(action)
    }
    await waitFor(() => expect(acquire).toHaveBeenCalledTimes(2))
    rerender(panes(true))
    expect(release).not.toHaveBeenCalled()
    expect(screen.getAllByRole('button', { name: '释放尺寸控制' })).toHaveLength(2)
    width = 420
    rerender(panes(true, 1))
    await waitFor(() => expect(resize).toHaveBeenCalledWith(7, expect.any(Number), expect.any(Number)))
    expect(resize).toHaveBeenCalledWith(8, expect.any(Number), expect.any(Number))
    tools.forEach((target) => target.remove())
  })

  it('keeps an externally blocked controller retryable and never acquires a zero-sized viewport', async () => {
    let width = 0
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(360)
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => {})
    const sizing = enableSizing(client)
    render(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active onFocus={() => {}} theme={{}} enhancedContrast={false} toolsTarget={document.body}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    sizing.state({ pane_id: 'p1', state: 'blocked', reason: '请先在对应客户端释放尺寸控制。' })
    fireEvent.click(screen.getByRole('button', { name: '终端工具' }))
    const button = screen.getByRole('button', { name: '使用此窗口尺寸' })
    expect(button).toBeEnabled()
    fireEvent.click(button)
    expect(sizing.acquire).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent('窗口尺寸尚未就绪')
    width = 680
    fireEvent.click(button)
    await waitFor(() => expect(sizing.acquire).toHaveBeenCalledWith(7, expect.any(Number), expect.any(Number), false))
  })

  it('preserves observation and input against an old service without offering size control', async () => {
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const acquire = vi.spyOn(client, 'acquireControl')
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => {})
    render(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active onFocus={() => {}} theme={{}} enhancedContrast={false} toolsTarget={document.body}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole('button', { name: '终端工具' }))
    expect(screen.getByText(/当前工作台不支持尺寸控制/)).toBeVisible()
    expect(screen.queryByRole('button', { name: '使用此窗口尺寸' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '聚焦终端输入' })).toBeEnabled()
    expect(acquire).not.toHaveBeenCalled()
  })

  it('follows observed frame cols/rows without reopening or resizing the remote PTY', async () => {
    const client = new WorkbenchClient('hst_test')
    const open = vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const close = vi.spyOn(client, 'closeTerminal')
    const resize = vi.spyOn(client, 'resize')
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    const props = { client, pane: mockPane, connectionEpoch: 1, active: true, sourceCols: 295, sourceRows: 40, onFocus: () => {}, theme: {}, enhancedContrast: false, display: { fontSize: 14, zoom: 100, mode: 'fixed' as const } }
    const { rerender } = render(<TerminalPane {...props}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    expect(open).toHaveBeenCalledExactlyOnceWith(mockPane.pane_id, 295, 40)
    act(() => frames.mock.calls[0][1]({ streamID: 7, seq: 1n, full: true, cols: 80, rows: 24, ansi: new Uint8Array([0x1b, 0x48]) }))
    expect(terminalHarness.last?.cols).toBe(80)
    expect(terminalHarness.last?.rows).toBe(24)
    rerender(<TerminalPane {...props} sourceCols={147} sourceRows={79} layoutVersion={1}/>)
    expect(open).toHaveBeenCalledTimes(1)
    expect(terminalHarness.last?.cols).toBe(80)
    expect(terminalHarness.last?.rows).toBe(24)
    act(() => frames.mock.calls[0][1]({ streamID: 7, seq: 2n, full: true, cols: 295, rows: 38, ansi: new Uint8Array([0x1b, 0x48]) }))
    expect(terminalHarness.last?.cols).toBe(295)
    expect(terminalHarness.last?.rows).toBe(38)
    expect(resize).not.toHaveBeenCalled()
    expect(close).not.toHaveBeenCalled()
    expect(frames).toHaveBeenCalledTimes(1)
  })

  it('sends Shift+Enter through pane.send_keys without submitting or duplicating keyup', async () => {
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const input = vi.spyOn(client, 'sendInput').mockReturnValue(true)
    const call = vi.spyOn(client, 'call').mockResolvedValue({})
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    render(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active onFocus={() => {}} theme={{}} enhancedContrast={false}/>)
    await waitFor(() => expect(frames).toHaveBeenCalled())
    const event = new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, cancelable: true })
    expect(terminalHarness.keyHandler!(event)).toBe(false)
    expect(event.defaultPrevented).toBe(true)
    terminalHarness.keyHandler!(new KeyboardEvent('keyup', { key: 'Enter', shiftKey: true }))
    expect(call).toHaveBeenCalledExactlyOnceWith('pane.send_keys', { pane_id: 'p1', keys: ['shift+enter'] })
    expect(input).not.toHaveBeenCalled()
    expect(terminalHarness.keyHandler!(new KeyboardEvent('keydown', { key: 'Enter' }))).toBe(true)
    expect(terminalHarness.keyHandler!(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, isComposing: true }))).toBe(true)
    for (const key of ['+', '=', '-', '0']) {
      const zoom = new KeyboardEvent('keydown', { key, ctrlKey: true, cancelable: true })
      expect(terminalHarness.keyHandler!(zoom)).toBe(false)
      expect(zoom.defaultPrevented).toBe(false)
    }
  })

  it('focuses the terminal when it becomes the active pane unless a local field has focus', async () => {
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    const props = { client, pane: mockPane, connectionEpoch: 1, onFocus: () => {}, theme: {}, enhancedContrast: false, directInput: true }
    const { rerender } = render(<TerminalPane {...props} active={false}/>)
    await waitFor(() => expect(frames).toHaveBeenCalled())
    const focusedOnMount = terminalHarness.focuses
    rerender(<TerminalPane {...props} active/>)
    expect(terminalHarness.focuses).toBe(focusedOnMount + 1)
    const composer = document.createElement('textarea')
    composer.className = 'composer-input'
    document.body.append(composer)
    composer.focus()
    rerender(<TerminalPane {...props} active={false}/>)
    rerender(<TerminalPane {...props} active/>)
    expect(terminalHarness.focuses).toBe(focusedOnMount + 1)
    composer.remove()
  })

  it('opens search from Ctrl+Shift+F, loads history, and reports match index', async () => {
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    const read = vi.spyOn(client, 'call').mockResolvedValue({ read: { text: 'needle-1\nneedle-2\nneedle-3' } })
    render(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active onFocus={() => {}} theme={{}} enhancedContrast={false}/>)
    await waitFor(() => expect(frames).toHaveBeenCalled())
    const shortcut = new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, shiftKey: true, cancelable: true })
    expect(terminalHarness.keyHandler!(shortcut)).toBe(false)
    await waitFor(() => expect(read).toHaveBeenCalledWith('pane.read', { pane_id: 'p1', source: 'recent', format: 'ansi', lines: 1000 }))
    const box = screen.getByRole('textbox', { name: '搜索内容' })
    fireEvent.change(box, { target: { value: 'needle' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(terminalHarness.searches).toEqual([{ dir: 'next', query: 'needle' }])
    expect(screen.getByText('第 1/3 个')).toBeInTheDocument()
    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true })
    expect(terminalHarness.searches[1]).toEqual({ dir: 'prev', query: 'needle' })
    expect(screen.getByText('第 2/3 个')).toBeInTheDocument()
  })

  it('routes mouse wheel to Herdr history while keeping browser zoom untouched', async () => {
    terminalHarness.scrolls = []
    const client = new WorkbenchClient('hst_test')
    const open = vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    const read = vi.spyOn(client, 'call').mockResolvedValue({ read: { text: 'history\r\ncurrent' } })
    render(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active onFocus={() => {}} theme={{}} enhancedContrast={false}/>)
    await waitFor(() => expect(frames).toHaveBeenCalled())
    const host = document.querySelector('.terminal-host')!
    expect(fireEvent.wheel(host, { deltaY: -48, cancelable: true })).toBe(false)
    await waitFor(() => expect(terminalHarness.scrolls).toEqual([-3]))
    expect(read).toHaveBeenCalledWith('pane.read', { pane_id: 'p1', source: 'recent', format: 'ansi', lines: 1000 })
    expect(fireEvent.wheel(host, { deltaY: 2, deltaMode: 1, cancelable: true })).toBe(false)
    await waitFor(() => expect(terminalHarness.scrolls).toEqual([-3, 2]))
    expect(fireEvent.wheel(host, { deltaY: 48, ctrlKey: true, cancelable: true })).toBe(true)
    expect(read).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: '返回实时' }))
    await waitFor(() => expect(open).toHaveBeenCalledTimes(2))
  })

  it('pans clipped xterm content before sending wheel to history or a fullscreen app', async () => {
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    const call = vi.spyOn(client, 'call')
    render(<TerminalPane client={client} pane={{ ...mockPane, scroll: { max_offset_from_bottom: 0, offset_from_bottom: 0, viewport_rows: 38 } }} connectionEpoch={1} active onFocus={() => {}} theme={{}} enhancedContrast={false} display={{ fontSize: 14, zoom: 100, mode: 'fixed' }}/>)
    await waitFor(() => expect(frames).toHaveBeenCalled())
    const viewport = document.querySelector('.terminal-viewport') as HTMLElement
    const host = document.querySelector('.terminal-host') as HTMLElement
    const screen = document.createElement('div')
    screen.className = 'xterm-screen'
    host.appendChild(screen)
    Object.defineProperty(viewport, 'scrollTop', { configurable: true, value: 254 })
    Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 389 })
    Object.defineProperty(viewport, 'scrollHeight', { configurable: true, value: 646 })
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue({ top: 254, bottom: 643, left: 0, right: 800, width: 800, height: 389, x: 0, y: 254, toJSON() { return {} } })
    vi.spyOn(screen, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 640, left: 0, right: 800, width: 800, height: 640, x: 0, y: 0, toJSON() { return {} } })
    vi.spyOn(screen, 'getClientRects').mockReturnValue([{ top: 0, bottom: 640, left: 0, right: 800, width: 800, height: 640, x: 0, y: 0, toJSON() { return {} } }] as unknown as DOMRectList)
    expect(fireEvent.wheel(host, { deltaY: -3000, cancelable: true })).toBe(true)
    expect(call).not.toHaveBeenCalled()
  })

  it('ignores plain text paste and does not call pasteImage', () => {
    const pasteSpy = vi.spyOn(api, 'pasteImage').mockResolvedValue({ ok: true, path: '/test.png', injected: true })
    const client = new WorkbenchClient('hst_test')
    render(
      <TerminalPane
        client={client}
        pane={mockPane}
        connectionEpoch={1}
        active={true}
        onFocus={() => {}}
        theme={{}}
        enhancedContrast={false}
      />
    )

    const host = document.querySelector('.terminal-host')!
    const clipboardData = {
      items: [
        {
          kind: 'string',
          type: 'text/plain',
          getAsFile: () => null,
        },
      ],
    }
    const pasteEvent = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(pasteEvent, 'clipboardData', { value: clipboardData })

    fireEvent(host, pasteEvent)
    expect(pasteSpy).not.toHaveBeenCalled()
  })

  it('intercepts image paste and calls api.pasteImage', async () => {
    const pasteSpy = vi.spyOn(api, 'pasteImage').mockResolvedValue({ ok: true, path: '/staged/img_123.png', injected: true })
    const client = new WorkbenchClient('hst_test')
    render(
      <TerminalPane
        client={client}
        pane={mockPane}
        connectionEpoch={1}
        active={true}
        onFocus={() => {}}
        theme={{}}
        enhancedContrast={false}
      />
    )

    const host = document.querySelector('.terminal-host')!
    const mockFile = new File(['fake-png-data'], 'screenshot.png', { type: 'image/png' })
    const clipboardData = {
      items: [
        {
          kind: 'file',
          type: 'image/png',
          getAsFile: () => mockFile,
        },
      ],
    }
    const pasteEvent = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(pasteEvent, 'clipboardData', { value: clipboardData })

    fireEvent(host, pasteEvent)
    expect(pasteEvent.defaultPrevented).toBe(true)
    await waitFor(() => expect(pasteSpy).toHaveBeenCalledWith('hst_test', 'p1', mockFile, true))
    expect(pasteSpy).toHaveBeenCalledTimes(1)
  })

  it('rejects oversize images above 20MB', async () => {
    const pasteSpy = vi.spyOn(api, 'pasteImage')
    const client = new WorkbenchClient('hst_test')
    render(
      <TerminalPane
        client={client}
        pane={mockPane}
        connectionEpoch={1}
        active={true}
        onFocus={() => {}}
        theme={{}}
        enhancedContrast={false}
      />
    )

    const host = document.querySelector('.terminal-host')!
    const bigFile = new File(['x'], 'big.png', { type: 'image/png' })
    Object.defineProperty(bigFile, 'size', { value: 21 * 1024 * 1024 })

    const clipboardData = {
      items: [
        {
          kind: 'file',
          type: 'image/png',
          getAsFile: () => bigFile,
        },
      ],
    }
    const pasteEvent = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(pasteEvent, 'clipboardData', { value: clipboardData })

    fireEvent(host, pasteEvent)
    expect(pasteEvent.defaultPrevented).toBe(true)
    expect(pasteSpy).not.toHaveBeenCalled()
    expect(await screen.findByRole('alert', { name: '图片粘贴提示' })).toHaveTextContent('图片大小超过 20MB 限制')
  })

  it('routes paste to the targeted pane even when a different pane is active', async () => {
    const pasteSpy = vi.spyOn(api, 'pasteImage').mockResolvedValue({ ok: true, path: '/staged/image.png', injected: true })
    const client = new WorkbenchClient('hst_test')
    render(<>
      <TerminalPane client={client} pane={mockPane} connectionEpoch={1} active onFocus={() => {}} theme={{}} enhancedContrast={false}/>
      <TerminalPane client={client} pane={{ ...mockPane, pane_id: 'w1:p2' }} connectionEpoch={1} active={false} onFocus={() => {}} theme={{}} enhancedContrast={false}/>
    </>)
    const file = new File(['image'], 'screen.png', { type: 'image/png' })
    fireEvent.paste(document.querySelectorAll('.terminal-host')[1], { clipboardData: { files: [file] } })
    await waitFor(() => expect(pasteSpy).toHaveBeenCalledTimes(1))
    expect(pasteSpy).toHaveBeenCalledWith('hst_test', 'w1:p2', file, true)
  })

  it('leaves a persistent failure with retry, and supports file selection', async () => {
    const pasteSpy = vi.spyOn(api, 'pasteImage').mockRejectedValueOnce(new Error('连接中断')).mockResolvedValue({ ok: true, path: '/staged/image.png', injected: true })
    const client = new WorkbenchClient('hst_test')
    render(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active onFocus={() => {}} theme={{}} enhancedContrast={false}/>)
    const file = new File(['image'], 'screen.png', { type: 'image/png' })
    fireEvent.change(screen.getByLabelText('选择图片'), { target: { files: [file] } })
    expect(await screen.findByRole('alert', { name: '图片粘贴提示' })).toHaveTextContent('连接中断')
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('1 张图片已粘贴'))
    expect(pasteSpy).toHaveBeenCalledTimes(2)
  })

  it('pastes multiple images once each and in order', async () => {
    let finishFirst!: (result: { ok: boolean; path: string; injected: boolean }) => void
    const pasteSpy = vi.spyOn(api, 'pasteImage')
      .mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve }))
      .mockResolvedValue({ ok: true, path: '/staged/second.png', injected: true })
    const client = new WorkbenchClient('hst_test')
    render(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active onFocus={() => {}} theme={{}} enhancedContrast={false}/>)
    const files = ['first', 'second'].map((name) => new File(['image'], `${name}.png`, { type: 'image/png' }))
    fireEvent.paste(document.querySelector('.terminal-host')!, { clipboardData: { files, items: files.map((file) => ({ kind: 'file', getAsFile: () => file })) } })
    await waitFor(() => expect(pasteSpy).toHaveBeenCalledTimes(1))
    finishFirst({ ok: true, path: '/staged/first.png', injected: true })
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('2 张图片已粘贴'))
    expect(pasteSpy).toHaveBeenNthCalledWith(1, 'hst_test', 'p1', files[0], true)
    expect(pasteSpy).toHaveBeenNthCalledWith(2, 'hst_test', 'p1', files[1], true)
  })

  it('does not paste into a background terminal when editing a modal', () => {
    const pasteSpy = vi.spyOn(api, 'pasteImage')
    const client = new WorkbenchClient('hst_test')
    render(<>
      <TerminalPane client={client} pane={mockPane} connectionEpoch={1} active onFocus={() => {}} theme={{}} enhancedContrast={false}/>
      <section role="dialog" aria-modal="true"><div contentEditable suppressContentEditableWarning data-testid="editor"/></section>
    </>)
    const event = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: { files: [new File(['image'], 'screen.png', { type: 'image/png' })] } })
    fireEvent(screen.getByTestId('editor'), event)
    expect(event.defaultPrevented).toBe(false)
    expect(pasteSpy).not.toHaveBeenCalled()
  })

  it('turns on native text selection for the terminal rows', async () => {
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    render(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active onFocus={() => {}} theme={{}} enhancedContrast={false} toolsTarget={document.body}/>)
    fireEvent.click(screen.getByRole('button', { name: '终端工具' }))
    const toggle = screen.getByRole('button', { name: '选择文本' })
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-pressed', 'true')
    expect(document.querySelector('.terminal-viewport')).toHaveClass('terminal-selecting')
    expect(getComputedStyle(document.querySelector('.xterm-rows')!).userSelect).toBe('text')
  })

  it('copies visible screen text through the clipboard API', async () => {
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    const read = vi.spyOn(client, 'call').mockResolvedValue({ read: { text: 'visible screen' } })
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('isSecureContext', true)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    render(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active onFocus={() => {}} theme={{}} enhancedContrast={false} toolsTarget={document.body}/>)
    fireEvent.click(screen.getByRole('button', { name: '终端工具' }))
    fireEvent.click(screen.getByRole('button', { name: '复制屏幕' }))
    await waitFor(() => expect(read).toHaveBeenCalledWith('pane.read', { pane_id: 'p1', source: 'visible', format: 'text' }))
    expect(writeText).toHaveBeenCalledWith('visible screen')
    expect(await screen.findByRole('status', { name: '复制提示' })).toHaveTextContent('已复制屏幕文本')
  })

  it('shows a selectable fallback when the clipboard API is unavailable', async () => {
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    vi.spyOn(client, 'call').mockResolvedValue({ read: { text: 'manual copy' } })
    vi.stubGlobal('isSecureContext', false)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
    render(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active onFocus={() => {}} theme={{}} enhancedContrast={false} toolsTarget={document.body}/>)
    fireEvent.click(screen.getByRole('button', { name: '终端工具' }))
    fireEvent.click(screen.getByRole('button', { name: '复制屏幕' }))
    expect(await screen.findByRole('dialog', { name: '复制屏幕文本' })).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: '屏幕文本' })).toHaveValue('manual copy')
  })
})

describe('TerminalPane header and crop badge', () => {
  afterEach(() => vi.restoreAllMocks())

  it('puts the terminal tools into the given header slot and leaves the name to that header', () => {
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const tools = document.body.appendChild(document.createElement('span'))
    render(<TerminalPane client={client} pane={{ ...mockPane, label: 'Claude 前端', agent_status: 'working' }} connectionEpoch={1} active onFocus={() => {}} theme={{}} enhancedContrast={false} toolsTarget={tools}/>)
    expect(within(tools).getByRole('button', { name: '终端工具' })).toHaveAttribute('aria-expanded', 'false')
    // 名称只留在收起的工具栏里，标题栏已经写着它。
    expect(screen.getByText('Claude 前端').closest('.terminal-titlebar')).not.toBeNull()
    expect(document.querySelector('.terminal-pane > .pane-body > .terminal-viewport')).not.toBeNull()
    tools.remove()
    expect(document.querySelector('.pane-header')).toBeNull()
  })

  it('draws its own compact header with the name and view switch in a Shell split', () => {
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    render(<TerminalPane client={client} pane={{ ...mockPane, label: 'Claude 前端', agent_status: 'working' }} connectionEpoch={1} active onFocus={() => {}} onViewModeChange={() => {}} theme={{}} enhancedContrast={false}/>)
    const header = document.querySelector('.pane-header') as HTMLElement
    expect(header).not.toBeNull()
    const chip = header.querySelector('.pane-header-name')
    expect(chip).toHaveTextContent('Claude 前端')
    expect(chip?.querySelector('.status-working')).toBeTruthy()
    expect(chip?.closest('.terminal-titlebar')).toBeNull()
    expect(chip).toBeVisible()
    // Agent 名称是独立信息，不是开关标签：开关有独立的 role/label。
    const toggle = within(header).getByRole('switch')
    expect(toggle).not.toHaveTextContent('Claude 前端')
    expect(chip?.contains(toggle)).toBe(false)
    expect(within(header).getByRole('button', { name: '终端工具' })).toBeInTheDocument()
    // header 与 body 都在布局流里，终端画面与对话覆盖层都只属于 body。
    expect(document.querySelector('.pane-body')).not.toBeNull()
    expect(document.querySelector('.pane-body > .terminal-viewport')).not.toBeNull()
    expect(document.querySelector('.pane-header .terminal-viewport')).toBeNull()
  })

  it('shows a crop badge in fixed mode when the remote grid is larger than the viewport', async () => {
    const onDisplayChange = vi.fn()
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const { rerender } = render(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active onFocus={() => {}} theme={{}} enhancedContrast={false} display={{ fontSize: 14, zoom: 100, mode: 'fixed' }} sourceCols={80} sourceRows={40} onDisplayChange={onDisplayChange} layoutVersion={0}/>)
    const viewport = document.querySelector('.terminal-viewport') as HTMLElement
    Object.defineProperty(viewport, 'clientWidth', { configurable: true, value: 200 })
    Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 80 })
    rerender(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active onFocus={() => {}} theme={{}} enhancedContrast={false} display={{ fontSize: 14, zoom: 100, mode: 'fixed' }} sourceCols={80} sourceRows={40} onDisplayChange={onDisplayChange} layoutVersion={1}/>)
    fireEvent.click(await screen.findByRole('button', { name: '显示与尺寸：80×40 · 已裁切' }))
    const menu = screen.getByRole('dialog', { name: '显示与尺寸' })
    expect(within(menu).getByRole('button', { name: '固定字号' })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(within(menu).getByRole('button', { name: '完整显示' }))
    expect(onDisplayChange).toHaveBeenCalledWith({ mode: 'fit', zoom: 100 })
  })

  it('shrinks the font in auto mode so the complete remote grid stays visible', async () => {
    const onFontSizeChange = vi.fn()
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const props = { client, pane: mockPane, connectionEpoch: 1, active: true, onFocus: () => {}, theme: {}, enhancedContrast: false, display: { fontSize: 14, zoom: 100, mode: 'auto' as const }, sourceCols: 80, sourceRows: 40, onFontSizeChange }
    const { rerender } = render(<TerminalPane {...props} layoutVersion={0}/>)
    const viewport = document.querySelector('.terminal-viewport') as HTMLElement
    Object.defineProperty(viewport, 'clientWidth', { configurable: true, value: 500 })
    Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 400 })
    rerender(<TerminalPane {...props} layoutVersion={1}/>)
    await waitFor(() => expect(onFontSizeChange).toHaveBeenLastCalledWith(10))
    expect(screen.queryByRole('button', { name: /已裁切/ })).not.toBeInTheDocument()
  })

  it('falls back to the crop badge in auto mode when fitting would go below the readable floor', async () => {
    const onDisplayChange = vi.fn()
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const props = { client, pane: mockPane, connectionEpoch: 1, active: true, onFocus: () => {}, theme: {}, enhancedContrast: false, display: { fontSize: 14, zoom: 100, mode: 'auto' as const }, sourceCols: 80, sourceRows: 40, onDisplayChange }
    const { rerender } = render(<TerminalPane {...props} layoutVersion={0}/>)
    const viewport = document.querySelector('.terminal-viewport') as HTMLElement
    Object.defineProperty(viewport, 'clientWidth', { configurable: true, value: 200 })
    Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 80 })
    rerender(<TerminalPane {...props} layoutVersion={1}/>)
    fireEvent.click(await screen.findByRole('button', { name: '显示与尺寸：80×40 · 已裁切' }))
    // The menu states the size the complete view produces, so the drop below the floor is a choice.
    expect(screen.getByRole('button', { name: '完整显示' })).toHaveAttribute('data-tooltip', expect.stringContaining('字号约 2 px'))
  })

  it('keeps the complete grid when the zoom raises the fit ceiling in auto mode', async () => {
    const onFontSizeChange = vi.fn()
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const props = { client, pane: mockPane, connectionEpoch: 1, active: true, onFocus: () => {}, theme: {}, enhancedContrast: false, sourceCols: 80, sourceRows: 40, onFontSizeChange }
    const { rerender } = render(<TerminalPane {...props} display={{ fontSize: 14, zoom: 100, mode: 'auto' }} layoutVersion={0}/>)
    const viewport = document.querySelector('.terminal-viewport') as HTMLElement
    Object.defineProperty(viewport, 'clientWidth', { configurable: true, value: 500 })
    Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 400 })
    // 缩放 is the ceiling: at 150% the grid still caps the font at 10px instead
    // of rendering 15px and cutting the right side off without a badge.
    rerender(<TerminalPane {...props} display={{ fontSize: 14, zoom: 150, mode: 'auto' }} layoutVersion={1}/>)
    await waitFor(() => expect(onFontSizeChange).toHaveBeenLastCalledWith(10))
    expect(screen.queryByRole('button', { name: /已裁切/ })).not.toBeInTheDocument()
  })

  it('warns about a cropped grid in the compact layout as well', async () => {
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const props = { client, pane: mockPane, connectionEpoch: 1, active: true, onFocus: () => {}, theme: {}, enhancedContrast: false, compact: true, display: { fontSize: 14, zoom: 100, mode: 'auto' as const }, sourceCols: 80, sourceRows: 40 }
    const { rerender } = render(<TerminalPane {...props} layoutVersion={0}/>)
    const viewport = document.querySelector('.terminal-viewport') as HTMLElement
    Object.defineProperty(viewport, 'clientWidth', { configurable: true, value: 200 })
    Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 80 })
    rerender(<TerminalPane {...props} layoutVersion={1}/>)
    expect(await screen.findByRole('button', { name: '显示与尺寸：80×40 · 已裁切' })).toBeInTheDocument()
    // The phone layout has no pane header: the view switch lives in the top bar.
    expect(document.querySelector('.pane-header')).toBeNull()
    expect(screen.queryByRole('button', { name: '终端工具' })).toBeNull()
  })

  it('hides the crop badge only after explicitly obtaining size control', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(320)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(300)
    const client = new WorkbenchClient('hst_test')
    enableSizing(client)
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    render(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active onFocus={() => {}} theme={{}} enhancedContrast={false} toolsTarget={document.body} display={{ fontSize: 14, zoom: 100, mode: 'fixed' }} sourceCols={80} sourceRows={40} layoutVersion={0}/>)
    await chooseWindowSize()
    expect(screen.queryByRole('button', { name: /已裁切/ })).not.toBeInTheDocument()
  })
})

describe('TerminalPane chat view', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('keeps xterm mounted, the stream open and acks flowing while a pane is in the chat view', async () => {
    const client = new WorkbenchClient('hst_test')
    const open = vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const close = vi.spyOn(client, 'closeTerminal').mockImplementation(() => {})
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => {})
    const acknowledge = vi.spyOn(client, 'acknowledge').mockImplementation(() => {})
    const call = vi.spyOn(client, 'call').mockResolvedValue({ read: { text: '真实终端文本' } })
    const props = { client, hostID: 'hst_test', pane: mockPane, connectionEpoch: 1, active: true, connected: true, onFocus: () => {}, onViewModeChange: () => {}, theme: {}, enhancedContrast: false }
    const { rerender } = render(<TerminalPane {...props} viewMode="terminal"/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    const instances = terminalHarness.instances
    const disposals = terminalHarness.disposals
    act(() => frames.mock.calls[0][1]({ streamID: 7, seq: 1n, full: true, cols: 80, rows: 24, ansi: new TextEncoder().encode('live') }))

    // 对话视图的记录只来自 owner 认证的结构化端点；这里给一份真实的逐轮 Q/A（含工具折叠）。
    // 终端屏幕文本（pane.read）**不再**是对话数据源，这是本用例要锁住的行为。
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      const body = url.includes('session=')
        ? {
          supported: true, agent: 'claude', session_id: 'aaaa1111bbbb', binding: 'selected', next_cursor: 'cur-1',
          messages: [
            { id: 'u1', role: 'user', blocks: [{ type: 'text', text: '把 header 高度改成 44' }] },
            { id: 'a1', role: 'assistant', blocks: [{ type: 'tool-call', call_id: 'call-1', name: 'Edit', input: { file_path: 'ChatView.css' } }] },
            { id: 't1', role: 'tool', blocks: [{ type: 'tool-result', call_id: 'call-1', output: 'updated', is_error: false }] },
            { id: 'a2', role: 'assistant', blocks: [{ type: 'text', text: '已改成 44 并补了测试。' }] },
          ],
        }
        : { supported: true, agent: 'claude', candidates: [{ id: 'cand-1', agent: 'claude', session_id: 'aaaa1111bbbb', updated_at: '2026-09-13T04:00:00Z' }], messages: [] }
      return new Response(JSON.stringify(body), { status: 200 })
    }))

    rerender(<TerminalPane {...props} viewMode="chat"/>)
    expect(screen.getByRole('region', { name: '对话视图' })).toBeInTheDocument()
    // 覆盖层只盖住 header 下面的 body：header 在对话视图依然可见，开关仍可操作。
    const header = document.querySelector('.pane-header') as HTMLElement
    const chatRegion = screen.getByRole('region', { name: '对话视图' })
    fireEvent.click(await within(chatRegion).findByRole('button', { name: /aaaa1111/ }))
    expect(await within(chatRegion).findByText('把 header 高度改成 44')).toBeInTheDocument()
    expect(within(chatRegion).getByText('已改成 44 并补了测试。')).toBeInTheDocument()
    // 已完成的一轮把中间过程收成一行；展开后工具调用与它的结果在同一行里，
    // 且工具结果不会被当成用户问题。
    expect(within(chatRegion).queryByText('ChatView.css')).toBeNull()
    fireEvent.click(within(chatRegion).getByRole('button', { name: '工作过程 · 编辑 1 个文件' }))
    fireEvent.click(within(chatRegion).getByRole('button', { name: /编辑 ChatView.css/ }))
    expect(within(chatRegion).getByText('updated')).toBeInTheDocument()
    expect(chatRegion.querySelectorAll('.chat-message-user')).toHaveLength(1)
    // 旧行为（用 pane.read 的终端文本冒充对话）必须不存在：Chat 视图一次都没读过终端。
    expect(call.mock.calls.filter(([method]) => method === 'pane.read')).toHaveLength(0)
    expect(chatRegion).not.toHaveTextContent('真实终端文本')
    expect(header).toBeVisible()
    expect(header.contains(chatRegion)).toBe(false)
    expect(chatRegion.closest('.pane-body')).not.toBeNull()
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'true')
    // 切换只改变显示层：xterm 实例、终端流和输入通道都不重建。
    expect(terminalHarness.instances).toBe(instances)
    expect(terminalHarness.disposals).toBe(disposals)
    expect(open).toHaveBeenCalledTimes(1)
    expect(close).not.toHaveBeenCalled()
    expect(terminalHarness.last?.options.disableStdin).toBe(true)

    act(() => frames.mock.calls[0][1]({ streamID: 7, seq: 2n, full: false, cols: 80, rows: 24, ansi: new TextEncoder().encode('more') }))
    expect(acknowledge).toHaveBeenCalledWith(7, 2n)

    rerender(<TerminalPane {...props} viewMode="terminal"/>)
    expect(screen.queryByRole('region', { name: '对话视图' })).not.toBeInTheDocument()
    expect(terminalHarness.instances).toBe(instances)
    expect(terminalHarness.disposals).toBe(disposals)
    expect(open).toHaveBeenCalledTimes(1)
    expect(terminalHarness.last?.options.disableStdin).toBe(false)
  })

  it('lets Esc interrupt Claude only in the selected pane of a split', async () => {
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    vi.spyOn(client, 'onTerminal').mockReturnValue(() => {})
    const call = vi.spyOn(client, 'call').mockResolvedValue({})
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ supported: true, agent: 'claude', candidates: [], messages: [] }), { status: 200 })))
    const pane: Pane = { ...mockPane, agent: 'claude', agent_status: 'working' }
    const props = { client, hostID: 'hst_test', pane, connectionEpoch: 1, connected: true, onFocus: () => {}, onViewModeChange: () => {}, theme: {}, enhancedContrast: false, viewMode: 'chat' as const }
    const escapes = () => call.mock.calls.filter(([method, params]) => method === 'pane.send_keys' && JSON.stringify(params).includes('esc'))
    const { rerender } = render(<TerminalPane {...props} active={false}/>)
    expect(await screen.findByRole('button', { name: '中断' })).toBeInTheDocument()
    await act(async () => { fireEvent.keyDown(document.body, { key: 'Escape' }) })
    expect(escapes()).toHaveLength(0)
    rerender(<TerminalPane {...props} active/>)
    await act(async () => { fireEvent.keyDown(document.body, { key: 'Escape' }) })
    await waitFor(() => expect(escapes()).toHaveLength(1))
  })

  it('exposes one role=switch toggle in the pane header and switches without reopening the stream', async () => {
    const client = new WorkbenchClient('hst_test')
    const open = vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    vi.spyOn(client, 'onTerminal').mockReturnValue(() => {})
    vi.spyOn(client, 'call').mockResolvedValue({ read: { text: '' } })
    const onViewModeChange = vi.fn()
    render(<TerminalPane client={client} hostID="hst_test" pane={mockPane} connectionEpoch={1} active connected onFocus={() => {}} onViewModeChange={onViewModeChange} theme={{}} enhancedContrast={false} viewMode="terminal"/>)
    // 只有一个主开关，且它不在“终端工具”抽屉里。
    const switches = screen.getAllByRole('switch')
    expect(switches).toHaveLength(1)
    const toggle = switches[0]
    expect(toggle).toHaveAttribute('aria-checked', 'false')
    expect(toggle.closest('.pane-header')).not.toBeNull()
    // 明确显示当前模式的两端文字，而不是两个按钮构成的分段控件。
    expect(toggle).toHaveTextContent('Terminal')
    expect(toggle).toHaveTextContent('Chat')
    expect(within(toggle).queryAllByRole('button')).toHaveLength(0)
    expect(screen.queryByRole('group', { name: '终端视图切换' })).not.toBeInTheDocument()
    // 工具入口仍然保留：抽屉里不再放第二个视图开关。
    fireEvent.click(screen.getByRole('button', { name: '终端工具' }))
    const drawer = document.querySelector('.terminal-titlebar') as HTMLElement
    expect(drawer).toBeVisible()
    expect(drawer.querySelectorAll('[role="switch"]')).toHaveLength(0)
    expect(drawer.querySelector('.pane-view-toggle')).toBeNull()
    fireEvent.click(toggle)
    expect(onViewModeChange).toHaveBeenCalledWith('chat')
    // 切换会收起工具抽屉，但不会重开终端流。
    expect(drawer).not.toBeVisible()
    expect(open).toHaveBeenCalledTimes(1)
  })

  it('freezes the terminal grid while the chat view covers the body and refits when the terminal returns', async () => {
    const client = new WorkbenchClient('hst_test')
    const open = vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    vi.spyOn(client, 'onTerminal').mockReturnValue(() => {})
    vi.spyOn(client, 'call').mockResolvedValue({ read: { text: '' } })
    const props = { client, hostID: 'hst_test', pane: mockPane, connectionEpoch: 1, active: true, connected: true, onFocus: () => {}, onViewModeChange: () => {}, theme: {}, enhancedContrast: false }
    const { rerender } = render(<TerminalPane {...props} viewMode="terminal" sourceCols={100} sourceRows={30} layoutVersion={0}/>)
    await waitFor(() => expect(terminalHarness.last?.cols).toBe(100))
    expect(terminalHarness.last?.rows).toBe(30)

    // 对话视图期间分屏比例变了也不能改 xterm 网格；模式不进流依赖，也不重开流。
    rerender(<TerminalPane {...props} viewMode="chat" sourceCols={120} sourceRows={40} layoutVersion={1}/>)
    expect(terminalHarness.last?.cols).toBe(100)
    expect(terminalHarness.last?.rows).toBe(30)
    expect(open).toHaveBeenCalledTimes(1)

    // 切回终端时按现有 fit 补齐新尺寸。
    rerender(<TerminalPane {...props} viewMode="terminal" sourceCols={120} sourceRows={40} layoutVersion={2}/>)
    await waitFor(() => expect(terminalHarness.last?.cols).toBe(120))
    expect(terminalHarness.last?.rows).toBe(40)
    expect(open).toHaveBeenCalledTimes(1)
  })
})

describe('TerminalPane mobile display and sizing', () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

  const frameEmitter = (frames: ReturnType<typeof vi.spyOn>) => (seq: bigint, cols: number, rows: number) => act(() => (frames.mock.calls[0] as unknown as [string, (frame: unknown) => void])[1]({ streamID: 7, seq, full: true, cols, rows, ansi: new TextEncoder().encode('frame') }))

  it('keeps the controlled rows and font while a software keyboard covers the pane', async () => {
    let height = 600
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(390)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => height)
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    vi.spyOn(client, 'acknowledge').mockImplementation(() => {})
    const sizing = enableSizing(client)
    const resize = vi.spyOn(client, 'resize').mockImplementation(() => {})
    const font = vi.fn()
    const props = { client, pane: mockPane, connectionEpoch: 1, active: true, onFocus: () => {}, onFontSizeChange: font, theme: {}, enhancedContrast: false, toolsTarget: document.body, display: { fontSize: 14, zoom: 100, mode: 'auto' as const } }
    const { rerender } = render(<TerminalPane {...props} layoutVersion={0}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    frameEmitter(frames)(1n, 173, 54)
    await chooseWindowSize()
    expect(sizing.acquire).toHaveBeenLastCalledWith(7, 46, 42, false)
    // The keyboard animates in steps; none of them reflow.
    height = 520
    rerender(<TerminalPane {...props} keyboardInset={80} layoutVersion={1}/>)
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(resize).not.toHaveBeenCalled()
    // The keyboard takes 300 px: rows, font and the remote size stay as they were.
    height = 300
    rerender(<TerminalPane {...props} keyboardInset={300} layoutVersion={1}/>)
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(resize).not.toHaveBeenCalled()
    expect(font).toHaveBeenLastCalledWith(14)
    height = 600
    rerender(<TerminalPane {...props} layoutVersion={2}/>)
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(resize).not.toHaveBeenCalled()
    // A real change of the uncovered pane (a split or the dock) still reflows once.
    height = 360
    rerender(<TerminalPane {...props} layoutVersion={3}/>)
    await waitFor(() => expect(resize).toHaveBeenCalledExactlyOnceWith(7, 46, 25))
  })

  it('does not claim columns hidden under the safe-area padding', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(852)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(300)
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    const sizing = enableSizing(client)
    render(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active onFocus={() => {}} theme={{}} enhancedContrast={false} toolsTarget={document.body} display={{ fontSize: 14, zoom: 100, mode: 'fixed' }} layoutVersion={0}/>)
    const viewport = document.querySelector('.terminal-viewport') as HTMLElement
    viewport.style.paddingLeft = '59px'
    viewport.style.paddingRight = '59px'
    await chooseWindowSize()
    // (852 - 2 × 59 - 1) / 8.4 px cells = 87 columns instead of 101.
    expect(sizing.acquire).toHaveBeenLastCalledWith(7, 87, 21, false)
  })

  it('restores the pre-takeover grid before releasing and waits for Herdr to show it', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(390)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600)
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    vi.spyOn(client, 'acknowledge').mockImplementation(() => {})
    const sizing = enableSizing(client)
    const resize = vi.spyOn(client, 'resize').mockImplementation(() => {})
    render(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active compact onFocus={() => {}} theme={{}} enhancedContrast={false} display={{ fontSize: 14, zoom: 100, mode: 'fixed' }} layoutVersion={0}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    const emit = frameEmitter(frames)
    emit(1n, 173, 54)
    fireEvent.click(await screen.findByRole('button', { name: '显示与尺寸：173×54 · 已裁切' }))
    const menu = screen.getByRole('dialog', { name: '显示与尺寸' })
    expect(menu).toHaveTextContent('远端会从 173×54 改为 46×42')
    // Narrow control grids are called out before the takeover, not after.
    expect(menu).toHaveTextContent('只有 46 列')
    fireEvent.click(within(menu).getByRole('button', { name: '使用此窗口尺寸（46×42）' }))
    await waitFor(() => expect(sizing.acquire).toHaveBeenCalledWith(7, 46, 42, false))
    emit(2n, 46, 42)
    fireEvent.click(await screen.findByRole('button', { name: '显示与尺寸：此窗口控制 46×42' }))
    fireEvent.click(screen.getByRole('button', { name: '恢复为 173×54 并释放' }))
    expect(resize).toHaveBeenLastCalledWith(7, 173, 54)
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(sizing.release).not.toHaveBeenCalled()
    emit(3n, 173, 54)
    await waitFor(() => expect(sizing.release).toHaveBeenCalledTimes(1))
    expect(resize).toHaveBeenCalledTimes(1)
  })

  it('offers a one-step reflow when another device left the remote smaller than this window', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1200)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(700)
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    vi.spyOn(client, 'acknowledge').mockImplementation(() => {})
    const sizing = enableSizing(client)
    render(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active onFocus={() => {}} theme={{}} enhancedContrast={false} display={{ fontSize: 14, zoom: 100, mode: 'auto' }} layoutVersion={0}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    const emit = frameEmitter(frames)
    emit(1n, 46, 42)
    sizing.state({ pane_id: mockPane.pane_id, state: 'other' })
    sizing.state({ pane_id: mockPane.pane_id, state: 'available' })
    fireEvent.click(await screen.findByRole('button', { name: '显示与尺寸：远端 46×42 · 较小' }))
    const menu = screen.getByRole('dialog', { name: '显示与尺寸' })
    expect(within(menu).getByRole('button', { name: '使用此窗口尺寸（142×49）' })).toHaveClass('button-secondary')
    expect(menu).toHaveTextContent('可能是其他设备释放控制后留下的尺寸')
    fireEvent.click(within(menu).getByRole('button', { name: '按此窗口尺寸恢复（142×49）' }))
    await waitFor(() => expect(sizing.acquire).toHaveBeenCalledWith(7, 142, 49, false))
    expect(sizing.release).not.toHaveBeenCalled()
    emit(2n, 142, 49)
    await waitFor(() => expect(sizing.release).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('button', { name: /显示与尺寸/ })).not.toBeInTheDocument()
  })

  it('keeps one-step reflow available after refreshing a grid left by another site window', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1200)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(700)
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    vi.spyOn(client, 'acknowledge').mockImplementation(() => {})
    const sizing = enableSizing(client)
    const props = { client, pane: mockPane, connectionEpoch: 1, active: true, onFocus: () => {}, theme: {}, enhancedContrast: false, display: { fontSize: 14, zoom: 100, mode: 'auto' as const }, layoutVersion: 0 }
    const { unmount } = render(<TerminalPane {...props}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    frameEmitter(frames)(1n, 46, 42)
    sizing.state({ pane_id: mockPane.pane_id, state: 'other' })
    sizing.state({ pane_id: mockPane.pane_id, state: 'available' })
    fireEvent.click(screen.getByRole('button', { name: '显示与尺寸：远端 46×42 · 较小' }))
    expect(screen.getByRole('button', { name: '按此窗口尺寸恢复（142×49）' })).toBeInTheDocument()
    unmount()
    frames.mockClear()
    render(<TerminalPane {...props}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    frameEmitter(frames)(2n, 46, 42)
    fireEvent.click(screen.getByRole('button', { name: '显示与尺寸：远端 46×42 · 较小' }))
    // 新开的观察页面无法确定是否仍有原生客户端在线。
    expect(screen.queryByRole('button', { name: '按此窗口尺寸恢复（142×49）' })).toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: '显示与尺寸' })).not.toHaveTextContent('一次性调整会在释放后被收回')
  })

  it('warns about narrow columns when a desktop split is only short of rows', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(390)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(700)
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    vi.spyOn(client, 'acknowledge').mockImplementation(() => {})
    enableSizing(client)
    render(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active onFocus={() => {}} theme={{}} enhancedContrast={false} display={{ fontSize: 14, zoom: 100, mode: 'auto' }} layoutVersion={0}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    frameEmitter(frames)(1n, 100, 20)
    fireEvent.click(screen.getByRole('button', { name: '显示与尺寸：100×20 · 已裁切' }))
    expect(screen.getByRole('dialog', { name: '显示与尺寸' })).toHaveTextContent('只有 46 列')
  })

  it.each(['other', 'reconnect', 'background'] as const)('cancels a reclaim watch when %s interrupts it between polls', async (interruption) => {
    vi.useFakeTimers()
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1200)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(700)
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    vi.spyOn(client, 'acknowledge').mockImplementation(() => {})
    const sizing = enableSizing(client)
    const props = { client, pane: mockPane, active: true, onFocus: () => {}, theme: {}, enhancedContrast: false, display: { fontSize: 14, zoom: 100, mode: 'auto' as const }, layoutVersion: 0 }
    const { rerender } = render(<TerminalPane {...props} connectionEpoch={1}/>)
    await act(async () => {})
    const emit = frameEmitter(frames)
    emit(1n, 46, 42)
    sizing.state({ pane_id: mockPane.pane_id, state: 'other' })
    sizing.state({ pane_id: mockPane.pane_id, state: 'available' })
    fireEvent.click(screen.getByRole('button', { name: '显示与尺寸：远端 46×42 · 较小' }))
    fireEvent.click(screen.getByRole('button', { name: '按此窗口尺寸恢复（142×49）' }))
    await act(async () => {})
    emit(2n, 142, 49)
    await act(async () => { await vi.advanceTimersByTimeAsync(50) })
    expect(sizing.release).toHaveBeenCalledTimes(1)
    if (interruption === 'other') {
      // 快速的一次性调整或网络集中送达事件，都可能发生在两次轮询之间。
      sizing.state({ pane_id: mockPane.pane_id, state: 'other' })
      sizing.state({ pane_id: mockPane.pane_id, state: 'available' })
    } else if (interruption === 'reconnect') {
      // 新的工作台连接可能复用旧连接的流 ID。
      frames.mockClear()
      rerender(<TerminalPane {...props} connectionEpoch={2}/>)
      await act(async () => {})
    } else {
      const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
      fireEvent(document, new Event('visibilitychange'))
      visible.mockReturnValue('visible')
      fireEvent(document, new Event('visibilitychange'))
    }
    emit(3n, 90, 30)
    const releases = sizing.release.mock.calls.length
    await act(async () => { await vi.advanceTimersByTimeAsync(50) })
    expect(screen.queryByRole('status', { name: '尺寸提示' })).not.toBeInTheDocument()
    expect(sizing.release).toHaveBeenCalledTimes(releases)
  })

  it('offers either one-step reflow or continued control when the smaller grid has an unknown source', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1200)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(700)
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    vi.spyOn(client, 'acknowledge').mockImplementation(() => {})
    const sizing = enableSizing(client)
    render(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active onFocus={() => {}} theme={{}} enhancedContrast={false} display={{ fontSize: 14, zoom: 100, mode: 'auto' }} layoutVersion={0}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    const emit = frameEmitter(frames)
    // 仅凭画面偏小，无法判断当前有哪些客户端在线。
    emit(1n, 46, 42)
    fireEvent.click(await screen.findByRole('button', { name: '显示与尺寸：远端 46×42 · 较小' }))
    const menu = screen.getByRole('dialog', { name: '显示与尺寸' })
    expect(within(menu).getByRole('button', { name: /按此窗口尺寸恢复/ })).toBeInTheDocument()
    expect(menu).toHaveTextContent('可能是先前留下的尺寸')
    expect(menu).toHaveTextContent('也可能受其他 Herdr 客户端')
    expect(menu).not.toHaveTextContent('一次性调整会在释放后被收回')
    expect(menu).toHaveTextContent('页面进入后台时会自动释放')
    const keep = within(menu).getByRole('button', { name: '使用此窗口尺寸（142×49）' })
    expect(keep).toHaveClass('button-secondary')
    fireEvent.click(keep)
    await waitFor(() => expect(sizing.acquire).toHaveBeenCalledWith(7, 142, 49, false))
    emit(2n, 142, 49)
    await screen.findByRole('button', { name: '显示与尺寸：此窗口控制 142×49' })
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(sizing.release).not.toHaveBeenCalled()
  })

  it('calls out a remote that is short of rows even when its width fits this window', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1200)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(700)
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    vi.spyOn(client, 'acknowledge').mockImplementation(() => {})
    enableSizing(client)
    render(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active onFocus={() => {}} theme={{}} enhancedContrast={false} display={{ fontSize: 14, zoom: 100, mode: 'auto' }} layoutVersion={0}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    frameEmitter(frames)(1n, 120, 20)
    fireEvent.click(await screen.findByRole('button', { name: '显示与尺寸：远端 120×20 · 较小' }))
    expect(screen.getByRole('dialog', { name: '显示与尺寸' })).toHaveTextContent('也可能受其他 Herdr 客户端')
  })

  it('stays quiet while the remote fills most of a desktop window', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1200)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(700)
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    vi.spyOn(client, 'acknowledge').mockImplementation(() => {})
    enableSizing(client)
    render(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active onFocus={() => {}} theme={{}} enhancedContrast={false} display={{ fontSize: 14, zoom: 100, mode: 'auto' }} layoutVersion={0}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    // 行列都略高于本窗口 142×49 的 60%。
    frameEmitter(frames)(1n, 86, 30)
    await waitFor(() => expect(terminalHarness.last?.cols).toBe(86))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(screen.queryByRole('button', { name: /显示与尺寸/ })).not.toBeInTheDocument()
  })

  it('keeps the phone chip plain when no other window of this site left the remote smaller', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1200)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(700)
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    vi.spyOn(client, 'acknowledge').mockImplementation(() => {})
    enableSizing(client)
    render(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active compact onFocus={() => {}} theme={{}} enhancedContrast={false} display={{ fontSize: 14, zoom: 100, mode: 'auto' }} layoutVersion={0}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    frameEmitter(frames)(1n, 46, 42)
    fireEvent.click(await screen.findByRole('button', { name: '显示与尺寸：46×42' }))
    const menu = screen.getByRole('dialog', { name: '显示与尺寸' })
    expect(within(menu).queryByRole('button', { name: /按此窗口尺寸恢复/ })).not.toBeInTheDocument()
    expect(menu).not.toHaveTextContent('其他 Herdr 客户端')
    expect(within(menu).getByRole('button', { name: '使用此窗口尺寸（142×49）' })).toHaveClass('button-primary')
  })

  it('tells the user when another Herdr client takes the size back after a one-step reflow', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1200)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(700)
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    vi.spyOn(client, 'acknowledge').mockImplementation(() => {})
    const sizing = enableSizing(client)
    render(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active onFocus={() => {}} theme={{}} enhancedContrast={false} display={{ fontSize: 14, zoom: 100, mode: 'auto' }} layoutVersion={0}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    const emit = frameEmitter(frames)
    emit(1n, 46, 42)
    sizing.state({ pane_id: mockPane.pane_id, state: 'other' })
    sizing.state({ pane_id: mockPane.pane_id, state: 'available' })
    fireEvent.click(await screen.findByRole('button', { name: '显示与尺寸：远端 46×42 · 较小' }))
    fireEvent.click(screen.getByRole('button', { name: '按此窗口尺寸恢复（142×49）' }))
    await waitFor(() => expect(sizing.acquire).toHaveBeenCalledWith(7, 142, 49, false))
    emit(2n, 142, 49)
    await waitFor(() => expect(sizing.release).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('status', { name: '尺寸提示' })).not.toBeInTheDocument()
    // 仍挂着的原生 Herdr 客户端收回尺寸。
    emit(3n, 46, 42)
    expect(await screen.findByRole('status', { name: '尺寸提示' })).toHaveTextContent('释放后，远端尺寸变为 46×42')
    // 关闭提示后，仍保留已观察到的尺寸变化及对应操作建议。
    fireEvent.click(screen.getByRole('button', { name: '关闭尺寸提示' }))
    fireEvent.click(await screen.findByRole('button', { name: '显示与尺寸：远端 46×42 · 较小' }))
    expect(screen.queryByRole('button', { name: /按此窗口尺寸恢复/ })).not.toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: '显示与尺寸' })).toHaveTextContent('刚才释放后远端尺寸再次变化')
    expect(sizing.release).toHaveBeenCalledTimes(1)
    // 重新取得控制时清除提示。
    fireEvent.click(screen.getByRole('button', { name: '使用此窗口尺寸（142×49）' }))
    await waitFor(() => expect(sizing.acquire).toHaveBeenCalledTimes(2))
    expect(screen.queryByRole('status', { name: '尺寸提示' })).not.toBeInTheDocument()
  })

  it('tells the user when another Herdr client takes the size back after restoring it', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(390)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600)
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    vi.spyOn(client, 'acknowledge').mockImplementation(() => {})
    const sizing = enableSizing(client)
    const resize = vi.spyOn(client, 'resize').mockImplementation(() => {})
    render(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active compact onFocus={() => {}} theme={{}} enhancedContrast={false} display={{ fontSize: 14, zoom: 100, mode: 'fixed' }} layoutVersion={0}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    const emit = frameEmitter(frames)
    emit(1n, 173, 54)
    fireEvent.click(await screen.findByRole('button', { name: '显示与尺寸：173×54 · 已裁切' }))
    fireEvent.click(screen.getByRole('button', { name: '使用此窗口尺寸（46×42）' }))
    await waitFor(() => expect(sizing.acquire).toHaveBeenCalledWith(7, 46, 42, false))
    emit(2n, 46, 42)
    fireEvent.click(await screen.findByRole('button', { name: '显示与尺寸：此窗口控制 46×42' }))
    fireEvent.click(screen.getByRole('button', { name: '恢复为 173×54 并释放' }))
    expect(resize).toHaveBeenLastCalledWith(7, 173, 54)
    emit(3n, 173, 54)
    await waitFor(() => expect(sizing.release).toHaveBeenCalledTimes(1))
    emit(4n, 49, 40)
    expect(await screen.findByRole('status', { name: '尺寸提示' })).toHaveTextContent('释放后，远端尺寸变为 49×40')
    expect(sizing.release).toHaveBeenCalledTimes(1)
  })

  it('stays quiet while the released grid holds for the whole watch', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1200)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(700)
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    vi.spyOn(client, 'acknowledge').mockImplementation(() => {})
    const sizing = enableSizing(client)
    render(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active onFocus={() => {}} theme={{}} enhancedContrast={false} display={{ fontSize: 14, zoom: 100, mode: 'auto' }} layoutVersion={0}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    const emit = frameEmitter(frames)
    emit(1n, 46, 42)
    sizing.state({ pane_id: mockPane.pane_id, state: 'other' })
    sizing.state({ pane_id: mockPane.pane_id, state: 'available' })
    fireEvent.click(await screen.findByRole('button', { name: '显示与尺寸：远端 46×42 · 较小' }))
    fireEvent.click(screen.getByRole('button', { name: '按此窗口尺寸恢复（142×49）' }))
    await waitFor(() => expect(sizing.acquire).toHaveBeenCalledTimes(1))
    emit(2n, 142, 49)
    await waitFor(() => expect(sizing.release).toHaveBeenCalledTimes(1))
    // 没有其他 Herdr 客户端时，远端保持此窗口留下的网格。
    await new Promise((resolve) => setTimeout(resolve, 4300))
    expect(screen.queryByRole('status', { name: '尺寸提示' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /显示与尺寸/ })).not.toBeInTheDocument()
  }, 10_000)

  it('never reports or releases for a watch that the user superseded by taking control again', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1200)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(700)
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    vi.spyOn(client, 'acknowledge').mockImplementation(() => {})
    const sizing = enableSizing(client)
    vi.spyOn(client, 'resize').mockImplementation(() => {})
    render(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active onFocus={() => {}} theme={{}} enhancedContrast={false} toolsTarget={document.body} display={{ fontSize: 14, zoom: 100, mode: 'auto' }} layoutVersion={0}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    const emit = frameEmitter(frames)
    emit(1n, 46, 42)
    sizing.state({ pane_id: mockPane.pane_id, state: 'other' })
    sizing.state({ pane_id: mockPane.pane_id, state: 'available' })
    fireEvent.click(await screen.findByRole('button', { name: '显示与尺寸：远端 46×42 · 较小' }))
    fireEvent.click(screen.getByRole('button', { name: '按此窗口尺寸恢复（142×49）' }))
    await waitFor(() => expect(sizing.acquire).toHaveBeenCalledTimes(1))
    emit(2n, 142, 49)
    await waitFor(() => expect(sizing.release).toHaveBeenCalledTimes(1))
    // 观察期间用户重新取得控制，再自己释放。
    await chooseWindowSize()
    expect(sizing.acquire).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByRole('button', { name: '释放尺寸控制' }))
    expect(sizing.release).toHaveBeenCalledTimes(2)
    emit(3n, 46, 42)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(screen.queryByRole('status', { name: '尺寸提示' })).not.toBeInTheDocument()
    expect(sizing.release).toHaveBeenCalledTimes(2)
  })

  it('names the controlling window on every other viewer and offers to take over', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1200)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(700)
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    vi.spyOn(client, 'acknowledge').mockImplementation(() => {})
    const sizing = enableSizing(client)
    render(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active onFocus={() => {}} theme={{}} enhancedContrast={false} display={{ fontSize: 14, zoom: 100, mode: 'auto' }} layoutVersion={0}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    frameEmitter(frames)(1n, 46, 42)
    sizing.state({ pane_id: mockPane.pane_id, state: 'other' })
    fireEvent.click(await screen.findByRole('button', { name: '显示与尺寸：其他窗口控制 46×42' }))
    expect(screen.getByRole('dialog', { name: '显示与尺寸' })).toHaveTextContent('本站其他窗口正在控制此终端的尺寸')
    expect(screen.getByRole('button', { name: /转到此窗口控制/ })).toBeEnabled()
  })

  it('shows the grid on phones, leads agent panes to the chat view and changes only the local display', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(390)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600)
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    vi.spyOn(client, 'acknowledge').mockImplementation(() => {})
    const onViewModeChange = vi.fn()
    const onDisplayChange = vi.fn()
    const resize = vi.spyOn(client, 'resize')
    render(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active compact onFocus={() => {}} onViewModeChange={onViewModeChange} onDisplayChange={onDisplayChange} theme={{}} enhancedContrast={false} display={{ fontSize: 13, zoom: 100, mode: 'auto' }} layoutVersion={0}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    frameEmitter(frames)(1n, 40, 20)
    fireEvent.click(await screen.findByRole('button', { name: '显示与尺寸：40×20' }))
    const menu = screen.getByRole('dialog', { name: '显示与尺寸' })
    fireEvent.click(within(menu).getByRole('button', { name: '放大字号' }))
    expect(onDisplayChange).toHaveBeenLastCalledWith({ mode: 'fixed', fontSize: 14, zoom: 100 })
    fireEvent.click(within(menu).getByRole('button', { name: /切换到对话视图/ }))
    expect(onViewModeChange).toHaveBeenCalledWith('chat')
    expect(screen.queryByRole('dialog', { name: '显示与尺寸' })).not.toBeInTheDocument()
    expect(resize).not.toHaveBeenCalled()
  })

  it('pinches the local font with a live preview and commits one change on release', async () => {
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    const onDisplayChange = vi.fn()
    render(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active compact onFocus={() => {}} onDisplayChange={onDisplayChange} theme={{}} enhancedContrast={false} display={{ fontSize: 14, zoom: 100, mode: 'fixed' }} layoutVersion={0}/>)
    const viewport = document.querySelector('.terminal-viewport') as HTMLElement
    const host = document.querySelector('.terminal-host') as HTMLElement
    expect(viewport.style.touchAction).toBe('pan-x')
    const touch = (type: string, points: Array<[number, number, number]>) => {
      const event = new Event(type, { bubbles: true, cancelable: true })
      Object.defineProperty(event, 'touches', { value: points.map(([clientX, clientY, identifier]) => ({ clientX, clientY, identifier })) })
      viewport.dispatchEvent(event)
    }
    touch('touchstart', [[100, 100, 1], [140, 100, 2]])
    touch('touchmove', [[80, 100, 1], [160, 100, 2]])
    touch('touchmove', [[40, 100, 1], [200, 100, 2]])
    expect(host.style.transform).toBe('scale(2)')
    expect(onDisplayChange).not.toHaveBeenCalled()
    touch('touchend', [[40, 100, 1]])
    expect(host.style.transform).toBe('')
    expect(onDisplayChange).toHaveBeenCalledExactlyOnceWith({ mode: 'fixed', fontSize: 28, zoom: 100 })
    touch('touchend', [])
    // Pinching far below the smallest font asks for the complete grid.
    touch('touchstart', [[100, 100, 1], [300, 100, 2]])
    touch('touchmove', [[120, 100, 1], [280, 100, 2]])
    touch('touchmove', [[180, 100, 1], [220, 100, 2]])
    touch('touchend', [])
    expect(onDisplayChange).toHaveBeenLastCalledWith({ mode: 'fit', zoom: 100 })
  })

  it('never lets a delayed restore release control that was taken again', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(390)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600)
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const frames = vi.spyOn(client, 'onTerminal').mockReturnValue(() => true)
    vi.spyOn(client, 'acknowledge').mockImplementation(() => {})
    const sizing = enableSizing(client)
    vi.spyOn(client, 'resize').mockImplementation(() => {})
    render(<TerminalPane client={client} pane={mockPane} connectionEpoch={1} active compact onFocus={() => {}} theme={{}} enhancedContrast={false} display={{ fontSize: 14, zoom: 100, mode: 'fixed' }} layoutVersion={0}/>)
    await waitFor(() => expect(frames).toHaveBeenCalledTimes(1))
    const emit = frameEmitter(frames)
    emit(1n, 173, 54)
    const menu = async (item: string | RegExp) => {
      fireEvent.click(await screen.findByRole('button', { name: /显示与尺寸/ }))
      fireEvent.click(await screen.findByRole('button', { name: item }))
    }
    await menu('使用此窗口尺寸（46×42）')
    await waitFor(() => expect(sizing.acquire).toHaveBeenCalledTimes(1))
    emit(2n, 46, 42)
    await menu('恢复为 173×54 并释放')
    // Before Herdr shows the old grid, the user releases and takes control again.
    await menu('释放控制，保持 46×42')
    expect(sizing.release).toHaveBeenCalledTimes(1)
    await menu('使用此窗口尺寸（46×42）')
    await waitFor(() => expect(sizing.acquire).toHaveBeenCalledTimes(2))
    await new Promise((resolve) => setTimeout(resolve, 2300))
    expect(sizing.release).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: /显示与尺寸：此窗口控制/ })).toBeInTheDocument()
  })

  it('closes the menu with its chip so it never reopens by itself', async () => {
    const client = new WorkbenchClient('hst_test')
    vi.spyOn(client, 'openTerminal').mockResolvedValue(7)
    const props = { client, pane: mockPane, connectionEpoch: 1, active: true, onFocus: () => {}, theme: {}, enhancedContrast: false, sourceCols: 80, sourceRows: 40, onDisplayChange: () => {} }
    const { rerender } = render(<TerminalPane {...props} display={{ fontSize: 14, zoom: 100, mode: 'fixed' }} layoutVersion={0}/>)
    const viewport = document.querySelector('.terminal-viewport') as HTMLElement
    Object.defineProperty(viewport, 'clientWidth', { configurable: true, value: 200 })
    Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 80 })
    rerender(<TerminalPane {...props} display={{ fontSize: 14, zoom: 100, mode: 'fixed' }} layoutVersion={1}/>)
    fireEvent.click(await screen.findByRole('button', { name: '显示与尺寸：80×40 · 已裁切' }))
    expect(screen.getByRole('dialog', { name: '显示与尺寸' })).toBeInTheDocument()
    // Choosing the complete view removes the crop, and with it chip and menu.
    rerender(<TerminalPane {...props} display={{ fontSize: 14, zoom: 100, mode: 'fit' }} layoutVersion={2}/>)
    await waitFor(() => expect(screen.queryByRole('button', { name: /显示与尺寸/ })).not.toBeInTheDocument())
    rerender(<TerminalPane {...props} display={{ fontSize: 14, zoom: 100, mode: 'fixed' }} layoutVersion={3}/>)
    expect(await screen.findByRole('button', { name: '显示与尺寸：80×40 · 已裁切' })).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('dialog', { name: '显示与尺寸' })).not.toBeInTheDocument()
  })
})
