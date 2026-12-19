import { expect, test } from 'bun:test'

import { OrderSide, OrderStatus, OrderType } from '@/src/execution/contracts'
import type { AuditEntry, AuditFill, AuditSession } from '@/tools/reports/live-profitability/evidence'
import {
  analyzeProfitability,
  type ClosedEpisode,
} from '@/tools/reports/live-profitability/live-profitability-audit-core'
import {
  learnStructural,
  measureStructural,
  structuralPolicy,
  type StructuralBracket,
  type StructuralDay,
  type StructuralTrack,
} from './structural'

const date = '2026-12-16'
const at = (minute: number) => `${date}T15:${String(minute).padStart(2, '0')}:00.000Z`
const nextOpen = '2026-12-17T14:30:00.000Z'
const { Buy, Sell } = OrderSide

const fill = (
  id: string,
  symbol: string,
  minute: number,
  side: OrderSide,
  quantity: number,
  price: number,
  pnl: number,
  feeMicros = '0',
): AuditFill => ({
  id,
  orderId: id[0]!,
  symbol,
  at: at(minute),
  side,
  quantityAtoms: String(BigInt(quantity) * 1_000_000_000n),
  priceAtoms: String(Math.round(price * 1e9)),
  feeMicros,
  realizedMicros: String(Math.round(pnl * 1e6)),
})

// Episode 'a': AAPL BUY 100 shares @ $180 ($18,000, ~20% of $100k), noise stop $179.46 (30 bp < 50 bp) -> skipped!
// Episode 'c': NFLX BUY 200 shares @ $100 ($20,000), structural stop $99.40 (60 bp >= 50 bp), closed @ $100.80 (+$160).
//   At $100k opening equity: riskBudget 36bp = $360; $360 / $0.60 stopDist = 600 shares;
//   capped by maxWeight 40% ($40k) & maxOrderNotional ($40k) / $100.00 limit = 400 shares (2x actual 200 shares -> +$320).
// Episode 'e': NVDA SELL (short) 50 shares @ $200 ($10,000), structural stop $202.00 (100 bp >= 50 bp), covered @ $198.00 (+$100).
//   At $100k opening equity: $360 / $2.00 stopDist = 180 shares; 40%/$40k cap / $200 = 200 shares -> 180 shares (3.6x -> +$360).
const fills: AuditFill[] = [
  fill('a1', 'AAPL', 1, Buy, 100, 180, 0),
  fill('b1', 'AAPL', 5, Sell, 100, 179.5, -50),
  fill('c1', 'NFLX', 10, Buy, 120, 100, 0),
  fill('c2', 'NFLX', 11, Buy, 80, 100, 0),
  fill('d1', 'NFLX', 20, Sell, 200, 100.8, 160),
  fill('e1', 'NVDA', 25, Sell, 50, 200, 0),
  fill('f1', 'NVDA', 35, Buy, 50, 198, 100),
]

const entry = (id: string, symbol: string, side: OrderSide, qty: number): AuditEntry => ({
  id,
  side,
  symbol,
  sleeve: structuralPolicy.sleeve,
  quantityAtoms: String(BigInt(qty) * 1_000_000_000n),
  signalMicros: null,
  referenceMicros: null,
  holdMinutes: 45,
})

const entries = [entry('a', 'AAPL', Buy, 100), entry('c', 'NFLX', Buy, 200), entry('e', 'NVDA', Sell, 50)]

const session: AuditSession = {
  date,
  dayStartAt: `${date}T05:00:00.000Z`,
  asOf: `${date}T23:00:00.000Z`,
  calendar: { openAt: `${date}T14:30:00.000Z`, closeAt: `${date}T21:00:00.000Z` },
  expectedSession: null,
  openingEquityMicros: '100000000000',
  positionMarks: [],
  openingPositions: [],
  reconciliation: null,
  entries,
  orders: [
    ['a', 'AAPL', Buy, 100, 0, 1],
    ['b', 'AAPL', Sell, 100, 4, 5],
    ['c', 'NFLX', Buy, 200, 9, 11],
    ['d', 'NFLX', Sell, 200, 19, 20],
    ['e', 'NVDA', Sell, 50, 24, 25],
    ['f', 'NVDA', Buy, 50, 34, 35],
  ].map(([id, symbol, side, qty, openMin, termMin], i) => ({
    id: id as string,
    entryId: i % 2 === 0 ? (id as string) : null,
    side: side as OrderSide,
    symbol: symbol as string,
    type: OrderType.Market,
    status: OrderStatus.Filled,
    quantityAtoms: String(BigInt(qty as number) * 1_000_000_000n),
    limitMicros: null,
    stopMicros: null,
    exitReferenceMicros: null,
    openedAt: at(openMin as number),
    terminalAt: at(termMin as number),
    parentId: null,
    protective: false,
  })),
  fills,
  controller: [],
  market: { quotes: [], bars: [] },
  postedFeeDebitMicros: '500000',
  pendingFees: 0,
  missingFillEvents: 0,
  unverifiedDecisions: 0,
}

const brackets = new Map<string, StructuralBracket>([
  ['a', { entryLimitMicros: '180000000', stopMicros: '179460000' }], // 30 bp (< 50 bp)
  ['c', { entryLimitMicros: '100000000', stopMicros: '99400000' }], // 60 bp (>= 50 bp)
  ['e', { entryLimitMicros: '200000000', stopMicros: '202000000' }], // 100 bp (>= 50 bp)
])

