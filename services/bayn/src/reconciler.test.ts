import { describe, expect, test } from 'bun:test'

import { Cause, Deferred, Effect, Exit, Fiber, HashSet, Logger, Metric, Result, Schema } from 'effect'
import { PrometheusMetrics } from 'effect/observability'
import { TestClock } from 'effect/testing'

import { provideTestLayer } from './effect-test-support'
import { accountTradingDate, currentUtcInstant, utcInstantFromEpochMillis } from './time'
import { IsoDateSchema } from './schemas'

import {
  AccountStatus as BrokerAccountStatus,
  AssetClass,
  OrderClass,
  OrderSide as BrokerSide,
  OrderStatus as BrokerOrderStatus,
  OrderType as BrokerOrderType,
  TimeInForce as BrokerTimeInForce,
  SortDirection,
  TradeActivityType,
  BrokerRead,
  type Account as BrokerAccount,
  type BrokerReadShape,
  type FeeActivity,
  type FillActivity,
  type Order as BrokerOrder,
  type ReadEvidence,
} from './broker/alpaca/model'
import { BrokerReadError, BrokerReadErrorKind } from './broker/alpaca/failures'
import { requireSettledCashFees } from './broker/alpaca/observed-snapshot'
import { unusedAssetBySymbol, unusedMarketCalendar } from './broker/alpaca-test-support'
import { verifyProtectionGroup } from './broker/alpaca/protection-group'
import { canonicalHashV1Result } from './hash'
import { OrderStatus, ReconciliationStatus, type AccountingReceipt, type Valuation } from './execution/contracts'
import {
  BrokerEventStore,
  AuthorityRestrictionStore,
  ExecutionStoreError,
  FillAccountingStore,
  ReconciliationStore,
  ValuationStore,
  type BrokerEventStoreShape,
  type AuthorityRestrictionStoreShape,
  type FillAccountingStoreShape,
  type ReconciliationStoreShape,
  type ValuationStoreShape,
} from './db/execution-store/contract'
import type { BrokerSnapshot, ReconciliationWriteResult } from './db/reconciliation'
import { WriterFence, type WriterFenceService } from './execution/writer-fence'
import { ReconciliationClock, ReconciliationError, runOnce } from './reconciler'
import { reconciledStateHash } from './reconciliation/broker-model'
import { decideContainment } from './reconciliation/broker-containment'
import {
  buildImmutableFeeTail,
  buildImmutableOrderTail,
  decideFillPage,
  decideOrderPage,
  decideStableHistory,
  IMMUTABLE_FEE_TAIL_MAX_AGE_MS,
  IMMUTABLE_ORDER_TAIL_MAX_AGE_MS,
  isImmutableFeeTailFresh,
  isImmutableOrderTailFresh,
  makeFeePageReader,
  readBrokerSnapshotOnce,
  readStableBrokerSnapshot,
} from './reconciliation/broker-history'
import { decideAccountBaseline } from './reconciliation/broker-normalization'
import { normalizeTimestamp } from './reconciliation/broker-reconciler-model'
import {
  reconciliationLastEquityMicros,
  reconciliationObservationCut,
} from './reconciliation/broker-reconciler-program'
import { ExecutionStageTimings, type ExecutionStageTiming } from './telemetry'

const accountId = '61e69015-8549-4bfd-b9c3-01e75843f47d'
const observedAt = '1970-01-01T00:00:00.000Z'
const hash = (value: unknown): string => Result.getOrThrow(canonicalHashV1Result(value))

const evidence = (identity: string, at = observedAt): ReadEvidence => ({
  requestId: `request-${identity}`,
  status: 200,
  contentHash: hash(identity),
  observedAt: at,
})

const account: BrokerAccount = {
  cryptoStatus: null,
  cryptoFeeTier: null,
  cashReportingQuantumMicros: '1' as const,
  nonMarginableBuyingPowerMicros: null,

  id: accountId,
  status: BrokerAccountStatus.Active,
  currency: 'USD',
  cashMicros: '1000000000',
  equityMicros: '1000000000',
  lastEquityMicros: '1000000000',
  buyingPowerMicros: '2000000000',
  accountBlocked: false,
  tradingBlocked: false,
  tradeSuspendedByUser: false,
  observedAt,
}

const order = (index: number): BrokerOrder => ({
  accountId,
  brokerOrderId: `broker-order-${index}`,
  clientOrderId: `client-order-${index}`,
  createdAt: observedAt,
  updatedAt: observedAt,
  submittedAt: utcInstantFromEpochMillis(index),
  assetId: `asset-${index}`,
  symbol: 'NVDA',
  assetClass: AssetClass.UsEquity,
  quantityAtoms: '1000000000',
  filledQuantityAtoms: '1000000000',
  filledAveragePriceMicros: '100000000',
  orderClass: OrderClass.Simple,
  orderType: BrokerOrderType.Market,
  side: BrokerSide.Buy,
  timeInForce: BrokerTimeInForce.Day,
  status: BrokerOrderStatus.Filled,
  extendedHours: false,
  observedAt,
})

const fill = (index: number, sourceOrder = order(index)): FillActivity => ({
  accountId,
  activityId: `fill-${index}`,
  cumulativeQuantityAtoms: '1000000000',
  leavesQuantityAtoms: '0',
  priceAtoms: '100000000000',
  quantityAtoms: '1000000000',
  side: sourceOrder.side,
  symbol: sourceOrder.symbol,
  transactionTime: observedAt,
  brokerOrderId: sourceOrder.brokerOrderId,
  type: TradeActivityType.Fill,
  orderStatus: BrokerOrderStatus.Filled,
})

const valuation: Valuation = {
  schemaVersion: 'bayn.paper-valuation.v1',
  valuationId: hash('valuation'),
  accountId,
  sourceHash: hash('valuation-source'),
  cashMicros: account.cashMicros,
  longMarketValueMicros: '0',
  shortMarketValueMicros: '0',
  equityMicros: account.cashMicros,
  asOf: observedAt,
}

const receipt: AccountingReceipt = {
  schemaVersion: 'bayn.paper-accounting-receipt.v1',
  receiptId: hash('receipt'),
  brokerEventId: hash('fill-event'),
  tigerBeetleClusterId: '1',
  tigerBeetleLedger: 1,
  accountIds: ['1', '2'],
  transferIds: ['3'],
  debitMicros: '1',
  creditMicros: '1',
  contentHash: hash('receipt-content'),
  recordedAt: observedAt,
}

const report = (snapshot: BrokerSnapshot): ReconciliationWriteResult => {
  const accountingHash = hash('accounting-state')
  const stateHash = Result.getOrThrow(
    reconciledStateHash({
      account: snapshot.account,
      positions: snapshot.positions,
      positionsObservedAt: snapshot.positionsObservedAt,
      orders: snapshot.orders,
      ordersObservedAt: snapshot.ordersObservedAt,
      accountingHash,
    }),
  )
  return {
    reentryFills: snapshot.fills,
    equityFees: [],
    reconciliation: {
      schemaVersion: 'bayn.paper-reconciliation.v1',
      reconciliationId: hash('reconciliation'),
      accountId,
      expectedHash: stateHash,
      observedHash: stateHash,
      contentHash: hash('reconciliation-content'),
      status: ReconciliationStatus.Exact,
      discrepancies: [],
      reconciledAt: snapshot.reconciledAt,
    },
    metrics: {
      brokerPollAgeMs: 0,
      oldestUnknownMutationAgeMs: 0,
      cashDifferenceMicros: '0',
      positionDifferenceMicros: '0',
      equityDifferenceMicros: '0',
      accountingExact: true,
      discrepancyCount: 0,
    },
    accountingHash,
    riskContext: {
      tradingDate: Result.getOrThrow(
        Schema.decodeUnknownResult(IsoDateSchema)(accountTradingDate(snapshot.valuation.asOf)),
      ),
      authority: null,
      authorityObservedAt: null,
      unknownMutationCount: 0,
      dailyTradedNotionalMicros: '0',
      dayStartEquityMicros: snapshot.account.equityMicros,
      peakEquityMicros: snapshot.account.equityMicros,
    },
  }
}

interface StoreControl {
  writes: number
  reconciliations: BrokerSnapshot[]
  restrictions: string[]
  recordedHistory?: boolean
}

type TestStore = BrokerEventStoreShape &
  FillAccountingStoreShape &
  ValuationStoreShape &
  ReconciliationStoreShape &
  AuthorityRestrictionStoreShape

const makeStore = (control: StoreControl, hasAccountBaseline = true, at = observedAt): TestStore => ({
  completeHistory: (inputs) =>
    Effect.succeed(new Set(control.recordedHistory === true ? inputs.map((input) => input.sourceEventId) : [])),
  ingest: (input) =>
    Effect.sync(() => {
      control.writes += 1
      return { eventId: hash(input.sourceEventId), sourceSequence: String(control.writes), deduplicated: false }
    }),
  ingestPositions: (input) =>
    Effect.sync(() => {
      control.writes += 1
      return { snapshotId: hash(input.sourceHash), eventIds: [], deduplicated: false }
    }),
  accountMany: (inputs) =>
    Effect.sync(() => {
      control.writes += inputs.length
      return inputs.map(() => receipt)
    }),

  value: () =>
    Effect.sync(() => {
      control.writes += 1
      return { ...valuation, asOf: at }
    }),
  hasAccountBaseline: () => Effect.succeed(hasAccountBaseline),
  retainCashReporting: () => Effect.void,
  bindings: () => Effect.succeed([{ intentId: hash('intent'), clientOrderId: order(0).clientOrderId }]),
  reconcile: (_, snapshot) =>
    snapshot.pipe(
      Effect.map((snapshot) => {
        control.writes += 1
        control.reconciliations.push(snapshot)
        return { snapshot, persisted: report(snapshot) }
      }),
    ),
  restrictAuthority: (reason) =>
    Effect.sync(() => {
      control.restrictions.push(reason)
    }),
})

const emptyRead = (at = observedAt): BrokerReadShape => ({
  account: Effect.succeed({ value: { ...account, observedAt: at }, evidence: evidence('account', at) }),
  accountConfiguration: Effect.die(new Error('unexpected account configuration read')),
  assetBySymbol: unusedAssetBySymbol,
  positions: Effect.succeed({ value: [], evidence: evidence('positions', at) }),
  orders: () => Effect.succeed({ value: [], evidence: evidence('orders') }),
  feeActivities: () => Effect.succeed({ value: { items: [] }, evidence: evidence('fees') }),
  fillActivities: () => Effect.succeed({ value: { items: [] }, evidence: evidence('fills') }),
  orderById: () => Effect.die(new Error('unexpected order lookup')),
  orderByClientId: () => Effect.die(new Error('unexpected client order lookup')),
  marketCalendar: unusedMarketCalendar,
})

const descendingOrderPage = (orders: readonly BrokerOrder[], until: string | undefined, limit = 500) => {
  const cutoff =
    until === undefined ? undefined : Result.getOrThrow(normalizeTimestamp('order-timestamp', 'until', until))
  return orders
    .toReversed()
    .filter((row) => {
      if (row.submittedAt === undefined) throw new Error('Order fixture requires its original submission timestamp')
      return (
        cutoff === undefined ||
        Result.getOrThrow(normalizeTimestamp('order-timestamp', row.brokerOrderId, row.submittedAt)) < cutoff
      )
    })
    .slice(0, limit)
}

const fence: WriterFenceService = {
  check: Effect.void,
  transaction: (effect) => effect,
}

const provide = (
  read: BrokerReadShape,
  store: TestStore,
  writerFence = fence,
  clock: Effect.Effect<string, ReconciliationError> = Effect.succeed(observedAt),
) =>
  runOnce.pipe(
    Effect.provideService(BrokerRead, read),
    Effect.provideService(BrokerEventStore, store),
    Effect.provideService(FillAccountingStore, store),
    Effect.provideService(ValuationStore, store),
    Effect.provideService(ReconciliationStore, store),
    Effect.provideService(AuthorityRestrictionStore, store),
    Effect.provideService(WriterFence, writerFence),
    Effect.provideService(ReconciliationClock, clock),
  )

const firstOrderPage = {
  rows: [],
  ids: HashSet.empty<string>(),
  cursor: undefined,
  previousSubmittedAt: undefined,
  observedAt: undefined,
}

