import { BrokerEnvironment } from '../broker/identity'
import { strategyExecutionRiskPolicy } from '../execution/risk-policy'
import { expect, test } from 'bun:test'
import { Result } from 'effect'

import { makeStrategyProtocolHashResult, makeRuntimeProvenanceResult } from '../contracts'
import { canonicalHashV1Result } from '../hash'
import { makeJevDefinition } from '../jev/decision'
import { decodeJevProtocol, defaultJevProtocolDocument } from '../jev/protocol'
import {
  activeStrategyBehaviorHash,
  activeStrategyName,
  loadActiveStrategyProtocol,
  makeJevStrategyRuntime,
  type StrategyRuntime,
} from '../strategy'
import { fixtureRuntime } from '../testing/runtime-fixtures'
import { prepareObserveStartup } from './startup'

const prepare = (strategy: StrategyRuntime) =>
  prepareObserveStartup({
    accountId: 'test-account',
    brokerEnvironment: BrokerEnvironment.Sandbox,
    authorityGenerationHash: 'b'.repeat(64),
    reconciliationIntervalMs: 30_000,
    reconciliationPassTimeoutMs: 30_000,
    strategy,
  })

test('autonomous startup admits the exact source-selected JEV active identity', () => {
  const activePolicy = Result.getOrThrow(loadActiveStrategyProtocol())
  expect(activePolicy.schemaVersion).toBe('bayn.jev.protocol.v59')
  expect(activePolicy.model).toBe('jev-1.16.0')
  const provenance = Result.getOrThrow(
    makeRuntimeProvenanceResult({
      ...fixtureRuntime.provenance,
      strategy: {
        name: activeStrategyName,
        behaviorHash: activeStrategyBehaviorHash,
        parameterHash: Result.getOrThrow(canonicalHashV1Result(activePolicy)),
        parameterSchemaVersion: activePolicy.schemaVersion,
      },
    }),
  )
  const activeRuntime = makeJevStrategyRuntime(activePolicy, provenance)
  expect(Result.isFailure(strategyExecutionRiskPolicy('test-account', activeRuntime, BrokerEnvironment.Live))).toBe(
    true,
  )
  expect(
    Result.getOrThrow(strategyExecutionRiskPolicy('test-account', activeRuntime, BrokerEnvironment.Sandbox))
      .schemaVersion,
  ).toBe('bayn.execution-risk-policy.v7')
  const result = Result.getOrThrow(prepare(activeRuntime))
  expect(result.strategyProtocolHash).toBe(Result.getOrThrow(makeStrategyProtocolHashResult(provenance.strategy)))
  expect(result.strategyProtocolHash).toBe('3a89ed161395b2f7ea106bb7e769695bb84cfb8112452090cd9ac8bb134dff56')
})

test('rejects retired Jev protocols at the only active protocol boundary', () => {
  for (const schemaVersion of [
    'bayn.jev.protocol.v1',
    'bayn.jev.protocol.v2',
    'bayn.jev.protocol.v13',
    'bayn.jev.protocol.v15',
    'bayn.jev.protocol.v18',
    'bayn.jev.protocol.v26',
    'bayn.jev.protocol.v33',
    'bayn.jev.protocol.v34',
  ]) {
    expect(Result.isFailure(decodeJevProtocol({ ...defaultJevProtocolDocument, schemaVersion }))).toBe(true)
  }
})

test('a rehashed custom trade-plan protocol cannot substitute for the approved active document', () => {
  const protocol = Result.getOrThrow(
    decodeJevProtocol({ ...fixtureRuntime.definition.parameters, maximumSymbolWeight: 0.19 }),
  )
  const changed: StrategyRuntime = {
    definition: makeJevDefinition(protocol),
    provenance: Result.getOrThrow(
      makeRuntimeProvenanceResult({
        ...fixtureRuntime.provenance,
        strategy: {
          ...fixtureRuntime.provenance.strategy,
          parameterHash: Result.getOrThrow(canonicalHashV1Result(protocol)),
        },
      }),
    ),
  }
  expect(Result.isFailure(prepare(changed))).toBe(true)
})
