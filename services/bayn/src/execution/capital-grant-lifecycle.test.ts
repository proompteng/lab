import { expect, test } from 'bun:test'
import { getNextSnapshot, type EventFrom } from 'xstate'

import { authorityGenerationMachine } from './capital-grant-algebra'

test('grant replay requires the exact execution generation and only OBSERVE can activate a new grant', () => {
  const events: readonly EventFrom<typeof authorityGenerationMachine>[] = [
    { type: 'REGISTER_OBSERVE', generationHash: 'current' },
    { type: 'REGISTER_OBSERVE', generationHash: 'different' },
    { type: 'ACTIVATE_GRANT', generationHash: 'current' },
    { type: 'ACTIVATE_GRANT', generationHash: 'different' },
  ]
  const matrix = {
    Uninitialized: ['InitializeObserve', 'InitializeObserve', 'Uninitialized', 'Uninitialized'],
    Observe: ['ReplayObserve', 'RotateObserve', 'ActivateGrant', 'ActivateGrant'],
    Execution: ['MaximumConflict', 'RotateObserve', 'ReplayGrant', 'Execution'],
  } as const
  for (const value of ['Uninitialized', 'Observe', 'Execution'] as const) {
    const state = authorityGenerationMachine.resolveState({
      value,
      context: { currentHash: value === 'Uninitialized' ? null : 'current' },
    })
    for (const [index, event] of events.entries()) {
      const target = matrix[value][index]
      const next = getNextSnapshot(authorityGenerationMachine, state, event)
      expect(next.value).toBe(target)
      expect(state.can(event)).toBe(target !== value)
      if (next !== state) {
        expect(next.status).toBe('done')
        for (const other of events) expect(getNextSnapshot(authorityGenerationMachine, next, other)).toBe(next)
      }
    }
  }
})
