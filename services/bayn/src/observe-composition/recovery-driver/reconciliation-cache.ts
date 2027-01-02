import { Clock, Effect, Exit, Option, Ref } from 'effect'
import { getNextSnapshot, initialTransition, type SnapshotFrom } from 'xstate'

import type { AutonomousCycleStartupInput } from '../../app'
import { BrokerReadError, BrokerReadErrorKind } from '../../broker/alpaca/failures'
import { BrokerRead } from '../../broker/alpaca/model'
import type { AutonomousCycle } from '../../cycle/model'
import {
  CycleDecisionBuildError,
  CycleRunnerError,
  type CyclePassObservation,
  type CycleRunResult,
  type ReconciliationCadenceState,
} from '../../cycle/runner/model'
import { cyclePassLogFacts } from '../../cycle/runner/pass-decisions'
import { decideIdleReconciliationCadence } from '../../cycle/runner/reconciliation-cadence'
import type { CycleDecisionBindingEvidence } from '../../cycle/store/model'
import { OperationalError } from '../../errors'
import { canonicalJsonEqualV1 } from '../../hash'
import type { BrokerStateVersion } from '../../execution/broker-state-cache'
import { Authority, OrderStatus, ReconciliationStatus, type AuthorityState } from '../../execution/contracts'
import type { IntradayMarketDataService } from '../../market-data/intraday/model'
import type { ReconciliationPassResult } from '../../reconciler'
import type { AutonomousCyclePassObservation } from '../../runtime-state'
import { verifiedObservationSnapshot } from '../../jev/observation'
import { isProtectedEntryTarget } from '../../strategy/runtime-decision'
import {
  decisionSourceRows,
  reconstructBoundIntradaySnapshot,
  type CycleDecisionDocument,
} from '../../shadow-decision-contract'
import { verifiedExecutionMarketDataRowsSnapshot } from '../../shadow-decision-contract/market-data-binding'
import { isReconciliationPreparationContention } from '../../reconciliation/broker-containment'
import { reconciliationObservationCut } from '../../reconciliation/broker-reconciler-program'
import { currentUtcInstant, newYorkDateFromEpochMillis } from '../../time'
import {
  ReconciliationPassTimeoutError,
  observePass,
  reconciliationRunnerError,
  type PricingReconciliationRead,
  type ReconciliationPassError,
} from '../decision-builder'
import type { ObserveAutonomousCycleInput, ObserveDecisionRuntime, ReconciliationRuntime } from '../model'
import { reconciliationPreparationCacheMachine, type PreparationCacheEvent } from './machines'

export type MutationReconciliationCadenceState = ReconciliationCadenceState & {
  readonly lastResult?: ReconciliationPassResult
}

export type RecoveryFirstDecisionBuilder = (
  cycle: AutonomousCycle,
  reconcile: Effect.Effect<ReconciliationPassResult, ReconciliationPassError, ReconciliationRuntime>,
  reconcileForPricing?: PricingReconciliationRead<ReconciliationRuntime>,
) => Effect.Effect<CycleDecisionDocument, CycleDecisionBuildError, ObserveDecisionRuntime>

export const reconciliationReusableUntil = (
  cached: ReconciliationPassResult,
  now: number,
  maximumAgeMs: number,
  authority = cached.riskContext.authority,
): number | undefined => {
  if (
    !Number.isFinite(now) ||
    newYorkDateFromEpochMillis(now) !== cached.riskContext.tradingDate ||
    authority === null ||
    cached.riskContext.authority?.generationHash !== authority.generationHash ||
    cached.riskContext.authority.version !== authority.version ||
    cached.report.reconciliation.status !== ReconciliationStatus.Exact ||
    !cached.report.metrics.accountingExact ||
    cached.riskContext.unknownMutationCount !== 0
  )
    return undefined
  const state = cached.brokerState
  const observations = [
    state.account.observedAt,
    state.positionsObservedAt,
    state.ordersObservedAt,
    cached.report.reconciliation.reconciledAt,
    cached.riskContext.authorityObservedAt,
  ]
  if (observations.some((at) => at === null || !Number.isFinite(Date.parse(at)) || Date.parse(at) > now))
    return undefined
  return Math.min(...observations.map((at) => Date.parse(at ?? ''))) + maximumAgeMs
}

