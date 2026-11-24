import { describe, expect, it } from 'vitest'
import { isLocalInputTarget, isModifierKey, isPrefixChord, keymapHelpGroups, matchPrefixAction, prefixKeyId, prefixModeBarItems } from './keymap'

function key(partial: Partial<KeyboardEvent> & { key: string }): KeyboardEvent {
  return {
    key: partial.key,
    ctrlKey: Boolean(partial.ctrlKey),
    altKey: Boolean(partial.altKey),
    metaKey: Boolean(partial.metaKey),
    shiftKey: Boolean(partial.shiftKey),
    target: partial.target ?? document.body,
  } as KeyboardEvent
}

describe('prefix keymap', () => {
  it('treats a second Ctrl+B as send-prefix so the pane can receive 0x02', () => {
    const event = key({ key: 'b', ctrlKey: true })
    expect(isPrefixChord(event)).toBe(true)
    expect(matchPrefixAction(event)?.binding.action).toBe('send-prefix')
  })

  it('does not cancel prefix when only Shift is pressed', () => {
    expect(isModifierKey(key({ key: 'Shift', shiftKey: true }))).toBe(true)
    expect(matchPrefixAction(key({ key: 'Shift', shiftKey: true }))).toBeUndefined()
    expect(matchPrefixAction(key({ key: 'n', shiftKey: true }))?.binding.action).toBe('new-workspace')
  })

  it('has no split, zoom, resize or tab bindings', () => {
    for (const pressed of ['v', '-', 'z', 'r', 'h', 'n', 'p', '2']) expect(matchPrefixAction(key({ key: pressed }))).toBeUndefined()
    expect(matchPrefixAction(key({ key: 'H', shiftKey: true }))).toBeUndefined()
    expect(matchPrefixAction(key({ key: 'T', shiftKey: true }))).toBeUndefined()
    expect(prefixKeyId(key({ key: '2' }))).toBe('2')
  })

  it('maps C to a new terminal and Tab to the sidebar order', () => {
    expect(matchPrefixAction(key({ key: 'c' }))?.binding).toMatchObject({ action: 'new-terminal', label: '新建终端' })
    expect(matchPrefixAction(key({ key: 'Tab' }))?.binding.action).toBe('cycle-pane-next')
    expect(matchPrefixAction(key({ key: 'Tab', shiftKey: true }))?.binding.action).toBe('cycle-pane-previous')
  })

  it('ignores composer and search fields as prefix targets', () => {
    const composer = document.createElement('textarea')
    composer.className = 'input composer-input'
    const search = document.createElement('input')
    search.setAttribute('aria-label', '搜索内容')
    const wrap = document.createElement('form')
    wrap.className = 'terminal-search'
    wrap.append(search)
    const terminal = document.createElement('textarea')
    terminal.className = 'xterm-helper-textarea'
    expect(isLocalInputTarget(composer)).toBe(true)
    expect(isLocalInputTarget(search)).toBe(true)
    expect(isLocalInputTarget(terminal)).toBe(false)
  })

  it('lists help groups without tabs or splits', () => {
    const groups = keymapHelpGroups()
    expect(groups.map((group) => group.title)).toEqual(['全局', '导航', '终端'])
    const cycle = groups.find((group) => group.id === 'navigation')?.entries.find((entry) => entry.chord === 'Ctrl+B Tab')
    expect(cycle).toEqual({ chord: 'Ctrl+B Tab', label: '按侧栏顺序切到下一个会话', implemented: true })
    expect(groups.flatMap((group) => group.entries.map((entry) => entry.label)).join(' ')).not.toMatch(/分屏|标签页/)
    expect(prefixModeBarItems()).toContain('? 帮助')
    expect(prefixModeBarItems()).toContain('c 新终端')
    expect(prefixModeBarItems()[0]).toBe('esc 取消')
  })
})
