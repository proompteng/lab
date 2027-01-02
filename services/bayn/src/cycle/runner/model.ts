import type { ProtectedEntryTarget } from '../../strategy/runtime-decision'
import { Data, Effect, Option } from 'effect'

import type { CycleDecisionDocument } from '../../shadow-decision-contract'
import type { AutonomousCycle, CycleExecutionPolicy } from '../model'
import type { CycleAcquireReceipt, CycleDecisionBindingEvidence } from '../store/model'
import type { CycleWaitingDetails, DecisionReadiness, DecisionReadinessReason } from './readiness'
import type { AdmissionProtectionEvidence, ClosedEntryWindow } from './pass-observation'
import type { MarketHours } from '../../market-hours'
import type { IsoDateSchema } from '../../schemas'

export type { CycleWaitReason } from './readiness'

export class CycleDecisionBuildError extends Data.TaggedError('CycleDecisionBuildError')<{
  readonly failure: 'contract' | 'database' | 'market-data' | 'not-ready' | 'operational' | 'store'
  readonly message: string
  readonly readiness?: DecisionReadiness
  readonly entryAbstention?: ProtectedEntryTarget
  readonly awaitingDurableInferenceResult?: true
  readonly cause?: unknown
}> {}

export type EntryWindowReadiness = DecisionReadiness & {
  readonly reason:
    | DecisionReadinessReason.SignalWindowObserved
    | DecisionReadinessReason.NoEligibleCandidate
    | DecisionReadinessReason.EntryWindowClosed
  readonly availableAt: string
}

export interface EntryWindowContext {
  readonly calendar: MarketHours
  readonly sessionDate: typeof IsoDateSchema.Type
  readonly observedAt: string
}

export interface CycleRunContext<R = never> {
  readonly cycleBindingId: string
  readonly strategyName: 'jev'
  readonly strategyProtocolHash: string
  readonly accountId: string
  readonly authorityGenerationHash?: string
  readonly executionPolicy: Extract<
    CycleExecutionPolicy,
    { readonly schemaVersion: 'bayn.autonomous-cycle-execution-policy.v3' }
  >
  /** Strategy eligibility and durable consumption bound admission; source arrival is verified by the later decision. */
  readonly nextEntryWindowReadiness: (
    cycleId: string | undefined,
    context: EntryWindowContext,
  ) => Effect.Effect<Option.Option<EntryWindowReadiness>, CycleDecisionBuildError, R>
  readonly buildDecision: (
    cycle: AutonomousCycle,
    reconciliationCompleted?: Effect.Effect<void>,
  ) => Effect.Effect<CycleDecisionDocument, CycleDecisionBuildError, R>
  readonly buildDecisionEvidence: (
    document: CycleDecisionDocument,
  ) => Effect.Effect<CycleDecisionBindingEvidence, CycleDecisionBuildError, R>
  /**
   * Fail-closed hook authorizing successor admission on the same authority generation only when a bound
   * BLOCKED_RISK entry cycle ended exclusively via zero-exposure pre-transmit expiry with no broker exposure.
   */
  readonly canRearmSameGenerationBlockedCycle?: (
    cycle: AutonomousCycle,
    document: CycleDecisionDocument,
  ) => Effect.Effect<boolean, CycleRunnerError, R>
}

export type CycleRunResult =
  | {
      readonly outcome: 'ADMISSION_WAITING'
      readonly observedAt: string
      readonly readiness: DecisionReadiness & {
        readonly reason: DecisionReadinessReason.AccountProtection | DecisionReadinessReason.TurnoverBudgetExhausted
      }
      readonly admissionProtection: AdmissionProtectionEvidence
    }
  | {
      readonly outcome: 'WINDOW_CLOSED'
      readonly observedAt: string
      readonly closedEntryWindow?: ClosedEntryWindow
      readonly readiness?: EntryWindowReadiness
    }
  | {
      readonly outcome: 'ALREADY_ACQUIRED'
      readonly observedAt: string
      readonly cycle: AutonomousCycle
    }
  | {
      readonly outcome: 'ALREADY_TERMINAL'
      readonly observedAt: string
      readonly cycle: AutonomousCycle
      readonly readiness?: EntryWindowReadiness
    }
  | ({
      readonly outcome: 'RECOVERED'
      readonly observedAt: string
      readonly cycle: AutonomousCycle
    } & (
      | {
          readonly action: 'ACTIVATED' | 'BLOCKED' | 'BOUND_DECISION' | 'COMPLETED' | 'NO_TRADE'
          readonly waitReason?: never
          readonly readiness?: never
        }
      | ({ readonly action: 'WAITING' } & CycleWaitingDetails)
    ))
  | {
      readonly outcome: 'ACQUIRED' | 'REACQUIRED'
      readonly executionSessionDate: string
      readonly observedAt: string
      readonly calendarResponseHash: string
      readonly calendarReadContentHash: string
      readonly receipt: CycleAcquireReceipt
    }

export class CycleRunnerError extends Data.TaggedError('CycleRunnerError')<{
  readonly operation:
    | 'acquire-cycle'
    | 'build-decision'
    | 'build-cycle'
    | 'configure'
    | 'market-calendar'
    | 'reconcile'
    | 'read-oldest-unfinished'
    | 'read-authority-slot'
    | 'recover-cycle'
    | 'run-cycle-pass'
    | 'select-session'
  readonly failure:
    | 'calendar-read'
    | 'calendar-unavailable'
    | 'context'
    | 'contract'
    | 'database'
    | 'invalid-config'
    | 'market-data'
    | 'operational'
    | 'store'
  readonly message: string
  readonly cause?: unknown
}> {}

export type CyclePassObservation =
  | {
      readonly outcome: 'WAITING'
      readonly observedAt: string
      readonly waitReason: 'BROKER_OBSERVATION_PENDING'
    }
  | {
      readonly outcome: 'SUCCEEDED'
      readonly observedAt: string
      readonly result: CycleRunResult
    }
  | {
      readonly outcome: 'FAILED'
      readonly observedAt: string
      readonly error: CycleRunnerError
    }

export interface ReconciliationCadenceState {
  readonly lastAttemptAtNanos?: bigint
  readonly lastFailure?: CycleRunnerError
}

export type IdleReconciliationCadenceDecision =
  | { readonly _tag: 'RECONCILE' }
  | { readonly _tag: 'WAIT'; readonly remainingNanos: bigint }

export interface CycleRunnerErrorInput {
  readonly operation: CycleRunnerError['operation']
  readonly failure: CycleRunnerError['failure']
  readonly message: string
  readonly cause?: unknown
}

export const runnerError = (input: CycleRunnerErrorInput): CycleRunnerError => new CycleRunnerError(input)
