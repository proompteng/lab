import { quantizeInstrumentPriceMicros } from '@/src/broker/alpaca-price'
import { compareCodePoint } from '@/src/compare'
import type { IntersessionLiquidityReversalPolicy } from './policy'

export type IntersessionOrderSide = 'LONG' | 'SHORT'

export interface CompletedSessionBarSummary {
  readonly sessionDate: string
  readonly open: number
  readonly high: number
  readonly low: number
  readonly close: number
}

export interface ObservedEntryQuote {
  readonly bidPrice: number
  readonly askPrice: number
  readonly spreadBps?: number
}

export interface IntersessionCandidateObservation {
  readonly symbol: string
  readonly referencePrice: number
  readonly priorWindowDollarVolumeUsd: number | null
  readonly observedQuote?: ObservedEntryQuote | null
}

export interface IntersessionProtectiveBracketMicros {
  readonly entryLimitPriceMicros: bigint
  readonly stopPriceMicros: bigint
  readonly stopLimitPriceMicros: bigint
  readonly stopDistanceBps: number
}

export interface IntersessionPlannedEntry {
  readonly symbol: string
  readonly side: IntersessionOrderSide
  readonly dislocationZ: number
  readonly atr14Ratio: number
  readonly priorIntradayReturn: number
  readonly shares: number
  readonly targetWeight: number
  readonly notionalUsd: number
  readonly notionalMicros: bigint
  readonly stopDistanceRatio: number
  readonly stopPrice: number
  readonly bracketMicros: IntersessionProtectiveBracketMicros
  readonly flattenMinuteFromOpen: number
}

export type IntersessionRejectionReason =
  | 'NON_CANDIDATE'
  | 'INSUFFICIENT_HISTORY'
  | 'BELOW_DISLOCATION_THRESHOLD'
  | 'INVALID_REFERENCE_PRICE'
  | 'MISSING_VOLUME'
  | 'SPREAD_GUARD_REJECTED'
  | 'BELOW_MIN_NOTIONAL'
  | 'INVALID_BRACKET'
  | 'SESSION_TOO_SHORT'

export interface IntersessionPlanResult {
  readonly sessionDate: string
  readonly entryMinuteFromOpen: number
  readonly flattenMinuteFromOpen: number
  readonly portfolioScale: number
  readonly grossWeight: number
  readonly netWeight: number
  readonly buyingPowerWeight: number
  readonly aggregateOpenRiskBps: number
  readonly entries: readonly IntersessionPlannedEntry[]
  readonly rejected: Readonly<Record<string, IntersessionRejectionReason>>
}

export interface IntersessionMinuteBar {
  readonly open: number
  readonly high: number
  readonly low: number
  readonly close: number
}

export type IntersessionExitDecision =
  | { readonly exitMinute: number; readonly exitPrice: number; readonly reason: 'STOP' | 'HARD_FLAT' }
  | { readonly exitMinute: number; readonly exitPrice: null; readonly reason: 'UNPRICED' }

export interface CausalSessionIndicators {
  readonly atr14Ratio: number
  readonly priorIntradayReturn: number
  readonly validSessions: number
}

const BPS_BIG = 10_000n
const CENT_MICROS = 10_000n

const isPositiveFinite = (value: number | null | undefined): value is number =>
  value !== null && value !== undefined && Number.isFinite(value) && value > 0

const clamp = (value: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, value))

const usdToMicros = (priceUsd: number): bigint => {
  const scaled = Math.round(priceUsd * 1_000_000)
  return Number.isSafeInteger(scaled) && scaled > 0 ? BigInt(scaled) : 0n
}

/**
 * Computes strictly causal prior-session intraday return and trailing ATR ratio.
 *
 * Economic separation: `priorIntradayReturn = close[d-1] / open[d-1] - 1` uses ONLY
 * regular-session open-to-close movement from the most recent completed session,
 * excluding overnight news gaps.
 *
 * True-range percentage for session `i` requires `history[i - 1].close` as `prevClose`.
 * Up to `lookbackSessions` most-recent true-range observations are averaged; requires at
 * least `minimumSessions` finite positive observations or fails closed (`null`).
 */
