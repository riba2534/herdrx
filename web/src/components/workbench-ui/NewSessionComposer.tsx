import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { ArrowUp, ChevronLeft, RefreshCw, X } from 'lucide-react'
import { Form, Input } from '../Form'
import { Select, SelectOption } from '../Select'
import { Button } from '../ui'
import { APIError, api } from '../../lib/api'
import { createClientID } from '../../lib/workbench'
import type { Launcher, LaunchersResult, SessionAgent, Snapshot, StartSessionResult } from '../../types'
import { rovingIndex, Segmented } from './Segmented'
import './workbench-ui.css'

export type SessionLocation = { workspace_id: string; tab_id: string; pane_id: string }

const LAUNCHER_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/
const AGENT_NAMES: Record<SessionAgent, string> = { claude: 'Claude', codex: 'Codex' }
// Claude 沿用原来的键；其他 Agent 的启动命令另存。
export const launcherStorageKey = (hostID: string, agent: string = 'claude') => agent === 'claude' ? `herdrx.launcher.v1.${hostID}` : `herdrx.command.v1.${agent}.${hostID}`

function storedLauncher(hostID: string, agent: SessionAgent = 'claude') {
  try { return localStorage.getItem(launcherStorageKey(hostID, agent)) || '' } catch { return '' }
}

function rememberLauncher(hostID: string, name: string, agent: SessionAgent) {
  try { localStorage.setItem(launcherStorageKey(hostID, agent), name) } catch { /* storage unavailable */ }
}

/** 默认启动器：这台主机上次用过的；没有时优先免授权的那个。 */
function preferredLauncher(hostID: string, launchers: Launcher[]) {
  const last = storedLauncher(hostID)
  return (launchers.find((item) => item.name === last) || launchers.find((item) => item.bypass) || launchers[0])?.name || 'claude'
}

/** 目录建议：当前 pane 的目录在前，其余按快照顺序去重。 */
function cwdSuggestions(snapshot: Snapshot | null, first?: string) {
  const seen = new Set<string>()
  for (const cwd of [first, ...(snapshot?.panes || []).map((pane) => pane.cwd)]) if (cwd?.startsWith('/')) seen.add(cwd)
  return [...seen]
}

// 列表不可用或为空时，服务端接受任何合法的名字：可以手填 alias 名，或直接用 claude。
const TYPE_A_NAME = '可以在上面填写 zsh 里的 alias 名，或直接用 claude。'
const fallbackHints: Record<string, string> = {
  unsupported_agent: `这台主机的受控端版本较旧，列不出 zsh 里的 Claude 启动器；在远程主机执行 herdrx update 升级后重新打开新建页面即可从列表选择。现在${TYPE_A_NAME}`,
  shell_unavailable: `远程主机上没有找到 zsh，读不到 alias。${TYPE_A_NAME}`,
  timeout: `读取 zsh alias 超时（.zshrc 加载较慢）；可以点「重新读取」。也${TYPE_A_NAME}`,
  read_failed: `读取 zsh alias 失败；可以点「重新读取」。也${TYPE_A_NAME}`,
}

function launcherHint(state: LaunchersState) {
  if (state.phase === 'error') return `读取启动器失败：${state.message}。可以点「重新读取」，也${TYPE_A_NAME}`
  if (state.phase !== 'ready') return ''
  const { result } = state
  if (!result.supported) return fallbackHints[result.reason || 'read_failed'] || fallbackHints.read_failed
  return `没有在 zsh 里找到调用 claude 的 alias。${TYPE_A_NAME}`
}

type LaunchersState = { phase: 'loading' } | { phase: 'ready'; result: LaunchersResult } | { phase: 'error'; message: string }
type FieldErrors = Partial<Record<'cwd' | 'launcher' | 'label', string>>
type Failure = { text: string; location?: SessionLocation; actualCwd?: string }

function validate(cwd: string, launcher: string, label: string, agent: SessionAgent): FieldErrors {
  const errors: FieldErrors = {}
  if (!cwd.startsWith('/')) errors.cwd = '请填写远程主机上的绝对路径，以 / 开头。'
  else if (CONTROL.test(cwd)) errors.cwd = '目录不能包含换行或控制字符。'
  else if (new TextEncoder().encode(cwd).length > 4096) errors.cwd = '目录太长，最多 4096 字节。'
  if (!LAUNCHER_NAME.test(launcher)) errors.launcher = `${agent === 'claude' ? '启动器' : '启动命令'}只能包含字母、数字、点、下划线和连字符，最多 64 个字符。`
  if ([...label].length > 64) errors.label = '标签最多 64 个字符。'
  else if (CONTROL.test(label)) errors.label = '标签不能包含换行或控制字符。'
  return errors
}

