import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../lib/api'
import { navigate } from '../lib/navigation'
import { KeysPage } from './KeysPage'

vi.mock('../lib/api', () => ({ api: { sshKeys: vi.fn() } }))
afterEach(() => { vi.restoreAllMocks(); window.history.replaceState(null, '', '/') })

it('goes back to the host list that opened it instead of stacking another one', async () => {
  vi.mocked(api.sshKeys).mockResolvedValue({ keys: [] })
  const back = vi.spyOn(window.history, 'back').mockImplementation(() => {})
  window.history.replaceState(null, '', '/')
  navigate('/keys')
  render(<KeysPage/>)
  await screen.findByText('还没有密钥')
  const length = window.history.length
  fireEvent.click(screen.getByRole('button', { name: '返回主机' }))
  fireEvent.click(screen.getByRole('link', { name: 'herdrx' }))
  expect(back).toHaveBeenCalledTimes(2)
  expect(window.history.length).toBe(length)

  // 从地址栏直接打开时后面没有主机列表，换成主机列表。
  window.history.replaceState(null, '', '/keys')
  fireEvent.click(screen.getByRole('button', { name: '返回主机' }))
  expect(window.location.pathname).toBe('/')
  expect(window.history.length).toBe(length)
  expect(back).toHaveBeenCalledTimes(2)
})
