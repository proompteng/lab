import { makePostgresFixture, postgresQueryFixture } from '../testing/postgres-fixture.test-support'
import { expect, test } from 'bun:test'
import { PgClient } from '@effect/sql-pg'
import { Cause, Effect, Exit, Fiber, Result, Stream } from 'effect'
import { Reactivity } from 'effect/reactivity'
import { TestClock } from 'effect/testing'

import { canonicalJsonV1Result } from '../hash'
import {
  decodeNativeArrivalChunk,
  makeNativeArrivalChunk,
  nativeArrival,
  NativeArrivalCaptureError,
} from '../market-data/streaming/native-arrival'
import {
  nativeArrivalEpochFixture as epoch,
  nativeArrivalObservationFixture as observation,
} from '../market-data/streaming/native-arrival.test-support'
import type { NativeArrivalEnd } from '../market-data/streaming/native-arrival-journal'
import { makeNativeArrivalStore, streamNativeArrivalChunkPage } from './native-arrival-postgres'
import { nativeArrivalPostgresFailure } from './native-arrival-postgres.test-support'

const endFixture = (lastChunkHash: string | null = null): NativeArrivalEnd => ({
  captureId: epoch.captureId,
  status: 'STOPPED',
  observedConsumerSequence: lastChunkHash === null ? 0 : 1,
  durableConsumerSequence: lastChunkHash === null ? 0 : 1,
  lastChunkHash,
  reason: null,
  consumerScopeCompleted: true,
})

test.each([
  ['57P03', 'failure', 'UnknownError', true],
  ['57P03', 'defect', 'UnknownError', true],
  ['57P03', 'wrapped', 'UnknownError', true],
  ['57P03', 'mixed', 'UnknownError', false],
  ['57P03', 'interruption', 'UnknownError', false],
  ['08006', 'failure', 'ConnectionError', true],
  ['08006', 'defect', 'ConnectionError', true],
  ['08006', 'wrapped', 'ConnectionError', true],
  ['57014', 'failure', 'StatementTimeoutError', true],
  ['57014', 'defect', 'StatementTimeoutError', true],
  ['57014', 'wrapped', 'StatementTimeoutError', true],
  ['57P01', 'failure', 'UnknownError', false],
  ['XX000', 'failure', 'UnknownError', false],
  ['42501', 'failure', 'AuthorizationError', false],
  ['42501', 'wrapped', 'AuthorizationError', false],
  ['28P01', 'failure', 'AuthenticationError', false],
  ['23505', 'failure', 'UniqueViolation', false],
] as const)(
  'driver SQLSTATE %s %s preserves cancellable end recovery',
  async (code, termination, reason, retryable) => {
    const refused = await Effect.runPromise(nativeArrivalPostgresFailure(code))
    expect(refused.reason._tag).toBe(reason)
    expect(refused.reason.cause).toMatchObject({ code })
    const unrelated = new Error('unrelated archive defect')
    let attempts = 0
    const exit = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* makePostgresFixture({
            acquirer: Effect.die('The refusal fixture never connects to PostgreSQL'),
            compiler: PgClient.makeCompiler(undefined, false),
            spanAttributes: [],
          })
          const sql = new Proxy(client, {
            get(target, property, receiver) {
              if (property !== 'withTransaction') return Reflect.get(target, property, receiver)
              return () =>
                Effect.suspend(() => {
                  attempts++
                  return termination === 'defect'
                    ? Effect.die(refused)
                    : termination === 'wrapped'
                      ? Effect.fail(new NativeArrivalCaptureError({ message: 'seal write failed', cause: refused }))
                      : termination === 'mixed'
                        ? Effect.failCause(
                            Cause.fromReasons([Cause.makeDieReason(refused), Cause.makeDieReason(unrelated)]),
                          )
                        : termination === 'interruption'
                          ? Effect.interrupt
                          : Effect.fail(refused)
                })
            },
          })
          const end = yield* makeNativeArrivalStore(sql).end(endFixture()).pipe(Effect.forkChild)
          yield* TestClock.adjust('30 seconds')
          if (retryable) {
            expect(end.pollUnsafe()).toBeUndefined()
            yield* Fiber.interrupt(end)
          }
          return yield* Fiber.await(end)
        }),
      ).pipe(Effect.provide(Reactivity.layer), Effect.provide(TestClock.layer())),
    )
    if (retryable) {
      expect(attempts).toBeGreaterThan(1)
      expect(attempts).toBeLessThan(15)
    } else expect(attempts).toBe(1)
    if (Exit.isSuccess(exit)) throw new Error('The refused end unexpectedly succeeded')
    if (retryable || termination === 'interruption') expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true)
    else if (termination === 'mixed')
      expect(exit.cause.reasons.map((item) => (item._tag === 'Die' ? item.defect : undefined))).toEqual([
        refused,
        unrelated,
      ])
    else
      expect(Cause.squash(exit.cause)).toMatchObject({
        _tag: 'NativeArrivalCaptureError',
        cause: termination === 'wrapped' ? { _tag: 'NativeArrivalCaptureError', cause: refused } : refused,
      })
  },
)

