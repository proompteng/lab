import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { Deferred, Effect, Exit, Fiber, Result, Schedule, Schema, Scope } from 'effect'
import { TestClock } from 'effect/testing'
import { MarketChangeReason, type MarketChangedWakeup } from '../../execution/events'

import { KafkaBootstrapTimestampPolicy } from './bootstrap'
import { nativeArrivalEpochFixture } from './native-arrival.test-support'
import { makeThreadedKafkaProjection, type ProjectionWorkerOptions } from './worker'
import { streamingFixture } from '../../testing/streaming-market-fixture'
import { KafkaMarketFailure } from './kafka'
import { constructStreamingSnapshot } from './snapshot'
import { persistIntradayRecordRows } from '../intraday/verification'
import { reproduceStreamingSnapshot } from './replay'

let directory: string
beforeAll(async () => {
  directory = await mkdtemp(join(import.meta.dir, '.worker-test-'))
  const built = await Bun.build({
    entrypoints: [join(import.meta.dir, 'worker.test-support.ts')],
    outdir: directory,
    target: 'node',
    external: ['@platformatic/kafka'],
  })
  if (!built.success) throw new AggregateError(built.logs, 'Projection worker fixture could not build')
})
afterAll(async () => {
  if (directory !== undefined) await rm(directory, { recursive: true, force: true })
})

const options: ProjectionWorkerOptions = {
  kafka: {
    brokers: ['unused:9092'],
    username: 'test',
    password: 'unused',
    groupPrefix: 'test',
    operationTimeoutMs: 500,
    bootstrapTimeoutMs: 5000,
    timestampPolicy: KafkaBootstrapTimestampPolicy.ProducerClock,
  },
  sourceRevision: nativeArrivalEpochFixture.build.sourceRevision,
  sources: nativeArrivalEpochFixture.sources,
}
const setup = (
  mode: 'consume' | 'hang' | 'fail' | 'fixture' | 'readiness' | 'malformed-readiness' = 'consume',
  failAck = false,
) => {
  const shared = new SharedArrayBuffer(64)
  const signals = new Int32Array(shared)
  const times = new BigInt64Array(shared, 32)
  let worker: Worker | undefined
  let spawns = 0
  return {
    get spawns() {
      return spawns
    },
    signals,
    times,
    get worker() {
      return worker
    },
    projection: makeThreadedKafkaProjection(options, () => {
      worker = new Worker(join(directory, 'worker.test-support.js'), {
        workerData: { signals: shared, mode, instance: spawns++ },
      })
      if (failAck && spawns === 1) {
        const send = worker.postMessage.bind(worker)
        worker.postMessage = (message: unknown, transferList) => {
          if (Schema.is(Schema.Struct({ operation: Schema.Literal('market-changed-ack') }))(message))
            throw new Error('Injected sender exit during IPC acknowledgement')
          send(message, transferList)
        }
      }
      return worker
    }),
  }
}

const query = streamingFixture().query

test('an invalid market hint sequence fails closed before starting the publisher', async () => {
  const fixture = setup('malformed-readiness')
  const result = await Effect.runPromise(Effect.scoped(fixture.projection).pipe(Effect.result))
  expect(result).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'KafkaMarketFailure', message: 'Kafka projection returned an invalid market change hint' },
  })
  expect(fixture.worker?.threadId).toBe(-1)
}, 10_000)

test('a two-minute scheduling outage keeps source reads healthy and retries exact bytes after cancellable deadlines', async () => {
  const fixture = setup('readiness')
  const events: MarketChangedWakeup[] = []
  let available = false
  let cancellations = 0
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const projection = yield* fixture.projection
        yield* Effect.gen(function* () {
          const started = yield* Deferred.make<void>()
          const ack = yield* Effect.callback<void>((resume) => {
            const received = (reply: unknown) => {
              if (Schema.is(Schema.TaggedStruct('MarketChangedAcknowledged', {}))(reply)) resume(Effect.void)
            }
            fixture.worker?.on('message', received)
            return Effect.sync(() => {
              fixture.worker?.off('message', received)
            })
          }).pipe(Effect.forkScoped)
          yield* projection.startWakeups((event) =>
            Effect.gen(function* () {
              events.push(event)
              yield* Deferred.succeed(started, undefined)
              if (!available)
                return yield* Effect.never.pipe(
                  Effect.ensuring(
                    Effect.sync(() => {
                      cancellations++
                    }),
                  ),
                )
            }),
          )
          yield* Deferred.await(started)
          yield* TestClock.adjust('2 minutes')
          expect(cancellations).toBeGreaterThan(0)
          expect(events.length).toBeLessThan(12)
          expect(Atomics.load(fixture.signals, 0)).toBe(0)
          expect((yield* projection.status).ready).toBe(true)
          available = true
          yield* TestClock.adjust('30 seconds')
          yield* Fiber.join(ack)
          expect(events).toEqual(Array.from({ length: events.length }, () => events[0]))
          expect(Atomics.load(fixture.signals, 0)).toBe(1)
        }).pipe(Effect.provide(TestClock.layer()))
      }),
    ),
  )
}, 10_000)

