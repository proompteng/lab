import { expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { ConfigProvider, Console, Effect, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { FetchHttpClient, HttpClientResponse } from 'effect/http'
import { sipTopics } from '@/src/market-data/sip/provenance'
import { sipUniverse } from '@/src/market-data/sip/universe'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { HttpClient } from 'effect/http'
import { scorePaperDay } from '@/tools/multi-account-daily-sleeves/paper-results'
import { Gate } from '@/tools/reports/scorecard/multi-horizon-scorecard-core'
import { AuditReceipt } from '@/tools/reports/scorecard/multi-horizon-scorecard-receipts'
import { OrderSide, OrderStatus, OrderType, TerminalOutcome } from '@/src/execution/contracts'
import { defaultSessionReentryPolicyHash } from '@/src/jev/session-reentry-policy'
import { v59P2SingleLegSelectionPolicyHash } from '@/src/jev/v59-xenon-jev-questions'
import { strictParseOptions } from '@/src/schemas'
import { IntradayAlphaPhase } from '@/src/strategy/intraday-alpha/constants'
import { parseAuditArguments, runAudit } from '@/tools/reports/live-profitability/audit-bayn-live-profitability'
import { analyzeProfitability, paperTouch } from '@/tools/reports/live-profitability/live-profitability-audit-core'
import { AuditInput, EntrySkipReason, decodeAuditInput } from '@/tools/reports/live-profitability/evidence'
import { renderAuditJson, renderAuditMarkdown } from '@/tools/reports/live-profitability/render'

type Session = typeof AuditInput.fields.sessions.value.Type
type Order = Session['orders'][number]
type Fill = Session['fills'][number]
const iex = (symbol: string, at: string, bidMicros: string, askMicros: string | null) => ({
  symbol,
  at,
  feed: 'iex' as const,
  bidMicros,
  askMicros,
  bidShares: 100,
  askShares: askMicros === null ? 0 : 100,
})
const blackFriday = '2026-11-27'
const monday = '2026-11-30'
const at = (time: string, date = blackFriday) => `${date}T${time}:00.000Z`
const pass = (time: string, id = 'healthy') => ({
  id,
  at: time,
  noAdmissibleCut: false,
  closeMarketDataUnavailable: false,
  closeWindowExpired: false,
})
const session = {
  date: blackFriday,
  dayStartAt: at('05:00'),
  asOf: at('21:30'),
  calendar: { openAt: at('14:30'), closeAt: at('18:00') },
  expectedSession: null,
  openingEquityMicros: '100000000000',
  openingPositions: [],
  positionMarks: [],
  reconciliation: {
    at: at('21:10'),
    positionsAt: at('21:09'),
    exact: true,
    coversActivity: true,
    positionCount: 0,
    positions: [],
  },
  entries: [],
  orders: [],
  fills: [],
  controller: [pass(at('15:00'))],
  market: { bars: [], quotes: [] },
  postedFeeDebitMicros: '0',
  pendingFees: 0,
  missingFillEvents: 0,
  unverifiedDecisions: 0,
} satisfies Session

const wrap = (...sessions: Session[]): AuditInput => ({
  schemaVersion: 'bayn.live-profitability-evidence.v3',
  sessions,
})
const audited = (fixture: Session) => {
  const decoded = Schema.decodeUnknownSync(AuditInput)(wrap(fixture))
  const [score] = analyzeProfitability(decoded).sessions
  if (score === undefined) throw new Error('Expected session score')
  return score
}
const atoms = (shares: number) => (BigInt(shares) * 1_000_000_000n).toString()
const order = (partial: Partial<Order>): Order => ({
  id: 'entry',
  entryId: 'entry',
  parentId: null,
  symbol: 'QQQ',
  side: OrderSide.Buy,
  type: OrderType.Limit,
  status: OrderStatus.Filled,
  quantityAtoms: atoms(10),
  limitMicros: '100020000',
  stopMicros: null,
  exitReferenceMicros: null,
  openedAt: at('15:00'),
  terminalAt: at('15:01'),
  protective: false,
  ...partial,
})
const fill = (partial: Partial<Fill>): Fill => ({
  id: 'fill',
  orderId: 'entry',
  symbol: 'QQQ',
  side: OrderSide.Buy,
  at: at('15:01'),
  quantityAtoms: atoms(10),
  priceAtoms: '100010000000',
  feeMicros: '20000',
  realizedMicros: '0',
  ...partial,
})

const googlBracketFailure: Session = {
  ...session,
  entries: [
    {
      id: 'googl-entry',
      sleeve: IntradayAlphaPhase.MorningOrb,
      symbol: 'GOOGL',
      side: OrderSide.Sell,
      quantityAtoms: atoms(103),
      signalMicros: '271080000',
      referenceMicros: '271080000',
      holdMinutes: 60,
    },
  ],
  orders: [
    order({
      id: 'googl-sell',
      entryId: 'googl-entry',
      symbol: 'GOOGL',
      side: OrderSide.Sell,
      quantityAtoms: atoms(103),
      limitMicros: '270810000',
      openedAt: '2026-11-27T15:02:08.000Z',
      terminalAt: '2026-11-27T15:02:09.000Z',
    }),
    order({
      id: 'googl-stop',
      entryId: 'googl-entry',
      parentId: 'googl-sell',
      symbol: 'GOOGL',
      type: OrderType.StopLimit,
      status: OrderStatus.Canceled,
      quantityAtoms: atoms(103),
      stopMicros: '275310000',
      limitMicros: '275580000',
      exitReferenceMicros: '275310000',
      openedAt: '2026-11-27T15:02:09.000Z',
      terminalAt: '2026-11-27T18:01:35.000Z',
      protective: true,
    }),
  ],
  fills: [
    fill({
      id: 'googl-fill',
      orderId: 'googl-sell',
      symbol: 'GOOGL',
      side: OrderSide.Sell,
      quantityAtoms: atoms(103),
      at: '2026-11-27T15:02:09.000Z',
      priceAtoms: '271025500000',
    }),
  ],
  positionMarks: [
    {
      symbol: 'GOOGL',
      at: '2026-11-27T18:01:34.000Z',
      quantityAtoms: atoms(-103),
      priceMicros: '275880000',
    },
  ],
  reconciliation: {
    ...session.reconciliation,
    positionCount: 1,
    positions: [{ symbol: 'GOOGL', quantityAtoms: atoms(-103), unrealizedMicros: '-500013500' }],
  },
  controller: [
    ...Array.from({ length: 354 }, (_, i) => ({
      id: `cut:${i}`,
      at: new Date(Date.parse('2026-11-27T15:02:21.000Z') + Math.floor((i * 10_739_000) / 353)).toISOString(),
      noAdmissibleCut: true,
      closeMarketDataUnavailable: false,
      closeWindowExpired: false,
    })),
    ...Array.from({ length: 5_548 }, (_, i) => ({
      id: `close:${i}`,
      at: new Date(Date.parse('2026-11-27T18:02:03.190Z') + Math.floor((i * 9_111_092) / 5_547)).toISOString(),
      noAdmissibleCut: false,
      closeMarketDataUnavailable: true,
      closeWindowExpired: false,
    })),
  ],
}

const healthy: Session = {
  ...session,
  entries: ['QQQ', 'SMH'].map((symbol) => ({
    id: symbol,
    sleeve: IntradayAlphaPhase.NoiseAreaTrend,
    symbol,
    side: OrderSide.Buy,
    quantityAtoms: atoms(10),
    signalMicros: '100000000',
    referenceMicros: '100005000',
    holdMinutes: 65,
  })),
  orders: ['QQQ', 'SMH'].flatMap((symbol) => [
    order({ id: `${symbol}-entry`, entryId: symbol, symbol }),
    order({
      id: `${symbol}-exit`,
      entryId: null,
      symbol,
      side: OrderSide.Sell,
      openedAt: at('15:30'),
      terminalAt: at('15:31'),
      limitMicros: '101980000',
      exitReferenceMicros: '102000000',
    }),
  ]),
  fills: ['QQQ', 'SMH'].flatMap((symbol) => [
    fill({
      id: `${symbol}-in-half-a`,
      orderId: `${symbol}-entry`,
      symbol,
      quantityAtoms: atoms(5),
      priceAtoms: '100005000000',
    }),
    fill({
      id: `${symbol}-in-half-b`,
      orderId: `${symbol}-entry`,
      symbol,
      quantityAtoms: atoms(5),
      priceAtoms: '100015000000',
    }),
    fill({
      id: `${symbol}-out`,
      orderId: `${symbol}-exit`,
      symbol,
      side: OrderSide.Sell,
      at: at('15:31'),
      priceAtoms: '101995000000',
      realizedMicros: '19850000',
    }),
  ]),
  postedFeeDebitMicros: '50000',
  market: {
    quotes: [],
    bars: [
      { symbol: 'QQQ', at: at('15:00'), feed: 'iex', closeMicros: '100020000' },
      { symbol: 'QQQ', at: at('15:00'), feed: 'sip', closeMicros: '100000000' },
      { symbol: 'QQQ', at: at('15:01'), feed: 'iex', closeMicros: '99990000' },
      { symbol: 'QQQ', at: at('15:01'), feed: 'sip', closeMicros: '100000000' },
      { symbol: 'SMH', at: at('15:00'), feed: 'iex', closeMicros: '100010000' },
    ],
  },
}

test('Black Friday: catches the GOOGL short gap-through, controller storm, timed exit, half-day close and stranded P&L', () => {
  const report = audited(googlBracketFailure)
  expect(report.verdict).toBe('FAIL')
  expect(report.controller).toMatchObject({ noAdmissibleCut: 354, closeMarketDataUnavailable: 5_548 })
  expect(report.entries[0]).toMatchObject({ fullyFilled: true })
  expect(report.entries[0]?.versusSignalBps).toBeCloseTo(2.01, 2)
  expect(report.entries[0]?.versusReferenceBps).toBeCloseTo(2.01, 2)
  expect(report.entries[0]?.versusLimitBps).toBeLessThan(0)
  expect(report.metrics).toMatchObject({
    entryFillRate: 1,
    observedStopCrosses: 1,
    stopLimitFillRate: 0,
    gapThroughIncidents: 1,
  })
  expect(report.protectiveStops[0]).toMatchObject({
    stopMicros: '275310000',
    limitMicros: '275580000',
    gapThrough: { source: 'POSITION_MARK', markPriceMicros: '275880000' },
  })
  expect(report.alerts).toEqual([
    'NO_ADMISSIBLE_CUT',
    'CLOSE_MARKET_DATA_UNAVAILABLE',
    'STOP_LIMIT_GAP_THROUGH',
    'MISSED_TIMED_EXIT',
    'REGULAR_CLOSE_BREACH',
    'NON_FLAT_EOD',
  ])
  expect(report.timedExitBreaches).toMatchObject([{ symbol: 'GOOGL', dueAt: '2026-11-27T16:02:09.000Z', flatAt: null }])
  expect(report.regularCloseBreaches).toMatchObject([{ symbol: 'GOOGL', regularCloseQuantity: '-103' }])
  expect(report.eodNonFlat).toMatchObject([
    { symbol: 'GOOGL', lastLedgerQuantity: '-103', lastBrokerQuantity: '-103', eodUnrealizedMicros: '-500013500' },
  ])
  expect(report.bySleeve[0]).toMatchObject({ sleeve: IntradayAlphaPhase.MorningOrb, eodUnrealizedMicros: '-500013500' })
  expect(report.slippageGate.promotion).toBe('INSUFFICIENT_EVIDENCE')
  const markdown = renderAuditMarkdown(analyzeProfitability(wrap(googlBracketFailure)))
  expect(markdown).toContain('stop $275.31 / limit $275.58')
  expect(markdown).toContain('NO_ADMISSIBLE_CUT (354), CLOSE_MARKET_DATA_UNAVAILABLE (5548)')
  expect(markdown).toContain('regular close -103')
  expect(markdown).toContain('non-executable broker position mark $275.88')
})

test('a qualifying quote is reported instead of the broker mark, with its feed and first witnessed crossing', () => {
  const report = audited({
    ...googlBracketFailure,
    market: {
      bars: [],
      quotes: [
        iex('GOOGL', at('15:25'), '275290000', '275300000'),
        iex('GOOGL', at('15:26'), '275650000', '275660000'),
      ],
    },
  })
  expect(report.protectiveStops[0]?.gapThrough).toMatchObject({
    source: 'QUOTE',
    feed: 'iex',
    oppositePriceMicros: '275660000',
    firstObservedCrossAlreadyPastLimit: true,
  })
})

test('profitable, flat QQQ and SMH session passes with weighted partial fills and exact matched IEX/SIP drift', () => {
  const report = audited(healthy)
  expect(report.verdict).toBe('PASS')
  expect(report.alerts).toEqual([])
  expect(report.slippageGate).toMatchObject({
    samples: 2,
    meanBps: 1.490196,
    medianBps: 1.490196,
    promotionBps: 2.5,
    promotion: 'PASS',
    fullPeriodBreakevenBps: 11.2,
    fullPeriodBreakeven: 'PASS',
    recentBreakevenBps: 15.6,
  })
  expect(report.metrics).toMatchObject({
    fills: 6,
    realizedMicros: '39700000',
    netRealizedMicros: '39530000',
    directFeesMicros: '120000',
    unallocatedPostedFeesMicros: '50000',
    tradedNotionalMicros: '4040100000',
    annualizedTurnoverContribution: 10.181052,
    eodUnrealizedMicros: '0',
  })
  expect(report.bySleeve[0]).toMatchObject({ sleeve: IntradayAlphaPhase.NoiseAreaTrend, netRealizedMicros: '39580000' })
  expect(report.bySymbol).toMatchObject([
    { symbol: 'QQQ', entryVsSignal: { meanBps: 1 }, entryVsLimit: { meanBps: -0.9998 }, netRealizedMicros: '19790000' },
    { symbol: 'SMH', entryVsReference: { meanBps: 0.499975 } },
  ])
  expect(report.marketDrift).toMatchObject([
    { symbol: 'QQQ', meanBps: 0.5, medianBps: 0.5, absolute: { medianBps: 1.5 }, samples: 2, unmatchedMinutes: 0 },
    { symbol: 'SMH', samples: 0, meanBps: null, unmatchedMinutes: 1 },
  ])
  expect(renderAuditMarkdown(analyzeProfitability(wrap(healthy)))).toContain('1.49 / 1.49 bp (2 measured')
})

test('live promotion threshold is strict and distinct from research breakeven', () => {
  const withSlip = (exitMicros: string): Session => ({
    ...healthy,
    orders: healthy.orders.map((row) =>
      row.exitReferenceMicros === null ? row : { ...row, exitReferenceMicros: '101000000' },
    ),
    fills: healthy.fills.map((row) => (row.side === OrderSide.Buy ? row : { ...row, priceAtoms: `${exitMicros}000` })),
  })
  expect(audited(withSlip('100984850')).slippageGate).toMatchObject({
    medianBps: 2.5,
    promotion: 'FAIL',
    fullPeriodBreakeven: 'PASS',
  })
  expect(audited(withSlip('100896980')).slippageGate).toMatchObject({
    medianBps: 11.2,
    promotion: 'FAIL',
    fullPeriodBreakeven: 'FAIL',
  })
  expect(audited(withSlip('100984851')).slippageGate.promotion).toBe('PASS')
})

test('unmeasured, unreconciled, missing or unmatched evidence does not become flatness, zero P&L, or a pass', () => {
  expect(audited({ ...healthy, reconciliation: null }).evidence.eodEvidence).toBe(false)
  const report = audited({
    ...healthy,
    missingFillEvents: 1,
    reconciliation: null,
    orders: healthy.orders.map((row) => ({ ...row, exitReferenceMicros: null })),
  })
  expect(report.verdict).toBe('INSUFFICIENT_EVIDENCE')
  expect(report.metrics).toMatchObject({ realizedMicros: null, eodUnrealizedMicros: null, unmeasuredRoundTrips: 2 })
  expect(report.slippageGate).toMatchObject({ meanBps: null, promotion: 'INSUFFICIENT_EVIDENCE' })
  expect(
    audited({
      ...session,
      asOf: at('15:15'),
      reconciliation: null,
      controller: [],
      openingPositions: [{ symbol: 'QQQ', quantityAtoms: atoms(3) }],
    }).alerts,
  ).not.toContain('NON_FLAT_EOD')
  expect(audited({ ...healthy, pendingFees: 1 }).verdict).toBe('INSUFFICIENT_EVIDENCE')
  const openB0 = audited({
    ...healthy,
    fills: healthy.fills.filter(({ id }) => id !== 'SMH-out'),
    reconciliation: {
      ...session.reconciliation,
      positionCount: 1,
      positions: [{ symbol: 'SMH', quantityAtoms: atoms(10), unrealizedMicros: '10000' }],
    },
  })
  expect(openB0.slippageGate).toMatchObject({
    samples: 1,
    unmatchedFilledEntries: 1,
    promotion: 'INSUFFICIENT_EVIDENCE',
  })
  expect(openB0.alerts).toContain('NON_FLAT_EOD')
})

test('collar misses require executable-side evidence near submission, not just expiration', () => {
  const base = healthy.entries[0]
  if (base === undefined) throw new Error('Expected QQQ leg')
  const audit = (withQuote: boolean) =>
    audited({
      ...session,
      entries: [base],
      orders: [order({ entryId: base.id, status: OrderStatus.Expired, submitStartedAt: at('15:00') })],
      market: {
        bars: [],
        quotes: withQuote ? [{ ...iex('QQQ', at('15:00'), '100010000', '100030000'), ingestedAt: at('15:00') }] : [],
      },
    })
  expect(audit(true).metrics).toMatchObject({ entryFillRate: 0, collarMissRate: 1, entryFullFillRate: 0 })
  expect(audit(false).metrics).toMatchObject({ entryFillRate: 0, collarMissRate: 0 })
})

test('uses the latest retained quote before a microsecond submission, not a quote one nanosecond after it', () => {
  const base = healthy.entries[0]
  if (base === undefined) throw new Error('Expected QQQ leg')
  const report = audited({
    ...session,
    entries: [base],
    orders: [
      order({
        entryId: base.id,
        status: OrderStatus.Expired,
        openedAt: '2026-11-27T15:00:00.123456Z',
        submitStartedAt: '2026-11-27T15:00:00.123456Z',
      }),
    ],
    market: {
      bars: [],
      quotes: [
        iex('QQQ', '2026-11-27T15:00:00.123456001Z', '100014000', '100015000'),
        iex('QQQ', '2026-11-27T15:00:00.123Z', '100018000', '100019000'),
        iex('QQQ', '2026-11-27T15:00:00.123455999Z', '100010000', '100030000'),
      ].map((quote) => ({ ...quote, ingestedAt: quote.at })),
    },
  })
  expect(report.metrics.collarMissRate).toBe(1)
})

test('collar misses require unambiguous IEX evidence available by the witnessed submit start', () => {
  const start = '2026-11-27T15:00:00.123456Z'
  const late = '2026-11-27T15:00:00.123456001Z'
  const outside = iex('QQQ', at('15:00'), '100010000', '100030000')
  const inside = { ...iex('QQQ', '2026-11-27T14:59:59.900Z', '100015000', '100020000'), ingestedAt: start }
  const missed = (
    quotes: Session['market']['quotes'],
    side = OrderSide.Buy,
    submitStartedAt: string | null = start,
  ) => {
    const entry = { ...healthy.entries[0]!, side }
    return audited({
      ...session,
      entries: [entry],
      orders: [order({ entryId: entry.id, side, status: OrderStatus.Canceled, openedAt: late, submitStartedAt })],
      market: { bars: [], quotes },
    }).entries[0]!.collarMissed
  }
  for (const side of [OrderSide.Buy, OrderSide.Sell]) {
    const timely = { ...outside, ingestedAt: start }
    expect(missed([timely], side)).toBe(true)
    expect(missed([{ ...outside, ingestedAt: late }], side)).toBe(false)
    expect(missed([outside], side)).toBe(false)
    expect(missed([{ ...outside, ingestedAt: null }], side)).toBe(false)
    expect(missed([timely], side, null)).toBe(false)
  }
  expect(missed([inside, { ...outside, ingestedAt: late }])).toBe(false)
  expect(
    missed([
      { ...outside, ingestedAt: start },
      { ...inside, at: outside.at },
    ]),
  ).toBe(false)
  expect(missed([{ ...outside, ingestedAt: '2026-11-27T14:59:59.999999999Z' }])).toBe(false)
})

test('preserves nanoseconds when ordering stop crossings and excluding quotes at or after termination', () => {
  const orderId = 'QQQ-stop'
  const report = audited({
    ...session,
    openingPositions: [{ symbol: 'QQQ', quantityAtoms: atoms(10) }],
    orders: [
      order({
        id: orderId,
        entryId: null,
        side: OrderSide.Sell,
        type: OrderType.StopLimit,
        status: OrderStatus.Canceled,
        openedAt: '2026-11-27T15:30:00.123Z',
        terminalAt: '2026-11-27T15:30:00.123457Z',
        stopMicros: '99000000',
        limitMicros: '98000000',
        protective: true,
      }),
    ],
    market: {
      bars: [],
      quotes: [
        iex('QQQ', '2026-11-27T15:30:00.123456999Z', '97000000', null),
        iex('QQQ', '2026-11-27T15:30:00.123457Z', '96500000', null),
        iex('QQQ', '2026-11-27T15:30:00.123456998Z', '98500000', null),
        iex('QQQ', '2026-11-27T15:30:00.122999999Z', '96000000', null),
      ],
    },
  })
  expect(report.protectiveStops).toMatchObject([
    {
      orderId,
      observedQuotes: 2,
      stopCrossed: true,
      gapThrough: {
        source: 'QUOTE',
        at: '2026-11-27T15:30:00.123456999Z',
        firstObservedCrossAlreadyPastLimit: false,
      },
    },
  ])
})

test('long protective stop fills on a crossing; later quotes cannot invent a gap after termination', () => {
  const withStop: Session = {
    ...healthy,
    orders: healthy.orders.map((row) =>
      row.id === 'QQQ-exit'
        ? {
            ...row,
            entryId: 'QQQ',
            parentId: 'QQQ-entry',
            protective: true,
            type: OrderType.StopLimit,
            stopMicros: '102000000',
            limitMicros: '101980000',
          }
        : row,
    ),
    market: {
      ...healthy.market,
      quotes: [iex('QQQ', at('15:30'), '101995000', '102001000'), iex('QQQ', at('15:32'), '101000000', '101010000')],
    },
  }
  expect(audited(withStop).metrics).toMatchObject({
    stopLimitFillRate: 1,
    observedStopCrosses: 1,
    gapThroughIncidents: 0,
  })
})

test('late flatten does not erase a half-day close breach or a missed timed exit', () => {
  const late = {
    ...healthy,
    orders: healthy.orders.map((row) =>
      row.side === OrderSide.Sell ? { ...row, openedAt: at('18:05'), terminalAt: at('18:06') } : row,
    ),
    fills: healthy.fills.map((row) => (row.side === OrderSide.Sell ? { ...row, at: at('18:06') } : row)),
  }
  const report = audited(late)
  expect(report.alerts).toEqual(['MISSED_TIMED_EXIT', 'REGULAR_CLOSE_BREACH', 'POST_REGULAR_CLOSE_ACTIVITY'])
  expect(report.eodNonFlat).toEqual([])
  expect(report.bySleeve[0]).toMatchObject({ sleeve: IntradayAlphaPhase.NoiseAreaTrend, regularCloseBreaches: 2 })
  expect(report.postCloseFillIds).toEqual(['QQQ-out', 'SMH-out'])
})

test('JSON is invariant to row ordering and rejects duplicate and malformed boundaries', () => {
  const reversed = {
    ...healthy,
    entries: healthy.entries.toReversed(),
    orders: healthy.orders.toReversed(),
    fills: healthy.fills.toReversed(),
    market: { ...healthy.market, bars: healthy.market.bars.toReversed() },
  }
  const later: Session = {
    ...session,
    date: monday,
    dayStartAt: at('05:00', monday),
    asOf: at('15:00', monday),
    calendar: null,
    reconciliation: null,
    controller: [],
  }
  const full = analyzeProfitability(wrap(later, healthy))
  expect(full.schemaVersion).toBe('bayn.live-profitability-audit.v4')
  expect(renderAuditJson(full)).toBe(renderAuditJson(analyzeProfitability(wrap(reversed, later))))
  expect(Result.isFailure(decodeAuditInput(wrap(healthy, healthy)))).toBe(true)
  expect(Result.isFailure(decodeAuditInput({ ...wrap(healthy), extraField: true }))).toBe(true)
  expect(
    Result.isFailure(
      decodeAuditInput(
        wrap({
          ...healthy,
          fills: [fill({ priceAtoms: 'NaN' })],
        }),
      ),
    ),
  ).toBe(true)
  expect(
    Result.isFailure(
      decodeAuditInput(
        wrap({
          ...healthy,
          reconciliation: { ...session.reconciliation, positionCount: 1 },
        }),
      ),
    ),
  ).toBe(true)
  expect(Result.isFailure(decodeAuditInput(wrap({ ...healthy, fills: [fill({}), fill({})] })))).toBe(true)
})

test('parses inclusive selections strictly and rejects ambiguous, missing and out-of-range arguments', () => {
  const database = ['--broker-environment', 'sandbox']
  expect(
    Result.getOrThrow(parseAuditArguments([...database, '--to', monday, '--from', blackFriday, '--format', 'json'])),
  ).toMatchObject({
    dates: [blackFriday, '2026-11-28', '2026-11-29', monday],
    format: 'json',
  })
  for (const args of [
    [],
    ['--session', '2026-02-29'],
    ['--session', blackFriday, '--from', blackFriday],
    ['--from', '2026-01-01', '--to', monday],
    ['--from', monday, '--to', blackFriday],
    ['--session', blackFriday, '--format', 'csv'],
    ['--session', blackFriday, '--session', monday],
    ['--from', blackFriday],
    ['--session', blackFriday, '--fixture'],
  ])
    expect(Result.isFailure(parseAuditArguments([...database, ...args]))).toBe(true)
})

test('fixture CLI selects only requested dates and runs without account or database configuration', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bayn-live-audit-'))
  try {
    const path = join(dir, 'fixture.json')
    await writeFile(path, JSON.stringify(wrap(healthy)))
    const received: string[] = []
    const capture = {
      ...globalThis.console,
      log: (value: unknown) => {
        received.push(String(value))
      },
    }
    await Effect.runPromise(
      runAudit(['--session', blackFriday, '--format', 'json', '--fixture', path]).pipe(
        // @effect-diagnostics-next-line strictEffectProvide:off -- test runtime boundary
        Effect.provide(NodeServices.layer),
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})),
        Effect.provideService(Console.Console, capture),
      ),
    )
    expect(received).toEqual([renderAuditJson(analyzeProfitability(wrap(healthy)))])
    const missing = await Effect.runPromise(
      runAudit(['--session', monday, '--fixture', path]).pipe(
        // @effect-diagnostics-next-line strictEffectProvide:off -- test runtime boundary
        Effect.provide(NodeServices.layer),
        Effect.result,
      ),
    )
    expect(Result.isFailure(missing)).toBe(true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('reprice signed partial fills at decision quotes once, with posted and direct fees held fixed', () => {
  const result = audited(healthy)
  expect(result.decisionPriceSensitivity).toEqual({
    coveredFills: 6,
    coveredTradedNotionalMicros: '4040100000',
    referenceSlippageMicros: '200000',
    repricedNetRealizedMicros: '39730000',
  })
  expect(result.metrics.netRealizedMicros).toBe('39530000')
  const markdown = renderAuditMarkdown(analyzeProfitability(wrap(healthy)))
  expect(markdown).toContain('6/6 fills')
  expect(markdown).toContain('Prior SIP quotes cover 0/6 fills. Repricing unavailable.')
  expect(markdown).not.toContain('Repricing at those quotes')
})

test('keep protective fills and missing references at their actual prices without substituting signal or limit', () => {
  const partial = {
    ...healthy,
    entries: healthy.entries.map((row) =>
      row.symbol === 'SMH' ? { ...row, referenceMicros: null } : { ...row, referenceMicros: '100020000' },
    ),
    orders: healthy.orders.map((row) =>
      row.side === OrderSide.Sell
        ? { ...row, parentId: row.symbol + '-entry', protective: true, exitReferenceMicros: '80000000' }
        : row,
    ),
  }
  expect(audited(partial).decisionPriceSensitivity).toEqual({
    coveredFills: 2,
    coveredTradedNotionalMicros: '1000100000',
    referenceSlippageMicros: '-100000',
    repricedNetRealizedMicros: '39430000',
  })
  expect(audited({ ...partial, entries: [] }).decisionPriceSensitivity).toEqual({
    coveredFills: 0,
    coveredTradedNotionalMicros: '0',
    referenceSlippageMicros: null,
    repricedNetRealizedMicros: null,
  })
})

const sip = {
  symbol: 'QQQ',
  feed: 'sip' as const,
  at: '2026-11-27T15:00:59.999999999Z',
  bidMicros: '99990000',
  askMicros: '100000000',
  bidShares: 12,
  askShares: 7,
}

test('withhold repriced profit on unsettled, unresolved or non-flat books', () => {
  for (const input of [
    { ...healthy, pendingFees: 1 },
    { ...healthy, unverifiedDecisions: 1 },
    { ...healthy, missingFillEvents: 1 },
    { ...healthy, reconciliation: null },
    { ...healthy, reconciliation: { ...session.reconciliation, exact: false } },
    { ...healthy, openingPositions: [{ symbol: 'QQQ', quantityAtoms: atoms(1) }] },
    { ...healthy, fills: healthy.fills.filter((row) => row.id !== 'QQQ-out') },
    { ...healthy, fills: healthy.fills.map((row) => ({ ...row, realizedMicros: null })) },
  ]) {
    const result = audited({ ...input, market: { bars: [], quotes: [sip] } })
    expect(result.decisionPriceSensitivity.repricedNetRealizedMicros).toBeNull()
    expect(result.sipFillSensitivity.repricedNetRealizedMicros).toBeNull()
    expect(result.extraCostSensitivity).toEqual({ breakEvenBpsPerSide: null, netAfterOneBpPerSideMicros: null })
  }
})

test('favorable short entry and cover can explain more than the observed net gain', () => {
  const report = audited({
    ...session,
    entries: [
      {
        id: 'entry',
        symbol: 'QQQ',
        sleeve: 'JEV_V44',
        side: OrderSide.Sell,
        quantityAtoms: atoms(10),
        referenceMicros: '100750000',
        signalMicros: null,
        holdMinutes: 15,
      },
    ],
    orders: [
      order({ side: OrderSide.Sell, limitMicros: '100700000' }),
      order({
        id: 'cover',
        entryId: null,
        openedAt: at('15:10'),
        terminalAt: at('15:11'),
        limitMicros: '101000000',
        exitReferenceMicros: '100950000',
      }),
    ],
    fills: [
      fill({ side: OrderSide.Sell, priceAtoms: '101000000000' }),
      fill({ id: 'closed', orderId: 'cover', at: at('15:11'), priceAtoms: '100900000000', realizedMicros: '1000000' }),
    ],
  })
  expect(report.metrics.netRealizedMicros).toBe('960000')
  expect(report.decisionPriceSensitivity).toEqual({
    coveredFills: 2,
    coveredTradedNotionalMicros: '2019000000',
    referenceSlippageMicros: '-3000000',
    repricedNetRealizedMicros: '-2040000',
  })
})

test('reprice against the strictly prior SIP touch and consume displayed shares once across partial fills', () => {
  const exit = { ...sip, at: '2026-11-27T15:30:58Z', bidMicros: '102000000', askMicros: '102010000' }
  const scored = audited({
    ...healthy,
    market: {
      bars: [],
      quotes: [
        exit,
        { ...sip, at: at('15:01'), askMicros: '100500000' },
        { ...sip, feed: 'iex', askMicros: '100300000' },
        sip,
        { ...sip },
      ],
    },
  })
  expect(scored.sipFillSensitivity).toEqual({
    coveredFills: 3,
    coveredTradedNotionalMicros: '2020050000',
    overdrawnQuoteSides: 1,
    outsideRecordedLimitFills: 0,
    excessNotionalMicros: '300000000',
    touchSlippageMicros: '150000',
    repricedNetRealizedMicros: '39680000',
  })
  expect(scored.extraCostSensitivity).toEqual({
    breakEvenBpsPerSide: 97.844113,
    netAfterOneBpPerSideMicros: '39125990',
  })
  expect(scored.verdict).toBe('PASS')
})

test('do not substitute IEX, stale, ambiguous, locked or withdrawn quotes for an executable SIP touch', () => {
  for (const quotes of [
    [{ ...sip, feed: 'iex' as const }],
    [{ ...sip, at: '2026-11-27T15:00:57.999999999Z' }],
    [{ ...sip, at: at('15:01') }],
    [sip, { ...sip, askShares: 8 }],
    [sip, { ...sip, bidMicros: '99950000' }],
    [sip, { ...sip, at: '2026-11-27T15:00:59.999999999Z', askMicros: null, askShares: 0 }],
    [{ ...sip, bidMicros: sip.askMicros }],
    [{ ...sip, bidMicros: null, bidShares: 0 }],
    [{ ...sip, symbol: 'AAPL' }],
  ]) {
    expect(audited({ ...healthy, market: { bars: [], quotes } }).sipFillSensitivity).toEqual({
      coveredFills: 0,
      coveredTradedNotionalMicros: '0',
      overdrawnQuoteSides: 0,
      outsideRecordedLimitFills: 0,
      excessNotionalMicros: null,
      touchSlippageMicros: null,
      repricedNetRealizedMicros: null,
    })
  }
})

test('reject inconsistent size and price pairs, and fractional displayed equity shares', () => {
  for (const invalid of [{ askShares: 0 }, { bidShares: -1 }, { bidMicros: null }, { askShares: 0.5 }]) {
    expect(
      Result.isFailure(decodeAuditInput(wrap({ ...healthy, market: { bars: [], quotes: [{ ...sip, ...invalid }] } }))),
    ).toBe(true)
  }
})

test('a short sale spends bid shares while its protected cover spends ask shares', () => {
  const result = audited({
    ...session,
    entries: [
      {
        id: 'entry',
        symbol: 'QQQ',
        sleeve: 'JEV_V47',
        side: OrderSide.Sell,
        quantityAtoms: atoms(10),
        referenceMicros: '100100000',
        signalMicros: null,
        holdMinutes: 45,
      },
    ],
    orders: [
      order({ side: OrderSide.Sell, limitMicros: '99970000' }),
      order({
        id: 'cover',
        entryId: null,
        parentId: 'entry',
        protective: true,
        openedAt: at('15:01'),
        terminalAt: at('15:11'),
        limitMicros: '99980000',
      }),
    ],
    fills: [
      fill({ side: OrderSide.Sell, priceAtoms: '100030000000' }),
      fill({ id: 'closed', orderId: 'cover', at: at('15:11'), priceAtoms: '99980000000', realizedMicros: '500000' }),
    ],
    market: {
      bars: [],
      quotes: [sip, { ...sip, at: '2026-11-27T15:10:59Z', bidMicros: '99950000', askMicros: '99960000', askShares: 6 }],
    },
  })
  expect(result.metrics.netRealizedMicros).toBe('460000')
  expect(result.sipFillSensitivity).toMatchObject({
    coveredFills: 2,
    overdrawnQuoteSides: 1,
    outsideRecordedLimitFills: 0,
    excessNotionalMicros: '399840000',
    touchSlippageMicros: '-200000',
    repricedNetRealizedMicros: '260000',
  })
  expect(result.extraCostSensitivity.netAfterOneBpPerSideMicros).toBe('259990')
  expect(result.bySleeve.map((row) => row.sleeve)).toEqual(['JEV_V47'])
})

test('a withdrawn or conflicting quote blocks older depth until a newer timestamp arrives', () => {
  const older = { ...sip, at: '2026-11-27T15:00:59Z' }
  for (const quotes of [
    [older, { ...sip, askMicros: null, askShares: 0 }],
    [older, { ...sip, bidMicros: sip.askMicros }],
    [older, { ...older, at: '2026-11-27T15:00:59.000000000Z', askShares: 6 }, older],
  ])
    expect(audited({ ...healthy, market: { bars: [], quotes } }).sipFillSensitivity.coveredFills).toBe(0)
  const result = audited({ ...healthy, market: { bars: [], quotes: [sip, older, { ...older, askShares: 4 }] } })
  expect(result.sipFillSensitivity.coveredFills).toBe(2)
  expect(result.sipFillSensitivity.excessNotionalMicros).toBe('300000000')
})

test('exclude off-session fills and quotes and leave absent turnover unmeasured', () => {
  const book = { bars: [], quotes: [sip] }
  const closed = audited({ ...healthy, calendar: { ...session.calendar, closeAt: at('15:01') }, market: book })
  const lateOpen = audited({ ...healthy, calendar: { ...session.calendar, openAt: at('15:01') }, market: book })
  for (const report of [closed, lateOpen]) expect(report.sipFillSensitivity.coveredFills).toBe(0)
  expect(audited(session).extraCostSensitivity).toEqual({ breakEvenBpsPerSide: null, netAfterOneBpPerSideMicros: null })
})

test('round adverse cost up once across both sides and preserve a negative break-even', () => {
  const result = audited({
    ...healthy,
    postedFeeDebitMicros: '41000000',
    fills: healthy.fills.map((f, i) => (i === 0 ? { ...f, priceAtoms: '100005000001' } : f)),
  })
  expect(result.metrics.netRealizedMicros).toBe('-1420000')
  expect(result.extraCostSensitivity.breakEvenBpsPerSide).toBeLessThan(0)
  expect(result.extraCostSensitivity.netAfterOneBpPerSideMicros).toBe('-1824011')
})

test('retain price stress while identifying both buy and sell quotes outside the recorded limits', () => {
  const quotes = [
    { ...sip, askMicros: '100020001' },
    { ...sip, at: '2026-11-27T15:30:59Z', bidMicros: '101979999', askMicros: '102000000' },
  ]
  const fixture = { ...healthy, market: { bars: [], quotes } }
  const result = audited(fixture)
  const markdown = renderAuditMarkdown(analyzeProfitability(wrap(fixture)))
  expect(markdown).toContain('Repricing at those quotes would put 3 of 3 covered fills outside their recorded limits.')
  expect(markdown).toContain('on 1 quote side.')
  expect(result.sipFillSensitivity).toMatchObject({
    coveredFills: 3,
    outsideRecordedLimitFills: 3,
    overdrawnQuoteSides: 1,
    touchSlippageMicros: '-250020',
  })
  const exact = audited({
    ...healthy,
    market: { bars: [], quotes: quotes.map((q) => ({ ...q, bidMicros: '99990000', askMicros: '100020000' })) },
  })
  expect(exact.sipFillSensitivity.outsideRecordedLimitFills).toBe(1)
})

test('a preopen pass cannot hide a missed scheduled observation window without a provider calendar', () => {
  const date = '2026-12-04'
  const expectedSession: NonNullable<Session['expectedSession']> = {
    date,
    submissionOpenAt: at('14:30', date),
    firstObservationAt: '2026-12-04T14:31:02.000Z',
    submissionCutoffAt: at('20:55', date),
  }
  const quiet: Session = {
    ...session,
    date,
    dayStartAt: at('05:00', date),
    calendar: null,
    expectedSession,
    reconciliation: null,
    asOf: at('22:00', date),
    controller: [pass(at('08:09', date))],
  }
  const report = audited(quiet)
  expect(report.controller).toMatchObject({
    passes: 1,
    window: {
      source: 'CONTROLLER_SCHEDULE',
      startAt: expectedSession.firstObservationAt,
      endAt: expectedSession.submissionCutoffAt,
      passes: 0,
      longestGapMs: 23_038_000,
    },
  })
  expect(report.alerts).toContain('NO_SESSION_CONTROLLER_PASSES')
  expect(report.verdict).toBe('FAIL')
  expect(report.calendar).toBeNull()
  expect(renderAuditMarkdown(analyzeProfitability(wrap(quiet)))).toContain(
    '0 passes during the scheduled observation window',
  )
  const resumed = audited({
    ...quiet,
    controller: [pass(expectedSession.firstObservationAt), pass(expectedSession.submissionCutoffAt, 'late')],
  })
  expect(resumed.controller.window?.passes).toBe(1)
  expect(resumed.alerts).toEqual([])
  expect(report.evidence.eodEvidence).toBe(false)
  expect(audited({ ...quiet, asOf: at('15:00', date) }).alerts).toEqual([])
  expect(audited({ ...quiet, asOf: at('13:00', date) }).controller.window?.longestGapMs).toBeNull()
  expect(audited({ ...quiet, expectedSession: null }).controller.window).toBeNull()
  expect(audited({ ...quiet, expectedSession: null }).alerts).toEqual([])
  expect(
    Result.isFailure(decodeAuditInput(wrap({ ...quiet, expectedSession: { ...expectedSession, date: monday } }))),
  ).toBe(true)
})

test('regular-session coverage counts distinct in-window completions and measures both edges on a half day', () => {
  const passes = (times: string[]) => times.map((time, i) => pass(at(time), String(i)))
  const closed = audited({ ...session, controller: passes(['14:29', '18:00']) })
  expect(closed.alerts).toEqual(['NO_SESSION_CONTROLLER_PASSES'])
  const afterHours = audited({ ...healthy, controller: passes(['18:05']) })
  expect(afterHours.verdict).toBe('FAIL')
  expect(afterHours.metrics).toEqual(audited(healthy).metrics)
  const noFills = audited({ ...session, controller: passes(['16:00', '14:30', '14:29', '18:00']) })
  expect(noFills.controller.window).toEqual({
    source: 'REGULAR_SESSION',
    startAt: at('14:30'),
    endAt: at('18:00'),
    passes: 2,
    longestGapMs: 7_200_000,
  })
  expect(noFills.alerts).toEqual([])
  expect(noFills.verdict).toBe('INSUFFICIENT_EVIDENCE')
  expect(audited({ ...session, controller: passes(['17:55']) }).controller.window?.longestGapMs).toBe(12_300_000)
  expect(audited({ ...session, controller: passes(['15:00', '17:50']) }).controller.window?.longestGapMs).toBe(
    10_200_000,
  )
  const partial = audited({ ...session, asOf: at('16:00'), reconciliation: null, controller: passes(['15:00']) })
  expect(partial.controller.window?.longestGapMs).toBe(3_600_000)
})

test('the external paper touch shares depth and cannot change the qualification audit or substitute a fill', () => {
  const before = audited(healthy)
  const exit = { ...sip, at: '2026-11-27T15:30:58Z', bidMicros: '102000000', askMicros: '102010000' }
  expect(paperTouch(healthy, [exit, sip, { ...sip }, { ...sip, at: at('15:01'), askMicros: '100500000' }])).toEqual({
    coveredFills: 3,
    coveredTradedNotionalMicros: '2020050000',
    overdrawnQuoteSides: 1,
    outsideRecordedLimitFills: 0,
    excessNotionalMicros: '300000000',
    touchSlippageMicros: '150000',
  })
  expect(paperTouch(healthy, [{ ...sip, feed: 'iex' }]).coveredFills).toBe(0)
  expect(audited(healthy)).toEqual(before)
})

test('an unavailable consolidated feed leaves the exact PAPER audit intact and fails no other step', async () => {
  const data = {
    input: wrap(healthy),
    clocks: undefined,
    overnightCash: null,
    executionQuality: {
      windowSessions: 30,
      fillSlippage: [],
      orderChurn: [],
      postedFees: [],
      windowFilledIntents: { overall: 0, byStrategySymbol: [] },
    },
    daily: { intradayAccountId: 'intraday-paper', date: healthy.date, strategyProtocol: null },
  }
  const run = (date: string) =>
    Effect.runPromise(
      scorePaperDay({ sessionDate: date }, data).pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die('must not contact the network')),
        ),
        Effect.result,
      ),
    )
  expect(Result.isFailure(await run(monday))).toBe(true)
  const { intraday } = Result.getOrThrow(await run(healthy.date))
  const original = audited(healthy)
  expect(intraday).toMatchObject({
    date: healthy.date,
    fills: original.metrics.fills,
    realizedMicros: original.metrics.realizedMicros,
    overnightCash: null,
    flatToFlat: true,
    extraCostSensitivity: original.extraCostSensitivity,
    alerts: original.alerts,
    netRealizedMicros: original.metrics.netRealizedMicros,
    sip: { status: 'unavailable', reason: 'config' },
  })
})

