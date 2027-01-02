import { Result } from 'effect'

import type { ExecutionModel } from '../../execution-model-contract'
import { equityFeeScheduleAt } from '../execution-model/fees'
import { defaultXenonIntradayCorePolicy, type XenonIntradayCorePolicy } from './policy'
import type { XenonCluster, XenonOpenPosition, XenonOrderSide, XenonSymbolMeta } from './signals'

export interface ObservedP2FeeContext {
  readonly feeModel: Pick<ExecutionModel, 'fees'>
  readonly feeAt: string
  readonly referenceNotionalUsd?: number
}

/**
 * Computes estimated date-effective round-trip equity regulatory fees (commission + SEC Section 31 sell +
 * FINRA TAF sell with per-order cap + round-trip CAT) in basis points using Bayn's single source of truth
 * (`equityFeeScheduleAt`). This is a causal regulatory schedule estimate distinct from actual broker-billed
 * charges. Per SEC Releases 34-106409 (SR-FINRA-2026-021, 91 FR 60435: Q4 2026 TAF waiver) and 34-106410
 * (SR-FINRA-2026-020, 91 FR 60427: two-year deferral of SR-FINRA-2024-019 / 89 FR 93714's $0.000232/sh,
 * $11.61-cap step-up to 2029-01-01), 2027–2028 equity TAF remains $0.000195/sh ($9.79 cap).
 * Returns `NaN` (fail-closed) if `feeAt` is missing/invalid/unsupported or any schedule input is malformed.
 */
export const computeObservedP2RegulatoryFeeBps = (input: {
  readonly priceUsd: number
  readonly feeModel: Pick<ExecutionModel, 'fees'>
  readonly feeAt: string
  readonly referenceNotionalUsd?: number
}): number => {
  if (!Number.isFinite(input.priceUsd) || input.priceUsd <= 0) return Number.NaN
  if (typeof input.feeAt !== 'string' || input.feeAt.trim().length === 0) return Number.NaN
  if (
    input.referenceNotionalUsd !== undefined &&
    (!Number.isFinite(input.referenceNotionalUsd) || input.referenceNotionalUsd <= 0)
  ) {
    return Number.NaN
  }
  const scheduleResult = equityFeeScheduleAt(input.feeModel, input.feeAt)
  if (Result.isFailure(scheduleResult)) return Number.NaN
  const fees = scheduleResult.success
  if (!Number.isFinite(fees.commissionBps) || fees.commissionBps < 0) return Number.NaN
  const commissionBps = 2 * fees.commissionBps
  const secBps = fees.secSellBps
  if (!Number.isFinite(secBps) || secBps < 0) return Number.NaN
  const tafPerShareUsd = Number(fees.tafSellPerShareMicros) / 1_000_000
  const tafCapUsd = Number(fees.tafMaximumPerOrderMicros) / 1_000_000
  const catPerShareUsd = Number(fees.catPerShareMicros) / 1_000_000
  if (
    !Number.isFinite(tafPerShareUsd) ||
    tafPerShareUsd < 0 ||
    !Number.isFinite(tafCapUsd) ||
    tafCapUsd <= 0 ||
    !Number.isFinite(catPerShareUsd) ||
    catPerShareUsd < 0
  ) {
    return Number.NaN
  }
  let tafBps = (tafPerShareUsd / input.priceUsd) * 10_000
  if (input.referenceNotionalUsd !== undefined) {
    const shares = input.referenceNotionalUsd / input.priceUsd
    const uncappedTafUsd = shares * tafPerShareUsd
    if (uncappedTafUsd > tafCapUsd) {
      tafBps = (tafCapUsd / input.referenceNotionalUsd) * 10_000
    }
  }
  const catBps = ((2 * catPerShareUsd) / input.priceUsd) * 10_000
  const totalBps = commissionBps + secBps + tafBps + catBps
  return Number.isFinite(totalBps) && totalBps >= 0 ? totalBps : Number.NaN
}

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

export const OBSERVED_TECHNICAL_INDICATOR_COUNT = 14 as const

export interface XenonObservedTechnicalCompleteness {
  readonly readyCount: number
  readonly expectedCount: number
}

export interface XenonObservedP2Input {
  readonly quotes: readonly (XenonObservedQuote | null)[]
  readonly windowStats: readonly (XenonObservedBarWindowStats | null)[]
  readonly technicalCompleteness?: readonly (XenonObservedTechnicalCompleteness | null)[]
  readonly feeContext?: ObservedP2FeeContext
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
  readonly technicalAllAvailable: boolean
  readonly technicalReadyCount: number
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
        readonly technicalAllAvailable: boolean
        readonly technicalReadyCount: number
        readonly horizonScale?: number
        readonly regulatoryFeeBps?: number
      }
  )

