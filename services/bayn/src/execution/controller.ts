import { Data, Result, Schema } from 'effect'
import { assign, getNextSnapshot, setup } from 'xstate'

import type { AdvanceExecutionCommand } from './advance'
import { ExecutionControllerOutcome } from './controller-status'
import {
  RetainedAutonomousCyclePassObservationSchema,
  type RetainedAutonomousCyclePassObservation,
} from '../cycle/runner/pass-observation'
import { CycleWaitReasonSchema } from '../cycle/runner/readiness'
import { ExitAdviceStepDispatchSchema, maximumDispatchedExitAdvicePerTick } from '../jev/exit-advice'
import { ProtectionReleaseReferenceSchema } from './events'
import { GitSourceRevisionSchema, Sha256Schema, UtcInstantSchema, strictParseOptions } from '../schemas'

const CounterSchema = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }))
const EpochSchema = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }))
const DelaySchema = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 86_400_000 }))
// Replacement workers may briefly wait for the Restate operator to terminate the predecessor and release its
// process-scoped PostgreSQL writer fence. Keep enough durable delivery identities for that bounded handoff window.
export const executionControllerMaximumDeliveryAttempt = 6
const DeliveryAttemptSchema = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: executionControllerMaximumDeliveryAttempt }),
)
export const executionControllerMaximumRecoveryWindow = 7
/** The counter saturates; a failed owner must keep its bounded recovery cadence alive. */
export const nextExecutionControllerRecoveryWindow = (current: number): number =>
  Math.min(current + 1, executionControllerMaximumRecoveryWindow)

const RecoveryWindowSchema = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: executionControllerMaximumRecoveryWindow }),
)
const PendingRetryInvocationSchema = Schema.String.check(Schema.isPattern(/^inv_[A-Za-z0-9_]+$/))
const PendingRetryAttemptSchema = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: executionControllerMaximumDeliveryAttempt }),
)
const decodeUtcInstant = Schema.decodeUnknownResult(UtcInstantSchema, strictParseOptions)

export const ExecutionControllerActivationSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.execution-controller-activation.v1'),
  controllerKey: Sha256Schema,
  epoch: EpochSchema,
  firstSequence: CounterSchema,
  planHash: Sha256Schema,
  sourceRevision: GitSourceRevisionSchema,
})
export type ExecutionControllerActivation = typeof ExecutionControllerActivationSchema.Type

export const ExecutionDeploymentActivationSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.execution-deployment-activation.v2'),
  controllerKey: Sha256Schema,
  planHash: Sha256Schema,
  sourceRevision: GitSourceRevisionSchema,
})
export type ExecutionDeploymentActivation = typeof ExecutionDeploymentActivationSchema.Type

export const ExecutionControllerTickSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.execution-controller-tick.v1'),
  epoch: EpochSchema,
  sequence: CounterSchema,
  attempt: Schema.optionalKey(DeliveryAttemptSchema),
  issuedAt: Schema.optionalKey(UtcInstantSchema),
  recoveryWindow: Schema.optionalKey(RecoveryWindowSchema),
  retryWindowHash: Schema.optionalKey(Sha256Schema),
  sourceCatchUpRevision: Schema.optionalKey(GitSourceRevisionSchema),
})
export type ExecutionControllerTick = typeof ExecutionControllerTickSchema.Type

export const ExecutionControllerDeactivationSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.execution-controller-deactivation.v1'),
  controllerKey: Sha256Schema,
  epoch: EpochSchema,
  planHash: Sha256Schema,
  sourceRevision: GitSourceRevisionSchema,
})
export type ExecutionControllerDeactivation = typeof ExecutionControllerDeactivationSchema.Type

export const ExecutionControllerRotationSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.execution-controller-rotation.v1'),
  deployment: ExecutionDeploymentActivationSchema,
  predecessor: ExecutionControllerDeactivationSchema,
  brokerSnapshotHash: Schema.optionalKey(Sha256Schema),
})
export type ExecutionControllerRotation = typeof ExecutionControllerRotationSchema.Type

const CompletionSchema = Schema.Struct({
  sequence: CounterSchema,
  outcome: Schema.Enum(ExecutionControllerOutcome),
  receiptHash: Sha256Schema,
  completedAt: UtcInstantSchema,
})

