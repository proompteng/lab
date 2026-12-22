import { parentPort, workerData } from 'node:worker_threads'
import { randomUUID } from 'node:crypto'
import { NodeRuntime, NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import {
  Cause,
  Clock,
  Context,
  Deferred,
  Effect,
  Exit,
  FiberMap,
  FiberSet,
  Layer,
  Logger,
  Option,
  Redacted,
  Result,
  Scope,
  Semaphore,
} from 'effect'
import { assign, getNextSnapshot, initialTransition, setup, type SnapshotFrom } from 'xstate'

import { PostgresClientLive } from '../../db/postgres-client'
import { makeNativeArrivalStore } from '../../db/native-arrival-postgres'
import { initializeErrorTracking } from '../../error-tracking'
import { sampleRuntimeMemory } from '../../telemetry-memory'
import {
  KafkaMarketFailure,
  makeKafkaMarketProjection,
  type KafkaProjectionTransportFactory,
  type NativeArrivalCaptureDeadline,
  type NativeArrivalCaptureWindowSchedule,
} from './kafka'
import { IntradaySnapshotFailure, IntradaySnapshotPurpose } from '../intraday/model'
import { compactStreamingProjection } from './query-cut'
import { snapshotCutMeasurement, snapshotFailureMeasurement } from './telemetry'
import { NativeArrivalCaptureError, nativeArrivalCaptureId, type NativeArrivalEpoch } from './native-arrival'
import { makeNativeArrivalJournal, type NativeArrivalCaptureFactory } from './native-arrival-journal'
import {
  activeNativeArrivalCaptureWindow,
  hasRemainingNativeArrivalCaptureWindows,
  resolveNativeArrivalCaptureWindows,
} from './native-arrival-schedule'
import { makeMarketHints } from './readiness'
import type { ProjectionWorkerOptions, ProjectionWorkerRequest, ProjectionWorkerResponse } from './worker'

export const workerMarketHintAckTimeoutMs = 30_000
export const workerMemoryAckTimeoutMs = 120_000

type WorkerIpcHintContext = {
  readonly pendingEventId: string | null
}

type WorkerIpcHintEvent =
  | { readonly type: 'SEND'; readonly eventId: string }
  | { readonly type: 'ACK'; readonly eventId: string }
  | { readonly type: 'TIMEOUT' }
  | { readonly type: 'RESET' }

export const workerIpcHintMachine = setup({
  types: { context: {} as WorkerIpcHintContext, events: {} as WorkerIpcHintEvent },
  guards: {
    matchesPendingEvent: ({ context, event }) =>
      event.type === 'ACK' && context.pendingEventId !== null && context.pendingEventId === event.eventId,
  },
  actions: {
    recordPending: assign({
      pendingEventId: ({ context, event }) => (event.type === 'SEND' ? event.eventId : context.pendingEventId),
    }),
    clearPending: assign({
      pendingEventId: () => null,
    }),
  },
}).createMachine({
  id: 'workerIpcHint',
  context: { pendingEventId: null },
  initial: 'Idle',
  states: {
    Idle: {
      on: {
        SEND: { target: 'AwaitingAck', actions: 'recordPending' },
      },
    },
    AwaitingAck: {
      on: {
        ACK: { guard: 'matchesPendingEvent', target: 'Idle', actions: 'clearPending' },
        TIMEOUT: { target: 'TimedOut', actions: 'clearPending' },
        RESET: { target: 'Idle', actions: 'clearPending' },
      },
    },
    TimedOut: {
      on: {
        SEND: { target: 'AwaitingAck', actions: 'recordPending' },
        RESET: { target: 'Idle', actions: 'clearPending' },
      },
    },
  },
})

export const serveProjectionWorker = (
  projection: Effect.Success<ReturnType<typeof makeKafkaMarketProjection>>,
  close: Effect.Effect<void>,
  port: NonNullable<typeof parentPort>,
) =>
  Effect.gen(function* () {
    const run = yield* FiberSet.makeRuntime()
    const activeRequests = yield* FiberMap.make<number>()
    const stopLock = yield* Semaphore.make(1)
    let stopping = false
    let closed = false
    const send = (reply: ProjectionWorkerResponse) => Effect.sync(() => port.postMessage(reply))
    const stoppedFailure = () =>
      new KafkaMarketFailure({ operation: 'read', message: 'Kafka projection thread is stopped' })
    yield* send({ _tag: 'Ready', value: yield* projection.status })
    return yield* Effect.callback<void>((_resume) => {
      const dispatch = (
        request: Exclude<
          ProjectionWorkerRequest,
          { readonly operation: 'memory-ack' | 'market-changed-ack' | 'cancel' }
        >,
      ) =>
        Effect.gen(function* () {
          const result = yield* Effect.exit(
            Effect.gen(function* () {
              switch (request.operation) {
                case 'check':
                  if (stopping) return yield* stoppedFailure()
                  yield* projection.check
                  return {
                    _tag: 'Checked',
                    id: request.id,
                    status: yield* projection.status,
                  } satisfies ProjectionWorkerResponse
                case 'entry-feature':
                  if (stopping) return yield* stoppedFailure()
                  return {
                    _tag: 'EntryFeature',
                    id: request.id,
                    available: yield* projection.hasEntryFeature(request.query),
                  } satisfies ProjectionWorkerResponse
                case 'read': {
                  if (stopping) return yield* stoppedFailure()
                  const cut = yield* request.query.purpose === IntradaySnapshotPurpose.Liquidation
                    ? projection.readForLiquidation
                    : projection.read
                  const bounded = yield* Effect.fromResult(compactStreamingProjection(cut, request.query)).pipe(
                    Effect.tapError((cause) =>
                      Effect.logWarning('Streaming market snapshot rejected').pipe(
                        Effect.annotateLogs(snapshotFailureMeasurement(cause, request.query, cut.projection)),
                        Effect.annotateLogs({ inputCut: snapshotCutMeasurement(cut, request.query) }),
                      ),
                    ),
                  )
                  return {
                    _tag: 'Read',
                    id: request.id,
                    value: { ...cut, projection: bounded },
                    status: yield* projection.status,
                  } satisfies ProjectionWorkerResponse
                }
                case 'status': {
                  const status = yield* projection.status
                  return {
                    _tag: 'Status',
                    id: request.id,
                    value: stopping
                      ? { ...status, ready: false, failure: status.failure ?? 'Kafka projection thread is stopped' }
                      : status,
                  } satisfies ProjectionWorkerResponse
                }
                case 'stop':
                  return yield* stopLock.withPermit(
                    Effect.gen(function* () {
                      stopping = true
                      yield* FiberMap.clear(activeRequests)
                      if (!closed) {
                        closed = true
                        yield* close
                      }
                      return { _tag: 'Stopped', id: request.id } satisfies ProjectionWorkerResponse
                    }),
                  )
              }
            }),
          )
          if (Exit.isSuccess(result)) return yield* send(result.value)
          const failure = Cause.squash(result.cause)
          if (failure instanceof IntradaySnapshotFailure)
            return yield* send({
              _tag: 'SnapshotFailure',
              id: request.id,
              reason: failure.reason,
              message: failure.message,
              ...(failure.facts === undefined ? {} : { facts: failure.facts }),
              ...(failure.ingestionDelayDirection === undefined
                ? {}
                : { ingestionDelayDirection: failure.ingestionDelayDirection }),
              cause: Cause.pretty(result.cause),
            })
          return yield* send({
            _tag: 'Failure',
            id: request.id,
            operation:
              failure instanceof KafkaMarketFailure
                ? failure.operation
                : request.operation === 'stop'
                  ? 'close'
                  : 'read',
            message: failure instanceof Error ? failure.message : 'Kafka projection operation failed',
            cause: Cause.pretty(result.cause),
          })
        })
      const onMessage = (request: ProjectionWorkerRequest) => {
        if (request.operation === 'memory-ack' || request.operation === 'market-changed-ack') return
        if (request.operation === 'cancel') {
          run(FiberMap.remove(activeRequests, request.id))
          return
        }
        if (request.operation === 'stop') {
          stopping = true
          run(dispatch(request))
          return
        }
        run(FiberMap.run(activeRequests, request.id, dispatch(request)))
      }
      port.on('message', onMessage)
      return Effect.sync(() => port.off('message', onMessage))
    })
  })

export const projectionWorkerProgram = (
  options: ProjectionWorkerOptions,
  port: NonNullable<typeof parentPort>,
  transportFactory?: KafkaProjectionTransportFactory,
  ackTimeouts?: {
    readonly marketHintMs?: number
    readonly memoryMs?: number
  },
) =>
  Effect.gen(function* () {
    initializeErrorTracking('bayn-market-projection')
    const scope = yield* Scope.make()
    yield* Effect.addFinalizer((exit) => Scope.close(scope, exit))
    const marketHintTimeoutMs = ackTimeouts?.marketHintMs ?? workerMarketHintAckTimeoutMs
    const memoryTimeoutMs = ackTimeouts?.memoryMs ?? workerMemoryAckTimeoutMs
    const hints = yield* makeMarketHints(options.sourceRevision, yield* Effect.sync(randomUUID))
    let pending: { readonly eventId: string; readonly acknowledged: Deferred.Deferred<void> } | undefined
    let hintAck: SnapshotFrom<typeof workerIpcHintMachine> = initialTransition(workerIpcHintMachine)[0]
    let memoryAck: SnapshotFrom<typeof workerIpcHintMachine> = initialTransition(workerIpcHintMachine)[0]
    let memoryAckSentAtMs: number | undefined
    const acknowledge = (request: ProjectionWorkerRequest) => {
      if (request.operation === 'memory-ack') {
        memoryAck = getNextSnapshot(workerIpcHintMachine, memoryAck, { type: 'ACK', eventId: 'memory' })
        memoryAckSentAtMs = undefined
      }
      if (request.operation === 'market-changed-ack') {
        const nextHintAck = getNextSnapshot(workerIpcHintMachine, hintAck, {
          type: 'ACK',
          eventId: request.eventId,
        })
        if (nextHintAck !== hintAck) {
          hintAck = nextHintAck
          if (pending?.eventId === request.eventId) Deferred.doneUnsafe(pending.acknowledged, Exit.void)
        }
      }
    }
    port.on('message', acknowledge)
    yield* Scope.addFinalizer(
      scope,
      Effect.sync(() => port.off('message', acknowledge)),
    )
    const reportMemory = (nowMs: number) =>
      Effect.gen(function* () {
        const memory = yield* sampleRuntimeMemory
        memoryAck = getNextSnapshot(workerIpcHintMachine, memoryAck, { type: 'SEND', eventId: 'memory' })
        memoryAckSentAtMs = nowMs
        port.postMessage({
          _tag: 'Memory',
          memory,
        } satisfies ProjectionWorkerResponse)
      }).pipe(
        Effect.catchDefect(() =>
          Effect.sync(() => {
            memoryAck = getNextSnapshot(workerIpcHintMachine, memoryAck, { type: 'RESET' })
            memoryAckSentAtMs = undefined
          }).pipe(Effect.andThen(Effect.logWarning('Projection memory sample delivery failed'))),
        ),
      )
    yield* Effect.forever(
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis
        if (memoryAck.matches('AwaitingAck')) {
          if (memoryAckSentAtMs !== undefined && nowMs - memoryAckSentAtMs >= memoryTimeoutMs) {
            memoryAck = getNextSnapshot(workerIpcHintMachine, memoryAck, { type: 'TIMEOUT' })
            memoryAckSentAtMs = undefined
            yield* Effect.logWarning('Projection memory acknowledgement timed out; resuming telemetry', {
              timeoutMs: memoryTimeoutMs,
            })
          } else {
            return
          }
        }
        yield* reportMemory(nowMs)
      }).pipe(Effect.andThen(Effect.sleep('15 seconds'))),
    ).pipe(Effect.forkIn(scope))
    const parent = yield* Effect.context<never>()
    let captureFactory: NativeArrivalCaptureFactory | undefined
    let captureDeadline: NativeArrivalCaptureDeadline | NativeArrivalCaptureWindowSchedule | undefined
    if (options.nativeArrivalCapture !== undefined) {
      const captureConfig = options.nativeArrivalCapture
      if (captureConfig.build.sourceRevision !== options.sourceRevision)
        return yield* new KafkaMarketFailure({
          operation: 'bootstrap',
          message: 'Native arrival capture build differs from projection worker source revision',
        })
      const resolvedSchedule = resolveNativeArrivalCaptureWindows({
        until: captureConfig.until,
        windows: captureConfig.windows,
      })
      if (Result.isFailure(resolvedSchedule))
        return yield* new KafkaMarketFailure({
          operation: 'bootstrap',
          message: resolvedSchedule.failure,
        })
      const resolvedWindows = resolvedSchedule.success
      const observedAtMs = yield* Clock.currentTimeMillis
      if (resolvedWindows !== undefined && !hasRemainingNativeArrivalCaptureWindows(resolvedWindows, observedAtMs)) {
        yield* Effect.logInfo('Native arrival capture deadline already reached; starting projection without capture', {
          captureUntil: captureConfig.until ?? captureConfig.windows?.at(-1)?.until,
          observedAtMs,
        })
      } else {
        const buildCaptureDatabase = (targetScope: Scope.Scope) =>
          Layer.buildWithScope(
            PostgresClientLive(
              {
                ...captureConfig.database,
                postgres: {
                  ...captureConfig.database.postgres,
                  url: Redacted.make(captureConfig.database.postgres.url),
                },
              },
              { maxConnections: 1, applicationName: 'bayn-native-arrival' },
            ).pipe(Layer.provide(NodeServices.layer)),
            targetScope,
          ).pipe(Effect.map((captureContext) => Context.get(captureContext, PgClient.PgClient)))
        const activeAtBoot =
          resolvedWindows === undefined || activeNativeArrivalCaptureWindow(resolvedWindows, observedAtMs) !== undefined
        let initialPool: { readonly scope: Scope.Closeable; readonly sql: PgClient.PgClient } | undefined
        if (activeAtBoot) {
          const initialPoolScope = yield* Scope.fork(scope)
          const initialSql = yield* buildCaptureDatabase(initialPoolScope)
          initialPool = { scope: initialPoolScope, sql: initialSql }
        } else {
          // Validate capture PostgreSQL configuration fail-closed at boot without holding an idle off-window connection.
          const probeScope = yield* Scope.fork(scope)
          yield* buildCaptureDatabase(probeScope).pipe(Effect.ensuring(Scope.close(probeScope, Exit.void)))
        }
        const releaseUnusedInitialPool = Effect.suspend(() => {
          const unused = initialPool
          if (unused === undefined) return Effect.void
          initialPool = undefined
          return Scope.close(unused.scope, Exit.void)
        })
        captureFactory = (bootstrap, sources) =>
          Effect.gen(function* () {
            let sql: PgClient.PgClient
            if (initialPool !== undefined) {
              const adopted = initialPool
              initialPool = undefined
              // Close the adopted pool after journal finalization runs (LIFO) so end markers flush first.
              yield* Effect.addFinalizer((exit) => Scope.close(adopted.scope, exit))
              sql = adopted.sql
            } else {
              const captureScope = yield* Effect.scope
              sql = yield* buildCaptureDatabase(captureScope).pipe(
                Effect.mapError(
                  (cause) =>
                    new NativeArrivalCaptureError({
                      message: 'Native arrival capture PostgreSQL connection failed',
                      cause,
                    }),
                ),
              )
            }
            const captureId = yield* Effect.fromResult(nativeArrivalCaptureId(captureConfig.build, bootstrap, sources))
            const epoch: NativeArrivalEpoch = {
              schemaVersion: 'bayn.native-arrival-epoch.v1',
              captureId,
              build: captureConfig.build,
              bootstrap,
              sources,
            }
            return yield* makeNativeArrivalJournal(epoch, makeNativeArrivalStore(sql), {
              chunkBytes: 256 * 1024,
              queueBytes: 128 * 1024 * 1024,
              overflow: 'fail-incomplete',
            })
          })
        if (resolvedWindows !== undefined) {
          captureDeadline = {
            windows: resolvedWindows.map((window) => ({
              ...(window.startMs === undefined ? {} : { startMs: window.startMs }),
              untilMs: window.untilMs,
            })),
            onWindowClosed: releaseUnusedInitialPool,
            onAllExpired: releaseUnusedInitialPool,
          }
        }
      }
    }
    const projection = yield* makeKafkaMarketProjection(
      { ...options.kafka, password: Redacted.make(options.kafka.password) },
      options.sources,
      transportFactory,
      undefined,
      captureFactory,
      hints,
      captureDeadline,
    ).pipe(Effect.provideContext(Context.add(parent, Scope.Scope, scope)))
    const publish = hints.serve((event) =>
      Effect.gen(function* () {
        const acknowledged = yield* Deferred.make<void>()
        pending = { eventId: event.eventId, acknowledged }
        hintAck = getNextSnapshot(workerIpcHintMachine, hintAck, { type: 'SEND', eventId: event.eventId })
        yield* Effect.gen(function* () {
          yield* Effect.sync(() =>
            port.postMessage({ _tag: 'MarketChanged', event } satisfies ProjectionWorkerResponse),
          )
          yield* Effect.logDebug('Market change hint offered to parent', {
            eventId: event.eventId,
            producerId: event.producerId,
            sequence: event.sequence,
            reason: event.reason,
          })
          const outcome = yield* Deferred.await(acknowledged).pipe(Effect.timeoutOption(marketHintTimeoutMs))
          if (Option.isNone(outcome)) {
            hintAck = getNextSnapshot(workerIpcHintMachine, hintAck, { type: 'TIMEOUT' })
            yield* Effect.logWarning('Market change hint acknowledgement timed out; releasing IPC waiter', {
              eventId: event.eventId,
              producerId: event.producerId,
              sequence: event.sequence,
              timeoutMs: marketHintTimeoutMs,
            })
          }
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (pending?.eventId === event.eventId) pending = undefined
              if (hintAck.matches('AwaitingAck') && hintAck.context.pendingEventId === event.eventId) {
                hintAck = getNextSnapshot(workerIpcHintMachine, hintAck, { type: 'RESET' })
              }
            }),
          ),
        )
      }),
    )
    return yield* Effect.raceFirst(serveProjectionWorker(projection, Scope.close(scope, Exit.void), port), publish)
  })

if (import.meta.main && parentPort !== null) {
  const options = workerData as ProjectionWorkerOptions
  NodeRuntime.runMain(
    Layer.effectDiscard(
      projectionWorkerProgram(options, parentPort).pipe(
        Effect.scoped,
        Effect.annotateLogs({ service: 'bayn-market-projection' }),
      ),
    ).pipe(Layer.provide(Logger.layer([Logger.consoleJson])), Layer.launch),
  )
}
