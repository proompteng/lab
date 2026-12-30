import { assign, getNextSnapshot, initialTransition, setup } from 'xstate'

import type { AutonomousCycle, CycleTerminalReason } from '../cycle/model'
import type { CycleWaitReason } from '../cycle/runner/readiness'
import type { ExecutionCapability, RecoveryFirstWaitingCycleResult } from './model'
import { compareCodePoint } from '../compare'

export interface BoundCyclePhaseContext {
  readonly closeDue: boolean
  readonly fromWaitForClose: boolean
}

export type BoundCyclePhaseEvent =
  | {
      readonly type: 'START'
      readonly closeDue: boolean
      readonly entryRequiresCloseOnlyContainment: boolean
      readonly hasPerLegClosure: boolean
    }
  | { readonly type: 'ENTRY_DRAIN_RESULT'; readonly outcome: 'Execute' | 'Complete' | 'WaitOrBlock' }
  | {
      readonly type: 'PROTECTION_RESULT'
      readonly outcome: 'Execute' | 'Ready' | 'Complete' | 'WaitOrReconcile'
      readonly hasCommittedClosure: boolean
      readonly needsLiquidation?: boolean
    }
  | { readonly type: 'CLOSURE_RESULT'; readonly outcome: 'Close' | 'LegSettled' | 'CompleteOrBlock' | 'Wait' }
  | {
      readonly type: 'ENTRY_STEP_RESULT'
      readonly outcome: 'Execute' | 'WaitForClose' | 'Terminalize' | 'Wait'
    }
  | { readonly type: 'CLOSE_STEP_RESULT'; readonly outcome: 'Execute' | 'CompleteOrBlock' | 'Wait' }