export type ObservedP2ExclusionCategory =
  | 'MISSING_DATA'
  | 'NO_SIGNAL'
  | 'WEAK_ECONOMICS'
  | 'EXECUTION_CONSTRAINT'
  | 'OCCUPIED_SYMBOL'
  | 'RANK_DISPLACED'
  | 'FUNDING_REJECTION'

export type ObservedP2ExclusionStage =
  | 'UNIVERSE_BAR'
  | 'WINDOW_STATS'
  | 'QUOTE_VALIDATION'
  | 'SPREAD_CAP'
  | 'VOLATILITY'
  | 'MICROSTRUCTURE'
  | 'SIDE_LIQUIDITY'
  | 'BENCHMARK_GATE'
  | 'NET_SIGNAL'
  | 'VOL_NORM_SIGNAL'
  | 'RELATIVE_STRENGTH'
  | 'SCORE'
  | 'ELIGIBILITY_GATE'
  | 'ORDER_FUNDING_GATE'
  | 'CORE_CLUSTER_CAP'
  | 'CORE_SLOT_CAP'
  | 'ETF_SLOT_CAP'
  | 'CONCENTRATION_PREFERENCE'

export interface ObservedP2SelectionExclusion {
  readonly symbol: string
  readonly side: XenonOrderSide | null
  readonly category: ObservedP2ExclusionCategory
  readonly stage: ObservedP2ExclusionStage
  readonly detail: string
  readonly cluster?: XenonCluster
  readonly selectedSymbol?: string
  readonly displacedSymbol?: string
}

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
  readonly exclusions: readonly ObservedP2SelectionExclusion[]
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

const normalizeTechnicalCompleteness = (
  value: XenonObservedTechnicalCompleteness | null | undefined,
): { readonly allAvailable: boolean; readonly readyCount: number } => {
  if (
    value === null ||
    value === undefined ||
    !Number.isInteger(value.readyCount) ||
    !Number.isInteger(value.expectedCount) ||
    value.readyCount < 0 ||
    value.expectedCount < 0 ||
    value.expectedCount > OBSERVED_TECHNICAL_INDICATOR_COUNT ||
    value.readyCount > value.expectedCount
  ) {
    return { allAvailable: false, readyCount: 0 }
  }
  return {
    allAvailable: value.expectedCount > 0 && value.readyCount === value.expectedCount,
    readyCount: value.readyCount,
  }
}

const compareRankedCandidates = (a: XenonObservedRankedCandidate, b: XenonObservedRankedCandidate): number => {
  if (a.pinned) return b.pinned ? a.si - b.si : -1
  if (b.pinned) return 1
  if (b.score !== a.score) return b.score - a.score
  if (b.netRet30Bps !== a.netRet30Bps) return b.netRet30Bps - a.netRet30Bps
  if (a.spreadBps !== b.spreadBps) return a.spreadBps - b.spreadBps
  if (b.sideTobUsd !== a.sideTobUsd) return b.sideTobUsd - a.sideTobUsd
  if (a.technicalAllAvailable !== b.technicalAllAvailable) return a.technicalAllAvailable ? -1 : 1
  if (b.technicalReadyCount !== a.technicalReadyCount) return b.technicalReadyCount - a.technicalReadyCount
  return a.si - b.si
}

export const observedP2CostAdjustedScore = (candidate: XenonObservedRankedCandidate): number => {
  if (candidate.pinned) return Number.POSITIVE_INFINITY
  const horizonScale = candidate.horizonScale ?? 1
  if (!Number.isFinite(horizonScale) || horizonScale <= 0) return 0
  if (
    candidate.regulatoryFeeBps !== undefined &&
    (!Number.isFinite(candidate.regulatoryFeeBps) || candidate.regulatoryFeeBps < 0)
  ) {
    return 0
  }
  const roundTripCostBps = 2 * candidate.spreadBps + (candidate.regulatoryFeeBps ?? 0)
  const grossRet30Bps = candidate.netRet30Bps + roundTripCostBps
  const horizonGrossRet30Bps = grossRet30Bps * horizonScale
  const horizonNetRet30Bps = horizonGrossRet30Bps - roundTripCostBps
  const costSurvival =
    horizonGrossRet30Bps > 0 && horizonNetRet30Bps > 0 ? horizonNetRet30Bps / horizonGrossRet30Bps : 0
  return candidate.score * costSurvival
}

export const compareObservedP2Priority = (a: XenonObservedRankedCandidate, b: XenonObservedRankedCandidate): number => {
  if (a.pinned) return b.pinned ? a.si - b.si : -1
  if (b.pinned) return 1
  const diff = observedP2CostAdjustedScore(b) - observedP2CostAdjustedScore(a)
  if (diff !== 0) return diff
  return compareRankedCandidates(a, b)
}

