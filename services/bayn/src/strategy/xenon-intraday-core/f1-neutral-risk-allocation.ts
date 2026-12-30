import type { XenonOrderSide, XenonOrderTag } from './signals'

export const F1_NEUTRAL_RISK_SCHEMA_VERSION = 'bayn.xenon-f1-neutral-risk.v1' as const

export interface F1NeutralRiskAllocationConfig {
  readonly minCommonReturnSessions: number
  readonly correlationShrinkage: number
  readonly maxAbsCorrelation: number
  readonly minAtrBpsFloor: number
  readonly shortCollateralMultiplier: number
  readonly minEtfRiskBudgetWeight: number
  readonly maxHedgeToDirRatio: number
  readonly baseFeeBpsPerLeg: number
  readonly ercIterations: number
  readonly waterFillIterations: number
}

export const DEFAULT_F1_NEUTRAL_RISK_CONFIG: F1NeutralRiskAllocationConfig = Object.freeze({
  minCommonReturnSessions: 5,
  correlationShrinkage: 0.25,
  maxAbsCorrelation: 0.95,
  minAtrBpsFloor: 50,
  shortCollateralMultiplier: 1.5,
  minEtfRiskBudgetWeight: 0.15,
  maxHedgeToDirRatio: 0.5,
  baseFeeBpsPerLeg: 0.5,
  ercIterations: 100,
  waterFillIterations: 20,
})

export interface F1JointLegInput {
  readonly symbol: string
  readonly tag: XenonOrderTag
  readonly side: XenonOrderSide
  readonly baselineNotionalUsd: number
  readonly maxNotionalUsd: number
  readonly atr10Bps: number
  readonly halfSpreadBps: number
  readonly priorCloses: readonly (number | null)[]
}

export interface F1JointAllocationInput {
  readonly legs: readonly F1JointLegInput[]
  readonly netBudgetUsd: number
  readonly grossBudgetUsd: number
  readonly minOrderNotionalUsd: number
  readonly buyingPowerBudgetUsd?: number | undefined
  readonly config?: F1NeutralRiskAllocationConfig | undefined
}

export interface F1AllocatedLeg {
  readonly symbol: string
  readonly tag: XenonOrderTag
  readonly side: XenonOrderSide
  readonly baselineNotionalUsd: number
  readonly allocatedNotionalUsd: number
  readonly allocatedNotionalMicros: bigint
  readonly collateralMultiplier: number
}

export interface F1PreSignalCorrelationEstimate {
  readonly commonReturnCount: number
  readonly correlation: readonly (readonly number[])[]
}

export type F1JointAllocationRejectionReason =
  | 'INSUFFICIENT_LEGS'
  | 'MISSING_HEDGE_OR_DIRECTIONAL_LEG'
  | 'INVALID_BUDGET'
  | 'INSUFFICIENT_RETURN_HISTORY'
  | 'INVALID_VOLATILITY_OR_SOLVE'

export interface F1JointAllocationResult {
  readonly applied: boolean
  readonly reason: F1JointAllocationRejectionReason | null
  readonly legs: readonly F1AllocatedLeg[]
  readonly baselineGrossUsd: number
  readonly allocatedGrossUsd: number
  readonly baselineBuyingPowerUsd: number
  readonly allocatedBuyingPowerUsd: number
  readonly baselineNetUsd: number
  readonly allocatedNetUsd: number
  readonly baselineProjectedStressUsd: number | null
  readonly allocatedProjectedStressUsd: number | null
  readonly stockToEtfCorrelation: number | null
  readonly dirToHedgeCorrelation: number | null
  readonly etfRiskBudgetWeight: number | null
  readonly targetHedgeToDirRatio: number | null
}

const CENT_MICROS = 10_000n
const VARIANCE_EPS = 1e-12
const WEIGHT_EPS = 1e-9

const clip = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x))

const toCentRoundedUsd = (value: number): number => {
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.round(value * 100) / 100
}

const toCentMicros = (roundedUsd: number): bigint => BigInt(Math.round(roundedUsd * 100)) * CENT_MICROS

const collateralForSide = (side: XenonOrderSide, config: F1NeutralRiskAllocationConfig): number =>
  side === 'SHORT' ? config.shortCollateralMultiplier : 1

