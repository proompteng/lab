import { Clock, Config, Data, Duration, Effect, Option, Redacted, Result, Schema } from 'effect'
import { FetchHttpClient, Headers, HttpClient, HttpClientRequest } from 'effect/http'

import { redactedHeaders } from '../../broker/alpaca/model'

export const alpacaPaperOrigin = 'https://paper-api.alpaca.markets' as const
export const alpacaLiveOrigin = 'https://api.alpaca.markets' as const
export const alpacaDataOrigin = 'https://data.alpaca.markets' as const
export const alpacaSipEmbargoMs = 960_000 as const
export const defaultAlpacaPageLimit = 10_000 as const
export const defaultAlpacaRetryBaseDelayMs = 250 as const
export const defaultAlpacaMaxRetryDelayMs = 30_000 as const

export const alpacaRedactedHeaders = redactedHeaders

const allowedDataPaths: ReadonlySet<string> = new Set([
  '/v2/stocks/bars',
  '/v2/stocks/quotes',
  '/v2/stocks/quotes/latest',
  '/v2/stocks/trades',
])

const allowedAssetPathPattern = /^\/v2\/assets\/[A-Z][A-Z0-9.-]{0,14}$/

export interface AlpacaRestCredentials {
  readonly key: Redacted.Redacted<string>
  readonly secret: Redacted.Redacted<string>
}

export type AlpacaRestErrorReason =
  | 'config'
  | 'invalid-input'
  | 'request'
  | 'transport'
  | 'timeout'
  | 'redirect'
  | 'status'
  | 'decode'
  | 'pagination'
  | 'response'

export class AlpacaRestError extends Data.TaggedError('AlpacaRestError')<{
  readonly reason: AlpacaRestErrorReason
  readonly message: string
  readonly status?: number
  readonly detail?: string
  readonly retryable: boolean
  readonly pageIndex?: number
}> {}

export const alpacaRestError = (
  reason: AlpacaRestErrorReason,
  message: string,
  options: {
    readonly status?: number
    readonly detail?: string
    readonly retryable?: boolean
    readonly pageIndex?: number
  } = {},
): AlpacaRestError =>
  new AlpacaRestError({
    reason,
    message,
    retryable: options.retryable ?? false,
    ...(options.status === undefined ? {} : { status: options.status }),
    ...(options.detail === undefined ? {} : { detail: options.detail }),
    ...(options.pageIndex === undefined ? {} : { pageIndex: options.pageIndex }),
  })

export const redactAlpacaSecrets = (text: string, credentials?: AlpacaRestCredentials): string => {
  let sanitized = text
  if (credentials !== undefined) {
    for (const secret of [Redacted.value(credentials.key), Redacted.value(credentials.secret)]) {
      const trimmed = secret.trim()
      if (secret.length > 0) sanitized = sanitized.replaceAll(secret, '[REDACTED]')
      if (trimmed.length > 0 && trimmed !== secret) sanitized = sanitized.replaceAll(trimmed, '[REDACTED]')
    }
  }
  return sanitized.replace(/(apca-api-(?:key-id|secret-key)\s*[:=]\s*)([^\s,;]+)/gi, '$1[REDACTED]')
}

export const validateAlpacaRestCredentials = (
  credentials: AlpacaRestCredentials,
): Result.Result<{ readonly key: string; readonly secret: string }, AlpacaRestError> => {
  const key = Redacted.value(credentials.key)
  const secret = Redacted.value(credentials.secret)
  if (key.trim().length === 0 || secret.trim().length === 0) {
    return Result.fail(alpacaRestError('config', 'Alpaca REST credentials must not be empty'))
  }
  return Result.succeed({ key, secret })
}

