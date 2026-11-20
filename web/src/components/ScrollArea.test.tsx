import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ScrollArea } from './ScrollArea'

// jsdom 不排版：按类名给滚动区假的尺寸。
const size = { scrollHeight: 0, clientHeight: 0 }
const scrollBy = vi.fn()

beforeEach(() => {
  size.scrollHeight = 0
  size.clientHeight = 0
  vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) { return this.classList.contains('body') ? size.scrollHeight : 0 })
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) { return this.classList.contains('body') ? size.clientHeight : 0 })
  Object.defineProperty(Element.prototype, 'scrollBy', { configurable: true, value: scrollBy })
})

afterEach(() => {
  vi.restoreAllMocks()
  scrollBy.mockReset()
  delete (Element.prototype as { scrollBy?: unknown }).scrollBy
})

describe('ScrollArea', () => {
  it('says there is more below until the area is scrolled to the bottom', () => {
    size.scrollHeight = 600
    size.clientHeight = 200
    const { container } = render(<ScrollArea className="body"><p>内容</p></ScrollArea>)
    const body = container.querySelector('.body') as HTMLElement
    fireEvent.click(screen.getByRole('button', { name: '向下查看更多' }))
    expect(scrollBy).toHaveBeenCalledWith({ top: 160, behavior: 'smooth' })

    body.scrollTop = 400
    act(() => { body.dispatchEvent(new Event('scroll')) })
    expect(screen.queryByRole('button', { name: '向下查看更多' })).toBeNull()
  })

  it('stays quiet when everything fits', () => {
    size.scrollHeight = 200
    size.clientHeight = 200
    render(<ScrollArea className="body"><p>内容</p></ScrollArea>)
    expect(screen.queryByRole('button', { name: '向下查看更多' })).toBeNull()
  })
})
