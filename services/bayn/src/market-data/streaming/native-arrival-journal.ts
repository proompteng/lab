import { Cause, Effect, Exit, Fiber, Queue, Result, Semaphore, type Scope } from 'effect'

import type { KafkaBootstrapEvidence } from './bootstrap'
import type { MarketSources } from './raw-events'
import { reportNativeArrivalFailure } from '../../error-tracking'
import {
  compressNativeArrivalPayloadAsync,
  makeNativeArrivalChunk,
  nativeArrival,
  NativeArrivalCaptureError,
  sealNativeArrivalChunk,
  type NativeArrival,
  type NativeArrivalChunk,
  type NativeArrivalEpoch,
  type NativeArrivalObservation,
} from './native-arrival'

export interface NativeArrivalEnd {
  readonly captureId: string
  readonly status: 'STOPPED' | 'INCOMPLETE'
  readonly observedConsumerSequence: number
  readonly durableConsumerSequence: number
  readonly lastChunkHash: string | null
  readonly reason: string | null
  readonly consumerScopeCompleted: boolean
}

export interface NativeArrivalStore {
  readonly begin: (epoch: NativeArrivalEpoch) => Effect.Effect<void, NativeArrivalCaptureError>
  readonly append: (chunks: readonly NativeArrivalChunk[]) => Effect.Effect<void, NativeArrivalCaptureError>
  readonly end: (end: NativeArrivalEnd) => Effect.Effect<void, NativeArrivalCaptureError>
}

export interface NativeArrivalCapture {
  readonly observe: (input: NativeArrivalObservation) => Effect.Effect<void>
  readonly flush: Effect.Effect<void>
  readonly status: () => {
    readonly captureId: string
    readonly status: 'RECORDING' | 'INCOMPLETE' | 'STOPPED'
    readonly observedConsumerSequence: number
    readonly durableConsumerSequence: number
    readonly queuedCompressedBytes: number
    readonly failure: string | null
  }
}

export type NativeArrivalQueueOverflowPolicy = 'backpressure' | 'fail-incomplete'

export interface NativeArrivalJournalBounds {
  readonly chunkBytes: number
  readonly queueBytes: number
  readonly overflow?: NativeArrivalQueueOverflowPolicy | undefined
}

export type NativeArrivalCaptureFactory = (
  bootstrap: KafkaBootstrapEvidence,
  sources: MarketSources,
) => Effect.Effect<NativeArrivalCapture, NativeArrivalCaptureError, Scope.Scope>

interface StagedArrivalBatch {
  readonly records: readonly NativeArrival[]
  readonly lines: readonly string[]
  readonly bytes: number
}

const maxChunkUncompressedBytes = 4 * 1024 * 1024
const maxUncompressedStagedBytes = 16 * 1024 * 1024
const asyncCompressionConcurrency = 4

