import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sha256 } from '@/src/hash'
import {
  evaluateOpeningContinuationMinute,
  openingContinuationRules,
  openingContinuationRulesHash,
  runOpeningContinuationProxy,
  simulatePositionExit,
  type NormalizedBar,
  type OhlcvBar,
  type OpeningRange,
  type RankedBreakCandidate,
} from '@/tools/research/execution/jev-opening-continuation'
import type { IntradayBar } from '@/src/strategy/deterministic-intraday-core/model'

const isoUtc = (session: string, openUtcHour: number, openUtcMin: number, minuteIndex: number) => {
  const base = Date.parse(
    `${session}T${String(openUtcHour).padStart(2, '0')}:${String(openUtcMin).padStart(2, '0')}:00Z`,
  )
  return new Date(base + minuteIndex * 60_000).toISOString().replace('.000Z', 'Z')
}

// Default helper for EST sessions (09:30 NY = 14:30 UTC).
const makeBar = (
  symbol: string,
  session: string,
  minuteIndex: number,
  open: number,
  high: number,
  low: number,
  close: number,
  volume: number,
  openUtcHour = 14,
  openUtcMin = 30,
): OhlcvBar => ({
  symbol,
  at: isoUtc(session, openUtcHour, openUtcMin, minuteIndex),
  open,
  high,
  low,
  close,
  volume,
})

// Builds a full 390-minute regular session with OR15 [99.50, 100.50] (100 bps width, mid = 100.00).
const buildBaseSession = (
  symbol: string,
  session: string,
  opts?: {
    openUtcHour?: number
    openUtcMin?: number
    count?: number
    basePrice?: number
    rangeHalf?: number
    baseVolume?: number
  },
): OhlcvBar[] => {
  const openUtcHour = opts?.openUtcHour ?? 14
  const openUtcMin = opts?.openUtcMin ?? 30
  const count = opts?.count ?? 390
  const mid = opts?.basePrice ?? 100
  const half = opts?.rangeHalf ?? 0.5
  const vol = opts?.baseVolume ?? 1000
  const bars: OhlcvBar[] = []
  for (let m = 0; m < count; m++) {
    const isOr = m < 15
    const o = mid
    const c = m % 2 === 0 ? mid + 0.05 : mid - 0.05
    const h = isOr ? mid + half : mid + half * 0.4
    const l = isOr ? mid - half : mid - half * 0.4
    bars.push(makeBar(symbol, session, m, o, h, l, c, vol, openUtcHour, openUtcMin))
  }
  return bars
}

const patchBar = (
  bars: OhlcvBar[],
  minuteIndex: number,
  open: number,
  high: number,
  low: number,
  close: number,
  volume: number,
) => {
  const existing = bars[minuteIndex]!
  bars[minuteIndex] = { ...existing, open, high, low, close, volume }
}

const addLongBreakout = (
  bars: OhlcvBar[],
  decisionMinute = 16,
  opts?: {
    breakClose?: number
    confirmOpen?: number
    confirmHigh?: number
    confirmLow?: number
    confirmClose?: number
    volume?: number
  },
) => {
  const vol = opts?.volume ?? 2500
  const breakClose = opts?.breakClose ?? 100.55
  const confirmOpen = opts?.confirmOpen ?? 100.56
  const confirmClose = opts?.confirmClose ?? 100.7
  const confirmHigh = opts?.confirmHigh ?? Math.max(confirmOpen, confirmClose) + 0.02
  const confirmLow = opts?.confirmLow ?? Math.min(confirmOpen, confirmClose) - 0.04
  patchBar(bars, decisionMinute - 1, 100.1, Math.max(100.1, breakClose) + 0.02, 100.05, breakClose, vol)
  patchBar(bars, decisionMinute, confirmOpen, confirmHigh, confirmLow, confirmClose, vol)
}

const addShortBreakout = (
  bars: OhlcvBar[],
  decisionMinute = 16,
  opts?: {
    breakClose?: number
    confirmOpen?: number
    confirmHigh?: number
    confirmLow?: number
    confirmClose?: number
    volume?: number
  },
) => {
  const vol = opts?.volume ?? 2500
  const breakClose = opts?.breakClose ?? 99.45
  const confirmOpen = opts?.confirmOpen ?? 99.44
  const confirmClose = opts?.confirmClose ?? 99.3
  const confirmHigh = opts?.confirmHigh ?? Math.max(confirmOpen, confirmClose) + 0.04
  const confirmLow = opts?.confirmLow ?? Math.min(confirmOpen, confirmClose) - 0.02
  patchBar(bars, decisionMinute - 1, 99.9, 99.95, Math.min(99.9, breakClose) - 0.02, breakClose, vol)
  patchBar(bars, decisionMinute, confirmOpen, confirmHigh, confirmLow, confirmClose, vol)
}

