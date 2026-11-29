import type { AgentOverviewItem, AgentStatus, Pane, SeenRounds, Snapshot } from '../types'

// Herdr rolls pane statuses up into tabs and workspaces in this order.
export function statusPriority(status: string) { return ({ blocked: 5, done: 4, working: 3, idle: 2, unknown: 1 } as Record<string, number>)[status] || 0 }

// withSeenRounds shows a finished round the user has looked at in the Web client
// as idle. Herdr keeps it "done" until the pane is focused in Herdr itself, and
// focusing it there would move every attached Herdr client.
export function withSeenRounds(snapshot: Snapshot, markers: readonly SeenRounds[]): Snapshot {
  const seen = new Set(snapshot.agents
    .filter((agent) => agent.agent_status === 'done' && markers.some((marker) => marker[agent.pane_id] === (agent.state_change_seq || 0)))
    .map((agent) => agent.pane_id))
  if (seen.size === 0) return snapshot
  const panes = snapshot.panes.map((pane) => seen.has(pane.pane_id) && pane.agent_status === 'done' ? { ...pane, agent_status: 'idle' as const } : pane)
  const rollUp = <T extends { agent_status: AgentStatus }>(item: T, members: Pane[]): T => item.agent_status !== 'done' ? item : {
    ...item,
    agent_status: members.reduce<AgentStatus>((top, pane) => statusPriority(pane.agent_status) > statusPriority(top) ? pane.agent_status : top, 'unknown'),
  }
  return {
    ...snapshot,
    panes,
    agents: snapshot.agents.map((agent) => seen.has(agent.pane_id) ? { ...agent, agent_status: 'idle' as const } : agent),
    tabs: snapshot.tabs.map((tab) => rollUp(tab, panes.filter((pane) => pane.tab_id === tab.tab_id))),
    workspaces: snapshot.workspaces.map((workspace) => rollUp(workspace, panes.filter((pane) => pane.workspace_id === workspace.workspace_id))),
  }
}

// overviewStatus is the overview's counterpart: the server already classified the round.
export function overviewStatus(agent: Pick<AgentOverviewItem, 'agent_status' | 'attention'>): AgentStatus {
  return agent.agent_status === 'done' && agent.attention === 'seen' ? 'idle' : agent.agent_status
}

// needsAttention is the set the server's attention_count counts, so lists and badges agree.
export function needsAttention(agent: Pick<AgentOverviewItem, 'attention'>) {
  return agent.attention === 'needs_you' || agent.attention === 'unseen_done'
}
