import { describe, expect, spyOn, test } from 'bun:test'
import { Effect, Option, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { BrokerRead, MarketCalendarObservationSchema, type BrokerReadShape } from '../broker/alpaca/model'
import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import { BrokerEnvironment } from '../broker/identity'
import { makeRuntimeProvenanceResult } from '../contracts'
import { CycleState, type AutonomousCycle } from '../cycle/model'
import { makeIntradayCycleDraft } from '../cycle/runner/calendar-decisions'
import { CycleDecisionBuildError, type CycleRunContext } from '../cycle/runner/model'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { CycleStore, type CycleStoreShape } from '../cycle/store/model'
import { attachCycleDecisionStoreEvidence } from '../cycle/store/decision-contract'
import { Authority } from '../execution/contracts'
import { strategyExecutionRiskPolicy } from '../execution/risk-policy'
import { WriterFence } from '../execution/writer-fence'
import { canonicalHashV1Result } from '../hash'
import { JevExitReason } from '../jev/exit'
import { nativeJevCycleDraft } from '../jev/native.test-support'
import { candidateJevProtocolV60Document, jevBehaviorHash } from '../jev/protocol'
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
import * as boundExecutionModule from './execution-cycle/bound-execution'
import { runRecoveryFirstCyclePass } from './execution-cycle/recovery-pass'
import type { BoundExecutionCycleOutcome, ExecutionCapability } from './model'
import { coordinateMultiSymbolProtection, liquidationReasonUrgency } from './multi-symbol-protection-machine'
import {
  accountId,
  decodeFixtureCycle,
  generationHash,
  heldPosition,
  makeExactReconciliationServices,
  provideJevTestServices,
  reconciliationResultAt,
  withExecutionStores,
} from './observe-composition-harness.test-support'
import { executionAdvanceDeadline, ExecutionDeadlineReason } from './recovery-driver'

const unexpected = () => Effect.die(new Error('unexpected test call'))
const isoDate = (value: string): typeof IsoDateSchema.Type => Schema.decodeUnknownSync(IsoDateSchema)(value)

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

const equityCalendar = (date: string) => {
  const sessionDate = isoDate(date)
  return Schema.decodeUnknownSync(MarketCalendarObservationSchema)(
    Result.getOrThrow(
      normalizeMarketCalendarResult(
        [{ session_open: '0400', session_close: '2000', date: sessionDate, open: '09:30', close: '16:00' }],
        { start: sessionDate, end: sessionDate },
      ),
    ),
  )
}

const makeBoundCycle = (
  draft: ReturnType<typeof nativeJevCycleDraft>,
  calendar: ReturnType<typeof equityCalendar>,
  policyHash: string,
  nonce: number,
  entryRangeEndAt: string,
  symbol: string,
) => {
  const cycleDraft = Result.getOrThrow(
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
      nonce,
    ),
  )
  const decisionHash = nonce.toString(16).padStart(64, '0')
  const createdAt = utcInstantFromEpochMillis(Date.parse(entryRangeEndAt) + 1_000)
  const cycle = decodeFixtureCycle({
    ...cycleDraft,
    state: CycleState.Active,
    bindings: { snapshotId: 'd'.repeat(64), decisionHash },
    stateVersion: 3,
    createdAt,
    updatedAt: createdAt,
  })
  const doc = attachCycleDecisionStoreEvidence(
    {
      mode: 'PAPER' as const,
      contentHash: decisionHash,
      bindings: {
        policyHash,
        snapshotId: 'd'.repeat(64),
        decisionMarketData: { rangeEndAt: entryRangeEndAt },
      },
      executionSession: { calendar },
      strategyDecision: {
        exitPolicy: {
          plans: { [symbol]: {} },
        },
      },
    } as never,
    { executionCompletionEvidenceMatches: true, executionGenerationIsSuperseded: false },
  )
  return { cycle, doc }
}