const toNormalized = (bar: OhlcvBar, session: string, minuteIndex: number): NormalizedBar => ({
  symbol: bar.symbol,
  at: bar.at,
  minuteNanos: BigInt(Date.parse(bar.at)) * 1_000_000n,
  session,
  weekday: 'Mon',
  minuteIndex,
  open: bar.open,
  high: bar.high,
  low: bar.low,
  close: bar.close,
  openMicros: BigInt(Math.round(bar.open * 1_000_000)),
  highMicros: BigInt(Math.round(bar.high * 1_000_000)),
  lowMicros: BigInt(Math.round(bar.low * 1_000_000)),
  closeMicros: BigInt(Math.round(bar.close * 1_000_000)),
  volume: bar.volume,
  proxyVwap: (bar.high + bar.low + bar.close) / 3,
})

test('executes LONG and SHORT confirmed breaks with next-minute fills, risk caps, fees, stress, and proxy label', () => {
  const sessionLong = '2026-12-14'
  const longBars = buildBaseSession('AAPL', sessionLong)
  addLongBreakout(longBars, 16)
  // Next-minute entry at open 100.70; stop 100.00 (0.70), target 102.10 (2R)
  patchBar(longBars, 17, 100.7, 101.0, 100.5, 100.9, 1200)
  patchBar(longBars, 18, 100.9, 101.5, 100.8, 101.4, 1200)
  // Resting target fill at 102.10 (even though high spikes to 102.50)
  patchBar(longBars, 19, 101.4, 102.5, 101.35, 102.2, 1500)

  const sessionShort = '2026-12-15'
  const shortBars = buildBaseSession('NVDA', sessionShort)
  addShortBreakout(shortBars, 16)
  // Next-minute entry at open 99.30; stop 100.00 (0.70), target 97.90 (2R)
  patchBar(shortBars, 17, 99.3, 99.5, 99.0, 99.1, 1200)
  patchBar(shortBars, 18, 99.1, 99.2, 97.5, 97.8, 1500)

  const report = runOpeningContinuationProxy([...longBars, ...shortBars], {
    allowedSymbols: ['AAPL', 'NVDA'],
  })

  expect(report.researchOnly).toBe(true)
  expect(report.developmentProxy).toBe(true)
  expect(report.proxyNotice).toContain('DEVELOPMENT PROXY ONLY')
  expect(report.schemaVersion).toBe('bayn.jev-opening-continuation.proxy.v1')
  expect(report.rulesHash).toBe(openingContinuationRulesHash)
  expect(report.sessions).toHaveLength(2)

  const s1 = report.sessions[0]!
  expect(s1.session).toBe(sessionLong)
  expect(s1.tradesCount).toBe(1)
  const t1 = s1.trades[0]!
  expect(t1).toMatchObject({
    symbol: 'AAPL',
    side: 'LONG',
    decisionMinute: 16,
    entryMinute: 17,
    exitMinute: 19,
    holdMinutes: 2,
    shares: 92, // min(floor(18000/100.70)=178, floor(65/0.70)=92)
    entryPriceUsd: 100.7,
    exitPriceUsd: 102.1,
    initialStopUsd: 100,
    initialTargetUsd: 102.1,
    entryNotionalUsd: 9264.4,
    exitNotionalUsd: 9393.2,
    turnoverUsd: 18657.6,
    plannedStopRiskUsd: 64.4,
    grossUsd: 128.8,
    exitReason: 'EXIT_TAKE_PROFIT',
    adverseSameBarCollision: false,
    gapThroughStop: false,
  })
  expect(s1.explicitFees.scheduleVersion).toBe('alpaca-brokerage-effective-dated-2026-10-12')
  expect(s1.explicitFees.tafUsd).toBe(0)
  expect(s1.explicitFees.secUsd).toBeGreaterThan(0)
  expect(s1.explicitFees.catUsd).toBeGreaterThan(0)
  expect(s1.netAfterExplicitFeesUsd).toBeCloseTo(s1.grossUsd - s1.explicitFees.totalUsd, 6)
  expect(s1.stress1bpCostUsd).toBeCloseTo(s1.turnoverUsd / 10_000, 6)
  expect(s1.stress2bpCostUsd).toBeCloseTo((s1.turnoverUsd * 2) / 10_000, 6)
  expect(s1.netPlus1bpEachLegUsd).toBeCloseTo(s1.netAfterExplicitFeesUsd - s1.stress1bpCostUsd, 6)
  expect(s1.netPlus2bpEachLegUsd).toBeCloseTo(s1.netAfterExplicitFeesUsd - s1.stress2bpCostUsd, 6)

  const s2 = report.sessions[1]!
  expect(s2.session).toBe(sessionShort)
  expect(s2.tradesCount).toBe(1)
  const t2 = s2.trades[0]!
  expect(t2).toMatchObject({
    symbol: 'NVDA',
    side: 'SHORT',
    shares: 92,
    entryPriceUsd: 99.3,
    exitPriceUsd: 97.9,
    grossUsd: 128.8,
    exitReason: 'EXIT_TAKE_PROFIT',
  })

  expect(report.totals.tradesCount).toBe(2)
  expect(report.totals.longSummary.tradesCount).toBe(1)
  expect(report.totals.shortSummary.tradesCount).toBe(1)
  expect(report.totals.maxEntryNotionalUsd).toBeLessThanOrEqual(openingContinuationRules.maxNotionalUsd)
  expect(report.totals.maxPlannedStopRiskUsd).toBeLessThanOrEqual(openingContinuationRules.maxStopRiskUsd)
  expect(report.totals.maxObservedHoldMinutes).toBeLessThanOrEqual(openingContinuationRules.maxHoldMinutes)
  expect(report.totals.grossUsd).toBeCloseTo(257.6, 6)

  // Verify retained-2026-07-01 fee schedule includes non-zero TAF on sell legs.
  const retained = runOpeningContinuationProxy(longBars, {
    allowedSymbols: ['AAPL'],
    feeSchedule: 'retained-2026-07-01',
  })
  expect(retained.feeScheduleVersion).toBe('alpaca-brokerage-2026-07-01')
  expect(retained.sessions[0]!.explicitFees.tafUsd).toBeGreaterThan(0)
})

