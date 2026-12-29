import { entryProviderFixture } from '../jev/entry-inference.test-support'
import { makeReplayInferenceBudget } from './inference-timing'
import { chartProviderFixture } from '../jev/entry-inference.test-support'
import { equityMarketProfile } from '../jev/markets'

import { expect, test } from 'bun:test'
import { Chunk, Clock, Deferred, Effect, Exit, Fiber, Result, Scope, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import {
  AssetClass,
  AssetExchange,
  AssetStatus,
  OrderCollection,
  OrderSide as BrokerOrderSide,
  OrderStatus,
  OrderType as BrokerOrderType,
  SortDirection,
  TimeInForce as BrokerTimeInForce,
  TradeActivityType,
} from '../broker/alpaca/model'
import { normalizeAssetResult } from '../broker/alpaca/normalizers'
import { prepareAccounting } from '../accounting/domain'
import { IntentState, OrderSide, OrderType, TimeInForce, type Intent } from '../execution/contracts'
import { streamingFixture } from '../testing/streaming-market-fixture'
import { canonicalHashV1Result, canonicalJsonV1Result } from '../hash'
import type { IntradayQuote } from '../market-data/intraday/model'
import {
  makeReplayBroker,
  ReplayBrokerFailure,
  replayBrokerNotificationHash,
  summarizeReplayBrokerState,
  type ReplayBrokerConfig,
} from './broker'
import { fillObservation, orderObservation, positionSnapshot } from '../broker/observations'
import { replayFeeActivity } from './broker-fees'
import { applyReplayFill, createReplayLedger } from './ledger'
import { restoreReplayBrokerCheckpoint, type ReplayBrokerCheckpoint } from './broker-checkpoint'
import { ReplayQuoteRejection, replayArrivalQuote } from './broker-execution-evidence'
import { readEquityExecutionTape } from './equity-execution-tape'
import { equityExecutionTapeFixture } from './equity-execution-tape.test-support'
import { makeReplayInferenceTiming } from './inference-timing'
import {
  emptyStreamingProjection,
  incorporateRecordedMarketValue,
  observedQuoteAt,
  type ObservedMarketValue,
} from '../market-data/streaming/projection'

const runId = 'a'.repeat(64)
const observedAt = '2026-09-04T14:31:00.000Z'
const startMs = Date.parse(observedAt)
const { protocol, snapshot } = streamingFixture()
const originalQuote = snapshot.quotes.find((value) => value.symbol === 'AAPL')
if (originalQuote === undefined) throw new Error('Missing quote fixture')
const quote = {
  ...originalQuote,
  eventAt: observedAt,
  ingestedAt: observedAt,
  bidPrice: 100,
  askPrice: 100,
  bidSize: 100,
  askSize: 100,
}
const observedQuote = (value: IntradayQuote, availableAtMs = startMs) => ({
  value,
  availableAtMs,
  sequence: 1,
  recordHash: Result.getOrThrow(canonicalHashV1Result(value)),
})
const observedQuoteAtTime = (at: number, overrides: Partial<IntradayQuote> = {}) => {
  const instant = new Date(at).toISOString()
  return observedQuote({ ...quote, eventAt: instant, ingestedAt: instant, ...overrides }, at)
}

const openingQuote = observedQuote(quote)
const thinQuoteAtOpen = () => Effect.succeed(observedQuote({ ...quote, askSize: 2 }))

const config: ReplayBrokerConfig = {
  runId,
  sourceManifestHash: 'c'.repeat(64),
  protocol,
  openingCashMicros: '10000000000',
  assumptions: { latencyMs: 100, slippageBps: 0, availableLiquidityPpm: 1_000_000, feeMultiplierPpm: 1_000_000 },
  fractionalTrading: false,
  calendar: [{ session_open: '0930', session_close: '1600', date: '2026-09-04', open: '09:30', close: '16:00' }],
  assets: [
    Result.getOrThrow(
      normalizeAssetResult(
        {
          id: '12345678-1234-4234-8234-123456789abc',
          symbol: 'AAPL',
          class: AssetClass.UsEquity,
          exchange: AssetExchange.Nasdaq,
          status: AssetStatus.Active,
          tradable: true,
          fractionable: true,
        },
        'AAPL',
        observedAt,
      ),
    ),
  ],
  quoteAt: () => Effect.succeed(openingQuote),
}
const intent = (overrides: Partial<Intent> = {}): Intent => ({
  schemaVersion: 'bayn.execution-intent.v5',
  intentId: '1'.repeat(64),
  riskDecisionId: '6'.repeat(64),
  authorityGenerationHash: '2'.repeat(64),
  cycleId: '3'.repeat(64),
  decisionHash: '4'.repeat(64),
  policyHash: '5'.repeat(64),
  strategyName: 'intraday-momentum',
  accountId: `replay-${runId}`,
  clientOrderId: 'replay-buy-1',
  symbol: 'AAPL',
  side: OrderSide.Buy,
  orderType: OrderType.Limit,
  timeInForce: TimeInForce.Day,
  quantityAtoms: '5000000000',
  notionalLimitMicros: '505000000',
  limitPriceMicros: '101000000',
  state: IntentState.IoStarted,
  createdAt: observedAt,
  ...overrides,
})
const setup = (overrides: Partial<ReplayBrokerConfig> = {}) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(startMs)
    return yield* makeReplayBroker({ ...config, ...overrides })
  })
const restore = (checkpoint: ReplayBrokerCheckpoint, overrides: Partial<ReplayBrokerConfig> = {}) =>
  makeReplayBroker({
    ...config,
    ...overrides,
    restoreCheckpoint: { value: checkpoint, expectedHash: checkpoint.checkpointHash },
  })

type Broker = Effect.Success<ReturnType<typeof setup>>
const submit = (broker: Broker, order: Intent) =>
  Effect.gen(function* () {
    const pending = yield* broker.mutation.submit(order).pipe(Effect.forkChild({ startImmediately: true }))
    yield* TestClock.adjust(100)
    return yield* Fiber.join(pending)
  })
const run = <A, E>(program: Effect.Effect<A, E, Scope.Scope>) =>
  Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(TestClock.layer())))

test('an equity-only replay account leaves crypto eligibility unknown', async () => {
  const account = await run(setup().pipe(Effect.flatMap((broker) => broker.read.account)))
  expect(account.value.cryptoStatus).toBeNull()
  expect(account.value.nonMarginableBuyingPowerMicros).toBeNull()
})

test('a source-only wake preserves the replay reconciliation cut until broker facts change', async () => {
  await run(
    Effect.gen(function* () {
      const broker = yield* setup()
      const { cut } = yield* broker.read.projection.reconciliationSnapshot
      if (cut === undefined) throw new Error('Expected a stable replay reconciliation cut')
      yield* TestClock.adjust(500)
      yield* broker.observeMarket(startMs + 500, null)
      expect(yield* broker.isReconciliationCutCurrent(cut)).toBe(true)
      yield* submit(broker, intent())
      expect(yield* broker.isReconciliationCutCurrent(cut)).toBe(false)
    }),
  )
})

test('simulated mutation receipts retain the original dispatch and completion clocks', async () => {
  await run(
    Effect.gen(function* () {
      const broker = yield* setup()
      const receipt = yield* submit(broker, intent())
      expect(receipt.evidence.routing).toEqual({
        startedAt: observedAt,
        requestDispatchedAt: observedAt,
        completedAt: new Date(startMs + 100).toISOString(),
      })
      const canceled = yield* broker.mutation.cancel(receipt.order.brokerOrderId)
      expect(canceled.evidence.routing).toEqual({
        startedAt: new Date(startMs + 100).toISOString(),
        requestDispatchedAt: new Date(startMs + 100).toISOString(),
        completedAt: new Date(startMs + 100).toISOString(),
      })
    }),
  )
})

test('routing observation does not resynchronize the market or add submission clock reads', async () => {
  await run(
    Effect.gen(function* () {
      let reads = 0
      const broker = yield* setup({
        submissionTime: Effect.sync(() => {
          reads += 1
          return observedAt
        }),
      })
      const receipt = yield* submit(broker, intent())
      expect(reads).toBe(1)
      yield* broker.mutation.cancel(receipt.order.brokerOrderId)
      expect(reads).toBe(1)
    }),
  )
})

test.each([false, true])(
  'broker snapshot retry advances the owned replay timeline or reports failure: %s',
  async (advanceFails) => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const advances: number[] = []
        const broker = yield* setup({
          advanceToArrival: (at) =>
            Effect.sync(() => advances.push(at)).pipe(
              Effect.andThen(
                advanceFails && at > startMs + 100
                  ? Effect.fail(new ReplayBrokerFailure({ message: 'Synthetic timeline persistence failure' }))
                  : TestClock.setTime(at),
              ),
            ),
        })
        yield* broker.mutation.submit(intent())
        const projection = broker.read.projection
        if (projection === undefined) throw new Error('Missing broker projection')
        const result = yield* Effect.result(
          projection.reconciliationSnapshot.pipe(Effect.map(({ snapshot }) => snapshot)),
        )
        if (advanceFails) {
          expect(result).toMatchObject({
            _tag: 'Failure',
            failure: { operation: 'preflight', message: 'Replay broker snapshot failed' },
          })
        } else {
          const snapshot = Result.getOrThrow(result)
          expect(snapshot.history.orders.rows).toHaveLength(1)
          expect(snapshot.history.fills).toHaveLength(1)
          expect(snapshot.positions.value).toHaveLength(1)
        }
        expect(advances).toEqual([startMs + 100, startMs + 600])
        expect(yield* Clock.currentTimeMillis).toBe(startMs + (advanceFails ? 100 : 600))
        expect((yield* broker.checkpoint).state.fills).toHaveLength(1)
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
      { signal: AbortSignal.timeout(2000) },
    )
  },
)

test('same-millisecond round trips preserve fill accounting order across checkpoint restore', async () => {
  await run(
    Effect.gen(function* () {
      const frozen = { ...config, assumptions: { ...config.assumptions, latencyMs: 0 } }
      let broker = yield* setup(frozen)
      yield* broker.mutation.submit(intent())
      const bought = yield* broker.checkpoint
      broker = yield* restore(bought, frozen)
      yield* broker.mutation.submit(
        intent({
          clientOrderId: 'same-millisecond-sell',
          side: OrderSide.Sell,
          limitPriceMicros: '99000000',
          notionalLimitMicros: '495000000',
        }),
      )
      const flat = yield* broker.checkpoint
      expect(flat.state.ledger.positions).toEqual([])
      expect(flat.state.fills.map((fill) => fill.transactionTime)).toEqual([observedAt, observedAt])
      expect(
        [...flat.state.fills].sort((a, b) => a.activityId.localeCompare(b.activityId)).map((fill) => fill.side),
      ).toEqual([BrokerOrderSide.Buy, BrokerOrderSide.Sell])
      const activities = yield* broker.read.fillActivities({ direction: SortDirection.Ascending })
      const orders = yield* broker.read.orders()
      let position = { quantityAtoms: '0', costMicros: '0' }
      for (const activity of activities.value.items) {
        const order = orders.value.find((value) => value.brokerOrderId === activity.brokerOrderId)
        if (order === undefined) throw new Error('Fill order is missing')
        const observation = Result.getOrThrow(fillObservation(activity, order, activities.evidence))
        const prepared = Result.getOrThrow(prepareAccounting(observation.contentHash, observation.fill, position, 1))
        position = {
          quantityAtoms: (BigInt(position.quantityAtoms) + BigInt(prepared.transaction.quantityDeltaAtoms)).toString(),
          costMicros: (BigInt(position.costMicros) + BigInt(prepared.transaction.costBasisDeltaMicros)).toString(),
        }
      }
      expect(position).toEqual({ quantityAtoms: '0', costMicros: '0' })
      const restored = yield* restore(flat, frozen)
      expect((yield* restored.snapshot).fills).toEqual(flat.state.fills)
    }),
  )
})

test('an equity DAY order remains open when its first arrival cannot fill', async () => {
  const result = await run(
    Effect.gen(function* () {
      const broker = yield* setup({ assumptions: { ...config.assumptions, slippageBps: 1 } })
      const submitted = yield* submit(
        broker,
        intent({
          limitPriceMicros: ((BigInt('500000000') * 1000000000n) / BigInt('5000000000')).toString(),
          notionalLimitMicros: '500000000',
        }),
      )
      const open = (yield* broker.read.orders({ status: OrderCollection.Open })).value
      const account = (yield* broker.read.account).value
      expect(account.cashMicros).toBe(config.openingCashMicros)
      expect(account.buyingPowerMicros).toBe('9500000000')
      yield* broker.mutation.cancel(submitted.order.brokerOrderId)
      expect((yield* broker.read.account).value.buyingPowerMicros).toBe(config.openingCashMicros)
      return { submitted, open }
    }),
  )
  expect(result.submitted.order.status).toBe(OrderStatus.New)
  expect(result.submitted.order.filledQuantityAtoms).toBe('0')
  expect(result.open.map((order) => order.brokerOrderId)).toEqual([result.submitted.order.brokerOrderId])
})

test('a DAY order captures a later brief crossing before the next account poll', async () => {
  const state = await run(
    Effect.gen(function* () {
      const broker = yield* setup({ assumptions: { ...config.assumptions, slippageBps: 1 } })
      yield* submit(
        broker,
        intent({
          limitPriceMicros: ((BigInt('500000000') * 1000000000n) / BigInt('5000000000')).toString(),
          notionalLimitMicros: '500000000',
        }),
      )
      for (const [delay, price, offset] of [
        [1_000, 99, '2'],
        [1_100, 101, '3'],
      ] as const) {
        const at = startMs + delay
        yield* broker.observeMarket(
          at,
          observedQuoteAtTime(at, {
            bidPrice: price,
            askPrice: price,
            sourceOffset: offset,
          }),
        )
      }
      yield* TestClock.setTime(startMs + 2_000)
      return yield* broker.snapshot
    }),
  )
  expect(state.orders[0]?.order.status).toBe(OrderStatus.Filled)
  expect(state.ledger.fills).toHaveLength(1)
  expect(state.ledger.fills[0]?.observedAt).toBe('2026-09-04T14:31:01.000Z')
  expect(state.ledger.fills[0]?.priceMicros).toBe('99010000')
})

test('a resting order retains missed quotes without emitting a broker change', async () => {
  await run(
    Effect.gen(function* () {
      const assumptions = { ...config.assumptions, slippageBps: 1 }
      const broker = yield* setup({ assumptions })
      yield* submit(
        broker,
        intent({
          limitPriceMicros: '100000000',
          notionalLimitMicros: '500000000',
        }),
      )
      const opened = yield* broker.passSnapshot
      const missedAt = startMs + 1_000
      yield* TestClock.setTime(missedAt)
      yield* broker.observeMarket(
        missedAt,
        observedQuoteAtTime(missedAt, { bidPrice: 101, askPrice: 101, sourceOffset: '2' }),
      )
      const missed = yield* broker.passSnapshot
      expect(missed.orders[0]?.executions.length).toBe((opened.orders[0]?.executions.length ?? 0) + 1)
      expect(missed.orders[0]?.order.updatedAt).not.toBe(opened.orders[0]?.order.updatedAt)
      expect(Result.getOrThrow(replayBrokerNotificationHash(missed))).toBe(
        Result.getOrThrow(replayBrokerNotificationHash(opened)),
      )
      const checkpoint = yield* broker.checkpoint
      const restored = yield* restore(checkpoint, { assumptions })
      expect(yield* restored.snapshot).toEqual(yield* broker.snapshot)

      const crossingAt = startMs + 1_100
      yield* TestClock.setTime(crossingAt)
      yield* broker.observeMarket(
        crossingAt,
        observedQuoteAtTime(crossingAt, { bidPrice: 99, askPrice: 99, sourceOffset: '3' }),
      )
      const filled = yield* broker.passSnapshot
      expect(filled.ledger.fills).toHaveLength(1)
      const order = filled.orders[0]
      if (order === undefined || order.executions.length === 0)
        throw new Error('Expected recorded executions for the filled resting order')
      let executions = order.executions
      while (executions.length < 1_000_000) executions = Chunk.appendAll(executions, executions)
      const reportState = summarizeReplayBrokerState({ ...filled, orders: [{ ...order, executions }] })
      const serialized = Result.getOrThrow(canonicalJsonV1Result(reportState))
      const { executions: _executions, ...retainedOrder } = order
      expect(JSON.parse(serialized)).toEqual({
        ...filled,
        schemaVersion: 'bayn.simulated-broker-summary.v1',
        orders: [{ ...retainedOrder, executionCount: executions.length }],
      })
      expect(Result.getOrThrow(replayBrokerNotificationHash(filled))).not.toBe(
        Result.getOrThrow(replayBrokerNotificationHash(missed)),
      )
    }),
  )
})

test('a partial DAY order resumes after restart and retains each fill and fee activity', async () => {
  const laterAt = startMs + 1_000
  const firstQuote = observedQuote({ ...quote, askSize: 2 })
  const laterQuote = observedQuoteAtTime(laterAt, {
    bidPrice: 100.5,
    askPrice: 100.5,
    sourceOffset: '2',
  })
  const quoteAt: ReplayBrokerConfig['quoteAt'] = (_symbol, at) => Effect.succeed(at < laterAt ? firstQuote : laterQuote)
  const result = await run(
    Effect.gen(function* () {
      const broker = yield* setup({ quoteAt })
      const first = yield* submit(broker, intent())
      const checkpoint = yield* broker.checkpoint
      const restored = yield* restore(checkpoint, { quoteAt })
      yield* restored.observeMarket(laterAt, laterQuote)
      yield* TestClock.setTime(laterAt)
      const completed = yield* restored.checkpoint
      const secondRestore = yield* restore(completed, { quoteAt })
      yield* secondRestore.observeMarket(laterAt, laterQuote)
      return { first, state: yield* restored.snapshot, recovered: yield* secondRestore.snapshot }
    }),
  )
  expect(result.first.order.status).toBe(OrderStatus.PartiallyFilled)
  expect(result.first.order.filledQuantityAtoms).toBe('2000000000')
  expect(result.state.orders[0]?.order.status).toBe(OrderStatus.Filled)
  expect(result.state.orders[0]?.order.filledAveragePriceMicros).toBe('100300000')
  expect(result.state.fills.map((fill) => fill.quantityAtoms)).toEqual(['2000000000', '3000000000'])
  expect(result.state.fills.map((fill) => fill.cumulativeQuantityAtoms)).toEqual(['2000000000', '5000000000'])
  expect(new Set(result.state.fills.map((fill) => fill.activityId)).size).toBe(2)
  expect(result.recovered).toEqual(result.state)
})