export const computeCausalSessionIndicators = (
  history: readonly CompletedSessionBarSummary[],
  lookbackSessions: number,
  minimumSessions: number,
  beforeSessionDate?: string,
): CausalSessionIndicators | null => {
  if (
    !Number.isInteger(lookbackSessions) ||
    !Number.isInteger(minimumSessions) ||
    lookbackSessions <= 0 ||
    minimumSessions <= 0 ||
    minimumSessions > lookbackSessions
  ) {
    return null
  }
  const eligible =
    beforeSessionDate === undefined
      ? history
      : history.filter((row) => compareCodePoint(row.sessionDate, beforeSessionDate) < 0)
  if (eligible.length < 2) return null

  const sorted = [...eligible].sort((a, b) => compareCodePoint(a.sessionDate, b.sessionDate))
  if (sorted.some((bar, i) => i > 0 && sorted[i - 1]?.sessionDate === bar.sessionDate)) return null
  const latest = sorted.at(-1)
  if (
    latest === undefined ||
    !isPositiveFinite(latest.open) ||
    !isPositiveFinite(latest.high) ||
    !isPositiveFinite(latest.low) ||
    !isPositiveFinite(latest.close) ||
    latest.high < Math.max(latest.open, latest.close) ||
    latest.low > Math.min(latest.open, latest.close)
  ) {
    return null
  }
  const priorIntradayReturn = latest.close / latest.open - 1

  const trueRanges: number[] = []
  const startIdx = Math.max(1, sorted.length - lookbackSessions)
  for (let i = startIdx; i < sorted.length; i++) {
    const cur = sorted[i]
    const prev = sorted[i - 1]
    if (
      cur === undefined ||
      prev === undefined ||
      !isPositiveFinite(prev.close) ||
      !isPositiveFinite(cur.high) ||
      !isPositiveFinite(cur.low) ||
      cur.high < cur.low
    ) {
      continue
    }
    const tr = (Math.max(cur.high, prev.close) - Math.min(cur.low, prev.close)) / prev.close
    if (Number.isFinite(tr) && tr > 0) {
      trueRanges.push(tr)
    }
  }

  if (trueRanges.length < minimumSessions) return null
  let sum = 0
  for (const tr of trueRanges) sum += tr
  const atr14Ratio = sum / trueRanges.length
  if (!Number.isFinite(atr14Ratio) || atr14Ratio <= 0) return null

  return {
    atr14Ratio,
    priorIntradayReturn,
    validSessions: trueRanges.length,
  }
}

/**
 * Evaluates a two-sided observed entry quote spread in basis points.
 * Fails closed (`null`) for missing, zero, negative, non-finite, or crossed quotes.
 */
export const evaluateObservedSpreadBps = (quote: ObservedEntryQuote | null | undefined): number | null => {
  if (quote === null || quote === undefined) return null
  if (!isPositiveFinite(quote.bidPrice) || !isPositiveFinite(quote.askPrice) || quote.askPrice < quote.bidPrice) {
    return null
  }
  if (quote.spreadBps !== undefined) {
    if (!Number.isFinite(quote.spreadBps) || quote.spreadBps < 0) return null
  }
  const mid = 0.5 * (quote.bidPrice + quote.askPrice)
  const computed = ((quote.askPrice - quote.bidPrice) / mid) * 10_000
  return Number.isFinite(computed) && computed >= 0 ? Math.max(computed, quote.spreadBps ?? 0) : null
}

/**
 * Computes Alpaca-tick-quantized bigint micros protective bracket levels.
 * Entry limit caps quantize inward (`DOWN` for LONG, `UP` for SHORT).
 * Stops and stop-limits quantize conservatively (`DOWN` for LONG, `UP` for SHORT).
 */
