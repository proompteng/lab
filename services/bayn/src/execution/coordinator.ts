import { Cause, Clock, Data, Effect, Match, Option, Result } from 'effect'

import {
  BrokerMutation,
  type BrokerMutationError,
  MutationOperation,
  unknownOutcome,
} from '../broker/alpaca-mutations/model'
import { BrokerRead, type BrokerReadShape } from '../broker/alpaca/model'
import { IntentState, type Intent } from './contracts'
import type { ProtectionCloseCommit } from './mutations/model'
import {
  cancellationIdentity,
  decideCancelFailure,
  decideCancelSuccess,
  decideInterruptedStart,
  decideRecoveryFailure,
  decideRecoverySuccess,
  decideSubmitFailure,
  decideSubmitSuccess,
  defaultSubmitLeaseDurationMs,
  encodeOrder,
  ensureRecoveryDelay,
  makeDryRunSubmit,
  nextInstant,
  recoveryObservationRequiresPersistence,
  selectRecovery,
  selectStoredIntent,
  submitLeaseExpiresAt,
  validateActiveSubmitRiskDecision,
  validateRecovery,
  type CancelPersistenceDecision,
  type DryRunSubmitDecision,
  type ExecutionDecisionFailure,
  type RecoveryPersistenceDecision,
  type SubmitPersistenceDecision,
} from './coordinator-decisions'
import { IntentStore, type IntentStoreError, type StoredIntent } from './intents/domain'
import {
  MutationEventType,
  MutationStore,
  MutationStoreError,
  type ExpiredEntryCancellationAdmission,
  type MutationEvent,
} from './mutations/model'
import { retryWriterAcquisition, WriterFence, type WriterFenceError } from './writer-fence'
import { currentUtcInstant, utcInstantFromEpochMillis } from '../time'

import { withObservedStage } from '../telemetry'
import { SubmissionDenialReason } from './submission-denial'

export enum ExecutionFailure {
  IntentNotFound = 'INTENT_NOT_FOUND',
  InvalidState = 'INVALID_STATE',
  RecoveryTooEarly = 'RECOVERY_TOO_EARLY',
}

export class ExecutionError extends Data.TaggedError('ExecutionError')<{
  readonly operation: MutationOperation
  readonly failure: ExecutionFailure
  readonly message: string
  readonly eligibleAt?: string
  readonly cause?: unknown
}> {}

export interface DryRunSubmit extends DryRunSubmitDecision {}

interface MutationServices {
  readonly mutations: MutationStore['Service']
  readonly broker: BrokerMutation['Service']
}

interface RecoveryServices {
  readonly mutations: MutationStore['Service']
  readonly broker: BrokerReadShape
}

const currentInstant = currentUtcInstant

const executionError = (failure: ExecutionDecisionFailure): ExecutionError =>
  Match.value(failure).pipe(
    Match.tagsExhaustive({
      IntentMissing: ({ operation, intentId }) =>
        new ExecutionError({
          operation,
          failure: ExecutionFailure.IntentNotFound,
          message: `intent ${intentId} does not exist`,
        }),
      InvalidRiskDecision: ({ operationLabel }) =>
        new ExecutionError({
          operation: MutationOperation.Submit,
          failure: ExecutionFailure.InvalidState,
          message: `${operationLabel} requires one committed approved intent and matching risk decision`,
        }),
      ExpiredRiskDecision: ({ operationLabel, expiresAt }) =>
        new ExecutionError({
          operation: MutationOperation.Submit,
          failure: ExecutionFailure.InvalidState,
          message: `${operationLabel} risk decision expired at ${expiresAt}`,
        }),
      OrderCanonicalizationFailed: ({ operation, message, cause }) =>
        new ExecutionError({
          operation,
          failure: ExecutionFailure.InvalidState,
          message,
          cause,
        }),
      CancellationOrderMissing: () =>
        new ExecutionError({
          operation: MutationOperation.Cancel,
          failure: ExecutionFailure.InvalidState,
          message: 'cancellation requires a positively identified broker order',
        }),
      MutationMissing: ({ operation }) =>
        new ExecutionError({
          operation,
          failure: ExecutionFailure.InvalidState,
          message: 'mutation does not exist',
        }),
      SubmitRecoveryBlockedByCancellation: () =>
        new ExecutionError({
          operation: MutationOperation.Submit,
          failure: ExecutionFailure.InvalidState,
          message: 'submit recovery requires the durable cancellation to recover first',
        }),
      InvalidRecovery: ({ operation }) =>
        new ExecutionError({
          operation,
          failure: ExecutionFailure.InvalidState,
          message: 'durable mutation identity or intent state does not permit broker recovery',
        }),
      RecoveryTooEarly: ({ operation, eligibleAt }) =>
        new ExecutionError({
          operation,
          failure: ExecutionFailure.RecoveryTooEarly,
          message: `broker lookup is not allowed before ${eligibleAt}`,
          eligibleAt,
        }),
      InvalidInstant: ({ operation, field, value }) =>
        new ExecutionError({
          operation,
          failure: ExecutionFailure.InvalidState,
          message: `execution coordinator ${field} instant is invalid: ${value}`,
        }),
    }),
  )