// 服务端明确拒绝、什么都没有执行的错误：改正后用新的请求编号再提交，免得被第一次的结果顶回来。
const REJECTED = new Set(['invalid_request_id', 'invalid_cwd', 'invalid_launcher', 'invalid_label', 'invalid_target', 'launcher_unknown', 'workspace_not_found', 'request_mismatch'])

type FailureDetails = Partial<SessionLocation> & { actual_cwd?: string; foreground?: string }
/** 新终端已建好但没启动 Claude 的错误带回终端的位置和原因（`details`）。 */
function detailsOf(error: APIError): FailureDetails {
  const payload = error.details as ({ details?: FailureDetails } & FailureDetails) | undefined
  return payload?.details || payload || {}
}
function locationOf(details: FailureDetails): SessionLocation | undefined {
  return details.workspace_id && details.tab_id && details.pane_id ? { workspace_id: details.workspace_id, tab_id: details.tab_id, pane_id: details.pane_id } : undefined
}

function failureFor(error: unknown, launcher: string, agent: SessionAgent): Failure & { fresh: boolean } {
  const name = AGENT_NAMES[agent]
  if (!(error instanceof APIError)) return { fresh: false, text: '网络中断，不确定会话是否已经创建。请先看一眼侧栏的工作区列表；确认没有新会话后再点「新建会话」，会沿用同一个请求编号，不会重复创建。' }
  const fresh = REJECTED.has(error.code)
  switch (error.code) {
    case 'invalid_cwd': return { fresh, text: '目录必须是远程主机上的绝对路径，不能包含换行或控制字符。' }
    case 'invalid_launcher': return { fresh, text: '启动器名字只能包含字母、数字、点、下划线和连字符。' }
    case 'launcher_unknown': return { fresh, text: `这台主机上没有名为“${launcher}”的启动器。请点「重新读取」后重新选择，或改用 claude。` }
    case 'invalid_label': return { fresh, text: '标签最多 64 个字符，且不能包含换行或控制字符。' }
    case 'invalid_target':
    case 'workspace_not_found': return { fresh, text: '所选工作区已经不存在，请把位置改为「新工作区」后重试。' }
    case 'invalid_request_id': return { fresh, text: '请求编号无效，请返回后重新打开新建页面再试。' }
    case 'herdr_unavailable': return { fresh, text: '远程主机上的 Herdr 没有响应。请确认 Herdr 正在运行后再点「新建会话」。' }
    case 'start_failed':
      return { fresh, location: locationOf(detailsOf(error)), text: `已经新建了终端，但没能在里面启动 ${name}。可以在 Shell 中查看这个终端，确认启动命令后手动运行；终端不会被关闭。` }
    case 'cwd_mismatch': {
      const details = detailsOf(error)
      return { fresh, location: locationOf(details), actualCwd: details.actual_cwd, text: `终端实际在 ${details.actual_cwd || '另一个目录'} 打开，和填写的目录不一致（目录可能不存在，或填的是软链接）。新终端已保留，没有启动 ${name}。` }
    }
    case 'shell_mismatch': {
      const details = detailsOf(error)
      return { fresh, location: locationOf(details), text: `新终端里正在运行 ${details.foreground || '其他程序'}，不是 ${agent === 'claude' ? 'zsh' : 'shell'}，没有输入启动命令。新终端已保留。` }
    }
    case 'request_mismatch': return { fresh, text: '换了新的请求编号重新提交后仍然对不上。请返回后重新打开新建页面再试。' }
    default: return { fresh, text: error.message || '新建会话失败，请稍后重试。' }
  }
}

