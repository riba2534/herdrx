import { useEffect, useState } from 'react'
import { api, type CLIRelease, type RelayOffer } from '../lib/api'
import { Command } from './SetupCommand'
import { Button } from './ui'

export function supportsWorkbenchRelay(version?: string) {
  const match = /^v(\d+)\.(\d+)\.(\d+)(?:-rc\.(\d+))?$/.exec(version || '')
  if (!match) return false
  const [, major, minor, patch, rc] = match
  return Number(major) > 0 || Number(minor) > 1 || (Number(minor) === 1 && (Number(patch) > 0 || !rc || Number(rc) >= 2))
}

function quote(value: string) { return `'${value.replaceAll("'", "'\\''")}'` }

// 发行版查不到时照样给命令；这段只解释为什么没法确认远程主机的 CLI 认不认识 --workbench。
function releaseNote(release: CLIRelease | 'failed' | null) {
  const old = '若远程主机的 herdrx 提示 flag provided but not defined: -workbench，说明版本较旧'
  if (release === 'failed') return `无法向工作台查询可下载的 CLI 版本（请检查网络与登录状态）。${old}：运行 ~/.local/bin/herdrx update 升级后重试，或删掉 --workbench 及之后的参数改用公共中继。`
  if (release?.status === 'unavailable') return `暂时查不到 GitHub 上的 CLI 版本（GitHub 超时、限流，或工作台主机连不上 GitHub）。${old}：运行 ~/.local/bin/herdrx update 升级后重试，或删掉 --workbench 及之后的参数改用公共中继。`
  if (release?.status === 'unpublished') return `GitHub 上还没有发布 CLI 版本。${old}，请删掉 --workbench 及之后的参数改用公共中继。`
  return ''
}

export function RelayConnectCommand({ release, refresh = false }: { release?: CLIRelease | null; refresh?: boolean }) {
  // null：还在查询；'failed'：请求本身失败。
  const [fetched, setFetched] = useState<CLIRelease | 'failed' | null>(null)
  const [offer, setOffer] = useState<RelayOffer | 'failed' | null>(null)
  const [revision, setRevision] = useState(0)
  const known = release === undefined ? fetched : release
  const legacyVersion = known !== 'failed' && known?.status === 'available' && !supportsWorkbenchRelay(known.version) ? known.version || '' : null
  const legacy = legacyVersion !== null
  useEffect(() => {
    if (release !== undefined) return
    let active = true
    void api.cliRelease().then((value) => { if (active) setFetched(value) }, () => { if (active) setFetched('failed') })
    return () => { active = false }
  }, [release])
  // 发行版只用来提示旧版 CLI：查询失败或还没返回时照常申请工作台中继授权。
  useEffect(() => {
    if (legacy) return
    let active = true
    setOffer(null)
    void api.relayOffer().then((value) => { if (active) setOffer(value) }, () => { if (active) setOffer('failed') })
    return () => { active = false }
  }, [legacy, revision])
  useEffect(() => {
    if (offer === null || offer === 'failed' || !offer.expires_at) return
    const delay = Date.parse(offer.expires_at) - Date.now() - 30_000
    if (!Number.isFinite(delay) || delay <= 0) return
    const timer = setTimeout(() => { setOffer(null); setRevision((value) => value + 1) }, delay)
    return () => clearTimeout(timer)
  }, [offer])
  if (!legacy && offer === null) return <p className="field-hint" role="status">正在准备连接命令…</p>
  const granted = offer !== null && offer !== 'failed' && offer.available && offer.workbench?.startsWith('https://') && /^[\w-]{32,128}$/.test(offer.token || '') ? offer : null
  const expired = Boolean(granted) && !(Date.parse(granted?.expires_at || '') > Date.now())
  const relay = !legacy && !expired ? granted : null
  let command = `~/.local/bin/herdrx connect${refresh ? ' --refresh-endpoint' : ''} --plain`
  if (relay) {
    command += ` --workbench ${quote(relay.workbench!)} --relay-token ${quote(relay.token!)}`
    if (relay.address && /^[\dA-Fa-f:.]+$/.test(relay.address)) command += ` --relay-address ${quote(relay.address)}`
  }
  // 普通命令：新凭据由 CLI 选公共中继；端点更新保留当前中继，只重新签发更新包。
  const plain = refresh ? '命令保留当前中继，只重新签发端点更新包。' : '命令使用公共中继。'
  const notes: string[] = []
  if (relay) {
    notes.push(refresh
      ? '使用工作台中继；连不通时报错并保留原端点，不会改用公共中继。请使用刚安装的 CLI 执行；命令包含临时授权，请勿分享。'
      : '优先使用工作台中继，连不通时自动回退公共中继。请使用刚安装的 CLI 执行；命令包含临时授权，请勿分享。')
    const note = releaseNote(known)
    if (note) notes.push(note)
  } else if (legacy) {
    notes.push(`可下载的 CLI 版本 ${legacyVersion} 不支持工作台中继，${plain}`)
  } else if (expired) {
    notes.push(`工作台中继授权已过期，${plain}点「重新获取」可换一条走工作台中继的命令。`)
  } else if (offer === 'failed') {
    notes.push(`无法获取工作台中继授权（请检查网络与登录状态），${plain}`)
  } else {
    notes.push(`工作台未启用内置中继（需要公网 HTTPS 地址、反向代理支持 /derp 且自检通过），${plain}`)
  }
  return <>
    <Command title={refresh ? '生成端点更新包' : '生成绑定凭据'} value={command}/>
    {notes.map((note) => <p key={note} className="field-hint">{note}</p>)}
    {(expired || offer === 'failed') && <Button type="button" className="button-ghost" onClick={() => setRevision((value) => value + 1)}>重新获取</Button>}
  </>
}
