#!/usr/bin/env node
// Actual React/xterm/browser layout with synthetic HTTP/WebSocket data. Never
// connects to the user's Herdr or website. Run after `make web-build`.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile, mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { chromium, firefox, webkit, expect } from '../web/node_modules/@playwright/test/index.mjs'
import { chooseOption, navigateInApp, terminalURL } from './browser-controls.mjs'

const dist = fileURLToPath(new URL('../web/dist/', import.meta.url))
// A busy machine can take longer than expect's default 5s to show the first frame.
const FIRST_FRAME_TIMEOUT_MS = 15000
// A freshly launched Firefox spends 2-3s longer on its first page than on any later
// one. A throwaway page takes that hit, so the first fixture is timed warm.
const WARMUP_OPTIONS = { viewport: { width: 1440, height: 900 } }
// Keep in step with RESIZE_SETTLE_MS in web/src/components/TerminalPane.tsx.
const RESIZE_SETTLE_MS = 250
const host ={ id: 'display-test', name: '测试主机', transport: 'ssh' }
const snapshot = {
  protocol: 1, version: 'test', focused_workspace_id: 'w1', focused_tab_id: 't1', focused_pane_id: 'p1',
  workspaces: [{ workspace_id: 'w1', active_tab_id: 't1', label: '显示与交互测试', number: 1, pane_count: 2, tab_count: 1, agent_status: 'working' }],
  tabs: [{ workspace_id: 'w1', tab_id: 't1', label: '开发终端', number: 1, pane_count: 2, agent_status: 'working' }],
  panes: [1, 2].map((i) => ({ workspace_id: 'w1', tab_id: 't1', pane_id: `p${i}`, label: `终端 ${i}`, cwd: '/workspace/example', terminal_id: `term${i}`, revision: 1, agent_status: 'working' })),
  layouts: [{ workspace_id: 'w1', tab_id: 't1', area: { x: 0, y: 0, width: 160, height: 40 }, focused_pane_id: 'p1', splits: [], zoomed: false, panes: [1, 2].map((i) => ({ pane_id: `p${i}`, rect: { x: (i - 1) * 80, y: 0, width: 80, height: 40 } })) }],
  agents: [],
}
const ansi = Array.from({ length: 40 }, (_, i) => `\x1b[${i + 1};1H\x1b[0m${String(i + 1).padStart(2)}  ${i % 3 === 0 ? '\x1b[38;2;142;192;170m终端（Terminal），中文标点与对齐。' : 'const status = "ready"; // display settings'}\x1b[0m\x1b[${i + 1};70H\x1b[48;2;38;38;38m RIGHT EDGE`).join('') + '\x1b[0m\x1b[40;7H'
const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname
  const json = path === '/api/bootstrap/status' ? { required: false } : path === '/api/me' ? { user: { id: 'display-user', email: 'display@example.test', display_name: 'Display', role: 'admin' }, csrf_token: 'display-fixture', session_id: 'display-session' } : path === '/api/me/workbench-session' ? { session: null } : path === '/api/hosts/' ? { hosts: [host] } : path === '/api/hosts/display-test/' ? { host } : null
  if (json) { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(json)); return }
  if (path.startsWith('/api/')) { res.writeHead(404); res.end(); return }
  try {
    const file = (path.startsWith('/assets/') || path.startsWith('/brand/')) || ['/boot.js', '/sw.js', '/manifest.webmanifest', '/favicon.ico'].includes(path) ? path.slice(1) : 'index.html'
    res.setHeader('content-type', file.endsWith('.js') ? 'application/javascript' : file.endsWith('.css') ? 'text/css' : file.endsWith('.png') ? 'image/png' : file.endsWith('.ico') ? 'image/x-icon' : file.endsWith('.webmanifest') ? 'application/manifest+json' : 'text/html')
    res.end(await readFile(join(dist, file)))
  } catch { res.writeHead(404); res.end() }
})
await new Promise((done) => server.listen(0, '127.0.0.1', done))
const base = `http://127.0.0.1:${server.address().port}`

