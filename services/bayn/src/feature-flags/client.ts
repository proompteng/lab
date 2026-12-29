import { Clock, Data, Duration, Effect, Ref, Result, Schema, Semaphore } from 'effect'

import type { FeatureFlagsRuntimeConfig } from '../config/model'
import {
  BAYN_FEATURE_FLAG_CATALOG,
  baynFeatureFlagsFromEvaluations,
  defaultBaynFeatureFlags,
  featureFlagValueFromSnapshot,
  resolveBaynFeatureFlagsOverride,
  type BaynFeatureFlagKey,
  type BaynFeatureFlags,
} from './catalog'

export type FliptFetch = (input: string, init: RequestInit) => Promise<Response>

export type FliptEvaluationFallbackReason =
  | 'unset-url'
  | 'http-status'
  | 'timeout'
  | 'abort'
  | 'invalid-payload'
  | 'network-error'

export class FliptEvaluationError extends Data.TaggedError('FliptEvaluationError')<{
  readonly flagKey: BaynFeatureFlagKey
  readonly reason: FliptEvaluationFallbackReason
  readonly httpStatus?: number
  readonly message: string
}> {}

export interface FeatureFlagsClient {
  readonly evaluateBoolean: (flagKey: BaynFeatureFlagKey) => Effect.Effect<boolean>
  readonly snapshot: Effect.Effect<BaynFeatureFlags>
}

interface CachedFeatureFlagsSnapshot {
  readonly flags: BaynFeatureFlags
  readonly expiresAtMs: number
}

const FLIPT_EVALUATION_CONCURRENCY = BAYN_FEATURE_FLAG_CATALOG.length

// Flipt v2 returns additional metadata fields (requestId, requestDurationMillis, timestamp, segmentKeys, etc.).
const FliptBooleanResponseSchema = Schema.Struct({
  enabled: Schema.Boolean,
  flagKey: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
})

const decodeFliptBooleanResponse = Schema.decodeUnknownResult(FliptBooleanResponseSchema)

const defaultFliptFetch: FliptFetch = (input, init) => fetch(input, init)

const parseJsonText = (rawText: string): Result.Result<unknown, 'invalid-json'> =>
  Result.try({
    try: (): unknown => JSON.parse(rawText),
    catch: () => 'invalid-json' as const,
  })

const isAbortOrTimeoutCause = (cause: unknown): boolean => {
  if (typeof cause !== 'object' || cause === null || !('name' in cause)) return false
  return cause.name === 'AbortError' || cause.name === 'TimeoutError'
}

export const fliptBooleanEvaluateEndpoint = (baseUrl: string): string =>
  `${baseUrl.trim().replace(/\/+$/, '')}/evaluate/v1/boolean`

const logFallback = (
  config: Pick<FeatureFlagsRuntimeConfig, 'namespaceKey' | 'entityId'>,
  flagKey: BaynFeatureFlagKey,
  reason: FliptEvaluationFallbackReason,
  httpStatus?: number,
): Effect.Effect<void> =>
  Effect.logWarning('Bayn feature flag evaluation failed; failing closed to false').pipe(
    Effect.annotateLogs({
      event: 'bayn.feature-flags.evaluate-fallback',
      flagKey,
      reason,
      namespaceKey: config.namespaceKey,
      entityId: config.entityId,
      ...(httpStatus === undefined ? {} : { httpStatus }),
    }),
  )

const evaluateBooleanOnce = (
  endpoint: string,
  config: FeatureFlagsRuntimeConfig,
  flagKey: BaynFeatureFlagKey,
  transport: FliptFetch,
): Effect.Effect<boolean, FliptEvaluationError> => {
  const body = JSON.stringify({
    namespaceKey: config.namespaceKey,
    flagKey,
    entityId: config.entityId,
    context: {},
  })
  return Effect.tryPromise({
    try: async (signal): Promise<string> => {
      const response = await transport(endpoint, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
        },
        body,
        signal,
      })
      let bodyConsumed = false
      try {
        if (!response.ok) {
          throw new FliptEvaluationError({
            flagKey,
            reason: 'http-status',
            httpStatus: response.status,
            message: `Flipt boolean evaluation returned HTTP ${response.status.toString()}`,
          })
        }
        bodyConsumed = true
        return await response.text()
      } finally {
        if (!bodyConsumed) {
          await response.body?.cancel().catch(() => undefined)
        }
      }
    },
    catch: (cause) =>
      cause instanceof FliptEvaluationError
        ? cause
        : isAbortOrTimeoutCause(cause)
          ? new FliptEvaluationError({
              flagKey,
              reason: 'abort',
              message: 'Flipt boolean evaluation request was aborted',
            })
          : new FliptEvaluationError({
              flagKey,
              reason: 'network-error',
              message: 'Flipt boolean evaluation request failed',
            }),
  }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(config.timeoutMs),
      orElse: () =>
        Effect.fail(
          new FliptEvaluationError({
            flagKey,
            reason: 'timeout',
            message: `Flipt boolean evaluation timed out after ${config.timeoutMs.toString()}ms`,
          }),
        ),
    }),
    Effect.flatMap((rawText) => {
      const parsed = parseJsonText(rawText)
      if (Result.isFailure(parsed)) {
        return Effect.fail(
          new FliptEvaluationError({
            flagKey,
            reason: 'invalid-payload',
            message: 'Flipt boolean evaluation response was not valid JSON',
          }),
        )
      }
      const decoded = decodeFliptBooleanResponse(parsed.success)
      if (Result.isFailure(decoded)) {
        return Effect.fail(
          new FliptEvaluationError({
            flagKey,
            reason: 'invalid-payload',
            message: 'Flipt boolean evaluation response did not contain a boolean enabled field',
          }),
        )
      }
      if (decoded.success.flagKey !== undefined && decoded.success.flagKey !== flagKey) {
        return Effect.fail(
          new FliptEvaluationError({
            flagKey,
            reason: 'invalid-payload',
            message: 'Flipt boolean evaluation response flagKey did not match requested flag',
          }),
        )
      }
      return Effect.succeed(decoded.success.enabled)
    }),
  )
}

