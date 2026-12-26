import { expect, test } from 'bun:test'
import type { V59XenonFilterDecision } from '../../src/jev/v59-xenon-jev-questions'
import { planXenonProtectiveBracket, usdToNotionalMicros } from '../../src/strategy/xenon-intraday-core/signals'
import {
  openingLegDetail,
  openingLegMark,
  openingOutcome,
  openingBasketReport,
  openingBasketStress,
  reconstructOpeningExecutionOutcome,
} from './opening-outcomes'

const pair = [
  { symbol: 'NVDA', side: 'LONG', tag: 'F3_W1A_L' },
  { symbol: 'AAPL', side: 'SHORT', tag: 'F3_W1A_S' },
] as const

const orders = pair.map((leg) => ({
  ...leg,
  action: 'ENTER' as const,
  notionalUsd: 10_000,
  notionalMicros: usdToNotionalMicros(10_000),
  maxHoldMinutes: 119,
  stopPrice: leg.side === 'LONG' ? 97 : 103,
  bracketMicros: planXenonProtectiveBracket({
    ...leg,
    refPriceMicros: 100_000_000n,
    stopBps: 300,
    stopLimitSlippageBps: 20,
    entryLimitSlippageBps: 10,
  })!,
}))
const decisionsBySymbol = Object.fromEntries(
  pair.map((leg) => [
    leg.symbol,
    {
      ...leg,
      admitted: true,
      rejectionReason: null,
      tier: 'HIGH_CONVICTION',
      catalystBand: 'YES',
      excursionBand: 'YES',
      redFlagBand: 'NO',
      maxRedFlagMicros: 100_000n,
      maxScoreLowerTailMicros: 70_000n,
      compositeQualityMicros: 750_000n,
    } satisfies V59XenonFilterDecision,
  ]),
)
const bars = pair.flatMap(({ symbol, side }) =>
  Array.from({ length: 31 }, (_, minute) => ({
    symbol,
    minute,
    open: 100,
    high: 101,
    low: 99,
    close: minute === 29 ? (side === 'LONG' ? 101 : 99) : 100,
    volume: 1000,
  })),
)
const input = { sessionDate: '2026-12-21', orders, decisionsBySymbol, bars }

test('measures each hypothetical leg from its entry notional, including the short side and a stop gap', () => {
  const [long, short] = orders
  const longMark = openingLegMark(long, bars, input.sessionDate)!
  const shortMark = openingLegMark(short, bars, input.sessionDate)!
  expect(longMark.netBps).toBeCloseTo(93.77, 1)
  expect(shortMark.netBps).toBeCloseTo(93.8, 1)
  expect(shortMark.netBps).toBe(shortMark.netUsd)
  const gap = bars.map((b) => (b.symbol === 'AAPL' && b.minute === 4 ? { ...b, open: 105, high: 106 } : b))
  expect(openingLegMark(short, gap, input.sessionDate)).toBeNull()
})

test('marks the pair before W1B reranks and charges 3 bp per side plus dated fees', () => {
  const result = openingOutcome(input)
  expect(result.symbols).toEqual(['NVDA', 'AAPL'])
  expect(result.trades).toBe(2)
  expect(result.netUsd).toBeCloseTo(187.57, 5)
})

test('a missing partner decision blocks the entire pair', () => {
  expect(openingOutcome({ ...input, decisionsBySymbol: { NVDA: decisionsBySymbol['NVDA']! } })).toEqual({
    netUsd: 0,
    trades: 0,
    symbols: [],
    missing: [],
  })
})