export const planIntersessionProtectiveBracket = (input: {
  readonly symbol: string
  readonly side: IntersessionOrderSide
  readonly referencePriceMicros: bigint
  readonly stopBps: number
  readonly stopLimitSlippageBps: number
  readonly entryLimitSlippageBps: number
}): IntersessionProtectiveBracketMicros | null => {
  const { symbol, side, referencePriceMicros, stopBps, stopLimitSlippageBps, entryLimitSlippageBps } = input
  if (
    referencePriceMicros <= 0n ||
    !Number.isInteger(stopBps) ||
    stopBps < 15 ||
    !Number.isInteger(stopLimitSlippageBps) ||
    stopLimitSlippageBps < 0 ||
    !Number.isInteger(entryLimitSlippageBps) ||
    entryLimitSlippageBps < 0
  ) {
    return null
  }

  const sb = BigInt(stopBps)
  const sl = BigInt(stopLimitSlippageBps)
  const el = BigInt(entryLimitSlippageBps)

  if (side === 'LONG') {
    const entryCapRaw = (referencePriceMicros * (BPS_BIG + el)) / BPS_BIG
    const entryLimitPriceMicros = quantizeInstrumentPriceMicros(symbol, entryCapRaw, 'DOWN')
    const stopPriceMicros = quantizeInstrumentPriceMicros(
      symbol,
      (referencePriceMicros * (BPS_BIG - sb)) / BPS_BIG,
      'DOWN',
    )
    const stopLimitPriceMicros = quantizeInstrumentPriceMicros(
      symbol,
      (stopPriceMicros * (BPS_BIG - sl)) / BPS_BIG,
      'DOWN',
    )
    if (
      stopLimitPriceMicros <= 0n ||
      stopLimitPriceMicros > stopPriceMicros ||
      stopPriceMicros >= entryLimitPriceMicros
    ) {
      return null
    }
    return {
      entryLimitPriceMicros,
      stopPriceMicros,
      stopLimitPriceMicros,
      stopDistanceBps: stopBps,
    }
  }

  const entryCapRaw = (referencePriceMicros * (BPS_BIG - el) + BPS_BIG - 1n) / BPS_BIG
  const entryLimitPriceMicros = quantizeInstrumentPriceMicros(symbol, entryCapRaw, 'UP')
  const stopPriceMicros = quantizeInstrumentPriceMicros(
    symbol,
    (referencePriceMicros * (BPS_BIG + sb) + BPS_BIG - 1n) / BPS_BIG,
    'UP',
  )
  const stopLimitPriceMicros = quantizeInstrumentPriceMicros(
    symbol,
    (stopPriceMicros * (BPS_BIG + sl) + BPS_BIG - 1n) / BPS_BIG,
    'UP',
  )
  if (
    entryLimitPriceMicros <= 0n ||
    entryLimitPriceMicros >= stopPriceMicros ||
    stopPriceMicros > stopLimitPriceMicros
  ) {
    return null
  }
  return {
    entryLimitPriceMicros,
    stopPriceMicros,
    stopLimitPriceMicros,
    stopDistanceBps: stopBps,
  }
}

interface RawCandidateLeg {
  readonly symbol: string
  readonly side: IntersessionOrderSide
  readonly dislocationZ: number
  readonly atr14Ratio: number
  readonly priorIntradayReturn: number
  readonly bracketMicros: IntersessionProtectiveBracketMicros
  readonly budgetPriceMicros: bigint
  readonly riskRatio: number
  readonly rawWeight: number
  readonly stopDistanceRatio: number
}

export interface PlanIntersessionEntriesInput {
  readonly policy: IntersessionLiquidityReversalPolicy
  readonly sessionDate: string
  readonly sessionMinutes: number
  readonly equityUsd: number
  readonly historyBySymbol: Readonly<Record<string, readonly CompletedSessionBarSummary[]>>
  readonly observations: readonly IntersessionCandidateObservation[]
  readonly enforceObservedSpreadGuard?: boolean
}

