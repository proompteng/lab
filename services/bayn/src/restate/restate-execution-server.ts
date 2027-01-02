import { executionServiceName, restateServicePrefixConfig } from './execution-service-names'
import { decodeRestateRequestIdentityKeys } from './restate-identity'
import { acquireBrokerObservationRuntime } from '../composition/broker-observation-runtime'
import { ValkeyCacheLive } from '../valkey-cache'
import { parseUtcMillis } from '../time'
import {
  makeBaynBrokerObservations,
  makeBaynBrokerSourceProjector,
  type BrokerObservationRuntime,
} from './restate-broker-observations'
import { makeBaynBrokerActivities, type BrokerActivityRuntime } from './restate-broker-activities'
import { createServer as createHttp1Server, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer, type Http2ServerRequest, type Http2ServerResponse } from 'node:http2'

import { NodeRuntime, NodeServices } from '@effect/platform-node'
import * as restate from '@restatedev/restate-sdk'
import { Clock, Config, Data, Deferred, Duration, Effect, Exit, Layer, Queue, Redacted, Result } from 'effect'
import { assign, getNextSnapshot, initialTransition, setup } from 'xstate'

import { loadApplicationPlan } from '../application-plan'
import { acquireNativeExecutionRuntime } from '../composition/native-execution-runtime'
import { acquireSharedExecutionPostgresPools } from '../db/postgres-client'
import { acquireRestateHttp2Server, acquireStartupReadinessHttpServer } from './restate-http2-server'
import {
  executionActivationAuthorizationHash,
  makeBaynExecutionController,
  type ExecutionControllerConfig,
  type NativeExecutionRuntime,
} from './restate-execution-controller'
import { acquireRestateTelemetry, createRestateLoggerTransport, type TraceContextHeaders } from './restate-telemetry'
import {
  makeConfiguredMetricsRuntimeLayer,
  makeConfiguredTelemetryRuntimeLayer,
  telemetryRuntimeConfig,
} from '../telemetry'
import { startInferenceExpenseProjection } from '../inference-expense-runtime'
import { initializeErrorTracking, reportTerminalFailure } from '../error-tracking'
import { makeBaynEntryInference, type EntryInferenceRuntime } from './restate-entry-inference'
import { makeBaynExitAdviceInference, type ExitAdviceInferenceRuntime } from './restate-exit-advice-inference'
import { decodeMarketChangedAck, type MarketChangedAck } from '../execution/controller-wake'
import { MarketChangeReason, type MarketChangedWakeup } from '../execution/events'
import { KafkaMarketFailure } from '../market-data/streaming/kafka'
import { InternalHttpOriginSchema } from './restate-invocation-client'

export class RestateExecutionServerError extends Data.TaggedError('RestateExecutionServerError')<{
  readonly message: string
  readonly cause?: unknown
}> {}

export const restateExecutionServerConfig = Config.all({
  activationToken: Config.Redacted('BAYN_EXECUTION_ACTIVATION_TOKEN'),
  port: Config.Port('PORT').pipe(Config.withDefault(9080)),
  probePort: Config.Port('PROBE_PORT').pipe(Config.withDefault(9081)),
  requestIdentityKeys: Config.NonEmptyString('RESTATE_REQUEST_IDENTITY_KEYS'),
  servicePrefix: restateServicePrefixConfig,
  ingressOrigin: Config.schema(InternalHttpOriginSchema, 'RESTATE_INGRESS_ORIGIN').pipe(
    Config.withDefault('http://restate.restate.svc.cluster.local:8080'),
  ),
})

export const marketHintDeferredMaxPaceMs = 250
export const marketHintSuppressedPaceMs = 1_000
const displacedPublisherRetryMs = 2_000

export type MarketHintKind = 'Control' | 'Data'

export interface MarketHintPacerContext {
  readonly generation: number
  readonly registration: 'Unconfirmed' | 'Registered' | 'Displaced'
  readonly sendingKind: MarketHintKind | undefined
  readonly wakeAtMs: number
  readonly pendingEvent: MarketChangedWakeup | undefined
}

