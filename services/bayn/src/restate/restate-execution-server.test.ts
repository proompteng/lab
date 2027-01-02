import { decodeRestateRequestIdentityKeys } from './restate-identity'
import { connect, createServer as createHttp2Server, type ClientHttp2Session } from 'node:http2'

import { describe, expect, test } from 'bun:test'
import { Clock, ConfigProvider, Effect, Fiber, Queue, Redacted, Result } from 'effect'
import { TestClock } from 'effect/testing'

import { restateServicePrefixConfig } from './execution-service-names'
import { acquireRestateHttp2Server, acquireStartupReadinessHttpServer } from './restate-http2-server'
import {
  createStartupReadinessProbeServer,
  makeMarketChangePublisher,
  makeNativeStartupReadinessGate,
  makeRestateExecutionEndpointHandler,
  marketHintDeferredMaxPaceMs,
  marketHintPacingDelayMs,
  marketHintSuppressedPaceMs,
  parseMarketChangedAck,
  publishMarketChange,
  restateExecutionServerConfig,
  withNativeStartupReadiness,
} from './restate-execution-server'
import { MarketChangeReason, marketChangedEventId } from '../execution/events'

const controllerKey = 'a'.repeat(64)
const planHash = 'b'.repeat(64)
const sourceRevision = 'c'.repeat(40)
const requestIdentityKey = 'publickeyv1_2G8dCQhArfvGpzPw5Vx2ALciR4xCLHfS5YaT93XjNxX9'
const inactiveActivityRuntime = {
  verify: () => {
    throw new Error('discovery does not verify broker activities')
  },
  cursor: async () => ({
    _tag: 'Accepted' as const,
    receipt: {
      cursor: null,
      caughtUp: false,
      replayFromId: null,
      replayUntilId: null,
      completionHash: null,
      fillFeeComplete: true,
      sourceRevision,
    },
  }),
  record: async () => {
    throw new Error('discovery does not record broker activities')
  },
  completeCatchup: async () => {
    throw new Error('discovery does not record broker activity catchup')
  },
  heartbeat: async () => {
    throw new Error('discovery does not record broker activity heartbeats')
  },
}

test.each([400, 403, 404, 408, 412, 429, 503])(
  'market hint HTTP %s keeps permanent rejection distinct from retryable ingress failures',
  async (status) => {
    const producerId = '11111111-1111-4111-8111-111111111111'
    const event = {
      schemaVersion: 'bayn.execution-wakeup.v1' as const,
      _tag: 'MarketChanged' as const,
      sourceRevision,
      producerId,
      sequence: 1,
      reason: MarketChangeReason.Data,
      eventId: marketChangedEventId(producerId, 1),
    }
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const receiver = yield* Effect.acquireRelease(
            Effect.sync(() =>
              Bun.serve({ port: 0, fetch: () => new Response('untrusted response details', { status }) }),
            ),
            (server) => Effect.promise(() => server.stop(true)),
          )
          const result = yield* Effect.result(
            publishMarketChange(
              receiver.url.origin,
              { controllerKey, sourceRevision, operationTimeoutMs: 1_000 },
              event,
              Redacted.make('fixture-token'),
            ),
          )
          expect(Result.isFailure(result)).toBe(true)
          if (Result.isFailure(result)) {
            expect(result.failure.retryable).toBe(status === 400 || status === 403 ? false : undefined)
            expect(result.failure.httpStatus).toBe(status)
            expect(result.failure.message).toBe(`market change registration returned HTTP ${status}`)
            expect(String(result.failure)).not.toContain('untrusted response details')
          }
        }),
      ),
    )
  },
)

test.each(['', 'sleeve-4'])('market hint transport preserves its payload for prefix %j', async (servicePrefix) => {
  const producerId = '11111111-1111-4111-8111-111111111111'
  const event = {
    schemaVersion: 'bayn.execution-wakeup.v1' as const,
    _tag: 'MarketChanged' as const,
    sourceRevision,
    producerId,
    sequence: 1,
    reason: MarketChangeReason.Recovery,
    eventId: marketChangedEventId(producerId, 1),
  }
  const received: Array<{ path: string; key: string | null; body: string }> = []
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const receiver = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              port: 0,
              fetch: async (request) => {
                received.push({
                  path: new URL(request.url).pathname,
                  key: request.headers.get('idempotency-key'),
                  body: await request.text(),
                })
                return new Response('null')
              },
            }),
          ),
          (server) => Effect.promise(() => server.stop(true)),
        )
        yield* publishMarketChange(
          receiver.url.origin,
          { controllerKey, sourceRevision, servicePrefix, operationTimeoutMs: 1_000 },
          event,
          Redacted.make('fixture-token'),
        )
        yield* publishMarketChange(
          receiver.url.origin,
          { controllerKey, sourceRevision, servicePrefix, operationTimeoutMs: 1_000 },
          event,
          Redacted.make('fixture-token'),
        )
      }),
    ),
  )
  expect(received).toEqual(
    Array.from({ length: 2 }, () => ({
      path: `/${servicePrefix === '' ? '' : `${servicePrefix}-`}BaynExecutionController/${controllerKey}/marketChanged`,
      key: `bayn-market-hint-${event.eventId}`,
      body: JSON.stringify(event),
    })),
  )
})

