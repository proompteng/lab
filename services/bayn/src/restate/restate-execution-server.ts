import { executionServiceName, restateServicePrefixConfig } from './execution-service-names'
import { decodeRestateRequestIdentityKeys } from './restate-identity'
import { acquireBrokerObservationRuntime } from '../composition/broker-observation-runtime'
import { ValkeyCacheLive } from '../valkey-cache'
import {
  makeBaynBrokerObservations,
  makeBaynBrokerSourceProjector,
  type BrokerObservationRuntime,
} from './restate-broker-observations'
import { makeBaynBrokerActivities, type BrokerActivityRuntime } from './restate-broker-activities'
import { createServer, type Http2ServerRequest, type Http2ServerResponse } from 'node:http2'

import { NodeRuntime } from '@effect/platform-node'
import * as restate from '@restatedev/restate-sdk'
import { Clock, Config, Data, Deferred, Duration, Effect, Exit, Layer, Queue, Redacted, Result } from 'effect'

import { loadApplicationPlan } from '../application-plan'
import { acquireNativeExecutionRuntime } from '../composition/native-execution-runtime'
import { acquireRestateHttp2Server } from './restate-http2-server'
import {
  executionActivationAuthorizationHash,
  makeBaynExecutionController,
  type ExecutionControllerConfig,
  type NativeExecutionRuntime,
} from './restate-execution-controller'
import { acquireRestateTelemetry } from './restate-telemetry'
import {
  makeConfiguredMetricsRuntimeLayer,
  makeConfiguredTelemetryRuntimeLayer,
  telemetryRuntimeConfig,
} from '../telemetry'
import { startInferenceExpenseProjection } from '../inference-expense-runtime'
import { initializeErrorTracking, reportTerminalFailure } from '../error-tracking'
import { makeBaynEntryInference, type EntryInferenceRuntime } from './restate-entry-inference'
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
  requestIdentityKeys: Config.NonEmptyString('RESTATE_REQUEST_IDENTITY_KEYS'),
  servicePrefix: restateServicePrefixConfig,
  ingressOrigin: Config.schema(InternalHttpOriginSchema, 'RESTATE_INGRESS_ORIGIN').pipe(
    Config.withDefault('http://restate.restate.svc.cluster.local:8080'),
  ),
})

export const marketHintDeferredMaxPaceMs = 250
export const marketHintSuppressedPaceMs = 1_000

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
  const remainingMs = Date.parse(ack.marketEligibleAt) - nowMs
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return 0
  return Math.min(marketHintDeferredMaxPaceMs, remainingMs)
}