const computeBasketVolUsd = (
  weights: readonly number[],
  signs: readonly number[],
  sigma: readonly (readonly number[])[],
): number => {
  let variance = 0
  for (let i = 0; i < weights.length; i++) {
    const wi = weights[i]! * signs[i]!
    const row = sigma[i]!
    for (let j = 0; j < weights.length; j++) {
      variance += wi * weights[j]! * signs[j]! * row[j]!
    }
  }
  return Math.sqrt(Math.max(0, variance))
}

/**
 * Estimates a strictly positive-definite, linearly shrunk correlation matrix from
 * strictly prior completed-session closes across all selected F1 legs.
 */
export const estimatePreSignalCorrelationMatrix = (
  priorClosesByLeg: readonly (readonly (number | null)[])[],
  config: F1NeutralRiskAllocationConfig = DEFAULT_F1_NEUTRAL_RISK_CONFIG,
): F1PreSignalCorrelationEstimate | null => {
  const k = priorClosesByLeg.length
  if (k < 2) return null
  const minLen = priorClosesByLeg.reduce((min, arr) => Math.min(min, arr.length), Number.POSITIVE_INFINITY)
  if (!Number.isFinite(minLen) || minLen < config.minCommonReturnSessions + 1) return null

  const returns: number[][] = Array.from({ length: k }, () => [])
  let commonReturnCount = 0
  for (let t = 1; t < minLen; t++) {
    const step: number[] = []
    let valid = true
    for (let i = 0; i < k; i++) {
      const prev = priorClosesByLeg[i]![t - 1]
      const curr = priorClosesByLeg[i]![t]
      if (
        prev === null ||
        prev === undefined ||
        curr === null ||
        curr === undefined ||
        !Number.isFinite(prev) ||
        !Number.isFinite(curr) ||
        prev <= 0 ||
        curr <= 0
      ) {
        valid = false
        break
      }
      const r = Math.log(curr / prev)
      if (!Number.isFinite(r)) {
        valid = false
        break
      }
      step.push(r)
    }
    if (!valid) continue
    commonReturnCount += 1
    for (let i = 0; i < k; i++) returns[i]!.push(step[i]!)
  }

  if (commonReturnCount < config.minCommonReturnSessions) return null

  const means = returns.map((col) => col.reduce((s, v) => s + v, 0) / commonReturnCount)
  const stds: number[] = []
  for (let i = 0; i < k; i++) {
    const col = returns[i]!
    const mu = means[i]!
    let ss = 0
    for (let t = 0; t < commonReturnCount; t++) {
      const d = col[t]! - mu
      ss += d * d
    }
    const variance = ss / (commonReturnCount - 1)
    if (!Number.isFinite(variance) || variance <= VARIANCE_EPS) return null
    stds.push(Math.sqrt(variance))
  }

  const shrinkKeep = clip(1 - config.correlationShrinkage, 0, 1)
  const correlation: number[][] = Array.from({ length: k }, (_, i) =>
    Array.from({ length: k }, (_, j) => (i === j ? 1 : 0)),
  )
  for (let i = 0; i < k; i++) {
    for (let j = i + 1; j < k; j++) {
      const ci = returns[i]!
      const cj = returns[j]!
      const mi = means[i]!
      const mj = means[j]!
      let cov = 0
      for (let t = 0; t < commonReturnCount; t++) {
        cov += (ci[t]! - mi) * (cj[t]! - mj)
      }
      cov /= commonReturnCount - 1
      const sampleRho = cov / (stds[i]! * stds[j]!)
      if (!Number.isFinite(sampleRho)) return null
      const shrunk = clip(shrinkKeep * sampleRho, -config.maxAbsCorrelation, config.maxAbsCorrelation)
      correlation[i]![j] = shrunk
      correlation[j]![i] = shrunk
    }
  }

  return { commonReturnCount, correlation }
}

/**
 * Solves targeted Risk Budgeting (Spinu 2013 / Roncalli) via cyclical coordinate descent
 * in unnormalized y-space (`y_i * (Σ y)_i = b_i / Σ b`), normalizing ONCE after convergence.
 */
