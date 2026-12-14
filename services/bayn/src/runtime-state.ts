import { getNextSnapshot, initialTransition, setup } from 'xstate'

import type { ExecutionControllerStatus } from './execution/controller-status'
import type { BrokerReadError } from './broker/alpaca/failures'
import {
  CycleOperationsCondition,
  type CycleOperationsStatus,
  unknownCycleOperationsStatus,
} from './cycle/observability'
import { type RetainedAutonomousCyclePassObservation } from './cycle/runner/pass-observation'

export interface DependencyHealth {
  readonly status: 'UNKNOWN' | 'AVAILABLE' | 'UNAVAILABLE'
  readonly checkedAt: string | null
  readonly error: string | null
}

export interface RuntimeHealth {
  readonly sequence: number
  readonly checkedAt: string | null
  readonly dependencies: {
    readonly postgresql: DependencyHealth
    readonly signal?: DependencyHealth
    readonly tigerBeetle: DependencyHealth
    readonly cycle: DependencyHealth
    readonly cycleRunner: DependencyHealth
  }
}

export interface BrokerConfiguration {
  readonly expectedAccountId: string
  readonly executionEligible: boolean
  readonly executionDisabledReason: string | null
}

export interface BrokerStatus extends BrokerConfiguration {
  readonly configured: true
  readonly accountId: string | null
  readonly accountBound: boolean | null
  readonly readAvailable: boolean | null
  readonly checkedAt: string | null
  readonly error: string | null
  readonly observationFailure?: BrokerReadError['observationFailure']
}

export type AutonomousCyclePassObservation = RetainedAutonomousCyclePassObservation

export interface AutonomousCycleLoopStatus {
  readonly configured: boolean
  readonly owner?: 'Process' | 'Restate'
  readonly startedAt: string | null
  readonly lastPass: AutonomousCyclePassObservation | null
}

export interface ExecutionControllerRuntimeStatus {
  readonly configured: true
  readonly controllerKey: string
  readonly planHash: string
  readonly status: ExecutionControllerStatus | null
  readonly readAvailable: boolean | null
  readonly checkedAt: string | null
  readonly error: string | null
}

export type CapitalActivationRuntimeState =
  | { readonly _tag: 'NotConfigured' }
  | {
      readonly _tag: 'Pending'
      readonly requestHash: string | null
      readonly reason: 'REQUEST_INVALID' | 'STARTUP_EVIDENCE_UNAVAILABLE' | 'PREPARATION_FAILED'
    }
  | {
      readonly _tag: 'Realized'
      readonly requestHash: string
      readonly generationHash: string
      readonly grant: 'Research'
      readonly scope: 'Standing'
    }

export interface RuntimeState {
  readonly status: 'STARTING' | 'READY' | 'DEGRADED' | 'FAILED'
  readonly health: RuntimeHealth
  readonly cycle: CycleOperationsStatus
  readonly autonomousCycleLoop: AutonomousCycleLoopStatus
  readonly executionController?: ExecutionControllerRuntimeStatus
  readonly capitalActivation?: CapitalActivationRuntimeState
  readonly broker: BrokerStatus | null
  readonly error: string | null
}

const unknownDependency = (): DependencyHealth => ({ status: 'UNKNOWN', checkedAt: null, error: null })

export interface InitialRuntimeStateInput {
  readonly broker?: BrokerConfiguration | undefined
  readonly autonomousCycleLoopConfigured?: boolean
  readonly autonomousCycleLoopOwner?: 'Process' | 'Restate'
  readonly executionController?: {
    readonly controllerKey: string
    readonly planHash: string
  }
}

export const initialState = (input: InitialRuntimeStateInput): RuntimeState => ({
  status: initialTransition(runtimeHealthMachine)[0].value,
  health: {
    sequence: 0,
    checkedAt: null,
    dependencies: {
      postgresql: unknownDependency(),
      signal: unknownDependency(),
      tigerBeetle: unknownDependency(),
      cycle: unknownDependency(),
      cycleRunner: unknownDependency(),
    },
  },
  cycle: unknownCycleOperationsStatus(),
  autonomousCycleLoop: {
    configured: input.autonomousCycleLoopConfigured ?? false,
    owner: input.autonomousCycleLoopOwner ?? 'Process',
    startedAt: null,
    lastPass: null,
  },
  ...(input.executionController === undefined
    ? {}
    : {
        executionController: {
          configured: true as const,
          controllerKey: input.executionController.controllerKey,
          planHash: input.executionController.planHash,
          status: null,
          readAvailable: null,
          checkedAt: null,
          error: null,
        },
      }),
  capitalActivation: { _tag: 'NotConfigured' },
  broker:
    input.broker === undefined
      ? null
      : {
          configured: true,
          expectedAccountId: input.broker.expectedAccountId,
          executionEligible: input.broker.executionEligible,
          executionDisabledReason: input.broker.executionDisabledReason,
          accountId: null,
          accountBound: null,
          readAvailable: null,
          checkedAt: null,
          error: null,
        },
  error: null,
})

