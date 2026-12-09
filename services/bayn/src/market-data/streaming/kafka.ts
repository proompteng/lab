import { MarketKind } from '../../instruments'
import { currentEntryMarketEnabled } from '../../execution/trading-scope'
import { equitySessionHistoryMinutes, marketHistoryMinutes, marketQuoteMaximumAgeMs } from '../history'
import { marketFeatureClockSkewAllowanceMs } from '../features/feature-core'
import { randomUUID } from 'node:crypto'
import { sha256 } from '../../hash'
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
import { MarketChangeReason, type MarketChangedWakeup } from '../../execution/events'
import { makeKafkaArrivalEnvelope } from './arrival-envelope'
import type { NativeArrivalCapture, NativeArrivalCaptureFactory } from './native-arrival-journal'
import {
  featureAvailabilityMeasurement,
  partitionLagMeasurements,
  projectionCoverageMeasurements,
  safeKafkaFailureCodes,
} from './telemetry'

import {
  emptyStreamingProjection,
  incorporateMarketRecord,
  topicPartitionKey,
  type StreamingProjection,
} from './projection'
import {
  kafkaProducerClockSkewAllowanceMs,
  marketSourceForTopic,
  marketSourceKind,
  type KafkaMarketRecord,
  type MarketSources,
} from './raw-events'
import type { IntradaySnapshotFailure, IntradaySnapshotQuery } from '../intraday/model'

export interface KafkaMarketConfig {
  readonly webullBarsTopic?: string | undefined
  readonly technicalFeaturesTopic?: string | undefined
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
  readonly rawValueSha256?: string | null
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
export type KafkaProjectionTransportFactory = (
  config: KafkaMarketConfig,
  epoch: string,
  captureRawIdentity?: boolean,
  captureRawValues?: boolean,
) => KafkaProjectionTransport

export const decodeKafkaTransportValue = (
  value: Buffer | undefined,
  captureRawIdentity = false,
  captureRawValues = false,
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
    value: value.toString('utf-8'),
  }
}

