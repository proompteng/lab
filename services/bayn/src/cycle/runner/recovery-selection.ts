import { Result } from 'effect'
import { getNextSnapshot, initialTransition, setup } from 'xstate'

import { Authority } from '../../execution/contracts'
import type { CycleDecisionDocument } from '../../shadow-decision-contract'
import { TargetPlanStatus } from '../../target-planner/model'
import { cycleCompletionStateForTargetPlan, cycleTerminalReasonForBlockedTargetPlan } from '../recovery-decisions'

import { CycleState, CycleTerminalReason, type AutonomousCycle } from '../model'
import { isTerminalCycleState } from '../transitions'
import { hasExpiredUnusedEntryAdmission } from '../entry-admission'
import { validateDecisionBinding } from './recovery-decision-binding'
import {
  decodeCycleRecoveryStateResult,
  decodeRecoveryStateFailure,
  selectRecoveryFailure,
  type CycleRecoveryFailure,
  type CycleRecoverySelection,
  type DecodedCycleRecoveryState,
} from './recovery-model'

const validateRecoveryCycleContext = (
  state: DecodedCycleRecoveryState,
  cycle: AutonomousCycle,
): Result.Result<void, CycleRecoveryFailure> => {
  if (cycle.identity.qualificationRunId !== state.cycleBindingId || cycle.identity.accountId !== state.accountId) {
    return Result.fail(
      selectRecoveryFailure({
        reason: 'scope',
        message: 'unfinished cycle does not match the configured recovery scope',
        facts: {
          cycleId: cycle.identity.cycleId,
          expectedCycleBindingId: state.cycleBindingId,
          actualCycleBindingId: cycle.identity.qualificationRunId,
          expectedAccountId: state.accountId,
          actualAccountId: cycle.identity.accountId,
          cycleState: cycle.state,
          cycleStateVersion: cycle.stateVersion,
          submissionCutoffAt: cycle.window.submissionCutoffAt,
        },
      }),
    )
  }
  if (isTerminalCycleState(cycle.state)) {
    return Result.fail(
      selectRecoveryFailure({
        reason: 'terminal-cycle',
        message: 'terminal cycles must not enter autonomous recovery',
        facts: {
          cycleId: cycle.identity.cycleId,
          state: cycle.state,
        },
      }),
    )
  }
  if (state.observedAt < cycle.updatedAt) {
    return Result.fail(
      selectRecoveryFailure({
        reason: 'chronology',
        message: 'recovery observation cannot precede the selected cycle update',
        facts: {
          actualObservedAt: state.observedAt,
          expectedMinimumObservedAt: cycle.updatedAt,
          cycleId: cycle.identity.cycleId,
          cycleState: cycle.state,
          cycleStateVersion: cycle.stateVersion,
        },
      }),
    )
  }
  return Result.succeed(undefined)
}

type RecoveryEvent =
  | { readonly type: 'OBSERVE'; readonly evidence: DecodedCycleRecoveryState }
  | { readonly type: 'VERIFY_DECISION'; readonly document: CycleDecisionDocument }

export const cycleRecoveryMachine = setup({
  types: { events: {} as RecoveryEvent },
  guards: {
    noCycle: ({ event }) => event.type === 'OBSERVE' && event.evidence.cycle === undefined,
    decisionBound: ({ event }) =>
      event.type === 'OBSERVE' &&
      event.evidence.cycle?.state === CycleState.Active &&
      event.evidence.cycle.bindings.decisionHash !== undefined,
    unusedAdmissionExpired: ({ event }) => {
      if (event.type !== 'OBSERVE') return false
      const { cycle, strategyProtocolHash, decisionDocument, observedAt } = event.evidence
      return (
        cycle !== undefined &&
        cycle.identity.strategyProtocolHash === strategyProtocolHash &&
        decisionDocument == null &&
        hasExpiredUnusedEntryAdmission(cycle, observedAt)
      )
    },
    atCutoff: ({ event }) =>
      event.type === 'OBSERVE' &&
      event.evidence.cycle !== undefined &&
      event.evidence.observedAt >= event.evidence.cycle.window.submissionCutoffAt,
    wrongProtocol: ({ event }) =>
      event.type === 'OBSERVE' &&
      event.evidence.cycle?.identity.strategyProtocolHash !== event.evidence.strategyProtocolHash,
    unexpectedDecision: ({ event }) => event.type === 'OBSERVE' && event.evidence.decisionDocument !== undefined,
    pending: ({ event }) => event.type === 'OBSERVE' && event.evidence.cycle?.state === CycleState.Pending,
    beforeOpen: ({ event }) =>
      event.type === 'OBSERVE' &&
      event.evidence.cycle !== undefined &&
      event.evidence.observedAt < event.evidence.cycle.window.submissionOpenAt,
    noDocument: ({ event }) => event.type === 'OBSERVE' && event.evidence.decisionDocument === undefined,
    plannedExecution: ({ event }) =>
      event.type === 'VERIFY_DECISION' &&
      event.document.mode === Authority.Execution &&
      event.document.targetPlan.status === TargetPlanStatus.Planned,
    blockedPlan: ({ event }) =>
      event.type === 'VERIFY_DECISION' && event.document.targetPlan.status === TargetPlanStatus.Blocked,
  },
}).createMachine({
  id: 'cycleRecovery',
  initial: 'Inspect',
  states: {
    Inspect: {
      on: {
        OBSERVE: [
          { guard: 'noCycle', target: 'Discover' },
          { guard: 'decisionBound', target: 'Bound' },
          { guard: 'unusedAdmissionExpired', target: 'UnusedAdmissionExpired' },
          { guard: 'atCutoff', target: 'MissedSubmission' },
          { guard: 'wrongProtocol', target: 'ProvenanceMismatch' },
          { guard: 'unexpectedDecision', target: 'RejectEvidence' },
          { guard: 'pending', target: 'Activate' },
          { guard: 'beforeOpen', target: 'Wait' },
          { target: 'BuildDecision' },
        ],
      },
    },
    Bound: {
      on: {
        OBSERVE: { guard: 'noDocument', target: 'ReadDecision' },
        VERIFY_DECISION: [
          { guard: 'plannedExecution', target: 'Wait' },
          { guard: 'blockedPlan', target: 'BlockedPlan' },
          { target: 'Finish' },
        ],
      },
    },
    Discover: { type: 'final' },
    ReadDecision: { type: 'final' },
    UnusedAdmissionExpired: { type: 'final' },
    MissedSubmission: { type: 'final' },
    ProvenanceMismatch: { type: 'final' },
    RejectEvidence: { type: 'final' },
    Activate: { type: 'final' },
    Wait: { type: 'final' },
    BuildDecision: { type: 'final' },
    BlockedPlan: { type: 'final' },
    Finish: { type: 'final' },
  },
})