describe('reconciliation pure decisions', () => {
  test('classifies order and fill pages without effects', () => {
    const firstOrder = order(0)
    const orderPageEvidence = evidence('order-page')
    const orderPage = decideOrderPage(firstOrderPage, 500, { value: [firstOrder], evidence: orderPageEvidence })
    expect(orderPage).toEqual(
      Result.succeed({
        _tag: 'Complete',
        read: {
          rows: [{ value: firstOrder, evidence: orderPageEvidence }],
          observedAt: orderPageEvidence.observedAt,
        },
      }),
    )

    const missingTimestamp = decideOrderPage(firstOrderPage, 500, {
      value: [(({ submittedAt: _submittedAt, ...orderWithoutSubmittedAt }) => orderWithoutSubmittedAt)(firstOrder)],
      evidence: orderPageEvidence,
    })
    expect(missingTimestamp).toMatchObject({
      _tag: 'Failure',
      failure: {
        failure: { _tag: 'Pagination', reason: 'OrderSubmittedAtMissing' },
      },
    })

    const firstFill = fill(0, firstOrder)
    const fillPageEvidence = evidence('fill-page')
    const fillPage = decideFillPage({ rows: [], ids: HashSet.empty(), cursor: undefined }, 1, {
      value: { items: [firstFill], nextPageToken: firstFill.activityId },
      evidence: fillPageEvidence,
    })
    expect(fillPage).toEqual(
      Result.succeed({
        _tag: 'Continue',
        state: {
          rows: [{ value: firstFill, evidence: fillPageEvidence }],
          ids: HashSet.make(firstFill.activityId),
          cursor: firstFill.activityId,
        },
      }),
    )
  })

  test('rejects duplicate, reversed and nonadvancing order pages', () => {
    const state = firstOrderPage
    const first = order(1)
    const last = order(0)
    const pageEvidence = evidence('descending-order-page')
    expect(decideOrderPage(state, 2, { value: [first, first], evidence: pageEvidence })).toMatchObject({
      _tag: 'Failure',
      failure: { failure: { _tag: 'Pagination', reason: 'DuplicateOrder' } },
    })
    expect(decideOrderPage(state, 2, { value: [last, first], evidence: pageEvidence })).toMatchObject({
      _tag: 'Failure',
      failure: { failure: { _tag: 'Pagination', reason: 'OrderHistoryNotDescending' } },
    })
    const next = Result.getOrThrow(decideOrderPage(state, 2, { value: [first, last], evidence: pageEvidence }))
    if (next._tag !== 'Continue') throw new Error('Full order page must retain its exclusive cursor')
    expect(next.state.rows.map(({ value }) => value.brokerOrderId)).toEqual([first.brokerOrderId])
    expect(HashSet.has(next.state.ids, last.brokerOrderId)).toBe(false)
    expect(decideOrderPage(next.state, 2, { value: [first], evidence: pageEvidence })).toMatchObject({
      _tag: 'Failure',
      failure: { failure: { _tag: 'Pagination', reason: 'OrderTimestampCursorDidNotAdvance' } },
    })
    expect(decideOrderPage(next.state, 2, { value: [last], evidence: pageEvidence })).toMatchObject({
      _tag: 'Success',
      success: { _tag: 'Complete', read: { rows: [{ value: first }, { value: last }] } },
    })
    expect(decideOrderPage(state, 3, { value: [first, last, last], evidence: pageEvidence })).toMatchObject({
      _tag: 'Failure',
      failure: { failure: { _tag: 'Pagination', reason: 'DuplicateOrder' } },
    })
  })

  test('defers the entire oldest order group using normalized nanosecond precision', () => {
    const newest = { ...order(2), submittedAt: '2026-10-19T12:00:00.000000030Z' }
    const firstSibling = { ...order(1), submittedAt: '2026-10-19T12:00:00.000000020Z' }
    const secondSibling = { ...order(0), submittedAt: '2026-10-19T12:00:00.00000002Z' }
    const pageEvidence = evidence('nanosecond-order-page')
    const next = Result.getOrThrow(
      decideOrderPage(firstOrderPage, 3, { value: [newest, firstSibling, secondSibling], evidence: pageEvidence }),
    )
    if (next._tag !== 'Continue') throw new Error('The whole boundary group must be reread')
    expect(next.state.cursor).toBe(newest.submittedAt)
    expect(next.state.previousSubmittedAt).toBe(newest.submittedAt)
    expect(next.state.rows).toEqual([{ value: newest, evidence: pageEvidence }])
    expect(HashSet.has(next.state.ids, firstSibling.brokerOrderId)).toBe(false)
    expect(HashSet.has(next.state.ids, secondSibling.brokerOrderId)).toBe(false)
    expect(decideOrderPage(next.state, 3, { value: [firstSibling, secondSibling], evidence: pageEvidence })).toEqual(
      Result.succeed({
        _tag: 'Complete',
        read: {
          rows: [newest, firstSibling, secondSibling].map((value) => ({ value, evidence: pageEvidence })),
          observedAt,
        },
      }),
    )
  })

  test('a hidden predecessor consumes a page slot and the older fill history is retained', () => {
    const prior = order(1)
    const successor = { ...order(5), replaces: prior.brokerOrderId }
    const newest = { ...order(4), orderClass: OrderClass.Bracket, legs: [order(6), successor] }
    const middle = order(3)
    const deferred = order(2)
    const older = order(0)
    const page = { value: [newest, middle, deferred], evidence: evidence('replaced-stop-page') }
    const next = Result.getOrThrow(decideOrderPage(firstOrderPage, 6, page))
    expect(next._tag).toBe('Continue')
    if (next._tag !== 'Continue') return
    expect(next.state.cursor).toBe(middle.submittedAt)
    expect(next.state.rows.map((r) => r.value)).toEqual([newest, middle])
    const tail = Result.getOrThrow(
      decideOrderPage(next.state, 6, { value: [deferred, older], evidence: evidence('older-fills') }),
    )
    expect(tail._tag).toBe('Complete')
    if (tail._tag === 'Complete') expect(tail.read.rows.map((r) => r.value)).toEqual([newest, middle, deferred, older])
    expect(decideOrderPage(firstOrderPage, 7, page)).toMatchObject({ _tag: 'Success', success: { _tag: 'Complete' } })
    // An explicit predecessor counts only once. The same boundary must work when its row is already present.
    expect(decideOrderPage(firstOrderPage, 7, { ...page, value: [...page.value, prior] })).toMatchObject({
      _tag: 'Success',
      success: { _tag: 'Complete' },
    })
  })

  test('nested bracket children consume the page limit without ending older order history', () => {
    const state = firstOrderPage
    const newest: BrokerOrder = {
      ...order(3),
      orderClass: OrderClass.Bracket,
      legs: [order(4), order(5)],
    }
    const middle = order(2)
    const deferred = order(1)
    const older = order(0)
    const pageEvidence = evidence('nested-order-page')
    const page = { value: [newest, middle, deferred], evidence: pageEvidence }
    const next = Result.getOrThrow(decideOrderPage(state, 5, page))
    expect(next._tag).toBe('Continue')
    if (next._tag !== 'Continue') return
    expect(next.state.rows.map(({ value }) => value.brokerOrderId)).toEqual([
      newest.brokerOrderId,
      middle.brokerOrderId,
    ])
    expect(next.state.cursor).toBe(middle.submittedAt)
    expect(HashSet.has(next.state.ids, deferred.brokerOrderId)).toBe(false)
    expect(decideOrderPage(next.state, 5, { value: [deferred, older], evidence: pageEvidence })).toMatchObject({
      _tag: 'Success',
      success: {
        _tag: 'Complete',
        read: {
          rows: [newest, middle, deferred, older].map((value) => ({ value, evidence: pageEvidence })),
        },
      },
    })
    expect(decideOrderPage(state, 6, page)).toMatchObject({
      _tag: 'Success',
      success: { _tag: 'Complete' },
    })
  })

  test('paginates orders beyond ten thousand without weakening timestamp boundaries', () => {
    const pageEvidence = evidence('order-row-budget')
    const existing = Array.from({ length: 9_999 }, (_, index) => ({
      ...order(index),
      submittedAt: utcInstantFromEpochMillis(index + 2),
    })).toReversed()
    const state = {
      rows: existing.map((value) => ({ value, evidence: pageEvidence })),
      ids: HashSet.fromIterable(existing.map((value) => value.brokerOrderId)),
      cursor: utcInstantFromEpochMillis(2),
      previousSubmittedAt: utcInstantFromEpochMillis(2),
      observedAt,
    }
    const lastAllowed = { ...order(9_999), submittedAt: utcInstantFromEpochMillis(1) }
    const excess = { ...order(10_000), submittedAt: utcInstantFromEpochMillis(0) }
    const complete = Result.getOrThrow(decideOrderPage(state, 2, { value: [lastAllowed], evidence: pageEvidence }))
    if (complete._tag !== 'Complete') throw new Error('A short page completes the history')
    expect(complete.read.rows).toHaveLength(10_000)
    const next = Result.getOrThrow(decideOrderPage(state, 2, { value: [lastAllowed, excess], evidence: pageEvidence }))
    expect(next._tag).toBe('Continue')
    if (next._tag !== 'Continue') throw new Error('A full page retains its boundary for the next request')
    const final = Result.getOrThrow(decideOrderPage(next.state, 2, { value: [excess], evidence: pageEvidence }))
    if (final._tag !== 'Complete') throw new Error('The final short page must complete')
    expect(final.read.rows).toHaveLength(10_001)
  })

  test('bracket history stays stable across reads while retaining child execution changes', () => {
    const { filledAveragePriceMicros: _price, ...unfilled } = order(0)
    const child: BrokerOrder = {
      ...unfilled,
      brokerOrderId: 'protective-stop',
      clientOrderId: 'protective-stop-client',
      parentBrokerOrderId: unfilled.brokerOrderId,
      orderClass: OrderClass.Bracket,
      orderType: BrokerOrderType.StopLimit,
      side: BrokerSide.Sell,
      status: BrokerOrderStatus.New,
      filledQuantityAtoms: '0',
      limitPriceMicros: '274520000',
      stopPriceMicros: '274790000',
    }
    const { stopPriceMicros: _stop, ...limitChild } = child
    const profit: BrokerOrder = {
      ...limitChild,
      brokerOrderId: 'profit-target',
      clientOrderId: 'profit-target-client',
      orderType: BrokerOrderType.Limit,
      limitPriceMicros: '276740000',
    }
    const parent: BrokerOrder = {
      ...unfilled,
      orderClass: OrderClass.Bracket,
      orderType: BrokerOrderType.Limit,
      status: BrokerOrderStatus.New,
      filledQuantityAtoms: '0',
      limitPriceMicros: '275400000',
      legs: [child, profit],
    }
    const before = {
      orders: { rows: [{ value: parent, evidence: evidence('before-bracket') }], observedAt },
      fills: [],
      fees: [],
    }
    const readAt = utcInstantFromEpochMillis(1_000)
    const laterParent: BrokerOrder = {
      ...parent,
      observedAt: readAt,
      legs: [child, profit].map((leg) => ({ ...leg, observedAt: readAt })),
    }
    const after = {
      ...before,
      orders: { rows: [{ value: laterParent, evidence: evidence('after-bracket') }], observedAt: readAt },
    }
    expect(decideStableHistory(before, after)).toEqual(Result.succeed(after))
    for (const changedChild of [
      { ...child, observedAt: readAt, status: BrokerOrderStatus.Canceled },
      { ...child, observedAt: readAt, stopPriceMicros: '274800000' },
      { ...child, observedAt: readAt, filledQuantityAtoms: '1' },
      { ...child, observedAt: readAt, submittedAt: readAt },
    ]) {
      expect(
        decideStableHistory(before, {
          ...after,
          orders: {
            ...after.orders,
            rows: [
              {
                value: { ...laterParent, legs: [changedChild, { ...profit, observedAt: readAt }] },
                evidence: evidence('changed-bracket'),
              },
            ],
          },
        }),
      ).toMatchObject({
        _tag: 'Failure',
        failure: { failure: { _tag: 'Snapshot', reason: 'HistoryChanged' } },
      })
    }
  })

  test.each(
    [OrderClass.Bracket, OrderClass.OneCancelsOther].flatMap((orderClass) =>
      [false, true].map((permanent) => ({ orderClass, permanent })),
    ),
  )(
    'waits for nested $orderClass child fill activity convergence; permanent=$permanent',
    async ({ orderClass, permanent }) => {
      const bracket = orderClass === OrderClass.Bracket
      const parent = {
        ...order(0),
        orderClass,
        orderType: BrokerOrderType.Limit,
        side: bracket ? BrokerSide.Buy : BrokerSide.Sell,
        filledQuantityAtoms: bracket ? '1000000000' : '0',
        status: bracket ? BrokerOrderStatus.Filled : BrokerOrderStatus.Canceled,
        limitPriceMicros: '110000000',
      }
      const child = {
        ...order(1),
        parentBrokerOrderId: parent.brokerOrderId,
        side: BrokerSide.Sell,
        orderType: BrokerOrderType.StopLimit,
        stopPriceMicros: '90000000',
        limitPriceMicros: '89000000',
      }
      const profit = {
        ...order(2),
        parentBrokerOrderId: parent.brokerOrderId,
        side: BrokerSide.Sell,
        orderType: BrokerOrderType.Limit,
        limitPriceMicros: '110000000',
        filledQuantityAtoms: '0',
        status: BrokerOrderStatus.Canceled,
      }
      const nested = { ...parent, legs: bracket ? [child, profit] : [child] }
      expect(
        Result.isSuccess(
          verifyProtectionGroup(nested, {
            symbol: parent.symbol,
            quantityAtoms: '1000000000',
            protection: {
              _tag: bracket ? 'Bracket' : 'Oco',
              entryDecisionHash: hash('entry-decision'),
              stopPriceMicros: '90000000',
              stopLimitPriceMicros: '89000000',
              profitLimitPriceMicros: '110000000',
            },
          }),
        ),
      ).toBe(true)
      const parentFill = fill(0, parent)
      const childFill = fill(1, child)
      const parentFills = bracket ? [parentFill] : []
      const history = {
        orders: { rows: [{ value: nested, evidence: evidence('nested-order') }], observedAt },
        fills: parentFills.map((value) => ({ value, evidence: evidence('parent-fill') })),
        fees: [],
      }
      expect(decideStableHistory(history, history)).toMatchObject({
        _tag: 'Failure',
        failure: { failure: { _tag: 'Snapshot', reason: 'FillActivitiesPending' } },
      })
      let fillReads = 0
      const read: BrokerReadShape = {
        ...emptyRead(),
        orders: () => Effect.succeed({ value: [nested], evidence: evidence('nested-orders') }),
        fillActivities: () =>
          Effect.sync(() => ({
            value: { items: ++fillReads <= 2 || permanent ? parentFills : [...parentFills, childFill] },
            evidence: evidence('nested-fills'),
          })),
      }
      const result = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const fiber = yield* readStableBrokerSnapshot(read, Effect.succeed(observedAt)).pipe(
              Effect.result,
              Effect.forkScoped({ startImmediately: true }),
            )
            yield* TestClock.adjust(1000)
            return yield* Fiber.join(fiber)
          }),
        ).pipe((self) => provideTestLayer(self, TestClock.layer())),
      )
      if (permanent) {
        expect(fillReads).toBe(6)
        expect(result).toMatchObject({
          _tag: 'Failure',
          failure: { failure: { _tag: 'Snapshot', reason: 'FillActivitiesPending' } },
        })
      } else {
        expect(fillReads).toBe(4)
        expect(Result.getOrThrow(result).history.fills.map(({ value }) => value)).toEqual([...parentFills, childFill])
      }
    },
  )

  test.each(
    ['ORDER', 'LEG'].flatMap((orderRole) =>
      [
        { activityRelation: 'NO_MATCHING_FILLS', quantity: undefined },
        { activityRelation: 'FILLS_BELOW_ORDER', quantity: '5' },
        { activityRelation: 'FILLS_ABOVE_ORDER', quantity: '15' },
      ].map((scenario) => ({ orderRole, ...scenario })),
    ),
  )('classifies the first $orderRole fill mismatch as $activityRelation without exposing values', (scenario) => {
    const member = { ...order(1), filledQuantityAtoms: '10' }
    const root = scenario.orderRole === 'ORDER' ? member : { ...order(0), filledQuantityAtoms: '0', legs: [member] }
    const history = {
      orders: { rows: [{ value: root, evidence: evidence('private-order') }], observedAt },
      fills:
        scenario.quantity === undefined
          ? []
          : [{ value: { ...fill(1, member), quantityAtoms: scenario.quantity }, evidence: evidence('private-fill') }],
      fees: [],
    }
    const result = decideStableHistory(history, history)
    expect(result).toMatchObject({
      _tag: 'Failure',
      failure: {
        failure: {
          _tag: 'Snapshot',
          reason: 'FillActivitiesPending',
          fillMismatch: {
            activityRelation: scenario.activityRelation,
            orderRole: scenario.orderRole,
            orderStatus: OrderStatus.Filled,
          },
        },
      },
    })
    if (Result.isFailure(result)) {
      expect(Object.keys(result.failure.failure ?? {}).sort()).toEqual(['_tag', 'fillMismatch', 'reason'])
      expect(JSON.stringify(result.failure.failure)).not.toContain(member.brokerOrderId)
      expect(JSON.stringify(result.failure.failure)).not.toContain('quantityAtoms')
    }
    const converged = {
      ...history,
      fills: [{ value: { ...fill(1, member), quantityAtoms: '10' }, evidence: evidence('converged-fill') }],
    }
    expect(decideStableHistory(converged, converged)).toEqual(Result.succeed(converged))
    expect(decideStableHistory(history, converged)).toMatchObject({
      _tag: 'Failure',
      failure: { failure: { _tag: 'Snapshot', reason: 'HistoryChanged' } },
    })
  })

  test('classifies stable history, missing baselines, and containment without effects', () => {
    const emptyHistory = {
      orders: { rows: [], observedAt },
      fills: [],
      fees: [],
    }
    expect(decideStableHistory(emptyHistory, emptyHistory)).toEqual(Result.succeed(emptyHistory))

    const changedHistory = {
      ...emptyHistory,
      fills: [{ value: fill(0), evidence: evidence('changed-fill') }],
    }
    expect(decideStableHistory(emptyHistory, changedHistory)).toMatchObject({
      _tag: 'Failure',
      failure: {
        failure: { _tag: 'Snapshot', reason: 'HistoryChanged' },
      },
    })

    expect(decideAccountBaseline(true)).toEqual(Result.succeed(undefined))
    expect(decideAccountBaseline(false)).toMatchObject({
      _tag: 'Failure',
      failure: {
        failure: { _tag: 'Snapshot', reason: 'AccountBaselineMissing' },
      },
    })
    const retryableRead = new BrokerReadError({
      operation: 'account',
      kind: BrokerReadErrorKind.Transport,
      message: 'transient read failure',
      retryable: true,
    })
    expect(decideContainment(Cause.fail(retryableRead))).toEqual({ _tag: 'PreserveAuthority' })

    const invalidRead = new BrokerReadError({
      operation: 'account',
      kind: BrokerReadErrorKind.InvalidResponse,
      message: 'invalid account response',
      retryable: false,
    })
    expect(decideContainment(Cause.fail(invalidRead))).toEqual({
      _tag: 'RestrictAuthority',
      reason: 'reconciliation pass incomplete',
    })
  })
})

