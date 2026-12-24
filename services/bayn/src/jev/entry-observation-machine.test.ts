import { describe, expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { Clock, Effect, Layer, Logger, Option, Result } from 'effect'
import { TestClock } from 'effect/testing'
import { initialTransition, transition, type AnyStateMachine, type EventFrom } from 'xstate'

import { CycleState, type AutonomousCycle } from '../cycle/model'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { IntradaySnapshotPurpose, type IntradayMarketDataService } from '../market-data/intraday/model'
import { regularEquitySessions } from '../market-hours'
import { CandidateObservationStore } from '../observe-composition/candidate-observation'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { utcInstantFromEpochMillis } from '../time'
import { JevBatchPlanVersion } from './batch'
import { JevBatchStore, classifyJevBatchAdmission, type JevBatchAdmission } from './batch-evaluation'
import { JevClient } from './client'
import { entryInferenceFixtureLayer, entryProviderFixture } from './entry-inference.test-support'
import {
  jevEntryObservationMachine,
  jevPositionManagementMachine,
  startJevEntryObservation,
  startJevPositionManagement,
  stepJevEntryObservation,
  stepJevPositionManagement,
  type JevBatchAdmissionKind,
  type JevEntryObservationEvent,
  type JevEntryObservationSnapshot,
  type JevPositionManagementEvent,
} from './entry-observation-machine'
import { JevEvaluationStore } from './evaluation'
import { JevExitReason } from './exit'
import { JevInferenceWorkStore } from './inference-work'
import { nativeJevDecisionEvidence, nativeJevFixture } from './native.test-support'
import { restoreJevObservation } from './observation'
import { JevPositionStore, JevPurpose, decodeJevPortfolio } from './portfolio'
import { candidateJevProtocolV55Document, decodeJevProtocol } from './protocol'
import {
  evaluateJevObservationFromSnapshot,
  evaluateJevPositionManagement,
  jevBreadthRegimeQuery,
  jevPricingQuery,
} from './runtime'
import { makeJevTradingSignalBatch } from './trading-signals'

const exploreMachine = <M extends AnyStateMachine>(
  machine: M,
  events: readonly EventFrom<M>[],
  check?: (
    before: ReturnType<M['getInitialSnapshot']>,
    event: EventFrom<M>,
    after: ReturnType<M['getInitialSnapshot']>,
  ) => void,
) => {
  const logic: AnyStateMachine = machine
  const [initial, initialActions] = initialTransition(logic)
  expect(initialActions).toHaveLength(0)

  const stateKey = (snapshot: ReturnType<M['getInitialSnapshot']>) => JSON.stringify([snapshot.value, snapshot.context])

  const visited = new Map<string, ReturnType<M['getInitialSnapshot']>>()
  const visitedValues = new Set<unknown>()
  const coveredEdges = new Set<ReturnType<M['getTransitionData']>[number]>()
  const typedInitial = initial as ReturnType<M['getInitialSnapshot']>
  const queue: ReturnType<M['getInitialSnapshot']>[] = [typedInitial]
  visited.set(stateKey(typedInitial), typedInitial)
  visitedValues.add(typedInitial.value)

  while (queue.length > 0) {
    const current = queue.shift()!
    for (const event of events) {
      if (current.status !== 'done') {
        for (const edge of machine.getTransitionData(current, event)) {
          coveredEdges.add(edge)
        }
      }
      const [next, executable] = transition(logic, current, event)
      expect(executable).toHaveLength(0)
      const typedNext = next as ReturnType<M['getInitialSnapshot']>
      if (current.status === 'done') {
        expect(typedNext).toBe(current)
      }
      check?.(current, event, typedNext)
      const key = stateKey(typedNext)
      visitedValues.add(typedNext.value)
      if (!visited.has(key)) {
        visited.set(key, typedNext)
        queue.push(typedNext)
      }
    }
  }

  const allDeclaredEdges = Object.values(machine.states).flatMap((state) =>
    [...state.transitions.values()].flatMap((group) => group),
  )
  const allStateValues = Object.keys(machine.states)
  return { visited, visitedValues, coveredEdges, allDeclaredEdges, allStateValues }
}

describe('Machine #20a: jevEntryObservationMachine', () => {
  const entryAlphabet: readonly JevEntryObservationEvent[] = [
    { type: 'RESUMED_COMPLETED_BATCH' },
    { type: 'RESUMED_BATCH_EXPIRED', batchConsumed: false, reason: 'BatchValidityExpired' },
    { type: 'RESUMED_BATCH_EXPIRED', batchConsumed: true, reason: 'ResumedBatchMismatch' },
    { type: 'ADMISSION_WINDOW_EXPIRED' },
    { type: 'NO_ELIGIBLE_CANDIDATE' },
    { type: 'BATCH_ADMITTED', admissionKind: 'DeferredToDurableWorker' },
    { type: 'BATCH_ADMITTED', admissionKind: 'ClaimedForLocalEvaluation' },
    { type: 'BATCH_ADMITTED', admissionKind: 'AlreadyCompleted' },
    { type: 'DISPATCH_DEFERRED' },
    { type: 'DISPATCH_LOCAL_EVALUATION' },
    { type: 'USE_ALREADY_COMPLETED' },
    { type: 'DEFERRED_RESULT_READY' },
    { type: 'DEFERRED_RESULT_NO_ENTRY' },
    { type: 'EVALUATION_COMPLETED' },
    { type: 'EVALUATION_NO_ENTRY' },
    { type: 'BATCH_EXPIRED', batchConsumed: false, reason: 'BatchValidityExpired' },
    { type: 'BATCH_EXPIRED', batchConsumed: true, reason: 'BatchValidityExpired' },
    { type: 'START_FRESH_OBSERVATION', windowOpen: true },
    { type: 'START_FRESH_OBSERVATION', windowOpen: false },
    { type: 'OBSERVATION_WINDOW_CLOSED' },
  ]

  test('exhaustive model check covers 100% of states & edges with zero I/O actions and enforces safety invariants', () => {
    const result = exploreMachine(jevEntryObservationMachine, entryAlphabet, (before, event, after) => {
      // Discriminated admission invariant: BatchAdmitted only accepts the dispatch matching admissionKind.
      if (before.value === 'BatchAdmitted') {
        if (event.type === 'DISPATCH_DEFERRED' && before.context.admissionKind !== 'DeferredToDurableWorker') {
          expect(after.value).toBe('BatchAdmitted')
        }
        if (
          event.type === 'DISPATCH_LOCAL_EVALUATION' &&
          before.context.admissionKind !== 'ClaimedForLocalEvaluation'
        ) {
          expect(after.value).toBe('BatchAdmitted')
        }
        if (event.type === 'USE_ALREADY_COMPLETED' && before.context.admissionKind !== 'AlreadyCompleted') {
          expect(after.value).toBe('BatchAdmitted')
        }
      }

      // Expired batch restart invariant:
      // - Unconsumed expired batch with open window MUST transition cleanly to Observing.
      // - Consumed expired batch MUST NOT restart observation (prevents duplicate paid inference).
      if (before.value === 'Expired' && event.type === 'START_FRESH_OBSERVATION') {
        if (!before.context.batchConsumed && event.windowOpen) {
          expect(after.value).toBe('Observing')
          expect(after.context).toEqual({
            admissionKind: null,
            batchConsumed: false,
            expiredReason: null,
          })
        } else {
          expect(after.value).toBe('Expired')
        }
      }
    })

    for (const stateName of result.allStateValues) {
      expect(result.visitedValues.has(stateName)).toBe(true)
    }
    expect(result.coveredEdges.size).toBe(result.allDeclaredEdges.length)
  })

  test('discriminated batch admission routes each admissionKind exclusively to its matching target state', () => {
    const cases: readonly {
      readonly kind: JevBatchAdmissionKind
      readonly expectedEvent: JevEntryObservationEvent
      readonly expectedTarget: JevEntryObservationSnapshot['value']
      readonly rejectedEvents: readonly JevEntryObservationEvent[]
    }[] = [
      {
        kind: 'DeferredToDurableWorker',
        expectedEvent: { type: 'DISPATCH_DEFERRED' },
        expectedTarget: 'AwaitingDeferredProvider',
        rejectedEvents: [{ type: 'DISPATCH_LOCAL_EVALUATION' }, { type: 'USE_ALREADY_COMPLETED' }],
      },
      {
        kind: 'ClaimedForLocalEvaluation',
        expectedEvent: { type: 'DISPATCH_LOCAL_EVALUATION' },
        expectedTarget: 'Evaluating',
        rejectedEvents: [{ type: 'DISPATCH_DEFERRED' }, { type: 'USE_ALREADY_COMPLETED' }],
      },
      {
        kind: 'AlreadyCompleted',
        expectedEvent: { type: 'USE_ALREADY_COMPLETED' },
        expectedTarget: 'DecisionReady',
        rejectedEvents: [{ type: 'DISPATCH_DEFERRED' }, { type: 'DISPATCH_LOCAL_EVALUATION' }],
      },
    ]

    for (const c of cases) {
      const admitted = stepJevEntryObservation(startJevEntryObservation(), {
        type: 'BATCH_ADMITTED',
        admissionKind: c.kind,
      })
      expect(admitted.value).toBe('BatchAdmitted')
      for (const rejected of c.rejectedEvents) {
        expect(stepJevEntryObservation(admitted, rejected).value).toBe('BatchAdmitted')
      }
      expect(stepJevEntryObservation(admitted, c.expectedEvent).value).toBe(c.expectedTarget)
    }
  })

  test('classifyJevBatchAdmission maps ambiguous dispatches: null | [] into explicit discriminated variants', () => {
    const source = nativeJevFixture()
    const evidence = nativeJevDecisionEvidence(source)
    const plan = evidence.batchPlan

    const completed: JevBatchAdmission = { plan, result: evidence.batchResult, dispatches: null }
    expect(classifyJevBatchAdmission(completed)).toEqual({
      kind: 'AlreadyCompleted',
      plan,
      result: evidence.batchResult,
    })

    const deferred: JevBatchAdmission = { plan, result: null, dispatches: null }
    expect(classifyJevBatchAdmission(deferred)).toEqual({
      kind: 'DeferredToDurableWorker',
      plan,
    })

    const recoveryFinish: JevBatchAdmission = { plan, result: null, dispatches: [] }
    expect(classifyJevBatchAdmission(recoveryFinish)).toEqual({
      kind: 'ClaimedForLocalEvaluation',
      plan,
      dispatches: [],
      requiresFinishRecovery: true,
    })
  })

  test('unsettled pending batch returned by store.finish preserves the source boundary without loading a new snapshot', async () => {
    const earlierFixture = nativeJevFixture(JevPurpose.Entry, '2026-09-04T14:30:10.000Z')
    const fixture = nativeJevFixture(JevPurpose.Entry, '2026-09-04T14:30:32.000Z')
    const now = Date.parse(fixture.observation.payload.observedAt)
    const pendingPlan = Result.getOrThrow(
      makeJevTradingSignalBatch({
        observation: earlierFixture.observation.payload,
        expiresAt: utcInstantFromEpochMillis(
          Date.parse(earlierFixture.observation.payload.observedAt) + earlierFixture.protocol.inferenceValidityMs,
        ),
        planVersion: JevBatchPlanVersion.V8,
      }),
    )

    let snapshotLoads = 0
    let beginCalls = 0
    const result = await Effect.runPromise(
      TestClock.setTime(now).pipe(
        Effect.andThen(
          evaluateJevObservationFromSnapshot(
            fixture.input,
            fixture.snapshot.manifest.rangeEndAt,
            Effect.sync(() => {
              snapshotLoads += 1
              return fixture.snapshot
            }),
            JevBatchPlanVersion.V8,
            { admissionDeadlineAt: now + fixture.protocol.inferenceValidityMs + 10_000 },
          ),
        ),
        Effect.result,
        Effect.provideService(JevBatchStore, {
          pending: () => Effect.succeed([pendingPlan.batchId]),
          finish: () => Effect.succeed({ plan: pendingPlan, result: null }),
          read: () => Effect.die('Should not read old batch'),
          begin: ({ plan }) =>
            Effect.sync(() => {
              beginCalls += 1
              return { plan, result: null, dispatches: null }
            }),
          complete: () => Effect.die('Deferred provider owns completion'),
        }),
        Effect.provideService(CandidateObservationStore, {
          record: () => Effect.die('Batch store owns observation admission'),
          latestJevWindowEnd: () => Effect.succeed(Option.none()),
        }),
        Effect.provideService(JevEvaluationStore, {
          read: () => Effect.die('No direct evaluation read'),
          recordAll: () => Effect.die('No direct evaluation write'),
          abandon: () => Effect.die('No abandonment'),
        }),
        Effect.provideService(JevClient, entryProviderFixture({ evaluate: () => Effect.die('Deferred') })),
        Effect.provide(entryInferenceFixtureLayer),
        Effect.provide(TestClock.layer()),
        Effect.provide(Logger.layer([])),
        Effect.provide(NodeServices.layer),
      ),
    )

    expect(snapshotLoads).toBe(0)
    expect(beginCalls).toBe(0)
    expect(result).toMatchObject({
      failure: {
        _tag: 'JevAwaitingEvidence',
        readiness: DecisionReadinessReason.DecisionPending,
        availableAt: pendingPlan.expiresAt,
      },
    })
  })

  test('unconsumed expired resumed batch restarts cleanly into a fresh observation when admission window is open', async () => {
    const earlierFixture = nativeJevFixture(JevPurpose.Entry, '2026-09-04T14:30:10.000Z')
    const fixture = nativeJevFixture(JevPurpose.Entry, '2026-09-04T14:30:32.000Z')
    const now = Date.parse(fixture.observation.payload.observedAt)
    const expiredPlan = Result.getOrThrow(
      makeJevTradingSignalBatch({
        observation: earlierFixture.observation.payload,
        expiresAt: utcInstantFromEpochMillis(
          Date.parse(earlierFixture.observation.payload.observedAt) + earlierFixture.protocol.inferenceValidityMs,
        ),
        planVersion: JevBatchPlanVersion.V8,
      }),
    )
    const restored = Result.getOrThrow(restoreJevObservation(earlierFixture.observation.payload))

    let snapshotLoads = 0
    let beginCalls = 0
    const result = await Effect.runPromise(
      TestClock.setTime(now).pipe(
        Effect.andThen(
          evaluateJevObservationFromSnapshot(
            fixture.input,
            fixture.snapshot.manifest.rangeEndAt,
            Effect.sync(() => {
              snapshotLoads += 1
              return fixture.snapshot
            }),
            JevBatchPlanVersion.V8,
            { admissionDeadlineAt: now + fixture.protocol.inferenceValidityMs + 10_000 },
          ),
        ),
        Effect.result,
        Effect.provideService(JevInferenceWorkStore, {
          pending: () => Effect.die('unused'),
          settleExpired: () => Effect.die('unused'),
          read: () => Effect.die('unused'),
          claim: () => Effect.die('unused'),
          resume: () => Effect.succeed({ batchId: expiredPlan.batchId, loadSource: Effect.succeed(restored) }),
        }),
        Effect.provideService(JevBatchStore, {
          read: () => Effect.succeed({ plan: expiredPlan, result: null }),
          pending: () => Effect.succeed([]),
          finish: () => Effect.die('no pending finish'),
          begin: ({ plan }) =>
            Effect.sync(() => {
              beginCalls += 1
              return { plan, result: null, dispatches: null }
            }),
          complete: () => Effect.die('Deferred'),
        }),
        Effect.provideService(CandidateObservationStore, {
          record: () => Effect.die('Batch store owns observation admission'),
          latestJevWindowEnd: () => Effect.succeed(Option.none()),
        }),
        Effect.provideService(JevEvaluationStore, {
          read: () => Effect.die('unused'),
          recordAll: () => Effect.die('unused'),
          abandon: () => Effect.die('unused'),
        }),
        Effect.provideService(JevClient, entryProviderFixture({ evaluate: () => Effect.die('Deferred') })),
        Effect.provide(entryInferenceFixtureLayer),
        Effect.provide(TestClock.layer()),
        Effect.provide(Logger.layer([])),
        Effect.provide(NodeServices.layer),
      ),
    )

    expect(snapshotLoads).toBe(1)
    expect(beginCalls).toBe(1)
    expect(result).toMatchObject({
      failure: {
        _tag: 'JevAwaitingEvidence',
        readiness: DecisionReadinessReason.DecisionPending,
      },
    })
  })
})

describe('Machine #20b: jevPositionManagementMachine', () => {
  const positionAlphabet: readonly JevPositionManagementEvent[] = [
    { type: 'PROTECTION_RELEASED' },
    { type: 'MAXIMUM_HOLD_DUE', brokerEvidenceFresh: true },
    { type: 'MAXIMUM_HOLD_DUE', brokerEvidenceFresh: false },
    { type: 'BEGIN_EXIT_EVALUATION' },
    { type: 'PROTECTIVE_STOP_CROSSED' },
    { type: 'PROFIT_TARGET_CROSSED' },
    { type: 'XENON_PHASE_CLOSE_DUE' },
    { type: 'XENON_UNMATCHED_OPENING' },
    { type: 'XENON_REBALANCE_TRIGGERED' },
    { type: 'REGIME_FLIP_DETECTED', snapshotStale: false },
    { type: 'REGIME_FLIP_DETECTED', snapshotStale: true },
    { type: 'SNAPSHOT_STALE' },
    { type: 'SNAPSHOT_RECOVERED' },
    { type: 'POSITION_HELD', maximumHoldDue: false, brokerEvidenceFresh: true },
    { type: 'POSITION_HELD', maximumHoldDue: true, brokerEvidenceFresh: true },
    { type: 'POSITION_HELD', maximumHoldDue: true, brokerEvidenceFresh: false },
    { type: 'BROKER_RECONCILED' },
  ]

  test('exhaustive model check covers 100% of states & edges and proves MaximumHold preemption + RegimeFlipExit staleness safety', () => {
    const result = exploreMachine(jevPositionManagementMachine, positionAlphabet, (before, event, after) => {
      if (event.type === 'XENON_UNMATCHED_OPENING' && before.value === 'EvaluatingExit') {
        expect(after.value).toBe('ExitRequired')
        expect(after.context.exitReason).toBe('XENON_UNMATCHED_OPENING')
      }
      // INVARIANT 1: MaximumHold deadline ALWAYS preempts SnapshotStale and NEVER downgrades to Held or WaitingSnapshotStale.
      if (event.type === 'MAXIMUM_HOLD_DUE' && before.status !== 'done' && before.value !== 'WaitingReconciliation') {
        expect(after.value).not.toBe('Held')
        expect(after.value).not.toBe('WaitingSnapshotStale')
        if (event.brokerEvidenceFresh) {
          expect(after.value).toBe('ExitRequired')
          expect(after.context.exitReason).toBe('MAXIMUM_HOLD')
        } else {
          expect(after.value).toBe('WaitingReconciliation')
          expect(after.context.maximumHoldDue).toBe(true)
        }
      }

      // INVARIANT 2: POSITION_HELD while maximumHoldDue NEVER downgrades to Held or WaitingSnapshotStale.
      if (before.value === 'EvaluatingExit' && event.type === 'POSITION_HELD' && event.maximumHoldDue) {
        expect(after.value).not.toBe('Held')
        expect(after.value).not.toBe('WaitingSnapshotStale')
        if (event.brokerEvidenceFresh) {
          expect(after.value).toBe('ExitRequired')
          expect(after.context.exitReason).toBe('MAXIMUM_HOLD')
        } else {
          expect(after.value).toBe('WaitingReconciliation')
        }
      }

      // INVARIANT 3: RegimeFlipExit is NEVER emitted on SnapshotStale or from WaitingSnapshotStale.
      if (event.type === 'REGIME_FLIP_DETECTED') {
        if (before.value === 'WaitingSnapshotStale') {
          expect(after.value).toBe('WaitingSnapshotStale')
          expect(after.context.exitReason).toBeNull()
        } else if (before.value === 'EvaluatingExit' && (before.context.snapshotStale || event.snapshotStale)) {
          expect(after.value).toBe('WaitingSnapshotStale')
          expect(after.context.exitReason).toBeNull()
        } else if (before.value === 'EvaluatingExit') {
          expect(after.value).toBe('ExitRequired')
          expect(after.context.exitReason).toBe('REGIME_FLIP_EXIT')
        }
      }
    })

    for (const stateName of result.allStateValues) {
      expect(result.visitedValues.has(stateName)).toBe(true)
    }
    expect(result.coveredEdges.size).toBe(result.allDeclaredEdges.length)
  })

  test('MaximumHold immediately preempts WaitingSnapshotStale without returning to Held', () => {
    let state = startJevPositionManagement()
    state = stepJevPositionManagement(state, { type: 'BEGIN_EXIT_EVALUATION' })
    state = stepJevPositionManagement(state, { type: 'SNAPSHOT_STALE' })
    expect(state.value).toBe('WaitingSnapshotStale')
    // Regime flip while stale is ignored
    state = stepJevPositionManagement(state, { type: 'REGIME_FLIP_DETECTED', snapshotStale: false })
    expect(state.value).toBe('WaitingSnapshotStale')
    expect(state.context.exitReason).toBeNull()
    // MaximumHold preempts WaitingSnapshotStale directly into ExitRequired(MAXIMUM_HOLD)
    state = stepJevPositionManagement(state, { type: 'MAXIMUM_HOLD_DUE', brokerEvidenceFresh: true })
    expect(state.value).toBe('ExitRequired')
    expect(state.context.exitReason).toBe('MAXIMUM_HOLD')
  })

  test('runtime evaluateJevPositionManagement never emits RegimeFlipExit on SnapshotStale and always preempts with MaximumHold when due', async () => {
    const v55 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV55Document))
    const { calendar, sessionDate } = streamingFixtureRequest()
    const session = regularEquitySessions(calendar).find((day) => day.date === sessionDate)!
    const at = (minute: number, seconds = 2) =>
      new Date(Date.parse(session.openAt) + minute * 60_000 + seconds * 1000).toISOString()

    const makeScenario = (observedAt: string, firstFillAt: string) => {
      const fixture = nativeJevFixture(JevPurpose.Manage, observedAt, 'paper', candidateJevProtocolV55Document)
      const original = fixture.portfolio
      if (original.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
      const base = original.exitPolicy.plans['AAPL']
      if (base?.schemaVersion !== 'bayn.jev-funded-exit-plan.v4') throw new Error('Expected long plan')
      const sourceEnd = Math.floor(Date.parse(firstFillAt) / 60_000) * 60_000
      const plan = {
        ...base,
        levels: {
          ...base.levels,
          sourceEndAt: utcInstantFromEpochMillis(sourceEnd),
          sourceStartAt: utcInstantFromEpochMillis(sourceEnd - base.levels.maximumHoldingMinutes * 60_000),
        },
      }
      const state = original.brokerState
      const hash = Result.getOrThrow(reconciledStateHash(state))
      const portfolio = Result.getOrThrow(
        decodeJevPortfolio({
          ...original,
          brokerState: {
            ...state,
            reconciliation: { ...state.reconciliation, expectedHash: hash, observedHash: hash },
          },
          entryFills: original.entryFills.map((fill) => ({ ...fill, occurredAt: firstFillAt })),
          exitPolicy: { ...original.exitPolicy, plans: { AAPL: plan } },
        }),
      )
      if (portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
      const cycle: AutonomousCycle = {
        ...fixture.draft,
        state: CycleState.Active,
        bindings: { decisionHash: portfolio.entryDecisionHash },
        stateVersion: 1,
        createdAt: observedAt,
        updatedAt: observedAt,
      }
      return { fixture, portfolio, cycle }
    }

    // 1) Before MaximumHold deadline, a stale quote MUST wait with SnapshotStale and NEVER call breadth or emit RegimeFlipExit.
    const observedBeforeHold = at(15, 2)
    const beforeHold = makeScenario(observedBeforeHold, at(2, 0))
    const pricingQuery = Result.getOrThrow(
      jevPricingQuery(
        beforeHold.fixture.draft,
        v55,
        calendar,
        observedBeforeHold,
        ['AAPL'],
        IntradaySnapshotPurpose.Liquidation,
      ),
    )
    const rawPricing = makeIntradayMomentumTestSnapshot(v55, { ...pricingQuery, archiveWatermarks: [] })
    const freshPricing = streamingFixtureFromRaw(rawPricing, pricingQuery).snapshot
    const staleAt = new Date(Date.parse(observedBeforeHold) - v55.maximumQuoteAgeMs - 5_000).toISOString()
    const stalePricing = {
      ...freshPricing,
      quotes: freshPricing.quotes.map((q) =>
        q.symbol === 'AAPL' ? { ...q, eventAt: staleAt, ingestedAt: staleAt } : q,
      ),
      latestQuotes: {
        ...freshPricing.latestQuotes,
        AAPL: { ...freshPricing.latestQuotes['AAPL']!, eventAt: staleAt, ingestedAt: staleAt },
      },
    }

    const breadthQuery = Result.getOrThrow(
      jevBreadthRegimeQuery(beforeHold.fixture.draft, v55, calendar, observedBeforeHold),
    )
    const rawBreadth = makeIntradayMomentumTestSnapshot(v55, { ...breadthQuery, archiveWatermarks: [] })
    // Bearish breadth bars that would trigger RegimeFlipExit if mistakenly consulted during SnapshotStale
    const bearishBreadth = streamingFixtureFromRaw(
      {
        ...rawBreadth,
        bars: rawBreadth.bars.map((bar) => {
          const close = bar.eventAt === session.openAt ? 105 : 95
          return {
            ...bar,
            open: close,
            close,
            high: Math.max(bar.high, close),
            low: Math.min(bar.low, close),
          }
        }),
      },
      breadthQuery,
    ).snapshot

    let breadthReads = 0
    const marketData: IntradayMarketDataService = {
      check: Effect.void,
      verifyReference: () => Effect.die('unused'),
      loadSnapshot: (q) => {
        if (q.purpose === IntradaySnapshotPurpose.BreadthRegime) {
          breadthReads += 1
          return Effect.succeed(bearishBreadth)
        }
        return Effect.succeed(stalePricing)
      },
    }

    const staleOutcome = await Effect.runPromise(
      TestClock.setTime(Date.parse(observedBeforeHold)).pipe(
        Effect.andThen(
          evaluateJevPositionManagement({
            cycle: beforeHold.cycle,
            entryDecisionHash: beforeHold.portfolio.entryDecisionHash,
            authorityGenerationHash: '1'.repeat(64),
            protocol: v55,
            calendar,
            brokerState: beforeHold.portfolio.brokerState,
            marketData,
          }),
        ),
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(JevPositionStore, { read: () => Effect.succeed(beforeHold.portfolio) }),
            TestClock.layer(),
          ),
        ),
      ),
    )

    expect(breadthReads).toBe(0)
    expect(staleOutcome).toMatchObject({
      _tag: 'Wait',
      details: { readiness: { reason: DecisionReadinessReason.SnapshotStale } },
    })

    // 2) At MaximumHold deadline, MaximumHold MUST preempt SnapshotStale with zero market-data reads.
    const observedAtHold = at(384, 45)
    const atHold = makeScenario(observedAtHold, at(0, 10))
    const maxHoldOutcome = await Effect.runPromise(
      TestClock.setTime(Date.parse(observedAtHold)).pipe(
        Effect.andThen(
          evaluateJevPositionManagement({
            cycle: atHold.cycle,
            entryDecisionHash: atHold.portfolio.entryDecisionHash,
            authorityGenerationHash: '1'.repeat(64),
            protocol: v55,
            calendar,
            brokerState: atHold.portfolio.brokerState,
            marketData: {
              check: Effect.void,
              verifyReference: () => Effect.die('unused'),
              loadSnapshot: () => Effect.die('MaximumHold must preempt market-data snapshot loading'),
            },
          }),
        ),
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(JevPositionStore, { read: () => Effect.succeed(atHold.portfolio) }),
            TestClock.layer(),
          ),
        ),
      ),
    )

    expect(maxHoldOutcome).toMatchObject({
      _tag: 'Exit',
      target: { reason: JevExitReason.MaximumHold },
    })

    // 3) Pricing exit found right before deadline, then clock crosses both deadline & broker-evidence expiry
    //    must still return JEV_POSITION_AWAITING_RECONCILIATION instead of rejecting stale evidence.
    const observedJustBeforeHold = at(384, 39)
    const justBeforeHold = makeScenario(observedJustBeforeHold, at(0, 10))
    const stopPricingQuery = Result.getOrThrow(
      jevPricingQuery(
        justBeforeHold.fixture.draft,
        v55,
        calendar,
        observedJustBeforeHold,
        ['AAPL'],
        IntradaySnapshotPurpose.Liquidation,
      ),
    )
    const stopPricing = streamingFixtureFromRaw(
      makeIntradayMomentumTestSnapshot(v55, { ...stopPricingQuery, archiveWatermarks: [] }, { AAPL: -0.05 }),
      stopPricingQuery,
    ).snapshot

    let pricingExitLogged = false
    const staleBrokerAfterPricingOutcome = await Effect.runPromise(
      TestClock.setTime(Date.parse(observedJustBeforeHold)).pipe(
        Effect.andThen(
          Effect.clockWith((baseClock) =>
            evaluateJevPositionManagement({
              cycle: justBeforeHold.cycle,
              entryDecisionHash: justBeforeHold.portfolio.entryDecisionHash,
              authorityGenerationHash: '1'.repeat(64),
              protocol: v55,
              calendar,
              brokerState: justBeforeHold.portfolio.brokerState,
              marketData: {
                check: Effect.void,
                verifyReference: () => Effect.die('unused'),
                loadSnapshot: () => Effect.succeed(stopPricing),
              },
            }).pipe(
              Effect.provideService(Clock.Clock, {
                ...baseClock,
                currentTimeMillis: baseClock.currentTimeMillis.pipe(
                  Effect.map((now) => (pricingExitLogged ? now + 120_000 : now)),
                ),
              }),
              Effect.provide(
                Logger.layer([
                  Logger.make(({ message }) => {
                    if (
                      message === 'Entry-bound position exit' ||
                      (Array.isArray(message) && message.includes('Entry-bound position exit'))
                    ) {
                      pricingExitLogged = true
                    }
                  }),
                ]),
              ),
            ),
          ),
        ),
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(JevPositionStore, { read: () => Effect.succeed(justBeforeHold.portfolio) }),
            TestClock.layer(),
          ),
        ),
      ),
    )

    expect(pricingExitLogged).toBe(true)
    expect(staleBrokerAfterPricingOutcome).toMatchObject({
      _tag: 'Wait',
      details: { waitReason: 'JEV_POSITION_AWAITING_RECONCILIATION' },
    })
  })
})
