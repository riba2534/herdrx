import { describe, expect, it } from 'vitest'
import { needsAttention, overviewStatus, withSeenRounds } from './agentStatus'
import type { AgentAttention, AgentStatus, Snapshot } from '../types'

const pane = (pane_id: string, tab_id: string, agent_status: AgentStatus) => ({ pane_id, workspace_id: tab_id.split(':')[0], tab_id, terminal_id: `term-${pane_id}`, agent_status, focused: false, revision: 1 })
const agent = (pane_id: string, tab_id: string, agent_status: AgentStatus, state_change_seq?: number) => ({ agent: 'claude', agent_status, pane_id, workspace_id: tab_id.split(':')[0], tab_id, focused: false, state_change_seq })

// w1:t1 has a finished Claude next to a plain shell; w1:t2 a finished and a working one.
const snapshot: Snapshot = {
  version: '0.9.1', protocol: 22, focused_workspace_id: 'w1', focused_tab_id: 'w1:t1', focused_pane_id: 'w1:p1',
  workspaces: [{ workspace_id: 'w1', label: 'w', number: 1, active_tab_id: 'w1:t1', agent_status: 'done', focused: true, pane_count: 4, tab_count: 2 }],
  tabs: [
    { tab_id: 'w1:t1', workspace_id: 'w1', label: '1', number: 1, pane_count: 2, agent_status: 'done', focused: true },
    { tab_id: 'w1:t2', workspace_id: 'w1', label: '2', number: 2, pane_count: 2, agent_status: 'done', focused: false },
  ],
  panes: [pane('w1:p1', 'w1:t1', 'done'), pane('w1:p2', 'w1:t1', 'unknown'), pane('w1:p3', 'w1:t2', 'done'), pane('w1:p4', 'w1:t2', 'working')],
  layouts: [],
  agents: [agent('w1:p1', 'w1:t1', 'done', 5), agent('w1:p3', 'w1:t2', 'done', 8), agent('w1:p4', 'w1:t2', 'working', 9)],
}
const statuses = (value: Snapshot) => ({
  panes: Object.fromEntries(value.panes.map((item) => [item.pane_id, item.agent_status])),
  agents: Object.fromEntries(value.agents.map((item) => [item.pane_id, item.agent_status])),
  tabs: Object.fromEntries(value.tabs.map((item) => [item.tab_id, item.agent_status])),
  workspaces: Object.fromEntries(value.workspaces.map((item) => [item.workspace_id, item.agent_status])),
})

describe('withSeenRounds', () => {
  it('shows a seen round as idle and rolls tabs and workspaces up again like Herdr', () => {
    const result = statuses(withSeenRounds(snapshot, [{ 'w1:p1': 5 }]))
    expect(result.panes).toEqual({ 'w1:p1': 'idle', 'w1:p2': 'unknown', 'w1:p3': 'done', 'w1:p4': 'working' })
    expect(result.agents).toEqual({ 'w1:p1': 'idle', 'w1:p3': 'done', 'w1:p4': 'working' })
    expect(result.tabs).toEqual({ 'w1:t1': 'idle', 'w1:t2': 'done' })
    // Another tab still has an unseen round.
    expect(result.workspaces).toEqual({ w1: 'done' })
  })

  it('lets a working pane take over once every round in the tab is seen, from either marker set', () => {
    const result = statuses(withSeenRounds(snapshot, [{ 'w1:p1': 5 }, { 'w1:p3': 8 }]))
    expect(result.tabs).toEqual({ 'w1:t1': 'idle', 'w1:t2': 'working' })
    expect(result.workspaces).toEqual({ w1: 'working' })
  })

  it('keeps a round done when the marker belongs to another round', () => {
    // A lower value is a restarted Herdr, not an older round of this one.
    expect(withSeenRounds(snapshot, [{ 'w1:p1': 4, 'w1:p3': 9 }])).toBe(snapshot)
    expect(withSeenRounds(snapshot, [{ 'w1:p4': 9 }])).toBe(snapshot)
  })

  it('treats a missing state_change_seq as 0', () => {
    const fresh = { ...snapshot, agents: [agent('w1:p1', 'w1:t1', 'done')] }
    expect(statuses(withSeenRounds(fresh, [{ 'w1:p1': 0 }])).panes['w1:p1']).toBe('idle')
  })
})

describe('overviewStatus', () => {
  it('shows a seen round as idle and keeps every other status', () => {
    expect(overviewStatus({ agent_status: 'done', attention: 'seen' })).toBe('idle')
    expect(overviewStatus({ agent_status: 'done', attention: 'unseen_done' })).toBe('done')
    expect(overviewStatus({ agent_status: 'blocked', attention: 'needs_you' })).toBe('blocked')
  })
})

describe('needsAttention', () => {
  it('counts the same states as the server attention_count', () => {
    const states: AgentAttention[] = ['needs_you', 'unseen_done', 'working', 'seen', 'unknown']
    expect(states.filter((attention) => needsAttention({ attention }))).toEqual(['needs_you', 'unseen_done'])
  })
})