const sendMarketChange = (
  ingressOrigin: string,
  config: Pick<ExecutionControllerConfig, 'controllerKey' | 'operationTimeoutMs' | 'sourceRevision' | 'servicePrefix'>,
  event: MarketChangedWakeup,
  activationToken: Redacted.Redacted<string>,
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
      const response = await fetch(
        `${ingressOrigin}/${executionServiceName('controller', config.servicePrefix)}/${encodeURIComponent(config.controllerKey)}/marketChanged`,
        {
          method: 'POST',
          // Deduplicate live waiters. Public completions expire immediately so registration is checked again.
          headers: {
            'content-type': 'application/json',
            'idempotency-key': `bayn-market-hint-${event.eventId}`,
            authorization: `Bearer ${Redacted.value(activationToken)}`,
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
): Effect.Effect<void, KafkaMarketFailure> =>
  sendMarketChange(ingressOrigin, config, event, activationToken).pipe(Effect.asVoid)

/**
 * Pace deferred and suppressed Data hints outside the caller's acceptance timeout so
 * projection acknowledgements and control hints (Startup/Ready/Recovery) never stall.
 */
export const makeMarketChangePublisher = (
  ingressOrigin: string,
  config: Pick<ExecutionControllerConfig, 'controllerKey' | 'operationTimeoutMs' | 'sourceRevision' | 'servicePrefix'>,
  activationToken: Redacted.Redacted<string>,
) =>
  Effect.gen(function* () {
    const flushTrigger = yield* Queue.dropping<void>(1)
    let paceUntilMs = 0
    let deferredPending: MarketChangedWakeup | undefined
    let generation = 0
    let cancelSleep: Deferred.Deferred<void> | undefined
    const interruptSleep = () => {
      if (cancelSleep !== undefined) Deferred.doneUnsafe(cancelSleep, Exit.void)
    }

    yield* Effect.forever(
      Queue.take(flushTrigger).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            while (deferredPending !== undefined) {
              const waitMs = Math.max(0, paceUntilMs - (yield* Clock.currentTimeMillis))
              if (waitMs > 0) {
                const signal = yield* Deferred.make<void>()
                cancelSleep = signal
                yield* Effect.raceFirst(Effect.sleep(Duration.millis(waitMs)), Deferred.await(signal))
                if (cancelSleep === signal) cancelSleep = undefined
                // Re-check loop condition after an early wakeup (e.g., Recovery or updated deadline).
                continue
              }
              const pending = deferredPending
              if (pending === undefined) return
              deferredPending = undefined
              const flushGen = generation
              const result = yield* Effect.result(sendMarketChange(ingressOrigin, config, pending, activationToken))
              if (flushGen !== generation) continue
              if (Result.isFailure(result)) {
                if (result.failure.retryable !== false) {
                  deferredPending ??= pending
                  paceUntilMs = (yield* Clock.currentTimeMillis) + marketHintDeferredMaxPaceMs
                }
                continue
              }
              const nowMs = yield* Clock.currentTimeMillis
              const paceDelayMs = marketHintPacingDelayMs(result.success, nowMs)
              if (paceDelayMs > 0) {
                paceUntilMs = nowMs + paceDelayMs
                // Re-arm deferred hints across the wait boundary; for suppressed responses, only
                // recheck if a newer hint arrived while this request was in flight.
                if (result.success?.wake === 'deferred') deferredPending ??= pending
              } else {
                paceUntilMs = 0
              }
            }
          }),
        ),
      ),
    ).pipe(Effect.forkScoped)

    return (event: MarketChangedWakeup): Effect.Effect<void, KafkaMarketFailure> => {
      if (event.reason !== MarketChangeReason.Data) {
        return Effect.suspend(() => {
          generation += 1
          return sendMarketChange(ingressOrigin, config, event, activationToken)
        }).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              paceUntilMs = 0
              deferredPending = undefined
              interruptSleep()
            }),
          ),
          Effect.asVoid,
        )
      }
      return Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis
        if (nowMs < paceUntilMs) {
          // Retain the latest Data hint during both deferred and suppressed pacing so clearing the
          // controller gate mid-window cannot silently lose it.
          deferredPending = event
          Queue.offerUnsafe(flushTrigger, undefined)
          return
        }
        generation += 1
        deferredPending = undefined
        const ack = yield* sendMarketChange(ingressOrigin, config, event, activationToken)
        const ackNowMs = yield* Clock.currentTimeMillis
        const paceDelayMs = marketHintPacingDelayMs(ack, ackNowMs)
        if (paceDelayMs > 0) {
          paceUntilMs = ackNowMs + paceDelayMs
          if (ack?.wake === 'deferred') {
            deferredPending = event
            Queue.offerUnsafe(flushTrigger, undefined)
            interruptSleep()
          }
        } else {
          paceUntilMs = 0
          interruptSleep()
        }
      })
    }
  })

export const withNativeStartupReadiness = (
  handler: (request: Http2ServerRequest, response: Http2ServerResponse) => void,
  readMarketReadiness: () => Promise<boolean>,
) => {
  let historyWarmed = false
  return (request: Http2ServerRequest, response: Http2ServerResponse): void => {
    if (request.method !== 'GET' || request.url !== '/startup-ready') return handler(request, response)
    const respond = (status: number): void => {
      if (!response.destroyed && !response.writableEnded) response.writeHead(status).end()
    }
    // Subsequent source recovery must not remove broker observations or liquidation from this endpoint.
    if (historyWarmed) {
      respond(200)
      return
    }
    void Promise.resolve()
      .then(readMarketReadiness)
      .then(
        (ready) => {
          historyWarmed ||= ready
          respond(historyWarmed ? 200 : 503)
        },
        () => respond(503),
      )
  }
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
  return restate.createEndpointHandler({
    services: [controller, observations, projector, activities, inference],
    identityKeys: [...identityKeys],
  })
}

export const restateExecutionServerProgram = Effect.gen(function* () {
  const [{ activationToken, port, requestIdentityKeys, ingressOrigin, servicePrefix }, plan] = yield* Effect.all([
    restateExecutionServerConfig,
    loadApplicationPlan,
  ])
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
  const {
    config: binding,
    runtime,
    inferenceRuntime,
    readMarketReadiness,
    startMarketWakeups,
  } = yield* acquireNativeExecutionRuntime(plan, servicePrefix === '')
  const config = { ...binding, servicePrefix }
  yield* startInferenceExpenseProjection(plan.config)
  const brokerObservations = yield* acquireBrokerObservationRuntime(plan)
  const telemetry = yield* acquireRestateTelemetry({
    ...(yield* telemetryRuntimeConfig('bayn-execution-controller')),
    serviceVersion: config.sourceRevision,
  })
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
      ),
      readMarketReadiness,
    ),
  )
  yield* acquireRestateHttp2Server(server, port)
  const publishMarketEvent = yield* makeMarketChangePublisher(ingressOrigin, config, activationToken)
  yield* startMarketWakeups(publishMarketEvent)
  yield* Effect.logInfo('Bayn native Restate execution endpoint is listening').pipe(
    Effect.annotateLogs({
      controllerKey: config.controllerKey,
      planHash: config.planHash,
      port,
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