test('market handoff crosses the isolated worker and acknowledges only completed durable scheduling', async () => {
  const fixture = setup('readiness')
  const events: MarketChangedWakeup[] = []
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const projection = yield* fixture.projection
        const started = yield* Deferred.make<void>()
        const complete = yield* Deferred.make<void>()
        yield* projection.startWakeups((event) =>
          Effect.gen(function* () {
            events.push(event)
            yield* Deferred.succeed(started, undefined)
            yield* Deferred.await(complete)
          }),
        )
        yield* Deferred.await(started)
        expect(Atomics.load(fixture.signals, 0)).toBe(0)
        yield* Deferred.succeed(complete, undefined)
        yield* Effect.sync(() => Atomics.load(fixture.signals, 0)).pipe(
          Effect.repeat({ until: (value) => value === 1, schedule: Schedule.spaced('1 millis') }),
          Effect.timeout('1 second'),
        )
        expect(events).toHaveLength(1)
        expect(events[0]).toMatchObject({
          producerId: expect.any(String),
          sequence: 5,
          reason: MarketChangeReason.Data,
        })
      }),
    ),
  )
}, 10_000)
const cancelled = (signals: Int32Array) =>
  Effect.sync(() => Atomics.load(signals, 5)).pipe(
    Effect.repeat({ until: (value) => value === 1, schedule: Schedule.spaced('1 millis') }),
    Effect.timeout('1 second'),
  )

test('a query-owned native cut reproduces the same snapshot and complete source rows', async () => {
  const fixture = setup('fixture')
  const expected = streamingFixture()
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const projection = yield* fixture.projection
        expect(
          yield* projection.hasEntryFeature({
            ...expected.query,
            rangeEndAt: new Date(Date.parse(expected.query.rangeEndAt) + 60_000).toISOString(),
            observedAt: new Date(Date.parse(expected.query.observedAt) + 60_000).toISOString(),
          }),
        ).toBe(false)
        expect(
          yield* projection.hasEntryFeature({
            ...expected.query,
            observedAt: new Date(
              Date.parse(expected.query.observedAt) + expected.query.maximumQuoteAgeMs + 1_000,
            ).toISOString(),
          }),
        ).toBe(false)
        expect(yield* projection.hasEntryFeature(expected.query)).toBe(true)
        expect((yield* projection.status).sequence).toBe(0)
        const cut = yield* projection.read(expected.query)
        const snapshot = Result.getOrThrow(constructStreamingSnapshot(cut, expected.query))
        expect(snapshot.manifest).toEqual(expected.snapshot.manifest)
        const rows = Result.getOrThrow(persistIntradayRecordRows(snapshot))
        expect(rows).toEqual(Result.getOrThrow(persistIntradayRecordRows(expected.snapshot)))
        expect(Result.getOrThrow(reproduceStreamingSnapshot(snapshot.manifest, rows))).toEqual(snapshot)
        expect([...cut.projection.quoteHistory.values()].every((history) => history.length <= 1)).toBe(true)
        const copiedBars = cut.projection.bars
        if (!(copiedBars instanceof Map)) throw new Error('Transferred projection must retain native Maps')
        copiedBars.clear()
        const next = yield* projection.read(expected.query)
        expect(Result.getOrThrow(constructStreamingSnapshot(next, expected.query)).manifest).toEqual(
          expected.snapshot.manifest,
        )
      }),
    ),
  )
}, 10_000)

