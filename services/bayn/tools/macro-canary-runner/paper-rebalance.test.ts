import { expect, test } from 'bun:test'
import { Effect, Layer, ManagedRuntime, Redacted } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import { TestClock } from 'effect/testing'

import { Side, makeAlpaca, paperOrigin, type OrderRequest } from './alpaca'
import { TimeInForce } from './contract'
import { submitVerifiedPaperOrder, verifyPaperOpeningWindow } from './paper-rebalance'
import type { Snapshot } from './planner'

const window = {
  executionDate: '2026-12-01',
  executionOpenAt: '2026-12-01T14:30:00.000Z',
  lastCloseAt: '2026-11-30T21:00:00.000Z',
} as const
const opensAt = Date.parse(window.executionOpenAt)
const deadline = opensAt + 60_000
const account = {
  id: '11111111-1111-4111-8111-111111111111',
  status: 'ACTIVE',
  currency: 'USD',
  equity: '10000',
  cash: '10000',
  buying_power: '20000',
  account_blocked: false,
  trading_blocked: false,
  trade_suspended_by_user: false,
} as const
const snapshot: Snapshot = { account, positions: [], openOrders: [] }
const order: OrderRequest = {
  symbol: 'SHY',
  qty: '10',
  type: 'limit',
  side: Side.Buy,
  time_in_force: TimeInForce.ImmediateOrCancel,
  limit_price: '81.74',
  extended_hours: false,
  client_order_id: 'bayn-mc-2026-12-01-fixture-SHY',
}
const priorOrder = {
  id: '33333333-3333-4333-8333-333333333333',
  symbol: 'IEF',
  client_order_id: 'old-auction-order',
  status: 'expired',
}

const opening = (
  options: {
    readonly at?: number
    readonly submitAt?: number
    readonly brokerOpen?: boolean
    readonly brokerSkewMs?: number
    readonly cash?: string
    readonly overlap?: boolean
    readonly changedPositions?: boolean
  } = {},
) => {
  const at = options.at ?? opensAt + 2_000
  const requests: { readonly method: string; readonly path: string }[] = []
  const posts: OrderRequest[] = []
  const http = HttpClient.make((request, url) => {
    expect(url.origin).toBe(paperOrigin)
    requests.push({ method: request.method, path: url.pathname })
    const reply = (value: unknown) => Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(value)))
    switch (url.pathname) {
      case '/v2/account':
        return reply({ ...account, cash: options.cash ?? account.cash })
      case '/v2/positions':
        return reply(
          options.changedPositions === true
            ? [{ symbol: 'SHY', side: 'long', qty: '1', qty_available: '1', market_value: '81.20' }]
            : [],
        )
      case '/v2/clock':
        return reply({
          timestamp: new Date(at + (options.brokerSkewMs ?? 0)).toISOString(),
          is_open: options.brokerOpen ?? true,
          next_open: '2026-12-02T14:30:00.000Z',
        })
      case '/v2/orders': {
        if (request.method === 'POST') {
          if (request.body._tag !== 'Uint8Array') return Effect.die('Expected a JSON order')
          const submitted: OrderRequest = JSON.parse(new TextDecoder().decode(request.body.body))
          posts.push(submitted)
          return reply({ ...submitted, id: priorOrder.id, status: 'expired', filled_qty: '0' })
        }
        if (url.searchParams.get('status') === 'all') {
          expect(url.searchParams.get('after')).toBe('2026-11-30T20:59:59.999Z')
          return reply(options.overlap === true ? [priorOrder] : [])
        }
        return reply([])
      }
      default:
        return Effect.die('Unexpected Alpaca call')
    }
  })
  const runtime = ManagedRuntime.make(Layer.merge(TestClock.layer(), Layer.succeed(HttpClient.HttpClient, http)))
  const result = runtime
    .runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(at)
        const credential = Redacted.make('fixture')
        const alpaca = yield* makeAlpaca(paperOrigin, credential, credential)
        const verified = yield* verifyPaperOpeningWindow({
          alpaca,
          snapshot,
          window,
          orders: [order],
          capitalBudgetCents: 1_000_000,
        })
        if (options.submitAt !== undefined) yield* TestClock.setTime(options.submitAt)
        return yield* submitVerifiedPaperOrder({ alpaca, request: order, dispatchDeadline: verified.dispatchDeadline })
      }),
    )
    .finally(() => runtime.dispose())
  return { result, posts, requests }
}