test('publishMarketChange forwards W3C traceparent and tracestate headers when supplied', async () => {
  const producerId = '11111111-1111-4111-8111-111111111111'
  const event = {
    schemaVersion: 'bayn.execution-wakeup.v1' as const,
    _tag: 'MarketChanged' as const,
    sourceRevision,
    producerId,
    sequence: 11,
    reason: MarketChangeReason.Data,
    eventId: marketChangedEventId(producerId, 11),
  }
  const headersSeen: Array<{ readonly traceparent: string | null; readonly tracestate: string | null }> = []
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const receiver = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              hostname: '127.0.0.1',
              port: 0,
              fetch: (request) => {
                headersSeen.push({
                  traceparent: request.headers.get('traceparent'),
                  tracestate: request.headers.get('tracestate'),
                })
                return new Response('null')
              },
            }),
          ),
          (server) => Effect.promise(() => server.stop(true)),
        )
        const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'
        yield* publishMarketChange(
          receiver.url.origin,
          { controllerKey, sourceRevision, servicePrefix: '', operationTimeoutMs: 1_000 },
          event,
          Redacted.make('fixture-token'),
          () => ({ traceparent, tracestate: 'bayn=1' }),
        )
      }),
    ),
  )
  expect(headersSeen).toEqual([
    { traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01', tracestate: 'bayn=1' },
  ])
})

test('parseMarketChangedAck and marketHintPacingDelayMs enforce bounded phase-aligned pacing and legacy compatibility', () => {
  const nowMs = Date.parse('2026-12-18T14:38:01.000Z')
  expect(parseMarketChangedAck('')).toBeUndefined()
  expect(parseMarketChangedAck('null')).toBeUndefined()
  expect(parseMarketChangedAck('not-json')).toBeUndefined()
  expect(parseMarketChangedAck('{"wake":"unknown"}')).toBeUndefined()
  expect(parseMarketChangedAck('{"wake":"forwarded"}')).toEqual({ wake: 'forwarded' })
  expect(parseMarketChangedAck('{"wake":"suppressed"}')).toEqual({ wake: 'suppressed' })
  const eligibleFar = '2026-12-18T14:38:02.000Z'
  const eligibleNear = '2026-12-18T14:38:01.045Z'
  const eligiblePast = '2026-12-18T14:38:00.900Z'
  expect(parseMarketChangedAck(JSON.stringify({ wake: 'deferred', marketEligibleAt: eligibleFar }))).toEqual({
    wake: 'deferred',
    marketEligibleAt: eligibleFar,
  })
  expect(marketHintPacingDelayMs(undefined, nowMs)).toBe(0)
  expect(marketHintPacingDelayMs({ wake: 'forwarded' }, nowMs)).toBe(0)
  expect(marketHintPacingDelayMs({ wake: 'suppressed' }, nowMs)).toBe(marketHintSuppressedPaceMs)
  expect(marketHintPacingDelayMs({ wake: 'deferred', marketEligibleAt: eligibleFar }, nowMs)).toBe(
    marketHintDeferredMaxPaceMs,
  )
  expect(marketHintPacingDelayMs({ wake: 'deferred', marketEligibleAt: eligibleNear }, nowMs)).toBe(45)
  expect(marketHintPacingDelayMs({ wake: 'deferred', marketEligibleAt: eligiblePast }, nowMs)).toBe(0)
})

