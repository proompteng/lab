import { expect, test } from 'bun:test'

import { OrderSide, OrderStatus, OrderType } from '@/src/execution/contracts'
import type { AuditEntry, AuditFill, AuditOrder, AuditSession } from '@/tools/reports/live-profitability/evidence'
import {
  analyzeProfitability,
  type ClosedEpisode,
} from '@/tools/reports/live-profitability/live-profitability-audit-core'
import { jevPrograms } from '@/tools/reports/scorecard/jev-cohort'

import { learnV51Shadow, measureV51Shadow, v51ShadowPolicy, type V51ShadowDay } from './v51-shadow'

const date = '2026-12-18'
const nextOpen = '2026-12-21T14:30:00.000Z'
const { Buy, Sell } = OrderSide

const fill = (
  id: string,
  orderId: string,
  symbol: string,
  at: string,
  side: OrderSide,
  quantity: number,
  price: number,
  pnlUsd: number,
): AuditFill => ({
  id,
  orderId,
  symbol,
  at,
  side,
  quantityAtoms: String(BigInt(quantity) * 1_000_000_000n),
  priceAtoms: String(BigInt(Math.round(price * 1_000)) * 1_000_000n),
  feeMicros: '0',
  realizedMicros: String(Math.round(pnlUsd * 1_000_000)),
})

const makeEntry = (id: string, symbol: string, side: OrderSide, qty: number, refPrice: number): AuditEntry => ({
  id,
  side,
  symbol,
  sleeve: 'JEV_V50',
  quantityAtoms: String(BigInt(qty) * 1_000_000_000n),
  signalMicros: String(Math.round(refPrice * 1_000_000)),
  referenceMicros: String(Math.round(refPrice * 1_000_000)),
  holdMinutes: 45,
})

// Episode 1 (10:05 ET / 15:05Z, NVDA): Valid morning trade in [0.05, 0.25) R:R (~0.19R: $100.20 target, $99.00 stop) -> KEPT (+$10)
// Episode 2 (10:40 ET / 15:40Z, AAPL): Boundary micro-target ($100.0502 target, $99.00 stop: raw R:R = 502 bps, but net modeled R:R with 5bp stop-limit & fees = ~478 bps < 500 bps) -> SKIPPED by RR_EXCLUDED (-$40)
// Episode 3 (13:30 ET / 18:30Z, MU): Excluded symbol MU -> SKIPPED by EXCLUDED_SYMBOL (-$60)
// Episode 4 (15:05 ET / 20:05Z, MSFT): Late entry inside T-60m (>= 15:00 ET / 20:00Z) -> SKIPPED by PRE_CLOSE_60M_CUTOFF (-$25)
const entries: AuditEntry[] = [
  makeEntry('e1', 'NVDA', Buy, 50, 100),
  makeEntry('e2', 'AAPL', Buy, 40, 100),
  makeEntry('e3', 'MU', Buy, 60, 100),
  makeEntry('e4', 'MSFT', Sell, 25, 100),
]

