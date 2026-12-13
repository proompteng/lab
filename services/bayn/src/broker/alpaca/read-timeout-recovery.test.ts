import { describe, expect, test } from 'bun:test'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import { NodeHttpClient } from '@effect/platform-node'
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
import { make } from './http'
import { BrokerRead } from './model'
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

const calendarOkResponse = (
  request: HttpClientRequest.HttpClientRequest,
  requestId: string,
  extraHeaders: Record<string, string> = {},
) =>
  HttpClientResponse.fromWeb(
    request,
    new Response(calendarBody, {
      status: 200,
      headers: { 'content-type': 'application/json', 'x-request-id': requestId, ...extraHeaders },
    }),
  )

const withLoopbackServer = async <A>(
  handler: (req: IncomingMessage, res: ServerResponse, attempt: number) => void,
  use: (
    port: number,
    state: {
      readonly requests: () => number
      readonly maxConcurrent: () => number
      readonly closedBeforeHeaders: () => number
      readonly closedResponses: () => number
    },
  ) => Promise<A>,
): Promise<A> => {
  let requests = 0
  let active = 0
  let maxConcurrent = 0
  let closedBeforeHeaders = 0
  let closedResponses = 0
  const sockets = new Set<Socket>()
  const server = createServer((req, res) => {
    requests++
    active++
    maxConcurrent = Math.max(maxConcurrent, active)
    const attempt = requests
    let done = false
    const release = () => {
      if (done) return
      done = true
      active--
      closedResponses++
      if (!res.headersSent) closedBeforeHeaders++
    }
    res.once('finish', release)
    res.once('close', release)
    req.once('close', release)
    handler(req, res, attempt)
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('loopback server address unavailable')
  try {
    return await use(address.port, {
      requests: () => requests,
      maxConcurrent: () => maxConcurrent,
      closedBeforeHeaders: () => closedBeforeHeaders,
      closedResponses: () => closedResponses,
    })
  } finally {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

const runLoopback = <A, E>(port: number, use: (client: HttpClient.HttpClient) => Effect.Effect<A, E>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const base = yield* HttpClient.HttpClient
        const client = HttpClient.mapRequest(base, (request) => {
          const target = new URL(request.url)
          return HttpClientRequest.setUrl(request, `http://127.0.0.1:${port}${target.pathname}${target.search}`)
        })
        return yield* use(client)
      }).pipe(Effect.provide(NodeHttpClient.layerNodeHttp), Effect.provide(Logger.layer([]))),
    ),
  )

describe('market-calendar single-stall header recovery', () => {
  test.each([200, 202, 206])(
    'cancels and finalizes one stalled header attempt before recovering in %dms within the 5s budget',
    async (recoveryHeaderMs) => {
      let calls = 0
      let canceled = 0
      let inFlight = 0
      let maxInFlight = 0
      await run(
        Effect.gen(function* () {
          yield* TestClock.setTime(calendarStartMs)
          const entered = yield* Deferred.make<void>()
          const budget = yield* makeBrokerObservationBudget
          yield* budget.beginCapture
          const client = HttpClient.make((request) => {
            calls++
            inFlight++
            maxInFlight = Math.max(maxInFlight, inFlight)
            if (calls === 1) {
              return Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.ensuring(
                  Effect.sync(() => {
                    inFlight--
                    canceled++
                  }),
                ),
              )
            }
            expect(canceled).toBe(1)
            expect(inFlight).toBe(1)
            return Effect.sleep(recoveryHeaderMs).pipe(
              Effect.map(() => {
                inFlight--
                const response = calendarOkResponse(request, `calendar-recovery-${recoveryHeaderMs}`)
                return Object.defineProperty(response, 'json', {
                  value: Effect.sleep(5).pipe(Effect.as(JSON.parse(calendarBody))),
                })
              }),
            )
          })
          const broker = yield* make(connection).pipe(
            Effect.provideService(HttpClient.HttpClient, budget.decorate(client)),
          )
          const pending = yield* broker.marketCalendar(calendarQuery).pipe(Effect.forkChild({ startImmediately: true }))
          yield* Deferred.await(entered)
          yield* TestClock.adjust(2_499)
          expect(calls).toBe(1)
          expect(canceled).toBe(0)
          yield* TestClock.adjust(1)
          expect(calls).toBe(2)
          expect(canceled).toBe(1)
          yield* TestClock.adjust(recoveryHeaderMs + 5)
          const result = yield* Fiber.join(pending)
          expect(result.value.sessions).toHaveLength(1)
          expect(result.value.sessions[0]?.date).toBe('2026-11-06')
          expect(result.evidence).toMatchObject({
            status: 200,
            requestId: `calendar-recovery-${recoveryHeaderMs}`,
            observedAt: new Date(calendarStartMs + 2_500 + recoveryHeaderMs + 5).toISOString(),
          })
          expect(result.evidence.contentHash).toMatch(/^[a-f0-9]{64}$/)
          expect(maxInFlight).toBe(1)
          expect(yield* budget.nextPollNotBeforeMs).toBe(calendarStartMs + 1_200)
        }),
        HttpClient.make(() => Effect.die('test must provide its own client')),
      )
    },
  )

  test('awaits asynchronous finalization and leaves time for a slow recovered body inside 5s', async () => {
    const events: string[] = []
    const client = HttpClient.make((request) => {
      const attempt = events.filter((event) => event.startsWith('start:')).length + 1
      events.push(`start:${attempt}`)
      if (attempt === 1) {
        return Effect.never.pipe(
          Effect.ensuring(
            Effect.sleep(25).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  events.push('finalized:1')
                }),
              ),
            ),
          ),
        )
      }
      return Effect.sleep(200).pipe(
        Effect.map(() =>
          Object.defineProperty(calendarOkResponse(request, 'after-async-finalize'), 'json', {
            value: Effect.sleep(1_800).pipe(Effect.as(JSON.parse(calendarBody))),
          }),
        ),
      )
    })
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(calendarStartMs)
        const broker = yield* make(connection)
        const pending = yield* broker.marketCalendar(calendarQuery).pipe(Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(2_500)
        expect(events).toEqual(['start:1'])
        yield* TestClock.adjust(25)
        expect(events).toEqual(['start:1', 'finalized:1', 'start:2'])
        yield* TestClock.adjust(2_000)
        const result = yield* Fiber.join(pending)
        expect(result.evidence).toMatchObject({
          requestId: 'after-async-finalize',
          observedAt: new Date(calendarStartMs + 4_525).toISOString(),
        })
      }),
      client,
    )
  })

  test.each([
    { finalizeMs: 2_500, outerTimerJitterMs: 0 },
    { finalizeMs: 2_600, outerTimerJitterMs: 0 },
    { finalizeMs: 2_500, outerTimerJitterMs: 50 },
    { finalizeMs: 2_600, outerTimerJitterMs: 50 },
  ])(
    'does not start a retry when slow cancellation ($finalizeMs ms, outerJitter=$outerTimerJitterMs ms) exhausts the whole read deadline',
    async ({ finalizeMs, outerTimerJitterMs }) => {
      let calls = 0
      let finalized = 0
      const client = HttpClient.make((request) => {
        calls++
        if (calls === 1) {
          return Effect.never.pipe(
            Effect.ensuring(
              Effect.sleep(finalizeMs).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    finalized++
                  }),
                ),
              ),
            ),
          )
        }
        return Effect.succeed(calendarOkResponse(request, 'must-not-start'))
      })
      await run(
        Effect.gen(function* () {
          const baseClock = yield* Clock.Clock
          const clock: Clock.Clock =
            outerTimerJitterMs === 0
              ? baseClock
              : {
                  currentTimeMillisUnsafe: () => baseClock.currentTimeMillisUnsafe(),
                  currentTimeMillis: baseClock.currentTimeMillis,
                  currentTimeNanosUnsafe: () => baseClock.currentTimeNanosUnsafe(),
                  currentTimeNanos: baseClock.currentTimeNanos,
                  monotonicTimeNanosUnsafe: () => baseClock.monotonicTimeNanosUnsafe(),
                  monotonicTimeNanos: baseClock.monotonicTimeNanos,
                  sleep: (duration) =>
                    baseClock.sleep(
                      Duration.toMillis(duration) >= 5_000
                        ? Duration.sum(duration, Duration.millis(outerTimerJitterMs))
                        : duration,
                    ),
                }
          const broker = yield* make(connection)
          const pending = yield* broker
            .marketCalendar(calendarQuery)
            .pipe(Effect.provideService(Clock.Clock, clock), Effect.exit, Effect.forkChild({ startImmediately: true }))
          yield* TestClock.adjust(2_500)
          expect(calls).toBe(1)
          expect(finalized).toBe(0)
          yield* TestClock.adjust(finalizeMs)
          const exit = yield* Fiber.join(pending)
          if (Exit.isSuccess(exit)) throw new Error('expired calendar read cannot succeed after slow cancellation')
          expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toMatchObject({
            operation: 'market-calendar',
            kind: BrokerReadErrorKind.Timeout,
            retryable: true,
            message: 'Alpaca market-calendar exceeded its 5000ms deadline',
          })
          expect(finalized).toBe(1)
          expect(calls).toBe(1)
        }),
        client,
      )
    },
  )

  test.each([1, 2, 3])(
    'exhausted stall recovers at most one stalled header attempt with retryAttempts=%d and times out cleanly at 5s',
    async (retryAttempts) => {
      let calls = 0
      let canceled = 0
      let inFlight = 0
      let maxInFlight = 0
      const client = HttpClient.make(() => {
        calls++
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        return Effect.never.pipe(
          Effect.ensuring(
            Effect.sync(() => {
              inFlight--
              canceled++
            }),
          ),
        )
      })
      await run(
        Effect.gen(function* () {
          const broker = yield* make({ ...connection, retryAttempts })
          const pending = yield* broker
            .marketCalendar(calendarQuery)
            .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
          yield* TestClock.adjust(2_499)
          expect(calls).toBe(1)
          expect(canceled).toBe(0)
          yield* TestClock.adjust(1)
          expect(calls).toBe(2)
          expect(canceled).toBe(1)
          yield* TestClock.adjust(2_499)
          expect(calls).toBe(2)
          expect(canceled).toBe(1)
          yield* TestClock.adjust(1)
          const exit = yield* Fiber.join(pending)
          if (Exit.isSuccess(exit)) throw new Error('exhausted calendar stall cannot succeed')
          expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toMatchObject({
            operation: 'market-calendar',
            kind: BrokerReadErrorKind.Timeout,
            retryable: true,
            message: 'Alpaca market-calendar exceeded its 5000ms deadline',
          })
          expect(calls).toBe(2)
          expect(canceled).toBe(2)
          expect(maxInFlight).toBe(1)
        }),
        client,
      )
    },
  )

  test('preserves explicit zero-retry semantics for both stalled and slow healthy calendar reads', async () => {
    let stalledCalls = 0
    let stalledCanceled = 0
    const stalledClient = HttpClient.make(() => {
      stalledCalls++
      return Effect.never.pipe(Effect.ensuring(Effect.sync(() => stalledCanceled++)))
    })
    await run(
      Effect.gen(function* () {
        const broker = yield* make({ ...connection, retryAttempts: 0 })
        const pending = yield* broker
          .marketCalendar(calendarQuery)
          .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(4_999)
        expect(stalledCalls).toBe(1)
        expect(stalledCanceled).toBe(0)
        yield* TestClock.adjust(1)
        const exit = yield* Fiber.join(pending)
        if (Exit.isSuccess(exit)) throw new Error('zero-retry stalled calendar read cannot succeed')
        expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toMatchObject({
          operation: 'market-calendar',
          kind: BrokerReadErrorKind.Timeout,
          message: 'Alpaca market-calendar exceeded its 5000ms deadline',
        })
        expect(stalledCalls).toBe(1)
        expect(stalledCanceled).toBe(1)
      }),
      stalledClient,
    )

    let slowCalls = 0
    const slowHealthyClient = HttpClient.make((request) => {
      slowCalls++
      return Effect.sleep(3_500).pipe(Effect.as(calendarOkResponse(request, 'slow-zero-retry')))
    })
    await run(
      Effect.gen(function* () {
        const broker = yield* make({ ...connection, retryAttempts: 0 })
        const pending = yield* broker.marketCalendar(calendarQuery).pipe(Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(3_500)
        const result = yield* Fiber.join(pending)
        expect(result.evidence.requestId).toBe('slow-zero-retry')
        expect(slowCalls).toBe(1)
      }),
      slowHealthyClient,
    )
  })

  test.each([50, 1_000, 4_000])(
    'preserves short-deadline semantics without splitting a %dms calendar budget',
    async (operationTimeoutMs) => {
      let calls = 0
      let canceled = 0
      const client = HttpClient.make(() => {
        calls++
        return Effect.never.pipe(Effect.ensuring(Effect.sync(() => canceled++)))
      })
      await run(
        Effect.gen(function* () {
          const broker = yield* make({ ...connection, operationTimeoutMs, retryAttempts: 2 })
          const pending = yield* broker
            .marketCalendar(calendarQuery)
            .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
          yield* TestClock.adjust(operationTimeoutMs - 1)
          expect(calls).toBe(1)
          expect(canceled).toBe(0)
          yield* TestClock.adjust(1)
          const exit = yield* Fiber.join(pending)
          if (Exit.isSuccess(exit)) throw new Error('short-deadline stalled calendar read cannot succeed')
          expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toMatchObject({
            operation: 'market-calendar',
            kind: BrokerReadErrorKind.Timeout,
            message: `Alpaca market-calendar exceeded its ${operationTimeoutMs}ms deadline`,
          })
          expect(calls).toBe(1)
          expect(canceled).toBe(1)
        }),
        client,
      )
    },
  )

  test('caps combined fast transient retries and stall recovery to connection.retryAttempts and releases discarded 503 streams', async () => {
    for (const firstFailure of ['transport', '503'] as const) {
      let calls = 0
      let canceled = 0
      let releasedBody = 0
      const client = HttpClient.make((request) => {
        calls++
        if (calls === 1) {
          return firstFailure === 'transport'
            ? Effect.fail(
                new HttpClientError.HttpClientError({
                  reason: new HttpClientError.TransportError({ request, description: 'reset by peer' }),
                }),
              )
            : Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  new Response(
                    new ReadableStream({
                      cancel() {
                        releasedBody++
                      },
                    }),
                    { status: 503, headers: { 'x-request-id': 'transient-503' } },
                  ),
                ),
              )
        }
        if (firstFailure === '503') expect(releasedBody).toBe(1)
        return Effect.never.pipe(Effect.ensuring(Effect.sync(() => canceled++)))
      })
      await run(
        Effect.gen(function* () {
          const broker = yield* make({ ...connection, retryAttempts: 1 })
          const pending = yield* broker
            .marketCalendar(calendarQuery)
            .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
          yield* TestClock.adjust(4_999)
          expect(calls).toBe(2)
          expect(canceled).toBe(0)
          yield* TestClock.adjust(1)
          const exit = yield* Fiber.join(pending)
          if (Exit.isSuccess(exit)) throw new Error('retry-capped calendar read cannot succeed')
          expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toMatchObject({
            operation: 'market-calendar',
            kind: BrokerReadErrorKind.Timeout,
          })
          expect(calls).toBe(2)
          expect(canceled).toBe(1)
          if (firstFailure === '503') expect(releasedBody).toBe(1)
        }),
        client,
      )
    }

    // With retryAttempts=2, one fast transport failure plus one stalled header attempt still fits within the 5s budget.
    let fastPlusStallCalls = 0
    let fastPlusStallCanceled = 0
    const fastPlusStallClient = HttpClient.make((request) => {
      fastPlusStallCalls++
      if (fastPlusStallCalls === 1) {
        return Effect.sleep(50).pipe(
          Effect.andThen(
            Effect.fail(
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({ request, description: 'reset by peer' }),
              }),
            ),
          ),
        )
      }
      if (fastPlusStallCalls === 2)
        return Effect.never.pipe(Effect.ensuring(Effect.sync(() => fastPlusStallCanceled++)))
      return Effect.sleep(200).pipe(Effect.as(calendarOkResponse(request, 'third-attempt-ok')))
    })
    await run(
      Effect.gen(function* () {
        const broker = yield* make({ ...connection, retryAttempts: 2 })
        const pending = yield* broker.marketCalendar(calendarQuery).pipe(Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(2_750)
        const result = yield* Fiber.join(pending)
        expect(result.evidence.requestId).toBe('third-attempt-ok')
        expect(fastPlusStallCalls).toBe(3)
        expect(fastPlusStallCanceled).toBe(1)
      }),
      fastPlusStallClient,
    )

    // When an earlier slow failure leaves too little reserve (< 4500ms total), do not split the remaining attempt.
    let slowThenStallCalls = 0
    let slowThenStallCanceled = 0
    const slowThenStallClient = HttpClient.make((request) => {
      slowThenStallCalls++
      if (slowThenStallCalls === 1) {
        return Effect.sleep(1_000).pipe(
          Effect.andThen(
            Effect.fail(
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({ request, description: 'late reset' }),
              }),
            ),
          ),
        )
      }
      return Effect.never.pipe(Effect.ensuring(Effect.sync(() => slowThenStallCanceled++)))
    })
    await run(
      Effect.gen(function* () {
        const broker = yield* make({ ...connection, retryAttempts: 2 })
        const pending = yield* broker
          .marketCalendar(calendarQuery)
          .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(4_999)
        expect(slowThenStallCalls).toBe(2)
        expect(slowThenStallCanceled).toBe(0)
        yield* TestClock.adjust(1)
        const exit = yield* Fiber.join(pending)
        if (Exit.isSuccess(exit)) throw new Error('low-reserve calendar stall cannot succeed')
        expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toMatchObject({
          kind: BrokerReadErrorKind.Timeout,
        })
        expect(slowThenStallCalls).toBe(2)
        expect(slowThenStallCanceled).toBe(1)
      }),
      slowThenStallClient,
    )
  })

  test.each([
    {
      name: 'HTTP 429 quota response',
      status: 429,
      headers: { 'x-request-id': 'quota-429' },
      body: '{"code":42910000,"message":"rate limit exceeded"}',
      kind: BrokerReadErrorKind.RateLimited,
      retryable: true,
    },
    {
      name: 'HTTP 429 with Retry-After',
      status: 429,
      headers: { 'x-request-id': 'quota-429-ra', 'retry-after': '1' },
      body: '{"code":42910000,"message":"rate limit exceeded"}',
      kind: BrokerReadErrorKind.RateLimited,
      retryable: true,
    },
    {
      name: 'HTTP 503 with Retry-After backoff',
      status: 503,
      headers: { 'x-request-id': 'backoff-503', 'retry-after': '10' },
      body: '{"code":50310000,"message":"backoff"}',
      kind: BrokerReadErrorKind.Server,
      retryable: true,
    },
    {
      name: 'HTTP 503 with zero remaining quota',
      status: 503,
      headers: { 'x-request-id': 'zero-quota-503', 'x-ratelimit-remaining': '0' },
      body: '{"code":50310000,"message":"quota exhausted"}',
      kind: BrokerReadErrorKind.Server,
      retryable: true,
    },
    {
      name: 'HTTP 503 with depleted quota headroom',
      status: 503,
      headers: { 'x-request-id': 'low-quota-503', 'x-ratelimit-limit': '200', 'x-ratelimit-remaining': '50' },
      body: '{"code":50310000,"message":"quota depleted"}',
      kind: BrokerReadErrorKind.Server,
      retryable: true,
    },
    {
      name: 'HTTP 401 authentication failure',
      status: 401,
      headers: { 'x-request-id': 'auth-401' },
      body: '{"code":40110000,"message":"denied"}',
      kind: BrokerReadErrorKind.Authentication,
      retryable: false,
    },
    {
      name: 'malformed JSON body',
      status: 200,
      headers: { 'x-request-id': 'bad-json' },
      body: 'not-json',
      kind: BrokerReadErrorKind.InvalidResponse,
      retryable: false,
    },
    {
      name: 'malformed calendar schema',
      status: 200,
      headers: { 'x-request-id': 'bad-schema' },
      body: JSON.stringify([{ date: '2026-11-06', open: '9:30', close: '16:00' }]),
      kind: BrokerReadErrorKind.InvalidResponse,
      retryable: false,
    },
    {
      name: 'missing required response header',
      status: 200,
      headers: {},
      body: calendarBody,
      kind: BrokerReadErrorKind.InvalidResponse,
      retryable: false,
    },
  ])('does not retry $name on market-calendar', async ({ status, headers, body, kind, retryable }) => {
    let calls = 0
    const client = HttpClient.make((request) => {
      calls++
      return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body, { status, headers })))
    })
    await run(
      Effect.gen(function* () {
        const broker = yield* make(connection)
        const exit = yield* broker.marketCalendar(calendarQuery).pipe(Effect.exit)
        if (Exit.isSuccess(exit)) throw new Error('rejected calendar read succeeded')
        expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toMatchObject({
          operation: 'market-calendar',
          kind,
          retryable,
        })
        expect(calls).toBe(1)
      }),
      client,
    )
  })

  test('does not retry a 429 returned by the recovered second attempt', async () => {
    let calls = 0
    let canceled = 0
    const client = HttpClient.make((request) => {
      calls++
      if (calls === 1) return Effect.never.pipe(Effect.ensuring(Effect.sync(() => canceled++)))
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response('{"code":42910000,"message":"rate limit exceeded"}', {
            status: 429,
            headers: { 'x-request-id': 'second-429' },
          }),
        ),
      )
    })
    await run(
      Effect.gen(function* () {
        const broker = yield* make(connection)
        const pending = yield* broker
          .marketCalendar(calendarQuery)
          .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(2_500)
        const exit = yield* Fiber.join(pending)
        if (Exit.isSuccess(exit)) throw new Error('429 calendar response cannot succeed')
        expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toMatchObject({
          operation: 'market-calendar',
          kind: BrokerReadErrorKind.RateLimited,
          status: 429,
        })
        expect(calls).toBe(2)
        expect(canceled).toBe(1)
      }),
      client,
    )
  })

  test.each([false, true])('does not retry after body timeout (priorHeaderStall=%s)', async (priorHeaderStall) => {
    let calls = 0
    let headerCanceled = 0
    let bodyCanceled = 0
    const client = HttpClient.make((request) => {
      calls++
      if (priorHeaderStall && calls === 1) {
        return Effect.never.pipe(Effect.ensuring(Effect.sync(() => headerCanceled++)))
      }
      return Effect.sleep(200).pipe(
        Effect.map(() =>
          Object.defineProperty(calendarOkResponse(request, 'stalled-body'), 'json', {
            value: Effect.never.pipe(Effect.ensuring(Effect.sync(() => bodyCanceled++))),
          }),
        ),
      )
    })
    await run(
      Effect.gen(function* () {
        const broker = yield* make(connection)
        const pending = yield* broker
          .marketCalendar(calendarQuery)
          .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(4_999)
        expect(bodyCanceled).toBe(0)
        yield* TestClock.adjust(1)
        const exit = yield* Fiber.join(pending)
        if (Exit.isSuccess(exit)) throw new Error('body-timed-out calendar read cannot succeed')
        expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toMatchObject({
          operation: 'market-calendar',
          kind: BrokerReadErrorKind.Timeout,
          message: 'Alpaca market-calendar exceeded its 5000ms deadline',
        })
        expect(calls).toBe(priorHeaderStall ? 2 : 1)
        expect(headerCanceled).toBe(priorHeaderStall ? 1 : 0)
        expect(bodyCanceled).toBe(1)
      }),
      client,
    )
  })

  test.each([
    { label: 'during first attempt', interruptAtMs: 1_000, finalizeMs: 0, expectedCalls: 1 },
    { label: 'during async finalization', interruptAtMs: 2_510, finalizeMs: 50, expectedCalls: 1 },
    { label: 'during recovered retry', interruptAtMs: 2_600, finalizeMs: 0, expectedCalls: 2 },
  ])(
    'caller cancellation $label aborts cleanly without retrying',
    async ({ interruptAtMs, finalizeMs, expectedCalls }) => {
      let calls = 0
      let canceled = 0
      const client = HttpClient.make(() => {
        calls++
        const attempt = calls
        return Effect.never.pipe(
          Effect.ensuring(
            (attempt === 1 && finalizeMs > 0 ? Effect.sleep(finalizeMs) : Effect.void).pipe(
              Effect.andThen(Effect.sync(() => canceled++)),
            ),
          ),
        )
      })
      await run(
        Effect.gen(function* () {
          const broker = yield* make(connection)
          const pending = yield* broker.marketCalendar(calendarQuery).pipe(Effect.forkChild({ startImmediately: true }))
          yield* TestClock.adjust(interruptAtMs)
          const interrupting = yield* Fiber.interrupt(pending).pipe(Effect.forkChild({ startImmediately: true }))
          if (finalizeMs > 0) yield* TestClock.adjust(finalizeMs)
          yield* Fiber.join(interrupting)
          const exit = yield* Fiber.await(pending)
          expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
          yield* TestClock.adjust(30_000)
          expect(calls).toBe(expectedCalls)
          expect(canceled).toBe(expectedCalls)
        }),
        client,
      )
    },
  )

  test.each([50, 200, 2_499])(
    'healthy %dms calendar reads execute once with zero retry amplification',
    async (headerLatencyMs) => {
      let calls = 0
      let canceled = 0
      const client = HttpClient.make((request) => {
        calls++
        return Effect.sleep(headerLatencyMs).pipe(
          Effect.as(calendarOkResponse(request, `healthy-${headerLatencyMs}`)),
          Effect.onInterrupt(() => Effect.sync(() => canceled++)),
        )
      })
      await run(
        Effect.gen(function* () {
          const broker = yield* make(connection)
          const pending = yield* broker.marketCalendar(calendarQuery).pipe(Effect.forkChild({ startImmediately: true }))
          yield* TestClock.adjust(headerLatencyMs)
          const result = yield* Fiber.join(pending)
          expect(result.evidence.requestId).toBe(`healthy-${headerLatencyMs}`)
          expect(calls).toBe(1)
          expect(canceled).toBe(0)
        }),
        client,
      )
    },
  )

  test('recovers calendar discovery inside discoverAutonomousCyclePass without stale or cross-pass caching', async () => {
    let calls = 0
    let canceled = 0
    const client = HttpClient.make((request) => {
      calls++
      if (calls === 1) return Effect.never.pipe(Effect.ensuring(Effect.sync(() => canceled++)))
      return Effect.sleep(202).pipe(Effect.as(calendarOkResponse(request, `pass-calendar-${calls}`)))
    })
    const executionPolicy = Result.getOrThrow(
      makeCycleExecutionPolicy({
        schemaVersion: 'bayn.autonomous-cycle-execution-policy.v3',
        strategyExecutionModelHash: '1'.repeat(64),
        warmupAfterOpenMs: 0,
        submissionCutoffBeforeCloseMs: 300_000,
      }),
    )
    const forbidden = () => Effect.die(new Error('unexpected store or decision side effect'))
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
          // Same pass shares the fresh recovered observation for downstream decision preparation.
          const reused = yield* (yield* BrokerRead).marketCalendar({ start: '2026-11-06', end: '2026-12-06' })
          return { discovered, reused }
        }).pipe(
          withPassMarketCalendarRead,
          Effect.provideService(BrokerRead, broker),
          Effect.provideService(CycleStore, store),
        )
        const pendingPassOne = yield* passOne.pipe(Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(2_702)
        const first = yield* Fiber.join(pendingPassOne)
        expect(first.discovered.outcome).toBe('ACQUIRED')
        expect(first.reused.evidence.requestId).toBe('pass-calendar-2')
        expect(calls).toBe(2)
        expect(canceled).toBe(1)

        // A new pass never reuses the prior pass cache.
        const passTwo = Effect.flatMap(BrokerRead, (read) =>
          read.marketCalendar({ start: '2026-11-06', end: '2026-12-06' }),
        ).pipe(withPassMarketCalendarRead, Effect.provideService(BrokerRead, broker))
        const pendingPassTwo = yield* passTwo.pipe(Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(202)
        const second = yield* Fiber.join(pendingPassTwo)
        expect(second.evidence.requestId).toBe('pass-calendar-3')
        expect(calls).toBe(3)
      }),
      client,
    )
  })

  test('does not retain a boundary-crossing stall recovery or serve stale data after exhausted stall', async () => {
    const closeBoundaryMs = Date.parse('2026-11-06T21:00:00.000Z')
    let calls = 0
    const client = HttpClient.make((request) => {
      calls++
      if (calls === 1) return Effect.never
      if (calls === 2) return Effect.sleep(200).pipe(Effect.as(calendarOkResponse(request, 'crossed-boundary')))
      return Effect.never
    })
    await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(closeBoundaryMs - 1_000)
        const broker = yield* make(connection)
        const read = yield* makePassMarketCalendarRead(broker.marketCalendar)
        const firstPending = yield* read(calendarQuery).pipe(Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(2_700)
        const first = yield* Fiber.join(firstPending)
        expect(first.evidence.requestId).toBe('crossed-boundary')
        expect(calls).toBe(2)

        // Because recovery completed after the 21:00 UTC boundary, the next read must fetch fresh and fail closed on stall.
        const secondPending = yield* read(calendarQuery).pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust(5_000)
        const secondExit = yield* Fiber.join(secondPending)
        if (Exit.isSuccess(secondExit)) throw new Error('exhausted refresh cannot serve stale calendar data')
        expect(Option.getOrThrow(Cause.findErrorOption(secondExit.cause))).toMatchObject({
          operation: 'market-calendar',
          kind: BrokerReadErrorKind.Timeout,
        })
        expect(calls).toBe(4)
      }),
      client,
    )
  })

  test('real loopback recovers one stalled header attempt inside 5s without parallel requests', async () => {
    await withLoopbackServer(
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
        expect(result.evidence.requestId).toBe('loopback-2')
        expect(result.evidence.status).toBe(200)
        expect(elapsedMs).toBeGreaterThanOrEqual(2_500)
        expect(elapsedMs).toBeLessThan(4_500)
        expect(state.requests()).toBe(2)
        expect(state.maxConcurrent()).toBe(1)
        expect(state.closedBeforeHeaders()).toBe(1)
      },
    )
  }, 15_000)

  test('real loopback keeps healthy reads 1:1 and closes discarded transient 503 bodies before retry', async () => {
    await withLoopbackServer(
      (_req, res, attempt) => {
        if (attempt === 1) {
          // Send transient 503 headers with an intentionally unfinished body to verify prompt stream release.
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
            const recovered = yield* broker.marketCalendar(calendarQuery)
            expect(recovered.evidence.requestId).toBe('loopback-ok-2')
            // Verify the discarded unfinished 503 response closes while the long-lived HTTP client scope is still open.
            yield* Effect.sleep(25)
            expect(state.closedResponses()).toBe(2)
            for (let i = 3; i <= 12; i++) {
              const read = yield* broker.marketCalendar(calendarQuery)
              expect(read.evidence.requestId).toBe(`loopback-ok-${i}`)
            }
          }),
        )
        expect(state.requests()).toBe(12)
        expect(state.closedBeforeHeaders()).toBe(0)
        expect(state.closedResponses()).toBe(12)
      },
    )
  }, 15_000)
})
