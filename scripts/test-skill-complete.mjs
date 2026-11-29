#!/usr/bin/env node
// 对话输入框 skill 补全的浏览器回归：真实 web/dist，假后端。
// 用法：make web-build 之后 HERDRX_TEST_ENGINES=chromium,firefox,webkit node scripts/test-skill-complete.mjs
//
// 全部是假的后端，任何一步都不碰真实 Herdr 主机 / pane / 会话记录：
// - 假工作台 WebSocket：快照里只有一个运行中的 Claude pane；记下 `pane.send_keys`，用来判断 Esc 有没有被当成中断。
// - 假会话记录：不带 session 时给一个候选，选中后返回空对话。
// - 假 skill 列表 `GET …/panes/p1/skills?session=`：名字和描述都是合成的，记下每次请求带的 session。
// - 假读屏 `GET …/panes/p1/dialog` 与假发送 `POST …/prompt`：WebKit 的 page.route 拦不到这些 fetch，所以放在本服务里。
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile, mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { chromium, firefox, webkit, expect } from '../web/node_modules/@playwright/test/index.mjs'
import { servePanePrompt } from './browser-controls.mjs'

const dist = fileURLToPath(new URL('../web/dist/', import.meta.url))
const artifacts = process.env.HERDRX_SKILL_COMPLETE_ARTIFACTS
const host = { id: 'skill-test', name: '补全测试', transport: 'ssh' }
const SESSION = 'aaaa1111-2222-4333-8444-555555555555'
const CANDIDATE = 'candidate-p1'
// 条目要多到列表出滚动条，才能验证方向键把选中项滚进可见区。
const SKILLS = [
  { name: 'code-review', description: '检查当前改动里的问题' },
  { name: 'release-notes', description: '按提交记录整理发布说明' },
  { name: 'review-notes', description: '汇总评审意见' },
  ...Array.from({ length: 12 }, (_, i) => ({ name: `sample-${String(i + 1).padStart(2, '0')}`, description: `合成的第 ${i + 1} 个示例` })),
  { name: 'manual-draft', manual: true },
]
const snapshot = {
  protocol: 1, version: 'test', focused_workspace_id: 'w1', focused_tab_id: 't1', focused_pane_id: 'p1',
  workspaces: [{ workspace_id: 'w1', active_tab_id: 't1', label: '补全测试', number: 1, pane_count: 1, tab_count: 1, agent_status: 'working' }],
  tabs: [{ workspace_id: 'w1', tab_id: 't1', label: '开发终端', number: 1, pane_count: 1, agent_status: 'working' }],
  // 运行中：输入框外按 Esc 会中断这一轮，补全弹层打开时不能。
  panes: [{ workspace_id: 'w1', tab_id: 't1', pane_id: 'p1', label: '终端 1', cwd: '/workspace/example', terminal_id: 'term1', revision: 1, agent_status: 'working', agent: 'claude' }],
  layouts: [{ workspace_id: 'w1', tab_id: 't1', area: { x: 0, y: 0, width: 160, height: 40 }, focused_pane_id: 'p1', splits: [], zoomed: false, panes: [{ pane_id: 'p1', rect: { x: 0, y: 0, width: 160, height: 40 } }] }],
  agents: [],
}

const sendJSON = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }

// 当前 fixture 的记录；同一时刻只有一个 fixture 在用。
let current = null
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost')
  const path = url.pathname
  if (await servePanePrompt(req, res, path, current?.prompt)) return

  if (path === '/api/hosts/skill-test/panes/p1/transcript') {
    if (!url.searchParams.get('session')) return sendJSON(res, 200, { supported: true, agent: 'claude', candidates: [{ id: CANDIDATE, agent: 'claude', session_id: SESSION, updated_at: '2026-09-13T05:00:00.000Z' }], messages: [] })
    return sendJSON(res, 200, { supported: true, agent: 'claude', session_id: SESSION, binding: 'selected', messages: [], skipped: 0, has_more: false })
  }
  if (path === '/api/hosts/skill-test/panes/p1/skills') {
    current?.skills.push(url.searchParams.get('session'))
    return sendJSON(res, 200, { skills: SKILLS })
  }
  if (path === '/api/hosts/skill-test/panes/p1/dialog') {
    if (current) current.dialogs += 1
    return sendJSON(res, 200, { dialog: null, input_ready: true, looks_like_dialog: false })
  }

  const json = path === '/api/bootstrap/status' ? { required: false } : path === '/api/me' ? { user: { id: 'skill-user', email: 'skill@example.test', display_name: 'Skill', role: 'admin' }, csrf_token: 'skill-csrf', session_id: 'skill-session' } : path === '/api/me/workbench-session' ? { session: null } : path === '/api/hosts/' ? { hosts: [host] } : path === '/api/hosts/skill-test/' ? { host } : null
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

