import { describe, expect, it } from 'vitest'
import { closedSessionTitle, hibernationMode, noHibernation, withHibernationMarks } from './hibernation'
import { formatChatTime } from './structuredChat'
import type { ChatRecord } from './structuredChatTypes'
import type { ClosedHibernation, HibernationEvent } from '../types'

function text(id: string, role: ChatRecord['role'], body: string, at: string): ChatRecord {
  return { id, role, at, blocks: [{ type: 'text', text: body }] }
}

const texts = (records: readonly ChatRecord[]) => records.map((record) => record.blocks[0].type === 'text' ? record.blocks[0].text : '')

describe('withHibernationMarks', () => {
  const session = [
    text('u1', 'user', '补测试', '2026-10-01T08:00:00Z'),
    text('a1', 'assistant', '已补齐', '2026-10-01T08:00:40Z'),
    text('x1', 'user', '/exit', '2026-10-01T09:00:00Z'),
    text('s1', 'system', 'Catch you later!', '2026-10-01T09:00:00Z'),
    text('u2', 'user', '继续', '2026-10-01T10:00:00Z'),
  ]

  it('swaps a hibernation /exit and its output for a divider and marks the resume', () => {
    const events: HibernationEvent[] = [
      { kind: 'hibernated', at: '2026-10-01T09:00:03Z' },
      { kind: 'resumed', at: '2026-10-01T09:59:50Z' },
    ]
    expect(texts(withHibernationMarks(session, events))).toEqual([
      '补测试', '已补齐',
      `已休眠 · ${formatChatTime('2026-10-01T09:00:03Z')}`,
      `已恢复 · ${formatChatTime('2026-10-01T09:59:50Z')}`,
      '继续',
    ])
  })

  it('leaves an /exit the user typed alone', () => {
    const events: HibernationEvent[] = [{ kind: 'hibernated', at: '2026-10-01T09:05:00Z' }]
    expect(withHibernationMarks(session, events)).toEqual(session)
  })

  it('marks no resume when the session hibernated again without one', () => {
    const twice = [...session, text('x2', 'user', '/exit', '2026-10-01T11:00:00Z')]
    const events: HibernationEvent[] = [
      { kind: 'hibernated', at: '2026-10-01T09:00:03Z' },
      { kind: 'hibernated', at: '2026-10-01T11:00:02Z' },
    ]
    expect(texts(withHibernationMarks(twice, events))).toEqual([
      '补测试', '已补齐',
      `已休眠 · ${formatChatTime('2026-10-01T09:00:03Z')}`,
      '继续',
      `已休眠 · ${formatChatTime('2026-10-01T11:00:02Z')}`,
    ])
  })

  it('returns the same records when there is nothing to mark', () => {
    expect(withHibernationMarks(session, [])).toBe(session)
  })
})

describe('hibernationMode', () => {
  it('maps the recorded --permission-mode to the status bar mode', () => {
    const status = { ...noHibernation, panes: { p1: 'hibernated' as const, p2: 'hibernated' as const, p3: 'hibernated' as const }, modes: { p1: 'bypassPermissions', p2: 'acceptEdits', p3: 'dontAsk' } }
    expect(['p1', 'p2', 'p3', 'p4'].map((paneID) => hibernationMode(status, paneID))).toEqual(['bypass', 'acceptEdits', null, null])
    expect(hibernationMode(null, 'p1')).toBeNull()
  })
})

describe('closedSessionTitle', () => {
  it('names a closed session by its pane label first, like an open one', () => {
    const session: ClosedHibernation = { pane_id: 'w1:p7', workspace_id: 'w1', session_id: 'session-7', name: 'agent-7', title: '修登录', closed_at: '2026-11-20T08:00:00Z' }
    expect(closedSessionTitle(session)).toBe('agent-7')
    expect(closedSessionTitle({ ...session, label: '登录修复' })).toBe('登录修复')
  })
})