export const observedP2HorizonScale = (
  remainingHoldMinutes: number | undefined,
  baseHoldMinutes: number = defaultXenonIntradayCorePolicy.p2MidHoldMinutes,
): number => {
  if (remainingHoldMinutes === undefined) return 1
  if (
    !Number.isFinite(remainingHoldMinutes) ||
    !Number.isFinite(baseHoldMinutes) ||
    baseHoldMinutes <= 0 ||
    remainingHoldMinutes <= 0
  ) {
    return 0
  }
  if (remainingHoldMinutes >= baseHoldMinutes) return 1
  return Math.sqrt(remainingHoldMinutes / baseHoldMinutes)
}

const emptySelection = (
  rqBps: number | null,
  rqBenchmarkAtr10Bps: number | null,
  shortEligibilitySymbols: readonly string[] = [],
  exclusions: readonly ObservedP2SelectionExclusion[] = [],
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
  exclusions,
})

const relativeBps = (price: number, reference: number) => (price * 10_000) / reference - 10_000

export const OBSERVED_P2_MIN_ATR10_BPS = 20

export const computeObservedRawAtr10Bps = (ranges: readonly number[], lookback: number): number | undefined => {
  if (!Number.isInteger(lookback) || lookback <= 0 || ranges.length < lookback) return undefined
  const tail = ranges.slice(-lookback)
  const latest = tail.at(-1)
  if (latest === undefined || !Number.isFinite(latest) || latest <= 0) return undefined
  const positive = tail.filter((range) => Number.isFinite(range) && range > 0)
  if (positive.length < Math.ceil(lookback / 2)) return undefined
  const med = medianFinite(positive)
  return Number.isFinite(med) && med > 0 ? med : undefined
}

export const computeObservedAtr10Bps = (ranges: readonly number[], lookback: number): number | undefined => {
  const med = computeObservedRawAtr10Bps(ranges, lookback)
  return med !== undefined && med > OBSERVED_P2_MIN_ATR10_BPS ? med : undefined
}

