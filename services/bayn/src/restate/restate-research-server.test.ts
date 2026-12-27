import { describe, expect, test } from 'bun:test'
import * as restate from '@restatedev/restate-sdk'

import { formatResearchTerminalError } from './restate-research-server'

describe('formatResearchTerminalError', () => {
  test('preserves original Error cause, formatted message, and structured metadata', () => {
    const rootCause = new TypeError('upstream model connection reset')
    const formatted = formatResearchTerminalError(rootCause)

    expect(formatted).toBeInstanceOf(restate.TerminalError)
    expect(formatted.code).toBe(500)
    expect(formatted.cause).toBe(rootCause)
    expect(formatted.message).toContain('Research attempt failed before a durable receipt')
    expect(formatted.message).toContain('TypeError: upstream model connection reset')
    expect(formatted.metadata).toEqual({
      causeName: 'TypeError',
      causeMessage: 'TypeError: upstream model connection reset',
    })
  })

  test('passes through an existing TerminalError without double wrapping', () => {
    const original = new restate.TerminalError('frozen serving policy mismatch', { errorCode: 409 })
    expect(formatResearchTerminalError(original)).toBe(original)
  })

  test('preserves non-Error thrown values cleanly', () => {
    const formatted = formatResearchTerminalError('raw string failure')
    expect(formatted).toBeInstanceOf(restate.TerminalError)
    expect(formatted.cause).toBe('raw string failure')
    expect(formatted.message).toContain('raw string failure')
    expect(formatted.metadata).toEqual({
      causeName: 'string',
      causeMessage: 'raw string failure',
    })
  })
})