async function fixture(browser, options, fixtureSnapshot = snapshot, storedDisplay = null) {
  fixtureSnapshot = structuredClone(fixtureSnapshot)
  const context = await browser.newContext(options)
  const page = await context.newPage()
  const messages = [], errors = []
  let closePane
  page.on('pageerror', (error) => errors.push(error.message))
  await page.routeWebSocket('**/api/hosts/*/ws', (ws) => {
    let streamID = 0
    const paneStreams = new Map()
    const sizes = new Map()
    const leases = new Map()
    let controlGeneration = 0
    closePane = (paneID, reason) => {
      assert.ok(paneStreams.has(paneID), 'fixture pane has no terminal stream')
      ws.send(JSON.stringify({ t: 'terminal.closed', stream_id: paneStreams.get(paneID), reason }))
    }
    const responsiveANSI = (cols, rows) => '\x1b[2J' + Array.from({ length: rows }, (_, i) => `\x1b[${i + 1};1H${i === 0 ? 'Terminal 自适应' : '中文内容'.repeat(Math.max(1, Math.floor((cols - 6) / 8)))}\x1b[${i + 1};${cols - 2}HEND`).join('') + '\x1b[H'
    const emitFrame = (id, text) => {
      const size = sizes.get(id) || { cols: 80, rows: 40 }
      const bytes = Buffer.from(text)
      const frame = Buffer.alloc(20 + bytes.length)
      frame.set([0x74, 1, 1, 1]); frame.writeUInt32LE(id, 4); frame.writeBigUInt64LE(1n, 8)
      frame.writeUInt16LE(size.cols, 16); frame.writeUInt16LE(size.rows, 18); bytes.copy(frame, 20)
      ws.send(frame)
    }
    ws.onMessage((raw) => {
      if (typeof raw !== 'string') {
        const data = Buffer.from(raw), id = data.readUInt32LE(4)
        const size = data[2] === 4 ? { cols: data.readUInt16LE(16), rows: data.readUInt16LE(18) } : null
        messages.push({ op: data[2], stream_id: id, ...size })
        if (size && sizes.get(id)?.responsive) { sizes.set(id, { ...size, responsive: true }); emitFrame(id, responsiveANSI(size.cols, size.rows)) }
        return
      }
      const message = JSON.parse(raw)
      messages.push(message)
      if (message.t === 'hello') {
        ws.send(JSON.stringify({ t: 'server_info', features: { terminal_control: 1, terminal_resize_v2: 1 } }))
        ws.send(JSON.stringify({ t: 'conn', state: 'ready' }))
        ws.send(JSON.stringify({ t: 'snapshot', snapshot: fixtureSnapshot }))
      } else if (message.t === 'terminal.open') {
        const id = ++streamID
        paneStreams.set(message.pane_id, id)
        sizes.set(id, { cols: message.cols, rows: message.rows })
        ws.send(JSON.stringify({ t: 'terminal.opened', id: message.id, pane_id: message.pane_id, stream_id: id, stream_epoch: `stream-${id}`, terminal_id: `terminal-${message.pane_id}` }))
        emitFrame(id, ansi)
      } else if (message.t === 'terminal.control.acquire') {
        assert.equal(message.stream_epoch, `stream-${message.stream_id}`)
        const lease = { stream_id: message.stream_id, stream_epoch: message.stream_epoch, control_generation: String(++controlGeneration) }
        leases.set(message.stream_id, lease)
        sizes.set(message.stream_id, { cols: message.cols, rows: message.rows })
        ws.send(JSON.stringify({ t: 'terminal.control.acquired', id: message.id, ...lease, expires_in_ms: 20000 }))
        emitFrame(message.stream_id, responsiveANSI(message.cols, message.rows))
      } else if (message.t === 'terminal.resize_v2') {
        const lease = leases.get(message.stream_id)
        assert.ok(lease, 'resize requires an explicit control lease')
        assert.equal(message.stream_epoch, lease.stream_epoch)
        assert.equal(message.control_generation, lease.control_generation)
        assert.ok(message.resize_seq > (lease.lastSequence || 0), 'resize sequence must increase')
        lease.lastSequence = message.resize_seq
        sizes.set(message.stream_id, { cols: message.cols, rows: message.rows })
        emitFrame(message.stream_id, responsiveANSI(message.cols, message.rows))
        ws.send(JSON.stringify({ ...message, t: 'terminal.resize.status', status: 'observed' }))
      } else if (message.t === 'terminal.control.release') {
        leases.delete(message.stream_id)
      } else if (message.t === 'call') {
        if (message.method === 'terminal.scroll') emitFrame(message.params.stream_id, `\x1b[2J\x1b[HNative wheel ${message.params.lines}`)
        ws.send(JSON.stringify({ t: 'result', id: message.id, result: message.method === 'pane.read' ? { read: { text: Array.from({ length: 100 }, (_, i) => `history line ${i}`).join('\n') } } : {} }))
      }
    })
  })
  if (storedDisplay) await page.addInitScript((profile) => {
    if (!localStorage.getItem('herdrx.terminal-display.v3')) localStorage.setItem('herdrx.terminal-display.v3', JSON.stringify(profile))
  }, storedDisplay)
  await page.goto(terminalURL(base, 'display-test', 'p1'))
  await expect(page.locator('.xterm-rows').first()).toContainText('Terminal', { timeout: FIRST_FRAME_TIMEOUT_MS })
  await expect(page.locator('.terminal-pane').first()).toHaveAttribute('data-terminal-status', '可输入', { timeout: FIRST_FRAME_TIMEOUT_MS })
  return { context, page, messages, errors, closePane: (paneID, reason) => closePane(paneID, reason) }
}

// Returns the count once it has not changed for quietMs; fails if it is still changing after limitMs.
async function settledCount(page, count, { quietMs = 2 * RESIZE_SETTLE_MS, limitMs = 10000 } = {}) {
  const started = Date.now()
  let last = count(), changed = Date.now()
  while (Date.now() - changed < quietMs) {
    assert.ok(Date.now() - started < limitMs, `count still changing after ${limitMs}ms`)
    await page.waitForTimeout(50)
    if (count() !== last) { last = count(); changed = Date.now() }
  }
  return last
}

async function assertTerminalRecovery(f, paneID) {
  const pane = f.page.locator('.terminal-pane')
  await closePaneTools(f.page)
  const terminal = await pane.locator('.xterm').elementHandle()
  const viewportBefore = await pane.locator('.terminal-viewport').boundingBox()
  const before = f.messages.length
  f.closePane(paneID, '远程终端观察进程已退出，请检查 Herdr 后重试。' + '远程路径信息/'.repeat(35))
  await expect(pane.getByRole('alert')).toContainText('终端连接已关闭')
  await expect(pane.locator('button[aria-label="聚焦终端输入"]')).toHaveCount(0)
  await assertContained(f.page, ['.terminal-connection-feedback', '.terminal-connection-feedback button'])
  assert.deepEqual(await pane.locator('.terminal-viewport').boundingBox(), viewportBefore, 'terminal error changed terminal geometry')
  await pane.locator('.xterm-helper-textarea').focus()
  await f.page.keyboard.type('discarded while closed')
  assert.equal(f.messages.slice(before).filter(m => m.op === 3 || m.t === 'terminal.open' || m.method === 'pane.send_text').length, 0, 'closed stream sent input or retried automatically')
  await pane.getByRole('button', { name: '重连终端' }).click()
  await expect(pane.getByRole('alert')).toHaveCount(0)
  await expect(pane).toHaveAttribute('data-terminal-status', '可输入')
  await openPaneTools(f.page)
  await expect(pane.getByRole('button', { name: '聚焦终端输入' })).toBeVisible()
  await closePaneTools(f.page)
  await expect(pane.locator('.xterm-rows')).toContainText('Terminal')
  assert.equal(f.messages.slice(before).filter(m => m.t === 'terminal.open').length, 1)
  assert.equal(f.messages.slice(before).filter(m => m.op === 3 || m.method === 'pane.send_text').length, 0, 'retry replayed input')
  assert.ok(await terminal.evaluate(el => el.isConnected), 'retry replaced the terminal DOM')
}

async function setSlider(page, name, value) {
  const slider = page.getByRole('slider', { name, exact: true })
  const { min, step } = await slider.evaluate((el) => ({ min: Number(el.min), step: Number(el.step) }))
  await slider.press('Home')
  for (let i = 0; i < Math.round((value - min) / step); i++) await slider.press('ArrowRight')
}

async function metrics(page) {
  return page.locator('.terminal-viewport').first().evaluate((viewport) => {
    const screen = viewport.querySelector('.xterm-screen').getBoundingClientRect()
    const row = viewport.querySelector('.xterm-rows > div').getBoundingClientRect()
    return { width: viewport.clientWidth, height: viewport.clientHeight, contentWidth: viewport.scrollWidth, contentHeight: viewport.scrollHeight, screenWidth: screen.width, screenHeight: screen.height, font: parseFloat(getComputedStyle(viewport.querySelector('.xterm-rows')).fontSize), rowHeight: row.height }
  })
}