const liftDecision = <A>(decision: Result.Result<A, ExecutionDecisionFailure>): Effect.Effect<A, ExecutionError> =>
  Effect.fromResult(decision).pipe(Effect.mapError(executionError))

const readIntent = (
  operation: MutationOperation,
  intentId: string,
): Effect.Effect<StoredIntent, ExecutionError | IntentStoreError, IntentStore> =>
  Effect.flatMap(IntentStore, (store) =>
    store
      .read(intentId)
      .pipe(Effect.flatMap((stored) => liftDecision(selectStoredIntent(operation, intentId, stored)))),
  )

const requireActiveSubmitRiskDecision = (
  stored: StoredIntent,
  operationLabel = 'submission',
): Effect.Effect<StoredIntent, ExecutionError> =>
  Clock.currentTimeMillis.pipe(
    Effect.flatMap((currentTimeMillis) =>
      liftDecision(validateActiveSubmitRiskDecision(stored, currentTimeMillis, operationLabel)),
    ),
  )

export const dryRunSubmit = (
  intentId: string,
): Effect.Effect<DryRunSubmit, ExecutionError | IntentStoreError, IntentStore> =>
  readIntent(MutationOperation.Submit, intentId).pipe(
    Effect.flatMap((stored) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((currentTimeMillis) => liftDecision(makeDryRunSubmit(stored, currentTimeMillis))),
      ),
    ),
  )

// nextInstant may put STARTED ahead of the local clock. Never move a broker timestamp.
const localOutcomeInstant = (started: MutationEvent) =>
  currentInstant.pipe(Effect.map((now) => (now < started.occurredAt ? started.occurredAt : now)))

const denyStartedSubmit = (
  mutations: MutationStore['Service'],
  started: MutationEvent,
  denialReason: SubmissionDenialReason,
) =>
  localOutcomeInstant(started).pipe(
    Effect.flatMap((occurredAt) =>
      mutations.submitDenied(started.intentId, started.requestHash, occurredAt, denialReason),
    ),
  )

const replayRecoveredSubmit = (
  mutations: MutationStore['Service'],
  started: MutationEvent,
  expectedBrokerOrderId: string | undefined,
  conflict: MutationStoreError,
) =>
  mutations
    .latest(started.intentId, MutationOperation.Submit)
    .pipe(
      Effect.flatMap((latest) =>
        latest !== undefined &&
        latest.eventType === MutationEventType.RecoveryFound &&
        latest.requestHash === started.requestHash &&
        (expectedBrokerOrderId === undefined || latest.brokerOrderId === expectedBrokerOrderId)
          ? Effect.succeed(latest)
          : Effect.fail(conflict),
      ),
    )

const persistSubmitDecision = (
  services: MutationServices,
  started: MutationEvent,
  decision: SubmitPersistenceDecision,
) =>
  Match.value(decision).pipe(
    Match.tagsExhaustive({
      SubmitAccepted: ({ order, evidence, terminalOutcome }) =>
        services.mutations.submitAccepted(started.intentId, started.requestHash, order, evidence, terminalOutcome).pipe(
          Effect.catchIf(
            (error): error is MutationStoreError => error instanceof MutationStoreError && error.failure === 'conflict',
            (conflict) => replayRecoveredSubmit(services.mutations, started, order.brokerOrderId, conflict),
          ),
        ),
      SubmitRejected: ({ evidence }) =>
        services.mutations.submitRejected(started.intentId, started.requestHash, evidence),
      SubmitDenied: ({ denialReason }) => denyStartedSubmit(services.mutations, started, denialReason),
      SubmitUnknown: ({ brokerOrderId, evidence }) =>
        (evidence === undefined ? localOutcomeInstant(started) : Effect.succeed(evidence.observedAt)).pipe(
          Effect.flatMap((occurredAt) =>
            services.mutations
              .submitUnknown(started.intentId, started.requestHash, occurredAt, evidence, brokerOrderId)
              .pipe(
                Effect.catchIf(
                  (error): error is MutationStoreError =>
                    error instanceof MutationStoreError && error.failure === 'conflict',
                  (conflict) => replayRecoveredSubmit(services.mutations, started, brokerOrderId, conflict),
                ),
              ),
          ),
        ),
    }),
  )

