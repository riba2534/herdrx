export type KeymapGroup = 'global' | 'navigation' | 'pane'

export type PrefixAction =
  | 'send-prefix'
  | 'close-pane'
  | 'cycle-pane-next'
  | 'cycle-pane-previous'
  | 'new-terminal'
  | 'toggle-sidebar'
  | 'switcher'
  | 'new-workspace'
  | 'switch-workspace'
  | 'close-workspace'
  | 'rename-pane'
  | 'help'
  | 'settings'

export type PrefixBinding = {
  action: PrefixAction
  key: string
  group: KeymapGroup
  label: string
  chord: string
  implemented: boolean
  modeBar?: string
}

export const PREFIX_BINDINGS: PrefixBinding[] = [
  { action: 'send-prefix', key: 'ctrl+b', group: 'global', label: '向终端发送 Ctrl+B', chord: 'Ctrl+B Ctrl+B', implemented: true },
  { action: 'help', key: '?', group: 'global', label: '快捷键帮助', chord: 'Ctrl+B ?', implemented: true },
  { action: 'settings', key: 's', group: 'global', label: '工作台设置', chord: 'Ctrl+B S', implemented: true, modeBar: 's 设置' },
  { action: 'switcher', key: 'w', group: 'navigation', label: '切换工作区或终端', chord: 'Ctrl+B W', implemented: true, modeBar: 'w 切换' },
  { action: 'switcher', key: 'g', group: 'navigation', label: '打开位置切换器', chord: 'Ctrl+B G', implemented: true },
  { action: 'toggle-sidebar', key: 'b', group: 'navigation', label: '切换侧边栏', chord: 'Ctrl+B B', implemented: true, modeBar: 'b 侧栏' },
  { action: 'cycle-pane-next', key: 'tab', group: 'navigation', label: '按侧栏顺序切到下一个会话', chord: 'Ctrl+B Tab', implemented: true, modeBar: '⇥ 会话' },
  { action: 'cycle-pane-previous', key: 'shift+tab', group: 'navigation', label: '按侧栏顺序切到上一个会话', chord: 'Ctrl+B Shift+Tab', implemented: true },
  { action: 'switch-workspace', key: 'shift+w', group: 'navigation', label: '切换到下一个工作区', chord: 'Ctrl+B Shift+W', implemented: true },
  { action: 'new-workspace', key: 'shift+n', group: 'navigation', label: '新建工作区', chord: 'Ctrl+B Shift+N', implemented: true },
  { action: 'close-workspace', key: 'shift+d', group: 'navigation', label: '关闭当前工作区', chord: 'Ctrl+B Shift+D', implemented: true },
  { action: 'new-terminal', key: 'c', group: 'pane', label: '新建终端', chord: 'Ctrl+B C', implemented: true, modeBar: 'c 新终端' },
  { action: 'close-pane', key: 'x', group: 'pane', label: '关闭当前终端', chord: 'Ctrl+B X', implemented: true, modeBar: 'x 关闭' },
  { action: 'rename-pane', key: 'shift+p', group: 'pane', label: '重命名当前终端', chord: 'Ctrl+B Shift+P', implemented: true },
]

const GROUP_TITLES: Record<KeymapGroup, string> = {
  global: '全局',
  navigation: '导航',
  pane: '终端',
}

const GROUP_ORDER: KeymapGroup[] = ['global', 'navigation', 'pane']

export function isModifierKey(event: Pick<KeyboardEvent, 'key'>): boolean {
  return event.key === 'Shift' || event.key === 'Control' || event.key === 'Alt' || event.key === 'Meta'
}

export function isPrefixChord(event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'altKey' | 'metaKey'>): boolean {
  return event.ctrlKey && !event.altKey && !event.metaKey && event.key.toLowerCase() === 'b'
}

export function isLocalInputTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el || typeof el.closest !== 'function') return false
  if (el.closest('[role="dialog"], [role="alertdialog"], [data-ui-overlay], .terminal-search')) return true
  if (el.classList?.contains('composer-input') || el.closest('.composer-input')) return true
  const tag = el.tagName
  if ((tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') && !el.classList.contains('xterm-helper-textarea')) return true
  return Boolean(el.isContentEditable)
}

export function prefixKeyId(event: Pick<KeyboardEvent, 'key' | 'shiftKey' | 'ctrlKey' | 'altKey' | 'metaKey'>): string {
  if (isPrefixChord(event)) return 'ctrl+b'
  const key = event.key
  if (key === 'Tab') return event.shiftKey ? 'shift+tab' : 'tab'
  if (key === 'Escape') return 'escape'
  if (key === '?' || (event.shiftKey && key === '/')) return '?'
  if (key.length === 1) {
    const lower = key.toLowerCase()
    if (event.shiftKey && lower >= 'a' && lower <= 'z') return `shift+${lower}`
    return lower
  }
  return key.toLowerCase()
}

export type PrefixMatch = { binding: PrefixBinding }

export function matchPrefixAction(event: Pick<KeyboardEvent, 'key' | 'shiftKey' | 'ctrlKey' | 'altKey' | 'metaKey'>): PrefixMatch | undefined {
  if (event.altKey || event.metaKey) return undefined
  if (event.ctrlKey && !isPrefixChord(event)) return undefined
  const id = prefixKeyId(event)
  const binding = PREFIX_BINDINGS.find((item) => item.key === id)
  return binding ? { binding } : undefined
}

export function prefixModeBarItems(): string[] {
  const items = ['esc 取消']
  const seen = new Set<string>()
  for (const binding of PREFIX_BINDINGS) {
    if (!binding.implemented || !binding.modeBar || seen.has(binding.modeBar)) continue
    seen.add(binding.modeBar)
    items.push(binding.modeBar)
  }
  items.push('? 帮助')
  return items
}

export type KeymapHelpGroup = { id: KeymapGroup; title: string; entries: Array<{ chord: string; label: string; implemented: boolean }> }

export function keymapHelpGroups(): KeymapHelpGroup[] {
  return GROUP_ORDER.map((id) => ({
    id,
    title: GROUP_TITLES[id],
    entries: PREFIX_BINDINGS.filter((binding) => binding.group === id).map((binding) => ({
      chord: binding.chord,
      label: binding.label,
      implemented: binding.implemented,
    })),
  }))
}
