import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'
import { NodeHttpClient } from '@effect/platform-node'
import * as Undici from '@effect/platform-node/Undici'
import {
  Cause,
  Clock,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Predicate,
  Redacted,
  Ref,
  Result,
  Schedule,
  Schema,
  Scope,
  Semaphore,
  Stream,
} from 'effect'
import { Headers, HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from 'effect/http'
import { assign, getNextSnapshot, initialTransition, setup, type SnapshotFrom } from 'xstate'

import { canonicalHashV1Result, renderCanonicalJsonFailure } from '../../hash'
import { createInternalSlot } from '../../internal-brand'
import { currentUtcInstant, utcInstantFromEpochMillis } from '../../time'
import { withObservedStage } from '../../telemetry'
import { type BrokerConnection } from '../connection'
import { BrokerEnvironment } from '../identity'
import {
  BrokerReadContractFailure,
  BrokerReadError,
  BrokerReadErrorKind,
  configurationError,
  contractFailure,
  invalidRequest,
  invalidResponse,
  statusError,
  timeoutError,
  transportError,
  type BrokerReadOperation,
} from './failures'
import { makeEntryEligibilityCache, type EntryEligibilityCache } from './entry-eligibility-cache'
import { brokerReadBackoffUntil, entryAssetReserveCooldownUntil } from './poll-budget'
import {
  AssetReadPurpose,
  OrderCollection,
  ResponseHeadersSchema,
  decodeAccount,
  decodeAccountConfiguration,
  decodeAsset,
  decodeAssetSymbol,
  decodeErrorResponse,
  decodeExternalClientOrderId,
  decodeFillActivities,
  decodeFeeActivities,
  decodeFeeActivitiesQuery,
  decodeNonTradeActivityPage,
  decodeNonTradeActivityWindow,
  decodeFillActivitiesQuery,
  decodeMarketCalendar,
  decodeMarketCalendarQuery,
  decodeOrder,
  decodeOrderId,
  decodeOrders,
  decodeOrdersQuery,
  decodePositions,
  redactedHeaders,
  NonTradeActivityStatementSchema,
  nonTradeActivityInScope,
  verifyNonTradeActivityStatement,
  responseParseOptions,
  SortDirection,
  type Account,
  type AccountConfigurationObservation,
  type BrokerReadShape,
  type Decoder,
  type FillActivitiesQuery,
  type FeeActivitiesQuery,
  type MarketCalendarQuery,
  type OrdersQuery,
  type ProxyDispatcherDependencies,
  type ReadEvidence,
  type ReadResult,
} from './model'
import {
  normalizeAccountConfigurationResult,
  normalizeAccountResult,
  normalizeAssetResult,
  normalizeFillActivitiesResult,
  normalizeFeeActivitiesResult,
  normalizeMarketCalendarResult,
  normalizeOrderResult,
  normalizeOrdersResult,
  normalizePositionsResult,
} from './normalizers'
import {
  accountConfigurationUrl,
  accountUrl,
  assetBySymbolUrl,
  fillActivitiesRequest,
  feeActivitiesRequest,
  marketCalendarUrl,
  orderByClientIdUrl,
  orderByIdUrl,
  ordersUrl,
  positionsUrl,
  responseEvidenceResult,
} from './requests'

import { makeReadDiagnostics, projectReadDiagnostic, type ReadDiagnostic } from './read-diagnostics'
import {
  AlpacaReadAttemptOutcome,
  AlpacaReadFailureKind,
  AlpacaReadOutcome,
  AlpacaReadTimingPhase,
  classifyAlpacaReadFailureKind,
  classifyAttemptResponseOutcome,
  classifyQuarterHourWindow,
  recordAlpacaReadAttempt,
  recordAlpacaReadOutcome,
  recordAlpacaReadPhaseDuration,
  type AlpacaReadPhaseOutcome,
  type AlpacaReadPool,
  type AlpacaReadRetryPolicy,
  type QuarterHourWindow,
} from './read-telemetry'
import { positionDecodeDiagnostic } from './response-decode-diagnostics'
import {
  brokerTransportInterceptor,
  currentBrokerTransportCounters,
  snapshotBrokerTransportAttempt,
  withBrokerTransportCoverage,
  withBrokerTransportDiagnostics,
} from './transport-diagnostics'

const decompress = promisify(gunzip)
const maximumOrderPageBytes = 4 * 1024 * 1024

// The Node dispatcher returns the compressed bytes. Hash and validate only the decoded broker document.
const gzipOrderPage = (response: HttpClientResponse.HttpClientResponse) =>
  response.arrayBuffer.pipe(
    Effect.flatMap((body) =>
      Effect.tryPromise({
        try: async () => {
          const bytes = await decompress(new Uint8Array(body), { maxOutputLength: maximumOrderPageBytes })
          return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown
        },
        catch: () => ({ _tag: 'InvalidCompressedOrderHistory' as const }),
      }),
    ),
  )

const decodeResponseHeaders = HttpClientResponse.schemaHeaders(ResponseHeadersSchema, responseParseOptions)
// Calendar discovery must leave time for the rest of the bounded recovery pass.
const marketCalendarTimeoutMs = 5_000
// Allow one stalled calendar header attempt to cancel and retry inside the 5s budget with time left for headers + body.
const marketCalendarHeaderAttemptTimeoutMs = 2_500
const marketCalendarRetryReserveMs = 2_000
// Retry a stuck read before it consumes the observation's whole freshness lead.
// The read below still bounds headers, retries, body decoding and validation together.
// Bound entry-asset reads so a stalled peer cannot burn the 15s short-eligibility window before inference.
export const entryAssetTimeoutMs = 4_000
export const entryAssetHeaderAttemptTimeoutMs = 2_000
export const submitAuthorizationHeaderAttemptTimeoutMs = 2_000
const readAttemptTimeoutMs = 5_000
const orderHistoryRetryAttemptTimeoutMs = 8_000
const orderHistoryFinalAttemptTimeoutMs = 10_000
const assetReadRetrySchedule = Schedule.forever.pipe(
  Schedule.while(({ input, now }) => {
    const response = responseFromRetryInput(input)
    return response === undefined || !isQuotaOrBackoffResponse(response, now)
  }),
)

const parseNonNegativeInteger = (value: string | undefined): number | undefined => {
  const trimmed = value?.trim()
  if (trimmed === undefined || !/^\d+$/.test(trimmed)) return undefined
  const parsed = Number(trimmed)
  return Number.isSafeInteger(parsed) ? parsed : undefined
}

const isQuotaOrBackoffResponse = (response: HttpClientResponse.HttpClientResponse, nowMs: number): boolean => {
  if (response.status === 429 || brokerReadBackoffUntil(response, nowMs) > nowMs) return true
  const remaining = parseNonNegativeInteger(response.headers['x-ratelimit-remaining'])
  if (remaining === undefined) return false
  if (remaining === 0) return true
  const limit = parseNonNegativeInteger(response.headers['x-ratelimit-limit'])
  return limit !== undefined && limit > 0 && remaining <= Math.max(1, Math.floor(limit / 4))
}

const releaseDiscardedResponse = (response: HttpClientResponse.HttpClientResponse): Effect.Effect<void> =>
  Effect.scoped(Effect.asVoid(Stream.toPull(response.stream))).pipe(
    Effect.catchCause((cause) => (Cause.hasInterrupts(cause) ? Effect.failCause(cause) : Effect.void)),
  )

const calendarDeadlineError = (timeoutMs: number) =>
  new Cause.TimeoutError(`Operation timed out after '${timeoutMs}ms'`)

const isolatedReadRetry = Context.Reference<boolean>('@proompteng/bayn/IsolatedReadRetry', {
  defaultValue: () => false,
})

const responseFromRetryInput = (input: unknown): HttpClientResponse.HttpClientResponse | undefined => {
  if (HttpClientError.isHttpClientError(input)) {
    return input.reason._tag === 'StatusCodeError' ? input.reason.response : undefined
  }
  return Predicate.hasProperty(input, HttpClientResponse.TypeId)
    ? (input as HttpClientResponse.HttpClientResponse)
    : undefined
}

const orderHistoryRetrySchedule = Schedule.forever.pipe(
  Schedule.while(({ input, now }) => {
    const response = responseFromRetryInput(input)
    return response === undefined || !isQuotaOrBackoffResponse(response, now)
  }),
)

const isHeaderTimeout = (error: HttpClientError.HttpClientError) =>
  error.reason._tag === 'TransportError' && Cause.isTimeoutError(error.reason.cause)

const isTransportFailure = (error: HttpClientError.HttpClientError) => error.reason._tag === 'TransportError'

type AlpacaReadAttemptContext = {
  readonly retriesUsed: number
  readonly stallSplitUsed: boolean
}

type AlpacaReadAttemptEvent =
  | {
      readonly type: 'RESPONSE'
      readonly transient: boolean
      readonly quotaBackoff: boolean
      readonly maxRetries: number
      readonly budgetRemaining: boolean
    }
  | {
      readonly type: 'HEADER_STALL_SPLIT'
      readonly maxRetries: number
      readonly budgetRemaining: boolean
    }
  | {
      readonly type: 'TRANSPORT_ERROR'
      readonly transient: boolean
      readonly maxRetries: number
      readonly budgetRemaining: boolean
    }
  | { readonly type: 'DEADLINE_EXCEEDED' }

export const alpacaReadAttemptMachine = setup({
  types: { context: {} as AlpacaReadAttemptContext, events: {} as AlpacaReadAttemptEvent },
  guards: {
    shouldRetryResponse: ({ context, event }) =>
      event.type === 'RESPONSE' &&
      event.transient &&
      !event.quotaBackoff &&
      context.retriesUsed < event.maxRetries &&
      event.budgetRemaining,
    canSplitStall: ({ context, event }) =>
      event.type === 'HEADER_STALL_SPLIT' &&
      !context.stallSplitUsed &&
      context.retriesUsed < event.maxRetries &&
      event.budgetRemaining,
    canRetryTransport: ({ context, event }) =>
      event.type === 'TRANSPORT_ERROR' &&
      event.transient &&
      context.retriesUsed < event.maxRetries &&
      event.budgetRemaining,
  },
  actions: {
    incrementRetries: assign({
      retriesUsed: ({ context }) => context.retriesUsed + 1,
    }),
    recordStallSplit: assign({
      retriesUsed: ({ context }) => context.retriesUsed + 1,
      stallSplitUsed: () => true,
    }),
  },
}).createMachine({
  id: 'alpacaReadAttempt',
  context: { retriesUsed: 0, stallSplitUsed: false },
  initial: 'PrimaryAttempt',
  states: {
    PrimaryAttempt: {
      on: {
        RESPONSE: [
          { guard: 'shouldRetryResponse', target: 'PrimaryAttempt', actions: 'incrementRetries' },
          { target: 'Succeeded' },
        ],
        HEADER_STALL_SPLIT: [
          { guard: 'canSplitStall', target: 'IsolatedRetry', actions: 'recordStallSplit' },
          { target: 'Failed' },
        ],
        TRANSPORT_ERROR: [
          { guard: 'canRetryTransport', target: 'IsolatedRetry', actions: 'incrementRetries' },
          { target: 'Failed' },
        ],
        DEADLINE_EXCEEDED: { target: 'Failed' },
      },
    },
    IsolatedRetry: {
      on: {
        RESPONSE: [
          { guard: 'shouldRetryResponse', target: 'IsolatedRetry', actions: 'incrementRetries' },
          { target: 'Succeeded' },
        ],
        HEADER_STALL_SPLIT: [
          { guard: 'canSplitStall', target: 'IsolatedRetry', actions: 'recordStallSplit' },
          { target: 'Failed' },
        ],
        TRANSPORT_ERROR: [
          { guard: 'canRetryTransport', target: 'IsolatedRetry', actions: 'incrementRetries' },
          { target: 'Failed' },
        ],
        DEADLINE_EXCEEDED: { target: 'Failed' },
      },
    },
    Succeeded: { type: 'final' },
    Failed: { type: 'final' },
  },
})

type IsolatedPoolState =
  | { readonly _tag: 'Primary' }
  | { readonly _tag: 'Active'; readonly scope: Scope.Closeable; readonly client: HttpClient.HttpClient }
  | { readonly _tag: 'Poisoned'; readonly scope: Scope.Closeable; readonly client: HttpClient.HttpClient }
  | { readonly _tag: 'Closed' }

type RetryPolicy = 'order-history' | 'entry-asset' | 'submit-authorization' | 'ordinary'

type AttemptObserver = <A, E, R>(pool: AlpacaReadPool, effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>

const retryingRead = (
  client: HttpClient.HttpClient,
  timeoutMs: number,
  retryAttempts: number,
  policy: RetryPolicy,
  observeAttempt: AttemptObserver,
) => {
  // Shorter whole-read deadlines own cancellation. An equal attempt timer can race them into another retry.
  const fastStallSplit = policy === 'entry-asset' || policy === 'submit-authorization'
  const fastStallTimeoutMs =
    policy === 'submit-authorization' ? submitAuthorizationHeaderAttemptTimeoutMs : entryAssetHeaderAttemptTimeoutMs
  const initialTimeoutMs =
    fastStallSplit && retryAttempts > 0 && timeoutMs > fastStallTimeoutMs ? fastStallTimeoutMs : readAttemptTimeoutMs
  const initial = timeoutMs > initialTimeoutMs ? HttpClient.timeout(client, initialTimeoutMs) : client
  const shareHistoryHeaderBudget = policy === 'order-history' && retryAttempts > 1
  const intermediateRetry =
    shareHistoryHeaderBudget && timeoutMs > orderHistoryRetryAttemptTimeoutMs
      ? HttpClient.timeout(client, orderHistoryRetryAttemptTimeoutMs)
      : shareHistoryHeaderBudget
        ? client
        : initial
  const finalRetry = shareHistoryHeaderBudget || fastStallSplit ? client : initial
  const attempts = HttpClient.makeWith((request) => {
    // Local to this GET. The outer retry policy still owns the count, backoff and deadline.
    let attemptState: SnapshotFrom<typeof alpacaReadAttemptMachine> = initialTransition(alpacaReadAttemptMachine)[0]
    let attemptsStarted = 0
    return Effect.suspend(() => {
      attemptsStarted += 1
      if (!attemptState.matches('IsolatedRetry')) return observeAttempt('primary', initial.postprocess(request))
      // Bound intermediate isolated retries so a stalled retry poisons its pool and rotates to a fresh one.
      const retryClient = attemptsStarted <= retryAttempts ? intermediateRetry : finalRetry
      return observeAttempt(
        'isolated',
        retryClient.postprocess(request).pipe(Effect.provideService(isolatedReadRetry, true)),
      )
    }).pipe(
      Effect.tapError((error) =>
        Effect.sync(() => {
          if (isTransportFailure(error)) {
            attemptState = getNextSnapshot(alpacaReadAttemptMachine, attemptState, {
              type: 'TRANSPORT_ERROR',
              transient: HttpClient.isTransientError(error),
              maxRetries: retryAttempts,
              budgetRemaining: true,
            })
          }
        }),
      ),
    )
  }, client.preprocess).pipe(
    HttpClient.retryTransient({
      times: retryAttempts,
      ...(policy === 'entry-asset'
        ? { schedule: assetReadRetrySchedule }
        : policy === 'order-history'
          ? { schedule: orderHistoryRetrySchedule }
          : {}),
    }),
  )
  const headerBudgetMs = shareHistoryHeaderBudget
    ? readAttemptTimeoutMs + (retryAttempts - 1) * orderHistoryRetryAttemptTimeoutMs + orderHistoryFinalAttemptTimeoutMs
    : readAttemptTimeoutMs * (retryAttempts + 1)
  return shareHistoryHeaderBudget && timeoutMs > headerBudgetMs
    ? HttpClient.timeout(attempts, headerBudgetMs)
    : attempts
}

const executeMarketCalendarHeaders = (
  client: HttpClient.HttpClient,
  request: HttpClientRequest.HttpClientRequest,
  timeoutMs: number,
  retryAttempts: number,
  observeAttempt: AttemptObserver,
  flushInterruptedAttempt: (
    attemptOutcome: AlpacaReadAttemptOutcome,
    phaseOutcome: AlpacaReadPhaseOutcome,
  ) => Effect.Effect<void>,
): Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError | Cause.TimeoutError> => {
  if (retryAttempts <= 0) return observeAttempt('primary', client.execute(request))
  return Effect.gen(function* () {
    const clock = yield* Clock.Clock
    const startedAtNanos = clock.monotonicTimeNanosUnsafe()
    let attemptState: SnapshotFrom<typeof alpacaReadAttemptMachine> = initialTransition(alpacaReadAttemptMachine)[0]
    const remainingBudgetMs = () =>
      timeoutMs - Math.max(0, Number(clock.monotonicTimeNanosUnsafe() - startedAtNanos) / 1_000_000)
    while (true) {
      const remainingMs = attemptState.context.retriesUsed === 0 ? timeoutMs : remainingBudgetMs()
      if (attemptState.context.retriesUsed > 0 && remainingMs <= 0) {
        attemptState = getNextSnapshot(alpacaReadAttemptMachine, attemptState, { type: 'DEADLINE_EXCEEDED' })
        return yield* calendarDeadlineError(timeoutMs)
      }
      const canRecoverStall =
        !attemptState.context.stallSplitUsed &&
        attemptState.context.retriesUsed < retryAttempts &&
        remainingMs >= marketCalendarHeaderAttemptTimeoutMs + marketCalendarRetryReserveMs
      // Cancelling a timed-out request does not free a stalled proxy CONNECT or TLS handshake.
      const headers = attemptState.matches('IsolatedRetry')
        ? observeAttempt('isolated', client.execute(request).pipe(Effect.provideService(isolatedReadRetry, true)))
        : observeAttempt('primary', client.execute(request))
      const attempt = canRecoverStall
        ? Effect.timeoutOption(headers, marketCalendarHeaderAttemptTimeoutMs)
        : Effect.map(headers, Option.some)
      const outcome = yield* Effect.result(attempt)
      if (Result.isSuccess(outcome)) {
        if (Option.isNone(outcome.success)) {
          yield* flushInterruptedAttempt(AlpacaReadAttemptOutcome.HeaderTimeout, 'failed')
          attemptState = getNextSnapshot(alpacaReadAttemptMachine, attemptState, {
            type: 'HEADER_STALL_SPLIT',
            maxRetries: retryAttempts,
            budgetRemaining: remainingBudgetMs() > 0,
          })
          if (attemptState.matches('Failed')) return yield* calendarDeadlineError(timeoutMs)
          continue
        }
        const response = outcome.success.value
        attemptState = getNextSnapshot(alpacaReadAttemptMachine, attemptState, {
          type: 'RESPONSE',
          transient: HttpClient.isTransientResponse(response),
          quotaBackoff: isQuotaOrBackoffResponse(response, yield* Clock.currentTimeMillis),
          maxRetries: retryAttempts,
          budgetRemaining: remainingBudgetMs() > 0,
        })
        if (attemptState.matches('Succeeded')) return response
        yield* releaseDiscardedResponse(response)
        continue
      }
      const error = outcome.failure
      if (error.reason._tag === 'StatusCodeError') {
        const previousRetries = attemptState.context.retriesUsed
        attemptState = getNextSnapshot(alpacaReadAttemptMachine, attemptState, {
          type: 'RESPONSE',
          transient: HttpClient.isTransientError(error),
          quotaBackoff: isQuotaOrBackoffResponse(error.reason.response, yield* Clock.currentTimeMillis),
          maxRetries: retryAttempts,
          budgetRemaining: remainingBudgetMs() > 0,
        })
        if (attemptState.context.retriesUsed === previousRetries) return yield* error
        yield* releaseDiscardedResponse(error.reason.response)
        continue
      }
      attemptState = getNextSnapshot(alpacaReadAttemptMachine, attemptState, {
        type: 'TRANSPORT_ERROR',
        transient: HttpClient.isTransientError(error),
        maxRetries: retryAttempts,
        budgetRemaining: remainingBudgetMs() > 0,
      })
      if (attemptState.matches('Failed')) return yield* error
    }
  })
}
export class AlpacaHttpClient extends Context.Service<AlpacaHttpClient, HttpClient.HttpClient>()(
  '@proompteng/bayn/broker/alpaca/http/AlpacaHttpClient',
) {}

const entryAssetCooldownSlot = createInternalSlot<Effect.Effect<void, BrokerReadError>>(
  'bayn.broker.entryAssetCooldown',
)

const entryEligibilityCacheSlot = createInternalSlot<EntryEligibilityCache>('bayn.broker.entryEligibilityCache')

export interface FastBrokerAccountReaders {
  readonly entryEligibilityAccount: Effect.Effect<ReadResult<Account>, BrokerReadError>
  readonly entryEligibilityAccountConfiguration: Effect.Effect<
    ReadResult<AccountConfigurationObservation>,
    BrokerReadError
  >
  readonly submitAuthorizationAccount: Effect.Effect<ReadResult<Account>, BrokerReadError>
  readonly submitAuthorizationAccountConfiguration: Effect.Effect<
    ReadResult<AccountConfigurationObservation>,
    BrokerReadError
  >
}

const fastAccountReadersSlot = createInternalSlot<FastBrokerAccountReaders>('bayn.broker.fastAccountReaders')

/** Returns the local entry-asset cooldown check for an Alpaca adapter without altering BrokerRead keys. */
export const entryAssetCooldownFor = (read: BrokerReadShape): Effect.Effect<void, BrokerReadError> | undefined =>
  entryAssetCooldownSlot.get(read.projection?.fresh ?? read)

/** Returns the per-adapter short-TTL EntryEligibility cache without altering BrokerRead keys. */
export const entryEligibilityCacheFor = (read: BrokerReadShape): EntryEligibilityCache | undefined =>
  entryEligibilityCacheSlot.get(read.projection?.fresh ?? read)

/** Returns fast stall-split account/configuration readers for an Alpaca adapter without altering BrokerRead keys. */
export const fastAccountReadersFor = (read: BrokerReadShape): FastBrokerAccountReaders | undefined =>
  fastAccountReadersSlot.get(read.projection?.fresh ?? read)

/** Invalidates the per-adapter short-TTL EntryEligibility cache when attached. */
export const invalidateEntryEligibilityCacheFor = (read: BrokerReadShape): Effect.Effect<void> =>
  entryEligibilityCacheFor(read)?.invalidate ?? Effect.void

const decodeInput = <A>(
  operation: BrokerReadOperation,
  decoder: Decoder<A>,
  input: unknown,
  message: string,
): Effect.Effect<A, BrokerReadError> =>
  Effect.fromResult(decoder(input)).pipe(Effect.mapError((cause) => invalidRequest(operation, message, cause)))

const normalizeRead = <A>(
  operation: BrokerReadOperation,
  evidence: ReadEvidence,
  result: Result.Result<A, BrokerReadContractFailure>,
): Effect.Effect<ReadResult<A>, BrokerReadError> =>
  Effect.fromResult(result).pipe(
    Effect.map((value) => ({ value, evidence })),
    Effect.mapError((cause) =>
      invalidResponse({
        operation,
        message: `Alpaca ${operation} response violates the Bayn read contract`,
        evidence,
        cause,
      }),
    ),
  )

/** Strictly above Squid's 4s connect_timeout so real 503s arrive first, strictly below readAttemptTimeoutMs (5s). */
export const alpacaProxyConnectTimeoutMs = 4_500
/** Exceeds the 60s bar cadence so CONNECT/TLS tunnels stay warm across consecutive minute cycles. */
export const alpacaProxyKeepAliveTimeoutMs = 65_000
export const alpacaProxyKeepAliveMaxTimeoutMs = 120_000
/** Caps simultaneous CONNECT+TLS tunnels per read pool so 32-symbol bursts reuse warm tunnels instead of flooding Squid. */
export const alpacaReadProxyConnections = 16
/** Dedicated smaller pool for order submit/cancel/replace mutations, isolated from read bursts. */
export const alpacaMutationProxyConnections = 8

export interface AlpacaProxyAgentConfig {
  readonly connections?: number
}

export const alpacaProxyAgentOptions = (url: URL, config: AlpacaProxyAgentConfig = {}): Undici.ProxyAgent.Options => ({
  uri: url.toString(),
  allowH2: false,
  connections: config.connections ?? alpacaReadProxyConnections,
  connectTimeout: alpacaProxyConnectTimeoutMs,
  keepAliveTimeout: alpacaProxyKeepAliveTimeoutMs,
  keepAliveMaxTimeout: alpacaProxyKeepAliveMaxTimeoutMs,
  clientFactory: (origin, opts) =>
    new Undici.Pool(origin, {
      ...opts,
      allowH2: false,
      headersTimeout: alpacaProxyConnectTimeoutMs,
      bodyTimeout: alpacaProxyConnectTimeoutMs,
    }),
})

const makeDefaultProxyDispatcherDependencies = (config?: AlpacaProxyAgentConfig): ProxyDispatcherDependencies => ({
  create: (url) => new Undici.ProxyAgent(alpacaProxyAgentOptions(url, config)),
  destroy: (dispatcher) => dispatcher.destroy(),
})

const defaultProxyDispatcherDependencies: ProxyDispatcherDependencies = makeDefaultProxyDispatcherDependencies()

const makeVerifiedProxyDispatcher = (
  proxyUrl: string,
  dependencies: ProxyDispatcherDependencies = defaultProxyDispatcherDependencies,
): Effect.Effect<Undici.Dispatcher, BrokerReadError, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.try({
      try: () => dependencies.create(new URL(proxyUrl)),
      catch: (cause) =>
        configurationError({ operation: 'proxy', message: 'Alpaca proxy dispatcher acquisition failed', cause }),
    }),
    (dispatcher) => Effect.promise(() => dependencies.destroy(dispatcher)),
  )

export const alpacaHttpLayer = (
  connection: BrokerConnection,
  dependencies?: ProxyDispatcherDependencies,
  proxyConfig?: AlpacaProxyAgentConfig,
): Layer.Layer<HttpClient.HttpClient, BrokerReadError> => {
  const resolvedDependencies =
    dependencies ??
    (proxyConfig === undefined
      ? defaultProxyDispatcherDependencies
      : makeDefaultProxyDispatcherDependencies(proxyConfig))
  return Layer.effect(
    HttpClient.HttpClient,
    Effect.gen(function* () {
      const acquire = Effect.gen(function* () {
        const rawDispatcher = yield* makeVerifiedProxyDispatcher(connection.proxyUrl, resolvedDependencies)
        // Bun's compatibility dispatcher lacks interceptors; preserve that fallback and report its coverage.
        const interceptorAvailable = typeof rawDispatcher.compose === 'function'
        const dispatcher = interceptorAvailable ? rawDispatcher.compose(brokerTransportInterceptor) : rawDispatcher
        const client = yield* NodeHttpClient.makeUndici.pipe(
          Effect.provideService(NodeHttpClient.Dispatcher, dispatcher),
        )
        // A composed dispatcher reaching this point installed the interceptor successfully, not necessarily invoked it.
        return HttpClient.transformResponse(client, withBrokerTransportCoverage(interceptorAvailable))
      })
      const primary = yield* acquire
      const scope = yield* Effect.scope
      const poolLock = yield* Semaphore.make(1)
      const isolatedDisposalTimeoutMs = 5_000
      let pool: IsolatedPoolState = { _tag: 'Primary' }
      const closeIsolatedScopeDetached = (targetScope: Scope.Closeable) =>
        Scope.close(targetScope, Exit.void).pipe(
          Effect.ignoreCause,
          Effect.forkDetach({ startImmediately: true }),
          Effect.asVoid,
        )
      const closeIsolatedScopeBounded = (targetScope: Scope.Closeable) =>
        Effect.gen(function* () {
          const settled = yield* Deferred.make<'done' | 'timed-out'>()
          yield* Scope.close(targetScope, Exit.void).pipe(
            Effect.ignoreCause,
            Effect.ensuring(Deferred.succeed(settled, 'done')),
            Effect.forkDetach({ startImmediately: true }),
          )
          const timer = yield* Effect.sleep(isolatedDisposalTimeoutMs).pipe(
            Effect.andThen(Deferred.succeed(settled, 'timed-out')),
            Effect.forkDetach,
          )
          const outcome = yield* Deferred.await(settled).pipe(Effect.ensuring(Fiber.interrupt(timer)))
          if (outcome === 'timed-out') {
            yield* Effect.logWarning('Alpaca isolated HTTP pool disposal exceeded timeout; detaching hung pool', {
              timeoutMs: isolatedDisposalTimeoutMs,
            })
          }
        })
      yield* Scope.addFinalizer(
        scope,
        Effect.suspend(() => {
          const previous = pool
          pool = { _tag: 'Closed' }
          return previous._tag === 'Active' || previous._tag === 'Poisoned'
            ? closeIsolatedScopeBounded(previous.scope)
            : Effect.void
        }),
      )
      const isClosed = () => pool._tag === 'Closed'
      const acquireIsolatedPool = (request: HttpClientRequest.HttpClientRequest) =>
        poolLock.withPermit(
          Effect.gen(function* () {
            if (isClosed()) {
              return yield* new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({
                  request,
                  description: 'Alpaca isolated HTTP pool is closed',
                }),
              })
            }
            if (pool._tag === 'Active') {
              return pool
            }
            if (pool._tag === 'Poisoned') {
              const stale = pool
              pool = { _tag: 'Primary' }
              yield* closeIsolatedScopeDetached(stale.scope)
            }
            const childScope = yield* Scope.make()
            const client = yield* acquire.pipe(
              Effect.provideService(Scope.Scope, childScope),
              Effect.onExit((exit) => (Exit.isFailure(exit) ? closeIsolatedScopeDetached(childScope) : Effect.void)),
              Effect.mapError(
                (cause) =>
                  new HttpClientError.HttpClientError({
                    reason: new HttpClientError.TransportError({ request, cause }),
                  }),
              ),
            )
            if (isClosed()) {
              yield* closeIsolatedScopeDetached(childScope)
              return yield* new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({
                  request,
                  description: 'Alpaca isolated HTTP pool closed during acquisition',
                }),
              })
            }
            const entry = { _tag: 'Active' as const, scope: childScope, client }
            pool = entry
            return entry
          }),
        )
      return HttpClient.transform(primary, (read, request) =>
        Effect.gen(function* () {
          if (request.method !== 'GET' || !(yield* isolatedReadRetry)) return yield* read
          const entry = yield* acquireIsolatedPool(request)
          return yield* entry.client.execute(request).pipe(
            Effect.onExit((exit) =>
              Effect.sync(() => {
                if (pool._tag !== 'Active' || pool.scope !== entry.scope || Exit.isSuccess(exit)) return
                const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause))
                const transportOrTimeout =
                  Cause.hasInterrupts(exit.cause) ||
                  Cause.isTimeoutError(error) ||
                  (HttpClientError.isHttpClientError(error) && isTransportFailure(error))
                if (transportOrTimeout) pool = { _tag: 'Poisoned', scope: entry.scope, client: entry.client }
              }),
            ),
          )
        }),
      )
    }),
  )
}