export const ExecutionControllerStateSchema = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  active: Schema.Boolean,
  epoch: EpochSchema,
  planHash: Sha256Schema,
  sourceRevision: GitSourceRevisionSchema,
  initialSequence: CounterSchema,
  nextSequence: CounterSchema,
  lastCompletion: Schema.optionalKey(CompletionSchema),
  nextDueAt: Schema.optionalKey(UtcInstantSchema),
  marketEligibleAt: Schema.optionalKey(UtcInstantSchema),
  marketDataWakeSuppressed: Schema.optionalKey(Schema.Literal(true)),
  wakeScheduledSequence: Schema.optionalKey(CounterSchema),
  wakeAcceptedAt: Schema.optionalKey(UtcInstantSchema),
  marketFrontier: Schema.optionalKey(
    Schema.Struct({
      producerId: Schema.String.check(Schema.isUUID(4)),
      sequence: EpochSchema,
    }),
  ),
  lastBrokerSnapshotHash: Schema.optionalKey(Sha256Schema),
  lastProtectionRelease: Schema.optionalKey(
    Schema.Struct({ ...ProtectionReleaseReferenceSchema.fields, sequence: CounterSchema }),
  ),
  pendingRetry: Schema.optionalKey(
    Schema.Struct({
      sequence: CounterSchema,
      invocationId: PendingRetryInvocationSchema,
      attempt: PendingRetryAttemptSchema,
      issuedAt: Schema.optionalKey(UtcInstantSchema),
      retryWindowHash: Schema.optionalKey(Sha256Schema),
      recoveryWindow: Schema.optionalKey(RecoveryWindowSchema),
    }),
  ),
})
export type ExecutionControllerState = typeof ExecutionControllerStateSchema.Type

export const executionAdvanceObservationSummarySchemaVersion = 'bayn.execution-advance-observation-summary.v1' as const

export const ExecutionAdvanceObservationSummarySchema = Schema.Union([
  Schema.Struct({
    schemaVersion: Schema.Literal(executionAdvanceObservationSummarySchemaVersion),
    result: Schema.Literal('SUCCESS'),
    outcome: Schema.Literals([
      'WAITING',
      'ADMISSION_WAITING',
      'WINDOW_CLOSED',
      'ALREADY_ACQUIRED',
      'ALREADY_TERMINAL',
      'RECOVERED',
      'ACQUIRED',
      'REACQUIRED',
    ]),
    recoveryAction: Schema.optionalKey(
      Schema.Literals(['ACTIVATED', 'BLOCKED', 'BOUND_DECISION', 'COMPLETED', 'NO_TRADE', 'WAITING']),
    ),
    waitReason: Schema.optionalKey(CycleWaitReasonSchema),
    readinessAvailableAt: Schema.optionalKey(UtcInstantSchema),
    protectionReleaseCycleId: Schema.optionalKey(Sha256Schema),
    hasHeldPositionEvidence: Schema.Boolean,
    hasPositionMarks: Schema.Boolean,
  }).check(
    Schema.makeFilter(
      (summary) => {
        if (summary.recoveryAction !== undefined && summary.outcome !== 'RECOVERED') return false
        if (
          summary.protectionReleaseCycleId !== undefined &&
          (summary.recoveryAction !== 'WAITING' || summary.waitReason !== 'POST_MUTATION_RECONCILIATION')
        )
          return false
        if (summary.waitReason !== undefined && summary.readinessAvailableAt !== undefined) return false
        if (
          summary.hasHeldPositionEvidence &&
          (summary.outcome !== 'RECOVERED' ||
            summary.recoveryAction !== 'WAITING' ||
            summary.waitReason !== 'JEV_POSITION_HELD')
        )
          return false
        return true
      },
      { expected: 'consistent control-plane fields on a summarized successful pass observation' },
    ),
  ),
  Schema.Struct({
    schemaVersion: Schema.Literal(executionAdvanceObservationSummarySchemaVersion),
    result: Schema.Literal('FAILURE'),
    operation: Schema.Literals([
      'acquire-cycle',
      'build-decision',
      'build-cycle',
      'configure',
      'market-calendar',
      'reconcile',
      'read-oldest-unfinished',
      'read-authority-slot',
      'recover-cycle',
      'run-cycle-pass',
      'select-session',
    ]),
    failure: Schema.Literals([
      'calendar-read',
      'calendar-unavailable',
      'context',
      'contract',
      'database',
      'invalid-config',
      'market-data',
      'operational',
      'store',
    ]),
    brokerObservationFailure: Schema.optionalKey(Schema.Literal('NO_ADMISSIBLE_CUT')),
  }).check(
    Schema.makeFilter(
      (summary) =>
        summary.brokerObservationFailure === undefined ||
        (summary.failure === 'market-data' &&
          (summary.operation === 'reconcile' || summary.operation === 'build-decision')),
      { expected: 'local broker observation absence on a reconciliation or decision market-data failure' },
    ),
  ),
])
export type ExecutionAdvanceObservationSummary = typeof ExecutionAdvanceObservationSummarySchema.Type