const persistSubmitDecisionWithRetry = (
  services: MutationServices,
  started: MutationEvent,
  decision: SubmitPersistenceDecision,
): Effect.Effect<MutationEvent, BrokerMutationError | MutationStoreError | WriterFenceError, WriterFence> =>
  Effect.flatMap(WriterFence, (fence) =>
    retryWriterAcquisition(
      fence,
      Effect.suspend(() => persistSubmitDecision(services, started, decision)),
      {
        stage: 'bayn.execution.submit-outcome-contention-backoff',
        // A broker outcome is already in hand; retry transient WriterFence contention before failing.
        acquisitionDelaysMs: [25, 50, 100, 200, 400, 800],
        mapFenceError: (error) =>
          decision._tag === 'SubmitDenied'
            ? error
            : unknownOutcome({
                operation: MutationOperation.Submit,
                message: 'final submit persistence failed after broker transmission began',
                cause: error,
              }),
      },
    ),
  )

const submitToBroker = (
  services: MutationServices,
  intent: Intent,
  started: MutationEvent,
  request: DryRunSubmitDecision['request'],
) => {
  const submittedIntent: Intent = { ...intent, state: IntentState.IoStarted }
  // Run broker preflight and POST /v2/orders outside WriterFence. Durable TX 1/TX 2 submit leases
  // fence concurrent reconcile and recover until TX 3 commits the broker outcome and deletes the lease.
  return Effect.suspend(() => services.broker.submit(submittedIntent)).pipe(
    Effect.matchCauseEffect({
      onFailure: (
        cause,
      ): Effect.Effect<
        MutationEvent,
        BrokerMutationError | ExecutionError | MutationStoreError | WriterFenceError,
        WriterFence
      > => {
        const reason = cause.reasons.length === 1 ? cause.reasons[0] : undefined
        if (reason !== undefined && Cause.isFailReason(reason)) {
          return persistSubmitDecisionWithRetry(
            services,
            started,
            decideSubmitFailure(started.requestHash, reason.error),
          )
        }
        // A failed cleanup or interruption cannot be reduced to a known broker outcome. Keep SUBMIT_STARTED
        // for lookup-only recovery rather than terminalizing the intent from the first failure alone.
        return Effect.failCause(
          Cause.map(
            cause,
            (error) =>
              new ExecutionError({
                operation: MutationOperation.Submit,
                failure: ExecutionFailure.InvalidState,
                message: 'broker submission failed without one recoverable outcome',
                cause: error,
              }),
          ),
        )
      },
      onSuccess: (receipt) =>
        persistSubmitDecisionWithRetry(
          services,
          started,
          decideSubmitSuccess(submittedIntent, { requestHash: started.requestHash, request }, receipt),
        ),
    }),
  )
}

const continueStartedSubmit = (
  services: MutationServices,
  approved: StoredIntent,
  started: MutationEvent,
  request: DryRunSubmitDecision['request'],
): Effect.Effect<
  MutationEvent,
  BrokerMutationError | ExecutionError | MutationStoreError | WriterFenceError,
  WriterFence
> =>
  Clock.currentTimeMillis.pipe(
    Effect.flatMap(
      (
        currentTimeMillis,
      ): Effect.Effect<
        MutationEvent,
        BrokerMutationError | ExecutionError | MutationStoreError | WriterFenceError,
        WriterFence
      > => {
        // Admission committed the exact request and APPROVED -> IO_STARTED transition. PostgreSQL makes the intent
        // terms and bound decision immutable; only time needs rechecking here. The final broker guard rereads live
        // DB state under TX 2 WriterFence before releasing the lock for unlocked POST /v2/orders.
        const validation = validateActiveSubmitRiskDecision(approved, currentTimeMillis, 'final submission')
        if (Result.isSuccess(validation)) return submitToBroker(services, validation.success.intent, started, request)
        return validation.failure._tag === 'ExpiredRiskDecision'
          ? persistSubmitDecisionWithRetry(services, started, {
              _tag: 'SubmitDenied',
              denialReason: SubmissionDenialReason.ExpiredRiskDecision,
            })
          : Effect.fail(executionError(validation.failure))
      },
    ),
  )