const orders: AuditOrder[] = [
  {
    id: 'o1-in',
    entryId: 'e1',
    parentId: null,
    symbol: 'NVDA',
    side: Buy,
    type: OrderType.Limit,
    status: OrderStatus.Filled,
    quantityAtoms: String(50n * 1_000_000_000n),
    limitMicros: '100000000',
    stopMicros: null,
    exitReferenceMicros: null,
    openedAt: '2026-12-18T15:05:01.000Z',
    terminalAt: '2026-12-18T15:05:02.000Z',
    protective: false,
  },
  {
    id: 'o1-tp',
    entryId: 'e1',
    parentId: 'o1-in',
    symbol: 'NVDA',
    side: Sell,
    type: OrderType.Limit,
    status: OrderStatus.Filled,
    quantityAtoms: String(50n * 1_000_000_000n),
    limitMicros: '100200000',
    stopMicros: null,
    exitReferenceMicros: '100200000',
    openedAt: '2026-12-18T15:05:02.000Z',
    terminalAt: '2026-12-18T15:20:00.000Z',
    protective: true,
  },
  {
    id: 'o1-sl',
    entryId: 'e1',
    parentId: 'o1-in',
    symbol: 'NVDA',
    side: Sell,
    type: OrderType.StopLimit,
    status: OrderStatus.Canceled,
    quantityAtoms: String(50n * 1_000_000_000n),
    limitMicros: '98950000',
    stopMicros: '99000000',
    exitReferenceMicros: '99000000',
    openedAt: '2026-12-18T15:05:02.000Z',
    terminalAt: '2026-12-18T15:20:00.000Z',
    protective: true,
  },
  {
    id: 'o2-in',
    entryId: 'e2',
    parentId: null,
    symbol: 'AAPL',
    side: Buy,
    type: OrderType.Limit,
    status: OrderStatus.Filled,
    quantityAtoms: String(40n * 1_000_000_000n),
    limitMicros: '100000000',
    stopMicros: null,
    exitReferenceMicros: null,
    openedAt: '2026-12-18T15:40:01.000Z',
    terminalAt: '2026-12-18T15:40:02.000Z',
    protective: false,
  },
  {
    id: 'o2-tp',
    entryId: 'e2',
    parentId: 'o2-in',
    symbol: 'AAPL',
    side: Sell,
    type: OrderType.Limit,
    status: OrderStatus.Canceled,
    quantityAtoms: String(40n * 1_000_000_000n),
    limitMicros: '100050200',
    stopMicros: null,
    exitReferenceMicros: '100050200',
    openedAt: '2026-12-18T15:40:02.000Z',
    terminalAt: '2026-12-18T15:50:00.000Z',
    protective: true,
  },
  {
    id: 'o2-sl',
    entryId: 'e2',
    parentId: 'o2-in',
    symbol: 'AAPL',
    side: Sell,
    type: OrderType.StopLimit,
    status: OrderStatus.Filled,
    quantityAtoms: String(40n * 1_000_000_000n),
    limitMicros: '98950000',
    stopMicros: '99000000',
    exitReferenceMicros: '99000000',
    openedAt: '2026-12-18T15:40:02.000Z',
    terminalAt: '2026-12-18T15:50:00.000Z',
    protective: true,
  },
  {
    id: 'o3-in',
    entryId: 'e3',
    parentId: null,
    symbol: 'MU',
    side: Buy,
    type: OrderType.Limit,
    status: OrderStatus.Filled,
    quantityAtoms: String(60n * 1_000_000_000n),
    limitMicros: '100000000',
    stopMicros: null,
    exitReferenceMicros: null,
    openedAt: '2026-12-18T18:30:01.000Z',
    terminalAt: '2026-12-18T18:30:02.000Z',
    protective: false,
  },
  {
    id: 'o3-tp',
    entryId: 'e3',
    parentId: 'o3-in',
    symbol: 'MU',
    side: Sell,
    type: OrderType.Limit,
    status: OrderStatus.Canceled,
    quantityAtoms: String(60n * 1_000_000_000n),
    limitMicros: '101000000',
    stopMicros: null,
    exitReferenceMicros: '101000000',
    openedAt: '2026-12-18T18:30:02.000Z',
    terminalAt: '2026-12-18T18:45:00.000Z',
    protective: true,
  },
  {
    id: 'o3-sl',
    entryId: 'e3',
    parentId: 'o3-in',
    symbol: 'MU',
    side: Sell,
    type: OrderType.StopLimit,
    status: OrderStatus.Filled,
    quantityAtoms: String(60n * 1_000_000_000n),
    limitMicros: '98950000',
    stopMicros: '99000000',
    exitReferenceMicros: '99000000',
    openedAt: '2026-12-18T18:30:02.000Z',
    terminalAt: '2026-12-18T18:45:00.000Z',
    protective: true,
  },
  {
    id: 'o4-in',
    entryId: 'e4',
    parentId: null,
    symbol: 'MSFT',
    side: Sell,
    type: OrderType.Limit,
    status: OrderStatus.Filled,
    quantityAtoms: String(25n * 1_000_000_000n),
    limitMicros: '100000000',
    stopMicros: null,
    exitReferenceMicros: null,
    openedAt: '2026-12-18T20:05:01.000Z',
    terminalAt: '2026-12-18T20:05:02.000Z',
    protective: false,
  },
  {
    id: 'o4-tp',
    entryId: 'e4',
    parentId: 'o4-in',
    symbol: 'MSFT',
    side: Buy,
    type: OrderType.Limit,
    status: OrderStatus.Canceled,
    quantityAtoms: String(25n * 1_000_000_000n),
    limitMicros: '99000000',
    stopMicros: null,
    exitReferenceMicros: '99000000',
    openedAt: '2026-12-18T20:05:02.000Z',
    terminalAt: '2026-12-18T20:50:02.000Z',
    protective: true,
  },
  {
    id: 'o4-sl',
    entryId: 'e4',
    parentId: 'o4-in',
    symbol: 'MSFT',
    side: Buy,
    type: OrderType.StopLimit,
    status: OrderStatus.Canceled,
    quantityAtoms: String(25n * 1_000_000_000n),
    limitMicros: '101050000',
    stopMicros: '101000000',
    exitReferenceMicros: '101000000',
    openedAt: '2026-12-18T20:05:02.000Z',
    terminalAt: '2026-12-18T20:50:02.000Z',
    protective: true,
  },
  {
    id: 'o4-out',
    entryId: 'e4',
    parentId: null,
    symbol: 'MSFT',
    side: Buy,
    type: OrderType.Limit,
    status: OrderStatus.Filled,
    quantityAtoms: String(25n * 1_000_000_000n),
    limitMicros: '101000000',
    stopMicros: null,
    exitReferenceMicros: '101000000',
    openedAt: '2026-12-18T20:50:02.000Z',
    terminalAt: '2026-12-18T20:50:04.000Z',
    protective: false,
  },
]

