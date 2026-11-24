#!/usr/bin/env node
// Isolated browser regression for the workbench Web UI mode (the default) and
// its switch to Web Shell. A fake website answers the HTTP API and the
// workbench WebSocket the way the Go server does; it never connects to a real
// Herdr host, pane, PTY or Claude.
//
// Pins: the workbench opens in Web UI mode with sessions grouped by workspace
// in the sidebar and no tab bar; a Claude pane shows the console chat view and
// another pane the read-only screen with a command line and "打开终端";
// the title bar opens the session's terminal in place; switching modes keeps
// the selected pane, sends no Herdr call and survives a reload; the new-session
// page lists launchers with their flags (or falls back to an editable
// `claude`), starts the session once and the first message is sent exactly once
// after Claude turns idle; Shell keeps the tab bar's new menu; a phone starts on
// the task list, opens a session with a back button and a menu sheet, and
// starts new sessions from the list; a question card taller than its limit
// scrolls inside the card on a phone; the phone Shell chat view shows the same
// question card in place of its input, without the floating dialog card;
// desktop 1280 and phone 390 widths have no horizontal overflow and single-line
// buttons.
//
//   HERDRX_UI_MODE_ARTIFACTS=/tmp/ui-mode node scripts/test-web-ui-mode.mjs   # with screenshots
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile, mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { chromium, firefox, webkit, expect } from '../web/node_modules/@playwright/test/index.mjs'
import { servePanePrompt } from './browser-controls.mjs'

const dist = fileURLToPath(new URL('../web/dist/', import.meta.url))
const artifacts = process.env.HERDRX_UI_MODE_ARTIFACTS
const HOST = 'ui-test'
const host = { id: HOST, name: 'UI 测试', transport: 'local' }
const SESSION = 'aaaa1111-2222-4333-8444-555555555555'
const QA = [
  { id: 'u1', role: 'user', at: '2026-11-02T05:00:00.000Z', blocks: [{ type: 'text', text: '把 header 高度改成 44' }] },
  { id: 'a1', role: 'assistant', at: '2026-11-02T05:00:01.000Z', blocks: [{ type: 'text', text: '已改成 44，并补了一条回归测试：\n\n```sh\npnpm --dir web exec vitest run\n```\n' }] },
]
// 选项带说明、超出手机卡片限高的提问；屏幕上另有自由填写和「直接聊」两项。
const QUESTION = { question: '完成的会话在手机上没有提示，要怎么处理？', header: '完成提示', multiSelect: false, options: [
  { label: '加焦点判断', description: '只有窗口真正获得焦点时才记为已看，电脑上开着的页面不会再吞掉手机上的完成提示。' },
  { label: '只改自动化脚本', description: '代码不动，自动化页面改停在不渲染工作台的地址。' },
  { label: '恢复对勾显示', description: '看过的已完成轮次仍显示对勾，不再显示为空闲圆圈。' },
  { label: '先不处理', description: '这次只部署，不改已读逻辑，之后再看。' },
] }
const ASKED = [...QA, { id: 'a2', role: 'assistant', at: '2026-11-02T05:00:02.000Z', blocks: [{ type: 'tool-call', call_id: 'toolu_q1', name: 'AskUserQuestion', input: { questions: [QUESTION] } }] }]
const QUESTION_DIALOG = { fingerprint: 'fp-q1', kind: 'question', title: QUESTION.question, lines: [QUESTION.question], options: [
  ...QUESTION.options.map((option, index) => ({ index: index + 1, label: option.label, selected: index === 0 })),
  { index: 5, label: 'Type something.', selected: false },
  { index: 6, label: 'Chat about this', selected: false },
], free_index: 5, chat_index: 6 }
const LAUNCHERS = { supported: true, launchers: [
  { name: 'cc', bypass: false, fullscreen: false, teammate: false },
  { name: 'xcc', bypass: true, fullscreen: true, teammate: true },
] }
const AGENTS = { supported: true, agents: [
  { kind: 'claude', name: 'Claude Code', command: 'claude', installed: true },
  { kind: 'codex', name: 'Codex', command: 'codex', installed: true },
  { kind: 'pi', name: 'Pi', command: 'pi', installed: false },
  { kind: 'opencode', name: 'OpenCode', command: 'opencode', installed: true },
  { kind: 'cursor', name: 'Cursor', command: 'agent', installed: false },
] }
const pane = (id, tab, patch = {}) => ({ workspace_id: 'w1', tab_id: tab, pane_id: id, terminal_id: `term-${id}`, revision: 1, agent_status: 'idle', cwd: '/workspace/example', ...patch })
const layout = (workspace, tab, ids) => ({ workspace_id: workspace, tab_id: tab, area: { x: 0, y: 0, width: 160, height: 40 }, focused_pane_id: ids[0], splits: [], zoomed: false, panes: ids.map((id, index) => ({ pane_id: id, rect: { x: index * 80, y: 0, width: 80, height: 40 } })) })
const initialSnapshot = () => ({
  protocol: 1, version: 'test', focused_workspace_id: 'w1', focused_tab_id: 't1', focused_pane_id: 'p1',
  workspaces: [{ workspace_id: 'w1', active_tab_id: 't1', label: 'example', number: 1, pane_count: 2, tab_count: 1, agent_status: 'working' }],
  tabs: [{ workspace_id: 'w1', tab_id: 't1', label: '开发', number: 1, pane_count: 2, agent_status: 'working' }],
  panes: [pane('p1', 't1', { agent: 'claude', label: 'Claude' }), pane('p2', 't1', { label: '构建', agent_status: 'working' })],
  layouts: [layout('w1', 't1', ['p1', 'p2'])],
  agents: [{ workspace_id: 'w1', tab_id: 't1', pane_id: 'p1', name: 'claude', agent: 'claude', agent_status: 'idle' }],
})
const screenLines = ['\x1b[0m\x1b[38;5;2m✓\x1b[0m built in 2.1s', '\x1b[0m\x1b[1m\x1b[38;5;1merror\x1b[0m src/app.ts:12 type mismatch', '', '\x1b[0m\x1b[1m\x1b[38;5;4m$ \x1b[0m']
const ansi = Array.from({ length: 24 }, (_, i) => `\x1b[${i + 1};1HShell terminal ${i}`).join('')

