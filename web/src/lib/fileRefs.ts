// 对话里的文件引用：整段行内代码或 markdown 链接的目标就是一个文件路径时，识别出来交给文件预览。
// 末段扩展名必须在白名单里且区分大小写，`pane.cwd`、`mu.Lock` 这类标识符和 `/clear` 这类命令不会命中。

import { describeToolUse } from './chat/toolDescriptor'
import type { ChatRecord } from './structuredChatTypes'

export type FileRef = {
  path: string
  /** `:12`、`:12-20` 引用的行，从 1 起；`:12:5` 的列号忽略。 */
  lines?: { start: number; end: number }
}

const EXTENSIONS = new Set([
  'md', 'ts', 'tsx', 'js', 'mjs', 'cjs', 'jsx', 'go', 'mod', 'sum', 'json', 'jsonl', 'yml', 'yaml', 'toml', 'py', 'sh', 'zsh', 'bash',
  'css', 'scss', 'html', 'txt', 'rs', 'swift', 'kt', 'java', 'sql', 'lock', 'conf', 'plist', 'service', 'env', 'ini', 'cfg', 'log',
  'csv', 'tsv', 'svg', 'xml', 'proto', 'gradle', 'rb', 'php', 'c', 'h', 'cc', 'cpp', 'hpp', 'vue',
])
const LINE_SUFFIX = /^(.+?)(?::([1-9]\d*)(?:-([1-9]\d*)|:\d+)?)?$/
const NOT_A_PATH = /[{}<>*?|;$`'"]|:\/\//
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/

/** 整段文字是一个文件路径（可带行号）时返回引用，否则返回 undefined。 */
export function parseFileRef(text: string): FileRef | undefined {
  if (CONTROL.test(text) || NOT_A_PATH.test(text)) return undefined
  const match = LINE_SUFFIX.exec(text)
  if (!match) return undefined
  const path = match[1]
  const home = path.startsWith('~')
  if (home && !path.startsWith('~/')) return undefined
  // 只有绝对路径和 `~/` 可以带空格（macOS 的 `Application Support`）。
  if (/\s/.test(path) && !home && !path.startsWith('/')) return undefined
  const name = path.slice(path.lastIndexOf('/') + 1)
  const dot = name.lastIndexOf('.')
  // 开头的点不算扩展名（同 Node 的 path.extname），单独提到的 `.md` 不当文件。
  if (dot <= 0 || !EXTENSIONS.has(name.slice(dot + 1))) return undefined
  if (!match[2]) return { path }
  const start = Number(match[2])
  return { path, lines: { start, end: Math.max(start, Number(match[3] ?? start)) } }
}

/** 发给主机读的路径：绝对路径和 `~/` 原样，相对路径按会话目录拼；没有会话目录时返回 undefined。 */
export function resolveFileRef(path: string, cwd?: string) {
  if (path.startsWith('/') || path.startsWith('~/')) return path
  if (!cwd?.startsWith('/')) return undefined
  return `${cwd.replace(/\/+$/, '')}/${path.replace(/^(\.\/)+/, '')}`
}

/** 相对路径在会话目录下找不到时，从本会话出现过的绝对路径里找以它结尾的。 */
export function suffixCandidates(relative: string, known: readonly string[]) {
  const suffix = `/${relative.replace(/^(\.\/)+/, '')}`
  return known.filter((path) => path.endsWith(suffix))
}

/** 已加载的文件类工具调用用过的绝对路径，按首次出现去重。 */
export function toolFilePaths(messages: readonly ChatRecord[]) {
  const paths = new Set<string>()
  for (const record of messages) {
    for (const block of record.blocks) {
      if (block.type !== 'tool-call') continue
      const tool = describeToolUse(block.name, block.input)
      if (tool.kind === 'file' && tool.filePath.startsWith('/')) paths.add(tool.filePath)
    }
  }
  return [...paths]
}

/** markdown 链接目标没有协议或是本机 `file:` 地址时返回其中的路径，其余返回 undefined。 */
export function linkFilePath(href: string) {
  let target: string
  try {
    // 渲染前链接目标已被百分号编码（中文、空格都会变），先还原。
    target = decodeURIComponent(href)
  } catch {
    return undefined
  }
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(target)
  if (!scheme) return target
  if (scheme[1].toLowerCase() !== 'file') return undefined
  const rest = target.slice(scheme[0].length)
  // `file:///x` 是本机路径；`file://host/x` 指向别的机器。
  if (rest.startsWith('//')) return rest.startsWith('///') ? rest.slice(2) : undefined
  return rest
}
