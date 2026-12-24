import { createServer } from 'node:http2'

import { NodeFileSystem, NodeRuntime } from '@effect/platform-node'
import * as restate from '@restatedev/restate-sdk'
import { Config, Data, Effect, FileSystem, Layer, Logger, Result, Schema, Scope } from 'effect'
import { type HttpClient } from 'effect/http'

import { embeddedBuildMetadata } from '@/src/build'
import { envProxyHttpClientLayer } from '@/src/env-proxy-fetch'
import { initializeErrorTracking, reportTerminalFailure } from '@/src/error-tracking'
import { acquireRestateHttp2Server } from '@/src/restate/restate-http2-server'
import { decodeRestateRequestIdentityKeys } from '@/src/restate/restate-identity'
import { InternalHttpOriginSchema } from '@/src/restate/restate-invocation-client'
import { acquireRestateTelemetry, currentOpenTelemetryParentSpan } from '@/src/restate/restate-telemetry'
import { GitSourceRevisionSchema, NonNegativeIntegerSchema, UtcSourceTimestampSchema } from '@/src/schemas'
import { makeConfiguredTelemetryRuntimeLayer, telemetryRuntimeConfig } from '@/src/telemetry'
import {
  baynDailySleevesName,
  makeBaynDailySleeves,
  type DailySleevesRuntime,
  type ScorecardRecord,
} from '@/tools/multi-account-daily-sleeves/restate-daily-sleeves'
import {
  openingHistory,
  shadowBars,
  shadowCloses,
  shadowCalendar,
  v4ShadowDailyOhlc,
  v4ShadowNoiseHistory,
  v4ShadowOneMinBars,
  v4ShadowShortableAssets,
} from './intraday-shadow/market'
import {
  shadowAuditQuotes,
  shadowIndications,
  shadowQuotes,
  v4ShadowAuditQuotes,
  v4ShadowIndications,
  v4ShadowQuotes,
} from './intraday-shadow/quotes'
import { makeIntradayShadow } from './intraday-shadow/runtime'
import { makeV4Shadow } from './v4-shadow'
import { dailyScorecard } from './paper-results'

export class DailySleevesServerError extends Data.TaggedError('DailySleevesServerError')<{
  readonly message: string
  readonly cause?: unknown
}> {}

export const dailySleevesServerConfig = Config.all({
  port: Config.Port('PORT').pipe(Config.withDefault(9080)),
  sourceRevision:
    embeddedBuildMetadata === undefined
      ? Config.schema(GitSourceRevisionSchema, 'BAYN_CODE_REVISION')
      : Config.succeed(embeddedBuildMetadata.sourceRevision),
  identityKeys: Config.NonEmptyString('RESTATE_REQUEST_IDENTITY_KEYS'),
  ingressOrigin: Config.schema(InternalHttpOriginSchema, 'RESTATE_INGRESS_ORIGIN').pipe(
    Config.withDefault('http://restate.restate.svc.cluster.local:8080'),
  ),
})

const runnerLayer = Layer.mergeAll(NodeFileSystem.layer, envProxyHttpClientLayer, Logger.layer([Logger.consoleJson]))

const formatError = (cause: unknown): string => {
  if (cause instanceof Error) return cause.message
  if (cause !== null && typeof cause === 'object' && 'message' in cause) {
    const message = (cause as { readonly message?: unknown }).message
    if (typeof message === 'string') return message
  }
  return String(cause)
}

export const runWithLayer = <A, E>(
  effect: Effect.Effect<A, E, FileSystem.FileSystem | HttpClient.HttpClient | Scope.Scope>,
  signal: AbortSignal,
): Promise<A> => {
  const parent = currentOpenTelemetryParentSpan()
  const provided = effect.pipe(
    Effect.scoped,
    // @effect-diagnostics-next-line strictEffectProvide:off -- Restate step owns isolated runner resources
    Effect.provide(runnerLayer),
  )
  return Effect.runPromise(parent === undefined ? provided : provided.pipe(Effect.withParentSpan(parent)), { signal })
}

const liveScorecardTimeoutMs = 180_000

