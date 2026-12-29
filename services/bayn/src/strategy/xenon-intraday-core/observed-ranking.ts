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

export interface XenonObservedRankedCandidate {
  readonly si: number
  readonly sym: string
  readonly cluster: XenonCluster
  readonly px: number
  readonly score: number
  readonly netRet30Bps: number
  readonly spreadBps: number
  readonly sideTobUsd: number
  readonly pinned: boolean
}

export interface XenonObservedP2Selection {
  readonly rqBps: number | null
  readonly rqBenchmarkAtr10Bps: number | null
  readonly side: 1 | -1 | null
  readonly coreLegs: readonly XenonObservedRankedCandidate[]
  readonly etfLegs: readonly XenonObservedRankedCandidate[]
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
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
  if (b.score !== a.score) return b.score - a.score
  if (b.netRet30Bps !== a.netRet30Bps) return b.netRet30Bps - a.netRet30Bps
  if (a.spreadBps !== b.spreadBps) return a.spreadBps - b.spreadBps
  if (b.sideTobUsd !== a.sideTobUsd) return b.sideTobUsd - a.sideTobUsd
  return a.si - b.si
}

const emptySelection = (rqBps: number | null, rqBenchmarkAtr10Bps: number | null): XenonObservedP2Selection => ({
  rqBps,
  rqBenchmarkAtr10Bps,
  side: null,
  coreLegs: [],
  etfLegs: [],
  netSignalBpsBySymbol: new Map(),
})