test('marketDrift matches identical minutes across ISO fractional formats and reports conflicts honestly', () => {
  const [result] = analyzeProfitability(
    wrap({
      ...session,
      market: {
        quotes: [],
        bars: [
          { symbol: 'QQQ', at: '2026-11-27T14:30:00Z', feed: 'iex', closeMicros: '500050000' },
          { symbol: 'QQQ', at: '2026-11-27T14:30:00.000Z', feed: 'sip', closeMicros: '500000000' },
          { symbol: 'QQQ', at: '2026-11-27T14:31:00.000Z', feed: 'iex', closeMicros: '500000000' },
          { symbol: 'QQQ', at: '2026-11-27T14:31:00.000Z', feed: 'sip', closeMicros: '500050000' },
          { symbol: 'QQQ', at: '2026-11-27T14:31:00Z', feed: 'sip', closeMicros: '500060000' },
          { symbol: 'SMH', at: '2026-11-27T14:30:00.000Z', feed: 'iex', closeMicros: '250000000' },
        ],
      },
    }),
  ).sessions
  expect(result?.marketDrift).toEqual([
    {
      symbol: 'QQQ',
      samples: 1,
      meanBps: 1,
      medianBps: 1,
      absolute: { samples: 1, meanBps: 1, medianBps: 1 },
      unmatchedMinutes: 0,
      conflictingMinutes: 1,
    },
    {
      symbol: 'SMH',
      samples: 0,
      meanBps: null,
      medianBps: null,
      absolute: { samples: 0, meanBps: null, medianBps: null },
      unmatchedMinutes: 1,
      conflictingMinutes: 0,
    },
  ])
})

