import { describe, expect, test } from 'bun:test'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import { Readable } from 'node:stream'
import { NodeHttpClient } from '@effect/platform-node'
import type * as Undici from '@effect/platform-node/Undici'
import { Cause, Clock, Deferred, Duration, Effect, Exit, Fiber, Logger, Option, Redacted, Result } from 'effect'
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from 'effect/http'
import { TestClock } from 'effect/testing'

import { makeCycleExecutionPolicy } from '../../cycle/construction'
import { discoverAutonomousCyclePass } from '../../cycle/runner/program'
import { makeInitialCycle } from '../../cycle/store/decisions'
import { CycleStore, type CycleStoreShape } from '../../cycle/store/model'
import { alpacaSandboxBaseUrl, decodeBrokerConnection } from '../connection'
import { BrokerEnvironment, BrokerProvider } from '../identity'
import { makePassMarketCalendarRead, withPassMarketCalendarRead } from './calendar-cache'
import { BrokerReadErrorKind } from './failures'
import { alpacaHttpLayer, make } from './http'
import { BrokerRead, OrderCollection, SortDirection } from './model'
import { orderResponse } from './order-response.fixture'
import { makeBrokerObservationBudget } from './poll-budget'

const connection = Result.getOrThrow(
  decodeBrokerConnection({
    provider: BrokerProvider.Alpaca,
    environment: BrokerEnvironment.Sandbox,
    baseUrl: alpacaSandboxBaseUrl,
    expectedAccountId: 'e6fe16f3-64a4-4921-8928-cadf02f92f98',
    key: Redacted.make('private-read-key'),
    secret: Redacted.make('private-read-secret'),
    proxyUrl: 'http://bayn-egress-proxy:3128',
    operationTimeoutMs: 30_000,
    retryAttempts: 2,
  }),
)

const run = <A, E>(effect: Effect.Effect<A, E, HttpClient.HttpClient>, client: HttpClient.HttpClient) =>
  Effect.runPromise(
    Effect.scoped(effect).pipe(
      Effect.provideService(HttpClient.HttpClient, client),
      Effect.provide(TestClock.layer()),
      Effect.provide(Logger.layer([])),
    ),
  )

test('cancels a stuck header attempt and retries the read before the observation freshness budget expires', async () => {
  let calls = 0
  let canceled = 0
  await run(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>()
      const budget = yield* makeBrokerObservationBudget
      yield* budget.beginCapture
      const startedAt = yield* Clock.currentTimeMillis
      const client = HttpClient.make((request) => {
        calls++
        if (calls === 1)
          return Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.ensuring(Effect.sync(() => canceled++)),
          )
        expect(canceled).toBe(1)
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response('{"fractional_trading":true,"no_shorting":false}', {
              headers: { 'x-request-id': 'successful-retry' },
            }),
          ),
        )
      })
      const broker = yield* make(connection).pipe(Effect.provideService(HttpClient.HttpClient, budget.decorate(client)))
      const pending = yield* broker.accountConfiguration.pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(entered)
      yield* TestClock.adjust(4_999)
      expect(calls).toBe(1)
      expect(canceled).toBe(0)
      yield* TestClock.adjust(1)
      expect(calls).toBe(2)
      const result = yield* Fiber.join(pending)
      expect(result.value.noShorting).toBe(false)
      expect(result.evidence).toMatchObject({ status: 200, requestId: 'successful-retry' })
      expect(result.evidence.contentHash).toMatch(/^[a-f0-9]{64}$/)
      expect(canceled).toBe(1)
      expect(yield* budget.nextPollNotBeforeMs).toBe(startedAt + 1_200)
    }),
    HttpClient.make(() => Effect.die('test must provide its own client')),
  )
})

test('exhausts only the configured header retries and cancels every stuck attempt', async () => {
  let calls = 0
  let canceled = 0
  const client = HttpClient.make(() => {
    calls++
    return Effect.never.pipe(Effect.ensuring(Effect.sync(() => canceled++)))
  })
  await run(
    Effect.gen(function* () {
      const broker = yield* make(connection)
      const pending = yield* broker.accountConfiguration.pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
      for (let attempt = 1; attempt <= 3; attempt++) {
        expect(calls).toBe(attempt)
        yield* TestClock.adjust(5_000)
      }
      const result = yield* Fiber.join(pending)
      if (Exit.isSuccess(result)) throw new Error('exhausted reads cannot succeed')
      expect(Option.getOrThrow(Cause.findErrorOption(result.cause))).toMatchObject({
        operation: 'account-configuration',
        kind: BrokerReadErrorKind.Transport,
        retryable: true,
      })
      expect(calls).toBe(3)
      expect(canceled).toBe(3)
    }),
    client,
  )
})

test('the whole-read deadline cancels a retry and prevents a later attempt', async () => {
  let calls = 0
  let canceled = 0
  const client = HttpClient.make(() => {
    calls++
    return Effect.never.pipe(Effect.ensuring(Effect.sync(() => canceled++)))
  })
  await run(
    Effect.gen(function* () {
      const broker = yield* make({ ...connection, operationTimeoutMs: 6_000 })
      const pending = yield* broker.accountConfiguration.pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
      yield* TestClock.adjust(5_000)
      expect(calls).toBe(2)
      yield* TestClock.adjust(1_000)
      const result = yield* Fiber.join(pending)
      if (Exit.isSuccess(result)) throw new Error('read exceeded its whole-operation budget')
      expect(Option.getOrThrow(Cause.findErrorOption(result.cause))).toMatchObject({
        kind: BrokerReadErrorKind.Timeout,
        message: 'Alpaca account-configuration exceeded its 6000ms deadline',
      })
      expect(calls).toBe(2)
      expect(canceled).toBe(2)
    }),
    client,
  )
})

test.each([
  {
    name: 'authentication',
    status: 401,
    body: '{"code":40110000,"message":"denied"}',
    kind: BrokerReadErrorKind.Authentication,
  },
  {
    name: 'malformed success',
    status: 200,
    body: '{"fractional_trading":"invalid"}',
    kind: BrokerReadErrorKind.InvalidResponse,
  },
])('does not retry a $name rejection', async ({ status, body, kind }) => {
  let calls = 0
  const client = HttpClient.make((request) => {
    calls++
    return Effect.succeed(
      HttpClientResponse.fromWeb(request, new Response(body, { status, headers: { 'x-request-id': 'rejection' } })),
    )
  })
  await run(
    Effect.gen(function* () {
      const broker = yield* make(connection)
      const result = yield* broker.accountConfiguration.pipe(Effect.exit)
      if (Exit.isSuccess(result)) throw new Error('rejected read succeeded')
      expect(Option.getOrThrow(Cause.findErrorOption(result.cause))).toMatchObject({ kind, retryable: false })
      expect(calls).toBe(1)
    }),
    client,
  )
})

