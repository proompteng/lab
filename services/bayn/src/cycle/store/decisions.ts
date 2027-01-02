import { Result, Schema } from 'effect'

import { legacyExecutionAuthorityToken } from '../../execution/legacy-wire'
import { CycleDecisionDocumentSchema, type CycleDecisionDocument } from '../../shadow-decision-contract'
import { TargetPlanStatus } from '../../target-planner/index'
import { parseUtcMillis } from '../../time'
import {
  CycleState,
  CycleTerminalReason,
  type AutonomousCycle,
  type CycleCompletionState,
  type CycleDraft,
} from '../model'
import { cycleTerminalReasonForBlockedTargetPlan } from '../recovery-decisions'
import { cycleDraftMatches, cycleDraftOf, initialCycleState, nextCycleState } from '../transitions'
import { cycleDecisionStoreEvidence } from './decision-contract'
import { hasExpiredUnusedEntryAdmission, unusedEntryExpiresAt } from '../entry-admission'
import type { CycleStoreDecisionFailure } from './decision-contract'
import type { CycleAcquireReceipt } from './model'

export type { CycleStoreDecisionFailure } from './decision-contract'

export type ActivationDecision =
  | {
      readonly _tag: 'Replay'
      readonly cycle: AutonomousCycle
    }
  | {
      readonly _tag: 'Persist'
      readonly cycle: AutonomousCycle
      readonly state: CycleState.Active
    }
  | {
      readonly _tag: 'Block'
      readonly cycle: AutonomousCycle
      readonly reason: CycleTerminalReason.MissedSubmission | CycleTerminalReason.UnusedEntryExpired
    }

export type DecisionBindingDecision =
  | {
      readonly _tag: 'Replay'
      readonly cycle: AutonomousCycle
    }
  | {
      readonly _tag: 'Persist'
      readonly cycle: AutonomousCycle
      readonly document: CycleDecisionDocument
    }
  | {
      readonly _tag: 'Block'
      readonly cycle: AutonomousCycle
      readonly reason: CycleTerminalReason.MissedSubmission | CycleTerminalReason.UnusedEntryExpired
    }

export type CompletionDecision =
  | {
      readonly _tag: 'Replay'
      readonly cycle: AutonomousCycle
    }
  | {
      readonly _tag: 'VerifyDecision'
      readonly cycle: AutonomousCycle
      readonly decisionHash: string
      readonly state: CycleCompletionState
    }

export type BlockDecision =
  | {
      readonly _tag: 'Replay'
      readonly cycle: AutonomousCycle
    }
  | {
      readonly _tag: 'Persist'
      readonly cycle: AutonomousCycle
      readonly reason: CycleTerminalReason
    }
  | {
      readonly _tag: 'VerifyDecision'
      readonly cycle: AutonomousCycle
      readonly reason: CycleTerminalReason
      readonly decisionHash: string
      readonly observedAt: string
    }

const fail = (
  failure: CycleStoreDecisionFailure['failure'],
  message: string,
): Result.Result<never, CycleStoreDecisionFailure> => Result.fail({ failure, message })

const shadowDecisionEquivalent = Schema.toEquivalence(CycleDecisionDocumentSchema)

export const makeInitialCycle = (draft: CycleDraft, observedAt: string): AutonomousCycle => ({
  ...draft,
  state: initialCycleState(),
  bindings: {},
  stateVersion: 1,
  createdAt: observedAt,
  updatedAt: observedAt,
})

export const decideAcquire = (
  stored: AutonomousCycle,
  draft: CycleDraft,
  created: boolean,
): Result.Result<CycleAcquireReceipt, CycleStoreDecisionFailure> => {
  if (!cycleDraftMatches(cycleDraftOf(stored), draft)) {
    return fail('conflict', 'stored cycle differs from deterministic acquisition input')
  }
  return Result.succeed({ cycle: stored, created })
}

export const decideActivation = (
  cycle: AutonomousCycle,
  observedAt: string,
): Result.Result<ActivationDecision, CycleStoreDecisionFailure> => {
  const state = nextCycleState({ type: 'ACTIVATE', cycle, observedAt })
  if (state === cycle.state) return Result.succeed({ _tag: 'Replay', cycle })
  if (state === CycleState.Blocked) {
    return Result.succeed({
      _tag: 'Block',
      cycle,
      reason: hasExpiredUnusedEntryAdmission(cycle, observedAt)
        ? CycleTerminalReason.UnusedEntryExpired
        : CycleTerminalReason.MissedSubmission,
    })
  }
  if (state === CycleState.Active) return Result.succeed({ _tag: 'Persist', cycle, state })
  return fail(
    'conflict',
    cycle.state === CycleState.Pending
      ? 'cycle update time cannot move backward'
      : 'only a pending cycle may become active',
  )
}

