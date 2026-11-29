import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api, APIError } from '../../lib/api'
import type { FileRef } from '../../lib/fileRefs'
import type { FileContent } from '../../types'
import { FilePreview, useFilePreview } from './FilePreview'

const found = (path: string, content: string, extra: Partial<FileContent> = {}): FileContent => ({ supported: true, path, size: content.length, content, ...extra })
const failed = (path: string, extra: Partial<FileContent>): FileContent => ({ supported: true, path, size: 0, content: '', ...extra })

/** 按路径回文件；没列出的路径一律「不存在」。 */
function host(files: Record<string, FileContent | Error>) {
  return vi.spyOn(api, 'previewFile').mockImplementation(async (_hostID, path) => {
    const file = files[path]
    if (file instanceof Error) throw file
    return file ?? failed(path, { error: 'not_found' })
  })
}

function show(ref: FileRef, { cwd = '/srv/proj', compact = false, known = [] as string[] } = {}) {
  const onClose = vi.fn()
  const knownPaths = () => known
  const view = render(<FilePreview hostID="host" target={{ ref, seq: 1 }} cwd={cwd} compact={compact} knownPaths={knownPaths} onClose={onClose}/>)
  return { ...view, onClose, panel: screen.getByRole(compact ? 'dialog' : 'region', { name: '文件预览' }) }
}

const marked = () => Array.from(document.querySelectorAll('.chat-file-line[data-mark] .chat-file-line-num'), (cell) => Number(cell.textContent))
const lines = (count: number, row: (line: number) => string) => Array.from({ length: count }, (_, index) => row(index + 1)).join('\n')
// 等返回真正退到上一条记录，免得排队中的 popstate 落到下一个用例里。
const settled = () => waitFor(() => expect((window.history.state as { filePreview?: string } | null)?.filePreview).toBeUndefined())

afterEach(() => {
  vi.restoreAllMocks()
  window.history.replaceState(null, '', '/')
})

