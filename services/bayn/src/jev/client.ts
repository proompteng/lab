import { constants, zstdCompressSync } from 'node:zlib'
import { Cause, Clock, Context, Data, Effect, Layer, Redacted, Result, Schema, Stream } from 'effect'
import { HttpClient, HttpClientRequest } from 'effect/http'

import { canonicalHashV1Result } from '../hash'
import { utcInstantFromEpochMillis } from '../time'
import { withObservedStage } from '../telemetry'
import { projectJevProviderDiagnostics, type JevProviderDiagnostics } from './provider-diagnostics'
import {
  authenticateJevResponse,
  decodeJevResponse,
  jevEndpoint,
  prepareJevRequest,
  JevFailure,
  JevInferenceSchema,
  JevResponseSchema,
  jevModel,
  retainedJevModelV49,
} from './contract'

const minimumCompressionBytes = 1024
const compressionOptions = { params: { [constants.ZSTD_c_compressionLevel]: 1, [constants.ZSTD_c_windowLog]: 17 } }
const maximumFailureBodyBytes = 8192
const inferenceTraceHeaders = new Set([
  'retry-after',
  'x-ratelimit-limit',
  'x-ratelimit-remaining',
  'x-ratelimit-reset',
  'x-ratelimit-limit-requests',
  'x-ratelimit-remaining-requests',
  'x-ratelimit-reset-requests',
  'x-ratelimit-limit-tokens',
  'x-ratelimit-remaining-tokens',
  'x-ratelimit-reset-tokens',
])

export class JevError extends Data.TaggedError('JevError')<{
  readonly failure: JevFailure
  readonly message: string
  readonly requestHash?: string
  readonly responseHash?: string
  readonly status?: number
  readonly providerDiagnostics?: JevProviderDiagnostics
  readonly rejectedResponse?: Redacted.Redacted<unknown>
  readonly cause?: Redacted.Redacted<unknown>
}> {}

export type JevInference = typeof JevInferenceSchema.Type

export class JevClient extends Context.Service<
  JevClient,
  { readonly evaluate: (request: unknown, budgetMs: number) => Effect.Effect<JevInference, JevError> }
>()('@proompteng/bayn/JevClient') {}

