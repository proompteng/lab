import { expect, test } from 'bun:test'

import { OrderSide, OrderStatus, OrderType } from '@/src/execution/contracts'
import type { AuditEntry, AuditFill, AuditOrder, AuditSession } from '@/tools/reports/live-profitability/evidence'
import {
  analyzeProfitability,
  type ClosedEpisode,
} from '@/tools/reports/live-profitability/live-profitability-audit-core'
import { jevPrograms } from '@/tools/reports/scorecard/jev-cohort'

import { learnV52Shadow, measureV52Shadow, v52ShadowPolicy } from './v52-shadow'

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

const buildSession = (): { session: AuditSession; decisions: Map<string, string> } => {
  // e1 (10:05 ET / 15:05Z, NVDA): valid morning trade (50bp stop, 12bp target, ~0.22R) -> KEPT (+$6)
  // e2 (10:25 ET / 15:25Z, MU): valid wide-stop MU breakout (100bp stop, 65bp target, >=0.50R at both 5bp and 20bp collar) -> KEPT (+$32.50, zero ticker blacklist!)
  // e3 (10:40 ET / 15:40Z, MU): wide-stop penny-picker (120bp stop >= 75bp, 25bp target -> ~0.20R < 0.50R) -> SKIPPED by RR_EXCLUDED (-$72)
  // e4 (10:55 ET / 15:55Z, CRDO): non-v52 symbol -> SKIPPED by EXCLUDED_SYMBOL (-$15)
  // e5 (12:05 ET / 17:05Z, MSFT): afternoon entry (>= 12:00 ET / T-240m) -> SKIPPED by PRE_CLOSE_240M_CUTOFF (-$25)
  const entries: AuditEntry[] = [
    makeEntry('e1', 'NVDA', Buy, 50, 100),
    makeEntry('e2', 'MU', Buy, 50, 100),
    makeEntry('e3', 'MU', Buy, 60, 100),
    makeEntry('e4', 'CRDO', Buy, 50, 100),
    makeEntry('e5', 'MSFT', Buy, 25, 100),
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
      limitMicros: '100120000',
      stopMicros: null,
      exitReferenceMicros: '100120000',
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
      limitMicros: '99450000',
      stopMicros: '99500000',
      exitReferenceMicros: '99500000',
      openedAt: '2026-12-18T15:05:02.000Z',
      terminalAt: '2026-12-18T15:20:00.000Z',
      protective: true,
    },
    {
      id: 'o2-in',
      entryId: 'e2',
      parentId: null,
      symbol: 'MU',
      side: Buy,
      type: OrderType.Limit,
      status: OrderStatus.Filled,
      quantityAtoms: String(50n * 1_000_000_000n),
      limitMicros: '100000000',
      stopMicros: null,
      exitReferenceMicros: null,
      openedAt: '2026-12-18T15:25:01.000Z',
      terminalAt: '2026-12-18T15:25:02.000Z',
      protective: false,
    },
    {
      id: 'o2-tp',
      entryId: 'e2',
      parentId: 'o2-in',
      symbol: 'MU',
      side: Sell,
      type: OrderType.Limit,
      status: OrderStatus.Filled,
      quantityAtoms: String(50n * 1_000_000_000n),
      limitMicros: '100650000',
      stopMicros: null,
      exitReferenceMicros: '100650000',
      openedAt: '2026-12-18T15:25:02.000Z',
      terminalAt: '2026-12-18T15:35:00.000Z',
      protective: true,
    },
    {
      id: 'o2-sl',
      entryId: 'e2',
      parentId: 'o2-in',
      symbol: 'MU',
      side: Sell,
      type: OrderType.StopLimit,
      status: OrderStatus.Canceled,
      quantityAtoms: String(50n * 1_000_000_000n),
      limitMicros: '98950000',
      stopMicros: '99000000',
      exitReferenceMicros: '99000000',
      openedAt: '2026-12-18T15:25:02.000Z',
      terminalAt: '2026-12-18T15:35:00.000Z',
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
      openedAt: '2026-12-18T15:40:01.000Z',
      terminalAt: '2026-12-18T15:40:02.000Z',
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
      limitMicros: '100250000',
      stopMicros: null,
      exitReferenceMicros: '100250000',
      openedAt: '2026-12-18T15:40:02.000Z',
      terminalAt: '2026-12-18T15:52:00.000Z',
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
      limitMicros: '98750000',
      stopMicros: '98800000',
      exitReferenceMicros: '98800000',
      openedAt: '2026-12-18T15:40:02.000Z',
      terminalAt: '2026-12-18T15:52:00.000Z',
      protective: true,
    },
    {
      id: 'o4-in',
      entryId: 'e4',
      parentId: null,
      symbol: 'CRDO',
      side: Buy,
      type: OrderType.Limit,
      status: OrderStatus.Filled,
      quantityAtoms: String(50n * 1_000_000_000n),
      limitMicros: '100000000',
      stopMicros: null,
      exitReferenceMicros: null,
      openedAt: '2026-12-18T15:55:01.000Z',
      terminalAt: '2026-12-18T15:55:02.000Z',
      protective: false,
    },
    {
      id: 'o4-tp',
      entryId: 'e4',
      parentId: 'o4-in',
      symbol: 'CRDO',
      side: Sell,
      type: OrderType.Limit,
      status: OrderStatus.Canceled,
      quantityAtoms: String(50n * 1_000_000_000n),
      limitMicros: '100120000',
      stopMicros: null,
      exitReferenceMicros: '100120000',
      openedAt: '2026-12-18T15:55:02.000Z',
      terminalAt: '2026-12-18T16:05:00.000Z',
      protective: true,
    },
    {
      id: 'o4-sl',
      entryId: 'e4',
      parentId: 'o4-in',
      symbol: 'CRDO',
      side: Sell,
      type: OrderType.StopLimit,
      status: OrderStatus.Filled,
      quantityAtoms: String(50n * 1_000_000_000n),
      limitMicros: '99350000',
      stopMicros: '99400000',
      exitReferenceMicros: '99400000',
      openedAt: '2026-12-18T15:55:02.000Z',
      terminalAt: '2026-12-18T16:05:00.000Z',
      protective: true,
    },
    {
      id: 'o5-in',
      entryId: 'e5',
      parentId: null,
      symbol: 'MSFT',
      side: Buy,
      type: OrderType.Limit,
      status: OrderStatus.Filled,
      quantityAtoms: String(25n * 1_000_000_000n),
      limitMicros: '100000000',
      stopMicros: null,
      exitReferenceMicros: null,
      openedAt: '2026-12-18T17:05:01.000Z',
      terminalAt: '2026-12-18T17:05:02.000Z',
      protective: false,
    },
    {
      id: 'o5-tp',
      entryId: 'e5',
      parentId: 'o5-in',
      symbol: 'MSFT',
      side: Sell,
      type: OrderType.Limit,
      status: OrderStatus.Canceled,
      quantityAtoms: String(25n * 1_000_000_000n),
      limitMicros: '100120000',
      stopMicros: null,
      exitReferenceMicros: '100120000',
      openedAt: '2026-12-18T17:05:02.000Z',
      terminalAt: '2026-12-18T17:20:00.000Z',
      protective: true,
    },
    {
      id: 'o5-sl',
      entryId: 'e5',
      parentId: 'o5-in',
      symbol: 'MSFT',
      side: Sell,
      type: OrderType.StopLimit,
      status: OrderStatus.Filled,
      quantityAtoms: String(25n * 1_000_000_000n),
      limitMicros: '99450000',
      stopMicros: '99500000',
      exitReferenceMicros: '99500000',
      openedAt: '2026-12-18T17:05:02.000Z',
      terminalAt: '2026-12-18T17:20:00.000Z',
      protective: true,
    },
  ]
  const fills: AuditFill[] = [
    fill('f1-in', 'o1-in', 'NVDA', '2026-12-18T15:05:02.000Z', Buy, 50, 100, 0),
    fill('f1-out', 'o1-tp', 'NVDA', '2026-12-18T15:20:00.000Z', Sell, 50, 100.12, 6),
    fill('f2-in', 'o2-in', 'MU', '2026-12-18T15:25:02.000Z', Buy, 50, 100, 0),
    fill('f2-out', 'o2-tp', 'MU', '2026-12-18T15:35:00.000Z', Sell, 50, 100.65, 32.5),
    fill('f3-in', 'o3-in', 'MU', '2026-12-18T15:40:02.000Z', Buy, 60, 100, 0),
    fill('f3-out', 'o3-sl', 'MU', '2026-12-18T15:52:00.000Z', Sell, 60, 98.8, -72),
    fill('f4-in', 'o4-in', 'CRDO', '2026-12-18T15:55:02.000Z', Buy, 50, 100, 0),
    fill('f4-out', 'o4-sl', 'CRDO', '2026-12-18T16:05:00.000Z', Sell, 50, 99.7, -15),
    fill('f5-in', 'o5-in', 'MSFT', '2026-12-18T17:05:02.000Z', Buy, 25, 100, 0),
    fill('f5-out', 'o5-sl', 'MSFT', '2026-12-18T17:20:00.000Z', Sell, 25, 99, -25),
  ]
  return {
    session: {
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
      postedFeeDebitMicros: '0',
      pendingFees: 0,
      missingFillEvents: 0,
      unverifiedDecisions: 0,
    },
    decisions: new Map([
      ['e1', '2026-12-18T15:05:00.000Z'],
      ['e2', '2026-12-18T15:25:00.000Z'],
      ['e3', '2026-12-18T15:40:00.000Z'],
      ['e4', '2026-12-18T15:55:00.000Z'],
      ['e5', '2026-12-18T17:05:00.000Z'],
    ]),
  }
}