test('F1 holds past minute 29 and requires the hedge', () => {
  const f1 = {
    ...input,
    orders: orders.map((order) => ({
      ...order,
      tag: order.side === 'LONG' ? ('F1_DIR_SEMI' as const) : ('F1_MEGA_HEDGE' as const),
      maxHoldMinutes: 28,
    })),
    decisionsBySymbol: {
      NVDA: { ...decisionsBySymbol['NVDA']!, tag: 'F1_DIR_SEMI' as const },
      AAPL: { ...decisionsBySymbol['AAPL']!, tag: 'F1_MEGA_HEDGE' as const },
    },
  }
  expect(openingOutcome(f1).netUsd).toBeCloseTo(-12.43, 5)
  const stress = openingBasketStress(f1.orders, bars, input.sessionDate)!
  expect(stress.hedge).toMatchObject({ netExposureBeforeUsd: 10000, netExposureAfterUsd: 0 })
  expect(stress.sixBpsNetUsd).toBeCloseTo(-24.43, 5)
  expect(openingBasketStress(f1.orders, [], input.sessionDate)).toBeNull()
  expect(openingOutcome({ ...f1, decisionsBySymbol: { NVDA: f1.decisionsBySymbol.NVDA } }).trades).toBe(0)
})

test('a missing minute leaves the whole pair unpriced', () => {
  const incomplete = bars.filter((b) => b.symbol !== 'AAPL' || b.minute !== 15)
  expect(openingOutcome({ ...input, bars: incomplete })).toMatchObject({ netUsd: null, missing: ['AAPL'] })
})

test('charges the early stop and refuses to invent a fill through the stop limit', () => {
  const stopped = bars.map((b) => (b.symbol === 'NVDA' && b.minute === 4 ? { ...b, low: 96 } : b))
  expect(openingOutcome({ ...input, bars: stopped }).netUsd).toBeCloseTo(-212.3, 5)
  const gap = stopped.map((b) => (b.low === 96 ? { ...b, open: 96, close: 96, high: 96 } : b))
  expect(openingOutcome({ ...input, bars: gap }).netUsd).toBeNull()
})

test('distinguishes stop-limit gap-through from missing bars and reports resumed 2027 TAF fees', () => {
  const [long, short] = orders
  const detail = openingLegDetail(long, bars, '2026-12-23')
  expect(detail.ok).toBe(true)
  if (detail.ok) {
    expect(detail.resumedTaf2027NetUsd).toBeLessThan(detail.netUsd)
    expect(detail.sixBpsNetUsd).toBeLessThan(detail.netUsd)
  }

  const missingEntry = openingLegDetail(
    long,
    bars.filter((b) => b.symbol !== 'NVDA' || b.minute !== 3),
    '2026-12-23',
  )
  expect(missingEntry).toEqual({ ok: false, reason: 'MISSING_ENTRY_BAR', gapOpenMarkUsd: null })

  const missingMid = openingLegDetail(
    short,
    bars.filter((b) => b.symbol !== 'AAPL' || b.minute !== 15),
    '2026-12-23',
  )
  expect(missingMid).toEqual({ ok: false, reason: 'MISSING_BAR', gapOpenMarkUsd: null })

  const gapBars = bars.map((b) =>
    b.symbol === 'NVDA' && b.minute === 4 ? { ...b, open: 95, low: 95, close: 95, high: 96 } : b,
  )
  const gapDetail = openingLegDetail(long, gapBars, '2026-12-23')
  expect(gapDetail.ok).toBe(false)
  if (!gapDetail.ok) {
    expect(gapDetail.reason).toBe('STOP_LIMIT_GAP_THROUGH')
    expect(gapDetail.gapOpenMarkUsd).not.toBeNull()
    expect(gapDetail.gapOpenMarkUsd!).toBeLessThan(-450)
  }

  const report = openingBasketReport(orders, gapBars, '2026-12-23')
  expect(report.netUsd).toBeNull()
  expect(report.unpricedReasons).toEqual({ NVDA: 'STOP_LIMIT_GAP_THROUGH' })
  expect(report.gapThroughSymbols).toEqual(['NVDA'])
  expect(report.legNetUsdBySymbol['AAPL']).toBeCloseTo(93.8, 1)
  expect(report.gapThroughOpenMarkUsd).not.toBeNull()
  expect(report.gapThroughOpenMarkUsd!).toBeLessThan(-350)

  const mixedBars = gapBars.filter((b) => b.symbol !== 'AAPL' || b.minute !== 15)
  const mixedReport = openingBasketReport(orders, mixedBars, '2026-12-23')
  expect(mixedReport.unpricedReasons).toEqual({ NVDA: 'STOP_LIMIT_GAP_THROUGH', AAPL: 'MISSING_BAR' })
  expect(mixedReport.gapThroughOpenMarkUsd).toBeNull()
})