export const solveTargetedRiskBudgetWeights = (
  covariance: readonly (readonly number[])[],
  targetBudgets: readonly number[],
  iterations: number = DEFAULT_F1_NEUTRAL_RISK_CONFIG.ercIterations,
): number[] => {
  const m = targetBudgets.length
  if (m === 0) return []
  if (m === 1) return [1]
  const bSum = targetBudgets.reduce((s, b) => s + b, 0)
  if (!Number.isFinite(bSum) || bSum <= 0) return Array.from({ length: m }, () => 1 / m)
  const b = targetBudgets.map((bi) => bi / bSum)
  const y = b.map((bi, i) => Math.sqrt(bi / Math.max(covariance[i]![i]!, VARIANCE_EPS)))
  for (let iter = 0; iter < iterations; iter++) {
    for (let i = 0; i < m; i++) {
      const row = covariance[i]!
      const diag = Math.max(row[i]!, VARIANCE_EPS)
      let cross = 0
      for (let j = 0; j < m; j++) {
        if (j !== i) cross += row[j]! * y[j]!
      }
      const disc = Math.max(0, cross * cross + 4 * diag * b[i]!)
      y[i] = (-cross + Math.sqrt(disc)) / (2 * diag)
    }
  }
  const sumY = y.reduce((s, yi) => s + yi, 0)
  if (!Number.isFinite(sumY) || sumY <= 0) return Array.from({ length: m }, () => 1 / m)
  return y.map((yi) => yi / sumY)
}

const unappliedResult = (
  legs: readonly F1JointLegInput[],
  config: F1NeutralRiskAllocationConfig,
  reason: F1JointAllocationRejectionReason,
): F1JointAllocationResult => {
  const allocatedLegs: F1AllocatedLeg[] = legs.map((leg) => {
    const rounded = toCentRoundedUsd(leg.baselineNotionalUsd)
    return {
      symbol: leg.symbol,
      tag: leg.tag,
      side: leg.side,
      baselineNotionalUsd: leg.baselineNotionalUsd,
      allocatedNotionalUsd: rounded,
      allocatedNotionalMicros: toCentMicros(rounded),
      collateralMultiplier: collateralForSide(leg.side, config),
    }
  })
  const gross = allocatedLegs.reduce((s, l) => s + l.allocatedNotionalUsd, 0)
  const bp = allocatedLegs.reduce((s, l) => s + l.allocatedNotionalUsd * l.collateralMultiplier, 0)
  const net = allocatedLegs.reduce(
    (s, l) => s + (l.tag === 'F1_MEGA_HEDGE' ? -l.allocatedNotionalUsd : l.allocatedNotionalUsd),
    0,
  )
  return {
    applied: false,
    reason,
    legs: allocatedLegs,
    baselineGrossUsd: gross,
    allocatedGrossUsd: gross,
    baselineBuyingPowerUsd: bp,
    allocatedBuyingPowerUsd: bp,
    baselineNetUsd: net,
    allocatedNetUsd: net,
    baselineProjectedStressUsd: null,
    allocatedProjectedStressUsd: null,
    stockToEtfCorrelation: null,
    dirToHedgeCorrelation: null,
    etfRiskBudgetWeight: null,
    targetHedgeToDirRatio: null,
  }
}

/**
 * Jointly allocates F1 megacap hedge (`F1_MEGA_HEDGE`), directional stocks (`F1_DIR_SEMI`),
 * and broad-index ETF (`F1_DIR_ETF`) on comparable gross using strictly pre-signal data:
 * 1) Shrunk pre-signal covariance across all legs.
 * 2) Overlap- and collateral-discounted targeted risk budgeting for directional legs.
 * 3) Closed-form cost- and collateral-adjusted beta hedge ratio bounded strictly below 0.50.
 * 4) Water-filling within per-leg, net, gross, and optional buying-power budgets.
 */
