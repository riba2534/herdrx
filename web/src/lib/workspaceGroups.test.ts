import { describe, expect, it } from 'vitest'
import type { Pane, Workspace } from '../types'
import {
  branchesFromWorktreeList,
  gitWorkspaceFetchKey,
  gitWorkspaceListTargets,
  replaceWorkspaceBranches,
  workspaceBranchText,
  workspaceGroupHasChildren,
  workspaceRepoParent,
  worktreeListEntries,
  worktreeListWorkspaceIDs,
} from './workspaceGroups'

function workspace(partial: Partial<Workspace> & Pick<Workspace, 'workspace_id' | 'label' | 'number'>): Workspace {
  return {
    active_tab_id: `${partial.workspace_id}:t1`,
    agent_status: 'idle',
    focused: false,
    pane_count: 1,
    tab_count: 1,
    ...partial,
  }
}

const exampleWorktree = {
  repo_key: '/workspace/example/.git',
  repo_name: 'example',
  repo_root: '/workspace/example',
  checkout_path: '/workspace/example',
  is_linked_worktree: false,
}

describe('workspace grouping', () => {
  it('reports a checkout that has linked worktrees', () => {
    const parent = workspace({ workspace_id: 'w3', label: 'astergate', number: 3, worktree: exampleWorktree })
    const child = workspace({
      workspace_id: 'w5',
      label: 'codex-reset-cards',
      number: 5,
      worktree: { ...exampleWorktree, checkout_path: '/workspace/example/.herdr/worktrees/example/feat-codex-reset', is_linked_worktree: true },
    })
    const home = workspace({ workspace_id: 'w2', label: '~', number: 2 })
    const workspaces = [home, parent, child]
    expect(workspaceGroupHasChildren(workspaces, parent)).toBe(true)
    expect(workspaceGroupHasChildren(workspaces, child)).toBe(false)
    expect(workspaceGroupHasChildren(workspaces, home)).toBe(false)
  })

  it('does not count a second non-linked workspace with the same repo_key as a child', () => {
    const first = workspace({ workspace_id: 'w1', label: 'one', number: 1, worktree: exampleWorktree })
    const second = workspace({ workspace_id: 'w2', label: 'two', number: 2, worktree: exampleWorktree })
    expect(workspaceGroupHasChildren([first, second], first)).toBe(false)
    expect(workspaceGroupHasChildren([first, second], second)).toBe(false)
  })

  it('takes the source checkout as the repo parent even when another workspace shares the repo_key', () => {
    const other = workspace({
      workspace_id: 'w1',
      label: 'other',
      number: 1,
      worktree: { ...exampleWorktree, checkout_path: '/workspace/example/sub' },
    })
    const source = workspace({ workspace_id: 'w2', label: 'source', number: 2, worktree: exampleWorktree })
    expect(workspaceRepoParent([other, source], exampleWorktree.repo_key)).toBe(source)
  })

  it('falls back to the first non-linked workspace when no checkout reports the repo root', () => {
    const withoutRoot = workspace({
      workspace_id: 'w1',
      label: 'one',
      number: 1,
      worktree: { ...exampleWorktree, repo_root: '' },
    })
    const second = workspace({
      workspace_id: 'w2',
      label: 'two',
      number: 2,
      worktree: { ...exampleWorktree, repo_root: '', checkout_path: '/workspace/example/sub' },
    })
    expect(workspaceRepoParent([withoutRoot, second], exampleWorktree.repo_key)).toBe(withoutRoot)
    expect(workspaceRepoParent([withoutRoot], '')).toBeUndefined()
  })

  it('lists one worktree.list target per repo_key', () => {
    const parent = workspace({ workspace_id: 'w3', label: 'astergate', number: 3, worktree: exampleWorktree })
    const child = workspace({
      workspace_id: 'w5',
      label: 'child',
      number: 5,
      worktree: { ...exampleWorktree, is_linked_worktree: true },
    })
    const other = workspace({
      workspace_id: 'w6',
      label: 'herdrx',
      number: 6,
      worktree: { repo_key: '/workspace/herdrx/.git', repo_name: 'herdrx', repo_root: '/workspace/herdrx', checkout_path: '/workspace/herdrx', is_linked_worktree: false },
    })
    expect(gitWorkspaceListTargets([child, parent, other])).toEqual(['w3', 'w6'])
    expect(gitWorkspaceFetchKey([parent, child])).toContain('w3')
    expect(gitWorkspaceFetchKey([parent, child])).toContain(exampleWorktree.repo_key)
  })
})

