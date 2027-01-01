import { isNativeError } from 'node:util/types'
import { Effect, Metric } from 'effect'

import { BrokerPollFailureReason, BrokerReadErrorKind, type BrokerReadOperation } from './failures'

const quarterHourMs = 15 * 60 * 1_000
const quarterHourFirstWindowMs = 90 * 1_000

export enum QuarterHourWindow {
  First90s = 'first_90s',
  Outside = 'outside',
}

export const classifyQuarterHourWindow = (epochMillis: number): QuarterHourWindow => {
  if (!Number.isFinite(epochMillis)) return QuarterHourWindow.Outside
  const offsetMs = ((epochMillis % quarterHourMs) + quarterHourMs) % quarterHourMs
  return offsetMs < quarterHourFirstWindowMs ? QuarterHourWindow.First90s : QuarterHourWindow.Outside
}

export type AlpacaReadRetryPolicy =
  | 'ordinary'
  | 'order-history'
  | 'entry-asset'
  | 'submit-authorization'
  | 'market-calendar'
export type AlpacaReadPool = 'primary' | 'isolated'

export enum AlpacaReadAttemptOutcome {
  Succeeded = 'succeeded',
  HeaderTimeout = 'header_timeout',
  TransportError = 'transport_error',
  RateLimited = 'rate_limited',
  TransientStatus = 'transient_status',
  HttpError = 'http_error',
  Interrupted = 'interrupted',
  Defect = 'defect',
}

export enum AlpacaReadOutcome {
  Succeeded = 'succeeded',
  Recovered = 'recovered',
  Failed = 'failed',
  Interrupted = 'interrupted',
}

export enum AlpacaReadFailureKind {
  None = 'none',
  Transport = 'transport',
  Timeout = 'timeout',
  RateLimited = 'rate_limited',
  Server = 'server',
  InvalidResponse = 'invalid_response',
  Auth = 'auth',
  HttpStatus = 'http_status',
  Other = 'other',
}

export enum AlpacaReadTimingPhase {
  PreDispatch = 'pre_dispatch',
  ResponseWait = 'response_wait',
  Headers = 'headers',
  Body = 'body',
}

export type AlpacaReadPhaseOutcome = 'succeeded' | 'failed' | 'interrupted'

export enum BrokerObservationCaptureOutcome {
  Published = 'published',
  Invalidated = 'invalidated',
  CaptureFailed = 'capture_failed',
  PublicationFailed = 'publication_failed',
  NotStarted = 'not_started',
  Interrupted = 'interrupted',
  Defect = 'defect',
}

export enum BrokerObservationCaptureFailureReason {
  None = 'none',
  SnapshotRejected = 'snapshot_rejected',
  PollDeadline = 'poll_deadline',
  AcquisitionDeadline = 'acquisition_deadline',
  Transport = 'transport',
  Timeout = 'timeout',
  RateLimited = 'rate_limited',
  Server = 'server',
  InvalidResponse = 'invalid_response',
  Auth = 'auth',
  Publication = 'publication',
  ExpiredUnusedTicket = 'expired_unused_ticket',
  Interrupted = 'interrupted',
  Defect = 'defect',
  Other = 'other',
}

const allowedBrokerReadOperations: ReadonlySet<string> = new Set<BrokerReadOperation>([
  'configuration',
  'proxy',
  'preflight',
  'account',
  'account-configuration',
  'positions',
  'orders',
  'order-by-id',
  'order-by-client-id',
  'fill-activities',
  'fee-activities',
  'non-trade-activities',
  'asset-by-symbol',
  'market-calendar',
])

const alpacaReadAttemptsTotal = Metric.counter('bayn_alpaca_read_attempts_total', {
  description: 'Total Alpaca GET read attempts partitioned by operation, retry policy, pool, window, and outcome.',
  incremental: true,
})

const alpacaReadsTotal = Metric.counter('bayn_alpaca_reads_total', {
  description: 'Total logical Alpaca GET reads partitioned by operation, retry policy, window, outcome, and failure.',
  incremental: true,
})

const alpacaReadPhaseDurationSeconds = Metric.histogram('bayn_alpaca_read_phase_duration_seconds', {
  description: 'Elapsed wall time of Alpaca GET read phases partitioned by window and outcome.',
  // The native OTLP exporter expects the final bucket to be the unbounded overflow bucket.
  boundaries: Metric.boundariesFromIterable([0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 15, 30]),
})