const makeOrder = (
  symbol: string,
  side: 'LONG' | 'SHORT',
  tag: 'F1_MEGA_HEDGE' | 'F1_DIR_SEMI' | 'F1_DIR_ETF' | 'F3_W1A_L' | 'F3_W1A_S',
  notionalUsd = 10_000,
  refPrice = 100,
  maxHoldMinutes = 119,
  stopBps = 300,
) => ({
  symbol,
  side,
  tag,
  action: 'ENTER' as const,
  notionalUsd,
  notionalMicros: usdToNotionalMicros(notionalUsd),
  maxHoldMinutes,
  stopPrice: side === 'LONG' ? refPrice * (1 - stopBps / 10_000) : refPrice * (1 + stopBps / 10_000),
  bracketMicros: planXenonProtectiveBracket({
    symbol,
    side,
    refPriceMicros: BigInt(Math.round(refPrice * 1e6)),
    stopBps,
    stopLimitSlippageBps: 20,
    entryLimitSlippageBps: 10,
  })!,
})

const makeBars = (
  symbols: readonly string[],
  startMinute: number,
  endMinute: number,
  priceAt: (
    symbol: string,
    minute: number,
  ) => {
    open?: number
    high?: number
    low?: number
    close?: number
    volume?: number
  } = () => ({}),
) =>
  symbols.flatMap((symbol) =>
    Array.from({ length: endMinute - startMinute + 1 }, (_, idx) => {
      const minute = startMinute + idx
      const o = priceAt(symbol, minute)
      const open = o.open ?? 100
      const close = o.close ?? 100
      return {
        symbol,
        minute,
        open,
        high: o.high ?? Math.max(open, close, 101),
        low: o.low ?? Math.min(open, close, 99),
        close,
        volume: o.volume ?? 1000,
      }
    }),
  )

test('regression: duplicate minute bars and corrupted entry bars return INVALID_BAR', () => {
  const [long] = orders
  const dupBars = [...bars, bars.find((b) => b.symbol === 'NVDA' && b.minute === 10)!]
  expect(openingLegDetail(long, dupBars, '2026-12-23')).toEqual({
    ok: false,
    reason: 'INVALID_BAR',
    gapOpenMarkUsd: null,
  })

  const dupEntryBars = [...bars, bars.find((b) => b.symbol === 'NVDA' && b.minute === 3)!]
  expect(openingLegDetail(long, dupEntryBars, '2026-12-23')).toEqual({
    ok: false,
    reason: 'INVALID_BAR',
    gapOpenMarkUsd: null,
  })

  const corruptEntry = bars.map((b) =>
    b.symbol === 'NVDA' && b.minute === 3 ? { ...b, open: 95, low: 96, high: 97, close: 96, volume: 1000 } : b,
  )
  expect(openingLegDetail(long, corruptEntry, '2026-12-23')).toEqual({
    ok: false,
    reason: 'INVALID_BAR',
    gapOpenMarkUsd: null,
  })

  const zeroVolEntry = bars.map((b) => (b.symbol === 'NVDA' && b.minute === 3 ? { ...b, volume: 0 } : b))
  expect(openingLegDetail(long, zeroVolEntry, '2026-12-23')).toEqual({
    ok: false,
    reason: 'INVALID_BAR',
    gapOpenMarkUsd: null,
  })
})