test('makeMarketChangePublisher paces deferred and suppressed Data hints outside the acceptance timeout', async () => {
  const producerId = '11111111-1111-4111-8111-111111111111'
  const makeEvent = (sequence: number, reason: MarketChangeReason) => ({
    schemaVersion: 'bayn.execution-wakeup.v1' as const,
    _tag: 'MarketChanged' as const,
    sourceRevision,
    producerId,
    sequence,
    reason,
    eventId: marketChangedEventId(producerId, sequence),
  })
  const start = Date.parse('2026-12-18T14:38:01.000Z')
  let mode: 'deferred' | 'suppressed' | 'forwarded' = 'suppressed'
  let eligibleAtMs = 0
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(start)
        const clock = yield* Clock.Clock
        const calls = yield* Queue.unbounded<{ sequence: number; reason: MarketChangeReason; at: number }>()
        const receiver = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              port: 0,
              fetch: async (request) => {
                const body = (await request.json()) as { sequence: number; reason: MarketChangeReason }
                const at = clock.currentTimeMillisUnsafe()
                Queue.offerUnsafe(calls, { sequence: body.sequence, reason: body.reason, at })
                if (body.reason !== MarketChangeReason.Data) return Response.json({ wake: 'forwarded' })
                if (mode === 'suppressed') return Response.json({ wake: 'suppressed' })
                if (mode === 'deferred' && at < eligibleAtMs) {
                  return Response.json({
                    wake: 'deferred',
                    marketEligibleAt: new Date(eligibleAtMs).toISOString(),
                  })
                }
                return Response.json({ wake: 'forwarded' })
              },
            }),
          ),
          (server) => Effect.promise(() => server.stop(true)),
        )
        const cfg = { controllerKey, sourceRevision, operationTimeoutMs: 1_000 }
        const token = Redacted.make('fixture-token')
        const publish = yield* makeMarketChangePublisher(receiver.url.origin, cfg, token)

        // A publish must complete while virtual time is frozen. Only the HTTP receiver signals delivery.
        yield* publish(makeEvent(1, MarketChangeReason.Data))
        yield* publish(makeEvent(2, MarketChangeReason.Data))
        expect(yield* Queue.take(calls)).toEqual({ sequence: 1, reason: MarketChangeReason.Data, at: start })
        expect(Queue.sizeUnsafe(calls)).toBe(0)

        // Let the suppressed timer arm before Recovery has to interrupt it.
        yield* TestClock.adjust(1)
        yield* publish(makeEvent(3, MarketChangeReason.Recovery))
        expect(yield* Queue.take(calls)).toEqual({ sequence: 3, reason: MarketChangeReason.Recovery, at: start + 1 })

        mode = 'deferred'
        eligibleAtMs = clock.currentTimeMillisUnsafe() + 70
        yield* publish(makeEvent(4, MarketChangeReason.Data))
        expect(yield* Queue.take(calls)).toEqual({ sequence: 4, reason: MarketChangeReason.Data, at: start + 1 })
        yield* publish(makeEvent(5, MarketChangeReason.Data))
        yield* TestClock.adjust(69)
        yield* publish(makeEvent(6, MarketChangeReason.Data))
        expect(Queue.sizeUnsafe(calls)).toBe(0)
        yield* TestClock.adjust(1)
        expect(yield* Queue.take(calls)).toEqual({ sequence: 6, reason: MarketChangeReason.Data, at: eligibleAtMs })

        mode = 'suppressed'
        yield* publishMarketChange(receiver.url.origin, cfg, makeEvent(7, MarketChangeReason.Data), token)
        expect(yield* Queue.take(calls)).toEqual({ sequence: 7, reason: MarketChangeReason.Data, at: eligibleAtMs })

        const freshPublish = yield* makeMarketChangePublisher(receiver.url.origin, cfg, token)
        yield* freshPublish(makeEvent(8, MarketChangeReason.Data))
        expect(yield* Queue.take(calls)).toMatchObject({ sequence: 8, at: eligibleAtMs })
        yield* freshPublish(makeEvent(9, MarketChangeReason.Data))
        mode = 'forwarded'
        yield* TestClock.adjust(marketHintSuppressedPaceMs - 1)
        yield* freshPublish(makeEvent(10, MarketChangeReason.Data))
        expect(Queue.sizeUnsafe(calls)).toBe(0)
        yield* TestClock.adjust(1)
        expect(yield* Queue.take(calls)).toEqual({
          sequence: 10,
          reason: MarketChangeReason.Data,
          at: eligibleAtMs + marketHintSuppressedPaceMs,
        })
        expect(Queue.sizeUnsafe(calls)).toBe(0)

        // A deferred acknowledgement must trigger its own flush even with no subsequent hints.
        mode = 'deferred'
        const single = yield* makeMarketChangePublisher(receiver.url.origin, cfg, token)
        eligibleAtMs = clock.currentTimeMillisUnsafe() + 70
        yield* single(makeEvent(11, MarketChangeReason.Data))
        expect(yield* Queue.take(calls)).toMatchObject({ sequence: 11, at: eligibleAtMs - 70 })
        yield* TestClock.adjust(70)
        expect(yield* Queue.take(calls)).toMatchObject({ sequence: 11, at: eligibleAtMs })
      }),
    ).pipe(Effect.provide(TestClock.layer()), Effect.timeout('3 seconds')),
  )
})

const verifyStaleDataResponse = async (timing: 'before' | 'during') => {
  const producerId = '11111111-1111-4111-8111-111111111111'
  const makeEvent = (sequence: number, reason: MarketChangeReason) => ({
    schemaVersion: 'bayn.execution-wakeup.v1' as const,
    _tag: 'MarketChanged' as const,
    sourceRevision,
    producerId,
    sequence,
    reason,
    eventId: marketChangedEventId(producerId, sequence),
  })
  const firstEntered = Promise.withResolvers<void>()
  const releaseFirst = Promise.withResolvers<void>()
  const nextEntered = Promise.withResolvers<void>()
  const releaseNext = Promise.withResolvers<void>()
  const received: Array<{ sequence: number; reason: MarketChangeReason }> = []
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const receiver = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              port: 0,
              fetch: async (request) => {
                const body = (await request.json()) as { sequence: number; reason: MarketChangeReason }
                received.push({ sequence: body.sequence, reason: body.reason })
                if (body.sequence === 1) {
                  firstEntered.resolve()
                  await releaseFirst.promise
                  return Response.json({ wake: 'suppressed' })
                }
                if (body.sequence === 3) {
                  nextEntered.resolve()
                  await releaseNext.promise
                }
                return Response.json({ wake: 'forwarded' })
              },
            }),
          ),
          (server) => Effect.promise(() => server.stop(true)),
        )
        const cfg = { controllerKey, sourceRevision, operationTimeoutMs: 2_000 }
        const token = Redacted.make('fixture-token')
        const publish = yield* makeMarketChangePublisher(receiver.url.origin, cfg, token)

        // Start Data#1 and hold its response in flight.
        const slowData = yield* Effect.forkScoped(publish(makeEvent(1, MarketChangeReason.Data)))
        yield* Effect.promise(() => firstEntered.promise)

        // Control Recovery arrives and succeeds while Data#1 is still in flight.
        yield* publish(makeEvent(2, MarketChangeReason.Recovery)).pipe(Effect.timeout('500 millis'))

        // Deliver the old acknowledgement while idle or while the next generation is sending.
        if (timing === 'before') {
          releaseFirst.resolve()
          yield* Fiber.join(slowData)
        }
        const nextData = yield* Effect.forkScoped(publish(makeEvent(3, MarketChangeReason.Data)))
        yield* Effect.promise(() => nextEntered.promise).pipe(Effect.timeout('500 millis'))
        if (timing === 'during') {
          releaseFirst.resolve()
          yield* Fiber.join(slowData)
        }
        releaseNext.resolve()
        yield* Fiber.join(nextData)

        yield* publish(makeEvent(4, MarketChangeReason.Data)).pipe(Effect.timeout('500 millis'))
        expect(received.map((item) => item.sequence)).toEqual([1, 2, 3, 4])
      }),
    ),
  )
}

