// 文件预览的源码视图：带行号、不换行，引用的行加底色。超过 1000 行时照 DiffView 只挂载可见范围内的行
// （行高固定）；普通大小的文件全部挂载，浏览器的页内查找照样能用。

import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { FileRef } from '../../lib/fileRefs'

const ROW_HEIGHT = 20
const OVERSCAN = 24
const VIRTUALIZE_ROWS = 1000
const DEFAULT_VIEWPORT_ROWS = 60 // 量不出高度时（jsdom）按这么多行挂载

// 等宽字体下占几列：制表符最多 4 列，中日韩等全角字符 2 列。
function columns(text: string) {
  let width = 0
  for (const char of text) width += char === '\t' ? 4 : (char.codePointAt(0) ?? 0) >= 0x2e80 ? 2 : 1
  return width
}

/** `mark` 换成新的对象就重新滚过去，跳到同一段也一样。 */
export const FileLines = memo(function FileLines({ content, mark }: { content: string; mark?: FileRef['lines'] }) {
  const ref = useRef<HTMLDivElement>(null)
  const rows = useMemo(() => {
    const lines = content.split(/\r?\n/)
    // 末尾的换行不另起一行。
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
    return lines
  }, [content])
  const gutter = String(rows.length).length
  // 虚拟化时按最长的一行预留宽度，横向滚动范围不随挂载的行变化。
  const width = useMemo(() => rows.reduce((longest, row) => Math.max(longest, columns(row)), 0) + gutter + 6, [rows, gutter])
  const virtual = rows.length > VIRTUALIZE_ROWS
  const [firstRow, setFirstRow] = useState(0)
  const [viewportRows, setViewportRows] = useState(DEFAULT_VIEWPORT_ROWS)

  useLayoutEffect(() => {
    const element = ref.current
    if (!element || !virtual) return
    const measure = () => { if (element.clientHeight > 0) setViewportRows(Math.ceil(element.clientHeight / ROW_HEIGHT)) }
    measure()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    observer?.observe(element)
    return () => observer?.disconnect()
  }, [virtual])

  // 引用的第一行放在视口三分之一处；整段都超出文件末尾时停在末尾。
  useLayoutEffect(() => {
    const element = ref.current
    if (!element || !mark) return
    element.scrollTop = mark.start > rows.length ? element.scrollHeight : Math.max(0, (mark.start - 1) * ROW_HEIGHT - element.clientHeight / 3)
    // 不等 scroll 事件，先把目标附近的行挂上。
    if (virtual) setFirstRow(Math.floor(element.scrollTop / ROW_HEIGHT))
  }, [mark, rows, virtual])

  const start = virtual ? Math.max(0, firstRow - OVERSCAN) : 0
  const end = virtual ? Math.min(rows.length, firstRow + viewportRows + OVERSCAN) : rows.length
  return <div className="chat-file-lines" ref={ref} data-virtual={virtual || undefined} tabIndex={0} aria-label="文件内容"
    onScroll={virtual ? (event) => setFirstRow(Math.floor(event.currentTarget.scrollTop / ROW_HEIGHT)) : undefined}>
    <div className="chat-file-lines-body" style={{ minWidth: `max(100%, ${width}ch)` }}>
      {start > 0 && <div style={{ height: start * ROW_HEIGHT }} aria-hidden="true"/>}
      {rows.slice(start, end).map((row, index) => {
        const line = start + index + 1
        return <div key={line} className="chat-file-line" data-mark={(mark && line >= mark.start && line <= mark.end) || undefined}>
          <span className="chat-file-line-num" style={{ minWidth: `${gutter + 2}ch` }}>{line}</span>
          <span className="chat-file-line-text">{row}</span>
        </div>
      })}
      {end < rows.length && <div style={{ height: (rows.length - end) * ROW_HEIGHT }} aria-hidden="true"/>}
    </div>
  </div>
})
