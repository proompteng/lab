import { MarketKind } from '../../instruments'
import { currentEntryMarketEnabled } from '../../execution/trading-scope'
import { equitySessionHistoryMinutes, marketHistoryMinutes, marketQuoteMaximumAgeMs } from '../history'
import { marketFeatureClockSkewAllowanceMs } from '../features/feature-core'
import { randomUUID } from 'node:crypto'
import { sha256 } from '../../hash'
import { parseUtcMillis } from '../../time'
import { CaptureDisposition } from './transport-evidence'
import {
  bootstrapKafkaPartitions,
  canonicalPositions,
  kafkaBootstrapComplete,
  KafkaBootstrapTimestampPolicy,
  type KafkaBootstrapEvidence,
  type KafkaPartitionPosition,
} from './bootstrap'
import {
  Base,
  Consumer,
  findErrorBy,
  MessagesStreamFallbackModes,
  MessagesStreamModes,
  stringDeserializers,
  type MessagesStream,
  type Offsets,
} from '@platformatic/kafka'
import {
  Cause,
  Clock,
  Context,
  Data,
  Deferred,
  Duration,
  Effect,
  Exit,
  Queue,
  Redacted,
  Result,
  Schedule,
  Scope,
  Semaphore,
  Stream,
} from 'effect'
import { assign, getNextSnapshot, initialTransition, setup, type SnapshotFrom } from 'xstate'
import { MarketChangeReason, type MarketChangedWakeup } from '../../execution/events'
import { makeKafkaArrivalEnvelope } from './arrival-envelope'
import type { NativeArrivalCapture, NativeArrivalCaptureFactory } from './native-arrival-journal'
import {
  activeNativeArrivalCaptureWindow,
  hasRemainingNativeArrivalCaptureWindows,
  maximumNativeArrivalCaptureWindowDurationMs,
  maximumNativeArrivalScheduleSleepMs,
  nextNativeArrivalCaptureWindow,
} from './native-arrival-schedule'
import {
  featureAvailabilityMeasurement,
  partitionLagMeasurements,
  projectionCoverageMeasurements,
  safeKafkaFailureCodes,
  snapshotCutMeasurement,
  snapshotFailureMeasurement,
} from './telemetry'

import {
  createLiveStreamingProjection,
  topicPartitionKey,
  type LiveReadableProjection,
  type StreamingProjection,
} from './projection'
import { compactStreamingProjection } from './query-cut'
import { inspectStreamingPricingQuote } from './snapshot'
import {
  base64MarketTopics,
  kafkaProducerClockSkewAllowanceMs,
  marketSourceKind,
  type KafkaMarketRecord,
  type MarketSources,
} from './raw-events'
import {
  IntradaySnapshotPurpose,
  type IntradaySnapshotFailure,
  type IntradaySnapshotQuery,
  type ObservedPricingQuoteState,
} from '../intraday/model'
import { hasObservedEntryFeature } from './inputs'

export interface KafkaMarketConfig {
  readonly webullBarsTopic?: string | undefined
  readonly technicalFeaturesTopic?: string | undefined
  readonly taSignalsTopic?: string | undefined
  readonly brokers: readonly string[]
  readonly username: string
  readonly password: Redacted.Redacted<string>
  readonly groupPrefix: string
  readonly operationTimeoutMs: number
  readonly bootstrapTimeoutMs: number
  readonly timestampPolicy: KafkaBootstrapTimestampPolicy
}
export class KafkaMarketFailure extends Data.TaggedError('KafkaMarketFailure')<{
  readonly operation: 'connect' | 'bootstrap' | 'consume' | 'close' | 'read'
  readonly message: string
  readonly httpStatus?: number
  readonly cause?: unknown
  readonly retryable?: false
}> {}

export enum KafkaInvalidationReason {
  Reassigned = 'PARTITIONS_REASSIGNED',
  Rejoined = 'GROUP_REJOINED',
  Rebalanced = 'GROUP_REBALANCED',
  HeartbeatStalled = 'HEARTBEAT_STALLED',
  BootstrapDeadlineExceeded = 'BOOTSTRAP_DEADLINE_EXCEEDED',
  TransportFailure = 'TRANSPORT_FAILURE',
}

class KafkaAssignmentInvalidation extends Data.TaggedError('KafkaAssignmentInvalidation')<{
  readonly reason: KafkaInvalidationReason
}> {}

class KafkaBootstrapDeadlineExceeded extends Data.TaggedError('KafkaBootstrapDeadlineExceeded')<{}> {}

const invalidationReason = (cause: unknown): KafkaInvalidationReason => {
  if (cause instanceof KafkaBootstrapDeadlineExceeded) return KafkaInvalidationReason.BootstrapDeadlineExceeded
  return cause instanceof KafkaAssignmentInvalidation ? cause.reason : KafkaInvalidationReason.TransportFailure
}

// Local catch-up exhaustion is not a Kafka protocol or network error.
const projectionFailureCodes = (cause: unknown): readonly string[] =>
  cause instanceof KafkaBootstrapDeadlineExceeded ? [] : safeKafkaFailureCodes(cause)

const failure = (operation: KafkaMarketFailure['operation'], message: string, cause?: unknown) =>
  new KafkaMarketFailure({ operation, message, ...(cause === undefined ? {} : { cause }) })

export interface KafkaConsumedRecord extends KafkaMarketRecord {
  readonly timestampMs: number
  readonly leaderEpoch: number
  readonly rawValueSha256?: string | null | undefined
  readonly rawByteLength?: number | null
  readonly tombstone?: boolean
  readonly rawValue?: Uint8Array | null
}
export interface KafkaProjectionStream extends AsyncIterable<KafkaConsumedRecord> {
  readonly queuedRecords: () => number
  /** Positions include skipped transaction/control offsets. False while any delivered record is unincorporated. */
  readonly drainedPositions: () => readonly KafkaPartitionPosition[] | undefined
}
export interface KafkaProjectionTransport {
  readonly offsets: (topics: readonly string[], timestamp: bigint) => Promise<readonly KafkaPartitionPosition[]>
  readonly consume: (
    positions: readonly KafkaPartitionPosition[],
    invalidated: (cause: unknown) => void,
    progressed: () => void,
  ) => Promise<KafkaProjectionStream>
  readonly close: () => Promise<KafkaProjectionClosed>
}
export type KafkaProjectionClosed =
  | { readonly _tag: 'Closed' }
  | { readonly _tag: 'ClosedAfterCoordinatorFailure'; readonly cause: unknown }
export type KafkaTransportValueEncoding = 'utf-8' | 'base64'
export type KafkaProjectionTransportFactory = (
  config: KafkaMarketConfig,
  epoch: string,
  captureRawIdentity?: boolean,
  captureRawValues?: boolean,
  base64Topics?: ReadonlySet<string>,
) => KafkaProjectionTransport

export const decodeKafkaTransportValue = (
  value: Buffer | undefined,
  captureRawIdentity = false,
  captureRawValues = false,
  encoding: KafkaTransportValueEncoding = 'utf-8',
) => {
  if (value === undefined) {
    if (!captureRawIdentity) throw new Error('Kafka market message has no payload')
    return {
      value: '',
      rawValueSha256: null,
      rawByteLength: null,
      tombstone: true,
      ...(captureRawValues ? { rawValue: null } : {}),
    }
  }
  return {
    rawByteLength: value.byteLength,
    ...(captureRawIdentity ? { rawValueSha256: sha256(value) } : {}),
    ...(captureRawValues ? { rawValue: value } : {}),
    value: encoding === 'base64' ? value.toString('base64') : value.toString('utf-8'),
  }
}

export const kafkaCaptureDisposition = (previous: StreamingProjection, next: StreamingProjection) => {
  if (
    next.rejections !== previous.rejections ||
    next.technicalRejections !== previous.technicalRejections ||
    next.webull.rejections !== previous.webull.rejections ||
    next.webull.mqttRejections !== previous.webull.mqttRejections ||
    next.taSignals.rejections !== previous.taSignals.rejections
  )
    return CaptureDisposition.Rejected
  return next.lastUnretainedBarSequence !== previous.lastUnretainedBarSequence ||
    next.bars !== previous.bars ||
    next.quotes !== previous.quotes ||
    next.trades !== previous.trades ||
    next.features !== previous.features ||
    next.technicalFeatures !== previous.technicalFeatures ||
    next.webull.bars !== previous.webull.bars ||
    next.webull.mqtt !== previous.webull.mqtt ||
    next.taSignals.symbols !== previous.taSignals.symbols
    ? CaptureDisposition.Accepted
    : CaptureDisposition.Ignored
}

const positionList = (offsets: Offsets): readonly KafkaPartitionPosition[] =>
  [...offsets].flatMap(([topic, values]) =>
    values.map((offset, partition) => ({ topic, partition, offset: String(offset) })),
  )

