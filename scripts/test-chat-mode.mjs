#!/usr/bin/env node
// Isolated browser regression for the chat view in both workbench modes. Uses a fake workbench
// WebSocket (terminal stream), a fake guarded `.../prompt` send endpoint and a fake owner-authenticated
// `.../transcript` HTTP endpoint; never connects to a real Herdr host, pane, PTY,
// user session, or any real Agent session log.
//
// The chat view's only data source is the structured transcript endpoint, **not**
// `pane.read` terminal text, so this script pins that invariant: entering the chat
// view must issue zero `pane.read` calls, must not auto-bind the single candidate,
// and the answers on screen must come from the transcript fixture.
//
// Web UI (default): a Claude pane opens straight into the chat view; the session
// header's 终端 button opens the terminal in place and 对话 returns to the chat
// view. A Codex pane has no chat view and shows its read-only screen.
//
// Web Shell: the view toggle is a single `role="switch"` (aria-label 对话视图) in
// each pane header. This script pins its geometry (the switch stays inside the
// pane at narrow widths and never intersects the agent name), that switching
// views never reopens the terminal stream, and that two Claude panes side by side
// each read, bind and send only their own transcript.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile, mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { chromium, firefox, webkit, expect } from '../web/node_modules/@playwright/test/index.mjs'
import { enterShellMode, servePanePrompt } from './browser-controls.mjs'

const dist = fileURLToPath(new URL('../web/dist/', import.meta.url))
const artifacts = process.env.HERDRX_CHAT_ARTIFACTS
const host = { id: 'chat-test', name: '对话测试', transport: 'ssh' }
// ── transcript 假数据（冻结契约的字段形状，见 web/src/lib/structuredChatTypes.ts） ──
// p3 是第二个 Claude pane，只出现在 Shell 并排隔离用的 claudePair 快照里。
const AGENTS = { p1: 'claude', p2: 'codex', p3: 'claude' }
const SESSIONS = { p1: 'aaaa1111-2222-4333-8444-555555555555', p2: 'bbbb2222-3333-4444-8555-666666666666', p3: 'cccc3333-4444-4555-8666-777777777777' }
const candidatesFor = (pane) => [{ id: `candidate-${pane}`, agent: AGENTS[pane], session_id: SESSIONS[pane], updated_at: '2026-09-13T05:00:00.000Z' }]
// 一轮真实问答：用户提问、助手 Markdown 正文 + 工具调用、工具结果、助手收尾。
const QA = [
  { id: 'u1', role: 'user', at: '2026-09-13T05:00:00.000Z', blocks: [{ type: 'text', text: '把 header 高度改成 44' }] },
  { id: 'a1', role: 'assistant', at: '2026-09-13T05:00:01.000Z', blocks: [
    { type: 'text', text: '先跑一遍构建：\n\n```sh\nmake web-build\ngo test ./...\n```\n' },
    { type: 'tool-call', call_id: 'call-1', name: 'Edit', input: { file_path: '/workspace/example/web/src/styles.css', old_string: 'height: 40px', new_string: 'height: 44px' } },
  ] },
  { id: 't1', role: 'tool', at: '2026-09-13T05:00:02.000Z', blocks: [{ type: 'tool-result', call_id: 'call-1', output: 'updated', is_error: false }] },
  { id: 'a2', role: 'assistant', at: '2026-09-13T05:00:03.000Z', blocks: [{ type: 'text', text: '已改成 44 并补了测试。' }] },
]
// 每次 fixture 重置：transcript 请求记录 + 终端发送过的文本（模拟 Agent 写盘后再被增量读到）。
let transcriptMode = 'ok'
const transcriptLog = []
const sentTexts = []
// 一个 tab 里左右并排的两个 pane。
const snapshotOf = (paneIDs) => ({
  protocol: 1, version: 'test', focused_workspace_id: 'w1', focused_tab_id: 't1', focused_pane_id: 'p1',
  workspaces: [{ workspace_id: 'w1', active_tab_id: 't1', label: '对话测试', number: 1, pane_count: paneIDs.length, tab_count: 1, agent_status: 'idle' }],
  tabs: [{ workspace_id: 'w1', tab_id: 't1', label: '开发终端', number: 1, pane_count: paneIDs.length, agent_status: 'idle' }],
  panes: paneIDs.map((id) => ({ workspace_id: 'w1', tab_id: 't1', pane_id: id, label: `终端 ${id.slice(1)}`, cwd: '/workspace/example', terminal_id: `term${id.slice(1)}`, revision: 1, agent_status: 'idle', agent: AGENTS[id] })),
  layouts: [{ workspace_id: 'w1', tab_id: 't1', area: { x: 0, y: 0, width: 160, height: 40 }, focused_pane_id: 'p1', splits: [], zoomed: false, panes: paneIDs.map((id, i) => ({ pane_id: id, rect: { x: i * 80, y: 0, width: 80, height: 40 } })) }],
  agents: [],
})
const snapshot = snapshotOf(['p1', 'p2'])
const claudePair = snapshotOf(['p1', 'p3'])
const ansi = Array.from({ length: 24 }, (_, i) => `\x1b[${i + 1};1HChat terminal ${i}`).join('')
const sendJSON = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
// 当前 fixture 的发送替身（见 servePanePrompt）；同一时刻只有一个 fixture 在用。
let promptHandler = null
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost')
  const path = url.pathname
  if (await servePanePrompt(req, res, path, promptHandler)) return
  const transcript = path.match(/^\/api\/hosts\/chat-test\/panes\/(p\d+)\/transcript$/)
  if (transcript) {
    const pane = transcript[1]
    const query = Object.fromEntries(url.searchParams)
    transcriptLog.push({ pane, session: query.session, before: query.before, cursor: query.cursor })
    if (transcriptMode === 'error') return sendJSON(res, 500, { code: 'internal_error', error: '读取会话记录失败' })
    if (transcriptMode === 'unsupported') return sendJSON(res, 200, { supported: false, reason: 'unsupported_transport', messages: [] })
    if (!query.session) return sendJSON(res, 200, { supported: true, agent: AGENTS[pane], candidates: candidatesFor(pane), messages: [] })
    // 终端里刚发出去的文本，模拟成 Agent 下一轮写盘后被增量游标读到的新记录。
    // 提交是两腿，只有带正文的那一腿会被记成一条用户消息；回车腿 text 为空，
    // 若也照抄成一条记录就会凭空多出一个空气泡（真实记录里不存在这种条目）。
    // 只回显发到这个 pane 的文本：每个 pane 的 Agent 只写自己的会话记录。
    const submitted = sentTexts.filter((item) => item.text && item.pane === pane)
    const echoed = submitted.map((item, index) => ({ id: `sent-${index + 1}`, role: 'user', at: '2026-09-13T05:00:09.000Z', blocks: [{ type: 'text', text: item.text }] }))
    return sendJSON(res, 200, { supported: true, agent: AGENTS[pane], session_id: SESSIONS[pane], binding: 'selected', messages: QA.concat(echoed), skipped: 0, has_more: false })
  }
  const json = path === '/api/bootstrap/status' ? { required: false } : path === '/api/me' ? { user: { id: 'chat-user', email: 'chat@example.test', display_name: 'Chat', role: 'admin' }, csrf_token: 'chat-fixture', session_id: 'chat-session' } : path === '/api/me/workbench-session' ? { session: null } : path === '/api/hosts/' ? { hosts: [host] } : path === '/api/hosts/chat-test/' ? { host } : null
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

