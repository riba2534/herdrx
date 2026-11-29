export type User = {
  id: string
  email: string
  display_name: string
  role: 'admin' | 'user'
  /** Set after an administrator reset; only the password change page is usable. */
  must_change_password?: boolean
}

export type InstanceSettings = {
  registration: 'closed' | 'invite'
  revision: number
  updated_at: string
  updated_by?: string
}

/** 网站按用户请求在 SSH 远程主机上启动 Herdr 的结果。 */
export type HerdrStartResult = {
  status: 'started' | 'running' | 'missing' | 'failed'
  method?: 'systemd' | 'setsid' | 'nohup'
  linger?: 'yes' | 'no' | 'unknown'
}

export type Host = {
  id: string
  name: string
  transport: 'local' | 'ssh' | 'tailcat'
  hostname?: string
  port?: number
  username?: string
  session_name?: string
  proxy_jump?: string
  auth_method?: string
  ssh_key_id?: string
  folder_id?: string
  host_key?: string
  pending_host_key?: string
  created_at: string
  updated_at: string
}

export type SSHKey = { id: string; name: string; public_key: string; fingerprint: string; algorithm: string; certificate?: string; encrypted: boolean; revision: number; host_count: number; created_at: string; updated_at: string }
export type HostFolder = { id: string; name: string; parent_id?: string; created_at: string; updated_at: string }
export type HerdrCapabilities = {
  cli: { version: string; protocol: number; methods?: string[] }
  daemon: { version: string; protocol: number; capabilities?: Record<string, unknown> }
  generation: string
  checked_at: string
  status: 'available' | 'limited' | 'unavailable'
  coverage: 'tested' | 'untested'
  features: Record<'snapshot' | 'observe' | 'input' | 'resize' | 'preserve_scroll' | 'history', { state: 'available' | 'unavailable' | 'unknown'; reason: string; evidence?: string[] }>
}

export type WorkbenchSession = {
  host_id: string
  workspace_id?: string
  tab_id?: string
  pane_id?: string
  device_id?: string
  client_class?: 'desktop' | 'mobile'
  updated_at?: string
}

export type AgentStatus = 'blocked' | 'working' | 'done' | 'idle' | 'unknown'

export type Workspace = {
  workspace_id: string
  label: string
  number: number
  active_tab_id: string
  agent_status: AgentStatus
  focused: boolean
  pane_count: number
  tab_count: number
  branch?: string
  worktree?: {
    repo_key: string
    repo_name: string
    repo_root: string
    checkout_path: string
    is_linked_worktree: boolean
  }
}

export type Tab = {
  tab_id: string
  workspace_id: string
  label: string
  number: number
  pane_count: number
  agent_status: AgentStatus
  focused: boolean
}

export type Pane = {
  pane_id: string
  workspace_id: string
  tab_id: string
  terminal_id: string
  label?: string
  terminal_title?: string
  terminal_title_stripped?: string
  agent?: string
  agent_status: AgentStatus
  cwd?: string
  foreground_cwd?: string
  focused: boolean
  revision: number
  right_click_passthrough?: boolean
  scroll?: { max_offset_from_bottom: number; offset_from_bottom: number; viewport_rows: number }
  agent_session?: AgentSession
}

// Herdr 集成上报的 provider 会话引用：pane 正在写哪个会话的证据（source 如 herdr:claude，kind 为 id 或 path）。
export type AgentSession = { source: string; agent: string; kind: string; value: string }

export type Agent = {
  name?: string
  agent: string
  agent_status: AgentStatus
  pane_id: string
  workspace_id: string
  tab_id: string
  cwd?: string
  focused: boolean
  // Omitted by Herdr when 0.
  state_change_seq?: number
  agent_session?: AgentSession
}

export type Rect = { x: number; y: number; width: number; height: number }
export type Layout = {
  workspace_id: string
  tab_id: string
  focused_pane_id: string
  area: Rect
  panes: Array<{ pane_id: string; focused: boolean; rect: Rect }>
  splits: Array<{ id: string; direction: 'right' | 'down'; ratio: number; rect: Rect }>
  zoomed: boolean
}

export type Snapshot = {
  version: string
  protocol: number
  focused_workspace_id: string
  focused_tab_id: string
  focused_pane_id: string
  workspaces: Workspace[]
  tabs: Tab[]
  panes: Pane[]
  layouts: Layout[]
  agents: Agent[]
}
// pane_id → the state_change_seq this user last looked at in the Web client.
export type SeenRounds = Record<string, number>
// 手动休眠：用户确认后 Claude 退出，快照仍按原会话显示，panes 给出每个休眠 pane 的状态，modes 是休眠前的 `--permission-mode` 取值。
export type HibernationState = 'hibernating' | 'hibernated' | 'waking' | 'wake_failed'
// 休眠时终端跟着关掉的会话（pane 的根进程不是交互 shell）：只能在新标签页恢复，或忽略。
export type ClosedHibernation = { pane_id: string; workspace_id: string; session_id: string; label?: string; name?: string; title?: string; cwd?: string; closed_at: string }
export type HibernationStatus = { panes: Record<string, HibernationState>; modes: Record<string, string>; closed: ClosedHibernation[] }
// 休眠成功（POST /api/hosts/{id}/panes/{pane}/hibernate）。
export type HibernateResult = { state: 'hibernated'; pane_id: string; session_id: string }
// 一个会话休眠、恢复的时间（GET /api/hosts/{id}/sessions/{session}/hibernations），取自审计。
export type HibernationEvent = { kind: 'hibernated' | 'resumed'; at: string }
// 唤醒成功（POST /api/hosts/{id}/panes/{pane}/wake）：在新标签页恢复时 pane 是新建的那个。
export type WakeResult = { state: 'awake'; workspace_id?: string; tab_id?: string; pane_id: string }

