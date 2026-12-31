import { describe, expect, test } from 'bun:test'
import * as restate from '@restatedev/restate-sdk'

import { Effect, Logger, References } from 'effect'

import { formatResearchTerminalError, researchMetricsEndpoint } from './restate-research-server'
import { researchCostCoverageSamples } from '../research-inference/telemetry'

describe('researchMetricsEndpoint', () => {
  test('uses the cluster endpoint only when no endpoint is configured', async () => {
    expect(await Effect.runPromise(researchMetricsEndpoint(undefined))).toBe(
      'http://observability-mimir-gateway.observability.svc.cluster.local/otlp/v1/metrics',
    )
    const configured = 'http://collector:4318/otlp/v1/metrics'
    expect(await Effect.runPromise(researchMetricsEndpoint(configured))).toBe(configured)
  })

  test('disables metrics and logs a sanitized reason for an invalid endpoint', async () => {
    const warnings: unknown[] = []
    const logger = Logger.make(({ fiber, message }) => {
      warnings.push([message, fiber.getRef(References.CurrentLogAnnotations)])
    })
    const endpoint = await Effect.runPromise(
      researchMetricsEndpoint('https://invalid.example/otlp/v1/metrics?token=private-canary').pipe(
        Effect.provide(Logger.layer([logger])),
      ),
    )
    expect(endpoint).toBeUndefined()
    expect(warnings).toHaveLength(1)
    expect(JSON.stringify(warnings)).toContain('metrics are disabled')
    expect(JSON.stringify(warnings)).toContain('uncredentialed HTTP(S)')
    expect(JSON.stringify(warnings)).not.toContain('private-canary')
  })
})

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

describe('researchCostCoverageSamples', () => {
  test('separates historical unpriced debt from active contract coverage while conserving totals', () => {
    const samples = researchCostCoverageSamples({
      unpriced: 69,
      unallocated: 53,
      unsuccessful: 16,
      verified: 0,
      activeVerified: 0,
      activePending: 0,
      activeUnpriced: 0,
      activeUnallocated: 0,
      activeUnsuccessful: 0,
      lastUnpriced: 1792796387.371851,
      pending: 0,
      lag: 0,
      ambiguous: 0,
    })
    expect(samples.byReason).toEqual([
      { reason: 'missing_allocation', value: 53 },
      { reason: 'incomplete', value: 16 },
      { reason: 'unexplained', value: 0 },
    ])
    expect(samples.byContractStatus).toEqual([
      { contract: 'active', status: 'verified_priced', value: 0 },
      { contract: 'active', status: 'pending_priced', value: 0 },
      { contract: 'active', status: 'unpriced', value: 0 },
      { contract: 'historical', status: 'verified_priced', value: 0 },
      { contract: 'historical', status: 'pending_priced', value: 0 },
      { contract: 'historical', status: 'unpriced', value: 69 },
    ])
  })

  test('reports mixed active and historical priced/unpriced receipts and unexplained gaps', () => {
    const samples = researchCostCoverageSamples({
      unpriced: 73,
      unallocated: 54,
      unsuccessful: 17,
      verified: 6,
      activeVerified: 5,
      activePending: 2,
      activeUnpriced: 4,
      activeUnallocated: 1,
      activeUnsuccessful: 1,
      lastUnpriced: 1798000000,
      pending: 3,
      lag: 42,
      ambiguous: 1,
    })
    expect(samples.byReason).toEqual([
      { reason: 'missing_allocation', value: 54 },
      { reason: 'incomplete', value: 17 },
      { reason: 'unexplained', value: 2 },
    ])
    expect(samples.byContractStatus).toEqual([
      { contract: 'active', status: 'verified_priced', value: 5 },
      { contract: 'active', status: 'pending_priced', value: 2 },
      { contract: 'active', status: 'unpriced', value: 4 },
      { contract: 'historical', status: 'verified_priced', value: 1 },
      { contract: 'historical', status: 'pending_priced', value: 1 },
      { contract: 'historical', status: 'unpriced', value: 69 },
    ])
  })
})
