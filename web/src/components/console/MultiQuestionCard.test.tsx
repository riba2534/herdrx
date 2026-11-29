// 作答接口的字段就叫 then（值是字符串），断言请求体时要写它。
/* eslint-disable unicorn/no-thenable */
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { APIError, api } from '../../lib/api'
import { EMPTY_CONSOLE_LIVE } from '../../lib/console/useConsoleLive'
import { INTERACTION_POLL_MS, RECEIPT_TIMEOUT_MS } from '../../lib/console/useDialogSession'
import type { ChatRecord } from '../../lib/structuredChatTypes'
import type { Pane, PaneDialog } from '../../types'
import type { OpenTerminal } from './cardParts'
import { InteractionPanel } from './InteractionPanel'

const checks = { header: '检查项', multiSelect: true, question: '提交前要跑哪些检查？', options: [{ label: '类型检查', description: '运行 tsc' }, { label: '单元测试', description: '运行 vitest' }, { label: '代码格式', description: '运行格式化检查' }] }
const docs = { header: '文档', multiSelect: false, question: '要不要更新文档？', options: [{ label: '要', description: '一起改' }, { label: '不要', description: '以后再说' }] }
const ask = (callID: string, questions: unknown[] = [checks]): ChatRecord[] => [{ id: `r-${callID}`, role: 'assistant', blocks: [{ type: 'tool-call', call_id: callID, name: 'AskUserQuestion', input: { questions } }] }]
const pane = { pane_id: 'p1', workspace_id: 'w1', tab_id: 't1', terminal_id: 'term1', agent: 'claude', agent_status: 'blocked', focused: true, revision: 1 } as Pane

const options = (labels: string[]) => labels.map((label, index) => ({ index: index + 1, label, selected: index === 0 }))
// 读屏接口给出的多选页：勾选、自由项的字和动作行单独返回，指纹不随它们变。
const page = (patch: Partial<PaneDialog> = {}): PaneDialog => ({
  fingerprint: 'fp-multi', kind: 'question', title: '提交前要跑哪些检查？', lines: ['☐ 检查项'],
  options: options(['类型检查', '单元测试', '代码格式', patch.free_text || 'Type something', 'Chat about this']),
  free_index: 4, chat_index: 5, multiple: true, checked: [], free_text: '', action: { label: 'Submit', selected: false }, ...patch,
})
const review: PaneDialog = { fingerprint: 'fp-review', kind: 'review', title: 'Ready to submit your answers?', lines: ['Review your answers', '● 提交前要跑哪些检查？', '→ 类型检查'], options: options(['Submit answers', 'Cancel']) }

let shown: PaneDialog | null = null
let read: MockInstance<typeof api.paneDialog>
let answer: MockInstance<typeof api.answerPaneDialog>
let multi: MockInstance<typeof api.answerPaneMultiDialog>

const settle = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const box = (name: RegExp | string) => screen.getByRole('checkbox', { name })
const freeInput = () => screen.getByRole('textbox', { name: '自己填写答案' })

// 收起状态和草稿按交互记在模块里：每个用例用自己的调用编号。
function mount(callID: string, props: { questions?: unknown[]; openTerminal?: OpenTerminal } = {}) {
  return render(<InteractionPanel hostID="host" pane={pane} records={ask(callID, props.questions)} live={EMPTY_CONSOLE_LIVE} onActiveChange={vi.fn()} openTerminal={props.openTerminal}/>)
}