test('submits the exact opening IOC price and quantity and retains a terminal zero-fill acknowledgement', async () => {
  const attempt = opening()
  expect(await attempt.result).toMatchObject({ status: 'expired', filled_qty: '0', time_in_force: 'ioc' })
  expect(attempt.posts).toEqual([order])
  expect(attempt.requests.slice(-2)).toEqual([
    { method: 'GET', path: '/v2/clock' },
    { method: 'POST', path: '/v2/orders' },
  ])
})

test('submits regular-session DAY opening limit orders and rejects auction-only OPG orders after the bell', async () => {
  const dayOrder: OrderRequest = { ...order, time_in_force: TimeInForce.Day }
  const requests: OrderRequest[] = []
  const http = HttpClient.make((request) => {
    const reply = (value: unknown) => Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(value)))
    switch (new URL(request.url).pathname) {
      case '/v2/account':
        return reply(account)
      case '/v2/positions':
        return reply([])
      case '/v2/clock':
        return reply({
          timestamp: new Date(opensAt + 2_000).toISOString(),
          is_open: true,
          next_open: '2026-12-02T14:30:00.000Z',
        })
      case '/v2/orders': {
        if (request.method === 'POST') {
          if (request.body._tag !== 'Uint8Array') return Effect.die('Expected a JSON order')
          const submitted: OrderRequest = JSON.parse(new TextDecoder().decode(request.body.body))
          requests.push(submitted)
          return reply({ ...submitted, id: priorOrder.id, status: 'accepted', filled_qty: '0' })
        }
        return reply([])
      }
      default:
        return Effect.die('Unexpected Alpaca call')
    }
  })
  const runtime = ManagedRuntime.make(Layer.merge(TestClock.layer(), Layer.succeed(HttpClient.HttpClient, http)))
  try {
    const ack = await runtime.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(opensAt + 2_000)
        const credential = Redacted.make('fixture')
        const alpaca = yield* makeAlpaca(paperOrigin, credential, credential)
        const verified = yield* verifyPaperOpeningWindow({
          alpaca,
          snapshot,
          window,
          orders: [dayOrder],
          capitalBudgetCents: 1_000_000,
        })
        return yield* submitVerifiedPaperOrder({
          alpaca,
          request: dayOrder,
          dispatchDeadline: verified.dispatchDeadline,
        })
      }),
    )
    expect(ack).toMatchObject({ status: 'accepted', time_in_force: 'day' })
    expect(requests).toEqual([dayOrder])

    const opgOrder: OrderRequest = { ...order, time_in_force: TimeInForce.Open }
    const failure = await runtime
      .runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(opensAt + 2_000)
          const credential = Redacted.make('fixture')
          const alpaca = yield* makeAlpaca(paperOrigin, credential, credential)
          return yield* verifyPaperOpeningWindow({
            alpaca,
            snapshot,
            window,
            orders: [opgOrder],
            capitalBudgetCents: 1_000_000,
          })
        }),
      )
      .then(
        () => null,
        (cause: unknown) => String(cause),
      )
    expect(failure).toContain('Opening dispatch requires day or immediate-or-cancel limits')
  } finally {
    await runtime.dispose()
  }
})

test.each([
  [{ at: opensAt - 1 }, 'Outside the first minute'],
  [{ at: deadline }, 'Outside the first minute'],
  [{ brokerOpen: false }, 'Alpaca has not verified'],
  [{ brokerSkewMs: 5_001 }, 'Alpaca has not verified'],
  [{ overlap: true }, 'already has an order'],
  [{ changedPositions: true }, 'positions or available quantities changed'],
  [{ cash: '817.39' }, 'cannot fund the original opening plan'],
  [{ submitAt: deadline - 100, brokerSkewMs: 100 }, 'Verified submission window expired'],
] as const)('rejects unsafe opening dispatch %o', (options, message) => {
  const attempt = opening(options)
  expect(attempt.result).rejects.toThrow(message)
  expect(attempt.posts).toEqual([])
})
