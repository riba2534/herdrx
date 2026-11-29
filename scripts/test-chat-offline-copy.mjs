#!/usr/bin/env node
// Isolated browser regression for the chat view's offline copy. Serves web/dist with a fake
// API and a fake workbench WebSocket; never connects to a real Herdr host, pane, user
// session or Agent session log.
//
// The copy is a read-only stand-in for the first transcript screen: it is written to
// IndexedDB from the live transcript with only the user and assistant text (tool calls keep
// their name, nothing else), shown on the next visit until the first read settles, never
// turns a pending question into an answerable card, belongs to one login session, and is
// cleared on sign-out even when no chat view was opened since the page loaded. Copies saved
// in the first format, which kept tool input and output, are wiped when the store is
// upgraded. While the host is disconnected the conversation stays readable under the
// reconnect banner; the header and composer stay locked through reconnect attempts until
// the host is ready again.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile, mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { chromium, firefox, webkit, expect } from '../web/node_modules/@playwright/test/index.mjs'

const dist = fileURLToPath(new URL('../web/dist/', import.meta.url))
const artifacts = process.env.HERDRX_CHAT_ARTIFACTS
const host = { id: 'chat-test', name: '离线副本测试', transport: 'ssh' }
const SESSION = 'aaaa1111-2222-4333-8444-555555555555'
const OTHER_SESSION = 'cccc3333-4444-4555-8666-777777777777'
const text = (id, role, body) => ({ id, role, at: '2026-11-24T05:00:00.000Z', blocks: [{ type: 'text', text: body }] })
// 最后一轮里 Claude 跑了命令、写了文件：思考、工具输入和工具结果都带着这个「机密」，副本里一样都不能有。
const SECRET = 'sk-offline-copy-secret'
const TOOLS = [
  { id: 'tools', role: 'assistant', at: '2026-11-24T05:00:00.000Z', blocks: [
    { type: 'thinking', text: `先看 .env：${SECRET}` },
    { type: 'text', text: '我先看看配置。' },
    { type: 'tool-call', call_id: 'toolu_b1', name: 'Bash', input: { command: `cat .env # ${SECRET}`, description: '查看环境变量' } },
    { type: 'tool-call', call_id: 'toolu_w1', name: 'Write', input: { file_path: '/workspace/example/.env', content: `TOKEN=${SECRET}` } },
  ] },
  { id: 'tool-results', role: 'tool', at: '2026-11-24T05:00:00.000Z', blocks: [
    { type: 'tool-result', call_id: 'toolu_b1', output: `TOKEN=${SECRET}`, is_error: false },
    { type: 'tool-result', call_id: 'toolu_w1', output: 'File created', is_error: false },
  ] },
]
// 足够长，对话区能滚动；最后一条是还没回答的提问。
const TEXT = Array.from({ length: 30 }, (_, i) => text(`h${i}`, i % 2 ? 'assistant' : 'user', `历史第 ${i} 条，`.repeat(8)))
const HISTORY = [...TEXT.slice(0, -1), ...TOOLS, TEXT.at(-1)]
const leaks = (value) => [SECRET, 'toolu_', 'File created', '环境变量', 'thinking'].filter((needle) => JSON.stringify(value).includes(needle))
const QUESTION = { question: '要怎么处理？', header: '处理', multiSelect: false, options: [{ label: '甲', description: '' }, { label: '乙', description: '' }] }
const ASK = { id: 'ask', role: 'assistant', at: '2026-11-24T05:00:02.000Z', blocks: [{ type: 'tool-call', call_id: 'toolu_q1', name: 'AskUserQuestion', input: { questions: [QUESTION] } }] }
const FRESH = text('fresh', 'assistant', '刚读到的新回答')
const OTHER = [text('o1', 'user', '另一个会话的问题'), text('o2', 'assistant', '另一个会话的回答')]
const DIALOG = { fingerprint: 'fp-q1', kind: 'question', title: QUESTION.question, lines: [QUESTION.question], options: [
  { index: 1, label: '甲', selected: true }, { index: 2, label: '乙', selected: false },
  { index: 3, label: 'Type something.', selected: false }, { index: 4, label: 'Chat about this', selected: false },
], free_index: 3, chat_index: 4 }
// Claude 在工作而不是 blocked：有待答提问时实时记录会出卡片，没有记录就不读屏，这样卡片只可能来自记录。
const pane = { workspace_id: 'w1', tab_id: 't1', pane_id: 'p1', label: 'Claude', cwd: '/workspace/example', terminal_id: 'term1', revision: 1, agent_status: 'working', agent: 'claude' }
const snapshot = {
  protocol: 1, version: 'test', focused_workspace_id: 'w1', focused_tab_id: 't1', focused_pane_id: 'p1',
  workspaces: [{ workspace_id: 'w1', active_tab_id: 't1', label: 'example', number: 1, pane_count: 1, tab_count: 1, agent_status: 'working' }],
  tabs: [{ workspace_id: 'w1', tab_id: 't1', label: '开发', number: 1, pane_count: 1, agent_status: 'working' }],
  panes: [pane],
  layouts: [{ workspace_id: 'w1', tab_id: 't1', area: { x: 0, y: 0, width: 80, height: 40 }, focused_pane_id: 'p1', splits: [], zoomed: false, panes: [{ pane_id: 'p1', rect: { x: 0, y: 0, width: 80, height: 40 } }] }],
  agents: [{ workspace_id: 'w1', tab_id: 't1', pane_id: 'p1', name: 'claude', agent: 'claude', agent_status: 'working' }],
}