test('scorePaperDay enriches iexSipDrift via post-embargo SIP 1m bars and wires SIP shadow parity receipts', async () => {
  const withIexBars: Session = {
    ...healthy,
    fills: [],
    market: {
      quotes: [],
      bars: [
        { symbol: 'QQQ', at: '2026-11-27T14:30:00.000Z', feed: 'iex', closeMicros: '500050000' },
        { symbol: 'QQQ', at: '2026-11-27T14:31:00.000Z', feed: 'iex', closeMicros: '500100000' },
      ],
    },
  }
  const makePassingSipReceipt = () => {
    const emptyStats = { count: 1, median: 1, p75: 1, p95: 1 }
    const feed = {
      expectedBars: 210,
      barCount: 210,
      barCoverage: 1,
      quoteCount: 1,
      spreadBps: emptyStats,
      crossedQuotes: 0,
      lockedQuotes: 0,
      oneSidedQuotes: 0,
      staleQuotes: 0,
      staleQuoteRate: 0,
      barIngestLatencyMs: emptyStats,
      quoteIngestLatencyMs: emptyStats,
    }
    const checks = [
      'sip-universe',
      ...['QQQ', 'SMH', 'XLK', ...sipUniverse.benchmarks].map((symbol) => `sip-bar-coverage:${symbol}`),
      'sip-crossed-quotes',
      'sip-quote-ingest-latency',
      ...['QQQ', 'SMH', 'XLK'].map((symbol) => `sip-median-spread:${symbol}`),
    ].map((id) => ({ id, pass: true, criterion: id, actual: 1 }))
    return {
      schemaVersion: 'bayn.sip-shadow-parity-report.v1' as const,
      session: { date: session.date, openAt: session.calendar.openAt, closeAt: session.calendar.closeAt },
      expectedMinutes: 210,
      universe: {
        id: sipUniverse.id,
        expectedHash: sipUniverse.symbolHash,
        observedHash: sipUniverse.symbolHash,
        observedCount: sipUniverse.all73.length,
        missing: [],
        unexpected: [],
        mismatchedSipRows: 0,
      },
      gate: { pass: true, checks },
      pooled: {
        iex: { ...feed, expectedBars: 73 * 210 },
        sip: { ...feed, expectedBars: 73 * 210 },
        barCloseDivergenceBps: emptyStats,
      },
      commonSymbolSpreads: {
        symbols: ['QQQ'],
        iex: emptyStats,
        sip: emptyStats,
        medianSpreadCompressionBps: 2,
      },
      bySymbol: ['QQQ', 'SMH', 'XLK', ...sipUniverse.benchmarks].map((symbol) => ({
        symbol,
        iex: feed,
        sip: feed,
        barCloseDivergenceBps: emptyStats,
        medianSpreadCompressionBps: 2,
      })),
    }
  }
  const data = {
    input: wrap(withIexBars),
    clocks: undefined,
    overnightCash: null,
    executionQuality: {
      windowSessions: 30,
      fillSlippage: [],
      orderChurn: [],
      postedFees: [],
      windowFilledIntents: { overall: 0, byStrategySymbol: [] },
    },
    daily: { intradayAccountId: 'intraday-paper', date: healthy.date, strategyProtocol: null },
  }
  const makeHttp = (chResponse: (url: URL) => Response) =>
    HttpClient.make((request, url) => {
      if (url.hostname === 'data.alpaca.markets' && url.pathname === '/v2/stocks/bars') {
        expect(url.searchParams.get('feed')).toBe('sip')
        expect(url.searchParams.get('adjustment')).toBe('raw')
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({
              bars: {
                QQQ: [
                  { t: '2026-11-27T14:30:00Z', o: 500, h: 501, l: 499, c: 500, vw: 500, v: 10000 },
                  { t: '2026-11-27T14:31:00Z', o: 500, h: 501, l: 499, c: 500.05, vw: 500, v: 10000 },
                ],
              },
              next_page_token: null,
              feed: 'sip',
              adjustment: 'raw',
              timeframe: '1Min',
            }),
          ),
        )
      }
      if (url.hostname === 'data.alpaca.markets' && url.pathname === '/v2/stocks/quotes') {
        return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ quotes: {}, next_page_token: null })))
      }
      return Effect.succeed(HttpClientResponse.fromWeb(request, chResponse(url)))
    })

  // 1) Explicit receipts.sip PASS + Alpaca SIP 1m drift enrichment
  const explicit = await Effect.runPromise(
    TestClock.setTime(Date.parse('2026-11-27T19:00:00.000Z')).pipe(
      Effect.andThen(scorePaperDay({ sessionDate: healthy.date, sip: makePassingSipReceipt() }, data)),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({
          BAYN_ALPACA_KEY_ID: 'k',
          BAYN_ALPACA_SECRET_KEY: 's',
        }),
      ),
      Effect.provideService(
        HttpClient.HttpClient,
        makeHttp(() => new Response('', { status: 500 })),
      ),
      // @effect-diagnostics-next-line strictEffectProvide:off -- pure mock test clock
      Effect.provide(TestClock.layer()),
    ),
  )
  expect(explicit.scorecard.sessions[0]?.iexSipDrift).toEqual([
    {
      symbol: 'QQQ',
      samples: 2,
      meanBps: 0.99995,
      medianBps: 0.99995,
      absolute: { samples: 2, meanBps: 0.99995, medianBps: 0.99995 },
      unmatchedMinutes: 0,
      conflictingMinutes: 0,
    },
  ])
  expect(explicit.scorecard.sessions[0]?.sip).toMatchObject({
    gate: Gate.Pass,
    blockingChecks: [],
    observedSymbols: 73,
    pooledBarCoverage: 1,
    medianSpreadCompressionBps: 2,
  })

  // 2) Automatic ClickHouse read returning 0 SIP rows produces honest FAIL (not INCOMPLETE)
  const fromEmptyCh = await Effect.runPromise(
    TestClock.setTime(Date.parse('2026-11-27T19:00:00.000Z')).pipe(
      Effect.andThen(scorePaperDay({ sessionDate: healthy.date }, data)),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({
          BAYN_ALPACA_KEY_ID: 'k',
          BAYN_ALPACA_SECRET_KEY: 's',
          BAYN_CLICKHOUSE_URL: 'https://archive.test:8443',
          BAYN_CLICKHOUSE_USERNAME: 'reader',
          BAYN_CLICKHOUSE_PASSWORD: 'secret',
        }),
      ),
      Effect.provideService(
        HttpClient.HttpClient,
        makeHttp((url) => {
          expect(url.searchParams.get('param_sipTopic')).toBeOneOf([sipTopics.bars, sipTopics.quotes])
          return new Response('')
        }),
      ),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'error' }),
      // @effect-diagnostics-next-line strictEffectProvide:off -- pure mock test clock
      Effect.provide(TestClock.layer()),
    ),
  )
  expect(fromEmptyCh.scorecard.sessions[0]?.sip.gate).toBe(Gate.Fail)
  expect(fromEmptyCh.scorecard.sessions[0]?.sip.blockingChecks).toContain('sip-universe')

  // 3) Configured ClickHouse outage preserves structured unavailable reason on intraday.sipShadow
  const fromFailedCh = await Effect.runPromise(
    TestClock.setTime(Date.parse('2026-11-27T19:00:00.000Z')).pipe(
      Effect.andThen(scorePaperDay({ sessionDate: healthy.date }, data)),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({
          BAYN_ALPACA_KEY_ID: 'k',
          BAYN_ALPACA_SECRET_KEY: 's',
          BAYN_CLICKHOUSE_URL: 'https://archive.test:8443',
          BAYN_CLICKHOUSE_USERNAME: 'reader',
          BAYN_CLICKHOUSE_PASSWORD: 'secret',
        }),
      ),
      Effect.provideService(
        HttpClient.HttpClient,
        makeHttp(() => new Response('secret-password-marker', { status: 500 })),
      ),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'error' }),
      // @effect-diagnostics-next-line strictEffectProvide:off -- pure mock test clock
      Effect.provide(TestClock.layer()),
    ),
  )
  expect(fromFailedCh.scorecard.sessions[0]?.sip.gate).toBe(Gate.Incomplete)
  expect(fromFailedCh.intraday).toMatchObject({
    sipShadow: { status: 'unavailable', reason: expect.stringContaining('HTTP 500') },
  })
  expect(JSON.stringify(fromFailedCh.intraday)).not.toContain('secret-password-marker')

  // 4) Partial retained SIP bars still enrich missing minutes, and Alpaca bar failures surface on intraday.sipBars
  const partialSip: Session = {
    ...withIexBars,
    market: {
      quotes: [],
      bars: [
        ...withIexBars.market.bars,
        { symbol: 'QQQ', at: '2026-11-27T14:30:00.000Z', feed: 'sip', closeMicros: '500000000' },
      ],
    },
  }
  const enrichedPartial = await Effect.runPromise(
    TestClock.setTime(Date.parse('2026-11-27T19:00:00.000Z')).pipe(
      Effect.andThen(
        scorePaperDay(
          { sessionDate: healthy.date, sip: makePassingSipReceipt() },
          { ...data, input: wrap(partialSip) },
        ),
      ),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({
          BAYN_ALPACA_KEY_ID: 'k',
          BAYN_ALPACA_SECRET_KEY: 's',
        }),
      ),
      Effect.provideService(
        HttpClient.HttpClient,
        makeHttp(() => new Response('', { status: 500 })),
      ),
      // @effect-diagnostics-next-line strictEffectProvide:off -- pure mock test clock
      Effect.provide(TestClock.layer()),
    ),
  )
  expect(enrichedPartial.scorecard.sessions[0]?.iexSipDrift).toEqual([
    {
      symbol: 'QQQ',
      samples: 2,
      meanBps: 0.99995,
      medianBps: 0.99995,
      absolute: { samples: 2, meanBps: 0.99995, medianBps: 0.99995 },
      unmatchedMinutes: 0,
      conflictingMinutes: 0,
    },
  ])

  const failedBars = await Effect.runPromise(
    TestClock.setTime(Date.parse('2026-11-27T19:00:00.000Z')).pipe(
      Effect.andThen(scorePaperDay({ sessionDate: healthy.date, sip: makePassingSipReceipt() }, data)),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({
          BAYN_ALPACA_KEY_ID: 'k',
          BAYN_ALPACA_SECRET_KEY: 's',
        }),
      ),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response('secret-bar-body', { status: 403 }))),
        ),
      ),
      // @effect-diagnostics-next-line strictEffectProvide:off -- pure mock test clock
      Effect.provide(TestClock.layer()),
    ),
  )
  expect(failedBars.intraday).toMatchObject({
    sipBars: { status: 'unavailable', reason: expect.stringContaining('HTTP 403') },
  })
  expect(JSON.stringify(failedBars.intraday)).not.toContain('secret-bar-body')
})

test('attributes Xenon v2d per-tag P&L, pre/post-submit skip reasons, and 6-stage latencies', () => {
  const xenonSession: Session = {
    ...healthy,
    entries: [
      {
        id: 'xenon-fill-1',
        sleeve: 'JEV_V58',
        symbol: 'NVDA',
        side: OrderSide.Buy,
        quantityAtoms: '10000000000',
        signalMicros: '100000000',
        referenceMicros: '100000000',
        holdMinutes: 119,
        xenonTag: 'F1_DIR_SEMI',
        barCloseAt: '2026-11-27T14:32:00.000Z',
        decidedAt: '2026-11-27T14:32:00.400Z',
        riskExpiresAt: '2026-11-27T14:32:02.143Z',
      },
      {
        id: 'xenon-miss-1',
        sleeve: 'JEV_V58',
        symbol: 'AMD',
        side: OrderSide.Buy,
        quantityAtoms: '10000000000',
        signalMicros: '150000000',
        referenceMicros: '150000000',
        holdMinutes: 90,
        xenonTag: 'F3_W1B_ETF',
        barCloseAt: '2026-11-27T15:00:00.000Z',
        decidedAt: '2026-11-27T15:00:00.500Z',
        riskExpiresAt: '2026-11-27T15:00:00.649Z',
      },
    ],
    skippedEntries: [
      {
        id: 'xenon-skip-short-1',
        sleeve: 'JEV_V58',
        symbol: 'MRVL',
        side: OrderSide.Sell,
        xenonTag: 'F3_W1A_S',
        reason: EntrySkipReason.ShortBidDepth,
        plannedNotionalMicros: '21000000000',
        barCloseAt: '2026-11-27T15:00:00.000Z',
        decidedAt: '2026-11-27T15:00:00.300Z',
        detail: 'Displayed bid depth below minimum',
      },
    ],
    orders: [
      {
        id: 'x-ord-in',
        entryId: 'xenon-fill-1',
        parentId: null,
        symbol: 'NVDA',
        side: OrderSide.Buy,
        type: OrderType.Limit,
        status: OrderStatus.Filled,
        quantityAtoms: '10000000000',
        limitMicros: '100100000',
        stopMicros: null,
        exitReferenceMicros: null,
        openedAt: '2026-11-27T14:32:00.900Z',
        terminalAt: '2026-11-27T14:32:01.200Z',
        submitStartedAt: '2026-11-27T14:32:00.600Z',
        brokerAckAt: '2026-11-27T14:32:00.900Z',
        protective: false,
      },
      {
        id: 'x-ord-stop',
        entryId: 'xenon-fill-1',
        parentId: 'x-ord-in',
        symbol: 'NVDA',
        side: OrderSide.Sell,
        type: OrderType.StopLimit,
        status: OrderStatus.Canceled,
        quantityAtoms: '10000000000',
        limitMicros: '98300000',
        stopMicros: '98500000',
        exitReferenceMicros: '98500000',
        openedAt: '2026-11-27T14:32:01.400Z',
        terminalAt: '2026-11-27T16:31:00.000Z',
        protective: true,
      },
      {
        id: 'x-ord-out',
        entryId: null,
        parentId: null,
        symbol: 'NVDA',
        side: OrderSide.Sell,
        type: OrderType.Limit,
        status: OrderStatus.Filled,
        quantityAtoms: '10000000000',
        limitMicros: '102000000',
        stopMicros: null,
        exitReferenceMicros: '102000000',
        openedAt: '2026-11-27T16:31:00.000Z',
        terminalAt: '2026-11-27T16:31:00.200Z',
        protective: false,
      },
      {
        id: 'x-ord-miss',
        entryId: 'xenon-miss-1',
        parentId: null,
        symbol: 'AMD',
        side: OrderSide.Buy,
        type: OrderType.Limit,
        status: OrderStatus.Expired,
        quantityAtoms: '10000000000',
        limitMicros: '150150000',
        stopMicros: null,
        exitReferenceMicros: null,
        openedAt: '2026-11-27T15:00:00.800Z',
        terminalAt: '2026-11-27T15:01:00.000Z',
        submitStartedAt: '2026-11-27T15:00:00.650000Z',
        brokerAckAt: '2026-11-27T15:00:00.800Z',
        protective: false,
      },
    ],
    fills: [
      {
        id: 'x-fill-in',
        orderId: 'x-ord-in',
        symbol: 'NVDA',
        side: OrderSide.Buy,
        at: '2026-11-27T14:32:01.200Z',
        quantityAtoms: '10000000000',
        priceAtoms: '100050000000',
        feeMicros: '0',
        realizedMicros: '0',
      },
      {
        id: 'x-fill-out',
        orderId: 'x-ord-out',
        symbol: 'NVDA',
        side: OrderSide.Sell,
        at: '2026-11-27T16:31:00.200Z',
        quantityAtoms: '10000000000',
        priceAtoms: '102000000000',
        feeMicros: '0',
        realizedMicros: '19500000',
      },
    ],
    reconciliation: {
      at: '2026-11-27T18:05:00.000Z',
      positionsAt: '2026-11-27T18:04:00.000Z',
      exact: true,
      coversActivity: true,
      positionCount: 0,
      positions: [],
    },
    market: { bars: [], quotes: [] },
  }

  const audit = analyzeProfitability(wrap(xenonSession))
  const session = audit.sessions[0]!
  const receipt = Result.getOrThrow(Schema.decodeUnknownResult(AuditReceipt, strictParseOptions)(audit))
  expect(receipt.sessions[0]?.entries.map((entry) => entry.riskRemainingAtSubmitStartMs)).toEqual([1543, -1])
  const missingStart = analyzeProfitability(
    wrap({ ...xenonSession, orders: xenonSession.orders.map((order) => ({ ...order, submitStartedAt: null })) }),
  )
  expect(missingStart.sessions[0]?.entries.every((entry) => !('riskRemainingAtSubmitStartMs' in entry))).toBe(true)
  expect(session.byTag).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ tag: 'F1_DIR_SEMI', entries: 1, fills: 2, netRealizedMicros: '19500000' }),
      expect.objectContaining({ tag: 'F3_W1B_ETF', entries: 1, fills: 0 }),
    ]),
  )
  expect(session.skipAttribution).toMatchObject({
    totalSkipped: 2,
    byReason: { SHORT_BID_DEPTH: 1, WINDOW_EXPIRY: 1 },
  })
  expect(session.executionLatency).toMatchObject({
    barCloseToDecisionMs: { samples: 2, medianMs: 450, p95Ms: 500, maxMs: 500 },
    decisionToSubmitMs: { samples: 2, medianMs: 175 },
    submitToAckMs: { samples: 2, medianMs: 225 },
    ackToFirstFillMs: { samples: 1, medianMs: 300 },
    fillToProtectionAckMs: { samples: 1, medianMs: 200 },
    barCloseToFirstFillMs: { samples: 1, medianMs: 1200 },
  })
  const md = renderAuditMarkdown(audit)
  expect(md).toContain('### Xenon v2d Per-Tag Attribution')
  expect(md).toContain('F3_W1A_S/SHORT_BID_DEPTH')
  expect(md).toContain('Execution latency (median / p95 ms)')

  // Legacy Pure-ETF v3 session omits all Xenon-specific keys.
  const legacy = analyzeProfitability(wrap(healthy)).sessions[0]!
  expect('byTag' in legacy).toBe(false)
  expect('skipAttribution' in legacy).toBe(false)
  expect('executionLatency' in legacy).toBe(false)
  expect('xenonAttribution' in legacy).toBe(false)
})

test('computes Dec 23-shaped Xenon matched-decision attribution, concentration, cancellations and later/2027 fees', () => {
  const dec23 = '2026-12-23'
  const ts = (hhmm: string) => `${dec23}T${hhmm}:00.000Z`
  const jevEval = (
    i: number,
    symbol: string,
    xenonTag: 'F1_DIR_SEMI' | 'F1_MEGA_HEDGE' | 'P2_MID_SEMI',
    decisionStatus: 'PLANNED' | 'BLOCKED' | 'NO_TRADE',
    convictionAdmitted: boolean,
    convictionReason: string | null,
    basketDroppedReason: string | null = null,
  ) => ({
    id: `jev-${i}`,
    cycleId: `cyc-${i}`,
    decisionHash: `dh-${i}`,
    decisionStatus,
    symbol,
    side: xenonTag === 'F1_MEGA_HEDGE' ? OrderSide.Sell : OrderSide.Buy,
    xenonTag,
    admissionMode: 'VETO_ONLY' as const,
    usable: true,
    activeAdmitted: true,
    activeReason: null,
    convictionAdmitted,
    convictionReason,
    basketDroppedReason,
    barCloseAt: ts(`14:${String(32 + (i % 20)).padStart(2, '0')}`),
    decidedAt: ts(`14:${String(32 + (i % 20)).padStart(2, '0')}`),
    requestHash: `rh-${i}`,
  })
  const dec23Session: Session = {
    ...session,
    date: dec23,
    dayStartAt: ts('05:00'),
    asOf: '2026-12-24T01:06:00.000Z',
    calendar: { openAt: ts('14:30'), closeAt: ts('21:00') },
    reconciliation: {
      at: '2026-12-24T01:05:00.000Z',
      positionsAt: '2026-12-24T01:04:00.000Z',
      exact: true,
      coversActivity: true,
      positionCount: 0,
      positions: [],
    },
    entries: [
      {
        id: 'e-nvda-open',
        sleeve: 'JEV_V59',
        symbol: 'NVDA',
        side: OrderSide.Buy,
        quantityAtoms: atoms(154),
        signalMicros: '134370000',
        referenceMicros: '134370000',
        holdMinutes: 119,
        xenonTag: 'F1_DIR_SEMI',
        barCloseAt: ts('14:32'),
        decidedAt: ts('14:32'),
      },
      {
        id: 'e-nflx-cancel-1',
        sleeve: 'JEV_V59',
        symbol: 'NFLX',
        side: OrderSide.Sell,
        quantityAtoms: atoms(10),
        signalMicros: '900000000',
        referenceMicros: '900000000',
        holdMinutes: 119,
        xenonTag: 'F1_MEGA_HEDGE',
        barCloseAt: ts('14:32'),
        decidedAt: ts('14:32'),
      },
      {
        id: 'e-qqq-w1b',
        sleeve: 'JEV_V59',
        symbol: 'QQQ',
        side: OrderSide.Sell,
        quantityAtoms: atoms(64),
        signalMicros: '672600000',
        referenceMicros: '672600000',
        holdMinutes: 90,
        xenonTag: 'F3_W1B_ETF',
        barCloseAt: ts('15:00'),
        decidedAt: ts('15:00'),
      },
      {
        id: 'e-nvda-roll-1',
        sleeve: 'JEV_V59',
        symbol: 'NVDA',
        side: OrderSide.Buy,
        quantityAtoms: atoms(187),
        signalMicros: '135900000',
        referenceMicros: '135900000',
        holdMinutes: 149,
        xenonTag: 'P2_MID_SEMI',
        barCloseAt: ts('16:32'),
        decidedAt: ts('16:32'),
      },
      {
        id: 'e-nvda-roll-2',
        sleeve: 'JEV_V59',
        symbol: 'NVDA',
        side: OrderSide.Sell,
        quantityAtoms: atoms(182),
        signalMicros: '138720000',
        referenceMicros: '138720000',
        holdMinutes: 149,
        xenonTag: 'P2_MID_SEMI',
        barCloseAt: ts('19:31'),
        decidedAt: ts('19:31'),
      },
    ],
    jevEvaluations: Array.from({ length: 17 }, (_, i) =>
      jevEval(
        i,
        i === 1 ? 'NFLX' : 'NVDA',
        i === 1 ? 'F1_MEGA_HEDGE' : i < 2 ? 'F1_DIR_SEMI' : 'P2_MID_SEMI',
        i < 5 ? 'PLANNED' : i < 10 ? 'BLOCKED' : 'NO_TRADE',
        i < 3,
        i < 3 ? null : 'BOTH_CORE_UNCERTAIN',
        i === 1 ? 'VETO_ORPHAN_HEDGE' : null,
      ),
    ),
    orders: [
      order({
        id: 'o-nvda-open-in',
        entryId: 'e-nvda-open',
        symbol: 'NVDA',
        side: OrderSide.Buy,
        quantityAtoms: atoms(154),
        limitMicros: '134500000',
        openedAt: ts('14:33'),
        terminalAt: ts('14:33'),
      }),
      order({
        id: 'o-nvda-open-out',
        entryId: null,
        symbol: 'NVDA',
        side: OrderSide.Sell,
        quantityAtoms: atoms(154),
        limitMicros: '135900000',
        exitReferenceMicros: '135920000',
        openedAt: ts('16:32'),
        terminalAt: ts('16:32'),
      }),
      ...[1, 2, 3].map((k) =>
        order({
          id: `o-nflx-cancel-${k}`,
          entryId: 'e-nflx-cancel-1',
          symbol: 'NFLX',
          side: OrderSide.Sell,
          status: OrderStatus.Canceled,
          quantityAtoms: atoms(10),
          limitMicros: '900000000',
          openedAt: ts(`14:3${k}`),
          terminalAt: ts(`14:3${k}`),
        }),
      ),
      order({
        id: 'o-qqq-in',
        entryId: 'e-qqq-w1b',
        symbol: 'QQQ',
        side: OrderSide.Sell,
        quantityAtoms: atoms(64),
        limitMicros: '672000000',
        openedAt: ts('15:00'),
        terminalAt: ts('15:00'),
      }),
      order({
        id: 'o-qqq-out',
        entryId: null,
        symbol: 'QQQ',
        side: OrderSide.Buy,
        quantityAtoms: atoms(64),
        limitMicros: '672500000',
        exitReferenceMicros: '672000000',
        openedAt: ts('16:30'),
        terminalAt: ts('16:30'),
      }),
      order({
        id: 'o-nvda-r1-in',
        entryId: 'e-nvda-roll-1',
        symbol: 'NVDA',
        side: OrderSide.Buy,
        quantityAtoms: atoms(187),
        limitMicros: '136000000',
        openedAt: ts('16:32'),
        terminalAt: ts('16:32'),
      }),
      order({
        id: 'o-nvda-r1-out',
        entryId: null,
        symbol: 'NVDA',
        side: OrderSide.Sell,
        quantityAtoms: atoms(187),
        limitMicros: '139000000',
        exitReferenceMicros: '139020000',
        openedAt: ts('19:01'),
        terminalAt: ts('19:01'),
      }),
      order({
        id: 'o-nvda-r2-in',
        entryId: 'e-nvda-roll-2',
        symbol: 'NVDA',
        side: OrderSide.Sell,
        quantityAtoms: atoms(182),
        limitMicros: '138600000',
        openedAt: ts('19:31'),
        terminalAt: ts('19:31'),
      }),
      order({
        id: 'o-nvda-r2-out',
        entryId: null,
        symbol: 'NVDA',
        side: OrderSide.Buy,
        quantityAtoms: atoms(182),
        limitMicros: '139800000',
        exitReferenceMicros: '139750000',
        openedAt: ts('20:01'),
        terminalAt: ts('20:01'),
      }),
    ],
    fills: [
      fill({
        id: 'f-nvda-open-in',
        orderId: 'o-nvda-open-in',
        symbol: 'NVDA',
        side: OrderSide.Buy,
        at: ts('14:33'),
        quantityAtoms: atoms(154),
        priceAtoms: '134370000000',
        feeMicros: '0',
        realizedMicros: '0',
      }),
      fill({
        id: 'f-nvda-open-out',
        orderId: 'o-nvda-open-out',
        symbol: 'NVDA',
        side: OrderSide.Sell,
        at: ts('16:32'),
        quantityAtoms: atoms(154),
        priceAtoms: '135920000000',
        feeMicros: '0',
        realizedMicros: '238700000',
      }),
      fill({
        id: 'f-qqq-in',
        orderId: 'o-qqq-in',
        symbol: 'QQQ',
        side: OrderSide.Sell,
        at: ts('15:00'),
        quantityAtoms: atoms(64),
        priceAtoms: '67258937500',
        feeMicros: '0',
        realizedMicros: '0',
      }),
      fill({
        id: 'f-qqq-out',
        orderId: 'o-qqq-out',
        symbol: 'QQQ',
        side: OrderSide.Buy,
        at: ts('16:30'),
        quantityAtoms: atoms(64),
        priceAtoms: '67200000000',
        feeMicros: '0',
        realizedMicros: '37720000',
      }),
      fill({
        id: 'f-nvda-r1-in',
        orderId: 'o-nvda-r1-in',
        symbol: 'NVDA',
        side: OrderSide.Buy,
        at: ts('16:32'),
        quantityAtoms: atoms(187),
        priceAtoms: '135900000000',
        feeMicros: '0',
        realizedMicros: '0',
      }),
      fill({
        id: 'f-nvda-r1-out',
        orderId: 'o-nvda-r1-out',
        symbol: 'NVDA',
        side: OrderSide.Sell,
        at: ts('19:01'),
        quantityAtoms: atoms(187),
        priceAtoms: '139020000000',
        feeMicros: '0',
        realizedMicros: '583440000',
      }),
      fill({
        id: 'f-nvda-r2-in',
        orderId: 'o-nvda-r2-in',
        symbol: 'NVDA',
        side: OrderSide.Sell,
        at: ts('19:31'),
        quantityAtoms: atoms(182),
        priceAtoms: '138720000000',
        feeMicros: '0',
        realizedMicros: '0',
      }),
      fill({
        id: 'f-nvda-r2-out',
        orderId: 'o-nvda-r2-out',
        symbol: 'NVDA',
        side: OrderSide.Buy,
        at: ts('20:01'),
        quantityAtoms: atoms(182),
        priceAtoms: '139754835165',
        feeMicros: '0',
        realizedMicros: '-188340000',
      }),
    ],
    postedFeeDebitMicros: '250000',
    pendingFees: 0,
    market: { bars: [], quotes: [] },
  }

  const audit = analyzeProfitability(wrap(dec23Session))
  const s = audit.sessions[0]!
  expect(s.metrics.realizedMicros).toBe('671520000')
  expect(s.xenonAttribution?.byPhase.openingBasket).toMatchObject({
    grossRealizedMicros: '238700000',
    filledEntries: 1,
    canceledZeroFillEntries: 1,
    unhedgedOpeningLegs: ['NVDA'],
  })
  expect(s.xenonAttribution?.byPhase.morningOverlay).toMatchObject({
    grossRealizedMicros: '37720000',
    filledEntries: 1,
  })
  expect(s.xenonAttribution?.byPhase.rolling).toMatchObject({
    grossRealizedMicros: '395100000',
    filledEntries: 2,
  })
  expect(s.xenonAttribution?.concentration).toMatchObject({
    symbolsWithFills: 2,
    topSymbol: 'NVDA',
    topSymbolGrossMicros: '633800000',
    grossExcludingTopSymbolMicros: '37720000',
    netExcludingTopSymbolMicros: null,
  })
  expect(s.xenonAttribution?.fees.subScopeNetExcludesUnallocatedFees).toBe(true)
  expect(s.xenonAttribution?.fees.feeSettlementStatus).toBe('SETTLED_POSTED_FEES')
  expect(BigInt(s.xenonAttribution!.fees.modeledResumedTaf2027FeesMicros!)).toBeGreaterThan(
    BigInt(s.xenonAttribution!.fees.modeledSessionDateFeesMicros!),
  )
  expect(s.xenonAttribution?.jevFilter).toMatchObject({
    rawEvaluations: 17,
    uniqueEvaluations: 17,
    usableAnswers: 17,
    unusableAnswers: 0,
    activePolicy: 'VETO_ONLY',
    activeAdmitted: 17,
    activeRejected: 0,
    counterfactualConvictionAdmitted: 3,
    counterfactualConvictionRejected: 14,
    basketDropped: 1,
  })
  expect(s.xenonAttribution?.cancellations).toMatchObject({
    submittedEntryOrders: 7,
    filledEntryOrders: 4,
    canceledZeroFillEntryOrders: 3,
  })
  const md = renderAuditMarkdown(audit)
  expect(md).toContain('### Xenon Matched-Decision Attribution')
  expect(md).toContain('Unhedged opening legs filled:** NVDA')
  expect(md).toContain('NVDA $633.80')
  expect(md).toContain('17 unique (17 raw), 17 usable / 0 unusable')
  expect(md).toContain('counterfactual CONVICTION: 3 admitted / 14 rejected')
  expect(md).toContain('symbol/tag/phase rows exclude unallocated posted/pending fees')
  expect('p2SingleLegShadow' in s.xenonAttribution!).toBe(false)
})

