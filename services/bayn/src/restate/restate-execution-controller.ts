import { executionServiceName } from './execution-service-names'
import { timingSafeEqual } from 'node:crypto'

import * as restate from '@restatedev/restate-sdk'
import { Clock, Result, Schema } from 'effect'
import { assign, getNextSnapshot, initialTransition, setup, type SnapshotFrom } from 'xstate'

import {
  checkWakeEligibility,
  decideSharedMarketDataWake,
  inspectWakeHint,
  sharedMarketDataWakeNeedsClock,
  type MarketChangedAck,
} from '../execution/controller-wake'
import { mutationConsistencyDelayMs } from '../broker/alpaca/model'
import { maximumConsistencyDelayMs } from '../execution/mutations/model'
import {
  completeExecutionControllerTick,
  decodeExecutionAdvanceStepResult,
  decodeExecutionControllerActivation,
  decodeExecutionControllerRotation,
  decodeExecutionDeploymentActivation,
  decodeExecutionControllerDeactivation,
  decodeExecutionControllerState,
  decodeExecutionControllerTick,
  decideExecutionControllerActivation,
  decideExecutionControllerRotation,
  decideExecutionDeploymentActivation,
  decideExecutionControllerDeactivation,
  decideExecutionControllerTick,
  executionAdvanceStepObservationSummary,
  executionControllerMaximumDeliveryAttempt,
  executionControllerMaximumRecoveryWindow,
  nextExecutionControllerRecoveryWindow,
  executionDeploymentProgress,
  slimExecutionAdvanceStepResult,
  type ExecutionAdvanceStepResult,
  type ExecutionControllerActivation,
  type ExecutionDeploymentActivation,
  type ExecutionControllerDeactivation,
  type ExecutionControllerState,
  type ExecutionControllerTick,
} from '../execution/controller'
import { ExecutionControllerOutcome } from '../execution/controller-status'
import { sha256 } from '../hash'
import { Sha256Schema, UtcInstantSchema, strictParseOptions } from '../schemas'
import { BrokerObservationOwnerStateSchema, brokerObservationJsonSerde } from './restate-broker-observations'
import {
  decodeExecutionWakeup,
  exitAdviceCompletedEventId,
  MarketChangedSchema,
  MarketChangeReason,
  marketChangedEventId,
} from '../execution/events'
import { projectExecutionControllerHealth } from '../execution/controller-health'
import { startInferenceWatch } from './restate-entry-inference'
import { dispatchExitAdviceInference } from './restate-exit-advice-inference'

const stateKey = 'controller'
const deadlineTickStateKey = 'deadlineTick'
const recoveryTickStateKey = 'recoveryTick'
const recoveryWaitingStateKey = 'recoveryWaiting'
const DeadlineTickInvocationSchema = Schema.String.check(Schema.isPattern(/^inv_[A-Za-z0-9]+$/))
const executionTickSerde = restate.serde.json.schema<ExecutionControllerTick>({
  type: 'object',
  properties: {
    schemaVersion: { const: 'bayn.execution-controller-tick.v1' },
    epoch: { type: 'integer', minimum: 1 },
    sequence: { type: 'integer', minimum: 0 },
    attempt: { type: 'integer', minimum: 0, maximum: executionControllerMaximumDeliveryAttempt },
    issuedAt: { type: 'string', format: 'date-time' },
    recoveryWindow: { type: 'integer', minimum: 1, maximum: executionControllerMaximumRecoveryWindow },
    retryWindowHash: { type: 'string', pattern: '^[0-9a-f]{64}$' },
    sourceCatchUpRevision: { type: 'string', pattern: '^[0-9a-f]{40}$' },
  },
  required: ['schemaVersion', 'epoch', 'sequence'],
  additionalProperties: false,
})
export const executionControllerFinalizationHeadroomMs = 30_000
export const executionControllerActivationRetentionMs = 7 * 24 * 60 * 60_000
export const executionControllerAdvanceRunOptions = {
  maxRetryAttempts: 0,
} as const satisfies restate.RunOptions<ExecutionAdvanceStepResult>
export const executionControllerAdvanceMaximumAttempts = (replacementFirstPass: boolean): number =>
  replacementFirstPass ? executionControllerMaximumDeliveryAttempt + 1 : 3
export const executionControllerTickRetryPolicy = {
  maxAttempts: 3,
  onMaxAttempts: 'pause',
  initialInterval: 1_000,
  maxInterval: 10_000,
  exponentiationFactor: 2,
} as const satisfies restate.RetryPolicy
export const executionControllerCommandRetryPolicy = {
  maxAttempts: 3,
  onMaxAttempts: 'pause',
  initialInterval: 1_000,
  maxInterval: 10_000,
  exponentiationFactor: 2,
} as const satisfies restate.RetryPolicy
export const executionControllerInitialTickDelayMs = 0
export const executionControllerRecoveryTickDelayMs = 30_000
export const executionControllerBoundedRetryDelayMs = (
  defaultDelayMs: number,
  nextDueAt: string | undefined,
  nowMs: number,
  attemptStartedAtMs?: number,
): number => {
  if (nextDueAt === undefined) return defaultDelayMs
  const dueMs = Date.parse(nextDueAt)
  if (!Number.isFinite(dueMs)) return defaultDelayMs
  const remainingMs = dueMs - nowMs
  // A failed attempt that began before the deadline has not checked the obligation when due.
  // A successor starting at or after it has, so a persistent outage resumes normal backoff.
  if (remainingMs <= 0) return attemptStartedAtMs !== undefined && attemptStartedAtMs < dueMs ? 1 : defaultDelayMs
  return Math.min(defaultDelayMs, Math.max(1, Math.ceil(remainingMs)))
}
export const executionControllerDeploymentCompletionPollIntervalMs = 5_000
export const executionControllerBrokerReadinessMaximumCycles = 3

export type DeploymentTransitionKind = 'Activate' | 'Rotate'

export type DeploymentActivationFailureReason =
  | 'invalid-bounds'
  | 'preflight-failed'
  | 'broker-readiness-exhausted'
  | 'broker-observation-invalid'
  | 'transition-failed'
  | 'inactive'
  | 'inconsistent-sequence'
  | 'pass-timeout'

export interface DeploymentActivationContext {
  readonly transition: DeploymentTransitionKind | undefined
  readonly brokerCycles: number
  readonly maximumBrokerCycles: number
  readonly pollAttempt: number
  readonly maximumPollAttempts: number
  readonly failureReason: DeploymentActivationFailureReason | undefined
}

export type DeploymentActivationEvent =
  | {
      readonly type: 'PREFLIGHT_DECIDED'
      readonly transition: DeploymentTransitionKind
      readonly maximumBrokerCycles: number
      readonly maximumPollAttempts: number
    }
  | { readonly type: 'PREFLIGHT_FAILED' }
  | { readonly type: 'BROKER_READY' }
  | { readonly type: 'BROKER_CYCLE_EXHAUSTED' }
  | { readonly type: 'BROKER_OBSERVATION_FAILED' }
  | {
      readonly type: 'PREDECESSOR_CHECKED'
      readonly predecessorUnchanged: boolean
    }
  | { readonly type: 'PREDECESSOR_CHECK_FAILED' }
  | { readonly type: 'TRANSITION_APPLIED' }
  | { readonly type: 'TRANSITION_FAILED' }
  | {
      readonly type: 'PASS_POLLED'
      readonly progress:
        | 'Completed'
        | 'Superseded'
        | 'Inactive'
        | 'InconsistentSequence'
        | 'AwaitingState'
        | 'AwaitingPass'
    }

export const deploymentActivationMachine = setup({
  types: {
    context: {} as DeploymentActivationContext,
    events: {} as DeploymentActivationEvent,
  },
  guards: {
    validBounds: ({ event }) =>
      event.type === 'PREFLIGHT_DECIDED' && event.maximumBrokerCycles >= 1 && event.maximumPollAttempts >= 1,
    hasRemainingBrokerCycles: ({ context }) => context.brokerCycles + 1 < context.maximumBrokerCycles,
    predecessorChanged: ({ event }) => event.type === 'PREDECESSOR_CHECKED' && !event.predecessorUnchanged,
    progressCompleted: ({ event }) => event.type === 'PASS_POLLED' && event.progress === 'Completed',
    progressSuperseded: ({ event }) => event.type === 'PASS_POLLED' && event.progress === 'Superseded',
    progressInactive: ({ event }) => event.type === 'PASS_POLLED' && event.progress === 'Inactive',
    progressInconsistentSequence: ({ event }) =>
      event.type === 'PASS_POLLED' && event.progress === 'InconsistentSequence',
    hasRemainingPollAttempts: ({ context }) => context.pollAttempt + 1 < context.maximumPollAttempts,
  },
  actions: {
    recordPreflight: assign(({ event }) =>
      event.type === 'PREFLIGHT_DECIDED'
        ? {
            transition: event.transition,
            brokerCycles: 0,
            maximumBrokerCycles: event.maximumBrokerCycles,
            pollAttempt: 0,
            maximumPollAttempts: event.maximumPollAttempts,
            failureReason: undefined,
          }
        : {},
    ),
    incrementBrokerCycle: assign({
      brokerCycles: ({ context }) => context.brokerCycles + 1,
    }),
    resetPollAttempt: assign({
      pollAttempt: () => 0,
    }),
    incrementPollAttempt: assign({
      pollAttempt: ({ context }) => context.pollAttempt + 1,
    }),
    recordFailure: assign({
      failureReason: (_, params: { readonly reason: DeploymentActivationFailureReason }) => params.reason,
    }),
  },
}).createMachine({
  id: 'deploymentActivation',
  initial: 'Preflighting',
  context: {
    transition: undefined,
    brokerCycles: 0,
    maximumBrokerCycles: executionControllerBrokerReadinessMaximumCycles,
    pollAttempt: 0,
    maximumPollAttempts: 1,
    failureReason: undefined,
  },
  states: {
    Preflighting: {
      on: {
        PREFLIGHT_DECIDED: [
          { guard: 'validBounds', target: 'AwaitingBrokerReady', actions: 'recordPreflight' },
          { target: 'Failed', actions: { type: 'recordFailure', params: { reason: 'invalid-bounds' } } },
        ],
        PREFLIGHT_FAILED: {
          target: 'Failed',
          actions: { type: 'recordFailure', params: { reason: 'preflight-failed' } },
        },
      },
    },
    AwaitingBrokerReady: {
      on: {
        BROKER_READY: { target: 'ApplyingTransition' },
        BROKER_CYCLE_EXHAUSTED: [
          { guard: 'hasRemainingBrokerCycles', target: 'CheckingPredecessor', actions: 'incrementBrokerCycle' },
          { target: 'Failed', actions: { type: 'recordFailure', params: { reason: 'broker-readiness-exhausted' } } },
        ],
        BROKER_OBSERVATION_FAILED: {
          target: 'Failed',
          actions: { type: 'recordFailure', params: { reason: 'broker-observation-invalid' } },
        },
      },
    },
    CheckingPredecessor: {
      on: {
        PREDECESSOR_CHECKED: [{ guard: 'predecessorChanged', target: 'Superseded' }, { target: 'AwaitingBrokerReady' }],
        PREDECESSOR_CHECK_FAILED: {
          target: 'Failed',
          actions: { type: 'recordFailure', params: { reason: 'preflight-failed' } },
        },
      },
    },
    ApplyingTransition: {
      on: {
        TRANSITION_APPLIED: { target: 'PollingSuccessorPass', actions: 'resetPollAttempt' },
        TRANSITION_FAILED: {
          target: 'Failed',
          actions: { type: 'recordFailure', params: { reason: 'transition-failed' } },
        },
      },
    },
    PollingSuccessorPass: {
      on: {
        PASS_POLLED: [
          { guard: 'progressCompleted', target: 'Completed' },
          { guard: 'progressSuperseded', target: 'Superseded' },
          {
            guard: 'progressInactive',
            target: 'Failed',
            actions: { type: 'recordFailure', params: { reason: 'inactive' } },
          },
          {
            guard: 'progressInconsistentSequence',
            target: 'Failed',
            actions: { type: 'recordFailure', params: { reason: 'inconsistent-sequence' } },
          },
          { guard: 'hasRemainingPollAttempts', target: 'PollingSuccessorPass', actions: 'incrementPollAttempt' },
          { target: 'Failed', actions: { type: 'recordFailure', params: { reason: 'pass-timeout' } } },
        ],
      },
    },
    Completed: { type: 'final' },
    Superseded: { type: 'final' },
    Failed: { type: 'final' },
  },
})

