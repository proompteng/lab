import { expect, test } from 'bun:test'
import { Result } from 'effect'

import { makeNativeChartEvidence } from '@/src/jev/chart-evidence'
import { jevEntryEconomics } from '@/src/jev/entry-economics'
import { EntrySetup, makeEntryProposals } from '@/src/jev/entry-proposals'
import { defaultJevProtocolDocument } from '@/src/jev/protocol'
import { makeShortEntryProposals, ShortEntrySetup } from '@/src/jev/short-entry'
import { labelTargetObstruction } from './target-obstruction-reference'

const fixture = (short: boolean, levels: readonly [number, number] = [103, 103], omitMinute?: number) => {
  const bars = [101, levels[0], 101, levels[1], 101, 105, 101].flatMap((high, index) => {
    const minuteBeforeWindowEnd = 7 - index
    if (minuteBeforeWindowEnd === omitMinute) return []
    const low = index === 0 ? 97 : 99
    return [
      {
        minuteBeforeWindowEnd,
        high: short ? 200 - low : high,
        low: short ? 200 - high : low,
        open: 100,
        close: 100,
        volume: 100,
      },
    ]
  })
  const chart = Result.getOrThrow(
    makeNativeChartEvidence({ symbol: 'AAPL', windowEndAt: '2026-11-24T15:00:00.000Z', bars }),
  )
  const barId = (minute: number) => {
    const bar = chart.bars.find((value) => value.minuteBeforeWindowEnd === minute)
    if (bar === undefined) throw new Error('Missing synthetic anchor')
    return bar.id
  }
  const presence = { status: 'ASSESSED', probability: 0.9 } as const
  const structure = (minute: number) => ({ presence, anchor: { ...presence, barId: barId(minute) } })
  const absent = { status: 'NOT_IDENTIFIED' } as const
  const input = {
    chart,
    protocol: defaultJevProtocolDocument,
    bidMicros: 100_000_000n,
    askMicros: 100_020_000n,
    capitalMicros: '100000000000',
    displayedBidQuantityAtoms: 250_000_000_000n,
    assessments: {
      schemaVersion: 'bayn.chart-assessments.v4' as const,
      symbol: chart.symbol,
      windowEndAt: chart.windowEndAt,
      barsHash: chart.barsHash,
      pngHash: chart.pngHash,
      support: structure(short ? 2 : 7),
      resistance: structure(short ? 7 : 2),
      base: { presence: { ...presence, probability: 0.1 }, first: absent, last: absent },
    },
  }
  const economics = Result.getOrThrow(
    jevEntryEconomics({ ...input, feeAt: chart.windowEndAt, symbol: chart.symbol, cryptoFeeTier: null }),
  )
  if (economics === null) throw new Error('Missing synthetic funding')
  const proposal = short
    ? Result.getOrThrow(makeShortEntryProposals(input)).find(
        (value) => value.source.setup === ShortEntrySetup.ResistanceRejection,
      )
    : Result.getOrThrow(makeEntryProposals({ ...input, economics })).proposals.find(
        (value) => value.source.setup === EntrySetup.SupportRecovery,
      )
  if (proposal === undefined) throw new Error('Missing synthetic funded proposal')
  return { chart, proposal, barId }
}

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
