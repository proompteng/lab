import { Cause, Clock, Duration, Effect, Exit, Fiber, Option, Queue, Result, Semaphore, type Scope } from 'effect'
import { getNextSnapshot, initialTransition, setup, type SnapshotFrom } from 'xstate'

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

export interface NativeArrivalFailureSnapshot {
  readonly observedConsumerSequence: number
  readonly durableConsumerSequence: number
  readonly queuedCompressedBytes: number
  readonly compressedQueueByteLimit: number
  readonly stagedUncompressedBytes: number
  readonly pendingChunks: number
  readonly inFlightChunks: number
}

export interface NativeArrivalCapture {
  readonly observe: (input: NativeArrivalObservation) => Effect.Effect<void>
  readonly paceBootstrap?: (options: { readonly maxWaitMs: number }) => Effect.Effect<void>
  readonly flush: Effect.Effect<void>
  readonly status: () => {
    readonly captureId: string
    readonly status: 'RECORDING' | 'INCOMPLETE' | 'STOPPED'
    readonly observedConsumerSequence: number
    readonly durableConsumerSequence: number
    readonly queuedCompressedBytes: number
    readonly failure: string | null
    readonly failureSnapshot: NativeArrivalFailureSnapshot | null
  }
}

export type NativeArrivalQueueOverflowPolicy = 'backpressure' | 'fail-incomplete'