// 每个 fixture 重置。transcript：ok 正常返回，hang 挂起到 release()，drop 直接断开 socket。
let login, signedIn, transcriptMode, liveSession, fresh
const held = []
const requests = []
const sendJSON = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)) }
function transcriptPage(url) {
  const records = liveSession === SESSION ? HISTORY.concat(fresh ? [FRESH] : [], [ASK]) : OTHER
  const bound = url.searchParams.get('session')
  return { supported: true, agent: 'claude', session_id: liveSession, binding: bound ? 'selected' : 'verified', session: `candidate-${liveSession.slice(0, 4)}`, messages: url.searchParams.get('cursor') ? [] : records, next_cursor: 'c1', has_more: false, skipped: 0 }
}
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost')
  const path = url.pathname
  if (path.startsWith('/api/')) requests.push({ method: req.method, path })
  // 同源的空白页：在应用打开库之前先放进旧版本的副本。
  if (path === '/blank.html') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<!doctype html><title>blank</title>'); return }
  if (/^\/api\/hosts\/chat-test\/panes\/p1\/transcript$/.test(path)) {
    if (transcriptMode === 'drop') { req.socket.destroy(); return }
    if (transcriptMode === 'hang') { held.push(() => sendJSON(res, 200, transcriptPage(url))); return }
    return sendJSON(res, 200, transcriptPage(url))
  }
  if (req.method === 'POST' && path.endsWith('/dialog/answer')) return sendJSON(res, 200, { ok: true })
  if (path.endsWith('/dialog')) return sendJSON(res, 200, { dialog: DIALOG, input_ready: true })
  if (path === '/api/logout') { signedIn = false; return sendJSON(res, 200, { ok: true }) }
  if (path === '/api/me' && !signedIn) return sendJSON(res, 401, { error: 'unauthorized' })
  const json = path === '/api/bootstrap/status' ? { required: false, registration: 'closed' }
    : path === '/api/me' ? { user: { id: 'chat-user', email: 'chat@example.test', display_name: 'Chat', role: 'admin' }, csrf_token: 'test', session_id: login }
    : path === '/api/me/workbench-session' ? { session: null }
    : path === '/api/hosts/' ? { hosts: [host] }
    : path === '/api/hosts/chat-test/' ? { host }
    : path === '/api/host-folders/' ? { folders: [] }
    : path === '/api/ssh-keys/' ? { keys: [] }
    : path === '/api/agents' ? { agents: [], terminals: [], hosts: [], attention_count: 0 }
    : null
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