async function assertContained(page, selectors) {
  for (const selector of selectors) {
    const boxes = await page.locator(selector).evaluateAll((elements) => elements.filter((el) => el.getClientRects().length).map((el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom } }))
    const viewport = page.viewportSize()
    for (const box of boxes) {
      assert.ok(box.left >= -1 && box.right <= viewport.width + 1 && box.top >= -1 && box.bottom <= viewport.height + 1, `${selector} outside viewport ${JSON.stringify({ viewport, box })}`)
    }
  }
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'page has horizontal overflow')
}

async function screenshot(page, name) {
  if (!process.env.HERDRX_DISPLAY_SCREENSHOTS) return
  await mkdir(process.env.HERDRX_DISPLAY_SCREENSHOTS, { recursive: true })
  await page.screenshot({ path: join(process.env.HERDRX_DISPLAY_SCREENSHOTS, name + '.png') })
}

async function openPaneTools(page) {
  const pane = page.locator('.terminal-pane')
  if (!(await pane.locator('.terminal-titlebar').isVisible())) await page.locator('.session-header').getByRole('button', { name: '终端工具', exact: true }).click()
  await expect(pane.locator('.terminal-titlebar')).toBeVisible()
}

async function closePaneTools(page) {
  const close = page.locator('.terminal-pane').getByRole('button', { name: '收起终端工具', exact: true })
  if (await close.isVisible()) await close.click()
}

async function clickPaneTool(page, name) {
  await openPaneTools(page)
  await page.locator('.terminal-pane').getByRole('button', { name, exact: true }).click()
}

async function showAuxiliaryKeys(page) {
  const toggle = page.getByRole('button', { name: '终端辅助键', exact: true })
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click()
  await expect(page.getByRole('toolbar', { name: '终端辅助键', exact: true })).toBeVisible()
}

async function hideAuxiliaryKeys(page) {
  const toggle = page.getByRole('button', { name: '终端辅助键', exact: true })
  if (await toggle.getAttribute('aria-expanded') === 'true') await toggle.click()
  await expect(page.getByRole('toolbar', { name: '终端辅助键', exact: true })).toHaveCount(0)
}

async function assertShortKeyboardKeybar(page, keyboard = 360) {
  await expect.poll(() => page.locator('.keybar').evaluate((el) => el.getBoundingClientRect().bottom)).toBe(keyboard)
  await expect(page.getByRole('region', { name: '本地输入' })).toHaveCount(0)
  const m = await metrics(page)
  assert.ok(m.height / m.rowHeight >= 4, `terminal shorter than 4 rows with keyboard and keybar: ${JSON.stringify(m)}`)
  await hideAuxiliaryKeys(page)
  await expect.poll(() => page.getByRole('button', { name: '发送', exact: true }).evaluate((el) => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(keyboard)
}

// 手机没有主机栏，设置从会话标题栏的菜单打开；「终端显示」一节默认收起。
async function openSettings(page) {
  if (await page.locator('.hostbar').count()) await page.getByRole('button', { name: '工作台设置', exact: true }).click()
  else {
    await page.getByRole('button', { name: '会话操作', exact: true }).click()
    await page.getByRole('menuitem', { name: '工作台设置' }).click()
  }
  const terminal = page.locator('.settings-modal details').filter({ has: page.locator('summary', { hasText: '终端显示' }) })
  if (!(await terminal.evaluate((el) => el.open))) await terminal.locator('summary').click()
}

async function setDisplayMode(page, mode) {
  await openSettings(page)
  await chooseOption(page.getByRole('combobox', { name: '显示方式', exact: true }), mode)
  await page.getByRole('button', { name: '完成', exact: true }).click()
}

async function controlTaskSize(page) {
  await openPaneTools(page)
  const group = page.locator('.terminal-pane').first().getByRole('group', { name: '任务尺寸', exact: true })
  if (await group.getAttribute('data-control-state') !== 'owned') {
    try {
      await group.getByRole('button', { name: '使用此窗口尺寸', exact: true }).click({ timeout: 5000 })
    } catch (error) {
      await screenshot(page, `control-failure-${page.viewportSize().width}x${page.viewportSize().height}`)
      throw error
    }
    await expect(group).toHaveAttribute('data-control-state', 'owned')
  }
  await closePaneTools(page)
}

async function releaseTaskSize(page) {
  await openPaneTools(page)
  const group = page.locator('.terminal-pane').first().getByRole('group', { name: '任务尺寸', exact: true })
  if (await group.getAttribute('data-control-state') === 'owned') {
    await group.getByRole('button', { name: '释放控制', exact: true }).click()
    await expect(group).toHaveAttribute('data-control-state', 'available')
  }
  await closePaneTools(page)
}

async function assertNoReservedHeaders(page) {
  await expect(page.locator('.workbench-main > .display-toolbar')).toHaveCount(0)
  const pane = page.locator('.terminal-pane')
  const header = pane.locator('.terminal-titlebar')
  await expect(header).toBeHidden()
  const paneBox = await pane.boundingBox()
  const body = await pane.locator('.pane-body').boundingBox()
  const content = await pane.locator('.terminal-viewport').boundingBox()
  assert.ok(Math.abs(body.y - paneBox.y) <= 1, `in-place terminal reserves a header row: ${JSON.stringify({ paneBox, body })}`)
  assert.ok(Math.abs(content.y - body.y) <= 1, 'hidden terminal tools still reserve a row inside the pane body')
  await openPaneTools(page)
  assert.deepEqual(await pane.locator('.terminal-viewport').boundingBox(), content, 'opening terminal tools changed terminal geometry')
  assert.equal(await header.evaluate(el => getComputedStyle(el).position), 'absolute', 'terminal tools must float above the terminal')
  const box = await header.boundingBox()
  const children = await header.locator('button, .terminal-title').evaluateAll((els) => els.filter((el) => el.getClientRects().length).map((el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, right: r.right, bottom: r.bottom } }))
  for (const child of children) {
    const inside = child.x >= box.x - 1 && child.right <= box.x + box.width + 1 && child.y >= box.y - 1 && child.bottom <= box.y + box.height + 1
    if (!inside) await screenshot(page, `toolbar-failure-${page.viewportSize().width}x${page.viewportSize().height}`)
    assert.ok(inside, `control escaped its pane header: ${JSON.stringify({ box, child })}`)
  }
  await closePaneTools(page)
  assert.deepEqual(await pane.locator('.terminal-viewport').boundingBox(), content, 'closing terminal tools changed terminal geometry')
}

async function touchAndKeyboardChecks(context, page) {
  const cdp = await context.newCDPSession(page)
  const viewport = page.locator('.terminal-viewport')
  const box = await viewport.boundingBox()
  await viewport.evaluate((el) => { el.scrollLeft = 0 })
  const y = box.y + Math.min(160, box.height / 2)
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x + box.width - 40, y, id: 1 }] })
  for (let i = 1; i <= 8; i++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: box.x + box.width - 40 - i * 25, y, id: 1 }] })
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await expect.poll(() => viewport.evaluate((el) => el.scrollLeft)).toBeGreaterThan(40)
  await showAuxiliaryKeys(page)
  await clickPaneTool(page, '聚焦终端输入')
  await expect(page.locator('.xterm-helper-textarea')).toBeFocused()
  // 辅助键栏的按钮文字是符号，无障碍名走 aria-label；这里按当前名称取回车键。
  await page.getByRole('button', { name: '回车键', exact: true }).click()
  await expect(page.locator('.xterm-helper-textarea')).toBeFocused()
  await expect.poll(() => viewport.evaluate((el) => el.scrollLeft)).toBeLessThan(100)

  // Exercise the browser's visual-viewport keyboard event contract separately
  // from a viewport resize; desktop automation cannot open an OS keyboard.
  await page.evaluate(() => {
    Object.defineProperty(window.visualViewport, 'height', { configurable: true, value: 360 })
    window.visualViewport.dispatchEvent(new Event('resize'))
  })
  await assertShortKeyboardKeybar(page, 360)
  await expect(page.locator('.workbench')).toHaveClass(/workbench-short/)
  await openSettings(page)
  const dialog = page.getByRole('dialog', { name: '工作台设置' })
  assert.ok((await dialog.boundingBox()).height <= 328)
  await page.getByRole('button', { name: '完成', exact: true }).click()
  await page.evaluate(() => { delete window.visualViewport.height; window.visualViewport.dispatchEvent(new Event('resize')) })
  await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1.5 })
  await expect.poll(() => page.evaluate(() => window.visualViewport.scale)).toBe(1.5)
  assert.equal(await page.locator('.workbench').evaluate((el) => el.getBoundingClientRect().height), page.viewportSize().height, 'native pinch unexpectedly reflowed the terminal')
  await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1 })
  await cdp.detach()
}