export type MarketHintPacerEvent =
  | { readonly type: 'SEND_CONTROL'; readonly generation: number }
  | {
      readonly type: 'SEND_DATA'
      readonly generation: number
      readonly event: MarketChangedWakeup
      readonly nowMs: number
    }
  | { readonly type: 'FLUSH_WAKE'; readonly generation: number; readonly nowMs: number }
  | { readonly type: 'CONTROL_SUCCEEDED'; readonly generation: number }
  | { readonly type: 'CONTROL_FAILED'; readonly generation: number }
  | {
      readonly type: 'DATA_ACK'
      readonly generation: number
      readonly event: MarketChangedWakeup
      readonly ackWake: MarketChangedAck['wake'] | undefined
      readonly paceDelayMs: number
      readonly nowMs: number
    }
  | {
      readonly type: 'DATA_FAILED'
      readonly generation: number
      readonly event: MarketChangedWakeup
      readonly failure: 'Permanent' | 'Retryable' | 'SourceMismatch'
      readonly nowMs: number
    }

export const marketHintPacerMachine = setup({
  types: {
    context: {} as MarketHintPacerContext,
    events: {} as MarketHintPacerEvent,
  },
  guards: {
    isPaced: ({ context, event }) => event.type === 'SEND_DATA' && event.nowMs < context.wakeAtMs,
    canFlushNow: ({ context, event }) =>
      event.type === 'FLUSH_WAKE' && context.pendingEvent !== undefined && event.nowMs >= context.wakeAtMs,
    staleGeneration: ({ context, event }) =>
      (event.type === 'CONTROL_SUCCEEDED' ||
        event.type === 'CONTROL_FAILED' ||
        event.type === 'DATA_ACK' ||
        event.type === 'DATA_FAILED') &&
      event.generation !== context.generation,
    hasPaceDelay: ({ event }) => event.type === 'DATA_ACK' && event.paceDelayMs > 0,
    isRetryableFailure: ({ event }) => event.type === 'DATA_FAILED' && event.failure !== 'Permanent',
  },
  actions: {
    beginControlSend: assign(({ event }) =>
      event.type === 'SEND_CONTROL'
        ? {
            generation: event.generation,
            sendingKind: 'Control' as const,
            wakeAtMs: 0,
            pendingEvent: undefined,
          }
        : {},
    ),
    beginDataSend: assign(({ event }) =>
      event.type === 'SEND_DATA'
        ? {
            generation: event.generation,
            sendingKind: 'Data' as const,
            wakeAtMs: 0,
            pendingEvent: undefined,
          }
        : {},
    ),
    beginFlushSend: assign(({ event }) =>
      event.type === 'FLUSH_WAKE'
        ? {
            generation: event.generation,
            sendingKind: 'Data' as const,
            wakeAtMs: 0,
            pendingEvent: undefined,
          }
        : {},
    ),
    queuePendingEvent: assign(({ event }) => (event.type === 'SEND_DATA' ? { pendingEvent: event.event } : {})),
    markRegistered: assign({ registration: () => 'Registered' as const }),
    armPacingFromAck: assign(({ event }) =>
      event.type === 'DATA_ACK'
        ? {
            sendingKind: undefined,
            wakeAtMs: event.nowMs + event.paceDelayMs,
            pendingEvent: event.ackWake === 'deferred' ? event.event : undefined,
          }
        : {},
    ),
    armRetryBackoff: assign(({ context, event }) => {
      if (event.type !== 'DATA_FAILED') return {}
      const mismatch = event.failure === 'SourceMismatch'
      const repeatedMismatch = mismatch && context.registration === 'Displaced'
      let registration = context.registration
      if (registration !== 'Unconfirmed') registration = mismatch ? 'Displaced' : 'Registered'
      return {
        registration,
        sendingKind: undefined,
        wakeAtMs: event.nowMs + (repeatedMismatch ? displacedPublisherRetryMs : marketHintDeferredMaxPaceMs),
        pendingEvent: event.event,
      }
    }),
    resetPacing: assign({
      sendingKind: () => undefined,
      wakeAtMs: () => 0,
      pendingEvent: () => undefined,
    }),
  },
}).createMachine({
  id: 'marketHintPacer',
  initial: 'Idle',
  context: {
    generation: 0,
    registration: 'Unconfirmed',
    sendingKind: undefined,
    wakeAtMs: 0,
    pendingEvent: undefined,
  },
  states: {
    Idle: {
      on: {
        SEND_CONTROL: { target: 'Sending', actions: 'beginControlSend' },
        SEND_DATA: { target: 'Sending', actions: 'beginDataSend' },
      },
    },
    Sending: {
      on: {
        SEND_CONTROL: { target: 'Sending', actions: 'beginControlSend' },
        SEND_DATA: { target: 'Sending', actions: 'beginDataSend' },
        CONTROL_SUCCEEDED: [
          { guard: 'staleGeneration', target: 'Sending' },
          { target: 'Idle', actions: ['markRegistered', 'resetPacing'] },
        ],
        CONTROL_FAILED: [
          { guard: 'staleGeneration', target: 'Sending' },
          { target: 'Idle', actions: 'resetPacing' },
        ],
        DATA_ACK: [
          { guard: 'staleGeneration', target: 'Sending' },
          { guard: 'hasPaceDelay', target: 'PacedWaiting', actions: ['markRegistered', 'armPacingFromAck'] },
          { target: 'Idle', actions: ['markRegistered', 'resetPacing'] },
        ],
        DATA_FAILED: [
          { guard: 'staleGeneration', target: 'Sending' },
          { guard: 'isRetryableFailure', target: 'PacedWaiting', actions: 'armRetryBackoff' },
          { target: 'Idle', actions: 'resetPacing' },
        ],
      },
    },
    PacedWaiting: {
      on: {
        SEND_CONTROL: { target: 'Sending', actions: 'beginControlSend' },
        SEND_DATA: [
          { guard: 'isPaced', target: 'PacedWaiting', actions: 'queuePendingEvent' },
          { target: 'Sending', actions: 'beginDataSend' },
        ],
        FLUSH_WAKE: [
          { guard: 'canFlushNow', target: 'Sending', actions: 'beginFlushSend' },
          { target: 'PacedWaiting' },
        ],
      },
    },
  },
})