export const unchangedCutReconciliationVersion = (
  previous: ReconciliationPassResult,
  now: number,
  maximumAgeMs: number,
): BrokerStateVersion | undefined => {
  const authority = previous.riskContext.authority
  const freshUntil = reconciliationReusableUntil(previous, now, maximumAgeMs)
  if (
    authority === null ||
    freshUntil === undefined ||
    now >= freshUntil ||
    previous.brokerState.unknownOrderCount !== 0 ||
    previous.brokerState.orders.some((order) => order.status === OrderStatus.PartiallyFilled)
  )
    return undefined
  const { reconciliationId, reconciledAt } = previous.report.reconciliation
  return {
    reconciliationId,
    reconciledAt,
    authorityGenerationHash: authority.generationHash,
    authorityVersion: authority.version,
  }
}

export const sourceWaitReconciliationVersion = (
  previous: ReconciliationPassResult,
  now: number,
  maximumAgeMs: number,
): BrokerStateVersion | undefined => {
  if (
    previous.brokerState.positions.length !== 0 ||
    previous.brokerState.orders.some((order) =>
      [OrderStatus.New, OrderStatus.Pending, OrderStatus.PartiallyFilled].includes(order.status),
    )
  )
    return undefined
  return unchangedCutReconciliationVersion(previous, now, maximumAgeMs)
}

