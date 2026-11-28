import { memo, useContext, type ReactNode } from 'react'
import Markdown, { type Options } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkCjkFriendly from 'remark-cjk-friendly'
import { ExternalLink, FileText, ImageOff } from 'lucide-react'
import { codeLanguage, safeLinkHref } from '../../lib/structuredChatMarkdown'
import { linkFilePath, parseFileRef, resolveFileRef, type FileRef } from '../../lib/fileRefs'
import { basename } from '../../lib/chat/toolDescriptor'
import { rehypeWordFade, WORD_FADE_WINDOW_MS } from '../../lib/chat/wordFade'
import { ChatCodeBlock } from './ChatCodeBlock'
import { FileRefContext } from './FileRefContext'

// 助手正文渲染。三条硬约束：
//   1. 不开 rehype-raw：日志里的原始 HTML 不会被当作 HTML 解析或执行；
//   2. 链接只允许 http / https / mailto，一律新标签页打开并带 `noopener noreferrer`；
//      没有协议或 `file:` 的链接不生成 href，和整段是文件路径的行内代码一样，在对话视图里换成预览按钮；
//   3. 图片一律不加载，只渲染占位（日志里的 URL 可能指向内网或带凭据的地址）。
// remark-cjk-friendly 修正中文紧贴标点时 `**加粗**` 不生效的问题。

const REMARK_PLUGINS: Options['remarkPlugins'] = [remarkGfm, remarkCjkFriendly]

function nodeText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(nodeText).join('')
  const props = (node as { props?: { children?: ReactNode } }).props
  return props ? nodeText(props.children) : ''
}

function CodePre({ children }: { children?: ReactNode }) {
  const child = Array.isArray(children) ? children[0] : children
  const props = (child as { props?: { className?: string; children?: ReactNode } } | null)?.props
  return <ChatCodeBlock language={codeLanguage(props?.className)} text={nodeText(props?.children ?? child)}/>
}

/** 能在对话视图里打开预览的引用；相对路径要有会话目录才能拼。 */
function previewable(path: string | undefined, cwd?: string) {
  const ref = path === undefined ? undefined : parseFileRef(path)
  return ref && resolveFileRef(ref.path, cwd) !== undefined ? ref : undefined
}

function FileRefButton({ fileRef, open, children }: { fileRef: FileRef; open: (ref: FileRef) => void; children?: ReactNode }) {
  return <button type="button" className="chat-file-ref" aria-label={`预览 ${basename(fileRef.path)}`} onClick={() => open(fileRef)}>
    {children}<FileText size={11} aria-hidden="true"/>
  </button>
}

// 围栏代码块的 code 由 CodePre 取文本另行渲染，这里只会渲染行内代码。
function InlineCode({ className, children }: { className?: string; children?: ReactNode }) {
  const files = useContext(FileRefContext)
  const code = <code className={className}>{children}</code>
  const ref = files ? previewable(nodeText(children), files.cwd) : undefined
  return files && ref ? <FileRefButton fileRef={ref} open={files.open}>{code}</FileRefButton> : code
}

function ChatLink({ href, children }: { href?: string; children?: ReactNode }) {
  const files = useContext(FileRefContext)
  // 链接文字里的路径不再单独成按钮，按钮和链接不能嵌套。
  const text = <FileRefContext.Provider value={null}>{children}</FileRefContext.Provider>
  const safe = safeLinkHref(href)
  if (safe) return <a href={safe} target="_blank" rel="noopener noreferrer">{text}<ExternalLink size={11} aria-hidden="true"/></a>
  // urlTransform 只给没有协议或 `file:` 的目标留下 href，空的是被拦下的协议。
  if (!href) return <span className="chat-link-blocked" data-tooltip="已阻止不安全的链接协议">{text}</span>
  const ref = files ? previewable(linkFilePath(href), files.cwd) : undefined
  if (files && ref) return <FileRefButton fileRef={ref} open={files.open}>{text}</FileRefButton>
  return <span className="chat-link-blocked" data-tooltip="不是网页链接">{text}</span>
}

const COMPONENTS: Options['components'] = {
  pre: CodePre,
  code: InlineCode,
  a: ChatLink,
  img: ({ alt }) => <span className="chat-media-omitted" role="note"><ImageOff size={12} aria-hidden="true"/>{alt ? `图片已省略：${alt}` : '图片已省略'}</span>,
  table: ({ children }) => <div className="chat-table-wrap"><table>{children}</table></div>,
}

function reducedMotion() {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/**
 * `fadeFrom` 是这段正文到达页面的时刻（`performance.now()`）。只有加载之后新到的正文才带它，
 * 历史记录不播淡入；减弱动效时也不播。
 */
export const ChatMarkdown = memo(function ChatMarkdown({ text, fadeFrom }: { text: string; fadeFrom?: number }) {
  const elapsedMs = fadeFrom === undefined ? Infinity : performance.now() - fadeFrom
  const fade = elapsedMs < WORD_FADE_WINDOW_MS && !reducedMotion()
  return <div className="chat-markdown">
    <Markdown
      remarkPlugins={REMARK_PLUGINS}
      rehypePlugins={fade ? [[rehypeWordFade, { elapsedMs }]] : undefined}
      urlTransform={(url, key) => safeLinkHref(url) ?? (key === 'href' && linkFilePath(url) !== undefined ? url : '')}
      components={COMPONENTS}
    >{text}</Markdown>
  </div>
})
