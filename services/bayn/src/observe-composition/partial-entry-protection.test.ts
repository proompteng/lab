import { Schema } from 'effect'
import { describe, expect, test } from 'bun:test'
import { Effect, Option, Result } from 'effect'
import { TestClock } from 'effect/testing'

import { orderRequestBody } from '../broker/alpaca-mutations/decisions'
import { BrokerMutationError, MutationFailure, MutationOperation } from '../broker/alpaca-mutations/model'
import { BrokerPollFailureReason, BrokerReadError, BrokerReadErrorKind } from '../broker/alpaca/failures'
import {
  AssetClass,
  AssetExchange,
  BrokerRead,
  OrderClass,
  OrderCollection,
  OrderSide as BrokerOrderSide,
  OrderStatus as BrokerOrderStatus,
  OrderType as BrokerOrderType,
  PositionSide,
  TimeInForce as BrokerTimeInForce,
  TradeActivityType,
  accountConfigurationObservationSchemaVersion,
  accountConfigurationObservationSource,
  type Account,
  type BrokerReadShape,
  type FillActivity,
  type Order as BrokerOrder,
  type Position as BrokerPosition,
  type ReadResult,
} from '../broker/alpaca/model'
import { validateObservedBrokerSnapshot } from '../broker/alpaca/observed-snapshot'
import { makeBrokerObservationCapture } from '../broker/alpaca/snapshot-cache'
import { unusedAssetBySymbol, unusedMarketCalendar } from '../broker/alpaca-test-support'
import {
  Authority,
  IntentState,
  KillState,
  MutationOutcome,
  OrderSide,
  OrderStatus,
  OrderType,
  ReconciliationStatus,
  TerminalOutcome,
  isBracketProtection,
  isOcoProtection,
  type Intent,
  type NativeProtection,
  type Order,
  type Position,
} from '../execution/contracts'
import { decideRecoverySuccess } from '../execution/coordinator-decisions'
import type { StoredIntent } from '../execution/intents/domain'
import { MutationEventType, type MutationEvent } from '../execution/mutations/model'
import { canonicalHashV1Result } from '../hash'
import { DecisionConstruction } from '../decision-construction'
import { bindCycleExecutionSession } from '../execution-session'
import { makeExecutionRiskPolicy } from '../execution/risk-policy'
import { makeCycleExecutionPolicyFromModel } from '../cycle/construction'
import { AutonomousCycleSchema, CycleState, type AutonomousCycle } from '../cycle/model'
import { legacyRiskStateSchemaVersion } from '../execution/legacy-wire'
import { planExecutionIntent } from '../execution/intents/domain'
import { JevExitReason } from '../jev/exit'
import { nativeJevFixture } from '../jev/native.test-support'
import { JevPositionStore, JevPurpose, decodeJevPortfolio } from '../jev/portfolio'
import { shortNativeEntryFixture } from '../jev/short-entry.test-support'
import type { IntradayMarketDataService } from '../market-data/intraday/model'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { decidePositionProtection } from '../execution/position-protection'
import { isIntradayAlphaExitPlan } from '../strategy/funded-exit-plan'
import { quantityScale } from '../quantity'
import type { ReconciliationPassResult } from '../reconciler'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { normalizeSnapshot } from '../reconciliation/broker-normalization'
import { nativeAlphaDecisionFixture } from '../strategy/intraday-alpha/alpha-decision.test-support'
import { fixtureRuntime } from '../testing/runtime-fixtures'
import { withFixtureIntentStore, withFixtureMutationStore } from '../testing/execution-stores.test-support'
import { currentUtcInstant, utcInstantFromEpochMillis } from '../time'
import { TimeInForce } from '../execution/contracts'
import type { Policy } from '../risk'
import type { ExecutionDecisionDocument } from '../shadow-decision-contract'
import { ensureExecutionCycleClosure } from './execution-cycle'
import { decideExecutionIntentTerminalDisposition, decideExecutionPhaseCompletion } from './mutation-decisions'
import {
  prepareExpiredEntryCancellation,
  prepareMutationIntent,
  readPreparedExecutionIntents,
} from './mutation-intent-interpreter'
import { advancePositionProtection } from './position-protection-interpreter'
import { buildLongStopTarget } from './position-protection.test-support'

const unexpected = () => Effect.die(new Error('unexpected test call'))
const maxBrokerAgeMs = 60_000
const consistencyDelayMs = 1_000

const makeReadResult = <A>(value: A, observedAt: string, requestId: string): ReadResult<A> => ({
  value,
  evidence: {
    requestId,
    status: 200,
    contentHash: Result.getOrThrow(canonicalHashV1Result(value)),
    observedAt,
  },
})

const makeAccount = (accountId: string, observedAt: string): Account => ({
  id: accountId,
  status: 'ACTIVE' as Account['status'],
  currency: 'USD',
  cashMicros: '100000000000',
  cashReportingQuantumMicros: '1',
  equityMicros: '100000000000',
  lastEquityMicros: '100000000000',
  cryptoStatus: null,
  cryptoFeeTier: null,
  nonMarginableBuyingPowerMicros: '100000000000',
  buyingPowerMicros: '100000000000',
  accountBlocked: false,
  tradingBlocked: false,
  tradeSuspendedByUser: false,
  observedAt,
})

const makeBracketFixture = (params: {
  readonly accountId: string
  readonly intent: Intent
  readonly protection: Extract<NativeProtection, { readonly _tag: 'Bracket' | 'EquityShortBracket' }>
  readonly createdAt: string
  readonly observedAt: string
  readonly shares: number
  readonly filled: number
  readonly status: BrokerOrderStatus
  readonly legStatuses?: readonly [BrokerOrderStatus, BrokerOrderStatus]
  readonly omitLegs?: readonly ('profit' | 'stop')[]
  readonly includeFilledAt?: boolean
  readonly includeCanceledAt?: boolean
  readonly overrideProfit?: Partial<BrokerOrder>
  readonly dropStopLeg?: boolean
}) => {
  const {
    accountId,
    intent,
    protection,
    createdAt,
    observedAt,
    shares,
    filled,
    status,
    legStatuses = [BrokerOrderStatus.Held, BrokerOrderStatus.Held],
    omitLegs = [],
    includeFilledAt = false,
    includeCanceledAt = false,
    overrideProfit,
    dropStopLeg = false,
  } = params
  const short = protection._tag === 'EquityShortBracket'
  const entrySide = short ? BrokerOrderSide.Sell : BrokerOrderSide.Buy
  const exitSide = short ? BrokerOrderSide.Buy : BrokerOrderSide.Sell
  const qtyAtoms = (BigInt(shares) * quantityScale).toString()
  const filledAtoms = (BigInt(filled) * quantityScale).toString()
  const assetId = '30000000-0000-4000-8000-000000000001'
  const parentId = '11111111-1111-4111-8111-111111111111'
  const profitId = '22222222-2222-4222-8222-222222222222'
  const stopId = '33333333-3333-4333-8333-333333333333'
  const baseOrder = {
    accountId,
    assetId,
    symbol: intent.symbol,
    assetClass: AssetClass.UsEquity,
    quantityAtoms: qtyAtoms,
    timeInForce: BrokerTimeInForce.Day,
    orderClass: OrderClass.Bracket,
    extendedHours: false,
    createdAt,
    submittedAt: createdAt,
    updatedAt: observedAt,
    observedAt,
  } as const
  const profit: BrokerOrder = {
    ...baseOrder,
    brokerOrderId: profitId,
    parentBrokerOrderId: parentId,
    clientOrderId: `${intent.clientOrderId}-tp`,
    side: exitSide,
    orderType: BrokerOrderType.Limit,
    limitPriceMicros: protection.profitLimitPriceMicros,
    filledQuantityAtoms: '0',
    status: legStatuses[0],
    ...overrideProfit,
  }
  const stop: BrokerOrder = {
    ...baseOrder,
    brokerOrderId: stopId,
    parentBrokerOrderId: parentId,
    clientOrderId: `${intent.clientOrderId}-sl`,
    side: exitSide,
    orderType: BrokerOrderType.StopLimit,
    stopPriceMicros: protection.stopPriceMicros,
    limitPriceMicros: protection.stopLimitPriceMicros,
    filledQuantityAtoms: '0',
    status: legStatuses[1],
  }
  const legs = dropStopLeg ? [profit] : [profit, stop]
  const parent: BrokerOrder = {
    ...baseOrder,
    brokerOrderId: parentId,
    clientOrderId: intent.clientOrderId,
    side: entrySide,
    orderType: BrokerOrderType.Limit,
    limitPriceMicros: intent.limitPriceMicros,
    filledQuantityAtoms: filledAtoms,
    status,
    ...(filled > 0 ? { filledAveragePriceMicros: intent.limitPriceMicros } : {}),
    ...(includeFilledAt ? { filledAt: observedAt } : {}),
    ...(includeCanceledAt ? { canceledAt: observedAt } : {}),
    legs,
  }
  const standalone = (order: BrokerOrder): BrokerOrder => {
    const { parentBrokerOrderId: _p, legs: _l, ...rest } = order
    return rest
  }
  const openRows: BrokerOrder[] = []
  if (
    status !== BrokerOrderStatus.Filled &&
    status !== BrokerOrderStatus.Canceled &&
    status !== BrokerOrderStatus.Expired &&
    status !== BrokerOrderStatus.Rejected
  ) {
    openRows.push(standalone(parent))
  }
  for (const leg of legs) {
    const role = leg.orderType === BrokerOrderType.Limit ? 'profit' : 'stop'
    if (
      !omitLegs.includes(role) &&
      leg.status !== BrokerOrderStatus.Filled &&
      leg.status !== BrokerOrderStatus.Canceled
    ) {
      openRows.push(standalone(leg))
    }
  }
  const fills: readonly FillActivity[] =
    filled === 0
      ? []
      : [
          {
            accountId,
            activityId: '20260904150000000::44444444-4444-4444-8444-444444444444',
            brokerOrderId: parentId,
            symbol: intent.symbol,
            side: entrySide,
            quantityAtoms: filledAtoms,
            cumulativeQuantityAtoms: filledAtoms,
            leavesQuantityAtoms: (BigInt(shares - filled) * quantityScale).toString(),
            priceAtoms: (BigInt(intent.limitPriceMicros) * 1_000n).toString(),
            transactionTime: createdAt,
            orderStatus: status,
            type: filled === shares ? TradeActivityType.Fill : TradeActivityType.PartialFill,
          },
        ]
  const signedQty = short ? -BigInt(filled) * quantityScale : BigInt(filled) * quantityScale
  const notional = ((short ? -1n : 1n) * BigInt(filled) * BigInt(intent.limitPriceMicros)).toString()
  const positions: readonly BrokerPosition[] =
    filled === 0
      ? []
      : [
          {
            accountId,
            assetId,
            symbol: intent.symbol,
            exchange: AssetExchange.Nasdaq,
            assetClass: AssetClass.UsEquity,
            side: short ? PositionSide.Short : PositionSide.Long,
            quantityAtoms: signedQty.toString(),
            averageEntryPriceMicros: intent.limitPriceMicros,
            costBasisMicros: notional,
            marketPriceMicros: intent.limitPriceMicros,
            marketValueMicros: notional,
            unrealizedPnlMicros: '0',
            observedAt,
          },
        ]
  const directById = new Map<string, BrokerOrder>([
    [profitId, standalone(profit)],
    [stopId, standalone(stop)],
  ])
  const read: BrokerReadShape = {
    account: Effect.sync(() => makeReadResult(makeAccount(accountId, observedAt), observedAt, 'acct')),
    accountConfiguration: Effect.sync(() =>
      makeReadResult(
        {
          schemaVersion: accountConfigurationObservationSchemaVersion,
          source: accountConfigurationObservationSource,
          requestHash: '1'.repeat(64),
          fractionalTrading: false,
          observedAt,
          normalizedResponseHash: '2'.repeat(64),
        },
        observedAt,
        'cfg',
      ),
    ),
    positions: Effect.sync(() => makeReadResult(positions, observedAt, 'pos')),
    orders: (query) =>
      Effect.sync(() =>
        makeReadResult(query?.status === OrderCollection.Open ? openRows : [parent], observedAt, 'orders'),
      ),
    fillActivities: () => Effect.sync(() => makeReadResult({ items: fills }, observedAt, 'fills')),
    feeActivities: () => Effect.sync(() => makeReadResult({ items: [] }, observedAt, 'fees')),
    orderById: (id) => {
      const found = directById.get(id)
      return found === undefined
        ? Effect.fail(
            new BrokerReadError({
              operation: 'order-by-id',
              kind: BrokerReadErrorKind.NotFound,
              message: `order ${id} not found`,
              retryable: false,
              status: 404,
            }),
          )
        : Effect.sync(() => makeReadResult(found, observedAt, `order-${id}`))
    },
    orderByClientId: () => Effect.sync(() => makeReadResult(parent, observedAt, 'by-client')),
    assetBySymbol: unusedAssetBySymbol,
    marketCalendar: unusedMarketCalendar,
  }
  return { parent, profit, stop, fills, positions, read }
}

const normalizeBracketSnapshot = (
  accountId: string,
  observedAt: string,
  bracket: ReturnType<typeof makeBracketFixture>,
  intent: Intent,
  protection: Extract<NativeProtection, { readonly _tag: 'Bracket' | 'EquityShortBracket' }>,
) =>
  normalizeSnapshot(
    {
      account: makeReadResult(makeAccount(accountId, observedAt), observedAt, 'acct'),
      positions: makeReadResult(bracket.positions, observedAt, 'pos'),
      history: {
        orders: {
          rows: [{ value: bracket.parent, evidence: makeReadResult(bracket.parent, observedAt, 'ord').evidence }],
          observedAt,
        },
        fills: bracket.fills.map((value) => ({ value, evidence: makeReadResult(value, observedAt, 'fill').evidence })),
        fees: [],
      },
    },
    [
      {
        intentId: intent.intentId,
        clientOrderId: intent.clientOrderId,
        symbol: intent.symbol,
        quantityAtoms: intent.quantityAtoms,
        protection,
      },
    ],
  )

const exactReconciliation = (
  base: ReconciliationPassResult,
  observedAt: string,
  positions: readonly Position[],
  orders: readonly Order[],
  protectionGroups?: ReconciliationPassResult['protectionGroups'],
): ReconciliationPassResult => {
  const sortedOrders = orders.toSorted((left, right) =>
    left.brokerOrderId < right.brokerOrderId ? -1 : left.brokerOrderId > right.brokerOrderId ? 1 : 0,
  )
  const account = { ...base.brokerState.account, observedAt }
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
    ...base.report.reconciliation,
    expectedHash: stateHash,
    observedHash: stateHash,
    reconciledAt: observedAt,
  }
  const reconciliationId = Result.getOrThrow(
    canonicalHashV1Result({ schemaVersion: 'bayn.paper-reconciliation-id.v1', material: receiptMaterial }),
  )
  const receipt = {
    ...receiptMaterial,
    reconciliationId,
    contentHash: Result.getOrThrow(canonicalHashV1Result({ ...receiptMaterial, reconciliationId })),
  }
  const authority = base.riskContext.authority
  if (authority === null) throw new Error('Expected authority in reconciliation fixture')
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
    ...(protectionGroups === undefined ? {} : { protectionGroups }),
  }
}