export const parseMarketChangedAck = (body: string): MarketChangedAck | undefined => {
  const trimmed = body.trim()
  if (trimmed === '' || trimmed === 'null') return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return undefined
  }
  const decoded = decodeMarketChangedAck(parsed)
  return Result.isSuccess(decoded) ? decoded.success : undefined
}

export const marketHintPacingDelayMs = (ack: MarketChangedAck | undefined, nowMs: number): number => {
  if (ack === undefined || ack.wake === 'forwarded') return 0
  if (ack.wake === 'suppressed') return marketHintSuppressedPaceMs
  const eligibleAtMs = parseUtcMillis(ack.marketEligibleAt)
  if (eligibleAtMs === undefined) return 0
  const remainingMs = eligibleAtMs - nowMs
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return 0
  return Math.min(marketHintDeferredMaxPaceMs, remainingMs)
}

const marketHintFailure = (failure: KafkaMarketFailure) =>
  failure.retryable === false ? 'Permanent' : failure.httpStatus === 412 ? 'SourceMismatch' : 'Retryable'

const sendMarketChange = (
  ingressOrigin: string,
  config: Pick<ExecutionControllerConfig, 'controllerKey' | 'operationTimeoutMs' | 'sourceRevision' | 'servicePrefix'>,
  event: MarketChangedWakeup,
  activationToken: Redacted.Redacted<string>,
  traceHeaders: () => TraceContextHeaders = () => ({}),
): Effect.Effect<MarketChangedAck | undefined, KafkaMarketFailure> => {
  if (event.sourceRevision !== config.sourceRevision)
    return Effect.fail(
      new KafkaMarketFailure({
        operation: 'read',
        message: 'market change differs from its local worker source',
        retryable: false,
      }),
    )
  const body = JSON.stringify(event)
  return Effect.tryPromise({
    try: async (signal): Promise<MarketChangedAck | undefined> => {
      const propagated = traceHeaders()
      const response = await fetch(
        `${ingressOrigin}/${executionServiceName('controller', config.servicePrefix)}/${encodeURIComponent(config.controllerKey)}/marketChanged`,
        {
          method: 'POST',
          // Deduplicate live waiters. Public completions expire immediately so registration is checked again.
          headers: {
            'content-type': 'application/json',
            'idempotency-key': `bayn-market-hint-${event.eventId}`,
            authorization: `Bearer ${Redacted.value(activationToken)}`,
            ...(propagated.traceparent === undefined ? {} : { traceparent: propagated.traceparent }),
            ...(propagated.tracestate === undefined ? {} : { tracestate: propagated.tracestate }),
          },
          body,
          signal: AbortSignal.any([signal, AbortSignal.timeout(config.operationTimeoutMs)]),
        },
      )
      let bodyConsumed = false
      try {
        if (!response.ok)
          throw new KafkaMarketFailure({
            operation: 'read',
            message: `market change registration returned HTTP ${response.status}`,
            httpStatus: response.status,
            ...(response.status >= 400 &&
            response.status < 500 &&
            response.status !== 404 &&
            response.status !== 408 &&
            response.status !== 412 &&
            response.status !== 429
              ? { retryable: false }
              : {}),
          })
        if (event.reason !== MarketChangeReason.Data) return undefined
        bodyConsumed = true
        return parseMarketChangedAck(await response.text())
      } finally {
        if (!bodyConsumed) await response.body?.cancel()
      }
    },
    catch: (cause) =>
      cause instanceof KafkaMarketFailure
        ? cause
        : new KafkaMarketFailure({ operation: 'read', message: 'durable market change registration failed', cause }),
  })
}