test('measureV52Shadow and learnV52Shadow evaluate generalized v52 gates with MU retained and disclose episode-filter-only scope', () => {
  const { session, decisions } = buildSession()
  const episodes: ClosedEpisode[] = []
  analyzeProfitability({ schemaVersion: 'bayn.live-profitability-evidence.v3', sessions: [session] }, (ep) =>
    episodes.push(ep),
  )
  const available = new Map(session.fills.map((f) => [f.id, f.at]))
  const day = measureV52Shadow('acct-1', session, episodes, {
    strategyProtocol: jevPrograms.JEV_V50.strategyProtocol,
    available,
    decisions,
    nextOpen,
  })
  expect(day).not.toBeNull()
  expect(day!.episodes).toBe(5)
  expect(day!.paired.skipped).toBe(3)
  expect(day!.paired.controlMicros).toBe('-73500000')
  expect(day!.paired.shadowMicros).toBe('38500000')
  expect(day!.paired.deltaMicros).toBe('112000000')
  expect(day!.morningWindow.retainedEntries).toBe(2)
  expect(day!.byGate.find((g) => g.gate === 'RR_EXCLUDED')?.count).toBe(1)
  expect(day!.byGate.find((g) => g.gate === 'PRE_CLOSE_240M_CUTOFF')?.count).toBe(1)
  expect(day!.byGate.find((g) => g.gate === 'EXCLUDED_SYMBOL')?.count).toBe(1)

  const learned = learnV52Shadow(null, day!, '2026-12-18T22:00:00.000Z', 'rev-1')
  expect(learned).not.toBeNull()
  expect(learned!.report.policyHash).toBe(v52ShadowPolicy.hash)
  expect(learned!.report.candidateSchemaVersion).toBe('bayn.jev.protocol.v52')
  expect(learned!.report.evaluationScope).toBe('observed-control-episode-filter-only')
  expect(learned!.report.simulatesMultiSlotConcurrency).toBe(false)
})