/** Owned by one serialized pass, discarded before its post-mutation continuation. */
export const reconciliationForPreparation = <R>(
  initial: ReconciliationPassResult | undefined,
  refresh: Effect.Effect<ReconciliationPassResult, ReconciliationPassError, R>,
  readAuthority: Effect.Effect<AuthorityState, ReconciliationPassError, R>,
  maximumAgeMs: number,
) =>
  Effect.gen(function* () {
    const baseSnapshot = initialTransition(reconciliationPreparationCacheMachine)[0]
    const initialSnapshot =
      initial === undefined
        ? baseSnapshot
        : getNextSnapshot(reconciliationPreparationCacheMachine, baseSnapshot, {
            type: 'SEED_PREFLIGHT',
            result: initial,
          })
    const state = yield* Ref.make<SnapshotFrom<typeof reconciliationPreparationCacheMachine>>(initialSnapshot)
    const send = (event: PreparationCacheEvent) =>
      Ref.updateAndGet(state, (current) => getNextSnapshot(reconciliationPreparationCacheMachine, current, event))
    const refreshAndRemember = refresh.pipe(
      Effect.onExit((exit) =>
        Exit.isSuccess(exit)
          ? send({ type: 'REFRESH_SUCCEEDED', result: exit.value })
          : send({ type: 'REFRESH_FAILED' }),
      ),
    )
    const refreshIfChanged = Effect.gen(function* () {
      const current = yield* Ref.get(state)
      const cached =
        current.matches('PreflightFresh') || current.matches('ConfirmedFresh') ? current.context.cached : undefined
      if (cached !== undefined) {
        const maybeBroker = yield* Effect.serviceOption(BrokerRead)
        const isReconciliationCurrent = Option.isSome(maybeBroker)
          ? maybeBroker.value.projection?.isReconciliationCurrent
          : undefined
        const cut = reconciliationObservationCut(cached)
        if (cut !== undefined && isReconciliationCurrent !== undefined) {
          const now = yield* Clock.currentTimeMillis
          const version = unchangedCutReconciliationVersion(cached, now, maximumAgeMs)
          if (version !== undefined) {
            const currentCut = yield* isReconciliationCurrent(cut, version).pipe(
              Effect.tapError(() => send({ type: 'REFRESH_FAILED' })),
            )
            if (
              currentCut &&
              unchangedCutReconciliationVersion(cached, yield* Clock.currentTimeMillis, maximumAgeMs) !== undefined
            ) {
              const authority = yield* readAuthority
              if (
                cached.riskContext.authority !== null &&
                cached.riskContext.authority.generationHash === authority.generationHash &&
                cached.riskContext.authority.version === authority.version
              ) {
                if (current.matches('PreflightFresh')) {
                  yield* send({ type: 'CONSUME_PREFLIGHT', authority })
                }
                return cached
              }
            }
          }
        }
      }
      return yield* refreshAndRemember
    })
    return {
      refresh: refreshIfChanged,
      read: Effect.gen(function* () {
        const currentBefore = yield* Ref.get(state)
        if (!currentBefore.matches('PreflightFresh') && !currentBefore.matches('ConfirmedFresh')) {
          return yield* refreshAndRemember
        }
        const now = yield* Clock.currentTimeMillis
        const authority = yield* readAuthority
        const current = yield* Ref.get(state)
        if (current.matches('PreflightFresh')) {
          const next = yield* send({ type: 'CONSUME_PREFLIGHT', authority })
          if (
            next.matches('ConfirmedFresh') &&
            next.context.cached !== undefined &&
            Number.isFinite(now) &&
            newYorkDateFromEpochMillis(now) === next.context.cached.riskContext.tradingDate
          )
            return next.context.cached
          return yield* refreshAndRemember
        }
        const cached = current.matches('ConfirmedFresh') ? current.context.cached : undefined
        if (cached !== undefined && now < (reconciliationReusableUntil(cached, now, maximumAgeMs, authority) ?? now))
          return cached
        return yield* refreshAndRemember
      }),
      readForPricing: (minimumRemainingMs: number) =>
        Effect.gen(function* () {
          const currentBefore = yield* Ref.get(state)
          if (currentBefore.matches('PreflightFresh') || currentBefore.matches('ConfirmedFresh')) {
            // Verify authority before retiring the first-use preflight exemption; pricing always proves prospective coverage.
            const authority = yield* readAuthority
            const now = yield* Clock.currentTimeMillis
            const current = yield* Ref.modify(state, (snapshot) => {
              const next = snapshot.matches('PreflightFresh')
                ? getNextSnapshot(reconciliationPreparationCacheMachine, snapshot, { type: 'USE_FOR_PRICING' })
                : snapshot
              return [next, next] as const
            })
            const cached = current.matches('ConfirmedFresh') ? current.context.cached : undefined
            const freshUntil =
              cached === undefined ? undefined : reconciliationReusableUntil(cached, now, maximumAgeMs, authority)
            if (cached !== undefined && freshUntil !== undefined && now + minimumRemainingMs < freshUntil)
              return { reconciliation: cached, freshUntil }
          }
          const reconciliation = yield* refreshAndRemember
          const refreshedAuthority = yield* readAuthority
          const refreshedAt = yield* Clock.currentTimeMillis
          const refreshedUntil = reconciliationReusableUntil(
            reconciliation,
            refreshedAt,
            maximumAgeMs,
            refreshedAuthority,
          )
          return {
            reconciliation,
            freshUntil:
              refreshedUntil !== undefined && refreshedAt + minimumRemainingMs < refreshedUntil
                ? refreshedUntil
                : undefined,
          }
        }),
    }
  })

