import { expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { ConfigProvider, Console, Effect, Result, Schema } from 'effect'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AuditReceipt, AuditVerdict } from '@/tools/reports/scorecard/multi-horizon-scorecard-receipts'
import { OrderSide, OrderStatus, OrderType, TerminalOutcome } from '@/src/execution/contracts'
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
      expect.objectContaining({
        tag: 'F1_DIR_SEMI',
        entries: 1,
        fills: 2,
        afterDirectFeesMicros: '19500000',
        netRealizedMicros: null,
      }),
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
    postedFeeDebitMicros: '2390000',
    pendingFees: 0,
    market: { bars: [], quotes: [] },
  }

  const audit = analyzeProfitability(wrap(dec23Session))
  const s = audit.sessions[0]!
  expect(s.metrics.realizedMicros).toBe('671520000')
  expect(s.metrics.netRealizedMicros).toBe('669130000')
  expect(s.xenonAttribution?.byBasket).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        family: 'P2_MID',
        entryKind: 'SAME_SIDE_REENTRY',
        grossRealizedMicros: '583440000',
        policy: null,
      }),
      expect.objectContaining({
        family: 'P2_MID',
        entryKind: 'OPPOSITE_SIDE_REENTRY',
        grossRealizedMicros: '-188340000',
        policy: null,
      }),
      expect.objectContaining({ family: 'F1', entryKind: 'NO_FILL', entries: 1, fills: 0, grossRealizedMicros: '0' }),
    ]),
  )
  expect(s.xenonAttribution?.byPolicy).toMatchObject([
    { policy: null, entries: 5, fills: 8, grossRealizedMicros: '671520000' },
  ])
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

test('rejects retired shadow fields in AuditInput and AuditReceipt under strictParseOptions', () => {
  const baseEntry = {
    id: 'e-retired-shadow',
    sleeve: 'JEV_V59' as const,
    symbol: 'NVDA',
    side: OrderSide.Buy,
    quantityAtoms: atoms(10),
    signalMicros: '139030000',
    referenceMicros: '139040000',
    holdMinutes: 149,
    xenonTag: 'P2_MID_SEMI' as const,
    barCloseAt: '2026-11-27T15:00:00.000Z',
    decidedAt: '2026-11-27T15:00:01.000Z',
  }
  const retiredEntryFields: readonly Record<string, unknown>[] = [
    { p2SingleLegShadowSelected: true },
    { p2SingleLegShadowPolicyHash: 'a'.repeat(64) },
    { p2SingleLegShadowRevisitedFilledWindow: false },
    {
      evidenceDriftShadow: {
        candidateId: 'jev-v59-evidence-drift-p2-reversal.v1',
        policyHash: 'b'.repeat(64),
        comparisonHash: 'c'.repeat(64),
        admitted: true,
        rejectionKind: null,
        rejectedSymbol: null,
        observationAnchorKind: 'tight-quote-midpoint',
        pricingAnchorKind: 'tight-quote-midpoint',
        originatingSignalMinute: null,
      },
    },
  ]
  for (const field of retiredEntryFields) {
    expect(Result.isFailure(decodeAuditInput(wrap({ ...session, entries: [{ ...baseEntry, ...field }] })))).toBe(true)
  }

  const baseEval = {
    id: 'j-retired-shadow',
    cycleId: 'c1',
    decisionHash: 'd'.repeat(64),
    decisionStatus: 'NO_TRADE' as const,
    symbol: 'NVDA',
    side: OrderSide.Buy,
    xenonTag: 'P2_MID_SEMI' as const,
    admissionMode: 'VETO_ONLY' as const,
    usable: true,
    activeAdmitted: true,
    activeReason: null,
    convictionAdmitted: false,
    convictionReason: 'BOTH_CORE_UNCERTAIN',
    basketDroppedReason: null,
    decidedAt: '2026-11-27T15:00:01.000Z',
  }
  for (const field of [
    { p2SingleLegShadowSelected: true },
    { p2SingleLegShadowPolicyHash: 'a'.repeat(64) },
    { p2SingleLegShadowRevisitedFilledWindow: false },
  ]) {
    expect(Result.isFailure(decodeAuditInput(wrap({ ...session, jevEvaluations: [{ ...baseEval, ...field }] })))).toBe(
      true,
    )
  }

  const decodedInput = Result.getOrThrow(decodeAuditInput(wrap({ ...session, entries: [baseEntry] })))
  const report = analyzeProfitability(decodedInput)
  const decodeReceipt = Schema.decodeUnknownResult(AuditReceipt, strictParseOptions)
  const receipt = Result.getOrThrow(decodeReceipt(report))
  const entry = receipt.sessions[0]!.entries[0]!
  expect('p2SingleLegShadowSelected' in entry).toBe(false)
  expect('p2SingleLegShadowPolicyHash' in entry).toBe(false)
  expect('p2SingleLegShadowRevisitedFilledWindow' in entry).toBe(false)
  expect('evidenceDriftShadow' in entry).toBe(false)
  expect('evidenceDriftShadow' in receipt.sessions[0]!).toBe(false)
  expect('p2SingleLegShadow' in (receipt.sessions[0]!.xenonAttribution ?? {})).toBe(false)
  expect('realizedPairShadow' in (receipt.sessions[0]!.xenonAttribution ?? {})).toBe(false)

  for (const field of retiredEntryFields) {
    expect(
      Result.isFailure(
        decodeReceipt({
          ...report,
          sessions: [{ ...report.sessions[0]!, entries: [{ ...entry, ...field }] }],
        }),
      ),
    ).toBe(true)
  }
  expect(
    Result.isFailure(
      decodeReceipt({
        ...report,
        sessions: [
          { ...report.sessions[0]!, evidenceDriftShadow: { basis: 'ACTUAL_RECORDED_FILLS_DROPPED_SUBSET_ONLY' } },
        ],
      }),
    ),
  ).toBe(true)
  const xenonSession = analyzeProfitability(
    wrap({
      ...session,
      entries: [baseEntry],
      jevEvaluations: [baseEval],
    }),
  )
  expect(
    Result.isFailure(
      decodeReceipt({
        ...xenonSession,
        sessions: [
          {
            ...xenonSession.sessions[0]!,
            xenonAttribution: {
              ...xenonSession.sessions[0]!.xenonAttribution!,
              p2SingleLegShadow: { basis: 'ACTUAL_RECORDED_FILLS_DROPPED_SUBSET_ONLY' },
            },
          },
        ],
      }),
    ),
  ).toBe(true)
  expect(
    Result.isFailure(
      decodeReceipt({
        ...xenonSession,
        sessions: [
          {
            ...xenonSession.sessions[0]!,
            xenonAttribution: {
              ...xenonSession.sessions[0]!.xenonAttribution!,
              realizedPairShadow: { basis: 'ACTUAL_RECORDED_FILLS_DROPPED_SUBSET_ONLY' },
            },
          },
        ],
      }),
    ),
  ).toBe(true)
})