test('end recovery preserves unrelated defects without retrying', async () => {
  const unrelated = new Error('unexpected seal defect')
  let attempts = 0
  const exit = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* makePostgresFixture({
          acquirer: Effect.die('The defect fixture never connects to PostgreSQL'),
          compiler: PgClient.makeCompiler(undefined, false),
          spanAttributes: [],
        })
        const sql = new Proxy(client, {
          get(target, property, receiver) {
            if (property !== 'withTransaction') return Reflect.get(target, property, receiver)
            return () =>
              Effect.suspend(() => {
                attempts++
                return Effect.die(unrelated)
              })
          },
        })
        const end = yield* makeNativeArrivalStore(sql).end(endFixture()).pipe(Effect.forkChild)
        yield* TestClock.adjust('30 seconds')
        return yield* Fiber.await(end)
      }),
    ).pipe(Effect.provide(Reactivity.layer), Effect.provide(TestClock.layer())),
  )
  expect(attempts).toBe(1)
  expect(Exit.isFailure(exit)).toBe(true)
  if (Exit.isFailure(exit)) {
    expect(exit.cause.reasons.some((item) => item._tag === 'Die' && item.defect === unrelated)).toBe(true)
  }
})

test.each([
  ['57P03', 'failure', 'UnknownError', true],
  ['57P03', 'defect', 'UnknownError', true],
  ['57P03', 'wrapped', 'UnknownError', true],
  ['57P03', 'mixed', 'UnknownError', false],
  ['57P03', 'interruption', 'UnknownError', false],
  ['08006', 'failure', 'ConnectionError', true],
  ['57014', 'failure', 'StatementTimeoutError', true],
  ['57P01', 'failure', 'UnknownError', false],
  ['XX000', 'failure', 'UnknownError', false],
  ['42501', 'failure', 'AuthorizationError', false],
  ['42501', 'wrapped', 'AuthorizationError', false],
  ['28P01', 'failure', 'AuthenticationError', false],
  ['23505', 'failure', 'UniqueViolation', false],
] as const)(
  'driver SQLSTATE %s %s preserves cancellable append recovery',
  async (code, termination, reason, retryable) => {
    const refused = await Effect.runPromise(nativeArrivalPostgresFailure(code))
    expect(refused.reason._tag).toBe(reason)
    expect(refused.reason.cause).toMatchObject({ code })
    const unrelated = new Error('unrelated archive defect')
    let attempts = 0
    const exit = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* makePostgresFixture({
            acquirer: Effect.die('The refusal fixture never connects to PostgreSQL'),
            compiler: PgClient.makeCompiler(undefined, false),
            spanAttributes: [],
          })
          const sql = new Proxy(client, {
            get(target, property, receiver) {
              if (property !== 'withTransaction') return Reflect.get(target, property, receiver)
              return () =>
                Effect.suspend(() => {
                  attempts++
                  return termination === 'defect'
                    ? Effect.die(refused)
                    : termination === 'wrapped'
                      ? Effect.fail(
                          new NativeArrivalCaptureError({ message: 'readiness write failed', cause: refused }),
                        )
                      : termination === 'mixed'
                        ? Effect.failCause(
                            Cause.fromReasons([Cause.makeDieReason(refused), Cause.makeDieReason(unrelated)]),
                          )
                        : termination === 'interruption'
                          ? Effect.interrupt
                          : Effect.fail(refused)
                })
            },
          })
          const chunk = Result.getOrThrow(
            makeNativeArrivalChunk(epoch, 0, null, [nativeArrival(epoch, observation(1))]),
          )
          const append = yield* makeNativeArrivalStore(sql).append([chunk]).pipe(Effect.forkChild)
          yield* TestClock.adjust('2 minutes')
          if (retryable) {
            expect(append.pollUnsafe()).toBeUndefined()
            yield* Fiber.interrupt(append)
          }
          return yield* Fiber.await(append)
        }),
      ).pipe(Effect.provide(Reactivity.layer), Effect.provide(TestClock.layer())),
    )
    if (retryable) {
      expect(attempts).toBeGreaterThan(1)
      expect(attempts).toBeLessThan(12)
    } else expect(attempts).toBe(1)
    if (Exit.isSuccess(exit)) throw new Error('The refused append unexpectedly succeeded')
    if (retryable || termination === 'interruption') expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true)
    else if (termination === 'mixed')
      expect(exit.cause.reasons.map((reason) => (reason._tag === 'Die' ? reason.defect : undefined))).toEqual([
        refused,
        unrelated,
      ])
    else
      expect(Cause.squash(exit.cause)).toMatchObject({
        _tag: 'NativeArrivalCaptureError',
        cause: termination === 'wrapped' ? { _tag: 'NativeArrivalCaptureError', cause: refused } : refused,
      })
  },
)