test('DAY recovery retains distinct fills from quotes available in the same millisecond', async () => {
  const universe = {
    universeId: equityMarketProfile.universeId,
    universeSymbolHash: equityMarketProfile.universeSymbolHash,
    symbols: equityMarketProfile.universe,
    topics: { ...equityMarketProfile.sourceTopics, features: 'torghut.market-features.v1' },
  }
  await run(
    Effect.gen(function* () {
      let projection = incorporateRecordedMarketValue(
        emptyStreamingProjection('equal-time-day-fills'),
        { ...quote, askSize: 0 },
        universe,
        startMs,
      )
      const quoteAt: ReplayBrokerConfig['quoteAt'] = (symbol, atMs, source) =>
        Effect.sync(() => observedQuoteAt(projection, symbol, atMs, source))
      const broker = yield* setup({ quoteAt })
      yield* submit(
        broker,
        intent({
          limitPriceMicros: ((BigInt('303000000') * 1000000000n) / BigInt('3000000000')).toString(),
          quantityAtoms: '3000000000',
          notionalLimitMicros: '303000000',
        }),
      )
      const atMs = startMs + 1_000
      yield* TestClock.setTime(atMs)
      for (const [index, price] of [99, 100].entries()) {
        projection = incorporateRecordedMarketValue(
          projection,
          {
            ...quote,
            sourceOffset: String(BigInt(quote.sourceOffset) + BigInt(index + 1)),
            eventAt: new Date(atMs).toISOString(),
            ingestedAt: new Date(atMs).toISOString(),
            bidPrice: price,
            askPrice: price,
            askSize: 1,
          },
          universe,
          atMs,
        )
        const incoming = projection.quotes.get('AAPL')
        if (incoming === undefined) throw new Error('Missing accepted equal-time quote')
        yield* broker.observeMarket(atMs, incoming)
      }
      const checkpoint = yield* broker.checkpoint
      expect(checkpoint.state.orders[0]?.order.status).toBe(OrderStatus.PartiallyFilled)
      expect(checkpoint.state.ledger.fills.map((fill) => fill.observedAt)).toEqual([
        new Date(atMs).toISOString(),
        new Date(atMs).toISOString(),
      ])
      expect(new Set(checkpoint.state.ledger.fills.map((fill) => fill.quoteSource.offset)).size).toBe(2)
      const restored = yield* restore(checkpoint, { quoteAt })
      expect(yield* restored.snapshot).toEqual(yield* broker.snapshot)
      const current = projection.quotes.get('AAPL')
      if (current === undefined) throw new Error('Missing accepted equal-time quote')
      yield* restored.observeMarket(atMs, current)
      expect(yield* restored.snapshot).toEqual(yield* broker.snapshot)
    }),
  )
})

test('canceling a resting DAY order prevents execution on subsequent quotes', async () => {
  const state = await run(
    Effect.gen(function* () {
      const broker = yield* setup({ assumptions: { ...config.assumptions, slippageBps: 1 } })
      const submitted = yield* submit(
        broker,
        intent({
          limitPriceMicros: ((BigInt('500000000') * 1000000000n) / BigInt('5000000000')).toString(),
          notionalLimitMicros: '500000000',
        }),
      )
      const canceled = yield* broker.mutation.cancel(submitted.order.brokerOrderId)
      expect(canceled.evidence.status).toBe(204)
      expect(canceled.evidence.contentHash).toBe(Result.getOrThrow(canonicalHashV1Result(null)))
      const at = startMs + 1_000
      yield* broker.observeMarket(
        at,
        observedQuoteAtTime(at, {
          bidPrice: 99,
          askPrice: 99,
          sourceOffset: '2',
        }),
      )
      yield* TestClock.setTime(at)
      return yield* broker.snapshot
    }),
  )
  expect(state.orders[0]?.order.status).toBe(OrderStatus.Canceled)
  expect(state.ledger.fills).toEqual([])
})

test.serial('expiration reads format one session date per working DAY order and none for terminal orders', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(Intl.DateTimeFormat.prototype, 'format')
  if (descriptor?.get === undefined) throw new Error('Missing Intl format getter')
  const getFormat = (formatter: Intl.DateTimeFormat) => descriptor.get?.call(formatter) as Intl.DateTimeFormat['format']
  let formats = 0
  Object.defineProperty(Intl.DateTimeFormat.prototype, 'format', {
    ...descriptor,
    get(this: Intl.DateTimeFormat) {
      const format = getFormat(this)
      return (value?: number | Date) => {
        formats += 1
        return format(value)
      }
    },
  })
  try {
    await run(
      Effect.gen(function* () {
        const broker = yield* setup({
          assumptions: { ...config.assumptions, slippageBps: 1 },
          calendar: [
            ...Array.from({ length: 19 }, (_, index) => ({
              date: `2026-08-${String(index + 1).padStart(2, '0')}` as ReplayBrokerConfig['calendar'][number]['date'],
              open: '09:30',
              close: '16:00',
              session_open: '0930',
              session_close: '1600',
            })),
            ...config.calendar,
          ],
        })
        const submitted = yield* submit(
          broker,
          intent({ limitPriceMicros: '100000000', notionalLimitMicros: '500000000' }),
        )
        formats = 0
        const resting = yield* broker.snapshot
        expect(resting.orders[0]?.order.status).toBe(OrderStatus.New)
        expect(formats).toBe(1)
        yield* broker.mutation.cancel(submitted.order.brokerOrderId)
        formats = 0
        const canceled = yield* broker.snapshot
        expect(canceled.orders[0]?.order.status).toBe(OrderStatus.Canceled)
        expect(formats).toBe(0)
      }),
    )
  } finally {
    Object.defineProperty(Intl.DateTimeFormat.prototype, 'format', descriptor)
  }
})

test('an extended-hours DAY order expires at the broker session end, including without another quote', async () => {
  const result = await run(
    Effect.gen(function* () {
      const broker = yield* setup({
        assumptions: { ...config.assumptions, slippageBps: 1 },
        calendar: [
          {
            ...config.calendar[0],
            date: '2026-09-04',
            open: '09:30',
            close: '16:00',
            session_open: '0400',
            session_close: '2000',
          },
        ],
      })
      const submitted = yield* submit(
        broker,
        intent({
          limitPriceMicros: ((BigInt('500000000') * 1000000000n) / BigInt('5000000000')).toString(),
          notionalLimitMicros: '500000000',
        }),
      )
      yield* TestClock.setTime(Date.parse('2026-09-04T21:00:00.000Z'))
      const afterData = yield* broker.read.orderById(submitted.order.brokerOrderId)
      yield* TestClock.setTime(Date.parse('2026-09-05T00:00:00.000Z'))
      const expired = yield* broker.read.orderById(submitted.order.brokerOrderId)
      return { afterData, expired, state: yield* broker.snapshot }
    }),
  )
  expect(result.afterData.value.status).toBe(OrderStatus.New)
  expect(result.expired.value.status).toBe(OrderStatus.Expired)
  expect(result.expired.value.updatedAt).toBe('2026-09-05T00:00:00.000Z')
  expect(result.state.ledger.fills).toEqual([])
})

test('an unfilled DAY evaluation retains the actual arrival quote, modeled price and reason in its durable checkpoint', async () => {
  const checkpoint = await run(
    Effect.gen(function* () {
      const broker = yield* setup({ assumptions: { ...config.assumptions, slippageBps: 1 } })
      yield* submit(
        broker,
        intent({
          limitPriceMicros: ((BigInt('500000000') * 1000000000n) / BigInt('5000000000')).toString(),
          notionalLimitMicros: '500000000',
        }),
      )
      return yield* broker.checkpoint
    }),
  )
  expect(checkpoint.state.orders[0]?.executions.at(-1)).toMatchObject({
    arrivedAt: '2026-09-04T14:31:00.100Z',
    quote: {
      eventAt: observedAt,
      availableAtMs: startMs,
      ageNanos: '100000000',
      askPrice: 100,
      askSize: 100,
      sourceOffset: quote.sourceOffset,
    },
    outcome: { status: 'unfilled', reason: 'adverse-price-exceeds-limit', adversePriceMicros: '100010000' },
  })
  expect(checkpoint.state.orders[0]?.order.filledQuantityAtoms).toBe('0')
})

test('checkpoint restore rejects a rehashed change to native duration or extended hours', async () => {
  await run(
    Effect.gen(function* () {
      const broker = yield* setup()
      yield* submit(broker, intent())
      const checkpoint = yield* broker.checkpoint
      const { checkpointHash: _, ...material } = checkpoint
      for (const changed of [{ timeInForce: BrokerTimeInForce.ImmediateOrCancel }, { extendedHours: false }]) {
        const forgedMaterial = {
          ...material,
          state: {
            ...material.state,
            orders: material.state.orders.map((value) => ({
              ...value,
              order: { ...value.order, ...changed },
            })),
          },
        }
        const forged = { ...forgedMaterial, checkpointHash: Result.getOrThrow(canonicalHashV1Result(forgedMaterial)) }
        expect(Result.isFailure(restoreReplayBrokerCheckpoint(forged, config))).toBe(true)
      }
    }),
  )
})

test('historical arrival scheduler advances data before delivery without a wall-time polling loop', async () => {
  const arrivals: number[] = []
  const result = await run(
    Effect.gen(function* () {
      const broker = yield* setup({
        advanceToArrival: (atMs) =>
          Effect.sync(() => {
            arrivals.push(atMs)
          }).pipe(Effect.andThen(TestClock.setTime(atMs))),
        quoteAt: (_symbol, atMs) =>
          Effect.succeed(observedQuote({ ...quote, askPrice: arrivals.includes(atMs) ? 100.5 : 100 })),
      })
      const filled = yield* broker.mutation.submit(intent())
      yield* broker.mutation.submit(intent())
      return filled
    }),
  )
  expect(arrivals).toEqual([startMs + 100])
  expect(result.order.filledAveragePriceMicros).toBe('100500000')
  expect(result.order.filledAt).toBe('2026-09-04T14:31:00.100Z')
})

test.each([0, 100])(
  'replay parsing cannot expose future quotes while %sms persistence delay remains measured',
  async (persistenceMs) => {
    const result = await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(startMs)
        const providerClock = yield* TestClock.make()
        yield* providerClock.setTime(0)
        let excludedSourceMillis = 0
        const timing = yield* makeReplayInferenceTiming({
          budget: makeReplayInferenceBudget(1000),
          measureDatabaseTime: (operation) => operation,
          providers: {
            jev: entryProviderFixture(
              { evaluate: () => Effect.die('This timing case does not need inference') },
              chartProviderFixture,
            ),
          },
          providerClock,
          retain: () => Effect.void,
          advanceTo: (at) =>
            TestClock.setTime(at).pipe(
              Effect.andThen(providerClock.adjust(5000)),
              Effect.tap(() =>
                Effect.sync(() => {
                  excludedSourceMillis += 5000
                }),
              ),
            ),
          advanceDeadlineTo: (at) => TestClock.setTime(at),
          excludedSourceMillis: Effect.sync(() => excludedSourceMillis),
        })
        let lastArrival = startMs
        const broker = yield* setup({
          submissionTime: timing.currentUtcInstant,
          assumptions: { ...config.assumptions, latencyMs: 10 },
          advanceToArrival: (at) =>
            Effect.sync(() => {
              lastArrival = at
            }).pipe(Effect.andThen(TestClock.setTime(at))),
          quoteAt: (_symbol, at) =>
            Effect.succeed(
              observedQuote(
                { ...quote, askPrice: at >= startMs + 100 ? 100.5 : 100 },
                at >= startMs + 100 ? startMs + 100 : startMs,
              ),
            ),
        })
        const completed = yield* timing.run(
          Effect.gen(function* () {
            const authorizedAt = yield* timing.currentUtcInstant
            yield* providerClock.adjust(persistenceMs)
            const submitted = yield* broker.mutation.submit(intent())
            return { authorizedAt, order: submitted.order, checkpoint: yield* broker.checkpoint, lastArrival }
          }),
        )
        return { ...completed, marketAfter: yield* Clock.currentTimeMillis }
      }),
    )
    const submittedAt = result.order.submittedAt
    if (submittedAt === undefined) throw new Error('Measured replay order is missing its submission time')
    expect(Date.parse(result.authorizedAt)).toBe(startMs)
    expect(Date.parse(submittedAt)).toBeGreaterThanOrEqual(Date.parse(result.authorizedAt))
    expect(Date.parse(submittedAt)).toBe(startMs + persistenceMs)
    expect(result.lastArrival).toBe(Date.parse(submittedAt) + 10)
    expect(result.marketAfter).toBe(result.lastArrival)
    expect(result.order.filledAveragePriceMicros).toBe(persistenceMs === 0 ? '100000000' : '100500000')
    expect(result.checkpoint.state.orders[0]?.executions.at(-1)?.quote?.availableAtMs).toBe(startMs + persistenceMs)
  },
)

test('an unavailable measured submission clock cannot create a replay order or fill', async () => {
  const result = await run(
    Effect.gen(function* () {
      const broker = yield* setup({
        submissionTime: Effect.fail(new ReplayBrokerFailure({ message: 'Measured clock unavailable' })),
        advanceToArrival: (at) => TestClock.setTime(at),
      })
      const submitted = yield* broker.mutation.submit(intent()).pipe(Effect.exit)
      return { submitted, state: yield* broker.snapshot }
    }),
  )
  expect(Exit.isFailure(result.submitted)).toBe(true)
  expect(result.state.orders).toEqual([])
  expect(result.state.fills).toEqual([])
})

test('an inaccurate historical scheduler cannot manufacture a fill', async () => {
  const result = await run(
    Effect.gen(function* () {
      const broker = yield* setup({ advanceToArrival: (atMs) => TestClock.setTime(atMs + 1) })
      const submitted = yield* Effect.exit(broker.mutation.submit(intent()))
      return { submitted, state: yield* broker.snapshot }
    }),
  )
  expect(Exit.isFailure(result.submitted)).toBe(true)
  expect(result.state.fills).toEqual([])
  expect(result.state.orders[0]?.order.status).toBe(OrderStatus.Canceled)
})

test('arrival quote drives partial DAY fill and the remainder stays active', async () => {
  const result = await run(
    Effect.gen(function* () {
      const broker = yield* setup({
        quoteAt: (_symbol, time) =>
          Effect.succeed(observedQuote({ ...quote, askPrice: time >= startMs + 100 ? 100.5 : 100, askSize: 2 })),
      })
      const filled = yield* submit(broker, intent())
      const duplicate = yield* broker.mutation.submit(intent())
      const conflict = yield* Effect.result(
        broker.mutation.submit(
          intent({
            limitPriceMicros: ((BigInt('510000000') * 1000000000n) / BigInt('5000000000')).toString(),
            notionalLimitMicros: '510000000',
          }),
        ),
      )
      return {
        filled,
        duplicate,
        conflict,
        state: yield* broker.snapshot,
        positions: (yield* broker.read.positions).value,
        account: (yield* broker.read.account).value,
        fills: (yield* broker.read.fillActivities()).value,
      }
    }),
  )
  expect(result.filled.order.status).toBe(OrderStatus.PartiallyFilled)
  expect(result.filled.order.filledQuantityAtoms).toBe('2000000000')
  expect(result.filled.order.filledAveragePriceMicros).toBe('100500000')
  expect(result.duplicate.order.brokerOrderId).toBe(result.filled.order.brokerOrderId)
  expect(Result.isFailure(result.conflict)).toBe(true)
  expect(result.state.ledger.fills).toHaveLength(1)
  expect(result.fills.items).toHaveLength(1)
  expect(result.positions[0]?.quantityAtoms).toBe('2000000000')
  expect(result.account.cashMicros).toBe(result.state.ledger.cashMicros)
  expect(result.state.ledger.fills[0]?.quoteSource.offset).toBe(quote.sourceOffset)
  expect(result.state.orders[0]?.executions.at(-1)?.outcome).toMatchObject({
    status: 'filled',
    filledQuantityAtoms: '2000000000',
    fillPriceMicros: '100500000',
    remainingQuantityAtoms: '3000000000',
  })
})

test.each([
  { first: '1000000000', second: '2000000000', expectedSecond: '1000000000', askSize: 2, liquidityPpm: 1_000_000 },
  { first: '2000000000', second: '1000000000', expectedSecond: '0', askSize: 2, liquidityPpm: 1_000_000 },
  { first: '1000000000', second: '2000000000', expectedSecond: '1000000000', askSize: 4, liquidityPpm: 500_000 },
])(
  'repeated limit orders consume one quote only once: %o',
  async ({ first, second, expectedSecond, askSize, liquidityPpm }) => {
    const result = await run(
      Effect.gen(function* () {
        const thinQuote = observedQuote({ ...quote, askSize })
        const assumptions = { ...config.assumptions, availableLiquidityPpm: liquidityPpm }
        const broker = yield* setup({ quoteAt: () => Effect.succeed(thinQuote), assumptions })
        yield* submit(
          broker,
          intent({
            limitPriceMicros: ((BigInt('505000000') * 1000000000n) / BigInt(first)).toString(),
            quantityAtoms: first,
          }),
        )
        const later = yield* submit(
          broker,
          intent({
            limitPriceMicros: ((BigInt('505000000') * 1000000000n) / BigInt(second)).toString(),
            intentId: '7'.repeat(64),
            clientOrderId: 'replay-buy-2',
            quantityAtoms: second,
          }),
        )
        const checkpoint = yield* broker.checkpoint
        const restored = yield* makeReplayBroker({
          ...config,
          quoteAt: () => Effect.succeed(thinQuote),
          assumptions,
          restoreCheckpoint: { value: checkpoint, expectedHash: checkpoint.checkpointHash },
        })
        return { later, state: yield* broker.snapshot, restored: yield* restored.snapshot }
      }),
    )
    expect(result.later.order.filledQuantityAtoms).toBe(expectedSecond)
    expect(result.state.ledger.positions[0]?.quantityAtoms).toBe('2000000000')
    expect(result.restored.ledger).toEqual(result.state.ledger)
  },
)