const pinnedJevClient = (
  key: Redacted.Redacted<string>,
  timeoutMs: number,
  model: typeof jevModel | typeof retainedJevModelV49,
) =>
  Layer.effect(
    JevClient,
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient
      if (
        !Number.isSafeInteger(timeoutMs) ||
        timeoutMs <= 0 ||
        timeoutMs > 10_000 ||
        Redacted.value(key).length === 0
      ) {
        return yield* new JevError({
          failure: JevFailure.Request,
          message: 'Jev requires a key and a 1-10000ms timeout',
        })
      }
      const failedResponseUsageSchema = Schema.Struct({
        model: Schema.Literal(model),
        usage: JevResponseSchema.fields.usage,
      })
      const evaluate = (input: unknown, budgetMs: number): Effect.Effect<JevInference, JevError> =>
        Effect.gen(function* () {
          if (!Number.isSafeInteger(budgetMs) || budgetMs <= 0 || budgetMs > 10_000)
            return yield* new JevError({
              failure: JevFailure.Request,
              message: 'Jev requires a remaining deadline of 1-10000ms',
            })
          const remainingMs = Math.min(timeoutMs, budgetMs)
          const prepared = yield* Effect.fromResult(prepareJevRequest(input)).pipe(
            Effect.mapError(
              (cause) =>
                new JevError({ failure: JevFailure.Request, message: cause.message, cause: Redacted.make(cause) }),
            ),
          )
          const { requestHash } = prepared
          if (prepared.request.model !== model)
            return yield* new JevError({
              failure: JevFailure.Request,
              message: 'Jev request differs from the pinned client model',
              requestHash,
            })
          const started = yield* Clock.currentTimeMillis
          let failureHttpStatus: number | undefined
          let providerDiagnostics: JevProviderDiagnostics | undefined
          return yield* Effect.gen(function* () {
            const json = Buffer.from(prepared.body)
            const compressed =
              json.byteLength < minimumCompressionBytes
                ? undefined
                : yield* Effect.try({
                    try: () => zstdCompressSync(json, compressionOptions),
                    catch: (cause) =>
                      new JevError({
                        failure: JevFailure.Request,
                        message: 'Jev request compression failed',
                        requestHash,
                        cause: Redacted.make(cause),
                      }),
                  })
            const request = HttpClientRequest.post(jevEndpoint).pipe(
              HttpClientRequest.bearerToken(key),
              HttpClientRequest.bodyUint8Array(compressed ?? json, 'application/json'),
              HttpClientRequest.setHeaders({
                ...(compressed === undefined ? {} : { 'Content-Encoding': 'zstd' }),
                ...(prepared.request.assets === undefined ? {} : { 'TypeSafe-Danger-Zone-Images': 'true' }),
              }),
              HttpClientRequest.acceptJson,
            )
            const response = yield* http
              .execute(request)
              .pipe(
                Effect.provideService(
                  HttpClient.TracerHeaderFilter,
                  (name, phase) => phase === 'response' && inferenceTraceHeaders.has(name),
                ),
              )
            if (response.status !== 200) {
              failureHttpStatus = response.status
              providerDiagnostics = projectJevProviderDiagnostics(response.headers, undefined, Redacted.value(key))
              // Metering and diagnostic identifiers are independent projections. Neither retains raw error text.
              // The hash binds this exact projection, not the original error body. No missing usage is invented.
              const body = yield* response.stream.pipe(
                Stream.runFoldEffect(
                  () => new Uint8Array(0),
                  (body, chunk) => {
                    if (body.byteLength + chunk.byteLength > maximumFailureBodyBytes)
                      return Effect.fail(
                        new JevError({ failure: JevFailure.Status, message: 'Jev failure body exceeds its limit' }),
                      )
                    const next = new Uint8Array(body.byteLength + chunk.byteLength)
                    next.set(body)
                    next.set(chunk, body.byteLength)
                    return Effect.succeed(next)
                  },
                ),
                Effect.flatMap((body) =>
                  Effect.try({
                    try: (): unknown => JSON.parse(new TextDecoder().decode(body)),
                    catch: (cause) =>
                      new JevError({
                        failure: JevFailure.Status,
                        message: 'Jev failure body is not JSON',
                        cause: Redacted.make(cause),
                      }),
                  }),
                ),
                Effect.result,
              )
              if (Result.isSuccess(body))
                providerDiagnostics = projectJevProviderDiagnostics(response.headers, body.success, Redacted.value(key))
              const rejected = Result.flatMap(body, Schema.decodeUnknownResult(failedResponseUsageSchema))
              const responseHash = Result.isSuccess(rejected) ? canonicalHashV1Result(rejected.success) : undefined
              return yield* new JevError({
                failure: JevFailure.Status,
                message: 'Jev evaluation returned an unsuccessful status',
                requestHash,
                status: response.status,
                ...(providerDiagnostics === undefined ? {} : { providerDiagnostics }),
                ...(Result.isSuccess(rejected) && responseHash !== undefined && Result.isSuccess(responseHash)
                  ? { responseHash: responseHash.success, rejectedResponse: Redacted.make(rejected.success) }
                  : {}),
                ...(Result.isFailure(rejected) ? { cause: Redacted.make(rejected.failure) } : {}),
              })
            }
            const raw = yield* response.json
            const responseHashResult = canonicalHashV1Result(raw)
            const responseHash = Result.isSuccess(responseHashResult) ? responseHashResult.success : undefined
            const decoded = yield* Effect.fromResult(decodeJevResponse(prepared.request, raw)).pipe(
              Effect.tapError((cause) =>
                Effect.annotateCurrentSpan({
                  'jev.contract_error': cause.message,
                  ...(cause.question === undefined ? {} : { 'jev.contract_error_question': cause.question }),
                }),
              ),
              Effect.mapError(
                (cause) =>
                  new JevError({
                    failure: JevFailure.Response,
                    message: cause.message,
                    requestHash,
                    ...(responseHash === undefined ? {} : { responseHash }),
                    rejectedResponse: Redacted.make(raw),
                    cause: Redacted.make(cause),
                  }),
              ),
            )
            if (responseHash === undefined) {
              return yield* new JevError({
                failure: JevFailure.Response,
                message: 'Jev response cannot be canonically hashed',
                requestHash,
                rejectedResponse: Redacted.make(raw),
                cause: Redacted.make(responseHashResult),
              })
            }
            const completed = yield* Clock.currentTimeMillis
            if (completed < started || completed - started >= remainingMs) {
              return yield* new JevError({
                failure: JevFailure.Timeout,
                message: 'Jev response arrived outside its inference deadline',
                requestHash,
                responseHash,
                rejectedResponse: Redacted.make(raw),
              })
            }
            yield* Effect.annotateCurrentSpan({
              'jev.model': decoded.model,
              'jev.input_tokens': decoded.usage.input_tokens,
              'jev.output_tokens': decoded.usage.output_tokens,
              'jev.latency_ms': completed - started,
            })
            return {
              requestHash,
              responseHash,
              startedAt: utcInstantFromEpochMillis(started),
              completedAt: utcInstantFromEpochMillis(completed),
              response: authenticateJevResponse(requestHash, responseHash, decoded),
            }
          }).pipe(
            Effect.timeout(`${remainingMs} millis`),
            Effect.mapError((cause) =>
              cause instanceof JevError
                ? cause
                : new JevError({
                    failure: Cause.isTimeoutError(cause) ? JevFailure.Timeout : JevFailure.Transport,
                    message: Cause.isTimeoutError(cause) ? 'Jev inference deadline elapsed' : 'Jev transport failed',
                    requestHash,
                    ...(failureHttpStatus === undefined ? {} : { status: failureHttpStatus }),
                    ...(providerDiagnostics === undefined ? {} : { providerDiagnostics }),
                    cause: Redacted.make(cause),
                  }),
            ),
            withObservedStage('bayn.jev.inference', { dependency: 'jev', operation: 'evaluate' }),
          )
        })
      return { evaluate }
    }),
  )

export const JevClientForModelLive = (
  key: Redacted.Redacted<string>,
  timeoutMs: number,
  model: typeof jevModel | typeof retainedJevModelV49,
) => pinnedJevClient(key, timeoutMs, model)

export const JevClientLive = (key: Redacted.Redacted<string>, timeoutMs: number) =>
  pinnedJevClient(key, timeoutMs, jevModel)
