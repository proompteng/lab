import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { makeRuntimeProvenanceResult } from './contracts'
import { canonicalHashV1Result } from './hash'
import {
  activeStrategyBehaviorHash,
  activeStrategyName,
  loadActiveStrategyProtocol,
  makeJevStrategyRuntime,
  strategyTradingProtocol,
} from './strategy'

describe('active strategy composition', () => {
  test('selects the native Jev definition and protocol at the production boundary', () => {
    const protocol = Result.getOrThrow(loadActiveStrategyProtocol())
    const parameterHash = Result.getOrThrow(canonicalHashV1Result(protocol))
    const provenance = Result.getOrThrow(
      makeRuntimeProvenanceResult({
        sourceRevision: 'a'.repeat(40),
        image: {
          repository: 'registry.ide-newton.ts.net/lab/bayn',
          digest: `sha256:${'b'.repeat(64)}`,
        },
        strategy: {
          name: activeStrategyName,
          behaviorHash: activeStrategyBehaviorHash,
          parameterHash,
          parameterSchemaVersion: protocol.schemaVersion,
        },
      }),
    )

    const runtime = makeJevStrategyRuntime(protocol, provenance)

    expect(runtime.definition.name).toBe('jev')
    expect(runtime.definition.holdingPeriod).toBe('INTRADAY')
    expect(runtime.definition.parameters).toBe(protocol)
    expect(protocol.model).toBe('jev-1.16.0')
    expect(strategyTradingProtocol(runtime)).toBe(protocol)
    expect(runtime.provenance.strategy).toEqual({
      name: 'jev',
      behaviorHash: activeStrategyBehaviorHash,
      parameterHash,
      parameterSchemaVersion: 'bayn.jev.protocol.v53',
    })
  })
})