describe('worktree.list branch join', () => {
  const parent = workspace({ workspace_id: 'w3', label: 'astergate', number: 3, worktree: exampleWorktree })
  const child = workspace({
    workspace_id: 'w5',
    label: 'codex-reset-cards',
    number: 5,
    worktree: { ...exampleWorktree, checkout_path: '/workspace/example/.herdr/worktrees/example/feat-codex-reset', is_linked_worktree: true },
  })
  const pane = (workspaceID: string, cwd: string): Pane => ({ pane_id: `${workspaceID}:p1`, workspace_id: workspaceID, tab_id: `${workspaceID}:t1`, terminal_id: `term-${workspaceID}`, agent_status: 'idle', focused: false, revision: 1, cwd })

  it('reads worktrees from the protocol wrapper or a bare array', () => {
    expect(worktreeListEntries({ type: 'worktree_list', worktrees: [{ path: '/workspace/example', branch: 'main' }] })).toHaveLength(1)
    expect(worktreeListEntries([{ path: '/workspace/example', branch: 'main' }])).toHaveLength(1)
    expect(worktreeListEntries({})).toEqual([])
    expect(worktreeListEntries(null)).toEqual([])
  })

  it('clears detached and missing checkouts while preserving another repository', () => {
    const other = workspace({ workspace_id: 'other', label: 'other', number: 9 })
    const result = { worktrees: [{ path: parent.worktree!.checkout_path, open_workspace_id: parent.workspace_id, branch: null }] }
    const branches = replaceWorkspaceBranches({ w3: 'main', w5: 'feature/old', other: 'unrelated' }, result, [parent, child, other], 'w3', [])
    expect(branches).toEqual({ w3: '', w5: '', other: 'unrelated' })
    expect(workspaceBranchText({ ...parent, branch: 'stale-snapshot' }, branches)).toBe('')
  })

  it('joins branch by open_workspace_id then checkout path', () => {
    const branches = branchesFromWorktreeList({
      type: 'worktree_list',
      worktrees: [
        { open_workspace_id: 'w3', path: '/workspace/example', branch: 'feat/overview-tps-m' },
        { open_workspace_id: null, path: '/workspace/example/.herdr/worktrees/example/feat-codex-reset', branch: 'feat/codex-reset-credits' },
        { open_workspace_id: 'missing', path: '/tmp/ignored', branch: 'nope' },
        { open_workspace_id: 'w3', path: '/workspace/example', branch: '   ' },
      ],
    }, [parent, child], [pane('w3', '/workspace/example'), pane('w5', child.worktree!.checkout_path)])
    expect(branches).toEqual({
      w3: 'feat/overview-tps-m',
      w5: 'feat/codex-reset-credits',
    })
    expect(workspaceBranchText(parent, branches)).toBe('feat/overview-tps-m')
    expect(workspaceBranchText(child, branches)).toBe('feat/codex-reset-credits')
    expect(workspaceBranchText(workspace({ workspace_id: 'w2', label: '~', number: 1, branch: ' leftover ' }))).toBe('leftover')
    expect(workspaceBranchText(workspace({ workspace_id: 'w1', label: '~', number: 1 }))).toBe('')
  })

  it('takes open_workspace_id only from a workspace with a pane inside the checkout', () => {
    const notes = workspace({ workspace_id: 'w4', label: 'notes', number: 4 })
    const result = { worktrees: [{ open_workspace_id: 'w4', path: '/workspace/herdrx', branch: 'feat/topic' }] }
    const panes = (...cwds: string[]): Pane[] => cwds.map((cwd, index) => ({ pane_id: `w4:p${index}`, workspace_id: 'w4', tab_id: 'w4:t1', terminal_id: `term-${index}`, agent_status: 'idle', focused: false, revision: 1, cwd }))
    expect(branchesFromWorktreeList(result, [notes], panes('/workspace/notes', '/workspace/herdrx-old'))).toEqual({})
    expect(worktreeListWorkspaceIDs(result, [notes], panes('/workspace/notes'))).toEqual([])
    expect(branchesFromWorktreeList(result, [notes], panes('/workspace/notes', '/workspace/herdrx/web'))).toEqual({ w4: 'feat/topic' })
    expect(worktreeListWorkspaceIDs(result, [notes], [{ ...panes('/workspace/notes')[0], foreground_cwd: '/workspace/herdrx' }])).toEqual(['w4'])
  })

  it('ignores the checkout Herdr recorded for a workspace once all its panes have left it', () => {
    const listed = { open_workspace_id: 'w5', path: child.worktree!.checkout_path, branch: 'feat/codex-reset-credits' }
    const away = [pane('w5', '/workspace/notes')]
    expect(branchesFromWorktreeList({ worktrees: [listed] }, [parent, child], away)).toEqual({})
    expect(worktreeListWorkspaceIDs({ worktrees: [listed] }, [parent, child], away)).toEqual([])
    expect(branchesFromWorktreeList({ worktrees: [{ ...listed, open_workspace_id: null }] }, [parent, child], away)).toEqual({})
  })
})