async function fixture(browser, options) {
  const context = await browser.newContext(options)
  const page = await context.newPage()
  page.setDefaultTimeout(10_000)
  const f = { context, page, errors: [], messages: [], prompts: [], skills: [], dialogs: 0 }
  f.prompt = async (pane, body) => { f.prompts.push({ pane, text: body.text, submit: body.submit }); return { delivered: 'sent' } }
  current = f
  page.on('pageerror', (error) => f.errors.push(error.message))
  await page.routeWebSocket('**/api/hosts/*/ws', (ws) => {
    ws.onMessage((raw) => {
      if (typeof raw !== 'string') return
      const message = JSON.parse(raw)
      f.messages.push(message)
      if (message.t === 'hello') {
        ws.send(JSON.stringify({ t: 'server_info' }))
        ws.send(JSON.stringify({ t: 'conn', state: 'ready' }))
        ws.send(JSON.stringify({ t: 'snapshot', snapshot }))
      } else if (message.t === 'call') {
        ws.send(JSON.stringify({ t: 'result', id: message.id, result: {} }))
      }
    })
  })
  await page.goto(base + '/h/skill-test?pane=p1')
  await expect(chatRegion(page)).toBeVisible()
  return f
}

async function withFixture(browser, options, body) {
  const f = await fixture(browser, options)
  try { return await body(f) } finally { await f.context.close(); current = null }
}

async function screenshot(page, name) {
  if (!artifacts) return
  await mkdir(artifacts, { recursive: true })
  await page.screenshot({ path: join(artifacts, name + '.png'), fullPage: true })
}

const chatRegion = (page) => page.getByRole('region', { name: '对话视图' })
const input = (chat) => chat.getByRole('textbox', { name: '对话输入内容' })
const listbox = (chat) => chat.getByRole('listbox', { name: 'skill 补全' })
const optionNames = (chat) => listbox(chat).locator('code').allTextContents()
const selectedName = (chat) => listbox(chat).locator('[aria-selected="true"] code').textContent()
const interrupts = (f) => f.messages.filter((item) => item.t === 'call' && item.method === 'pane.send_keys' && item.params?.keys?.includes('esc')).length

/** 选中候选，对上会话记录；skill 列表只有对上之后才读得到。 */
async function bind(chat, tap) {
  const candidate = chat.getByRole('button', { name: /aaaa1111/ })
  await (tap ? candidate.tap() : candidate.click())
  await expect(chat.getByRole('region', { name: '会话记录候选' })).toHaveCount(0)
}

async function geometry(page) {
  return page.evaluate(() => {
    const box = (selector) => {
      const element = document.querySelector(selector)
      if (!element || !element.getClientRects().length) return null
      const rect = element.getBoundingClientRect()
      return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, height: rect.height }
    }
    const list = document.querySelector('.skill-completion-list')
    return {
      popup: box('.skill-completion'), input: box('.chat-compose .composer-input'), option: box('.skill-completion-option'),
      width: document.documentElement.clientWidth, height: window.visualViewport?.height ?? window.innerHeight,
      scroll: document.documentElement.scrollWidth, scrolls: Boolean(list && list.scrollHeight > list.clientHeight),
    }
  })
}

