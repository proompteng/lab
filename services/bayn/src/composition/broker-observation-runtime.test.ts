import { beforeAll, expect, test } from 'bun:test'
import { Effect, Result } from 'effect'

import { WriterFenceError, type WriterFenceService } from '../execution/writer-fence'
import {
  interruptedBrokerCaptureCooldownMs,
  runSourceEventProjectionWithFenceRetry,
} from './broker-observation-runtime'

interface RecoveryPayload {
  readonly first: string
  readonly recovered?: string
  readonly hints?: readonly string[]
  readonly acquisitions: number
  readonly disposedAfterFirst: number
  readonly disposed: number
  readonly captures: number
  readonly finalized: number
  readonly settlements: number
  readonly publications: number
  readonly metrics: string
  readonly logs: readonly { readonly message: unknown; readonly annotations: unknown }[]
  readonly snapshotReasons: readonly (string | null | undefined)[]
}
interface RuntimePayload {
  readonly poll?: { readonly _tag: string }
  readonly failed: boolean
  readonly settlements: number
  readonly mutationInvalidations: number
  readonly interruptedCaptures: readonly unknown[]
  readonly attemptsAtReturn: number
  readonly attemptsAfterReturn: number
  readonly persistenceTelemetry: { readonly loggerInherited: boolean; readonly tracerInherited: boolean }
  readonly brokerTelemetry: { readonly loggerInherited: boolean; readonly tracerInherited: boolean }
  readonly logs: readonly { readonly message: string; readonly annotations: Readonly<Record<string, unknown>> }[]
  readonly spans: readonly {
    readonly name: string
    readonly spanId: string
    readonly traceId: string
    readonly parentSpanId?: string
    readonly sourceRevision?: unknown
  }[]
}
interface ActivityPayload {
  readonly claimAtMs?: number
  readonly pollTag: string
  readonly activityEvidence: string | null
  readonly restFillCalls: number
  readonly publications: number
  readonly publishedPendingCashFeeCount: number | null
  readonly settlements: number
}
interface DisposalPayload {
  readonly mode: string
  readonly first?: string
  readonly second?: string
  readonly failedRecordedBeforeDisposeTimeout?: boolean
  readonly events?: readonly string[]
  readonly settlements?: number
  readonly publications?: number
  readonly acquisitions?: number
  readonly reservations?: number
  readonly probeNextPollNotBeforeMs?: number | null
  readonly restoredAllowanceMs?: number | null
  readonly preservedCutTimestamps?: boolean | null
  readonly pendingResult?: { readonly cycleId?: string; readonly nextPollNotBeforeMs?: number } | null
  readonly firstProofId?: string | null
  readonly secondProofId?: string | null
  readonly wrongClaimProofId?: string | null
  readonly pendingDiscoveryCallsAfterRetry?: number
  readonly pendingDiscoveryCalls?: number
  readonly capturesBeforeBackoffEnds?: number
  readonly capturesAfterBackoff?: number
  readonly pollTag?: string
}
interface PublicationPayload {
  readonly polls: readonly unknown[]
  readonly retainedCauses: readonly boolean[]
  readonly invalidations: number
  readonly publications: number
  readonly logs: readonly {
    readonly message: readonly string[]
    readonly annotations: Readonly<Record<string, unknown>>
  }[]
  readonly metrics: string
}
interface CaptureClaimPayload {
  readonly consistencyWait: unknown
  readonly consistencyDeadline: number
  readonly expired: { readonly captureNotStarted: { readonly expiredByMs: number } }
  readonly duplicate: unknown
  readonly replaced: unknown
  readonly reservation: { readonly captureId: string; readonly interruptedNotBeforeMs: number }
  readonly failures: readonly { readonly completion: string; readonly retry: unknown; readonly deadline: number }[]
  readonly attempts: number
  readonly claims: number
  readonly regression: string
  readonly regressionRetry: unknown
  readonly regressionDeadline: number
  readonly invalidations: number
  readonly logs: readonly {
    readonly message: readonly string[]
    readonly annotations: Readonly<Record<string, unknown>>
  }[]
  readonly metrics: string
}

