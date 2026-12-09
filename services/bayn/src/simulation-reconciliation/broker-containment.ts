import { Cause, Effect, Exit } from 'effect'
import { getNextSnapshot, initialTransition, setup } from 'xstate'

import { BrokerReadError } from '../broker/alpaca/failures'
import { ExecutionStoreError, type ReconciliationPersistence } from '../db/execution-store/contract'
import { ReconciliationStoreError } from '../db/reconciliation'
import type { WriterFenceError, WriterFenceService } from '../execution/writer-fence'
import { ReconciliationError, incompletePassReason, type ReconciliationPassError } from './broker-reconciler-model'

export type ContainmentDecision =
  | { readonly _tag: 'PreserveAuthority' }
  | { readonly _tag: 'RestrictAuthority'; readonly reason: typeof incompletePassReason }

export const isReconciliationPreparationContention = (failure: unknown): boolean =>
  failure instanceof ExecutionStoreError &&
  failure.operation === 'reconciliation' &&
  failure.cause instanceof ReconciliationStoreError &&
  failure.cause.failure === 'preparation-contention'

const isRetryableReconciliationFailure = (cause: Cause.Cause<ReconciliationPassError>): boolean =>
  cause.reasons.length > 0 &&
  cause.reasons.every((reason) => {
    if (!Cause.isFailReason(reason)) return false
    const failure = reason.error
    if (failure instanceof BrokerReadError) return failure.retryable
    return isReconciliationPreparationContention(failure)
  })

export const brokerContainmentMachine = setup({
  types: { events: {} as { readonly type: 'PASS_FAILED'; readonly cause: Cause.Cause<ReconciliationPassError> } },
  guards: {
    interrupted: ({ event }) => Cause.hasInterruptsOnly(event.cause),
    retryableFailure: ({ event }) => isRetryableReconciliationFailure(event.cause),
  },
}).createMachine({
  id: 'brokerContainment',
  initial: 'Reconciling',
  states: {
    Reconciling: {
      on: {
        PASS_FAILED: [
          { guard: 'interrupted', target: 'PreserveAuthority' },
          { guard: 'retryableFailure', target: 'PreserveAuthority' },
          { target: 'RestrictAuthority' },
        ],
      },
    },
    PreserveAuthority: { type: 'final' },
    RestrictAuthority: { type: 'final' },
  },
})

export const decideContainment = (cause: Cause.Cause<ReconciliationPassError>): ContainmentDecision =>
  getNextSnapshot(brokerContainmentMachine, initialTransition(brokerContainmentMachine)[0], {
    type: 'PASS_FAILED',
    cause,
  }).matches('PreserveAuthority')
    ? { _tag: 'PreserveAuthority' }
    : { _tag: 'RestrictAuthority', reason: incompletePassReason }

const restrictAuthority = (
  store: ReconciliationPersistence,
  fence: WriterFenceService,
  now: Effect.Effect<string, ReconciliationError>,
  decision: Extract<ContainmentDecision, { readonly _tag: 'RestrictAuthority' }>,
): Effect.Effect<void, ExecutionStoreError | WriterFenceError | ReconciliationError> =>
  now.pipe(
    Effect.flatMap((failedAt) =>
      fence.transaction(store.authorityRestriction.restrictAuthority(decision.reason, failedAt)),
    ),
  )

const hasDefectOrInterruption = <E>(cause: Cause.Cause<E>): boolean =>
  cause.reasons.some((reason) => Cause.isDieReason(reason) || Cause.isInterruptReason(reason))

const authorityRestrictionFailure = (
  reconciliationCause: Cause.Cause<ReconciliationPassError>,
  restrictionCause: Cause.Cause<ExecutionStoreError | WriterFenceError | ReconciliationError>,
): ReconciliationError =>
  new ReconciliationError({
    operation: 'containment',
    message: 'authority restriction failed after reconciliation failure',
    failure: { _tag: 'AuthorityRestrictionFailed', reconciliationCause, restrictionCause },
  })

const preserveFailureAfterContainment = (
  cause: Cause.Cause<ReconciliationPassError>,
  containmentExit: Exit.Exit<void, ExecutionStoreError | WriterFenceError | ReconciliationError>,
): Effect.Effect<never, ReconciliationPassError> => {
  if (Exit.isSuccess(containmentExit)) return Effect.failCause(cause)
  if (hasDefectOrInterruption(containmentExit.cause)) {
    return Effect.failCause(Cause.combine(cause, containmentExit.cause))
  }
  const containmentError = authorityRestrictionFailure(cause, containmentExit.cause)
  return hasDefectOrInterruption(cause)
    ? Effect.failCause(Cause.combine(cause, Cause.fail(containmentError)))
    : Effect.fail(containmentError)
}

export const containRuntimeFailure = <A, R>(
  effect: Effect.Effect<A, ReconciliationPassError, R>,
  store: ReconciliationPersistence,
  fence: WriterFenceService,
  now: Effect.Effect<string, ReconciliationError>,
): Effect.Effect<A, ReconciliationPassError, R> =>
  Effect.matchCauseEffect(effect, {
    onFailure: (cause) => {
      const decision = decideContainment(cause)
      if (decision._tag === 'PreserveAuthority') return Effect.failCause(cause)
      return Effect.exit(restrictAuthority(store, fence, now, decision)).pipe(
        Effect.flatMap((containmentExit) => preserveFailureAfterContainment(cause, containmentExit)),
      )
    },
    onSuccess: Effect.succeed,
  })
