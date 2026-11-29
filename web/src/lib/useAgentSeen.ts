import { useEffect, useRef, useState } from 'react'
import { api } from './api'
import type { Agent } from '../types'

type SeenAgent = Pick<Agent, 'pane_id' | 'state_change_seq'>

const SEEN_DEBOUNCE_MS = 1000

// Visible is not enough: a desktop window left open while the user is on the
// phone would swallow every finish, so the window must also have focus.
export function documentFocused() {
  return document.visibilityState === 'visible' && document.hasFocus()
}

function useDocumentFocused() {
  const [focused, setFocused] = useState(documentFocused)
  useEffect(() => {
    const update = () => setFocused(documentFocused())
    document.addEventListener('visibilitychange', update)
    window.addEventListener('focus', update)
    window.addEventListener('blur', update)
    return () => {
      document.removeEventListener('visibilitychange', update)
      window.removeEventListener('focus', update)
      window.removeEventListener('blur', update)
    }
  }, [])
  return focused
}

// useAgentSeen records the Web read marker for agents whose pane is on screen
// while the page is visible and focused. It only writes herdrx's own marker; it
// never calls Herdr, and nothing is sent when the page is hidden, unfocused or
// being left. onSeen hears each round as it is marked, before the server's next
// snapshot carries it; onSaved hears once the server has stored a batch of marks.
export function useAgentSeen(hostID: string, visiblePaneIDs: readonly string[] | undefined, agents: readonly SeenAgent[] | undefined, onSeen?: (paneID: string, seq: number) => void, onSaved?: () => void) {
  const visible = useDocumentFocused()
  const sent = useRef(new Map<string, number>())
  const seenHandler = useRef(onSeen)
  seenHandler.current = onSeen
  const savedHandler = useRef(onSaved)
  savedHandler.current = onSaved
  const onScreen = new Set(visiblePaneIDs)
  const targets = (agents || []).filter((agent) => onScreen.has(agent.pane_id)).map((agent) => ({ paneID: agent.pane_id, seq: agent.state_change_seq || 0 }))
  const latest = useRef(targets)
  latest.current = targets
  // Snapshots arrive often; restart the debounce only when a pane or round changes.
  const key = targets.map((target) => `${target.paneID}:${target.seq}`).sort().join(' ')
  useEffect(() => {
    if (!visible || !key) return
    const timer = window.setTimeout(() => {
      const marks: Promise<boolean>[] = []
      for (const { paneID, seq } of latest.current) {
        const sentKey = `${hostID}\u0000${paneID}`
        // Exact match: Herdr restarts its counter at 0, so a lower value is a new run.
        if (sent.current.get(sentKey) === seq) continue
        sent.current.set(sentKey, seq)
        seenHandler.current?.(paneID, seq)
        // Best effort: a failed mark is retried the next time the pane is seen.
        marks.push((async () => {
          try { await api.markAgentSeen(hostID, paneID, seq); return true }
          catch { if (sent.current.get(sentKey) === seq) sent.current.delete(sentKey); return false }
        })())
      }
      // Once per batch, so a count read afterwards includes every pane just marked.
      if (marks.length) void Promise.all(marks).then((saved) => { if (saved.includes(true)) savedHandler.current?.() })
    }, SEEN_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [hostID, key, visible])
}
