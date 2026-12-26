import { afterAll, beforeAll, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Worker, type MessagePort } from 'node:worker_threads'
import { Deferred, Effect, Exit, Fiber, Logger, Result, Schedule, Schema, Scope } from 'effect'
import { TestClock } from 'effect/testing'
import { MarketChangeReason, type MarketChangedWakeup } from '../../execution/events'

import { KafkaBootstrapTimestampPolicy } from './bootstrap'
import { nativeArrivalEpochFixture } from './native-arrival.test-support'
import {
  makeThreadedKafkaProjection,
  type ProjectionWorkerOptions,
  type ProjectionWorkerRequest,
  type ProjectionWorkerResponse,
} from './worker'
import { projectionWorkerProgram, serveProjectionWorker } from './market-projection-worker'
import { streamingFixture } from '../../testing/streaming-market-fixture'
import { KafkaMarketFailure, type KafkaProjectionTransportFactory } from './kafka'
import {
  constructStreamingSnapshot,
  hftOfiBucketsForSnapshot,
  isOwnedMarketSnapshot,
  trailing5sTradeBucketsForSnapshot,
} from './snapshot'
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
      // Keep this data parity test independent of worker scheduling. The Bun deadline still bounds
      // real I/O. The cancellation and readiness tests below exercise the two production timers.
    ).pipe(Effect.provide(TestClock.layer())),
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
        const rejectedSnapshot = yield* projection.readSnapshot(request).pipe(Effect.result)
        if (Result.isSuccess(rejectedSnapshot))
          throw new Error('Incomplete source window must be rejected by readSnapshot')
        expect(rejectedSnapshot.failure).toMatchObject({
          _tag: 'IntradaySnapshotFailure',
          reason: rejected.failure.reason,
          message: rejected.failure.message,
          facts: rejected.failure.facts,
        })
      }),
    ),
  )
}, 10_000)

test('readSnapshot builds bit-identical owned snapshots across the worker boundary in a single pass', async () => {
  const fixture = setup('fixture')
  const expected = streamingFixture()
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const projection = yield* fixture.projection
        const snapshot = yield* projection.readSnapshot(expected.query)
        expect(isOwnedMarketSnapshot(snapshot)).toBe(true)
        expect(snapshot.manifest).toEqual(expected.snapshot.manifest)
        expect(snapshot.manifest.snapshotId).toBe(expected.snapshot.manifest.snapshotId)
        expect(snapshot.manifest.contentHash).toBe(expected.snapshot.manifest.contentHash)
        expect(snapshot.manifest.barsContentHash).toBe(expected.snapshot.manifest.barsContentHash)
        expect(snapshot.manifest.quotesContentHash).toBe(expected.snapshot.manifest.quotesContentHash)
        expect(snapshot.manifest.tradesContentHash).toBe(expected.snapshot.manifest.tradesContentHash)
        expect(hftOfiBucketsForSnapshot(snapshot)).toEqual(hftOfiBucketsForSnapshot(expected.snapshot))
        expect(trailing5sTradeBucketsForSnapshot(snapshot)).toEqual(
          trailing5sTradeBucketsForSnapshot(expected.snapshot),
        )
        const rows = Result.getOrThrow(persistIntradayRecordRows(snapshot))
        expect(rows).toEqual(Result.getOrThrow(persistIntradayRecordRows(expected.snapshot)))
        expect(Result.getOrThrow(reproduceStreamingSnapshot(snapshot.manifest, rows))).toEqual(snapshot)
      }),
    ).pipe(Effect.provide(TestClock.layer())),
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

