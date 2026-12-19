import { describe, expect, test } from 'bun:test'
import { ConfigProvider, Effect, Fiber, Layer, Result } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { TestClock } from 'effect/testing'

import { canonicalHashV1Result } from '@/src/hash'
import { Side, type OpenOrder, type OrderRequest } from '@/tools/macro-canary-runner/alpaca'
import { TimeInForce } from '@/tools/macro-canary-runner/contract'
import type { Window } from '@/tools/macro-canary-runner/market'
import type { Snapshot } from '@/tools/macro-canary-runner/planner'
import {
  decodePaperExecutionBinding,
  makePaperExecutionBinding,
  observePaperExecution,
  PaperExecutionState,
  recoverPaperExecutionBinding,
} from '@/tools/multi-account-daily-sleeves/paper-execution-observation'
import { readPaperExecution } from '@/tools/multi-account-daily-sleeves/restate-daily-sleeves-server'

const accountId = '11111111-1111-4111-8111-111111111111'
const snapshot: Snapshot = {
  account: {
    id: accountId,
    status: 'ACTIVE',
    currency: 'USD',
    equity: '10000',
    cash: '10000',
    buying_power: '20000',
    account_blocked: false,
    trading_blocked: false,
    trade_suspended_by_user: false,
  },
  positions: [],
  openOrders: [],
}
const request: OrderRequest = {
  symbol: 'SHY',
  qty: '10',
  side: Side.Buy,
  type: 'limit',
  time_in_force: TimeInForce.Open,
  limit_price: '82.00',
  extended_hours: false,
  client_order_id: 'bayn-test-2026-11-30-SHY',
}
const window: Window = {
  sessions: [{ date: '2026-11-30', open: '09:30', close: '16:00' }],
  lastDate: '2026-11-27',
  lastCloseAt: '2026-11-27T18:00:00.000Z',
  barEnd: '2026-11-27T18:00:00.000Z',
  executionDate: '2026-11-30',
  executionOpenAt: '2026-11-30T14:30:00.000Z',
  cutoff: Date.parse('2026-11-30T14:28:00Z'),
}
const makeBinding = (orders: readonly OrderRequest[] = [request]) => {
  const binding = makePaperExecutionBinding({ planSha256: 'a'.repeat(64), orders, snapshot, window })

  if (binding === null) throw new Error('invalid fixture')
  return binding
}
const filled: OpenOrder = {
  ...request,
  id: '22222222-2222-4222-8222-222222222222',
  status: 'filled',
  filled_qty: '10.000000000000000000',
  filled_avg_price: '81.50',
  filled_at: '2026-11-30T14:30:01.000Z',
}
const filledSnapshot: Snapshot = {
  ...snapshot,
  positions: [{ symbol: 'SHY', qty: '10', qty_available: '10', side: 'long', market_value: '815' }],
}
const observedAt = '2026-11-30T14:40:00.000Z'