export const observedP2ContinuationRejection = (input: {
  readonly symbol: string
  readonly side: XenonOrderSide
  readonly startClose: number | undefined
  readonly endClose: number | undefined
  readonly quote: XenonObservedQuote | null | undefined
  readonly windowStats: XenonObservedBarWindowStats | null | undefined
  readonly atrBps: number | undefined
  readonly remainingHoldMinutes?: number
  readonly baseHoldMinutes?: number
  readonly feeContext?: ObservedP2FeeContext
}): string | undefined => {
  const {
    symbol,
    side,
    startClose,
    endClose,
    quote,
    windowStats,
    atrBps,
    remainingHoldMinutes,
    baseHoldMinutes,
    feeContext,
  } = input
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
  if (atrBps === undefined || !Number.isFinite(atrBps) || atrBps <= OBSERVED_P2_MIN_ATR10_BPS) {
    return `Xenon target ${symbol} lacks valid volatility evidence during grace`
  }
  const horizonScale = observedP2HorizonScale(remainingHoldMinutes, baseHoldMinutes)
  const regulatoryFeeBps =
    feeContext === undefined ? 0 : computeObservedP2RegulatoryFeeBps({ priceUsd: endClose, ...feeContext })
  if (!Number.isFinite(regulatoryFeeBps)) {
    return `Xenon target ${symbol} lacks a verified regulatory fee schedule during grace`
  }
  const { horizonScaledNetRet30Bps, horizonScaledVolNormNetSignal } = computeObservedP2NetSignal(
    sideSign,
    retBps,
    quote.spreadBps,
    atrBps,
    horizonScale,
    regulatoryFeeBps,
  )
  if (!Number.isFinite(horizonScaledNetRet30Bps) || horizonScaledNetRet30Bps < config.minNetSignalBps) {
    return `Xenon target ${symbol} no longer confirms the ${config.minNetSignalBps}bp net rolling signal during grace`
  }
  if (!Number.isFinite(horizonScaledVolNormNetSignal) || horizonScaledVolNormNetSignal < config.minVolNormNetSignal) {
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
  readonly displacements: readonly ObservedP2SelectionExclusion[]
} => {
  const config = OBSERVED_P2_RANKING_CONFIG
  const orderSide: XenonOrderSide = input.side > 0 ? 'LONG' : 'SHORT'
  let selected: XenonObservedRankedCandidate[] = []
  const selectedCoreByCluster = new Map<XenonCluster, XenonObservedRankedCandidate>()
  const clusterCounts = new Map<XenonCluster, number>()
  const displacementBySymbol = new Map<string, ObservedP2SelectionExclusion>()
  for (const candidate of input.rankedCoreCandidates) {
    if (selected.length >= config.maxCoreLegs) {
      const incumbent = selected[selected.length - 1]
      if (incumbent !== undefined && !candidate.pinned) {
        displacementBySymbol.set(candidate.sym, {
          symbol: candidate.sym,
          side: orderSide,
          category: 'RANK_DISPLACED',
          stage: 'CORE_SLOT_CAP',
          detail: `Displaced by core slot cap (${config.maxCoreLegs})`,
          cluster: candidate.cluster,
          selectedSymbol: incumbent.sym,
          displacedSymbol: candidate.sym,
        })
      }
      continue
    }
    const count = clusterCounts.get(candidate.cluster) ?? 0
    if (count >= config.maxCoreLegsPerCluster) {
      const leader = selectedCoreByCluster.get(candidate.cluster)
      if (leader !== undefined && !candidate.pinned) {
        displacementBySymbol.set(candidate.sym, {
          symbol: candidate.sym,
          side: orderSide,
          category: 'RANK_DISPLACED',
          stage: 'CORE_CLUSTER_CAP',
          detail: `Displaced by core cluster cap (${config.maxCoreLegsPerCluster})`,
          cluster: candidate.cluster,
          selectedSymbol: leader.sym,
          displacedSymbol: candidate.sym,
        })
      }
      continue
    }
    selected.push(candidate)
    selectedCoreByCluster.set(candidate.cluster, candidate)
    clusterCounts.set(candidate.cluster, count + 1)
  }

  const selectedEtfs = input.rankedEtfCandidates.slice(0, config.maxEtfLegs)
  const etfLeader = selectedEtfs[0]
  if (etfLeader !== undefined) {
    for (const etf of input.rankedEtfCandidates.slice(config.maxEtfLegs)) {
      if (etf.pinned) continue
      displacementBySymbol.set(etf.sym, {
        symbol: etf.sym,
        side: orderSide,
        category: 'RANK_DISPLACED',
        stage: 'ETF_SLOT_CAP',
        detail: `Displaced by ETF slot cap (${config.maxEtfLegs})`,
        cluster: 'BROAD_INDEX',
        selectedSymbol: etfLeader.sym,
        displacedSymbol: etf.sym,
      })
    }
  }
  selected.push(...selectedEtfs)
  if (input.preferIndependent !== undefined) {
    const pinned = selected.filter((leg) => leg.pinned)
    const held = pinned.map((leg) => ({ symbol: leg.sym, side: orderSide }))
    const slots = selected
      .filter((leg) => !leg.pinned)
      .map((leader) => {
        const pool = leader.cluster === 'BROAD_INDEX' ? input.rankedEtfCandidates : input.rankedCoreCandidates
        const alternatives = pool.filter((leg) => leg.cluster === leader.cluster && !selected.includes(leg))
        return { leader, alternatives }
      })
    const chosen = input.preferIndependent(slots, orderSide, held)
    const chosenSymbols = new Set(chosen.map((leg) => leg.sym))
    for (const slot of slots) {
      if (!chosenSymbols.has(slot.leader.sym)) {
        const replacement = chosen.find((leg) => leg.cluster === slot.leader.cluster && !selected.includes(leg))
        if (replacement !== undefined) {
          displacementBySymbol.delete(replacement.sym)
          displacementBySymbol.set(slot.leader.sym, {
            symbol: slot.leader.sym,
            side: orderSide,
            category: 'RANK_DISPLACED',
            stage: 'CONCENTRATION_PREFERENCE',
            detail: 'Displaced by independent exposure preference',
            cluster: slot.leader.cluster,
            selectedSymbol: replacement.sym,
            displacedSymbol: slot.leader.sym,
          })
        }
      }
    }
    selected = [...pinned, ...chosen]
  }
  const coreLegs = selected.filter((leg) => leg.cluster !== 'BROAD_INDEX').sort(compareObservedP2Priority)
  const etfLegs = selected.filter((leg) => leg.cluster === 'BROAD_INDEX').sort(compareObservedP2Priority)
  return { coreLegs, etfLegs, displacements: [...displacementBySymbol.values()] }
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
  readonly remainingHoldMinutes?: number
  readonly eligibleCandidate?: (symbol: string, side: XenonOrderSide) => boolean
  readonly classifyIneligible?: (
    symbol: string,
    side: XenonOrderSide,
  ) => { readonly category: ObservedP2ExclusionCategory; readonly detail: string } | undefined
  readonly pinnedSymbols?: ReadonlySet<string>
  readonly preferIndependent?: XenonExposurePreference
}): XenonObservedP2Selection => {
  const {
    policy,
    symbols,
    cm,
    c150,
    valM,
    val150,
    atr,
    dvol,
    observed,
    remainingHoldMinutes,
    eligibleCandidate,
    classifyIneligible,
    pinnedSymbols,
  } = input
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
    observed.windowStats.length !== nSym ||
    (observed.technicalCompleteness !== undefined && observed.technicalCompleteness.length !== nSym)
  ) {
    return emptySelection(null, null)
  }
  if (observed.feeContext !== undefined) {
    const checkFeeBps = computeObservedP2RegulatoryFeeBps({
      priceUsd: 100,
      feeModel: observed.feeContext.feeModel,
      feeAt: observed.feeContext.feeAt,
      ...(observed.feeContext.referenceNotionalUsd === undefined
        ? {}
        : { referenceNotionalUsd: observed.feeContext.referenceNotionalUsd }),
    })
    if (!Number.isFinite(checkFeeBps)) {
      return emptySelection(null, null)
    }
  }

  const config = OBSERVED_P2_RANKING_CONFIG
  const approved = new Set(policy.candidateSymbols)
  const seen = new Set<string>()
  const approvedSymbols: string[] = []
  const validReturns: number[] = []
  const benchmarks: ObservedOpportunity[] = []
  const opportunities: ObservedOpportunity[] = []
  const corePool: XenonObservedRankedCandidate[] = []
  const etfPool: XenonObservedRankedCandidate[] = []
  const exclusionBySymbol = new Map<string, ObservedP2SelectionExclusion>()
  const recordExclusion = (
    symbol: string,
    side: XenonOrderSide | null,
    category: ObservedP2ExclusionCategory,
    stage: ObservedP2ExclusionStage,
    detail: string,
  ) => {
    if (!exclusionBySymbol.has(symbol)) {
      exclusionBySymbol.set(symbol, { symbol, side, category, stage, detail })
    }
  }

  for (const [si, meta] of symbols.entries()) {
    if (meta.candidateSymbol === false || !approved.has(meta.symbol)) continue
    if (seen.has(meta.symbol)) return emptySelection(null, null)
    seen.add(meta.symbol)
    approvedSymbols.push(meta.symbol)
    const px = cm[si]
    if (valM[si] !== true || px === undefined || !Number.isFinite(px) || px <= 0) {
      recordExclusion(meta.symbol, null, 'MISSING_DATA', 'UNIVERSE_BAR', 'Missing or invalid current minute bar close')
      continue
    }

    const leg = { si, sym: meta.symbol, cluster: meta.cluster, px }
    const pinned = pinnedSymbols?.has(meta.symbol) === true
    if (pinned) {
      const pool = meta.cluster === 'BROAD_INDEX' ? etfPool : corePool
      pool.push({ ...leg, pinned: true })
    }

    const prevPx = c150[si]
    if (val150[si] !== true || prevPx === undefined || !Number.isFinite(prevPx) || prevPx <= 0) {
      if (!pinned) {
        recordExclusion(meta.symbol, null, 'MISSING_DATA', 'UNIVERSE_BAR', 'Missing or invalid lookback bar close')
      }
      continue
    }
    const stats = observed.windowStats[si]
    if (!isValidObservedWindowStats(stats)) {
      if (!pinned) {
        recordExclusion(
          meta.symbol,
          null,
          'MISSING_DATA',
          'WINDOW_STATS',
          'Missing or invalid rolling window statistics',
        )
      }
      continue
    }
    const retBps = relativeBps(px, prevPx)
    if (!Number.isFinite(retBps)) {
      if (!pinned) {
        recordExclusion(meta.symbol, null, 'MISSING_DATA', 'UNIVERSE_BAR', 'Non-finite lookback return')
      }
      continue
    }

    const quote = observed.quotes[si]
    if (quote !== null && !isValidPositiveQuote(quote)) {
      if (!pinned) {
        recordExclusion(meta.symbol, null, 'MISSING_DATA', 'QUOTE_VALIDATION', 'Invalid observed quote')
      }
      continue
    }
    const driftBps = quote === null ? null : relativeBps(quote.midPrice, px)
    if (driftBps !== null && (!Number.isFinite(driftBps) || Math.abs(driftBps) > config.maxQuoteToBarDriftBps)) {
      if (!pinned) {
        recordExclusion(
          meta.symbol,
          null,
          'EXECUTION_CONSTRAINT',
          'QUOTE_VALIDATION',
          `Quote-to-bar drift exceeds ${config.maxQuoteToBarDriftBps}bp`,
        )
      }
      continue
    }

    // Breadth is market evidence. Losing borrow or entering cooldown must not move the median.
    validReturns.push(retBps)
    if (quote === null || driftBps === null) {
      if (!pinned) {
        recordExclusion(meta.symbol, null, 'MISSING_DATA', 'QUOTE_VALIDATION', 'Missing observed quote')
      }
      continue
    }
    if (exceedsObservedSpreadCap(quote)) {
      if (!pinned) {
        recordExclusion(
          meta.symbol,
          null,
          'EXECUTION_CONSTRAINT',
          'SPREAD_CAP',
          `Observed spread exceeds ${config.maxObservedSpreadBps}bp cap`,
        )
      }
      continue
    }
    const atrBps = atr[si]
    if (atrBps === undefined || !Number.isFinite(atrBps) || atrBps <= 0) {
      if (!pinned) {
        recordExclusion(meta.symbol, null, 'MISSING_DATA', 'VOLATILITY', 'Missing or invalid ATR volatility evidence')
      }
      continue
    }

    const direction = Math.sign(retBps)
    const dirSide: XenonOrderSide | null = direction > 0 ? 'LONG' : direction < 0 ? 'SHORT' : null
    if (direction * driftBps < -config.maxAdverseQuoteDriftBps) {
      if (!pinned) {
        recordExclusion(
          meta.symbol,
          dirSide,
          'EXECUTION_CONSTRAINT',
          'MICROSTRUCTURE',
          `Adverse quote drift exceeds ${config.maxAdverseQuoteDriftBps}bp`,
        )
      }
      continue
    }
    const reversalLimit = Math.max(config.maxRecentReversalAbsBps, config.maxRecentReversalFraction * Math.abs(retBps))
    if (stats.retRecentBps !== null && direction * stats.retRecentBps < -reversalLimit) {
      if (!pinned) {
        recordExclusion(
          meta.symbol,
          dirSide,
          'WEAK_ECONOMICS',
          'MICROSTRUCTURE',
          'Adverse recent reversal exceeds microstructure limit',
        )
      }
      continue
    }
    if (stats.windowVwap !== null && direction * relativeBps(px, stats.windowVwap) < -config.maxAdverseVwapOffsetBps) {
      if (!pinned) {
        recordExclusion(
          meta.symbol,
          dirSide,
          'WEAK_ECONOMICS',
          'MICROSTRUCTURE',
          `Close below adverse VWAP offset (${config.maxAdverseVwapOffsetBps}bp)`,
        )
      }
      continue
    }
    // Benchmark and universe direction depend only on validated market evidence, never own-account eligibility.
    const longDepth = direction >= 0 && quote.askNotionalUsd >= config.minObservedSideTobUsd
    const shortDepth = direction <= 0 && quote.bidNotionalUsd >= config.minObservedSideTobUsd
    if (!longDepth && !shortDepth) {
      if (!pinned) {
        recordExclusion(
          meta.symbol,
          dirSide,
          'EXECUTION_CONSTRAINT',
          'SIDE_LIQUIDITY',
          `Execution-side top-of-book liquidity below $${config.minObservedSideTobUsd}`,
        )
      }
      continue
    }
    const dv = dvol[si]
    const completeness = normalizeTechnicalCompleteness(observed.technicalCompleteness?.[si])
    const opportunity: ObservedOpportunity = {
      ...leg,
      retBps,
      atrBps,
      dvolUsd: dv !== undefined && Number.isFinite(dv) && dv > 0 ? dv : 0,
      windowDollarVolumeUsd: stats.windowDollarVolumeUsd,
      pathEfficiency: stats.pathEfficiency,
      spreadBps: quote.spreadBps,
      sideTobUsd: longDepth ? quote.askNotionalUsd : quote.bidNotionalUsd,
      technicalAllAvailable: completeness.allAvailable,
      technicalReadyCount: completeness.readyCount,
    }
    if (meta.cluster === 'BROAD_INDEX') benchmarks.push(opportunity)
    if (!pinned) opportunities.push(opportunity)
  }

  const benchmarkExclusions = (detail: string, side: XenonOrderSide | null = null): ObservedP2SelectionExclusion[] => {
    for (const symbol of approvedSymbols) {
      if (pinnedSymbols?.has(symbol) === true) continue
      recordExclusion(symbol, side, 'NO_SIGNAL', 'BENCHMARK_GATE', detail)
    }
    return [...exclusionBySymbol.values()]
  }

  if (validReturns.length < config.minValidUniverseSymbols) {
    return emptySelection(
      null,
      null,
      [],
      benchmarkExclusions(
        `Valid universe returns (${validReturns.length}) below minimum (${config.minValidUniverseSymbols})`,
      ),
    )
  }
  const universeMedianRetBps = medianFinite(validReturns)
  if (!Number.isFinite(universeMedianRetBps)) {
    return emptySelection(null, null, [], benchmarkExclusions('Non-finite universe median return'))
  }
  const benchmark = benchmarks.sort(compareBenchmarks)[0]
  const rqBps = benchmark?.retBps ?? universeMedianRetBps
  const rqBenchmarkAtr10Bps = benchmark?.atrBps ?? null
  const minBenchBps = Math.max(policy.p2MidMinReturnBps, config.minBenchmarkReturnBps)
  const side = rqBps > 0 ? 1 : -1
  const orderSide: XenonOrderSide = side > 0 ? 'LONG' : 'SHORT'
  const admitted = Math.abs(rqBps) >= minBenchBps && universeMedianRetBps * side >= 0
  if (!admitted) {
    const detail =
      Math.abs(rqBps) < minBenchBps
        ? `Benchmark return below ${minBenchBps}bp threshold`
        : 'Universe median return disagrees with benchmark direction'
    return emptySelection(rqBps, rqBenchmarkAtr10Bps, [], benchmarkExclusions(detail, orderSide))
  }

  const shortEligibilitySymbols: string[] = []
  const pinnedClusters = new Set(corePool.map((leg) => leg.cluster))
  const pinnedEtfCount = etfPool.length
  const logDenom = Math.log1p(config.liqRefMultiple)
  const horizonScale = observedP2HorizonScale(remainingHoldMinutes, policy.p2MidHoldMinutes)
  const feeContext = observed.feeContext
  for (const {
    si,
    sym,
    cluster,
    px,
    retBps,
    atrBps,
    pathEfficiency,
    spreadBps,
    sideTobUsd,
    technicalAllAvailable,
    technicalReadyCount,
  } of opportunities) {
    const regulatoryFeeBps =
      feeContext === undefined
        ? 0
        : computeObservedP2RegulatoryFeeBps({
            priceUsd: px,
            feeModel: feeContext.feeModel,
            feeAt: feeContext.feeAt,
            referenceNotionalUsd:
              feeContext.referenceNotionalUsd ?? (cluster === 'BROAD_INDEX' ? policy.etfCapUsd : policy.p2EquityCapUsd),
          })
    const { netRet30Bps, volBps, horizonScaledNetRet30Bps, horizonScaledVolNormNetSignal } = computeObservedP2NetSignal(
      side,
      retBps,
      spreadBps,
      atrBps,
      horizonScale,
      regulatoryFeeBps,
    )
    if (!Number.isFinite(horizonScaledNetRet30Bps) || horizonScaledNetRet30Bps < config.minNetSignalBps) {
      recordExclusion(
        sym,
        orderSide,
        'WEAK_ECONOMICS',
        'NET_SIGNAL',
        `Horizon-scaled net return below ${config.minNetSignalBps}bp minimum`,
      )
      continue
    }
    if (!Number.isFinite(horizonScaledVolNormNetSignal) || horizonScaledVolNormNetSignal < config.minVolNormNetSignal) {
      recordExclusion(
        sym,
        orderSide,
        'WEAK_ECONOMICS',
        'VOL_NORM_SIGNAL',
        `Volatility-normalized net signal below ${config.minVolNormNetSignal} floor`,
      )
      continue
    }

    const etf = cluster === 'BROAD_INDEX'
    const relativeStrength = etf ? 0 : side * (retBps - universeMedianRetBps)
    if (relativeStrength < 0) {
      recordExclusion(
        sym,
        orderSide,
        'NO_SIGNAL',
        'RELATIVE_STRENGTH',
        'Lags universe median return in trade direction',
      )
      continue
    }
    const effFactor = 0.5 + 0.5 * clip(pathEfficiency, 0, 1)
    const liqFactor = clip(Math.log1p(sideTobUsd / policy.minOrderNotionalUsd) / logDenom, 0.35, 1.0)
    const score =
      (horizonScaledVolNormNetSignal + 0.5 * ((relativeStrength * horizonScale) / volBps)) * effFactor * liqFactor
    if (!Number.isFinite(score) || score <= 0) {
      recordExclusion(sym, orderSide, 'NO_SIGNAL', 'SCORE', 'Non-positive composite selection score')
      continue
    }
    if (eligibleCandidate !== undefined && eligibleCandidate(sym, orderSide) !== true) {
      const classified = classifyIneligible?.(sym, orderSide)
      recordExclusion(
        sym,
        orderSide,
        classified?.category ?? 'EXECUTION_CONSTRAINT',
        'ELIGIBILITY_GATE',
        classified?.detail ?? 'Excluded by account or quote eligibility gate',
      )
      continue
    }

    if (side < 0 && (etf ? pinnedEtfCount < config.maxEtfLegs : !pinnedClusters.has(cluster))) {
      shortEligibilitySymbols.push(sym)
    }
    const pool = etf ? etfPool : corePool
    pool.push({
      si,
      sym,
      cluster,
      px,
      score,
      netRet30Bps,
      spreadBps,
      sideTobUsd,
      technicalAllAvailable,
      technicalReadyCount,
      horizonScale,
      ...(feeContext === undefined ? {} : { regulatoryFeeBps }),
      pinned: false,
    })
  }
  const rankedCoreCandidates = corePool.sort(compareObservedP2Priority)
  const rankedEtfCandidates = etfPool.sort(compareObservedP2Priority)
  const { coreLegs, etfLegs, displacements } = selectObservedP2BasketLegs({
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
    exclusions: [...exclusionBySymbol.values(), ...displacements],
  }
}