export type Pagination = { offset: number; limit: number; next_offset: number; has_more: boolean }
export type AdminUser = User & { disabled: boolean; created_at: string; active_sessions: number }
export type LoginSession = { id: string; user_id: string; user_agent: string; remote_ip: string; created_at: string; expires_at: string }
export type Invite = { id: string; created_by: string; created_at: string; expires_at: string; used_by?: string; used_at?: string; revoked_by?: string; revoked_at?: string; status: 'active' | 'used' | 'expired' | 'revoked' }
export type AuditEntry = { id: number; user_id: string; action: string; target_type: string; target_id: string; remote_ip: string; created_at: string; details: Record<string, unknown> }

// Agent overview (GET /api/agents). Attention comes from Herdr status plus the
// user's Web read marker; see internal/agentstate.
export type AgentAttention = 'needs_you' | 'unseen_done' | 'working' | 'seen' | 'unknown'
export type AgentOverviewItem = {
  host_id: string
  host_name: string
  pane_id: string
  workspace_id: string
  tab_id: string
  workspace_label?: string
  workspace_index: number // 在 Herdr 工作区列表里的位置。
  tab_label?: string
  agent: string
  name?: string
  label?: string
  title?: string
  agent_status: AgentStatus
  attention: AgentAttention
  state_change_seq: number
  cwd?: string
  hibernation?: HibernationState
  // Herdr 上报的 Claude 会话编号；休眠时带上，服务端核对用户确认的还是不是这个会话。
  session_id?: string
}
// A pane without an Agent; phones list these under the 终端 filter.
export type AgentOverviewTerminal = {
  host_id: string
  host_name: string
  pane_id: string
  workspace_id: string
  tab_id: string
  workspace_label?: string
  tab_label?: string
  label?: string
  title?: string
  cwd?: string
}
export type AgentOverviewHost = { host_id: string; host_name: string; status: 'ok' | 'error'; error?: string }
export type AgentOverviewClosed = ClosedHibernation & { host_id: string; host_name: string }
export type AgentOverview = { agents: AgentOverviewItem[]; terminals: AgentOverviewTerminal[]; hosts: AgentOverviewHost[]; attention_count: number; closed: AgentOverviewClosed[] }

// Guarded prompt delivery (POST /api/hosts/{id}/panes/{pane}/prompt).
export type PanePromptInput = { text: string; submit: boolean; client_msg_id: string; force?: boolean; now?: boolean }
export type PanePromptResult = { delivered: 'sent' | 'duplicate' }

// A dialog parsed from the pane screen (GET .../dialog). fingerprint pins the
// exact dialog the user saw; answers against another dialog are rejected.
// description: the indented explanation Claude prints under an option (omitted when none).
export type PaneDialogOption = { index: number; label: string; selected: boolean; description?: string }
// kind classifies a recognized Claude dialog; omitted for other dialogs.
//   question: one AskUserQuestion step   review: the "Review your answers / Submit" step
//   plan: ExitPlanMode approval           trust: "Do you trust this folder"
export type PaneDialogKind = 'question' | 'review' | 'plan' | 'trust'
// free_index / chat_index: option numbers of a question's free-text item and "Chat about this" (omitted when none).
// multiple / checked / free_text / action: a Claude multi-select page. checked lists the ticked numbers (an empty
// free item never counts), free_text is what was typed into the free item, action is the unnumbered row under it.
export type PaneDialogAction = { label: 'Submit' | 'Next'; selected: boolean }
export type PaneDialog = { fingerprint: string; title?: string; lines: string[]; options: PaneDialogOption[]; kind?: PaneDialogKind; header?: string; free_index?: number; chat_index?: number; multiple?: boolean; checked?: number[]; free_text?: string; action?: PaneDialogAction }
// Answer to a Claude multi-select page (POST .../dialog/multi). base is what the card read; the server presses
// nothing when the screen no longer matches it. then: "advance" presses Submit/Next, "chat" picks Chat about this.
export type PaneMultiAnswer = { fingerprint: string; base: { checked: number[]; free_text: string }; checked: number[]; free_text: string; then: 'advance' | 'chat' }

