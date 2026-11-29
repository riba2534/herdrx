import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../lib/api'
import { RelayConnectCommand } from './RelayConnectCommand'

vi.mock('../lib/api', () => ({ api: { cliRelease: vi.fn(), relayOffer: vi.fn() } }))
afterEach(() => vi.resetAllMocks())

const valid = { available: true, workbench: 'https://workbench.example.com', token: 'a'.repeat(43), expires_at: new Date(Date.now() + 1_200_000).toISOString() }
const plain = '~/.local/bin/herdrx connect --plain'
const relayCommand = `${plain} --workbench 'https://workbench.example.com' --relay-token '${'a'.repeat(43)}'`

function expectNoForkCopy() {
  expect(screen.queryByText(/自有中继版|不使用公共中继/)).toBeNull()
}

it('gives a CLI that predates workbench relay support the plain command', async () => {
  render(<RelayConnectCommand release={{ status: 'available', version: 'v0.1.0-rc.1' }}/>)
  expect(await screen.findByLabelText('生成绑定凭据')).toHaveTextContent(plain)
  expect(screen.getByText(/v0\.1\.0-rc\.1 不支持工作台中继，命令使用公共中继/)).toBeInTheDocument()
  expect(api.relayOffer).not.toHaveBeenCalled()
  expectNoForkCopy()
})

it('offers a scoped relay command for endpoint migration after release discovery', async () => {
  vi.mocked(api.cliRelease).mockResolvedValue({ status: 'available', version: 'v0.1.0-rc.2' })
  vi.mocked(api.relayOffer).mockResolvedValue({ ...valid, address: '203.0.113.20' })
  render(<RelayConnectCommand refresh/>)
  expect(await screen.findByLabelText('生成端点更新包')).toHaveTextContent(`~/.local/bin/herdrx connect --refresh-endpoint --plain --workbench 'https://workbench.example.com' --relay-token '${'a'.repeat(43)}' --relay-address '203.0.113.20'`)
  expect(screen.getByText(/保留原端点，不会改用公共中继/)).toBeInTheDocument()
})

it.each([
  ['the workbench cannot be reached', () => Promise.reject(new Error('offline')), /无法向工作台查询可下载的 CLI 版本/],
  ['GitHub times out or rate limits', () => Promise.resolve({ status: 'unavailable' as const }), /GitHub 超时、限流/],
  ['nothing is published yet', () => Promise.resolve({ status: 'unpublished' as const }), /还没有发布 CLI 版本/],
])('still requests the relay and shows its command when %s', async (_, lookup, note) => {
  vi.mocked(api.cliRelease).mockImplementation(lookup)
  vi.mocked(api.relayOffer).mockResolvedValue(valid)
  render(<RelayConnectCommand/>)
  expect(await screen.findByLabelText('生成绑定凭据')).toHaveTextContent(relayCommand)
  expect(await screen.findByText(note)).toBeInTheDocument()
  expect(screen.getByText(/自动回退公共中继/)).toBeInTheDocument()
  expect(api.relayOffer).toHaveBeenCalledTimes(1)
})

it('does not wait for a slow release lookup before showing the relay command', async () => {
  vi.mocked(api.cliRelease).mockReturnValue(new Promise(() => {}))
  vi.mocked(api.relayOffer).mockResolvedValue(valid)
  render(<RelayConnectCommand/>)
  expect(await screen.findByLabelText('生成绑定凭据')).toHaveTextContent(relayCommand)
})

it.each([
  [false, plain, '命令使用公共中继'],
  [true, '~/.local/bin/herdrx connect --refresh-endpoint --plain', '命令保留当前中继'],
])('shows the plain command when the workbench has no relay (refresh=%s)', async (refresh, command, note) => {
  vi.mocked(api.relayOffer).mockResolvedValue({ available: false })
  render(<RelayConnectCommand refresh={refresh} release={{ status: 'available', version: 'v0.1.0-rc.4' }}/>)
  expect(await screen.findByLabelText(refresh ? '生成端点更新包' : '生成绑定凭据')).toHaveTextContent(new RegExp(`^${command.replaceAll('.', '\\.')}$`))
  expect(screen.getByText(new RegExp(`工作台未启用内置中继.*${note}`))).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: '重新获取' })).toBeNull()
  expectNoForkCopy()
})

it.each([
  ['failed', '无法获取工作台中继授权'],
  ['expired', '已过期'],
])('keeps the plain command and retries when the relay offer %s', async (state, message) => {
  if (state === 'failed') vi.mocked(api.relayOffer).mockRejectedValueOnce(new Error('offline'))
  else vi.mocked(api.relayOffer).mockResolvedValueOnce({ ...valid, expires_at: new Date(0).toISOString() })
  vi.mocked(api.relayOffer).mockResolvedValueOnce(valid)
  render(<RelayConnectCommand release={{ status: 'available', version: 'v0.1.0-rc.2' }}/>)
  expect(await screen.findByText(new RegExp(`${message}.*命令使用公共中继`))).toBeInTheDocument()
  expect(screen.getByLabelText('生成绑定凭据')).toHaveTextContent(new RegExp(`^${plain.replaceAll('.', '\\.')}$`))
  fireEvent.click(screen.getByRole('button', { name: '重新获取' }))
  expect(await screen.findByLabelText('生成绑定凭据')).toHaveTextContent(relayCommand)
  expect(api.relayOffer).toHaveBeenCalledTimes(2)
  expectNoForkCopy()
})