export type ControllerTickRetryAction =
  | 'None'
  | 'RetireAll'
  | 'ArmRecoveryProbe'
  | 'ClearRecoveryProbe'
  | 'RetryAttempt'
  | 'DropExhaustedProbe'
  | 'ScheduleRecoveryWindow'
  | 'RetireAndScheduleDeadline'

export interface ControllerTickRetryContext {
  readonly deadlineTickId: string | undefined
  readonly recoveryTickHash: string | undefined
  readonly action: ControllerTickRetryAction
}

export type ControllerTickDropReason =
  | 'ForeignSourceCatchUp'
  | 'ForeignBinding'
  | 'Inactive'
  | 'StaleEpoch'
  | 'StaleSequence'

export type ControllerTickRetryEvent =
  | { readonly type: 'RETIRE_ALL' }
  | { readonly type: 'ARM_RECOVERY_PROBE'; readonly recoveryHash: string }
  | {
      readonly type: 'TICK_DROPPED'
      readonly reason: ControllerTickDropReason
      readonly retryWindowHash?: string
    }
  | {
      readonly type: 'TICK_FAILED'
      readonly attempt: number
      readonly maximumAttempts: number
      readonly isSourceCatchUp: boolean
      readonly retryWindowHash?: string
    }
  | {
      readonly type: 'TICK_COMPLETED'
      readonly nextDeadlineTickId?: string
    }

export const controllerTickRetryMachine = setup({
  types: {
    context: {} as ControllerTickRetryContext,
    events: {} as ControllerTickRetryEvent,
  },
  guards: {
    canRetryAttempt: ({ event }) => event.type === 'TICK_FAILED' && event.attempt + 1 < event.maximumAttempts,
    isSourceCatchUp: ({ event }) => event.type === 'TICK_FAILED' && event.isSourceCatchUp,
    exhaustedCatchUpClearsProbe: ({ context, event }) =>
      event.type === 'TICK_FAILED' &&
      event.isSourceCatchUp &&
      event.retryWindowHash !== undefined &&
      event.retryWindowHash === context.recoveryTickHash,
    matchingRecoveryHash: ({ context, event }) =>
      event.type === 'TICK_FAILED' &&
      event.retryWindowHash !== undefined &&
      event.retryWindowHash === context.recoveryTickHash,
    clearsRecoveryProbeOnDrop: ({ context, event }) =>
      event.type === 'TICK_DROPPED' &&
      (event.reason === 'Inactive' ||
        (event.retryWindowHash !== undefined && event.retryWindowHash === context.recoveryTickHash)),
    hasNextDeadline: ({ event }) => event.type === 'TICK_COMPLETED' && event.nextDeadlineTickId !== undefined,
  },
  actions: {
    retireAll: assign({
      deadlineTickId: () => undefined,
      recoveryTickHash: () => undefined,
      action: () => 'RetireAll' as const,
    }),
    armRecoveryProbe: assign(({ event }) =>
      event.type === 'ARM_RECOVERY_PROBE'
        ? {
            recoveryTickHash: event.recoveryHash,
            action: 'ArmRecoveryProbe' as const,
          }
        : {},
    ),
    clearRecoveryProbe: assign({
      recoveryTickHash: () => undefined,
      action: () => 'ClearRecoveryProbe' as const,
    }),
    recordNoop: assign({
      action: () => 'None' as const,
    }),
    recordRetryAttempt: assign({
      action: () => 'RetryAttempt' as const,
    }),
    recordDropExhaustedProbe: assign({
      action: () => 'DropExhaustedProbe' as const,
    }),
    dropExhaustedProbeAndClear: assign({
      recoveryTickHash: () => undefined,
      action: () => 'DropExhaustedProbe' as const,
    }),
    recordScheduleRecoveryWindow: assign({
      deadlineTickId: () => undefined,
      action: () => 'ScheduleRecoveryWindow' as const,
    }),
    scheduleRecoveryWindowAndClear: assign({
      deadlineTickId: () => undefined,
      recoveryTickHash: () => undefined,
      action: () => 'ScheduleRecoveryWindow' as const,
    }),
    completeWithDeadline: assign(({ event }) =>
      event.type === 'TICK_COMPLETED'
        ? {
            deadlineTickId: event.nextDeadlineTickId,
            recoveryTickHash: undefined,
            action: 'RetireAndScheduleDeadline' as const,
          }
        : {},
    ),
  },
}).createMachine({
  id: 'controllerTickRetry',
  initial: 'Idle',
  context: {
    deadlineTickId: undefined,
    recoveryTickHash: undefined,
    action: 'None',
  },
  states: {
    Idle: {
      on: {
        RETIRE_ALL: { target: 'Idle', actions: 'retireAll' },
        ARM_RECOVERY_PROBE: { target: 'RecoveryProbeArmed', actions: 'armRecoveryProbe' },
        TICK_DROPPED: { target: 'Idle', actions: 'recordNoop' },
        TICK_FAILED: [
          { guard: 'canRetryAttempt', target: 'Idle', actions: 'recordRetryAttempt' },
          { guard: 'isSourceCatchUp', target: 'Idle', actions: 'recordDropExhaustedProbe' },
          { target: 'Idle', actions: 'recordScheduleRecoveryWindow' },
        ],
        TICK_COMPLETED: [
          { guard: 'hasNextDeadline', target: 'DeadlineArmed', actions: 'completeWithDeadline' },
          { target: 'Idle', actions: 'retireAll' },
        ],
      },
    },
    DeadlineArmed: {
      on: {
        RETIRE_ALL: { target: 'Idle', actions: 'retireAll' },
        ARM_RECOVERY_PROBE: { target: 'DeadlineAndRecoveryProbeArmed', actions: 'armRecoveryProbe' },
        TICK_DROPPED: { target: 'DeadlineArmed', actions: 'recordNoop' },
        TICK_FAILED: [
          { guard: 'canRetryAttempt', target: 'DeadlineArmed', actions: 'recordRetryAttempt' },
          { guard: 'isSourceCatchUp', target: 'DeadlineArmed', actions: 'recordDropExhaustedProbe' },
          { target: 'Idle', actions: 'recordScheduleRecoveryWindow' },
        ],
        TICK_COMPLETED: [
          { guard: 'hasNextDeadline', target: 'DeadlineArmed', actions: 'completeWithDeadline' },
          { target: 'Idle', actions: 'retireAll' },
        ],
      },
    },
    RecoveryProbeArmed: {
      on: {
        RETIRE_ALL: { target: 'Idle', actions: 'retireAll' },
        ARM_RECOVERY_PROBE: { target: 'RecoveryProbeArmed', actions: 'armRecoveryProbe' },
        TICK_DROPPED: [
          { guard: 'clearsRecoveryProbeOnDrop', target: 'Idle', actions: 'clearRecoveryProbe' },
          { target: 'RecoveryProbeArmed', actions: 'recordNoop' },
        ],
        TICK_FAILED: [
          { guard: 'canRetryAttempt', target: 'RecoveryProbeArmed', actions: 'recordRetryAttempt' },
          { guard: 'exhaustedCatchUpClearsProbe', target: 'Idle', actions: 'dropExhaustedProbeAndClear' },
          { guard: 'isSourceCatchUp', target: 'RecoveryProbeArmed', actions: 'recordDropExhaustedProbe' },
          { guard: 'matchingRecoveryHash', target: 'Idle', actions: 'scheduleRecoveryWindowAndClear' },
          { target: 'RecoveryProbeArmed', actions: 'recordScheduleRecoveryWindow' },
        ],
        TICK_COMPLETED: [
          { guard: 'hasNextDeadline', target: 'DeadlineArmed', actions: 'completeWithDeadline' },
          { target: 'Idle', actions: 'retireAll' },
        ],
      },
    },
    DeadlineAndRecoveryProbeArmed: {
      on: {
        RETIRE_ALL: { target: 'Idle', actions: 'retireAll' },
        ARM_RECOVERY_PROBE: { target: 'DeadlineAndRecoveryProbeArmed', actions: 'armRecoveryProbe' },
        TICK_DROPPED: [
          { guard: 'clearsRecoveryProbeOnDrop', target: 'DeadlineArmed', actions: 'clearRecoveryProbe' },
          { target: 'DeadlineAndRecoveryProbeArmed', actions: 'recordNoop' },
        ],
        TICK_FAILED: [
          { guard: 'canRetryAttempt', target: 'DeadlineAndRecoveryProbeArmed', actions: 'recordRetryAttempt' },
          { guard: 'exhaustedCatchUpClearsProbe', target: 'DeadlineArmed', actions: 'dropExhaustedProbeAndClear' },
          {
            guard: 'isSourceCatchUp',
            target: 'DeadlineAndRecoveryProbeArmed',
            actions: 'recordDropExhaustedProbe',
          },
          { guard: 'matchingRecoveryHash', target: 'Idle', actions: 'scheduleRecoveryWindowAndClear' },
          { target: 'RecoveryProbeArmed', actions: 'recordScheduleRecoveryWindow' },
        ],
        TICK_COMPLETED: [
          { guard: 'hasNextDeadline', target: 'DeadlineArmed', actions: 'completeWithDeadline' },
          { target: 'Idle', actions: 'retireAll' },
        ],
      },
    },
  },
})

type ControllerTickRetrySnapshot = SnapshotFrom<typeof controllerTickRetryMachine>

const reconstituteTickRetrySnapshot = (
  deadlineTickId: string | undefined,
  recoveryTickHash: string | undefined,
): ControllerTickRetrySnapshot =>
  controllerTickRetryMachine.resolveState({
    value:
      deadlineTickId !== undefined && recoveryTickHash !== undefined
        ? 'DeadlineAndRecoveryProbeArmed'
        : deadlineTickId !== undefined
          ? 'DeadlineArmed'
          : recoveryTickHash !== undefined
            ? 'RecoveryProbeArmed'
            : 'Idle',
    context: {
      deadlineTickId,
      recoveryTickHash,
      action: 'None',
    },
  })

export interface ExecutionControllerConfig {
  readonly servicePrefix?: string
  readonly controllerKey: string
  readonly operationTimeoutMs: number
  readonly planHash: string
  readonly sourceRevision: string
}

export interface NativeExecutionRuntime {
  readonly brokerAccount?: {
    readonly bind: (signal: AbortSignal) => Promise<string | null>
    readonly previousController: (signal: AbortSignal) => Promise<string | null>
  }
  readonly prepareActivation: (signal: AbortSignal) => Promise<void>
  readonly advance: (
    command: import('../execution/advance').AdvanceExecutionCommand,
    signal: AbortSignal,
  ) => Promise<ExecutionAdvanceStepResult>
  readonly log: (
    level: 'info' | 'warning' | 'error',
    message: string,
    annotations: Readonly<Record<string, string | number | boolean>>,
  ) => Promise<void>
  readonly projectState: (controllerKey: string, state: ExecutionControllerState, signal: AbortSignal) => Promise<void>
}

