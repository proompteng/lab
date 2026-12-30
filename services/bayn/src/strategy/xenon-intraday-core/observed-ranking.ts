import { Result } from 'effect'

import { alpacaLimitPriceIncrementMicros } from '../../broker/alpaca-price'
import type { ExecutionModel } from '../../execution-model-contract'
import { equityFeeScheduleAt } from '../execution-model/fees'
import { intradayExecutionModel } from '../intraday-market'
import {
  defaultXenonIntradayCorePolicy,
  isRollingXenonMinute,
  rollingXenonSchedule,
  type XenonIntradayCorePolicy,
} from './policy'
import type { XenonCluster, XenonOrderSide, XenonSymbolMeta } from './signals'

export const OBSERVED_P2_EXPECTANCY_SCHEMA_VERSION = 'bayn.xenon-observed-p2-expectancy.v2' as const

export const OBSERVED_P2_RANKING_CONFIG = Object.freeze({
  schemaVersion: OBSERVED_P2_EXPECTANCY_SCHEMA_VERSION,
  minValidUniverseSymbols: 4,
  minPriorSessions: 10,
  maxPriorSessions: 10,
  minComponentSessions: 10,
  minSessionObservations: 16,
  minHoldMinutes: 15,
  referenceHoldMinutes: 149,
  minSymbolAtrBps: 50,
  maxAbsNormalizedInput: 3,
  maxAbsNormalizedTarget: 4,
  maxAbsDaySlope: 1,
  minDayFeatureMeanSquare: 1e-4,
  priorSlopeStd: 0.08,
  uncertaintyPenaltyZ: 0,
  minNetExpectedMoveBps: 1.0,
  shortBorrowFeeBps: 1.0,
  quantizationTicksRoundTrip: 2,
  maxObservedSpreadBps: 25,
  minObservedSideTobUsd: 5_000,
  maxQuoteToBarDriftBps: 35,
  maxAdverseQuoteDriftBps: 10,
  maxGraceCloseDriftBps: 25,
  maxCoreLegs: 2,
  maxCoreLegsPerCluster: 1,
  maxEtfLegs: 1,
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

export interface XenonObservedP2PriorSessionSummary {
  readonly checkpointCount: number
  readonly observationCount: number
  readonly benchCov: number
  readonly benchVar: number
  readonly breadthCov: number
  readonly breadthVar: number
  readonly relativeCov: number
  readonly relativeVar: number
}

export interface XenonObservedP2ShrinkageComponent {
  readonly sessionCount: number
  readonly meanSlope: number
  readonly dayVariance: number
  readonly seSquared: number
  readonly shrinkageWeight: number
  readonly shrunkSlope: number
  readonly posteriorVariance: number
}

export interface XenonObservedP2ExpectancyModel {
  readonly priorSessionCount: number
  readonly bench: XenonObservedP2ShrinkageComponent
  readonly breadth: XenonObservedP2ShrinkageComponent
  readonly relative: XenonObservedP2ShrinkageComponent
}

export interface XenonObservedP2CostBreakdown {
  readonly spreadBps: number
  readonly adverseQuoteDriftBps: number
  readonly quantizationBps: number
  readonly variableFeeBps: number
  readonly shortBorrowBps: number
  readonly totalCostBps: number
}

export interface XenonObservedP2Input {
  readonly quotes: readonly (XenonObservedQuote | null)[]
  readonly windowStats: readonly (XenonObservedBarWindowStats | null)[]
  readonly holdMinutes?: number
  readonly feeAt?: string
  readonly executionModelFees?: ExecutionModel['fees']
  readonly pinnedSides?: ReadonlyMap<string, XenonOrderSide>
  readonly graceReevaluation?: boolean
}

interface ObservedLeg {
  readonly si: number
  readonly sym: string
  readonly cluster: XenonCluster
  readonly px: number
}

interface ObservedCandidateOpportunity extends ObservedLeg {
  readonly retBps: number
  readonly atrBps: number
  readonly dvolUsd: number
  readonly windowDollarVolumeUsd: number
  readonly quote: XenonObservedQuote
  readonly driftBps: number
  readonly spreadBps: number
}

export type XenonObservedRankedCandidate = ObservedLeg &
  (
    | { readonly pinned: true }
    | {
        readonly pinned: false
        readonly score: number
        readonly expectedMoveBps: number
        readonly expectedMoveSeBps: number
        readonly netExpectedMoveBps: number
        readonly costBreakdown: XenonObservedP2CostBreakdown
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
  readonly expectancyModel: XenonObservedP2ExpectancyModel | null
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

const relativeBps = (price: number, reference: number): number => (price * 10_000) / reference - 10_000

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

const isValidCov = (value: number | undefined): value is number =>
  value !== undefined && Number.isFinite(value) && Math.abs(value) <= 12

const isValidVar = (value: number | undefined): value is number =>
  value !== undefined && Number.isFinite(value) && value >= 0 && value <= 9

const isValidPriorSessionSummary = (
  summary: XenonObservedP2PriorSessionSummary | null | undefined,
): summary is XenonObservedP2PriorSessionSummary => {
  if (summary === null || summary === undefined) return false
  if (!Number.isInteger(summary.checkpointCount) || summary.checkpointCount < 1) return false
  if (!Number.isInteger(summary.observationCount) || summary.observationCount < 1) return false
  return (
    isValidCov(summary.benchCov) &&
    isValidVar(summary.benchVar) &&
    isValidCov(summary.breadthCov) &&
    isValidVar(summary.breadthVar) &&
    isValidCov(summary.relativeCov) &&
    isValidVar(summary.relativeVar)
  )
}

const emptyComponent = (sessionCount = 0): XenonObservedP2ShrinkageComponent => ({
  sessionCount,
  meanSlope: 0,
  dayVariance: 0,
  seSquared: 0,
  shrinkageWeight: 0,
  shrunkSlope: 0,
  posteriorVariance: 0,
})

export const summarizePriorSessionExpectancy = (input: {
  readonly totalMinutes: number
  readonly symbols: readonly Pick<XenonSymbolMeta, 'symbol' | 'cluster' | 'candidateSymbol'>[]
  readonly checkpointClosesBySymbol: Readonly<Record<string, ReadonlyMap<number, number>>>
  readonly priorAtr10BpsBySymbol: Readonly<Record<string, number | null | undefined>>
  readonly priorDvol10UsdBySymbol?: Readonly<Record<string, number | null | undefined>>
  readonly policy?: Pick<
    XenonIntradayCorePolicy,
    'candidateSymbols' | 'hardFlatBeforeCloseMinutes' | 'p2MidHoldMinutes' | 'p2MidExitMinute'
  >
}): XenonObservedP2PriorSessionSummary | null => {
  const { totalMinutes, symbols, checkpointClosesBySymbol, priorAtr10BpsBySymbol, priorDvol10UsdBySymbol } = input
  if (!Number.isInteger(totalMinutes) || totalMinutes <= 0) return null
  const policy = input.policy ?? defaultXenonIntradayCorePolicy
  const config = OBSERVED_P2_RANKING_CONFIG
  const approved = new Set(policy.candidateSymbols)
  const seen = new Set<string>()
  const validSymbols: {
    readonly si: number
    readonly sym: string
    readonly cluster: XenonCluster
    readonly atrBps: number
    readonly dvolUsd: number
    readonly closes: ReadonlyMap<number, number>
  }[] = []
  const validAtrs: number[] = []

  for (const [si, meta] of symbols.entries()) {
    if (meta.candidateSymbol === false || !approved.has(meta.symbol)) continue
    if (seen.has(meta.symbol)) return null
    seen.add(meta.symbol)
    const rawAtr = priorAtr10BpsBySymbol[meta.symbol]
    if (rawAtr === null || rawAtr === undefined || !Number.isFinite(rawAtr) || rawAtr <= 20) continue
    const closes = checkpointClosesBySymbol[meta.symbol]
    if (closes === undefined) continue
    const atrBps = Math.max(rawAtr, config.minSymbolAtrBps)
    const rawDv = priorDvol10UsdBySymbol?.[meta.symbol]
    const dvolUsd = rawDv !== null && rawDv !== undefined && Number.isFinite(rawDv) && rawDv > 0 ? rawDv : 0
    validAtrs.push(atrBps)
    validSymbols.push({ si, sym: meta.symbol, cluster: meta.cluster, atrBps, dvolUsd, closes })
  }

  if (validAtrs.length < config.minValidUniverseSymbols) return null
  const medAtr = Math.max(medianFinite(validAtrs), config.minSymbolAtrBps)
  if (!Number.isFinite(medAtr)) return null

  const flattenMin = Math.max(1, totalMinutes - policy.hardFlatBeforeCloseMinutes)
  const exitCap = Math.min(policy.p2MidExitMinute, flattenMin - 5)

  let checkpointCount = 0
  let observationCount = 0
  let sumXXBench = 0
  let sumXYBench = 0
  let sumXXBreadth = 0
  let sumXYBreadth = 0
  let sumXXRel = 0
  let sumXYRel = 0

  for (let m = rollingXenonSchedule.firstMinute; m < totalMinutes; m += rollingXenonSchedule.intervalMinutes) {
    if (!isRollingXenonMinute(m, totalMinutes)) continue
    const exitMinute = Math.min(m + policy.p2MidHoldMinutes, exitCap)
    const holdMinutes = exitMinute - m
    if (holdMinutes < config.minHoldMinutes || exitMinute >= totalMinutes) continue
    const lookbackMinute = m - rollingXenonSchedule.lookbackMinutes
    if (lookbackMinute < 0) continue

    const validRows: {
      readonly si: number
      readonly sym: string
      readonly cluster: XenonCluster
      readonly atrBps: number
      readonly dvolUsd: number
      readonly ret30Bps: number
      readonly fwdBps: number
    }[] = []
    const ret30s: number[] = []
    for (const row of validSymbols) {
      const c0 = row.closes.get(lookbackMinute)
      const cm = row.closes.get(m)
      const cf = row.closes.get(exitMinute)
      if (
        c0 === undefined ||
        cm === undefined ||
        cf === undefined ||
        !Number.isFinite(c0) ||
        !Number.isFinite(cm) ||
        !Number.isFinite(cf) ||
        c0 <= 0 ||
        cm <= 0 ||
        cf <= 0
      ) {
        continue
      }
      const ret30Bps = relativeBps(cm, c0)
      const fwdBps = relativeBps(cf, cm)
      if (!Number.isFinite(ret30Bps) || !Number.isFinite(fwdBps)) continue
      ret30s.push(ret30Bps)
      validRows.push({
        si: row.si,
        sym: row.sym,
        cluster: row.cluster,
        atrBps: row.atrBps,
        dvolUsd: row.dvolUsd,
        ret30Bps,
        fwdBps,
      })
    }

    if (validRows.length < config.minValidUniverseSymbols) continue
    const medRet30 = medianFinite(ret30s)
    if (!Number.isFinite(medRet30)) continue

    let benchRet = medRet30
    let benchAtr = medAtr
    let bestDvol = -1
    let bestSym = ''
    let bestSi = Number.POSITIVE_INFINITY
    for (const row of validRows) {
      if (row.cluster !== 'BROAD_INDEX') continue
      if (
        row.dvolUsd > bestDvol ||
        (row.dvolUsd === bestDvol && (row.si < bestSi || (row.si === bestSi && row.sym < bestSym)))
      ) {
        bestDvol = row.dvolUsd
        bestSi = row.si
        bestSym = row.sym
        benchRet = row.ret30Bps
        benchAtr = row.atrBps
      }
    }

    const horizonInvScale = Math.sqrt(config.referenceHoldMinutes / holdMinutes)
    const zBench = clip(benchRet / benchAtr, -config.maxAbsNormalizedInput, config.maxAbsNormalizedInput)
    const zBreadth = clip((medRet30 - benchRet) / medAtr, -config.maxAbsNormalizedInput, config.maxAbsNormalizedInput)

    for (const row of validRows) {
      const zRel = clip((row.ret30Bps - medRet30) / row.atrBps, -config.maxAbsNormalizedInput, config.maxAbsNormalizedInput)
      const yNorm = clip(
        (row.fwdBps / row.atrBps) * horizonInvScale,
        -config.maxAbsNormalizedTarget,
        config.maxAbsNormalizedTarget,
      )
      sumXXBench += zBench * zBench
      sumXYBench += zBench * yNorm
      sumXXBreadth += zBreadth * zBreadth
      sumXYBreadth += zBreadth * yNorm
      sumXXRel += zRel * zRel
      sumXYRel += zRel * yNorm
      observationCount += 1
    }
    checkpointCount += 1
  }

  if (checkpointCount === 0 || observationCount < config.minSessionObservations) return null

  const benchCov = sumXYBench / observationCount
  const benchVar = sumXXBench / observationCount
  const breadthCov = sumXYBreadth / observationCount
  const breadthVar = sumXXBreadth / observationCount
  const relativeCov = sumXYRel / observationCount
  const relativeVar = sumXXRel / observationCount

  if (
    !isValidCov(benchCov) ||
    !isValidVar(benchVar) ||
    !isValidCov(breadthCov) ||
    !isValidVar(breadthVar) ||
    !isValidCov(relativeCov) ||
    !isValidVar(relativeVar)
  ) {
    return null
  }
  if (
    benchVar < config.minDayFeatureMeanSquare &&
    breadthVar < config.minDayFeatureMeanSquare &&
    relativeVar < config.minDayFeatureMeanSquare
  ) {
    return null
  }

  return { checkpointCount, observationCount, benchCov, benchVar, breadthCov, breadthVar, relativeCov, relativeVar }
}

const fitShrinkageComponent = (
  covValues: readonly number[],
  varValues: readonly number[],
): XenonObservedP2ShrinkageComponent => {
  const config = OBSERVED_P2_RANKING_CONFIG
  const k = covValues.length
  if (k < config.minComponentSessions || varValues.length !== k) return emptyComponent(k)

  let sumCov = 0
  let sumVar = 0
  for (let i = 0; i < k; i++) {
    sumCov += covValues[i]!
    sumVar += varValues[i]!
  }
  const meanCov = sumCov / k
  const meanVar = sumVar / k
  if (!Number.isFinite(meanCov) || !Number.isFinite(meanVar) || meanVar < config.minDayFeatureMeanSquare) {
    return emptyComponent(0)
  }

  // Equal-day-weighted pooled slope (each independent day has weight 1) with cluster-robust sandwich SE.
  const meanSlope = clip(meanCov / meanVar, -config.maxAbsDaySlope, config.maxAbsDaySlope)
  const residuals: number[] = []
  let resSum = 0
  for (let i = 0; i < k; i++) {
    const r = covValues[i]! - meanSlope * varValues[i]!
    residuals.push(r)
    resSum += r
  }
  const resMean = resSum / k
  let ss = 0
  for (const r of residuals) {
    const d = r - resMean
    ss += d * d
  }
  const dayResidualVar = ss / (k - 1)
  const dayVariance = dayResidualVar / (meanVar * meanVar)
  const seSquared = dayVariance / k
  const priorVar = config.priorSlopeStd * config.priorSlopeStd
  const denom = priorVar + seSquared
  const shrinkageWeight = denom > 0 ? priorVar / denom : 0
  const shrunkSlope = shrinkageWeight * meanSlope
  const posteriorVariance = denom > 0 ? (priorVar * seSquared) / denom : 0

  if (
    !Number.isFinite(meanSlope) ||
    !Number.isFinite(dayVariance) ||
    !Number.isFinite(seSquared) ||
    !Number.isFinite(shrinkageWeight) ||
    !Number.isFinite(shrunkSlope) ||
    !Number.isFinite(posteriorVariance)
  ) {
    return emptyComponent(0)
  }

  return { sessionCount: k, meanSlope, dayVariance, seSquared, shrinkageWeight, shrunkSlope, posteriorVariance }
}

export const fitObservedP2ExpectancyModel = (
  priorSessions: readonly (XenonObservedP2PriorSessionSummary | null | undefined)[],
): XenonObservedP2ExpectancyModel | null => {
  const config = OBSERVED_P2_RANKING_CONFIG
  const window = priorSessions.slice(-config.maxPriorSessions)
  const validDays: XenonObservedP2PriorSessionSummary[] = []
  for (const summary of window) {
    if (isValidPriorSessionSummary(summary)) validDays.push(summary)
  }
  if (validDays.length < config.minPriorSessions) return null

  const bench = fitShrinkageComponent(
    validDays.map((d) => d.benchCov),
    validDays.map((d) => d.benchVar),
  )
  const breadth = fitShrinkageComponent(
    validDays.map((d) => d.breadthCov),
    validDays.map((d) => d.breadthVar),
  )
  const relative = fitShrinkageComponent(
    validDays.map((d) => d.relativeCov),
    validDays.map((d) => d.relativeVar),
  )
  if (
    bench.sessionCount < config.minComponentSessions &&
    breadth.sessionCount < config.minComponentSessions &&
    relative.sessionCount < config.minComponentSessions
  ) {
    return null
  }
  return { priorSessionCount: validDays.length, bench, breadth, relative }
}

export const estimateObservedP2RoundTripCostBps = (input: {
  readonly symbol: string
  readonly side: 1 | -1
  readonly barClosePrice: number
  readonly quote: XenonObservedQuote
  readonly feeAt?: string
  readonly executionModelFees?: ExecutionModel['fees']
}): XenonObservedP2CostBreakdown | null => {
  const { side, barClosePrice, quote, feeAt, executionModelFees } = input
  if (!Number.isFinite(barClosePrice) || barClosePrice <= 0 || !isValidPositiveQuote(quote)) return null
  const config = OBSERVED_P2_RANKING_CONFIG
  const spreadBps = quote.spreadBps
  const driftBps = relativeBps(quote.midPrice, barClosePrice)
  if (!Number.isFinite(driftBps)) return null
  const adverseQuoteDriftBps = Math.max(0, side * driftBps)

  const midMicros = BigInt(Math.max(1, Math.round(quote.midPrice * 1_000_000)))
  const tickUsd = Number(alpacaLimitPriceIncrementMicros(midMicros)) / 1_000_000
  const quantizationBps = config.quantizationTicksRoundTrip * (tickUsd / quote.midPrice) * 10_000

  const baseFees = executionModelFees ?? intradayExecutionModel.fees
  let resolvedFees: ExecutionModel['fees']
  if (feeAt !== undefined) {
    const resolved = equityFeeScheduleAt({ fees: baseFees }, feeAt)
    if (Result.isFailure(resolved)) return null
    resolvedFees = resolved.success
  } else {
    resolvedFees = baseFees
  }

  const tafSellPerShareMicros = Number(resolvedFees.tafSellPerShareMicros)
  const catPerShareMicros = Number(resolvedFees.catPerShareMicros)
  if (!Number.isFinite(tafSellPerShareMicros) || tafSellPerShareMicros < 0) return null
  if (!Number.isFinite(catPerShareMicros) || catPerShareMicros < 0) return null

  const commissionRoundTripBps = 2 * resolvedFees.commissionBps
  const secSellBps = resolvedFees.secSellBps
  const tafSellBps = (tafSellPerShareMicros / 1_000_000 / quote.midPrice) * 10_000
  const catRoundTripBps = 2 * (catPerShareMicros / 1_000_000 / quote.midPrice) * 10_000
  const variableFeeBps = commissionRoundTripBps + secSellBps + tafSellBps + catRoundTripBps
  const shortBorrowBps = side < 0 ? config.shortBorrowFeeBps : 0
  const totalCostBps = spreadBps + adverseQuoteDriftBps + quantizationBps + variableFeeBps + shortBorrowBps

  if (
    !Number.isFinite(spreadBps) ||
    spreadBps < 0 ||
    !Number.isFinite(adverseQuoteDriftBps) ||
    adverseQuoteDriftBps < 0 ||
    !Number.isFinite(quantizationBps) ||
    quantizationBps < 0 ||
    !Number.isFinite(variableFeeBps) ||
    variableFeeBps < 0 ||
    !Number.isFinite(shortBorrowBps) ||
    shortBorrowBps < 0 ||
    !Number.isFinite(totalCostBps) ||
    totalCostBps < 0
  ) {
    return null
  }

  return { spreadBps, adverseQuoteDriftBps, quantizationBps, variableFeeBps, shortBorrowBps, totalCostBps }
}

const compareRankedCandidates = (a: XenonObservedRankedCandidate, b: XenonObservedRankedCandidate): number => {
  if (a.pinned) return b.pinned ? a.si - b.si : -1
  if (b.pinned) return 1
  if (b.score !== a.score) return b.score - a.score
  if (a.spreadBps !== b.spreadBps) return a.spreadBps - b.spreadBps
  if (b.sideTobUsd !== a.sideTobUsd) return b.sideTobUsd - a.sideTobUsd
  return a.si - b.si
}

const compareBenchmarks = (a: ObservedCandidateOpportunity, b: ObservedCandidateOpportunity): number =>
  (Math.abs(a.spreadBps - b.spreadBps) > 1e-9 ? a.spreadBps - b.spreadBps : 0) ||
  b.dvolUsd - a.dvolUsd ||
  b.windowDollarVolumeUsd - a.windowDollarVolumeUsd ||
  a.si - b.si

const emptySelection = (
  rqBps: number | null,
  rqBenchmarkAtr10Bps: number | null,
  shortEligibilitySymbols: readonly string[] = [],
  expectancyModel: XenonObservedP2ExpectancyModel | null = null,
): XenonObservedP2Selection => ({
  rqBps,
  rqBenchmarkAtr10Bps,
  side: null,
  coreLegs: [],
  etfLegs: [],
  shortEligibilitySymbols,
  netSignalBpsBySymbol: new Map(),
  expectancyModel,
})

const buildBasketForSide = (
  pinnedCore: readonly XenonObservedRankedCandidate[],
  pinnedEtf: readonly XenonObservedRankedCandidate[],
  sideCorePool: readonly XenonObservedRankedCandidate[],
  sideEtfPool: readonly XenonObservedRankedCandidate[],
): {
  readonly coreLegs: readonly XenonObservedRankedCandidate[]
  readonly etfLegs: readonly XenonObservedRankedCandidate[]
  readonly totalNetExpectedMoveBps: number
  readonly topNetExpectedMoveBps: number
} => {
  const config = OBSERVED_P2_RANKING_CONFIG
  const coreLegs: XenonObservedRankedCandidate[] = []
  const clusterCounts = new Map<XenonCluster, number>()
  const combinedCore = [...pinnedCore, ...sideCorePool].sort(compareRankedCandidates)
  for (const candidate of combinedCore) {
    if (coreLegs.length >= config.maxCoreLegs) break
    const count = clusterCounts.get(candidate.cluster) ?? 0
    if (count >= config.maxCoreLegsPerCluster) continue
    coreLegs.push(candidate)
    clusterCounts.set(candidate.cluster, count + 1)
  }
  const etfLegs = [...pinnedEtf, ...sideEtfPool].sort(compareRankedCandidates).slice(0, config.maxEtfLegs)
  let totalNetExpectedMoveBps = 0
  let topNetExpectedMoveBps = Number.NEGATIVE_INFINITY
  for (const leg of [...coreLegs, ...etfLegs]) {
    if (!leg.pinned) {
      totalNetExpectedMoveBps += leg.netExpectedMoveBps
      if (leg.netExpectedMoveBps > topNetExpectedMoveBps) topNetExpectedMoveBps = leg.netExpectedMoveBps
    }
  }
  return {
    coreLegs,
    etfLegs,
    totalNetExpectedMoveBps,
    topNetExpectedMoveBps: Number.isFinite(topNetExpectedMoveBps) ? topNetExpectedMoveBps : 0,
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
  readonly originatingClose: number | undefined
  readonly endClose: number | undefined
  readonly quote: XenonObservedQuote | null | undefined
  readonly windowStats: XenonObservedBarWindowStats | null | undefined
  readonly atrBps: number | undefined
}): string | undefined => {
  const { symbol, side, originatingClose, endClose, quote, windowStats, atrBps } = input
  if (originatingClose === undefined || endClose === undefined) {
    return `Xenon target ${symbol} lacks completed rolling evidence`
  }
  if (!Number.isFinite(originatingClose) || originatingClose <= 0 || !Number.isFinite(endClose) || endClose <= 0) {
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
  if (!isValidObservedWindowStats(windowStats)) {
    return `Xenon target ${symbol} lacks valid rolling window evidence during grace`
  }
  // Symmetric close-drift check supports both continuation and reversal legs without momentum coupling.
  if (
    Math.abs(endClose - originatingClose) * 10_000 >
    originatingClose * config.maxGraceCloseDriftBps + originatingClose * 1e-6
  ) {
    return `Xenon target ${symbol} drifted more than ${config.maxGraceCloseDriftBps}bp during grace (${side})`
  }
  return undefined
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
  readonly priorSessions?: readonly (XenonObservedP2PriorSessionSummary | null | undefined)[]
  readonly eligibleCandidate?: (symbol: string, side: XenonOrderSide) => boolean
  readonly pinnedSymbols?: ReadonlySet<string>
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
    priorSessions,
    eligibleCandidate,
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
    observed.windowStats.length !== nSym
  ) {
    return emptySelection(null, null)
  }

  const config = OBSERVED_P2_RANKING_CONFIG
  const graceReevaluation = observed.graceReevaluation === true
  const holdMinutes = observed.holdMinutes ?? policy.p2MidHoldMinutes
  if (!Number.isFinite(holdMinutes) || holdMinutes < config.minHoldMinutes) {
    return emptySelection(null, null)
  }
  const horizonScale = Math.sqrt(Math.min(holdMinutes, config.referenceHoldMinutes) / config.referenceHoldMinutes)
  const expectancyModel = fitObservedP2ExpectancyModel(priorSessions ?? [])
  if (expectancyModel === null) return emptySelection(null, null)

  const approved = new Set(policy.candidateSymbols)
  const seen = new Set<string>()
  const validReturns: number[] = []
  const validAtrs: number[] = []
  const benchmarks: ObservedCandidateOpportunity[] = []
  const rawCandidates: ObservedCandidateOpportunity[] = []
  const pinnedCore: XenonObservedRankedCandidate[] = []
  const pinnedEtf: XenonObservedRankedCandidate[] = []
  let pinnedSide: 1 | -1 | undefined

  for (const [si, meta] of symbols.entries()) {
    if (meta.candidateSymbol === false || !approved.has(meta.symbol)) continue
    if (seen.has(meta.symbol)) return emptySelection(null, null, [], expectancyModel)
    seen.add(meta.symbol)
    const px = cm[si]
    if (valM[si] !== true || px === undefined || !Number.isFinite(px) || px <= 0) continue

    const leg = { si, sym: meta.symbol, cluster: meta.cluster, px }
    const pinned = pinnedSymbols?.has(meta.symbol) === true
    if (pinned) {
      const sideTag = observed.pinnedSides?.get(meta.symbol)
      if (sideTag !== undefined) {
        const numericSide: 1 | -1 = sideTag === 'LONG' ? 1 : -1
        if (pinnedSide !== undefined && pinnedSide !== numericSide) {
          return emptySelection(null, null, [], expectancyModel)
        }
        pinnedSide = numericSide
      }
      const pool = meta.cluster === 'BROAD_INDEX' ? pinnedEtf : pinnedCore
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
    if (
      !graceReevaluation &&
      driftBps !== null &&
      (!Number.isFinite(driftBps) || Math.abs(driftBps) > config.maxQuoteToBarDriftBps)
    ) {
      continue
    }

    validReturns.push(retBps)
    const atrBps = atr[si]
    if (atrBps !== undefined && Number.isFinite(atrBps) && atrBps > 0) {
      validAtrs.push(Math.max(atrBps, config.minSymbolAtrBps))
    }

    if (quote === null || driftBps === null) continue
    if (
      quote.askPrice * (20_000 - config.maxObservedSpreadBps) >
      quote.bidPrice * (20_000 + config.maxObservedSpreadBps)
    ) {
      continue
    }
    if (atrBps === undefined || !Number.isFinite(atrBps) || atrBps <= 0) continue

    const dv = dvol[si]
    const opportunity: ObservedCandidateOpportunity = {
      ...leg,
      retBps,
      atrBps,
      dvolUsd: dv !== undefined && Number.isFinite(dv) && dv > 0 ? dv : 0,
      windowDollarVolumeUsd: stats.windowDollarVolumeUsd,
      quote,
      driftBps,
      spreadBps: quote.spreadBps,
    }
    if (meta.cluster === 'BROAD_INDEX') benchmarks.push(opportunity)
    if (!pinned) rawCandidates.push(opportunity)
  }

  if (validReturns.length < config.minValidUniverseSymbols || validAtrs.length < config.minValidUniverseSymbols) {
    return emptySelection(null, null, [], expectancyModel)
  }
  const universeMedianRetBps = medianFinite(validReturns)
  const universeMedianAtrRaw = medianFinite(validAtrs)
  if (!Number.isFinite(universeMedianRetBps) || !Number.isFinite(universeMedianAtrRaw)) {
    return emptySelection(null, null, [], expectancyModel)
  }
  const universeMedianAtrBps = Math.max(universeMedianAtrRaw, config.minSymbolAtrBps)
  const benchmark = benchmarks.sort(compareBenchmarks)[0]
  const rqBps = benchmark?.retBps ?? universeMedianRetBps
  const rqBenchmarkAtr10Bps = benchmark?.atrBps ?? null
  const benchVolBps = Math.max(benchmark?.atrBps ?? universeMedianAtrBps, config.minSymbolAtrBps)

  const zBench = clip(rqBps / benchVolBps, -config.maxAbsNormalizedInput, config.maxAbsNormalizedInput)
  const zBreadth = clip(
    (universeMedianRetBps - rqBps) / universeMedianAtrBps,
    -config.maxAbsNormalizedInput,
    config.maxAbsNormalizedInput,
  )

  const pinnedClusters = new Set(pinnedCore.map((leg) => leg.cluster))
  const shortEligibilitySet = new Set<string>()
  const longCorePool: XenonObservedRankedCandidate[] = []
  const longEtfPool: XenonObservedRankedCandidate[] = []
  const shortCorePool: XenonObservedRankedCandidate[] = []
  const shortEtfPool: XenonObservedRankedCandidate[] = []

  for (const opp of rawCandidates) {
    const { si, sym, cluster, px, retBps, atrBps, quote, driftBps, spreadBps } = opp
    const volBps = Math.max(atrBps, config.minSymbolAtrBps)
    const zRel = clip((retBps - universeMedianRetBps) / volBps, -config.maxAbsNormalizedInput, config.maxAbsNormalizedInput)
    const expectedMoveBps =
      (expectancyModel.bench.shrunkSlope * zBench +
        expectancyModel.breadth.shrunkSlope * zBreadth +
        expectancyModel.relative.shrunkSlope * zRel) *
      volBps *
      horizonScale
    const expectedMoveSeBps =
      Math.sqrt(
        expectancyModel.bench.posteriorVariance * zBench * zBench +
          expectancyModel.breadth.posteriorVariance * zBreadth * zBreadth +
          expectancyModel.relative.posteriorVariance * zRel * zRel,
      ) *
      volBps *
      horizonScale
    if (!Number.isFinite(expectedMoveBps) || expectedMoveBps === 0 || !Number.isFinite(expectedMoveSeBps)) continue

    const candidateSide: 1 | -1 = expectedMoveBps > 0 ? 1 : -1
    if (pinnedSide !== undefined && candidateSide !== pinnedSide) continue
    if (!graceReevaluation && candidateSide * driftBps < -config.maxAdverseQuoteDriftBps) continue

    const sideTobUsd = candidateSide > 0 ? quote.askNotionalUsd : quote.bidNotionalUsd
    if (sideTobUsd < config.minObservedSideTobUsd) continue

    const costBreakdown = estimateObservedP2RoundTripCostBps({
      symbol: sym,
      side: candidateSide,
      barClosePrice: graceReevaluation ? quote.midPrice : px,
      quote,
      ...(observed.feeAt === undefined ? {} : { feeAt: observed.feeAt }),
      ...(observed.executionModelFees === undefined ? {} : { executionModelFees: observed.executionModelFees }),
    })
    if (costBreakdown === null) continue

    const netExpectedMoveBps =
      Math.abs(expectedMoveBps) - config.uncertaintyPenaltyZ * expectedMoveSeBps - costBreakdown.totalCostBps
    if (!Number.isFinite(netExpectedMoveBps) || netExpectedMoveBps < config.minNetExpectedMoveBps) continue

    const orderSide: XenonOrderSide = candidateSide > 0 ? 'LONG' : 'SHORT'
    if (eligibleCandidate !== undefined && eligibleCandidate(sym, orderSide) !== true) continue

    const etf = cluster === 'BROAD_INDEX'
    if (candidateSide < 0 && (etf || !pinnedClusters.has(cluster))) {
      shortEligibilitySet.add(sym)
    }

    const ranked: XenonObservedRankedCandidate = {
      si,
      sym,
      cluster,
      px,
      pinned: false,
      score: netExpectedMoveBps,
      expectedMoveBps,
      expectedMoveSeBps,
      netExpectedMoveBps,
      costBreakdown,
      spreadBps,
      sideTobUsd,
    }
    if (candidateSide > 0) {
      ;(etf ? longEtfPool : longCorePool).push(ranked)
    } else {
      ;(etf ? shortEtfPool : shortCorePool).push(ranked)
    }
  }

  const shortEligibilitySymbols = [...shortEligibilitySet]
  let selectedSide: 1 | -1
  let selectedBasket: ReturnType<typeof buildBasketForSide>

  if (pinnedSide !== undefined) {
    selectedSide = pinnedSide
    selectedBasket =
      pinnedSide > 0
        ? buildBasketForSide(pinnedCore, pinnedEtf, longCorePool, longEtfPool)
        : buildBasketForSide(pinnedCore, pinnedEtf, shortCorePool, shortEtfPool)
  } else {
    const longBasket = buildBasketForSide(pinnedCore, pinnedEtf, longCorePool, longEtfPool)
    const shortBasket = buildBasketForSide(pinnedCore, pinnedEtf, shortCorePool, shortEtfPool)
    const hasLong = longBasket.coreLegs.length > 0 || longBasket.etfLegs.length > 0
    const hasShort = shortBasket.coreLegs.length > 0 || shortBasket.etfLegs.length > 0
    if (!hasLong && !hasShort) {
      return emptySelection(rqBps, rqBenchmarkAtr10Bps, shortEligibilitySymbols, expectancyModel)
    }
    if (hasLong && !hasShort) {
      selectedSide = 1
      selectedBasket = longBasket
    } else if (!hasLong && hasShort) {
      selectedSide = -1
      selectedBasket = shortBasket
    } else if (longBasket.totalNetExpectedMoveBps !== shortBasket.totalNetExpectedMoveBps) {
      selectedSide = longBasket.totalNetExpectedMoveBps > shortBasket.totalNetExpectedMoveBps ? 1 : -1
      selectedBasket = selectedSide > 0 ? longBasket : shortBasket
    } else if (longBasket.topNetExpectedMoveBps !== shortBasket.topNetExpectedMoveBps) {
      selectedSide = longBasket.topNetExpectedMoveBps > shortBasket.topNetExpectedMoveBps ? 1 : -1
      selectedBasket = selectedSide > 0 ? longBasket : shortBasket
    } else {
      selectedSide = 1
      selectedBasket = longBasket
    }
  }

  const { coreLegs, etfLegs } = selectedBasket
  if (coreLegs.length === 0 && etfLegs.length === 0) {
    return emptySelection(rqBps, rqBenchmarkAtr10Bps, shortEligibilitySymbols, expectancyModel)
  }

  const netSignalBpsBySymbol = new Map<string, number>()
  for (const leg of [...coreLegs, ...etfLegs]) {
    if (!leg.pinned) netSignalBpsBySymbol.set(leg.sym, selectedSide * leg.netExpectedMoveBps)
  }

  return {
    rqBps,
    rqBenchmarkAtr10Bps,
    side: selectedSide,
    coreLegs,
    etfLegs,
    shortEligibilitySymbols: selectedSide === -1 ? [...shortEligibilitySet] : [],
    netSignalBpsBySymbol,
    expectancyModel,
  }
}
