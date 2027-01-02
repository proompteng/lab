import { Data, Effect } from 'effect'

import { MutationOperation } from '../broker/alpaca-mutations/model'
import { mutationConsistencyDelayMs } from '../broker/alpaca/model'
import { CycleRunnerError } from '../cycle/runner/model'
import { CycleStoreError } from '../cycle/store/model'
import { AuthorityRestrictionStore } from '../db/execution-store/contract'
import { OperationalError } from '../errors'
import {
  MutationEventType,
  MutationStore,
  type ExpiredEntryCancellationAdmission,
  type MutationEvent,
} from '../execution/mutations/model'
import { executionCycleRestrictionSubject } from '../execution/mandate'
import type { ExecutionProgram } from '../execution/runtime-program'
import { ExecutionError, ExecutionFailure, type PreparedProtectionClose } from '../execution/coordinator'
import { WriterFence } from '../execution/writer-fence'
import { currentUtcInstant } from '../time'
import { inspectPreparedMutation, operationForMutationAction, type MutationAction } from './mutation-lifecycle'
import { decideMutationIntentSettlement, type MutationIntentExecutionResult } from './mutation-decisions'

export type ExecutionMutationExecutor<E, R> = {
  readonly submit?: (
    intentId: string,
    consistencyDelayMs: number,
    submitExpiresAt: string,
  ) => Effect.Effect<MutationEvent, E, R>
  readonly cancel?: (intentId: string, consistencyDelayMs: number) => Effect.Effect<MutationEvent, E, R>
  readonly recover: (
    intentId: string,
    operation: MutationOperation,
    options?: { readonly preserveBrokerStateCache?: boolean },
  ) => Effect.Effect<MutationEvent, E, R>
}

export interface MutationRunnerErrorInput {
  readonly operation?: CycleRunnerError['operation']
  readonly message: string
  readonly cause?: unknown
  readonly failure?: CycleRunnerError['failure']
}

export const mutationRunnerError = (input: MutationRunnerErrorInput): CycleRunnerError =>
  new CycleRunnerError({
    operation: input.operation ?? 'recover-cycle',
    failure: input.failure ?? 'operational',
    message: input.message,
    cause: input.cause,
  })

const isTransientCycleStoreFailure = (cause: unknown): cause is CycleStoreError =>
  cause instanceof CycleStoreError &&
  (cause.persistenceFailure === 'connectivity' || cause.persistenceFailure === 'transaction')

const isRetryableReconciliationFailure = (error: CycleRunnerError): boolean =>
  error.cause instanceof OperationalError && error.cause.operation === 'reconciliation' && error.cause.retryable

/** These failures do not create an unknown broker mutation and are safe to retry. */
export const shouldRestrictMutationLoopFailure = (error: CycleRunnerError): boolean =>
  error.operation !== 'build-decision' &&
  !isRetryableReconciliationFailure(error) &&
  (error.operation !== 'read-oldest-unfinished' ||
    error.failure !== 'store' ||
    !isTransientCycleStoreFailure(error.cause))

export const restrictMutationAuthority = (
  subject: string,
  reason: string,
): Effect.Effect<void, CycleRunnerError, AuthorityRestrictionStore | WriterFence> =>
  Effect.gen(function* () {
    const store = yield* AuthorityRestrictionStore
    const fence = yield* WriterFence
    const updatedAt = yield* currentUtcInstant
    yield* fence
      .transaction(store.restrictAuthority(`${subject} restricted effective authority: ${reason}`, updatedAt))
      .pipe(
        Effect.mapError((cause) =>
          mutationRunnerError({
            message: 'authority restriction failed after a bound execution cycle failure',
            cause: { subject, reason, cause },
            failure: 'store',
          }),
        ),
      )
  })

export const restrictMutationLoopFailure = (
  error: CycleRunnerError,
): Effect.Effect<void, CycleRunnerError, AuthorityRestrictionStore | WriterFence> =>
  restrictMutationAuthority(executionCycleRestrictionSubject, `${error.operation}: ${error.message}`)

export interface ExecuteMutationIntentInput<E, R> {
  readonly executor: ExecutionMutationExecutor<E, R>
  readonly intentId: string
  readonly action: MutationAction
  readonly submitExpiresAt?: string | undefined
  readonly now?: Effect.Effect<string, never, R>
  readonly preserveBrokerStateCache?: boolean
}