test('fails closed on matched P2 single-leg shadow economics when a dropped filled entry stays open', () => {
  const openShadowSession: Session = {
    ...session,
    date: '2026-12-24',
    dayStartAt: '2026-12-24T05:00:00.000Z',
    asOf: '2026-12-24T22:00:00.000Z',
    calendar: { openAt: '2026-12-24T14:30:00.000Z', closeAt: '2026-12-24T21:00:00.000Z' },
    entries: [
      {
        id: 'e-smh-open',
        sleeve: 'JEV_V59',
        symbol: 'SMH',
        side: OrderSide.Buy,
        quantityAtoms: atoms(10),
        signalMicros: '250000000',
        referenceMicros: '250000000',
        holdMinutes: 149,
        xenonTag: 'P2_MID_SEMI',
        barCloseAt: '2026-12-24T15:16:00.000Z',
        decidedAt: '2026-12-24T15:16:02.000Z',
        p2SingleLegShadowSelected: false,
        p2SingleLegShadowPolicyHash: 'a'.repeat(64),
        p2SingleLegShadowRevisitedFilledWindow: true,
      },
    ],
    orders: [
      order({
        id: 'o-smh-in',
        entryId: 'e-smh-open',
        symbol: 'SMH',
        side: OrderSide.Buy,
        quantityAtoms: atoms(10),
        limitMicros: '250500000',
        openedAt: '2026-12-24T15:16:05.000Z',
        terminalAt: '2026-12-24T15:16:05.000Z',
      }),
    ],
    fills: [
      fill({
        id: 'f-smh-in',
        orderId: 'o-smh-in',
        symbol: 'SMH',
        side: OrderSide.Buy,
        at: '2026-12-24T15:16:05.000Z',
        quantityAtoms: atoms(10),
        priceAtoms: '250000000000',
        feeMicros: '100000',
        realizedMicros: '0',
      }),
    ],
    postedFeeDebitMicros: '0',
    pendingFees: 0,
    market: { bars: [], quotes: [] },
  }
  const audit = analyzeProfitability(wrap(openShadowSession))
  expect(audit.sessions[0]!.xenonAttribution?.p2SingleLegShadow).toEqual({
    basis: 'ACTUAL_RECORDED_FILLS_DROPPED_SUBSET_ONLY',
    policyHash: 'a'.repeat(64),
    evaluatedEntries: 1,
    unevaluatedV59Entries: 0,
    retainedEntries: 0,
    droppedEntries: 1,
    revisitedFilledWindowDroppedEntries: 1,
    revisitedFilledWindowEvaluations: 0,
    droppedFilledEntries: 1,
    unattributedDroppedFilledEntries: 1,
    droppedSymbols: ['SMH'],
    actualGrossRealizedMicros: '0',
    droppedActualGrossRealizedMicros: null,
    matchedCounterfactualGrossRealizedMicros: null,
    matchedCounterfactualGrossDeltaMicros: null,
    matchedCounterfactualDirectFeesSavedMicros: null,
  })
})

test('fails closed on matched P2 single-leg shadow economics when v59 entries are unevaluated or decisions unverified', () => {
  const closedShadowBase: Session = {
    ...session,
    date: '2026-12-24',
    dayStartAt: '2026-12-24T05:00:00.000Z',
    asOf: '2026-12-24T22:00:00.000Z',
    calendar: { openAt: '2026-12-24T14:30:00.000Z', closeAt: '2026-12-24T21:00:00.000Z' },
    entries: [
      {
        id: 'e-smh-closed',
        sleeve: 'JEV_V59',
        symbol: 'SMH',
        side: OrderSide.Buy,
        quantityAtoms: atoms(10),
        signalMicros: '250000000',
        referenceMicros: '250000000',
        holdMinutes: 149,
        xenonTag: 'P2_MID_SEMI',
        barCloseAt: '2026-12-24T15:16:00.000Z',
        decidedAt: '2026-12-24T15:16:02.000Z',
        p2SingleLegShadowSelected: false,
        p2SingleLegShadowPolicyHash: 'a'.repeat(64),
        p2SingleLegShadowRevisitedFilledWindow: true,
      },
    ],
    orders: [
      order({
        id: 'o-smh-in',
        entryId: 'e-smh-closed',
        symbol: 'SMH',
        side: OrderSide.Buy,
        quantityAtoms: atoms(10),
        limitMicros: '250500000',
        openedAt: '2026-12-24T15:16:05.000Z',
        terminalAt: '2026-12-24T15:16:05.000Z',
      }),
      order({
        id: 'o-smh-out',
        entryId: null,
        symbol: 'SMH',
        side: OrderSide.Sell,
        quantityAtoms: atoms(10),
        limitMicros: '248000000',
        openedAt: '2026-12-24T16:00:00.000Z',
        terminalAt: '2026-12-24T16:00:00.000Z',
      }),
    ],
    fills: [
      fill({
        id: 'f-smh-in',
        orderId: 'o-smh-in',
        symbol: 'SMH',
        side: OrderSide.Buy,
        at: '2026-12-24T15:16:05.000Z',
        quantityAtoms: atoms(10),
        priceAtoms: '250000000000',
        feeMicros: '100000',
        realizedMicros: '0',
      }),
      fill({
        id: 'f-smh-out',
        orderId: 'o-smh-out',
        symbol: 'SMH',
        side: OrderSide.Sell,
        at: '2026-12-24T16:00:00.000Z',
        quantityAtoms: atoms(10),
        priceAtoms: '248000000000',
        feeMicros: '100000',
        realizedMicros: '-20000000',
      }),
    ],
    postedFeeDebitMicros: '0',
    pendingFees: 0,
    market: { bars: [], quotes: [] },
  }

  const withUnevaluated = analyzeProfitability(
    wrap({
      ...closedShadowBase,
      entries: [
        ...closedShadowBase.entries,
        {
          id: 'e-qqq-uneval',
          sleeve: 'JEV_V59',
          symbol: 'QQQ',
          side: OrderSide.Buy,
          quantityAtoms: atoms(5),
          signalMicros: '500000000',
          referenceMicros: '500000000',
          holdMinutes: 149,
          xenonTag: 'P2_MID_ETF',
        },
      ],
    }),
  )
  expect(withUnevaluated.sessions[0]!.xenonAttribution?.p2SingleLegShadow).toMatchObject({
    unevaluatedV59Entries: 1,
    droppedActualGrossRealizedMicros: null,
    matchedCounterfactualGrossRealizedMicros: null,
    matchedCounterfactualGrossDeltaMicros: null,
    matchedCounterfactualDirectFeesSavedMicros: null,
  })

  const withUnverified = analyzeProfitability(
    wrap({
      ...closedShadowBase,
      unverifiedDecisions: 1,
    }),
  )
  expect(withUnverified.sessions[0]!.xenonAttribution?.p2SingleLegShadow).toMatchObject({
    unevaluatedV59Entries: 0,
    droppedActualGrossRealizedMicros: null,
    matchedCounterfactualGrossRealizedMicros: null,
    matchedCounterfactualGrossDeltaMicros: null,
    matchedCounterfactualDirectFeesSavedMicros: null,
  })
})

test('preserves policyHash on NO_TRADE shadow evaluations and deduplicates same-window revisits order-independently', () => {
  const hash = 'a'.repeat(64)
  const evalBefore = {
    id: 'ev-before',
    cycleId: 'c1',
    decisionHash: 'd1',
    decisionStatus: 'NO_TRADE' as const,
    symbol: 'SMH',
    side: OrderSide.Buy,
    xenonTag: 'P2_MID_SEMI' as const,
    admissionMode: 'VETO_ONLY' as const,
    usable: true,
    activeAdmitted: true,
    activeReason: null,
    convictionAdmitted: false,
    convictionReason: 'BOTH_CORE_UNCERTAIN',
    basketDroppedReason: null,
    barCloseAt: '2026-12-24T15:16:00.000Z',
    decidedAt: '2026-12-24T15:16:02.000Z',
    requestHash: 'r'.repeat(64),
    p2SingleLegShadowSelected: false,
    p2SingleLegShadowPolicyHash: hash,
    p2SingleLegShadowRevisitedFilledWindow: false,
  }
  const evalRevisit = {
    ...evalBefore,
    id: 'ev-revisit',
    cycleId: 'c2',
    decisionHash: 'd2',
    decidedAt: '2026-12-24T15:16:10.000Z',
    p2SingleLegShadowRevisitedFilledWindow: true,
  }
  const baseIdle: Session = {
    ...session,
    date: '2026-12-24',
    dayStartAt: '2026-12-24T05:00:00.000Z',
    asOf: '2026-12-24T22:00:00.000Z',
    calendar: { openAt: '2026-12-24T14:30:00.000Z', closeAt: '2026-12-24T21:00:00.000Z' },
    entries: [],
    orders: [],
    fills: [],
    postedFeeDebitMicros: '0',
    pendingFees: 0,
    market: { bars: [], quotes: [] },
  }
  const forward = analyzeProfitability(wrap({ ...baseIdle, jevEvaluations: [evalBefore, evalRevisit] })).sessions[0]!
    .xenonAttribution?.p2SingleLegShadow
  const reversed = analyzeProfitability(wrap({ ...baseIdle, jevEvaluations: [evalRevisit, evalBefore] })).sessions[0]!
    .xenonAttribution?.p2SingleLegShadow
  expect(forward).toMatchObject({
    policyHash: hash,
    evaluatedEntries: 0,
    revisitedFilledWindowEvaluations: 1,
  })
  expect(reversed).toEqual(forward)
})

test('fails closed on matched P2 single-leg shadow economics when a closed dropped entry later receives an open or unattributable remainder fill', () => {
  const hash = 'a'.repeat(64)
  const baseRemainderSession: Session = {
    ...session,
    date: '2026-12-24',
    dayStartAt: '2026-12-24T05:00:00.000Z',
    asOf: '2026-12-24T22:00:00.000Z',
    calendar: { openAt: '2026-12-24T14:30:00.000Z', closeAt: '2026-12-24T21:00:00.000Z' },
    entries: [
      {
        id: 'e-smh-drop',
        sleeve: 'JEV_V59',
        symbol: 'SMH',
        side: OrderSide.Buy,
        quantityAtoms: atoms(10),
        signalMicros: '250000000',
        referenceMicros: '250000000',
        holdMinutes: 149,
        xenonTag: 'P2_MID_SEMI',
        barCloseAt: '2026-12-24T15:16:00.000Z',
        decidedAt: '2026-12-24T15:16:02.000Z',
        p2SingleLegShadowSelected: false,
        p2SingleLegShadowPolicyHash: hash,
        p2SingleLegShadowRevisitedFilledWindow: true,
      },
    ],
    orders: [
      order({
        id: 'o-smh-in',
        entryId: 'e-smh-drop',
        symbol: 'SMH',
        side: OrderSide.Buy,
        quantityAtoms: atoms(10),
        limitMicros: '250500000',
        openedAt: '2026-12-24T15:16:05.000Z',
        terminalAt: '2026-12-24T15:20:00.000Z',
      }),
      order({
        id: 'o-smh-out-1',
        entryId: null,
        symbol: 'SMH',
        side: OrderSide.Sell,
        quantityAtoms: atoms(5),
        limitMicros: '248000000',
        openedAt: '2026-12-24T15:17:00.000Z',
        terminalAt: '2026-12-24T15:17:00.000Z',
      }),
    ],
    fills: [
      fill({
        id: 'f-smh-in-1',
        orderId: 'o-smh-in',
        symbol: 'SMH',
        side: OrderSide.Buy,
        at: '2026-12-24T15:16:05.000Z',
        quantityAtoms: atoms(5),
        priceAtoms: '250000000000',
        feeMicros: '50000',
        realizedMicros: '0',
      }),
      fill({
        id: 'f-smh-out-1',
        orderId: 'o-smh-out-1',
        symbol: 'SMH',
        side: OrderSide.Sell,
        at: '2026-12-24T15:17:00.000Z',
        quantityAtoms: atoms(5),
        priceAtoms: '248000000000',
        feeMicros: '50000',
        realizedMicros: '-10000000',
      }),
      fill({
        id: 'f-smh-in-2',
        orderId: 'o-smh-in',
        symbol: 'SMH',
        side: OrderSide.Buy,
        at: '2026-12-24T15:19:00.000Z',
        quantityAtoms: atoms(5),
        priceAtoms: '250000000000',
        feeMicros: '50000',
        realizedMicros: '0',
      }),
    ],
    postedFeeDebitMicros: '0',
    pendingFees: 0,
    market: { bars: [], quotes: [] },
  }

  // Case 1: Remainder fill starts a second episode that stays open
  const openRemainder = analyzeProfitability(wrap(baseRemainderSession)).sessions[0]!.xenonAttribution
    ?.p2SingleLegShadow
  expect(openRemainder).toMatchObject({
    droppedFilledEntries: 1,
    unattributedDroppedFilledEntries: 1,
    droppedActualGrossRealizedMicros: null,
    matchedCounterfactualGrossRealizedMicros: null,
    matchedCounterfactualGrossDeltaMicros: null,
    matchedCounterfactualDirectFeesSavedMicros: null,
  })

  // Case 2: Remainder fill collides with another open entry's position and closes unattributably
  const mixedRemainder = analyzeProfitability(
    wrap({
      ...baseRemainderSession,
      entries: [
        ...baseRemainderSession.entries,
        {
          id: 'e-smh-other',
          sleeve: 'JEV_V59',
          symbol: 'SMH',
          side: OrderSide.Buy,
          quantityAtoms: atoms(5),
          signalMicros: '250000000',
          referenceMicros: '250000000',
          holdMinutes: 149,
          xenonTag: 'P2_MID_SEMI',
          barCloseAt: '2026-12-24T15:18:00.000Z',
          decidedAt: '2026-12-24T15:18:02.000Z',
          p2SingleLegShadowSelected: true,
          p2SingleLegShadowPolicyHash: hash,
          p2SingleLegShadowRevisitedFilledWindow: false,
        },
      ],
      orders: [
        ...baseRemainderSession.orders,
        order({
          id: 'o-smh-other-in',
          entryId: 'e-smh-other',
          symbol: 'SMH',
          side: OrderSide.Buy,
          quantityAtoms: atoms(5),
          limitMicros: '250500000',
          openedAt: '2026-12-24T15:18:05.000Z',
          terminalAt: '2026-12-24T15:18:05.000Z',
        }),
        order({
          id: 'o-smh-out-2',
          entryId: null,
          symbol: 'SMH',
          side: OrderSide.Sell,
          quantityAtoms: atoms(10),
          limitMicros: '249000000',
          openedAt: '2026-12-24T15:25:00.000Z',
          terminalAt: '2026-12-24T15:25:00.000Z',
        }),
      ],
      fills: [
        baseRemainderSession.fills[0]!,
        baseRemainderSession.fills[1]!,
        fill({
          id: 'f-smh-other-in',
          orderId: 'o-smh-other-in',
          symbol: 'SMH',
          side: OrderSide.Buy,
          at: '2026-12-24T15:18:05.000Z',
          quantityAtoms: atoms(5),
          priceAtoms: '250000000000',
          feeMicros: '50000',
          realizedMicros: '0',
        }),
        baseRemainderSession.fills[2]!,
        fill({
          id: 'f-smh-out-2',
          orderId: 'o-smh-out-2',
          symbol: 'SMH',
          side: OrderSide.Sell,
          at: '2026-12-24T15:25:00.000Z',
          quantityAtoms: atoms(10),
          priceAtoms: '249000000000',
          feeMicros: '50000',
          realizedMicros: '-10000000',
        }),
      ],
    }),
  ).sessions[0]!.xenonAttribution?.p2SingleLegShadow
  expect(mixedRemainder).toMatchObject({
    droppedFilledEntries: 1,
    unattributedDroppedFilledEntries: 1,
    droppedActualGrossRealizedMicros: null,
    matchedCounterfactualGrossRealizedMicros: null,
    matchedCounterfactualGrossDeltaMicros: null,
    matchedCounterfactualDirectFeesSavedMicros: null,
  })
})

const makeV59PairSession = (overrides: Partial<Session> & { date: string; closeAt?: string }): Session => {
  const { date, closeAt = `${date}T21:00:00.000Z`, ...rest } = overrides
  return {
    ...session,
    date,
    dayStartAt: `${date}T05:00:00.000Z`,
    asOf: `${date}T23:55:00.000Z`,
    calendar: { openAt: `${date}T14:30:00.000Z`, closeAt },
    controller: [pass(`${date}T15:00:00.000Z`)],
    openingPositions: [],
    positionMarks: [],
    reconciliation: {
      at: `${date}T23:50:00.000Z`,
      positionsAt: `${date}T23:49:00.000Z`,
      exact: true,
      coversActivity: true,
      positionCount: 0,
      positions: [],
    },
    entries: [],
    orders: [],
    fills: [],
    postedFeeDebitMicros: '0',
    pendingFees: 0,
    missingFillEvents: 0,
    unverifiedDecisions: 0,
    market: { bars: [], quotes: [] },
    ...rest,
  }
}