describe('execution reconciliation loop', () => {
  test('records expected broker observation waits without completing or failing the snapshot stage', async () => {
    const read = emptyRead()
    const control: StoreControl = { writes: 0, reconciliations: [], restrictions: [] }
    const timings = new Map<string, ExecutionStageTiming>()
    const metrics = await Effect.runPromise(
      Effect.gen(function* () {
        const feeWait = yield* Effect.flip(requireSettledCashFees({ pendingCashFeeCount: 1 }))
        const mutationWait = new BrokerReadError({
          operation: 'preflight',
          kind: BrokerReadErrorKind.ObservationPending,
          retryable: true,
          message: 'Broker observation is awaiting a fresh post-mutation cut',
        })
        const expectSnapshotFailure = (...errors: BrokerReadError[]) =>
          provide(
            {
              ...read,
              projection: {
                fresh: read,
                invalidate: Effect.void,
                reconciliationSnapshot: Effect.failCause(Cause.fromReasons(errors.map(Cause.makeFailReason))),
                submissionSnapshot: () => Effect.die('unexpected submission snapshot'),
                withMutation: (effect) => effect,
              },
            },
            makeStore(control),
          ).pipe(
            Effect.exit,
            Effect.map((exit) => {
              if (Exit.isSuccess(exit)) throw new Error('Expected reconciliation to fail closed')
              expect(
                exit.cause.reasons.map((reason) => (Cause.isFailReason(reason) ? reason.error : reason._tag)),
              ).toEqual(errors)
            }),
          )

        for (const error of [feeWait, mutationWait]) {
          yield* expectSnapshotFailure(error)
        }
        const transport = new BrokerReadError({
          operation: 'fee-activities',
          kind: BrokerReadErrorKind.Transport,
          retryable: true,
          message: 'Broker connection unavailable',
          cause: { _tag: 'RedactedTransportFixture' },
        })
        yield* expectSnapshotFailure(feeWait, transport)
        for (const [kind, status] of [
          [BrokerReadErrorKind.RateLimited, 429],
          [BrokerReadErrorKind.Authentication, 401],
          [BrokerReadErrorKind.Server, 503],
          [BrokerReadErrorKind.AccountMismatch, 200],
        ] as const) {
          const error = new BrokerReadError({
            operation: 'account',
            kind,
            status,
            retryable: status === 429 || status === 503,
            message: 'Broker read failed',
          })
          yield* expectSnapshotFailure(error)
        }
        return yield* PrometheusMetrics.format()
      }).pipe(
        Effect.provideService(ExecutionStageTimings, timings),
        Effect.provideService(Metric.MetricRegistry, new Map()),
        Effect.provide(Logger.layer([])),
      ),
    )

    expect(control).toEqual({
      writes: 0,
      reconciliations: [],
      restrictions: ['reconciliation pass incomplete', 'reconciliation pass incomplete'],
    })
    const stage = 'bayn.reconciliation.broker-snapshot'
    expect(timings.get(`${stage}:`)).toMatchObject({ count: 7, failures: 5, interruptions: 0 })
    const counts = metrics
      .split('\n')
      .filter((line) => line.startsWith('bayn_operation_duration_seconds_count{') && line.includes(`stage="${stage}"`))
    expect(counts).toHaveLength(2)
    expect(counts.find((line) => line.includes('outcome="pending"'))).toMatch(/} 2$/)
    expect(counts.find((line) => line.includes('outcome="failed"'))).toMatch(/} 5$/)
  })

  test.each([false, true])('retains a clock failure when containment clock also fails: %s', async (persistent) => {
    const clockFailure = new ReconciliationError({
      operation: 'clock',
      failure: { _tag: 'Clock' },
      message: 'Measured replay clock unavailable',
    })
    let reads = 0
    const control: StoreControl = { writes: 0, reconciliations: [], restrictions: [] }
    const failed = await Effect.runPromise(
      provide(
        emptyRead(),
        makeStore(control),
        fence,
        Effect.suspend(() => {
          reads += 1
          return persistent || reads === 1 ? Effect.fail(clockFailure) : Effect.succeed(observedAt)
        }),
      ).pipe(Effect.flip),
    )
    expect(control.writes).toBe(0)
    expect(control.reconciliations).toEqual([])
    expect(reads).toBe(2)
    if (persistent) {
      if (!(failed instanceof ReconciliationError) || failed.failure?._tag !== 'AuthorityRestrictionFailed')
        throw new Error('Expected both reconciliation and containment failures')
      expect(Cause.squash(failed.failure.reconciliationCause)).toBe(clockFailure)
      expect(Cause.squash(failed.failure.restrictionCause)).toBe(clockFailure)
      expect(control.restrictions).toEqual([])
    } else {
      expect(failed).toBe(clockFailure)
      expect(control.restrictions).toEqual(['reconciliation pass incomplete'])
    }
  })

  test('recovers a retryable broker read on the next pass without restricting authority', async () => {
    const transientFailure = new BrokerReadError({
      operation: 'account',
      kind: BrokerReadErrorKind.Transport,
      message: 'injected transient account read failure',
      retryable: true,
    })
    let accountReads = 0
    const read: BrokerReadShape = {
      ...emptyRead(),
      account: Effect.suspend(() => {
        accountReads += 1
        return accountReads === 1
          ? Effect.fail(transientFailure)
          : Effect.succeed({ value: account, evidence: evidence(`account-${accountReads.toString()}`) })
      }),
    }
    const control: StoreControl = { writes: 0, reconciliations: [], restrictions: [] }
    const program = provide(read, makeStore(control))

    const failure = await Effect.runPromise(program.pipe(Effect.flip))
    expect(failure).toBe(transientFailure)
    expect(control.restrictions).toEqual([])

    const recovered = await Effect.runPromise(program)
    expect(recovered.report.reconciliation.status).toBe(ReconciliationStatus.Exact)
    expect(control.reconciliations).toHaveLength(1)
    expect(control.restrictions).toEqual([])
  })

  test.each([true, false])(
    'advances projected stream coverage only after financially exact persistence: %s',
    async (accountingExact) => {
      const control: StoreControl = { writes: 0, reconciliations: [], restrictions: [] }
      const baseStore = makeStore(control)
      const store: TestStore = accountingExact
        ? baseStore
        : {
            ...baseStore,
            reconcile: (accountId, snapshot) =>
              baseStore.reconcile(accountId, snapshot).pipe(
                Effect.map(({ snapshot: reconciled, persisted }) => ({
                  snapshot: reconciled,
                  persisted: {
                    ...persisted,
                    metrics: { ...persisted.metrics, accountingExact: false },
                  },
                })),
              ),
          }
      const fresh = emptyRead()
      const stable = {
        account: {
          value: { ...account, lastEquityMicros: '1234567890' },
          evidence: evidence('projected-account'),
        },
        positions: { value: [], evidence: evidence('projected-positions') },
        history: { orders: { rows: [], observedAt }, fills: [], fees: [] },
      }
      let completions = 0
      const cut = Symbol()
      const read: BrokerReadShape = {
        ...fresh,
        projection: {
          fresh,
          reconciliationSnapshot: Effect.succeed({
            snapshot: stable,
            cut,
            complete: Effect.sync(() => {
              expect(control.reconciliations).toHaveLength(1)
              completions += 1
            }),
          }),
          submissionSnapshot: () => Effect.die('unexpected submission snapshot'),
          invalidate: Effect.void,
          withMutation: (effect) => effect,
        },
      }

      const result = await Effect.runPromise(provide(read, store))
      expect(completions).toBe(accountingExact ? 1 : 0)
      expect(reconciliationObservationCut(result)).toBe(cut)
      expect(reconciliationLastEquityMicros(result)).toBe('1234567890')
      expect(Result.isSuccess(canonicalHashV1Result(result))).toBe(true)
    },
  )

  test('captures a complete 500-order history when the newest order has different cache and database precision', async () => {
    const cut = '2026-10-18T21:33:41.010Z'
    const newest = {
      ...order(499),
      submittedAt: '2026-10-18T21:27:20.865651915Z',
      status: BrokerOrderStatus.Canceled,
      filledQuantityAtoms: '0',
    }
    const allOrders = Array.from({ length: 499 }, (_, index) => ({
      ...order(index),
      status: BrokerOrderStatus.Canceled,
      filledQuantityAtoms: '0',
    })).concat(newest)
    const requests: Array<{ readonly after?: string; readonly until?: string; readonly direction?: string }> = []
    const read: BrokerReadShape = {
      ...emptyRead(),
      orders: (query = {}) => {
        requests.push(query)
        const pageObservedAt = utcInstantFromEpochMillis(Date.parse(cut) + requests.length * 100)
        const value = descendingOrderPage(allOrders, query.until, query.limit)
        return Effect.succeed({
          value: value.map((row) => ({ ...row, observedAt: pageObservedAt })),
          evidence: { ...evidence(`precision-page-${requests.length}`), observedAt: pageObservedAt },
        })
      },
    }

    const snapshot = await Effect.runPromise(readStableBrokerSnapshot(read, Effect.succeed(cut)))

    expect(snapshot.history.orders.rows.map(({ value }) => value.brokerOrderId).toSorted()).toEqual(
      allOrders.map((value) => value.brokerOrderId).toSorted(),
    )
    expect(snapshot.history.orders.observedAt).toBe(utcInstantFromEpochMillis(Date.parse(cut) + 400))
    expect(snapshot.history.orders.observedAt).toBe(
      snapshot.history.orders.rows.reduce(
        (latest, row) => (row.value.observedAt > latest ? row.value.observedAt : latest),
        '',
      ),
    )
    expect(requests).toHaveLength(4)
    expect(requests.every((query) => query.direction === SortDirection.Descending && query.after === undefined)).toBe(
      true,
    )
    expect(requests.map((query) => query.until)).toEqual([
      cut,
      allOrders[1]?.submittedAt,
      cut,
      allOrders[1]?.submittedAt,
    ])
  })

  test.each([2, 3])(
    'captures hidden order siblings when a %s-order timestamp group crosses a full page',
    async (groupSize) => {
      const cut = utcInstantFromEpochMillis(1_000)
      const allOrders = Array.from({ length: 501 }, (_, index) => ({
        ...order(index),
        submittedAt: utcInstantFromEpochMillis(index < groupSize ? 1 : index),
        status: BrokerOrderStatus.Canceled,
        filledQuantityAtoms: '0',
      }))
      const orderCursors: Array<string | undefined> = []
      const read: BrokerReadShape = {
        ...emptyRead(),
        orders: (query = {}) => {
          orderCursors.push(query.until)
          return Effect.succeed({
            value: descendingOrderPage(allOrders, query.until, query.limit),
            evidence: evidence(`hidden-sibling-page-${orderCursors.length}`),
          })
        },
      }
      const snapshot = await Effect.runPromise(readStableBrokerSnapshot(read, Effect.succeed(cut)))
      expect(snapshot.history.orders.rows.map(({ value }) => value.brokerOrderId).toSorted()).toEqual(
        allOrders.map((value) => value.brokerOrderId).toSorted(),
      )
      expect(orderCursors).toEqual([cut, allOrders[groupSize]?.submittedAt, cut, allOrders[groupSize]?.submittedAt])
    },
  )

  test.each([500, 501])('fails closed when a %s-order timestamp group fills the provider page', async (count) => {
    const cut = utcInstantFromEpochMillis(1_000)
    const allOrders = Array.from({ length: count }, (_, index) => ({
      ...order(index),
      submittedAt: utcInstantFromEpochMillis(1),
      status: BrokerOrderStatus.Canceled,
      filledQuantityAtoms: '0',
    }))
    let reads = 0
    const read: BrokerReadShape = {
      ...emptyRead(),
      orders: (query = {}) => {
        reads += 1
        return Effect.succeed({
          value: descendingOrderPage(allOrders, query.until, query.limit),
          evidence: evidence(`ambiguous-order-page-${reads}`),
        })
      },
    }
    const failure = await Effect.runPromise(readStableBrokerSnapshot(read, Effect.succeed(cut)).pipe(Effect.flip))
    expect(failure).toMatchObject({
      operation: 'pagination',
      failure: { _tag: 'Pagination', reason: 'OrderCursorDidNotAdvance' },
    })
    expect(reads).toBe(1)
  })

  test('reads every broker page before persisting and binds fills to their orders', async () => {
    const cut = utcInstantFromEpochMillis(1_000)
    const allOrders = Array.from({ length: 501 }, (_, index) =>
      index < 101 ? order(index) : { ...order(index), status: BrokerOrderStatus.New, filledQuantityAtoms: '0' },
    )
    const allFills = Array.from({ length: 101 }, (_, index) => fill(index, allOrders[index]))
    const orderCursors: Array<string | undefined> = []
    const fillCursors: Array<string | undefined> = []
    const read: BrokerReadShape = {
      ...emptyRead(),
      orders: (query = {}) => {
        orderCursors.push(query.until)
        return Effect.succeed({
          value: descendingOrderPage(allOrders, query.until, query.limit),
          evidence: evidence(`orders-${orderCursors.length}`),
        })
      },
      fillActivities: (query = {}) => {
        fillCursors.push(query.pageToken)
        const items = query.pageToken === undefined ? allFills.slice(0, 100) : allFills.slice(100)
        return Effect.succeed({
          value: {
            items,
            ...(query.pageToken === undefined ? { nextPageToken: allFills[99].activityId } : {}),
          },
          evidence: evidence(`fills-${fillCursors.length}`),
        })
      },
    }
    const control: StoreControl = { writes: 0, reconciliations: [], restrictions: [] }

    const result = await Effect.runPromise(provide(read, makeStore(control), fence, Effect.succeed(cut)))

    expect(orderCursors).toEqual([cut, allOrders[2].submittedAt, cut, allOrders[2].submittedAt])
    expect(fillCursors).toEqual([undefined, allFills[99].activityId, undefined, allFills[99].activityId])
    expect(control.reconciliations).toHaveLength(1)
    expect(control.reconciliations[0].orders).toHaveLength(501)
    expect(control.reconciliations[0].fills).toHaveLength(101)
    expect(control.reconciliations[0].orders.filter((value) => value.intentId === hash('intent'))).toHaveLength(1)
    expect(control.reconciliations[0].fills[0].intentId).toBe(hash('intent'))
    expect(result.brokerState.orders.map((candidate) => candidate.brokerOrderId)).toEqual(
      allOrders.map((candidate) => candidate.brokerOrderId).sort(),
    )
    expect(result.brokerState.unknownOrderCount).toBe(500)
    const stateHash = Result.getOrThrow(reconciledStateHash(result.brokerState))
    expect(result.report.reconciliation.expectedHash).toBe(stateHash)
    expect(result.report.reconciliation.observedHash).toBe(stateHash)
    expect(result.brokerState.reconciliation).toEqual(result.report.reconciliation)
    expect(result.riskContext).toMatchObject({
      authority: null,
      authorityObservedAt: null,
      unknownMutationCount: 0,
    })
    expect(control.restrictions).toEqual([])
  })

  test.each([false, true])(
    'reconciles a protection child repeated across a full history page; conflicting=%s',
    async (conflicting) => {
      const cut = '2026-11-10T16:49:33.150Z'
      const parentSubmittedAt = '2026-10-30T13:39:55.166114Z'
      const childSubmittedAt = '2026-10-30T13:39:55.158403Z'
      const parentOrder = {
        ...order(2_000),
        createdAt: parentSubmittedAt,
        updatedAt: '2026-10-30T13:40:00.000Z',
        submittedAt: parentSubmittedAt,
        orderClass: OrderClass.Bracket,
        orderType: BrokerOrderType.Limit,
        limitPriceMicros: '100000000',
      }
      const children: readonly BrokerOrder[] = [BrokerOrderType.StopLimit, BrokerOrderType.Limit].map(
        (orderType, index) => ({
          ...parentOrder,
          brokerOrderId: `protection-child-${index}`,
          clientOrderId: `protection-client-${index}`,
          parentBrokerOrderId: parentOrder.brokerOrderId,
          createdAt: childSubmittedAt,
          updatedAt: '2026-10-30T13:55:18.637306Z',
          canceledAt: '2026-10-30T13:55:18.637306Z',
          submittedAt: childSubmittedAt,
          orderClass: OrderClass.Simple,
          orderType,
          side: BrokerSide.Sell,
          status: BrokerOrderStatus.Canceled,
          filledQuantityAtoms: '0',
          limitPriceMicros: index === 0 ? '89000000' : '110000000',
          ...(index === 0 ? { stopPriceMicros: '90000000' } : {}),
        }),
      )
      const parent = { ...parentOrder, legs: children }
      const stop = children[0]!
      const { parentBrokerOrderId: _parent, ...flatStop } = stop
      const standalone = { ...flatStop, ...(conflicting ? { limitPriceMicros: '88000000' } : {}) }
      const deferred = { ...order(2_001), status: BrokerOrderStatus.Canceled, filledQuantityAtoms: '0' }
      const newer = Array.from({ length: 496 }, (_, index) => ({
        ...order(index),
        submittedAt: utcInstantFromEpochMillis(Date.parse(parentSubmittedAt) + 1_000 + index),
        status: BrokerOrderStatus.Canceled,
        filledQuantityAtoms: '0',
      })).reverse()
      // Alpaca counts both nested legs toward 500. The old group is deferred, while the
      // child submitted 7.711ms before its retained parent reappears below the next cursor.
      const firstPage = [...newer, parent, deferred]
      expect(firstPage.reduce((count, row) => count + 1 + (row.legs?.length ?? 0), 0)).toBe(500)
      const cursors: Array<string | undefined> = []
      const fee = { accountId, activityId: 'retained-fee', date: '2026-10-30', netAmountMicros: '-230000' }
      const read: BrokerReadShape = {
        ...emptyRead(cut),
        orders: (query = {}) => {
          cursors.push(query.until)
          expect(query).toMatchObject({ direction: SortDirection.Descending, limit: 500 })
          expect(query.after).toBeUndefined()
          const rows = query.until === cut ? firstPage : [standalone, deferred]
          const pageAt = utcInstantFromEpochMillis(Date.parse(cut) + cursors.length)
          return Effect.succeed({
            value: rows.map((row) => ({
              ...row,
              observedAt: pageAt,
              ...(row.legs === undefined ? {} : { legs: row.legs.map((child) => ({ ...child, observedAt: pageAt })) }),
            })),
            evidence: evidence(`overlap-page-${cursors.length}`, pageAt),
          })
        },
        fillActivities: () =>
          Effect.succeed({
            value: { items: [{ ...fill(2_000, parent), transactionTime: parent.updatedAt }] },
            evidence: evidence('retained-fill', cut),
          }),
        feeActivities: () => Effect.succeed({ value: { items: [fee] }, evidence: evidence('retained-fee', cut) }),
      }
      const control: StoreControl = { writes: 0, reconciliations: [], restrictions: [] }
      const intentId = hash('protection-intent')
      const store: TestStore = {
        ...makeStore(control, true, cut),
        bindings: () =>
          Effect.succeed([
            {
              intentId,
              clientOrderId: parent.clientOrderId,
              symbol: parent.symbol,
              quantityAtoms: parent.quantityAtoms!,
              protection: {
                _tag: 'Bracket' as const,
                stopPriceMicros: '90000000',
                stopLimitPriceMicros: '89000000',
                profitLimitPriceMicros: '110000000',
              },
            },
          ]),
      }
      const result = await Effect.runPromise(provide(read, store, fence, Effect.succeed(cut)).pipe(Effect.result))
      expect(cursors).toEqual([cut, parentSubmittedAt, cut, parentSubmittedAt])
      if (conflicting) {
        expect(Result.isFailure(result) && result.failure).toMatchObject({
          failure: {
            _tag: 'Validation',
            reason: 'UnexpectedOrderEvent',
            detail: 'conflicting standalone protection child',
          },
        })
        expect(control.writes).toBe(0)
        expect(control.reconciliations).toEqual([])
        expect(control.restrictions).toEqual(['reconciliation pass incomplete'])
      } else {
        expect(Result.isSuccess(result)).toBe(true)
        expect(control.reconciliations).toHaveLength(1)
        const persisted = control.reconciliations[0]!
        expect(persisted.orders).toHaveLength(500)
        expect(new Set(persisted.orders.map((row) => row.brokerOrderId)).size).toBe(500)
        expect(persisted.orders.filter((row) => row.intentId === intentId)).toHaveLength(3)
        expect(persisted.orders.find((row) => row.brokerOrderId === stop.brokerOrderId)).toMatchObject({
          intentId,
          parentBrokerOrderId: parent.brokerOrderId,
          limitPriceMicros: stop.limitPriceMicros,
          observedAt: utcInstantFromEpochMillis(Date.parse(cut) + 3),
        })
        expect(persisted.fills).toHaveLength(1)
        expect(persisted.fills[0]).toMatchObject({ intentId, brokerOrderId: parent.brokerOrderId, fillId: 'fill-2000' })
        expect(persisted.fees.map((row) => row.value)).toEqual([fee])
        expect(control.restrictions).toEqual([])
      }
    },
  )

  test('preserves causal broker read order and clock cutoffs', async () => {
    let accountReads = 0
    let positionReads = 0
    let orderReads = 0
    let fillReads = 0
    const orderCutoffs: Array<string | undefined> = []
    const fillCutoffs: Array<string | undefined> = []
    const read: BrokerReadShape = {
      ...emptyRead(),
      account: Effect.gen(function* () {
        expect(orderReads).toBe(1)
        expect(fillReads).toBe(1)
        accountReads += 1
        yield* TestClock.adjust(100)
        return { value: account, evidence: evidence('account') }
      }),
      positions: Effect.sync(() => {
        expect(orderReads).toBe(1)
        expect(fillReads).toBe(1)
        positionReads += 1
        return { value: [], evidence: evidence('positions') }
      }),
      orders: (query = {}) =>
        Effect.sync(() => {
          orderReads += 1
          orderCutoffs.push(query.until)
          if (orderReads === 1) {
            expect(accountReads).toBe(0)
            expect(positionReads).toBe(0)
          } else {
            expect(accountReads).toBe(1)
            expect(positionReads).toBe(1)
          }
          return { value: [], evidence: evidence(`orders-${orderReads}`) }
        }),
      fillActivities: (query = {}) =>
        Effect.sync(() => {
          fillReads += 1
          fillCutoffs.push(query.until)
          if (fillReads === 1) {
            expect(accountReads).toBe(0)
            expect(positionReads).toBe(0)
          } else {
            expect(accountReads).toBe(1)
            expect(positionReads).toBe(1)
          }
          return { value: { items: [] }, evidence: evidence(`fills-${fillReads}`) }
        }),
    }
    const control: StoreControl = { writes: 0, reconciliations: [], restrictions: [] }

    const result = await Effect.runPromise(
      provide(read, makeStore(control), fence, currentUtcInstant).pipe((self) =>
        provideTestLayer(self, TestClock.layer()),
      ),
    )

    expect(orderCutoffs).toEqual(['1970-01-01T00:00:00.000Z', '1970-01-01T00:00:00.100Z'])
    expect(fillCutoffs).toEqual(orderCutoffs)
    expect(control.reconciliations).toHaveLength(1)
    expect(control.reconciliations[0].reconciledAt).toBe('1970-01-01T00:00:00.100Z')
    expect(result.report.reconciliation.reconciledAt).toBe('1970-01-01T00:00:00.100Z')
  })

  test('rejects historical fills on an uninitialized account before ingesting broker state', async () => {
    const existingOrder = order(0)
    const existingFill = fill(0, existingOrder)
    const read: BrokerReadShape = {
      ...emptyRead(),
      orders: () => Effect.succeed({ value: [existingOrder], evidence: evidence('orders') }),
      fillActivities: () => Effect.succeed({ value: { items: [existingFill] }, evidence: evidence('fills') }),
    }
    const control: StoreControl = { writes: 0, reconciliations: [], restrictions: [] }

    const failure = await Effect.runPromise(provide(read, makeStore(control, false)).pipe(Effect.flip))

    expect(failure).toBeInstanceOf(ReconciliationError)
    expect(failure).toMatchObject({
      _tag: 'ReconciliationError',
      operation: 'snapshot',
      message: 'broker account has fill history before Bayn established an opening cash baseline',
      failure: {
        _tag: 'Snapshot',
        reason: 'AccountBaselineMissing',
      },
    })
    expect(control.writes).toBe(0)
    expect(control.reconciliations).toEqual([])
    expect(control.restrictions).toEqual(['reconciliation pass incomplete'])
  })

  test('fails closed before persistence when an order omits submitted_at', async () => {
    const pendingOrder = (({ submittedAt: _submittedAt, ...orderWithoutSubmittedAt }) => orderWithoutSubmittedAt)(
      order(0),
    )
    const read: BrokerReadShape = {
      ...emptyRead(),
      orders: () => Effect.succeed({ value: [pendingOrder], evidence: evidence('orders') }),
    }
    const control: StoreControl = { writes: 0, reconciliations: [], restrictions: [] }

    const failure = await Effect.runPromise(provide(read, makeStore(control)).pipe(Effect.flip))

    expect(failure).toMatchObject({
      _tag: 'ReconciliationError',
      operation: 'pagination',
      message: `Alpaca order ${pendingOrder.brokerOrderId} is missing submitted_at`,
      failure: {
        _tag: 'Pagination',
        reason: 'OrderSubmittedAtMissing',
      },
    })
    expect(control.writes).toBe(0)
    expect(control.reconciliations).toEqual([])
    expect(control.restrictions).toEqual(['reconciliation pass incomplete'])
  })

  test('retains the exact typed cause of a normalization failure', async () => {
    const malformedOrder = { ...order(0), extendedHours: true, filledQuantityAtoms: '0' }
    const read: BrokerReadShape = {
      ...emptyRead(),
      orders: () => Effect.succeed({ value: [malformedOrder], evidence: evidence('orders') }),
    }
    const control: StoreControl = { writes: 0, reconciliations: [], restrictions: [] }

    const failure = await Effect.runPromise(provide(read, makeStore(control)).pipe(Effect.flip))

    expect(failure).toBeInstanceOf(ReconciliationError)
    if (!(failure instanceof ReconciliationError) || failure.failure?._tag !== 'Normalization') {
      throw new Error('expected a reconciliation normalization failure')
    }
    expect(failure).toMatchObject({
      _tag: 'ReconciliationError',
      operation: 'normalization',
      message: `extended hours require a stock LIMIT with DAY or GTC for ${malformedOrder.brokerOrderId}`,
      failure: {
        _tag: 'Normalization',
        stage: 'order',
        identity: malformedOrder.brokerOrderId,
        error: {
          _tag: 'ExtendedHoursUnsupported',
          brokerOrderId: malformedOrder.brokerOrderId,
        },
      },
    })
    expect(failure.cause).toEqual({
      _tag: 'ExtendedHoursUnsupported',
      brokerOrderId: malformedOrder.brokerOrderId,
    })
    expect(control.writes).toBe(0)
    expect(control.reconciliations).toEqual([])
    expect(control.restrictions).toEqual(['reconciliation pass incomplete'])
  })

  test('returns a closed duplicate-client validation reason', async () => {
    const first = order(0)
    const duplicateClient = { ...order(1), clientOrderId: first.clientOrderId }
    const read: BrokerReadShape = {
      ...emptyRead(),
      orders: () => Effect.succeed({ value: [duplicateClient, first], evidence: evidence('orders') }),
      fillActivities: () =>
        Effect.succeed({ value: { items: [fill(0, first), fill(1, duplicateClient)] }, evidence: evidence('fills') }),
    }
    const control: StoreControl = { writes: 0, reconciliations: [], restrictions: [] }

    const failure = await Effect.runPromise(provide(read, makeStore(control)).pipe(Effect.flip))

    expect(failure).toBeInstanceOf(ReconciliationError)
    if (!(failure instanceof ReconciliationError) || failure.failure?._tag !== 'Validation') {
      throw new Error('expected a reconciliation validation failure')
    }
    expect(failure).toMatchObject({
      _tag: 'ReconciliationError',
      operation: 'normalization',
      message: `duplicate broker client order ID ${first.clientOrderId}`,
      failure: {
        _tag: 'Validation',
        reason: 'DuplicateBrokerClientOrderId',
        detail: `duplicate broker client order ID ${first.clientOrderId}`,
      },
    })
    expect(control.writes).toBe(0)
    expect(control.reconciliations).toEqual([])
    expect(control.restrictions).toEqual(['reconciliation pass incomplete'])
  })

  test('orders fills by normalized instants before accounting', async () => {
    const earlierOrder = { ...order(0), submittedAt: '2026-07-22T12:00:00.000Z' }
    const laterOrder = { ...order(1), submittedAt: '2026-07-22T12:00:01.000Z' }
    const earlierFill = {
      ...fill(0, earlierOrder),
      activityId: 'fill-z',
      transactionTime: '2026-07-22T12:00:00.1Z',
    }
    const laterFill = {
      ...fill(1, laterOrder),
      activityId: 'fill-a',
      transactionTime: '2026-07-22T12:00:00.100001Z',
    }
    const read: BrokerReadShape = {
      ...emptyRead(),
      orders: () => Effect.succeed({ value: [laterOrder, earlierOrder], evidence: evidence('orders') }),
      fillActivities: () => Effect.succeed({ value: { items: [laterFill, earlierFill] }, evidence: evidence('fills') }),
    }
    const control: StoreControl = { writes: 0, reconciliations: [], restrictions: [] }

    await Effect.runPromise(provide(read, makeStore(control)))

    expect(control.reconciliations).toHaveLength(1)
    expect(control.reconciliations[0].fills.map((candidate) => candidate.fillId)).toEqual([
      earlierFill.activityId,
      laterFill.activityId,
    ])
  })

  test('reconciles a repeated snapshot without reingesting completed orders and fills', async () => {
    const brokerOrder = order(0)
    const brokerFill = fill(0, brokerOrder)
    const read: BrokerReadShape = {
      ...emptyRead(),
      orders: () => Effect.succeed({ value: [brokerOrder], evidence: evidence('orders') }),
      fillActivities: () => Effect.succeed({ value: { items: [brokerFill] }, evidence: evidence('fills') }),
    }
    const control: StoreControl = { writes: 0, reconciliations: [], restrictions: [] }
    const store = makeStore(control)

    await Effect.runPromise(provide(read, store))
    const firstPassWrites = control.writes
    control.recordedHistory = true
    await Effect.runPromise(provide(read, store))

    expect(firstPassWrites).toBe(6)
    expect(control.writes - firstPassWrites).toBe(4)
    expect(control.reconciliations).toHaveLength(2)
    expect(control.reconciliations[1].fills).toEqual(control.reconciliations[0].fills)
    expect(control.reconciliations[0]).toHaveProperty('ledgerPostingRequired', true)
    expect(control.reconciliations[1]).toHaveProperty('ledgerPostingRequired', false)
  })

  test('does not report a completed reconciliation when accounting verification fails', async () => {
    const brokerOrder = order(0)
    const read: BrokerReadShape = {
      ...emptyRead(),
      orders: () => Effect.succeed({ value: [brokerOrder], evidence: evidence('orders') }),
      fillActivities: () => Effect.succeed({ value: { items: [fill(0, brokerOrder)] }, evidence: evidence('fills') }),
    }
    const control: StoreControl = { writes: 0, reconciliations: [], restrictions: [], recordedHistory: true }
    const failure = new ExecutionStoreError({
      operation: 'account',
      failure: 'conflict',
      message: 'stored accounting plan differs from deterministic replay',
    })
    const store: TestStore = {
      ...makeStore(control),
      reconcile: (_, snapshot) => snapshot.pipe(Effect.andThen(Effect.fail(failure))),
    }

    const exit = await Effect.runPromiseExit(provide(read, store))

    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      const failures = exit.cause.reasons.flatMap((reason) => (Cause.isFailReason(reason) ? [reason.error] : []))
      expect(failures).toEqual([failure])
    }
    expect(control.reconciliations).toEqual([])
    expect(control.restrictions).toEqual(['reconciliation pass incomplete'])
  })

  test('fails a duplicate page before any durable write or false resolution', async () => {
    const duplicate = fill(0)
    const read: BrokerReadShape = {
      ...emptyRead(),
      fillActivities: () =>
        Effect.succeed({
          value: { items: [duplicate], nextPageToken: duplicate.activityId },
          evidence: evidence('duplicate-fill'),
        }),
    }
    const control: StoreControl = { writes: 0, reconciliations: [], restrictions: [] }

    const failure = await Effect.runPromise(provide(read, makeStore(control)).pipe(Effect.flip))
    expect(failure).toBeInstanceOf(ReconciliationError)
    expect(failure).toMatchObject({
      failure: {
        _tag: 'Pagination',
        reason: 'DuplicateFill',
      },
    })
    expect(control.writes).toBe(0)
    expect(control.reconciliations).toEqual([])
    expect(control.restrictions).toEqual(['reconciliation pass incomplete'])
  })

  test('retains current UTC-day crypto fees through daily pagination and stable capture', async () => {
    const cut = '2026-10-15T09:56:00.000Z'
    const fees = [
      {
        accountId,
        activityId: 'same-day-coin',
        date: '2026-10-15',
        netAmountMicros: '0',
        coinDebit: { symbol: 'ETH/USD', quantityAtoms: '82708', priceAtoms: '2364150000000' },
      },
      {
        accountId,
        activityId: 'same-day-cash',
        date: '2026-10-15',
        netAmountMicros: '-200000',
        cryptoCashFee: true as const,
      },
    ] as const
    let reads = 0
    const read: BrokerReadShape = {
      ...emptyRead(cut),
      feeActivities: (query) => {
        reads += 1
        // Observed PAPER behavior: timestamp-bounded non-trade reads omit current-day CFEE receipts.
        const items = Object.hasOwn(query ?? {}, 'until') ? [] : [fees[query?.pageToken === undefined ? 0 : 1]]
        return Effect.succeed({
          value: {
            items,
            ...(items.length > 0 && query?.pageToken === undefined ? { nextPageToken: 'same-day-coin' } : {}),
          },
          evidence: { ...evidence('current-day-fees'), observedAt: cut },
        })
      },
    }
    const control: StoreControl = { writes: 0, reconciliations: [], restrictions: [] }
    await Effect.runPromise(provide(read, makeStore(control, true, cut), fence, Effect.succeed(cut)))
    expect(control.reconciliations[0]?.fees.map((row) => row.value)).toEqual([...fees])
    expect(reads).toBe(4)
    expect(control.restrictions).toEqual([])
  })

  test('recaptures late fee postings before persisting an account snapshot', async () => {
    let reads = 0
    const cut = '2026-07-22T12:00:00.000Z'
    const fee = { accountId: account.id, activityId: 'fee-1', date: '2026-07-22', netAmountMicros: '-230000' }
    const read: BrokerReadShape = {
      ...emptyRead(cut),
      feeActivities: () => {
        reads += 1
        return Effect.succeed({
          value: { items: reads === 1 ? [] : [fee] },
          evidence: { ...evidence(`fees-${reads}`), observedAt: '2026-07-22T12:00:00.000Z' },
        })
      },
    }
    const control: StoreControl = { writes: 0, reconciliations: [], restrictions: [] }
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(cut))
          const fiber = yield* provide(read, makeStore(control, true, cut), fence, currentUtcInstant).pipe(
            Effect.forkScoped({ startImmediately: true }),
          )
          yield* TestClock.adjust(500)
          yield* Fiber.join(fiber)
        }),
      ).pipe((self) => provideTestLayer(self, TestClock.layer())),
    )
    expect(reads).toBe(4)
    expect(control.reconciliations[0]?.fees.map((item) => item.value)).toEqual([fee])
    expect(control.restrictions).toEqual([])
  })

  test.each([1, 101, 10_001])(
    'retains %d available fee settlements excluded by the provider creation-time filter',
    async (count) => {
      const cut = '2026-10-15T08:00:00.000Z'
      const fees = Array.from({ length: count }, (_, index) => ({
        accountId,
        activityId: `available-fee-${String(index).padStart(3, '0')}`,
        date: '2026-10-15',
        netAmountMicros: '-230000',
      }))
      const feeEvidence = { ...evidence('available-fee'), observedAt: cut }
      const read: BrokerReadShape = {
        ...emptyRead(),
        feeActivities: (query) => {
          const start =
            query?.pageToken === undefined ? 0 : fees.findIndex((fee) => fee.activityId === query.pageToken) + 1
          const items = Object.hasOwn(query ?? {}, 'until') ? [] : fees.slice(start, start + 100)
          const last = items.at(-1)
          return Effect.succeed({
            value: {
              items,
              ...(items.length === 100 && last !== undefined ? { nextPageToken: last.activityId } : {}),
            },
            evidence: feeEvidence,
          })
        },
      }

      const snapshot = await Effect.runPromise(readStableBrokerSnapshot(read, Effect.succeed(cut)))
      expect(snapshot.history.fees).toEqual(fees.map((value) => ({ value, evidence: feeEvidence })))
    },
  )

  test.each([
    { name: 'duplicate', date: '2026-10-15', count: 2, message: 'fee history repeated an activity identity' },
    {
      name: 'future UTC-day',
      date: '2026-10-16',
      count: 1,
      message: 'fee history contains a date after its UTC capture cut',
    },
  ])('rejects $name fee history before accounting', async ({ date, count, message }) => {
    const cut = '2026-10-15T23:59:59.999Z'
    const fee = { accountId, activityId: 'fee-1', date, netAmountMicros: '-230000' }
    const read: BrokerReadShape = {
      ...emptyRead(),
      feeActivities: () =>
        Effect.succeed({
          value: { items: Array.from({ length: count }, () => fee) },
          evidence: evidence('fees', cut),
        }),
    }
    const control: StoreControl = { writes: 0, reconciliations: [], restrictions: [] }
    const failure = await Effect.runPromise(
      provide(read, makeStore(control), fence, Effect.succeed(cut)).pipe(Effect.flip),
    )
    expect(failure).toMatchObject({ message, failure: { _tag: 'Pagination', reason: 'InvalidFeeHistory' } })
    expect(control.writes).toBe(0)
    expect(control.restrictions).toEqual(['reconciliation pass incomplete'])
  })

  test('recaptures a broker mutation that races the account snapshot before persisting', async () => {
    const racedOrder = order(0)
    const racedFill = fill(0, racedOrder)
    let orderReads = 0
    let fillReads = 0
    const read: BrokerReadShape = {
      ...emptyRead(),
      orders: () => {
        orderReads += 1
        return Effect.succeed({
          value: orderReads === 1 ? [] : [racedOrder],
          evidence: evidence(`orders-${orderReads}`),
        })
      },
      fillActivities: () => {
        fillReads += 1
        return Effect.succeed({
          value: { items: fillReads === 1 ? [] : [racedFill] },
          evidence: evidence(`fills-${fillReads}`),
        })
      },
    }
    const control: StoreControl = { writes: 0, reconciliations: [], restrictions: [] }

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fiber = yield* provide(read, makeStore(control)).pipe(Effect.forkScoped({ startImmediately: true }))
          yield* TestClock.adjust(500)
          yield* Fiber.join(fiber)
        }),
      ).pipe((self) => provideTestLayer(self, TestClock.layer())),
    )

    expect(orderReads).toBe(4)
    expect(fillReads).toBe(4)
    expect(control.reconciliations).toHaveLength(1)
    expect(control.restrictions).toEqual([])
  })
  test.each([false, true])('waits for broker fill activity convergence; permanent=%s', async (permanent) => {
    let fillReads = 0
    const sourceOrder = order(0)
    const sourceFill = fill(0, sourceOrder)
    const control: StoreControl = { writes: 0, reconciliations: [], restrictions: [] }
    const read: BrokerReadShape = {
      ...emptyRead(),
      orders: () => Effect.succeed({ value: [sourceOrder], evidence: evidence('order') }),
      fillActivities: () =>
        Effect.sync(() => {
          fillReads += 1
          expect(control.writes).toBe(0)
          return { value: { items: permanent || fillReads <= 2 ? [] : [sourceFill] }, evidence: evidence('fills') }
        }),
    }
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fiber = yield* provide(read, makeStore(control)).pipe(
            Effect.result,
            Effect.forkScoped({ startImmediately: true }),
          )
          yield* TestClock.adjust(1000)
          return yield* Fiber.join(fiber)
        }),
      ).pipe((self) => provideTestLayer(self, TestClock.layer())),
    )
    if (permanent) {
      expect(Result.isFailure(result)).toBe(true)
      expect(fillReads).toBe(6)
      expect(control.writes).toBe(0)
      expect(control.restrictions).toEqual(['reconciliation pass incomplete'])
    } else {
      expect(Result.isSuccess(result)).toBe(true)
      expect(fillReads).toBe(4)
      expect(control.reconciliations).toHaveLength(1)
      expect(control.restrictions).toEqual([])
    }
  })

  test('returns exact history materialization and canonicalization failures without defecting', async () => {
    const materializationDefect = new Error('hostile broker order asset access')
    const hostileOrder = Object.defineProperty({ ...order(0) }, 'assetId', {
      enumerable: true,
      get: () => {
        throw materializationDefect
      },
    }) as BrokerOrder
    const malformedOrder = { ...order(1), clientOrderId: '\ud800' }

    const cases = [
      {
        input: hostileOrder,
        expected: {
          message: 'broker before history materialization failed',
          cause: materializationDefect,
          error: { _tag: 'HistoryMaterializationFailed', cause: materializationDefect },
        },
      },
      {
        input: malformedOrder,
        expected: {
          message: 'broker before history canonicalization failed',
          cause: {
            _tag: 'CanonicalJsonFailure',
            path: '$.orders[0].clientOrderId',
            reason: 'invalid-unicode-surrogate',
            actualType: 'string',
          },
          error: {
            _tag: 'HistoryCanonicalizationFailed',
            cause: {
              _tag: 'CanonicalJsonFailure',
              path: '$.orders[0].clientOrderId',
              reason: 'invalid-unicode-surrogate',
              actualType: 'string',
            },
          },
        },
      },
    ] as const

    for (const testCase of cases) {
      const read: BrokerReadShape = {
        ...emptyRead(),
        orders: () => Effect.succeed({ value: [testCase.input], evidence: evidence('hostile-order') }),
      }
      const control: StoreControl = { writes: 0, reconciliations: [], restrictions: [] }

      const failure = await Effect.runPromise(provide(read, makeStore(control)).pipe(Effect.flip))

      expect(failure).toMatchObject({
        _tag: 'ReconciliationError',
        operation: 'snapshot',
        message: testCase.expected.message,
        cause: testCase.expected.cause,
        failure: {
          _tag: 'HistoryHash',
          side: 'before',
          error: testCase.expected.error,
        },
      })
      expect(control.writes).toBe(0)
      expect(control.reconciliations).toEqual([])
      expect(control.restrictions).toEqual(['reconciliation pass incomplete'])
    }
  })

  test('reads complete fill history beyond ten thousand rows', async () => {
    const orders = Array.from({ length: 10_001 }, (_, i) => ({
      ...order(i),
      submittedAt: utcInstantFromEpochMillis(i - 10_001),
    }))
    const fills = orders.map((row, index) => fill(index, row))
    const read: BrokerReadShape = {
      ...emptyRead(),
      orders: (query = {}) =>
        Effect.succeed({ value: descendingOrderPage(orders, query.until, query.limit), evidence: evidence('orders') }),
      fillActivities: (query = {}) => {
        const offset =
          query.pageToken === undefined ? 0 : fills.findIndex((row) => row.activityId === query.pageToken) + 1
        const items = fills.slice(offset, offset + (query.pageSize ?? 100))
        const last = items.at(-1)
        return Effect.succeed({
          value: {
            items,
            ...(offset + items.length < fills.length && last !== undefined ? { nextPageToken: last.activityId } : {}),
          },
          evidence: evidence(`fill-page-${offset}`),
        })
      },
    }
    const snapshot = await Effect.runPromise(readStableBrokerSnapshot(read, Effect.succeed(observedAt)))
    expect(snapshot.history.fills.map(({ value }) => value)).toEqual(fills)
  })

  test('keeps persistence and containment in distinct writer-fence transactions', async () => {
    const control: StoreControl = { writes: 0, reconciliations: [], restrictions: [] }
    const transactionEvents: string[] = []
    let transactionDepth = 0
    const writerFence: WriterFenceService = {
      check: Effect.void,
      transaction: (effect) =>
        Effect.sync(() => {
          transactionDepth += 1
          transactionEvents.push('begin')
        }).pipe(
          Effect.andThen(effect),
          Effect.ensuring(
            Effect.sync(() => {
              transactionEvents.push('end')
              transactionDepth -= 1
            }),
          ),
        ),
    }
    const insideTransaction = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.sync(() => {
        expect(transactionDepth).toBe(1)
      }).pipe(Effect.andThen(effect))
    const baseStore = makeStore(control)
    const persistenceFailure = new ExecutionStoreError({
      operation: 'reconciliation',
      failure: 'query',
      message: 'injected reconciliation write failure',
    })
    const store: TestStore = {
      ...baseStore,
      ingest: (input) => insideTransaction(baseStore.ingest(input)),
      retainCashReporting: (input) => insideTransaction(baseStore.retainCashReporting(input)),
      ingestPositions: (input) => insideTransaction(baseStore.ingestPositions(input)),
      completeHistory: (inputs) => insideTransaction(baseStore.completeHistory(inputs)),
      accountMany: (inputs) => insideTransaction(baseStore.accountMany(inputs)),
      value: (input) => insideTransaction(baseStore.value(input)),
      hasAccountBaseline: (id) =>
        Effect.sync(() => expect(transactionDepth).toBe(0)).pipe(Effect.andThen(baseStore.hasAccountBaseline(id))),
      bindings: (id) =>
        Effect.sync(() => expect(transactionDepth).toBe(0)).pipe(Effect.andThen(baseStore.bindings(id))),
      reconcile: (_, snapshot) =>
        writerFence.transaction(insideTransaction(snapshot)).pipe(
          Effect.andThen(writerFence.transaction(insideTransaction(Effect.fail(persistenceFailure)))),
          Effect.mapError(() => persistenceFailure),
        ),
      restrictAuthority: (reason, updatedAt) => insideTransaction(baseStore.restrictAuthority(reason, updatedAt)),
    }

    const exit = await Effect.runPromiseExit(provide(emptyRead(), store, writerFence))

    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      const failures = exit.cause.reasons.flatMap((reason) => (Cause.isFailReason(reason) ? [reason.error] : []))
      expect(failures).toEqual([persistenceFailure])
    }
    expect(transactionEvents).toEqual(Array.from({ length: 3 }, () => ['begin', 'end']).flat())
    expect(transactionDepth).toBe(0)
    expect(control.restrictions).toEqual(['reconciliation pass incomplete'])
  })

  test('retains both causes when authority restriction fails', async () => {
    const primaryFailure = new BrokerReadError({
      operation: 'account',
      kind: BrokerReadErrorKind.InvalidResponse,
      message: 'injected non-retryable read failure',
      retryable: false,
    })
    const containmentFailure = new ExecutionStoreError({
      operation: 'authority',
      failure: 'query',
      message: 'injected authority restriction failure',
    })
    const read: BrokerReadShape = {
      ...emptyRead(),
      account: Effect.fail(primaryFailure),
    }
    const control: StoreControl = { writes: 0, reconciliations: [], restrictions: [] }
    let restrictionAttempts = 0
    const store: TestStore = {
      ...makeStore(control),
      restrictAuthority: () =>
        Effect.sync(() => {
          restrictionAttempts += 1
        }).pipe(Effect.andThen(Effect.fail(containmentFailure))),
    }
    let transactions = 0
    const writerFence: WriterFenceService = {
      check: Effect.void,
      transaction: (effect) =>
        Effect.sync(() => {
          transactions += 1
        }).pipe(Effect.andThen(effect)),
    }

    const exit = await Effect.runPromiseExit(provide(read, store, writerFence))

    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      const failures = exit.cause.reasons.flatMap((reason) => (Cause.isFailReason(reason) ? [reason.error] : []))
      const containmentErrors = failures.filter(
        (failure): failure is ReconciliationError =>
          failure instanceof ReconciliationError && failure.failure?._tag === 'AuthorityRestrictionFailed',
      )
      expect(containmentErrors).toHaveLength(1)
      const containmentError = containmentErrors[0]
      if (containmentError?.failure?._tag !== 'AuthorityRestrictionFailed') {
        throw new Error('expected an authority restriction failure')
      }
      const reconciliationFailures = containmentError.failure.reconciliationCause.reasons.flatMap((reason) =>
        Cause.isFailReason(reason) ? [reason.error] : [],
      )
      const restrictionFailures = containmentError.failure.restrictionCause.reasons.flatMap((reason) =>
        Cause.isFailReason(reason) ? [reason.error] : [],
      )
      expect(reconciliationFailures).toContain(primaryFailure)
      expect(restrictionFailures).toContain(containmentFailure)
    }
    expect(restrictionAttempts).toBe(1)
    expect(transactions).toBe(1)
    expect(control.reconciliations).toEqual([])
  })

  test('propagates a defect after successful authority restriction', async () => {
    const defect = new Error('unexpected reconciliation defect')
    const read: BrokerReadShape = {
      ...emptyRead(),
      account: Effect.die(defect),
    }
    const control: StoreControl = { writes: 0, reconciliations: [], restrictions: [] }

    const exit = await Effect.runPromiseExit(provide(read, makeStore(control)))

    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      const defects = exit.cause.reasons.flatMap((reason) => (Cause.isDieReason(reason) ? [reason.defect] : []))
      expect(defects).toContain(defect)
    }
    expect(control.restrictions).toEqual(['reconciliation pass incomplete'])
    expect(control.reconciliations).toEqual([])
  })

  test('interrupts an in-flight read on shutdown without treating shutdown as a failed pass', async () => {
    const control: StoreControl = { writes: 0, reconciliations: [], restrictions: [] }
    const program = Effect.scoped(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>()
        const read: BrokerReadShape = {
          ...emptyRead(),
          account: Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
        }
        const fiber = yield* provide(read, makeStore(control)).pipe(Effect.forkScoped({ startImmediately: true }))
        yield* Deferred.await(started)
        yield* Fiber.interrupt(fiber)
      }),
    )

    await Effect.runPromise(program)
    expect(control.writes).toBe(0)
    expect(control.restrictions).toEqual([])
  })
})

