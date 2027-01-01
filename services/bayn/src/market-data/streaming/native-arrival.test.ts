import { expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { constants as zlibConstants, gzipSync, zstdCompressSync } from 'node:zlib'
import { Deferred, Effect, Exit, Fiber, Result, Scope } from 'effect'
import { TestClock } from 'effect/testing'
import fc from 'fast-check'

import { sha256, canonicalHashV1Result } from '../../hash'
import { verifyOriginalMarketArrivalPayload, type OriginalMarketArrivalV2 } from './historical'
import {
  compressEncodedNativeArrivalPayloadAsync,
  compressNativeArrivalPayloadAsync,
  decodeNativeArrivalChunk,
  makeNativeArrivalChunk,
  makeNativeArrivalChunkAsync,
  nativeArrival,
  nativeArrivalZstdCompressionLevel,
  NativeArrivalCaptureError,
  sealNativeArrivalChunk,
  type NativeArrivalChunk,
  type NativeArrivalChunkHeaderV1,
} from './native-arrival'
import { makeNativeArrivalJournal, type NativeArrivalEnd, type NativeArrivalStore } from './native-arrival-journal'
import {
  nativeArrivalEpochFixture as epoch,
  nativeArrivalObservationFixture as observation,
} from './native-arrival.test-support'
import { CaptureDisposition } from './transport-evidence'
import { checkAsyncProperty, checkProperty } from '../../testing/property-test-support'
import { decodeKafkaTransportValue } from './kafka'

test('native chunks preserve exact non-ASCII bytes, equal arrival times and exceptional transport timestamps', () => {
  const records = [
    nativeArrival(epoch, observation(1)),
    nativeArrival(epoch, {
      ...observation(2),
      availableAtMs: 1_001,
      record: { ...observation(2).record, timestampMs: Number.NaN },
      disposition: CaptureDisposition.Rejected,
    }),
    nativeArrival(epoch, {
      ...observation(3),
      record: { ...observation(3).record, timestampMs: -0 },
      assignmentInvalidated: true,
      disposition: CaptureDisposition.Ignored,
    }),
    nativeArrival(epoch, {
      ...observation(4),
      record: {
        ...observation(4).record,
        tombstone: true,
        rawValue: null,
        rawValueSha256: null,
        rawByteLength: null,
        value: '',
      },
      disposition: CaptureDisposition.Rejected,
    }),
  ]
  const chunk = Result.getOrThrow(makeNativeArrivalChunk(epoch, 0, null, records))
  expect(Result.getOrThrow(decodeNativeArrivalChunk(chunk, epoch))).toEqual(records)
  expect(chunk.header.lastConsumerSequence).toBe(4)
  expect(chunk.header.recordsHash).toBe(sha256(records.map((record) => JSON.stringify(record) + '\n').join('')))
})

test('native chunk validation rejects changed bytes, missing deliveries and rewritten raw identity', () => {
  const first = nativeArrival(epoch, observation(1))
  const second = nativeArrival(epoch, observation(2))
  const records = [first, second]
  const original = Result.getOrThrow(makeNativeArrivalChunk(epoch, 0, null, records))
  const changedBytes = Uint8Array.from(original.compressed)
  changedBytes[0] = 0
  expect(Result.isFailure(decodeNativeArrivalChunk({ ...original, compressed: changedBytes }, epoch))).toBe(true)
  for (const changed of [
    [second],
    [first, { ...second, receipt: { ...second.receipt, consumerSequence: 3 } }],
    [first, { ...second, rawValue: 'forged' }],
    [first, { ...second, receipt: { ...second.receipt, consumerEpoch: 'foreign-consumer' } }],
  ]) {
    const text = changed.map((record) => JSON.stringify(record) + '\n').join('')
    const compressed = zstdCompressSync(text, {
      params: { [zlibConstants.ZSTD_c_compressionLevel]: nativeArrivalZstdCompressionLevel },
    })
    const header = {
      ...original.header,
      uncompressedBytes: Buffer.byteLength(text),
      recordsHash: sha256(text),
      compressedHash: sha256(compressed),
    }
    expect(
      Result.isFailure(
        decodeNativeArrivalChunk(
          { header, contentHash: Result.getOrThrow(canonicalHashV1Result(header)), compressed },
          epoch,
        ),
      ),
    ).toBe(true)
  }
})

test('epoch-bound chunk decode rejects mismatched capture IDs, consumer epochs, content hashes and truncated bytes', () => {
  const records = [nativeArrival(epoch, observation(1)), nativeArrival(epoch, observation(2))]
  const raw = Result.getOrThrow(makeNativeArrivalChunk(epoch, 0, null, records))

  expect(Result.getOrThrow(decodeNativeArrivalChunk(raw, epoch))).toEqual(records)
  expect(Result.isFailure(decodeNativeArrivalChunk(raw, { ...epoch, captureId: '0'.repeat(64) }))).toBe(true)
  expect(
    Result.isFailure(
      decodeNativeArrivalChunk(raw, { ...epoch, bootstrap: { ...epoch.bootstrap, epoch: 'different-consumer' } }),
    ),
  ).toBe(true)
  expect(Result.isFailure(decodeNativeArrivalChunk({ ...raw, contentHash: '0'.repeat(64) }, epoch))).toBe(true)
  expect(Result.isFailure(decodeNativeArrivalChunk({ ...raw, compressed: raw.compressed.subarray(0, 8) }, epoch))).toBe(
    true,
  )

  const mutableCompressed = Uint8Array.from(raw.compressed)
  expect(Result.getOrThrow(decodeNativeArrivalChunk({ ...raw, compressed: mutableCompressed }, epoch))).toEqual(records)
  mutableCompressed[0] = (mutableCompressed[0] ?? 0) ^ 0xff
  expect(Result.isFailure(decodeNativeArrivalChunk({ ...raw, compressed: mutableCompressed }, epoch))).toBe(true)
})

test('a clock regression recovered within one chunk cannot be sealed as complete retained evidence', async () => {
  const inputs = [100, 90, 100].map((availableAtMs, index) => ({ ...observation(index + 1), availableAtMs }))
  expect(
    Result.isFailure(
      makeNativeArrivalChunk(
        epoch,
        0,
        null,
        inputs.map((input) => nativeArrival(epoch, input)),
      ),
    ),
  ).toBe(true)
  const { chunks, ends, store } = memoryStore()
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const capture = yield* makeNativeArrivalJournal(epoch, store)
        for (const input of inputs) yield* capture.observe(input)
      }),
    ),
  )
  expect(chunks).toHaveLength(0)
  expect(ends[0]).toMatchObject({ status: 'INCOMPLETE', observedConsumerSequence: 3, durableConsumerSequence: 0 })
})

const memoryStore = () => {
  const chunks: NativeArrivalChunk[] = []
  const ends: NativeArrivalEnd[] = []
  const store: NativeArrivalStore = {
    begin: () => Effect.void,
    append: (batch) =>
      Effect.sync(() => {
        chunks.push(...batch)
      }),
    end: (end) =>
      Effect.sync(() => {
        ends.push(end)
      }),
  }
  return { chunks, ends, store }
}

test('scope finalization flushes the last short chunk and confirms its exact durable prefix', async () => {
  const { chunks, ends, store } = memoryStore()
  const capture = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const capture = yield* makeNativeArrivalJournal(epoch, store)
        yield* capture.observe(observation(1))
        yield* capture.observe(observation(2))
        expect(chunks).toHaveLength(0)
        return capture
      }),
    ),
  )
  expect(chunks).toHaveLength(1)
  expect(Result.getOrThrow(decodeNativeArrivalChunk(chunks[0] ?? expect.unreachable(), epoch))).toHaveLength(2)
  expect(ends).toEqual([
    {
      captureId: epoch.captureId,
      status: 'STOPPED',
      observedConsumerSequence: 2,
      durableConsumerSequence: 2,
      lastChunkHash: chunks[0]?.contentHash,
      reason: null,
      consumerScopeCompleted: true,
    },
  ])
  expect(capture.status()).toMatchObject({ status: 'STOPPED', durableConsumerSequence: 2, queuedCompressedBytes: 0 })
})

test('a full compressed queue backpressures deliveries and resumes the exact prefix after persistence recovers', async () => {
  const { chunks, ends, store } = memoryStore()
  const capture = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const paused = yield* Deferred.make<void>()
        const writing = yield* Deferred.make<void>()
        const capture = yield* makeNativeArrivalJournal(
          epoch,
          {
            ...store,
            append: (batch) =>
              Deferred.succeed(writing, undefined).pipe(
                Effect.andThen(Deferred.await(paused)),
                Effect.andThen(store.append(batch)),
              ),
          },
          { chunkBytes: 1, queueBytes: 1_500 },
        )
        const producer = yield* Effect.forEach(
          Array.from({ length: 100 }, (_, index) => index + 1),
          (sequence) => capture.observe(observation(sequence, sha256(String(sequence)).repeat(4))),
          { discard: true },
        ).pipe(Effect.forkChild)
        yield* Deferred.await(writing)
        for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow
        const pressured = capture.status()
        yield* Deferred.succeed(paused, undefined)
        yield* Fiber.join(producer)
        expect(pressured.status).toBe('RECORDING')
        expect(pressured.observedConsumerSequence).toBeLessThan(100)
        expect(pressured.queuedCompressedBytes).toBeLessThanOrEqual(1_500)
        return capture
      }),
    ),
  )
  expect(chunks).toHaveLength(100)
  expect(chunks.map((chunk) => chunk.header.firstConsumerSequence)).toEqual(chunks.map((_, index) => index + 1))
  expect(chunks.flatMap((chunk) => Result.getOrThrow(decodeNativeArrivalChunk(chunk, epoch)))).toEqual(
    Array.from({ length: 100 }, (_, index) =>
      nativeArrival(epoch, observation(index + 1, sha256(String(index + 1)).repeat(4))),
    ),
  )
  expect(ends[0]).toMatchObject({
    status: 'STOPPED',
    observedConsumerSequence: 100,
    durableConsumerSequence: 100,
  })
  expect(capture.status()).toMatchObject({ status: 'STOPPED', durableConsumerSequence: 100, queuedCompressedBytes: 0 })
})

test.each([
  { name: 'many short chunks', count: 600, value: sha256('bootstrap-batch') },
  {
    name: 'large compressed chunks',
    count: 24,
    value: Array.from({ length: 8_192 }, (_, index) => sha256(String(index))).join(''),
  },
])('a bootstrap backlog preserves every delivery with bounded atomic appends for $name', async ({ count, value }) => {
  const { chunks, ends, store } = memoryStore()
  const inputs = Array.from({ length: count }, (_, index) => observation(index + 1, value))
  const capture = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const writing = yield* Deferred.make<void>()
        const resume = yield* Deferred.make<void>()
        const capture = yield* makeNativeArrivalJournal(
          epoch,
          {
            ...store,
            append: (batch) =>
              Deferred.succeed(writing, undefined).pipe(
                Effect.andThen(Deferred.await(resume)),
                Effect.andThen(
                  Effect.suspend(() =>
                    batch.length > 256 ||
                    batch.reduce((bytes, chunk) => bytes + chunk.compressed.byteLength, 0) > 8 * 1_024 * 1_024
                      ? Effect.fail(
                          new NativeArrivalCaptureError({
                            message: 'synthetic atomic append exceeded its budget',
                          }),
                        )
                      : store.append(batch),
                  ),
                ),
              ),
          },
          { chunkBytes: 1, queueBytes: 64 * 1_024 * 1_024 },
        )
        for (const input of inputs) yield* capture.observe(input)
        yield* Deferred.await(writing)
        yield* Deferred.succeed(resume, undefined)
        while (capture.status().status === 'RECORDING' && capture.status().durableConsumerSequence < count)
          yield* Effect.yieldNow
        return capture
      }),
    ),
  )
  expect(capture.status()).toMatchObject({
    status: 'STOPPED',
    durableConsumerSequence: count,
    queuedCompressedBytes: 0,
  })
  expect(ends).toHaveLength(1)
  expect(ends[0]).toMatchObject({ status: 'STOPPED', observedConsumerSequence: count, durableConsumerSequence: count })
  expect(chunks.flatMap((chunk) => Result.getOrThrow(decodeNativeArrivalChunk(chunk, epoch)))).toEqual(
    inputs.map((input) => nativeArrival(epoch, input)),
  )
  expect(chunks.map((chunk) => chunk.header.previousHash)).toEqual(
    chunks.map((_, index) => (index === 0 ? null : chunks[index - 1]?.contentHash)),
  )
})