const writeRuntimeLog = (
  ctx: Pick<restate.ObjectSharedContext<ControllerObjectState>, 'console'>,
  runtime: NativeExecutionRuntime,
  level: 'info' | 'warning' | 'error',
  message: string,
  annotations: Readonly<Record<string, string | number | boolean>>,
): Promise<void> =>
  Promise.resolve()
    .then(() => runtime.log(level, message, annotations))
    .catch((cause: unknown) => {
      const errorMessage = cause instanceof Error ? cause.message : String(cause)
      if (typeof ctx.console?.warn === 'function') {
        ctx.console.warn('Bayn runtime log delivery failed', { level, message, errorMessage })
      }
    })

const writeDurableRuntimeLog = (
  ctx: restate.ObjectSharedContext<ControllerObjectState>,
  runtime: NativeExecutionRuntime,
  name: string,
  level: 'info' | 'warning' | 'error',
  message: string,
  annotations: Readonly<Record<string, string | number | boolean>>,
): Promise<void> =>
  ctx.run(name, () => writeRuntimeLog(ctx, runtime, level, message, annotations), { maxRetryAttempts: 0 })

interface ExecutionAdvanceFailureDiagnostic {
  readonly issuedAt?: string
  readonly attemptStartedAtMs?: number
  readonly failureCauseCategory?: string
  readonly failureCauseOperation?: string
  readonly failureCauseTag?: string
  readonly failureFingerprint: string
  readonly failureMessage: string
  readonly failureOperation: string
  readonly failureTag: string
}

const executionAdvanceFailureMetadataKey = 'bayn.execution-advance-failure.v1'
const FailureLabelSchema = Schema.NonEmptyString.check(Schema.isMaxLength(80))
const ExecutionAdvanceFailureDiagnosticSchema = Schema.fromJsonString(
  Schema.Struct({
    issuedAt: Schema.optionalKey(UtcInstantSchema),
    attemptStartedAtMs: Schema.optionalKey(Schema.Finite),
    failureCauseCategory: Schema.optionalKey(FailureLabelSchema),
    failureCauseOperation: Schema.optionalKey(FailureLabelSchema),
    failureCauseTag: Schema.optionalKey(FailureLabelSchema),
    failureFingerprint: Sha256Schema,
    failureMessage: Schema.NonEmptyString.check(Schema.isMaxLength(240)),
    failureOperation: FailureLabelSchema,
    failureTag: FailureLabelSchema,
  }),
)

// Capital activation may wrap a private broker/database error. Classify only exact, source-owned
// rejection messages; never retain the nested message, payload, stack, or arbitrary cause text.
const capitalActivationFailureCategory = (
  cause:
    | {
        readonly _tag?: unknown
        readonly operation?: unknown
        readonly message?: unknown
      }
    | undefined,
): string | undefined => {
  if (cause?._tag !== 'OperationalError' || cause.operation !== 'capital-activation') return undefined
  switch (cause.message) {
    case 'capital activation request strategy protocol does not match the current strategy':
      return 'strategy-protocol-mismatch'
    case 'capital activation request strategy identity does not match the current strategy':
      return 'strategy-identity-mismatch'
    case 'research capital request image repository does not match the current runtime':
      return 'image-repository-mismatch'
    case 'research capital request broker identity does not match the configured sandbox account':
      return 'sandbox-broker-identity-mismatch'
    case 'capital activation request is not bound to the current activation build':
      return 'activation-build-mismatch'
    case 'research capital preflight requires the exact empty sandbox account':
      return 'sandbox-preflight-not-exact-empty'
    case 'source-controlled capital risk policy is invalid':
      return 'risk-policy-invalid'
    case 'source-controlled capital risk policy hashing failed':
      return 'risk-policy-hashing-failed'
    case 'research capital request uses the image build contract risk policy':
      return 'build-contract-risk-policy'
    case 'research capital request is not bound to the current risk policy':
      return 'risk-policy-mismatch'
    case 'research capital pre-activation reconciliation was not exact':
      return 'pre-activation-reconciliation-not-exact'
    case 'research capital pre-activation reconciliation timed out':
      return 'pre-activation-reconciliation-timeout'
    case 'research capital pre-activation reconciliation failed':
      return 'pre-activation-reconciliation-failed'
    case 'research capital authority does not match this mandate':
      return 'authority-mandate-mismatch'
    case 'research capital current OBSERVE generation validation failed':
      return 'observe-generation-validation-failed'
    case 'research capital current OBSERVE generation changed during validation':
      return 'observe-generation-changed'
    case 'research capital source authority rearm failed':
      return 'source-authority-rearm-failed'
    case 'research capital source authority rearm did not return clear OBSERVE':
      return 'source-authority-not-clear-observe'
    case 'durable research capital history is missing':
      return 'durable-capital-history-missing'
    case 'durable capital recovery requires mutation-capable authority':
      return 'durable-capital-authority-not-mutation-capable'
    case 'research capital generation activation failed':
      return 'generation-activation-failed'
    case 'research capital activation did not return clear effective mutation authority':
      return 'activation-authority-not-clear'
    case 'execution generation preparation timed out':
      return 'generation-preparation-timeout'
    default:
      return 'unclassified-capital-activation'
  }
}

const executionAdvanceFailureDiagnostic = (cause: unknown): ExecutionAdvanceFailureDiagnostic => {
  if (cause instanceof restate.TerminalError) {
    const retained = Schema.decodeUnknownResult(
      ExecutionAdvanceFailureDiagnosticSchema,
      strictParseOptions,
    )(cause.metadata?.[executionAdvanceFailureMetadataKey])
    if (Result.isSuccess(retained)) return retained.success
  }
  const candidate =
    typeof cause === 'object' && cause !== null
      ? (cause as {
          readonly _tag?: unknown
          readonly cause?: unknown
          readonly failure?: unknown
          readonly message?: unknown
          readonly name?: unknown
          readonly operation?: unknown
        })
      : undefined
  const nestedCause =
    typeof candidate?.cause === 'object' && candidate.cause !== null
      ? (candidate.cause as {
          readonly _tag?: unknown
          readonly failure?: unknown
          readonly message?: unknown
          readonly operation?: unknown
        })
      : undefined
  const knownTag =
    candidate?._tag === 'TransientExecutionFailure' ||
    candidate?._tag === 'NativeExecutionRuntimeError' ||
    candidate?._tag === 'OperationalError'
      ? candidate._tag
      : undefined
  const failureTag =
    knownTag ??
    (typeof candidate?.name === 'string' && candidate.name.length > 0 ? candidate.name.slice(0, 80) : 'UnknownFailure')
  const failureOperation =
    knownTag !== undefined && typeof candidate?.operation === 'string'
      ? candidate.operation.slice(0, 80)
      : 'unclassified'
  const failureMessage =
    knownTag === 'OperationalError'
      ? 'execution advance rejected an operational check'
      : knownTag !== undefined && typeof candidate?.message === 'string'
        ? candidate.message.slice(0, 240)
        : 'execution advance rejected with an unclassified failure'
  const fingerprintMaterial =
    cause instanceof Error
      ? `${cause.name}:${cause.message}:${cause.stack ?? ''}`
      : `${typeof cause}:${Object.prototype.toString.call(cause)}:${String(cause)}`
  const failureCauseCategory =
    capitalActivationFailureCategory(nestedCause) ??
    capitalActivationFailureCategory(candidate) ??
    (typeof nestedCause?.failure === 'string' ? nestedCause.failure.slice(0, 80) : undefined)
  return {
    ...(typeof nestedCause?._tag === 'string' ? { failureCauseTag: nestedCause._tag.slice(0, 80) } : {}),
    ...(typeof nestedCause?.operation === 'string'
      ? { failureCauseOperation: nestedCause.operation.slice(0, 80) }
      : {}),
    ...(failureCauseCategory === undefined ? {} : { failureCauseCategory }),
    failureFingerprint: sha256(fingerprintMaterial),
    failureMessage,
    failureOperation,
    failureTag,
  }
}

/** Retain the attempt's receipt timestamp and bounded diagnostics across the durable failure boundary. */
const executionAdvanceRunFailure = (
  cause: unknown,
  issuedAt: string,
  attemptStartedAtMs?: number,
): restate.TerminalError => {
  const failure = executionAdvanceFailureDiagnostic(cause)
  return new restate.TerminalError(failure.failureMessage, {
    errorCode: cause instanceof restate.TerminalError ? cause.code : 500,
    metadata: { [executionAdvanceFailureMetadataKey]: JSON.stringify({ ...failure, issuedAt, attemptStartedAtMs }) },
  })
}

interface RecoveryWaitingState {
  readonly sequence: number
  readonly invocationId: string
  readonly retryWindowHash: string
  readonly preempted: boolean
  readonly scheduledByInvocationId?: string
  readonly issuedAt?: string
  readonly recoveryWindow?: number
}

type ControllerObjectState = {
  readonly controller: ExecutionControllerState
  readonly deadlineTick: string
  readonly recoveryTick: string
  readonly recoveryWaiting: RecoveryWaitingState
}

const terminal = (message: string): restate.TerminalError =>
  new restate.TerminalError(message, {
    errorCode: 400,
  })

const decodeOrTerminal = <A>(decoded: Result.Result<A, unknown>, message: string): A => {
  if (Result.isFailure(decoded)) throw terminal(message)
  return decoded.success
}

const decisionOrTerminal = <A>(decision: Result.Result<A, { readonly message: string }>): A => {
  if (Result.isFailure(decision)) throw terminal(decision.failure.message)
  return decision.success
}

const verifyActivationBinding = (
  config: ExecutionControllerConfig,
  key: string,
  request: Pick<ExecutionControllerActivation, 'controllerKey' | 'planHash' | 'sourceRevision'>,
): void => {
  if (
    key !== config.controllerKey ||
    request.controllerKey !== config.controllerKey ||
    request.planHash !== config.planHash ||
    request.sourceRevision !== config.sourceRevision
  ) {
    throw terminal('execution controller request does not match this immutable deployment')
  }
}

const verifyDeploymentBinding = (
  config: ExecutionControllerConfig,
  key: string,
  request: ExecutionDeploymentActivation,
): void => {
  if (
    key !== config.controllerKey ||
    request.controllerKey !== config.controllerKey ||
    request.planHash !== config.planHash ||
    request.sourceRevision !== config.sourceRevision
  ) {
    throw terminal('execution controller deployment activation does not match this immutable deployment')
  }
}

const verifyDeactivationBinding = (
  config: ExecutionControllerConfig,
  key: string,
  request: ExecutionControllerDeactivation,
): void => {
  if (key !== request.controllerKey || key !== config.controllerKey) {
    throw terminal('execution controller deactivation does not match this immutable deployment')
  }
}

const verifyTickKey = (config: ExecutionControllerConfig, key: string): void => {
  if (key !== config.controllerKey)
    throw terminal('execution controller durable state does not match this immutable deployment')
}

const ownsControllerState = (config: ExecutionControllerConfig, state: ExecutionControllerState): boolean =>
  state.planHash === config.planHash && state.sourceRevision === config.sourceRevision

const activationTokenPattern = /^[A-Za-z0-9_-]{43,128}$/
const authorizationPrefix = 'Bearer '

const isCanonicalActivationToken = (token: string): boolean => {
  if (!activationTokenPattern.test(token)) return false
  const decoded = Buffer.from(token, 'base64url')
  return decoded.length >= 32 && decoded.length <= 96 && decoded.toString('base64url') === token
}

export const executionActivationAuthorizationHash = (token: string): Result.Result<string, string> =>
  isCanonicalActivationToken(token)
    ? Result.succeed(sha256(token))
    : Result.fail('execution controller deployment activation token must be 32-96 bytes of base64url entropy')

