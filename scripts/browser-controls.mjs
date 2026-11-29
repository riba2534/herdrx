import { expect } from '../web/node_modules/@playwright/test/index.mjs'

// Interact with the same DOM options used by mouse, touch, and keyboard users.
export async function chooseOption(trigger, choice) {
  await trigger.click()
  const list = trigger.page().getByRole('listbox')
  const option = typeof choice === 'object' && choice.label !== undefined
    ? list.getByRole('option', { name: choice.label, exact: true })
    : list.getByRole('option').locator(`xpath=self::*[@data-value=${xpathLiteral(typeof choice === 'object' ? choice.value : choice)}]`)
  await option.click()
}
function xpathLiteral(value) {
  if (!value.includes("'")) return `'${value}'`
  return `concat('${value.split("'").join("',\"'\",'")}')`
}
export async function acceptConfirmation(page, name) {
  const dialog = page.getByRole('alertdialog')
  await (name ? dialog.getByRole('button', { name, exact: true }) : dialog.locator('.button-danger, .button-primary')).click()
}

export async function openSiteNav(page, name) {
  const more = page.getByRole('button', { name: '更多', exact: true })
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (await more.isVisible().catch(() => false)) {
        await more.click()
        await page.getByRole('menuitem', { name, exact: true }).click({ timeout: 4000 })
        return
      }
      await page.getByRole('button', { name, exact: true }).click()
      return
    } catch (error) {
      if (attempt === 2) throw error
      await page.keyboard.press('Escape').catch(() => {})
    }
  }
}

// 本地假服务器上的发送替身：把 POST /api/hosts/{id}/panes/{pane}/prompt 交给 handler(pane, body)，
// 返回值作为 JSON 响应。真实服务端在这里读屏防护，再按“正文 + 回车”两腿送入。
// 用假服务器而不是 page.route：Service Worker 接管页面后，WebKit 的 page.route 拦不到页面发出的 fetch。
export async function servePanePrompt(req, res, path, handler) {
  const match = handler && req.method === 'POST' && path.match(/^\/api\/hosts\/[^/]+\/panes\/([^/]+)\/prompt$/)
  if (!match) return false
  let raw = ''
  for await (const chunk of req) raw += chunk
  const payload = await handler(decodeURIComponent(match[1]), raw ? JSON.parse(raw) : {})
  res.setHeader('content-type', 'application/json')
  res.end(JSON.stringify(payload))
  return true
}

// 工作台默认打开 Web UI 模式；测终端工作台的脚本用它在页面加载前进入 Web Shell 模式（按设备记住的那个偏好）。
export function enterShellMode(context) {
  return context.addInitScript(() => localStorage.setItem('herdrx.workbench-mode.v1', 'shell'))
}

// 把会话的终端原地打开的深链，和通知、「打开终端」用的是同一个地址。
export function terminalURL(base, hostID, paneID) {
  return `${base}/h/${encodeURIComponent(hostID)}?pane=${encodeURIComponent(paneID)}&terminal=1`
}

// 手机 Web UI 没有侧栏和切换面板：退回任务列表，筛出「终端」（给了 host 时先筛主机），用那一行的「打开终端」进去，和用户点的一样。
export async function openTerminalFromTaskList(page, title, { host } = {}) {
  await page.getByRole('button', { name: '返回任务列表', exact: true }).click()
  await expect(page.getByRole('heading', { name: '任务', level: 1 })).toBeVisible()
  const filters = page.getByRole('navigation', { name: '筛选' })
  if (host) await filters.getByRole('button', { name: host, exact: true }).click()
  await filters.getByRole('button', { name: '终端', exact: true }).click()
  // 像手指那样先把这一行滚到视口中间、停稳再点它的 ⋯：横屏时最后几行压在底部的任务导航下面，
  // 点击时顺带的滚动晚一帧才发出 scroll 事件，而滚动页面会关掉刚打开的菜单。
  const more = page.getByRole('button', { name: `${title} 的操作`, exact: true })
  await more.evaluate((el) => el.scrollIntoView({ block: 'center' }))
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
  await more.click()
  await page.getByRole('menu', { name: '会话操作' }).getByRole('menuitem', { name: '打开终端', exact: true }).click()
}