export const platformaticProjectionTransport: KafkaProjectionTransportFactory = (
  config,
  epoch,
  captureRawIdentity = false,
  captureRawValues = false,
  base64Topics,
) => {
  const binaryTopics =
    base64Topics ?? (config.taSignalsTopic === undefined ? undefined : new Set([config.taSignalsTopic]))
  const consumer = new Consumer<string, Buffer, string, string>({
    clientId: `bayn-market-${epoch}`,
    groupId: `${config.groupPrefix}-${epoch}`,
    bootstrapBrokers: [...config.brokers],
    deserializers: { ...stringDeserializers, value: (data?: Buffer) => data },
    sasl: { mechanism: 'SCRAM-SHA-512', username: config.username, password: Redacted.value(config.password) },
    autocreateTopics: false,
    timeout: config.operationTimeoutMs,
    requestTimeout: config.operationTimeoutMs,
    connectTimeout: config.operationTimeoutMs,
    retries: 2,
    retryDelay: 250,
  })
  let closePromise: Promise<KafkaProjectionClosed> | undefined
  let active: MessagesStream<string, Buffer, string, string> | undefined
  const close = (): Promise<KafkaProjectionClosed> => {
    if (closePromise === undefined) {
      active?.destroy()
      closePromise = new Promise<KafkaProjectionClosed>((resolve, reject) => {
        consumer.close(true, (error) => {
          if (error === null || error === undefined) {
            resolve({ _tag: 'Closed' })
            return
          }
          // The SDK returns before closing its connection pool when LeaveGroup fails.
          // A lost coordinator acknowledgement cannot keep this offset-free reader alive.
          Base.prototype.close.call(consumer).then(
            () => {
              if (
                findErrorBy(error, 'apiId', 'COORDINATOR_NOT_AVAILABLE') !== null &&
                findErrorBy(error, 'canRetry', false) === null
              )
                resolve({ _tag: 'ClosedAfterCoordinatorFailure', cause: error })
              else reject(error)
            },
            (closeError) => reject(new AggregateError([error, closeError], 'Kafka consumer teardown failed')),
          )
        })
      })
    }
    return closePromise
  }
  return {
    offsets: async (topics, timestamp) =>
      positionList(await consumer.listOffsets({ topics: [...topics], timestamp, isolationLevel: 1 })),
    consume: async (positions, invalidated, progressed) => {
      let joined = false
      consumer.on('consumer:group:join', () => {
        if (joined && closePromise === undefined)
          invalidated(new KafkaAssignmentInvalidation({ reason: KafkaInvalidationReason.Reassigned }))
        joined = true
      })
      consumer.on('consumer:group:rejoin', () => {
        if (closePromise === undefined)
          invalidated(new KafkaAssignmentInvalidation({ reason: KafkaInvalidationReason.Rejoined }))
      })
      consumer.on('consumer:group:rebalance', () => {
        if (closePromise === undefined)
          invalidated(new KafkaAssignmentInvalidation({ reason: KafkaInvalidationReason.Rebalanced }))
      })
      consumer.on('consumer:heartbeat:stalled', () => {
        if (closePromise === undefined)
          invalidated(new KafkaAssignmentInvalidation({ reason: KafkaInvalidationReason.HeartbeatStalled }))
      })
      const source = await new Promise<MessagesStream<string, Buffer, string, string>>((resolve, reject) => {
        if (closePromise !== undefined) {
          reject(new Error('Kafka consumer is closed'))
          return
        }
        consumer.consume(
          {
            topics: [...new Set(positions.map((position) => position.topic))],
            mode: MessagesStreamModes.MANUAL,
            fallbackMode: MessagesStreamFallbackModes.FAIL,
            offsets: positions.map((position) => ({ ...position, offset: BigInt(position.offset) })),
            autocommit: false,
            isolationLevel: 1,
            highWaterMark: 256,
            maxBytes: 1_048_576,
            maxBytesPerPartition: 262_144,
            maxWaitTime: 25,
          },
          (error, stream) => {
            if (error !== null && error !== undefined) {
              reject(error)
              return
            }
            if (stream === undefined) {
              reject(new Error('Kafka consumer returned no stream'))
              return
            }
            // Node can run _construct and emit an error before a Promise continuation attaches the iterator.
            stream.on('error', (cause) => {
              if (closePromise === undefined) invalidated(cause)
            })
            if (closePromise !== undefined) {
              stream.destroy()
              reject(new Error('Kafka consumer closed during stream acquisition'))
              return
            }
            active = stream
            resolve(stream)
          },
        )
      })
      let pending = false
      source.on('readable', () => {
        if (source.readableLength > 0) pending = true
      })
      source.on('fetch', progressed)
      source.on('offsets', progressed)
      return {
        queuedRecords: () => source.readableLength,
        drainedPositions: () =>
          pending || source.readableLength !== 0
            ? undefined
            : positions.map(({ topic, partition }) => ({
                topic,
                partition,
                offset: String(source.offsetsToFetch.get(topicPartitionKey(topic, partition)) ?? -1n),
              })),
        [Symbol.asyncIterator]() {
          const iterator = source[Symbol.asyncIterator]()
          return {
            next: async (): Promise<IteratorResult<KafkaConsumedRecord>> => {
              pending = source.readableLength > 0
              progressed()
              const result = await iterator.next()
              if (result.done === true) {
                pending = false
                progressed()
                return { done: true, value: undefined }
              }
              pending = true
              const message = result.value
              const encoding: KafkaTransportValueEncoding =
                binaryTopics?.has(message.topic) === true ? 'base64' : 'utf-8'
              const payload = decodeKafkaTransportValue(message.value, captureRawIdentity, captureRawValues, encoding)
              return {
                done: false,
                value: {
                  topic: message.topic,
                  partition: message.partition,
                  offset: String(message.offset),
                  ...payload,
                  timestampMs: Number(message.timestamp),
                  leaderEpoch: message.leaderEpoch,
                },
              }
            },
            return: async (): Promise<IteratorResult<KafkaConsumedRecord>> => {
              pending = false
              await close()
              await iterator.return?.()
              return { done: true, value: undefined }
            },
          }
        },
      }
    },
    close,
  }
}

export interface KafkaProjectionCut {
  readonly projection: StreamingProjection
  readonly bootstrap: KafkaBootstrapEvidence
  readonly positions: readonly KafkaPartitionPosition[]
}
export interface LiveKafkaProjectionCut {
  readonly projection: LiveReadableProjection
  readonly bootstrap: KafkaBootstrapEvidence
  readonly positions: readonly KafkaPartitionPosition[]
}
export interface KafkaProjectionRead extends KafkaProjectionCut {
  readonly consumerSequence: number
  readonly deliveredPositions: readonly KafkaPartitionPosition[]
}
export class KafkaMarketProjection extends Context.Service<
  KafkaMarketProjection,
  {
    readonly check: Effect.Effect<void, KafkaMarketFailure>
    readonly hasEntryFeature: (query: IntradaySnapshotQuery) => Effect.Effect<boolean, KafkaMarketFailure>
    readonly inspectPricingQuote?: (
      query: IntradaySnapshotQuery,
      sustainedStaleAfterMs: number,
    ) => Effect.Effect<ObservedPricingQuoteState, KafkaMarketFailure>
    readonly read: (
      query: IntradaySnapshotQuery,
    ) => Effect.Effect<KafkaProjectionRead, KafkaMarketFailure | IntradaySnapshotFailure>
    readonly status: Effect.Effect<{
      readonly epoch: string
      readonly ready: boolean
      readonly sequence: number
      readonly bootstrapDeadlineAtMs: number | null
      readonly failure?: string
    }>
    readonly startWakeups: (
      publish: (event: MarketChangedWakeup) => Effect.Effect<void, KafkaMarketFailure>,
    ) => Effect.Effect<void, KafkaMarketFailure, Scope.Scope>
  }
>()('@proompteng/bayn/KafkaMarketProjection') {}

export interface NativeArrivalCaptureDeadline {
  readonly untilMs: number
  readonly onExpired?: Effect.Effect<void>
}

export interface NativeArrivalCaptureWindowSchedule {
  readonly windows: readonly {
    readonly startMs?: number | undefined
    readonly untilMs: number
  }[]
  readonly onWindowClosed?: Effect.Effect<void>
  readonly onAllExpired?: Effect.Effect<void>
}

type NormalizedCaptureWindow = {
  readonly startMs: number | undefined
  readonly untilMs: number
}

