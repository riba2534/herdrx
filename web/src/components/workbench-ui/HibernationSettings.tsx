import { useEffect, useState } from 'react'
import { Input } from '../Form'
import { api } from '../../lib/api'
import type { HibernationSettings } from '../../types'

/** 这台主机的空闲休眠：只作用于本主机，保存在工作台，不改远程主机的配置。 */
export function HibernationSettingsForm({ hostID }: { hostID: string }) {
  const [settings, setSettings] = useState<HibernationSettings | null>(null)
  const [minutes, setMinutes] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let cancelled = false
    void api.hibernation(hostID).then((result) => {
      if (cancelled) return
      setSettings(result.settings)
      setMinutes(String(result.settings.idle_minutes))
    }).catch((reason) => { if (!cancelled) setError(reason instanceof Error ? reason.message : '无法读取休眠设置，请稍后重试') })
    return () => { cancelled = true }
  }, [hostID])

  if (!settings) return error ? <p className="field-error" role="alert">{error}</p> : null
  const save = (next: Partial<HibernationSettings>) => {
    setSaving(true)
    setError('')
    void api.setHibernation(hostID, { enabled: settings.enabled, idle_minutes: Number(minutes), allow_unknown_launcher: settings.allow_unknown_launcher, ...next })
      .then((result) => { setSettings(result.settings); setMinutes(String(result.settings.idle_minutes)) })
      .catch((reason) => setError(reason instanceof Error ? reason.message : '无法保存休眠设置，请重试'))
      .finally(() => setSaving(false))
  }
  const saveMinutes = () => { if (minutes !== String(settings.idle_minutes)) save({}) }
  return <>
    <label className="setting-toggle"><Input type="checkbox" checked={settings.enabled} disabled={saving} onChange={(event) => save({ enabled: event.target.checked })}/><span><strong>空闲休眠</strong><small>空闲超过设定时间、且不在当前标签页的 Claude 会话会退出以释放资源，会话记录仍可查看。会话菜单里可单独设为保持唤醒。</small></span></label>
    {settings.enabled && <>
      <label className="field"><span className="field-label">空闲多久后休眠（分钟）</span><Input aria-label="空闲多久后休眠（分钟）" className={error ? 'input input-error' : 'input'} type="number" inputMode="numeric" min="1" max="10080" value={minutes} disabled={saving} onChange={(event) => setMinutes(event.target.value)} onBlur={saveMinutes} onKeyDown={(event) => { if (event.key === 'Enter') saveMinutes() }}/></label>
      <label className="setting-toggle"><Input type="checkbox" checked={settings.allow_unknown_launcher} disabled={saving} onChange={(event) => save({ allow_unknown_launcher: event.target.checked })}/><span><strong>也休眠在终端里手动启动的 Claude</strong><small>这类会话恢复时用 claude 命令，不带原来的启动器设置。</small></span></label>
    </>}
    {error && <p className="field-error" role="alert">{error}</p>}
  </>
}