describe('paper execution observations', () => {
  test('22 acknowledged but expired opening orders remain incomplete with zero filled orders', () => {
    const orders = Array.from({ length: 22 }, (_, i) => ({
      ...request,
      symbol: `ETF${i}`,
      client_order_id: `bayn-2026-11-30-${i}`,
    }))
    const history = orders.map((order, i) => ({
      ...order,
      id: `${String(i).padStart(8, '0')}-2222-4222-8222-222222222222`,
      status: 'expired',
      filled_qty: '0',
      filled_at: null,
      filled_avg_price: null,
    }))
    const result = observePaperExecution(makeBinding(orders), snapshot, history, observedAt)
    expect(result).toMatchObject({
      state: PaperExecutionState.Incomplete,
      plannedOrders: 22,
      filledOrders: 0,
      outstandingOrders: 0,
    })
    expect(result.orders.every((order) => order.brokerStatus === 'expired')).toBe(true)
  })

  test('fills require exact position reconciliation and no open orders', () => {
    const binding = makeBinding()
    expect(observePaperExecution(binding, filledSnapshot, [filled], observedAt).state).toBe(PaperExecutionState.Filled)
    expect(observePaperExecution(binding, snapshot, [filled], observedAt).state).toBe(PaperExecutionState.Unresolved)
    expect(
      observePaperExecution(
        binding,
        { ...filledSnapshot, openOrders: [{ ...filled, status: 'new' }] },
        [filled],
        observedAt,
      ).state,
    ).toBe(PaperExecutionState.Unresolved)
    expect(
      observePaperExecution(
        binding,
        { ...filledSnapshot, account: { ...snapshot.account, id: '33333333-3333-4333-8333-333333333333' } },
        [filled],
        observedAt,
      ).state,
    ).toBe(PaperExecutionState.Unresolved)
  })

  test.each([
    { qty: '11' },
    { side: Side.Sell },
    { limit_price: '83' },
    { symbol: 'IEF' },
    { time_in_force: 'day' },
    { filled_qty: '11' },
    { filled_qty: 'not-a-decimal' },
    { filled_avg_price: 'NaN' },
    { filled_at: '2026-11-30T14:29:59.000Z' },
    { filled_at: '2026-11-30T14:41:00.000Z' },
    { filled_at: null },
    { filled_avg_price: null },
    { status: 'replaced' },
    { status: 'filled', filled_qty: '9' },
  ])('fails closed on mismatched or malformed fill evidence %j', (change) => {
    expect(observePaperExecution(makeBinding(), filledSnapshot, [{ ...filled, ...change }], observedAt).state).toBe(
      PaperExecutionState.Unresolved,
    )
  })

  test('missing and duplicate broker orders remain unresolved; partial fills remain pending', () => {
    const binding = makeBinding()
    expect(observePaperExecution(binding, snapshot, [], observedAt).state).toBe(PaperExecutionState.Unresolved)
    expect(observePaperExecution(binding, snapshot, [filled, filled], observedAt).state).toBe(
      PaperExecutionState.Unresolved,
    )
    expect(
      observePaperExecution(binding, snapshot, [{ ...filled, status: 'partially_filled', filled_qty: '2' }], observedAt)
        .state,
    ).toBe(PaperExecutionState.Pending)
    const expired = { ...filled, status: 'expired', filled_qty: '2' }
    const partial = { ...snapshot, positions: [{ ...filledSnapshot.positions[0], qty: '2', qty_available: '2' }] }
    expect(observePaperExecution(binding, partial, [expired], observedAt).state).toBe(PaperExecutionState.Incomplete)
    for (const mismatch of [snapshot, filledSnapshot, { ...partial, openOrders: [filled] }])
      expect(observePaperExecution(binding, mismatch, [expired], observedAt).state).toBe(PaperExecutionState.Unresolved)
    expect(observePaperExecution(binding, filledSnapshot, [{ ...filled, status: 'canceled' }], observedAt).state).toBe(
      PaperExecutionState.Unresolved,
    )
  })

  test('unknown or contradictory order history never reports an exact filled-order total', () => {
    const binding = makeBinding()
    expect(observePaperExecution(binding, snapshot, [], observedAt)).toMatchObject({
      state: PaperExecutionState.Unresolved,
      filledOrders: null,
    })
    expect(observePaperExecution(binding, filledSnapshot, [{ ...filled, qty: '11' }], observedAt)).toMatchObject({
      state: PaperExecutionState.Unresolved,
      filledOrders: null,
    })
    const second = { ...request, symbol: 'IEF', client_order_id: 'bayn-test-2026-11-30-IEF' }
    const partialEvidence = observePaperExecution(makeBinding([request, second]), filledSnapshot, [filled], observedAt)
    expect(partialEvidence).toMatchObject({ state: PaperExecutionState.Unresolved, filledOrders: null })
    expect(partialEvidence.orders.map(({ state }) => state)).toEqual([
      PaperExecutionState.Filled,
      PaperExecutionState.Unresolved,
    ])
  })

  test('retains IOC terms and the verified close through the opening-owner window projection', () => {
    const projected = {
      executionDate: window.executionDate,
      executionOpenAt: window.executionOpenAt,
      lastCloseAt: window.lastCloseAt,
    }
    const ioc = { ...request, time_in_force: TimeInForce.ImmediateOrCancel }
    const binding = makePaperExecutionBinding({
      planSha256: 'a'.repeat(64),
      orders: [ioc],
      snapshot,
      window: { ...projected, executionCloseAt: '2026-11-30T21:00:00.000Z' },
    })
    expect(binding?.orders).toEqual([ioc])
    expect(binding?.observationTimes).toEqual([
      '2026-11-30T14:40:00.000Z',
      '2026-11-30T15:00:00.000Z',
      '2026-11-30T21:15:00.000Z',
    ])
    // A pre-upgrade staged window has no corroborated close; retain only known open-relative reads.
    expect(
      makePaperExecutionBinding({ planSha256: 'a'.repeat(64), orders: [ioc], snapshot, window: projected })
        ?.observationTimes,
    ).toEqual(['2026-11-30T14:40:00.000Z', '2026-11-30T15:00:00.000Z'])
  })

  test('schedules bounded observations against the verified early close and rejects invalid stored bindings', () => {
    const binding = makePaperExecutionBinding({
      planSha256: 'a'.repeat(64),
      orders: [request],
      snapshot,
      window: { ...window, sessions: [{ date: '2026-11-30', open: '09:30', close: '13:00' }] },
    })
    expect(binding?.observationTimes).toEqual([
      '2026-11-30T14:40:00.000Z',
      '2026-11-30T15:00:00.000Z',
      '2026-11-30T18:15:00.000Z',
    ])
    expect(
      decodePaperExecutionBinding({ ...binding, observationTimes: ['2026-11-30T15:00:00Z', '2026-11-30T14:40:00Z'] }),
    ).toBeNull()
    expect(decodePaperExecutionBinding({ ...binding, orders: [request, request] })).toBeNull()
  })

  test('recovers a legacy canonical receipt for read-only observation and rejects altered plans', () => {
    const material = {
      executionSession: window.executionDate,
      executionOpenAt: window.executionOpenAt,
      signalCloseAt: window.lastCloseAt,
      plan: { orders: [{ request }] },
      reconciliation: snapshot,
    }
    const hash = canonicalHashV1Result(material)
    if (Result.isFailure(hash)) throw new Error('invalid fixture')
    const receipt = {
      ...material,
      mode: 'paper-submit',
      timestamp: '2026-11-30T05:00:00.000Z',
      planSha256: hash.success,
    }
    expect(recoverPaperExecutionBinding(receipt)).toMatchObject({
      accountId,
      planSha256: hash.success,
      orders: [request],
      observationTimes: ['2026-11-30T14:40:00.000Z'],
    })
    expect(recoverPaperExecutionBinding({ ...receipt, executionSession: '2026-12-01' })).toBeNull()
  })
})