const normalizeCaptureSchedule = (
  deadline: NativeArrivalCaptureDeadline | NativeArrivalCaptureWindowSchedule,
): Effect.Effect<{
  readonly windows: readonly NormalizedCaptureWindow[]
  readonly onWindowClosed?: Effect.Effect<void> | undefined
  readonly onAllExpired?: Effect.Effect<void> | undefined
}> => {
  if ('untilMs' in deadline) {
    if (!Number.isSafeInteger(deadline.untilMs))
      return Effect.die('Native arrival capture deadline must be a safe UTC epoch millisecond')
    return Effect.succeed({
      windows: [{ startMs: undefined, untilMs: deadline.untilMs }],
      onAllExpired: deadline.onExpired,
    })
  }
  if (deadline.windows.length === 0)
    return Effect.die('Native arrival capture schedule must contain at least one bounded UTC window')
  const normalized: NormalizedCaptureWindow[] = []
  let previousUntilMs: number | undefined
  for (const [index, window] of deadline.windows.entries()) {
    if (!Number.isSafeInteger(window.untilMs))
      return Effect.die('Native arrival capture deadline must be a safe UTC epoch millisecond')
    if (window.startMs !== undefined) {
      if (
        !Number.isSafeInteger(window.startMs) ||
        window.untilMs <= window.startMs ||
        window.untilMs - window.startMs > maximumNativeArrivalCaptureWindowDurationMs
      )
        return Effect.die('Native arrival capture schedule window bounds are invalid')
    } else if (index > 0) {
      return Effect.die('Native arrival capture schedule windows after the first require an explicit start boundary')
    }
    if (previousUntilMs !== undefined && (window.startMs === undefined || window.startMs <= previousUntilMs))
      return Effect.die('Native arrival capture schedule windows must be strictly ordered and disjoint')
    normalized.push({ startMs: window.startMs, untilMs: window.untilMs })
    previousUntilMs = window.untilMs
  }
  return Effect.succeed({
    windows: normalized,
    onWindowClosed: deadline.onWindowClosed,
    onAllExpired: deadline.onAllExpired,
  })
}

type KafkaProjectionEpochContext = {
  readonly bootstrapDeadlineAtMs: number | null
  readonly closeReason: 'none' | 'rotate' | 'failure'
}

type KafkaProjectionEpochEvent =
  | { readonly type: 'START_EPOCH' }
  | { readonly type: 'BOOTSTRAP_DEADLINE_SET'; readonly deadlineAtMs: number }
  | { readonly type: 'BOOTSTRAPPED' }
  | { readonly type: 'CAUGHT_UP' }
  | { readonly type: 'ROTATE_CAPTURE' }
  | { readonly type: 'INVALIDATE' }
  | { readonly type: 'CLOSE_EPOCH' }
  | { readonly type: 'EPOCH_CLOSED'; readonly ownerClosing: boolean }
  | { readonly type: 'RETRY_ELAPSED' }
  | { readonly type: 'OWNER_CLOSE' }

export const kafkaProjectionEpochMachine = setup({
  types: { context: {} as KafkaProjectionEpochContext, events: {} as KafkaProjectionEpochEvent },
  guards: {
    isOwnerClosing: ({ event }) => event.type === 'EPOCH_CLOSED' && event.ownerClosing,
    isRotating: ({ context, event }) => event.type === 'EPOCH_CLOSED' && context.closeReason === 'rotate',
  },
  actions: {
    resetEpoch: assign({
      bootstrapDeadlineAtMs: () => null,
      closeReason: () => 'none' as const,
    }),
    recordBootstrapDeadline: assign({
      bootstrapDeadlineAtMs: ({ context, event }) =>
        event.type === 'BOOTSTRAP_DEADLINE_SET' ? event.deadlineAtMs : context.bootstrapDeadlineAtMs,
    }),
    clearBootstrapDeadline: assign({
      bootstrapDeadlineAtMs: () => null,
    }),
    markRotate: assign({
      bootstrapDeadlineAtMs: () => null,
      closeReason: () => 'rotate' as const,
    }),
    markFailure: assign({
      closeReason: () => 'failure' as const,
    }),
    clearCloseReason: assign({
      closeReason: () => 'none' as const,
    }),
  },
}).createMachine({
  id: 'kafkaProjectionEpoch',
  context: { bootstrapDeadlineAtMs: null, closeReason: 'none' },
  initial: 'Idle',
  states: {
    Idle: {
      on: {
        START_EPOCH: { target: 'Bootstrapping', actions: 'resetEpoch' },
        OWNER_CLOSE: { target: 'Closed', actions: 'clearCloseReason' },
      },
    },
    Bootstrapping: {
      on: {
        BOOTSTRAP_DEADLINE_SET: { target: 'Bootstrapping', actions: 'recordBootstrapDeadline' },
        BOOTSTRAPPED: { target: 'CatchingUp' },
        ROTATE_CAPTURE: { target: 'RotatingCapture', actions: 'markRotate' },
        INVALIDATE: { target: 'Invalidated', actions: 'markFailure' },
        OWNER_CLOSE: { target: 'Closed', actions: 'clearCloseReason' },
      },
    },
    CatchingUp: {
      on: {
        CAUGHT_UP: { target: 'Ready', actions: 'clearBootstrapDeadline' },
        ROTATE_CAPTURE: { target: 'RotatingCapture', actions: 'markRotate' },
        INVALIDATE: { target: 'Invalidated', actions: 'markFailure' },
        OWNER_CLOSE: { target: 'Closed', actions: 'clearCloseReason' },
      },
    },
    Ready: {
      on: {
        ROTATE_CAPTURE: { target: 'RotatingCapture', actions: 'markRotate' },
        INVALIDATE: { target: 'Invalidated', actions: 'markFailure' },
        OWNER_CLOSE: { target: 'Closed', actions: 'clearCloseReason' },
      },
    },
    RotatingCapture: {
      on: {
        CLOSE_EPOCH: { target: 'ClosingEpoch' },
        OWNER_CLOSE: { target: 'Closed', actions: 'clearCloseReason' },
      },
    },
    Invalidated: {
      on: {
        CLOSE_EPOCH: { target: 'ClosingEpoch' },
        OWNER_CLOSE: { target: 'Closed', actions: 'clearCloseReason' },
      },
    },
    ClosingEpoch: {
      on: {
        EPOCH_CLOSED: [
          { guard: 'isOwnerClosing', target: 'Closed', actions: 'clearCloseReason' },
          { guard: 'isRotating', target: 'Idle', actions: 'clearCloseReason' },
          { target: 'BackoffRetry', actions: 'clearCloseReason' },
        ],
        OWNER_CLOSE: { target: 'Closed', actions: 'clearCloseReason' },
      },
    },
    BackoffRetry: {
      on: {
        RETRY_ELAPSED: { target: 'Idle' },
        OWNER_CLOSE: { target: 'Closed', actions: 'clearCloseReason' },
      },
    },
    Closed: { type: 'final' },
  },
})