/**
 * Produces strictly causal, V7-bounded ISLR-v1 entries at `entryMinuteFromOpen` (09:35 ET).
 * Simultaneous proportional scaling guarantees gross, net, Reg-T buying power (150% short),
 * and aggregate open-risk caps are never exceeded.
 */
export const planIntersessionReversalEntries = (input: PlanIntersessionEntriesInput): IntersessionPlanResult => {
  const { policy, sessionDate, sessionMinutes, equityUsd, historyBySymbol, observations } = input
  const entryMinuteFromOpen = policy.entryMinuteFromOpen
  const flattenMinuteFromOpen = sessionMinutes - policy.flattenBeforeCloseMinutes
  const rejected: Record<string, IntersessionRejectionReason> = {}

  if (
    !Number.isFinite(equityUsd) ||
    equityUsd <= 0 ||
    !Number.isInteger(sessionMinutes) ||
    entryMinuteFromOpen + policy.minimumHoldingMinutes > flattenMinuteFromOpen
  ) {
    for (const obs of observations) {
      rejected[obs.symbol] = 'SESSION_TOO_SHORT'
    }
    return {
      sessionDate,
      entryMinuteFromOpen,
      flattenMinuteFromOpen,
      portfolioScale: 1,
      grossWeight: 0,
      netWeight: 0,
      buyingPowerWeight: 0,
      aggregateOpenRiskBps: 0,
      entries: [],
      rejected,
    }
  }

  const candidateSet = new Set(policy.candidateSymbols)
  const seenSymbols = new Set<string>()
  const rawLegs: RawCandidateLeg[] = []
  const enforceSpread = input.enforceObservedSpreadGuard === true

  for (const obs of observations) {
    if (seenSymbols.has(obs.symbol)) continue
    seenSymbols.add(obs.symbol)

    if (!candidateSet.has(obs.symbol)) {
      rejected[obs.symbol] = 'NON_CANDIDATE'
      continue
    }

    const history = Object.hasOwn(historyBySymbol, obs.symbol) ? historyBySymbol[obs.symbol] : undefined
    if (history === undefined) {
      rejected[obs.symbol] = 'INSUFFICIENT_HISTORY'
      continue
    }

    const indicators = computeCausalSessionIndicators(
      history,
      policy.atrLookbackSessions,
      policy.minimumAtrSessions,
      sessionDate,
    )
    if (indicators === null) {
      rejected[obs.symbol] = 'INSUFFICIENT_HISTORY'
      continue
    }

    const dislocationZ = -indicators.priorIntradayReturn / indicators.atr14Ratio
    if (!Number.isFinite(dislocationZ) || Math.abs(dislocationZ) < policy.minDislocationAtrMultiple) {
      rejected[obs.symbol] = 'BELOW_DISLOCATION_THRESHOLD'
      continue
    }

    if (!isPositiveFinite(obs.referencePrice)) {
      rejected[obs.symbol] = 'INVALID_REFERENCE_PRICE'
      continue
    }

    if (enforceSpread) {
      const spreadBps = evaluateObservedSpreadBps(obs.observedQuote)
      if (spreadBps === null || spreadBps > policy.maxObservedSpreadBps) {
        rejected[obs.symbol] = 'SPREAD_GUARD_REJECTED'
        continue
      }
    }

    const side: IntersessionOrderSide = dislocationZ > 0 ? 'LONG' : 'SHORT'
    const stopDistanceRatio = clamp(
      policy.stopAtrMultiple * indicators.atr14Ratio,
      policy.minimumStopBps / 10_000,
      policy.maximumStopBps / 10_000,
    )

    if (!isPositiveFinite(obs.priorWindowDollarVolumeUsd)) {
      rejected[obs.symbol] = 'MISSING_VOLUME'
      continue
    }
    const referencePriceMicros = usdToMicros(obs.referencePrice)
    const bracketMicros = planIntersessionProtectiveBracket({
      symbol: obs.symbol,
      side,
      referencePriceMicros,
      stopBps: Math.round(stopDistanceRatio * 10_000),
      stopLimitSlippageBps: policy.protectiveStopLimitSlippageBps,
      entryLimitSlippageBps: policy.entryLimitSlippageBps,
    })
    if (bracketMicros === null) {
      rejected[obs.symbol] = 'INVALID_BRACKET'
      continue
    }
    const { entryLimitPriceMicros, stopLimitPriceMicros } = bracketMicros
    // Use the larger of reference and limit to keep a discounted sell from increasing quantity.
    const reserved = entryLimitPriceMicros > referencePriceMicros ? entryLimitPriceMicros : referencePriceMicros
    const budgetPriceMicros = ((reserved + CENT_MICROS - 1n) / CENT_MICROS) * CENT_MICROS
    const riskRatio = Math.abs(Number(entryLimitPriceMicros - stopLimitPriceMicros)) / Number(budgetPriceMicros)
    const rawWeight = Math.min(
      policy.riskBudgetPerLegBps / 10_000 / riskRatio,
      policy.maxSymbolWeight,
      (policy.priorBarVolumeParticipationCap * obs.priorWindowDollarVolumeUsd) / equityUsd,
    )

    if (!Number.isFinite(rawWeight) || rawWeight * equityUsd < policy.minPreScaleNotionalUsd) {
      rejected[obs.symbol] = 'BELOW_MIN_NOTIONAL'
      continue
    }

    rawLegs.push({
      symbol: obs.symbol,
      side,
      dislocationZ,
      atr14Ratio: indicators.atr14Ratio,
      priorIntradayReturn: indicators.priorIntradayReturn,
      bracketMicros,
      budgetPriceMicros,
      riskRatio,
      rawWeight,
      stopDistanceRatio,
    })
  }

  rawLegs.sort((a, b) => {
    const diff = Math.abs(b.dislocationZ) - Math.abs(a.dislocationZ)
    return diff !== 0 ? diff : compareCodePoint(a.symbol, b.symbol)
  })

  if (rawLegs.length === 0) {
    return {
      sessionDate,
      entryMinuteFromOpen,
      flattenMinuteFromOpen,
      portfolioScale: 1,
      grossWeight: 0,
      netWeight: 0,
      buyingPowerWeight: 0,
      aggregateOpenRiskBps: 0,
      entries: [],
      rejected,
    }
  }

  let preGross = 0
  let preSignedNet = 0
  let preBuyingPower = 0
  let preOpenRiskBps = 0
  for (const leg of rawLegs) {
    const sign = leg.side === 'LONG' ? 1 : -1
    const bpMult = leg.side === 'SHORT' ? policy.shortCollateralMultiple : 1
    preGross += leg.rawWeight
    preSignedNet += sign * leg.rawWeight
    preBuyingPower += leg.rawWeight * bpMult
    preOpenRiskBps += leg.rawWeight * leg.riskRatio * 10_000
  }
  // Either side may miss a fill. Bound the larger side before relying on any offset.
  const preAbsNet = (preGross + Math.abs(preSignedNet)) / 2

  const portfolioScale = Math.min(
    1,
    preGross > 0 ? policy.maxGrossWeight / preGross : 1,
    preAbsNet > 0 ? policy.maxNetWeight / preAbsNet : 1,
    preBuyingPower > 0 ? policy.maxBuyingPowerWeight / preBuyingPower : 1,
    preOpenRiskBps > 0 ? policy.maxAggregateOpenRiskBps / preOpenRiskBps : 1,
  )

  const entries: IntersessionPlannedEntry[] = []
  let grossWeight = 0
  let signedNetWeight = 0
  let buyingPowerWeight = 0
  let aggregateOpenRiskBps = 0

  for (const leg of rawLegs) {
    const budget = BigInt(Math.floor(leg.rawWeight * portfolioScale * equityUsd * 1_000_000))
    const shares = budget / leg.budgetPriceMicros
    const notionalMicros = shares * leg.budgetPriceMicros
    const notionalUsd = Number(notionalMicros) / 1_000_000
    if (notionalUsd < policy.minOrderNotionalUsd) {
      rejected[leg.symbol] = 'BELOW_MIN_NOTIONAL'
      continue
    }
    const sign = leg.side === 'LONG' ? 1 : -1
    const { bracketMicros } = leg
    const stopPrice = Number(bracketMicros.stopPriceMicros) / 1_000_000
    const targetWeight = notionalUsd / equityUsd

    grossWeight += targetWeight
    signedNetWeight += sign * targetWeight
    buyingPowerWeight += targetWeight * (leg.side === 'SHORT' ? policy.shortCollateralMultiple : 1)
    aggregateOpenRiskBps += targetWeight * leg.riskRatio * 10_000

    entries.push({
      symbol: leg.symbol,
      side: leg.side,
      dislocationZ: leg.dislocationZ,
      atr14Ratio: leg.atr14Ratio,
      priorIntradayReturn: leg.priorIntradayReturn,
      targetWeight,
      shares: Number(shares),
      notionalUsd,
      notionalMicros,
      stopDistanceRatio: leg.stopDistanceRatio,
      stopPrice,
      bracketMicros,
      flattenMinuteFromOpen,
    })
  }

  return {
    sessionDate,
    entryMinuteFromOpen,
    flattenMinuteFromOpen,
    portfolioScale,
    grossWeight,
    netWeight: signedNetWeight,
    buyingPowerWeight,
    aggregateOpenRiskBps,
    entries,
    rejected,
  }
}

