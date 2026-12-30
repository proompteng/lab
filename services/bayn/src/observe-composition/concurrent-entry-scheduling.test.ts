import { describe, expect, spyOn, test } from 'bun:test'
import { InvocationIdParser, type ObjectContext, type ObjectSharedContext } from '@restatedev/restate-sdk'
import { Effect, Exit, Logger, Option, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import {
  AssetClass,
  AssetExchange,
  BrokerRead,
  MarketCalendarObservationSchema,
  PositionSide,
  type BrokerReadShape,
} from '../broker/alpaca/model'
import { readStableBrokerSnapshot } from '../reconciliation/broker-history'
import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import { BrokerEnvironment } from '../broker/identity'
import { makeRuntimeProvenanceResult } from '../contracts'
import { unusedEntryExpiresAt } from '../cycle/entry-admission'
import { CycleState, type AutonomousCycle } from '../cycle/model'
import { makeIntradayCycleDraft } from '../cycle/runner/calendar-decisions'
import { CycleDecisionBuildError } from '../cycle/runner/model'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { CycleStore, type CycleStoreShape } from '../cycle/store/model'
import { advanceExecutionOnce } from '../execution/advance'
import { Authority } from '../execution/contracts'
import {
  decideExecutionControllerActivation,
  type ExecutionControllerState,
} from '../execution/controller'
import {
  ExecutionControllerOutcome,
} from '../execution/controller-status'
import { MarketChangeReason, marketChangedEventId } from '../execution/events'
import { strategyExecutionRiskPolicy } from '../execution/risk-policy'
import { WriterFence } from '../execution/writer-fence'
import { defaultBaynFeatureFlags, resolveBaynFeatureFlagsOverride } from '../feature-flags/catalog'
import { canonicalHashV1Result } from '../hash'
import { JevBatchPlanVersion } from '../jev/batch'
import { JevBatchStore } from '../jev/batch-evaluation'
import { JevInferenceWorkStore } from '../jev/inference-work'
import { nativeJevCycleDraft, nativeJevFixture } from '../jev/native.test-support'
import { decodeJevPortfolio, JevPurpose } from '../jev/portfolio'
import { candidateJevProtocolV60Document, jevBehaviorHash } from '../jev/protocol'
import {
  ConsumedJevAbstentions,
  evaluateJevObservationFromSnapshot,
  jevAbstentionFeatureFlagsKey,
  loadNativeEntryObservation,
  makeConsumedJevAbstentionTracker,
} from '../jev/runtime'
import { xenonEntryFixture } from '../jev/xenon-entry.test-support'
import { regularEquitySessions } from '../market-hours'
import {
  executionActivationAuthorizationHash,
  makeBaynExecutionController,
} from '../restate/restate-execution-controller'
import { IsoDateSchema } from '../schemas'
import { activeStrategyName, makeJevStrategyRuntime } from '../strategy'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import {
  cycleStoreFixture,
  noProtection,
  withFixtureIntentStore,
  withFixtureMutationStore,
} from '../testing/execution-stores.test-support'
import { provenance } from '../testing/runtime-fixtures'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { utcInstantFromEpochMillis } from '../time'
import { CandidateObservationStore } from './candidate-observation'
import { prepareObserveDecisionReads, readObserveDecisionFacts } from './decision-builder'
import { compileObserveStrategyDecision, prepareExecutionSessionBinding } from './decision-builder/entry-observation'
import {
  deriveConcurrentEntryDeferral,
  isConcurrentEntryDeferralValid,
  isDeferrableEntryReadiness,
  reconciliationDeferralContext,
} from './execution-cycle/concurrent-entry-deferral'
import * as boundExecutionModule from './execution-cycle/bound-execution'
import {
  accountId,
  decisionBrokerRead,
  decodeFixtureCycle,
  generationHash,
  heldPosition,
  makeExactReconciliationServices,
  provideJevTestServices,
  reconciliationResultAt,
  withEmptyCandidateObservations,
  withExecutionStores,
} from './observe-composition-harness.test-support'
import { makeRecoveryFirstCycleDriver } from './recovery-driver'

const unexpected = () => Effect.die(new Error('unexpected test call'))
const isoDate = (value: string): typeof IsoDateSchema.Type => Schema.decodeUnknownSync(IsoDateSchema)(value)

const equityCalendar = (date: string, close: '16:00' | '13:00' = '16:00') => {
  const sessionDate = isoDate(date)
  return Schema.decodeUnknownSync(MarketCalendarObservationSchema)(
    Result.getOrThrow(
      normalizeMarketCalendarResult(
        [
          {
            session_open: '0400',
            session_close: close === '13:00' ? '1700' : '2000',
            date: sessionDate,
            open: '09:30',
            close,
          },
        ],
        { start: sessionDate, end: sessionDate },
      ),
    ),
  )
}

const makeXenonV60Runtime = () =>
  makeJevStrategyRuntime(
    candidateJevProtocolV60Document,
    Result.getOrThrow(
      makeRuntimeProvenanceResult({
        ...provenance,
        strategy: {
          name: activeStrategyName,
          behaviorHash: jevBehaviorHash,
          parameterHash: Result.getOrThrow(canonicalHashV1Result(candidateJevProtocolV60Document)),
          parameterSchemaVersion: candidateJevProtocolV60Document.schemaVersion,
        },
      }),
    ),
  )

const makeV60BoundDoc = (policyHash: string, calendar: ReturnType<typeof equityCalendar>, entryRangeEndAt: string) => ({
  mode: 'PAPER' as const,
  contentHash: 'c'.repeat(64),
  bindings: {
    policyHash,
    snapshotId: 'd'.repeat(64),
    decisionMarketData: { rangeEndAt: entryRangeEndAt },
  },
  executionSession: { calendar },
})

const controllerKey = 'a'.repeat(64)
const planHash = 'b'.repeat(64)
const sourceRevision = 'c'.repeat(40)
const producerId = '11111111-1111-4111-8111-111111111111'
const controllerActivation = {
  schemaVersion: 'bayn.execution-controller-activation.v1' as const,
  controllerKey,
  epoch: 1,
  firstSequence: 0,
  planHash,
  sourceRevision,
}
const controllerConfig = {
  controllerKey,
  operationTimeoutMs: 30_000,
  planHash,
  sourceRevision,
  activationAuthorizationHash: Result.getOrThrow(
    executionActivationAuthorizationHash(Buffer.alloc(32, 7).toString('base64url')),
  ),
}

const marketChange = (sequence: number) => ({
  schemaVersion: 'bayn.execution-wakeup.v1' as const,
  _tag: 'MarketChanged' as const,
  sourceRevision,
  eventId: marketChangedEventId(producerId, sequence),
  producerId,
  sequence,
  reason: MarketChangeReason.Data,
})

describe('concurrent entry deferral predicates', () => {
  const calendar = equityCalendar('2026-12-30')
  const draft = nativeJevCycleDraft(candidateJevProtocolV60Document, calendar, accountId, generationHash)
  const createdAt = '2026-12-30T15:31:01.000Z'
  const activeCycle = decodeFixtureCycle({
    ...draft,
    state: CycleState.Active,
    bindings: {},
    stateVersion: 1,
    createdAt,
    updatedAt: createdAt,
  })
  const boundCycle = decodeFixtureCycle({
    ...draft,
    state: CycleState.Active,
    bindings: { snapshotId: 'd'.repeat(64), decisionHash: 'c'.repeat(64) },
    stateVersion: 3,
    createdAt: '2026-12-30T15:30:01.000Z',
    updatedAt: '2026-12-30T15:30:01.000Z',
  })
  const baseRecon = reconciliationResultAt(
    '2026-12-30T15:31:15.000Z',
    0,
    0,
    [heldPosition({ symbol: 'MSFT', quantityAtoms: '1000000000', observedAt: '2026-12-30T15:31:15.000Z' })],
    [],
    Authority.Execution,
  )

  test('never defers in-flight inference or transient source waits', () => {
    const availableAt = '2026-12-30T15:32:01.000Z'
    for (const reason of [
      DecisionReadinessReason.SnapshotUnavailable,
      DecisionReadinessReason.SnapshotStale,
      DecisionReadinessReason.SnapshotCoverage,
      DecisionReadinessReason.ArchiveWatermark,
      DecisionReadinessReason.InferenceExpired,
      DecisionReadinessReason.AccountProtection,
      DecisionReadinessReason.TurnoverBudgetExhausted,
    ] as const) {
      expect(isDeferrableEntryReadiness({ reason, message: 'wait', availableAt })).toBe(false)
    }
    expect(
      isDeferrableEntryReadiness({
        reason: DecisionReadinessReason.ExecutionRiskExpired,
        message: 'expired risk clock',
        availableAt,
        riskClockRejection: {
          schemaVersion: 'bayn.expired-risk-clock-evidence.v1',
        } as never,
      }),
    ).toBe(false)
    expect(
      isDeferrableEntryReadiness(
        { reason: DecisionReadinessReason.DecisionPending, message: 'in-flight', availableAt },
        true,
      ),
    ).toBe(false)
    expect(
      isDeferrableEntryReadiness({
        reason: DecisionReadinessReason.NoEligibleCandidate,
        message: 'missing boundary',
      }),
    ).toBe(false)
    for (const reason of [
      DecisionReadinessReason.SignalWindowObserved,
      DecisionReadinessReason.NoEligibleCandidate,
      DecisionReadinessReason.EntryWindowClosed,
      DecisionReadinessReason.LookbackWarmup,
      DecisionReadinessReason.InferenceUnavailable,
      DecisionReadinessReason.DecisionPending,
    ] as const) {
      expect(isDeferrableEntryReadiness({ reason, message: 'known boundary', availableAt })).toBe(true)
    }
  })

  test('caps active-unbound deferral at unusedEntryExpiresAt and invalidates on state/broker/authority changes', () => {
    const deferral = deriveConcurrentEntryDeferral({
      kind: 'active-unbound',
      cycle: activeCycle,
      readiness: {
        reason: DecisionReadinessReason.SignalWindowObserved,
        message: 'already observed',
        availableAt: '2026-12-30T15:46:01.000Z',
      },
      observedAt: '2026-12-30T15:31:15.000Z',
      boundCycles: [boundCycle],
      reconciliation: baseRecon,
    })
    expect(deferral).toBeDefined()
    expect(deferral!.wakeAt).toBe(utcInstantFromEpochMillis(unusedEntryExpiresAt(activeCycle)))
    const recon = reconciliationDeferralContext(baseRecon)!
    const validInput = {
      nowMs: Date.parse('2026-12-30T15:31:30.000Z'),
      cycleId: activeCycle.identity.cycleId,
      cycleStateVersion: activeCycle.stateVersion,
      unboundExpiresAtMs: unusedEntryExpiresAt(activeCycle),
      boundCycleKey: `${boundCycle.identity.cycleId}:${boundCycle.stateVersion}`,
      reconciliation: recon,
    }
    expect(isConcurrentEntryDeferralValid(deferral, validInput)).toBe(true)
    expect(isConcurrentEntryDeferralValid(deferral, { ...validInput, nowMs: deferral!.wakeAtMs })).toBe(false)
    expect(isConcurrentEntryDeferralValid(deferral, { ...validInput, cycleStateVersion: 2 })).toBe(false)
    expect(isConcurrentEntryDeferralValid(deferral, { ...validInput, boundCycleKey: 'changed' })).toBe(false)
    expect(
      isConcurrentEntryDeferralValid(deferral, { ...validInput, reconciliation: { ...recon, brokerStateHash: 'f'.repeat(64) } }),
    ).toBe(false)
    expect(
      isConcurrentEntryDeferralValid(deferral, { ...validInput, reconciliation: { ...recon, authorityVersion: recon.authorityVersion + 1 } }),
    ).toBe(false)

    // Timestamp-only broker refreshes preserve brokerStateHash; economic changes invalidate it.
    const timestampRefreshed = reconciliationResultAt(
      '2026-12-30T15:31:25.000Z',
      0,
      0,
      [heldPosition({ symbol: 'MSFT', quantityAtoms: '1000000000', observedAt: '2026-12-30T15:31:25.000Z' })],
      [],
      Authority.Execution,
    )
    expect(reconciliationDeferralContext(timestampRefreshed)!.brokerStateHash).toBe(recon.brokerStateHash)
    const equityChanged = {
      ...timestampRefreshed,
      brokerState: {
        ...timestampRefreshed.brokerState,
        account: { ...timestampRefreshed.brokerState.account, equityMicros: '1001000000' },
      },
    }
    expect(reconciliationDeferralContext(equityChanged)!.brokerStateHash).not.toBe(recon.brokerStateHash)
    const positionChanged = reconciliationResultAt(
      '2026-12-30T15:31:25.000Z',
      0,
      0,
      [heldPosition({ symbol: 'MSFT', quantityAtoms: '2000000000', observedAt: '2026-12-30T15:31:25.000Z' })],
      [],
      Authority.Execution,
    )
    expect(reconciliationDeferralContext(positionChanged)!.brokerStateHash).not.toBe(recon.brokerStateHash)
  })
})

describe('Jev runtime abstention consumption, lazy Xenon history, and checkpoint-aware nextAvailableAt', () => {
  test('consumed abstention key isolates feature flags and expires at batch expiresAt', () => {
    const tracker = makeConsumedJevAbstentionTracker()
    const baseKey = jevAbstentionFeatureFlagsKey(defaultBaynFeatureFlags)
    const flippedKey = jevAbstentionFeatureFlagsKey(resolveBaynFeatureFlagsOverride({ xenonObservedRanking: true }))
    expect(baseKey).not.toBe(flippedKey)
    const nowMs = Date.parse('2026-12-30T15:31:02.000Z')
    const expiresAtMs = nowMs + 10_000
    tracker.markConsumed('batch-1', baseKey, expiresAtMs, nowMs)
    expect(tracker.isConsumed('batch-1', baseKey, nowMs + 9_999)).toBe(true)
    expect(tracker.isConsumed('batch-1', flippedKey, nowMs + 100)).toBe(false)
    expect(tracker.isConsumed('batch-1', baseKey, expiresAtMs)).toBe(false)
  })

  test('loadNativeEntryObservation computes next Xenon checkpoint (m=62 -> m=75) and skips loadXenonHistory on already-observed window', async () => {
    const x = xenonEntryFixture(true, 1)
    const calendar = equityCalendar('2026-12-30', '16:00')
    const session = regularEquitySessions(calendar)[0]!
    const openMs = Date.parse(session.openAt)
    const rangeEndAt = utcInstantFromEpochMillis(openMs + 63 * 60_000) // minute 62 (last grace of checkpoint 60)
    const expectedNextCheckpoint = utcInstantFromEpochMillis(openMs + 76 * 60_000 + 1_000) // minute 75 due
    let historyLoads = 0
    const outcome = await Effect.runPromise(
      loadNativeEntryObservation(
        {
          cycleId: x.draft.identity.cycleId,
          authorityGenerationHash: x.observation.payload.authorityGenerationHash,
          protocol: candidateJevProtocolV60Document,
          portfolio: x.portfolio,
        },
        rangeEndAt,
        Effect.die('must not load snapshot for already-observed window'),
        undefined,
        { calendar, sessionDate: isoDate(session.date) },
        undefined,
        Effect.sync(() => {
          historyLoads += 1
          return x.observation.payload.xenonHistory!
        }),
      ).pipe(
        Effect.provideService(CandidateObservationStore, {
          record: unexpected,
          latestJevWindowEnd: () => Effect.succeed(Option.some(rangeEndAt)),
        }),
        Effect.result,
      ),
    )
    expect(historyLoads).toBe(0)
    expect(outcome).toMatchObject({
      _tag: 'Failure',
      failure: {
        _tag: 'JevAwaitingFreshWindow',
        availableAt: expectedNextCheckpoint,
      },
    })
  })

  test('evaluateJevObservationFromSnapshot skips loadXenonHistory on admission-headroom wait and marks in-flight pending wait', async () => {
    const nowMs = Date.parse('2026-09-04T14:31:02.000Z')
    const native = nativeJevFixture(JevPurpose.Entry, utcInstantFromEpochMillis(nowMs))
    let historyLoads = 0
    const tracker = makeConsumedJevAbstentionTracker()
    const runWith = (options: {
      readonly pendingIds?: readonly string[]
      readonly admissionDeadlineAt: number
    }) => {
      const pendingPlan = {
        batchId: 'f'.repeat(64),
        cycleId: native.input.cycleId,
        authorityGenerationHash: native.input.authorityGenerationHash,
        observedAt: utcInstantFromEpochMillis(nowMs),
        expiresAt: utcInstantFromEpochMillis(nowMs + 10_000),
      }
      return Effect.runPromise(
        TestClock.setTime(nowMs).pipe(
          Effect.andThen(
            evaluateJevObservationFromSnapshot(
              { ...native.input, protocol: candidateJevProtocolV60Document },
              native.snapshot.manifest.rangeEndAt,
              Effect.die('must not load snapshot'),
              JevBatchPlanVersion.V8,
              {
                admissionDeadlineAt: options.admissionDeadlineAt,
                featureFlags: defaultBaynFeatureFlags,
                loadXenonHistory: Effect.sync(() => {
                  historyLoads += 1
                  return undefined as never
                }),
              },
            ),
          ),
          Effect.result,
          Effect.provideService(ConsumedJevAbstentions, tracker),
          Effect.provideService(JevBatchStore, {
            read: unexpected,
            pending: () => Effect.succeed(options.pendingIds ?? []),
            begin: unexpected,
            finish: (id) =>
              Effect.succeed(
                id === pendingPlan.batchId
                  ? ({ plan: pendingPlan, result: null } as never)
                  : ({ plan: pendingPlan, result: null } as never),
              ),
            complete: unexpected,
          }),
          Effect.provideService(CandidateObservationStore, {
            record: unexpected,
            latestJevWindowEnd: () => Effect.succeed(Option.none()),
          }),
          provideJevTestServices,
          Effect.provide(TestClock.layer()),
          Effect.provide(Logger.layer([])),
        ),
      )
    }

    const pendingOut = await runWith({ pendingIds: ['f'.repeat(64)], admissionDeadlineAt: nowMs + 60_000 })
    expect(historyLoads).toBe(0)
    expect(pendingOut).toMatchObject({
      _tag: 'Failure',
      failure: {
        _tag: 'JevAwaitingEvidence',
        readiness: DecisionReadinessReason.DecisionPending,
        awaitingDurableInferenceResult: true,
      },
    })

    const headroomOut = await runWith({ admissionDeadlineAt: nowMs + 5_000 })
    expect(historyLoads).toBe(0)
    expect(headroomOut).toMatchObject({
      _tag: 'Failure',
      failure: {
        _tag: 'JevAwaitingEvidence',
        readiness: DecisionReadinessReason.DecisionPending,
        availableAt: utcInstantFromEpochMillis(nowMs + 5_000),
      },
    })
    if (Result.isFailure(headroomOut) && headroomOut.failure._tag === 'JevAwaitingEvidence') {
      expect(headroomOut.failure.awaitingDurableInferenceResult).toBeUndefined()
    }
  })

  test('evaluateJevObservationFromSnapshot ignores a consumed empty abstention batch on resume and falls through to fresh admission check', async () => {
    const nowMs = Date.parse('2026-09-04T14:31:03.000Z')
    const native = nativeJevFixture(JevPurpose.Entry, utcInstantFromEpochMillis(nowMs))
    const batchId = '1'.repeat(64)
    const tracker = makeConsumedJevAbstentionTracker()
    tracker.markConsumed(batchId, jevAbstentionFeatureFlagsKey(defaultBaynFeatureFlags), nowMs + 10_000, nowMs)
    let resumedReadCount = 0
    let loadSnapshotCount = 0

    const outcome = await Effect.runPromise(
      TestClock.setTime(nowMs).pipe(
        Effect.andThen(
          evaluateJevObservationFromSnapshot(
            native.input,
            native.snapshot.manifest.rangeEndAt,
            Effect.sync(() => {
              loadSnapshotCount += 1
              return native.snapshot
            }),
            JevBatchPlanVersion.V8,
            {
              admissionDeadlineAt: nowMs + 5_000,
              featureFlags: defaultBaynFeatureFlags,
            },
          ),
        ),
        Effect.result,
        Effect.provideService(ConsumedJevAbstentions, tracker),
        Effect.provideService(JevInferenceWorkStore, {
          pending: unexpected,
          settleExpired: unexpected,
          read: unexpected,
          claim: unexpected,
          resume: () =>
            Effect.succeed({
              batchId,
              loadSource: Effect.sync(() => {
                resumedReadCount += 1
                return undefined as never
              }),
            }),
        }),
        Effect.provideService(JevBatchStore, {
          read: () => {
            resumedReadCount += 1
            return Effect.die('consumed abstention must not be re-read')
          },
          pending: () => Effect.succeed([]),
          begin: unexpected,
          finish: unexpected,
          complete: unexpected,
        }),
        Effect.provideService(CandidateObservationStore, {
          record: unexpected,
          latestJevWindowEnd: () => Effect.succeed(Option.some(native.snapshot.manifest.rangeEndAt)),
        }),
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
        Effect.provide(Logger.layer([])),
      ),
    )
    expect(resumedReadCount).toBe(0)
    expect(loadSnapshotCount).toBe(0)
    // Falls past resume to admission-headroom wait without restoring the consumed batch.
    expect(outcome).toMatchObject({
      _tag: 'Failure',
      failure: {
        _tag: 'JevAwaitingEvidence',
        readiness: DecisionReadinessReason.DecisionPending,
      },
    })
  })

  test('compileObserveStrategyDecision sets nextWindowDueMs on co-held abstentions, marks batch consumed, and defers reentry derivation', async () => {
    const calendar = equityCalendar('2026-12-30', '16:00')
    const x = xenonEntryFixture(true, 1)
    const strategy = makeXenonV60Runtime()
    const policy = Result.getOrThrow(strategyExecutionRiskPolicy(accountId, strategy, BrokerEnvironment.Sandbox))
    const session = regularEquitySessions(calendar)[0]!
    const openMs = Date.parse(session.openAt)
    const rangeEndAt = utcInstantFromEpochMillis(openMs + 61 * 60_000) // minute 60
    const nextGraceDueAt = utcInstantFromEpochMillis(openMs + 62 * 60_000 + 1_000) // minute 61 due
    const decidedAtMs = openMs + 61 * 60_000 + 2_000
    const decidedAt = utcInstantFromEpochMillis(decidedAtMs)
    const draft = nativeJevCycleDraft(candidateJevProtocolV60Document, calendar, accountId, generationHash)
    const testCycle = decodeFixtureCycle({
      ...draft,
      state: CycleState.Active,
      bindings: {},
      stateVersion: 1,
      createdAt: utcInstantFromEpochMillis(openMs + 61 * 60_000 + 1_000), // covering lease
      updatedAt: utcInstantFromEpochMillis(openMs + 61 * 60_000 + 1_000),
    })
    const query = {
      ...x.query,
      sessionDate: isoDate('2026-12-30'),
      calendar,
      observedAt: decidedAt,
      rangeStartAt: session.openAt,
      rangeEndAt,
      candidateSymbols: candidateJevProtocolV60Document.candidateSymbols,
      symbols: [...new Set([...candidateJevProtocolV60Document.candidateSymbols, 'SPY'])].sort(),
      archiveWatermarks: [],
    }
    const perSymbol = <T>(get: (symbol: string) => T) =>
      Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
    const raw = makeIntradayMomentumTestSnapshot(
      candidateJevProtocolV60Document,
      query,
      perSymbol(() => 0.002),
      100,
      perSymbol(() => 1_000),
    )
    const { snapshot } = streamingFixtureFromRaw(raw, query)
    const coHeld = heldPosition({ symbol: 'MSFT', quantityAtoms: '1000000000', observedAt: decidedAt })
    const baseFacts = reconciliationResultAt(decidedAt, 0, 0, [coHeld], [], Authority.Execution)
    // Deliberately omit sessionFills: if resolveReconciledReentry ran eagerly before observeEntry,
    // this call would fail with OperationalError instead of returning the abstention wait.
    const factsResult = {
      ...baseFacts,
      sessionFills: [],
      riskContext: { ...baseFacts.riskContext, tradingDate: isoDate('2026-12-30') },
    }
    const portfolio = Result.getOrThrow(
      decodeJevPortfolio({
        purpose: JevPurpose.Entry,
        brokerState: factsResult.brokerState,
        concurrentDisjointPositions: true,
      }),
    )
    const input = {
      authorityGenerationHash: generationHash,
      cycle: testCycle,
      executionModel: candidateJevProtocolV60Document.executionModel,
      policy,
      strategy,
      reconcile: Effect.succeed(factsResult),
      decisionFinalizationHeadroomMs: 5_000,
      intradayMarketData: {
        check: Effect.void,
        loadSnapshot: () => Effect.succeed(snapshot as never),
        verifyReference: () => Effect.die('unused'),
      },
    }
    const tracker = makeConsumedJevAbstentionTracker()
    const batchId = '9'.repeat(64)
    const readPrep = Result.getOrThrow(prepareObserveDecisionReads(input))
    const exit = await Effect.runPromiseExit(
      TestClock.setTime(decidedAtMs).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            const read = yield* readObserveDecisionFacts(input, readPrep, Authority.Execution)
            const binding = yield* Effect.fromResult(prepareExecutionSessionBinding(input, read.facts))
            return yield* compileObserveStrategyDecision(
              input,
              read.facts,
              binding,
              Authority.Execution,
              portfolio,
              () =>
                Effect.succeed({
                  snapshot: snapshot as never,
                  decision: {
                    schemaVersion: 'bayn.jev-entry-target.v7',
                    strategyName: 'jev',
                    sessionDate: isoDate('2026-12-30'),
                    decidedAt,
                    selectedSymbols: [],
                    targetWeights: {},
                    exitPolicy: { plans: {} },
                    entryPlanRejections: {},
                    evidence: {
                      observation: { ...x.observation.payload, protocol: candidateJevProtocolV60Document },
                      batchPlan: { batchId, expiresAt: utcInstantFromEpochMillis(decidedAtMs + 10_000) },
                    } as never,
                  } as never,
                }),
            )
          }),
        ),
        Effect.provideService(ConsumedJevAbstentions, tracker),
        Effect.provideService(BrokerRead, {
          ...decisionBrokerRead(calendar as never),
          marketCalendar: () =>
            Effect.succeed({
              value: calendar,
              evidence: { requestId: 'cal', status: 200, contentHash: 'f'.repeat(64), observedAt: decidedAt },
            }),
        }),
        withEmptyCandidateObservations,
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
        Effect.provide(Logger.layer([])),
      ),
    )
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isSuccess(exit)) throw new Error('Co-held abstention must stay armed')
    const error = exit.cause.reasons.length === 1 && exit.cause.reasons[0]?._tag === 'Fail' ? exit.cause.reasons[0].error : undefined
    expect(error).toMatchObject({
      _tag: 'ObserveDecisionAwaitingSignal',
      readiness: {
        reason: DecisionReadinessReason.NoEligibleCandidate,
        availableAt: nextGraceDueAt,
      },
    })
    expect(tracker.isConsumed(batchId, jevAbstentionFeatureFlagsKey(defaultBaynFeatureFlags), decidedAtMs + 1_000)).toBe(
      true,
    )
  })

  test('does not mark a completed Jev batch consumed when selectedSymbols is non-empty and hits a transient wait', async () => {
    const calendar = equityCalendar('2026-12-30', '16:00')
    const x = xenonEntryFixture(true, 1)
    const strategy = makeXenonV60Runtime()
    const policy = Result.getOrThrow(strategyExecutionRiskPolicy(accountId, strategy, BrokerEnvironment.Sandbox))
    const session = regularEquitySessions(calendar)[0]!
    const openMs = Date.parse(session.openAt)
    const rangeEndAt = utcInstantFromEpochMillis(openMs + 61 * 60_000)
    const decidedAtMs = openMs + 61 * 60_000 + 2_000
    const decidedAt = utcInstantFromEpochMillis(decidedAtMs)
    const draft = nativeJevCycleDraft(candidateJevProtocolV60Document, calendar, accountId, generationHash)
    const testCycle = decodeFixtureCycle({
      ...draft,
      state: CycleState.Active,
      bindings: {},
      stateVersion: 1,
      createdAt: utcInstantFromEpochMillis(openMs + 61 * 60_000 + 1_000),
      updatedAt: utcInstantFromEpochMillis(openMs + 61 * 60_000 + 1_000),
    })
    const query = {
      ...x.query,
      sessionDate: isoDate('2026-12-30'),
      calendar,
      observedAt: decidedAt,
      rangeStartAt: session.openAt,
      rangeEndAt,
      candidateSymbols: candidateJevProtocolV60Document.candidateSymbols,
      symbols: [...new Set([...candidateJevProtocolV60Document.candidateSymbols, 'SPY'])].sort(),
      archiveWatermarks: [],
    }
    const perSymbol = <T>(get: (symbol: string) => T) =>
      Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
    const raw = makeIntradayMomentumTestSnapshot(
      candidateJevProtocolV60Document,
      query,
      perSymbol(() => 0.002),
      100,
      perSymbol(() => 1_000),
    )
    const { snapshot } = streamingFixtureFromRaw(raw, query)
    const baseFacts = reconciliationResultAt(decidedAt, 0, 0, [], [], Authority.Execution)
    const factsResult = {
      ...baseFacts,
      sessionFills: [],
      riskContext: { ...baseFacts.riskContext, tradingDate: isoDate('2026-12-30') },
    }
    const portfolio = Result.getOrThrow(
      decodeJevPortfolio({
        purpose: JevPurpose.Entry,
        brokerState: factsResult.brokerState,
        concurrentDisjointPositions: true,
      }),
    )
    const input = {
      authorityGenerationHash: generationHash,
      cycle: testCycle,
      executionModel: candidateJevProtocolV60Document.executionModel,
      policy,
      strategy,
      reconcile: Effect.succeed(factsResult),
      decisionFinalizationHeadroomMs: 5_000,
      intradayMarketData: {
        check: Effect.void,
        loadSnapshot: () => Effect.succeed(snapshot as never),
        verifyReference: () => Effect.die('unused'),
      },
    }
    const tracker = makeConsumedJevAbstentionTracker()
    const batchId = '8'.repeat(64)
    const readPrep = Result.getOrThrow(prepareObserveDecisionReads(input))
    const exit = await Effect.runPromiseExit(
      TestClock.setTime(decidedAtMs).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            const read = yield* readObserveDecisionFacts(input, readPrep, Authority.Execution)
            const binding = yield* Effect.fromResult(prepareExecutionSessionBinding(input, read.facts))
            return yield* compileObserveStrategyDecision(
              input,
              read.facts,
              binding,
              Authority.Execution,
              portfolio,
              () =>
                Effect.succeed({
                  snapshot: snapshot as never,
                  decision: {
                    schemaVersion: 'bayn.jev-entry-target.v7',
                    strategyName: 'jev',
                    sessionDate: isoDate('2026-12-30'),
                    decidedAt,
                    selectedSymbols: ['NVDA'],
                    targetWeights: { NVDA: '0.1' },
                    exitPolicy: { plans: {} },
                    entryPlanRejections: {},
                    evidence: {
                      observation: { ...x.observation.payload, protocol: candidateJevProtocolV60Document },
                      batchPlan: { batchId, expiresAt: utcInstantFromEpochMillis(decidedAtMs + 10_000) },
                    } as never,
                  } as never,
                }),
            )
          }),
        ),
        Effect.provideService(ConsumedJevAbstentions, tracker),
        Effect.provideService(BrokerRead, {
          ...decisionBrokerRead(calendar as never),
          marketCalendar: () =>
            Effect.succeed({
              value: calendar,
              evidence: { requestId: 'cal', status: 200, contentHash: 'f'.repeat(64), observedAt: decidedAt },
            }),
        }),
        withEmptyCandidateObservations,
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
        Effect.provide(Logger.layer([])),
      ),
    )
    expect(Exit.isFailure(exit)).toBe(true)
    expect(tracker.isConsumed(batchId, jevAbstentionFeatureFlagsKey(defaultBaynFeatureFlags), decidedAtMs + 1_000)).toBe(
      false,
    )
  })
})

