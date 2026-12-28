import { expect, test } from 'bun:test'
import { OrderSide } from '@/src/execution/contracts'
import type { AuditFill } from '@/tools/reports/live-profitability/evidence'
import type { ClosedEpisode } from '@/tools/reports/live-profitability/live-profitability-audit-core'
import type { GainQuote } from './gain-quotes'
import { replayPositionGains } from './position-gains'

const at = (seconds: number) => new Date(Date.parse('2026-12-28T15:00:00Z') + seconds * 1000).toISOString()
const position = (long = true): ClosedEpisode => {
  const side = long ? OrderSide.Buy : OrderSide.Sell
  const fill = (id: string, seconds: number, price: number, entering = true): AuditFill => ({
    id,
    orderId: entering ? 'parent' : 'close',
    at: at(seconds),
    symbol: 'NVDA',
    side: entering ? side : long ? OrderSide.Sell : OrderSide.Buy,
    priceAtoms: String(price * 1_000_000_000),
    quantityAtoms: '1000000000',
    feeMicros: '1000',
    realizedMicros: '0',
  })
  return {
    entry: {
      id: 'one',
      sleeve: 'JEV_V59',
      symbol: 'NVDA',
      side,
      quantityAtoms: '2000000000',
      holdMinutes: 149,
      signalMicros: '98000000',
      referenceMicros: '99000000',
      xenonTag: 'P2_MID_SEMI',
    },
    entered: [fill('a', 0, 99), fill('b', 6, 101)],
    exited: [fill('c', 5700, long ? 99 : 101, false), fill('d', 5703, 100, false)],
  }
}
const mark = (second: number, priceMicros: number): GainQuote => ({
  entryId: 'one',
  tickAt: at(second),
  eventAt: at(second - 0.1),
  ingestedAt: at(second - 0.05),
  priceMicros: String(priceMicros),
  displayedShares: 2,
})

test('locks a decision to the first mature reversal, independent of later highs or split exits', () => {
  const quotes = [
    mark(9, 101000000),
    mark(60, 100200000),
    mark(4503, 100200000),
    mark(4506, 100500000),
    mark(4518, 100400000),
  ]
  const before = replayPositionGains(position(), quotes)
  const after = replayPositionGains(position(), [...quotes, mark(4602, 107000000)])
  expect(before).toMatchObject({
    possibleTicks: 1897,
    samples: 5,
    actualGrossMicros: '-1000000',
    peak: { grossMicros: '2000000' },
    givebackMicros: '3000000',
    reversal: {
      trigger: { tickAt: at(4506), grossMicros: '1000000' },
      peak: { tickAt: at(9) },
      delayedMarks: [
        { delaySeconds: 3, mark: { tickAt: at(4518) } },
        { delaySeconds: 6, mark: { tickAt: at(4518) } },
        {
          delaySeconds: 12,
          mark: { tickAt: at(4518), grossMicros: '800000' },
          deltaMicros: '1800000',
          deltaAfter2BpsMicros: '1759840',
          deltaAfter5BpsMicros: '1699600',
        },
        { delaySeconds: 30, mark: null, deltaMicros: null },
      ],
    },
  })
  expect(after?.reversal).toEqual(before?.reversal)
  expect(after?.peak?.grossMicros).toBe('14000000')
})

test('measures buy-to-cover gains, keeps negative breaches, and prices the next mark even after a gap down', () => {
  const result = replayPositionGains(position(false), [
    mark(12, 99700000),
    mark(4506, 100100000),
    mark(4518, 101500000),
  ])
  expect(result).toMatchObject({
    side: 'SHORT',
    peak: { grossMicros: '600000' },
    reversal: {
      trigger: { grossMicros: '-200000' },
      delayedMarks: [
        { mark: { tickAt: at(4518) } },
        { mark: { grossMicros: '-3000000' } },
        { deltaMicros: '-2000000', deltaAfter2BpsMicros: '-2040600' },
        { mark: null },
      ],
    },
  })
})

test('does not fabricate an exit from a tiny gain, a missing mark or late quotes', () => {
  expect(replayPositionGains(position(), [])?.peak).toBeNull()
  expect(replayPositionGains(position(), [mark(9, 100299999), mark(4506, 99500000)])?.reversal).toBeNull()
  expect(replayPositionGains(position(), [mark(9, 101000000), mark(4506, 100500001)])?.reversal).toBeNull()
  expect(
    replayPositionGains(position(), [
      mark(9, 101000000),
      mark(4506, 100450000),
      mark(4551, 105000000),
    ])?.reversal?.delayedMarks.every((x) => x.mark === null),
  ).toBe(true)
})

test('rejects misbound, off-grid, stale, out-of-window or undersized marks and incomplete fill episodes', () => {
  const p = position()
  const q = mark(12, 100400000)
  for (const marks of [
    [q, q],
    [q, mark(9, 101000000)],
    [mark(6, 100400000)],
    [mark(5700, 100400000)],
    [mark(14, 100400000)],
    [{ ...q, entryId: 'two' }],
    [{ ...q, priceMicros: '0' }],
    [{ ...q, displayedShares: 1 }],
    [{ ...q, eventAt: at(9.999) }],
    [{ ...q, ingestedAt: at(12.001) }],
    [{ ...q, ingestedAt: at(11.8) }],
  ])
    expect(replayPositionGains(p, marks)).toBeNull()
  for (const changed of [
    { ...p, exited: p.exited.slice(0, 1) },
    { ...p, entered: [] },
    { ...p, exited: [p.entered[0]!, p.exited[1]!] },
    { ...p, exited: [p.exited[1]!, p.exited[1]!] },
    { ...p, exited: [{ ...p.exited[0]!, symbol: 'SMH' }, p.exited[1]!] },
  ])
    expect(replayPositionGains(changed, [q])).toBeNull()
})
