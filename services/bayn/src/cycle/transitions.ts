import { Result } from 'effect'
import { getNextSnapshot, initialTransition, setup } from 'xstate'

import { canonicalHashV1Result } from '../hash'
import { hasExpiredUnusedEntryAdmission } from './entry-admission'
import { CycleState, type AutonomousCycle, type CycleCompletionState, type CycleDraft } from './model'

type CycleEvent = {
  readonly type: 'ACTIVATE' | 'BIND_DECISION' | 'COMPLETE' | 'NO_TRADE' | 'BLOCK'
  readonly cycle: AutonomousCycle
  readonly observedAt: string
}

// Exact replays of final commands are readbacks, not edges out of final states.
export const cycleMachine = setup({
  types: { events: {} as CycleEvent },
  guards: {
    pastSubmissionCutoff: ({ event }) => event.observedAt >= event.cycle.window.submissionCutoffAt,
    bindingExpired: ({ event }) =>
      event.observedAt >= event.cycle.window.submissionCutoffAt ||
      hasExpiredUnusedEntryAdmission(event.cycle, event.observedAt),
    chronological: ({ event }) => event.observedAt >= event.cycle.updatedAt,
    hasDecision: ({ event }) => event.cycle.bindings.decisionHash !== undefined,
  },
}).createMachine({
  id: 'autonomousCycle',
  initial: CycleState.Pending,
  states: {
    [CycleState.Pending]: {
      on: {
        ACTIVATE: [
          { guard: 'pastSubmissionCutoff', target: CycleState.Blocked },
          { guard: 'chronological', target: CycleState.Active },
        ],
        BLOCK: CycleState.Blocked,
      },
    },
    [CycleState.Active]: {
      on: {
        ACTIVATE: CycleState.Active,
        BIND_DECISION: [{ guard: 'bindingExpired', target: CycleState.Blocked }, { target: CycleState.Active }],
        COMPLETE: { guard: 'hasDecision', target: CycleState.Completed },
        NO_TRADE: { guard: 'hasDecision', target: CycleState.NoTrade },
        BLOCK: CycleState.Blocked,
      },
    },
    [CycleState.Completed]: { type: 'final' },
    [CycleState.NoTrade]: { type: 'final' },
    [CycleState.Blocked]: { type: 'final' },
  },
})

export const initialCycleState = (): CycleState => initialTransition(cycleMachine)[0].value

const cycleSnapshot = (value: CycleState) => cycleMachine.resolveState({ value })

export const isTerminalCycleState = (state: CycleState): state is CycleCompletionState | CycleState.Blocked =>
  cycleSnapshot(state).status === 'done'

export const nextCycleState = (event: CycleEvent): CycleState | undefined => {
  const current = cycleSnapshot(event.cycle.state)
  return current.can(event) ? getNextSnapshot(cycleMachine, current, event).value : undefined
}

export const cycleDraftOf = (cycle: AutonomousCycle): CycleDraft => ({
  schemaVersion: cycle.schemaVersion,
  identity: cycle.identity,
  window: cycle.window,
})

export const cycleDraftMatches = (left: CycleDraft, right: CycleDraft): boolean => {
  const leftHash = canonicalHashV1Result(left)
  if (Result.isFailure(leftHash)) return false
  const rightHash = canonicalHashV1Result(right)
  return Result.isSuccess(rightHash) && leftHash.success === rightHash.success
}