export interface NativeArrivalJournalBounds {
  readonly chunkBytes: number
  readonly queueBytes: number
  readonly overflow?: NativeArrivalQueueOverflowPolicy | undefined
  readonly finalizerTimeoutMs?: number | undefined
  readonly bootstrapProgressTimeoutMs?: number | undefined
  readonly coalesceLingerMs?: number | undefined
  readonly flushIntervalMs?: number | undefined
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
const defaultCoalesceLingerMs = 0
const defaultFlushIntervalMs = 1_000
const coalesceBatchChunkThreshold = 32
const defaultDrainMaxChunks = 256
const defaultDrainMaxBytes = 8 * 1024 * 1024
// Bound each fail-incomplete transaction to <= 64 chunks (2 x maxInsertBatchChunks) and <= 4 MiB compressed
// to cap WAL size (<= wal_buffers / 4) and per-commit INSERT/trigger/TOAST latency even on highly compressible backfill.
const failIncompleteDrainMaxChunks = 64
const failIncompleteDrainMaxBytes = 4 * 1024 * 1024

type NativeArrivalJournalEvent =
  | { readonly type: 'BEGIN_CLOSE' }
  | { readonly type: 'DRAINED_FOR_END' }
  | { readonly type: 'END_CONFIRMED' }
  | { readonly type: 'FAIL' }

export const nativeArrivalJournalMachine = setup({
  types: { events: {} as NativeArrivalJournalEvent },
}).createMachine({
  id: 'nativeArrivalJournal',
  initial: 'Recording',
  states: {
    Recording: {
      on: {
        BEGIN_CLOSE: { target: 'DrainingForClose' },
        FAIL: { target: 'Incomplete' },
      },
    },
    DrainingForClose: {
      on: {
        DRAINED_FOR_END: { target: 'Ending' },
        FAIL: { target: 'Incomplete' },
      },
    },
    Ending: {
      on: {
        END_CONFIRMED: { target: 'Stopped' },
        FAIL: { target: 'Incomplete' },
      },
    },
    Stopped: { type: 'final' },
    Incomplete: { type: 'final' },
  },
})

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
      ? Math.min(failIncompleteDrainMaxBytes, Math.max(1, Math.floor(bounds.queueBytes / 2)))
      : defaultDrainMaxBytes
    const finalizerTimeoutMs = Math.max(1, Math.floor(bounds.finalizerTimeoutMs ?? 5_000))
    const bootstrapProgressTimeoutMs = Math.max(1, Math.floor(bounds.bootstrapProgressTimeoutMs ?? 15_000))
    const coalesceLingerMs = Math.max(0, Math.floor(bounds.coalesceLingerMs ?? defaultCoalesceLingerMs))
    const flushIntervalMs = Math.max(1, Math.floor(bounds.flushIntervalMs ?? defaultFlushIntervalMs))
    const bootstrapHighWaterBytes = Math.max(1, Math.floor(bounds.queueBytes * 0.5))
    const bootstrapStagingHighWaterBytes = Math.max(1, Math.floor(maxStagedBytes * 0.5))
    const wake = yield* Queue.dropping<void>(1)
    const compressWake = yield* Queue.dropping<void>(asyncCompressionConcurrency)
    const space = yield* Queue.dropping<void>(1)
    const bootstrapSpace = yield* Queue.dropping<void>(1)
    const buffer = yield* Semaphore.make(1)
    let journalState: SnapshotFrom<typeof nativeArrivalJournalMachine> =
      initialTransition(nativeArrivalJournalMachine)[0]
    const sendJournal = (event: NativeArrivalJournalEvent) => {
      journalState = getNextSnapshot(nativeArrivalJournalMachine, journalState, event)
    }
    const isRecording = () => journalState.matches('Recording')
    const canDrain = () => journalState.matches('Recording') || journalState.matches('DrainingForClose')
    const isStopped = () => journalState.matches('Stopped')
    const isIncomplete = () => journalState.matches('Incomplete')
    const publicStatus = (): 'RECORDING' | 'INCOMPLETE' | 'STOPPED' =>
      isStopped() ? 'STOPPED' : isIncomplete() ? 'INCOMPLETE' : 'RECORDING'
    let failure: NativeArrivalCaptureError | undefined
    let failureSnapshot: NativeArrivalFailureSnapshot | null = null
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
    let uncertainInFlightCount = 0
    let appendFailed = false
    let stagedBytes = 0
    let stagedCompressedBytes = 0
    let nextToCompress = 0
    // A flush can run before its asynchronous compression completes. Keep the
    // requested prefix urgent until append acknowledges it, even across wakes.
    let flushThroughSequence = 0
    const requestFlush = (through: number) => {
      if (through <= flushThroughSequence) return
      flushThroughSequence = through
      Queue.offerUnsafe(wake, undefined)
    }
    let pacingPausedAtDurableSequence: number | undefined
    const staged: StagedArrivalBatch[] = []
    const pending: NativeArrivalChunk[] = []
    const dropPendingAfter = (keepCount: number) => {
      if (pending.length <= keepCount) return
      const dropped = pending.splice(keepCount)
      for (const chunk of dropped) queuedBytes -= chunk.compressed.byteLength
    }
    const fail = (cause: NativeArrivalCaptureError) => {
      if (isStopped() || failure !== undefined) return
      // Preserve the first loss boundary before releasing buffers. Projection continues after failure,
      // and an already in-flight append may still advance the durable prefix.
      failureSnapshot = Object.freeze({
        observedConsumerSequence: observedSequence,
        durableConsumerSequence: durableSequence,
        queuedCompressedBytes: queuedBytes + stagedCompressedBytes,
        compressedQueueByteLimit: bounds.queueBytes,
        stagedUncompressedBytes: stagedBytes + recordBytes,
        pendingChunks: pending.length,
        inFlightChunks: inFlightCount,
      })
      failure = cause
      sendJournal({ type: 'FAIL' })
      records = []
      lines = []
      lineBounds = null
      recordBytes = 0
      staged.length = 0
      nextToCompress = 0
      stagedBytes = 0
      stagedCompressedBytes = 0
      dropPendingAfter(appendFailed ? 0 : Math.max(inFlightCount, uncertainInFlightCount))
      Queue.offerUnsafe(wake, undefined)
      for (let i = 0; i < asyncCompressionConcurrency; i++) Queue.offerUnsafe(compressWake, undefined)
      Queue.offerUnsafe(space, undefined)
      Queue.offerUnsafe(bootstrapSpace, undefined)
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
          Effect.annotateLogs({
            captureId: epoch.captureId,
            consumerEpoch: epoch.bootstrap.epoch,
            nativeArrivalFailure: failureSnapshot,
          }),
        )
      })
    const stageRecords = (draining = false): NativeArrivalCaptureError | undefined => {
      if ((draining ? !canDrain() : !isRecording()) || lines.length === 0 || lineBounds === null) return undefined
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
    const flushStaged = (draining = false) =>
      Effect.suspend(() => {
        if (!draining && closing) return Effect.void
        const overflow = stageRecords(draining)
        return overflow === undefined ? Effect.void : reportFailure(overflow)
      })
    const sealReadyStaged = (): NativeArrivalCaptureError | undefined => {
      let sealedAny = false
      while (canDrain()) {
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
        const payload = yield* compressEncodedNativeArrivalPayloadAsync(item.bounds, utf8).pipe(Effect.result)
        if (!canDrain()) return
        if (Result.isFailure(payload)) return yield* reportFailure(payload.failure)
        item.utf8 = null
        stagedBytes -= item.uncompressedBytes
        Queue.offerUnsafe(bootstrapSpace, undefined)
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
      while (canDrain()) {
        const item = claimNextStaged()
        if (item === undefined) break
        yield* compressItem(item)
      }
    })
    const compressRemainingStaged = Effect.gen(function* () {
      if (!canDrain()) return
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
      if (canDrain()) {
        const finalSealError = sealReadyStaged()
        if (finalSealError !== undefined) return yield* reportFailure(finalSealError)
      }
    })
    const flushBackpressure = (draining = false) =>
      Effect.gen(function* () {
        if ((!draining && closing) || (draining ? !canDrain() : !isRecording()) || records.length === 0) return
        const chunk = makeNativeArrivalChunk(epoch, ordinal, previousHash, records)
        if (Result.isFailure(chunk)) return fail(chunk.failure)
        if (chunk.success.compressed.byteLength > bounds.queueBytes)
          return fail(
            new NativeArrivalCaptureError({ message: 'Native arrival chunk exceeds the compressed queue byte bound' }),
          )
        while (!closing && isRecording() && queuedBytes + chunk.success.compressed.byteLength > bounds.queueBytes) {
          requestFlush(chunk.success.header.firstConsumerSequence - 1)
          yield* Queue.take(space)
        }
        if ((!draining && closing) || (draining ? !canDrain() : !isRecording())) return
        records = []
        recordBytes = 0
        pending.push(chunk.success)
        queuedBytes += chunk.success.compressed.byteLength
        ordinal++
        previousHash = chunk.success.contentHash
        Queue.offerUnsafe(wake, undefined)
      })
    const drain = (stopOnClose: boolean) =>
      Effect.gen(function* () {
        while (!appendFailed && pending.length > 0 && (!stopOnClose || !closing)) {
          const batch: NativeArrivalChunk[] = []
          let bytes = 0
          for (const chunk of pending) {
            if (
              batch.length > 0 &&
              (batch.length >= drainMaxChunks || bytes + chunk.compressed.byteLength > drainMaxBytes)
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
                    if (Option.isSome(Cause.findErrorOption(exit.cause))) {
                      appendFailed = true
                      uncertainInFlightCount = 0
                      dropPendingAfter(0)
                    } else {
                      uncertainInFlightCount = batch.length
                      if (isIncomplete()) dropPendingAfter(batch.length)
                    }
                  }),
            ),
          )
          pending.splice(0, batch.length)
          inFlightCount = 0
          uncertainInFlightCount = 0
          for (const chunk of batch) {
            queuedBytes -= chunk.compressed.byteLength
            durableSequence = chunk.header.lastConsumerSequence
            durableHash = chunk.contentHash
          }
          Queue.offerUnsafe(space, undefined)
          Queue.offerUnsafe(bootstrapSpace, undefined)
        }
      })
    const drainForClose = drain(false).pipe(Effect.catchTag('NativeArrivalCaptureError', reportFailure))
    const shouldFlushImmediately = () =>
      closing ||
      appendFailed ||
      durableSequence < flushThroughSequence ||
      failure !== undefined ||
      pending.length >= coalesceBatchChunkThreshold ||
      queuedBytes >= Math.min(drainMaxBytes, bounds.queueBytes)
    const waitForBatch = Effect.gen(function* () {
      while (!shouldFlushImmediately()) yield* Queue.take(wake)
    }).pipe(Effect.timeoutOption(coalesceLingerMs))
    const worker = yield* Effect.gen(function* () {
      while (!closing && !appendFailed) {
        yield* Queue.take(wake)
        if (coalesceLingerMs > 0 && pending.length > 0 && !shouldFlushImmediately()) yield* waitForBatch
        if (closing || appendFailed) break
        yield* drain(true)
        if (failure !== undefined && !reportedFailure) yield* reportFailure(failure)
      }
    }).pipe(
      Effect.catchTag('NativeArrivalCaptureError', reportFailure),
      Effect.onExit((exit) =>
        closing || !isRecording()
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
                closing || !isRecording()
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
      Effect.sleep(Duration.millis(flushIntervalMs)).pipe(
        Effect.andThen(buffer.withPermit(failIncomplete ? flushStaged(false) : flushBackpressure())),
      ),
    ).pipe(Effect.forkScoped)
    yield* Effect.addFinalizer((exit) =>
      Effect.gen(function* () {
        closing = true
        sendJournal({ type: 'BEGIN_CLOSE' })
        Queue.offerUnsafe(space, undefined)
        Queue.offerUnsafe(bootstrapSpace, undefined)
        Queue.offerUnsafe(wake, undefined)
        yield* Fiber.interrupt(ticker)
        if (compressors.length > 0) yield* Fiber.interruptAll(compressors)
        if (failIncomplete || bounds.finalizerTimeoutMs !== undefined) {
          const inFlightGraceMs = Math.min(10_000, Math.max(1_000, Math.floor(finalizerTimeoutMs / 3)))
          const workerFinished = yield* Fiber.await(worker).pipe(Effect.timeoutOption(inFlightGraceMs))
          if (Option.isNone(workerFinished)) yield* Fiber.interrupt(worker)
        } else {
          yield* Fiber.interrupt(worker)
        }
        if (!appendFailed) yield* drainForClose
        if (journalState.matches('DrainingForClose')) {
          if (failIncomplete) {
            yield* compressRemainingStaged
            if (!appendFailed) yield* drainForClose
            if (journalState.matches('DrainingForClose')) {
              yield* buffer.withPermit(flushStaged(true))
              yield* compressRemainingStaged
            }
            if (failure !== undefined && !reportedFailure) yield* reportFailure(failure)
            if (!appendFailed) yield* drainForClose
          } else {
            yield* buffer.withPermit(flushBackpressure(true))
            if (failure !== undefined && !reportedFailure) yield* reportFailure(failure)
            if (!appendFailed) yield* drainForClose
          }
        } else if (failure !== undefined && !reportedFailure) {
          yield* reportFailure(failure)
        }
        if (journalState.matches('DrainingForClose') && observedSequence !== durableSequence)
          yield* reportFailure(
            new NativeArrivalCaptureError({
              message: 'Native arrival shutdown did not retain every observed delivery',
            }),
          )
        if (journalState.matches('DrainingForClose')) sendJournal({ type: 'DRAINED_FOR_END' })
        const endingCleanly = journalState.matches('Ending')
        yield* store.end({
          captureId: epoch.captureId,
          status: endingCleanly ? 'STOPPED' : 'INCOMPLETE',
          observedConsumerSequence: observedSequence,
          durableConsumerSequence: durableSequence,
          lastChunkHash: durableHash,
          reason: failure?.message ?? null,
          consumerScopeCompleted: Exit.isSuccess(exit),
        })
        if (endingCleanly) sendJournal({ type: 'END_CONFIRMED' })
      }).pipe(
        Effect.timeout(Duration.millis(finalizerTimeoutMs)),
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
      flush: Effect.suspend(() => {
        requestFlush(observedSequence)
        return buffer.withPermit(failIncomplete ? flushStaged(false) : flushBackpressure())
      }),
      paceBootstrap: ({ maxWaitMs }) =>
        Effect.suspend(() => {
          if (!failIncomplete || !isRecording() || closing || maxWaitMs <= 0) return Effect.void
          if (pacingPausedAtDurableSequence !== undefined) {
            if (durableSequence > pacingPausedAtDurableSequence) pacingPausedAtDurableSequence = undefined
            else return Effect.void
          }
          const needsPacing = () =>
            isRecording() &&
            !closing &&
            (queuedBytes + stagedCompressedBytes >= bootstrapHighWaterBytes ||
              stagedBytes + recordBytes >= bootstrapStagingHighWaterBytes)
          if (!needsPacing()) return Effect.void
          return Effect.gen(function* () {
            const clock = yield* Clock.Clock
            const startedAtMs = yield* clock.currentTimeMillis
            const deadlineMs = startedAtMs + maxWaitMs
            let lastProgressSequence = durableSequence
            let lastProgressAtMs = startedAtMs
            while (needsPacing()) {
              const nowMs = yield* clock.currentTimeMillis
              if (durableSequence > lastProgressSequence) {
                lastProgressSequence = durableSequence
                lastProgressAtMs = nowMs
              }
              const remainingWaitMs = deadlineMs - nowMs
              const remainingProgressMs = lastProgressAtMs + bootstrapProgressTimeoutMs - nowMs
              if (remainingWaitMs <= 0) break
              if (remainingProgressMs <= 0) {
                pacingPausedAtDurableSequence = durableSequence
                break
              }
              const waitMs = Math.min(remainingWaitMs, remainingProgressMs)
              yield* Queue.take(bootstrapSpace).pipe(
                Effect.timeoutOrElse({
                  duration: Duration.millis(waitMs),
                  orElse: () => Effect.void,
                }),
              )
            }
          })
        }),
      observe: failIncomplete
        ? (input) =>
            Effect.suspend(() => {
              if (closing || isStopped()) return Effect.void
              const previousObservedSequence = observedSequence
              observedSequence = input.consumerSequence
              return buffer
                .withPermit(
                  Effect.suspend(() => {
                    if (closing || !isRecording()) return Effect.succeed(false)
                    const invalid = validateObservation(input, previousObservedSequence)
                    if (invalid !== undefined) return reportFailure(invalid).pipe(Effect.as(false))
                    const record = nativeArrival(epoch, input)
                    const line = `${JSON.stringify(record)}\n`
                    const bytes = Buffer.byteLength(line)
                    if (bytes > maxChunkUncompressedBytes)
                      return reportFailure(
                        new NativeArrivalCaptureError({ message: 'Native arrival exceeds the bounded record size' }),
                      ).pipe(Effect.as(false))
                    let stagedBatch = false
                    if (recordBytes + bytes > maxChunkUncompressedBytes) {
                      const overflow = stageRecords(false)
                      if (overflow !== undefined) return reportFailure(overflow).pipe(Effect.as(false))
                      stagedBatch = true
                    }
                    if (!isRecording()) return Effect.succeed(false)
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
                    if (recordBytes >= bounds.chunkBytes) {
                      const overflow = stageRecords(false)
                      if (overflow !== undefined) return reportFailure(overflow).pipe(Effect.as(false))
                      stagedBatch = true
                    }
                    return Effect.succeed(stagedBatch)
                  }),
                )
                .pipe(Effect.flatMap((stagedBatch) => (stagedBatch ? Effect.yieldNow : Effect.void)))
            })
        : (input) =>
            Effect.suspend(() => {
              if (closing || isStopped()) return Effect.void
              const previousObservedSequence = observedSequence
              observedSequence = input.consumerSequence
              return buffer.withPermit(
                Effect.gen(function* () {
                  const previousOrdinal = ordinal
                  if (closing || !isRecording()) return
                  const invalid = validateObservation(input, previousObservedSequence)
                  if (invalid !== undefined) return fail(invalid)
                  const record = nativeArrival(epoch, input)
                  const bytes = Buffer.byteLength(JSON.stringify(record)) + 1
                  if (bytes > maxChunkUncompressedBytes)
                    return fail(
                      new NativeArrivalCaptureError({ message: 'Native arrival exceeds the bounded record size' }),
                    )
                  if (recordBytes + bytes > maxChunkUncompressedBytes) yield* flushBackpressure()
                  if (closing || !isRecording()) return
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
        status: publicStatus(),
        observedConsumerSequence: observedSequence,
        durableConsumerSequence: durableSequence,
        queuedCompressedBytes: queuedBytes + stagedCompressedBytes,
        failure: failure?.message ?? null,
        failureSnapshot,
      }),
    }
  })
