import { Result } from 'effect'

import { scaledNumber } from '../execution-model/fixed-point'
import type { XenonIntradayCorePolicy } from './policy'
import type { XenonCluster, XenonOpenPosition, XenonOrderSide, XenonSymbolMeta } from './signals'

export type XenonExposurePreference = <T extends { readonly sym: string }>(
  slots: readonly { readonly leader: T; readonly alternatives: readonly T[] }[],
  side: XenonOrderSide,
  held: readonly Pick<XenonOpenPosition, 'symbol' | 'side'>[],
) => readonly T[]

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
  readonly prevPx: number
  readonly retBps: number
  readonly atrBps: number
  readonly dvolUsd: number
  readonly windowDollarVolumeUsd: number
  readonly pathEfficiency: number
  readonly quote: Pick<XenonObservedQuote, 'bidPrice' | 'askPrice' | 'spreadBps'>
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
  readonly rankedCoreCandidates: readonly XenonObservedRankedCandidate[]
  readonly rankedEtfCandidates: readonly XenonObservedRankedCandidate[]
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
  const expectedSpreadBps = exactSpreadBps(quote.bidPrice, quote.askPrice)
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
  rankedCoreCandidates: [],
  rankedEtfCandidates: [],
  shortEligibilitySymbols,
  netSignalBpsBySymbol: new Map(),
})

const OBSERVED_PRICE_SCALE = 1_000_000_000
const OBSERVED_PRICE_SCALE_BIG = 1_000_000_000n
const OBSERVED_PRICE_SCALE_SQ_BIG = OBSERVED_PRICE_SCALE_BIG * OBSERVED_PRICE_SCALE_BIG

const scalePositive = (value: number): bigint | null => {
  if (!Number.isFinite(value) || value <= 0) return null
  const scaled = scaledNumber(value, 'observed price', OBSERVED_PRICE_SCALE)
  return Result.isSuccess(scaled) && scaled.success > 0n ? scaled.success : null
}

const relativeBps = (price: number, reference: number): number => {
  const p = scalePositive(price)
  const r = scalePositive(reference)
  if (p !== null && r !== null) return (Number(p - r) * 10_000) / Number(r)
  return (price * 10_000) / reference - 10_000
}

export const exactSpreadBps = (bidPrice: number, askPrice: number): number => {
  const bid = scalePositive(bidPrice)
  const ask = scalePositive(askPrice)
  if (bid !== null && ask !== null) {
    const sum = bid + ask
    if (sum > 0n) return (Number(ask - bid) * 20_000) / Number(sum)
  }
  const mid = 0.5 * (bidPrice + askPrice)
  return ((askPrice - bidPrice) / mid) * 10_000
}

const exactQuoteMidDriftBps = (bidPrice: number, askPrice: number, refClose: number): number => {
  const bid = scalePositive(bidPrice)
  const ask = scalePositive(askPrice)
  const ref = scalePositive(refClose)
  if (bid !== null && ask !== null && ref !== null) {
    const denom = 2n * ref
    return (Number(bid + ask - denom) * 10_000) / Number(denom)
  }
  return relativeBps(0.5 * (bidPrice + askPrice), refClose)
}

const exceedsObservedAbsDrift = (
  quote: Pick<XenonObservedQuote, 'bidPrice' | 'askPrice' | 'midPrice'>,
  refClose: number,
  maxBps: number,
): boolean => {
  const bid = scalePositive(quote.bidPrice)
  const ask = scalePositive(quote.askPrice)
  const ref = scalePositive(refClose)
  if (bid !== null && ask !== null && ref !== null) {
    const diff = bid + ask - 2n * ref
    const absDiff = diff < 0n ? -diff : diff
    return absDiff * 10_000n > 2n * ref * BigInt(maxBps)
  }
  const driftBps = relativeBps(quote.midPrice, refClose)
  return !Number.isFinite(driftBps) || Math.abs(driftBps) > maxBps
}