const runMultiCyclePass = async (input: {
  readonly observedAt: string
  readonly boundSpecs: readonly {
    readonly nonce: number
    readonly entryRangeEndAt: string
    readonly symbol: string
    readonly outcome: BoundExecutionCycleOutcome
  }[]
  readonly capability?: ExecutionCapability['_tag']
}) => {
  const calendar = equityCalendar('2026-12-29')
  const strategy = makeXenonV60Runtime()
  const policy = Result.getOrThrow(strategyExecutionRiskPolicy(accountId, strategy, BrokerEnvironment.Sandbox))
  const policyHash = Result.getOrThrow(canonicalHashV1Result(policy))
  const draft = nativeJevCycleDraft(candidateJevProtocolV60Document, calendar, accountId, generationHash)
  const pairs = input.boundSpecs.map((spec) =>
    makeBoundCycle(draft, calendar, policyHash, spec.nonce, spec.entryRangeEndAt, spec.symbol),
  )
  const byCycleId = new Map(
    pairs.map((pair, idx) => [pair.cycle.identity.cycleId, { pair, spec: input.boundSpecs[idx]! }]),
  )
  const boundCycles = pairs.map((p) => p.cycle)
  const services = makeExactReconciliationServices(Authority.Execution)
  const baseRec = reconciliationResultAt(
    input.observedAt,
    0,
    0,
    input.boundSpecs.map((spec) =>
      heldPosition({ symbol: spec.symbol, quantityAtoms: '1000000000', observedAt: input.observedAt }),
    ),
    [],
    Authority.Execution,
  )
  const reconciliation = { ...baseRec, riskContext: { ...baseRec.riskContext, tradingDate: isoDate('2026-12-29') } }

  let acquireCalls = 0
  let acquiredCycle: AutonomousCycle | undefined
  const store: CycleStoreShape = cycleStoreFixture({
    readDecisionDocument: (id) => {
      const entry = byCycleId.get(id)
      return Effect.succeed(entry === undefined ? Option.none() : Option.some(entry.pair.doc as never))
    },
    readAuthoritySlot: () => Effect.succeed(Option.some(acquiredCycle ?? boundCycles[0]!)),
    readUnfinished: () => Effect.succeed(boundCycles),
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
        const target = acquiredCycle?.identity.cycleId === id ? acquiredCycle : boundCycles[0]!
        const activated = decodeFixtureCycle({
          ...target,
          state: CycleState.Active,
          stateVersion: target.stateVersion + 1,
          updatedAt: at,
        })
        if (acquiredCycle?.identity.cycleId === id) acquiredCycle = activated
        return { cycle: activated, changed: true }
      }),
    finish: (id, state, at) =>
      Effect.sync(() => {
        const entry = byCycleId.get(id)
        const target = entry!.pair.cycle
        return {
          cycle: decodeFixtureCycle({
            ...target,
            state,
            terminalAt: at,
            updatedAt: at,
            stateVersion: target.stateVersion + 1,
          }),
          changed: true,
        }
      }),
  })
  const broker: BrokerReadShape = {
    ...services.brokerRead,
    marketCalendar: () =>
      Effect.succeed({
        value: calendar,
        evidence: { requestId: 'cal', status: 200, contentHash: 'f'.repeat(64), observedAt: input.observedAt },
      }),
  }
  const spy = spyOn(boundExecutionModule, 'executeBoundExecutionCycle').mockImplementation((_i, _p, _pol, cycle) => {
    const entry = byCycleId.get(cycle.identity.cycleId)
    return Effect.succeed(entry!.spec.outcome)
  })
  const context: CycleRunContext = {
    cycleBindingId: draft.identity.qualificationRunId,
    accountId,
    strategyName: 'jev',
    strategyProtocolHash: draft.identity.strategyProtocolHash,
    executionPolicy: draft.identity.executionPolicy,
    nextEntryWindowReadiness: () => Effect.succeed(Option.none()),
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
  }
  try {
    const result = await Effect.runPromise(
      TestClock.setTime(Date.parse(input.observedAt)).pipe(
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
            context,
            { read: Effect.succeed(reconciliation), refresh: Effect.succeed(reconciliation) },
            input.capability === 'RecoveryOnly'
              ? { _tag: 'RecoveryOnly' }
              : { _tag: input.capability ?? 'Mutation', executionProgram: {} as never },
            reconciliation,
            { cycles: boundCycles },
          ),
        ),
        Effect.provideService(BrokerRead, broker),
        Effect.provideService(CycleStore, store),
        Effect.provideService(CandidateObservationStore, {
          record: () => unexpected(),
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
    return { result, acquireCalls }
  } finally {
    spy.mockRestore()
  }
}

describe('V60 F3 rebalance completion handoff and W1B scheduling', () => {
  const m29At = '2026-12-29T15:00:03.000Z'
  const m1RangeEndAt = '2026-12-29T14:32:00.000Z'
  const m29RangeEndAt = '2026-12-29T15:00:00.000Z'
  const holdOutcome = (at: string): BoundExecutionCycleOutcome => ({
    _tag: 'Wait',
    observedAt: at,
    waitReason: 'JEV_POSITION_HELD',
    maximumHoldDueAt: utcInstantFromEpochMillis(Date.parse(at) + 60_000),
    maximumHoldEvaluatedAt: at,
  })
  const deadlinePolicy = {
    recoveryDelayMs: 30_000,
    financialFreshnessMs: 30_000,
    sessionCloseStartLeadMs: 5 * 60_000,
  }

  test('completing F3_W1B_DROP while 3 F3_W1A cycles remain active schedules an immediate 1ms handoff and next pass admits W1B', async () => {
    const completion = await runMultiCyclePass({
      observedAt: m29At,
      boundSpecs: [
        { nonce: 1, entryRangeEndAt: m1RangeEndAt, symbol: 'AAPL', outcome: holdOutcome(m29At) },
        { nonce: 2, entryRangeEndAt: m1RangeEndAt, symbol: 'NVDA', outcome: { _tag: 'Complete', observedAt: m29At } },
        { nonce: 3, entryRangeEndAt: m1RangeEndAt, symbol: 'TSLA', outcome: holdOutcome(m29At) },
        { nonce: 4, entryRangeEndAt: m1RangeEndAt, symbol: 'META', outcome: holdOutcome(m29At) },
      ],
    })
    expect(completion.acquireCalls).toBe(0)
    expect(completion.result).toMatchObject({
      outcome: 'RECOVERED',
      action: 'COMPLETED',
      hasRemainingActiveCycles: true,
    })
    const deadline = executionAdvanceDeadline(
      {
        observation: { result: 'SUCCESS', outcome: 'RECOVERED', observedAt: m29At },
        result: completion.result as never,
      },
      m29At,
      deadlinePolicy,
    )
    expect(deadline).toEqual({
      at: utcInstantFromEpochMillis(Date.parse(m29At) + 1),
      reason: ExecutionDeadlineReason.StateTransition,
    })

    // Next pass with 3 surviving F3_W1A cycles at m=29 immediately admits W1B
    const admit = await runMultiCyclePass({
      observedAt: utcInstantFromEpochMillis(Date.parse(m29At) + 1),
      boundSpecs: [
        { nonce: 1, entryRangeEndAt: m1RangeEndAt, symbol: 'AAPL', outcome: holdOutcome(m29At) },
        { nonce: 3, entryRangeEndAt: m1RangeEndAt, symbol: 'TSLA', outcome: holdOutcome(m29At) },
        { nonce: 4, entryRangeEndAt: m1RangeEndAt, symbol: 'META', outcome: holdOutcome(m29At) },
      ],
    })
    expect(admit.acquireCalls).toBe(1)
  })

  test('once W1B cycle (m=29) is bound alongside F3_W1A, no duplicate W1B cycle is acquired during m=29..31', async () => {
    const out = await runMultiCyclePass({
      observedAt: '2026-12-29T15:01:03.000Z', // grace minute 30
      boundSpecs: [
        { nonce: 1, entryRangeEndAt: m1RangeEndAt, symbol: 'AAPL', outcome: holdOutcome(m29At) },
        { nonce: 3, entryRangeEndAt: m1RangeEndAt, symbol: 'TSLA', outcome: holdOutcome(m29At) },
        { nonce: 5, entryRangeEndAt: m29RangeEndAt, symbol: 'QQQ', outcome: holdOutcome(m29At) },
      ],
    })
    expect(out.acquireCalls).toBe(0)
    expect(out.result).toMatchObject({
      outcome: 'RECOVERED',
      action: 'WAITING',
      waitReason: 'JEV_POSITION_HELD',
    })
  })

  test('unresolved protective cancel or pending rebalance breadth blocks W1B admission while allowing mandatory preemption', async () => {
    for (const outcome of [
      { _tag: 'Wait', observedAt: m29At, waitReason: 'PROTECTION_CANCEL_PENDING' },
      { _tag: 'Wait', observedAt: m29At, waitReason: 'PROTECTION_AWAITING_RECONCILIATION' },
      {
        _tag: 'Wait',
        observedAt: m29At,
        readiness: { reason: DecisionReadinessReason.SnapshotStale, message: 'breadth pending' },
      },
    ] as const) {
      const blocked = await runMultiCyclePass({
        observedAt: m29At,
        boundSpecs: [
          { nonce: 1, entryRangeEndAt: m1RangeEndAt, symbol: 'AAPL', outcome: outcome as BoundExecutionCycleOutcome },
          { nonce: 2, entryRangeEndAt: m1RangeEndAt, symbol: 'TSLA', outcome: holdOutcome(m29At) },
        ],
      })
      expect(blocked.acquireCalls).toBe(0)
      expect(blocked.result).toMatchObject({ outcome: 'RECOVERED', action: 'WAITING' })
    }

    // Sibling waiting on PROTECTION_CANCEL_PENDING does not block mandatory recovery/completion on another cycle
    const preempted = await runMultiCyclePass({
      observedAt: m29At,
      boundSpecs: [
        {
          nonce: 1,
          entryRangeEndAt: m1RangeEndAt,
          symbol: 'AAPL',
          outcome: { _tag: 'Wait', observedAt: m29At, waitReason: 'PROTECTION_CANCEL_PENDING' },
        },
        {
          nonce: 2,
          entryRangeEndAt: m1RangeEndAt,
          symbol: 'NVDA',
          outcome: { _tag: 'Complete', observedAt: m29At },
        },
      ],
    })
    expect(preempted.acquireCalls).toBe(0)
    expect(preempted.result).toMatchObject({
      outcome: 'RECOVERED',
      action: 'COMPLETED',
      hasRemainingActiveCycles: true,
    })

    // CloseOnly and RecoveryOnly block W1B admission
    for (const cap of ['CloseOnly', 'RecoveryOnly'] as const) {
      const restricted = await runMultiCyclePass({
        observedAt: m29At,
        capability: cap,
        boundSpecs: [{ nonce: 1, entryRangeEndAt: m1RangeEndAt, symbol: 'AAPL', outcome: holdOutcome(m29At) }],
      })
      expect(restricted.acquireCalls).toBe(0)
    }
  })

  test('coordinateMultiSymbolProtection preserves strict priority across F3_W1A symbols', () => {
    const resolved = coordinateMultiSymbolProtection([
      {
        priority: 'WAIT',
        descriptor: { id: 'wait-meta', symbol: 'META', subRank: 0 },
        payload: 'META-wait',
      },
      {
        priority: 'LIQUIDATE',
        descriptor: {
          id: 'rebal-nvda',
          symbol: 'NVDA',
          subRank: 0,
          hasExitTarget: true,
          liquidationUrgency: liquidationReasonUrgency(JevExitReason.XenonRebalance),
        },
        payload: 'NVDA-rebalance',
      },
      {
        priority: 'LIQUIDATE',
        descriptor: {
          id: 'stop-aapl',
          symbol: 'AAPL',
          subRank: 0,
          hasExitTarget: true,
          liquidationUrgency: liquidationReasonUrgency(JevExitReason.ProtectiveStop),
        },
        payload: 'AAPL-stop',
      },
      {
        priority: 'CANCEL_WORKING',
        descriptor: { id: 'cancel-tsla', symbol: 'TSLA', subRank: 0 },
        payload: 'TSLA-cancel',
      },
      {
        priority: 'RECOVER_MUTATION',
        descriptor: { id: 'recover-amzn', symbol: 'AMZN', subRank: 0 },
        payload: 'AMZN-recover',
      },
    ])
    expect(resolved).toMatchObject({
      _tag: 'Selected',
      state: 'RecoverMutationSelected',
      winner: 'AMZN-recover',
    })
    expect(liquidationReasonUrgency(JevExitReason.ProtectiveStop)).toBeLessThan(
      liquidationReasonUrgency(JevExitReason.MaximumHold),
    )
    expect(liquidationReasonUrgency(JevExitReason.MaximumHold)).toBeLessThan(
      liquidationReasonUrgency(JevExitReason.XenonRebalance),
    )
  })

  test('flat control: completing the last bound cycle sets no hasRemainingActiveCycles and schedules no timer', async () => {
    const last = await runMultiCyclePass({
      observedAt: m29At,
      boundSpecs: [
        { nonce: 1, entryRangeEndAt: m1RangeEndAt, symbol: 'NVDA', outcome: { _tag: 'Complete', observedAt: m29At } },
      ],
    })
    expect(last.acquireCalls).toBe(0)
    expect(last.result).toMatchObject({ outcome: 'RECOVERED', action: 'COMPLETED' })
    expect('hasRemainingActiveCycles' in last.result && last.result.hasRemainingActiveCycles).toBe(false)
    expect(
      executionAdvanceDeadline(
        {
          observation: { result: 'SUCCESS', outcome: 'RECOVERED', observedAt: m29At },
          result: last.result as never,
        },
        m29At,
        deadlinePolicy,
      ),
    ).toBeUndefined()
  })
})
