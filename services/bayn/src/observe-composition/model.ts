import type { Effect } from 'effect'
import type { DecisionConstruction } from '../decision-construction'
import type { BrokerEnvironment } from '../broker/identity'
import type { readCurrentProtectionClose } from '../db/protection-release'
import type { ProtectionReleaseReference } from '../execution/events'
import { BrokerRead } from '../broker/alpaca/model'
import type { JevProtectionExitOrigin } from '../cycle/runner/pass-observation'
import type { CycleExecutionPolicy } from '../cycle/model'
import type { CycleRunnerError, CycleRunResult } from '../cycle/runner/model'
import { CycleStore } from '../cycle/store/model'
import {
  BrokerEventStore,
  AuthorityGenerationStore,
  AuthorityRestrictionStore,
  FillAccountingStore,
  ReconciliationStore,
  ValuationStore,
} from '../db/execution-store/contract'
import type { ExecutionCycleClosureStoreShape } from '../db/execution-cycle-closure'
import { IntentStore } from '../execution/intents/domain'
import { type BlockedCycleIntentStoreShape } from '../execution/intents/blocked-cycle'
import { MutationStore } from '../execution/mutations/model'
import type { ExecutionProgram } from '../execution/runtime-program'
import { WriterFence } from '../execution/writer-fence'
import type { CycleExecutionModel } from '../execution-model-contract'
import type { IntradayMarketDataService } from '../market-data/intraday/model'
import type { AutonomousCyclePassObservation } from '../runtime-state'
import type { StrategyRuntime } from '../strategy'
import type { BoundMutationCycleOutcome } from './mutation-decisions'
import { CandidateObservationStore } from './candidate-observation'
import { JevBatchStore } from '../jev/batch-evaluation'
import { JevEvaluationStore } from '../jev/evaluation'
import { JevClient } from '../jev/client'
import { EntryInferenceJournal } from '../jev/entry-inference'
import type { ExitAdviceStepDispatch } from '../jev/exit-advice'
import { JevPositionStore } from '../jev/portfolio'

export type ReconciliationRuntime =
  | CandidateObservationStore
  | BrokerRead
  | BrokerEventStore
  | FillAccountingStore
  | ValuationStore
  | ReconciliationStore
  | AuthorityGenerationStore
  | AuthorityRestrictionStore
  | WriterFence

export type ObserveDecisionRuntime =
  | ReconciliationRuntime
  | DecisionConstruction
  | JevBatchStore
  | JevEvaluationStore
  | JevClient
  | EntryInferenceJournal
  | JevPositionStore

type ObserveRuntime = CycleStore | ObserveDecisionRuntime

export type RecoveryFirstRuntime = ObserveRuntime | IntentStore | MutationStore

export type ObserveStartupPreparation = {
  readonly executionModel: Extract<CycleExecutionModel, { readonly schemaVersion: 'bayn.execution-model.v6' }>
  readonly executionPolicy: Extract<
    CycleExecutionPolicy,
    { readonly schemaVersion: 'bayn.autonomous-cycle-execution-policy.v3' }
  >
  readonly strategyProtocolHash: string
}

export type RecoveryFirstCycleAdvance = {
  readonly observation: AutonomousCyclePassObservation
  readonly result?: CycleRunResult
  /** Optional one-shot durable scheduling override for the next Restate command. */
  readonly nextDelayMs?: number
  /** Absolute cap retained until completion, so post-pass work cannot extend a selected wake. */
  readonly nextWakeAt?: string
  /** Durably claimed MANAGE consultations to offload to the stateless BaynExitAdviceInference worker. */
  readonly exitAdviceDispatches?: readonly ExitAdviceStepDispatch[]
}

export type RecoveryFirstCycleDriver<R = RecoveryFirstRuntime, E = CycleRunnerError> = {
  readonly advance: Effect.Effect<RecoveryFirstCycleAdvance, E, R>
  readonly timeoutMs: number
  readonly onTimeout: (error: CycleRunnerError) => Effect.Effect<RecoveryFirstCycleAdvance, E, R>
  /** Retained receipt budget; only an explicit nextWakeAt schedules another command. */
  readonly nextDelayMs: number
}

