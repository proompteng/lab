import type { XenonIntradayCorePolicy } from './policy'
import type { XenonCluster, XenonOrderSide, XenonSymbolMeta } from './signals'

export const OBSERVED_BENCHMARK_ANCHOR_SYMBOLS = Object.freeze(['IWM', 'QQQ', 'SPY'] as const)
export type ObservedBenchmarkAnchorSymbol = (typeof OBSERVED_BENCHMARK_ANCHOR_SYMBOLS)[number]
const observedBenchmarkAnchorSet: ReadonlySet<string> = new Set(OBSERVED_BENCHMARK_ANCHOR_SYMBOLS)
export const isObservedBenchmarkAnchorSymbol = (symbol: string): symbol is ObservedBenchmarkAnchorSymbol =>
  observedBenchmarkAnchorSet.has(symbol)

export const OBSERVED_P2_RANKING_CONFIG = Object.freeze({
  directionAnchor: 'benchmark_session_vwap_slope_and_acceptance',
  minValidUniverseSymbols: 4,
  minBenchmarkReturnBps: 10,
  maxObservedSpreadBps: 25,
  minObservedSideTobUsd: 5_000,
  maxQuoteToBarDriftBps: 35,
  maxAdverseQuoteDriftBps: 10,
  minNetSignalBps: 10,
  minVolNormNetSignal: 0.05,
  maxRecentReversalAbsBps: 8,
  maxRecentReversalFraction: 0.25,
  maxAdverseVwapOffsetBps: 5,
  maxCoreLegs: 2,
  maxCoreLegsPerCluster: 1,
  maxEtfLegs: 1,
  liqRefMultiple: 15,
} as const)

export interface XenonObservedBenchmarkSessionVwap {
  readonly symbol: string
  readonly sessionDollarVolumeUsd: number
  readonly startSessionVwap: number
  readonly endSessionVwap: number
  readonly endClose: number
  readonly windowVwapAcceptance: number
}

export interface XenonObservedBenchmarkVwapDirection {
  readonly side: 1 | -1 | null
  readonly aggVwapSlopeBps: number | null
  readonly aggPriceVsVwapBps: number | null
  readonly aggAcceptance: number | null
  readonly benchmarkCount: number
}

const EMPTY_BENCHMARK_VWAP_DIRECTION: XenonObservedBenchmarkVwapDirection = Object.freeze({
  side: null,
  aggVwapSlopeBps: null,
  aggPriceVsVwapBps: null,
  aggAcceptance: null,
  benchmarkCount: 0,
})

export interface XenonObservedQuote {
  readonly bidPrice: number
  readonly askPrice: number
  readonly midPrice: number
  readonly spreadBps: number
  readonly bidNotionalUsd: number
  readonly askNotionalUsd: number
}

export interface XenonObservedBarWindowStats {
  readonly retRecentBps: number | null
  readonly windowVwap: number | null
  readonly windowDollarVolumeUsd: number
  readonly pathEfficiency: number | null
}

export interface XenonObservedP2Input {
  readonly quotes: readonly (XenonObservedQuote | null)[]
  readonly windowStats: readonly (XenonObservedBarWindowStats | null)[]
  readonly benchmarkSessionVwap: readonly XenonObservedBenchmarkSessionVwap[]
}

interface ObservedLeg {
  readonly si: number
  readonly sym: string
  readonly cluster: XenonCluster
  readonly px: number
}

interface ObservedOpportunity extends ObservedLeg {
  readonly retBps: number
  readonly atrBps: number
  readonly dvolUsd: number
  readonly windowDollarVolumeUsd: number
  readonly pathEfficiency: number
  readonly spreadBps: number
  readonly sideTobUsd: number
}

export type XenonObservedRankedCandidate = ObservedLeg &
  (
    | { readonly pinned: true }
    | {
        readonly pinned: false
        readonly score: number
        readonly netRet30Bps: number
        readonly spreadBps: number
        readonly sideTobUsd: number
      }
  )