test('a valid large individual chunk still persists whole', async () => {
  const { chunks, ends, store } = memoryStore()
  const input = observation(1, Array.from({ length: 35_000 }, (_, index) => sha256(String(index))).join(''))
  const expected = Result.getOrThrow(makeNativeArrivalChunk(epoch, 0, null, [nativeArrival(epoch, input)]))
  const bytes = JSON.stringify(nativeArrival(epoch, input)) + '\n'
  expect(expected.header.schemaVersion).toBe('bayn.native-arrival-chunk.v2')
  if (expected.header.schemaVersion === 'bayn.native-arrival-chunk.v2') {
    expect(expected.header.compression).toBe('zstd')
  }
  expect(expected.header.compressedHash).toBe(
    sha256(
      zstdCompressSync(bytes, {
        params: { [zlibConstants.ZSTD_c_compressionLevel]: nativeArrivalZstdCompressionLevel },
      }),
    ),
  )
  expect(expected.compressed.byteLength).toBeGreaterThan(1_024 * 1_024)
  expect(expected.header.uncompressedBytes).toBeLessThan(4 * 1_024 * 1_024)
  const capture = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const capture = yield* makeNativeArrivalJournal(epoch, store)
        yield* capture.observe(input)
        return capture
      }),
    ),
  )
  expect(capture.status()).toMatchObject({ status: 'STOPPED', durableConsumerSequence: 1, queuedCompressedBytes: 0 })
  expect(chunks).toHaveLength(1)
  expect(chunks[0]?.contentHash).toBe(expected.contentHash)
  expect(Result.getOrThrow(decodeNativeArrivalChunk(chunks[0] ?? expect.unreachable(), epoch))).toEqual([
    nativeArrival(epoch, input),
  ])
  expect(ends[0]).toMatchObject({ status: 'STOPPED', observedConsumerSequence: 1, durableConsumerSequence: 1 })
})

test('a persistence failure releases a backpressured producer without claiming a durable suffix', async () => {
  const { chunks, ends, store } = memoryStore()
  const capture = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const paused = yield* Deferred.make<void>()
        const writing = yield* Deferred.make<void>()
        const capture = yield* makeNativeArrivalJournal(
          epoch,
          {
            ...store,
            append: () =>
              Deferred.succeed(writing, undefined).pipe(
                Effect.andThen(Deferred.await(paused)),
                Effect.andThen(
                  Effect.fail(new NativeArrivalCaptureError({ message: 'synthetic persistence failure' })),
                ),
              ),
          },
          { chunkBytes: 1, queueBytes: 1_500 },
        )
        const producer = yield* Effect.forEach(
          Array.from({ length: 100 }, (_, index) => index + 1),
          (sequence) => capture.observe(observation(sequence)),
          { discard: true },
        ).pipe(Effect.forkChild)
        yield* Deferred.await(writing)
        for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow
        const pressured = capture.status()
        yield* Deferred.succeed(paused, undefined)
        yield* Fiber.join(producer)
        expect(pressured.observedConsumerSequence).toBeLessThan(100)
        return capture
      }),
    ),
  )
  expect(chunks).toHaveLength(0)
  expect(ends).toHaveLength(1)
  expect(ends[0]).toMatchObject({
    status: 'INCOMPLETE',
    observedConsumerSequence: 100,
    durableConsumerSequence: 0,
    lastChunkHash: null,
  })
  expect(capture.status()).toMatchObject({
    status: 'INCOMPLETE',
    observedConsumerSequence: 100,
    durableConsumerSequence: 0,
  })
})

test('interrupting a backpressured owner drains and seals only its actually observed prefix', async () => {
  const { chunks, ends, store } = memoryStore()
  let observed = 0
  let calls = 0
  const exit = await Effect.runPromiseExit(
    Effect.scoped(
      Effect.gen(function* () {
        const writing = yield* Deferred.make<void>()
        const capture = yield* makeNativeArrivalJournal(
          epoch,
          {
            ...store,
            append: (batch) =>
              Effect.suspend(() => {
                calls++
                return calls === 1
                  ? Deferred.succeed(writing, undefined).pipe(Effect.andThen(Effect.never))
                  : store.append(batch)
              }),
          },
          { chunkBytes: 1, queueBytes: 1_500 },
        )
        yield* Effect.forEach(
          Array.from({ length: 100 }, (_, index) => index + 1),
          (sequence) => capture.observe(observation(sequence)),
          { discard: true },
        ).pipe(Effect.forkScoped)
        yield* Deferred.await(writing)
        for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow
        observed = capture.status().observedConsumerSequence
        return yield* Effect.interrupt
      }),
    ),
  )
  expect(Exit.hasInterrupts(exit)).toBe(true)
  expect(observed).toBeGreaterThan(0)
  expect(observed).toBeLessThan(100)
  expect(chunks.flatMap((chunk) => Result.getOrThrow(decodeNativeArrivalChunk(chunk, epoch)))).toEqual(
    Array.from({ length: observed }, (_, index) => nativeArrival(epoch, observation(index + 1))),
  )
  expect(ends).toHaveLength(1)
  expect(ends[0]).toMatchObject({
    status: 'STOPPED',
    observedConsumerSequence: observed,
    durableConsumerSequence: observed,
    consumerScopeCompleted: false,
  })
})

test('property: delayed persistence keeps randomized original deliveries ordered within the compressed byte bound', async () => {
  await checkAsyncProperty(
    'native-arrival-backpressure',
    fc.asyncProperty(
      fc.array(fc.uint8Array({ maxLength: 128 }), { minLength: 8, maxLength: 24 }),
      fc.integer({ min: 1_600, max: 3_200 }),
      async (values, queueBytes) => {
        const inputs = values.map((value, index) => observation(index + 1, Buffer.from(value).toString('hex')))
        const { chunks, ends, store } = memoryStore()
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const paused = yield* Deferred.make<void>()
              const writing = yield* Deferred.make<void>()
              const capture = yield* makeNativeArrivalJournal(
                epoch,
                {
                  ...store,
                  append: (batch) =>
                    Deferred.succeed(writing, undefined).pipe(
                      Effect.andThen(Deferred.await(paused)),
                      Effect.andThen(store.append(batch)),
                    ),
                },
                { chunkBytes: 1, queueBytes },
              )
              const producer = yield* Effect.forEach(inputs, capture.observe, { discard: true }).pipe(Effect.forkChild)
              yield* Deferred.await(writing)
              for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow
              const pressured = capture.status()
              yield* Deferred.succeed(paused, undefined)
              yield* Fiber.join(producer)
              expect(pressured.status).toBe('RECORDING')
              expect(pressured.queuedCompressedBytes).toBeLessThanOrEqual(queueBytes)
            }),
          ),
        )
        expect(chunks.flatMap((chunk) => Result.getOrThrow(decodeNativeArrivalChunk(chunk, epoch)))).toEqual(
          inputs.map((input) => nativeArrival(epoch, input)),
        )
        expect(chunks.map((chunk) => chunk.header.previousHash)).toEqual(
          chunks.map((_, index) => (index === 0 ? null : chunks[index - 1]?.contentHash)),
        )
        expect(ends).toHaveLength(1)
        expect(ends[0]).toMatchObject({
          status: 'STOPPED',
          observedConsumerSequence: inputs.length,
          durableConsumerSequence: inputs.length,
        })
      },
    ),
  )
})

test('an individually oversized compressed chunk fails without waiting for impossible queue space', async () => {
  const { chunks, ends, store } = memoryStore()
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const capture = yield* makeNativeArrivalJournal(epoch, store, { chunkBytes: 1, queueBytes: 1 })
        yield* capture.observe(observation(1))
        expect(capture.status()).toMatchObject({ status: 'INCOMPLETE', durableConsumerSequence: 0 })
      }),
    ),
  )
  expect(chunks).toHaveLength(0)
  expect(ends[0]).toMatchObject({ status: 'INCOMPLETE', observedConsumerSequence: 1, durableConsumerSequence: 0 })
})

test('interruption before staging a large next delivery cannot seal a missing suffix as stopped', async () => {
  const { chunks, ends, store } = memoryStore()
  const value = 'x'.repeat(2_200_000)
  const first = Result.getOrThrow(makeNativeArrivalChunk(epoch, 0, null, [nativeArrival(epoch, observation(1, value))]))
  let calls = 0
  const exit = await Effect.runPromiseExit(
    Effect.scoped(
      Effect.gen(function* () {
        const writing = yield* Deferred.make<void>()
        const capture = yield* makeNativeArrivalJournal(
          epoch,
          {
            ...store,
            append: (batch) =>
              Effect.suspend(() => {
                calls++
                return calls === 1
                  ? Deferred.succeed(writing, undefined).pipe(Effect.andThen(Effect.never))
                  : store.append(batch)
              }),
          },
          { chunkBytes: 4 * 1024 * 1024, queueBytes: first.compressed.byteLength + 100 },
        )
        yield* Effect.forEach([1, 2, 3, 4], (sequence) => capture.observe(observation(sequence, value)), {
          discard: true,
        }).pipe(Effect.forkScoped)
        yield* Deferred.await(writing)
        for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow
        return yield* Effect.interrupt
      }),
    ),
  )
  expect(Exit.hasInterrupts(exit)).toBe(true)
  expect(chunks.length).toBeGreaterThan(0)
  expect(ends).toHaveLength(1)
  expect(ends[0]?.status).toBe('INCOMPLETE')
  expect(ends[0]?.observedConsumerSequence).toBeGreaterThan(ends[0]?.durableConsumerSequence ?? 0)
})

test('a delivery waiting behind the ticker remains observed when shutdown interrupts its permit wait', async () => {
  const { chunks, ends, store } = memoryStore()
  const firstInput = observation(1, 'x'.repeat(1_024))
  const first = Result.getOrThrow(makeNativeArrivalChunk(epoch, 0, null, [nativeArrival(epoch, firstInput)]))
  const second = Result.getOrThrow(
    makeNativeArrivalChunk(epoch, 1, first.contentHash, [nativeArrival(epoch, observation(2))]),
  )
  let calls = 0
  let delivered = 0
  const exit = await Effect.runPromiseExit(
    Effect.scoped(
      Effect.gen(function* () {
        const writing = yield* Deferred.make<void>()
        const receiving = yield* Deferred.make<void>()
        const capture = yield* makeNativeArrivalJournal(
          epoch,
          {
            ...store,
            append: (batch) =>
              Effect.suspend(() => {
                calls++
                return calls === 1
                  ? Deferred.succeed(writing, undefined).pipe(Effect.andThen(Effect.never))
                  : store.append(batch)
              }),
          },
          {
            chunkBytes: Buffer.byteLength(JSON.stringify(nativeArrival(epoch, firstInput))) + 1,
            queueBytes: Math.max(first.compressed.byteLength, second.compressed.byteLength),
          },
        )
        yield* capture.observe(firstInput)
        yield* Deferred.await(writing)
        yield* capture.observe(observation(2))
        yield* TestClock.adjust('1 second')
        yield* Deferred.succeed(receiving, undefined).pipe(
          Effect.andThen(capture.observe(observation(3))),
          Effect.forkScoped,
        )
        yield* Deferred.await(receiving)
        for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow
        delivered = capture.status().observedConsumerSequence
        return yield* Effect.interrupt
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  )
  expect(Exit.hasInterrupts(exit)).toBe(true)
  expect(delivered).toBe(3)
  expect(chunks.flatMap((chunk) => Result.getOrThrow(decodeNativeArrivalChunk(chunk, epoch)))).toEqual([
    nativeArrival(epoch, firstInput),
    nativeArrival(epoch, observation(2)),
  ])
  expect(ends).toHaveLength(1)
  expect(ends[0]).toMatchObject({
    status: 'INCOMPLETE',
    observedConsumerSequence: 3,
    durableConsumerSequence: 2,
    consumerScopeCompleted: false,
  })
})

test('missing raw bytes invalidate retention rather than fabricate an original arrival', async () => {
  const { chunks, ends, store } = memoryStore()
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const capture = yield* makeNativeArrivalJournal(epoch, store)
        const { rawValue: _rawValue, ...missing } = observation(1).record
        yield* capture.observe({ ...observation(1), record: missing })
        expect(capture.status().status).toBe('INCOMPLETE')
      }),
    ),
  )
  expect(chunks).toHaveLength(0)
  expect(ends[0]).toMatchObject({ status: 'INCOMPLETE', observedConsumerSequence: 1, durableConsumerSequence: 0 })
})