export type ObserveAutonomousCycleInput = {
  readonly accountId: string
  readonly brokerEnvironment?: BrokerEnvironment
  /** The exact policy hash from the verified durable mandate; absence retains the original policy. */
  readonly riskPolicyHash?: string
  readonly authorityGenerationHash: string
  readonly reconciliationIntervalMs: number
  readonly reconciliationPassTimeoutMs: number
  readonly strategy: StrategyRuntime
  readonly simulation?: { readonly runId: string }
  /** Explicit archive dependency; required only for an INTRADAY strategy. */
  readonly intradayMarketData?: IntradayMarketDataService
  readonly mutationPhase?: 'ENTRY' | 'CLOSE'
  readonly executionCycleClosureStore?: ExecutionCycleClosureStoreShape
  readonly readProtectionClose?: (
    reference: ProtectionReleaseReference,
    maximumObservationAgeMs: number,
  ) => Effect.Effect<
    Effect.Success<ReturnType<typeof readCurrentProtectionClose>>,
    Effect.Error<ReturnType<typeof readCurrentProtectionClose>>
  >
  readonly blockedCycleIntentStore?: BlockedCycleIntentStoreShape
  readonly executionCycleCloseSubmitCutoffAt?: string
  readonly executionCycleCloseExpiresAt?: string
}

export const executionDecisionFinalizationHeadroomMs = (
  input: Pick<ObserveAutonomousCycleInput, 'reconciliationIntervalMs' | 'reconciliationPassTimeoutMs'>,
): number => Math.min(input.reconciliationPassTimeoutMs, input.reconciliationIntervalMs) * 2

export type MutationAutonomousCycleInput = ObserveAutonomousCycleInput & {
  readonly executionProgram: ExecutionProgram
}

export type ExecutionCapability =
  | { readonly _tag: 'RecoveryOnly' }
  | { readonly _tag: 'Mutation' | 'CloseOnly'; readonly executionProgram: ExecutionProgram }

export type MutationCycleExecutionMode = ExecutionCapability['_tag']

export type ExecutionMutationLogContext = {
  readonly cycleId: string
  readonly intentId: string
  readonly mutationAction: 'REPLACE_STOP' | 'CANCEL' | 'RECOVER_SUBMIT' | 'RECOVER_CANCEL' | 'SUBMIT'
  readonly mutationPhase: 'CLOSE' | 'ENTRY'
}

export type PostMutationReconciliation = {
  readonly _tag: 'PostMutationReconciliation'
  readonly cycle: import('../cycle/model').AutonomousCycle
  readonly delayMs: number
  readonly logContext: ExecutionMutationLogContext
  readonly observedAt: string
  /** Only ordinary durable cancel intents support lookup-only confirmation before reconciliation. */
  readonly cancellationConfirmationIntentId?: string | undefined
  readonly protectionReleaseCycleId?: string
  readonly protectionExitOrigin?: JevProtectionExitOrigin
  readonly brokerRefreshRequired?: false
}

export type BoundExecutionCycleOutcome = BoundMutationCycleOutcome | PostMutationReconciliation

export type RecoveryFirstWaitingCycleResult = Extract<
  CycleRunResult,
  { readonly outcome: 'RECOVERED'; readonly action: 'WAITING' }
> & {
  readonly maximumHoldCycleId?: string
  readonly concurrentAdmissionWakeAt?: string
}

export type RecoveryFirstActionableCycleResult = Exclude<
  CycleRunResult,
  { readonly outcome: 'RECOVERED'; readonly action: 'WAITING' }
> & {
  readonly hasRemainingActiveCycles?: true
}

export type RecoveryFirstCyclePassResult =
  | RecoveryFirstActionableCycleResult
  | RecoveryFirstWaitingCycleResult
  | PostMutationReconciliation