const startSubmit = (
  services: MutationServices,
  stored: StoredIntent,
  requestHash: string,
  request: DryRunSubmitDecision['request'],
  consistencyDelayMs: number,
  closeOnly: boolean,
  leaseDurationMs: number,
) =>
  requireActiveSubmitRiskDecision(stored).pipe(
    Effect.andThen(currentInstant),
    Effect.flatMap((occurredAt) =>
      liftDecision(nextInstant(MutationOperation.Submit, stored.updatedAt, occurredAt)).pipe(
        Effect.flatMap((nextOccurredAt) =>
          liftDecision(submitLeaseExpiresAt(nextOccurredAt, leaseDurationMs)).pipe(
            Effect.flatMap((leaseExpiresAt) =>
              services.mutations.beginSubmit(
                stored.intent.intentId,
                requestHash,
                consistencyDelayMs,
                nextOccurredAt,
                closeOnly,
                undefined,
                leaseExpiresAt,
              ),
            ),
          ),
        ),
      ),
    ),
    Effect.flatMap((started) => {
      if (!started.started) return Effect.succeed(started.event)
      return continueStartedSubmit(services, stored, started.event, request)
    }),
  )

const runSubmit = (
  services: MutationServices,
  intentId: string,
  consistencyDelayMs: number,
  closeOnly: boolean,
  leaseDurationMs: number,
) =>
  Effect.gen(function* () {
    // Own the complete decoded snapshot before admission yields. Reader aliases must not alter the encoded request
    // or the risk decision retained across the independent durable-start commit.
    const stored = structuredClone(yield* readIntent(MutationOperation.Submit, intentId))
    const { request, requestHash } = yield* liftDecision(encodeOrder(MutationOperation.Submit, stored.intent))
    if (stored.intent.state !== IntentState.Approved) {
      const existing = yield* services.mutations.latest(intentId, MutationOperation.Submit)
      if (existing !== undefined)
        return yield* services.mutations
          .beginSubmit(intentId, requestHash, consistencyDelayMs, existing.occurredAt, closeOnly)
          .pipe(Effect.map(({ event }) => event))
    }
    // An APPROVED intent has no committed start. beginSubmit still checks replay under the writer fence, including
    // a competing submission that commits after this read, before it can return started: true.
    return yield* startSubmit(services, stored, requestHash, request, consistencyDelayMs, closeOnly, leaseDurationMs)
  })

export const submit = (
  intentId: string,
  consistencyDelayMs: number,
  closeOnly = false,
  leaseDurationMs = defaultSubmitLeaseDurationMs,
) =>
  Effect.all({
    mutations: MutationStore,
    broker: BrokerMutation,
  }).pipe(
    Effect.flatMap((services) => runSubmit(services, intentId, consistencyDelayMs, closeOnly, leaseDurationMs)),
    withObservedStage('bayn.execution.submit', { operation: closeOnly ? 'close' : 'entry' }),
    Effect.annotateLogs({ intentId, closeOnly }),
  )

export type PreparedProtectionClose = ProtectionCloseCommit & {
  readonly intent: Intent
  readonly riskDecisionId: string
  readonly approvedAt: string
}

export const submitProtectionClose = (
  prepared: PreparedProtectionClose,
  consistencyDelayMs: number,
  leaseDurationMs = defaultSubmitLeaseDurationMs,
) =>
  Effect.gen(function* () {
    const services: MutationServices = { mutations: yield* MutationStore, broker: yield* BrokerMutation }
    const intent = { ...structuredClone(prepared.intent), riskDecisionId: prepared.riskDecisionId }
    const { request, requestHash } = yield* liftDecision(encodeOrder(MutationOperation.Submit, intent))
    const requestedAt = yield* currentInstant
    const occurredAt = yield* liftDecision(nextInstant(MutationOperation.Submit, prepared.approvedAt, requestedAt))
    const leaseExpiresAt = yield* liftDecision(submitLeaseExpiresAt(occurredAt, leaseDurationMs))
    const started = yield* services.mutations.beginSubmit(
      intent.intentId,
      requestHash,
      consistencyDelayMs,
      occurredAt,
      true,
      prepared,
      leaseExpiresAt,
    )
    return started.started ? yield* submitToBroker(services, intent, started.event, request) : started.event
  }).pipe(
    withObservedStage('bayn.execution.submit', { operation: 'protection-close' }),
    Effect.annotateLogs({ intentId: prepared.intent.intentId, closeOnly: true }),
  )