// Cross-multiply before subtracting nearly equal prices: 23.97 / 24.03 is exactly 25bp.
export const exceedsObservedSpreadCap = (quote: Pick<XenonObservedQuote, 'bidPrice' | 'askPrice'>): boolean =>
  quote.askPrice * (20_000 - OBSERVED_P2_RANKING_CONFIG.maxObservedSpreadBps) >
  quote.bidPrice * (20_000 + OBSERVED_P2_RANKING_CONFIG.maxObservedSpreadBps)

export const computeObservedP2NetSignal = (
  sideSign: 1 | -1,
  retBps: number,
  spreadBps: number,
  atrBps: number,
  horizonScale = 1,
  regulatoryFeeBps = 0,
) => {
  const validRegulatoryFeeBps =
    Number.isFinite(regulatoryFeeBps) && regulatoryFeeBps >= 0 ? regulatoryFeeBps : Number.NaN
  const alignedGrossRet30Bps = sideSign * retBps
  const roundTripCostBps = 2 * spreadBps + validRegulatoryFeeBps
  const netRet30Bps = alignedGrossRet30Bps - roundTripCostBps
  const volBps = Math.max(atrBps, 50)
  const volNormNetSignal = netRet30Bps / volBps
  const horizonScaledGrossRet30Bps = alignedGrossRet30Bps * horizonScale
  const horizonScaledNetRet30Bps = horizonScaledGrossRet30Bps - roundTripCostBps
  const horizonScaledVolNormNetSignal = horizonScaledNetRet30Bps / volBps
  return {
    netRet30Bps,
    volBps,
    volNormNetSignal,
    horizonScaledGrossRet30Bps,
    horizonScaledNetRet30Bps,
    horizonScaledVolNormNetSignal,
    regulatoryFeeBps: validRegulatoryFeeBps,
  }
}