export interface XenonObservedP2Selection {
  readonly rqBps: number | null
  readonly rqBenchmarkAtr10Bps: number | null
  readonly side: 1 | -1 | null
  readonly coreLegs: readonly XenonObservedRankedCandidate[]
  readonly etfLegs: readonly XenonObservedRankedCandidate[]
  readonly shortEligibilitySymbols: readonly string[]
  readonly netSignalBpsBySymbol: ReadonlyMap<string, number>
  readonly benchmarkVwapDirection: XenonObservedBenchmarkVwapDirection
}

const clip = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x))

const medianFinite = (values: readonly number[]): number => {
  const finite: number[] = []
  for (const v of values) {
    if (Number.isFinite(v)) finite.push(v)
  }
  if (finite.length === 0) return Number.NaN
  finite.sort((a, b) => a - b)
  const mid = Math.floor(finite.length / 2)
  const hi = finite[mid]
  if (hi === undefined) return Number.NaN
  if (finite.length % 2 === 1) return hi
  const lo = finite[mid - 1]
  return lo === undefined ? hi : 0.5 * (lo + hi)
}

const isValidObservedWindowStats = (
  stats: XenonObservedBarWindowStats | null | undefined,
): stats is XenonObservedBarWindowStats & { readonly pathEfficiency: number } => {
  if (stats === null || stats === undefined) return false
  if (!Number.isFinite(stats.windowDollarVolumeUsd) || stats.windowDollarVolumeUsd <= 0) return false
  if (stats.retRecentBps !== null && !Number.isFinite(stats.retRecentBps)) return false
  if (stats.windowVwap !== null && (!Number.isFinite(stats.windowVwap) || stats.windowVwap <= 0)) return false
  if (
    stats.pathEfficiency === null ||
    !Number.isFinite(stats.pathEfficiency) ||
    stats.pathEfficiency < 0 ||
    stats.pathEfficiency > 1 + 1e-6
  ) {
    return false
  }
  return true
}

export const isValidPositiveQuote = (quote: XenonObservedQuote | null | undefined): quote is XenonObservedQuote => {
  if (
    quote === null ||
    quote === undefined ||
    !Number.isFinite(quote.bidPrice) ||
    quote.bidPrice <= 0 ||
    !Number.isFinite(quote.askPrice) ||
    quote.askPrice < quote.bidPrice ||
    !Number.isFinite(quote.midPrice) ||
    quote.midPrice <= 0 ||
    !Number.isFinite(quote.spreadBps) ||
    quote.spreadBps < 0 ||
    !Number.isFinite(quote.bidNotionalUsd) ||
    quote.bidNotionalUsd <= 0 ||
    !Number.isFinite(quote.askNotionalUsd) ||
    quote.askNotionalUsd <= 0
  ) {
    return false
  }
  const expectedMid = 0.5 * (quote.bidPrice + quote.askPrice)
  if (!Number.isFinite(expectedMid) || expectedMid <= 0) return false
  if (Math.abs(quote.midPrice - expectedMid) > 1e-6 * expectedMid) return false
  const expectedSpreadBps = ((quote.askPrice - quote.bidPrice) / expectedMid) * 1e4
  if (!Number.isFinite(expectedSpreadBps) || Math.abs(quote.spreadBps - expectedSpreadBps) > 1e-4) return false
  return true
}

export const observedSideLiquidity = (
  quote: XenonObservedQuote | null | undefined,
  side: 1 | -1,
): { readonly halfSpreadBps: number; readonly sideTobUsd: number } | null => {
  if (!isValidPositiveQuote(quote)) return null
  const halfSpreadBps = quote.spreadBps * 0.5
  const sideTobUsd = side > 0 ? quote.askNotionalUsd : quote.bidNotionalUsd
  if (!Number.isFinite(halfSpreadBps) || halfSpreadBps < 0 || !Number.isFinite(sideTobUsd) || sideTobUsd <= 0) {
    return null
  }
  return { halfSpreadBps, sideTobUsd }
}