class UnresolvedMutationIntentError extends Data.TaggedError('UnresolvedMutationIntentError')<{
  readonly intentId: string
  readonly action: ExecuteMutationIntentInput<never, never>['action']
  readonly event: MutationEvent
}> {}

/** Only a returned durable recovery outcome may defer optional containment to full reconciliation. */
export const isUnresolvedMutationRecovery = (
  error: CycleRunnerError,
  intentId: string,
  action: 'RECOVER_SUBMIT' | 'RECOVER_CANCEL',
): boolean =>
  error.failure === 'operational' &&
  error.cause instanceof UnresolvedMutationIntentError &&
  error.cause.intentId === intentId &&
  error.cause.action === action &&
  error.cause.event.intentId === intentId &&
  error.cause.event.operation === (action === 'RECOVER_CANCEL' ? MutationOperation.Cancel : MutationOperation.Submit)

export const executeMutationIntentWithExecutor = <E, R>(
  input: ExecuteMutationIntentInput<E, R>,
): Effect.Effect<MutationIntentExecutionResult, CycleRunnerError, MutationStore | R> => {
  const { executor, intentId, action, submitExpiresAt, now = currentUtcInstant } = input
  return Effect.gen(function* () {
    const store = yield* MutationStore
    const operation = operationForMutationAction(action)
    const existing = yield* store.latest(intentId, operation).pipe(
      Effect.mapError((cause) =>
        mutationRunnerError({
          message: `durable ${operation.toLowerCase()} recovery read failed`,
          cause,
          failure: 'store',
        }),
      ),
    )
    let event: MutationEvent
    const dispatch = inspectPreparedMutation({ type: 'DISPATCH', action, intentId, existing })
    switch (dispatch) {
      case 'MissingReservation':
        return yield* mutationRunnerError({
          message: `lookup-only execution recovery lost its durable ${operation.toLowerCase()} evidence`,
          cause: { intentId, action, operation },
          failure: 'contract',
        })
      case 'StartCancel':
        if (executor.cancel === undefined) {
          return yield* mutationRunnerError({
            message: 'fresh broker cancellation is unavailable under OBSERVE recovery-only authority',
            cause: undefined,
            failure: 'contract',
          })
        }
        event = yield* executor
          .cancel(intentId, mutationConsistencyDelayMs)
          .pipe(
            Effect.mapError((cause) => mutationRunnerError({ message: 'guarded broker cancellation failed', cause })),
          )
        break
      case 'StartSubmit': {
        if (submitExpiresAt === undefined)
          return yield* mutationRunnerError({
            message: 'fresh broker submit is missing its immutable submission cutoff',
            cause: undefined,
            failure: 'contract',
          })
        const submitObservedAt = yield* now
        if (submitObservedAt >= submitExpiresAt) {
          return yield* mutationRunnerError({
            message: 'fresh broker submit crossed its immutable submission cutoff before broker I/O',
            cause: { intentId, submitObservedAt, submitExpiresAt },
            failure: 'contract',
          })
        }
        if (executor.submit === undefined) {
          return yield* mutationRunnerError({
            message: 'fresh broker submit is unavailable under OBSERVE recovery-only authority',
            cause: undefined,
            failure: 'contract',
          })
        }
        event = yield* executor
          .submit(intentId, mutationConsistencyDelayMs, submitExpiresAt)
          .pipe(Effect.mapError((cause) => mutationRunnerError({ message: 'guarded broker submit failed', cause })))
        break
      }
      case 'ReplaySubmit':
        if (existing === undefined)
          return yield* mutationRunnerError({
            message: 'submit replay is missing its reservation',
            failure: 'contract',
          })
        event = existing
        break
      case 'Lookup': {
        const recovered = yield* executor
          .recover(
            intentId,
            operation,
            input.preserveBrokerStateCache === true ? { preserveBrokerStateCache: true } : undefined,
          )
          .pipe(Effect.result)
        if (recovered._tag === 'Failure') {
          // While an active in-flight submit lease defers SUBMIT_STARTED recovery past consistencyDelayMs,
          // return a non-advancing wait result so bound-execution backs off (MUTATION_NOT_ADVANCED) without
          // triggering a fatal cycle failure or false authority restriction.
          if (
            action === 'RECOVER_SUBMIT' &&
            existing?.eventType === MutationEventType.SubmitStarted &&
            recovered.failure instanceof ExecutionError &&
            recovered.failure.failure === ExecutionFailure.RecoveryTooEarly
          ) {
            return {
              settlement: { _tag: 'Settled', outcome: 'accepted' },
              consistencyDelayMs: existing.consistencyDelayMs,
              operation,
              mutationAdvanced: false,
            }
          }
          return yield* mutationRunnerError({
            message: `lookup-only execution ${operation.toLowerCase()} recovery failed`,
            cause: recovered.failure,
          })
        }
        event = recovered.success
        break
      }
      default:
        return yield* mutationRunnerError({
          message: 'durable mutation read returned a different intent or operation',
          failure: 'contract',
        })
    }
    if (event.intentId !== intentId || event.operation !== operation)
      return yield* mutationRunnerError({
        message: 'broker mutation outcome differs from its reserved intent or operation',
        failure: 'contract',
      })
    const settlement = decideMutationIntentSettlement(event.eventType)
    if (settlement._tag === 'Unresolved') {
      return yield* mutationRunnerError({
        message: `guarded broker mutation remains unresolved at ${settlement.eventType}`,
        cause: new UnresolvedMutationIntentError({ intentId, action, event }),
        failure: 'operational',
      })
    }
    return {
      settlement,
      consistencyDelayMs: event.consistencyDelayMs,
      operation,
      mutationAdvanced: existing?.eventId !== event.eventId,
      ...(event.denialReason === undefined ? {} : { denialReason: event.denialReason }),
    }
  })
}

