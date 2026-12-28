import { canonicalHashV1Result } from '../hash'
import {
  planXenonProtectiveBracket,
  usdToMicros,
  type XenonProtectiveBracketMicros,
} from '../strategy/xenon-intraday-core/signals'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import { v52CandidateSymbols } from './v47-equity-policy'

export const OVID_OPPORTUNITY_SHADOW_SCHEMA_VERSION = 'bayn.ovid-opportunity-shadow.v1' as const
export const META_TICKER_CUTOFF_DATE = '2022-06-09' as const

export type OvidOnPriceMode = 'open0' | 'close0'
export type OvidStopMode = 'fixed_250' | 'atr1.5_clip_120_400'
export type OvidDirection = 'LONG' | 'SHORT'

export interface OvidOpportunityShadowPolicy {
  readonly armId: string
  readonly onPrice: OvidOnPriceMode
  readonly zThreshold: number
  readonly stopMode: OvidStopMode
  readonly minAtrRatio: number
  readonly entryMinute: number
  readonly flattenBeforeCloseMinutes: number
  readonly maxGrossUsd: number
  readonly maxNetUsd: number
  readonly maxSymbolUsd: number
  readonly maxConcurrentPositions: number
  readonly maxSameDirectionPerCluster: number
  readonly riskBudgetBps: number
  readonly maxAggregateOpenRiskBps: number
  readonly shortCollateralFactor: number
  readonly maxBuyingPowerMultiple: number
  readonly maxPriorBarVolumeFraction: number
  readonly minOrderNotionalUsd: number
}

const V7_COMMON_LIMITS = Object.freeze({
  minAtrRatio: 0.002,
  entryMinute: 5,
  flattenBeforeCloseMinutes: 5,
  maxGrossUsd: 232_264,
  maxNetUsd: 154_873,
  maxSymbolUsd: 139_358,
  maxConcurrentPositions: 4,
  maxSameDirectionPerCluster: 2,
  riskBudgetBps: 167,
  maxAggregateOpenRiskBps: 375,
  shortCollateralFactor: 1.5,
  maxBuyingPowerMultiple: 3.75,
  maxPriorBarVolumeFraction: 0.02,
  minOrderNotionalUsd: 3_000,
})

/**
 * Primary pre-registered OVID shadow arm (`A2_OVID_CAND17_C0_Z125_STP250`).
 * Positive across DEV 2016-2023 (+$51.36/d @ 3bp), blind OOS 2024-2026 (+$53.08/d @ 3bp, 3/3 years),
 * and live IEX 1m bars (+$63.72/d @ 3bp, corr +0.15 vs live Jev).
 * Shadow-only: negative on the 23d single-exchange IEX 5s quote window due to spread starvation.
 */
export const defaultOvidA2ShadowPolicy: OvidOpportunityShadowPolicy = Object.freeze({
  armId: 'A2_OVID_CAND17_C0_Z125_STP250',
  onPrice: 'close0',
  zThreshold: 1.25,
  stopMode: 'fixed_250',
  ...V7_COMMON_LIMITS,
})

/**
 * Secondary pre-registered OVID shadow arm (`A1_OVID_CAND17_Z150_ATR15`).
 * Positive across DEV (+$35.84/d @ 3bp), blind OOS (+$19.71/d @ 3bp, +1m/+5m lag resilient),
 * and live IEX 1m (+$62.78/d @ 3bp, LOSO2 +$9.87/d, corr +0.06 vs live Jev).
 */
export const ovidA1ShadowPolicy: OvidOpportunityShadowPolicy = Object.freeze({
  armId: 'A1_OVID_CAND17_Z150_ATR15',
  onPrice: 'open0',
  zThreshold: 1.5,
  stopMode: 'atr1.5_clip_120_400',
  ...V7_COMMON_LIMITS,
})

export interface OvidSymbolObservation {
  readonly symbol: string
  readonly prevOpen: number
  readonly prevClose: number
  readonly open0: number
  readonly signalClose: number
  readonly priorBarVolume: number
  readonly atr14Ratio: number
}

export interface OvidOpportunityShadowInput {
  readonly sessionDate: string
  readonly totalSessionMinutes: number
  readonly equityUsd: number
  readonly observations: readonly OvidSymbolObservation[]
}