test('a later quote and the opposite side each have their own displayed-liquidity budget', async () => {
  const result = await run(
    Effect.gen(function* () {
      const thinQuote = { ...quote, askSize: 2, bidSize: 2 }
      const broker = yield* setup({
        quoteAt: (_symbol, atMs) =>
          Effect.succeed(observedQuote(atMs >= startMs + 200 ? { ...thinQuote, sourceOffset: '2' } : thinQuote)),
      })
      yield* submit(
        broker,
        intent({
          limitPriceMicros: ((BigInt('505000000') * 1000000000n) / BigInt('2000000000')).toString(),
          quantityAtoms: '2000000000',
        }),
      )
      const laterBuy = yield* submit(
        broker,
        intent({
          limitPriceMicros: ((BigInt('505000000') * 1000000000n) / BigInt('1000000000')).toString(),
          intentId: '7'.repeat(64),
          clientOrderId: 'replay-buy-2',
          quantityAtoms: '1000000000',
        }),
      )
      const sell = yield* submit(
        broker,
        intent({
          limitPriceMicros: (
            (BigInt('200000000') * 1000000000n + BigInt('2000000000') - 1n) /
            BigInt('2000000000')
          ).toString(),

          intentId: '8'.repeat(64),
          clientOrderId: 'replay-sell-1',
          side: OrderSide.Sell,
          quantityAtoms: '2000000000',
          notionalLimitMicros: '200000000',
        }),
      )
      return { laterBuy, sell, state: yield* broker.snapshot }
    }),
  )
  expect(result.laterBuy.order.filledQuantityAtoms).toBe('1000000000')
  expect(result.sell.order.filledQuantityAtoms).toBe('2000000000')
  expect(result.state.ledger.positions[0]?.quantityAtoms).toBe('1000000000')
})

test('simultaneous deliveries cannot spend the same quote budget twice', async () => {
  const state = await run(
    Effect.gen(function* () {
      const broker = yield* setup({ quoteAt: thinQuoteAtOpen })
      const first = yield* broker.mutation
        .submit(
          intent({
            limitPriceMicros: ((BigInt('505000000') * 1000000000n) / BigInt('2000000000')).toString(),
            quantityAtoms: '2000000000',
          }),
        )
        .pipe(Effect.forkChild({ startImmediately: true }))
      const second = yield* broker.mutation
        .submit(
          intent({
            limitPriceMicros: ((BigInt('505000000') * 1000000000n) / BigInt('2000000000')).toString(),
            intentId: '7'.repeat(64),
            clientOrderId: 'replay-buy-2',
            quantityAtoms: '2000000000',
          }),
        )
        .pipe(Effect.forkChild({ startImmediately: true }))
      yield* TestClock.adjust(100)
      yield* Effect.all([Fiber.join(first), Fiber.join(second)])
      return yield* broker.snapshot
    }),
  )
  expect(state.ledger.fills.reduce((total, fill) => total + BigInt(fill.quantityAtoms), 0n)).toBe(2000000000n)
  expect(state.orders).toHaveLength(2)
})

test('round trip cash includes execution fees and broker activities agree with fills', async () => {
  const result = await run(
    Effect.gen(function* () {
      const broker = yield* setup({
        quoteAt: (_symbol, time) =>
          Effect.succeed(
            observedQuote({
              ...quote,
              bidPrice: time >= startMs + 200 ? 101 : 100,
              askPrice: time >= startMs + 200 ? 101 : 100,
            }),
          ),
      })
      yield* submit(broker, intent())
      yield* submit(
        broker,
        intent({
          limitPriceMicros: (
            (BigInt('500000000') * 1000000000n + BigInt('5000000000') - 1n) /
            BigInt('5000000000')
          ).toString(),
          clientOrderId: 'replay-sell-1',
          side: OrderSide.Sell,
          notionalLimitMicros: '500000000',
        }),
      )
      return {
        state: yield* broker.snapshot,
        account: (yield* broker.read.account).value,
        positions: (yield* broker.read.positions).value,
        fees: (yield* broker.read.feeActivities()).value,
      }
    }),
  )
  expect(result.positions).toEqual([])
  expect(result.state.ledger.fills).toHaveLength(2)
  expect(result.state.ledger.netRealizedPnlAfterCostsMicros).toBe(
    (5_000_000n - BigInt(result.state.ledger.executionFeesMicros)).toString(),
  )
  expect(result.account.equityMicros).toBe(result.state.ledger.cashMicros)
  expect(result.fees.items.reduce((total, fee) => total + BigInt(fee.netAmountMicros), 0n)).toBe(
    -BigInt(result.state.ledger.executionFeesMicros),
  )
})

test('cancel during order latency prevents any fill', async () => {
  const result = await run(
    Effect.gen(function* () {
      const broker = yield* setup()
      const pending = yield* broker.mutation.submit(intent()).pipe(Effect.forkChild({ startImmediately: true }))
      const open = (yield* broker.read.orders({ status: OrderCollection.Open })).value[0]
      if (open === undefined) return yield* Effect.die(new Error('Pending order missing'))
      yield* broker.mutation.cancel(open.brokerOrderId)
      yield* TestClock.adjust(100)
      return { receipt: yield* Fiber.join(pending), state: yield* broker.snapshot }
    }),
  )
  expect(result.receipt.order.status).toBe(OrderStatus.Canceled)
  expect(result.state.ledger.fills).toEqual([])
  expect(result.state.ledger.cashMicros).toBe(config.openingCashMicros)
})

test('lost submit response does not cancel an accepted broker order', async () => {
  const result = await run(
    Effect.gen(function* () {
      const broker = yield* setup()
      const request = yield* broker.mutation.submit(intent()).pipe(Effect.forkChild({ startImmediately: true }))
      yield* TestClock.adjust(10)
      yield* Fiber.interrupt(request)
      yield* TestClock.adjust(90)
      return {
        order: (yield* broker.read.orderByClientId(intent().clientOrderId)).value,
        state: yield* broker.snapshot,
      }
    }),
  )
  expect(result.order.status).toBe(OrderStatus.Filled)
  expect(result.state.ledger.fills).toHaveLength(1)
})

test.each(['stale', 'future', 'crossed', 'zero-bid', 'zero-ask', 'other-feed'] as const)(
  '%s quote cannot fill an order',
  async (kind) => {
    const result = await run(
      Effect.gen(function* () {
        const broker = yield* setup({
          quoteAt: () =>
            Effect.succeed(
              observedQuote(
                {
                  ...quote,
                  eventAt: kind === 'stale' ? '2026-09-04T14:30:00.000Z' : observedAt,
                  bidPrice: kind === 'crossed' ? 102 : kind === 'zero-bid' ? 0 : 100,
                  bidSize: kind === 'zero-bid' ? 0 : quote.bidSize,
                  askPrice: kind === 'zero-ask' ? 0 : quote.askPrice,
                  askSize: kind === 'zero-ask' ? 0 : quote.askSize,
                  feed: kind === 'other-feed' ? 'sip' : 'iex',
                },
                kind === 'future' ? startMs + 1000 : startMs,
              ),
            ),
        })
        const receipt = yield* submit(broker, intent())
        return { receipt, checkpoint: yield* broker.checkpoint }
      }),
    )
    expect(result.receipt.order.status).toBe(OrderStatus.New)
    expect(result.receipt.order.filledQuantityAtoms).toBe('0')
    const reasons = {
      stale: ReplayQuoteRejection.Stale,
      future: ReplayQuoteRejection.Unavailable,
      crossed: ReplayQuoteRejection.Price,
      'zero-bid': ReplayQuoteRejection.Price,
      'zero-ask': ReplayQuoteRejection.Price,
      'other-feed': ReplayQuoteRejection.Identity,
    }
    expect(result.checkpoint.state.orders[0]?.executions.at(-1)?.outcome).toEqual({
      status: 'unfilled',
      reason: reasons[kind],
      adversePriceMicros: null,
    })
  },
)

test.each(['oversell', 'cash'] as const)('%s rejection is terminal and recoverable by client ID', async (kind) => {
  const result = await run(
    Effect.gen(function* () {
      const broker = yield* setup({ openingCashMicros: kind === 'cash' ? '1000000' : config.openingCashMicros })
      const order = intent({
        limitPriceMicros: ((BigInt('500000000') * 1000000000n) / BigInt('5000000000')).toString(),

        side: kind === 'oversell' ? OrderSide.Sell : OrderSide.Buy,
        notionalLimitMicros: '500000000',
      })
      const receipt = yield* submit(broker, order)
      return { receipt, lookup: yield* broker.read.orderByClientId(order.clientOrderId), state: yield* broker.snapshot }
    }),
  )
  expect(result.receipt.order.status).toBe(OrderStatus.Rejected)
  expect(result.lookup.value.status).toBe(OrderStatus.Rejected)
  expect(result.state.ledger.fills).toEqual([])
  expect(result.state.orders[0]?.executions.at(-1)?.outcome).toEqual({
    status: 'rejected',
    reason: kind === 'oversell' ? 'oversell' : 'insufficient-cash',
  })
})

test('real account identity and unapproved intent cannot mutate the simulated account', async () => {
  const result = await run(
    Effect.gen(function* () {
      const broker = yield* setup()
      const account = yield* Effect.result(broker.mutation.submit(intent({ accountId: 'real-account' })))
      const planned = yield* Effect.result(broker.mutation.submit(intent({ state: IntentState.Planned })))
      return { account, planned, state: yield* broker.snapshot }
    }),
  )
  expect(Result.isFailure(result.account)).toBe(true)
  expect(Result.isFailure(result.planned)).toBe(true)
  expect(result.state.orders).toEqual([])
})

test('delayed session close rejects quotes first available after the closing boundary', async () => {
  const closingMs = Date.parse('2026-09-04T20:00:00.000Z')
  await run(
    Effect.gen(function* () {
      const broker = yield* setup({
        quoteAt: (_symbol, time) => {
          const at = time >= closingMs ? closingMs + 1 : time
          return Effect.succeed(observedQuote({ ...quote, eventAt: new Date(at).toISOString() }, at))
        },
      })
      yield* submit(broker, intent())
      yield* TestClock.setTime(closingMs + 350)
      const result = yield* broker.valuationAt('2026-09-04T20:00:00.000Z').pipe(Effect.result)
      expect(result).toMatchObject({
        _tag: 'Failure',
        failure: { message: 'Session close has no retained valuation quote' },
      })
      expect((yield* broker.snapshot).sessionCloses).toEqual([])
    }),
  )
})

test.each([0, 350])(
  'session close retains its exact valuation when processing finishes %sms later',
  async (elapsedMs) => {
    const closingMs = Date.parse('2026-09-04T20:00:00.000Z')
    const nextOpenMs = Date.parse('2026-09-08T13:30:00.000Z')
    const result = await run(
      Effect.gen(function* () {
        const broker = yield* setup({
          calendar: [
            ...config.calendar,
            { session_open: '0930', session_close: '1600', date: '2026-09-08', open: '09:30', close: '16:00' },
          ],
          quoteAt: (_symbol, time) => {
            const price = time > closingMs ? 102 : time === closingMs ? 101 : 100
            return Effect.succeed(
              observedQuote(
                {
                  ...quote,
                  eventAt: new Date(time).toISOString(),
                  marketSession:
                    time >= closingMs && time < Date.parse('2026-09-05T00:00:00.000Z') ? 'post' : 'regular',
                  bidPrice: price,
                  askPrice: price,
                },
                time,
              ),
            )
          },
        })
        yield* submit(broker, intent())
        const earlyClose = yield* Effect.result(broker.valuationAt('2026-09-04T20:00:00.000Z'))
        yield* TestClock.setTime(closingMs + elapsedMs)
        const close = yield* broker.valuationAt('2026-09-04T20:00:00.000Z')
        const repeatedClose = yield* broker.valuationAt('2026-09-04T20:00:00.000Z')
        yield* TestClock.setTime(nextOpenMs)
        return {
          earlyClose,
          close,
          repeatedClose,
          account: (yield* broker.read.account).value,
          positions: (yield* broker.read.positions).value,
        }
      }),
    )
    expect(Result.isFailure(result.earlyClose)).toBe(true)
    expect(result.close).toEqual(result.repeatedClose)
    expect(result.account.lastEquityMicros).toBe(result.close.equityMicros)
    expect(BigInt(result.account.equityMicros) - BigInt(result.account.lastEquityMicros)).toBe(5_000_000n)
    expect(result.positions[0]?.quantityAtoms).toBe('5000000000')
  },
)

test('delayed close selects the retained projection quote available at close', async () => {
  const closingMs = Date.parse('2026-09-04T20:00:00.000Z')
  const universe = {
    universeId: equityMarketProfile.universeId,
    universeSymbolHash: equityMarketProfile.universeSymbolHash,
    symbols: equityMarketProfile.universe,
    topics: { ...equityMarketProfile.sourceTopics, features: 'torghut.market-features.v1' },
  }
  await run(
    Effect.gen(function* () {
      let projection = incorporateRecordedMarketValue(
        emptyStreamingProjection('closing-quote'),
        quote,
        universe,
        startMs,
      )
      const broker = yield* setup({
        quoteAt: (symbol, atMs, source) => Effect.sync(() => observedQuoteAt(projection, symbol, atMs, source)),
      })
      yield* submit(broker, intent())
      for (const [index, availableAtMs, eventAtMs, price] of [
        [1, closingMs - 1000, closingMs - 1000, 101],
        [2, closingMs + 100, closingMs - 500, 102],
      ] as const) {
        projection = incorporateRecordedMarketValue(
          projection,
          {
            ...quote,
            sourceOffset: String(BigInt(quote.sourceOffset) + BigInt(index)),
            eventAt: new Date(eventAtMs).toISOString(),
            ingestedAt: new Date(availableAtMs).toISOString(),
            bidPrice: price,
            askPrice: price,
          },
          universe,
          availableAtMs,
        )
      }
      expect(projection.quotes.get('AAPL')?.value.bidPrice).toBe(102)
      expect(projection.quoteHistory.get('AAPL')).toHaveLength(3)
      yield* TestClock.setTime(closingMs + 350)
      const close = yield* broker.valuationAt('2026-09-04T20:00:00.000Z')
      const state = yield* broker.snapshot
      expect(close.equityMicros).toBe((BigInt(state.ledger.cashMicros) + 505_000_000n).toString())
      expect(state.ledger.positions[0]?.quantityAtoms).toBe('5000000000')
      expect(state.fills).toHaveLength(1)
    }),
  )
})

test('restart retains account inception when reconstructing an unreported regular close', async () => {
  await run(
    Effect.gen(function* () {
      const settings: ReplayBrokerConfig = {
        ...config,
        calendar: [
          ...config.calendar,
          { session_open: '0930', session_close: '1600', date: '2026-09-08', open: '09:30', close: '16:00' },
        ],
      }
      const broker = yield* setup(settings)
      yield* TestClock.setTime(Date.parse('2026-09-04T20:00:00.350Z'))
      const checkpoint = yield* broker.checkpoint
      expect(checkpoint.state.sessionCloses).toEqual([])
      const { checkpointHash: _hash, ...material } = checkpoint
      const future = { ...material, state: { ...material.state, createdAt: '2026-09-04T20:00:00.351Z' } }
      expect(
        Result.isFailure(
          restoreReplayBrokerCheckpoint(
            { ...future, checkpointHash: Result.getOrThrow(canonicalHashV1Result(future)) },
            settings,
          ),
        ),
      ).toBe(true)
      const { createdAt: _createdAt, ...retiredState } = material.state
      const retired = {
        ...material,
        schemaVersion: 'bayn.simulated-broker-checkpoint.v4',
        state: { ...retiredState, schemaVersion: 'bayn.simulated-broker-state.v2' },
      }
      expect(
        Result.isFailure(
          restoreReplayBrokerCheckpoint(
            { ...retired, checkpointHash: Result.getOrThrow(canonicalHashV1Result(retired)) },
            settings,
          ),
        ),
      ).toBe(true)
      const recovered = yield* makeReplayBroker({
        ...settings,
        restoreCheckpoint: { value: checkpoint, expectedHash: checkpoint.checkpointHash },
      })
      yield* TestClock.setTime(Date.parse('2026-09-08T13:30:00.000Z'))
      expect((yield* recovered.read.account).value.lastEquityMicros).toBe(config.openingCashMicros)
    }),
  )
})

test('missing retained close pricing prevents a fabricated next-day equity baseline', async () => {
  const result = await run(
    Effect.gen(function* () {
      const broker = yield* setup({
        quoteAt: (_symbol, at) =>
          Effect.succeed(at === Date.parse('2026-09-04T20:00:00.000Z') ? undefined : observedQuoteAtTime(at)),
        calendar: [
          ...config.calendar,
          { session_open: '0930', session_close: '1600', date: '2026-09-08', open: '09:30', close: '16:00' },
        ],
      })
      yield* submit(broker, intent())
      yield* TestClock.setTime(Date.parse('2026-09-08T13:30:00.000Z'))
      return yield* Effect.result(broker.read.account)
    }),
  )
  expect(Result.isFailure(result)).toBe(true)
})

test.each([
  { kind: 'stale', expected: false },
  { kind: 'zero-bid', expected: false },
  { kind: 'fresh', expected: true },
] as const)('session close reports whether its held-position mark qualifies: %s', async ({ kind, expected }) => {
  const closeMs = Date.parse('2026-09-04T20:00:00.000Z')
  const closing = await run(
    Effect.gen(function* () {
      const broker = yield* setup({
        quoteAt: (_symbol, atMs) =>
          Effect.succeed(
            atMs === closeMs && kind !== 'stale'
              ? observedQuote(
                  {
                    ...quote,
                    eventAt: new Date(closeMs).toISOString(),
                    marketSession: 'post',
                    ingestedAt: new Date(closeMs).toISOString(),
                    bidSize: kind === 'zero-bid' ? 0 : quote.bidSize,
                    sourceOffset: '2',
                  },
                  closeMs,
                )
              : observedQuote(quote),
          ),
      })
      yield* submit(broker, intent())
      yield* TestClock.setTime(closeMs)
      return yield* broker.valuationAt('2026-09-04T20:00:00.000Z')
    }),
  )
  expect(closing.valuationQualified).toBe(expected)
})