const brokerObservationCapturesTotal = Metric.counter('bayn_broker_observation_captures_total', {
  description:
    'Terminal outcomes for broker observation captures and expired unused tickets partitioned by quarter-hour window.',
  incremental: true,
})

const brokerObservationCaptureDurationSeconds = Metric.histogram('bayn_broker_observation_capture_duration_seconds', {
  description: 'Elapsed duration for broker observation captures and expired unused tickets by quarter-hour window.',
  // The native OTLP exporter expects the final bucket to be the unbounded overflow bucket.
  boundaries: Metric.boundariesFromIterable([0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 15, 30, 60]),
})

const ownDataProperty = (value: unknown, key: string): unknown => {
  if (!isNativeError(value)) return undefined
  try {
    return Object.getOwnPropertyDescriptor(value, key)?.value
  } catch {
    return undefined
  }
}

export const classifyAttemptResponseOutcome = (status: number): AlpacaReadAttemptOutcome => {
  if (status >= 200 && status < 300) return AlpacaReadAttemptOutcome.Succeeded
  if (status === 429) return AlpacaReadAttemptOutcome.RateLimited
  if (status === 408 || status === 425 || status === 500 || status === 502 || status === 503 || status === 504) {
    return AlpacaReadAttemptOutcome.TransientStatus
  }
  return AlpacaReadAttemptOutcome.HttpError
}

export const classifyAlpacaReadFailureKind = (error: unknown): AlpacaReadFailureKind => {
  const kind = ownDataProperty(error, 'kind')
  if (typeof kind !== 'string') return AlpacaReadFailureKind.Other
  switch (kind) {
    case BrokerReadErrorKind.Transport:
      return AlpacaReadFailureKind.Transport
    case BrokerReadErrorKind.Timeout:
      return AlpacaReadFailureKind.Timeout
    case BrokerReadErrorKind.RateLimited:
      return AlpacaReadFailureKind.RateLimited
    case BrokerReadErrorKind.Server:
      return AlpacaReadFailureKind.Server
    case BrokerReadErrorKind.InvalidResponse:
      return AlpacaReadFailureKind.InvalidResponse
    case BrokerReadErrorKind.Authentication:
    case BrokerReadErrorKind.Forbidden:
    case BrokerReadErrorKind.AccountMismatch:
      return AlpacaReadFailureKind.Auth
    case BrokerReadErrorKind.NotFound:
    case BrokerReadErrorKind.HttpStatus:
      return AlpacaReadFailureKind.HttpStatus
    default:
      return AlpacaReadFailureKind.Other
  }
}

export const classifyBrokerCaptureFailure = (
  error: unknown,
): { readonly failureReason: BrokerObservationCaptureFailureReason; readonly operation: string } => {
  const rawOperation = ownDataProperty(error, 'operation')
  const operation =
    typeof rawOperation === 'string' && allowedBrokerReadOperations.has(rawOperation) ? rawOperation : 'unknown'
  const pollReason = ownDataProperty(error, 'pollFailureReason')
  if (typeof pollReason === 'string') {
    switch (pollReason) {
      case BrokerPollFailureReason.SnapshotRejected:
        return { failureReason: BrokerObservationCaptureFailureReason.SnapshotRejected, operation }
      case BrokerPollFailureReason.PollDeadline:
        return { failureReason: BrokerObservationCaptureFailureReason.PollDeadline, operation }
      case BrokerPollFailureReason.AcquisitionDeadline:
        return { failureReason: BrokerObservationCaptureFailureReason.AcquisitionDeadline, operation }
    }
  }
  const kind = ownDataProperty(error, 'kind')
  if (typeof kind !== 'string') return { failureReason: BrokerObservationCaptureFailureReason.Other, operation }
  switch (kind) {
    case BrokerReadErrorKind.Transport:
      return { failureReason: BrokerObservationCaptureFailureReason.Transport, operation }
    case BrokerReadErrorKind.Timeout:
      return { failureReason: BrokerObservationCaptureFailureReason.Timeout, operation }
    case BrokerReadErrorKind.RateLimited:
      return { failureReason: BrokerObservationCaptureFailureReason.RateLimited, operation }
    case BrokerReadErrorKind.Server:
      return { failureReason: BrokerObservationCaptureFailureReason.Server, operation }
    case BrokerReadErrorKind.InvalidResponse:
      return { failureReason: BrokerObservationCaptureFailureReason.InvalidResponse, operation }
    case BrokerReadErrorKind.Authentication:
    case BrokerReadErrorKind.Forbidden:
    case BrokerReadErrorKind.AccountMismatch:
      return { failureReason: BrokerObservationCaptureFailureReason.Auth, operation }
    default:
      return { failureReason: BrokerObservationCaptureFailureReason.Other, operation }
  }
}