test('failed persistence leaves the epoch unsealed and cannot claim a durable delivery', async () => {
  const { ends, store } = memoryStore()
  const capture = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const capture = yield* makeNativeArrivalJournal(
          epoch,
          {
            ...store,
            append: () => Effect.fail(new NativeArrivalCaptureError({ message: 'synthetic persistence failure' })),
          },
          { chunkBytes: 1, queueBytes: 1_500 },
        )
        yield* capture.observe(observation(1))
        return capture
      }),
    ),
  )
  expect(ends).toHaveLength(1)
  expect(ends[0]).toMatchObject({
    status: 'INCOMPLETE',
    observedConsumerSequence: 1,
    durableConsumerSequence: 0,
    lastChunkHash: null,
  })
  expect(capture.status()).toMatchObject({ status: 'INCOMPLETE', durableConsumerSequence: 0 })
})

for (const termination of ['defect', 'interruption'] as const) {
  test(`unexpected append ${termination} cannot leave a recording journal without a writer`, async () => {
    const { store } = memoryStore()
    const during = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const terminated = yield* Deferred.make<void>()
          let calls = 0
          const capture = yield* makeNativeArrivalJournal(
            epoch,
            {
              ...store,
              append: (chunks) =>
                Effect.suspend(() => {
                  calls++
                  if (calls > 1) return store.append(chunks)
                  return (termination === 'defect' ? Effect.die('synthetic writer defect') : Effect.interrupt).pipe(
                    Effect.ensuring(Deferred.succeed(terminated, undefined)),
                  )
                }),
            },
            { chunkBytes: 1, queueBytes: 1_500 },
          )
          yield* capture.observe(observation(1))
          yield* Deferred.await(terminated)
          yield* Effect.yieldNow
          return capture.status()
        }),
      ),
    )
    expect(during).toMatchObject({ status: 'INCOMPLETE', durableConsumerSequence: 0 })
  })
}

for (const termination of ['defect', 'interruption'] as const) {
  test(`post-commit ${termination} releases backpressure without acknowledging an uncertain suffix`, async () => {
    const { chunks, ends, store } = memoryStore()
    const { capture, during } = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const committed = yield* Deferred.make<void>()
          const terminate = yield* Deferred.make<void>()
          let calls = 0
          const capture = yield* makeNativeArrivalJournal(
            epoch,
            {
              ...store,
              append: (batch) =>
                Effect.gen(function* () {
                  calls++
                  if (calls > 1) {
                    expect(batch).toEqual(chunks)
                    return
                  }
                  yield* store.append(batch)
                  yield* Deferred.succeed(committed, undefined)
                  yield* Deferred.await(terminate)
                  return yield* termination === 'defect' ? Effect.die('synthetic post-commit defect') : Effect.interrupt
                }),
            },
            { chunkBytes: 1, queueBytes: 700 },
          )
          yield* capture.observe(observation(1))
          yield* Deferred.await(committed)
          const producer = yield* capture.observe(observation(2)).pipe(Effect.forkChild)
          yield* Effect.yieldNow
          expect(capture.status()).toMatchObject({ observedConsumerSequence: 2, durableConsumerSequence: 0 })
          yield* Deferred.succeed(terminate, undefined)
          yield* Fiber.join(producer)
          return { capture, during: capture.status() }
        }),
      ),
    )
    expect(during).toMatchObject({ status: 'INCOMPLETE', observedConsumerSequence: 2, durableConsumerSequence: 0 })
    expect(chunks).toHaveLength(1)
    expect(Result.getOrThrow(decodeNativeArrivalChunk(chunks[0] ?? expect.unreachable(), epoch))).toEqual([
      nativeArrival(epoch, observation(1)),
    ])
    expect(capture.status()).toMatchObject({ status: 'INCOMPLETE', durableConsumerSequence: 1 })
    expect(ends).toHaveLength(1)
    expect(ends[0]).toMatchObject({
      status: 'INCOMPLETE',
      observedConsumerSequence: 2,
      durableConsumerSequence: 1,
      lastChunkHash: chunks[0]?.contentHash,
    })
  })
}

test('a failed epoch opening cannot start a writer or fabricate retained deliveries', async () => {
  const { chunks, ends, store } = memoryStore()
  const exit = await Effect.runPromiseExit(
    Effect.scoped(
      makeNativeArrivalJournal(epoch, {
        ...store,
        begin: () => Effect.fail(new NativeArrivalCaptureError({ message: 'synthetic opening failure' })),
      }),
    ),
  )
  expect(Exit.isFailure(exit)).toBe(true)
  expect(chunks).toHaveLength(0)
  expect(ends).toHaveLength(0)
})

test('interrupting the owner still flushes and finalizes the observed prefix exactly once', async () => {
  const { chunks, ends, store } = memoryStore()
  const exit = await Effect.runPromiseExit(
    Effect.scoped(
      Effect.gen(function* () {
        const capture = yield* makeNativeArrivalJournal(epoch, store)
        yield* capture.observe(observation(1))
        return yield* Effect.interrupt
      }),
    ),
  )
  expect(Exit.hasInterrupts(exit)).toBe(true)
  expect(chunks).toHaveLength(1)
  expect(ends).toHaveLength(1)
  expect(ends[0]).toMatchObject({
    status: 'STOPPED',
    observedConsumerSequence: 1,
    durableConsumerSequence: 1,
    consumerScopeCompleted: false,
  })
})

test('property: original bytes and delivered sequence survive chunking while compressed-byte substitutions fail', () => {
  checkProperty(
    'native-arrival-byte-continuity',
    fc.property(
      fc.array(fc.uint8Array({ maxLength: 512 }), { minLength: 1, maxLength: 16 }),
      fc.integer({ min: 1, max: 8 }),
      (values, width) => {
        const records = values.map((value, index) =>
          nativeArrival(epoch, {
            ...observation(index + 1),
            availableAtMs: 1_000 + Math.floor(index / 2),
            record: { ...observation(index + 1).record, ...decodeKafkaTransportValue(Buffer.from(value), true, true) },
          }),
        )
        if (records.length >= 3) {
          const first = records[0]
          const second = records[1]
          if (first === undefined || second === undefined) throw new Error('Missing generated clock boundary')
          const regressed = [first, { ...second, availableAtMs: first.availableAtMs - 1 }, ...records.slice(2)]
          expect(Result.isFailure(makeNativeArrivalChunk(epoch, 0, null, regressed))).toBe(true)
        }
        let previous: string | null = null
        for (let index = 0; index < records.length; index += width) {
          const subset = records.slice(index, index + width)
          const chunk: NativeArrivalChunk = Result.getOrThrow(
            makeNativeArrivalChunk(epoch, index / width, previous, subset),
          )
          expect(Result.getOrThrow(decodeNativeArrivalChunk(chunk, epoch))).toEqual(subset)
          expect(chunk.header.firstConsumerSequence).toBe(index + 1)
          expect(chunk.header.previousHash).toBe(previous)
          const changed = Uint8Array.from(chunk.compressed)
          changed[0] = (changed[0] ?? 0) ^ 1
          expect(Result.isFailure(decodeNativeArrivalChunk({ ...chunk, compressed: changed }, epoch))).toBe(true)
          previous = chunk.contentHash
        }
      },
    ),
  )
})

test('async chunk compression decodes identically to synchronous output and rejects mismatched pre-encoded lines', async () => {
  const records = [
    nativeArrival(epoch, observation(1, 'αβγ-non-ascii')),
    nativeArrival(epoch, observation(2, sha256('second-record'))),
    nativeArrival(epoch, observation(3, sha256('third-record'))),
  ]
  const syncChunk = Result.getOrThrow(makeNativeArrivalChunk(epoch, 0, null, records))
  const asyncDefault = await Effect.runPromise(makeNativeArrivalChunkAsync(epoch, 0, null, records))
  const asyncPreencoded = await Effect.runPromise(
    makeNativeArrivalChunkAsync(
      epoch,
      0,
      null,
      records,
      records.map((record) => `${JSON.stringify(record)}\n`),
    ),
  )
  expect(asyncPreencoded).toEqual(asyncDefault)
  expect(Buffer.compare(asyncPreencoded.compressed, asyncDefault.compressed)).toBe(0)
  expect(Result.getOrThrow(decodeNativeArrivalChunk(asyncDefault, epoch))).toEqual(records)
  expect(Result.getOrThrow(decodeNativeArrivalChunk(asyncPreencoded, epoch))).toEqual(records)
  expect(asyncDefault).toEqual(syncChunk)

  const bytes = Buffer.from(records.map((record) => JSON.stringify(record) + '\n').join(''))
  const compressed = zstdCompressSync(bytes, { params: { [zlibConstants.ZSTD_c_compressionLevel]: 3 } })
  const header = { ...syncChunk.header, compressedHash: sha256(compressed) }
  const previous = { header, compressed, contentHash: Result.getOrThrow(canonicalHashV1Result(header)) }
  expect(previous.contentHash).not.toBe(syncChunk.contentHash)
  expect(Result.getOrThrow(decodeNativeArrivalChunk(previous, epoch))).toEqual(records)
  const mismatched = await Effect.runPromise(
    makeNativeArrivalChunkAsync(epoch, 0, null, records, ['only-one-line\n']).pipe(Effect.result),
  )
  expect(Result.isFailure(mismatched)).toBe(true)
})

