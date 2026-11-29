import { createContext } from 'react'
import type { FileRef } from '../../lib/fileRefs'

// 只有对话视图提供：计划卡片等别处渲染的正文里，文件路径照旧是普通代码。
export type FileRefHandler = {
  cwd?: string // 会话目录，拼相对路径用
  open: (ref: FileRef) => void
}

export const FileRefContext = createContext<FileRefHandler | null>(null)