test('retains zero-trade full regular sessions with zeros and counts them', () => {
  const flat = buildBaseSession('AAPL', '2026-12-14')
  const report = runOpeningContinuationProxy(flat, { allowedSymbols: ['AAPL'] })
  expect(report.dataSummary.evaluatedSessionsCount).toBe(1)
  expect(report.dataSummary.zeroTradeSessionsCount).toBe(1)
  expect(report.sessions[0]).toMatchObject({
    session: '2026-12-14',
    tradesCount: 0,
    wins: 0,
    losses: 0,
    grossUsd: 0,
    turnoverUsd: 0,
    netAfterExplicitFeesUsd: 0,
    netPlus1bpEachLegUsd: 0,
    netPlus2bpEachLegUsd: 0,
    intradayTradeGrossDrawdownUsd: 0,
    trades: [],
  })
})

test('skips scheduled and observed early closes, excludes extended hours, and handles EDT and EST', () => {
  // Scheduled: Christmas Eve 2026-12-24 (even if stray bars exist past 13:00 ET)
  const xmasEve = buildBaseSession('AAPL', '2026-12-24', { count: 220 })
  // Scheduled: Black Friday 2026-11-27
  const blackFriday = buildBaseSession('AAPL', '2026-11-27', { count: 210 })
  // Observed unscheduled early close on a normal Tuesday (bars stop at 12:59 NY = minuteIndex 209)
  const observedEarly = buildBaseSession('AAPL', '2026-12-15', { count: 210 })
  // Manual override early close
  const manualEarly = buildBaseSession('AAPL', '2026-12-16', { count: 390 })
  // Normal EDT session (2026-07-15, 09:30 NY = 13:30 UTC) with extended-hours bars
  const edt = buildBaseSession('AAPL', '2026-07-15', { openUtcHour: 13, openUtcMin: 30 })
  addLongBreakout(edt, 16)
  patchBar(edt, 17, 100.7, 101.0, 100.6, 100.9, 1200)
  patchBar(edt, 18, 100.9, 102.2, 100.85, 102.15, 1200)
  const preMarket = makeBar('AAPL', '2026-07-15', -1, 100, 100.2, 99.8, 100, 500, 13, 30)
  const postMarket = makeBar('AAPL', '2026-07-15', 390, 102, 102.2, 101.9, 102.1, 500, 13, 30)
  const ignoredOther = makeBar('TSLA', '2026-07-15', 0, 200, 201, 199, 200, 500, 13, 30)

  const report = runOpeningContinuationProxy(
    [...xmasEve, ...blackFriday, ...observedEarly, ...manualEarly, preMarket, postMarket, ignoredOther, ...edt],
    { allowedSymbols: ['AAPL'], earlyCloseDates: ['2026-12-16'] },
  )

  expect(report.dataSummary.excludedExtendedHoursBars).toBe(2)
  expect(report.dataSummary.ignoredBarCount).toBe(1)
  expect(report.dataSummary.ignoredSymbols).toEqual(['TSLA'])
  expect(report.dataSummary.skippedSessionsCount).toBe(4)
  expect(report.skippedSessions.map((s) => [s.session, s.reason])).toEqual([
    ['2026-11-27', 'SCHEDULED_EARLY_CLOSE'],
    ['2026-12-15', 'OBSERVED_EARLY_CLOSE'],
    ['2026-12-16', 'SCHEDULED_EARLY_CLOSE'],
    ['2026-12-24', 'SCHEDULED_EARLY_CLOSE'],
  ])
  expect(report.sessions).toHaveLength(1)
  expect(report.sessions[0]!.session).toBe('2026-07-15')
  expect(report.sessions[0]!.tradesCount).toBe(1)
  expect(report.sessions[0]!.trades[0]!.entryAt).toBe('2026-07-15T13:47:00Z')
})