export const boundCyclePhaseMachine = setup({
  types: {
    context: {} as BoundCyclePhaseContext,
    events: {} as BoundCyclePhaseEvent,
  },
  guards: {
    closeOnlyContainmentBeforeClose: ({ event }) =>
      event.type === 'START' && event.entryRequiresCloseOnlyContainment && !event.closeDue,
    closeDueNeedsEntryDrain: ({ event }) =>
      event.type === 'START' && event.closeDue && !event.entryRequiresCloseOnlyContainment,
    closeDueContainment: ({ event }) =>
      event.type === 'START' && event.closeDue && event.entryRequiresCloseOnlyContainment,
    perLegClosureActive: ({ event }) => event.type === 'START' && !event.closeDue && event.hasPerLegClosure,
    drainExecute: ({ event }) => event.type === 'ENTRY_DRAIN_RESULT' && event.outcome === 'Execute',
    drainComplete: ({ event }) => event.type === 'ENTRY_DRAIN_RESULT' && event.outcome === 'Complete',
    protectionExecute: ({ event }) => event.type === 'PROTECTION_RESULT' && event.outcome === 'Execute',
    protectionNeedsClosurePlan: ({ event }) =>
      event.type === 'PROTECTION_RESULT' &&
      !event.hasCommittedClosure &&
      (event.outcome === 'Ready' || event.outcome === 'Complete') &&
      event.needsLiquidation !== false,
    protectionNeedsClosureReplan: ({ event }) =>
      event.type === 'PROTECTION_RESULT' &&
      event.hasCommittedClosure &&
      (event.outcome === 'Ready' || event.outcome === 'Complete') &&
      event.needsLiquidation !== false,
    protectionCompleteWithoutClosure: ({ event }) =>
      event.type === 'PROTECTION_RESULT' && event.outcome === 'Complete' && !event.hasCommittedClosure,
    protectionHeldInWaitForClose: ({ event }) =>
      event.type === 'PROTECTION_RESULT' && event.outcome === 'Ready' && event.needsLiquidation === false,
    closureClose: ({ event }) => event.type === 'CLOSURE_RESULT' && event.outcome === 'Close',
    closureLegSettledWhileCloseDue: ({ context, event }) =>
      event.type === 'CLOSURE_RESULT' && event.outcome === 'LegSettled' && context.closeDue,
    closureLegSettledFromWaitForClose: ({ context, event }) =>
      event.type === 'CLOSURE_RESULT' &&
      event.outcome === 'LegSettled' &&
      !context.closeDue &&
      context.fromWaitForClose,
    closureLegSettledBeforeClose: ({ context, event }) =>
      event.type === 'CLOSURE_RESULT' &&
      event.outcome === 'LegSettled' &&
      !context.closeDue &&
      !context.fromWaitForClose,
    closureTerminal: ({ event }) => event.type === 'CLOSURE_RESULT' && event.outcome === 'CompleteOrBlock',
    entryExecute: ({ event }) => event.type === 'ENTRY_STEP_RESULT' && event.outcome === 'Execute',
    entryWaitForClose: ({ context, event }) =>
      event.type === 'ENTRY_STEP_RESULT' && event.outcome === 'WaitForClose' && !context.closeDue,
    entryTerminalize: ({ event }) => event.type === 'ENTRY_STEP_RESULT' && event.outcome === 'Terminalize',
    closeExecute: ({ event }) => event.type === 'CLOSE_STEP_RESULT' && event.outcome === 'Execute',
    closeTerminalize: ({ event }) => event.type === 'CLOSE_STEP_RESULT' && event.outcome === 'CompleteOrBlock',
  },
  actions: {
    bindCloseDue: assign(({ context, event }) =>
      event.type === 'START' ? { closeDue: event.closeDue, fromWaitForClose: false } : context,
    ),
    markFromWaitForClose: assign(({ context }) => ({ ...context, fromWaitForClose: true })),
  },
}).createMachine({
  id: 'boundCyclePhase',
  context: {
    closeDue: false,
    fromWaitForClose: false,
  },
  initial: 'Inspect',
  states: {
    Inspect: {
      on: {
        START: [
          { guard: 'closeOnlyContainmentBeforeClose', target: 'ReturnWait', actions: 'bindCloseDue' },
          { guard: 'closeDueNeedsEntryDrain', target: 'EntryDraining', actions: 'bindCloseDue' },
          { guard: 'closeDueContainment', target: 'ProtectionChecking', actions: 'bindCloseDue' },
          { guard: 'perLegClosureActive', target: 'ClosureReplanning', actions: 'bindCloseDue' },
          { target: 'EntrySubmitting', actions: 'bindCloseDue' },
        ],
      },
    },
    EntryDraining: {
      on: {
        ENTRY_DRAIN_RESULT: [
          { guard: 'drainExecute', target: 'DispatchMutation' },
          { guard: 'drainComplete', target: 'ProtectionChecking' },
          { target: 'ReturnWait' },
        ],
      },
    },
    ProtectionChecking: {
      on: {
        PROTECTION_RESULT: [
          { guard: 'protectionExecute', target: 'CloseSubmitting' },
          { guard: 'protectionCompleteWithoutClosure', target: 'Terminalizing' },
          { guard: 'protectionNeedsClosurePlan', target: 'ClosurePlanning' },
          { guard: 'protectionNeedsClosureReplan', target: 'ClosureReplanning' },
          { target: 'ReturnWait' },
        ],
      },
    },
    ClosurePlanning: {
      on: {
        CLOSURE_RESULT: [
          { guard: 'closureClose', target: 'CloseSubmitting' },
          { guard: 'closureTerminal', target: 'Terminalizing' },
          { target: 'ReturnWait' },
        ],
      },
    },
    ClosureReplanning: {
      on: {
        CLOSURE_RESULT: [
          { guard: 'closureClose', target: 'CloseSubmitting' },
          { guard: 'closureLegSettledWhileCloseDue', target: 'AwaitingReconciliation' },
          { guard: 'closureLegSettledFromWaitForClose', target: 'ReturnHeld' },
          { guard: 'closureLegSettledBeforeClose', target: 'EntrySubmitting' },
          { guard: 'closureTerminal', target: 'Terminalizing' },
          { target: 'ReturnWait' },
        ],
      },
    },
    EntrySubmitting: {
      on: {
        ENTRY_STEP_RESULT: [
          { guard: 'entryExecute', target: 'DispatchMutation' },
          { guard: 'entryWaitForClose', target: 'WaitingForClose', actions: 'markFromWaitForClose' },
          { guard: 'entryTerminalize', target: 'Terminalizing' },
          { target: 'ReturnWait' },
        ],
      },
    },
    CloseSubmitting: {
      on: {
        CLOSE_STEP_RESULT: [
          { guard: 'closeExecute', target: 'DispatchMutation' },
          { guard: 'closeTerminalize', target: 'Terminalizing' },
          { target: 'ReturnWait' },
        ],
      },
    },
    WaitingForClose: {
      on: {
        PROTECTION_RESULT: [
          { guard: 'protectionExecute', target: 'CloseSubmitting' },
          { guard: 'protectionHeldInWaitForClose', target: 'ReturnHeld' },
          { guard: 'protectionNeedsClosurePlan', target: 'ClosurePlanning' },
          { guard: 'protectionNeedsClosureReplan', target: 'ClosureReplanning' },
          { target: 'ReturnWait' },
        ],
      },
    },
    DispatchMutation: { type: 'final' },
    AwaitingReconciliation: { type: 'final' },
    ReturnHeld: { type: 'final' },
    ReturnWait: { type: 'final' },
    Terminalizing: { type: 'final' },
  },
})