export const decideDecisionBinding = (
  cycle: AutonomousCycle,
  document: CycleDecisionDocument,
  observedAt: string,
  storedDocuments: readonly CycleDecisionDocument[],
): Result.Result<DecisionBindingDecision, CycleStoreDecisionFailure> => {
  if (cycle.bindings.decisionHash !== undefined) {
    const storedDocument = storedDocuments[0]
    return cycle.bindings.decisionHash === document.contentHash &&
      storedDocuments.length === 1 &&
      storedDocument !== undefined &&
      shadowDecisionEquivalent(storedDocument, document)
      ? Result.succeed({ _tag: 'Replay', cycle })
      : fail('conflict', 'cycle decision binding cannot be replaced')
  }
  const next = nextCycleState({ type: 'BIND_DECISION', cycle, observedAt })
  if (next === undefined) return fail('conflict', 'decision may bind only while a cycle is active')
  if (next === CycleState.Blocked)
    return Result.succeed({
      _tag: 'Block',
      cycle,
      reason: hasExpiredUnusedEntryAdmission(cycle, observedAt)
        ? CycleTerminalReason.UnusedEntryExpired
        : CycleTerminalReason.MissedSubmission,
    })
  const executionMarketData = document.bindings.executionMarketData
  const decisionMarketData = document.bindings.decisionMarketData ?? executionMarketData
  const snapshotMatches =
    cycle.bindings.snapshotId === undefined &&
    executionMarketData !== undefined &&
    decisionMarketData !== undefined &&
    document.bindings.snapshotId === decisionMarketData.snapshotId &&
    document.bindings.snapshotContentHash === decisionMarketData.contentHash &&
    document.bindings.snapshotFinalizedAt === decisionMarketData.observedAt

  if (
    document.bindings.cycleId !== cycle.identity.cycleId ||
    document.bindings.strategyName !== cycle.identity.strategyName ||
    document.bindings.strategyProtocolHash !== cycle.identity.strategyProtocolHash ||
    (document.mode === legacyExecutionAuthorityToken &&
      document.bindings.qualificationRunId !== cycle.identity.qualificationRunId) ||
    !snapshotMatches ||
    document.bindings.accountId !== cycle.identity.accountId ||
    document.submissionCutoffAt !== cycle.window.submissionCutoffAt ||
    document.createdAt > observedAt ||
    document.createdAt < cycle.updatedAt
  ) {
    return fail('invariant', 'shadow decision does not match the active autonomous cycle')
  }
  return observedAt < cycle.updatedAt
    ? fail('conflict', 'cycle update time cannot move backward')
    : Result.succeed({ _tag: 'Persist', cycle, document })
}

export const decideCompletion = (
  cycle: AutonomousCycle,
  state: CycleCompletionState,
  observedAt: string,
): Result.Result<CompletionDecision, CycleStoreDecisionFailure> => {
  if (cycle.state === state) return Result.succeed({ _tag: 'Replay', cycle })
  const next = nextCycleState({ type: state === CycleState.Completed ? 'COMPLETE' : 'NO_TRADE', cycle, observedAt })
  if (cycle.state !== CycleState.Active)
    return fail('conflict', 'only an active cycle may finish from its bound decision')
  if (observedAt < cycle.updatedAt) return fail('conflict', 'cycle update time cannot move backward')
  const decisionHash = cycle.bindings.decisionHash
  return decisionHash === undefined || next !== state
    ? fail('invariant', 'cycle completion requires a bound shadow decision')
    : Result.succeed({ _tag: 'VerifyDecision', cycle, decisionHash, state: next })
}

export interface CompletionDecisionMetadata {
  readonly decisionHash: string
  readonly mode: 'OBSERVE' | typeof legacyExecutionAuthorityToken
  readonly targetPlanStatus: TargetPlanStatus | null
  readonly hasRiskBlock: boolean
  readonly executionCompletionEvidenceMatches: boolean | null
}

const completionFailure = () => fail('invariant', 'cycle terminal state must match its exact durable shadow decision')

export const validateCompletionMetadata = (
  decision: Extract<CompletionDecision, { readonly _tag: 'VerifyDecision' }>,
  stored: readonly CompletionDecisionMetadata[],
): Result.Result<void, CycleStoreDecisionFailure> => {
  const row = stored[0]
  const expectedStatus = decision.state === CycleState.Completed ? TargetPlanStatus.Planned : TargetPlanStatus.NoTrade
  return stored.length === 1 &&
    row !== undefined &&
    row.decisionHash === decision.decisionHash &&
    row.targetPlanStatus === expectedStatus &&
    !(row.mode === legacyExecutionAuthorityToken && row.hasRiskBlock) &&
    !(
      row.mode === legacyExecutionAuthorityToken &&
      decision.state === CycleState.Completed &&
      row.executionCompletionEvidenceMatches !== true
    )
    ? Result.succeed(undefined)
    : completionFailure()
}