export const summarizeExecutionAdvanceObservation = (
  observation: RetainedAutonomousCyclePassObservation,
): ExecutionAdvanceObservationSummary => {
  if (observation.result === 'FAILURE') {
    return {
      schemaVersion: executionAdvanceObservationSummarySchemaVersion,
      result: 'FAILURE',
      operation: observation.operation,
      failure: observation.failure,
      ...(observation.brokerObservationFailure === undefined
        ? {}
        : { brokerObservationFailure: observation.brokerObservationFailure }),
    }
  }
  const readinessAvailableAt = observation.readiness?.availableAt
  return {
    schemaVersion: executionAdvanceObservationSummarySchemaVersion,
    result: 'SUCCESS',
    outcome: observation.outcome,
    ...(observation.recoveryAction === undefined ? {} : { recoveryAction: observation.recoveryAction }),
    ...(observation.waitReason === undefined ? {} : { waitReason: observation.waitReason }),
    ...(readinessAvailableAt === undefined ? {} : { readinessAvailableAt }),
    ...(observation.protectionReleaseCycleId === undefined
      ? {}
      : { protectionReleaseCycleId: observation.protectionReleaseCycleId }),
    hasHeldPositionEvidence: observation.positionHold !== undefined,
    hasPositionMarks: observation.positionMarks !== undefined,
  }
}

const ExecutionAdvanceStepOutcomeSchema = Schema.Struct({
  _tag: Schema.Enum(ExecutionControllerOutcome),
  receiptHash: Sha256Schema,
  nextDelayMs: DelaySchema,
  nextWakeAt: Schema.optionalKey(UtcInstantSchema),
})

const ExitAdviceDispatchesSchema = Schema.Array(ExitAdviceStepDispatchSchema).check(
  Schema.isMaxLength(maximumDispatchedExitAdvicePerTick),
)

export const ExecutionAdvanceStepResultSchema = Schema.Union([
  Schema.Struct({
    completedAt: UtcInstantSchema,
    observationSummary: ExecutionAdvanceObservationSummarySchema,
    observation: Schema.optionalKey(Schema.Never),
    exitAdviceDispatches: Schema.optionalKey(ExitAdviceDispatchesSchema),
    outcome: ExecutionAdvanceStepOutcomeSchema,
  }),
  Schema.Struct({
    completedAt: UtcInstantSchema,
    observation: Schema.optionalKey(RetainedAutonomousCyclePassObservationSchema),
    observationSummary: Schema.optionalKey(Schema.Never),
    exitAdviceDispatches: Schema.optionalKey(ExitAdviceDispatchesSchema),
    outcome: ExecutionAdvanceStepOutcomeSchema,
  }),
])
export type ExecutionAdvanceStepResult = typeof ExecutionAdvanceStepResultSchema.Type

export const executionAdvanceStepObservationSummary = (
  result: Pick<ExecutionAdvanceStepResult, 'observation' | 'observationSummary'>,
): ExecutionAdvanceObservationSummary | undefined => {
  if (result.observationSummary !== undefined) return result.observationSummary
  if (result.observation !== undefined) return summarizeExecutionAdvanceObservation(result.observation)
  return undefined
}

export const slimExecutionAdvanceStepResult = (step: ExecutionAdvanceStepResult): ExecutionAdvanceStepResult => {
  if (step.observationSummary !== undefined) return step
  if (step.observation === undefined) return step
  return {
    completedAt: step.completedAt,
    observationSummary: summarizeExecutionAdvanceObservation(step.observation),
    ...(step.exitAdviceDispatches === undefined ? {} : { exitAdviceDispatches: step.exitAdviceDispatches }),
    outcome: step.outcome,
  }
}