test('builds xenonAttribution and skipAttribution for a skip-only JEV_V60 session', () => {
  const day = '2026-12-29'
  const ts = (hhmm: string) => `${day}T${hhmm}:00.000Z`
  const audit = analyzeProfitability(
    wrap({
      ...session,
      date: day,
      dayStartAt: ts('05:00'),
      asOf: ts('21:10'),
      calendar: { openAt: ts('14:30'), closeAt: ts('21:00') },
      controller: [pass(ts('15:00'))],
      entries: [],
      orders: [],
      fills: [],
      market: { bars: [], quotes: [] },
      skippedEntries: [
        {
          id: 'skip-v60-1',
          sleeve: 'JEV_V60',
          symbol: 'NVDA',
          side: OrderSide.Buy,
          xenonTag: 'P2_MID_SEMI',
          reason: EntrySkipReason.InsufficientHeadroom,
          plannedNotionalMicros: '45000000000',
          barCloseAt: ts('15:00'),
          decidedAt: ts('15:00'),
          detail: 'Portfolio position or open-risk capacity reached',
        },
      ],
    }),
  )
  const s = audit.sessions[0]!
  expect(s.skipAttribution).toMatchObject({
    totalSkipped: 1,
    byReason: { [EntrySkipReason.InsufficientHeadroom]: 1 },
  })
  expect(s.xenonAttribution).toBeDefined()
  expect(s.xenonAttribution?.byPhase.rolling.entries).toBe(0)
})