const persistCancelDecision = (
  services: MutationServices,
  started: MutationEvent,
  brokerOrderId: string,
  decision: CancelPersistenceDecision,
) =>
  Match.value(decision).pipe(
    Match.tagsExhaustive({
      CancelAccepted: ({ evidence }) =>
        services.mutations.cancelAccepted(started.intentId, started.requestHash, brokerOrderId, evidence),
      CancelUnknown: ({ evidence }) =>
        (evidence === undefined ? localOutcomeInstant(started) : Effect.succeed(evidence.observedAt)).pipe(
          Effect.flatMap((occurredAt) =>
            services.mutations.cancelUnknown(
              started.intentId,
              started.requestHash,
              brokerOrderId,
              occurredAt,
              evidence,
            ),
          ),
        ),
    }),
  )

const cancelAtBroker = (services: MutationServices, started: MutationEvent, brokerOrderId: string) =>
  services.broker.cancel(brokerOrderId).pipe(
    Effect.matchEffect({
      onFailure: (error) => persistCancelDecision(services, started, brokerOrderId, decideCancelFailure(error)),
      onSuccess: (receipt) =>
        persistCancelDecision(
          services,
          started,
          brokerOrderId,
          decideCancelSuccess(brokerOrderId, started.requestHash, receipt),
        ),
    }),
  )

const startCancel = (
  services: MutationServices,
  stored: StoredIntent,
  requestHash: string,
  brokerOrderId: string,
  consistencyDelayMs: number,
  expiredEntryCancellation?: ExpiredEntryCancellationAdmission,
) =>
  currentInstant.pipe(
    Effect.flatMap((occurredAt) =>
      liftDecision(nextInstant(MutationOperation.Cancel, stored.updatedAt, occurredAt)).pipe(
        Effect.flatMap((nextOccurredAt) =>
          services.mutations.beginCancel(
            stored.intent.intentId,
            requestHash,
            brokerOrderId,
            consistencyDelayMs,
            nextOccurredAt,
            expiredEntryCancellation,
          ),
        ),
      ),
    ),
    Effect.flatMap((started) =>
      started.started ? cancelAtBroker(services, started.event, brokerOrderId) : Effect.succeed(started.event),
    ),
  )

const runCancel = (
  services: MutationServices,
  intentId: string,
  consistencyDelayMs: number,
  expiredEntryCancellation?: ExpiredEntryCancellationAdmission,
) =>
  services.mutations
    .latest(intentId, MutationOperation.Cancel)
    .pipe(
      Effect.flatMap((existing) =>
        services.mutations
          .latest(intentId, MutationOperation.Submit)
          .pipe(
            Effect.flatMap((submitted) =>
              liftDecision(cancellationIdentity(submitted)).pipe(
                Effect.flatMap(({ brokerOrderId, requestHash }) =>
                  existing === undefined
                    ? readIntent(MutationOperation.Cancel, intentId).pipe(
                        Effect.flatMap((stored) =>
                          startCancel(
                            services,
                            stored,
                            requestHash,
                            brokerOrderId,
                            consistencyDelayMs,
                            expiredEntryCancellation,
                          ),
                        ),
                      )
                    : services.mutations
                        .beginCancel(
                          intentId,
                          requestHash,
                          brokerOrderId,
                          consistencyDelayMs,
                          existing.occurredAt,
                          expiredEntryCancellation,
                        )
                        .pipe(Effect.map(({ event }) => event)),
                ),
              ),
            ),
          ),
      ),
    )

export const cancel = (
  intentId: string,
  consistencyDelayMs: number,
  expiredEntryCancellation?: ExpiredEntryCancellationAdmission,
) =>
  Effect.all({
    mutations: MutationStore,
    broker: BrokerMutation,
  }).pipe(Effect.flatMap((services) => runCancel(services, intentId, consistencyDelayMs, expiredEntryCancellation)))