const fills: AuditFill[] = [
  fill('f1-in', 'o1-in', 'NVDA', '2026-12-18T15:05:02.000Z', Buy, 50, 100, 0),
  fill('f1-out', 'o1-tp', 'NVDA', '2026-12-18T15:20:00.000Z', Sell, 50, 100.2, 10),
  fill('f2-in', 'o2-in', 'AAPL', '2026-12-18T15:40:02.000Z', Buy, 40, 100, 0),
  fill('f2-out', 'o2-sl', 'AAPL', '2026-12-18T15:50:00.000Z', Sell, 40, 99, -40),
  fill('f3-in', 'o3-in', 'MU', '2026-12-18T18:30:02.000Z', Buy, 60, 100, 0),
  fill('f3-out', 'o3-sl', 'MU', '2026-12-18T18:45:00.000Z', Sell, 60, 99, -60),
  fill('f4-in', 'o4-in', 'MSFT', '2026-12-18T20:05:02.000Z', Sell, 25, 100, 0),
  fill('f4-out', 'o4-out', 'MSFT', '2026-12-18T20:50:04.000Z', Buy, 25, 101, -25),
]

const baseSession: AuditSession = {
  date,
  dayStartAt: date + 'T05:00:00.000Z',
  asOf: '2026-12-18T21:15:00.000Z',
  calendar: { openAt: '2026-12-18T14:30:00.000Z', closeAt: '2026-12-18T21:00:00.000Z' },
  expectedSession: null,
  openingEquityMicros: '100000000000',
  positionMarks: [],
  openingPositions: [],
  reconciliation: null,
  entries,
  orders,
  fills,
  controller: [],
  market: { quotes: [], bars: [] },
  postedFeeDebitMicros: '1500000',
  pendingFees: 0,
  missingFillEvents: 0,
  unverifiedDecisions: 0,
}

const clocks = {
  strategyProtocol: jevPrograms.JEV_V50.strategyProtocol,
  nextOpen,
  available: new Map(fills.map((f) => [f.id, f.at])),
  decisions: new Map([
    ['e1', '2026-12-18T15:05:00.000Z'],
    ['e2', '2026-12-18T15:40:00.000Z'],
    ['e3', '2026-12-18T18:30:00.000Z'],
    ['e4', '2026-12-18T20:05:00.000Z'],
  ]),
}

const episodesOf = (session: AuditSession) => {
  const episodes: ClosedEpisode[] = []
  analyzeProfitability({ schemaVersion: 'bayn.live-profitability-evidence.v3', sessions: [session] }, (episode) =>
    episodes.push(episode),
  )
  return episodes
}

