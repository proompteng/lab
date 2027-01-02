import { describe, expect, test } from 'bun:test'
import { Effect, Option, Result } from 'effect'
import { TestClock } from 'effect/testing'

import {
  AssetClass,
  BrokerRead,
  OrderClass,
  OrderSide as RawOrderSide,
  OrderStatus as RawOrderStatus,
  OrderType as RawOrderType,
  type BrokerReadShape,
  type Order as RawBrokerOrder,
} from '../broker/alpaca/model'
import { runReconciliation } from '../reconciliation/broker-reconciler-program'
import { orderRequestBody } from '../broker/alpaca-mutations/decisions'
import { MutationOperation } from '../broker/alpaca-mutations/model'
import { BrokerReadError, BrokerReadErrorKind } from '../broker/alpaca/failures'
import { observationUnavailable } from '../broker/alpaca/observed-snapshot'
import { observedBrokerSnapshotFixture } from '../broker/alpaca/observed-snapshot.fixture'
import { CycleStore } from '../cycle/store/model'
import {
  makeExecutionCycleClosure,
  type ExecutionCycleClosure,
  type ExecutionCycleClosureStoreShape,
} from '../db/execution-cycle-closure'
import {
  Authority,
  IntentState,
  KillState,
  OrderSide,
  OrderStatus,
  OrderType,
  TerminalOutcome,
  type Intent,
  type Order,
  type Position,
} from '../execution/contracts'
import {
  IntentStore,
  planExecutionIntent,
  type IntentStoreService,
  type StoredIntent,
} from '../execution/intents/domain'
import { MutationEventType, MutationStore, MutationStoreError, type MutationEvent } from '../execution/mutations/model'
import type { ExecutionProgram } from '../execution/runtime-program'
import { makeExecutionProgram } from '../execution/runtime-program'
import { makeBrokerStateCache } from '../execution/broker-state-cache'
import { WriterFence } from '../execution/writer-fence'
import { canonicalHashV1Result } from '../hash'
import { decodeJevPortfolio, JevPositionStore, JevPurpose } from '../jev/portfolio'
import { quantityScale } from '../quantity'
import { atTestTime } from '../effect-test-support'
import {
  cycleStoreFixture,
  intentStoreFixture,
  mutationStoreFixture,
  noProtection,
  withFixtureIntentStore,
  withFixtureMutationStore,
} from '../testing/execution-stores.test-support'
import { utcInstantFromEpochMillis } from '../time'
import { CandidateObservationStore } from './candidate-observation'
import { prepareClosingExecutionCycleDecision } from './decision-builder'
import { executeBoundExecutionCycle } from './execution-cycle/bound-execution'
import { ensureExecutionCycleClosure } from './execution-cycle/closure'
import { decidePreparedMutationIntent } from './mutation-decisions'
import { reconciliationForPreparation } from './recovery-driver/reconciliation-cache'
import {
  acceptedSubmit,
  accountId,
  calendarRead,
  decisionBrokerRead,
  executionLifecycleFixture,
  fixtureRecoveryDriver,
  generationHash,
  heldPosition,
  makeExactReconciliationServices,
  provideJevTestServices,
  reconciliationResultAt,
  sandboxExecutionProgram,
  storedIntent,
  unusedExecutionStores,
  withEmptyCandidateObservations,
  withExecutionStores,
} from './observe-composition-harness.test-support'

const makeTwoIntentEntryDoc = async (fixture: Awaited<ReturnType<typeof executionLifecycleFixture>>) => {
  const baseDoc = fixture.document
  if (baseDoc.targetPlan.status !== 'PLANNED') {
    throw new Error('expected planned targetPlan')
  }
  const firstIntent = fixture.intent
  const firstTargetIntent = baseDoc.targetPlan.intentTargets[0]!
  const firstTarget = baseDoc.targetPlan.targets.find((target) => target.symbol === firstTargetIntent.symbol)!
  const firstRiskBinding = baseDoc.deltaRisk[0]!
  const secondSymbol = firstTargetIntent.symbol === 'MSFT' ? 'AAPL' : 'MSFT'
  const secondTargetIntent = { ...firstTargetIntent, symbol: secondSymbol }
  const secondTarget = { ...firstTarget, symbol: secondSymbol }
  const secondIntent = await Effect.runPromise(
    planExecutionIntent(
      {
        schemaVersion: 'bayn.intent-plan.v3',
        ...secondTargetIntent,
        notionalLimitMicros: firstRiskBinding.notionalLimitMicros,
        limitPriceMicros: firstRiskBinding.limitPriceMicros,
        ...(firstRiskBinding.protection === undefined ? {} : { protection: firstRiskBinding.protection }),
        createdAt: baseDoc.createdAt,
      },
      {
        authority: {
          schemaVersion: 'bayn.paper-authority.v1',
          generationHash: baseDoc.bindings.authorityGenerationHash,
          maximum: Authority.Execution,
          effective: Authority.Execution,
          kill: KillState.Clear,
          version: 1,
          updatedAt: baseDoc.createdAt,
        },
      },
    ),
  )
  const { decisionId: _firstDecisionId, ...secondDecisionMaterial } = {
    ...firstRiskBinding.evaluation.decision,
    intentId: secondIntent.intentId,
  }
  const secondRiskDecision = {
    ...secondDecisionMaterial,
    decisionId: Result.getOrThrow(canonicalHashV1Result(secondDecisionMaterial)),
  }
  const multiDoc: typeof baseDoc = {
    ...baseDoc,
    orderedIntentIds: [firstIntent.intentId, secondIntent.intentId],
    targetPlan: {
      ...baseDoc.targetPlan,
      targets: [...baseDoc.targetPlan.targets.filter((target) => target.symbol !== secondSymbol), secondTarget],
      intentTargets: [firstTargetIntent, secondTargetIntent],
    },
    deltaRisk: [
      firstRiskBinding,
      {
        ...firstRiskBinding,
        evaluation: { ...firstRiskBinding.evaluation, decision: secondRiskDecision },
      },
    ],
  }
  return { baseDoc, firstIntent, secondIntent, multiDoc }
}

const filledOrderWithProtection = (
  intent: Intent,
  brokerOrderId: string,
  observedAt: string,
  status: OrderStatus = OrderStatus.Filled,
  filledQuantityAtoms: string = intent.quantityAtoms ?? '0',
): { readonly orders: readonly Order[]; readonly position: Position } => {
  const accepted = acceptedSubmit(intent, brokerOrderId, intent.createdAt)
  const pending = Result.getOrThrow(decidePreparedMutationIntent(intent, accepted))
  if (pending._tag !== 'Pending') throw new Error('Expected Pending decision for accepted submit')
  const parent: Order = {
    ...pending.order,
    status,
    filledQuantityAtoms,
    observedAt,
  }
  const protection = intent.protection
  const children: Order[] =
    protection?._tag === 'Bracket'
      ? [
          {
            schemaVersion: 'bayn.order.v3',
            accountId: intent.accountId,
            brokerOrderId: `${brokerOrderId}-profit`,
            parentBrokerOrderId: brokerOrderId,
            clientOrderId: `${intent.clientOrderId}-profit`,
            intentId: intent.intentId,
            symbol: intent.symbol,
            side: OrderSide.Sell,
            orderType: OrderType.Limit,
            timeInForce: intent.timeInForce,
            quantityAtoms: intent.quantityAtoms ?? '0',
            filledQuantityAtoms: '0',
            limitPriceMicros: protection.profitLimitPriceMicros,
            status: OrderStatus.New,
            observedAt,
          },
          {
            schemaVersion: 'bayn.order.v3',
            accountId: intent.accountId,
            brokerOrderId: `${brokerOrderId}-stop`,
            parentBrokerOrderId: brokerOrderId,
            clientOrderId: `${intent.clientOrderId}-stop`,
            intentId: intent.intentId,
            symbol: intent.symbol,
            side: OrderSide.Sell,
            orderType: OrderType.StopLimit,
            timeInForce: intent.timeInForce,
            quantityAtoms: intent.quantityAtoms ?? '0',
            filledQuantityAtoms: '0',
            stopPriceMicros: protection.stopPriceMicros,
            limitPriceMicros: protection.stopLimitPriceMicros,
            status: OrderStatus.New,
            observedAt,
          },
        ]
      : []
  const notional = ((BigInt(filledQuantityAtoms) * BigInt(intent.limitPriceMicros)) / 1_000_000_000n).toString()
  const position: Position = {
    schemaVersion: 'bayn.position.v2',
    accountId: intent.accountId,
    symbol: intent.symbol,
    quantityAtoms: filledQuantityAtoms,
    averageEntryPriceMicros: intent.limitPriceMicros,
    costBasisMicros: notional,
    marketPriceMicros: intent.limitPriceMicros,
    marketValueMicros: notional,
    unrealizedPnlMicros: '0',
    observedAt,
  }
  return { orders: [parent, ...children], position }
}

const expiredEntryBrokerOrder = (intent: Intent, brokerOrderId: string, observedAt: string): RawBrokerOrder => {
  const request = Result.getOrThrow(orderRequestBody(intent))
  const parent: RawBrokerOrder = {
    accountId: intent.accountId,
    brokerOrderId,
    clientOrderId: intent.clientOrderId,
    createdAt: intent.createdAt,
    assetId: 'expired-entry-asset',
    assetClass: AssetClass.UsEquity,
    symbol: intent.symbol,
    quantityAtoms: intent.quantityAtoms,
    filledQuantityAtoms: '0',
    orderClass:
      request.order_class === 'bracket'
        ? OrderClass.Bracket
        : request.order_class === 'oco'
          ? OrderClass.OneCancelsOther
          : OrderClass.Simple,
    orderType: request.type,
    side: request.side,
    timeInForce: request.time_in_force,
    limitPriceMicros: intent.limitPriceMicros,
    status: RawOrderStatus.New,
    extendedHours: request.extended_hours,
    observedAt,
  }
  const protection = intent.protection
  return protection?._tag !== 'Bracket'
    ? parent
    : {
        ...parent,
        legs: [
          {
            ...parent,
            brokerOrderId: `${brokerOrderId}-profit`,
            parentBrokerOrderId: parent.brokerOrderId,
            clientOrderId: `${intent.clientOrderId}-profit`,
            side: RawOrderSide.Sell,
            status: RawOrderStatus.Held,
            limitPriceMicros: protection.profitLimitPriceMicros,
          },
          {
            ...parent,
            brokerOrderId: `${brokerOrderId}-stop`,
            parentBrokerOrderId: parent.brokerOrderId,
            clientOrderId: `${intent.clientOrderId}-stop`,
            side: RawOrderSide.Sell,
            status: RawOrderStatus.Held,
            orderType: RawOrderType.StopLimit,
            stopPriceMicros: protection.stopPriceMicros,
            limitPriceMicros: protection.stopLimitPriceMicros,
          },
        ],
      }
}

const brokerWithProjection = (
  healthSnapshot: Effect.Effect<unknown, BrokerReadError>,
  overrides: Partial<BrokerReadShape> = {},
  reconciliationSnapshot: NonNullable<BrokerReadShape['projection']>['reconciliationSnapshot'] = Effect.die(
    new Error('unused reconciliationSnapshot'),
  ),
): BrokerReadShape => {
  const base: BrokerReadShape = {
    ...decisionBrokerRead(() => Effect.die(new Error('unused broker read'))),
    ...overrides,
  }
  return {
    ...base,
    projection: {
      healthSnapshot: healthSnapshot as NonNullable<NonNullable<BrokerReadShape['projection']>['healthSnapshot']>,
      reconciliationSnapshot,
      submissionSnapshot: () => Effect.die(new Error('unused submissionSnapshot')),
      fresh: base,
      invalidate: Effect.void,
      withMutation: (effect) => effect,
    },
  }
}

