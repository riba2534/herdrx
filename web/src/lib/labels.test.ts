import { describe, expect, it } from 'vitest'
import {
  agentDisplayName,
  agentNotificationTitle,
  agentStatusLabel,
  connectionLabel,
  contextMenuLabel,
  hostConnectionText,
  lastPathSegment,
  overviewTitle,
  sessionTitle,
  tabCountLabel,
  terminalCountLabel,
  transportLabel,
  workspaceBranchLine,
  workspaceCountLabel,
  workspaceSwitcherDetail,
} from './labels'

describe('workbench labels', () => {
  it('maps connection, transport and agent status to Chinese', () => {
    expect(connectionLabel('connecting')).toBe('连接中')
    expect(connectionLabel('ready')).toBe('已连接')
    expect(connectionLabel('degraded')).toBe('连接受限')
    expect(connectionLabel('offline')).toBe('已断开')
    expect(transportLabel('ssh')).toBe('SSH')
    expect(transportLabel('tailcat')).toBe('Tailcat')
    expect(transportLabel('local')).toBe('本机')
    expect(agentStatusLabel('idle')).toBe('空闲')
    expect(agentStatusLabel('working')).toBe('工作中')
    expect(agentStatusLabel('blocked')).toBe('等待确认')
    expect(agentStatusLabel('done')).toBe('已完成')
    expect(agentStatusLabel('hibernated')).toBe('已休眠')
  })

  it('formats counts, notifications and host connection text', () => {
    expect(workspaceCountLabel(2, 2)).toBe('2 个终端 · 2 个标签页')
    expect(workspaceBranchLine(' feat/overview ')).toBe('feat/overview')
    expect(workspaceBranchLine(null)).toBe('')
    expect(workspaceSwitcherDetail(1, 'main')).toBe('main · 1 个终端')
    expect(workspaceSwitcherDetail(3)).toBe('3 个终端')
    expect(terminalCountLabel(3)).toBe('3 个终端')
    expect(tabCountLabel(1)).toBe('1 个标签页')
    expect(agentNotificationTitle('Claude', 'blocked')).toBe('Claude 需要你')
    expect(agentNotificationTitle('Claude', 'done')).toBe('Claude 已完成')
    expect(hostConnectionText('ready', 'ssh')).toBe('SSH')
    expect(hostConnectionText('degraded')).toBe('连接受限')
    expect(hostConnectionText('ready', 'local', '无法读取主机列表，请重新连接')).toBe('主机列表加载失败')
    expect(contextMenuLabel('pane')).toBe('终端右键菜单')
    expect(sessionTitle({ pane_id: 'p1', label: '前端' })).toBe('前端')
    expect(sessionTitle({ pane_id: 'p1', agent: 'claude' })).toBe('claude')
  })

  it('names a Claude pane after its session topic', () => {
    expect(sessionTitle({ pane_id: 'p1', agent: 'claude', terminal_title_stripped: '部署工作台' })).toBe('部署工作台')
    expect(sessionTitle({ pane_id: 'p1', agent: 'claude', terminal_title_stripped: 'Claude Code' })).toBe('claude')
    expect(sessionTitle({ pane_id: 'p1', agent: 'claude', terminal_title_stripped: '  ' })).toBe('claude')
    expect(sessionTitle({ pane_id: 'p1', label: '前端', agent: 'claude', terminal_title_stripped: '部署工作台' })).toBe('前端')
  })

  it('names an agent like its session: the name given in herdrx, then its Herdr name', () => {
    const panes = [{ pane_id: 'p1', agent: 'claude', terminal_title_stripped: '部署工作台' }, { pane_id: 'p3', label: '修登录', agent: 'claude' }]
    expect(agentDisplayName({ pane_id: 'p1', agent: 'claude' }, panes)).toBe('部署工作台')
    expect(agentDisplayName({ pane_id: 'p1', agent: 'claude', name: 'reviewer' }, panes)).toBe('reviewer')
    expect(agentDisplayName({ pane_id: 'p3', agent: 'claude', name: 'reviewer' }, panes)).toBe('修登录')
    expect(agentDisplayName({ pane_id: 'p2', agent: 'claude' }, panes)).toBe('claude')
    expect(agentDisplayName({ pane_id: 'p1', agent: 'claude' })).toBe('claude')
  })

  it('titles a session by the name given in herdrx, then the Agent name, then the pane', () => {
    const pane = { pane_id: 'p1', agent: 'claude', terminal_title_stripped: '部署工作台' }
    expect(sessionTitle({ ...pane, label: '修登录' }, 'reviewer')).toBe('修登录')
    expect(sessionTitle(pane, 'reviewer')).toBe('reviewer')
    expect(sessionTitle(pane)).toBe('部署工作台')
    expect(overviewTitle({ pane_id: 'p1', agent: 'claude', title: '部署工作台', name: 'reviewer', label: '修登录' })).toBe('修登录')
    expect(overviewTitle({ pane_id: 'p1', agent: 'claude', title: '部署工作台' })).toBe('部署工作台')
  })

  it('keeps the agent name ahead of the title for other panes', () => {
    expect(sessionTitle({ pane_id: 'p3', agent: 'codex', terminal_title_stripped: 'zsh' })).toBe('codex')
    expect(sessionTitle({ pane_id: 'p3', terminal_title_stripped: 'zsh' })).toBe('zsh')
  })

  it('falls back to the folder name before the pane ID, which repeats across hosts', () => {
    expect(sessionTitle({ pane_id: 'w1:p1', cwd: '/srv/app/' })).toBe('app')
    expect(overviewTitle({ pane_id: 'w1:p1', cwd: '/srv/app' })).toBe('app')
    expect(sessionTitle({ pane_id: 'w1:p1', cwd: '/' })).toBe('w1:p1')
    expect(sessionTitle({ pane_id: 'w1:p1' })).toBe('w1:p1')
    expect(lastPathSegment('/srv/app//')).toBe('app')
  })
})