/** 弹层在可视区内、贴在输入框上方不盖住它，输入框本身也在可视区内。 */
function assertPlaced(g, label) {
  assert.ok(g.popup && g.input, `${label}：补全弹层或输入框没有渲染`)
  assert.ok(g.popup.left >= 0 && g.popup.right <= g.width + 1, `${label}：弹层横向超出视口 ${JSON.stringify(g.popup)}`)
  assert.ok(g.popup.top >= 0, `${label}：弹层顶部超出视口 ${g.popup.top}`)
  assert.ok(g.popup.bottom <= g.input.top + 1, `${label}：弹层盖住了输入框 ${g.popup.bottom} > ${g.input.top}`)
  assert.ok(g.input.bottom <= g.height + 1, `${label}：输入框落在可视区外 ${g.input.bottom} > ${g.height}`)
  assert.ok(g.scroll <= g.width + 1, `${label}：页面横向溢出 ${g.scroll} > ${g.width}`)
}

/** 选中项完整落在列表的可见区内。 */
const selectedInView = (chat) => listbox(chat).evaluate((list) => {
  const option = list.querySelector('[aria-selected="true"]')
  const outer = list.getBoundingClientRect(), inner = option.getBoundingClientRect()
  return inner.top >= outer.top - 1 && inner.bottom <= outer.bottom + 1
})