test('measureV51Shadow preserves [0.05, 0.25) R:R winners, rejects modeled <0.05R micro-targets (including fee/5bp-offset boundary), 60m cutoff, and MU', () => {
  const day = measureV51Shadow('paper-account-1', baseSession, episodesOf(baseSession), clocks)
  expect(day).not.toBeNull()
  // Control gross = +10 - 40 - 60 - 25 = -$115.00; minus $1.50 posted fee = -$116.50 (-116_500_000 micros)
  // Skipped = e2 (-$40) + e3 (-$60) + e4 (-$25) = -$125.00 -> delta = +$125.00 (+125_000_000 micros)
  // Shadow net = -$116.50 + $125.00 = +$8.50 (+8_500_000 micros)
  expect(day?.controlCohort).toBe('JEV_V50')
  expect(day?.paired.skipped).toBe(3)
  expect(day?.paired.controlMicros).toBe('-116500000')
  expect(day?.paired.shadowMicros).toBe('8500000')
  expect(day?.paired.deltaMicros).toBe('125000000')
  expect(
    day?.byGate.map(({ gate, count, pnlMicros, standaloneDeltaMicros }) => ({
      gate,
      count,
      pnlMicros,
      standaloneDeltaMicros,
    })),
  ).toEqual([
    { gate: 'RR_EXCLUDED', count: 1, pnlMicros: '-40000000', standaloneDeltaMicros: '40000000' },
    { gate: 'PRE_CLOSE_60M_CUTOFF', count: 1, pnlMicros: '-25000000', standaloneDeltaMicros: '25000000' },
    { gate: 'EXCLUDED_SYMBOL', count: 1, pnlMicros: '-60000000', standaloneDeltaMicros: '60000000' },
  ])
  for (const gateRow of day!.byGate) {
    expect(BigInt(gateRow.standaloneStressedDeltaMicros) > BigInt(gateRow.standaloneDeltaMicros)).toBe(true)
  }
})

test('learnV51Shadow accumulates 20-session rolling history and archives cleanly on missed session or v49 -> v50 rotation', () => {
  const day1 = measureV51Shadow('paper-account-1', baseSession, episodesOf(baseSession), clocks)!
  const first = learnV51Shadow(null, day1, '2026-12-18T21:25:00.000Z', 'a'.repeat(40))
  expect(first).not.toBeNull()
  expect(first?.report.rolling.pairedSessions).toBe(1)
  expect(first?.report.rolling.deltaMicros).toBe('125000000')
  expect(first?.report.rolling.deltaExBestDayMicros).toBe('0')

  const day2: V51ShadowDay = {
    ...day1,
    date: '2026-12-21',
    open: '2026-12-21T14:30:00.000Z',
    nextOpen: '2026-12-22T14:30:00.000Z',
    paired: {
      ...day1.paired,
      deltaMicros: '30000000',
    },
  }
  const second = learnV51Shadow(first!.track, day2, '2026-12-21T21:25:00.000Z', 'a'.repeat(40))
  expect(second?.report.missedOpen).toBeNull()
  expect(second?.report.rotatedControlFrom).toBeNull()
  expect(second?.report.rolling.pairedSessions).toBe(2)
  expect(second?.report.rolling.deltaMicros).toBe('155000000')
  expect(second?.report.rolling.deltaExBestDayMicros).toBe('30000000')

  const rotatedPrev = learnV51Shadow(
    null,
    {
      ...day1,
      controlCohort: jevPrograms.JEV_V49.cohort,
      controlProtocol: jevPrograms.JEV_V49.strategyProtocol,
    },
    '2026-12-18T21:25:00.000Z',
    'a'.repeat(40),
  )!
  const afterRotation = learnV51Shadow(rotatedPrev.track, day2, '2026-12-21T21:25:00.000Z', 'a'.repeat(40))
  expect(afterRotation?.report.rotatedControlFrom).toBe('JEV_V49')
  expect(afterRotation?.report.archivedHistoryHash).toBe(rotatedPrev.track.historyHash)
  expect(afterRotation?.report.rolling.pairedSessions).toBe(1)

  const daySkipped: V51ShadowDay = {
    ...day1,
    date: '2026-12-23',
    open: '2026-12-23T14:30:00.000Z',
    nextOpen: '2026-12-24T14:30:00.000Z',
  }
  const restarted = learnV51Shadow(second!.track, daySkipped, '2026-12-23T21:25:00.000Z', 'a'.repeat(40))
  expect(restarted?.report.missedOpen).toBe('2026-12-22T14:30:00.000Z')
  expect(restarted?.report.archivedHistoryHash).toBe(second!.track.historyHash)
  expect(restarted?.report.rolling.pairedSessions).toBe(1)
  expect(restarted?.report.policyHash).toBe(v51ShadowPolicy.hash)
})

