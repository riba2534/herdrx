export function navigate(path: string, { replace = false, state = {} }: { replace?: boolean; state?: Record<string, unknown> } = {}) {
  if (window.location.pathname === path) return
  if (replace) window.history.replaceState(state, '', path)
  else window.history.pushState(state, '', path)
  window.dispatchEvent(new PopStateEvent('popstate'))
}
