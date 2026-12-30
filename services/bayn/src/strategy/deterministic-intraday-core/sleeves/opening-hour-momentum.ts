import {
  anchors,
  sessionVwap,
  type IntradayBar,
  type IntradayTape,
  type NativeOrder,
  type Series,
  type OpeningCandidate,
} from '../model'

export const openingStocks = [
  'NVDA',
  'TSLA',
  'AMD',
  'AVGO',
  'MU',
  'PLTR',
  'COIN',
  'MSTR',
  'SMCI',
  'HOOD',
  'META',
  'NFLX',
] as const
export const openingRunnerSlotStart = 10
export const openingGapSlotStart = 22
export const openingGapExitMinute = 60
const openingRunnerFullDeadline = 119
const openingRunnerShortDeadline = 115

const openingBarCount = (series: Series | undefined) => {
  if (series === undefined) return 0
  let count = 0
  for (const bar of series.slice(0, 120)) {
    if (bar != null) count++
  }
  return count
}

const openingRunnerDeadlineFromMinBars = (minimum: number): 115 | 119 =>
  minimum === 120 ? openingRunnerFullDeadline : openingRunnerShortDeadline

/**
 * Authoritative split-invariant exit deadline for opening slots (10..33).
 * W8-2 (slots 10..21) uses 119 only when all 14 prior sessions have full 120/120 non-null opening bars and finite
 * positive previous closes, and conservatively uses 115 otherwise; W9-1 (slots 22..33) always exits by minute 60.
 */
export const openingExitDeadline = (slot: number, symbol: string, prior: readonly IntradayTape[]): number | null => {
  const runnerIndex = slot - openingRunnerSlotStart
  if (runnerIndex >= 0 && runnerIndex < openingStocks.length) {
    if (openingStocks[runnerIndex] !== symbol || prior.length < 14) return openingRunnerShortDeadline
    let minimum = 120
    for (const day of prior.slice(-14)) {
      const previous = day.previousClose[symbol]
      if (previous == null || !Number.isFinite(previous) || previous <= 0) return openingRunnerShortDeadline
      minimum = Math.min(minimum, openingBarCount(day.one[symbol]))
      if (minimum < 120) return openingRunnerShortDeadline
    }
    return openingRunnerDeadlineFromMinBars(minimum)
  }
  const gapIndex = slot - openingGapSlotStart
  if (gapIndex >= 0 && gapIndex < openingStocks.length) return openingGapExitMinute
  return null
}

const benchmarks = ['QQQ', 'SMH', 'TLT'] as const

const median14 = (values: number[]) => {
  if (values.length !== 14 || !values.every(Number.isFinite)) return NaN
  values.sort((a, b) => a - b)
  return (values[6]! + values[7]!) / 2
}

const prefixVolume = (bars: Series, end: number) => {
  let volume = 0
  for (let i = 0; i <= end; i++) {
    const bar = bars[i]
    if (bar == null) return NaN
    volume += bar.volume
  }
  return volume
}

const screen = (today: IntradayTape, prior: readonly IntradayTape[], through: number) => {
  return openingStocks.flatMap((symbol, index) => {
    const bars = today.one[symbol] ?? []
    const first = bars[0]
    if (first == null) return []
    let atr = 0,
      minimum = 120
    const history: Series[] = []
    for (const day of prior) {
      const previous = day.previousClose[symbol],
        series = day.one[symbol]
      if (previous == null || !Number.isFinite(previous) || previous <= 0 || series?.[0] == null) return []
      let high = previous,
        low = previous,
        n = 0
      for (const bar of series.slice(0, 120)) {
        if (bar == null) continue
        n++
        high = Math.max(high, bar.high)
        low = Math.min(low, bar.low)
      }
      if (n < 100) return []
      atr += (high - low) / previous
      minimum = Math.min(minimum, n)
      history.push(series)
    }
    atr /= 14
    if (!(atr > 0)) return []
    const previous = today.previousClose[symbol]
    const gap = previous != null && previous > 0 && Number.isFinite(previous) ? first.open / previous - 1 : NaN
    const gapScore =
      today.one['QQQ']?.[0] != null && first.open * first.volume >= 2_000_000 && Math.abs(gap) >= 0.1 * atr
        ? (Math.abs(gap) / atr) * Math.sqrt(first.volume / median14(history.map((series) => series[0]!.volume)))
        : NaN
    const orbRvol =
      through >= 4 && minimum >= 114
        ? prefixVolume(bars, 4) / median14(history.map((series) => prefixVolume(series, 4)))
        : NaN
    return [
      {
        symbol,
        index,
        bars,
        first,
        atr,
        history,
        gap,
        gapScore,
        orbRvol,
        deadline: openingRunnerDeadlineFromMinBars(minimum),
      },
    ]
  })
}
type Stock = ReturnType<typeof screen>[number]