/**
 * Evaluates strictly chronological intrabar stop execution and hard-flat exit.
 * Gap-through stops fill conservatively at `min(open, stopPrice)` (LONG) or `max(open, stopPrice)` (SHORT).
 */
export const evaluateIntersessionExit = (input: {
  readonly side: IntersessionOrderSide
  readonly stopPrice: number
  readonly entryMinute: number
  readonly flattenMinute: number
  readonly bars: readonly (IntersessionMinuteBar | null | undefined)[]
}): IntersessionExitDecision => {
  const { side, stopPrice, entryMinute, flattenMinute, bars } = input
  if (
    !Number.isSafeInteger(entryMinute) ||
    !Number.isSafeInteger(flattenMinute) ||
    entryMinute < 0 ||
    flattenMinute <= entryMinute ||
    !isPositiveFinite(stopPrice)
  )
    throw new Error('Invalid stop monitoring interval')

  for (let m = entryMinute; m < flattenMinute; m++) {
    const bar = bars[m]
    if (
      bar === null ||
      bar === undefined ||
      !isPositiveFinite(bar.open) ||
      !isPositiveFinite(bar.high) ||
      !isPositiveFinite(bar.low) ||
      bar.low > bar.open ||
      bar.high < bar.open
    ) {
      return { exitMinute: m, exitPrice: null, reason: 'UNPRICED' }
    }
    if (side === 'LONG' && bar.low <= stopPrice) {
      return {
        exitMinute: m,
        exitPrice: Math.min(bar.open, stopPrice),
        reason: 'STOP',
      }
    }
    if (side === 'SHORT' && bar.high >= stopPrice) {
      return {
        exitMinute: m,
        exitPrice: Math.max(bar.open, stopPrice),
        reason: 'STOP',
      }
    }
  }

  const flatBar = bars[flattenMinute]
  if (flatBar !== null && flatBar !== undefined && isPositiveFinite(flatBar.open)) {
    return {
      exitMinute: flattenMinute,
      exitPrice: flatBar.open,
      reason: 'HARD_FLAT',
    }
  }

  return { exitMinute: flattenMinute, exitPrice: null, reason: 'UNPRICED' }
}