test('preserves strict causality (no lookahead) and permutation invariance', () => {
  const session = '2026-12-14'
  const bars = buildBaseSession('AAPL', session)
  addLongBreakout(bars, 16)
  patchBar(bars, 17, 100.7, 101.0, 100.6, 100.9, 1200)
  patchBar(bars, 18, 100.9, 102.2, 100.85, 102.15, 1200)

  const normalizedA = bars.map((b, i) => toNormalized(b, session, i))
  const normalizedB = bars.map((b, i) => {
    if (i <= 16) return toNormalized(b, session, i)
    // Wildly mutate all future bars > 16
    return toNormalized(makeBar('AAPL', session, i, 50, 200, 1, 150, 999_999), session, i)
  })

  const buildInputs = (list: NormalizedBar[]) => {
    const series: (IntradayBar | null)[] = list.map((b) => ({
      open: b.open,
      high: b.high,
      low: b.low,
      close: b.close,
      vwap: b.proxyVwap,
      volume: b.volume,
    }))
    const range: OpeningRange = {
      validBars: 15,
      orHighMicros: 100_500_000n,
      orLowMicros: 99_500_000n,
      orMidMicros: 100_000_000n,
      orWidthMicros: 1_000_000n,
      orWidthBps: 100,
    }
    return {
      session,
      minute: 16,
      allowedSymbols: ['AAPL'],
      barsBySymbol: new Map([['AAPL', list]]),
      seriesBySymbol: new Map([['AAPL', series]]),
      openingRangesBySymbol: new Map([['AAPL', range]]),
    }
  }

  expect(evaluateOpeningContinuationMinute(buildInputs(normalizedA))).toEqual(
    evaluateOpeningContinuationMinute(buildInputs(normalizedB)),
  )

  // Appending a wildly different future session must not alter the earlier session.
  const baseReport = runOpeningContinuationProxy(bars, { allowedSymbols: ['AAPL'] })
  const future = buildBaseSession('AAPL', '2026-12-15')
  addShortBreakout(future, 20, { volume: 3000 })
  patchBar(future, 21, 99.3, 99.4, 97.8, 97.9, 1500)
  const extendedReport = runOpeningContinuationProxy([...bars, ...future], { allowedSymbols: ['AAPL'] })
  expect(extendedReport.sessions[0]).toEqual(baseReport.sessions[0])

  // Reversed input array produces bit-for-bit identical output.
  const reversedReport = runOpeningContinuationProxy([...bars].reverse(), { allowedSymbols: ['AAPL'] })
  expect(JSON.stringify(reversedReport)).toBe(JSON.stringify(baseReport))
})

test('ranks simultaneous breaks causally, breaks exact ties lexicographically, and enforces 1 open trade max', () => {
  const session = '2026-12-14'
  const aapl = buildBaseSession('AAPL', session)
  const amzn = buildBaseSession('AMZN', session)
  // Identical OHLCV -> exact tie on score, RVOL, dollar volume -> AAPL must win alphabetically.
  addLongBreakout(aapl, 16, { volume: 2500 })
  addLongBreakout(amzn, 16, { volume: 2500 })
  // Hold AAPL open through minute 25
  for (let m = 17; m <= 25; m++) {
    patchBar(aapl, m, 100.7, 100.9, 100.55, 100.75, 1200)
  }
  patchBar(aapl, 26, 100.75, 102.2, 100.7, 102.15, 1200)
  // Trigger another stock while AAPL is open -> blocked by MAX_OPEN_POSITIONS_REACHED
  const msft = buildBaseSession('MSFT', session)
  addLongBreakout(msft, 20, { volume: 4000 })

  const tied = runOpeningContinuationProxy([...amzn, ...aapl, ...msft], {
    allowedSymbols: ['AAPL', 'AMZN', 'MSFT'],
  })
  const s = tied.sessions[0]!
  expect(s.tradesCount).toBe(1)
  expect(s.trades[0]!.symbol).toBe('AAPL')
  expect(s.reasonCounts['OUTRANKED_SIMULTANEOUS_CANDIDATE']).toBe(1)
  expect(s.reasonCounts['MAX_OPEN_POSITIONS_REACHED']).toBe(1)

  // Now give AMZN strictly higher RVOL -> AMZN beats AAPL at minute 16.
  const amznStrong = buildBaseSession('AMZN', session)
  addLongBreakout(amznStrong, 16, { volume: 4000 })
  patchBar(amznStrong, 17, 100.7, 101.0, 100.6, 100.9, 1200)
  patchBar(amznStrong, 18, 100.9, 102.2, 100.85, 102.15, 1200)
  const ranked = runOpeningContinuationProxy([...aapl, ...amznStrong], {
    allowedSymbols: ['AAPL', 'AMZN'],
  })
  expect(ranked.sessions[0]!.trades[0]!.symbol).toBe('AMZN')
  expect(ranked.sessions[0]!.reasonCounts['OUTRANKED_SIMULTANEOUS_CANDIDATE']).toBe(1)
})