export interface OvidShadowPlannedEntry {
  readonly symbol: string
  readonly direction: OvidDirection
  readonly side: 1 | -1
  readonly score: number
  readonly entryMinute: number
  readonly exitMinute: number
  readonly referencePrice: number
  readonly stopBps: number
  readonly stopPrice: number
  readonly shares: number
  readonly notionalUsd: number
  readonly priorBarVolume: number
  readonly atr14Ratio: number
  readonly bracketMicros: XenonProtectiveBracketMicros | null
}

export type OvidOpportunityShadowRejectionReason =
  | 'INVALID_POLICY'
  | 'INVALID_EQUITY'
  | 'INVALID_SESSION_DATE'
  | 'SESSION_TOO_SHORT'

export interface OvidOpportunityShadowDecision {
  readonly schemaVersion: typeof OVID_OPPORTUNITY_SHADOW_SCHEMA_VERSION
  readonly mode: 'SHADOW_ONLY'
  readonly grantsLiveCapitalAuthority: false
  readonly armId: string
  readonly sessionDate: string
  readonly rejectionReason: OvidOpportunityShadowRejectionReason | null
  readonly entries: readonly OvidShadowPlannedEntry[]
  readonly totalGrossUsd: number
  readonly absNetUsd: number
  readonly totalBuyingPowerUsd: number
  readonly totalOpenRiskBps: number
  readonly policy: OvidOpportunityShadowPolicy
}

const CAND17_SET: ReadonlySet<string> = new Set(v52CandidateSymbols)
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

const isPositiveFinite = (v: number): boolean => Number.isFinite(v) && v > 0

const isValidPolicy = (policy: OvidOpportunityShadowPolicy): boolean =>
  policy.armId.length > 0 &&
  (policy.onPrice === 'open0' || policy.onPrice === 'close0') &&
  (policy.stopMode === 'fixed_250' || policy.stopMode === 'atr1.5_clip_120_400') &&
  Number.isFinite(policy.zThreshold) &&
  policy.zThreshold >= 0 &&
  isPositiveFinite(policy.minAtrRatio) &&
  Number.isInteger(policy.entryMinute) &&
  policy.entryMinute >= 1 &&
  Number.isInteger(policy.flattenBeforeCloseMinutes) &&
  policy.flattenBeforeCloseMinutes >= 1 &&
  isPositiveFinite(policy.maxGrossUsd) &&
  Number.isFinite(policy.maxNetUsd) &&
  policy.maxNetUsd >= 0 &&
  isPositiveFinite(policy.maxSymbolUsd) &&
  Number.isInteger(policy.maxConcurrentPositions) &&
  policy.maxConcurrentPositions >= 1 &&
  Number.isInteger(policy.maxSameDirectionPerCluster) &&
  policy.maxSameDirectionPerCluster >= 1 &&
  isPositiveFinite(policy.riskBudgetBps) &&
  isPositiveFinite(policy.maxAggregateOpenRiskBps) &&
  policy.shortCollateralFactor >= 1 &&
  Number.isFinite(policy.shortCollateralFactor) &&
  policy.maxBuyingPowerMultiple >= 1 &&
  Number.isFinite(policy.maxBuyingPowerMultiple) &&
  policy.maxPriorBarVolumeFraction > 0 &&
  policy.maxPriorBarVolumeFraction <= 1 &&
  Number.isFinite(policy.minOrderNotionalUsd) &&
  policy.minOrderNotionalUsd >= 0

const stopBpsForMode = (stopMode: OvidStopMode, atr14Ratio: number): number =>
  stopMode === 'fixed_250' ? 250 : Math.min(400, Math.max(120, 1.5 * atr14Ratio * 10_000))

const roundStopPriceTick = (price: number, side: 1 | -1): number =>
  price >= 1
    ? side === 1
      ? Math.floor(price * 100) / 100
      : Math.ceil(price * 100) / 100
    : side === 1
      ? Math.floor(price * 10_000) / 10_000
      : Math.ceil(price * 10_000) / 10_000

