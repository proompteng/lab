import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { PRECOMMITTED_RULES, runJevResidualReversion } from '@/tools/research/execution/jev-residual-reversion'

interface Bar {
  symbol: string
  at: string
  open: number
  high: number
  low: number
  close: number
  volume: number
}

const SESSION_DATE = '2026-12-14' // Monday, EST (UTC-5): 09:30 ET = 14:30Z
const NEXT_DATE = '2026-12-15'
const BLACK_FRIDAY = '2026-11-27'
const CHRISTMAS_EVE = '2026-12-24'
const RTH_MINUTES = 390

const isoMinute = (date: string, sessionMinute: number, withMillis = false): string => {
  const baseMs = Date.parse(`${date}T14:30:00Z`)
  const ts = new Date(baseMs + sessionMinute * 60_000).toISOString()
  return withMillis ? ts : ts.replace('.000Z', 'Z')
}

const makeFlatSeries = (symbol: string, date: string, price = 100, count = RTH_MINUTES, volume = 5_000): Bar[] =>
  Array.from({ length: count }, (_, minute) => ({
    symbol,
    at: isoMinute(date, minute),
    open: price,
    high: Number((price + 0.05).toFixed(2)),
    low: Number((price - 0.05).toFixed(2)),
    close: price,
    volume,
  }))

const setBar = (bars: Bar[], minute: number, overrides: Partial<Bar>): void => {
  const existing = bars[minute]!
  bars[minute] = { ...existing, ...overrides }
}

const makeLongSetup = (
  date: string,
  symbol = 'NVDA',
  decisionMinute = 40,
  peers: readonly string[] = ['SMH', 'AMD', 'AVGO', 'MU'],
  options?: { readonly basePrice?: number; readonly volume?: number; readonly entryOpen?: number },
) => {
  const basePrice = options?.basePrice ?? 100
  const volume = options?.volume ?? 5_000
  const scale = (fraction: number) => Number((basePrice * fraction).toFixed(2))
  const peerBars = peers.flatMap((peer) => makeFlatSeries(peer, date, 100))
  const stock = makeFlatSeries(symbol, date, basePrice, RTH_MINUTES, volume)

  // Peak downside dislocation at decisionMinute - 1 (-100 bps vs flat peers, well below VWAP).
  setBar(stock, decisionMinute - 1, {
    open: basePrice,
    high: basePrice,
    low: scale(0.9898),
    close: scale(0.99),
    volume: 2_000,
  })
  // Confirmation bar bouncing +20 bps off the low while remaining ~80 bps dislocated below VWAP.
  const confirmOpen = scale(0.99)
  const confirmClose = scale(0.992)
  setBar(stock, decisionMinute, {
    open: confirmOpen,
    high: scale(0.9922),
    low: scale(0.9898),
    close: confirmClose,
    volume: Math.max(volume, Math.ceil(150_000 / confirmClose)),
  })
  // Entry bar defaults to neutral open at confirmClose, no immediate stop/target touch.
  const entryOpen = options?.entryOpen ?? confirmClose
  setBar(stock, decisionMinute + 1, {
    open: entryOpen,
    high: Number((entryOpen + 0.05).toFixed(2)),
    low: Number((entryOpen - 0.05).toFixed(2)),
    close: entryOpen,
    volume: 5_000,
  })
  // Keep subsequent bars parked safely near entry until overridden by test.
  for (let m = decisionMinute + 2; m < RTH_MINUTES; m++) {
    setBar(stock, m, {
      open: entryOpen,
      high: Number((entryOpen + 0.05).toFixed(2)),
      low: Number((entryOpen - 0.05).toFixed(2)),
      close: entryOpen,
      volume: 5_000,
    })
  }
  return { peerBars, stock }
}