export class ExecutionControllerDecisionError extends Data.TaggedError('ExecutionControllerDecisionError')<{
  readonly operation: 'activate' | 'complete' | 'deactivate' | 'tick'
  readonly reason: 'conflict' | 'counter-exhausted' | 'invalid-time'
  readonly message: string
}> {}

export type ExecutionControllerActivationDecision =
  | { readonly _tag: 'Activated'; readonly state: ExecutionControllerState }
  | { readonly _tag: 'Replayed'; readonly state: ExecutionControllerState }

export type ExecutionControllerTickDecision =
  | { readonly _tag: 'Advance'; readonly command: Omit<AdvanceExecutionCommand, 'issuedAt'> }
  | { readonly _tag: 'Ignored'; readonly reason: 'Inactive' | 'StaleEpoch' | 'StaleSequence' }

export type ExecutionDeploymentActivationDecision =
  | {
      readonly _tag: 'Activate'
      readonly state: ExecutionControllerState | null
    }
  | {
      readonly _tag: 'Rotate'
      readonly deactivation: ExecutionControllerDeactivation
    }

const sameBinding = (
  state: ExecutionControllerState,
  request: Pick<ExecutionControllerActivation, 'planHash' | 'sourceRevision'>,
): boolean => state.planHash === request.planHash && state.sourceRevision === request.sourceRevision

type ControllerEvent =
  | { readonly type: 'ACTIVATE'; readonly request: ExecutionControllerActivation }
  | { readonly type: 'DEACTIVATE'; readonly request: ExecutionControllerDeactivation }
  | { readonly type: 'CHECK_ROTATION_REPLAY'; readonly request: ExecutionControllerRotation }
  | { readonly type: 'ROTATE_DEPLOYMENT'; readonly request: ExecutionDeploymentActivation }
  | {
      readonly type: 'TICK' | 'COMPLETE'
      readonly tick: ExecutionControllerTick
      readonly workerSourceRevision: string
    }

type TickDisposition = ExecutionControllerTickDecision['_tag'] | 'WrongSource' | 'StaleEpoch' | 'StaleSequence'

interface ControllerContext {
  readonly row: ExecutionControllerState | null
  readonly tickDisposition: TickDisposition
}

const ignoresTick = { actions: { type: 'recordTick', params: { disposition: 'Ignored' } } } as const