const emptyDecision = (
  sessionDate: string,
  policy: OvidOpportunityShadowPolicy,
  rejectionReason: OvidOpportunityShadowRejectionReason | null,
): OvidOpportunityShadowDecision => ({
  schemaVersion: OVID_OPPORTUNITY_SHADOW_SCHEMA_VERSION,
  mode: 'SHADOW_ONLY',
  grantsLiveCapitalAuthority: false,
  armId: policy.armId,
  sessionDate,
  rejectionReason,
  entries: [],
  totalGrossUsd: 0,
  absNetUsd: 0,
  totalBuyingPowerUsd: 0,
  totalOpenRiskBps: 0,
  policy,
})

export const ovidOpportunityShadowPolicyHash = (
  policy: OvidOpportunityShadowPolicy = defaultOvidA2ShadowPolicy,
): ReturnType<typeof canonicalHashV1Result> =>
  canonicalHashV1Result({
    schemaVersion: OVID_OPPORTUNITY_SHADOW_SCHEMA_VERSION,
    ...policy,
  })

/**
 * Pure, deterministic, zero-I/O shadow evaluator for the OVID entry-opportunity signal
 * (Overnight-Information minus Prior-Intraday-Inventory Divergence):
 *   S_i(t) = (r_overnight_i(t) / ATR14_i) - (r_prev_intraday_i(t-1) / ATR14_i)
 *
 * Strictly enforces Bayn's 17-symbol candidate universe, META < 2022-06-09 masking,
 * fail-closed input validation, and unchanged V7_2.5X_CAPPED portfolio risk limits.
 * Never grants live trading authority or emits broker orders.
 */