// 手机任务列表读的总览：Agent pane 按状态分组，其余是普通终端。
function overviewOf(snapshot) {
  const agentPanes = new Set(snapshot.agents.map((agent) => agent.pane_id))
  const place = (item) => {
    const workspace = snapshot.workspaces.find((entry) => entry.workspace_id === item.workspace_id)
    const tab = snapshot.tabs.find((entry) => entry.tab_id === item.tab_id)
    return { host_id: HOST, host_name: host.name, pane_id: item.pane_id, workspace_id: item.workspace_id, tab_id: item.tab_id, workspace_label: workspace?.label, tab_label: tab?.label, label: item.label, cwd: item.cwd }
  }
  const agents = snapshot.agents.map((agent) => ({ ...place(snapshot.panes.find((item) => item.pane_id === agent.pane_id)), agent: agent.agent, name: agent.name, agent_status: agent.agent_status, attention: agent.agent_status === 'blocked' ? 'needs_you' : agent.agent_status === 'working' ? 'working' : 'seen', state_change_seq: 1 }))
  const terminals = snapshot.panes.filter((item) => !agentPanes.has(item.pane_id)).map(place)
  return { agents, terminals, hosts: [{ host_id: HOST, host_name: host.name, status: 'ok' }], attention_count: agents.filter((agent) => agent.attention === 'needs_you').length }
}

// 每个 fixture 一份状态；同一时刻只有一个 fixture 在用。
let state = null
const sendJSON = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)) }
async function readBody(req) {
  let raw = ''
  for await (const chunk of req) raw += chunk
  return raw ? JSON.parse(raw) : {}
}
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost')
  const path = url.pathname
  if (await servePanePrompt(req, res, path, state?.onPrompt)) return
  // 读启动器会在远程主机上跑 zsh：和真实服务端一样，没有 CSRF 头就拒绝。
  if (path === `/api/hosts/${HOST}/launchers`) {
    if (req.headers['x-csrf-token'] !== 'ui-fixture') return sendJSON(res, 403, { code: 'csrf_failed', error: '缺少 CSRF 头' })
    state.launcherReads++
    return sendJSON(res, 200, state.launchers)
  }
  if (path === `/api/hosts/${HOST}/agents`) {
    if (req.headers['x-csrf-token'] !== 'ui-fixture') return sendJSON(res, 403, { code: 'csrf_failed', error: '缺少 CSRF 头' })
    state.agentReads++
    return sendJSON(res, 200, AGENTS)
  }
  if (req.method === 'POST' && path === `/api/hosts/${HOST}/sessions`) return sendJSON(res, 200, await state.onSession(await readBody(req)))
  if (path === '/api/agents') return sendJSON(res, 200, overviewOf(state.snapshot))
  if (req.method === 'POST' && /^\/api\/hosts\/[^/]+\/panes\/[^/]+\/dialog\/answer$/.test(path)) {
    state.answers.push((await readBody(req)).option_index)
    return sendJSON(res, 200, { ok: true })
  }
  if (/^\/api\/hosts\/[^/]+\/panes\/[^/]+\/dialog$/.test(path)) return sendJSON(res, 200, { dialog: state.question ? QUESTION_DIALOG : null, input_ready: true })
  if (/^\/api\/hosts\/[^/]+\/panes\/[^/]+\/transcript$/.test(path)) {
    return sendJSON(res, 200, { supported: true, agent: 'claude', session_id: SESSION, binding: 'verified', session: 'candidate-p1', messages: url.searchParams.get('cursor') ? [] : state.question ? ASKED : QA, next_cursor: 'c1', has_more: false })
  }
  const json = path === '/api/bootstrap/status' ? { required: false } : path === '/api/me' ? { user: { id: 'ui-user', email: 'ui@example.test', display_name: 'UI', role: 'admin' }, csrf_token: 'ui-fixture', session_id: 'ui-session' } : path === '/api/me/workbench-session' ? { session: null } : path === '/api/hosts/' ? { hosts: [host] } : path === `/api/hosts/${HOST}/` ? { host } : null
  if (json) return sendJSON(res, 200, json)
  if (path.startsWith('/api/')) { res.writeHead(404); res.end(); return }
  try {
    const file = (path.startsWith('/assets/') || path.startsWith('/brand/')) || ['/boot.js', '/sw.js', '/manifest.webmanifest', '/favicon.ico'].includes(path) ? path.slice(1) : 'index.html'
    res.setHeader('content-type', file.endsWith('.js') ? 'application/javascript' : file.endsWith('.css') ? 'text/css' : file.endsWith('.png') ? 'image/png' : file.endsWith('.ico') ? 'image/x-icon' : file.endsWith('.webmanifest') ? 'application/manifest+json' : 'text/html')
    res.end(await readFile(join(dist, file)))
  } catch { res.writeHead(404); res.end() }
})
await new Promise((done) => server.listen(0, '127.0.0.1', done))
const base = `http://127.0.0.1:${server.address().port}`

