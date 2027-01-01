import { describe, expect, test } from 'bun:test'
import { Effect, Exit, Result } from 'effect'
import { TestClock } from 'effect/testing'

import { BrokerReadError, BrokerReadErrorKind } from '../../broker/alpaca/failures'
import { CycleDecisionBuildError, CycleRunnerError } from '../../cycle/runner/model'
import { operationalError, retryableOperationalError } from '../../errors'
import { prepareJevDecisionEvidence } from '../../jev/decision'
import { makeOwnedJevObservation, restoreJevObservation, verifiedObservationSnapshot } from '../../jev/observation'
import { prepareJevTradingSignalBatch } from '../../jev/trading-signals'
import { JevBatchPlanVersion } from '../../jev/batch'
import { xenonEntryFixture } from '../../jev/xenon-entry.test-support'
import { isOwnedMarketSnapshot } from '../../market-data/streaming/snapshot'
import { candidateJevProtocolV59Document } from '../../jev/protocol'
import { makePersistenceDocumentFixture } from '../../system-assessment/decision-persistence.test-support'
import { isProtectedEntryTarget } from '../../strategy/runtime-decision'
import { fixtureStreamingReference } from '../../testing/streaming-market-fixture'
import type { IntradayMarketDataService } from '../../market-data/intraday/model'
import type { CycleDecisionDocument } from '../../shadow-decision-contract'
import { persistenceDocumentFixture } from '../../system-assessment/decision-persistence.test-support'
import { reconciliationResultAt } from '../observe-composition-harness.test-support'
import {
  reconciliationForPreparation,
  reconciliationReusableUntil,
  routeDecisionReconciliationFailure,
  verifyDecisionBindingEvidence,
} from './reconciliation-cache'

const makeCapturingMarketData = () => {
  const seenSnapshots: Parameters<IntradayMarketDataService['verifyReference']>[0][] = []
  const marketData: IntradayMarketDataService = {
    check: Effect.void,
    loadSnapshot: () => Effect.die('Unexpected loadSnapshot'),
    verifyReference: (snapshot) =>
      Effect.sync(() => {
        seenSnapshots.push(snapshot)
      }).pipe(Effect.andThen(fixtureStreamingReference(snapshot))),
  }
  return { marketData, seenSnapshots }
}

const withObservation = (
  document: CycleDecisionDocument,
  observation: unknown,
  bindings?: CycleDecisionDocument['bindings'],
): CycleDecisionDocument => {
  if (!('strategyDecision' in document) || !isProtectedEntryTarget(document.strategyDecision))
    throw new Error('Expected protected entry target')
  return {
    ...document,
    ...(bindings === undefined ? {} : { bindings }),
    strategyDecision: {
      ...document.strategyDecision,
      evidence: {
        ...document.strategyDecision.evidence,
        observation,
      },
    },
  } as CycleDecisionDocument
}

