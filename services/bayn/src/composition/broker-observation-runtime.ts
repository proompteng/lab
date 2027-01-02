import { isNativeError } from 'node:util/types'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import {
  Cause,
  Clock,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  ManagedRuntime,
  Metric,
  Option,
  Ref,
  References,
  Result,
  Scope,
  Tracer,
} from 'effect'
import { HttpClient } from 'effect/http'

import type { ApplicationPlan } from '../app'
import { layer as brokerSessionLayer, BrokerSession } from '../broker/alpaca/session'
import { alpacaHttpLayer, make as makeAlpacaRead } from '../broker/alpaca/http'
import { brokerReadBackoffUntil, makeBrokerObservationBudget } from '../broker/alpaca/poll-budget'
import {
  brokerSnapshotCacheConfig,
  makeBrokerObservationCapture,
  makeBrokerPageHints,
} from '../broker/alpaca/snapshot-cache'
import {
  observationUnavailable,
  type BrokerObservationTicket,
  type ObservedBrokerSnapshot,
} from '../broker/alpaca/observed-snapshot'
import { BrokerPollFailureReason, BrokerReadError, BrokerReadErrorKind } from '../broker/alpaca/failures'
import {
  BrokerObservationCaptureFailureReason,
  BrokerObservationCaptureOutcome,
  classifyBrokerCaptureFailure,
  classifyQuarterHourWindow,
  recordBrokerObservationCaptureOutcome,
} from '../broker/alpaca/read-telemetry'
import { BrokerObservationClaimStatus, makeBrokerObservationStore } from '../db/broker-observations'
import { BrokerProjectionStoreLive } from '../db/execution-store'
import { BrokerEventStore, ExecutionStoreError, IntentBindingStore } from '../db/execution-store/contract'
import {
  readPendingProtectionReleaseCycleId,
  readProtectionReleaseBasis,
  readProtectionReleaseReference,
  readProtectionReleaseReferenceByClaim,
  recordProtectionReleaseProof,
  rejectProtectionProbe,
  type ProtectionReleasePolicyOptions,
} from '../db/protection-release'
import {
  activeSharedExecutionPostgresPools,
  executionReadWritePoolOptions,
  PostgresClientLive,
  type SharedExecutionPostgresPools,
} from '../db/postgres-client'
import { IntentStoreLive } from '../execution/intents/postgres'
import {
  retryWriterAcquisition,
  WriterFence,
  WriterFenceLive,
  type WriterFenceService,
} from '../execution/writer-fence'
import { readProtectionRelease } from '../execution/protection-release'
import { BrokerEnvironment } from '../broker/identity'
import {
  coalescingDelayMs,
  maximumOrderPageHints,
  type BrokerObservationPoll,
  type BrokerObservationRuntime,
  type ProtectionReleaseProbeResult,
} from '../restate/restate-broker-observations'
import { verifyBrokerNotification } from '../broker/notifications'
import {
  projectBrokerActivity,
  verifyBrokerActivity,
  type AccountActivityCut,
  type AccountActivityReadState,
  type RetainedFeeWitnesses,
} from '../broker/activities'
import {
  BrokerStreamReconciliationReason,
  projectBrokerTradeUpdate,
  type BrokerSourceProjectionReceipt,
} from '../broker/trade-update-projection'
import { parseUtcMillis } from '../time'
import { withObservedStage } from '../telemetry'
import { ValkeyCache, ValkeyCacheError, ValkeyCacheInputError, ValkeyFailureCategory } from '../valkey-cache'
import { currentOpenTelemetryParentSpan } from '../restate/restate-telemetry'
import { type BrokerReadShape } from '../broker/alpaca/model'
import { OrderStatus } from '../execution/contracts'
import {
  FillActivityRelation,
  FillMismatchOrderRole,
  ReconciliationError,
} from '../reconciliation/broker-reconciler-model'
import type { BrokerActivityRuntime } from '../restate/restate-broker-activities'

const brokerSourceProjectionTotal = Metric.counter('bayn_broker_source_projection_total', { incremental: true })
const brokerSourceProjectionLag = Metric.histogram('bayn_broker_source_projection_lag_seconds', {
  boundaries: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60],
})
const brokerSourceProjectionPending = Metric.gauge('bayn_broker_source_projection_pending')
const brokerSourceProjectionOldestPending = Metric.gauge('bayn_broker_source_projection_oldest_pending_seconds')
const brokerSourceProjectionObservationSuccess = Metric.gauge('bayn_broker_source_projection_observation_success')

const observeBrokerSourceProjection = (receipt: BrokerSourceProjectionReceipt, replayed: boolean) =>
  Effect.gen(function* () {
    const outcome =
      receipt._tag === 'Projected'
        ? 'projected'
        : receipt._tag === 'CanonicallyCovered'
          ? 'canonically_covered'
          : 'reconcile_required'
    const reason = receipt._tag === 'ReconcileRequired' ? receipt.reason : 'none'
    const lagSeconds = Math.max(0, (yield* Clock.currentTimeMillis) - Date.parse(receipt.observedAt)) / 1_000
    const attributes = { namespace: 'bayn', outcome, reason, replayed: String(replayed) }
    yield* Metric.update(brokerSourceProjectionTotal.pipe(Metric.withAttributes(attributes)), 1)
    if (!replayed)
      yield* Metric.update(
        brokerSourceProjectionLag.pipe(Metric.withAttributes({ namespace: 'bayn', outcome, reason })),
        lagSeconds,
      )
    yield* Effect.annotateCurrentSpan({
      'bayn.broker.source_event.outcome': outcome,
      'bayn.broker.source_event.reason': reason,
      'bayn.broker.source_event.replayed': replayed,
      'bayn.broker.source_event.lag_ms': lagSeconds * 1_000,
    })
  })

const diagnosticData = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined

const snapshotFailureAnnotations = (failure: unknown): Readonly<Record<string, string>> => {
  const cause = diagnosticData(failure, 'cause')
  if (!isNativeError(cause) || Object.getPrototypeOf(cause) !== ReconciliationError.prototype) return {}
  const detail = diagnosticData(cause, 'failure')
  const tag = diagnosticData(detail, '_tag')
  if (tag === 'Pagination') {
    const reason = diagnosticData(detail, 'reason')
    if (
      typeof reason === 'string' &&
      [
        'OrderPageTooLarge',
        'OrderSubmittedAtMissing',
        'OrderHistoryNotDescending',
        'OrderTimestampCursorDidNotAdvance',
        'DuplicateOrder',
        'OrderCursorDidNotAdvance',
        'FillPageTooLarge',
        'DuplicateFill',
        'FillCursorDidNotAdvance',
        'InvalidFeeHistory',
      ].includes(reason)
    ) {
      return { 'broker.snapshot_failure_reason': reason }
    }
    return {}
  }
  if (tag === 'Validation') {
    const reason = diagnosticData(detail, 'reason')
    if (
      typeof reason === 'string' &&
      [
        'DuplicateIntentClientOrderId',
        'DuplicateBrokerClientOrderId',
        'UnexpectedOrderEvent',
        'FillOrderMissing',
        'UnexpectedAccountEvent',
      ].includes(reason)
    ) {
      return { 'broker.snapshot_failure_reason': reason }
    }
    return {}
  }
  if (tag !== 'Snapshot') return {}
  const reason = diagnosticData(detail, 'reason')
  if (
    typeof reason !== 'string' ||
    ![
      'HistoryChanged',
      'ActivityVersionChanged',
      'FeeWitnessVersionChanged',
      'FeeAuthorityMismatch',
      'OpenOrderHistoryRejected',
      'OpenProtectionChildTimeMismatch',
      'OpenProtectionChildConflict',
      'FillActivitiesPending',
      'FillOrderMissing',
      'AccountBaselineMissing',
      'TradingDayChanged',
    ].includes(reason)
  )
    return {}
  const annotations: Record<string, string> = { 'broker.snapshot_failure_reason': reason }
  if (reason !== 'FillActivitiesPending') return annotations
  const mismatch = diagnosticData(detail, 'fillMismatch')
  for (const [field, key, allowed] of [
    ['activityRelation', 'broker.fill_activity_relation', Object.values(FillActivityRelation)],
    ['orderRole', 'broker.fill_mismatch_order_role', Object.values(FillMismatchOrderRole)],
    ['orderStatus', 'broker.fill_mismatch_order_status', Object.values(OrderStatus)],
  ] as const) {
    const value = diagnosticData(mismatch, field)
    if (typeof value === 'string' && allowed.some((entry) => entry === value)) annotations[key] = value
  }
  return annotations
}

export const brokerPollFailureAnnotations = (failure: unknown): Readonly<Record<string, string>> => {
  const unknown = { 'broker.poll_failure_reason': 'unknown' }
  if (!isNativeError(failure)) return unknown
  try {
    // Inspect fixed data fields on the wrapper and its direct typed reconciliation cause only.
    // Never read accessors, messages, payloads, or recursively traverse causes.
    const reason: unknown = Object.getOwnPropertyDescriptor(failure, 'pollFailureReason')?.value
    return typeof reason === 'string' && Object.values(BrokerPollFailureReason).some((value) => value === reason)
      ? {
          'broker.poll_failure_reason': reason,
          ...(reason === BrokerPollFailureReason.SnapshotRejected ? snapshotFailureAnnotations(failure) : {}),
        }
      : unknown
  } catch {
    return unknown
  }
}

export const brokerPublicationFailureAnnotations = (failure: BrokerReadError): Readonly<Record<string, string>> => {
  const unknown = {
    'broker.publication_dependency': 'unknown',
    'broker.publication_operation': 'unknown',
    'broker.publication_failure_category': 'unknown',
    'broker.publication_cause_category': 'unknown',
  }
  if (!isNativeError(failure)) return unknown
  try {
    // The persistence wrapper retains the original cache error as its direct cause.
    const cause: unknown = Object.getOwnPropertyDescriptor(failure, 'cause')?.value
    if (!isNativeError(cause)) return unknown
    const prototype = Object.getPrototypeOf(cause)
    if (prototype === ValkeyCacheInputError.prototype) {
      const operation: unknown = Object.getOwnPropertyDescriptor(cause, 'operation')?.value
      return {
        'broker.publication_dependency': 'valkey',
        'broker.publication_operation':
          typeof operation === 'string' && ['get', 'put', 'remove', 'configure', 'connect'].includes(operation)
            ? operation
            : 'unknown',
        'broker.publication_failure_category': 'input_validation',
        'broker.publication_cause_category': 'input_validation',
      }
    }
    if (prototype !== ValkeyCacheError.prototype) return unknown
    const operation: unknown = Object.getOwnPropertyDescriptor(cause, 'operation')?.value
    const category: unknown = Object.getOwnPropertyDescriptor(cause, 'category')?.value
    const causeCategory: unknown = Object.getOwnPropertyDescriptor(cause, 'causeCategory')?.value
    return {
      'broker.publication_dependency': 'valkey',
      'broker.publication_operation':
        typeof operation === 'string' && ['get', 'put', 'remove', 'configure', 'connect'].includes(operation)
          ? operation
          : 'unknown',
      'broker.publication_failure_category':
        typeof category === 'string' && Object.values(ValkeyFailureCategory).some((value) => value === category)
          ? category
          : 'unknown',
      'broker.publication_cause_category':
        typeof causeCategory === 'string' &&
        Object.values(ValkeyFailureCategory).some((value) => value === causeCategory)
          ? causeCategory
          : 'unknown',
    }
  } catch {
    return unknown
  }
}

export interface SandboxActivityBinding {
  readonly state: Effect.Effect<AccountActivityReadState, BrokerReadError>
  readonly ready: Effect.Effect<AccountActivityCut, BrokerReadError>
  readonly retainedFeeWitnesses: Effect.Effect<RetainedFeeWitnesses, BrokerReadError>
}

export const captureBrokerObservationWithActivity = (
  capture: (
    read: BrokerReadShape,
    ticket: BrokerObservationTicket,
    timeoutMs: number,
    options?: {
      readonly canSlideHistory?: (estimatedAdditionalReads: number) => Effect.Effect<boolean, BrokerReadError>
    },
  ) => Effect.Effect<ObservedBrokerSnapshot, BrokerReadError>,
  read: BrokerReadShape,
  ticket: BrokerObservationTicket,
  timeoutMs: number,
  sandboxActivity?: SandboxActivityBinding,
  options?: {
    readonly canSlideHistory?: (estimatedAdditionalReads: number) => Effect.Effect<boolean, BrokerReadError>
  },
): Effect.Effect<{ readonly snapshot: ObservedBrokerSnapshot; readonly activityEvidence?: string }, BrokerReadError> =>
  Effect.gen(function* () {
    if (sandboxActivity === undefined) return { snapshot: yield* capture(read, ticket, timeoutMs, options) }
    const durableActivity = yield* sandboxActivity.state
    if (durableActivity._tag !== 'Ready') {
      return {
        snapshot: yield* capture(
          { ...read, retainedFeeWitnesses: sandboxActivity.retainedFeeWitnesses },
          ticket,
          timeoutMs,
          options,
        ),
      }
    }
    const initialActivityEvidence = durableActivity.cut.sessionEvidence
    let observedActivityEvidence = initialActivityEvidence
    let confirmedActivityReads = 0
    const trackedActivity = sandboxActivity.ready.pipe(
      Effect.tap((cut) =>
        Effect.sync(() => {
          confirmedActivityReads += 1
          if (
            observedActivityEvidence === undefined ||
            cut.sessionEvidence === undefined ||
            cut.sessionEvidence !== initialActivityEvidence
          )
            observedActivityEvidence = undefined
        }),
      ),
      Effect.tapError(() =>
        Effect.sync(() => {
          observedActivityEvidence = undefined
        }),
      ),
    )
    const trackedRead: BrokerReadShape = {
      ...read,
      accountActivity: trackedActivity,
      fillActivities: (query) =>
        Effect.sync(() => {
          observedActivityEvidence = undefined
        }).pipe(Effect.andThen(read.fillActivities(query))),
    }
    const snapshot = yield* capture(trackedRead, ticket, timeoutMs, options)
    return confirmedActivityReads > 0 && observedActivityEvidence !== undefined
      ? { snapshot, activityEvidence: observedActivityEvidence }
      : { snapshot }
  })