// shell: true 进 Web Shell 模式，所有 pane 先显示终端；否则是默认的 Web UI，直接打开 pane 的会话页。
async function fixture(browser, options, { mode = 'ok', sendDelayMs = 300, fixtureSnapshot = snapshot, pane = 'p1', shell = false } = {}) {
  transcriptMode = mode
  transcriptLog.length = 0
  sentTexts.length = 0
  const context = await browser.newContext(options)
  if (shell) await enterShellMode(context)
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base })
  const page = await context.newPage()
  page.setDefaultTimeout(10_000)
  const messages = [], errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  // 对话输入经服务端 POST …/prompt 发送：服务端先读屏防护，再按“正文 + 回车”两腿送入。
  promptHandler = async (pane, body) => {
    const { text, submit } = body
    sentTexts.push({ pane, text, submit })
    await new Promise((resolve) => setTimeout(resolve, sendDelayMs))
    return { delivered: 'sent' }
  }
  await page.routeWebSocket('**/api/hosts/*/ws', (ws) => {
    let nextStreamID = 0
    ws.onMessage((raw) => {
      if (typeof raw !== 'string') {
        const data = Buffer.from(raw)
        messages.push({ op: data[2], stream_id: data.readUInt32LE(4) })
        return
      }
      const message = JSON.parse(raw)
      messages.push(message)
      if (message.t === 'hello') {
        ws.send(JSON.stringify({ t: 'server_info' }))
        ws.send(JSON.stringify({ t: 'conn', state: 'ready' }))
        ws.send(JSON.stringify({ t: 'snapshot', snapshot: fixtureSnapshot }))
      } else if (message.t === 'terminal.open') {
        const bytes = Buffer.from(ansi)
        const frame = Buffer.alloc(20 + bytes.length)
        frame.set([0x74, 1, 1, 1])
        const streamID = ++nextStreamID
        frame.writeUInt32LE(streamID, 4)
        frame.writeBigUInt64LE(1n, 8)
        frame.writeUInt16LE(80, 16)
        frame.writeUInt16LE(24, 18)
        bytes.copy(frame, 20)
        ws.send(JSON.stringify({ t: 'terminal.opened', id: message.id, stream_id: streamID }))
        ws.send(frame)
      } else if (message.t === 'call' && message.method === 'pane.read') {
        // 对话视图不该走这条路；这里仍给出应答，好让「有没有发生」能被断言出来。
        ws.send(JSON.stringify({ t: 'result', id: message.id, result: { read: { text: 'chat-read-line-1\nchat-read-line-2\n构建完成' } } }))
      } else if (message.t === 'call') {
        ws.send(JSON.stringify({ t: 'result', id: message.id, result: {} }))
      }
    })
  })
  if (shell) {
    await page.goto(`${base}/h/chat-test`)
    await expect(page.locator('.xterm-rows').first()).toContainText('Chat terminal')
  } else {
    await page.goto(`${base}/h/chat-test?pane=${pane}`)
  }
  return { context, page, messages, errors, transcript: transcriptLog, sent: sentTexts }
}

// Every fixture closes its own browser context on success and on failure so a
// failed assertion can never leave a browser holding the event loop open.
async function withFixture(browser, options, fixtureOptions, body) {
  const f = await fixture(browser, options, fixtureOptions)
  try { return await body(f) } finally { await f.context.close() }
}

async function screenshot(page, name, fullPage = true) {
  if (!artifacts) return
  await mkdir(artifacts, { recursive: true })
  await page.screenshot({ path: join(artifacts, name + '.png'), fullPage })
}

