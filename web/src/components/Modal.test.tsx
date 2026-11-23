import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { expect, it, vi } from 'vitest'
import { Modal } from './Modal'

function Opener() {
  const [open, setOpen] = useState(false)
  return <>
    <button type="button" onClick={() => setOpen(true)}>打开设置</button>
    {open && <Modal title="设置" onClose={() => setOpen(false)}><p>内容</p></Modal>}
  </>
}

it('returns focus to the pressed button when the click did not focus it', async () => {
  render(<Opener/>)
  const opener = screen.getByRole('button', { name: '打开设置' })
  // WebKit 点按钮不给按钮焦点；fireEvent 同样不移动焦点。
  fireEvent.pointerDown(opener)
  fireEvent.click(opener)
  expect(opener).not.toHaveFocus()
  fireEvent.click(screen.getByRole('button', { name: '关闭' }))
  await waitFor(() => expect(opener).toHaveFocus())
})

it('keeps the close control disabled while busy unless allowed', () => {
  const onClose = vi.fn()
  const view = render(<Modal title="等待" busy onClose={onClose}><p>配对中</p></Modal>)
  expect(screen.getByRole('button', { name: '关闭' })).toBeDisabled()
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
  expect(onClose).not.toHaveBeenCalled()
  view.rerender(<Modal title="等待" busy allowCloseWhileBusy onClose={onClose}><p>配对中</p></Modal>)
  expect(screen.getByRole('button', { name: '关闭' })).toBeEnabled()
  fireEvent.click(screen.getByRole('button', { name: '关闭' }))
  expect(onClose).toHaveBeenCalledOnce()
})