describe('verifyDecisionBindingEvidence identity parity', () => {
  test('reuses verifiedObservationSnapshot only on exact identity match and matches cold document', async () => {
    const coldDocument = await Effect.runPromise(persistenceDocumentFixture)
    if (!isProtectedEntryTarget(coldDocument.strategyDecision)) throw new Error('Expected protected entry target')
    const binding = coldDocument.bindings.decisionMarketData ?? coldDocument.bindings.executionMarketData
    if (binding === undefined || binding.schemaVersion !== 'bayn.execution-market-data-binding.v3')
      throw new Error('Expected streaming decisionMarketData binding')

    const coldCapture = makeCapturingMarketData()
    const coldEvidence = await Effect.runPromise(verifyDecisionBindingEvidence(coldCapture.marketData, coldDocument))
    expect(coldCapture.seenSnapshots.length).toBeGreaterThanOrEqual(1)

    // Restore via the production observation path to obtain an authentic frozen verified observation.
    const restored = Result.getOrThrow(restoreJevObservation(coldDocument.strategyDecision.evidence.observation))
    const verifiedSnapshot = verifiedObservationSnapshot(restored.observation)
    expect(verifiedSnapshot).toBeDefined()
    if (verifiedSnapshot === undefined) return

    const warmDocument = withObservation(coldDocument, restored.observation)
    const warmCapture = makeCapturingMarketData()
    const warmEvidence = await Effect.runPromise(verifyDecisionBindingEvidence(warmCapture.marketData, warmDocument))
    expect(warmEvidence).toEqual(coldEvidence)
    expect(warmCapture.seenSnapshots[0]).toBe(verifiedSnapshot)
  })

  test('falls back and rejects tampered binding fields even when snapshotId, contentHash, and observedAt match', async () => {
    const coldDocument = await Effect.runPromise(persistenceDocumentFixture)
    if (!isProtectedEntryTarget(coldDocument.strategyDecision)) throw new Error('Expected protected entry target')
    const binding = coldDocument.bindings.decisionMarketData
    if (binding === undefined || binding.schemaVersion !== 'bayn.execution-market-data-binding.v3')
      throw new Error('Expected streaming decisionMarketData binding')

    const restored = Result.getOrThrow(restoreJevObservation(coldDocument.strategyDecision.evidence.observation))

    // Tamper streaming.sequence while keeping snapshotId, contentHash, and observedAt unchanged.
    const tamperedDocument = withObservation(coldDocument, restored.observation, {
      ...coldDocument.bindings,
      decisionMarketData: {
        ...binding,
        streaming: {
          ...binding.streaming,
          sequence: binding.streaming.sequence + 1,
        },
      },
    })
    const capture = makeCapturingMarketData()
    const exit = await Effect.runPromiseExit(verifyDecisionBindingEvidence(capture.marketData, tamperedDocument))
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === 'Fail') {
      expect(exit.cause.reasons[0].error.failure).toBe('contract')
    }
    expect(capture.seenSnapshots).toHaveLength(0)
  })

  test('falls back and rejects when decisionMarketDataRows differ from retained observation rows', async () => {
    const coldDocument = await Effect.runPromise(persistenceDocumentFixture)
    if (!isProtectedEntryTarget(coldDocument.strategyDecision)) throw new Error('Expected protected entry target')
    const restored = Result.getOrThrow(restoreJevObservation(coldDocument.strategyDecision.evidence.observation))

    // Clone and corrupt bars inside strategyDecision.evidence.observation.rows (breaks rows === retainedObservation.rows).
    const mutatedRows = {
      ...restored.observation.rows,
      bars: restored.observation.rows.bars.slice(0, -1),
    }
    const tamperedDocument = withObservation(coldDocument, {
      ...restored.observation,
      rows: mutatedRows,
    })
    const capture = makeCapturingMarketData()
    const exit = await Effect.runPromiseExit(verifyDecisionBindingEvidence(capture.marketData, tamperedDocument))
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === 'Fail') {
      expect(exit.cause.reasons[0].error.failure).toBe('contract')
    }
    expect(capture.seenSnapshots).toHaveLength(0)
  })

  test('prepareJevDecisionEvidence preserves owned snapshot identity for verifyDecisionBindingEvidence', async () => {
    const doc = await Effect.runPromise(
      makePersistenceDocumentFixture('jev-native-test', 1, false, candidateJevProtocolV59Document),
    )
    if (doc.strategyDecision?.schemaVersion !== 'bayn.jev-entry-target.v7') {
      throw new Error('Expected Jev entry target')
    }
    const native = xenonEntryFixture(false, 1, 1000, 'jev-native-test')
    const ownedObs = Result.getOrThrow(
      makeOwnedJevObservation({
        cycleId: native.draft.identity.cycleId,
        authorityGenerationHash: 'b'.repeat(64),
        protocol: native.protocol,
        portfolio: native.portfolio,
        snapshot: native.snapshot,
        ...(native.observation.payload.xenonHistory === undefined
          ? {}
          : { xenonHistory: native.observation.payload.xenonHistory }),
        ...(native.observation.payload.equityShortEligibility === undefined
          ? {}
          : { equityShortEligibility: native.observation.payload.equityShortEligibility }),
      }),
    )
    const expiresAt = new Date(
      Date.parse(ownedObs.payload.observedAt) + native.protocol.inferenceValidityMs,
    ).toISOString()
    const batch = Result.getOrThrow(prepareJevTradingSignalBatch(ownedObs, expiresAt, JevBatchPlanVersion.V8))
    const evidence = Result.getOrThrow(
      prepareJevDecisionEvidence(
        batch,
        doc.strategyDecision.evidence.batchResult,
        doc.strategyDecision.evidence.decidedAt,
      ),
    )
    const retainedSnapshot = verifiedObservationSnapshot(evidence.observation)
    expect(retainedSnapshot).toBe(native.snapshot)
    expect(retainedSnapshot !== undefined && isOwnedMarketSnapshot(retainedSnapshot)).toBe(true)
  })
})