function setTranscript(mode) {
  transcriptMode = mode
  held.length = 0
}
function release() {
  transcriptMode = 'ok'
  for (const respond of held.splice(0)) respond()
}

async function fixture(browser, options, { noIndexedDB = false, before } = {}) {
  login = 'chat-session'; signedIn = true; liveSession = SESSION; fresh = false
  setTranscript('ok')
  requests.length = 0
  const context = await browser.newContext(options)
  if (noIndexedDB) await context.addInitScript(() => { Object.defineProperty(window, 'indexedDB', { configurable: true, value: undefined }) })
  const page = await context.newPage()
  page.setDefaultTimeout(10_000)
  const errors = [], warnings = [], sockets = []
  const ws = { down: false, hold: false, held: null, attempts: 0 }
  // WebKit 把页面重载打断的同源 API 请求报成 pageerror「… due to access control checks」，不是跨域问题
  // （见 test-pwa.mjs、test-workbench-display.mjs）；只放过这一种，别的错误照样算失败。
  const webkit = browser.browserType().name() === 'webkit'
  page.on('pageerror', (error) => { if (!(webkit && /\/api\/\S+ due to access control checks\.?$/.test(error.message))) errors.push(error.message) })
  page.on('console', (message) => { if (message.type() === 'warning' || message.type() === 'warn') warnings.push(message.text()) })
  await context.routeWebSocket('**/api/hosts/*/ws', (socket) => {
    ws.attempts++
    if (ws.down) { socket.close(); return }
    sockets.push(socket)
    const welcome = () => {
      socket.send(JSON.stringify({ t: 'server_info' }))
      socket.send(JSON.stringify({ t: 'conn', state: 'ready' }))
      socket.send(JSON.stringify({ t: 'snapshot', snapshot }))
    }
    socket.onMessage((raw) => {
      if (typeof raw !== 'string') return
      const message = JSON.parse(raw)
      if (message.t === 'hello' && ws.hold) {
        socket.send(JSON.stringify({ t: 'conn', state: 'connecting' }))
        ws.held = welcome
      } else if (message.t === 'hello') welcome()
      else if (message.t === 'call' || message.t === 'screen.watch') socket.send(JSON.stringify({ t: 'result', id: message.id, result: {} }))
    })
  })
  if (before) await before(page)
  await page.goto(`${base}/h/chat-test?pane=p1`)
  // disconnect 断开工作台连接并拒绝重连；hold 之后接通但停在连接中，release 才补发 snapshot。
  const disconnect = () => { ws.down = true; for (const socket of sockets.splice(0)) socket.close() }
  const hold = () => { ws.down = false; ws.hold = true }
  const release = () => { ws.hold = false; ws.held?.(); ws.held = null }
  return { context, page, errors, warnings, disconnect, hold, release, attempts: () => ws.attempts }
}

// Every fixture closes its own browser context on success and on failure so a
// failed assertion can never leave a browser holding the event loop open.
async function withFixture(browser, options, fixtureOptions, body) {
  const f = await fixture(browser, options, fixtureOptions)
  try { return await body(f) } finally { await f.context.close() }
}

async function screenshot(page, name) {
  if (!artifacts) return
  await mkdir(artifacts, { recursive: true })
  await page.screenshot({ path: join(artifacts, name + '.png') })
}

// 直接读库；库还不存在时不去打开，免得建出一个没有 store 的空库。
// CI 上的原生 WebKit 偶尔在导航时报「WebKit encountered an internal error」（见 test-pwa.mjs）：
// 只对这一种错误重试一次，别的照样失败。
async function reload(page) {
  try {
    await page.reload()
  } catch (error) {
    if (!/WebKit encountered an internal error/.test(String(error?.message))) throw error
    await page.reload()
  }
}

