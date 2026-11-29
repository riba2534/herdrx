import type { Snapshot } from '../types'
import { COMPACT_WORKBENCH_QUERY } from './displayPreferences'

export const WORKBENCH_DEVICE_KEY = 'herdrx.device.v1'
export const WORKBENCH_VISIT_KEY = 'herdrx.workbench-visit.v1'
export const WORKBENCH_SIDEBAR_KEY = 'herdrx.sidebar-open'

export type WorkbenchClientClass = 'desktop' | 'mobile'
export type WorkbenchWindowForm = 'large' | 'compact'

export type WorkbenchSession = {
  host_id: string
  workspace_id?: string
  tab_id?: string
  pane_id?: string
  device_id?: string
  client_class?: WorkbenchClientClass
  updated_at?: string
}

export type WorkbenchLocation = {
  host_id: string
  workspace_id?: string
  tab_id?: string
  pane_id?: string
}

// App caches the last GET so WorkbenchPage can apply it on the first snapshot
// instead of racing a second fetch against Herdr focused_*.
let cachedWorkbenchSession: WorkbenchSession | null | undefined

export function cacheWorkbenchSession(session: WorkbenchSession | null) {
  cachedWorkbenchSession = session
}

export function peekWorkbenchSession() {
  return cachedWorkbenchSession
}

export function resetWorkbenchSessionCache() {
  cachedWorkbenchSession = undefined
}

// 服务端只记任意设备最后用的那台主机的位置；每台主机上次的位置另记在本机，切回这台主机时用；
// 本机上次用的主机也记在本机，任务列表新建时默认用它。
const LAST_HOST_KEY = 'herdrx.workbench-last-host'

function hostLocationKey(hostID: string) {
  return `herdrx.workbench-location.${hostID}`
}

// 浏览器禁用存储时，读 localStorage 本身就会抛 SecurityError；默认参数在函数体的 try 之外求值，
// 所以先在这里接住，各函数拿到 undefined 就什么都不做。
function browserStorage(): Storage | undefined {
  try {
    return localStorage
  } catch {
    return undefined
  }
}

// 上面两项记下时登录的账号：每台主机的位置和上次用的主机只属于这个账号。
const LOCATION_OWNER_KEY = 'herdrx.workbench-location-owner'

/** 登出、登录失效（401）时清掉每台主机的位置和上次用的主机，下一个用这台设备的人看不到。 */
export function clearHostLocations(storage: Storage | undefined = browserStorage()) {
  try {
    if (!storage) return
    for (let index = storage.length - 1; index >= 0; index--) {
      const key = storage.key(index)
      if (key?.startsWith('herdrx.workbench-location.')) storage.removeItem(key)
    }
    storage.removeItem(LAST_HOST_KEY)
    storage.removeItem(LOCATION_OWNER_KEY)
  } catch {
    // Private storage may be unavailable.
  }
}

/** 登录后：换了账号（或记录不知道属于谁）就先清掉，再记下现在的账号；同一账号刷新、重新登录都保留。 */
export function retainHostLocations(userID: string, storage: Storage | undefined = browserStorage()) {
  try {
    if (!storage || !userID) return
    if (storage.getItem(LOCATION_OWNER_KEY) === userID) return
    clearHostLocations(storage)
    storage.setItem(LOCATION_OWNER_KEY, userID)
  } catch {
    // Private storage may be unavailable.
  }
}

export function rememberHostLocation(location: WorkbenchLocation, storage: Storage | undefined = browserStorage()) {
  try {
    storage?.setItem(hostLocationKey(location.host_id), JSON.stringify({ workspace_id: location.workspace_id, tab_id: location.tab_id, pane_id: location.pane_id }))
    storage?.setItem(LAST_HOST_KEY, location.host_id)
  } catch {
    // Private storage may be unavailable.
  }
}

export function lastWorkbenchHost(storage: Storage | undefined = browserStorage()) {
  try {
    return storage?.getItem(LAST_HOST_KEY) || ''
  } catch {
    return ''
  }
}

function rememberedHostLocation(hostID: string, storage: Storage | undefined): WorkbenchLocation | null {
  try {
    const parsed = JSON.parse(storage?.getItem(hostLocationKey(hostID)) || 'null') as Record<string, unknown> | null
    if (!parsed || typeof parsed.workspace_id !== 'string' || !parsed.workspace_id) return null
    const text = (value: unknown) => typeof value === 'string' ? value : ''
    return { host_id: hostID, workspace_id: parsed.workspace_id, tab_id: text(parsed.tab_id), pane_id: text(parsed.pane_id) }
  } catch {
    return null
  }
}

export function workbenchLocationFromSession(session: WorkbenchSession | null | undefined, hostID: string, storage: Storage | undefined = browserStorage()): WorkbenchLocation | null {
  if (!session?.host_id || session.host_id !== hostID) return rememberedHostLocation(hostID, storage)
  return {
    host_id: session.host_id,
    workspace_id: session.workspace_id,
    tab_id: session.tab_id,
    pane_id: session.pane_id,
  }
}