const makeLiveDailySleevesRuntime = (sourceRevision: string): DailySleevesRuntime => ({
  sourceRevision,
  readOpeningHistory: (date, signal) =>
    runWithLayer(openingHistory(date), AbortSignal.any([signal, AbortSignal.timeout(20_000)])),
  runScorecard: async (receipts, signal): Promise<ScorecardRecord> => {
    const ranAt = new Date().toISOString()
    try {
      return {
        ok: true,
        ranAt,
        ...(await runWithLayer(dailyScorecard(receipts), AbortSignal.any([signal, AbortSignal.timeout(liveScorecardTimeoutMs)]))),
      }
    } catch (cause) {
      return { ok: false, ranAt, error: formatError(cause) }
    }
  },
})

const scheduleBootstrapAttempts = 24
const scheduleBootstrapInterval = '5 seconds'
const decodeScheduleBootstrapAcknowledgement = Schema.decodeUnknownResult(
  Schema.fromJsonString(
    Schema.Struct({
      sourceRevision: GitSourceRevisionSchema,
      scheduledFor: UtcSourceTimestampSchema,
      delayMs: NonNegativeIntegerSchema,
      alreadyArmed: Schema.Boolean,
    }),
  ),
)

export const bootstrapSchedule = (
  ingressOrigin: string,
  sourceRevision: string,
  request: (url: string, init: RequestInit) => Promise<Response> = fetch,
) =>
  Effect.gen(function* () {
    const url = `${ingressOrigin}/${baynDailySleevesName}/daily/ensureScheduled`
    for (let attempt = 1; attempt <= scheduleBootstrapAttempts; attempt++) {
      const outcome = yield* Effect.tryPromise({
        try: async (signal) => {
          const response = await request(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
            signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
          })
          const text = await response.text()
          return { ok: response.ok, status: response.status, text }
        },
        catch: (cause) => new DailySleevesServerError({ message: formatError(cause), cause }),
      }).pipe(Effect.result)
      // A rollout can route an early HTTP 200 to the previous deployment before registration switches over.
      const acknowledgement =
        Result.isSuccess(outcome) && outcome.success.ok
          ? decodeScheduleBootstrapAcknowledgement(outcome.success.text)
          : null
      if (
        acknowledgement !== null &&
        Result.isSuccess(acknowledgement) &&
        acknowledgement.success.sourceRevision === sourceRevision
      ) {
        yield* Effect.logInfo('BaynDailySleeves recurring schedule armed via Restate', {
          attempt,
          ...acknowledgement.success,
        })
        return
      }
      const detail = Result.isFailure(outcome)
        ? outcome.failure.message
        : outcome.success.ok
          ? `HTTP ${outcome.success.status}: expected schedule acknowledgement from ${sourceRevision}`
          : `HTTP ${outcome.success.status}: ${outcome.success.text.slice(0, 200)}`
      if (attempt === scheduleBootstrapAttempts) {
        return yield* new DailySleevesServerError({
          message: `BaynDailySleeves schedule could not be armed after ${attempt} attempts: ${detail}`,
        })
      }
      yield* Effect.logWarning('Waiting for Restate registration before arming BaynDailySleeves schedule', {
        attempt,
        maxAttempts: scheduleBootstrapAttempts,
        detail,
      })
      yield* Effect.sleep(scheduleBootstrapInterval)
    }
  })

export const scheduleBootstrapRetryDelay = '30 seconds'

/**
 * Keeps trying to arm the recurring schedule without tearing down the HTTP/2 Restate server
 * when an exclusive invocation on `BaynDailySleeves/daily` temporarily blocks `ensureScheduled`.
 */
export const superviseScheduleBootstrap = (
  ingressOrigin: string,
  sourceRevision: string,
  request: (url: string, init: RequestInit) => Promise<Response> = fetch,
) =>
  Effect.gen(function* () {
    for (let wave = 1; ; wave++) {
      const outcome = yield* bootstrapSchedule(ingressOrigin, sourceRevision, request).pipe(Effect.result)
      if (Result.isSuccess(outcome)) return
      yield* Effect.logError('BaynDailySleeves schedule bootstrap wave failed; keeping endpoint alive and retrying', {
        wave,
        retryDelay: scheduleBootstrapRetryDelay,
        detail: outcome.failure.message,
      })
      yield* Effect.sleep(scheduleBootstrapRetryDelay)
    }
  })