export const kafkaCaptureDisposition = (previous: StreamingProjection, next: StreamingProjection) => {
  if (
    next.rejections !== previous.rejections ||
    next.technicalRejections !== previous.technicalRejections ||
    next.webull.rejections !== previous.webull.rejections
  )
    return CaptureDisposition.Rejected
  return next.bars !== previous.bars ||
    next.quotes !== previous.quotes ||
    next.trades !== previous.trades ||
    next.features !== previous.features ||
    next.technicalFeatures !== previous.technicalFeatures ||
    next.webull.bars !== previous.webull.bars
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
) => {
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
        if (joined) invalidated(new KafkaAssignmentInvalidation({ reason: KafkaInvalidationReason.Reassigned }))
        joined = true
      })
      consumer.on('consumer:group:rejoin', () => {
        if (joined) invalidated(new KafkaAssignmentInvalidation({ reason: KafkaInvalidationReason.Rejoined }))
      })
      consumer.on('consumer:group:rebalance', () => {
        if (joined) invalidated(new KafkaAssignmentInvalidation({ reason: KafkaInvalidationReason.Rebalanced }))
      })
      consumer.on('consumer:heartbeat:stalled', () =>
        invalidated(new KafkaAssignmentInvalidation({ reason: KafkaInvalidationReason.HeartbeatStalled })),
      )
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
            maxWaitTime: 250,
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
              pending = false
              progressed()
              const result = await iterator.next()
              if (result.done === true) return { done: true, value: undefined }
              pending = true
              const message = result.value
              const payload = decodeKafkaTransportValue(message.value, captureRawIdentity, captureRawValues)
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
export interface KafkaProjectionRead extends KafkaProjectionCut {
  readonly consumerSequence: number
  readonly deliveredPositions: readonly KafkaPartitionPosition[]
}
export class KafkaMarketProjection extends Context.Service<
  KafkaMarketProjection,
  {
    readonly check: Effect.Effect<void, KafkaMarketFailure>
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

export const makeKafkaMarketProjection = (
  config: KafkaMarketConfig,
  universe: MarketSources,
  factory: KafkaProjectionTransportFactory = platformaticProjectionTransport,
  diagnosticStartMs?: number,
  captureFactory?: NativeArrivalCaptureFactory,
  notifications?: {
    readonly changed: (reason: MarketChangedWakeup['reason']) => Effect.Effect<void>
  },
  captureDeadline?: NativeArrivalCaptureDeadline,
) =>
  Effect.gen(function* () {
    const clock = yield* Clock.Clock
    const owner = yield* Effect.scope
    const captureUntilMs = captureFactory === undefined ? undefined : captureDeadline?.untilMs
    if (captureUntilMs !== undefined && !Number.isSafeInteger(captureUntilMs))
      return yield* Effect.die('Native arrival capture deadline must be a safe UTC epoch millisecond')
    const captureOnExpired = captureFactory === undefined ? undefined : captureDeadline?.onExpired
    const captureLock = yield* Semaphore.make(1)
    const expireWake = yield* Queue.dropping<void>(1)
    let ownerClosing = false
    let captureExpired = false
    let captureExpiredNotified = false
    let activeCapture:
      | {
          readonly capture: NativeArrivalCapture
          readonly freeze: () => void
          readonly close: (exit: Exit.Exit<unknown, unknown>) => Effect.Effect<void>
        }
      | undefined
    const isCaptureExpired = (nowMs: number): boolean =>
      captureExpired || (captureUntilMs !== undefined && nowMs >= captureUntilMs)
    const notifyCaptureExpired = Effect.suspend(() => {
      if (captureExpiredNotified || captureOnExpired === undefined) return Effect.void
      captureExpiredNotified = true
      return captureOnExpired.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning('Native arrival capture cleanup failed after deadline', {
            cause: Cause.pretty(cause),
          }),
        ),
      )
    })
    const expireCapture = Effect.uninterruptible(
      Effect.gen(function* () {
        if (ownerClosing) return
        captureExpired = true
        activeCapture?.freeze()
        yield* captureLock.withPermit(
          Effect.gen(function* () {
            const current = activeCapture
            if (current !== undefined) {
              current.freeze()
              yield* current.close(Exit.void)
              if (activeCapture === current) activeCapture = undefined
              yield* Effect.logInfo('Native arrival capture stopped at configured deadline', {
                captureUntilMs,
                nativeArrivalCapture: current.capture.status(),
              })
            }
            yield* notifyCaptureExpired
          }),
        )
      }),
    )
    if (captureUntilMs !== undefined) {
      if ((yield* Clock.currentTimeMillis) >= captureUntilMs) {
        captureExpired = true
        yield* notifyCaptureExpired
      } else {
        yield* Effect.gen(function* () {
          while (!captureExpired) {
            const remainingMs = captureUntilMs - (yield* Clock.currentTimeMillis)
            if (remainingMs <= 0) break
            yield* Queue.take(expireWake).pipe(
              Effect.timeoutOrElse({
                duration: Duration.millis(remainingMs),
                orElse: () => Effect.void,
              }),
            )
          }
          yield* expireCapture
        }).pipe(Effect.forkIn(owner))
      }
    }
    let projection = emptyStreamingProjection(
      'starting',
      universe.find((source) => source.topics.technicalFeatures !== undefined)?.topics.technicalFeatures,
      universe.find((source) => source.topics.webullBars !== undefined)?.topics.webullBars,
    )
    let projectionConsumerSequence = 0
    let deliveredPositions = new Map<string, KafkaPartitionPosition>()
    let bootstrap: KafkaBootstrapEvidence | undefined
    let positions: readonly KafkaPartitionPosition[] = []
    let ready = false
    let bootstrapDeadlineAtMs: number | null = null
    let lastFailure: KafkaMarketFailure | undefined
    let closeFailure: KafkaMarketFailure | undefined
    let recovery:
      | { readonly failedEpoch: string; readonly startedAtMs: number; readonly reason: KafkaInvalidationReason }
      | undefined
    const cycle = Effect.scoped(
      Effect.gen(function* () {
        const cycleScope = yield* Effect.scope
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
        projection = emptyStreamingProjection(
          epoch,
          universe.find((source) => source.topics.technicalFeatures !== undefined)?.topics.technicalFeatures,
          universe.find((source) => source.topics.webullBars !== undefined)?.topics.webullBars,
        )
        projectionConsumerSequence = 0
        deliveredPositions = new Map()
        ready = false
        bootstrap = undefined
        positions = []
        lastFailure = undefined
        closeFailure = undefined

        if (notifications !== undefined) yield* notifications.changed(MarketChangeReason.Startup)

        const captureEnabled = captureFactory !== undefined && !isCaptureExpired(yield* Clock.currentTimeMillis)
        const transport = yield* Effect.acquireRelease(
          Effect.try({
            try: () => factory(config, epoch, captureEnabled, captureEnabled),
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
        const operation = <A>(name: KafkaMarketFailure['operation'], run: () => Promise<A>) =>
          Effect.tryPromise({ try: run, catch: (cause) => failure(name, `Kafka ${name} failed`, cause) }).pipe(
            Effect.onInterrupt(() => Effect.promise(() => transport.close())),
            Effect.timeoutOrElse({
              duration: config.operationTimeoutMs,
              orElse: () => Effect.fail(failure(name, `Kafka ${name} timed out`)),
            }),
          )
        const observedAtMs = yield* Clock.currentTimeMillis
        bootstrapDeadlineAtMs = observedAtMs + config.bootstrapTimeoutMs
        const deadlineAtMs = bootstrapDeadlineAtMs
        const timestampForTopic = (source: MarketSources[number], topic: string) => {
          if (diagnosticStartMs !== undefined) return diagnosticStartMs
          const equity = marketSourceKind(source) === MarketKind.Equity
          // Live raw sources accept real-time feeds only. Both ingest/event and Kafka/ingest clocks
          // permit skew, so seek far enough back to retain every still-valid provider quote.
          const rawClockPaddingMs = marketFeatureClockSkewAllowanceMs + kafkaProducerClockSkewAllowanceMs
          if (equity && topic === source.topics.quotes)
            return observedAtMs - marketQuoteMaximumAgeMs - rawClockPaddingMs
          const lookbackMinutes =
            topic === source.topics.webullBars || !currentEntryMarketEnabled(marketSourceKind(source))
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
        const seekGroups = new Map<number, string[]>()
        for (const source of universe) {
          const raw = [source.topics.bars, source.topics.quotes, source.topics.trades]
          const sourceTopics = Object.values(source.topics).filter((topic) => topic !== undefined)
          const unique = new Set(sourceTopics)
          if (
            (marketSourceKind(source) === MarketKind.Equity && unique.size !== sourceTopics.length) ||
            (marketSourceKind(source) === MarketKind.Crypto && (new Set(raw).size !== 1 || unique.size !== 2))
          )
            return yield* failure('bootstrap', 'Market source topics violate their channel contract')
          for (const topic of unique) {
            if (owners.has(topic)) return yield* failure('bootstrap', 'Market sources cannot share topics')
            owners.set(topic, source.universeId)
            const timestamp = timestampForTopic(source, topic)
            const group = seekGroups.get(timestamp)
            if (group === undefined) seekGroups.set(timestamp, [topic])
            else group.push(topic)
          }
        }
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
              if (isCaptureExpired(yield* Clock.currentTimeMillis)) {
                captureExpired = true
                captureFrozen = true
                Queue.offerUnsafe(expireWake, undefined)
                return undefined
              }
              const captureScope = yield* Scope.fork(cycleScope)
              const opened = yield* captureFactory(evidence, universe).pipe(
                Effect.provideService(Scope.Scope, captureScope),
                Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(captureScope, exit) : Effect.void)),
                Effect.mapError((cause) => failure('bootstrap', 'Native arrival capture could not start', cause)),
              )
              if (isCaptureExpired(yield* Clock.currentTimeMillis)) {
                captureExpired = true
                captureFrozen = true
                Queue.offerUnsafe(expireWake, undefined)
                yield* Scope.close(captureScope, Exit.void)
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
              const handle = {
                capture: opened,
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
        let invalidation: KafkaMarketFailure | undefined
        const terminals = new Map<string, KafkaPartitionPosition>()
        positions = partitions.map((partition) => ({
          topic: partition.topic,
          partition: partition.partition,
          offset: partition.startOffset,
        }))
        deliveredPositions = new Map(
          positions.map((position) => [topicPartitionKey(position.topic, position.partition), { ...position }]),
        )

        const source = yield* operation('consume', () =>
          transport.consume(
            partitions.map((partition) => ({
              topic: partition.topic,
              partition: partition.partition,
              offset: partition.startOffset,
            })),
            (cause) => {
              // Cleanup and SDK rejoin events must not overwrite the first causal failure of this epoch.
              if (projection.epoch !== epoch || invalidation !== undefined) return
              invalidation = failure('consume', 'Kafka assignment invalidated', cause)

              ready = false
              lastFailure = invalidation
              recovery ??= {
                failedEpoch: epoch,
                startedAtMs: clock.currentTimeMillisUnsafe(),
                reason: invalidationReason(cause),
              }
              Queue.offerUnsafe(progress, undefined)
            },
            () => Queue.offerUnsafe(progress, undefined),
          ),
        )
        let recordsSinceYield = 0
        const consume = Stream.fromAsyncIterable(source, (cause) =>
          failure('consume', 'Kafka consumption failed', cause),
        ).pipe(
          Stream.runForEach((record) =>
            Effect.gen(function* () {
              if (++recordsSinceYield === 256) {
                recordsSinceYield = 0
                yield* Effect.yieldNow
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
              const previousProjection = projection
              const previousSequence = projection.sequence
              const deliveryKey = topicPartitionKey(record.topic, record.partition)
              const priorDelivery = deliveredPositions.get(deliveryKey)
              if (priorDelivery === undefined || BigInt(priorDelivery.offset) <= BigInt(record.offset))
                deliveredPositions.set(deliveryKey, {
                  topic: record.topic,
                  partition: record.partition,
                  offset: String(BigInt(record.offset) + 1n),
                })
              if (invalidation === undefined && record.tombstone !== true) {
                const source = marketSourceForTopic(universe, record.topic)
                if (source === undefined)
                  return yield* failure('consume', 'Consumer delivered an unconfigured market topic')
                projection = incorporateMarketRecord(projection, record, source, availableAtMs)
              }
              projectionConsumerSequence = consumerSequence
              const disposition =
                record.tombstone === true
                  ? CaptureDisposition.Rejected
                  : invalidation !== undefined
                    ? CaptureDisposition.Ignored
                    : kafkaCaptureDisposition(previousProjection, projection)
              if (disposition === CaptureDisposition.Accepted && notifications !== undefined)
                yield* notifications.changed(MarketChangeReason.Data)

              if (capture !== undefined && !captureFrozen) {
                if (captureUntilMs !== undefined && availableAtMs >= captureUntilMs) {
                  captureExpired = true
                  captureFrozen = true
                  Queue.offerUnsafe(expireWake, undefined)
                } else {
                  yield* capture.observe({
                    record,
                    availableAtMs,
                    consumerSequence,
                    projectionSequence: projection.sequence,
                    disposition,
                    assignmentInvalidated: invalidation !== undefined,
                  })
                }
              }

              if (invalidation !== undefined) return
              if (record.tombstone === true)
                return yield* failure(
                  'consume',
                  'Kafka consumption failed',
                  new Error('Kafka market message has no payload'),
                )
              terminals.set(topicPartitionKey(record.topic, record.partition), {
                topic: record.topic,
                partition: record.partition,
                offset: record.offset,
              })
              Queue.offerUnsafe(progress, undefined)
              if (projection.webull.rejections !== previousProjection.webull.rejections)
                yield* Effect.logWarning('Kafka Webull context withheld', {
                  epoch,
                  topic: record.topic,
                  partition: record.partition,
                  offset: record.offset,
                  rejection: projection.webull.rejections.at(-1),
                })
              if (projection.webull.bars !== previousProjection.webull.bars) {
                const arrivals = [...projection.webull.bars.values()].flatMap((bars) => {
                  const bar = bars[0]
                  return bar === undefined || bar.delivery.sequence !== projection.sequence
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
                if (arrivals.length > 0)
                  yield* Effect.logInfo('Kafka Webull minute bars incorporated', {
                    epoch,
                    topic: record.topic,
                    partition: record.partition,
                    offset: record.offset,
                    consumerPurpose: diagnosticStartMs === undefined ? 'execution-worker' : 'retained-input-diagnostic',
                    arrivals,
                  })
              }
              if (projection.technicalFeatureArrival !== null && projection.sequence !== previousSequence)
                yield* Effect.logInfo('Kafka technical feature incorporated', {
                  ...featureAvailabilityMeasurement(
                    epoch,
                    projection.technicalFeatureArrival,
                    partitions.find(
                      (partition) => partition.topic === record.topic && partition.partition === record.partition,
                    )?.endOffset,
                  ),
                  definitionId: projection.technicalFeatureArrival.value.material.definitionId,
                  consumerPurpose: diagnosticStartMs === undefined ? 'execution-worker' : 'retained-input-diagnostic',
                })
              if (
                universe.some((source) => record.topic === source.topics.features) &&
                projection.sequence !== previousSequence
              ) {
                const incorporatedFeature = projection.featureArrival
                if (incorporatedFeature !== null)
                  yield* Effect.logInfo('Kafka feature incorporated', {
                    ...featureAvailabilityMeasurement(
                      epoch,
                      incorporatedFeature,
                      partitions.find(
                        (partition) => partition.topic === record.topic && partition.partition === record.partition,
                      )?.endOffset,
                    ),
                    consumerPurpose: diagnosticStartMs === undefined ? 'execution-worker' : 'retained-input-diagnostic',
                  })
              }
            }),
          ),
          Effect.andThen(Effect.fail(failure('consume', 'Kafka consumption ended'))),
        )
        const monitor = Effect.gen(function* () {
          let announced = false
          while (true) {
            if (announced) yield* Queue.take(progress)
            else
              yield* Queue.take(progress).pipe(
                Effect.timeoutOrElse({
                  duration: Math.max(1, deadlineAtMs + 1 - (yield* Clock.currentTimeMillis)),
                  orElse: () => Effect.void,
                }),
              )
            if (invalidation !== undefined) return yield* invalidation
            const drained = source.drainedPositions()
            const incorporated = new Map(
              positions.map((position) => [topicPartitionKey(position.topic, position.partition), position]),
            )
            for (const position of drained ?? [])
              incorporated.set(topicPartitionKey(position.topic, position.partition), position)
            for (const record of terminals.values()) {
              const key = topicPartitionKey(record.topic, record.partition)
              const prior = incorporated.get(key)
              if (prior === undefined || BigInt(prior.offset) <= BigInt(record.offset))
                incorporated.set(key, {
                  topic: record.topic,
                  partition: record.partition,
                  offset: String(BigInt(record.offset) + 1n),
                })
            }
            positions = canonicalPositions([...incorporated.values()])
            const caughtUp = kafkaBootstrapComplete(evidence, positions)
            if (!announced && (yield* Clock.currentTimeMillis) > deadlineAtMs)
              return yield* failure(
                'bootstrap',
                'Kafka bootstrap deadline exceeded',
                new KafkaBootstrapDeadlineExceeded(),
              )
            ready = caughtUp
            if (ready && !announced) {
              announced = true
              if (notifications !== undefined) yield* notifications.changed(MarketChangeReason.Ready)

              yield* Effect.logInfo('Kafka market projection bootstrap completed', {
                epoch,
                partitions: positions.length,
                incorporatedRecords: projection.sequence,
                elapsedMs: (yield* Clock.currentTimeMillis) - observedAtMs,
                rejectedPartitions: projection.rejections.size,
              })
              if (recovery !== undefined) {
                const completed = recovery
                recovery = undefined
                yield* Effect.logInfo('Kafka market projection recovered', {
                  failedEpoch: completed.failedEpoch,
                  recoveredEpoch: epoch,
                  reason: completed.reason,
                  elapsedMs: (yield* Clock.currentTimeMillis) - completed.startedAtMs,
                  incorporatedRecords: projection.sequence,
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
            yield* Effect.logInfo('Kafka market projection measurements', {
              schemaVersion: 'bayn.kafka-projection-measurements.v1',
              epoch,
              sequence: projection.sequence,
              consumerSequence,
              consumerKnownRawBytes,
              consumerUnknownRawByteLengthRecords,
              arrivalEnvelope: arrivals.measurement(),
              bootstrapComplete: ready,
              available: ready && lastFailure === undefined,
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
                projection,
                universe.flatMap((source) => source.symbols),
                measuredAtMs,
              ),
            })
          }
        })
        return yield* Effect.raceFirst(consume, Effect.raceFirst(monitor, report))
      }),
    ).pipe(
      Effect.tapError((cause) =>
        Effect.gen(function* () {
          ready = false
          lastFailure ??= cause

          recovery ??= {
            failedEpoch: projection.epoch,
            startedAtMs: yield* Clock.currentTimeMillis,
            reason: invalidationReason(lastFailure.cause),
          }
          if (notifications !== undefined) yield* notifications.changed(MarketChangeReason.Recovery)
          yield* Effect.logWarning('Kafka market projection cycle failed', {
            epoch: projection.epoch,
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
          ready = false
          lastFailure ??= failure('consume', 'Kafka market projection stopped', cause)
          yield* Effect.logError('Kafka market projection stopped', {
            epoch: projection.epoch,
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
      }),
    )
    let memoPositions = positions
    let offsetMemo: Array<{ last: string; parsedLast: bigint; base: string; next: string | null } | undefined> = []
    const readCut = (requireHistory: boolean) =>
      Effect.suspend(() => {
        // Retain only immutable offset calculations for the current position inventory.
        if (memoPositions !== positions) {
          memoPositions = positions
          offsetMemo = []
        }
        offsetMemo.length = positions.length
        return (!requireHistory || ready) && bootstrap !== undefined && lastFailure === undefined
          ? Effect.succeed({
              projection,
              consumerSequence: projectionConsumerSequence,
              deliveredPositions: canonicalPositions([...deliveredPositions.values()]).map((position) => ({
                ...position,
              })),
              bootstrap,
              positions: positions.map((position, index) => {
                const last = projection.offsets.get(topicPartitionKey(position.topic, position.partition))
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
              }),
            })
          : Effect.fail(lastFailure ?? failure('read', 'Kafka projection is rebuilding required history'))
      })
    return {
      startWakeups: (
        _publish: (event: MarketChangedWakeup) => Effect.Effect<void, KafkaMarketFailure>,
      ): Effect.Effect<void, KafkaMarketFailure, Scope.Scope> =>
        Effect.fail(failure('read', 'Market wakeups require the durable projection worker')),
      check: readCut(true).pipe(Effect.asVoid),
      read: readCut(true),
      readForLiquidation: readCut(false),
      status: Effect.sync(() => ({
        epoch: projection.epoch,
        ready: ready && lastFailure === undefined,
        sequence: projection.sequence,
        bootstrapDeadlineAtMs,
        ...(lastFailure === undefined ? {} : { failure: lastFailure.message }),
      })),
    }
  })
