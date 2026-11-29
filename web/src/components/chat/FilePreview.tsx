// 对话视图的文件预览：宽屏是对话右侧的面板，对话照常能看能发；手机上和放不下两栏时铺满对话视图，
// 返回手势、Esc 和关闭按钮都能关。只读；内容只在这里的 state 里，不进离线副本。

import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { LoaderCircle, RefreshCw, X } from 'lucide-react'
import { api, APIError } from '../../lib/api'
import { basename } from '../../lib/chat/toolDescriptor'
import { resolveFileRef, suffixCandidates, type FileRef } from '../../lib/fileRefs'
import { CONTROLLED_HOST_REVOKED_TEXT } from '../../lib/herdrErrors'
import { createClientID } from '../../lib/workbench'
import type { FileContent } from '../../types'
import { Form } from '../Form'
import { opener } from '../Modal'
import { Button } from '../ui'
import { Segmented, type SegmentedOption } from '../workbench-ui/Segmented'
import { ChatCopyButton } from './ChatCopyButton'
import { ChatMarkdown } from './ChatMarkdown'
import { FileLines } from './FileLines'

export type FilePreviewTarget = { ref: FileRef; seq: number }

const previewToken = () => (window.history.state as { filePreview?: string } | null)?.filePreview

/**
 * 打开预览时压一条同地址的历史记录，返回手势和 Android 返回键退掉它就关闭；关闭按钮和 Esc 也走
 * history.back()，历史里不留多余的记录。不用 navigate：同一路径它直接返回。
 */
export function useFilePreview() {
  const [target, setTarget] = useState<FilePreviewTarget | null>(null)
  const pushed = useRef<{ token: string; href: string } | null>(null)
  useEffect(() => {
    const onPop = () => {
      // replace 式跳转会带着原来的 state 发 popstate，token 还在就是没退出预览这一条。
      if (pushed.current && previewToken() === pushed.current.token) return
      pushed.current = null
      setTarget(null)
    }
    window.addEventListener('popstate', onPop)
    return () => {
      window.removeEventListener('popstate', onPop)
      // 切 pane、离开对话时退掉自己压的那条；地址已经被 replace 换掉时不退，免得把跳转退回去。
      const own = pushed.current
      pushed.current = null
      if (own && previewToken() === own.token && window.location.href === own.href) window.history.back()
    }
  }, [])
  const open = useCallback((ref: FileRef) => {
    if (!pushed.current) {
      pushed.current = { token: createClientID(), href: window.location.href }
      window.history.pushState({ ...window.history.state, filePreview: pushed.current.token }, '')
    }
    setTarget((current) => ({ ref, seq: (current?.seq ?? 0) + 1 }))
  }, [])
  const close = useCallback(() => {
    // 连点关闭时只退一次，免得退出对话所在的页面。
    const own = pushed.current
    pushed.current = null
    if (own && previewToken() === own.token) window.history.back()
    else setTarget(null)
  }, [])
  return { target, open, close }
}

const RENDER_LIMIT = 256 * 1024 // 更大的 md 默认看源码：手机上渲染慢

const UNSUPPORTED: Record<string, string> = {
  unsupported_agent: '这台主机的受控端版本较旧，打不开文件预览；在远程主机执行 herdrx update 升级受控端后即可预览。',
  revoked: CONTROLLED_HOST_REVOKED_TEXT,
  python_unavailable: '远程主机上没有 python3，读不了文件。',
  timeout: '读取超时，请稍后重试。',
  read_failed: '读取失败，请稍后重试。',
}
const FILE_ERRORS: Record<string, string> = {
  bad_request: '路径须以 / 或 ~/ 开头。',
  home_unavailable: '远程主机上取不到主目录，请让 Claude 给出以 / 开头的完整路径。',
  not_found: '这个文件不存在，可能已移动或删除。',
  not_file: '这是目录或特殊文件，不能预览。',
  denied: '远程主机上没有读取这个文件的权限。',
  binary: '这不是 UTF-8 文本文件，不能预览。',
  read_failed: '读取这个文件失败，请稍后重试。',
}