export const make = (connection: BrokerConnection) =>
  Effect.gen(function* () {
    const key = Redacted.value(connection.key)
    const secret = Redacted.value(connection.secret)
    const sensitiveValues = [key, secret]
    const baseClient = yield* HttpClient.HttpClient
    const observeDiagnostic = yield* makeReadDiagnostics(connection.identity)
    const assetReadNotBefore = yield* Ref.make(0)
    let invalidateEntryCache: Effect.Effect<void> = Effect.void
    const checkEntryAssetCooldown: Effect.Effect<void, BrokerReadError> = Effect.gen(function* () {
      const notBefore = yield* Ref.get(assetReadNotBefore)
      const now = yield* Clock.currentTimeMillis
      if (now < notBefore) {
        yield* recordAlpacaReadOutcome({
          operation: 'asset-by-symbol',
          retryPolicy: 'entry-asset',
          window: classifyQuarterHourWindow(now),
          outcome: AlpacaReadOutcome.Failed,
          failureKind: AlpacaReadFailureKind.RateLimited,
        })
        return yield* new BrokerReadError({
          operation: 'asset-by-symbol',
          kind: BrokerReadErrorKind.RateLimited,
          message: 'Alpaca asset lookup deferred until the broker quota resets',
          retryable: true,
          retryNotBefore: utcInstantFromEpochMillis(notBefore),
        })
      }
    })

    const readResponse = <A, E extends Schema.SchemaError | BrokerReadContractFailure>(
      operation: BrokerReadOperation,
      url: URL,
      decoder: (input: unknown) => Result.Result<A, E>,
      {
        timeoutMs = connection.operationTimeoutMs,
        retryPolicy = 'ordinary',
      }: { readonly timeoutMs?: number; readonly retryPolicy?: RetryPolicy } = {},
    ): Effect.Effect<ReadResult<A> & { readonly diagnostic?: ReadDiagnostic }, BrokerReadError> => {
      const effectiveRetryPolicy: AlpacaReadRetryPolicy =
        operation === 'market-calendar' ? 'market-calendar' : retryPolicy
      return Effect.suspend(() => {
        interface PendingAttempt {
          readonly pool: AlpacaReadPool
          readonly window: QuarterHourWindow
          readonly elapsedSeconds: number
          readonly transport?:
            | {
                readonly dispatched: boolean
                readonly headersReceived: boolean
                readonly preDispatchSeconds: number
                readonly responseWaitSeconds: number
              }
            | undefined
        }
        let attemptCount = 0
        let isolatedRetryUsed = false
        let headerBudgetTimedOut = false
        let readWindow: QuarterHourWindow = classifyQuarterHourWindow(Number.NaN)
        let pendingInterruptedAttempt: PendingAttempt | undefined
        let pendingInterruptedBodySeconds: number | undefined

        const recordAttemptPhases = (
          window: QuarterHourWindow,
          elapsedSeconds: number,
          phaseOutcome: AlpacaReadPhaseOutcome,
          transport: PendingAttempt['transport'],
        ): Effect.Effect<void> => {
          const headersMetric = recordAlpacaReadPhaseDuration({
            operation,
            retryPolicy: effectiveRetryPolicy,
            window,
            phase: AlpacaReadTimingPhase.Headers,
            outcome: phaseOutcome,
            durationSeconds: elapsedSeconds,
          })
          if (transport === undefined) return headersMetric
          const preDispatchMetric = recordAlpacaReadPhaseDuration({
            operation,
            retryPolicy: effectiveRetryPolicy,
            window,
            phase: AlpacaReadTimingPhase.PreDispatch,
            outcome: transport.dispatched ? 'succeeded' : phaseOutcome,
            durationSeconds: transport.preDispatchSeconds,
          })
          if (!transport.dispatched) return headersMetric.pipe(Effect.andThen(preDispatchMetric))
          const responseWaitMetric = recordAlpacaReadPhaseDuration({
            operation,
            retryPolicy: effectiveRetryPolicy,
            window,
            phase: AlpacaReadTimingPhase.ResponseWait,
            outcome: transport.headersReceived ? 'succeeded' : phaseOutcome,
            durationSeconds: transport.responseWaitSeconds,
          })
          return headersMetric.pipe(Effect.andThen(preDispatchMetric), Effect.andThen(responseWaitMetric))
        }

        const flushInterruptedAttempt = (
          attemptOutcome: AlpacaReadAttemptOutcome,
          phaseOutcome: AlpacaReadPhaseOutcome,
        ): Effect.Effect<void> => {
          const pending = pendingInterruptedAttempt
          if (pending === undefined) return Effect.void
          pendingInterruptedAttempt = undefined
          return recordAlpacaReadAttempt({
            operation,
            retryPolicy: effectiveRetryPolicy,
            pool: pending.pool,
            window: pending.window,
            outcome: attemptOutcome,
          }).pipe(
            Effect.andThen(
              recordAttemptPhases(pending.window, pending.elapsedSeconds, phaseOutcome, pending.transport),
            ),
          )
        }

        const observeAttempt: AttemptObserver = (pool, effect) =>
          Effect.gen(function* () {
            const clock = yield* Clock.Clock
            const attemptWindow = classifyQuarterHourWindow(yield* Clock.currentTimeMillis)
            const startedNanos = clock.monotonicTimeNanosUnsafe()
            const previousCounters = yield* currentBrokerTransportCounters
            attemptCount++
            if (pool === 'isolated') isolatedRetryUsed = true
            return yield* effect.pipe(
              Effect.onExit((exit) =>
                Effect.gen(function* () {
                  const elapsedSeconds = Math.max(
                    0,
                    Number(clock.monotonicTimeNanosUnsafe() - startedNanos) / 1_000_000_000,
                  )
                  const snapshot = yield* snapshotBrokerTransportAttempt
                  const transport =
                    snapshot !== undefined && snapshot.attempts > previousCounters.attempts
                      ? {
                          dispatched: snapshot.started > previousCounters.started,
                          headersReceived: snapshot.headersReceived,
                          preDispatchSeconds: snapshot.preDispatchMs / 1_000,
                          responseWaitSeconds: snapshot.responseWaitMs / 1_000,
                        }
                      : undefined
                  if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) {
                    pendingInterruptedAttempt = { pool, window: attemptWindow, elapsedSeconds, transport }
                    return
                  }
                  let attemptOutcome: AlpacaReadAttemptOutcome
                  let phaseOutcome: AlpacaReadPhaseOutcome
                  if (Exit.isSuccess(exit)) {
                    const status = (exit.value as HttpClientResponse.HttpClientResponse).status
                    attemptOutcome = classifyAttemptResponseOutcome(status)
                    phaseOutcome = status >= 200 && status < 300 ? 'succeeded' : 'failed'
                  } else {
                    const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause))
                    if (
                      Cause.isTimeoutError(error) ||
                      (HttpClientError.isHttpClientError(error) && isHeaderTimeout(error))
                    ) {
                      attemptOutcome = AlpacaReadAttemptOutcome.HeaderTimeout
                    } else if (HttpClientError.isHttpClientError(error) && error.reason._tag === 'StatusCodeError') {
                      attemptOutcome = classifyAttemptResponseOutcome(error.reason.response.status)
                    } else if (HttpClientError.isHttpClientError(error)) {
                      attemptOutcome = AlpacaReadAttemptOutcome.TransportError
                    } else if (Cause.hasDies(exit.cause)) {
                      attemptOutcome = AlpacaReadAttemptOutcome.Defect
                    } else {
                      attemptOutcome = AlpacaReadAttemptOutcome.TransportError
                    }
                    phaseOutcome = 'failed'
                  }
                  yield* recordAlpacaReadAttempt({
                    operation,
                    retryPolicy: effectiveRetryPolicy,
                    pool,
                    window: attemptWindow,
                    outcome: attemptOutcome,
                  })
                  yield* recordAttemptPhases(attemptWindow, elapsedSeconds, phaseOutcome, transport)
                }).pipe(Effect.ignoreCause),
              ),
            )
          })

        const client =
          operation === 'market-calendar'
            ? undefined
            : retryingRead(baseClient, timeoutMs, connection.retryAttempts, retryPolicy, observeAttempt)

        return Effect.gen(function* () {
          readWindow = classifyQuarterHourWindow(yield* Clock.currentTimeMillis)
          if (retryPolicy === 'entry-asset' && operation === 'asset-by-symbol') {
            const notBefore = yield* Ref.get(assetReadNotBefore)
            if ((yield* Clock.currentTimeMillis) < notBefore)
              return yield* new BrokerReadError({
                operation,
                kind: BrokerReadErrorKind.RateLimited,
                message: 'Alpaca asset lookup deferred until the broker quota resets',
                retryable: true,
                retryNotBefore: utcInstantFromEpochMillis(notBefore),
              })
          }
          const nestedOrders = operation === 'orders' && url.searchParams.get('nested') === 'true'
          const request = HttpClientRequest.get(url, {
            acceptJson: true,
            headers: {
              ...(nestedOrders ? { 'accept-encoding': 'gzip' } : {}),
              'APCA-API-KEY-ID': key,
              'APCA-API-SECRET-KEY': secret,
            },
          })
          const executeHeaders =
            client === undefined
              ? executeMarketCalendarHeaders(
                  baseClient,
                  request,
                  timeoutMs,
                  connection.retryAttempts,
                  observeAttempt,
                  flushInterruptedAttempt,
                )
              : client.execute(request)
          const response = yield* executeHeaders.pipe(
            Effect.tapError((cause) =>
              Effect.sync(() => {
                if (
                  Cause.isTimeoutError(cause) ||
                  (HttpClientError.isHttpClientError(cause) && isHeaderTimeout(cause))
                ) {
                  headerBudgetTimedOut = true
                }
              }),
            ),
            withBrokerTransportDiagnostics(operation),
            withObservedStage('bayn.alpaca.read.headers', { dependency: 'alpaca', operation, diagnosticOnly: true }),
            Effect.mapError((cause) =>
              Cause.isTimeoutError(cause)
                ? timeoutError(operation, timeoutMs, cause, sensitiveValues)
                : transportError(operation, cause, sensitiveValues),
            ),
          )
          const retryNotBefore =
            retryPolicy === 'entry-asset' && operation === 'asset-by-symbol' && response.status === 429
              ? yield* Clock.currentTimeMillis.pipe(
                  Effect.flatMap((now) =>
                    Ref.updateAndGet(assetReadNotBefore, (current) =>
                      Math.max(current, brokerReadBackoffUntil(response, now)),
                    ),
                  ),
                  Effect.tap(() => invalidateEntryCache),
                  Effect.map(utcInstantFromEpochMillis),
                )
              : undefined
          if (
            retryPolicy === 'entry-asset' &&
            operation === 'asset-by-symbol' &&
            response.status >= 200 &&
            response.status < 300
          ) {
            const now = yield* Clock.currentTimeMillis
            const reserveUntil = entryAssetReserveCooldownUntil(response, now)
            if (reserveUntil > now) {
              yield* Ref.update(assetReadNotBefore, (current) => Math.max(current, reserveUntil))
            }
          }
          const headers = yield* decodeResponseHeaders(response).pipe(
            Effect.mapError((cause) =>
              invalidResponse({
                operation,
                message: `Alpaca ${operation} response headers are invalid`,
                evidence: { status: response.status },
                cause,
              }),
            ),
          )
          const compressed = nestedOrders && response.headers['content-encoding']?.toLowerCase() === 'gzip'
          const bodyClock = yield* Clock.Clock
          const bodyStartedNanos = bodyClock.monotonicTimeNanosUnsafe()
          const raw = yield* (compressed ? gzipOrderPage(response) : response.json).pipe(
            Effect.onExit((exit) =>
              Effect.gen(function* () {
                const elapsedSeconds = Math.max(
                  0,
                  Number(bodyClock.monotonicTimeNanosUnsafe() - bodyStartedNanos) / 1_000_000_000,
                )
                if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) {
                  pendingInterruptedBodySeconds = elapsedSeconds
                  return
                }
                yield* recordAlpacaReadPhaseDuration({
                  operation,
                  retryPolicy: effectiveRetryPolicy,
                  window: readWindow,
                  phase: AlpacaReadTimingPhase.Body,
                  outcome: Exit.isSuccess(exit) ? 'succeeded' : 'failed',
                  durationSeconds: elapsedSeconds,
                })
              }).pipe(Effect.ignoreCause),
            ),
            withObservedStage('bayn.alpaca.read.body', { dependency: 'alpaca', operation, diagnosticOnly: true }),
            Effect.mapError((cause) =>
              invalidResponse({
                operation,
                message: `Alpaca ${operation} response body is not valid JSON`,
                evidence: { status: response.status, requestId: headers['x-request-id'] },
                cause,
              }),
            ),
          )
          const contentHash = yield* Effect.fromResult(
            Result.mapError(canonicalHashV1Result(raw), (failure) =>
              contractFailure({
                reason: 'CANONICAL_HASH',
                message: `Alpaca ${operation} response cannot be canonically hashed: ${renderCanonicalJsonFailure(failure)}`,
                facts: { field: 'response.body', actual: failure.path },
              }),
            ),
          ).pipe(
            Effect.mapError((cause) =>
              invalidResponse({
                operation,
                message: `Alpaca ${operation} response cannot be canonically hashed`,
                evidence: { status: response.status, requestId: headers['x-request-id'] },
                cause,
              }),
            ),
          )
          const observedAt = yield* currentUtcInstant
          const evidence = yield* Effect.fromResult(
            responseEvidenceResult(headers, response.status, contentHash, observedAt),
          ).pipe(
            Effect.mapError((cause) =>
              invalidResponse({
                operation,
                message: `Alpaca ${operation} rate-limit metadata is invalid`,
                evidence: { status: response.status, requestId: headers['x-request-id'], contentHash, observedAt },
                cause,
              }),
            ),
          )

          if (response.status < 200 || response.status >= 300) {
            const failure = yield* Effect.fromResult(decodeErrorResponse(raw)).pipe(
              Effect.mapError((cause) =>
                invalidResponse({
                  operation,
                  message: `Alpaca ${operation} error response is invalid`,
                  evidence,
                  cause,
                }),
              ),
            )
            return yield* statusError(
              operation,
              response.status,
              evidence.requestId,
              contentHash,
              evidence.observedAt,
              failure.code,
              failure.message,
              retryNotBefore,
            )
          }

          const value = yield* Effect.fromResult(decoder(raw)).pipe(
            Effect.tapError((cause) => {
              if (operation !== 'positions' || cause instanceof BrokerReadContractFailure) return Effect.void
              const diagnostic = positionDecodeDiagnostic(cause, raw)
              const annotations = {
                'broker.decode_field': diagnostic.field,
                'broker.decode_issue': diagnostic.issue,
                'broker.decode_expected_type': diagnostic.expectedType,
                'broker.decode_actual_type': diagnostic.actualType,
              }
              return Effect.annotateCurrentSpan(annotations).pipe(
                Effect.andThen(
                  Effect.logWarning('Broker positions response schema rejected').pipe(Effect.annotateLogs(annotations)),
                ),
                // Optional telemetry cannot replace the provider rejection; cancellation must still interrupt.
                Effect.catchCause((cause) => (Cause.hasInterrupts(cause) ? Effect.failCause(cause) : Effect.void)),
              )
            }),
            Effect.mapError((cause) =>
              invalidResponse({
                operation,
                message: `Alpaca ${operation} response body does not match its schema`,
                evidence,
                cause,
              }),
            ),
          )
          yield* Effect.annotateCurrentSpan({
            ...(nestedOrders ? { 'broker.order_page.gzip': compressed } : {}),
            'broker.request_id': evidence.requestId,
            'broker.status': evidence.status,
            'broker.content_hash': evidence.contentHash,
          })
          const diagnostic =
            connection.identity.environment === BrokerEnvironment.Sandbox
              ? projectReadDiagnostic(operation, raw)
              : undefined
          return { value, evidence, ...(diagnostic === undefined ? {} : { diagnostic }) }
        }).pipe(
          Effect.timeout(timeoutMs),
          Effect.mapError((cause) =>
            cause instanceof BrokerReadError
              ? cause
              : Cause.isTimeoutError(cause)
                ? timeoutError(operation, timeoutMs, cause, sensitiveValues)
                : transportError(operation, cause, sensitiveValues),
          ),
          Effect.onExit((exit) =>
            Effect.gen(function* () {
              const interrupted = Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
              const error = Exit.isFailure(exit) ? Option.getOrUndefined(Cause.findErrorOption(exit.cause)) : undefined
              const internalTimeout =
                error instanceof BrokerReadError &&
                (error.kind === BrokerReadErrorKind.Timeout ||
                  (error.kind === BrokerReadErrorKind.Transport && headerBudgetTimedOut))
              yield* flushInterruptedAttempt(
                internalTimeout
                  ? AlpacaReadAttemptOutcome.HeaderTimeout
                  : interrupted
                    ? AlpacaReadAttemptOutcome.Interrupted
                    : AlpacaReadAttemptOutcome.TransportError,
                interrupted ? 'interrupted' : 'failed',
              )
              if (pendingInterruptedBodySeconds !== undefined) {
                const bodySeconds = pendingInterruptedBodySeconds
                pendingInterruptedBodySeconds = undefined
                yield* recordAlpacaReadPhaseDuration({
                  operation,
                  retryPolicy: effectiveRetryPolicy,
                  window: readWindow,
                  phase: AlpacaReadTimingPhase.Body,
                  outcome: interrupted ? 'interrupted' : 'failed',
                  durationSeconds: bodySeconds,
                })
              }
              const readOutcome = Exit.isSuccess(exit)
                ? attemptCount > 1
                  ? AlpacaReadOutcome.Recovered
                  : AlpacaReadOutcome.Succeeded
                : interrupted
                  ? AlpacaReadOutcome.Interrupted
                  : AlpacaReadOutcome.Failed
              const failureKind =
                readOutcome === AlpacaReadOutcome.Failed
                  ? classifyAlpacaReadFailureKind(error)
                  : AlpacaReadFailureKind.None
              yield* recordAlpacaReadOutcome({
                operation,
                retryPolicy: effectiveRetryPolicy,
                window: readWindow,
                outcome: readOutcome,
                failureKind,
              })
              yield* Effect.annotateCurrentSpan({
                'broker.operation': operation,
                'broker.read.failure_kind': failureKind,
                'broker.read.window': readWindow,
                'broker.read.retry_policy': effectiveRetryPolicy,
                'broker.read.attempts': attemptCount,
                'broker.read.isolated_retry_used': isolatedRetryUsed,
                'broker.read.outcome': readOutcome,
              })
            }).pipe(Effect.ignoreCause),
          ),
          Effect.provideService(Headers.CurrentRedactedNames, redactedHeaders),
          withObservedStage('bayn.alpaca.read', { dependency: 'alpaca', operation }),
          Effect.annotateLogs({ operation }),
          Effect.withSpan('broker.read', { attributes: { 'broker.system': 'alpaca', 'broker.operation': operation } }),
        )
      })
    }

    const readAccountWithBody = (options?: { readonly timeoutMs?: number; readonly retryPolicy?: RetryPolicy }) =>
      readResponse(
        'account',
        accountUrl(connection),
        (body) => Result.map(decodeAccount(body), (account) => ({ account, body })),
        options,
      ).pipe(
        Effect.flatMap((result) => {
          const normalized = normalizeAccountResult(
            result.value.account,
            connection.expectedAccountId,
            result.evidence.observedAt,
          )
          if (Result.isFailure(normalized) && normalized.failure.reason === 'ACCOUNT_BINDING') {
            return Effect.fail(
              new BrokerReadError({
                operation: 'account',
                kind: BrokerReadErrorKind.AccountMismatch,
                message: `Alpaca credential resolved account ${result.value.account.id}, expected ${connection.expectedAccountId}`,
                retryable: false,
                status: result.evidence.status,
                requestId: result.evidence.requestId,
                contentHash: result.evidence.contentHash,
                observedAt: result.evidence.observedAt,
                cause: normalized.failure,
              }),
            )
          }
          return normalizeRead('account', result.evidence, normalized).pipe(
            Effect.tap(() => observeDiagnostic(result.diagnostic, result.evidence)),
            Effect.map((read) => ({ ...read, body: result.value.body })),
          )
        }),
      )
    const accountWithBody = readAccountWithBody()
    const account = accountWithBody.pipe(Effect.map(({ body: _body, ...read }) => read))
    const entryEligibilityAccount = readAccountWithBody({
      retryPolicy: 'entry-asset',
      timeoutMs: Math.min(connection.operationTimeoutMs, entryAssetTimeoutMs),
    }).pipe(Effect.map(({ body: _body, ...read }) => read))
    const submitAuthorizationAccount = readAccountWithBody({
      retryPolicy: 'submit-authorization',
    }).pipe(Effect.map(({ body: _body, ...read }) => read))

    const readAccountConfiguration = (options?: { readonly timeoutMs?: number; readonly retryPolicy?: RetryPolicy }) =>
      readResponse(
        'account-configuration',
        accountConfigurationUrl(connection),
        decodeAccountConfiguration,
        options,
      ).pipe(
        Effect.flatMap((result) =>
          normalizeRead(
            'account-configuration',
            result.evidence,
            normalizeAccountConfigurationResult(result.value, result.evidence.observedAt),
          ),
        ),
      )
    const accountConfiguration = readAccountConfiguration()
    const entryEligibilityAccountConfiguration = readAccountConfiguration({
      retryPolicy: 'entry-asset',
      timeoutMs: Math.min(connection.operationTimeoutMs, entryAssetTimeoutMs),
    })
    const submitAuthorizationAccountConfiguration = readAccountConfiguration({
      retryPolicy: 'submit-authorization',
    })

    const positions = readResponse('positions', positionsUrl(connection), decodePositions).pipe(
      Effect.flatMap((result) =>
        normalizeRead(
          'positions',
          result.evidence,
          normalizePositionsResult(result.value, connection.expectedAccountId, result.evidence.observedAt),
        ),
      ),
    )

    const assetBySymbol = (symbol: string, purpose: AssetReadPurpose) =>
      decodeInput('asset-by-symbol', decodeAssetSymbol, symbol, 'invalid Alpaca asset symbol').pipe(
        Effect.flatMap((decoded) =>
          readResponse('asset-by-symbol', assetBySymbolUrl(connection, decoded), decodeAsset, {
            retryPolicy:
              purpose === AssetReadPurpose.EntryEligibility
                ? 'entry-asset'
                : purpose === AssetReadPurpose.ExecutionAuthorization
                  ? 'submit-authorization'
                  : 'ordinary',
            ...(purpose === AssetReadPurpose.EntryEligibility
              ? { timeoutMs: Math.min(connection.operationTimeoutMs, entryAssetTimeoutMs) }
              : {}),
          }).pipe(Effect.map((result) => ({ decoded, result }))),
        ),
        Effect.flatMap(({ decoded, result }) =>
          normalizeRead(
            'asset-by-symbol',
            result.evidence,
            normalizeAssetResult(result.value, decoded, result.evidence.observedAt),
          ),
        ),
      )

    const marketCalendar = (query: MarketCalendarQuery) =>
      decodeInput('market-calendar', decodeMarketCalendarQuery, query, 'invalid Alpaca market calendar query').pipe(
        Effect.flatMap((decoded) =>
          readResponse('market-calendar', marketCalendarUrl(connection, decoded), decodeMarketCalendar, {
            timeoutMs: Math.min(connection.operationTimeoutMs, marketCalendarTimeoutMs),
          }).pipe(Effect.map((result) => ({ decoded, result }))),
        ),
        Effect.flatMap(({ decoded, result }) =>
          normalizeRead('market-calendar', result.evidence, normalizeMarketCalendarResult(result.value, decoded)),
        ),
      )

    const orders = (query: OrdersQuery = {}) =>
      decodeInput('orders', decodeOrdersQuery, query, 'invalid Alpaca orders query').pipe(
        Effect.flatMap((decoded) =>
          readResponse('orders', ordersUrl(connection, decoded), decodeOrders, {
            retryPolicy:
              decoded.status === OrderCollection.All &&
              decoded.direction === SortDirection.Descending &&
              decoded.until !== undefined
                ? 'order-history'
                : 'ordinary',
          }),
        ),
        Effect.flatMap((result) =>
          normalizeRead(
            'orders',
            result.evidence,
            normalizeOrdersResult(result.value, connection.expectedAccountId, result.evidence.observedAt),
          ),
        ),
      )

    const orderById = (orderId: string) =>
      decodeInput('order-by-id', decodeOrderId, orderId, 'invalid Alpaca order ID').pipe(
        Effect.flatMap((decoded) => readResponse('order-by-id', orderByIdUrl(connection, decoded), decodeOrder)),
        Effect.flatMap((result) =>
          normalizeRead(
            'order-by-id',
            result.evidence,
            normalizeOrderResult(result.value, connection.expectedAccountId, result.evidence.observedAt),
          ),
        ),
      )

    const orderByClientId = (clientOrderId: string) =>
      decodeInput(
        'order-by-client-id',
        decodeExternalClientOrderId,
        clientOrderId,
        'invalid Alpaca client order ID',
      ).pipe(
        Effect.flatMap((decoded) =>
          readResponse('order-by-client-id', orderByClientIdUrl(connection, decoded), decodeOrder),
        ),
        Effect.flatMap((result) =>
          normalizeRead(
            'order-by-client-id',
            result.evidence,
            normalizeOrderResult(result.value, connection.expectedAccountId, result.evidence.observedAt),
          ),
        ),
      )

    const fillActivities = (query: FillActivitiesQuery = {}) =>
      decodeInput('fill-activities', decodeFillActivitiesQuery, query, 'invalid Alpaca fill activities query').pipe(
        Effect.flatMap((decoded) => {
          const request = fillActivitiesRequest(connection, decoded)
          return readResponse('fill-activities', request.url, decodeFillActivities).pipe(
            Effect.map((result) => ({ result, pageSize: request.pageSize })),
          )
        }),
        Effect.flatMap(({ pageSize, result }) =>
          Effect.fromResult(normalizeFillActivitiesResult(result.value, connection.expectedAccountId)).pipe(
            Effect.map((items) => {
              const lastItem = items.at(-1)
              return {
                value: {
                  items,
                  ...(items.length === pageSize && lastItem !== undefined
                    ? { nextPageToken: lastItem.activityId }
                    : {}),
                },
                evidence: result.evidence,
              }
            }),
            Effect.mapError((cause) =>
              invalidResponse({
                operation: 'fill-activities',
                message: 'Alpaca fill-activities response violates the Bayn read contract',
                evidence: result.evidence,
                cause,
              }),
            ),
          ),
        ),
      )

    const feeActivities = (query: FeeActivitiesQuery = {}) =>
      decodeInput('fee-activities', decodeFeeActivitiesQuery, query, 'invalid Alpaca fee activities query').pipe(
        Effect.flatMap((decoded) => {
          const request = feeActivitiesRequest(connection, decoded)
          return readResponse('fee-activities', request.url, decodeFeeActivities).pipe(
            Effect.map((result) => ({ result, pageSize: request.pageSize })),
          )
        }),
        Effect.flatMap(({ pageSize, result }) =>
          Effect.fromResult(normalizeFeeActivitiesResult(result.value, connection.expectedAccountId)).pipe(
            Effect.tap(() => observeDiagnostic(result.diagnostic, result.evidence)),
            Effect.map((items) => {
              const lastItem = items.at(-1)
              return {
                value: {
                  items,
                  ...(items.length === pageSize && lastItem !== undefined
                    ? { nextPageToken: lastItem.activityId }
                    : {}),
                },
                evidence: result.evidence,
              }
            }),
            Effect.mapError((cause) =>
              invalidResponse({
                operation: 'fee-activities',
                message: 'Alpaca fee-activities response violates the Bayn read contract',
                evidence: result.evidence,
                cause,
              }),
            ),
          ),
        ),
      )

    const nonTradeActivityStatement = Effect.fn('bayn.alpaca.non-trade-activity-statement')(function* (window: {
      readonly after: string
      readonly until: string
    }) {
      const operation = 'non-trade-activities'
      const bounds = yield* decodeInput(operation, decodeNonTradeActivityWindow, window, 'Invalid activity window')
      const now = yield* currentUtcInstant
      if (connection.environment !== BrokerEnvironment.Sandbox || bounds.until > now) {
        return yield* invalidRequest(operation, 'Financial activity capture requires a historical PAPER window', null)
      }
      const verifiedAccount = yield* accountWithBody
      const readDirection = (direction: SortDirection) =>
        Effect.gen(function* () {
          const pages = []
          const seen = new Set<string>()
          let pageToken: string | undefined
          for (let index = 0; index < 100; index++) {
            const request = fillActivitiesRequest(connection, {
              ...bounds,
              direction,
              ...(pageToken === undefined ? {} : { pageToken }),
            })
            request.url.pathname = '/v2/account/activities'
            request.url.searchParams.set('category', 'non_trade_activity')
            const { value, evidence } = yield* readResponse(operation, request.url, decodeNonTradeActivityPage)
            for (const row of value.rows) {
              if (seen.has(row.id) || !nonTradeActivityInScope(row, verifiedAccount.value.id, bounds)) {
                return yield* invalidResponse({
                  operation,
                  message: 'Alpaca returned an out-of-scope or repeated activity',
                  evidence,
                })
              }
              seen.add(row.id)
            }
            pages.push({ pageToken: pageToken ?? null, evidence, body: value.body })
            const lastItem = value.rows.at(-1)
            if (lastItem === undefined) return pages
            pageToken = lastItem.id
          }
          return yield* invalidResponse({
            operation,
            message: 'Alpaca non-trade activity pagination exceeded its bound',
          })
        })
      const firstPass = yield* readDirection(SortDirection.Ascending)
      const secondPass = yield* readDirection(SortDirection.Descending)
      const statement = yield* Schema.decodeUnknownEffect(NonTradeActivityStatementSchema)({
        schemaVersion: 'bayn.alpaca-non-trade-activity-statement.v2' as const,
        accountIdentityHash: connection.identity.identityHash,
        window: bounds,
        accountRead: verifiedAccount.evidence,
        accountBody: verifiedAccount.body,
        firstPass,
        secondPass,
        observedAt: yield* currentUtcInstant,
      }).pipe(
        Effect.mapError(() =>
          invalidResponse({ operation, message: 'Alpaca activity statement has invalid structure' }),
        ),
      )
      yield* Effect.fromResult(verifyNonTradeActivityStatement(statement, verifiedAccount.value.id)).pipe(
        Effect.mapError((message) => invalidResponse({ operation, message })),
      )
      return statement
    })

    const read = {
      account,
      accountConfiguration,
      assetBySymbol,
      positions,
      orders,
      orderById,
      orderByClientId,
      fillActivities,
      feeActivities,
      marketCalendar,
      nonTradeActivityStatement,
    } satisfies BrokerReadShape & { readonly nonTradeActivityStatement: typeof nonTradeActivityStatement }
    const entryEligibilityCache = makeEntryEligibilityCache({
      assetBySymbol: (symbol) => assetBySymbol(symbol, AssetReadPurpose.EntryEligibility),
      account: entryEligibilityAccount,
      accountConfiguration: entryEligibilityAccountConfiguration,
    })
    invalidateEntryCache = entryEligibilityCache.invalidate
    entryAssetCooldownSlot.attach(read, checkEntryAssetCooldown)
    entryEligibilityCacheSlot.attach(read, entryEligibilityCache)
    fastAccountReadersSlot.attach(read, {
      entryEligibilityAccount,
      entryEligibilityAccountConfiguration,
      submitAuthorizationAccount,
      submitAuthorizationAccountConfiguration,
    })
    return read
  })
