import { describe, expect, it } from 'vitest'
import { linkFilePath, parseFileRef, resolveFileRef, suffixCandidates, toolFilePaths } from './fileRefs'
import type { ChatRecord } from './structuredChatTypes'

describe('parseFileRef', () => {
  it('recognizes absolute, home and relative paths with an optional line reference', () => {
    expect(parseFileRef('/srv/proj/docs/web-ui.md')).toEqual({ path: '/srv/proj/docs/web-ui.md' })
    expect(parseFileRef('~/notes/周报.md')).toEqual({ path: '~/notes/周报.md' })
    expect(parseFileRef('~/Library/Application Support/app/config.json')).toEqual({ path: '~/Library/Application Support/app/config.json' })
    expect(parseFileRef('/srv/shared docs/plan.md:3')).toEqual({ path: '/srv/shared docs/plan.md', lines: { start: 3, end: 3 } })
    expect(parseFileRef('README.md')).toEqual({ path: 'README.md' })
    expect(parseFileRef('web/src/App.tsx:12')).toEqual({ path: 'web/src/App.tsx', lines: { start: 12, end: 12 } })
    expect(parseFileRef('./internal/a.go:12-20')).toEqual({ path: './internal/a.go', lines: { start: 12, end: 20 } })
    expect(parseFileRef('../b.ts:7:5')).toEqual({ path: '../b.ts', lines: { start: 7, end: 7 } })
    expect(parseFileRef('c.ts:30-20')).toEqual({ path: 'c.ts', lines: { start: 30, end: 30 } })
    expect(parseFileRef('/srv/a:b.md')).toEqual({ path: '/srv/a:b.md' })
  })

  it('does not take commands, identifiers or other code for a file', () => {
    for (const text of [
      '/clear', '/model opus', 'feat/file-preview', 'pane.cwd', 'mu.Lock', 'notes.bak', 'README.MD', '.md', 'Makefile', '~/.zshrc',
      'https://example.test/a.md', 'src/{a,b}.ts', 'web/*.ts', '$HOME/a.md', 'a.md; rm a.md', '"a.md"', 'docs/a b.md', '~other/a.md',
      'a.md:0', 'two\nlines.md', 'tab\t.md',
    ]) {
      expect(parseFileRef(text), text).toBeUndefined()
    }
  })
})

describe('resolveFileRef', () => {
  it('sends absolute and home paths as they are and joins relative ones to the session directory', () => {
    expect(resolveFileRef('/etc/app.conf', '/srv/proj')).toBe('/etc/app.conf')
    expect(resolveFileRef('~/a.md')).toBe('~/a.md')
    expect(resolveFileRef('docs/a.md', '/srv/proj')).toBe('/srv/proj/docs/a.md')
    expect(resolveFileRef('./docs/a.md', '/srv/proj/')).toBe('/srv/proj/docs/a.md')
    expect(resolveFileRef('a.md', '/')).toBe('/a.md')
  })

  it('cannot place a relative path without an absolute session directory', () => {
    expect(resolveFileRef('docs/a.md')).toBeUndefined()
    expect(resolveFileRef('docs/a.md', '')).toBeUndefined()
    expect(resolveFileRef('docs/a.md', '~/proj')).toBeUndefined()
  })
})

describe('suffixCandidates', () => {
  const known = ['/srv/proj/web/src/App.tsx', '/srv/other/web/src/App.tsx', '/srv/proj/README.md']

  it('finds the paths that end with the whole relative path', () => {
    expect(suffixCandidates('./README.md', known)).toEqual(['/srv/proj/README.md'])
    expect(suffixCandidates('src/App.tsx', known)).toEqual(['/srv/proj/web/src/App.tsx', '/srv/other/web/src/App.tsx'])
  })

  it('matches whole path segments only', () => {
    expect(suffixCandidates('pp.tsx', known)).toEqual([])
    expect(suffixCandidates('App.ts', known)).toEqual([])
  })
})

describe('toolFilePaths', () => {
  it('collects absolute paths of file tools in first-seen order', () => {
    const messages: ChatRecord[] = [
      { id: 'a', role: 'assistant', blocks: [
        { type: 'tool-call', call_id: '1', name: 'Read', input: { file_path: '/srv/proj/README.md' } },
        { type: 'tool-call', call_id: '2', name: 'Bash', input: { command: 'cat /srv/proj/notes.md' } },
        { type: 'text', text: '`/srv/proj/other.md`' },
      ] },
      { id: 'b', role: 'assistant', blocks: [
        { type: 'tool-call', call_id: '3', name: 'Edit', input: { file_path: '/srv/proj/web/src/App.tsx' } },
        { type: 'tool-call', call_id: '4', name: 'Write', input: { file_path: 'relative.md' } },
        { type: 'tool-call', call_id: '5', name: 'NotebookEdit', input: { notebook_path: '/srv/proj/a.ipynb' } },
        { type: 'tool-call', call_id: '6', name: 'Read', input: { file_path: '/srv/proj/README.md' } },
      ] },
    ]
    expect(toolFilePaths(messages)).toEqual(['/srv/proj/README.md', '/srv/proj/web/src/App.tsx', '/srv/proj/a.ipynb'])
  })
})

describe('linkFilePath', () => {
  it('returns the path of a link without a scheme or with a local file: address', () => {
    expect(linkFilePath('./docs/a.md')).toBe('./docs/a.md')
    expect(linkFilePath('./docs/%E5%91%A8%E6%8A%A5.md')).toBe('./docs/周报.md')
    expect(linkFilePath('file:///srv/a%20b.md')).toBe('/srv/a b.md')
    expect(linkFilePath('FILE:/srv/a.md')).toBe('/srv/a.md')
  })

  it('rejects other schemes, remote file: hosts and broken escapes', () => {
    expect(linkFilePath('https://example.test/a.md')).toBeUndefined()
    expect(linkFilePath('javascript:alert(1)')).toBeUndefined()
    expect(linkFilePath('file://example.test/srv/a.md')).toBeUndefined()
    expect(linkFilePath('./a%E0%A4.md')).toBeUndefined()
  })
})