function fileProblem(result: FileContent) {
  if (!result.supported) return UNSUPPORTED[result.reason || 'read_failed'] || UNSUPPORTED.read_failed
  return result.error ? FILE_ERRORS[result.error] || FILE_ERRORS.read_failed : ''
}

const retryable = (result: FileContent) => result.supported ? result.error === 'read_failed' : result.reason !== 'unsupported_agent' && result.reason !== 'revoked' && result.reason !== 'python_unavailable'

function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  return bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / 1024 / 1024).toFixed(1)} MiB`
}

type View = 'rendered' | 'source'
const VIEWS: SegmentedOption<View>[] = [{ value: 'rendered', label: '渲染' }, { value: 'source', label: '源码' }]
const LINE_INPUT = /^([1-9]\d*)(?:-([1-9]\d*))?$/

type Load =
  | { phase: 'loading' }
  | { phase: 'ready'; result: FileContent; candidates: string[] }
  | { phase: 'error'; message: string; retry: boolean }

function FilePreviewBody({ hostID, fileRef, cwd, knownPaths, onClose }: { hostID: string; fileRef: FileRef; cwd?: string; knownPaths: () => string[]; onClose: () => void }) {
  const [origin] = useState(() => resolveFileRef(fileRef.path, cwd))
  const relative = !fileRef.path.startsWith('/') && !fileRef.path.startsWith('~/')
  const [path, setPath] = useState(origin)
  const [reload, setReload] = useState(0)
  const [load, setLoad] = useState<Load>({ phase: 'loading' })
  const [view, setView] = useState<View>()
  const [mark, setMark] = useState(fileRef.lines)
  const [jump, setJump] = useState('')

  useEffect(() => {
    if (!path) return
    const controller = new AbortController()
    setLoad({ phase: 'loading' })
    api.previewFile(hostID, path, { signal: controller.signal }).then((result) => {
      if (controller.signal.aborted) return
      // 相对路径按会话目录找不到时，找本会话读写过、以它结尾的文件：只有一个就直接打开。
      const candidates = relative && path === origin && result.error === 'not_found' ? suffixCandidates(fileRef.path, knownPaths()).filter((candidate) => candidate !== origin) : []
      if (candidates.length === 1) setPath(candidates[0])
      else setLoad({ phase: 'ready', result, candidates })
    }, (failure: unknown) => {
      if (!controller.signal.aborted) setLoad({ phase: 'error', message: failure instanceof Error ? failure.message : '网络错误', retry: !(failure instanceof APIError) || failure.status >= 500 })
    })
    return () => controller.abort()
  }, [hostID, path, reload, relative, origin, fileRef.path, knownPaths])

  const result = load.phase === 'ready' ? load.result : undefined
  const found = result?.supported && !result.error ? result : undefined
  const shown = found?.path || path || fileRef.path
  const markdown = /\.md$/i.test(path ?? fileRef.path)
  const current: View = markdown ? view ?? (fileRef.lines || (found && found.size > RENDER_LIMIT) ? 'source' : 'rendered') : 'source'
  const candidates = load.phase === 'ready' ? load.candidates : []
  const unresolved = relative && path === origin && result?.error === 'not_found'
  const problem = !path ? '相对路径需要会话目录，请让 Claude 给出完整路径。'
    : load.phase === 'error' ? `读取失败：${load.message}`
    : !result ? ''
    : unresolved ? `按会话目录 ${cwd} 找不到 ${fileRef.path}，${candidates.length ? '对话里读写过这几个同名文件：' : '可以让 Claude 给出完整路径。'}`
    : fileProblem(result)
  const retry = load.phase === 'error' ? load.retry : result !== undefined && retryable(result)
  const slash = shown.lastIndexOf('/')

  // Form 已经拦下提交，这里只读行号。
  const jumpTo = () => {
    const match = LINE_INPUT.exec(jump.trim())
    if (match) setMark({ start: Number(match[1]), end: Math.max(Number(match[1]), Number(match[2] ?? match[1])) })
  }

  let body: ReactNode = null
  if (problem) {
    body = <div className="chat-file-preview-problem" role="alert">
      <span>{problem}</span>
      {candidates.length > 0 && <ul className="chat-file-preview-candidates">
        {candidates.map((candidate) => <li key={candidate}><button type="button" onClick={() => setPath(candidate)}>{candidate}</button></li>)}
      </ul>}
      {retry && <Button type="button" className="button-secondary" onClick={() => setReload((count) => count + 1)}><RefreshCw size={14} aria-hidden="true"/>重试</Button>}
    </div>
  } else if (!found) {
    body = <p className="console-help chat-file-preview-status" role="status"><LoaderCircle className="spin" size={14} aria-hidden="true"/>正在读取…</p>
  } else if (!found.content) {
    body = <p className="console-help chat-file-preview-status">这是一个空文件。</p>
  } else if (current === 'rendered') {
    body = <div className="chat-file-doc" tabIndex={0} aria-label="文件内容"><ChatMarkdown text={found.content}/></div>
  } else {
    body = <FileLines content={found.content} mark={mark}/>
  }

  return <>
    <div className="chat-file-preview-head">
      <div className="chat-file-preview-title">
        <h2>{basename(shown)}</h2>
        <Button type="button" className="icon-button" aria-label="关闭预览" title="关闭预览" onClick={onClose}><X size={18}/></Button>
      </div>
      <div className="chat-file-preview-path">
        <span className="chat-file-preview-path-text" data-tooltip={shown}><span>{shown.slice(0, slash + 1)}</span><span>{shown.slice(slash + 1)}</span></span>
        <ChatCopyButton label="复制路径" text={shown}/>
      </div>
      {found && <div className="chat-file-preview-meta">
        <span>{found.truncated ? `只显示前 1 MiB，共 ${formatSize(found.size)}` : formatSize(found.size)}</span>
        {markdown && <Segmented label="显示方式" className="console-segmented" value={current} options={VIEWS} onChange={setView}/>}
        {current === 'source' && <Form className="chat-file-preview-jump" onSubmit={jumpTo}>
          <input value={jump} onChange={(event) => setJump(event.target.value)} inputMode="numeric" enterKeyHint="go" autoComplete="off" aria-label="跳到行" placeholder="跳到行"/>
        </Form>}
      </div>}
    </div>
    {path !== origin && <p className="chat-file-preview-note" role="note">按会话目录 {cwd} 找不到 {fileRef.path}，打开的是对话里读写过的同名文件。</p>}
    {body}
  </>
}

export const FilePreview = memo(function FilePreview({ hostID, target, cwd, compact, knownPaths, onClose }: {
  hostID: string
  target: FilePreviewTarget
  cwd?: string
  compact: boolean
  knownPaths: () => string[]
  onClose: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const previous = useRef<HTMLElement | null>(null)
  // 每次点开都把焦点移进面板；关闭时还给最后点的那个引用。
  useLayoutEffect(() => {
    previous.current = opener()
    ref.current?.focus({ preventScroll: true })
  }, [target.seq])
  // 拖窄改成盖住对话时，焦点留在已经 inert 的对话里（或在 body 上）就收不到 Esc：挪进面板，关闭时还回去。
  useLayoutEffect(() => {
    if (!compact) return
    const active = document.activeElement
    if (active instanceof HTMLElement && active !== document.body) {
      if (!active.closest('[inert]')) return
      previous.current = active
    }
    ref.current?.focus({ preventScroll: true })
  }, [compact])
  useEffect(() => () => {
    // 焦点已经回到对话里（比如接着打字）时不抢。
    const active = document.activeElement
    if ((!active || active === document.body) && previous.current?.isConnected) previous.current.focus()
  }, [])
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
    // 拦下这次 Esc，状态栏就不拿它中断这一轮。
    event.preventDefault()
    onClose()
  }
  return <div ref={ref} className={compact ? 'chat-file-preview chat-file-preview-compact' : 'chat-file-preview'} role={compact ? 'dialog' : 'region'}
    aria-modal={compact || undefined} aria-label="文件预览" tabIndex={-1} onKeyDown={onKeyDown}>
    <FilePreviewBody key={target.seq} hostID={hostID} fileRef={target.ref} cwd={cwd} knownPaths={knownPaths} onClose={onClose}/>
  </div>
})