export const makeStaticBaynFeatureFlagsClient = (overrides?: Partial<BaynFeatureFlags>): FeatureFlagsClient => {
  const snapshot = resolveBaynFeatureFlagsOverride(overrides)
  return {
    evaluateBoolean: (flagKey) => Effect.succeed(featureFlagValueFromSnapshot(snapshot, flagKey)),
    snapshot: Effect.succeed(snapshot),
  }
}

export const makeBaynFeatureFlagsService = (
  config: FeatureFlagsRuntimeConfig,
  transport: FliptFetch = defaultFliptFetch,
): Effect.Effect<FeatureFlagsClient> => {
  if (!config.enabled) {
    return Effect.succeed(makeStaticBaynFeatureFlagsClient())
  }
  const trimmedUrl = config.url?.trim()
  const endpoint =
    trimmedUrl !== undefined && trimmedUrl.length > 0 ? fliptBooleanEvaluateEndpoint(trimmedUrl) : undefined

  type FlagEvaluationOutcome =
    | { readonly flagKey: BaynFeatureFlagKey; readonly ok: true; readonly enabled: boolean }
    | { readonly flagKey: BaynFeatureFlagKey; readonly ok: false }

  const evaluateRemoteBoolean = (flagKey: BaynFeatureFlagKey): Effect.Effect<FlagEvaluationOutcome> => {
    if (endpoint === undefined) {
      return logFallback(config, flagKey, 'unset-url').pipe(Effect.as({ flagKey, ok: false as const }))
    }
    return evaluateBooleanOnce(endpoint, config, flagKey, transport).pipe(
      Effect.map((enabled): FlagEvaluationOutcome => ({ flagKey, ok: true, enabled })),
      Effect.catchTag('FliptEvaluationError', (error) =>
        logFallback(config, error.flagKey, error.reason, error.httpStatus).pipe(
          Effect.as({ flagKey: error.flagKey, ok: false as const }),
        ),
      ),
    )
  }

  return Effect.gen(function* () {
    const cacheRef = yield* Ref.make<CachedFeatureFlagsSnapshot | undefined>(undefined)
    const refreshGate = yield* Semaphore.make(1)

    // Evaluate both keys concurrently without short-circuiting so all failing keys log warnings,
    // but fail the incomplete two-key snapshot closed to defaults if either read failed.
    const evaluateAll = Effect.forEach(BAYN_FEATURE_FLAG_CATALOG, (entry) => evaluateRemoteBoolean(entry.flagKey), {
      concurrency: FLIPT_EVALUATION_CONCURRENCY,
    }).pipe(
      Effect.map((outcomes) => {
        const values = new Map<BaynFeatureFlagKey, boolean>()
        for (const outcome of outcomes) {
          if (!outcome.ok) return defaultBaynFeatureFlags
          values.set(outcome.flagKey, outcome.enabled)
        }
        return baynFeatureFlagsFromEvaluations(values)
      }),
    )

    const snapshot: Effect.Effect<BaynFeatureFlags> = Effect.gen(function* () {
      if (config.cacheTtlMs <= 0) {
        return yield* evaluateAll
      }
      const nowMs = yield* Clock.currentTimeMillis
      const cached = yield* Ref.get(cacheRef)
      if (cached !== undefined && nowMs < cached.expiresAtMs) {
        return cached.flags
      }
      return yield* refreshGate.withPermit(
        Effect.gen(function* () {
          const checkNowMs = yield* Clock.currentTimeMillis
          const rechecked = yield* Ref.get(cacheRef)
          if (rechecked !== undefined && checkNowMs < rechecked.expiresAtMs) {
            return rechecked.flags
          }
          const flags = yield* evaluateAll
          const completedAtMs = yield* Clock.currentTimeMillis
          yield* Ref.set(cacheRef, {
            flags,
            expiresAtMs: completedAtMs + config.cacheTtlMs,
          })
          return flags
        }),
      )
    })

    const evaluateBoolean = (flagKey: BaynFeatureFlagKey): Effect.Effect<boolean> =>
      snapshot.pipe(Effect.map((flags) => featureFlagValueFromSnapshot(flags, flagKey)))

    return {
      evaluateBoolean,
      snapshot,
    } satisfies FeatureFlagsClient
  })
}