test('fail-incomplete compressed queue overflow under stalled persistence marks INCOMPLETE without blocking observe', async () => {
  const { chunks, ends, store } = memoryStore()
  const { capture, whileStalled } = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const paused = yield* Deferred.make<void>()
        const writing = yield* Deferred.make<void>()
        const capture = yield* makeNativeArrivalJournal(
          epoch,
          {
            ...store,
            append: (batch) =>
              Deferred.succeed(writing, undefined).pipe(
                Effect.andThen(Deferred.await(paused)),
                Effect.andThen(store.append(batch)),
              ),
          },
          { chunkBytes: 1, queueBytes: 1_500, overflow: 'fail-incomplete' },
        )
        yield* capture.observe(observation(1, sha256('1').repeat(4)))
        yield* Deferred.await(writing)
        for (let sequence = 2; sequence <= 12 && capture.status().status === 'RECORDING'; sequence++) {
          const queuedBefore = capture.status().queuedCompressedBytes
          yield* capture.observe(observation(sequence, sha256(String(sequence)).repeat(4)))
          while (capture.status().status === 'RECORDING' && capture.status().queuedCompressedBytes === queuedBefore)
            yield* Effect.yieldNow
        }
        const observedBeforeRest = capture.status().observedConsumerSequence
        for (let sequence = observedBeforeRest + 1; sequence <= 20; sequence++)
          yield* capture.observe(observation(sequence, sha256(String(sequence)).repeat(4)))
        const whileStalled = capture.status()
        yield* Deferred.succeed(paused, undefined)
        return { capture, whileStalled }
      }),
    ),
  )
  expect(whileStalled.status).toBe('INCOMPLETE')
  expect(whileStalled.failure).toBe('Native arrival compressed queue byte bound exceeded')
  expect(whileStalled.observedConsumerSequence).toBe(20)
  expect(whileStalled.durableConsumerSequence).toBe(0)
  expect(whileStalled.queuedCompressedBytes).toBeLessThanOrEqual(1_500)
  const failureSnapshot = whileStalled.failureSnapshot
  expect(failureSnapshot).not.toBeNull()
  expect(failureSnapshot?.observedConsumerSequence).toBeLessThan(20)
  expect(failureSnapshot?.durableConsumerSequence).toBe(0)
  expect(failureSnapshot?.queuedCompressedBytes).toBeGreaterThanOrEqual(whileStalled.queuedCompressedBytes)
  expect(failureSnapshot?.queuedCompressedBytes).toBeLessThanOrEqual(1_500)
  expect(failureSnapshot?.compressedQueueByteLimit).toBe(1_500)
  expect(failureSnapshot?.inFlightChunks).toBe(1)
  expect(Object.isFrozen(failureSnapshot)).toBe(true)
  expect(chunks).toHaveLength(1)
  expect(ends).toHaveLength(1)
  expect(ends[0]).toMatchObject({
    captureId: epoch.captureId,
    status: 'INCOMPLETE',
    observedConsumerSequence: 20,
    durableConsumerSequence: 1,
    lastChunkHash: chunks[0]?.contentHash ?? null,
    reason: 'Native arrival compressed queue byte bound exceeded',
    consumerScopeCompleted: true,
  })
  expect(capture.status()).toMatchObject({
    status: 'INCOMPLETE',
    observedConsumerSequence: 20,
    durableConsumerSequence: 1,
    queuedCompressedBytes: 0,
  })
  // Later deliveries and completion of the in-flight write must not rewrite the first loss boundary.
  expect(capture.status().failureSnapshot).toEqual(failureSnapshot)
  expect(failureSnapshot?.queuedCompressedBytes).toBeGreaterThan(capture.status().queuedCompressedBytes)
})

test('fail-incomplete overflow never blocks observe on a stalled store, frees queued buffers, and seals INCOMPLETE', async () => {
  const { chunks, ends, store } = memoryStore()
  const { capture, whileStalled } = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const paused = yield* Deferred.make<void>()
        const writing = yield* Deferred.make<void>()
        const capture = yield* makeNativeArrivalJournal(
          epoch,
          {
            ...store,
            append: (batch) =>
              Deferred.succeed(writing, undefined).pipe(
                Effect.andThen(Deferred.await(paused)),
                Effect.andThen(store.append(batch)),
              ),
          },
          { chunkBytes: 1, queueBytes: 1_500, overflow: 'fail-incomplete' },
        )
        yield* capture.observe(observation(1, sha256('1').repeat(4)))
        yield* Deferred.await(writing)
        for (let sequence = 2; sequence <= 100; sequence++)
          yield* capture.observe(observation(sequence, sha256(String(sequence)).repeat(4)))
        const whileStalled = capture.status()
        yield* Deferred.succeed(paused, undefined)
        return { capture, whileStalled }
      }),
    ),
  )
  expect(whileStalled.status).toBe('INCOMPLETE')
  expect(whileStalled.observedConsumerSequence).toBe(100)
  expect(whileStalled.durableConsumerSequence).toBe(0)
  expect(whileStalled.queuedCompressedBytes).toBeLessThanOrEqual(1_500)
  expect(whileStalled.failure).not.toBeNull()
  expect(chunks.length).toBeGreaterThanOrEqual(1)
  expect(chunks.length).toBeLessThan(100)
  const committed = chunks.flatMap((chunk) => Result.getOrThrow(decodeNativeArrivalChunk(chunk, epoch)))
  expect(committed.map((record) => record.receipt.consumerSequence)).toEqual(
    Array.from({ length: committed.length }, (_, index) => index + 1),
  )
  expect(ends).toHaveLength(1)
  expect(ends[0]).toMatchObject({
    captureId: epoch.captureId,
    status: 'INCOMPLETE',
    observedConsumerSequence: 100,
    durableConsumerSequence: committed.length,
    lastChunkHash: chunks.at(-1)?.contentHash ?? null,
    consumerScopeCompleted: true,
  })
  expect(capture.status()).toMatchObject({
    status: 'INCOMPLETE',
    observedConsumerSequence: 100,
    durableConsumerSequence: committed.length,
    queuedCompressedBytes: 0,
  })
})

test('fail-incomplete seals the complete prefix as STOPPED when persistence keeps up and survives interruption', async () => {
  const { chunks, ends, store } = memoryStore()
  const inputs = Array.from({ length: 12 }, (_, index) => observation(index + 1, sha256(`ok-${index}`).repeat(2)))
  const capture = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const capture = yield* makeNativeArrivalJournal(epoch, store, {
          chunkBytes: 1_024,
          queueBytes: 1_024 * 1_024,
          overflow: 'fail-incomplete',
        })
        for (const input of inputs) yield* capture.observe(input)
        return capture
      }),
    ),
  )
  expect(capture.status()).toMatchObject({
    status: 'STOPPED',
    observedConsumerSequence: inputs.length,
    durableConsumerSequence: inputs.length,
    queuedCompressedBytes: 0,
    failure: null,
  })
  expect(chunks.flatMap((chunk) => Result.getOrThrow(decodeNativeArrivalChunk(chunk, epoch)))).toEqual(
    inputs.map((input) => nativeArrival(epoch, input)),
  )
  expect(ends).toEqual([
    {
      captureId: epoch.captureId,
      status: 'STOPPED',
      observedConsumerSequence: inputs.length,
      durableConsumerSequence: inputs.length,
      lastChunkHash: chunks.at(-1)?.contentHash ?? null,
      reason: null,
      consumerScopeCompleted: true,
    },
  ])

  const interrupted = memoryStore()
  const exit = await Effect.runPromiseExit(
    Effect.scoped(
      Effect.gen(function* () {
        const capture = yield* makeNativeArrivalJournal(epoch, interrupted.store, {
          chunkBytes: 1_024,
          queueBytes: 1_024 * 1_024,
          overflow: 'fail-incomplete',
        })
        yield* capture.observe(observation(1))
        yield* capture.observe(observation(2))
        return yield* Effect.interrupt
      }),
    ),
  )
  expect(Exit.hasInterrupts(exit)).toBe(true)
  expect(interrupted.chunks.flatMap((chunk) => Result.getOrThrow(decodeNativeArrivalChunk(chunk, epoch)))).toEqual([
    nativeArrival(epoch, observation(1)),
    nativeArrival(epoch, observation(2)),
  ])
  expect(interrupted.ends).toHaveLength(1)
  expect(interrupted.ends[0]).toMatchObject({
    status: 'STOPPED',
    observedConsumerSequence: 2,
    durableConsumerSequence: 2,
    consumerScopeCompleted: false,
  })
})

test('fail-incomplete immediately flags cross-chunk clock regression as INCOMPLETE without sealing STOPPED', async () => {
  const { chunks, ends, store } = memoryStore()
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const capture = yield* makeNativeArrivalJournal(epoch, store, {
          chunkBytes: 1,
          queueBytes: 64 * 1_024,
          overflow: 'fail-incomplete',
        })
        yield* capture.observe({ ...observation(1), availableAtMs: 2_000 })
        yield* capture.observe({ ...observation(2), availableAtMs: 1_999 })
        expect(capture.status().status).toBe('INCOMPLETE')
      }),
    ),
  )
  expect(chunks.length).toBeLessThanOrEqual(1)
  expect(ends).toHaveLength(1)
  expect(ends[0]).toMatchObject({
    status: 'INCOMPLETE',
    observedConsumerSequence: 2,
  })
  expect(ends[0]?.durableConsumerSequence).toBeLessThanOrEqual(1)
})

test.each(['fail-incomplete', 'backpressure'] as const)(
  'closing a child capture scope freezes %s observation during and after finalization',
  async (overflow) => {
    const { chunks, ends, store } = memoryStore()
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const parentScope = yield* Effect.scope
          const captureScope = yield* Scope.fork(parentScope)
          const finalizing = yield* Deferred.make<void>()
          const releaseEnd = yield* Deferred.make<void>()
          const capture = yield* makeNativeArrivalJournal(
            epoch,
            {
              ...store,
              end: (end) =>
                Deferred.succeed(finalizing, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseEnd)),
                  Effect.andThen(store.end(end)),
                ),
            },
            { chunkBytes: 1_024, queueBytes: 64 * 1_024, overflow },
          ).pipe(Effect.provideService(Scope.Scope, captureScope))
          yield* capture.observe(observation(1))
          yield* capture.observe(observation(2))
          const closing = yield* Scope.close(captureScope, Exit.void).pipe(Effect.forkChild)
          yield* Deferred.await(finalizing)
          yield* capture.observe(observation(3))
          yield* Deferred.succeed(releaseEnd, undefined)
          yield* Fiber.join(closing)
          yield* capture.observe(observation(4))
          expect(capture.status()).toMatchObject({
            status: 'STOPPED',
            observedConsumerSequence: 2,
            durableConsumerSequence: 2,
            queuedCompressedBytes: 0,
            failure: null,
          })
        }),
      ),
    )
    expect(chunks.flatMap((chunk) => Result.getOrThrow(decodeNativeArrivalChunk(chunk, epoch)))).toEqual([
      nativeArrival(epoch, observation(1)),
      nativeArrival(epoch, observation(2)),
    ])
    expect(ends).toEqual([
      {
        captureId: epoch.captureId,
        status: 'STOPPED',
        observedConsumerSequence: 2,
        durableConsumerSequence: 2,
        lastChunkHash: chunks.at(-1)?.contentHash ?? null,
        reason: null,
        consumerScopeCompleted: true,
      },
    ])
  },
)

test('compressEncodedNativeArrivalPayloadAsync rejects invalid bounds and matches async chunk output', async () => {
  const records = [
    nativeArrival(epoch, observation(1, 'αβγ-non-ascii')),
    nativeArrival(epoch, observation(2, sha256('second-encoded'))),
  ]
  const syncChunk = Result.getOrThrow(makeNativeArrivalChunk(epoch, 0, null, records))
  const asyncChunk = await Effect.runPromise(makeNativeArrivalChunkAsync(epoch, 0, null, records))
  const utf8 = Buffer.from(records.map((record) => `${JSON.stringify(record)}\n`).join(''), 'utf8')
  const payload = await Effect.runPromise(
    compressEncodedNativeArrivalPayloadAsync(
      {
        firstConsumerSequence: 1,
        lastConsumerSequence: 2,
        firstAvailableAtMs: records[0]!.availableAtMs,
        lastAvailableAtMs: records[1]!.availableAtMs,
      },
      utf8,
    ),
  )
  const sealed = Result.getOrThrow(sealNativeArrivalChunk(epoch, 0, null, payload))
  expect(sealed.header).toEqual(asyncChunk.header)
  expect(sealed.contentHash).toBe(asyncChunk.contentHash)
  expect(Buffer.compare(sealed.compressed, asyncChunk.compressed)).toBe(0)
  expect(sealed.header.recordsHash).toBe(syncChunk.header.recordsHash)
  expect(sealed.header.uncompressedBytes).toBe(syncChunk.header.uncompressedBytes)
  expect(Result.getOrThrow(decodeNativeArrivalChunk(sealed, epoch))).toEqual(records)

  const invalidCases = [
    compressEncodedNativeArrivalPayloadAsync(
      { firstConsumerSequence: 0, lastConsumerSequence: 1, firstAvailableAtMs: 1_000, lastAvailableAtMs: 1_001 },
      utf8,
    ),
    compressEncodedNativeArrivalPayloadAsync(
      { firstConsumerSequence: 2, lastConsumerSequence: 1, firstAvailableAtMs: 1_000, lastAvailableAtMs: 1_001 },
      utf8,
    ),
    compressEncodedNativeArrivalPayloadAsync(
      { firstConsumerSequence: 1, lastConsumerSequence: 2, firstAvailableAtMs: 1_002, lastAvailableAtMs: 1_001 },
      utf8,
    ),
    compressEncodedNativeArrivalPayloadAsync(
      { firstConsumerSequence: 1, lastConsumerSequence: 1, firstAvailableAtMs: 1_000, lastAvailableAtMs: 1_000 },
      Buffer.alloc(0),
    ),
    compressEncodedNativeArrivalPayloadAsync(
      { firstConsumerSequence: 1, lastConsumerSequence: 1, firstAvailableAtMs: 1_000, lastAvailableAtMs: 1_000 },
      Buffer.alloc(4 * 1024 * 1024 + 1, 0x61),
    ),
  ]
  for (const invalid of invalidCases) {
    const result = await Effect.runPromise(invalid.pipe(Effect.result))
    expect(Result.isFailure(result)).toBe(true)
  }
})