async function fixture(browser, options, { appearance, launchers = LAUNCHERS, path = `/h/${HOST}`, question = false } = {}) {
  const context = await browser.newContext(options)
  if (appearance) await context.addInitScript((value) => localStorage.setItem('herdrx.workbench-appearance.v1', value), appearance)
  const page = await context.newPage()
  page.setDefaultTimeout(10_000)
  const messages = [], errors = [], prompts = [], sessions = [], sockets = []
  page.on('pageerror', (error) => errors.push(error.message))
  state = {
    snapshot: initialSnapshot(),
    launchers,
    launcherReads: 0,
    agentReads: 0,
    question,
    answers: [],
    onPrompt: async (paneID, body) => { prompts.push({ pane: paneID, ...body }); return { delivered: 'sent' } },
    onSession: async (body) => {
      sessions.push(body)
      if (body.agent) return { workspace_id: 'w2', tab_id: 't2', pane_id: 'p9', session_id: '', launcher: body.launcher, agent: body.agent }
      return { workspace_id: 'w2', tab_id: 't2', pane_id: 'p9', session_id: SESSION, launcher: body.launcher }
    },
  }
  const push = (next) => {
    state.snapshot = next
    for (const ws of sockets) ws.send(JSON.stringify({ t: 'snapshot', snapshot: next }))
  }
  const conn = (value) => { for (const ws of sockets) ws.send(JSON.stringify({ t: 'conn', state: value })) }
  await page.routeWebSocket('**/api/hosts/*/ws', (ws) => {
    sockets.push(ws)
    let streams = 0, gen = 0
    const send = (message) => ws.send(JSON.stringify(message))
    ws.onMessage((raw) => {
      if (typeof raw !== 'string') return
      const message = JSON.parse(raw)
      messages.push(message)
      if (message.t === 'hello') {
        send({ t: 'server_info', features: { terminal_control: 1, terminal_resize_v2: 1 } })
        send({ t: 'conn', state: 'ready' })
        send({ t: 'snapshot', snapshot: state.snapshot })
      } else if (message.t === 'terminal.open') {
        const bytes = Buffer.from(ansi)
        const frame = Buffer.alloc(20 + bytes.length)
        frame.set([0x74, 1, 1, 1])
        const streamID = ++streams
        frame.writeUInt32LE(streamID, 4)
        frame.writeBigUInt64LE(1n, 8)
        frame.writeUInt16LE(80, 16)
        frame.writeUInt16LE(40, 18)
        bytes.copy(frame, 20)
        send({ t: 'terminal.opened', id: message.id, stream_id: streamID })
        ws.send(frame)
      } else if (message.t === 'screen.watch') {
        gen++
        send({ t: 'screen.watching', id: message.id, pane_id: message.pane_id, lines: message.lines, gen })
        send({ t: 'screen', pane_id: message.pane_id, gen, seq: 1, full: true, lines: screenLines, total: screenLines.length, requested: message.lines })
      } else if (message.t === 'call') {
        send({ t: 'result', id: message.id, result: {} })
      }
    })
  })
  await page.goto(`${base}${path}`)
  return { context, page, messages, errors, prompts, sessions, push, conn, answers: state.answers }
}

async function withFixture(browser, options, settings, body) {
  const f = await fixture(browser, options, settings)
  try {
    await body(f)
    assert.deepEqual(f.errors, [], 'page errors')
  } finally { await f.context.close() }
}

async function screenshot(page, name) {
  if (!artifacts) return
  await mkdir(artifacts, { recursive: true })
  // 终端光标闪烁这类无限循环的动画不会结束，不等。
  await page.evaluate(() => Promise.all(document.getAnimations().filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity).map((animation) => animation.finished.catch(() => {}))))
  await page.screenshot({ path: join(artifacts, `${name}.png`) })
}

// 页面和控制台区域都不能横向溢出；按钮文字保持单行。
async function expectFits(page, label) {
  const report = await page.evaluate(() => {
    const overflow = []
    if (document.documentElement.scrollWidth > window.innerWidth + 1) overflow.push(`document ${document.documentElement.scrollWidth}>${window.innerWidth}`)
    for (const element of document.querySelectorAll('.console-surface, .console-main, .console-screen, .console-command, .session-header, .new-session, .session-sidebar, .task-page, .task-list, .mobile-topbar, .hostbar')) {
      const rect = element.getBoundingClientRect()
      // 收起的侧栏只是隐藏在 0 宽的列里。
      if (!rect.width || getComputedStyle(element).visibility === 'hidden') continue
      if (rect.right > window.innerWidth + 1 || rect.left < -1) overflow.push(`${element.className} sticks out (${Math.round(rect.left)}..${Math.round(rect.right)})`)
      if (element.scrollWidth > element.clientWidth + 1 && getComputedStyle(element).overflowX !== 'auto') overflow.push(`${element.className} scrolls ${element.scrollWidth}>${element.clientWidth}`)
    }
    const wrapped = []
    for (const button of document.querySelectorAll('.console-surface button, .new-session button, .session-sidebar button, .task-page button, .context-menu button, .mode-switch button')) {
      if (!button.getClientRects().length || getComputedStyle(button).visibility === 'hidden') continue
      // 每段文字自己的行框只能有一行（图标、状态点与文字基线不同，不放在一起比）。
      const walker = document.createTreeWalker(button, NodeFilter.SHOW_TEXT)
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!node.textContent.trim()) continue
        const range = document.createRange()
        range.selectNodeContents(node)
        const tops = new Set([...range.getClientRects()].filter((rect) => rect.width).map((rect) => Math.round(rect.top)))
        if (tops.size > 1) { wrapped.push(button.textContent.trim()); break }
      }
    }
    return { overflow, wrapped }
  })
  assert.deepEqual(report.overflow, [], `${label}: horizontal overflow`)
  assert.deepEqual(report.wrapped, [], `${label}: button text wrapped`)
}