test.each(['2026-01-05', '2029-01-02'])('withholds unpriced fee evidence on %s until the ledger posts', (date) => {
  const fixture = {
    ...healthy,
    fills: healthy.fills.map((row) => ({ ...row, feeMicros: '0' })),
    pendingFees: 0,
    postedFeeDebitMicros: '0',
  }
  const input = Result.getOrThrow(
    decodeAuditInput(JSON.parse(JSON.stringify(wrap(fixture)).replaceAll(blackFriday, date))),
  )
  const audit = analyzeProfitability(input)
  const before = Result.getOrThrow(Schema.decodeUnknownResult(AuditReceipt, strictParseOptions)(audit)).sessions[0]!
  expect(before.evidence.modeledSessionDateFeesMicros).toBeNull()
  expect(before.evidence.feeSettlementStatus).toBe('UNVERIFIED_FEES')
  expect(before.verdict).toBe(AuditVerdict.Insufficient)
  expect(before.extraCostSensitivity.breakEvenBpsPerSide).toBeNull()
  expect(before.decisionPriceSensitivity.repricedNetRealizedMicros).toBeNull()
  const after = analyzeProfitability(wrap({ ...input.sessions[0]!, postedFeeDebitMicros: '10000' })).sessions[0]!
  expect(after.evidence.feeSettlementStatus).toBe('SETTLED_POSTED_FEES')
  expect(after.verdict).toBe(AuditVerdict.Pass)
  expect(after.metrics.netRealizedMicros).toBe('39690000')
})