describe('cursor-hint parallel order pagination', () => {
  const makeOrderList = (count: number, baseMs = Date.parse('2026-12-10T21:00:00.000Z'), prefix = 'ord') =>
    Array.from({ length: count }, (_, index): BrokerOrder => {
      const submittedAt = new Date(baseMs - index * 1_000).toISOString()
      return {
        accountId: account.id,
        brokerOrderId: `${prefix}-${index}`,
        clientOrderId: `client-${prefix}-${index}`,
        createdAt: submittedAt,
        submittedAt,
        assetId: 'asset-aapl',
        symbol: 'AAPL',
        assetClass: AssetClass.UsEquity,
        quantityAtoms: '1000000000',
        filledQuantityAtoms: '0',
        orderClass: OrderClass.Simple,
        orderType: BrokerOrderType.Limit,
        side: BrokerSide.Buy,
        timeInForce: BrokerTimeInForce.Day,
        limitPriceMicros: '100000000',
        status: BrokerOrderStatus.Canceled,
        extendedHours: false,
        observedAt: submittedAt,
      }
    })

  const makePaginatedRead = (
    getOrders: () => readonly BrokerOrder[],
    delayMs = 0,
  ): {
    readonly read: BrokerReadShape
    readonly stats: {
      inFlight: number
      maxInFlight: number
      requestedUntils: Array<string | undefined>
      reset: () => void
    }
  } => {
    const stats = {
      inFlight: 0,
      maxInFlight: 0,
      requestedUntils: [] as Array<string | undefined>,
      reset: () => {
        stats.inFlight = 0
        stats.maxInFlight = 0
        stats.requestedUntils = []
      },
    }
    const read: BrokerReadShape = {
      ...emptyRead(),
      orders: (query = {}) =>
        Effect.acquireUseRelease(
          Effect.sync(() => {
            stats.inFlight += 1
            stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight)
            stats.requestedUntils.push(query.until)
          }),
          () =>
            Effect.gen(function* () {
              if (delayMs > 0) yield* Effect.sleep(delayMs)
              const rows = getOrders()
                .filter((row) => query.until === undefined || (row.submittedAt ?? '') < query.until)
                .slice(0, query.limit ?? 500)
              return { value: rows, evidence: evidence(`orders-${stats.requestedUntils.length}`) }
            }),
          () =>
            Effect.sync(() => {
              stats.inFlight -= 1
            }),
        ),
    }
    return { read, stats }
  }

  test('overlaps the entire after sweep from before cursors and matches the sequential order set', async () => {
    const orders = makeOrderList(2_100)
    const { read, stats } = makePaginatedRead(() => orders, 100)
    const runWithClock = <A, E>(effect: Effect.Effect<A, E>) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* effect.pipe(Effect.forkChild({ startImmediately: true }))
          for (let step = 0; step < 20; step++) yield* TestClock.adjust(100)
          return yield* Fiber.join(fiber)
        }).pipe((self) => provideTestLayer(self, TestClock.layer())),
      )

    const hints = { orders: [] as readonly string[] }
    const cold = await runWithClock(
      TestClock.setTime(Date.parse('2026-12-10T22:00:00.000Z')).pipe(
        Effect.andThen(readBrokerSnapshotOnce(read, currentUtcInstant, undefined, undefined, hints)),
      ),
    )
    expect(cold.snapshot.history.orders.rows.map(({ value }) => value.brokerOrderId)).toEqual(
      orders.map((order) => order.brokerOrderId),
    )
    const original = hints.orders
    expect(original).toHaveLength(4)
    expect(stats.maxInFlight).toBe(5)

    stats.reset()
    const warm = await runWithClock(
      TestClock.setTime(Date.parse('2026-12-10T22:00:00.000Z')).pipe(
        Effect.andThen(readBrokerSnapshotOnce(read, currentUtcInstant, undefined, undefined, hints)),
      ),
    )
    expect(warm.snapshot.history.orders.rows.map(({ value }) => value.brokerOrderId)).toEqual(
      orders.map((order) => order.brokerOrderId),
    )
    expect(hints.orders).toEqual(original)
    expect(stats.maxInFlight).toBe(5)
    // 5 pages for before + 5 pages for after = 10 total requests (zero speculative waste).
    expect(stats.requestedUntils).toHaveLength(10)
  })

  test('reuses stable head anchors when page 0 shifts by 1 or 50 orders, and re-anchors cleanly past headroom', async () => {
    const initialOrders = makeOrderList(2_100)
    let activeOrders: readonly BrokerOrder[] = initialOrders
    const { read, stats } = makePaginatedRead(() => activeOrders, 50)
    const runWithClock = <A, E>(effect: Effect.Effect<A, E>) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* effect.pipe(Effect.forkChild({ startImmediately: true }))
          for (let step = 0; step < 25; step++) yield* TestClock.adjust(50)
          return yield* Fiber.join(fiber)
        }).pipe((self) => provideTestLayer(self, TestClock.layer())),
      )

    const hints = { orders: [] as readonly string[] }
    await runWithClock(
      TestClock.setTime(Date.parse('2026-12-10T22:00:00.000Z')).pipe(
        Effect.andThen(readBrokerSnapshotOnce(read, currentUtcInstant, undefined, undefined, hints)),
      ),
    )

    const original = hints.orders
    const makePrepended = (count: number): readonly BrokerOrder[] => [
      ...Array.from({ length: count }, (_, idx) => {
        const at = new Date(Date.parse('2026-12-10T21:05:00.000Z') + (count - idx) * 1_000).toISOString()
        return {
          ...initialOrders[0],
          brokerOrderId: `ord-newest-${count}-${idx}`,
          clientOrderId: `client-ord-newest-${count}-${idx}`,
          createdAt: at,
          submittedAt: at,
          observedAt: at,
        }
      }),
      ...initialOrders,
    ]

    // +1 new order: anchor[0] stays valid, both `before` and `after` run in 1 concurrent wave (0 wasted calls).
    activeOrders = makePrepended(1)
    stats.reset()
    const shifted1 = await runWithClock(
      TestClock.setTime(Date.parse('2026-12-10T22:00:00.000Z')).pipe(
        Effect.andThen(readBrokerSnapshotOnce(read, currentUtcInstant, undefined, undefined, hints)),
      ),
    )
    expect(shifted1.snapshot.history.orders.rows.map(({ value }) => value.brokerOrderId)).toEqual(
      activeOrders.map((order) => order.brokerOrderId),
    )
    expect(hints.orders).toEqual(original)
    expect(stats.requestedUntils).toHaveLength(10)
    expect(stats.maxInFlight).toBe(5)

    // +50 new orders (still within 80-order headroom): anchor[0] still splices with zero gaps/duplicates.
    activeOrders = makePrepended(50)
    stats.reset()
    const shifted50 = await runWithClock(
      TestClock.setTime(Date.parse('2026-12-10T22:00:00.000Z')).pipe(
        Effect.andThen(readBrokerSnapshotOnce(read, currentUtcInstant, undefined, undefined, hints)),
      ),
    )
    expect(shifted50.snapshot.history.orders.rows.map(({ value }) => value.brokerOrderId)).toEqual(
      activeOrders.map((order) => order.brokerOrderId),
    )
    expect(hints.orders).toEqual(original)
    expect(stats.requestedUntils).toHaveLength(10)
    expect(stats.maxInFlight).toBe(5)

    // +100 new orders (exceeds 80-order headroom): safely falls back, re-anchors, and parallelizes `after`.
    activeOrders = makePrepended(100)
    stats.reset()
    const shifted100 = await runWithClock(
      TestClock.setTime(Date.parse('2026-12-10T22:00:00.000Z')).pipe(
        Effect.andThen(readBrokerSnapshotOnce(read, currentUtcInstant, undefined, undefined, hints)),
      ),
    )
    expect(shifted100.snapshot.history.orders.rows.map(({ value }) => value.brokerOrderId)).toEqual(
      activeOrders.map((order) => order.brokerOrderId),
    )
    expect(hints.orders[0]).not.toBe(original[0])
    expect(stats.maxInFlight).toBe(5)
  })

  test('falls back sequentially on mid-list cursor divergence and tail continuation beyond hint length', async () => {
    const initialOrders = makeOrderList(2_100)
    let activeOrders: readonly BrokerOrder[] = initialOrders
    const { read } = makePaginatedRead(() => activeOrders)

    const hints = { orders: [] as readonly string[] }
    await Effect.runPromise(
      TestClock.setTime(Date.parse('2026-12-10T22:00:00.000Z')).pipe(
        Effect.andThen(readBrokerSnapshotOnce(read, currentUtcInstant, undefined, undefined, hints)),
        (self) => provideTestLayer(self, TestClock.layer()),
      ),
    )
    const original = hints.orders
    expect(original).toHaveLength(4)

    // Keep page 0 identical (same cursorHints[0]), insert an order inside page 1 to shift cursor 2,
    // and append 600 older tail orders so total spans 6 pages (beyond 4 cursor hints).
    const anchorOrder = initialOrders[600]
    const lastOrder = initialOrders.at(-1)
    if (anchorOrder?.submittedAt === undefined || lastOrder?.submittedAt === undefined) {
      throw new Error('expected anchor and tail orders with submittedAt')
    }
    const insertedAt = new Date(Date.parse(anchorOrder.submittedAt) + 500).toISOString()
    const insertedMidOrder: BrokerOrder = {
      ...anchorOrder,
      brokerOrderId: 'ord-mid-inserted',
      clientOrderId: 'client-ord-mid-inserted',
      createdAt: insertedAt,
      submittedAt: insertedAt,
      observedAt: insertedAt,
    }
    const tailBaseMs = Date.parse(lastOrder.submittedAt) - 1_000
    const tailOrders = makeOrderList(600, tailBaseMs, 'tail')
    activeOrders = [...initialOrders.slice(0, 600), insertedMidOrder, ...initialOrders.slice(600), ...tailOrders]

    const recovered = await Effect.runPromise(
      TestClock.setTime(Date.parse('2026-12-10T22:00:00.000Z')).pipe(
        Effect.andThen(readBrokerSnapshotOnce(read, currentUtcInstant, undefined, undefined, hints)),
        (self) => provideTestLayer(self, TestClock.layer()),
      ),
    )
    expect(recovered.snapshot.history.orders.rows.map(({ value }) => value.brokerOrderId)).toEqual(
      activeOrders.map((order) => order.brokerOrderId),
    )
    expect(hints.orders[0]).toBe(original[0])
    expect(hints.orders[1]).not.toBe(original[1])
    expect(hints.orders).toHaveLength(5)
  })

  test('fetches all six hinted production order pages in one concurrent wave and enforces previousHistoryHash', async () => {
    const orders = makeOrderList(3_029)
    const { read, stats } = makePaginatedRead(() => orders, 50)
    const runWithClock = <A, E>(effect: Effect.Effect<A, E>) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* effect.pipe(Effect.forkChild({ startImmediately: true }))
          for (let step = 0; step < 30; step += 1) yield* TestClock.adjust(50)
          return yield* Fiber.join(fiber)
        }).pipe((self) => provideTestLayer(self, TestClock.layer())),
      )

    const hints = { orders: [] as readonly string[] }
    const cold = await runWithClock(
      TestClock.setTime(Date.parse('2026-12-10T22:00:00.000Z')).pipe(
        Effect.andThen(readBrokerSnapshotOnce(read, currentUtcInstant, undefined, undefined, hints)),
      ),
    )
    expect(hints.orders).toHaveLength(6)
    expect(cold.historyHash).toMatch(/^[a-f0-9]{64}$/)
    stats.reset()

    const warm = await runWithClock(
      TestClock.setTime(Date.parse('2026-12-10T22:00:00.000Z')).pipe(
        Effect.andThen(
          readBrokerSnapshotOnce(read, currentUtcInstant, cold.snapshot.history, undefined, hints, cold.historyHash),
        ),
      ),
    )
    expect(warm.snapshot.history.orders.rows.map(({ value }) => value.brokerOrderId)).toEqual(
      orders.map((order) => order.brokerOrderId),
    )
    expect(warm.historyHash).toBe(cold.historyHash)
    // 1 first page + 6 hinted pages fetched together in a single wave.
    expect(stats.requestedUntils).toHaveLength(7)
    expect(stats.maxInFlight).toBe(7)

    // A mismatched prior hash must still fail closed with HistoryChanged.
    const tampered = await runWithClock(
      TestClock.setTime(Date.parse('2026-12-10T22:00:00.000Z')).pipe(
        Effect.andThen(
          readBrokerSnapshotOnce(read, currentUtcInstant, cold.snapshot.history, undefined, hints, '0'.repeat(64)).pipe(
            Effect.result,
          ),
        ),
      ),
    )
    expect(Result.isFailure(tampered)).toBe(true)
    if (Result.isFailure(tampered)) {
      expect(tampered.failure).toMatchObject({
        _tag: 'ReconciliationError',
        operation: 'snapshot',
        failure: { _tag: 'Snapshot', reason: 'HistoryChanged' },
      })
    }
  })

  test('rejects a settled order correction on the last page across the account bracket', async () => {
    const orders = makeOrderList(3_029)
    const { read, stats } = makePaginatedRead(() => orders)
    const at = '2026-12-10T22:00:00.000Z'
    const clock = Effect.succeed(at)
    const hints = { orders: [] as readonly string[] }
    await Effect.runPromise(readBrokerSnapshotOnce(read, clock, undefined, undefined, hints))
    stats.reset()
    const correction = await Effect.runPromise(
      readBrokerSnapshotOnce(
        {
          ...read,
          account: Effect.sync(() => {
            const last = orders.length - 1
            orders[last] = { ...orders[last]!, limitPriceMicros: '100000001' }
          }).pipe(Effect.andThen(read.account)),
        },
        clock,
        undefined,
        undefined,
        hints,
      ).pipe(Effect.result),
    )
    expect(stats.requestedUntils).toHaveLength(14)
    expect(correction).toMatchObject({ _tag: 'Failure', failure: { failure: { reason: 'HistoryChanged' } } })
  })
})