test('stale Data response before the next send after Recovery preserves pacing', () =>
  verifyStaleDataResponse('before'))
test('stale Data response during the next send after Recovery preserves pacing', () =>
  verifyStaleDataResponse('during'))

test('sync retryable Data error arms background retry while permanent 400 error does not', async () => {
  const producerId = '11111111-1111-4111-8111-111111111111'
  const makeEvent = (sequence: number, reason: MarketChangeReason) => ({
    schemaVersion: 'bayn.execution-wakeup.v1' as const,
    _tag: 'MarketChanged' as const,
    sourceRevision,
    producerId,
    sequence,
    reason,
    eventId: marketChangedEventId(producerId, sequence),
  })
  let failSeq1Once = true
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const calls = yield* Queue.unbounded<{ sequence: number; status: number }>()
        const receiver = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              port: 0,
              fetch: async (request) => {
                const body = (await request.json()) as { sequence: number }
                if ((body.sequence === 1 && failSeq1Once) || body.sequence === 4) {
                  failSeq1Once = false
                  Queue.offerUnsafe(calls, { sequence: body.sequence, status: 503 })
                  return new Response('temporary outage', { status: 503 })
                }
                if (body.sequence === 2) {
                  Queue.offerUnsafe(calls, { sequence: body.sequence, status: 400 })
                  return new Response('bad request', { status: 400 })
                }
                Queue.offerUnsafe(calls, { sequence: body.sequence, status: 200 })
                return Response.json({ wake: 'forwarded' })
              },
            }),
          ),
          (server) => Effect.promise(() => server.stop(true)),
        )
        const cfg = { controllerKey, sourceRevision, operationTimeoutMs: 1_000 }
        const token = Redacted.make('fixture-token')
        const publish = yield* makeMarketChangePublisher(receiver.url.origin, cfg, token)

        const retryableResult = yield* Effect.result(publish(makeEvent(1, MarketChangeReason.Data)))
        expect(Result.isFailure(retryableResult)).toBe(true)

        expect(yield* Queue.take(calls)).toEqual({ sequence: 1, status: 503 })
        yield* TestClock.adjust(marketHintDeferredMaxPaceMs - 1)
        expect(Queue.sizeUnsafe(calls)).toBe(0)
        yield* TestClock.adjust(1)
        expect(yield* Queue.take(calls)).toEqual({ sequence: 1, status: 200 })

        const permanentResult = yield* Effect.result(publish(makeEvent(2, MarketChangeReason.Data)))
        expect(Result.isFailure(permanentResult)).toBe(true)
        expect(yield* Queue.take(calls)).toEqual({ sequence: 2, status: 400 })
        yield* TestClock.adjust(marketHintDeferredMaxPaceMs + 100)
        yield* publish(makeEvent(3, MarketChangeReason.Data))
        expect(yield* Queue.take(calls)).toEqual({ sequence: 3, status: 200 })

        // A newer hint just before the retry deadline must replace the failed hint without sending early.
        yield* Effect.result(publish(makeEvent(4, MarketChangeReason.Data)))
        expect(yield* Queue.take(calls)).toEqual({ sequence: 4, status: 503 })
        yield* TestClock.adjust(marketHintDeferredMaxPaceMs - 1)
        yield* publish(makeEvent(5, MarketChangeReason.Data))
        expect(Queue.sizeUnsafe(calls)).toBe(0)
        yield* TestClock.adjust(1)
        expect(yield* Queue.take(calls)).toEqual({ sequence: 5, status: 200 })
        expect(Queue.sizeUnsafe(calls)).toBe(0)
      }),
    ).pipe(Effect.provide(TestClock.layer()), Effect.timeout('3 seconds')),
  )
})

test.each([true, false])(
  'repeated 412s only slow previously registered Data publishers (registered=%s)',
  async (registered) => {
    const producerId = '11111111-1111-4111-8111-111111111111'
    const data = (sequence: number, reason = MarketChangeReason.Data) => ({
      schemaVersion: 'bayn.execution-wakeup.v1' as const,
      _tag: 'MarketChanged' as const,
      sourceRevision,
      producerId,
      sequence,
      reason,
      eventId: marketChangedEventId(producerId, sequence),
    })
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const calls = yield* Queue.unbounded<number>()
          const clock = yield* Clock.Clock
          const armed = yield* Queue.unbounded<void>()
          const receiver = yield* Effect.acquireRelease(
            Effect.sync(() =>
              Bun.serve({
                port: 0,
                fetch: async (request) => {
                  const { sequence } = (await request.json()) as { sequence: number }
                  Queue.offerUnsafe(calls, sequence)
                  if (sequence === 2 || sequence === 3 || sequence === 6) return new Response(null, { status: 412 })
                  return Response.json({ wake: 'forwarded' })
                },
              }),
            ),
            (server) => Effect.promise(() => server.stop(true)),
          )
          const publish = yield* makeMarketChangePublisher(
            receiver.url.origin,
            { controllerKey, sourceRevision, operationTimeoutMs: 1_000 },
            Redacted.make('fixture-token'),
          ).pipe(
            Effect.provideService(Clock.Clock, {
              currentTimeMillis: clock.currentTimeMillis,
              currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
              currentTimeNanos: clock.currentTimeNanos,
              currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
              monotonicTimeNanos: clock.monotonicTimeNanos,
              monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
              sleep: (duration) => Queue.offer(armed, undefined).pipe(Effect.andThen(clock.sleep(duration))),
            }),
          )
          if (registered) {
            yield* publish(data(1, MarketChangeReason.Startup))
            expect(yield* Queue.take(calls)).toBe(1)
          }
          expect(yield* Effect.result(publish(data(2)))).toMatchObject({
            _tag: 'Failure',
            failure: { message: 'market change registration returned HTTP 412' },
          })
          expect(yield* Queue.take(calls)).toBe(2)
          yield* Queue.take(armed)
          yield* TestClock.adjust(249)
          yield* publish(data(3))
          expect(Queue.sizeUnsafe(calls)).toBe(0)
          yield* TestClock.adjust(1)
          expect(yield* Queue.take(calls)).toBe(3)
          yield* Queue.take(armed)
          yield* TestClock.adjust(registered ? 1_999 : 249)
          yield* publish(data(4))
          yield* publish(data(5))
          expect(Queue.sizeUnsafe(calls)).toBe(0)
          yield* TestClock.adjust(1)
          expect(yield* Queue.take(calls)).toBe(5)
          expect(Result.isFailure(yield* Effect.result(publish(data(6))))).toBe(true)
          expect(yield* Queue.take(calls)).toBe(6)
          yield* publish(data(7, MarketChangeReason.Recovery))
          yield* publish(data(8))
          expect(yield* Queue.take(calls)).toBe(7)
          expect(yield* Queue.take(calls)).toBe(8)
          yield* TestClock.adjust(2_000)
          expect(Queue.sizeUnsafe(calls)).toBe(0)
        }),
      ).pipe(Effect.provide(TestClock.layer()), Effect.timeout('3 seconds')),
    )
  },
)

