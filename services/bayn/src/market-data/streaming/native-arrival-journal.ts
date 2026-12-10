import { Cause, Effect, Exit, Fiber, Queue, Result, Semaphore, type Scope } from 'effect'

import type { KafkaBootstrapEvidence } from './bootstrap'
import type { MarketSources } from './raw-events'
import { reportNativeArrivalFailure } from '../../error-tracking'
import {
  compressEncodedNativeArrivalPayloadAsync,
  makeNativeArrivalChunk,
  nativeArrival,
  NativeArrivalCaptureError,
  sealNativeArrivalChunk,
  type CompressedNativeArrivalPayload,
  type NativeArrival,
  type NativeArrivalChunk,
  type NativeArrivalChunkBounds,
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
  readonly bounds: NativeArrivalChunkBounds
  readonly uncompressedBytes: number
  utf8: Uint8Array | null
  started: boolean
  compressedPayload: CompressedNativeArrivalPayload | undefined
}

const maxChunkUncompressedBytes = 4 * 1024 * 1024
const maxUncompressedStagedBytes = 16 * 1024 * 1024
const asyncCompressionConcurrency = 4
const defaultDrainMaxChunks = 256
const defaultDrainMaxBytes = 8 * 1024 * 1024
const failIncompleteDrainMaxChunks = 512
const failIncompleteDrainMaxBytes = 16 * 1024 * 1024
const failIncompleteMinHeadroomBatchBytes = 4 * 1024 * 1024
const failIncompleteCoalesceMaxChunks = 16
const failIncompleteCoalesceTargetBytes = 2 * 1024 * 1024
const adaptiveChunkMinimumBytes = 64 * 1024
const adaptiveCompressionQueueBytes = 4 * 1024 * 1024
const adaptiveCompressionMaxStagedBytes = 4 * 1024 * 1024
const backlogGzipLevel = 6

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
    const drainMaxChunks = failIncomplete ? failIncompleteDrainMaxChunks : defaultDrainMaxChunks
    const drainMaxBytes = failIncomplete
      ? Math.min(failIncompleteDrainMaxBytes, Math.max(defaultDrainMaxBytes, Math.floor(bounds.queueBytes / 2)))
      : defaultDrainMaxBytes
    const minHeadroomBatchBytes = Math.min(drainMaxBytes, failIncompleteMinHeadroomBatchBytes)
    const coalesceTargetBytes = Math.min(failIncompleteCoalesceTargetBytes, Math.floor(bounds.queueBytes / 4))
    const burstChunkBytes =
      failIncomplete && bounds.chunkBytes >= adaptiveChunkMinimumBytes
        ? Math.min(maxChunkUncompressedBytes, bounds.chunkBytes * 4)
        : bounds.chunkBytes
    const wake = yield* Queue.dropping<void>(1)
    const compressWake = yield* Queue.dropping<void>(asyncCompressionConcurrency)
    const space = yield* Queue.dropping<void>(1)
    const buffer = yield* Semaphore.make(1)
    let state: 'RECORDING' | 'INCOMPLETE' | 'STOPPED' = 'RECORDING'
    let failure: NativeArrivalCaptureError | undefined
    let records: NativeArrival[] = []
    let lines: string[] = []
    let lineBounds: {
      firstConsumerSequence: number
      lastConsumerSequence: number
      firstAvailableAtMs: number
      lastAvailableAtMs: number
    } | null = null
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
    let stagedCompressedBytes = 0
    let nextToCompress = 0
    const staged: StagedArrivalBatch[] = []
    const pending: NativeArrivalChunk[] = []
    const fail = (cause: NativeArrivalCaptureError) => {
      if (failure !== undefined) return
      failure = cause
      state = 'INCOMPLETE'
      records = []
      lines = []
      lineBounds = null
      recordBytes = 0
      staged.length = 0
      nextToCompress = 0
      stagedBytes = 0
      stagedCompressedBytes = 0
      if (failIncomplete && pending.length > inFlightCount) {
        const dropped = pending.splice(inFlightCount)
        for (const chunk of dropped) queuedBytes -= chunk.compressed.byteLength
      }
      Queue.offerUnsafe(wake, undefined)
      for (let i = 0; i < asyncCompressionConcurrency; i++) Queue.offerUnsafe(compressWake, undefined)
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
      if (state !== 'RECORDING' || lines.length === 0 || lineBounds === null) return undefined
      const batchLines = lines
      const batchBounds = lineBounds
      const batchBytes = recordBytes
      lines = []
      lineBounds = null
      recordBytes = 0
      if (staged.length > 0 && stagedBytes + batchBytes > maxStagedBytes) {
        const cause = new NativeArrivalCaptureError({
          message: 'Native arrival staging queue byte bound exceeded',
        })
        fail(cause)
        return cause
      }
      const utf8 = Buffer.from(batchLines.join(''), 'utf8')
      staged.push({
        bounds: batchBounds,
        uncompressedBytes: utf8.byteLength,
        utf8,
        started: false,
        compressedPayload: undefined,
      })
      stagedBytes += utf8.byteLength
      Queue.offerUnsafe(compressWake, undefined)
      return undefined
    }
    const flushStaged = Effect.suspend(() => {
      const overflow = stageRecords()
      return overflow === undefined ? Effect.void : reportFailure(overflow)
    })
    const sealReadyStaged = (): NativeArrivalCaptureError | undefined => {
      let sealedAny = false
      while (state === 'RECORDING') {
        const head = staged[0]
        if (head === undefined || head.compressedPayload === undefined) break
        const chunk = sealNativeArrivalChunk(epoch, ordinal, previousHash, head.compressedPayload)
        if (Result.isFailure(chunk)) return chunk.failure
        staged.shift()
        if (nextToCompress > 0) nextToCompress--
        stagedCompressedBytes -= chunk.success.compressed.byteLength
        pending.push(chunk.success)
        queuedBytes += chunk.success.compressed.byteLength
        ordinal++
        previousHash = chunk.success.contentHash
        sealedAny = true
      }
      if (sealedAny) Queue.offerUnsafe(wake, undefined)
      return undefined
    }
    const claimNextStaged = (): StagedArrivalBatch | undefined => {
      while (nextToCompress < staged.length) {
        const candidate = staged[nextToCompress]
        nextToCompress++
        if (candidate !== undefined && !candidate.started && candidate.compressedPayload === undefined) {
          candidate.started = true
          return candidate
        }
      }
      return undefined
    }
    const compressItem = (item: StagedArrivalBatch) =>
      Effect.gen(function* () {
        const utf8 = item.utf8
        if (utf8 === null) return
        const compressionLevel =
          queuedBytes + stagedCompressedBytes >= adaptiveCompressionQueueBytes &&
          stagedBytes <= adaptiveCompressionMaxStagedBytes
            ? backlogGzipLevel
            : 1
        const payload = yield* compressEncodedNativeArrivalPayloadAsync(item.bounds, utf8, {
          level: compressionLevel,
        }).pipe(Effect.result)
        if (state !== 'RECORDING') return
        if (Result.isFailure(payload)) return yield* reportFailure(payload.failure)
        item.utf8 = null
        stagedBytes -= item.uncompressedBytes
        const compressedBytes = payload.success.compressed.byteLength
        if (compressedBytes > bounds.queueBytes)
          return yield* reportFailure(
            new NativeArrivalCaptureError({
              message: 'Native arrival chunk exceeds the compressed queue byte bound',
            }),
          )
        if (queuedBytes + stagedCompressedBytes + compressedBytes > bounds.queueBytes)
          return yield* reportFailure(
            new NativeArrivalCaptureError({ message: 'Native arrival compressed queue byte bound exceeded' }),
          )
        stagedCompressedBytes += compressedBytes
        item.compressedPayload = payload.success
        const sealError = sealReadyStaged()
        if (sealError !== undefined) return yield* reportFailure(sealError)
      })
    const compressAvailableStaged = Effect.gen(function* () {
      while (state === 'RECORDING') {
        const item = claimNextStaged()
        if (item === undefined) break
        yield* compressItem(item)
      }
    })
    const compressRemainingStaged = Effect.gen(function* () {
      if (state !== 'RECORDING') return
      const sealError = sealReadyStaged()
      if (sealError !== undefined) return yield* reportFailure(sealError)
      if (staged.length === 0) return
      let remaining = 0
      for (const item of staged) {
        if (item.compressedPayload === undefined) {
          item.started = false
          remaining++
        }
      }
      if (remaining === 0) return
      nextToCompress = 0
      const concurrency = Math.min(asyncCompressionConcurrency, remaining)
      yield* Effect.forEach(
        Array.from({ length: concurrency }, (_, index) => index),
        () => compressAvailableStaged,
        { concurrency, discard: true },
      )
      if (state === 'RECORDING') {
        const finalSealError = sealReadyStaged()
        if (finalSealError !== undefined) return yield* reportFailure(finalSealError)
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
        while (
          failIncomplete &&
          !closing &&
          state === 'RECORDING' &&
          staged.length > 0 &&
          pending.length < failIncompleteCoalesceMaxChunks &&
          queuedBytes < coalesceTargetBytes
        ) {
          yield* Queue.take(wake)
        }
        if (pending.length === 0) break
        const headroomBytes = Math.max(0, bounds.queueBytes - queuedBytes - stagedCompressedBytes)
        const batchMaxBytes =
          failIncomplete && !closing
            ? Math.min(drainMaxBytes, Math.max(minHeadroomBatchBytes, Math.floor(headroomBytes / 2)))
            : drainMaxBytes
        const batch: NativeArrivalChunk[] = []
        let bytes = 0
        for (const chunk of pending) {
          if (
            batch.length > 0 &&
            (batch.length >= drainMaxChunks || bytes + chunk.compressed.byteLength > batchMaxBytes)
          )
            break
          batch.push(chunk)
          bytes += chunk.compressed.byteLength
        }
        inFlightCount = batch.length
        yield* store.append(batch).pipe(
          Effect.onExit((exit) =>
            Exit.isSuccess(exit)
              ? Effect.void
              : Effect.sync(() => {
                  inFlightCount = 0
                }),
          ),
        )
        pending.splice(0, batch.length)
        inFlightCount = 0
        for (const chunk of batch) {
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
    const compressors = failIncomplete
      ? yield* Effect.forEach(
          Array.from({ length: asyncCompressionConcurrency }, (_, index) => index),
          () =>
            Effect.forever(Queue.take(compressWake).pipe(Effect.andThen(compressAvailableStaged))).pipe(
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
            ),
        )
      : []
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
        if (compressors.length > 0) yield* Fiber.interruptAll(compressors)
        yield* Fiber.interrupt(worker)
        yield* drain
        if (failIncomplete) {
          yield* compressRemainingStaged
          yield* drain
          yield* flushStaged
          yield* compressRemainingStaged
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
              if (lineBounds === null) {
                lineBounds = {
                  firstConsumerSequence: record.receipt.consumerSequence,
                  lastConsumerSequence: record.receipt.consumerSequence,
                  firstAvailableAtMs: record.availableAtMs,
                  lastAvailableAtMs: record.availableAtMs,
                }
              } else {
                lineBounds.lastConsumerSequence = record.receipt.consumerSequence
                lineBounds.lastAvailableAtMs = record.availableAtMs
              }
              lines.push(line)
              recordBytes += bytes
              const targetChunkBytes = queuedBytes > 0 || staged.length > 0 ? burstChunkBytes : bounds.chunkBytes
              if (recordBytes >= targetChunkBytes) {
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
        queuedCompressedBytes: queuedBytes + stagedCompressedBytes,
        failure: failure?.message ?? null,
      }),
    }
  })