const calls = (messages, method) => messages.filter((item) => item.t === 'call' && item.method === method)
const opens = (messages) => messages.filter((item) => item.t === 'terminal.open').length

// 会话记录的操作在标题栏的「会话操作」菜单里。
async function sessionMenu(page) {
  await page.getByRole('button', { name: '会话操作', exact: true }).click()
  return page.getByRole('menu', { name: '会话操作' })
}

// 两种模式进出对话视图、刷新会话记录的入口不同，对话视图本身的断言共用。
const UI = {
  label: 'ui',
  shell: false,
  // Claude 会话页直接就是对话视图。
  async open() {},
  async refresh(page) { await (await sessionMenu(page)).getByRole('menuitem', { name: '刷新会话记录' }).click() },
  fallback: '打开终端',
  terminal: (page) => page.locator('.console-terminal .xterm-rows'),
}
const SHELL = {
  label: 'shell',
  shell: true,
  // pane header（手机上是顶栏）里的视图开关。
  async open(page) {
    const toggle = page.getByRole('switch', { name: '对话视图' }).first()
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-checked', 'true')
  },
  // pane 里没有会话标题栏，对话视图自己画一行标题挂这些操作。
  async refresh(page) { await page.getByRole('region', { name: '对话视图' }).getByRole('button', { name: '刷新会话记录' }).click() },
  fallback: '切回终端',
  terminal: (page) => page.locator('.xterm-rows').first(),
}

// The pane header is the fix: the switch lives in the flow next to the agent
// name instead of being absolutely positioned over it.
async function paneHeaderGeometry(page, index = 0) {
  return page.evaluate((i) => {
    const pane = document.querySelectorAll('.terminal-pane')[i]
    if (!pane) return null
    const box = (el) => { if (!el || !el.getClientRects().length) return null; const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height } }
    const toggle = pane.querySelector('.pane-view-toggle')
    return { pane: box(pane), header: box(pane.querySelector('.pane-header')), toggle: box(toggle), name: box(pane.querySelector('.pane-header-name')), viewport: box(pane.querySelector('.terminal-viewport')), checked: toggle ? toggle.getAttribute('aria-checked') : null }
  }, index)
}

const intersects = (a, b) => Boolean(a && b) && a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5
const inside = (inner, outer, tolerance = 0.6) => Boolean(inner && outer) && inner.left >= outer.left - tolerance && inner.right <= outer.right + tolerance && inner.top >= outer.top - tolerance && inner.bottom <= outer.bottom + tolerance

function assertHeaderGeometry(geometry, label) {
  assert.ok(geometry && geometry.pane && geometry.header && geometry.toggle, `${label}: pane header or view toggle is missing`)
  assert.ok(inside(geometry.header, geometry.pane), `${label}: pane header escapes the pane`)
  assert.ok(inside(geometry.toggle, geometry.header), `${label}: view toggle escapes the pane header`)
  assert.ok(inside(geometry.toggle, geometry.pane), `${label}: view toggle escapes the pane`)
  assert.ok(geometry.toggle.width >= 24 && geometry.toggle.height >= 16, `${label}: view toggle collapsed`)
  assert.ok(!intersects(geometry.name, geometry.toggle), `${label}: agent name overlaps the view toggle ${JSON.stringify(geometry)}`)
  assert.ok(!geometry.viewport || geometry.viewport.top >= geometry.header.bottom - 1, `${label}: terminal viewport overlaps the pane header`)
}

// Phones move the switch into the top bar and give the pane header row to the terminal.
async function assertCompactToggle(page, label) {
  const g = await page.evaluate(() => {
    const box = (el) => { if (!el || !el.getClientRects().length) return null; const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height } }
    const pane = document.querySelector('.terminal-pane')
    return { topbar: box(document.querySelector('.mobile-topbar')), toggle: box(document.querySelector('.mobile-topbar .pane-view-toggle')), header: box(pane?.querySelector('.pane-header')), pane: box(pane), body: box(pane?.querySelector('.pane-body')), width: innerWidth }
  })
  assert.ok(g.topbar && g.toggle && g.pane && g.body, `${label}: top bar view toggle is missing ${JSON.stringify(g)}`)
  assert.ok(inside(g.toggle, g.topbar), `${label}: view toggle escapes the top bar`)
  assert.ok(g.toggle.left >= -0.6 && g.toggle.right <= g.width + 0.6, `${label}: view toggle escapes the viewport`)
  assert.ok(g.toggle.width >= 32 && g.toggle.height >= 32, `${label}: view toggle collapsed ${JSON.stringify(g.toggle)}`)
  assert.equal(g.header, null, `${label}: phone pane still reserves a header row`)
  assert.ok(Math.abs(g.body.top - g.pane.top) <= 1, `${label}: pane body does not start at the pane top`)
}

// Pane pixel width is linear in viewport width, so two probes give the slope and
// the intercept (the sidebar) and we can aim a split pane at an exact width.
async function paneWidthAt(page, width, height) {
  await page.setViewportSize({ width, height })
  await page.waitForTimeout(150)
  return page.evaluate(() => document.querySelector('.terminal-pane')?.getBoundingClientRect().width || 0)
}

