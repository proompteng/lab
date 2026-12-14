import { getNextSnapshot, initialTransition, setup, type SnapshotFrom } from 'xstate'

import type { AutonomousCycle } from '../model'
import type { CycleRunResult } from './model'

type CyclePassProgress = 'ACTIVATED' | 'DECISION_BOUND' | 'DISCOVERED_EXISTING'
type PassEvent = { readonly type: CyclePassProgress | 'RETURN' }

export const cyclePassMachine = setup({ types: { events: {} as PassEvent } }).createMachine({
  id: 'cyclePass',
  initial: 'Start',
  states: {
    Start: {
      on: { DISCOVERED_EXISTING: 'Discovered', ACTIVATED: 'Activated', DECISION_BOUND: 'Bound', RETURN: 'Returned' },
    },
    Discovered: { on: { ACTIVATED: 'Activated', DECISION_BOUND: 'Bound', RETURN: 'Returned' } },
    Activated: { on: { DECISION_BOUND: 'Bound', RETURN: 'Returned' } },
    Bound: { on: { RETURN: 'Returned' } },
    Returned: { type: 'final' },
  },
})

type PassSnapshot = SnapshotFrom<typeof cyclePassMachine>
type PassOutcome =
  | { readonly _tag: 'RETURN' }
  | {
      readonly _tag: 'CONTINUE'
      readonly cycle: AutonomousCycle
      readonly snapshot: PassSnapshot
    }
  | { readonly _tag: 'INVALID_PROGRESS'; readonly progress: PassEvent['type'] }

export const startCyclePass = (): PassSnapshot => initialTransition(cyclePassMachine)[0]

const progressOf = (
  result: CycleRunResult,
): { readonly type: CyclePassProgress; readonly cycle: AutonomousCycle } | { readonly type: 'RETURN' } => {
  switch (result.outcome) {
    case 'ACQUIRED':
    case 'REACQUIRED':
      return { type: 'DISCOVERED_EXISTING', cycle: result.receipt.cycle }
    case 'ALREADY_ACQUIRED':
      return { type: 'DISCOVERED_EXISTING', cycle: result.cycle }
    case 'RECOVERED':
      if (result.action === 'ACTIVATED') return { type: 'ACTIVATED', cycle: result.cycle }
      if (result.action === 'BOUND_DECISION') return { type: 'DECISION_BOUND', cycle: result.cycle }
      return { type: 'RETURN' }
    case 'ALREADY_TERMINAL':
    case 'WINDOW_CLOSED':
    case 'ADMISSION_WAITING':
      return { type: 'RETURN' }
  }
}

export const advanceCyclePass = (snapshot: PassSnapshot, result: CycleRunResult): PassOutcome => {
  const event = progressOf(result)
  if (!snapshot.can(event)) return { _tag: 'INVALID_PROGRESS', progress: event.type }
  const next = getNextSnapshot(cyclePassMachine, snapshot, event)
  return event.type === 'RETURN' ? { _tag: 'RETURN' } : { _tag: 'CONTINUE', cycle: event.cycle, snapshot: next }
}