export const publishMarketChange = (
  ingressOrigin: string,
  config: Pick<ExecutionControllerConfig, 'controllerKey' | 'operationTimeoutMs' | 'sourceRevision' | 'servicePrefix'>,
  event: MarketChangedWakeup,
  activationToken: Redacted.Redacted<string>,
  traceHeaders: () => TraceContextHeaders = () => ({}),
): Effect.Effect<void, KafkaMarketFailure> =>
  sendMarketChange(ingressOrigin, config, event, activationToken, traceHeaders).pipe(Effect.asVoid)

/**
 * Pace deferred and suppressed Data hints outside the caller's acceptance timeout so
 * projection acknowledgements and control hints (Startup/Ready/Recovery) never stall.
 */
export const makeMarketChangePublisher = (
  ingressOrigin: string,
  config: Pick<ExecutionControllerConfig, 'controllerKey' | 'operationTimeoutMs' | 'sourceRevision' | 'servicePrefix'>,
  activationToken: Redacted.Redacted<string>,
  traceHeaders: () => TraceContextHeaders = () => ({}),
) =>
  Effect.gen(function* () {
    const flushTrigger = yield* Queue.dropping<void>(1)
    let pacer = initialTransition(marketHintPacerMachine)[0]
    let nextGeneration = 0
    let cancelSleep: Deferred.Deferred<void> | undefined
    const interruptSleep = () => {
      if (cancelSleep !== undefined) Deferred.doneUnsafe(cancelSleep, Exit.void)
    }
    const step = (event: MarketHintPacerEvent) => {
      pacer = getNextSnapshot(marketHintPacerMachine, pacer, event)
      return pacer
    }

    yield* Effect.forever(
      Queue.take(flushTrigger).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            while (pacer.matches('PacedWaiting') && pacer.context.pendingEvent !== undefined) {
              const nowMs = yield* Clock.currentTimeMillis
              const waitMs = Math.max(0, pacer.context.wakeAtMs - nowMs)
              if (waitMs > 0) {
                const signal = yield* Deferred.make<void>()
                cancelSleep = signal
                yield* Effect.raceFirst(Effect.sleep(Duration.millis(waitMs)), Deferred.await(signal)).pipe(
                  Effect.ensuring(
                    Effect.sync(() => {
                      if (cancelSleep === signal) cancelSleep = undefined
                    }),
                  ),
                )
                // Re-check loop condition after an early wakeup (e.g., Recovery or updated deadline).
                continue
              }
              const pending = pacer.context.pendingEvent
              if (pending === undefined) return
              const flushGen = ++nextGeneration
              const started = step({ type: 'FLUSH_WAKE', generation: flushGen, nowMs })
              if (!started.matches('Sending') || started.context.generation !== flushGen) continue
              const result = yield* Effect.result(
                sendMarketChange(ingressOrigin, config, pending, activationToken, traceHeaders),
              )
              const doneNowMs = yield* Clock.currentTimeMillis
              if (Result.isFailure(result)) {
                step({
                  type: 'DATA_FAILED',
                  generation: flushGen,
                  event: pending,
                  failure: marketHintFailure(result.failure),
                  nowMs: doneNowMs,
                })
                continue
              }
              const paceDelayMs = marketHintPacingDelayMs(result.success, doneNowMs)
              step({
                type: 'DATA_ACK',
                generation: flushGen,
                event: pending,
                ackWake: result.success?.wake,
                paceDelayMs,
                nowMs: doneNowMs,
              })
            }
          }),
        ),
      ),
    ).pipe(Effect.forkScoped)

    return (event: MarketChangedWakeup): Effect.Effect<void, KafkaMarketFailure> => {
      if (event.reason !== MarketChangeReason.Data) {
        return Effect.gen(function* () {
          const sendGeneration = ++nextGeneration
          step({ type: 'SEND_CONTROL', generation: sendGeneration })
          interruptSleep()
          const result = yield* Effect.result(
            sendMarketChange(ingressOrigin, config, event, activationToken, traceHeaders),
          )
          if (Result.isFailure(result)) {
            step({ type: 'CONTROL_FAILED', generation: sendGeneration })
            return yield* result.failure
          }
          step({ type: 'CONTROL_SUCCEEDED', generation: sendGeneration })
          interruptSleep()
        })
      }
      return Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis
        if (pacer.matches('PacedWaiting') && nowMs < pacer.context.wakeAtMs) {
          // Retain the latest Data hint during both deferred and suppressed pacing so clearing the
          // controller gate mid-window cannot silently lose it.
          step({ type: 'SEND_DATA', generation: pacer.context.generation, event, nowMs })
          Queue.offerUnsafe(flushTrigger, undefined)
          return
        }
        const sendGeneration = ++nextGeneration
        step({ type: 'SEND_DATA', generation: sendGeneration, event, nowMs })
        interruptSleep()
        const result = yield* Effect.result(
          sendMarketChange(ingressOrigin, config, event, activationToken, traceHeaders),
        )
        const doneNowMs = yield* Clock.currentTimeMillis
        if (Result.isFailure(result)) {
          const afterFailure = step({
            type: 'DATA_FAILED',
            generation: sendGeneration,
            event,
            failure: marketHintFailure(result.failure),
            nowMs: doneNowMs,
          })
          if (
            afterFailure.context.generation === sendGeneration &&
            afterFailure.matches('PacedWaiting') &&
            afterFailure.context.pendingEvent !== undefined
          ) {
            Queue.offerUnsafe(flushTrigger, undefined)
            interruptSleep()
          }
          return yield* result.failure
        }
        const paceDelayMs = marketHintPacingDelayMs(result.success, doneNowMs)
        const afterAck = step({
          type: 'DATA_ACK',
          generation: sendGeneration,
          event,
          ackWake: result.success?.wake,
          paceDelayMs,
          nowMs: doneNowMs,
        })
        if (afterAck.context.generation !== sendGeneration) return
        if (afterAck.matches('PacedWaiting') && afterAck.context.pendingEvent !== undefined) {
          Queue.offerUnsafe(flushTrigger, undefined)
          interruptSleep()
        } else if (afterAck.matches('Idle')) {
          interruptSleep()
        }
      })
    }
  })