test('fail-incomplete sustains high-entropy bursts and a large head record without staging overflow, preserving exact FIFO order', async () => {
  const { chunks, ends, store } = memoryStore()
  const largeHighEntropy = observation(1, randomBytes(960 * 1024).toString('base64'))
  const smallHighEntropyPool = Array.from({ length: 64 }, () => randomBytes(1_024).toString('base64'))
  const burstRecords = 6_400 // > 24 MiB uncompressed NDJSON (> 1.5x the 16 MiB staging bound)
  const expectedTotal = burstRecords + 1
  const capture = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const capture = yield* makeNativeArrivalJournal(epoch, store, {
          chunkBytes: 256 * 1024,
          queueBytes: 64 * 1024 * 1024,
          overflow: 'fail-incomplete',
        })
        yield* capture.observe(largeHighEntropy)
        for (let index = 0; index < burstRecords; index++) {
          // Simulate projection work between chunk boundaries so event-loop turns overlap async gzip.
          if (index % 64 === 0) {
            const until = performance.now() + 2
            while (performance.now() < until) {
              // intentional bounded CPU work between yields
            }
          }
          yield* capture.observe(observation(index + 2, smallHighEntropyPool[index % smallHighEntropyPool.length]))
        }
        return capture
      }),
    ),
  )
  expect(capture.status()).toMatchObject({
    status: 'STOPPED',
    observedConsumerSequence: expectedTotal,
    durableConsumerSequence: expectedTotal,
    queuedCompressedBytes: 0,
    failure: null,
  })
  expect(ends).toHaveLength(1)
  expect(ends[0]).toMatchObject({
    status: 'STOPPED',
    observedConsumerSequence: expectedTotal,
    durableConsumerSequence: expectedTotal,
    lastChunkHash: chunks.at(-1)?.contentHash ?? null,
    reason: null,
    consumerScopeCompleted: true,
  })
  let expectedSequence = 1
  let previousHash: string | null = null
  for (const [ordinal, chunk] of chunks.entries()) {
    expect(chunk.header.ordinal).toBe(ordinal)
    expect(chunk.header.previousHash).toBe(previousHash)
    const decoded = Result.getOrThrow(decodeNativeArrivalChunk(chunk, epoch))
    for (const record of decoded) {
      expect(record.receipt.consumerSequence).toBe(expectedSequence)
      expectedSequence++
    }
    previousHash = chunk.contentHash
  }
  expect(expectedSequence - 1).toBe(expectedTotal)
}, 15_000)

test('interrupting a fail-incomplete journal mid-pipelined compression seals the exact observed prefix without duplication', async () => {
  const { chunks, ends, store } = memoryStore()
  const pool = Array.from({ length: 16 }, (_, idx) => `${sha256(`interrupt-${idx}`)}`.repeat(128))
  let observed = 0
  const exit = await Effect.runPromiseExit(
    Effect.scoped(
      Effect.gen(function* () {
        const capture = yield* makeNativeArrivalJournal(epoch, store, {
          chunkBytes: 64 * 1024,
          queueBytes: 64 * 1024 * 1024,
          overflow: 'fail-incomplete',
        })
        for (let sequence = 1; sequence <= 128; sequence++) {
          yield* capture.observe(observation(sequence, pool[sequence % pool.length]))
        }
        observed = capture.status().observedConsumerSequence
        return yield* Effect.interrupt
      }),
    ),
  )
  expect(Exit.hasInterrupts(exit)).toBe(true)
  expect(observed).toBe(128)
  const decoded = chunks.flatMap((chunk) => Result.getOrThrow(decodeNativeArrivalChunk(chunk, epoch)))
  expect(decoded.map((record) => record.receipt.consumerSequence)).toEqual(
    Array.from({ length: observed }, (_, index) => index + 1),
  )
  expect(chunks.map((chunk) => chunk.header.previousHash)).toEqual(
    chunks.map((_, index) => (index === 0 ? null : chunks[index - 1]?.contentHash)),
  )
  expect(ends).toEqual([
    {
      captureId: epoch.captureId,
      status: 'STOPPED',
      observedConsumerSequence: observed,
      durableConsumerSequence: observed,
      lastChunkHash: chunks.at(-1)?.contentHash ?? null,
      reason: null,
      consumerScopeCompleted: false,
    },
  ])
})

test('fail-incomplete drains a bounded burst under delayed durable acknowledgements in larger bounded batches without blocking observe', async () => {
  const { chunks, ends, store } = memoryStore()
  const batchSizes: number[] = []
  const batchBytes: number[] = []
  const firstAppend = await Effect.runPromise(Deferred.make<void>())
  const releaseFirstAppend = await Effect.runPromise(Deferred.make<void>())
  const totalRecords = 600
  const { capture, observedBeforeFirstDurable } = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const expectedQueuedBytes = yield* Effect.forEach(
          Array.from({ length: totalRecords }, (_, index) => index + 1),
          (sequence) =>
            compressNativeArrivalPayloadAsync([nativeArrival(epoch, observation(sequence))]).pipe(
              Effect.map((payload) => payload.compressed.byteLength),
            ),
          { concurrency: 4 },
        ).pipe(Effect.map((sizes) => sizes.reduce((sum, size) => sum + size, 0)))
        let appendIndex = 0
        let firstDurableSnapshot = 0
        const capture = yield* makeNativeArrivalJournal(
          epoch,
          {
            ...store,
            append: (batch) =>
              Effect.gen(function* () {
                const call = ++appendIndex
                batchSizes.push(batch.length)
                batchBytes.push(batch.reduce((sum, chunk) => sum + chunk.compressed.byteLength, 0))
                if (call === 1) {
                  yield* Deferred.succeed(firstAppend, undefined)
                  yield* Deferred.await(releaseFirstAppend)
                }
                yield* store.append(batch)
              }),
          },
          { chunkBytes: 1, queueBytes: 64 * 1024 * 1024, overflow: 'fail-incomplete' },
        )
        yield* capture.observe(observation(1))
        yield* Deferred.await(firstAppend)
        for (let sequence = 2; sequence <= totalRecords; sequence++) {
          yield* capture.observe(observation(sequence))
        }
        firstDurableSnapshot = capture.status().durableConsumerSequence
        // Wait until all 600 single-record chunks finish compressing and seal into pending
        // before releasing the delayed first commit; staged is empty once queuedCompressedBytes
        // reaches the exact sum of all compressed chunks.
        while (
          capture.status().status === 'RECORDING' &&
          capture.status().queuedCompressedBytes < expectedQueuedBytes
        ) {
          yield* Effect.sleep('5 millis')
        }
        expect(capture.status().queuedCompressedBytes).toBe(expectedQueuedBytes)
        yield* Deferred.succeed(releaseFirstAppend, undefined)
        while (capture.status().status === 'RECORDING' && capture.status().durableConsumerSequence < totalRecords) {
          yield* Effect.sleep('5 millis')
        }
        return { capture, observedBeforeFirstDurable: firstDurableSnapshot }
      }),
    ),
  )
  expect(observedBeforeFirstDurable).toBe(0)
  expect(capture.status()).toMatchObject({
    status: 'STOPPED',
    observedConsumerSequence: totalRecords,
    durableConsumerSequence: totalRecords,
    queuedCompressedBytes: 0,
    failure: null,
  })
  expect(batchSizes[0]).toBe(1)
  expect(Math.max(...batchSizes)).toBe(64)
  expect(batchSizes.reduce((sum, size) => sum + size, 0)).toBe(totalRecords)
  expect(Math.max(...batchBytes)).toBeLessThanOrEqual(4 * 1024 * 1024)
  expect(ends).toEqual([
    {
      captureId: epoch.captureId,
      status: 'STOPPED',
      observedConsumerSequence: totalRecords,
      durableConsumerSequence: totalRecords,
      lastChunkHash: chunks.at(-1)?.contentHash ?? null,
      reason: null,
      consumerScopeCompleted: true,
    },
  ])
  let expectedSequence = 1
  let previousHash: string | null = null
  for (const [ordinal, chunk] of chunks.entries()) {
    expect(chunk.header.ordinal).toBe(ordinal)
    expect(chunk.header.previousHash).toBe(previousHash)
    const decoded = Result.getOrThrow(decodeNativeArrivalChunk(chunk, epoch))
    for (const record of decoded) {
      expect(record.receipt.consumerSequence).toBe(expectedSequence)
      expectedSequence++
    }
    previousHash = chunk.contentHash
  }
  expect(expectedSequence - 1).toBe(totalRecords)
}, 15_000)

test('failed batch append in INCOMPLETE is never re-drained or re-appended during finalization', async () => {
  for (const overflow of ['backpressure', 'fail-incomplete'] as const) {
    const { ends, store } = memoryStore()
    let appendCalls = 0
    const capture = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const paused = yield* Deferred.make<void>()
          const writing = yield* Deferred.make<void>()
          const capture = yield* makeNativeArrivalJournal(
            epoch,
            {
              ...store,
              append: () =>
                Effect.gen(function* () {
                  appendCalls += 1
                  yield* Deferred.succeed(writing, undefined)
                  yield* Deferred.await(paused)
                  return yield* new NativeArrivalCaptureError({ message: 'synthetic append error' })
                }),
            },
            { chunkBytes: 1, queueBytes: 1_500, overflow },
          )
          yield* capture.observe(observation(1, sha256('1').repeat(4)))
          yield* Deferred.await(writing)
          if (overflow === 'fail-incomplete') {
            // Trigger queue overflow to move journal into Incomplete BEFORE the in-flight append fails.
            for (let seq = 2; seq <= 15 && capture.status().status === 'RECORDING'; seq++) {
              yield* capture.observe(observation(seq, sha256(String(seq)).repeat(4)))
              yield* Effect.yieldNow
            }
            expect(capture.status().status).toBe('INCOMPLETE')
          }
          yield* Deferred.succeed(paused, undefined)
          for (let i = 0; i < 10; i++) yield* Effect.yieldNow
          return capture
        }),
      ),
    )
    expect(appendCalls).toBe(1)
    expect(ends).toHaveLength(1)
    expect(ends[0]).toMatchObject({
      status: 'INCOMPLETE',
      durableConsumerSequence: 0,
      lastChunkHash: null,
    })
    expect(capture.status()).toMatchObject({ status: 'INCOMPLETE', durableConsumerSequence: 0 })
  }
})

test('store.end failure transitions monotonically from Ending to Incomplete without ever reporting Stopped', async () => {
  const { store } = memoryStore()
  const observedStatusesDuringEnd: string[] = []
  let captureRef: Effect.Success<ReturnType<typeof makeNativeArrivalJournal>> | undefined
  const capture = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const capture = yield* makeNativeArrivalJournal(epoch, {
          ...store,
          end: () =>
            Effect.gen(function* () {
              if (captureRef !== undefined) observedStatusesDuringEnd.push(captureRef.status().status)
              return yield* new NativeArrivalCaptureError({ message: 'synthetic end marker failure' })
            }),
        })
        captureRef = capture
        yield* capture.observe(observation(1))
        return capture
      }),
    ),
  )
  // During store.end, status must NOT have prematurely flipped to STOPPED!
  expect(observedStatusesDuringEnd).toEqual(['RECORDING'])
  // After store.end failed, status transitions monotonically to INCOMPLETE (never STOPPED -> INCOMPLETE).
  expect(capture.status().status).toBe('INCOMPLETE')
})