const compareRankedCandidates = (a: XenonObservedRankedCandidate, b: XenonObservedRankedCandidate): number => {
  if (a.pinned) return b.pinned ? a.si - b.si : -1
  if (b.pinned) return 1
  if (b.score !== a.score) return b.score - a.score
  if (b.netRet30Bps !== a.netRet30Bps) return b.netRet30Bps - a.netRet30Bps
  if (a.spreadBps !== b.spreadBps) return a.spreadBps - b.spreadBps
  if (b.sideTobUsd !== a.sideTobUsd) return b.sideTobUsd - a.sideTobUsd
  return a.si - b.si
}

const emptySelection = (
  rqBps: number | null,
  rqBenchmarkAtr10Bps: number | null,
  shortEligibilitySymbols: readonly string[] = [],
  benchmarkVwapDirection: XenonObservedBenchmarkVwapDirection = EMPTY_BENCHMARK_VWAP_DIRECTION,
): XenonObservedP2Selection => ({
  rqBps,
  rqBenchmarkAtr10Bps,
  side: null,
  coreLegs: [],
  etfLegs: [],
  shortEligibilitySymbols,
  netSignalBpsBySymbol: new Map(),
  benchmarkVwapDirection,
})

const relativeBps = (price: number, reference: number) => (price * 10_000) / reference - 10_000

/**
 * Derives a single directionally symmetric anchor from dollar-volume-weighted
 * session-to-date aggregate VWAP slope, terminal price vs VWAP, and completed-bar
 * acceptance across distinct `BROAD_INDEX` benchmark ETFs (`IWM`, `QQQ`, `SPY`).
 * Fails closed (`side: null`) on empty, duplicate, non-benchmark, or malformed input.
 */
export const deriveObservedBenchmarkVwapDirection = (
  anchors: readonly XenonObservedBenchmarkSessionVwap[],
): XenonObservedBenchmarkVwapDirection => {
  if (!Array.isArray(anchors) || anchors.length === 0) return EMPTY_BENCHMARK_VWAP_DIRECTION
  const seen = new Set<string>()
  let totalDollarVolumeUsd = 0
  for (const row of anchors) {
    if (
      row === null ||
      row === undefined ||
      !isObservedBenchmarkAnchorSymbol(row.symbol) ||
      seen.has(row.symbol) ||
      !Number.isFinite(row.sessionDollarVolumeUsd) ||
      row.sessionDollarVolumeUsd <= 0 ||
      !Number.isFinite(row.startSessionVwap) ||
      row.startSessionVwap <= 0 ||
      !Number.isFinite(row.endSessionVwap) ||
      row.endSessionVwap <= 0 ||
      !Number.isFinite(row.endClose) ||
      row.endClose <= 0 ||
      !Number.isFinite(row.windowVwapAcceptance) ||
      Math.abs(row.windowVwapAcceptance) > 1
    ) {
      return EMPTY_BENCHMARK_VWAP_DIRECTION
    }
    seen.add(row.symbol)
    totalDollarVolumeUsd += row.sessionDollarVolumeUsd
  }
  if (!Number.isFinite(totalDollarVolumeUsd) || totalDollarVolumeUsd <= 0) return EMPTY_BENCHMARK_VWAP_DIRECTION

  let aggVwapSlopeBps = 0
  let aggPriceVsVwapBps = 0
  let aggAcceptance = 0
  for (const row of anchors) {
    const weight = row.sessionDollarVolumeUsd / totalDollarVolumeUsd
    aggVwapSlopeBps += weight * relativeBps(row.endSessionVwap, row.startSessionVwap)
    aggPriceVsVwapBps += weight * relativeBps(row.endClose, row.endSessionVwap)
    aggAcceptance += weight * row.windowVwapAcceptance
  }
  if (!Number.isFinite(aggVwapSlopeBps) || !Number.isFinite(aggPriceVsVwapBps) || !Number.isFinite(aggAcceptance)) {
    return EMPTY_BENCHMARK_VWAP_DIRECTION
  }
  const side: 1 | -1 | null =
    aggVwapSlopeBps > 0 && aggPriceVsVwapBps > 0 && aggAcceptance > 0
      ? 1
      : aggVwapSlopeBps < 0 && aggPriceVsVwapBps < 0 && aggAcceptance < 0
        ? -1
        : null
  return {
    side,
    aggVwapSlopeBps,
    aggPriceVsVwapBps,
    aggAcceptance,
    benchmarkCount: anchors.length,
  }
}

