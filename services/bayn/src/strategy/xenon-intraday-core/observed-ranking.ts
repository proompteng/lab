import type { XenonIntradayCorePolicy } from './policy'
import type { XenonCluster, XenonOrderSide, XenonSymbolMeta } from './signals'

export const OBSERVED_P2_RANKING_CONFIG = Object.freeze({
  schemaVersion: 'bayn.xenon-observed-p2-residual.v1',
  minValidUniverseSymbols: 4,
  minBenchmarkReturnBps: 10,
  maxObservedSpreadBps: 25,
  minObservedSideTobUsd: 5_000,
  maxQuoteToBarDriftBps: 35,
  maxAdverseQuoteDriftBps: 10,
  minNetSignalBps: 10,
  minNetResidualBps: 10,
  minVolNormNetResidual: 0.05,
  minExposureReturnSessions: 5,
  exposureLookbackSessions: 20,
  minClusterPeers: 2,
  betaShrinkagePriorSumSqBps2: 100_000,
  minMarketBeta: 0.25,
  maxMarketBeta: 2.5,
  minIndustryBeta: 0,
  maxIndustryBeta: 2,
  maxRecentReversalAbsBps: 8,
  maxRecentReversalFraction: 0.25,
  maxAdverseVwapOffsetBps: 5,
  maxCoreLegs: 2,
  maxCoreLegsPerCluster: 1,
  maxEtfLegs: 1,
  liqRefMultiple: 15,
} as const)

export interface XenonObservedResidualEstimate {
  readonly residBps: number
  readonly betaMkt: number
  readonly betaInd: number
}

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
        readonly netResidualBps: number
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
  if (b.netResidualBps !== a.netResidualBps) return b.netResidualBps - a.netResidualBps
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

const shrunkBeta = (xs: readonly number[], ys: readonly number[], minBeta: number, maxBeta: number): number | null => {
  const config = OBSERVED_P2_RANKING_CONFIG
  const px: number[] = []
  const py: number[] = []
  const len = Math.min(xs.length, ys.length)
  for (let i = 0; i < len; i++) {
    const x = xs[i]
    const y = ys[i]
    if (x !== undefined && y !== undefined && Number.isFinite(x) && Number.isFinite(y)) {
      px.push(x)
      py.push(y)
    }
  }
  if (px.length < config.minExposureReturnSessions) return null
  let sumX = 0
  let sumY = 0
  for (let i = 0; i < px.length; i++) {
    sumX += px[i]!
    sumY += py[i]!
  }
  const mx = sumX / px.length
  const my = sumY / px.length
  let sxx = 0
  let sxy = 0
  for (let i = 0; i < px.length; i++) {
    const dx = px[i]! - mx
    const dy = py[i]! - my
    sxx += dx * dx
    sxy += dx * dy
  }
  const tau = config.betaShrinkagePriorSumSqBps2
  return clip((sxy + tau) / (sxx + tau), minBeta, maxBeta)
}