export const loadAlpacaRestCredentials: Effect.Effect<AlpacaRestCredentials, AlpacaRestError> = Effect.gen(
  function* () {
    const key = yield* Config.Redacted('BAYN_ALPACA_KEY_ID').pipe(
      Effect.mapError(() => alpacaRestError('config', 'Missing BAYN_ALPACA_KEY_ID')),
    )
    const secret = yield* Config.Redacted('BAYN_ALPACA_SECRET_KEY').pipe(
      Effect.mapError(() => alpacaRestError('config', 'Missing BAYN_ALPACA_SECRET_KEY')),
    )
    yield* Effect.fromResult(validateAlpacaRestCredentials({ key, secret }))
    return { key, secret }
  },
)

export const isAllowedAlpacaRestGetUrl = (
  url: URL,
  allowedTradingOrigins: readonly string[] = [alpacaPaperOrigin],
): boolean => {
  if (url.protocol !== 'https:' || url.port !== '' || url.username !== '' || url.password !== '') {
    return false
  }
  if (url.origin === alpacaDataOrigin) {
    return allowedDataPaths.has(url.pathname)
  }
  if (allowedTradingOrigins.includes(url.origin)) {
    return url.pathname === '/v2/calendar' || allowedAssetPathPattern.test(url.pathname)
  }
  return false
}

export const withAlpacaHttpRedaction = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  extraRedactedHeaders: readonly string[] = [],
): Effect.Effect<A, E, R> =>
  effect.pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'error' }),
    Effect.provideService(
      Headers.CurrentRedactedNames,
      extraRedactedHeaders.length === 0 ? alpacaRedactedHeaders : [...alpacaRedactedHeaders, ...extraRedactedHeaders],
    ),
  )

export const makeAlpacaGetRequest = (
  url: URL,
  credentials: { readonly key: string; readonly secret: string },
): HttpClientRequest.HttpClientRequest =>
  HttpClientRequest.get(url).pipe(
    HttpClientRequest.acceptJson,
    HttpClientRequest.setHeader('APCA-API-KEY-ID', credentials.key),
    HttpClientRequest.setHeader('APCA-API-SECRET-KEY', credentials.secret),
  )

export const parseRetryAfterMillis = (header: string | undefined, nowMs: number): number | undefined => {
  if (header === undefined || header.trim() === '') return undefined
  const value = header.trim()
  if (/^\d+(?:\.\d+)?$/.test(value)) {
    const seconds = Number(value)
    return Number.isFinite(seconds) ? Math.max(0, Math.ceil(seconds * 1_000)) : undefined
  }
  const dateMillis = Date.parse(value)
  return Number.isFinite(dateMillis) ? Math.max(0, dateMillis - nowMs) : undefined
}

export const isRetryableAlpacaStatus = (status: number): boolean =>
  status === 408 || status === 429 || (status >= 500 && status <= 599)

export const enforceSipEmbargo = (
  throughMs: number,
  nowMs: number,
  embargoMs: number = alpacaSipEmbargoMs,
): Result.Result<void, AlpacaRestError> => {
  if (!Number.isSafeInteger(throughMs) || !Number.isSafeInteger(nowMs) || !Number.isSafeInteger(embargoMs)) {
    return Result.fail(alpacaRestError('invalid-input', 'Consolidated SIP embargo bounds must be safe integers'))
  }
  if (throughMs > nowMs - embargoMs) {
    return Result.fail(alpacaRestError('invalid-input', 'Consolidated SIP window is too recent'))
  }
  return Result.succeed(undefined)
}

export interface AlpacaRetryPolicy {
  readonly maxAttempts?: number
  readonly baseDelayMs?: number
  readonly maxRetryDelayMs?: number
  readonly honorRetryAfter?: boolean
  readonly retryableStatus?: (status: number) => boolean
  readonly retryOnTransport?: boolean
  readonly retryOnTimeout?: boolean
}

export interface AlpacaGetOptions {
  readonly url: URL
  readonly credentials: AlpacaRestCredentials
  readonly allowedTradingOrigins?: readonly string[]
  readonly requestTimeoutMs?: number
  readonly retry?: AlpacaRetryPolicy
  readonly beforeAttempt?: Effect.Effect<void>
  readonly pageIndex?: number
  readonly label?: string
}