export const computeObservedAtr10Bps = (ranges: readonly number[], lookback: number): number | undefined => {
  if (!Number.isInteger(lookback) || lookback <= 0 || ranges.length < lookback) return undefined
  const tail = ranges.slice(-lookback)
  const latest = tail.at(-1)
  if (latest === undefined || !Number.isFinite(latest) || latest <= 0) return undefined
  const positive = tail.filter((range) => Number.isFinite(range) && range > 0)
  if (positive.length < Math.ceil(lookback / 2)) return undefined
  const med = medianFinite(positive)
  return Number.isFinite(med) && med > 20 ? med : undefined
}

export const observedP2ContinuationRejection = (input: {
  readonly symbol: string
  readonly side: XenonOrderSide
  readonly startClose: number | undefined
  readonly endClose: number | undefined
  readonly quote: XenonObservedQuote | null | undefined
  readonly windowStats: XenonObservedBarWindowStats | null | undefined
  readonly atrBps: number | undefined
}): string | undefined => {
  const { symbol, side, startClose, endClose, quote, windowStats, atrBps } = input
  if (startClose === undefined || endClose === undefined) {
    return `Xenon target ${symbol} lacks completed rolling evidence`
  }
  if (!Number.isFinite(startClose) || startClose <= 0 || !Number.isFinite(endClose) || endClose <= 0) {
    return `Xenon target ${symbol} has invalid or duplicate rolling evidence`
  }
  const retBps = relativeBps(endClose, startClose)
  if (!Number.isFinite(retBps)) {
    return `Xenon target ${symbol} has invalid or duplicate rolling evidence`
  }
  const config = OBSERVED_P2_RANKING_CONFIG
  if (!isValidPositiveQuote(quote)) {
    return `Xenon target ${symbol} lacks a valid observed quote during grace`
  }
  // Cross-multiply before subtracting nearly equal prices: 23.97 / 24.03 is exactly 25bp.
  if (
    quote.askPrice * (20_000 - config.maxObservedSpreadBps) >
    quote.bidPrice * (20_000 + config.maxObservedSpreadBps)
  ) {
    return `Xenon target ${symbol} exceeds the ${config.maxObservedSpreadBps}bp observed spread limit during grace`
  }
  const sideSign = side === 'SHORT' ? -1 : 1
  const sideTobUsd = sideSign > 0 ? quote.askNotionalUsd : quote.bidNotionalUsd
  if (sideTobUsd < config.minObservedSideTobUsd) {
    return `Xenon target ${symbol} lacks required execution-side liquidity during grace`
  }
  const driftBps = relativeBps(quote.midPrice, endClose)
  if (!Number.isFinite(driftBps) || Math.abs(driftBps) > config.maxQuoteToBarDriftBps) {
    return `Xenon target ${symbol} quote-to-bar drift exceeds ${config.maxQuoteToBarDriftBps}bp during grace`
  }
  if (sideSign * driftBps < -config.maxAdverseQuoteDriftBps) {
    return `Xenon target ${symbol} adverse quote drift exceeds ${config.maxAdverseQuoteDriftBps}bp during grace`
  }
  if (atrBps === undefined || !Number.isFinite(atrBps) || atrBps <= 0) {
    return `Xenon target ${symbol} lacks valid volatility evidence during grace`
  }
  const netRetBps = sideSign * retBps - 2 * quote.spreadBps
  if (!Number.isFinite(netRetBps) || netRetBps < config.minNetSignalBps) {
    return `Xenon target ${symbol} no longer confirms the ${config.minNetSignalBps}bp net rolling signal during grace`
  }
  const volNormNetSignal = netRetBps / Math.max(atrBps, 50)
  if (!Number.isFinite(volNormNetSignal) || volNormNetSignal < config.minVolNormNetSignal) {
    return `Xenon target ${symbol} net signal falls below volatility floor during grace`
  }
  if (!isValidObservedWindowStats(windowStats)) {
    return `Xenon target ${symbol} lacks valid rolling window evidence during grace`
  }
  const reversalLimit = Math.max(config.maxRecentReversalAbsBps, config.maxRecentReversalFraction * Math.abs(retBps))
  if (windowStats.retRecentBps !== null && sideSign * windowStats.retRecentBps < -reversalLimit) {
    return `Xenon target ${symbol} exhibits adverse recent reversal during grace`
  }
  if (
    windowStats.windowVwap !== null &&
    sideSign * relativeBps(endClose, windowStats.windowVwap) < -config.maxAdverseVwapOffsetBps
  ) {
    return `Xenon target ${symbol} broke below adverse VWAP offset during grace`
  }
  return undefined
}

