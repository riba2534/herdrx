import { describe, expect, it } from 'vitest'
import { herdrMethodUnsupported } from './herdrErrors'

describe('herdrMethodUnsupported', () => {
  it('recognizes an explicit method rejection from an older Herdr', () => {
    for (const message of [
      'unknown_method: workspace.move',
      'method_not_found: no such method',
      'unsupported_method: workspace.move',
      'unsupported: method workspace.move is not available',
      'invalid_request: unknown method workspace.move',
      'invalid_request: unknown variant `workspace.move`, expected one of `workspace.create`, `workspace.close`',
      'tailcat call: unknown_method: workspace.move',
    ]) expect(herdrMethodUnsupported(new Error(message), 'workspace.move'), message).toBe(true)
  })

  it('leaves other failures alone', () => {
    for (const message of [
      '请求超时',
      'invalid_request: unknown variant `sideways`, expected `left` or `right`',
      'invalid_request: insert_index out of range',
      'workspace_not_found: workspace w9 not found',
      'unsupported: this terminal cannot do that',
    ]) expect(herdrMethodUnsupported(new Error(message), 'workspace.move'), message).toBe(false)
  })
})
