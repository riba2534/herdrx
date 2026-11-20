/** 当前这条记录是不是从站内页面压栈进来的：是的话后退能回到那一页。 */
export function cameFromApp() {
  return (window.history.state as { inApp?: boolean } | null)?.inApp === true
}

export function navigate(path: string, { replace = false }: { replace?: boolean } = {}) {
  if (window.location.pathname === path) return
  // 替换不改变上一页，沿用当前记录的标记。
  if (replace) window.history.replaceState(window.history.state, '', path)
  else window.history.pushState({ inApp: true }, '', path)
  window.dispatchEvent(new PopStateEvent('popstate'))
}

/** 有站内上一页就后退（保留 iOS 侧滑返回）；从通知、链接或直接打开进来时换成 fallback。 */
export function navigateBack(fallback: string) {
  if (cameFromApp()) window.history.back()
  else navigate(fallback, { replace: true })
}