export type ObservedP2LegEconomicsRejectionKind =
  | 'MISSING_ORIGINATING_BARS'
  | 'INVALID_QUOTE'
  | 'SPREAD_EXCEEDS_CAP'
  | 'SIDE_TOB_BELOW_MIN'
  | 'QUOTE_TO_BAR_DRIFT'
  | 'ADVERSE_QUOTE_DRIFT'
  | 'MISSING_VOLATILITY'
  | 'INVALID_FEE_SCHEDULE'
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
  readonly remainingHoldMinutes?: number
  readonly baseHoldMinutes?: number
  readonly feeContext?: ObservedP2FeeContext
}): ObservedP2LegEconomicsResult => {
  const { symbol, side, startClose, endClose, quote, atrBps, remainingHoldMinutes, baseHoldMinutes, feeContext } = input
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
  const driftBps = relativeBps(quote.midPrice, endClose)
  if (!Number.isFinite(driftBps) || Math.abs(driftBps) > config.maxQuoteToBarDriftBps) {
    return {
      admitted: false,
      kind: 'QUOTE_TO_BAR_DRIFT',
      reason: `Xenon target ${symbol} quote-to-bar drift exceeds ${config.maxQuoteToBarDriftBps}bp`,
    }
  }
  if (sideSign * driftBps < -config.maxAdverseQuoteDriftBps) {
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
  const horizonScale = observedP2HorizonScale(remainingHoldMinutes, baseHoldMinutes)
  const regulatoryFeeBps =
    feeContext === undefined ? 0 : computeObservedP2RegulatoryFeeBps({ priceUsd: endClose, ...feeContext })
  if (!Number.isFinite(regulatoryFeeBps)) {
    return {
      admitted: false,
      kind: 'INVALID_FEE_SCHEDULE',
      reason: `Xenon target ${symbol} lacks a verified regulatory fee schedule`,
    }
  }
  const { netRet30Bps, volNormNetSignal, horizonScaledNetRet30Bps, horizonScaledVolNormNetSignal } =
    computeObservedP2NetSignal(sideSign, retBps, quote.spreadBps, atrBps, horizonScale, regulatoryFeeBps)
  if (!Number.isFinite(horizonScaledNetRet30Bps) || horizonScaledNetRet30Bps < config.minNetSignalBps) {
    return {
      admitted: false,
      kind: 'NET_RETURN_BELOW_MIN',
      reason: `Xenon target ${symbol} no longer confirms the ${config.minNetSignalBps}bp net rolling signal`,
    }
  }
  if (!Number.isFinite(horizonScaledVolNormNetSignal) || horizonScaledVolNormNetSignal < config.minVolNormNetSignal) {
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