export function workbenchDeviceID(storage: Storage | undefined = browserStorage()) {
  let value: string | null = null
  try {
    value = storage?.getItem(WORKBENCH_DEVICE_KEY) ?? null
  } catch {
    // Private storage may be unavailable.
  }
  if (!value) {
    value = typeof globalThis.crypto?.randomUUID === 'function' ? globalThis.crypto.randomUUID() : `dev-${Date.now().toString(16)}`
    try {
      storage?.setItem(WORKBENCH_DEVICE_KEY, value)
    } catch {
      // Keep a per-visit identifier even when persistence is blocked.
    }
  }
  return value
}

export function workbenchClientClass(mobile = compactWorkbench()): WorkbenchClientClass {
  return mobile ? 'mobile' : 'desktop'
}

// Location comes from the last-writer snapshot. Window chrome follows the
// client that is attaching now: desktop always gets the large shell, even
// when the snapshot was written by a phone.
export function workbenchWindowForm(clientClass: WorkbenchClientClass = workbenchClientClass()): WorkbenchWindowForm {
  return clientClass === 'mobile' ? 'compact' : 'large'
}

export function applyAttachWindowForm(clientClass: WorkbenchClientClass = workbenchClientClass(), storage: Storage | undefined = browserStorage()) {
  const form = workbenchWindowForm(clientClass)
  try {
    if (form === 'large') storage?.setItem(WORKBENCH_SIDEBAR_KEY, 'true')
    else storage?.removeItem(WORKBENCH_SIDEBAR_KEY)
  } catch {
    // Private storage may be unavailable; this visit still uses the attach form.
  }
  return { form, compact: form === 'compact', sidebarOpen: form === 'large' }
}

export function compactWorkbench() {
  try {
    return window.matchMedia(COMPACT_WORKBENCH_QUERY).matches
  } catch {
    return false
  }
}

export function hasWorkbenchVisit(storage: Storage | undefined = sessionStorage) {
  try {
    return storage?.getItem(WORKBENCH_VISIT_KEY) === '1'
  } catch {
    return false
  }
}

export function markWorkbenchVisit(storage: Storage | undefined = sessionStorage) {
  try {
    storage?.setItem(WORKBENCH_VISIT_KEY, '1')
  } catch {
    // A blocked session store still allows this visit to continue without restore loops.
  }
}

// 只在打开应用时交接到最后的位置；刷新时本标签页已有访问记录，哪台设备最后写入都不交接。
export function shouldRestoreWorkbenchSession(
  session: WorkbenchSession | null | undefined,
  options: { path?: string; hasVisit: boolean },
) {
  if (!session?.host_id) return false
  if (options.path && options.path !== '/') return false
  return !options.hasVisit
}

export function matchWorkbenchLocation(snapshot: Snapshot, location: Omit<WorkbenchLocation, 'host_id'> | WorkbenchLocation) {
  const pane = location.pane_id ? snapshot.panes.find((item) => item.pane_id === location.pane_id) : undefined
  const tab = (location.tab_id && snapshot.tabs.find((item) => item.tab_id === location.tab_id))
    || (pane && snapshot.tabs.find((item) => item.tab_id === pane.tab_id))
    || undefined
  const workspace = (location.workspace_id && snapshot.workspaces.find((item) => item.workspace_id === location.workspace_id))
    || (tab && snapshot.workspaces.find((item) => item.workspace_id === tab.workspace_id))
    || (pane && snapshot.workspaces.find((item) => item.workspace_id === pane.workspace_id))
    || undefined
  if (!workspace && !tab && !pane) return null
  const resolvedWorkspace = workspace || snapshot.workspaces[0]
  if (!resolvedWorkspace) return null
  const resolvedTab = tab && tab.workspace_id === resolvedWorkspace.workspace_id
    ? tab
    : snapshot.tabs.find((item) => item.tab_id === resolvedWorkspace.active_tab_id)
      || snapshot.tabs.find((item) => item.workspace_id === resolvedWorkspace.workspace_id)
  if (!resolvedTab) return { workspaceID: resolvedWorkspace.workspace_id, tabID: '', paneID: '' }
  const resolvedPane = pane && pane.tab_id === resolvedTab.tab_id
    ? pane
    : snapshot.panes.find((item) => item.tab_id === resolvedTab.tab_id)
  return {
    workspaceID: resolvedWorkspace.workspace_id,
    tabID: resolvedTab.tab_id,
    paneID: resolvedPane?.pane_id || '',
  }
}

export function workbenchSessionPayload(location: WorkbenchLocation, mobile = compactWorkbench()): WorkbenchSession {
  return {
    host_id: location.host_id,
    workspace_id: location.workspace_id || '',
    tab_id: location.tab_id || '',
    pane_id: location.pane_id || '',
    device_id: workbenchDeviceID(),
    client_class: workbenchClientClass(mobile),
  }
}