test('position evidence retains the valuation timestamp across asynchronous quote lookup', async () => {
  const result = await run(
    Effect.gen(function* () {
      const broker = yield* setup({ quoteAt: () => TestClock.adjust(1).pipe(Effect.as(observedQuote(quote))) })
      yield* submit(broker, intent())
      return yield* broker.read.positions
    }),
  )
  expect(Result.isSuccess(positionSnapshot(`replay-${runId}`, result))).toBe(true)
})

test('a quote gap retains an evidenced position mark but cannot supply an executable quote', async () => {
  const result = await run(
    Effect.gen(function* () {
      const broker = yield* setup()
      yield* submit(broker, intent())
      yield* TestClock.adjust(protocol.maximumQuoteAgeMs + 1)
      const account = (yield* broker.read.account).value
      const valuation = yield* broker.valuation
      yield* submit(broker, intent({ intentId: '7'.repeat(64), clientOrderId: 'stale-second-buy' }))
      return { account, valuation, state: yield* broker.snapshot }
    }),
  )
  expect(result.valuation).toMatchObject({
    model: 'last-observed-bid',
    marks: [{ symbol: 'AAPL', priceMicros: '100000000', eventAt: observedAt, staleForExecution: true }],
  })
  expect(BigInt(result.valuation.marks[0]?.ageNanos ?? '0')).toBeGreaterThan(
    BigInt(protocol.maximumQuoteAgeMs) * 1_000_000n,
  )
  expect(result.account.equityMicros).toBe((BigInt(result.state.ledger.cashMicros) + 500_000_000n).toString())
  expect(result.state.fills).toHaveLength(1)
  expect(result.state.orders[1]?.executions.at(-1)?.outcome).toMatchObject({
    status: 'unfilled',
    reason: ReplayQuoteRejection.Stale,
  })
})

test('a zero-size bid remains an accounting mark but cannot qualify held-position economics', async () => {
  let afterFill = false
  const valuation = await run(
    Effect.gen(function* () {
      const broker = yield* setup({
        quoteAt: () => Effect.succeed(observedQuote(afterFill ? { ...quote, bidSize: 0 } : quote)),
      })
      yield* submit(broker, intent())
      afterFill = true
      return yield* broker.valuation
    }),
  )
  expect(valuation.marks).toMatchObject([{ symbol: 'AAPL', bidLiquidityAvailable: false }])
})

test.each(['missing', 'future', 'crossed', 'other-feed'] as const)(
  'valuation rejects %s quotes after an actual fill',
  async (kind) => {
    let afterFill = false
    const result = await run(
      Effect.gen(function* () {
        const broker = yield* setup({
          quoteAt: () =>
            Effect.succeed(
              !afterFill
                ? observedQuote(quote)
                : kind === 'missing'
                  ? undefined
                  : observedQuote({
                      ...quote,
                      eventAt: kind === 'future' ? new Date(startMs + 60_000).toISOString() : quote.eventAt,
                      askPrice: kind === 'crossed' ? 99 : quote.askPrice,
                      feed: kind === 'other-feed' ? 'sip' : quote.feed,
                    }),
            ),
        })
        yield* submit(broker, intent())
        afterFill = true
        return yield* Effect.result(broker.read.account)
      }),
    )
    expect(Result.isFailure(result)).toBeTrue()
  },
)

test.each(['failure', 'defect', 'conversion'] as const)(
  'delivery %s leaves a terminal recoverable IOC',
  async (kind) => {
    const result = await run(
      Effect.gen(function* () {
        const broker = yield* setup({
          quoteAt: () =>
            kind === 'failure'
              ? Effect.fail(new ReplayBrokerFailure({ message: 'Quote source unavailable' }))
              : kind === 'defect'
                ? Effect.die(new Error('Quote callback defect'))
                : Effect.succeed(observedQuote({ ...quote, askSize: Number.POSITIVE_INFINITY })),
        })
        const failed = yield* Effect.exit(submit(broker, intent()))
        const recovered = yield* broker.read.orderByClientId(intent().clientOrderId)
        const repeated = yield* broker.mutation.submit(intent())
        return { failed, recovered, repeated, state: yield* broker.snapshot }
      }),
    )
    expect(Exit.isFailure(result.failed)).toBe(true)
    expect(result.recovered.value.status).toBe(OrderStatus.Canceled)
    expect(result.repeated.order.status).toBe(OrderStatus.Canceled)
    expect(result.state.orders[0]?.deliveryFailure).toBeDefined()
    expect(result.state.ledger.fills).toEqual([])
  },
)

test.each([0, 60_000])(
  'DAY arriving at or beyond close expires at close with latency %d and preserves closing equity',
  async (latencyMs) => {
    const close = Date.parse('2026-09-04T20:00:00Z')
    const arrivals: number[] = []
    const result = await run(
      Effect.gen(function* () {
        const broker = yield* setup({
          assumptions: { ...config.assumptions, latencyMs },
          advanceToArrival: (atMs) =>
            Effect.sync(() => {
              arrivals.push(atMs)
            }).pipe(Effect.andThen(TestClock.setTime(atMs))),
          quoteAt: () => Effect.die(new Error('An expired DAY must not read an execution quote')),
        })
        yield* TestClock.setTime(latencyMs === 0 ? close : close - 30_000)
        const receipt = yield* broker.mutation.submit(intent())
        const closing = yield* broker.valuationAt('2026-09-04T20:00:00.000Z')
        const duplicate = yield* broker.mutation.submit(intent())
        return { receipt, duplicate, closing, atMs: yield* Clock.currentTimeMillis, state: yield* broker.snapshot }
      }),
    )
    expect(arrivals).toEqual([close])
    expect(result.atMs).toBe(close)
    expect(result.receipt.order.status).toBe(OrderStatus.Expired)
    expect(result.receipt.order.updatedAt).toBe('2026-09-04T20:00:00.000Z')
    expect(result.duplicate.order.brokerOrderId).toBe(result.receipt.order.brokerOrderId)
    expect(result.state.fills).toEqual([])
    expect(result.state.ledger.cashMicros).toBe(config.openingCashMicros)
    expect(result.closing.equityMicros).toBe(config.openingCashMicros)
  },
)
test('checkpoint restores exact fills, activities, request identity and idempotent order recovery', async () => {
  await run(
    Effect.gen(function* () {
      const broker = yield* setup()
      const original = yield* submit(broker, intent())
      const checkpoint = yield* broker.checkpoint
      const restored = yield* restore(checkpoint)
      expect(yield* restored.snapshot).toEqual(yield* broker.snapshot)
      expect((yield* restored.read.orderByClientId(intent().clientOrderId)).value).toEqual(original.order)
      yield* restored.mutation.submit(intent())
      expect((yield* restored.snapshot).fills).toHaveLength(1)
      expect((yield* restored.read.account).value.cashMicros).toBe((yield* broker.read.account).value.cashMicros)
      expect(yield* restored.checkpoint).toEqual(checkpoint)
    }),
  )
})

test('checkpoint rejects changed economics, requests, source, configuration and restore time', async () => {
  await run(
    Effect.gen(function* () {
      const broker = yield* setup()
      yield* submit(broker, intent())
      const checkpoint = yield* broker.checkpoint
      const changedCash = {
        ...checkpoint,
        state: { ...checkpoint.state, ledger: { ...checkpoint.state.ledger, cashMicros: '1' } },
      }
      const changedRequest = {
        ...checkpoint,
        state: {
          ...checkpoint.state,
          orders: checkpoint.state.orders.map((order) => ({ ...order, requestHash: '0'.repeat(64) })),
        },
      }
      for (const changed of [changedCash, changedRequest]) {
        const { checkpointHash: _checkpointHash, ...material } = changed
        const resigned = { ...material, checkpointHash: Result.getOrThrow(canonicalHashV1Result(material)) }
        expect((yield* Effect.exit(restore(resigned)))._tag).toBe('Failure')
      }
      expect(
        (yield* Effect.exit(
          makeReplayBroker({
            ...config,
            sourceManifestHash: 'd'.repeat(64),
            restoreCheckpoint: { value: checkpoint, expectedHash: checkpoint.checkpointHash },
          }),
        ))._tag,
      ).toBe('Failure')
      expect(
        (yield* Effect.exit(
          makeReplayBroker({
            ...config,
            assumptions: { ...config.assumptions, latencyMs: 200 },
            restoreCheckpoint: { value: checkpoint, expectedHash: checkpoint.checkpointHash },
          }),
        ))._tag,
      ).toBe('Failure')
      yield* TestClock.adjust(1)
      expect((yield* Effect.exit(restore(checkpoint)))._tag).toBe('Failure')
    }),
  )
})

test('checkpoint cannot claim pending delivery survived a process restart', async () => {
  await run(
    Effect.gen(function* () {
      const broker = yield* setup()
      const pending = yield* broker.mutation.submit(intent()).pipe(Effect.forkChild({ startImmediately: true }))
      expect((yield* Effect.exit(broker.checkpoint))._tag).toBe('Failure')
      yield* TestClock.adjust(100)
      yield* Fiber.join(pending)
      expect((yield* broker.checkpoint).state.fills).toHaveLength(1)
    }),
  )
})

test('checkpoint restoration verifies fill prices against the retained arrival quote', async () => {
  await run(
    Effect.gen(function* () {
      const broker = yield* setup()
      yield* submit(broker, intent())
      const checkpoint = yield* broker.checkpoint
      const material = {
        schemaVersion: checkpoint.schemaVersion,
        configurationHash: checkpoint.configurationHash,
        sourceManifestHash: checkpoint.sourceManifestHash,
        observedAt: checkpoint.observedAt,
        state: {
          ...checkpoint.state,
          ledger: {
            ...checkpoint.state.ledger,
            cashMicros: '9504990000',
            positions: checkpoint.state.ledger.positions.map((position) => ({
              ...position,
              costBasisMicros: '495000000',
            })),
            fills: checkpoint.state.ledger.fills.map((fill) => ({
              ...fill,
              priceMicros: '99000000',
              notionalMicros: '495000000',
            })),
          },
          fills: checkpoint.state.fills.map((fill) => ({ ...fill, priceMicros: '99000000' })),
          orders: checkpoint.state.orders.map((entry) => ({
            ...entry,
            order: { ...entry.order, filledAveragePriceMicros: '99000000' },
          })),
        },
      }
      const forged = { ...material, checkpointHash: Result.getOrThrow(canonicalHashV1Result(material)) }
      const outcome = yield* Effect.exit(
        makeReplayBroker({
          ...config,
          restoreCheckpoint: { value: forged, expectedHash: forged.checkpointHash },
        }),
      )
      expect(outcome._tag).toBe('Failure')
    }),
  )
})

test('checkpoint restoration recomputes closing equity instead of trusting a rehashed mark', async () => {
  await run(
    Effect.gen(function* () {
      const broker = yield* setup()
      yield* TestClock.setTime(Date.parse('2026-09-04T20:00:00Z'))
      yield* broker.valuationAt('2026-09-04T20:00:00.000Z')
      const checkpoint = yield* broker.checkpoint
      const { checkpointHash: _hash, ...material } = checkpoint
      const altered = {
        ...material,
        state: {
          ...material.state,
          sessionCloses: [{ sessionDate: '2026-09-04', equityMicros: '1', valuationQualified: true }],
        },
      }
      const forged = { ...altered, checkpointHash: Result.getOrThrow(canonicalHashV1Result(altered)) }
      expect(
        (yield* Effect.exit(
          makeReplayBroker({
            ...config,
            restoreCheckpoint: { value: forged, expectedHash: forged.checkpointHash },
          }),
        ))._tag,
      ).toBe('Failure')
    }),
  )
})

test('an independently retained checkpoint hash rejects a forged zero-fill cancellation', async () => {
  await run(
    Effect.gen(function* () {
      const broker = yield* setup()
      yield* submit(broker, intent())
      const checkpoint = yield* broker.checkpoint
      const { checkpointHash: _hash, ...material } = checkpoint
      const altered = {
        ...material,
        state: {
          ...material.state,
          ledger: {
            ...material.state.ledger,
            cashMicros: config.openingCashMicros,
            executionFeesMicros: '0',
            netRealizedPnlAfterCostsMicros: '0',
            positions: [],
            fills: [],
          },
          fills: [],
          fees: [],
          orders: material.state.orders.map((entry) => {
            const { filledAt: _filledAt, filledAveragePriceMicros: _price, ...order } = entry.order
            return {
              ...entry,
              executions: [],
              order: {
                ...order,
                canceledAt: checkpoint.observedAt,
                filledQuantityAtoms: '0',
                status: OrderStatus.Canceled,
              },
            }
          }),
        },
      }
      const forged = { ...altered, checkpointHash: Result.getOrThrow(canonicalHashV1Result(altered)) }
      expect(Result.isSuccess(restoreReplayBrokerCheckpoint(forged, config))).toBe(true)
      expect(
        (yield* Effect.exit(
          makeReplayBroker({
            ...config,
            restoreCheckpoint: { value: forged, expectedHash: checkpoint.checkpointHash },
          }),
        ))._tag,
      ).toBe('Failure')
    }),
  )
})

test('settlement persistence completes before a calculated fill becomes observable', async () => {
  await run(
    Effect.gen(function* () {
      const calculated = yield* Deferred.make<void>()
      const committed = yield* Deferred.make<void>()
      const broker = yield* setup({
        retainSettlement: (checkpoint) =>
          Effect.gen(function* () {
            expect(checkpoint.state.fills).toHaveLength(1)
            yield* Deferred.succeed(calculated, undefined)
            yield* Deferred.await(committed)
          }),
      })
      const pending = yield* broker.mutation.submit(intent()).pipe(Effect.forkChild({ startImmediately: true }))
      yield* TestClock.adjust(100)
      yield* Deferred.await(calculated)
      expect((yield* broker.snapshot).fills).toHaveLength(0)
      expect((yield* broker.read.account).value.cashMicros).toBe(config.openingCashMicros)
      yield* Deferred.succeed(committed, undefined)
      const response = yield* Fiber.join(pending)
      expect(response.order.status).toBe(OrderStatus.Filled)
      expect((yield* broker.snapshot).fills).toHaveLength(1)
    }),
  )
})

test('an uncertain settlement commit blocks further broker state reads and mutations until restoration', async () => {
  await run(
    Effect.gen(function* () {
      const broker = yield* setup({
        retainSettlement: () => Effect.fail(new ReplayBrokerFailure({ message: 'commit acknowledgment lost' })),
      })
      expect((yield* Effect.exit(submit(broker, intent())))._tag).toBe('Failure')
      for (const exit of [
        yield* Effect.exit(broker.snapshot),
        yield* Effect.exit(broker.read.account),
        yield* Effect.exit(broker.read.orderByClientId(intent().clientOrderId)),
        yield* Effect.exit(broker.mutation.submit(intent())),
      ]) {
        expect(exit._tag).toBe('Failure')
        expect(JSON.stringify(exit)).toContain('restore durable state')
      }
    }),
  )
})

test('cancellation commits before its response and can restore before delivery latency elapses', async () => {
  await run(
    Effect.gen(function* () {
      const calculated = yield* Deferred.make<ReplayBrokerCheckpoint>()
      const committed = yield* Deferred.make<void>()
      const broker = yield* setup({
        retainSettlement: (checkpoint) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(calculated, checkpoint)
            yield* Deferred.await(committed)
          }),
      })
      const submitFiber = yield* broker.mutation.submit(intent()).pipe(Effect.forkChild({ startImmediately: true }))
      const pending = (yield* broker.read.orders({ status: OrderCollection.Open })).value[0]
      if (pending === undefined) throw new Error('expected pending IOC')
      const cancelFiber = yield* broker.mutation
        .cancel(pending.brokerOrderId)
        .pipe(Effect.forkChild({ startImmediately: true }))
      const checkpoint = yield* Deferred.await(calculated)
      expect(checkpoint.state.orders[0]?.order.status).toBe(OrderStatus.Canceled)
      expect((yield* broker.read.orderById(pending.brokerOrderId)).value.status).toBe(OrderStatus.New)
      yield* Deferred.succeed(committed, undefined)
      yield* Fiber.join(cancelFiber)
      const restored = yield* restore(checkpoint)
      expect((yield* restored.read.orderById(pending.brokerOrderId)).value.status).toBe(OrderStatus.Canceled)
      expect((yield* restored.snapshot).fills).toHaveLength(0)
      yield* TestClock.adjust(100)
      expect((yield* Fiber.join(submitFiber)).order.status).toBe(OrderStatus.Canceled)
    }),
  )
})

test('delivery failures retain terminal evidence and prevent session acceptance', async () => {
  await run(
    Effect.gen(function* () {
      const retained: ReplayBrokerCheckpoint[] = []
      const broker = yield* setup({
        retainSettlement: (checkpoint) =>
          Effect.sync(() => {
            retained.push(checkpoint)
          }),
        quoteAt: () => Effect.fail(new ReplayBrokerFailure({ message: 'arrival source failed' })),
      })
      expect((yield* Effect.exit(submit(broker, intent())))._tag).toBe('Failure')
      expect(retained.at(-1)?.state.orders[0]?.order.status).toBe(OrderStatus.Canceled)
      expect(retained.at(-1)?.state.orders[0]?.deliveryFailure).toBeDefined()
      yield* TestClock.setTime(Date.parse('2026-09-04T20:00:00Z'))
      expect((yield* Effect.exit(broker.valuationAt('2026-09-04T20:00:00.000Z')))._tag).toBe('Failure')
      expect((yield* broker.snapshot).sessionCloses).toEqual([])
    }),
  )
})

