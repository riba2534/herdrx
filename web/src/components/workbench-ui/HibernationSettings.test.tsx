import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../../lib/api'
import type { HibernationSettings } from '../../types'
import { HibernationSettingsForm } from './HibernationSettings'

vi.mock('../../lib/api', () => ({ api: { hibernation: vi.fn(), setHibernation: vi.fn() } }))

const settings = (patch: Partial<HibernationSettings> = {}): HibernationSettings => ({ enabled: false, idle_minutes: 60, collab_hours: 24, allow_unknown_launcher: false, updated_at: '2026-11-20T00:00:00Z', ...patch })

beforeEach(() => {
  vi.mocked(api.hibernation).mockReset().mockResolvedValue({ settings: settings(), keep_awake: [] })
  vi.mocked(api.setHibernation).mockReset().mockImplementation(async (_host, input) => ({ settings: { ...input, updated_at: '2026-11-20T00:01:00Z' } }))
})

describe('HibernationSettingsForm', () => {
  it('turns hibernation on for this host and shows the threshold only then', async () => {
    render(<HibernationSettingsForm hostID="host"/>)
    const toggle = await screen.findByRole('checkbox', { name: /空闲休眠/ })
    expect(screen.queryByRole('spinbutton', { name: '空闲多久后休眠（分钟）' })).not.toBeInTheDocument()
    fireEvent.click(toggle)
    await waitFor(() => expect(api.setHibernation).toHaveBeenCalledWith('host', { enabled: true, idle_minutes: 60, collab_hours: 24, allow_unknown_launcher: false }))
    expect(await screen.findByRole('spinbutton', { name: '空闲多久后休眠（分钟）' })).toHaveValue(60)
    expect(screen.getByRole('checkbox', { name: /也休眠在终端里手动启动的 Claude/ })).not.toBeChecked()
  })

  it('saves a changed threshold once on blur and keeps the server error in view', async () => {
    vi.mocked(api.hibernation).mockResolvedValue({ settings: settings({ enabled: true }), keep_awake: [] })
    render(<HibernationSettingsForm hostID="host"/>)
    const minutes = await screen.findByRole('spinbutton', { name: '空闲多久后休眠（分钟）' })
    fireEvent.blur(minutes)
    expect(api.setHibernation).not.toHaveBeenCalled()

    vi.mocked(api.setHibernation).mockRejectedValueOnce(new Error('空闲时间须为 1–10080 分钟'))
    fireEvent.change(minutes, { target: { value: '0' } })
    fireEvent.blur(minutes)
    expect(await screen.findByRole('alert')).toHaveTextContent('空闲时间须为 1–10080 分钟')
    expect(api.setHibernation).toHaveBeenCalledWith('host', { enabled: true, idle_minutes: 0, collab_hours: 24, allow_unknown_launcher: false })

    fireEvent.change(minutes, { target: { value: '90' } })
    fireEvent.keyDown(minutes, { key: 'Enter' })
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    expect(api.setHibernation).toHaveBeenLastCalledWith('host', { enabled: true, idle_minutes: 90, collab_hours: 24, allow_unknown_launcher: false })
  })

  it('saves the collaboration window with the threshold', async () => {
    vi.mocked(api.hibernation).mockResolvedValue({ settings: settings({ enabled: true, idle_minutes: 30 }), keep_awake: [] })
    render(<HibernationSettingsForm hostID="host"/>)
    const hours = await screen.findByRole('spinbutton', { name: '和其他会话互发消息后多久内不休眠（小时）' })
    expect(hours).toHaveValue(24)
    fireEvent.blur(hours)
    expect(api.setHibernation).not.toHaveBeenCalled()
    fireEvent.change(hours, { target: { value: '6' } })
    fireEvent.blur(hours)
    await waitFor(() => expect(api.setHibernation).toHaveBeenCalledWith('host', { enabled: true, idle_minutes: 30, collab_hours: 6, allow_unknown_launcher: false }))
    await waitFor(() => expect(hours).toHaveValue(6))
  })
})