test('shutdown racing with worker restart terminates any newly spawned worker without leaking an orphan', async () => {
  const created: Array<{ readonly worker: Worker; terminated: number }> = []
  const makeFakeWorker = (emitReady: boolean) => {
    const emitter = new EventEmitter()
    const record = { terminated: 0, threadId: created.length + 1 }
    const fake = Object.assign(emitter, {
      postMessage: (message: ProjectionWorkerRequest) => {
        if (message.operation === 'status') {
          queueMicrotask(() =>
            fake.emit('message', {
              _tag: 'Status',
              id: message.id,
              value: { epoch: `epoch-${created.length}`, ready: true, sequence: 0, bootstrapDeadlineAtMs: null },
            } satisfies ProjectionWorkerResponse),
          )
        }
        if (message.operation === 'stop') {
          queueMicrotask(() =>
            fake.emit('message', { _tag: 'Stopped', id: message.id } satisfies ProjectionWorkerResponse),
          )
        }
      },
      terminate: async () => {
        record.terminated += 1
        record.threadId = -1
        return 0
      },
    }) as unknown as Worker
    Object.defineProperty(fake, 'threadId', {
      get: () => record.threadId,
      enumerable: true,
    })
    const entry = {
      worker: fake,
      get terminated() {
        return record.terminated
      },
    }
    created.push(entry)
    if (emitReady) {
      queueMicrotask(() =>
        fake.emit('message', {
          _tag: 'Ready',
          value: { epoch: `epoch-${created.length}`, ready: true, sequence: 0, bootstrapDeadlineAtMs: null },
        } satisfies ProjectionWorkerResponse),
      )
    }
    return fake
  }
  await Effect.runPromise(
    Effect.gen(function* () {
      const scope = yield* Scope.make()
      let spawnCount = 0
      let triggerCloseDuringSecondSpawn: (() => void) | undefined
      const secondSpawned = yield* Deferred.make<void>()
      const projection = yield* makeThreadedKafkaProjection(options, () => {
        spawnCount += 1
        if (spawnCount === 1) return makeFakeWorker(true)
        // Simulate shutdown racing right as the restart fiber invokes spawn()!
        triggerCloseDuringSecondSpawn?.()
        Deferred.doneUnsafe(secondSpawned, Exit.void)
        return makeFakeWorker(false)
      }).pipe(Effect.provideService(Scope.Scope, scope))
      expect((yield* projection.status).ready).toBe(true)
      const runFork = Effect.runForkWith(yield* Effect.context<never>())
      let closeFiber: Fiber.Fiber<void> | undefined
      triggerCloseDuringSecondSpawn = () => {
        closeFiber = runFork(Scope.close(scope, Exit.void))
      }
      // Crash worker #1 to trigger the restart fiber.
      ;(created[0]!.worker as unknown as EventEmitter).emit('error', new Error('worker crashed'))
      yield* Deferred.await(secondSpawned)
      if (closeFiber !== undefined) yield* Fiber.join(closeFiber)
      else yield* Scope.close(scope, Exit.void)
      expect(created).toHaveLength(2)
      expect(created[0]!.terminated).toBeGreaterThanOrEqual(1)
      expect(created[1]!.terminated).toBeGreaterThanOrEqual(1)
      expect(created[1]!.worker.threadId).toBe(-1)
    }).pipe(Effect.provide(Logger.layer([]))),
  )
})

test('child projectionWorkerProgram recovers from dropped market-changed-ack and memory-ack via bounded timeouts', async () => {
  const frames: ProjectionWorkerResponse[] = []
  const portEmitter = new EventEmitter()
  const fakePort = Object.assign(portEmitter, {
    postMessage: (reply: ProjectionWorkerResponse) => {
      frames.push(reply)
    },
  }) as unknown as MessagePort
  let invalidateTransport: ((cause: unknown) => void) | undefined
  const transportFactory: KafkaProjectionTransportFactory = () => {
    let closed = false
    let pendingNext: ((res: IteratorResult<never>) => void) | undefined
    return {
      offsets: async (topics) => topics.map((topic) => ({ topic, partition: 0, offset: '0' })),
      consume: async (pos, invalidated) => {
        invalidateTransport = invalidated
        return {
          queuedRecords: () => 0,
          drainedPositions: () => pos,
          [Symbol.asyncIterator]: () => ({
            next: () =>
              new Promise((resolve) => {
                if (closed) resolve({ done: true, value: undefined })
                else pendingNext = resolve
              }),
            return: async () => {
              closed = true
              pendingNext?.({ done: true, value: undefined })
              return { done: true, value: undefined }
            },
          }),
        }
      },
      close: async () => {
        closed = true
        pendingNext?.({ done: true, value: undefined })
        return { _tag: 'Closed' as const }
      },
    }
  }
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fiber = yield* projectionWorkerProgram(options, fakePort, transportFactory, {
          marketHintMs: 5_000,
          memoryMs: 30_000,
        }).pipe(Effect.forkChild({ startImmediately: true }))
        // Wait for initial hint + initial memory frame (neither acknowledged!).
        yield* TestClock.adjust('1 second')
        const initialHints = frames.filter((f) => f._tag === 'MarketChanged')
        const initialMemory = frames.filter((f) => f._tag === 'Memory')
        expect(initialHints.length).toBeGreaterThanOrEqual(1)
        expect(initialMemory).toHaveLength(1)
        // Trigger a new hint (Recovery) while the first hint is stuck awaiting its dropped ack!
        invalidateTransport?.(new Error('trigger recovery hint'))
        yield* TestClock.adjust('100 millis')
        // Still waiting on the dropped ack for hint 1.
        expect(frames.filter((f) => f._tag === 'MarketChanged')).toHaveLength(initialHints.length)
        // Advance past marketHintMs (5s) WITHOUT sending market-changed-ack; Recovery hint must unblock and send!
        yield* TestClock.adjust('6 seconds')
        const afterHintTimeout = frames.filter((f) => f._tag === 'MarketChanged')
        expect(afterHintTimeout.length).toBeGreaterThan(initialHints.length)
        // Advance past memoryMs (30s) WITHOUT sending memory-ack; Memory telemetry must resume!
        yield* TestClock.adjust('35 seconds')
        const afterMemoryTimeout = frames.filter((f) => f._tag === 'Memory')
        expect(afterMemoryTimeout.length).toBeGreaterThan(1)
        yield* Fiber.interrupt(fiber)
      }),
    ).pipe(Effect.provide(TestClock.layer()), Effect.provide(Logger.layer([]))),
  )
})