test('bounded LIMIT/DAY close liquidates at the adverse arrival price and survives restore', async () => {
  await run(
    Effect.gen(function* () {
      const broker = yield* setup({
        advanceToArrival: (at) => TestClock.setTime(at),
        assumptions: { ...config.assumptions, slippageBps: 1 },
      })
      yield* broker.mutation.submit(intent())
      const close = intent({
        clientOrderId: 'bounded-close',
        side: OrderSide.Sell,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        limitPriceMicros: '99990000',
        notionalLimitMicros: '499950000',
      })
      const result = yield* broker.mutation.submit(close)
      expect(result.order.orderType).toBe(BrokerOrderType.Limit)
      expect(result.order.timeInForce).toBe(BrokerTimeInForce.Day)
      expect(result.order.limitPriceMicros).toBe('99990000')
      expect(result.order.status).toBe(OrderStatus.Filled)
      expect(result.order.filledAveragePriceMicros).toBe('99990000')
      expect((yield* broker.snapshot).ledger.positions).toEqual([])
      const checkpoint = yield* broker.checkpoint
      const restored = yield* makeReplayBroker({
        ...config,
        assumptions: { ...config.assumptions, slippageBps: 1 },
        restoreCheckpoint: { value: checkpoint, expectedHash: checkpoint.checkpointHash },
      })
      expect((yield* restored.snapshot).ledger.positions).toEqual([])
    }),
  )
})

test('fractional LIMIT closes preserve residual inventory, fees, and restart evidence', async () => {
  await run(
    Effect.gen(function* () {
      const broker = yield* setup({ fractionalTrading: true, advanceToArrival: (at) => TestClock.setTime(at) })
      yield* broker.mutation.submit(intent())
      for (const [index, quantityAtoms] of ['500000000', '4500000000'].entries()) {
        const closed = yield* broker.mutation.submit(
          intent({
            clientOrderId: `fractional-close-${index}`,
            side: OrderSide.Sell,
            orderType: OrderType.Limit,
            timeInForce: TimeInForce.Day,
            quantityAtoms,
            limitPriceMicros: '100000000',
            notionalLimitMicros: ((BigInt(quantityAtoms) * 100000000n) / 1000000000n).toString(),
          }),
        )
        expect(closed.order.filledQuantityAtoms).toBe(quantityAtoms)
        const checkpoint = yield* broker.checkpoint
        const restored = yield* makeReplayBroker({
          ...config,
          fractionalTrading: true,
          restoreCheckpoint: { value: checkpoint, expectedHash: checkpoint.checkpointHash },
        })
        expect(yield* restored.snapshot).toEqual(yield* broker.snapshot)
      }
      const state = yield* broker.snapshot
      expect(state.ledger.positions).toEqual([])
      expect(BigInt(state.ledger.cashMicros) + BigInt(state.ledger.executionFeesMicros)).toBe(
        BigInt(config.openingCashMicros),
      )
    }),
  )
})

for (const scenario of ['missing', 'stale', 'future', 'thin', 'zero'] as const) {
  test(`LIMIT close with ${scenario} arrival evidence retains the actual partial or resting state`, async () => {
    await run(
      Effect.gen(function* () {
        let closing = false
        const broker = yield* setup({
          advanceToArrival: (at) => TestClock.setTime(at),
          quoteAt: (_symbol, at) =>
            Effect.succeed(
              !closing
                ? observedQuote(quote)
                : scenario === 'missing'
                  ? undefined
                  : observedQuote(
                      {
                        ...quote,
                        eventAt: new Date(
                          scenario === 'stale'
                            ? at - protocol.maximumQuoteAgeMs - 1
                            : scenario === 'future'
                              ? at + 1
                              : at,
                        ).toISOString(),
                        bidSize: scenario === 'thin' ? 2 : scenario === 'zero' ? 0 : quote.bidSize,
                      },
                      at,
                    ),
            ),
        })
        yield* broker.mutation.submit(intent())
        closing = true
        const receipt = yield* broker.mutation.submit(
          intent({
            clientOrderId: 'bounded-pending-close',
            side: OrderSide.Sell,
            limitPriceMicros: '100000000',
            notionalLimitMicros: '500000000',
          }),
        )
        const state = yield* broker.snapshot
        expect(receipt.order.status).toBe(scenario === 'thin' ? OrderStatus.PartiallyFilled : OrderStatus.New)
        expect(state.fills).toHaveLength(scenario === 'thin' ? 2 : 1)
        expect(state.ledger.positions[0]?.quantityAtoms).toBe(scenario === 'thin' ? '3000000000' : '5000000000')
        expect(state.orders[1]?.deliveryFailure).toBeUndefined()
        const checkpoint = yield* broker.checkpoint
        expect(Result.isSuccess(restoreReplayBrokerCheckpoint(checkpoint, { ...config }))).toBe(true)
      }),
    )
  })
}

test('fractional LIMIT close requires the captured account fractional-trading setting', async () => {
  await run(
    Effect.gen(function* () {
      const broker = yield* setup({ fractionalTrading: false, advanceToArrival: (at) => TestClock.setTime(at) })
      yield* broker.mutation.submit(intent())
      const close = intent({
        clientOrderId: 'disabled-fractional-close',
        side: OrderSide.Sell,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: '500000000',
        limitPriceMicros: '100000000',
        notionalLimitMicros: '50000000',
      })
      expect((yield* Effect.exit(broker.mutation.submit(close)))._tag).toBe('Failure')
      expect((yield* broker.snapshot).orders).toHaveLength(1)
    }),
  )
})

const cryptoAsset = (symbol: string, observedAt: string) =>
  Result.getOrThrow(
    normalizeAssetResult(
      {
        id: '12345678-1234-4234-8234-123456789abc',
        symbol,
        class: AssetClass.Crypto,
        exchange: AssetExchange.Crypto,
        status: AssetStatus.Active,
        tradable: true,
        fractionable: true,
        min_order_size: '0.00001',
        min_trade_increment: '0.000000001',
        price_increment: '0.000000001',
      },
      symbol,
      observedAt,
    ),
  )

const cryptoSymbols = ['BTC/USD', 'ETH/USD', 'SOL/USD'] as const

test.each([...cryptoSymbols])(
  '%s IOC cancels its partial remainder and cannot fill on a later quote',
  async (symbol) => {
    const cryptoQuote = observedQuote({
      ...quote,
      symbol,
      feed: 'us',
      delayClass: 'real_time_crypto',
      marketSession: 'continuous',
      askSize: 2,
      sourceTopic: 'torghut.crypto.quotes.v1',
    })
    const state = await run(
      Effect.gen(function* () {
        const broker = yield* setup({
          assets: [cryptoAsset(symbol, observedAt)],
          fractionalTrading: true,
          quoteAt: () => Effect.succeed(cryptoQuote),
        })
        const first = yield* submit(broker, intent({ symbol, timeInForce: TimeInForce.ImmediateOrCancel }))
        expect(first.order.status).toBe(OrderStatus.Canceled)
        expect(first.order.filledQuantityAtoms).toBe('2000000000')
        const at = startMs + 1_000
        yield* broker.observeMarket(
          at,
          observedQuote(
            {
              ...cryptoQuote.value,
              eventAt: new Date(at).toISOString(),
              ingestedAt: new Date(at).toISOString(),
              askSize: 100,
              sourceOffset: '2',
            },
            at,
          ),
        )
        yield* TestClock.setTime(at)
        return yield* broker.snapshot
      }),
    )
    expect(state.orders[0]?.order.status).toBe(OrderStatus.Canceled)
    expect(state.ledger.fills).toHaveLength(1)
    expect(state.ledger.fills[0]?.quantityAtoms).toBe('2000000000')
  },
)
test.each([...cryptoSymbols])(
  '%s settles and restores the shared broker across Sunday midnight with coin fees and an IOC close',
  async (symbol) => {
    const start = Date.parse('2026-10-11T23:59:59.850Z')
    const asset = cryptoAsset(symbol, new Date(start).toISOString())
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(start)
        const frozen: ReplayBrokerConfig = {
          ...config,
          calendar: [],
          assets: [asset],
          fractionalTrading: true,
          quoteAt: (_symbol, atMs) =>
            Effect.succeed(
              observedQuote(
                {
                  ...quote,
                  symbol,
                  feed: 'us',
                  delayClass: 'real_time_crypto',
                  marketSession: 'continuous',
                  eventAt: new Date(atMs).toISOString(),
                  ingestedAt: new Date(atMs).toISOString(),
                },
                atMs,
              ),
            ),
        }
        const broker = yield* makeReplayBroker(frozen)
        const openingAccount = (yield* broker.read.account).value
        expect(openingAccount.cryptoStatus).toBe('ACTIVE')
        expect(openingAccount.nonMarginableBuyingPowerMicros).toBe(config.openingCashMicros)
        yield* submit(
          broker,
          intent({
            limitPriceMicros: ((BigInt('3338050') * 1000000000n) / BigInt('33050000')).toString(),

            symbol,
            timeInForce: TimeInForce.ImmediateOrCancel,
            quantityAtoms: '33050000',
            notionalLimitMicros: '3338050',
            createdAt: new Date(start).toISOString(),
          }),
        )
        const held = yield* broker.checkpoint
        expect(held.state.ledger.positions[0]?.quantityAtoms).toBe('32967375')
        expect(held.state.orders[0]?.order.assetClass).toBe(AssetClass.Crypto)
        expect(held.state.fees[0]?.netAmountMicros).toBe('0')
        expect(held.state.fees[0]?.coinDebit?.quantityAtoms).toBe('82625')
        expect((yield* broker.read.account).value.nonMarginableBuyingPowerMicros).toBe(held.state.ledger.cashMicros)
        expect(Result.getOrThrow(restoreReplayBrokerCheckpoint(held, frozen)).state.ledger).toEqual(held.state.ledger)
        const restored = yield* restore(held, frozen)
        const midnight = Date.parse('2026-10-12T00:00:00.000Z')
        yield* TestClock.setTime(midnight)
        const mark = yield* restored.valuationAt(new Date(midnight).toISOString())
        expect(mark.at).toBe('2026-10-12T00:00:00.000Z')
        expect(mark.valuationQualified).toBe(true)
        expect(yield* restored.snapshot).toEqual(held.state)
        const close = intent({
          limitPriceMicros: '100000000',

          symbol,
          side: OrderSide.Sell,
          orderType: OrderType.Limit,
          timeInForce: TimeInForce.ImmediateOrCancel,
          quantityAtoms: '32967375',
          notionalLimitMicros: '3296737',
          clientOrderId: 'replay-sell-1',
          createdAt: new Date(start + 100).toISOString(),
        })
        const pending = yield* restored.mutation.submit(close).pipe(Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(100)
        yield* Fiber.join(pending)
        yield* restored.mutation.submit(close)
        const flat = yield* restored.checkpoint
        expect(flat.state.orders).toHaveLength(2)
        expect(flat.state.ledger.positions).toEqual([])
        expect(flat.state.ledger.fills).toHaveLength(2)
        expect(flat.state.orders[1]?.order.timeInForce).toBe(BrokerTimeInForce.ImmediateOrCancel)
        expect(Result.getOrThrow(restoreReplayBrokerCheckpoint(flat, frozen)).state.ledger).toEqual(flat.state.ledger)
        expect(flat.state.fees[1]?.cryptoCashFee).toBe(true)
        expect((yield* restored.read.account).value.nonMarginableBuyingPowerMicros).toBe(flat.state.ledger.cashMicros)
        expect(Result.getOrThrow(restoreReplayBrokerCheckpoint(flat, frozen)).state.fees).toEqual(flat.state.fees)
        const { checkpointHash: _hash, ...material } = flat
        const oldMaterial = {
          ...material,
          schemaVersion: 'bayn.simulated-broker-checkpoint.v2',
          state: {
            ...material.state,
            fees: material.state.fees.map(({ cryptoCashFee: _kind, ...fee }) => fee),
          },
        }
        const oldCheckpoint = { ...oldMaterial, checkpointHash: Result.getOrThrow(canonicalHashV1Result(oldMaterial)) }
        expect(Result.isFailure(restoreReplayBrokerCheckpoint(oldCheckpoint, frozen))).toBe(true)
      }),
    )
  },
)

test('a new weekend account uses its opening capital before its first broker reference close', async () => {
  const sunday = Date.parse('2026-10-18T23:59:00.000Z')
  const calendar: ReplayBrokerConfig['calendar'] = [
    { session_open: '0930', session_close: '1600', date: '2026-10-16', open: '09:30', close: '16:00' },
    { session_open: '0930', session_close: '1600', date: '2026-10-19', open: '09:30', close: '16:00' },
  ]
  const quoteAt: ReplayBrokerConfig['quoteAt'] = () => Effect.die('A new flat account must not invent a price')
  const value = await run(
    Effect.gen(function* () {
      yield* TestClock.setTime(sunday)
      const broker = yield* makeReplayBroker({ ...config, calendar, quoteAt })
      const account = yield* broker.read.account
      yield* TestClock.setTime(sunday + 120_000)
      const checkpoint = yield* broker.checkpoint
      const restored = yield* makeReplayBroker({
        ...config,
        calendar,
        quoteAt,
        restoreCheckpoint: { value: checkpoint, expectedHash: checkpoint.checkpointHash },
      })
      return { account: account.value, restored: (yield* restored.read.account).value, state: yield* restored.snapshot }
    }),
  )
  expect(value.account.lastEquityMicros).toBe(config.openingCashMicros)
  expect(value.restored.lastEquityMicros).toBe(config.openingCashMicros)
  expect(value.state.createdAt).toBe(new Date(sunday).toISOString())
  expect(value.state.sessionCloses).toEqual([])
})

test('a resting equity DAY order survives a winter UTC report and expires at the broker close', async () => {
  const entryAt = Date.parse('2026-11-04T21:59:00.000Z')
  const midnight = Date.parse('2026-11-05T00:00:00.000Z')
  const closingAt = Date.parse('2026-11-05T01:00:00.000Z')
  await run(
    Effect.gen(function* () {
      yield* TestClock.setTime(entryAt)
      const broker = yield* makeReplayBroker({
        ...config,
        calendar: [{ session_open: '0400', session_close: '2000', date: '2026-11-04', open: '09:30', close: '16:00' }],
        quoteAt: () =>
          Effect.succeed(
            observedQuoteAtTime(entryAt, {
              marketSession: 'post',
              bidPrice: 100,
              askPrice: 100.01,
            }),
          ),
      })
      const submitted = yield* submit(
        broker,
        intent({
          limitPriceMicros: ((BigInt('500000000') * 1000000000n) / BigInt('5000000000')).toString(),
          createdAt: new Date(entryAt).toISOString(),
          notionalLimitMicros: '500000000',
        }),
      )
      expect(submitted.order.status).toBe(OrderStatus.New)
      yield* TestClock.setTime(midnight)
      const before = yield* broker.snapshot
      const mark = yield* broker.valuationAt(new Date(midnight).toISOString())
      expect(mark).toMatchObject({
        equityMicros: config.openingCashMicros,
        openOrderCount: 1,
        valuationQualified: true,
      })
      expect(yield* broker.snapshot).toEqual(before)
      yield* TestClock.setTime(closingAt)
      expect((yield* broker.read.orderById(submitted.order.brokerOrderId)).value.status).toBe(OrderStatus.Expired)
      expect((yield* broker.valuationAt(new Date(midnight).toISOString())).openOrderCount).toBe(1)
      expect((yield* broker.valuationAt(new Date(closingAt).toISOString())).openOrderCount).toBe(0)
      expect((yield* broker.snapshot).ledger.positions).toEqual([])
    }),
  )
})

test('extended-hours reports preserve the regular-close broker equity reference', async () => {
  const entryAt = Date.parse('2026-11-04T14:31:00.000Z')
  const regularClose = Date.parse('2026-11-04T21:00:00.000Z')
  const dataClose = Date.parse('2026-11-04T22:00:00.000Z')
  const points = [
    observedQuoteAtTime(entryAt),
    observedQuoteAtTime(regularClose - 1, {
      sourceOffset: '1',
      bidPrice: 101,
      askPrice: 101,
    }),
    observedQuoteAtTime(dataClose - 1, {
      sourceOffset: '2',
      marketSession: 'post',
      bidPrice: 102,
      askPrice: 102,
    }),
  ]
  const result = await run(
    Effect.gen(function* () {
      yield* TestClock.setTime(entryAt)
      const frozen: ReplayBrokerConfig = {
        ...config,
        calendar: [{ session_open: '0400', session_close: '2000', date: '2026-11-04', open: '09:30', close: '16:00' }],
        quoteAt: (_symbol, atMs) => Effect.succeed(points.filter((q) => q.availableAtMs <= atMs).at(-1)),
      }
      let broker = yield* makeReplayBroker(frozen)
      yield* submit(
        broker,
        intent({
          limitPriceMicros: ((BigInt('500000000') * 1000000000n) / BigInt('5000000000')).toString(),
          createdAt: new Date(entryAt).toISOString(),
          notionalLimitMicros: '500000000',
        }),
      )
      yield* TestClock.setTime(regularClose)
      const regular = yield* broker.valuationAt(new Date(regularClose).toISOString())
      const checkpoint = yield* broker.checkpoint
      expect(checkpoint.state.sessionCloses).toHaveLength(1)
      broker = yield* restore(checkpoint, frozen)
      yield* TestClock.setTime(dataClose)
      const extended = yield* broker.valuationAt(new Date(dataClose).toISOString())
      yield* TestClock.setTime(Date.parse('2026-11-05T14:31:00.000Z'))
      return { regular, extended, account: (yield* broker.read.account).value }
    }),
  )
  expect(result.regular.equityMicros).not.toBe(result.extended.equityMicros)
  expect(result.account.lastEquityMicros).toBe(result.regular.equityMicros)
})