test('regression: openingBasketStress uses actual filled integer-share notional rather than planned notional', () => {
  const f1Orders = [
    makeOrder('NVDA', 'LONG', 'F1_DIR_SEMI', 10_000, 333, 119),
    makeOrder('AAPL', 'SHORT', 'F1_MEGA_HEDGE', 10_000, 200, 119),
  ]
  const f1Bars = [
    ...makeBars(['NVDA'], 0, 125, () => ({ open: 333, high: 334, low: 332, close: 333 })),
    ...makeBars(['AAPL'], 0, 125, () => ({ open: 200, high: 201, low: 199, close: 200 })),
  ]
  const stress = openingBasketStress(f1Orders, f1Bars, '2026-12-23')!
  // floor(10000 / 333) = 30 shares * $333 = $9,990; AAPL = 50 shares * $200 = $10,000 -> net $10, not $0.
  expect(stress.hedge).not.toBeNull()
  expect(stress.hedge!.netExposureBeforeUsd).toBe(9_990)
  expect(stress.hedge!.netExposureAfterUsd).toBe(10)
})

test('reconstructs sequential fills, partial fills, and exact hedge coverage ratios', () => {
  const f1Orders = [
    makeOrder('NVDA', 'LONG', 'F1_DIR_SEMI', 4_000, 100, 119),
    makeOrder('AAPL', 'SHORT', 'F1_MEGA_HEDGE', 4_000, 100, 119),
  ]
  const f1Bars = makeBars(['NVDA', 'AAPL'], 0, 125, (symbol, minute) => {
    if (symbol === 'NVDA' && minute === 2) return { open: 100, low: 96.5, high: 101, close: 100 }
    if (symbol === 'NVDA' && minute === 120) return { close: 102 }
    if (symbol === 'AAPL' && minute === 121) return { close: 99 }
    return { open: 100, high: 101, low: 99, close: 100 }
  })

  // Sequential fill at minute 2 hits NVDA stop on minute 2, before simultaneous minute-3 benchmark even enters.
  const stoppedAtMin2 = reconstructOpeningExecutionOutcome({
    orders: f1Orders,
    executions: [
      { symbol: 'NVDA', status: 'FILLED', fillMinute: 2 },
      { symbol: 'AAPL', status: 'FILLED', fillMinute: 3 },
    ],
    bars: f1Bars,
    sessionDate: '2026-12-23',
  })
  expect(stoppedAtMin2.executionState).toBe('HEDGED_COMPLETE')
  expect(stoppedAtMin2.unhedged).toBe(false)
  expect(stoppedAtMin2.filledLegs[0]).toMatchObject({
    symbol: 'NVDA',
    fillMinute: 2,
    exitMinute: 2,
    exitReason: 'PROTECTIVE_STOP',
    stopped: true,
  })
  expect(stoppedAtMin2.filledLegs[1]).toMatchObject({
    symbol: 'AAPL',
    fillMinute: 3,
    exitMinute: 121,
    exitReason: 'MAXIMUM_HOLD',
    stopped: false,
  })
  expect(stoppedAtMin2.simultaneousBenchmarkNetUsd).not.toBeNull()
  expect(stoppedAtMin2.executionDriftUsd).not.toBeNull()
  expect(stoppedAtMin2.netUsd!).toBeLessThan(stoppedAtMin2.simultaneousBenchmarkNetUsd!)

  // Partial IOC fill (33/40 shares matching live-pg pattern).
  const partial = reconstructOpeningExecutionOutcome({
    orders: f1Orders,
    executions: [
      { symbol: 'NVDA', status: 'FILLED', fillMinute: 3 },
      { symbol: 'AAPL', status: 'PARTIALLY_FILLED', fillMinute: 3, filledQuantityAtoms: '33000000000' },
    ],
    bars: makeBars(['NVDA', 'AAPL'], 0, 125, (symbol, minute) => {
      if (symbol === 'NVDA' && minute === 121) return { close: 101 }
      if (symbol === 'AAPL' && minute === 121) return { close: 99 }
      return {}
    }),
    sessionDate: '2026-12-23',
  })
  expect(partial.executionState).toBe('PARTIALLY_HEDGED')
  expect(partial.unhedged).toBe(false)
  expect(partial.filledGrossNotionalUsd).toBe(7_300)
  expect(partial.filledNetExposureUsd).toBe(700)
  expect(partial.hedgeCoverageRatio).toBeCloseTo(33 / 40, 6)
  expect(partial.filledLegs[1]?.fillRatio).toBeCloseTo(33 / 40, 6)
  expect(partial.netUsd).not.toBeNull()
  expect(partial.resumedTaf2027NetUsd!).toBeLessThan(partial.netUsd!)
})