test.each([false, true])(
  'the live observation adapter uses only bound PAPER GETs and fails closed on broker errors, failed=%s',
  async (failed) => {
    const calls: { method: string; origin: string; path: string }[] = []
    const mockFetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input))
        calls.push({ method: init?.method ?? 'GET', origin: url.origin, path: url.pathname })
        if (failed) return new Response(null, { status: 503 })
        if (url.pathname === '/v2/account') return Response.json(filledSnapshot.account)
        if (url.pathname === '/v2/positions') return Response.json(filledSnapshot.positions)
        if (url.pathname === '/v2/orders') return Response.json(url.searchParams.has('after') ? [filled] : [])
        return new Response(null, { status: 404 })
      },
      { preconnect: fetch.preconnect },
    )
    const layer = Layer.mergeAll(
      FetchHttpClient.layer,
      TestClock.layer(),
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          BAYN_MACRO_CANARY_ALPACA_ACCOUNT_ID: accountId,
          BAYN_MACRO_CANARY_ALPACA_KEY_ID: 'test-key',
          BAYN_MACRO_CANARY_ALPACA_SECRET_KEY: 'test-secret',
        }),
      ),
    )
    const observation = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(observedAt))
        return yield* readPaperExecution('CANARY', accountId, makeBinding())
      }).pipe(
        Effect.provideService(FetchHttpClient.Fetch, mockFetch),
        // @effect-diagnostics-next-line strictEffectProvide:off -- test boundary owns the HTTP, clock and configuration services
        Effect.provide(layer),
      ),
    )
    expect(observation.state).toBe(failed ? PaperExecutionState.Unresolved : PaperExecutionState.Filled)
    expect(calls.length).toBe(failed ? 1 : 4)
    expect(calls.every(({ method, origin }) => method === 'GET' && origin === 'https://paper-api.alpaca.markets')).toBe(
      true,
    )
  },
)

