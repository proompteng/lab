import { expect, test } from 'bun:test'
import { obstructionFixture as fixture } from '@/src/jev/target-obstruction.test-support'
import { labelTargetObstruction } from './target-obstruction-reference'

test.each([false, true])('finds two inward-path reactions from the exact completed chart (short: %s)', (short) => {
  const { chart, proposal, barId } = fixture(short)
  expect(labelTargetObstruction(chart, proposal, 7)).toEqual({
    status: 'PRESENT',
    levelUsd: short ? 97 : 103,
    barIds: [barId(6), barId(4)],
  })
})

test('requires two confirmed pivots at the same price strictly inside the interval', () => {
  for (const levels of [
    [103, 103.01], // Two unlike pivots.
    [104.99, 104.99], // The funded target itself.
    [105.01, 105.01], // Beyond the target.
    [101, 101], // Adjacent equal highs do not confirm a pivot.
  ] as const) {
    const { chart, proposal } = fixture(false, levels)
    expect(labelTargetObstruction(chart, proposal, 7)).toEqual({ status: 'ABSENT' })
  }
})

test('does not label an incomplete or foreign chart as clear', () => {
  const { chart, proposal } = fixture(false, undefined, 5)
  expect(labelTargetObstruction(chart, proposal, 7)).toEqual({ status: 'UNKNOWN', reason: 'INCOMPLETE_WINDOW' })
  expect(labelTargetObstruction(chart, proposal, 6)).toEqual({ status: 'UNKNOWN', reason: 'INCOMPLETE_WINDOW' })
  const complete = fixture(false)
  expect(labelTargetObstruction(complete.chart, proposal, 7)).toEqual({ status: 'UNKNOWN', reason: 'SOURCE_MISMATCH' })
})