export const executionControllerMachine = setup({
  types: { context: {} as ControllerContext, events: {} as ControllerEvent },
  actions: {
    recordTick: assign({
      tickDisposition: (_, params: { readonly disposition: TickDisposition }) => params.disposition,
    }),
  },
  guards: {
    activationReplay: ({ context: { row }, event }) =>
      event.type === 'ACTIVATE' &&
      row !== null &&
      row.epoch === event.request.epoch &&
      row.initialSequence === event.request.firstSequence &&
      sameBinding(row, event.request),
    activationEpoch: ({ context: { row }, event }) =>
      event.type === 'ACTIVATE' && row !== null && row.epoch === event.request.epoch,
    deactivationReplay: ({ context: { row }, event }) =>
      event.type === 'DEACTIVATE' &&
      row !== null &&
      row.epoch === event.request.epoch + 1 &&
      sameBinding(row, event.request),
    deactivationOwner: ({ context: { row }, event }) =>
      event.type === 'DEACTIVATE' &&
      row !== null &&
      row.epoch === event.request.epoch &&
      sameBinding(row, event.request),
    rotationReplay: ({ context: { row }, event }) =>
      event.type === 'CHECK_ROTATION_REPLAY' &&
      row !== null &&
      row.epoch === event.request.predecessor.epoch + 1 &&
      sameBinding(row, event.request.deployment),
    differentDeployment: ({ context: { row }, event }) =>
      event.type === 'ROTATE_DEPLOYMENT' && row !== null && !sameBinding(row, event.request),
    staleEpoch: ({ context: { row }, event }) => event.type === 'TICK' && row?.epoch !== event.tick.epoch,
    staleSequence: ({ context: { row }, event }) => event.type === 'TICK' && row?.nextSequence !== event.tick.sequence,
    wrongSource: ({ context: { row }, event }) =>
      event.type === 'TICK' && row?.sourceRevision !== event.workerSourceRevision,
    ownsCompletion: ({ context: { row }, event }) =>
      event.type === 'COMPLETE' &&
      row !== null &&
      row.epoch === event.tick.epoch &&
      row.nextSequence === event.tick.sequence &&
      row.sourceRevision === event.workerSourceRevision,
  },
}).createMachine({
  id: 'executionController',
  initial: 'Uninitialized',
  context: { row: null, tickDisposition: 'Ignored' },
  states: {
    Uninitialized: {
      on: { ACTIVATE: 'Active', TICK: ignoresTick },
    },
    Inactive: {
      on: {
        ACTIVATE: { guard: 'activationEpoch', target: 'Active' },
        DEACTIVATE: { guard: 'deactivationReplay', target: 'Inactive' },
        TICK: ignoresTick,
      },
    },
    Active: {
      on: {
        ACTIVATE: { guard: 'activationReplay', target: 'Active' },
        DEACTIVATE: { guard: 'deactivationOwner', target: 'Inactive' },
        CHECK_ROTATION_REPLAY: { guard: 'rotationReplay', target: 'Active' },
        ROTATE_DEPLOYMENT: { guard: 'differentDeployment', target: 'Active' },
        TICK: [
          { guard: 'staleEpoch', actions: { type: 'recordTick', params: { disposition: 'StaleEpoch' } } },
          { guard: 'staleSequence', actions: { type: 'recordTick', params: { disposition: 'StaleSequence' } } },
          { guard: 'wrongSource', actions: { type: 'recordTick', params: { disposition: 'WrongSource' } } },
          { actions: { type: 'recordTick', params: { disposition: 'Advance' } } },
        ],
        COMPLETE: { guard: 'ownsCompletion', target: 'Active' },
      },
    },
  },
})

const controllerSnapshot = (row: ExecutionControllerState | null) =>
  executionControllerMachine.resolveState({
    value: row === null ? 'Uninitialized' : row.active ? 'Active' : 'Inactive',
    context: { row, tickDisposition: 'Ignored' },
  })

const conflict = (
  operation: ExecutionControllerDecisionError['operation'],
  message: string,
): Result.Result<never, ExecutionControllerDecisionError> =>
  Result.fail(new ExecutionControllerDecisionError({ operation, reason: 'conflict', message }))

export const decideExecutionControllerActivation = (
  state: ExecutionControllerState | null,
  request: ExecutionControllerActivation,
): Result.Result<ExecutionControllerActivationDecision, ExecutionControllerDecisionError> => {
  if (request.epoch === Number.MAX_SAFE_INTEGER) {
    return Result.fail(
      new ExecutionControllerDecisionError({
        operation: 'activate',
        reason: 'counter-exhausted',
        message: 'execution controller epoch is exhausted before activation',
      }),
    )
  }
  const snapshot = controllerSnapshot(state)
  if (!snapshot.can({ type: 'ACTIVATE', request }))
    return conflict('activate', 'execution controller activation conflicts with durable controller state')
  return state !== null && snapshot.matches('Active')
    ? Result.succeed({ _tag: 'Replayed', state })
    : Result.succeed({
        _tag: 'Activated',
        state: {
          schemaVersion: 1,
          active: true,
          epoch: request.epoch,
          planHash: request.planHash,
          sourceRevision: request.sourceRevision,
          initialSequence: request.firstSequence,
          nextSequence: request.firstSequence,
        },
      })
}

export const decideExecutionDeploymentActivation = (
  state: ExecutionControllerState | null,
  request: ExecutionDeploymentActivation,
): Result.Result<ExecutionDeploymentActivationDecision, ExecutionControllerDecisionError> => {
  if (state === null || !controllerSnapshot(state).can({ type: 'ROTATE_DEPLOYMENT', request })) {
    return Result.succeed({ _tag: 'Activate', state })
  }
  return Result.succeed({
    _tag: 'Rotate',
    deactivation: {
      schemaVersion: 'bayn.execution-controller-deactivation.v1',
      controllerKey: request.controllerKey,
      epoch: state.epoch,
      planHash: state.planHash,
      sourceRevision: state.sourceRevision,
    },
  })
}

