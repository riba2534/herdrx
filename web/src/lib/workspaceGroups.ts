import type { Pane, Workspace } from '../types'

export type WorktreeListItem = {
  path?: string
  branch?: string | null
  open_workspace_id?: string | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function workspaceRepoKey(workspace: Workspace): string {
  const key = workspace.worktree?.repo_key
  return typeof key === 'string' ? key.trim() : ''
}

export function workspaceGroupHasChildren(workspaces: Workspace[], workspace: Workspace): boolean {
  const key = workspaceRepoKey(workspace)
  if (!key || workspace.worktree?.is_linked_worktree) return false
  return workspaces.some((item) => item.workspace_id !== workspace.workspace_id
    && workspaceRepoKey(item) === key
    && Boolean(item.worktree?.is_linked_worktree))
}

// Linked worktrees hang off the source checkout of their repo, not off whichever
// non-linked workspace happens to come first in snapshot order. Fall back to the
// first candidate when no checkout reports the repo root, so hosts with sparse
// metadata keep the previous behaviour.
export function workspaceRepoParent(workspaces: Workspace[], key: string): Workspace | undefined {
  if (!key) return undefined
  const candidates = workspaces.filter((item) => workspaceRepoKey(item) === key && !item.worktree?.is_linked_worktree)
  const source = candidates.find((item) => {
    const root = item.worktree?.repo_root
    return Boolean(root) && item.worktree?.checkout_path === root
  })
  return source || candidates[0]
}

export function gitWorkspaceListTargets(workspaces: Workspace[]): string[] {
  const seen = new Set<string>()
  const targets: string[] = []
  for (const workspace of workspaces) {
    const key = workspaceRepoKey(workspace)
    if (!key || seen.has(key)) continue
    seen.add(key)
    const parent = workspaceRepoParent(workspaces, key)
    targets.push((parent || workspace).workspace_id)
  }
  return targets
}

export function gitWorkspaceFetchKey(workspaces: Workspace[]): string {
  return workspaces
    .map((workspace) => JSON.stringify([workspace.workspace_id, workspaceRepoKey(workspace), workspace.worktree?.checkout_path || '', workspace.branch || '']))
    .sort()
    .join('\n')
}

export function worktreeListEntries(result: unknown): WorktreeListItem[] {
  if (Array.isArray(result)) return result.filter(isRecord)
  if (!isRecord(result)) return []
  return Array.isArray(result.worktrees) ? result.worktrees.filter(isRecord) : []
}

// Herdr fixes a workspace's Git source when the workspace is created and refreshes it
// only while its own TUI is attached, so open_workspace_id and worktree.checkout_path
// may name a checkout the workspace has since left; trust them only when one of its
// panes is still inside.
function workspaceInCheckout(workspace: Workspace, panes: Pane[], path: string): boolean {
  const prefix = path.endsWith('/') ? path : `${path}/`
  return panes.some((pane) => pane.workspace_id === workspace.workspace_id
    && [pane.cwd, pane.foreground_cwd].some((cwd) => cwd === path || cwd?.startsWith(prefix)))
}

function checkoutWorkspace(item: WorktreeListItem, workspaces: Workspace[], panes: Pane[]): Workspace | undefined {
  const path = item.path
  if (typeof path !== 'string' || !path) return undefined
  if (typeof item.open_workspace_id === 'string' && item.open_workspace_id) {
    const byID = workspaces.find((workspace) => workspace.workspace_id === item.open_workspace_id)
    if (byID && workspaceInCheckout(byID, panes, path)) return byID
  }
  return workspaces.find((workspace) => workspace.worktree?.checkout_path === path && workspaceInCheckout(workspace, panes, path))
}

export function worktreeListWorkspaceIDs(result: unknown, workspaces: Workspace[], panes: Pane[]): string[] {
  return worktreeListEntries(result).flatMap((item) => checkoutWorkspace(item, workspaces, panes)?.workspace_id || [])
}

export function branchesFromWorktreeList(result: unknown, workspaces: Workspace[], panes: Pane[]): Record<string, string> {
  const branches: Record<string, string> = {}
  for (const item of worktreeListEntries(result)) {
    // null is Git's detached HEAD: preserve it as an explicit empty value so
    // callers can clear an older cached branch instead of keeping it forever.
    const branch = item.branch === null ? '' : typeof item.branch === 'string' ? item.branch.trim() : undefined
    if (branch === undefined || (item.branch !== null && !branch)) continue
    const workspace = checkoutWorkspace(item, workspaces, panes)
    if (workspace) branches[workspace.workspace_id] = branch
  }
  return branches
}

export function replaceWorkspaceBranches(current: Record<string, string>, result: unknown, workspaces: Workspace[], workspaceID: string, panes: Pane[]): Record<string, string> {
  const source = workspaces.find((workspace) => workspace.workspace_id === workspaceID)
  if (!source) return current
  const key = workspaceRepoKey(source)
  const scope = key ? workspaces.filter((workspace) => workspaceRepoKey(workspace) === key) : [source]
  const next = { ...current }
  // worktree.list is a complete repository listing; a missing checkout or a
  // detached HEAD must remove its previous branch without touching other repos.
  for (const workspace of scope) next[workspace.workspace_id] = ''
  return { ...next, ...branchesFromWorktreeList(result, scope, panes) }
}

export function workspaceBranchText(workspace: Workspace, branches?: Record<string, string>): string {
  const listed = branches?.[workspace.workspace_id]
  if (listed !== undefined) return listed
  return typeof workspace.branch === 'string' ? workspace.branch.trim() : ''
}