export const executeMutationIntent = (
  executionProgram: ExecutionProgram,
  intentId: string,
  action: 'CANCEL' | 'RECOVER_SUBMIT' | 'RECOVER_CANCEL' | 'SUBMIT',
  submitExpiresAt?: string,
  cancellationAdmission?: ExpiredEntryCancellationAdmission,
  protectionClose?: PreparedProtectionClose,
  regularEquityCloseAt?: string,
  preserveBrokerStateCache?: boolean,
): Effect.Effect<MutationIntentExecutionResult, CycleRunnerError, MutationStore> =>
  executeMutationIntentWithExecutor({
    executor: {
      submit:
        protectionClose === undefined
          ? (id, delayMs, expiresAt) => executionProgram.submit(id, delayMs, expiresAt, regularEquityCloseAt)
          : (_intentId, delayMs) => executionProgram.submitProtectionClose(protectionClose, delayMs),
      cancel:
        cancellationAdmission === undefined
          ? executionProgram.cancel
          : (id, delayMs) => executionProgram.cancel(id, delayMs, cancellationAdmission),
      recover: executionProgram.recover,
    },
    intentId,
    action,
    submitExpiresAt,
    now: currentUtcInstant,
    ...(preserveBrokerStateCache === true ? { preserveBrokerStateCache: true } : {}),
  })

/** A local continuation may confirm an accepted cancel; it cannot issue another broker mutation. */
export const confirmAcceptedCancellation = <E, R>(
  intentId: string,
  executor: Pick<ExecutionMutationExecutor<E, R>, 'recover'>,
  now: Effect.Effect<string, never, R> = currentUtcInstant,
): Effect.Effect<{ readonly delayMs: number }, CycleRunnerError, MutationStore | R> =>
  Effect.gen(function* () {
    const store = yield* MutationStore
    const latest = yield* store
      .latest(intentId, MutationOperation.Cancel)
      .pipe(
        Effect.mapError((cause) =>
          mutationRunnerError({ message: 'cancellation continuation evidence read failed', cause, failure: 'store' }),
        ),
      )
    if (latest === undefined || latest.intentId !== intentId || latest.operation !== MutationOperation.Cancel)
      return yield* mutationRunnerError({
        message: 'cancellation continuation lost its durable identity',
        failure: 'contract',
      })
    // A changed outcome returns to normal reconciliation and recovery, without treating it as settled.
    if (latest.eventType !== MutationEventType.CancelAccepted) return { delayMs: 0 }
    const delayMs = Date.parse(latest.occurredAt) + latest.consistencyDelayMs - Date.parse(yield* now)
    if (delayMs > 0) return { delayMs }
    yield* executeMutationIntentWithExecutor({ executor, intentId, action: 'RECOVER_CANCEL', now })
    return { delayMs: 0 }
  })
