import { expect, test } from 'bun:test'
import { OrderSide, OrderStatus, OrderType } from '@/src/execution/contracts'
import type { AuditSession, AuditFill, AuditEntry } from '@/tools/reports/live-profitability/evidence'
import {
  analyzeProfitability,
  type ClosedEpisode,
} from '@/tools/reports/live-profitability/live-profitability-audit-core'
import { learnReentries, measureReentries, reentryPolicy, type ReentryDay, type ReentryTrack } from './reentry'

const date = '2026-12-14'
const at = (minute: number) => date + 'T15:' + String(minute).padStart(2, '0') + ':00.000Z'
const nextOpen = '2026-12-15T14:30:00.000Z'
const fill = (
  id: string,
  minute: number,
  side: OrderSide,
  quantity: number,
  price: number,
  pnl: number,
): AuditFill => ({
  id,
  orderId: id[0]!,
  symbol: 'AAPL',
  at: at(minute),
  side,
  quantityAtoms: String(quantity * 1e9),
  priceAtoms: String(price * 1e9),
  feeMicros: '0',
  realizedMicros: String(pnl * 1e6),
})
const { Buy, Sell } = OrderSide
const fills = [
  fill('a1', 1, Buy, 5, 100, 0),
  fill('a2', 2, Buy, 5, 100, 0),
  fill('b1', 3, Sell, 6, 101, 6),
  fill('b2', 4, Sell, 4, 98, -8),
  fill('c1', 7, Sell, 1, 100, 0),
  fill('d1', 9, Buy, 1, 104, -4),
]
const entry = (id: string, side: OrderSide, qty: number): AuditEntry => ({
  id,
  side,
  symbol: 'AAPL',
  sleeve: 'JEV_V50',
  quantityAtoms: String(qty * 1e9),
  signalMicros: null,
  referenceMicros: null,
  holdMinutes: null,
})
const entries = [entry('a', Buy, 10), entry('c', Sell, 1)]
const session: AuditSession = {
  date,
  dayStartAt: date + 'T05:00:00.000Z',
  asOf: date + 'T23:00:00.000Z',
  calendar: { openAt: date + 'T14:30:00.000Z', closeAt: date + 'T21:00:00.000Z' },
  expectedSession: null,
  openingEquityMicros: '100000000000',
  positionMarks: [],
  openingPositions: [],
  reconciliation: null,
  entries,
  orders: [Buy, Sell, Sell, Buy].map((side, i) => {
    const id = 'abcd'[i]!
    return {
      id,
      entryId: i % 2 === 0 ? id : null,
      side,
      symbol: 'AAPL',
      type: OrderType.Market,
      status: OrderStatus.Filled,
      quantityAtoms: String((i < 2 ? 10 : 1) * 1e9),
      limitMicros: null,
      stopMicros: null,
      exitReferenceMicros: null,
      openedAt: at([0, 3, 6, 8][i]!),
      terminalAt: at([2, 4, 7, 9][i]!),
      parentId: null,
      protective: false,
    }
  }),
  fills: fills.toReversed(),
  controller: [],
  market: { quotes: [], bars: [] },
  postedFeeDebitMicros: '80000',
  pendingFees: 0,
  missingFillEvents: 0,
  unverifiedDecisions: 0,
}
const clocks = {
  strategyProtocol: reentryPolicy.strategyProtocol,
  decisions: new Map([
    ['a', at(0)],
    ['c', at(6)],
  ]),
  available: new Map(fills.map((f) => [f.id, f.at])),
  nextOpen,
}
const episodes: ClosedEpisode[] = []
const audit = analyzeProfitability({ schemaVersion: 'bayn.live-profitability-evidence.v3', sessions: [session] }, (e) =>
  episodes.push(e),
)
const measured = measureReentries('paper', session, episodes, clocks)!
test('uses verified flat-to-flat ownership, both partial exits and fees without changing the audit', () => {
  expect(audit).toEqual(
    analyzeProfitability({ schemaVersion: 'bayn.live-profitability-evidence.v3', sessions: [session] }),
  )
  expect(measured.episodes).toBe(2)
  expect(measured.netMicros).toBe('-6080000')
  expect(measured.buckets[1]).toMatchObject({ group: 'BUY-SELL', count: 1, pnlMicros: '-4000000' })
  expect(JSON.stringify(measured)).not.toContain('paper')
  expect(measureReentries('paper', session, episodes.slice(1), clocks)).toBeNull()
  expect(measureReentries('paper', session, [...episodes, episodes[1]!], clocks)).toBeNull()
  expect(
    measureReentries('paper', { ...session, entries: [{ ...entries[0]!, sleeve: 'JEV_V47' }] }, episodes, clocks),
  ).toBeNull()
  expect(measureReentries('paper', session, episodes, { ...clocks, nextOpen: null })).toBeNull()
  expect(measureReentries('paper', session, episodes, { ...clocks, strategyProtocol: null })).toBeNull()
  expect(measureReentries('paper', session, episodes, { ...clocks, available: new Map() })).toBeNull()
})
test('uses a new v50 reentry track and rejects v49 observations and protocol bindings', () => {
  expect(reentryPolicy.sleeve).toBe('JEV_V50')
  expect(reentryPolicy.strategyProtocol).toBe('3d74ade257f5ee40ffbea5eabb2559542e103fa9c7c868e238dac7ff399bd62a')
  const previous = '25b8842766f47968a77b9780804f9510c7c7ff6d68fde885d990a862806897cd'
  expect(measureReentries('paper', session, episodes, { ...clocks, strategyProtocol: previous })).toBeNull()
  expect(
    measureReentries(
      'paper',
      { ...session, entries: entries.map((entry) => ({ ...entry, sleeve: 'JEV_V49' })) },
      episodes,
      clocks,
    ),
  ).toBeNull()
})
test('a receipt at or after the decision cannot supply the label even when the fill itself is earlier', () => {
  for (const recorded of [at(6), at(7)]) {
    const late = measureReentries('paper', session, episodes, {
      ...clocks,
      available: new Map(clocks.available).set('b1', recorded),
    })!
    expect(late.delayed).toBe(1)
    expect(late.buckets.every((b) => b.count === 0)).toBe(true)
    expect(late.netMicros).toEqual(measured.netMicros)
  }
})
const next = (i: number) => new Date(Date.UTC(2026, 11, 14 + i, 14, 30)).toISOString()
const day = (i: number): ReentryDay => ({
  ...measured,
  date: next(i).slice(0, 10) as ReentryDay['date'],
  open: next(i),
  nextOpen: next(i + 1),
})
const run = (track: ReentryTrack | null, i: number, patch: Partial<ReentryDay> = {}) =>
  learnReentries(track, { ...day(i), ...patch }, next(i + 1).replace('14:30', '10:20'), 'a'.repeat(40))
