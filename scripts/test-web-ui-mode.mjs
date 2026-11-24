#!/usr/bin/env node
// Isolated browser regression for the workbench Web UI. A fake website answers
// the HTTP API and the workbench WebSocket the way the Go server does; it never
// connects to a real Herdr host, pane, PTY or Claude.
//
// Pins: the workbench opens with sessions grouped by workspace in the sidebar
// and no tab bar or mode switch; a Claude pane shows the console chat view and
// another pane the read-only screen with a command line and "打开终端";
// the title bar opens the session's terminal in place; the selected session
// survives a reload and a narrow window with the sidebar closed; the
// new-session page lists launchers with their flags (or falls back to an
// editable `claude`), starts the session once and the first message is sent
// exactly once after Claude turns idle; the sidebar's new menu lists the
// installed agents; a phone starts on the task list, opens a session with a
// back button and a menu sheet, and starts new sessions from the list; a
// question card taller than its limit scrolls inside the card on a phone; the
// phone chat view shows the question card in place of its input, without the
// floating dialog card; a two-page multi-select question is answered from the
// card on desktop and phone (ticks and free text stay a local draft, one press
// per page, the review page submits), a terminal change refreshes the card
// without pressing, and a half-pressed answer offers the terminal instead of
// pressing again; desktop 1280 and phone 390 widths have no horizontal
// overflow and single-line buttons.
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
// 两道合成的多选题：第一页的动作行是 Next，第二页是 Submit，答完停在确认页。
const MULTI = [
  { question: '提交前要跑哪些检查？', header: '检查项', multiSelect: true, options: [
    { label: '类型检查', description: '运行 tsc，不生成产物。' },
    { label: '单元测试', description: '运行 vitest，最多两个进程。' },
    { label: '代码格式', description: '只检查格式，不改文件。' },
  ] },
  { question: '要在哪些浏览器里验收？', header: '浏览器', multiSelect: true, options: [
    { label: 'Chromium', description: '默认的引擎。' },
    { label: 'WebKit', description: '和手机上的 Safari 是同一个内核。' },
  ] },
]
const MULTI_ASKED = [...QA, { id: 'a3', role: 'assistant', at: '2026-11-02T05:00:03.000Z', blocks: [{ type: 'tool-call', call_id: 'toolu_m1', name: 'AskUserQuestion', input: { questions: MULTI } }] }]
const MULTI_DONE = { id: 't3', role: 'tool', at: '2026-11-02T05:00:09.000Z', blocks: [{ type: 'tool-result', call_id: 'toolu_m1', output: '已提交回答', is_error: false }] }
const multiState = () => ({ at: 0, checked: [], text: '', picked: [], posts: [], submitted: false, beforePress: null, stall: false })
// 假终端上的多选页：勾选和自由项的字是终端当前的状态，指纹只随页变；打了字的自由项显示成那段字。
function multiDialog(multi) {
  if (multi.submitted) return null
  if (multi.at === MULTI.length) return { fingerprint: 'fp-review', kind: 'review', title: 'Ready to submit your answers?', lines: ['Review your answers', ...MULTI.flatMap((question, index) => [`● ${question.question}`, `→ ${multi.picked[index]}`])], options: [
    { index: 1, label: 'Submit answers', selected: true },
    { index: 2, label: 'Cancel', selected: false },
  ] }
  const question = MULTI[multi.at]
  const free = question.options.length + 1
  return { fingerprint: `fp-m${multi.at + 1}`, kind: 'question', title: question.question, lines: [`←  ${MULTI.map((item, index) => `${index < multi.at ? '☒' : '☐'} ${item.header}`).join('  ')}  ✔ Submit  →`], options: [
    ...question.options.map((option, index) => ({ index: index + 1, label: option.label, selected: index === 0 })),
    { index: free, label: multi.text || 'Type something', selected: false },
    { index: free + 1, label: 'Chat about this', selected: false },
  ], free_index: free, chat_index: free + 1, multiple: true, checked: multi.checked, free_text: multi.text, action: { label: multi.at === MULTI.length - 1 ? 'Submit' : 'Next', selected: false } }
}
// 和真实服务端一样先重新读屏：卡片读到的指纹、勾选或字和终端对不上就什么都不按。
function answerMulti(multi, body) {
  multi.posts.push(body)
  multi.beforePress?.()
  multi.beforePress = null
  const shown = multiDialog(multi)
  if (shown?.fingerprint !== body.fingerprint) return [409, { code: 'dialog_changed', error: '对话框已变化，请重新选择' }]
  if (body.base.free_text !== multi.text || String(body.base.checked) !== String(multi.checked)) return [409, { code: 'dialog_changed', error: '终端里的勾选或文字变了，这次什么都没有按。卡片已按终端刷新，请核对后重新提交' }]
  if (body.then === 'chat') {
    multi.submitted = true
    return [200, { ok: true }]
  }
  const question = MULTI[multi.at]
  if (multi.stall) {
    // 第一下按好了，第二下之后终端没跟上：按好的留在终端上，剩下的不按。
    multi.checked = body.checked.slice(0, 1)
    return [409, { code: 'answer_partial', error: `已经确认按好的：勾选 ${body.checked[0]}。勾选 ${body.checked[1]} 之后终端画面和预期不一致，剩下的没有按。请打开终端查看后接着处理`, done: [`勾选 ${body.checked[0]}`] }]
  }
  multi.picked.push([...body.checked.filter((index) => index <= question.options.length).map((index) => question.options[index - 1].label), ...(body.free_text ? [body.free_text] : [])].join(', '))
  Object.assign(multi, { at: multi.at + 1, checked: [], text: '' })
  return [200, { ok: true }]
}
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
    const index = (await readBody(req)).option_index
    state.answers.push(index)
    // 确认页选「Submit answers」后对话框消失。
    if (state.multi?.at === MULTI.length && index === 1) state.multi.submitted = true
    return sendJSON(res, 200, { ok: true })
  }
  if (req.method === 'POST' && /^\/api\/hosts\/[^/]+\/panes\/[^/]+\/dialog\/multi$/.test(path)) return sendJSON(res, ...answerMulti(state.multi, await readBody(req)))
  if (/^\/api\/hosts\/[^/]+\/panes\/[^/]+\/dialog$/.test(path)) return sendJSON(res, 200, { dialog: state.multi ? multiDialog(state.multi) : state.question ? QUESTION_DIALOG : null, input_ready: true })
  if (/^\/api\/hosts\/[^/]+\/panes\/[^/]+\/transcript$/.test(path)) {
    const cursor = url.searchParams.get('cursor')
    // 多选题提交后，下一次增量读到 Claude 写下的结果。
    const done = cursor === 'c1' && state.multi?.submitted
    const messages = cursor ? done ? [MULTI_DONE] : [] : state.multi ? MULTI_ASKED : state.question ? ASKED : QA
    return sendJSON(res, 200, { supported: true, agent: 'claude', session_id: SESSION, binding: 'verified', session: 'candidate-p1', messages, next_cursor: done || cursor === 'c2' ? 'c2' : 'c1', has_more: false })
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

async function fixture(browser, options, { appearance, launchers = LAUNCHERS, path = `/h/${HOST}`, question = false, multi = false } = {}) {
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
    multi: multi ? multiState() : null,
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
  return { context, page, messages, errors, prompts, sessions, push, conn, answers: state.answers, multi: state.multi }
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
    for (const element of document.querySelectorAll('.console-surface, .console-main, .console-screen, .console-command, .session-header, .new-session, .session-sidebar, .task-page, .task-list, .hostbar')) {
      const rect = element.getBoundingClientRect()
      // 收起的侧栏只是隐藏在 0 宽的列里。
      if (!rect.width || getComputedStyle(element).visibility === 'hidden') continue
      if (rect.right > window.innerWidth + 1 || rect.left < -1) overflow.push(`${element.className} sticks out (${Math.round(rect.left)}..${Math.round(rect.right)})`)
      if (element.scrollWidth > element.clientWidth + 1 && getComputedStyle(element).overflowX !== 'auto') overflow.push(`${element.className} scrolls ${element.scrollWidth}>${element.clientWidth}`)
    }
    const wrapped = []
    for (const button of document.querySelectorAll('.console-surface button, .new-session button, .session-sidebar button, .task-page button, .context-menu button')) {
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

const calls = (messages) => messages.filter((message) => message.t === 'call')
const sessionList = (page) => page.getByRole('navigation', { name: '会话' })
const composer = (page) => page.getByRole('region', { name: '新建会话' })
const multiCard = (page) => page.getByRole('group', { name: /^Claude 在问/ })
const tick = (card, label) => card.getByRole('checkbox', { name: new RegExp(`^${label}`) })
function blockClaude(push) {
  const snapshot = initialSnapshot()
  push({ ...snapshot, panes: snapshot.panes.map((item) => item.pane_id === 'p1' ? { ...item, agent_status: 'blocked' } : item) })
}

// 两页多选题在卡片里答完：勾选和填字只改卡片里的草稿，主按钮一次按好并翻页，最后在确认页提交。
async function answerMultiInCard({ page, push, answers, multi }, label, shot) {
  blockClaude(push)
  const card = multiCard(page)
  await expect(card).toHaveAccessibleName('Claude 在问：提交前要跑哪些检查？')
  for (const text of ['可多选', '第 1/2 题', '这题还没选', '运行 tsc，不生成产物。']) await expect(card).toContainText(text)
  await expect(page.getByRole('textbox', { name: '对话输入内容' })).toHaveCount(0)
  await tick(card, '类型检查').check()
  await tick(card, '单元测试').check()
  await expect(card).not.toContainText('这题还没选')
  await expectFits(page, `${label} multi-select first page`)
  await screenshot(page, `${shot}-multi-next`)
  // 终端里有人勾了「代码格式」：卡片里的草稿作废，按终端刷新，什么都不按。
  multi.checked = [3]
  await expect(card.getByText('终端里的勾选有变化，卡片已按终端刷新')).toBeVisible()
  await expect(tick(card, '代码格式')).toBeChecked()
  await expect(tick(card, '类型检查')).not.toBeChecked()
  assert.equal(multi.posts.length, 0, `${label}: ticking in the card must not press anything`)
  await tick(card, '代码格式').uncheck()
  await tick(card, '类型检查').check()
  await tick(card, '单元测试').check()
  await card.getByRole('button', { name: '下一题' }).click()
  await expect(card).toHaveAccessibleName('Claude 在问：要在哪些浏览器里验收？')
  await expect(card).toContainText('第 2/2 题')
  assert.deepEqual(multi.posts[0], { fingerprint: 'fp-m1', base: { checked: [3], free_text: '' }, checked: [1, 2], free_text: '', then: 'advance' })

  // 卡片读屏之后、按键之前终端里勾了 Chromium：服务端什么都不按，卡片按终端刷新。
  multi.beforePress = () => { multi.checked = [1] }
  await tick(card, 'WebKit').check()
  await card.getByRole('button', { name: '去确认' }).click()
  await expect(card.getByText(/终端里的勾选或文字变了/)).toBeVisible()
  await expect(tick(card, 'Chromium')).toBeChecked()
  await expect(tick(card, 'WebKit')).not.toBeChecked()
  await expect(card.getByRole('button', { name: '打开终端' })).toHaveCount(0)
  await tick(card, 'Chromium').uncheck()
  await tick(card, 'WebKit').check()
  // 中文和中间的空格原样进终端，首尾空白去掉。
  await card.getByRole('textbox', { name: '自己填写答案' }).fill('  只在 手机上看 ')
  await expect(card.getByRole('checkbox', { name: '勾选自己填写答案' })).toBeChecked()
  await expectFits(page, `${label} multi-select last page`)
  await screenshot(page, `${shot}-multi-submit`)
  await card.getByRole('button', { name: '去确认' }).click()
  const review = page.getByRole('group', { name: '确认你的回答' })
  await expect(review).toContainText('类型检查, 单元测试')
  await expect(review).toContainText('WebKit, 只在 手机上看')
  assert.deepEqual(multi.posts.slice(1), [
    { fingerprint: 'fp-m2', base: { checked: [], free_text: '' }, checked: [2], free_text: '', then: 'advance' },
    { fingerprint: 'fp-m2', base: { checked: [1], free_text: '' }, checked: [2, 3], free_text: '只在 手机上看', then: 'advance' },
  ])
  await expectFits(page, `${label} multi-select review`)
  await screenshot(page, `${shot}-multi-review`)
  await review.getByRole('button', { name: /提交答案/ }).click()
  await expect.poll(() => answers).toEqual([1])
  await expect(review).toBeHidden()
  // Claude 收到回答后继续：卡片换回输入框。
  push(initialSnapshot())
  await expect(page.getByRole('textbox', { name: '对话输入内容' })).toBeVisible()
  await expect(page.getByRole('group', { name: /^Claude 在等你回答/ })).toHaveCount(0)
  assert.equal(multi.posts.length, 3, `${label}: the review page is answered with one key, not another multi-select press`)
}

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
    await expect(page.getByRole('radiogroup', { name: '工作台模式' })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Shell 工作台' })).toHaveCount(0)
    assert.equal(await page.locator('.xterm').count(), 0, 'the chat view must not open terminals')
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

    // 窄窗口收起侧栏，会话区不溢出。
    await page.setViewportSize({ width: 800, height: 800 })
    await page.getByRole('button', { name: '收起侧边栏' }).click()
    await expect(page.getByRole('region', { name: '画面视图' })).toContainText('type mismatch')
    await expectFits(page, `${name} desktop 800 sidebar closed`)
    await screenshot(page, `${name}-desktop-800-ui-sidebar-closed`)
    await page.setViewportSize(viewport)
    await page.reload()
    // 假服务端不存位置：刷新后选中的是这台设备在该主机上次选的会话。
    await expect(page.getByRole('region', { name: '画面视图' })).toContainText('type mismatch')
    await sessionList(page).getByRole('button', { name: /Claude/ }).first().click()
    await expect(page.getByRole('region', { name: '对话视图' })).toBeVisible()

    // 标题栏的「终端」就地打开这个会话的终端，再点回到对话。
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

  // 侧栏的「＋」：和 Herdr App 一样列出终端、已安装的 Agent（编号）、未安装的灰显，以及工作区操作。
  for (const appearance of ['light', 'dark']) {
    await withFixture(browser, { viewport }, { appearance }, async ({ page, sessions }) => {
      await expect(page.getByRole('region', { name: '对话视图' })).toBeVisible()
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

  await withFixture(browser, { viewport }, { path: `/h/${HOST}?pane=p1`, multi: true }, (f) => answerMultiInCard(f, `${name} desktop`, `${name}-desktop-1280`))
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
      // 标题栏的「终端」在手机上也就地打开终端，带本地输入框和辅助键；360 宽也放得下。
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
  // 手机的对话视图：Claude 的提问用卡片顶替输入框，不再叠终端视图的浮层卡片。
  await withFixture(browser, options, { path: `/h/${HOST}?pane=p1`, question: true }, async ({ page, push, answers }) => {
    const snapshot = initialSnapshot()
    push({ ...snapshot, panes: snapshot.panes.map((item) => item.pane_id === 'p1' ? { ...item, agent_status: 'blocked' } : item) })
    const card = page.getByRole('group', { name: /^Claude 在问/ })
    await expect(card).toBeVisible()
    await expect(page.locator('.workbench-dialog-card')).toHaveCount(0)
    await expect(page.getByRole('textbox', { name: '对话输入内容' })).toHaveCount(0)
    for (const width of [390, 360]) {
      await page.setViewportSize({ width, height: 780 })
      // 选项说明本来就会折行，这里只查横向溢出。
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `${name}: the page must not scroll sideways at ${width}px`)
      const box = await card.boundingBox()
      assert.ok(box.x >= 0 && box.x + box.width <= width + 1, `${name}: the question card must fit the ${width}px chat view, got ${Math.round(box.x)}..${Math.round(box.x + box.width)}`)
      assert.ok(await page.locator('.chat-view').evaluate((node) => node.scrollWidth <= node.clientWidth + 1), `${name}: the chat view must not scroll sideways at ${width}px`)
      await screenshot(page, `${name}-phone-${width}-chat-question`)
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
  await withFixture(browser, options, { path: `/h/${HOST}?pane=p1`, multi: true }, (f) => answerMultiInCard(f, `${name} phone`, `${name}-phone-390`))
  // 多选题按到一半终端没跟上：卡片说明按好了哪些、按终端刷新，不重按，给出「打开终端」。
  await withFixture(browser, options, { path: `/h/${HOST}?pane=p1`, multi: true }, async ({ page, push, multi }) => {
    blockClaude(push)
    const card = multiCard(page)
    await tick(card, '类型检查').check()
    await tick(card, '代码格式').check()
    multi.stall = true
    await card.getByRole('button', { name: '下一题' }).click()
    await expect(card.getByText(/已经确认按好的：勾选 1/)).toBeVisible()
    await expect(tick(card, '类型检查')).toBeChecked()
    await expect(tick(card, '代码格式')).not.toBeChecked()
    for (const width of [390, 360]) {
      await page.setViewportSize({ width, height: 780 })
      await expectFits(page, `${name} phone ${width} multi-select partial answer`)
      await screenshot(page, `${name}-phone-${width}-multi-partial`)
    }
    // 读屏每 1.5 秒一次：等过两轮也没有再按。
    await page.waitForTimeout(3_000)
    assert.equal(multi.posts.length, 1, `${name}: a partial answer must not be pressed again`)
    await card.getByRole('button', { name: '打开终端' }).click()
    await expect(page.locator('.console-terminal .xterm-rows')).toContainText('Shell terminal')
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
  // 目录建议：手指点选另一个终端用过的目录，按它新建。
  await withFixture(browser, options, { path: `/h/${HOST}?new=1` }, async ({ page, push, sessions }) => {
    const page2 = composer(page)
    const cwd = page2.getByRole('combobox', { name: '目录' })
    await expect(cwd).toHaveValue('/workspace/example')
    const snapshot = initialSnapshot()
    push({ ...snapshot, panes: snapshot.panes.map((item) => item.pane_id === 'p2' ? { ...item, cwd: '/workspace/notes' } : item) })
    await cwd.tap()
    const option = page2.getByRole('listbox', { name: '目录建议' }).getByRole('option', { name: '/workspace/notes' })
    await expect(option).toBeVisible()
    await expectFits(page, `${name} phone directory suggestions`)
    await screenshot(page, `${name}-phone-390-new-session-directories`)
    await option.tap()
    await expect(cwd).toHaveValue('/workspace/notes')
    await page2.getByRole('button', { name: '新建会话', exact: true }).click()
    await expect(page2).toBeHidden()
    assert.equal(sessions[0].cwd, '/workspace/notes')
  })
}

try {
  for (const name of process.env.HERDRX_TEST_ENGINES?.split(',') || ['chromium']) {
    const browser = await ({ chromium, firefox, webkit })[name].launch()
    try {
      await desktop(browser, name)
      await phone(browser, name)
      console.log(`${name}: Web UI ok`)
    } finally { await browser.close() }
  }
} finally {
  server.close()
}