export const decideExecutionControllerTick = (
  state: ExecutionControllerState | null,
  tick: ExecutionControllerTick,
  controllerKey: string,
  workerSourceRevision: string,
): Result.Result<ExecutionControllerTickDecision, ExecutionControllerDecisionError> => {
  const { tickDisposition } = getNextSnapshot(executionControllerMachine, controllerSnapshot(state), {
    type: 'TICK',
    tick,
    workerSourceRevision,
  }).context
  if (tickDisposition === 'Ignored' || state === null) return Result.succeed({ _tag: 'Ignored', reason: 'Inactive' })
  if (tickDisposition === 'StaleEpoch' || tickDisposition === 'StaleSequence')
    return Result.succeed({ _tag: 'Ignored', reason: tickDisposition })
  if (tickDisposition === 'WrongSource')
    return conflict('tick', 'execution controller worker does not own the active source')
  if (state.nextSequence === Number.MAX_SAFE_INTEGER) {
    return Result.fail(
      new ExecutionControllerDecisionError({
        operation: 'tick',
        reason: 'counter-exhausted',
        message: 'execution controller sequence is exhausted before advance',
      }),
    )
  }
  return Result.succeed({
    _tag: 'Advance',
    command: {
      controllerKey,
      epoch: state.epoch,
      sequence: state.nextSequence,
      sourceRevision: workerSourceRevision,
    },
  })
}

export const completeExecutionControllerTick = (
  state: ExecutionControllerState,
  tick: ExecutionControllerTick,
  result: ExecutionAdvanceStepResult,
  workerSourceRevision: string,
): Result.Result<ExecutionControllerState, ExecutionControllerDecisionError> => {
  if (!controllerSnapshot(state).can({ type: 'COMPLETE', tick, workerSourceRevision })) {
    return conflict('complete', 'execution controller completion does not match durable controller state')
  }
  if (state.nextSequence === Number.MAX_SAFE_INTEGER) {
    return Result.fail(
      new ExecutionControllerDecisionError({
        operation: 'complete',
        reason: 'counter-exhausted',
        message: 'execution controller sequence is exhausted',
      }),
    )
  }
  const schedule = executionControllerSuccessorSchedule(state, result)
  if (Result.isFailure(schedule)) return Result.fail(schedule.failure)
  const {
    nextDueAt: _previousDeadline,
    marketEligibleAt: _previousEligibility,
    marketDataWakeSuppressed: _previousMarketSuppression,
    wakeScheduledSequence: _previousWake,
    wakeAcceptedAt: _previousWakeAcceptedAt,
    pendingRetry: _previousPendingRetry,
    ...completedState
  } = state
  return Result.succeed({
    ...completedState,
    nextSequence: state.nextSequence + 1,
    lastCompletion: {
      sequence: tick.sequence,
      outcome: result.outcome._tag,
      receiptHash: result.outcome.receiptHash,
      completedAt: result.completedAt,
    },
    ...schedule.success,
  })
}

/** Shared by the durable controller and versioned replay; a legacy delay never invents a timer. */
export const executionControllerSuccessorSchedule = (
  state: Pick<ExecutionControllerState, 'nextDueAt'>,
  result: Pick<ExecutionAdvanceStepResult, 'completedAt'> & {
    readonly observation?: RetainedAutonomousCyclePassObservation
    readonly observationSummary?: ExecutionAdvanceObservationSummary
    readonly outcome: Pick<ExecutionAdvanceStepResult['outcome'], '_tag' | 'nextWakeAt'>
  },
): Result.Result<
  Pick<ExecutionControllerState, 'nextDueAt' | 'marketEligibleAt' | 'marketDataWakeSuppressed'>,
  ExecutionControllerDecisionError
