import { describe, expect, spyOn, test } from 'bun:test'
import { Cause, Effect, Exit, Logger, Option, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { BrokerRead, MarketCalendarObservationSchema, type BrokerReadShape } from '../broker/alpaca/model'
import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import { BrokerEnvironment } from '../broker/identity'
import { makeRuntimeProvenanceResult } from '../contracts'
import { makeCycleExecutionPolicyFromModel } from '../cycle/construction'
import { CycleState, CycleTerminalReason, type AutonomousCycle } from '../cycle/model'
import { makeIntradayCycleDraft } from '../cycle/runner/calendar-decisions'
import { CycleDecisionBuildError, type CycleRunContext, type EntryWindowReadiness } from '../cycle/runner/model'
import { retainAutonomousCyclePassObservation } from '../cycle/runner/pass-decisions'
import { RetainedAutonomousCyclePassObservationSchema } from '../cycle/runner/pass-observation'
import { discoverAutonomousCyclePass } from '../cycle/runner/program'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { CycleStore, type CycleStoreShape } from '../cycle/store/model'
import { Authority, OrderSide } from '../execution/contracts'
import { executionControllerSuccessorSchedule } from '../execution/controller'
import { ExecutionControllerOutcome } from '../execution/controller-status'
import { legacyFillSchemaVersion } from '../execution/legacy-wire'
import { strategyExecutionRiskPolicy } from '../execution/risk-policy'
import { WriterFence } from '../execution/writer-fence'
import { formatRecordedEntryFeatureFlags, hasEnabledBaynFeatureFlag } from '../feature-flags/catalog'
import { canonicalHashV1Result } from '../hash'
import { nativeJevCycleDraft, nativeJevMarketInputs } from '../jev/native.test-support'
import { decodeJevPortfolio, JevPurpose } from '../jev/portfolio'
import { candidateJevProtocolV59Document, candidateJevProtocolV60Document, jevBehaviorHash } from '../jev/protocol'
import { xenonEntryFixture } from '../jev/xenon-entry.test-support'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { regularEquitySessions } from '../market-hours'
import { IsoDateSchema } from '../schemas'
import { activeStrategyName, makeJevStrategyRuntime } from '../strategy'
import {
  cycleStoreFixture,
  withFixtureIntentStore,
  withFixtureMutationStore,
} from '../testing/execution-stores.test-support'
import { provenance } from '../testing/runtime-fixtures'
import { utcInstantFromEpochMillis } from '../time'
import { CandidateObservationStore } from './candidate-observation'
import { prepareObserveDecisionReads, readObserveDecisionFacts } from './decision-builder'
import { compileObserveStrategyDecision, prepareExecutionSessionBinding } from './decision-builder/entry-observation'
import { nextEntryWindowReadiness } from './entry-window'
import * as boundExecutionModule from './execution-cycle/bound-execution'
import { runRecoveryFirstCyclePass } from './execution-cycle/recovery-pass'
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
import {
  decisionReadinessContinuationDelayMs,
  executionAdvanceDeadline,
  ExecutionDeadlineReason,
} from './recovery-driver'

const unexpected = () => Effect.die(new Error('unexpected test call'))

const makeXenonRuntime = (
  protocolDocument: typeof candidateJevProtocolV60Document | typeof candidateJevProtocolV59Document,
) =>
  makeJevStrategyRuntime(
    protocolDocument,
    Result.getOrThrow(
      makeRuntimeProvenanceResult({
        ...provenance,
        strategy: {
          name: activeStrategyName,
          behaviorHash: jevBehaviorHash,
          parameterHash: Result.getOrThrow(canonicalHashV1Result(protocolDocument)),
          parameterSchemaVersion: protocolDocument.schemaVersion,
        },
      }),
    ),
  )

const makeXenonV60Runtime = () => makeXenonRuntime(candidateJevProtocolV60Document)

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

const makeV60BoundDoc = (policyHash: string, calendar: ReturnType<typeof equityCalendar>, entryRangeEndAt: string) => ({
  mode: 'PAPER' as const,
  contentHash: 'c'.repeat(64),
  bindings: {
    policyHash,
    snapshotId: 'd'.repeat(64),
    decisionMarketData: {
      rangeEndAt: entryRangeEndAt,
    },
  },
  executionSession: { calendar },
})

describe('V60 Xenon concurrent rolling admission gate', () => {
  const runHeldScopePass = async (options: {
    readonly observedAt: string
    readonly heldEntryRangeEndAt: string
    readonly extraUnbound?: AutonomousCycle
    readonly extraUnboundAlreadyTerminal?: EntryWindowReadiness
    readonly protocolDocument?: typeof candidateJevProtocolV60Document | typeof candidateJevProtocolV59Document
  }) => {
    const protocolDocument = options.protocolDocument ?? candidateJevProtocolV60Document
    const calendar = equityCalendar('2026-12-29', '16:00')
    const strategy = makeXenonRuntime(protocolDocument)
    const policy = Result.getOrThrow(strategyExecutionRiskPolicy(accountId, strategy, BrokerEnvironment.Sandbox))
    const policyHash = Result.getOrThrow(canonicalHashV1Result(policy))
    const draft = nativeJevCycleDraft(protocolDocument, calendar, accountId, generationHash)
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
        regularEquitySessions(calendar)[0]!,
        1,
      ),
    )
    const heldCreatedAt = utcInstantFromEpochMillis(Date.parse(options.heldEntryRangeEndAt) + 1_000)
    const boundCycle = decodeFixtureCycle({
      ...heldDraft,
      state: CycleState.Active,
      bindings: { snapshotId: 'd'.repeat(64), decisionHash: 'c'.repeat(64) },
      stateVersion: 3,
      createdAt: heldCreatedAt,
      updatedAt: heldCreatedAt,
    })
    const doc = makeV60BoundDoc(policyHash, calendar, options.heldEntryRangeEndAt)
    const services = makeExactReconciliationServices(Authority.Execution)
    const baseReconciliation = reconciliationResultAt(
      options.observedAt,
      0,
      0,
      [heldPosition({ symbol: 'NVDA', quantityAtoms: '1000000000', observedAt: options.observedAt })],
      [],
      Authority.Execution,
    )
    const reconciliation = {
      ...baseReconciliation,
      riskContext: { ...baseReconciliation.riskContext, tradingDate: isoDate('2026-12-29') },
    }
    let acquireCalls = 0
    let observationRecords = 0
    let blockedIds: string[] = []
    let acquiredCycle: AutonomousCycle | undefined
    const store: CycleStoreShape = cycleStoreFixture({
      readDecisionDocument: (id) =>
        Effect.succeed(id === boundCycle.identity.cycleId ? Option.some(doc as never) : Option.none()),
      readAuthoritySlot: () => Effect.succeed(Option.some(acquiredCycle ?? boundCycle)),
      readUnfinished: () =>
        Effect.succeed(options.extraUnbound === undefined ? [boundCycle] : [boundCycle, options.extraUnbound]),
      acquire: (acquired, at) =>
        Effect.sync(() => {
          acquireCalls += 1
          acquiredCycle = decodeFixtureCycle({
            ...acquired,
            state: CycleState.Pending,
            bindings: {},
            stateVersion: 1,
            createdAt: at,
            updatedAt: at,
          })
          return { cycle: acquiredCycle, created: true }
        }),
      activate: (id, at) =>
        Effect.sync(() => {
          const target = acquiredCycle?.identity.cycleId === id ? acquiredCycle : boundCycle
          const activated = decodeFixtureCycle({
            ...target,
            state: CycleState.Active,
            stateVersion: target.stateVersion + 1,
            updatedAt: at,
          })
          if (acquiredCycle?.identity.cycleId === id) acquiredCycle = activated
          return { cycle: activated, changed: true }
        }),
      block: (id, reason, at) =>
        Effect.sync(() => {
          blockedIds.push(id)
          const target = options.extraUnbound?.identity.cycleId === id ? options.extraUnbound : boundCycle
          const blocked = decodeFixtureCycle({
            ...target,
            state: CycleState.Blocked,
            terminalReason: reason,
            terminalAt: at,
            updatedAt: at,
            stateVersion: target.stateVersion + 1,
          })
          return { cycle: blocked, changed: true }
        }),
    })
    const broker: BrokerReadShape = {
      ...services.brokerRead,
      marketCalendar: () =>
        Effect.succeed({
          value: calendar,
          evidence: {
            requestId: 'cal',
            status: 200,
            contentHash: 'f'.repeat(64),
            observedAt: options.observedAt,
          },
        }),
    }
    const spy = spyOn(boundExecutionModule, 'executeBoundExecutionCycle').mockImplementation(() =>
      Effect.succeed({
        _tag: 'Wait' as const,
        observedAt: options.observedAt,
        waitReason: 'JEV_POSITION_HELD' as const,
        maximumHoldDueAt: utcInstantFromEpochMillis(Date.parse(options.observedAt) + 60_000),
        maximumHoldEvaluatedAt: options.observedAt,
      }),
    )
    try {
      const result = await Effect.runPromise(
        TestClock.setTime(Date.parse(options.observedAt)).pipe(
          Effect.andThen(
            runRecoveryFirstCyclePass(
              {
                accountId,
                authorityGenerationHash: generationHash,
                reconciliationIntervalMs: 30_000,
                reconciliationPassTimeoutMs: 30_000,
                strategy,
                intradayMarketData: { check: Effect.void, loadSnapshot: unexpected, verifyReference: unexpected },
              },
              policy,
              {
                cycleBindingId: boundCycle.identity.qualificationRunId,
                accountId,
                strategyName: 'jev',
                strategyProtocolHash: boundCycle.identity.strategyProtocolHash,
                executionPolicy: boundCycle.identity.executionPolicy,
                nextEntryWindowReadiness: () =>
                  Effect.succeed(Option.fromUndefinedOr(options.extraUnboundAlreadyTerminal)),
                buildDecision: () =>
                  Effect.fail(
                    new CycleDecisionBuildError({
                      failure: 'not-ready',
                      message: 'stub awaiting signal after concurrent acquire',
                      readiness: {
                        reason: DecisionReadinessReason.SnapshotUnavailable,
                        message: 'stub awaiting signal after concurrent acquire',
                      },
                    }),
                  ),
                buildDecisionEvidence: unexpected,
              },
              { read: Effect.succeed(reconciliation), refresh: Effect.succeed(reconciliation) },
              { _tag: 'Mutation', executionProgram: {} as never },
              reconciliation,
              { cycles: options.extraUnbound === undefined ? [boundCycle] : [boundCycle, options.extraUnbound] },
            ),
          ),
          Effect.provideService(BrokerRead, broker),
          Effect.provideService(CycleStore, store),
          Effect.provideService(CandidateObservationStore, {
            record: () =>
              Effect.sync(() => {
                observationRecords += 1
                return undefined as never
              }),
            latestJevWindowEnd: () => Effect.succeed(Option.none()),
          }),
          withExecutionStores(services.executionStore),
          withFixtureIntentStore(),
          withFixtureMutationStore(),
          Effect.provideService(WriterFence, services.writerFence),
          provideJevTestServices,
          Effect.provide(TestClock.layer()),
        ),
      )
      return { result, acquireCalls, observationRecords, blockedIds }
    } finally {
      spy.mockRestore()
    }
  }

  test('admits concurrent V60 rolling P2 entry at checkpoint 75 while holding a prior-window checkpoint 60 position', async () => {
    const out = await runHeldScopePass({
      observedAt: '2026-12-29T15:46:01.000Z', // minute 75
      heldEntryRangeEndAt: '2026-12-29T15:31:00.000Z', // checkpoint 60
    })
    expect(out.acquireCalls).toBe(1)
    expect(out.result).toMatchObject({ outcome: 'RECOVERED', action: 'WAITING' })
  })

  test('admits concurrent V60 rolling P2 entry at checkpoint 75 while holding an opening minute 1 position', async () => {
    const out = await runHeldScopePass({
      observedAt: '2026-12-29T15:46:01.000Z', // minute 75
      heldEntryRangeEndAt: '2026-12-29T14:32:00.000Z', // minute 1
    })
    expect(out.acquireCalls).toBe(1)
    expect(out.result).toMatchObject({ outcome: 'RECOVERED', action: 'WAITING' })
  })

  test('holds prior-window position between rolling windows and schedules wake at the next rolling checkpoint', async () => {
    const out = await runHeldScopePass({
      observedAt: '2026-12-29T15:35:00.000Z', // minute 64, between checkpoints 60 and 75
      heldEntryRangeEndAt: '2026-12-29T15:31:00.000Z', // checkpoint 60
    })
    expect(out.acquireCalls).toBe(0)
    expect(out.observationRecords).toBe(0)
    expect(out.result).toMatchObject({
      outcome: 'RECOVERED',
      action: 'WAITING',
      waitReason: 'JEV_POSITION_HELD',
      concurrentAdmissionWakeAt: '2026-12-29T15:46:01.000Z',
    })
  })

  test('a checkpoint crossed during recovery wakes once without displacing a protective deadline', async () => {
    const observedAt = '2026-12-29T15:46:00.990Z'
    const out = await runHeldScopePass({ observedAt, heldEntryRangeEndAt: '2026-12-29T15:32:00.000Z' })
    expect(out.acquireCalls).toBe(0)
    if (!('outcome' in out.result) || out.result.outcome !== 'RECOVERED' || out.result.action !== 'WAITING')
      throw new Error('Expected held wait')
    const held = out.result
    const checkpoint = '2026-12-29T15:46:01.000Z'
    expect(held.concurrentAdmissionWakeAt).toBe(checkpoint)
    const completedAt = '2026-12-29T15:46:01.023Z'
    const next = (result: typeof held, at = completedAt) =>
      executionAdvanceDeadline({ observation: { result: 'SUCCESS', outcome: 'RECOVERED', observedAt }, result }, at, {
        recoveryDelayMs: 30_000,
        financialFreshnessMs: 30_000,
        sessionCloseStartLeadMs: 5 * 60_000,
      })
    expect(next(held)).toEqual({ at: '2026-12-29T15:46:01.024Z', reason: ExecutionDeadlineReason.Eligibility })
    expect(next({ ...held, maximumHoldDueAt: checkpoint })).toEqual({
      at: '2026-12-29T15:46:01.024Z',
      reason: ExecutionDeadlineReason.Protection,
    })
    expect(next({ ...held, observedAt: checkpoint })?.reason).toBe(ExecutionDeadlineReason.Protection)
    expect(next(held, '2026-12-29T15:46:06.000Z')?.reason).toBe(ExecutionDeadlineReason.Protection)
    expect(
      next({ ...held, cycle: { ...held.cycle, window: { ...held.cycle.window, submissionCutoffAt: completedAt } } })
        ?.reason,
    ).toBe(ExecutionDeadlineReason.Protection)
  })

  test('still blocks non-V60 Xenon concurrent admission at rolling checkpoint 75 while holding checkpoint 60', async () => {
    const out = await runHeldScopePass({
      observedAt: '2026-12-29T15:46:01.000Z', // minute 75
      heldEntryRangeEndAt: '2026-12-29T15:31:00.000Z', // checkpoint 60
      protocolDocument: candidateJevProtocolV59Document,
    })
    expect(out.acquireCalls).toBe(0)
    expect(out.observationRecords).toBe(0)
    expect(out.result).toMatchObject({
      outcome: 'RECOVERED',
      action: 'WAITING',
      waitReason: 'JEV_POSITION_HELD',
    })
    expect('concurrentAdmissionWakeAt' in out.result).toBe(false)
  })

  test('allows concurrent admission at minute 29 (F3_W1B_ETF) while holding opening minute 1 position', async () => {
    const out = await runHeldScopePass({
      observedAt: '2026-12-29T15:00:01.000Z', // minute 29
      heldEntryRangeEndAt: '2026-12-29T14:32:00.000Z', // minute 1
    })
    expect(out.acquireCalls).toBe(1)
    expect(out.result).toMatchObject({ outcome: 'RECOVERED', action: 'WAITING' })
  })

  test('allows concurrent admission for same-window sibling leg at checkpoint 60 grace minute 61', async () => {
    const out = await runHeldScopePass({
      observedAt: '2026-12-29T15:32:01.000Z', // minute 61 (grace 1 of checkpoint 60)
      heldEntryRangeEndAt: '2026-12-29T15:31:00.000Z', // minute 60
    })
    expect(out.acquireCalls).toBe(1)
    expect(out.result).toMatchObject({ outcome: 'RECOVERED', action: 'WAITING' })
  })

  test('still terminalizes an expired unbound cycle while holding a prior-window position', async () => {
    const calendar = equityCalendar('2026-12-29', '16:00')
    const draft = nativeJevCycleDraft(candidateJevProtocolV60Document, calendar, accountId, generationHash)
    const expiredDraft = Result.getOrThrow(
      makeIntradayCycleDraft(
        {
          cycleBindingId: draft.identity.qualificationRunId,
          strategyName: 'jev',
          strategyProtocolHash: draft.identity.strategyProtocolHash,
          accountId,
          executionPolicy: draft.identity.executionPolicy,
        },
        calendar,
        regularEquitySessions(calendar)[0]!,
        2,
      ),
    )
    const expiredUnbound = decodeFixtureCycle({
      ...expiredDraft,
      state: CycleState.Active,
      bindings: {},
      stateVersion: 1,
      createdAt: '2026-12-29T15:44:00.000Z',
      updatedAt: '2026-12-29T15:44:00.000Z',
    })
    const out = await runHeldScopePass({
      observedAt: '2026-12-29T15:46:01.000Z',
      heldEntryRangeEndAt: '2026-12-29T15:31:00.000Z',
      extraUnbound: expiredUnbound,
    })
    expect(out.blockedIds).toEqual([expiredUnbound.identity.cycleId])
    expect(out.result).toMatchObject({
      outcome: 'RECOVERED',
      action: 'BLOCKED',
      cycle: { terminalReason: CycleTerminalReason.UnusedEntryExpired },
    })
  })

  test('preserves concurrent admission retry wake after partial outcome returns ALREADY_TERMINAL', async () => {
    const out = await runHeldScopePass({
      observedAt: '2026-12-29T15:31:58.000Z',
      heldEntryRangeEndAt: '2026-12-29T15:31:00.000Z',
      extraUnboundAlreadyTerminal: {
        reason: DecisionReadinessReason.SignalWindowObserved,
        message: 'Retry leg 2 at grace minute 61',
        availableAt: '2026-12-29T15:32:01.000Z',
      },
    })
    expect(out.acquireCalls).toBe(0)
    expect(out.result).toMatchObject({
      outcome: 'RECOVERED',
      action: 'WAITING',
      waitReason: 'JEV_POSITION_HELD',
      concurrentAdmissionWakeAt: '2026-12-29T15:32:01.000Z',
    })
    const deadline = executionAdvanceDeadline(
      {
        observation: { result: 'SUCCESS', outcome: 'RECOVERED', observedAt: '2026-12-29T15:31:58.000Z' },
        result: out.result as never,
      },
      '2026-12-29T15:31:58.000Z',
      { recoveryDelayMs: 30_000, financialFreshnessMs: 30_000, sessionCloseStartLeadMs: 5 * 60_000 },
    )
    expect(deadline).toEqual({ at: '2026-12-29T15:32:01.000Z', reason: ExecutionDeadlineReason.Eligibility })
    const heldSchedule = executionControllerSuccessorSchedule(
      {},
      {
        completedAt: '2026-12-29T15:31:58.000Z',
        outcome: { _tag: ExecutionControllerOutcome.Waiting, nextWakeAt: '2026-12-29T15:32:01.000Z' },
        observation: {
          result: 'SUCCESS',
          outcome: 'RECOVERED',
          recoveryAction: 'WAITING',
          waitReason: 'JEV_POSITION_HELD',
          observedAt: '2026-12-29T15:31:58.000Z',
          positionHold: {
            schemaVersion: 'bayn.jev-position-hold.v1',
            strategyName: 'jev',
            position: { symbol: 'NVDA', side: 'LONG', quantityAtoms: '1000000000' },
            evidence: { observedAt: '2026-12-29T15:31:58.000Z' },
          } as never,
        },
      },
    )
    expect(Result.getOrThrow(heldSchedule).marketEligibleAt).toBeUndefined()
  })
})