export const dailySleevesServerProgram = Effect.gen(function* () {
  const config = yield* dailySleevesServerConfig
  if (embeddedBuildMetadata !== undefined && embeddedBuildMetadata.sourceRevision !== config.sourceRevision) {
    return yield* new DailySleevesServerError({
      message: 'Daily sleeves server source revision differs from its immutable image',
    })
  }
  const identityKeys = yield* Effect.fromResult(decodeRestateRequestIdentityKeys(config.identityKeys))
  const telemetryConfig = yield* telemetryRuntimeConfig('bayn-daily-sleeves')
  const telemetry = yield* acquireRestateTelemetry({
    ...telemetryConfig,
    serviceVersion: config.sourceRevision,
  })
  const runtime = makeLiveDailySleevesRuntime(config.sourceRevision)
  const dailySleeves = makeBaynDailySleeves(runtime, telemetry.hooks)
  const readBudget = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(12_000)])
  const shadow = makeIntradayShadow(
    {
      revision: config.sourceRevision,
      calendar: (start, end, signal) => runWithLayer(shadowCalendar(start, end), readBudget(signal)),
      closes: (start, end, signal) => runWithLayer(shadowCloses(start, end), readBudget(signal)),
      bars: (day, after, through, signal) => {
        const read = shadowBars(day, after, through)
        // Historical warmup can request two panels per day. Keep it below the shared read limit.
        return runWithLayer(through === day.minutes - 1 ? read.pipe(Effect.delay(750)) : read, readBudget(signal))
      },
      audit: (symbols, after, through, signal) =>
        runWithLayer(shadowAuditQuotes(symbols, after, through), readBudget(signal)),
      indications: (names, signal) => runWithLayer(shadowIndications(names), readBudget(signal)),
      quotes: (symbols, after, through, signal, use) =>
        runWithLayer(shadowQuotes(symbols, after, through, use), readBudget(signal)),
    },
    telemetry.hooks,
  )
  const v4Shadow = makeV4Shadow(
    {
      revision: config.sourceRevision,
      calendar: (start, end, signal) => runWithLayer(shadowCalendar(start, end), readBudget(signal)),
      dailyOhlc: (symbols, start, end, signal) =>
        runWithLayer(v4ShadowDailyOhlc(symbols, start, end), readBudget(signal)),
      noiseHistory: (priorSessions, signal) => runWithLayer(v4ShadowNoiseHistory(priorSessions), readBudget(signal)),
      bars: (day, symbols, after, through, signal) =>
        runWithLayer(v4ShadowOneMinBars(day, symbols, after, through), readBudget(signal)),
      shortableAssets: (symbols, signal) => runWithLayer(v4ShadowShortableAssets(symbols), readBudget(signal)),
      indications: (names, signal) => runWithLayer(v4ShadowIndications(names), readBudget(signal)),
      quotes: (symbols, after, through, signal, use) =>
        runWithLayer(v4ShadowQuotes(symbols, after, through, use), readBudget(signal)),
      audit: (symbols, after, through, signal) =>
        runWithLayer(v4ShadowAuditQuotes(symbols, after, through), readBudget(signal)),
    },
    telemetry.hooks,
  )
  yield* acquireRestateHttp2Server(
    createServer(
      restate.createEndpointHandler({ services: [dailySleeves, shadow, v4Shadow], identityKeys: [...identityKeys] }),
    ),
    config.port,
  )
  yield* superviseScheduleBootstrap(config.ingressOrigin, config.sourceRevision).pipe(Effect.forkScoped)
  return yield* Effect.never
}).pipe(Effect.scoped)

if (import.meta.main) {
  initializeErrorTracking('bayn-daily-sleeves')
  NodeRuntime.runMain(
    Layer.effectDiscard(dailySleevesServerProgram).pipe(
      Layer.provide(makeConfiguredTelemetryRuntimeLayer('bayn-daily-sleeves')),
      Layer.launch,
      reportTerminalFailure('bayn-daily-sleeves'),
    ),
  )
}