> => {
  const observation = executionAdvanceStepObservationSummary(result)
  const reconciliationOrAuthorityRetry =
    result.outcome._tag === ExecutionControllerOutcome.Blocked &&
    observation?.result === 'FAILURE' &&
    (observation.operation === 'reconcile' ||
      (observation.operation === 'read-authority-slot' && observation.failure === 'context') ||
      (observation.operation === 'build-decision' &&
        observation.failure === 'market-data' &&
        observation.brokerObservationFailure === 'NO_ADMISSIBLE_CUT'))
  const nextDueAt = Result.try({
    try: () => {
      if (result.outcome.nextWakeAt === undefined) return undefined
      return new Date(Date.parse(result.outcome.nextWakeAt)).toISOString()
    },
    catch: () =>
      new ExecutionControllerDecisionError({
        operation: 'complete',
        reason: 'invalid-time',
        message: 'execution controller next due time could not be represented',
      }),
  })
  if (Result.isFailure(nextDueAt)) return Result.fail(nextDueAt.failure)
  const decodedNextDueAt =
    nextDueAt.success === undefined ? Result.succeed(undefined) : decodeUtcInstant(nextDueAt.success)
  if (Result.isFailure(decodedNextDueAt)) {
    return Result.fail(
      new ExecutionControllerDecisionError({
        operation: 'complete',
        reason: 'invalid-time',
        message: 'execution controller next due time is outside the canonical UTC range',
      }),
    )
  }
  const brokerObservationPending =
    observation?.result === 'SUCCESS' && observation.waitReason === 'BROKER_OBSERVATION_PENDING'
  const closeQuotePending = observation?.result === 'SUCCESS' && observation.waitReason === 'CLOSE_QUOTE_PENDING'
  // An early broker or control wake can revalidate and still wait. Keep its existing future obligation instead
  // of restarting the backoff; a pass completing at or after that deadline establishes a new one.
  const dueAt =
    (reconciliationOrAuthorityRetry || brokerObservationPending || closeQuotePending) &&
    state.nextDueAt !== undefined &&
    state.nextDueAt > result.completedAt &&
    decodedNextDueAt.success !== undefined &&
    state.nextDueAt < decodedNextDueAt.success
      ? state.nextDueAt
      : decodedNextDueAt.success
  const hasHeldPositionEvidence =
    observation?.result === 'SUCCESS' && (observation.hasPositionMarks || observation.hasHeldPositionEvidence)
  // Market data cannot repair broker reconciliation or an authority-context restriction. Honor its deadline
  // without inventing polling from a legacy delay; broker and control events can still wake promptly.
  const availableAt = reconciliationOrAuthorityRetry
    ? dueAt
    : observation?.result !== 'SUCCESS'
      ? undefined
      : observation.outcome === 'WINDOW_CLOSED' ||
          observation.waitReason === 'BROKER_OBSERVATION_PENDING' ||
          observation.waitReason === 'CLOSE_MARKET_DATA_UNAVAILABLE' ||
          observation.waitReason === 'POST_MUTATION_RECONCILIATION'
        ? dueAt
        : hasHeldPositionEvidence
          ? undefined
          : observation.readinessAvailableAt
  return Result.succeed({
    ...(dueAt === undefined ? {} : { nextDueAt: dueAt }),
    ...(availableAt !== undefined && availableAt > result.completedAt ? { marketEligibleAt: availableAt } : {}),
    ...(observation?.result === 'SUCCESS' &&
    (observation.waitReason === 'CLOSE_WINDOW_EXPIRED' ||
      (observation.outcome === 'WINDOW_CLOSED' && decodedNextDueAt.success === undefined))
      ? { marketDataWakeSuppressed: true as const }
      : {}),
  })
}

export type ExecutionControllerDeactivationDecision =
  | { readonly _tag: 'Deactivated'; readonly state: ExecutionControllerState }
  | { readonly _tag: 'Replayed'; readonly state: ExecutionControllerState }

export const decideExecutionControllerDeactivation = (
  state: ExecutionControllerState | null,
  request: ExecutionControllerDeactivation,
): Result.Result<ExecutionControllerDeactivationDecision, ExecutionControllerDecisionError> => {
  if (state === null) return conflict('deactivate', 'execution controller has no durable state')
  const snapshot = controllerSnapshot(state)
  if (!snapshot.can({ type: 'DEACTIVATE', request }))
    return conflict('deactivate', 'execution controller deactivation conflicts with durable controller state')
  if (snapshot.matches('Inactive')) return Result.succeed({ _tag: 'Replayed', state })
  if (state.epoch === Number.MAX_SAFE_INTEGER) {
    return Result.fail(
      new ExecutionControllerDecisionError({
        operation: 'deactivate',
        reason: 'counter-exhausted',
        message: 'execution controller epoch is exhausted',
      }),
    )
  }
  const { nextDueAt: _nextDueAt, pendingRetry: _pendingRetry, ...inactiveState } = state
  return Result.succeed({
    _tag: 'Deactivated',
    state: {
      ...inactiveState,
      active: false,
      epoch: state.epoch + 1,
    },
  })
}