test('enforces last-hour cutoff, cooldowns, max 2 trades/symbol, 45m max hold, and notional sizing cap', () => {
  const session = '2026-12-14'
  // 1) Last-hour cutoff: decision at 329 -> entry at 330 (15:00 NY) must be blocked.
  const late = buildBaseSession('AAPL', session)
  addLongBreakout(late, 329)
  const lateReport = runOpeningContinuationProxy(late, { allowedSymbols: ['AAPL'] })
  expect(lateReport.sessions[0]!.tradesCount).toBe(0)
  expect(lateReport.sessions[0]!.reasonCounts['LAST_HOUR_NO_NEW_ENTRY']).toBe(1)

  // 2) Recent trigger cooldown (10 min apart < 20m) and max hold 45m.
  const cd = buildBaseSession('AAPL', session)
  addLongBreakout(cd, 16)
  // Entry at 17; hold flat without hitting stop (100) or target (102.10) through 62 (17+45)
  patchBar(cd, 17, 100.7, 100.9, 100.55, 100.8, 1200)
  for (let m = 18; m <= 61; m++) {
    patchBar(cd, m, 100.8, 100.95, 100.6, 100.85, 1000)
  }
  patchBar(cd, 62, 101.0, 101.1, 100.9, 101.0, 1000)
  // Second trigger at minute 26 (10 min after 16) -> blocked by RECENT_TRIGGER_COOLDOWN
  patchBar(cd, 25, 100.2, 100.6, 100.15, 100.55, 3000)
  patchBar(cd, 26, 100.56, 100.75, 100.52, 100.7, 3000)
  const cdReport = runOpeningContinuationProxy(cd, { allowedSymbols: ['AAPL'] })
  expect(cdReport.sessions[0]!.tradesCount).toBe(1)
  expect(cdReport.sessions[0]!.trades[0]).toMatchObject({
    entryMinute: 17,
    exitMinute: 62,
    holdMinutes: 45,
    exitPriceUsd: 101.0,
    exitReason: 'EXIT_MAX_HOLD_45M',
  })
  expect(cdReport.sessions[0]!.reasonCounts['RECENT_TRIGGER_COOLDOWN']).toBeGreaterThanOrEqual(2)

  // 3) High-priced stock with tight stop hits the $18,000 notional cap before $65 stop risk cap.
  // basePrice=1000, rangeHalf=1.5 -> OR15 [998.5, 1001.5] (30 bps); break close 1002.1 -> clamped minStop=25bps=2.505 -> risk $65/2.505=25 shares ($25,052) -> capped at floor(18000/1002.1)=17 shares!
  const highPrice = buildBaseSession('META', session, { basePrice: 1000, rangeHalf: 1.5, baseVolume: 500 })
  patchBar(highPrice, 15, 1000.5, 1001.7, 1000.4, 1001.65, 1500)
  patchBar(highPrice, 16, 1001.7, 1002.2, 1001.5, 1002.1, 1500)
  patchBar(highPrice, 17, 1002.1, 1002.5, 1001.8, 1002.3, 1000)
  patchBar(highPrice, 18, 1002.3, 1007.5, 1002.2, 1007.3, 1000)
  const capReport = runOpeningContinuationProxy(highPrice, { allowedSymbols: ['META'] })
  const capTrade = capReport.sessions[0]!.trades[0]!
  expect(capTrade.shares).toBe(17)
  expect(capTrade.entryNotionalUsd).toBeLessThanOrEqual(18_000)
  expect(capTrade.plannedStopRiskUsd).toBeLessThanOrEqual(65)

  // 4) Unaffordable stock (>$18,000 per single share) -> INSUFFICIENT_SIZE_FOR_LIMITS
  const huge = buildBaseSession('NVDA', session, { basePrice: 20_000, rangeHalf: 50, baseVolume: 10 })
  patchBar(huge, 15, 20_010, 20_060, 20_000, 20_055, 30)
  patchBar(huge, 16, 20_056, 20_075, 20_050, 20_070, 30)
  patchBar(huge, 17, 20_070, 20_100, 20_060, 20_090, 20)
  const hugeReport = runOpeningContinuationProxy(huge, { allowedSymbols: ['NVDA'] })
  expect(hugeReport.sessions[0]!.tradesCount).toBe(0)
  expect(hugeReport.sessions[0]!.reasonCounts['INSUFFICIENT_SIZE_FOR_LIMITS']).toBe(1)

  // 5) Post-exit cooldown and max 2 filled trades/symbol/session.
  const multi = buildBaseSession('AAPL', session)
  addLongBreakout(multi, 16)
  patchBar(multi, 17, 100.7, 101.0, 100.6, 100.9, 1200)
  for (let m = 18; m <= 29; m++) {
    patchBar(multi, m, 100.8, 100.95, 100.6, 100.85, 1000)
  }
  patchBar(multi, 30, 100.9, 102.2, 100.85, 102.15, 1200) // exit at 30
  // Trigger at 45 (29m after trigger 16 >= 20m, but 15m after exit 30 < 20m) -> POST_EXIT_SYMBOL_COOLDOWN
  patchBar(multi, 44, 100.2, 100.6, 100.15, 100.55, 3000)
  patchBar(multi, 45, 100.56, 100.75, 100.52, 100.7, 3000)
  // Valid 2nd trade at 60 (30m after exit 30) -> enters 61, exits 62
  patchBar(multi, 59, 100.2, 100.6, 100.15, 100.55, 3000)
  patchBar(multi, 60, 100.56, 100.75, 100.52, 100.7, 3000)
  patchBar(multi, 61, 100.7, 101.0, 100.6, 100.9, 1200)
  patchBar(multi, 62, 100.9, 102.2, 100.85, 102.15, 1200)
  // 3rd valid trigger at 90 -> blocked by MAX_SYMBOL_TRADES_PER_SESSION
  patchBar(multi, 89, 100.2, 100.6, 100.15, 100.55, 3000)
  patchBar(multi, 90, 100.56, 100.75, 100.52, 100.7, 3000)
  const multiReport = runOpeningContinuationProxy(multi, { allowedSymbols: ['AAPL'] })
  expect(multiReport.sessions[0]!.tradesCount).toBe(2)
  expect(multiReport.sessions[0]!.reasonCounts['POST_EXIT_SYMBOL_COOLDOWN']).toBe(1)
  expect(multiReport.sessions[0]!.reasonCounts['MAX_SYMBOL_TRADES_PER_SESSION']).toBe(1)
})