export type NativeStartupReadinessState =
  | { readonly ready: true; readonly shuttingDown: false }
  | { readonly ready: false; readonly shuttingDown: boolean }

export interface NativeStartupReadinessGate {
  readonly check: () => Promise<NativeStartupReadinessState>
  readonly markShuttingDown: () => void
  readonly isShuttingDown: () => boolean
}

export const makeNativeStartupReadinessGate = (
  readMarketReadiness: () => Promise<boolean>,
): NativeStartupReadinessGate => {
  let historyWarmed = false
  let shuttingDown = false
  return {
    check: () => {
      if (shuttingDown) return Promise.resolve({ ready: false, shuttingDown: true })
      // Subsequent source recovery must not remove broker observations or liquidation from this endpoint.
      if (historyWarmed) return Promise.resolve({ ready: true, shuttingDown: false })
      return Promise.resolve()
        .then(readMarketReadiness)
        .then(
          (ready): NativeStartupReadinessState => {
            if (shuttingDown) return { ready: false, shuttingDown: true }
            historyWarmed ||= ready
            return historyWarmed ? { ready: true, shuttingDown: false } : { ready: false, shuttingDown: false }
          },
          (): NativeStartupReadinessState => ({ ready: false, shuttingDown }),
        )
    },
    markShuttingDown: () => {
      shuttingDown = true
    },
    isShuttingDown: () => shuttingDown,
  }
}