const errorOptions = (
  pageIndex: number | undefined,
  extra: { readonly status?: number; readonly detail?: string; readonly retryable?: boolean } = {},
) => ({
  ...extra,
  ...(pageIndex === undefined ? {} : { pageIndex }),
})

export const executeAlpacaGetTextWithClient = (
  httpClient: HttpClient.HttpClient,
  options: AlpacaGetOptions,
): Effect.Effect<string, AlpacaRestError> =>
  Effect.gen(function* () {
    const label = options.label ?? 'Alpaca'
    if (!isAllowedAlpacaRestGetUrl(options.url, options.allowedTradingOrigins)) {
      return yield* alpacaRestError(
        'request',
        `${label} request target is outside the fixed Alpaca GET allowlist`,
        errorOptions(options.pageIndex),
      )
    }
    const creds = yield* Effect.fromResult(validateAlpacaRestCredentials(options.credentials))
    const maxAttempts = options.retry?.maxAttempts ?? 1
    const baseDelayMs = options.retry?.baseDelayMs ?? defaultAlpacaRetryBaseDelayMs
    const maxRetryDelayMs = options.retry?.maxRetryDelayMs ?? defaultAlpacaMaxRetryDelayMs
    const honorRetryAfter = options.retry?.honorRetryAfter ?? true
    const retryableStatus = options.retry?.retryableStatus ?? isRetryableAlpacaStatus
    const retryOnTransport = options.retry?.retryOnTransport ?? maxAttempts > 1
    const retryOnTimeout = options.retry?.retryOnTimeout ?? maxAttempts > 1
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) {
      return yield* alpacaRestError(
        'invalid-input',
        `${label} maxAttempts must be a positive integer`,
        errorOptions(options.pageIndex),
      )
    }
    const backoffDelayMs = (attemptNumber: number): number =>
      Math.min(maxRetryDelayMs, baseDelayMs * 2 ** (attemptNumber - 1))

    let attemptNumber = 1
    while (attemptNumber <= maxAttempts) {
      if (options.beforeAttempt !== undefined) {
        yield* options.beforeAttempt
      }
      const request = makeAlpacaGetRequest(options.url, creds)
      const attemptEffect = Effect.gen(function* () {
        const response = yield* httpClient.execute(request).pipe(
          Effect.mapError((cause) =>
            alpacaRestError(
              'transport',
              `${label} HTTP transport failed`,
              errorOptions(options.pageIndex, {
                detail: cause.reason._tag,
                retryable: true,
              }),
            ),
          ),
        )
        if (response.status >= 300 && response.status <= 399) {
          return {
            _tag: 'non200' as const,
            status: response.status,
            redirect: true,
            retryAfter: undefined,
          }
        }
        if (response.status !== 200) {
          return {
            _tag: 'non200' as const,
            status: response.status,
            redirect: false,
            retryAfter: response.headers['retry-after'],
          }
        }
        const text = yield* response.text.pipe(
          Effect.mapError((cause) =>
            alpacaRestError(
              'transport',
              `${label} response body read failed`,
              errorOptions(options.pageIndex, {
                detail: cause.reason._tag,
                retryable: true,
              }),
            ),
          ),
        )
        return { _tag: 'ok' as const, text }
      })

      const boundedAttempt =
        options.requestTimeoutMs === undefined
          ? attemptEffect.pipe(Effect.map((value) => Option.some(value)))
          : attemptEffect.pipe(Effect.timeoutOption(Duration.millis(options.requestTimeoutMs)))

      const outcome = yield* boundedAttempt.pipe(
        Effect.match({
          onFailure: (error) => ({ _tag: 'failure' as const, error }),
          onSuccess: (value) => ({ _tag: 'success' as const, value }),
        }),
      )

      if (outcome._tag === 'failure') {
        if (!retryOnTransport || attemptNumber >= maxAttempts) {
          return yield* outcome.error
        }
        yield* Effect.sleep(Duration.millis(backoffDelayMs(attemptNumber)))
        attemptNumber += 1
        continue
      }

      if (Option.isNone(outcome.value)) {
        const timeoutError = alpacaRestError(
          'timeout',
          `${label} request or response body timed out`,
          errorOptions(options.pageIndex, { retryable: true }),
        )
        if (!retryOnTimeout || attemptNumber >= maxAttempts) {
          return yield* timeoutError
        }
        yield* Effect.sleep(Duration.millis(backoffDelayMs(attemptNumber)))
        attemptNumber += 1
        continue
      }

      const result = outcome.value.value
      if (result._tag === 'ok') {
        return result.text
      }
      if (result.redirect) {
        return yield* alpacaRestError(
          'redirect',
          `${label} redirect responses are forbidden`,
          errorOptions(options.pageIndex, { status: result.status, retryable: false }),
        )
      }
      if (retryableStatus(result.status)) {
        if (attemptNumber >= maxAttempts) {
          return yield* alpacaRestError(
            'status',
            `${label} returned HTTP ${result.status}`,
            errorOptions(options.pageIndex, { status: result.status, retryable: true }),
          )
        }
        const nowMs = yield* Clock.currentTimeMillis
        const headerDelay = honorRetryAfter ? parseRetryAfterMillis(result.retryAfter, nowMs) : undefined
        const delayMs = headerDelay ?? backoffDelayMs(attemptNumber)
        if (delayMs > maxRetryDelayMs) {
          return yield* alpacaRestError(
            'status',
            `${label} Retry-After exceeds the bounded retry delay`,
            errorOptions(options.pageIndex, { status: result.status, retryable: true }),
          )
        }
        yield* Effect.sleep(Duration.millis(delayMs))
        attemptNumber += 1
        continue
      }
      return yield* alpacaRestError(
        'status',
        `${label} returned HTTP ${result.status}`,
        errorOptions(options.pageIndex, { status: result.status, retryable: false }),
      )
    }

    return yield* alpacaRestError(
      'request',
      `${label} request attempts were exhausted`,
      errorOptions(options.pageIndex, { retryable: false }),
    )
  }).pipe(withAlpacaHttpRedaction)