const makeV59Entry = (
  overrides: Partial<Session['entries'][number]> & {
    id: string
    symbol: string
    side: OrderSide
    shares: number
    xenonTag: NonNullable<Session['entries'][number]['xenonTag']>
    decidedAt?: string
    barCloseAt?: string
    p2Selected?: boolean
    p2Revisited?: boolean
  },
): Session['entries'][number] => {
  const { id, symbol, side, shares, xenonTag, decidedAt, barCloseAt, p2Selected, p2Revisited, ...rest } = overrides
  return {
    id,
    sleeve: 'JEV_V59',
    symbol,
    side,
    quantityAtoms: atoms(shares),
    signalMicros: '100000000',
    referenceMicros: '100000000',
    holdMinutes: xenonTag.startsWith('P2') ? 149 : xenonTag === 'F3_W1B_ETF' ? 90 : 119,
    xenonTag,
    ...(barCloseAt === undefined ? {} : { barCloseAt }),
    ...(decidedAt === undefined ? {} : { decidedAt }),
    ...(p2Selected === undefined
      ? {}
      : {
          p2SingleLegShadowSelected: p2Selected,
          p2SingleLegShadowPolicyHash: v59P2SingleLegSelectionPolicyHash,
          p2SingleLegShadowRevisitedFilledWindow: p2Revisited ?? false,
        }),
    ...rest,
  }
}

const fillAtoms = (shares: number, priceUsd: string) => ({
  quantityAtoms: atoms(shares),
  priceAtoms: BigInt(Math.round(Number(priceUsd) * 1_000_000)) * 1_000n + '',
})

test('reproduces exact Dec 23-24 v59 realized-fill 4-arm paired P2 + reentry attribution and decodes AuditReceipt', () => {
  const d23 = '2026-12-23'
  const d24 = '2026-12-24'
  const p2 = (
    id: string,
    o: string,
    sym: string,
    side: OrderSide,
    sh: number,
    px: string,
    atTs: string,
    realized = '0',
  ) =>
    fill({
      id,
      orderId: o,
      symbol: sym,
      side,
      at: atTs,
      ...fillAtoms(sh, px),
      feeMicros: '0',
      realizedMicros: realized,
    })

  const s23 = makeV59PairSession({
    date: d23,
    postedFeeDebitMicros: '2390000',
    entries: [
      makeV59Entry({
        id: 'e23-nflx',
        symbol: 'NFLX',
        side: OrderSide.Buy,
        shares: 328,
        xenonTag: 'F3_W1A_L',
        barCloseAt: `${d23}T14:32:00.000Z`,
        decidedAt: `${d23}T14:32:04.140Z`,
        p2Selected: true,
      }),
      makeV59Entry({
        id: 'e23-nvda-1',
        symbol: 'NVDA',
        side: OrderSide.Buy,
        shares: 154,
        xenonTag: 'F3_W1A_L',
        barCloseAt: `${d23}T14:33:00.000Z`,
        decidedAt: `${d23}T14:33:03.840Z`,
        p2Selected: true,
      }),
      makeV59Entry({
        id: 'e23-qqq',
        symbol: 'QQQ',
        side: OrderSide.Sell,
        shares: 64,
        xenonTag: 'F3_W1B_ETF',
        barCloseAt: `${d23}T15:00:00.000Z`,
        decidedAt: `${d23}T15:00:06.517Z`,
        p2Selected: true,
      }),
      makeV59Entry({
        id: 'e23-nvda-2',
        symbol: 'NVDA',
        side: OrderSide.Buy,
        shares: 187,
        xenonTag: 'P2_MID_SEMI',
        barCloseAt: `${d23}T16:32:00.000Z`,
        decidedAt: `${d23}T16:32:53.163Z`,
        p2Selected: true,
      }),
      makeV59Entry({
        id: 'e23-nvda-3c',
        symbol: 'NVDA',
        side: OrderSide.Buy,
        shares: 182,
        xenonTag: 'P2_MID_SEMI',
        barCloseAt: `${d23}T19:02:00.000Z`,
        decidedAt: `${d23}T19:02:26.009Z`,
        p2Selected: true,
      }),
      makeV59Entry({
        id: 'e23-nvda-4e',
        symbol: 'NVDA',
        side: OrderSide.Buy,
        shares: 183,
        xenonTag: 'P2_MID_SEMI',
        barCloseAt: `${d23}T19:03:00.000Z`,
        decidedAt: `${d23}T19:03:24.221Z`,
        p2Selected: true,
      }),
      makeV59Entry({
        id: 'e23-nvda-5s',
        symbol: 'NVDA',
        side: OrderSide.Sell,
        shares: 182,
        xenonTag: 'P2_MID_SEMI',
        barCloseAt: `${d23}T19:31:00.000Z`,
        decidedAt: `${d23}T19:31:07.127Z`,
        p2Selected: true,
      }),
    ],
    orders: [
      order({
        id: 'o23-nflx',
        entryId: 'e23-nflx',
        symbol: 'NFLX',
        side: OrderSide.Buy,
        status: OrderStatus.Canceled,
        quantityAtoms: atoms(328),
        limitMicros: '63850000',
        openedAt: `${d23}T14:32:04.258Z`,
        terminalAt: `${d23}T14:32:10.000Z`,
      }),
      order({
        id: 'o23-nvda-1-in',
        entryId: 'e23-nvda-1',
        symbol: 'NVDA',
        side: OrderSide.Buy,
        quantityAtoms: atoms(154),
        limitMicros: '134640000',
        openedAt: `${d23}T14:33:03.967Z`,
        terminalAt: `${d23}T14:33:28.082Z`,
      }),
      order({
        id: 'o23-qqq-in',
        entryId: 'e23-qqq',
        symbol: 'QQQ',
        side: OrderSide.Sell,
        quantityAtoms: atoms(64),
        limitMicros: '672260000',
        openedAt: `${d23}T15:00:06.641Z`,
        terminalAt: `${d23}T15:00:19.214Z`,
      }),
      order({
        id: 'o23-qqq-out',
        entryId: null,
        symbol: 'QQQ',
        side: OrderSide.Buy,
        quantityAtoms: atoms(64),
        limitMicros: '673710000',
        openedAt: `${d23}T16:30:03.083Z`,
        terminalAt: `${d23}T16:30:09.338Z`,
      }),
      order({
        id: 'o23-nvda-1-out',
        entryId: null,
        symbol: 'NVDA',
        side: OrderSide.Sell,
        quantityAtoms: atoms(154),
        limitMicros: '135590000',
        openedAt: `${d23}T16:32:12.397Z`,
        terminalAt: `${d23}T16:32:17.928Z`,
      }),
      order({
        id: 'o23-nvda-2-in',
        entryId: 'e23-nvda-2',
        symbol: 'NVDA',
        side: OrderSide.Buy,
        quantityAtoms: atoms(187),
        limitMicros: '135960000',
        openedAt: `${d23}T16:32:53.280Z`,
        terminalAt: `${d23}T16:32:57.701Z`,
      }),
      order({
        id: 'o23-nvda-2-out',
        entryId: null,
        symbol: 'NVDA',
        side: OrderSide.Sell,
        quantityAtoms: atoms(187),
        limitMicros: '138670000',
        openedAt: `${d23}T19:01:38.287Z`,
        terminalAt: `${d23}T19:01:45.087Z`,
      }),
      order({
        id: 'o23-nvda-3c',
        entryId: 'e23-nvda-3c',
        symbol: 'NVDA',
        side: OrderSide.Buy,
        status: OrderStatus.Canceled,
        quantityAtoms: atoms(182),
        limitMicros: '139010000',
        openedAt: `${d23}T19:02:26.169Z`,
        terminalAt: `${d23}T19:02:30.000Z`,
      }),
      order({
        id: 'o23-nvda-5s-in',
        entryId: 'e23-nvda-5s',
        symbol: 'NVDA',
        side: OrderSide.Sell,
        quantityAtoms: atoms(182),
        limitMicros: '138640000',
        openedAt: `${d23}T19:31:07.251Z`,
        terminalAt: `${d23}T19:31:16.852Z`,
      }),
      order({
        id: 'o23-nvda-5s-out',
        entryId: null,
        symbol: 'NVDA',
        side: OrderSide.Buy,
        quantityAtoms: atoms(182),
        limitMicros: '140150000',
        openedAt: `${d23}T20:01:01.851Z`,
        terminalAt: `${d23}T20:01:11.166Z`,
      }),
    ],
    fills: [
      p2('f01', 'o23-nvda-1-in', 'NVDA', OrderSide.Buy, 154, '134.37', `${d23}T14:33:28.082045000Z`),
      p2('f02', 'o23-qqq-in', 'QQQ', OrderSide.Sell, 29, '672.55', `${d23}T15:00:16.114125000Z`),
      p2('f03', 'o23-qqq-in', 'QQQ', OrderSide.Sell, 22, '672.65', `${d23}T15:00:17.345504000Z`),
      p2('f04', 'o23-qqq-in', 'QQQ', OrderSide.Sell, 13, '672.60', `${d23}T15:00:19.214719000Z`),
      p2('f05', 'o23-qqq-out', 'QQQ', OrderSide.Buy, 53, '672.00', `${d23}T16:30:07.955146000Z`, '31510000'),
      p2('f06', 'o23-qqq-out', 'QQQ', OrderSide.Buy, 2, '672.03', `${d23}T16:30:08.784222000Z`, '1129000'),
      p2('f07', 'o23-qqq-out', 'QQQ', OrderSide.Buy, 9, '672.03', `${d23}T16:30:09.338582000Z`, '5081000'),
      p2('f08', 'o23-nvda-1-out', 'NVDA', OrderSide.Sell, 99, '135.92', `${d23}T16:32:17.351518000Z`, '153450000'),
      p2('f09', 'o23-nvda-1-out', 'NVDA', OrderSide.Sell, 55, '135.92', `${d23}T16:32:17.928331000Z`, '85250000'),
      p2('f10', 'o23-nvda-2-in', 'NVDA', OrderSide.Buy, 61, '135.90', `${d23}T16:32:57.025393000Z`),
      p2('f11', 'o23-nvda-2-in', 'NVDA', OrderSide.Buy, 126, '135.90', `${d23}T16:32:57.701147000Z`),
      p2('f12', 'o23-nvda-2-out', 'NVDA', OrderSide.Sell, 41, '139.02', `${d23}T19:01:42.846804000Z`, '127920000'),
      p2('f13', 'o23-nvda-2-out', 'NVDA', OrderSide.Sell, 66, '139.02', `${d23}T19:01:43.278416000Z`, '205920000'),
      p2('f14', 'o23-nvda-2-out', 'NVDA', OrderSide.Sell, 68, '139.02', `${d23}T19:01:43.898388000Z`, '212160000'),
      p2('f15', 'o23-nvda-2-out', 'NVDA', OrderSide.Sell, 3, '139.02', `${d23}T19:01:44.705743000Z`, '9360000'),
      p2('f16', 'o23-nvda-2-out', 'NVDA', OrderSide.Sell, 9, '139.02', `${d23}T19:01:45.087438000Z`, '28080000'),
      p2('f17', 'o23-nvda-5s-in', 'NVDA', OrderSide.Sell, 182, '138.72', `${d23}T19:31:16.852620000Z`),
      p2('f18', 'o23-nvda-5s-out', 'NVDA', OrderSide.Buy, 88, '139.76', `${d23}T20:01:10.363144000Z`, '-91520000'),
      p2('f19', 'o23-nvda-5s-out', 'NVDA', OrderSide.Buy, 94, '139.75', `${d23}T20:01:11.166947000Z`, '-96820000'),
    ],
  })

  const s24 = makeV59PairSession({
    date: d24,
    closeAt: `${d24}T18:00:00.000Z`,
    postedFeeDebitMicros: '1730000',
    entries: [
      makeV59Entry({
        id: 'e24-tsla-1',
        symbol: 'TSLA',
        side: OrderSide.Sell,
        shares: 65,
        xenonTag: 'F1_MEGA_HEDGE',
        barCloseAt: `${d24}T14:32:00.000Z`,
        decidedAt: `${d24}T14:32:04.028Z`,
        p2Selected: true,
      }),
      makeV59Entry({
        id: 'e24-tsla-2',
        symbol: 'TSLA',
        side: OrderSide.Sell,
        shares: 45,
        xenonTag: 'F1_MEGA_HEDGE',
        barCloseAt: `${d24}T14:33:00.000Z`,
        decidedAt: `${d24}T14:33:03.396Z`,
        p2Selected: true,
      }),
      makeV59Entry({
        id: 'e24-nvda',
        symbol: 'NVDA',
        side: OrderSide.Buy,
        shares: 183,
        xenonTag: 'P2_MID_SEMI',
        barCloseAt: `${d24}T15:16:00.000Z`,
        decidedAt: `${d24}T15:16:04.008Z`,
        p2Selected: true,
      }),
      makeV59Entry({
        id: 'e24-smh',
        symbol: 'SMH',
        side: OrderSide.Buy,
        shares: 57,
        xenonTag: 'P2_MID_SEMI',
        barCloseAt: `${d24}T15:16:00.000Z`,
        decidedAt: `${d24}T15:16:33.410Z`,
        p2Selected: false,
        p2Revisited: true,
      }),
      makeV59Entry({
        id: 'e24-qqq',
        symbol: 'QQQ',
        side: OrderSide.Buy,
        shares: 47,
        xenonTag: 'P2_MID_ETF',
        barCloseAt: `${d24}T15:17:00.000Z`,
        decidedAt: `${d24}T15:17:13.312Z`,
        p2Selected: false,
        p2Revisited: true,
      }),
    ],
    orders: [
      order({
        id: 'o24-tsla-1',
        entryId: 'e24-tsla-1',
        symbol: 'TSLA',
        side: OrderSide.Sell,
        status: OrderStatus.Canceled,
        quantityAtoms: atoms(65),
        limitMicros: '398260000',
        openedAt: `${d24}T14:32:04.081Z`,
        terminalAt: `${d24}T14:32:10.000Z`,
      }),
      order({
        id: 'o24-tsla-2',
        entryId: 'e24-tsla-2',
        symbol: 'TSLA',
        side: OrderSide.Sell,
        status: OrderStatus.Canceled,
        quantityAtoms: atoms(45),
        limitMicros: '398210000',
        openedAt: `${d24}T14:33:03.447Z`,
        terminalAt: `${d24}T14:33:10.000Z`,
      }),
      order({
        id: 'o24-nvda-in',
        entryId: 'e24-nvda',
        symbol: 'NVDA',
        side: OrderSide.Buy,
        quantityAtoms: atoms(183),
        limitMicros: '142860000',
        openedAt: `${d24}T15:16:04.061Z`,
        terminalAt: `${d24}T15:16:06.393Z`,
      }),
      order({
        id: 'o24-smh-in',
        entryId: 'e24-smh',
        symbol: 'SMH',
        side: OrderSide.Buy,
        quantityAtoms: atoms(57),
        limitMicros: '453710000',
        openedAt: `${d24}T15:16:33.455Z`,
        terminalAt: `${d24}T15:16:35.557Z`,
      }),
      order({
        id: 'o24-qqq-in',
        entryId: 'e24-qqq',
        symbol: 'QQQ',
        side: OrderSide.Buy,
        quantityAtoms: atoms(47),
        limitMicros: '682770000',
        openedAt: `${d24}T15:17:13.356Z`,
        terminalAt: `${d24}T15:17:17.891Z`,
      }),
      order({
        id: 'o24-nvda-out',
        entryId: null,
        symbol: 'NVDA',
        side: OrderSide.Sell,
        quantityAtoms: atoms(183),
        limitMicros: '141060000',
        openedAt: `${d24}T17:44:44.419Z`,
        terminalAt: `${d24}T17:44:47.046Z`,
      }),
      order({
        id: 'o24-smh-out',
        entryId: null,
        symbol: 'SMH',
        side: OrderSide.Sell,
        quantityAtoms: atoms(57),
        limitMicros: '448060000',
        openedAt: `${d24}T17:45:59.453Z`,
        terminalAt: `${d24}T17:46:03.723Z`,
      }),
      order({
        id: 'o24-qqq-out',
        entryId: null,
        symbol: 'QQQ',
        side: OrderSide.Sell,
        quantityAtoms: atoms(47),
        limitMicros: '678790000',
        openedAt: `${d24}T17:46:55.718Z`,
        terminalAt: `${d24}T17:46:58.864Z`,
      }),
    ],
    fills: [
      p2('f20', 'o24-nvda-in', 'NVDA', OrderSide.Buy, 183, '142.69', `${d24}T15:16:06.393192000Z`),
      p2('f21', 'o24-smh-in', 'SMH', OrderSide.Buy, 57, '453.65', `${d24}T15:16:35.557155000Z`),
      p2('f22', 'o24-qqq-in', 'QQQ', OrderSide.Buy, 35, '682.74', `${d24}T15:17:16.374989000Z`),
      p2('f23', 'o24-qqq-in', 'QQQ', OrderSide.Buy, 11, '682.73', `${d24}T15:17:16.993831000Z`),
      p2('f24', 'o24-qqq-in', 'QQQ', OrderSide.Buy, 1, '682.68', `${d24}T15:17:17.891397000Z`),
      p2('f25', 'o24-nvda-out', 'NVDA', OrderSide.Sell, 183, '141.51', `${d24}T17:44:47.046798000Z`, '-215940000'),
      p2('f26', 'o24-smh-out', 'SMH', OrderSide.Sell, 5, '449.28', `${d24}T17:46:03.153810000Z`, '-21850000'),
      p2('f27', 'o24-smh-out', 'SMH', OrderSide.Sell, 52, '449.26', `${d24}T17:46:03.723876000Z`, '-228280000'),
      p2('f28', 'o24-qqq-out', 'QQQ', OrderSide.Sell, 47, '680.57', `${d24}T17:46:58.864675000Z`, '-101820000'),
    ],
  })

  const report = analyzeProfitability({ schemaVersion: 'bayn.live-profitability-evidence.v3', sessions: [s23, s24] })
  const decoded = Result.getOrThrow(Schema.decodeUnknownResult(AuditReceipt, strictParseOptions)(report))
  const r23 = decoded.sessions[0]!.xenonAttribution!.realizedPairShadow!
  const r24 = decoded.sessions[1]!.xenonAttribution!.realizedPairShadow!

  expect(r23.reentryPolicyHash).toBe(defaultSessionReentryPolicyHash)
  expect(r23.p2PolicyHash).toBe(v59P2SingleLegSelectionPolicyHash)
  expect(r23.dominantWinner).toEqual({
    entryId: 'e23-nvda-2',
    symbol: 'NVDA',
    grossRealizedMicros: '583440000',
  })
  expect(r23.overlap).toEqual({ entries: 0, filledEntries: 0, symbols: [], actualGrossRealizedMicros: '0' })
  expect(r23.reentryRejectionByReason).toEqual({ MAX_SYMBOL_ROUND_TRIPS_REACHED: 3 })
  expect(r23.reentryOnly).toMatchObject({
    computable: true,
    droppedEntries: 3,
    droppedFilledEntries: 1,
    droppedUnfilledEntries: 2,
    droppedSymbols: ['NVDA'],
    avoidedLossGrossMicros: '188340000',
    foregoneGainGrossMicros: '0',
    counterfactualGrossRealizedMicros: '859860000',
    counterfactualGrossDeltaMicros: '188340000',
    counterfactualModeledSessionFeesMicros: '1870000',
    modeledSessionFeesSavedMicros: '520000',
    counterfactualNetAfterModeledSessionFeesMicros: '857990000',
    counterfactualNetHoldingPostedFeesMicros: '857470000',
    counterfactualGrossExcludingDominantWinnerMicros: '276420000',
  })
  expect(r23.joint.counterfactualNetAfterModeledSessionFeesMicros).toBe('857990000')
  expect(r23.incrementalModeledSessionNetDeltaMicros).toMatchObject({
    p2OverControl: '0',
    reentryOverControl: '188860000',
    jointOverControl: '188860000',
    jointOverP2: '188860000',
    jointOverReentry: '0',
  })

  expect(r24.dominantWinner).toEqual({ entryId: null, symbol: null, grossRealizedMicros: null })
  expect(r24.overlap).toEqual({ entries: 0, filledEntries: 0, symbols: [], actualGrossRealizedMicros: '0' })
  expect(r24.p2Only).toMatchObject({
    computable: true,
    droppedEntries: 2,
    droppedFilledEntries: 2,
    droppedUnfilledEntries: 0,
    droppedSymbols: ['QQQ', 'SMH'],
    avoidedLossGrossMicros: '351950000',
    foregoneGainGrossMicros: '0',
    counterfactualGrossRealizedMicros: '-215940000',
    counterfactualGrossDeltaMicros: '351950000',
    counterfactualModeledSessionFeesMicros: '550000',
    modeledSessionFeesSavedMicros: '1180000',
    counterfactualNetAfterModeledSessionFeesMicros: '-216490000',
    counterfactualNetHoldingPostedFeesMicros: '-217670000',
    counterfactualGrossExcludingDominantWinnerMicros: '-215940000',
  })
  expect(r24.joint.counterfactualNetAfterModeledSessionFeesMicros).toBe('-216490000')
  expect(r24.incrementalModeledSessionNetDeltaMicros).toMatchObject({
    p2OverControl: '353130000',
    reentryOverControl: '0',
    jointOverControl: '353130000',
    jointOverP2: '0',
    jointOverReentry: '353130000',
  })

  const totalJointGrossExDom =
    BigInt(r23.joint.counterfactualGrossExcludingDominantWinnerMicros!) +
    BigInt(r24.joint.counterfactualGrossExcludingDominantWinnerMicros!)
  expect(totalJointGrossExDom).toBe(60480000n)

  const md = renderAuditMarkdown(report)
  expect(md).toContain('Realized P2 + reentry pair shadow')
  expect(md).toContain('| P2 single-leg |')
  expect(md).toContain('| Reentry gate |')
  expect(md).toContain('| Joint |')
})

test('handles early exit with canceled partial-fill remainder and feeds subsequent reentry gate', () => {
  const day = '2026-12-23'
  const audit = analyzeProfitability(
    wrap(
      makeV59PairSession({
        date: day,
        entries: [
          makeV59Entry({
            id: 'e1',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            shares: 100,
            xenonTag: 'P2_MID_SEMI',
            barCloseAt: `${day}T15:00:00.000Z`,
            decidedAt: `${day}T15:00:02.000Z`,
            p2Selected: true,
          }),
          makeV59Entry({
            id: 'e2',
            symbol: 'NVDA',
            side: OrderSide.Sell,
            shares: 60,
            xenonTag: 'P2_MID_SEMI',
            barCloseAt: `${day}T15:20:00.000Z`,
            decidedAt: `${day}T15:20:02.000Z`,
            p2Selected: true,
          }),
        ],
        orders: [
          order({
            id: 'o1-in',
            entryId: 'e1',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            status: OrderStatus.Canceled,
            quantityAtoms: atoms(100),
            limitMicros: '100000000',
            openedAt: `${day}T15:00:03.000Z`,
            terminalAt: `${day}T15:00:20.000Z`,
          }),
          order({
            id: 'o1-out',
            entryId: null,
            symbol: 'NVDA',
            side: OrderSide.Sell,
            status: OrderStatus.Filled,
            quantityAtoms: atoms(60),
            limitMicros: '100500000',
            openedAt: `${day}T15:10:00.000Z`,
            terminalAt: `${day}T15:10:02.000Z`,
          }),
          order({
            id: 'o2-in',
            entryId: 'e2',
            symbol: 'NVDA',
            side: OrderSide.Sell,
            status: OrderStatus.Filled,
            quantityAtoms: atoms(60),
            limitMicros: '100500000',
            openedAt: `${day}T15:20:03.000Z`,
            terminalAt: `${day}T15:20:05.000Z`,
          }),
          order({
            id: 'o2-out',
            entryId: null,
            symbol: 'NVDA',
            side: OrderSide.Buy,
            status: OrderStatus.Filled,
            quantityAtoms: atoms(60),
            limitMicros: '101500000',
            openedAt: `${day}T15:30:00.000Z`,
            terminalAt: `${day}T15:30:02.000Z`,
          }),
        ],
        fills: [
          fill({
            id: 'f1-in',
            orderId: 'o1-in',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            at: `${day}T15:00:05.000Z`,
            ...fillAtoms(60, '100.00'),
            feeMicros: '0',
            realizedMicros: '0',
          }),
          fill({
            id: 'f1-out',
            orderId: 'o1-out',
            symbol: 'NVDA',
            side: OrderSide.Sell,
            at: `${day}T15:10:02.000Z`,
            ...fillAtoms(60, '101.00'),
            feeMicros: '0',
            realizedMicros: '60000000',
          }),
          fill({
            id: 'f2-in',
            orderId: 'o2-in',
            symbol: 'NVDA',
            side: OrderSide.Sell,
            at: `${day}T15:20:05.000Z`,
            ...fillAtoms(60, '101.00'),
            feeMicros: '0',
            realizedMicros: '0',
          }),
          fill({
            id: 'f2-out',
            orderId: 'o2-out',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            at: `${day}T15:30:02.000Z`,
            ...fillAtoms(60, '102.00'),
            feeMicros: '0',
            realizedMicros: '-60000000',
          }),
        ],
      }),
    ),
  )
  const rp = audit.sessions[0]!.xenonAttribution!.realizedPairShadow!
  expect(rp.reentryRejectionByReason).toEqual({ OPPOSITE_SIDE_REENTRY_BLOCKED: 1 })
  expect(rp.reentryOnly).toMatchObject({
    computable: true,
    droppedEntries: 1,
    droppedFilledEntries: 1,
    avoidedLossGrossMicros: '60000000',
    counterfactualGrossRealizedMicros: '60000000',
  })
})