test('serveProjectionWorker serializes stop until in-flight read finalizes before running close', async () => {
  const order: string[] = []
  const portEmitter = new EventEmitter()
  const replies: ProjectionWorkerResponse[] = []
  const fakePort = Object.assign(portEmitter, {
    postMessage: (reply: ProjectionWorkerResponse) => {
      replies.push(reply)
    },
  }) as unknown as MessagePort
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const readEntered = yield* Deferred.make<void>()
        const releaseReadTeardown = yield* Deferred.make<void>()
        const fakeProjection = {
          status: Effect.succeed({ epoch: 'e1', ready: true, sequence: 0, bootstrapDeadlineAtMs: null }),
          check: Effect.void,
          hasEntryFeature: () => Effect.succeed(true),
          read: Deferred.succeed(readEntered, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() =>
              Deferred.await(releaseReadTeardown).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    order.push('read-finalized')
                  }),
                ),
              ),
            ),
          ),
          readForLiquidation: Effect.die('unused'),
          startWakeups: () => Effect.die('unused'),
        } as unknown as Parameters<typeof serveProjectionWorker>[0]
        const close = Effect.sync(() => {
          order.push('close-ran')
        })
        const server = yield* serveProjectionWorker(fakeProjection, close, fakePort).pipe(
          Effect.forkChild({ startImmediately: true }),
        )
        yield* Effect.yieldNow
        portEmitter.emit('message', { id: 1, operation: 'read', query } satisfies ProjectionWorkerRequest)
        yield* Deferred.await(readEntered)
        portEmitter.emit('message', { id: 2, operation: 'stop' } satisfies ProjectionWorkerRequest)
        for (let i = 0; i < 10; i++) yield* Effect.yieldNow
        // Close MUST NOT have run yet while the in-flight read is still finalizing!
        expect(order).toEqual([])
        yield* Deferred.succeed(releaseReadTeardown, undefined)
        while (!replies.some((r) => r._tag === 'Stopped')) yield* Effect.yieldNow
        expect(order).toEqual(['read-finalized', 'close-ran'])
        yield* Fiber.interrupt(server)
      }),
    ).pipe(Effect.provide(Logger.layer([]))),
  )
})

test('awaitReady times out cleanly and terminates a worker that never emits Ready', async () => {
  const emitter = new EventEmitter()
  let terminated = false
  let threadId = 1
  const fakeWorker = Object.assign(emitter, {
    postMessage: () => {},
    terminate: async () => {
      terminated = true
      threadId = -1
      return 0
    },
  }) as unknown as Worker
  Object.defineProperty(fakeWorker, 'threadId', { get: () => threadId })
  await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.scoped(makeThreadedKafkaProjection(options, () => fakeWorker)).pipe(
        Effect.result,
        Effect.forkChild({ startImmediately: true }),
      )
      yield* TestClock.adjust(`${options.kafka.operationTimeoutMs * 5} millis`)
      const outcome = yield* Fiber.join(fiber)
      expect(outcome).toMatchObject({
        _tag: 'Failure',
        failure: { _tag: 'KafkaMarketFailure', message: 'Kafka projection thread startup timed out' },
      })
      expect(terminated).toBe(true)
      expect(fakeWorker.threadId).toBe(-1)
    }).pipe(Effect.provide(TestClock.layer()), Effect.provide(Logger.layer([]))),
  )
})