export const startBoundCyclePhase = () => initialTransition(boundCyclePhaseMachine)[0]

export const stepBoundCyclePhase = (snapshot: ReturnType<typeof startBoundCyclePhase>, event: BoundCyclePhaseEvent) =>
  getNextSnapshot(boundCyclePhaseMachine, snapshot, event)

export interface BoundWaitingCandidateDescriptor {
  readonly id: string
  readonly urgencyTier: number
  readonly deadlineAt: string
  readonly holdWakeAt?: string
}

export interface BoundHeldCandidateDescriptor {
  readonly id: string
  readonly holdWakeAt?: string
}

export type MultiCycleSchedulerEvent =
  | { readonly type: 'BOUND_ACTIONABLE'; readonly id: string }
  | {
      readonly type: 'BOUND_WAITING'
      readonly concurrentRecovery: boolean
      readonly candidate: BoundWaitingCandidateDescriptor
    }
  | { readonly type: 'BOUND_HELD'; readonly candidate: BoundHeldCandidateDescriptor }
  | { readonly type: 'BOUND_SCAN_DONE' }
  | {
      readonly type: 'SELECT_UNBOUND'
      readonly hasExpiredUnbound: boolean
      readonly hasActiveUnbound: boolean
      readonly concurrentMode: boolean
      readonly mutationCapable: boolean
    }

interface MultiCycleSchedulerContext {
  readonly actionableId: string | undefined
  readonly selectedWaiting: BoundWaitingCandidateDescriptor | undefined
  readonly earliestHeld: BoundHeldCandidateDescriptor | undefined
  readonly earliestWake: { readonly id: string; readonly holdWakeAt: string } | undefined
}

export const waitingReasonUrgencyTier = (waitReason: CycleWaitReason | undefined): number => {
  switch (waitReason) {
    case 'POST_MUTATION_RECONCILIATION':
    case 'MUTATION_RECOVERY_BACKOFF':
    case 'MUTATION_EVIDENCE_PENDING':
    case 'MUTATION_NOT_ADVANCED':
    case 'CLOSE_RECONCILIATION_PENDING':
    case 'CLOSE_QUOTE_PENDING':
    case 'CLOSE_MARKET_DATA_UNAVAILABLE':
    case 'CLOSE_STORE_UNAVAILABLE':
    case 'COMPLETION_EVIDENCE_PENDING':
    case 'BROKER_OBSERVATION_PENDING':
    case 'unknown-mutation':
    case 'unknown-order':
    case 'intent-nonterminal':
    case 'intent-unsuccessful':
    case 'accounting-inexact':
    case 'reconciliation-not-later':
    case 'reconciliation-not-exact':
      return 0
    case 'PROTECTION_RECOVERY_BACKOFF':
    case 'PROTECTION_RECOVERY_ONLY':
    case 'PROTECTION_AWAITING_RECONCILIATION':
    case 'PROTECTION_CANCEL_PENDING':
    case 'PROTECTION_PUBLICATION_PENDING':
    case 'PROTECTION_AUTHORITY_UNAVAILABLE':
    case 'PROTECTION_EXIT_COMMITTED':
    case 'JEV_POSITION_AWAITING_RECONCILIATION':
    case 'open-position':
      return 1
    case 'CLOSE_WINDOW_EXPIRED':
    case 'SUBMISSION_NOT_ALLOWED':
      return 2
    case 'AWAITING_CLOSE_WINDOW':
    case 'CLOSE_ONLY_UNTIL_CLOSE':
    case 'ENTRY_INTENTS_SETTLED_UNTIL_CLOSE':
    case 'AWAITING_SUBMISSION_OPEN':
    case 'JEV_POSITION_HELD':
    case undefined:
      return 3
  }
}