export const allocateF1NeutralRiskBasket = (input: F1JointAllocationInput): F1JointAllocationResult => {
  const config = input.config ?? DEFAULT_F1_NEUTRAL_RISK_CONFIG
  const { legs, netBudgetUsd, grossBudgetUsd, minOrderNotionalUsd, buyingPowerBudgetUsd } = input
  const k = legs.length
  if (k < 2) return unappliedResult(legs, config, 'INSUFFICIENT_LEGS')

  const hedgeIdx = legs.findIndex((leg) => leg.tag === 'F1_MEGA_HEDGE')
  const stockIdxs: number[] = []
  const etfIdxs: number[] = []
  const dirIdxs: number[] = []
  for (let i = 0; i < k; i++) {
    const tag = legs[i]!.tag
    if (tag === 'F1_MEGA_HEDGE') continue
    dirIdxs.push(i)
    if (tag === 'F1_DIR_SEMI') stockIdxs.push(i)
    else if (tag === 'F1_DIR_ETF') etfIdxs.push(i)
  }
  if (hedgeIdx < 0 || dirIdxs.length === 0) {
    return unappliedResult(legs, config, 'MISSING_HEDGE_OR_DIRECTIONAL_LEG')
  }
  if (
    !Number.isFinite(netBudgetUsd) ||
    netBudgetUsd <= 0 ||
    !Number.isFinite(grossBudgetUsd) ||
    grossBudgetUsd <= 0 ||
    !Number.isFinite(minOrderNotionalUsd) ||
    minOrderNotionalUsd < 0
  ) {
    return unappliedResult(legs, config, 'INVALID_BUDGET')
  }

  const corrEst = estimatePreSignalCorrelationMatrix(
    legs.map((l) => l.priorCloses),
    config,
  )
  if (corrEst === null) return unappliedResult(legs, config, 'INSUFFICIENT_RETURN_HISTORY')

  const sigmas = legs.map(
    (l) => Math.max(Number.isFinite(l.atr10Bps) ? l.atr10Bps : config.minAtrBpsFloor, config.minAtrBpsFloor) / 10_000,
  )
  const cVec = legs.map((l) => collateralForSide(l.side, config))
  const signs = legs.map((l) => (l.tag === 'F1_MEGA_HEDGE' ? -1 : 1))
  const sigma: number[][] = Array.from({ length: k }, (_, i) =>
    Array.from({ length: k }, (_, j) => sigmas[i]! * sigmas[j]! * corrEst.correlation[i]![j]!),
  )
  const baseW = legs.map((l) => Math.max(0, l.baselineNotionalUsd))
  const baselineGrossUsd = baseW.reduce((s, w) => s + w, 0)
  const baselineBuyingPowerUsd = baseW.reduce((s, w, i) => s + w * cVec[i]!, 0)
  const baselineNetUsd = baseW.reduce((s, w, i) => s + (i === hedgeIdx ? -w : w), 0)
  if (baselineGrossUsd <= 0) return unappliedResult(legs, config, 'INVALID_BUDGET')

  // Step 1: Stock-sleeve overlap correlation & risk-budget target vector for directional legs.
  let sdS = 0
  const uS: number[] = []
  if (stockIdxs.length > 0) {
    const inv = stockIdxs.map((i) => 1 / sigmas[i]!)
    const invSum = inv.reduce((s, v) => s + v, 0)
    for (const v of inv) uS.push(v / invSum)
    let varS = 0
    for (let a = 0; a < stockIdxs.length; a++) {
      for (let b = 0; b < stockIdxs.length; b++) {
        varS += uS[a]! * uS[b]! * sigma[stockIdxs[a]!]![stockIdxs[b]!]!
      }
    }
    sdS = Math.sqrt(Math.max(varS, VARIANCE_EPS))
  }

  const cH = cVec[hedgeIdx]!
  const bDir: number[] = []
  let stockToEtfCorrelation: number | null = null
  let etfRiskBudgetWeight: number | null = null
  for (const idx of dirIdxs) {
    if (etfIdxs.includes(idx) && stockIdxs.length > 0) {
      let covSe = 0
      for (let a = 0; a < stockIdxs.length; a++) {
        covSe += uS[a]! * sigma[stockIdxs[a]!]![idx]!
      }
      const rhoSe = clip(covSe / Math.max(sdS * sigmas[idx]!, VARIANCE_EPS), 0, config.maxAbsCorrelation)
      const rhoEh = clip(corrEst.correlation[idx]![hedgeIdx]!, 0, config.maxAbsCorrelation)
      const bE = Math.max(config.minEtfRiskBudgetWeight, (1 - rhoSe * rhoSe) * (1 - ((cH - 1) / cH) * rhoEh * rhoEh))
      stockToEtfCorrelation = rhoSe
      etfRiskBudgetWeight = bE
      bDir.push(bE)
    } else {
      bDir.push(1)
    }
  }

  const sigmaDD = dirIdxs.map((i) => dirIdxs.map((j) => sigma[i]![j]!))
  const dUnit = solveTargetedRiskBudgetWeights(sigmaDD, bDir, config.ercIterations)

  // Step 2: Closed-form cost- and collateral-adjusted beta hedge ratio.
  let varD = 0
  for (let a = 0; a < dirIdxs.length; a++) {
    for (let b = 0; b < dirIdxs.length; b++) {
      varD += dUnit[a]! * dUnit[b]! * sigmaDD[a]![b]!
    }
  }
  const sdD = Math.sqrt(Math.max(varD, VARIANCE_EPS))
  let covDh = 0
  for (let a = 0; a < dirIdxs.length; a++) {
    covDh += dUnit[a]! * sigma[dirIdxs[a]!]![hedgeIdx]!
  }
  const varH = Math.max(sigma[hedgeIdx]![hedgeIdx]!, VARIANCE_EPS)
  const rhoDh = Math.max(0, covDh / Math.max(sdD * sigmas[hedgeIdx]!, VARIANCE_EPS))
  const betaDh = Math.max(0, covDh / varH)
  const hedgeLeg = legs[hedgeIdx]!
  const rtCostHedgeBps =
    2 * Math.max(0, Number.isFinite(hedgeLeg.halfSpreadBps) ? hedgeLeg.halfSpreadBps : 0) + config.baseFeeBpsPerLeg
  const atrHedgeBps = sigmas[hedgeIdx]! * 10_000
  const costEff = rhoDh > 0 ? Math.max(0, 1 - rtCostHedgeBps / Math.max(atrHedgeBps * rhoDh, 1)) : 0
  const rRaw = (betaDh / cH) * costEff

  const gTarget = Math.min(baselineGrossUsd, grossBudgetUsd)
  const rNetFloor = Math.max(0, (gTarget - netBudgetUsd) / Math.max(gTarget + netBudgetUsd, 1))
  const rMin = Math.max(minOrderNotionalUsd / Math.max(gTarget - minOrderNotionalUsd, 1), rNetFloor)
  const rStar = clip(rRaw, Math.min(rMin, config.maxHedgeToDirRatio), config.maxHedgeToDirRatio)

  // Step 3: Comparable-gross water-filling within per-leg, net, gross, and optional buying-power budgets.
  const raw = Array.from({ length: k }, () => 0)
  const targetDirUsd = gTarget / (1 + rStar)
  raw[hedgeIdx] = gTarget - targetDirUsd
  for (let a = 0; a < dirIdxs.length; a++) {
    raw[dirIdxs[a]!] = targetDirUsd * dUnit[a]!
  }

  const lb = legs.map((_, i) => Math.min(minOrderNotionalUsd, baseW[i]!))
  const ub = legs.map((l, i) => Math.max(lb[i]!, Number.isFinite(l.maxNotionalUsd) ? l.maxNotionalUsd : baseW[i]!))
  const w = raw.map((val, i) => clip(val, lb[i]!, ub[i]!))

  for (let iter = 0; iter < config.waterFillIterations; iter++) {
    const sumW = w.reduce((s, wi) => s + wi, 0)
    const rem = gTarget - sumW
    if (Math.abs(rem) < 0.01) break
    if (rem > 0) {
      const free = w.map((wi, i) => (wi < ub[i]! - WEIGHT_EPS ? i : -1)).filter((i) => i >= 0)
      if (free.length === 0) break
      const freeSum = free.reduce((s, i) => s + raw[i]!, 0)
      for (const i of free) {
        const share = freeSum > 0 ? raw[i]! / freeSum : 1 / free.length
        w[i] = Math.min(ub[i]!, w[i]! + rem * share)
      }
    } else {
      const free = w.map((wi, i) => (wi > lb[i]! + WEIGHT_EPS ? i : -1)).filter((i) => i >= 0)
      if (free.length === 0) break
      const freeSum = free.reduce((s, i) => s + (w[i]! - lb[i]!), 0)
      for (const i of free) {
        const share = freeSum > 0 ? (w[i]! - lb[i]!) / freeSum : 1 / free.length
        w[i] = Math.max(lb[i]!, w[i]! + rem * share)
      }
    }

    // Re-enforce hedge <= maxHedgeToDirRatio * dir so planned hedge never zeroes/reverses net.
    const dirSum = dirIdxs.reduce((s, i) => s + w[i]!, 0)
    const maxHedge = config.maxHedgeToDirRatio * dirSum
    if (w[hedgeIdx]! > maxHedge) {
      w[hedgeIdx] = Math.max(lb[hedgeIdx]!, maxHedge)
    }
  }

  // Enforce buyingPowerBudgetUsd cleanly if supplied, trimming excess above lower bounds proportionally to collateral.
  if (buyingPowerBudgetUsd !== undefined && Number.isFinite(buyingPowerBudgetUsd) && buyingPowerBudgetUsd > 0) {
    let bp = w.reduce((s, wi, i) => s + wi * cVec[i]!, 0)
    if (bp > buyingPowerBudgetUsd) {
      const excess = bp - buyingPowerBudgetUsd
      const maxTrimmableBp = w.reduce((s, wi, i) => s + Math.max(0, wi - lb[i]!) * cVec[i]!, 0)
      if (maxTrimmableBp > 0) {
        const frac = Math.min(1, excess / maxTrimmableBp)
        for (let i = 0; i < k; i++) {
          const trim = Math.max(0, w[i]! - lb[i]!) * frac
          w[i] = w[i]! - trim
        }
        bp = w.reduce((s, wi, i) => s + wi * cVec[i]!, 0)
      }
    }
  }

  // Enforce netBudgetUsd strictly after rounding/water-filling.
  const dirAfter = dirIdxs.reduce((s, i) => s + w[i]!, 0)
  const netAfter = dirAfter - w[hedgeIdx]!
  if (netAfter > netBudgetUsd) {
    const excess = netAfter - netBudgetUsd
    const dirSlack = dirIdxs.reduce((s, i) => s + Math.max(0, w[i]! - lb[i]!), 0)
    if (dirSlack > 0) {
      const frac = Math.min(1, excess / dirSlack)
      for (const i of dirIdxs) {
        w[i] = w[i]! - Math.max(0, w[i]! - lb[i]!) * frac
      }
    }
  }

  const allocatedLegs: F1AllocatedLeg[] = legs.map((leg, i) => {
    const rounded = toCentRoundedUsd(w[i]!)
    return {
      symbol: leg.symbol,
      tag: leg.tag,
      side: leg.side,
      baselineNotionalUsd: leg.baselineNotionalUsd,
      allocatedNotionalUsd: rounded,
      allocatedNotionalMicros: toCentMicros(rounded),
      collateralMultiplier: cVec[i]!,
    }
  })

  // Guarantee exact post-rounding non-reversal invariant: hedge <= maxHedgeToDirRatio * dir.
  const roundedDirCents = dirIdxs.reduce((s, i) => s + Math.round(allocatedLegs[i]!.allocatedNotionalUsd * 100), 0)
  const maxHedgeCents = Math.floor(roundedDirCents * config.maxHedgeToDirRatio)
  const hedgeLegAlloc = allocatedLegs[hedgeIdx]!
  const hedgeCents = Math.round(hedgeLegAlloc.allocatedNotionalUsd * 100)
  if (hedgeCents > maxHedgeCents && maxHedgeCents > 0) {
    const clampedUsd = maxHedgeCents / 100
    allocatedLegs[hedgeIdx] = {
      ...hedgeLegAlloc,
      allocatedNotionalUsd: clampedUsd,
      allocatedNotionalMicros: BigInt(maxHedgeCents) * CENT_MICROS,
    }
  }

  const allocW = allocatedLegs.map((l) => l.allocatedNotionalUsd)
  const allocatedGrossUsd = allocW.reduce((s, wi) => s + wi, 0)
  const allocatedBuyingPowerUsd = allocW.reduce((s, wi, i) => s + wi * cVec[i]!, 0)
  const allocatedDirUsd = dirIdxs.reduce((s, i) => s + allocW[i]!, 0)
  const allocatedHedgeUsd = allocW[hedgeIdx]!
  const allocatedNetUsd = allocatedDirUsd - allocatedHedgeUsd
  if (allocatedHedgeUsd >= allocatedDirUsd || allocatedDirUsd <= 0 || allocatedHedgeUsd <= 0) {
    return unappliedResult(legs, config, 'INVALID_VOLATILITY_OR_SOLVE')
  }

  return {
    applied: true,
    reason: null,
    legs: allocatedLegs,
    baselineGrossUsd,
    allocatedGrossUsd,
    baselineBuyingPowerUsd,
    allocatedBuyingPowerUsd,
    baselineNetUsd,
    allocatedNetUsd,
    baselineProjectedStressUsd: computeBasketVolUsd(baseW, signs, sigma),
    allocatedProjectedStressUsd: computeBasketVolUsd(allocW, signs, sigma),
    stockToEtfCorrelation,
    dirToHedgeCorrelation: rhoDh,
    etfRiskBudgetWeight,
    targetHedgeToDirRatio: allocatedHedgeUsd / allocatedDirUsd,
  }
}