test('a hint from another local worker source is permanently rejected before network I/O', async () => {
  const producerId = '11111111-1111-4111-8111-111111111111'
  const event = {
    schemaVersion: 'bayn.execution-wakeup.v1' as const,
    _tag: 'MarketChanged' as const,
    sourceRevision: 'd'.repeat(40),
    producerId,
    sequence: 1,
    reason: MarketChangeReason.Data,
    eventId: marketChangedEventId(producerId, 1),
  }
  const result = await Effect.runPromise(
    Effect.result(
      publishMarketChange(
        'http://127.0.0.1:1',
        { controllerKey, sourceRevision, operationTimeoutMs: 1_000 },
        event,
        Redacted.make('fixture-token'),
      ),
    ),
  )
  expect(result).toMatchObject({
    _tag: 'Failure',
    failure: {
      message: 'market change differs from its local worker source',
      retryable: false,
    },
  })
})

const connectSession = (origin: string): Promise<ClientHttp2Session> =>
  new Promise((resolve, reject) => {
    const session = connect(origin)
    session.once('connect', () => resolve(session))
    session.once('error', reject)
  })

const readDiscovery = (session: ClientHttp2Session): Promise<unknown> =>
  new Promise((resolve, reject) => {
    const request = session.request({
      ':method': 'GET',
      ':path': '/discover',
      accept: 'application/vnd.restate.endpointmanifest.v4+json',
    })
    let body = ''
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => {
      body += chunk
    })
    request.once('error', reject)
    request.once('end', () => {
      try {
        resolve(JSON.parse(body) as unknown)
      } catch (cause) {
        reject(cause)
      }
    })
    request.end()
  })

const readUnsignedDiscoveryStatus = (session: ClientHttp2Session, path = '/discover'): Promise<number> =>
  new Promise((resolve, reject) => {
    const request = session.request({
      ':method': 'GET',
      ':path': path,
      accept: 'application/vnd.restate.endpointmanifest.v4+json',
    })
    let status: number | undefined
    request.once('response', (headers) => {
      const candidate = headers[':status']
      status = typeof candidate === 'number' ? candidate : undefined
    })
    request.on('data', () => undefined)
    request.once('error', reject)
    request.once('end', () =>
      status === undefined ? reject(new Error('Restate endpoint omitted the HTTP status')) : resolve(status),
    )
    request.end()
  })