async function aimPaneWidth(page, target, height) {
  // Secant iteration: the first two probes bracket the (locally linear) relation
  // between viewport width and pane width, then each step re-measures.
  let previousWidth = 1100, previousPane = await paneWidthAt(page, previousWidth, height)
  let width = 1300, pane = await paneWidthAt(page, width, height)
  for (let attempt = 0; attempt < 5 && Math.abs(pane - target) > 1; attempt++) {
    const slope = (pane - previousPane) / (width - previousWidth)
    if (!(Math.abs(slope) > 0.05)) break
    const next = Math.min(Math.max(Math.round(width + (target - pane) / slope), 768), 2400)
    if (next === width) break
    previousWidth = width; previousPane = pane
    width = next; pane = await paneWidthAt(page, width, height)
  }
  return { width, actual: pane }
}

const mobile = { viewport: { width: 390, height: 844 }, hasTouch: true, deviceScaleFactor: 2 }
const narrow = { viewport: { width: 400, height: 720 }, hasTouch: true }
const desktop = { viewport: { width: 1280, height: 800 } }

// 低内存机器上限制渲染进程与堆大小，避免浏览器自身被 OOM 掉。
const launchArgs = ['--disable-gpu', '--disable-software-rasterizer', '--renderer-process-limit=2', '--js-flags=--max-old-space-size=384']
const engines = process.env.HERDRX_TEST_ENGINES?.split(',') || ['chromium']
try {
  for (const name of engines) {
    const browser = await ({ chromium, firefox, webkit })[name].launch({ headless: true, args: launchArgs })
    try {
      // 桌面：Claude 会话直接是对话视图；会话记录、发送与原地终端。
      await withFixture(browser, desktop, {}, async (desk) => {
        const chat = desk.page.getByRole('region', { name: '对话视图' })
        await expect(chat).toBeVisible()
        await expect(chat.getByRole('note')).toContainText('这里的回答来自 Agent 写下的会话记录')
        await expect(chat.getByRole('note')).toContainText('请选择此终端的会话记录')
        // 数据源是 owner 认证的会话记录端点，不是终端屏幕文本。
        await expect(chat.getByRole('heading', { name: '选择此终端的会话记录' })).toBeVisible()
        await expect.poll(() => desk.transcript.length).toBeGreaterThan(0)
        assert.equal(calls(desk.messages, 'pane.read').length, 0, 'chat view read terminal text through pane.read')
        assert.equal(opens(desk.messages), 0, 'the chat view opened a terminal stream')
        // 绝不自动绑定唯一候选：没点之前一条记录都不能出现。
        await expect(chat.locator('.chat-turn')).toHaveCount(0)
        await expect(chat.locator('.chat-message')).toHaveCount(0)

        // 显式选择后才显示逐轮问答。
        await chat.getByRole('button', { name: /aaaa1111/ }).click()
        await expect(chat.locator('.chat-turn')).toHaveCount(1)
        await expect(chat.locator('.chat-message-user .chat-bubble')).toHaveText('把 header 高度改成 44')
        await expect(chat.getByText('已改成 44 并补了测试。')).toBeVisible()
        // 已结束的一轮把中间过程（文字 + 工具）收成一行「已工作 3 秒 · 编辑 1 个文件」，最终回复留在外面。
        const fold = chat.getByRole('button', { name: '已工作 3 秒 · 编辑 1 个文件' })
        await expect(fold).toHaveAttribute('aria-expanded', 'false')
        await expect(chat.locator('.chat-code')).toHaveCount(0)
        await fold.click()
        // 展开后工具行是「编辑 + 文件 chip + 增删行数」，点开就地看 diff。
        const edit = chat.locator('.chat-action[data-tool="Edit"]')
        await expect(edit.locator('.chat-file-chip')).toHaveText('styles.css')
        await expect(edit.locator('.chat-diff-stat')).toHaveText('+1-1')
        await expect(edit.locator('.chat-diff')).toHaveCount(0)
        await edit.getByRole('button', { name: /编辑 styles.css/ }).click()
        await expect(edit.locator('.chat-diff-row[data-type="add"]')).toContainText('height: 44px')
        await expect(edit.locator('.chat-diff-row[data-type="del"]')).toContainText('height: 40px')
        // 中间文字按 Markdown 渲染，代码块带语言标签、可复制。
        await expect(chat.locator('.chat-work-prose .chat-code-lang')).toHaveText('sh')
        await expect(chat.locator('.chat-work-prose .chat-code-pre')).toContainText('make web-build')
        await chat.locator('.chat-code .chat-copy').first().click()
        await expect.poll(() => desk.page.evaluate(() => navigator.clipboard.readText())).toContain('make web-build')
        await expect((await sessionMenu(desk.page)).getByRole('menuitem', { name: '重新选择会话记录' })).toBeVisible()
        await desk.page.keyboard.press('Escape')
        await screenshot(desk.page, `${name}-desktop-chat`)

        // 工作台底部的本地输入框在对话视图下隐藏，避免两个输入框。
        await expect(desk.page.locator('.workbench-dock')).toHaveCount(0)
        // 对话里的输入框仍可发送；发送经服务端读屏防护后整段提交一次，不注入按键。
        const box = chat.getByRole('textbox', { name: '对话输入内容' })
        await box.fill('请运行测试')
        await box.press('Enter')
        await expect.poll(() => desk.sent.length).toBe(1)
        assert.deepEqual(desk.sent, [{ pane: 'p1', text: '请运行测试', submit: true }], '对话发送没有整段提交一次')
        assert.equal(calls(desk.messages, 'pane.send_input').length, 0, 'chat view typed through the workbench connection')
        assert.equal(calls(desk.messages, 'pane.send_keys').length, 0, 'chat view injected raw keys into the terminal')
        // 送达 ≠ 远端已执行：状态文案必须说清楚。
        await expect(chat.getByText(/不代表远端程序已执行成功/).first()).toBeVisible()
        // 发出去的文本随后由 Agent 写盘，增量轮询把它读回来（不本地伪造助手回答）。
        await expect(chat.locator('.chat-bubble').filter({ hasText: '请运行测试' })).toBeVisible()
        await expect(chat.locator('.chat-message-user')).toHaveCount(2)

        // 标题栏的「终端」原地打开终端，「对话」回到对话视图。
        await desk.page.getByRole('main').getByRole('button', { name: '终端', exact: true }).click()
        await expect(desk.page.getByRole('region', { name: '对话视图' })).toHaveCount(0)
        await expect(desk.page.locator('.console-terminal .xterm-rows')).toContainText('Chat terminal')
        await desk.page.getByRole('main').getByRole('button', { name: '对话', exact: true }).click()
        await expect(chat).toBeVisible()
        assert.equal(calls(desk.messages, 'pane.read').length, 0, 'chat view read terminal text through pane.read')
        assert.deepEqual(desk.errors, [])
      })

      // Shell 桌面：pane 级别的终端/对话切换、真实终端文本、发送；切换不重开终端流。
      await withFixture(browser, desktop, { shell: true }, async (desk) => {
        // 视图开关常驻在 pane header 里，不再需要先打开“终端工具”抽屉。
        const paneSwitch = desk.page.getByRole('switch', { name: '对话视图' }).first()
        await expect(paneSwitch).toBeVisible()
        await expect(paneSwitch).toHaveAttribute('aria-checked', 'false')
        await expect(paneSwitch).toHaveAttribute('data-mode', 'terminal')
        // 终端工具抽屉入口保留，开关不在抽屉里。
        await desk.page.getByRole('button', { name: '终端工具', exact: true }).first().click()
        await expect(desk.page.locator('.terminal-titlebar').first()).toBeVisible()
        await expect(desk.page.locator('.terminal-titlebar').getByRole('switch')).toHaveCount(0)
        await desk.page.getByRole('button', { name: '收起终端工具', exact: true }).first().click()
        await expect(desk.page.locator('.terminal-titlebar').first()).toBeHidden()

        const opensBeforeChat = opens(desk.messages)
        await paneSwitch.click()
        await expect(paneSwitch).toHaveAttribute('aria-checked', 'true')
        await expect(paneSwitch).toHaveAttribute('data-mode', 'chat')

        const chat = desk.page.getByRole('region', { name: '对话视图' })
        await expect(chat).toBeVisible()
        await expect(chat.getByRole('note')).toContainText('这里的回答来自 Agent 写下的会话记录')
        await expect(chat.getByRole('heading', { name: '选择此终端的会话记录' })).toBeVisible()
        await expect.poll(() => desk.transcript.length).toBeGreaterThan(0)
        assert.ok(desk.transcript.every((item) => item.pane === 'p1'), 'chat read a pane that is not in the chat view')
        assert.equal(calls(desk.messages, 'pane.read').length, 0, 'chat view read terminal text through pane.read')
        assert.equal(opens(desk.messages), opensBeforeChat, 'entering the chat view reopened the terminal stream')
        await expect(chat.locator('.chat-message')).toHaveCount(0)

        await chat.getByRole('button', { name: /aaaa1111/ }).click()
        await expect(chat.locator('.chat-message-user .chat-bubble')).toHaveText('把 header 高度改成 44')
        await expect(chat.getByText('已改成 44 并补了测试。')).toBeVisible()
        await expect(chat.getByRole('button', { name: '已工作 3 秒 · 编辑 1 个文件' })).toHaveAttribute('aria-expanded', 'false')
        // pane 里没有会话标题栏：重选、刷新和切回终端在对话视图自己的标题行里。
        await expect(chat.getByRole('button', { name: '重新选择会话记录' })).toBeVisible()
        await expect(chat.getByRole('button', { name: '刷新会话记录' })).toBeVisible()
        await expect(chat.getByRole('button', { name: '显示终端' })).toBeVisible()
        await screenshot(desk.page, `${name}-shell-desktop-chat`)

        // 工作台底部的本地输入框在对话视图下隐藏，避免两个输入框。
        await expect(desk.page.locator('.workbench-dock')).toHaveCount(0)
        const box = chat.getByRole('textbox', { name: '对话输入内容' })
        await box.fill('请运行测试')
        await box.press('Enter')
        await expect.poll(() => desk.sent.length).toBe(1)
        assert.deepEqual(desk.sent, [{ pane: 'p1', text: '请运行测试', submit: true }], '对话发送没有整段提交一次')
        assert.equal(calls(desk.messages, 'pane.send_input').length, 0, 'chat view typed through the workbench connection')
        assert.equal(calls(desk.messages, 'pane.send_keys').length, 0, 'chat view injected raw keys into the terminal')
        await expect(chat.locator('.chat-bubble').filter({ hasText: '请运行测试' })).toBeVisible()

        // 切回终端：xterm 仍在，终端流没有被重开。
        await paneSwitch.click()
        await expect(paneSwitch).toHaveAttribute('aria-checked', 'false')
        await expect(desk.page.getByRole('region', { name: '对话视图' })).toHaveCount(0)
        await expect(desk.page.locator('.xterm-rows').first()).toContainText('Chat terminal')
        await desk.page.waitForTimeout(500)
        assert.equal(opens(desk.messages), opensBeforeChat, 'switching back reopened the terminal stream')
        assert.equal(calls(desk.messages, 'pane.read').length, 0, 'chat view read terminal text through pane.read')
        assert.deepEqual(desk.errors, [])
      })

      // Shell：两个 Claude pane 并排，各自的对话视图只读、只绑定、只发送自己的会话（第二个走面板右键菜单这条入口）。
      await withFixture(browser, desktop, { shell: true, fixtureSnapshot: claudePair }, async (iso) => {
        const paneAt = (index) => iso.page.locator('.terminal-pane').nth(index)
        const chatIn = (index) => paneAt(index).getByRole('region', { name: '对话视图' })
        const switches = iso.page.getByRole('switch', { name: '对话视图' })
        await expect(iso.page.locator('.xterm-rows').nth(1)).toContainText('Chat terminal')
        await iso.page.locator('.pane-position').nth(1).click({ button: 'right' })
        await iso.page.getByRole('menuitem', { name: '切换到对话视图' }).click()
        await expect(chatIn(1)).toBeVisible()
        await expect(switches.nth(1)).toHaveAttribute('aria-checked', 'true')
        await expect(switches.nth(0)).toHaveAttribute('aria-checked', 'false')
        await expect(iso.page.getByRole('region', { name: '对话视图' })).toHaveCount(1)
        await expect.poll(() => iso.transcript.length).toBeGreaterThan(0)
        assert.ok(iso.transcript.every((item) => item.pane === 'p3'), 'chat read a pane that is not in the chat view')
        // 候选列表按 pane 隔离：第二个 pane 只看到自己的会话。
        await expect(chatIn(1).getByRole('button', { name: /cccc3333/ })).toBeVisible()
        await expect(chatIn(1).getByRole('button', { name: /aaaa1111/ })).toHaveCount(0)

        // 第一个 pane 也切到对话视图：两个对话视图并排显示，各自只列自己的候选。
        await switches.nth(0).click()
        await expect(iso.page.getByRole('region', { name: '对话视图' })).toHaveCount(2)
        await expect(chatIn(0).getByRole('button', { name: /aaaa1111/ })).toBeVisible()
        await expect(chatIn(0).getByRole('button', { name: /cccc3333/ })).toHaveCount(0)
        await expect(chatIn(1).getByRole('button', { name: /cccc3333/ })).toBeVisible()
        const [left, right] = await Promise.all([chatIn(0).boundingBox(), chatIn(1).boundingBox()])
        assert.ok(left && right && left.x + left.width <= right.x + 1, `the two chat views are not side by side ${JSON.stringify({ left, right })}`)

        // 在一个 pane 里选中会话只绑定这个 pane，另一个 pane 仍停在候选列表。
        await chatIn(0).getByRole('button', { name: /aaaa1111/ }).click()
        await expect(chatIn(0).getByText('已改成 44 并补了测试。')).toBeVisible()
        await expect(chatIn(1).getByRole('heading', { name: '选择此终端的会话记录' })).toBeVisible()
        await expect(chatIn(1).locator('.chat-message')).toHaveCount(0)
        const bound = iso.transcript.filter((item) => item.session)
        assert.ok(bound.length > 0 && bound.every((item) => item.pane === 'p1' && item.session === 'candidate-p1'), `a selection read another pane: ${JSON.stringify(bound)}`)

        // 每个对话视图的输入只发到自己的 pane。
        await chatIn(1).getByRole('textbox', { name: '对话输入内容' }).fill('右边的消息')
        await chatIn(1).getByRole('textbox', { name: '对话输入内容' }).press('Enter')
        await expect.poll(() => iso.sent.length).toBe(1)
        await chatIn(0).getByRole('textbox', { name: '对话输入内容' }).fill('左边的消息')
        await chatIn(0).getByRole('textbox', { name: '对话输入内容' }).press('Enter')
        await expect.poll(() => iso.sent.length).toBe(2)
        assert.deepEqual(iso.sent, [{ pane: 'p3', text: '右边的消息', submit: true }, { pane: 'p1', text: '左边的消息', submit: true }], '对话输入发到了别的 pane')
        await expect(chatIn(0).locator('.chat-bubble').filter({ hasText: '左边的消息' })).toBeVisible()
        await expect(chatIn(0).locator('.chat-bubble').filter({ hasText: '右边的消息' })).toHaveCount(0)
        assert.equal(calls(iso.messages, 'pane.read').length, 0, 'chat view read terminal text through pane.read')
        await screenshot(iso.page, `${name}-shell-two-claude-panes`)

        // 第二个 pane 切回终端，第一个 pane 的对话不受影响。
        await iso.page.locator('.pane-position').nth(1).click({ button: 'right' })
        await iso.page.getByRole('menuitem', { name: '切换到终端视图' }).click()
        await expect(iso.page.getByRole('region', { name: '对话视图' })).toHaveCount(1)
        await expect(chatIn(0).getByText('已改成 44 并补了测试。')).toBeVisible()
        await expect(paneAt(1).locator('.xterm-rows')).toContainText('Chat terminal')
        assert.deepEqual(iso.errors, [])
      })

      // Bottom-following must survive same-ID reply growth and composer resizing.
      // The growing reply is the final answer (a2): a1 sits in the folded steps of the finished turn.
      for (const mode of [UI, SHELL]) await withFixture(browser, desktop, { shell: mode.shell }, async ({ page }) => {
        const original = QA[3].blocks[0].text
        try {
          QA[3].blocks[0].text = Array.from({ length: 80 }, (_, i) => `Reply line ${i}`).join('\n\n')
          await mode.open(page)
          const chat = page.getByRole('region', { name: '对话视图' })
          await chat.getByRole('button', { name: /aaaa1111/ }).click()
          const log = chat.getByRole('log')
          const jump = chat.getByRole('button', { name: '跳到底部' })
          const gap = () => log.evaluate((node) => node.scrollHeight - node.scrollTop - node.clientHeight)
          await expect.poll(gap).toBeLessThan(2)
          assert.equal(await log.evaluate((node) => getComputedStyle(node).overflowAnchor), 'none', 'native anchoring competes with tail following')
          // Top notices can change outside transcript polling (e.g. agent status).
          for (let i = 0; i < 4; i++) {
            await log.evaluate((node) => {
              const notice = document.createElement('p')
              notice.dataset.scrollFixture = 'true'
              notice.textContent = 'Synthetic agent status notice'
              node.prepend(notice)
            })
            await expect.poll(gap).toBeLessThan(2)
            await log.locator('[data-scroll-fixture]').evaluate((node) => node.remove())
            await expect.poll(gap).toBeLessThan(2)
          }
          await log.hover()
          await page.mouse.wheel(0, -48)
          await expect.poll(gap).toBeGreaterThan(10)
          await expect(jump).toHaveCount(0)
          const nearBottomTop = await log.evaluate((node) => node.scrollTop)
          QA[3].blocks[0].text += '\n\n' + 'Growing same reply.\n\n'.repeat(40)
          await mode.refresh(page)
          await expect(log).toContainText('Growing same reply.')
          assert.ok(Math.abs(await log.evaluate((node) => node.scrollTop) - nearBottomTop) < 2, 'small upward wheel was undone by polling')
          await expect(jump).toBeVisible()
          await jump.click()
          await expect.poll(gap).toBeLessThan(2)
          await chat.getByRole('textbox').fill('Draft\n'.repeat(8))
          await expect.poll(gap).toBeLessThan(2)
          await expect(jump).toHaveCount(0)
          await log.evaluate((node) => { node.scrollTop -= 300 })
          await expect(jump).toBeVisible()
          const previousTop = await log.evaluate((node) => node.scrollTop)
          QA[3].blocks[0].text += '\n\nWhile reading history.\n\n'.repeat(20)
          await mode.refresh(page)
          await expect(log).toContainText('While reading history.')
          assert.ok(Math.abs(await log.evaluate((node) => node.scrollTop) - previousTop) < 2, 'reply update pulled reader away from history')
          await jump.click()
          await expect.poll(gap).toBeLessThan(2)
          await expect(jump).toHaveCount(0)
        } finally {
          QA[3].blocks[0].text = original
        }
      })

      // Codex 会话没有对话视图，只看画面和终端，也不读会话记录。
      await withFixture(browser, desktop, { pane: 'p2' }, async (codex) => {
        await expect(codex.page.getByRole('region', { name: '画面视图' })).toBeVisible()
        await expect(codex.page.getByRole('region', { name: '对话视图' })).toHaveCount(0)
        assert.ok(codex.transcript.every((item) => item.pane !== 'p2'), 'a Codex pane read its transcript')
        assert.deepEqual(codex.errors, [])
      })

      for (const mode of [UI, SHELL]) {
        // 读取失败时给出错误状态而不是空白外壳，也不回退到终端文本。
        await withFixture(browser, desktop, { mode: 'error', shell: mode.shell }, async (broken) => {
          await mode.open(broken.page)
          const brokenChat = broken.page.getByRole('region', { name: '对话视图' })
          await expect(brokenChat.getByLabel('读取会话记录失败')).toContainText('读取会话记录失败')
          await expect(brokenChat.getByRole('button', { name: '重试' })).toBeVisible()
          await expect(brokenChat.locator('.chat-message')).toHaveCount(0)
          assert.equal(calls(broken.messages, 'pane.read').length, 0, 'chat view fell back to terminal text after a read failure')
          assert.deepEqual(broken.errors, [])
        })

        // 接入方式拿不到受限读取能力时，只显示可执行的降级说明。
        await withFixture(browser, desktop, { mode: 'unsupported', shell: mode.shell }, async (off) => {
          await mode.open(off.page)
          const offChat = off.page.getByRole('region', { name: '对话视图' })
          await expect(offChat.getByLabel('结构化记录不可用')).toContainText('暂不支持结构化会话记录')
          await expect(offChat.getByLabel('结构化记录不可用')).toContainText('当前接入方式或远端环境暂不支持受限读取')
          await expect(offChat.locator('.chat-message')).toHaveCount(0)
          await offChat.getByRole('button', { name: mode.fallback }).click()
          await expect(off.page.getByRole('region', { name: '对话视图' })).toHaveCount(0)
          await expect(mode.terminal(off.page)).toContainText('Chat terminal')
          assert.deepEqual(off.errors, [])
        })
      }

      // Shell 窄 pane 几何：496 / 320 / 280px 的 pane 里，header 中的视图开关
      // 必须留在 pane 内，并且不能与 Agent 名称相交。
      await withFixture(browser, desktop, { shell: true }, async (geo) => {
        for (const [target, height] of [[496, 506], [320, 506], [280, 506]]) {
          const { width, actual } = await aimPaneWidth(geo.page, target, height)
          assert.ok(Math.abs(actual - target) <= 4, `could not size a pane to ${target}px (got ${actual}px at viewport ${width}px)`)
          const geometry = await paneHeaderGeometry(geo.page, 0)
          assertHeaderGeometry(geometry, `${name} pane ${target}px (actual ${Math.round(actual)}px)`)
          // 496px 仍宽于 480px 容器查询阈值，名称必须还在，否则这个断言会变成空转。
          if (target >= 496) assert.ok(geometry.name && geometry.name.width > 0, `${name}: agent name missing at ${Math.round(actual)}px, overlap cannot be verified`)
          await screenshot(geo.page, `${name}-shell-pane-${target}x${height}`, false)
        }
        assert.deepEqual(geo.errors, [])
      })

      // 手机布局的窄窗口：496x506 以及 320 / 280px 宽，对话和输入框都不出界。
      // Shell 的视图开关在顶栏里且不出界，pane 不再留 header 行。
      for (const mode of [UI, SHELL]) for (const [width, height] of [[496, 506], [320, 720], [280, 720]]) {
        await withFixture(browser, { viewport: { width, height }, hasTouch: true }, { shell: mode.shell }, async (tight) => {
          if (mode.shell) {
            const toggle = tight.page.getByRole('switch', { name: '对话视图' }).first()
            await expect(toggle).toBeVisible()
            await expect(toggle).toHaveAttribute('aria-checked', 'false')
            await assertCompactToggle(tight.page, `${name} viewport ${width}x${height}`)
            const overflow = await tight.page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }))
            assert.ok(overflow.scroll <= overflow.client + 1, `shell viewport ${width}x${height} overflows horizontally: ${overflow.scroll} > ${overflow.client}`)
            await screenshot(tight.page, `${name}-shell-viewport-${width}x${height}-terminal`, false)
            await mode.open(tight.page)
          }
          const chat = tight.page.getByRole('region', { name: '对话视图' })
          await chat.getByRole('button', { name: /aaaa1111/ }).click()
          await expect(chat.getByText('已改成 44 并补了测试。')).toBeVisible()
          const overflow = await tight.page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }))
          assert.ok(overflow.scroll <= overflow.client + 1, `viewport ${width}x${height} overflows horizontally: ${overflow.scroll} > ${overflow.client}`)
          const boxRect = await chat.getByRole('textbox', { name: '对话输入内容' }).boundingBox()
          assert.ok(boxRect && boxRect.width > 120, `chat composer collapsed at ${width}px`)
          assert.ok(boxRect.x >= -1 && boxRect.x + boxRect.width <= width + 1, `chat composer escapes the ${width}px viewport`)
          if (mode.shell) await assertCompactToggle(tight.page, `${name} viewport ${width}x${height} (chat)`)
          await screenshot(tight.page, `${name}-${mode.label}-viewport-${width}x${height}-chat`, false)
          assert.deepEqual(tight.errors, [])
        })
      }

      // 400px 窄屏：无横向溢出，输入框和安全区都在。
      for (const mode of [UI, SHELL]) await withFixture(browser, narrow, { shell: mode.shell }, async (tight) => {
        await mode.open(tight.page)
        const tightChat = tight.page.getByRole('region', { name: '对话视图' })
        await tightChat.getByRole('button', { name: /aaaa1111/ }).click()
        await expect(tightChat.getByText('已改成 44 并补了测试。')).toBeVisible()
        const overflow = await tight.page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }))
        assert.ok(overflow.scroll <= overflow.client + 1, `chat view overflows horizontally at 400px: ${overflow.scroll} > ${overflow.client}`)
        const boxRect = await tightChat.getByRole('textbox', { name: '对话输入内容' }).boundingBox()
        assert.ok(boxRect && boxRect.width > 120, 'chat composer collapsed at 400px')
        assert.ok(boxRect.x >= 0 && boxRect.x + boxRect.width <= 401, 'chat composer escapes the 400px viewport')
        await screenshot(tight.page, `${name}-${mode.label}-400-chat`)
        assert.deepEqual(tight.errors, [])
      })

      // 手机：Web UI 的会话页直接是对话视图；Shell 从快捷切换里进入。输入框都可用。
      for (const mode of [UI, SHELL]) await withFixture(browser, mobile, { shell: mode.shell }, async (phone) => {
        if (mode.shell) {
          await phone.page.getByRole('button', { name: '切换工作区或终端', exact: true }).click()
          await phone.page.getByRole('button', { name: /切换到对话视图/ }).click()
        }
        const phoneChat = phone.page.getByRole('region', { name: '对话视图' })
        await phoneChat.getByRole('button', { name: /aaaa1111/ }).click()
        await expect(phoneChat.locator('.chat-message-user .chat-bubble')).toHaveText('把 header 高度改成 44')
        await expect(phoneChat.getByText('已改成 44 并补了测试。')).toBeVisible()
        if (mode.shell) await expect(phone.page.getByRole('switch', { name: '对话视图' }).first()).toHaveAttribute('aria-checked', 'true')
        await phoneChat.getByRole('textbox', { name: '对话输入内容' }).fill('手机发送')
        await phoneChat.getByRole('button', { name: '发送', exact: true }).click()
        // 手机端同样整段提交一次（带回车）。
        await expect.poll(() => phone.sent.length).toBe(1)
        assert.deepEqual(phone.sent, [{ pane: 'p1', text: '手机发送', submit: true }], '手机端没有整段提交一次')
        const phoneOverflow = await phone.page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }))
        assert.ok(phoneOverflow.scroll <= phoneOverflow.client + 1, `mobile chat view overflows horizontally: ${phoneOverflow.scroll} > ${phoneOverflow.client}`)
        await screenshot(phone.page, `${name}-${mode.label}-mobile-chat`)
        assert.deepEqual(phone.errors, [])
      })
    } finally {
      await browser.close()
    }
  }
  console.log('chat view browser smoke passed')
} finally {
  await new Promise((done) => server.close(done))
}