export const executeAlpacaGetText = (
  options: AlpacaGetOptions,
): Effect.Effect<string, AlpacaRestError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const httpClient = yield* HttpClient.HttpClient
    return yield* executeAlpacaGetTextWithClient(httpClient, options)
  })

export const decodeAlpacaJsonText = <S extends Schema.ConstraintDecoder<unknown, never>>(
  text: string,
  schema: S,
  options: { readonly label?: string; readonly pageIndex?: number } = {},
): Result.Result<S['Type'], AlpacaRestError> => {
  const label = options.label ?? 'Alpaca'
  const parsed = Result.try({
    try: () => JSON.parse(text) as unknown,
    catch: () => alpacaRestError('decode', `${label} response was not valid JSON`, errorOptions(options.pageIndex)),
  })
  if (Result.isFailure(parsed)) return parsed
  return Schema.decodeUnknownResult(schema)(parsed.success).pipe(
    Result.mapError((cause) =>
      alpacaRestError(
        'decode',
        `Unexpected ${label} response shape`,
        errorOptions(options.pageIndex, { detail: cause.issue._tag }),
      ),
    ),
  )
}

export const executeAlpacaGetJsonWithClient = <S extends Schema.ConstraintDecoder<unknown, never>>(
  httpClient: HttpClient.HttpClient,
  options: AlpacaGetOptions,
  schema: S,
): Effect.Effect<S['Type'], AlpacaRestError> =>
  executeAlpacaGetTextWithClient(httpClient, options).pipe(
    Effect.flatMap((text) =>
      Effect.fromResult(
        decodeAlpacaJsonText(text, schema, {
          ...(options.label === undefined ? {} : { label: options.label }),
          ...(options.pageIndex === undefined ? {} : { pageIndex: options.pageIndex }),
        }),
      ),
    ),
  )