test('fails closed on missing decidedAt, non-causal fill timestamp, and excludes non-prior close', () => {
  const day = '2026-12-23'
  // (a) Missing decidedAt
  const missingDec = analyzeProfitability(
    wrap(
      makeV59PairSession({
        date: day,
        entries: [
          makeV59Entry({
            id: 'e1',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            shares: 10,
            xenonTag: 'P2_MID_SEMI',
            p2Selected: true,
          }),
        ],
      }),
    ),
  ).sessions[0]!.xenonAttribution!.realizedPairShadow!
  expect(missingDec.missingDecidedAtEntries).toBe(1)
  expect(missingDec.reentryOnly.computable).toBe(false)
  expect(missingDec.reentryOnly.counterfactualGrossRealizedMicros).toBeNull()
  expect(missingDec.joint.computable).toBe(false)
  expect(missingDec.joint.counterfactualGrossRealizedMicros).toBeNull()

  // (b) Entry fill strictly before decidedAt
  const nonCausal = analyzeProfitability(
    wrap(
      makeV59PairSession({
        date: day,
        entries: [
          makeV59Entry({
            id: 'e1',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            shares: 10,
            xenonTag: 'P2_MID_SEMI',
            decidedAt: `${day}T15:00:10.000Z`,
            p2Selected: true,
          }),
        ],
        orders: [
          order({
            id: 'o1-in',
            entryId: 'e1',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            quantityAtoms: atoms(10),
            limitMicros: '100000000',
            openedAt: `${day}T15:00:01.000Z`,
            terminalAt: `${day}T15:00:05.000Z`,
          }),
          order({
            id: 'o1-out',
            entryId: null,
            symbol: 'NVDA',
            side: OrderSide.Sell,
            quantityAtoms: atoms(10),
            limitMicros: '99000000',
            openedAt: `${day}T15:10:00.000Z`,
            terminalAt: `${day}T15:10:02.000Z`,
          }),
        ],
        fills: [
          fill({
            id: 'f1-in',
            orderId: 'o1-in',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            at: `${day}T15:00:05.000Z`,
            ...fillAtoms(10, '100.00'),
            feeMicros: '0',
            realizedMicros: '0',
          }),
          fill({
            id: 'f1-out',
            orderId: 'o1-out',
            symbol: 'NVDA',
            side: OrderSide.Sell,
            at: `${day}T15:10:02.000Z`,
            ...fillAtoms(10, '99.00'),
            feeMicros: '0',
            realizedMicros: '-10000000',
          }),
        ],
      }),
    ),
  ).sessions[0]!.xenonAttribution!.realizedPairShadow!
  expect(nonCausal.nonCausalDecisionEntries).toBe(1)
  expect(nonCausal.reentryOnly.computable).toBe(false)
  expect(nonCausal.joint.computable).toBe(false)

  // (c) Prior exit fill at exact decidedAt is NOT visible as prior close
  const sameInstantClose = analyzeProfitability(
    wrap(
      makeV59PairSession({
        date: day,
        entries: [
          makeV59Entry({
            id: 'e1',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            shares: 10,
            xenonTag: 'P2_MID_SEMI',
            decidedAt: `${day}T15:00:00.000Z`,
            p2Selected: true,
          }),
          makeV59Entry({
            id: 'e2',
            symbol: 'NVDA',
            side: OrderSide.Sell,
            shares: 10,
            xenonTag: 'P2_MID_SEMI',
            decidedAt: `${day}T15:10:00.000Z`,
            p2Selected: true,
          }),
        ],
        orders: [
          order({
            id: 'o1-in',
            entryId: 'e1',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            quantityAtoms: atoms(10),
            limitMicros: '100000000',
            openedAt: `${day}T15:00:01.000Z`,
            terminalAt: `${day}T15:00:02.000Z`,
          }),
          order({
            id: 'o1-out',
            entryId: null,
            symbol: 'NVDA',
            side: OrderSide.Sell,
            quantityAtoms: atoms(10),
            limitMicros: '99000000',
            openedAt: `${day}T15:09:59.000Z`,
            terminalAt: `${day}T15:10:00.000Z`,
          }),
          order({
            id: 'o2-in',
            entryId: 'e2',
            symbol: 'NVDA',
            side: OrderSide.Sell,
            quantityAtoms: atoms(10),
            limitMicros: '99000000',
            openedAt: `${day}T15:10:01.000Z`,
            terminalAt: `${day}T15:10:02.000Z`,
          }),
          order({
            id: 'o2-out',
            entryId: null,
            symbol: 'NVDA',
            side: OrderSide.Buy,
            quantityAtoms: atoms(10),
            limitMicros: '100000000',
            openedAt: `${day}T15:20:00.000Z`,
            terminalAt: `${day}T15:20:02.000Z`,
          }),
        ],
        fills: [
          fill({
            id: 'f1-in',
            orderId: 'o1-in',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            at: `${day}T15:00:02.000Z`,
            ...fillAtoms(10, '100.00'),
            feeMicros: '0',
            realizedMicros: '0',
          }),
          fill({
            id: 'f1-out',
            orderId: 'o1-out',
            symbol: 'NVDA',
            side: OrderSide.Sell,
            at: `${day}T15:10:00.000Z`,
            ...fillAtoms(10, '99.00'),
            feeMicros: '0',
            realizedMicros: '-10000000',
          }),
          fill({
            id: 'f2-in',
            orderId: 'o2-in',
            symbol: 'NVDA',
            side: OrderSide.Sell,
            at: `${day}T15:10:02.000Z`,
            ...fillAtoms(10, '99.00'),
            feeMicros: '0',
            realizedMicros: '0',
          }),
          fill({
            id: 'f2-out',
            orderId: 'o2-out',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            at: `${day}T15:20:02.000Z`,
            ...fillAtoms(10, '100.00'),
            feeMicros: '0',
            realizedMicros: '-10000000',
          }),
        ],
      }),
    ),
  ).sessions[0]!.xenonAttribution!.realizedPairShadow!
  expect(sameInstantClose.reentryOnly.droppedEntries).toBe(0)
})

test('counts P2/reentry overlap once in Joint and reports overlap dollars', () => {
  const day = '2026-12-23'
  const rp = analyzeProfitability(
    wrap(
      makeV59PairSession({
        date: day,
        entries: [
          makeV59Entry({
            id: 'e1',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            shares: 10,
            xenonTag: 'F3_W1A_L',
            barCloseAt: `${day}T14:32:00.000Z`,
            decidedAt: `${day}T14:32:02.000Z`,
            p2Selected: true,
          }),
          makeV59Entry({
            id: 'e2',
            symbol: 'NVDA',
            side: OrderSide.Sell,
            shares: 10,
            xenonTag: 'P2_MID_SEMI',
            barCloseAt: `${day}T15:16:00.000Z`,
            decidedAt: `${day}T15:16:02.000Z`,
            p2Selected: false,
            p2Revisited: true,
          }),
        ],
        orders: [
          order({
            id: 'o1-in',
            entryId: 'e1',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            quantityAtoms: atoms(10),
            limitMicros: '100000000',
            openedAt: `${day}T14:32:03.000Z`,
            terminalAt: `${day}T14:32:04.000Z`,
          }),
          order({
            id: 'o1-out',
            entryId: null,
            symbol: 'NVDA',
            side: OrderSide.Sell,
            quantityAtoms: atoms(10),
            limitMicros: '98000000',
            openedAt: `${day}T14:50:00.000Z`,
            terminalAt: `${day}T14:50:02.000Z`,
          }),
          order({
            id: 'o2-in',
            entryId: 'e2',
            symbol: 'NVDA',
            side: OrderSide.Sell,
            quantityAtoms: atoms(10),
            limitMicros: '98000000',
            openedAt: `${day}T15:16:03.000Z`,
            terminalAt: `${day}T15:16:04.000Z`,
          }),
          order({
            id: 'o2-out',
            entryId: null,
            symbol: 'NVDA',
            side: OrderSide.Buy,
            quantityAtoms: atoms(10),
            limitMicros: '101000000',
            openedAt: `${day}T15:30:00.000Z`,
            terminalAt: `${day}T15:30:02.000Z`,
          }),
        ],
        fills: [
          fill({
            id: 'f1-in',
            orderId: 'o1-in',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            at: `${day}T14:32:04.000Z`,
            ...fillAtoms(10, '100.00'),
            feeMicros: '0',
            realizedMicros: '0',
          }),
          fill({
            id: 'f1-out',
            orderId: 'o1-out',
            symbol: 'NVDA',
            side: OrderSide.Sell,
            at: `${day}T14:50:02.000Z`,
            ...fillAtoms(10, '98.00'),
            feeMicros: '0',
            realizedMicros: '-20000000',
          }),
          fill({
            id: 'f2-in',
            orderId: 'o2-in',
            symbol: 'NVDA',
            side: OrderSide.Sell,
            at: `${day}T15:16:04.000Z`,
            ...fillAtoms(10, '98.00'),
            feeMicros: '0',
            realizedMicros: '0',
          }),
          fill({
            id: 'f2-out',
            orderId: 'o2-out',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            at: `${day}T15:30:02.000Z`,
            ...fillAtoms(10, '101.00'),
            feeMicros: '0',
            realizedMicros: '-30000000',
          }),
        ],
      }),
    ),
  ).sessions[0]!.xenonAttribution!.realizedPairShadow!
  expect(rp.overlap).toEqual({
    entries: 1,
    filledEntries: 1,
    symbols: ['NVDA'],
    actualGrossRealizedMicros: '-30000000',
  })
  expect(rp.p2Only.avoidedLossGrossMicros).toBe('30000000')
  expect(rp.reentryOnly.avoidedLossGrossMicros).toBe('30000000')
  expect(rp.joint.avoidedLossGrossMicros).toBe('30000000')
  expect(rp.joint.droppedEntries).toBe(1)
  expect(rp.incrementalGrossDeltaMicros).toEqual({
    p2OverControl: '30000000',
    reentryOverControl: '30000000',
    jointOverControl: '30000000',
    jointOverP2: '0',
    jointOverReentry: '0',
  })
})

test('fails closed on prior-session carry-in and open residual position on dropped entry', () => {
  const day = '2026-12-23'
  const carry = analyzeProfitability(
    wrap(
      makeV59PairSession({
        date: day,
        openingPositions: [{ symbol: 'NVDA', quantityAtoms: atoms(10) }],
        entries: [
          makeV59Entry({
            id: 'e1',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            shares: 10,
            xenonTag: 'P2_MID_SEMI',
            decidedAt: `${day}T15:00:00.000Z`,
            p2Selected: true,
          }),
        ],
      }),
    ),
  ).sessions[0]!.xenonAttribution!.realizedPairShadow!
  expect(carry.priorSessionCarryPositions).toBe(1)
  expect(carry.reentryOnly.computable).toBe(false)
  expect(carry.joint.computable).toBe(false)

  const residual = analyzeProfitability(
    wrap(
      makeV59PairSession({
        date: day,
        entries: [
          makeV59Entry({
            id: 'e1',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            shares: 10,
            xenonTag: 'P2_MID_SEMI',
            decidedAt: `${day}T15:00:00.000Z`,
            p2Selected: false,
          }),
        ],
        orders: [
          order({
            id: 'o1-in',
            entryId: 'e1',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            quantityAtoms: atoms(10),
            limitMicros: '100000000',
            openedAt: `${day}T15:00:01.000Z`,
            terminalAt: `${day}T15:00:02.000Z`,
          }),
        ],
        fills: [
          fill({
            id: 'f1-in',
            orderId: 'o1-in',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            at: `${day}T15:00:02.000Z`,
            ...fillAtoms(10, '100.00'),
            feeMicros: '0',
            realizedMicros: '0',
          }),
        ],
      }),
    ),
  ).sessions[0]!.xenonAttribution!.realizedPairShadow!
  expect(residual.residualOpenPositions).toBe(1)
  expect(residual.p2Only.computable).toBe(false)
  expect(residual.p2Only.unattributedDroppedFilledEntries).toBe(1)
  expect(residual.joint.computable).toBe(false)
})

test('chains prevented reentries causally and fails closed on P2-window interaction in Joint', () => {
  const day = '2026-12-23'
  // Case A: Reentry unblocking — E1 (+win LONG), E2 (SHORT, dropped by reentry), E3 (LONG, admitted under chained counterfactual!)
  const caseA = analyzeProfitability(
    wrap(
      makeV59PairSession({
        date: day,
        entries: [
          makeV59Entry({
            id: 'e1',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            shares: 10,
            xenonTag: 'F3_W1A_L',
            barCloseAt: `${day}T14:32:00.000Z`,
            decidedAt: `${day}T14:32:02.000Z`,
            p2Selected: true,
          }),
          makeV59Entry({
            id: 'e2',
            symbol: 'NVDA',
            side: OrderSide.Sell,
            shares: 10,
            xenonTag: 'P2_MID_SEMI',
            barCloseAt: `${day}T15:00:00.000Z`,
            decidedAt: `${day}T15:00:02.000Z`,
            p2Selected: true,
          }),
          makeV59Entry({
            id: 'e3',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            shares: 10,
            xenonTag: 'P2_MID_SEMI',
            barCloseAt: `${day}T15:30:00.000Z`,
            decidedAt: `${day}T15:30:02.000Z`,
            p2Selected: true,
          }),
        ],
        orders: [
          order({
            id: 'o1-in',
            entryId: 'e1',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            quantityAtoms: atoms(10),
            limitMicros: '100000000',
            openedAt: `${day}T14:32:03.000Z`,
            terminalAt: `${day}T14:32:04.000Z`,
          }),
          order({
            id: 'o1-out',
            entryId: null,
            symbol: 'NVDA',
            side: OrderSide.Sell,
            quantityAtoms: atoms(10),
            limitMicros: '101000000',
            openedAt: `${day}T14:45:00.000Z`,
            terminalAt: `${day}T14:45:02.000Z`,
          }),
          order({
            id: 'o2-in',
            entryId: 'e2',
            symbol: 'NVDA',
            side: OrderSide.Sell,
            quantityAtoms: atoms(10),
            limitMicros: '101000000',
            openedAt: `${day}T15:00:03.000Z`,
            terminalAt: `${day}T15:00:04.000Z`,
          }),
          order({
            id: 'o2-out',
            entryId: null,
            symbol: 'NVDA',
            side: OrderSide.Buy,
            quantityAtoms: atoms(10),
            limitMicros: '102000000',
            openedAt: `${day}T15:15:00.000Z`,
            terminalAt: `${day}T15:15:02.000Z`,
          }),
          order({
            id: 'o3-in',
            entryId: 'e3',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            quantityAtoms: atoms(10),
            limitMicros: '102000000',
            openedAt: `${day}T15:30:03.000Z`,
            terminalAt: `${day}T15:30:04.000Z`,
          }),
          order({
            id: 'o3-out',
            entryId: null,
            symbol: 'NVDA',
            side: OrderSide.Sell,
            quantityAtoms: atoms(10),
            limitMicros: '104000000',
            openedAt: `${day}T15:45:00.000Z`,
            terminalAt: `${day}T15:45:02.000Z`,
          }),
        ],
        fills: [
          fill({
            id: 'f1-in',
            orderId: 'o1-in',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            at: `${day}T14:32:04.000Z`,
            ...fillAtoms(10, '100.00'),
            feeMicros: '0',
            realizedMicros: '0',
          }),
          fill({
            id: 'f1-out',
            orderId: 'o1-out',
            symbol: 'NVDA',
            side: OrderSide.Sell,
            at: `${day}T14:45:02.000Z`,
            ...fillAtoms(10, '101.00'),
            feeMicros: '0',
            realizedMicros: '10000000',
          }),
          fill({
            id: 'f2-in',
            orderId: 'o2-in',
            symbol: 'NVDA',
            side: OrderSide.Sell,
            at: `${day}T15:00:04.000Z`,
            ...fillAtoms(10, '101.00'),
            feeMicros: '0',
            realizedMicros: '0',
          }),
          fill({
            id: 'f2-out',
            orderId: 'o2-out',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            at: `${day}T15:15:02.000Z`,
            ...fillAtoms(10, '102.00'),
            feeMicros: '0',
            realizedMicros: '-10000000',
          }),
          fill({
            id: 'f3-in',
            orderId: 'o3-in',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            at: `${day}T15:30:04.000Z`,
            ...fillAtoms(10, '102.00'),
            feeMicros: '0',
            realizedMicros: '0',
          }),
          fill({
            id: 'f3-out',
            orderId: 'o3-out',
            symbol: 'NVDA',
            side: OrderSide.Sell,
            at: `${day}T15:45:02.000Z`,
            ...fillAtoms(10, '104.00'),
            feeMicros: '0',
            realizedMicros: '20000000',
          }),
        ],
      }),
    ),
  ).sessions[0]!.xenonAttribution!.realizedPairShadow!
  expect(caseA.preventedReentryUnblockedEntries).toBe(1)
  expect(caseA.reentryOnly.droppedEntries).toBe(1)
  expect(caseA.reentryOnly.droppedActualGrossRealizedMicros).toBe('-10000000')
  expect(caseA.reentryOnly.counterfactualGrossRealizedMicros).toBe('30000000')

  // Case B: P2 drops E1 (loss), E2 is blocked in reentryOnly, but admitted in Joint
  const caseB = analyzeProfitability(
    wrap(
      makeV59PairSession({
        date: day,
        entries: [
          makeV59Entry({
            id: 'e1',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            shares: 10,
            xenonTag: 'P2_MID_SEMI',
            barCloseAt: `${day}T15:00:00.000Z`,
            decidedAt: `${day}T15:00:02.000Z`,
            p2Selected: false,
          }),
          makeV59Entry({
            id: 'e2',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            shares: 10,
            xenonTag: 'P2_MID_SEMI',
            barCloseAt: `${day}T15:30:00.000Z`,
            decidedAt: `${day}T15:30:02.000Z`,
            p2Selected: true,
          }),
        ],
        orders: [
          order({
            id: 'o1-in',
            entryId: 'e1',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            quantityAtoms: atoms(10),
            limitMicros: '100000000',
            openedAt: `${day}T15:00:03.000Z`,
            terminalAt: `${day}T15:00:04.000Z`,
          }),
          order({
            id: 'o1-out',
            entryId: null,
            symbol: 'NVDA',
            side: OrderSide.Sell,
            quantityAtoms: atoms(10),
            limitMicros: '98000000',
            openedAt: `${day}T15:15:00.000Z`,
            terminalAt: `${day}T15:15:02.000Z`,
          }),
          order({
            id: 'o2-in',
            entryId: 'e2',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            quantityAtoms: atoms(10),
            limitMicros: '98000000',
            openedAt: `${day}T15:30:03.000Z`,
            terminalAt: `${day}T15:30:04.000Z`,
          }),
          order({
            id: 'o2-out',
            entryId: null,
            symbol: 'NVDA',
            side: OrderSide.Sell,
            quantityAtoms: atoms(10),
            limitMicros: '101000000',
            openedAt: `${day}T15:45:00.000Z`,
            terminalAt: `${day}T15:45:02.000Z`,
          }),
        ],
        fills: [
          fill({
            id: 'f1-in',
            orderId: 'o1-in',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            at: `${day}T15:00:04.000Z`,
            ...fillAtoms(10, '100.00'),
            feeMicros: '0',
            realizedMicros: '0',
          }),
          fill({
            id: 'f1-out',
            orderId: 'o1-out',
            symbol: 'NVDA',
            side: OrderSide.Sell,
            at: `${day}T15:15:02.000Z`,
            ...fillAtoms(10, '98.00'),
            feeMicros: '0',
            realizedMicros: '-20000000',
          }),
          fill({
            id: 'f2-in',
            orderId: 'o2-in',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            at: `${day}T15:30:04.000Z`,
            ...fillAtoms(10, '98.00'),
            feeMicros: '0',
            realizedMicros: '0',
          }),
          fill({
            id: 'f2-out',
            orderId: 'o2-out',
            symbol: 'NVDA',
            side: OrderSide.Sell,
            at: `${day}T15:45:02.000Z`,
            ...fillAtoms(10, '101.00'),
            feeMicros: '0',
            realizedMicros: '30000000',
          }),
        ],
      }),
    ),
  ).sessions[0]!.xenonAttribution!.realizedPairShadow!
  expect(caseB.reentryOnly.droppedEntries).toBe(1)
  expect(caseB.reentryOnly.droppedSymbols).toEqual(['NVDA'])
  expect(caseB.reentryOnly.counterfactualGrossRealizedMicros).toBe('-20000000')
  expect(caseB.joint.droppedEntries).toBe(1)
  expect(caseB.joint.counterfactualGrossRealizedMicros).toBe('30000000')

  // Case C: Reentry drops filled P2 leg 1 in window W while P2 leg 2 in window W revisited that filled window
  const caseC = analyzeProfitability(
    wrap(
      makeV59PairSession({
        date: day,
        entries: [
          makeV59Entry({
            id: 'e0',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            shares: 10,
            xenonTag: 'F3_W1A_L',
            barCloseAt: `${day}T14:32:00.000Z`,
            decidedAt: `${day}T14:32:02.000Z`,
            p2Selected: true,
          }),
          makeV59Entry({
            id: 'e1',
            symbol: 'NVDA',
            side: OrderSide.Sell,
            shares: 10,
            xenonTag: 'P2_MID_SEMI',
            barCloseAt: `${day}T15:16:00.000Z`,
            decidedAt: `${day}T15:16:02.000Z`,
            p2Selected: true,
          }),
          makeV59Entry({
            id: 'e2',
            symbol: 'SMH',
            side: OrderSide.Sell,
            shares: 10,
            xenonTag: 'P2_MID_SEMI',
            barCloseAt: `${day}T15:16:00.000Z`,
            decidedAt: `${day}T15:16:20.000Z`,
            p2Selected: false,
            p2Revisited: true,
          }),
        ],
        orders: [
          order({
            id: 'o0-in',
            entryId: 'e0',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            quantityAtoms: atoms(10),
            limitMicros: '100000000',
            openedAt: `${day}T14:32:03.000Z`,
            terminalAt: `${day}T14:32:04.000Z`,
          }),
          order({
            id: 'o0-out',
            entryId: null,
            symbol: 'NVDA',
            side: OrderSide.Sell,
            quantityAtoms: atoms(10),
            limitMicros: '99000000',
            openedAt: `${day}T14:50:00.000Z`,
            terminalAt: `${day}T14:50:02.000Z`,
          }),
          order({
            id: 'o1-in',
            entryId: 'e1',
            symbol: 'NVDA',
            side: OrderSide.Sell,
            quantityAtoms: atoms(10),
            limitMicros: '99000000',
            openedAt: `${day}T15:16:03.000Z`,
            terminalAt: `${day}T15:16:04.000Z`,
          }),
          order({
            id: 'o1-out',
            entryId: null,
            symbol: 'NVDA',
            side: OrderSide.Buy,
            quantityAtoms: atoms(10),
            limitMicros: '100000000',
            openedAt: `${day}T15:30:00.000Z`,
            terminalAt: `${day}T15:30:02.000Z`,
          }),
          order({
            id: 'o2-in',
            entryId: 'e2',
            symbol: 'SMH',
            side: OrderSide.Sell,
            quantityAtoms: atoms(10),
            limitMicros: '200000000',
            openedAt: `${day}T15:16:21.000Z`,
            terminalAt: `${day}T15:16:22.000Z`,
          }),
          order({
            id: 'o2-out',
            entryId: null,
            symbol: 'SMH',
            side: OrderSide.Buy,
            quantityAtoms: atoms(10),
            limitMicros: '201000000',
            openedAt: `${day}T15:30:00.000Z`,
            terminalAt: `${day}T15:30:02.000Z`,
          }),
        ],
        fills: [
          fill({
            id: 'f0-in',
            orderId: 'o0-in',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            at: `${day}T14:32:04.000Z`,
            ...fillAtoms(10, '100.00'),
            feeMicros: '0',
            realizedMicros: '0',
          }),
          fill({
            id: 'f0-out',
            orderId: 'o0-out',
            symbol: 'NVDA',
            side: OrderSide.Sell,
            at: `${day}T14:50:02.000Z`,
            ...fillAtoms(10, '99.00'),
            feeMicros: '0',
            realizedMicros: '-10000000',
          }),
          fill({
            id: 'f1-in',
            orderId: 'o1-in',
            symbol: 'NVDA',
            side: OrderSide.Sell,
            at: `${day}T15:16:04.000Z`,
            ...fillAtoms(10, '99.00'),
            feeMicros: '0',
            realizedMicros: '0',
          }),
          fill({
            id: 'f1-out',
            orderId: 'o1-out',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            at: `${day}T15:30:02.000Z`,
            ...fillAtoms(10, '100.00'),
            feeMicros: '0',
            realizedMicros: '-10000000',
          }),
          fill({
            id: 'f2-in',
            orderId: 'o2-in',
            symbol: 'SMH',
            side: OrderSide.Sell,
            at: `${day}T15:16:22.000Z`,
            ...fillAtoms(10, '200.00'),
            feeMicros: '0',
            realizedMicros: '0',
          }),
          fill({
            id: 'f2-out',
            orderId: 'o2-out',
            symbol: 'SMH',
            side: OrderSide.Buy,
            at: `${day}T15:30:02.000Z`,
            ...fillAtoms(10, '201.00'),
            feeMicros: '0',
            realizedMicros: '-10000000',
          }),
        ],
      }),
    ),
  ).sessions[0]!.xenonAttribution!.realizedPairShadow!
  expect(caseC.p2ReentryWindowInteractionEntries).toBe(1)
  expect(caseC.joint.computable).toBe(false)
  expect(caseC.joint.counterfactualGrossRealizedMicros).toBeNull()
})

