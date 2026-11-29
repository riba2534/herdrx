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

// 手机没有侧栏：按地址切到别的会话或主机，走同页前进后退的路径，页面不重新加载。
export function navigateInApp(page, path) {
  return page.evaluate((url) => { history.pushState(null, '', url); dispatchEvent(new PopStateEvent('popstate')) }, path)
}