test('reconstructs aborted F1 hedge unwinds (dir-only and orphan-hedge-only), early stop, and gap-through', () => {
  const f1Orders = [
    makeOrder('NVDA', 'LONG', 'F1_DIR_SEMI', 10_000, 100, 119),
    makeOrder('AAPL', 'SHORT', 'F1_MEGA_HEDGE', 10_000, 100, 119),
  ]
  const baseBars = makeBars(['NVDA', 'AAPL'], 0, 125, (symbol, minute) => {
    if (symbol === 'NVDA' && minute === 5) return { close: 99 }
    if (symbol === 'AAPL' && minute === 5) return { close: 101 }
    return {}
  })

  // Directional filled, hedge aborted -> unwind at minute 5.
  const dirOnly = reconstructOpeningExecutionOutcome({
    orders: f1Orders,
    executions: [
      { symbol: 'NVDA', status: 'FILLED', fillMinute: 2 },
      { symbol: 'AAPL', status: 'ABORTED', reason: 'short_liquidity_gate' },
    ],
    bars: baseBars,
    sessionDate: '2026-12-23',
  })
  expect(dirOnly.executionState).toBe('ABORTED_HEDGE_UNWOUND')
  expect(dirOnly.unhedged).toBe(true)
  expect(dirOnly.hedgeCoverageRatio).toBe(0)
  expect(dirOnly.filledLegs[0]).toMatchObject({
    exitMinute: 5,
    exitReason: 'XENON_UNMATCHED_OPENING',
    exitPriceUsd: 99,
  })
  expect(dirOnly.unfilledLegs).toEqual([
    { symbol: 'AAPL', side: 'SHORT', tag: 'F1_MEGA_HEDGE', status: 'ABORTED', reason: 'short_liquidity_gate' },
  ])

  // Orphan hedge filled alone, directional aborted -> unwind at minute 5.
  const orphanHedge = reconstructOpeningExecutionOutcome({
    orders: f1Orders,
    executions: [
      { symbol: 'AAPL', status: 'FILLED', fillMinute: 2 },
      { symbol: 'NVDA', status: 'ABORTED', reason: 'quote_wide' },
    ],
    bars: baseBars,
    sessionDate: '2026-12-23',
  })
  expect(orphanHedge.executionState).toBe('ABORTED_HEDGE_UNWOUND')
  expect(orphanHedge.unhedged).toBe(true)
  expect(orphanHedge.filledLegs[0]).toMatchObject({
    symbol: 'AAPL',
    exitMinute: 5,
    exitReason: 'XENON_UNMATCHED_OPENING',
    exitPriceUsd: 101,
  })

  // Protective stop hits before unwindMinute.
  const earlyStopBars = baseBars.map((b) => (b.symbol === 'NVDA' && b.minute === 4 ? { ...b, low: 96.5 } : b))
  const earlyStop = reconstructOpeningExecutionOutcome({
    orders: f1Orders,
    executions: [
      { symbol: 'NVDA', status: 'FILLED', fillMinute: 2 },
      { symbol: 'AAPL', status: 'ABORTED' },
    ],
    bars: earlyStopBars,
    sessionDate: '2026-12-23',
  })
  expect(earlyStop.filledLegs[0]).toMatchObject({ exitMinute: 4, exitReason: 'PROTECTIVE_STOP', stopped: true })

  // Stop-limit gap-through before unwindMinute stays unpriced with gapThroughOpenMarkUsd.
  const gapBars = baseBars.map((b) =>
    b.symbol === 'NVDA' && b.minute === 4 ? { ...b, open: 95, high: 96, low: 95, close: 95 } : b,
  )
  const gapped = reconstructOpeningExecutionOutcome({
    orders: f1Orders,
    executions: [
      { symbol: 'NVDA', status: 'FILLED', fillMinute: 2 },
      { symbol: 'AAPL', status: 'ABORTED' },
    ],
    bars: gapBars,
    sessionDate: '2026-12-23',
  })
  expect(gapped.netUsd).toBeNull()
  expect(gapped.filledLegs[0]?.unpricedReason).toBe('STOP_LIMIT_GAP_THROUGH')
  expect(gapped.gapThroughOpenMarkUsd).not.toBeNull()
  expect(gapped.gapThroughOpenMarkUsd!).toBeLessThan(-450)
})