test('native pages retrieve headers lazily and leave payload/epoch verification to the explicit decoder', async () => {
  const first = Result.getOrThrow(makeNativeArrivalChunk(epoch, 0, null, [nativeArrival(epoch, observation(1))]))
  const second = Result.getOrThrow(
    makeNativeArrivalChunk(epoch, 1, first.contentHash, [nativeArrival(epoch, observation(2))]),
  )
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* makePostgresFixture({
          acquirer: Effect.die('Native page tests never connect to PostgreSQL'),
          compiler: PgClient.makeCompiler(undefined, false),
          spanAttributes: [],
        })
        const corruptBodySql = new Proxy(client, {
          apply() {
            return Effect.succeed(
              [first, second].map((chunk, index) => ({
                content_hash: chunk.contentHash,
                header: Result.getOrThrow(canonicalJsonV1Result(chunk.header)),
                compressed: index === 0 ? chunk.compressed : Uint8Array.of(0),
              })),
            )
          },
        })
        const page = streamNativeArrivalChunkPage(corruptBodySql, epoch, -1)
        const consumed = yield* page.pipe(Stream.take(1), Stream.runCollect)
        expect(consumed).toEqual([first])
        const firstChunk = consumed[0] ?? expect.unreachable()
        expect(Result.getOrThrow(decodeNativeArrivalChunk(firstChunk, epoch))).toEqual([
          nativeArrival(epoch, observation(1)),
        ])
        expect(
          Result.isFailure(
            yield* page.pipe(
              Stream.mapEffect((chunk) => Effect.fromResult(decodeNativeArrivalChunk(chunk, epoch))),
              Stream.runCollect,
              Effect.result,
            ),
          ),
        ).toBe(true)
        const wrongEpoch = { ...epoch, bootstrap: { ...epoch.bootstrap, epoch: 'different-consumer' } }
        expect(Result.isFailure(decodeNativeArrivalChunk(firstChunk, wrongEpoch))).toBe(true)

        for (const badRow of [
          {
            content_hash: '0'.repeat(64),
            header: Result.getOrThrow(canonicalJsonV1Result(second.header)),
            compressed: second.compressed,
          },
          {
            content_hash: first.contentHash,
            header: Result.getOrThrow(canonicalJsonV1Result(first.header)),
            compressed: first.compressed,
          },
        ]) {
          const badHeaderSql = new Proxy(client, {
            apply() {
              return Effect.succeed([
                {
                  content_hash: first.contentHash,
                  header: Result.getOrThrow(canonicalJsonV1Result(first.header)),
                  compressed: first.compressed,
                },
                badRow,
              ])
            },
          })
          const lazyPage = streamNativeArrivalChunkPage(badHeaderSql, epoch, -1)
          expect(yield* lazyPage.pipe(Stream.take(1), Stream.runCollect)).toEqual([first])
          const failed =
            badRow.content_hash === first.contentHash
              ? yield* streamNativeArrivalChunkPage(badHeaderSql, epoch, 0).pipe(
                  Stream.take(1),
                  Stream.runCollect,
                  Effect.result,
                )
              : yield* lazyPage.pipe(Stream.runCollect, Effect.result)
          expect(Result.isFailure(failed)).toBe(true)
        }
      }),
    ).pipe(Effect.provide(Reactivity.layer)),
  )
})