export interface RecoverOptions {
  /**
   * Under restricted (`CloseOnly`) authority, allow a read-only positive broker match (`orderByClientId` -> exact
   * `RecoveryFound`) to resolve `SUBMIT_STARTED` before the submit lease expires so filled positions can restore
   * stop-loss protection immediately. Negative or failed lookups still defer until lease expiry without writing to
   * PostgreSQL or clearing the lease.
   */
  readonly allowPositiveLeaseRecovery?: boolean
  /** Structural option shared with `ExecutionProgram.recover`; broker-state cache handling lives in `runtime-program.ts`. */
  readonly preserveBrokerStateCache?: boolean
}

const markInterruptedStart = (
  mutations: MutationStore['Service'],
  event: MutationEvent,
  occurredAt: string,
  requireExpiredSubmitLease = true,
) =>
  Match.value(decideInterruptedStart(event, occurredAt)).pipe(
    Match.tagsExhaustive({
      MarkSubmitUnknown: ({ event: started, occurredAt: interruptedAt }) =>
        mutations
          .submitUnknown(
            started.intentId,
            started.requestHash,
            interruptedAt,
            undefined,
            undefined,
            requireExpiredSubmitLease ? { requireExpiredSubmitLease: true } : undefined,
          )
          .pipe(
            Effect.catchIf(
              (error): error is MutationStoreError =>
                !requireExpiredSubmitLease &&
                error instanceof MutationStoreError &&
                error.failure === 'conflict' &&
                error.activeSubmitLeaseExpiresAt === undefined,
              (conflict) =>
                mutations
                  .latest(started.intentId, MutationOperation.Submit)
                  .pipe(
                    Effect.flatMap((latest) =>
                      latest !== undefined &&
                      latest.requestHash === started.requestHash &&
                      (latest.eventType === MutationEventType.SubmitUnknown ||
                        latest.eventType === MutationEventType.SubmitAccepted ||
                        latest.eventType === MutationEventType.RecoveryFound)
                        ? Effect.succeed(latest)
                        : Effect.fail(conflict),
                    ),
                  ),
            ),
            Effect.mapError((error) =>
              error instanceof MutationStoreError && error.activeSubmitLeaseExpiresAt !== undefined
                ? new ExecutionError({
                    operation: MutationOperation.Submit,
                    failure: ExecutionFailure.RecoveryTooEarly,
                    message: `broker lookup is not allowed before ${error.activeSubmitLeaseExpiresAt}`,
                    eligibleAt: error.activeSubmitLeaseExpiresAt,
                    cause: error,
                  })
                : error,
            ),
          ),
      MarkCancelUnknown: ({ event: started, brokerOrderId, occurredAt: interruptedAt }) =>
        mutations.cancelUnknown(started.intentId, started.requestHash, brokerOrderId, interruptedAt),
      KeepMutation: ({ event: current }) => Effect.succeed(current),
    }),
  )

const persistRecoveryDecision = (
  services: RecoveryServices,
  intentId: string,
  operation: MutationOperation,
  requestHash: string,
  current: MutationEvent,
  decision: RecoveryPersistenceDecision,
) =>
  recoveryObservationRequiresPersistence(current, decision)
    ? Match.value(decision).pipe(
        Match.tagsExhaustive({
          RecoveryFound: ({ brokerOrderId, evidence, terminalOutcome, order }) =>
            services.mutations.recoveryFound(
              intentId,
              operation,
              requestHash,
              brokerOrderId,
              evidence,
              terminalOutcome,
              order,
            ),
          RecoveryNotFound: ({ evidence }) =>
            services.mutations.recoveryNotFound(intentId, operation, requestHash, evidence),
          RecoveryUnknown: ({ evidence }) =>
            (evidence === undefined ? currentInstant : Effect.succeed(evidence.observedAt)).pipe(
              Effect.flatMap((occurredAt) =>
                services.mutations.recoveryUnknown(intentId, operation, requestHash, occurredAt, evidence),
              ),
            ),
        }),
      )
    : Effect.succeed(current)