/** 目录输入：可自由填写，下方给出快照里出现过的目录。 */
function CwdField({ id, value, suggestions, error, onChange }: { id: string; value: string; suggestions: string[]; error?: string; onChange: (value: string) => void }) {
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(-1)
  const listID = useId()
  // 输入的不是某条建议时按包含过滤；正好等于某条时列出其余的，供换一个目录。
  const typed = value && !suggestions.includes(value)
  const visible = suggestions.filter((path) => path !== value && (!typed || path.includes(value)))
  const shown = open && visible.length > 0
  const pick = (path: string) => { onChange(path); setOpen(false); setActive(-1) }
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!visible.length) return
      event.preventDefault()
      setOpen(true)
      setActive((current) => event.key === 'ArrowDown' ? (current + 1) % visible.length : current <= 0 ? visible.length - 1 : current - 1)
    } else if (event.key === 'Enter' && shown && active >= 0) {
      event.preventDefault()
      pick(visible[active])
    }
  }
  return <div className="console-combo">
    <input
      id={id}
      className={`input console-input${error ? ' input-error' : ''}`}
      role="combobox"
      aria-expanded={shown}
      aria-controls={listID}
      aria-autocomplete="list"
      aria-activedescendant={shown && active >= 0 ? `${listID}-${active}` : undefined}
      aria-invalid={Boolean(error)}
      aria-describedby={error ? `${id}-error` : undefined}
      value={value}
      placeholder="/home/user/project"
      autoComplete="off"
      autoCapitalize="off"
      autoCorrect="off"
      spellCheck={false}
      onChange={(event) => { onChange(event.target.value); setOpen(true); setActive(-1) }}
      onClick={() => setOpen(true)}
      onBlur={() => setOpen(false)}
      onKeyDown={onKeyDown}
    />
    {shown && <ul id={listID} role="listbox" aria-label="最近用过的目录" className="console-combo-list">
      {visible.map((path, index) => <li key={path} id={`${listID}-${index}`} role="option" aria-selected={index === active} className={index === active ? 'console-combo-active' : undefined} onPointerDown={(event) => event.preventDefault()} onClick={() => pick(path)}>{path}</li>)}
    </ul>}
    {error && <span className="field-error" id={`${id}-error`} role="alert">{error}</span>}
  </div>
}

function LauncherTags({ launcher }: { launcher: Launcher }) {
  return <span className="console-launcher-tags">
    {launcher.bypass && <span className="console-tag">免授权</span>}
    {launcher.fullscreen && <span className="console-tag">全屏</span>}
    {launcher.teammate && <span className="console-tag">队友</span>}
  </span>
}

/** 启动器列表：单选，方向键移动并选中。 */
function LauncherList({ launchers, value, onChange }: { launchers: Launcher[]; value: string; onChange: (name: string) => void }) {
  const refs = useRef<Array<HTMLButtonElement | null>>([])
  const selected = Math.max(0, launchers.findIndex((item) => item.name === value))
  useEffect(() => { refs.current[selected]?.scrollIntoView?.({ block: 'nearest' }) }, [selected])
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const next = rovingIndex(event.key, index, launchers.map((_, item) => item))
    if (next === undefined) return
    event.preventDefault()
    refs.current[next]?.focus()
    onChange(launchers[next].name)
  }
  return <div role="radiogroup" aria-label="启动器" className="console-launchers">
    {launchers.map((launcher, index) => <button
      key={launcher.name}
      ref={(element) => { refs.current[index] = element }}
      type="button"
      role="radio"
      aria-checked={index === selected}
      tabIndex={index === selected ? 0 : -1}
      className="console-launcher"
      onClick={() => onChange(launcher.name)}
      onKeyDown={(event) => onKeyDown(event, index)}
    ><code>{launcher.name}</code><LauncherTags launcher={launcher}/></button>)}
  </div>
}

const NEW_WORKSPACE = ''

/**
 * 新建会话：输入框优先，上面（手机）或下面（电脑）是 Agent、主机、目录、启动器、位置和名称。
 * 在远程主机的某个目录新建工作区（或在已有工作区里新建标签），用选定的启动器启动 Claude，
 * 或用填写的命令名启动 Codex。启动器只显示名字和三个开关，alias 正文从不离开远程主机。
 *
 * `request_id` 跟着表单内容走：字段没改时的重试沿用同一个（服务端 10 分钟内去重，网络中断后
 * 重试不会重复建会话）；目录、启动器、位置、名称任何一项改了就换新编号；服务端明确拒绝、什么都
 * 没执行时也换新编号。首条消息由工作台在 Claude 就绪后发送。
 */