describe('real recovery driver + Restate controller concurrent entry scheduling', () => {
  const runControllerReplay = async (options: {
    readonly unboundCreatedAt: string
    readonly firstReadinessReason:
      | DecisionReadinessReason.NoEligibleCandidate
      | DecisionReadinessReason.SignalWindowObserved
      | DecisionReadinessReason.SnapshotStale
      | DecisionReadinessReason.DecisionPending
    readonly firstAvailableAt?: string
    readonly awaitingDurableInferenceResult?: true
    readonly mutateBrokerAfterTick?: number
    readonly triggerProtectionExitAfterTick?: number
    readonly discoveryOnly?: boolean
  }) => {
    const calendar = equityCalendar('2026-12-30', '16:00')
    const session = regularEquitySessions(calendar)[0]!
    const openMs = Date.parse(session.openAt)
    const strategy = makeXenonV60Runtime()
    const policy = Result.getOrThrow(strategyExecutionRiskPolicy(accountId, strategy, BrokerEnvironment.Sandbox))
    const policyHash = Result.getOrThrow(canonicalHashV1Result(policy))
    const draft = nativeJevCycleDraft(candidateJevProtocolV60Document, calendar, accountId, generationHash)
    const heldDraft = Result.getOrThrow(
      makeIntradayCycleDraft(
        {
          cycleBindingId: draft.identity.qualificationRunId,
          strategyName: 'jev',
          strategyProtocolHash: draft.identity.strategyProtocolHash,
          accountId,
          executionPolicy: draft.identity.executionPolicy,
        },
        calendar,
        session,
        1,
      ),
    )
    const heldCycle = decodeFixtureCycle({
      ...heldDraft,
      state: CycleState.Active,
      bindings: { snapshotId: 'd'.repeat(64), decisionHash: 'c'.repeat(64) },
      stateVersion: 3,
      createdAt: utcInstantFromEpochMillis(openMs + 61 * 60_000),
      updatedAt: utcInstantFromEpochMillis(openMs + 61 * 60_000),
    })
    const entryDraft = Result.getOrThrow(
      makeIntradayCycleDraft(
        {
          cycleBindingId: draft.identity.qualificationRunId,
          strategyName: 'jev',
          strategyProtocolHash: draft.identity.strategyProtocolHash,
          accountId,
          executionPolicy: draft.identity.executionPolicy,
        },
        calendar,
        session,
        2,
      ),
    )
    let entryCycle: AutonomousCycle | undefined = options.discoveryOnly
      ? undefined
      : decodeFixtureCycle({
          ...entryDraft,
          state: CycleState.Active,
          bindings: {},
          stateVersion: 1,
          createdAt: options.unboundCreatedAt,
          updatedAt: options.unboundCreatedAt,
        })
    let nowMs = Date.parse(options.unboundCreatedAt) + 2_000
    let equityMicros = 100_000_000_000
    let buildDecisionCalls = 0
    let acquireCalls = 0
    let blockedIds: string[] = []
    let protectionChecks = 0
    let protectionExitTriggered = false
    let latestWindowEndCalls = 0
    const observations: unknown[] = []
    let lastAdvanceError: string | undefined
    const services = makeExactReconciliationServices(Authority.Execution)
    const currentReconciliation = () => {
      const at = utcInstantFromEpochMillis(nowMs)
      const base = reconciliationResultAt(
        at,
        0,
        0,
        [heldPosition({ symbol: 'MSFT', quantityAtoms: '1000000000', observedAt: at })],
        [],
        Authority.Execution,
      )
      return {
        ...base,
        brokerState: {
          ...base.brokerState,
          account: { ...base.brokerState.account, equityMicros: String(equityMicros) },
        },
        riskContext: { ...base.riskContext, tradingDate: isoDate('2026-12-30') },
      }
    }
    let lastCutEquityMicros = equityMicros
    let cutGeneration = 1
    const baseAccountRead = services.brokerRead.account
    const executionStore: typeof services.executionStore = {
      ...services.executionStore,
      value: () =>
        Effect.sync(() => ({
          schemaVersion: 'bayn.paper-valuation.v1' as const,
          valuationId: '3'.repeat(64),
          accountId,
          sourceHash: '4'.repeat(64),
          cashMicros: '1000000000',
          longMarketValueMicros: '400000000',
          shortMarketValueMicros: '0',
          equityMicros: String(equityMicros),
          asOf: utcInstantFromEpochMillis(nowMs),
        })),
      readAuthorityState: Effect.sync(() => currentReconciliation().riskContext.authority!),
      reconcile: (id, snapshot) =>
        services.executionStore.reconcile(id, snapshot).pipe(
          Effect.map((result) => ({
            ...result,
            persisted: {
              ...result.persisted,
              reconciliation: {
                ...result.persisted.reconciliation,
                reconciledAt: utcInstantFromEpochMillis(nowMs),
              },
              riskContext: {
                ...result.persisted.riskContext,
                tradingDate: isoDate('2026-12-30'),
              },
            },
          })),
        ),
    }
    const doc = makeV60BoundDoc(policyHash, calendar, utcInstantFromEpochMillis(openMs + 61 * 60_000))
    const store: CycleStoreShape = cycleStoreFixture({
      readDecisionDocument: (id) =>
        Effect.succeed(id === heldCycle.identity.cycleId ? Option.some(doc as never) : Option.none()),
      readAuthoritySlot: () => Effect.succeed(Option.some(entryCycle ?? heldCycle)),
      readUnfinished: () => Effect.succeed(entryCycle === undefined ? [heldCycle] : [heldCycle, entryCycle]),
      acquire: (acquired, at) =>
        Effect.sync(() => {
          acquireCalls += 1
          entryCycle = decodeFixtureCycle({
            ...acquired,
            state: CycleState.Active,
            bindings: {},
            stateVersion: 1,
            createdAt: at,
            updatedAt: at,
          })
          return { cycle: entryCycle, created: true }
        }),
      block: (id, reason, at) =>
        Effect.sync(() => {
          blockedIds.push(id)
          const blocked = decodeFixtureCycle({
            ...entryCycle!,
            state: CycleState.Blocked,
            terminalReason: reason,
            terminalAt: at,
            updatedAt: at,
            stateVersion: entryCycle!.stateVersion + 1,
          })
          entryCycle = undefined
          return { cycle: blocked, changed: true }
        }),
    })
    const freshBrokerRead: BrokerReadShape = {
      ...services.brokerRead,
      account: baseAccountRead.pipe(
        Effect.map((res) => ({
          ...res,
          value: {
            ...res.value,
            equityMicros: String(equityMicros),
            observedAt: utcInstantFromEpochMillis(nowMs),
          },
          evidence: { ...res.evidence, observedAt: utcInstantFromEpochMillis(nowMs) },
        })),
      ),
      positions: services.brokerRead.positions.pipe(
        Effect.map((res) => ({
          ...res,
          value: [
            {
              accountId,
              assetId: '00000000-0000-4000-8000-000000000001',
              symbol: 'MSFT',
              exchange: AssetExchange.Nasdaq,
              assetClass: AssetClass.UsEquity,
              side: PositionSide.Long,
              quantityAtoms: '1000000000',
              averageEntryPriceMicros: '400000000',
              costBasisMicros: '400000000',
              marketPriceMicros: '400000000',
              marketValueMicros: '400000000',
              unrealizedPnlMicros: '0',
              observedAt: utcInstantFromEpochMillis(nowMs),
            },
          ],
          evidence: { ...res.evidence, observedAt: utcInstantFromEpochMillis(nowMs) },
        })),
      ),
      orders: (query) =>
        services.brokerRead.orders(query).pipe(
          Effect.map((res) => ({
            ...res,
            value: [],
            evidence: { ...res.evidence, observedAt: utcInstantFromEpochMillis(nowMs) },
          })),
        ),
      feeActivities: (query) =>
        services.brokerRead.feeActivities(query).pipe(
          Effect.map((res) => ({
            ...res,
            evidence: { ...res.evidence, observedAt: utcInstantFromEpochMillis(nowMs) },
          })),
        ),
      fillActivities: (query) =>
        services.brokerRead.fillActivities(query).pipe(
          Effect.map((res) => ({
            ...res,
            evidence: { ...res.evidence, observedAt: utcInstantFromEpochMillis(nowMs) },
          })),
        ),
      marketCalendar: () =>
        Effect.succeed({
          value: calendar,
          evidence: {
            requestId: 'cal',
            status: 200,
            contentHash: 'f'.repeat(64),
            observedAt: utcInstantFromEpochMillis(nowMs),
          },
        }),
    }
    const brokerRead: BrokerReadShape = {
      ...freshBrokerRead,
      projection: {
        fresh: freshBrokerRead,
        invalidate: Effect.void,
        withMutation: (effect) => effect,
        submissionSnapshot: () => Effect.die('A source wait cannot submit'),
        reconciliationSnapshot: readStableBrokerSnapshot(
          freshBrokerRead,
          Effect.sync(() => utcInstantFromEpochMillis(nowMs)),
        ).pipe(
          Effect.catchTag('ReconciliationError', (cause) => Effect.die(cause)),
          Effect.map((snapshot) => {
            const gen = cutGeneration
            lastCutEquityMicros = equityMicros
            return {
              snapshot,
              cut: {
                generation: gen,
                snapshotHash: String(gen).padStart(64, '0'),
              },
              complete: Effect.void,
            }
          }),
        ),
        isReconciliationCurrent: () => Effect.sync(() => equityMicros === lastCutEquityMicros),
      },
    }
    const mockBound = spyOn(boundExecutionModule, 'executeBoundExecutionCycle')
    mockBound.mockImplementation(() => {
      protectionChecks += 1
      const at = utcInstantFromEpochMillis(nowMs)
      if (protectionExitTriggered) {
        return Effect.succeed({
          _tag: 'Wait' as const,
          observedAt: at,
          waitReason: 'PROTECTION_EXIT_COMMITTED' as const,
        })
      }
      return Effect.succeed({
        _tag: 'Wait' as const,
        observedAt: at,
        waitReason: 'JEV_POSITION_HELD' as const,
        maximumHoldDueAt: utcInstantFromEpochMillis(nowMs + 300_000),
        maximumHoldEvaluatedAt: at,
      })
    })
    const driver = Result.getOrThrow(
      makeRecoveryFirstCycleDriver(
        {
          accountId,
          authorityGenerationHash: generationHash,
          reconciliationIntervalMs: 30_000,
          reconciliationPassTimeoutMs: 30_000,
          strategy,
          intradayMarketData: { check: Effect.void, loadSnapshot: unexpected, verifyReference: unexpected },
        },
        {
          cycleBindingId: heldCycle.identity.qualificationRunId,
          recordPass: (obs) =>
            Effect.sync(() => {
              observations.push(obs)
            }),
        },
        {
          executionModel: candidateJevProtocolV60Document.executionModel,
          executionPolicy: heldCycle.identity.executionPolicy,
          strategyProtocolHash: heldCycle.identity.strategyProtocolHash,
        },
        policy,
        { _tag: 'Mutation', executionProgram: { recordReconciliation: () => Effect.void, invalidateBrokerState: Effect.void } as never },
        () =>
          Effect.gen(function* () {
            buildDecisionCalls += 1
            return yield* new CycleDecisionBuildError({
              failure: 'not-ready',
              message: 'entry wait',
              readiness: {
                reason: options.firstReadinessReason,
                message: 'entry wait',
                ...(options.firstAvailableAt === undefined ? {} : { availableAt: options.firstAvailableAt }),
              },
              ...(options.awaitingDurableInferenceResult === undefined
                ? {}
                : { awaitingDurableInferenceResult: options.awaitingDurableInferenceResult }),
            })
          }),
        'mutation autonomous cycle loop',
      ),
    )

    let state: ExecutionControllerState = Result.getOrThrow(
      decideExecutionControllerActivation(null, controllerActivation),
    ).state
    const privateState = new Map<string, unknown>([['controller', state]])
    const deliveries: { readonly parameter: { readonly sequence: number; readonly epoch: number } }[] = []
    let sendCounter = 0
    const activationToken = Buffer.alloc(32, 7).toString('base64url')
    let wakeForward: ((candidate: unknown) => Promise<void>) | undefined
    const context = {
      key: controllerKey,
      get: async (key: string) => (key === 'controller' ? state : (privateState.get(key) ?? null)),
      set: (key: string, value: unknown) => {
        if (key === 'controller') state = value as ExecutionControllerState
        else privateState.set(key, value)
      },
      clear: (key: string) => {
        if (key !== 'controller') privateState.delete(key)
      },
      run: async <A>(_name: string, fn: () => Promise<A>) => fn(),
      genericSend: (delivery: { readonly parameter: { readonly sequence: number; readonly epoch: number } }) => {
        deliveries.push(delivery)
        sendCounter += 1
        return { invocationId: Promise.resolve(InvocationIdParser.fromString(`inv_test${sendCounter}`)) }
      },
      genericCall: async (delivery: { readonly method: string; readonly parameter: unknown }) => {
        if (delivery.method === 'wake' && wakeForward !== undefined) {
          await wakeForward(delivery.parameter)
        }
        return undefined
      },
      invocation: () => ({ cancel: () => undefined }),
      request: () => ({
        id: 'inv-test',
        headers: new Headers({ authorization: `Bearer ${activationToken}` }),
        attemptCompletedSignal: new AbortController().signal,
      }),
      date: { now: async () => nowMs },
    } as unknown as ObjectContext<never> & ObjectSharedContext<never>

    try {
      const driverInstance = await Effect.runPromise(
        driver.pipe(
          Effect.provideService(BrokerRead, brokerRead),
          Effect.provideService(CycleStore, store),
          withExecutionStores(executionStore),
          withFixtureIntentStore(noProtection),
          withFixtureMutationStore(),
          Effect.provideService(WriterFence, services.writerFence),
          withEmptyCandidateObservations,
          provideJevTestServices,
          Effect.provide(TestClock.layer()),
          Effect.provide(Logger.layer([])),
        ),
      )
      // Run ticks directly through the SAME driverInstance so Ref state persists across Restate ticks.
      const statefulController = (
        makeBaynExecutionController(
          controllerConfig,
          {
            prepareActivation: async () => undefined,
            projectState: async () => undefined,
            log: async (level, message, details) => {
              if (level === 'warning' || level === 'error') {
                lastAdvanceError = JSON.stringify({ level, message, details })
              }
            },
            advance: async (command) => {
              const exit = await Effect.runPromiseExit(
                TestClock.setTime(nowMs).pipe(
                  Effect.andThen(
                    advanceExecutionOnce(command, {
                      advance: driverInstance.advance,
                      nextDelayMs: driverInstance.nextDelayMs,
                    }),
                  ),
                  Effect.provideService(BrokerRead, brokerRead),
                  Effect.provideService(CycleStore, store),
                  withExecutionStores(executionStore),
                  withFixtureIntentStore(noProtection),
                  withFixtureMutationStore(),
                  Effect.provideService(WriterFence, services.writerFence),
                  Effect.provideService(CandidateObservationStore, {
                    record: unexpected,
                    latestJevWindowEnd: () =>
                      Effect.sync(() => {
                        latestWindowEndCalls += 1
                        return options.discoveryOnly &&
                          options.firstAvailableAt !== undefined &&
                          nowMs < Date.parse(options.firstAvailableAt)
                          ? Option.some(utcInstantFromEpochMillis(openMs + 61 * 60_000))
                          : Option.none()
                      }),
                  }),
                  provideJevTestServices,
                  Effect.provide(TestClock.layer()),
                  Effect.provide(Logger.layer([])),
                ),
              )
              if (Exit.isFailure(exit)) {
                lastAdvanceError = `advanceExecutionOnce failed: ${String(exit.cause)}`
                throw new Error(lastAdvanceError)
              }
              const advanced = exit.value
              return {
                completedAt: utcInstantFromEpochMillis(nowMs),
                observation: advanced.observation,
                outcome: {
                  _tag:
                    advanced._tag === 'Blocked'
                      ? ExecutionControllerOutcome.Blocked
                      : advanced._tag === 'Completed'
                        ? ExecutionControllerOutcome.Completed
                        : ExecutionControllerOutcome.Waiting,
                  receiptHash: advanced.receiptHash,
                  nextDelayMs: advanced.nextDelayMs,
                  ...(advanced.nextWakeAt === undefined ? {} : { nextWakeAt: advanced.nextWakeAt }),
                },
              }
            },
          },
          undefined,
          { currentTimeMillisUnsafe: () => nowMs },
        ) as unknown as {
          readonly object: {
            readonly tick: (ctx: ObjectContext<never>, candidate: unknown) => Promise<void>
            readonly wake: (ctx: ObjectContext<never>, candidate: unknown) => Promise<void>
            readonly marketChanged: (
              ctx: ObjectSharedContext<never>,
              candidate: unknown,
            ) => Promise<{ readonly wake: string }>
          }
        }
      ).object
      wakeForward = (candidate) => statefulController.wake(context, candidate)
      const runTick = async (stepMs: number, marketSeq?: number) => {
        nowMs += stepMs
        if (options.mutateBrokerAfterTick !== undefined && state.nextSequence === options.mutateBrokerAfterTick) {
          equityMicros += 1_000_000
          cutGeneration += 1
        }
        if (
          options.triggerProtectionExitAfterTick !== undefined &&
          state.nextSequence === options.triggerProtectionExitAfterTick
        ) {
          protectionExitTriggered = true
        }
        deliveries.length = 0
        if (marketSeq !== undefined) {
          const ack = await statefulController.marketChanged(context, marketChange(marketSeq))
          expect(ack).toEqual({ wake: 'forwarded' })
          expect(deliveries.length).toBeGreaterThanOrEqual(1)
        }
        await statefulController.tick(context, {
          schemaVersion: 'bayn.execution-controller-tick.v1',
          epoch: 1,
          sequence: state.nextSequence,
        })
        if (state.pendingRetry !== undefined) {
          throw new Error(`unexpected pendingRetry=${JSON.stringify(state.pendingRetry)} lastError=${lastAdvanceError}`)
        }
        expect(state.pendingRetry).toBeUndefined()
        expect(state.marketEligibleAt).toBeUndefined()
      }
      const runInferenceCompletedWake = async (stepMs: number, jobId: string) => {
        nowMs += stepMs
        deliveries.length = 0
        await statefulController.wake(context, {
          schemaVersion: 'bayn.execution-wakeup.v1',
          _tag: 'InferenceCompleted',
          sourceRevision,
          eventId: '2'.repeat(64),
          epoch: 1,
          jobId,
          batchId: '3'.repeat(64),
          cycleId: entryCycle!.identity.cycleId,
          authorityGenerationHash: generationHash,
          expiresAt: utcInstantFromEpochMillis(nowMs + 10_000),
          completedAt: utcInstantFromEpochMillis(nowMs),
        })
        expect(deliveries.length).toBeGreaterThanOrEqual(1)
        await statefulController.tick(context, {
          schemaVersion: 'bayn.execution-controller-tick.v1',
          epoch: 1,
          sequence: state.nextSequence,
        })
        if (state.pendingRetry !== undefined) {
          throw new Error(`unexpected pendingRetry=${JSON.stringify(state.pendingRetry)} lastError=${lastAdvanceError}`)
        }
        expect(state.pendingRetry).toBeUndefined()
        expect(state.marketEligibleAt).toBeUndefined()
      }
      return {
        runTick,
        runInferenceCompletedWake,
        restore: () => mockBound.mockRestore(),
        getState: () => state,
        getBuildDecisionCalls: () => buildDecisionCalls,
        getAcquireCalls: () => acquireCalls,
        getBlockedIds: () => blockedIds,
        getProtectionChecks: () => protectionChecks,
        getLatestWindowEndCalls: () => latestWindowEndCalls,
        getObservations: () => observations,
        entryCycleId: entryCycle?.identity.cycleId,
        openMs,
      }
    } catch (error) {
      mockBound.mockRestore()
      throw error
    }
  }

  test('defers repeated SIGNAL_WINDOW_OBSERVED entry rebuilds across 10 ~1Hz market wakes while preserving held position watches and boundary wake', async () => {
    const calendar = equityCalendar('2026-12-30', '16:00')
    const openMs = Date.parse(regularEquitySessions(calendar)[0]!.openAt)
    const createdAt = utcInstantFromEpochMillis(openMs + 61 * 60_000 + 1_000) // 15:31:01Z, expires 15:32:01Z
    const nextWindowDueAt = utcInstantFromEpochMillis(openMs + 62 * 60_000 + 1_000) // 15:32:01Z
    const replay = await runControllerReplay({
      unboundCreatedAt: createdAt,
      firstReadinessReason: DecisionReadinessReason.SignalWindowObserved,
      firstAvailableAt: nextWindowDueAt,
    })
    try {
      await replay.runTick(0) // 15:31:03Z -> builds once, sets deferral
      expect(replay.getBuildDecisionCalls()).toBe(1)
      for (let i = 1; i <= 10; i += 1) {
        await replay.runTick(1_000, i)
      }
      expect(replay.getBuildDecisionCalls()).toBe(1)
      expect(replay.getProtectionChecks()).toBe(11)
      expect(replay.getObservations().slice(1)).toEqual(
        Array.from({ length: 10 }, () => expect.objectContaining({ waitReason: 'JEV_POSITION_HELD' })),
      )
      // Reach exact expiry/boundary -> terminalizes immediately with no extra rebuild before expiry.
      await replay.runTick(48_000) // 15:32:01Z
      expect(replay.getBlockedIds()).toEqual([replay.entryCycleId!])
    } finally {
      replay.restore()
    }

    // Covering lease (availableAt < unusedEntryExpiresAt) rebuilds again once wakeAt is reached.
    const coveringBoundaryAt = utcInstantFromEpochMillis(openMs + 61 * 60_000 + 15_000) // 15:31:15Z
    const covering = await runControllerReplay({
      unboundCreatedAt: createdAt,
      firstReadinessReason: DecisionReadinessReason.NoEligibleCandidate,
      firstAvailableAt: coveringBoundaryAt,
    })
    try {
      await covering.runTick(0) // 15:31:03Z -> builds once, defers to 15:31:15Z
      expect(covering.getBuildDecisionCalls()).toBe(1)
      for (let i = 1; i <= 11; i += 1) {
        await covering.runTick(1_000, i) // 15:31:04Z..15:31:14Z
      }
      expect(covering.getBuildDecisionCalls()).toBe(1)
      await covering.runTick(1_000, 12) // 15:31:15Z -> boundary reached, rebuilds!
      expect(covering.getBuildDecisionCalls()).toBe(2)
    } finally {
      covering.restore()
    }
  })

  test('does not defer in-flight Jev waits or SnapshotStale waits', async () => {
    const calendar = equityCalendar('2026-12-30', '16:00')
    const openMs = Date.parse(regularEquitySessions(calendar)[0]!.openAt)
    const createdAt = utcInstantFromEpochMillis(openMs + 61 * 60_000 + 1_000)
    const nextDue = utcInstantFromEpochMillis(openMs + 62 * 60_000 + 1_000)
    const inflight = await runControllerReplay({
      unboundCreatedAt: createdAt,
      firstReadinessReason: DecisionReadinessReason.DecisionPending,
      firstAvailableAt: nextDue,
      awaitingDurableInferenceResult: true,
    })
    try {
      await inflight.runTick(0)
      await inflight.runTick(1_000, 1)
      await inflight.runInferenceCompletedWake(1_000, 'f'.repeat(64))
      expect(inflight.getBuildDecisionCalls()).toBe(3)
    } finally {
      inflight.restore()
    }

    const stale = await runControllerReplay({
      unboundCreatedAt: createdAt,
      firstReadinessReason: DecisionReadinessReason.SnapshotStale,
      firstAvailableAt: nextDue,
    })
    try {
      await stale.runTick(0)
      await stale.runTick(1_000, 1)
      expect(stale.getBuildDecisionCalls()).toBe(2)
    } finally {
      stale.restore()
    }
  })

  test('broker state change and protection exit trigger immediately invalidate concurrent entry deferral', async () => {
    const calendar = equityCalendar('2026-12-30', '16:00')
    const openMs = Date.parse(regularEquitySessions(calendar)[0]!.openAt)
    const createdAt = utcInstantFromEpochMillis(openMs + 61 * 60_000 + 1_000)
    const nextDue = utcInstantFromEpochMillis(openMs + 62 * 60_000 + 1_000)
    const changed = await runControllerReplay({
      unboundCreatedAt: createdAt,
      firstReadinessReason: DecisionReadinessReason.NoEligibleCandidate,
      firstAvailableAt: nextDue,
      mutateBrokerAfterTick: 2,
    })
    try {
      await changed.runTick(0)
      await changed.runTick(1_000, 1)
      expect(changed.getBuildDecisionCalls()).toBe(1)
      await changed.runTick(1_000, 2) // broker equity changed -> invalidates deferral!
      expect(changed.getBuildDecisionCalls()).toBe(2)
    } finally {
      changed.restore()
    }

    const exitReplay = await runControllerReplay({
      unboundCreatedAt: createdAt,
      firstReadinessReason: DecisionReadinessReason.NoEligibleCandidate,
      firstAvailableAt: nextDue,
      triggerProtectionExitAfterTick: 2,
    })
    try {
      await exitReplay.runTick(0)
      await exitReplay.runTick(1_000, 1)
      expect(exitReplay.getBuildDecisionCalls()).toBe(1)
      await exitReplay.runTick(1_000, 2)
      expect(exitReplay.getObservations().at(-1)).toMatchObject({ waitReason: 'PROTECTION_EXIT_COMMITTED' })
    } finally {
      exitReplay.restore()
    }
  })

  test('concurrent discovery defers redundant ALREADY_TERMINAL checks until boundary then acquires', async () => {
    const calendar = equityCalendar('2026-12-30', '16:00')
    const openMs = Date.parse(regularEquitySessions(calendar)[0]!.openAt)
    const createdAt = utcInstantFromEpochMillis(openMs + 61 * 60_000 + 1_000)
    const nextDue = utcInstantFromEpochMillis(openMs + 62 * 60_000 + 1_000)
    const discovery = await runControllerReplay({
      unboundCreatedAt: createdAt,
      firstReadinessReason: DecisionReadinessReason.SignalWindowObserved,
      firstAvailableAt: nextDue,
      discoveryOnly: true,
    })
    try {
      await discovery.runTick(0) // 15:31:03Z -> ALREADY_TERMINAL, sets discovery deferral to 15:32:01Z
      expect(discovery.getAcquireCalls()).toBe(0)
      for (let i = 1; i <= 5; i += 1) {
        await discovery.runTick(1_000, i)
      }
      expect(discovery.getAcquireCalls()).toBe(0)
      expect(discovery.getProtectionChecks()).toBe(6)
      expect(discovery.getLatestWindowEndCalls()).toBe(1)
      await discovery.runTick(53_000) // 15:32:01Z -> boundary reached, acquires!
      expect(discovery.getAcquireCalls()).toBe(1)
    } finally {
      discovery.restore()
    }
  })
})