const engines = process.env.HERDRX_TEST_ENGINES?.split(',') || ['chromium']
try {
  for (const name of engines) {
    const browser = await ({ chromium, firefox, webkit })[name].launch({ headless: true, ...(name === 'chromium' && process.env.HERDRX_TEST_CHROMIUM ? { executablePath: process.env.HERDRX_TEST_CHROMIUM } : {}) })
    try {
      // Not a check: a slow warmup is what it is for, and the fixtures below assert the same frame.
      await fixture(browser, WARMUP_OPTIONS).catch(() => {})
      await Promise.all(browser.contexts().map((context) => context.close()))
      for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
        const restored = await fixture(browser, { viewport }, snapshot, {
          desktop: { mode: 'responsive', fontSize: 14, zoom: 100 },
          mobile: { mode: 'responsive', fontSize: 14, zoom: 100 },
        })
        assert.equal(restored.messages.some(m => m.responsive || m.resize_remote || m.op === 4 || m.t === 'terminal.control.acquire' || m.t === 'terminal.resize_v2'), false, 'saved responsive profile took native geometry on open')
        await restored.page.setViewportSize({ ...viewport, height: viewport.height - 100 })
        await restored.page.waitForTimeout(150)
        assert.equal(restored.messages.some(m => m.responsive || m.resize_remote || m.op === 4 || m.t === 'terminal.control.acquire' || m.t === 'terminal.resize_v2'), false, 'local window resizing changed native geometry')
        await controlTaskSize(restored.page)
        await expect.poll(() => restored.messages.filter(m => m.t === 'terminal.control.acquire').length).toBe(1)
        await releaseTaskSize(restored.page)
        await expect.poll(() => restored.messages.filter(m => m.t === 'terminal.control.release').length).toBe(1)
        const afterRelease = restored.messages.length
        await restored.page.setViewportSize(viewport)
        await restored.page.waitForTimeout(150)
        assert.equal(restored.messages.slice(afterRelease).some(m => m.t === 'terminal.resize_v2' || m.t === 'terminal.control.acquire'), false, 'released window silently reacquired geometry')
        await controlTaskSize(restored.page)
        const beforeHidden = restored.messages.length
        await restored.page.evaluate(() => {
          Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
          document.dispatchEvent(new Event('visibilitychange'))
        })
        await expect.poll(() => restored.messages.slice(beforeHidden).filter(m => m.t === 'terminal.control.release').length).toBe(1)
        await restored.page.evaluate(() => {
          Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
          document.dispatchEvent(new Event('visibilitychange'))
        })
        await restored.page.waitForTimeout(150)
        assert.equal(restored.messages.slice(beforeHidden).some(m => m.t === 'terminal.control.acquire'), false, 'foreground restore silently reacquired geometry')
        await controlTaskSize(restored.page)
        const beforeReload = restored.messages.length
        await restored.page.reload()
        await expect(restored.page.locator('.terminal-pane').first()).toHaveAttribute('data-terminal-status', '可输入', { timeout: FIRST_FRAME_TIMEOUT_MS })
        assert.equal(restored.messages.slice(beforeReload).some(m => m.responsive || m.resize_remote || m.op === 4 || m.t === 'terminal.control.acquire' || m.t === 'terminal.resize_v2'), false, 'reload silently resumed remote resize')
        // The reload aborts the Agent overview badge poll; WebKit reports that
        // same-origin abort as a pageerror "due to access control checks" (see
        // test-terminal-control.mjs). Other errors still fail.
        assert.deepEqual(restored.errors.filter((message) => name !== 'webkit' || !/\/api\/agents due to access control checks\.?$/.test(message)), [])
        await restored.context.close()
      }
      const desktop = await fixture(browser, { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 })
      const { page, messages } = desktop
      // Desktop defaults to auto: it shrinks the font to show the complete grid
      // while staying inside the readable range, and never crops what fits.
      await expect.poll(async () => {
        const m = await metrics(page)
        return m.font >= 10 && m.font <= 14 && m.screenWidth <= m.width + 1 && m.screenHeight <= m.height + 1
      }, { timeout: 15000 }).toBe(true)
      const initial = await metrics(page)
      await expect(page.locator('.pane-crop-badge')).toHaveCount(0)
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'page has horizontal overflow')
      await assertNoReservedHeaders(page)
      await openPaneTools(page)
      await expect(page.getByRole('button', { name: '完整显示', exact: true })).toHaveAttribute('aria-pressed', 'false')
      await expect(page.locator('.terminal-pane-active > .pane-body > .terminal-titlebar > .display-toolbar')).toHaveCount(1)
      await closePaneTools(page)
      // Use actual wheel events over rendered terminal rows, including repeated
      // up/down gestures. Button-based history checks do not cover this path.
      const firstPane = page.locator('.terminal-pane').first()
      const firstRows = firstPane.locator('.xterm-rows > div')
      const firstHistoryRow = () => firstRows.first().innerText()
      await firstRows.nth(5).hover()
      await page.mouse.wheel(0, -120)
      await expect(firstPane.getByRole('button', { name: '返回实时' })).toBeVisible()
      await expect(firstRows.first()).toContainText('history line')
      await expect(firstRows.first()).toHaveText(/^history line \d+$/)
      const historyAtStart = await firstHistoryRow()
      await page.mouse.wheel(0, -120)
      await expect.poll(firstHistoryRow).not.toBe(historyAtStart)
      const historyAfterUp = await firstHistoryRow()
      await page.mouse.wheel(0, 60)
      await expect.poll(firstHistoryRow).not.toBe(historyAfterUp)
      await firstPane.getByRole('button', { name: '返回实时' }).click()
      await expect(firstPane.locator('.xterm-rows')).toContainText('Terminal')
      messages.length = 0
      const opens = messages.filter((m) => m.t === 'terminal.open').length
      await clickPaneTool(page, '调整终端字号')
      const dialog = page.getByRole('dialog', { name: '工作台设置' })
      const terminalBackground = await firstPane.evaluate((el) => getComputedStyle(el).backgroundColor)
      // 工作台外观默认浅色：切到深色再切回，终端配色和连接都不受影响。
      await expect(page.locator('html')).toHaveAttribute('data-appearance', 'light')
      await page.getByRole('button', { name: '切换为深色', exact: true }).click()
      await expect(page.locator('html')).toHaveAttribute('data-appearance', 'dark')
      assert.equal(await firstPane.evaluate((el) => getComputedStyle(el).backgroundColor), terminalBackground, 'UI theme must preserve terminal colors')
      await screenshot(page, `${name}-settings-dark`)
      await page.getByRole('button', { name: '切换为浅色', exact: true }).click()
      assert.equal(messages.filter((m) => m.t === 'terminal.open' || m.t === 'terminal.close' || m.op === 3).length, 0, 'UI appearance changed terminal connection or source geometry')
      await setSlider(page, '终端字号', 22)
      await setSlider(page, '终端缩放', 150)
      await page.getByRole('button', { name: '完成', exact: true }).click()
      await expect.poll(async () => (await metrics(page)).font).toBe(33)
      assert.ok((await metrics(page)).contentWidth > initial.width)
      await clickPaneTool(page, '缩小终端')
      await expect.poll(async () => Math.abs((await metrics(page)).font - 30.8)).toBeLessThan(0.05)
      await closePaneTools(page)
      // 原地终端比旧分屏宽，22px 下 80 列放得下，横向平移要在放大时检查。
      await page.locator('.terminal-viewport').first().evaluate((el) => { el.scrollLeft = 0; el.scrollTop = 0 })
      await page.locator('.terminal-viewport').first().hover()
      await page.mouse.wheel(200, 12)
      await expect.poll(() => page.locator('.terminal-viewport').first().evaluate((el) => el.scrollLeft)).toBeGreaterThan(40)
      await page.locator('.terminal-viewport').first().evaluate((el) => { el.scrollLeft = el.scrollWidth; el.scrollTop = el.scrollHeight })
      assert.ok(await page.locator('.terminal-viewport').first().evaluate((el) => el.scrollLeft > 0 && el.scrollTop > 0), 'enlarged frame cannot be panned')
      await clickPaneTool(page, '重置终端缩放')
      await expect.poll(async () => (await metrics(page)).font).toBe(22)
      await closePaneTools(page)
      assert.equal(messages.filter((m) => m.t === 'terminal.open').length, opens, 'display changes reopened terminal')
      assert.equal(messages.filter((m) => m.op === 3 || m.op === 4 || m.t === 'terminal.close').length, 0, 'display changes sent input/resize/close')
      await page.reload()
      await expect.poll(async () => (await metrics(page)).font, { timeout: FIRST_FRAME_TIMEOUT_MS }).toBe(22)
      await clickPaneTool(page, '完整显示')
      await expect.poll(async () => { const m = await metrics(page); return m.screenWidth <= m.width && m.screenHeight <= m.height }).toBe(true)
      // WebKit on macOS does not focus a clicked button: a click-opened modal still returns focus to the pressed button.
      await page.evaluate(() => document.activeElement?.blur())
      await page.getByRole('button', { name: '工作台设置', exact: true }).click()
      await expect(dialog).toBeVisible()
      await page.getByRole('button', { name: '完成', exact: true }).click()
      await expect(dialog).toHaveCount(0)
      await expect(page.getByRole('button', { name: '工作台设置', exact: true })).toBeFocused()
      await page.getByRole('button', { name: '工作台设置', exact: true }).focus()
      await page.keyboard.press('Enter')
      await page.getByRole('button', { name: '关闭设置' }).focus()
      await page.keyboard.press('Shift+Tab')
      await expect(page.getByRole('button', { name: '完成', exact: true })).toBeFocused()
      await page.keyboard.press('Escape')
      await expect(dialog).toHaveCount(0)
      await expect(page.getByRole('button', { name: '工作台设置', exact: true })).toBeFocused()
      await screenshot(page, `${name}-desktop`)
      await assertContained(page, ['.hostbar', '.display-toolbar', '.terminal-viewport'])
      assert.deepEqual(desktop.errors, [])
      await desktop.context.close()

      const singleSnapshot = { ...snapshot, panes: [{ ...snapshot.panes[0], label: '开发终端', cwd: '/workspace/example' }], layouts: [{ ...snapshot.layouts[0], panes: [{ pane_id: 'p1', rect: { x: 0, y: 0, width: 160, height: 40 } }] }] }
      const single = await fixture(browser, { viewport: { width: 1440, height: 900 } }, singleSnapshot)
      await assertNoReservedHeaders(single.page)
      const sessionHeader = await single.page.locator('.session-header').boundingBox()
      assert.ok(Math.abs((await single.page.locator('.terminal-pane').boundingBox()).y - sessionHeader.y - sessionHeader.height) <= 2, 'in-place terminal reserves an extra row below the session header')
      await screenshot(single.page, `${name}-single-pane`)
      await assertTerminalRecovery(single, 'p1')
      assert.deepEqual(single.errors, [])
      await single.context.close()

      const longSnapshot = { ...snapshot, panes: snapshot.panes.map((pane) => ({ ...pane, label: '很长的终端名称'.repeat(12), cwd: '/workspace/example/'.repeat(12) })) }
      // 侧栏之外只剩 560px：工具栏收起缩放按钮，字号仍能从设置里调。
      const narrow = await fixture(browser, { viewport: { width: 780, height: 700 } }, longSnapshot)
      await assertNoReservedHeaders(narrow.page)
      await openPaneTools(narrow.page)
      await expect(narrow.page.getByRole('button', { name: '缩小终端', exact: true })).toBeHidden()
      await clickPaneTool(narrow.page, '调整终端字号')
      await expect(narrow.page.getByRole('slider', { name: '终端缩放', exact: true })).toBeVisible()
      await narrow.page.getByRole('button', { name: '完成', exact: true }).click()
      await screenshot(narrow.page, `${name}-narrow`)
      assert.deepEqual(narrow.errors, [])
      await narrow.context.close()

      const nativeSnapshot = { ...snapshot, panes: snapshot.panes.map((pane) => ({ ...pane, scroll: { max_offset_from_bottom: 0, offset_from_bottom: 0, viewport_rows: 40 } })) }
      const native = await fixture(browser, { viewport: { width: 1440, height: 900 } }, nativeSnapshot)
      const nativePane = native.page.locator('.terminal-pane').first()
      await clickPaneTool(native.page, '完整显示')
      await closePaneTools(native.page)
      await expect.poll(async () => { const m = await metrics(native.page); return m.screenWidth <= m.width + 1 && m.screenHeight <= m.height + 1 }).toBe(true)
      await nativePane.locator('.xterm-rows > div').nth(5).hover()
      await native.page.mouse.wheel(0, -120)
      await expect(nativePane.locator('.xterm-rows')).toContainText('Native wheel -')
      await native.page.mouse.wheel(0, 120)
      await expect(nativePane.locator('.xterm-rows')).toContainText(/Native wheel [1-9]/)
      assert.equal(native.messages.filter((m) => m.method === 'pane.read').length, 0, 'fullscreen wheel incorrectly entered a history snapshot')
      assert.equal(native.messages.filter((m) => m.t === 'terminal.close' || m.op === 4 || m.op === 3).length, 0, 'wheel must use native routing, not guessed raw input or browser geometry')
      assert.deepEqual(native.errors, [])
      await native.context.close()

      // Reproduce the reported 295-column desktop pane at 479px. The mock
      // responds to resize exactly as the real PTY integration fixture does.
      const wide = structuredClone(snapshot)
      wide.panes = wide.panes.slice(0, 1)
      wide.layouts[0].panes = [{ pane_id: 'p1', rect: { x: 0, y: 0, width: 295, height: 40 } }]
      const reflow = await fixture(browser, { viewport: { width: 479, height: 847 }, hasTouch: true }, wide)
      const assertReflow = async () => {
        // Phones default to 13 px; control keeps that font and sizes the task to fit.
        await expect.poll(async () => { const m = await metrics(reflow.page); return m.font === 13 && m.screenWidth <= m.width && m.screenHeight <= m.height }).toBe(true)
        const lastRow = reflow.page.locator('.xterm-rows > div').last()
        try {
          await expect(lastRow, `responsive last row at ${JSON.stringify(reflow.page.viewportSize())}`).toContainText('END')
        } catch (error) {
          console.error('Responsive reflow failure', JSON.stringify({ viewport: reflow.page.viewportSize(), metrics: await metrics(reflow.page), messages: reflow.messages.slice(-20), rowCount: await reflow.page.locator('.xterm-rows > div').count(), lastRows: await reflow.page.locator('.xterm-rows > div').evaluateAll(rows => rows.slice(-5).map(row => row.textContent)) }))
          throw error
        }
        await expect.poll(() => lastRow.evaluate(row => {
          const edge = row.lastElementChild?.getBoundingClientRect()
          const viewport = row.closest('.terminal-viewport')?.getBoundingClientRect()
          return Boolean(row.textContent.includes('END') && edge && viewport && edge.width > 0 && edge.right <= viewport.right + 1)
        })).toBe(true)
      }
      assert.equal(reflow.messages.some(m => m.responsive || m.resize_remote || m.op === 4 || m.t === 'terminal.control.acquire' || m.t === 'terminal.resize_v2'), false, 'opening mobile must preserve native geometry')
      await controlTaskSize(reflow.page)
      await assertReflow()
      assert.equal(reflow.messages.filter(m => m.t === 'terminal.control.acquire').length, 1)
      assert.equal(reflow.messages.some(m => m.responsive || m.resize_remote), false, 'new control path must not use legacy responsive open')
      // The request is this phone's own grid: it fills the width at the page's
      // real cell width without a corrective resize. Column counts depend on the
      // platform's monospace fallback (CJK fallbacks are 0.5em, not 0.6em wide).
      const acquired = reflow.messages.filter(m => m.t === 'terminal.control.acquire').at(-1)
      const acquiredMetrics = await metrics(reflow.page)
      const cell = acquiredMetrics.screenWidth / acquired.cols
      assert.equal(reflow.messages.filter(m => m.t === 'terminal.resize_v2').length, 0, 'control needed a corrective resize right after acquiring')
      assert.ok(acquired.cols < 100 && acquiredMetrics.screenWidth <= acquiredMetrics.width + 1 && acquiredMetrics.width - acquiredMetrics.screenWidth < 12 + 2 * cell,
        `controller at 479px requested ${acquired.cols}×${acquired.rows}: ${JSON.stringify(acquiredMetrics)}`)
      await screenshot(reflow.page, `${name}-295cols-responsive-479x847`)
      const openCount = reflow.messages.filter(m => m.t === 'terminal.open').length
      for (const [width, height] of [[390, 844], [320, 720], [700, 390], [479, 847]]) {
        await reflow.page.setViewportSize({ width, height })
        await assertReflow()
      }
      // Rapid rotations can overlap the remote resize debounce and a pending
      // frame parse. The authoritative repaint must still fill every row.
      const rapidSizes = [[390, 844], [320, 720], [700, 390], [479, 847]]
      for (let index = 0; index < 40; index++) {
        const [width, height] = rapidSizes[index % rapidSizes.length]
        await reflow.page.setViewportSize({ width, height })
      }
      await reflow.page.waitForTimeout(200)
      assert.deepEqual(reflow.errors, [], 'rapid responsive rotation caused a browser error')
      await assertReflow()
      await showAuxiliaryKeys(reflow.page)
      await reflow.page.evaluate(() => {
        Object.defineProperty(window.visualViewport, 'height', { configurable: true, value: 360 })
        window.visualViewport.dispatchEvent(new Event('resize'))
      })
      await expect.poll(() => reflow.page.locator('.keybar').evaluate(el => el.getBoundingClientRect().bottom)).toBe(360)
      await expect(reflow.page.getByRole('region', { name: '本地输入' })).toHaveCount(0)
      const keyboardMetrics = await metrics(reflow.page)
      assert.ok(keyboardMetrics.height / keyboardMetrics.rowHeight >= 4, `terminal shorter than 4 rows with keyboard and keybar: ${JSON.stringify(keyboardMetrics)}`)
      await hideAuxiliaryKeys(reflow.page)
      await expect.poll(() => reflow.page.getByRole('button', { name: '发送', exact: true }).evaluate(el => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(360)
      await assertReflow()
      await expect.poll(() => reflow.messages.filter(m => m.t === 'terminal.resize_v2').length).toBeGreaterThan(0)
      assert.equal(reflow.messages.filter(m => m.t === 'terminal.open').length, openCount, 'rotation or keyboard reopened the responsive terminal')
      // A software keyboard only covers the controlled pane: while an input has
      // focus, a shorter visual viewport keeps the task rows and pans instead.
      await reflow.page.evaluate(() => { delete window.visualViewport.height; window.visualViewport.dispatchEvent(new Event('resize')) })
      await assertReflow()
      const resizesNow = () => reflow.messages.filter(m => m.t === 'terminal.resize_v2').length
      const rows = async () => { const m = await metrics(reflow.page); return Math.round(m.screenHeight / m.rowHeight) }
      const composerInput = reflow.page.getByRole('textbox', { name: '本地输入内容' })
      await composerInput.focus()
      // The keybar step above sends its restore resize after the settle delay; count from after it.
      const beforeKeyboard = await settledCount(reflow.page, resizesNow)
      const rowsBefore = await rows()
      await reflow.page.evaluate(() => {
        Object.defineProperty(window.visualViewport, 'height', { configurable: true, value: 420 })
        window.visualViewport.dispatchEvent(new Event('resize'))
      })
      await expect(reflow.page.locator('.workbench')).toHaveClass(/workbench-keyboard/)
      await reflow.page.waitForTimeout(600)
      assert.equal(resizesNow(), beforeKeyboard, 'software keyboard resized the controlled task')
      assert.equal(await rows(), rowsBefore, 'software keyboard changed the terminal rows')
      await reflow.page.evaluate(() => { delete window.visualViewport.height; window.visualViewport.dispatchEvent(new Event('resize')) })
      await composerInput.blur()
      await expect(reflow.page.locator('.workbench')).not.toHaveClass(/workbench-keyboard/)
      await reflow.page.waitForTimeout(600)
      assert.equal(resizesNow(), beforeKeyboard, 'closing the software keyboard resized the controlled task')
      if (name === 'chromium') {
        // A real two-finger pinch changes the local font once on release; the
        // controller then sends one resize for the new font, not one per move.
        const cdp = await reflow.context.newCDPSession(reflow.page)
        const box = await reflow.page.locator('.terminal-viewport').boundingBox()
        const cx = box.x + box.width / 2, cy = box.y + box.height / 2
        const points = (spread) => [{ x: cx - spread, y: cy, id: 1 }, { x: cx + spread, y: cy, id: 2 }]
        const beforePinch = resizesNow()
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: points(30) })
        for (const spread of [45, 60, 75, 90]) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: points(spread) })
        assert.match(await reflow.page.locator('.terminal-host').evaluate((el) => el.style.transform), /^scale\(/, 'pinch has no live preview')
        await reflow.page.waitForTimeout(400)
        assert.equal(resizesNow(), beforePinch, 'pinch resized the task before the fingers lifted')
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
        await expect.poll(async () => (await metrics(reflow.page)).font).toBe(26)
        assert.equal(await reflow.page.evaluate(() => visualViewport.scale), 1, 'pinch over the terminal zoomed the page')
        await expect.poll(resizesNow).toBe(beforePinch + 1)
        await reflow.page.waitForTimeout(400)
        assert.equal(resizesNow(), beforePinch + 1, 'one pinch sent more than one resize')
        const saved = await reflow.page.evaluate(() => JSON.parse(localStorage.getItem('herdrx.terminal-display.v3')))
        assert.equal(Object.values(saved).filter((profile) => profile.mode === 'fixed' && profile.fontSize === 26).length, 1, `pinch was not saved to exactly one profile: ${JSON.stringify(saved)}`)
        await cdp.detach()
      }
      assert.deepEqual(reflow.errors, [])
      await reflow.context.close()

      for (const [width, height, touch] of [[320, 720, true], [390, 844, true], [479, 847, true], [844, 390, true], [768, 1024, true], [1024, 768, true], [720, 450, false]]) {
        const fixtureOptions = { viewport: { width, height }, deviceScaleFactor: touch ? 2 : 1, hasTouch: touch, ...(name !== 'firefox' ? { isMobile: touch } : {}) }
        const f = await fixture(browser, fixtureOptions)
        const compact = width < 768 || (touch && width < 1024 && height <= 600)
        if (compact) {
          await f.page.evaluate(() => localStorage.setItem('herdrx.sidebar-open', 'false'))
          await f.page.reload()
          await expect(f.page.locator('.xterm-rows').first()).toContainText('Terminal', { timeout: FIRST_FRAME_TIMEOUT_MS })
          await expect(f.page.locator('.workbench')).not.toHaveClass(/workbench-sidebar-closed/)
        }
        await expect(f.page.locator('.terminal-pane')).toHaveCount(1)
        await assertNoReservedHeaders(f.page)
        if (compact) {
          // Phones default to auto 13 px: the complete grid or its width when that stays
          // at 9 px or more, otherwise the readable 13 px frame that pans.
          const mobileFont = (await metrics(f.page)).font
          assert.ok(mobileFont >= 9 && mobileFont <= 13, `mobile default must remain readable: ${mobileFont}`)
          await expect(f.page.locator('.display-toolbar')).toHaveCount(0)
          assert.ok((await f.page.locator('.session-header').boundingBox()).height <= 49, 'session header must remain one row')
          await expect(f.page.getByRole('button', { name: '会话操作', exact: true })).toBeVisible()
          const terminalBox = await f.page.locator('.terminal-viewport').boundingBox()
          await expect(f.page.getByRole('region', { name: '本地输入' })).toBeVisible()
          await expect(f.page.getByRole('button', { name: '发送', exact: true })).toBeVisible()
          assert.ok(terminalBox.height >= (height < 500 ? 64 : 160), `mobile terminal was collapsed: ${JSON.stringify(terminalBox)}`)
          await expect(f.page.locator('.keybar')).toHaveCount(0)
          const foldedComposer = await f.page.locator('.composer').boundingBox()
          assert.ok(Math.abs(foldedComposer.y + foldedComposer.height - height) <= 1, 'folded auxiliary keys must not reserve bottom space')
          await showAuxiliaryKeys(f.page)
          const keybar = await f.page.locator('.keybar').boundingBox()
          assert.ok(Math.abs(keybar.y + keybar.height - height) <= 1, 'keyboard toolbar must stay at the viewport bottom')
          if (height < 500) {
            await expect(f.page.getByRole('region', { name: '本地输入' })).toHaveCount(0)
            const openTerminal = await f.page.locator('.terminal-viewport').boundingBox()
            assert.ok(openTerminal.height >= 64, `short-layout terminal collapsed with keybar: ${JSON.stringify(openTerminal)}`)
          } else {
            const composer = await f.page.locator('.composer').boundingBox()
            const send = await f.page.getByRole('button', { name: '发送', exact: true }).boundingBox()
            assert.ok(composer.y + composer.height <= keybar.y + 1, 'composer covered the auxiliary keys')
            assert.ok(send.y + send.height <= height + 1 && send.x + send.width <= width + 1, 'send button was covered or overflowed')
            // 辅助键栏开着时点本地输入框：键盘让视口变矮后，输入框仍要显示并保持焦点。
            const composerInput = f.page.getByRole('textbox', { name: '本地输入内容' })
            await composerInput.focus()
            await f.page.evaluate(() => {
              Object.defineProperty(window.visualViewport, 'height', { configurable: true, value: 360 })
              window.visualViewport.dispatchEvent(new Event('resize'))
            })
            await expect(f.page.locator('.workbench')).toHaveClass(/workbench-short/)
            await expect(composerInput).toBeVisible()
            // WebKit drops focus from a hidden input only after a few hundred ms.
            await f.page.waitForTimeout(600)
            await expect(composerInput).toBeFocused()
            const keys = await f.page.locator('.keybar').boundingBox()
            const sendAbove = await f.page.getByRole('button', { name: '发送', exact: true }).boundingBox()
            assert.ok(keys.y + keys.height <= 361 && sendAbove.y + sendAbove.height <= keys.y + 1, `local box or keys under the keyboard: ${JSON.stringify({ keys, sendAbove })}`)
            await f.page.evaluate(() => { delete window.visualViewport.height; window.visualViewport.dispatchEvent(new Event('resize')) })
            await composerInput.blur()
          }
          if (height >= 500) {
            assert.equal(f.messages.some(m => m.responsive || m.resize_remote || m.op === 4 || m.t === 'terminal.control.acquire' || m.t === 'terminal.resize_v2'), false, 'mobile opening must not claim remote geometry')
            await setDisplayMode(f.page, 'fixed')
            await controlTaskSize(f.page)
            await expect.poll(async () => (await metrics(f.page)).font).toBe(13)
          }
        }
        await openPaneTools(f.page)
        await assertContained(f.page, ['.hostbar', '.session-header', '.display-toolbar', '.terminal-titlebar', '.terminal-viewport', '.keybar', '.composer', '.hostbar button', '.session-header button', '.display-toolbar button', '.terminal-titlebar button', '.composer-send'])
        if (touch) {
          const sizes = await f.page.locator('.session-header button, .display-toolbar button, .terminal-titlebar button').evaluateAll((els) => els.filter((el) => el.getClientRects().length).map((el) => ({ width: el.getBoundingClientRect().width, height: el.getBoundingClientRect().height })))
          const min = height < 500 ? 32 : 44
          assert.ok(sizes.every((s) => s.height >= min && s.width >= min), `touch target smaller than ${min}px: ${JSON.stringify(sizes)}`)
        }
        await closePaneTools(f.page)
        await screenshot(f.page, `${name}-${width}x${height}`)
        if (name === 'chromium' && width === 390) {
          await releaseTaskSize(f.page)
          await setDisplayMode(f.page, 'fixed')
          // Releasing preserves the last remote grid. Enlarge the local font
          // explicitly so this remains a real horizontal-panning regression.
          await openSettings(f.page)
          await setSlider(f.page, '终端字号', 18)
          await f.page.getByRole('button', { name: '完成', exact: true }).click()
          await expect.poll(async () => { const m = await metrics(f.page); return m.contentWidth - m.width }).toBeGreaterThan(40)
          await touchAndKeyboardChecks(f.context, f.page)
          await controlTaskSize(f.page)
        }
        await openSettings(f.page)
        await expect(f.page.getByRole('slider', { name: '终端字号', exact: true })).toBeVisible()
        await setSlider(f.page, '终端字号', 18)
        await f.page.getByRole('button', { name: '完成', exact: true }).click()
        await expect.poll(async () => (await metrics(f.page)).font).toBe(18)
        await f.page.reload()
        await expect.poll(async () => (await metrics(f.page)).font, { timeout: FIRST_FRAME_TIMEOUT_MS }).toBe(18)
        const assertNoPageError = (step) => {
          assert.deepEqual(f.errors, [], `${name} ${width}x${height} ${step}: ${f.errors.join(' | ')}`)
        }
        if (compact) {
          await navigateInApp(f.page, '/h/display-test?pane=p2&terminal=1')
          await expect(f.page.locator('.session-header')).toContainText('终端 2')
          await clickPaneTool(f.page, '终端操作')
          await expect(f.page.getByRole('menu')).toBeVisible()
          await f.page.keyboard.press('Escape')
          await clickPaneTool(f.page, '查看终端历史')
          await expect(f.page.getByRole('toolbar', { name: '终端历史导航' })).toBeVisible()
          await expect(f.page.locator('.xterm-rows')).toContainText('history line')
          assertNoPageError('after history snapshot')
          await f.page.getByRole('button', { name: '上一屏', exact: true }).click()
          await f.page.getByRole('button', { name: '返回实时', exact: true }).click()
          await expect(f.page.locator('.xterm-rows')).toContainText('Terminal')
          assertNoPageError('after return to live')
        }
        await assertTerminalRecovery(f, compact ? 'p2' : 'p1')
        assertNoPageError('after terminal recovery')
        if (compact) {
          // 横屏也能打开会话菜单，手机在这里新建终端。
          await f.page.getByRole('button', { name: '会话操作', exact: true }).click()
          await expect(f.page.getByRole('menuitem', { name: '在此工作区新建终端' })).toBeVisible()
          await f.page.keyboard.press('Escape')
          await expect(f.page.getByRole('menuitem', { name: '在此工作区新建终端' })).toHaveCount(0)
        }
        assert.deepEqual(f.errors, [], `${name} ${width}x${height} compact loop: ${f.errors.join(' | ')}`)
        await f.context.close()
      }
      console.log(`${name}: floating tools over the in-place terminal, single pane and narrow window, font/zoom persistence, native application wheel, repeated history wheel, LF snapshots, unchanged terminal connection/grid, 40 rapid responsive rotations, panning, fit, keyboard dialog, phone portrait/landscape, tablet, 200% equivalent layout and touch controls passed`)
    } finally { await browser.close() }
  }
} finally { await new Promise((done) => server.close(done)) }