const modeRadio = (page, mode) => page.getByRole('radio', { name: mode === 'ui' ? /Web UI 模式/ : /Web Shell 模式/ }).first()
const calls = (messages) => messages.filter((message) => message.t === 'call')
const sessionList = (page) => page.getByRole('navigation', { name: '会话' })
const composer = (page) => page.getByRole('region', { name: '新建会话' })

async function desktop(browser, name) {
  const viewport = { width: 1280, height: 800 }
  await withFixture(browser, { viewport }, {}, async ({ page, messages, prompts, sessions, push }) => {
    // 默认 Web UI：侧栏按工作区列会话，Claude pane 是对话视图，没有标签栏和 xterm。
    await expect(page.getByRole('region', { name: '对话视图' })).toBeVisible()
    await expect(page.getByText('已改成 44，并补了一条回归测试')).toBeVisible()
    await expect(sessionList(page).getByRole('region', { name: 'example' }).getByRole('button', { name: /Claude/ }).first()).toHaveAttribute('aria-current', 'true')
    await expect(sessionList(page).getByRole('region', { name: '终端' }).getByRole('button', { name: /^构建\s*example$/ })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Claude，点击重命名' })).toBeVisible()
    await expect(page.locator('.tabbar')).toHaveCount(0)
    await expect(modeRadio(page, 'ui')).toHaveAttribute('aria-checked', 'true')
    await expect(page.getByRole('button', { name: 'Shell 工作台' })).toHaveCount(0)
    assert.equal(await page.locator('.xterm').count(), 0, 'Web UI mode must not open terminals')
    assert.equal(messages.filter((message) => message.t === 'terminal.open').length, 0)
    await expect(page.locator('html')).toHaveAttribute('data-appearance', 'light')
    await expectFits(page, `${name} desktop chat`)
    await screenshot(page, `${name}-desktop-1280-ui-light-chat`)

    // 工作区分组可以折叠，刷新后保持。
    const group = sessionList(page).getByRole('region', { name: 'example' })
    await group.getByRole('button', { expanded: true }).click()
    await expect(group.getByRole('button', { name: /Claude/ })).toHaveCount(0)
    await screenshot(page, `${name}-desktop-1280-ui-light-collapsed`)
    await page.reload()
    await expect(page.getByRole('region', { name: '对话视图' })).toBeVisible()
    await expect(group.getByRole('button', { name: /Claude/ })).toHaveCount(0)
    await group.getByRole('button', { expanded: false }).click()
    await expect(group.getByRole('button', { name: /Claude/ }).first()).toBeVisible()

    // 非 Claude pane：只读画面 + 一行命令 +「打开终端」。
    await sessionList(page).getByRole('button', { name: /^构建\s*example$/ }).click()
    await expect(page.getByRole('region', { name: '画面视图' })).toContainText('type mismatch')
    await expect(page.getByRole('button', { name: '打开终端' })).toBeVisible()
    const command = page.getByRole('textbox', { name: '发送到终端的命令' })
    await command.fill('pnpm build')
    await command.press('Enter')
    await expect.poll(() => prompts.length).toBe(1)
    assert.equal(prompts[0].pane, 'p2')
    assert.equal(prompts[0].text, 'pnpm build')
    assert.equal(prompts[0].submit, true)
    assert.match(prompts[0].client_msg_id, /^[A-Za-z0-9_-]{1,64}$/)
    await expect(command).toHaveValue('')
    await expectFits(page, `${name} desktop screen`)
    await screenshot(page, `${name}-desktop-1280-ui-light-screen`)

    // 主机栏的模式开关进 Shell：同一个 pane，不调用 Herdr；刷新后保持。开关在两种模式里位置和大小都不变。
    const modeSwitchBox = async () => {
      const box = await page.getByRole('radiogroup', { name: '工作台模式' }).boundingBox()
      return box && Object.fromEntries(Object.entries(box).map(([key, value]) => [key, Math.round(value)]))
    }
    const uiSwitch = await modeSwitchBox()
    const before = calls(messages).length
    await modeRadio(page, 'shell').click()
    await expect(page.locator('.xterm-rows').first()).toContainText('Shell terminal')
    await expect(page.locator('.terminal-pane-active .terminal-title')).toContainText('构建')
    assert.equal(calls(messages).length, before, 'switching modes must not call Herdr')
    assert.equal(await page.evaluate(() => localStorage.getItem('herdrx.workbench-mode.v1')), 'shell')
    assert.deepEqual(await modeSwitchBox(), uiSwitch, `${name}: the mode switch must not move between modes`)
    await screenshot(page, `${name}-desktop-1280-shell-light`)
    await page.reload()
    await expect(modeRadio(page, 'shell')).toHaveAttribute('aria-checked', 'true')
    await expect(page.locator('.xterm-rows').first()).toContainText('Shell terminal')
    // 窄窗口收起侧栏：开关仍在两种模式的同一位置。
    await page.setViewportSize({ width: 800, height: 800 })
    await page.getByRole('button', { name: '收起侧边栏' }).click()
    const narrowSwitch = await modeSwitchBox()
    await screenshot(page, `${name}-desktop-800-shell-sidebar-closed`)
    await modeRadio(page, 'ui').click()
    await expect(page.getByRole('region', { name: '画面视图' })).toContainText('type mismatch')
    assert.deepEqual(await modeSwitchBox(), narrowSwitch, `${name}: the mode switch must not move between modes in a narrow window`)
    await expectFits(page, `${name} desktop 800 sidebar closed`)
    await screenshot(page, `${name}-desktop-800-ui-sidebar-closed`)
    await page.setViewportSize(viewport)
    await page.reload()
    // 假服务端不存位置：刷新后选中的是这台设备在该主机上次选的会话。
    await expect(page.getByRole('region', { name: '画面视图' })).toContainText('type mismatch')
    await sessionList(page).getByRole('button', { name: /Claude/ }).first().click()
    await expect(page.getByRole('region', { name: '对话视图' })).toBeVisible()

    // 标题栏的「终端」就地打开这个会话的终端，再点回到对话，不切模式。
    await page.getByRole('main').getByRole('button', { name: '终端', exact: true }).click()
    await expect(page.locator('.console-terminal .xterm-rows')).toContainText('Shell terminal')
    await expectFits(page, `${name} desktop in-place terminal`)
    await screenshot(page, `${name}-desktop-1280-ui-light-terminal`)
    // 电脑上的原地终端也有本地输入框：排在终端下面，不盖住终端。
    await page.getByRole('main').getByRole('button', { name: '本地输入框' }).click()
    await expect(page.getByRole('region', { name: '本地输入' })).toBeVisible()
    const terminalBox = await page.locator('.console-terminal').boundingBox()
    const dockBox = await page.locator('.workbench-dock').boundingBox()
    assert.ok(terminalBox.y + terminalBox.height <= dockBox.y + 1, `${name}: the local input must sit below the in-place terminal`)
    await expectFits(page, `${name} desktop in-place terminal with the local input`)
    await screenshot(page, `${name}-desktop-1280-ui-light-terminal-input`)
    await page.getByRole('main').getByRole('button', { name: '本地输入框' }).click()
    await page.getByRole('button', { name: '对话', exact: true }).click()
    await expect(page.getByRole('region', { name: '对话视图' })).toBeVisible()
    assert.equal(await page.evaluate(() => localStorage.getItem('herdrx.workbench-mode.v1')), 'ui')

    // 会话的 ⋯ 菜单：重命名、打开终端、关闭。
    await sessionList(page).getByRole('button', { name: /^Claude 的操作$/ }).click()
    await expect(page.getByRole('menu', { name: '会话操作' }).getByRole('menuitem')).toHaveText(['重命名', '清除名称', '保持唤醒', '显示为画面', '打开终端', '关闭会话'])
    await screenshot(page, `${name}-desktop-1280-session-menu`)
    await page.keyboard.press('Escape')

    // 新建会话：输入框优先，列出启动器与开关，提交一次，就绪后首条消息只发一次。
    await page.getByRole('button', { name: '新建会话', exact: true }).click()
    const page2 = composer(page)
    const xcc = page2.getByRole('radio', { name: /xcc/ })
    await expect(xcc).toHaveAttribute('aria-checked', 'true')
    for (const tag of ['免授权', '全屏', '队友']) await expect(xcc).toContainText(tag)
    await expect(page2.getByRole('combobox', { name: '目录' })).toHaveValue('/workspace/example')
    await expect(page2.getByLabel('首条消息')).toBeFocused()
    await page2.getByLabel('首条消息').fill('先读一遍 README')
    await expectFits(page, `${name} desktop new session`)
    await screenshot(page, `${name}-desktop-1280-new-session-light`)
    await page2.getByRole('button', { name: '新建会话', exact: true }).click()
    await expect(page2).toBeHidden()
    assert.ok(state.launcherReads >= 1, 'launchers must be read with the CSRF header')
    assert.equal(sessions.length, 1)
    assert.deepEqual({ ...sessions[0], request_id: 'id' }, { request_id: 'id', cwd: '/workspace/example', launcher: 'xcc', target: { kind: 'workspace' } })
    const created = initialSnapshot()
    created.workspaces.push({ workspace_id: 'w2', active_tab_id: 't2', label: 'example', number: 2, pane_count: 1, tab_count: 1, agent_status: 'unknown' })
    created.tabs.push({ workspace_id: 'w2', tab_id: 't2', label: '1', number: 1, pane_count: 1, agent_status: 'unknown' })
    created.panes.push(pane('p9', 't2', { workspace_id: 'w2', agent_status: 'unknown' }))
    created.layouts.push(layout('w2', 't2', ['p9']))
    push(created)
    await expect(page.getByText(/首条消息会在 Claude 就绪/)).toBeVisible()
    assert.equal(prompts.length, 1, 'the first message must wait for Claude')
    push({ ...created, panes: created.panes.map((item) => item.pane_id === 'p9' ? { ...item, agent: 'claude', agent_status: 'idle' } : item) })
    await expect.poll(() => prompts.length).toBe(2)
    assert.deepEqual(prompts[1], { pane: 'p9', text: '先读一遍 README', submit: true, client_msg_id: `first-${sessions[0].request_id}` })
    // 横幅消失说明这条已从等待列表移除，之后不会再发。
    await expect(page.getByText(/首条消息会在 Claude 就绪/)).toBeHidden()
    assert.equal(prompts.length, 2, 'the first message must be sent exactly once')
  })

  await withFixture(browser, { viewport }, { appearance: 'dark' }, async ({ page }) => {
    await expect(page.locator('html')).toHaveAttribute('data-appearance', 'dark')
    await expect(page.getByText('已改成 44，并补了一条回归测试')).toBeVisible()
    await screenshot(page, `${name}-desktop-1280-ui-dark-chat`)
    await sessionList(page).getByRole('button', { name: /^构建\s*example$/ }).click()
    await expect(page.getByRole('region', { name: '画面视图' })).toContainText('type mismatch')
    await screenshot(page, `${name}-desktop-1280-ui-dark-screen`)
    await page.getByRole('button', { name: '新建会话', exact: true }).click()
    await expect(composer(page).getByRole('radio', { name: /xcc/ })).toBeVisible()
    await expectFits(page, `${name} desktop dark new session`)
    await screenshot(page, `${name}-desktop-1280-new-session-dark`)
  })

  // Shell 模式标签栏的「＋」：和 Herdr App 一样列出终端、已安装的 Agent（编号）、未安装的灰显，以及工作区操作。
  for (const appearance of ['light', 'dark']) {
    await withFixture(browser, { viewport }, { appearance, path: `/h/${HOST}?mode=shell` }, async ({ page, sessions }) => {
      await expect(page.locator('.xterm-rows').first()).toContainText('Shell terminal')
      await page.getByRole('button', { name: '新建', exact: true }).click()
      const menu = page.getByRole('menu', { name: '新建菜单' })
      await expect(menu.getByRole('menuitem', { name: /OpenCode/ })).toContainText('3')
      await expect(menu.getByRole('menuitem')).toHaveText(['终端Ctrl+B C', 'Claude Code1', 'Codex2', 'OpenCode3', 'Pi未安装', 'Cursor未安装', '新建工作区', '新建 Worktree…', '打开 Worktree…'])
      await expect(menu.getByRole('menuitem', { name: /Pi/ })).toBeDisabled()
      assert.equal(state.agentReads, 1, 'agents must be read once, with the CSRF header')
      await screenshot(page, `${name}-desktop-1280-new-menu-${appearance}`)
      await page.keyboard.press('2')
      await expect(menu).toBeHidden()
      await expect.poll(() => sessions.length).toBe(1)
      assert.deepEqual({ ...sessions[0], request_id: 'id' }, { request_id: 'id', cwd: '/workspace/example', launcher: 'codex', agent: 'codex', target: { kind: 'tab', workspace_id: 'w1' } })
      await expect(page.getByText(/Codex 正在启动/)).toBeVisible()
    })
  }
}

async function phone(browser, name) {
  const options = { viewport: { width: 390, height: 844 }, hasTouch: true, ...(name !== 'firefox' ? { isMobile: true } : {}) }
  for (const appearance of ['light', 'dark']) {
    await withFixture(browser, options, { appearance, path: '/agents' }, async ({ page }) => {
      // 任务列表：按工作区分组，已看过的空闲会话也列出来；普通终端在「终端」筛选里。
      await expect(page.getByRole('heading', { name: '任务', level: 1 })).toBeVisible()
      await expect(page.getByRole('region', { name: /^example/ }).getByText('Claude', { exact: true })).toBeVisible()
      await expectFits(page, `${name} phone ${appearance} tasks`)
      await screenshot(page, `${name}-phone-390-tasks-${appearance}`)
      await page.getByRole('button', { name: 'Claude 的操作' }).click()
      const sheet = page.getByRole('menu', { name: '会话操作' })
      await expect(sheet.getByRole('menuitem')).toHaveText(['打开', '重命名', '清除名称', '保持唤醒', '打开终端', '关闭会话', '取消'])
      await expectFits(page, `${name} phone ${appearance} task sheet`)
      await screenshot(page, `${name}-phone-390-task-sheet-${appearance}`)
      await sheet.getByRole('menuitem', { name: '取消' }).click()

      // 点开会话：只有标题栏，没有终端工具栏；返回回到同一个列表。
      await page.getByText('Claude', { exact: true }).click()
      await expect(page.getByRole('region', { name: '对话视图' })).toBeVisible()
      await expect(page.getByRole('banner', { name: '工作台导航' })).toHaveCount(0)
      await expectFits(page, `${name} phone ${appearance} chat`)
      await screenshot(page, `${name}-phone-390-ui-${appearance}-chat`)
      // 标题栏的「终端」在手机上也就地打开终端，本地输入框和辅助键沿用 Shell 的手机布局；360 宽也放得下。
      await page.getByRole('button', { name: '终端', exact: true }).click()
      await expect(page.locator('.console-terminal .xterm-rows')).toContainText('Shell terminal')
      await expect(page.getByRole('region', { name: '本地输入' })).toBeVisible()
      await page.getByRole('button', { name: '终端辅助键' }).click()
      await expect(page.getByRole('toolbar', { name: '终端辅助键' })).toBeVisible()
      await expectFits(page, `${name} phone ${appearance} in-place terminal`)
      await screenshot(page, `${name}-phone-390-ui-${appearance}-terminal`)
      await page.setViewportSize({ width: 360, height: 780 })
      await expectFits(page, `${name} phone 360 ${appearance} in-place terminal`)
      await screenshot(page, `${name}-phone-360-ui-${appearance}-terminal`)
      await page.setViewportSize(options.viewport)
      await page.getByRole('button', { name: '对话', exact: true }).click()
      await expect(page.getByRole('region', { name: '对话视图' })).toBeVisible()
      await page.getByRole('button', { name: '会话操作' }).click()
      await expect(page.getByRole('menu', { name: '会话操作' }).getByRole('menuitem', { name: '工作台设置' })).toBeVisible()
      await screenshot(page, `${name}-phone-390-session-sheet-${appearance}`)
      // Claude 会话可以改看按屏宽折行的只读画面，再改回对话。
      await page.getByRole('menu', { name: '会话操作' }).getByRole('menuitem', { name: '显示为画面' }).click()
      await expect(page.getByRole('region', { name: '画面视图' })).toContainText('type mismatch')
      await expectFits(page, `${name} phone ${appearance} Claude screen`)
      await screenshot(page, `${name}-phone-390-ui-${appearance}-claude-screen`)
      await page.getByRole('button', { name: '会话操作' }).click()
      await page.getByRole('menu', { name: '会话操作' }).getByRole('menuitem', { name: '显示为对话' }).click()
      await expect(page.getByRole('region', { name: '对话视图' })).toBeVisible()
      await page.getByRole('button', { name: '返回任务列表' }).click()
      await expect(page.getByRole('heading', { name: '任务', level: 1 })).toBeVisible()

      await page.getByRole('navigation', { name: '筛选' }).getByRole('button', { name: '终端' }).click()
      await page.getByText('构建', { exact: true }).click()
      await expect(page.getByRole('region', { name: '画面视图' })).toContainText('type mismatch')
      await expect(page.getByRole('button', { name: '打开终端' })).toBeVisible()
      await expectFits(page, `${name} phone ${appearance} screen`)
      await screenshot(page, `${name}-phone-390-ui-${appearance}-screen`)
      await page.getByRole('button', { name: '返回任务列表' }).click()
      // 任务列表的「打开终端」带 terminal=1 进会话页，原地打开终端后去掉参数。
      await page.getByRole('button', { name: '构建 的操作' }).click()
      await page.getByRole('menu', { name: '会话操作' }).getByRole('menuitem', { name: '打开终端' }).click()
      await expect(page.locator('.console-terminal .xterm-rows')).toContainText('Shell terminal')
      assert.equal(new URL(page.url()).searchParams.has('terminal'), false, 'terminal=1 must be dropped after opening the terminal')
      await page.getByRole('button', { name: '返回任务列表' }).click()

      // 底部「新建」进新建页面：选项在上，输入框在下。
      await page.getByRole('navigation', { name: '任务导航' }).getByRole('button', { name: '新建' }).click()
      await expect(composer(page).getByRole('radio', { name: /xcc/ })).toBeVisible()
      await expectFits(page, `${name} phone ${appearance} new session`)
      await screenshot(page, `${name}-phone-390-new-session-${appearance}`)
      await composer(page).getByRole('button', { name: '返回' }).click()
      await expect(page.getByRole('heading', { name: '任务', level: 1 })).toBeVisible()
    })
  }
  // 手机 Shell：顶栏的任务入口占了原来设置按钮的 44px，设置从切换面板打开；视图开关只留滑块，
  // 连接指示只在没连上时出现，宽度留给工作区名。
  await withFixture(browser, options, { path: `/h/${HOST}?mode=shell` }, async ({ page, push, conn }) => {
    const topbar = page.getByRole('banner', { name: '工作台导航' })
    const indicator = topbar.getByLabel(/^(连接中|已连接|连接受限|已断开)$/)
    await expect(page.locator('.xterm-rows').first()).toContainText('Shell terminal')
    const snapshot = initialSnapshot()
    push({ ...snapshot, workspaces: snapshot.workspaces.map((workspace) => ({ ...workspace, label: '测试工作区' })) })
    await expect(topbar.locator('.mobile-location strong')).toHaveText('测试工作区')
    await expect(topbar.getByRole('radiogroup', { name: '工作台模式' })).toBeVisible()
    assert.equal(await topbar.getByRole('button', { name: '工作台设置' }).count(), 0, `${name}: the phone Shell top bar has no settings button`)
    const names = {}
    for (const connected of [true, false]) {
      conn(connected ? 'ready' : 'degraded')
      await expect(indicator).toHaveCount(connected ? 0 : 1)
      for (const width of [390, 360]) {
        await page.setViewportSize({ width, height: 780 })
        await expectFits(page, `${name} phone ${width} shell ${connected ? 'connected' : 'disconnected'}`)
        assert.equal(Math.round((await topbar.getByRole('link', { name: '任务' }).boundingBox()).width), 44, `${name}: the task link must take the 44px of the settings button it replaces`)
        assert.equal(Math.round((await topbar.getByRole('switch', { name: '对话视图' }).boundingBox()).width), 44, `${name}: the view switch must show no label at ${width}px`)
        // 名字的宽度，以及省略号之前完整露出的字数。
        names[`${width} ${connected}`] = await topbar.locator('.mobile-location strong').evaluate((node) => {
          const box = node.getBoundingClientRect()
          if (node.scrollWidth <= node.clientWidth) return { width: box.width, shown: node.textContent.length }
          const probe = Object.assign(document.createElement('span'), { textContent: '…' })
          probe.style.font = getComputedStyle(node).font
          document.body.append(probe)
          const limit = box.right - probe.getBoundingClientRect().width
          probe.remove()
          const range = document.createRange()
          let shown = 0
          for (; shown < node.firstChild.length; shown++) {
            range.setStart(node.firstChild, shown)
            range.setEnd(node.firstChild, shown + 1)
            if (range.getBoundingClientRect().right > limit + 0.5) break
          }
          return { width: box.width, shown }
        })
        // 不比任务入口替换设置按钮之前窄。
        assert.ok(names[`${width} ${connected}`].width >= 16, `${name}: the truncated workspace name must stay visible at ${width}px, got ${names[`${width} ${connected}`].width}px`)
        await screenshot(page, `${name}-phone-${width}-shell${connected ? '' : '-disconnected'}`)
      }
    }
    // 连接指示 21px，位置按钮里的状态点会跟着缩一点。
    for (const width of [390, 360]) assert.ok(names[`${width} true`].width >= names[`${width} false`].width + 15,`${name}: the space of the hidden connection indicator must go to the workspace name at ${width}px`)
    console.log(`${name}: phone Shell shows ${[390, 360].map((width) => `${names[`${width} true`].shown}/${names[`${width} false`].shown} at ${width}px`).join(', ')} of 测试工作区 (connected/disconnected)`)
    conn('ready')
    await expect(indicator).toHaveCount(0)
    await topbar.getByRole('button', { name: '切换工作区或终端' }).click()
    await page.getByRole('dialog', { name: '切换工作区或终端' }).getByRole('button', { name: '设置' }).click()
    await expect(page.getByRole('dialog', { name: '工作台设置' })).toBeVisible()
    await page.getByRole('button', { name: '关闭设置' }).click()
    await topbar.getByRole('link', { name: '任务' }).click()
    await expect(page.getByRole('heading', { name: '任务', level: 1 })).toBeVisible()
  })
  // 手机 Shell 的对话视图：Claude 的提问用和 Web UI 同一张卡片顶替输入框，不再叠终端视图的浮层卡片。
  await withFixture(browser, options, { path: `/h/${HOST}?mode=shell`, question: true }, async ({ page, push, answers }) => {
    const snapshot = initialSnapshot()
    push({ ...snapshot, panes: snapshot.panes.map((item) => item.pane_id === 'p1' ? { ...item, agent_status: 'blocked' } : item) })
    await expect(page.locator('.workbench-dialog-card')).toBeVisible()
    await page.getByRole('banner', { name: '工作台导航' }).getByRole('switch', { name: '对话视图' }).click()
    const card = page.getByRole('group', { name: /^Claude 在问/ })
    await expect(card).toBeVisible()
    await expect(page.locator('.workbench-dialog-card')).toHaveCount(0)
    await expect(page.getByRole('textbox', { name: '对话输入内容' })).toHaveCount(0)
    for (const width of [390, 360]) {
      await page.setViewportSize({ width, height: 780 })
      await expectFits(page, `${name} phone ${width} shell chat question`)
      const box = await card.boundingBox()
      assert.ok(box.x >= 0 && box.x + box.width <= width + 1, `${name}: the question card must fit the ${width}px Shell chat view, got ${Math.round(box.x)}..${Math.round(box.x + box.width)}`)
      assert.ok(await page.locator('.chat-view').evaluate((node) => node.scrollWidth <= node.clientWidth + 1), `${name}: the Shell chat view must not scroll sideways at ${width}px`)
      await screenshot(page, `${name}-phone-${width}-shell-chat-question`)
    }
    await card.getByRole('listitem').first().getByRole('button').click()
    await expect.poll(() => answers).toEqual([1])
  })
  // 提问的选项超出卡片限高：在卡片里滚到最后一个选项，点得到。
  await withFixture(browser, options, { path: '/agents', question: true }, async ({ page, answers }) => {
    await page.getByText('Claude', { exact: true }).click()
    const card = page.getByRole('group', { name: /^Claude 在问/ })
    const last = card.getByRole('listitem').last().getByRole('button')
    // 只滚卡片的滚动区，和手指一样；scrollIntoView 会连带滚动 overflow: hidden 的选项框，测不出被裁。
    await card.locator('.console-card-scroll').evaluate((element) => { element.scrollTop = element.scrollHeight })
    await expect(last).toBeInViewport()
    await screenshot(page, `${name}-phone-390-question`)
    await last.click()
    await expect.poll(() => answers).toEqual([4])
  })
  // 旧受控端列不出启动器：退回可编辑的 claude，并说明怎么升级。
  await withFixture(browser, options, { launchers: { supported: false, reason: 'unsupported_agent', launchers: [] }, path: `/h/${HOST}?new=1` }, async ({ page, sessions }) => {
    const page2 = composer(page)
    await expect(page2.getByRole('textbox', { name: '启动器' })).toHaveValue('claude')
    await expect(page2.getByText(/herdrx update/)).toBeVisible()
    await expectFits(page, `${name} phone fallback new session`)
    await screenshot(page, `${name}-phone-390-new-session-fallback`)
    await page2.getByRole('button', { name: '新建会话', exact: true }).click()
    await expect(page2).toBeHidden()
    assert.equal(sessions[0].launcher, 'claude')
  })
  // Codex：没有启动器列表，首条消息不可用，按填写的命令名启动。
  await withFixture(browser, options, { path: `/h/${HOST}?new=1` }, async ({ page, sessions }) => {
    const page2 = composer(page)
    await page2.getByRole('radio', { name: 'Codex' }).click()
    await expect(page2.getByRole('textbox', { name: '启动命令' })).toHaveValue('codex')
    await expect(page2.getByLabel('首条消息（Codex 不支持）')).toBeDisabled()
    await expectFits(page, `${name} phone codex new session`)
    await screenshot(page, `${name}-phone-390-new-agent-codex`)
    await page2.getByRole('button', { name: '新建会话', exact: true }).click()
    await expect(page2).toBeHidden()
    assert.deepEqual({ ...sessions[0], request_id: 'id' }, { request_id: 'id', cwd: '/workspace/example', launcher: 'codex', agent: 'codex', target: { kind: 'workspace' } })
    await expect(page.getByText('已新建会话，Codex 正在启动。')).toBeVisible()
  })
}

try {
  for (const name of process.env.HERDRX_TEST_ENGINES?.split(',') || ['chromium']) {
    const browser = await ({ chromium, firefox, webkit })[name].launch()
    try {
      await desktop(browser, name)
      await phone(browser, name)
      console.log(`${name}: Web UI mode ok`)
    } finally { await browser.close() }
  }
} finally {
  server.close()
}