const authorizeDeployment = (expectedHash: string, authorization: string | undefined): void => {
  const token =
    authorization !== undefined && authorization.startsWith(authorizationPrefix)
      ? authorization.slice(authorizationPrefix.length)
      : undefined
  const actualHash = token !== undefined && isCanonicalActivationToken(token) ? sha256(token) : '0'.repeat(64)
  const expected = Buffer.from(expectedHash, 'hex')
  const actual = Buffer.from(actualHash, 'hex')
  if (expected.length !== 32 || actual.length !== 32 || !timingSafeEqual(expected, actual)) {
    throw new restate.TerminalError('execution controller deployment activation authorization failed', {
      errorCode: 403,
    })
  }
}

export const bindDeploymentActivation = (
  state: ExecutionControllerState | null,
  request: ExecutionDeploymentActivation,
  config: ExecutionControllerConfig,
): ExecutionControllerActivation => ({
  schemaVersion: 'bayn.execution-controller-activation.v1',
  controllerKey: request.controllerKey,
  epoch: state?.epoch ?? 1,
  firstSequence: state === null ? 0 : state.active ? state.initialSequence : state.nextSequence,
  planHash: config.planHash,
  sourceRevision: request.sourceRevision,
})

const readState = async (
  ctx: restate.ObjectContext<ControllerObjectState> | restate.ObjectSharedContext<ControllerObjectState>,
): Promise<ExecutionControllerState | null> => {
  const candidate = await ctx.get(stateKey)
  return candidate === null
    ? null
    : decodeOrTerminal(decodeExecutionControllerState(candidate), 'execution controller state failed validation')
}

const readDeadlineTickId = async (
  ctx: restate.ObjectContext<ControllerObjectState> | restate.ObjectSharedContext<ControllerObjectState>,
): Promise<string | undefined> => {
  const deadlineCandidate = await ctx.get(deadlineTickStateKey)
  return deadlineCandidate === null
    ? undefined
    : decodeOrTerminal(
        Schema.decodeUnknownResult(DeadlineTickInvocationSchema, strictParseOptions)(deadlineCandidate),
        'execution controller deadline invocation failed validation',
      )
}

const readTickRetrySnapshot = async (
  ctx: restate.ObjectContext<ControllerObjectState> | restate.ObjectSharedContext<ControllerObjectState>,
): Promise<ControllerTickRetrySnapshot> => {
  const [deadlineTickId, recoveryCandidate] = await Promise.all([
    readDeadlineTickId(ctx),
    ctx.get(recoveryTickStateKey),
  ])
  const recoveryTickHash =
    recoveryCandidate === null
      ? undefined
      : decodeOrTerminal(
          Schema.decodeUnknownResult(Sha256Schema, strictParseOptions)(recoveryCandidate),
          'execution controller recovery probe failed validation',
        )
  return reconstituteTickRetrySnapshot(deadlineTickId, recoveryTickHash)
}

const applyTickRetryTransition = (
  ctx: restate.ObjectContext<ControllerObjectState>,
  before: ControllerTickRetrySnapshot,
  after: ControllerTickRetrySnapshot,
): void => {
  const beforeDeadline = before.context.deadlineTickId
  const afterDeadline = after.context.deadlineTickId
  if (beforeDeadline !== undefined && beforeDeadline !== afterDeadline) {
    ctx.clear(deadlineTickStateKey)
    if (beforeDeadline !== ctx.request().id) {
      ctx.invocation(restate.InvocationIdParser.fromString(beforeDeadline)).cancel()
    }
  }
  if (afterDeadline !== undefined && afterDeadline !== beforeDeadline) {
    ctx.set(deadlineTickStateKey, afterDeadline)
  }
  const beforeRecovery = before.context.recoveryTickHash
  const afterRecovery = after.context.recoveryTickHash
  if (beforeRecovery !== undefined && afterRecovery === undefined) {
    ctx.clear(recoveryTickStateKey)
  } else if (afterRecovery !== undefined && afterRecovery !== beforeRecovery) {
    ctx.set(recoveryTickStateKey, afterRecovery)
  }
}

const clearRecoveryWaiting = async (ctx: restate.ObjectContext<ControllerObjectState>): Promise<void> => {
  const waiting = await ctx.get(recoveryWaitingStateKey)
  if (waiting !== null) {
    if (waiting.invocationId !== ctx.request().id) {
      ctx.invocation(restate.InvocationIdParser.fromString(waiting.invocationId)).cancel()
    }
    ctx.clear(recoveryWaitingStateKey)
  }
}

const cancelPendingRetry = (
  ctx: restate.ObjectContext<ControllerObjectState>,
  state: ExecutionControllerState | null,
): void => {
  const pendingRetry = state?.pendingRetry
  if (pendingRetry !== undefined && pendingRetry.invocationId !== ctx.request().id) {
    ctx.invocation(restate.InvocationIdParser.fromString(pendingRetry.invocationId)).cancel()
  }
}

const stripPendingRetry = (state: ExecutionControllerState): ExecutionControllerState => {
  if (state.pendingRetry === undefined) return state
  const { pendingRetry: _cleared, ...rest } = state
  return rest
}

const preservedPendingRetry = (
  state: ExecutionControllerState,
  tick: ExecutionControllerTick,
  nextAttempt: number,
  currentInvocationId: string,
): ExecutionControllerState['pendingRetry'] => {
  if (tick.sourceCatchUpRevision !== undefined) return undefined
  const pendingRetry = state.pendingRetry
  if (
    pendingRetry === undefined ||
    pendingRetry.sequence !== state.nextSequence ||
    pendingRetry.invocationId === currentInvocationId
  ) {
    return undefined
  }
  const sameLineage = pendingRetry.retryWindowHash === tick.retryWindowHash
  const ownedByExistingRetry = sameLineage
    ? pendingRetry.attempt >= nextAttempt
    : tick.retryWindowHash === undefined && pendingRetry.retryWindowHash !== undefined
  return ownedByExistingRetry ? pendingRetry : undefined
}

const transitionTickRetry = async (
  ctx: restate.ObjectContext<ControllerObjectState>,
  event: ControllerTickRetryEvent,
  currentState?: ExecutionControllerState | null,
): Promise<ControllerTickRetrySnapshot> => {
  const before = await readTickRetrySnapshot(ctx)
  const after = getNextSnapshot(controllerTickRetryMachine, before, event)
  applyTickRetryTransition(ctx, before, after)
  if (event.type === 'RETIRE_ALL') {
    await clearRecoveryWaiting(ctx)
    cancelPendingRetry(ctx, currentState ?? null)
  }
  return after
}

export const executionControllerTickIdempotencyKey = (epoch: number, sequence: number, attempt: number): string =>
  `bayn-execution-controller-${epoch}-${sequence}-${attempt}`

export const executionControllerRecoveryTickIdempotencyKey = (
  epoch: number,
  sequence: number,
  attempt: number,
  retryWindowHash: string,
): string => `bayn-execution-controller-${epoch}-${sequence}-recovery-${retryWindowHash}-${attempt}`

export const executionControllerSourceCatchUpTickIdempotencyKey = (
  epoch: number,
  sequence: number,
  attempt: number,
  sourceRevision: string,
): string => `bayn-execution-controller-${epoch}-${sequence}-source-${sourceRevision}-${attempt}`

const executionControllerScheduledTickIdempotencyKey = (
  epoch: number,
  sequence: number,
  attempt: number,
  sourceCatchUpRevision?: string,
  retryWindowHash?: string,
): string => {
  if (retryWindowHash !== undefined) {
    return executionControllerRecoveryTickIdempotencyKey(epoch, sequence, attempt, retryWindowHash)
  }
  if (sourceCatchUpRevision !== undefined) {
    return executionControllerSourceCatchUpTickIdempotencyKey(epoch, sequence, attempt, sourceCatchUpRevision)
  }
  return executionControllerTickIdempotencyKey(epoch, sequence, attempt)
}

const makeTickScheduler =
  (servicePrefix: string | undefined) =>
  (
    ctx: restate.ObjectContext<ControllerObjectState>,
    state: ExecutionControllerState,
    delay: number,
    attempt = 0,
    issuedAt?: string,
    sourceCatchUpRevision?: string,
    retryWindowHash?: string,
    recoveryWindow?: number,
  ): restate.InvocationHandle => {
    const idempotencyKey = executionControllerScheduledTickIdempotencyKey(
      state.epoch,
      state.nextSequence,
      attempt,
      sourceCatchUpRevision,
      retryWindowHash,
    )
    const tick: ExecutionControllerTick = {
      schemaVersion: 'bayn.execution-controller-tick.v1',
      epoch: state.epoch,
      sequence: state.nextSequence,
      attempt,
      ...(issuedAt === undefined ? {} : { issuedAt }),
      ...(recoveryWindow === undefined ? {} : { recoveryWindow }),
      ...(retryWindowHash === undefined ? {} : { retryWindowHash }),
      ...(sourceCatchUpRevision === undefined ? {} : { sourceCatchUpRevision }),
    }
    return ctx.genericSend({
      service: executionServiceName('controller', servicePrefix),
      method: 'tick',
      key: ctx.key,
      parameter: tick,
      inputSerde: executionTickSerde,
      delay,
      idempotencyKey,
    })
  }

export const executionControllerHandlerTimeouts = (
  operationTimeoutMs: number,
): { readonly inactivityTimeout: number; readonly abortTimeout: number } => ({
  inactivityTimeout: operationTimeoutMs * 3 + maximumConsistencyDelayMs + executionControllerFinalizationHeadroomMs * 2,
  abortTimeout: executionControllerFinalizationHeadroomMs,
})

// Rotation can wait behind an exclusive command already in progress. Allow its full inactivity bound plus one
// response-finalization margin, within the deployment hook's 15-minute deadline at the production 30s operation budget.
export const executionControllerDeploymentRotationBoundMs = (operationTimeoutMs: number): number =>
  executionControllerHandlerTimeouts(operationTimeoutMs).inactivityTimeout + executionControllerFinalizationHeadroomMs

export const executionControllerDeploymentHandlerTimeouts = (
  operationTimeoutMs: number,
): { readonly inactivityTimeout: number; readonly abortTimeout: number } => ({
  inactivityTimeout: executionControllerDeploymentRotationBoundMs(operationTimeoutMs),
  abortTimeout: executionControllerFinalizationHeadroomMs,
})

export const executionControllerDeploymentCompletionMaximumAttempts = (operationTimeoutMs: number): number =>
  Math.floor(
    (executionControllerHandlerTimeouts(operationTimeoutMs).inactivityTimeout -
      executionControllerFinalizationHeadroomMs) /
      executionControllerDeploymentCompletionPollIntervalMs,
  ) + 1

