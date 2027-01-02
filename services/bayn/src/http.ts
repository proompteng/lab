import { createServer } from 'node:http'

import { NodeHttpServer } from '@effect/platform-node'
import { Clock, Effect, Metric, Ref, Scope } from 'effect'
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { PrometheusMetrics } from 'effect/observability'

import type { RuntimeBuildMetadata, RuntimeConfig } from './config/model'
import type { RuntimeProvenance } from './contracts'
import {
  fallbackResponseDecision,
  jsonDecision,
  readinessResponseDecision,
  runtimeHealthFreshnessLeaseMs,
  runtimeReadyWithFreshness,
  statusReadinessResponseDecision,
  textDecision,
  type HttpResponseDecision,
} from './http/health'
import { renderPrometheusMetrics } from './http/metrics'
import { statusFacts } from './http/status'
import type { RuntimeState } from './runtime-state'
import { OtlpMetricsExportActive, telemetryHeartbeat } from './telemetry'

export {
  fallbackResponseDecision,
  readinessResponseDecision,
  runtimeHealthFreshnessLeaseMs,
  runtimeHealthIsFresh,
  statusReadinessResponseDecision,
  type HttpResponseDecision,
  type RuntimeHealthFreshnessInput,
} from './http/health'
export { renderPrometheusMetrics } from './http/metrics'
export { executionSessionPreflightReady } from './http/session-readiness'
export { statusFacts } from './http/status'

const interpretResponseDecision = (
  decision: HttpResponseDecision,
): Effect.Effect<HttpServerResponse.HttpServerResponse> =>
  decision._tag === 'Json'
    ? HttpServerResponse.json(decision.body, {
        status: decision.status,
        headers: decision.headers,
      }).pipe(Effect.orDie)
    : Effect.succeed(
        HttpServerResponse.text(decision.body, {
          status: decision.status,
          contentType: decision.contentType,
          headers: decision.headers,
        }),
      )

type HttpConfig = Pick<
  RuntimeConfig,
  | 'cycleStallThresholdMs'
  | 'execution'
  | 'healthIntervalMs'
  | 'host'
  | 'operationTimeoutMs'
  | 'port'
  | 'reconciliationStaleThresholdMs'
  | 'unknownMutationThresholdMs'
>

export const HttpServerLive = (config: Pick<RuntimeConfig, 'host' | 'port'>) =>
  NodeHttpServer.layer(createServer, { host: config.host, port: config.port })

const registerHttpRoutes = (
  config: HttpConfig,
  state: Ref.Ref<RuntimeState>,
  provenance: RuntimeProvenance,
  provenanceVerification: RuntimeBuildMetadata['verification'],
  router: HttpRouter.HttpRouter,
  currentTimeMillis: Effect.Effect<number>,
): Effect.Effect<void> => {
  const freshnessLeaseMs = runtimeHealthFreshnessLeaseMs(config)
  const currentStateAndTime = Effect.all({ current: Ref.get(state), nowMs: currentTimeMillis })
  const ready = currentStateAndTime.pipe(
    Effect.map(({ current, nowMs }) => readinessResponseDecision(current, { nowMs, leaseMs: freshnessLeaseMs })),
    Effect.flatMap(interpretResponseDecision),
  )
  const statusReady = currentStateAndTime.pipe(
    Effect.map(({ current, nowMs }) => statusReadinessResponseDecision(current, { nowMs, leaseMs: freshnessLeaseMs })),
    Effect.flatMap(interpretResponseDecision),
  )
  const status = currentStateAndTime.pipe(
    Effect.map(({ current, nowMs }) =>
      jsonDecision(
        statusFacts(
          current,
          config.execution,
          provenance,
          provenanceVerification,
          runtimeReadyWithFreshness(current, { nowMs, leaseMs: freshnessLeaseMs }),
        ),
      ),
    ),
    Effect.flatMap(interpretResponseDecision),
  )
  const metrics = currentStateAndTime.pipe(
    Effect.flatMap(({ current, nowMs }) =>
      Effect.gen(function* () {
        const rendered = renderPrometheusMetrics(
          current,
          config,
          provenance,
          provenanceVerification,
          runtimeReadyWithFreshness(current, { nowMs, leaseMs: freshnessLeaseMs }),
        )
        if (yield* OtlpMetricsExportActive) {
          return textDecision(rendered, 'text/plain; version=0.0.4; charset=utf-8', {
            'cache-control': 'no-store',
          })
        }
        yield* Metric.update(
          telemetryHeartbeat.pipe(
            Metric.withAttributes({
              namespace: 'bayn',
              service: 'bayn',
              source_revision: provenance.sourceRevision,
            }),
          ),
          nowMs / 1000,
        )
        const native = yield* PrometheusMetrics.format()
        return textDecision(rendered + native, 'text/plain; version=0.0.4; charset=utf-8', {
          'cache-control': 'no-store',
        })
      }),
    ),
    Effect.flatMap(interpretResponseDecision),
  )
  const fallback = (
    request: HttpServerRequest.HttpServerRequest,
  ): Effect.Effect<HttpServerResponse.HttpServerResponse> =>
    interpretResponseDecision(fallbackResponseDecision(request.method))
  return Effect.gen(function* () {
    yield* router.add('GET', '/livez', interpretResponseDecision(jsonDecision({ service: 'bayn', live: true })))
    yield* router.add('GET', '/readyz', ready)
    yield* router.add('GET', '/status-readyz', statusReady)
    yield* router.add('GET', '/metrics', metrics)
    yield* router.add('GET', '/v1/status', status)
    yield* router.add('*', '*', fallback)
  })
}

export const serveHttp = (
  config: HttpConfig,
  state: Ref.Ref<RuntimeState>,
  provenance: RuntimeProvenance,
  provenanceVerification: RuntimeBuildMetadata['verification'],
  currentTimeMillis: Effect.Effect<number> = Clock.currentTimeMillis,
): Effect.Effect<void, never, HttpServer.HttpServer | Scope.Scope> =>
  Effect.gen(function* () {
    const router = yield* HttpRouter.make
    yield* registerHttpRoutes(config, state, provenance, provenanceVerification, router, currentTimeMillis)
    // The router API erases the closed route error set to unknown; the total fallback makes any residue a defect.
    // @effect-diagnostics-next-line anyUnknownInErrorContext:off
    const handler = router.asHttpEffect().pipe(Effect.orDie)
    yield* HttpServer.serveEffect(handler)
  })
