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

  test('property: computeClosingArchiveTimeoutMs never collapses to a 1ms cliff when remainingMs >= 30', () => {
    fc.assert(
      fc.property(fc.integer({ min: 30, max: 30_000 }), fc.integer({ min: 0, max: 60_000 }), (remainingMs, prepMs) => {
        const timeout = computeClosingArchiveTimeoutMs(remainingMs, prepMs)
        expect(timeout).toBeGreaterThanOrEqual(Math.floor(Math.min(250, remainingMs / 3)))
        expect(timeout).toBeLessThanOrEqual(Math.floor(remainingMs / 2))
      }),
    )
  })

  test('computeClosingArchiveTimeoutMs handles heavy preparatory latency without 1ms collapse', () => {
    expect(computeClosingArchiveTimeoutMs(1_500, 900)).toBe(250)
    expect(computeClosingArchiveTimeoutMs(600, 400)).toBe(200)
    expect(computeClosingArchiveTimeoutMs(1_000, undefined)).toBe(500)
  })
})