export const makeNativeArrivalJournal = (
  epoch: NativeArrivalEpoch,
  store: NativeArrivalStore,
  bounds: NativeArrivalJournalBounds = { chunkBytes: 256 * 1024, queueBytes: 64 * 1024 * 1024 },
): Effect.Effect<NativeArrivalCapture, NativeArrivalCaptureError, Scope.Scope> =>
  Effect.gen(function* () {
    yield* store.begin(epoch)
    const overflowPolicy: NativeArrivalQueueOverflowPolicy = bounds.overflow ?? 'backpressure'
    const failIncomplete = overflowPolicy === 'fail-incomplete'
    const maxStagedBytes = Math.min(bounds.queueBytes, maxUncompressedStagedBytes)
    const wake = yield* Queue.dropping<void>(1)
    const compressWake = yield* Queue.dropping<void>(1)
    const space = yield* Queue.dropping<void>(1)
    const buffer = yield* Semaphore.make(1)
    let state: 'RECORDING' | 'INCOMPLETE' | 'STOPPED' = 'RECORDING'
    let failure: NativeArrivalCaptureError | undefined
    let records: NativeArrival[] = []
    let lines: string[] = []
    let recordBytes = 0
    let lastObservedAvailableAtMs: number | undefined
    let ordinal = 0
    let previousHash: string | null = null
    let durableHash: string | null = null
    let observedSequence = 0
    let durableSequence = 0
    let queuedBytes = 0
    let inFlightCount = 0
    let stagedBytes = 0
    const staged: StagedArrivalBatch[] = []
    const pending: NativeArrivalChunk[] = []
    const fail = (cause: NativeArrivalCaptureError) => {
      if (failure !== undefined) return
      failure = cause
      state = 'INCOMPLETE'
      records = []
      lines = []
      recordBytes = 0
      staged.length = 0
      stagedBytes = 0
      if (failIncomplete && pending.length > inFlightCount) {
        const dropped = pending.splice(inFlightCount)
        for (const chunk of dropped) queuedBytes -= chunk.compressed.byteLength
      }
      Queue.offerUnsafe(wake, undefined)
      Queue.offerUnsafe(compressWake, undefined)
      Queue.offerUnsafe(space, undefined)
    }
    let reportedFailure = false
    let closing = false
    const reportFailure = (cause: NativeArrivalCaptureError) =>
      Effect.suspend(() => {
        fail(cause)
        if (reportedFailure) return Effect.void
        reportedFailure = true
        return Effect.logError('Native market arrival retention is incomplete', cause).pipe(
          Effect.andThen(reportNativeArrivalFailure(cause)),
          Effect.annotateLogs({ captureId: epoch.captureId, consumerEpoch: epoch.bootstrap.epoch }),
        )
      })
    const stageRecords = (): NativeArrivalCaptureError | undefined => {
      if (state !== 'RECORDING' || records.length === 0) return undefined
      const batchRecords = records
      const batchLines = lines
      const batchBytes = recordBytes
      records = []
      lines = []
      recordBytes = 0
      if (staged.length > 0 && stagedBytes + batchBytes > maxStagedBytes) {
        const cause = new NativeArrivalCaptureError({
          message: 'Native arrival staging queue byte bound exceeded',
        })
        fail(cause)
        return cause
      }
      staged.push({ records: batchRecords, lines: batchLines, bytes: batchBytes })
      stagedBytes += batchBytes
      Queue.offerUnsafe(compressWake, undefined)
      return undefined
    }
    const flushStaged = Effect.suspend(() => {
      const overflow = stageRecords()
      return overflow === undefined ? Effect.void : reportFailure(overflow)
    })
    const compressStaged = Effect.gen(function* () {
      while (state === 'RECORDING' && staged.length > 0) {
        const batch = staged.slice(0, asyncCompressionConcurrency)
        const payloads = yield* Effect.forEach(
          batch,
          (item) => compressNativeArrivalPayloadAsync(item.records, item.lines).pipe(Effect.result),
          { concurrency: asyncCompressionConcurrency },
        )
        if (state !== 'RECORDING') return
        for (let index = 0; index < batch.length; index++) {
          const item = batch[index]
          const payload = payloads[index]
          if (item === undefined || payload === undefined) break
          if (Result.isFailure(payload)) return yield* reportFailure(payload.failure)
          const chunk = sealNativeArrivalChunk(epoch, ordinal, previousHash, payload.success)
          if (Result.isFailure(chunk)) return yield* reportFailure(chunk.failure)
          staged.shift()
          stagedBytes -= item.bytes
          if (chunk.success.compressed.byteLength > bounds.queueBytes)
            return yield* reportFailure(
              new NativeArrivalCaptureError({
                message: 'Native arrival chunk exceeds the compressed queue byte bound',
              }),
            )
          if (queuedBytes + chunk.success.compressed.byteLength > bounds.queueBytes)
            return yield* reportFailure(
              new NativeArrivalCaptureError({ message: 'Native arrival compressed queue byte bound exceeded' }),
            )
          pending.push(chunk.success)
          queuedBytes += chunk.success.compressed.byteLength
          ordinal++
          previousHash = chunk.success.contentHash
        }
        Queue.offerUnsafe(wake, undefined)
      }
    })
    const flushBackpressure = (draining = false) =>
      Effect.gen(function* () {
        if ((!draining && closing) || state !== 'RECORDING' || records.length === 0) return
        const chunk = makeNativeArrivalChunk(epoch, ordinal, previousHash, records)
        if (Result.isFailure(chunk)) return fail(chunk.failure)
        if (chunk.success.compressed.byteLength > bounds.queueBytes)
          return fail(
            new NativeArrivalCaptureError({ message: 'Native arrival chunk exceeds the compressed queue byte bound' }),
          )
        while (
          !closing &&
          state === 'RECORDING' &&
          queuedBytes + chunk.success.compressed.byteLength > bounds.queueBytes
        )
          yield* Queue.take(space)
        if ((!draining && closing) || state !== 'RECORDING') return
        records = []
        recordBytes = 0
        pending.push(chunk.success)
        queuedBytes += chunk.success.compressed.byteLength
        ordinal++
        previousHash = chunk.success.contentHash
        Queue.offerUnsafe(wake, undefined)
      })
    const drain = Effect.gen(function* () {
      while (pending.length > 0) {
        const batch: NativeArrivalChunk[] = []
        let bytes = 0
        for (const chunk of pending) {
          if (batch.length > 0 && (batch.length >= 256 || bytes + chunk.compressed.byteLength > 8 * 1024 * 1024)) break
          batch.push(chunk)
          bytes += chunk.compressed.byteLength
        }
        inFlightCount = batch.length
        yield* store.append(batch).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              inFlightCount = 0
            }),
          ),
        )
        for (const chunk of batch) {
          pending.shift()
          queuedBytes -= chunk.compressed.byteLength
          durableSequence = chunk.header.lastConsumerSequence
          durableHash = chunk.contentHash
        }
        Queue.offerUnsafe(space, undefined)
      }
    })
    const worker = yield* Effect.forever(
      Queue.take(wake).pipe(
        Effect.andThen(drain),
        Effect.andThen(
          Effect.suspend(() => {
            if (failure === undefined || reportedFailure) return Effect.void
            return reportFailure(failure)
          }),
        ),
      ),
    ).pipe(
      Effect.catchTag('NativeArrivalCaptureError', reportFailure),
      Effect.onExit((exit) =>
        closing || state !== 'RECORDING'
          ? Effect.void
          : reportFailure(
              new NativeArrivalCaptureError({
                message: 'Native arrival writer stopped before owner shutdown',
                cause: Exit.isFailure(exit) ? exit.cause : undefined,
              }),
            ),
      ),
      Effect.forkScoped,
    )
    const compressor = failIncomplete
      ? yield* Effect.forever(Queue.take(compressWake).pipe(Effect.andThen(compressStaged))).pipe(
          Effect.onExit((exit) =>
            closing || state !== 'RECORDING'
              ? Effect.void
              : reportFailure(
                  new NativeArrivalCaptureError({
                    message: 'Native arrival compressor stopped before owner shutdown',
                    cause: Exit.isFailure(exit) ? exit.cause : undefined,
                  }),
                ),
          ),
          Effect.forkScoped,
        )
      : undefined
    const ticker = yield* Effect.forever(
      Effect.sleep('1 second').pipe(
        Effect.andThen(failIncomplete ? flushStaged : buffer.withPermit(flushBackpressure())),
      ),
    ).pipe(Effect.forkScoped)
    yield* Effect.addFinalizer((exit) =>
      Effect.gen(function* () {
        closing = true
        Queue.offerUnsafe(space, undefined)
        yield* Fiber.interrupt(ticker)
        if (compressor !== undefined) yield* Fiber.interrupt(compressor)
        yield* Fiber.interrupt(worker)
        yield* drain
        if (failIncomplete) {
          yield* compressStaged
          yield* drain
          yield* flushStaged
          yield* compressStaged
          if (failure !== undefined && !reportedFailure) yield* reportFailure(failure)
          yield* drain
        } else {
          yield* flushBackpressure(true)
          if (failure !== undefined && !reportedFailure) yield* reportFailure(failure)
          yield* drain
        }
        if (state === 'RECORDING' && observedSequence !== durableSequence)
          yield* reportFailure(
            new NativeArrivalCaptureError({
              message: 'Native arrival shutdown did not retain every observed delivery',
            }),
          )
        if (state === 'RECORDING') state = 'STOPPED'
        yield* store.end({
          captureId: epoch.captureId,
          status: state === 'STOPPED' ? 'STOPPED' : 'INCOMPLETE',
          observedConsumerSequence: observedSequence,
          durableConsumerSequence: durableSequence,
          lastChunkHash: durableHash,
          reason: failure?.message ?? null,
          consumerScopeCompleted: Exit.isSuccess(exit),
        })
      }).pipe(
        Effect.timeout('5 seconds'),
        Effect.catchCause((cause) =>
          reportFailure(
            new NativeArrivalCaptureError({
              message: 'Native arrival finalization did not confirm a sealed prefix',
              cause: Cause.pretty(cause),
            }),
          ),
        ),
      ),
    )
    const validateObservation = (input: NativeArrivalObservation, previousObservedSequence: number) => {
      if (
        input.consumerSequence !== previousObservedSequence + 1 ||
        (input.record.tombstone === true
          ? input.record.rawValue !== null || input.record.rawValueSha256 !== null
          : input.record.rawValue === undefined ||
            input.record.rawValue === null ||
            input.record.rawValueSha256 === undefined ||
            input.record.rawValueSha256 === null ||
            input.record.rawByteLength !== input.record.rawValue.byteLength)
      )
        return new NativeArrivalCaptureError({
          message: 'Native arrival transport bytes or consumer sequence are missing',
        })
      if (
        !Number.isSafeInteger(input.availableAtMs) ||
        input.availableAtMs < 0 ||
        (lastObservedAvailableAtMs !== undefined && input.availableAtMs < lastObservedAvailableAtMs)
      )
        return new NativeArrivalCaptureError({
          message: 'Native arrival chunk is not an ordered consumer prefix',
        })
      return undefined
    }
    return {
      flush: failIncomplete
        ? Effect.suspend(() => (closing ? Effect.void : flushStaged))
        : buffer.withPermit(flushBackpressure()),
      observe: failIncomplete
        ? (input) =>
            Effect.suspend(() => {
              if (closing || state === 'STOPPED') return Effect.void
              const previousObservedSequence = observedSequence
              observedSequence = input.consumerSequence
              if (state !== 'RECORDING') return Effect.void
              const invalid = validateObservation(input, previousObservedSequence)
              if (invalid !== undefined) return reportFailure(invalid)
              const record = nativeArrival(epoch, input)
              const line = `${JSON.stringify(record)}\n`
              const bytes = Buffer.byteLength(line)
              if (bytes > maxChunkUncompressedBytes)
                return reportFailure(
                  new NativeArrivalCaptureError({ message: 'Native arrival exceeds the bounded record size' }),
                )
              let stagedBatch = false
              if (recordBytes + bytes > maxChunkUncompressedBytes) {
                const overflow = stageRecords()
                if (overflow !== undefined) return reportFailure(overflow)
                stagedBatch = true
              }
              if (state !== 'RECORDING') return Effect.void
              lastObservedAvailableAtMs = input.availableAtMs
              records.push(record)
              lines.push(line)
              recordBytes += bytes
              if (recordBytes >= bounds.chunkBytes) {
                const overflow = stageRecords()
                if (overflow !== undefined) return reportFailure(overflow)
                stagedBatch = true
              }
              return stagedBatch ? Effect.yieldNow : Effect.void
            })
        : (input) =>
            Effect.suspend(() => {
              if (closing || state === 'STOPPED') return Effect.void
              const previousObservedSequence = observedSequence
              observedSequence = input.consumerSequence
              return buffer.withPermit(
                Effect.gen(function* () {
                  const previousOrdinal = ordinal
                  if (closing || state !== 'RECORDING') return
                  const invalid = validateObservation(input, previousObservedSequence)
                  if (invalid !== undefined) return fail(invalid)
                  const record = nativeArrival(epoch, input)
                  const bytes = Buffer.byteLength(JSON.stringify(record)) + 1
                  if (bytes > maxChunkUncompressedBytes)
                    return fail(
                      new NativeArrivalCaptureError({ message: 'Native arrival exceeds the bounded record size' }),
                    )
                  if (recordBytes + bytes > maxChunkUncompressedBytes) yield* flushBackpressure()
                  if (closing || state !== 'RECORDING') return
                  lastObservedAvailableAtMs = input.availableAtMs
                  records.push(record)
                  recordBytes += bytes
                  if (recordBytes >= bounds.chunkBytes) yield* flushBackpressure()
                  if (ordinal !== previousOrdinal) yield* Effect.yieldNow
                }),
              )
            }),
      status: () => ({
        captureId: epoch.captureId,
        status: state,
        observedConsumerSequence: observedSequence,
        durableConsumerSequence: durableSequence,
        queuedCompressedBytes: queuedBytes,
        failure: failure?.message ?? null,
      }),
    }
  })