test('caller interruption aborts a stuck read without retrying', async () => {
  let calls = 0
  let canceled = 0
  const client = HttpClient.make(() => {
    calls++
    return Effect.never.pipe(Effect.ensuring(Effect.sync(() => canceled++)))
  })
  await run(
    Effect.gen(function* () {
      const broker = yield* make(connection)
      const pending = yield* broker.accountConfiguration.pipe(Effect.forkChild({ startImmediately: true }))
      yield* TestClock.adjust(1_000)
      yield* Fiber.interrupt(pending)
      yield* TestClock.adjust(30_000)
      expect(calls).toBe(1)
      expect(canceled).toBe(1)
    }),
    client,
  )
})

const calendarQuery = { start: '2026-11-06', end: '2026-11-06' } as const
const calendarBody = JSON.stringify([
  { date: '2026-11-06', open: '09:30', close: '16:00', session_open: '0400', session_close: '2000' },
])
const calendarStartMs = Date.parse('2026-11-06T15:00:00.000Z')
const err429 = '{"code":42910000,"message":"limit"}'
const err503 = '{"code":50310000,"message":"unavailable"}'
const err401 = '{"code":40110000,"message":"denied"}'

type AttemptSpec =
  | { readonly kind: 'stall'; readonly finalizeMs?: number }
  | { readonly kind: 'transport'; readonly afterMs?: number }
  | {
      readonly kind: 'response'
      readonly afterMs?: number
      readonly status?: number
      readonly headers?: Record<string, string>
      readonly body?: string
      readonly unclosedBody?: boolean
      readonly bodyDelayMs?: number
      readonly bodyStall?: boolean
    }

const stall = (finalizeMs?: number): AttemptSpec => ({
  kind: 'stall',
  ...(finalizeMs === undefined ? {} : { finalizeMs }),
})
const transportFail = (afterMs?: number): AttemptSpec => ({
  kind: 'transport',
  ...(afterMs === undefined ? {} : { afterMs }),
})
const resp = (opts: Omit<Extract<AttemptSpec, { kind: 'response' }>, 'kind'> = {}): AttemptSpec => ({
  kind: 'response',
  ...opts,
})

const makeScriptedClient = (attempts: readonly AttemptSpec[]) => {
  const stats = { calls: 0, canceled: 0, inFlight: 0, maxInFlight: 0, releasedBodies: 0, bodyCanceled: 0 }
  const events: string[] = []
  const client = HttpClient.make((request) => {
    expect(request.method).toBe('GET')
    const attempt = ++stats.calls
    const spec = attempts[Math.min(attempt - 1, attempts.length - 1)]!
    stats.inFlight++
    stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight)
    events.push(`start:${attempt}`)
    if (spec.kind === 'stall') {
      const cleanup = (spec.finalizeMs === undefined ? Effect.void : Effect.sleep(spec.finalizeMs)).pipe(
        Effect.andThen(
          Effect.sync(() => {
            stats.inFlight--
            stats.canceled++
            events.push(`finalized:${attempt}`)
          }),
        ),
      )
      return Effect.never.pipe(Effect.ensuring(cleanup))
    }
    const wait = spec.afterMs === undefined ? Effect.void : Effect.sleep(spec.afterMs)
    if (spec.kind === 'transport') {
      const failure = new HttpClientError.HttpClientError({
        reason: new HttpClientError.TransportError({ request, description: 'reset by peer' }),
      })
      return wait.pipe(Effect.andThen(Effect.sync(() => stats.inFlight--)), Effect.andThen(Effect.fail(failure)))
    }
    return wait.pipe(
      Effect.map(() => {
        stats.inFlight--
        const bodySource = spec.unclosedBody
          ? new ReadableStream({
              cancel() {
                stats.releasedBodies++
                events.push(`released:${attempt}`)
              },
            })
          : (spec.body ?? calendarBody)
        const headers = spec.headers ?? { 'content-type': 'application/json', 'x-request-id': `cal-${attempt}` }
        const response = HttpClientResponse.fromWeb(
          request,
          new Response(bodySource, { status: spec.status ?? 200, headers }),
        )
        if (spec.bodyStall) {
          return Object.defineProperty(response, 'json', {
            value: Effect.never.pipe(Effect.ensuring(Effect.sync(() => stats.bodyCanceled++))),
          })
        }
        if (spec.bodyDelayMs !== undefined) {
          return Object.defineProperty(response, 'json', {
            value: Effect.sleep(spec.bodyDelayMs).pipe(Effect.as(JSON.parse(spec.body ?? calendarBody))),
          })
        }
        return response
      }),
    )
  })
  return { client, stats, events: events as readonly string[] }
}

const historyQuery = {
  status: OrderCollection.All,
  direction: SortDirection.Descending,
  limit: 500,
  until: '2026-12-18T15:00:03.631Z',
}

test('a slow nested history retry can finish inside the original three-attempt header budget', async () => {
  const { client, stats } = makeScriptedClient([
    stall(),
    stall(),
    resp({ afterMs: 9_999, body: JSON.stringify([orderResponse]), headers: { 'x-request-id': 'slow-page' } }),
  ])
  await run(
    Effect.gen(function* () {
      const budget = yield* makeBrokerObservationBudget
      yield* budget.beginCapture
      const startedAt = yield* Clock.currentTimeMillis
      const broker = yield* make(connection).pipe(Effect.provideService(HttpClient.HttpClient, budget.decorate(client)))
      const pending = yield* broker.orders(historyQuery).pipe(Effect.forkChild({ startImmediately: true }))
      yield* TestClock.adjust(5_000)
      expect(stats).toMatchObject({ calls: 2, canceled: 1, maxInFlight: 1 })
      yield* TestClock.adjust(8_000)
      expect(stats).toMatchObject({ calls: 3, canceled: 2, maxInFlight: 1 })
      yield* TestClock.adjust(9_999)
      const result = yield* Fiber.join(pending)
      expect(result.evidence.requestId).toBe('slow-page')
      expect(result.value.map((order) => order.brokerOrderId)).toEqual([orderResponse.id])
      expect(yield* budget.nextPollNotBeforeMs).toBe(startedAt + 1_800)
    }),
    client,
  )
})