const recoveryPreservesBrokerObservation = (
  operation: MutationOperation,
  interrupted: MutationEvent,
  decision: RecoveryPersistenceDecision,
): boolean =>
  operation === MutationOperation.Submit &&
  interrupted.eventType === MutationEventType.SubmitAccepted &&
  decision._tag === 'RecoveryFound' &&
  decision.terminalOutcome !== undefined &&
  decision.order !== undefined &&
  decision.order.updatedAt !== undefined &&
  (decision.order.legs ?? []).every((leg) => leg.updatedAt !== undefined)

const recoverAtBroker = (
  services: RecoveryServices,
  stored: StoredIntent,
  operation: MutationOperation,
  interrupted: MutationEvent,
  submitted?: MutationEvent,
) =>
  services.broker.orderByClientId(stored.intent.clientOrderId).pipe(
    Effect.matchEffect({
      onFailure: (error) =>
        persistRecoveryDecision(
          services,
          stored.intent.intentId,
          operation,
          interrupted.requestHash,
          interrupted,
          decideRecoveryFailure(error),
        ),
      onSuccess: (result) =>
        Effect.gen(function* () {
          const decision = decideRecoverySuccess(stored.intent, operation, interrupted, result, submitted)
          if (
            decision._tag === 'RecoveryFound' &&
            recoveryObservationRequiresPersistence(interrupted, decision) &&
            !recoveryPreservesBrokerObservation(operation, interrupted, decision)
          )
            yield* services.broker.projection?.withMutation(Effect.void) ?? Effect.void
          return yield* persistRecoveryDecision(
            services,
            stored.intent.intentId,
            operation,
            interrupted.requestHash,
            interrupted,
            decision,
          )
        }),
    }),
  )