export const validateCompletionDocument = (
  decision: Extract<CompletionDecision, { readonly _tag: 'VerifyDecision' }>,
  storedDocuments: readonly CycleDecisionDocument[],
  executionCompletionEvidenceMatches?: boolean,
): Result.Result<void, CycleStoreDecisionFailure> => {
  const storedDocument = storedDocuments[0]
  const completionEvidenceMatches =
    executionCompletionEvidenceMatches ??
    (storedDocument === undefined
      ? false
      : cycleDecisionStoreEvidence(storedDocument)?.executionCompletionEvidenceMatches === true)
  const expectedStatus = decision.state === CycleState.Completed ? TargetPlanStatus.Planned : TargetPlanStatus.NoTrade
  return storedDocuments.length === 1 &&
    storedDocument !== undefined &&
    storedDocument.contentHash === decision.decisionHash &&
    storedDocument.targetPlan.status === expectedStatus &&
    !(storedDocument.mode === legacyExecutionAuthorityToken && storedDocument.riskBlock !== undefined) &&
    !(
      storedDocument.mode === legacyExecutionAuthorityToken &&
      decision.state === CycleState.Completed &&
      !completionEvidenceMatches
    )
    ? Result.succeed(undefined)
    : completionFailure()
}

export const decideBlock = (
  cycle: AutonomousCycle,
  reason: CycleTerminalReason,
  observedAt: string,
): Result.Result<BlockDecision, CycleStoreDecisionFailure> => {
  if (cycle.state === CycleState.Blocked && cycle.terminalReason === reason) {
    return Result.succeed({ _tag: 'Replay', cycle })
  }
  if (nextCycleState({ type: 'BLOCK', cycle, observedAt }) !== CycleState.Blocked) {
    return fail('conflict', `terminal cycle ${cycle.identity.cycleId} cannot be blocked again`)
  }
  if (reason === CycleTerminalReason.MissedPublication)
    return fail('invariant', 'current cycles have no publication deadline')
  if (reason === CycleTerminalReason.MissedSubmission && observedAt < cycle.window.submissionCutoffAt) {
    return fail('invariant', 'missed-submission transition cannot precede the broker submission cutoff')
  }
  if (reason === CycleTerminalReason.UnusedEntryExpired) {
    const observedAtMs = parseUtcMillis(observedAt)
    const expiresAtMs = unusedEntryExpiresAt(cycle)
    if (
      cycle.schemaVersion !== 'bayn.autonomous-cycle.v4' ||
      cycle.bindings.snapshotId !== undefined ||
      cycle.bindings.decisionHash !== undefined ||
      observedAtMs === undefined ||
      !Number.isFinite(expiresAtMs) ||
      observedAtMs < expiresAtMs
    )
      return fail('invariant', 'unused-entry expiry requires an unbound intraday cycle after its admission lease')
  }
  if (observedAt < cycle.updatedAt) return fail('conflict', 'cycle update time cannot move backward')
  const decisionHash = cycle.bindings.decisionHash
  return cycle.state === CycleState.Active && decisionHash !== undefined
    ? Result.succeed({ _tag: 'VerifyDecision', cycle, reason, decisionHash, observedAt })
    : Result.succeed({ _tag: 'Persist', cycle, reason })
}

export const validateBlockedDecision = (
  decision: Extract<BlockDecision, { readonly _tag: 'VerifyDecision' }>,
  storedDocuments: readonly CycleDecisionDocument[],
  executionGenerationIsSuperseded?: boolean,
): Result.Result<void, CycleStoreDecisionFailure> => {
  const storedDocument = storedDocuments[0]
  const generationIsSuperseded =
    executionGenerationIsSuperseded ??
    (storedDocument === undefined
      ? false
      : cycleDecisionStoreEvidence(storedDocument)?.executionGenerationIsSuperseded === true)
  if (
    storedDocuments.length !== 1 ||
    storedDocument === undefined ||
    storedDocument.contentHash !== decision.decisionHash
  ) {
    return fail('invariant', 'decision-bound cycle may block only from its exact durable decision')
  }
  if (storedDocument.targetPlan.status === TargetPlanStatus.Blocked) {
    return decision.reason === cycleTerminalReasonForBlockedTargetPlan(storedDocument.targetPlan.reason)
      ? Result.succeed(undefined)
      : fail('invariant', 'cycle blocked reason must match its exact durable shadow decision')
  }
  if (
    storedDocument.mode === legacyExecutionAuthorityToken &&
    storedDocument.targetPlan.status === TargetPlanStatus.Planned
  ) {
    if (decision.reason === CycleTerminalReason.ProvenanceMismatch && generationIsSuperseded) {
      return Result.succeed(undefined)
    }
    if (
      decision.reason === CycleTerminalReason.MissedSubmission &&
      decision.observedAt >= storedDocument.submissionCutoffAt
    ) {
      return Result.succeed(undefined)
    }
    if (decision.reason === CycleTerminalReason.Risk) {
      return Result.succeed(undefined)
    }
    return fail(
      'invariant',
      'planned execution cycle may block only from exact durable risk failure or submission expiry evidence',
    )
  }
  return fail('invariant', 'decision-bound cycle may block only from its exact blocked or expired execution decision')
}
