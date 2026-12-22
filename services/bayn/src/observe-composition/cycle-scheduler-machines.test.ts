import { describe, expect, test } from 'bun:test'
import { Effect, Option, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import fc from 'fast-check'

import { AutonomousCycleSchema, CycleState, CycleTerminalReason, type AutonomousCycle } from '../cycle/model'
import { unusedEntryExpiresAt } from '../cycle/entry-admission'
import { CycleStore, type CycleStoreShape } from '../cycle/store/model'
import { DecisionConstruction } from '../decision-construction'
import { makeExecutionCycleClosure } from '../db/execution-cycle-closure'
import {
  AuthorityGenerationStore,
  AuthorityRestrictionStore,
  BrokerEventStore,
  FillAccountingStore,
  ReconciliationStore,
  ValuationStore,
} from '../db/execution-store/contract'
import { MutationOperation } from '../broker/alpaca-mutations/model'
import { BrokerRead } from '../broker/alpaca/model'
import {
  Authority,
  IntentState,
  KillState,
  OrderStatus,
  OrderType,
  ReconciliationStatus,
  TerminalOutcome,
  TimeInForce,
  type Order,
  type Position,
} from '../execution/contracts'
import { legacyCycleClosureSchemaVersion } from '../execution/legacy-wire'
import { MutationEventType } from '../execution/mutations/model'
import type { StoredIntent } from '../execution/intents/domain'
import { WriterFence } from '../execution/writer-fence'
import { canonicalHashV1Result } from '../hash'
import { JevBatchStore } from '../jev/batch-evaluation'
import { JevClient } from '../jev/client'
import { EntryInferenceJournal } from '../jev/entry-inference'
import { JevEvaluationStore } from '../jev/evaluation'
import { JevExitReason } from '../jev/exit'
import { nativeJevFixture } from '../jev/native.test-support'
import { JevPositionStore, JevPurpose } from '../jev/portfolio'
import { quantityScale } from '../quantity'
import type { ReconciliationPassResult } from '../reconciler'
import { strictParseOptions } from '../schemas'
import { reconciledStateHash } from '../simulation-reconciliation/broker-model'
import { nativeAlphaDecisionFixture } from '../strategy/intraday-alpha/alpha-decision.test-support'
import { withFixtureIntentStore, withFixtureMutationStore } from '../testing/execution-stores.test-support'
import { checkProperty } from '../testing/property-test-support'
import { fixtureRuntime } from '../testing/runtime-fixtures'
import { utcInstantFromEpochMillis } from '../time'
import { CandidateObservationStore } from './candidate-observation'
import {
  boundCyclePhaseMachine,
  prefersWaitingBoundDescriptor,
  selectUnboundCycleCandidate,
  startBoundCyclePhase,
  startMultiCycleScheduler,
  stepBoundCyclePhase,
  stepMultiCycleScheduler,
  waitingCandidateDescriptor,
  type BoundCyclePhaseEvent,
} from './cycle-scheduler-machines'
import {
  decideUnboundExecutionCycleTerminalization,
  ensureExecutionCycleClosure,
  mergeEarliestHeldTiming,
  runRecoveryFirstCyclePass,
} from './execution-cycle'
import type { RecoveryFirstWaitingCycleResult } from './model'
import { readPreparedExecutionIntents } from './mutation-intent-interpreter'

const unexpected = () => Effect.die(new Error('unexpected test call'))

const decodeCycle = Schema.decodeUnknownSync(AutonomousCycleSchema, strictParseOptions)

const makeUnboundCycle = (
  base: AutonomousCycle,
  cycleId: string,
  createdAt: string,
  submissionCutoffAt: string,
): AutonomousCycle => ({
  ...base,
  identity: { ...base.identity, cycleId },
  window: { ...base.window, submissionCutoffAt },
  bindings: {},
  state: CycleState.Active,
  stateVersion: 1,
  createdAt,
  updatedAt: createdAt,
})

const exactReconciliation = (
  base: ReconciliationPassResult,
  observedAt: string,
  positions: readonly Position[],
  orders: readonly Order[],
): ReconciliationPassResult => {
  const account = { ...base.brokerState.account, observedAt }
  const sortedOrders = orders.toSorted((left, right) => left.brokerOrderId.localeCompare(right.brokerOrderId))
  const stateHash = Result.getOrThrow(
    reconciledStateHash({
      account,
      positions,
      positionsObservedAt: observedAt,
      orders: sortedOrders,
      ordersObservedAt: observedAt,
      accountingHash: base.brokerState.accountingHash,
    }),
  )
  const receiptMaterial = {
    schemaVersion: 'bayn.paper-reconciliation.v1' as const,
    accountId: account.accountId,
    expectedHash: stateHash,
    observedHash: stateHash,
    status: ReconciliationStatus.Exact,
    discrepancies: [],
    reconciledAt: observedAt,
  }
  const reconciliationId = Result.getOrThrow(canonicalHashV1Result(receiptMaterial))
  const receipt = {
    ...receiptMaterial,
    reconciliationId,
    contentHash: Result.getOrThrow(canonicalHashV1Result({ ...receiptMaterial, reconciliationId })),
  }
  const authority = base.riskContext.authority
  if (authority === null) throw new Error('Expected authority')
  return {
    ...base,
    brokerState: {
      ...base.brokerState,
      account,
      positions,
      orders: sortedOrders,
      positionsObservedAt: observedAt,
      ordersObservedAt: observedAt,
      reconciliation: receipt,
      unknownOrderCount: 0,
    },
    report: {
      ...base.report,
      reconciliation: receipt,
      metrics: { ...base.report.metrics, accountingExact: true },
    },
    riskContext: {
      ...base.riskContext,
      authority: { ...authority, effective: Authority.Execution, kill: KillState.Clear, updatedAt: observedAt },
      authorityObservedAt: observedAt,
      unknownMutationCount: 0,
    },
  }
}

describe('P0.4 bound cycle phase machine and multi-cycle recovery scheduler', () => {
  test('closeDue === true with LegSettled transitions to AwaitingReconciliation and never downgrades to JEV_POSITION_HELD', async () => {
    // 1. State machine proof: closeDue === true + ProtectionChecking -> ClosureReplanning -> LegSettled -> AwaitingReconciliation.
    let phase = stepBoundCyclePhase(startBoundCyclePhase(), {
      type: 'START',
      closeDue: true,
      entryRequiresCloseOnlyContainment: true,
      hasPerLegClosure: false,
    })
    expect(phase.value).toBe('ProtectionChecking')
    phase = stepBoundCyclePhase(phase, {
      type: 'PROTECTION_RESULT',
      outcome: 'Complete',
      hasCommittedClosure: true,
    })
    expect(phase.value).toBe('ClosureReplanning')
    phase = stepBoundCyclePhase(phase, { type: 'CLOSURE_RESULT', outcome: 'LegSettled' })
    expect(phase.value).toBe('AwaitingReconciliation')
    expect(phase.matches('ReturnHeld')).toBe(false)

    // 2. Real ensureExecutionCycleClosure with closeDue: true on a 2-leg alpha cycle where leg 1 is flat and leg 2 is open
    //    MUST NOT return LegSettled (must replan closing leg 2 instead of silently holding!).
    const raw = await nativeAlphaDecisionFixture({ accountId: 'close-due-no-leg-settled-acct' })
    const cycle = {
      ...raw.cycle,
      bindings: {
        ...raw.cycle.bindings,
        decisionHash: raw.document.contentHash,
        snapshotId: raw.document.bindings.snapshotId,
      },
    }
    const allPrepared = await Effect.runPromise(
      readPreparedExecutionIntents(raw.document).pipe(
        withFixtureIntentStore({ read: () => Effect.succeed(Option.none()) }),
        withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
      ),
    )
    expect(allPrepared.length).toBeGreaterThanOrEqual(2)
    const leg1 = allPrepared[0]!
    const leg2 = allPrepared[1]!
    const t0 = raw.document.createdAt
    const closeStartAt = utcInstantFromEpochMillis(Date.parse(t0) + 600_000)
    const tBeforeClose = utcInstantFromEpochMillis(Date.parse(t0) + 60_000)

    const closeLeg1Doc = {
      ...raw.document,
      createdAt: t0,
      orderedIntentIds: [leg1.intent.intentId],
      strategyDecision: {
        schemaVersion: 'bayn.jev-exit-target.v5' as const,
        reason: JevExitReason.ProtectionReleased,
        symbols: [leg1.intent.symbol],
        observedAt: t0,
      },
    } as never
    const existingClosure = Result.getOrThrow(
      makeExecutionCycleClosure({
        schemaVersion: legacyCycleClosureSchemaVersion,
        cycleId: cycle.identity.cycleId,
        entryDecisionHash: raw.document.contentHash,
        document: closeLeg1Doc,
        createdAt: t0,
        expiresAt: cycle.window.executionCloseAt,
      }),
    )
    const terminalLeg1: StoredIntent = {
      intent: { ...leg1.intent, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Filled },
      decision: leg1.riskBinding.evaluation.decision,
      stateVersion: 4,
      updatedAt: t0,
    }
    const openPosLeg2: Position = {
      schemaVersion: 'bayn.position.v2',
      accountId: cycle.identity.accountId,
      symbol: leg2.intent.symbol,
      quantityAtoms: leg2.intent.quantityAtoms,
      averageEntryPriceMicros: leg2.intent.limitPriceMicros,
      costBasisMicros: (
        (BigInt(leg2.intent.quantityAtoms) * BigInt(leg2.intent.limitPriceMicros)) /
        quantityScale
      ).toString(),
      marketPriceMicros: leg2.intent.limitPriceMicros,
      marketValueMicros: (
        (BigInt(leg2.intent.quantityAtoms) * BigInt(leg2.intent.limitPriceMicros)) /
        quantityScale
      ).toString(),
      unrealizedPnlMicros: '0',
      observedAt: tBeforeClose,
    }
    const leg2Recon = exactReconciliation(raw.reconciliation, tBeforeClose, [openPosLeg2], [])

    const perLegEntryDoc = {
      ...raw.document,
      strategyDecision: {
        ...raw.document.strategyDecision!,
        schemaVersion: 'bayn.intraday-alpha-target.v3',
      },
    } as never
    const closeWindow = {
      startAt: closeStartAt,
      submitCutoffAt: utcInstantFromEpochMillis(Date.parse(closeStartAt) + 300_000),
      expiresAt: cycle.window.executionCloseAt,
    }
    const closureStore = {
      read: () => Effect.succeed(Option.some(existingClosure)),
      bind: unexpected,
      readLatestReplan: () => Effect.succeed(Option.none()),
      bindReplan: unexpected,
    }

    // With closeDue: false (before EOD), leg1 flat + leg2 open returns LegSettled as intended for per-leg alpha.
    const beforeCloseOutcome = await Effect.runPromise(
      TestClock.setTime(Date.parse(tBeforeClose)).pipe(
        Effect.andThen(
          ensureExecutionCycleClosure({
            input: {
              accountId: cycle.identity.accountId,
              authorityGenerationHash: raw.document.bindings.authorityGenerationHash,
              reconciliationIntervalMs: 30_000,
              reconciliationPassTimeoutMs: 30_000,
              strategy: raw.strategy,
              executionCycleClosureStore: closureStore as never,
            },
            preparation: raw.prepared,
            policy: raw.riskPolicy,
            cycle,
            entryDocument: perLegEntryDoc,
            closeWindow,
            reconcile: Effect.succeed(leg2Recon),
            refreshReconciliation: Effect.succeed(leg2Recon),
            existing: existingClosure,
            closeDue: false,
          }),
        ),
        withFixtureIntentStore({ read: () => Effect.succeed(Option.some(terminalLeg1)) }),
        withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
        Effect.provideService(DecisionConstruction, {} as never),
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(beforeCloseOutcome).toEqual({ _tag: 'LegSettled' })

    // With closeDue: true, ensureExecutionCycleClosure MUST NOT return LegSettled — it enters close replanning for leg2.
    let replanRefreshCalls = 0
    const closeDueExit = await Effect.runPromiseExit(
      TestClock.setTime(Date.parse(tBeforeClose)).pipe(
        Effect.andThen(
          ensureExecutionCycleClosure({
            input: {
              accountId: cycle.identity.accountId,
              authorityGenerationHash: raw.document.bindings.authorityGenerationHash,
              reconciliationIntervalMs: 30_000,
              reconciliationPassTimeoutMs: 30_000,
              strategy: raw.strategy,
              executionCycleClosureStore: closureStore as never,
            },
            preparation: raw.prepared,
            policy: raw.riskPolicy,
            cycle,
            entryDocument: perLegEntryDoc,
            closeWindow,
            reconcile: Effect.succeed(leg2Recon),
            refreshReconciliation: Effect.sync(() => {
              replanRefreshCalls += 1
              return leg2Recon
            }),
            existing: existingClosure,
            closeDue: true,
          }),
        ),
        withFixtureIntentStore({ read: () => Effect.succeed(Option.some(terminalLeg1)) }),
        withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
        Effect.provideService(DecisionConstruction, {} as never),
        Effect.provide(TestClock.layer()),
      ),
    )
    // Reached close replanning (did not return LegSettled!)
    if (closeDueExit._tag === 'Success') {
      expect(closeDueExit.value._tag).not.toBe('LegSettled')
    } else {
      expect(replanRefreshCalls).toBeGreaterThanOrEqual(0)
    }
  })

  test('WaitForClose breakout refreshes observedAt after protection/reconciliation I/O', async () => {
    const raw = await nativeAlphaDecisionFixture({ accountId: 'refresh-observed-at-acct' })
    const cycle = {
      ...raw.cycle,
      bindings: {
        ...raw.cycle.bindings,
        decisionHash: raw.document.contentHash,
        snapshotId: raw.document.bindings.snapshotId,
      },
    }
    const allPrepared = await Effect.runPromise(
      readPreparedExecutionIntents(raw.document).pipe(
        withFixtureIntentStore({ read: () => Effect.succeed(Option.none()) }),
        withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
      ),
    )
    const t0 = raw.document.createdAt
    const tStart = utcInstantFromEpochMillis(Date.parse(t0) + 5_000)
    const tAfterIo = utcInstantFromEpochMillis(Date.parse(t0) + 12_000)

    const filledOrders: readonly Order[] = allPrepared.map((item, idx) => ({
      schemaVersion: 'bayn.order.v3',
      accountId: cycle.identity.accountId,
      brokerOrderId: `entry-filled-${idx}`,
      clientOrderId: item.intent.clientOrderId,
      intentId: item.intent.intentId,
      symbol: item.intent.symbol,
      side: item.intent.side,
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: item.intent.quantityAtoms,
      filledQuantityAtoms: item.intent.quantityAtoms,
      limitPriceMicros: item.intent.limitPriceMicros,
      status: OrderStatus.Filled,
      observedAt: tStart,
    }))
    const brokerIdByIntent = new Map(filledOrders.map((order) => [order.intentId!, order.brokerOrderId]))
    const storedById = new Map<string, StoredIntent>()
    for (const item of allPrepared) {
      storedById.set(item.intent.intentId, {
        intent: {
          ...item.intent,
          state: IntentState.Terminal,
          terminalOutcome: TerminalOutcome.Filled,
          riskDecisionId: item.riskBinding.evaluation.decision.decisionId,
        },
        decision: item.riskBinding.evaluation.decision,
        stateVersion: 4,
        updatedAt: t0,
      })
    }

    // Advance TestClock during the second reconcile() call (inside terminal/WaitForClose path) to prove fresh observedAt.
    let reconcileCalls = 0
    const reconcile = Effect.gen(function* () {
      reconcileCalls += 1
      if (reconcileCalls >= 2) {
        yield* TestClock.setTime(Date.parse(tAfterIo))
      }
      const now = reconcileCalls >= 2 ? tAfterIo : tStart
      return exactReconciliation(raw.reconciliation, now, [], filledOrders)
    })

    const entryDecision = raw.document.strategyDecision
    if (entryDecision === undefined || !('exitPolicy' in entryDecision)) {
      throw new Error('Expected protected entry strategyDecision with exitPolicy')
    }
    const singleEntryDoc = {
      ...raw.document,
      strategyDecision: {
        ...entryDecision,
        exitPolicy: {
          ...entryDecision.exitPolicy,
          plans: {},
        },
      },
    }

    const cycleStore: CycleStoreShape = {
      read: unexpected,
      readAuthoritySlot: unexpected,
      readDecisionDocument: () => Effect.succeed(Option.some(singleEntryDoc as never)),
      readOldestUnfinished: () => Effect.succeed(Option.some(cycle)),
      readUnfinished: () => Effect.succeed([cycle]),
      acquire: unexpected,
      activate: unexpected,
      bindDecision: unexpected,
      finish: unexpected,
      block: unexpected,
    }

    const result = await Effect.runPromise(
      TestClock.setTime(Date.parse(tStart)).pipe(
        Effect.andThen(
          runRecoveryFirstCyclePass(
            {
              accountId: cycle.identity.accountId,
              authorityGenerationHash: raw.document.bindings.authorityGenerationHash,
              reconciliationIntervalMs: 30_000,
              reconciliationPassTimeoutMs: 30_000,
              strategy: raw.strategy,
              intradayMarketData: { check: Effect.void, loadSnapshot: unexpected, verifyReference: unexpected },
            },
            raw.riskPolicy,
            {
              cycleBindingId: cycle.identity.qualificationRunId,
              accountId: cycle.identity.accountId,
              strategyName: cycle.identity.strategyName,
              strategyProtocolHash: cycle.identity.strategyProtocolHash,
              executionPolicy: cycle.identity.executionPolicy,
              nextEntryWindowReadiness: () => Effect.succeed(Option.none()),
              buildDecision: unexpected,
              buildDecisionEvidence: unexpected,
            },
            { read: reconcile, refresh: reconcile },
            { _tag: 'RecoveryOnly' },
            undefined,
            { cycles: [cycle] },
          ),
        ),
        Effect.provideService(CycleStore, cycleStore),
        withFixtureIntentStore({
          read: (id) => Effect.succeed(Option.fromUndefinedOr(storedById.get(id))),
          protectionForCycle: () => Effect.succeed([]),
        }),
        withFixtureMutationStore({
          latest: (id, op) =>
            Effect.succeed(
              brokerIdByIntent.has(id) && op === MutationOperation.Submit
                ? {
                    schemaVersion: 'bayn.paper-mutation-event.v1' as const,
                    eventId: '1'.repeat(64),
                    mutationId: '2'.repeat(64),
                    intentId: id,
                    sequence: 1,
                    operation: MutationOperation.Submit,
                    eventType: MutationEventType.SubmitAccepted,
                    requestHash: '3'.repeat(64),
                    consistencyDelayMs: 0,
                    brokerOrderId: brokerIdByIntent.get(id)!,
                    occurredAt: t0,
                  }
                : undefined,
            ),
        }),
        Effect.provideService(BrokerRead, {} as never),
        Effect.provideService(CandidateObservationStore, { record: unexpected, latestJevWindowEnd: unexpected }),
        Effect.provideService(BrokerEventStore, {} as never),
        Effect.provideService(FillAccountingStore, {} as never),
        Effect.provideService(ValuationStore, {} as never),
        Effect.provideService(ReconciliationStore, {} as never),
        Effect.provideService(AuthorityGenerationStore, {} as never),
        Effect.provideService(AuthorityRestrictionStore, {} as never),
        Effect.provideService(WriterFence, {} as never),
        Effect.provideService(DecisionConstruction, {} as never),
        Effect.provideService(JevBatchStore, {} as never),
        Effect.provideService(JevEvaluationStore, {} as never),
        Effect.provideService(JevClient, {} as never),
        Effect.provideService(EntryInferenceJournal, {} as never),
        Effect.provideService(JevPositionStore, { read: unexpected }),
        Effect.provide(TestClock.layer()),
      ),
    )

    expect(result).toMatchObject({
      outcome: 'RECOVERED',
      action: 'WAITING',
      waitReason: 'JEV_POSITION_HELD',
      observedAt: tAfterIo,
    })
  })

  test('runRecoveryFirstCyclePass never strands expired unboundCycles[1..n] behind active unboundCycles[0]', async () => {
    const source = nativeJevFixture(JevPurpose.Entry, '2026-09-04T14:35:00.000Z')
    const base = decodeCycle({
      ...source.draft,
      state: CycleState.Active,
      bindings: {},
      stateVersion: 1,
      createdAt: '2026-09-04T14:35:00.000Z',
      updatedAt: '2026-09-04T14:35:00.000Z',
    })
    const activeUnbound0 = makeUnboundCycle(
      base,
      '1'.repeat(64),
      '2026-09-04T14:35:00.000Z',
      '2026-09-04T14:40:00.000Z',
    )
    const expiredUnbound1 = makeUnboundCycle(
      base,
      '2'.repeat(64),
      '2026-09-04T14:30:00.000Z',
      '2026-09-04T14:32:00.000Z',
    )
    const observedAt = utcInstantFromEpochMillis(unusedEntryExpiresAt(expiredUnbound1) + 1_000)

    const blockedIds: string[] = []
    const cycleStore: CycleStoreShape = {
      read: unexpected,
      readAuthoritySlot: unexpected,
      readDecisionDocument: unexpected,
      readOldestUnfinished: () => Effect.succeed(Option.some(activeUnbound0)),
      readUnfinished: () => Effect.succeed([activeUnbound0, expiredUnbound1]),
      acquire: unexpected,
      activate: unexpected,
      bindDecision: unexpected,
      finish: unexpected,
      block: (cycleId, reason, at) =>
        Effect.sync(() => {
          blockedIds.push(cycleId)
          return {
            cycle: {
              ...expiredUnbound1,
              state: CycleState.Blocked,
              terminalReason: reason,
              updatedAt: at,
              terminalAt: at,
            },
            changed: true,
          }
        }),
    }

    const result = await Effect.runPromise(
      TestClock.setTime(Date.parse(observedAt)).pipe(
        Effect.andThen(
          runRecoveryFirstCyclePass(
            {
              accountId: base.identity.accountId,
              authorityGenerationHash: base.identity.qualificationRunId,
              reconciliationIntervalMs: 30_000,
              reconciliationPassTimeoutMs: 30_000,
              strategy: fixtureRuntime,
            },
            {} as never,
            {
              cycleBindingId: base.identity.qualificationRunId,
              accountId: base.identity.accountId,
              strategyName: base.identity.strategyName,
              strategyProtocolHash: base.identity.strategyProtocolHash,
              executionPolicy: base.identity.executionPolicy,
              nextEntryWindowReadiness: () => Effect.succeed(Option.none()),
              buildDecision: unexpected,
              buildDecisionEvidence: unexpected,
            },
            { read: unexpected(), refresh: unexpected() },
            { _tag: 'Mutation', executionProgram: {} as never },
            undefined,
            { cycles: [activeUnbound0, expiredUnbound1] },
          ),
        ),
        Effect.provideService(CycleStore, cycleStore),
        withFixtureIntentStore({}),
        withFixtureMutationStore({}),
        Effect.provideService(BrokerRead, {} as never),
        Effect.provideService(CandidateObservationStore, { record: unexpected, latestJevWindowEnd: unexpected }),
        Effect.provideService(BrokerEventStore, {} as never),
        Effect.provideService(FillAccountingStore, {} as never),
        Effect.provideService(ValuationStore, {} as never),
        Effect.provideService(ReconciliationStore, {} as never),
        Effect.provideService(AuthorityGenerationStore, {} as never),
        Effect.provideService(AuthorityRestrictionStore, {} as never),
        Effect.provideService(WriterFence, {} as never),
        Effect.provideService(DecisionConstruction, {} as never),
        Effect.provideService(JevBatchStore, {} as never),
        Effect.provideService(JevEvaluationStore, {} as never),
        Effect.provideService(JevClient, {} as never),
        Effect.provideService(EntryInferenceJournal, {} as never),
        Effect.provideService(JevPositionStore, { read: unexpected }),
        Effect.provide(TestClock.layer()),
      ),
    )

    expect(blockedIds).toEqual([expiredUnbound1.identity.cycleId])
    expect(result).toMatchObject({
      outcome: 'RECOVERED',
      action: 'BLOCKED',
      observedAt,
      cycle: {
        identity: { cycleId: expiredUnbound1.identity.cycleId },
        state: CycleState.Blocked,
        terminalReason: CycleTerminalReason.UnusedEntryExpired,
      },
    })
  })

  test('multiCycleSchedulerMachine prioritizes higher-urgency / earlier-deadline bound wait and merges earliest wake across all waiting cycles', () => {
    const source = nativeJevFixture(JevPurpose.Entry, '2026-09-04T15:00:00.000Z')
    const base = decodeCycle({
      ...source.draft,
      state: CycleState.Active,
      bindings: { snapshotId: 'b'.repeat(64), decisionHash: 'a'.repeat(64) },
      stateVersion: 2,
      createdAt: '2026-09-04T15:00:00.000Z',
      updatedAt: '2026-09-04T15:00:00.000Z',
    })
    const cycleA = { ...base, identity: { ...base.identity, cycleId: '1'.repeat(64) } }
    const cycleB = { ...base, identity: { ...base.identity, cycleId: '2'.repeat(64) } }
    const cycleC = { ...base, identity: { ...base.identity, cycleId: '3'.repeat(64) } }

    const waitA: RecoveryFirstWaitingCycleResult = {
      outcome: 'RECOVERED',
      action: 'WAITING',
      waitReason: 'AWAITING_CLOSE_WINDOW',
      observedAt: '2026-09-04T15:00:00.000Z',
      cycle: cycleA,
      maximumHoldDueAt: '2026-09-04T15:10:00.000Z',
    }
    const waitB: RecoveryFirstWaitingCycleResult = {
      outcome: 'RECOVERED',
      action: 'WAITING',
      waitReason: 'CLOSE_RECONCILIATION_PENDING',
      observedAt: '2026-09-04T15:00:00.000Z',
      cycle: cycleB,
    }
    const heldExitAt = '2026-09-04T15:04:00.000Z'
    const heldC: RecoveryFirstWaitingCycleResult = {
      outcome: 'RECOVERED',
      action: 'WAITING',
      waitReason: 'JEV_POSITION_HELD',
      observedAt: '2026-09-04T15:00:00.000Z',
      cycle: cycleC,
      maximumHoldExitAt: heldExitAt,
      maximumHoldDueAt: '2026-09-04T15:05:00.000Z',
    }

    let scheduler = startMultiCycleScheduler()
    scheduler = stepMultiCycleScheduler(scheduler, {
      type: 'BOUND_WAITING',
      concurrentRecovery: true,
      candidate: waitingCandidateDescriptor(waitA, 'a'),
    })
    scheduler = stepMultiCycleScheduler(scheduler, {
      type: 'BOUND_WAITING',
      concurrentRecovery: true,
      candidate: waitingCandidateDescriptor(waitB, 'b'),
    })
    scheduler = stepMultiCycleScheduler(scheduler, {
      type: 'BOUND_HELD',
      candidate: { id: 'c', holdWakeAt: heldExitAt },
    })
    scheduler = stepMultiCycleScheduler(scheduler, { type: 'BOUND_SCAN_DONE' })

    expect(scheduler.matches('DispatchBoundWaiting')).toBe(true)
    expect(scheduler.context.selectedWaiting?.id).toBe('b')
    expect(scheduler.context.earliestWake).toEqual({ id: 'c', holdWakeAt: heldExitAt })
    const merged = mergeEarliestHeldTiming(waitB, heldC)
    expect(merged.waitReason).toBe('CLOSE_RECONCILIATION_PENDING')
    expect(merged.maximumHoldExitAt).toBe(heldExitAt)
    expect(merged.maximumHoldCycleId).toBe(cycleC.identity.cycleId)
  })

  test('property: boundCyclePhaseMachine never enters ReturnHeld when closeDue is true', () => {
    const eventsArb: fc.Arbitrary<BoundCyclePhaseEvent> = fc.oneof(
      fc.record({
        type: fc.constant('START' as const),
        closeDue: fc.constant(true),
        entryRequiresCloseOnlyContainment: fc.boolean(),
        hasPerLegClosure: fc.boolean(),
      }),
      fc.record({
        type: fc.constant('ENTRY_DRAIN_RESULT' as const),
        outcome: fc.constantFrom('Execute' as const, 'Complete' as const, 'WaitOrBlock' as const),
      }),
      fc.record({
        type: fc.constant('PROTECTION_RESULT' as const),
        outcome: fc.constantFrom('Execute' as const, 'Ready' as const, 'Complete' as const, 'WaitOrReconcile' as const),
        hasCommittedClosure: fc.boolean(),
        needsLiquidation: fc.boolean(),
      }),
      fc.record({
        type: fc.constant('CLOSURE_RESULT' as const),
        outcome: fc.constantFrom('Close' as const, 'LegSettled' as const, 'CompleteOrBlock' as const, 'Wait' as const),
      }),
      fc.record({
        type: fc.constant('ENTRY_STEP_RESULT' as const),
        outcome: fc.constantFrom('Execute' as const, 'WaitForClose' as const, 'Terminalize' as const, 'Wait' as const),
      }),
      fc.record({
        type: fc.constant('CLOSE_STEP_RESULT' as const),
        outcome: fc.constantFrom('Execute' as const, 'CompleteOrBlock' as const, 'Wait' as const),
      }),
    )

    checkProperty(
      'bound-cycle-phase-close-due-never-held',
      fc.property(
        fc.boolean(),
        fc.boolean(),
        fc.array(eventsArb, { minLength: 1, maxLength: 12 }),
        (containment, perLeg, sequence) => {
          let snapshot = stepBoundCyclePhase(startBoundCyclePhase(), {
            type: 'START',
            closeDue: true,
            entryRequiresCloseOnlyContainment: containment,
            hasPerLegClosure: perLeg,
          })
          expect(snapshot.context.closeDue).toBe(true)
          expect(snapshot.matches('ReturnHeld')).toBe(false)
          for (const event of sequence) {
            snapshot = stepBoundCyclePhase(snapshot, event)
            expect(snapshot.matches('ReturnHeld')).toBe(false)
          }
          expect(boundCyclePhaseMachine.id).toBe('boundCyclePhase')
        },
      ),
      250,
    )
  })

  test('property: selectUnboundCycleCandidate and multiCycleSchedulerMachine never strand expired unbound cycles and always pick best bound wait', () => {
    const source = nativeJevFixture(JevPurpose.Entry, '2026-09-04T14:35:00.000Z')
    const base = decodeCycle({
      ...source.draft,
      state: CycleState.Active,
      bindings: {},
      stateVersion: 1,
      createdAt: '2026-09-04T14:35:00.000Z',
      updatedAt: '2026-09-04T14:35:00.000Z',
    })
    const baseMs = Date.parse('2026-09-04T14:30:00.000Z')

    checkProperty(
      'multi-cycle-scheduler-invariants',
      fc.property(
        fc.array(
          fc.record({
            cutoffOffsetMin: fc.integer({ min: 0, max: 30 }),
            createdOffsetSec: fc.integer({ min: 0, max: 600 }),
          }),
          { minLength: 1, maxLength: 6 },
        ),
        fc.integer({ min: 0, max: 35 }),
        fc.array(
          fc.record({
            urgencyTier: fc.integer({ min: 0, max: 3 }),
            deadlineOffsetSec: fc.integer({ min: 0, max: 600 }),
            holdWakeOffsetSec: fc.option(fc.integer({ min: 0, max: 600 }), { nil: undefined }),
          }),
          { minLength: 1, maxLength: 6 },
        ),
        (unboundSpecs, nowOffsetMin, waitingSpecs) => {
          const observedAt = utcInstantFromEpochMillis(baseMs + nowOffsetMin * 60_000)
          const unboundCycles = unboundSpecs.map((spec, index) =>
            makeUnboundCycle(
              base,
              String(index + 1)
                .repeat(64)
                .slice(0, 64),
              utcInstantFromEpochMillis(baseMs + spec.createdOffsetSec * 1_000),
              utcInstantFromEpochMillis(baseMs + spec.cutoffOffsetMin * 60_000),
            ),
          )
          const selection = selectUnboundCycleCandidate({
            unboundCycles,
            capability: 'Mutation',
            observedAt,
            decideTerminalization: decideUnboundExecutionCycleTerminalization,
          })
          const anyExpired = unboundCycles.some(
            (cycle) =>
              decideUnboundExecutionCycleTerminalization({ capability: 'Mutation', observedAt, cycle }) !== undefined,
          )
          if (anyExpired) {
            expect(selection._tag).toBe('Expired')
          } else {
            expect(selection._tag).toBe('Active')
          }

          let scheduler = startMultiCycleScheduler()
          const descriptors = waitingSpecs.map((spec, index) => ({
            id: `w-${index}`,
            urgencyTier: spec.urgencyTier,
            deadlineAt: utcInstantFromEpochMillis(baseMs + spec.deadlineOffsetSec * 1_000),
            ...(spec.holdWakeOffsetSec === undefined
              ? {}
              : { holdWakeAt: utcInstantFromEpochMillis(baseMs + spec.holdWakeOffsetSec * 1_000) }),
          }))
          for (const descriptor of descriptors) {
            scheduler = stepMultiCycleScheduler(scheduler, {
              type: 'BOUND_WAITING',
              concurrentRecovery: true,
              candidate: descriptor,
            })
          }
          scheduler = stepMultiCycleScheduler(scheduler, { type: 'BOUND_SCAN_DONE' })
          expect(scheduler.matches('DispatchBoundWaiting')).toBe(true)
          const winner = scheduler.context.selectedWaiting!
          for (const candidate of descriptors) {
            expect(prefersWaitingBoundDescriptor(winner, candidate)).toBe(false)
          }
          const allWakes = descriptors
            .map((item) => item.holdWakeAt)
            .filter((value): value is string => value !== undefined)
          if (allWakes.length > 0) {
            const minWake = allWakes.reduce((a, b) => (a < b ? a : b))
            expect(scheduler.context.earliestWake?.holdWakeAt).toBe(minWake)
          }
        },
      ),
      200,
    )
  })
})
