import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../lib/api'
import { RelayConnectCommand, keepsEndpointWhenRelayFails } from './RelayConnectCommand'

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

const plainRefresh = /^~\/\.local\/bin\/herdrx connect --refresh-endpoint --plain$/

it('knows which CLI keeps the endpoint when the workbench relay fails', () => {
  for (const version of ['v0.1.0-rc.5', 'v0.1.0-rc.12', 'v0.1.0', 'v0.1.1-rc.1', 'v0.2.0', 'v1.0.0']) expect(keepsEndpointWhenRelayFails(version)).toBe(true)
  for (const version of ['v0.1.0-rc.2', 'v0.1.0-rc.4', 'v0.0.9', 'v0.1.0-beta.1', '']) expect(keepsEndpointWhenRelayFails(version)).toBe(false)
})

it('offers a scoped relay command for endpoint migration to a CLI that keeps the endpoint on failure', async () => {
  vi.mocked(api.cliRelease).mockResolvedValue({ status: 'available', version: 'v0.1.0-rc.5' })
  vi.mocked(api.relayOffer).mockResolvedValue({ ...valid, address: '203.0.113.20' })
  render(<RelayConnectCommand refresh/>)
  expect(await screen.findByLabelText('生成端点更新包')).toHaveTextContent(`~/.local/bin/herdrx connect --refresh-endpoint --plain --workbench 'https://workbench.example.com' --relay-token '${'a'.repeat(43)}' --relay-address '203.0.113.20'`)
  expect(screen.getByText(/v0\.1\.0-rc\.5 及以上的 CLI 连不通时报错并保留原端点.*请先运行 ~\/\.local\/bin\/herdrx update 再刷新/)).toBeInTheDocument()
  expect(screen.queryByText(/删掉 --workbench/)).toBeNull()
})

it('keeps the current relay for an endpoint refresh when the CLI would fall back to a public relay', async () => {
  vi.mocked(api.cliRelease).mockResolvedValue({ status: 'available', version: 'v0.1.0-rc.4' })
  vi.mocked(api.relayOffer).mockResolvedValue(valid)
  render(<RelayConnectCommand refresh/>)
  expect(await screen.findByLabelText('生成端点更新包')).toHaveTextContent(plainRefresh)
  expect(screen.getByText(/v0\.1\.0-rc\.4 早于 v0\.1\.0-rc\.5，这些版本在工作台中继连不通时会把端点改到公共中继，所以这里只给保留当前中继的命令/)).toBeInTheDocument()
  expect(screen.queryByText(/删掉 --workbench|不会改用公共中继/)).toBeNull()
})

it.each([
  ['the workbench cannot be reached', () => Promise.reject(new Error('offline')), /无法向工作台查询可下载的 CLI 版本/],
  ['GitHub times out or rate limits', () => Promise.resolve({ status: 'unavailable' as const }), /GitHub 超时、限流/],
  ['nothing is published yet', () => Promise.resolve({ status: 'unpublished' as const }), /还没有发布 CLI 版本/],
])('keeps the current relay for an endpoint refresh when %s', async (_, lookup, reason) => {
  vi.mocked(api.cliRelease).mockImplementation(lookup)
  vi.mocked(api.relayOffer).mockResolvedValue(valid)
  render(<RelayConnectCommand refresh/>)
  expect(await screen.findByLabelText('生成端点更新包')).toHaveTextContent(plainRefresh)
  expect(screen.getByText(reason)).toHaveTextContent(/无法确认远程主机的 CLI 是否为 v0\.1\.0-rc\.5 及以上.*只给保留当前中继的命令/)
  expect(screen.queryByText(/删掉 --workbench/)).toBeNull()
})

it('waits for the release before choosing an endpoint refresh command', async () => {
  vi.mocked(api.relayOffer).mockResolvedValue(valid)
  render(<RelayConnectCommand refresh release={null}/>)
  expect(await screen.findByText('正在准备连接命令…')).toBeInTheDocument()
  expect(screen.queryByLabelText('生成端点更新包')).toBeNull()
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