export const effectiveWaitingDeadlineAt = (result: RecoveryFirstWaitingCycleResult): string => {
  const candidates = [
    result.entryExpiryDueAt,
    result.closeCancelDueAt,
    result.maximumHoldExitAt ?? result.maximumHoldDueAt,
    result.readiness?.availableAt,
    result.cycle.window.executionCloseAt,
  ].filter((value): value is string => value !== undefined)
  return candidates.reduce(
    (earliest, value) => (value < earliest ? value : earliest),
    result.cycle.window.executionCloseAt,
  )
}

export const waitingCandidateDescriptor = (
  result: RecoveryFirstWaitingCycleResult,
  id: string,
): BoundWaitingCandidateDescriptor => {
  const holdWakeAt = result.maximumHoldExitAt ?? result.maximumHoldDueAt
  return {
    id,
    urgencyTier: waitingReasonUrgencyTier(result.waitReason),
    deadlineAt: effectiveWaitingDeadlineAt(result),
    ...(holdWakeAt === undefined ? {} : { holdWakeAt }),
  }
}

export const prefersWaitingBoundDescriptor = (
  incumbent: BoundWaitingCandidateDescriptor | undefined,
  candidate: BoundWaitingCandidateDescriptor,
): boolean => {
  if (incumbent === undefined) return true
  if (candidate.urgencyTier !== incumbent.urgencyTier) return candidate.urgencyTier < incumbent.urgencyTier
  return candidate.deadlineAt < incumbent.deadlineAt
}

const isEarlierHeldDescriptor = (
  incumbent: BoundHeldCandidateDescriptor | undefined,
  candidate: BoundHeldCandidateDescriptor,
): boolean => {
  if (incumbent === undefined) return true
  if (candidate.holdWakeAt === undefined) return false
  if (incumbent.holdWakeAt === undefined) return true
  return candidate.holdWakeAt < incumbent.holdWakeAt
}

const mergeEarliestWakeRecord = (
  current: MultiCycleSchedulerContext['earliestWake'],
  id: string,
  holdWakeAt: string | undefined,
): MultiCycleSchedulerContext['earliestWake'] =>
  holdWakeAt !== undefined && (current === undefined || holdWakeAt < current.holdWakeAt) ? { id, holdWakeAt } : current

export const multiCycleSchedulerMachine = setup({
  types: {
    context: {} as MultiCycleSchedulerContext,
    events: {} as MultiCycleSchedulerEvent,
  },
  guards: {
    nonConcurrentWaiting: ({ event }) => event.type === 'BOUND_WAITING' && !event.concurrentRecovery,
    prefersCandidateWaiting: ({ context, event }) =>
      event.type === 'BOUND_WAITING' &&
      event.concurrentRecovery &&
      prefersWaitingBoundDescriptor(context.selectedWaiting, event.candidate),
    hasBoundWaiting: ({ context }) => context.selectedWaiting !== undefined,
    hasExpiredUnbound: ({ event }) => event.type === 'SELECT_UNBOUND' && event.hasExpiredUnbound,
    holdBlocksAdmission: ({ context, event }) =>
      event.type === 'SELECT_UNBOUND' &&
      context.earliestHeld !== undefined &&
      (!event.concurrentMode || !event.mutationCapable),
    notMutationCapable: ({ event }) => event.type === 'SELECT_UNBOUND' && !event.mutationCapable,
    hasActiveUnbound: ({ event }) => event.type === 'SELECT_UNBOUND' && event.hasActiveUnbound,
  },
  actions: {
    recordActionable: assign(({ context, event }) =>
      event.type === 'BOUND_ACTIONABLE' ? { ...context, actionableId: event.id } : context,
    ),
    recordSelectedWaiting: assign(({ context, event }) =>
      event.type === 'BOUND_WAITING'
        ? {
            ...context,
            selectedWaiting: event.candidate,
            earliestWake: mergeEarliestWakeRecord(context.earliestWake, event.candidate.id, event.candidate.holdWakeAt),
          }
        : context,
    ),
    recordWaitingWakeOnly: assign(({ context, event }) =>
      event.type === 'BOUND_WAITING'
        ? {
            ...context,
            earliestWake: mergeEarliestWakeRecord(context.earliestWake, event.candidate.id, event.candidate.holdWakeAt),
          }
        : context,
    ),
    recordBoundHeld: assign(({ context, event }) =>
      event.type === 'BOUND_HELD'
        ? {
            ...context,
            earliestHeld: isEarlierHeldDescriptor(context.earliestHeld, event.candidate)
              ? event.candidate
              : context.earliestHeld,
            earliestWake: mergeEarliestWakeRecord(context.earliestWake, event.candidate.id, event.candidate.holdWakeAt),
          }
        : context,
    ),
  },
}).createMachine({
  id: 'multiCycleScheduler',
  context: {
    actionableId: undefined,
    selectedWaiting: undefined,
    earliestHeld: undefined,
    earliestWake: undefined,
  },
  initial: 'ScanningBound',
  states: {
    ScanningBound: {
      on: {
        BOUND_ACTIONABLE: { target: 'DispatchBoundActionable', actions: 'recordActionable' },
        BOUND_WAITING: [
          { guard: 'nonConcurrentWaiting', target: 'DispatchBoundWaiting', actions: 'recordSelectedWaiting' },
          { guard: 'prefersCandidateWaiting', target: 'ScanningBound', actions: 'recordSelectedWaiting' },
          { target: 'ScanningBound', actions: 'recordWaitingWakeOnly' },
        ],
        BOUND_HELD: { target: 'ScanningBound', actions: 'recordBoundHeld' },
        BOUND_SCAN_DONE: [
          { guard: 'hasBoundWaiting', target: 'DispatchBoundWaiting' },
          { target: 'EvaluatingUnbound' },
        ],
      },
    },
    EvaluatingUnbound: {
      on: {
        SELECT_UNBOUND: [
          { guard: 'hasExpiredUnbound', target: 'TerminalizeExpiredUnbound' },
          { guard: 'holdBlocksAdmission', target: 'HoldBound' },
          { guard: 'notMutationCapable', target: 'WindowClosed' },
          { guard: 'hasActiveUnbound', target: 'AdvanceActiveUnbound' },
          { target: 'AdmitNewCycle' },
        ],
      },
    },
    DispatchBoundActionable: { type: 'final' },
    DispatchBoundWaiting: { type: 'final' },
    TerminalizeExpiredUnbound: { type: 'final' },
    HoldBound: { type: 'final' },
    AdvanceActiveUnbound: { type: 'final' },
    AdmitNewCycle: { type: 'final' },
    WindowClosed: { type: 'final' },
  },
})