export const settleCompletedBrokerObservationPoll = <R>(
  poll: Effect.Effect<BrokerObservationPoll, BrokerReadError, R>,
  nextPollNotBeforeMs: Effect.Effect<number>,
) =>
  poll.pipe(
    Effect.catchCause((cause) => {
      const failure = Cause.findErrorOption(cause)
      if (Cause.hasDies(cause) || Cause.hasInterrupts(cause) || Option.isNone(failure)) return Effect.failCause(cause)
      return Effect.gen(function* () {
        yield* Effect.logWarning('Broker observation poll completed without publication', cause)
        return { _tag: 'Unavailable', nextPollNotBeforeMs: yield* nextPollNotBeforeMs } as const
      })
    }),
  )

export const probePendingProtectionRelease = <E, R>(
  accountId: string,
  claimId: string,
  probeCycle: (
    cycleId: string,
    claimId: string,
    onRejection?: (reason: string) => void,
  ) => Effect.Effect<ProtectionReleaseProbeResult | undefined, E, R>,
) =>
  Effect.gen(function* () {
    const retained = yield* readProtectionReleaseReferenceByClaim(accountId, claimId)
    if (retained !== undefined) return { cycleId: retained.cycleId, proof: retained }
    const cycleId = yield* readPendingProtectionReleaseCycleId(accountId)
    if (cycleId === undefined) return undefined
    let rejectionReason: string | undefined
    const result = yield* probeCycle(cycleId, claimId, (reason) => {
      rejectionReason = reason
    })
    if (result !== undefined) return { cycleId, ...result }
    return rejectionReason === 'cancel-pair' ? { cycleId } : undefined
  })

export const runSourceEventProjectionWithFenceRetry = <A, E, R>(
  fence: WriterFenceService,
  work: Effect.Effect<A, E, R>,
) =>
  retryWriterAcquisition(fence, work, {
    stage: 'bayn.broker.source-event.contention-backoff',
    // Bounded retry only before entering `work` on transient PostgreSQL writer-fence contention.
    acquisitionDelaysMs: [25, 50, 100, 200, 400],
    mapFenceError: (error) => error,
  })

export const interruptedBrokerCaptureCooldownMs = 10_000

export const acquireBrokerObservationRuntime = (
  plan: ApplicationPlan,
  sharedPools?: SharedExecutionPostgresPools,
  protectionReleaseOptions?: ProtectionReleasePolicyOptions,
): Effect.Effect<
  {
    readonly runtime: BrokerObservationRuntime
    readonly activityRuntime: BrokerActivityRuntime
    readonly maxAgeMs: number
    readonly freshnessLeadMs: number
  },
  never,
  Scope.Scope | ValkeyCache