const exceedsObservedAdverseDrift = (
  quote: Pick<XenonObservedQuote, 'bidPrice' | 'askPrice' | 'midPrice'>,
  refClose: number,
  sideSign: 1 | -1,
  maxBps: number,
): boolean => {
  const bid = scalePositive(quote.bidPrice)
  const ask = scalePositive(quote.askPrice)
  const ref = scalePositive(refClose)
  if (bid !== null && ask !== null && ref !== null) {
    const signedDiff = BigInt(sideSign) * (bid + ask - 2n * ref)
    return signedDiff * 10_000n < -2n * ref * BigInt(maxBps)
  }
  const driftBps = relativeBps(quote.midPrice, refClose)
  return !Number.isFinite(driftBps) || sideSign * driftBps < -maxBps
}

const exactNetSignalRational = (
  sideSign: 1 | -1,
  startClose: number,
  endClose: number,
  bidPrice: number,
  askPrice: number,
): { readonly num: bigint; readonly den: bigint } | null => {
  const start = scalePositive(startClose)
  const end = scalePositive(endClose)
  const bid = scalePositive(bidPrice)
  const ask = scalePositive(askPrice)
  if (start === null || end === null || bid === null || ask === null) return null
  const sum = bid + ask
  const den = start * sum
  const num = BigInt(sideSign) * 10_000n * (end - start) * sum - 40_000n * (ask - bid) * start
  return { num, den }
}

const meetsObservedNetSignalFloor = (
  sideSign: 1 | -1,
  startClose: number,
  endClose: number,
  quote: Pick<XenonObservedQuote, 'bidPrice' | 'askPrice' | 'spreadBps'>,
  minNetBps: number,
): boolean => {
  const rat = exactNetSignalRational(sideSign, startClose, endClose, quote.bidPrice, quote.askPrice)
  if (rat !== null) return rat.num >= BigInt(minNetBps) * rat.den
  const net = sideSign * relativeBps(endClose, startClose) - 2 * quote.spreadBps
  return Number.isFinite(net) && net >= minNetBps
}