describe('native Restate execution server', () => {
  test('each physical worker must warm before startup readiness, while broker transport remains available during recovery', async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const warm = [false, false]
          const clients: ClientHttp2Session[] = []
          let delegated = 0
          for (const index of [0, 1]) {
            const server = createHttp2Server(
              withNativeStartupReadiness(
                (_request, response) => {
                  delegated += 1
                  response.writeHead(200).end()
                },
                async () => warm[index] === true,
              ),
            )
            yield* acquireRestateHttp2Server(server, 0)
            const address = server.address()
            if (address === null || typeof address === 'string') throw new Error('No test TCP listener')
            clients.push(
              yield* Effect.acquireRelease(
                Effect.promise(() => connectSession(`http://127.0.0.1:${address.port}`)),
                (client) => Effect.sync(() => client.close()),
              ),
            )
          }
          const statuses = (path: string) =>
            Promise.all(clients.map((client) => readUnsignedDiscoveryStatus(client, path)))
          expect(yield* Effect.promise(() => statuses('/startup-ready'))).toEqual([503, 503])
          expect(yield* Effect.promise(() => statuses('/broker-observation'))).toEqual([200, 200])
          warm[0] = true
          expect(yield* Effect.promise(() => statuses('/startup-ready'))).toEqual([200, 503])
          warm[1] = true
          expect(yield* Effect.promise(() => statuses('/startup-ready'))).toEqual([200, 200])
          warm[0] = false
          warm[1] = false
          expect(yield* Effect.promise(() => statuses('/startup-ready'))).toEqual([200, 200])
          expect(yield* Effect.promise(() => statuses('/broker-observation'))).toEqual([200, 200])
          expect(delegated).toBe(4)
        }),
      ),
    )
  })

  test('serves HTTP/1.1 /startup-ready and /livez JSON with shared readiness latch and 503 shutdown transition', async () => {
    let warm = false
    let failReads = false
    let shutdownCalls = 0
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const gate = makeNativeStartupReadinessGate(async () => {
            if (failReads) throw new Error('projection unavailable')
            return warm
          })
          const probeServer = createStartupReadinessProbeServer(gate)
          const h2Server = createHttp2Server(
            withNativeStartupReadiness(
              (_request, response) => response.writeHead(200).end(),
              async () => warm,
              gate,
            ),
          )
          yield* acquireRestateHttp2Server(h2Server, 0)
          yield* acquireStartupReadinessHttpServer(probeServer, 0, {
            host: '127.0.0.1',
            onShutdown: () => {
              shutdownCalls += 1
              gate.markShuttingDown()
            },
          })
          const probeAddr = probeServer.address()
          const h2Addr = h2Server.address()
          if (probeAddr === null || typeof probeAddr === 'string' || h2Addr === null || typeof h2Addr === 'string') {
            throw new Error('No test TCP listener')
          }
          const h2Client = yield* Effect.acquireRelease(
            Effect.promise(() => connectSession(`http://127.0.0.1:${h2Addr.port}`)),
            (client) => Effect.sync(() => client.close()),
          )
          const baseUrl = `http://127.0.0.1:${probeAddr.port}`

          const probe = async (path: string, method = 'GET') => {
            const response = await fetch(`${baseUrl}${path}`, { method })
            return {
              status: response.status,
              contentType: response.headers.get('content-type'),
              cacheControl: response.headers.get('cache-control'),
              body: (await response.json()) as Record<string, unknown>,
            }
          }

          // Before warm: /startup-ready returns 503 JSON, /livez returns 200 JSON, unknown paths 404, POST 405.
          expect(yield* Effect.promise(() => probe('/startup-ready'))).toEqual({
            status: 503,
            contentType: 'application/json; charset=utf-8',
            cacheControl: 'no-store',
            body: { ready: false },
          })
          expect(yield* Effect.promise(() => probe('/livez'))).toMatchObject({
            status: 200,
            body: { live: true },
          })
          expect(yield* Effect.promise(() => probe('/unknown'))).toMatchObject({
            status: 404,
            body: { error: 'not_found' },
          })
          expect(yield* Effect.promise(() => probe('/startup-ready', 'POST'))).toMatchObject({
            status: 405,
            body: { error: 'method_not_allowed' },
          })

          // Readiness read rejection fails closed with 503 JSON.
          failReads = true
          expect(yield* Effect.promise(() => probe('/startup-ready'))).toMatchObject({
            status: 503,
            body: { ready: false },
          })
          failReads = false

          // Becoming warm latches readiness across both HTTP/1.1 and HTTP/2 and survives transient source recovery.
          warm = true
          expect(yield* Effect.promise(() => probe('/startup-ready'))).toMatchObject({
            status: 200,
            body: { ready: true },
          })
          warm = false
          expect(yield* Effect.promise(() => probe('/startup-ready'))).toMatchObject({
            status: 200,
            body: { ready: true },
          })
          expect(yield* Effect.promise(() => readUnsignedDiscoveryStatus(h2Client, '/startup-ready'))).toBe(200)

          // Shutdown flips both HTTP/1.1 and HTTP/2 /startup-ready (and /livez) to 503 immediately.
          gate.markShuttingDown()
          expect(yield* Effect.promise(() => probe('/startup-ready'))).toMatchObject({
            status: 503,
            body: { ready: false, shuttingDown: true },
          })
          expect(yield* Effect.promise(() => probe('/livez'))).toMatchObject({
            status: 503,
            body: { live: false, shuttingDown: true },
          })
          expect(yield* Effect.promise(() => readUnsignedDiscoveryStatus(h2Client, '/startup-ready'))).toBe(503)
        }),
      ),
    )
    expect(shutdownCalls).toBe(1)
  })

  test('in-flight readiness read cannot latch ready once shutdown begins', async () => {
    const release = Promise.withResolvers<boolean>()
    const gate = makeNativeStartupReadinessGate(() => release.promise)
    const pending = gate.check()
    gate.markShuttingDown()
    release.resolve(true)
    expect(await pending).toEqual({ ready: false, shuttingDown: true })
    expect(await gate.check()).toEqual({ ready: false, shuttingDown: true })
  })

  test('discovers separate execution, observation and projection owners with seven-day receipts', async () => {
    const makeHandler = (prefix?: string) =>
      makeRestateExecutionEndpointHandler(
        {
          controllerKey,
          operationTimeoutMs: 30_000,
          planHash,
          sourceRevision,
          ...(prefix === undefined ? {} : { servicePrefix: prefix }),
        },
        {
          advance: () => Promise.reject(new Error('discovery must not advance execution')),
          log: () => Promise.resolve(),
          prepareActivation: () => Promise.resolve(),
          projectState: () => Promise.resolve(),
        },
        'd'.repeat(64),
        [],
        { executeInference: async () => null, awaitDispatch: async () => ({ active: false }) },
        {
          activityRuntime: inactiveActivityRuntime,
          runtime: {
            probeProtection: async () => undefined,
            recordNotification: async () => ({ covered: false }),
            isNotificationCovered: async () => false,
            isSourceNotificationCovered: async () => false,
            isActivityHeartbeatCovered: async () => false,
            project: async () => {
              throw new Error('endpoint discovery does not project broker source events')
            },
            verifyNotification: () => {
              throw new Error('discovery does not verify notifications')
            },
            invalidate: async () => undefined,
            activate: () => Promise.resolve(),
            poll: () =>
              Promise.resolve({
                poll: { _tag: 'Unavailable', nextPollNotBeforeMs: 0 },
                startedAtMs: 0,
                completedAtMs: 0,
              }),
          },
          maxAgeMs: 60_000,
          freshnessLeadMs: 30_000,
        },
      )

    const discover = (prefix?: string) =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const server = createHttp2Server(makeHandler(prefix))
            yield* acquireRestateHttp2Server(server, 0)
            const address = server.address()
            if (address === null || typeof address === 'string') throw new Error('Restate test server did not bind TCP')
            const client = yield* Effect.promise(() => connectSession(`http://127.0.0.1:${address.port}`))
            const manifest = yield* Effect.promise(() => readDiscovery(client))
            client.close()
            return manifest
          }),
        ),
      )

    const discovery = await discover()
    expect(JSON.stringify(await discover(''))).toBe(JSON.stringify(discovery))
    const prefixed = JSON.stringify(await discover('sleeve-4'))
    const names = [
      'BaynExecutionController',
      'BaynBrokerObservations',
      'BaynBrokerSourceProjector',
      'BaynBrokerActivities',
      'BaynEntryInference',
      'BaynExitAdviceInference',
    ]
    expect(prefixed).toBe(
      names.reduce(
        (manifest, name) => manifest.replace(`"name":"${name}"`, `"name":"sleeve-4-${name}"`),
        JSON.stringify(discovery),
      ),
    )
    const services =
      (
        discovery as {
          readonly services?: readonly {
            readonly name?: string
            readonly handlers?: readonly {
              readonly name?: string
              readonly ty?: string
              readonly ingressPrivate?: boolean
              readonly idempotencyRetention?: number
              readonly journalRetention?: number
            }[]
          }[]
        }
      ).services ?? []
    expect(
      services.map(({ name, handlers }) => ({ name, handlers: handlers?.map((handler) => handler.name) })),
    ).toEqual([
      {
        name: 'BaynExecutionController',
        handlers: [
          'activate',
          'rotate',
          'tick',
          'wake',
          'marketChanged',
          'deactivate',
          'prepareActivation',
          'status',
          'health',
          'activateDeployment',
        ],
      },
      {
        name: 'BaynBrokerObservations',
        handlers: ['notify', 'reconcile', 'refresh', 'activate', 'capture', 'freshness', 'status'],
      },
      { name: 'BaynBrokerSourceProjector', handlers: ['project'] },
      { name: 'BaynBrokerActivities', handlers: ['cursor', 'ingest', 'catchup', 'heartbeat'] },
      { name: 'BaynEntryInference', handlers: ['watch', 'evaluate'] },
      { name: 'BaynExitAdviceInference', handlers: ['evaluate'] },
    ])
    expect(services[0]?.handlers?.find(({ name }) => name === 'prepareActivation')).toMatchObject({
      ty: 'SHARED',
      ingressPrivate: true,
    })
    expect(services[0]?.handlers?.find(({ name }) => name === 'activateDeployment')).toMatchObject({
      ty: 'SHARED',
      ingressPrivate: false,
      idempotencyRetention: 7 * 24 * 60 * 60_000,
      journalRetention: 0,
    })
    expect(services[0]?.handlers?.find(({ name }) => name === 'tick')).toMatchObject({
      ty: 'EXCLUSIVE',
      ingressPrivate: true,
      idempotencyRetention: 24 * 60 * 60_000,
      journalRetention: 0,
    })
    expect(services[0]?.handlers?.find(({ name }) => name === 'wake')).toMatchObject({
      ty: 'EXCLUSIVE',
      ingressPrivate: true,
      idempotencyRetention: 7 * 24 * 60 * 60_000,
      journalRetention: 0,
    })
    expect(services[0]?.handlers?.find(({ name }) => name === 'health')).toMatchObject({
      ty: 'SHARED',
      ingressPrivate: false,
      idempotencyRetention: 0,
      journalRetention: 0,
    })
    expect(services[2]?.handlers?.find(({ name }) => name === 'project')).toMatchObject({
      ty: 'EXCLUSIVE',
      ingressPrivate: true,
      idempotencyRetention: 7 * 24 * 60 * 60_000,
    })
    expect(services[3]?.handlers?.find(({ name }) => name === 'cursor')).toMatchObject({
      ty: 'SHARED',
      ingressPrivate: false,
    })
    expect(services[3]?.handlers?.find(({ name }) => name === 'ingest')).toMatchObject({
      ty: 'EXCLUSIVE',
      ingressPrivate: false,
      idempotencyRetention: 7 * 24 * 60 * 60_000,
    })
    expect(services[3]?.handlers?.find(({ name }) => name === 'catchup')).toMatchObject({
      ty: 'EXCLUSIVE',
      ingressPrivate: false,
      idempotencyRetention: 7 * 24 * 60 * 60_000,
    })
    expect(services[3]?.handlers?.find(({ name }) => name === 'heartbeat')).toMatchObject({
      ty: 'EXCLUSIVE',
      ingressPrivate: false,
      idempotencyRetention: 7 * 24 * 60 * 60_000,
      journalRetention: 0,
    })
    expect(services[4]?.handlers?.find(({ name }) => name === 'watch')).toMatchObject({ ingressPrivate: true })
    expect(services[5]?.handlers?.find(({ name }) => name === 'evaluate')).toMatchObject({
      ingressPrivate: true,
      idempotencyRetention: 24 * 60 * 60_000,
      journalRetention: 0,
    })
    expect(services[1]?.handlers?.find(({ name }) => name === 'notify')).toMatchObject({
      ty: 'SHARED',
      ingressPrivate: false,
      idempotencyRetention: 7 * 24 * 60 * 60_000,
      journalRetention: 0,
    })
    expect(services[1]?.handlers?.find(({ name }) => name === 'reconcile')).toMatchObject({
      ty: 'EXCLUSIVE',
      ingressPrivate: true,
      idempotencyRetention: 7 * 24 * 60 * 60_000,
      journalRetention: 0,
    })
    expect(services[1]?.handlers?.find(({ name }) => name === 'refresh')).toMatchObject({
      ty: 'EXCLUSIVE',
      ingressPrivate: true,
    })
    expect(
      services[0]?.handlers
        ?.filter(({ name }) => name !== 'activateDeployment' && name !== 'marketChanged' && name !== 'health')
        .map(({ name, ingressPrivate }) => ({
          name,
          ingressPrivate,
        })),
    ).toEqual([
      { name: 'activate', ingressPrivate: true },
      { name: 'rotate', ingressPrivate: true },
      { name: 'tick', ingressPrivate: true },
      { name: 'wake', ingressPrivate: true },
      { name: 'deactivate', ingressPrivate: true },
      { name: 'prepareActivation', ingressPrivate: true },
      { name: 'status', ingressPrivate: true },
    ])
  })

  test('requires a bounded unique Restate request-identity key set', () => {
    expect(decodeRestateRequestIdentityKeys(requestIdentityKey)).toMatchObject({ _tag: 'Success' })
    expect(decodeRestateRequestIdentityKeys(`${requestIdentityKey},${requestIdentityKey}`)).toMatchObject({
      _tag: 'Failure',
    })
    expect(decodeRestateRequestIdentityKeys('not-a-restate-key')).toMatchObject({ _tag: 'Failure' })
  })

  test('ignores retired legacy lifecycle configuration at the server boundary', async () => {
    const configured = await Effect.runPromise(
      restateExecutionServerConfig.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({
            BAYN_EXECUTION_ACTIVATION_TOKEN: Buffer.alloc(32, 7).toString('base64url'),
            RESTATE_REQUEST_IDENTITY_KEYS: requestIdentityKey,
            BAYN_LIFECYCLE_OWNER: 'RESTATE',
            BAYN_LIFECYCLE_COMMAND_PORT: '8081',
            BAYN_LIFECYCLE_CONTROLLER_KEY: '',
            BAYN_LIFECYCLE_PREVIOUS_SOURCE_REVISION: 'not-a-revision',
          }),
        ),
      ),
    )

    expect(configured).toMatchObject({
      port: 9080,
      probePort: 9081,
      requestIdentityKeys: requestIdentityKey,
    })
    expect(Object.keys(configured).sort()).toEqual([
      'activationToken',
      'ingressOrigin',
      'port',
      'probePort',
      'requestIdentityKeys',
      'servicePrefix',
    ])
  })

  test('rejects an unsigned discovery request when request identity is configured', async () => {
    const handler = makeRestateExecutionEndpointHandler(
      { controllerKey, operationTimeoutMs: 30_000, planHash, sourceRevision },
      {
        advance: () => Promise.reject(new Error('unsigned discovery must not advance execution')),
        log: () => Promise.resolve(),
        prepareActivation: () => Promise.resolve(),
        projectState: () => Promise.resolve(),
      },
      'd'.repeat(64),
      [requestIdentityKey],
      { executeInference: async () => null, awaitDispatch: async () => ({ active: false }) },
      {
        activityRuntime: inactiveActivityRuntime,
        runtime: {
          probeProtection: async () => undefined,
          recordNotification: async () => ({ covered: false }),
          isNotificationCovered: async () => false,
          isSourceNotificationCovered: async () => false,
          isActivityHeartbeatCovered: async () => false,
          project: async () => {
            throw new Error('endpoint discovery does not project broker source events')
          },
          verifyNotification: () => {
            throw new Error('discovery does not verify notifications')
          },
          invalidate: async () => undefined,
          activate: () => Promise.resolve(),
          poll: () =>
            Promise.resolve({
              poll: { _tag: 'Unavailable', nextPollNotBeforeMs: 0 },
              startedAtMs: 0,
              completedAtMs: 0,
            }),
        },
        maxAgeMs: 60_000,
        freshnessLeadMs: 30_000,
      },
    )

    const status = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const server = createHttp2Server(handler)
          yield* acquireRestateHttp2Server(server, 0)
          const address = server.address()
          if (address === null || typeof address === 'string') throw new Error('Restate test server did not bind TCP')
          const client = yield* Effect.promise(() => connectSession(`http://127.0.0.1:${address.port}`))
          const responseStatus = yield* Effect.promise(() => readUnsignedDiscoveryStatus(client))
          client.close()
          return responseStatus
        }),
      ),
    )

    expect(status).toBe(401)
  })
})

test('service prefix defaults to empty and rejects malformed path segments', async () => {
  const read = (environment: Record<string, string>) =>
    Effect.runPromise(
      Effect.result(restateServicePrefixConfig).pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(environment)),
      ),
    )
  expect(Result.getOrThrow(await read({}))).toBe('')
  expect(Result.getOrThrow(await read({ BAYN_RESTATE_SERVICE_PREFIX: '' }))).toBe('')
  expect(Result.getOrThrow(await read({ BAYN_RESTATE_SERVICE_PREFIX: 'sleeve-4' }))).toBe('sleeve-4')
  for (const malformed of ['a/b', ' a', 'UPPER', 'é', 'x'.repeat(33)])
    expect(Result.isFailure(await read({ BAYN_RESTATE_SERVICE_PREFIX: malformed }))).toBe(true)
})
