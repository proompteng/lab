import { expect, test } from 'bun:test'
import type { V59XenonFilterDecision } from '../../src/jev/v59-xenon-jev-questions'
import { planXenonProtectiveBracket, usdToNotionalMicros } from '../../src/strategy/xenon-intraday-core/signals'
import {
  openingLegDetail,
  openingExcursion30m,
  openingLegMark,
  openingOutcome,
  openingBasketReport,
  openingBasketStress,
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
  const oddLots = bars.map((b) => (b.symbol === 'NVDA' && b.minute === 3 ? { ...b, open: 100.5 } : b))
  expect(openingBasketStress(f1.orders, oddLots, input.sessionDate)?.hedge).toMatchObject({
    netExposureBeforeUsd: 9949.5,
    netExposureAfterUsd: 50.5,
  })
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

test('Jev guide labels distinguish neither, missed data, simultaneous touches and gap opens', () => {
  const day = Array.from({ length: 34 }, (_, minute) => ({
    symbol: 'NVDA',
    minute,
    open: 100,
    close: 100,
    high: 101,
    low: 99,
    volume: 40,
  }))
  const at = (minute: number, override: Partial<(typeof day)[number]>) =>
    day.map((b) => (b.minute === minute ? { ...b, ...override } : b))
  const result = (tape: typeof day) => openingExcursion30m(orders[0]!, 103, tape)
  expect(result(day)).toBe('NEITHER')
  expect(result(at(2, { high: 104 }))).toBe('NEITHER')
  expect(result(at(33, { low: 96 }))).toBe('NEITHER')
  expect(result(at(32, { high: 103 }))).toBe('FAVORABLE_FIRST')
  expect(result(at(3, { low: 97 }))).toBe('STOP_FIRST')
  expect(result(at(5, { high: 103, low: 97 }))).toBe('AMBIGUOUS')
  expect(result(at(5, { open: 97, high: 103, low: 97 }))).toBe('STOP_FIRST')
  expect(result(at(5, { open: 103, high: 103, low: 97 }))).toBe('FAVORABLE_FIRST')
  expect(result(at(5, { low: 97 }).filter((b) => b.minute !== 4))).toBe('UNOBSERVED')
  expect(result(at(5, { low: 97 }).filter((b) => b.minute !== 6))).toBe('STOP_FIRST')
  expect(result([...day, day[5]!])).toBe('UNOBSERVED')
  expect(result(at(5, { volume: 0 }))).toBe('UNOBSERVED')
  expect(result(at(5, { high: 95 }))).toBe('UNOBSERVED')
  const short = (tape: typeof day) =>
    openingExcursion30m(
      orders[1]!,
      97,
      tape.map((b) => ({ ...b, symbol: 'AAPL' })),
    )
  expect(short(at(3, { low: 97 }))).toBe('FAVORABLE_FIRST')
  expect(short(at(3, { high: 103 }))).toBe('STOP_FIRST')
  expect(short(at(3, { high: 103, low: 97 }))).toBe('AMBIGUOUS')
})