test('models adverse same-bar collisions, entry-bar conservatism, stop gaps, entry gaps, missing bars, and hard flat', () => {
  const session = '2026-12-14'

  // 1) Same-bar collision inside hold: both stop (100) and target (102.10) touched -> STOP WINS.
  const collision = buildBaseSession('AAPL', session)
  addLongBreakout(collision, 16)
  patchBar(collision, 17, 100.7, 101.0, 100.6, 100.9, 1200)
  patchBar(collision, 18, 100.9, 102.5, 99.8, 101.5, 1500)
  const collisionReport = runOpeningContinuationProxy(collision, { allowedSymbols: ['AAPL'] })
  expect(collisionReport.sessions[0]!.trades[0]).toMatchObject({
    exitPriceUsd: 100,
    exitReason: 'EXIT_ADVERSE_SAME_BAR_COLLISION',
    adverseSameBarCollision: true,
    gapThroughStop: false,
    grossUsd: -64.4,
  })

  // 2) Entry-bar conservatism: target touched on entry bar does NOT exit profitably; stop touched on entry bar DOES exit at stop.
  const entryTarget = buildBaseSession('AAPL', session)
  addLongBreakout(entryTarget, 16)
  patchBar(entryTarget, 17, 100.7, 102.5, 100.5, 101.0, 1200)
  patchBar(entryTarget, 18, 101.0, 101.1, 99.9, 100.0, 1200)
  const entryTargetReport = runOpeningContinuationProxy(entryTarget, { allowedSymbols: ['AAPL'] })
  expect(entryTargetReport.sessions[0]!.trades[0]).toMatchObject({
    exitMinute: 18,
    exitPriceUsd: 100,
    exitReason: 'EXIT_STOP_LOSS',
  })

  const entryStop = buildBaseSession('AAPL', session)
  addLongBreakout(entryStop, 16)
  patchBar(entryStop, 17, 100.7, 102.5, 99.8, 101.0, 1200)
  const entryStopReport = runOpeningContinuationProxy(entryStop, { allowedSymbols: ['AAPL'] })
  expect(entryStopReport.sessions[0]!.trades[0]).toMatchObject({
    exitMinute: 17,
    holdMinutes: 0,
    exitPriceUsd: 100,
    exitReason: 'EXIT_ADVERSE_SAME_BAR_COLLISION',
  })

  // 3) Gap through stop -> fills at worse open (99.20) and flags REALIZED_LOSS_EXCEEDED_PLANNED_STOP.
  const gapStop = buildBaseSession('AAPL', session)
  addLongBreakout(gapStop, 16)
  patchBar(gapStop, 17, 100.7, 101.0, 100.6, 100.9, 1200)
  patchBar(gapStop, 18, 99.2, 99.5, 99.0, 99.3, 1500)
  const gapStopReport = runOpeningContinuationProxy(gapStop, { allowedSymbols: ['AAPL'] })
  expect(gapStopReport.sessions[0]!.trades[0]).toMatchObject({
    exitPriceUsd: 99.2,
    exitReason: 'EXIT_STOP_GAP_LOSS',
    gapThroughStop: true,
    realizedLossExceededPlannedStop: true,
  })
  expect(gapStopReport.sessions[0]!.reasonCounts['REALIZED_LOSS_EXCEEDED_PLANNED_STOP']).toBe(1)

  // 4) Entry gap guards: past stop, past target, eroded R:R (< 1.2)
  const gapPastStop = buildBaseSession('AAPL', session)
  addLongBreakout(gapPastStop, 16)
  patchBar(gapPastStop, 17, 99.9, 100.2, 99.8, 100.1, 1200)
  expect(
    runOpeningContinuationProxy(gapPastStop, { allowedSymbols: ['AAPL'] }).sessions[0]!.reasonCounts[
      'ENTRY_GAP_PAST_STOP'
    ],
  ).toBe(1)

  const gapPastTarget = buildBaseSession('AAPL', session)
  addLongBreakout(gapPastTarget, 16)
  patchBar(gapPastTarget, 17, 102.2, 102.5, 102.1, 102.4, 1200)
  expect(
    runOpeningContinuationProxy(gapPastTarget, { allowedSymbols: ['AAPL'] }).sessions[0]!.reasonCounts[
      'ENTRY_GAP_PAST_TARGET'
    ],
  ).toBe(1)

  const gapErodedRr = buildBaseSession('AAPL', session)
  addLongBreakout(gapErodedRr, 16)
  // Entry at 101.20 -> effectiveStop=1.20, effectiveTarget=0.90 -> R:R = 0.75 < 1.2
  patchBar(gapErodedRr, 17, 101.2, 101.5, 101.1, 101.3, 1200)
  expect(
    runOpeningContinuationProxy(gapErodedRr, { allowedSymbols: ['AAPL'] }).sessions[0]!.reasonCounts[
      'ENTRY_GAP_ERODED_REWARD_RISK'
    ],
  ).toBe(1)

  // 5) Missing bars during hold + late flatten after deadline
  const lateFlat = buildBaseSession('AAPL', session)
  addLongBreakout(lateFlat, 16)
  patchBar(lateFlat, 17, 100.7, 100.9, 100.55, 100.8, 1200)
  for (let m = 18; m <= 59; m++) {
    patchBar(lateFlat, m, 100.8, 100.95, 100.6, 100.85, 1000)
  }
  // Zero volume on minutes 60..63 so deadline 62 is skipped and flattens at 64
  for (let m = 60; m <= 63; m++) patchBar(lateFlat, m, 100.8, 100.9, 100.7, 100.8, 0)
  patchBar(lateFlat, 64, 101.1, 101.2, 101.0, 101.15, 1000)
  const lateFlatReport = runOpeningContinuationProxy(lateFlat, { allowedSymbols: ['AAPL'] })
  expect(lateFlatReport.sessions[0]!.trades[0]).toMatchObject({
    exitMinute: 64,
    exitPriceUsd: 101.1,
    exitReason: 'EXIT_LATE_FLATTEN_AFTER_DATA_GAP',
    missingBarsDuringHold: 4,
  })
  expect(lateFlatReport.sessions[0]!.reasonCounts['HOLD_MISSING_BAR_GAP']).toBe(4)

  // 6) Fail closed when no valid bar exists from deadline through 15:59 NY
  const unflattened = buildBaseSession('AAPL', session, { count: 40 })
  addLongBreakout(unflattened, 16)
  patchBar(unflattened, 17, 100.7, 100.9, 100.55, 100.8, 1200)
  for (let m = 18; m < 40; m++) {
    patchBar(unflattened, m, 100.8, 100.95, 100.6, 100.85, 1000)
  }
  expect(() => runOpeningContinuationProxy(unflattened, { allowedSymbols: ['AAPL'] })).toThrow(
    /no valid bar available to flatten/,
  )

  // 7) Direct simulatePositionExit check for INTRADAY_HARD_FLAT at minute 385
  const dummyCandidate: RankedBreakCandidate = {
    session,
    symbol: 'AAPL',
    side: 'LONG',
    decisionMinute: 344,
    decisionAt: isoUtc(session, 14, 30, 344),
    entryMinute: 345,
    referenceCloseMicros: 100_700_000n,
    stopMicros: 100_000_000n,
    targetMicros: 102_100_000n,
    orHighMicros: 100_500_000n,
    orLowMicros: 99_500_000n,
    orMidMicros: 100_000_000n,
    orWidthBps: 100,
    vwapAtDecision: 100.2,
    rvol: 2.0,
    rvolMicros: 2_000_000,
    breakoutProgress: 0.2,
    vwapSeparation: 0.5,
    breakDollarVolumeMicros: 500_000_000_000n,
    causalScore: 2_900_000,
  }
  const barsArray: (NormalizedBar | null)[] = Array.from({ length: 390 }, () => null)
  const entryBar = toNormalized(makeBar('AAPL', session, 345, 100.7, 100.9, 100.6, 100.8, 1000), session, 345)
  barsArray[345] = entryBar
  barsArray[385] = toNormalized(makeBar('AAPL', session, 385, 101.2, 101.3, 101.1, 101.25, 1000), session, 385)
  const sim = simulatePositionExit({
    candidate: dummyCandidate,
    entryMinute: 345,
    entryBar,
    shares: 50n,
    bars: barsArray,
  })
  expect(sim.closed.trade.exitReason).toBe('EXIT_INTRADAY_HARD_FLAT')
  expect(sim.closed.trade.exitMinute).toBe(385)
  expect(sim.closed.trade.exitPriceUsd).toBe(101.2)
})