> =>
  Effect.gen(function* () {
    const cache = yield* ValkeyCache
    const telemetry = Layer.mergeAll(
      Layer.succeed(Metric.CurrentMetricAttributes, yield* Metric.CurrentMetricAttributes),
      Layer.succeed(Metric.MetricRegistry, yield* Metric.MetricRegistry),
      Layer.succeed(Logger.CurrentLoggers, yield* Logger.CurrentLoggers),
      Layer.succeed(Tracer.Tracer, yield* Tracer.Tracer),
      Layer.succeed(Clock.Clock, yield* Clock.Clock),
    )
    const resolvedPools = sharedPools ?? activeSharedExecutionPostgresPools(plan.config)
    const rwPostgres =
      resolvedPools !== undefined
        ? resolvedPools.rwLayer
        : PostgresClientLive(plan.config, executionReadWritePoolOptions).pipe(Layer.provide(NodeServices.layer))
    const roPostgres = resolvedPools !== undefined ? resolvedPools.roLayer : undefined
    const persistenceResources = Layer.merge(IntentStoreLive, BrokerProjectionStoreLive).pipe(
      Layer.provideMerge(WriterFenceLive),
      Layer.provideMerge(rwPostgres),
      Layer.provideMerge(telemetry),
    )
    // ManagedRuntime builds its layer on the first run. Both observation persistence and source projection share the
    // pod's read-write PostgreSQL pool while pure read queries use the shared read-only pool when available.
    const managed = yield* Effect.acquireRelease(
      Effect.sync(() => ManagedRuntime.make(persistenceResources)),
      (value) => value.disposeEffect,
    )
    const roManaged =
      roPostgres === undefined
        ? managed
        : yield* Effect.acquireRelease(
            Effect.sync(() => ManagedRuntime.make(roPostgres.pipe(Layer.provideMerge(telemetry)))),
            (value) => value.disposeEffect,
          )
    const budget = yield* makeBrokerObservationBudget
    const pollingHttp = Layer.effect(HttpClient.HttpClient, Effect.map(HttpClient.HttpClient, budget.decorate)).pipe(
      Layer.provide(alpacaHttpLayer(plan.config.alpaca)),
    )
    const brokerResources = brokerSessionLayer(plan.config.alpaca).pipe(
      Layer.provide(pollingHttp),
      Layer.provideMerge(telemetry),
    )
    // Reopening the HTTP pool must discard evidence, but the same account can reuse pagination boundaries.
    const runtimeScope = yield* Effect.scope
    const pages = makeBrokerPageHints()
    const createBrokerEntry = Effect.gen(function* () {
      const entryScope = yield* Scope.make()
      const runtime = ManagedRuntime.make(brokerResources)
      yield* Scope.addFinalizer(entryScope, runtime.disposeEffect)
      const capture = yield* makeBrokerObservationCapture(pages).pipe(Effect.provideService(Scope.Scope, entryScope))
      return { scope: entryScope, runtime, capture }
    })
    const brokerRuntimes = yield* Ref.make(yield* createBrokerEntry)
    const poolDisposalTimeoutMs = Math.min(5_000, plan.config.operationTimeoutMs)
    const closeBrokerScopeBounded = (targetScope: Scope.Closeable) =>
      Effect.gen(function* () {
        const settled = yield* Deferred.make<'done' | 'timed-out'>()
        yield* Scope.close(targetScope, Exit.void).pipe(
          Effect.ignoreCause,
          Effect.ensuring(Deferred.succeed(settled, 'done')),
          Effect.forkDetach({ startImmediately: true }),
        )
        const timer = yield* Effect.sleep(poolDisposalTimeoutMs).pipe(
          Effect.andThen(Deferred.succeed(settled, 'timed-out')),
          Effect.forkDetach,
        )
        const outcome = yield* Deferred.await(settled).pipe(Effect.ensuring(Fiber.interrupt(timer)))
        if (outcome === 'timed-out') {
          yield* Effect.logWarning(
            'Broker observation pool disposal exceeded timeout; continuing with replacement pool',
            { timeoutMs: poolDisposalTimeoutMs },
          )
        }
        return outcome
      })
    yield* Scope.addFinalizer(
      runtimeScope,
      Ref.get(brokerRuntimes).pipe(
        Effect.flatMap((entry) => closeBrokerScopeBounded(entry.scope)),
        Effect.asVoid,
      ),
    )
    const resetBrokerRuntime = Effect.gen(function* () {
      const replacement = yield* createBrokerEntry
      const previous = yield* Ref.getAndSet(brokerRuntimes, replacement)
      return yield* closeBrokerScopeBounded(previous.scope)
    })
    const protectionHttp = yield* Effect.acquireRelease(
      Effect.sync(() => ManagedRuntime.make(alpacaHttpLayer(plan.config.alpaca).pipe(Layer.provideMerge(telemetry)))),
      (value) => value.disposeEffect,
    )
    const config = yield* brokerSnapshotCacheConfig.pipe(Effect.orDie)
    const captureTimeoutMs = Math.min(plan.config.operationTimeoutMs, Math.floor(config.maxAgeMs / 2))
    const makeStore = Effect.map(PgClient.PgClient, (sql) =>
      makeBrokerObservationStore(
        sql,
        plan.config.alpaca.expectedAccountId,
        plan.config.build.sourceRevision,
        config.maxAgeMs,
        cache,
      ),
    )
    const store = yield* Effect.cached(makeStore)
    const roStore = roPostgres === undefined ? store : yield* Effect.cached(makeStore)
    const runReadOnlyStore = <A>(
      read: (value: ReturnType<typeof makeBrokerObservationStore>) => Effect.Effect<A, BrokerReadError>,
    ): Effect.Effect<A, BrokerReadError> =>
      Effect.promise((signal) => roManaged.runPromiseExit(Effect.flatMap(roStore, read), { signal })).pipe(
        Effect.flatMap((exit) => (Exit.isSuccess(exit) ? Effect.succeed(exit.value) : Effect.failCause(exit.cause))),
        Effect.mapError((cause) =>
          cause instanceof BrokerReadError
            ? cause
            : observationUnavailable('Durable Activity SSE storage is unavailable', cause),
        ),
      )
    const probeProtectionCycle = (cycleId: string, claimId: string, onRejection?: (reason: string) => void) =>
      Effect.gen(function* () {
        const accountId = plan.config.alpaca.expectedAccountId
        const retained = yield* readProtectionReleaseReference(accountId, cycleId, claimId)
        if (retained !== undefined) return { proof: retained }
        const maximumReadMs = Math.min(1_800, captureTimeoutMs)
        const basis = yield* readProtectionReleaseBasis(
          accountId,
          cycleId,
          {
            coalescingDelayMs,
            maximumReadMs,
            maximumAgeMs: config.maxAgeMs,
            ...(onRejection === undefined ? {} : { onRejection }),
          },
          protectionReleaseOptions,
        )
        if (basis === undefined) return undefined
        const now = yield* Clock.currentTimeMillis
        const elapsed = now - Date.parse(basis.acceptedAt)
        if (elapsed < 0) return yield* rejectProtectionProbe('clock-skew')
        if (elapsed >= config.maxAgeMs) return yield* rejectProtectionProbe('expired-acceptance')
        const requestedAtMs = parseUtcMillis(basis.command.requestedAt)
        const commitDeadlineMs = parseUtcMillis(basis.trigger.commitDeadlineAt)
        if (requestedAtMs === undefined || commitDeadlineMs === undefined || requestedAtMs >= commitDeadlineMs)
          return yield* rejectProtectionProbe('commit-deadline')
        const persistence = yield* store
        const paidAtMs = yield* persistence.reserveProtectionRead(
          basis.command,
          claimId,
          maximumReadMs,
          basis.retainedIntents.length,
        )
        if (paidAtMs === undefined) return yield* rejectProtectionProbe('reservation-unavailable')
        const brokerBackoff = yield* Ref.make(0)
        const readback = Effect.gen(function* () {
          const http = yield* HttpClient.HttpClient
          const client = HttpClient.transform(http, (response) =>
            response.pipe(
              Effect.tap((value) =>
                budget.observeExternal(value).pipe(
                  Effect.andThen(Clock.currentTimeMillis),
                  Effect.flatMap((now) =>
                    Ref.update(brokerBackoff, (until) => Math.max(until, brokerReadBackoffUntil(value, now))),
                  ),
                ),
              ),
            ),
          )
          const read = yield* makeAlpacaRead({ ...plan.config.alpaca, retryAttempts: 0 }).pipe(
            Effect.provideService(HttpClient.HttpClient, client),
          )
          return yield* readProtectionRelease(read, basis, config.maxAgeMs)
        })
        const observed = yield* Effect.promise((readSignal) =>
          protectionHttp.runPromiseExit(readback, { signal: readSignal }),
        ).pipe(Effect.timeoutOption(maximumReadMs))
        // Even a lost response is paid for by the durable reservation of all requested reads.
        const nextPollNotBeforeMs = Math.ceil(Math.max(paidAtMs, yield* Ref.get(brokerBackoff)))
        yield* persistence.settleProtectionRead(claimId, nextPollNotBeforeMs)
        if (
          Option.isNone(observed) ||
          Exit.isFailure(observed.value) ||
          observed.value.value._tag !== 'VerifiedProtectionRelease'
        )
          return { nextPollNotBeforeMs }
        const proof = observed.value.value
        const proofId = yield* recordProtectionReleaseProof(basis, proof, config.maxAgeMs, claimId)
        return proofId === undefined
          ? { nextPollNotBeforeMs }
          : {
              proof: { proofId, cycleId: basis.trigger.cycleId, checkedAt: proof.checkedAt },
              nextPollNotBeforeMs,
            }
      }).pipe(withObservedStage('bayn.broker.observation.protection-probe', { dependency: 'broker' }))
    const sandboxActivity =
      plan.config.alpaca.environment === BrokerEnvironment.Sandbox
        ? {
            state: runReadOnlyStore((value) => value.readAccountActivityState),
            ready: runReadOnlyStore((value) => value.readAccountActivity),
            retainedFeeWitnesses: runReadOnlyStore((value) => value.readRetainedFeeWitnesses),
          }
        : undefined
    const observeProjectionBacklog = Effect.promise((signal) =>
      roManaged.runPromise(
        Effect.flatMap(roStore, (value) => value.readProjectionBacklog),
        { signal },
      ),
    ).pipe(
      Effect.flatMap(({ pending, oldestPendingSeconds }) =>
        Effect.all(
          [
            Metric.update(brokerSourceProjectionPending.pipe(Metric.withAttributes({ namespace: 'bayn' })), pending),
            Metric.update(
              brokerSourceProjectionOldestPending.pipe(Metric.withAttributes({ namespace: 'bayn' })),
              oldestPendingSeconds,
            ),
            Metric.update(
              brokerSourceProjectionObservationSuccess.pipe(Metric.withAttributes({ namespace: 'bayn' })),
              1,
            ),
          ],
          { discard: true },
        ),
      ),
      Effect.catchCause((cause) =>
        Metric.update(
          brokerSourceProjectionObservationSuccess.pipe(Metric.withAttributes({ namespace: 'bayn' })),
          0,
        ).pipe(Effect.andThen(Effect.logWarning('Broker source projection backlog observation failed', cause))),
      ),
    )
    yield* Effect.forever(observeProjectionBacklog.pipe(Effect.andThen(Effect.sleep('15 seconds')))).pipe(
      Effect.forkScoped,
    )
    return {
      maxAgeMs: config.maxAgeMs,
      freshnessLeadMs: captureTimeoutMs,
      activityRuntime: {
        verify: (candidate, nowMs) => verifyBrokerActivity(candidate, plan.config.alpaca, nowMs),
        cursor: (signal) =>
          roManaged.runPromise(
            Effect.flatMap(roStore, (value) => value.readActivityCursor),
            { signal },
          ),
        record: (signal, event) =>
          managed.runPromise(
            Effect.flatMap(store, (value) => value.recordActivity(event, projectBrokerActivity(event))),
            { signal },
          ),
        completeCatchup: (signal, event) =>
          managed.runPromise(
            Effect.flatMap(store, (value) => value.recordActivityCatchup(event)),
            { signal },
          ),
        heartbeat: (signal, event) =>
          managed.runPromise(
            Effect.flatMap(store, (value) => value.recordActivityHeartbeat(event)),
            { signal },
          ),
      },
      runtime: {
        verifyNotification: (candidate, nowMs) => verifyBrokerNotification(candidate, plan.config.alpaca, nowMs),
        recordNotification: (signal, notification) =>
          managed.runPromise(
            Effect.flatMap(store, (value) => value.recordNotification(notification)),
            { signal },
          ),
        isNotificationCovered: (signal, eventId) =>
          roManaged.runPromise(
            Effect.flatMap(roStore, (value) => value.isNotificationCovered(eventId)),
            { signal },
          ),
        isSourceNotificationCovered: (signal, snapshotHash, eventId) =>
          roManaged.runPromise(
            Effect.flatMap(roStore, (value) => value.isSourceNotificationCovered(snapshotHash, eventId)),
            { signal },
          ),
        isSnapshotAvailable: (signal, snapshotHash) =>
          roManaged.runPromise(
            Effect.flatMap(roStore, (value) => value.isSnapshotAvailable(snapshotHash)),
            { signal },
          ),
        isMutationRefreshCovered: (signal, snapshotHash) =>
          roManaged.runPromise(
            Effect.flatMap(roStore, (value) => value.isMutationRefreshCovered(snapshotHash)),
            { signal },
          ),
        isActivityEventCovered: (signal, snapshotHash, eventId, activityEvidence) =>
          roManaged.runPromise(
            Effect.flatMap(roStore, (value) => value.isActivityEventCovered(snapshotHash, eventId, activityEvidence)),
            { signal },
          ),
        isActivityHeartbeatCovered: (signal, snapshotHash, activityEvidence) =>
          roManaged.runPromise(
            Effect.flatMap(roStore, (value) => value.isActivityHeartbeatCovered(snapshotHash, activityEvidence)),
            { signal },
          ),
        project: (signal, eventId, _allowProtectionWait = true) =>
          managed.runPromise(
            Effect.gen(function* () {
              const source = yield* store
              const retained = yield* source.readSourceProjection(eventId)
              if (retained !== undefined) {
                yield* observeBrokerSourceProjection(retained, true)
                return retained
              }
              const retain = (receipt: BrokerSourceProjectionReceipt) => source.recordProjection(receipt)
              const record = (receipt: BrokerSourceProjectionReceipt) =>
                retain(receipt).pipe(Effect.tap((recorded) => observeBrokerSourceProjection(recorded, false)))
              const notification = yield* source.readNotification(eventId)
              const writerFence = yield* WriterFence
              const prepared = yield* runSourceEventProjectionWithFenceRetry(
                writerFence,
                Effect.gen(function* () {
                  const guards = yield* source.readProjectionGuards(
                    notification.eventId,
                    notification._tag === 'TradeUpdate' ? notification.session.sessionId : null,
                  )
                  if (guards.notificationCovered)
                    return yield* retain({
                      _tag: 'CanonicallyCovered',
                      eventId: notification.eventId,
                      observedAt: notification.receivedAt,
                    })
                  if (notification._tag === 'TradeUpdate' && !guards.sessionBoundaryCovered)
                    return yield* retain({
                      _tag: 'ReconcileRequired',
                      eventId: notification.eventId,
                      observedAt: notification.receivedAt,
                      reason: BrokerStreamReconciliationReason.SessionBoundary,
                    })
                  if (notification._tag === 'TradeUpdate' && guards.hasSessionGap)
                    return yield* retain({
                      _tag: 'ReconcileRequired',
                      eventId: notification.eventId,
                      observedAt: notification.receivedAt,
                      reason: BrokerStreamReconciliationReason.UnresolvedGap,
                    })
                  const bindings = yield* (yield* IntentBindingStore).bindings(plan.config.alpaca.expectedAccountId)
                  let decision = projectBrokerTradeUpdate(notification, bindings)
                  if (decision._tag === 'ProtectionBindingRequired') {
                    const protectionOrder = yield* source.readProtectionOrder(
                      decision.brokerOrderId,
                      decision.clientOrderId,
                    )
                    if (protectionOrder !== undefined)
                      decision = projectBrokerTradeUpdate(notification, bindings, protectionOrder)
                  }
                  if (decision._tag === 'ProtectionBindingRequired')
                    return yield* retain({
                      _tag: 'ReconcileRequired',
                      eventId: notification.eventId,
                      observedAt: notification.receivedAt,
                      reason: decision.canWait
                        ? BrokerStreamReconciliationReason.ProtectionBindingPending
                        : BrokerStreamReconciliationReason.MissingIntent,
                    })
                  if (decision._tag === 'ReconcileRequired') return yield* retain(decision)
                  const events = yield* BrokerEventStore
                  const orderEventId = (yield* events.ingest(decision.order)).eventId
                  const fill = decision.fill
                  return yield* retain({
                    _tag: 'Projected',
                    eventId: decision.eventId,
                    observedAt: decision.observedAt,
                    orderEventId,
                    ...(fill === undefined ? {} : { fillEventId: (yield* events.ingest(fill)).eventId }),
                  })
                }),
              ).pipe(Effect.result)
              if (Result.isFailure(prepared)) {
                const failure = prepared.failure
                if (
                  failure instanceof ExecutionStoreError &&
                  (failure.failure === 'conflict' || failure.failure === 'decode' || failure.failure === 'invariant')
                ) {
                  const receipt = {
                    _tag: 'ReconcileRequired',
                    eventId: notification.eventId,
                    observedAt: notification.receivedAt,
                    reason: BrokerStreamReconciliationReason.ProjectionConflict,
                  } satisfies BrokerSourceProjectionReceipt
                  return yield* record(receipt)
                }
                return yield* failure
              }
              yield* observeBrokerSourceProjection(prepared.success, false)
              return prepared.success
            }).pipe(
              withObservedStage('bayn.broker.source-event.project', {
                dependency: 'postgresql',
                operation: 'project',
              }),
            ),
            { signal },
          ),
        invalidate: (signal) =>
          managed.runPromise(
            Effect.flatMap(store, (value) => value.invalidate),
            { signal },
          ),
        probeProtection: (signal, cycleId, claimId) => {
          if (plan.config.alpaca.environment !== BrokerEnvironment.Sandbox) return Promise.resolve(undefined)
          const parent = currentOpenTelemetryParentSpan()
          const effect = probeProtectionCycle(cycleId, claimId)
          return managed.runPromise(parent === undefined ? effect : effect.pipe(Effect.withParentSpan(parent)), {
            signal,
          })
        },
        probePendingProtection: (signal, claimId) => {
          if (plan.config.alpaca.environment !== BrokerEnvironment.Sandbox) return Promise.resolve(undefined)
          const parent = currentOpenTelemetryParentSpan()
          const effect = probePendingProtectionRelease(
            plan.config.alpaca.expectedAccountId,
            claimId,
            probeProtectionCycle,
          )
          return managed.runPromise(parent === undefined ? effect : effect.pipe(Effect.withParentSpan(parent)), {
            signal,
          })
        },
        activate: (signal, nextPollNotBeforeMs) =>
          managed.runPromise(
            Effect.flatMap(store, (value) => value.activate(nextPollNotBeforeMs)),
            { signal },
          ),
        poll: (signal, reservation) => {
          const parent = currentOpenTelemetryParentSpan()
          const poll = Effect.gen(function* () {
            // The durable claim must precede HTTP and remain outside completed-work error recovery.
            const persistence = yield* store
            // A healthy predecessor gives the new PAPER feed time to reconnect before its first
            // heartbeat. Recheck freshness while waiting and never hold a claim or spend broker quota.
            if (reservation.handoff === true && sandboxActivity !== undefined) {
              const started = yield* Clock.currentTimeMillis
              const heartbeatMs = Math.min(15_000, Math.floor(plan.config.operationTimeoutMs / 2))
              let status = yield* persistence.activityHandoffStatus
              while (status === 'AwaitHeartbeat' || status === 'AwaitReconnect') {
                const now = yield* Clock.currentTimeMillis
                if (now < started)
                  return yield* observationUnavailable('Broker clock regressed during activity handoff')
                const deadline = started + (status === 'AwaitReconnect' ? 2 * heartbeatMs : heartbeatMs)
                const remaining = deadline - now
                if (remaining <= 0) break
                yield* Effect.sleep(Math.min(250, remaining))
                status = yield* persistence.activityHandoffStatus
              }
              yield* Effect.annotateCurrentSpan({
                'broker.activity_handoff_wait_ms': (yield* Clock.currentTimeMillis) - started,
                'broker.activity_handoff_status': status,
              })
            }
            const requestedAtMs = yield* Clock.currentTimeMillis
            const captureStartDeadlineMs = requestedAtMs + plan.config.operationTimeoutMs
            const interruptedNotBeforeMs = requestedAtMs + interruptedBrokerCaptureCooldownMs
            const claim = yield* persistence.begin(reservation.captureId, interruptedNotBeforeMs)
            if (claim.status !== BrokerObservationClaimStatus.Reserved) {
              return {
                _tag: claim.status === BrokerObservationClaimStatus.QuotaWait ? 'QuotaWait' : 'Unavailable',
                nextPollNotBeforeMs: claim.nextPollNotBeforeMs,
              } as const
            }
            const ticket = claim.ticket
            const claimedAtMs = yield* Clock.currentTimeMillis
            if (claimedAtMs < requestedAtMs)
              return yield* observationUnavailable('Broker observation clock regressed before HTTP')
            yield* budget.beginCapture
            const now = yield* Clock.currentTimeMillis
            if (now < claimedAtMs)
              return yield* observationUnavailable('Broker observation clock regressed before HTTP')
            if (now > captureStartDeadlineMs) {
              const expiredByMs = now - captureStartDeadlineMs
              yield* recordBrokerObservationCaptureOutcome({
                window: classifyQuarterHourWindow(requestedAtMs),
                outcome: BrokerObservationCaptureOutcome.NotStarted,
                failureReason: BrokerObservationCaptureFailureReason.ExpiredUnusedTicket,
                operation: 'none',
                durationSeconds: Math.max(0, (now - requestedAtMs) / 1_000),
              })
              yield* persistence.failed(ticket, yield* budget.nextPollNotBeforeMs)
              yield* Effect.logWarning('Broker observation capture expired before starting').pipe(
                Effect.annotateLogs({
                  'broker.capture_not_started_reason': 'expired_unused_ticket',
                  'broker.capture_start_lateness_ms': expiredByMs,
                }),
              )
              return {
                _tag: 'Unavailable',
                captureNotStarted: { reason: 'ExpiredUnusedTicket', expiredByMs },
                nextPollNotBeforeMs: yield* budget.nextPollNotBeforeMs,
              } as const
            }
            return yield* settleCompletedBrokerObservationPoll(
              Effect.suspend(() => {
                let captureOutcomeRecorded = false
                let captureClock: Clock.Clock | undefined
                let captureWindow = classifyQuarterHourWindow(now)
                let captureStartedNanos = 0n
                const recordCapture = (
                  outcome: BrokerObservationCaptureOutcome,
                  failureReason: BrokerObservationCaptureFailureReason,
                  operation: string,
                ): Effect.Effect<void> => {
                  if (captureOutcomeRecorded) return Effect.void
                  captureOutcomeRecorded = true
                  const durationSeconds =
                    captureClock === undefined
                      ? 0
                      : Math.max(
                          0,
                          Number(captureClock.monotonicTimeNanosUnsafe() - captureStartedNanos) / 1_000_000_000,
                        )
                  return recordBrokerObservationCaptureOutcome({
                    window: captureWindow,
                    outcome,
                    failureReason,
                    operation,
                    durationSeconds,
                  }).pipe(
                    Effect.andThen(
                      Effect.annotateCurrentSpan({
                        'broker.capture.window': captureWindow,
                        'broker.capture.outcome': outcome,
                        'broker.capture.failure_reason': failureReason,
                      }),
                    ),
                    Effect.ignoreCause,
                  )
                }
                return Effect.gen(function* () {
                  captureClock = yield* Clock.Clock
                  captureWindow = classifyQuarterHourWindow(yield* Clock.currentTimeMillis)
                  captureStartedNanos = captureClock.monotonicTimeNanosUnsafe()
                  if (pages.orders.length === 0 && reservation.orderPageHints !== undefined) {
                    pages.orders = reservation.orderPageHints
                    yield* Effect.annotateCurrentSpan('broker.order_page.restored_hints', pages.orders.length).pipe(
                      Effect.ignoreCause,
                    )
                  }
                  const minimumBracketSlideRemainingMs = 8_000
                  const canSlideHistory = (estimatedAdditionalReads: number): Effect.Effect<boolean, BrokerReadError> =>
                    Effect.gen(function* () {
                      const elapsedMs = Math.max(
                        0,
                        Number(captureClock!.monotonicTimeNanosUnsafe() - captureStartedNanos) / 1_000_000,
                      )
                      if (captureTimeoutMs - elapsedMs < minimumBracketSlideRemainingMs) return false
                      if (!(yield* budget.canSpendAdditionalReads(estimatedAdditionalReads))) return false
                      return yield* runReadOnlyStore((value) => value.isTicketUnfenced(ticket)).pipe(
                        Effect.catchCause((cause) =>
                          Cause.hasInterrupts(cause) ? Effect.failCause(cause) : Effect.succeed(false),
                        ),
                      )
                    })
                  let sessionVerified = false
                  const capture = Effect.gen(function* () {
                    const broker = yield* Ref.get(brokerRuntimes)
                    const parent = yield* Effect.currentSpan.pipe(Effect.orDie)
                    const annotations = yield* References.CurrentLogAnnotations
                    return yield* Effect.promise((captureSignal) =>
                      broker.runtime.runPromiseExit(
                        Effect.gen(function* () {
                          const session = yield* BrokerSession
                          sessionVerified = true
                          return yield* captureBrokerObservationWithActivity(
                            broker.capture,
                            session.read,
                            ticket,
                            captureTimeoutMs,
                            sandboxActivity,
                            { canSlideHistory },
                          )
                        }).pipe(Effect.withParentSpan(parent), Effect.annotateLogs(annotations)),
                        { signal: captureSignal },
                      ),
                    ).pipe(
                      Effect.flatMap((exit) =>
                        Exit.isSuccess(exit)
                          ? Effect.succeed(exit.value)
                          : Effect.failCause(
                              Cause.map(exit.cause, (cause) => {
                                if (cause instanceof BrokerReadError) return cause
                                if (cause.cause instanceof BrokerReadError) return cause.cause
                                return new BrokerReadError({
                                  operation: 'preflight',
                                  kind: BrokerReadErrorKind.Forbidden,
                                  retryable: false,
                                  message: 'Broker account read permissions are unavailable',
                                  cause: cause.cause,
                                })
                              }),
                            ),
                      ),
                    )
                  })
                  const isReusableSessionFailure = (cause: Cause.Cause<BrokerReadError>): boolean =>
                    cause.reasons.length > 0 &&
                    cause.reasons.every(
                      (reason) =>
                        reason._tag === 'Fail' &&
                        reason.error.retryable &&
                        reason.error.kind !== BrokerReadErrorKind.Transport &&
                        (reason.error.kind !== BrokerReadErrorKind.Timeout ||
                          reason.error.pollFailureReason === BrokerPollFailureReason.SnapshotRejected),
                    )
                  const runPoolReset = resetBrokerRuntime.pipe(Effect.asVoid)
                  const captureExit = yield* capture.pipe(
                    withObservedStage('bayn.broker.observation.capture', { dependency: 'alpaca' }),
                    Effect.timeoutOrElse({
                      duration: captureTimeoutMs,
                      orElse: () =>
                        Effect.fail(
                          observationUnavailable(
                            sessionVerified
                              ? 'Broker observation polling exceeded its deadline'
                              : 'Broker observation acquisition exceeded its deadline',
                            undefined,
                            sessionVerified
                              ? BrokerPollFailureReason.PollDeadline
                              : BrokerPollFailureReason.AcquisitionDeadline,
                          ),
                        ),
                    }),
                    Effect.onExit((exit) => {
                      if (Exit.isSuccess(exit)) return Effect.void
                      // Defects and interruptions bypass typed failure handling below; dispose the pool immediately.
                      if (!Cause.hasDies(exit.cause) && !Cause.hasInterrupts(exit.cause)) return Effect.void
                      return runPoolReset
                    }),
                    Effect.exit,
                  )
                  if (Exit.isFailure(captureExit)) {
                    const failure = Option.getOrUndefined(Cause.findErrorOption(captureExit.cause))
                    if (
                      failure === undefined ||
                      Cause.hasDies(captureExit.cause) ||
                      Cause.hasInterrupts(captureExit.cause)
                    ) {
                      return yield* Effect.failCause(captureExit.cause)
                    }
                    // A rejected snapshot can reuse its verified connection. Exhausted transport/timeouts
                    // must dispose the old dispatcher AFTER durable failure settlement so hung sockets
                    // cannot block persistence.failed past Restate's abortTimeout.
                    const resetPool = !(sessionVerified && isReusableSessionFailure(captureExit.cause))
                    const classified = classifyBrokerCaptureFailure(failure)
                    yield* recordCapture(
                      BrokerObservationCaptureOutcome.CaptureFailed,
                      classified.failureReason,
                      classified.operation,
                    )
                    const protectionAllowance = resetPool ? undefined : yield* budget.protectionReadAllowance
                    const preserveCutTimestamps =
                      !resetPool && failure.pollFailureReason === BrokerPollFailureReason.SnapshotRejected
                    const failExit = yield* persistence
                      .failed(
                        ticket,
                        yield* budget.nextPollNotBeforeMs,
                        protectionAllowance,
                        preserveCutTimestamps ? { preserveCutTimestamps: true } : undefined,
                      )
                      .pipe(Effect.exit)
                    if (resetPool) yield* runPoolReset
                    if (Exit.isFailure(failExit)) return yield* Effect.failCause(failExit.cause)
                    const diagnostics = brokerPollFailureAnnotations(failure)
                    yield* Effect.annotateCurrentSpan(diagnostics).pipe(Effect.ignoreCause)
                    yield* Effect.logWarning('Broker observation poll failed').pipe(
                      Effect.annotateLogs({
                        'broker.operation': failure.operation,
                        'broker.failure_kind':
                          diagnostics['broker.poll_failure_reason'] === BrokerPollFailureReason.SnapshotRejected
                            ? BrokerPollFailureReason.SnapshotRejected
                            : failure.kind,
                        'broker.retryable': failure.retryable,
                        ...diagnostics,
                        ...(failure.status === undefined ? {} : { 'broker.http_status': failure.status }),
                      }),
                    )
                    return { _tag: 'Unavailable', nextPollNotBeforeMs: yield* budget.nextPollNotBeforeMs } as const
                  }
                  const { snapshot, activityEvidence } = captureExit.value
                  const nextPollNotBeforeMs = yield* budget.nextPollNotBeforeMs
                  const protectionAllowance = yield* budget.protectionReadAllowance
                  const publication = yield* persistence
                    .publish(ticket, snapshot, nextPollNotBeforeMs, protectionAllowance)
                    .pipe(
                      withObservedStage('bayn.broker.observation.publish', { dependency: 'postgresql' }),
                      Effect.result,
                    )
                  if (Result.isFailure(publication)) {
                    yield* recordCapture(
                      BrokerObservationCaptureOutcome.PublicationFailed,
                      BrokerObservationCaptureFailureReason.Publication,
                      'none',
                    )
                    yield* persistence.failed(ticket, nextPollNotBeforeMs, protectionAllowance)
                    yield* Effect.logWarning('Broker observation publication failed').pipe(
                      Effect.annotateLogs(brokerPublicationFailureAnnotations(publication.failure)),
                    )
                    return { _tag: 'Unavailable', nextPollNotBeforeMs } as const
                  }
                  const snapshotHash = publication.success
                  if (snapshotHash === undefined) {
                    yield* recordCapture(
                      BrokerObservationCaptureOutcome.Invalidated,
                      BrokerObservationCaptureFailureReason.None,
                      'none',
                    )
                    yield* persistence.failed(ticket, nextPollNotBeforeMs, protectionAllowance, {
                      preserveCutTimestamps: true,
                    })
                    return { _tag: 'Invalidated', nextPollNotBeforeMs } as const
                  }
                  yield* recordCapture(
                    BrokerObservationCaptureOutcome.Published,
                    BrokerObservationCaptureFailureReason.None,
                    'none',
                  )
                  yield* Effect.logInfo('Broker observation published').pipe(
                    Effect.annotateLogs({
                      'broker.snapshot_hash': snapshotHash,
                      'broker.observed_at': snapshot.observedAt,
                      'broker.pending_cash_fee_count': snapshot.pendingCashFeeCount,
                      'broker.source_revision': plan.config.build.sourceRevision,
                      'broker.next_poll_not_before_ms': nextPollNotBeforeMs,
                    }),
                  )
                  return {
                    _tag: 'Published',
                    snapshotHash,
                    observedAt: snapshot.observedAt,
                    orderPageHints: pages.orders.slice(0, maximumOrderPageHints),
                    ...(activityEvidence === undefined ? {} : { activityEvidence }),
                    nextPollNotBeforeMs,
                  } as const
                }).pipe(
                  Effect.onExit((exit) => {
                    if (Exit.isSuccess(exit) || captureOutcomeRecorded) return Effect.void
                    if (Cause.hasInterruptsOnly(exit.cause)) {
                      return recordCapture(
                        BrokerObservationCaptureOutcome.Interrupted,
                        BrokerObservationCaptureFailureReason.Interrupted,
                        'none',
                      )
                    }
                    if (Cause.hasDies(exit.cause)) {
                      return recordCapture(
                        BrokerObservationCaptureOutcome.Defect,
                        BrokerObservationCaptureFailureReason.Defect,
                        'none',
                      )
                    }
                    const failure = Option.getOrUndefined(Cause.findErrorOption(exit.cause))
                    const classified = classifyBrokerCaptureFailure(failure)
                    return recordCapture(
                      BrokerObservationCaptureOutcome.CaptureFailed,
                      classified.failureReason,
                      classified.operation,
                    )
                  }),
                )
              }),
              budget.nextPollNotBeforeMs,
            )
          }).pipe(
            // A canceled predecessor must not invalidate a newer capture or a published result. Retain the
            // interrupted capture's quota debt; only its still-owned unfinished projection is fenced.
            Effect.onInterrupt(() => Effect.flatMap(store, (value) => value.interrupt(reservation.captureId))),
            withObservedStage('bayn.broker.observation.poll', {
              slowAfterMs: null,
              attributes: { 'bayn.source.revision': plan.config.build.sourceRevision },
            }),
            Effect.annotateLogs({ sourceRevision: plan.config.build.sourceRevision }),
          )
          const sampled = Effect.gen(function* () {
            const startedAtMs = yield* Clock.currentTimeMillis
            const result = yield* poll
            return { poll: result, startedAtMs, completedAtMs: yield* Clock.currentTimeMillis }
          })
          return managed.runPromise(parent === undefined ? sampled : sampled.pipe(Effect.withParentSpan(parent)), {
            signal,
          })
        },
      },
    }
  })