export const withNativeStartupReadiness = (
  handler: (request: Http2ServerRequest, response: Http2ServerResponse) => void,
  readMarketReadiness: () => Promise<boolean>,
  gate: NativeStartupReadinessGate = makeNativeStartupReadinessGate(readMarketReadiness),
) => {
  return (request: Http2ServerRequest, response: Http2ServerResponse): void => {
    if (request.method !== 'GET' || request.url !== '/startup-ready') return handler(request, response)
    const respond = (status: number): void => {
      if (!response.destroyed && !response.writableEnded) response.writeHead(status).end()
    }
    void gate.check().then(
      (state) => respond(state.ready ? 200 : 503),
      () => respond(503),
    )
  }
}

const probeJsonHeaders = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
} as const

export const createStartupReadinessProbeHandler = (gate: NativeStartupReadinessGate) => {
  return (request: IncomingMessage, response: ServerResponse): void => {
    request.resume()
    const respondJson = (
      status: number,
      payload: Readonly<Record<string, boolean | string>>,
      extraHeaders?: Readonly<Record<string, string>>,
    ): void => {
      if (response.destroyed || response.writableEnded) return
      response.writeHead(
        status,
        extraHeaders === undefined ? probeJsonHeaders : { ...probeJsonHeaders, ...extraHeaders },
      )
      response.end(JSON.stringify(payload))
    }
    const pathname = request.url?.split('?', 1)[0] ?? ''
    if (pathname !== '/startup-ready' && pathname !== '/livez') {
      respondJson(404, { error: 'not_found' })
      return
    }
    if (request.method !== 'GET') {
      respondJson(405, { error: 'method_not_allowed' }, { allow: 'GET' })
      return
    }
    if (pathname === '/livez') {
      const shuttingDown = gate.isShuttingDown()
      respondJson(shuttingDown ? 503 : 200, shuttingDown ? { live: false, shuttingDown: true } : { live: true })
      return
    }
    void gate.check().then(
      (state) =>
        respondJson(
          state.ready ? 200 : 503,
          state.shuttingDown ? { ready: false, shuttingDown: true } : { ready: state.ready },
        ),
      () => respondJson(503, { ready: false }),
    )
  }
}

export const createStartupReadinessProbeServer = (gate: NativeStartupReadinessGate) => {
  const server = createHttp1Server(createStartupReadinessProbeHandler(gate))
  server.keepAliveTimeout = 5_000
  server.headersTimeout = 2_000
  server.requestTimeout = 5_000
  return server
}

export const makeRestateExecutionEndpointHandler = (
  config: ExecutionControllerConfig,
  runtime: NativeExecutionRuntime,
  activationAuthorizationHash: string,
  identityKeys: readonly string[],
  inferenceRuntime: EntryInferenceRuntime,
  brokerObservations: {
    readonly runtime: BrokerObservationRuntime
    readonly activityRuntime: BrokerActivityRuntime
    readonly maxAgeMs: number
    readonly freshnessLeadMs: number
  },
  hooks: readonly restate.HooksProvider[] = [],
  exitAdviceInferenceRuntime: ExitAdviceInferenceRuntime = {
    executeExitAdvice: async () => null,
  },
) => {
  const observations = makeBaynBrokerObservations(
    { ...config, maxAgeMs: brokerObservations.maxAgeMs, freshnessLeadMs: brokerObservations.freshnessLeadMs },
    brokerObservations.runtime,
    hooks,
  )
  const projector = makeBaynBrokerSourceProjector(
    { ...config, maxAgeMs: brokerObservations.maxAgeMs, freshnessLeadMs: brokerObservations.freshnessLeadMs },
    brokerObservations.runtime,
    hooks,
  )
  const activities = makeBaynBrokerActivities(
    { ...config, maxAgeMs: brokerObservations.maxAgeMs, freshnessLeadMs: brokerObservations.freshnessLeadMs },
    brokerObservations.activityRuntime,
    hooks,
  )
  const controller = makeBaynExecutionController({ ...config, activationAuthorizationHash }, runtime, hooks)
  const inference = makeBaynEntryInference(config, inferenceRuntime, hooks)
  const exitAdviceInference = makeBaynExitAdviceInference(config, exitAdviceInferenceRuntime, hooks)
  return restate.createEndpointHandler({
    services: [controller, observations, projector, activities, inference, exitAdviceInference],
    identityKeys: [...identityKeys],
    logger: createRestateLoggerTransport('bayn-execution-controller'),
  })
}