test('fee cursor hints overlap all five requests but cannot override a shifted or invalid page chain', async () => {
  const at = '2026-12-10T22:00:00.000Z'
  const fees: FeeActivity[] = Array.from({ length: 401 }, (_, index) => ({
    accountId,
    activityId: `fee-${index}`,
    date: '2026-12-10',
    netAmountMicros: '-1',
  }))
  const oldCursors = new Set(['fee-99', 'fee-199', 'fee-299', 'fee-399'])
  let calls = 0
  let inFlight = 0
  let peak = 0
  let rejectOldCursors = false
  let duplicate = false
  const read: BrokerReadShape = {
    ...emptyRead(at),
    feeActivities: (query) =>
      Effect.gen(function* () {
        calls++
        peak = Math.max(peak, ++inFlight)
        yield* Effect.sleep(50).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              inFlight--
            }),
          ),
        )
        const cursor = query?.pageToken
        if (cursor !== undefined && rejectOldCursors && oldCursors.has(cursor))
          return yield* new BrokerReadError({
            operation: 'fee-activities',
            kind: BrokerReadErrorKind.NotFound,
            message: 'old fee cursor',
            retryable: false,
          })
        const start = cursor === undefined ? 0 : fees.findIndex((fee) => fee.activityId === cursor) + 1
        const pageSize = query?.pageSize ?? 100
        const items = fees.slice(start, start + pageSize)
        if (duplicate && start > 0) items[0] = fees[0]!
        const nextPageToken = items.length === pageSize ? items.at(-1)!.activityId : undefined
        return {
          value: { items, ...(nextPageToken === undefined ? {} : { nextPageToken }) },
          evidence: evidence(cursor ?? 'first', at),
        }
      }),
  }
  const load = makeFeePageReader()(read)
  await Effect.runPromise(
    Effect.gen(function* () {
      const sample = Effect.gen(function* () {
        calls = peak = 0
        const fiber = yield* load.pipe(Effect.result, Effect.forkChild({ startImmediately: true }))
        for (let step = 0; step < 6; step++) yield* TestClock.adjust(50)
        return yield* Fiber.join(fiber)
      })
      const cold = Result.getOrThrow(yield* sample)
      expect(calls).toBe(5)
      expect(peak).toBe(1)
      expect(Result.getOrThrow(yield* sample)).toEqual(cold)
      expect(calls).toBe(5)
      expect(peak).toBe(5)

      fees.unshift({ ...fees[0]!, activityId: 'backdated-fee' })
      rejectOldCursors = true
      expect(Result.getOrThrow(yield* sample).map(({ value }) => value)).toEqual(fees)
      expect(peak).toBe(5)
      expect(calls).toBe(9)

      duplicate = true
      expect(yield* sample).toMatchObject({ _tag: 'Failure', failure: { failure: { reason: 'InvalidFeeHistory' } } })
    }).pipe((self) => provideTestLayer(self, TestClock.layer())),
  )
})