const submitAcceptedEvent = (intent: Intent, brokerOrderId: string, occurredAt: string): MutationEvent => ({
  schemaVersion: 'bayn.paper-mutation-event.v1',
  eventId: 'a'.repeat(64),
  mutationId: 'b'.repeat(64),
  intentId: intent.intentId,
  sequence: 2,
  operation: MutationOperation.Submit,
  eventType: MutationEventType.SubmitAccepted,
  requestHash: Result.getOrThrow(canonicalHashV1Result(Result.getOrThrow(orderRequestBody(intent)))),
  consistencyDelayMs,
  brokerOrderId,
  occurredAt,
})

const cancelAcceptedEvent = (intent: Intent, brokerOrderId: string, occurredAt: string): MutationEvent => ({
  schemaVersion: 'bayn.paper-mutation-event.v1',
  eventId: 'c'.repeat(64),
  mutationId: 'd'.repeat(64),
  intentId: intent.intentId,
  sequence: 2,
  operation: MutationOperation.Cancel,
  eventType: MutationEventType.CancelAccepted,
  requestHash: Result.getOrThrow(canonicalHashV1Result({ brokerOrderId })),
  consistencyDelayMs,
  brokerOrderId,
  occurredAt,
})

const setupFixture = async (short: boolean) => {
  const raw = await nativeAlphaDecisionFixture({
    accountId: short ? 'partial-entry-short-account' : 'partial-entry-long-account',
  })
  const f = {
    ...raw,
    cycle: {
      ...raw.cycle,
      bindings: {
        ...raw.cycle.bindings,
        decisionHash: raw.document.contentHash,
        snapshotId: raw.document.bindings.snapshotId,
      },
    },
  }
  const allPrepared = await Effect.runPromise(
    readPreparedExecutionIntents(f.document).pipe(
      withFixtureIntentStore({ read: () => Effect.succeed(Option.none()) }),
      withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
    ),
  )
  const targetTag = short ? 'EquityShortBracket' : 'Bracket'
  const preparedEntry = allPrepared.find((item) => item.intent.protection?._tag === targetTag)
  if (preparedEntry === undefined || !isBracketProtection(preparedEntry.intent.protection)) {
    throw new Error(`Expected ${targetTag} entry intent in MiddayReversion fixture`)
  }
  const entryIntent = preparedEntry.intent
  const protection = preparedEntry.intent.protection
  const siblingZeroFillRecords = new Map<string, StoredIntent>()
  const siblingZeroFillOrders: Order[] = []
  const siblingSubmits = new Map<string, MutationEvent>()
  for (const item of allPrepared) {
    if (item.intent.intentId === entryIntent.intentId) continue
    const brokerOrderId = `sibling-${item.intent.symbol.toLowerCase()}`
    siblingZeroFillRecords.set(item.intent.intentId, {
      intent: {
        ...item.intent,
        state: IntentState.Terminal,
        terminalOutcome: TerminalOutcome.Canceled,
        riskDecisionId: item.riskBinding.evaluation.decision.decisionId,
      },
      decision: item.riskBinding.evaluation.decision,
      stateVersion: 4,
      updatedAt: f.document.createdAt,
    })
    siblingSubmits.set(item.intent.intentId, submitAcceptedEvent(item.intent, brokerOrderId, f.document.createdAt))
    siblingZeroFillOrders.push({
      schemaVersion: 'bayn.order.v3',
      accountId: f.cycle.identity.accountId,
      brokerOrderId,
      clientOrderId: item.intent.clientOrderId,
      intentId: item.intent.intentId,
      symbol: item.intent.symbol,
      side: item.intent.side,
      orderType: item.intent.orderType,
      timeInForce: item.intent.timeInForce,
      quantityAtoms: item.intent.quantityAtoms,
      filledQuantityAtoms: '0',
      limitPriceMicros: item.intent.limitPriceMicros,
      status: OrderStatus.Canceled,
      observedAt: f.document.createdAt,
    })
  }
  const recordsFor = (entryRecord: StoredIntent) => {
    const records = new Map(siblingZeroFillRecords)
    records.set(entryIntent.intentId, entryRecord)
    return records
  }
  return {
    f,
    preparedEntry,
    entryIntent,
    protection,
    siblingZeroFillOrders,
    siblingSubmits,
    recordsFor,
  }
}