export const evaluateOvidOpportunityShadow = (
  input: OvidOpportunityShadowInput,
  policy: OvidOpportunityShadowPolicy = defaultOvidA2ShadowPolicy,
): OvidOpportunityShadowDecision => {
  if (!isValidPolicy(policy)) {
    return emptyDecision(input.sessionDate, policy, 'INVALID_POLICY')
  }
  if (!isPositiveFinite(input.equityUsd)) {
    return emptyDecision(input.sessionDate, policy, 'INVALID_EQUITY')
  }
  if (!ISO_DATE_RE.test(input.sessionDate)) {
    return emptyDecision(input.sessionDate, policy, 'INVALID_SESSION_DATE')
  }
  const exitMinute = input.totalSessionMinutes - policy.flattenBeforeCloseMinutes
  if (!Number.isInteger(input.totalSessionMinutes) || exitMinute <= policy.entryMinute + 1) {
    return emptyDecision(input.sessionDate, policy, 'SESSION_TOO_SHORT')
  }

  const scored: {
    readonly score: number
    readonly absScore: number
    readonly side: 1 | -1
    readonly obs: OvidSymbolObservation
    readonly stopBps: number
  }[] = []

  const seen = new Set<string>()
  for (const obs of input.observations) {
    if (!CAND17_SET.has(obs.symbol) || seen.has(obs.symbol)) continue
    seen.add(obs.symbol)
    if (obs.symbol === 'META' && input.sessionDate < META_TICKER_CUTOFF_DATE) continue
    if (
      !isPositiveFinite(obs.prevOpen) ||
      !isPositiveFinite(obs.prevClose) ||
      !isPositiveFinite(obs.open0) ||
      !isPositiveFinite(obs.signalClose) ||
      !isPositiveFinite(obs.priorBarVolume) ||
      !Number.isFinite(obs.atr14Ratio) ||
      obs.atr14Ratio <= policy.minAtrRatio
    ) {
      continue
    }
    const px0 = policy.onPrice === 'close0' ? obs.signalClose : obs.open0
    const rOn = px0 / obs.prevClose - 1
    const rOc = obs.prevClose / obs.prevOpen - 1
    const score = rOn / obs.atr14Ratio - rOc / obs.atr14Ratio
    if (!Number.isFinite(score)) continue
    const absScore = Math.abs(score)
    if (absScore < policy.zThreshold) continue
    scored.push({
      score,
      absScore,
      side: score > 0 ? 1 : -1,
      obs,
      stopBps: stopBpsForMode(policy.stopMode, obs.atr14Ratio),
    })
  }

  scored.sort((a, b) =>
    b.absScore !== a.absScore
      ? b.absScore - a.absScore
      : a.obs.symbol < b.obs.symbol
        ? -1
        : a.obs.symbol > b.obs.symbol
          ? 1
          : 0,
  )

  const clusterCounts = new Map<string, number>()
  const chosen: typeof scored = []
  for (const item of scored) {
    if (chosen.length >= policy.maxConcurrentPositions) break
    const cluster = portfolioRiskClusterForSymbol(item.obs.symbol) ?? 'OTHER'
    const key = `${cluster}:${item.side}`
    const cnt = clusterCounts.get(key) ?? 0
    if (cnt >= policy.maxSameDirectionPerCluster) continue
    clusterCounts.set(key, cnt + 1)
    chosen.push(item)
  }

  if (chosen.length === 0) {
    return emptyDecision(input.sessionDate, policy, null)
  }

  let curGross = 0
  let curNet = 0
  let curBp = 0
  let curRiskBps = 0
  const maxBp = policy.maxBuyingPowerMultiple * input.equityUsd
  const slotCap = policy.maxGrossUsd / chosen.length
  const entries: OvidShadowPlannedEntry[] = []

  for (const item of chosen) {
    const { obs, side, score, stopBps } = item
    const refPx = obs.signalClose
    const stpFrac = stopBps / 10_000
    const remRisk = Math.max(0, policy.maxAggregateOpenRiskBps - curRiskBps)
    const legRisk = Math.min(policy.riskBudgetBps, remRisk)
    const notRisk = ((legRisk / 10_000) * input.equityUsd) / Math.max(stpFrac, 0.005)
    let notional = Math.min(notRisk, slotCap, policy.maxSymbolUsd, Math.max(0, policy.maxGrossUsd - curGross))
    if (Math.abs(curNet + side * notional) > policy.maxNetUsd) {
      notional = Math.max(0, policy.maxNetUsd - side * curNet)
    }
    const colMult = side === -1 ? policy.shortCollateralFactor : 1
    if (curBp + colMult * notional > maxBp) {
      notional = Math.max(0, (maxBp - curBp) / colMult)
    }
    const shares = Math.min(
      Math.floor(notional / refPx),
      Math.floor(policy.maxPriorBarVolumeFraction * obs.priorBarVolume),
    )
    const actNotional = shares * refPx
    if (shares <= 0 || actNotional < policy.minOrderNotionalUsd) continue
    const stopPrice = roundStopPriceTick(refPx * (1 - side * stpFrac), side)
    if (stopPrice <= 0 || (side === 1 && stopPrice >= refPx) || (side === -1 && stopPrice <= refPx)) continue

    const direction: OvidDirection = side === 1 ? 'LONG' : 'SHORT'
    const bracketMicros = planXenonProtectiveBracket({
      symbol: obs.symbol,
      side: direction,
      refPriceMicros: usdToMicros(refPx),
      stopBps: Math.round(stopBps),
      stopLimitSlippageBps: 20,
      entryLimitSlippageBps: 10,
    })

    curGross += actNotional
    curNet += side * actNotional
    curBp += colMult * actNotional
    curRiskBps += ((actNotional * stpFrac) / input.equityUsd) * 10_000
    entries.push({
      symbol: obs.symbol,
      direction,
      side,
      score,
      entryMinute: policy.entryMinute,
      exitMinute,
      referencePrice: refPx,
      stopBps,
      stopPrice,
      shares,
      notionalUsd: actNotional,
      priorBarVolume: obs.priorBarVolume,
      atr14Ratio: obs.atr14Ratio,
      bracketMicros,
    })
  }

  return {
    schemaVersion: OVID_OPPORTUNITY_SHADOW_SCHEMA_VERSION,
    mode: 'SHADOW_ONLY',
    grantsLiveCapitalAuthority: false,
    armId: policy.armId,
    sessionDate: input.sessionDate,
    rejectionReason: null,
    entries,
    totalGrossUsd: curGross,
    absNetUsd: Math.abs(curNet),
    totalBuyingPowerUsd: curBp,
    totalOpenRiskBps: curRiskBps,
    policy,
  }
}