export const startMultiCycleScheduler = () => initialTransition(multiCycleSchedulerMachine)[0]

export const stepMultiCycleScheduler = (
  snapshot: ReturnType<typeof startMultiCycleScheduler>,
  event: MultiCycleSchedulerEvent,
) => getNextSnapshot(multiCycleSchedulerMachine, snapshot, event)

const compareCyclePriority = (left: AutonomousCycle, right: AutonomousCycle): number => {
  if (left.window.submissionCutoffAt !== right.window.submissionCutoffAt) {
    return left.window.submissionCutoffAt < right.window.submissionCutoffAt ? -1 : 1
  }
  if (left.createdAt !== right.createdAt) {
    return left.createdAt < right.createdAt ? -1 : 1
  }
  return compareCodePoint(left.identity.cycleId, right.identity.cycleId)
}

export type UnboundCycleSelection =
  | { readonly _tag: 'None' }
  | {
      readonly _tag: 'Expired'
      readonly cycle: AutonomousCycle
      readonly reason: CycleTerminalReason.Authority | CycleTerminalReason.UnusedEntryExpired
    }
  | { readonly _tag: 'Active'; readonly cycle: AutonomousCycle }

export const selectUnboundCycleCandidate = (input: {
  readonly unboundCycles: readonly AutonomousCycle[]
  readonly capability: ExecutionCapability['_tag']
  readonly observedAt: string
  readonly decideTerminalization: (params: {
    readonly capability: ExecutionCapability['_tag']
    readonly observedAt: string
    readonly cycle: AutonomousCycle
  }) => CycleTerminalReason.Authority | CycleTerminalReason.UnusedEntryExpired | undefined
}): UnboundCycleSelection => {
  if (input.unboundCycles.length === 0) return { _tag: 'None' }
  const sorted = input.unboundCycles.toSorted(compareCyclePriority)
  for (const candidate of sorted) {
    const reason = input.decideTerminalization({
      capability: input.capability,
      observedAt: input.observedAt,
      cycle: candidate,
    })
    if (reason !== undefined) {
      return { _tag: 'Expired', cycle: candidate, reason }
    }
  }
  const active = sorted[0]
  return active === undefined ? { _tag: 'None' } : { _tag: 'Active', cycle: active }
}