const holdsReadinessEvidence = (state: RuntimeState): boolean =>
  state.capitalActivation?._tag !== 'Pending' &&
  state.cycle.condition !== CycleOperationsCondition.Unknown &&
  state.cycle.condition !== CycleOperationsCondition.Stalled &&
  state.cycle.condition !== CycleOperationsCondition.Failed &&
  state.autonomousCycleLoop.lastPass?.result !== 'FAILURE' &&
  (state.broker === null || (state.broker.accountBound === true && state.broker.readAvailable === true)) &&
  Object.values(state.health.dependencies).every((dependency) => dependency.status === 'AVAILABLE')

type HealthEvent =
  | { readonly type: 'PROBE'; readonly failures: readonly string[] }
  | { readonly type: 'SERVE_READY'; readonly runtime: RuntimeState }

const runtimeProbeTransitions = [{ guard: 'noProbeFailures', target: 'READY' }, { target: 'DEGRADED' }] as const

export const runtimeHealthMachine = setup({
  types: { events: {} as HealthEvent },
  guards: {
    noProbeFailures: ({ event }) => event.type === 'PROBE' && event.failures.length === 0,
    readinessEvidence: ({ event }) => event.type === 'SERVE_READY' && holdsReadinessEvidence(event.runtime),
  },
}).createMachine({
  id: 'runtimeHealth',
  initial: 'STARTING',
  states: {
    STARTING: { on: { PROBE: runtimeProbeTransitions } },
    READY: {
      on: {
        PROBE: runtimeProbeTransitions,
        SERVE_READY: { guard: 'readinessEvidence', target: 'READY' },
      },
    },
    DEGRADED: { on: { PROBE: runtimeProbeTransitions } },
    FAILED: { type: 'final' },
  },
})

export const projectRuntimeHealth = (projected: RuntimeState, failures: readonly string[]): RuntimeState => {
  const current = runtimeHealthMachine.resolveState({ value: projected.status })
  const next = getNextSnapshot(runtimeHealthMachine, current, { type: 'PROBE', failures })
  const status = next.value
  return next.status === 'done'
    ? projected // Diagnostics can still be collected, but cannot restore failed runtime readiness.
    : { ...projected, status, error: status === 'READY' ? null : failures.join('; ') }
}

export const isReady = (state: RuntimeState): boolean =>
  runtimeHealthMachine.resolveState({ value: state.status }).can({ type: 'SERVE_READY', runtime: state })

type CapitalProjectionEvent =
  | {
      readonly type: 'UNAVAILABLE'
      readonly observation: Extract<CapitalActivationRuntimeState, { readonly _tag: 'Pending' }>
    }
  | {
      readonly type: 'VERIFIED'
      readonly observation: Extract<CapitalActivationRuntimeState, { readonly _tag: 'Realized' }>
    }

const readbackTransitions = { UNAVAILABLE: 'Pending', VERIFIED: 'Realized' } as const

export const capitalProjectionMachine = setup({ types: { events: {} as CapitalProjectionEvent } }).createMachine({
  id: 'capitalProjection',
  initial: 'NotConfigured',
  states: {
    NotConfigured: { on: readbackTransitions },
    Pending: { on: readbackTransitions },
    Realized: { on: readbackTransitions },
  },
})

export const projectCapitalReadback = (runtime: RuntimeState, event: CapitalProjectionEvent): RuntimeState => {
  const current = capitalProjectionMachine.resolveState({ value: runtime.capitalActivation?._tag ?? 'NotConfigured' })
  const next = getNextSnapshot(capitalProjectionMachine, current, event)
  const eligible = next.matches('Realized')
  return {
    ...runtime,
    capitalActivation: event.observation,
    broker:
      runtime.broker === null
        ? null
        : {
            ...runtime.broker,
            executionEligible: eligible,
            executionDisabledReason: eligible ? null : 'CAPITAL_ACTIVATION_NOT_PREPARED',
          },
    error: null,
  }
}
