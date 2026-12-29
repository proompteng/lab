import type { XenonIntradayCorePolicy } from './policy'
import type { XenonCluster, XenonOrderSide, XenonSymbolMeta } from './signals'

export const OBSERVED_P2_RANKING_CONFIG = Object.freeze({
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
): XenonObservedP2Selection => ({
  rqBps,
  rqBenchmarkAtr10Bps,
  side: null,
  coreLegs: [],
  etfLegs: [],
  shortEligibilitySymbols,
  netSignalBpsBySymbol: new Map(),
})

const relativeBps = (price: number, reference: number) => (price * 10_000) / reference - 10_000

const compareBenchmarks = (a: ObservedOpportunity, b: ObservedOpportunity) =>
  a.spreadBps - b.spreadBps || b.dvolUsd - a.dvolUsd || b.windowDollarVolumeUsd - a.windowDollarVolumeUsd || a.si - b.si

export interface XenonObservedP2CounterDirectionResult {
  readonly qualified: boolean
  readonly reason:
    | 'invalid-inputs'
    | 'unknown-symbol'
    | 'insufficient-valid-universe'
    | 'weak-benchmark-return'
    | 'direction-not-counter'
    | 'breadth-not-aligned'
    | 'target-not-qualified'
    | null
  readonly rqBps: number | null
  readonly rqBenchmarkAtr10Bps: number | null
  readonly universeMedianRetBps: number | null
  readonly counterSide: 1 | -1
  readonly candidate: Extract<XenonObservedRankedCandidate, { readonly pinned: false }> | null
}

type ScoredObservedCandidate = Extract<XenonObservedRankedCandidate, { readonly pinned: false }>

interface AnalyzedObservedP2Universe {
  readonly status: 'invalid-inputs' | 'insufficient-valid-universe' | 'evaluated'
  readonly rqBps: number | null
  readonly rqBenchmarkAtr10Bps: number | null
  readonly universeMedianRetBps: number | null
  readonly side: 1 | -1 | null
  readonly minBenchBps: number
  readonly admitted: boolean
  readonly possibleShortFallback: boolean
  readonly shortEligibilitySymbols: string[]
  readonly corePool: XenonObservedRankedCandidate[]
  readonly etfPool: XenonObservedRankedCandidate[]
  readonly scoredBySymbol: Map<string, ScoredObservedCandidate>
}

const analyzeObservedP2Universe = (input: {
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
}): AnalyzedObservedP2Universe => {
  const { policy, symbols, cm, c150, valM, val150, atr, dvol, observed, eligibleCandidate, pinnedSymbols } = input
  const nSym = symbols.length
  const config = OBSERVED_P2_RANKING_CONFIG
  const minBenchBps = Math.max(policy.p2MidMinReturnBps, config.minBenchmarkReturnBps)
  const corePool: XenonObservedRankedCandidate[] = []
  const etfPool: XenonObservedRankedCandidate[] = []
  const shortEligibilitySymbols: string[] = []
  const scoredBySymbol = new Map<string, ScoredObservedCandidate>()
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
    return {
      status: 'invalid-inputs',
      rqBps: null,
      rqBenchmarkAtr10Bps: null,
      universeMedianRetBps: null,
      side: null,
      minBenchBps,
      admitted: false,
      possibleShortFallback: false,
      shortEligibilitySymbols,
      corePool,
      etfPool,
      scoredBySymbol,
    }
  }

  const approved = new Set(policy.candidateSymbols)
  const seen = new Set<string>()
  const validReturns: number[] = []
  const benchmarks: (ObservedOpportunity & { readonly needsBorrow: boolean })[] = []
  const opportunities: ObservedOpportunity[] = []

  for (const [si, meta] of symbols.entries()) {
    if (meta.candidateSymbol === false || !approved.has(meta.symbol)) continue
    if (seen.has(meta.symbol)) {
      return {
        status: 'invalid-inputs',
        rqBps: null,
        rqBenchmarkAtr10Bps: null,
        universeMedianRetBps: null,
        side: null,
        minBenchBps,
        admitted: false,
        possibleShortFallback: false,
        shortEligibilitySymbols,
        corePool,
        etfPool,
        scoredBySymbol,
      }
    }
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

  if (validReturns.length < config.minValidUniverseSymbols) {
    return {
      status: 'insufficient-valid-universe',
      rqBps: null,
      rqBenchmarkAtr10Bps: null,
      universeMedianRetBps: null,
      side: null,
      minBenchBps,
      admitted: false,
      possibleShortFallback: false,
      shortEligibilitySymbols,
      corePool,
      etfPool,
      scoredBySymbol,
    }
  }
  const universeMedianRetBps = medianFinite(validReturns)
  if (!Number.isFinite(universeMedianRetBps)) {
    return {
      status: 'insufficient-valid-universe',
      rqBps: null,
      rqBenchmarkAtr10Bps: null,
      universeMedianRetBps: null,
      side: null,
      minBenchBps,
      admitted: false,
      possibleShortFallback: false,
      shortEligibilitySymbols,
      corePool,
      etfPool,
      scoredBySymbol,
    }
  }
  const benchmark = benchmarks.sort(compareBenchmarks)[0]
  const rqBps = benchmark?.retBps ?? universeMedianRetBps
  const rqBenchmarkAtr10Bps = benchmark?.atrBps ?? null
  const side: 1 | -1 = rqBps > 0 ? 1 : -1
  // Resolve the provisional benchmark and possible substitutes before trusting a veto or fallback.
  if (benchmark?.needsBorrow === true) {
    for (const row of benchmarks) {
      if (pinnedSymbols?.has(row.sym) === true) break
      if (row.needsBorrow) shortEligibilitySymbols.push(row.sym)
    }
  }
  const admitted = Math.abs(rqBps) >= minBenchBps && universeMedianRetBps * side >= 0
  const possibleShortFallback =
    shortEligibilitySymbols.length > 0 &&
    universeMedianRetBps <= 0 &&
    (universeMedianRetBps <= -minBenchBps || benchmarks.some((row) => row.retBps <= -minBenchBps))
  if (!admitted && !possibleShortFallback) {
    return {
      status: 'evaluated',
      rqBps,
      rqBenchmarkAtr10Bps,
      universeMedianRetBps,
      side,
      minBenchBps,
      admitted,
      possibleShortFallback,
      shortEligibilitySymbols,
      corePool,
      etfPool,
      scoredBySymbol,
    }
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
    const candidate: ScoredObservedCandidate = {
      si,
      sym,
      cluster,
      px,
      score,
      netRet30Bps,
      spreadBps,
      sideTobUsd,
      pinned: false,
    }
    scoredBySymbol.set(sym, candidate)
    const pool = etf ? etfPool : corePool
    pool.push(candidate)
  }

  return {
    status: 'evaluated',
    rqBps,
    rqBenchmarkAtr10Bps,
    universeMedianRetBps,
    side,
    minBenchBps,
    admitted,
    possibleShortFallback,
    shortEligibilitySymbols,
    corePool,
    etfPool,
    scoredBySymbol,
  }
}

export const evaluateObservedP2CounterDirectionCandidate = (input: {
  readonly policy: XenonIntradayCorePolicy
  readonly symbols: readonly XenonSymbolMeta[]
  readonly targetSymbol: string
  readonly heldSide: XenonOrderSide
  readonly cm: readonly number[]
  readonly c150: readonly number[]
  readonly valM: readonly boolean[]
  readonly val150: readonly boolean[]
  readonly atr: readonly number[]
  readonly dvol: readonly number[]
  readonly observed: XenonObservedP2Input
}): XenonObservedP2CounterDirectionResult => {
  const { policy, symbols, targetSymbol, heldSide, cm, c150, valM, val150, atr, dvol, observed } = input
  const counterSide: 1 | -1 = heldSide === 'LONG' ? -1 : 1
  if (!policy.candidateSymbols.includes(targetSymbol) || !symbols.some((meta) => meta.symbol === targetSymbol)) {
    return {
      qualified: false,
      reason: 'unknown-symbol',
      rqBps: null,
      rqBenchmarkAtr10Bps: null,
      universeMedianRetBps: null,
      counterSide,
      candidate: null,
    }
  }
  const analyzed = analyzeObservedP2Universe({
    policy,
    symbols,
    cm,
    c150,
    valM,
    val150,
    atr,
    dvol,
    observed,
  })
  if (analyzed.status === 'invalid-inputs' || analyzed.status === 'insufficient-valid-universe') {
    return {
      qualified: false,
      reason: analyzed.status,
      rqBps: analyzed.rqBps,
      rqBenchmarkAtr10Bps: analyzed.rqBenchmarkAtr10Bps,
      universeMedianRetBps: analyzed.universeMedianRetBps,
      counterSide,
      candidate: null,
    }
  }
  if (analyzed.rqBps === null || Math.abs(analyzed.rqBps) < analyzed.minBenchBps) {
    return {
      qualified: false,
      reason: 'weak-benchmark-return',
      rqBps: analyzed.rqBps,
      rqBenchmarkAtr10Bps: analyzed.rqBenchmarkAtr10Bps,
      universeMedianRetBps: analyzed.universeMedianRetBps,
      counterSide,
      candidate: null,
    }
  }
  if (analyzed.side !== counterSide) {
    return {
      qualified: false,
      reason: 'direction-not-counter',
      rqBps: analyzed.rqBps,
      rqBenchmarkAtr10Bps: analyzed.rqBenchmarkAtr10Bps,
      universeMedianRetBps: analyzed.universeMedianRetBps,
      counterSide,
      candidate: null,
    }
  }
  if (analyzed.universeMedianRetBps === null || analyzed.universeMedianRetBps * counterSide < 0) {
    return {
      qualified: false,
      reason: 'breadth-not-aligned',
      rqBps: analyzed.rqBps,
      rqBenchmarkAtr10Bps: analyzed.rqBenchmarkAtr10Bps,
      universeMedianRetBps: analyzed.universeMedianRetBps,
      counterSide,
      candidate: null,
    }
  }
  const candidate = analyzed.scoredBySymbol.get(targetSymbol) ?? null
  if (candidate === null) {
    return {
      qualified: false,
      reason: 'target-not-qualified',
      rqBps: analyzed.rqBps,
      rqBenchmarkAtr10Bps: analyzed.rqBenchmarkAtr10Bps,
      universeMedianRetBps: analyzed.universeMedianRetBps,
      counterSide,
      candidate: null,
    }
  }
  return {
    qualified: true,
    reason: null,
    rqBps: analyzed.rqBps,
    rqBenchmarkAtr10Bps: analyzed.rqBenchmarkAtr10Bps,
    universeMedianRetBps: analyzed.universeMedianRetBps,
    counterSide,
    candidate,
  }
}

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
  const analyzed = analyzeObservedP2Universe(input)
  if (analyzed.status !== 'evaluated') return emptySelection(null, null)
  const {
    rqBps,
    rqBenchmarkAtr10Bps,
    side,
    admitted,
    possibleShortFallback,
    shortEligibilitySymbols,
    corePool,
    etfPool,
  } = analyzed
  if ((!admitted && !possibleShortFallback) || side === null) {
    return emptySelection(rqBps, rqBenchmarkAtr10Bps, shortEligibilitySymbols)
  }
  if (!admitted) return emptySelection(rqBps, rqBenchmarkAtr10Bps, shortEligibilitySymbols)
  const config = OBSERVED_P2_RANKING_CONFIG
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

  return { rqBps, rqBenchmarkAtr10Bps, side, coreLegs, etfLegs, shortEligibilitySymbols, netSignalBpsBySymbol }
}