test.each(['stale', 'no-bid-liquidity'])(
  'an unqualified regular-close mark survives the next day and restart: %s',
  async (mode) => {
    const entryAt = Date.parse('2026-11-04T14:31:00.000Z')
    const closeAt = Date.parse('2026-11-04T21:00:00.000Z')
    const nextDay = Date.parse('2026-11-05T14:31:00.000Z')
    const closeQuoteAt = closeAt - (mode === 'stale' ? 11_000 : 1)
    const points = [
      observedQuoteAtTime(entryAt),
      observedQuoteAtTime(closeQuoteAt, {
        sourceOffset: '1',
        bidPrice: 101,
        askPrice: 101,
        bidSize: mode === 'no-bid-liquidity' ? 0 : 100,
      }),
      observedQuoteAtTime(nextDay, {
        sourceOffset: '2',
        bidPrice: 102,
        askPrice: 102,
      }),
    ]
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(entryAt)
        const frozen: ReplayBrokerConfig = {
          ...config,
          calendar: [
            { session_open: '0400', session_close: '2000', date: '2026-11-04', open: '09:30', close: '16:00' },
          ],
          quoteAt: (_symbol, atMs) => Effect.succeed(points.filter((point) => point.availableAtMs <= atMs).at(-1)),
        }
        let broker = yield* makeReplayBroker(frozen)
        yield* submit(broker, intent({ createdAt: new Date(entryAt).toISOString() }))
        yield* TestClock.setTime(closeAt)
        const mark = yield* broker.valuationAt(new Date(closeAt).toISOString())
        expect(mark.valuationQualified).toBe(false)
        const checkpoint = yield* broker.checkpoint
        expect(checkpoint.state.sessionCloses).toEqual([
          { sessionDate: '2026-11-04', equityMicros: mark.equityMicros, valuationQualified: false },
        ])
        const { checkpointHash: _, ...material } = checkpoint
        const forgedMaterial = {
          ...material,
          state: {
            ...material.state,
            sessionCloses: [{ sessionDate: '2026-11-04', equityMicros: mark.equityMicros, valuationQualified: true }],
          },
        }
        const forged = { ...forgedMaterial, checkpointHash: Result.getOrThrow(canonicalHashV1Result(forgedMaterial)) }
        expect(
          (yield* Effect.exit(
            makeReplayBroker({
              ...frozen,
              restoreCheckpoint: { value: forged, expectedHash: forged.checkpointHash },
            }),
          ))._tag,
        ).toBe('Failure')
        broker = yield* restore(checkpoint, frozen)
        yield* TestClock.setTime(nextDay)
        expect((yield* broker.read.account).value.lastEquityMicros).toBe(mark.equityMicros)
        expect((yield* broker.valuationAt(new Date(nextDay).toISOString())).valuationQualified).toBe(false)
        expect((yield* broker.valuationAt(new Date(entryAt + 1000).toISOString())).valuationQualified).toBe(true)
        expect((yield* broker.snapshot).sessionCloses).toEqual(checkpoint.state.sessionCloses)
      }),
    )
  },
)

const bracketTerms = {
  _tag: 'Bracket',
  stopPriceMicros: '99000000',
  stopLimitPriceMicros: '98900000',
  profitLimitPriceMicros: '103000000',
} as const

test('consolidated replay bounds resting limit misses and restores the exact later fill', async () => {
  const at = (ms: number) => new Date(startMs + ms).toISOString()
  const miss = { kind: 'quote', symbol: 'AAPL', bid: 100.95, ask: 101, bidSize: 100, askSize: 100 } as const
  const retainedMissCount = 1_000
  const lastMissMs = 100 + retainedMissCount
  const fillMs = lastMissMs + 1
  const { bytes, reference } = equityExecutionTapeFixture({ startAt: at(0), endAt: at(2_000) }, [
    { ...miss, at: at(0) },
    ...Array.from({ length: retainedMissCount }, (_, index) => ({ ...miss, at: at(101 + index) })),
    { ...miss, at: at(fillMs), bid: 98.95, ask: 99 },
  ])
  const equityExecutionTape = await Effect.runPromise(
    readEquityExecutionTape(Stream.make(bytes), reference, {
      universeId: quote.universeId,
      universeSymbolHash: quote.universeSymbolHash,
      symbols: ['AAPL'],
    }),
  )
  const tapeConfig = { ...config, equityExecutionTape }
  await run(
    Effect.gen(function* () {
      const broker = yield* setup(tapeConfig)
      yield* broker.observeEquityExecution(0)
      const submission = yield* submit(
        broker,
        intent({ limitPriceMicros: '100000000', notionalLimitMicros: '500000000' }),
      )
      for (let index = 1; index <= retainedMissCount; index++) yield* broker.observeEquityExecution(index)
      yield* TestClock.setTime(startMs + lastMissMs)
      const resting = yield* broker.checkpoint
      expect(resting.state.orders[0]?.executions.map(({ arrivedAt }) => arrivedAt)).toEqual([at(100), at(101)])
      expect(resting.state.orders[0]?.order.updatedAt).toBe(at(lastMissMs))
      expect(resting.state.ledger.fills).toEqual([])

      const restored = yield* restore(resting, tapeConfig)
      yield* TestClock.setTime(startMs + fillMs)
      for (const instance of [broker, restored]) yield* instance.observeEquityExecution(retainedMissCount + 1)
      const filled = yield* broker.checkpoint
      expect((yield* restored.checkpoint).checkpointHash).toBe(filled.checkpointHash)
      expect(filled.state.ledger.fills).toEqual([
        expect.objectContaining({
          brokerOrderId: submission.order.brokerOrderId,
          executionIndex: 3,
          priceMicros: '99000000',
          quantityAtoms: '5000000000',
          observedAt: at(fillMs),
        }),
      ])
      expect((yield* (yield* restore(filled, tapeConfig)).checkpoint).checkpointHash).toBe(filled.checkpointHash)
    }),
  )
})

test('consolidated replay binds stop election to a causal print inside its own quote', async () => {
  const at = (ms: number) => new Date(startMs + ms).toISOString()
  const scope = {
    universeId: quote.universeId,
    universeSymbolHash: quote.universeSymbolHash,
    symbols: ['AAPL'],
  }
  const { bytes, reference } = equityExecutionTapeFixture({ startAt: at(0), endAt: at(1000) }, [
    { kind: 'quote', symbol: 'AAPL', at: at(0), bid: 99.95, ask: 100, bidSize: 100, askSize: 100 },
    { kind: 'quote', symbol: 'AAPL', at: at(300), bid: 98.95, ask: 99.1, bidSize: 100, askSize: 100 },
    { kind: 'trade', symbol: 'AAPL', at: at(350), price: 98.9 },
    { kind: 'trade', symbol: 'AAPL', at: at(400), price: 99.02 },
    { kind: 'trade', symbol: 'AAPL', at: at(450), price: 98.99 },
  ])
  const equityExecutionTape = await Effect.runPromise(readEquityExecutionTape(Stream.make(bytes), reference, scope))
  const tapeConfig = { ...config, equityExecutionTape }
  await run(
    Effect.gen(function* () {
      const broker = yield* setup(tapeConfig)
      yield* broker.observeEquityExecution(0)
      yield* submit(broker, intent({ protection: bracketTerms }))
      yield* broker.observeMarket(startMs + 200, laterMarket(200, 98.95))
      for (const index of [1, 2, 3]) yield* broker.observeEquityExecution(index)
      const beforeTrade = yield* broker.snapshot
      expect(beforeTrade.ledger.fills.map((fill) => [fill.side, fill.priceMicros])).toEqual([['buy', '100000000']])

      yield* TestClock.setTime(startMs + 450)
      yield* broker.observeEquityExecution(4)
      const checkpoint = yield* broker.checkpoint
      expect(checkpoint.state.ledger.positions).toEqual([])
      expect(checkpoint.state.ledger.fills.map((fill) => [fill.side, fill.priceMicros])).toEqual([
        ['buy', '100000000'],
        ['sell', '98950000'],
      ])
      const stop = checkpoint.state.orders.find(({ order }) => order.orderType === BrokerOrderType.StopLimit)
      expect(stop?.order.stopTriggeredAt).toBe(at(450))
      expect(stop?.executions[0]?.stopTradeIndex).toBe(4)
      const restored = yield* restore(checkpoint, tapeConfig)
      expect((yield* restored.checkpoint).checkpointHash).toBe(checkpoint.checkpointHash)

      const { checkpointHash: _checkpointHash, ...material } = checkpoint
      for (const tamper of ['trade', 'quote'] as const) {
        const edited = {
          ...material,
          state: {
            ...material.state,
            orders: material.state.orders.map((record) => ({
              ...record,
              executions: record.executions.map((execution) => {
                if (execution.stopTradeIndex === undefined || execution.quote === null) return execution
                return tamper === 'trade'
                  ? { ...execution, stopTradeIndex: 2 }
                  : { ...execution, quote: { ...execution.quote, bidSize: execution.quote.bidSize + 1 } }
              }),
            })),
          },
        }
        const editedHash = Result.getOrThrow(canonicalHashV1Result(edited))
        expect(
          Result.isFailure(restoreReplayBrokerCheckpoint({ ...edited, checkpointHash: editedHash }, tapeConfig)),
        ).toBe(true)
      }
    }),
  )
})

test('checkpoint restore verifies equity execution tape fill provenance, point-in-time causality and liquidity rules', async () => {
  const at = (ms: number) => new Date(startMs + ms).toISOString()
  const scope = {
    universeId: quote.universeId,
    universeSymbolHash: quote.universeSymbolHash,
    symbols: ['AAPL'],
  }
  const { bytes, reference } = equityExecutionTapeFixture({ startAt: at(0), endAt: at(2_000) }, [
    { kind: 'quote', symbol: 'AAPL', at: at(0), bid: 98.95, ask: 99, bidSize: 100, askSize: 10 },
    { kind: 'quote', symbol: 'AAPL', at: at(50), bid: 99.95, ask: 100, bidSize: 100, askSize: 10 },
    { kind: 'quote', symbol: 'AAPL', at: at(300), bid: 100.5, ask: 100.55, bidSize: 10, askSize: 10 },
  ])
  const equityExecutionTape = await Effect.runPromise(readEquityExecutionTape(Stream.make(bytes), reference, scope))
  const tapeConfig: ReplayBrokerConfig = {
    ...config,
    equityExecutionTape,
    assumptions: { ...config.assumptions, slippageBps: 1 },
  }
  const resignConsistent = (
    checkpoint: ReplayBrokerCheckpoint,
    edit: (state: ReplayBrokerCheckpoint['state']) => ReplayBrokerCheckpoint['state'],
  ): ReplayBrokerCheckpoint => {
    const editedState = edit(checkpoint.state)
    let ledger = Result.getOrThrow(
      createReplayLedger<ReplayBrokerCheckpoint['state']['ledger']['fills'][number]>(tapeConfig.openingCashMicros),
    )
    const fills: ReplayBrokerCheckpoint['state']['fills'][number][] = []
    const fees: ReplayBrokerCheckpoint['state']['fees'][number][] = []
    const totals = new Map<string, { quantity: bigint; notional: bigint; lastAt: string }>()
    for (const fill of editedState.ledger.fills) {
      const order = editedState.orders.find((entry) => entry.order.brokerOrderId === fill.brokerOrderId)?.order
      if (order === undefined) throw new Error('Missing order in test checkpoint')
      const prior = totals.get(fill.brokerOrderId) ?? { quantity: 0n, notional: 0n, lastAt: fill.observedAt }
      const remaining = BigInt(order.quantityAtoms) - prior.quantity
      const next = Result.getOrThrow(
        applyReplayFill(
          ledger,
          fill,
          remaining.toString(),
          tapeConfig.protocol.executionModel,
          tapeConfig.assumptions.feeMultiplierPpm,
        ),
      )
      const fee = replayFeeActivity(
        editedState.accountId,
        fill,
        ledger.executionFeesMicros,
        next.executionFeesMicros,
        tapeConfig.assumptions.feeMultiplierPpm,
      )
      if (fee !== null) fees.push(fee as ReplayBrokerCheckpoint['state']['fees'][number])
      const quantity = prior.quantity + BigInt(fill.quantityAtoms)
      const notional = prior.notional + BigInt(fill.notionalMicros)
      const complete = quantity === BigInt(order.quantityAtoms)
      fills.push({
        accountId: editedState.accountId,
        activityId: `fill::${String(fills.length).padStart(16, '0')}::${fill.brokerOrderId}::${fill.executionIndex}`,
        cumulativeQuantityAtoms: quantity.toString(),
        leavesQuantityAtoms: (BigInt(order.quantityAtoms) - quantity).toString(),
        priceAtoms: (BigInt(fill.priceMicros) * 1000n).toString(),
        quantityAtoms: fill.quantityAtoms,
        side: fill.side,
        symbol: fill.symbol,
        transactionTime: fill.observedAt,
        brokerOrderId: fill.brokerOrderId,
        type: complete ? TradeActivityType.Fill : TradeActivityType.PartialFill,
        orderStatus: complete ? OrderStatus.Filled : OrderStatus.PartiallyFilled,
      })
      totals.set(fill.brokerOrderId, { quantity, notional, lastAt: fill.observedAt })
      ledger = next
    }
    const orders = editedState.orders.map((entry) => {
      const total = totals.get(entry.order.brokerOrderId)
      if (total === undefined) return entry
      return {
        ...entry,
        order: {
          ...entry.order,
          filledQuantityAtoms: total.quantity.toString(),
          filledAt: total.lastAt,
          filledAveragePriceMicros: (
            (total.notional * 1_000_000_000n + total.quantity / 2n) /
            total.quantity
          ).toString(),
        },
      }
    })
    const { checkpointHash: _hash, ...material } = checkpoint
    const updated = { ...material, state: { ...editedState, ledger, orders, fills, fees } }
    return { ...updated, checkpointHash: Result.getOrThrow(canonicalHashV1Result(updated)) }
  }
  await run(
    Effect.gen(function* () {
      const broker = yield* setup(tapeConfig)
      yield* broker.observeEquityExecution(0)
      yield* broker.observeEquityExecution(1)
      yield* submit(broker, intent({ limitPriceMicros: '101000000', notionalLimitMicros: '505000000' }))
      yield* TestClock.setTime(startMs + 300)
      yield* broker.observeEquityExecution(2)
      yield* submit(
        broker,
        intent({
          clientOrderId: 'replay-sell-1',
          side: OrderSide.Sell,
          limitPriceMicros: '100000000',
          notionalLimitMicros: '500000000',
        }),
      )
      const checkpoint = yield* broker.checkpoint
      // Positive control: genuine tape-backed checkpoint passes restoreReplayBrokerCheckpoint.
      expect(Result.getOrThrow(restoreReplayBrokerCheckpoint(checkpoint, tapeConfig)).checkpointHash).toBe(
        checkpoint.checkpointHash,
      )

      const quote0 = equityExecutionTape.quoteAt('AAPL', startMs, null)
      if (quote0 === undefined) throw new Error('Missing quote 0')

      // 1. Fabricated quote source not present on the equity execution tape.
      const forgedOffset = resignConsistent(checkpoint, (state) => ({
        ...state,
        ledger: {
          ...state.ledger,
          fills: state.ledger.fills.map((fill, index) =>
            index === 0 ? { ...fill, quoteSource: { ...fill.quoteSource, offset: '999' } } : fill,
          ),
        },
        orders: state.orders.map((entry, index) =>
          index === 0
            ? {
                ...entry,
                executions: entry.executions.map((execution) => ({
                  ...execution,
                  quote: execution.quote === null ? null : { ...execution.quote, sourceOffset: '999' },
                })),
              }
            : entry,
        ),
      }))
      expect(restoreReplayBrokerCheckpoint(forgedOffset, tapeConfig)).toMatchObject({
        failure: { cause: { message: expect.stringContaining('executable equity execution tape quote') } },
      })

      // 2. Superseded earlier quote on the tape at initial arrival (offset 0 at t=0 instead of point-in-time offset 1 at t=50).
      const supersededPrice = '99010000'
      const supersededNotional = '495050000'
      const superseded = resignConsistent(checkpoint, (state) => ({
        ...state,
        ledger: {
          ...state.ledger,
          fills: state.ledger.fills.map((fill, index) =>
            index === 0
              ? {
                  ...fill,
                  priceMicros: supersededPrice,
                  notionalMicros: supersededNotional,
                  quoteSource: {
                    topic: quote0.value.sourceTopic,
                    partition: quote0.value.sourcePartition,
                    offset: quote0.value.sourceOffset,
                    availableAtMs: quote0.availableAtMs,
                  },
                }
              : fill,
          ),
        },
        orders: state.orders.map((entry, index) =>
          index === 0
            ? {
                ...entry,
                executions: entry.executions.map((execution) => ({
                  ...execution,
                  quote: replayArrivalQuote(quote0, execution.arrivedAt),
                  outcome:
                    execution.outcome.status === 'filled'
                      ? {
                          ...execution.outcome,
                          fillPriceMicros: supersededPrice,
                          fillNotionalMicros: supersededNotional,
                        }
                      : execution.outcome,
                })),
              }
            : entry,
        ),
      }))
      expect(restoreReplayBrokerCheckpoint(superseded, tapeConfig)).toMatchObject({
        failure: { cause: { message: expect.stringContaining('point-in-time execution tape quote') } },
      })

      // 3. Price-improvement fill violating replay slippage rule on the real point-in-time quote.
      const favorablePrice = '100000000'
      const favorableNotional = '500000000'
      const priceTampered = resignConsistent(checkpoint, (state) => ({
        ...state,
        ledger: {
          ...state.ledger,
          fills: state.ledger.fills.map((fill, index) =>
            index === 0 ? { ...fill, priceMicros: favorablePrice, notionalMicros: favorableNotional } : fill,
          ),
        },
        orders: state.orders.map((entry, index) =>
          index === 0
            ? {
                ...entry,
                executions: entry.executions.map((execution) => ({
                  ...execution,
                  outcome:
                    execution.outcome.status === 'filled'
                      ? { ...execution.outcome, fillPriceMicros: favorablePrice, fillNotionalMicros: favorableNotional }
                      : execution.outcome,
                })),
              }
            : entry,
        ),
      }))
      expect(restoreReplayBrokerCheckpoint(priceTampered, tapeConfig)).toMatchObject({
        failure: { cause: { message: expect.stringContaining('replay quote execution rules') } },
      })

      // 4. Null execution quote or tampered execution.quote fields.
      const nullQuote = resignConsistent(checkpoint, (state) => ({
        ...state,
        orders: state.orders.map((entry, index) =>
          index === 0
            ? { ...entry, executions: entry.executions.map((execution) => ({ ...execution, quote: null })) }
            : entry,
        ),
      }))
      expect(restoreReplayBrokerCheckpoint(nullQuote, tapeConfig)).toMatchObject({
        failure: { cause: { message: expect.stringContaining('not bound to its order and quote evaluation') } },
      })

      // 5. Double-spending displayed quote liquidity across two orders against the same quote.
      const secondBroker = yield* setup(tapeConfig)
      yield* secondBroker.observeEquityExecution(0)
      yield* secondBroker.observeEquityExecution(1)
      yield* submit(
        secondBroker,
        intent({
          clientOrderId: 'liquidity-buy-1',
          quantityAtoms: '6000000000',
          limitPriceMicros: '101000000',
          notionalLimitMicros: '606000000',
        }),
      )
      yield* TestClock.setTime(startMs)
      yield* submit(
        secondBroker,
        intent({
          clientOrderId: 'liquidity-buy-2',
          quantityAtoms: '6000000000',
          limitPriceMicros: '101000000',
          notionalLimitMicros: '606000000',
        }),
      )
      const sharedLiquidityCheckpoint = yield* secondBroker.checkpoint
      expect(
        Result.getOrThrow(restoreReplayBrokerCheckpoint(sharedLiquidityCheckpoint, tapeConfig)).state.ledger.fills.map(
          (fill) => fill.quantityAtoms,
        ),
      ).toEqual(['6000000000', '4000000000'])
      const overfilled = resignConsistent(sharedLiquidityCheckpoint, (state) => ({
        ...state,
        ledger: {
          ...state.ledger,
          fills: state.ledger.fills.map((fill, index) =>
            index === 1 ? { ...fill, quantityAtoms: '6000000000', notionalMicros: '600060000' } : fill,
          ),
        },
        orders: state.orders.map((entry, index) =>
          index === 1
            ? {
                ...entry,
                order: { ...entry.order, status: OrderStatus.Filled },
                executions: entry.executions.map((execution) => ({
                  ...execution,
                  outcome:
                    execution.outcome.status === 'filled'
                      ? {
                          ...execution.outcome,
                          filledQuantityAtoms: '6000000000',
                          fillNotionalMicros: '600060000',
                          remainingQuantityAtoms: '0',
                        }
                      : execution.outcome,
                })),
              }
            : entry,
        ),
      }))
      expect(restoreReplayBrokerCheckpoint(overfilled, tapeConfig)).toMatchObject({
        failure: { cause: { message: expect.stringContaining('replay quote execution rules') } },
      })
    }),
  )
})