test('measureV52Shadow evaluates RR_EXCLUDED using pre-selection planEntryLimitMicros instead of post-selection order limit', () => {
  const { session, decisions } = buildSession()
  // e1 has stop=99.50, target=100.12 (target=+12bp >= 10bp, R:R ~2180 bps < 2500 bps -> ADMITTED when planEntryLimit=100.00).
  // Suppose post-selection order limit shifted to 99.95 (reward=0.17, risk=0.45 => ~3400 bps -> inside [2500, 5000) dead zone!).
  // With planEntryLimitMicros='100000000' present, v52Shadow MUST use 100.00 (ADMIT), not 99.95 (FALSE SKIP).
  const adjustedSession: AuditSession = {
    ...session,
    entries: session.entries.map((entry) =>
      entry.id === 'e1' ? { ...entry, planEntryLimitMicros: '100000000' } : entry,
    ),
    orders: session.orders.map((order) => (order.id === 'o1-in' ? { ...order, limitMicros: '99950000' } : order)),
  }
  const episodes: ClosedEpisode[] = []
  analyzeProfitability({ schemaVersion: 'bayn.live-profitability-evidence.v3', sessions: [adjustedSession] }, (ep) =>
    episodes.push(ep),
  )
  const available = new Map(adjustedSession.fills.map((f) => [f.id, f.at]))
  const day = measureV52Shadow('acct-1', adjustedSession, episodes, {
    strategyProtocol: jevPrograms.JEV_V50.strategyProtocol,
    available,
    decisions,
    nextOpen,
  })
  expect(day).not.toBeNull()
  // Base fixture already has 1 RR_EXCLUDED episode (e3); e1 stays admitted via planEntryLimitMicros=100.00.
  expect(day!.byGate.find((g) => g.gate === 'RR_EXCLUDED')?.count).toBe(1)
  expect(day!.morningWindow.retainedEntries).toBe(2)

  // Confirm without planEntryLimitMicros (legacy fallback to order.limitMicros=99.95) e1 is falsely RR_EXCLUDED:
  const legacySession: AuditSession = {
    ...adjustedSession,
    entries: adjustedSession.entries.map(({ planEntryLimitMicros: _omitted, ...rest }) => rest),
  }
  const legacyEpisodes: ClosedEpisode[] = []
  analyzeProfitability({ schemaVersion: 'bayn.live-profitability-evidence.v3', sessions: [legacySession] }, (ep) =>
    legacyEpisodes.push(ep),
  )
  const legacyDay = measureV52Shadow('acct-1', legacySession, legacyEpisodes, {
    strategyProtocol: jevPrograms.JEV_V50.strategyProtocol,
    available,
    decisions,
    nextOpen,
  })
  expect(legacyDay!.byGate.find((g) => g.gate === 'RR_EXCLUDED')?.count).toBe(2)
  expect(legacyDay!.morningWindow.retainedEntries).toBe(1)
})

