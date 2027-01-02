import { Context, Data, Effect, Result, Schema } from 'effect'
import { getNextSnapshot, initialTransition, setup } from 'xstate'

import { canonicalHashV1Result } from '../hash'

import { IsoDateSchema, NonNegativeIntegerSchema, Sha256Schema, UtcInstantSchema } from '../schemas'
import { RetainedAutonomousCyclePassObservationSchema } from '../cycle/runner/pass-observation'
import { ExitAdviceStepDispatchSchema, maximumDispatchedExitAdvicePerTick } from '../jev/exit-advice'
import { ExecutionControllerKeySchema } from './controller-key'

const ExitAdviceDispatchesSchema = Schema.Array(ExitAdviceStepDispatchSchema).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(maximumDispatchedExitAdvicePerTick),
)

const ControllerCounterSchema = NonNegativeIntegerSchema.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER))

export enum ExecutionControllerOutcome {
  Completed = 'Completed',
  Blocked = 'Blocked',
  Waiting = 'Waiting',
}

export const ExpectedExecutionSessionSchema = Schema.Struct({
  date: IsoDateSchema,
  submissionOpenAt: UtcInstantSchema,
  firstObservationAt: UtcInstantSchema,
  submissionCutoffAt: UtcInstantSchema,
})

const ExecutionControllerStatusBase = {
  schemaVersion: Schema.Literal(1),
  controllerKey: ExecutionControllerKeySchema,
  planHash: Sha256Schema,
  active: Schema.Boolean,
  epoch: ControllerCounterSchema,
  nextSequence: ControllerCounterSchema,
  expectedSession: Schema.optionalKey(ExpectedExecutionSessionSchema),
} as const

const ExecutionControllerStatusWithoutCompletionSchema = Schema.Struct(ExecutionControllerStatusBase)

const ExecutionControllerStatusWithCompletionBase = Schema.Struct({
  ...ExecutionControllerStatusBase,
  lastSequence: ControllerCounterSchema,
  lastOutcome: Schema.Enum(ExecutionControllerOutcome),
  lastReceiptHash: Sha256Schema,
  completedAt: UtcInstantSchema,
  nextDueAt: Schema.optionalKey(UtcInstantSchema),
  lastPass: Schema.optionalKey(RetainedAutonomousCyclePassObservationSchema),
  lastExitAdviceDispatches: Schema.optionalKey(ExitAdviceDispatchesSchema),
})
const ExecutionControllerStatusWithCompletionSchema = ExecutionControllerStatusWithCompletionBase.check(
  Schema.makeFilter((status) => status.nextSequence === status.lastSequence + 1, {
    expected: 'nextSequence to immediately follow lastSequence when completion evidence is present',
  }),
)

export const ExecutionControllerStatusSchema = Schema.Union([
  ExecutionControllerStatusWithCompletionSchema,
  ExecutionControllerStatusWithoutCompletionSchema,
])

export type ExecutionControllerStatus = typeof ExecutionControllerStatusSchema.Type

export type ExecutionControllerStatusWithCompletion = typeof ExecutionControllerStatusWithCompletionSchema.Type

export const executionControllerStatusHasCompletion = (
  status: ExecutionControllerStatus,
): status is ExecutionControllerStatusWithCompletion => 'lastSequence' in status

export type ExecutionControllerStatusProjection =
  | { readonly _tag: 'Applied'; readonly status: ExecutionControllerStatus }
  | { readonly _tag: 'Replayed'; readonly status: ExecutionControllerStatus }
  | { readonly _tag: 'Stale'; readonly status: ExecutionControllerStatus }

export class ExecutionControllerStatusStoreError extends Data.TaggedError('ExecutionControllerStatusStoreError')<{
  readonly operation: 'project' | 'read'
  readonly failure: 'conflict' | 'decode' | 'invariant' | 'query'
  readonly message: string
  readonly cause?: unknown
}> {}

export interface ExecutionControllerStatusStoreShape {
  readonly project: (
    status: ExecutionControllerStatus,
  ) => Effect.Effect<ExecutionControllerStatusProjection, ExecutionControllerStatusStoreError>
  readonly read: (
    controllerKey: string,
  ) => Effect.Effect<ExecutionControllerStatus | null, ExecutionControllerStatusStoreError>
  readonly readForAdvance?: (
    controllerKey: string,
    epoch: number,
    sequence: number,
  ) => Effect.Effect<ExecutionControllerStatus | null, ExecutionControllerStatusStoreError>
}

