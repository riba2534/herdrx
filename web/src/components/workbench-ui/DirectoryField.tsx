import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import { ChevronRight, CornerLeftUp, Folder, FolderOpen, House, RefreshCw } from 'lucide-react'
import { Modal } from '../Modal'
import { Button } from '../ui'
import { api } from '../../lib/api'
import { CONTROLLED_HOST_REVOKED_TEXT } from '../../lib/herdrErrors'
import type { DirectoryListing } from '../../types'

const RECENT_LIMIT = 8
const COMPLETION_LIMIT = 50
const COMPLETION_DELAY = 250

const recentKey = (hostID: string) => `herdrx.recent-dirs.v1.${hostID}`

/** 这台主机上最近新建会话用过的目录，新的在前。 */
export function recentDirectories(hostID: string): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(recentKey(hostID)) || '[]')
    return Array.isArray(stored) ? stored.filter((item): item is string => typeof item === 'string' && item.startsWith('/')).slice(0, RECENT_LIMIT) : []
  } catch { return [] }
}

export function rememberDirectory(hostID: string, path: string) {
  try { localStorage.setItem(recentKey(hostID), JSON.stringify([path, ...recentDirectories(hostID).filter((item) => item !== path)].slice(0, RECENT_LIMIT))) } catch { /* storage unavailable */ }
}

const joinPath = (parent: string, name: string) => parent === '/' ? `/${name}` : `${parent.replace(/\/+$/, '')}/${name}`

function parentPath(path: string) {
  const trimmed = path.replace(/\/+$/, '')
  const index = trimmed.lastIndexOf('/')
  return index <= 0 ? '/' : trimmed.slice(0, index)
}

/** 把 ~ 换成远程主机的主目录；还不知道主目录时原样返回。 */
export function expandHome(path: string, home: string) {
  if (!home || (path !== '~' && !path.startsWith('~/'))) return path
  const rest = path.slice(2).replace(/^\/+/, '')
  return rest ? joinPath(home, rest) : home
}

/** 输入拆成要列出的目录和正在输入的名字；不像路径时返回 null。 */
function completionQuery(value: string) {
  if (value === '~') return { parent: '~', prefix: '' }
  if (!value.startsWith('/') && !value.startsWith('~/')) return null
  const index = value.lastIndexOf('/')
  return { parent: index === 0 ? '/' : value.slice(0, index), prefix: value.slice(index + 1) }
}

const UNSUPPORTED: Record<string, string> = {
  unsupported_agent: '这台主机的受控端版本较旧，列不出目录；在远程主机执行 herdrx update 升级后即可浏览。',
  revoked: CONTROLLED_HOST_REVOKED_TEXT,
  python_unavailable: '远程主机上没有 python3，列不出目录。',
  timeout: '列目录超时，请稍后重试。',
  read_failed: '列目录失败，请稍后重试。',
}
const LISTING_ERRORS: Record<string, string> = {
  bad_request: '路径须以 / 或 ~/ 开头。',
  home_unavailable: '远程主机上取不到主目录，请填写以 / 开头的绝对路径。',
  not_found: '这个目录不存在。',
  not_directory: '这不是一个目录。',
  denied: '没有权限读取这个目录。',
  read_failed: '读取这个目录失败，请稍后重试。',
}

function listingProblem(result: DirectoryListing) {
  if (!result.supported) return UNSUPPORTED[result.reason || 'read_failed'] || UNSUPPORTED.read_failed
  return result.error ? LISTING_ERRORS[result.error] || LISTING_ERRORS.read_failed : ''
}

type Completion = { key: string; result?: DirectoryListing; failed?: string }
type Option = { path: string; child: boolean }

/**
 * 目录输入：可以直接填写；建议列表先给最近和各终端用过的目录，输入路径时按远程主机上的子目录补全，
 * 选中子目录后继续往下补全。「浏览」打开逐级选择的弹窗。
 */