export type IntersessionHistorySnapshot = Readonly<Record<string, readonly CompletedSessionBarSummary[]>>

/**
 * One history per symbol for offline replay. Each call to onSessionEnd supplies the full session.
 * Retains at most `atrLookbackSessions + 1` completed sessions per candidate symbol.
 */
export class IntersessionLiquidityReversalPlanner {
  readonly policy: IntersessionLiquidityReversalPolicy
  private readonly maxHistoryLength: number
  private readonly candidateSet: ReadonlySet<string>
  private history = new Map<string, CompletedSessionBarSummary[]>()

  constructor(policy: IntersessionLiquidityReversalPolicy) {
    this.policy = policy
    this.maxHistoryLength = policy.atrLookbackSessions + 1
    this.candidateSet = new Set(policy.candidateSymbols)
  }

  onSessionEnd(summaries: Readonly<Record<string, CompletedSessionBarSummary>>): void {
    const next = new Map<string, CompletedSessionBarSummary[]>()
    let date: string | undefined
    for (const symbol of this.candidateSet) {
      const row = summaries[symbol]
      if (row === undefined) continue
      const prior = this.history.get(symbol) ?? []
      date ??= row.sessionDate
      if (date !== row.sessionDate || date <= (prior.at(-1)?.sessionDate ?? '')) {
        throw new Error('Expected one strictly later completed session')
      }
      next.set(symbol, [...prior, { ...row }].slice(-this.maxHistoryLength))
    }
    // A gap breaks the series. Carrying an old close across it changes both the signal and true range.
    this.history = next
  }