export const verifyDecisionBindingEvidence = (
  marketData: IntradayMarketDataService | undefined,
  document: CycleDecisionDocument,
): Effect.Effect<CycleDecisionBindingEvidence, CycleDecisionBuildError> => {
  const binding = document.bindings.decisionMarketData ?? document.bindings.executionMarketData
  const rows = decisionSourceRows(document)
  if (binding === undefined || binding.schemaVersion === 'bayn.reconciled-position-liquidation-binding.v1')
    return Effect.succeed({})
  if (
    marketData === undefined ||
    document.mode === Authority.Observe ||
    rows === undefined ||
    (binding.schemaVersion !== 'bayn.execution-market-data-binding.v3' &&
      binding.schemaVersion !== 'bayn.execution-market-data-binding.v4')
  )
    return Effect.fail(
      new CycleDecisionBuildError({
        failure: 'contract',
        message: 'Decision requires canonical market data and persisted input rows',
      }),
    )
  const inputs = [{ binding, rows }]
  const pricing = document.bindings.executionMarketData
  if (pricing !== undefined && pricing.snapshotId !== binding.snapshotId) {
    if (
      (pricing.schemaVersion !== 'bayn.execution-market-data-binding.v3' &&
        pricing.schemaVersion !== 'bayn.execution-market-data-binding.v4') ||
      document.executionMarketDataRows === undefined
    )
      return Effect.fail(
        new CycleDecisionBuildError({
          failure: 'contract',
          message: 'Pricing requires canonical market data and persisted input rows',
        }),
      )
    inputs.push({ binding: pricing, rows: document.executionMarketDataRows })
  }
  const retainedObservation =
    'strategyDecision' in document && isProtectedEntryTarget(document.strategyDecision)
      ? document.strategyDecision.evidence.observation
      : undefined
  const retainedDecisionSnapshot =
    retainedObservation === undefined ? undefined : verifiedObservationSnapshot(retainedObservation)
  const retainedPricingRows = document.executionMarketDataRows
  const retainedPricingSnapshot =
    retainedPricingRows === undefined ? undefined : verifiedExecutionMarketDataRowsSnapshot(retainedPricingRows)
  return Effect.forEach(inputs, ({ binding: source, rows }, index) => {
    const expectedSnapshotSchema =
      source.schemaVersion === 'bayn.execution-market-data-binding.v4'
        ? 'bayn.simulated-market-snapshot.v2'
        : 'bayn.streaming-market-snapshot.v1'
    const { schemaVersion: _bindingVersion, snapshotSchemaVersion, ...sourceMaterial } = source
    const retainedSnapshot =
      index === 0 && retainedObservation !== undefined && rows === retainedObservation.rows
        ? retainedDecisionSnapshot
        : index === 1 && retainedPricingRows !== undefined && rows === retainedPricingRows
          ? retainedPricingSnapshot
          : undefined
    const snapshot =
      retainedSnapshot !== undefined &&
      snapshotSchemaVersion === expectedSnapshotSchema &&
      retainedSnapshot.manifest.schemaVersion === expectedSnapshotSchema &&
      retainedSnapshot.manifest.snapshotId === source.snapshotId &&
      retainedSnapshot.manifest.contentHash === source.contentHash &&
      retainedSnapshot.manifest.observedAt === source.observedAt &&
      canonicalJsonEqualV1({ ...sourceMaterial, schemaVersion: snapshotSchemaVersion }, retainedSnapshot.manifest)
        ? retainedSnapshot
        : rows === undefined
          ? undefined
          : reconstructBoundIntradaySnapshot(source, rows)
    if (snapshot === undefined)
      return Effect.fail(
        new CycleDecisionBuildError({
          failure: 'contract',
          message: 'Decision or pricing input cut does not reproduce',
        }),
      )
    return marketData.verifyReference(snapshot).pipe(
      Effect.mapError(
        (cause) =>
          new CycleDecisionBuildError({
            failure: 'market-data',
            message: 'Decision source evidence is unavailable',
            cause,
          }),
      ),
    )
  }).pipe(
    Effect.map(
      (references): CycleDecisionBindingEvidence => ({
        simulatedSnapshotReferences: references.filter(
          (reference) => reference.schemaVersion === 'bayn.simulated-snapshot-reference.v2',
        ),
        streamingSnapshotReferences: references.filter(
          (reference) => reference.schemaVersion === 'bayn.streaming-snapshot-reference.v1',
        ),
      }),
    ),
  )
}