test('rejected queries retain their snapshot reason and facts across the worker boundary', async () => {
  const fixture = setup('fixture')
  const expected = streamingFixture()
  const request = {
    ...expected.query,
    rangeStartAt: new Date(Date.parse(expected.query.rangeStartAt) - 60_000).toISOString(),
  }
  const rejected = constructStreamingSnapshot(expected.cut, request)
  if (Result.isSuccess(rejected)) throw new Error('Earlier source window must fail the fixture')
  expect(rejected.failure.facts).toBeDefined()
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const projection = yield* fixture.projection
        const actual = yield* projection.read(request).pipe(Effect.result)
        if (Result.isSuccess(actual)) throw new Error('Incomplete source window must be rejected by the owner')
        expect(actual.failure).toMatchObject({
          _tag: 'IntradaySnapshotFailure',
          reason: rejected.failure.reason,
          message: rejected.failure.message,
          facts: rejected.failure.facts,
        })
      }),
    ),
  )
}, 10_000)

test('native Webull ingestion advances while the controller event loop is blocked and seals its evidence', async () => {
  const fixture = setup()
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const projection = yield* fixture.projection
        Atomics.store(fixture.signals, 0, 1)
        // Only an independent ingestion thread can acknowledge arrival while this event loop is blocked.
        expect(Atomics.wait(fixture.signals, 1, 0, 1500)).not.toBe('timed-out')
        expect(Atomics.load(fixture.signals, 6)).toBe(1)
        expect(Atomics.load(fixture.signals, 7)).toBe(1)
        const sent = Number(Atomics.load(fixture.times, 0))
        const available = Number(Atomics.load(fixture.times, 1))
        expect(available).toBeGreaterThanOrEqual(sent)
        expect(available - sent).toBeLessThan(500)
        yield* projection.status.pipe(
          Effect.repeat({ until: (value) => value.ready, schedule: Schedule.spaced('10 millis') }),
        )
        yield* projection.check
        const rejected = yield* projection.read(query).pipe(Effect.result)
        expect(Result.isFailure(rejected)).toBe(true)
      }),
    ),
  )
  expect(Atomics.load(fixture.signals, 2)).toBe(1)
  expect(Atomics.load(fixture.signals, 3)).toBe(1)
  expect(Atomics.load(fixture.signals, 4)).toBe(1)
}, 10_000)

test('interruption cancels the remote read while keeping the projection available', async () => {
  const fixture = setup('hang')
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const projection = yield* fixture.projection
        const reading = yield* projection.read(query).pipe(Effect.forkChild)
        yield* Effect.sleep('30 millis')
        yield* Fiber.interrupt(reading)
        yield* cancelled(fixture.signals)
        expect((yield* projection.status).failure).toBeUndefined()
      }),
    ),
  )
}, 10_000)

test('a request deadline cancels remote work and reports a failure', async () => {
  const fixture = setup('hang')
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const projection = yield* fixture.projection
        expect(Exit.isFailure(yield* Effect.exit(projection.read(query)))).toBe(true)
        yield* cancelled(fixture.signals)
        expect((yield* projection.status).failure).toBeUndefined()
      }),
    ),
  )
}, 10_000)

test('an established worker respawns on a quiet source and never reuses the failed source epoch', async () => {
  const fixture = setup('fixture')
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const projection = yield* fixture.projection
        const before = yield* projection.read(query)
        const first = fixture.worker
        if (first === undefined) throw new Error('Missing first projection worker')
        yield* Effect.promise(() => first.terminate())
        const recovered = yield* projection.status.pipe(
          Effect.repeat({
            until: (status) => status.ready && status.epoch !== before.projection.epoch,
            schedule: Schedule.spaced('1 millis'),
          }),
          Effect.timeout('3 seconds'),
        )
        expect(recovered.epoch).not.toBe(before.projection.epoch)
        expect(yield* projection.hasEntryFeature(query)).toBe(true)
        expect((yield* projection.read(query)).projection.epoch).toBe(recovered.epoch)
        expect(fixture.spawns).toBe(2)
        expect(first.threadId).toBe(-1)
      }),
    ),
  )
}, 10_000)