test('freezes before the next open, drops the worst day, and charges both legs without reclaiming posted fees', () => {
  const first = run(null, 0)!
  expect(first.report.paired).toBeNull()
  expect(first.report.next.skip).toBeNull()
  const second = run(first.track, 1)!
  expect(second.report.paired?.deltaMicros).toBe('0')
  expect(second.report.next.skip).toBe('BUY-SELL')
  const third = run(second.track, 2)!
  expect(third.report.applied).toEqual(second.track.plan)
  expect(third.report.paired).toEqual({
    skipped: 1,
    controlMicros: '-6080000',
    shadowMicros: '-2080000',
    deltaMicros: '4000000',
    stressedControlMicros: '-6300200',
    stressedShadowMicros: '-2279800',
    controlTurnoverMicros: '2202000000',
    shadowTurnoverMicros: '1998000000',
    turnoverPreserved: true,
  })
  expect(third.report.rolling.deltaExBestDayMicros).toBe('0')
  const reversal = run(second.track, 2, {
    netMicros: '5920000',
    buckets: measured.buckets.map((s) => (s.count > 0 ? { ...s, pnlMicros: '8000000' } : s)),
  })!
  expect(reversal.report.paired?.deltaMicros).toBe('-8000000')
  expect(reversal.report.next.skip).toBeNull()
  const heavy = { units: String(500n * 10n ** 18n) }
  expect(run(run(null, 0, heavy)!.track, 1, heavy)!.report.next.skip).toBeNull()
  const breach = run(second.track, 2, heavy)!
  expect(breach.report.paired?.turnoverPreserved).toBe(false)
  expect(breach.report.next.skip).toBeNull()
  let rolling = third
  for (let i = 3; i < 25; i++) rolling = run(rolling.track, i)!
  expect(rolling.track.observations).toHaveLength(20)
  expect(rolling.report.rolling).toMatchObject({
    pairedSessions: 20,
    changedSessions: 20,
    deltaExBestDayMicros: '76000000',
  })
})
test('rejects stale, repeated, late, cross-account or tampered plans', () => {
  const { track } = run(null, 0)!
  expect(run(track, 0)).toBeNull()
  const afterGap = run(track, 2)!
  expect(afterGap.report).toMatchObject({ missedOpen: next(1), applied: null, paired: null, next: { skip: null } })
  expect(afterGap.track.observations).toHaveLength(1)
  expect(run(track, 1, { accountHash: 'other' })).toBeNull()
  expect(run(track, 1, { policy: 'other' })).toBeNull()
  expect(learnReentries(track, day(1), next(2), 'rev')).toBeNull()
  expect(run({ ...track, plan: { ...track.plan, skip: 'BUY-SELL' } }, 1)).toBeNull()
  const forged = structuredClone(track)
  forged.observations[0]!.day.netMicros = '0'
  expect(run(forged, 1)).toBeNull()
})