const borrowableAssets = [
  Result.getOrThrow(
    normalizeAssetResult(
      {
        id: '12345678-1234-4234-8234-123456789abc',
        symbol: 'AAPL',
        class: AssetClass.UsEquity,
        exchange: AssetExchange.Nasdaq,
        status: AssetStatus.Active,
        tradable: true,
        fractionable: true,
        marginable: true,
        shortable: true,
        borrow_status: 'easy_to_borrow',
      },
      'AAPL',
      observedAt,
    ),
  ),
]

test.each(['target', 'stop'] as const)(
  'native short replay covers at the ask through its %s and restores the exact liability checkpoint',
  async (kind) => {
    await run(
      Effect.gen(function* () {
        const quoteAt = startMs + 1000
        const coverAsk = kind === 'target' ? 97 : 102.5
        const cover = observedQuoteAtTime(quoteAt, {
          bidPrice: coverAsk - 0.02,
          askPrice: coverAsk,
          sourceOffset: '1000',
        })
        const shortConfig = {
          ...config,
          shortingEnabled: true,
          quoteAt: (_symbol: string, at: number) => Effect.succeed(at >= quoteAt ? cover : observedQuote(quote)),
          assets: borrowableAssets,
        }
        const broker = yield* setup(shortConfig)
        const opening = intent({
          side: OrderSide.Sell,
          limitPriceMicros: '100000000',
          notionalLimitMicros: '500000000',
          protection: {
            _tag: 'EquityShortBracket',
            stopPriceMicros: '102000000',
            stopLimitPriceMicros: '103000000',
            profitLimitPriceMicros: '97000000',
          },
        })
        const order = yield* submit(broker, opening)
        expect(order.order.side).toBe(BrokerOrderSide.Sell)
        const positions = (yield* broker.read.positions).value
        expect(positions[0]).toMatchObject({
          side: 'short',
          quantityAtoms: '-5000000000',
          costBasisMicros: '-500000000',
          marketValueMicros: '-500000000',
        })
        const full = (yield* broker.read.account).value
        expect(BigInt(full.buyingPowerMicros)).toBe(BigInt(full.cashMicros) - 500_000_000n - 750_000_000n)
        expect(BigInt(full.buyingPowerMicros)).toBeLessThanOrEqual(9_250_000_000n)
        const retained = yield* broker.checkpoint
        const restored = yield* makeReplayBroker({
          ...shortConfig,
          restoreCheckpoint: { value: retained, expectedHash: retained.checkpointHash },
        })
        yield* restored.observeMarket(quoteAt, cover)
        yield* TestClock.setTime(quoteAt)
        const flat = yield* restored.checkpoint
        expect(flat.state.ledger.positions).toEqual([])
        expect(flat.state.ledger.fills.map((fill) => [fill.side, fill.priceMicros, fill.inventorySide])).toEqual([
          ['sell', '100000000', 'SHORT'],
          ['buy', String(Math.round(coverAsk * 1e6)), 'SHORT'],
        ])
        const net = BigInt(flat.state.ledger.netRealizedPnlAfterCostsMicros ?? '0')
        expect(net).toBe(
          (kind === 'target' ? 15_000_000n : -12_500_000n) - BigInt(flat.state.ledger.executionFeesMicros),
        )
        expect((yield* restored.read.orders({ status: OrderCollection.Open })).value).toEqual([])
        yield* makeReplayBroker({
          ...shortConfig,
          restoreCheckpoint: { value: flat, expectedHash: flat.checkpointHash },
        })
        expect(
          (yield* Effect.exit(
            makeReplayBroker({
              ...shortConfig,
              shortingEnabled: false,
              restoreCheckpoint: { value: retained, expectedHash: retained.checkpointHash },
            }),
          ))._tag,
        ).toBe('Failure')
      }),
    )
  },
)

const laterMarket = (delay: number, price: number, size = 100) =>
  observedQuoteAtTime(startMs + delay, {
    bidPrice: price,
    askPrice: price,
    bidSize: size,
    askSize: size,
    sourceOffset: String(delay),
  })

test('regular-close expiration includes partially filled DAY entries and held DAY protection', async () => {
  await run(
    Effect.gen(function* () {
      const broker = yield* setup({ quoteAt: thinQuoteAtOpen })
      yield* submit(broker, intent({ protection: bracketTerms }))
      const closeAt = Date.parse('2026-09-04T20:00:00.000Z')
      yield* TestClock.setTime(closeAt - 1)
      const before = yield* broker.snapshot
      expect(before.orders.map(({ order }) => order.status)).toEqual([
        OrderStatus.PartiallyFilled,
        OrderStatus.Held,
        OrderStatus.Held,
      ])
      yield* TestClock.setTime(closeAt)
      const atClose = yield* broker.snapshot
      expect(atClose.orders.map(({ order }) => order.status)).toEqual([
        OrderStatus.Expired,
        OrderStatus.Expired,
        OrderStatus.Expired,
      ])
      expect(atClose.orders.every(({ order }) => order.updatedAt === '2026-09-04T20:00:00.000Z')).toBe(true)
      expect(atClose.ledger).toEqual(before.ledger)
      expect((yield* broker.snapshot).orders).toEqual(atClose.orders)
    }),
  )
})

test('a partially filled short reserves its remaining collateral once and releases only the canceled remainder', async () => {
  await run(
    Effect.gen(function* () {
      const broker = yield* setup({
        shortingEnabled: true,
        assets: [...borrowableAssets, cryptoAsset('BTC/USD', observedAt)],
        quoteAt: () => Effect.succeed(observedQuote({ ...quote, bidSize: 2 })),
      })
      const accepted = yield* submit(
        broker,
        intent({
          side: OrderSide.Sell,
          limitPriceMicros: '100000000',
          notionalLimitMicros: '500000000',
          protection: {
            _tag: 'EquityShortBracket',
            stopPriceMicros: '102000000',
            stopLimitPriceMicros: '103000000',
            profitLimitPriceMicros: '97000000',
          },
        }),
      )
      expect(accepted.order.status).toBe(OrderStatus.PartiallyFilled)
      expect(accepted.order.legs?.map((leg) => leg.status)).toEqual([OrderStatus.Held, OrderStatus.Held])
      const partial = (yield* broker.read.account).value
      expect(partial.nonMarginableBuyingPowerMicros).toBe(partial.buyingPowerMicros)
      // $200 of proceeds plus $300 held collateral and $450 for the three remaining shares.
      expect(BigInt(partial.buyingPowerMicros)).toBe(BigInt(partial.cashMicros) - 200_000_000n - 750_000_000n)
      yield* broker.mutation.cancel(accepted.order.brokerOrderId)
      const canceled = (yield* broker.read.account).value
      expect(canceled.cashMicros).toBe(partial.cashMicros)
      expect(BigInt(canceled.buyingPowerMicros)).toBe(BigInt(partial.buyingPowerMicros) + 450_000_000n)
    }),
  )
})

test('native bracket children remain held after a partial entry and cancel with the entry', async () => {
  await run(
    Effect.gen(function* () {
      const broker = yield* setup({ quoteAt: thinQuoteAtOpen })
      const accepted = yield* submit(broker, intent({ protection: bracketTerms }))
      expect(accepted.order.status).toBe(OrderStatus.PartiallyFilled)
      expect(accepted.order.legs?.map((leg) => leg.status)).toEqual([OrderStatus.Held, OrderStatus.Held])
      const pending = (yield* broker.read.account).value
      expect(BigInt(pending.buyingPowerMicros)).toBe(BigInt(pending.cashMicros) - 3n * 101_000_000n)
      const restored = yield* restore(yield* broker.checkpoint, { quoteAt: thinQuoteAtOpen })
      expect((yield* restored.read.account).value.buyingPowerMicros).toBe(pending.buyingPowerMicros)
      yield* broker.mutation.cancel(accepted.order.brokerOrderId)
      expect((yield* broker.read.account).value.buyingPowerMicros).toBe(pending.cashMicros)
      const checkpoint = yield* broker.checkpoint
      expect(checkpoint.state.orders.every(({ order }) => order.status === OrderStatus.Canceled)).toBe(true)
      expect(checkpoint.state.ledger.positions[0]?.quantityAtoms).toBe('2000000000')
    }),
  )
})

test('native bracket reduces the stop after a partial target and restores exact disposal accounting', async () => {
  await run(
    Effect.gen(function* () {
      const quoteAt: ReplayBrokerConfig['quoteAt'] = (_symbol, at) =>
        Effect.succeed(
          at >= startMs + 3000
            ? laterMarket(3000, 98.95)
            : at >= startMs + 2000
              ? laterMarket(2000, 98)
              : at >= startMs + 1000
                ? laterMarket(1000, 103, 2)
                : observedQuote(quote),
        )
      let broker = yield* setup({ quoteAt })
      const opened = yield* submit(broker, intent({ protection: bracketTerms }))
      const stop = opened.order.legs?.find((leg) => leg.orderType === BrokerOrderType.StopLimit)
      if (stop === undefined) throw new Error('Missing bracket stop')
      const before = yield* broker.read.orderById(stop.brokerOrderId)
      const previousEvent = Result.getOrThrow(orderObservation(before.value, before.evidence))
      yield* broker.observeMarket(startMs + 1000, laterMarket(1000, 103, 2))
      yield* TestClock.setTime(startMs + 1000)
      const partial = yield* broker.checkpoint
      expect(
        partial.state.orders.find(({ order }) => order.orderType === BrokerOrderType.StopLimit)?.order.quantityAtoms,
      ).toBe('3000000000')
      const reduced = yield* broker.read.orderById(stop.brokerOrderId)
      const reducedEvent = Result.getOrThrow(orderObservation(reduced.value, reduced.evidence))
      expect(reducedEvent.sourceEventId).not.toBe(previousEvent.sourceEventId)
      expect(reduced.value.updatedAt).toBe(new Date(startMs + 1000).toISOString())
      yield* TestClock.setTime(startMs + 1100)
      const repeated = yield* broker.read.orderById(stop.brokerOrderId)
      const replayEvent = Result.getOrThrow(orderObservation(repeated.value, repeated.evidence))
      expect(replayEvent.sourceEventId).toBe(reducedEvent.sourceEventId)
      expect(replayEvent.contentHash).toBe(reducedEvent.contentHash)
      const retained = yield* broker.checkpoint
      broker = yield* restore(retained, { quoteAt })
      yield* broker.observeMarket(startMs + 2000, laterMarket(2000, 98))
      yield* TestClock.setTime(startMs + 2000)
      const gap = yield* broker.checkpoint
      expect(gap.state.ledger.positions[0]?.quantityAtoms).toBe('3000000000')
      expect(
        gap.state.orders.find(({ order }) => order.orderType === BrokerOrderType.StopLimit)?.order.stopTriggeredAt,
      ).toBe(new Date(startMs + 2000).toISOString())
      broker = yield* restore(gap, { quoteAt })
      yield* broker.observeMarket(startMs + 3000, laterMarket(3000, 98.95))
      yield* TestClock.setTime(startMs + 3000)
      const flat = yield* broker.checkpoint
      expect(flat.state.ledger.positions).toEqual([])
      expect(flat.state.ledger.fills.map((fill) => fill.quantityAtoms)).toEqual([
        '5000000000',
        '2000000000',
        '3000000000',
      ])
      expect((yield* broker.read.orders({ status: OrderCollection.Open })).value).toEqual([])
      yield* restore(flat, { quoteAt })
    }),
  )
})

test('native OCO cancellation cancels both exits before the residual can be sold', async () => {
  await run(
    Effect.gen(function* () {
      const broker = yield* setup()
      yield* submit(broker, intent())
      const accepted = yield* submit(
        broker,
        intent({
          clientOrderId: 'native-oco',
          side: OrderSide.Sell,
          limitPriceMicros: '103000000',
          notionalLimitMicros: '515000000',
          protection: { ...bracketTerms, _tag: 'Oco', entryDecisionHash: 'a'.repeat(64) },
        }),
      )
      expect(accepted.order.legs).toHaveLength(1)
      const protectedAccount = (yield* broker.read.account).value
      expect(protectedAccount.buyingPowerMicros).toBe(protectedAccount.cashMicros)
      const stop = accepted.order.legs?.[0]
      if (stop === undefined) throw new Error('Missing OCO stop')
      yield* broker.mutation.cancel(stop.brokerOrderId)
      const checkpoint = yield* broker.checkpoint
      expect((yield* broker.read.orders({ status: OrderCollection.Open })).value).toEqual([])
      expect(checkpoint.state.ledger.positions[0]?.quantityAtoms).toBe('5000000000')
    }),
  )
})

for (const symbol of ['BTC/USD', 'ETH/USD', 'SOL/USD']) {
  test(`${symbol} holds a native GTC stop across Sunday midnight and restores coin-fee net inventory`, async () => {
    await run(
      Effect.gen(function* () {
        const start = Date.parse('2026-10-11T23:59:59.700Z')
        const midnight = Date.parse('2026-10-12T00:00:00.000Z')
        yield* TestClock.setTime(start)
        const frozen: ReplayBrokerConfig = {
          ...config,
          calendar: [],
          assets: [cryptoAsset(symbol, new Date(start).toISOString())],
          fractionalTrading: true,
          quoteAt: (_symbol, at) =>
            Effect.succeed(
              observedQuote(
                {
                  ...quote,
                  symbol,
                  feed: 'us',
                  delayClass: 'real_time_crypto',
                  marketSession: 'continuous',
                  bidPrice: at >= midnight ? 99 : 100,
                  askPrice: at >= midnight ? 99 : 100,
                  eventAt: new Date(at).toISOString(),
                  ingestedAt: new Date(at).toISOString(),
                  sourceOffset: String(at),
                  sourceTopic: 'torghut.crypto.quotes.v1',
                },
                at,
              ),
            ),
        }
        let broker = yield* makeReplayBroker(frozen)
        yield* submit(broker, intent({ symbol, timeInForce: TimeInForce.ImmediateOrCancel }))
        const quantity = (yield* broker.snapshot).ledger.positions[0]?.quantityAtoms
        if (quantity === undefined) throw new Error('Missing received inventory')
        expect(BigInt(quantity)).toBeLessThan(5000000000n)
        yield* submit(
          broker,
          intent({
            symbol,
            side: OrderSide.Sell,
            clientOrderId: 'native-crypto-stop',
            orderType: OrderType.StopLimit,
            timeInForce: TimeInForce.GoodUntilCanceled,
            quantityAtoms: quantity,
            limitPriceMicros: '98900000',
            notionalLimitMicros: ((BigInt(quantity) * 98900000n) / 1000000000n).toString(),
            protection: { _tag: 'StopLimit', stopPriceMicros: '99000000', entryDecisionHash: 'a'.repeat(64) },
          }),
        )
        const checkpoint = yield* broker.checkpoint
        broker = yield* restore(checkpoint, frozen)
        yield* TestClock.setTime(midnight)
        const arrival = yield* frozen.quoteAt(symbol, midnight, null)
        if (arrival === undefined) throw new Error('Missing midnight quote')
        yield* broker.observeMarket(midnight, arrival)
        const flat = yield* broker.checkpoint
        expect(flat.state.ledger.positions).toEqual([])
        expect(flat.state.orders.at(-1)?.order.timeInForce).toBe(BrokerTimeInForce.GoodUntilCanceled)
        expect(flat.state.orders.at(-1)?.order.status).toBe(OrderStatus.Filled)
        yield* restore(flat, frozen)
      }),
    )
  })
}