test('measureV51Shadow excludes missing or unpriceable protection from complete shadow evidence and learnV51Shadow rejects unpriced counts', () => {
  const unpricedEntry: AuditSession = {
    ...baseSession,
    entries: baseSession.entries.map((entry) => (entry.id === 'e1' ? { ...entry, referenceMicros: null } : entry)),
    orders: baseSession.orders.map((order) =>
      order.id === 'o1-in' ? { ...order, type: OrderType.Market, limitMicros: null } : order,
    ),
  }
  const missingStop: AuditSession = {
    ...baseSession,
    orders: baseSession.orders.filter((order) => order.id !== 'o1-sl'),
  }
  const missingTarget: AuditSession = {
    ...baseSession,
    orders: baseSession.orders.filter((order) => order.id !== 'o1-tp'),
  }
  const unpriceableLongGainCrossed: AuditSession = {
    ...baseSession,
    orders: baseSession.orders.map((order) =>
      order.id === 'o1-tp' ? { ...order, limitMicros: '99990000', exitReferenceMicros: '99990000' } : order,
    ),
  }
  const unpriceableLongGainAfterFees: AuditSession = {
    ...baseSession,
    orders: baseSession.orders.map((order) =>
      order.id === 'o1-tp' ? { ...order, limitMicros: '100000100', exitReferenceMicros: '100000100' } : order,
    ),
  }
  const unpriceableLongLoss: AuditSession = {
    ...baseSession,
    orders: baseSession.orders.map((order) =>
      order.id === 'o1-sl'
        ? { ...order, stopMicros: '100010000', limitMicros: '99960000', exitReferenceMicros: '100010000' }
        : order,
    ),
  }
  const shortBase: AuditSession = {
    ...baseSession,
    entries: [makeEntry('s1', 'AAPL', Sell, 40, 100)],
    orders: [
      {
        id: 'os1-in',
        entryId: 's1',
        parentId: null,
        symbol: 'AAPL',
        side: Sell,
        type: OrderType.Limit,
        status: OrderStatus.Filled,
        quantityAtoms: String(40n * 1_000_000_000n),
        limitMicros: '100000000',
        stopMicros: null,
        exitReferenceMicros: null,
        openedAt: '2026-12-18T15:40:01.000Z',
        terminalAt: '2026-12-18T15:40:02.000Z',
        protective: false,
      },
      {
        id: 'os1-tp',
        entryId: 's1',
        parentId: 'os1-in',
        symbol: 'AAPL',
        side: Buy,
        type: OrderType.Limit,
        status: OrderStatus.Canceled,
        quantityAtoms: String(40n * 1_000_000_000n),
        limitMicros: '100010000',
        stopMicros: null,
        exitReferenceMicros: '100010000',
        openedAt: '2026-12-18T15:40:02.000Z',
        terminalAt: '2026-12-18T15:50:00.000Z',
        protective: true,
      },
      {
        id: 'os1-sl',
        entryId: 's1',
        parentId: 'os1-in',
        symbol: 'AAPL',
        side: Buy,
        type: OrderType.StopLimit,
        status: OrderStatus.Filled,
        quantityAtoms: String(40n * 1_000_000_000n),
        limitMicros: '101050000',
        stopMicros: '101000000',
        exitReferenceMicros: '101000000',
        openedAt: '2026-12-18T15:40:02.000Z',
        terminalAt: '2026-12-18T15:50:00.000Z',
        protective: true,
      },
    ],
    fills: [
      fill('fs1-in', 'os1-in', 'AAPL', '2026-12-18T15:40:02.000Z', Sell, 40, 100, 0),
      fill('fs1-out', 'os1-sl', 'AAPL', '2026-12-18T15:50:00.000Z', Buy, 40, 101, -40),
    ],
  }
  const shortClocks = {
    strategyProtocol: jevPrograms.JEV_V50.strategyProtocol,
    nextOpen,
    available: new Map(shortBase.fills.map((f) => [f.id, f.at])),
    decisions: new Map([['s1', '2026-12-18T15:40:00.000Z']]),
  }
  const unpriceableShortLoss: AuditSession = {
    ...shortBase,
    orders: shortBase.orders.map((order) =>
      order.id === 'os1-tp'
        ? { ...order, limitMicros: '99800000', exitReferenceMicros: '99800000' }
        : order.id === 'os1-sl'
          ? { ...order, stopMicros: '99990000', limitMicros: '100040000', exitReferenceMicros: '99990000' }
          : order,
    ),
  }

  for (const session of [
    unpricedEntry,
    missingStop,
    missingTarget,
    unpriceableLongGainCrossed,
    unpriceableLongGainAfterFees,
    unpriceableLongLoss,
  ]) {
    expect(measureV51Shadow('paper-account-1', session, episodesOf(session), clocks)).toBeNull()
  }
  expect(measureV51Shadow('paper-account-1', shortBase, episodesOf(shortBase), shortClocks)).toBeNull()
  expect(
    measureV51Shadow('paper-account-1', unpriceableShortLoss, episodesOf(unpriceableShortLoss), shortClocks),
  ).toBeNull()

  const validDay = measureV51Shadow('paper-account-1', baseSession, episodesOf(baseSession), clocks)!
  expect(
    learnV51Shadow(null, { ...validDay, unpricedProtection: 1 }, '2026-12-18T21:25:00.000Z', 'a'.repeat(40)),
  ).toBeNull()
})