const engines = process.env.HERDRX_TEST_ENGINES?.split(',') || ['chromium']
try {
  for (const name of engines) {
    const browser = await ({ chromium, firefox, webkit })[name].launch({ headless: true, ...(name === 'chromium' && process.env.HERDRX_TEST_CHROMIUM ? { executablePath: process.env.HERDRX_TEST_CHROMIUM } : {}) })
    try {
      const desktop = { viewport: { width: 1280, height: 800 } }
      const phone = { viewport: { width: 390, height: 844 }, hasTouch: true, deviceScaleFactor: 2, ...(name !== 'firefox' ? { isMobile: true } : {}) }

      // 电脑：键盘选、填入不发送、Esc 只收起弹层。
      await withFixture(browser, desktop, async (f) => {
        const chat = chatRegion(f.page)
        const box = input(chat)
        await box.click()
        await box.pressSequentially('/')
        await expect(chat.locator('.skill-completion-note')).toHaveText('对上会话记录后才能列出 skill，可先发出第一条消息或选择会话记录。')
        assert.equal(f.skills.length, 0, '没对上会话记录就去读了 skill 列表')

        await bind(chat, false)
        await box.click()
        await expect(listbox(chat).getByRole('option')).toHaveCount(SKILLS.length)
        assert.deepEqual(f.skills, [CANDIDATE], 'skill 列表没有带上对话视图拿着的会话令牌')
        const opened = await geometry(f.page)
        assertPlaced(opened, `${name} 电脑`)
        assert.ok(opened.scrolls, `${SKILLS.length} 项的列表没有出滚动条，测不到滚进可见区`)
        await screenshot(f.page, `${name}-skill-desktop`)

        // 从第一项往上绕到最后一项，选中项要滚进可见区。
        await box.press('ArrowUp')
        await expect.poll(() => selectedName(chat)).toBe(`/${SKILLS.at(-1).name}`)
        assert.ok(await selectedInView(chat), '方向键选中的项没有滚进可见区')
        await expect(listbox(chat).locator('[aria-selected=true] .skill-completion-manual')).toHaveText('手动调用')
        await expect(listbox(chat).locator('.skill-completion-manual')).toHaveCount(1)
        await box.press('ArrowDown')
        await expect.poll(() => selectedName(chat)).toBe(`/${SKILLS[0].name}`)

        await box.pressSequentially('re')
        await expect.poll(() => optionNames(chat)).toEqual(['/release-notes', '/review-notes', '/code-review'])
        await box.press('ArrowDown')
        const active = await box.getAttribute('aria-activedescendant')
        assert.equal(await listbox(chat).locator(`[id="${active}"] code`).textContent(), '/review-notes', 'aria-activedescendant 没有指向选中项')
        await box.press('Enter')
        await expect(box).toHaveValue('/review-notes ')
        await expect(listbox(chat)).toHaveCount(0)
        assert.equal(f.prompts.length, 0, '回车选 skill 时把草稿发出去了')

        await box.pressSequentially('draft.md')
        await box.press('Enter')
        await expect.poll(() => f.prompts.length).toBe(1)
        assert.deepEqual(f.prompts[0], { pane: 'p1', text: '/review-notes draft.md', submit: true })
        await expect(box).toHaveValue('')

        // 弹层开着时 Esc 只收起它；输入框还有草稿时再按也不中断，清空后再按才是中断，证明这里的判定不是空的。
        await box.pressSequentially('/')
        await expect(listbox(chat)).toBeVisible()
        await box.press('Escape')
        await expect(listbox(chat)).toHaveCount(0)
        await expect(box).toBeFocused()
        await expect(box).toHaveValue('/')
        await f.page.waitForTimeout(300)
        assert.equal(f.dialogs + interrupts(f), 0, '收起补全的 Esc 被当成了中断')
        await box.press('Escape')
        await f.page.waitForTimeout(300)
        assert.equal(interrupts(f), 0, '输入框有草稿时 Esc 被当成了中断')
        await box.press('Backspace')
        await expect(box).toHaveValue('')
        await box.press('Escape')
        await expect.poll(() => interrupts(f)).toBe(1)

        // 收起后接着输入会重新打开，Tab 同样填入。
        await box.pressSequentially('/')
        await expect(listbox(chat)).toBeVisible()
        await box.press('Escape')
        await expect(listbox(chat)).toHaveCount(0)
        await box.pressSequentially('c')
        await expect.poll(() => optionNames(chat)).toEqual(['/code-review'])
        await box.press('Tab')
        await expect(box).toHaveValue('/code-review ')
        await expect(box).toBeFocused()
        assert.equal(f.prompts.length, 1)
        assert.equal(f.skills.length, 1, '30 秒内重开弹层又去读了一次 skill 列表')
        assert.deepEqual(f.errors, [])
      })

      // 电脑句中：只按前缀匹配、没有匹配项不弹、只换这一段、紧贴中文时前面补空格、Esc 后回车原样发出。
      await withFixture(browser, desktop, async (f) => {
        const chat = chatRegion(f.page)
        const box = input(chat)
        // 没对上会话记录时，句中不显示开头那条说明行。
        await box.click()
        await box.pressSequentially('看下 /tmp')
        await f.page.waitForTimeout(300)
        await expect(chat.locator('.skill-completion')).toHaveCount(0)
        await box.fill('')

        await bind(chat, false)
        await box.click()
        await box.pressSequentially('请按 /re')
        // 开头的 /re 还会列出包含 re 的 code-review，句中不列。
        await expect.poll(() => optionNames(chat)).toEqual(['/release-notes', '/review-notes'])
        assertPlaced(await geometry(f.page), `${name} 电脑句中`)
        await screenshot(f.page, `${name}-skill-midline`)
        await box.press('Enter')
        // 前面已经有空格，不再补。
        await expect(box).toHaveValue('请按 /release-notes ')
        assert.equal(await box.evaluate((element) => element.selectionStart), '请按 /release-notes '.length, '填入后光标没有停在名字后面的空格之后')
        await expect(listbox(chat)).toHaveCount(0)

        await box.pressSequentially('的说明，再看 /tmp/a')
        await expect(chat.locator('.skill-completion')).toHaveCount(0)
        await box.press('Enter')
        await expect.poll(() => f.prompts.length).toBe(1)
        assert.deepEqual(f.prompts[0], { pane: 'p1', text: '请按 /release-notes 的说明，再看 /tmp/a', submit: true })
        await expect(box).toHaveValue('')

        // 在已有的中文中间插入：段尾停在中文前，填入只换 /man，前后各补一个空格。
        await box.fill('请按的要求')
        await box.evaluate((element) => element.setSelectionRange(2, 2))
        await box.pressSequentially('/man')
        await expect.poll(() => optionNames(chat)).toEqual(['/manual-draft'])
        await expect(listbox(chat).locator('.skill-completion-manual')).toHaveText('手动调用')
        await box.press('Enter')
        await expect(box).toHaveValue('请按 /manual-draft 的要求')
        assert.equal(await box.evaluate((element) => element.selectionStart), '请按 /manual-draft '.length, '填入后光标没有停在名字后面的空格之后')
        await expect(listbox(chat)).toHaveCount(0)

        await box.fill('帮我看一下 /re')
        await expect(listbox(chat)).toBeVisible()
        await box.press('Escape')
        await expect(listbox(chat)).toHaveCount(0)
        await box.press('Enter')
        await expect.poll(() => f.prompts.length).toBe(2)
        assert.deepEqual(f.prompts[1], { pane: 'p1', text: '帮我看一下 /re', submit: true })
        await expect(box).toHaveValue('')

        // notes 只是 release-notes、review-notes 名字中间的一段，句中不弹，回车直接原样发出。
        await box.pressSequentially('再整理 /notes')
        await f.page.waitForTimeout(300)
        await expect(chat.locator('.skill-completion')).toHaveCount(0)
        await box.press('Enter')
        await expect.poll(() => f.prompts.length).toBe(3)
        assert.deepEqual(f.prompts[2], { pane: 'p1', text: '再整理 /notes', submit: true })
        assert.equal(interrupts(f), 0, '收起补全的 Esc 被当成了中断')
        assert.deepEqual(f.errors, [])
      })

      // 手机：点选不让输入框失焦；矮视口下弹层和输入框都留在可视区里。
      await withFixture(browser, phone, async (f) => {
        const chat = chatRegion(f.page)
        const box = input(chat)
        await bind(chat, true)
        await box.tap()
        await f.page.keyboard.type('/')
        await expect(listbox(chat).getByRole('option')).toHaveCount(SKILLS.length)
        const opened = await geometry(f.page)
        assertPlaced(opened, `${name} 390`)
        assert.ok(opened.option.height >= 44, `${name} 390：补全项小于 44px 触控目标（${opened.option.height}）`)
        await screenshot(f.page, `${name}-skill-phone`)
        // 窄屏下「手动调用」标记不能被挤出选项。
        const manual = listbox(chat).getByRole('option', { name: /manual-draft/ })
        await manual.scrollIntoViewIfNeeded()
        const fits = await manual.evaluate((option) => {
          const box = option.getBoundingClientRect()
          const label = option.querySelector('.skill-completion-manual').getBoundingClientRect()
          return label.width > 0 && label.left >= box.left && label.right <= box.right + 1
        })
        assert.ok(fits, `${name} 390：「手动调用」标记超出了选项`)
        await screenshot(f.page, `${name}-skill-phone-manual`)

        await listbox(chat).getByRole('option', { name: /review-notes/ }).tap()
        await expect(box).toHaveValue('/review-notes ')
        await expect(listbox(chat)).toHaveCount(0)
        await expect(box).toBeFocused()
        assert.equal(f.prompts.length, 0, '点选 skill 时把草稿发出去了')

        await box.fill('')
        await f.page.evaluate(() => {
          Object.defineProperty(window.visualViewport, 'height', { configurable: true, value: 360 })
          window.visualViewport.dispatchEvent(new Event('resize'))
        })
        await expect(f.page.locator('.workbench')).toHaveClass(/workbench-short/)
        await f.page.keyboard.type('/')
        await expect(listbox(chat)).toBeVisible()
        const short = await geometry(f.page)
        assertPlaced(short, `${name} 390 矮视口`)
        await screenshot(f.page, `${name}-skill-phone-short`)
        await listbox(chat).getByRole('option', { name: /code-review/ }).tap()
        await expect(box).toHaveValue('/code-review ')
        await expect(box).toBeFocused()
        await expect(box).toBeVisible()

        // 句中点选同样只换这一段。
        await box.fill('看下 ')
        await f.page.keyboard.type('/rel')
        await listbox(chat).getByRole('option', { name: /release-notes/ }).tap()
        await expect(box).toHaveValue('看下 /release-notes ')
        await expect(box).toBeFocused()
        assert.equal(f.prompts.length, 0)
        assert.deepEqual(f.errors, [])
      })
      console.log(`${name}: skill completion keyboard flow, mid-sentence fill, Esc without interrupt, phone tap, short viewport and placement passed`)
    } finally { await browser.close() }
  }
} finally { await new Promise((done) => server.close(done)) }