test('routing quotes cannot fill a bracket or its children before the parent reaches the broker', async () => {
  await run(
    Effect.gen(function* () {
      let broker: Broker
      broker = yield* setup({
        assumptions: { ...config.assumptions, latencyMs: 1000 },
        quoteAt: (_symbol, at) =>
          Effect.succeed(at >= startMs + 1100 ? laterMarket(1100, 103) : laterMarket(1000, 100)),
        advanceToArrival: (at) =>
          Effect.gen(function* () {
            yield* broker.observeMarket(startMs + 500, laterMarket(500, 100))
            yield* broker.observeMarket(startMs + 700, laterMarket(700, 103))
            expect((yield* broker.snapshot).ledger.fills).toEqual([])
            yield* TestClock.setTime(at)
          }).pipe(
            Effect.mapError(
              (cause) => new ReplayBrokerFailure({ message: 'Pre-arrival quote observation failed', cause }),
            ),
          ),
      })
      yield* broker.mutation.submit(intent({ protection: bracketTerms }))
      const arrived = yield* broker.checkpoint
      expect(arrived.state.ledger.fills.map((fill) => [fill.side, fill.observedAt])).toEqual([
        ['buy', new Date(startMs + 1000).toISOString()],
      ])
      expect(
        arrived.state.orders.every(({ order }) => order.firstArrivedAt === new Date(startMs + 1000).toISOString()),
      ).toBe(true)
      yield* broker.observeMarket(startMs + 1100, laterMarket(1100, 103))
      yield* TestClock.setTime(startMs + 1100)
      const flat = yield* broker.checkpoint
      expect(flat.state.ledger.positions).toEqual([])
      expect(flat.state.ledger.fills.at(-1)?.observedAt).toBe(new Date(startMs + 1100).toISOString())
      yield* makeReplayBroker({
        ...config,
        assumptions: { ...config.assumptions, latencyMs: 1000 },
        quoteAt: (_symbol, at) =>
          Effect.succeed(at >= startMs + 1100 ? laterMarket(1100, 103) : laterMarket(1000, 100)),
        restoreCheckpoint: { value: flat, expectedHash: flat.checkpointHash },
      })
    }),
  )
})

test.each(['Oco', 'StopLimit'] as const)(
  '%s cannot trigger on quotes delivered before protective-order arrival',
  async (kind) => {
    await run(
      Effect.gen(function* () {
        let broker: Broker
        let deliveries = 0
        const frozen: ReplayBrokerConfig = {
          ...config,
          assumptions: { ...config.assumptions, latencyMs: 1000 },
          quoteAt: (_symbol, at) =>
            Effect.succeed(at >= startMs + 2100 ? laterMarket(2100, 99) : laterMarket(1000, 100)),
          advanceToArrival: (at) =>
            Effect.gen(function* () {
              deliveries += 1
              if (deliveries === 2) {
                yield* broker.observeMarket(startMs + 1500, laterMarket(1500, 99))
                expect((yield* broker.snapshot).ledger.fills).toHaveLength(1)
              }
              yield* TestClock.setTime(at)
            }).pipe(
              Effect.mapError(
                (cause) => new ReplayBrokerFailure({ message: 'Pre-arrival quote observation failed', cause }),
              ),
            ),
        }
        broker = yield* setup(frozen)
        yield* broker.mutation.submit(intent())
        yield* broker.mutation.submit(
          intent({
            clientOrderId: 'delayed-protection',
            side: OrderSide.Sell,
            orderType: kind === 'Oco' ? OrderType.Limit : OrderType.StopLimit,
            limitPriceMicros: kind === 'Oco' ? '103000000' : '98900000',
            notionalLimitMicros: kind === 'Oco' ? '515000000' : '494500000',
            protection:
              kind === 'Oco'
                ? { ...bracketTerms, _tag: 'Oco', entryDecisionHash: 'a'.repeat(64) }
                : { _tag: 'StopLimit', stopPriceMicros: '99000000', entryDecisionHash: 'a'.repeat(64) },
          }),
        )
        const armed = yield* broker.checkpoint
        expect(armed.state.ledger.fills).toHaveLength(1)
        expect(
          armed.state.orders
            .filter(({ order }) => order.side === 'sell')
            .every(
              ({ order }) =>
                order.firstArrivedAt === new Date(startMs + 2000).toISOString() && order.stopTriggeredAt === undefined,
            ),
        ).toBe(true)
        broker = yield* restore(armed, frozen)
        yield* broker.observeMarket(startMs + 2100, laterMarket(2100, 99))
        yield* TestClock.setTime(startMs + 2100)
        const flat = yield* broker.checkpoint
        expect(flat.state.ledger.positions).toEqual([])
        expect(flat.state.ledger.fills.at(-1)?.observedAt).toBe(new Date(startMs + 2100).toISOString())
      }),
    )
  },
)

test('failed bracket delivery cancels held children without inventing an arrival', async () => {
  await run(
    Effect.gen(function* () {
      const broker = yield* setup({
        advanceToArrival: () => Effect.fail(new ReplayBrokerFailure({ message: 'routing failed' })),
      })
      expect((yield* Effect.exit(broker.mutation.submit(intent({ protection: bracketTerms }))))._tag).toBe('Failure')
      const checkpoint = yield* broker.checkpoint
      expect(checkpoint.state.orders).toHaveLength(3)
      expect(
        checkpoint.state.orders.every(
          ({ order }) => order.status === OrderStatus.Canceled && order.firstArrivedAt === undefined,
        ),
      ).toBe(true)
      expect(checkpoint.state.ledger.fills).toEqual([])
    }),
  )
})

test('multi-group replay preserves protection siblings, prior snapshots, lifecycle splits and restore parity', async () => {
  const execute = (splitAtMidpoint: boolean) =>
    run(
      Effect.gen(function* () {
        const quoteHistory = new Map<string, ObservedMarketValue<IntradayQuote>[]>([['AAPL', []]])
        let offset = 0
        const pushQuote = (delayMs: number, bid: number, ask: number, size: number) => {
          const at = startMs + delayMs
          const q = observedQuoteAtTime(at, {
            bidPrice: bid,
            askPrice: ask,
            bidSize: size,
            askSize: size,
            sourceOffset: String(++offset),
          })
          quoteHistory.get('AAPL')?.push(q)
          return q
        }
        pushQuote(0, 99.95, 100, 100)
        const baseCfg: ReplayBrokerConfig = {
          ...config,
          openingCashMicros: '100000000000',
          advanceToArrival: (at) => TestClock.setTime(at),
          quoteAt: (symbol, at, source) => Effect.succeed(observedQuoteAt({ quoteHistory }, symbol, at, source)),
        }
        let broker = yield* setup(baseCfg)
        const priorSnapshots: { readonly snap: unknown; readonly hash: string }[] = []
        const capturePrior = Effect.gen(function* () {
          const snap = yield* broker.snapshot
          priorSnapshots.push({ snap, hash: Result.getOrThrow(canonicalHashV1Result(snap)) })
        })

        // 1. Historical closed bracket (full entry -> full target fill -> stop canceled)
        const br1 = yield* broker.mutation.submit(intent({ clientOrderId: 'multi-br-1', protection: bracketTerms }))
        yield* capturePrior
        const qTarget1 = pushQuote(1_000, 103, 103.05, 10)
        yield* TestClock.setTime(startMs + 1_000)
        yield* broker.observeMarket(startMs + 1_000, qTarget1)
        yield* capturePrior

        // 2. Partial entry bracket (2 of 5) -> cancel bracket -> arm OCO for 2 shares -> partial target (1) -> stop resizes to 1
        const qThinEntry = pushQuote(2_000, 99.95, 100, 2)
        yield* TestClock.setTime(startMs + 2_000)
        yield* broker.observeMarket(startMs + 2_000, qThinEntry)
        const br2 = yield* broker.mutation.submit(
          intent({
            clientOrderId: 'multi-br-partial',
            createdAt: new Date(startMs + 2_000).toISOString(),
            protection: bracketTerms,
          }),
        )
        expect(br2.order.status).toBe(OrderStatus.PartiallyFilled)
        yield* broker.mutation.cancel(br2.order.brokerOrderId)
        const oco = yield* broker.mutation.submit(
          intent({
            clientOrderId: 'multi-oco-2',
            side: OrderSide.Sell,
            quantityAtoms: '2000000000',
            limitPriceMicros: '103000000',
            notionalLimitMicros: '206000000',
            createdAt: new Date(startMs + 2_100).toISOString(),
            protection: { ...bracketTerms, _tag: 'Oco', entryDecisionHash: 'a'.repeat(64) },
          }),
        )
        yield* capturePrior

        // 3. Second active bracket resting concurrently with OCO
        const qEntry3 = pushQuote(3_000, 99.95, 100, 10)
        yield* TestClock.setTime(startMs + 3_000)
        yield* broker.observeMarket(startMs + 3_000, qEntry3)
        const br3 = yield* broker.mutation.submit(
          intent({
            clientOrderId: 'multi-br-3',
            createdAt: new Date(startMs + 3_000).toISOString(),
            protection: bracketTerms,
          }),
        )
        // Partial target (size 1): fills 1 share of OCO profit -> reduces OCO stop from 2 to 1 while br3 legs stay untouched
        const qPartialTarget = pushQuote(4_000, 103, 103.05, 1)
        yield* TestClock.setTime(startMs + 4_000)
        yield* broker.observeMarket(startMs + 4_000, qPartialTarget)
        yield* capturePrior

        if (splitAtMidpoint) {
          const midCheckpoint = yield* broker.checkpoint
          broker = yield* restore(midCheckpoint, baseCfg)
        }

        // Duplicate quote observation must be an exact no-op
        yield* broker.observeMarket(startMs + 4_000, qPartialTarget)
        // Stop trigger quote closes OCO residual (1 share) and br3 (5 shares)
        const qStop = pushQuote(5_000, 98.95, 99, 20)
        yield* TestClock.setTime(startMs + 5_000)
        yield* broker.observeMarket(startMs + 5_000, qStop)
        yield* TestClock.setTime(startMs + 6_000)

        const allDesc = yield* broker.read.orders({
          status: OrderCollection.All,
          direction: SortDirection.Descending,
          limit: 500,
        })
        const allAsc = yield* broker.read.orders({
          status: OrderCollection.All,
          direction: SortDirection.Ascending,
          limit: 500,
        })
        const openOrders = yield* broker.read.orders({ status: OrderCollection.Open, limit: 500 })
        const rec = yield* broker.read.projection.reconciliationSnapshot
        const checkpoint = yield* broker.checkpoint
        const notifHash = Result.getOrThrow(replayBrokerNotificationHash(yield* broker.passSnapshot))

        // Verify all prior snapshots remained immutable after later transitions
        for (const prior of priorSnapshots) {
          expect(Result.getOrThrow(canonicalHashV1Result(prior.snap))).toBe(prior.hash)
        }
        // Verify group isolation: br1, br2, oco, br3 each retain only their own legs
        expect(openOrders.value).toEqual([])
        expect(allDesc.value.map((o) => o.brokerOrderId)).toEqual([
          br3.order.brokerOrderId,
          oco.order.brokerOrderId,
          br2.order.brokerOrderId,
          br1.order.brokerOrderId,
        ])
        expect(allDesc.value.find((o) => o.brokerOrderId === br1.order.brokerOrderId)?.legs).toHaveLength(2)
        expect(allDesc.value.find((o) => o.brokerOrderId === oco.order.brokerOrderId)?.legs).toHaveLength(1)
        expect(allDesc.value.find((o) => o.brokerOrderId === br3.order.brokerOrderId)?.legs).toHaveLength(2)
        expect(checkpoint.state.ledger.positions).toEqual([])
        return {
          checkpointHash: checkpoint.checkpointHash,
          notifHash,
          allDescHash: allDesc.evidence.contentHash,
          allAscHash: allAsc.evidence.contentHash,
          recAccountHash: rec.snapshot.account.evidence.contentHash,
          recOrderIds: rec.snapshot.history.orders.rows.map((r) => r.value.brokerOrderId),
        }
      }),
    )

  const continuous = await execute(false)
  const splitRestored = await execute(true)
  expect(splitRestored).toEqual(continuous)
})

test('order snapshots preserve tied timestamps, empty/tiny books, duplicate rejection and orphan restore rejection', async () => {
  await run(
    Effect.gen(function* () {
      const zeroLatencyCfg: ReplayBrokerConfig = {
        ...config,
        openingCashMicros: '100000000000',
        assumptions: { ...config.assumptions, latencyMs: 0 },
        advanceToArrival: (at) => TestClock.setTime(at),
      }
      // Empty portfolio
      const empty = yield* setup(zeroLatencyCfg)
      expect((yield* empty.read.orders({ status: OrderCollection.All })).value).toEqual([])
      expect((yield* empty.read.orders({ status: OrderCollection.Open })).value).toEqual([])
      const emptyRec = yield* empty.read.projection.reconciliationSnapshot
      expect(emptyRec.snapshot.history.orders.rows).toEqual([])
      expect(emptyRec.snapshot.history.fills).toEqual([])
      yield* empty.checkpoint

      // Tied timestamps across brackets and resting simple orders + duplicate clientOrderId checks
      const broker = yield* setup(zeroLatencyCfg)
      const batch1At = new Date(startMs).toISOString()
      const b1a = yield* broker.mutation.submit(
        intent({
          clientOrderId: 'tied-1-a',
          createdAt: batch1At,
          quantityAtoms: '2000000000',
          notionalLimitMicros: '202000000',
          protection: bracketTerms,
        }),
      )
      // Duplicate clientOrderId with identical request is idempotent
      const b1aDup = yield* broker.mutation.submit(
        intent({
          clientOrderId: 'tied-1-a',
          createdAt: batch1At,
          quantityAtoms: '2000000000',
          notionalLimitMicros: '202000000',
          protection: bracketTerms,
        }),
      )
      expect(b1aDup.order.brokerOrderId).toBe(b1a.order.brokerOrderId)
      // Conflicting request for same clientOrderId rejects without mutating state
      expect(
        (yield* Effect.exit(
          broker.mutation.submit(
            intent({
              clientOrderId: 'tied-1-a',
              createdAt: batch1At,
              quantityAtoms: '3000000000',
              notionalLimitMicros: '303000000',
            }),
          ),
        ))._tag,
      ).toBe('Failure')

      const b1b = yield* broker.mutation.submit(
        intent({
          clientOrderId: 'tied-1-b',
          createdAt: batch1At,
          quantityAtoms: '2000000000',
          limitPriceMicros: '95000000',
          notionalLimitMicros: '190000000',
        }),
      )
      const b1c = yield* broker.mutation.submit(
        intent({
          clientOrderId: 'tied-1-c',
          createdAt: batch1At,
          quantityAtoms: '2000000000',
          notionalLimitMicros: '202000000',
          protection: bracketTerms,
        }),
      )

      yield* TestClock.setTime(startMs + 5_000)
      const batch2At = new Date(startMs + 5_000).toISOString()
      const b2a = yield* broker.mutation.submit(
        intent({
          clientOrderId: 'tied-2-a',
          createdAt: batch2At,
          quantityAtoms: '2000000000',
          limitPriceMicros: '95000000',
          notionalLimitMicros: '190000000',
        }),
      )
      const b2b = yield* broker.mutation.submit(
        intent({
          clientOrderId: 'tied-2-b',
          createdAt: batch2At,
          quantityAtoms: '2000000000',
          limitPriceMicros: '95000000',
          notionalLimitMicros: '190000000',
        }),
      )

      const asc = yield* broker.read.orders({
        status: OrderCollection.All,
        direction: SortDirection.Ascending,
        limit: 500,
      })
      const desc = yield* broker.read.orders({
        status: OrderCollection.All,
        direction: SortDirection.Descending,
        limit: 500,
      })
      // Stable sort preserves insertion order within tied timestamps for BOTH asc and desc
      expect(asc.value.map((o) => o.clientOrderId)).toEqual([
        'tied-1-a',
        'tied-1-b',
        'tied-1-c',
        'tied-2-a',
        'tied-2-b',
      ])
      expect(desc.value.map((o) => o.clientOrderId)).toEqual([
        'tied-2-a',
        'tied-2-b',
        'tied-1-a',
        'tied-1-b',
        'tied-1-c',
      ])
      // Each bracket has only its own two legs; simple orders have no legs
      expect(
        desc.value.find((o) => o.brokerOrderId === b1a.order.brokerOrderId)?.legs?.map((l) => l.clientOrderId),
      ).toEqual(['tied-1-a-profit', 'tied-1-a-stop'])
      expect(desc.value.find((o) => o.brokerOrderId === b1b.order.brokerOrderId)?.legs).toBeUndefined()
      expect(
        desc.value.find((o) => o.brokerOrderId === b1c.order.brokerOrderId)?.legs?.map((l) => l.clientOrderId),
      ).toEqual(['tied-1-c-profit', 'tied-1-c-stop'])
      expect(desc.value.find((o) => o.brokerOrderId === b2a.order.brokerOrderId)?.legs).toBeUndefined()
      expect(desc.value.find((o) => o.brokerOrderId === b2b.order.brokerOrderId)?.legs).toBeUndefined()

      // Tampered checkpoint with an orphan child (parentBrokerOrderId pointing to absent parent) is rejected on restore
      const validCheckpoint = yield* broker.checkpoint
      const { checkpointHash: _hash, ...material } = validCheckpoint
      const orphanMaterial = {
        ...material,
        state: {
          ...material.state,
          orders: material.state.orders.map((row) =>
            row.order.clientOrderId === 'tied-1-a-stop'
              ? { ...row, order: { ...row.order, parentBrokerOrderId: '00000000-0000-5000-8000-000000000000' } }
              : row,
          ),
        },
      }
      const orphanCheckpoint = {
        ...orphanMaterial,
        checkpointHash: Result.getOrThrow(canonicalHashV1Result(orphanMaterial)),
      }
      expect((yield* Effect.exit(restore(orphanCheckpoint, zeroLatencyCfg)))._tag).toBe('Failure')

      // Valid checkpoint restores cleanly and matches exact snapshot
      const restored = yield* restore(validCheckpoint, zeroLatencyCfg)
      expect((yield* restored.checkpoint).checkpointHash).toBe(validCheckpoint.checkpointHash)
    }),
  )
})
