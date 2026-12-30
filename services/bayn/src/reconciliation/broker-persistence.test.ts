import { describe, expect, test } from 'bun:test'
import type { PgClient } from '@effect/sql-pg'

import { Cause, Effect, Logger, References, Result } from 'effect'

import { provideTestLayer } from '../effect-test-support'

import {
  AccountStatus,
  AssetClass,
  OrderClass,
  OrderSide,
  OrderStatus,
  OrderType,
  TimeInForce,
  TradeActivityType,
  type Account,
  type BrokerReadShape,
  type ReadEvidence,
} from '../broker/alpaca/model'
import { observedBrokerSnapshotFixture } from '../broker/alpaca/observed-snapshot.fixture'
import { freezeVerifiedBrokerObservation } from '../broker/alpaca/observed-snapshot'
import { ExecutionStoreError, type ReconciliationPersistence } from '../db/execution-store/contract'
import { readIntentBindings } from '../db/intent-bindings'
import type { BrokerSnapshot, ReconciliationWriteResult } from '../db/reconciliation'
import { canonicalHashV1Result } from '../hash'
import {
  OrderSide as ContractOrderSide,
  OrderStatus as ContractOrderStatus,
  OrderType as ContractOrderType,
  TimeInForce as ContractTimeInForce,
  ReconciliationStatus,
  type Valuation,
} from '../execution/contracts'
import { resolveCausalSessionReentry } from '../jev/session-reentry-policy'
import { makeFeePageReader } from './broker-history'
import { persistStableSnapshot } from './broker-persistence'
import { runReconciliation } from './broker-reconciler-program'
import { normalizeSnapshot, prepareNormalizedSnapshot } from './broker-normalization'
import type { StableBrokerSnapshot } from './broker-reconciler-model'

const accountId = '61e69015-8549-4bfd-b9c3-01e75843f47d'
const observedAt = '2026-07-30T10:08:00.000Z'
const reconciliationId = Result.getOrThrow(canonicalHashV1Result('reconciliation-log-redaction'))
const accountingHash = Result.getOrThrow(canonicalHashV1Result('accounting-state'))

const evidence = (identity: string): ReadEvidence => ({
  requestId: `request-${identity}`,
  status: 200,
  contentHash: Result.getOrThrow(canonicalHashV1Result(identity)),
  observedAt,
})