test('Dec 23 F3_W1A stranded NVDA regression: XENON_UNMATCHED_OPENING unwinds at m=5 while STRANDED_MAX_HOLD holds to m=121 (not m=29)', () => {
  const f3Orders = [
    makeOrder('NFLX', 'LONG', 'F3_W1A_L', 15_000, 100, 119),
    makeOrder('NVDA', 'LONG', 'F3_W1A_L', 15_400, 100, 119),
    makeOrder('AAPL', 'SHORT', 'F3_W1A_S', 15_000, 100, 119),
    makeOrder('MSFT', 'SHORT', 'F3_W1A_S', 15_000, 100, 119),
  ]
  const f3Bars = makeBars(['NFLX', 'NVDA', 'AAPL', 'MSFT'], 0, 125, (symbol, minute) => {
    if (symbol === 'NVDA' && minute === 5) return { close: 100.2 }
    if (symbol === 'NVDA' && minute === 29) return { close: 102.0 }
    if (symbol === 'NVDA' && minute === 121) return { close: 98.5 }
    return {}
  })
  const dec23Executions = [
    { symbol: 'NFLX', status: 'UNFILLED' as const, reason: 'canceled_zero_fill' },
    { symbol: 'NVDA', status: 'FILLED' as const, fillMinute: 3, filledQuantityAtoms: '154000000000' },
    { symbol: 'AAPL', status: 'ABORTED' as const, reason: 'unmatched_prior_cycle' },
    { symbol: 'MSFT', status: 'UNFILLED' as const },
  ]

  const unwound = reconstructOpeningExecutionOutcome({
    orders: f3Orders,
    executions: dec23Executions,
    bars: f3Bars,
    sessionDate: '2026-12-23',
    options: { unmatchedPolicy: 'XENON_UNMATCHED_OPENING', unwindMinute: 5 },
  })
  expect(unwound.executionState).toBe('ABORTED_HEDGE_UNWOUND')
  expect(unwound.filledLegs[0]).toMatchObject({
    symbol: 'NVDA',
    fillMinute: 3,
    exitMinute: 5,
    exitPriceUsd: 100.2,
    exitReason: 'XENON_UNMATCHED_OPENING',
    filledShares: 154,
  })
  expect(unwound.netUsd!).toBeGreaterThan(0)

  const stranded = reconstructOpeningExecutionOutcome({
    orders: f3Orders,
    executions: dec23Executions,
    bars: f3Bars,
    sessionDate: '2026-12-23',
    options: { unmatchedPolicy: 'STRANDED_MAX_HOLD' },
  })
  expect(stranded.executionState).toBe('STRANDED_UNHEDGED')
  expect(stranded.filledLegs[0]).toMatchObject({
    symbol: 'NVDA',
    fillMinute: 3,
    exitMinute: 121,
    exitPriceUsd: 98.5,
    exitReason: 'MAXIMUM_HOLD',
  })
  expect(stranded.netUsd!).toBeLessThan(-200)
})

