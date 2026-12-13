import { expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import { makeStrategyProtocolHashResult } from '../contracts'
import { canonicalHashV1Result } from '../hash'
import { loadActiveStrategyProtocol } from '../strategy'
import {
  decodeJevProtocol,
  defaultJevProtocolDocument,
  isJevProtocolV48,
  jevBehaviorHash,
  jevDocumentsByVersion,
  JevProtocolSchema,
  usesJevOnlyInference,
  makeV48DeterministicCoreProtocol,
  v48DeterministicCoreIdentity,
  v48DeterministicCoreProtocolDocument as document,
} from './protocol'
import {
  hasBoxChartProtocol,
  hasEquityShortProtocol,
  usesRetainedObstructionNoul,
  usesTimedAlphaFilter,
} from './protocol-features'

test('v48 is registered for shadow and replay only, never a funded chart observation', () => {
  expect(defaultJevProtocolDocument.schemaVersion).toBe('bayn.jev.protocol.v47')
  expect(Result.getOrThrow(loadActiveStrategyProtocol())).toEqual(defaultJevProtocolDocument)
  expect(Schema.is(JevProtocolSchema)(document)).toBe(false)
  expect(jevDocumentsByVersion['bayn.jev.protocol.v48']).toBe(document)
  const protocol = Result.getOrThrow(decodeJevProtocol(makeV48DeterministicCoreProtocol()))
  expect(isJevProtocolV48(protocol)).toBe(true)
  expect(usesJevOnlyInference(protocol)).toBe(true)
  expect(hasBoxChartProtocol(protocol)).toBe(false)
  expect(hasEquityShortProtocol(protocol)).toBe(true)
  expect(usesRetainedObstructionNoul(protocol)).toBe(false)
  expect(usesTimedAlphaFilter(protocol)).toBe(false)
  expect(protocol.sleeves).toEqual(['W81-01', 'W92-06', 'W8-2', 'W9-1'])
  expect(protocol.candidateSymbols).toHaveLength(28)
  expect(protocol.candidateSymbols).not.toContain('SPY')
  expect(protocol.candidateSymbols).not.toContain('QQQ')
  expect(protocol.universe.every((symbol) => !symbol.includes('/'))).toBe(true)
  const { schemaVersion, behaviorHash, parameterHash, protocolHash } = v48DeterministicCoreIdentity
  expect(v48DeterministicCoreIdentity).toEqual({
    schemaVersion: 'bayn.jev.protocol.v48',
    behaviorHash: '476f42f01e9b6f5d989ab130de593e367816a704862b1c876354ffb2ad4ff75a',
    parameterHash: '2db4b004d0c107b89f45f5c13f3a0aae6e3b6733eaa10b4479a8aca4d14de8b8',
    protocolHash: '1cf5103858b662b847f86495b0e6ae22e46910763f8bce91476642c6eb86c008',
  })
  expect(behaviorHash).not.toBe(jevBehaviorHash)
  expect(parameterHash).toBe(Result.getOrThrow(canonicalHashV1Result(protocol)))
  expect(protocolHash).toBe(
    Result.getOrThrow(
      makeStrategyProtocolHashResult({
        name: 'jev',
        behaviorHash,
        parameterHash,
        parameterSchemaVersion: schemaVersion,
      }),
    ),
  )
})

test('a v48 label does not admit modified market, risk, question, execution or calendar parameters', () => {
  for (const patch of [
    { ...defaultJevProtocolDocument, schemaVersion: document.schemaVersion },
    { marketProfiles: defaultJevProtocolDocument.marketProfiles },
    { risk: { ...document.risk, lookback: 14 } },
    { jev: { ...document.jev, questions: {}, minMultiplierBps: 0 } },
    { protection: { ...document.protection, limitSlippageBps: 10 } },
    { extra: true },
    { grossCapBps: 20_001 },
    { hardFlatBeforeCloseMinutes: 0 },
  ])
    expect(Result.isFailure(decodeJevProtocol({ ...document, ...patch }))).toBe(true)
})