test('exposes awaiting-posting modeled session fees without fabricating ledger debits or passing profitable sessions', () => {
  const unpostedB0: Session = {
    ...healthy,
    fills: healthy.fills.map((row) => ({ ...row, feeMicros: '0' })),
    postedFeeDebitMicros: '0',
    pendingFees: 0,
  }
  const beforeReport = analyzeProfitability(wrap(unpostedB0))
  const before = Result.getOrThrow(Schema.decodeUnknownResult(AuditReceipt, strictParseOptions)(beforeReport))
    .sessions[0]!
  expect(before.evidence.feeSettlementStatus).toBe('AWAITING_POSTING')
  expect(before.evidence.modeledSessionDateFeesMicros).not.toBeNull()
  expect(BigInt(before.evidence.modeledSessionDateFeesMicros!)).toBeGreaterThan(0n)
  expect(before.verdict).toBe(AuditVerdict.Insufficient)
  expect(before.metrics).toMatchObject({
    realizedMicros: '39700000',
    directFeesMicros: '0',
    unallocatedPostedFeesMicros: '0',
    netRealizedMicros: '39700000',
  })
  expect(before.extraCostSensitivity).toEqual({ breakEvenBpsPerSide: null, netAfterOneBpPerSideMicros: null })
  expect(before.decisionPriceSensitivity.repricedNetRealizedMicros).toBeNull()
  expect(before.sipFillSensitivity.repricedNetRealizedMicros).toBeNull()
  const beforeMd = renderAuditMarkdown(beforeReport)
  expect(beforeMd).toContain('fee settlement is AWAITING_POSTING')
  expect(beforeMd).toContain('Ledger totals use recorded debits only')

  // Loss verdict stays FAIL even while fees are awaiting posting; observed loss is unchanged.
  const lossBefore = audited({
    ...unpostedB0,
    fills: unpostedB0.fills.map((row) => (row.side === OrderSide.Sell ? { ...row, realizedMicros: '-1000000' } : row)),
  })
  expect(lossBefore.evidence.feeSettlementStatus).toBe('AWAITING_POSTING')
  expect(lossBefore.verdict).toBe('FAIL')
  expect(lossBefore.metrics.netRealizedMicros).toBe('-2000000')

  // Partial posting keeps status PENDING and avoids double counting modeled fees.
  const partial = audited({ ...unpostedB0, postedFeeDebitMicros: '10000', pendingFees: 1 })
  expect(partial.evidence.feeSettlementStatus).toBe('PENDING')
  expect(partial.verdict).toBe('INSUFFICIENT_EVIDENCE')
  expect(partial.metrics.netRealizedMicros).toBe('39690000')

  // After actual posting (even when lower than modeled estimate), posted debit wins with no double counting.
  const postedDebit = '10000'
  expect(BigInt(before.evidence.modeledSessionDateFeesMicros!)).toBeGreaterThan(BigInt(postedDebit))
  const after = audited({ ...unpostedB0, postedFeeDebitMicros: postedDebit, pendingFees: 0 })
  expect(after.evidence.feeSettlementStatus).toBe('SETTLED_POSTED_FEES')
  expect(after.verdict).toBe('PASS')
  expect(after.metrics.netRealizedMicros).toBe('39690000')
  expect(after.extraCostSensitivity.breakEvenBpsPerSide).not.toBeNull()

  // Xenon sessions expose AWAITING_POSTING in both evidence and xenonAttribution and withhold netExcludingTopSymbolMicros.
  const xenonUnposted: Session = {
    ...session,
    entries: [
      {
        id: 'x-e1',
        sleeve: 'JEV_V59',
        symbol: 'NVDA',
        side: OrderSide.Buy,
        quantityAtoms: atoms(100),
        signalMicros: '100000000',
        referenceMicros: '100000000',
        holdMinutes: 119,
        xenonTag: 'F1_DIR_SEMI',
      },
    ],
    orders: [
      order({ id: 'x-o1', entryId: 'x-e1', symbol: 'NVDA', quantityAtoms: atoms(100) }),
      order({
        id: 'x-o2',
        entryId: null,
        symbol: 'NVDA',
        side: OrderSide.Sell,
        quantityAtoms: atoms(100),
        openedAt: at('15:30'),
        terminalAt: at('15:31'),
        limitMicros: '101980000',
        exitReferenceMicros: '102000000',
      }),
    ],
    fills: [
      fill({ id: 'x-f1', orderId: 'x-o1', symbol: 'NVDA', quantityAtoms: atoms(100), feeMicros: '0' }),
      fill({
        id: 'x-f2',
        orderId: 'x-o2',
        symbol: 'NVDA',
        side: OrderSide.Sell,
        at: at('15:31'),
        quantityAtoms: atoms(100),
        priceAtoms: '102000000000',
        feeMicros: '0',
        realizedMicros: '199000000',
      }),
    ],
    postedFeeDebitMicros: '0',
    pendingFees: 0,
  }
  const xenonReport = analyzeProfitability(wrap(xenonUnposted))
  const xenonDecoded = Result.getOrThrow(Schema.decodeUnknownResult(AuditReceipt, strictParseOptions)(xenonReport))
    .sessions[0]!
  expect(xenonDecoded.evidence.feeSettlementStatus).toBe('AWAITING_POSTING')
  expect(xenonDecoded.xenonAttribution?.fees.feeSettlementStatus).toBe('AWAITING_POSTING')
  expect(xenonDecoded.xenonAttribution?.fees.subScopeNetExcludesUnallocatedFees).toBe(true)
  expect(xenonDecoded.xenonAttribution?.concentration.netExcludingTopSymbolMicros).toBeNull()
  const xenonMd = renderAuditMarkdown(xenonReport)
  expect(xenonMd).toContain('modeled session fee estimate')
  expect(xenonMd).toContain('Ledger totals use recorded debits only')
  expect(xenonMd).toContain('symbol/tag/phase rows exclude unallocated posted/pending fees')

  // No-trade session and zero-modeled-fee traded session remain SETTLED_NO_POSTED_FEES.
  const noTrade = audited(session)
  expect(noTrade.evidence.feeSettlementStatus).toBe('SETTLED_NO_POSTED_FEES')
  expect(noTrade.evidence.modeledSessionDateFeesMicros).toBe('0')
  expect(noTrade.verdict).toBe('INSUFFICIENT_EVIDENCE')

  const buyOnlyDate = '2023-12-05'
  const buyOnlyZeroFee = audited({
    ...session,
    date: buyOnlyDate,
    dayStartAt: at('05:00', buyOnlyDate),
    asOf: at('21:30', buyOnlyDate),
    calendar: { openAt: at('14:30', buyOnlyDate), closeAt: at('21:00', buyOnlyDate) },
    controller: [pass(at('15:00', buyOnlyDate))],
    reconciliation: {
      at: at('21:10', buyOnlyDate),
      positionsAt: at('21:09', buyOnlyDate),
      exact: true,
      coversActivity: true,
      positionCount: 1,
      positions: [{ symbol: 'QQQ', quantityAtoms: atoms(1), unrealizedMicros: '0' }],
    },
    entries: [
      {
        id: 'buy-only',
        sleeve: IntradayAlphaPhase.NoiseAreaTrend,
        symbol: 'QQQ',
        side: OrderSide.Buy,
        quantityAtoms: atoms(1),
        signalMicros: '100000000',
        referenceMicros: '100000000',
        holdMinutes: 60,
      },
    ],
    orders: [
      order({
        id: 'bo-ord',
        entryId: 'buy-only',
        symbol: 'QQQ',
        quantityAtoms: atoms(1),
        openedAt: at('15:00', buyOnlyDate),
        terminalAt: at('15:01', buyOnlyDate),
      }),
    ],
    fills: [
      fill({
        id: 'bo-fill',
        orderId: 'bo-ord',
        symbol: 'QQQ',
        quantityAtoms: atoms(1),
        at: at('15:01', buyOnlyDate),
        feeMicros: '0',
      }),
    ],
    postedFeeDebitMicros: '0',
    pendingFees: 0,
  })
  expect(buyOnlyZeroFee.evidence.modeledSessionDateFeesMicros).toBe('0')
  expect(buyOnlyZeroFee.evidence.feeSettlementStatus).toBe('SETTLED_NO_POSTED_FEES')
})