test('attributes unsubmitted expired JEV_V59 intents as PRE_SUBMIT WindowExpiry', () => {
  const day = '2026-12-23'
  const ts = (hhmm: string) => `${day}T${hhmm}:00.000Z`
  const audit = analyzeProfitability(
    wrap({
      ...session,
      date: day,
      dayStartAt: ts('05:00'),
      asOf: '2026-12-24T01:10:00.000Z',
      calendar: { openAt: ts('14:30'), closeAt: ts('21:00') },
      controller: [pass(ts('19:03'))],
      reconciliation: {
        at: '2026-12-24T01:05:00.000Z',
        positionsAt: '2026-12-24T01:04:00.000Z',
        exact: true,
        coversActivity: true,
        positionCount: 0,
        positions: [],
      },
      entries: [
        {
          id: 'e-nvda-expired-retry',
          sleeve: 'JEV_V59',
          symbol: 'NVDA',
          side: OrderSide.Buy,
          quantityAtoms: atoms(183),
          signalMicros: '139030000',
          referenceMicros: '139040000',
          holdMinutes: 149,
          xenonTag: 'P2_MID_SEMI',
          barCloseAt: ts('19:03'),
          decidedAt: ts('19:03'),
          intentTerminalOutcome: TerminalOutcome.Expired,
        },
      ],
      orders: [],
      fills: [],
      market: { bars: [], quotes: [] },
    }),
  )
  const s = audit.sessions[0]!
  expect(s.entries[0]).toMatchObject({
    id: 'e-nvda-expired-retry',
    filledQuantityAtoms: '0',
    orderIds: [],
    skipReason: EntrySkipReason.WindowExpiry,
  })
  expect(s.skipAttribution?.byReason[EntrySkipReason.WindowExpiry]).toBe(1)
  expect(s.skipAttribution?.legs).toEqual([
    expect.objectContaining({
      id: 'e-nvda-expired-retry',
      stage: 'PRE_SUBMIT',
      reason: EntrySkipReason.WindowExpiry,
      detail: 'Intent terminated before broker order submission',
    }),
  ])
  expect(s.xenonAttribution?.byPhase.rolling.expiredZeroFillEntries).toBe(1)
})

test('realizedPairShadow separates avoided loss and foregone gain per closed position before netting', () => {
  const day = '2026-12-24'
  const rp = analyzeProfitability(
    wrap(
      makeV59PairSession({
        date: day,
        entries: [
          makeV59Entry({
            id: 'e-nvda-keep',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            shares: 10,
            xenonTag: 'P2_MID_SEMI',
            barCloseAt: `${day}T15:16:00.000Z`,
            decidedAt: `${day}T15:16:02.000Z`,
            p2Selected: true,
          }),
          makeV59Entry({
            id: 'e-smh-loss',
            symbol: 'SMH',
            side: OrderSide.Buy,
            shares: 10,
            xenonTag: 'P2_MID_SEMI',
            barCloseAt: `${day}T15:16:00.000Z`,
            decidedAt: `${day}T15:16:20.000Z`,
            p2Selected: false,
            p2Revisited: true,
          }),
          makeV59Entry({
            id: 'e-qqq-win',
            symbol: 'QQQ',
            side: OrderSide.Buy,
            shares: 10,
            xenonTag: 'P2_MID_ETF',
            barCloseAt: `${day}T15:17:00.000Z`,
            decidedAt: `${day}T15:17:02.000Z`,
            p2Selected: false,
            p2Revisited: true,
          }),
        ],
        orders: [
          order({
            id: 'o-nvda-in',
            entryId: 'e-nvda-keep',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            quantityAtoms: atoms(10),
            limitMicros: '100000000',
            openedAt: `${day}T15:16:03.000Z`,
            terminalAt: `${day}T15:16:04.000Z`,
          }),
          order({
            id: 'o-nvda-out',
            entryId: null,
            symbol: 'NVDA',
            side: OrderSide.Sell,
            quantityAtoms: atoms(10),
            limitMicros: '102000000',
            openedAt: `${day}T16:00:00.000Z`,
            terminalAt: `${day}T16:00:02.000Z`,
          }),
          order({
            id: 'o-smh-in',
            entryId: 'e-smh-loss',
            symbol: 'SMH',
            side: OrderSide.Buy,
            quantityAtoms: atoms(10),
            limitMicros: '200000000',
            openedAt: `${day}T15:16:21.000Z`,
            terminalAt: `${day}T15:16:22.000Z`,
          }),
          order({
            id: 'o-smh-out',
            entryId: null,
            symbol: 'SMH',
            side: OrderSide.Sell,
            quantityAtoms: atoms(10),
            limitMicros: '185000000',
            openedAt: `${day}T16:00:00.000Z`,
            terminalAt: `${day}T16:00:04.000Z`,
          }),
          order({
            id: 'o-qqq-in',
            entryId: 'e-qqq-win',
            symbol: 'QQQ',
            side: OrderSide.Buy,
            quantityAtoms: atoms(10),
            limitMicros: '500000000',
            openedAt: `${day}T15:17:03.000Z`,
            terminalAt: `${day}T15:17:04.000Z`,
          }),
          order({
            id: 'o-qqq-out',
            entryId: null,
            symbol: 'QQQ',
            side: OrderSide.Sell,
            quantityAtoms: atoms(10),
            limitMicros: '506000000',
            openedAt: `${day}T16:00:00.000Z`,
            terminalAt: `${day}T16:00:02.000Z`,
          }),
        ],
        fills: [
          fill({
            id: 'f-nvda-in',
            orderId: 'o-nvda-in',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            at: `${day}T15:16:04.000Z`,
            ...fillAtoms(10, '100.00'),
            feeMicros: '0',
            realizedMicros: '0',
          }),
          fill({
            id: 'f-nvda-out',
            orderId: 'o-nvda-out',
            symbol: 'NVDA',
            side: OrderSide.Sell,
            at: `${day}T16:00:02.000Z`,
            ...fillAtoms(10, '102.00'),
            feeMicros: '0',
            realizedMicros: '20000000',
          }),
          fill({
            id: 'f-smh-in',
            orderId: 'o-smh-in',
            symbol: 'SMH',
            side: OrderSide.Buy,
            at: `${day}T15:16:22.000Z`,
            ...fillAtoms(10, '200.00'),
            feeMicros: '0',
            realizedMicros: '0',
          }),
          // Two partial exits on the same SMH losing position: +$20 and -$120 = -$100 net closed loss.
          fill({
            id: 'f-smh-out-1',
            orderId: 'o-smh-out',
            symbol: 'SMH',
            side: OrderSide.Sell,
            at: `${day}T16:00:02.000Z`,
            ...fillAtoms(4, '205.00'),
            feeMicros: '0',
            realizedMicros: '20000000',
          }),
          fill({
            id: 'f-smh-out-2',
            orderId: 'o-smh-out',
            symbol: 'SMH',
            side: OrderSide.Sell,
            at: `${day}T16:00:04.000Z`,
            ...fillAtoms(6, '180.00'),
            feeMicros: '0',
            realizedMicros: '-120000000',
          }),
          fill({
            id: 'f-qqq-in',
            orderId: 'o-qqq-in',
            symbol: 'QQQ',
            side: OrderSide.Buy,
            at: `${day}T15:17:04.000Z`,
            ...fillAtoms(10, '500.00'),
            feeMicros: '0',
            realizedMicros: '0',
          }),
          fill({
            id: 'f-qqq-out',
            orderId: 'o-qqq-out',
            symbol: 'QQQ',
            side: OrderSide.Sell,
            at: `${day}T16:00:02.000Z`,
            ...fillAtoms(10, '506.00'),
            feeMicros: '0',
            realizedMicros: '60000000',
          }),
        ],
      }),
    ),
  ).sessions[0]!.xenonAttribution!.realizedPairShadow!
  expect(rp.p2Only).toMatchObject({
    computable: true,
    droppedEntries: 2,
    droppedFilledEntries: 2,
    droppedActualGrossRealizedMicros: '-40000000',
    avoidedLossGrossMicros: '100000000',
    foregoneGainGrossMicros: '60000000',
    counterfactualGrossDeltaMicros: '40000000',
    counterfactualGrossRealizedMicros: '20000000',
  })
})

test('realizedPairShadow matches P2 window timestamps by instant, grace window, and separates distinct windows', () => {
  const day = '2026-12-24'
  const runCase = (revisitBarCloseAt: string) =>
    analyzeProfitability(
      wrap(
        makeV59PairSession({
          date: day,
          entries: [
            makeV59Entry({
              id: 'e0',
              symbol: 'NVDA',
              side: OrderSide.Buy,
              shares: 10,
              xenonTag: 'F3_W1A_L',
              barCloseAt: `${day}T14:32:00.000Z`,
              decidedAt: `${day}T14:32:02.000Z`,
              p2Selected: true,
            }),
            makeV59Entry({
              id: 'e1',
              symbol: 'NVDA',
              side: OrderSide.Sell,
              shares: 10,
              xenonTag: 'P2_MID_SEMI',
              barCloseAt: `${day}T15:16:00.000Z`,
              decidedAt: `${day}T15:16:02.000Z`,
              p2Selected: true,
            }),
            makeV59Entry({
              id: 'e2',
              symbol: 'SMH',
              side: OrderSide.Sell,
              shares: 10,
              xenonTag: 'P2_MID_SEMI',
              barCloseAt: revisitBarCloseAt,
              decidedAt: `${day}T15:31:02.000Z`,
              p2Selected: false,
              p2Revisited: true,
            }),
          ],
          orders: [
            order({
              id: 'o0-in',
              entryId: 'e0',
              symbol: 'NVDA',
              side: OrderSide.Buy,
              quantityAtoms: atoms(10),
              limitMicros: '100000000',
              openedAt: `${day}T14:32:03.000Z`,
              terminalAt: `${day}T14:32:04.000Z`,
            }),
            order({
              id: 'o0-out',
              entryId: null,
              symbol: 'NVDA',
              side: OrderSide.Sell,
              quantityAtoms: atoms(10),
              limitMicros: '99000000',
              openedAt: `${day}T14:50:00.000Z`,
              terminalAt: `${day}T14:50:02.000Z`,
            }),
            order({
              id: 'o1-in',
              entryId: 'e1',
              symbol: 'NVDA',
              side: OrderSide.Sell,
              quantityAtoms: atoms(10),
              limitMicros: '99000000',
              openedAt: `${day}T15:16:03.000Z`,
              terminalAt: `${day}T15:16:04.000Z`,
            }),
            order({
              id: 'o1-out',
              entryId: null,
              symbol: 'NVDA',
              side: OrderSide.Buy,
              quantityAtoms: atoms(10),
              limitMicros: '100000000',
              openedAt: `${day}T15:30:00.000Z`,
              terminalAt: `${day}T15:30:02.000Z`,
            }),
            order({
              id: 'o2-in',
              entryId: 'e2',
              symbol: 'SMH',
              side: OrderSide.Sell,
              quantityAtoms: atoms(10),
              limitMicros: '200000000',
              openedAt: `${day}T15:31:03.000Z`,
              terminalAt: `${day}T15:31:04.000Z`,
            }),
            order({
              id: 'o2-out',
              entryId: null,
              symbol: 'SMH',
              side: OrderSide.Buy,
              quantityAtoms: atoms(10),
              limitMicros: '201000000',
              openedAt: `${day}T15:40:00.000Z`,
              terminalAt: `${day}T15:40:02.000Z`,
            }),
          ],
          fills: [
            fill({
              id: 'f0-in',
              orderId: 'o0-in',
              symbol: 'NVDA',
              side: OrderSide.Buy,
              at: `${day}T14:32:04.000Z`,
              ...fillAtoms(10, '100.00'),
              feeMicros: '0',
              realizedMicros: '0',
            }),
            fill({
              id: 'f0-out',
              orderId: 'o0-out',
              symbol: 'NVDA',
              side: OrderSide.Sell,
              at: `${day}T14:50:02.000Z`,
              ...fillAtoms(10, '99.00'),
              feeMicros: '0',
              realizedMicros: '-10000000',
            }),
            fill({
              id: 'f1-in',
              orderId: 'o1-in',
              symbol: 'NVDA',
              side: OrderSide.Sell,
              at: `${day}T15:16:04.000Z`,
              ...fillAtoms(10, '99.00'),
              feeMicros: '0',
              realizedMicros: '0',
            }),
            fill({
              id: 'f1-out',
              orderId: 'o1-out',
              symbol: 'NVDA',
              side: OrderSide.Buy,
              at: `${day}T15:30:02.000Z`,
              ...fillAtoms(10, '100.00'),
              feeMicros: '0',
              realizedMicros: '-10000000',
            }),
            fill({
              id: 'f2-in',
              orderId: 'o2-in',
              symbol: 'SMH',
              side: OrderSide.Sell,
              at: `${day}T15:31:04.000Z`,
              ...fillAtoms(10, '200.00'),
              feeMicros: '0',
              realizedMicros: '0',
            }),
            fill({
              id: 'f2-out',
              orderId: 'o2-out',
              symbol: 'SMH',
              side: OrderSide.Buy,
              at: `${day}T15:40:02.000Z`,
              ...fillAtoms(10, '201.00'),
              feeMicros: '0',
              realizedMicros: '-10000000',
            }),
          ],
        }),
      ),
    ).sessions[0]!.xenonAttribution!.realizedPairShadow!

  // Same instant with nanosecond encoding fails closed.
  const sameInstant = runCase(`${day}T15:16:00.000000000Z`)
  expect(sameInstant.p2ReentryWindowInteractionEntries).toBe(1)
  expect(sameInstant.joint.computable).toBe(false)
  expect(sameInstant.joint.counterfactualGrossRealizedMicros).toBeNull()

  // Grace-minute revisit (+1m within the 2-minute grace window) fails closed.
  const graceRevisit = runCase(`${day}T15:17:00.000Z`)
  expect(graceRevisit.p2ReentryWindowInteractionEntries).toBe(1)
  expect(graceRevisit.joint.computable).toBe(false)
  expect(graceRevisit.joint.counterfactualGrossRealizedMicros).toBeNull()

  // Distinct rolling P2 window (+15m later) does not falsely trigger interaction.
  const distinctWindow = runCase(`${day}T15:31:00.000Z`)
  expect(distinctWindow.p2ReentryWindowInteractionEntries).toBe(0)
  expect(distinctWindow.joint.computable).toBe(true)
})

test('preserves PRE_SUBMIT WindowExpiry attribution alongside realizedPairShadow reentry drop', () => {
  const day = '2026-12-23'
  const s = analyzeProfitability(
    wrap(
      makeV59PairSession({
        date: day,
        entries: [
          makeV59Entry({
            id: 'e1',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            shares: 10,
            xenonTag: 'F3_W1A_L',
            barCloseAt: `${day}T14:33:00.000Z`,
            decidedAt: `${day}T14:33:03.000Z`,
            p2Selected: true,
          }),
          makeV59Entry({
            id: 'e2',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            shares: 10,
            xenonTag: 'P2_MID_SEMI',
            barCloseAt: `${day}T16:32:00.000Z`,
            decidedAt: `${day}T16:32:53.000Z`,
            p2Selected: true,
          }),
          makeV59Entry({
            id: 'e3-expired',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            shares: 10,
            xenonTag: 'P2_MID_SEMI',
            barCloseAt: `${day}T19:03:00.000Z`,
            decidedAt: `${day}T19:03:24.000Z`,
            p2Selected: true,
            intentTerminalOutcome: TerminalOutcome.Expired,
          }),
        ],
        orders: [
          order({
            id: 'o1-in',
            entryId: 'e1',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            quantityAtoms: atoms(10),
            limitMicros: '134000000',
            openedAt: `${day}T14:33:04.000Z`,
            terminalAt: `${day}T14:33:05.000Z`,
          }),
          order({
            id: 'o1-out',
            entryId: null,
            symbol: 'NVDA',
            side: OrderSide.Sell,
            quantityAtoms: atoms(10),
            limitMicros: '135000000',
            openedAt: `${day}T16:32:00.000Z`,
            terminalAt: `${day}T16:32:02.000Z`,
          }),
          order({
            id: 'o2-in',
            entryId: 'e2',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            quantityAtoms: atoms(10),
            limitMicros: '136000000',
            openedAt: `${day}T16:32:54.000Z`,
            terminalAt: `${day}T16:32:55.000Z`,
          }),
          order({
            id: 'o2-out',
            entryId: null,
            symbol: 'NVDA',
            side: OrderSide.Sell,
            quantityAtoms: atoms(10),
            limitMicros: '139000000',
            openedAt: `${day}T19:01:00.000Z`,
            terminalAt: `${day}T19:01:02.000Z`,
          }),
        ],
        fills: [
          fill({
            id: 'f1-in',
            orderId: 'o1-in',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            at: `${day}T14:33:05.000Z`,
            ...fillAtoms(10, '134.00'),
            feeMicros: '0',
            realizedMicros: '0',
          }),
          fill({
            id: 'f1-out',
            orderId: 'o1-out',
            symbol: 'NVDA',
            side: OrderSide.Sell,
            at: `${day}T16:32:02.000Z`,
            ...fillAtoms(10, '135.00'),
            feeMicros: '0',
            realizedMicros: '10000000',
          }),
          fill({
            id: 'f2-in',
            orderId: 'o2-in',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            at: `${day}T16:32:55.000Z`,
            ...fillAtoms(10, '136.00'),
            feeMicros: '0',
            realizedMicros: '0',
          }),
          fill({
            id: 'f2-out',
            orderId: 'o2-out',
            symbol: 'NVDA',
            side: OrderSide.Sell,
            at: `${day}T19:01:02.000Z`,
            ...fillAtoms(10, '139.00'),
            feeMicros: '0',
            realizedMicros: '30000000',
          }),
        ],
      }),
    ),
  ).sessions[0]!
  expect(s.skipAttribution?.legs).toEqual([
    expect.objectContaining({
      id: 'e3-expired',
      stage: 'PRE_SUBMIT',
      reason: EntrySkipReason.WindowExpiry,
    }),
  ])
  expect(s.xenonAttribution?.realizedPairShadow?.reentryRejectionByReason).toEqual({
    MAX_SYMBOL_ROUND_TRIPS_REACHED: 1,
  })
  expect(s.xenonAttribution?.realizedPairShadow?.reentryOnly).toMatchObject({
    computable: true,
    droppedEntries: 1,
    droppedFilledEntries: 0,
    droppedUnfilledEntries: 1,
  })
  expect(
    Result.isSuccess(
      Schema.decodeUnknownResult(
        AuditReceipt,
        strictParseOptions,
      )({
        schemaVersion: 'bayn.live-profitability-audit.v4' as const,
        sessions: [s],
      }),
    ),
  ).toBe(true)
})