test.each(['backpressure', 'fail-incomplete'] as const)(
  'a non-transient append failure during %s shutdown drain still writes an INCOMPLETE end marker',
  async (overflow) => {
    const { ends, store } = memoryStore()
    let appendCalls = 0
    const capture = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const capture = yield* makeNativeArrivalJournal(
            epoch,
            {
              ...store,
              append: () =>
                Effect.suspend(() => {
                  appendCalls++
                  return Effect.fail(new NativeArrivalCaptureError({ message: 'synthetic close-drain append failure' }))
                }),
            },
            { chunkBytes: 1_024 * 1_024, queueBytes: 1_024 * 1_024, overflow },
          )
          // Observation stays below chunkBytes so append only executes during shutdown finalizer drain.
          yield* capture.observe(observation(1))
          expect(appendCalls).toBe(0)
          return capture
        }),
      ),
    )
    expect(appendCalls).toBe(1)
    expect(ends).toEqual([
      {
        captureId: epoch.captureId,
        status: 'INCOMPLETE',
        observedConsumerSequence: 1,
        durableConsumerSequence: 0,
        lastChunkHash: null,
        reason: 'synthetic close-drain append failure',
        consumerScopeCompleted: true,
      },
    ])
    expect(capture.status()).toMatchObject({
      status: 'INCOMPLETE',
      observedConsumerSequence: 1,
      durableConsumerSequence: 0,
      failure: 'synthetic close-drain append failure',
    })
  },
)

test('fail-incomplete drains compressed bursts in bounded <= 4 MiB transactions with exact continuity', async () => {
  const { chunks, ends, store } = memoryStore()
  const batchBytes: number[] = []
  const batchSizes: number[] = []
  // Pre-build 8 high-entropy payloads (600 KiB raw -> ~800 KiB single-copy v3 JSON -> ~600 KiB zstd L1).
  // Total uncompressed staged ceiling is 10 * ~800 KiB (~8.0 MiB << 16 MiB cap), while 9 backlogged chunks
  // compress to ~5.4 MiB (> 4 MiB failIncompleteDrainMaxBytes), deterministically forcing multiple <= 4 MiB drains.
  const highEntropyPool = Array.from({ length: 8 }, () => randomBytes(600 * 1024).toString('base64'))
  const totalRecords = 10
  const firstAppend = await Effect.runPromise(Deferred.make<void>())
  const releaseFirstAppend = await Effect.runPromise(Deferred.make<void>())
  const capture = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        let appendIndex = 0
        const capture = yield* makeNativeArrivalJournal(
          epoch,
          {
            ...store,
            append: (batch) =>
              Effect.gen(function* () {
                appendIndex++
                batchSizes.push(batch.length)
                batchBytes.push(batch.reduce((sum, chunk) => sum + chunk.compressed.byteLength, 0))
                if (appendIndex === 1) {
                  yield* Deferred.succeed(firstAppend, undefined)
                  yield* Deferred.await(releaseFirstAppend)
                }
                yield* store.append(batch)
              }),
          },
          { chunkBytes: 1, queueBytes: 64 * 1024 * 1024, overflow: 'fail-incomplete' },
        )
        yield* capture.observe(observation(1, highEntropyPool[0]))
        yield* Deferred.await(firstAppend)
        for (let sequence = 2; sequence <= totalRecords; sequence++) {
          yield* capture.observe(observation(sequence, highEntropyPool[sequence % highEntropyPool.length]))
        }
        // Wait until all remaining chunks finish compressing so they drain together in one backlog.
        while (capture.status().status === 'RECORDING' && capture.status().queuedCompressedBytes < 5 * 1024 * 1024) {
          yield* Effect.sleep('5 millis')
        }
        yield* Deferred.succeed(releaseFirstAppend, undefined)
        // Explicit overflow-safe wait: exit immediately if the journal transitions to INCOMPLETE.
        while (capture.status().status === 'RECORDING' && capture.status().durableConsumerSequence < totalRecords) {
          yield* Effect.sleep('5 millis')
        }
        return capture
      }),
    ),
  )
  expect(capture.status()).toMatchObject({
    status: 'STOPPED',
    observedConsumerSequence: totalRecords,
    durableConsumerSequence: totalRecords,
    queuedCompressedBytes: 0,
    failure: null,
  })
  const totalCompressedBytes = batchBytes.reduce((sum, value) => sum + value, 0)
  expect(totalCompressedBytes).toBeGreaterThan(4 * 1024 * 1024)
  expect(Math.max(...batchBytes)).toBeLessThanOrEqual(4 * 1024 * 1024)
  expect(batchBytes.length).toBeGreaterThanOrEqual(3)
  expect(ends).toHaveLength(1)
  expect(ends[0]).toMatchObject({
    status: 'STOPPED',
    observedConsumerSequence: totalRecords,
    durableConsumerSequence: totalRecords,
    lastChunkHash: chunks.at(-1)?.contentHash ?? null,
  })
  let expectedSequence = 1
  let previousHash: string | null = null
  for (const [ordinal, chunk] of chunks.entries()) {
    expect(chunk.header.ordinal).toBe(ordinal)
    expect(chunk.header.previousHash).toBe(previousHash)
    const decoded = Result.getOrThrow(decodeNativeArrivalChunk(chunk, epoch))
    for (const record of decoded) {
      expect(record.receipt.consumerSequence).toBe(expectedSequence)
      expectedSequence++
    }
    previousHash = chunk.contentHash
  }
  expect(expectedSequence - 1).toBe(totalRecords)
}, 15_000)

test('paceBootstrap paces bursts for slow-but-progressing stores and disables pacing when stalled past progress timeout', async () => {
  // Part 1: slow-but-progressing store keeps recording STOPPED with 100% prefix when paceBootstrap is called.
  const progressing = memoryStore()
  let maxQueuedSeen = 0
  const progressedCapture = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const capture = yield* makeNativeArrivalJournal(
          epoch,
          {
            ...progressing.store,
            append: (batch) => Effect.sleep('15 millis').pipe(Effect.andThen(progressing.store.append(batch))),
          },
          { chunkBytes: 1, queueBytes: 2_500, overflow: 'fail-incomplete', bootstrapProgressTimeoutMs: 5_000 },
        )
        for (let sequence = 1; sequence <= 20; sequence++) {
          yield* capture.observe(observation(sequence, sha256(`pace-${sequence}`).repeat(4)))
          yield* capture.paceBootstrap?.({ maxWaitMs: 5_000 }) ?? Effect.void
          maxQueuedSeen = Math.max(maxQueuedSeen, capture.status().queuedCompressedBytes)
        }
        return capture
      }),
    ),
  )
  expect(progressedCapture.status()).toMatchObject({
    status: 'STOPPED',
    observedConsumerSequence: 20,
    durableConsumerSequence: 20,
    failure: null,
  })
  expect(maxQueuedSeen).toBeLessThanOrEqual(2_500)
  expect(progressing.ends[0]).toMatchObject({
    status: 'STOPPED',
    observedConsumerSequence: 20,
    durableConsumerSequence: 20,
  })

  // Part 2: genuinely stalled store trips bootstrapProgressTimeoutMs, stops blocking, and fails incomplete cleanly.
  const stalled = memoryStore()
  const { capture: stalledCapture, paceReturnedWithoutCommit } = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const writing = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const capture = yield* makeNativeArrivalJournal(
          epoch,
          {
            ...stalled.store,
            append: (batch) =>
              Deferred.succeed(writing, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(stalled.store.append(batch)),
              ),
          },
          { chunkBytes: 1, queueBytes: 1_500, overflow: 'fail-incomplete', bootstrapProgressTimeoutMs: 120 },
        )
        yield* capture.observe(observation(1, sha256('stall-1').repeat(4)))
        yield* Deferred.await(writing)
        let paceReturnedWithoutCommit = false
        for (let sequence = 2; sequence <= 12 && capture.status().status === 'RECORDING'; sequence++) {
          yield* capture.observe(observation(sequence, sha256(`stall-${sequence}`).repeat(4)))
          while (capture.status().status === 'RECORDING' && capture.status().queuedCompressedBytes < 750) {
            yield* Effect.yieldNow
          }
          if (capture.status().status === 'RECORDING' && capture.status().queuedCompressedBytes >= 750) {
            const started = performance.now()
            yield* capture.paceBootstrap?.({ maxWaitMs: 5_000 }) ?? Effect.void
            const elapsed = performance.now() - started
            if (elapsed < 1_000 && capture.status().durableConsumerSequence === 0) {
              paceReturnedWithoutCommit = true
            }
          }
        }
        for (let sequence = capture.status().observedConsumerSequence + 1; sequence <= 20; sequence++) {
          yield* capture.observe(observation(sequence, sha256(`stall-${sequence}`).repeat(4)))
        }
        yield* Deferred.succeed(release, undefined)
        return { capture, paceReturnedWithoutCommit }
      }),
    ),
  )
  expect(paceReturnedWithoutCommit).toBe(true)
  expect(stalledCapture.status().status).toBe('INCOMPLETE')
  expect(stalled.ends[0]?.status).toBe('INCOMPLETE')
}, 15_000)

test('graceful handover waits for slow in-flight append within finalizerTimeoutMs without interrupting or retrying twice', async () => {
  const { chunks, ends, store } = memoryStore()
  let appendCalls = 0
  const capture = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const writing = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const capture = yield* makeNativeArrivalJournal(
          epoch,
          {
            ...store,
            append: (batch) =>
              Effect.gen(function* () {
                appendCalls++
                yield* Deferred.succeed(writing, undefined)
                yield* Deferred.await(release)
                yield* store.append(batch)
              }),
          },
          { chunkBytes: 1, queueBytes: 64 * 1024, overflow: 'fail-incomplete', finalizerTimeoutMs: 10_000 },
        )
        yield* capture.observe(observation(1))
        yield* Deferred.await(writing)
        // Release the in-flight append after 2s (beyond the old 1.66s/5s abrupt interrupt window).
        yield* Effect.sleep('2 seconds').pipe(Effect.andThen(Deferred.succeed(release, undefined)), Effect.forkChild)
        return capture
      }),
    ),
  )
  expect(appendCalls).toBe(1)
  expect(capture.status()).toMatchObject({
    status: 'STOPPED',
    observedConsumerSequence: 1,
    durableConsumerSequence: 1,
    queuedCompressedBytes: 0,
    failure: null,
  })
  expect(ends).toEqual([
    {
      captureId: epoch.captureId,
      status: 'STOPPED',
      observedConsumerSequence: 1,
      durableConsumerSequence: 1,
      lastChunkHash: chunks[0]?.contentHash ?? null,
      reason: null,
      consumerScopeCompleted: true,
    },
  ])
}, 15_000)