test('measureV51Shadow rejects partial days and learnV51Shadow rejects same-day replay', () => {
  const episodes = episodesOf(baseSession)
  const noExitEpisode = episodes.map((episode, index) => (index === 0 ? { ...episode, exited: [] } : episode))
  expect(measureV51Shadow('paper-account-1', baseSession, noExitEpisode, clocks)).toBeNull()

  const extraFillSession: AuditSession = {
    ...baseSession,
    fills: [...baseSession.fills, fill('f-extra', 'o1-in', 'NVDA', '2026-12-18T15:06:00.000Z', Buy, 1, 100, 0)],
  }
  const extraFillClocks = {
    ...clocks,
    available: new Map(extraFillSession.fills.map((f) => [f.id, f.at])),
  }
  expect(measureV51Shadow('paper-account-1', extraFillSession, episodes, extraFillClocks)).toBeNull()

  const afterCloseSession: AuditSession = {
    ...baseSession,
    fills: baseSession.fills.map((f) => (f.id === 'f4-out' ? { ...f, at: '2026-12-18T21:00:00.000Z' } : f)),
  }
  const afterCloseClocks = {
    ...clocks,
    available: new Map(afterCloseSession.fills.map((f) => [f.id, f.at])),
  }
  expect(
    measureV51Shadow('paper-account-1', afterCloseSession, episodesOf(afterCloseSession), afterCloseClocks),
  ).toBeNull()

  const day1 = measureV51Shadow('paper-account-1', baseSession, episodes, clocks)!
  const first = learnV51Shadow(null, day1, '2026-12-18T21:25:00.000Z', 'a'.repeat(40))!
  expect(learnV51Shadow(first.track, day1, '2026-12-18T21:30:00.000Z', 'a'.repeat(40))).toBeNull()
})

test('measureV51Shadow fails closed on incomplete session evidence or malformed numerics', () => {
  const episodes = episodesOf(baseSession)
  for (const incomplete of [
    { ...baseSession, pendingFees: 1 },
    { ...baseSession, missingFillEvents: 1 },
    { ...baseSession, unverifiedDecisions: 1 },
    { ...baseSession, postedFeeDebitMicros: 'not-a-number' },
  ]) {
    expect(measureV51Shadow('paper-account-1', incomplete, episodes, clocks)).toBeNull()
  }
})

test('measureV51Shadow breaks simultaneous Limit TP ties deterministically regardless of order array order', () => {
  const extraTp: AuditOrder = {
    id: 'o1-tp-tight',
    entryId: 'e1',
    parentId: 'o1-in',
    symbol: 'NVDA',
    side: Sell,
    type: OrderType.Limit,
    status: OrderStatus.Canceled,
    quantityAtoms: String(50n * 1_000_000_000n),
    limitMicros: '100020000',
    stopMicros: null,
    exitReferenceMicros: '100020000',
    openedAt: '2026-12-18T15:05:02.000Z',
    terminalAt: '2026-12-18T15:10:00.000Z',
    protective: true,
  }
  const forward: AuditSession = { ...baseSession, orders: [extraTp, ...baseSession.orders] }
  const reversed: AuditSession = { ...baseSession, orders: [...baseSession.orders, extraTp] }
  const dayForward = measureV51Shadow('paper-account-1', forward, episodesOf(forward), clocks)
  const dayReversed = measureV51Shadow('paper-account-1', reversed, episodesOf(reversed), clocks)
  expect(dayForward).not.toBeNull()
  expect(dayReversed).not.toBeNull()
  expect(dayForward?.evidenceHash).toBe(dayReversed?.evidenceHash)
  expect(dayForward?.byGate).toEqual(dayReversed?.byGate)
  expect(dayForward?.byGate.find((row) => row.gate === 'RR_EXCLUDED')?.count).toBe(1)
})