/**
 * Pure, causal, zero-frozen-metadata P2 ranking across the approved universe using only
 * timestamped OHLCV bar statistics and real current quote spread/size.
 */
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

  const candidateSymbolSet = new Set(policy.candidateSymbols)
  const validReturns: number[] = []
  const ret30ByIndex = Array.from({ length: nSym }, (): number => Number.NaN)
  for (let si = 0; si < nSym; si++) {
    const meta = symbols[si]
    const px = cm[si]
    const prevPx = c150[si]
    const stats = observed.windowStats[si]
    if (meta === undefined || meta.candidateSymbol === false || !candidateSymbolSet.has(meta.symbol)) continue
    if (valM[si] !== true || val150[si] !== true) continue
    if (px === undefined || prevPx === undefined || !Number.isFinite(px) || !Number.isFinite(prevPx)) continue
    if (px <= 0 || prevPx <= 0) continue
    if (!isValidObservedWindowStats(stats)) continue
    const rawQuote = observed.quotes[si]
    if (rawQuote !== null && rawQuote !== undefined) {
      if (!isValidPositiveQuote(rawQuote)) continue
      const quoteBarRetBps = (rawQuote.midPrice / px - 1) * 1e4
      if (!Number.isFinite(quoteBarRetBps)) continue
      if (Math.abs(quoteBarRetBps) > OBSERVED_P2_RANKING_CONFIG.maxQuoteToBarDriftBps) continue
    }
    const ret = (px / prevPx - 1) * 1e4
    if (!Number.isFinite(ret)) continue
    ret30ByIndex[si] = ret
    validReturns.push(ret)
  }

  if (validReturns.length < OBSERVED_P2_RANKING_CONFIG.minValidUniverseSymbols) {
    return emptySelection(null, null)
  }
  const universeMedianRetBps = medianFinite(validReturns)
  if (!Number.isFinite(universeMedianRetBps)) {
    return emptySelection(null, null)
  }

  const benchCands: {
    readonly si: number
    readonly spreadBps: number
    readonly dvolUsd: number
    readonly winDvUsd: number
    readonly retBps: number
    readonly atrBps: number | null
  }[] = []
  for (let si = 0; si < nSym; si++) {
    const meta = symbols[si]
    const retBps = ret30ByIndex[si]
    const px = cm[si]
    if (
      meta === undefined ||
      meta.cluster !== 'BROAD_INDEX' ||
      meta.candidateSymbol === false ||
      !candidateSymbolSet.has(meta.symbol)
    ) {
      continue
    }
    if (retBps === undefined || !Number.isFinite(retBps)) continue
    if (px === undefined || !Number.isFinite(px) || px <= 0) continue
    const q = observed.quotes[si]
    if (!isValidPositiveQuote(q)) continue
    if (q.spreadBps > OBSERVED_P2_RANKING_CONFIG.maxObservedSpreadBps) continue
    const benchSideTobUsd =
      retBps > 0 ? q.askNotionalUsd : retBps < 0 ? q.bidNotionalUsd : Math.min(q.bidNotionalUsd, q.askNotionalUsd)
    if (benchSideTobUsd < OBSERVED_P2_RANKING_CONFIG.minObservedSideTobUsd) continue
    const quoteBarRetBps = (q.midPrice / px - 1) * 1e4
    if (!Number.isFinite(quoteBarRetBps)) continue
    if (Math.abs(quoteBarRetBps) > OBSERVED_P2_RANKING_CONFIG.maxQuoteToBarDriftBps) continue
    if (retBps !== 0 && Math.sign(retBps) * quoteBarRetBps < -OBSERVED_P2_RANKING_CONFIG.maxAdverseQuoteDriftBps) {
      continue
    }
    const dvRaw = dvol[si]
    const stats = observed.windowStats[si]
    if (!isValidObservedWindowStats(stats)) continue
    const atrVal = atr[si]
    benchCands.push({
      si,
      spreadBps: q.spreadBps,
      dvolUsd: dvRaw !== undefined && Number.isFinite(dvRaw) && dvRaw > 0 ? dvRaw : 0,
      winDvUsd: stats.windowDollarVolumeUsd,
      retBps,
      atrBps: atrVal !== undefined && Number.isFinite(atrVal) && atrVal > 0 ? atrVal : null,
    })
  }
  benchCands.sort((a, b) => {
    if (a.spreadBps !== b.spreadBps) return a.spreadBps - b.spreadBps
    if (b.dvolUsd !== a.dvolUsd) return b.dvolUsd - a.dvolUsd
    if (b.winDvUsd !== a.winDvUsd) return b.winDvUsd - a.winDvUsd
    return a.si - b.si
  })

  const topBench = benchCands[0]
  const rqBps = topBench !== undefined ? topBench.retBps : universeMedianRetBps
  const rqBenchmarkAtr10Bps = topBench !== undefined ? topBench.atrBps : null

  const minBenchBps = Math.max(policy.p2MidMinReturnBps, OBSERVED_P2_RANKING_CONFIG.minBenchmarkReturnBps)
  if (!Number.isFinite(rqBps) || Math.abs(rqBps) < minBenchBps) {
    return emptySelection(rqBps, rqBenchmarkAtr10Bps)
  }

  const side: 1 | -1 = rqBps > 0 ? 1 : -1
  if (universeMedianRetBps * side < 0) {
    return emptySelection(rqBps, rqBenchmarkAtr10Bps)
  }
  const orderSide: XenonOrderSide = side > 0 ? 'LONG' : 'SHORT'

  const corePool: XenonObservedRankedCandidate[] = []
  const etfPool: XenonObservedRankedCandidate[] = []
  const logDenom = Math.log1p(OBSERVED_P2_RANKING_CONFIG.liqRefMultiple)

  for (let si = 0; si < nSym; si++) {
    const meta = symbols[si]
    if (meta === undefined || meta.candidateSymbol === false || !candidateSymbolSet.has(meta.symbol)) continue
    if (valM[si] !== true) continue
    const px = cm[si]
    if (px === undefined || !Number.isFinite(px) || px <= 0) continue

    const isPinned = pinnedSymbols?.has(meta.symbol) === true
    const rawQuote = observed.quotes[si]
    const validQuote = isValidPositiveQuote(rawQuote) ? rawQuote : null
    const rawStats = observed.windowStats[si]
    const stats = rawStats !== null && rawStats !== undefined ? rawStats : null
    const rawRet30 = ret30ByIndex[si]

    if (isPinned) {
      const sideTobUsd = validQuote === null ? 0 : side > 0 ? validQuote.askNotionalUsd : validQuote.bidNotionalUsd
      const spreadBps = validQuote === null ? 0 : validQuote.spreadBps
      const dirRet30Bps = rawRet30 !== undefined && Number.isFinite(rawRet30) ? side * rawRet30 : side * rqBps
      const netRet30Bps = dirRet30Bps - 2 * spreadBps
      const candidate: XenonObservedRankedCandidate = {
        si,
        sym: meta.symbol,
        cluster: meta.cluster,
        px,
        score: Number.POSITIVE_INFINITY,
        netRet30Bps,
        spreadBps,
        sideTobUsd,
        pinned: true,
      }
      if (meta.cluster === 'BROAD_INDEX') etfPool.push(candidate)
      else corePool.push(candidate)
      continue
    }

    if (eligibleCandidate !== undefined && !eligibleCandidate(meta.symbol, orderSide)) continue
    if (rawRet30 === undefined || !Number.isFinite(rawRet30)) continue
    if (validQuote === null) continue
    if (!isValidObservedWindowStats(stats)) continue

    const sideTobUsd = side > 0 ? validQuote.askNotionalUsd : validQuote.bidNotionalUsd
    if (validQuote.spreadBps > OBSERVED_P2_RANKING_CONFIG.maxObservedSpreadBps) continue
    if (sideTobUsd < OBSERVED_P2_RANKING_CONFIG.minObservedSideTobUsd) continue

    const quoteBarRetBps = (validQuote.midPrice / px - 1) * 1e4
    if (!Number.isFinite(quoteBarRetBps)) continue
    if (Math.abs(quoteBarRetBps) > OBSERVED_P2_RANKING_CONFIG.maxQuoteToBarDriftBps) continue
    if (side * quoteBarRetBps < -OBSERVED_P2_RANKING_CONFIG.maxAdverseQuoteDriftBps) continue

    const dirRet30Bps = side * rawRet30
    if (dirRet30Bps <= 0) continue
    const netRet30Bps = dirRet30Bps - 2 * validQuote.spreadBps
    if (netRet30Bps < OBSERVED_P2_RANKING_CONFIG.minNetSignalBps) continue

    const atrRaw = atr[si]
    if (atrRaw === undefined || !Number.isFinite(atrRaw) || atrRaw <= 0) continue
    const volBps = Math.max(atrRaw, 50)
    const volNormNetSignal = netRet30Bps / volBps
    if (volNormNetSignal < OBSERVED_P2_RANKING_CONFIG.minVolNormNetSignal) continue

    if (stats.retRecentBps !== null) {
      const maxAllowedReversal = Math.max(
        OBSERVED_P2_RANKING_CONFIG.maxRecentReversalAbsBps,
        OBSERVED_P2_RANKING_CONFIG.maxRecentReversalFraction * dirRet30Bps,
      )
      if (side * stats.retRecentBps < -maxAllowedReversal) continue
    }

    if (stats.windowVwap !== null) {
      const vwapOffsetBps = side * ((px / stats.windowVwap - 1) * 1e4)
      if (vwapOffsetBps < -OBSERVED_P2_RANKING_CONFIG.maxAdverseVwapOffsetBps) continue
    }

    const relRet30Bps = dirRet30Bps - side * universeMedianRetBps
    if (meta.cluster !== 'BROAD_INDEX' && relRet30Bps < 0) continue

    const rsVolNorm = meta.cluster === 'BROAD_INDEX' ? 0 : Math.max(0, relRet30Bps / volBps)
    const eff = clip(stats.pathEfficiency, 0, 1)
    const effFactor = 0.5 + 0.5 * eff
    const liqFactor = clip(Math.log1p(sideTobUsd / policy.minOrderNotionalUsd) / logDenom, 0.35, 1.0)
    const score = (volNormNetSignal + 0.5 * rsVolNorm) * effFactor * liqFactor
    if (!Number.isFinite(score) || score <= 0) continue

    const candidate: XenonObservedRankedCandidate = {
      si,
      sym: meta.symbol,
      cluster: meta.cluster,
      px,
      score,
      netRet30Bps,
      spreadBps: validQuote.spreadBps,
      sideTobUsd,
      pinned: false,
    }
    if (meta.cluster === 'BROAD_INDEX') etfPool.push(candidate)
    else corePool.push(candidate)
  }

  corePool.sort(compareRankedCandidates)
  etfPool.sort(compareRankedCandidates)

  const coreLegs: XenonObservedRankedCandidate[] = []
  const clusterCounts = new Map<XenonCluster, number>()
  for (const candidate of corePool) {
    if (!candidate.pinned) continue
    if (coreLegs.length >= OBSERVED_P2_RANKING_CONFIG.maxCoreLegs) break
    coreLegs.push(candidate)
    clusterCounts.set(candidate.cluster, (clusterCounts.get(candidate.cluster) ?? 0) + 1)
  }
  for (const candidate of corePool) {
    if (candidate.pinned) continue
    if (coreLegs.length >= OBSERVED_P2_RANKING_CONFIG.maxCoreLegs) break
    const count = clusterCounts.get(candidate.cluster) ?? 0
    if (count >= OBSERVED_P2_RANKING_CONFIG.maxCoreLegsPerCluster) continue
    coreLegs.push(candidate)
    clusterCounts.set(candidate.cluster, count + 1)
  }

  const etfLegs = etfPool.slice(0, OBSERVED_P2_RANKING_CONFIG.maxEtfLegs)
  const netSignalBpsBySymbol = new Map<string, number>()
  for (const leg of coreLegs) {
    netSignalBpsBySymbol.set(leg.sym, side * leg.netRet30Bps)
  }
  for (const leg of etfLegs) {
    netSignalBpsBySymbol.set(leg.sym, side * leg.netRet30Bps)
  }

  return {
    rqBps,
    rqBenchmarkAtr10Bps,
    side,
    coreLegs,
    etfLegs,
    netSignalBpsBySymbol,
  }
}