describe('FilePreview', () => {
  it('renders Markdown without loading its images and switches to the source', async () => {
    const read = host({ '/srv/proj/docs/a.md': found('/srv/proj/docs/a.md', '# 说明\n\n正文第一段\n\n![架构图](https://example.com/x.png)\n', { size: 2048 }) })
    const { panel } = show({ path: 'docs/a.md' })
    expect(panel).toHaveFocus()
    expect(await within(panel).findByRole('heading', { name: '说明' })).toBeVisible()
    expect(read).toHaveBeenCalledWith('host', '/srv/proj/docs/a.md', expect.objectContaining({ signal: expect.any(AbortSignal) }))
    expect(within(panel).getByRole('heading', { name: 'a.md' })).toBeVisible()
    expect(panel.querySelector('.chat-file-preview-path-text')).toHaveTextContent('/srv/proj/docs/a.md')
    expect(within(panel).getByRole('button', { name: '复制路径' })).toBeVisible()
    expect(within(panel).getByText('2.0 KiB')).toBeVisible()
    expect(panel.querySelector('img')).toBeNull()
    expect(within(panel).getByText('图片已省略：架构图')).toBeVisible()
    expect(within(panel).getByRole('radio', { name: '渲染' })).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(within(panel).getByRole('radio', { name: '源码' }))
    const source = within(panel).getByLabelText('文件内容')
    expect(source).toHaveClass('chat-file-lines')
    expect(source).toHaveTextContent('# 说明')
    expect(within(panel).getByRole('textbox', { name: '跳到行' })).toBeVisible()
  })

  it('opens a line reference in the source, highlights the lines and jumps to others', async () => {
    host({ '/srv/proj/docs/a.md': found('/srv/proj/docs/a.md', lines(40, (line) => `第 ${line} 行`)) })
    const { panel } = show({ path: '/srv/proj/docs/a.md', lines: { start: 12, end: 20 } })
    await within(panel).findByText('第 12 行')
    expect(within(panel).getByRole('radio', { name: '源码' })).toHaveAttribute('aria-checked', 'true')
    expect(marked()).toEqual([12, 13, 14, 15, 16, 17, 18, 19, 20])
    const jump = within(panel).getByRole('textbox', { name: '跳到行' })
    const form = jump.closest('form')!
    // 走自绘校验的 Form：不弹浏览器的校验气泡，提交不刷新页面。
    expect(form.noValidate).toBe(true)
    const go = (value: string) => {
      fireEvent.change(jump, { target: { value } })
      expect(fireEvent.submit(form)).toBe(false)
    }
    go('30-32')
    expect(marked()).toEqual([30, 31, 32])
    go(' 7 ')
    expect(marked()).toEqual([7])
    // 认不出的输入不动当前的高亮。
    go('0-3')
    expect(marked()).toEqual([7])
  })

  it('mounts only the rows around the referenced line of a long file', async () => {
    host({ '/srv/proj/big.txt': found('/srv/proj/big.txt', lines(5000, (line) => `row ${line}`)) })
    const { panel } = show({ path: '/srv/proj/big.txt', lines: { start: 3000, end: 3000 } })
    await within(panel).findByText('row 3000')
    const source = within(panel).getByLabelText('文件内容')
    expect(source).toHaveAttribute('data-virtual', 'true')
    expect(marked()).toEqual([3000])
    expect(within(panel).queryByText('row 1')).toBeNull()
    expect(source.querySelectorAll('.chat-file-line').length).toBeLessThan(200)
    expect(within(panel).queryByRole('radiogroup', { name: '显示方式' })).toBeNull()
  })

  it('notes a truncated file and opens a large Markdown file in the source', async () => {
    host({ '/srv/proj/huge.md': found('/srv/proj/huge.md', '# 很长\n', { size: 3 * 1024 * 1024, truncated: true }) })
    const { panel } = show({ path: '/srv/proj/huge.md' })
    expect(await within(panel).findByText('只显示前 1 MiB，共 3.0 MiB')).toBeVisible()
    expect(within(panel).getByRole('radio', { name: '源码' })).toHaveAttribute('aria-checked', 'true')
  })

  it('says so when the file is empty', async () => {
    host({ '/srv/proj/empty.txt': found('/srv/proj/empty.txt', '') })
    const { panel } = show({ path: '/srv/proj/empty.txt' })
    expect(await within(panel).findByText('这是一个空文件。')).toBeVisible()
    expect(within(panel).getByText('0 B')).toBeVisible()
  })

  const problems: Array<{ result: Partial<FileContent>; message: string; retry: boolean }> = [
    { result: { supported: false, reason: 'unsupported_agent' }, message: '这台主机的受控端版本较旧，打不开文件预览；在远程主机执行 herdrx update 升级受控端后即可预览。', retry: false },
    { result: { supported: false, reason: 'revoked' }, message: '这台主机的受控端已不再接受当前连接（授权被撤销、已重新配对或配对未完成），请到主机页重新接入。', retry: false },
    { result: { supported: false, reason: 'python_unavailable' }, message: '远程主机上没有 python3，读不了文件。', retry: false },
    { result: { supported: false, reason: 'timeout' }, message: '读取超时，请稍后重试。', retry: true },
    { result: { supported: false, reason: 'read_failed' }, message: '读取失败，请稍后重试。', retry: true },
    { result: { error: 'bad_request' }, message: '路径须以 / 或 ~/ 开头。', retry: false },
    { result: { error: 'home_unavailable' }, message: '远程主机上取不到主目录，请让 Claude 给出以 / 开头的完整路径。', retry: false },
    { result: { error: 'not_found' }, message: '这个文件不存在，可能已移动或删除。', retry: false },
    { result: { error: 'not_file' }, message: '这是目录或特殊文件，不能预览。', retry: false },
    { result: { error: 'denied' }, message: '远程主机上没有读取这个文件的权限。', retry: false },
    { result: { error: 'binary' }, message: '这不是 UTF-8 文本文件，不能预览。', retry: false },
    { result: { error: 'read_failed' }, message: '读取这个文件失败，请稍后重试。', retry: true },
  ]
  it.each(problems)('explains $result', async ({ result, message, retry }) => {
    const read = host({ '/srv/proj/a.py': failed('/srv/proj/a.py', result) })
    const { panel } = show({ path: '/srv/proj/a.py' })
    expect(await within(panel).findByRole('alert')).toHaveTextContent(message)
    expect(within(panel).getByRole('heading', { name: 'a.py' })).toBeVisible()
    const button = within(panel).queryByRole('button', { name: '重试' })
    expect(button !== null).toBe(retry)
    if (!button) return
    read.mockResolvedValueOnce(found('/srv/proj/a.py', 'print(1)\n'))
    fireEvent.click(button)
    expect(await within(panel).findByText('print(1)')).toBeVisible()
    expect(read).toHaveBeenCalledTimes(2)
  })

  it.each([
    { failure: new TypeError('Failed to fetch'), message: '读取失败：Failed to fetch', retry: true },
    { failure: new APIError(502, 'host_unavailable', '无法连接主机'), message: '读取失败：无法连接主机', retry: true },
    { failure: new APIError(404, 'not_found', '主机不存在'), message: '读取失败：主机不存在', retry: false },
  ])('offers a retry only when the request may get through next time: $message', async ({ failure, message, retry }) => {
    host({ '/srv/proj/a.py': failure })
    const { panel } = show({ path: '/srv/proj/a.py' })
    expect(await within(panel).findByRole('alert')).toHaveTextContent(message)
    expect(within(panel).queryByRole('button', { name: '重试' }) !== null).toBe(retry)
  })

  it('opens the one file the conversation touched under that name when the session directory lacks it', async () => {
    const read = host({ '/srv/app/docs/a.md': found('/srv/app/docs/a.md', '另一个目录里的说明\n') })
    const { panel } = show({ path: 'docs/a.md' }, { known: ['/srv/app/docs/a.md', '/srv/app/docs/b.md', '/srv/xdocs/a.md'] })
    expect(await within(panel).findByText('另一个目录里的说明')).toBeVisible()
    expect(read.mock.calls.map(([, path]) => path)).toEqual(['/srv/proj/docs/a.md', '/srv/app/docs/a.md'])
    expect(within(panel).getByRole('note')).toHaveTextContent('按会话目录 /srv/proj 找不到 docs/a.md，打开的是对话里读写过的同名文件。')
    expect(panel.querySelector('.chat-file-preview-path-text')).toHaveTextContent('/srv/app/docs/a.md')
  })

  it('lists the files the conversation touched under that name and opens the one picked', async () => {
    const read = host({ '/srv/lib/docs/a.md': found('/srv/lib/docs/a.md', '库里的说明\n') })
    const { panel } = show({ path: 'docs/a.md' }, { known: ['/srv/app/docs/a.md', '/srv/lib/docs/a.md'] })
    expect(await within(panel).findByRole('alert')).toHaveTextContent('按会话目录 /srv/proj 找不到 docs/a.md，对话里读写过这几个同名文件：')
    expect(within(panel).getByRole('button', { name: '/srv/app/docs/a.md' })).toBeVisible()
    fireEvent.click(within(panel).getByRole('button', { name: '/srv/lib/docs/a.md' }))
    expect(await within(panel).findByText('库里的说明')).toBeVisible()
    expect(read).toHaveBeenLastCalledWith('host', '/srv/lib/docs/a.md', expect.anything())
    expect(within(panel).getByRole('note')).toHaveTextContent('打开的是对话里读写过的同名文件')
  })

  it('asks for the full path when nothing the conversation touched matches', async () => {
    host({})
    const { panel } = show({ path: 'docs/a.md' }, { known: ['/srv/app/docs/b.md', '/srv/xdocs/a.md'] })
    expect(await within(panel).findByRole('alert')).toHaveTextContent('按会话目录 /srv/proj 找不到 docs/a.md，可以让 Claude 给出完整路径。')
    expect(within(panel).queryByRole('button', { name: '重试' })).toBeNull()
  })

  it('needs the session directory for a relative path', () => {
    const read = host({})
    const { panel } = show({ path: 'docs/a.md' }, { cwd: '' })
    expect(within(panel).getByRole('alert')).toHaveTextContent('相对路径需要会话目录，请让 Claude 给出完整路径。')
    expect(read).not.toHaveBeenCalled()
  })

  it('closes with its button and with Esc, leaving Esc alone while an input method is composing', async () => {
    host({ '/srv/proj/a.py': found('/srv/proj/a.py', 'print(1)\n') })
    const { panel, onClose } = show({ path: '/srv/proj/a.py' })
    await within(panel).findByText('print(1)')
    fireEvent.keyDown(within(panel).getByRole('textbox', { name: '跳到行' }), { key: 'Escape', isComposing: true })
    expect(onClose).not.toHaveBeenCalled()
    // 拦下的 Esc 不再让状态栏拿去中断这一轮。
    expect(fireEvent.keyDown(within(panel).getByLabelText('文件内容'), { key: 'Escape' })).toBe(false)
    expect(onClose).toHaveBeenCalledTimes(1)
    fireEvent.click(within(panel).getByRole('button', { name: '关闭预览' }))
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('is a modal dialog on a phone', () => {
    host({})
    const { panel } = show({ path: '/srv/proj/a.py' }, { compact: true })
    expect(panel).toHaveAttribute('aria-modal', 'true')
    expect(panel).toHaveFocus()
  })

  it('hands focus back to the reference it was opened from, unless focus has moved on', () => {
    host({})
    const reference = document.body.appendChild(document.createElement('button'))
    const composer = document.body.appendChild(document.createElement('textarea'))
    try {
      reference.focus()
      const first = show({ path: '/srv/proj/a.py' })
      expect(first.panel).toHaveFocus()
      first.unmount()
      expect(reference).toHaveFocus()
      const second = show({ path: '/srv/proj/a.py' })
      composer.focus()
      second.unmount()
      expect(composer).toHaveFocus()
    } finally {
      reference.remove()
      composer.remove()
    }
  })
})

describe('useFilePreview', () => {
  it('pushes one history entry however many files are opened, and Back closes it', async () => {
    const push = vi.spyOn(window.history, 'pushState')
    const { result } = renderHook(() => useFilePreview())
    act(() => result.current.open({ path: '/srv/a.md' }))
    act(() => result.current.open({ path: '/srv/b.md', lines: { start: 3, end: 3 } }))
    expect(push).toHaveBeenCalledTimes(1)
    expect(result.current.target).toEqual({ ref: { path: '/srv/b.md', lines: { start: 3, end: 3 } }, seq: 2 })
    act(() => window.history.back())
    await waitFor(() => expect(result.current.target).toBeNull())
  })

  it('backs out its entry once when closed twice', async () => {
    const back = vi.spyOn(window.history, 'back')
    const { result } = renderHook(() => useFilePreview())
    act(() => result.current.open({ path: '/srv/a.md' }))
    act(() => {
      result.current.close()
      result.current.close()
    })
    expect(back).toHaveBeenCalledTimes(1)
    await settled()
    expect(result.current.target).toBeNull()
  })

  it('stays open through a replace that keeps its entry and closes on any other popstate', () => {
    const { result } = renderHook(() => useFilePreview())
    act(() => result.current.open({ path: '/srv/a.md' }))
    // replace 式的应用内跳转带着原来的 state 发 popstate。
    act(() => {
      window.history.replaceState(window.history.state, '', '/h/h1?pane=w1%3Ap2')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(result.current.target).not.toBeNull()
    act(() => {
      window.history.replaceState(null, '', '/h/h1')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(result.current.target).toBeNull()
  })

  it('backs out its entry when unmounted, unless the address was replaced since', async () => {
    const back = vi.spyOn(window.history, 'back')
    const first = renderHook(() => useFilePreview())
    act(() => first.result.current.open({ path: '/srv/a.md' }))
    first.unmount()
    expect(back).toHaveBeenCalledTimes(1)
    await settled()
    const second = renderHook(() => useFilePreview())
    act(() => second.result.current.open({ path: '/srv/a.md' }))
    window.history.replaceState(window.history.state, '', '/h/h2')
    second.unmount()
    expect(back).toHaveBeenCalledTimes(1)
  })
})