const safeDurationSeconds = (durationSeconds: number): number | undefined =>
  Number.isFinite(durationSeconds) ? Math.max(0, durationSeconds) : undefined

export const recordAlpacaReadAttempt = (input: {
  readonly operation: BrokerReadOperation
  readonly retryPolicy: AlpacaReadRetryPolicy
  readonly pool: AlpacaReadPool
  readonly window: QuarterHourWindow
  readonly outcome: AlpacaReadAttemptOutcome
}): Effect.Effect<void> =>
  Metric.update(
    alpacaReadAttemptsTotal.pipe(
      Metric.withAttributes({
        namespace: 'bayn',
        operation: input.operation,
        retry_policy: input.retryPolicy,
        pool: input.pool,
        window: input.window,
        outcome: input.outcome,
      }),
    ),
    1,
  ).pipe(Effect.ignoreCause)

export const recordAlpacaReadOutcome = (input: {
  readonly operation: BrokerReadOperation
  readonly retryPolicy: AlpacaReadRetryPolicy
  readonly window: QuarterHourWindow
  readonly outcome: AlpacaReadOutcome
  readonly failureKind: AlpacaReadFailureKind
}): Effect.Effect<void> =>
  Metric.update(
    alpacaReadsTotal.pipe(
      Metric.withAttributes({
        namespace: 'bayn',
        operation: input.operation,
        retry_policy: input.retryPolicy,
        window: input.window,
        outcome: input.outcome,
        failure_kind: input.failureKind,
      }),
    ),
    1,
  ).pipe(Effect.ignoreCause)

export const recordAlpacaReadPhaseDuration = (input: {
  readonly operation: BrokerReadOperation
  readonly retryPolicy: AlpacaReadRetryPolicy
  readonly window: QuarterHourWindow
  readonly phase: AlpacaReadTimingPhase
  readonly outcome: AlpacaReadPhaseOutcome
  readonly durationSeconds: number
}): Effect.Effect<void> => {
  const clamped = safeDurationSeconds(input.durationSeconds)
  if (clamped === undefined) return Effect.void
  return Metric.update(
    alpacaReadPhaseDurationSeconds.pipe(
      Metric.withAttributes({
        namespace: 'bayn',
        operation: input.operation,
        retry_policy: input.retryPolicy,
        window: input.window,
        phase: input.phase,
        outcome: input.outcome,
      }),
    ),
    clamped,
  ).pipe(Effect.ignoreCause)
}

export const recordBrokerObservationCaptureOutcome = (input: {
  readonly window: QuarterHourWindow
  readonly outcome: BrokerObservationCaptureOutcome
  readonly failureReason: BrokerObservationCaptureFailureReason
  readonly operation: string
  readonly durationSeconds: number
}): Effect.Effect<void> => {
  const clamped = safeDurationSeconds(input.durationSeconds)
  const count = Metric.update(
    brokerObservationCapturesTotal.pipe(
      Metric.withAttributes({
        namespace: 'bayn',
        window: input.window,
        outcome: input.outcome,
        failure_reason: input.failureReason,
        operation: input.operation,
      }),
    ),
    1,
  )
  const duration =
    clamped === undefined
      ? Effect.void
      : Metric.update(
          brokerObservationCaptureDurationSeconds.pipe(
            Metric.withAttributes({
              namespace: 'bayn',
              window: input.window,
              outcome: input.outcome,
            }),
          ),
          clamped,
        )
  return count.pipe(Effect.andThen(duration), Effect.ignoreCause)
}