describe('V60 Xenon fresh-session overnight restart and UTC sessionDate alignment', () => {
  const runDiscovery = async (options: {
    readonly sessionDate: string
    readonly observedAt: string
    readonly close?: '16:00' | '13:00'
    readonly existing?: AutonomousCycle
    readonly calendarOverride?: ReturnType<typeof equityCalendar>
  }) => {
    const calendar = options.calendarOverride ?? equityCalendar(options.sessionDate, options.close ?? '16:00')
    const executionPolicy = Result.getOrThrow(
      makeCycleExecutionPolicyFromModel(candidateJevProtocolV60Document.executionModel),
    )
    if (executionPolicy.schemaVersion !== 'bayn.autonomous-cycle-execution-policy.v3') {
      throw new Error('Expected v3 execution policy')
    }
    const slotQueries: string[] = []
    const readinessDates: string[] = []
    const readinessCycleIds: (string | undefined)[] = []
    let acquireCalls = 0
    const context: CycleRunContext = {
      cycleBindingId: '2'.repeat(64),
      strategyName: 'jev',
      strategyProtocolHash: '3'.repeat(64),
      accountId,
      authorityGenerationHash: generationHash,
      executionPolicy,
      nextEntryWindowReadiness: (cycleId, ctx) => {
        readinessCycleIds.push(cycleId)
        readinessDates.push(ctx.sessionDate)
        if (cycleId === undefined) {
          return nextEntryWindowReadiness(undefined, candidateJevProtocolV60Document, ctx).pipe(
            Effect.provideService(CandidateObservationStore, {
              record: unexpected,
              latestJevWindowEnd: () => Effect.succeed(Option.none()),
            }),
            Effect.mapError(
              (cause) => new CycleDecisionBuildError({ failure: 'contract', message: cause.message, cause }),
            ),
          )
        }
        return nextEntryWindowReadiness(cycleId, candidateJevProtocolV60Document, ctx).pipe(
          Effect.provideService(CandidateObservationStore, {
            record: unexpected,
            latestJevWindowEnd: () => Effect.succeed(Option.none()),
          }),
          Effect.mapError(
            (cause) => new CycleDecisionBuildError({ failure: 'contract', message: cause.message, cause }),
          ),
        )
      },
      buildDecision: unexpected,
      buildDecisionEvidence: unexpected,
    }
    const broker: BrokerReadShape = {
      account: unexpected(),
      accountConfiguration: unexpected(),
      positions: unexpected(),
      assetBySymbol: unexpected,
      orders: unexpected,
      orderById: unexpected,
      orderByClientId: unexpected,
      fillActivities: unexpected,
      feeActivities: unexpected,
      marketCalendar: () =>
        Effect.succeed({
          value: calendar,
          evidence: {
            requestId: 'calendar-fresh',
            status: 200,
            contentHash: '6'.repeat(64),
            observedAt: options.observedAt,
          },
        }),
    }
    const store: CycleStoreShape = cycleStoreFixture({
      readAuthoritySlot: (query) => {
        slotQueries.push(query.executionSessionDate)
        return Effect.succeed(
          options.existing !== undefined &&
            query.executionSessionDate === options.existing.identity.executionSessionDate
            ? Option.some(options.existing)
            : Option.none(),
        )
      },
      acquire: (draft, at) =>
        Effect.sync(() => {
          acquireCalls += 1
          return {
            cycle: decodeFixtureCycle({
              ...draft,
              state: CycleState.Pending,
              bindings: {},
              stateVersion: 1,
              createdAt: at,
              updatedAt: at,
            }),
            created: true,
          }
        }),
    })
    const result = await Effect.runPromise(
      TestClock.setTime(Date.parse(options.observedAt)).pipe(
        Effect.andThen(discoverAutonomousCyclePass(context)),
        Effect.provideService(BrokerRead, broker),
        Effect.provideService(CycleStore, store),
        Effect.provide(TestClock.layer()),
      ),
    )
    return { result, acquireCalls, slotQueries, readinessDates, readinessCycleIds, context, calendar }
  }

  test('overnight wake at minute 0 defers without acquiring and wakes at opening minute 1', async () => {
    const out = await runDiscovery({
      sessionDate: '2026-12-29',
      observedAt: '2026-12-29T14:31:02.000Z',
    })
    expect(out.acquireCalls).toBe(0)
    expect(out.readinessCycleIds).toEqual([undefined])
    expect(out.result).toMatchObject({
      outcome: 'WINDOW_CLOSED',
      readiness: {
        reason: DecisionReadinessReason.NoEligibleCandidate,
        availableAt: '2026-12-29T14:32:01.000Z',
      },
    })
    if (out.result.outcome !== 'WINDOW_CLOSED') throw new Error('Expected WINDOW_CLOSED')
    expect(out.result.closedEntryWindow).toBeUndefined()
    const retained = retainAutonomousCyclePassObservation({
      outcome: 'SUCCEEDED',
      result: out.result,
      observedAt: out.result.observedAt,
    })
    expect(Schema.decodeUnknownSync(RetainedAutonomousCyclePassObservationSchema)(retained)).toMatchObject({
      outcome: 'WINDOW_CLOSED',
      readiness: {
        reason: DecisionReadinessReason.NoEligibleCandidate,
        availableAt: '2026-12-29T14:32:01.000Z',
      },
    })
    expect(
      executionAdvanceDeadline({ observation: retained, result: out.result }, out.result.observedAt, {
        recoveryDelayMs: 30_000,
        financialFreshnessMs: 30_000,
        sessionCloseStartLeadMs: 5 * 60_000,
      }),
    ).toEqual({ at: '2026-12-29T14:32:01.000Z', reason: ExecutionDeadlineReason.Eligibility })
    const schedule = Result.getOrThrow(
      executionControllerSuccessorSchedule(
        {},
        {
          completedAt: out.result.observedAt,
          observation: retained,
          outcome: { _tag: ExecutionControllerOutcome.Waiting, nextWakeAt: '2026-12-29T14:32:01.000Z' },
        },
      ),
    )
    expect(schedule).toMatchObject({
      nextDueAt: '2026-12-29T14:32:01.000Z',
      marketEligibleAt: '2026-12-29T14:32:01.000Z',
    })
    expect(schedule.marketDataWakeSuppressed).toBeUndefined()

    const opening = await runDiscovery({
      sessionDate: '2026-12-29',
      observedAt: '2026-12-29T14:32:01.000Z',
    })
    expect(opening.acquireCalls).toBe(1)
    expect(opening.result.outcome).toBe('ACQUIRED')
  })

  test('mid-day fresh restart at non-decision minute jumps directly to the next checkpoint', async () => {
    const out = await runDiscovery({
      sessionDate: '2026-12-29',
      observedAt: '2026-12-29T14:40:00.000Z',
    })
    expect(out.acquireCalls).toBe(0)
    expect(out.result).toMatchObject({
      outcome: 'WINDOW_CLOSED',
      readiness: {
        reason: DecisionReadinessReason.NoEligibleCandidate,
        availableAt: '2026-12-29T15:00:01.000Z',
      },
    })
  })

  test('early-close fresh restart after final checkpoint closes to cutoff without acquiring', async () => {
    const out = await runDiscovery({
      sessionDate: '2026-12-24',
      close: '13:00',
      observedAt: '2026-12-24T17:20:00.000Z',
    })
    expect(out.acquireCalls).toBe(0)
    expect(out.result).toMatchObject({
      outcome: 'WINDOW_CLOSED',
      readiness: {
        reason: DecisionReadinessReason.EntryWindowClosed,
        availableAt: '2026-12-24T17:55:00.000Z',
      },
    })
  })

  test('handles overnight pre-open wake across UTC date boundary without acquiring or leaking the prior date', async () => {
    const sessionDate = '2026-12-29'
    const calendar = equityCalendar(sessionDate, '16:00')
    // Observed on 2026-12-28 UTC while the next regular session is 2026-12-29.
    const observedAt = '2026-12-28T23:55:00.000Z'
    const out = await runDiscovery({ sessionDate, observedAt, calendarOverride: calendar })
    expect(out.acquireCalls).toBe(0)
    expect(out.slotQueries).toEqual(['2026-12-28'])
    expect(out.result.outcome).toBe('WINDOW_CLOSED')
    if (out.result.outcome !== 'WINDOW_CLOSED') throw new Error('Expected WINDOW_CLOSED')
    expect(out.result.closedEntryWindow).toBeDefined()
    expect(
      executionAdvanceDeadline(
        {
          observation: retainAutonomousCyclePassObservation({
            outcome: 'SUCCEEDED',
            result: out.result,
            observedAt: out.result.observedAt,
          }),
          result: out.result,
        },
        out.result.observedAt,
        { recoveryDelayMs: 30_000, financialFreshnessMs: 30_000, sessionCloseStartLeadMs: 5 * 60_000 },
      ),
    ).toEqual({ at: '2026-12-29T14:31:02.000Z', reason: ExecutionDeadlineReason.Eligibility })
  })
})