export const observeMutationPass = (
  startup: AutonomousCycleStartupInput,
  observation: CyclePassObservation,
): Effect.Effect<AutonomousCyclePassObservation> => {
  const facts = cyclePassLogFacts(observation)
  const log = facts.level === 'INFO' ? Effect.logInfo(facts.message) : Effect.logError(facts.message)
  return observePass(startup.recordPass, observation).pipe(
    Effect.tap(() => log.pipe(Effect.annotateLogs(facts.annotations))),
  )
}

export const markMutationReconciliationCompleted = (
  cadence: Ref.Ref<MutationReconciliationCadenceState>,
  lastResult: ReconciliationPassResult,
): Effect.Effect<void> =>
  Clock.currentTimeNanos.pipe(
    Effect.flatMap((lastAttemptAtNanos) => Ref.set(cadence, { lastAttemptAtNanos, lastResult })),
  )

export const attemptMutationIdleReconciliation = (
  cadence: Ref.Ref<MutationReconciliationCadenceState>,
  reconcile: Effect.Effect<ReconciliationPassResult, ReconciliationPassError, ReconciliationRuntime>,
): Effect.Effect<ReconciliationPassResult, CycleRunnerError, ObserveDecisionRuntime> =>
  Clock.currentTimeNanos.pipe(
    Effect.tap((lastAttemptAtNanos) => Ref.set(cadence, { lastAttemptAtNanos })),
    Effect.andThen(
      reconcile.pipe(
        Effect.mapError(reconciliationRunnerError),
        Effect.tapError((lastFailure) =>
          Clock.currentTimeNanos.pipe(
            Effect.flatMap((lastAttemptAtNanos) => Ref.set(cadence, { lastAttemptAtNanos, lastFailure })),
          ),
        ),
      ),
    ),
  )

export const pendingBrokerReconciliation = (error: CycleRunnerError): BrokerReadError | undefined =>
  error.operation === 'reconcile' &&
  error.cause instanceof OperationalError &&
  error.cause.operation === 'reconciliation' &&
  error.cause.cause instanceof BrokerReadError &&
  error.cause.cause.kind === BrokerReadErrorKind.ObservationPending
    ? error.cause.cause
    : undefined

export const isMissingBrokerObservation = (error: CycleRunnerError): boolean =>
  error.operation === 'reconcile' &&
  error.cause instanceof OperationalError &&
  error.cause.operation === 'reconciliation' &&
  error.cause.cause instanceof BrokerReadError &&
  error.cause.cause.operation === 'preflight' &&
  error.cause.cause.kind === BrokerReadErrorKind.Timeout &&
  error.cause.cause.retryable &&
  error.cause.cause.observationFailure === 'NO_ADMISSIBLE_CUT'

export const isBusyReconciliationPreparation = (error: CycleRunnerError): boolean =>
  error.operation === 'reconcile' &&
  error.cause instanceof OperationalError &&
  isReconciliationPreparationContention(error.cause.cause)

export const isReconciliationPassTimeout = (error: CycleRunnerError): boolean =>
  error.operation === 'reconcile' &&
  error.cause instanceof OperationalError &&
  error.cause.operation === 'reconciliation' &&
  error.cause.cause instanceof ReconciliationPassTimeoutError

export const reconciliationMissReason = (
  error: CycleRunnerError,
):
  | 'BROKER_OBSERVATION_PENDING'
  | 'NO_ADMISSIBLE_CUT'
  | 'PREPARATION_CONTENTION'
  | 'RECONCILIATION_TIMEOUT'
  | 'RECONCILIATION_FAILED' => {
  if (pendingBrokerReconciliation(error) !== undefined) return 'BROKER_OBSERVATION_PENDING'
  if (isMissingBrokerObservation(error)) return 'NO_ADMISSIBLE_CUT'
  if (isBusyReconciliationPreparation(error)) return 'PREPARATION_CONTENTION'
  if (
    error.cause instanceof OperationalError &&
    (error.cause.cause instanceof ReconciliationPassTimeoutError ||
      (error.cause.cause instanceof BrokerReadError && error.cause.cause.kind === BrokerReadErrorKind.Timeout))
  )
    return 'RECONCILIATION_TIMEOUT'
  return 'RECONCILIATION_FAILED'
}

