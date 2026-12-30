import { describe, expect, test } from 'bun:test'
import fc from 'fast-check'

import { transitionTimedExitPhase, type TimedExitTrackEvent, type TimedExitTrackPhase } from './timed-exit-tracker'

const allPhases: readonly TimedExitTrackPhase[] = [
  'Watching',
  'WindowMissed',
  'WindowRecovered',
  'DeadlineMissed',
  'DeadlineRecovered',
]
const allEvents: readonly TimedExitTrackEvent[] = ['window-miss', 'deadline-miss', 'observe-healthy']

describe('transitionTimedExitPhase', () => {
  test('enforces single-shot miss/recovery emissions and monotonic escalation', () => {
    expect(transitionTimedExitPhase('Watching', 'observe-healthy')).toEqual({ phase: 'Watching', emission: 'none' })
    expect(transitionTimedExitPhase('Watching', 'window-miss')).toEqual({
      phase: 'WindowMissed',
      emission: 'window-miss',
    })
    expect(transitionTimedExitPhase('WindowMissed', 'window-miss')).toEqual({
      phase: 'WindowMissed',
      emission: 'none',
    })
    expect(transitionTimedExitPhase('WindowMissed', 'observe-healthy')).toEqual({
      phase: 'WindowRecovered',
      emission: 'recovered',
    })
    expect(transitionTimedExitPhase('WindowRecovered', 'window-miss')).toEqual({
      phase: 'WindowRecovered',
      emission: 'none',
    })
    expect(transitionTimedExitPhase('WindowRecovered', 'deadline-miss')).toEqual({
      phase: 'DeadlineMissed',
      emission: 'deadline-miss',
    })
    expect(transitionTimedExitPhase('Watching', 'deadline-miss')).toEqual({
      phase: 'DeadlineMissed',
      emission: 'deadline-miss',
    })
    expect(transitionTimedExitPhase('DeadlineMissed', 'deadline-miss')).toEqual({
      phase: 'DeadlineMissed',
      emission: 'none',
    })
    expect(transitionTimedExitPhase('DeadlineMissed', 'observe-healthy')).toEqual({
      phase: 'DeadlineRecovered',
      emission: 'recovered',
    })
    expect(transitionTimedExitPhase('DeadlineRecovered', 'deadline-miss')).toEqual({
      phase: 'DeadlineRecovered',
      emission: 'none',
    })
  })

  test('property: every sequence emits window-miss and deadline-miss at most once and stays in the 5 valid phases', () => {
    fc.assert(
      fc.property(fc.array(fc.constantFrom(...allEvents), { minLength: 1, maxLength: 32 }), (events) => {
        let phase: TimedExitTrackPhase = 'Watching'
        let windowMisses = 0
        let deadlineMisses = 0
        let recoveries = 0
        let unrecovered = false

        for (const event of events) {
          const next = transitionTimedExitPhase(phase, event)
          expect(allPhases).toContain(next.phase)
          if (next.emission === 'window-miss') {
            windowMisses += 1
            unrecovered = true
          }
          if (next.emission === 'deadline-miss') {
            deadlineMisses += 1
            unrecovered = true
          }
          if (next.emission === 'recovered') {
            expect(unrecovered).toBe(true)
            recoveries += 1
            unrecovered = false
          }
          phase = next.phase
        }

        expect(windowMisses).toBeLessThanOrEqual(1)
        expect(deadlineMisses).toBeLessThanOrEqual(1)
        expect(recoveries).toBeLessThanOrEqual(2)
      }),
      { numRuns: 512 },
    )
  })
})