// 只读看库：库在这次打开时才被建出来（刚被应用删掉，或者从没建过）就中止，不在测试里造出一个空库；
// 没有 copies 表时也算没有副本。轮询期间撞上应用删库时，open 会排在删除后面，不能当成出错。
const storedCopies = (page) => page.evaluate(async () => {
  if (!(await indexedDB.databases()).some((db) => db.name === 'herdrx-chat-copy')) return []
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('herdrx-chat-copy')
    let created = false
    open.onupgradeneeded = (event) => { if (event.oldVersion === 0) { created = true; open.transaction.abort() } }
    open.onerror = () => (created ? resolve([]) : reject(open.error))
    open.onsuccess = () => {
      const db = open.result
      if (!db.objectStoreNames.contains('copies')) { db.close(); resolve([]); return }
      const store = db.transaction('copies').objectStore('copies')
      const keys = store.getAllKeys()
      const values = store.getAll()
      values.onsuccess = () => { db.close(); resolve(keys.result.map((key, index) => ({ key, value: values.result[index] }))) }
    }
  })
})

// 模拟切到后台再切回来：转入后台时立即写副本，不用等 10 秒。
const hideAndShow = (page) => page.evaluate(() => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
  document.dispatchEvent(new Event('visibilitychange'))
  delete document.visibilityState
  document.dispatchEvent(new Event('visibilitychange'))
})

// 从对话记录的最后一个按钮往后按 Tab，返回落进标题栏或输入区（卡片、输入框）的那些焦点。
async function tabIntoControls(page, log) {
  await log.locator('button').last().focus()
  const landed = []
  for (let i = 0; i < 25; i++) {
    await page.keyboard.press('Tab')
    const where = await page.evaluate(() => {
      const node = document.activeElement
      return node?.closest('.chat-compose, .chat-head') ? node.getAttribute('aria-label') || node.textContent.trim().slice(0, 20) || node.tagName : ''
    })
    if (where) landed.push(where)
  }
  return landed
}
const focusable = (locator) => locator.evaluate((node) => { node.focus(); return document.activeElement === node })
const hittable = (locator) => locator.evaluate((node) => { const rect = node.getBoundingClientRect(); return node.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)) })
const inert = (locator) => locator.evaluate((node) => Boolean(node.closest('[inert]')))
async function clickCenter(page, locator) {
  const box = await locator.boundingBox()
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
}

const answers = () => requests.filter((item) => item.method === 'POST' && item.path.includes('/dialog')).length
const noOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
const copyWarnings = (warnings) => warnings.filter((line) => line.includes('离线副本'))

const desktop = { viewport: { width: 1280, height: 800 } }
const phoneFor = (name) => ({ viewport: { width: 390, height: 844 }, hasTouch: true, ...(name !== 'firefox' ? { isMobile: true } : {}) })