const pressure = (bar: IntradayBar) => ((bar.close - bar.open) / (bar.high - bar.low + 1e-8)) * bar.volume

const tailwind = (today: IntradayTape, b: number) => {
  let support = 0
  for (const name of benchmarks) {
    const series = today.one[name] ?? []
    const bar = series[b]
    if (bar == null) return false
    const vwap = sessionVwap(series, b)
    if (name === 'TLT' ? bar.close < vwap : bar.close > vwap) support++
  }
  return support >= 2
}

// The last breakout check bounds the benchmark VWAP prefix, even when the signal was rejected.
export const openingBreakout = (today: IntradayTape, bars: Series, through: number) => {
  let checkedThrough = -1
  if (bars[4]!.close <= bars[0]!.open) return { b: null, checkedThrough }
  const high = Math.max(...bars.slice(0, 5).map((bar) => bar!.high))
  for (let b = 5; b <= Math.min(through, 29); b++) {
    const bar = bars[b],
      prior = bars[b - 1]!
    if (bar == null) break
    if (
      bar.close > high &&
      bar.close > sessionVwap(bars, b) &&
      bar.vwap > prior.vwap &&
      pressure(bar) + pressure(prior) > 0
    ) {
      checkedThrough = b
      if (tailwind(today, b)) return { b, checkedThrough }
    }
  }
  return { b: null, checkedThrough }
}

const findBreakout = (today: IntradayTape, stock: Stock, through: number) => {
  const { b } = openingBreakout(today, stock.bars, through)
  return b === null ? null : { b, rvol: stock.orbRvol, hedge: false }
}

const findGap = (today: IntradayTape, stock: Stock, through: number) => {
  const { bars, first, gap, history } = stock
  if (gap <= 0) return null
  const qqq = today.one['QQQ']!
  let cumulative = first.volume
  for (let b = 1; b <= Math.min(through, 10); b++) {
    const bar = bars[b],
      q = qqq[b]
    if (bar == null || q == null) break
    cumulative += bar.volume
    if (
      bar.close <= Math.max(first.open, bar.open, sessionVwap(bars, b)) ||
      bar.close / first.open <= q.close / qqq[0]!.open ||
      bar.vwap <= bars[b - 1]!.vwap
    )
      continue
    const single = bar.volume / median14(history.map((series) => series[b]?.volume ?? NaN))
    const total = cumulative / median14(history.map((series) => prefixVolume(series, b)))
    if (single >= 1.5 || total >= 1.5)
      return { b, rvol: total >= 1.5 ? total : single, hedge: q.close < sessionVwap(qqq, b) }
  }
  return null
}

export const openingExitSignals = (
  candidate: OpeningCandidate,
  bars: Series,
  price: number,
  through: number,
  firstPostFillMinute = candidate.entryMinute,
) => {
  const { entryMinute, exitByMinute, sleeve, atrFraction: atr } = candidate
  const risk = bars[entryMinute - 1]!.close * (0.2 * atr)
  let peak = 0,
    stop = price - risk,
    armed = false,
    under = false
  let scaleOutDecisionMinute = null,
    exitDecisionMinute = null
  for (let b = Math.max(entryMinute, firstPostFillMinute); b <= through; b++) {
    const bar = bars[b]
    if (b >= exitByMinute - 1) {
      exitDecisionMinute = b
    } else if (sleeve === 'W8-2') {
      if (bar == null || bar.low <= stop || bar.high >= price + 4 * risk) {
        exitDecisionMinute = b
        break
      }
      if (scaleOutDecisionMinute === null && bar.high >= price + 2 * risk) scaleOutDecisionMinute = b
      // A completed high may tighten only the following bar's stop.
      peak = Math.max(peak, bar.high)
      armed ||= bar.close >= price + risk
      if (armed) stop = Math.max(stop, peak - 1.5 * risk, sessionVwap(bars, b) - 0.25 * risk)
    } else if (bar != null) {
      const move = bar.close / price - 1
      peak = Math.max(peak, move)
      const below = bar.close < sessionVwap(bars, b)
      if (move <= -0.2 * atr || (below && under) || (peak >= 0.3 * atr && move <= 0.5 * peak)) exitDecisionMinute = b
      under = below
    } else under = false
    if (exitDecisionMinute !== null) break
  }
  return { scaleOutDecisionMinute, exitDecisionMinute }
}