test('live backfill pressure in fail-incomplete mode bounds max single-commit latency without blocking observe and fails explicitly on extreme stall', async () => {
  // Part A: survivable unpaced live backfill burst (no paceBootstrap).
  const { chunks, ends, store } = memoryStore()
  const batchSizes: number[] = []
  const batchBytes: number[] = []
  const commitLatenciesMs: number[] = []
  let maxObserveMs = 0
  const totalRecords = 200
  const firstAppend = await Effect.runPromise(Deferred.make<void>())
  const releaseFirstAppend = await Effect.runPromise(Deferred.make<void>())
  const capture = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        let appendIndex = 0
        const capture = yield* makeNativeArrivalJournal(
          epoch,
          {
            ...store,
            append: (batch) =>
              Effect.gen(function* () {
                const call = ++appendIndex
                const bytes = batch.reduce((sum, chunk) => sum + chunk.compressed.byteLength, 0)
                batchSizes.push(batch.length)
                batchBytes.push(bytes)
                if (call === 1) {
                  yield* Deferred.succeed(firstAppend, undefined)
                  yield* Deferred.await(releaseFirstAppend)
                }
                const latencyMs = 2 + Math.ceil(batch.length * 0.5) + Math.ceil(bytes / (256 * 1024))
                const startedAt = performance.now()
                yield* Effect.sleep(latencyMs)
                yield* store.append(batch)
                commitLatenciesMs.push(performance.now() - startedAt)
              }),
          },
          { chunkBytes: 1, queueBytes: 64 * 1024 * 1024, overflow: 'fail-incomplete', finalizerTimeoutMs: 15_000 },
        )
        yield* capture.observe(observation(1, sha256('backfill-1')))
        yield* Deferred.await(firstAppend)
        for (let sequence = 2; sequence <= totalRecords; sequence++) {
          const startedAt = performance.now()
          yield* capture.observe(observation(sequence, sha256(`backfill-${sequence}`)))
          maxObserveMs = Math.max(maxObserveMs, performance.now() - startedAt)
        }
        // Let the compressed backlog accumulate while append 1 is blocked so batches pack up to 64 chunks.
        while (capture.status().status === 'RECORDING' && capture.status().queuedCompressedBytes < 50_000) {
          yield* Effect.sleep('5 millis')
        }
        yield* Deferred.succeed(releaseFirstAppend, undefined)
        return capture
      }),
    ),
  )
  expect(maxObserveMs).toBeLessThan(100)
  expect(Math.max(...batchSizes)).toBeLessThanOrEqual(64)
  expect(Math.max(...batchBytes)).toBeLessThanOrEqual(4 * 1024 * 1024)
  // An unsplit 200-chunk batch would sleep >= 103ms; capped <= 64-chunk batches stay well under 80ms.
  expect(Math.max(...commitLatenciesMs)).toBeLessThan(80)
  expect(capture.status()).toMatchObject({
    status: 'STOPPED',
    observedConsumerSequence: totalRecords,
    durableConsumerSequence: totalRecords,
    queuedCompressedBytes: 0,
    failure: null,
  })
  expect(ends[0]).toMatchObject({
    status: 'STOPPED',
    observedConsumerSequence: totalRecords,
    durableConsumerSequence: totalRecords,
    lastChunkHash: chunks.at(-1)?.contentHash ?? null,
    reason: null,
  })
  let expectedSequence = 1
  let previousHash: string | null = null
  for (const [ordinal, chunk] of chunks.entries()) {
    expect(chunk.header.ordinal).toBe(ordinal)
    expect(chunk.header.previousHash).toBe(previousHash)
    for (const record of Result.getOrThrow(decodeNativeArrivalChunk(chunk, epoch))) {
      expect(record.receipt.consumerSequence).toBe(expectedSequence)
      expectedSequence++
    }
    previousHash = chunk.contentHash
  }
  expect(expectedSequence - 1).toBe(totalRecords)

  // Part B: extreme unpaced stall transitions explicitly to INCOMPLETE with durable < observed.
  const stalled = memoryStore()
  const stalledCapture = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const writing = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const capture = yield* makeNativeArrivalJournal(
          epoch,
          {
            ...stalled.store,
            append: (batch) =>
              Deferred.succeed(writing, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(stalled.store.append(batch)),
              ),
          },
          { chunkBytes: 1, queueBytes: 1_500, overflow: 'fail-incomplete' },
        )
        yield* capture.observe(observation(1, sha256('stall-backfill-1').repeat(4)))
        yield* Deferred.await(writing)
        let sequence = 2
        while (capture.status().status === 'RECORDING' && sequence <= 40) {
          yield* capture.observe(observation(sequence, sha256(`stall-backfill-${sequence}`).repeat(4)))
          sequence++
          yield* Effect.yieldNow
        }
        yield* Deferred.succeed(release, undefined)
        return capture
      }),
    ),
  )
  expect(stalledCapture.status().status).toBe('INCOMPLETE')
  expect(stalled.ends[0]?.status).toBe('INCOMPLETE')
  expect(stalled.ends[0]!.durableConsumerSequence).toBeLessThan(stalled.ends[0]!.observedConsumerSequence)
}, 15_000)

test('coalesceLingerMs batches rapid chunks into a single append and flushes immediately on threshold or explicit flush', async () => {
  // 1. Multiple rapid chunks coalesce into a single append batch when coalesceLingerMs > 0.
  const coalesced = memoryStore()
  const batchSizes: number[] = []
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const appended = yield* Deferred.make<void>()
        const capture = yield* makeNativeArrivalJournal(
          epoch,
          {
            ...coalesced.store,
            append: (batch) =>
              coalesced.store.append(batch).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    batchSizes.push(batch.length)
                  }),
                ),
                Effect.tap(() => Deferred.succeed(appended, undefined)),
              ),
          },
          { chunkBytes: 1, queueBytes: 1024 * 1024, overflow: 'fail-incomplete', coalesceLingerMs: 40 },
        )
        for (let sequence = 1; sequence <= 5; sequence++) {
          yield* capture.observe(observation(sequence, `coalesce-${sequence}`))
        }
        yield* Deferred.await(appended)
      }),
    ),
  )
  expect(coalesced.chunks.length).toBe(5)
  expect(batchSizes[0]).toBeGreaterThanOrEqual(2)

  // 2. Reaching 32 chunks flushes immediately without waiting for a long linger.
  const thresholdStore = memoryStore()
  const thresholdBatchSizes: number[] = []
  const thresholdStartedMs = Date.now()
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const appended = yield* Deferred.make<void>()
        const capture = yield* makeNativeArrivalJournal(
          epoch,
          {
            ...thresholdStore.store,
            append: (batch) =>
              thresholdStore.store.append(batch).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    thresholdBatchSizes.push(batch.length)
                  }),
                ),
                Effect.tap(() => Deferred.succeed(appended, undefined)),
              ),
          },
          { chunkBytes: 1, queueBytes: 4 * 1024 * 1024, overflow: 'fail-incomplete', coalesceLingerMs: 10_000 },
        )
        for (let sequence = 1; sequence <= 32; sequence++) {
          yield* capture.observe(observation(sequence, `threshold-${sequence}`))
        }
        yield* Deferred.await(appended)
      }),
    ),
  )
  expect(Date.now() - thresholdStartedMs).toBeLessThan(3_000)
  expect(thresholdStore.chunks.length).toBe(32)
  expect(thresholdBatchSizes[0]).toBe(32)

  // A partial chunk enters asynchronous compression only when explicitly flushed.
  const flushStore = memoryStore()
  const flushStartedMs = Date.now()
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const appended = yield* Deferred.make<void>()
        const capture = yield* makeNativeArrivalJournal(
          epoch,
          {
            ...flushStore.store,
            append: (batch) =>
              flushStore.store.append(batch).pipe(Effect.tap(() => Deferred.succeed(appended, undefined))),
          },
          {
            chunkBytes: 256 * 1024,
            queueBytes: 1024 * 1024,
            overflow: 'fail-incomplete',
            coalesceLingerMs: 10_000,
          },
        )
        yield* capture.observe(observation(1, 'immediate-flush'))
        yield* capture.flush
        yield* Deferred.await(appended).pipe(Effect.timeout(1_000))
        yield* Effect.yieldNow
        expect(capture.status()).toMatchObject({ status: 'RECORDING', durableConsumerSequence: 1 })
      }),
    ),
  )
  expect(Date.now() - flushStartedMs).toBeLessThan(3_000)
  expect(flushStore.chunks.length).toBe(1)
  expect(flushStore.ends[0]).toMatchObject({ status: 'STOPPED', durableConsumerSequence: 1 })
})

test('a waiting producer wakes the coalescing writer before the next chunk can fit', async () => {
  const { store, chunks, ends } = memoryStore()
  const inputs = [observation(1), observation(2)]
  const first = Result.getOrThrow(makeNativeArrivalChunk(epoch, 0, null, [nativeArrival(epoch, inputs[0]!)]))
  const second = Result.getOrThrow(
    makeNativeArrivalChunk(epoch, 1, first.contentHash, [nativeArrival(epoch, inputs[1]!)]),
  )
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const capture = yield* makeNativeArrivalJournal(epoch, store, {
          chunkBytes: 1,
          queueBytes: first.compressed.byteLength + second.compressed.byteLength - 1,
          coalesceLingerMs: 10_000,
        })
        yield* capture.observe(inputs[0]!)
        yield* capture.observe(inputs[1]!).pipe(Effect.timeout(1_000))
        expect(capture.status().durableConsumerSequence).toBe(1)
      }),
    ),
  )
  expect(chunks.map((chunk) => chunk.contentHash)).toEqual([first.contentHash, second.contentHash])
  expect(ends[0]).toMatchObject({ status: 'STOPPED', observedConsumerSequence: 2, durableConsumerSequence: 2 })
})

test('coalescing is bounded by the first pending chunk and shutdown drains the remaining immutable prefix', async () => {
  const { store, chunks, ends } = memoryStore()
  const batches: number[][] = []
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const capture = yield* makeNativeArrivalJournal(
          epoch,
          {
            ...store,
            append: (batch) =>
              store.append(batch).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    batches.push(batch.map((chunk) => chunk.header.lastConsumerSequence))
                  }),
                ),
              ),
          },
          { chunkBytes: 1, queueBytes: 1_000_000, coalesceLingerMs: 50 },
        )
        yield* capture.observe(observation(1))
        yield* TestClock.adjust(49)
        yield* capture.observe(observation(2))
        expect(chunks).toHaveLength(0)
        yield* TestClock.adjust(1)
        expect(batches).toEqual([[1, 2]])
        yield* capture.observe(observation(3))
        expect(capture.status()).toMatchObject({ durableConsumerSequence: 2, observedConsumerSequence: 3 })
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  )
  expect(batches).toEqual([[1, 2], [3]])
  expect(chunks.flatMap((chunk) => Result.getOrThrow(decodeNativeArrivalChunk(chunk, epoch)))).toEqual(
    [1, 2, 3].map((sequence) => nativeArrival(epoch, observation(sequence))),
  )
  expect(ends[0]).toMatchObject({
    status: 'STOPPED',
    durableConsumerSequence: 3,
    lastChunkHash: chunks[2]!.contentHash,
  })
})

test('nativeArrival v3 encodes UTF-8 single-copy, binary base64 fallback, sliced Uint8Array, undefined, and tombstone payloads without copying Buffers', () => {
  const base = observation(1)
  const rawBuffer = Buffer.from(base.record.value, 'utf8')
  const padded = Buffer.concat([Buffer.from('PREFIX:'), rawBuffer, Buffer.from(':SUFFIX')])
  const sliced = new Uint8Array(padded.buffer, padded.byteOffset + 7, rawBuffer.byteLength)
  const binaryRaw = Buffer.from([0x08, 0xff, 0xfe, 0x80, 0x00, 0x41])
  const binaryPadded = Buffer.concat([Buffer.from('PAD'), binaryRaw, Buffer.from('END')])
  const binarySliced = new Uint8Array(binaryPadded.buffer, binaryPadded.byteOffset + 3, binaryRaw.byteLength)
  const { rawValue: _omitted, ...recordWithoutRawValue } = base.record
  const fromBuffer = nativeArrival(epoch, { ...base, record: { ...base.record, rawValue: rawBuffer } })
  const fromSlice = nativeArrival(epoch, { ...base, record: { ...base.record, rawValue: sliced } })
  const fromBinary = nativeArrival(epoch, {
    ...base,
    record: {
      ...base.record,
      rawValue: binaryRaw,
      rawByteLength: binaryRaw.byteLength,
      rawValueSha256: sha256(binaryRaw),
    },
  })
  const fromBinarySlice = nativeArrival(epoch, {
    ...base,
    record: {
      ...base.record,
      rawValue: binarySliced,
      rawByteLength: binaryRaw.byteLength,
      rawValueSha256: sha256(binaryRaw),
    },
  })
  const fromUndefined = nativeArrival(epoch, { ...base, record: recordWithoutRawValue })
  const fromNull = nativeArrival(epoch, {
    ...base,
    record: { ...base.record, tombstone: true, rawValue: null, rawByteLength: null, rawValueSha256: null, value: '' },
  })

  expect(fromBuffer.schemaVersion).toBe('bayn.original-market-arrival.v3')
  expect('value' in fromBuffer.record).toBe(false)
  expect('rawValueBase64' in fromBuffer).toBe(false)
  expect(fromBuffer.rawEncoding).toBe('utf8')
  expect(fromBuffer.rawValue).toBe(base.record.value)
  expect(fromSlice).toEqual(fromBuffer)
  expect(fromBinary.rawEncoding).toBe('base64')
  expect(fromBinary.rawValue).toBe(binaryRaw.toString('base64'))
  expect(fromBinarySlice).toEqual(fromBinary)
  expect(fromUndefined.rawEncoding).toBe('utf8')
  expect(fromUndefined.rawValue).toBe('')
  expect(fromNull.rawEncoding).toBe('tombstone')
  expect(fromNull.rawValue).toBeNull()
})

