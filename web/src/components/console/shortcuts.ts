import { createContext, useContext, useEffect, useRef } from 'react'
import { editableFocused } from '../../lib/displayPreferences'

// 卡片的数字键快捷作答。焦点在输入框、文本区（含终端的隐藏 textarea）或输入法组字时不抢键。
// Shell 分屏时几个 pane 的对话视图可能同时挂着卡片：只有选中的 pane（ShortcutScope 为 true）接键，
// 免得一次按键答到没选中的 pane 上；同一个 pane 里挂着几张时由最后挂上的那张接。
const owners: object[] = []

/** 这组卡片所在的 pane 是否选中。Web UI 一次只显示一个会话，不提供时算选中。 */
export const ShortcutScope = createContext(true)

/** 按下的数字是 `indices` 之一时调用 `choose`。 */
export function useDigitShortcuts(enabled: boolean, indices: readonly number[], choose: (index: number) => void) {
  const latest = useRef({ indices, choose })
  latest.current = { indices, choose }
  const selected = useContext(ShortcutScope)
  const listening = enabled && selected
  useEffect(() => {
    if (!listening) return
    const owner = {}
    owners.push(owner)
    const handler = (event: KeyboardEvent) => {
      if (owners.at(-1) !== owner || event.defaultPrevented || event.repeat || event.isComposing || event.key === 'Process' || event.keyCode === 229) return
      if (event.ctrlKey || event.metaKey || event.altKey || !/^[1-9]$/.test(event.key)) return
      if (editableFocused(event.target instanceof Element ? event.target : null)) return
      const digit = Number(event.key)
      if (!latest.current.indices.includes(digit)) return
      event.preventDefault()
      latest.current.choose(digit)
    }
    window.addEventListener('keydown', handler)
    return () => {
      window.removeEventListener('keydown', handler)
      owners.splice(owners.indexOf(owner), 1)
    }
  }, [listening])
}