test('rejects bad data strictly (schema, symbols, timestamps, duplicates, OHLC, volume, weekend, fee date)', () => {
  const valid = makeBar('AAPL', '2026-12-14', 0, 100, 101, 99, 100.5, 1000)
  const cases: unknown[] = [
    [],
    { not: 'an array' },
    [{ ...valid, extra: 1 }],
    [{ ...valid, symbol: 'BTC/USD' }],
    [{ ...valid, at: '2026-12-14T14:30:30Z' }],
    [{ ...valid, at: '2026-12-14T14:30:00.500Z' }],
    [{ ...valid, at: '2026-12-14T09:30:00-05:00' }],
    [valid, { ...valid, at: '2026-12-14T14:30:00.000Z' }],
    [{ ...valid, open: 0 }],
    [{ ...valid, close: -1 }],
    [{ ...valid, high: Number.NaN }],
    [{ ...valid, low: 100.6 }],
    [{ ...valid, high: 100.4 }],
    [{ ...valid, low: 102, high: 99 }],
    [{ ...valid, volume: -10 }],
    [{ ...valid, volume: 10.5 }],
    [makeBar('AAPL', '2026-12-12', 0, 100, 101, 99, 100.5, 1000)], // Saturday
  ]
  for (const invalid of cases) {
    expect(() => runOpeningContinuationProxy(invalid)).toThrow()
  }

  // Unsupported fee date on effective-dated schedule (2025 is outside supported windows).
  const oldSession = buildBaseSession('AAPL', '2025-05-05', { openUtcHour: 13, openUtcMin: 30 })
  addLongBreakout(oldSession, 16)
  patchBar(oldSession, 17, 100.7, 101.0, 100.6, 100.9, 1200)
  patchBar(oldSession, 18, 100.9, 102.2, 100.85, 102.15, 1200)
  expect(() => runOpeningContinuationProxy(oldSession, { allowedSymbols: ['AAPL'] })).toThrow(
    /Failed to calculate explicit equity fees/,
  )

  // Invalid options
  expect(() => runOpeningContinuationProxy([valid], { allowedSymbols: [] })).toThrow()
  expect(() => runOpeningContinuationProxy([valid], { allowedSymbols: ['BTC/USD'] })).toThrow()
  expect(() => runOpeningContinuationProxy([valid], { allowedSymbols: ['AAPL', 'AAPL'] })).toThrow()
  expect(() => runOpeningContinuationProxy([valid], { earlyCloseDates: ['not-a-date'] })).toThrow()
})