const clocks = {
  strategyProtocol: structuralPolicy.strategyProtocol,
  decisions: new Map([
    ['a', at(0)],
    ['c', at(9)],
    ['e', at(24)],
  ]),
  brackets,
  available: new Map(fills.map((f) => [f.id, f.at])),
  nextOpen,
}

const episodes: ClosedEpisode[] = []
const audit = analyzeProfitability({ schemaVersion: 'bayn.live-profitability-evidence.v3', sessions: [session] }, (e) =>
  episodes.push(e),
)

const measured = measureStructural('paper-account', session, episodes, clocks)!

test('filters sub-50bp noise stops, sizes structural longs/shorts within 40% and $40k risk caps, and preserves posted fees', () => {
  expect(audit).toEqual(
    analyzeProfitability({ schemaVersion: 'bayn.live-profitability-evidence.v3', sessions: [session] }),
  )
  expect(measured.episodes).toBe(3)
  expect(measured.retainedEpisodes).toBe(2)
  expect(measured.skippedEpisodes).toBe(1)
  // Control: (-50 + 160 + 100) - 0.50 posted fee = +$209.50
  expect(measured.controlNetMicros).toBe('209500000')
  // Filtered (20% cap): (160 + 100) - 0.50 posted fee = +$259.50
  expect(measured.filteredNetMicros).toBe('259500000')
  // Sized (36bp risk, 40%/$40k cap): (320 + 360) - 0.50 posted fee = +$679.50
  expect(measured.sizedNetMicros).toBe('679500000')
  expect(JSON.stringify(measured)).not.toContain('paper-account')

  // Enforce $40,000 hard order-notional ceiling even when 40% of a $200k account would be $80,000.
  const largeAccount = measureStructural(
    'paper-account',
    { ...session, openingEquityMicros: '200000000000' },
    episodes,
    clocks,
  )!
  // NFLX ($100 limit) still caps at $40,000 / $100 = 400 shares (+$320);
  // NVDA ($200 limit, $2 stop): $720 risk / $2 = 360 shares, capped by $40,000 / $200 = 200 shares (4x -> +$400).
  expect(largeAccount.sizedNetMicros).toBe('719500000')

  // Fail closed on missing brackets, inverted stops, missing fills, or non-v49 sleeves.
  const { brackets: _omitted, ...clocksWithoutBrackets } = clocks
  expect(measureStructural('paper-account', session, episodes, clocksWithoutBrackets)).toBeNull()
  expect(
    measureStructural('paper-account', session, episodes, {
      ...clocks,
      brackets: new Map(brackets).set('c', { entryLimitMicros: '100000000', stopMicros: '100100000' }),
    }),
  ).toBeNull()
  expect(measureStructural('paper-account', session, episodes.slice(1), clocks)).toBeNull()
  expect(
    measureStructural(
      'paper-account',
      { ...session, entries: [{ ...entries[0]!, sleeve: 'JEV_V47' }, ...entries.slice(1)] },
      episodes,
      clocks,
    ),
  ).toBeNull()
})

const next = (i: number) => new Date(Date.UTC(2026, 11, 16 + i, 14, 30)).toISOString()
const day = (i: number): StructuralDay => ({
  ...measured,
  date: next(i).slice(0, 10) as StructuralDay['date'],
  open: next(i),
  nextOpen: next(i + 1),
})
const run = (track: StructuralTrack | null, i: number, patch: Partial<StructuralDay> = {}) =>
  learnStructural(track, { ...day(i), ...patch }, next(i + 1).replace('14:30', '10:20'), 'b'.repeat(40))

test('freezes prospective plans before next open, charges 1bp/2bp two-sided turnover stress, and tracks ex-best-day rolling lift', () => {
  const first = run(null, 0)!
  expect(first.report.paired).toBeNull()
  const second = run(first.track, 1)!
  expect(second.report.applied).toEqual(first.track.plan)
  expect(second.report.paired).toMatchObject({
    retained: 2,
    skipped: 1,
    controlMicros: '209500000',
    filteredMicros: '259500000',
    sizedMicros: '679500000',
    filteredDeltaMicros: '50000000',
    sizedDeltaMicros: '470000000',
  })
  expect(BigInt(second.report.paired!.stressed1SizedMicros)).toBeGreaterThan(
    BigInt(second.report.paired!.stressed1ControlMicros),
  )
  expect(BigInt(second.report.paired!.stressed2SizedMicros)).toBeGreaterThan(
    BigInt(second.report.paired!.stressed2ControlMicros),
  )

  const third = run(second.track, 2)!
  expect(third.report.rolling.pairedSessions).toBe(2)
  expect(third.report.rolling.sizedDeltaExBestDayMicros).toBe('470000000')
  expect(BigInt(third.report.rolling.stressed1SizedExBestDayMicros)).toBeGreaterThan(0n)

  // Reject tampered history, cross-account, repeated, or post-open freeze timestamps.
  expect(run(first.track, 0)).toBeNull()
  expect(run(first.track, 1, { accountHash: 'other' })).toBeNull()
  expect(learnStructural(first.track, day(1), next(2), 'b'.repeat(40))).toBeNull()
  const tampered = structuredClone(first.track)
  tampered.observations[0]!.day.sizedNetMicros = '0'
  expect(run(tampered, 1)).toBeNull()

  // A missed session archives and restarts unpaired without carrying across the gap.
  const afterGap = run(first.track, 3)!
  expect(afterGap.report.missedOpen).toBe(next(1))
  expect(afterGap.report.paired).toBeNull()
  expect(afterGap.track.observations).toHaveLength(1)
})