const makeShortSetup = (
  date: string,
  symbol = 'NVDA',
  decisionMinute = 40,
  peers: readonly string[] = ['SMH', 'AMD', 'AVGO', 'MU'],
) => {
  const peerBars = peers.flatMap((peer) => makeFlatSeries(peer, date, 100))
  const stock = makeFlatSeries(symbol, date, 100)

  // Peak upside dislocation at decisionMinute - 1 (+100 bps vs flat peers, well above VWAP).
  setBar(stock, decisionMinute - 1, {
    open: 100,
    high: 101.02,
    low: 100,
    close: 101.0,
    volume: 2_000,
  })
  // Confirmation bar turning down -20 bps off the high while remaining ~80 bps above VWAP.
  setBar(stock, decisionMinute, {
    open: 101.0,
    high: 101.02,
    low: 100.78,
    close: 100.8,
    volume: 5_000,
  })
  for (let m = decisionMinute + 1; m < RTH_MINUTES; m++) {
    setBar(stock, m, {
      open: 100.8,
      high: 100.85,
      low: 100.75,
      close: 100.8,
      volume: 5_000,
    })
  }
  return { peerBars, stock }
}

describe('jev-residual-reversion proxy', () => {
  test('executes a causal LONG sector-basket residual reversion to target with exact fees and stress tiers', () => {
    const { peerBars, stock } = makeLongSetup(SESSION_DATE)
    // Target is ~99.80; touch it cleanly on minute 45.
    setBar(stock, 45, { open: 99.3, high: 99.9, low: 99.28, close: 99.85, volume: 6_000 })

    const report = runJevResidualReversion([...peerBars, ...stock])
    expect(report.researchOnly).toBe(true)
    expect(report.proxyLabel).toBe('DEVELOPMENT_PROXY_OHLCV_ONLY_RETEST_ACTUAL_QUOTES')
    expect(report.inputStats).toMatchObject({
      activeSessions: 1,
      skippedEarlyCloseSessions: 0,
      skippedIncompleteSessions: 0,
      zeroTradeActiveSessions: 0,
    })
    expect(report.summary.trades).toBe(1)
    expect(report.summary.longs).toBe(1)
    expect(report.summary.shorts).toBe(0)
    expect(report.summary.maxEntryNotionalUsd).toBeLessThanOrEqual(PRECOMMITTED_RULES.maxNotionalUsd)
    expect(report.summary.maxEffectiveStopRiskUsd).toBeLessThanOrEqual(PRECOMMITTED_RULES.maxStopRiskUsd)
    expect(report.summary.maxHoldMinutes).toBeLessThanOrEqual(PRECOMMITTED_RULES.maxHoldMinutes)

    const trade = report.trades[0]!
    expect(trade.symbol).toBe('NVDA')
    expect(trade.side).toBe('LONG')
    expect(trade.basketKind).toBe('SECTOR')
    expect(trade.peerCount).toBe(4)
    expect(trade.decisionMinute).toBe(40)
    expect(trade.entryMinute).toBe(41)
    expect(trade.exitMinute).toBe(45)
    expect(trade.exitReason).toBe('TARGET')
    expect(trade.sameBarCollision).toBe(false)
    expect(trade.entryFillPriceUsd).toBe(99.2)
    // Conservative cap at limit target (not bar high 99.90 or close 99.85).
    expect(trade.exitFillPriceUsd).toBe(trade.targetPriceUsd)
    expect(trade.exitFillPriceUsd).toBeLessThan(99.9)
    expect(trade.shares).toBe(181) // floor(18000 / 99.20) = 181

    const grossMicros = BigInt(trade.grossMicros)
    const feesMicros = BigInt(report.summary.feesMicros)
    expect(BigInt(trade.allocatedFeeMicros)).toBe(feesMicros)
    expect(feesMicros).toBeGreaterThan(0n)
    expect(BigInt(report.summary.netMicros)).toBe(grossMicros - feesMicros)
    expect(BigInt(report.summary.net1bpPerSideMicros)).toBe(
      BigInt(report.summary.netMicros) - BigInt(report.summary.stress1bpPerSideMicros),
    )
    expect(BigInt(report.summary.net2bpPerSideMicros)).toBe(
      BigInt(report.summary.netMicros) - BigInt(report.summary.stress2bpPerSideMicros),
    )
    expect(BigInt(report.summary.stress2bpPerSideMicros)).toBeGreaterThan(BigInt(report.summary.stress1bpPerSideMicros))
  })

  test('executes a causal SHORT residual reversion and falls back to UNIVERSE basket when sector peers unavailable', () => {
    const { peerBars, stock } = makeShortSetup(SESSION_DATE, 'UNKN', 40, ['AAPL', 'MSFT', 'GOOGL'])
    setBar(stock, 44, { open: 100.7, high: 100.75, low: 100.0, close: 100.1, volume: 6_000 })

    const report = runJevResidualReversion([...peerBars, ...stock])
    expect(report.summary.trades).toBe(1)
    expect(report.summary.shorts).toBe(1)
    const trade = report.trades[0]!
    expect(trade.symbol).toBe('UNKN')
    expect(trade.side).toBe('SHORT')
    expect(trade.basketKind).toBe('UNIVERSE')
    expect(trade.peerCount).toBe(3)
    expect(trade.exitReason).toBe('TARGET')
    expect(trade.exitFillPriceUsd).toBe(trade.targetPriceUsd)
    expect(BigInt(trade.grossMicros)).toBeGreaterThan(0n)
    expect(BigInt(trade.allocatedFeeMicros)).toBe(BigInt(report.summary.feesMicros))
    expect(BigInt(report.summary.feesMicros)).toBeGreaterThan(0n)
  })

  test('resolves same-bar stop and target collision adverse-first (STOP wins)', () => {
    const { peerBars, stock } = makeLongSetup(SESSION_DATE)
    // Minute 43 touches BOTH stop (~98.93) and target (~99.80).
    setBar(stock, 43, { open: 99.2, high: 100.2, low: 98.5, close: 99.95, volume: 10_000 })

    const report = runJevResidualReversion([...peerBars, ...stock])
    expect(report.summary.trades).toBe(1)
    expect(report.summary.sameBarStopTargetCollisions).toBe(1)
    const trade = report.trades[0]!
    expect(trade.exitReason).toBe('STOP')
    expect(trade.sameBarCollision).toBe(true)
    expect(trade.exitFillPriceUsd).toBe(trade.stopPriceUsd)
    expect(BigInt(trade.grossMicros)).toBeLessThan(0n)
    expect(report.summary.maxDrawdownNetUsd).toBeGreaterThan(0)
  })

  test('fills gap-through-stop at worse open price and caps favorable target gap at limit target', () => {
    const stopGap = makeLongSetup(SESSION_DATE)
    // Minute 42 opens well below stop (~98.93) -> GAP_STOP at 97.50 (loss exceeds $65 cap).
    setBar(stopGap.stock, 42, { open: 97.5, high: 98.0, low: 97.4, close: 97.8, volume: 10_000 })
    const stopReport = runJevResidualReversion([...stopGap.peerBars, ...stopGap.stock])
    expect(stopReport.summary.gapThroughStops).toBe(1)
    const stopTrade = stopReport.trades[0]!
    expect(stopTrade.exitReason).toBe('GAP_STOP')
    expect(stopTrade.gapThroughStop).toBe(true)
    expect(stopTrade.exitFillPriceUsd).toBe(97.5)
    expect(stopTrade.effectiveStopRiskUsd).toBeLessThanOrEqual(65)
    expect(stopTrade.grossUsd).toBeLessThan(-65)

    const targetGap = makeLongSetup(SESSION_DATE)
    // Minute 42 opens above target (~99.80) -> still filled conservatively at limit target, no windfall.
    setBar(targetGap.stock, 42, { open: 100.5, high: 100.8, low: 100.4, close: 100.6, volume: 10_000 })
    const targetReport = runJevResidualReversion([...targetGap.peerBars, ...targetGap.stock])
    const targetTrade = targetReport.trades[0]!
    expect(targetTrade.exitReason).toBe('TARGET')
    expect(targetTrade.exitFillPriceUsd).toBe(targetTrade.targetPriceUsd)
    expect(targetTrade.exitFillPriceUsd).toBeLessThan(100.5)
  })

  test('skips entry when next-minute open gaps through stop, past target, or collapses effective stop <15bp', () => {
    const gapStop = makeLongSetup(SESSION_DATE, 'NVDA', 40, undefined, { entryOpen: 98.5 })
    expect(runJevResidualReversion([...gapStop.peerBars, ...gapStop.stock]).summary.skippedEntryReasons).toMatchObject({
      ENTRY_GAPPED_THROUGH_STOP: 1,
    })

    const gapTarget = makeLongSetup(SESSION_DATE, 'NVDA', 40, undefined, { entryOpen: 100.1 })
    expect(
      runJevResidualReversion([...gapTarget.peerBars, ...gapTarget.stock]).summary.skippedEntryReasons,
    ).toMatchObject({
      ENTRY_GAPPED_PAST_TARGET: 1,
    })

    // Stop is ~98.93; entry open 99.05 leaves ~12.1 bps stop distance (<15 bps floor).
    const collapsed = makeLongSetup(SESSION_DATE, 'NVDA', 40, undefined, { entryOpen: 99.05 })
    expect(
      runJevResidualReversion([...collapsed.peerBars, ...collapsed.stock]).summary.skippedEntryReasons,
    ).toMatchObject({
      EFFECTIVE_STOP_COLLAPSED: 1,
    })
  })

  test('enforces <=$65 stop-risk cap, <=$18,000 notional cap, <=45m hold cap, and 1 open trade max', () => {
    // 1. Risk-capped: create a wider ~60 bps stop using higher volatility baseline on a $50 stock.
    const peers = ['SMH', 'AMD', 'AVGO', 'MU']
    const widePeerBars = peers.flatMap((peer) => makeFlatSeries(peer, SESSION_DATE, 100))
    const wideStock = makeFlatSeries('NVDA', SESSION_DATE, 50)
    // Add modest alternating highs/lows in [27..38] to lift 14m ATR -> stop ~59 bps (~$0.29/share <= 80 bps cap).
    for (let m = 27; m <= 38; m++) {
      setBar(wideStock, m, { open: 50, high: 50.08, low: 49.92, close: 50, volume: 10_000 })
    }
    setBar(wideStock, 39, { open: 50, high: 50.0, low: 49.35, close: 49.4, volume: 10_000 })
    setBar(wideStock, 40, { open: 49.4, high: 49.55, low: 49.35, close: 49.5, volume: 10_000 })
    for (let m = 41; m < RTH_MINUTES; m++) {
      setBar(wideStock, m, { open: 49.5, high: 49.55, low: 49.45, close: 49.5, volume: 10_000 })
    }
    const wideReport = runJevResidualReversion([...widePeerBars, ...wideStock])
    expect(wideReport.summary.trades).toBe(1)
    const wideTrade = wideReport.trades[0]!
    expect(wideTrade.effectiveStopRiskUsd).toBeLessThanOrEqual(65)
    // Notional cap would allow floor(18000 / 49.50) = 363 shares; risk cap binds strictly below 363.
    expect(wideTrade.shares).toBeLessThan(363)
    // No stop or target touched -> exact 45-minute TIME_STOP at minute 41 + 45 = 86.
    expect(wideTrade.exitReason).toBe('TIME_STOP')
    expect(wideTrade.holdMinutes).toBe(45)
    expect(wideTrade.exitMinute).toBe(86)

    // 2. Single open trade max: NVDA triggers at m=40 (held until m=86), INTC triggers at m=45 (blocked).
    const intc = makeFlatSeries('INTC', SESSION_DATE, 100)
    setBar(intc, 44, { open: 100, high: 100, low: 98.98, close: 99.0, volume: 2_000 })
    setBar(intc, 45, { open: 99.0, high: 99.22, low: 98.98, close: 99.2, volume: 5_000 })
    const concurrentReport = runJevResidualReversion([...widePeerBars, ...wideStock, ...intc])
    expect(concurrentReport.summary.trades).toBe(1)
    expect(concurrentReport.trades[0]!.symbol).toBe('NVDA')
  })

  test('skips last-hour entries (m=329 -> entry 15:00 ET) while allowing m=328 -> entry 14:59 ET', () => {
    const blocked = makeLongSetup(SESSION_DATE, 'NVDA', 329)
    expect(runJevResidualReversion([...blocked.peerBars, ...blocked.stock]).summary.trades).toBe(0)

    const allowed = makeLongSetup(SESSION_DATE, 'NVDA', 328)
    const report = runJevResidualReversion([...allowed.peerBars, ...allowed.stock])
    expect(report.summary.trades).toBe(1)
    expect(report.trades[0]!.decisionMinute).toBe(328)
    expect(report.trades[0]!.entryMinute).toBe(329)
    expect(report.trades[0]!.exitReason).toBe('TIME_STOP')
    expect(report.trades[0]!.exitMinute).toBe(374)
  })

  test('enforces same-symbol 30m cooldown and same-side post-stop session lockout', () => {
    const { peerBars, stock } = makeLongSetup(SESSION_DATE, 'NVDA', 40)
    // First trade hits STOP at minute 42.
    setBar(stock, 42, { open: 99.1, high: 99.12, low: 98.8, close: 98.85, volume: 8_000 })
    // Second identical LONG setup at minute 80 (>30m after exit) must still be blocked by post-stop lockout.
    for (let m = 43; m <= 78; m++) {
      setBar(stock, m, { open: 100, high: 100.05, low: 99.95, close: 100, volume: 5_000 })
    }
    setBar(stock, 79, { open: 100, high: 100, low: 98.98, close: 99.0, volume: 2_000 })
    setBar(stock, 80, { open: 99.0, high: 99.22, low: 98.98, close: 99.2, volume: 5_000 })

    const stopLocked = runJevResidualReversion([...peerBars, ...stock])
    expect(stopLocked.summary.trades).toBe(1)
    expect(stopLocked.trades[0]!.exitReason).toBe('STOP')

    // Target exit (no stop): immediate re-trigger at minute 55 (<30m after exit at 42) is blocked by cooldown.
    const cooldown = makeLongSetup(SESSION_DATE, 'NVDA', 40)
    setBar(cooldown.stock, 42, { open: 99.3, high: 99.9, low: 99.28, close: 99.85, volume: 6_000 })
    for (let m = 43; m <= 53; m++) {
      setBar(cooldown.stock, m, { open: 100, high: 100.05, low: 99.95, close: 100, volume: 5_000 })
    }
    setBar(cooldown.stock, 54, { open: 100, high: 100, low: 98.98, close: 99.0, volume: 2_000 })
    setBar(cooldown.stock, 55, { open: 99.0, high: 99.22, low: 98.98, close: 99.2, volume: 5_000 })
    const cooldownReport = runJevResidualReversion([...cooldown.peerBars, ...cooldown.stock])
    expect(cooldownReport.summary.trades).toBe(1)
    expect(cooldownReport.trades[0]!.exitReason).toBe('TARGET')
  })

  test('breaks simultaneous candidate ties deterministically by symbol ascending', () => {
    const { peerBars, stock: nvda } = makeLongSetup(SESSION_DATE, 'NVDA', 40, ['SMH', 'AVGO', 'MU', 'MRVL'])
    const amd = makeLongSetup(SESSION_DATE, 'AMD', 40, []).stock

    const report = runJevResidualReversion([...peerBars, ...nvda, ...amd])
    expect(report.summary.trades).toBe(1)
    expect(report.trades[0]!.symbol).toBe('AMD')
  })

  test('reports zero-trade sessions, skips early-close & incomplete sessions, and ignores extended hours', () => {
    // Active zero-trade session
    const flatDay = ['SMH', 'AMD', 'AVGO', 'MU', 'NVDA'].flatMap((sym) => makeFlatSeries(sym, SESSION_DATE, 100))
    // Observed early close tape (210 minutes: 09:30 - 12:59 ET)
    const earlyTape = ['SMH', 'AMD', 'AVGO', 'MU', 'NVDA'].flatMap((sym) => makeFlatSeries(sym, NEXT_DATE, 100, 210))
    // Known calendar early close (Black Friday 2026-11-27 & Christmas Eve 2026-12-24)
    const blackFriday = makeLongSetup(BLACK_FRIDAY)
    const christmasEve = makeLongSetup(CHRISTMAS_EVE)
    // Incomplete truncated session ending at minute 300 (14:30 ET)
    const incomplete = ['SMH', 'AMD', 'AVGO', 'MU', 'NVDA'].flatMap((sym) =>
      makeFlatSeries(sym, '2026-12-16', 100, 300),
    )
    // Extended hours bars on active session (09:29 ET = 14:29Z, 16:00 ET = 21:00Z)
    const preMarket: Bar = {
      symbol: 'NVDA',
      at: `${SESSION_DATE}T14:29:00Z`,
      open: 100,
      high: 100.1,
      low: 99.9,
      close: 100,
      volume: 1_000,
    }
    const postMarket: Bar = {
      symbol: 'NVDA',
      at: `${SESSION_DATE}T21:00:00Z`,
      open: 100,
      high: 100.1,
      low: 99.9,
      close: 100,
      volume: 1_000,
    }

    const report = runJevResidualReversion([
      ...flatDay,
      ...earlyTape,
      ...blackFriday.peerBars,
      ...blackFriday.stock,
      ...christmasEve.peerBars,
      ...christmasEve.stock,
      ...incomplete,
      preMarket,
      postMarket,
    ])
    expect(report.inputStats).toMatchObject({
      ignoredExtendedHoursBars: 2,
      observedSessions: 5,
      activeSessions: 1,
      skippedEarlyCloseSessions: 3,
      skippedIncompleteSessions: 1,
      zeroTradeActiveSessions: 1,
    })
    expect(report.summary.trades).toBe(0)
    const byDate = new Map(report.sessions.map((row) => [row.session, row]))
    expect(byDate.get(BLACK_FRIDAY)).toMatchObject({
      status: 'SKIPPED_EARLY_CLOSE',
      skipReason: 'KNOWN_US_EARLY_CLOSE_CALENDAR',
      trades: 0,
      netUsd: 0,
    })
    expect(byDate.get(CHRISTMAS_EVE)).toMatchObject({
      status: 'SKIPPED_EARLY_CLOSE',
      skipReason: 'KNOWN_US_EARLY_CLOSE_CALENDAR',
      trades: 0,
      netUsd: 0,
    })
    expect(byDate.get(NEXT_DATE)).toMatchObject({
      status: 'SKIPPED_EARLY_CLOSE',
      skipReason: 'OBSERVED_EARLY_CLOSE_TAPE',
      trades: 0,
    })
    expect(byDate.get('2026-12-16')).toMatchObject({
      status: 'SKIPPED_INCOMPLETE_SESSION',
      skipReason: 'SESSION_ENDED_BEFORE_1555_ET',
      trades: 0,
    })
    expect(byDate.get(SESSION_DATE)).toMatchObject({
      status: 'ACTIVE',
      skipReason: null,
      trades: 0,
      netUsd: 0,
    })
  })

  test('is strictly causal and invariant to input array shuffling', () => {
    const { peerBars, stock } = makeLongSetup(SESSION_DATE)
    setBar(stock, 45, { open: 99.3, high: 99.9, low: 99.28, close: 99.85, volume: 6_000 })
    const baseline = runJevResidualReversion([...peerBars, ...stock])

    // Mutate bars strictly after decision minute 40 (preserving entryMinute=41 open).
    const futureMutatedStock = stock.map((bar, idx) =>
      idx === 41
        ? { ...bar, high: 99.25, low: 99.15, close: 99.18 }
        : idx > 41
          ? { ...bar, open: 105, high: 106, low: 104, close: 105.5 }
          : bar,
    )
    const futureMutated = runJevResidualReversion([...peerBars, ...futureMutatedStock])
    const baseTrade = baseline.trades[0]!
    const mutTrade = futureMutated.trades[0]!
    expect(mutTrade.decisionAt).toBe(baseTrade.decisionAt)
    expect(mutTrade.entryAt).toBe(baseTrade.entryAt)
    expect(mutTrade.entryFillPriceUsd).toBe(baseTrade.entryFillPriceUsd)
    expect(mutTrade.shares).toBe(baseTrade.shares)
    expect(mutTrade.stopPriceUsd).toBe(baseTrade.stopPriceUsd)
    expect(mutTrade.targetPriceUsd).toBe(baseTrade.targetPriceUsd)

    // Mutate bars strictly after exit minute 45 -> completed trade must be bit-for-bit identical.
    const postExitStock = stock.map((bar, idx) =>
      idx > 45 ? { ...bar, open: 110, high: 112, low: 109, close: 111 } : bar,
    )
    const postExit = runJevResidualReversion([...peerBars, ...postExitStock])
    expect(postExit.trades[0]).toEqual(baseTrade)

    // Reversed input order produces identical report.
    const shuffled = runJevResidualReversion([...stock, ...peerBars].reverse())
    expect(shuffled).toEqual(baseline)
  })

  test('rejects malformed inputs, duplicates across formatting, weekends, and un-flattenable gaps', () => {
    const valid = makeFlatSeries('NVDA', SESSION_DATE, 100, 1)
    const badInputs: unknown[] = [
      [],
      'not-an-array',
      [{ ...valid[0], extra: true }],
      [{ ...valid[0], symbol: 'BTC/USD' }],
      [{ ...valid[0], at: `${SESSION_DATE}T14:30:15Z` }],
      [{ ...valid[0], at: `${SESSION_DATE}T14:30:00+00:00` }],
      [{ ...valid[0], low: 101, high: 99 }],
      [{ ...valid[0], open: -1 }],
      [{ ...valid[0], volume: -5 }],
      [{ ...valid[0], volume: 1.5 }],
      [valid[0], { ...valid[0], at: isoMinute(SESSION_DATE, 0, true) }],
      [{ ...valid[0], at: '2026-12-12T14:30:00Z' }], // Saturday RTH
    ]
    for (const bad of badInputs) {
      expect(() => runJevResidualReversion(bad)).toThrow()
    }

    // Missing all bars from entryMinute through session close prevents flattening -> fail closed.
    const unflat = makeLongSetup(SESSION_DATE)
    const peerLast = unflat.peerBars
    const truncatedStock = unflat.stock.filter((_, idx) => idx <= 41)
    // Entry bar 41 exists and hits neither stop nor target; 42..389 all missing while peers reach 389.
    expect(() => runJevResidualReversion([...peerLast, ...truncatedStock])).toThrow(/Unable to flatten/)
  })

  test('CLI supports --help and emits audited JSON with inputSha256', () => {
    const script = join(import.meta.dir, 'jev-residual-reversion.ts')
    const help = spawnSync('bun', [script, '--help'], { encoding: 'utf8' })
    expect(help.status).toBe(0)
    expect(help.stdout).toContain('Usage: bun tools/research/execution/jev-residual-reversion.ts')

    const dir = mkdtempSync(join(tmpdir(), 'jev-res-rev-'))
    try {
      const file = join(dir, 'ohlcv.json')
      const { peerBars, stock } = makeLongSetup(SESSION_DATE)
      setBar(stock, 45, { open: 99.3, high: 99.9, low: 99.28, close: 99.85, volume: 6_000 })
      writeFileSync(file, JSON.stringify([...peerBars, ...stock]))
      const run = spawnSync('bun', [script, file], { encoding: 'utf8' })
      expect(run.status).toBe(0)
      const parsed = JSON.parse(run.stdout) as {
        inputSha256: string
        schemaVersion: string
        proxyLabel: string
        summary: { trades: number }
      }
      expect(parsed.inputSha256).toMatch(/^[a-f0-9]{64}$/)
      expect(parsed.schemaVersion).toBe('bayn.jev-residual-reversion-proxy.v1')
      expect(parsed.proxyLabel).toBe('DEVELOPMENT_PROXY_OHLCV_ONLY_RETEST_ACTUAL_QUOTES')
      expect(parsed.summary.trades).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