test.each([
  ['history', historyQuery, 30_000, 23_000, 3, BrokerReadErrorKind.Transport],
  ['short read', historyQuery, 12_000, 12_000, 2, BrokerReadErrorKind.Timeout],
  ['open orders', { status: OrderCollection.Open, limit: 500 }, 30_000, 15_000, 3, BrokerReadErrorKind.Transport],
  ['health probe', { status: OrderCollection.All, limit: 1 }, 30_000, 15_000, 3, BrokerReadErrorKind.Transport],
] as const)(
  'bounds %s attempts and cancels the stalled transport at its deadline',
  async (_name, query, timeoutMs, deadline, calls, kind) => {
    const { client, stats } = makeScriptedClient([stall()])
    await run(
      Effect.gen(function* () {
        const broker = yield* make({ ...connection, operationTimeoutMs: timeoutMs })
        const pending = yield* broker.orders(query).pipe(Effect.flip, Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(deadline - 1)
        expect(stats).toMatchObject({ calls, canceled: calls - 1, inFlight: 1 })
        yield* TestClock.adjust(1)
        expect(yield* Fiber.join(pending)).toMatchObject({ operation: 'orders', kind, retryable: true })
        expect(stats).toMatchObject({ calls, canceled: calls, inFlight: 0 })
      }),
      client,
    )
  },
)

interface CalendarRunOpts {
  readonly retryAttempts?: number
  readonly operationTimeoutMs?: number
  readonly outerJitterMs?: number
  readonly withBudget?: boolean
}

const runCalendar = async (attempts: readonly AttemptSpec[], steps: readonly number[], opts: CalendarRunOpts = {}) => {
  const scripted = makeScriptedClient(attempts)
  const cfg = {
    ...connection,
    ...(opts.retryAttempts === undefined ? {} : { retryAttempts: opts.retryAttempts }),
    ...(opts.operationTimeoutMs === undefined ? {} : { operationTimeoutMs: opts.operationTimeoutMs }),
  }
  const outcome = await run(
    Effect.gen(function* () {
      yield* TestClock.setTime(calendarStartMs)
      const budget = opts.withBudget ? yield* makeBrokerObservationBudget : undefined
      if (budget !== undefined) yield* budget.beginCapture
      const activeClient = budget === undefined ? scripted.client : budget.decorate(scripted.client)
      const baseClock = yield* Clock.Clock
      const jitterClock: Clock.Clock | undefined =
        opts.outerJitterMs === undefined
          ? undefined
          : {
              currentTimeMillisUnsafe: () => baseClock.currentTimeMillisUnsafe(),
              currentTimeMillis: baseClock.currentTimeMillis,
              currentTimeNanosUnsafe: () => baseClock.currentTimeNanosUnsafe(),
              currentTimeNanos: baseClock.currentTimeNanos,
              monotonicTimeNanosUnsafe: () => baseClock.monotonicTimeNanosUnsafe(),
              monotonicTimeNanos: baseClock.monotonicTimeNanos,
              sleep: (d) =>
                baseClock.sleep(
                  Duration.toMillis(d) >= 5_000 ? Duration.sum(d, Duration.millis(opts.outerJitterMs!)) : d,
                ),
            }
      const broker = yield* make(cfg).pipe(Effect.provideService(HttpClient.HttpClient, activeClient))
      const read = broker.marketCalendar(calendarQuery)
      const timed = jitterClock === undefined ? read : read.pipe(Effect.provideService(Clock.Clock, jitterClock))
      const pending = yield* timed.pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
      for (const step of steps) yield* TestClock.adjust(step)
      return {
        exit: yield* Fiber.join(pending),
        nextPollNotBeforeMs: budget === undefined ? undefined : yield* budget.nextPollNotBeforeMs,
      }
    }),
    HttpClient.make(() => Effect.die('scenario supplies its own client')),
  )
  return { ...scripted, ...outcome }
}

const withLoopback = async <A>(
  handler: (req: IncomingMessage, res: ServerResponse, attempt: number) => void,
  use: (
    port: number,
    state: { requests: number; maxConcurrent: number; closedBeforeHeaders: number; closedResponses: number },
  ) => Promise<A>,
) => {
  const state = { requests: 0, maxConcurrent: 0, closedBeforeHeaders: 0, closedResponses: 0 }
  let active = 0
  const sockets = new Set<Socket>()
  const server = createServer((req, res) => {
    const attempt = ++state.requests
    state.maxConcurrent = Math.max(state.maxConcurrent, ++active)
    let done = false
    const release = () => {
      if (done) return
      done = true
      active--
      state.closedResponses++
      if (!res.headersSent) state.closedBeforeHeaders++
    }
    res.once('finish', release)
    res.once('close', release)
    req.once('close', release)
    handler(req, res, attempt)
  })
  server.on('connection', (s) => {
    sockets.add(s)
    s.on('close', () => sockets.delete(s))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('loopback address unavailable')
  try {
    return await use(address.port, state)
  } finally {
    for (const s of sockets) s.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

const runLoopback = <A, E>(port: number, use: (client: HttpClient.HttpClient) => Effect.Effect<A, E>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpClient.HttpClient, (base) =>
        use(
          HttpClient.mapRequest(base, (req) => {
            const target = new URL(req.url)
            return HttpClientRequest.setUrl(req, `http://127.0.0.1:${port}${target.pathname}${target.search}`)
          }),
        ),
      ).pipe(Effect.provide(NodeHttpClient.layerNodeHttp), Effect.provide(Logger.layer([]))),
    ),
  )

describe('market-calendar single-stall header recovery', () => {
  type SuccessRow = readonly [
    name: string,
    attempts: readonly AttemptSpec[],
    steps: readonly number[],
    opts: CalendarRunOpts,
    expected: {
      readonly calls: number
      readonly canceled: number
      readonly offsetMs: number
      readonly requestId: string
      readonly nextPollMs?: number
      readonly events?: readonly string[]
    },
  ]

  test.each<SuccessRow>([
    [
      'healthy positive control (200ms) has zero amplification',
      [resp({ afterMs: 200 })],
      [200],
      { withBudget: true },
      { calls: 1, canceled: 0, offsetMs: 200, requestId: 'cal-1', nextPollMs: 600 },
    ],
    [
      'healthy 2499ms boundary completes without splitting',
      [resp({ afterMs: 2_499 })],
      [2_499],
      {},
      { calls: 1, canceled: 0, offsetMs: 2_499, requestId: 'cal-1' },
    ],
    [
      'zero-retry preserves slow 3500ms healthy read',
      [resp({ afterMs: 3_500 })],
      [3_500],
      { retryAttempts: 0 },
      { calls: 1, canceled: 0, offsetMs: 3_500, requestId: 'cal-1' },
    ],
    [
      'recovers one stalled header attempt at observed 202ms latency',
      [stall(), resp({ afterMs: 202, bodyDelayMs: 5 })],
      [2_500, 207],
      { withBudget: true },
      {
        calls: 2,
        canceled: 1,
        offsetMs: 2_707,
        requestId: 'cal-2',
        nextPollMs: 1_200,
        events: ['start:1', 'finalized:1', 'start:2'],
      },
    ],
    [
      'awaits async finalization and leaves budget for slow body',
      [stall(25), resp({ afterMs: 200, bodyDelayMs: 1_800 })],
      [2_500, 25, 2_000],
      {},
      { calls: 2, canceled: 1, offsetMs: 4_525, requestId: 'cal-2', events: ['start:1', 'finalized:1', 'start:2'] },
    ],
    [
      'allows fast transport retry plus single-stall recovery',
      [transportFail(50), stall(), resp({ afterMs: 200 })],
      [50, 2_500, 200],
      {},
      { calls: 3, canceled: 1, offsetMs: 2_750, requestId: 'cal-3' },
    ],
  ])('%s', async (_name, attempts, steps, opts, expected) => {
    const res = await runCalendar(attempts, steps, opts)
    if (Exit.isFailure(res.exit)) throw new Error(`expected success: ${Cause.pretty(res.exit.cause)}`)
    expect(res.exit.value.value.sessions[0]?.date).toBe('2026-11-06')
    expect(res.exit.value.evidence).toMatchObject({
      status: 200,
      requestId: expected.requestId,
      observedAt: new Date(calendarStartMs + expected.offsetMs).toISOString(),
    })
    expect(res.exit.value.evidence.contentHash).toMatch(/^[a-f0-9]{64}$/)
    expect(res.stats).toMatchObject({ calls: expected.calls, canceled: expected.canceled, maxInFlight: 1 })
    if (expected.nextPollMs !== undefined) expect(res.nextPollNotBeforeMs).toBe(calendarStartMs + expected.nextPollMs)
    if (expected.events !== undefined) expect(res.events).toEqual(expected.events)
  })

  type TimeoutRow = readonly [
    name: string,
    attempts: readonly AttemptSpec[],
    steps: readonly number[],
    opts: CalendarRunOpts,
    expected: {
      readonly calls: number
      readonly canceled: number
      readonly deadlineMs: number
      readonly releasedBodies?: number
      readonly bodyCanceled?: number
      readonly events?: readonly string[]
    },
  ]

  test.each<TimeoutRow>([
    [
      'exhausted stall caps at one stall retry (retryAttempts=3)',
      [stall(), stall()],
      [2_500, 2_500],
      { retryAttempts: 3 },
      { calls: 2, canceled: 2, deadlineMs: 5_000 },
    ],
    [
      'slow cancellation past retry reserve (2600ms) never retries',
      [stall(2_600), resp()],
      [2_500, 2_600],
      {},
      { calls: 1, canceled: 1, deadlineMs: 5_000 },
    ],
    [
      'slow cancellation at 5s deadline never retries even with outer timer lag',
      [stall(2_500), resp()],
      [2_500, 2_500],
      { outerJitterMs: 50 },
      { calls: 1, canceled: 1, deadlineMs: 5_000 },
    ],
    [
      'explicit zero-retry stalls once until 5s deadline',
      [stall()],
      [5_000],
      { retryAttempts: 0 },
      { calls: 1, canceled: 1, deadlineMs: 5_000 },
    ],
    [
      'short 4000ms deadline below attempt+reserve does not split',
      [stall()],
      [4_000],
      { operationTimeoutMs: 4_000 },
      { calls: 1, canceled: 1, deadlineMs: 4_000 },
    ],
    [
      'transient 503 closes discarded stream before retry and caps at retryAttempts=1',
      [resp({ status: 503, unclosedBody: true }), stall()],
      [5_000],
      { retryAttempts: 1 },
      {
        calls: 2,
        canceled: 1,
        releasedBodies: 1,
        events: ['start:1', 'released:1', 'start:2', 'finalized:2'],
        deadlineMs: 5_000,
      },
    ],
    [
      'slow 1000ms transport error leaves insufficient reserve to split retry',
      [transportFail(1_000), stall()],
      [1_000, 4_000],
      { retryAttempts: 2 },
      { calls: 2, canceled: 1, deadlineMs: 5_000 },
    ],
    [
      'body timeout after recovered header stall is never retried',
      [stall(), resp({ afterMs: 200, bodyStall: true })],
      [2_500, 200, 2_300],
      {},
      { calls: 2, canceled: 1, bodyCanceled: 1, deadlineMs: 5_000 },
    ],
  ])('timeout boundary: %s', async (_name, attempts, steps, opts, expected) => {
    const res = await runCalendar(attempts, steps, opts)
    if (Exit.isSuccess(res.exit)) throw new Error('expected timeout failure')
    expect(Option.getOrThrow(Cause.findErrorOption(res.exit.cause))).toMatchObject({
      operation: 'market-calendar',
      kind: BrokerReadErrorKind.Timeout,
      retryable: true,
      message: `Alpaca market-calendar exceeded its ${expected.deadlineMs}ms deadline`,
    })
    expect(res.stats).toMatchObject({
      calls: expected.calls,
      canceled: expected.canceled,
      maxInFlight: 1,
      ...(expected.releasedBodies === undefined ? {} : { releasedBodies: expected.releasedBodies }),
      ...(expected.bodyCanceled === undefined ? {} : { bodyCanceled: expected.bodyCanceled }),
    })
    if (expected.events !== undefined) expect(res.events).toEqual(expected.events)
  })

  type RejectRow = readonly [
    name: string,
    attempts: readonly AttemptSpec[],
    steps: readonly number[],
    kind: BrokerReadErrorKind,
    retryable: boolean,
    calls: number,
  ]

  test.each<RejectRow>([
    ['HTTP 429', [resp({ status: 429, body: err429 })], [], BrokerReadErrorKind.RateLimited, true, 1],
    [
      'HTTP 503 with Retry-After backoff',
      [resp({ status: 503, headers: { 'x-request-id': 'b', 'retry-after': '10' }, body: err503 })],
      [],
      BrokerReadErrorKind.Server,
      true,
      1,
    ],
    [
      'HTTP 503 with zero remaining quota',
      [resp({ status: 503, headers: { 'x-request-id': 'z', 'x-ratelimit-remaining': '0' }, body: err503 })],
      [],
      BrokerReadErrorKind.Server,
      true,
      1,
    ],
    [
      'HTTP 503 with depleted quota headroom (50/200)',
      [
        resp({
          status: 503,
          headers: { 'x-request-id': 'l', 'x-ratelimit-limit': '200', 'x-ratelimit-remaining': '50' },
          body: err503,
        }),
      ],
      [],
      BrokerReadErrorKind.Server,
      true,
      1,
    ],
    [
      'HTTP 429 on recovered 2nd attempt',
      [stall(), resp({ status: 429, body: err429 })],
      [2_500],
      BrokerReadErrorKind.RateLimited,
      true,
      2,
    ],
    ['HTTP 401 auth failure', [resp({ status: 401, body: err401 })], [], BrokerReadErrorKind.Authentication, false, 1],
    [
      'malformed calendar schema',
      [resp({ body: JSON.stringify([{ date: '2026-11-06', open: '9:30', close: '16:00' }]) })],
      [],
      BrokerReadErrorKind.InvalidResponse,
      false,
      1,
    ],
    [
      'missing required response header',
      [resp({ headers: {}, body: calendarBody })],
      [],
      BrokerReadErrorKind.InvalidResponse,
      false,
      1,
    ],
  ])('does not retry %s', async (_name, attempts, steps, kind, retryable, calls) => {
    const res = await runCalendar(attempts, steps)
    if (Exit.isSuccess(res.exit)) throw new Error('expected rejection failure')
    expect(Option.getOrThrow(Cause.findErrorOption(res.exit.cause))).toMatchObject({
      operation: 'market-calendar',
      kind,
      retryable,
    })
    expect(res.stats.calls).toBe(calls)
  })

  test.each([
    ['during first attempt', 1_000, undefined, 1],
    ['during async finalization', 2_510, 50, 1],
    ['during recovered retry', 2_600, undefined, 2],
  ] as const)('caller cancellation %s aborts without retrying', async (_label, interruptAtMs, finalizeMs, calls) => {
    const { client, stats } = makeScriptedClient([stall(finalizeMs), stall()])
    await run(
      Effect.gen(function* () {
        const broker = yield* make(connection)
        const pending = yield* broker.marketCalendar(calendarQuery).pipe(Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(interruptAtMs)
        const interrupting = yield* Fiber.interrupt(pending).pipe(Effect.forkChild({ startImmediately: true }))
        if (finalizeMs !== undefined) yield* TestClock.adjust(finalizeMs)
        yield* Fiber.join(interrupting)
        const exit = yield* Fiber.await(pending)
        expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
        yield* TestClock.adjust(30_000)
        expect(stats).toMatchObject({ calls, canceled: calls })
      }),
      client,
    )
  })

  test('keeps 2.5s stall recovery calendar-only (non-calendar 5s reads do not split)', async () => {
    const { client, stats } = makeScriptedClient([stall()])
    await run(
      Effect.gen(function* () {
        const broker = yield* make({ ...connection, operationTimeoutMs: 5_000, retryAttempts: 2 })
        const pending = yield* broker.accountConfiguration.pipe(
          Effect.exit,
          Effect.forkChild({ startImmediately: true }),
        )
        yield* TestClock.adjust(4_999)
        expect(stats).toMatchObject({ calls: 1, canceled: 0 })
        yield* TestClock.adjust(1)
        const exit = yield* Fiber.join(pending)
        if (Exit.isSuccess(exit)) throw new Error('expected 5s non-calendar timeout')
        expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toMatchObject({
          operation: 'account-configuration',
          kind: BrokerReadErrorKind.Timeout,
        })
        expect(stats).toMatchObject({ calls: 1, canceled: 1 })
      }),
      client,
    )
  })

  test('recovers inside discoverAutonomousCyclePass without cross-pass or stale boundary retention', async () => {
    const { client, stats } = makeScriptedClient([
      stall(),
      resp({ afterMs: 202 }),
      resp({ afterMs: 202 }),
      stall(),
      resp({ afterMs: 200 }),
      stall(),
      stall(),
    ])
    const executionPolicy = Result.getOrThrow(
      makeCycleExecutionPolicy({
        schemaVersion: 'bayn.autonomous-cycle-execution-policy.v3',
        strategyExecutionModelHash: '1'.repeat(64),
        warmupAfterOpenMs: 0,
        submissionCutoffBeforeCloseMs: 300_000,
      }),
    )
    const forbidden = () => Effect.die(new Error('unexpected side effect'))
    const store: CycleStoreShape = {
      read: forbidden,
      readAuthoritySlot: () => Effect.succeed(Option.none()),
      readDecisionDocument: forbidden,
      readOldestUnfinished: forbidden,
      activate: forbidden,
      bindDecision: forbidden,
      finish: forbidden,
      block: forbidden,
      acquire: (draft, observedAt) => Effect.succeed({ cycle: makeInitialCycle(draft, observedAt), created: true }),
    }
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(calendarStartMs)
        const broker = yield* make(connection)
        const passOne = Effect.gen(function* () {
          const discovered = yield* discoverAutonomousCyclePass({
            cycleBindingId: '2'.repeat(64),
            strategyName: 'jev',
            strategyProtocolHash: '3'.repeat(64),
            accountId: connection.expectedAccountId,
            authorityGenerationHash: '4'.repeat(64),
            executionPolicy,
            nextEntryWindowReadiness: () => Effect.succeed(Option.none()),
            buildDecision: forbidden,
            buildDecisionEvidence: forbidden,
          })
          const reused = yield* (yield* BrokerRead).marketCalendar({ start: '2026-11-06', end: '2026-12-06' })
          return { discovered, reused }
        }).pipe(
          withPassMarketCalendarRead,
          Effect.provideService(BrokerRead, broker),
          Effect.provideService(CycleStore, store),
        )
        const firstPending = yield* passOne.pipe(Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(2_702)
        const first = yield* Fiber.join(firstPending)
        expect(first.discovered.outcome).toBe('ACQUIRED')
        expect(first.reused.evidence.requestId).toBe('cal-2')

        const passTwo = Effect.flatMap(BrokerRead, (read) =>
          read.marketCalendar({ start: '2026-11-06', end: '2026-12-06' }),
        ).pipe(withPassMarketCalendarRead, Effect.provideService(BrokerRead, broker))
        const secondPending = yield* passTwo.pipe(Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(202)
        expect((yield* Fiber.join(secondPending)).evidence.requestId).toBe('cal-3')

        yield* TestClock.setTime(Date.parse('2026-11-06T21:00:00.000Z') - 1_000)
        const passRead = yield* makePassMarketCalendarRead(broker.marketCalendar)
        const crossPending = yield* passRead(calendarQuery).pipe(Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(2_700)
        expect((yield* Fiber.join(crossPending)).evidence.requestId).toBe('cal-5')
        const staleCheck = yield* passRead(calendarQuery).pipe(
          Effect.exit,
          Effect.forkChild({ startImmediately: true }),
        )
        yield* TestClock.adjust(5_000)
        const staleExit = yield* Fiber.join(staleCheck)
        if (Exit.isSuccess(staleExit)) throw new Error('exhausted refresh cannot serve stale calendar data')
        expect(Option.getOrThrow(Cause.findErrorOption(staleExit.cause))).toMatchObject({
          kind: BrokerReadErrorKind.Timeout,
        })
        expect(stats).toMatchObject({ calls: 7, canceled: 4 })
      }),
      client,
    )
  })

  test('real loopback cancels stalled headers and recovers in 200ms without parallel requests', async () => {
    await withLoopback(
      (_req, res, attempt) => {
        if (attempt === 1) return
        setTimeout(() => {
          if (res.writableEnded || res.destroyed) return
          res.writeHead(200, { 'content-type': 'application/json', 'x-request-id': `loopback-${attempt}` })
          res.end(calendarBody)
        }, 200)
      },
      async (port, state) => {
        const startedAt = performance.now()
        const result = await runLoopback(port, (client) =>
          make(connection).pipe(
            Effect.provideService(HttpClient.HttpClient, client),
            Effect.flatMap((broker) => broker.marketCalendar(calendarQuery)),
          ),
        )
        const elapsedMs = performance.now() - startedAt
        expect(result.value.sessions[0]?.date).toBe('2026-11-06')
        expect(result.evidence).toMatchObject({ requestId: 'loopback-2', status: 200 })
        expect(elapsedMs).toBeGreaterThanOrEqual(2_500)
        expect(elapsedMs).toBeLessThan(4_500)
        expect({
          requests: state.requests,
          maxConcurrent: state.maxConcurrent,
          closedBeforeHeaders: state.closedBeforeHeaders,
        }).toEqual({ requests: 2, maxConcurrent: 1, closedBeforeHeaders: 1 })
      },
    )
  }, 15_000)

  test('real loopback keeps healthy reads 1:1 and genuinely closes a discarded unfinished 503 response', async () => {
    let markAttempt1Closed = () => {}
    const attempt1Closed = new Promise<void>((resolve) => {
      markAttempt1Closed = resolve
    })
    await withLoopback(
      (_req, res, attempt) => {
        if (attempt === 1) {
          res.once('close', markAttempt1Closed)
          res.writeHead(503, { 'content-type': 'application/json', 'x-request-id': 'loopback-503' })
          res.write('{"partial":')
          return
        }
        res.writeHead(200, { 'content-type': 'application/json', 'x-request-id': `loopback-ok-${attempt}` })
        res.end(calendarBody)
      },
      async (port, state) => {
        await runLoopback(port, (client) =>
          Effect.gen(function* () {
            const broker = yield* make(connection).pipe(Effect.provideService(HttpClient.HttpClient, client))
            expect((yield* broker.marketCalendar(calendarQuery)).evidence.requestId).toBe('loopback-ok-2')
            // Must close on the server while the long-lived HTTP client scope is still open.
            yield* Effect.promise(() => attempt1Closed).pipe(Effect.timeout(500))
            expect(state.closedResponses).toBe(2)
            for (let i = 3; i <= 12; i++) {
              expect((yield* broker.marketCalendar(calendarQuery)).evidence.requestId).toBe(`loopback-ok-${i}`)
            }
          }),
        )
        expect({
          requests: state.requests,
          closedBeforeHeaders: state.closedBeforeHeaders,
          closedResponses: state.closedResponses,
        }).toEqual({ requests: 12, closedBeforeHeaders: 0, closedResponses: 12 })
      },
    )
  }, 15_000)

  const fakeDispatcher = (
    respond: () => Promise<{
      readonly statusCode: number
      readonly headers: Record<string, string>
      readonly body: string
    }>,
  ): Undici.Dispatcher =>
    ({
      request: async () => {
        const res = await respond()
        const raw = Buffer.from(res.body, 'utf8')
        return {
          statusCode: res.statusCode,
          headers: res.headers,
          body: Object.assign(Readable.from([raw]), {
            json: async () => JSON.parse(res.body) as unknown,
            text: async () => res.body,
            arrayBuffer: async () => raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength),
            dump: async () => {},
          }),
        }
      },
      close: async () => {},
      destroy: async () => {},
    }) as unknown as Undici.Dispatcher

  test('retryingRead fails over to isolated pool on non-timeout ECONNRESET transport reset', async () => {
    const usedPools: string[] = []
    let primaryCalls = 0
    let isolatedCalls = 0
    const primaryDispatcher = fakeDispatcher(async () => {
      primaryCalls += 1
      throw Object.assign(new Error('socket reset'), { code: 'ECONNRESET' })
    })
    const isolatedDispatcher = fakeDispatcher(async () => {
      isolatedCalls += 1
      return {
        statusCode: 200,
        headers: { 'x-request-id': 'isolated-econnreset-ok', 'content-type': 'application/json' },
        body: '{"fractional_trading":true,"no_shorting":false}',
      }
    })
    let created = 0
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const broker = yield* make({ ...connection, retryAttempts: 2 })
          const result = yield* broker.accountConfiguration
          expect(result.evidence.requestId).toBe('isolated-econnreset-ok')
          expect(created).toBe(2)
          expect(usedPools).toEqual(['primary', 'isolated'])
        }).pipe(
          Effect.provide(
            alpacaHttpLayer(
              { ...connection, retryAttempts: 2 },
              {
                create: () => {
                  created += 1
                  usedPools.push(created === 1 ? 'primary' : 'isolated')
                  return created === 1 ? primaryDispatcher : isolatedDispatcher
                },
                destroy: async () => {},
              },
            ),
          ),
          Effect.provide(Logger.layer([])),
        ),
      ),
    )
    expect(primaryCalls).toBe(1)
    expect(isolatedCalls).toBe(1)
  })

  test('alpacaHttpLayer recreates a poisoned isolated retry pool after it stalls or resets instead of pinning retries to a dead pool', async () => {
    let primaryCalls = 0
    let poisonedCalls = 0
    let freshCalls = 0
    const primaryDispatcher = fakeDispatcher(async () => {
      primaryCalls += 1
      throw Object.assign(new Error('primary reset'), { code: 'ECONNRESET' })
    })
    const poisonedIsolatedDispatcher = fakeDispatcher(async () => {
      poisonedCalls += 1
      throw Object.assign(new Error('isolated pool poisoned'), { code: 'ECONNRESET' })
    })
    const freshIsolatedDispatcher = fakeDispatcher(async () => {
      freshCalls += 1
      return {
        statusCode: 200,
        headers: { 'x-request-id': 'fresh-isolated-ok', 'content-type': 'application/json' },
        body: '{"fractional_trading":true,"no_shorting":false}',
      }
    })

    let created = 0
    let destroyed = 0
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const broker = yield* make({ ...connection, retryAttempts: 1 })
          // Read 1: primary fails with ECONNRESET -> isolated pool #1 fails with ECONNRESET (marking it poisoned!).
          const first = yield* broker.accountConfiguration.pipe(Effect.result)
          expect(Result.isFailure(first)).toBe(true)
          expect(created).toBe(2)
          // Read 2: primary fails with ECONNRESET -> must destroy poisoned isolated pool #1 and create fresh pool #2!
          const second = yield* broker.accountConfiguration
          expect(second.evidence.requestId).toBe('fresh-isolated-ok')
          expect(created).toBe(3)
          expect(destroyed).toBe(1)
        }).pipe(
          Effect.provide(
            alpacaHttpLayer(
              { ...connection, retryAttempts: 1 },
              {
                create: () => {
                  created += 1
                  if (created === 1) return primaryDispatcher
                  if (created === 2) return poisonedIsolatedDispatcher
                  return freshIsolatedDispatcher
                },
                destroy: async () => {
                  destroyed += 1
                },
              },
            ),
          ),
          Effect.provide(Logger.layer([])),
        ),
      ),
    )
    expect(destroyed).toBe(3)
    expect(primaryCalls).toBe(2)
    expect(poisonedCalls).toBe(1)
    expect(freshCalls).toBe(1)
  })

  test('alpacaHttpLayer acquires a replacement isolated pool immediately even when stale pool destroy hangs forever', async () => {
    const primaryDispatcher = fakeDispatcher(async () => {
      throw Object.assign(new Error('primary reset'), { code: 'ECONNRESET' })
    })
    const hungIsolatedDispatcher = fakeDispatcher(async () => {
      throw Object.assign(new Error('isolated pool stalled'), { code: 'ECONNRESET' })
    })
    const freshIsolatedDispatcher = fakeDispatcher(async () => ({
      statusCode: 200,
      headers: { 'x-request-id': 'replacement-past-hung-destroy', 'content-type': 'application/json' },
      body: '{"fractional_trading":true,"no_shorting":false}',
    }))

    let created = 0
    let hungDestroyCalls = 0
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const broker = yield* make({ ...connection, retryAttempts: 1 })
          const first = yield* broker.accountConfiguration.pipe(Effect.result)
          expect(Result.isFailure(first)).toBe(true)
          const second = yield* broker.accountConfiguration
          expect(second.evidence.requestId).toBe('replacement-past-hung-destroy')
          expect(created).toBe(3)
          expect(hungDestroyCalls).toBe(1)
        }).pipe(
          Effect.provide(
            alpacaHttpLayer(
              { ...connection, retryAttempts: 1 },
              {
                create: () => {
                  created += 1
                  if (created === 1) return primaryDispatcher
                  if (created === 2) return hungIsolatedDispatcher
                  return freshIsolatedDispatcher
                },
                destroy: async (dispatcher) => {
                  if (dispatcher === hungIsolatedDispatcher) {
                    hungDestroyCalls += 1
                    await new Promise<void>(() => {})
                  }
                },
              },
            ),
          ),
          Effect.provide(Logger.layer([])),
        ),
      ),
    )
  })

  test('alpacaHttpLayer disposes a stale isolated pool even when replacement acquisition fails', async () => {
    const primaryDispatcher = fakeDispatcher(async () => {
      throw Object.assign(new Error('primary reset'), { code: 'ECONNRESET' })
    })
    const poisonedIsolatedDispatcher = fakeDispatcher(async () => {
      throw Object.assign(new Error('isolated pool stalled'), { code: 'ECONNRESET' })
    })

    let created = 0
    let staleDestroyed = 0
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const broker = yield* make({ ...connection, retryAttempts: 1 })
          const first = yield* broker.accountConfiguration.pipe(Effect.result)
          expect(Result.isFailure(first)).toBe(true)
          const second = yield* broker.accountConfiguration.pipe(Effect.result)
          expect(Result.isFailure(second)).toBe(true)
          for (let i = 0; i < 5; i++) yield* Effect.yieldNow
          expect(staleDestroyed).toBe(1)
        }).pipe(
          Effect.provide(
            alpacaHttpLayer(
              { ...connection, retryAttempts: 1 },
              {
                create: () => {
                  created += 1
                  if (created === 1) return primaryDispatcher
                  if (created === 2) return poisonedIsolatedDispatcher
                  throw new Error('replacement pool creation failed')
                },
                destroy: async (dispatcher) => {
                  if (dispatcher === poisonedIsolatedDispatcher) staleDestroyed += 1
                },
              },
            ),
          ),
          Effect.provide(Logger.layer([])),
        ),
      ),
    )
    expect(staleDestroyed).toBe(1)
  })

  test('executeMarketCalendarHeaders retries a fast client TransportError(TimeoutError) when budget remains even below split threshold', async () => {
    let calls = 0
    const client = HttpClient.make((request) => {
      calls += 1
      if (calls === 1) {
        return Effect.sleep(200).pipe(
          Effect.andThen(
            Effect.fail(
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({
                  request,
                  cause: new Cause.TimeoutError('fast connect timeout'),
                }),
              }),
            ),
          ),
        )
      }
      return Effect.sleep(100).pipe(
        Effect.as(
          HttpClientResponse.fromWeb(
            request,
            new Response(calendarBody, {
              status: 200,
              headers: { 'content-type': 'application/json', 'x-request-id': 'calendar-after-fast-timeout' },
            }),
          ),
        ),
      )
    })
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(calendarStartMs)
        // operationTimeoutMs = 4_000 is below 2500 + 2000 split reserve, yet 3800ms of budget remains after 200ms!
        const broker = yield* make({ ...connection, operationTimeoutMs: 4_000, retryAttempts: 2 })
        const pending = yield* broker.marketCalendar(calendarQuery).pipe(Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(200)
        yield* TestClock.adjust(100)
        const result = yield* Fiber.join(pending)
        expect(calls).toBe(2)
        expect(result.evidence.requestId).toBe('calendar-after-fast-timeout')
      }),
      client,
    )
  })
})