export const routeDecisionReconciliationFailure = (error: CycleRunnerError): CycleRunnerError => {
  if (error.operation !== 'build-decision' || !(error.cause instanceof CycleDecisionBuildError)) return error
  const cause = error.cause.cause
  return cause instanceof OperationalError &&
    cause.operation === 'reconciliation' &&
    cause.retryable &&
    (isReconciliationPreparationContention(cause.cause) ||
      (cause.cause instanceof BrokerReadError && cause.cause.kind === BrokerReadErrorKind.ObservationPending))
    ? new CycleRunnerError({ operation: 'reconcile', failure: error.failure, message: error.message, cause })
    : error
}

export const reconcileMutationBeforeExternallyDrivenAdvance = (
  input: ObserveAutonomousCycleInput,
  maximumAgeMs: number,
  cadence: Ref.Ref<MutationReconciliationCadenceState>,
  reconcile: Effect.Effect<ReconciliationPassResult, ReconciliationPassError, ReconciliationRuntime>,
  requirePreflight: boolean,
): Effect.Effect<ReconciliationPassResult | undefined, CycleRunnerError, ObserveDecisionRuntime> =>
  Effect.gen(function* () {
    const nowNanos = yield* Clock.currentTimeNanos
    const state = yield* Ref.get(cadence)
    const decision = decideIdleReconciliationCadence(state, nowNanos, input.reconciliationIntervalMs)
    if (
      decision._tag === 'RECONCILE' ||
      // An admitted wake can find a fresh projection, a released preparation lease, or a recovered pass before the timer.
      // Revalidate the durable fences; provider failures retain their existing recovery backoff.
      (state.lastFailure !== undefined &&
        (pendingBrokerReconciliation(state.lastFailure) !== undefined ||
          isMissingBrokerObservation(state.lastFailure) ||
          isBusyReconciliationPreparation(state.lastFailure) ||
          isReconciliationPassTimeout(state.lastFailure)))
    )
      return yield* attemptMutationIdleReconciliation(cadence, reconcile)
    else if (state.lastFailure !== undefined) return yield* state.lastFailure
    const previous = state.lastResult
    if (previous === undefined)
      return requirePreflight ? yield* attemptMutationIdleReconciliation(cadence, reconcile) : undefined
    const { projection } = yield* BrokerRead
    const cut = reconciliationObservationCut(previous)
    if (cut !== undefined && projection?.isReconciliationCurrent !== undefined) {
      const freshnessLimit = Math.min(maximumAgeMs, input.reconciliationIntervalMs)
      const now = yield* Clock.currentTimeMillis
      const version = unchangedCutReconciliationVersion(previous, now, freshnessLimit)
      if (version !== undefined) {
        const current = yield* projection.isReconciliationCurrent(cut, version).pipe(
          Effect.mapError(reconciliationRunnerError),
          Effect.tapError((lastFailure) =>
            Clock.currentTimeNanos.pipe(
              Effect.flatMap((lastAttemptAtNanos) => Ref.set(cadence, { lastAttemptAtNanos, lastFailure })),
            ),
          ),
        )
        if (
          current &&
          unchangedCutReconciliationVersion(previous, yield* Clock.currentTimeMillis, freshnessLimit) !== undefined
        )
          return previous
      }
    }
    return yield* attemptMutationIdleReconciliation(cadence, reconcile)
  })

export const observeMutationCycleResult = (
  startup: AutonomousCycleStartupInput,
  result: CycleRunResult,
): Effect.Effect<AutonomousCyclePassObservation> =>
  currentUtcInstant.pipe(
    Effect.flatMap((observedAt) => observeMutationPass(startup, { outcome: 'SUCCEEDED', observedAt, result })),
  )