describe('V60 Xenon abstention next-checkpoint arithmetic and early-close safe no-order', () => {
  const runV60Abstention = async (options: {
    readonly date: string
    readonly close: '16:00' | '13:00'
    readonly rangeEndMinute: number
    readonly cycleCreatedAtOffsetFromCloseMs: number
    readonly coHeld?: boolean
  }) => {
    const calendar = equityCalendar(options.date, options.close)
    const session = regularEquitySessions(calendar)[0]!
    const openMs = Date.parse(session.openAt)
    const rangeEndMs = openMs + (options.rangeEndMinute + 1) * 60_000
    const decidedAtMs = rangeEndMs + 1_000
    const decidedAt = utcInstantFromEpochMillis(decidedAtMs)
    const cycleCreatedAtMs = rangeEndMs + options.cycleCreatedAtOffsetFromCloseMs
    const strategy = makeXenonV60Runtime()
    const policy = Result.getOrThrow(strategyExecutionRiskPolicy(accountId, strategy, BrokerEnvironment.Sandbox))
    const draft = nativeJevCycleDraft(candidateJevProtocolV60Document, calendar, accountId, generationHash)
    const testCycle = decodeFixtureCycle({
      ...draft,
      state: CycleState.Active,
      bindings: {},
      stateVersion: 1,
      createdAt: utcInstantFromEpochMillis(cycleCreatedAtMs),
      updatedAt: utcInstantFromEpochMillis(cycleCreatedAtMs),
    })
    const x = xenonEntryFixture(true, 1)
    const { query: baseQuery } = nativeJevMarketInputs(JevPurpose.Entry, decidedAt, candidateJevProtocolV60Document)
    const query = {
      ...baseQuery,
      calendar,
      sessionDate: Schema.decodeUnknownSync(IsoDateSchema)(options.date),
      observedAt: decidedAt,
      rangeStartAt: session.openAt,
      rangeEndAt: utcInstantFromEpochMillis(rangeEndMs),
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
    const coHeld = options.coHeld
      ? heldPosition({ symbol: 'MSFT', quantityAtoms: '1000000000', observedAt: decidedAt })
      : undefined
    const baseFacts = reconciliationResultAt(decidedAt, 0, 0, coHeld ? [coHeld] : [], [], Authority.Execution)
    const factsResult = {
      ...baseFacts,
      sessionFills: coHeld
        ? [
            {
              schemaVersion: legacyFillSchemaVersion,
              accountId: coHeld.accountId,
              fillId: 'co-held-msft-fill',
              brokerOrderId: 'co-held-msft-order',
              clientOrderId: 'co-held-msft-client',
              symbol: coHeld.symbol,
              side: OrderSide.Buy,
              quantityAtoms: coHeld.quantityAtoms,
              priceAtoms: '100000000000',
              feeMicros: '0',
              occurredAt: utcInstantFromEpochMillis(openMs + 30_000),
            },
          ]
        : [],
      riskContext: { ...baseFacts.riskContext, tradingDate: isoDate(options.date) },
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
              (ctx) => {
                expect(ctx.featureFlags?.xenonTripleRisk).toBe(true)
                const recordedFlags =
                  ctx.featureFlags !== undefined && hasEnabledBaynFeatureFlag(ctx.featureFlags)
                    ? formatRecordedEntryFeatureFlags(ctx.featureFlags)
                    : undefined
                return Effect.succeed({
                  snapshot: snapshot as never,
                  decision: {
                    schemaVersion: 'bayn.jev-entry-target.v7',
                    strategyName: 'jev',
                    sessionDate: Schema.decodeUnknownSync(IsoDateSchema)(options.date),
                    decidedAt,
                    selectedSymbols: [],
                    targetWeights: {},
                    exitPolicy: { plans: {} },
                    entryPlanRejections: {},
                    ...(recordedFlags === undefined ? {} : { featureFlags: recordedFlags }),
                    evidence: {
                      observation: { ...x.observation.payload, protocol: candidateJevProtocolV60Document },
                      batchPlan: { expiresAt: utcInstantFromEpochMillis(decidedAtMs + 10_000) },
                    } as never,
                  } as never,
                })
              },
            )
          }),
        ),
        Effect.provideService(BrokerRead, {
          ...decisionBrokerRead(calendar as never),
          marketCalendar: () =>
            Effect.succeed({
              value: calendar,
              evidence: {
                requestId: 'cal',
                status: 200,
                contentHash: 'f'.repeat(64),
                observedAt: decidedAt,
              },
            }),
        }),
        withEmptyCandidateObservations,
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
        Effect.provide(Logger.layer([])),
      ),
    )
    return { exit, testCycle, decidedAt }
  }

  test('early-close last grace minute 167 finalizes safely as empty NO_TRADE even on a late-acquired lease', async () => {
    // 2026-12-24 (13:00 ET = 210m): minute 167 closes at 17:18:00Z, decided at 17:18:01Z.
    // Lease created at 17:18:20Z -> expires at 17:19:20Z (covers blind +1m minute 168 + 10s, which is NOT a checkpoint).
    const { exit } = await runV60Abstention({
      date: '2026-12-24',
      close: '13:00',
      rangeEndMinute: 167,
      cycleCreatedAtOffsetFromCloseMs: 20_000,
    })
    if (Exit.isFailure(exit)) throw Cause.squash(exit.cause)
    expect(exit.value.compiled.featureFlags?.xenonTripleRisk).toBe(true)
    expect(exit.value.compiled.decision.schemaVersion).toBe('bayn.jev-entry-target.v7')
    if (exit.value.compiled.decision.schemaVersion === 'bayn.jev-entry-target.v7') {
      expect(exit.value.compiled.decision.selectedSymbols).toEqual([])
    }
  })

  test('regular-session last grace minute 62 and final rolling grace minute 317 finalize safely as empty NO_TRADE', async () => {
    for (const rangeEndMinute of [62, 317] as const) {
      const { exit } = await runV60Abstention({
        date: '2026-12-29',
        close: '16:00',
        rangeEndMinute,
        cycleCreatedAtOffsetFromCloseMs: 20_000,
      })
      if (Exit.isFailure(exit)) throw Cause.squash(exit.cause)
      expect(exit.value.compiled.featureFlags?.xenonTripleRisk).toBe(true)
      if (exit.value.compiled.decision.schemaVersion === 'bayn.jev-entry-target.v7') {
        expect(exit.value.compiled.decision.selectedSymbols).toEqual([])
      }
    }
  })

  test('covering lease on minute 60 schedules eligibility wake at grace minute 61 while keeping decisionReadinessContinuationDelayMs unchanged', async () => {
    const { exit, testCycle, decidedAt } = await runV60Abstention({
      date: '2026-12-29',
      close: '16:00',
      rangeEndMinute: 60,
      cycleCreatedAtOffsetFromCloseMs: 20_000, // expires 15:32:20Z, covers 15:32:01Z + 10s
    })
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isSuccess(exit)) throw new Error('Expected covering lease abstention to stay armed')
    const error = Option.getOrThrow(Cause.findErrorOption(exit.cause))
    expect(error).toMatchObject({
      _tag: 'ObserveDecisionAwaitingSignal',
      readiness: {
        reason: DecisionReadinessReason.NoEligibleCandidate,
        availableAt: '2026-12-29T15:32:01.000Z',
      },
    })
    const waitingResult = {
      outcome: 'RECOVERED' as const,
      action: 'WAITING' as const,
      cycle: testCycle,
      observedAt: decidedAt,
      readiness: {
        reason: DecisionReadinessReason.NoEligibleCandidate as const,
        message: 'Jev entry remains armed',
        availableAt: '2026-12-29T15:32:01.000Z',
      },
    }
    expect(decisionReadinessContinuationDelayMs(waitingResult, 30_000, decidedAt)).toBeUndefined()
    expect(
      executionAdvanceDeadline(
        { observation: { result: 'SUCCESS', outcome: 'RECOVERED', observedAt: decidedAt }, result: waitingResult },
        decidedAt,
        { recoveryDelayMs: 30_000, financialFreshnessMs: 30_000, sessionCloseStartLeadMs: 5 * 60_000 },
      ),
    ).toEqual({ at: '2026-12-29T15:32:01.000Z', reason: ExecutionDeadlineReason.Eligibility })
  })

  test('adverse control: co-held position abstention at minute 1 still stays armed', async () => {
    const { exit } = await runV60Abstention({
      date: '2026-12-29',
      close: '16:00',
      rangeEndMinute: 1,
      cycleCreatedAtOffsetFromCloseMs: -500,
      coHeld: true,
    })
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isSuccess(exit)) throw new Error('Co-held abstention must stay armed')
    expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toMatchObject({
      _tag: 'ObserveDecisionAwaitingSignal',
      readiness: { reason: DecisionReadinessReason.NoEligibleCandidate },
    })
  })
})