describe('partial-entry recovery, protection and bracket evidence end-to-end', () => {
  test.each([
    { label: 'long partial bracket (MU/INTC style)', short: false },
    { label: 'short partial sell bracket (EquityShortBracket)', short: true },
  ] as const)(
    '$label: partial read -> cancel -> PendingCancel final fill -> fresh reconciliation -> resized OCO',
    async ({ short }) => {
      const { f, preparedEntry, entryIntent, protection, siblingZeroFillOrders, siblingSubmits, recordsFor } =
        await setupFixture(short)
      const totalShares = Number(BigInt(entryIntent.quantityAtoms) / quantityScale)
      const initial = 1
      const final = Math.min(2, totalShares - 1)
      expect(totalShares).toBeGreaterThanOrEqual(3)

      const t0 = f.document.createdAt
      const t1 = utcInstantFromEpochMillis(Date.parse(t0) + 1_000)
      const t2 = utcInstantFromEpochMillis(Date.parse(t0) + 2_000)
      const t3 = utcInstantFromEpochMillis(Date.parse(t0) + 4_000)
      const submitEvent = submitAcceptedEvent(entryIntent, '11111111-1111-4111-8111-111111111111', t0)

      // 1. Capture initial partial bracket with both dormant legs omitted from open orders.
      const partial = makeBracketFixture({
        accountId: f.cycle.identity.accountId,
        intent: entryIntent,
        protection,
        createdAt: t0,
        observedAt: t1,
        shares: totalShares,
        filled: initial,
        status: BrokerOrderStatus.PartiallyFilled,
        omitLegs: ['profit', 'stop'],
      })
      const partialCut = await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(t1))
          const capture = yield* makeBrokerObservationCapture()
          const cut = yield* capture(partial.read, { generation: 1, startedAt: t1 }, 15_000)
          yield* validateObservedBrokerSnapshot(cut, f.cycle.identity.accountId, t1, maxBrokerAgeMs)
          return cut
        }).pipe(Effect.provide(TestClock.layer())),
      )
      const partialNormalized = Result.getOrThrow(
        normalizeSnapshot(partialCut.snapshot, [
          {
            intentId: entryIntent.intentId,
            clientOrderId: entryIntent.clientOrderId,
            symbol: entryIntent.symbol,
            quantityAtoms: entryIntent.quantityAtoms,
            protection,
          },
        ]),
      )
      expect(partialNormalized.orderEvents.map(({ order }) => order.status)).toEqual([
        OrderStatus.PartiallyFilled,
        OrderStatus.Pending,
        OrderStatus.Pending,
      ])

      const input = {
        accountId: f.cycle.identity.accountId,
        authorityGenerationHash: f.document.bindings.authorityGenerationHash,
        mutationPhase: 'ENTRY' as const,
      }
      const acknowledgedEntry: StoredIntent = {
        intent: {
          ...entryIntent,
          state: IntentState.Acknowledged,
          riskDecisionId: preparedEntry.riskBinding.evaluation.decision.decisionId,
        },
        decision: preparedEntry.riskBinding.evaluation.decision,
        stateVersion: 2,
        updatedAt: t0,
      }
      const ackRecords = recordsFor(acknowledgedEntry)

      // 2. Isolated expired-entry cancel refuses a partial bracket.
      const isolated = await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(f.document.submissionCutoffAt) + 1_000)
          return yield* prepareExpiredEntryCancellation(
            input,
            f.cycle,
            f.document,
            yield* currentUtcInstant,
            maxBrokerAgeMs,
            2,
          )
        }).pipe(
          withFixtureIntentStore({ read: (id) => Effect.succeed(Option.fromUndefinedOr(ackRecords.get(id))) }),
          withFixtureMutationStore({
            latest: (id, op) =>
              Effect.succeed(
                op === MutationOperation.Submit
                  ? id === entryIntent.intentId
                    ? submitEvent
                    : siblingSubmits.get(id)
                  : undefined,
              ),
          }),
          Effect.provideService(BrokerRead, partial.read),
          Effect.provide(TestClock.layer()),
        ),
      )
      expect(isolated).toBeUndefined()

      // 3. prepareMutationIntent emits CANCEL for the partially filled entry.
      const partialReconciliation = exactReconciliation(
        f.reconciliation,
        t1,
        partialNormalized.positions.positions.map((event) => event.position),
        [...siblingZeroFillOrders, ...partialNormalized.orderEvents.map((event) => event.order)],
        partialNormalized.protectionGroups,
      )
      const cancelStep = await Effect.runPromise(
        prepareMutationIntent(
          input,
          f.prepared,
          f.riskPolicy,
          f.cycle,
          f.document,
          Effect.succeed(partialReconciliation),
          true,
          false,
          {
            now: Effect.succeed(t1),
            readFacts: () =>
              Effect.succeed({
                snapshot: {
                  contentHash: f.document.bindings.snapshotContentHash,
                  finalizedAt: f.document.bindings.snapshotFinalizedAt,
                },
                reconciliation: partialReconciliation,
                authority: partialReconciliation.riskContext.authority!,
                evaluatedAt: t1,
              }),
            restrictAuthority: () => Effect.die('unexpected authority restriction'),
          },
        ).pipe(
          withFixtureIntentStore({ read: (id) => Effect.succeed(Option.fromUndefinedOr(ackRecords.get(id))) }),
          withFixtureMutationStore({
            latest: (id, op) =>
              Effect.succeed(
                op === MutationOperation.Submit
                  ? id === entryIntent.intentId
                    ? submitEvent
                    : siblingSubmits.get(id)
                  : undefined,
              ),
          }),
        ),
      )
      expect(cancelStep).toEqual({
        _tag: 'Execute',
        action: 'CANCEL',
        intentId: entryIntent.intentId,
        observedAt: t1,
      })

      // 4. Final partial fill arrives while cancellation is in flight (PendingCancel).
      const pendingCancel = makeBracketFixture({
        accountId: f.cycle.identity.accountId,
        intent: entryIntent,
        protection,
        createdAt: t0,
        observedAt: t2,
        shares: totalShares,
        filled: final,
        status: BrokerOrderStatus.PendingCancel,
        omitLegs: ['profit', 'stop'],
      })
      const pendingCancelCut = await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(t2))
          const capture = yield* makeBrokerObservationCapture()
          const cut = yield* capture(pendingCancel.read, { generation: 1, startedAt: t2 }, 15_000)
          yield* validateObservedBrokerSnapshot(cut, f.cycle.identity.accountId, t2, maxBrokerAgeMs)
          return cut
        }).pipe(Effect.provide(TestClock.layer())),
      )
      expect(pendingCancelCut.openOrders.value).toHaveLength(3)
      expect(pendingCancelCut.snapshot.history.orders.rows[0]?.value.status).toBe(BrokerOrderStatus.PendingCancel)
      expect(pendingCancelCut.snapshot.history.orders.rows[0]?.value.filledQuantityAtoms).toBe(
        (BigInt(final) * quantityScale).toString(),
      )

      // 5. Broker finishes canceling the remaining unfilled leaves.
      const canceled = makeBracketFixture({
        accountId: f.cycle.identity.accountId,
        intent: entryIntent,
        protection,
        createdAt: t0,
        observedAt: t3,
        shares: totalShares,
        filled: final,
        status: BrokerOrderStatus.Canceled,
        legStatuses: [BrokerOrderStatus.Canceled, BrokerOrderStatus.Canceled],
        includeCanceledAt: true,
      })
      const cancelEvent = cancelAcceptedEvent(entryIntent, canceled.parent.brokerOrderId, t2)
      const recovered = decideRecoverySuccess(
        entryIntent,
        MutationOperation.Cancel,
        cancelEvent,
        makeReadResult(canceled.parent, t3, 'recover-cancel'),
        submitEvent,
      )
      expect(recovered._tag).toBe('RecoveryFound')
      if (recovered._tag === 'RecoveryFound') expect(recovered.terminalOutcome).toBe(TerminalOutcome.Canceled)

      const terminalEntry: StoredIntent = {
        ...acknowledgedEntry,
        intent: {
          ...acknowledgedEntry.intent,
          state: IntentState.Terminal,
          terminalOutcome: TerminalOutcome.Canceled,
        },
        stateVersion: 4,
        updatedAt: t3,
      }
      const canceledNormalized = Result.getOrThrow(
        normalizeBracketSnapshot(f.cycle.identity.accountId, t3, canceled, entryIntent, protection),
      )
      const disposition = decideExecutionIntentTerminalDisposition({
        phase: 'ENTRY',
        intent: terminalEntry.intent,
        acceptedBrokerOrderId: canceled.parent.brokerOrderId,
        orders: canceledNormalized.orderEvents.map((event) => event.order),
      })
      expect(disposition).toBe('PARTIAL_FILL_LIMIT')

      // Stale reconciliation before terminal timestamp must wait.
      expect(
        decideExecutionPhaseCompletion(
          'ENTRY',
          f.document.createdAt,
          [
            {
              state: IntentState.Terminal,
              terminalOutcome: TerminalOutcome.Canceled,
              updatedAt: t3,
              terminalDisposition: disposition,
            },
          ],
          {
            status: ReconciliationStatus.Exact,
            reconciledAt: t2,
            accountingExact: true,
            unknownMutationCount: 0,
            unknownOrderCount: 0,
            openPositionCount: 1,
          },
        ),
      ).toEqual({ _tag: 'Wait', reason: 'reconciliation-not-later' })

      // 6. Fresh exact reconciliation after cancel -> advancePositionProtection commits resized OCO.
      const finalReconciliation = exactReconciliation(
        f.reconciliation,
        t3,
        canceledNormalized.positions.positions.map((event) => event.position),
        [...siblingZeroFillOrders, ...canceledNormalized.orderEvents.map((event) => event.order)],
        canceledNormalized.protectionGroups,
      )
      const terminalRecords = recordsFor(terminalEntry)
      let committedOco: Intent | undefined
      const armResult = await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(t3))
          return yield* advancePositionProtection({
            input: {
              accountId: f.cycle.identity.accountId,
              authorityGenerationHash: f.document.bindings.authorityGenerationHash,
              reconciliationIntervalMs: 30_000,
              reconciliationPassTimeoutMs: 30_000,
              strategy: f.strategy,
            },
            cycle: f.cycle,
            document: f.document,
            protocol: f.policy.sharedProtocol,
            policy: f.riskPolicy,
            reconciliation: finalReconciliation,
            capability: { _tag: 'Mutation', executionProgram: { cancelProtectionOrder: unexpected } as never },
            closeDue: false,
            closeExpiresAt: f.cycle.window.executionCloseAt,
          })
        }).pipe(
          withFixtureIntentStore({
            read: (id) => Effect.succeed(Option.fromUndefinedOr(terminalRecords.get(id))),
            protectionForCycle: () => Effect.succeed([terminalEntry]),
            commitClosing: (planned, risk) =>
              Effect.sync(() => {
                committedOco = planned
                return {
                  record: {
                    intent: { ...planned, state: IntentState.Approved, riskDecisionId: risk.decisionId },
                    decision: risk,
                    stateVersion: 1,
                    updatedAt: t3,
                  },
                  deduplicated: false,
                }
              }),
          }),
          withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
          Effect.provideService(JevPositionStore, { read: unexpected }),
          Effect.provide(TestClock.layer()),
        ),
      )
      expect(committedOco).toBeDefined()
      if (committedOco === undefined) throw new Error('expected committed OCO')
      expect(committedOco.quantityAtoms).toBe((BigInt(final) * quantityScale).toString())
      expect(committedOco.side).toBe(short ? OrderSide.Buy : OrderSide.Sell)
      expect(isOcoProtection(committedOco.protection)).toBe(true)
      expect(committedOco.protection?._tag).toBe(short ? 'EquityShortOco' : 'Oco')
      expect(armResult).toEqual({
        _tag: 'Step',
        step: {
          _tag: 'Execute',
          action: 'SUBMIT',
          intentId: committedOco.intentId,
          observedAt: t3,
          submitExpiresAt: f.cycle.window.executionCloseAt,
        },
      })
    },
  )

  test('final partial fill completing full entry while cancel is in flight holds active bracket without duplicate OCO', async () => {
    const { f, preparedEntry, entryIntent, protection, recordsFor } = await setupFixture(false)
    const totalShares = Number(BigInt(entryIntent.quantityAtoms) / quantityScale)
    const t0 = f.document.createdAt
    const t1 = utcInstantFromEpochMillis(Date.parse(t0) + 1_000)

    const filled = makeBracketFixture({
      accountId: f.cycle.identity.accountId,
      intent: entryIntent,
      protection,
      createdAt: t0,
      observedAt: t1,
      shares: totalShares,
      filled: totalShares,
      status: BrokerOrderStatus.Filled,
      legStatuses: [BrokerOrderStatus.New, BrokerOrderStatus.Held],
      omitLegs: ['stop'],
      includeFilledAt: true,
    })
    const cut = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(t1))
        const capture = yield* makeBrokerObservationCapture()
        return yield* capture(filled.read, { generation: 1, startedAt: t1 }, 15_000)
      }).pipe(Effect.provide(TestClock.layer())),
    )
    expect(cut.openOrders.value.map((o) => o.brokerOrderId).sort()).toEqual([
      filled.profit.brokerOrderId,
      filled.stop.brokerOrderId,
    ])
    const submitEvent = submitAcceptedEvent(entryIntent, filled.parent.brokerOrderId, t0)
    const cancelEvent = cancelAcceptedEvent(entryIntent, filled.parent.brokerOrderId, t0)
    const recovered = decideRecoverySuccess(
      entryIntent,
      MutationOperation.Cancel,
      cancelEvent,
      makeReadResult(filled.parent, t1, 'recover-filled'),
      submitEvent,
    )
    expect(recovered._tag).toBe('RecoveryFound')
    if (recovered._tag === 'RecoveryFound') expect(recovered.terminalOutcome).toBe(TerminalOutcome.Filled)

    const normalized = Result.getOrThrow(
      normalizeSnapshot(cut.snapshot, [
        {
          intentId: entryIntent.intentId,
          clientOrderId: entryIntent.clientOrderId,
          symbol: entryIntent.symbol,
          quantityAtoms: entryIntent.quantityAtoms,
          protection,
        },
      ]),
    )
    const reconciliation = exactReconciliation(
      f.reconciliation,
      t1,
      normalized.positions.positions.map((e) => e.position),
      normalized.orderEvents.map((e) => e.order),
      normalized.protectionGroups,
    )
    const terminalEntry: StoredIntent = {
      intent: { ...entryIntent, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Filled },
      decision: preparedEntry.riskBinding.evaluation.decision,
      stateVersion: 4,
      updatedAt: t1,
    }
    const terminalRecords = recordsFor(terminalEntry)
    let commitCalled = 0
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(t1))
        return yield* advancePositionProtection({
          input: {
            accountId: f.cycle.identity.accountId,
            authorityGenerationHash: f.document.bindings.authorityGenerationHash,
            reconciliationIntervalMs: 30_000,
            reconciliationPassTimeoutMs: 30_000,
            strategy: f.strategy,
          },
          cycle: f.cycle,
          document: f.document,
          protocol: f.policy.sharedProtocol,
          policy: f.riskPolicy,
          reconciliation,
          capability: { _tag: 'Mutation', executionProgram: { cancelProtectionOrder: unexpected } as never },
          closeDue: false,
          closeExpiresAt: f.cycle.window.executionCloseAt,
        })
      }).pipe(
        withFixtureIntentStore({
          read: (id) => Effect.succeed(Option.fromUndefinedOr(terminalRecords.get(id))),
          protectionForCycle: () => Effect.succeed([terminalEntry]),
          commitClosing: () => {
            commitCalled += 1
            return Effect.die('must not commit duplicate OCO on active filled bracket')
          },
        }),
        withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
        Effect.provideService(JevPositionStore, { read: unexpected }),
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(commitCalled).toBe(0)
    expect(outcome).toEqual({
      _tag: 'Step',
      step: { _tag: 'Wait', observedAt: t1, waitReason: 'JEV_POSITION_HELD' },
    })
  })

  test('a held bracket is never treated as active coverage (even when parent is filled or IEX stop is evaluated)', async () => {
    const { f, preparedEntry, entryIntent, protection, recordsFor } = await setupFixture(false)
    const totalShares = Number(BigInt(entryIntent.quantityAtoms) / quantityScale)
    const t0 = f.document.createdAt
    const t1 = utcInstantFromEpochMillis(Date.parse(t0) + 1_000)

    const heldFilled = makeBracketFixture({
      accountId: f.cycle.identity.accountId,
      intent: entryIntent,
      protection,
      createdAt: t0,
      observedAt: t1,
      shares: totalShares,
      filled: totalShares,
      status: BrokerOrderStatus.Filled,
      legStatuses: [BrokerOrderStatus.Held, BrokerOrderStatus.Held],
      includeFilledAt: true,
    })
    const normalizedHeld = Result.getOrThrow(
      normalizeBracketSnapshot(f.cycle.identity.accountId, t1, heldFilled, entryIntent, protection),
    )
    const reconciliation = exactReconciliation(
      f.reconciliation,
      t1,
      normalizedHeld.positions.positions.map((e) => e.position),
      normalizedHeld.orderEvents.map((e) => e.order),
      normalizedHeld.protectionGroups,
    )
    const terminalEntry: StoredIntent = {
      intent: { ...entryIntent, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Filled },
      decision: preparedEntry.riskBinding.evaluation.decision,
      stateVersion: 4,
      updatedAt: t1,
    }
    const terminalRecords = recordsFor(terminalEntry)
    const { target } = buildLongStopTarget((bid, stopPrice) => ({
      bidPrice: Math.min(bid, stopPrice - 0.1),
      askPrice: stopPrice + 0.15,
    }))
    expect(target.reason).toBe(JevExitReason.ProtectiveStop)

    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(t1))
        return yield* advancePositionProtection({
          input: {
            accountId: f.cycle.identity.accountId,
            authorityGenerationHash: f.document.bindings.authorityGenerationHash,
            reconciliationIntervalMs: 30_000,
            reconciliationPassTimeoutMs: 30_000,
            strategy: f.strategy,
          },
          cycle: f.cycle,
          document: f.document,
          protocol: f.policy.sharedProtocol,
          policy: f.riskPolicy,
          reconciliation,
          capability: { _tag: 'Mutation', executionProgram: { cancelProtectionOrder: unexpected } as never },
          closeDue: false,
          closeExpiresAt: f.cycle.window.executionCloseAt,
        })
      }).pipe(
        withFixtureIntentStore({
          read: (id) => Effect.succeed(Option.fromUndefinedOr(terminalRecords.get(id))),
          protectionForCycle: () => Effect.succeed([terminalEntry]),
          commitClosing: () => Effect.die('must not arm duplicate OCO while bracket is still held'),
        }),
        withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
        Effect.provideService(JevPositionStore, { read: unexpected }),
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(outcome).toEqual({
      _tag: 'Step',
      step: { _tag: 'Wait', observedAt: t1, waitReason: 'PROTECTION_AWAITING_RECONCILIATION' },
    })

    // Canceled partial bracket with unexpected live New child must cancel that child, never arm or hold.
    const canceledWithLiveChild = makeBracketFixture({
      accountId: f.cycle.identity.accountId,
      intent: entryIntent,
      protection,
      createdAt: t0,
      observedAt: t1,
      shares: totalShares,
      filled: 1,
      status: BrokerOrderStatus.Canceled,
      legStatuses: [BrokerOrderStatus.New, BrokerOrderStatus.Canceled],
      includeCanceledAt: true,
    })
    const canceledNormalized = Result.getOrThrow(
      normalizeBracketSnapshot(f.cycle.identity.accountId, t1, canceledWithLiveChild, entryIntent, protection),
    )
    const canceledReconciliation = exactReconciliation(
      f.reconciliation,
      t1,
      canceledNormalized.positions.positions.map((e) => e.position),
      canceledNormalized.orderEvents.map((e) => e.order),
      canceledNormalized.protectionGroups,
    )
    const canceledEntry: StoredIntent = {
      ...terminalEntry,
      intent: { ...terminalEntry.intent, terminalOutcome: TerminalOutcome.Canceled },
    }
    const canceledRecords = recordsFor(canceledEntry)
    const cancels: string[] = []
    const cancelOutcome = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(t1))
        return yield* advancePositionProtection({
          input: {
            accountId: f.cycle.identity.accountId,
            authorityGenerationHash: f.document.bindings.authorityGenerationHash,
            reconciliationIntervalMs: 30_000,
            reconciliationPassTimeoutMs: 30_000,
            strategy: f.strategy,
          },
          cycle: f.cycle,
          document: f.document,
          protocol: f.policy.sharedProtocol,
          policy: f.riskPolicy,
          reconciliation: canceledReconciliation,
          capability: {
            _tag: 'Mutation',
            executionProgram: {
              cancelProtectionOrder: (owner: string, brokerOrderId: string) =>
                Effect.sync(() => {
                  cancels.push(`${owner}:${brokerOrderId}`)
                  return {
                    _tag: 'Accepted',
                    phase: 'Fresh',
                    receipt: {
                      command: {
                        intentId: owner,
                        accountId: f.cycle.identity.accountId,
                        brokerOrderId,
                        requestedAt: t1,
                      },
                      requestHash: 'a'.repeat(64),
                      evidence: {
                        requestId: 'cancel-live-child',
                        status: 204,
                        contentHash: 'b'.repeat(64),
                        observedAt: t1,
                      },
                    },
                  } as const
                }),
            } as never,
          },
          closeDue: false,
          closeExpiresAt: f.cycle.window.executionCloseAt,
        })
      }).pipe(
        withFixtureIntentStore({
          read: (id) => Effect.succeed(Option.fromUndefinedOr(canceledRecords.get(id))),
          protectionForCycle: () => Effect.succeed([canceledEntry]),
          commitClosing: () => Effect.die('must not arm duplicate OCO while unexpected child is live'),
        }),
        withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
        Effect.provideService(JevPositionStore, { read: unexpected }),
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(cancels).toEqual([`${entryIntent.intentId}:${canceledWithLiveChild.profit.brokerOrderId}`])
    expect(cancelOutcome._tag).toBe('PostMutationReconciliation')
  })

  test('restart after acknowledgment resumes cancel/recovery/submit without duplicate orders or OCOs', async () => {
    const { f, preparedEntry, entryIntent, protection, siblingZeroFillOrders, siblingSubmits, recordsFor } =
      await setupFixture(false)
    const totalShares = Number(BigInt(entryIntent.quantityAtoms) / quantityScale)
    const t0 = f.document.createdAt
    const t1 = utcInstantFromEpochMillis(Date.parse(t0) + 1_000)
    const t2 = utcInstantFromEpochMillis(Date.parse(t0) + 2_500)
    const partial = makeBracketFixture({
      accountId: f.cycle.identity.accountId,
      intent: entryIntent,
      protection,
      createdAt: t0,
      observedAt: t1,
      shares: totalShares,
      filled: 1,
      status: BrokerOrderStatus.PartiallyFilled,
      omitLegs: ['profit', 'stop'],
    })
    const normalized = Result.getOrThrow(
      normalizeSnapshot(
        (
          await Effect.runPromise(
            Effect.gen(function* () {
              yield* TestClock.setTime(Date.parse(t1))
              const capture = yield* makeBrokerObservationCapture()
              return yield* capture(partial.read, { generation: 1, startedAt: t1 }, 15_000)
            }).pipe(Effect.provide(TestClock.layer())),
          )
        ).snapshot,
        [
          {
            intentId: entryIntent.intentId,
            clientOrderId: entryIntent.clientOrderId,
            symbol: entryIntent.symbol,
            quantityAtoms: entryIntent.quantityAtoms,
            protection,
          },
        ],
      ),
    )
    const reconciliation = exactReconciliation(
      f.reconciliation,
      t1,
      normalized.positions.positions.map((e) => e.position),
      [...siblingZeroFillOrders, ...normalized.orderEvents.map((e) => e.order)],
      normalized.protectionGroups,
    )
    const acknowledged: StoredIntent = {
      intent: {
        ...entryIntent,
        state: IntentState.Acknowledged,
        riskDecisionId: preparedEntry.riskBinding.evaluation.decision.decisionId,
      },
      decision: preparedEntry.riskBinding.evaluation.decision,
      stateVersion: 2,
      updatedAt: t0,
    }
    const ackRecords = recordsFor(acknowledged)
    const submitEvent = submitAcceptedEvent(entryIntent, partial.parent.brokerOrderId, t0)
    const cancelEvent = cancelAcceptedEvent(entryIntent, partial.parent.brokerOrderId, t1)
    const input = {
      accountId: f.cycle.identity.accountId,
      authorityGenerationHash: f.document.bindings.authorityGenerationHash,
      mutationPhase: 'ENTRY' as const,
    }
    const latestMutation = (id: string, op: MutationOperation) =>
      Effect.succeed(
        id === entryIntent.intentId
          ? op === MutationOperation.Submit
            ? submitEvent
            : cancelEvent
          : op === MutationOperation.Submit
            ? siblingSubmits.get(id)
            : undefined,
      )

    const backoff = await Effect.runPromise(
      prepareMutationIntent(
        input,
        f.prepared,
        f.riskPolicy,
        f.cycle,
        f.document,
        Effect.succeed(reconciliation),
        true,
        false,
        {
          now: Effect.succeed(utcInstantFromEpochMillis(Date.parse(t1) + 500)),
          readFacts: unexpected,
          restrictAuthority: unexpected,
        },
      ).pipe(
        withFixtureIntentStore({ read: (id) => Effect.succeed(Option.fromUndefinedOr(ackRecords.get(id))) }),
        withFixtureMutationStore({ latest: latestMutation }),
      ),
    )
    expect(backoff).toMatchObject({ _tag: 'Wait', waitReason: 'MUTATION_RECOVERY_BACKOFF' })

    const recoverCancel = await Effect.runPromise(
      prepareMutationIntent(
        input,
        f.prepared,
        f.riskPolicy,
        f.cycle,
        f.document,
        Effect.succeed(reconciliation),
        true,
        false,
        {
          now: Effect.succeed(t2),
          readFacts: unexpected,
          restrictAuthority: unexpected,
        },
      ).pipe(
        withFixtureIntentStore({ read: (id) => Effect.succeed(Option.fromUndefinedOr(ackRecords.get(id))) }),
        withFixtureMutationStore({ latest: latestMutation }),
      ),
    )
    expect(recoverCancel).toEqual({
      _tag: 'Execute',
      action: 'RECOVER_CANCEL',
      intentId: entryIntent.intentId,
      observedAt: t2,
    })

    const terminalEntry: StoredIntent = {
      ...acknowledged,
      intent: { ...acknowledged.intent, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Canceled },
      updatedAt: t2,
    }
    const existingOco: StoredIntent = {
      intent: {
        ...entryIntent,
        intentId: '9'.repeat(64),
        clientOrderId: 'existing-resized-oco',
        side: OrderSide.Sell,
        orderType: OrderType.Limit,
        quantityAtoms: quantityScale.toString(),
        limitPriceMicros: protection.profitLimitPriceMicros,
        notionalLimitMicros: protection.profitLimitPriceMicros,
        state: IntentState.Approved,
        protection: {
          _tag: 'Oco',
          stopPriceMicros: protection.stopPriceMicros,
          stopLimitPriceMicros: protection.stopLimitPriceMicros,
          profitLimitPriceMicros: protection.profitLimitPriceMicros,
          entryDecisionHash: f.document.contentHash,
        },
      },
      stateVersion: 1,
      updatedAt: t2,
    }
    const terminalRecords = recordsFor(terminalEntry)
    const flatOcoReconciliation = exactReconciliation(
      f.reconciliation,
      t2,
      normalized.positions.positions.map((e) => ({ ...e.position, observedAt: t2 })),
      siblingZeroFillOrders,
    )
    const resumeOco = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(t2))
        return yield* advancePositionProtection({
          input: {
            accountId: f.cycle.identity.accountId,
            authorityGenerationHash: f.document.bindings.authorityGenerationHash,
            reconciliationIntervalMs: 30_000,
            reconciliationPassTimeoutMs: 30_000,
            strategy: f.strategy,
          },
          cycle: f.cycle,
          document: f.document,
          protocol: f.policy.sharedProtocol,
          policy: f.riskPolicy,
          reconciliation: flatOcoReconciliation,
          capability: { _tag: 'Mutation', executionProgram: { cancelProtectionOrder: unexpected } as never },
          closeDue: false,
          closeExpiresAt: f.cycle.window.executionCloseAt,
        })
      }).pipe(
        withFixtureIntentStore({
          read: (id) => Effect.succeed(Option.fromUndefinedOr(terminalRecords.get(id))),
          protectionForCycle: () => Effect.succeed([terminalEntry, existingOco]),
          commitClosing: () => Effect.die('must not commit duplicate resized OCO after restart'),
        }),
        withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
        Effect.provideService(JevPositionStore, { read: unexpected }),
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(resumeOco).toEqual({
      _tag: 'Step',
      step: {
        _tag: 'Execute',
        action: 'SUBMIT',
        intentId: existingOco.intent.intentId,
        observedAt: t2,
        submitExpiresAt: f.cycle.window.executionCloseAt,
      },
    })
  })

  test('disappeared or contradictory held child fails closed in recovery and normalization', async () => {
    const { f, entryIntent, protection } = await setupFixture(false)
    const totalShares = Number(BigInt(entryIntent.quantityAtoms) / quantityScale)
    const t0 = f.document.createdAt
    const t1 = utcInstantFromEpochMillis(Date.parse(t0) + 1_000)

    const missingChild = makeBracketFixture({
      accountId: f.cycle.identity.accountId,
      intent: entryIntent,
      protection,
      createdAt: t0,
      observedAt: t1,
      shares: totalShares,
      filled: 1,
      status: BrokerOrderStatus.PartiallyFilled,
      dropStopLeg: true,
    })
    const missingSiblingOmitted = makeBracketFixture({
      accountId: f.cycle.identity.accountId,
      intent: entryIntent,
      protection,
      createdAt: t0,
      observedAt: t1,
      shares: totalShares,
      filled: 1,
      status: BrokerOrderStatus.PartiallyFilled,
      dropStopLeg: true,
      omitLegs: ['profit'],
    })
    const contradictoryChild = makeBracketFixture({
      accountId: f.cycle.identity.accountId,
      intent: entryIntent,
      protection,
      createdAt: t0,
      observedAt: t1,
      shares: totalShares,
      filled: 1,
      status: BrokerOrderStatus.PartiallyFilled,
      overrideProfit: { limitPriceMicros: '999999000' },
    })
    const submitEvent = submitAcceptedEvent(entryIntent, missingChild.parent.brokerOrderId, t0)
    const cancelEvent = cancelAcceptedEvent(entryIntent, missingChild.parent.brokerOrderId, t0)

    expect(
      decideRecoverySuccess(
        entryIntent,
        MutationOperation.Cancel,
        cancelEvent,
        makeReadResult(missingChild.parent, t1, 'missing-child'),
        submitEvent,
      )._tag,
    ).toBe('RecoveryUnknown')

    expect(
      decideRecoverySuccess(
        entryIntent,
        MutationOperation.Cancel,
        cancelEvent,
        makeReadResult(contradictoryChild.parent, t1, 'contradictory-child'),
        submitEvent,
      )._tag,
    ).toBe('RecoveryUnknown')

    const captureFailure = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(t1))
        const capture = yield* makeBrokerObservationCapture()
        return yield* capture(missingSiblingOmitted.read, { generation: 1, startedAt: t1 }, 15_000).pipe(Effect.flip)
      }).pipe(Effect.provide(TestClock.layer())),
    )
    expect(captureFailure.pollFailureReason).toBe(BrokerPollFailureReason.SnapshotRejected)
    expect(captureFailure.message).toBe('Partial bracket is missing one of its two dormant protection children')

    const normalizeFailure = normalizeBracketSnapshot(
      f.cycle.identity.accountId,
      t1,
      missingChild,
      entryIntent,
      protection,
    )
    expect(Result.isFailure(normalizeFailure)).toBe(true)
  })

  test('P1: settled entry with held bracket legs cancels on closeDue and reaches Ready only after fresh reconciliation', async () => {
    const { f, preparedEntry, entryIntent, protection, recordsFor } = await setupFixture(false)
    const totalShares = Number(BigInt(entryIntent.quantityAtoms) / quantityScale)
    const t0 = f.document.createdAt
    const t1 = utcInstantFromEpochMillis(Date.parse(t0) + 1_000)
    const t2 = utcInstantFromEpochMillis(Date.parse(t0) + 6_000)

    const heldFilled = makeBracketFixture({
      accountId: f.cycle.identity.accountId,
      intent: entryIntent,
      protection,
      createdAt: t0,
      observedAt: t1,
      shares: totalShares,
      filled: totalShares,
      status: BrokerOrderStatus.Filled,
      legStatuses: [BrokerOrderStatus.Held, BrokerOrderStatus.Held],
      includeFilledAt: true,
    })
    const normalizedHeld = Result.getOrThrow(
      normalizeBracketSnapshot(f.cycle.identity.accountId, t1, heldFilled, entryIntent, protection),
    )
    const reconciliation = exactReconciliation(
      f.reconciliation,
      t1,
      normalizedHeld.positions.positions.map((e) => e.position),
      normalizedHeld.orderEvents.map((e) => e.order),
      normalizedHeld.protectionGroups,
    )
    const terminalEntry: StoredIntent = {
      intent: { ...entryIntent, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Filled },
      decision: preparedEntry.riskBinding.evaluation.decision,
      stateVersion: 4,
      updatedAt: t1,
    }
    const terminalRecords = recordsFor(terminalEntry)
    const cancels: string[] = []

    const closeDueOutcome = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(t1))
        return yield* advancePositionProtection({
          input: {
            accountId: f.cycle.identity.accountId,
            authorityGenerationHash: f.document.bindings.authorityGenerationHash,
            reconciliationIntervalMs: 30_000,
            reconciliationPassTimeoutMs: 30_000,
            strategy: f.strategy,
          },
          cycle: f.cycle,
          document: f.document,
          protocol: f.policy.sharedProtocol,
          policy: f.riskPolicy,
          reconciliation,
          capability: {
            _tag: 'Mutation',
            executionProgram: {
              cancelProtectionOrder: (owner: string, brokerOrderId: string) =>
                Effect.sync(() => {
                  cancels.push(`${owner}:${brokerOrderId}`)
                  return {
                    _tag: 'Accepted',
                    phase: 'Fresh',
                    receipt: {
                      command: {
                        intentId: owner,
                        accountId: f.cycle.identity.accountId,
                        brokerOrderId,
                        requestedAt: t1,
                      },
                      requestHash: 'a'.repeat(64),
                      evidence: {
                        requestId: 'cancel-held-close-due',
                        status: 204,
                        contentHash: 'b'.repeat(64),
                        observedAt: t1,
                      },
                    },
                  } as const
                }),
            } as never,
          },
          closeDue: true,
          closeExpiresAt: f.cycle.window.executionCloseAt,
        })
      }).pipe(
        withFixtureIntentStore({
          read: (id) => Effect.succeed(Option.fromUndefinedOr(terminalRecords.get(id))),
          protectionForCycle: () => Effect.succeed([terminalEntry]),
          commitClosing: () => Effect.die('must cancel held bracket before committing any close or duplicate OCO'),
        }),
        withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
        Effect.provideService(JevPositionStore, { read: unexpected }),
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(cancels).toEqual([`${entryIntent.intentId}:${heldFilled.profit.brokerOrderId}`])
    expect(closeDueOutcome._tag).toBe('PostMutationReconciliation')

    // After fresh reconciliation confirms both held children are canceled, Ready proceeds to exact residual close.
    const canceledAfterCloseDue = makeBracketFixture({
      accountId: f.cycle.identity.accountId,
      intent: entryIntent,
      protection,
      createdAt: t0,
      observedAt: t2,
      shares: totalShares,
      filled: totalShares,
      status: BrokerOrderStatus.Filled,
      legStatuses: [BrokerOrderStatus.Canceled, BrokerOrderStatus.Canceled],
      includeFilledAt: true,
      includeCanceledAt: true,
    })
    const normalizedCanceled = Result.getOrThrow(
      normalizeBracketSnapshot(f.cycle.identity.accountId, t2, canceledAfterCloseDue, entryIntent, protection),
    )
    const freshReconciliation = exactReconciliation(
      f.reconciliation,
      t2,
      normalizedCanceled.positions.positions.map((e) => e.position),
      normalizedCanceled.orderEvents.map((e) => e.order),
      normalizedCanceled.protectionGroups,
    )
    const readyOutcome = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(t2))
        return yield* advancePositionProtection({
          input: {
            accountId: f.cycle.identity.accountId,
            authorityGenerationHash: f.document.bindings.authorityGenerationHash,
            reconciliationIntervalMs: 30_000,
            reconciliationPassTimeoutMs: 30_000,
            strategy: f.strategy,
          },
          cycle: f.cycle,
          document: f.document,
          protocol: f.policy.sharedProtocol,
          policy: f.riskPolicy,
          reconciliation: freshReconciliation,
          capability: { _tag: 'Mutation', executionProgram: { cancelProtectionOrder: unexpected } as never },
          closeDue: true,
          closeExpiresAt: f.cycle.window.executionCloseAt,
        })
      }).pipe(
        withFixtureIntentStore({
          read: (id) => Effect.succeed(Option.fromUndefinedOr(terminalRecords.get(id))),
          protectionForCycle: () => Effect.succeed([terminalEntry]),
          commitClosing: () => Effect.die('must not arm duplicate OCO on closeDue'),
        }),
        withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
        Effect.provideService(JevPositionStore, { read: unexpected }),
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(readyOutcome).toEqual({ _tag: 'Ready' })
  })

  test('P1: settled entry with held bracket legs cancels on triggered exit and never suppresses IEX stop as Armed', async () => {
    const { f, preparedEntry, entryIntent, protection, recordsFor } = await setupFixture(false)
    const totalShares = Number(BigInt(entryIntent.quantityAtoms) / quantityScale)
    const t0 = f.document.createdAt
    const t1 = utcInstantFromEpochMillis(Date.parse(t0) + 1_000)
    const t2 = utcInstantFromEpochMillis(Date.parse(t0) + 6_000)
    const target = f.document.strategyDecision
    if (target?.schemaVersion !== 'bayn.intraday-alpha-target.v2') {
      throw new Error('Expected intraday alpha target v2 fixture')
    }
    const basePlan = target.exitPolicy.plans[entryIntent.symbol]
    if (basePlan === undefined || !isIntradayAlphaExitPlan(basePlan)) {
      throw new Error('Expected intraday alpha exit plan')
    }
    const entryPriceMicros = BigInt(entryIntent.limitPriceMicros)
    const entryPrice = Number(entryPriceMicros) / 1_000_000
    const { planId: _ignoredPlanId, ...baseLevelMaterial } = basePlan.levels
    const nextLevelMaterial = {
      ...baseLevelMaterial,
      fillAnchored: {
        stopBps: 200,
        collarBps: 100,
        profitBps: 1500 as const,
        bandMultiplier: 1.4 as const,
        sessionOpen: entryPrice,
        previousClose: entryPrice,
        checkpointSwings: {},
      },
    }
    const fillAnchoredDoc: typeof f.document = {
      ...f.document,
      strategyDecision: {
        ...target,
        schemaVersion: 'bayn.intraday-alpha-target.v3',
        exitPolicy: {
          ...target.exitPolicy,
          plans: {
            ...target.exitPolicy.plans,
            [entryIntent.symbol]: {
              ...basePlan,
              levels: {
                ...nextLevelMaterial,
                planId: Result.getOrThrow(canonicalHashV1Result(nextLevelMaterial)),
              },
            },
          },
        },
      } as unknown as NonNullable<typeof f.document.strategyDecision>,
    }

    const heldFilled = makeBracketFixture({
      accountId: f.cycle.identity.accountId,
      intent: entryIntent,
      protection,
      createdAt: t0,
      observedAt: t1,
      shares: totalShares,
      filled: totalShares,
      status: BrokerOrderStatus.Filled,
      legStatuses: [BrokerOrderStatus.Held, BrokerOrderStatus.Held],
      includeFilledAt: true,
    })
    const normalizedHeld = Result.getOrThrow(
      normalizeBracketSnapshot(f.cycle.identity.accountId, t1, heldFilled, entryIntent, protection),
    )
    const reconciliation = exactReconciliation(
      f.reconciliation,
      t1,
      normalizedHeld.positions.positions.map((e) => e.position),
      normalizedHeld.orderEvents.map((e) => e.order),
      normalizedHeld.protectionGroups,
    )
    const managedPortfolio = Result.getOrThrow(
      decodeJevPortfolio({
        purpose: JevPurpose.Manage,
        brokerState: reconciliation.brokerState,
        entryDecisionHash: fillAnchoredDoc.contentHash,
        exitPolicy: (fillAnchoredDoc.strategyDecision as typeof target).exitPolicy,
        protectionIntentIds: [entryIntent.intentId],
        exitRequestedAt: t1,
        profitExitRequested: false,
        entryIntentIds: [entryIntent.intentId],
        entryFills: [
          {
            schemaVersion: 'bayn.fill.v2',
            accountId: f.cycle.identity.accountId,
            fillId: 'held-exit-entry-fill',
            brokerOrderId: heldFilled.parent.brokerOrderId,
            clientOrderId: entryIntent.clientOrderId,
            intentId: entryIntent.intentId,
            symbol: entryIntent.symbol,
            side: OrderSide.Buy,
            quantityAtoms: entryIntent.quantityAtoms,
            priceAtoms: (entryPriceMicros * 1_000n).toString(),
            feeMicros: '0',
            occurredAt: t0,
          },
        ],
        entryInventoryDebit: { quantityAtoms: '0', costBasisMicros: '0' },
        protectionDisposals: { quantityAtoms: '0', costBasisMicros: '0' },
      }),
    )
    if (managedPortfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
    const terminalEntry: StoredIntent = {
      intent: { ...entryIntent, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Filled },
      decision: preparedEntry.riskBinding.evaluation.decision,
      stateVersion: 4,
      updatedAt: t1,
    }
    const terminalRecords = recordsFor(terminalEntry)
    const cancels: Array<{ readonly owner: string; readonly brokerOrderId: string; readonly reason?: JevExitReason }> =
      []

    const exitOutcome = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(t1))
        return yield* advancePositionProtection({
          input: {
            accountId: f.cycle.identity.accountId,
            authorityGenerationHash: fillAnchoredDoc.bindings.authorityGenerationHash,
            reconciliationIntervalMs: 30_000,
            reconciliationPassTimeoutMs: 30_000,
            strategy: f.strategy,
          },
          cycle: f.cycle,
          document: fillAnchoredDoc,
          protocol: f.policy.sharedProtocol,
          policy: f.riskPolicy,
          reconciliation,
          capability: {
            _tag: 'Mutation',
            executionProgram: {
              cancelProtectionOrder: (
                owner: string,
                brokerOrderId: string,
                exitTarget?: { readonly reason: JevExitReason },
              ) =>
                Effect.sync(() => {
                  cancels.push({
                    owner,
                    brokerOrderId,
                    ...(exitTarget === undefined ? {} : { reason: exitTarget.reason }),
                  })
                  return {
                    _tag: 'Accepted',
                    phase: 'Fresh',
                    receipt: {
                      command: {
                        intentId: owner,
                        accountId: f.cycle.identity.accountId,
                        brokerOrderId,
                        requestedAt: t1,
                      },
                      requestHash: 'a'.repeat(64),
                      evidence: {
                        requestId: 'cancel-held-triggered-exit',
                        status: 204,
                        contentHash: 'b'.repeat(64),
                        observedAt: t1,
                      },
                    },
                  } as const
                }),
            } as never,
          },
          closeDue: false,
          closeExpiresAt: f.cycle.window.executionCloseAt,
        })
      }).pipe(
        withFixtureIntentStore({
          read: (id) => Effect.succeed(Option.fromUndefinedOr(terminalRecords.get(id))),
          protectionForCycle: () => Effect.succeed([terminalEntry]),
          commitClosing: () => Effect.die('must not arm duplicate OCO on triggered exit'),
        }),
        withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
        Effect.provideService(JevPositionStore, { read: () => Effect.succeed(managedPortfolio) }),
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(cancels).toEqual([
      {
        owner: entryIntent.intentId,
        brokerOrderId: heldFilled.profit.brokerOrderId,
        reason: JevExitReason.ProtectionReleased,
      },
    ])
    expect(exitOutcome._tag).toBe('PostMutationReconciliation')

    // After fresh reconciliation confirms legs are canceled, returns Ready with the exitTarget.
    const canceledAfterExit = makeBracketFixture({
      accountId: f.cycle.identity.accountId,
      intent: entryIntent,
      protection,
      createdAt: t0,
      observedAt: t2,
      shares: totalShares,
      filled: totalShares,
      status: BrokerOrderStatus.Filled,
      legStatuses: [BrokerOrderStatus.Canceled, BrokerOrderStatus.Canceled],
      includeFilledAt: true,
      includeCanceledAt: true,
    })
    const normalizedCanceled = Result.getOrThrow(
      normalizeBracketSnapshot(f.cycle.identity.accountId, t2, canceledAfterExit, entryIntent, protection),
    )
    const freshReconciliation = exactReconciliation(
      f.reconciliation,
      t2,
      normalizedCanceled.positions.positions.map((e) => e.position),
      normalizedCanceled.orderEvents.map((e) => e.order),
      normalizedCanceled.protectionGroups,
    )
    const freshPortfolio = Result.getOrThrow(
      decodeJevPortfolio({
        ...managedPortfolio,
        brokerState: freshReconciliation.brokerState,
      }),
    )
    if (freshPortfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
    const readyAfterCancel = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(t2))
        return yield* advancePositionProtection({
          input: {
            accountId: f.cycle.identity.accountId,
            authorityGenerationHash: fillAnchoredDoc.bindings.authorityGenerationHash,
            reconciliationIntervalMs: 30_000,
            reconciliationPassTimeoutMs: 30_000,
            strategy: f.strategy,
          },
          cycle: f.cycle,
          document: fillAnchoredDoc,
          protocol: f.policy.sharedProtocol,
          policy: f.riskPolicy,
          reconciliation: freshReconciliation,
          capability: { _tag: 'Mutation', executionProgram: { cancelProtectionOrder: unexpected } as never },
          closeDue: false,
          closeExpiresAt: f.cycle.window.executionCloseAt,
        })
      }).pipe(
        withFixtureIntentStore({
          read: (id) => Effect.succeed(Option.fromUndefinedOr(terminalRecords.get(id))),
          protectionForCycle: () => Effect.succeed([terminalEntry]),
          commitClosing: () => Effect.die('must not arm duplicate OCO after triggered exit cancel'),
        }),
        withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
        Effect.provideService(JevPositionStore, { read: () => Effect.succeed(freshPortfolio) }),
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(readyAfterCancel._tag).toBe('Ready')
    if (readyAfterCancel._tag === 'Ready') {
      expect(readyAfterCancel.exitTarget?.reason).toBe(JevExitReason.ProtectionReleased)
    }

    // Even a wide single-sided IEX quote must never suppress cancellation of Orphaned (held) bracket legs.
    const { plan: longPlan, target: wideIexTarget } = buildLongStopTarget((bid, stopPrice) => ({
      bidPrice: Math.min(bid, stopPrice - 0.1),
      askPrice: stopPrice + 0.15,
    }))
    expect(
      decidePositionProtection({
        plan: longPlan,
        entry: { _tag: 'Settled' },
        quantityAtoms: BigInt(longPlan.maximumQuantityAtoms),
        protection: { _tag: 'Orphaned', intentId: entryIntent.intentId, bracketOwner: true },
        exitDue: false,
        exitTarget: wideIexTarget,
        observedAt: t1,
      }),
    ).toEqual({ _tag: 'CancelProtection', intentId: entryIntent.intentId })
  })

  test('P1 + outage: held bracket cancellation during broker outage waits fail-closed and recovers to Ready', async () => {
    const { f, preparedEntry, entryIntent, protection, recordsFor } = await setupFixture(false)
    const totalShares = Number(BigInt(entryIntent.quantityAtoms) / quantityScale)
    const t0 = f.document.createdAt
    const t1 = utcInstantFromEpochMillis(Date.parse(t0) + 1_000)
    const t2 = utcInstantFromEpochMillis(Date.parse(t0) + 3_000)
    const t3 = utcInstantFromEpochMillis(Date.parse(t0) + 6_000)

    const heldFilled = makeBracketFixture({
      accountId: f.cycle.identity.accountId,
      intent: entryIntent,
      protection,
      createdAt: t0,
      observedAt: t1,
      shares: totalShares,
      filled: totalShares,
      status: BrokerOrderStatus.Filled,
      legStatuses: [BrokerOrderStatus.Held, BrokerOrderStatus.Held],
      includeFilledAt: true,
    })
    const normalizedHeld = Result.getOrThrow(
      normalizeBracketSnapshot(f.cycle.identity.accountId, t1, heldFilled, entryIntent, protection),
    )
    const reconciliation = exactReconciliation(
      f.reconciliation,
      t1,
      normalizedHeld.positions.positions.map((e) => e.position),
      normalizedHeld.orderEvents.map((e) => e.order),
      normalizedHeld.protectionGroups,
    )
    const terminalEntry: StoredIntent = {
      intent: { ...entryIntent, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Filled },
      decision: preparedEntry.riskBinding.evaluation.decision,
      stateVersion: 4,
      updatedAt: t1,
    }
    const terminalRecords = recordsFor(terminalEntry)

    const runCloseDue = (
      at: string,
      facts: ReconciliationPassResult,
      capability: Parameters<typeof advancePositionProtection>[0]['capability'],
    ) =>
      Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(at))
          return yield* advancePositionProtection({
            input: {
              accountId: f.cycle.identity.accountId,
              authorityGenerationHash: f.document.bindings.authorityGenerationHash,
              reconciliationIntervalMs: 30_000,
              reconciliationPassTimeoutMs: 30_000,
              strategy: f.strategy,
            },
            cycle: f.cycle,
            document: f.document,
            protocol: f.policy.sharedProtocol,
            policy: f.riskPolicy,
            reconciliation: facts,
            capability,
            closeDue: true,
            closeExpiresAt: f.cycle.window.executionCloseAt,
          })
        }).pipe(
          withFixtureIntentStore({
            read: (id) => Effect.succeed(Option.fromUndefinedOr(terminalRecords.get(id))),
            protectionForCycle: () => Effect.succeed([terminalEntry]),
            commitClosing: () => Effect.die('must not arm duplicate OCO during outage cancellation'),
          }),
          withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
          Effect.provideService(JevPositionStore, { read: unexpected }),
          Effect.provide(TestClock.layer()),
        ),
      )

    // 1. RecoveryOnly capability during outage -> waits without canceling.
    expect(await runCloseDue(t1, reconciliation, { _tag: 'RecoveryOnly' })).toEqual({
      _tag: 'Step',
      step: { _tag: 'Wait', observedAt: t1, waitReason: 'PROTECTION_CANCEL_PENDING' },
    })

    // 2. Ambiguous broker outage on cancelProtectionOrder -> fails closed to PROTECTION_CANCEL_PENDING.
    expect(
      await runCloseDue(t1, reconciliation, {
        _tag: 'Mutation',
        executionProgram: {
          cancelProtectionOrder: () =>
            Effect.fail(
              new BrokerMutationError({
                operation: MutationOperation.Cancel,
                failure: MutationFailure.Unknown,
                outcome: MutationOutcome.Unknown,
                message: 'simulated broker outage during held bracket cancel',
              }),
            ),
        } as never,
      }),
    ).toEqual({
      _tag: 'Step',
      step: { _tag: 'Wait', observedAt: t1, waitReason: 'PROTECTION_CANCEL_PENDING' },
    })

    // 3. Broker reports PendingCancel with durable accepted receipt -> waits for publication.
    const pendingCancelBracket = makeBracketFixture({
      accountId: f.cycle.identity.accountId,
      intent: entryIntent,
      protection,
      createdAt: t0,
      observedAt: t2,
      shares: totalShares,
      filled: totalShares,
      status: BrokerOrderStatus.Filled,
      legStatuses: [BrokerOrderStatus.PendingCancel, BrokerOrderStatus.Held],
      includeFilledAt: true,
    })
    const normalizedPendingCancel = Result.getOrThrow(
      normalizeBracketSnapshot(f.cycle.identity.accountId, t2, pendingCancelBracket, entryIntent, protection),
    )
    const pendingCancelRecon = exactReconciliation(
      f.reconciliation,
      t2,
      normalizedPendingCancel.positions.positions.map((e) => e.position),
      normalizedPendingCancel.orderEvents.map((e) => e.order),
      normalizedPendingCancel.protectionGroups,
    )
    expect(
      await runCloseDue(t2, pendingCancelRecon, {
        _tag: 'Mutation',
        executionProgram: {
          cancelProtectionOrder: (owner: string, brokerOrderId: string) =>
            Effect.succeed({
              _tag: 'Accepted',
              phase: 'Durable',
              receipt: {
                command: { intentId: owner, accountId: f.cycle.identity.accountId, brokerOrderId, requestedAt: t2 },
                requestHash: 'a'.repeat(64),
                evidence: {
                  requestId: 'durable-pending-cancel',
                  status: 204,
                  contentHash: 'b'.repeat(64),
                  observedAt: t2,
                },
              },
            } as const),
        } as never,
      }),
    ).toEqual({
      _tag: 'Step',
      step: { _tag: 'Wait', observedAt: t2, waitReason: 'PROTECTION_PUBLICATION_PENDING' },
    })

    // 4. Fresh cancel accepted -> PostMutationReconciliation -> fresh Canceled recon -> Ready.
    const freshCancelOut = await runCloseDue(t2, pendingCancelRecon, {
      _tag: 'Mutation',
      executionProgram: {
        cancelProtectionOrder: (owner: string, brokerOrderId: string) =>
          Effect.succeed({
            _tag: 'Accepted',
            phase: 'Fresh',
            receipt: {
              command: { intentId: owner, accountId: f.cycle.identity.accountId, brokerOrderId, requestedAt: t2 },
              requestHash: 'a'.repeat(64),
              evidence: {
                requestId: 'fresh-cancel-after-outage',
                status: 204,
                contentHash: 'b'.repeat(64),
                observedAt: t2,
              },
            },
          } as const),
      } as never,
    })
    expect(freshCancelOut._tag).toBe('PostMutationReconciliation')

    const canceledAfterOutage = makeBracketFixture({
      accountId: f.cycle.identity.accountId,
      intent: entryIntent,
      protection,
      createdAt: t0,
      observedAt: t3,
      shares: totalShares,
      filled: totalShares,
      status: BrokerOrderStatus.Filled,
      legStatuses: [BrokerOrderStatus.Canceled, BrokerOrderStatus.Canceled],
      includeFilledAt: true,
      includeCanceledAt: true,
    })
    const normalizedCanceled = Result.getOrThrow(
      normalizeBracketSnapshot(f.cycle.identity.accountId, t3, canceledAfterOutage, entryIntent, protection),
    )
    const canceledRecon = exactReconciliation(
      f.reconciliation,
      t3,
      normalizedCanceled.positions.positions.map((e) => e.position),
      normalizedCanceled.orderEvents.map((e) => e.order),
      normalizedCanceled.protectionGroups,
    )
    expect(
      await runCloseDue(t3, canceledRecon, {
        _tag: 'Mutation',
        executionProgram: { cancelProtectionOrder: unexpected } as never,
      }),
    ).toEqual({ _tag: 'Ready' })

    // 5. Stale broker observation (>60s) with closeDue: false never cancels or treats held legs as Armed.
    const staleNow = utcInstantFromEpochMillis(Date.parse(t1) + maxBrokerAgeMs + 1_000)
    const staleOutcome = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(staleNow))
        return yield* advancePositionProtection({
          input: {
            accountId: f.cycle.identity.accountId,
            authorityGenerationHash: f.document.bindings.authorityGenerationHash,
            reconciliationIntervalMs: 30_000,
            reconciliationPassTimeoutMs: 30_000,
            strategy: f.strategy,
          },
          cycle: f.cycle,
          document: f.document,
          protocol: f.policy.sharedProtocol,
          policy: f.riskPolicy,
          reconciliation: {
            ...reconciliation,
            brokerState: {
              ...reconciliation.brokerState,
              reconciliation: {
                ...reconciliation.brokerState.reconciliation,
                status: ReconciliationStatus.Discrepancy,
              },
            },
          },
          capability: { _tag: 'Mutation', executionProgram: { cancelProtectionOrder: unexpected } as never },
          closeDue: false,
          closeExpiresAt: f.cycle.window.executionCloseAt,
        })
      }).pipe(
        withFixtureIntentStore({
          read: (id) => Effect.succeed(Option.fromUndefinedOr(terminalRecords.get(id))),
          protectionForCycle: () => Effect.succeed([terminalEntry]),
          commitClosing: () => Effect.die('must not arm duplicate OCO on stale broker observation'),
        }),
        withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
        Effect.provideService(JevPositionStore, { read: unexpected }),
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(staleOutcome).toEqual({
      _tag: 'Step',
      step: { _tag: 'Wait', observedAt: staleNow, waitReason: 'PROTECTION_AWAITING_RECONCILIATION' },
    })
  })

  test('P2: raw bracket leg status distinguishes Held from Accepted, PendingNew, PendingCancel, PendingReplace, and missing raw group', async () => {
    const { f, preparedEntry, entryIntent, protection, recordsFor } = await setupFixture(false)
    const totalShares = Number(BigInt(entryIntent.quantityAtoms) / quantityScale)
    const t0 = f.document.createdAt
    const t1 = utcInstantFromEpochMillis(Date.parse(t0) + 1_000)
    const terminalEntry: StoredIntent = {
      intent: { ...entryIntent, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Filled },
      decision: preparedEntry.riskBinding.evaluation.decision,
      stateVersion: 4,
      updatedAt: t1,
    }
    const terminalRecords = recordsFor(terminalEntry)

    const runCase = async (params: {
      readonly profitStatus: BrokerOrderStatus
      readonly stopStatus?: BrokerOrderStatus
      readonly omitProtectionGroups?: boolean
      readonly closeDue: boolean
      readonly cancelCalls: string[]
    }) => {
      const fixture = makeBracketFixture({
        accountId: f.cycle.identity.accountId,
        intent: entryIntent,
        protection,
        createdAt: t0,
        observedAt: t1,
        shares: totalShares,
        filled: totalShares,
        status: BrokerOrderStatus.Filled,
        legStatuses: [params.profitStatus, params.stopStatus ?? BrokerOrderStatus.Held],
        includeFilledAt: true,
      })
      const normalized = Result.getOrThrow(
        normalizeBracketSnapshot(f.cycle.identity.accountId, t1, fixture, entryIntent, protection),
      )
      const normalizedProfit = normalized.orderEvents.find(
        (e) => e.order.brokerOrderId === fixture.profit.brokerOrderId,
      )
      expect(normalizedProfit?.order.status).toBe(OrderStatus.Pending)
      const reconciliation = exactReconciliation(
        f.reconciliation,
        t1,
        normalized.positions.positions.map((e) => e.position),
        normalized.orderEvents.map((e) => e.order),
        params.omitProtectionGroups === true ? undefined : normalized.protectionGroups,
      )
      const outcome = await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(t1))
          return yield* advancePositionProtection({
            input: {
              accountId: f.cycle.identity.accountId,
              authorityGenerationHash: f.document.bindings.authorityGenerationHash,
              reconciliationIntervalMs: 30_000,
              reconciliationPassTimeoutMs: 30_000,
              strategy: f.strategy,
            },
            cycle: f.cycle,
            document: f.document,
            protocol: f.policy.sharedProtocol,
            policy: f.riskPolicy,
            reconciliation,
            capability: {
              _tag: 'Mutation',
              executionProgram: {
                cancelProtectionOrder: (owner: string, brokerOrderId: string) =>
                  Effect.sync(() => {
                    params.cancelCalls.push(`${owner}:${brokerOrderId}`)
                    return {
                      _tag: 'Accepted',
                      phase: 'Fresh',
                      receipt: {
                        command: {
                          intentId: owner,
                          accountId: f.cycle.identity.accountId,
                          brokerOrderId,
                          requestedAt: t1,
                        },
                        requestHash: 'a'.repeat(64),
                        evidence: {
                          requestId: `cancel-${params.profitStatus}`,
                          status: 204,
                          contentHash: 'b'.repeat(64),
                          observedAt: t1,
                        },
                      },
                    } as const
                  }),
              } as never,
            },
            closeDue: params.closeDue,
            closeExpiresAt: f.cycle.window.executionCloseAt,
          })
        }).pipe(
          withFixtureIntentStore({
            read: (id) => Effect.succeed(Option.fromUndefinedOr(terminalRecords.get(id))),
            protectionForCycle: () => Effect.succeed([terminalEntry]),
            commitClosing: () => Effect.die('must not arm duplicate OCO'),
          }),
          withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
          Effect.provideService(JevPositionStore, { read: unexpected }),
          Effect.provide(TestClock.layer()),
        ),
      )
      return { fixture, outcome }
    }

    // Accepted (normalized Pending) with filled parent and held stop is valid active Armed coverage.
    const acceptedCancels: string[] = []
    const acceptedHold = await runCase({
      profitStatus: BrokerOrderStatus.Accepted,
      closeDue: false,
      cancelCalls: acceptedCancels,
    })
    expect(acceptedHold.outcome).toEqual({
      _tag: 'Step',
      step: { _tag: 'Wait', observedAt: t1, waitReason: 'JEV_POSITION_HELD' },
    })
    expect(acceptedCancels).toEqual([])
    const acceptedClose = await runCase({
      profitStatus: BrokerOrderStatus.Accepted,
      closeDue: true,
      cancelCalls: acceptedCancels,
    })
    expect(acceptedClose.outcome._tag).toBe('PostMutationReconciliation')
    expect(acceptedCancels).toEqual([`${entryIntent.intentId}:${acceptedClose.fixture.profit.brokerOrderId}`])

    // PendingNew, PendingReplace, and missing raw protectionGroups wait when idle and cancel when closeDue.
    for (const scenario of [
      { label: 'PendingNew', profitStatus: BrokerOrderStatus.PendingNew, omitProtectionGroups: false },
      { label: 'PendingReplace', profitStatus: BrokerOrderStatus.PendingReplace, omitProtectionGroups: false },
      { label: 'missing raw group', profitStatus: BrokerOrderStatus.Accepted, omitProtectionGroups: true },
    ] as const) {
      const cancels: string[] = []
      const idle = await runCase({
        profitStatus: scenario.profitStatus,
        omitProtectionGroups: scenario.omitProtectionGroups,
        closeDue: false,
        cancelCalls: cancels,
      })
      expect(idle.outcome).toEqual({
        _tag: 'Step',
        step: { _tag: 'Wait', observedAt: t1, waitReason: 'PROTECTION_AWAITING_RECONCILIATION' },
      })
      expect(cancels).toEqual([])
      const due = await runCase({
        profitStatus: scenario.profitStatus,
        omitProtectionGroups: scenario.omitProtectionGroups,
        closeDue: true,
        cancelCalls: cancels,
      })
      expect(due.outcome._tag).toBe('PostMutationReconciliation')
      expect(cancels).toEqual([`${entryIntent.intentId}:${due.fixture.profit.brokerOrderId}`])
    }

    // PendingCancel reports PROTECTION_CANCEL_PENDING when idle and routes through cancelProtectionOrder when closeDue.
    const pendingCancelCalls: string[] = []
    const pendingCancelIdle = await runCase({
      profitStatus: BrokerOrderStatus.PendingCancel,
      closeDue: false,
      cancelCalls: pendingCancelCalls,
    })
    expect(pendingCancelIdle.outcome).toEqual({
      _tag: 'Step',
      step: { _tag: 'Wait', observedAt: t1, waitReason: 'PROTECTION_CANCEL_PENDING' },
    })
    expect(pendingCancelCalls).toEqual([])
    const pendingCancelDue = await runCase({
      profitStatus: BrokerOrderStatus.PendingCancel,
      closeDue: true,
      cancelCalls: pendingCancelCalls,
    })
    expect(pendingCancelDue.outcome._tag).toBe('PostMutationReconciliation')
    expect(pendingCancelCalls).toEqual([`${entryIntent.intentId}:${pendingCancelDue.fixture.profit.brokerOrderId}`])
  })
})