describe('full-fill carry latency regressions', () => {
  test('multi-leg cycle recovers already-filled leg1 and submits leg2 in the same pass with one reconciliation', async () => {
    const fixture = await executionLifecycleFixture()
    const { baseDoc, firstIntent, secondIntent, multiDoc } = await makeTwoIntentEntryDoc(fixture)
    const createdAt = baseDoc.createdAt
    const reconciledAt = utcInstantFromEpochMillis(Date.parse(createdAt) + 1_000)
    const accepted = acceptedSubmit(firstIntent, 'leg1-broker-order', createdAt)
    const recoveryFound: MutationEvent = {
      ...accepted,
      eventId: 'f'.repeat(64),
      sequence: 3,
      eventType: MutationEventType.RecoveryFound,
      occurredAt: utcInstantFromEpochMillis(Date.parse(reconciledAt) + 200),
    }

    const records = new Map<string, StoredIntent>([
      [firstIntent.intentId, storedIntent(firstIntent, IntentState.Acknowledged, createdAt)],
      [secondIntent.intentId, storedIntent(secondIntent, IntentState.Approved, createdAt)],
    ])
    const submits = new Map<string, MutationEvent | undefined>([[firstIntent.intentId, accepted]])
    const { orders, position } = filledOrderWithProtection(firstIntent, 'leg1-broker-order', reconciledAt)
    let reconciliationCount = 0
    let recoverCalls = 0
    let submitCalls: string[] = []
    let preserveFlags: Array<boolean | undefined> = []

    const intentStore: IntentStoreService = intentStoreFixture({
      ...noProtection,
      commit: (intent) => {
        const rec = records.get(intent.intentId) ?? storedIntent(intent, IntentState.Approved, createdAt)
        records.set(intent.intentId, rec)
        return Effect.succeed({ record: rec, deduplicated: true })
      },
      read: (id) => {
        const rec = records.get(id)
        return Effect.succeed(rec === undefined ? Option.none() : Option.some(rec))
      },
      protectionForCycle: () => Effect.succeed(Array.from(records.values())),
    })
    const mutationStore = mutationStoreFixture({
      latest: (id, op) => Effect.succeed(op === MutationOperation.Submit ? submits.get(id) : undefined),
    })
    const program: ExecutionProgram = {
      ...sandboxExecutionProgram(),
      recover: (id, op, options?: { readonly preserveBrokerStateCache?: boolean }) =>
        Effect.sync(() => {
          recoverCalls += 1
          preserveFlags.push(options?.preserveBrokerStateCache)
          expect(id).toBe(firstIntent.intentId)
          expect(op).toBe(MutationOperation.Submit)
          submits.set(id, recoveryFound)
          records.set(
            id,
            storedIntent(firstIntent, IntentState.Terminal, recoveryFound.occurredAt, TerminalOutcome.Filled),
          )
          return recoveryFound
        }),
      submit: (id) =>
        Effect.sync(() => {
          submitCalls.push(id)
          const submitted = acceptedSubmit(secondIntent, 'leg2-broker-order', recoveryFound.occurredAt)
          submits.set(id, submitted)
          return submitted
        }),
    } as ExecutionProgram

    const rawParentBase = expiredEntryBrokerOrder(fixture.intent, 'cycle1-broker-order', reconciledAt)
    const rawBracketParent: RawBrokerOrder = {
      ...rawParentBase,
      status: RawOrderStatus.Filled,
      filledQuantityAtoms: fixture.intent.quantityAtoms,
      legs: (rawParentBase.legs ?? []).map((leg) => ({ ...leg, status: RawOrderStatus.New })),
    }
    const baseReconciliation = reconciliationResultAt(reconciledAt, 0, 0, [position], orders, Authority.Execution)
    const initialReconciliation = {
      ...baseReconciliation,
      ...(fixture.intent.protection === undefined
        ? {}
        : {
            protectionGroups: [
              {
                intentId: fixture.intent.intentId,
                symbol: fixture.intent.symbol,
                quantityAtoms: fixture.intent.quantityAtoms,
                protection: fixture.intent.protection,
                parent: {
                  value: rawBracketParent,
                  evidence: {
                    requestId: 'cycle1-bracket-parent',
                    status: 200,
                    contentHash: '4'.repeat(64),
                    observedAt: reconciledAt,
                  },
                },
              },
            ],
          }),
    }
    const outcome = await Effect.runPromise(
      atTestTime(Date.parse(reconciledAt), () =>
        Effect.gen(function* () {
          const preparationReconciliation = yield* reconciliationForPreparation(
            initialReconciliation,
            Effect.sync(() => {
              reconciliationCount += 1
              return initialReconciliation
            }),
            Effect.succeed(initialReconciliation.riskContext.authority!),
            fixture.policy.maxBrokerStateAgeMs,
          )
          reconciliationCount += 1
          return yield* executeBoundExecutionCycle(
            fixture.input,
            fixture.preparation,
            fixture.policy,
            fixture.boundCycle,
            multiDoc,
            {
              read: preparationReconciliation.read,
              refresh: preparationReconciliation.refresh,
            },
            { _tag: 'Mutation', executionProgram: program },
          )
        }),
      ).pipe(
        Effect.provideService(IntentStore, intentStore),
        Effect.provideService(MutationStore, mutationStore),
        Effect.provideService(CycleStore, cycleStoreFixture({})),
        Effect.provideService(BrokerRead, brokerWithProjection(Effect.succeed({ status: 'ok' }))),
        withExecutionStores(unusedExecutionStores, {
          restrictAuthority: () => Effect.die(new Error('must not restrict authority')),
        }),
        Effect.provideService(WriterFence, { check: Effect.void, transaction: (effect) => effect }),
        withEmptyCandidateObservations,
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
      ),
    )

    expect(recoverCalls).toBe(1)
    expect(preserveFlags).toEqual([true])
    expect(submitCalls).toEqual([secondIntent.intentId])
    expect(reconciliationCount).toBe(1)
    expect(outcome._tag).toBe('PostMutationReconciliation')
    if (outcome._tag === 'PostMutationReconciliation') {
      expect(outcome.logContext.intentId).toBe(secondIntent.intentId)
      expect(outcome.logContext.mutationAction).toBe('SUBMIT')
    }
  })

  test('already-filled protected entry recovers and reaches JEV_POSITION_HELD in the same pass with one reconciliation', async () => {
    const fixture = await executionLifecycleFixture()
    const createdAt = fixture.document.createdAt
    const reconciledAt = utcInstantFromEpochMillis(Date.parse(createdAt) + 1_000)
    const accepted = acceptedSubmit(fixture.intent, 'cycle1-broker-order', createdAt)
    const recoveryFound: MutationEvent = {
      ...accepted,
      eventId: 'f'.repeat(64),
      sequence: 3,
      eventType: MutationEventType.RecoveryFound,
      occurredAt: utcInstantFromEpochMillis(Date.parse(reconciledAt) + 200),
    }

    const records = new Map<string, StoredIntent>([
      [fixture.intent.intentId, storedIntent(fixture.intent, IntentState.Acknowledged, createdAt)],
    ])
    const submits = new Map<string, MutationEvent | undefined>([[fixture.intent.intentId, accepted]])
    const { orders, position } = filledOrderWithProtection(fixture.intent, 'cycle1-broker-order', reconciledAt)
    let reconciliationCount = 0
    let recoverCalls = 0

    const intentStore: IntentStoreService = intentStoreFixture({
      ...noProtection,
      commit: (intent) => {
        const rec = records.get(intent.intentId) ?? storedIntent(intent, IntentState.Approved, createdAt)
        records.set(intent.intentId, rec)
        return Effect.succeed({ record: rec, deduplicated: true })
      },
      read: (id) => {
        const rec = records.get(id)
        return Effect.succeed(rec === undefined ? Option.none() : Option.some(rec))
      },
      protectionForCycle: () => Effect.succeed(Array.from(records.values())),
    })
    const mutationStore = mutationStoreFixture({
      latest: (id, op) => Effect.succeed(op === MutationOperation.Submit ? submits.get(id) : undefined),
    })
    const program: ExecutionProgram = {
      ...sandboxExecutionProgram(),
      recover: (id) =>
        Effect.sync(() => {
          recoverCalls += 1
          submits.set(id, recoveryFound)
          records.set(
            id,
            storedIntent(fixture.intent, IntentState.Terminal, recoveryFound.occurredAt, TerminalOutcome.Filled),
          )
          return recoveryFound
        }),
    }

    const rawParentBase = expiredEntryBrokerOrder(fixture.intent, 'cycle1-broker-order', reconciledAt)
    const rawBracketParent: RawBrokerOrder = {
      ...rawParentBase,
      status: RawOrderStatus.Filled,
      filledQuantityAtoms: fixture.intent.quantityAtoms,
      legs: (rawParentBase.legs ?? []).map((leg) => ({ ...leg, status: RawOrderStatus.New })),
    }
    const baseReconciliation = reconciliationResultAt(reconciledAt, 0, 0, [position], orders, Authority.Execution)
    const initialReconciliation = {
      ...baseReconciliation,
      ...(fixture.intent.protection === undefined
        ? {}
        : {
            protectionGroups: [
              {
                intentId: fixture.intent.intentId,
                symbol: fixture.intent.symbol,
                quantityAtoms: fixture.intent.quantityAtoms,
                protection: fixture.intent.protection,
                parent: {
                  value: rawBracketParent,
                  evidence: {
                    requestId: 'cycle1-bracket-parent',
                    status: 200,
                    contentHash: '4'.repeat(64),
                    observedAt: reconciledAt,
                  },
                },
              },
            ],
          }),
    }
    const outcome = await Effect.runPromise(
      atTestTime(Date.parse(reconciledAt), () =>
        Effect.gen(function* () {
          const preparationReconciliation = yield* reconciliationForPreparation(
            initialReconciliation,
            Effect.sync(() => {
              reconciliationCount += 1
              return initialReconciliation
            }),
            Effect.succeed(initialReconciliation.riskContext.authority!),
            fixture.policy.maxBrokerStateAgeMs,
          )
          reconciliationCount += 1
          return yield* executeBoundExecutionCycle(
            fixture.input,
            fixture.preparation,
            fixture.policy,
            fixture.boundCycle,
            fixture.document,
            {
              read: preparationReconciliation.read,
              refresh: preparationReconciliation.refresh,
            },
            { _tag: 'Mutation', executionProgram: program },
          )
        }),
      ).pipe(
        Effect.provideService(IntentStore, intentStore),
        Effect.provideService(MutationStore, mutationStore),
        Effect.provideService(CycleStore, cycleStoreFixture({})),
        Effect.provideService(BrokerRead, brokerWithProjection(Effect.succeed({ status: 'ok' }))),
        withExecutionStores(unusedExecutionStores, {
          restrictAuthority: () => Effect.die(new Error('must not restrict authority')),
        }),
        Effect.provideService(WriterFence, { check: Effect.void, transaction: (effect) => effect }),
        withEmptyCandidateObservations,
        Effect.provideService(JevPositionStore, {
          read: ({ entryDecisionHash, brokerState }) => {
            const strategyDecision = fixture.document.strategyDecision
            if (strategyDecision === undefined || !('exitPolicy' in strategyDecision)) {
              throw new Error('Expected bound strategy exitPolicy in fixture')
            }
            return Effect.fromResult(
              decodeJevPortfolio({
                purpose: JevPurpose.Manage,
                entryDecisionHash,
                exitPolicy: strategyDecision.exitPolicy,
                brokerState,
                protectionIntentIds: [fixture.intent.intentId],
                entryIntentIds: [fixture.intent.intentId],
                entryFills: [
                  {
                    schemaVersion: 'bayn.fill.v2',
                    accountId: fixture.intent.accountId,
                    fillId: 'cycle1-fill-1',
                    brokerOrderId: 'cycle1-broker-order',
                    clientOrderId: fixture.intent.clientOrderId,
                    intentId: fixture.intent.intentId,
                    symbol: fixture.intent.symbol,
                    side: fixture.intent.side,
                    quantityAtoms: fixture.intent.quantityAtoms,
                    priceAtoms: String(BigInt(fixture.intent.limitPriceMicros) * 1000n),
                    feeMicros: '0',
                    occurredAt: reconciledAt,
                  },
                ],
                entryInventoryDebit: { quantityAtoms: '0', costBasisMicros: '0' },
                protectionDisposals: { quantityAtoms: '0', costBasisMicros: '0' },
                exitRequestedAt: null,
                profitExitRequested: false,
              }),
            ).pipe(
              Effect.flatMap((portfolio) =>
                portfolio.purpose === JevPurpose.Manage
                  ? Effect.succeed(portfolio)
                  : Effect.die(new Error('Expected Manage Jev portfolio')),
              ),
              Effect.orDie,
            )
          },
        }),
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
      ),
    )

    expect(recoverCalls).toBe(1)
    expect(reconciliationCount).toBe(1)
    expect(outcome).toMatchObject({ _tag: 'Wait', waitReason: 'JEV_POSITION_HELD' })
  })

  test('refuses same-pass reuse when broker state goes stale during RECOVER_SUBMIT', async () => {
    const fixture = await executionLifecycleFixture()
    const { baseDoc, firstIntent, secondIntent, multiDoc } = await makeTwoIntentEntryDoc(fixture)
    const createdAt = baseDoc.createdAt
    const reconciledAt = utcInstantFromEpochMillis(Date.parse(createdAt) + 1_000)
    const accepted = acceptedSubmit(firstIntent, 'leg1-stale-order', createdAt)
    const recoveryFound: MutationEvent = {
      ...accepted,
      eventId: 'f'.repeat(64),
      sequence: 3,
      eventType: MutationEventType.RecoveryFound,
      occurredAt: utcInstantFromEpochMillis(Date.parse(reconciledAt) + 200),
    }

    const records = new Map<string, StoredIntent>([
      [firstIntent.intentId, storedIntent(firstIntent, IntentState.Acknowledged, createdAt)],
      [secondIntent.intentId, storedIntent(secondIntent, IntentState.Approved, createdAt)],
    ])
    const submits = new Map<string, MutationEvent | undefined>([[firstIntent.intentId, accepted]])
    const { orders, position } = filledOrderWithProtection(firstIntent, 'leg1-stale-order', reconciledAt)
    let submitCalls = 0

    const program: ExecutionProgram = {
      ...sandboxExecutionProgram(),
      recover: (id) =>
        TestClock.adjust(`${fixture.policy.maxBrokerStateAgeMs + 1} millis`).pipe(
          Effect.andThen(
            Effect.sync(() => {
              submits.set(id, recoveryFound)
              records.set(
                id,
                storedIntent(firstIntent, IntentState.Terminal, recoveryFound.occurredAt, TerminalOutcome.Filled),
              )
              return recoveryFound
            }),
          ),
        ),
      submit: () =>
        Effect.sync(() => {
          submitCalls += 1
          return acceptedSubmit(secondIntent, 'should-not-submit', recoveryFound.occurredAt)
        }),
    }

    const rawParentBase = expiredEntryBrokerOrder(fixture.intent, 'cycle1-broker-order', reconciledAt)
    const rawBracketParent: RawBrokerOrder = {
      ...rawParentBase,
      status: RawOrderStatus.Filled,
      filledQuantityAtoms: fixture.intent.quantityAtoms,
      legs: (rawParentBase.legs ?? []).map((leg) => ({ ...leg, status: RawOrderStatus.New })),
    }
    const baseReconciliation = reconciliationResultAt(reconciledAt, 0, 0, [position], orders, Authority.Execution)
    const initialReconciliation = {
      ...baseReconciliation,
      ...(fixture.intent.protection === undefined
        ? {}
        : {
            protectionGroups: [
              {
                intentId: fixture.intent.intentId,
                symbol: fixture.intent.symbol,
                quantityAtoms: fixture.intent.quantityAtoms,
                protection: fixture.intent.protection,
                parent: {
                  value: rawBracketParent,
                  evidence: {
                    requestId: 'cycle1-bracket-parent',
                    status: 200,
                    contentHash: '4'.repeat(64),
                    observedAt: reconciledAt,
                  },
                },
              },
            ],
          }),
    }
    let refreshCount = 0
    const outcome = await Effect.runPromise(
      atTestTime(Date.parse(reconciledAt), () =>
        Effect.gen(function* () {
          const preparationReconciliation = yield* reconciliationForPreparation(
            initialReconciliation,
            Effect.sync(() => {
              refreshCount += 1
              return initialReconciliation
            }),
            Effect.succeed(initialReconciliation.riskContext.authority!),
            fixture.policy.maxBrokerStateAgeMs,
          )
          return yield* executeBoundExecutionCycle(
            fixture.input,
            fixture.preparation,
            fixture.policy,
            fixture.boundCycle,
            multiDoc,
            {
              read: preparationReconciliation.read,
              refresh: preparationReconciliation.refresh,
            },
            { _tag: 'Mutation', executionProgram: program },
          )
        }),
      ).pipe(
        Effect.provideService(
          IntentStore,
          intentStoreFixture({
            ...noProtection,
            commit: (intent) => {
              const rec = records.get(intent.intentId) ?? storedIntent(intent, IntentState.Approved, createdAt)
              return Effect.succeed({ record: rec, deduplicated: true })
            },
            read: (id) => {
              const rec = records.get(id)
              return Effect.succeed(rec === undefined ? Option.none() : Option.some(rec))
            },
          }),
        ),
        Effect.provideService(
          MutationStore,
          mutationStoreFixture({
            latest: (id, op) => Effect.succeed(op === MutationOperation.Submit ? submits.get(id) : undefined),
          }),
        ),
        Effect.provideService(CycleStore, cycleStoreFixture({})),
        Effect.provideService(BrokerRead, brokerWithProjection(Effect.succeed({ status: 'ok' }))),
        withExecutionStores(unusedExecutionStores, {
          restrictAuthority: () => Effect.die(new Error('must not restrict authority')),
        }),
        Effect.provideService(WriterFence, { check: Effect.void, transaction: (effect) => effect }),
        withEmptyCandidateObservations,
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
      ),
    )

    expect(refreshCount).toBe(0)
    expect(submitCalls).toBe(0)
    expect(outcome._tag).not.toBe('Execute' as unknown as string)
    expect(outcome._tag).toBe('PostMutationReconciliation')
  })

  test('partial fill never takes the full-fill same-pass shortcut', async () => {
    const fixture = await executionLifecycleFixture()
    const { baseDoc, firstIntent, secondIntent, multiDoc } = await makeTwoIntentEntryDoc(fixture)
    const createdAt = baseDoc.createdAt
    const reconciledAt = utcInstantFromEpochMillis(Date.parse(createdAt) + 1_000)
    const accepted = acceptedSubmit(firstIntent, 'leg1-partial-order', createdAt)
    const recoveryFound: MutationEvent = {
      ...accepted,
      eventId: 'f'.repeat(64),
      sequence: 3,
      eventType: MutationEventType.RecoveryFound,
      occurredAt: utcInstantFromEpochMillis(Date.parse(reconciledAt) + 200),
    }

    const records = new Map<string, StoredIntent>([
      [firstIntent.intentId, storedIntent(firstIntent, IntentState.Acknowledged, createdAt)],
      [secondIntent.intentId, storedIntent(secondIntent, IntentState.Approved, createdAt)],
    ])
    const submits = new Map<string, MutationEvent | undefined>([[firstIntent.intentId, accepted]])
    const partialQty = '1000000000'
    const { orders, position } = filledOrderWithProtection(
      firstIntent,
      'leg1-partial-order',
      reconciledAt,
      OrderStatus.Canceled,
      partialQty,
    )
    let submitCalls = 0
    let preserveFlags: Array<boolean | undefined> = []

    const program: ExecutionProgram = {
      ...sandboxExecutionProgram(),
      recover: (id, _op, options?: { readonly preserveBrokerStateCache?: boolean }) =>
        Effect.sync(() => {
          preserveFlags.push(options?.preserveBrokerStateCache)
          submits.set(id, recoveryFound)
          records.set(
            id,
            storedIntent(firstIntent, IntentState.Terminal, recoveryFound.occurredAt, TerminalOutcome.Canceled),
          )
          return recoveryFound
        }),
      submit: () =>
        Effect.sync(() => {
          submitCalls += 1
          return acceptedSubmit(secondIntent, 'should-not-submit', recoveryFound.occurredAt)
        }),
    } as ExecutionProgram

    const outcome = await Effect.runPromise(
      atTestTime(Date.parse(reconciledAt), () =>
        executeBoundExecutionCycle(
          fixture.input,
          fixture.preparation,
          fixture.policy,
          fixture.boundCycle,
          multiDoc,
          {
            read: Effect.succeed(reconciliationResultAt(reconciledAt, 0, 0, [position], orders, Authority.Execution)),
            refresh: Effect.die(new Error('must not refresh')),
          },
          { _tag: 'Mutation', executionProgram: program },
        ),
      ).pipe(
        Effect.provideService(
          IntentStore,
          intentStoreFixture({
            ...noProtection,
            commit: (intent) => {
              const rec = records.get(intent.intentId) ?? storedIntent(intent, IntentState.Approved, createdAt)
              return Effect.succeed({ record: rec, deduplicated: true })
            },
            read: (id) => {
              const rec = records.get(id)
              return Effect.succeed(rec === undefined ? Option.none() : Option.some(rec))
            },
          }),
        ),
        Effect.provideService(
          MutationStore,
          mutationStoreFixture({
            latest: (id, op) => Effect.succeed(op === MutationOperation.Submit ? submits.get(id) : undefined),
          }),
        ),
        Effect.provideService(CycleStore, cycleStoreFixture({})),
        Effect.provideService(BrokerRead, brokerWithProjection(Effect.succeed({ status: 'ok' }))),
        withExecutionStores(unusedExecutionStores, {
          restrictAuthority: () => Effect.void,
        }),
        Effect.provideService(WriterFence, { check: Effect.void, transaction: (effect) => effect }),
        withEmptyCandidateObservations,
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
      ),
    )

    expect(submitCalls).toBe(0)
    expect(preserveFlags[0]).not.toBe(true)
    expect(outcome._tag).toBe('PostMutationReconciliation')
  })

  test('idempotent replay and restart recovery advance directly to leg2 without duplicate RECOVER_SUBMIT', async () => {
    const fixture = await executionLifecycleFixture()
    const { baseDoc, firstIntent, secondIntent, multiDoc } = await makeTwoIntentEntryDoc(fixture)
    const createdAt = baseDoc.createdAt
    const reconciledAt = utcInstantFromEpochMillis(Date.parse(createdAt) + 2_000)
    const accepted = acceptedSubmit(firstIntent, 'leg1-restarted-order', createdAt)
    const recoveryFound: MutationEvent = {
      ...accepted,
      eventId: 'f'.repeat(64),
      sequence: 3,
      eventType: MutationEventType.RecoveryFound,
      occurredAt: utcInstantFromEpochMillis(Date.parse(createdAt) + 1_200),
    }

    const records = new Map<string, StoredIntent>([
      [
        firstIntent.intentId,
        storedIntent(firstIntent, IntentState.Terminal, recoveryFound.occurredAt, TerminalOutcome.Filled),
      ],
      [secondIntent.intentId, storedIntent(secondIntent, IntentState.Approved, createdAt)],
    ])
    const submits = new Map<string, MutationEvent | undefined>([[firstIntent.intentId, recoveryFound]])
    const { orders, position } = filledOrderWithProtection(firstIntent, 'leg1-restarted-order', reconciledAt)
    let recoverCalls = 0
    let submitCalls: string[] = []

    const program: ExecutionProgram = {
      ...sandboxExecutionProgram(),
      recover: () =>
        Effect.sync(() => {
          recoverCalls += 1
          throw new Error('must not call recover for already-terminal leg1')
        }),
      submit: (id) =>
        Effect.sync(() => {
          submitCalls.push(id)
          return acceptedSubmit(secondIntent, 'leg2-after-restart', reconciledAt)
        }),
    }

    const outcome = await Effect.runPromise(
      atTestTime(Date.parse(reconciledAt), () =>
        executeBoundExecutionCycle(
          fixture.input,
          fixture.preparation,
          fixture.policy,
          fixture.boundCycle,
          multiDoc,
          {
            read: Effect.succeed(reconciliationResultAt(reconciledAt, 0, 0, [position], orders, Authority.Execution)),
            refresh: Effect.die(new Error('unused refresh')),
          },
          { _tag: 'Mutation', executionProgram: program },
        ),
      ).pipe(
        Effect.provideService(
          IntentStore,
          intentStoreFixture({
            ...noProtection,
            commit: (intent) => {
              const rec = records.get(intent.intentId) ?? storedIntent(intent, IntentState.Approved, createdAt)
              return Effect.succeed({ record: rec, deduplicated: true })
            },
            read: (id) => {
              const rec = records.get(id)
              return Effect.succeed(rec === undefined ? Option.none() : Option.some(rec))
            },
          }),
        ),
        Effect.provideService(
          MutationStore,
          mutationStoreFixture({
            latest: (id, op) => Effect.succeed(op === MutationOperation.Submit ? submits.get(id) : undefined),
          }),
        ),
        Effect.provideService(CycleStore, cycleStoreFixture({})),
        Effect.provideService(BrokerRead, brokerWithProjection(Effect.succeed({ status: 'ok' }))),
        withExecutionStores(unusedExecutionStores, {
          restrictAuthority: () => Effect.die(new Error('must not restrict authority')),
        }),
        Effect.provideService(WriterFence, { check: Effect.void, transaction: (effect) => effect }),
        withEmptyCandidateObservations,
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
      ),
    )

    expect(recoverCalls).toBe(0)
    expect(submitCalls).toEqual([secondIntent.intentId])
    expect(outcome._tag).toBe('PostMutationReconciliation')
    if (outcome._tag === 'PostMutationReconciliation') {
      expect(outcome.logContext.intentId).toBe(secondIntent.intentId)
    }
  })

  test('adverse unknownMutationCount and healthSnapshot failure fall back to POST_MUTATION_RECONCILIATION (1_000ms)', async () => {
    for (const scenario of ['unknown-mutation', 'health-snapshot-failure'] as const) {
      const fixture = await executionLifecycleFixture()
      const { baseDoc, firstIntent, secondIntent, multiDoc } = await makeTwoIntentEntryDoc(fixture)
      const createdAt = baseDoc.createdAt
      const reconciledAt = utcInstantFromEpochMillis(Date.parse(createdAt) + 1_000)
      const accepted = acceptedSubmit(firstIntent, 'leg1-adverse-order', createdAt)
      const recoveryFound: MutationEvent = {
        ...accepted,
        eventId: 'f'.repeat(64),
        sequence: 3,
        eventType: MutationEventType.RecoveryFound,
        occurredAt: utcInstantFromEpochMillis(Date.parse(reconciledAt) + 200),
      }

      const records = new Map<string, StoredIntent>([
        [firstIntent.intentId, storedIntent(firstIntent, IntentState.Acknowledged, createdAt)],
        [secondIntent.intentId, storedIntent(secondIntent, IntentState.Approved, createdAt)],
      ])
      const submits = new Map<string, MutationEvent | undefined>([[firstIntent.intentId, accepted]])
      const { orders, position } = filledOrderWithProtection(firstIntent, 'leg1-adverse-order', reconciledAt)
      let submitCalls = 0
      let preserveFlags: Array<boolean | undefined> = []

      const program: ExecutionProgram = {
        ...sandboxExecutionProgram(),
        recover: (id, _op, options?: { readonly preserveBrokerStateCache?: boolean }) =>
          Effect.sync(() => {
            preserveFlags.push(options?.preserveBrokerStateCache)
            submits.set(id, recoveryFound)
            records.set(
              id,
              storedIntent(firstIntent, IntentState.Terminal, recoveryFound.occurredAt, TerminalOutcome.Filled),
            )
            return recoveryFound
          }),
        submit: () =>
          Effect.sync(() => {
            submitCalls += 1
            return acceptedSubmit(secondIntent, 'should-not-submit', recoveryFound.occurredAt)
          }),
      } as ExecutionProgram

      const healthSnapshot =
        scenario === 'health-snapshot-failure'
          ? Effect.fail(observationUnavailable('projection invalidated during recover'))
          : Effect.succeed({ status: 'ok' })

      const outcome = await Effect.runPromise(
        atTestTime(Date.parse(reconciledAt), () =>
          executeBoundExecutionCycle(
            fixture.input,
            fixture.preparation,
            fixture.policy,
            fixture.boundCycle,
            multiDoc,
            {
              read: Effect.succeed(
                reconciliationResultAt(
                  reconciledAt,
                  scenario === 'unknown-mutation' ? 1 : 0,
                  0,
                  [position],
                  orders,
                  Authority.Execution,
                ),
              ),
              refresh: Effect.die(new Error('unused refresh')),
            },
            { _tag: 'Mutation', executionProgram: program },
          ),
        ).pipe(
          Effect.provideService(
            IntentStore,
            intentStoreFixture({
              ...noProtection,
              commit: (intent) => {
                const rec = records.get(intent.intentId) ?? storedIntent(intent, IntentState.Approved, createdAt)
                return Effect.succeed({ record: rec, deduplicated: true })
              },
              read: (id) => {
                const rec = records.get(id)
                return Effect.succeed(rec === undefined ? Option.none() : Option.some(rec))
              },
            }),
          ),
          Effect.provideService(
            MutationStore,
            mutationStoreFixture({
              latest: (id, op) => Effect.succeed(op === MutationOperation.Submit ? submits.get(id) : undefined),
            }),
          ),
          Effect.provideService(CycleStore, cycleStoreFixture({})),
          Effect.provideService(BrokerRead, brokerWithProjection(healthSnapshot)),
          withExecutionStores(unusedExecutionStores, {
            restrictAuthority: () => Effect.void,
          }),
          Effect.provideService(WriterFence, { check: Effect.void, transaction: (effect) => effect }),
          withEmptyCandidateObservations,
          provideJevTestServices,
          Effect.provide(TestClock.layer()),
        ),
      )

      expect(submitCalls).toBe(0)
      if (scenario === 'unknown-mutation') expect(preserveFlags[0]).not.toBe(true)
      expect(outcome).toMatchObject({
        _tag: 'PostMutationReconciliation',
        delayMs: 1_000,
      })
      if (outcome._tag === 'PostMutationReconciliation') {
        expect(outcome.brokerRefreshRequired).toBeUndefined()
      }
    }
  })

  test('expired entry suppresses repeated orderByClientId for already-FILLED orders and skips lookup when projection is ready', async () => {
    for (const mode of [
      'filled-pending-projection',
      'filled-ready-projection',
      'unfilled-pending-projection',
    ] as const) {
      const fixture = await executionLifecycleFixture()
      const expiry = fixture.risk.evaluation.decision.expiresAt
      const observedAt = utcInstantFromEpochMillis(Date.parse(expiry) + 1_000)
      const brokerOrderId = '22222222-2222-4222-8222-222222222222'
      const accepted = acceptedSubmit(fixture.intent, brokerOrderId, fixture.document.createdAt)
      const record: StoredIntent = {
        ...storedIntent(fixture.intent, IntentState.Acknowledged, accepted.occurredAt),
        decision: fixture.risk.evaluation.decision,
        intent: {
          ...fixture.intent,
          state: IntentState.Acknowledged,
          riskDecisionId: fixture.risk.evaluation.decision.decisionId,
        },
      }
      const order: RawBrokerOrder = {
        ...expiredEntryBrokerOrder(fixture.intent, brokerOrderId, observedAt),
        ...(mode === 'unfilled-pending-projection'
          ? {}
          : { status: RawOrderStatus.Filled, filledQuantityAtoms: fixture.intent.quantityAtoms }),
      }
      const services = makeExactReconciliationServices(Authority.Execution)
      let orderByClientIdCalls = 0
      let cancelCalls = 0
      const pendingError = new BrokerReadError({
        operation: 'preflight',
        kind: BrokerReadErrorKind.ObservationPending,
        message: 'pending broker observation',
        retryable: true,
        observationFailure: 'NO_ADMISSIBLE_CUT',
      })
      const brokerRead = brokerWithProjection(
        mode === 'filled-ready-projection' ? Effect.succeed({ status: 'ok' }) : Effect.fail(pendingError),
        {
          account: mode === 'filled-ready-projection' ? services.brokerRead.account : Effect.fail(pendingError),
          orderByClientId: () =>
            Effect.sync(() => {
              orderByClientIdCalls += 1
              return {
                value: order,
                evidence: {
                  requestId: 'expired-entry-lookup',
                  status: 200,
                  contentHash: '4'.repeat(64),
                  observedAt,
                },
              }
            }),
        },
        Effect.fail(pendingError),
      )
      const program: ExecutionProgram = {
        ...sandboxExecutionProgram(),
        cancel: (id) =>
          Effect.sync(() => {
            cancelCalls += 1
            return {
              ...accepted,
              eventId: 'e'.repeat(64),
              sequence: 3,
              operation: MutationOperation.Cancel,
              eventType: MutationEventType.CancelAccepted,
              intentId: id,
              occurredAt: observedAt,
            }
          }),
      }
      const cycleStore = cycleStoreFixture({
        readOldestUnfinished: () => Effect.succeed(Option.some(fixture.boundCycle)),
        readUnfinished: () => Effect.succeed([fixture.boundCycle]),
        readDecisionDocument: () => Effect.succeed(Option.some(fixture.document)),
      })

      await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(observedAt))
          const driver = yield* fixtureRecoveryDriver(
            fixture,
            () => Effect.die(new Error('unexpected decision build')),
            {
              input: fixture.input,
              capability: { _tag: 'Mutation', executionProgram: program },
            },
          )
          const first = yield* driver.advance
          if (mode === 'unfilled-pending-projection') {
            expect(orderByClientIdCalls).toBe(1)
            expect(cancelCalls).toBe(1)
            expect(first.observation.result).toBe('SUCCESS')
          } else {
            yield* driver.advance
            yield* driver.advance
            expect(cancelCalls).toBe(0)
            expect(orderByClientIdCalls).toBe(mode === 'filled-ready-projection' ? 0 : 1)
          }
        }).pipe(
          Effect.provideService(BrokerRead, brokerRead),
          Effect.provideService(CycleStore, cycleStore),
          withExecutionStores(services.executionStore),
          Effect.provideService(WriterFence, services.writerFence),
          withFixtureIntentStore({
            read: () => Effect.succeed(Option.some(record)),
          }),
          withFixtureMutationStore({
            latest: (_id, op) => Effect.succeed(op === MutationOperation.Submit ? accepted : undefined),
          }),
          Effect.provideService(CandidateObservationStore, {
            record: () => Effect.die(new Error('unexpected record')),
            latestJevWindowEnd: () => Effect.die(new Error('unexpected latestJevWindowEnd')),
          }),
          provideJevTestServices,
          Effect.provide(TestClock.layer()),
        ),
      )
    }
  })

  test('makeExecutionProgram.recover preserves brokerStateCache only for read-only RECOVERY_FOUND with healthy projection', async () => {
    const fixture = await executionLifecycleFixture()
    const createdAt = fixture.document.createdAt
    const observedAt = utcInstantFromEpochMillis(Date.parse(createdAt) + 1_000)
    const brokerOrderId = '33333333-3333-4333-8333-333333333333'
    const accepted = acceptedSubmit(fixture.intent, brokerOrderId, createdAt)
    const recoveryFound: MutationEvent = {
      ...accepted,
      eventId: 'f'.repeat(64),
      sequence: 3,
      eventType: MutationEventType.RecoveryFound,
      occurredAt: observedAt,
    }
    const { brokerOrderId: _omittedBrokerOrderId, ...acceptedWithoutBrokerOrderId } = accepted
    const recoveryUnknownEvent: MutationEvent = {
      ...acceptedWithoutBrokerOrderId,
      eventId: 'e'.repeat(64),
      sequence: 3,
      eventType: MutationEventType.RecoveryUnknown,
      occurredAt: observedAt,
    }
    const baseProgram = sandboxExecutionProgram()
    const filledOrder: RawBrokerOrder = {
      ...expiredEntryBrokerOrder(fixture.intent, brokerOrderId, observedAt),
      status: RawOrderStatus.Filled,
      filledQuantityAtoms: fixture.intent.quantityAtoms,
    }

    for (const scenario of [
      'preserve-healthy',
      'default-invalidates',
      'health-failure',
      'recover-timeout-unknown',
      'recover-failure',
    ] as const) {
      const cache = makeBrokerStateCache(accountId, generationHash)
      await Effect.runPromise(cache.record(reconciliationResultAt(observedAt, 0, 0, [], [], Authority.Execution)))
      const healthSnapshot =
        scenario === 'health-failure'
          ? Effect.fail(observationUnavailable('projection invalidated'))
          : Effect.succeed({ status: 'ok' })
      const brokerRead = brokerWithProjection(healthSnapshot, {
        orderByClientId: () =>
          scenario === 'recover-timeout-unknown'
            ? Effect.fail(
                new BrokerReadError({
                  operation: 'order-by-client-id',
                  kind: BrokerReadErrorKind.Timeout,
                  message: 'lookup timed out',
                  retryable: true,
                }),
              )
            : Effect.succeed({
                value: filledOrder,
                evidence: {
                  requestId: 'recover-check',
                  status: 200,
                  contentHash: '4'.repeat(64),
                  observedAt,
                },
              }),
      })
      const program = Result.getOrThrow(
        makeExecutionProgram(baseProgram.authority, {
          brokerStateCache: cache,
          verifyBrokerStateVersion: () => Effect.succeed(null),
          brokerRead,
          brokerMutation: {
            submit: () => Effect.die(new Error('unused submit')),
            cancel: () => Effect.die(new Error('unused cancel')),
          },
          intentStore: intentStoreFixture({
            ...noProtection,
            read: () => Effect.succeed(Option.some(storedIntent(fixture.intent, IntentState.Acknowledged, createdAt))),
          }),
          mutationStore: mutationStoreFixture({
            latest: (_id, op) => Effect.succeed(op === MutationOperation.Submit ? accepted : undefined),
            recoveryFound: () =>
              scenario === 'recover-failure'
                ? Effect.fail(
                    new MutationStoreError({
                      operation: 'record-recovery',
                      failure: 'query',
                      message: 'db unavailable',
                    }),
                  )
                : Effect.succeed(recoveryFound),
            recoveryUnknown: () => Effect.succeed(recoveryUnknownEvent),
          }),
          writerFence: { check: Effect.void, transaction: (effect) => effect },
          persistedCapitalGrants: {
            lockForSubmit: () => Effect.die(new Error('unused lockForSubmit')),
            read: () => Effect.die(new Error('unused read')),
          },
          riskPolicy: fixture.policy,
          readFinalExecutionRiskContext: () =>
            Effect.succeed({
              dailyTradedNotionalMicros: '0',
              dayStartEquityMicros: '1000000000',
              peakEquityMicros: '1000000000',
            }),
          currentUtcInstant: Effect.succeed(observedAt),
        }),
      )
      const recoverFn = program.recover as (
        intentId: string,
        operation: MutationOperation,
        options?: { readonly preserveBrokerStateCache?: boolean },
      ) => ReturnType<ExecutionProgram['recover']>
      const recoverExit = await Effect.runPromiseExit(
        atTestTime(Date.parse(observedAt), () =>
          recoverFn(
            fixture.intent.intentId,
            MutationOperation.Submit,
            scenario === 'default-invalidates' ? undefined : { preserveBrokerStateCache: true },
          ),
        ).pipe(Effect.provide(TestClock.layer())),
      )
      if (scenario === 'recover-failure') {
        expect(recoverExit._tag).toBe('Failure')
      } else {
        expect(recoverExit._tag).toBe('Success')
      }
      const cacheTake = await Effect.runPromise(
        cache.take(observedAt, fixture.policy.maxBrokerStateAgeMs).pipe(Effect.result),
      )
      expect(Result.isSuccess(cacheTake)).toBe(scenario === 'preserve-healthy')
    }
  })

  const makeManagePositionStore = (
    fixture: Awaited<ReturnType<typeof executionLifecycleFixture>>,
    brokerOrderId: string,
    occurredAt: string,
    disposedQuantityAtoms: bigint = 0n,
  ) => ({
    read: ({ entryDecisionHash, brokerState }: Parameters<typeof JevPositionStore.Service.read>[0]) => {
      const strategyDecision = fixture.document.strategyDecision
      if (strategyDecision === undefined || !('exitPolicy' in strategyDecision)) {
        throw new Error('Expected bound strategy exitPolicy in fixture')
      }
      const disposedCostBasisMicros = (disposedQuantityAtoms * BigInt(fixture.intent.limitPriceMicros)) / quantityScale
      return Effect.fromResult(
        decodeJevPortfolio({
          purpose: JevPurpose.Manage,
          entryDecisionHash,
          exitPolicy: strategyDecision.exitPolicy,
          brokerState,
          protectionIntentIds: [fixture.intent.intentId],
          entryIntentIds: [fixture.intent.intentId],
          entryFills: [
            {
              schemaVersion: 'bayn.fill.v2',
              accountId: fixture.intent.accountId,
              fillId: `${brokerOrderId}-fill-1`,
              brokerOrderId,
              clientOrderId: fixture.intent.clientOrderId,
              intentId: fixture.intent.intentId,
              symbol: fixture.intent.symbol,
              side: fixture.intent.side,
              quantityAtoms: fixture.intent.quantityAtoms,
              priceAtoms: String(BigInt(fixture.intent.limitPriceMicros) * 1000n),
              feeMicros: '0',
              occurredAt,
            },
          ],
          entryInventoryDebit: { quantityAtoms: '0', costBasisMicros: '0' },
          protectionDisposals: {
            quantityAtoms: disposedQuantityAtoms.toString(),
            costBasisMicros: disposedCostBasisMicros.toString(),
          },
          exitRequestedAt: null,
          profitExitRequested: false,
        }),
      ).pipe(
        Effect.flatMap((portfolio) =>
          portfolio.purpose === JevPurpose.Manage
            ? Effect.succeed(portfolio)
            : Effect.die(new Error('Expected Manage Jev portfolio')),
        ),
        Effect.orDie,
      )
    },
  })

  for (const mode of ['ordinary', 'same-pass-full-fill'] as const) {
    test(`WaitForClose executes prepared protection step (${mode})`, async () => {
      const fixture = await executionLifecycleFixture()
      const createdAt = fixture.document.createdAt
      const reconciledAt = utcInstantFromEpochMillis(Date.parse(createdAt) + 1_000)
      const brokerOrderId = `protect-${mode}-entry-order`
      const accepted = acceptedSubmit(fixture.intent, brokerOrderId, createdAt)
      const recoveryFound: MutationEvent = {
        ...accepted,
        eventId: 'f'.repeat(64),
        sequence: 3,
        eventType: MutationEventType.RecoveryFound,
        occurredAt:
          mode === 'ordinary'
            ? utcInstantFromEpochMillis(Date.parse(createdAt) + 500)
            : utcInstantFromEpochMillis(Date.parse(reconciledAt) + 200),
      }
      const initialEntryEvent = mode === 'ordinary' ? recoveryFound : accepted
      const initialEntryRecord =
        mode === 'ordinary'
          ? storedIntent(fixture.intent, IntentState.Terminal, recoveryFound.occurredAt, TerminalOutcome.Filled)
          : storedIntent(fixture.intent, IntentState.Acknowledged, createdAt)

      const records = new Map<string, StoredIntent>([[fixture.intent.intentId, initialEntryRecord]])
      const submits = new Map<string, MutationEvent | undefined>([[fixture.intent.intentId, initialEntryEvent]])
      const { orders, position } = filledOrderWithProtection(fixture.intent, brokerOrderId, reconciledAt)
      // Filled parent order with open whole-share position and NO active protective children.
      const unprotectedOrders = [orders[0]!]
      const initialReconciliation = reconciliationResultAt(
        reconciledAt,
        0,
        0,
        [position],
        unprotectedOrders,
        Authority.Execution,
      )

      let reconciliationCount = 0
      let recoverCalls = 0
      const committedProtectionIds: string[] = []
      const submitCalls: string[] = []

      const intentStore: IntentStoreService = intentStoreFixture({
        ...noProtection,
        commit: (intent) => {
          const rec = records.get(intent.intentId) ?? storedIntent(intent, IntentState.Approved, createdAt)
          records.set(intent.intentId, rec)
          return Effect.succeed({ record: rec, deduplicated: true })
        },
        commitClosing: (intent, decision) =>
          Effect.sync(() => {
            const rec: StoredIntent = {
              ...storedIntent(intent, IntentState.Approved, reconciledAt),
              decision,
            }
            records.set(intent.intentId, rec)
            committedProtectionIds.push(intent.intentId)
            return { record: rec, deduplicated: false }
          }),
        read: (id) => {
          const rec = records.get(id)
          return Effect.succeed(rec === undefined ? Option.none() : Option.some(rec))
        },
        protectionForCycle: () =>
          Effect.succeed(Array.from(records.values()).filter((rec) => rec.intent.intentId !== fixture.intent.intentId)),
      })
      const mutationStore = mutationStoreFixture({
        latest: (id, op) => Effect.succeed(op === MutationOperation.Submit ? submits.get(id) : undefined),
      })
      const program: ExecutionProgram = {
        ...sandboxExecutionProgram(),
        recover: (id) =>
          Effect.sync(() => {
            recoverCalls += 1
            submits.set(id, recoveryFound)
            records.set(
              id,
              storedIntent(fixture.intent, IntentState.Terminal, recoveryFound.occurredAt, TerminalOutcome.Filled),
            )
            return recoveryFound
          }),
        submit: (id) =>
          Effect.sync(() => {
            submitCalls.push(id)
            const rec = records.get(id)
            if (rec === undefined) throw new Error(`unexpected submit for unknown intent ${id}`)
            const submitted = acceptedSubmit(rec.intent, `protect-${mode}-order`, reconciledAt)
            submits.set(id, submitted)
            return submitted
          }),
      }

      const outcome = await Effect.runPromise(
        atTestTime(Date.parse(reconciledAt), () =>
          Effect.gen(function* () {
            const preparationReconciliation = yield* reconciliationForPreparation(
              initialReconciliation,
              Effect.sync(() => {
                reconciliationCount += 1
                return initialReconciliation
              }),
              Effect.succeed(initialReconciliation.riskContext.authority!),
              fixture.policy.maxBrokerStateAgeMs,
            )
            reconciliationCount += 1
            return yield* executeBoundExecutionCycle(
              fixture.input,
              fixture.preparation,
              fixture.policy,
              fixture.boundCycle,
              fixture.document,
              {
                read: preparationReconciliation.read,
                refresh: preparationReconciliation.refresh,
              },
              { _tag: 'Mutation', executionProgram: program },
            )
          }),
        ).pipe(
          Effect.provideService(IntentStore, intentStore),
          Effect.provideService(MutationStore, mutationStore),
          Effect.provideService(CycleStore, cycleStoreFixture({})),
          Effect.provideService(BrokerRead, brokerWithProjection(Effect.succeed({ status: 'ok' }))),
          withExecutionStores(unusedExecutionStores, {
            restrictAuthority: () => Effect.die(new Error('must not restrict authority')),
          }),
          Effect.provideService(WriterFence, { check: Effect.void, transaction: (effect) => effect }),
          withEmptyCandidateObservations,
          Effect.provideService(JevPositionStore, makeManagePositionStore(fixture, brokerOrderId, reconciledAt)),
          provideJevTestServices,
          Effect.provide(TestClock.layer()),
        ),
      )

      expect(recoverCalls).toBe(mode === 'ordinary' ? 0 : 1)
      expect(reconciliationCount).toBe(1)
      expect(committedProtectionIds).toHaveLength(1)
      const protectionIntentId = committedProtectionIds[0]!
      expect(submitCalls).toEqual([protectionIntentId])
      expect(outcome).toMatchObject({
        _tag: 'PostMutationReconciliation',
        logContext: {
          intentId: protectionIntentId,
          mutationAction: 'SUBMIT',
          mutationPhase: 'CLOSE',
        },
      })
    })
  }

  for (const mode of ['ordinary', 'same-pass-full-fill'] as const) {
    test(`WaitForClose executes prepared liquidation step (${mode})`, async () => {
      const fixture = await executionLifecycleFixture()
      const createdAt = fixture.document.createdAt
      const reconciledAt = utcInstantFromEpochMillis(Date.parse(createdAt) + 1_000)
      const brokerOrderId = `liquidate-${mode}-entry-order`
      const accepted = acceptedSubmit(fixture.intent, brokerOrderId, createdAt)
      const recoveryFound: MutationEvent = {
        ...accepted,
        eventId: 'f'.repeat(64),
        sequence: 3,
        eventType: MutationEventType.RecoveryFound,
        occurredAt:
          mode === 'ordinary'
            ? utcInstantFromEpochMillis(Date.parse(createdAt) + 500)
            : utcInstantFromEpochMillis(Date.parse(reconciledAt) + 200),
      }
      const initialEntryEvent = mode === 'ordinary' ? recoveryFound : accepted
      const initialEntryRecord =
        mode === 'ordinary'
          ? storedIntent(fixture.intent, IntentState.Terminal, recoveryFound.occurredAt, TerminalOutcome.Filled)
          : storedIntent(fixture.intent, IntentState.Acknowledged, createdAt)

      const records = new Map<string, StoredIntent>([[fixture.intent.intentId, initialEntryRecord]])
      const submits = new Map<string, MutationEvent | undefined>([[fixture.intent.intentId, initialEntryEvent]])
      const { orders, position } = filledOrderWithProtection(fixture.intent, brokerOrderId, reconciledAt)
      // Non-viable fractional residual (< quantityScale) forces decidePositionProtection -> Liquidate.
      const residualAtoms = quantityScale / 2n
      const disposedAtoms = BigInt(fixture.intent.quantityAtoms) - residualAtoms
      const residualNotional = ((residualAtoms * BigInt(fixture.intent.limitPriceMicros)) / quantityScale).toString()
      const residualPosition: Position = {
        ...position,
        quantityAtoms: residualAtoms.toString(),
        costBasisMicros: residualNotional,
        marketValueMicros: residualNotional,
      }
      const initialReconciliation = reconciliationResultAt(
        reconciledAt,
        0,
        0,
        [residualPosition],
        [orders[0]!],
        Authority.Execution,
      )

      let storedClosure: ExecutionCycleClosure | undefined
      let reconciliationCount = 0
      let recoverCalls = 0
      const committedCloseIds: string[] = []
      const submitCalls: string[] = []

      const intentStore: IntentStoreService = intentStoreFixture({
        ...noProtection,
        commit: (intent) => {
          const rec = records.get(intent.intentId) ?? storedIntent(intent, IntentState.Approved, createdAt)
          records.set(intent.intentId, rec)
          return Effect.succeed({ record: rec, deduplicated: true })
        },
        commitClosing: (intent, decision) =>
          Effect.sync(() => {
            const rec: StoredIntent = {
              ...storedIntent({ ...intent, riskDecisionId: decision.decisionId }, IntentState.Approved, reconciledAt),
              decision,
            }
            records.set(intent.intentId, rec)
            committedCloseIds.push(intent.intentId)
            return { record: rec, deduplicated: false }
          }),
        read: (id) => {
          const rec = records.get(id)
          return Effect.succeed(rec === undefined ? Option.none() : Option.some(rec))
        },
        protectionForCycle: () => Effect.succeed([]),
      })
      const mutationStore = mutationStoreFixture({
        latest: (id, op) => Effect.succeed(op === MutationOperation.Submit ? submits.get(id) : undefined),
      })
      const program: ExecutionProgram = {
        ...sandboxExecutionProgram(),
        recover: (id) =>
          Effect.sync(() => {
            recoverCalls += 1
            submits.set(id, recoveryFound)
            records.set(
              id,
              storedIntent(fixture.intent, IntentState.Terminal, recoveryFound.occurredAt, TerminalOutcome.Filled),
            )
            return recoveryFound
          }),
        submit: (id) =>
          Effect.sync(() => {
            submitCalls.push(id)
            const rec = records.get(id)
            if (rec === undefined) throw new Error(`unexpected submit for unknown intent ${id}`)
            const submitted = acceptedSubmit(rec.intent, `liquidate-${mode}-order`, reconciledAt)
            submits.set(id, submitted)
            return submitted
          }),
      }

      const outcome = await Effect.runPromise(
        atTestTime(Date.parse(reconciledAt), () =>
          Effect.gen(function* () {
            const preparationReconciliation = yield* reconciliationForPreparation(
              initialReconciliation,
              Effect.sync(() => {
                reconciliationCount += 1
                return initialReconciliation
              }),
              Effect.succeed(initialReconciliation.riskContext.authority!),
              fixture.policy.maxBrokerStateAgeMs,
            )
            reconciliationCount += 1
            return yield* executeBoundExecutionCycle(
              {
                ...fixture.input,
                executionCycleClosureStore: {
                  read: () => Effect.succeed(Option.fromUndefinedOr(storedClosure)),
                  readLatestReplan: () => Effect.succeed(Option.none()),
                  bind: (closure) =>
                    Effect.sync(() => {
                      storedClosure = closure
                      return closure
                    }),
                  bindReplan: (closure) =>
                    Effect.sync(() => {
                      storedClosure = closure
                      return closure
                    }),
                  containsIntent: () => Effect.succeed(false),
                },
              },
              fixture.preparation,
              fixture.policy,
              fixture.boundCycle,
              fixture.document,
              {
                read: preparationReconciliation.read,
                refresh: preparationReconciliation.refresh,
              },
              { _tag: 'Mutation', executionProgram: program },
            )
          }),
        ).pipe(
          Effect.provideService(IntentStore, intentStore),
          Effect.provideService(MutationStore, mutationStore),
          Effect.provideService(CycleStore, cycleStoreFixture({})),
          Effect.provideService(BrokerRead, brokerWithProjection(Effect.succeed({ status: 'ok' }))),
          withExecutionStores(unusedExecutionStores, {
            restrictAuthority: () => Effect.die(new Error('must not restrict authority')),
          }),
          Effect.provideService(WriterFence, { check: Effect.void, transaction: (effect) => effect }),
          withEmptyCandidateObservations,
          Effect.provideService(
            JevPositionStore,
            makeManagePositionStore(fixture, brokerOrderId, reconciledAt, disposedAtoms),
          ),
          provideJevTestServices,
          Effect.provide(TestClock.layer()),
        ),
      )

      expect(recoverCalls).toBe(mode === 'ordinary' ? 0 : 1)
      expect(reconciliationCount).toBe(1)
      expect(storedClosure).toBeDefined()
      expect(committedCloseIds).toHaveLength(1)
      const closeIntentId = committedCloseIds[0]!
      expect(submitCalls).toEqual([closeIntentId])
      expect(outcome).toMatchObject({
        _tag: 'PostMutationReconciliation',
        logContext: {
          intentId: closeIntentId,
          mutationAction: 'SUBMIT',
          mutationPhase: 'CLOSE',
        },
      })
    })
  }

  for (const legs of [1, 2] as const) {
    test(`rejects genuine continuation-bound exhaustion without re-executing recovered intent (${legs}-leg)`, async () => {
      const fixture = await executionLifecycleFixture()
      const { baseDoc, firstIntent, secondIntent, multiDoc } =
        legs === 1
          ? {
              baseDoc: fixture.document,
              firstIntent: fixture.intent,
              secondIntent: undefined,
              multiDoc: fixture.document,
            }
          : await makeTwoIntentEntryDoc(fixture)
      const createdAt = baseDoc.createdAt
      const reconciledAt = utcInstantFromEpochMillis(Date.parse(createdAt) + 1_000)
      const accepted = acceptedSubmit(firstIntent, 'exhaust-leg1-order', createdAt)
      const recoveryFound: MutationEvent = {
        ...accepted,
        eventId: 'f'.repeat(64),
        sequence: 3,
        eventType: MutationEventType.RecoveryFound,
        consistencyDelayMs: 0,
        occurredAt: utcInstantFromEpochMillis(Date.parse(createdAt) + 500),
      }
      const acknowledgedRecord = storedIntent(firstIntent, IntentState.Acknowledged, createdAt)
      const terminalRecord = storedIntent(
        firstIntent,
        IntentState.Terminal,
        recoveryFound.occurredAt,
        TerminalOutcome.Filled,
      )
      const submits = new Map<string, MutationEvent | undefined>([[firstIntent.intentId, accepted]])
      const { orders, position } = filledOrderWithProtection(firstIntent, 'exhaust-leg1-order', reconciledAt)
      const initialReconciliation = reconciliationResultAt(reconciledAt, 0, 0, [position], orders, Authority.Execution)

      let leg1ReadsAfterRecover = 0
      let recoverCalls = 0
      const submitCalls: string[] = []

      const intentStore: IntentStoreService = intentStoreFixture({
        ...noProtection,
        commit: (intent) =>
          Effect.succeed({
            record:
              intent.intentId === firstIntent.intentId
                ? acknowledgedRecord
                : storedIntent(intent, IntentState.Approved, createdAt),
            deduplicated: true,
          }),
        read: (id) => {
          if (id === firstIntent.intentId) {
            if (recoverCalls > 0) {
              leg1ReadsAfterRecover += 1
              // Return Terminal+Filled for the immediate verification readback inside executeBoundExecutionCycle,
              // then revert to Acknowledged so the follow-up prepareNextMutationIntent re-emits RECOVER_SUBMIT.
              return Effect.succeed(Option.some(leg1ReadsAfterRecover === 1 ? terminalRecord : acknowledgedRecord))
            }
            return Effect.succeed(Option.some(acknowledgedRecord))
          }
          if (secondIntent !== undefined && id === secondIntent.intentId) {
            return Effect.succeed(Option.some(storedIntent(secondIntent, IntentState.Approved, createdAt)))
          }
          return Effect.succeed(Option.none())
        },
        protectionForCycle: () => Effect.succeed([]),
      })
      const mutationStore = mutationStoreFixture({
        latest: (id, op) => Effect.succeed(op === MutationOperation.Submit ? submits.get(id) : undefined),
      })
      const program: ExecutionProgram = {
        ...sandboxExecutionProgram(),
        recover: (id) =>
          Effect.sync(() => {
            recoverCalls += 1
            submits.set(id, recoveryFound)
            return recoveryFound
          }),
        submit: (id) =>
          Effect.sync(() => {
            submitCalls.push(id)
            throw new Error(`must not submit ${id}`)
          }),
      }

      const exit = await Effect.runPromiseExit(
        atTestTime(Date.parse(reconciledAt), () =>
          executeBoundExecutionCycle(
            fixture.input,
            fixture.preparation,
            fixture.policy,
            fixture.boundCycle,
            multiDoc,
            {
              read: Effect.succeed(initialReconciliation),
              refresh: Effect.die(new Error('must not refresh')),
            },
            { _tag: 'Mutation', executionProgram: program },
          ),
        ).pipe(
          Effect.provideService(IntentStore, intentStore),
          Effect.provideService(MutationStore, mutationStore),
          Effect.provideService(CycleStore, cycleStoreFixture({})),
          Effect.provideService(BrokerRead, brokerWithProjection(Effect.succeed({ status: 'ok' }))),
          withExecutionStores(unusedExecutionStores, {
            restrictAuthority: () => Effect.die(new Error('must not restrict authority')),
          }),
          Effect.provideService(WriterFence, { check: Effect.void, transaction: (effect) => effect }),
          withEmptyCandidateObservations,
          provideJevTestServices,
          Effect.provide(TestClock.layer()),
        ),
      )

      expect(recoverCalls).toBe(1)
      expect(submitCalls).toEqual([])
      expect(exit._tag).toBe('Failure')
      if (exit._tag === 'Failure') {
        expect(String(exit.cause)).toContain('bound execution cycle exceeded its same-pass recovery continuation bound')
      }
    })
  }

  test('projected steady-state pass with an active bound cycle skips upfront healthSnapshot fence query when preflight succeeds', async () => {
    const fixture = await executionLifecycleFixture()
    const observedAt = fixture.document.createdAt
    const brokerOrderId = '77777777-7777-4777-8777-777777777777'
    const accepted = acceptedSubmit(fixture.intent, brokerOrderId, observedAt)
    const record: StoredIntent = {
      ...storedIntent(fixture.intent, IntentState.Acknowledged, accepted.occurredAt),
      decision: fixture.risk.evaluation.decision,
      intent: {
        ...fixture.intent,
        state: IntentState.Acknowledged,
        riskDecisionId: fixture.risk.evaluation.decision.decisionId,
      },
    }
    const services = makeExactReconciliationServices(Authority.Execution)
    let healthSnapshotCalls = 0
    const baseSnapshot = observedBrokerSnapshotFixture(accountId, observedAt, observedAt).snapshot
    const cleanSnapshot = {
      ...baseSnapshot,
      positions: { ...baseSnapshot.positions, value: [] },
      history: {
        orders: { rows: [], observedAt },
        fills: [],
        fees: [],
      },
    }
    const brokerRead = brokerWithProjection(
      Effect.sync(() => {
        healthSnapshotCalls += 1
        return { status: 'ok' }
      }),
      {
        account: services.brokerRead.account,
        positions: services.brokerRead.positions,
        orders: services.brokerRead.orders,
        fillActivities: services.brokerRead.fillActivities,
        feeActivities: services.brokerRead.feeActivities,
      },
      Effect.succeed({
        snapshot: cleanSnapshot,
        complete: Effect.void,
      }),
    )
    const cycleStore = cycleStoreFixture({
      readOldestUnfinished: () => Effect.succeed(Option.some(fixture.boundCycle)),
      readUnfinished: () => Effect.succeed([fixture.boundCycle]),
      readDecisionDocument: () => Effect.succeed(Option.some(fixture.document)),
    })

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(observedAt))
        const driver = yield* fixtureRecoveryDriver(fixture, () => Effect.die(new Error('unexpected decision build')), {
          input: fixture.input,
          capability: { _tag: 'Mutation', executionProgram: sandboxExecutionProgram() },
        })
        yield* driver.advance
        expect(healthSnapshotCalls).toBe(0)
      }).pipe(
        Effect.provideService(BrokerRead, brokerRead),
        Effect.provideService(CycleStore, cycleStore),
        withExecutionStores(services.executionStore),
        Effect.provideService(WriterFence, services.writerFence),
        withFixtureIntentStore({
          read: () => Effect.succeed(Option.some(record)),
        }),
        withFixtureMutationStore({
          latest: (_id, op) => Effect.succeed(op === MutationOperation.Submit ? accepted : undefined),
        }),
        Effect.provideService(CandidateObservationStore, {
          record: () => Effect.die(new Error('unexpected record')),
          latestJevWindowEnd: () => Effect.die(new Error('unexpected latestJevWindowEnd')),
        }),
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
      ),
    )
  })

  const makeCommittedCloseFixture = async (options?: {
    readonly closeAtMsOffset?: number
    readonly entrySymbols?: readonly string[]
    readonly schemaVersion?: 'bayn.intraday-alpha-target.v3'
    readonly openPositionsAfterClose?: readonly Position[]
    readonly closeOrderStatus?: OrderStatus
    readonly closeFilledQuantityAtoms?: string
    readonly includeCancelEvent?: boolean
    readonly unknownMutationCount?: number
    readonly accountingExact?: boolean
    readonly unknownOrderCount?: number
  }) => {
    const fixture = await executionLifecycleFixture()
    const entryCreatedAt = fixture.document.createdAt
    const entryAtMs = Date.parse(entryCreatedAt)
    const closeStartAt = utcInstantFromEpochMillis(entryAtMs + (options?.closeAtMsOffset ?? 60_000))
    const closeWindow = {
      startAt: closeStartAt,
      submitCutoffAt: fixture.boundCycle.window.executionCloseAt,
      expiresAt: fixture.boundCycle.window.executionCloseAt,
    }
    const baseEntryDoc =
      options?.schemaVersion === 'bayn.intraday-alpha-target.v3' &&
      fixture.document.strategyDecision?.schemaVersion === 'bayn.jev-entry-target.v7'
        ? (() => {
            const firstPlan = fixture.document.strategyDecision.exitPolicy.plans[fixture.intent.symbol]!
            const secondSymbol = fixture.intent.symbol === 'MSFT' ? 'AAPL' : 'MSFT'
            return {
              ...fixture.document,
              strategyDecision: {
                ...fixture.document.strategyDecision,
                schemaVersion: 'bayn.intraday-alpha-target.v3' as const,
                phase: 'NOISE_AREA_TREND',
                policy: { schemaVersion: 'bayn.intraday-alpha-policy.v2' },
                exitPolicy: {
                  ...fixture.document.strategyDecision.exitPolicy,
                  plans: {
                    [fixture.intent.symbol]: firstPlan,
                    [secondSymbol]: {
                      ...firstPlan,
                      levels: { ...firstPlan.levels, symbol: secondSymbol },
                    },
                  },
                },
              } as unknown as NonNullable<typeof fixture.document.strategyDecision>,
            }
          })()
        : fixture.document
    const entryPosition: Position = heldPosition({ symbol: fixture.intent.symbol, observedAt: closeStartAt })
    const closeDoc = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(closeStartAt))
        return (yield* prepareClosingExecutionCycleDecision({
          input: fixture.input,
          preparation: fixture.preparation,
          policy: fixture.policy,
          cycle: fixture.boundCycle,
          entryDocument: baseEntryDoc,
          reconcile: Effect.succeed(reconciliationResultAt(closeStartAt, 0, 0, [entryPosition])),
          closeExpiresAt: closeWindow.expiresAt,
        })).document
      }).pipe(
        Effect.provideService(BrokerRead, decisionBrokerRead(calendarRead([]))),
        withExecutionStores(unusedExecutionStores),
        Effect.provideService(WriterFence, { check: Effect.void, transaction: (effect) => effect }),
        withEmptyCandidateObservations,
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
      ),
    )
    const target = closeDoc.targetPlan.intentTargets[0]!
    const risk = closeDoc.deltaRisk[0]!
    const closeIntent = await Effect.runPromise(
      planExecutionIntent(
        {
          schemaVersion: 'bayn.intent-plan.v3',
          ...target,
          notionalLimitMicros: risk.notionalLimitMicros,
          limitPriceMicros: risk.limitPriceMicros,
          createdAt: closeDoc.createdAt,
        },
        {
          authority: {
            schemaVersion: 'bayn.paper-authority.v1',
            generationHash,
            maximum: Authority.Execution,
            effective: Authority.Execution,
            kill: KillState.Clear,
            version: 1,
            updatedAt: closeDoc.createdAt,
          },
        },
      ),
    )
    const closeIntentWithRisk: Intent = { ...closeIntent, riskDecisionId: risk.evaluation.decision.decisionId }
    const closure = Result.getOrThrow(
      makeExecutionCycleClosure({
        schemaVersion: 'bayn.paper-cycle-closure.v1',
        cycleId: fixture.boundCycle.identity.cycleId,
        entryDecisionHash: baseEntryDoc.contentHash,
        document: closeDoc,
        createdAt: closeDoc.createdAt,
        expiresAt: closeDoc.expiresAt,
      }),
    )
    const reconciledAt = utcInstantFromEpochMillis(Date.parse(closeDoc.createdAt) + 1_000)
    const recoveryAt = utcInstantFromEpochMillis(Date.parse(reconciledAt) + 1_200)
    const closeBrokerOrderId = 'close-fill-broker-order'
    const closeAccepted = acceptedSubmit(closeIntentWithRisk, closeBrokerOrderId, closeDoc.createdAt)
    const closeRecoveryFound: MutationEvent = {
      ...closeAccepted,
      eventId: 'c'.repeat(64),
      sequence: 3,
      eventType: MutationEventType.RecoveryFound,
      occurredAt: recoveryAt,
    }
    const closeCancel: MutationEvent = {
      ...closeAccepted,
      eventId: 'd'.repeat(64),
      sequence: 4,
      operation: MutationOperation.Cancel,
      eventType: MutationEventType.CancelAccepted,
      occurredAt: utcInstantFromEpochMillis(Date.parse(recoveryAt) + 10),
    }
    const closeOrder: Order = {
      schemaVersion: 'bayn.order.v3',
      accountId,
      brokerOrderId: closeBrokerOrderId,
      clientOrderId: closeIntentWithRisk.clientOrderId,
      intentId: closeIntentWithRisk.intentId,
      symbol: closeIntentWithRisk.symbol,
      side: closeIntentWithRisk.side,
      orderType: closeIntentWithRisk.orderType,
      timeInForce: closeIntentWithRisk.timeInForce,
      quantityAtoms: closeIntentWithRisk.quantityAtoms,
      filledQuantityAtoms: options?.closeFilledQuantityAtoms ?? closeIntentWithRisk.quantityAtoms,
      limitPriceMicros: closeIntentWithRisk.limitPriceMicros,
      status: options?.closeOrderStatus ?? OrderStatus.Filled,
      observedAt: reconciledAt,
    }
    const entryOrder: Order = {
      schemaVersion: 'bayn.order.v3',
      accountId,
      brokerOrderId: 'entry-fill-broker-order',
      clientOrderId: fixture.intent.clientOrderId,
      intentId: fixture.intent.intentId,
      symbol: fixture.intent.symbol,
      side: fixture.intent.side,
      orderType: fixture.intent.orderType,
      timeInForce: fixture.intent.timeInForce,
      quantityAtoms: fixture.intent.quantityAtoms,
      filledQuantityAtoms: fixture.intent.quantityAtoms,
      limitPriceMicros: fixture.intent.limitPriceMicros,
      status: OrderStatus.Filled,
      observedAt: entryCreatedAt,
    }
    const baseReconciliation = reconciliationResultAt(
      reconciledAt,
      options?.unknownMutationCount ?? 0,
      options?.unknownOrderCount ?? 0,
      options?.openPositionsAfterClose ?? [],
      [entryOrder, closeOrder],
      Authority.Execution,
    )
    const reconciliation =
      options?.accountingExact === false
        ? {
            ...baseReconciliation,
            report: {
              ...baseReconciliation.report,
              metrics: { ...baseReconciliation.report.metrics, accountingExact: false },
            },
          }
        : baseReconciliation
    return {
      fixture,
      baseEntryDoc,
      closeDoc,
      closeWindow,
      closure,
      closeIntent: closeIntentWithRisk,
      closeRiskDecision: risk.evaluation.decision,
      closeAccepted,
      closeRecoveryFound,
      closeCancel,
      closeOrder,
      entryOrder,
      reconciledAt,
      recoveryAt,
      reconciliation,
    }
  }

  test('CLOSE full-fill RECOVER_SUBMIT completes in one pass with one reconciliation and zero extra broker polls', async () => {
    const setup = await makeCommittedCloseFixture()
    const entryDecision = setup.baseEntryDoc.deltaRisk[0]!.evaluation.decision
    const records = new Map<string, StoredIntent>([
      [
        setup.fixture.intent.intentId,
        {
          ...storedIntent(
            { ...setup.fixture.intent, riskDecisionId: entryDecision.decisionId },
            IntentState.Terminal,
            setup.baseEntryDoc.createdAt,
            TerminalOutcome.Filled,
          ),
          decision: entryDecision,
        },
      ],
      [
        setup.closeIntent.intentId,
        {
          ...storedIntent(setup.closeIntent, IntentState.Acknowledged, setup.closeDoc.createdAt),
          decision: setup.closeRiskDecision,
        },
      ],
    ])
    const submits = new Map<string, MutationEvent | undefined>([[setup.closeIntent.intentId, setup.closeAccepted]])
    let reconciliationCount = 0
    let refreshCount = 0
    let recoverCalls = 0
    const preserveFlags: Array<boolean | undefined> = []

    const closureStore: ExecutionCycleClosureStoreShape = {
      read: () => Effect.succeed(Option.some(setup.closure)),
      readLatestReplan: () => Effect.succeed(Option.none()),
      bind: () => Effect.die(new Error('unexpected closure bind')),
      bindReplan: () => Effect.die(new Error('unexpected closure replan')),
      containsIntent: () => Effect.succeed(false),
    }
    const program: ExecutionProgram = {
      ...sandboxExecutionProgram(),
      recover: (id, op, options?: { readonly preserveBrokerStateCache?: boolean }) =>
        Effect.sync(() => {
          recoverCalls += 1
          preserveFlags.push(options?.preserveBrokerStateCache)
          expect(id).toBe(setup.closeIntent.intentId)
          expect(op).toBe(MutationOperation.Submit)
          submits.set(id, setup.closeRecoveryFound)
          records.set(id, {
            ...storedIntent(setup.closeIntent, IntentState.Terminal, setup.recoveryAt, TerminalOutcome.Filled),
            decision: setup.closeRiskDecision,
          })
          return setup.closeRecoveryFound
        }),
      submit: () => Effect.die(new Error('must not submit during close recovery')),
    }

    const outcome = await Effect.runPromise(
      atTestTime(Date.parse(setup.reconciledAt), () =>
        Effect.gen(function* () {
          const preparationReconciliation = yield* reconciliationForPreparation(
            setup.reconciliation,
            Effect.sync(() => {
              refreshCount += 1
              return setup.reconciliation
            }),
            Effect.succeed(setup.reconciliation.riskContext.authority!),
            setup.fixture.policy.maxBrokerStateAgeMs,
          )
          reconciliationCount += 1
          return yield* executeBoundExecutionCycle(
            { ...setup.fixture.input, executionCycleClosureStore: closureStore },
            setup.fixture.preparation,
            setup.fixture.policy,
            setup.fixture.boundCycle,
            setup.baseEntryDoc,
            { read: preparationReconciliation.read, refresh: preparationReconciliation.refresh },
            { _tag: 'Mutation', executionProgram: program },
          )
        }),
      ).pipe(
        Effect.provideService(
          IntentStore,
          intentStoreFixture({
            ...noProtection,
            commitClosing: () => Effect.die(new Error('must not commit close during recovery')),
            read: (id) => Effect.succeed(Option.fromUndefinedOr(records.get(id))),
          }),
        ),
        Effect.provideService(
          MutationStore,
          mutationStoreFixture({
            latest: (id, op) => Effect.succeed(op === MutationOperation.Submit ? submits.get(id) : undefined),
          }),
        ),
        Effect.provideService(CycleStore, cycleStoreFixture({})),
        Effect.provideService(BrokerRead, brokerWithProjection(Effect.succeed({ status: 'ok' }))),
        withExecutionStores(unusedExecutionStores, {
          restrictAuthority: () => Effect.die(new Error('must not restrict authority')),
        }),
        Effect.provideService(WriterFence, { check: Effect.void, transaction: (effect) => effect }),
        withEmptyCandidateObservations,
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
      ),
    )

    expect(outcome).toMatchObject({ _tag: 'Complete' })
    expect(recoverCalls).toBe(1)
    expect(preserveFlags).toEqual([true])
    expect(reconciliationCount).toBe(1)
    expect(refreshCount).toBe(0)
  })

  test('crash/restart after close RECOVER_SUBMIT settles immediately in ensureExecutionCycleClosure without refreshReconciliation', async () => {
    const setup = await makeCommittedCloseFixture()
    const entryDecision = setup.baseEntryDoc.deltaRisk[0]!.evaluation.decision
    const records = new Map<string, StoredIntent>([
      [
        setup.fixture.intent.intentId,
        {
          ...storedIntent(
            { ...setup.fixture.intent, riskDecisionId: entryDecision.decisionId },
            IntentState.Terminal,
            setup.baseEntryDoc.createdAt,
            TerminalOutcome.Filled,
          ),
          decision: entryDecision,
        },
      ],
      [
        setup.closeIntent.intentId,
        {
          ...storedIntent(setup.closeIntent, IntentState.Terminal, setup.recoveryAt, TerminalOutcome.Filled),
          decision: setup.closeRiskDecision,
        },
      ],
    ])
    let refreshCalls = 0
    const closureStore: ExecutionCycleClosureStoreShape = {
      read: () => Effect.succeed(Option.some(setup.closure)),
      readLatestReplan: () => Effect.succeed(Option.none()),
      bind: () => Effect.die(new Error('unexpected bind')),
      bindReplan: () => Effect.die(new Error('unexpected bindReplan')),
      containsIntent: () => Effect.succeed(false),
    }

    const result = await Effect.runPromise(
      atTestTime(Date.parse(setup.recoveryAt) + 50, () =>
        ensureExecutionCycleClosure({
          input: { ...setup.fixture.input, executionCycleClosureStore: closureStore },
          preparation: setup.fixture.preparation,
          policy: setup.fixture.policy,
          cycle: setup.fixture.boundCycle,
          entryDocument: setup.baseEntryDoc,
          closeWindow: setup.closeWindow,
          reconcile: Effect.succeed(setup.reconciliation),
          refreshReconciliation: Effect.sync(() => {
            refreshCalls += 1
            return setup.reconciliation
          }),
          existing: setup.closure,
        }),
      ).pipe(
        Effect.provideService(
          IntentStore,
          intentStoreFixture({
            ...noProtection,
            read: (id) => Effect.succeed(Option.fromUndefinedOr(records.get(id))),
          }),
        ),
        Effect.provideService(
          MutationStore,
          mutationStoreFixture({
            latest: (id, op) =>
              Effect.succeed(
                id === setup.closeIntent.intentId && op === MutationOperation.Submit
                  ? setup.closeRecoveryFound
                  : undefined,
              ),
          }),
        ),
        Effect.provideService(BrokerRead, decisionBrokerRead(calendarRead([]))),
        withExecutionStores(unusedExecutionStores),
        Effect.provideService(WriterFence, { check: Effect.void, transaction: (effect) => effect }),
        withEmptyCandidateObservations,
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
      ),
    )

    expect(result).toEqual({ _tag: 'Complete', observedAt: setup.reconciledAt })
    expect(refreshCalls).toBe(0)
  })

  test('per-leg alpha close RECOVER_SUBMIT does not complete the cycle while another owned symbol remains open', async () => {
    const baseFixture = await executionLifecycleFixture()
    const siblingSymbol = baseFixture.intent.symbol === 'MSFT' ? 'AAPL' : 'MSFT'
    const openSibling = heldPosition({
      symbol: siblingSymbol,
      observedAt: utcInstantFromEpochMillis(Date.parse(baseFixture.document.createdAt) + 61_000),
    })
    const setup = await makeCommittedCloseFixture({
      schemaVersion: 'bayn.intraday-alpha-target.v3',
      closeAtMsOffset: 60_000,
      openPositionsAfterClose: [openSibling],
    })
    // Ensure closeWindow.startAt is in the future relative to observedAt so closeDue is false (per-leg alpha mode).
    const perLegCycle = {
      ...setup.fixture.boundCycle,
      window: {
        ...setup.fixture.boundCycle.window,
        executionCloseAt: utcInstantFromEpochMillis(Date.parse(setup.reconciledAt) + 3_600_000),
        submissionCutoffAt: utcInstantFromEpochMillis(Date.parse(setup.reconciledAt) + 3_600_000),
      },
    }
    const perLegDoc = {
      ...setup.baseEntryDoc,
      submissionCutoffAt: perLegCycle.window.submissionCutoffAt,
      expiresAt: perLegCycle.window.executionCloseAt,
    }
    const entryDecision = perLegDoc.deltaRisk[0]!.evaluation.decision
    const records = new Map<string, StoredIntent>([
      [
        setup.fixture.intent.intentId,
        {
          ...storedIntent(
            { ...setup.fixture.intent, riskDecisionId: entryDecision.decisionId },
            IntentState.Terminal,
            perLegDoc.createdAt,
            TerminalOutcome.Filled,
          ),
          decision: entryDecision,
        },
      ],
      [
        setup.closeIntent.intentId,
        {
          ...storedIntent(setup.closeIntent, IntentState.Acknowledged, setup.closeDoc.createdAt),
          decision: setup.closeRiskDecision,
        },
      ],
    ])
    const submits = new Map<string, MutationEvent | undefined>([[setup.closeIntent.intentId, setup.closeAccepted]])
    const closureStore: ExecutionCycleClosureStoreShape = {
      read: () => Effect.succeed(Option.some(setup.closure)),
      readLatestReplan: () => Effect.succeed(Option.none()),
      bind: () => Effect.die(new Error('unexpected bind')),
      bindReplan: () => Effect.die(new Error('unexpected bindReplan')),
      containsIntent: () => Effect.succeed(false),
    }
    let recoverCalls = 0
    const program: ExecutionProgram = {
      ...sandboxExecutionProgram(),
      recover: (id) =>
        Effect.sync(() => {
          recoverCalls += 1
          submits.set(id, setup.closeRecoveryFound)
          records.set(id, {
            ...storedIntent(setup.closeIntent, IntentState.Terminal, setup.recoveryAt, TerminalOutcome.Filled),
            decision: setup.closeRiskDecision,
          })
          return setup.closeRecoveryFound
        }),
    }

    const outcome = await Effect.runPromise(
      atTestTime(Date.parse(setup.reconciledAt), () =>
        executeBoundExecutionCycle(
          { ...setup.fixture.input, executionCycleClosureStore: closureStore },
          setup.fixture.preparation,
          setup.fixture.policy,
          perLegCycle,
          perLegDoc,
          {
            read: Effect.succeed(setup.reconciliation),
            refresh: Effect.die(new Error('must not refresh')),
          },
          { _tag: 'Mutation', executionProgram: program },
        ),
      ).pipe(
        Effect.provideService(
          IntentStore,
          intentStoreFixture({
            ...noProtection,
            commitClosing: () => Effect.die(new Error('unexpected commitClosing')),
            read: (id) => Effect.succeed(Option.fromUndefinedOr(records.get(id))),
          }),
        ),
        Effect.provideService(
          MutationStore,
          mutationStoreFixture({
            latest: (id, op) => Effect.succeed(op === MutationOperation.Submit ? submits.get(id) : undefined),
          }),
        ),
        Effect.provideService(CycleStore, cycleStoreFixture({})),
        Effect.provideService(BrokerRead, brokerWithProjection(Effect.succeed({ status: 'ok' }))),
        withExecutionStores(unusedExecutionStores, {
          restrictAuthority: () => Effect.die(new Error('must not restrict authority')),
        }),
        Effect.provideService(WriterFence, { check: Effect.void, transaction: (effect) => effect }),
        withEmptyCandidateObservations,
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
      ),
    )

    expect(recoverCalls).toBe(1)
    expect(outcome).toMatchObject({ _tag: 'Wait', waitReason: 'JEV_POSITION_HELD' })
  })

  test.each([
    'partial-fill',
    'cancel-mutation',
    'stale-after-recover',
    'health-failure',
    'unknown-mutation',
    'inexact-accounting',
    'unknown-order',
    'open-position',
  ] as const)('close full-fill recovery fails closed: %s', async (scenario) => {
    const setup = await makeCommittedCloseFixture({
      ...(scenario === 'partial-fill'
        ? { closeOrderStatus: OrderStatus.Canceled, closeFilledQuantityAtoms: '1000' }
        : {}),
      ...(scenario === 'unknown-mutation' ? { unknownMutationCount: 1 } : {}),
      ...(scenario === 'inexact-accounting' ? { accountingExact: false } : {}),
      ...(scenario === 'unknown-order' ? { unknownOrderCount: 1 } : {}),
      ...(scenario === 'open-position'
        ? {
            openPositionsAfterClose: [
              heldPosition({
                symbol: (await executionLifecycleFixture()).intent.symbol,
                observedAt: utcInstantFromEpochMillis(
                  Date.parse((await executionLifecycleFixture()).document.createdAt) + 61_000,
                ),
              }),
            ],
          }
        : {}),
    })
    const entryDecision = setup.baseEntryDoc.deltaRisk[0]!.evaluation.decision
    const closureStore: ExecutionCycleClosureStoreShape = {
      read: () => Effect.succeed(Option.some(setup.closure)),
      readLatestReplan: () => Effect.succeed(Option.none()),
      bind: () => Effect.die(new Error('unexpected bind')),
      bindReplan: () => Effect.die(new Error('unexpected bindReplan')),
      containsIntent: () => Effect.succeed(false),
    }

    if (scenario === 'cancel-mutation' || scenario === 'partial-fill') {
      const records = new Map<string, StoredIntent>([
        [
          setup.fixture.intent.intentId,
          {
            ...storedIntent(
              { ...setup.fixture.intent, riskDecisionId: entryDecision.decisionId },
              IntentState.Terminal,
              setup.baseEntryDoc.createdAt,
              TerminalOutcome.Filled,
            ),
            decision: entryDecision,
          },
        ],
        [
          setup.closeIntent.intentId,
          {
            ...storedIntent(
              setup.closeIntent,
              IntentState.Terminal,
              setup.recoveryAt,
              scenario === 'partial-fill' ? TerminalOutcome.Canceled : TerminalOutcome.Filled,
            ),
            decision: setup.closeRiskDecision,
          },
        ],
      ])
      let refreshCalls = 0
      const result = await Effect.runPromise(
        atTestTime(Date.parse(setup.recoveryAt) + 50, () =>
          ensureExecutionCycleClosure({
            input: { ...setup.fixture.input, executionCycleClosureStore: closureStore },
            preparation: setup.fixture.preparation,
            policy: setup.fixture.policy,
            cycle: setup.fixture.boundCycle,
            entryDocument: setup.baseEntryDoc,
            closeWindow: setup.closeWindow,
            reconcile: Effect.succeed(setup.reconciliation),
            refreshReconciliation: Effect.sync(() => {
              refreshCalls += 1
              return setup.reconciliation
            }),
            existing: setup.closure,
          }),
        ).pipe(
          Effect.provideService(
            IntentStore,
            intentStoreFixture({
              ...noProtection,
              read: (id) => Effect.succeed(Option.fromUndefinedOr(records.get(id))),
            }),
          ),
          Effect.provideService(
            MutationStore,
            mutationStoreFixture({
              latest: (id, op) =>
                Effect.succeed(
                  id === setup.closeIntent.intentId
                    ? op === MutationOperation.Submit
                      ? setup.closeRecoveryFound
                      : scenario === 'cancel-mutation'
                        ? setup.closeCancel
                        : undefined
                    : undefined,
                ),
            }),
          ),
          Effect.provideService(BrokerRead, decisionBrokerRead(calendarRead([]))),
          withExecutionStores(unusedExecutionStores),
          Effect.provideService(WriterFence, { check: Effect.void, transaction: (effect) => effect }),
          withEmptyCandidateObservations,
          provideJevTestServices,
          Effect.provide(TestClock.layer()),
        ),
      )
      expect(refreshCalls).toBe(1)
      expect(result).toMatchObject({ _tag: 'Wait', waitReason: 'BROKER_OBSERVATION_PENDING' })
      return
    }

    const records = new Map<string, StoredIntent>([
      [
        setup.fixture.intent.intentId,
        {
          ...storedIntent(
            { ...setup.fixture.intent, riskDecisionId: entryDecision.decisionId },
            IntentState.Terminal,
            setup.baseEntryDoc.createdAt,
            TerminalOutcome.Filled,
          ),
          decision: entryDecision,
        },
      ],
      [
        setup.closeIntent.intentId,
        {
          ...storedIntent(setup.closeIntent, IntentState.Acknowledged, setup.closeDoc.createdAt),
          decision: setup.closeRiskDecision,
        },
      ],
    ])
    const submits = new Map<string, MutationEvent | undefined>([[setup.closeIntent.intentId, setup.closeAccepted]])
    let invalidated = 0
    const preserveFlags: Array<boolean | undefined> = []
    const program: ExecutionProgram = {
      ...sandboxExecutionProgram(),
      invalidateBrokerState: Effect.sync(() => {
        invalidated += 1
      }),
      recover: (id, _op, options?: { readonly preserveBrokerStateCache?: boolean }) =>
        Effect.gen(function* () {
          preserveFlags.push(options?.preserveBrokerStateCache)
          if (scenario === 'stale-after-recover') {
            yield* TestClock.adjust(setup.fixture.policy.maxBrokerStateAgeMs)
          }
          submits.set(id, setup.closeRecoveryFound)
          records.set(id, {
            ...storedIntent(setup.closeIntent, IntentState.Terminal, setup.recoveryAt, TerminalOutcome.Filled),
            decision: setup.closeRiskDecision,
          })
          return setup.closeRecoveryFound
        }),
    }
    const healthSnapshot =
      scenario === 'health-failure'
        ? Effect.fail(observationUnavailable('projection invalidated during close recover'))
        : Effect.succeed({ status: 'ok' })

    const outcome = await Effect.runPromise(
      atTestTime(Date.parse(setup.reconciledAt), () =>
        executeBoundExecutionCycle(
          { ...setup.fixture.input, executionCycleClosureStore: closureStore },
          setup.fixture.preparation,
          setup.fixture.policy,
          setup.fixture.boundCycle,
          setup.baseEntryDoc,
          { read: Effect.succeed(setup.reconciliation), refresh: Effect.succeed(setup.reconciliation) },
          { _tag: 'Mutation', executionProgram: program },
        ),
      ).pipe(
        Effect.provideService(
          IntentStore,
          intentStoreFixture({
            ...noProtection,
            commitClosing: () => Effect.die(new Error('unexpected commitClosing')),
            read: (id) => Effect.succeed(Option.fromUndefinedOr(records.get(id))),
          }),
        ),
        Effect.provideService(
          MutationStore,
          mutationStoreFixture({
            latest: (id, op) => Effect.succeed(op === MutationOperation.Submit ? submits.get(id) : undefined),
          }),
        ),
        Effect.provideService(CycleStore, cycleStoreFixture({})),
        Effect.provideService(BrokerRead, brokerWithProjection(healthSnapshot)),
        withExecutionStores(unusedExecutionStores, {
          restrictAuthority: () => Effect.die(new Error('must not restrict authority')),
        }),
        Effect.provideService(WriterFence, { check: Effect.void, transaction: (effect) => effect }),
        withEmptyCandidateObservations,
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
      ),
    )

    if (scenario === 'stale-after-recover') {
      expect(invalidated).toBe(1)
      expect(outcome._tag).toBe('PostMutationReconciliation')
    } else if (scenario === 'health-failure') {
      expect(outcome).toMatchObject({ _tag: 'PostMutationReconciliation', delayMs: 1_000 })
      if (outcome._tag === 'PostMutationReconciliation') expect(outcome.brokerRefreshRequired).toBeUndefined()
    } else if (scenario === 'open-position') {
      expect(outcome).toMatchObject({ _tag: 'Wait', waitReason: 'open-position' })
    } else {
      expect(preserveFlags[0]).not.toBe(true)
      expect(outcome._tag).toBe('PostMutationReconciliation')
    }
  })

  test('steady-cut close tick reuses committed preflight without running duplicate bayn.reconciliation.run in ensureExecutionCycleClosure', async () => {
    const setup = await makeCommittedCloseFixture()
    const entryDecision = setup.baseEntryDoc.deltaRisk[0]!.evaluation.decision
    const laterSettledAt = utcInstantFromEpochMillis(Date.parse(setup.reconciledAt) + 500)
    const records = new Map<string, StoredIntent>([
      [
        setup.fixture.intent.intentId,
        {
          ...storedIntent(
            { ...setup.fixture.intent, riskDecisionId: entryDecision.decisionId },
            IntentState.Terminal,
            setup.baseEntryDoc.createdAt,
            TerminalOutcome.Filled,
          ),
          decision: entryDecision,
        },
      ],
      [
        setup.closeIntent.intentId,
        {
          ...storedIntent(setup.closeIntent, IntentState.Terminal, laterSettledAt, TerminalOutcome.Canceled),
          decision: setup.closeRiskDecision,
        },
      ],
    ])
    const services = makeExactReconciliationServices(Authority.Execution)
    let cutCurrent = true
    const baseSnapshot = observedBrokerSnapshotFixture(accountId, setup.reconciledAt, setup.reconciledAt).snapshot
    const cleanSnapshot = {
      ...baseSnapshot,
      positions: { ...baseSnapshot.positions, value: [] },
      history: {
        orders: { rows: [], observedAt: setup.reconciledAt },
        fills: [],
        fees: [],
      },
    }
    const projectedBroker: BrokerReadShape = {
      ...services.brokerRead,
      projection: {
        fresh: services.brokerRead,
        invalidate: Effect.void,
        withMutation: (effect) => effect,
        submissionSnapshot: () => Effect.die('A source wait cannot submit'),
        reconciliationSnapshot: Effect.succeed({
          snapshot: cleanSnapshot,
          cut: { generation: 1, snapshotHash: '1'.repeat(64) },
          complete: Effect.void,
        }),
        isReconciliationCurrent: () => Effect.sync(() => cutCurrent),
      },
    }
    const persisted = {
      equityFees: [],
      reentryFills: [],
      reconciliation: setup.reconciliation.report.reconciliation,
      metrics: setup.reconciliation.report.metrics,
      accountingHash: setup.reconciliation.brokerState.accountingHash,
      riskContext: setup.reconciliation.riskContext,
    }
    const preflight = await Effect.runPromise(
      runReconciliation({
        read: projectedBroker,
        store: {
          events: services.executionStore,
          accounting: services.executionStore,
          valuation: services.executionStore,
          reconciliation: {
            ...services.executionStore,
            reconcile: (_aid, snapshot) => snapshot.pipe(Effect.map((s) => ({ snapshot: s, persisted }))),
          },
          authorityRestriction: services.executionStore,
        },
        fence: services.writerFence,
        now: Effect.succeed(setup.reconciledAt),
      }).pipe(Effect.provide(TestClock.layer())),
    )
    const authority = preflight.riskContext.authority
    if (authority === null) throw new Error('Expected authority in reconciliation fixture')

    let fullReconcileCalls = 0
    let mutationReads = 0
    const closureStore: ExecutionCycleClosureStoreShape = {
      read: () => Effect.succeed(Option.some(setup.closure)),
      readLatestReplan: () => Effect.succeed(Option.none()),
      bind: () => Effect.die(new Error('unexpected bind')),
      bindReplan: () => Effect.die(new Error('unexpected bindReplan')),
      containsIntent: () => Effect.succeed(false),
    }

    const outcome = await Effect.runPromise(
      atTestTime(Date.parse(laterSettledAt) + 100, () =>
        Effect.gen(function* () {
          const cache = yield* reconciliationForPreparation(
            preflight,
            Effect.sync(() => {
              fullReconcileCalls += 1
              return preflight
            }),
            Effect.succeed(authority),
            30_000,
          )
          return yield* ensureExecutionCycleClosure({
            input: { ...setup.fixture.input, executionCycleClosureStore: closureStore },
            preparation: setup.fixture.preparation,
            policy: setup.fixture.policy,
            cycle: setup.fixture.boundCycle,
            entryDocument: setup.baseEntryDoc,
            closeWindow: setup.closeWindow,
            reconcile: cache.read,
            refreshReconciliation: cache.refresh,
            existing: setup.closure,
          })
        }),
      ).pipe(
        Effect.provideService(
          IntentStore,
          intentStoreFixture({
            ...noProtection,
            read: (id) => Effect.succeed(Option.fromUndefinedOr(records.get(id))),
          }),
        ),
        Effect.provideService(
          MutationStore,
          mutationStoreFixture({
            latest: () =>
              Effect.sync(() => {
                mutationReads += 1
                return undefined
              }),
          }),
        ),
        Effect.provideService(BrokerRead, projectedBroker),
        withExecutionStores(unusedExecutionStores),
        Effect.provideService(WriterFence, { check: Effect.void, transaction: (effect) => effect }),
        withEmptyCandidateObservations,
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
      ),
    )

    expect(outcome).toMatchObject({ _tag: 'Wait', waitReason: 'BROKER_OBSERVATION_PENDING' })
    expect(fullReconcileCalls).toBe(0)
    expect(mutationReads).toBe(2)

    cutCurrent = false
    const advancedOutcome = await Effect.runPromise(
      atTestTime(Date.parse(laterSettledAt) + 200, () =>
        Effect.gen(function* () {
          const cache = yield* reconciliationForPreparation(
            preflight,
            Effect.sync(() => {
              fullReconcileCalls += 1
              return preflight
            }),
            Effect.succeed(authority),
            30_000,
          )
          return yield* ensureExecutionCycleClosure({
            input: { ...setup.fixture.input, executionCycleClosureStore: closureStore },
            preparation: setup.fixture.preparation,
            policy: setup.fixture.policy,
            cycle: setup.fixture.boundCycle,
            entryDocument: setup.baseEntryDoc,
            closeWindow: setup.closeWindow,
            reconcile: cache.read,
            refreshReconciliation: cache.refresh,
            existing: setup.closure,
          })
        }),
      ).pipe(
        Effect.provideService(
          IntentStore,
          intentStoreFixture({
            ...noProtection,
            read: (id) => Effect.succeed(Option.fromUndefinedOr(records.get(id))),
          }),
        ),
        Effect.provideService(MutationStore, mutationStoreFixture({ latest: () => Effect.as(Effect.void, undefined) })),
        Effect.provideService(BrokerRead, projectedBroker),
        withExecutionStores(unusedExecutionStores),
        Effect.provideService(WriterFence, { check: Effect.void, transaction: (effect) => effect }),
        withEmptyCandidateObservations,
        provideJevTestServices,
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(advancedOutcome).toMatchObject({ _tag: 'Wait', waitReason: 'BROKER_OBSERVATION_PENDING' })
    expect(fullReconcileCalls).toBe(1)
  })
})