test('measureV51Shadow scores SHORT boundary R:R with 5bp stop-limit and cover fees', () => {
  const shortSession: AuditSession = {
    ...baseSession,
    entries: [makeEntry('s1', 'AAPL', Sell, 40, 100)],
    orders: [
      {
        id: 'os1-in',
        entryId: 's1',
        parentId: null,
        symbol: 'AAPL',
        side: Sell,
        type: OrderType.Limit,
        status: OrderStatus.Filled,
        quantityAtoms: String(40n * 1_000_000_000n),
        limitMicros: '100000000',
        stopMicros: null,
        exitReferenceMicros: null,
        openedAt: '2026-12-18T15:40:01.000Z',
        terminalAt: '2026-12-18T15:40:02.000Z',
        protective: false,
      },
      {
        id: 'os1-tp',
        entryId: 's1',
        parentId: 'os1-in',
        symbol: 'AAPL',
        side: Buy,
        type: OrderType.Limit,
        status: OrderStatus.Canceled,
        quantityAtoms: String(40n * 1_000_000_000n),
        limitMicros: '99949800',
        stopMicros: null,
        exitReferenceMicros: '99949800',
        openedAt: '2026-12-18T15:40:02.000Z',
        terminalAt: '2026-12-18T15:50:00.000Z',
        protective: true,
      },
      {
        id: 'os1-sl',
        entryId: 's1',
        parentId: 'os1-in',
        symbol: 'AAPL',
        side: Buy,
        type: OrderType.StopLimit,
        status: OrderStatus.Filled,
        quantityAtoms: String(40n * 1_000_000_000n),
        limitMicros: '101050000',
        stopMicros: '101000000',
        exitReferenceMicros: '101000000',
        openedAt: '2026-12-18T15:40:02.000Z',
        terminalAt: '2026-12-18T15:50:00.000Z',
        protective: true,
      },
    ],
    fills: [
      fill('fs1-in', 'os1-in', 'AAPL', '2026-12-18T15:40:02.000Z', Sell, 40, 100, 0),
      fill('fs1-out', 'os1-sl', 'AAPL', '2026-12-18T15:50:00.000Z', Buy, 40, 101, -40),
    ],
  }
  const shortClocks = {
    strategyProtocol: jevPrograms.JEV_V50.strategyProtocol,
    nextOpen,
    available: new Map(shortSession.fills.map((f) => [f.id, f.at])),
    decisions: new Map([['s1', '2026-12-18T15:40:00.000Z']]),
  }
  const day = measureV51Shadow('paper-account-1', shortSession, episodesOf(shortSession), shortClocks)
  expect(day?.paired.skipped).toBe(1)
  expect(day?.byGate.find((row) => row.gate === 'RR_EXCLUDED')?.count).toBe(1)
})