export class ExecutionControllerStatusStore extends Context.Service<
  ExecutionControllerStatusStore,
  ExecutionControllerStatusStoreShape
>()('@proompteng/bayn/execution/controller-status/ExecutionControllerStatusStore') {}

const sameCanonicalOptional = (left: unknown, right: unknown): boolean => {
  if (left === undefined || right === undefined) return left === right
  const hashes = [canonicalHashV1Result(left), canonicalHashV1Result(right)] as const
  return Result.isSuccess(hashes[0]) && Result.isSuccess(hashes[1]) && hashes[0].success === hashes[1].success
}

const sameStatus = (left: ExecutionControllerStatus, right: ExecutionControllerStatus): boolean =>
  left.controllerKey === right.controllerKey &&
  left.planHash === right.planHash &&
  left.active === right.active &&
  left.epoch === right.epoch &&
  left.nextSequence === right.nextSequence &&
  (executionControllerStatusHasCompletion(left)
    ? executionControllerStatusHasCompletion(right) &&
      left.lastSequence === right.lastSequence &&
      left.lastOutcome === right.lastOutcome &&
      left.lastReceiptHash === right.lastReceiptHash &&
      left.completedAt === right.completedAt &&
      left.nextDueAt === right.nextDueAt &&
      sameCanonicalOptional(left.lastPass, right.lastPass) &&
      sameCanonicalOptional(left.lastExitAdviceDispatches, right.lastExitAdviceDispatches)
    : !executionControllerStatusHasCompletion(right))

const statusIsNewer = (left: ExecutionControllerStatus, right: ExecutionControllerStatus): boolean =>
  left.epoch > right.epoch ||
  (left.epoch === right.epoch &&
    (left.nextSequence > right.nextSequence ||
      (left.nextSequence === right.nextSequence && left.active && !right.active)))

type ProjectionEvent =
  | { readonly type: 'COMMITTED'; readonly status: ExecutionControllerStatus }
  | {
      readonly type: 'READ_BACK'
      readonly stored: ExecutionControllerStatus | null
      readonly candidate: ExecutionControllerStatus
    }

export const controllerStatusMachine = setup({
  types: { events: {} as ProjectionEvent },
  guards: {
    missing: ({ event }) => event.type === 'READ_BACK' && event.stored === null,
    exactReplay: ({ event }) =>
      event.type === 'READ_BACK' && event.stored !== null && sameStatus(event.stored, event.candidate),
    superseded: ({ event }) =>
      event.type === 'READ_BACK' && event.stored !== null && statusIsNewer(event.stored, event.candidate),
  },
}).createMachine({
  id: 'controllerStatus',
  initial: 'Projecting',
  states: {
    Projecting: {
      on: {
        COMMITTED: 'Applied',
        READ_BACK: [
          { guard: 'missing', target: 'Missing' },
          { guard: 'exactReplay', target: 'Replayed' },
          { guard: 'superseded', target: 'Stale' },
          { target: 'Conflict' },
        ],
      },
    },
    Applied: { type: 'final' },
    Replayed: { type: 'final' },
    Stale: { type: 'final' },
    Missing: { type: 'final' },
    Conflict: { type: 'final' },
  },
})

export const decideControllerStatusProjection = (
  event: ProjectionEvent,
): Result.Result<ExecutionControllerStatusProjection, ExecutionControllerStatusStoreError> => {
  const state = getNextSnapshot(controllerStatusMachine, initialTransition(controllerStatusMachine)[0], event)
  if (event.type === 'COMMITTED' && state.matches('Applied'))
    return Result.succeed({ _tag: 'Applied', status: event.status })
  if (event.type === 'READ_BACK' && event.stored !== null && (state.value === 'Replayed' || state.value === 'Stale'))
    return Result.succeed({ _tag: state.value, status: event.stored })
  return Result.fail(
    new ExecutionControllerStatusStoreError({
      operation: 'project',
      ...(state.matches('Missing')
        ? { failure: 'invariant', message: 'controller status disappeared after projection' }
        : { failure: 'conflict', message: 'controller epoch and sequence were reused with different evidence' }),
    }),
  )
}