const makeChunk = (ordinal: number, previousHash: string | null) =>
  Result.getOrThrow(
    makeNativeArrivalChunk(epoch, ordinal, previousHash, [nativeArrival(epoch, observation(ordinal + 1))]),
  )

const makeInMemoryArrivalSql = () => {
  type StoredRow = {
    readonly capture_id: string
    readonly ordinal: number
    readonly content_hash: string
    readonly header: string
    readonly compressed: Uint8Array
  }
  const table = new Map<string, StoredRow>()
  const ends = new Map<string, string>()
  const queries: string[] = []
  const insertBatchSizes: number[] = []
  const endInsertCount = { value: 0 }
  const selectOrdinals: (readonly bigint[])[] = []
  let logicalEmitCount = 0
  const logicalEmitTopics: string[] = []

  const sql = postgresQueryFixture(
    Object.assign(
      (parts: TemplateStringsArray, ...values: readonly unknown[]) => {
        const statement = parts.join('?').replace(/\s+/g, ' ').trim()
        queries.push(statement)
        if (statement.startsWith('SELECT pg_advisory_xact_lock')) return Effect.succeed([])
        if (statement.startsWith('SELECT capture_id FROM native_arrival_ends')) {
          const captureId = String(values[0])
          return Effect.succeed(ends.has(captureId) ? [{ capture_id: captureId }] : [])
        }
        if (statement.startsWith('INSERT INTO native_arrival_ends')) {
          const captureId = String(values[0])
          ends.set(captureId, JSON.stringify(values[1]))
          endInsertCount.value++
          return Effect.succeed([])
        }
        if (statement.startsWith('SELECT payload=? AS matches FROM native_arrival_ends')) {
          const expected = JSON.stringify(values[0])
          const captureId = String(values[1])
          return Effect.succeed([{ matches: ends.get(captureId) === expected }])
        }
        if (statement.startsWith('INSERT INTO native_arrival_chunks')) {
          expect(statement).toBe('INSERT INTO native_arrival_chunks ?')
          const batch = values[0] as readonly StoredRow[]
          insertBatchSizes.push(batch.length)
          for (const row of batch) {
            const key = `${row.capture_id}:${row.ordinal}`
            if (table.has(key)) {
              // Mirrors the BEFORE INSERT native_arrival_append_guard() trigger (SQLSTATE 23514).
              return Effect.fail({
                code: '23514',
                message: 'native arrival chunk does not extend the exact ordered prefix',
              })
            }
            table.set(key, row)
          }
          return Effect.succeed([])
        }
        if (statement.startsWith('SELECT ordinal::text,content_hash,header FROM native_arrival_chunks')) {
          const captureId = String(values[0])
          const ordinals = values[1] as readonly bigint[]
          selectOrdinals.push(ordinals)
          return Effect.succeed(
            ordinals.flatMap((ordinal) => {
              const row = table.get(`${captureId}:${ordinal}`)
              return row === undefined
                ? []
                : [{ ordinal: String(row.ordinal), content_hash: row.content_hash, header: row.header }]
            }),
          )
        }
        if (statement.startsWith('SELECT pg_logical_emit_message')) {
          logicalEmitCount++
          const topic = /'([^']+)'/.exec(statement)?.[1]
          if (topic !== undefined) logicalEmitTopics.push(topic)
          return Effect.succeed([{ matches: true }])
        }
        return Effect.die(`Unexpected native-arrival query: ${statement}`)
      },
      {
        withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
        insert: (rows: readonly StoredRow[]) => rows,
        json: (value: unknown) => value,
      },
    ),
  )

  return {
    sql,
    table,
    ends,
    queries,
    insertBatchSizes,
    selectOrdinals,
    getEndInsertCount: () => endInsertCount.value,
    getLogicalEmitCount: () => logicalEmitCount,
    logicalEmitTopics,
    resetMetrics: () => {
      queries.length = 0
      insertBatchSizes.length = 0
      selectOrdinals.length = 0
      endInsertCount.value = 0
      logicalEmitCount = 0
      logicalEmitTopics.length = 0
    },
  }
}