test('measureV51Shadow applies 60m cutoff on 210m early-close sessions and omits midday diagnostics', () => {
  const earlyCloseSession: AuditSession = {
    ...baseSession,
    calendar: { openAt: '2026-12-18T14:30:00.000Z', closeAt: '2026-12-18T18:00:00.000Z' },
    entries: [makeEntry('ec1', 'NVDA', Buy, 50, 100), makeEntry('ec2', 'MSFT', Buy, 25, 100)],
    orders: [
      orders[0]!,
      { ...orders[1]!, openedAt: '2026-12-18T16:59:02.000Z', terminalAt: '2026-12-18T17:10:00.000Z' },
      { ...orders[2]!, openedAt: '2026-12-18T16:59:02.000Z', terminalAt: '2026-12-18T17:10:00.000Z' },
      {
        id: 'ec2-in',
        entryId: 'ec2',
        parentId: null,
        symbol: 'MSFT',
        side: Buy,
        type: OrderType.Limit,
        status: OrderStatus.Filled,
        quantityAtoms: String(25n * 1_000_000_000n),
        limitMicros: '100000000',
        stopMicros: null,
        exitReferenceMicros: null,
        openedAt: '2026-12-18T17:00:01.000Z',
        terminalAt: '2026-12-18T17:00:02.000Z',
        protective: false,
      },
      {
        id: 'ec2-tp',
        entryId: 'ec2',
        parentId: 'ec2-in',
        symbol: 'MSFT',
        side: Sell,
        type: OrderType.Limit,
        status: OrderStatus.Filled,
        quantityAtoms: String(25n * 1_000_000_000n),
        limitMicros: '100200000',
        stopMicros: null,
        exitReferenceMicros: '100200000',
        openedAt: '2026-12-18T17:00:02.000Z',
        terminalAt: '2026-12-18T17:15:00.000Z',
        protective: true,
      },
      {
        id: 'ec2-sl',
        entryId: 'ec2',
        parentId: 'ec2-in',
        symbol: 'MSFT',
        side: Sell,
        type: OrderType.StopLimit,
        status: OrderStatus.Canceled,
        quantityAtoms: String(25n * 1_000_000_000n),
        limitMicros: '98950000',
        stopMicros: '99000000',
        exitReferenceMicros: '99000000',
        openedAt: '2026-12-18T17:00:02.000Z',
        terminalAt: '2026-12-18T17:15:00.000Z',
        protective: true,
      },
    ].map((order) =>
      order.id === 'o1-in'
        ? { ...order, entryId: 'ec1', openedAt: '2026-12-18T16:59:01.000Z', terminalAt: '2026-12-18T16:59:02.000Z' }
        : order.id === 'o1-tp' || order.id === 'o1-sl'
          ? { ...order, entryId: 'ec1' }
          : order,
    ),
    fills: [
      fill('fec1-in', 'o1-in', 'NVDA', '2026-12-18T16:59:02.000Z', Buy, 50, 100, 0),
      fill('fec1-out', 'o1-tp', 'NVDA', '2026-12-18T17:10:00.000Z', Sell, 50, 100.2, 10),
      fill('fec2-in', 'ec2-in', 'MSFT', '2026-12-18T17:00:02.000Z', Buy, 25, 100, 0),
      fill('fec2-out', 'ec2-tp', 'MSFT', '2026-12-18T17:15:00.000Z', Sell, 25, 100.2, 5),
    ],
  }
  const earlyClocks = {
    strategyProtocol: jevPrograms.JEV_V50.strategyProtocol,
    nextOpen,
    available: new Map(earlyCloseSession.fills.map((f) => [f.id, f.at])),
    decisions: new Map([
      ['ec1', '2026-12-18T16:59:00.000Z'],
      ['ec2', '2026-12-18T17:00:00.000Z'],
    ]),
  }
  const day = measureV51Shadow('paper-account-1', earlyCloseSession, episodesOf(earlyCloseSession), earlyClocks)
  expect(day?.paired.skipped).toBe(1)
  expect(day?.byGate.find((row) => row.gate === 'PRE_CLOSE_60M_CUTOFF')?.count).toBe(1)
  expect(day?.middayWindow.retainedEntries).toBe(0)
})

test('v51ShadowPolicy and learnV51Shadow report disclose episode-filter-only scope', () => {
  const day = measureV51Shadow('paper-account-1', baseSession, episodesOf(baseSession), clocks)!
  const learned = learnV51Shadow(null, day, '2026-12-18T21:25:00.000Z', 'a'.repeat(40))!
  expect(v51ShadowPolicy.evaluationScope).toBe('observed-control-episode-filter-only')
  expect(v51ShadowPolicy.simulatesReplacementEntries).toBe(false)
  expect(v51ShadowPolicy.simulatesStopCollarFills).toBe(false)
  expect(learned.report.evaluationScope).toBe('observed-control-episode-filter-only')
  expect(learned.report.simulatesReplacementEntries).toBe(false)
  expect(learned.report.simulatesStopCollarFills).toBe(false)
})

test('measureV51Shadow prefers pre-selection planEntryLimitMicros over post-selection order limit for RR_EXCLUDED', () => {
  const adjustedSession: AuditSession = {
    ...baseSession,
    entries: baseSession.entries.map((entry) =>
      entry.id === 'e1' ? { ...entry, planEntryLimitMicros: '100000000' } : entry,
    ),
    orders: baseSession.orders.map((order) => (order.id === 'o1-in' ? { ...order, limitMicros: '99850000' } : order)),
  }
  const day = measureV51Shadow('paper-account-1', adjustedSession, episodesOf(adjustedSession), clocks)
  expect(day).not.toBeNull()
  // baseSession already has 1 RR_EXCLUDED episode (e2); e1 stays admitted via planEntryLimitMicros=100.00.
  expect(day!.byGate.find((g) => g.gate === 'RR_EXCLUDED')?.count).toBe(1)
  const legacySession: AuditSession = {
    ...adjustedSession,
    entries: adjustedSession.entries.map(({ planEntryLimitMicros: _omitted, ...rest }) => rest),
  }
  const legacyDay = measureV51Shadow('paper-account-1', legacySession, episodesOf(legacySession), clocks)
  expect(legacyDay!.byGate.find((g) => g.gate === 'RR_EXCLUDED')?.count).toBe(2)
})
