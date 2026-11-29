export function loadCollapsedGroups(storageKey: string): Set<string> {
  try {
    const parsed = JSON.parse(localStorage.getItem(storageKey) || '[]') as unknown
    if (!Array.isArray(parsed)) return new Set()
    return new Set(parsed.filter((item): item is string => typeof item === 'string' && item.length > 0))
  } catch {
    return new Set()
  }
}

export function persistCollapsedGroups(storageKey: string, groups: Set<string>) {
  try {
    localStorage.setItem(storageKey, JSON.stringify([...groups]))
  } catch {
    // ignore quota or private-mode failures
  }
}
