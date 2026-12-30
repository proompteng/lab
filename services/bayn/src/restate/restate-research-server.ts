import { OtlpMetrics, OtlpSerialization } from 'effect/observability'
import {
  researchCostCoverageSamples,
  researchHeartbeat,
  researchUnpriced,
  researchUnpricedReason,
  researchReceiptsByCostStatus,
  researchLastUnpriced,
  researchPendingExpenses,
  researchExpenseLag,
  researchAmbiguous,
} from '../research-inference/telemetry'
import { createServer } from 'node:http2'

import { NodeHttpClient, NodeRuntime, NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import * as restate from '@restatedev/restate-sdk'
import { Clock, Config, Effect, Layer, Metric, Redacted, Schema } from 'effect'
import { HttpClient } from 'effect/http'

import { embeddedBuildMetadata } from '../build'
import { initializeErrorTracking, reportTerminalFailure } from '../error-tracking'
import { PostgresClientLive } from '../db/postgres-client'
import { makeJevRehearsalProbe } from '../jev-rehearsal'
import { GitSourceRevisionSchema } from '../schemas'
import { validateResearchApprovalKey } from '../research-inference/approval'
import { hashResearch, ResearchError, ResearchPolicySchema } from '../research-inference/contract'
import { makeResearchRunner } from '../research-inference/runner'
import { makeResearchStore } from '../research-inference/store'
import { decodeOtlpMetricsEndpoint, makeConfiguredTelemetryRuntimeLayer, telemetryRuntimeConfig } from '../telemetry'
import { acquireRestateHttp2Server } from './restate-http2-server'
import { decodeRestateRequestIdentityKeys } from './restate-identity'
import { bootstrapJevRehearsal, makeBaynJevRehearsal } from './restate-jev-rehearsal'
import { makeBaynResearchRun } from './restate-research-run'
import {
  acquireRestateTelemetry,
  createRestateLoggerTransport,
  currentOpenTelemetryParentSpan,
} from './restate-telemetry'

export const researchServerConfig = Config.all({
  port: Config.Port('PORT').pipe(Config.withDefault(9080)),
  sourceRevision:
    embeddedBuildMetadata === undefined
      ? Config.schema(GitSourceRevisionSchema, 'BAYN_CODE_REVISION')
      : Config.succeed(embeddedBuildMetadata.sourceRevision),
  identityKeys: Config.NonEmptyString('RESTATE_REQUEST_IDENTITY_KEYS'),
  rehearsalEnabled: Config.Boolean('BAYN_JEV_REHEARSAL_ENABLED').pipe(Config.withDefault(false)),
  ingressOrigin: Config.schema(
    Schema.Literal('http://restate.restate.svc.cluster.local:8080'),
    'RESTATE_INGRESS_ORIGIN',
  ),
  policies: Config.schema(
    Schema.fromJsonString(Schema.Array(ResearchPolicySchema).check(Schema.isMinLength(1), Schema.isMaxLength(2))),
    'BAYN_RESEARCH_INFERENCE_POLICIES',
  ),
  approvalKey: Config.Redacted('BAYN_RESEARCH_APPROVAL_KEY'),
  url: Config.Redacted('BAYN_POSTGRES_URL'),
  tls: Config.Boolean('BAYN_POSTGRES_TLS').pipe(Config.withDefault(true)),
  caPath: Config.String('BAYN_POSTGRES_CA_PATH').pipe(Config.withDefault('/var/run/secrets/bayn/postgres/ca.crt')),
})
export const researchModelEndpoint = 'http://flamingo.flamingo.svc.cluster.local/v1/chat/completions'

export const formatResearchTerminalError = (cause: unknown): restate.TerminalError => {
  if (cause instanceof restate.TerminalError) return cause
  const detail =
    cause instanceof Error
      ? cause.message.trim().length > 0
        ? `${cause.name}: ${cause.message}`
        : cause.name
      : String(cause)
  const boundedDetail = detail.slice(0, 240)
  const error = new restate.TerminalError(
    `Research attempt failed before a durable receipt; retained claims remain ambiguous (${boundedDetail})`,
    {
      errorCode: 500,
      metadata: {
        causeName: cause instanceof Error ? cause.name.slice(0, 80) : typeof cause,
        causeMessage: boundedDetail,
      },
    },
  )
  error.cause = cause
  return error
}

export const configuredJevRehearsal = (sourceRevision: string) =>
  Effect.gen(function* () {
    if (!Schema.is(GitSourceRevisionSchema)(sourceRevision) || embeddedBuildMetadata?.sourceRevision !== sourceRevision)
      return yield* new ResearchError({ message: 'Jev rehearsal requires the immutable research deployment revision' })
    const proxy = yield* Config.schema(
      Schema.Literal('http://bayn-egress-proxy.bayn.svc.cluster.local:3128'),
      'BAYN_EGRESS_PROXY',
    )
    const key = yield* Config.Redacted('BAYN_JEV_API_KEY')
    if (Redacted.value(key).trim().length === 0)
      return yield* new ResearchError({ message: 'Jev rehearsal requires the existing provider identity' })
    return makeJevRehearsalProbe(key, proxy)
  })

export const researchMetricsEndpoint = (candidate: string | undefined) => {
  const endpoint = decodeOtlpMetricsEndpoint(candidate)
  if (endpoint._tag === 'Invalid') {
    return Effect.logWarning('Bayn research OTLP metrics are disabled because their endpoint is invalid').pipe(
      Effect.annotateLogs({ reason: endpoint.reason }),
      Effect.as(undefined),
    )
  }
  return Effect.succeed(
    endpoint._tag === 'Configured'
      ? endpoint.url
      : 'http://observability-mimir-gateway.observability.svc.cluster.local/otlp/v1/metrics',
  )
}

export const researchServerProgram = Effect.gen(function* () {
  const config = yield* researchServerConfig
  yield* Effect.fromResult(validateResearchApprovalKey(config.approvalKey))
  if (embeddedBuildMetadata !== undefined && embeddedBuildMetadata.sourceRevision !== config.sourceRevision)
    return yield* new ResearchError({ message: 'Research server source revision differs from its immutable image' })
  const identityKeys = yield* Effect.fromResult(decodeRestateRequestIdentityKeys(config.identityKeys))
  const probe = config.rehearsalEnabled ? yield* configuredJevRehearsal(config.sourceRevision) : null
  const telemetryConfig = yield* telemetryRuntimeConfig('bayn-research')
  const telemetry = yield* acquireRestateTelemetry({
    ...telemetryConfig,
    serviceVersion: config.sourceRevision,
  })
  const servingPolicyHashes = yield* Effect.forEach(config.policies, (policy) =>
    Effect.fromResult(hashResearch(policy)),
  )
  const serve = Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    yield* sql`SELECT run_id FROM research_inference_runs LIMIT 0`
    const store = makeResearchStore(sql)
    yield* Effect.gen(function* () {
      while (true) {
        yield* Metric.update(researchHeartbeat, (yield* Clock.currentTimeMillis) / 1000)
        yield* store.coverage.pipe(
          Effect.flatMap((row) => {
            const samples = researchCostCoverageSamples(row)
            return Effect.all([
              Metric.update(researchUnpriced, row.unpriced),
              Metric.update(researchLastUnpriced, row.lastUnpriced),
              ...samples.byReason.map(({ reason, value }) =>
                Metric.update(Metric.withAttributes(researchUnpricedReason, { reason }), value),
              ),
              ...samples.byContractStatus.map(({ contract, status, value }) =>
                Metric.update(Metric.withAttributes(researchReceiptsByCostStatus, { contract, status }), value),
              ),
              Metric.update(researchPendingExpenses, row.pending),
              Metric.update(researchExpenseLag, row.lag),
              Metric.update(researchAmbiguous, row.ambiguous),
            ])
          }),
          Effect.catch(() => Effect.logWarning('Bayn research expense coverage query unavailable')),
        )
        yield* Effect.sleep('30 seconds')
      }
    }).pipe(Effect.forkScoped)
    const runner = yield* makeResearchRunner(
      store,
      researchModelEndpoint,
      () => ({
        ...telemetry.traceHeaders(),
      }),
      config.sourceRevision,
    )
    const context = yield* Effect.context<HttpClient.HttpClient>()
    const workflow = makeBaynResearchRun(
      {
        run: (run, signal) => {
          const parent = currentOpenTelemetryParentSpan()
          const attempt = Effect.gen(function* () {
            if (!servingPolicyHashes.includes(yield* Effect.fromResult(hashResearch(run.policy))))
              return yield* new ResearchError({
                message: 'Research run differs from the frozen serving policy',
              })
            return yield* runner.run(run)
          })
          return Effect.runPromiseWith(context)(
            parent === undefined ? attempt : attempt.pipe(Effect.withParentSpan(parent)),
            { signal },
          ).catch((error: unknown) => {
            throw formatResearchTerminalError(error)
          })
        },
      },
      config.approvalKey,
      telemetry.hooks,
    )
    const rehearsal = makeBaynJevRehearsal(
      { sourceRevision: config.sourceRevision, ingressOrigin: config.ingressOrigin, probe },
      telemetry.hooks,
    )
    yield* acquireRestateHttp2Server(
      createServer(
        restate.createEndpointHandler({
          services: [workflow, rehearsal],
          identityKeys: [...identityKeys],
          logger: createRestateLoggerTransport('bayn-research'),
        }),
      ),
      config.port,
    )
    if (probe !== null)
      yield* bootstrapJevRehearsal(config.ingressOrigin, config.sourceRevision).pipe(Effect.forkScoped)
    return yield* Effect.never
  })
  const metricsUrl = yield* researchMetricsEndpoint(telemetryConfig.metricsEndpoint)
  return yield* serve.pipe(
    // @effect-diagnostics-next-line strictEffectProvide:off -- isolated server owns its HTTP and database resource scopes
    Effect.provide(
      Layer.mergeAll(
        metricsUrl === undefined
          ? Layer.empty
          : OtlpMetrics.layer({
              url: metricsUrl,
              resource: {
                serviceName: 'bayn-research',
                serviceVersion: config.sourceRevision,
                ...(telemetryConfig.instanceId === undefined
                  ? {}
                  : { attributes: { 'service.instance.id': telemetryConfig.instanceId } }),
              },
              exportInterval: '30 seconds',
              shutdownTimeout: '3 seconds',
            }).pipe(Layer.provide(Layer.mergeAll(NodeHttpClient.layerNodeHttp, OtlpSerialization.layerProtobuf))),
        NodeHttpClient.layerNodeHttp,
        NodeServices.layer,
        PostgresClientLive(
          { operationTimeoutMs: 10_000, postgres: { url: config.url, tls: config.tls, caPath: config.caPath } },
          { maxConnections: 2, applicationName: 'bayn-research' },
        ).pipe(Layer.provide(NodeServices.layer)),
      ),
    ),
  )
}).pipe(Effect.scoped)

if (import.meta.main) {
  initializeErrorTracking('bayn-research')
  NodeRuntime.runMain(
    Layer.effectDiscard(researchServerProgram).pipe(
      Layer.provide(makeConfiguredTelemetryRuntimeLayer('bayn-research')),
      Layer.launch,
      reportTerminalFailure('bayn-research'),
    ),
  )
}