describe('immutable order tail caching', () => {
  const makeTestOrder = (id: string, submittedMs: number, overrides: Partial<BrokerOrder> = {}): BrokerOrder => {
    const at = new Date(submittedMs).toISOString()
    return {
      brokerOrderId: id,
      clientOrderId: `client-${id}`,
      accountId,
      assetId: 'asset-aapl',
      assetClass: AssetClass.UsEquity,
      symbol: 'AAPL',
      side: BrokerSide.Buy,
      quantityAtoms: '1000000000',
      filledQuantityAtoms: '0',
      orderClass: OrderClass.Simple,
      orderType: BrokerOrderType.Limit,
      timeInForce: BrokerTimeInForce.Day,
      extendedHours: false,
      status: BrokerOrderStatus.Canceled,
      limitPriceMicros: '100000000',
      createdAt: at,
      submittedAt: at,
      updatedAt: at,
      canceledAt: at,
      observedAt: at,
      ...overrides,
    }
  }

  test.each(['corrected', 'inserted', 'missing', 'missing-anchor', 'nested', 'later-page', 'reordered'] as const)(
    'paginates through the retained boundary when the overlap changes (%s)',
    async (change) => {
      const now = '2026-12-28T20:00:00.000Z'
      const old = Date.parse(now) - 48 * 60 * 60 * 1_000
      const orders = Array.from({ length: 1_200 }, (_, i) => makeTestOrder(`order-${i}`, old - i * 1_000))
      // The head retains 420 of 500 rows. The next full page defers its oldest timestamp group.
      const overlap = change === 'later-page' ? 919 : 420
      const parent = orders[overlap]!
      if (change === 'reordered') {
        orders[overlap + 1] = makeTestOrder('same-timestamp', old - overlap * 1_000)
      }
      if (change === 'nested') {
        orders[overlap] = {
          ...parent,
          orderClass: OrderClass.Bracket,
          legs: [makeTestOrder('child', old - overlap * 1_000, { parentBrokerOrderId: parent.brokerOrderId })],
        }
      }
      const read: BrokerReadShape = {
        ...emptyRead(now),
        orders: (query) => {
          const until = query?.until ?? now
          const value = orders.filter((row) => row.submittedAt! < until).slice(0, query?.limit)
          return Effect.succeed({ value, evidence: evidence(until, now) })
        },
      }
      const hints = { orders: [] as readonly string[] }
      const original = await Effect.runPromise(
        readBrokerSnapshotOnce(read, Effect.succeed(now), undefined, undefined, hints),
      )
      const tail = buildImmutableOrderTail({
        accountId,
        history: original.snapshot.history.orders,
        pageBoundaries: change === 'later-page' ? hints.orders.slice(1) : hints.orders,
        openOrders: [],
        verifiedAtIso: now,
      })
      expect(tail?.rows[0]?.value.brokerOrderId).toBe(parent.brokerOrderId)
      if (change === 'reordered') {
        orders.splice(overlap, 2, orders[overlap + 1]!, parent)
      } else if (change === 'inserted') {
        orders.splice(overlap, 0, makeTestOrder('late', old - overlap * 1_000 + 500))
      } else if (change === 'missing' || change === 'missing-anchor') {
        orders.splice(change === 'missing' ? overlap : overlap - 1, 1)
      } else if (change === 'nested') {
        const bracket = orders[overlap]!
        orders[overlap] = { ...bracket, legs: [{ ...bracket.legs![0]!, limitPriceMicros: '99000000' }] }
      } else {
        orders[overlap] = { ...parent, limitPriceMicros: '99000000' }
      }
      const fresh = await Effect.runPromise(readBrokerSnapshotOnce(read, Effect.succeed(now), undefined))
      const replay = await Effect.runPromise(
        readBrokerSnapshotOnce(
          read,
          Effect.succeed(now),
          undefined,
          undefined,
          hints,
          undefined,
          undefined,
          Effect.succeed({ value: [], evidence: evidence('open', now) }),
          undefined,
          tail,
        ),
      )
      expect(replay.historyHash).toBe(fresh.historyHash)
      expect(replay.snapshot.history.orders.rows.map(({ value }) => value.brokerOrderId)).toEqual(
        orders.map((order) => order.brokerOrderId),
      )
      expect(replay.tailUsed).toBe(false)
    },
  )

  test('retains only account-local, closed order lineages behind the anchor', () => {
    const now = '2026-12-28T20:00:00.000Z'
    const old = Date.parse(now) - 48 * 60 * 60 * 1_000
    const anchor = makeTestOrder('anchor', old)
    const child = makeTestOrder('stop', old - 2_000, {
      orderType: BrokerOrderType.StopLimit,
      parentBrokerOrderId: 'parent',
      replaces: 'prior',
    })
    const prior = makeTestOrder('prior', old - 3_000, {
      orderType: BrokerOrderType.StopLimit,
      status: BrokerOrderStatus.Replaced,
      replacedBy: child.brokerOrderId,
      parentBrokerOrderId: 'parent',
    })
    const parent = makeTestOrder('parent', old - 1_000, { orderClass: OrderClass.Bracket, legs: [child] })
    const build = (orders: BrokerOrder[], openOrders: BrokerOrder[] = []) =>
      buildImmutableOrderTail({
        accountId,
        history: { rows: orders.map((value) => ({ value, evidence: evidence('orders', now) })), observedAt: now },
        pageBoundaries: [anchor.submittedAt!],
        openOrders,
        verifiedAtIso: now,
      })
    expect(build([anchor, parent, prior])?.rowIds.has(child.brokerOrderId)).toBe(true)
    expect(build([anchor, { ...parent, legs: [{ ...child, accountId: 'foreign' }] }, prior])).toBeUndefined()
    expect(build([anchor, parent, { ...prior, replacedBy: 'other' }])).toBeUndefined()
    expect(build([{ ...parent, submittedAt: new Date(old + 1_000).toISOString() }, anchor, prior])).toBeUndefined()
    const reopened = { ...child, submittedAt: new Date(old + 1_000).toISOString(), status: BrokerOrderStatus.New }
    expect(build([anchor, parent, prior], [reopened])).toBeUndefined()
  })

  test('selects earliest >24h terminal page boundary, excludes open/recent boundaries, and matches full sweep hash', async () => {
    const nowIso = '2026-12-28T20:00:00.000Z'
    const nowMs = Date.parse(nowIso)
    const oldMs = nowMs - 48 * 60 * 60 * 1_000
    const recentMs = nowMs - 2 * 60 * 60 * 1_000

    const orders: BrokerOrder[] = [
      ...Array.from({ length: 10 }, (_, i) => makeTestOrder(`recent-${i}`, recentMs - i * 1_000)),
      ...Array.from({ length: 1_200 }, (_, i) => makeTestOrder(`old-${i}`, oldMs - i * 1_000)),
    ]
    let requestedUntils: string[] = []
    const read: BrokerReadShape = {
      ...emptyRead(nowIso),
      orders: (query) => {
        const until = query?.until ?? nowIso
        requestedUntils.push(until)
        const limit = query?.limit ?? 500
        const value = orders.filter((order) => (order.submittedAt ?? '') < until).slice(0, limit)
        return Effect.succeed({ value, evidence: evidence(until, nowIso) })
      },
    }

    const hints = { orders: [] as readonly string[] }
    const full = await Effect.runPromise(
      readBrokerSnapshotOnce(read, Effect.succeed(nowIso), undefined, undefined, hints),
    )
    expect(hints.orders.length).toBeGreaterThanOrEqual(2)

    // Rejects when an open order sits strictly before boundary 0, selecting boundary 1 instead.
    const openBetween = makeTestOrder('open-mid', Date.parse(hints.orders[0]!) - 10_000, {
      status: BrokerOrderStatus.New,
    })
    const tailAfterOpen = buildImmutableOrderTail({
      accountId,
      history: full.snapshot.history.orders,
      pageBoundaries: hints.orders,
      openOrders: [openBetween],
      verifiedAtIso: nowIso,
    })
    expect(tailAfterOpen?.anchor).toBe(hints.orders[1])

    // Rejects when a recent (<24h) order sits inside the tail.
    const tooRecentTail = buildImmutableOrderTail({
      accountId,
      history: full.snapshot.history.orders,
      pageBoundaries: hints.orders,
      openOrders: [],
      verifiedAtIso: new Date(oldMs + 1_000).toISOString(),
    })
    expect(tooRecentTail).toBeUndefined()

    const tail = buildImmutableOrderTail({
      accountId,
      history: full.snapshot.history.orders,
      pageBoundaries: hints.orders,
      openOrders: [],
      verifiedAtIso: nowIso,
    })
    expect(tail).toBeDefined()
    expect(tail!.anchor).toBe(hints.orders[0])
    expect(isImmutableOrderTailFresh(tail!, nowMs)).toBe(true)
    expect(isImmutableOrderTailFresh(tail!, nowMs + IMMUTABLE_ORDER_TAIL_MAX_AGE_MS)).toBe(false)

    // Using the tail fetches only page 0 on both before and after (2 calls total) with identical hash.
    requestedUntils = []
    const cached = await Effect.runPromise(
      readBrokerSnapshotOnce(
        read,
        Effect.succeed(nowIso),
        undefined,
        undefined,
        hints,
        undefined,
        undefined,
        Effect.succeed({ value: [], evidence: evidence('open', nowIso) }),
        undefined,
        tail,
      ),
    )
    expect(requestedUntils).toHaveLength(2)
    expect(cached.tailUsed).toBe(true)
    expect(cached.historyHash).toBe(full.historyHash)
    expect(cached.snapshot.history.orders.rows.map(({ value }) => value.brokerOrderId)).toEqual(
      full.snapshot.history.orders.rows.map(({ value }) => value.brokerOrderId),
    )

    // Expired tail falls back to full pagination and refreshes every page.
    requestedUntils = []
    const expiredAt = new Date(nowMs + IMMUTABLE_ORDER_TAIL_MAX_AGE_MS + 1_000).toISOString()
    const expired = await Effect.runPromise(
      readBrokerSnapshotOnce(
        read,
        Effect.succeed(expiredAt),
        undefined,
        undefined,
        hints,
        undefined,
        undefined,
        Effect.succeed({ value: [], evidence: evidence('open-expired', expiredAt) }),
        undefined,
        tail,
      ),
    )
    expect(expired.tailUsed).toBe(false)
    expect(requestedUntils.length).toBeGreaterThan(2)
    expect(expired.historyHash).toBe(full.historyHash)
  })
})