test('shutdown fails in-flight and subsequent entry feature probes immediately without false readiness', async () => {
  const hanging = setup('hang')
  await Effect.runPromise(
    Effect.gen(function* () {
      const scope = yield* Scope.make()
      const projection = yield* hanging.projection.pipe(Effect.provideService(Scope.Scope, scope))
      const inFlight = yield* projection.hasEntryFeature(query).pipe(Effect.result, Effect.forkChild)
      yield* Effect.sync(() => Atomics.load(hanging.signals, 6)).pipe(
        Effect.repeat({ until: (value) => value === 1, schedule: Schedule.spaced('1 millis') }),
        Effect.timeout('1 second'),
      )
      const started = Date.now()
      yield* Scope.close(scope, Exit.void)
      const outcome = yield* Fiber.join(inFlight)
      expect(Date.now() - started).toBeLessThan(options.kafka.operationTimeoutMs)
      expect(outcome).toMatchObject({
        _tag: 'Failure',
        failure: { _tag: 'KafkaMarketFailure', message: 'Kafka projection thread is stopped' },
      })
      const afterShutdown = yield* projection.hasEntryFeature(query).pipe(Effect.result)
      expect(afterShutdown).toMatchObject({
        _tag: 'Failure',
        failure: { _tag: 'KafkaMarketFailure', message: 'Kafka projection thread is stopped' },
      })
      expect((yield* projection.status).ready).toBe(false)
    }),
  )
}, 10_000)

test('an ACK race after durable acceptance cannot strand replacement worker hints', async () => {
  const fixture = setup('readiness', true)
  const events: MarketChangedWakeup[] = []
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const projection = yield* fixture.projection
        const done = yield* Deferred.make<void>()
        yield* projection.startWakeups((event) =>
          Effect.gen(function* () {
            events.push(event)
            if (events.length === 2) yield* Deferred.succeed(done, undefined)
          }),
        )
        yield* Deferred.await(done).pipe(Effect.timeout('3 seconds'))
        expect(events).toHaveLength(2)
        expect(events[0]?.eventId).not.toBe(events[1]?.eventId)
        expect(events[0]?.producerId).not.toBe(events[1]?.producerId)
        expect(fixture.spawns).toBe(2)
      }),
    ),
  )
}, 10_000)

test('a retained hint survives sender crash during ingress outage before a quiet replacement hint', async () => {
  const fixture = setup('readiness')
  const events: MarketChangedWakeup[] = []
  let available = false
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const projection = yield* fixture.projection
        const began = yield* Deferred.make<void>()
        const done = yield* Deferred.make<void>()
        yield* projection.startWakeups((event) =>
          Effect.gen(function* () {
            events.push(event)
            yield* Deferred.succeed(began, undefined)
            if (!available) return yield* new KafkaMarketFailure({ operation: 'read', message: 'ingress unavailable' })
            if (event.producerId !== events[0]?.producerId) yield* Deferred.succeed(done, undefined)
          }),
        )
        yield* Deferred.await(began)
        const first = fixture.worker
        if (first === undefined) throw new Error('Missing first projection worker')
        yield* Effect.promise(() => first.terminate())
        yield* projection.status.pipe(
          Effect.repeat({
            until: (status) => status.ready && fixture.spawns === 2,
            schedule: Schedule.spaced('1 millis'),
          }),
          Effect.timeout('3 seconds'),
        )
        available = true
        yield* Deferred.await(done).pipe(Effect.timeout('4 seconds'))
        const original = JSON.stringify(events[0])
        expect(events.slice(0, -1).every((event) => JSON.stringify(event) === original)).toBe(true)
        expect(events.at(-1)?.producerId).not.toBe(events[0]?.producerId)
        expect(first.threadId).toBe(-1)
      }),
    ),
  )
}, 10_000)

test('startup failure propagates and releases the worker', async () => {
  const fixture = setup('fail')
  expect(Exit.isFailure(await Effect.runPromiseExit(Effect.scoped(fixture.projection)))).toBe(true)
  expect(fixture.worker?.threadId).toBe(-1)
}, 10_000)

test('live projection refuses an over-budget IEX roster before connecting', async () => {
  const symbols = Array.from({ length: 31 }, (_, i) => 'SYM' + i)
  const projection = makeThreadedKafkaProjection({
    ...options,
    sources: [{ ...options.sources[0], symbols }],
  })
  const failure = await Effect.runPromise(projection.pipe(Effect.scoped, Effect.flip))
  expect(failure).toMatchObject({ _tag: 'KafkaMarketFailure', operation: 'connect', retryable: false })
})