const compareBenchmarks = (a: ObservedOpportunity, b: ObservedOpportunity) =>
  a.spreadBps - b.spreadBps || b.dvolUsd - a.dvolUsd || b.windowDollarVolumeUsd - a.windowDollarVolumeUsd || a.si - b.si

export const selectObservedP2Candidates = (input: {
  readonly policy: XenonIntradayCorePolicy
  readonly symbols: readonly XenonSymbolMeta[]
  readonly cm: readonly number[]
  readonly c150: readonly number[]
  readonly valM: readonly boolean[]
  readonly val150: readonly boolean[]
  readonly atr: readonly number[]
  readonly dvol: readonly number[]
  readonly observed: XenonObservedP2Input
  readonly eligibleCandidate?: (symbol: string, side: XenonOrderSide) => boolean
  readonly pinnedSymbols?: ReadonlySet<string>
}): XenonObservedP2Selection => {
  const { policy, symbols, cm, c150, valM, val150, atr, dvol, observed, eligibleCandidate, pinnedSymbols } = input
  const nSym = symbols.length
  if (
    !Number.isFinite(policy.minOrderNotionalUsd) ||
    policy.minOrderNotionalUsd <= 0 ||
    cm.length !== nSym ||
    c150.length !== nSym ||
    valM.length !== nSym ||
    val150.length !== nSym ||
    atr.length !== nSym ||
    dvol.length !== nSym ||
    observed.quotes.length !== nSym ||
    observed.windowStats.length !== nSym
  ) {
    return emptySelection(null, null)
  }

  const config = OBSERVED_P2_RANKING_CONFIG
  const approved = new Set(policy.candidateSymbols)
  const seen = new Set<string>()
  const validReturns: number[] = []
  const benchmarks: (ObservedOpportunity & { readonly needsBorrow: boolean })[] = []
  const opportunities: ObservedOpportunity[] = []
  const corePool: XenonObservedRankedCandidate[] = []
  const etfPool: XenonObservedRankedCandidate[] = []

  for (const [si, meta] of symbols.entries()) {
    if (meta.candidateSymbol === false || !approved.has(meta.symbol)) continue
    if (seen.has(meta.symbol)) return emptySelection(null, null)
    seen.add(meta.symbol)
    const px = cm[si]
    if (valM[si] !== true || px === undefined || !Number.isFinite(px) || px <= 0) continue

    const leg = { si, sym: meta.symbol, cluster: meta.cluster, px }
    const pinned = pinnedSymbols?.has(meta.symbol) === true
    if (pinned) {
      const pool = meta.cluster === 'BROAD_INDEX' ? etfPool : corePool
      pool.push({ ...leg, pinned: true })
    }

    const prevPx = c150[si]
    if (val150[si] !== true || prevPx === undefined || !Number.isFinite(prevPx) || prevPx <= 0) continue
    const stats = observed.windowStats[si]
    if (!isValidObservedWindowStats(stats)) continue
    const retBps = relativeBps(px, prevPx)
    if (!Number.isFinite(retBps)) continue

    const quote = observed.quotes[si]
    if (quote !== null && !isValidPositiveQuote(quote)) continue
    const driftBps = quote === null ? null : relativeBps(quote.midPrice, px)
    if (driftBps !== null && (!Number.isFinite(driftBps) || Math.abs(driftBps) > config.maxQuoteToBarDriftBps)) continue

    // Breadth is market evidence. Losing borrow or entering cooldown must not move the median.
    validReturns.push(retBps)
    if (quote === null || driftBps === null) continue
    // Cross-multiply before subtracting nearly equal prices: 23.97 / 24.03 is exactly 25bp.
    if (
      quote.askPrice * (20_000 - config.maxObservedSpreadBps) >
      quote.bidPrice * (20_000 + config.maxObservedSpreadBps)
    )
      continue
    const atrBps = atr[si]
    if (atrBps === undefined || !Number.isFinite(atrBps) || atrBps <= 0) continue

    const direction = Math.sign(retBps)
    if (direction * driftBps < -config.maxAdverseQuoteDriftBps) continue
    const reversalLimit = Math.max(config.maxRecentReversalAbsBps, config.maxRecentReversalFraction * Math.abs(retBps))
    if (stats.retRecentBps !== null && direction * stats.retRecentBps < -reversalLimit) continue
    if (stats.windowVwap !== null && direction * relativeBps(px, stats.windowVwap) < -config.maxAdverseVwapOffsetBps)
      continue
    // A flat ETF can veto the basket. Prefer its LONG side when usable; otherwise its
    // evidence depends on confirming SHORT eligibility just like a falling benchmark.
    const eligible = (side: XenonOrderSide) =>
      pinned || eligibleCandidate === undefined || eligibleCandidate(meta.symbol, side) === true
    const long = direction >= 0 && quote.askNotionalUsd >= config.minObservedSideTobUsd && eligible('LONG')
    const short = !long && direction <= 0 && quote.bidNotionalUsd >= config.minObservedSideTobUsd && eligible('SHORT')
    if (!long && !short) continue
    const dv = dvol[si]
    const opportunity = {
      ...leg,
      retBps,
      atrBps,
      dvolUsd: dv !== undefined && Number.isFinite(dv) && dv > 0 ? dv : 0,
      windowDollarVolumeUsd: stats.windowDollarVolumeUsd,
      pathEfficiency: stats.pathEfficiency,
      spreadBps: quote.spreadBps,
      sideTobUsd: long ? quote.askNotionalUsd : quote.bidNotionalUsd,
    }
    // A filled ETF retains its measured benchmark return, not a second entry or a new borrow requirement.
    if (meta.cluster === 'BROAD_INDEX') benchmarks.push({ ...opportunity, needsBorrow: short && !pinned })
    if (!pinned) opportunities.push(opportunity)
  }

  if (validReturns.length < config.minValidUniverseSymbols) return emptySelection(null, null)
  const benchmarkVwapDirection = deriveObservedBenchmarkVwapDirection(observed.benchmarkSessionVwap)
  const universeMedianRetBps = medianFinite(validReturns)
  if (!Number.isFinite(universeMedianRetBps)) return emptySelection(null, null, [], benchmarkVwapDirection)
  const benchmark = benchmarks.sort(compareBenchmarks)[0]
  const rqBps = benchmark?.retBps ?? universeMedianRetBps
  const rqBenchmarkAtr10Bps = benchmark?.atrBps ?? null
  const minBenchBps = Math.max(policy.p2MidMinReturnBps, config.minBenchmarkReturnBps)
  const side = rqBps > 0 ? 1 : -1
  // Resolve the provisional benchmark and possible substitutes before trusting a veto or fallback.
  const shortEligibilitySymbols: string[] = []
  if (benchmark?.needsBorrow === true) {
    for (const row of benchmarks) {
      if (pinnedSymbols?.has(row.sym) === true) break
      if (row.needsBorrow) shortEligibilitySymbols.push(row.sym)
    }
  }
  const admitted =
    benchmarkVwapDirection.side === side && Math.abs(rqBps) >= minBenchBps && universeMedianRetBps * side >= 0
  const possibleShortFallback =
    benchmarkVwapDirection.side === -1 &&
    shortEligibilitySymbols.length > 0 &&
    universeMedianRetBps <= 0 &&
    (universeMedianRetBps <= -minBenchBps || benchmarks.some((row) => row.retBps <= -minBenchBps))
  if (!admitted && !possibleShortFallback) {
    return emptySelection(rqBps, rqBenchmarkAtr10Bps, shortEligibilitySymbols, benchmarkVwapDirection)
  }

  const pinnedClusters = new Set(corePool.map((leg) => leg.cluster))
  const logDenom = Math.log1p(config.liqRefMultiple)
  for (const { si, sym, cluster, px, retBps, atrBps, pathEfficiency, spreadBps, sideTobUsd } of opportunities) {
    const netRet30Bps = side * retBps - 2 * spreadBps
    if (netRet30Bps < config.minNetSignalBps) continue
    const volBps = Math.max(atrBps, 50)
    const volNormNetSignal = netRet30Bps / volBps
    if (volNormNetSignal < config.minVolNormNetSignal) continue

    const etf = cluster === 'BROAD_INDEX'
    const relativeStrength = etf ? 0 : side * (retBps - universeMedianRetBps)
    if (relativeStrength < 0) continue
    const effFactor = 0.5 + 0.5 * clip(pathEfficiency, 0, 1)
    const liqFactor = clip(Math.log1p(sideTobUsd / policy.minOrderNotionalUsd) / logDenom, 0.35, 1.0)
    const score = (volNormNetSignal + 0.5 * (relativeStrength / volBps)) * effFactor * liqFactor
    if (!Number.isFinite(score) || score <= 0) continue

    if (side < 0 && !etf && !pinnedClusters.has(cluster)) shortEligibilitySymbols.push(sym)
    const pool = etf ? etfPool : corePool
    pool.push({ si, sym, cluster, px, score, netRet30Bps, spreadBps, sideTobUsd, pinned: false })
  }

  if (!admitted) return emptySelection(rqBps, rqBenchmarkAtr10Bps, shortEligibilitySymbols, benchmarkVwapDirection)
  const coreLegs: XenonObservedRankedCandidate[] = []
  const clusterCounts = new Map<XenonCluster, number>()
  for (const candidate of corePool.sort(compareRankedCandidates)) {
    if (coreLegs.length >= config.maxCoreLegs) break
    const count = clusterCounts.get(candidate.cluster) ?? 0
    if (count >= config.maxCoreLegsPerCluster) continue
    coreLegs.push(candidate)
    clusterCounts.set(candidate.cluster, count + 1)
  }
  const etfLegs = etfPool.sort(compareRankedCandidates).slice(0, config.maxEtfLegs)
  const netSignalBpsBySymbol = new Map<string, number>()
  for (const leg of [...coreLegs, ...etfLegs]) {
    if (!leg.pinned) netSignalBpsBySymbol.set(leg.sym, side * leg.netRet30Bps)
  }

  return {
    rqBps,
    rqBenchmarkAtr10Bps,
    side,
    coreLegs,
    etfLegs,
    shortEligibilitySymbols,
    netSignalBpsBySymbol,
    benchmarkVwapDirection,
  }
}