export function DirectoryField({ id, hostID, value, suggestions, error, onChange, onHome, onBrowse }: {
  id: string
  hostID: string
  value: string
  suggestions: string[]
  error?: string
  onChange: (value: string) => void
  /** 列目录时得知的远程主目录，用来展开 ~。须是稳定的函数（setState）。 */
  onHome: (home: string) => void
  onBrowse: () => void
}) {
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(-1)
  // 只有手动输入或选了子目录之后才去远程补全，打开页面时不读远程主机。
  const [typing, setTyping] = useState(false)
  const [completion, setCompletion] = useState<Completion | null>(null)
  const cache = useRef(new Map<string, DirectoryListing>())
  const listID = useId()
  useEffect(() => { cache.current.clear(); setCompletion(null) }, [hostID])

  const query = typing && open ? completionQuery(value) : null
  const parent = query?.parent ?? ''
  const hidden = Boolean(query?.prefix.startsWith('.'))
  const key = query ? `${parent}\u0000${hidden}` : ''
  useEffect(() => {
    if (!key) return
    const cached = cache.current.get(key)
    if (cached) { setCompletion({ key, result: cached }); return }
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      api.directories(hostID, { path: parent, hidden }, { signal: controller.signal }).then((result) => {
        if (result.supported) cache.current.set(key, result)
        if (result.home) onHome(result.home)
        setCompletion({ key, result })
      }, (failure: unknown) => {
        if (!controller.signal.aborted) setCompletion({ key, failed: failure instanceof Error ? failure.message : '网络错误' })
      })
    }, COMPLETION_DELAY)
    return () => { window.clearTimeout(timer); controller.abort() }
  }, [hostID, key, parent, hidden, onHome])

  const current = completion && completion.key === key ? completion : null
  const listing = current?.result?.supported && !current.result.error ? current.result : null
  const prefix = query?.prefix.toLowerCase() ?? ''
  // 输入的不是某条建议时按包含过滤；正好等于某条时列出其余的，供换一个目录。
  const typed = value && !suggestions.includes(value)
  const recent = suggestions.filter((path) => path !== value && (!typed || path.includes(value)))
  const children = (listing?.entries || [])
    .filter((entry) => entry.name.toLowerCase().startsWith(prefix))
    .map((entry) => joinPath(parent, entry.name))
    .filter((path) => path !== value && !recent.includes(path))
    .slice(0, COMPLETION_LIMIT)
  const options: Option[] = [...recent.map((path) => ({ path, child: false })), ...children.map((path) => ({ path, child: true }))]
  const shown = open && options.length > 0
  const hint = !query || !current ? '' : current.failed ? `列目录失败：${current.failed}` : current.result ? listingProblem(current.result) : ''

  const pick = (option: Option) => {
    setActive(-1)
    if (option.child) {
      onChange(`${option.path}/`)
      setTyping(true)
      return
    }
    onChange(option.path)
    setTyping(false)
    setOpen(false)
  }
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!options.length) return
      event.preventDefault()
      setOpen(true)
      setActive((index) => event.key === 'ArrowDown' ? (index + 1) % options.length : index <= 0 ? options.length - 1 : index - 1)
    } else if ((event.key === 'Enter' || event.key === 'Tab') && shown && active >= 0 && active < options.length) {
      event.preventDefault()
      pick(options[active])
    } else if (event.key === 'Escape' && shown) {
      event.preventDefault()
      setOpen(false)
    }
  }
  const describedBy = [error && `${id}-error`, hint && `${id}-hint`].filter(Boolean).join(' ') || undefined
  return <div className="console-combo">
    <div className="console-combo-row">
      <div className="console-combo-input">
        <input
          id={id}
          className={`input console-input${error ? ' input-error' : ''}`}
          role="combobox"
          aria-expanded={shown}
          aria-controls={listID}
          aria-autocomplete="list"
          aria-activedescendant={shown && active >= 0 ? `${listID}-${active}` : undefined}
          aria-invalid={Boolean(error)}
          aria-describedby={describedBy}
          value={value}
          placeholder="/home/user/project"
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          onChange={(event) => { onChange(event.target.value); setTyping(true); setOpen(true); setActive(-1) }}
          onClick={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onKeyDown={onKeyDown}
        />
        {/* 拦 mousedown 而不是 pointerdown：触屏 WebKit 里 pointerdown 被拦后不再派发 click，点不中。 */}
        {shown && <ul id={listID} role="listbox" aria-label="目录建议" className="console-combo-list">
          {options.map((option, index) => <li key={option.path} id={`${listID}-${index}`} role="option" aria-selected={index === active} className={index === active ? 'console-combo-active' : undefined} onMouseDown={(event) => event.preventDefault()} onClick={() => pick(option)}>
            {option.child ? `${option.path}/` : option.path}
          </li>)}
        </ul>}
      </div>
      <Button type="button" className="console-button console-combo-browse" title="在远程主机上逐级选择目录" onClick={onBrowse}><FolderOpen size={15} aria-hidden="true"/>浏览</Button>
    </div>
    {hint && <span className="console-help" id={`${id}-hint`} role="status">{hint}</span>}
    {error && <span className="field-error" id={`${id}-error`} role="alert">{error}</span>}
  </div>
}