  planEntries(input: {
    readonly sessionDate: string
    readonly sessionMinutes: number
    readonly equityUsd: number
    readonly observations: readonly IntersessionCandidateObservation[]
    readonly enforceObservedSpreadGuard?: boolean
  }): IntersessionPlanResult {
    const historyBySymbol: Record<string, readonly CompletedSessionBarSummary[]> = {}
    for (const [symbol, rows] of this.history.entries()) {
      historyBySymbol[symbol] = rows
    }
    return planIntersessionReversalEntries({
      policy: this.policy,
      sessionDate: input.sessionDate,
      sessionMinutes: input.sessionMinutes,
      equityUsd: input.equityUsd,
      historyBySymbol,
      observations: input.observations,
      ...(input.enforceObservedSpreadGuard === undefined
        ? {}
        : { enforceObservedSpreadGuard: input.enforceObservedSpreadGuard }),
    })
  }

  exportHistory(): IntersessionHistorySnapshot {
    const out: Record<string, readonly CompletedSessionBarSummary[]> = {}
    const symbols = [...this.history.keys()].sort(compareCodePoint)
    for (const symbol of symbols) {
      const rows = this.history.get(symbol)
      if (rows !== undefined) out[symbol] = rows.map((row) => ({ ...row }))
    }
    return out
  }

  importHistory(snapshot: IntersessionHistorySnapshot): void {
    const next = new Map<string, CompletedSessionBarSummary[]>()
    let latest: string | undefined
    for (const symbol of Object.keys(snapshot).sort(compareCodePoint)) {
      if (!this.candidateSet.has(symbol)) continue
      const rows = snapshot[symbol]
      if (rows === undefined || rows.length === 0) continue
      latest ??= rows.at(-1)?.sessionDate
      if (
        latest !== rows.at(-1)?.sessionDate ||
        rows.some((row, i) => row.sessionDate <= (rows[i - 1]?.sessionDate ?? ''))
      )
        throw new Error('History must be chronological and end on one session')
      next.set(
        symbol,
        rows.slice(-this.maxHistoryLength).map((row) => ({ ...row })),
      )
    }
    this.history = next
  }
}