test('CLI supports --help and outputs valid JSON with inputSha256', () => {
  const helpProc = Bun.spawnSync(['bun', 'tools/research/execution/jev-opening-continuation.ts', '--help'], {
    cwd: join(import.meta.dir, '../../..'),
  })
  expect(helpProc.exitCode).toBe(0)
  expect(helpProc.stdout.toString()).toContain('DEVELOPMENT PROXY ONLY')

  const dir = mkdtempSync(join(tmpdir(), 'jev-oc-test-'))
  try {
    const filePath = join(dir, 'ohlcv.json')
    const bars = buildBaseSession('AAPL', '2026-12-14')
    addLongBreakout(bars, 16)
    patchBar(bars, 17, 100.7, 101.0, 100.6, 100.9, 1200)
    patchBar(bars, 18, 100.9, 102.2, 100.85, 102.15, 1200)
    const raw = JSON.stringify(bars)
    writeFileSync(filePath, raw)

    const proc = Bun.spawnSync(
      ['bun', 'tools/research/execution/jev-opening-continuation.ts', filePath, '--symbols', 'AAPL'],
      { cwd: join(import.meta.dir, '../../..') },
    )
    expect(proc.exitCode).toBe(0)
    const parsed = JSON.parse(proc.stdout.toString())
    expect(parsed.inputSha256).toBe(sha256(Buffer.from(raw)))
    expect(parsed.developmentProxy).toBe(true)
    expect(parsed.totals.tradesCount).toBe(1)
    expect(parsed.sessions).toHaveLength(1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