test('aggregates evidenceDriftShadow matched-subset economics and preserves unfilled unknowns', () => {
  const v59Hash = '1'.repeat(64)
  const driftBase: Session = {
    ...session,
    date: '2026-12-24',
    dayStartAt: '2026-12-24T05:00:00.000Z',
    asOf: '2026-12-24T22:00:00.000Z',
    calendar: { openAt: '2026-12-24T14:30:00.000Z', closeAt: '2026-12-24T21:00:00.000Z' },
    postedFeeDebitMicros: '1730000',
    pendingFees: 0,
    missingFillEvents: 0,
    unverifiedDecisions: 0,
    market: { bars: [], quotes: [] },
    entries: [
      {
        id: 'e-qqq-admit',
        sleeve: 'JEV_V59',
        symbol: 'QQQ',
        side: OrderSide.Buy,
        quantityAtoms: atoms(10),
        signalMicros: '500000000',
        referenceMicros: '500000000',
        holdMinutes: 149,
        xenonTag: 'P2_MID_ETF',
        evidenceDriftShadow: {
          candidateId: 'jev-v59-evidence-drift-p2-reversal.v1',
          policyHash: v59Hash,
          comparisonHash: 'a'.repeat(64),
          admitted: true,
          rejectionKind: null,
          rejectedSymbol: null,
          observationAnchorKind: 'tight-quote-midpoint',
          pricingAnchorKind: 'tight-quote-midpoint',
          originatingSignalMinute: 45,
        },
      },
      {
        id: 'e-nvda-reject',
        sleeve: 'JEV_V59',
        symbol: 'NVDA',
        side: OrderSide.Buy,
        quantityAtoms: atoms(10),
        signalMicros: '142935000',
        referenceMicros: '142760000',
        holdMinutes: 149,
        xenonTag: 'P2_MID_SEMI',
        evidenceDriftShadow: {
          candidateId: 'jev-v59-evidence-drift-p2-reversal.v1',
          policyHash: v59Hash,
          comparisonHash: 'b'.repeat(64),
          admitted: false,
          rejectionKind: 'SIGNAL_BAR_REVERSAL',
          rejectedSymbol: 'NVDA',
          observationAnchorKind: 'tight-quote-midpoint',
          pricingAnchorKind: 'tight-quote-midpoint',
          originatingSignalMinute: 45,
        },
      },
      {
        id: 'e-tsla-unfilled-reject',
        sleeve: 'JEV_V59',
        symbol: 'TSLA',
        side: OrderSide.Sell,
        quantityAtoms: atoms(5),
        signalMicros: '398550000',
        referenceMicros: '398550000',
        holdMinutes: 119,
        xenonTag: 'F1_MEGA_HEDGE',
        evidenceDriftShadow: {
          candidateId: 'jev-v59-evidence-drift-p2-reversal.v1',
          policyHash: v59Hash,
          comparisonHash: 'c'.repeat(64),
          admitted: false,
          rejectionKind: 'POST_OBSERVATION_CHASE',
          rejectedSymbol: 'TSLA',
          observationAnchorKind: null,
          pricingAnchorKind: 'fresh-trade',
          originatingSignalMinute: null,
        },
      },
      {
        id: 'e-amd-unfilled-admit',
        sleeve: 'JEV_V59',
        symbol: 'AMD',
        side: OrderSide.Buy,
        quantityAtoms: atoms(5),
        signalMicros: '120000000',
        referenceMicros: '120000000',
        holdMinutes: 119,
        xenonTag: 'F3_W1A_L',
        evidenceDriftShadow: {
          candidateId: 'jev-v59-evidence-drift-p2-reversal.v1',
          policyHash: v59Hash,
          comparisonHash: 'd'.repeat(64),
          admitted: true,
          rejectionKind: null,
          rejectedSymbol: null,
          observationAnchorKind: 'tight-quote-midpoint',
          pricingAnchorKind: 'tight-quote-midpoint',
          originatingSignalMinute: null,
        },
      },
    ],
    orders: [
      order({
        id: 'o-qqq-in',
        entryId: 'e-qqq-admit',
        symbol: 'QQQ',
        side: OrderSide.Buy,
        quantityAtoms: atoms(10),
        limitMicros: '500500000',
        openedAt: '2026-12-24T15:17:05.000Z',
        terminalAt: '2026-12-24T15:17:06.000Z',
      }),
      order({
        id: 'o-qqq-out',
        entryId: null,
        symbol: 'QQQ',
        side: OrderSide.Sell,
        quantityAtoms: atoms(10),
        limitMicros: '490000000',
        openedAt: '2026-12-24T17:45:00.000Z',
        terminalAt: '2026-12-24T17:45:01.000Z',
      }),
      order({
        id: 'o-nvda-in',
        entryId: 'e-nvda-reject',
        symbol: 'NVDA',
        side: OrderSide.Buy,
        quantityAtoms: atoms(10),
        limitMicros: '142860000',
        openedAt: '2026-12-24T15:16:04.000Z',
        terminalAt: '2026-12-24T15:16:06.000Z',
      }),
      order({
        id: 'o-nvda-out',
        entryId: null,
        symbol: 'NVDA',
        side: OrderSide.Sell,
        quantityAtoms: atoms(10),
        limitMicros: '141060000',
        openedAt: '2026-12-24T17:44:44.000Z',
        terminalAt: '2026-12-24T17:44:47.000Z',
      }),
      order({
        id: 'o-tsla-cancel',
        entryId: 'e-tsla-unfilled-reject',
        symbol: 'TSLA',
        side: OrderSide.Sell,
        status: OrderStatus.Canceled,
        quantityAtoms: atoms(5),
        limitMicros: '398260000',
        openedAt: '2026-12-24T14:32:04.000Z',
        terminalAt: '2026-12-24T14:32:30.000Z',
      }),
      order({
        id: 'o-amd-cancel',
        entryId: 'e-amd-unfilled-admit',
        symbol: 'AMD',
        side: OrderSide.Buy,
        status: OrderStatus.Expired,
        quantityAtoms: atoms(5),
        limitMicros: '120050000',
        openedAt: '2026-12-24T14:33:04.000Z',
        terminalAt: '2026-12-24T14:33:30.000Z',
      }),
    ],
    fills: [
      fill({
        id: 'f-qqq-in',
        orderId: 'o-qqq-in',
        symbol: 'QQQ',
        side: OrderSide.Buy,
        at: '2026-12-24T15:17:06.000Z',
        quantityAtoms: atoms(10),
        priceAtoms: '500000000000',
        feeMicros: '0',
        realizedMicros: '0',
      }),
      fill({
        id: 'f-qqq-out',
        orderId: 'o-qqq-out',
        symbol: 'QQQ',
        side: OrderSide.Sell,
        at: '2026-12-24T17:45:01.000Z',
        quantityAtoms: atoms(10),
        priceAtoms: '498000000000',
        feeMicros: '0',
        realizedMicros: '-20000000',
      }),
      fill({
        id: 'f-nvda-in',
        orderId: 'o-nvda-in',
        symbol: 'NVDA',
        side: OrderSide.Buy,
        at: '2026-12-24T15:16:06.000Z',
        quantityAtoms: atoms(10),
        priceAtoms: '142690000000',
        feeMicros: '100000',
        realizedMicros: '0',
      }),
      fill({
        id: 'f-nvda-out',
        orderId: 'o-nvda-out',
        symbol: 'NVDA',
        side: OrderSide.Sell,
        at: '2026-12-24T17:44:47.000Z',
        quantityAtoms: atoms(10),
        priceAtoms: '141510000000',
        feeMicros: '150000',
        realizedMicros: '-11800000',
      }),
    ],
  }

  const report = analyzeProfitability(wrap(driftBase))
  const s = report.sessions[0]!
  expect(s.evidenceDriftShadow).toEqual({
    basis: 'ACTUAL_RECORDED_FILLS_DROPPED_SUBSET_ONLY',
    candidateId: 'jev-v59-evidence-drift-p2-reversal.v1',
    policyHash: v59Hash,
    eligibleEntries: 4,
    evaluatedEntries: 4,
    unevaluatedEligibleEntries: 0,
    matchRate: 1,
    admittedEntries: 2,
    rejectedEntries: 2,
    rejectedByKind: {
      POST_OBSERVATION_CHASE: 1,
      SIGNAL_BAR_REVERSAL: 1,
    },
    rejectedFilledEntries: 1,
    rejectedUnfilledEntries: 1,
    admittedUnfilledEntries: 1,
    unattributedRejectedFilledEntries: 0,
    missingAnchorEntries: 1,
    rejectedSymbols: ['NVDA', 'TSLA'],
    actualGrossRealizedMicros: '-31800000',
    rejectedActualGrossRealizedMicros: '-11800000',
    matchedCounterfactualGrossRealizedMicros: '-20000000',
    matchedCounterfactualGrossDeltaMicros: '11800000',
    matchedCounterfactualDirectFeesSavedMicros: '250000',
    unallocatedSessionPostedFeesMicros: '1730000',
  })
  const md = renderAuditMarkdown(report)
  expect(md).toContain('Evidence drift shadow (ACTUAL_RECORDED_FILLS_DROPPED_SUBSET_ONLY')
  expect(md).toContain('match 4/4 (100.0%)')
  expect(md).toContain('2 admitted (1 unfilled) / 2 rejected (1 filled, 1 unfilled')
  expect(md).toContain('missing anchors: 1')
})

test('fails closed on evidenceDriftShadow economics when open, unevaluated, unverified, or mixed candidates', () => {
  const v59Hash = '1'.repeat(64)
  const v50Hash = '2'.repeat(64)
  const baseSession: Session = {
    ...session,
    date: '2026-12-24',
    dayStartAt: '2026-12-24T05:00:00.000Z',
    asOf: '2026-12-24T22:00:00.000Z',
    calendar: { openAt: '2026-12-24T14:30:00.000Z', closeAt: '2026-12-24T21:00:00.000Z' },
    postedFeeDebitMicros: '0',
    pendingFees: 0,
    missingFillEvents: 0,
    unverifiedDecisions: 0,
    market: { bars: [], quotes: [] },
    entries: [
      {
        id: 'e-open',
        sleeve: 'JEV_V59',
        symbol: 'SMH',
        side: OrderSide.Buy,
        quantityAtoms: atoms(10),
        signalMicros: '250000000',
        referenceMicros: '250000000',
        holdMinutes: 149,
        xenonTag: 'P2_MID_SEMI',
        evidenceDriftShadow: {
          candidateId: 'jev-v59-evidence-drift-p2-reversal.v1',
          policyHash: v59Hash,
          comparisonHash: 'e'.repeat(64),
          admitted: false,
          rejectionKind: 'SIGNAL_BAR_REVERSAL',
          rejectedSymbol: 'SMH',
          observationAnchorKind: 'tight-quote-midpoint',
          pricingAnchorKind: 'tight-quote-midpoint',
          originatingSignalMinute: 45,
        },
      },
    ],
    orders: [
      order({
        id: 'o-smh-in',
        entryId: 'e-open',
        symbol: 'SMH',
        side: OrderSide.Buy,
        quantityAtoms: atoms(10),
        limitMicros: '250500000',
        openedAt: '2026-12-24T15:16:05.000Z',
        terminalAt: '2026-12-24T15:16:06.000Z',
      }),
      order({
        id: 'o-smh-out',
        entryId: null,
        symbol: 'SMH',
        side: OrderSide.Sell,
        quantityAtoms: atoms(10),
        limitMicros: '248000000',
        openedAt: '2026-12-24T17:45:00.000Z',
        terminalAt: '2026-12-24T17:45:01.000Z',
      }),
    ],
    fills: [
      fill({
        id: 'f-smh-in',
        orderId: 'o-smh-in',
        symbol: 'SMH',
        side: OrderSide.Buy,
        at: '2026-12-24T15:16:06.000Z',
        quantityAtoms: atoms(10),
        priceAtoms: '250000000000',
        feeMicros: '50000',
        realizedMicros: '0',
      }),
      fill({
        id: 'f-smh-out',
        orderId: 'o-smh-out',
        symbol: 'SMH',
        side: OrderSide.Sell,
        at: '2026-12-24T17:45:01.000Z',
        quantityAtoms: atoms(10),
        priceAtoms: '248000000000',
        feeMicros: '50000',
        realizedMicros: '-20000000',
      }),
    ],
  }

  // (a) Open rejected filled entry stays unattributed
  const openDrift = analyzeProfitability(
    wrap({ ...baseSession, orders: [baseSession.orders[0]!], fills: [baseSession.fills[0]!] }),
  ).sessions[0]!.evidenceDriftShadow
  expect(openDrift).toMatchObject({
    rejectedFilledEntries: 1,
    unattributedRejectedFilledEntries: 1,
    rejectedActualGrossRealizedMicros: null,
    matchedCounterfactualGrossRealizedMicros: null,
    matchedCounterfactualGrossDeltaMicros: null,
    matchedCounterfactualDirectFeesSavedMicros: null,
  })

  // (b) Unevaluated eligible entry sets matchRate=0.5 and nulls matched economics
  const unevaluatedDrift = analyzeProfitability(
    wrap({
      ...baseSession,
      entries: [
        baseSession.entries[0]!,
        {
          id: 'e-uneval',
          sleeve: 'JEV_V59',
          symbol: 'QQQ',
          side: OrderSide.Buy,
          quantityAtoms: atoms(5),
          signalMicros: '500000000',
          referenceMicros: '500000000',
          holdMinutes: 149,
          xenonTag: 'P2_MID_ETF',
        },
      ],
    }),
  ).sessions[0]!.evidenceDriftShadow
  expect(unevaluatedDrift).toMatchObject({
    eligibleEntries: 2,
    evaluatedEntries: 1,
    unevaluatedEligibleEntries: 1,
    matchRate: 0.5,
    rejectedActualGrossRealizedMicros: null,
    matchedCounterfactualGrossDeltaMicros: null,
  })

  // (c) unverifiedDecisions > 0 nulls matched economics
  const unverifiedDrift = analyzeProfitability(wrap({ ...baseSession, unverifiedDecisions: 1 })).sessions[0]!
    .evidenceDriftShadow
  expect(unverifiedDrift).toMatchObject({
    rejectedActualGrossRealizedMicros: null,
    matchedCounterfactualGrossDeltaMicros: null,
  })

  // (d) Mixed candidateIds/policyHashes null candidateId/policyHash and matched economics
  const mixedDrift = analyzeProfitability(
    wrap({
      ...baseSession,
      entries: [
        baseSession.entries[0]!,
        {
          id: 'e-v50',
          sleeve: 'JEV_V50',
          symbol: 'AAPL',
          side: OrderSide.Buy,
          quantityAtoms: atoms(5),
          signalMicros: '200000000',
          referenceMicros: '200000000',
          holdMinutes: 30,
          evidenceDriftShadow: {
            candidateId: 'jev-composite-reversal-drift.v1',
            policyHash: v50Hash,
            comparisonHash: 'f'.repeat(64),
            admitted: true,
            rejectionKind: null,
            rejectedSymbol: null,
            observationAnchorKind: 'tight-quote-midpoint',
            pricingAnchorKind: 'tight-quote-midpoint',
            originatingSignalMinute: null,
          },
        },
      ],
    }),
  ).sessions[0]!.evidenceDriftShadow
  expect(mixedDrift).toMatchObject({
    candidateId: null,
    policyHash: null,
    rejectedActualGrossRealizedMicros: null,
    matchedCounterfactualGrossDeltaMicros: null,
  })

  // (e) Sessions without evidenceDriftShadow omit the key entirely
  const { evidenceDriftShadow: _unused, ...entryWithoutDrift } = baseSession.entries[0]!
  const omitted = analyzeProfitability(wrap({ ...baseSession, entries: [entryWithoutDrift] })).sessions[0]!
  expect('evidenceDriftShadow' in omitted).toBe(false)
})

test('preserves PRE_SUBMIT WindowExpiry and keeps evidenceDriftShadow independent of overlapping P2 pair attribution', () => {
  const day = '2026-12-24'
  const ts = (hhmmss: string) => `${day}T${hhmmss}.000Z`
  const driftHash = '3'.repeat(64)
  const drift = (
    comparisonHash: string,
    admitted: boolean,
    symbol: string,
  ): NonNullable<Session['entries'][number]['evidenceDriftShadow']> => ({
    candidateId: 'jev-v59-evidence-drift-p2-reversal.v1',
    policyHash: driftHash,
    comparisonHash,
    admitted,
    rejectionKind: admitted ? null : 'SIGNAL_BAR_REVERSAL',
    rejectedSymbol: admitted ? null : symbol,
    observationAnchorKind: 'tight-quote-midpoint',
    pricingAnchorKind: 'tight-quote-midpoint',
    originatingSignalMinute: 45,
  })
  const report = analyzeProfitability(
    wrap(
      makeV59PairSession({
        date: day,
        postedFeeDebitMicros: '1730000',
        entries: [
          makeV59Entry({
            id: 'e-nvda-drift-only',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            shares: 183,
            xenonTag: 'P2_MID_SEMI',
            barCloseAt: ts('15:16:00'),
            decidedAt: ts('15:16:04'),
            p2Selected: true,
            evidenceDriftShadow: drift('a'.repeat(64), false, 'NVDA'),
          }),
          makeV59Entry({
            id: 'e-smh-overlap',
            symbol: 'SMH',
            side: OrderSide.Buy,
            shares: 57,
            xenonTag: 'P2_MID_SEMI',
            barCloseAt: ts('15:16:00'),
            decidedAt: ts('15:16:33'),
            p2Selected: false,
            p2Revisited: true,
            evidenceDriftShadow: drift('b'.repeat(64), false, 'SMH'),
          }),
          makeV59Entry({
            id: 'e-qqq-admit',
            symbol: 'QQQ',
            side: OrderSide.Buy,
            shares: 47,
            xenonTag: 'P2_MID_ETF',
            barCloseAt: ts('15:16:00'),
            decidedAt: ts('15:17:13'),
            p2Selected: false,
            p2Revisited: true,
            evidenceDriftShadow: drift('c'.repeat(64), true, 'QQQ'),
          }),
          makeV59Entry({
            id: 'e-nvda-expired',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            shares: 183,
            xenonTag: 'P2_MID_SEMI',
            barCloseAt: ts('19:03:00'),
            decidedAt: ts('19:03:24'),
            p2Selected: true,
            intentTerminalOutcome: TerminalOutcome.Expired,
            evidenceDriftShadow: drift('d'.repeat(64), true, 'NVDA'),
          }),
        ],
        orders: [
          order({
            id: 'o-nvda-in',
            entryId: 'e-nvda-drift-only',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            quantityAtoms: atoms(183),
            limitMicros: '142860000',
            openedAt: ts('15:16:05'),
            terminalAt: ts('15:16:06'),
          }),
          order({
            id: 'o-nvda-out',
            entryId: null,
            symbol: 'NVDA',
            side: OrderSide.Sell,
            quantityAtoms: atoms(183),
            limitMicros: '141060000',
            openedAt: ts('17:44:44'),
            terminalAt: ts('17:44:47'),
          }),
          order({
            id: 'o-smh-in',
            entryId: 'e-smh-overlap',
            symbol: 'SMH',
            side: OrderSide.Buy,
            quantityAtoms: atoms(57),
            limitMicros: '453710000',
            openedAt: ts('15:16:34'),
            terminalAt: ts('15:16:35'),
          }),
          order({
            id: 'o-smh-out',
            entryId: null,
            symbol: 'SMH',
            side: OrderSide.Sell,
            quantityAtoms: atoms(57),
            limitMicros: '448060000',
            openedAt: ts('17:45:59'),
            terminalAt: ts('17:46:03'),
          }),
          order({
            id: 'o-qqq-in',
            entryId: 'e-qqq-admit',
            symbol: 'QQQ',
            side: OrderSide.Buy,
            quantityAtoms: atoms(47),
            limitMicros: '682770000',
            openedAt: ts('15:17:14'),
            terminalAt: ts('15:17:16'),
          }),
          order({
            id: 'o-qqq-out',
            entryId: null,
            symbol: 'QQQ',
            side: OrderSide.Sell,
            quantityAtoms: atoms(47),
            limitMicros: '678790000',
            openedAt: ts('17:46:55'),
            terminalAt: ts('17:46:58'),
          }),
        ],
        fills: [
          fill({
            id: 'f-nvda-in',
            orderId: 'o-nvda-in',
            symbol: 'NVDA',
            side: OrderSide.Buy,
            at: ts('15:16:06'),
            ...fillAtoms(183, '142.69'),
            feeMicros: '0',
            realizedMicros: '0',
          }),
          fill({
            id: 'f-nvda-out',
            orderId: 'o-nvda-out',
            symbol: 'NVDA',
            side: OrderSide.Sell,
            at: ts('17:44:47'),
            ...fillAtoms(183, '141.51'),
            feeMicros: '0',
            realizedMicros: '-215940000',
          }),
          fill({
            id: 'f-smh-in',
            orderId: 'o-smh-in',
            symbol: 'SMH',
            side: OrderSide.Buy,
            at: ts('15:16:35'),
            ...fillAtoms(57, '453.65'),
            feeMicros: '0',
            realizedMicros: '0',
          }),
          fill({
            id: 'f-smh-out',
            orderId: 'o-smh-out',
            symbol: 'SMH',
            side: OrderSide.Sell,
            at: ts('17:46:03'),
            ...fillAtoms(57, '449.26'),
            feeMicros: '0',
            realizedMicros: '-250130000',
          }),
          fill({
            id: 'f-qqq-in',
            orderId: 'o-qqq-in',
            symbol: 'QQQ',
            side: OrderSide.Buy,
            at: ts('15:17:16'),
            ...fillAtoms(47, '682.74'),
            feeMicros: '0',
            realizedMicros: '0',
          }),
          fill({
            id: 'f-qqq-out',
            orderId: 'o-qqq-out',
            symbol: 'QQQ',
            side: OrderSide.Sell,
            at: ts('17:46:58'),
            ...fillAtoms(47, '680.57'),
            feeMicros: '0',
            realizedMicros: '-101820000',
          }),
        ],
      }),
    ),
  )
  const s = report.sessions[0]!
  expect(s.skipAttribution?.legs).toEqual([
    expect.objectContaining({
      id: 'e-nvda-expired',
      stage: 'PRE_SUBMIT',
      reason: EntrySkipReason.WindowExpiry,
    }),
  ])
  // P2 drops SMH + QQQ (-$351.95); drift independently drops NVDA + SMH (-$466.07). Overlap (SMH) is not summed.
  expect(s.xenonAttribution?.realizedPairShadow?.p2Only).toMatchObject({
    computable: true,
    droppedSymbols: ['QQQ', 'SMH'],
    counterfactualGrossDeltaMicros: '351950000',
  })
  expect(s.evidenceDriftShadow).toMatchObject({
    basis: 'ACTUAL_RECORDED_FILLS_DROPPED_SUBSET_ONLY',
    eligibleEntries: 4,
    evaluatedEntries: 4,
    matchRate: 1,
    admittedEntries: 2,
    admittedUnfilledEntries: 1,
    rejectedEntries: 2,
    rejectedFilledEntries: 2,
    rejectedUnfilledEntries: 0,
    rejectedByKind: { SIGNAL_BAR_REVERSAL: 2 },
    rejectedSymbols: ['NVDA', 'SMH'],
    actualGrossRealizedMicros: '-567890000',
    rejectedActualGrossRealizedMicros: '-466070000',
    matchedCounterfactualGrossRealizedMicros: '-101820000',
    matchedCounterfactualGrossDeltaMicros: '466070000',
    unallocatedSessionPostedFeesMicros: '1730000',
  })
  expect(
    Result.isSuccess(
      Schema.decodeUnknownResult(
        AuditReceipt,
        strictParseOptions,
      )({
        schemaVersion: 'bayn.live-profitability-audit.v4' as const,
        sessions: [s],
      }),
    ),
  ).toBe(true)
})

test('propagates sorted unique strategyProtocolHashes and omits when absent', () => {
  const hashA = 'a'.repeat(64)
  const hashB = 'b'.repeat(64)
  const baseReport = analyzeProfitability(wrap(session))
  expect('strategyProtocolHashes' in baseReport.sessions[0]!).toBe(false)
  expect(renderAuditMarkdown(baseReport)).not.toContain('protocol')

  const singleReport = analyzeProfitability(wrap({ ...session, strategyProtocolHashes: [hashA] }))
  expect(singleReport.sessions[0]!.strategyProtocolHashes).toEqual([hashA])
  expect(renderAuditMarkdown(singleReport)).toContain(`; protocol: ${hashA.slice(0, 12)}.`)

  const multiReport = analyzeProfitability(wrap({ ...session, strategyProtocolHashes: [hashB, hashA] }))
  expect(multiReport.sessions[0]!.strategyProtocolHashes).toEqual([hashA, hashB])
  expect(renderAuditMarkdown(multiReport)).toContain(`; protocols: ${hashA.slice(0, 12)}, ${hashB.slice(0, 12)}.`)

  expect(Result.isFailure(decodeAuditInput(wrap({ ...session, strategyProtocolHashes: [] })))).toBe(true)
  expect(Result.isFailure(decodeAuditInput(wrap({ ...session, strategyProtocolHashes: [hashA, hashA] })))).toBe(true)
})