export const makeKafkaMarketProjection = (
  config: KafkaMarketConfig,
  universe: MarketSources,
  factory: KafkaProjectionTransportFactory = platformaticProjectionTransport,
  diagnosticStartMs?: number,
  captureFactory?: NativeArrivalCaptureFactory,
  notifications?: {
    readonly changed: (reason: MarketChangedWakeup['reason']) => Effect.Effect<void>
  },
  captureDeadline?: NativeArrivalCaptureDeadline | NativeArrivalCaptureWindowSchedule,
) =>
  Effect.gen(function* () {
    const clock = yield* Clock.Clock
    const owner = yield* Effect.scope
    const schedule =
      captureFactory === undefined || captureDeadline === undefined
        ? undefined
        : yield* normalizeCaptureSchedule(captureDeadline)
    const scheduleWindows = schedule?.windows
    const captureOnWindowClosed = schedule?.onWindowClosed
    const captureOnAllExpired = schedule?.onAllExpired
    const captureLock = yield* Semaphore.make(1)
    const scheduleWake = yield* Queue.dropping<void>(1)
    let ownerClosing = false
    let allExpiredNotified = false
    type ActiveCaptureHandle = {
      readonly capture: NativeArrivalCapture
      readonly untilMs: number | undefined
      readonly isFrozen: () => boolean
      readonly freeze: () => void
      readonly close: (exit: Exit.Exit<unknown, unknown>) => Effect.Effect<void>
    }
    let activeCapture: ActiveCaptureHandle | undefined
    type ActiveCycleHandle = {
      readonly epoch: string
      readonly window: NormalizedCaptureWindow | undefined
      readonly rotate: Deferred.Deferred<void>
      rotationSignaled: boolean
    }
    let currentCycle: ActiveCycleHandle | undefined
    const notifyAllExpired = Effect.suspend(() => {
      if (allExpiredNotified || captureOnAllExpired === undefined) return Effect.void
      allExpiredNotified = true
      return captureOnAllExpired.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning('Native arrival capture cleanup failed after deadline', {
            cause: Cause.pretty(cause),
          }),
        ),
      )
    })
    const notifyWindowClosed = Effect.suspend(() =>
      captureOnWindowClosed === undefined
        ? Effect.void
        : captureOnWindowClosed.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning('Native arrival capture cleanup failed after window boundary', {
                cause: Cause.pretty(cause),
              }),
            ),
          ),
    )
    const notifyCaptureBoundaryClosed = (untilMs: number | undefined) =>
      scheduleWindows !== undefined &&
      untilMs !== undefined &&
      nextNativeArrivalCaptureWindow(scheduleWindows, untilMs) === undefined
        ? notifyAllExpired
        : notifyWindowClosed
    const closeActiveCapture = (target: ActiveCaptureHandle) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (ownerClosing) return
          target.freeze()
          yield* captureLock.withPermit(
            Effect.gen(function* () {
              if (activeCapture === target) {
                target.freeze()
                yield* target.close(Exit.void)
                if (activeCapture === target) activeCapture = undefined
                yield* Effect.logInfo('Native arrival capture stopped at configured deadline', {
                  captureUntilMs: target.untilMs,
                  nativeArrivalCapture: target.capture.status(),
                })
              }
              yield* notifyCaptureBoundaryClosed(target.untilMs)
            }),
          )
        }),
      )
    if (scheduleWindows !== undefined) {
      if (!hasRemainingNativeArrivalCaptureWindows(scheduleWindows, yield* Clock.currentTimeMillis)) {
        yield* notifyAllExpired
      } else {
        yield* Effect.gen(function* () {
          while (!ownerClosing) {
            const nowMs = yield* Clock.currentTimeMillis
            const current = activeCapture
            if (
              current !== undefined &&
              (current.isFrozen() || (current.untilMs !== undefined && nowMs >= current.untilMs))
            ) {
              yield* closeActiveCapture(current)
              continue
            }
            const active = activeNativeArrivalCaptureWindow(scheduleWindows, nowMs)
            if (active !== undefined) {
              const running = currentCycle
              if (running !== undefined && running.window !== active && !running.rotationSignaled) {
                running.rotationSignaled = true
                yield* Effect.logInfo(
                  'Rotating Kafka market projection epoch for scheduled native arrival capture window',
                  {
                    epoch: running.epoch,
                    windowStartMs: active.startMs ?? null,
                    windowUntilMs: active.untilMs,
                  },
                )
                Deferred.doneUnsafe(running.rotate, Exit.void)
              }
              const remainingMs = active.untilMs - nowMs
              if (remainingMs <= 0) continue
              yield* Queue.take(scheduleWake).pipe(
                Effect.timeoutOrElse({
                  duration: Duration.millis(Math.min(maximumNativeArrivalScheduleSleepMs, remainingMs)),
                  orElse: () => Effect.void,
                }),
              )
              continue
            }
            const next = nextNativeArrivalCaptureWindow(scheduleWindows, nowMs)
            if (next === undefined || next.startMs === undefined) {
              yield* notifyAllExpired
              break
            }
            const remainingMs = next.startMs - nowMs
            if (remainingMs <= 0) continue
            yield* Queue.take(scheduleWake).pipe(
              Effect.timeoutOrElse({
                duration: Duration.millis(Math.min(maximumNativeArrivalScheduleSleepMs, remainingMs)),
                orElse: () => Effect.void,
              }),
            )
          }
        }).pipe(Effect.forkIn(owner))
      }
    }
    const technicalTopic = universe.find((source) => source.topics.technicalFeatures !== undefined)?.topics
      .technicalFeatures
    const webullTopic = universe.find((source) => source.topics.webullBars !== undefined)?.topics.webullBars
    const taSignalsTopic = universe.find((source) => source.topics.taSignals !== undefined)?.topics.taSignals
    let live = createLiveStreamingProjection('starting', technicalTopic, webullTopic, taSignalsTopic)
    let projectionConsumerSequence = 0
    let bootstrap: KafkaBootstrapEvidence | undefined
    let positions: KafkaPartitionPosition[] = []
    let memoPositions: readonly KafkaPartitionPosition[] = positions
    let offsetMemo: Array<{ last: string; parsedLast: bigint; base: string; next: string | null } | undefined> = []
    let syncActivePositions = () => {}
    let readDeliveredPositions = (): readonly KafkaPartitionPosition[] => []
    let epochState: SnapshotFrom<typeof kafkaProjectionEpochMachine> = initialTransition(kafkaProjectionEpochMachine)[0]
    const sendEpoch = (event: KafkaProjectionEpochEvent) => {
      epochState = getNextSnapshot(kafkaProjectionEpochMachine, epochState, event)
    }
    const isEpochReady = () => epochState.matches('Ready')
    const isEpochClosed = () => epochState.matches('Closed')
    const isEpochActive = () =>
      epochState.matches('Bootstrapping') || epochState.matches('CatchingUp') || epochState.matches('Ready')
    let lastFailure: KafkaMarketFailure | undefined
    let closeFailure: KafkaMarketFailure | undefined
    let recovery:
      | { readonly failedEpoch: string; readonly startedAtMs: number; readonly reason: KafkaInvalidationReason }
      | undefined
    const cycle = Effect.scoped(
      Effect.gen(function* () {
        const cycleScope = yield* Effect.scope
        if (epochState.matches('BackoffRetry')) sendEpoch({ type: 'RETRY_ELAPSED' })
        sendEpoch({ type: 'START_EPOCH' })
        yield* Scope.addFinalizer(
          cycleScope,
          Effect.sync(() => {
            if (isEpochActive()) sendEpoch({ type: 'INVALIDATE' })
            if (epochState.matches('RotatingCapture') || epochState.matches('Invalidated')) {
              sendEpoch({ type: 'CLOSE_EPOCH' })
            }
            if (epochState.matches('ClosingEpoch')) sendEpoch({ type: 'EPOCH_CLOSED', ownerClosing })
          }),
        )
        const epoch = yield* Effect.sync(randomUUID)
        const progress = yield* Queue.dropping<void>(1)
        Queue.offerUnsafe(progress, undefined)

        let consumerSequence = 0
        let consumerKnownRawBytes = 0
        let consumerUnknownRawByteLengthRecords = 0
        const arrivals = makeKafkaArrivalEnvelope()
        yield* Effect.addFinalizer(() =>
          Effect.logInfo('Kafka market projection arrival measurements finalized', {
            epoch,
            consumerSequence,
            arrivalEnvelope: arrivals.measurement(),
          }),
        )
        live = createLiveStreamingProjection(epoch, technicalTopic, webullTopic, taSignalsTopic)
        projectionConsumerSequence = 0
        bootstrap = undefined
        positions = []
        syncActivePositions = () => {}
        readDeliveredPositions = () => []
        lastFailure = undefined
        closeFailure = undefined

        if (notifications !== undefined) yield* notifications.changed(MarketChangeReason.Startup)

        const cycleStartMs = yield* Clock.currentTimeMillis
        const cycleWindow =
          scheduleWindows === undefined ? undefined : activeNativeArrivalCaptureWindow(scheduleWindows, cycleStartMs)
        const cycleCaptureUntilMs = cycleWindow?.untilMs
        const captureEnabled =
          captureFactory !== undefined && (scheduleWindows === undefined || cycleWindow !== undefined)
        const rotateForCapture = yield* Deferred.make<void>()
        const cycleHandle: ActiveCycleHandle = {
          epoch,
          window: cycleWindow,
          rotate: rotateForCapture,
          rotationSignaled: false,
        }
        currentCycle = cycleHandle
        yield* Scope.addFinalizer(
          cycleScope,
          Effect.sync(() => {
            if (currentCycle === cycleHandle) currentCycle = undefined
          }),
        )
        if (
          scheduleWindows !== undefined &&
          cycleWindow === undefined &&
          activeNativeArrivalCaptureWindow(scheduleWindows, yield* Clock.currentTimeMillis) !== undefined
        ) {
          Queue.offerUnsafe(scheduleWake, undefined)
        }
        const binaryTopics = base64MarketTopics(universe)
        const transport = yield* Effect.acquireRelease(
          Effect.try({
            try: () => factory(config, epoch, captureEnabled, captureEnabled, binaryTopics),
            catch: (cause) => failure('connect', 'Kafka client acquisition failed', cause),
          }),
          (resource) =>
            Effect.tryPromise({
              try: () => resource.close(),
              catch: (cause) => failure('close', 'Kafka client close failed', cause),
            }).pipe(
              Effect.tap((closed) =>
                closed._tag === 'ClosedAfterCoordinatorFailure'
                  ? Effect.logWarning('Kafka reader closed locally after coordinator acknowledgement failed', {
                      epoch,
                      failureCodes: safeKafkaFailureCodes(closed.cause),
                    })
                  : Effect.void,
              ),
              Effect.tapError((cause) =>
                Effect.sync(() => {
                  closeFailure = cause
                }),
              ),
              Effect.orDie,
            ),
        )
        yield* Scope.addFinalizer(
          cycleScope,
          Effect.sync(() => {
            if (isEpochActive()) sendEpoch({ type: 'INVALIDATE' })
            if (epochState.matches('RotatingCapture') || epochState.matches('Invalidated')) {
              sendEpoch({ type: 'CLOSE_EPOCH' })
            }
          }),
        )
        const operation = <A>(name: KafkaMarketFailure['operation'], run: () => Promise<A>) =>
          Effect.tryPromise({ try: run, catch: (cause) => failure(name, `Kafka ${name} failed`, cause) }).pipe(
            Effect.onInterrupt(() => Effect.promise(() => transport.close())),
            Effect.timeoutOrElse({
              duration: config.operationTimeoutMs,
              orElse: () => Effect.fail(failure(name, `Kafka ${name} timed out`)),
            }),
          )
        const observedAtMs = yield* Clock.currentTimeMillis
        const deadlineAtMs = observedAtMs + config.bootstrapTimeoutMs
        sendEpoch({ type: 'BOOTSTRAP_DEADLINE_SET', deadlineAtMs })
        const timestampForTopic = (source: MarketSources[number], topic: string) => {
          if (diagnosticStartMs !== undefined) return diagnosticStartMs
          const equity = marketSourceKind(source) === MarketKind.Equity
          // Live raw sources accept real-time feeds only. Both ingest/event and Kafka/ingest clocks
          // permit skew, so seek far enough back to retain every still-valid provider quote.
          const rawClockPaddingMs = marketFeatureClockSkewAllowanceMs + kafkaProducerClockSkewAllowanceMs
          if (equity && topic === source.topics.quotes)
            return observedAtMs - marketQuoteMaximumAgeMs - rawClockPaddingMs
          const lookbackMinutes =
            topic === source.topics.webullBars ||
            topic === source.topics.taSignals ||
            !currentEntryMarketEnabled(marketSourceKind(source))
              ? 2
              : equity && topic === source.topics.bars
                ? equitySessionHistoryMinutes
                : marketHistoryMinutes[marketSourceKind(source)]
          return (
            Math.floor((observedAtMs - 2000) / 60_000) * 60_000 -
            // Pricing uses a completed minute and fresh quotes. Full session bars support ORB/VWAP alpha.
            lookbackMinutes * 60_000 -
            (equity && topic === source.topics.trades ? rawClockPaddingMs : marketFeatureClockSkewAllowanceMs)
          )
        }
        const owners = new Map<string, string>()
        const sourceByTopic = new Map<string, MarketSources[number]>()
        const seekGroups = new Map<number, string[]>()
        for (const source of universe) {
          const raw = [source.topics.bars, source.topics.quotes, source.topics.trades]
          const sourceTopics = Object.values(source.topics).filter((topic) => topic !== undefined)
          const unique = new Set(sourceTopics)
          if (
            (marketSourceKind(source) === MarketKind.Equity && unique.size !== sourceTopics.length) ||
            (marketSourceKind(source) === MarketKind.Crypto &&
              (new Set(raw).size !== 1 ||
                unique.size !== 2 ||
                source.topics.technicalFeatures !== undefined ||
                source.topics.webullBars !== undefined ||
                source.topics.taSignals !== undefined))
          )
            return yield* failure('bootstrap', 'Market source topics violate their channel contract')
          for (const topic of unique) {
            if (owners.has(topic)) return yield* failure('bootstrap', 'Market sources cannot share topics')
            owners.set(topic, source.universeId)
            sourceByTopic.set(topic, source)
            const timestamp = timestampForTopic(source, topic)
            const group = seekGroups.get(timestamp)
            if (group === undefined) seekGroups.set(timestamp, [topic])
            else group.push(topic)
          }
        }
        if (universe.filter((source) => source.topics.taSignals !== undefined).length > 1)
          return yield* failure('bootstrap', 'Market source topics violate their channel contract')
        const lowerTimestampMs = Math.min(...seekGroups.keys())
        const topics = [...owners.keys()]
        const starts = yield* operation('bootstrap', () => transport.offsets(topics, -2n))
        const ends = yield* operation('bootstrap', () => transport.offsets(topics, -1n))
        const seek =
          config.timestampPolicy === KafkaBootstrapTimestampPolicy.ProducerClock
            ? (yield* Effect.forEach([...seekGroups], ([timestamp, topics]) =>
                operation('bootstrap', () => transport.offsets(topics, BigInt(timestamp))),
              )).flat()
            : starts
        const partitions = yield* Effect.try({
          try: () => bootstrapKafkaPartitions(starts, ends, seek),
          catch: (cause) => failure('bootstrap', 'Invalid Kafka bootstrap bounds', cause),
        })
        bootstrap = {
          schemaVersion: 'bayn.kafka-bootstrap.v1',
          epoch,
          observedAtMs,
          lowerTimestampMs,
          timestampPolicy: config.timestampPolicy,
          partitions,
        }
        const evidence = bootstrap
        let capture: NativeArrivalCapture | undefined
        let captureFrozen = false
        if (captureEnabled && captureFactory !== undefined) {
          capture = yield* captureLock.withPermit(
            Effect.gen(function* () {
              if (cycleCaptureUntilMs !== undefined && (yield* Clock.currentTimeMillis) >= cycleCaptureUntilMs) {
                captureFrozen = true
                Queue.offerUnsafe(scheduleWake, undefined)
                yield* notifyCaptureBoundaryClosed(cycleCaptureUntilMs)
                return undefined
              }
              const captureScope = yield* Scope.fork(cycleScope)
              const opened = yield* captureFactory(evidence, universe).pipe(
                Effect.provideService(Scope.Scope, captureScope),
                Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(captureScope, exit) : Effect.void)),
                Effect.mapError((cause) => failure('bootstrap', 'Native arrival capture could not start', cause)),
              )
              if (cycleCaptureUntilMs !== undefined && (yield* Clock.currentTimeMillis) >= cycleCaptureUntilMs) {
                captureFrozen = true
                Queue.offerUnsafe(scheduleWake, undefined)
                yield* Scope.close(captureScope, Exit.void)
                yield* notifyCaptureBoundaryClosed(cycleCaptureUntilMs)
                return opened
              }
              let captureClosed = false
              const captureDone = yield* Deferred.make<void>()
              const closeCapture = (exit: Exit.Exit<unknown, unknown>): Effect.Effect<void> =>
                Effect.uninterruptible(
                  Effect.suspend(() => {
                    if (captureClosed) return Deferred.await(captureDone)
                    captureClosed = true
                    captureFrozen = true
                    return Scope.close(captureScope, exit).pipe(
                      Effect.ensuring(Deferred.succeed(captureDone, undefined)),
                    )
                  }),
                )
              const handle: ActiveCaptureHandle = {
                capture: opened,
                untilMs: cycleCaptureUntilMs,
                isFrozen: () => captureFrozen,
                freeze: () => {
                  captureFrozen = true
                },
                close: closeCapture,
              }
              activeCapture = handle
              yield* Scope.addFinalizerExit(cycleScope, (exit) =>
                closeCapture(exit).pipe(
                  Effect.ensuring(
                    Effect.sync(() => {
                      if (activeCapture === handle) activeCapture = undefined
                    }),
                  ),
                ),
              )
              return opened
            }),
          )
        }
        if (yield* Deferred.isDone(rotateForCapture)) {
          sendEpoch({ type: 'ROTATE_CAPTURE' })
          return 'rotate' as const
        }
        let invalidation: KafkaMarketFailure | undefined
        let announced = false
        let drainedDirty = true
        let terminalsDirty = false
        let extraPositionsDirty = false
        const positionKeys = partitions.map((partition) => topicPartitionKey(partition.topic, partition.partition))
        const positionIndexByKey = new Map<string, number>(positionKeys.map((key, index) => [key, index]))
        const bootstrapEndOffsets = partitions.map((partition) => BigInt(partition.endOffset))
        const bootstrapEndOffsetByKey = new Map<string, string>(
          partitions.map((partition, index) => [positionKeys[index]!, partition.endOffset]),
        )
        const positionNextOffsets = partitions.map((partition) => BigInt(partition.startOffset))
        const terminalNextOffsets = partitions.map(() => -1n)
        const deliveredNextOffsets = partitions.map((partition) => BigInt(partition.startOffset))
        const extraDelivered = new Map<string, { readonly topic: string; readonly partition: number; offset: bigint }>()
        const extraTerminals = new Map<string, { readonly topic: string; readonly partition: number; offset: bigint }>()
        let hasExtraPositions = false
        const cyclePositions: KafkaPartitionPosition[] = partitions.map((partition) => ({
          topic: partition.topic,
          partition: partition.partition,
          offset: partition.startOffset,
        }))
        positions = cyclePositions

        const source = yield* operation('consume', () =>
          transport.consume(
            partitions.map((partition) => ({
              topic: partition.topic,
              partition: partition.partition,
              offset: partition.startOffset,
            })),
            (cause) => {
              // Cleanup and SDK rejoin events must not overwrite the first causal failure of this epoch.
              if (live.epoch !== epoch || invalidation !== undefined || !isEpochActive()) return
              invalidation = failure('consume', 'Kafka assignment invalidated', cause)
              sendEpoch({ type: 'INVALIDATE' })
              lastFailure = invalidation
              recovery ??= {
                failedEpoch: epoch,
                startedAtMs: clock.currentTimeMillisUnsafe(),
                reason: invalidationReason(cause),
              }
              Queue.offerUnsafe(progress, undefined)
            },
            () => {
              drainedDirty = true
              if (!announced) Queue.offerUnsafe(progress, undefined)
            },
          ),
        )
        const syncPositions = (forceDrainedCheck = false) => {
          if (!forceDrainedCheck && !drainedDirty && !terminalsDirty && !extraPositionsDirty) return
          const extraDrained: KafkaPartitionPosition[] = []
          if (forceDrainedCheck || drainedDirty) {
            drainedDirty = false
            const drained = source.drainedPositions()
            if (drained !== undefined) {
              for (const pos of drained) {
                const key = topicPartitionKey(pos.topic, pos.partition)
                const idx = positionIndexByKey.get(key)
                if (idx !== undefined) {
                  const drainedOffset = BigInt(pos.offset)
                  const terminalOffset = terminalNextOffsets[idx]!
                  const effective = terminalOffset > drainedOffset ? terminalOffset : drainedOffset
                  if (effective !== positionNextOffsets[idx]!) {
                    positionNextOffsets[idx] = effective
                    positions[idx] =
                      terminalOffset > drainedOffset
                        ? { topic: pos.topic, partition: pos.partition, offset: String(terminalOffset) }
                        : pos
                    if (memoPositions === positions && idx < offsetMemo.length) offsetMemo[idx] = undefined
                  }
                } else {
                  extraDrained.push(pos)
                }
              }
            }
          }
          if (terminalsDirty) {
            terminalsDirty = false
            for (let idx = 0; idx < terminalNextOffsets.length; idx++) {
              const terminalOffset = terminalNextOffsets[idx]!
              if (terminalOffset > positionNextOffsets[idx]!) {
                const current = positions[idx]!
                positionNextOffsets[idx] = terminalOffset
                positions[idx] = {
                  topic: current.topic,
                  partition: current.partition,
                  offset: String(terminalOffset),
                }
                if (memoPositions === positions && idx < offsetMemo.length) offsetMemo[idx] = undefined
              }
            }
          }
          if (extraDrained.length > 0 || extraPositionsDirty) {
            extraPositionsDirty = false
            hasExtraPositions = true
            const incorporated = new Map<string, KafkaPartitionPosition>(
              positions.map((position) => [topicPartitionKey(position.topic, position.partition), position]),
            )
            for (const pos of extraDrained) {
              incorporated.set(topicPartitionKey(pos.topic, pos.partition), pos)
            }
            for (const [key, entry] of extraTerminals) {
              const prior = incorporated.get(key)
              if (prior === undefined || BigInt(prior.offset) < entry.offset) {
                incorporated.set(key, {
                  topic: entry.topic,
                  partition: entry.partition,
                  offset: String(entry.offset),
                })
              }
            }
            positions = [...canonicalPositions([...incorporated.values()])]
            positionIndexByKey.clear()
            positionNextOffsets.length = 0
            terminalNextOffsets.length = 0
            for (let idx = 0; idx < positions.length; idx++) {
              const pos = positions[idx]!
              const key = topicPartitionKey(pos.topic, pos.partition)
              positionIndexByKey.set(key, idx)
              const parsed = BigInt(pos.offset)
              positionNextOffsets.push(parsed)
              terminalNextOffsets.push(extraTerminals.get(key)?.offset ?? -1n)
            }
          }
        }
        const buildDeliveredPositions = (): readonly KafkaPartitionPosition[] => {
          if (extraDelivered.size === 0) {
            return partitions.map((partition, idx) => ({
              topic: partition.topic,
              partition: partition.partition,
              offset: String(deliveredNextOffsets[idx]!),
            }))
          }
          const combined: KafkaPartitionPosition[] = partitions.map((partition, idx) => ({
            topic: partition.topic,
            partition: partition.partition,
            offset: String(deliveredNextOffsets[idx]!),
          }))
          for (const entry of extraDelivered.values()) {
            combined.push({ topic: entry.topic, partition: entry.partition, offset: String(entry.offset) })
          }
          return canonicalPositions(combined)
        }
        const isBootstrapCaughtUp = (): boolean => {
          if (hasExtraPositions) return kafkaBootstrapComplete(evidence, positions)
          for (let idx = 0; idx < bootstrapEndOffsets.length; idx++) {
            if (positionNextOffsets[idx]! < bootstrapEndOffsets[idx]!) return false
          }
          return true
        }
        syncActivePositions = syncPositions
        readDeliveredPositions = buildDeliveredPositions
        sendEpoch({ type: 'BOOTSTRAPPED' })
        const epochFenceFailure = () => invalidation ?? failure('consume', 'Kafka assignment invalidated')
        const isCurrentEpochValid = () => invalidation === undefined && live.epoch === epoch && isEpochActive()
        let recordsSinceYield = 0
        const consume = Stream.fromAsyncIterable(source, (cause) =>
          failure('consume', 'Kafka consumption failed', cause),
        ).pipe(
          Stream.runForEach((record) =>
            Effect.gen(function* () {
              if (!isCurrentEpochValid()) return yield* epochFenceFailure()
              if (++recordsSinceYield === 256) {
                recordsSinceYield = 0
                yield* Effect.yieldNow
                if (!isCurrentEpochValid()) return yield* epochFenceFailure()
              }
              consumerSequence++
              if (record.tombstone !== true) {
                const byteLength = record.rawByteLength
                if (typeof byteLength === 'number' && Number.isSafeInteger(byteLength) && byteLength >= 0)
                  consumerKnownRawBytes += byteLength
                else consumerUnknownRawByteLengthRecords++
              }
              const availableAtMs = clock.currentTimeMillisUnsafe()
              arrivals.observe(availableAtMs, record.tombstone === true ? 0 : record.rawByteLength)
              const deliveryKey = topicPartitionKey(record.topic, record.partition)
              const nextRecordOffset = BigInt(record.offset) + 1n
              const partitionIdx = positionIndexByKey.get(deliveryKey)
              if (partitionIdx !== undefined) {
                if (nextRecordOffset > deliveredNextOffsets[partitionIdx]!) {
                  deliveredNextOffsets[partitionIdx] = nextRecordOffset
                }
              } else {
                const priorExtra = extraDelivered.get(deliveryKey)
                if (priorExtra === undefined || nextRecordOffset > priorExtra.offset) {
                  extraDelivered.set(deliveryKey, {
                    topic: record.topic,
                    partition: record.partition,
                    offset: nextRecordOffset,
                  })
                }
              }
              let incorporationResult = undefined
              if (record.tombstone !== true) {
                const topicSource = sourceByTopic.get(record.topic)
                if (topicSource === undefined)
                  return yield* failure('consume', 'Consumer delivered an unconfigured market topic')
                incorporationResult = live.incorporate(record, topicSource, availableAtMs)
              }
              projectionConsumerSequence = consumerSequence
              const disposition =
                incorporationResult === undefined ? CaptureDisposition.Rejected : incorporationResult.disposition
              if (incorporationResult?.notifyDataChange === true && notifications !== undefined)
                yield* notifications.changed(MarketChangeReason.Data)
              if (!isCurrentEpochValid()) return yield* epochFenceFailure()

              if (capture !== undefined && !captureFrozen) {
                if (cycleCaptureUntilMs !== undefined && availableAtMs >= cycleCaptureUntilMs) {
                  captureFrozen = true
                  Queue.offerUnsafe(scheduleWake, undefined)
                } else {
                  yield* capture.observe({
                    record,
                    availableAtMs,
                    consumerSequence,
                    projectionSequence: live.sequence,
                    disposition,
                    assignmentInvalidated: false,
                  })
                  if (!isEpochReady() && !captureFrozen && capture.paceBootstrap !== undefined) {
                    const nowMs = clock.currentTimeMillisUnsafe()
                    const bootstrapReserveMs = Math.min(30_000, Math.floor(config.bootstrapTimeoutMs / 4))
                    const untilLimitMs =
                      cycleCaptureUntilMs === undefined ? Number.POSITIVE_INFINITY : cycleCaptureUntilMs - nowMs
                    const maxWaitMs = Math.min(deadlineAtMs - nowMs - bootstrapReserveMs, untilLimitMs)
                    if (maxWaitMs > 0) {
                      yield* capture.paceBootstrap({ maxWaitMs })
                    }
                  }
                }
              }
              if (scheduleWindows !== undefined && !cycleHandle.rotationSignaled) {
                const windowAtDelivery = activeNativeArrivalCaptureWindow(scheduleWindows, availableAtMs)
                if (windowAtDelivery !== undefined && windowAtDelivery !== cycleWindow) {
                  Queue.offerUnsafe(scheduleWake, undefined)
                }
              }

              if (!isCurrentEpochValid()) return yield* epochFenceFailure()
              if (record.tombstone === true)
                return yield* failure(
                  'consume',
                  'Kafka consumption failed',
                  new Error('Kafka market message has no payload'),
                )
              if (partitionIdx !== undefined) {
                if (nextRecordOffset > terminalNextOffsets[partitionIdx]!) {
                  terminalNextOffsets[partitionIdx] = nextRecordOffset
                  terminalsDirty = true
                }
              } else {
                const priorExtra = extraTerminals.get(deliveryKey)
                if (priorExtra === undefined || nextRecordOffset > priorExtra.offset) {
                  extraTerminals.set(deliveryKey, {
                    topic: record.topic,
                    partition: record.partition,
                    offset: nextRecordOffset,
                  })
                  extraPositionsDirty = true
                }
              }
              if (!announced) Queue.offerUnsafe(progress, undefined)
              if (incorporationResult === undefined) return
              if (incorporationResult.technicalRejected)
                yield* Effect.logWarning('Kafka technical feature withheld', {
                  epoch,
                  topic: record.topic,
                  partition: record.partition,
                  offset: record.offset,
                  rejection: live.lastTechnicalRejection(),
                })
              if (incorporationResult.webullRejected)
                yield* Effect.logWarning('Kafka Webull context withheld', {
                  epoch,
                  topic: record.topic,
                  partition: record.partition,
                  offset: record.offset,
                  rejection: live.lastWebullRejection(),
                })
              if (incorporationResult.webullMqttRejected)
                yield* Effect.logWarning('Kafka Webull MQTT context withheld', {
                  epoch,
                  topic: record.topic,
                  partition: record.partition,
                  offset: record.offset,
                  rejection: live.lastWebullMqttRejection(),
                })
              if (incorporationResult.taSignalRejected)
                yield* Effect.logWarning('Kafka TA signal withheld', {
                  epoch,
                  topic: record.topic,
                  partition: record.partition,
                  offset: record.offset,
                  rejection: live.lastTaSignalRejection(),
                })
              if (incorporationResult.webullBarsChanged) {
                const webullArrivals = [...live.webullBarsView().values()].flatMap((bars) => {
                  const bar = bars[0]
                  return bar === undefined || bar.delivery.sequence !== live.sequence
                    ? []
                    : [
                        {
                          symbol: bar.value.symbol,
                          minuteStartMs: bar.value.startMs,
                          captureId: bar.captureId,
                          receivedAt: bar.receivedAt,
                          availableAtMs: bar.delivery.availableAtMs,
                          availabilityLagMs: bar.delivery.availableAtMs - bar.value.startMs - 60_000,
                        },
                      ]
                })
                if (webullArrivals.length > 0)
                  yield* Effect.logInfo('Kafka Webull minute bars incorporated', {
                    epoch,
                    topic: record.topic,
                    partition: record.partition,
                    offset: record.offset,
                    consumerPurpose: diagnosticStartMs === undefined ? 'execution-worker' : 'retained-input-diagnostic',
                    arrivals: webullArrivals,
                  })
              }
              if (live.technicalFeatureArrival !== null && incorporationResult.sequenceChanged)
                yield* Effect.logInfo('Kafka technical feature incorporated', {
                  ...featureAvailabilityMeasurement(
                    epoch,
                    live.technicalFeatureArrival,
                    bootstrapEndOffsetByKey.get(deliveryKey),
                  ),
                  definitionId: live.technicalFeatureArrival.value.material.definitionId,
                  consumerPurpose: diagnosticStartMs === undefined ? 'execution-worker' : 'retained-input-diagnostic',
                })
              if (live.featureArrival !== null && incorporationResult.sequenceChanged) {
                yield* Effect.logInfo('Kafka feature incorporated', {
                  ...featureAvailabilityMeasurement(
                    epoch,
                    live.featureArrival,
                    bootstrapEndOffsetByKey.get(deliveryKey),
                  ),
                  consumerPurpose: diagnosticStartMs === undefined ? 'execution-worker' : 'retained-input-diagnostic',
                })
              }
            }),
          ),
          Effect.andThen(Effect.fail(failure('consume', 'Kafka consumption ended'))),
        )
        const currentInvalidation = (): KafkaMarketFailure | undefined => invalidation
        const monitor = Effect.gen(function* () {
          while (true) {
            const existingInvalidation = currentInvalidation()
            if (existingInvalidation !== undefined) return yield* existingInvalidation
            if (announced) {
              // Post-bootstrap steady state: stay parked until invalidation or scope interruption.
              yield* Queue.take(progress)
              const postWaitInvalidation = currentInvalidation()
              if (postWaitInvalidation !== undefined) return yield* postWaitInvalidation
              continue
            }
            yield* Queue.take(progress).pipe(
              Effect.timeoutOrElse({
                duration: Math.max(1, deadlineAtMs + 1 - (yield* Clock.currentTimeMillis)),
                orElse: () => Effect.void,
              }),
            )
            const postBootstrapWaitInvalidation = currentInvalidation()
            if (postBootstrapWaitInvalidation !== undefined) return yield* postBootstrapWaitInvalidation
            syncPositions(true)
            const caughtUp = isBootstrapCaughtUp()
            if ((yield* Clock.currentTimeMillis) > deadlineAtMs) {
              sendEpoch({ type: 'INVALIDATE' })
              return yield* failure(
                'bootstrap',
                'Kafka bootstrap deadline exceeded',
                new KafkaBootstrapDeadlineExceeded(),
              )
            }
            if (caughtUp) {
              sendEpoch({ type: 'CAUGHT_UP' })
              announced = true
              if (notifications !== undefined) yield* notifications.changed(MarketChangeReason.Ready)

              yield* Effect.logInfo('Kafka market projection bootstrap completed', {
                epoch,
                partitions: positions.length,
                incorporatedRecords: live.sequence,
                elapsedMs: (yield* Clock.currentTimeMillis) - observedAtMs,
                rejectedPartitions: live.rejectedPartitionCount,
              })
              if (recovery !== undefined) {
                const completed = recovery
                recovery = undefined
                yield* Effect.logInfo('Kafka market projection recovered', {
                  failedEpoch: completed.failedEpoch,
                  recoveredEpoch: epoch,
                  reason: completed.reason,
                  elapsedMs: (yield* Clock.currentTimeMillis) - completed.startedAtMs,
                  incorporatedRecords: live.sequence,
                  partitions: positions.length,
                })
              }
            }
          }
        })
        const report = Effect.gen(function* () {
          while (true) {
            yield* Effect.sleep(Duration.seconds(30))

            const lookupStartedAtMs = yield* Clock.currentTimeMillis
            // The SDK bounds requests and retries; an optional lookup must not use operation's whole-client timeout.
            // Consumer-scope finalization still closes this request if the worker stops during the lookup.
            const ends = yield* Effect.tryPromise({
              try: () => transport.offsets(topics, -1n),
              catch: (cause) => failure('read', 'Kafka read failed', cause),
            }).pipe(Effect.result)
            const measuredAtMs = yield* Clock.currentTimeMillis
            syncPositions()
            yield* Effect.logInfo('Kafka market projection measurements', {
              schemaVersion: 'bayn.kafka-projection-measurements.v1',
              epoch,
              sequence: live.sequence,
              consumerSequence,
              consumerKnownRawBytes,
              consumerUnknownRawByteLengthRecords,
              arrivalEnvelope: arrivals.measurement(),
              bootstrapComplete: isEpochReady(),
              available: isEpochReady() && lastFailure === undefined,
              failureOperation: lastFailure?.operation ?? null,
              failureCodes: lastFailure === undefined ? null : projectionFailureCodes(lastFailure.cause),
              queuedRecords: source.queuedRecords(),
              queueHighWaterMark: 256,
              endOffsetLookupStartedAtMs: lookupStartedAtMs,
              endOffsetLookupCompletedAtMs: measuredAtMs,
              endOffsetLookupFailure: Result.isFailure(ends) ? ends.failure.message : null,
              endOffsetLookupFailureCodes: Result.isFailure(ends) ? safeKafkaFailureCodes(ends.failure.cause) : null,
              nativeArrivalCapture: capture?.status() ?? null,
              partitions: partitionLagMeasurements(positions, Result.isSuccess(ends) ? ends.success : undefined),
              ...projectionCoverageMeasurements(
                live.readView(),
                universe.flatMap((source) => source.symbols),
                measuredAtMs,
              ),
            })
          }
        })
        const rotation = Deferred.await(rotateForCapture).pipe(
          Effect.tap(() => Effect.sync(() => sendEpoch({ type: 'ROTATE_CAPTURE' }))),
          Effect.as('rotate' as const),
        )
        return yield* Effect.raceFirst(consume, Effect.raceFirst(monitor, Effect.raceFirst(report, rotation)))
      }),
    ).pipe(
      Effect.tapError((cause) =>
        Effect.gen(function* () {
          if (isEpochActive()) sendEpoch({ type: 'INVALIDATE' })
          lastFailure ??= cause

          recovery ??= {
            failedEpoch: live.epoch,
            startedAtMs: yield* Clock.currentTimeMillis,
            reason: invalidationReason(lastFailure.cause),
          }
          if (notifications !== undefined) yield* notifications.changed(MarketChangeReason.Recovery)
          yield* Effect.logWarning('Kafka market projection cycle failed', {
            epoch: live.epoch,
            operation: lastFailure.operation,
            reason: invalidationReason(lastFailure.cause),
            failureCodes: projectionFailureCodes(lastFailure.cause),
            retryableBySupervisor: true,
          })
        }),
      ),
    )
    const supervision = cycle.pipe(
      Effect.retry({
        times: 2,
        schedule: Schedule.spaced(Duration.seconds(1)),
        while: () => closeFailure === undefined,
      }),
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          if (Cause.hasInterruptsOnly(cause)) return yield* Effect.failCause(cause)
          if (isEpochActive()) sendEpoch({ type: 'INVALIDATE' })
          lastFailure ??= failure('consume', 'Kafka market projection stopped', cause)
          yield* Effect.logError('Kafka market projection stopped', {
            epoch: live.epoch,
            operation: lastFailure.operation,
            reason: invalidationReason(lastFailure.cause),
            failureCodes: projectionFailureCodes(lastFailure.cause),
            ...(closeFailure === undefined ? {} : { cleanupFailureCodes: safeKafkaFailureCodes(closeFailure.cause) }),
            cooldownMs: 30_000,
          })
          yield* Effect.sleep('30 seconds')
        }),
      ),
    )
    yield* supervision.pipe(Effect.forever, Effect.forkIn(owner))
    yield* Scope.addFinalizer(
      owner,
      Effect.sync(() => {
        ownerClosing = true
        sendEpoch({ type: 'OWNER_CLOSE' })
        lastFailure ??= failure('read', 'Kafka projection is stopped')
      }),
    )
    const prepareReadCut = (requireHistory: boolean) => {
      if (
        isEpochClosed() ||
        (requireHistory && !isEpochReady()) ||
        bootstrap === undefined ||
        lastFailure !== undefined
      )
        return Result.fail(
          lastFailure ??
            failure(
              'read',
              isEpochClosed() ? 'Kafka projection is stopped' : 'Kafka projection is rebuilding required history',
            ),
        )
      syncActivePositions()
      // Retain only immutable offset calculations for the current position inventory.
      if (memoPositions !== positions) {
        memoPositions = positions
        offsetMemo = []
      }
      offsetMemo.length = positions.length
      const offsets = live.offsetsMap
      const cutPositions = positions.map((position, index) => {
        const last = offsets.get(topicPartitionKey(position.topic, position.partition))
        if (last === undefined) return position
        const memo = offsetMemo[index]
        // Preserve conversion before the base getter, and both conversions for non-string inputs.
        const parsedLast = typeof last === 'string' && memo?.last === last ? memo.parsedLast : BigInt(last)
        const base = position.offset
        if (typeof last === 'string' && typeof base === 'string' && memo?.last === last && memo.base === base)
          return memo.next === null ? position : { ...position, offset: memo.next }
        const advances = parsedLast >= BigInt(base)
        if (typeof last !== 'string' || typeof base !== 'string')
          return advances ? { ...position, offset: String(BigInt(last) + 1n) } : position
        const next = advances ? String(parsedLast + 1n) : null
        const result = next === null ? position : { ...position, offset: next }
        offsetMemo[index] = { last, parsedLast, base, next }
        return result
      })
      return Result.succeed({
        consumerSequence: projectionConsumerSequence,
        deliveredPositions: readDeliveredPositions(),
        bootstrap,
        positions: cutPositions,
      })
    }
    const readCut = (requireHistory: boolean) =>
      Effect.suspend(() => {
        const prepared = prepareReadCut(requireHistory)
        if (Result.isFailure(prepared)) return Effect.fail(prepared.failure)
        return Effect.succeed({
          projection: live.snapshot(),
          consumerSequence: prepared.success.consumerSequence,
          deliveredPositions: prepared.success.deliveredPositions,
          bootstrap: prepared.success.bootstrap,
          positions: prepared.success.positions,
        })
      })
    return {
      startWakeups: (
        _publish: (event: MarketChangedWakeup) => Effect.Effect<void, KafkaMarketFailure>,
      ): Effect.Effect<void, KafkaMarketFailure, Scope.Scope> =>
        Effect.fail(failure('read', 'Market wakeups require the durable projection worker')),
      check: readCut(true).pipe(Effect.asVoid),
      hasEntryFeature: (query: IntradaySnapshotQuery) =>
        Effect.suspend(() => {
          if (isEpochClosed() || !isEpochReady() || bootstrap === undefined || lastFailure !== undefined)
            return Effect.fail(
              lastFailure ??
                failure(
                  'read',
                  isEpochClosed() ? 'Kafka projection is stopped' : 'Kafka projection is rebuilding required history',
                ),
            )
          const source = live.sourcesMap.get(query.universeId)
          const observedAtMs = parseUtcMillis(query.observedAt)
          if (
            source === undefined ||
            live.availabilityMode !== 'observed' ||
            bootstrap.epoch !== live.epoch ||
            observedAtMs === undefined ||
            bootstrap.observedAtMs > observedAtMs
          )
            return Effect.succeed(false)
          return Effect.succeed(hasObservedEntryFeature(live.readView(), query))
        }),
      inspectPricingQuote: (
        query: IntradaySnapshotQuery,
        sustainedStaleAfterMs: number,
      ): Effect.Effect<ObservedPricingQuoteState> =>
        Effect.sync(() => {
          const prepared = prepareReadCut(false)
          if (Result.isFailure(prepared)) return { _tag: 'LoadSnapshot' } satisfies ObservedPricingQuoteState
          return inspectStreamingPricingQuote(
            {
              projection: live.readView(),
              bootstrap: prepared.success.bootstrap,
              positions: prepared.success.positions,
            },
            query,
            sustainedStaleAfterMs,
          )
        }),
      readCompact: (
        query: IntradaySnapshotQuery,
      ): Effect.Effect<KafkaProjectionRead, KafkaMarketFailure | IntradaySnapshotFailure> =>
        Effect.suspend((): Effect.Effect<KafkaProjectionRead, KafkaMarketFailure | IntradaySnapshotFailure> => {
          const requireHistory = query.purpose !== IntradaySnapshotPurpose.Liquidation
          const prepared = prepareReadCut(requireHistory)
          if (Result.isFailure(prepared)) return Effect.fail(prepared.failure)
          const liveCut: LiveKafkaProjectionCut = {
            projection: live.readView(),
            bootstrap: prepared.success.bootstrap,
            positions: prepared.success.positions,
          }
          const bounded = compactStreamingProjection(liveCut, query)
          if (Result.isFailure(bounded)) {
            const failureAnnotations = snapshotFailureMeasurement(bounded.failure, query, liveCut.projection)
            const cutAnnotations = snapshotCutMeasurement(liveCut, query)
            return Effect.logWarning('Streaming market snapshot rejected').pipe(
              Effect.annotateLogs(failureAnnotations),
              Effect.annotateLogs({ inputCut: cutAnnotations }),
              Effect.andThen(Effect.fail(bounded.failure)),
            )
          }
          return Effect.succeed({
            projection: live.isolateCompactProjection(bounded.success),
            consumerSequence: prepared.success.consumerSequence,
            deliveredPositions: prepared.success.deliveredPositions,
            bootstrap: prepared.success.bootstrap,
            positions: prepared.success.positions,
          })
        }),
      read: readCut(true),
      readForLiquidation: readCut(false),
      status: Effect.sync(() => ({
        epoch: live.epoch,
        ready: !isEpochClosed() && isEpochReady() && lastFailure === undefined,
        sequence: live.sequence,
        bootstrapDeadlineAtMs: isEpochReady() ? null : epochState.context.bootstrapDeadlineAtMs,
        ...(lastFailure === undefined ? {} : { failure: lastFailure.message }),
      })),
    }
  })