test('append inserts all new chunks in one batch without WAL ack barrier', async () => {
  const db = makeInMemoryArrivalSql()
  const store = makeNativeArrivalStore(db.sql)
  const c0 = makeChunk(0, null)
  const c1 = makeChunk(1, c0.contentHash)
  const c2 = makeChunk(2, c1.contentHash)

  await Effect.runPromise(store.append([c0, c1, c2]))
  expect(db.selectOrdinals).toEqual([[0n, 1n, 2n]])
  expect(db.insertBatchSizes).toEqual([3])
  expect(db.getLogicalEmitCount()).toBe(0)
  expect(db.table.size).toBe(3)
})

test('partial overlap filters persisted ordinals before insert trigger and rejects content or header mismatches', async () => {
  const db = makeInMemoryArrivalSql()
  const store = makeNativeArrivalStore(db.sql)
  const c0 = makeChunk(0, null)
  const c1 = makeChunk(1, c0.contentHash)
  const c2 = makeChunk(2, c1.contentHash)

  await Effect.runPromise(store.append([c0]))
  db.resetMetrics()

  // Partial overlap: c0 already exists identically, so only c1 is passed to INSERT.
  await Effect.runPromise(store.append([c0, c1]))
  expect(db.selectOrdinals).toEqual([[0n, 1n]])
  expect(db.insertBatchSizes).toEqual([1])
  expect(db.getLogicalEmitCount()).toBe(0)
  expect(db.table.size).toBe(2)

  // Tamper stored content_hash for c0 -> mismatch must fail closed before any INSERT.
  db.resetMetrics()
  const stored0 = db.table.get(`${epoch.captureId}:0`)
  if (stored0 === undefined) throw new Error('expected stored ordinal 0')
  db.table.set(`${epoch.captureId}:0`, { ...stored0, content_hash: 'f'.repeat(64) })
  const hashMismatch = await Effect.runPromise(Effect.result(store.append([c0, c2])))
  expect(db.insertBatchSizes).toEqual([])
  expect(Result.isFailure(hashMismatch)).toBe(true)
  if (Result.isFailure(hashMismatch)) {
    expect(hashMismatch.failure).toMatchObject({
      _tag: 'NativeArrivalCaptureError',
      cause: {
        _tag: 'NativeArrivalCaptureError',
        cause: 'Existing native arrival ordinal differs from its exact content',
      },
    })
  }

  // Restore content_hash, tamper stored header -> mismatch must also fail closed before any INSERT.
  db.resetMetrics()
  db.table.set(`${epoch.captureId}:0`, { ...stored0, header: '{"tampered":true}' })
  const headerMismatch = await Effect.runPromise(Effect.result(store.append([c0])))
  expect(db.insertBatchSizes).toEqual([])
  expect(Result.isFailure(headerMismatch)).toBe(true)
  if (Result.isFailure(headerMismatch)) {
    expect(headerMismatch.failure).toMatchObject({
      _tag: 'NativeArrivalCaptureError',
      cause: {
        _tag: 'NativeArrivalCaptureError',
        cause: 'Existing native arrival ordinal differs from its exact content',
      },
    })
  }
})