test('measureV52Shadow enforces v52 20bp protective stop-limit collar on wide stops (>=75bp)', () => {
  const { session, decisions } = buildSession()
  // Target 100.55 on 100bp stop (stop=99.00, 5bp collar=98.95 -> ~0.52R >= 0.50R,
  // but actual 20bp collar=98.80 -> ~0.46R < 0.50R -> MUST be RR_EXCLUDED!).
  const wideCollarSession: AuditSession = {
    ...session,
    orders: session.orders.map((order) =>
      order.id === 'o2-tp' ? { ...order, limitMicros: '100550000', exitReferenceMicros: '100550000' } : order,
    ),
  }
  const episodes: ClosedEpisode[] = []
  analyzeProfitability({ schemaVersion: 'bayn.live-profitability-evidence.v3', sessions: [wideCollarSession] }, (ep) =>
    episodes.push(ep),
  )
  const available = new Map(wideCollarSession.fills.map((f) => [f.id, f.at]))
  const day = measureV52Shadow('acct-1', wideCollarSession, episodes, {
    strategyProtocol: jevPrograms.JEV_V50.strategyProtocol,
    available,
    decisions,
    nextOpen,
  })
  expect(day).not.toBeNull()
  expect(day!.byGate.find((g) => g.gate === 'RR_EXCLUDED')?.count).toBe(2)
  expect(day!.morningWindow.retainedEntries).toBe(1)
})