test('decodeNativeArrivalChunk supports backward-compatible v1 gzip + v2 arrival chunks and rejects v3 encoding tampering', () => {
  const obs1 = observation(1, '{"symbol":"BTC/USD","payload":"λ"}')
  const raw1 = Buffer.from(obs1.record.value, 'utf8')
  const obs2 = observation(2)
  const legacyV2Records: readonly OriginalMarketArrivalV2[] = [
    {
      schemaVersion: 'bayn.original-market-arrival.v2',
      availableAtMs: obs1.availableAtMs,
      record: {
        topic: obs1.record.topic,
        partition: obs1.record.partition,
        offset: obs1.record.offset,
        value: obs1.record.value,
      },
      originalTransport: nativeArrival(epoch, obs1).originalTransport,
      rawValueBase64: raw1.toString('base64'),
      receipt: {
        captureId: epoch.captureId,
        consumerEpoch: epoch.bootstrap.epoch,
        sequence: 1,
        consumerSequence: 1,
        projectionSequence: 1,
        disposition: CaptureDisposition.Accepted,
        tombstone: false,
        rawValueSha256: sha256(raw1),
        rawByteLength: raw1.byteLength,
      },
    },
    {
      schemaVersion: 'bayn.original-market-arrival.v2',
      availableAtMs: obs2.availableAtMs,
      record: {
        topic: obs2.record.topic,
        partition: obs2.record.partition,
        offset: obs2.record.offset,
        value: '',
      },
      originalTransport: nativeArrival(epoch, obs2).originalTransport,
      rawValueBase64: null,
      receipt: {
        captureId: epoch.captureId,
        consumerEpoch: epoch.bootstrap.epoch,
        sequence: 2,
        consumerSequence: 2,
        projectionSequence: 1,
        disposition: CaptureDisposition.Rejected,
        tombstone: true,
        rawValueSha256: null,
        rawByteLength: null,
      },
    },
  ]
  const legacyUtf8 = Buffer.from(legacyV2Records.map((record) => `${JSON.stringify(record)}\n`).join(''), 'utf8')
  const legacyCompressed = gzipSync(legacyUtf8, { level: 6 })
  const legacyHeader: NativeArrivalChunkHeaderV1 = {
    schemaVersion: 'bayn.native-arrival-chunk.v1',
    captureId: epoch.captureId,
    ordinal: 0,
    previousHash: null,
    firstConsumerSequence: 1,
    lastConsumerSequence: 2,
    firstAvailableAtMs: obs1.availableAtMs,
    lastAvailableAtMs: obs2.availableAtMs,
    uncompressedBytes: legacyUtf8.byteLength,
    recordsHash: sha256(legacyUtf8),
    compressedHash: sha256(legacyCompressed),
  }
  const legacyChunk: NativeArrivalChunk = {
    header: legacyHeader,
    contentHash: Result.getOrThrow(canonicalHashV1Result(legacyHeader)),
    compressed: legacyCompressed,
  }
  expect(Result.getOrThrow(decodeNativeArrivalChunk(legacyChunk, epoch))).toEqual([...legacyV2Records])

  // Verify v3 tamper rejections: lone surrogate in UTF-8, non-canonical base64, mismatched byteLength/sha256,
  // tombstone flag mismatch, and gzip bytes disguised inside a v2 zstd header.
  const validUtf8 = nativeArrival(epoch, obs1)
  const validBinaryBytes = Buffer.from([0xff, 0xfe, 0x80, 0x01])
  const validBinary = nativeArrival(epoch, {
    ...obs1,
    record: {
      ...obs1.record,
      ...decodeKafkaTransportValue(validBinaryBytes, true, true),
    },
  })
  const validTombstone = nativeArrival(epoch, {
    ...obs1,
    record: { ...obs1.record, tombstone: true, rawValue: null, rawValueSha256: null, rawByteLength: null, value: '' },
    disposition: CaptureDisposition.Rejected,
  })
  expect(validBinary.rawEncoding).toBe('base64')
  expect(verifyOriginalMarketArrivalPayload(validBinary, epoch.sources[0])?.rawBytes?.equals(validBinaryBytes)).toBe(
    true,
  )
  expect(verifyOriginalMarketArrivalPayload(validTombstone, epoch.sources[0])).toEqual({ rawBytes: null, value: '' })

  const loneSurrogate = JSON.parse('"\\uD800"') as string
  const loneSurrogateBytes = Buffer.from(loneSurrogate, 'utf8')
  const tamperedRecords: readonly unknown[] = [
    // Lone UTF-16 surrogate in rawEncoding='utf8' even if sha256/length match the U+FFFD replacement bytes.
    {
      ...validUtf8,
      rawEncoding: 'utf8',
      rawValue: loneSurrogate,
      receipt: {
        ...validUtf8.receipt,
        rawValueSha256: sha256(loneSurrogateBytes),
        rawByteLength: loneSurrogateBytes.byteLength,
      },
    },
    // Non-canonical base64 (whitespace / unpadded).
    {
      ...validBinary,
      rawValue: `${validBinary.rawValue} `,
    },
    // Mismatched rawByteLength.
    {
      ...validUtf8,
      receipt: { ...validUtf8.receipt, rawByteLength: (validUtf8.receipt.rawByteLength ?? 0) + 1 },
    },
    // Mismatched rawValueSha256.
    {
      ...validUtf8,
      receipt: { ...validUtf8.receipt, rawValueSha256: '0'.repeat(64) },
    },
    // Tombstone flag disagrees with rawEncoding.
    {
      ...validTombstone,
      receipt: { ...validTombstone.receipt, tombstone: false },
    },
    {
      ...validUtf8,
      receipt: { ...validUtf8.receipt, tombstone: true },
    },
    // Schema-illegal encoding/value pairs.
    {
      ...validUtf8,
      rawEncoding: 'tombstone',
      rawValue: '',
    },
    {
      ...validTombstone,
      rawEncoding: 'utf8',
      rawValue: null,
    },
  ]
  for (const badRecord of tamperedRecords) {
    const text = `${JSON.stringify(badRecord)}\n`
    const compressed = zstdCompressSync(text, {
      params: { [zlibConstants.ZSTD_c_compressionLevel]: nativeArrivalZstdCompressionLevel },
    })
    const header = {
      schemaVersion: 'bayn.native-arrival-chunk.v2' as const,
      compression: 'zstd' as const,
      captureId: epoch.captureId,
      ordinal: 0,
      previousHash: null,
      firstConsumerSequence: 1,
      lastConsumerSequence: 1,
      firstAvailableAtMs: obs1.availableAtMs,
      lastAvailableAtMs: obs1.availableAtMs,
      uncompressedBytes: Buffer.byteLength(text),
      recordsHash: sha256(text),
      compressedHash: sha256(compressed),
    }
    expect(
      Result.isFailure(
        decodeNativeArrivalChunk(
          { header, contentHash: Result.getOrThrow(canonicalHashV1Result(header)), compressed },
          epoch,
        ),
      ),
    ).toBe(true)
  }

  // Gzip bytes with a v2 zstd header must fail decompression cleanly.
  const v3Text = `${JSON.stringify(validUtf8)}\n`
  const wrongCodecBytes = gzipSync(v3Text)
  const wrongCodecHeader = {
    schemaVersion: 'bayn.native-arrival-chunk.v2' as const,
    compression: 'zstd' as const,
    captureId: epoch.captureId,
    ordinal: 0,
    previousHash: null,
    firstConsumerSequence: 1,
    lastConsumerSequence: 1,
    firstAvailableAtMs: obs1.availableAtMs,
    lastAvailableAtMs: obs1.availableAtMs,
    uncompressedBytes: Buffer.byteLength(v3Text),
    recordsHash: sha256(v3Text),
    compressedHash: sha256(wrongCodecBytes),
  }
  expect(
    Result.isFailure(
      decodeNativeArrivalChunk(
        {
          header: wrongCodecHeader,
          contentHash: Result.getOrThrow(canonicalHashV1Result(wrongCodecHeader)),
          compressed: wrongCodecBytes,
        },
        epoch,
      ),
    ),
  ).toBe(true)
})

test('property: v3 chooses utf8 iff lossless UTF-8 and recovers exact arbitrary byte sequences', () => {
  checkProperty(
    'native-arrival-v3-raw-encoding',
    fc.property(fc.uint8Array({ maxLength: 256 }), (bytes) => {
      const buf = Buffer.from(bytes)
      const losslessUtf8 = Buffer.from(buf.toString('utf8'), 'utf8').equals(buf)
      const arrival = nativeArrival(epoch, {
        ...observation(1),
        record: { ...observation(1).record, ...decodeKafkaTransportValue(buf, true, true) },
      })
      expect(arrival.rawEncoding).toBe(losslessUtf8 ? 'utf8' : 'base64')
      const chunk = Result.getOrThrow(makeNativeArrivalChunk(epoch, 0, null, [arrival]))
      const decoded = Result.getOrThrow(decodeNativeArrivalChunk(chunk, epoch))
      expect(decoded).toEqual([arrival])
      const verified = verifyOriginalMarketArrivalPayload(decoded[0]!, epoch.sources[0])
      expect(verified?.rawBytes?.equals(buf)).toBe(true)
    }),
  )
})

test('NativeArrivalJournalBounds.flushIntervalMs defaults to 1,000ms and respects custom 5,000ms across overflow modes', async () => {
  for (const overflow of ['backpressure', 'fail-incomplete'] as const) {
    // 1. Default flushIntervalMs (1,000ms) stages and appends after 1s.
    {
      const { store, chunks } = memoryStore()
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const capture = yield* makeNativeArrivalJournal(epoch, store, {
              chunkBytes: 512 * 1024,
              queueBytes: 4 * 1024 * 1024,
              overflow,
            })
            yield* capture.observe(observation(1))
            yield* TestClock.adjust('900 millis')
            for (let turn = 0; turn < 10; turn++) yield* Effect.yieldNow
            expect(chunks).toHaveLength(0)
            yield* TestClock.adjust('100 millis')
            for (let turn = 0; turn < 25 && capture.status().durableConsumerSequence < 1; turn++) {
              yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 1)))
            }
            expect(capture.status().durableConsumerSequence).toBe(1)
            expect(chunks).toHaveLength(1)
          }),
        ).pipe(Effect.provide(TestClock.layer())),
      )
    }

    // 2. Custom flushIntervalMs (5,000ms) holds below-threshold chunks until 5s elapses.
    {
      const { store, chunks } = memoryStore()
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const capture = yield* makeNativeArrivalJournal(epoch, store, {
              chunkBytes: 512 * 1024,
              queueBytes: 4 * 1024 * 1024,
              overflow,
              flushIntervalMs: 5_000,
            })
            yield* capture.observe(observation(1))
            yield* TestClock.adjust('1 second')
            for (let turn = 0; turn < 10; turn++) yield* Effect.yieldNow
            expect(chunks).toHaveLength(0)
            yield* TestClock.adjust('3900 millis')
            for (let turn = 0; turn < 10; turn++) yield* Effect.yieldNow
            expect(chunks).toHaveLength(0)
            yield* TestClock.adjust('100 millis')
            for (let turn = 0; turn < 25 && capture.status().durableConsumerSequence < 1; turn++) {
              yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 1)))
            }
            expect(capture.status().durableConsumerSequence).toBe(1)
            expect(chunks).toHaveLength(1)
          }),
        ).pipe(Effect.provide(TestClock.layer())),
      )
    }
  }
})