export const makeBaynExecutionController = (
  config: ExecutionControllerConfig & { readonly activationAuthorizationHash: string },
  runtime: NativeExecutionRuntime,
  hooks: readonly restate.HooksProvider[] = [],
  clock: Pick<Clock.Clock, 'currentTimeMillisUnsafe'> = Clock.Clock.defaultValue(),
) => {
  const scheduleTick = makeTickScheduler(config.servicePrefix)
  const bindConfiguredAccount = async (ctx: restate.ObjectContext<ControllerObjectState>): Promise<void> => {
    const account = runtime.brokerAccount
    if (account === undefined) return
    const previousKey = await ctx.run(
      'bind the configured broker account',
      () => account.bind(ctx.request().attemptCompletedSignal),
      { maxRetryAttempts: 0 },
    )
    if (previousKey === null) return
    const client = ctx.objectClient(controller, previousKey)
    const predecessor = await client.status(undefined)
    if (predecessor === null || !predecessor.active) return
    const retired = await client.deactivate({
      schemaVersion: 'bayn.execution-controller-deactivation.v1',
      controllerKey: previousKey,
      epoch: predecessor.epoch,
      planHash: predecessor.planHash,
      sourceRevision: predecessor.sourceRevision,
    })
    if (retired.active) throw terminal('previous account controller is still active')
  }

  const controller = restate.object({
    name: executionServiceName('controller', config.servicePrefix),
    handlers: {
      activate: restate.handlers.object.exclusive(
        { ingressPrivate: true, retryPolicy: executionControllerCommandRetryPolicy },
        async (ctx: restate.ObjectContext<ControllerObjectState>, candidate: unknown) => {
          const request = decodeOrTerminal(
            decodeExecutionControllerActivation(candidate),
            'execution controller activation failed validation',
          )
          verifyActivationBinding(config, ctx.key, request)
          const currentState = await readState(ctx)
          const decision = decisionOrTerminal(decideExecutionControllerActivation(currentState, request))
          await bindConfiguredAccount(ctx)
          await ctx.run(
            'project Bayn execution controller activation',
            () => runtime.projectState(ctx.key, decision.state, ctx.request().attemptCompletedSignal),
            executionControllerAdvanceRunOptions,
          )
          if (decision._tag === 'Activated') {
            await transitionTickRetry(ctx, { type: 'RETIRE_ALL' }, currentState)
            startInferenceWatch(ctx, config.servicePrefix, {
              controllerKey: ctx.key,
              epoch: decision.state.epoch,
              sourceRevision: config.sourceRevision,
            })
            ctx.set(stateKey, decision.state)
            scheduleTick(
              ctx,
              decision.state,
              executionControllerInitialTickDelayMs,
              0,
              undefined,
              undefined,
              undefined,
              undefined,
            )
            await writeRuntimeLog(ctx, runtime, 'info', 'Bayn execution controller activated', {
              controllerKey: ctx.key,
              epoch: decision.state.epoch,
              invocationId: ctx.request().id,
              planHash: decision.state.planHash,
              sourceRevision: decision.state.sourceRevision,
            })
          } else {
            // A new activation must wake a delayed controller even on the same revision. Bind the probe to this
            // invocation so a previous exhausted probe cannot deduplicate an explicit recovery attempt.
            const recoveryHash = sha256(ctx.request().id)
            await transitionTickRetry(ctx, { type: 'ARM_RECOVERY_PROBE', recoveryHash })
            scheduleTick(
              ctx,
              decision.state,
              executionControllerInitialTickDelayMs,
              0,
              undefined,
              config.sourceRevision,
              recoveryHash,
              undefined,
            )
            await writeRuntimeLog(
              ctx,
              runtime,
              'info',
              'Bayn execution controller scheduled an activation recovery pass',
              {
                controllerKey: ctx.key,
                epoch: decision.state.epoch,
                invocationId: ctx.request().id,
                sequence: decision.state.nextSequence,
                sourceRevision: config.sourceRevision,
              },
            )
          }
          return decision.state
        },
      ),

      rotate: restate.handlers.object.exclusive(
        { ingressPrivate: true, retryPolicy: executionControllerCommandRetryPolicy },
        async (ctx: restate.ObjectContext<ControllerObjectState>, candidate: unknown) => {
          const request = decodeOrTerminal(
            decodeExecutionControllerRotation(candidate),
            'execution controller rotation failed validation',
          )
          verifyDeploymentBinding(config, ctx.key, request.deployment)
          verifyDeactivationBinding(config, ctx.key, request.predecessor)
          const currentState = await readState(ctx)
          const decision = decisionOrTerminal(decideExecutionControllerRotation(currentState, request))
          await bindConfiguredAccount(ctx)
          await ctx.run(
            'project Bayn execution controller rotation',
            () => runtime.projectState(ctx.key, decision.state, ctx.request().attemptCompletedSignal),
            executionControllerAdvanceRunOptions,
          )
          if (decision._tag === 'Activated') {
            await transitionTickRetry(ctx, { type: 'RETIRE_ALL' }, currentState)
            startInferenceWatch(ctx, config.servicePrefix, {
              controllerKey: ctx.key,
              epoch: decision.state.epoch,
              sourceRevision: config.sourceRevision,
            })
            ctx.set(stateKey, decision.state)
          }
          const recoveryHash = decision._tag === 'Replayed' ? sha256(ctx.request().id) : undefined
          if (recoveryHash !== undefined) {
            await transitionTickRetry(ctx, { type: 'ARM_RECOVERY_PROBE', recoveryHash })
          }
          scheduleTick(
            ctx,
            decision.state,
            executionControllerInitialTickDelayMs,
            0,
            undefined,
            decision._tag === 'Replayed' ? config.sourceRevision : undefined,
            recoveryHash,
            undefined,
          )
          await writeRuntimeLog(ctx, runtime, 'info', 'Bayn execution controller rotated', {
            controllerKey: ctx.key,
            epoch: decision.state.epoch,
            invocationId: ctx.request().id,
            planHash: decision.state.planHash,
            sourceRevision: decision.state.sourceRevision,
          })
          return decision.state
        },
      ),

      tick: restate.handlers.object.exclusive(
        {
          ingressPrivate: true,
          idempotencyRetention: { days: 1 },
          journalRetention: 0,
          retryPolicy: executionControllerTickRetryPolicy,
        },
        async (ctx: restate.ObjectContext<ControllerObjectState>, candidate: unknown): Promise<void> => {
          const tick = decodeOrTerminal(
            decodeExecutionControllerTick(candidate),
            'execution controller tick failed validation',
          )
          const state = await readState(ctx)
          verifyTickKey(config, ctx.key)
          if (tick.sourceCatchUpRevision !== undefined && tick.sourceCatchUpRevision !== config.sourceRevision) {
            await transitionTickRetry(ctx, {
              type: 'TICK_DROPPED',
              reason: 'ForeignSourceCatchUp',
              ...(tick.retryWindowHash === undefined ? {} : { retryWindowHash: tick.retryWindowHash }),
            })
            await writeRuntimeLog(
              ctx,
              runtime,
              'warning',
              'Bayn execution controller quiesced a foreign source catch-up',
              {
                controllerKey: ctx.key,
                epoch: tick.epoch,
                invocationId: ctx.request().id,
                sequence: tick.sequence,
                sourceRevision: config.sourceRevision,
              },
            )
            return
          }
          if (state !== null && !ownsControllerState(config, state)) {
            await transitionTickRetry(ctx, {
              type: 'TICK_DROPPED',
              reason: 'ForeignBinding',
              ...(tick.retryWindowHash === undefined ? {} : { retryWindowHash: tick.retryWindowHash }),
            })
            await writeRuntimeLog(
              ctx,
              runtime,
              'info',
              'Bayn execution controller quiesced a foreign binding pending activation',
              {
                controllerKey: ctx.key,
                epoch: tick.epoch,
                invocationId: ctx.request().id,
                sequence: tick.sequence,
                sourceRevision: config.sourceRevision,
              },
            )
            return
          }
          const decision = decisionOrTerminal(
            decideExecutionControllerTick(state, tick, ctx.key, config.sourceRevision),
          )
          if (decision._tag === 'Ignored') {
            await transitionTickRetry(ctx, {
              type: 'TICK_DROPPED',
              reason: decision.reason,
              ...(tick.retryWindowHash === undefined ? {} : { retryWindowHash: tick.retryWindowHash }),
            })
            return
          }
          if (state !== null && tick.retryWindowHash !== undefined && tick.sourceCatchUpRevision === undefined) {
            const recoveryWaiting = await ctx.get(recoveryWaitingStateKey)
            if (recoveryWaiting !== null && recoveryWaiting.sequence === state.nextSequence) {
              if (tick.retryWindowHash !== recoveryWaiting.retryWindowHash) {
                if (recoveryWaiting.scheduledByInvocationId !== ctx.request().id) {
                  return
                }
              } else if (!recoveryWaiting.preempted) {
                ctx.set(recoveryWaitingStateKey, { ...recoveryWaiting, preempted: true })
              }
            }
          }

          let stepResult: ExecutionAdvanceStepResult
          try {
            stepResult = await ctx.run(
              'advance Bayn execution once',
              async () => {
                // issuedAt belongs to the whole retry chain. Keep this attempt's start in its failure
                // journal so replays can distinguish a crossed deadline without another clock call.
                const attemptStartedAtMs = state?.nextDueAt === undefined ? undefined : clock.currentTimeMillisUnsafe()
                const issuedAt =
                  tick.issuedAt ?? new Date(attemptStartedAtMs ?? clock.currentTimeMillisUnsafe()).toISOString()
                try {
                  const release = state?.lastProtectionRelease
                  const protectionRelease =
                    release !== undefined && tick.sequence >= release.sequence
                      ? { proofId: release.proofId, cycleId: release.cycleId, checkedAt: release.checkedAt }
                      : undefined
                  const rawStep = await runtime.advance(
                    {
                      ...decision.command,
                      issuedAt,
                      ...(protectionRelease === undefined ? {} : { protectionRelease }),
                    },
                    ctx.request().attemptCompletedSignal,
                  )
                  const decodedStep = decodeExecutionAdvanceStepResult(rawStep)
                  return Result.isSuccess(decodedStep) ? slimExecutionAdvanceStepResult(decodedStep.success) : rawStep
                } catch (cause) {
                  throw executionAdvanceRunFailure(cause, issuedAt, attemptStartedAtMs)
                }
              },
              executionControllerAdvanceRunOptions,
            )
          } catch (cause: unknown) {
            const attempt = tick.attempt ?? 0
            const failure = executionAdvanceFailureDiagnostic(cause)
            const issuedAt = tick.issuedAt ?? failure.issuedAt

            if (
              state !== null &&
              failure.failureCauseCategory === 'pre-activation-reconciliation-failed' &&
              state.lastBrokerSnapshotHash !== undefined
            ) {
              ctx.genericSend({
                service: executionServiceName('observations', config.servicePrefix),
                method: 'freshness',
                key: ctx.key,
                parameter: {
                  sourceRevision: config.sourceRevision,
                  rejectedSnapshotHash: state.lastBrokerSnapshotHash,
                },
                inputSerde: brokerObservationJsonSerde,
                idempotencyKey: `broker-rejected:${config.sourceRevision}:${state.lastBrokerSnapshotHash}:${tick.epoch}:${tick.sequence}:${attempt}${tick.retryWindowHash === undefined ? '' : `:${tick.retryWindowHash}`}`,
              })
            }

            const replacementFirstPass =
              state !== null && state.lastCompletion === undefined && state.nextSequence === state.initialSequence
            const maximumAttempts = executionControllerAdvanceMaximumAttempts(replacementFirstPass)
            if (attempt + 1 < maximumAttempts && state !== null) {
              const nextAttempt = attempt + 1
              const existingRetry = preservedPendingRetry(state, tick, nextAttempt, ctx.request().id)
              if (existingRetry !== undefined) {
                await writeRuntimeLog(ctx, runtime, 'warning', 'Bayn execution controller advance will retry', {
                  controllerKey: ctx.key,
                  epoch: state.epoch,
                  ...failure,
                  invocationId: ctx.request().id,
                  nextAttempt: existingRetry.attempt,
                  preservedPendingRetry: true,
                  ...(existingRetry.recoveryWindow === undefined
                    ? {}
                    : { recoveryWindow: existingRetry.recoveryWindow }),
                  sequence: state.nextSequence,
                  sourceRevision: state.sourceRevision,
                })
                return
              }
              const deadlineTickId =
                tick.sourceCatchUpRevision === undefined && state.nextDueAt !== undefined
                  ? await readDeadlineTickId(ctx)
                  : undefined
              const fastRetryDecision = getNextSnapshot(
                controllerTickRetryMachine,
                reconstituteTickRetrySnapshot(deadlineTickId, undefined),
                {
                  type: 'TICK_FAILED',
                  attempt,
                  maximumAttempts,
                  isSourceCatchUp: tick.sourceCatchUpRevision !== undefined,
                  ...(tick.retryWindowHash === undefined ? {} : { retryWindowHash: tick.retryWindowHash }),
                },
              )
              if (fastRetryDecision.context.action === 'RetryAttempt') {
                const defaultRetryDelayMs = Math.min(1_000 * 2 ** attempt, 30_000)
                // Preserve an earlier pending domain deadline when no separate deadline timer remains armed
                // (for example, while retrying inside a recovery or preempted-recovery window).
                const retryDelayMs =
                  tick.sourceCatchUpRevision === undefined && fastRetryDecision.context.deadlineTickId === undefined
                    ? executionControllerBoundedRetryDelayMs(
                        defaultRetryDelayMs,
                        state.nextDueAt,
                        clock.currentTimeMillisUnsafe(),
                        failure.attemptStartedAtMs,
                      )
                    : defaultRetryDelayMs
                if (tick.sourceCatchUpRevision === undefined) {
                  cancelPendingRetry(ctx, state)
                }
                const retryHandle = scheduleTick(
                  ctx,
                  state,
                  retryDelayMs,
                  nextAttempt,
                  issuedAt,
                  tick.sourceCatchUpRevision,
                  tick.retryWindowHash,
                  tick.recoveryWindow,
                )
                if (tick.sourceCatchUpRevision === undefined) {
                  const retryInvocationId = await retryHandle.invocationId
                  ctx.set(stateKey, {
                    ...state,
                    pendingRetry: {
                      sequence: state.nextSequence,
                      invocationId: retryInvocationId,
                      attempt: nextAttempt,
                      ...(issuedAt === undefined ? {} : { issuedAt }),
                      ...(tick.retryWindowHash === undefined ? {} : { retryWindowHash: tick.retryWindowHash }),
                      ...(tick.recoveryWindow === undefined ? {} : { recoveryWindow: tick.recoveryWindow }),
                    },
                  })
                }
                await writeRuntimeLog(ctx, runtime, 'warning', 'Bayn execution controller advance will retry', {
                  controllerKey: ctx.key,
                  epoch: state.epoch,
                  ...failure,
                  invocationId: ctx.request().id,
                  nextAttempt,
                  ...(tick.recoveryWindow === undefined ? {} : { recoveryWindow: tick.recoveryWindow }),
                  sequence: state.nextSequence,
                  sourceRevision: state.sourceRevision,
                })
                return
              }
            }
            const retryDecision = await transitionTickRetry(ctx, {
              type: 'TICK_FAILED',
              attempt,
              maximumAttempts,
              isSourceCatchUp: tick.sourceCatchUpRevision !== undefined,
              ...(tick.retryWindowHash === undefined ? {} : { retryWindowHash: tick.retryWindowHash }),
            })
            await writeRuntimeLog(ctx, runtime, 'error', 'Bayn execution controller advance exhausted retries', {
              controllerKey: ctx.key,
              epoch: tick.epoch,
              ...failure,
              invocationId: ctx.request().id,
              ...(tick.recoveryWindow === undefined ? {} : { recoveryWindow: tick.recoveryWindow }),
              sequence: tick.sequence,
              sourceRevision: config.sourceRevision,
            })
            // A source catch-up is a rollout probe queued alongside the established revision's normal tick. Complete
            // the failed probe without changing state so the established revision remains free to advance.
            if (retryDecision.context.action === 'DropExhaustedProbe') {
              return
            }
            if (state === null) throw terminal('execution controller state disappeared during retry recovery')
            if (state.pendingRetry !== undefined) {
              cancelPendingRetry(ctx, state)
              ctx.set(stateKey, stripPendingRetry(state))
            }
            const currentRecoveryWindow = tick.retryWindowHash === undefined ? 0 : (tick.recoveryWindow ?? 1)
            // Bound each delivery's retries, not the lifetime of recovery. Saturating this diagnostic counter
            // preserves the wire contract while the invocation-bound hash gives each later window a durable key.
            const nextRecoveryWindow = nextExecutionControllerRecoveryWindow(currentRecoveryWindow)
            const retryWindowHash = sha256(`${ctx.request().id}:${nextRecoveryWindow}`)
            const existingRecoveryWaiting = await ctx.get(recoveryWaitingStateKey)
            if (existingRecoveryWaiting !== null && existingRecoveryWaiting.retryWindowHash !== retryWindowHash) {
              if (existingRecoveryWaiting.invocationId !== ctx.request().id) {
                ctx.invocation(restate.InvocationIdParser.fromString(existingRecoveryWaiting.invocationId)).cancel()
              }
              ctx.clear(recoveryWaitingStateKey)
            }
            // Sample transport time after the last awaited read, as for successful successors.
            const recoveryDelayMs = executionControllerBoundedRetryDelayMs(
              executionControllerRecoveryTickDelayMs,
              state.nextDueAt,
              clock.currentTimeMillisUnsafe(),
              failure.attemptStartedAtMs,
            )
            const recoveryHandle = scheduleTick(
              ctx,
              state,
              recoveryDelayMs,
              0,
              issuedAt,
              undefined,
              retryWindowHash,
              nextRecoveryWindow,
            )
            const recoveryInvocationId = await recoveryHandle.invocationId
            ctx.set(recoveryWaitingStateKey, {
              sequence: state.nextSequence,
              invocationId: recoveryInvocationId,
              retryWindowHash,
              preempted: false,
              scheduledByInvocationId: ctx.request().id,
              ...(issuedAt === undefined ? {} : { issuedAt }),
              recoveryWindow: nextRecoveryWindow,
            })
            await writeRuntimeLog(ctx, runtime, 'warning', 'Bayn execution controller scheduled a recovery window', {
              controllerKey: ctx.key,
              epoch: state.epoch,
              invocationId: ctx.request().id,
              recoveryDelayMs,
              recoveryWindow: nextRecoveryWindow,
              retryWindowHash,
              sequence: state.nextSequence,
              sourceRevision: state.sourceRevision,
            })
            return
          }
          const result = decodeOrTerminal(
            decodeExecutionAdvanceStepResult(stepResult),
            'execution controller advance result failed validation',
          )
          if (state === null) throw terminal('execution controller state disappeared during an accepted tick')
          const completed = decisionOrTerminal(
            completeExecutionControllerTick(state, tick, result, config.sourceRevision),
          )
          // Only a successful pass replaces the original deadline owner. Failed catch-up probes intentionally
          // leave its established delivery/recovery lineage intact; a normally firing timer never cancels itself.
          const retryBeforeCompletion = await readTickRetrySnapshot(ctx)
          const retired = getNextSnapshot(controllerTickRetryMachine, retryBeforeCompletion, {
            type: 'TICK_COMPLETED',
          })
          applyTickRetryTransition(ctx, retryBeforeCompletion, retired)
          cancelPendingRetry(ctx, state)
          if (tick.retryWindowHash !== undefined || state.pendingRetry?.retryWindowHash !== undefined) {
            await clearRecoveryWaiting(ctx)
          }
          const observationSummary = executionAdvanceStepObservationSummary(result)
          const retainProtectionRelease =
            observationSummary?.result === 'SUCCESS' &&
            observationSummary.recoveryAction === 'WAITING' &&
            observationSummary.waitReason === 'CLOSE_QUOTE_PENDING'
          const nextState =
            !retainProtectionRelease && completed.lastProtectionRelease !== undefined
              ? (() => {
                  const { lastProtectionRelease: _cleared, ...rest } = completed
                  return rest
                })()
              : completed
          ctx.set(stateKey, nextState)

          if (result.exitAdviceDispatches !== undefined) {
            for (const dispatch of result.exitAdviceDispatches) {
              dispatchExitAdviceInference(ctx, config.servicePrefix, {
                controllerKey: ctx.key,
                epoch: completed.epoch,
                sequence: tick.sequence,
                sourceRevision: config.sourceRevision,
                dispatch,
              })
            }
          }

          if (
            observationSummary?.result === 'SUCCESS' &&
            (observationSummary.waitReason === 'POST_MUTATION_RECONCILIATION' ||
              observationSummary.waitReason === 'PROTECTION_EXIT_COMMITTED')
          ) {
            const completedAtMs = Date.parse(result.completedAt)
            const nextDueAtMs = completed.nextDueAt === undefined ? undefined : Date.parse(completed.nextDueAt)
            const consistencyNotBeforeMs =
              nextDueAtMs !== undefined && Number.isSafeInteger(nextDueAtMs)
                ? Number.isSafeInteger(completedAtMs)
                  ? Math.min(nextDueAtMs, completedAtMs + mutationConsistencyDelayMs)
                  : nextDueAtMs
                : undefined
            ctx.genericSend({
              service: executionServiceName('observations', config.servicePrefix),
              method: 'refresh',
              key: ctx.key,
              parameter: {
                sourceRevision: config.sourceRevision,
                ...(observationSummary.protectionReleaseCycleId === undefined
                  ? {}
                  : { cycleId: observationSummary.protectionReleaseCycleId }),
                ...(observationSummary.waitReason === 'PROTECTION_EXIT_COMMITTED'
                  ? { forceRefresh: true as const }
                  : completed.lastBrokerSnapshotHash === undefined
                    ? {}
                    : { supersededSnapshotHash: completed.lastBrokerSnapshotHash }),
                ...(consistencyNotBeforeMs === undefined ? {} : { consistencyNotBeforeMs }),
              },
              inputSerde: brokerObservationJsonSerde,
              idempotencyKey: `bayn-post-mutation-refresh-${completed.epoch}-${tick.sequence}`,
            })
          }

          const rejectedObservation =
            (result.outcome._tag === ExecutionControllerOutcome.Blocked &&
              observationSummary?.result === 'FAILURE' &&
              observationSummary.brokerObservationFailure === 'NO_ADMISSIBLE_CUT') ||
            (observationSummary?.result === 'SUCCESS' &&
              (observationSummary.waitReason === 'PROTECTION_PUBLICATION_PENDING' ||
                observationSummary.waitReason === 'PROTECTION_CANCEL_PENDING' ||
                (observationSummary.waitReason === 'BROKER_OBSERVATION_PENDING' &&
                  result.outcome._tag === ExecutionControllerOutcome.Waiting &&
                  result.outcome.nextDelayMs <= mutationConsistencyDelayMs)))
          if (rejectedObservation && completed.lastBrokerSnapshotHash !== undefined)
            ctx.genericSend({
              service: executionServiceName('observations', config.servicePrefix),
              method: 'freshness',
              key: ctx.key,
              parameter: {
                sourceRevision: config.sourceRevision,
                rejectedSnapshotHash: completed.lastBrokerSnapshotHash,
              },
              inputSerde: brokerObservationJsonSerde,
              idempotencyKey: `broker-rejected:${config.sourceRevision}:${completed.lastBrokerSnapshotHash}:${completed.epoch}:${tick.sequence}`,
            })

          // Transport timing must use a live clock: a journaled sample can precede a crash before the send is recorded.
          // SDK 1.16.5 converts delay to live invoke_time; core 7.0.2 excludes that field from send replay equality.
          // The persisted successor and its idempotency key are unchanged; this clock never authorizes execution.
          // Only a domain deadline schedules a successor. Projection and journaling consume its remaining time;
          // an idle successful pass waits for a source, broker or inference event.
          const scheduleAt = clock.currentTimeMillisUnsafe()
          const completionDelay =
            completed.nextDueAt === undefined ? undefined : Math.max(1, Date.parse(completed.nextDueAt) - scheduleAt)
          if (completionDelay !== undefined) {
            const successor = scheduleTick(
              ctx,
              completed,
              completionDelay,
              0,
              undefined,
              undefined,
              undefined,
              undefined,
            )
            const nextDeadlineTickId = await successor.invocationId
            const armed = getNextSnapshot(controllerTickRetryMachine, retired, {
              type: 'TICK_COMPLETED',
              nextDeadlineTickId,
            })
            applyTickRetryTransition(ctx, retired, armed)
          }
          await writeRuntimeLog(ctx, runtime, 'info', 'Bayn execution controller tick completed', {
            completionToScheduleMs: scheduleAt - Date.parse(result.completedAt),
            controllerKey: ctx.key,
            epoch: completed.epoch,
            invocationId: ctx.request().id,
            nextSequence: completed.nextSequence,
            outcome: result.outcome._tag,
            receiptHash: result.outcome.receiptHash,
            requestedNextDelayMs: result.outcome.nextDelayMs,
            ...(completionDelay === undefined ? {} : { scheduledNextDelayMs: completionDelay }),
            sourceRevision: completed.sourceRevision,
          })
        },
      ),

      wake: restate.handlers.object.exclusive(
        {
          ingressPrivate: true,
          idempotencyRetention: executionControllerActivationRetentionMs,
          journalRetention: 0,
          retryPolicy: executionControllerCommandRetryPolicy,
        },
        async (ctx: restate.ObjectContext<ControllerObjectState>, candidate: unknown): Promise<void> => {
          const event = decodeOrTerminal(decodeExecutionWakeup(candidate), 'execution wakeup failed validation')
          verifyTickKey(config, ctx.key)
          const state = await readState(ctx)
          if (state === null || !state.active || !ownsControllerState(config, state)) return
          if (event.sourceRevision !== config.sourceRevision) return
          let nextState = state
          if (event._tag === 'InferenceCompleted' && event.epoch !== state.epoch) {
            await writeRuntimeLog(ctx, runtime, 'info', 'Bayn ignored a stale inference completion', {
              controllerKey: ctx.key,
              completionEpoch: event.epoch,
              currentEpoch: state.epoch,
              jobId: event.jobId,
            })
            return
          }
          if (event._tag === 'ExitAdviceCompleted') {
            if (event.eventId !== exitAdviceCompletedEventId(event.requestId, event.action, event.completedAt))
              throw terminal('exit advice completion identity differs')
            if (event.epoch !== state.epoch || event.sequence >= state.nextSequence) {
              await writeRuntimeLog(ctx, runtime, 'info', 'Bayn ignored a stale exit advice completion', {
                controllerKey: ctx.key,
                completionEpoch: event.epoch,
                completionSequence: event.sequence,
                currentEpoch: state.epoch,
                currentSequence: state.nextSequence,
                requestId: event.requestId,
                symbol: event.symbol,
              })
              return
            }
          }
          if (event._tag === 'MarketChanged') {
            if (event.eventId !== marketChangedEventId(event.producerId, event.sequence))
              throw terminal('market change identity differs')
            const frontier = state.marketFrontier
            if (frontier?.producerId === event.producerId && event.sequence <= frontier.sequence) return
            nextState = {
              ...state,
              marketFrontier: {
                producerId: event.producerId,
                sequence: event.sequence,
              },
            }
          }
          if (event._tag === 'BrokerObservation') {
            if (event.snapshotHash === state.lastBrokerSnapshotHash) return
            const { lastProtectionRelease: _cleared, ...rest } = state
            nextState = { ...rest, lastBrokerSnapshotHash: event.snapshotHash }
          }
          if (event._tag === 'ProtectionRelease') {
            if (event.eventId !== event.proofId) throw terminal('protection release identity differs')
            const previous = state.lastProtectionRelease
            if (previous !== undefined && (previous.proofId === event.proofId || previous.checkedAt >= event.checkedAt))
              return
            nextState = {
              ...state,
              lastProtectionRelease: {
                proofId: event.proofId,
                cycleId: event.cycleId,
                checkedAt: event.checkedAt,
                sequence: state.nextSequence,
              },
            }
          }
          if (nextState.pendingRetry !== undefined && nextState.pendingRetry.sequence < state.nextSequence) {
            cancelPendingRetry(ctx, nextState)
            nextState = stripPendingRetry(nextState)
          }
          const recoveryWaiting = await ctx.get(recoveryWaitingStateKey)
          if (recoveryWaiting !== null && recoveryWaiting.sequence < state.nextSequence) {
            ctx.invocation(restate.InvocationIdParser.fromString(recoveryWaiting.invocationId)).cancel()
            ctx.clear(recoveryWaitingStateKey)
          } else if (recoveryWaiting !== null && recoveryWaiting.sequence === state.nextSequence) {
            if (event._tag === 'MarketChanged' && event.reason === MarketChangeReason.Data) {
              if (nextState !== state) ctx.set(stateKey, nextState)
              return
            }
            if (!recoveryWaiting.preempted) {
              ctx.invocation(restate.InvocationIdParser.fromString(recoveryWaiting.invocationId)).cancel()
              if (nextState.pendingRetry?.sequence === state.nextSequence) {
                if (nextState.pendingRetry.invocationId !== recoveryWaiting.invocationId) {
                  cancelPendingRetry(ctx, nextState)
                }
                nextState = stripPendingRetry(nextState)
              }
              if (nextState !== state) ctx.set(stateKey, nextState)
              const preemptHash =
                event._tag === 'BrokerObservation'
                  ? sha256(`broker-recovery:${event.snapshotHash}`)
                  : sha256(`wake-recovery:${event._tag}:${event.eventId}`)
              const recoveryWindow = recoveryWaiting.recoveryWindow ?? 1
              const preemptHandle = scheduleTick(
                ctx,
                nextState,
                0,
                0,
                recoveryWaiting.issuedAt,
                undefined,
                preemptHash,
                recoveryWindow,
              )
              const preemptInvocationId = await preemptHandle.invocationId
              ctx.set(recoveryWaitingStateKey, {
                sequence: state.nextSequence,
                invocationId: preemptInvocationId,
                retryWindowHash: preemptHash,
                preempted: true,
                ...(recoveryWaiting.issuedAt === undefined ? {} : { issuedAt: recoveryWaiting.issuedAt }),
                recoveryWindow,
              })
              if (event._tag === 'MarketChanged')
                await writeRuntimeLog(ctx, runtime, 'info', 'Bayn scheduled the owner from a market change', {
                  controllerKey: ctx.key,
                  eventId: event.eventId,
                  producerId: event.producerId,
                  hintSequence: event.sequence,
                  reason: event.reason,
                  epoch: state.epoch,
                  nextSequence: state.nextSequence,
                })
              return
            }
            const canPreemptRecoveryRetry =
              event._tag === 'ProtectionRelease' &&
              nextState.pendingRetry !== undefined &&
              nextState.pendingRetry.sequence === state.nextSequence
            if (!canPreemptRecoveryRetry) {
              if (nextState !== state) ctx.set(stateKey, nextState)
              return
            }
          }
          const activeRetry = nextState.pendingRetry
          if (activeRetry !== undefined && activeRetry.sequence === state.nextSequence) {
            if (event._tag !== 'ProtectionRelease') {
              if (nextState !== state) ctx.set(stateKey, nextState)
              return
            }
            cancelPendingRetry(ctx, nextState)
            const withoutRetry = stripPendingRetry(nextState)
            ctx.set(stateKey, {
              ...withoutRetry,
              wakeScheduledSequence: state.nextSequence,
              wakeAcceptedAt: new Date(await ctx.date.now()).toISOString(),
            })
            ctx.genericSend({
              service: executionServiceName('controller', config.servicePrefix),
              method: 'tick',
              key: ctx.key,
              parameter: {
                schemaVersion: 'bayn.execution-controller-tick.v1',
                epoch: state.epoch,
                sequence: state.nextSequence,
                attempt: activeRetry.attempt,
                ...(activeRetry.issuedAt === undefined ? {} : { issuedAt: activeRetry.issuedAt }),
                ...(activeRetry.retryWindowHash === undefined ? {} : { retryWindowHash: activeRetry.retryWindowHash }),
                ...(activeRetry.recoveryWindow === undefined ? {} : { recoveryWindow: activeRetry.recoveryWindow }),
              },
              inputSerde: executionTickSerde,
              delay: 0,
              idempotencyKey: `bayn-execution-protection-wake-${state.epoch}-${state.nextSequence}-${event.proofId}`,
            })
            return
          }
          // A closed owner has no quote-dependent work. Canonical broker snapshots and source events still recheck
          // its authority and calendar; source recovery and inference completion remain immediate.
          let scheduling = inspectWakeHint(
            state,
            event._tag === 'MarketChanged' && event.reason === MarketChangeReason.Data,
          )
          let eligibilityCheckedAt: number | undefined
          if (scheduling.matches('CheckEligibility')) {
            eligibilityCheckedAt = await ctx.date.now()
            // The durable frontier already retains these hints; quote bursts need no per-hint log delivery.
            scheduling = checkWakeEligibility(scheduling, state, eligibilityCheckedAt)
          }
          if (!scheduling.matches('Schedule')) {
            if (nextState !== state) ctx.set(stateKey, nextState)
            return
          }
          // The event only accelerates the serialized owner. Every account, quote, authority and deadline check
          // remains inside the native financial pass; a market or broker hint never grants mutation authority.
          ctx.set(stateKey, {
            ...nextState,
            wakeScheduledSequence: state.nextSequence,
            wakeAcceptedAt: new Date(eligibilityCheckedAt ?? (await ctx.date.now())).toISOString(),
          })
          ctx.genericSend({
            service: executionServiceName('controller', config.servicePrefix),
            method: 'tick',
            key: ctx.key,
            parameter: {
              schemaVersion: 'bayn.execution-controller-tick.v1',
              epoch: state.epoch,
              sequence: state.nextSequence,
            },
            inputSerde: executionTickSerde,
            idempotencyKey: `bayn-execution-wake-${state.epoch}-${state.nextSequence}`,
          })
          if (event._tag === 'MarketChanged')
            await writeRuntimeLog(ctx, runtime, 'info', 'Bayn scheduled the owner from a market change', {
              controllerKey: ctx.key,
              eventId: event.eventId,
              producerId: event.producerId,
              hintSequence: event.sequence,
              reason: event.reason,
              epoch: state.epoch,
              nextSequence: state.nextSequence,
            })
        },
      ),

      marketChanged: restate.handlers.object.shared(
        {
          ingressPrivate: false,
          idempotencyRetention: 0,
          journalRetention: 0,
          retryPolicy: executionControllerCommandRetryPolicy,
        },
        async (
          ctx: restate.ObjectSharedContext<ControllerObjectState>,
          candidate: unknown,
        ): Promise<MarketChangedAck> => {
          const event = decodeOrTerminal(
            Schema.decodeUnknownResult(MarketChangedSchema, strictParseOptions)(candidate),
            'market change notification failed validation',
          )
          verifyTickKey(config, ctx.key)
          authorizeDeployment(config.activationAuthorizationHash, ctx.request().headers.get('authorization'))
          if (event.eventId !== marketChangedEventId(event.producerId, event.sequence))
            throw terminal('market change identity differs')
          if (event.sourceRevision !== config.sourceRevision) {
            await writeDurableRuntimeLog(
              ctx,
              runtime,
              'log market change awaiting source registration',
              'warning',
              'Bayn market change awaits source registration',
              {
                eventId: event.eventId,
                producerId: event.producerId,
                hintSequence: event.sequence,
                expectedSourceRevision: event.sourceRevision,
                registeredSourceRevision: config.sourceRevision,
              },
            )
            throw new restate.TerminalError(
              `market change source is not registered: expected ${event.sourceRevision}, served ${config.sourceRevision}`,
              { errorCode: 412 },
            )
          }
          if (event.reason === MarketChangeReason.Data) {
            const [state, retryState] = await Promise.all([readState(ctx), readTickRetrySnapshot(ctx)])
            const hasRecoveryProbe =
              retryState.matches('RecoveryProbeArmed') || retryState.matches('DeadlineAndRecoveryProbeArmed')
            if (!hasRecoveryProbe && state !== null && state.active && ownsControllerState(config, state)) {
              const nowMs = sharedMarketDataWakeNeedsClock(state) ? await ctx.date.now() : 0
              const disposition = decideSharedMarketDataWake(state, nowMs)
              if (disposition._tag === 'Suppressed') return { wake: 'suppressed' }
              if (disposition._tag === 'Deferred')
                return { wake: 'deferred', marketEligibleAt: disposition.marketEligibleAt }
            }
          }
          // Backpressure the publisher until this small wake completes; the separate financial tick is not awaited.
          await ctx.genericCall({
            service: executionServiceName('controller', config.servicePrefix),
            method: 'wake',
            key: ctx.key,
            parameter: event,
            inputSerde: brokerObservationJsonSerde,
            outputSerde: brokerObservationJsonSerde,
            idempotencyKey: `bayn-market-change-${event.eventId}`,
          })
          await writeDurableRuntimeLog(
            ctx,
            runtime,
            'log completed market wake',
            'info',
            'Bayn completed a market wake',
            {
              controllerKey: ctx.key,
              eventId: event.eventId,
              producerId: event.producerId,
              hintSequence: event.sequence,
              reason: event.reason,
            },
          )
          return { wake: 'forwarded' }
        },
      ),

      deactivate: restate.handlers.object.exclusive(
        { ingressPrivate: true, retryPolicy: executionControllerCommandRetryPolicy },
        async (ctx: restate.ObjectContext<ControllerObjectState>, candidate: unknown) => {
          const request = decodeOrTerminal(
            decodeExecutionControllerDeactivation(candidate),
            'execution controller deactivation failed validation',
          )
          if (ctx.key === config.controllerKey) {
            verifyDeactivationBinding(config, ctx.key, request)
          } else {
            const account = runtime.brokerAccount
            if (request.controllerKey !== ctx.key || account === undefined) {
              throw terminal('execution controller deactivation does not match this immutable deployment')
            }
            const previousKey = await ctx.run('read the previous configured controller', () =>
              account.previousController(ctx.request().attemptCompletedSignal),
            )
            if (previousKey !== ctx.key) {
              throw terminal('execution controller deactivation does not match the previous configured account')
            }
          }
          const currentState = await readState(ctx)
          const decision = decisionOrTerminal(decideExecutionControllerDeactivation(currentState, request))
          await ctx.run(
            'project Bayn execution controller deactivation',
            () => runtime.projectState(ctx.key, decision.state, ctx.request().attemptCompletedSignal),
            executionControllerAdvanceRunOptions,
          )
          if (decision._tag === 'Deactivated') {
            await transitionTickRetry(ctx, { type: 'RETIRE_ALL' }, currentState)
            ctx.set(stateKey, decision.state)
            await writeRuntimeLog(ctx, runtime, 'info', 'Bayn execution controller deactivated', {
              controllerKey: ctx.key,
              epoch: decision.state.epoch,
              invocationId: ctx.request().id,
              planHash: decision.state.planHash,
              sourceRevision: decision.state.sourceRevision,
            })
          }
          return decision.state
        },
      ),

      prepareActivation: restate.handlers.object.shared(
        { ingressPrivate: true, retryPolicy: executionControllerCommandRetryPolicy },
        async (ctx: restate.ObjectSharedContext<ControllerObjectState>, candidate: unknown) => {
          const request = decodeOrTerminal(
            decodeExecutionDeploymentActivation(candidate),
            'execution controller deployment activation failed validation',
          )
          verifyDeploymentBinding(config, ctx.key, request)
          await ctx.run(
            'verify Bayn deployment authority before controller handoff',
            () => runtime.prepareActivation(ctx.request().attemptCompletedSignal),
            { maxRetryAttempts: 0 },
          )
          return readState(ctx)
        },
      ),

      status: restate.handlers.object.shared(
        { ingressPrivate: true },
        async (ctx: restate.ObjectSharedContext<ControllerObjectState>, _candidate: unknown) => readState(ctx),
      ),

      health: restate.handlers.object.shared(
        { ingressPrivate: false, idempotencyRetention: 0, journalRetention: 0 },
        async (ctx: restate.ObjectSharedContext<ControllerObjectState>, _candidate: unknown) => {
          verifyTickKey(config, ctx.key)
          return decodeOrTerminal(
            projectExecutionControllerHealth(ctx.key, await readState(ctx)),
            'execution controller operational health is unavailable',
          )
        },
      ),

      activateDeployment: restate.handlers.object.shared(
        {
          ingressPrivate: false,
          idempotencyRetention: executionControllerActivationRetentionMs,
          journalRetention: 0,
          retryPolicy: executionControllerCommandRetryPolicy,
          ...executionControllerDeploymentHandlerTimeouts(config.operationTimeoutMs),
        },
        async (
          ctx: restate.ObjectSharedContext<ControllerObjectState>,
          candidate: unknown,
        ): Promise<ExecutionControllerState> => {
          const request = decodeOrTerminal(
            decodeExecutionDeploymentActivation(candidate),
            'execution controller deployment activation failed validation',
          )
          verifyDeploymentBinding(config, ctx.key, request)
          authorizeDeployment(config.activationAuthorizationHash, ctx.request().headers.get('authorization'))
          const client = ctx.objectClient(controller, ctx.key)
          let phase = initialTransition(deploymentActivationMachine)[0]
          // Fence a pinned coordinator against the latest immutable target before reading its predecessor.
          const state = await client.prepareActivation(request)
          const decision = decisionOrTerminal(decideExecutionDeploymentActivation(state, request))
          const expectedEpoch = decision._tag === 'Rotate' ? decision.deactivation.epoch + 1 : (state?.epoch ?? 1)
          const maximumAttempts = executionControllerDeploymentCompletionMaximumAttempts(config.operationTimeoutMs)
          phase = getNextSnapshot(deploymentActivationMachine, phase, {
            type: 'PREFLIGHT_DECIDED',
            transition: decision._tag,
            maximumBrokerCycles: executionControllerBrokerReadinessMaximumCycles,
            maximumPollAttempts: maximumAttempts,
          })
          if (phase.matches('Failed')) {
            throw terminal('execution controller deployment activation completion bound is invalid')
          }
          const observeBroker = async (method: 'activate' | 'status') => {
            const observation = Schema.decodeUnknownResult(
              BrokerObservationOwnerStateSchema,
              strictParseOptions,
            )(
              await ctx.genericCall({
                service: executionServiceName('observations', config.servicePrefix),
                method,
                key: config.controllerKey,
                parameter: method === 'activate' ? { sourceRevision: config.sourceRevision } : {},
                inputSerde: brokerObservationJsonSerde,
                outputSerde: brokerObservationJsonSerde,
              }),
            )
            if (Result.isFailure(observation) || observation.success.sourceRevision !== config.sourceRevision) {
              phase = getNextSnapshot(deploymentActivationMachine, phase, { type: 'BROKER_OBSERVATION_FAILED' })
              throw terminal('execution controller deployment activation requires a fresh published broker observation')
            }
            return observation.success
          }
          // A failed initial capture already schedules a serial broker poll. Let that owner recover before
          // rotating the controller. Status proves progress, so confirm recovery with a fresh exclusive capture.
          let readySnapshotHash: string | undefined
          while (phase.matches('AwaitingBrokerReady')) {
            const brokerReadinessDeadline =
              (await ctx.date.now()) + executionControllerDeploymentRotationBoundMs(config.operationTimeoutMs)
            for (let attempt = 1; attempt <= maximumAttempts; attempt += 1) {
              const observation = await observeBroker(attempt === 1 ? 'activate' : 'status')
              if (observation.lastSnapshotHash !== undefined) {
                const confirmed = attempt === 1 ? observation : await observeBroker('activate')
                if (confirmed.lastSnapshotHash !== undefined) {
                  readySnapshotHash = confirmed.lastSnapshotHash
                  phase = getNextSnapshot(deploymentActivationMachine, phase, { type: 'BROKER_READY' })
                  break
                }
              }
              if (attempt === maximumAttempts || (await ctx.date.now()) >= brokerReadinessDeadline) break
              await ctx.sleep({ milliseconds: executionControllerDeploymentCompletionPollIntervalMs })
            }
            if (phase.matches('AwaitingBrokerReady')) {
              phase = getNextSnapshot(deploymentActivationMachine, phase, { type: 'BROKER_CYCLE_EXHAUSTED' })
              if (phase.matches('Failed')) {
                throw terminal('execution controller deployment activation timed out awaiting broker readiness')
              }
              await writeDurableRuntimeLog(
                ctx,
                runtime,
                `log broker publication recovery wait ${phase.context.brokerCycles}`,
                'warning',
                'Bayn deployment is waiting for broker publication recovery',
                {
                  brokerCycle: phase.context.brokerCycles,
                  controllerKey: ctx.key,
                  invocationId: ctx.request().id,
                  sourceRevision: config.sourceRevision,
                },
              )
              // Advance the journal with a new wait and preflight, rather than retrying cached failed reads.
              // The shared handler holds no execution lock; a newer deployment or withdrawn authority fences it.
              await ctx.sleep({ milliseconds: executionControllerRecoveryTickDelayMs })
              const prepared = await client.prepareActivation(request)
              const predecessorUnchanged =
                state === null
                  ? prepared === null
                  : prepared !== null &&
                    prepared.active === state.active &&
                    prepared.epoch === state.epoch &&
                    prepared.initialSequence === state.initialSequence &&
                    prepared.planHash === state.planHash &&
                    prepared.sourceRevision === state.sourceRevision
              phase = getNextSnapshot(deploymentActivationMachine, phase, {
                type: 'PREDECESSOR_CHECKED',
                predecessorUnchanged,
              })
              if (phase.matches('Superseded')) {
                throw terminal(
                  'execution controller deployment activation was superseded while awaiting broker readiness',
                )
              }
            }
          }
          let activated: ExecutionControllerState | null =
            decision._tag === 'Rotate'
              ? await client.rotate({
                  schemaVersion: 'bayn.execution-controller-rotation.v1',
                  deployment: request,
                  predecessor: decision.deactivation,
                  ...(readySnapshotHash === undefined ? {} : { brokerSnapshotHash: readySnapshotHash }),
                })
              : await client.activate(bindDeploymentActivation(decision.state, request, config))
          phase = getNextSnapshot(deploymentActivationMachine, phase, { type: 'TRANSITION_APPLIED' })
          const completionBinding = {
            epoch: expectedEpoch,
            planHash: request.planHash,
            sourceRevision: request.sourceRevision,
            firstSequence: Math.max(activated.initialSequence, state?.nextSequence ?? 0),
          }
          while (phase.matches('PollingSuccessorPass')) {
            const progress = executionDeploymentProgress(activated, completionBinding)
            phase = getNextSnapshot(deploymentActivationMachine, phase, {
              type: 'PASS_POLLED',
              progress: progress._tag,
            })
            if (phase.matches('Completed') && progress._tag === 'Completed') return progress.state
            if (phase.matches('Superseded')) {
              throw terminal('execution controller deployment activation was superseded before completion')
            }
            if (phase.matches('Failed')) {
              switch (phase.context.failureReason) {
                case 'inactive':
                  throw terminal('execution controller deployment activation did not prove the expected active binding')
                case 'inconsistent-sequence':
                  throw terminal('execution controller deployment activation observed inconsistent sequence evidence')
                default:
                  throw terminal(
                    'execution controller deployment activation did not observe a completed durable successor pass',
                  )
              }
            }
            await ctx.sleep({ milliseconds: executionControllerDeploymentCompletionPollIntervalMs })
            activated = await client.status(undefined)
          }
          throw terminal('execution controller deployment activation completion bound is invalid')
        },
      ),
    },
    options: {
      ingressPrivate: false,
      enableLazyState: false,
      hooks: [...hooks],
      ...executionControllerHandlerTimeouts(config.operationTimeoutMs),
    },
  })
  return controller
}