describe('order-history 3-attempt header retry and isolated pool rotation', () => {
  const historyQuery = {
    status: OrderCollection.All,
    direction: SortDirection.Descending,
    limit: 500,
    until: '2026-12-28T20:00:08.192Z',
  } as const

  test('stalled attempt 2 poisons isolated pool #1 and rotates to fresh isolated pool #2 for attempt 3', async () => {
    const pools: string[] = []
    let created = 0
    const makeHangingDispatcher = (label: string) =>
      ({
        request: (opts: { readonly signal?: AbortSignal | null }, _body?: unknown) =>
          new Promise<never>((_resolve, reject) => {
            pools.push(label)
            opts.signal?.addEventListener('abort', () => reject(opts.signal?.reason ?? new Error('aborted')), {
              once: true,
            })
          }),
        close: async () => {},
        destroy: async () => {},
      }) as unknown as Undici.Dispatcher
    const primaryDispatcher = makeHangingDispatcher('primary')
    const isolatedOne = makeHangingDispatcher('isolated-1')
    const isolatedTwo = {
      request: async () => {
        pools.push('isolated-2')
        const body = '[]'
        const raw = Buffer.from(body, 'utf8')
        return {
          statusCode: 200,
          headers: { 'x-request-id': 'history-attempt-3', 'content-type': 'application/json' },
          body: Object.assign(Readable.from([raw]), {
            json: async () => JSON.parse(body) as unknown,
            text: async () => body,
            arrayBuffer: async () => raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength),
            dump: async () => {},
          }),
        }
      },
      close: async () => {},
      destroy: async () => {},
    } as unknown as Undici.Dispatcher
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const broker = yield* make(connection)
          const pending = yield* broker.orders(historyQuery).pipe(Effect.forkChild({ startImmediately: true }))
          yield* TestClock.adjust(5_000)
          yield* TestClock.adjust(8_000)
          const result = yield* Fiber.join(pending)
          expect(result.evidence.requestId).toBe('history-attempt-3')
          expect(pools).toEqual(['primary', 'isolated-1', 'isolated-2'])
          expect(created).toBe(3)
        }).pipe(
          Effect.provide(
            alpacaHttpLayer(connection, {
              create: () => {
                created += 1
                if (created === 1) return primaryDispatcher
                if (created === 2) return isolatedOne
                return isolatedTwo
              },
              destroy: async () => {},
            }),
          ),
          Effect.provide(TestClock.layer()),
          Effect.provide(Logger.layer([])),
        ),
      ),
    )
  })

  test('slow 7.5s attempt 2 succeeds without firing attempt 3', async () => {
    const { client, stats } = makeScriptedClient([
      stall(),
      resp({ afterMs: 7_500, body: '[]' }),
      resp({ afterMs: 50, body: '[]' }),
    ])
    await run(
      Effect.gen(function* () {
        const broker = yield* make(connection)
        const pending = yield* broker.orders(historyQuery).pipe(Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(5_000)
        yield* TestClock.adjust(7_500)
        const result = yield* Fiber.join(pending)
        expect(result.evidence.requestId).toBe('cal-2')
        expect(stats.calls).toBe(2)
        expect(stats.canceled).toBe(1)
      }),
      client,
    )
  })

  test('slow 9.5s attempt 3 succeeds within 23s header budget leaving room for body decode', async () => {
    const { client, stats } = makeScriptedClient([
      stall(),
      stall(),
      resp({ afterMs: 9_500, bodyDelayMs: 1_000, body: '[]' }),
    ])
    await run(
      Effect.gen(function* () {
        const broker = yield* make(connection)
        const pending = yield* broker.orders(historyQuery).pipe(Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(5_000)
        yield* TestClock.adjust(8_000)
        yield* TestClock.adjust(9_500)
        yield* TestClock.adjust(1_000)
        const result = yield* Fiber.join(pending)
        expect(result.evidence.requestId).toBe('cal-3')
        expect(stats.calls).toBe(3)
        expect(stats.canceled).toBe(2)
      }),
      client,
    )
  })

  test('exhausted 3 stalls fail at 23s with Transport and 3 canceled attempts', async () => {
    const { client, stats } = makeScriptedClient([stall()])
    await run(
      Effect.gen(function* () {
        const broker = yield* make(connection)
        const pending = yield* broker
          .orders(historyQuery)
          .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(5_000)
        expect(stats.calls).toBe(2)
        yield* TestClock.adjust(7_999)
        expect(stats.calls).toBe(2)
        yield* TestClock.adjust(1)
        expect(stats.calls).toBe(3)
        yield* TestClock.adjust(9_999)
        expect(stats.canceled).toBe(2)
        yield* TestClock.adjust(1)
        const error = yield* Fiber.join(pending)
        expect(error.kind).toBe(BrokerReadErrorKind.Transport)
        expect(stats).toMatchObject({ calls: 3, canceled: 3, inFlight: 0 })
      }),
      client,
    )
  })

  test('fast 503 on attempt 1 plus 5s primary stall on attempt 2 still allows isolated attempt 3 within 23s header budget', async () => {
    const { client, stats } = makeScriptedClient([
      resp({ afterMs: 100, status: 503, body: err503 }),
      stall(),
      resp({ afterMs: 9_500, body: '[]' }),
    ])
    await run(
      Effect.gen(function* () {
        const broker = yield* make(connection)
        const pending = yield* broker.orders(historyQuery).pipe(Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(100)
        expect(stats.calls).toBe(2)
        yield* TestClock.adjust(5_000)
        expect(stats.calls).toBe(3)
        yield* TestClock.adjust(9_500)
        const result = yield* Fiber.join(pending)
        expect(result.evidence.requestId).toBe('cal-3')
        expect(stats.calls).toBe(3)
        expect(stats.canceled).toBe(1)
      }),
      client,
    )
  })
})
