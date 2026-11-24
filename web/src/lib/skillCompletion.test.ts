import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api, invalidateAuthentication } from './api'
import { SKILL_REFRESH_MS, cachedPaneSkills, filterSkills, loadPaneSkills, skillQuery, skillsNote } from './skillCompletion'
import type { PaneSkill, PaneSkillsResult } from '../types'

const user = { id: 'user', email: 'user@example.test', role: 'user', display_name: 'User' }
const target = { hostID: 'host-1', paneID: 'w1:p1', session: 'sealed-1' }
const listed: PaneSkillsResult = { skills: [{ name: 'user-alpha', description: 'Synthetic skill.' }] }

async function login(sessionID: string) {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ user, csrf_token: `csrf-${sessionID}`, session_id: sessionID }))))
  await api.login({ email: 'user@example.test', password: 'test' })
}

const names = (skills: PaneSkill[]) => skills.map((skill) => skill.name)

beforeEach(async () => {
  invalidateAuthentication()
  await login('sess-a')
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('api.paneSkills', () => {
  it('passes the session token as a query parameter', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(listed), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(api.paneSkills('host one', 'w1:p1', 'abc-DEF_1')).resolves.toEqual(listed)
    expect((fetchMock.mock.calls[0] as unknown as [string])[0]).toBe('/api/hosts/host%20one/panes/w1%3Ap1/skills?session=abc-DEF_1')
  })
})

describe('loadPaneSkills', () => {
  it('reuses a list for 30 seconds and shares one request in flight', async () => {
    const fetchSkills = vi.spyOn(api, 'paneSkills').mockResolvedValue(listed)
    const [first, second] = await Promise.all([loadPaneSkills(target, 1000), loadPaneSkills(target, 1000)])
    expect(first).toBe(listed)
    expect(second).toBe(listed)
    expect(fetchSkills).toHaveBeenCalledTimes(1)
    expect(fetchSkills).toHaveBeenCalledWith('host-1', 'w1:p1', 'sealed-1')
    expect(cachedPaneSkills(target)).toBe(listed)

    await loadPaneSkills(target, 1000 + SKILL_REFRESH_MS - 1)
    expect(fetchSkills).toHaveBeenCalledTimes(1)
    await loadPaneSkills(target, 1000 + SKILL_REFRESH_MS)
    expect(fetchSkills).toHaveBeenCalledTimes(2)

    // 换了会话就是另一份列表。
    await loadPaneSkills({ ...target, session: 'sealed-2' }, 1000 + SKILL_REFRESH_MS)
    expect(fetchSkills).toHaveBeenCalledTimes(3)
  })

  it('reloads an empty list or a reason on every open', async () => {
    const fetchSkills = vi.spyOn(api, 'paneSkills')
      .mockResolvedValueOnce({ skills: [] })
      .mockResolvedValueOnce({ skills: [], reason: 'internal_error' })
      .mockResolvedValueOnce(listed)
    expect(await loadPaneSkills(target, 1000)).toEqual({ skills: [] })
    expect(await loadPaneSkills(target, 1001)).toEqual({ skills: [], reason: 'internal_error' })
    expect(await loadPaneSkills(target, 1002)).toBe(listed)
    expect(fetchSkills).toHaveBeenCalledTimes(3)
  })

  it('keeps the previous list when a reload fails and retries next time', async () => {
    const fetchSkills = vi.spyOn(api, 'paneSkills')
      .mockResolvedValueOnce(listed)
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce({ skills: [{ name: 'fresh-gamma' }] })
    await loadPaneSkills(target, 1000)
    await expect(loadPaneSkills(target, 1000 + SKILL_REFRESH_MS)).rejects.toThrow('network down')
    expect(cachedPaneSkills(target)).toBe(listed)
    expect(names((await loadPaneSkills(target, 1000 + SKILL_REFRESH_MS + 1)).skills)).toEqual(['fresh-gamma'])
    expect(fetchSkills).toHaveBeenCalledTimes(3)
  })

  it('forgets every list when the login ends or changes', async () => {
    vi.spyOn(api, 'paneSkills').mockResolvedValue(listed)
    await loadPaneSkills(target, 1000)
    invalidateAuthentication()
    expect(cachedPaneSkills(target)).toBeUndefined()

    await login('sess-a')
    expect(cachedPaneSkills(target)).toBeUndefined()
    await loadPaneSkills(target, 2000)
    expect(cachedPaneSkills(target)).toBe(listed)
    await login('sess-b')
    await login('sess-a')
    expect(cachedPaneSkills(target)).toBeUndefined()
  })

  it('does not cache a result that lands after the login ended', async () => {
    let resolve!: (result: PaneSkillsResult) => void
    vi.spyOn(api, 'paneSkills').mockReturnValue(new Promise((done) => { resolve = done }))
    const pending = loadPaneSkills(target, 1000)
    invalidateAuthentication()
    await login('sess-a')
    resolve(listed)
    await pending
    expect(cachedPaneSkills(target)).toBeUndefined()
  })
})

describe('skillQuery', () => {
  it('triggers only while the whole draft is one /segment and the caret is in it', () => {
    expect(skillQuery('/', 1)).toBe('')
    expect(skillQuery('/rev', 4)).toBe('rev')
    expect(skillQuery('/rev', 2)).toBe('rev')
    expect(skillQuery('/rev', 0)).toBeNull()
    expect(skillQuery('/rev ', 5)).toBeNull()
    expect(skillQuery('/rev topic', 4)).toBeNull()
    expect(skillQuery('/rev\n', 4)).toBeNull()
    expect(skillQuery('rev', 3)).toBeNull()
    expect(skillQuery(' /rev', 5)).toBeNull()
    expect(skillQuery('', 0)).toBeNull()
  })
})

describe('filterSkills', () => {
  const skills: PaneSkill[] = [
    { name: 'code-review' },
    { name: 'example-plugin:review' },
    { name: 'Review-Notes' },
    { name: 'user-alpha' },
    { name: 'preview-beta' },
  ]

  it('puts prefix matches, including after a plugin colon, before contains matches', () => {
    expect(names(filterSkills(skills, 'rev'))).toEqual(['example-plugin:review', 'Review-Notes', 'code-review', 'preview-beta'])
    expect(names(filterSkills(skills, 'REVIEW-'))).toEqual(['Review-Notes', 'preview-beta'])
    expect(names(filterSkills(skills, 'example'))).toEqual(['example-plugin:review'])
    expect(names(filterSkills(skills, ''))).toEqual(names(skills))
    expect(filterSkills(skills, 'missing')).toEqual([])
  })

  it('shows at most 50', () => {
    const many = Array.from({ length: 60 }, (_, index) => ({ name: `skill-${index}` }))
    expect(filterSkills(many, 'skill')).toHaveLength(50)
    expect(filterSkills(many, 'skill', 3)).toHaveLength(3)
  })
})

describe('skillsNote', () => {
  it('says what the user can do next', () => {
    expect(skillsNote(listed)).toBe('')
    expect(skillsNote({ ...listed, stale: true })).toBe('列表可能不全')
    // 只能手动调用的那几个没补上：旧受控端提示升级，其他原因只说可能不全。
    expect(skillsNote({ ...listed, manual: 'unsupported_agent' })).toBe('这台主机的受控端版本较旧，列不出只能手动调用的 skill；在远程主机执行 herdrx update 升级后即可补全。')
    expect(skillsNote({ ...listed, stale: true, manual: 'unsupported_agent' })).toContain('herdrx update')
    expect(skillsNote({ ...listed, manual: 'read_failed' })).toBe('列表可能不全')
    expect(skillsNote({ skills: [], manual: 'unsupported_agent' })).toBe('发出第一条消息后才能列出 skill')
    expect(skillsNote({ skills: [] })).toBe('发出第一条消息后才能列出 skill')
    expect(skillsNote({ skills: [], reason: 'unsupported_transport' })).toContain('打开终端')
    expect(skillsNote({ skills: [], reason: 'session_unavailable' })).toContain('重新选择会话记录')
    expect(skillsNote({ skills: [], reason: 'internal_error' })).toBe('暂时读不到 skill 列表，请稍后再试。')
  })
})