const observeOpeningOrder = (
  today: IntradayTape,
  bars: Series,
  candidate: OpeningCandidate,
  through: number,
  requireReferenceLiquidation = true,
): NativeOrder => {
  const { entryMinute, sleeve, qqqIntentShares } = candidate
  const executable = (m: number) => bars[m] != null && (qqqIntentShares === 0 || today.one['QQQ']?.[m] != null)
  if (entryMinute > through || !executable(entryMinute))
    return {
      candidate,
      entryFillMinute: null,
      scaleOutDecisionMinute: null,
      scaleOutMinute: null,
      exitDecisionMinute: null,
      exitFillMinute: null,
      reservedThrough: entryMinute,
    }
  const { scaleOutDecisionMinute, exitDecisionMinute } = openingExitSignals(
    candidate,
    bars,
    bars[entryMinute]!.open,
    through,
  )
  const scaleOutMinute =
    scaleOutDecisionMinute !== null && scaleOutDecisionMinute < through && executable(scaleOutDecisionMinute + 1)
      ? scaleOutDecisionMinute + 1
      : null
  const hardFlat = sleeve === 'W8-2' ? openingRunnerFullDeadline : openingGapExitMinute
  let exitFillMinute = null
  if (exitDecisionMinute !== null) {
    for (let m = exitDecisionMinute + 1; m <= Math.min(through, hardFlat); m++) {
      if (executable(m)) {
        exitFillMinute = m
        break
      }
    }
  }
  if (requireReferenceLiquidation && through >= hardFlat && exitFillMinute === null)
    throw new RangeError('Unfilled opening liquidation at hard flat')
  return {
    candidate,
    entryFillMinute: entryMinute,
    scaleOutDecisionMinute,
    scaleOutMinute,
    exitDecisionMinute,
    exitFillMinute,
    reservedThrough: exitFillMinute ?? hardFlat,
  }
}

export const openingHourMomentum = (
  today: IntradayTape,
  prior: readonly IntradayTape[],
  through: number,
  requireReferenceLiquidation = true,
) => {
  const orders: NativeOrder[] = []
  const stocks = prior.length < 14 ? [] : screen(today, prior.slice(-14), through)
  const orb = stocks
    .filter((stock) => stock.orbRvol >= 1)
    .sort((a, b) => b.orbRvol - a.orbRvol)
    .slice(0, 6)
  const gap = stocks
    .filter((stock) => Number.isFinite(stock.gapScore))
    .sort((a, b) => b.gapScore - a.gapScore)
    .slice(0, 9)
  for (const runner of [true, false]) {
    for (const stock of runner ? orb : gap) {
      const signal = runner ? findBreakout(today, stock, through) : findGap(today, stock, through)
      if (signal == null) continue
      const { b, rvol, hedge } = signal
      const { index, symbol, first, atr, bars, deadline } = stock
      const price = bars[b]!.close
      const risk = price * (0.2 * atr)
      const reward = runner ? 4 * risk : price * 0.3 * atr
      const weight = runner
        ? Math.min(0.15, 0.0012 / (0.2 * atr))
        : Math.min(0.06, 0.0025 / Math.max(atr, Math.abs(stock.gap)))
      const candidate: OpeningCandidate = {
        session: today.session,
        slot: (runner ? openingRunnerSlotStart : openingGapSlotStart) + index,
        sleeve: runner ? 'W8-2' : 'W9-1',
        symbol,
        side: 'LONG',
        decisionMinute: b,
        entryMinute: b + 1,
        exitByMinute: runner ? deadline : openingGapExitMinute,
        sessionFlatMinute: today.minutes - 5,
        ...anchors(price, price - risk, price + reward),
        expectedCatchupBps: null,
        atrFraction: atr,
        deterministicEdgeBps: (reward / price) * 10_000,
        nativeWeight: weight,
        intentUnits: 'shares',
        intent: weight / price,
        qqqIntentShares: hedge ? -weight / today.one['QQQ']![b]!.close : 0,
        openingDriveBps: (price / first.open - 1) * 10_000,
        vwapExtensionBps: (price / sessionVwap(bars, b) - 1) * 10_000,
        relativeVolume: rvol,
        leaders: runner ? benchmarks : ['QQQ'],
      }
      orders.push(observeOpeningOrder(today, bars, candidate, through, requireReferenceLiquidation))
    }
  }
  return { orders, orbWatch: orb.map((s) => s.symbol), gapWatch: gap.map((s) => s.symbol) }
}