export const executeAlpacaGetJson = <S extends Schema.ConstraintDecoder<unknown, never>>(
  options: AlpacaGetOptions,
  schema: S,
): Effect.Effect<S['Type'], AlpacaRestError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const httpClient = yield* HttpClient.HttpClient
    return yield* executeAlpacaGetJsonWithClient(httpClient, options, schema)
  })

export type EmptyContinuationPolicy = false | 'with-next-token' | 'any-continuation'

export interface PaginationStepInput {
  readonly seenTokens: Set<string>
  readonly currentToken: string | null
  readonly nextToken: string | null
  readonly pageIndex: number
  readonly maxPages: number
  readonly itemCount: number
  readonly rejectEmptyContinuation?: EmptyContinuationPolicy
  readonly label?: string
}

export const advanceAlpacaPagination = (
  input: PaginationStepInput,
): Result.Result<{ readonly done: true } | { readonly done: false; readonly nextToken: string }, AlpacaRestError> => {
  const label = input.label ?? 'Alpaca'
  const emptyPolicy = input.rejectEmptyContinuation ?? false
  const isEmptyContinuation =
    input.itemCount === 0 &&
    ((emptyPolicy === 'any-continuation' && (input.seenTokens.size > 0 || input.nextToken !== null)) ||
      (emptyPolicy === 'with-next-token' && input.nextToken !== null))
  if (isEmptyContinuation) {
    return Result.fail(
      alpacaRestError(
        'pagination',
        `${label} pagination returned an empty continuation`,
        errorOptions(input.pageIndex),
      ),
    )
  }
  if (input.nextToken === null) {
    return Result.succeed({ done: true })
  }
  if (input.nextToken === input.currentToken || input.seenTokens.has(input.nextToken)) {
    return Result.fail(
      alpacaRestError('pagination', `${label} pagination loop detected`, errorOptions(input.pageIndex)),
    )
  }
  if (input.pageIndex + 1 >= input.maxPages) {
    return Result.fail(
      alpacaRestError(
        'pagination',
        `${label} pagination exceeded the maximum page bound`,
        errorOptions(input.pageIndex),
      ),
    )
  }
  input.seenTokens.add(input.nextToken)
  return Result.succeed({ done: false, nextToken: input.nextToken })
}

export const paginateAlpacaPages = <Page, EF, RF, EO, RO>(options: {
  readonly maxPages: number
  readonly rejectEmptyContinuation?: EmptyContinuationPolicy
  readonly label?: string
  readonly fetchPage: (pageToken: string | null, pageIndex: number) => Effect.Effect<Page, AlpacaRestError | EF, RF>
  readonly onPage: (
    page: Page,
    pageIndex: number,
  ) => Effect.Effect<
    { readonly nextPageToken: string | null; readonly itemCount: number; readonly stop?: boolean },
    AlpacaRestError | EO,
    RO
  >
}): Effect.Effect<void, AlpacaRestError | EF | EO, RF | RO> =>
  Effect.gen(function* () {
    if (!Number.isSafeInteger(options.maxPages) || options.maxPages < 1) {
      return yield* alpacaRestError('invalid-input', 'maxPages must be a positive integer')
    }
    const seenTokens = new Set<string>()
    let pageToken: string | null = null
    let pageIndex = 0
    while (true) {
      const page = yield* options.fetchPage(pageToken, pageIndex)
      const outcome = yield* options.onPage(page, pageIndex)
      if (outcome.stop === true) return
      const step = advanceAlpacaPagination({
        seenTokens,
        currentToken: pageToken,
        nextToken: outcome.nextPageToken,
        pageIndex,
        maxPages: options.maxPages,
        itemCount: outcome.itemCount,
        ...(options.rejectEmptyContinuation === undefined
          ? {}
          : { rejectEmptyContinuation: options.rejectEmptyContinuation }),
        ...(options.label === undefined ? {} : { label: options.label }),
      })
      if (Result.isFailure(step)) return yield* step.failure
      if (step.success.done) return
      pageToken = step.success.nextToken
      pageIndex += 1
    }
  })