const account: Account = {
  cryptoStatus: null,
  cryptoFeeTier: null,
  cashReportingQuantumMicros: '1' as const,
  nonMarginableBuyingPowerMicros: null,

  id: accountId,
  status: AccountStatus.Active,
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

const snapshot: StableBrokerSnapshot = {
  account: { value: account, evidence: evidence('account') },
  positions: { value: [], evidence: evidence('positions') },
  history: {
    orders: { rows: [], observedAt },
    fills: [],
    fees: [],
  },
}

const valuation: Valuation = {
  schemaVersion: 'bayn.paper-valuation.v1',
  valuationId: Result.getOrThrow(canonicalHashV1Result('valuation')),
  accountId,
  sourceHash: Result.getOrThrow(canonicalHashV1Result('valuation-source')),
  cashMicros: account.cashMicros,
  longMarketValueMicros: '0',
  shortMarketValueMicros: '0',
  equityMicros: account.equityMicros,
  asOf: observedAt,
}

const writeResult = (persisted: BrokerSnapshot): ReconciliationWriteResult => ({
  equityFees: [],
  reentryFills: persisted.fills,
  reconciliation: {
    schemaVersion: 'bayn.paper-reconciliation.v1',
    reconciliationId,
    accountId,
    expectedHash: Result.getOrThrow(canonicalHashV1Result('expected-state')),
    observedHash: Result.getOrThrow(canonicalHashV1Result('expected-state')),
    contentHash: Result.getOrThrow(canonicalHashV1Result('reconciliation-content')),
    status: ReconciliationStatus.Exact,
    discrepancies: [],
    reconciledAt: persisted.reconciledAt,
  },
  metrics: {
    brokerPollAgeMs: 123,
    oldestUnknownMutationAgeMs: 456,
    cashDifferenceMicros: '0',
    positionDifferenceMicros: '0',
    equityDifferenceMicros: '0',
    accountingExact: true,
    discrepancyCount: 0,
  },
  accountingHash,
  riskContext: {
    tradingDate: '2026-07-30',
    authority: null,
    authorityObservedAt: null,
    unknownMutationCount: 0,
    dailyTradedNotionalMicros: '0',
    dayStartEquityMicros: account.equityMicros,
    peakEquityMicros: account.equityMicros,
  },
})

const store: ReconciliationPersistence = {
  events: {
    completeHistory: () => Effect.succeed(new Set()),
    ingest: (input) =>
      Effect.succeed({
        eventId: Result.getOrThrow(canonicalHashV1Result(input.sourceEventId)),
        sourceSequence: '1',
        deduplicated: false,
      }),
    ingestPositions: (input) =>
      Effect.succeed({
        snapshotId: Result.getOrThrow(canonicalHashV1Result(input.sourceHash)),
        eventIds: [],
        deduplicated: false,
      }),
  },
  accounting: {
    accountMany: () => Effect.die(new Error('empty successful reconciliation must not account a fill')),
  },
  valuation: {
    value: () => Effect.succeed(valuation),
    hasAccountBaseline: () => Effect.die(new Error('empty successful reconciliation must not read a baseline')),
  },
  reconciliation: {
    retainCashReporting: () => Effect.void,
    bindings: (boundAccountId) => {
      expect(boundAccountId).toBe(accountId)
      return Effect.succeed([])
    },
    reconcile: (_, snapshot) =>
      snapshot.pipe(
        Effect.map((snapshot) => {
          expect(snapshot.account.accountId).toBe(accountId)
          return { snapshot, persisted: writeResult(snapshot) }
        }),
      ),
  },
  authorityRestriction: {
    restrictAuthority: () => Effect.die(new Error('successful reconciliation must not restrict authority')),
  },
}

describe('simulation reconciliation persistence logging', () => {
  test('rejects conflicting precision before posting a newly observed fill', async () => {
    const { snapshot: cut } = observedBrokerSnapshotFixture(accountId, observedAt, '2026-07-30T10:07:59.000000Z')
    Object.assign(cut.history.orders.rows[0]!.value, { limitPriceMicros: '200000000' })
    const conflict = new ExecutionStoreError({
      operation: 'reconciliation',
      failure: 'invariant',
      message: 'conflicting precision',
    })
    const failure = await Effect.runPromise(
      Effect.flip(
        persistStableSnapshot(
          {
            ...store,
            valuation: { ...store.valuation, hasAccountBaseline: () => Effect.succeed(true) },
            reconciliation: { ...store.reconciliation, retainCashReporting: () => Effect.fail(conflict) },
          },
          cut,
          Effect.succeed(observedAt),
        ),
      ),
    )
    expect(failure).toBe(conflict)
  })

  test('keeps raw broker identity internal while excluding it from the successful reconciliation log', async () => {
    const logs: Array<{
      readonly message: unknown
      readonly annotations: Record<string, unknown>
      readonly renderedCause: string
    }> = []
    const logger = Logger.make<unknown, void>((entry) => {
      logs.push({
        message: entry.message,
        annotations: { ...entry.fiber.getRef(References.CurrentLogAnnotations) },
        renderedCause: Cause.pretty(entry.cause),
      })
    })

    const result = await Effect.runPromise(
      persistStableSnapshot(store, snapshot, Effect.succeed(observedAt)).pipe((self) =>
        provideTestLayer(self, Logger.layer([logger])),
      ),
    )

    expect(result.report.reconciliation.accountId).toBe(accountId)
    expect(result.brokerState.account.accountId).toBe(accountId)

    const completed = logs.find((entry) =>
      JSON.stringify(entry.message).includes('Broker account reconciliation completed'),
    )
    expect(completed).toBeDefined()
    if (completed === undefined) return expect.unreachable('successful reconciliation log was not captured')

    expect(JSON.stringify(completed.message)).not.toContain(accountId)
    expect(JSON.stringify(completed.annotations)).not.toContain(accountId)
    expect(completed.renderedCause).not.toContain(accountId)
    expect(completed.annotations).toMatchObject({
      status: ReconciliationStatus.Exact,
      reconciliationId,
      orderCount: 0,
      fillCount: 0,
      discrepancyCount: 0,
      brokerPollAgeMs: 123,
      oldestUnknownMutationAgeMs: 456,
      accountingExact: true,
    })
  })
})

test('reuses only current immutable normalization and still checks baseline and trading day', async () => {
  const observation = observedBrokerSnapshotFixture(accountId, observedAt, observedAt)
  Object.assign(observation.snapshot.history.orders.rows[0]!.value, { limitPriceMicros: '200000000' })
  freezeVerifiedBrokerObservation(observation)
  const { snapshot } = observation
  let hasBaseline = true
  let fingerprintReads = 0
  let fp = 'opening'
  const intentId = 'd'.repeat(64)
  const sql = ((strings: TemplateStringsArray) =>
    Effect.sync(() => {
      if (strings.join('').includes(' AS fp')) {
        fingerprintReads++
        return [{ fp }]
      }
      return fp === 'opening'
        ? []
        : [
            {
              intent_id: intentId,
              client_order_id: 'client-order',
              symbol: 'AAPL',
              quantity_atoms: '1000000000',
              protection: null,
              command: null,
              command_hash: null,
            },
          ]
    })) as unknown as PgClient.PgClient
  const current: ReconciliationPersistence = {
    ...store,
    events: {
      ...store.events,
      completeHistory: (history) => Effect.succeed(new Set(history.map((event) => event.sourceEventId))),
    },
    valuation: { ...store.valuation, hasAccountBaseline: () => Effect.sync(() => hasBaseline) },
    reconciliation: {
      ...store.reconciliation,
      bindings: (account) => readIntentBindings(sql, account).pipe(Effect.orDie),
    },
  }

  await Effect.runPromise(
    Effect.gen(function* () {
      const first = yield* prepareNormalizedSnapshot(current, snapshot)
      expect(first).toEqual(Result.getOrThrow(normalizeSnapshot(snapshot, [])))
      expect(yield* prepareNormalizedSnapshot(current, snapshot)).toBe(first)
      expect(Reflect.set(first.orderEvents[0]!, 'intentId', intentId)).toBe(false)
      expect(fingerprintReads).toBe(2)

      fp = 'new-binding'
      const rebound = yield* prepareNormalizedSnapshot(current, snapshot)
      expect(rebound.orderEvents[0]?.order.intentId).toBe(intentId)
      expect(rebound.fillEvents[0]?.fill.intentId).toBe(intentId)
      expect(yield* prepareNormalizedSnapshot(current, snapshot)).toBe(rebound)
      expect(yield* prepareNormalizedSnapshot(current, structuredClone(snapshot))).not.toBe(rebound)

      hasBaseline = false
      expect(yield* Effect.flip(prepareNormalizedSnapshot(current, snapshot))).toMatchObject({
        failure: { reason: 'AccountBaselineMissing' },
      })
      hasBaseline = true
      expect(
        yield* Effect.flip(persistStableSnapshot(current, snapshot, Effect.succeed('2026-07-31T10:08:00.000Z'))),
      ).toMatchObject({
        failure: { reason: 'TradingDayChanged' },
      })
    }),
  )
})

test.each(['stale-refresh', 'fresh-next-day'] as const)(
  'post-commit midnight rollover (%s) never calls restrictAuthority after commit',
  async (mode) => {
    const beforeMidnight = '2026-10-27T03:59:59.000Z'
    const afterMidnight = '2026-10-27T04:00:05.000Z'
    const previousSnapshot: StableBrokerSnapshot = {
      account: {
        value: { ...account, observedAt: beforeMidnight },
        evidence: { ...evidence('account'), observedAt: beforeMidnight },
      },
      positions: { value: [], evidence: { ...evidence('positions'), observedAt: beforeMidnight } },
      history: { orders: { rows: [], observedAt: beforeMidnight }, fills: [], fees: [] },
    }
    const nextSnapshot: StableBrokerSnapshot = {
      account: {
        value: { ...account, observedAt: afterMidnight },
        evidence: { ...evidence('account-next'), observedAt: afterMidnight },
      },
      positions: { value: [], evidence: { ...evidence('positions-next'), observedAt: afterMidnight } },
      history: { orders: { rows: [], observedAt: afterMidnight }, fills: [], fees: [] },
    }
    let restricted = 0
    let freshReads = 0
    let clockReads = 0
    const refreshSnapshot = mode === 'stale-refresh' ? previousSnapshot : nextSnapshot
    const unexpected = Effect.die(new Error('unexpected broker read'))
    const fresh: BrokerReadShape = {
      account: Effect.sync(() => {
        freshReads += 1
        return refreshSnapshot.account
      }),
      positions: Effect.succeed(refreshSnapshot.positions),
      accountConfiguration: unexpected,
      assetBySymbol: () => unexpected,
      orders: () => Effect.succeed({ value: [], evidence: refreshSnapshot.account.evidence }),
      fillActivities: () => Effect.succeed({ value: { items: [] }, evidence: refreshSnapshot.account.evidence }),
      feeActivities: () => Effect.succeed({ value: { items: [] }, evidence: refreshSnapshot.account.evidence }),
      orderById: () => unexpected,
      orderByClientId: () => unexpected,
      marketCalendar: () => unexpected,
    }
    const read: BrokerReadShape = {
      ...fresh,
      projection: {
        reconciliationSnapshot: Effect.succeed({ snapshot: previousSnapshot, complete: Effect.void }),
        fresh,
        invalidate: Effect.void,
        submissionSnapshot: () => unexpected,
        withMutation: (effect) => effect,
      },
    }
    const trackingStore: ReconciliationPersistence = {
      ...store,
      valuation: {
        ...store.valuation,
        value: () =>
          Effect.succeed({
            ...valuation,
            asOf: clockReads === 0 ? beforeMidnight : refreshSnapshot.account.value.observedAt,
          }),
      },
      authorityRestriction: {
        restrictAuthority: () =>
          Effect.sync(() => {
            restricted += 1
          }),
      },
    }
    const result = await Effect.runPromise(
      runReconciliation({
        read,
        store: trackingStore,
        fence: { check: Effect.void, transaction: (effect) => effect },
        now: Effect.sync(() => (clockReads++ === 0 ? beforeMidnight : afterMidnight)),
      }),
    )
    expect(restricted).toBe(0)
    expect(freshReads).toBe(1)
    expect(result.brokerState.reconciliation.reconciledAt).toBe(
      mode === 'stale-refresh' ? beforeMidnight : afterMidnight,
    )
  },
)

test('makeFeePageReader synchronizes cursor hints via Ref across concurrent calls', async () => {
  const fees = Array.from({ length: 120 }, (_, index) => ({
    accountId,
    activityId: `fee-${String(index).padStart(4, '0')}`,
    date: '2026-07-30',
    activityType: 'FEE',
    netAmountMicros: '-1000',
  }))
  const unexpected = Effect.die(new Error('unexpected broker read'))
  const read: BrokerReadShape = {
    account: unexpected,
    positions: unexpected,
    accountConfiguration: unexpected,
    assetBySymbol: () => unexpected,
    orders: () => unexpected,
    fillActivities: () => unexpected,
    orderById: () => unexpected,
    orderByClientId: () => unexpected,
    marketCalendar: () => unexpected,
    feeActivities: (query) =>
      Effect.succeed(
        (() => {
          const cursor = query?.pageToken
          const start = cursor === undefined ? 0 : fees.findIndex((fee) => fee.activityId === cursor) + 1
          const pageSize = query?.pageSize ?? 100
          const items = fees.slice(start, start + pageSize)
          const nextPageToken = items.length === pageSize ? items.at(-1)!.activityId : undefined
          return {
            value: { items, ...(nextPageToken === undefined ? {} : { nextPageToken }) },
            evidence: evidence(`fee-${cursor ?? 'head'}`),
          }
        })(),
      ),
  }
  const reader = makeFeePageReader()
  const [first, second] = await Effect.runPromise(Effect.all([reader(read), reader(read)], { concurrency: 2 }))
  expect(first).toHaveLength(120)
  expect(second).toHaveLength(120)
  expect(first.map((row) => row.value.activityId)).toEqual(fees.map((fee) => fee.activityId))
  expect(second.map((row) => row.value.activityId)).toEqual(fees.map((fee) => fee.activityId))
})

test('persistStableSnapshot threads persisted.protectiveStopIntentIds into sessionStoppedSides for LIMIT exits', async () => {
  const stopIntentId = 'a'.repeat(64)
  const nonStopIntentId = 'b'.repeat(64)
  const { snapshot: cut } = observedBrokerSnapshotFixture(accountId, observedAt, '2026-07-30T10:07:59.000000Z')
  const stopOrderId = 'soft-stop-limit-1'
  const profitOrderId = 'profit-limit-1'
  const stopFillAt = '2026-07-30T10:05:00.000Z'
  const profitFillAt = '2026-07-30T10:06:00.000Z'
  const stopCut: StableBrokerSnapshot = {
    ...cut,
    history: {
      orders: {
        observedAt,
        rows: [
          {
            value: {
              accountId,
              brokerOrderId: stopOrderId,
              clientOrderId: 'client-soft-stop-1',
              assetId: 'asset-nvda',
              symbol: 'NVDA',
              assetClass: AssetClass.UsEquity,
              createdAt: stopFillAt,
              updatedAt: stopFillAt,
              submittedAt: stopFillAt,
              filledAt: stopFillAt,
              quantityAtoms: '10000000000',
              filledQuantityAtoms: '10000000000',
              filledAveragePriceMicros: '140000000',
              orderClass: OrderClass.Simple,
              orderType: OrderType.Limit,
              side: OrderSide.Sell,
              timeInForce: TimeInForce.Day,
              limitPriceMicros: '140000000',
              status: OrderStatus.Filled,
              extendedHours: false,
              observedAt,
            },
            evidence: evidence('stop-order'),
          },
          {
            value: {
              accountId,
              brokerOrderId: profitOrderId,
              clientOrderId: 'client-profit-1',
              assetId: 'asset-qqq',
              symbol: 'QQQ',
              assetClass: AssetClass.UsEquity,
              createdAt: profitFillAt,
              updatedAt: profitFillAt,
              submittedAt: profitFillAt,
              filledAt: profitFillAt,
              quantityAtoms: '10000000000',
              filledQuantityAtoms: '10000000000',
              filledAveragePriceMicros: '500000000',
              orderClass: OrderClass.Simple,
              orderType: OrderType.Limit,
              side: OrderSide.Sell,
              timeInForce: TimeInForce.Day,
              limitPriceMicros: '500000000',
              status: OrderStatus.Filled,
              extendedHours: false,
              observedAt,
            },
            evidence: evidence('profit-order'),
          },
        ],
      },
      fills: [
        {
          value: {
            accountId,
            activityId: 'fill-soft-stop-1',
            cumulativeQuantityAtoms: '10000000000',
            leavesQuantityAtoms: '0',
            priceAtoms: '140000000000',
            quantityAtoms: '10000000000',
            side: OrderSide.Sell,
            symbol: 'NVDA',
            transactionTime: stopFillAt,
            brokerOrderId: stopOrderId,
            type: TradeActivityType.Fill,
            orderStatus: OrderStatus.Filled,
          },
          evidence: evidence('stop-fill'),
        },
        {
          value: {
            accountId,
            activityId: 'fill-profit-1',
            cumulativeQuantityAtoms: '10000000000',
            leavesQuantityAtoms: '0',
            priceAtoms: '500000000000',
            quantityAtoms: '10000000000',
            side: OrderSide.Sell,
            symbol: 'QQQ',
            transactionTime: profitFillAt,
            brokerOrderId: profitOrderId,
            type: TradeActivityType.Fill,
            orderStatus: OrderStatus.Filled,
          },
          evidence: evidence('profit-fill'),
        },
      ],
      fees: [],
    },
  }
  const intentByOrderId = new Map([
    [stopOrderId, stopIntentId],
    [profitOrderId, nonStopIntentId],
  ])
  const cooldownStore: ReconciliationPersistence = {
    ...store,
    events: {
      ...store.events,
      completeHistory: (events) => Effect.succeed(new Set(events.map((event) => event.sourceEventId))),
    },
    valuation: { ...store.valuation, hasAccountBaseline: () => Effect.succeed(true) },
    reconciliation: {
      ...store.reconciliation,
      reconcile: (_, nextSnapshot) =>
        nextSnapshot.pipe(
          Effect.map((persisted) => {
            const boundSnapshot: BrokerSnapshot = {
              ...persisted,
              orders: persisted.orders.map((order) => {
                const intentId = intentByOrderId.get(order.brokerOrderId)
                return intentId === undefined ? order : { ...order, intentId }
              }),
            }
            return {
              snapshot: boundSnapshot,
              persisted: { ...writeResult(boundSnapshot), protectiveStopIntentIds: [stopIntentId] },
            }
          }),
        ),
    },
  }
  const result = await Effect.runPromise(persistStableSnapshot(cooldownStore, stopCut, Effect.succeed(observedAt)))
  expect(result.sessionStoppedSides).toEqual([{ symbol: 'NVDA', side: 'LONG', stoppedAt: stopFillAt }])
})

test('persistStableSnapshot filters sessionFills and sessionClosedRoundTrips strictly by broker transactionTime before reconciledAt', async () => {
  const reconciledAt = '2026-07-30T14:35:00.000Z'
  const pollObservedAt = '2026-07-30T15:00:00.000Z'
  const priorSessionOpenAt = '2026-07-29T18:00:00.000Z'
  const priorSessionCloseAt = '2026-07-29T18:10:00.000Z'
  const sameSessionOpenAt = '2026-07-30T14:00:00.000Z'
  const sameSessionCloseAt = '2026-07-30T14:20:00.000Z'
  const boundaryOpenAt = '2026-07-30T14:25:00.000Z'
  const boundaryCloseAt = reconciledAt
  const futureOpenAt = '2026-07-30T14:40:00.000Z'
  const futureCloseAt = '2026-07-30T14:45:00.000Z'

  const makeOrder = (brokerOrderId: string, symbol: string, side: OrderSide, at: string) => ({
    value: {
      accountId,
      brokerOrderId,
      clientOrderId: `client-${brokerOrderId}`,
      assetId: `asset-${symbol.toLowerCase()}`,
      symbol,
      assetClass: AssetClass.UsEquity as const,
      createdAt: at,
      updatedAt: at,
      submittedAt: at,
      filledAt: at,
      quantityAtoms: '10000000000',
      filledQuantityAtoms: '10000000000',
      filledAveragePriceMicros: '100000000',
      orderClass: OrderClass.Simple,
      orderType: OrderType.Limit,
      side,
      timeInForce: TimeInForce.Day,
      limitPriceMicros: '100000000',
      status: OrderStatus.Filled,
      extendedHours: false,
      observedAt: pollObservedAt,
    },
    evidence: { ...evidence(`order-${brokerOrderId}`), observedAt: pollObservedAt },
  })
  const makeFillRow = (
    activityId: string,
    brokerOrderId: string,
    symbol: string,
    side: OrderSide,
    priceMicros: string,
    transactionTime: string,
  ) => ({
    value: {
      accountId,
      activityId,
      cumulativeQuantityAtoms: '10000000000',
      leavesQuantityAtoms: '0',
      priceAtoms: `${priceMicros}000`,
      quantityAtoms: '10000000000',
      side,
      symbol,
      transactionTime,
      brokerOrderId,
      type: TradeActivityType.Fill,
      orderStatus: OrderStatus.Filled,
    },
    evidence: { ...evidence(`fill-${activityId}`), observedAt: pollObservedAt },
  })

  const { snapshot: cut } = observedBrokerSnapshotFixture(accountId, reconciledAt, '2026-07-30T14:34:59.000000Z')
  const reentryCut: StableBrokerSnapshot = {
    ...cut,
    account: {
      value: { ...cut.account.value, observedAt: reconciledAt },
      evidence: { ...evidence('acct'), observedAt: reconciledAt },
    },
    positions: { value: [], evidence: { ...evidence('pos'), observedAt: reconciledAt } },
    history: {
      orders: {
        observedAt: reconciledAt,
        rows: [
          makeOrder('ord-prior-open', 'AAPL', OrderSide.Buy, priorSessionOpenAt),
          makeOrder('ord-prior-close', 'AAPL', OrderSide.Sell, priorSessionCloseAt),
          makeOrder('ord-same-open', 'NVDA', OrderSide.Buy, sameSessionOpenAt),
          makeOrder('ord-same-close', 'NVDA', OrderSide.Sell, sameSessionCloseAt),
          makeOrder('ord-eq-open', 'QQQ', OrderSide.Buy, boundaryOpenAt),
          makeOrder('ord-eq-close', 'QQQ', OrderSide.Sell, boundaryCloseAt),
          makeOrder('ord-fut-open', 'MSFT', OrderSide.Buy, futureOpenAt),
          makeOrder('ord-fut-close', 'MSFT', OrderSide.Sell, futureCloseAt),
        ],
      },
      fills: [
        makeFillRow('f-prior-open', 'ord-prior-open', 'AAPL', OrderSide.Buy, '100000000', priorSessionOpenAt),
        makeFillRow('f-prior-close', 'ord-prior-close', 'AAPL', OrderSide.Sell, '105000000', priorSessionCloseAt),
        makeFillRow('f-same-open', 'ord-same-open', 'NVDA', OrderSide.Buy, '100000000', sameSessionOpenAt),
        makeFillRow('f-same-close', 'ord-same-close', 'NVDA', OrderSide.Sell, '103000000', sameSessionCloseAt),
        makeFillRow('f-eq-open', 'ord-eq-open', 'QQQ', OrderSide.Buy, '100000000', boundaryOpenAt),
        makeFillRow('f-eq-close', 'ord-eq-close', 'QQQ', OrderSide.Sell, '102000000', boundaryCloseAt),
        makeFillRow('f-fut-open', 'ord-fut-open', 'MSFT', OrderSide.Buy, '100000000', futureOpenAt),
        makeFillRow('f-fut-close', 'ord-fut-close', 'MSFT', OrderSide.Sell, '104000000', futureCloseAt),
      ],
      fees: [],
    },
  }
  const reentryStore: ReconciliationPersistence = {
    ...store,
    events: {
      ...store.events,
      completeHistory: (events) => Effect.succeed(new Set(events.map((event) => event.sourceEventId))),
    },
    valuation: { ...store.valuation, hasAccountBaseline: () => Effect.succeed(true) },
    reconciliation: {
      ...store.reconciliation,
      reconcile: (_, nextSnapshot) =>
        nextSnapshot.pipe(Effect.map((persisted) => ({ snapshot: persisted, persisted: writeResult(persisted) }))),
    },
  }
  const result = await Effect.runPromise(persistStableSnapshot(reentryStore, reentryCut, Effect.succeed(reconciledAt)))
  expect(result.sessionClosedRoundTripsError).toBeUndefined()
  // Strict cutoff `< reconciledAt`: excludes prior session AAPL, same-instant QQQ close, and future MSFT.
  expect(result.sessionClosedRoundTrips).toEqual([
    {
      symbol: 'NVDA',
      side: 'LONG',
      // 10 sh NVDA @ $100 -> $103 on 2026-07-30: gross 30_000_000 minus SEC 30_000 + TAF 10_000 + CAT 10_000.
      netPnlMicros: '29950000',
      closedAt: sameSessionCloseAt,
    },
  ])
  expect(result.sessionFills?.map((fill) => fill.fillId)).toEqual([
    'f-same-open',
    'f-same-close',
    'f-eq-open',
    'f-eq-close',
  ])
})

test('persistStableSnapshot keeps raw Fill feeMicros at 0 while deducting effective-dated fees on LONG, SHORT, and partial fills', async () => {
  const reconciledAt = '2026-12-29T16:00:00.000Z'
  const makeOrder = (brokerOrderId: string, symbol: string, side: OrderSide, qty: string, at: string) => ({
    value: {
      accountId,
      brokerOrderId,
      clientOrderId: `client-${brokerOrderId}`,
      assetId: `asset-${symbol.toLowerCase()}`,
      symbol,
      assetClass: AssetClass.UsEquity as const,
      createdAt: at,
      updatedAt: at,
      submittedAt: at,
      filledAt: at,
      quantityAtoms: qty,
      filledQuantityAtoms: qty,
      filledAveragePriceMicros: '100000000',
      orderClass: OrderClass.Simple,
      orderType: OrderType.Limit,
      side,
      timeInForce: TimeInForce.Day,
      limitPriceMicros: '100000000',
      status: OrderStatus.Filled,
      extendedHours: false,
      observedAt: reconciledAt,
    },
    evidence: { ...evidence(`order-${brokerOrderId}`), observedAt: reconciledAt },
  })
  const makeFillRow = (
    activityId: string,
    brokerOrderId: string,
    symbol: string,
    side: OrderSide,
    qty: string,
    priceMicros: string,
    transactionTime: string,
  ) => ({
    value: {
      accountId,
      activityId,
      cumulativeQuantityAtoms: qty,
      leavesQuantityAtoms: '0',
      priceAtoms: `${priceMicros}000`,
      quantityAtoms: qty,
      side,
      symbol,
      transactionTime,
      brokerOrderId,
      type: TradeActivityType.Fill,
      orderStatus: OrderStatus.Filled,
    },
    evidence: { ...evidence(`fill-${activityId}`), observedAt: reconciledAt },
  })
  const { snapshot: cut } = observedBrokerSnapshotFixture(accountId, reconciledAt, '2026-12-29T15:59:59.000000Z')
  const costCut: StableBrokerSnapshot = {
    ...cut,
    account: {
      value: { ...cut.account.value, observedAt: reconciledAt },
      evidence: { ...evidence('acct-cost'), observedAt: reconciledAt },
    },
    positions: { value: [], evidence: { ...evidence('pos-cost'), observedAt: reconciledAt } },
    history: {
      orders: {
        observedAt: reconciledAt,
        rows: [
          makeOrder('ord-long-open', 'NVDA', OrderSide.Buy, '100000000000', '2026-12-29T14:40:00.000Z'),
          makeOrder('ord-long-close', 'NVDA', OrderSide.Sell, '100000000000', '2026-12-29T14:50:00.000Z'),
          makeOrder('ord-short-open', 'QQQ', OrderSide.Sell, '100000000000', '2026-12-29T15:00:00.000Z'),
          makeOrder('ord-short-close', 'QQQ', OrderSide.Buy, '100000000000', '2026-12-29T15:10:00.000Z'),
        ],
      },
      fills: [
        // LONG 100 sh NVDA (partial 40 + 60 close) @ $100.000 -> $100.001: gross +$0.10, fees $0.22 -> -$0.12
        makeFillRow(
          'f-l-open',
          'ord-long-open',
          'NVDA',
          OrderSide.Buy,
          '100000000000',
          '100000000',
          '2026-12-29T14:40:00.000Z',
        ),
        makeFillRow(
          'f-l-close-1',
          'ord-long-close',
          'NVDA',
          OrderSide.Sell,
          '40000000000',
          '100001000',
          '2026-12-29T14:50:00.000Z',
        ),
        makeFillRow(
          'f-l-close-2',
          'ord-long-close',
          'NVDA',
          OrderSide.Sell,
          '60000000000',
          '100001000',
          '2026-12-29T14:50:01.000Z',
        ),
        // SHORT 100 sh QQQ (partial 50 + 50 close) @ $100.001 -> $100.000: gross +$0.10, fees $0.22 -> -$0.12
        makeFillRow(
          'f-s-open',
          'ord-short-open',
          'QQQ',
          OrderSide.Sell,
          '100000000000',
          '100001000',
          '2026-12-29T15:00:00.000Z',
        ),
        makeFillRow(
          'f-s-close-1',
          'ord-short-close',
          'QQQ',
          OrderSide.Buy,
          '50000000000',
          '100000000',
          '2026-12-29T15:10:00.000Z',
        ),
        makeFillRow(
          'f-s-close-2',
          'ord-short-close',
          'QQQ',
          OrderSide.Buy,
          '50000000000',
          '100000000',
          '2026-12-29T15:10:01.000Z',
        ),
      ],
      fees: [],
    },
  }
  let currentValuationAsOf = reconciledAt
  const costStore: ReconciliationPersistence = {
    ...store,
    events: {
      ...store.events,
      completeHistory: (events) => Effect.succeed(new Set(events.map((event) => event.sourceEventId))),
    },
    valuation: {
      ...store.valuation,
      hasAccountBaseline: () => Effect.succeed(true),
      value: () => Effect.succeed({ ...valuation, asOf: currentValuationAsOf }),
    },
    reconciliation: {
      ...store.reconciliation,
      reconcile: (_, nextSnapshot) =>
        nextSnapshot.pipe(Effect.map((persisted) => ({ snapshot: persisted, persisted: writeResult(persisted) }))),
    },
  }
  const result = await Effect.runPromise(persistStableSnapshot(costStore, costCut, Effect.succeed(reconciledAt)))
  expect(result.sessionClosedRoundTripsError).toBeUndefined()
  expect(result.sessionFills?.every((fill) => fill.feeMicros === '0')).toBe(true)
  expect(result.sessionClosedRoundTrips).toEqual([
    {
      symbol: 'NVDA',
      side: 'LONG',
      netPnlMicros: '-120000',
      closedAt: '2026-12-29T14:50:01.000Z',
    },
    {
      symbol: 'QQQ',
      side: 'SHORT',
      netPnlMicros: '-120000',
      closedAt: '2026-12-29T15:10:01.000Z',
    },
  ])

  // Unsupported equity fee date surfaces sessionClosedRoundTripsError rather than zero-fee win.
  const unsupportedAt = '2029-01-04T16:00:00.000Z'
  currentValuationAsOf = unsupportedAt
  const { snapshot: unsupportedBase } = observedBrokerSnapshotFixture(
    accountId,
    unsupportedAt,
    '2029-01-04T15:59:59.000000Z',
  )
  const unsupportedCut: StableBrokerSnapshot = {
    ...unsupportedBase,
    account: {
      value: { ...unsupportedBase.account.value, observedAt: unsupportedAt },
      evidence: { ...evidence('acct-u'), observedAt: unsupportedAt },
    },
    positions: { value: [], evidence: { ...evidence('pos-u'), observedAt: unsupportedAt } },
    history: {
      orders: {
        observedAt: unsupportedAt,
        rows: [
          {
            ...makeOrder('ord-u-open', 'NVDA', OrderSide.Buy, '100000000000', '2029-01-04T14:40:00.000Z'),
            value: {
              ...makeOrder('ord-u-open', 'NVDA', OrderSide.Buy, '100000000000', '2029-01-04T14:40:00.000Z').value,
              observedAt: unsupportedAt,
            },
            evidence: { ...evidence('order-ord-u-open'), observedAt: unsupportedAt },
          },
          {
            ...makeOrder('ord-u-close', 'NVDA', OrderSide.Sell, '100000000000', '2029-01-04T14:50:00.000Z'),
            value: {
              ...makeOrder('ord-u-close', 'NVDA', OrderSide.Sell, '100000000000', '2029-01-04T14:50:00.000Z').value,
              observedAt: unsupportedAt,
            },
            evidence: { ...evidence('order-ord-u-close'), observedAt: unsupportedAt },
          },
        ],
      },
      fills: [
        {
          ...makeFillRow(
            'f-u-open',
            'ord-u-open',
            'NVDA',
            OrderSide.Buy,
            '100000000000',
            '100000000',
            '2029-01-04T14:40:00.000Z',
          ),
          evidence: { ...evidence('fill-f-u-open'), observedAt: unsupportedAt },
        },
        {
          ...makeFillRow(
            'f-u-close',
            'ord-u-close',
            'NVDA',
            OrderSide.Sell,
            '100000000000',
            '100010000',
            '2029-01-04T14:50:00.000Z',
          ),
          evidence: { ...evidence('fill-f-u-close'), observedAt: unsupportedAt },
        },
      ],
      fees: [],
    },
  }
  const unsupportedResult = await Effect.runPromise(
    persistStableSnapshot(costStore, unsupportedCut, Effect.succeed(unsupportedAt)),
  )
  expect(unsupportedResult.sessionClosedRoundTrips).toBeUndefined()
  expect(unsupportedResult.sessionClosedRoundTripsError?._tag).toBe('SessionReentryError')
})

test('persistStableSnapshot surfaces sessionClosedRoundTripsError instead of swallowing cross-zero derivation failure to []', async () => {
  const reconciledAt = '2026-07-30T14:35:00.000Z'
  const { snapshot: cut } = observedBrokerSnapshotFixture(accountId, reconciledAt, '2026-07-30T14:34:59.000000Z')
  const makeOrder = (brokerOrderId: string, side: OrderSide, qty: string, at: string) => ({
    value: {
      accountId,
      brokerOrderId,
      clientOrderId: `client-${brokerOrderId}`,
      assetId: 'asset-nvda',
      symbol: 'NVDA',
      assetClass: AssetClass.UsEquity as const,
      createdAt: at,
      updatedAt: at,
      submittedAt: at,
      filledAt: at,
      quantityAtoms: qty,
      filledQuantityAtoms: qty,
      filledAveragePriceMicros: '100000000',
      orderClass: OrderClass.Simple,
      orderType: OrderType.Limit,
      side,
      timeInForce: TimeInForce.Day,
      limitPriceMicros: '100000000',
      status: OrderStatus.Filled,
      extendedHours: false,
      observedAt: reconciledAt,
    },
    evidence: { ...evidence(`order-${brokerOrderId}`), observedAt: reconciledAt },
  })
  const makeFillRow = (activityId: string, brokerOrderId: string, side: OrderSide, qty: string, at: string) => ({
    value: {
      accountId,
      activityId,
      cumulativeQuantityAtoms: qty,
      leavesQuantityAtoms: '0',
      priceAtoms: '100000000000',
      quantityAtoms: qty,
      side,
      symbol: 'NVDA',
      transactionTime: at,
      brokerOrderId,
      type: TradeActivityType.Fill,
      orderStatus: OrderStatus.Filled,
    },
    evidence: { ...evidence(`fill-${activityId}`), observedAt: reconciledAt },
  })
  const crossZeroCut: StableBrokerSnapshot = {
    ...cut,
    account: {
      value: { ...cut.account.value, observedAt: reconciledAt },
      evidence: { ...evidence('acct-cz'), observedAt: reconciledAt },
    },
    positions: { value: [], evidence: { ...evidence('pos-cz'), observedAt: reconciledAt } },
    history: {
      orders: {
        observedAt: reconciledAt,
        rows: [
          makeOrder('ord-cz-1', OrderSide.Buy, '10000000000', '2026-07-30T14:00:00.000Z'),
          makeOrder('ord-cz-2', OrderSide.Sell, '20000000000', '2026-07-30T14:10:00.000Z'),
        ],
      },
      fills: [
        makeFillRow('f-cz-1', 'ord-cz-1', OrderSide.Buy, '10000000000', '2026-07-30T14:00:00.000Z'),
        makeFillRow('f-cz-2', 'ord-cz-2', OrderSide.Sell, '20000000000', '2026-07-30T14:10:00.000Z'),
      ],
      fees: [],
    },
  }
  const errorStore: ReconciliationPersistence = {
    ...store,
    events: {
      ...store.events,
      completeHistory: (events) => Effect.succeed(new Set(events.map((event) => event.sourceEventId))),
    },
    valuation: { ...store.valuation, hasAccountBaseline: () => Effect.succeed(true) },
    reconciliation: {
      ...store.reconciliation,
      reconcile: (_, nextSnapshot) =>
        nextSnapshot.pipe(Effect.map((persisted) => ({ snapshot: persisted, persisted: writeResult(persisted) }))),
    },
  }
  const result = await Effect.runPromise(persistStableSnapshot(errorStore, crossZeroCut, Effect.succeed(reconciledAt)))
  expect(result.sessionClosedRoundTrips).toBeUndefined()
  expect(result.sessionClosedRoundTripsError?._tag).toBe('SessionReentryError')
  expect(result.sessionClosedRoundTripsError?.message).toContain('flips position across zero')
})

test('persistStableSnapshot retains exact reconciledAt fills for downstream resolution while keeping precomputed round trips strictly < reconciledAt and isolating foreign accounts', async () => {
  const reconciledAt = '2026-12-29T15:10:00.000Z'
  const { snapshot: base } = observedBrokerSnapshotFixture(accountId, reconciledAt, '2026-12-29T15:09:59.000000Z')
  const makeOrder = (brokerOrderId: string, side: OrderSide, qty: string, at: string) => ({
    value: {
      accountId,
      brokerOrderId,
      clientOrderId: `client-${brokerOrderId}`,
      assetId: 'asset-nvda',
      symbol: 'NVDA',
      assetClass: AssetClass.UsEquity as const,
      createdAt: at,
      updatedAt: at,
      submittedAt: at,
      filledAt: at,
      quantityAtoms: qty,
      filledQuantityAtoms: qty,
      filledAveragePriceMicros: '100000000',
      orderClass: OrderClass.Simple,
      orderType: OrderType.Limit,
      side,
      timeInForce: TimeInForce.Day,
      limitPriceMicros: '100000000',
      status: OrderStatus.Filled,
      extendedHours: false,
      observedAt: reconciledAt,
    },
    evidence: { ...evidence(`order-${brokerOrderId}`), observedAt: reconciledAt },
  })
  const makeFillRow = (
    activityId: string,
    brokerOrderId: string,
    side: OrderSide,
    qty: string,
    priceAtoms: string,
    at: string,
  ) => ({
    value: {
      accountId,
      activityId,
      cumulativeQuantityAtoms: qty,
      leavesQuantityAtoms: '0',
      priceAtoms,
      quantityAtoms: qty,
      side,
      symbol: 'NVDA',
      transactionTime: at,
      brokerOrderId,
      type: TradeActivityType.Fill,
      orderStatus: OrderStatus.Filled,
    },
    evidence: { ...evidence(`fill-${activityId}`), observedAt: reconciledAt },
  })
  const foreignFill: BrokerSnapshot['fills'][number] = {
    schemaVersion: 'bayn.fill.v2' as const,
    accountId: 'foreign-account-99',
    fillId: 'f-foreign-1',
    brokerOrderId: 'ord-foreign-1',
    clientOrderId: 'client-foreign-1',
    symbol: 'NVDA',
    side: ContractOrderSide.Sell,
    quantityAtoms: '500000000000',
    priceAtoms: '90000000000',
    feeMicros: '0',
    occurredAt: '2026-12-29T15:05:00.000Z',
  }
  const cut: StableBrokerSnapshot = {
    ...base,
    account: {
      value: { ...base.account.value, observedAt: reconciledAt },
      evidence: { ...evidence('acct-eq'), observedAt: reconciledAt },
    },
    positions: { value: [], evidence: { ...evidence('pos-eq'), observedAt: reconciledAt } },
    history: {
      orders: {
        observedAt: reconciledAt,
        rows: [
          makeOrder('ord-eq-1', OrderSide.Buy, '100000000000', '2026-12-29T15:00:00.000Z'),
          makeOrder('ord-eq-2', OrderSide.Sell, '100000000000', reconciledAt),
        ],
      },
      fills: [
        makeFillRow('f-eq-1', 'ord-eq-1', OrderSide.Buy, '100000000000', '100000000000', '2026-12-29T15:00:00.000Z'),
        makeFillRow('f-eq-2', 'ord-eq-2', OrderSide.Sell, '100000000000', '100001000000', reconciledAt),
      ],
      fees: [],
    },
  }
  const eqStore: ReconciliationPersistence = {
    ...store,
    events: {
      ...store.events,
      completeHistory: (events) => Effect.succeed(new Set(events.map((event) => event.sourceEventId))),
    },
    valuation: {
      ...store.valuation,
      hasAccountBaseline: () => Effect.succeed(true),
      value: () => Effect.succeed({ ...valuation, asOf: reconciledAt }),
    },
    reconciliation: {
      ...store.reconciliation,
      reconcile: (_, nextSnapshot) =>
        nextSnapshot.pipe(
          Effect.map((persisted) => ({
            snapshot: { ...persisted, fills: [...persisted.fills, foreignFill] },
            persisted: writeResult(persisted),
          })),
        ),
    },
  }
  const result = await Effect.runPromise(persistStableSnapshot(eqStore, cut, Effect.succeed(reconciledAt)))
  expect(result.sessionClosedRoundTripsError).toBeUndefined()
  expect(result.sessionFills).toBeDefined()
  expect(result.sessionFills!.map((fill) => fill.fillId)).toEqual(['f-eq-1', 'f-eq-2'])
  // Precomputed sessionClosedRoundTrips stays strictly `< reconciledAt`.
  expect(result.sessionClosedRoundTrips).toBeUndefined()
  // Stage 2 (inclusive cutoffAt === reconciledAt) and next observation (> reconciledAt) both derive the close.
  const expected = [{ symbol: 'NVDA', side: 'LONG' as const, netPnlMicros: '-120000', closedAt: reconciledAt }]
  expect(
    Result.getOrThrow(
      resolveCausalSessionReentry({
        sessionDate: '2026-12-29',
        accountId,
        cutoffAt: reconciledAt,
        cutoffInclusive: true,
        sessionFills: result.sessionFills!,
      }),
    ).sessionClosedRoundTrips,
  ).toEqual(expected)
  expect(
    Result.getOrThrow(
      resolveCausalSessionReentry({
        sessionDate: '2026-12-29',
        accountId,
        cutoffAt: '2026-12-29T15:10:00.001Z',
        sessionFills: result.sessionFills!,
      }),
    ).sessionClosedRoundTrips,
  ).toEqual(expected)
})

test('persistStableSnapshot fails closed instead of silently dropping corrupt negative-quantity fills', async () => {
  const reconciledAt = '2026-12-29T15:10:00.000Z'
  const { snapshot: base } = observedBrokerSnapshotFixture(accountId, reconciledAt, '2026-12-29T15:09:59.000000Z')
  const cut: StableBrokerSnapshot = {
    ...base,
    account: {
      value: { ...base.account.value, observedAt: reconciledAt },
      evidence: { ...evidence('acct-bad'), observedAt: reconciledAt },
    },
    positions: { value: [], evidence: { ...evidence('pos-bad'), observedAt: reconciledAt } },
    history: {
      orders: { observedAt: reconciledAt, rows: [] },
      fills: [],
      fees: [],
    },
  }
  const badFill: BrokerSnapshot['fills'][number] = {
    schemaVersion: 'bayn.fill.v2' as const,
    accountId,
    fillId: 'f-bad-qty',
    brokerOrderId: 'ord-bad',
    clientOrderId: 'client-bad',
    symbol: 'NVDA',
    side: ContractOrderSide.Buy,
    quantityAtoms: '-1000000000',
    priceAtoms: '100000000000',
    feeMicros: '0',
    occurredAt: '2026-12-29T15:00:00.000Z',
  }
  const badStore: ReconciliationPersistence = {
    ...store,
    events: {
      ...store.events,
      completeHistory: (events) => Effect.succeed(new Set(events.map((event) => event.sourceEventId))),
    },
    valuation: {
      ...store.valuation,
      hasAccountBaseline: () => Effect.succeed(true),
      value: () => Effect.succeed({ ...valuation, asOf: reconciledAt }),
    },
    reconciliation: {
      ...store.reconciliation,
      reconcile: (_, nextSnapshot) =>
        nextSnapshot.pipe(
          Effect.map((persisted) => ({
            snapshot: { ...persisted, fills: [badFill] },
            persisted: writeResult(persisted),
          })),
        ),
    },
  }
  const result = await Effect.runPromise(persistStableSnapshot(badStore, cut, Effect.succeed(reconciledAt)))
  expect(result.sessionFills).toBeUndefined()
  expect(result.sessionClosedRoundTrips).toBeUndefined()
  expect(result.sessionClosedRoundTripsError?._tag).toBe('SessionReentryError')
})

test('persistStableSnapshot retains overnight carry fills and emits closed losing round trips for today exits', async () => {
  const reconciledAt = '2026-12-29T18:05:00.000Z'
  const priorOpenAt = '2026-12-28T20:55:00.000Z'
  const todayCloseAt = '2026-12-29T18:02:00.000Z'
  const { snapshot: base } = observedBrokerSnapshotFixture(accountId, reconciledAt, '2026-12-29T18:04:59.000000Z')
  const makeOrder = (brokerOrderId: string, side: OrderSide, at: string) => ({
    value: {
      accountId,
      brokerOrderId,
      clientOrderId: `client-${brokerOrderId}`,
      assetId: 'asset-smh',
      symbol: 'SMH',
      assetClass: AssetClass.UsEquity as const,
      createdAt: at,
      updatedAt: at,
      submittedAt: at,
      filledAt: at,
      quantityAtoms: '100000000000',
      filledQuantityAtoms: '100000000000',
      filledAveragePriceMicros: '250000000',
      orderClass: OrderClass.Simple,
      orderType: OrderType.Limit,
      side,
      timeInForce: TimeInForce.Day,
      limitPriceMicros: '250000000',
      status: OrderStatus.Filled,
      extendedHours: false,
      observedAt: reconciledAt,
    },
    evidence: { ...evidence(`order-${brokerOrderId}`), observedAt: reconciledAt },
  })
  const makeFillRow = (
    activityId: string,
    brokerOrderId: string,
    side: OrderSide,
    priceMicros: string,
    at: string,
  ) => ({
    value: {
      accountId,
      activityId,
      cumulativeQuantityAtoms: '100000000000',
      leavesQuantityAtoms: '0',
      priceAtoms: `${priceMicros}000`,
      quantityAtoms: '100000000000',
      side,
      symbol: 'SMH',
      transactionTime: at,
      brokerOrderId,
      type: TradeActivityType.Fill,
      orderStatus: OrderStatus.Filled,
    },
    evidence: { ...evidence(`fill-${activityId}`), observedAt: reconciledAt },
  })
  const cut: StableBrokerSnapshot = {
    ...base,
    account: {
      value: { ...base.account.value, observedAt: reconciledAt },
      evidence: { ...evidence('acct-carry'), observedAt: reconciledAt },
    },
    positions: { value: [], evidence: { ...evidence('pos-carry'), observedAt: reconciledAt } },
    history: {
      orders: {
        observedAt: reconciledAt,
        rows: [
          makeOrder('ord-carry-open', OrderSide.Buy, priorOpenAt),
          makeOrder('ord-carry-close', OrderSide.Sell, todayCloseAt),
        ],
      },
      fills: [
        makeFillRow('f-carry-open', 'ord-carry-open', OrderSide.Buy, '250000000', priorOpenAt),
        makeFillRow('f-carry-close', 'ord-carry-close', OrderSide.Sell, '248000000', todayCloseAt),
      ],
      fees: [],
    },
  }
  const carryStore: ReconciliationPersistence = {
    ...store,
    events: {
      ...store.events,
      completeHistory: (events) => Effect.succeed(new Set(events.map((event) => event.sourceEventId))),
    },
    valuation: {
      ...store.valuation,
      hasAccountBaseline: () => Effect.succeed(true),
      value: () => Effect.succeed({ ...valuation, asOf: reconciledAt }),
    },
    reconciliation: {
      ...store.reconciliation,
      reconcile: (_, nextSnapshot) =>
        nextSnapshot.pipe(Effect.map((persisted) => ({ snapshot: persisted, persisted: writeResult(persisted) }))),
    },
  }
  const result = await Effect.runPromise(persistStableSnapshot(carryStore, cut, Effect.succeed(reconciledAt)))
  expect(result.sessionClosedRoundTripsError).toBeUndefined()
  expect(result.sessionFills?.map((f) => f.fillId)).toEqual(['f-carry-close'])
  expect(result.sessionPriorFills?.map((f) => f.fillId)).toEqual(['f-carry-open'])
  expect(result.sessionClosedRoundTrips).toHaveLength(1)
  expect(result.sessionClosedRoundTrips?.[0]?.symbol).toBe('SMH')
  expect(result.sessionClosedRoundTrips?.[0]?.side).toBe('LONG')
  expect(BigInt(result.sessionClosedRoundTrips![0]!.netPnlMicros) < 0n).toBe(true)
})

test('persistStableSnapshot surfaces sessionClosedRoundTripsError on stale Filled order and flat position divergence', async () => {
  const reconciledAt = '2026-12-29T18:05:00.000Z'
  const { snapshot: base } = observedBrokerSnapshotFixture(accountId, reconciledAt, '2026-12-29T18:04:59.000000Z')
  const cut: StableBrokerSnapshot = {
    ...base,
    account: {
      value: { ...base.account.value, observedAt: reconciledAt },
      evidence: { ...evidence('acct-div'), observedAt: reconciledAt },
    },
    positions: { value: [], evidence: { ...evidence('pos-div'), observedAt: reconciledAt } },
    history: {
      orders: { observedAt: reconciledAt, rows: [] },
      fills: [],
      fees: [],
    },
  }
  const staleOrderStore: ReconciliationPersistence = {
    ...store,
    events: {
      ...store.events,
      completeHistory: (events) => Effect.succeed(new Set(events.map((event) => event.sourceEventId))),
    },
    valuation: {
      ...store.valuation,
      hasAccountBaseline: () => Effect.succeed(true),
      value: () => Effect.succeed({ ...valuation, asOf: reconciledAt }),
    },
    reconciliation: {
      ...store.reconciliation,
      reconcile: (_, nextSnapshot) =>
        nextSnapshot.pipe(
          Effect.map((persisted) => ({
            snapshot: {
              ...persisted,
              orders: [
                {
                  schemaVersion: 'bayn.order.v3' as const,
                  accountId,
                  brokerOrderId: 'ord-stale-filled',
                  clientOrderId: 'cli-stale-filled',
                  symbol: 'SMH',
                  side: ContractOrderSide.Buy,
                  orderType: ContractOrderType.Limit,
                  timeInForce: ContractTimeInForce.Day,
                  quantityAtoms: '100000000000',
                  filledQuantityAtoms: '0',
                  limitPriceMicros: '250000000',
                  status: ContractOrderStatus.Filled,
                  observedAt: reconciledAt,
                },
              ],
            },
            persisted: writeResult(persisted),
          })),
        ),
    },
  }
  const staleRes = await Effect.runPromise(persistStableSnapshot(staleOrderStore, cut, Effect.succeed(reconciledAt)))
  expect(staleRes.sessionClosedRoundTripsError?._tag).toBe('SessionReentryError')

  const missingCloseStore: ReconciliationPersistence = {
    ...staleOrderStore,
    reconciliation: {
      ...store.reconciliation,
      reconcile: (_, nextSnapshot) =>
        nextSnapshot.pipe(
          Effect.map((persisted) => ({
            snapshot: {
              ...persisted,
              fills: [
                {
                  schemaVersion: 'bayn.fill.v2' as const,
                  accountId,
                  fillId: 'f-open-only',
                  brokerOrderId: 'ord-open-only',
                  clientOrderId: 'cli-open-only',
                  symbol: 'SMH',
                  side: ContractOrderSide.Buy,
                  quantityAtoms: '100000000000',
                  priceAtoms: '250000000000',
                  feeMicros: '0',
                  occurredAt: '2026-12-29T18:00:00.000Z',
                },
              ],
            },
            persisted: writeResult(persisted),
          })),
        ),
    },
  }
  const missingCloseRes = await Effect.runPromise(
    persistStableSnapshot(missingCloseStore, cut, Effect.succeed(reconciledAt)),
  )
  expect(missingCloseRes.sessionClosedRoundTripsError?._tag).toBe('SessionReentryError')
})
