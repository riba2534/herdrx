import { useEffect, useState } from 'react'
import { api, type CLIRelease, type RelayOffer } from '../lib/api'
import { Command } from './SetupCommand'
import { Button } from './ui'

// 版本不低于 v0.1.0-rc.<rc>（正式版及更高的次版本都算）。
function atLeastRC(version: string | undefined, rc: number) {
  const match = /^v(\d+)\.(\d+)\.(\d+)(?:-rc\.(\d+))?$/.exec(version || '')
  if (!match) return false
  const [, major, minor, patch, candidate] = match
  return Number(major) > 0 || Number(minor) > 1 || (Number(minor) === 1 && (Number(patch) > 0 || !candidate || Number(candidate) >= rc))
}

// v0.1.0-rc.2 起认识 --workbench。
export function supportsWorkbenchRelay(version?: string) { return atLeastRC(version, 2) }

// v0.1.0-rc.5 起，--refresh-endpoint 在工作台中继连不通时报错并保留原端点；
// rc.2–rc.4 会改用公共中继，只在 stderr 提一行。
export function keepsEndpointWhenRelayFails(version?: string) { return atLeastRC(version, 5) }

function quote(value: string) { return `'${value.replaceAll("'", "'\\''")}'` }

function releaseProblem(release: CLIRelease | 'failed' | null) {
  if (release === 'failed') return '无法向工作台查询可下载的 CLI 版本（请检查网络与登录状态）'
  if (release?.status === 'unavailable') return '暂时查不到 GitHub 上的 CLI 版本（GitHub 超时、限流，或工作台主机连不上 GitHub）'
  if (release?.status === 'unpublished') return 'GitHub 上还没有发布 CLI 版本'
  return ''
}

// 新绑定：发行版查不到时照样给命令，这段只解释为什么没法确认远程主机的 CLI 认不认识 --workbench。
function connectReleaseNote(release: CLIRelease | 'failed' | null) {
  const problem = releaseProblem(release)
  if (!problem) return ''
  const old = '若远程主机的 herdrx 提示 flag provided but not defined: -workbench，说明版本较旧'
  if (release !== 'failed' && release?.status === 'unpublished') return `${problem}。${old}，请删掉 --workbench 及之后的参数改用公共中继。`
  return `${problem}。${old}：运行 ~/.local/bin/herdrx update 升级后重试，或删掉 --workbench 及之后的参数改用公共中继。`
}

// 端点更新：没确认可下载的 CLI 是 rc.5 及以上时不给 --workbench，说明原因。
function refreshReleaseNote(release: CLIRelease | 'failed' | null) {
  const keep = '这里只给保留当前中继的命令，只重新签发端点更新包。'
  const problem = releaseProblem(release)
  if (problem) return `${problem}，无法确认远程主机的 CLI 是否为 v0.1.0-rc.5 及以上。更早的 CLI 在工作台中继连不通时会把端点改到公共中继，所以${keep}能查到 v0.1.0-rc.5 及以上版本后，重新打开此对话框即可迁到工作台中继。`
  const version = release !== 'failed' && release?.version ? release.version : ''
  return `可下载的 CLI 版本 ${version} 早于 v0.1.0-rc.5，这些版本在工作台中继连不通时会把端点改到公共中继，所以${keep}要迁到工作台中继，请等 v0.1.0-rc.5 及以上版本发布，在远程主机运行 ~/.local/bin/herdrx update 后再刷新。`
}

export function RelayConnectCommand({ release, refresh = false }: { release?: CLIRelease | null; refresh?: boolean }) {
  // null：还在查询；'failed'：请求本身失败。
  const [fetched, setFetched] = useState<CLIRelease | 'failed' | null>(null)
  const [offer, setOffer] = useState<RelayOffer | 'failed' | null>(null)
  const [revision, setRevision] = useState(0)
  const known = release === undefined ? fetched : release
  const available = known !== 'failed' && known?.status === 'available' ? known : null
  const legacyVersion = available && !supportsWorkbenchRelay(available.version) ? available.version || '' : null
  const legacy = legacyVersion !== null
  useEffect(() => {
    if (release !== undefined) return
    let active = true
    void api.cliRelease().then((value) => { if (active) setFetched(value) }, () => { if (active) setFetched('failed') })
    return () => { active = false }
  }, [release])
  // 发行版只用来判断旧版 CLI：查询失败或还没返回时照常申请工作台中继授权。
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
  const granted = offer !== null && offer !== 'failed' && offer.available && offer.workbench?.startsWith('https://') && /^[\w-]{32,128}$/.test(offer.token || '') ? offer : null
  const expired = Boolean(granted) && !(Date.parse(granted?.expires_at || '') > Date.now())
  const usable = !legacy && !expired ? granted : null
  // 端点更新要等发行版结果：只有确认 rc.5 及以上才可能给 --workbench。
  if (!legacy && (offer === null || (refresh && usable && known === null))) return <p className="field-hint" role="status">正在准备连接命令…</p>
  const relay = usable && (!refresh || keepsEndpointWhenRelayFails(available?.version)) ? usable : null
  let command = `~/.local/bin/herdrx connect${refresh ? ' --refresh-endpoint' : ''} --plain`
  if (relay) {
    command += ` --workbench ${quote(relay.workbench!)} --relay-token ${quote(relay.token!)}`
    if (relay.address && /^[\dA-Fa-f:.]+$/.test(relay.address)) command += ` --relay-address ${quote(relay.address)}`
  }
  // 普通命令：新凭据由 CLI 选公共中继；端点更新保留当前中继，只重新签发更新包。
  const plain = refresh ? '命令保留当前中继，只重新签发端点更新包。' : '命令使用公共中继。'
  const notes: string[] = []
  if (relay && refresh) {
    notes.push('使用工作台中继。v0.1.0-rc.5 及以上的 CLI 连不通时报错并保留原端点；远程主机的 CLI 若更早（提示 flag provided but not defined: -workbench，或连不通时会改用公共中继），请先运行 ~/.local/bin/herdrx update 再刷新。命令包含临时授权，请勿分享。')
  } else if (relay) {
    notes.push('优先使用工作台中继，连不通时自动回退公共中继。请使用刚安装的 CLI 执行；命令包含临时授权，请勿分享。')
    const note = connectReleaseNote(known)
    if (note) notes.push(note)
  } else if (usable) {
    notes.push(refreshReleaseNote(known))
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