function crumbs(path: string) {
  const parts = path.split('/').filter(Boolean)
  return [{ label: '/', path: '/' }, ...parts.map((part, index) => ({ label: part, path: `/${parts.slice(0, index + 1).join('/')}` }))]
}

type BrowseState = { phase: 'loading' } | { phase: 'ready'; result: DirectoryListing } | { phase: 'error'; message: string }

/** 逐级浏览远程主机上的目录；start 为空时从主目录开始。 */
export function DirectoryBrowser({ hostID, start, onHome, onPick, onClose }: {
  hostID: string
  start: string
  onHome: (home: string) => void
  onPick: (path: string) => void
  onClose: () => void
}) {
  const [path, setPath] = useState(start)
  const [hidden, setHidden] = useState(false)
  const [reload, setReload] = useState(0)
  const [state, setState] = useState<BrowseState>({ phase: 'loading' })
  useEffect(() => {
    const controller = new AbortController()
    setState({ phase: 'loading' })
    api.directories(hostID, { path, hidden }, { signal: controller.signal }).then((result) => {
      if (result.home) onHome(result.home)
      setState({ phase: 'ready', result })
    }, (failure: unknown) => {
      if (!controller.signal.aborted) setState({ phase: 'error', message: failure instanceof Error ? failure.message : '网络错误' })
    })
    return () => controller.abort()
  }, [hostID, path, hidden, reload, onHome])

  const result = state.phase === 'ready' ? state.result : null
  const listing = result?.supported && !result.error ? result : null
  const problem = state.phase === 'error' ? `列目录失败：${state.message}` : result ? listingProblem(result) : ''
  const up = listing ? (listing.path === '/' ? null : parentPath(listing.path)) : path.startsWith('/') && path !== '/' ? parentPath(path) : null
  return <Modal title="选择目录" className="directory-browser" onClose={onClose}>
    <div className="directory-browser-bar">
      <Button type="button" className="icon-button" aria-label="上一级" title="上一级" disabled={up === null} onClick={() => { if (up !== null) setPath(up) }}><CornerLeftUp size={16} aria-hidden="true"/></Button>
      <Button type="button" className="icon-button" aria-label="主目录" title="主目录" onClick={() => setPath('')}><House size={16} aria-hidden="true"/></Button>
      <nav className="directory-browser-crumbs" aria-label="当前目录">
        {listing ? crumbs(listing.path).map((crumb) => <button key={crumb.path} type="button" aria-current={crumb.path === listing.path ? 'location' : undefined} onClick={() => setPath(crumb.path)}>{crumb.label}</button>) : <span>{path || '~'}</span>}
      </nav>
      <Button type="button" className="icon-button" aria-label="刷新" title="刷新" onClick={() => setReload((value) => value + 1)}><RefreshCw size={16} aria-hidden="true"/></Button>
    </div>
    <label className="directory-browser-hidden"><input type="checkbox" checked={hidden} onChange={(event) => setHidden(event.target.checked)}/>显示隐藏目录</label>
    <div className="directory-browser-body">
      {state.phase === 'loading'
        ? <p className="console-help" role="status">正在读取远程主机上的目录…</p>
        : problem
          ? <div className="directory-browser-problem" role="alert">
            <span>{problem}</span>
            {result?.supported && path !== '' && <Button type="button" className="button-secondary" onClick={() => setPath('')}>回到主目录</Button>}
          </div>
          : listing && (listing.entries.length
            ? <ul className="directory-browser-list" aria-label="子目录">
              {listing.entries.map((entry) => <li key={entry.name}><button type="button" onClick={() => setPath(joinPath(listing.path, entry.name))}>
                <Folder size={15} aria-hidden="true"/><span>{entry.name}</span>{entry.link && <small>链接</small>}<ChevronRight size={14} aria-hidden="true"/>
              </button></li>)}
            </ul>
            : <p className="console-help">这里没有子目录。</p>)}
      {listing?.truncated && <p className="console-help">子目录太多，只列出前 1000 个。</p>}
    </div>
    <div className="modal-actions">
      <Button type="button" className="button-secondary" onClick={onClose}>取消</Button>
      <Button type="button" className="button-primary" data-initial-focus disabled={!listing} onClick={() => { if (listing) onPick(listing.path) }}>选择此目录</Button>
    </div>
  </Modal>
}