export function NewSessionComposer({ hostID, hosts = [], onHostChange, snapshot, workspaceID, defaultCwd, compact = false, onClose, onStarted, onOpenInShell }: {
  hostID: string
  /** 可切换的主机；只有一台时不显示主机选择。 */
  hosts?: Array<{ id: string; name: string }>
  onHostChange?: (hostID: string) => void
  snapshot: Snapshot | null
  /** 默认放进这个工作区（新建标签）；为空时默认新建工作区。 */
  workspaceID: string
  defaultCwd?: string
  compact?: boolean
  onClose: () => void
  onStarted: (result: StartSessionResult, firstMessage: string, requestID: string) => void
  /** 启动失败但终端已建好：去 Shell 查看那个终端。 */
  onOpenInShell: (location: SessionLocation) => void
}) {
  const ids = { cwd: useId(), launcher: useId(), label: useId(), message: useId(), host: useId(), target: useId() }
  // 上一次提交用的编号和它对应的请求体。
  const request = useRef<{ id: string; body: string } | null>(null)
  const suggestions = useMemo(() => cwdSuggestions(snapshot, defaultCwd), [snapshot, defaultCwd])
  const [cwd, setCwd] = useState(() => suggestions[0] || '')
  const workspaces = snapshot?.workspaces || []
  const [target, setTarget] = useState(workspaceID || NEW_WORKSPACE)
  const [launchers, setLaunchers] = useState<LaunchersState>({ phase: 'loading' })
  const [reload, setReload] = useState(0)
  const [launcher, setLauncher] = useState('')
  const [agent, setAgent] = useState<SessionAgent>('claude')
  const claude = agent === 'claude'
  const [command, setCommand] = useState(() => storedLauncher(hostID, 'codex') || 'codex')
  const [label, setLabel] = useState('')
  const [bypass, setBypass] = useState(false)
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [errors, setErrors] = useState<FieldErrors>({})
  const [failure, setFailure] = useState<Failure | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    setLaunchers({ phase: 'loading' })
    api.launchers(hostID, { signal: controller.signal }).then((result) => {
      const list = result.supported ? result.launchers || [] : []
      setLaunchers({ phase: 'ready', result: { ...result, launchers: list } })
      setLauncher((current) => list.length ? (list.some((item) => item.name === current) ? current : preferredLauncher(hostID, list)) : current || 'claude')
    }, (error: unknown) => {
      if (controller.signal.aborted) return
      setLaunchers({ phase: 'error', message: error instanceof Error ? error.message : '网络错误' })
      setLauncher((current) => current || 'claude')
    })
    return () => controller.abort()
  }, [hostID, reload])

  const list = launchers.phase === 'ready' ? launchers.result.launchers : []
  // 启动器的 alias 已带免授权时不再追加。
  const bypassBuiltIn = Boolean(list.find((item) => item.name === launcher)?.bypass)
  // 选中的工作区在别处被关掉了：退回新工作区，不向服务端提交一个已不存在的位置。
  const effectiveTarget = workspaces.some((item) => item.workspace_id === target) ? target : NEW_WORKSPACE

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (busy || (claude && launchers.phase === 'loading')) return
    const name = (claude ? launcher : command).trim()
    const directory = cwd.trim()
    const next = validate(directory, name, label.trim(), agent)
    setErrors(next)
    const invalid = (['cwd', 'launcher', 'label'] as const).find((field) => next[field])
    if (invalid) {
      document.getElementById(ids[invalid])?.focus()
      return
    }
    const input = {
      cwd: directory,
      launcher: name,
      agent: claude ? undefined : agent,
      target: effectiveTarget ? { kind: 'tab' as const, workspace_id: effectiveTarget } : { kind: 'workspace' as const },
      label: label.trim() || undefined,
      bypass_permissions: claude && bypass && !bypassBuiltIn ? true : undefined,
    }
    const body = JSON.stringify(input)
    setBusy(true)
    setFailure(null)
    // 服务端说同一编号的请求体对不上（request_mismatch）时，换新编号再提交一次。
    for (let attempt = 0; ; attempt++) {
      if (request.current?.body !== body) request.current = { id: createClientID(), body }
      const requestID = request.current.id
      try {
        const result = await api.startSession(hostID, { request_id: requestID, ...input })
        rememberLauncher(hostID, result.launcher || name, agent)
        onStarted(result, claude ? message : '', requestID)
      } catch (error) {
        const failed = failureFor(error, name, agent)
        if (failed.fresh) request.current = null
        if (attempt === 0 && error instanceof APIError && error.code === 'request_mismatch') continue
        setFailure(failed)
      }
      break
    }
    setBusy(false)
  }

  // 电脑上 Enter 开始、Shift+Enter 换行；手机键盘的回车只换行，用按钮开始。
  const onMessageKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (compact || event.key !== 'Enter' || event.shiftKey || event.altKey || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
    event.preventDefault()
    event.currentTarget.form?.requestSubmit()
  }
  const clearError = (field: keyof FieldErrors) => setErrors((current) => ({ ...current, [field]: undefined }))
  const chooseLauncher = (name: string) => { setLauncher(name); clearError('launcher') }
  const chooseAgent = (value: SessionAgent) => { setAgent(value); clearError('launcher'); setFailure(null) }
  const hint = launcherHint(launchers)
  const otherHosts = hosts.length > 1 && onHostChange
  return <section className={`new-session${compact ? ' new-session-compact' : ''}`} aria-labelledby={`${ids.message}-title`}>
    <header className="new-session-head">
      {compact && <button type="button" className="session-header-back" aria-label="返回" disabled={busy} onClick={onClose}><ChevronLeft size={22} aria-hidden="true"/></button>}
      <h2 id={`${ids.message}-title`}>新建会话</h2>
      {!compact && <button type="button" className="tool-button new-session-close" aria-label="关闭新建会话" data-tooltip="关闭 · Esc" disabled={busy} onClick={onClose}><X size={16} aria-hidden="true"/></button>}
    </header>
    <Form className="new-session-form" onSubmit={(event) => void submit(event)} onKeyDown={(event) => { if (event.key === 'Escape' && !compact && !busy && !event.defaultPrevented) onClose() }}>
      <div className="new-session-box">
        <textarea id={ids.message} className="new-session-message" aria-label={claude ? '首条消息' : '首条消息（Codex 不支持）'} rows={compact ? 5 : 4} value={claude ? message : ''} disabled={!claude}
          placeholder={claude ? '要让 Claude 做什么？就绪后自动发送，留空则只启动' : 'Codex 会话启动后在对话里输入'}
          autoFocus={!compact} enterKeyHint={compact ? 'enter' : 'send'} onChange={(event) => setMessage(event.target.value)} onKeyDown={onMessageKeyDown}/>
        <div className="new-session-options">
          <div className="console-field">
            <span className="console-label">Agent</span>
            <Segmented label="Agent 类型" value={agent} onChange={chooseAgent} className="console-segmented" options={[
              { value: 'claude', label: 'Claude Code' },
              { value: 'codex', label: 'Codex' },
            ]}/>
          </div>
          {otherHosts && <div className="console-field">
            <label className="console-label" htmlFor={ids.host}>主机</label>
            <Select id={ids.host} aria-label="主机" className="console-input" value={hostID} disabled={busy} onChange={(event) => { if (event.target.value !== hostID) onHostChange(event.target.value) }}>
              {hosts.map((item) => <SelectOption key={item.id} value={item.id}>{item.name}</SelectOption>)}
            </Select>
          </div>}
          <div className="console-field new-session-wide">
            <label className="console-label" htmlFor={ids.cwd}>目录</label>
            <CwdField id={ids.cwd} value={cwd} suggestions={suggestions} error={errors.cwd} onChange={(value) => { setCwd(value); clearError('cwd') }}/>
          </div>
          {claude ? <div className="console-field new-session-wide">
            <span className="console-label-row">
              {list.length ? <span className="console-label">启动器</span> : <label className="console-label" htmlFor={ids.launcher}>启动器</label>}
              {launchers.phase !== 'loading' && !list.length && <button type="button" className="console-link" onClick={() => setReload((value) => value + 1)}><RefreshCw size={12} aria-hidden="true"/>重新读取</button>}
            </span>
            {launchers.phase === 'loading'
              ? <p className="console-help" role="status">正在读取这台主机 zsh 里的 Claude 启动器…</p>
              : list.length
                ? <LauncherList launchers={list} value={launcher} onChange={chooseLauncher}/>
                : <input id={ids.launcher} className={`input console-input${errors.launcher ? ' input-error' : ''}`} value={launcher} autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} aria-invalid={Boolean(errors.launcher)} aria-describedby={errors.launcher ? `${ids.launcher}-error` : `${ids.launcher}-hint`} onChange={(event) => chooseLauncher(event.target.value)}/>}
            {errors.launcher && <span className="field-error" id={`${ids.launcher}-error`} role="alert">{errors.launcher}</span>}
            {hint && !list.length && <span className="console-help" id={`${ids.launcher}-hint`}>{hint}</span>}
            {launchers.phase !== 'loading' && !bypassBuiltIn && <label className="setting-toggle"><Input type="checkbox" checked={bypass} onChange={(event) => setBypass(event.target.checked)}/><span><strong>免授权</strong><small>追加 --dangerously-skip-permissions：Claude 执行命令、修改文件前不再询问。</small></span></label>}
          </div> : <div className="console-field new-session-wide">
            <label className="console-label" htmlFor={ids.launcher}>启动命令</label>
            <input id={ids.launcher} className={`input console-input${errors.launcher ? ' input-error' : ''}`} value={command} autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} aria-invalid={Boolean(errors.launcher)} aria-describedby={errors.launcher ? `${ids.launcher}-error` : `${ids.launcher}-hint`} onChange={(event) => { setCommand(event.target.value); clearError('launcher') }}/>
            {errors.launcher && <span className="field-error" id={`${ids.launcher}-error`} role="alert">{errors.launcher}</span>}
            <span className="console-help" id={`${ids.launcher}-hint`}>工作台在新终端里输入这个命令名来启动 Codex。远程主机上启动 Codex 的命令不叫 codex 时（自己的脚本或 alias），改成那个名字。</span>
          </div>}
          <div className="console-field">
            <label className="console-label" htmlFor={ids.target}>位置</label>
            <Select id={ids.target} aria-label="新会话的位置" className="console-input" value={effectiveTarget} onChange={(event) => setTarget(event.target.value)}>
              <SelectOption value={NEW_WORKSPACE}>新工作区</SelectOption>
              {workspaces.map((item) => <SelectOption key={item.workspace_id} value={item.workspace_id}>{`${item.label}（新标签）`}</SelectOption>)}
            </Select>
          </div>
          <div className="console-field">
            <label className="console-label" htmlFor={ids.label}>名称<small>可选</small></label>
            <input id={ids.label} className={`input console-input${errors.label ? ' input-error' : ''}`} value={label} maxLength={128} placeholder={effectiveTarget ? '新标签的名称' : '新工作区的名称'} autoComplete="off" aria-invalid={Boolean(errors.label)} aria-describedby={errors.label ? `${ids.label}-error` : undefined} onChange={(event) => { setLabel(event.target.value); clearError('label') }}/>
            {errors.label && <span className="field-error" id={`${ids.label}-error`} role="alert">{errors.label}</span>}
          </div>
        </div>
        <div className="new-session-submit">
          <span className="console-help">{claude ? `首条消息在 Claude 就绪、答完信任目录等对话框后自动发送一次；结果不确定时不重发。${compact ? '' : 'Enter 开始，Shift+Enter 换行。'}` : `${AGENT_NAMES[agent]} 在所选目录启动。`}</span>
          <Button type="submit" className="console-button console-button-primary" pending={busy} disabled={claude && launchers.phase === 'loading'}>{!busy && <ArrowUp size={15} aria-hidden="true"/>}{busy ? '正在新建…' : '新建会话'}</Button>
        </div>
      </div>
      {failure && <div className="console-alert" role="alert">
        <span>{failure.text}</span>
        {(failure.actualCwd || failure.location) && <span className="console-alert-actions">
          {failure.actualCwd && <Button type="button" className="console-button" data-tooltip={failure.actualCwd} onClick={() => { setCwd(failure.actualCwd!); clearError('cwd'); setFailure(null) }}><span className="console-button-text">改用 {failure.actualCwd}</span></Button>}
          {failure.location && <Button type="button" className="console-button" onClick={() => onOpenInShell(failure.location!)}>在 Shell 中查看</Button>}
        </span>}
      </div>}
    </Form>
  </section>
}
