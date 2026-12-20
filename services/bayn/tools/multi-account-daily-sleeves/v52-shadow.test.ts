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
  // e1 (10:05 ET / 15:05Z, NVDA): valid morning trade (~0.19R) -> KEPT (+$10)
  // e2 (10:40 ET / 15:40Z, MU): excluded symbol MU -> SKIPPED by EXCLUDED_SYMBOL (-$60)
  // e3 (12:05 ET / 17:05Z, MSFT): afternoon entry (>= 12:00 ET / T-240m) -> SKIPPED by PRE_CLOSE_240M_CUTOFF (-$25)
  const entries: AuditEntry[] = [
    makeEntry('e1', 'NVDA', Buy, 50, 100),
    makeEntry('e2', 'MU', Buy, 60, 100),
    makeEntry('e3', 'MSFT', Buy, 25, 100),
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
      id: 'o2-tp',
      entryId: 'e2',
      parentId: 'o2-in',
      symbol: 'MU',
      side: Sell,
      type: OrderType.Limit,
      status: OrderStatus.Canceled,
      quantityAtoms: String(60n * 1_000_000_000n),
      limitMicros: '100200000',
      stopMicros: null,
      exitReferenceMicros: '100200000',
      openedAt: '2026-12-18T15:40:02.000Z',
      terminalAt: '2026-12-18T16:00:00.000Z',
      protective: true,
    },
    {
      id: 'o2-sl',
      entryId: 'e2',
      parentId: 'o2-in',
      symbol: 'MU',
      side: Sell,
      type: OrderType.StopLimit,
      status: OrderStatus.Filled,
      quantityAtoms: String(60n * 1_000_000_000n),
      limitMicros: '98950000',
      stopMicros: '99000000',
      exitReferenceMicros: '99000000',
      openedAt: '2026-12-18T15:40:02.000Z',
      terminalAt: '2026-12-18T16:00:00.000Z',
      protective: true,
    },
    {
      id: 'o3-in',
      entryId: 'e3',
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
      id: 'o3-tp',
      entryId: 'e3',
      parentId: 'o3-in',
      symbol: 'MSFT',
      side: Sell,
      type: OrderType.Limit,
      status: OrderStatus.Canceled,
      quantityAtoms: String(25n * 1_000_000_000n),
      limitMicros: '100200000',
      stopMicros: null,
      exitReferenceMicros: '100200000',
      openedAt: '2026-12-18T17:05:02.000Z',
      terminalAt: '2026-12-18T17:20:00.000Z',
      protective: true,
    },
    {
      id: 'o3-sl',
      entryId: 'e3',
      parentId: 'o3-in',
      symbol: 'MSFT',
      side: Sell,
      type: OrderType.StopLimit,
      status: OrderStatus.Filled,
      quantityAtoms: String(25n * 1_000_000_000n),
      limitMicros: '98950000',
      stopMicros: '99000000',
      exitReferenceMicros: '99000000',
      openedAt: '2026-12-18T17:05:02.000Z',
      terminalAt: '2026-12-18T17:20:00.000Z',
      protective: true,
    },
  ]
  const fills: AuditFill[] = [
    fill('f1-in', 'o1-in', 'NVDA', '2026-12-18T15:05:02.000Z', Buy, 50, 100, 0),
    fill('f1-out', 'o1-tp', 'NVDA', '2026-12-18T15:20:00.000Z', Sell, 50, 100.2, 10),
    fill('f2-in', 'o2-in', 'MU', '2026-12-18T15:40:02.000Z', Buy, 60, 100, 0),
    fill('f2-out', 'o2-sl', 'MU', '2026-12-18T16:00:00.000Z', Sell, 60, 99, -60),
    fill('f3-in', 'o3-in', 'MSFT', '2026-12-18T17:05:02.000Z', Buy, 25, 100, 0),
    fill('f3-out', 'o3-sl', 'MSFT', '2026-12-18T17:20:00.000Z', Sell, 25, 99, -25),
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
      ['e2', '2026-12-18T15:40:00.000Z'],
      ['e3', '2026-12-18T17:05:00.000Z'],
    ]),
  }
}

test('measureV52Shadow and learnV52Shadow evaluate v52 gates and disclose episode-filter-only scope', () => {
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
  expect(day!.episodes).toBe(3)
  expect(day!.paired.skipped).toBe(2)
  expect(day!.paired.controlMicros).toBe('-75000000')
  expect(day!.paired.shadowMicros).toBe('10000000')
  expect(day!.paired.deltaMicros).toBe('85000000')
  expect(day!.morningWindow.retainedEntries).toBe(1)
  expect(day!.byGate.find((g) => g.gate === 'PRE_CLOSE_240M_CUTOFF')?.count).toBe(1)
  expect(day!.byGate.find((g) => g.gate === 'EXCLUDED_SYMBOL')?.count).toBe(1)

  const learned = learnV52Shadow(null, day!, '2026-12-18T22:00:00.000Z', 'rev-1')
  expect(learned).not.toBeNull()
  expect(learned!.report.policyHash).toBe(v52ShadowPolicy.hash)
  expect(learned!.report.candidateSchemaVersion).toBe('bayn.jev.protocol.v52')
  expect(learned!.report.evaluationScope).toBe('observed-control-episode-filter-only')
  expect(learned!.report.simulatesMultiSlotConcurrency).toBe(false)
})