const runSupportScript = async <T extends object>(
  script: string,
  args: readonly string[],
  prefix: string,
): Promise<T> => {
  const child = Bun.spawn(['bun', `${import.meta.dir}/${script}`, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  expect({ script, args, exitCode, stderr }).toEqual({ script, args, exitCode: 0, stderr: '' })
  const line = stdout.split('\n').find((value) => value.startsWith(prefix))
  if (line === undefined) throw new Error(`${script} returned no ${prefix}: ${stdout}`)
  return JSON.parse(line.slice(prefix.length)) as T
}

const recoveryModes = [
  'retryable',
  'timeout',
  'provider-timeout',
  'transport',
  'identity',
  'permission',
  'mixed',
  'defect',
  'interruption',
  'acquisition',
] as const
const runtimeModes = ['timeout', 'acquisition-deadline', 'invalid-response', 'defect', 'interruption'] as const
const activityModes = [
  'predecessor-revision',
  'ready',
  'db-failure',
  'handoff-arrives',
  'handoff-subsecond',
  'handoff-reconnect',
  'handoff-lost-after-claim',
  'handoff-expires',
  'handoff-no-successor',
  'handoff-short-timeout',
  'handoff-unverified',
  'handoff-ready',
  'handoff-session-changed',
  'handoff-stale',
  'handoff-absent',
  'handoff-incomplete',
  'handoff-missing-fees',
] as const

let recoveryBatch: Record<string, RecoveryPayload> = {}
let runtimeBatch: Record<string, RuntimePayload> = {}
let activityBatch: Record<string, ActivityPayload> = {}
let disposalBatch: Record<string, DisposalPayload> = {}
let publicationResult: PublicationPayload | undefined
let captureClaimResult: CaptureClaimPayload | undefined

beforeAll(async () => {
  const [rec, run, act, disp, pub, claim] = await Promise.all([
    runSupportScript<Record<string, RecoveryPayload>>(
      'broker-observation-recovery.test-support.ts',
      ['--batch', ...recoveryModes, 'retryable:outside', 'invalidated:first_90s'],
      'BROKER_RECOVERY_BATCH=',
    ),
    runSupportScript<Record<string, RuntimePayload>>(
      'broker-observation-runtime.test-support.ts',
      ['--batch', ...runtimeModes],
      'BROKER_POLL_BATCH=',
    ),
    runSupportScript<Record<string, ActivityPayload>>(
      'broker-observation-activity-fallback.test-support.ts',
      ['--batch', ...activityModes],
      'ACTIVITY_FALLBACK_BATCH=',
    ),
    runSupportScript<Record<string, DisposalPayload>>(
      'broker-observation-disposal-and-probe.test-support.ts',
      [
        '--batch',
        'hung-disposal',
        'probe-429',
        'probe-slow-cancel',
        'probe-stale-acceptance',
        'probe-late-request',
        'invalidated-allowance',
        'transport-no-allowance',
        'pending-probe-retry',
        'pending-permanent-reject',
        'pending-cancel-pair',
      ],
      'DISPOSAL_PROBE_BATCH=',
    ),
    runSupportScript<PublicationPayload>('broker-observation-publication.test-support.ts', [], 'PUBLICATION_RESULT='),
    runSupportScript<CaptureClaimPayload>(
      'broker-observation-capture-claim.test-support.ts',
      [],
      'CAPTURE_CLAIM_RESULT=',
    ),
  ])
  recoveryBatch = rec
  runtimeBatch = run
  activityBatch = act
  disposalBatch = disp
  publicationResult = pub
  captureClaimResult = claim
})

const captureMetricSum = (metrics: string, name: string, labels: Readonly<Record<string, string>>): number => {
  const lookaheads = Object.entries(labels)
    .map(([key, value]) => `(?=[^\\n]*${key}="${value}")`)
    .join('')
  const pattern = new RegExp(`^${name}\\{${lookaheads}[^\\n]*\\} ([0-9.eE+-]+)$`, 'gm')
  let total = 0
  for (const match of metrics.matchAll(pattern)) total += Number(match[1])
  return total
}
import { brokerActivitySessionEvidence, type AccountActivityCut } from '../broker/activities'
import { observationUnavailable } from '../broker/alpaca/observed-snapshot'
import { observedBrokerSnapshotFixture } from '../broker/alpaca/observed-snapshot.fixture'
import { ValkeyCacheError, ValkeyCacheInputError, ValkeyFailureCategory } from '../valkey-cache'
import { BrokerPollFailureReason } from '../broker/alpaca/failures'
import { type BrokerReadShape } from '../broker/alpaca/model'
import { OrderStatus } from '../execution/contracts'
import {
  FillActivityRelation,
  FillMismatchOrderRole,
  ReconciliationError,
  snapshotFailure,
} from '../reconciliation/broker-reconciler-model'
import {
  brokerPollFailureAnnotations,
  brokerPublicationFailureAnnotations,
  captureBrokerObservationWithActivity,
  type SandboxActivityBinding,
} from './broker-observation-runtime'

test.each([
  'retryable',
  'timeout',
  'provider-timeout',
  'transport',
  'identity',
  'permission',
  'mixed',
  'defect',
  'interruption',
  'acquisition',
] as const)('recovers a %s capture with the required session ownership and finalization', (mode) => {
  const result = recoveryBatch[mode]
  if (result === undefined) throw new Error(`Broker recovery worker returned no result for ${mode}`)
  const retained = mode === 'retryable'
  expect(result.first).toBe(mode === 'defect' || mode === 'interruption' ? 'Failed' : 'Unavailable')
  expect(result.recovered).toBe('Published')
  if (mode === 'transport') expect(result.hints).toEqual(['2026-11-09T14:20:00.000Z'])
  expect(result.publications).toBe(1)
  expect(result.acquisitions).toBe(retained ? 1 : 2)
  expect(result.disposedAfterFirst).toBe(retained || mode === 'acquisition' ? 0 : 1)
  expect(result.disposed).toBe(retained || mode === 'acquisition' ? 1 : 2)
  expect(result.captures).toBe(mode === 'acquisition' ? 1 : 2)
  expect(result.finalized).toBe(result.captures)
  expect(result.settlements).toBe(mode === 'defect' || mode === 'interruption' ? 0 : 1)
  if (mode === 'retryable') {
    expect(result.snapshotReasons).toEqual(['OpenProtectionChildTimeMismatch', null])
    expect(result.metrics).not.toContain('OpenProtectionChildTimeMismatch')
    expect(JSON.stringify(result.logs)).not.toContain('private')
    expect(result.logs).toContainEqual({
      message: ['Broker observation poll failed'],
      annotations: expect.objectContaining({
        'broker.failure_kind': 'SNAPSHOT_REJECTED',
        'broker.poll_failure_reason': 'SNAPSHOT_REJECTED',
        'broker.snapshot_failure_reason': 'OpenProtectionChildTimeMismatch',
      }),
    })
  }
  if (mode === 'timeout')
    expect(result.logs).toContainEqual({
      message: ['Broker observation poll failed'],
      annotations: expect.objectContaining({
        'broker.failure_kind': 'TIMEOUT',
        'broker.poll_failure_reason': 'POLL_DEADLINE',
      }),
    })
  const expectedFirstOutcome =
    mode === 'defect'
      ? { outcome: 'defect', failure_reason: 'defect' }
      : mode === 'interruption'
        ? { outcome: 'interrupted', failure_reason: 'interrupted' }
        : mode === 'retryable'
          ? { outcome: 'capture_failed', failure_reason: 'snapshot_rejected' }
          : mode === 'timeout'
            ? { outcome: 'capture_failed', failure_reason: 'poll_deadline' }
            : mode === 'provider-timeout' || mode === 'mixed' || mode === 'acquisition'
              ? { outcome: 'capture_failed', failure_reason: 'timeout' }
              : mode === 'transport'
                ? { outcome: 'capture_failed', failure_reason: 'transport' }
                : { outcome: 'capture_failed', failure_reason: 'auth' }
  expect(
    captureMetricSum(result.metrics, 'bayn_broker_observation_captures_total', {
      window: 'first_90s',
      ...expectedFirstOutcome,
    }),
  ).toBe(1)
  expect(
    captureMetricSum(result.metrics, 'bayn_broker_observation_captures_total', {
      window: 'first_90s',
      outcome: 'published',
      failure_reason: 'none',
    }),
  ).toBe(1)
  expect(
    captureMetricSum(result.metrics, 'bayn_broker_observation_capture_duration_seconds_count', {
      window: 'first_90s',
    }),
  ).toBe(2)
  expect(result.metrics).not.toContain('test-account')
  expect(result.metrics).not.toContain('first-capture')
  expect(result.metrics).not.toContain('second-capture')
})

test('capture metrics distinguish outside-window published and invalidated outcomes', () => {
  const outsideResult = recoveryBatch['retryable:outside']
  if (outsideResult === undefined) throw new Error('Outside worker returned no result')
  expect(
    captureMetricSum(outsideResult.metrics, 'bayn_broker_observation_captures_total', {
      window: 'outside',
      outcome: 'capture_failed',
      failure_reason: 'snapshot_rejected',
    }),
  ).toBe(1)
  expect(
    captureMetricSum(outsideResult.metrics, 'bayn_broker_observation_captures_total', {
      window: 'outside',
      outcome: 'published',
      failure_reason: 'none',
    }),
  ).toBe(1)

  const invResult = recoveryBatch['invalidated:first_90s']
  if (invResult === undefined) throw new Error('Invalidated worker returned no result')
  expect(invResult.first).toBe('Invalidated')
  expect(
    captureMetricSum(invResult.metrics, 'bayn_broker_observation_captures_total', {
      window: 'first_90s',
      outcome: 'invalidated',
      failure_reason: 'none',
    }),
  ).toBe(1)
})

test('snapshot diagnostics expose only direct typed reasons and allowlisted first-mismatch categories', () => {
  for (const reason of [
    'HistoryChanged',
    'ActivityVersionChanged',
    'FeeWitnessVersionChanged',
    'FeeAuthorityMismatch',
    'FillActivitiesPending',
    'FillOrderMissing',
    'AccountBaselineMissing',
    'TradingDayChanged',
  ] as const) {
    expect(
      brokerPollFailureAnnotations(
        observationUnavailable(
          'private wrapper',
          snapshotFailure(reason, 'private detail'),
          BrokerPollFailureReason.SnapshotRejected,
        ),
      ),
    ).toEqual({ 'broker.poll_failure_reason': 'SNAPSHOT_REJECTED', 'broker.snapshot_failure_reason': reason })
  }
  const cause = new ReconciliationError({
    operation: 'snapshot',
    message: 'private detail',
    failure: {
      _tag: 'Snapshot',
      reason: 'FillActivitiesPending',
      fillMismatch: {
        activityRelation: FillActivityRelation.BelowOrder,
        orderRole: FillMismatchOrderRole.Leg,
        orderStatus: OrderStatus.Filled,
      },
    },
  })
  const failure = observationUnavailable('private wrapper', cause, BrokerPollFailureReason.SnapshotRejected)
  expect(brokerPollFailureAnnotations(failure)).toEqual({
    'broker.poll_failure_reason': 'SNAPSHOT_REJECTED',
    'broker.snapshot_failure_reason': 'FillActivitiesPending',
    'broker.fill_activity_relation': 'FILLS_BELOW_ORDER',
    'broker.fill_mismatch_order_role': 'LEG',
    'broker.fill_mismatch_order_status': OrderStatus.Filled,
  })
  let reads = 0
  const getter = () => {
    reads++
    throw new Error('private getter')
  }
  Object.defineProperties(cause, { message: { get: getter }, cause: { get: getter } })
  const mismatch = cause.failure?._tag === 'Snapshot' ? cause.failure.fillMismatch : undefined
  if (mismatch === undefined) throw new Error('missing fixture diagnostic')
  Object.defineProperties(mismatch, {
    activityRelation: { value: 'private value' },
    orderRole: { get: getter },
    orderStatus: { value: 'private status' },
  })
  expect(brokerPollFailureAnnotations(failure)).toEqual({
    'broker.poll_failure_reason': 'SNAPSHOT_REJECTED',
    'broker.snapshot_failure_reason': 'FillActivitiesPending',
  })
  Object.defineProperty(cause.failure, 'reason', { value: 'OpenProtectionChildTimeMismatch:private' })
  expect(brokerPollFailureAnnotations(failure)).toEqual({ 'broker.poll_failure_reason': 'SNAPSHOT_REJECTED' })
  Object.defineProperty(cause, 'failure', { get: getter })
  expect(brokerPollFailureAnnotations(failure)).toEqual({ 'broker.poll_failure_reason': 'SNAPSHOT_REJECTED' })
  expect(reads).toBe(0)
  const nested = new Error('private wrapper', { cause: snapshotFailure('HistoryChanged', 'private') })
  expect(
    brokerPollFailureAnnotations(observationUnavailable('private', nested, BrokerPollFailureReason.SnapshotRejected)),
  ).toEqual({ 'broker.poll_failure_reason': 'SNAPSHOT_REJECTED' })
  expect(
    brokerPollFailureAnnotations(observationUnavailable('private', nested, BrokerPollFailureReason.PollDeadline)),
  ).toEqual({ 'broker.poll_failure_reason': 'POLL_DEADLINE' })
})
test('poll diagnostics expose fixed reasons without invoking private messages or cause accessors', () => {
  let reads = 0
  const getter = () => {
    reads++
    throw new Error('private fixture detail')
  }
  for (const reason of Object.values(BrokerPollFailureReason)) {
    const failure = observationUnavailable('private wrapper', undefined, reason)
    Object.defineProperties(failure, { message: { get: getter }, cause: { get: getter } })
    expect(brokerPollFailureAnnotations(failure)).toEqual({ 'broker.poll_failure_reason': reason })
  }
  const unknown = { 'broker.poll_failure_reason': 'unknown' }
  const getterFailure = observationUnavailable('private wrapper')
  Object.defineProperty(getterFailure, 'pollFailureReason', { get: getter })
  const invalid = Object.assign(observationUnavailable('private wrapper'), { pollFailureReason: 'private value' })
  const revoked = Proxy.revocable({}, {})
  revoked.revoke()
  const cyclic: { cause?: unknown } = {}
  cyclic.cause = cyclic
  for (const failure of [undefined, null, 'private value', getterFailure, invalid, revoked.proxy, cyclic])
    expect(brokerPollFailureAnnotations(failure)).toEqual(unknown)
  expect(brokerPollFailureAnnotations(observationUnavailable('private wrapper', cyclic))).toEqual(unknown)
  expect(reads).toBe(0)
})

test('acquisition deadline logs its bounded reason after cancellation and preserves quota settlement', () => {
  const result = runtimeBatch['acquisition-deadline']
  if (result === undefined) throw new Error('Broker poll worker returned no result for acquisition-deadline')
  expect(result.failed).toBe(false)
  expect(result.poll?._tag).toBe('Unavailable')
  expect(result.settlements).toBe(1)
  expect(result.attemptsAtReturn).toBe(1)
  expect(result.attemptsAfterReturn).toBe(1)
  expect(result.mutationInvalidations).toBe(0)
  expect(result.interruptedCaptures).toEqual([])
  expect(result.logs).toContainEqual({
    message: 'Broker observation poll failed',
    annotations: expect.objectContaining({
      'broker.operation': 'preflight',
      'broker.failure_kind': 'TIMEOUT',
      'broker.retryable': true,
      'broker.poll_failure_reason': 'ACQUISITION_DEADLINE',
    }),
  })
})

test('publication diagnostics expose only allowlisted fields, without inspecting raw cause details', () => {
  let reads = 0
  const hostile = Object.defineProperties(
    {},
    Object.fromEntries(
      ['name', 'message', 'stack', 'code', 'cause', 'toString'].map((name) => [
        name,
        {
          get: () => {
            reads++
            throw new Error('private fixture detail')
          },
        },
      ]),
    ),
  )
  const revoked = Proxy.revocable({}, {})
  revoked.revoke()
  const cyclic: { cause?: unknown } = {}
  cyclic.cause = cyclic
  const unknown = {
    'broker.publication_dependency': 'unknown',
    'broker.publication_operation': 'unknown',
    'broker.publication_failure_category': 'unknown',
    'broker.publication_cause_category': 'unknown',
  }
  for (const cause of [
    undefined,
    null,
    'private fixture detail',
    new Error('private fixture detail'),
    hostile,
    revoked.proxy,
    cyclic,
  ])
    expect(brokerPublicationFailureAnnotations(observationUnavailable('private wrapper', cause))).toEqual(unknown)
  const malformed = Object.assign(
    new ValkeyCacheError({ operation: 'private key', message: 'private value', cause: hostile }),
    {
      category: 'private credential',
      causeCategory: 'private nested credential',
    },
  )
  expect(brokerPublicationFailureAnnotations(observationUnavailable('private wrapper', malformed))).toEqual({
    ...unknown,
    'broker.publication_dependency': 'valkey',
  })
  const getter = () => {
    reads++
    throw new Error('private accessor detail')
  }
  const getterWrapper = observationUnavailable('private wrapper')
  Object.defineProperty(getterWrapper, 'cause', { get: getter })
  expect(brokerPublicationFailureAnnotations(getterWrapper)).toEqual(unknown)
  const getterCache = new ValkeyCacheError({ operation: 'put', message: 'private value' })
  Object.defineProperties(getterCache, {
    operation: { get: getter },
    category: { get: getter },
    causeCategory: { get: getter },
  })
  expect(brokerPublicationFailureAnnotations(observationUnavailable('private wrapper', getterCache))).toEqual({
    ...unknown,
    'broker.publication_dependency': 'valkey',
  })
  expect(
    brokerPublicationFailureAnnotations(
      observationUnavailable(
        'private wrapper',
        new ValkeyCacheInputError({ operation: 'put', message: 'private value' }),
      ),
    ),
  ).toEqual({
    'broker.publication_dependency': 'valkey',
    'broker.publication_operation': 'put',
    'broker.publication_failure_category': 'input_validation',
    'broker.publication_cause_category': 'input_validation',
  })
  const getterInputError = new ValkeyCacheInputError({ operation: 'put', message: 'private value' })
  Object.defineProperty(getterInputError, 'operation', { get: getter })
  expect(brokerPublicationFailureAnnotations(observationUnavailable('private wrapper', getterInputError))).toEqual({
    'broker.publication_dependency': 'valkey',
    'broker.publication_operation': 'unknown',
    'broker.publication_failure_category': 'input_validation',
    'broker.publication_cause_category': 'input_validation',
  })
  const hostilePrototype = new Proxy({}, { getPrototypeOf: getter, get: getter })
  for (const cause of [hostilePrototype, Object.setPrototypeOf(new Error('private native detail'), hostilePrototype)])
    expect(brokerPublicationFailureAnnotations(observationUnavailable('private wrapper', cause))).toEqual(unknown)
  expect(reads).toBe(0)
})

test('failed publication logs safe diagnostics after invalidation and preserves nested causes', () => {
  const result = publicationResult
  if (result === undefined) throw new Error('Publication worker returned no result')
  const categories = [...Object.values(ValkeyFailureCategory), ValkeyFailureCategory.OperationDeadline, 'unknown']
  expect(result.polls).toHaveLength(categories.length)
  expect(result.retainedCauses).toEqual(categories.map(() => true))
  expect(result.invalidations).toBe(categories.length)
  expect(result.publications).toBe(0)
  for (const poll of result.polls)
    expect(poll).toEqual({ _tag: 'Unavailable', nextPollNotBeforeMs: expect.any(Number) })
  const logs = result.logs.filter((log) => log.message.includes('Broker observation publication failed'))
  expect(logs).toHaveLength(categories.length)
  for (const [index, category] of categories.entries())
    expect(logs[index].annotations).toMatchObject({
      'broker.publication_dependency': 'valkey',
      'broker.publication_operation': category === 'unknown' ? 'unknown' : 'put',
      'broker.publication_failure_category': category,
      'broker.publication_cause_category':
        index === categories.length - 2 ? ValkeyFailureCategory.ReplicaAcknowledgement : 'unknown',
    })
  expect(JSON.stringify(result.logs)).not.toContain('private-account-key-value-credential-fixture')
  expect(
    captureMetricSum(result.metrics, 'bayn_broker_observation_captures_total', {
      window: 'first_90s',
      outcome: 'publication_failed',
      failure_reason: 'publication',
    }),
  ).toBe(categories.length)
  expect(result.metrics).not.toContain('private-account-key-value-credential-fixture')
})

test('only a matching unused expired capture releases speculative debt after invalidation', () => {
  const result = captureClaimResult
  if (result === undefined) throw new Error('Capture claim worker returned no result')
  expect(interruptedBrokerCaptureCooldownMs).toBe(10_000)
  expect(result.reservation.interruptedNotBeforeMs - (result.consistencyDeadline - 1_000)).toBe(10_000)
  expect(result.consistencyWait).toEqual({ _tag: 'QuotaWait', nextPollNotBeforeMs: result.consistencyDeadline })
  expect(result.expired).toMatchObject({
    _tag: 'Unavailable',
    nextPollNotBeforeMs: expect.any(Number),
    captureNotStarted: { reason: 'ExpiredUnusedTicket' },
  })
  expect(result.expired.captureNotStarted.expiredByMs).toBeGreaterThanOrEqual(17_000)
  for (const poll of [result.duplicate, result.replaced]) {
    expect(poll).toEqual({ _tag: 'Unavailable', nextPollNotBeforeMs: result.reservation.interruptedNotBeforeMs })
  }
  for (const failure of result.failures) {
    expect(failure.completion).toBe('Failure')
    expect(failure.retry).toEqual({
      _tag: 'Unavailable',
      nextPollNotBeforeMs: failure.deadline,
    })
  }
  expect(result.attempts).toBe(0)
  expect(result.claims).toBe(5)
  expect(result.regression).toBe('Failure')
  expect(result.regressionRetry).toEqual({ _tag: 'Unavailable', nextPollNotBeforeMs: result.regressionDeadline })
  expect(result.invalidations).toBeGreaterThanOrEqual(4)
  const expiryLog = result.logs.find((log) =>
    log.message.includes('Broker observation capture expired before starting'),
  )
  if (expiryLog === undefined) throw new Error('Expected expiry log')
  expect(expiryLog.annotations).toMatchObject({
    'broker.capture_not_started_reason': 'expired_unused_ticket',
    'broker.capture_start_lateness_ms': result.expired.captureNotStarted.expiredByMs,
  })
  expect(JSON.stringify(result.logs)).not.toContain(result.reservation.captureId)
  expect(
    captureMetricSum(result.metrics, 'bayn_broker_observation_captures_total', {
      window: 'first_90s',
      outcome: 'not_started',
      failure_reason: 'expired_unused_ticket',
    }),
  ).toBe(2)
  expect(
    captureMetricSum(result.metrics, 'bayn_broker_observation_captures_total', {
      window: 'outside',
      outcome: 'not_started',
      failure_reason: 'expired_unused_ticket',
    }),
  ).toBe(2)
  expect(
    captureMetricSum(result.metrics, 'bayn_broker_observation_captures_total', {
      namespace: 'bayn',
    }),
  ).toBe(4)
  expect(result.metrics).not.toContain(result.reservation.captureId)
  expect(result.metrics).not.toContain('test-account')
})

test('failed capture disposes lazy broker acquisition before returning measured quota after persistence failure', () => {
  const result = runtimeBatch['timeout']
  if (result === undefined) throw new Error('Broker poll worker returned no result for timeout')
  expect(result.poll?._tag).toBe('Unavailable')
  expect(result.attemptsAtReturn).toBe(1)
  expect(result.attemptsAfterReturn).toBe(1)
  expect(result.persistenceTelemetry).toEqual({ loggerInherited: true, tracerInherited: true })
  expect(result.brokerTelemetry).toEqual({ loggerInherited: true, tracerInherited: true })
  const root = result.spans.find((span) => span.name === 'bayn.broker.observation.poll')
  const capture = result.spans.find((span) => span.name === 'bayn.broker.observation.capture')
  const http = result.spans.find((span) => span.name === 'GET')
  if (root === undefined) throw new Error('Expected root span')
  expect(root).toMatchObject({
    sourceRevision: 'b'.repeat(40),
    traceId: 'a'.repeat(32),
    parentSpanId: 'b'.repeat(16),
  })
  expect(capture).toMatchObject({ parentSpanId: root.spanId, traceId: root.traceId })
  expect(http).toMatchObject({ name: 'GET' })
  expect(result.logs).toContainEqual({
    message: 'Broker observation poll completed without publication',
    annotations: {
      sourceRevision: 'b'.repeat(40),
      trace_id: root.traceId,
      span_id: root.spanId,
    },
  })
})

test.each(['invalid-response', 'defect', 'interruption'])(
  'preserves broker acquisition %s without reporting a false timeout or settling unknown work',
  (mode) => {
    const result = runtimeBatch[mode]
    if (result === undefined) throw new Error(`Broker poll worker returned no result for ${mode}`)
    expect(result.attemptsAtReturn).toBe(1)
    expect(result.attemptsAfterReturn).toBe(1)
    expect(result.mutationInvalidations).toBe(0)
    expect(result.interruptedCaptures).toEqual(
      mode === 'interruption'
        ? [{ accountId: 'test-account', sourceRevision: 'b'.repeat(40), captureId: 'test-capture' }]
        : [],
    )
    if (mode === 'invalid-response') {
      expect(result.failed).toBe(false)
      expect(result.poll?._tag).toBe('Unavailable')
      expect(result.settlements).toBe(1)
      expect(result.logs).toContainEqual({
        message: 'Broker observation poll failed',
        annotations: expect.objectContaining({
          'broker.operation': 'positions',
          'broker.failure_kind': 'INVALID_RESPONSE',
          'broker.retryable': false,
          'broker.http_status': 200,
          'broker.poll_failure_reason': 'unknown',
        }),
      })
    } else {
      expect(result.failed).toBe(true)
      expect(result.poll).toBeUndefined()
      expect(result.settlements).toBe(0)
    }
    expect(JSON.stringify(result.logs)).not.toContain('synthetic private response detail')
  },
)

const expectedActivityEvidence = brokerActivitySessionEvidence({
  sourceRevision: 'b'.repeat(40),
  cursor: '00000000000000000000000002',
  completionHash: '3'.repeat(64),
  sessionId: 'activity-session',
  requestId: 'activity-request',
})

const activityStates = [
  ['predecessor-revision', 2, 0, null],
  ['ready', 0, 0, expectedActivityEvidence],
  ['db-failure', 0, 0, null],
  ['handoff-arrives', 0, 12_000, expectedActivityEvidence],
  ['handoff-subsecond', 0, 10_250, expectedActivityEvidence],
  ['handoff-reconnect', 0, 28_000, expectedActivityEvidence],
  ['handoff-lost-after-claim', 2, 17_500, null],
  ['handoff-expires', 2, 22_000, null],
  ['handoff-no-successor', 2, 30_000, null],
  ['handoff-short-timeout', 2, 8_000, null],
  ['handoff-unverified', 2, 15_000, null],
  ['handoff-ready', 0, 0, expectedActivityEvidence],
  ['handoff-session-changed', 0, 0, null],
  ['handoff-stale', 2, 15_000, null],
  ['handoff-absent', 2, 0, null],
  ['handoff-incomplete', 2, 0, null],
  ['handoff-missing-fees', 2, 0, null],
] satisfies Array<[mode: string, restFillCalls: number, claimAtMs: number, activityEvidence: string | null]>

test.each(activityStates)(
  'sandbox polling admits the correct activity source and preserves retained fees for %s',
  (mode, restFillCalls, claimAtMs, activityEvidence) => {
    const result = activityBatch[mode]
    if (result === undefined) throw new Error(`Activity fallback worker returned no result for ${mode}`)
    const failed = mode === 'db-failure'
    expect(result).toEqual({
      claimAtMs,
      activityEvidence,
      restFillCalls,
      pollTag: failed ? 'Unavailable' : 'Published',
      publications: failed ? 0 : 1,
      publishedPendingCashFeeCount: failed ? null : 2,
      settlements: failed ? 1 : 0,
    })
  },
)

test('captureBrokerObservationWithActivity drops activity proof on retry, fallback, or ready-read error', async () => {
  const at = '2026-12-09T03:28:50.000Z'
  const snap = observedBrokerSnapshotFixture('test-account', at, at)
  const ticket = { captureId: 'cap-1', generation: 1, startedAt: at }
  const evidence = { status: 200, requestId: 'req', contentHash: '3'.repeat(64), observedAt: at }
  const cut = (sessionEvidence?: string): AccountActivityCut => ({
    version: '1'.repeat(64),
    feeVersion: '2'.repeat(64),
    fills: [],
    feeCounts: new Map(),
    evidence,
    ...(sessionEvidence === undefined ? {} : { sessionEvidence }),
  })
  const baseRead = {
    fillActivities: () => Effect.succeed({ value: { items: [] }, evidence }),
  } as unknown as BrokerReadShape
  const retained = { feeVersion: '2'.repeat(64), feeCounts: new Map<string, number>() }
  const runCapture = (
    capture: Parameters<typeof captureBrokerObservationWithActivity>[0],
    binding: { state: SandboxActivityBinding['state']; ready?: SandboxActivityBinding['ready'] },
  ) =>
    Effect.runPromise(
      Effect.result(
        captureBrokerObservationWithActivity(capture, baseRead, ticket, 5_000, {
          state: binding.state,
          ready: binding.ready ?? Effect.succeed(cut(expectedActivityEvidence)),
          retainedFeeWitnesses: Effect.succeed(retained),
        }),
      ),
    )

  // Attempt 1 fails after reading Ready; attempt 2 falls back to RetainedFeesOnly -> no stale proof.
  let attempt = 0
  const retryState = Effect.sync(() =>
    ++attempt === 1
      ? ({ _tag: 'Ready', cut: cut(expectedActivityEvidence) } as const)
      : ({ _tag: 'RetainedFeesOnly', witnesses: retained } as const),
  )
  const failed = await runCapture(
    (read) => read.accountActivity!.pipe(Effect.andThen(Effect.fail(observationUnavailable('transient')))),
    { state: retryState },
  )
  expect(Result.isFailure(failed)).toBe(true)
  const fallback = await runCapture(() => Effect.succeed(snap), { state: retryState })
  expect(Result.isSuccess(fallback) && fallback.success.activityEvidence).toBeUndefined()

  // Ready capture surviving an internal accountActivity error or touching REST fillActivities drops proof.
  const readyState = Effect.succeed({ _tag: 'Ready', cut: cut(expectedActivityEvidence) } as const)
  let readyCalls = 0
  const afterError = await runCapture(
    (read) => Effect.result(read.accountActivity!).pipe(Effect.andThen(read.accountActivity!), Effect.as(snap)),
    {
      state: readyState,
      ready: Effect.suspend(() =>
        ++readyCalls === 1
          ? Effect.fail(observationUnavailable('blip'))
          : Effect.succeed(cut(expectedActivityEvidence)),
      ),
    },
  )
  expect(Result.isSuccess(afterError) && afterError.success.activityEvidence).toBeUndefined()

  const restTouched = await runCapture(
    (read) => read.accountActivity!.pipe(Effect.andThen(read.fillActivities({})), Effect.as(snap)),
    { state: readyState },
  )
  expect(Result.isSuccess(restTouched) && restTouched.success.activityEvidence).toBeUndefined()
})

test('hung pool disposal never blocks persistence.failed and recovers on a fresh replacement pool', () => {
  const result = disposalBatch['hung-disposal']
  if (result === undefined) throw new Error('Disposal worker returned no result')
  expect(result.first).toBe('Unavailable')
  expect(result.second).toBe('Published')
  expect(result.failedRecordedBeforeDisposeTimeout).toBe(true)
  expect(result.events?.[0]).toBe('persistence.failed')
  expect(result.settlements).toBe(1)
  expect(result.publications).toBe(1)
  expect(result.acquisitions).toBe(2)
})

test('probeProtection reports HTTP 429 rate-limit backoff to shared broker observation budget', () => {
  const result = disposalBatch['probe-429']
  if (result === undefined) throw new Error('Probe worker returned no result')
  expect(result.capturesBeforeBackoffEnds).toBe(0)
  expect(result.capturesAfterBackoff).toBe(1)
  expect(result.pollTag).toBe('Published')
})

test('probeProtection accepts slow cancel past trigger deadline while rejecting stale acceptance and late admission', () => {
  const slowCancel = disposalBatch['probe-slow-cancel']
  const staleAcceptance = disposalBatch['probe-stale-acceptance']
  const lateRequest = disposalBatch['probe-late-request']
  expect(slowCancel?.reservations).toBe(1)
  expect(slowCancel?.probeNextPollNotBeforeMs).not.toBeNull()
  expect(staleAcceptance?.reservations).toBe(0)
  expect(staleAcceptance?.probeNextPollNotBeforeMs).toBeNull()
  expect(lateRequest?.reservations).toBe(0)
  expect(lateRequest?.probeNextPollNotBeforeMs).toBeNull()
})

test('invalidated capture restores attested protection allowance for immediate probe while transport failure clears it', () => {
  const invalidated = disposalBatch['invalidated-allowance']
  const transport = disposalBatch['transport-no-allowance']
  expect(invalidated?.pollTag).toBe('Invalidated')
  expect(invalidated?.restoredAllowanceMs).not.toBeNull()
  expect(invalidated?.preservedCutTimestamps).toBe(true)
  expect(invalidated?.reservations).toBe(1)
  expect(invalidated?.probeNextPollNotBeforeMs).not.toBeNull()
  expect(transport?.pollTag).toBe('Unavailable')
  expect(transport?.restoredAllowanceMs).toBeNull()
  expect(transport?.preservedCutTimestamps).toBe(false)
})

test('probePendingProtection recovers committed claim proof on retry without rediscovering pending cycle or leaking across claims', () => {
  const retry = disposalBatch['pending-probe-retry']
  expect(retry?.firstProofId).toBe('1'.repeat(64))
  expect(retry?.secondProofId).toBe('1'.repeat(64))
  expect(retry?.wrongClaimProofId).toBeNull()
  expect(retry?.pendingDiscoveryCallsAfterRetry).toBe(1)
  expect(retry?.pendingDiscoveryCalls).toBe(2)
  expect(retry?.reservations).toBe(1)
})

test('probePendingProtection returns undefined on non-deferrable rejection and cycleId only on cancel-pair', () => {
  const permanent = disposalBatch['pending-permanent-reject']
  const cancelPair = disposalBatch['pending-cancel-pair']
  expect(permanent?.reservations).toBe(0)
  expect(permanent?.pendingResult).toBeNull()
  expect(cancelPair?.reservations).toBe(0)
  expect(cancelPair?.pendingResult).toEqual({ cycleId: 'cycle-1' })
})

test('runSourceEventProjectionWithFenceRetry retries transient pre-entry contention and succeeds', async () => {
  let txCalls = 0
  let workCalls = 0
  const fence: WriterFenceService = {
    check: Effect.void,
    transaction: (effect) => {
      txCalls += 1
      if (txCalls < 3) {
        return Effect.fail(
          new WriterFenceError({
            failure: 'busy',
            operation: 'transaction',
            message: 'another PostgreSQL transaction owns the execution writer fence',
          }),
        )
      }
      return effect
    },
  }
  const result = await Effect.runPromise(
    runSourceEventProjectionWithFenceRetry(
      fence,
      Effect.sync(() => {
        workCalls += 1
        return 'projected'
      }),
    ),
  )
  expect(result).toBe('projected')
  expect(txCalls).toBe(3)
  expect(workCalls).toBe(1)
})

test('runSourceEventProjectionWithFenceRetry fails closed without retry on non-contention or post-entry errors', async () => {
  const cases: readonly { readonly label: string; readonly failure: WriterFenceError; readonly enterWork: boolean }[] =
    [
      {
        label: 'unavailable',
        failure: new WriterFenceError({ failure: 'unavailable', operation: 'transaction', message: 'db down' }),
        enterWork: false,
      },
      {
        label: 'decode',
        failure: new WriterFenceError({ failure: 'decode', operation: 'transaction', message: 'bad row' }),
        enterWork: false,
      },
      {
        label: 'busy-after-entry',
        failure: new WriterFenceError({ failure: 'busy', operation: 'transaction', message: 'late busy' }),
        enterWork: true,
      },
    ]
  for (const item of cases) {
    let txCalls = 0
    const fence: WriterFenceService = {
      check: Effect.void,
      transaction: (effect) => {
        txCalls += 1
        return item.enterWork ? effect.pipe(Effect.andThen(Effect.fail(item.failure))) : Effect.fail(item.failure)
      },
    }
    const result = await Effect.runPromise(
      Effect.result(runSourceEventProjectionWithFenceRetry(fence, Effect.succeed('ok'))),
    )
    expect(Result.isFailure(result), item.label).toBe(true)
    expect(txCalls, item.label).toBe(1)
  }
})

test('runSourceEventProjectionWithFenceRetry fails closed after exhausting all 5 contention retries', async () => {
  let txCalls = 0
  const fence: WriterFenceService = {
    check: Effect.void,
    transaction: () => {
      txCalls += 1
      return Effect.fail(
        new WriterFenceError({
          failure: 'busy',
          operation: 'transaction',
          message: 'another PostgreSQL transaction owns the execution writer fence',
        }),
      )
    },
  }
  const result = await Effect.runPromise(
    Effect.result(runSourceEventProjectionWithFenceRetry(fence, Effect.succeed('ok'))),
  )
  expect(Result.isFailure(result)).toBe(true)
  expect(Result.isFailure(result) && result.failure._tag).toBe('WriterFenceError')
  expect(txCalls).toBe(6)
})