// 低内存机器上限制渲染进程与堆大小，避免浏览器自身被 OOM 掉。
const launchArgs = ['--disable-gpu', '--disable-software-rasterizer', '--renderer-process-limit=2', '--js-flags=--max-old-space-size=384']
const engines = process.env.HERDRX_TEST_ENGINES?.split(',') || ['chromium']
try {
  for (const name of engines) {
    const browser = await ({ chromium, firefox, webkit })[name].launch({ headless: true, args: name === 'chromium' ? launchArgs : [] })
    try {
      for (const [label, options] of [['desktop', desktop], ['phone', phoneFor(name)]]) {
        // 写入、刷新后先显示副本、读失败、换了会话。
        await withFixture(browser, options, {}, async ({ page, errors, warnings, disconnect }) => {
          const chat = page.getByRole('region', { name: '对话视图' })
          const note = chat.getByRole('note').filter({ hasText: '离线副本 · 保存于' })
          const card = page.getByRole('group', { name: /^Claude 在/ })
          await expect(chat.getByText('历史第 29 条').first()).toBeVisible()
          await expect(card).toBeVisible()
          if (label === 'desktop') {
            // 实时记录停 10 秒没变才写。
            assert.deepEqual(await storedCopies(page), [], `${name}: the copy was written before the quiet period`)
            await expect.poll(async () => (await storedCopies(page)).length, { timeout: 15_000 }).toBe(1)
          } else {
            await hideAndShow(page)
            await expect.poll(async () => (await storedCopies(page)).length).toBe(1)
          }
          const [{ key, value }] = await storedCopies(page)
          assert.equal(key, `chat-session/chat-test/${SESSION}`)
          assert.deepEqual(Object.keys(value).sort(), ['agent', 'cwd', 'host', 'login', 'paneID', 'records', 'savedAt', 'schema', 'sessionID'])
          assert.deepEqual({ ...value, savedAt: 'x', records: value.records.length }, { schema: 2, login: 'chat-session', host: 'chat-test', sessionID: SESSION, paneID: 'p1', agent: 'claude', cwd: '/workspace/example', savedAt: 'x', records: HISTORY.length - 1 })
          assert.ok(!JSON.stringify(value).includes('candidate-'), `${name}: the copy kept a candidate id`)
          // 只存文本：工具结果、提问整条不存，工具调用只剩名字，思考、命令、文件内容和输出都不在。
          assert.deepEqual(value.records.map((record) => record.id), HISTORY.filter((record) => record.role !== 'tool').map((record) => record.id))
          const tools = value.records.find((record) => record.id === 'tools')
          assert.deepEqual(JSON.parse(JSON.stringify(tools.blocks)), [{ type: 'text', text: '我先看看配置。' }, { type: 'tool-call', call_id: '', name: 'Bash' }, { type: 'tool-call', call_id: '', name: 'Write' }])
          assert.deepEqual(leaks(value), [], `${name}: the copy kept tool input or output`)

          // 刷新，首屏一直不回：先显示副本，待答提问不出卡片、不读屏。
          setTranscript('hang')
          const before = requests.length
          await reload(page)
          await expect(note).toBeVisible()
          await expect(chat.getByText('历史第 29 条').first()).toBeVisible()
          await expect(chat.getByText('正在读取会话记录')).toHaveCount(0)
          await expect.poll(() => held.length).toBeGreaterThan(0)
          // 工作组照样收起、计数，展开每一行也看不到命令、文件内容和输出。
          const work = chat.getByRole('region', { name: '工作过程' })
          await work.getByRole('button', { name: /^已工作.*运行 1 条命令和创建 1 个文件/ }).click()
          for (const row of await work.getByRole('button', { name: /（未完成）$/ }).all()) await row.click()
          await expect(work.getByText('运行命令')).toBeVisible()
          await expect(work.getByText('我先看看配置。')).toBeVisible()
          assert.deepEqual(leaks(await chat.innerText()), [], `${name} ${label}: the offline copy shows tool content`)
          assert.ok(await noOverflow(page), `${name} ${label}: the offline copy overflows horizontally`)
          await screenshot(page, `${name}-${label}-copy`)
          await page.waitForTimeout(1000)
          await expect(card).toHaveCount(0)
          assert.equal(requests.slice(before).filter((item) => item.path.endsWith('/dialog')).length, 0, `${name}: the copy read the dialog`)
          // 放行后换成实时记录，提问卡片照常出现。
          fresh = true
          release()
          await expect(chat.getByText('刚读到的新回答')).toBeVisible()
          await expect(note).toHaveCount(0)
          await expect(card).toBeVisible()

          // 首屏读失败：留着副本，提示上面是离线副本。
          setTranscript('drop')
          await reload(page)
          await expect(note).toBeVisible()
          await expect(chat.getByRole('alert', { name: '读取会话记录失败' })).toContainText('上面是离线副本', { timeout: 15_000 })
          await expect(chat.getByText('历史第 29 条').first()).toBeVisible()
          await expect(card).toHaveCount(0)

          // 这个 pane 现在是另一个会话：读回来之后副本不再显示。
          liveSession = OTHER_SESSION
          setTranscript('hang')
          await reload(page)
          await expect(note).toBeVisible()
          release()
          await expect(chat.getByText('另一个会话的回答')).toBeVisible()
          await expect(note).toHaveCount(0)
          await expect(chat.getByText('历史第 29 条')).toHaveCount(0)

          // 断线时输入框也用不了；从横幅回主机，退出登录后库清空。
          const log = chat.getByRole('log', { name: '对话记录' })
          const textbox = chat.getByRole('textbox', { name: '对话输入内容' })
          const banner = page.locator('.connection-banner')
          await expect(textbox).toBeVisible()
          disconnect()
          await expect(banner).toContainText('已断开', { timeout: 20_000 })
          assert.ok(await inert(textbox), `${name} ${label}: the composer stays usable offline`)
          assert.deepEqual(await tabIntoControls(page, log), [], `${name} ${label}: Tab reaches the composer offline`)
          assert.equal(await focusable(textbox), false, `${name} ${label}: the composer takes focus offline`)
          await clickCenter(page, textbox)
          await page.keyboard.type('x')
          assert.equal(await textbox.inputValue(), '', `${name} ${label}: typing reached the composer offline`)
          assert.ok((await storedCopies(page)).length > 0)
          await banner.getByRole('button', { name: '返回主机' }).click()
          // 手机上主机页的退出在「更多」菜单里。
          if (label === 'phone') {
            await page.getByRole('button', { name: '更多', exact: true }).click()
            await page.getByRole('menuitem', { name: '退出登录' }).click()
          } else await page.getByRole('button', { name: '退出', exact: true }).click()
          await page.getByRole('alertdialog', { name: '退出登录' }).getByRole('button', { name: '退出登录' }).click()
          await expect(page.getByRole('heading', { name: '欢迎回来' })).toBeVisible()
          await expect.poll(async () => (await storedCopies(page)).length).toBe(0)
          assert.equal(answers(), 0, `${name}: something answered the question`)
          assert.deepEqual(copyWarnings(warnings), [])
          assert.deepEqual(errors, [])
        })

        // 断线：横幅代替遮罩，对话能读能滚，卡片不能答；重新连上后卡片照常能答。
        await withFixture(browser, options, {}, async ({ page, errors, warnings, disconnect, hold, release, attempts }) => {
          const chat = page.getByRole('region', { name: '对话视图' })
          const log = chat.getByRole('log', { name: '对话记录' })
          const card = page.getByRole('group', { name: /^Claude 在/ })
          const option = card.getByRole('list', { name: '选项' }).getByRole('button').first()
          const banner = page.locator('.connection-banner')
          await expect(option).toBeEnabled()
          await expect(page.locator('[inert]')).toHaveCount(0)
          // WebKit 默认 Tab 不经过按钮，只在 Chromium 上确认连着时 Tab 走得到卡片。
          if (name === 'chromium') assert.ok((await tabIntoControls(page, log)).length > 0, `${label}: Tab does not reach the card while connected`)
          disconnect()
          await expect(banner).toContainText('已断开', { timeout: 20_000 })
          await expect(page.locator('.connection-overlay')).toHaveCount(0)
          assert.ok(await inert(card), `${name} ${label}: the card stays answerable offline`)
          assert.deepEqual(await tabIntoControls(page, log), [], `${name} ${label}: Tab reaches the card offline`)
          assert.equal(await focusable(option), false, `${name} ${label}: a card option takes focus offline`)
          await clickCenter(page, option)
          for (const action of ['立即重连', '返回主机']) {
            const button = banner.getByRole('button', { name: action })
            assert.ok(await hittable(button), `${name} ${label}: ${action} is covered`)
            assert.ok(await focusable(button), `${name} ${label}: ${action} cannot take focus`)
          }
          const box = await log.boundingBox()
          const reachable = await log.evaluate((node, point) => !node.closest('[inert]') && Boolean(document.elementFromPoint(point.x, point.y)?.closest('[role=log]')), { x: box.x + box.width / 2, y: box.y + box.height / 2 })
          assert.ok(reachable, `${name} ${label}: the conversation is covered offline`)
          const max = await log.evaluate((node) => { node.scrollTop = node.scrollHeight; return node.scrollHeight - node.clientHeight })
          assert.ok(max > 0, `${name} ${label}: the conversation does not scroll`)
          if (label === 'desktop') {
            await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
            await page.mouse.wheel(0, -300)
            await expect.poll(() => log.evaluate((node) => node.scrollTop)).toBeLessThan(max)
          }
          assert.equal(await page.locator('.workbench-short').count(), 0, `${name} ${label}: the banner squeezed the workbench`)
          assert.ok(await noOverflow(page), `${name} ${label}: the banner overflows horizontally`)
          await screenshot(page, `${name}-${label}-banner`)
          assert.equal(answers(), 0, `${name} ${label}: the card was answered offline`)
          // 立即重连点得动：还在拒绝时点一下，马上多一次连接尝试。
          const tried = attempts()
          await banner.getByRole('button', { name: '立即重连' }).click()
          await expect.poll(attempts).toBeGreaterThan(tried)
          await expect(banner).toContainText('已断开')
          // 重试接通了、还没拿到 snapshot：停在连接中，只读不解除。
          hold()
          await banner.getByRole('button', { name: '立即重连' }).click()
          await expect(banner).toContainText('连接中')
          assert.ok(await inert(card), `${name} ${label}: the card unlocks while reconnecting`)
          assert.equal(await focusable(option), false, `${name} ${label}: a card option takes focus while reconnecting`)
          await clickCenter(page, option)
          assert.equal(answers(), 0, `${name} ${label}: the card was answered while reconnecting`)
          // 回到 ready 后立刻去掉 inert，卡片能聚焦、能作答。
          release()
          await expect(banner).toHaveCount(0)
          await expect(page.locator('[inert]')).toHaveCount(0)
          assert.equal(await focusable(option), true, `${name} ${label}: the card stays locked after reconnecting`)
          await option.click()
          await expect.poll(answers).toBe(1)
          assert.deepEqual(copyWarnings(warnings), [])
          assert.deepEqual(errors, [])
        })
      }

      // 刷新到主机页、不进对话直接退出登录：这次页面没读写过副本，库照样清空。
      await withFixture(browser, desktop, {}, async ({ page, errors, warnings }) => {
        await expect(page.getByRole('group', { name: /^Claude 在/ })).toBeVisible()
        await hideAndShow(page)
        await expect.poll(async () => (await storedCopies(page)).length).toBe(1)
        await page.goto(`${base}/`)
        const signOut = page.getByRole('button', { name: '退出', exact: true })
        await expect(signOut).toBeVisible()
        assert.equal(await page.getByRole('region', { name: '对话视图' }).count(), 0, `${name}: the host page opened a chat view`)
        assert.equal((await storedCopies(page)).length, 1, `${name}: the copy was dropped before sign-out`)
        await signOut.click()
        await page.getByRole('alertdialog', { name: '退出登录' }).getByRole('button', { name: '退出登录' }).click()
        await expect(page.getByRole('heading', { name: '欢迎回来' })).toBeVisible()
        await expect.poll(async () => (await storedCopies(page)).length).toBe(0)
        assert.deepEqual(copyWarnings(warnings), [])
        assert.deepEqual(errors, [])
      })

      // 旧版本存下的副本（格式 1，原样带着工具输入和输出）：升级时整库清掉，没打开过的 pane 的也不留。
      await withFixture(browser, desktop, { before: async (page) => {
        setTranscript('hang')
        await page.goto(`${base}/blank.html`)
        const old = (paneID, sessionID) => ({ key: `chat-session/chat-test/${sessionID}`, value: { schema: 1, login: 'chat-session', host: 'chat-test', sessionID, paneID, agent: 'claude', cwd: '/workspace/example', savedAt: new Date().toISOString(), records: [...HISTORY, ASK] } })
        await page.evaluate((entries) => new Promise((resolve, reject) => {
          const open = indexedDB.open('herdrx-chat-copy', 1)
          open.onupgradeneeded = () => {
            const store = open.result.createObjectStore('copies')
            store.createIndex('pane', ['login', 'host', 'paneID'])
            store.createIndex('savedAt', 'savedAt')
            for (const { key, value } of entries) store.put(value, key)
          }
          open.onsuccess = () => { open.result.close(); resolve() }
          open.onerror = () => reject(open.error)
        }), [old('p1', SESSION), old('p9', OTHER_SESSION)])
        assert.equal((await storedCopies(page)).length, 2)
      } }, async ({ page, errors, warnings }) => {
        const chat = page.getByRole('region', { name: '对话视图' })
        await expect(chat.getByText('正在读取会话记录')).toBeVisible()
        await expect.poll(async () => (await page.evaluate(() => indexedDB.databases())).find((db) => db.name === 'herdrx-chat-copy')?.version).toBe(2)
        assert.deepEqual(await storedCopies(page), [], `${name}: copies in the first format survived the upgrade`)
        await expect(chat.getByRole('note').filter({ hasText: '离线副本' })).toHaveCount(0)
        release()
        await expect(chat.getByText('历史第 29 条').first()).toBeVisible()
        assert.deepEqual(copyWarnings(warnings), [])
        assert.deepEqual(errors, [])
      })

      // 换了登录会话：看不到也不留着上一个登录的副本。
      await withFixture(browser, desktop, {}, async ({ page, errors }) => {
        const chat = page.getByRole('region', { name: '对话视图' })
        await expect(page.getByRole('group', { name: /^Claude 在/ })).toBeVisible()
        await hideAndShow(page)
        await expect.poll(async () => (await storedCopies(page)).length).toBe(1)
        login = 'chat-session-2'
        setTranscript('hang')
        await reload(page)
        await expect(chat.getByText('正在读取会话记录')).toBeVisible()
        await expect.poll(async () => (await storedCopies(page)).length).toBe(0)
        await expect(chat.getByRole('note').filter({ hasText: '离线副本' })).toHaveCount(0)
        release()
        await expect(chat.getByText('历史第 29 条').first()).toBeVisible()
        assert.deepEqual(errors, [])
      })

      // 没有 IndexedDB：和没有副本时一样，不报错也不提示。
      await withFixture(browser, desktop, { noIndexedDB: true }, async ({ page, errors, warnings }) => {
        const chat = page.getByRole('region', { name: '对话视图' })
        assert.equal(await page.evaluate(() => typeof indexedDB), 'undefined')
        await expect(chat.getByText('历史第 29 条').first()).toBeVisible()
        await hideAndShow(page)
        setTranscript('hang')
        await reload(page)
        await expect(chat.getByText('正在读取会话记录')).toBeVisible()
        await expect(chat.getByRole('note').filter({ hasText: '离线副本' })).toHaveCount(0)
        release()
        await expect(chat.getByText('历史第 29 条').first()).toBeVisible()
        assert.deepEqual(copyWarnings(warnings), [])
        assert.deepEqual(errors, [])
      })
      console.log(`${name}: chat offline copy PASS`)
    } finally {
      await browser.close()
    }
  }
  console.log('chat offline copy browser smoke passed')
} finally {
  await new Promise((done) => server.close(done))
}