describe('pure intraday Jev v7 partial-fill protection re-arm', () => {
  const buildJevV7Fixture = async (params: {
    readonly symbol: 'INTC' | 'NFLX'
    readonly short: boolean
    readonly totalShares: number
    readonly partialShares: bigint
  }) => {
    const { symbol, short, totalShares, partialShares } = params
    const accountId = short ? 'jev-v7-intc-short-acct' : 'jev-v7-nflx-long-acct'
    const entryAt = '2026-09-04T14:30:32.000Z'
    const baseAt = utcInstantFromEpochMillis(Date.parse(entryAt) + 11_000)
    const native = nativeJevFixture(JevPurpose.Manage, entryAt, accountId)
    const shortOpening = short ? Result.getOrThrow(shortNativeEntryFixture(accountId)) : undefined
    const basePlan = short
      ? shortOpening?.decision.exitPolicy.plans['AAPL']
      : native.portfolio.purpose === JevPurpose.Manage
        ? native.portfolio.exitPolicy.plans['AAPL']
        : undefined
    if (basePlan === undefined) throw new Error('Expected base Jev exit plan')
    const maxQtyAtoms = (BigInt(totalShares) * quantityScale).toString()
    const plan = {
      ...basePlan,
      maximumQuantityAtoms: maxQtyAtoms,
      levels: { ...basePlan.levels, symbol },
    }
    const entryPriceMicros = short
      ? (plan.levels as { readonly minimumEntryPriceMicros: string }).minimumEntryPriceMicros
      : (plan.levels as { readonly maximumEntryPriceMicros: string }).maximumEntryPriceMicros
    const entryNotionalMicros = (BigInt(totalShares) * BigInt(entryPriceMicros)).toString()
    const basePolicy = Result.getOrThrow(makeExecutionRiskPolicy(accountId, native.protocol.universe))
    const policy: Policy = {
      ...basePolicy,
      maxOrderNotionalMicros: '250000000000',
      maxSymbolExposureMicros: '250000000000',
      maxGrossExposureMicros: '250000000000',
      maxNetExposureMicros: '250000000000',
      ...(basePolicy.maxDailyTradedNotionalMicros === null
        ? { maxDailyTradedNotionalMicros: null }
        : { maxDailyTradedNotionalMicros: '500000000000' }),
    } as Policy
    const policyHash = Result.getOrThrow(canonicalHashV1Result(policy))
    const generationHash = native.draft.identity.qualificationRunId
    const executionPolicy = Result.getOrThrow(makeCycleExecutionPolicyFromModel(native.protocol.executionModel))
    const entryDecisionHash = Result.getOrThrow(
      canonicalHashV1Result({ symbol, short, totalShares, partialShares: partialShares.toString() }),
    )
    const cycle: AutonomousCycle = Schema.decodeUnknownSync(AutonomousCycleSchema)({
      ...native.draft,
      identity: { ...native.draft.identity, accountId, executionPolicy },
      window: {
        ...native.draft.window,
        executionCloseAt: '2026-09-04T20:00:00.000Z',
      },
      bindings: {
        snapshotId: native.snapshot.manifest.snapshotId,
        decisionHash: entryDecisionHash,
      },
      state: CycleState.Active,
      stateVersion: 1,
      createdAt: entryAt,
      updatedAt: baseAt,
    })
    const makeRecon = (observedAt: string, positions: readonly Position[], orders: readonly Order[]) => {
      const account = {
        ...native.portfolio.brokerState.account,
        accountId,
        cashMicros: '500000000000',
        equityMicros: '500000000000',
        buyingPowerMicros: '500000000000',
        observedAt,
      }
      const accountingHash = 'e'.repeat(64)
      const sortedOrders = orders.toSorted((a, b) => a.brokerOrderId.localeCompare(b.brokerOrderId))
      const stateHash = Result.getOrThrow(
        reconciledStateHash({
          account,
          positions,
          positionsObservedAt: observedAt,
          orders: sortedOrders,
          ordersObservedAt: observedAt,
          accountingHash,
        }),
      )
      const reconciliation = {
        schemaVersion: 'bayn.paper-reconciliation.v1' as const,
        reconciliationId: Result.getOrThrow(canonicalHashV1Result({ observedAt, stateHash })),
        accountId,
        expectedHash: stateHash,
        observedHash: stateHash,
        contentHash: Result.getOrThrow(canonicalHashV1Result({ stateHash, observedAt })),
        status: ReconciliationStatus.Exact,
        discrepancies: [],
        reconciledAt: observedAt,
      }
      return {
        report: {
          schemaVersion: 'bayn.paper-reconciliation-report.v1' as const,
          reconciliation,
          metrics: { accountingExact: true, orderCount: sortedOrders.length, fillCount: 0, discrepancyCount: 0 },
        },
        brokerState: {
          account,
          positions,
          positionsObservedAt: observedAt,
          orders: sortedOrders,
          ordersObservedAt: observedAt,
          reconciliation,
          accountingHash,
          unknownOrderCount: 0,
        },
        riskContext: {
          tradingDate: cycle.identity.executionSessionDate,
          unknownMutationCount: 0,
          dailyTradedNotionalMicros: '0',
          dayStartEquityMicros: '500000000000',
          peakEquityMicros: '500000000000',
          authority: {
            schemaVersion: 'bayn.paper-authority.v1' as const,
            generationHash,
            maximum: Authority.Execution,
            effective: Authority.Execution,
            kill: KillState.Clear,
            version: 1,
            updatedAt: observedAt,
          },
          authorityObservedAt: observedAt,
        },
      } as unknown as ReconciliationPassResult
    }
    const baseRecon = makeRecon(entryAt, [], [])
    const executionSession = Result.getOrThrow(
      bindCycleExecutionSession({
        cycle,
        executionSessionDate: cycle.identity.executionSessionDate,
        calendar: native.snapshot.manifest.calendar,
        executionModel: native.protocol.executionModel,
        planningBrokerState: {
          observedAt: entryAt,
          contentHash: baseRecon.brokerState.reconciliation.contentHash,
        },
      }),
    )
    const entryProtection = short
      ? ({
          _tag: 'EquityShortBracket',
          stopPriceMicros: plan.levels.stopPriceMicros,
          stopLimitPriceMicros: plan.levels.stopLimitPriceMicros,
          profitLimitPriceMicros: plan.levels.profitLimitPriceMicros,
        } as const)
      : ({
          _tag: 'Bracket',
          stopPriceMicros: plan.levels.stopPriceMicros,
          stopLimitPriceMicros: plan.levels.stopLimitPriceMicros,
          profitLimitPriceMicros: plan.levels.profitLimitPriceMicros,
        } as const)
    const entryIntent = await Effect.runPromise(
      planExecutionIntent(
        {
          schemaVersion: 'bayn.intent-plan.v3',
          strategyName: 'jev',
          cycleId: cycle.identity.cycleId,
          decisionHash: cycle.bindings.decisionHash!,
          policyHash,
          accountId,
          symbol,
          side: short ? OrderSide.Sell : OrderSide.Buy,
          orderType: OrderType.Limit,
          timeInForce: TimeInForce.Day,
          quantityAtoms: maxQtyAtoms,
          limitPriceMicros: entryPriceMicros,
          notionalLimitMicros: entryNotionalMicros,
          protection: entryProtection,
          createdAt: entryAt,
        },
        { authority: baseRecon.riskContext.authority! },
      ),
    )
    const exitPolicy = {
      ...(native.portfolio.purpose === JevPurpose.Manage ? native.portfolio.exitPolicy : {}),
      plans: { [symbol]: plan },
    }
    const { unknownOrderCount: _u, ...baseRiskState } = baseRecon.brokerState
    const document = {
      contentHash: entryDecisionHash,
      createdAt: entryAt,
      submissionCutoffAt: utcInstantFromEpochMillis(Date.parse(entryAt) + 10_000),
      orderedIntentIds: [entryIntent.intentId],
      bindings: {
        cycleId: cycle.identity.cycleId,
        qualificationRunId: cycle.identity.qualificationRunId,
        accountId,
        strategyProtocolHash: cycle.identity.strategyProtocolHash,
        authorityGenerationHash: generationHash,
        strategyDecisionHash: cycle.bindings.decisionHash!,
        policyHash,
        snapshotId: native.snapshot.manifest.snapshotId,
      },
      executionSession,
      targetPlan: {
        intentTargets: [{ symbol, side: entryIntent.side, quantityAtoms: entryIntent.quantityAtoms }],
      },
      strategyDecision: {
        schemaVersion: 'bayn.jev-entry-target.v7',
        exitPolicy,
      },
      deltaRisk: [
        {
          facts: {
            state: {
              schemaVersion: legacyRiskStateSchemaVersion,
              ...baseRiskState,
              executionSession,
            },
          },
        },
      ],
    } as unknown as ExecutionDecisionDocument
    const signedPartialAtoms = short ? -partialShares : partialShares
    const absPartialValueMicros = (partialShares * BigInt(entryPriceMicros)) / quantityScale
    const signedPartialValueMicros = short ? -absPartialValueMicros : absPartialValueMicros
    const makePosition = (observedAt: string): Position => ({
      schemaVersion: 'bayn.position.v2',
      accountId,
      symbol,
      quantityAtoms: signedPartialAtoms.toString(),
      averageEntryPriceMicros: entryPriceMicros,
      costBasisMicros: signedPartialValueMicros.toString(),
      marketPriceMicros: entryPriceMicros,
      marketValueMicros: signedPartialValueMicros.toString(),
      unrealizedPnlMicros: '0',
      observedAt,
    })
    const makeEntryOrder = (observedAt: string, status: OrderStatus, filledAtoms: bigint): Order => ({
      schemaVersion: 'bayn.order.v3',
      accountId,
      brokerOrderId: `${symbol.toLowerCase()}-entry-parent`,
      clientOrderId: entryIntent.clientOrderId,
      intentId: entryIntent.intentId,
      symbol,
      side: entryIntent.side,
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.Day,
      quantityAtoms: entryIntent.quantityAtoms,
      filledQuantityAtoms: filledAtoms.toString(),
      limitPriceMicros: entryPriceMicros,
      status,
      observedAt,
    })
    const makePortfolio = (recon: ReconciliationPassResult, qty: bigint) => {
      const absQty = qty < 0n ? -qty : qty
      const decoded = Result.getOrThrow(
        decodeJevPortfolio({
          purpose: JevPurpose.Manage,
          brokerState: recon.brokerState,
          entryDecisionHash,
          exitPolicy,
          protectionIntentIds: [],
          exitRequestedAt: null,
          profitExitRequested: false,
          entryIntentIds: [entryIntent.intentId],
          entryFills: [
            {
              schemaVersion: 'bayn.fill.v2',
              accountId,
              fillId: `${symbol.toLowerCase()}-partial-fill`,
              brokerOrderId: `${symbol.toLowerCase()}-entry-parent`,
              clientOrderId: entryIntent.clientOrderId,
              intentId: entryIntent.intentId,
              symbol,
              side: entryIntent.side,
              quantityAtoms: absQty.toString(),
              priceAtoms: (BigInt(entryPriceMicros) * 1_000n).toString(),
              feeMicros: '0',
              occurredAt: entryAt,
            },
          ],
          entryInventoryDebit: { quantityAtoms: '0', costBasisMicros: '0' },
          protectionDisposals: { quantityAtoms: '0', costBasisMicros: '0' },
        }),
      )
      if (decoded.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
      return decoded
    }
    const makeMarketData = (bidPrice: number, askPrice: number): IntradayMarketDataService => ({
      check: Effect.void,
      verifyReference: () => Effect.die(new Error('unexpected verifyReference')),
      loadSnapshot: (query) =>
        Effect.sync(() => {
          const raw = makeIntradayMomentumTestSnapshot(
            native.protocol,
            { ...query, archiveWatermarks: [] },
            { [symbol]: 0 },
          )
          return streamingFixtureFromRaw(
            {
              ...raw,
              quotes: raw.quotes.map((quote) => ({
                ...quote,
                feed: 'iex' as const,
                bidPrice,
                askPrice,
                bidSize: 500,
                askSize: 500,
                eventAt: baseAt,
                ingestedAt: baseAt,
              })),
            },
            query,
          ).snapshot
        }),
    })
    const entryMid = Number(entryPriceMicros) / 1_000_000
    const stopNum = Number(plan.levels.stopPriceMicros) / 1_000_000
    const targetNum = Number(plan.levels.profitLimitPriceMicros) / 1_000_000
    const entryDecision = {
      decisionId: '1'.repeat(64),
      intentId: entryIntent.intentId,
      outcome: 'APPROVED' as const,
      reasonCodes: [],
      evaluatedAt: entryAt,
      expiresAt: utcInstantFromEpochMillis(Date.parse(entryAt) + 10_000),
      policyHash,
      inputHash: '2'.repeat(64),
      metrics: {
        orderNotionalMicros: entryNotionalMicros,
        postTradeSymbolExposureMicros: entryNotionalMicros,
        postTradeGrossExposureMicros: entryNotionalMicros,
        postTradeNetExposureMicros: short ? `-${entryNotionalMicros}` : entryNotionalMicros,
        postTradeDailyTradedNotionalMicros: entryNotionalMicros,
        dailyLossMicros: '0',
        drawdownMicros: '0',
        openOrderCount: 0,
        intentAgeMs: 0,
        brokerStateAgeMs: 0,
        marketDataAgeMs: 0,
        adverseSlippageBps: 0,
      },
      contentHash: '3'.repeat(64),
      schemaVersion: 'bayn.risk-decision.v2' as const,
    }
    return {
      accountId,
      generationHash,
      entryAt,
      baseAt,
      native,
      policy,
      cycle,
      document,
      plan,
      entryIntent,
      entryDecision,
      entryMid,
      stopNum,
      targetNum,
      makeRecon,
      makePosition,
      makeEntryOrder,
      makePortfolio,
      makeMarketData,
    }
  }

  test.each([
    { label: 'INTC short partial fill (297 sh)', symbol: 'INTC' as const, short: true, total: 500, partial: 297n },
    { label: 'NFLX long partial fill (277 sh)', symbol: 'NFLX' as const, short: false, total: 500, partial: 277n },
  ])(
    '$label: cancels parent on filledQuantityAtoms > 0 before position lag and immediately arms exact-qty OCO',
    async ({ symbol, short, total, partial }) => {
      const fx = await buildJevV7Fixture({
        symbol,
        short,
        totalShares: total,
        partialShares: partial * quantityScale,
      })
      const partialAtoms = partial * quantityScale

      // 1. Real prepareMutationIntent emits CANCEL on filledQuantityAtoms > 0 BEFORE position propagates (positions: []).
      const lagFixture = await setupFixture(short)
      const lagIntent = lagFixture.entryIntent
      const lagSubmit = submitAcceptedEvent(
        lagIntent,
        '11111111-1111-4111-8111-111111111111',
        lagFixture.f.document.createdAt,
      )
      const lagAck: StoredIntent = {
        intent: {
          ...lagIntent,
          state: IntentState.Acknowledged,
          riskDecisionId: lagFixture.preparedEntry.riskBinding.evaluation.decision.decisionId,
        },
        decision: lagFixture.preparedEntry.riskBinding.evaluation.decision,
        stateVersion: 2,
        updatedAt: lagFixture.f.document.createdAt,
      }
      const lagRecords = lagFixture.recordsFor(lagAck)
      const lagAt = utcInstantFromEpochMillis(Date.parse(lagFixture.f.document.createdAt) + 1_000)
      const lagOrder: Order = {
        schemaVersion: 'bayn.order.v3',
        accountId: lagFixture.f.cycle.identity.accountId,
        brokerOrderId: '11111111-1111-4111-8111-111111111111',
        clientOrderId: lagIntent.clientOrderId,
        intentId: lagIntent.intentId,
        symbol: lagIntent.symbol,
        side: lagIntent.side,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: lagIntent.quantityAtoms,
        filledQuantityAtoms: quantityScale.toString(),
        limitPriceMicros: lagIntent.limitPriceMicros,
        status: OrderStatus.PartiallyFilled,
        observedAt: lagAt,
      }
      // Positions intentionally EMPTY to prove filledQuantityAtoms > 0 triggers immediate CANCEL before position lag.
      const lagRecon = exactReconciliation(
        lagFixture.f.reconciliation,
        lagAt,
        [],
        [...lagFixture.siblingZeroFillOrders, lagOrder],
      )
      const cancelStep = await Effect.runPromise(
        prepareMutationIntent(
          {
            accountId: lagFixture.f.cycle.identity.accountId,
            authorityGenerationHash: lagFixture.f.document.bindings.authorityGenerationHash,
            mutationPhase: 'ENTRY',
          },
          lagFixture.f.prepared,
          lagFixture.f.riskPolicy,
          lagFixture.f.cycle,
          lagFixture.f.document,
          Effect.succeed(lagRecon),
          true,
          false,
          {
            now: Effect.succeed(lagAt),
            readFacts: () =>
              Effect.succeed({
                snapshot: {
                  contentHash: lagFixture.f.document.bindings.snapshotContentHash,
                  finalizedAt: lagFixture.f.document.bindings.snapshotFinalizedAt,
                },
                reconciliation: lagRecon,
                authority: lagRecon.riskContext.authority!,
                evaluatedAt: lagAt,
              }),
            restrictAuthority: () => Effect.die('unexpected authority restriction'),
          },
        ).pipe(
          withFixtureIntentStore({ read: (id) => Effect.succeed(Option.fromUndefinedOr(lagRecords.get(id))) }),
          withFixtureMutationStore({
            latest: (id, op) =>
              Effect.succeed(
                op === MutationOperation.Submit
                  ? id === lagIntent.intentId
                    ? lagSubmit
                    : lagFixture.siblingSubmits.get(id)
                  : undefined,
              ),
          }),
        ),
      )
      expect(cancelStep).toEqual({
        _tag: 'Execute',
        action: 'CANCEL',
        intentId: lagIntent.intentId,
        observedAt: lagAt,
      })

      // 2. After parent & bracket legs cancel with final partial fill, pure intraday Jev v7 arms exact-qty OCO.
      const ackEntry: StoredIntent = {
        intent: { ...fx.entryIntent, state: IntentState.Acknowledged, riskDecisionId: fx.entryDecision.decisionId },
        decision: fx.entryDecision as never,
        stateVersion: 2,
        updatedAt: fx.entryAt,
      }
      const terminalEntry: StoredIntent = {
        ...ackEntry,
        intent: { ...ackEntry.intent, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Canceled },
        stateVersion: 4,
        updatedAt: fx.baseAt,
      }
      const canceledOrder = fx.makeEntryOrder(fx.baseAt, OrderStatus.Canceled, partialAtoms)
      const disposition = decideExecutionIntentTerminalDisposition({
        phase: 'ENTRY',
        intent: terminalEntry.intent,
        acceptedBrokerOrderId: canceledOrder.brokerOrderId,
        orders: [canceledOrder],
      })
      expect(disposition).toBe('PARTIAL_FILL_LIMIT')
      const postCancelRecon = fx.makeRecon(fx.baseAt, [fx.makePosition(fx.baseAt)], [canceledOrder])
      const portfolio = fx.makePortfolio(postCancelRecon, partialAtoms)
      let committed: Intent | undefined
      const armResult = await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(fx.baseAt))
          return yield* advancePositionProtection({
            input: {
              accountId: fx.accountId,
              authorityGenerationHash: fx.generationHash,
              reconciliationIntervalMs: 30_000,
              reconciliationPassTimeoutMs: 30_000,
              strategy: fixtureRuntime,
              intradayMarketData: fx.makeMarketData(fx.entryMid - 0.01, fx.entryMid + 0.01),
            },
            cycle: fx.cycle,
            document: fx.document,
            protocol: fx.native.protocol,
            policy: fx.policy,
            reconciliation: postCancelRecon,
            capability: { _tag: 'Mutation', executionProgram: { cancelProtectionOrder: unexpected } as never },
            closeDue: false,
            closeExpiresAt: fx.cycle.window.executionCloseAt,
            minimumProtectionQuantityAtoms: quantityScale,
            fractionalProtectionSupported: false,
          })
        }).pipe(
          withFixtureIntentStore({
            read: () => Effect.succeed(Option.some(terminalEntry)),
            protectionForCycle: () => Effect.succeed([terminalEntry]),
            commitClosing: (planned, risk) =>
              Effect.sync(() => {
                committed = planned
                return {
                  record: {
                    intent: { ...planned, state: IntentState.Approved, riskDecisionId: risk.decisionId },
                    decision: risk,
                    stateVersion: 1,
                    updatedAt: fx.baseAt,
                  },
                  deduplicated: false,
                }
              }),
          }),
          withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
          Effect.provideService(JevPositionStore, { read: () => Effect.succeed(portfolio) }),
          Effect.provide(TestClock.layer()),
        ),
      )
      expect(committed).toBeDefined()
      if (committed === undefined) throw new Error('expected committed OCO')
      expect(committed.symbol).toBe(symbol)
      expect(committed.quantityAtoms).toBe(partialAtoms.toString())
      expect(committed.side).toBe(short ? OrderSide.Buy : OrderSide.Sell)
      expect(committed.protection).toMatchObject({
        _tag: short ? 'EquityShortOco' : 'Oco',
        stopPriceMicros: fx.plan.levels.stopPriceMicros,
        stopLimitPriceMicros: fx.plan.levels.stopLimitPriceMicros,
        profitLimitPriceMicros: fx.plan.levels.profitLimitPriceMicros,
      })
      expect(armResult).toEqual({
        _tag: 'Step',
        step: {
          _tag: 'Execute',
          action: 'SUBMIT',
          intentId: committed.intentId,
          observedAt: fx.baseAt,
          submitExpiresAt: fx.cycle.window.executionCloseAt,
        },
      })
    },
  )

  test('duplicate-OCO idempotency: Acknowledged OCO missing from orders waits then recovers without duplicate commit', async () => {
    const fx = await buildJevV7Fixture({
      symbol: 'INTC',
      short: true,
      totalShares: 500,
      partialShares: 297n * quantityScale,
    })
    const partialAtoms = 297n * quantityScale
    const terminalEntry: StoredIntent = {
      intent: { ...fx.entryIntent, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Canceled },
      decision: fx.entryDecision as never,
      stateVersion: 4,
      updatedAt: fx.baseAt,
    }
    const existingOco: StoredIntent = {
      intent: {
        ...fx.entryIntent,
        intentId: '9'.repeat(64),
        clientOrderId: 'intc-ack-oco',
        side: OrderSide.Buy,
        orderType: OrderType.Limit,
        quantityAtoms: partialAtoms.toString(),
        limitPriceMicros: fx.plan.levels.profitLimitPriceMicros,
        notionalLimitMicros: (
          (partialAtoms * BigInt(fx.plan.levels.profitLimitPriceMicros)) /
          quantityScale
        ).toString(),
        state: IntentState.Acknowledged,
        protection: {
          _tag: 'EquityShortOco',
          stopPriceMicros: fx.plan.levels.stopPriceMicros,
          stopLimitPriceMicros: fx.plan.levels.stopLimitPriceMicros,
          profitLimitPriceMicros: fx.plan.levels.profitLimitPriceMicros,
          entryDecisionHash: fx.document.contentHash,
        },
      },
      stateVersion: 2,
      updatedAt: fx.baseAt,
    }
    const submitEvent: MutationEvent = {
      ...submitAcceptedEvent(existingOco.intent, 'intc-oco-broker-id', fx.baseAt),
      consistencyDelayMs: 5_000,
    }
    const postCancelRecon = fx.makeRecon(
      fx.baseAt,
      [fx.makePosition(fx.baseAt)],
      [fx.makeEntryOrder(fx.baseAt, OrderStatus.Canceled, partialAtoms)],
    )
    const portfolio = fx.makePortfolio(postCancelRecon, partialAtoms)
    const runAt = async (at: string) =>
      Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(at))
          return yield* advancePositionProtection({
            input: {
              accountId: fx.accountId,
              authorityGenerationHash: fx.generationHash,
              reconciliationIntervalMs: 30_000,
              reconciliationPassTimeoutMs: 30_000,
              strategy: fixtureRuntime,
              intradayMarketData: fx.makeMarketData(fx.entryMid - 0.01, fx.entryMid + 0.01),
            },
            cycle: fx.cycle,
            document: fx.document,
            protocol: fx.native.protocol,
            policy: fx.policy,
            reconciliation: postCancelRecon,
            capability: { _tag: 'Mutation', executionProgram: { cancelProtectionOrder: unexpected } as never },
            closeDue: false,
            closeExpiresAt: fx.cycle.window.executionCloseAt,
          })
        }).pipe(
          withFixtureIntentStore({
            read: () => Effect.succeed(Option.some(terminalEntry)),
            protectionForCycle: () => Effect.succeed([terminalEntry, existingOco]),
            commitClosing: () => Effect.die('must not commit duplicate OCO'),
          }),
          withFixtureMutationStore({
            latest: (id, op) =>
              Effect.succeed(
                id === existingOco.intent.intentId && op === MutationOperation.Submit ? submitEvent : undefined,
              ),
          }),
          Effect.provideService(JevPositionStore, { read: () => Effect.succeed(portfolio) }),
          Effect.provide(TestClock.layer()),
        ),
      )

    expect(await runAt(utcInstantFromEpochMillis(Date.parse(fx.baseAt) + 1_000))).toEqual({
      _tag: 'Step',
      step: {
        _tag: 'Wait',
        observedAt: utcInstantFromEpochMillis(Date.parse(fx.baseAt) + 1_000),
        waitReason: 'PROTECTION_AWAITING_RECONCILIATION',
      },
    })
    expect(await runAt(utcInstantFromEpochMillis(Date.parse(fx.baseAt) + 5_000))).toEqual({
      _tag: 'Step',
      step: {
        _tag: 'Execute',
        action: 'RECOVER_SUBMIT',
        intentId: existingOco.intent.intentId,
        observedAt: utcInstantFromEpochMillis(Date.parse(fx.baseAt) + 5_000),
      },
    })
  })

  test('expired Approved OCO is skipped for fresh re-arm, and closeDue skips unsubmitted Approved OCO', async () => {
    const fx = await buildJevV7Fixture({
      symbol: 'NFLX',
      short: false,
      totalShares: 500,
      partialShares: 277n * quantityScale,
    })
    const partialAtoms = 277n * quantityScale
    const terminalEntry: StoredIntent = {
      intent: { ...fx.entryIntent, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Canceled },
      decision: fx.entryDecision as never,
      stateVersion: 4,
      updatedAt: fx.baseAt,
    }
    const expiredApprovedOco: StoredIntent = {
      intent: {
        ...fx.entryIntent,
        intentId: '8'.repeat(64),
        clientOrderId: 'nflx-expired-approved-oco',
        side: OrderSide.Sell,
        orderType: OrderType.Limit,
        quantityAtoms: partialAtoms.toString(),
        limitPriceMicros: fx.plan.levels.profitLimitPriceMicros,
        notionalLimitMicros: (
          (partialAtoms * BigInt(fx.plan.levels.profitLimitPriceMicros)) /
          quantityScale
        ).toString(),
        state: IntentState.Approved,
        protection: {
          _tag: 'Oco',
          stopPriceMicros: fx.plan.levels.stopPriceMicros,
          stopLimitPriceMicros: fx.plan.levels.stopLimitPriceMicros,
          profitLimitPriceMicros: fx.plan.levels.profitLimitPriceMicros,
          entryDecisionHash: fx.document.contentHash,
        },
      },
      decision: { ...fx.entryDecision, expiresAt: fx.baseAt } as never,
      stateVersion: 1,
      updatedAt: fx.entryAt,
    }
    const postCancelRecon = fx.makeRecon(
      fx.baseAt,
      [fx.makePosition(fx.baseAt)],
      [fx.makeEntryOrder(fx.baseAt, OrderStatus.Canceled, partialAtoms)],
    )
    const portfolio = fx.makePortfolio(postCancelRecon, partialAtoms)
    let committed: Intent | undefined
    const rearmed = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(fx.baseAt))
        return yield* advancePositionProtection({
          input: {
            accountId: fx.accountId,
            authorityGenerationHash: fx.generationHash,
            reconciliationIntervalMs: 30_000,
            reconciliationPassTimeoutMs: 30_000,
            strategy: fixtureRuntime,
            intradayMarketData: fx.makeMarketData(fx.entryMid - 0.01, fx.entryMid + 0.01),
          },
          cycle: fx.cycle,
          document: fx.document,
          protocol: fx.native.protocol,
          policy: fx.policy,
          reconciliation: postCancelRecon,
          capability: { _tag: 'Mutation', executionProgram: { cancelProtectionOrder: unexpected } as never },
          closeDue: false,
          closeExpiresAt: fx.cycle.window.executionCloseAt,
        })
      }).pipe(
        withFixtureIntentStore({
          read: () => Effect.succeed(Option.some(terminalEntry)),
          protectionForCycle: () => Effect.succeed([terminalEntry, expiredApprovedOco]),
          commitClosing: (planned, risk) =>
            Effect.sync(() => {
              committed = planned
              return {
                record: {
                  intent: { ...planned, state: IntentState.Approved, riskDecisionId: risk.decisionId },
                  decision: risk,
                  stateVersion: 1,
                  updatedAt: fx.baseAt,
                },
                deduplicated: false,
              }
            }),
        }),
        withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
        Effect.provideService(JevPositionStore, { read: () => Effect.succeed(portfolio) }),
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(committed?.intentId).toBeDefined()
    expect(committed?.intentId).not.toBe(expiredApprovedOco.intent.intentId)
    expect(rearmed._tag).toBe('Step')

    const freshApprovedOco: StoredIntent = {
      ...expiredApprovedOco,
      decision: {
        ...fx.entryDecision,
        expiresAt: utcInstantFromEpochMillis(Date.parse(fx.baseAt) + 60_000),
      } as never,
    }
    const closeDueResult = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(fx.baseAt))
        return yield* advancePositionProtection({
          input: {
            accountId: fx.accountId,
            authorityGenerationHash: fx.generationHash,
            reconciliationIntervalMs: 30_000,
            reconciliationPassTimeoutMs: 30_000,
            strategy: fixtureRuntime,
          },
          cycle: fx.cycle,
          document: fx.document,
          protocol: fx.native.protocol,
          policy: fx.policy,
          reconciliation: postCancelRecon,
          capability: { _tag: 'Mutation', executionProgram: { cancelProtectionOrder: unexpected } as never },
          closeDue: true,
          closeExpiresAt: fx.cycle.window.executionCloseAt,
        })
      }).pipe(
        withFixtureIntentStore({
          read: () => Effect.succeed(Option.some(terminalEntry)),
          protectionForCycle: () => Effect.succeed([terminalEntry, freshApprovedOco]),
        }),
        withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
        Effect.provideService(JevPositionStore, { read: unexpected }),
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(closeDueResult).toEqual({ _tag: 'Ready' })
  })

  test.each([
    { label: 'INTC short stop breached', symbol: 'INTC' as const, short: true, breach: 'stop' as const },
    { label: 'INTC short target breached', symbol: 'INTC' as const, short: true, breach: 'target' as const },
    { label: 'NFLX long stop breached', symbol: 'NFLX' as const, short: false, breach: 'stop' as const },
    { label: 'NFLX long target breached', symbol: 'NFLX' as const, short: false, breach: 'target' as const },
  ])('$label: fails closed to Ready exitTarget with zero OCO commit', async ({ symbol, short, breach }) => {
    const partialShares = (short ? 297n : 277n) * quantityScale
    const fx = await buildJevV7Fixture({ symbol, short, totalShares: 500, partialShares })
    const terminalEntry: StoredIntent = {
      intent: { ...fx.entryIntent, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Canceled },
      decision: fx.entryDecision as never,
      stateVersion: 4,
      updatedAt: fx.baseAt,
    }
    const postCancelRecon = fx.makeRecon(
      fx.baseAt,
      [fx.makePosition(fx.baseAt)],
      [fx.makeEntryOrder(fx.baseAt, OrderStatus.Canceled, partialShares)],
    )
    const portfolio = fx.makePortfolio(postCancelRecon, partialShares)
    const breachedPrice =
      breach === 'stop'
        ? short
          ? fx.stopNum + 0.5
          : fx.stopNum - 0.5
        : short
          ? fx.targetNum - 0.5
          : fx.targetNum + 0.5
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(fx.baseAt))
        return yield* advancePositionProtection({
          input: {
            accountId: fx.accountId,
            authorityGenerationHash: fx.generationHash,
            reconciliationIntervalMs: 30_000,
            reconciliationPassTimeoutMs: 30_000,
            strategy: fixtureRuntime,
            intradayMarketData: fx.makeMarketData(breachedPrice - 0.01, breachedPrice + 0.01),
          },
          cycle: fx.cycle,
          document: fx.document,
          protocol: fx.native.protocol,
          policy: fx.policy,
          reconciliation: postCancelRecon,
          capability: { _tag: 'Mutation', executionProgram: { cancelProtectionOrder: unexpected } as never },
          closeDue: false,
          closeExpiresAt: fx.cycle.window.executionCloseAt,
          minimumProtectionQuantityAtoms: quantityScale,
          fractionalProtectionSupported: false,
        })
      }).pipe(
        withFixtureIntentStore({
          read: () => Effect.succeed(Option.some(terminalEntry)),
          protectionForCycle: () => Effect.succeed([terminalEntry]),
          commitClosing: () => Effect.die('must not arm OCO after breach-on-partial'),
        }),
        withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
        Effect.provideService(JevPositionStore, { read: () => Effect.succeed(portfolio) }),
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(result._tag).toBe('Ready')
    if (result._tag === 'Ready') {
      expect(result.exitTarget).toBeDefined()
      expect(result.exitTarget?.reason).toBe(
        breach === 'stop' ? JevExitReason.ProtectiveStop : JevExitReason.ProfitTarget,
      )
    }
  })

  test('non-viable fractional partial fill fails closed to liquidationRequired and forceLiquidate bypasses AWAITING_CLOSE_WINDOW', async () => {
    for (const cfg of [
      { symbol: 'INTC' as const, short: true },
      { symbol: 'NFLX' as const, short: false },
    ]) {
      const fractionalAtoms = 500_000_000n
      const fx = await buildJevV7Fixture({
        symbol: cfg.symbol,
        short: cfg.short,
        totalShares: 500,
        partialShares: fractionalAtoms,
      })
      const terminalEntry: StoredIntent = {
        intent: { ...fx.entryIntent, state: IntentState.Terminal, terminalOutcome: TerminalOutcome.Canceled },
        decision: fx.entryDecision as never,
        stateVersion: 4,
        updatedAt: fx.baseAt,
      }
      const postCancelRecon = fx.makeRecon(
        fx.baseAt,
        [fx.makePosition(fx.baseAt)],
        [fx.makeEntryOrder(fx.baseAt, OrderStatus.Canceled, fractionalAtoms)],
      )
      const portfolio = fx.makePortfolio(postCancelRecon, fractionalAtoms)
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(fx.baseAt))
          return yield* advancePositionProtection({
            input: {
              accountId: fx.accountId,
              authorityGenerationHash: fx.generationHash,
              reconciliationIntervalMs: 30_000,
              reconciliationPassTimeoutMs: 30_000,
              strategy: fixtureRuntime,
              intradayMarketData: fx.makeMarketData(fx.entryMid - 0.01, fx.entryMid + 0.01),
            },
            cycle: fx.cycle,
            document: fx.document,
            protocol: fx.native.protocol,
            policy: fx.policy,
            reconciliation: postCancelRecon,
            capability: { _tag: 'Mutation', executionProgram: { cancelProtectionOrder: unexpected } as never },
            closeDue: false,
            closeExpiresAt: fx.cycle.window.executionCloseAt,
            minimumProtectionQuantityAtoms: quantityScale,
            fractionalProtectionSupported: false,
          })
        }).pipe(
          withFixtureIntentStore({
            read: () => Effect.succeed(Option.some(terminalEntry)),
            protectionForCycle: () => Effect.succeed([terminalEntry]),
            commitClosing: () => Effect.die('must not arm OCO for non-viable fractional residual'),
          }),
          withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
          Effect.provideService(JevPositionStore, { read: () => Effect.succeed(portfolio) }),
          Effect.provide(TestClock.layer()),
        ),
      )
      expect(result).toEqual({ _tag: 'Ready', liquidationRequired: true })

      // Verify ensureExecutionCycleClosure waits without forceLiquidate and bypasses AWAITING_CLOSE_WINDOW with forceLiquidate: true.
      const closeWindow = {
        startAt: utcInstantFromEpochMillis(Date.parse(fx.baseAt) + 600_000),
        submitCutoffAt: utcInstantFromEpochMillis(Date.parse(fx.baseAt) + 900_000),
        expiresAt: utcInstantFromEpochMillis(Date.parse(fx.baseAt) + 1_200_000),
      }
      const closureStore = {
        read: () => Effect.void,
        bind: () => Effect.die('unexpected bind'),
        readLatestReplan: () => Effect.void,
        bindReplan: () => Effect.die('unexpected bindReplan'),
      }
      let closureReconcileCalls = 0
      const waitClosure = await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(fx.baseAt))
          return yield* ensureExecutionCycleClosure({
            input: {
              accountId: fx.accountId,
              authorityGenerationHash: fx.generationHash,
              reconciliationIntervalMs: 30_000,
              reconciliationPassTimeoutMs: 30_000,
              strategy: fixtureRuntime,
              executionCycleClosureStore: closureStore as never,
            },
            preparation: {} as never,
            policy: fx.policy,
            cycle: fx.cycle,
            entryDocument: fx.document,
            closeWindow,
            reconcile: Effect.sync(() => {
              closureReconcileCalls += 1
              return postCancelRecon
            }),
            refreshReconciliation: unexpected(),
            existing: undefined,
          })
        }).pipe(
          withFixtureIntentStore({ read: () => Effect.succeed(Option.some(terminalEntry)) }),
          withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
          Effect.provideService(DecisionConstruction, {} as never),
          Effect.provide(TestClock.layer()),
        ),
      )
      expect(waitClosure).toEqual({ _tag: 'Wait', observedAt: fx.baseAt, waitReason: 'AWAITING_CLOSE_WINDOW' })
      expect(closureReconcileCalls).toBe(0)

      // With forceLiquidate: true, execution proceeds past AWAITING_CLOSE_WINDOW into close reconciliation.
      const forcedExit = await Effect.runPromiseExit(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(fx.baseAt))
          return yield* ensureExecutionCycleClosure({
            input: {
              accountId: fx.accountId,
              authorityGenerationHash: fx.generationHash,
              reconciliationIntervalMs: 30_000,
              reconciliationPassTimeoutMs: 30_000,
              strategy: fixtureRuntime,
              executionCycleClosureStore: closureStore as never,
            },
            preparation: {} as never,
            policy: fx.policy,
            cycle: fx.cycle,
            entryDocument: fx.document,
            closeWindow,
            reconcile: Effect.sync(() => {
              closureReconcileCalls += 1
              return postCancelRecon
            }),
            refreshReconciliation: unexpected(),
            existing: undefined,
            forceLiquidate: true,
          })
        }).pipe(
          withFixtureIntentStore({ read: () => Effect.succeed(Option.some(terminalEntry)) }),
          withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
          Effect.provideService(DecisionConstruction, {} as never),
          Effect.provide(TestClock.layer()),
        ),
      )
      expect(closureReconcileCalls).toBeGreaterThanOrEqual(1)
      expect(forcedExit._tag).toBe('Failure')
    }
  })
})