export const computeCausalObservedP2Residuals = (input: {
  readonly symbols: readonly XenonSymbolMeta[]
  readonly approved: ReadonlySet<string>
  readonly retBpsByIndex: readonly (number | null)[]
  readonly dvol: readonly number[]
  readonly histCloses: readonly (readonly number[])[]
}): readonly (XenonObservedResidualEstimate | null)[] => {
  const { symbols, approved, retBpsByIndex, dvol, histCloses } = input
  const nSym = symbols.length
  const out = Array.from({ length: nSym }, (): XenonObservedResidualEstimate | null => null)
  const config = OBSERVED_P2_RANKING_CONFIG
  if (retBpsByIndex.length !== nSym || dvol.length !== nSym) return out
  const tail = histCloses.slice(-config.exposureLookbackSessions)
  if (tail.length < config.minExposureReturnSessions + 1 || tail.some((row) => row.length !== nSym)) return out

  const nDays = tail.length - 1
  const dailyRets: number[][] = Array.from({ length: nDays }, (_, t) => {
    const prevRow = tail[t]!
    const currRow = tail[t + 1]!
    return Array.from({ length: nSym }, (__, si) => {
      const prev = prevRow[si]
      const curr = currRow[si]
      if (
        prev === undefined ||
        curr === undefined ||
        !Number.isFinite(prev) ||
        prev <= 0 ||
        !Number.isFinite(curr) ||
        curr <= 0
      ) {
        return Number.NaN
      }
      const r = relativeBps(curr, prev)
      return Number.isFinite(r) ? r : Number.NaN
    })
  })

  const approvedIndices: number[] = []
  let marketFactorSi: number | null = null
  let bestMarketDvol = -1
  for (let si = 0; si < nSym; si++) {
    const meta = symbols[si]
    if (meta === undefined || meta.candidateSymbol === false || !approved.has(meta.symbol)) continue
    approvedIndices.push(si)
    const ret = retBpsByIndex[si]
    if (meta.cluster === 'BROAD_INDEX' && ret !== null && ret !== undefined && Number.isFinite(ret)) {
      const dv = dvol[si]
      const safeDv = dv !== undefined && Number.isFinite(dv) && dv > 0 ? dv : 0
      if (marketFactorSi === null || safeDv > bestMarketDvol) {
        marketFactorSi = si
        bestMarketDvol = safeDv
      }
    }
  }

  let rMkt: number
  if (marketFactorSi !== null) {
    rMkt = retBpsByIndex[marketFactorSi]!
  } else {
    const validRets: number[] = []
    for (const si of approvedIndices) {
      const r = retBpsByIndex[si]
      if (r !== null && r !== undefined && Number.isFinite(r)) validRets.push(r)
    }
    if (validRets.length < config.minValidUniverseSymbols) return out
    rMkt = medianFinite(validRets)
    if (!Number.isFinite(rMkt)) return out
  }

  const mktDaily = Array.from({ length: nDays }, (_, t) => {
    const row = dailyRets[t]!
    if (marketFactorSi !== null) return row[marketFactorSi] ?? Number.NaN
    const vals: number[] = []
    for (const si of approvedIndices) {
      const v = row[si]
      if (v !== undefined && Number.isFinite(v)) vals.push(v)
    }
    return vals.length >= config.minValidUniverseSymbols ? medianFinite(vals) : Number.NaN
  })

  for (const si of approvedIndices) {
    const meta = symbols[si]!
    const retBps = retBpsByIndex[si]
    if (retBps === null || retBps === undefined || !Number.isFinite(retBps)) continue
    if (marketFactorSi !== null && si === marketFactorSi) {
      out[si] = { residBps: 0, betaMkt: 1, betaInd: 0 }
      continue
    }
    const symDaily = dailyRets.map((row) => row[si] ?? Number.NaN)
    const betaMkt = shrunkBeta(mktDaily, symDaily, config.minMarketBeta, config.maxMarketBeta)
    if (betaMkt === null) continue
    if (meta.cluster === 'BROAD_INDEX') {
      const residBps = retBps - betaMkt * rMkt
      if (Number.isFinite(residBps)) out[si] = { residBps, betaMkt, betaInd: 0 }
      continue
    }
    const peers: number[] = []
    for (const j of approvedIndices) {
      if (j === si || symbols[j]!.cluster !== meta.cluster) continue
      const pr = retBpsByIndex[j]
      if (pr !== null && pr !== undefined && Number.isFinite(pr)) peers.push(j)
    }
    if (peers.length < config.minClusterPeers) {
      const residBps = retBps - betaMkt * rMkt
      if (Number.isFinite(residBps)) out[si] = { residBps, betaMkt, betaInd: 0 }
      continue
    }
    const rInd = medianFinite(peers.map((j) => retBpsByIndex[j]!))
    if (!Number.isFinite(rInd)) continue
    const peerDaily = Array.from({ length: nDays }, (_, t) => {
      const row = dailyRets[t]!
      const vals: number[] = []
      for (const j of peers) {
        const v = row[j]
        if (v !== undefined && Number.isFinite(v)) vals.push(v)
      }
      return vals.length >= config.minClusterPeers ? medianFinite(vals) : Number.NaN
    })
    const betaIndMkt = shrunkBeta(mktDaily, peerDaily, config.minMarketBeta, config.maxMarketBeta)
    if (betaIndMkt === null) continue
    const fIndDaily = peerDaily.map((p, t) => p - betaIndMkt * mktDaily[t]!)
    const e1Daily = symDaily.map((s, t) => s - betaMkt * mktDaily[t]!)
    const betaInd = shrunkBeta(fIndDaily, e1Daily, config.minIndustryBeta, config.maxIndustryBeta)
    if (betaInd === null) continue
    const fIndPerp = rInd - betaIndMkt * rMkt
    const residBps = retBps - (betaMkt * rMkt + betaInd * fIndPerp)
    if (Number.isFinite(residBps)) out[si] = { residBps, betaMkt, betaInd }
  }

  return out
}