beforeEach(() => {
  vi.useFakeTimers()
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
  shown = null
  read = vi.spyOn(api, 'paneDialog').mockImplementation(async () => ({ dialog: shown, looks_like_dialog: Boolean(shown) }))
  answer = vi.spyOn(api, 'answerPaneDialog').mockResolvedValue({ ok: true })
  multi = vi.spyOn(api, 'answerPaneMultiDialog').mockResolvedValue({ ok: true })
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('MultiQuestionCard', () => {
  it('ticks in a local draft and presses everything at once', async () => {
    shown = page({ checked: [2] })
    mount('m-draft')
    await settle()
    const card = screen.getByRole('group', { name: 'Claude 在问：提交前要跑哪些检查？' })
    expect(card).toHaveTextContent('可多选')
    expect(card).toHaveTextContent('运行 tsc')
    expect(box(/^单元测试/)).toBeChecked()
    expect(screen.getByRole('button', { name: '去确认' })).toBeEnabled()

    fireEvent.click(box(/^类型检查/))
    fireEvent.click(box(/^单元测试/))
    // 数字不是快捷键：在卡片里分不清是勾选还是作答。
    fireEvent.keyDown(window, { key: '3' })
    await settle(INTERACTION_POLL_MS)
    expect(multi).not.toHaveBeenCalled()
    expect(answer).not.toHaveBeenCalled()
    expect(box(/^类型检查/)).toBeChecked()
    expect(box(/^单元测试/)).not.toBeChecked()

    fireEvent.click(screen.getByRole('button', { name: '去确认' }))
    await settle()
    expect(multi).toHaveBeenCalledWith('host', 'p1', { fingerprint: 'fp-multi', base: { checked: [2], free_text: '' }, checked: [1], free_text: '', then: 'advance' })
    expect(screen.getByRole('status')).toHaveTextContent('已作答，正在确认终端…')
    // 确认期间显示按成的样子，不回到作答前的读屏。
    expect(box(/^类型检查/)).toBeChecked()
    expect(box(/^类型检查/)).toBeDisabled()
    expect(box(/^单元测试/)).not.toBeChecked()

    shown = review
    await settle(INTERACTION_POLL_MS)
    expect(screen.getByRole('group', { name: '确认你的回答' })).toBeInTheDocument()
    expect(multi).toHaveBeenCalledTimes(1)
  })

  it('names the button after the action row and says when nothing is picked', async () => {
    shown = page({ action: { label: 'Next', selected: false } })
    mount('m-next', { questions: [checks, docs] })
    await settle()
    expect(screen.getByText('第 1/2 题')).toBeInTheDocument()
    expect(screen.getByText('这题还没选')).toBeInTheDocument()
    fireEvent.click(box(/^代码格式/))
    expect(screen.queryByText('这题还没选')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '下一题' }))
    await settle()
    expect(multi).toHaveBeenCalledWith('host', 'p1', expect.objectContaining({ checked: [3], then: 'advance' }))
  })

  it('counts the free item only when it has text, and sends the text trimmed', async () => {
    shown = page()
    mount('m-free')
    await settle()
    expect(box('勾选自己填写答案')).not.toBeChecked()
    fireEvent.change(freeInput(), { target: { value: '   ' } })
    expect(box('勾选自己填写答案')).not.toBeChecked()
    fireEvent.change(freeInput(), { target: { value: '  另外跑一遍 lint 和 e2e  ' } })
    expect(box('勾选自己填写答案')).toBeChecked()
    // 取消勾选就清掉字；勾上空的自由项只是把光标放进输入框。
    fireEvent.click(box('勾选自己填写答案'))
    expect(freeInput()).toHaveValue('')
    fireEvent.click(box('勾选自己填写答案'))
    expect(box('勾选自己填写答案')).not.toBeChecked()
    expect(freeInput()).toHaveFocus()

    fireEvent.change(freeInput(), { target: { value: ' 另外跑一遍 lint 和 e2e ' } })
    fireEvent.click(box(/^类型检查/))
    fireEvent.click(screen.getByRole('button', { name: '去确认' }))
    await settle()
    expect(multi).toHaveBeenCalledWith('host', 'p1', expect.objectContaining({ base: { checked: [], free_text: '' }, checked: [1, 4], free_text: '另外跑一遍 lint 和 e2e' }))
  })

  it('only ticks or unticks text already typed in the terminal', async () => {
    shown = page({ checked: [1, 4], free_text: '再跑一遍冒烟' })
    mount('m-existing')
    await settle()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(box(/^再跑一遍冒烟/)).toBeChecked()
    expect(screen.getByText('要改这段文字请到终端里改')).toBeInTheDocument()
    fireEvent.click(box(/^再跑一遍冒烟/))
    fireEvent.click(screen.getByRole('button', { name: '去确认' }))
    await settle()
    expect(multi).toHaveBeenCalledWith('host', 'p1', expect.objectContaining({ base: { checked: [1, 4], free_text: '再跑一遍冒烟' }, checked: [1], free_text: '再跑一遍冒烟' }))
  })

  it('shows a ticked free item without text as unticked', async () => {
    // 服务端读屏时就把没有字的自由项当成没勾：checked 里没有它。
    shown = page({ checked: [2] })
    mount('m-empty-free')
    await settle()
    expect(box('勾选自己填写答案')).not.toBeChecked()
    expect(freeInput()).toHaveValue('')
  })

  it('resets the draft from the terminal when the ticks there change', async () => {
    shown = page()
    mount('m-refresh')
    await settle()
    fireEvent.click(box(/^类型检查/))
    fireEvent.change(freeInput(), { target: { value: '草稿里的字' } })
    shown = page({ checked: [3] })
    await settle(INTERACTION_POLL_MS)
    expect(box(/^类型检查/)).not.toBeChecked()
    expect(box(/^代码格式/)).toBeChecked()
    expect(freeInput()).toHaveValue('')
    expect(screen.getByText('终端里的勾选有变化，卡片已按终端刷新')).toBeInTheDocument()
    fireEvent.click(box(/^单元测试/))
    expect(screen.queryByText('终端里的勾选有变化，卡片已按终端刷新')).toBeNull()
  })

  it('keeps the draft while the card is folded', async () => {
    shown = page()
    mount('m-fold')
    await settle()
    fireEvent.click(box(/^单元测试/))
    fireEvent.click(screen.getByRole('button', { name: '收起卡片' }))
    await settle(INTERACTION_POLL_MS)
    fireEvent.click(screen.getByRole('button', { name: /^展开卡片/ }))
    expect(box(/^单元测试/)).toBeChecked()
  })

  it('shows what the server says when the terminal changed before any key', async () => {
    shown = page()
    mount('m-changed')
    await settle()
    fireEvent.click(box(/^类型检查/))
    multi.mockImplementationOnce(async () => {
      shown = page({ checked: [2] })
      throw new APIError(409, 'dialog_changed', '终端里的勾选或文字变了，这次什么都没有按。卡片已按终端刷新，请核对后重新提交')
    })
    fireEvent.click(screen.getByRole('button', { name: '去确认' }))
    await settle()
    expect(screen.getByRole('status')).toHaveTextContent('终端里的勾选或文字变了，这次什么都没有按')
    expect(box(/^类型检查/)).not.toBeChecked()
    expect(box(/^单元测试/)).toBeChecked()
    expect(screen.queryByText('终端里的勾选有变化，卡片已按终端刷新')).toBeNull()
    expect(screen.getByRole('button', { name: '去确认' })).toBeEnabled()
  })

  it('stops at a half-done answer, points to the terminal and never presses again', async () => {
    const onOpen = vi.fn()
    shown = page()
    mount('m-partial', { openTerminal: { label: '打开终端', onOpen } })
    await settle()
    fireEvent.click(box(/^类型检查/))
    fireEvent.click(box(/^单元测试/))
    multi.mockImplementationOnce(async () => {
      shown = page({ checked: [1, 3] })
      throw new APIError(409, 'answer_partial', '已经确认按好的：勾选 1。勾选 2 之后终端画面和预期不一致，剩下的没有按。请打开终端查看后接着处理')
    })
    fireEvent.click(screen.getByRole('button', { name: '去确认' }))
    await settle()
    expect(screen.getByRole('status')).toHaveTextContent('已经确认按好的：勾选 1')
    expect(box(/^代码格式/)).toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: '打开终端' }))
    expect(onOpen).toHaveBeenCalledTimes(1)
    await settle(INTERACTION_POLL_MS * 3)
    expect(multi).toHaveBeenCalledTimes(1)
  })

  it('treats a lost response and an unconfirmed page as uncertain', async () => {
    const onOpen = vi.fn()
    shown = page()
    mount('m-unknown', { openTerminal: { label: '打开终端', onOpen } })
    await settle()
    multi.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    fireEvent.click(screen.getByRole('button', { name: '去确认' }))
    await settle()
    expect(screen.getByRole('status')).toHaveTextContent('没有收到服务端的回应，请查看终端后再决定')
    expect(screen.getByRole('button', { name: '打开终端' })).toBeInTheDocument()

    // 按完了画面却一直没翻页：超时后同样让用户去终端看，不重按。
    fireEvent.click(screen.getByRole('button', { name: '去确认' }))
    await settle()
    expect(screen.queryByRole('button', { name: '打开终端' })).toBeNull()
    await settle(RECEIPT_TIMEOUT_MS)
    expect(screen.getByRole('status')).toHaveTextContent('没有确认到结果，请查看终端后再决定')
    expect(screen.getByRole('button', { name: '打开终端' })).toBeInTheDocument()
    expect(multi).toHaveBeenCalledTimes(2)
  })

  it('leaves for the chat without submitting the draft', async () => {
    shown = page({ checked: [2] })
    mount('m-chat')
    await settle()
    fireEvent.click(box(/^类型检查/))
    fireEvent.click(screen.getByRole('button', { name: /不选，直接和 Claude 聊/ }))
    await settle()
    expect(multi).toHaveBeenCalledWith('host', 'p1', { fingerprint: 'fp-multi', base: { checked: [2], free_text: '' }, checked: [2], free_text: '', then: 'chat' })
    expect(read).toHaveBeenCalled()
  })
})