// GET .../panes/{pane}/skills?session=: the skills the pane's Claude session can invoke, read from its
// transcript, for completing "/" in the chat composer. reason is a ChatReason when they cannot be read;
// no reason and no skills means the session has not written its list yet (before the first message).
// stale: the last full list was too far from the end of the transcript, so this one may be incomplete.
/** manual：会话记录的清单里没有、按远程主机的 skills 目录补上的，只能手动调用，没有说明。 */
export type PaneSkill = { name: string; description?: string; manual?: boolean }
/** manual：skills 目录没列成的原因（取值同目录列表的 reason），这时只能手动调用的 skill 可能没补全。 */
export type PaneSkillsResult = { skills: PaneSkill[]; reason?: string; stale?: boolean; manual?: string }

// Claude launchers discovered on the remote host (GET /api/hosts/{id}/launchers).
// Only alias names and three flags leave the host: alias bodies carry gateway
// addresses and keys, so they are parsed where they live and never sent here.
export type Launcher = {
  name: string
  /** The alias passes --dangerously-skip-permissions. */
  bypass: boolean
  /** The alias sets CLAUDE_CODE_NO_FLICKER=1 (fullscreen renderer). */
  fullscreen: boolean
  /** The alias passes --teammate-mode. */
  teammate: boolean
}
export type LaunchersResult = {
  launchers: Launcher[]
  /** false when this host cannot list launchers (an older Tailcat CLI, no zsh, a timeout). */
  supported: boolean
  /** Machine-readable reason when supported is false or the list is partial. */
  reason?: 'unsupported_agent' | 'revoked' | 'shell_unavailable' | 'timeout' | 'read_failed'
}

// POST /api/hosts/{id}/sessions: open a workspace (or a tab in an existing one)
// in cwd and start Claude there through one launcher, with a session id the
// workbench picks so the transcript binding is exact.
export type StartSessionTarget = { kind: 'workspace' } | { kind: 'tab'; workspace_id: string }
export type SessionAgent = 'claude' | 'codex'

// POST /api/hosts/{id}/directories: the subdirectories of one directory on the
// remote host, for the new-session picker. Only directory names come back.
export type DirectoryEntry = { name: string; /** A symlink to a directory. */ link?: boolean }
export type DirectoryListing = {
  /** false when this host cannot list directories (an older Tailcat CLI, no python3, a timeout). */
  supported: boolean
  reason?: 'unsupported_agent' | 'revoked' | 'python_unavailable' | 'timeout' | 'read_failed'
  /** The listed directory with symlinks resolved; empty when error is set. */
  path: string
  /** The remote home directory, for expanding ~. */
  home: string
  entries: DirectoryEntry[]
  /** Only the first 1000 subdirectories are listed. */
  truncated?: boolean
  error?: 'bad_request' | 'home_unavailable' | 'not_found' | 'not_directory' | 'denied' | 'read_failed'
}

// POST /api/hosts/{id}/file: one text file on the remote host, for the chat preview.
export type FileContent = {
  /** false when this host cannot read files (an older Tailcat CLI, no python3, a timeout). */
  supported: boolean
  reason?: 'unsupported_agent' | 'revoked' | 'python_unavailable' | 'timeout' | 'read_failed'
  /** The file with symlinks resolved; empty when error is set. */
  path: string
  size: number
  /** Only the first 1 MiB comes back. */
  truncated?: boolean
  content: string
  error?: 'bad_request' | 'home_unavailable' | 'not_found' | 'not_file' | 'denied' | 'binary' | 'read_failed'
}

// GET /api/hosts/{id}/agents: which agent commands the host's login shell finds.
export type HostAgent = { kind: string; name: string; command: string; installed: boolean }
export type HostAgentsResult = {
  agents: HostAgent[]
  /** false when this host cannot check (an older Tailcat CLI, no shell, a timeout). */
  supported: boolean
  reason?: 'unsupported_agent' | 'revoked' | 'shell_unavailable' | 'timeout' | 'read_failed'
}
export type StartSessionInput = {
  /** Client-generated id; repeating it within 10 minutes returns the first result. */
  request_id: string
  /** Absolute path on the remote host. */
  cwd: string
  /** A discovered launcher name, or "claude"; for another agent, the command that starts it. */
  launcher: string
  /** Omitted for Claude; otherwise a kind from the agents list. */
  agent?: string
  target: StartSessionTarget
  /** Optional Herdr label for the new workspace or tab. */
  label?: string
  /** Claude only: append --dangerously-skip-permissions. */
  bypass_permissions?: boolean
  /** Claude only, ignored with bypass_permissions: append --allow-dangerously-skip-permissions so bypass can be switched to later. */
  allow_bypass_later?: boolean
}
export type StartSessionResult = {
  workspace_id: string
  tab_id: string
  pane_id: string
  /** The Claude session id passed as --session-id; empty for another agent. */
  session_id: string
  launcher: string
  /** Set when the agent is not Claude. */
  agent?: string
  /** The session started, but a step around it, such as naming it, did not. */
  warning?: string
}
