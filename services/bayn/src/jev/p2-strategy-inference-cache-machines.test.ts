import { describe, expect, test } from 'bun:test'
import fc from 'fast-check'
import { createActor } from 'xstate'

import {
  closingDecisionSourceMachine,
  computeClosingArchiveTimeoutMs,
} from '../observe-composition/closing-decision-source-machine'
import { inferenceEvaluateMachine, inferenceWatchMachine } from '../restate/inference-machines'
import { xenonSessionPhaseMachine } from '../strategy/xenon-intraday-core/session-phase-machine'
import { valkeyConnectionCacheMachine } from '../valkey-cache-machine'
import { stagedInferenceBatchMachine } from './staged-inference-batch-machine'

describe('P2 strategy, inference, close-source, and valkey explicit state machines', () => {
  test('all P2 machines instantiate cleanly in their expected initial states', () => {
    const pairs = [
      [stagedInferenceBatchMachine, 'Stage1Running'],
      [inferenceEvaluateMachine, 'Executing'],
      [inferenceWatchMachine, 'Watching'],
      [xenonSessionPhaseMachine, 'PreOpen'],
      [closingDecisionSourceMachine, 'Budgeting'],
      [valkeyConnectionCacheMachine, 'Disconnected'],
    ] as const
    for (const [machine, expected] of pairs) {
      const actor = createActor(machine).start()
      expect(actor.getSnapshot().value).toBe(expected)
      actor.stop()
    }
  })

  test('property: computeClosingArchiveTimeoutMs stays positive and bounded by half the remaining pass budget', () => {
    fc.assert(
      fc.property(fc.integer({ min: 30, max: 30_000 }), fc.integer({ min: 0, max: 60_000 }), (remainingMs, prepMs) => {
        const timeout = computeClosingArchiveTimeoutMs(remainingMs, prepMs)
        expect(timeout).toBeGreaterThanOrEqual(1)
        expect(timeout).toBeLessThanOrEqual(Math.floor(remainingMs / 2))
        if (2 * prepMs < remainingMs) {
          expect(timeout).toBe(Math.max(1, Math.floor(Math.min(remainingMs / 2, remainingMs - 2 * prepMs))))
        } else {
          expect(timeout).toBe(1)
        }
      }),
    )
  })

  test('computeClosingArchiveTimeoutMs reserves 2x prep latency for fallback reconciliation', () => {
    expect(computeClosingArchiveTimeoutMs(20_000, 10_000)).toBe(1)
    expect(computeClosingArchiveTimeoutMs(27_000, 3_000)).toBe(13_500)
    expect(computeClosingArchiveTimeoutMs(1_000, undefined)).toBe(500)
  })
})
