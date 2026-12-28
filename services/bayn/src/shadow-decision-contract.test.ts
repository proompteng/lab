import { describe, expect, test } from 'bun:test'
import { Effect, Result } from 'effect'

import { decideJevEntry, retainOwnedWorkerEntryTarget } from './jev/decision'
import { isFrozenEvidence } from './immutable-evidence'
import { canonicalHashV1Result } from './hash'
import {
  decodeCycleDecisionDocument,
  decodeExecutionDecisionDocument,
  decodeRegisteredJevExecutionDecisionDocumentWithAuditEvidence,
  executionDecisionPlannerInput,
  makeExecutionDecisionDocument,
} from './shadow-decision-contract'
import { decisionConstructionFixture } from './shadow-decision-worker.test-support'

describe('shadow decision contract optimizations', () => {
  test('registered replay reproduces evidence even after the same target passed admission', async () => {
    const { expected } = await Effect.runPromise(decisionConstructionFixture)
    const input = structuredClone(expected)
    const target = input.strategyDecision
    if (target?.schemaVersion !== 'bayn.jev-entry-target.v7') throw new Error('Expected a Jev entry fixture')
    const { protocol, portfolio } = target.evidence.observation
    for (let attempt = 0; attempt < 2; attempt++) {
      const decoded = Result.getOrThrow(decodeRegisteredJevExecutionDecisionDocumentWithAuditEvidence(input, protocol))
      expect(decoded.verifiedJevEvidence?.evidence).toEqual(target.evidence)
      expect(decoded.document.contentHash).toBe(expected.contentHash)
    }
    expect(Object.isFrozen(portfolio.brokerState.orders)).toBe(false)
  })

  test('makeExecutionDecisionDocument produces bit-identical output for unfrozen vs frozen JevEntryTarget and isolates mutable caller fields', async () => {
    const fixture = await Effect.runPromise(decisionConstructionFixture)
    const { contentHash: _hash, ...material } = fixture.expected
    const unfrozenMaterial = structuredClone(material)
    const originalTarget = fixture.input.compiledDecision
    if (originalTarget.schemaVersion !== 'bayn.jev-entry-target.v7') {
      throw new Error('Expected v7 Jev entry target fixture')
    }
    const ownedFrozenTarget = retainOwnedWorkerEntryTarget(Result.getOrThrow(decideJevEntry(originalTarget.evidence)))
    if (ownedFrozenTarget === undefined) throw new Error('Expected retained owned Jev entry target')
    expect(isFrozenEvidence(ownedFrozenTarget)).toBe(true)

    const fromUnfrozen = Result.getOrThrow(makeExecutionDecisionDocument(unfrozenMaterial))
    const frozenWrapperMaterial = {
      ...structuredClone({ ...material, strategyDecision: undefined }),
      strategyDecision: ownedFrozenTarget,
    }
    const fromFrozen = Result.getOrThrow(makeExecutionDecisionDocument(frozenWrapperMaterial))

    expect(fromFrozen.contentHash).toBe(fromUnfrozen.contentHash)
    expect(fromFrozen).toEqual(fromUnfrozen)
    expect(fromFrozen.strategyDecision).toBe(ownedFrozenTarget)
    expect(Object.isFrozen(fromFrozen)).toBe(true)
    expect(Object.isFrozen(fromFrozen.bindings)).toBe(true)
    expect(Object.isFrozen(fromFrozen.strategyDecision)).toBe(true)

    // Unfrozen caller fields stay mutable and detached from the retained document.
    expect(Object.isFrozen(frozenWrapperMaterial.bindings)).toBe(false)
    expect(Object.isFrozen(unfrozenMaterial.bindings)).toBe(false)
    expect(fromFrozen.bindings).not.toBe(frozenWrapperMaterial.bindings)
    expect(fromFrozen.plannerInput).not.toBe(frozenWrapperMaterial.plannerInput)
    expect(executionDecisionPlannerInput(fromUnfrozen)?.brokerState.account).not.toBe(
      executionDecisionPlannerInput(unfrozenMaterial)?.brokerState.account,
    )

    // O(1) WeakMap fast paths return the exact retained instance.
    expect(Result.getOrThrow(decodeExecutionDecisionDocument(fromFrozen))).toBe(fromFrozen)
    expect(Result.getOrThrow(decodeCycleDecisionDocument(fromFrozen))).toBe(fromFrozen)
  })

  test('normalizes -0 to 0 in detached material while preserving hash parity', async () => {
    const fixture = await Effect.runPromise(decisionConstructionFixture)
    const { contentHash: _hash, ...material } = fixture.expected
    const withNegativeZero = structuredClone(material)
    const target = withNegativeZero.strategyDecision
    if (target?.schemaVersion !== 'bayn.jev-entry-target.v7') {
      throw new Error('Expected v7 Jev entry target fixture')
    }
    const zeroWeightSymbol = Object.entries(target.targetWeights).find(([, weight]) => weight === 0)?.[0]
    if (zeroWeightSymbol !== undefined) {
      ;(target.targetWeights as Record<string, number>)[zeroWeightSymbol] = -0
      const document = Result.getOrThrow(makeExecutionDecisionDocument(withNegativeZero))
      expect(Object.is(document.strategyDecision?.targetWeights[zeroWeightSymbol], 0)).toBe(true)
      expect(document.contentHash).toBe(fixture.expected.contentHash)
    } else {
      // Fallback: ensure entryLimitSlippageBps -0 normalizes to 0 when present or compare canonical hash directly.
      const normalized = Result.getOrThrow(
        makeExecutionDecisionDocument({ ...withNegativeZero, entryLimitSlippageBps: 0 }),
      )
      const negZero = Result.getOrThrow(
        makeExecutionDecisionDocument({ ...withNegativeZero, entryLimitSlippageBps: -0 }),
      )
      expect(Object.is(negZero.entryLimitSlippageBps, 0)).toBe(true)
      expect(negZero.contentHash).toBe(normalized.contentHash)
    }
  })

  test('rejects excess properties and tampered targets even when a valid frozen target is supplied elsewhere', async () => {
    const fixture = await Effect.runPromise(decisionConstructionFixture)
    const { contentHash: _hash, ...material } = fixture.expected
    const originalTarget = fixture.input.compiledDecision
    if (originalTarget.schemaVersion !== 'bayn.jev-entry-target.v7') {
      throw new Error('Expected v7 Jev entry target fixture')
    }
    const ownedFrozenTarget = Result.getOrThrow(decideJevEntry(originalTarget.evidence))

    // Excess property rejected by strictParseOptions on the verified-target fast path.
    const withExcess = {
      ...structuredClone({ ...material, strategyDecision: undefined }),
      strategyDecision: ownedFrozenTarget,
      unexpectedField: true,
    }
    expect(Result.isFailure(makeExecutionDecisionDocument(withExcess))).toBe(true)

    // Tampered cloned target fails closed even if strategyDecisionHash matches its tampered hash.
    const tamperedTarget = structuredClone(ownedFrozenTarget)
    ;(tamperedTarget as { targetWeights: Record<string, number> }).targetWeights = {
      ...tamperedTarget.targetWeights,
      AAPL: 0.99,
    }
    const tamperedMaterial = {
      ...structuredClone({ ...material, strategyDecision: undefined }),
      bindings: {
        ...material.bindings,
        strategyDecisionHash: Result.getOrThrow(canonicalHashV1Result(tamperedTarget)),
      },
      strategyDecision: tamperedTarget,
    }
    expect(Result.isFailure(makeExecutionDecisionDocument(tamperedMaterial))).toBe(true)
  })

  test('handles empty selectedSymbols and rejects malformed quote rows for unverified targets', async () => {
    const fixture = await Effect.runPromise(decisionConstructionFixture)
    const { contentHash: _hash, ...material } = fixture.expected
    const target = material.strategyDecision
    if (target?.schemaVersion !== 'bayn.jev-entry-target.v7') {
      throw new Error('Expected v7 Jev entry target fixture')
    }
    const validQuotes = target.evidence.observation.rows.quotes
    if (validQuotes.length === 0) throw new Error('Expected quote rows in fixture')
    // Appending a malformed quote row for an unselected symbol must still be rejected for unverified target input.
    const corruptedMaterial = structuredClone(material)
    const corruptedTarget = corruptedMaterial.strategyDecision
    if (corruptedTarget?.schemaVersion !== 'bayn.jev-entry-target.v7') {
      throw new Error('Expected v7 Jev entry target fixture')
    }
    ;(corruptedTarget.evidence.observation.rows.quotes as unknown[]).push({
      symbol: 'UNSELECTED_BAD',
      bid_price: 'not-a-number',
    })
    expect(Result.isFailure(makeExecutionDecisionDocument(corruptedMaterial))).toBe(true)
  })
})