test('full overlap retry skips insert trigger, verifies every ordinal, and emits the synchronous WAL durability barrier', async () => {
  const db = makeInMemoryArrivalSql()
  const store = makeNativeArrivalStore(db.sql)
  const c0 = makeChunk(0, null)
  const c1 = makeChunk(1, c0.contentHash)

  await Effect.runPromise(store.append([c0, c1]))
  db.resetMetrics()

  await Effect.runPromise(store.append([c0, c1]))
  expect(db.selectOrdinals).toEqual([[0n, 1n]])
  expect(db.insertBatchSizes).toEqual([])
  expect(db.getLogicalEmitCount()).toBe(1)
})

test('splits INSERT batches at 32 chunks or 4 MiB and rejects duplicate ordinals before SQL writes', async () => {
  const db = makeInMemoryArrivalSql()
  const store = makeNativeArrivalStore(db.sql)
  const chunks = []
  let prev: string | null = null
  for (let ordinal = 0; ordinal < 100; ordinal++) {
    const next = makeChunk(ordinal, prev)
    chunks.push(next)
    prev = next.contentHash
  }

  await Effect.runPromise(store.append(chunks))
  expect(db.insertBatchSizes).toEqual([32, 32, 32, 4])
  expect(db.selectOrdinals).toHaveLength(1)
  expect(db.selectOrdinals[0]).toHaveLength(100)

  // Verify 4 MiB byte cap: two 1.5 MiB chunks batch together (3 MiB <= 4 MiB), third forces a new batch.
  const byteDb = makeInMemoryArrivalSql()
  const byteStore = makeNativeArrivalStore(byteDb.sql)
  const big = new Uint8Array(1_536 * 1024)
  const b0 = { ...makeChunk(0, null), compressed: big }
  const b1 = { ...makeChunk(1, b0.contentHash), compressed: big }
  const b2 = { ...makeChunk(2, b1.contentHash), compressed: big }
  await Effect.runPromise(byteStore.append([b0, b1, b2]))
  expect(byteDb.insertBatchSizes).toEqual([2, 1])

  // Duplicate ordinal within a single append call fails closed before any SQL statement executes.
  const dupDb = makeInMemoryArrivalSql()
  const dupStore = makeNativeArrivalStore(dupDb.sql)
  const dupResult = await Effect.runPromise(Effect.result(dupStore.append([chunks[0], chunks[0]])))
  expect(Result.isFailure(dupResult)).toBe(true)
  if (Result.isFailure(dupResult)) {
    expect(dupResult.failure).toMatchObject({
      _tag: 'NativeArrivalCaptureError',
      cause: {
        _tag: 'NativeArrivalCaptureError',
        cause: 'Arrival batch contains duplicate ordinal',
      },
    })
  }
  expect(dupDb.queries).toEqual([])
})

test('end inserts once without WAL ack barrier, emits barrier on identical retry, and rejects mismatch without retrying', async () => {
  const db = makeInMemoryArrivalSql()
  const store = makeNativeArrivalStore(db.sql)
  const first = makeChunk(0, null)
  const end = endFixture(first.contentHash)

  await Effect.runPromise(store.end(end))
  expect(db.getEndInsertCount()).toBe(1)
  expect(db.getLogicalEmitCount()).toBe(0)
  expect(db.ends.size).toBe(1)

  db.resetMetrics()
  await Effect.runPromise(store.end(end))
  expect(db.getEndInsertCount()).toBe(0)
  expect(db.getLogicalEmitCount()).toBe(1)
  expect(db.logicalEmitTopics).toEqual(['bayn.native-arrival-end-ack.v1'])

  db.resetMetrics()
  const mismatch = await Effect.runPromise(
    Effect.result(store.end({ ...end, durableConsumerSequence: 0, status: 'INCOMPLETE', reason: 'mismatch' })),
  )
  expect(Result.isFailure(mismatch)).toBe(true)
  expect(db.getEndInsertCount()).toBe(0)
  expect(db.getLogicalEmitCount()).toBe(0)
  expect(db.queries.filter((query) => query.startsWith('SELECT pg_advisory_xact_lock'))).toHaveLength(1)
})