export const observedP2ContinuationRejection = (input: {
  readonly symbol: string
  readonly side: XenonOrderSide
  readonly startClose: number | undefined
  readonly endClose: number | undefined
  readonly quote: XenonObservedQuote | null | undefined
  readonly windowStats: XenonObservedBarWindowStats | null | undefined
  readonly atrBps: number | undefined
  readonly residBps: number | undefined
}): string | undefined => {
  const { symbol, side, startClose, endClose, quote, windowStats, atrBps, residBps } = input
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
  if (residBps === undefined || !Number.isFinite(residBps)) {
    return `Xenon target ${symbol} lacks valid residual evidence during grace`
  }
  const netResidualBps = sideSign * residBps - 2 * quote.spreadBps
  if (!Number.isFinite(netResidualBps) || netResidualBps < config.minNetResidualBps) {
    return `Xenon target ${symbol} no longer confirms the ${config.minNetResidualBps}bp net residual signal during grace`
  }
  const volNormNetResidual = netResidualBps / Math.max(atrBps, 50)
  if (!Number.isFinite(volNormNetResidual) || volNormNetResidual < config.minVolNormNetResidual) {
    return `Xenon target ${symbol} net residual falls below volatility floor during grace`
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
  readonly histCloses: readonly (readonly number[])[]
  readonly observed: XenonObservedP2Input
  readonly eligibleCandidate?: (symbol: string, side: XenonOrderSide) => boolean
  readonly pinnedSymbols?: ReadonlySet<string>
}): XenonObservedP2Selection => {
  const { policy, symbols, cm, c150, valM, val150, atr, dvol, histCloses, observed, eligibleCandidate, pinnedSymbols } =
    input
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
  const retBpsByIndex = Array.from({ length: nSym }, (): number | null => null)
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
    retBpsByIndex[si] = retBps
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
  const universeMedianRetBps = medianFinite(validReturns)
  if (!Number.isFinite(universeMedianRetBps)) return emptySelection(null, null)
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
  const admitted = Math.abs(rqBps) >= minBenchBps && universeMedianRetBps * side >= 0
  const possibleShortFallback =
    shortEligibilitySymbols.length > 0 &&
    universeMedianRetBps <= 0 &&
    (universeMedianRetBps <= -minBenchBps || benchmarks.some((row) => row.retBps <= -minBenchBps))
  if (!admitted && !possibleShortFallback) {
    return emptySelection(rqBps, rqBenchmarkAtr10Bps, shortEligibilitySymbols)
  }

  const residuals = computeCausalObservedP2Residuals({ symbols, approved, retBpsByIndex, dvol, histCloses })
  const pinnedClusters = new Set(corePool.map((leg) => leg.cluster))
  const logDenom = Math.log1p(config.liqRefMultiple)
  for (const { si, sym, cluster, px, retBps, atrBps, pathEfficiency, spreadBps, sideTobUsd } of opportunities) {
    const netRet30Bps = side * retBps - 2 * spreadBps
    if (netRet30Bps < config.minNetSignalBps) continue
    const resid = residuals[si]
    if (resid === null || resid === undefined || !Number.isFinite(resid.residBps)) continue
    const netResidualBps = side * resid.residBps - 2 * spreadBps
    if (!Number.isFinite(netResidualBps) || netResidualBps < config.minNetResidualBps) continue
    const volBps = Math.max(atrBps, 50)
    const volNormNetResidual = netResidualBps / volBps
    if (!Number.isFinite(volNormNetResidual) || volNormNetResidual < config.minVolNormNetResidual) continue

    const etf = cluster === 'BROAD_INDEX'
    const effFactor = 0.5 + 0.5 * clip(pathEfficiency, 0, 1)
    const liqFactor = clip(Math.log1p(sideTobUsd / policy.minOrderNotionalUsd) / logDenom, 0.35, 1.0)
    const score = volNormNetResidual * effFactor * liqFactor
    if (!Number.isFinite(score) || score <= 0) continue

    if (side < 0 && !etf && !pinnedClusters.has(cluster)) shortEligibilitySymbols.push(sym)
    const pool = etf ? etfPool : corePool
    pool.push({ si, sym, cluster, px, score, netRet30Bps, netResidualBps, spreadBps, sideTobUsd, pinned: false })
  }

  if (!admitted) return emptySelection(rqBps, rqBenchmarkAtr10Bps, shortEligibilitySymbols)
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
    if (!leg.pinned) netSignalBpsBySymbol.set(leg.sym, side * leg.netResidualBps)
  }

  return { rqBps, rqBenchmarkAtr10Bps, side, coreLegs, etfLegs, shortEligibilitySymbols, netSignalBpsBySymbol }
}