const meetsObservedVolNormNetFloor = (
  sideSign: 1 | -1,
  startClose: number,
  endClose: number,
  quote: Pick<XenonObservedQuote, 'bidPrice' | 'askPrice' | 'spreadBps'>,
  atrBps: number,
  minVolNorm: number,
): boolean => {
  const volBps = Math.max(atrBps, 50)
  const rat = exactNetSignalRational(sideSign, startClose, endClose, quote.bidPrice, quote.askPrice)
  const volS = scalePositive(volBps)
  const minS = scalePositive(minVolNorm)
  if (rat !== null && volS !== null && minS !== null) {
    return rat.num * OBSERVED_PRICE_SCALE_SQ_BIG >= minS * volS * rat.den
  }
  const net = sideSign * relativeBps(endClose, startClose) - 2 * quote.spreadBps
  const volNorm = net / volBps
  return Number.isFinite(volNorm) && volNorm >= minVolNorm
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
  if (exceedsObservedSpreadCap(quote)) {
    return `Xenon target ${symbol} exceeds the ${config.maxObservedSpreadBps}bp observed spread limit during grace`
  }
  const sideSign: 1 | -1 = side === 'SHORT' ? -1 : 1
  const sideTobUsd = sideSign > 0 ? quote.askNotionalUsd : quote.bidNotionalUsd
  if (sideTobUsd < config.minObservedSideTobUsd) {
    return `Xenon target ${symbol} lacks required execution-side liquidity during grace`
  }
  if (exceedsObservedAbsDrift(quote, endClose, config.maxQuoteToBarDriftBps)) {
    return `Xenon target ${symbol} quote-to-bar drift exceeds ${config.maxQuoteToBarDriftBps}bp during grace`
  }
  if (exceedsObservedAdverseDrift(quote, endClose, sideSign, config.maxAdverseQuoteDriftBps)) {
    return `Xenon target ${symbol} adverse quote drift exceeds ${config.maxAdverseQuoteDriftBps}bp during grace`
  }
  if (atrBps === undefined || !Number.isFinite(atrBps) || atrBps <= 0) {
    return `Xenon target ${symbol} lacks valid volatility evidence during grace`
  }
  if (!meetsObservedNetSignalFloor(sideSign, startClose, endClose, quote, config.minNetSignalBps)) {
    return `Xenon target ${symbol} no longer confirms the ${config.minNetSignalBps}bp net rolling signal during grace`
  }
  if (!meetsObservedVolNormNetFloor(sideSign, startClose, endClose, quote, atrBps, config.minVolNormNetSignal)) {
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

export const selectObservedP2BasketLegs = (input: {
  readonly side: 1 | -1
  readonly rankedCoreCandidates: readonly XenonObservedRankedCandidate[]
  readonly rankedEtfCandidates: readonly XenonObservedRankedCandidate[]
  readonly preferIndependent?: XenonExposurePreference
}): {
  readonly coreLegs: readonly XenonObservedRankedCandidate[]
  readonly etfLegs: readonly XenonObservedRankedCandidate[]
} => {
  const config = OBSERVED_P2_RANKING_CONFIG
  let selected: XenonObservedRankedCandidate[] = []
  const clusterCounts = new Map<XenonCluster, number>()
  for (const candidate of input.rankedCoreCandidates) {
    if (selected.length >= config.maxCoreLegs) break
    const count = clusterCounts.get(candidate.cluster) ?? 0
    if (count >= config.maxCoreLegsPerCluster) continue
    selected.push(candidate)
    clusterCounts.set(candidate.cluster, count + 1)
  }

  selected.push(...input.rankedEtfCandidates.slice(0, config.maxEtfLegs))
  if (input.preferIndependent !== undefined) {
    const orderSide: XenonOrderSide = input.side > 0 ? 'LONG' : 'SHORT'
    const pinned = selected.filter((leg) => leg.pinned)
    const held = pinned.map((leg) => ({ symbol: leg.sym, side: orderSide }))
    const slots = selected
      .filter((leg) => !leg.pinned)
      .map((leader) => {
        const pool = leader.cluster === 'BROAD_INDEX' ? input.rankedEtfCandidates : input.rankedCoreCandidates
        const alternatives = pool.filter((leg) => leg.cluster === leader.cluster && !selected.includes(leg))
        return { leader, alternatives }
      })
    selected = [...pinned, ...input.preferIndependent(slots, orderSide, held)]
  }
  const coreLegs = selected.filter((leg) => leg.cluster !== 'BROAD_INDEX').sort(compareRankedCandidates)
  const etfLegs = selected.filter((leg) => leg.cluster === 'BROAD_INDEX')
  return { coreLegs, etfLegs }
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
  readonly preferIndependent?: XenonExposurePreference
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
    if (quote !== null && exceedsObservedAbsDrift(quote, px, config.maxQuoteToBarDriftBps)) continue

    // Breadth is market evidence. Losing borrow or entering cooldown must not move the median.
    validReturns.push(retBps)
    if (quote === null) continue
    if (exceedsObservedSpreadCap(quote)) continue
    const atrBps = atr[si]
    if (atrBps === undefined || !Number.isFinite(atrBps) || atrBps <= 0) continue

    const direction = Math.sign(retBps)
    if (
      (direction === 1 || direction === -1) &&
      exceedsObservedAdverseDrift(quote, px, direction, config.maxAdverseQuoteDriftBps)
    )
      continue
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
      prevPx,
      retBps,
      atrBps,
      dvolUsd: dv !== undefined && Number.isFinite(dv) && dv > 0 ? dv : 0,
      windowDollarVolumeUsd: stats.windowDollarVolumeUsd,
      pathEfficiency: stats.pathEfficiency,
      quote,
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

  const pinnedClusters = new Set(corePool.map((leg) => leg.cluster))
  const logDenom = Math.log1p(config.liqRefMultiple)
  for (const {
    si,
    sym,
    cluster,
    px,
    prevPx,
    retBps,
    atrBps,
    pathEfficiency,
    quote,
    spreadBps,
    sideTobUsd,
  } of opportunities) {
    if (!meetsObservedNetSignalFloor(side, prevPx, px, quote, config.minNetSignalBps)) continue
    if (!meetsObservedVolNormNetFloor(side, prevPx, px, quote, atrBps, config.minVolNormNetSignal)) continue
    const { netRet30Bps, volBps, volNormNetSignal } = computeObservedP2NetSignal(side, retBps, spreadBps, atrBps)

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

  if (!admitted) return emptySelection(rqBps, rqBenchmarkAtr10Bps, shortEligibilitySymbols)
  const rankedCoreCandidates = corePool.sort(compareRankedCandidates)
  const rankedEtfCandidates = etfPool.sort(compareRankedCandidates)
  const { coreLegs, etfLegs } = selectObservedP2BasketLegs({
    side,
    rankedCoreCandidates,
    rankedEtfCandidates,
    ...(input.preferIndependent === undefined ? {} : { preferIndependent: input.preferIndependent }),
  })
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
    rankedCoreCandidates,
    rankedEtfCandidates,
    shortEligibilitySymbols,
    netSignalBpsBySymbol,
  }
}

// Cross-multiply before subtracting nearly equal prices: 23.97 / 24.03 is exactly 25bp.
export const exceedsObservedSpreadCap = (quote: Pick<XenonObservedQuote, 'bidPrice' | 'askPrice'>): boolean => {
  const bid = scalePositive(quote.bidPrice)
  const ask = scalePositive(quote.askPrice)
  if (bid !== null && ask !== null) {
    return (
      ask * BigInt(20_000 - OBSERVED_P2_RANKING_CONFIG.maxObservedSpreadBps) >
      bid * BigInt(20_000 + OBSERVED_P2_RANKING_CONFIG.maxObservedSpreadBps)
    )
  }
  return (
    quote.askPrice * (20_000 - OBSERVED_P2_RANKING_CONFIG.maxObservedSpreadBps) >
    quote.bidPrice * (20_000 + OBSERVED_P2_RANKING_CONFIG.maxObservedSpreadBps)
  )
}

const computeObservedP2NetSignal = (sideSign: 1 | -1, retBps: number, spreadBps: number, atrBps: number) => {
  const netRet30Bps = sideSign * retBps - 2 * spreadBps
  const volBps = Math.max(atrBps, 50)
  const volNormNetSignal = netRet30Bps / volBps
  return { netRet30Bps, volBps, volNormNetSignal }
}

export type ObservedP2LegEconomicsRejectionKind =
  | 'MISSING_ORIGINATING_BARS'
  | 'INVALID_QUOTE'
  | 'SPREAD_EXCEEDS_CAP'
  | 'SIDE_TOB_BELOW_MIN'
  | 'QUOTE_TO_BAR_DRIFT'
  | 'ADVERSE_QUOTE_DRIFT'
  | 'MISSING_VOLATILITY'
  | 'NET_RETURN_BELOW_MIN'
  | 'VOL_NORM_NET_BELOW_MIN'

export type ObservedP2LegEconomicsResult =
  | {
      readonly admitted: true
      readonly retBps: number
      readonly spreadBps: number
      readonly sideTobUsd: number
      readonly driftBps: number
      readonly netRet30Bps: number
      readonly volNormNetSignal: number
    }
  | {
      readonly admitted: false
      readonly kind: ObservedP2LegEconomicsRejectionKind
      readonly reason: string
    }

export const evaluateObservedP2LegEconomics = (input: {
  readonly symbol: string
  readonly side: XenonOrderSide
  readonly startClose: number | undefined
  readonly endClose: number | undefined
  readonly quote: XenonObservedQuote | null | undefined
  readonly atrBps: number | undefined
}): ObservedP2LegEconomicsResult => {
  const { symbol, side, startClose, endClose, quote, atrBps } = input
  if (
    startClose === undefined ||
    endClose === undefined ||
    !Number.isFinite(startClose) ||
    startClose <= 0 ||
    !Number.isFinite(endClose) ||
    endClose <= 0
  ) {
    return {
      admitted: false,
      kind: 'MISSING_ORIGINATING_BARS',
      reason: `Xenon target ${symbol} lacks valid originating bar closes`,
    }
  }
  const retBps = relativeBps(endClose, startClose)
  if (!Number.isFinite(retBps)) {
    return {
      admitted: false,
      kind: 'MISSING_ORIGINATING_BARS',
      reason: `Xenon target ${symbol} has invalid originating return`,
    }
  }
  const sideSign: 1 | -1 = side === 'SHORT' ? -1 : 1
  const liq = observedSideLiquidity(quote, sideSign)
  if (quote === null || quote === undefined || liq === null) {
    return {
      admitted: false,
      kind: 'INVALID_QUOTE',
      reason: `Xenon target ${symbol} lacks a valid observed submit quote`,
    }
  }
  const config = OBSERVED_P2_RANKING_CONFIG
  if (exceedsObservedSpreadCap(quote)) {
    return {
      admitted: false,
      kind: 'SPREAD_EXCEEDS_CAP',
      reason: `Xenon target ${symbol} exceeds the ${config.maxObservedSpreadBps}bp observed spread limit`,
    }
  }
  if (liq.sideTobUsd < config.minObservedSideTobUsd) {
    return {
      admitted: false,
      kind: 'SIDE_TOB_BELOW_MIN',
      reason: `Xenon target ${symbol} lacks required execution-side liquidity`,
    }
  }
  const driftBps = exactQuoteMidDriftBps(quote.bidPrice, quote.askPrice, endClose)
  if (exceedsObservedAbsDrift(quote, endClose, config.maxQuoteToBarDriftBps)) {
    return {
      admitted: false,
      kind: 'QUOTE_TO_BAR_DRIFT',
      reason: `Xenon target ${symbol} quote-to-bar drift exceeds ${config.maxQuoteToBarDriftBps}bp`,
    }
  }
  if (exceedsObservedAdverseDrift(quote, endClose, sideSign, config.maxAdverseQuoteDriftBps)) {
    return {
      admitted: false,
      kind: 'ADVERSE_QUOTE_DRIFT',
      reason: `Xenon target ${symbol} adverse quote drift exceeds ${config.maxAdverseQuoteDriftBps}bp`,
    }
  }
  if (atrBps === undefined || !Number.isFinite(atrBps) || atrBps <= 0) {
    return {
      admitted: false,
      kind: 'MISSING_VOLATILITY',
      reason: `Xenon target ${symbol} lacks valid volatility evidence`,
    }
  }
  const { netRet30Bps, volNormNetSignal } = computeObservedP2NetSignal(sideSign, retBps, quote.spreadBps, atrBps)
  if (!meetsObservedNetSignalFloor(sideSign, startClose, endClose, quote, config.minNetSignalBps)) {
    return {
      admitted: false,
      kind: 'NET_RETURN_BELOW_MIN',
      reason: `Xenon target ${symbol} no longer confirms the ${config.minNetSignalBps}bp net rolling signal`,
    }
  }
  if (!meetsObservedVolNormNetFloor(sideSign, startClose, endClose, quote, atrBps, config.minVolNormNetSignal)) {
    return {
      admitted: false,
      kind: 'VOL_NORM_NET_BELOW_MIN',
      reason: `Xenon target ${symbol} net signal falls below volatility floor`,
    }
  }
  return {
    admitted: true,
    retBps,
    spreadBps: quote.spreadBps,
    sideTobUsd: liq.sideTobUsd,
    driftBps,
    netRet30Bps,
    volNormNetSignal,
  }
}