export const decideExecutionControllerRotation = (
  state: ExecutionControllerState | null,
  request: ExecutionControllerRotation,
): Result.Result<ExecutionControllerActivationDecision, ExecutionControllerDecisionError> => {
  if (request.deployment.controllerKey !== request.predecessor.controllerKey)
    return conflict('activate', 'execution controller rotation account bindings differ')
  const snapshot = controllerSnapshot(state)
  if (state !== null && snapshot.can({ type: 'CHECK_ROTATION_REPLAY', request }))
    return Result.succeed({ _tag: 'Replayed', state })
  if (state === null || !snapshot.matches('Active'))
    return conflict('activate', 'execution controller rotation cannot resume a deactivated predecessor')
  // Derive the existing fenced transition without ever persisting its inactive intermediate state.
  return Result.map(
    Result.flatMap(decideExecutionControllerDeactivation(state, request.predecessor), ({ state: inactive }) =>
      decideExecutionControllerActivation(inactive, {
        schemaVersion: 'bayn.execution-controller-activation.v1',
        controllerKey: request.deployment.controllerKey,
        epoch: inactive.epoch,
        firstSequence: inactive.nextSequence,
        planHash: request.deployment.planHash,
        sourceRevision: request.deployment.sourceRevision,
      }),
    ),
    (decision) =>
      decision._tag === 'Activated' && request.brokerSnapshotHash !== undefined
        ? {
            ...decision,
            state: {
              ...decision.state,
              lastBrokerSnapshotHash: request.brokerSnapshotHash,
            },
          }
        : decision,
  )
}

export const decodeExecutionControllerActivation = Schema.decodeUnknownResult(
  ExecutionControllerActivationSchema,
  strictParseOptions,
)
export const decodeExecutionControllerRotation = Schema.decodeUnknownResult(
  ExecutionControllerRotationSchema,
  strictParseOptions,
)
export const decodeExecutionDeploymentActivation = Schema.decodeUnknownResult(
  ExecutionDeploymentActivationSchema,
  strictParseOptions,
)
export const decodeExecutionControllerTick = Schema.decodeUnknownResult(
  ExecutionControllerTickSchema,
  strictParseOptions,
)
export const decodeExecutionControllerDeactivation = Schema.decodeUnknownResult(
  ExecutionControllerDeactivationSchema,
  strictParseOptions,
)
export const decodeExecutionControllerState = Schema.decodeUnknownResult(
  ExecutionControllerStateSchema,
  strictParseOptions,
)
export const decodeExecutionAdvanceStepResult = Schema.decodeUnknownResult(
  ExecutionAdvanceStepResultSchema,
  strictParseOptions,
)

type ExecutionDeploymentProgress =
  | { readonly _tag: 'AwaitingState' | 'AwaitingPass' | 'Superseded' | 'Inactive' | 'InconsistentSequence' }
  | { readonly _tag: 'Completed'; readonly state: ExecutionControllerState }

export const executionDeploymentProgress = (
  state: ExecutionControllerState | null,
  activation: Pick<ExecutionControllerActivation, 'epoch' | 'firstSequence' | 'planHash' | 'sourceRevision'>,
): ExecutionDeploymentProgress => {
  if (state === null) return { _tag: 'AwaitingState' }
  if (
    state.epoch !== activation.epoch ||
    state.planHash !== activation.planHash ||
    state.sourceRevision !== activation.sourceRevision
  )
    return { _tag: 'Superseded' }
  if (!state.active) return { _tag: 'Inactive' }
  const completion = state.lastCompletion
  if (completion === undefined) return { _tag: 'AwaitingPass' }
  if (completion.sequence < state.initialSequence || state.nextSequence !== completion.sequence + 1)
    return { _tag: 'InconsistentSequence' }
  if (completion.sequence < activation.firstSequence) return { _tag: 'AwaitingPass' }
  return { _tag: 'Completed', state }
}