test('requires fill prices within the exact side limit and timestamps in the execution session', () => {
  expect(
    observePaperExecution(makeBinding(), filledSnapshot, [{ ...filled, filled_avg_price: '82.01' }], observedAt).state,
  ).toBe(PaperExecutionState.Unresolved)
  expect(
    observePaperExecution(
      makeBinding(),
      filledSnapshot,
      [{ ...filled, filled_at: '2026-12-01T14:30:01.000Z' }],
      '2026-12-01T14:40:00.000Z',
    ).state,
  ).toBe(PaperExecutionState.Unresolved)
  const sellRequest = { ...request, side: Side.Sell }
  const sellBinding = makePaperExecutionBinding({
    planSha256: 'b'.repeat(64),
    orders: [sellRequest],
    snapshot: filledSnapshot,
    window,
  })
  if (sellBinding === null) throw new Error('Invalid sell fixture')
  expect(
    observePaperExecution(
      sellBinding,
      snapshot,
      [{ ...filled, side: Side.Sell, filled_avg_price: '82.01' }],
      observedAt,
    ).state,
  ).toBe(PaperExecutionState.Filled)
  expect(
    observePaperExecution(
      sellBinding,
      snapshot,
      [{ ...filled, side: Side.Sell, filled_avg_price: '81.99' }],
      observedAt,
    ).state,
  ).toBe(PaperExecutionState.Unresolved)
})

test('rejects contradictory position sides, unavailable quantities and reused broker identities', () => {
  expect(
    observePaperExecution(
      makeBinding(),
      { ...filledSnapshot, positions: [{ ...filledSnapshot.positions[0], side: 'short' }] },
      [filled],
      observedAt,
    ).state,
  ).toBe(PaperExecutionState.Unresolved)
  expect(
    observePaperExecution(
      makeBinding(),
      { ...filledSnapshot, positions: [{ ...filledSnapshot.positions[0], qty_available: '-1' }] },
      [filled],
      observedAt,
    ).state,
  ).toBe(PaperExecutionState.Unresolved)
  const secondRequest = { ...request, symbol: 'IEF', client_order_id: 'bayn-test-2026-11-30-IEF' }
  const secondFill = { ...filled, ...secondRequest }
  const positions = [...filledSnapshot.positions, { ...filledSnapshot.positions[0], symbol: 'IEF' }]
  expect(
    observePaperExecution(
      makeBinding([request, secondRequest]),
      { ...filledSnapshot, positions },
      [filled, secondFill],
      observedAt,
    ).state,
  ).toBe(PaperExecutionState.Unresolved)
})

test('the bounded broker read cancels its underlying HTTP request on timeout', async () => {
  const started = Promise.withResolvers<void>()
  let aborted = false
  const mockFetch = Object.assign(
    async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      started.resolve()
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => {
            aborted = true
            reject(new Error('request aborted'))
          },
          { once: true },
        )
      })
    },
    { preconnect: fetch.preconnect },
  )
  const layer = Layer.mergeAll(
    FetchHttpClient.layer,
    TestClock.layer(),
    ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        BAYN_MACRO_CANARY_ALPACA_ACCOUNT_ID: accountId,
        BAYN_MACRO_CANARY_ALPACA_KEY_ID: 'test-key',
        BAYN_MACRO_CANARY_ALPACA_SECRET_KEY: 'test-secret',
      }),
    ),
  )
  const observation = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(observedAt))
      const fiber = yield* readPaperExecution('CANARY', accountId, makeBinding()).pipe(
        Effect.forkChild({ startImmediately: true }),
      )
      yield* Effect.promise(() => started.promise)
      yield* TestClock.adjust('12 seconds')
      return yield* Fiber.join(fiber)
    }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, mockFetch),
      // @effect-diagnostics-next-line strictEffectProvide:off -- test boundary owns virtual clock and HTTP cancellation
      Effect.provide(layer),
    ),
  )
  expect(aborted).toBe(true)
  expect(observation).toMatchObject({
    state: PaperExecutionState.Unresolved,
    filledOrders: null,
    outstandingOrders: null,
  })
  expect(observation.reason).toContain('12-second deadline')
})