const continueRecovery = (
  services: RecoveryServices,
  stored: StoredIntent,
  operation: MutationOperation,
  event: MutationEvent,
  options?: RecoverOptions,
) =>
  Effect.gen(function* () {
    const cancellation =
      operation === MutationOperation.Submit
        ? yield* services.mutations.latest(stored.intent.intentId, MutationOperation.Cancel)
        : undefined
    yield* liftDecision(validateRecovery(stored.intent, event, cancellation))
    const activeSubmitLeaseExpiresAt =
      operation === MutationOperation.Submit &&
      event.eventType === MutationEventType.SubmitStarted &&
      services.mutations.readSubmitLease !== undefined
        ? yield* services.mutations.readSubmitLease(stored.intent.intentId)
        : undefined
    const currentMillis = yield* Clock.currentTimeMillis
    const delayCheck = ensureRecoveryDelay(operation, event, currentMillis, activeSubmitLeaseExpiresAt)
    if (
      Result.isFailure(delayCheck) &&
      delayCheck.failure._tag === 'RecoveryTooEarly' &&
      options?.allowPositiveLeaseRecovery === true &&
      operation === MutationOperation.Submit &&
      event.eventType === MutationEventType.SubmitStarted &&
      activeSubmitLeaseExpiresAt !== undefined &&
      Result.isSuccess(ensureRecoveryDelay(operation, event, currentMillis, undefined))
    ) {
      const lookup = yield* services.broker.orderByClientId(stored.intent.clientOrderId).pipe(Effect.result)
      if (Result.isFailure(lookup)) return yield* liftDecision(delayCheck)
      const previewDecision = decideRecoverySuccess(stored.intent, operation, event, lookup.success, undefined)
      if (previewDecision._tag !== 'RecoveryFound') return yield* liftDecision(delayCheck)
      const resolveConcurrentSubmit = (resolved: MutationEvent) =>
        Effect.gen(function* () {
          if (resolved.brokerOrderId !== previewDecision.brokerOrderId) {
            return yield* new ExecutionError({
              operation,
              failure: ExecutionFailure.InvalidState,
              message: 'concurrent submit resolution recorded a different broker order identity',
            })
          }
          const current = yield* readIntent(operation, stored.intent.intentId)
          if (
            current.intent.state === IntentState.Terminal ||
            previewDecision.terminalOutcome === undefined ||
            lookup.success.evidence.observedAt < resolved.occurredAt
          ) {
            return { event: resolved, persisted: false, previous: resolved, decision: previewDecision }
          }
          const decision = decideRecoverySuccess(current.intent, operation, resolved, lookup.success, undefined)
          const persisted = yield* persistRecoveryDecision(
            services,
            stored.intent.intentId,
            operation,
            resolved.requestHash,
            resolved,
            decision,
          )
          return {
            event: persisted,
            persisted: persisted.eventId !== resolved.eventId,
            previous: resolved,
            decision,
          }
        })
      const commitPositiveLeaseRecovery = Effect.gen(function* () {
        const currentIntent = yield* readIntent(operation, stored.intent.intentId)
        const currentLatest = yield* services.mutations.latest(stored.intent.intentId, MutationOperation.Submit)
        if (currentLatest === undefined || currentLatest.requestHash !== event.requestHash) {
          return yield* new ExecutionError({
            operation,
            failure: ExecutionFailure.InvalidState,
            message: 'submit mutation changed before positive lease recovery could commit',
          })
        }
        if (
          currentLatest.eventType === MutationEventType.SubmitAccepted ||
          currentLatest.eventType === MutationEventType.RecoveryFound
        ) {
          return yield* resolveConcurrentSubmit(currentLatest)
        }
        if (
          currentLatest.eventType !== MutationEventType.SubmitStarted &&
          currentLatest.eventType !== MutationEventType.SubmitUnknown
        ) {
          return yield* new ExecutionError({
            operation,
            failure: ExecutionFailure.InvalidState,
            message: `unexpected submit state ${currentLatest.eventType} during positive lease recovery`,
          })
        }
        const interrupted =
          currentLatest.eventType === MutationEventType.SubmitStarted
            ? yield* markInterruptedStart(
                services.mutations,
                currentLatest,
                utcInstantFromEpochMillis(currentMillis),
                false,
              )
            : currentLatest
        if (
          interrupted.eventType === MutationEventType.SubmitAccepted ||
          interrupted.eventType === MutationEventType.RecoveryFound
        ) {
          return yield* resolveConcurrentSubmit(interrupted)
        }
        const decision = decideRecoverySuccess(currentIntent.intent, operation, interrupted, lookup.success, undefined)
        const persisted = yield* persistRecoveryDecision(
          services,
          stored.intent.intentId,
          operation,
          interrupted.requestHash,
          interrupted,
          decision,
        )
        return {
          event: persisted,
          persisted: persisted.eventId !== interrupted.eventId || interrupted.eventId !== currentLatest.eventId,
          previous: interrupted,
          decision,
        }
      })
      // Commit SUBMIT_UNKNOWN (lease deletion) and RECOVERY_FOUND inside one WriterFence transaction so
      // concurrent reconciliation cannot observe an intermediate UNKNOWN state without a submit lease.
      const fence = yield* Effect.serviceOption(WriterFence)
      const committed = Option.isSome(fence)
        ? yield* fence.value.transaction(commitPositiveLeaseRecovery)
        : yield* commitPositiveLeaseRecovery
      if (
        committed.persisted &&
        committed.decision._tag === 'RecoveryFound' &&
        recoveryObservationRequiresPersistence(committed.previous, committed.decision) &&
        !recoveryPreservesBrokerObservation(operation, committed.previous, committed.decision)
      ) {
        yield* services.broker.projection?.withMutation(Effect.void) ?? Effect.void
      }
      return committed.event
    }
    const ready = yield* liftDecision(delayCheck)
    const interrupted = yield* markInterruptedStart(
      services.mutations,
      ready,
      utcInstantFromEpochMillis(currentMillis),
      true,
    )
    const submitted =
      operation === MutationOperation.Cancel
        ? yield* services.mutations.latest(stored.intent.intentId, MutationOperation.Submit)
        : undefined
    return yield* recoverAtBroker(services, stored, operation, interrupted, submitted)
  })

const runRecovery = (
  services: RecoveryServices,
  intentId: string,
  operation: MutationOperation,
  options?: RecoverOptions,
) =>
  readIntent(operation, intentId).pipe(
    Effect.flatMap((stored) =>
      services.mutations.latest(intentId, operation).pipe(
        Effect.flatMap((latest) => liftDecision(selectRecovery(operation, stored.intent, latest))),
        Effect.flatMap((selection) =>
          Match.value(selection).pipe(
            Match.tagsExhaustive({
              RecoveryComplete: ({ event }) => Effect.succeed(event),
              RecoveryRequired: ({ event }) => continueRecovery(services, stored, operation, event, options),
            }),
          ),
        ),
      ),
    ),
  )

export const recover = (intentId: string, operation: MutationOperation, options?: RecoverOptions) =>
  Effect.all({
    mutations: MutationStore,
    broker: BrokerRead,
  }).pipe(Effect.flatMap((services) => runRecovery(services, intentId, operation, options)))
