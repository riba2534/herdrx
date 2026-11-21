import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../lib/api'
import { navigate } from '../lib/navigation'
import { AgentOverviewLink, refreshAgentAttention } from './AgentOverviewLink'

vi.mock('../lib/api', () => ({ api: { agents: vi.fn() } }))
vi.mock('../lib/navigation', () => ({ navigate: vi.fn() }))
afterEach(() => { vi.mocked(api.agents).mockReset(); vi.mocked(navigate).mockReset() })

it('shows how many agents need the user and opens the overview', async () => {
  vi.mocked(api.agents).mockResolvedValue({ agents: [], terminals: [], hosts: [], attention_count: 3, closed: [] })
  render(<AgentOverviewLink/>)
  await act(async () => {})
  const link = screen.getByRole('link', { name: '任务，3 个需要你处理' })
  expect(link).toHaveTextContent('3')
  fireEvent.click(link)
  expect(navigate).toHaveBeenCalledWith('/agents')
})

it('reads the count again when the page says it changed', async () => {
  vi.mocked(api.agents).mockResolvedValueOnce({ agents: [], terminals: [], hosts: [], attention_count: 2, closed: [] })
    .mockResolvedValue({ agents: [], terminals: [], hosts: [], attention_count: 1, closed: [] })
  render(<AgentOverviewLink/>)
  await act(async () => {})
  expect(screen.getByRole('link', { name: '任务，2 个需要你处理' })).toBeInTheDocument()
  await act(async () => { refreshAgentAttention() })
  expect(screen.getByRole('link', { name: '任务，1 个需要你处理' })).toBeInTheDocument()
})

it('stays a plain entry when the overview cannot be read', async () => {
  vi.mocked(api.agents).mockRejectedValue(new Error('offline'))
  render(<AgentOverviewLink compact/>)
  await act(async () => {})
  expect(screen.getByRole('link', { name: '任务' })).toHaveAttribute('href', '/agents')
})