const selectDecodedCycleRecovery = (
  state: DecodedCycleRecoveryState,
): Result.Result<CycleRecoverySelection, CycleRecoveryFailure> => {
  const { cycle, decisionDocument: document, observedAt } = state
  if (cycle === undefined && document !== undefined) {
    return Result.fail(
      selectRecoveryFailure({
        reason: 'evidence-without-cycle',
        message: 'recovery evidence requires an unfinished cycle',
      }),
    )
  }
  if (cycle !== undefined) {
    const validation = validateRecoveryCycleContext(state, cycle)
    if (Result.isFailure(validation)) return Result.fail(validation.failure)
  }

  const event = { type: 'OBSERVE', evidence: state } as const
  const initial = initialTransition(cycleRecoveryMachine)[0]
  const snapshot = getNextSnapshot(cycleRecoveryMachine, initial, event)
  if (snapshot.matches('Discover')) return Result.succeed({ action: 'DISCOVER' })
  if (cycle === undefined)
    return Result.fail(
      selectRecoveryFailure({
        reason: 'state-evidence',
        message: 'recovery transition requires a cycle',
      }),
    )

  const cycleId = cycle.identity.cycleId
  const block = (reason: CycleTerminalReason) =>
    Result.succeed({ action: 'BLOCK', cycleId, observedAt, reason } as const)
  const wait = () => Result.succeed({ action: 'WAIT', cycle, observedAt } as const)
  switch (snapshot.value) {
    case 'Bound': {
      const read = getNextSnapshot(cycleRecoveryMachine, snapshot, event)
      if (read.matches('ReadDecision')) return Result.succeed({ action: 'READ_DECISION', cycle })
      if (document == null)
        return Result.fail(
          selectRecoveryFailure({
            reason: 'decision-missing',
            message: 'decision-bound cycle is missing its durable document',
            facts: { cycleId },
          }),
        )
      const validation = validateDecisionBinding(cycle, document)
      if (Result.isFailure(validation)) return Result.fail(validation.failure)
      const next = getNextSnapshot(cycleRecoveryMachine, snapshot, { type: 'VERIFY_DECISION', document })
      if (next.matches('Wait')) return wait()
      const plan = document.targetPlan
      if (next.matches('BlockedPlan') && plan.status === TargetPlanStatus.Blocked)
        return block(cycleTerminalReasonForBlockedTargetPlan(plan.reason))
      if (next.matches('Finish') && plan.status !== TargetPlanStatus.Blocked)
        return Result.succeed({
          action: 'FINISH',
          cycleId,
          observedAt,
          state: cycleCompletionStateForTargetPlan(plan.status),
        })
      break
    }
    case 'UnusedAdmissionExpired':
      return block(CycleTerminalReason.UnusedEntryExpired)
    case 'MissedSubmission':
      return block(CycleTerminalReason.MissedSubmission)
    case 'ProvenanceMismatch':
      return block(CycleTerminalReason.ProvenanceMismatch)
    case 'RejectEvidence':
      return Result.fail(
        selectRecoveryFailure({
          reason: 'state-evidence',
          message:
            cycle.state === CycleState.Pending
              ? 'pending cycle recovery does not accept decision evidence'
              : 'unbound active cycle cannot have durable decision evidence',
          facts: { cycleId },
        }),
      )
    case 'Activate':
      return Result.succeed({ action: 'ACTIVATE', cycleId, observedAt })
    case 'Wait':
      return wait()
    case 'BuildDecision':
      return Result.succeed({ action: 'BUILD_DECISION', cycle })
  }
  return Result.fail(
    selectRecoveryFailure({
      reason: 'state-evidence',
      message: 'unsupported cycle recovery transition',
      facts: { cycleId },
    }),
  )
}

export const selectCycleRecovery = (state: unknown): Result.Result<CycleRecoverySelection, CycleRecoveryFailure> =>
  Result.flatMap(
    Result.mapError(decodeCycleRecoveryStateResult(state), (cause) =>
      decodeRecoveryStateFailure({
        reason: 'decode',
        message: 'autonomous cycle recovery state is invalid',
        facts: {},
        cause,
      }),
    ),
    selectDecodedCycleRecovery,
  )