export const restateExecutionServerProgram = Effect.gen(function* () {
  const [{ activationToken, port, probePort, requestIdentityKeys, ingressOrigin, servicePrefix }, plan] =
    yield* Effect.all([restateExecutionServerConfig, loadApplicationPlan])
  if (probePort === port) {
    return yield* new RestateExecutionServerError({
      message: 'native Restate HTTP/1.1 probe port must differ from Restate HTTP/2 port',
    })
  }
  const activationAuthorizationHash = yield* Effect.fromResult(
    executionActivationAuthorizationHash(Redacted.value(activationToken)),
  ).pipe(
    Effect.mapError(
      (cause) =>
        new RestateExecutionServerError({
          message: 'native Restate activation token is invalid',
          cause,
        }),
    ),
  )
  const identityKeys = yield* Effect.fromResult(decodeRestateRequestIdentityKeys(requestIdentityKeys)).pipe(
    Effect.mapError(
      (cause) =>
        new RestateExecutionServerError({
          message: 'native Restate request identity keys are invalid',
          cause,
        }),
    ),
  )
  const sharedPools = yield* acquireSharedExecutionPostgresPools(plan.config)
  const {
    config: binding,
    runtime,
    inferenceRuntime,
    exitAdviceInferenceRuntime,
    readMarketReadiness,
    startMarketWakeups,
  } = yield* acquireNativeExecutionRuntime(plan, servicePrefix === '')
  const config = { ...binding, servicePrefix }
  yield* startInferenceExpenseProjection(plan.config, sharedPools)
  const brokerObservations = yield* acquireBrokerObservationRuntime(plan, sharedPools)
  const telemetry = yield* acquireRestateTelemetry({
    ...(yield* telemetryRuntimeConfig('bayn-execution-controller')),
    serviceVersion: config.sourceRevision,
  })
  const startupReadiness = makeNativeStartupReadinessGate(readMarketReadiness)
  const server = createServer(
    withNativeStartupReadiness(
      makeRestateExecutionEndpointHandler(
        config,
        runtime,
        activationAuthorizationHash,
        identityKeys,
        inferenceRuntime,
        brokerObservations,
        telemetry.hooks,
        exitAdviceInferenceRuntime,
      ),
      readMarketReadiness,
      startupReadiness,
    ),
  )
  yield* acquireRestateHttp2Server(server, port)
  const probeServer = createStartupReadinessProbeServer(startupReadiness)
  yield* acquireStartupReadinessHttpServer(probeServer, probePort, {
    host: '0.0.0.0',
    onShutdown: startupReadiness.markShuttingDown,
  })
  const publishMarketEvent = yield* makeMarketChangePublisher(
    ingressOrigin,
    config,
    activationToken,
    telemetry.traceHeaders,
  )
  yield* startMarketWakeups(publishMarketEvent)
  // Flip readiness to 503 at the very start of scope teardown before wakeups or listeners drain.
  yield* Effect.addFinalizer(() => Effect.sync(() => startupReadiness.markShuttingDown()))
  yield* Effect.logInfo('Bayn native Restate execution endpoint is listening').pipe(
    Effect.annotateLogs({
      controllerKey: config.controllerKey,
      planHash: config.planHash,
      port,
      probePort,
      sourceRevision: config.sourceRevision,
    }),
  )
  return yield* Effect.never
}).pipe(Effect.scoped)

if (import.meta.main) {
  initializeErrorTracking('bayn-execution-controller')
  NodeRuntime.runMain(
    Layer.effectDiscard(
      restateExecutionServerProgram.pipe(Effect.annotateLogs({ service: 'bayn-execution-controller' })),
    ).pipe(
      Layer.provide(ValkeyCacheLive),
      Layer.provide(NodeServices.layer),
      Layer.provide(
        Layer.mergeAll(
          makeConfiguredTelemetryRuntimeLayer('bayn-execution-controller'),
          makeConfiguredMetricsRuntimeLayer('bayn-execution-controller'),
        ),
      ),
      Layer.launch,
      reportTerminalFailure('bayn-execution-controller'),
    ),
  )
}