test('supports early-close sessionLastMinute clamp and matched actual fill/exit prices with 0 synthetic spread', () => {
  const f1Orders = [
    makeOrder('NVDA', 'LONG', 'F1_DIR_SEMI', 10_000, 100, 119),
    makeOrder('AAPL', 'SHORT', 'F1_MEGA_HEDGE', 10_000, 100, 119),
  ]
  const halfDayBars = makeBars(['NVDA', 'AAPL'], 0, 209, (_s, minute) =>
    minute === 209 ? { close: 101 } : { close: 100 },
  )
  const clamped = reconstructOpeningExecutionOutcome({
    orders: f1Orders,
    executions: [
      { symbol: 'NVDA', status: 'FILLED', fillMinute: 120 },
      { symbol: 'AAPL', status: 'FILLED', fillMinute: 120 },
    ],
    bars: halfDayBars,
    sessionDate: '2026-12-24',
    options: { sessionLastMinute: 209 },
  })
  expect(clamped.filledLegs[0]?.exitMinute).toBe(209)
  expect(clamped.filledLegs[1]?.exitMinute).toBe(209)

  // Explicit matched fill+exit prices with executionCostBps=0 avoids double-counting synthetic spread.
  const matchedNoSpread = reconstructOpeningExecutionOutcome({
    orders: f1Orders,
    executions: [
      { symbol: 'NVDA', status: 'FILLED', fillMinute: 3, fillPriceUsd: 100.0, exitMinute: 10, exitPriceUsd: 101.0 },
      { symbol: 'AAPL', status: 'FILLED', fillMinute: 3, fillPriceUsd: 100.0, exitMinute: 10, exitPriceUsd: 100.0 },
    ],
    bars: halfDayBars,
    sessionDate: '2026-12-23',
    options: { executionCostBps: 0 },
  })
  expect(matchedNoSpread.filledLegs[0]).toMatchObject({
    entryPriceUsd: 100,
    exitMinute: 10,
    exitPriceUsd: 101,
    exitReason: 'EXPLICIT_EXIT',
  })
  // Gross is +$100; with 0 bps synthetic spread, only statutory fees (~$0.43) reduce it.
  expect(matchedNoSpread.netUsd!).toBeGreaterThan(99)
  expect(matchedNoSpread.netUsd!).toBeLessThan(100)
  expect(matchedNoSpread.sixBpsNetUsd!).toBeLessThan(matchedNoSpread.netUsd!)
})

test('negative controls: reconstructOpeningExecutionOutcome fails closed on malformed execution records', () => {
  const f1Orders = [
    makeOrder('NVDA', 'LONG', 'F1_DIR_SEMI', 10_000, 100, 119),
    makeOrder('AAPL', 'SHORT', 'F1_MEGA_HEDGE', 10_000, 100, 119),
  ]
  const f1Bars = makeBars(['NVDA', 'AAPL'], 0, 10)
  const call = (executions: Parameters<typeof reconstructOpeningExecutionOutcome>[0]['executions'], barsIn = f1Bars) =>
    reconstructOpeningExecutionOutcome({
      orders: f1Orders,
      executions,
      bars: barsIn,
      sessionDate: '2026-12-23',
    })

  expect(() => call([{ symbol: 'TSLA', status: 'FILLED', fillMinute: 3 }])).toThrow(/Unknown execution symbol/)
  expect(() =>
    call([
      { symbol: 'NVDA', status: 'FILLED', fillMinute: 3 },
      { symbol: 'NVDA', status: 'ABORTED' },
    ]),
  ).toThrow(/Duplicate execution symbol/)
  expect(() => call([{ symbol: 'NVDA', status: 'PARTIALLY_FILLED', fillMinute: 3, filledQuantityAtoms: '0' }])).toThrow(
    /Invalid filledQuantityAtoms/,
  )
  expect(() =>
    call([{ symbol: 'NVDA', status: 'PARTIALLY_FILLED', fillMinute: 3, filledQuantityAtoms: '100000000000' }]),
  ).toThrow(/filledShares < plannedShares/)
  expect(() => call([{ symbol: 'NVDA', status: 'FILLED', fillMinute: 1 }])).toThrow(/fillMinute >= 2/)
  expect(() => call([{ symbol: 'NVDA', status: 'UNFILLED', filledQuantityAtoms: '1000000000' }])).toThrow(
    /must not have non-zero/,
  )

  const missingUnwind = f1Bars.filter((b) => b.symbol !== 'NVDA' || b.minute !== 5)
  const res = call([{ symbol: 'NVDA', status: 'FILLED', fillMinute: 2 }], missingUnwind)
  expect(res.netUsd).toBeNull()
  expect(res.filledLegs[0]?.unpricedReason).toBe('MISSING_BAR')
})