describe('immutable fee tail caching', () => {
  const makeDescendingFees = (
    recentCount: number,
    settledCount: number,
    recentDate = '2026-12-28',
    settledDate = '2026-12-24',
  ): FeeActivity[] => [
    ...Array.from({ length: recentCount }, (_, index) => ({
      accountId,
      activityId: `recent-fee-${String(recentCount - index).padStart(4, '0')}`,
      date: recentDate,
      netAmountMicros: '-10000',
    })),
    ...Array.from({ length: settledCount }, (_, index) => ({
      accountId,
      activityId: `settled-fee-${String(settledCount - index).padStart(4, '0')}`,
      date: settledDate,
      netAmountMicros: '-20000',
    })),
  ]

  test('paginates descending, splices >48h settled fee tail in 1 page with new head fees, and expires at 10m', async () => {
    const nowIso = '2026-12-28T20:00:00.000Z'
    const nowMs = Date.parse(nowIso)
    const fees = makeDescendingFees(12, 420)
    const directions: (SortDirection | undefined)[] = []
    let pageCalls = 0
    const read: BrokerReadShape = {
      ...emptyRead(nowIso),
      feeActivities: (query) =>
        Effect.gen(function* () {
          pageCalls += 1
          directions.push(query?.direction)
          const cursor = query?.pageToken
          const start = cursor === undefined ? 0 : fees.findIndex((fee) => fee.activityId === cursor) + 1
          const pageSize = query?.pageSize ?? 100
          const items = fees.slice(start, start + pageSize)
          const nextPageToken = items.length === pageSize ? items.at(-1)!.activityId : undefined
          const at = yield* currentUtcInstant
          return {
            value: { items, ...(nextPageToken === undefined ? {} : { nextPageToken }) },
            evidence: evidence(`fee-${cursor ?? 'head'}-${pageCalls}`, at),
          }
        }),
    }

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(nowMs)
        const readFees = makeFeePageReader()
        let tailUsedCount = 0
        let fullAuditCount = 0

        const cold = yield* readFees(read, {
          onTailUsed: () => {
            tailUsedCount += 1
          },
          onFullAudit: () => {
            fullAuditCount += 1
          },
        })
        expect(cold).toHaveLength(432)
        expect(pageCalls).toBe(5)
        expect(directions.every((direction) => direction === SortDirection.Descending)).toBe(true)
        expect(tailUsedCount).toBe(0)
        expect(fullAuditCount).toBe(1)

        const tail = buildImmutableFeeTail({
          accountId,
          fees: cold,
          verifiedAtIso: nowIso,
        })
        if (tail === undefined) throw new Error('expected immutable fee tail')
        expect(tail.anchorActivityId).toBe('settled-fee-0420')
        expect(tail.stopPageIndex).toBe(0)
        expect(tail.rows).toHaveLength(420)
        expect(isImmutableFeeTailFresh(tail, nowMs)).toBe(true)
        expect(isImmutableFeeTailFresh(tail, nowMs + IMMUTABLE_FEE_TAIL_MAX_AGE_MS)).toBe(false)

        // New head fees still hit the settled tail on page 1 (1 HTTP call instead of 5).
        fees.unshift(
          { accountId, activityId: 'recent-fee-0099', date: '2026-12-28', netAmountMicros: '-30000' },
          { accountId, activityId: 'recent-fee-0098', date: '2026-12-28', netAmountMicros: '-40000' },
        )
        pageCalls = 0
        yield* TestClock.adjust(1_000)
        const warm = yield* readFees(read, {
          immutableTail: tail,
          onTailUsed: () => {
            tailUsedCount += 1
          },
          onFullAudit: () => {
            fullAuditCount += 1
          },
        })
        expect(pageCalls).toBe(1)
        expect(tailUsedCount).toBe(1)
        expect(fullAuditCount).toBe(1)
        expect(warm.map(({ value }) => value)).toEqual(fees)

        // Expired tail (>10m) forces a full audit across all pages.
        pageCalls = 0
        yield* TestClock.setTime(nowMs + IMMUTABLE_FEE_TAIL_MAX_AGE_MS)
        const expired = yield* readFees(read, {
          immutableTail: tail,
          onTailUsed: () => {
            tailUsedCount += 1
          },
          onFullAudit: () => {
            fullAuditCount += 1
          },
        })
        expect(pageCalls).toBe(5)
        expect(tailUsedCount).toBe(1)
        expect(fullAuditCount).toBe(2)
        expect(expired.map(({ value }) => value)).toEqual(fees)
      }).pipe((self) => provideTestLayer(self, TestClock.layer())),
    )
  })

  test.each([
    'corrected',
    'inserted',
    'missing-anchor',
    'deleted-in-overlap',
    'reordered',
    'account-mismatch',
  ] as const)('falls back to full fee pagination when live overlap diverges (%s)', async (change) => {
    const nowIso = '2026-12-28T20:00:00.000Z'
    const nowMs = Date.parse(nowIso)
    const fees = makeDescendingFees(10, 260)
    let pageCalls = 0
    const read: BrokerReadShape = {
      ...emptyRead(nowIso),
      feeActivities: (query) => {
        pageCalls += 1
        const cursor = query?.pageToken
        const start = cursor === undefined ? 0 : fees.findIndex((fee) => fee.activityId === cursor) + 1
        const pageSize = query?.pageSize ?? 100
        const items = fees.slice(start, start + pageSize)
        const nextPageToken = items.length === pageSize ? items.at(-1)!.activityId : undefined
        return Effect.succeed({
          value: { items, ...(nextPageToken === undefined ? {} : { nextPageToken }) },
          evidence: evidence(`fee-${change}-${cursor ?? 'head'}`, nowIso),
        })
      },
    }
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(nowMs)
        const readFees = makeFeePageReader()
        const cold = yield* readFees(read)
        const tail = buildImmutableFeeTail({ accountId, fees: cold, verifiedAtIso: nowIso })
        if (tail === undefined) throw new Error('expected immutable fee tail')

        if (change === 'corrected') {
          fees[15] = { ...fees[15]!, netAmountMicros: '-99999' }
        } else if (change === 'inserted') {
          fees.splice(15, 0, {
            accountId,
            activityId: 'late-backdated-fee',
            date: '2026-12-24',
            netAmountMicros: '-5000',
          })
        } else if (change === 'missing-anchor') {
          fees.splice(10, 1)
        } else if (change === 'deleted-in-overlap') {
          fees.splice(15, 1)
        } else if (change === 'reordered') {
          const swap = fees[15]!
          fees[15] = fees[16]!
          fees[16] = swap
        } else if (change === 'account-mismatch') {
          fees[0] = { ...fees[0]!, accountId: 'other-account' }
        }

        pageCalls = 0
        let tailUsed = false
        const replay = yield* readFees(read, {
          immutableTail: tail,
          onTailUsed: () => {
            tailUsed = true
          },
        })
        expect(tailUsed).toBe(false)
        expect(pageCalls).toBe(3)
        expect(replay.map(({ value }) => value)).toEqual(fees)
      }).pipe((self) => provideTestLayer(self, TestClock.layer())),
    )
  })

  test('buildImmutableFeeTail rejects unsettled (<48h), single-page, sourceCreatedAt within 48h, and duplicate rows', () => {
    const nowIso = '2026-12-28T20:00:00.000Z'
    const wrap = (rows: readonly FeeActivity[]) =>
      rows.map((value) => ({ value, evidence: evidence(value.activityId, nowIso) }))

    expect(
      buildImmutableFeeTail({ accountId, fees: wrap(makeDescendingFees(5, 50)), verifiedAtIso: nowIso }),
    ).toBeUndefined()
    expect(
      buildImmutableFeeTail({
        accountId,
        fees: wrap(makeDescendingFees(5, 250, '2026-12-28', '2026-12-27')),
        verifiedAtIso: nowIso,
      }),
    ).toBeUndefined()
    const withRecentSourceCreatedAt = makeDescendingFees(5, 250).map((fee, index) =>
      index === 10
        ? {
            ...fee,
            cryptoCashFee: true as const,
            sourceCreatedAt: '2026-12-27T10:00:00.000000000Z',
          }
        : fee,
    )
    expect(
      buildImmutableFeeTail({ accountId, fees: wrap(withRecentSourceCreatedAt), verifiedAtIso: nowIso })
        ?.anchorActivityId,
    ).toBe(withRecentSourceCreatedAt[11]!.activityId)
    const duplicated = makeDescendingFees(5, 250)
    duplicated[100] = duplicated[0]!
    expect(buildImmutableFeeTail({ accountId, fees: wrap(duplicated), verifiedAtIso: nowIso })).toBeUndefined()
  })
})