describe('reconciliation cache ET trading-date rollover', () => {
  test('invalidates cached and preflight reconciliation passes across ET midnight rollover', async () => {
    // 2026-09-05T03:59:59.000Z is 2026-09-04 23:59:59 EDT (same ET trading day).
    const beforeMidnight = '2026-09-05T03:59:59.000Z'
    const beforeMidnightMs = Date.parse(beforeMidnight)
    // 2026-09-05T04:00:00.000Z is 2026-09-05 00:00:00 EDT (next ET trading day).
    const afterMidnight = '2026-09-05T04:00:00.000Z'
    const afterMidnightMs = Date.parse(afterMidnight)

    const cached = reconciliationResultAt(beforeMidnight)
    const authority = cached.riskContext.authority
    if (authority === null) throw new Error('Expected authority in reconciliation fixture')

    expect(cached.riskContext.tradingDate).toBe('2026-09-04')
    expect(reconciliationReusableUntil(cached, beforeMidnightMs, 30_000, authority)).toBe(beforeMidnightMs + 30_000)
    expect(reconciliationReusableUntil(cached, afterMidnightMs, 30_000, authority)).toBeUndefined()

    const refreshed = reconciliationResultAt(afterMidnight)
    let refreshCalls = 0
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(afterMidnightMs)
        const cache = yield* reconciliationForPreparation(
          cached,
          Effect.sync(() => {
            refreshCalls += 1
            return refreshed
          }),
          Effect.succeed(authority),
          30_000,
        )
        return yield* cache.read
      }).pipe(Effect.provide(TestClock.layer())),
    )

    expect(refreshCalls).toBe(1)
    expect(result).toBe(refreshed)
  })

  test('reconciliationForPreparation skips pre-refresh readAuthority when cache is empty', async () => {
    const nowIso = '2026-09-04T15:00:00.000Z'
    const nowMs = Date.parse(nowIso)
    const refreshed = reconciliationResultAt(nowIso)
    const authority = refreshed.riskContext.authority
    if (authority === null) throw new Error('Expected authority in reconciliation fixture')

    let authorityReads = 0
    let refreshCalls = 0
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(nowMs)
        const cache = yield* reconciliationForPreparation(
          undefined,
          Effect.sync(() => {
            refreshCalls += 1
            return refreshed
          }),
          Effect.sync(() => {
            authorityReads += 1
            return authority
          }),
          30_000,
        )
        expect(yield* cache.read).toBe(refreshed)
        expect(refreshCalls).toBe(1)
        expect(authorityReads).toBe(0)

        const emptyPricingCache = yield* reconciliationForPreparation(
          undefined,
          Effect.sync(() => {
            refreshCalls += 1
            return refreshed
          }),
          Effect.sync(() => {
            authorityReads += 1
            return authority
          }),
          30_000,
        )
        const priced = yield* emptyPricingCache.readForPricing(10_000)
        expect(priced.reconciliation).toBe(refreshed)
        expect(priced.freshUntil).toBe(nowMs + 30_000)
        expect(refreshCalls).toBe(2)
        // Only the post-refresh authority recheck runs (pre-refresh readAuthority skipped on Empty state).
        expect(authorityReads).toBe(1)
      }).pipe(Effect.provide(TestClock.layer())),
    )
  })
})

describe('routeDecisionReconciliationFailure classification', () => {
  test('routes retryable ObservationPending from build-decision to reconcile while preserving NO_ADMISSIBLE_CUT and real failures', () => {
    const pendingError = new CycleRunnerError({
      operation: 'build-decision',
      failure: 'market-data',
      message: 'same-pass broker reconciliation read failed',
      cause: new CycleDecisionBuildError({
        failure: 'market-data',
        message: 'same-pass broker reconciliation read failed',
        cause: retryableOperationalError({
          component: 'market-data',
          operation: 'reconciliation',
          message: 'same-pass broker reconciliation read failed',
          cause: new BrokerReadError({
            operation: 'preflight',
            kind: BrokerReadErrorKind.ObservationPending,
            retryable: true,
            message: 'Broker observation is awaiting a fresh post-mutation cut',
          }),
        }),
      }),
    })
    expect(routeDecisionReconciliationFailure(pendingError).operation).toBe('reconcile')

    const missingCutError = new CycleRunnerError({
      operation: 'build-decision',
      failure: 'market-data',
      message: 'same-pass broker reconciliation read failed',
      cause: new CycleDecisionBuildError({
        failure: 'market-data',
        message: 'same-pass broker reconciliation read failed',
        cause: retryableOperationalError({
          component: 'market-data',
          operation: 'reconciliation',
          message: 'same-pass broker reconciliation read failed',
          cause: new BrokerReadError({
            operation: 'preflight',
            kind: BrokerReadErrorKind.Timeout,
            retryable: true,
            observationFailure: 'NO_ADMISSIBLE_CUT',
            message: 'Broker observation rejected',
          }),
        }),
      }),
    })
    expect(routeDecisionReconciliationFailure(missingCutError)).toBe(missingCutError)

    const nonRetryablePending = new CycleRunnerError({
      operation: 'build-decision',
      failure: 'market-data',
      message: 'same-pass broker reconciliation read failed',
      cause: new CycleDecisionBuildError({
        failure: 'market-data',
        message: 'same-pass broker reconciliation read failed',
        cause: operationalError({
          component: 'market-data',
          operation: 'reconciliation',
          message: 'same-pass broker reconciliation read failed',
          cause: new BrokerReadError({
            operation: 'preflight',
            kind: BrokerReadErrorKind.ObservationPending,
            retryable: false,
            message: 'non-retryable observation failure',
          }),
        }),
      }),
    })
    expect(routeDecisionReconciliationFailure(nonRetryablePending)).toBe(nonRetryablePending)

    const transportError = new CycleRunnerError({
      operation: 'build-decision',
      failure: 'market-data',
      message: 'same-pass broker reconciliation read failed',
      cause: new CycleDecisionBuildError({
        failure: 'market-data',
        message: 'same-pass broker reconciliation read failed',
        cause: retryableOperationalError({
          component: 'market-data',
          operation: 'reconciliation',
          message: 'same-pass broker reconciliation read failed',
          cause: new BrokerReadError({
            operation: 'account',
            kind: BrokerReadErrorKind.Transport,
            retryable: true,
            message: 'upstream socket reset',
          }),
        }),
      }),
    })
    expect(routeDecisionReconciliationFailure(transportError)).toBe(transportError)
  })
})
