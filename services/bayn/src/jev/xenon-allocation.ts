import { Result } from 'effect'

import { compareCodePoint } from '../compare'
import { canonicalHashV1Result } from '../hash'
import {
  CENT_MICROS,
  USD_MICROS,
  notionalMicrosToUsd,
  type XenonHistorySnapshot,
  type XenonPlannedEnterOrder,
} from '../strategy/xenon-intraday-core/signals'
import { JevContractError } from './contract'
import { defaultXenonFrozenRankingInputs } from '../strategy/xenon-intraday-core/policy'

const BPS_SCALE = 10_000n
const CORR_SCALE = 1_000_000
const SHORT_COLLATERAL_NUM = 3n
const SHORT_COLLATERAL_DEN = 2n
const DEFAULT_ATR_BPS = 240
const MAX_RISK_OPEN_BPS = 375n
const BASE_SLIP_PER_SIDE_BPS = 2

export const XENON_MARGINAL_ALLOCATION_SCHEMA_VERSION = 'bayn.xenon-marginal-allocation.v1' as const

export type XenonAllocationBindingConstraint =
  | 'CASH_BUDGET'
  | 'RISK_BUDGET'
  | 'TOB_DEPTH'
  | 'CASH_HURDLE'
  | 'PER_LEG_CAP'
  | 'MIN_NOTIONAL'
  | 'UNCONSTRAINED'

export interface XenonMarginalAllocationPolicy {
  readonly schemaVersion: typeof XENON_MARGINAL_ALLOCATION_SCHEMA_VERSION
  readonly mode: 'SHADOW_ONLY'
  readonly grantsLiveCapitalAuthority: false
  readonly corrShrinkageBps: number
  readonly cashReserveBps: number
  readonly atrFloorBps: number
  readonly minOrderNotionalMicros: string
  readonly riskAversionScale: number
  readonly muPriorVolMultiple: number
  readonly enforceTobCap: boolean
  readonly enableCashHurdle: boolean
  readonly volParityF3Pairs: boolean
  readonly maxOpenRiskBps: number
  readonly strongP2MinRqBps: number
  readonly strongP2MinVolRatio: number
  readonly strongP2MaxMinute: number
  readonly strongF1MinMacBps: number
}

export const defaultXenonMarginalAllocationPolicy: XenonMarginalAllocationPolicy = Object.freeze({
  schemaVersion: XENON_MARGINAL_ALLOCATION_SCHEMA_VERSION,
  mode: 'SHADOW_ONLY',
  grantsLiveCapitalAuthority: false,
  corrShrinkageBps: 2_500,
  cashReserveBps: 800,
  atrFloorBps: 50,
  minOrderNotionalMicros: (3_000n * USD_MICROS).toString(),
  riskAversionScale: 18,
  muPriorVolMultiple: 0.35,
  enforceTobCap: true,
  enableCashHurdle: false,
  volParityF3Pairs: true,
  maxOpenRiskBps: Number(MAX_RISK_OPEN_BPS),
  strongP2MinRqBps: 30,
  strongP2MinVolRatio: 0.25,
  strongP2MaxMinute: 240,
  strongF1MinMacBps: 30,
})

export const cashHurdledXenonMarginalAllocationPolicy: XenonMarginalAllocationPolicy = Object.freeze({
  ...defaultXenonMarginalAllocationPolicy,
  riskAversionScale: 12,
  enableCashHurdle: true,
})

export const xenonMarginalAllocationPolicyHash = (
  policy: XenonMarginalAllocationPolicy = defaultXenonMarginalAllocationPolicy,
): Result.Result<string, JevContractError> =>
  canonicalHashV1Result(policy).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Failed to hash Xenon allocation policy', cause })),
  )

export interface CausalCovarianceEstimate {
  readonly symbols: readonly string[]
  readonly atrBps: readonly number[]
  /** Shrunk correlation matrix scaled by 1e6 (`-980_000..1_000_000`). */
  readonly corrMicros: readonly (readonly number[])[]
  /** Decimal variance-covariance matrix (`(atr_i / 1e4) * (atr_j / 1e4) * corr_ij`). */
  readonly covDecimal: readonly (readonly number[])[]
  readonly sampleSessions: number
}

const medianFinite = (values: readonly number[]): number => {
  const finite = values.filter((v) => Number.isFinite(v)).toSorted((a, b) => a - b)
  if (finite.length === 0) return Number.NaN
  const mid = Math.floor(finite.length / 2)
  const hi = finite[mid] ?? Number.NaN
  if (finite.length % 2 === 1) return hi
  const lo = finite[mid - 1] ?? hi
  return 0.5 * (lo + hi)
}

const isValidPolicy = (policy: XenonMarginalAllocationPolicy): boolean =>
  policy.schemaVersion === XENON_MARGINAL_ALLOCATION_SCHEMA_VERSION &&
  policy.mode === 'SHADOW_ONLY' &&
  policy.grantsLiveCapitalAuthority === false &&
  Number.isInteger(policy.corrShrinkageBps) &&
  policy.corrShrinkageBps >= 0 &&
  policy.corrShrinkageBps <= 10_000 &&
  Number.isInteger(policy.cashReserveBps) &&
  policy.cashReserveBps >= 0 &&
  policy.cashReserveBps < 10_000 &&
  Number.isFinite(policy.atrFloorBps) &&
  policy.atrFloorBps > 0 &&
  /^\d+$/.test(policy.minOrderNotionalMicros) &&
  Number.isFinite(policy.riskAversionScale) &&
  policy.riskAversionScale > 0 &&
  Number.isFinite(policy.muPriorVolMultiple) &&
  policy.muPriorVolMultiple >= 0 &&
  Number.isInteger(policy.maxOpenRiskBps) &&
  policy.maxOpenRiskBps > 0 &&
  policy.maxOpenRiskBps <= 10_000

/**
 * Pure, strictly causal covariance estimate derived solely from completed prior sessions
 * in `XenonHistorySnapshot`. Combines trailing <=20-session daily return correlation
 * (clipped to [-0.98, 0.98] and shrunk toward identity) with robust median ATR10 volatility.
 */
export const computeCausalShrunkCovariance = (
  history: XenonHistorySnapshot,
  symbols: readonly string[],
  shrinkageBps: number = defaultXenonMarginalAllocationPolicy.corrShrinkageBps,
  atrFloorBps: number = defaultXenonMarginalAllocationPolicy.atrFloorBps,
): CausalCovarianceEstimate => {
  const k = symbols.length
  const shrink = Math.max(0, Math.min(1, shrinkageBps / 10_000))
  const histSyms = history.lastSymbols ?? []
  const idxBySym = new Map<string, number>()
  for (let i = 0; i < histSyms.length; i += 1) {
    const sym = histSyms[i]
    if (sym !== undefined) idxBySym.set(sym, i)
  }

  const atrBps: number[] = []
  const rangeTail = history.histRanges.slice(-10)
  for (const sym of symbols) {
    const idx = idxBySym.get(sym)
    const vals: number[] = []
    if (idx !== undefined) {
      for (const row of rangeTail) {
        const v = row[idx]
        if (v !== undefined && Number.isFinite(v) && v > 20) vals.push(v)
      }
    }
    const med = medianFinite(vals)
    atrBps.push(Math.max(Number.isFinite(med) ? med : DEFAULT_ATR_BPS, atrFloorBps))
  }

  // Trailing <=20 completed closes -> up to 19 daily returns.
  const closeTail = history.histCloses.slice(-20)
  const indices = symbols.map((s) => idxBySym.get(s))
  const allMapped = indices.every((idx): idx is number => idx !== undefined)
  const returns: number[][] = []
  if (allMapped && closeTail.length >= 6) {
    for (let t = 1; t < closeTail.length; t += 1) {
      const prev = closeTail[t - 1]
      const curr = closeTail[t]
      if (prev === undefined || curr === undefined) continue
      const row: number[] = []
      let ok = true
      for (const idx of indices) {
        const p0 = prev[idx!]
        const p1 = curr[idx!]
        if (p0 === undefined || p1 === undefined || !Number.isFinite(p0) || !Number.isFinite(p1) || p0 <= 0) {
          ok = false
          break
        }
        row.push(p1 / p0 - 1)
      }
      if (ok) returns.push(row)
    }
  }

  const corr: number[][] = Array.from({ length: k }, (_, i) => Array.from({ length: k }, (__, j) => (i === j ? 1 : 0)))
  if (returns.length >= 5) {
    const n = returns.length
    const means = Array.from({ length: k }, (_, i) => returns.reduce((acc, row) => acc + (row[i] ?? 0), 0) / n)
    const vars = Array.from({ length: k }, (_, i) => {
      let s = 0
      for (const row of returns) {
        const d = (row[i] ?? 0) - (means[i] ?? 0)
        s += d * d
      }
      return s / (n - 1)
    })
    for (let i = 0; i < k; i += 1) {
      for (let j = i + 1; j < k; j += 1) {
        let cov = 0
        for (const row of returns) {
          cov += ((row[i] ?? 0) - (means[i] ?? 0)) * ((row[j] ?? 0) - (means[j] ?? 0))
        }
        cov /= n - 1
        const denom = Math.sqrt(Math.max((vars[i] ?? 0) * (vars[j] ?? 0), 1e-24))
        const raw = denom > 0 ? cov / denom : 0
        const clipped = Math.max(-0.98, Math.min(0.98, Number.isFinite(raw) ? raw : 0))
        const shrunk = (1 - shrink) * clipped
        corr[i]![j] = shrunk
        corr[j]![i] = shrunk
      }
    }
  }

  const corrMicros = corr.map((row) => row.map((v) => Math.round(v * CORR_SCALE)))
  const covDecimal = Array.from({ length: k }, (_, i) => {
    const si = (atrBps[i] ?? DEFAULT_ATR_BPS) / 10_000
    return Array.from({ length: k }, (__, j) => {
      const sj = (atrBps[j] ?? DEFAULT_ATR_BPS) / 10_000
      return si * sj * (corr[i]![j] ?? 0)
    })
  })
  return { symbols: [...symbols], atrBps, corrMicros, covDecimal, sampleSessions: returns.length }
}

const projectWeightedBoxSimplex = (
  v: readonly number[],
  weights: readonly number[],
  upper: readonly number[],
  budget: number,
): number[] => {
  const k = v.length
  const clamped = v.map((x, i) => Math.max(0, Math.min(upper[i] ?? 0, x)))
  let dot = 0
  for (let i = 0; i < k; i += 1) dot += (weights[i] ?? 0) * (clamped[i] ?? 0)
  if (dot <= budget + 1e-12) return clamped

  let lo = 0
  let hi = 0
  for (let i = 0; i < k; i += 1) {
    const w = weights[i] ?? 0
    if (w > 0) {
      const cand = (v[i] ?? 0) / w
      if (cand > hi) hi = cand
    }
  }
  const weightedSum = (lam: number): number => {
    let sum = 0
    for (let i = 0; i < k; i += 1) {
      const x = Math.max(0, Math.min(upper[i] ?? 0, (v[i] ?? 0) - lam * (weights[i] ?? 0)))
      sum += (weights[i] ?? 0) * x
    }
    return sum
  }
  while (weightedSum(hi) > budget && hi < 1e18) {
    hi = hi > 0 ? hi * 2 : 1
  }
  for (let iter = 0; iter < 60; iter += 1) {
    const mid = 0.5 * (lo + hi)
    if (weightedSum(mid) > budget) lo = mid
    else hi = mid
  }
  return v.map((val, i) => Math.max(0, Math.min(upper[i] ?? 0, val - hi * (weights[i] ?? 0))))
}

const estimateMaxEigenvalue = (matrix: readonly (readonly number[])[]): number => {
  // Gershgorin upper bound is O(k^2), exact, deterministic, and always >= lambda_max for PSD symmetric matrices.
  let bound = 0
  for (let i = 0; i < matrix.length; i += 1) {
    const row = matrix[i] ?? []
    let rowSum = 0
    for (let j = 0; j < row.length; j += 1) rowSum += Math.abs(row[j] ?? 0)
    if (rowSum > bound) bound = rowSum
  }
  return Math.max(bound, 1e-9)
}

const projectHalfspace = (v: readonly number[], a: readonly number[], rhs: number): number[] => {
  let dot = 0
  let normSq = 0
  for (let i = 0; i < v.length; i += 1) {
    const ai = a[i] ?? 0
    dot += ai * (v[i] ?? 0)
    normSq += ai * ai
  }
  if (dot <= rhs + 1e-12 || normSq <= 1e-24) return [...v]
  const lam = (dot - rhs) / normSq
  return v.map((x, i) => x - lam * (a[i] ?? 0))
}

const projectBudgetRiskBox = (
  v: readonly number[],
  budgetWeights: readonly number[],
  upper: readonly number[],
  stopFracs: readonly number[],
  riskLimU: number,
): number[] => {
  const initial = projectWeightedBoxSimplex(v, budgetWeights, upper, 1)
  if (stopFracs.every((s) => s <= 0)) return initial
  let initRisk = 0
  for (let i = 0; i < initial.length; i += 1) initRisk += (stopFracs[i] ?? 0) * (initial[i] ?? 0)
  if (initRisk <= riskLimU + 1e-12) return initial
  // Dykstra's alternating projection onto {0 <= w <= upper, bw^T w <= 1} ∩ {sf^T w <= riskLimU}.
  const k = v.length
  let x = [...v]
  let p1 = Array.from({ length: k }, () => 0)
  let p2 = Array.from({ length: k }, () => 0)
  for (let iter = 0; iter < 30; iter += 1) {
    const y = projectWeightedBoxSimplex(
      x.map((xi, i) => xi + (p1[i] ?? 0)),
      budgetWeights,
      upper,
      1,
    )
    p1 = x.map((xi, i) => xi + (p1[i] ?? 0) - (y[i] ?? 0))
    const z = projectHalfspace(
      y.map((yi, i) => yi + (p2[i] ?? 0)),
      stopFracs,
      riskLimU,
    )
    p2 = y.map((yi, i) => yi + (p2[i] ?? 0) - (z[i] ?? 0))
    let maxDiff = 0
    for (let i = 0; i < k; i += 1) {
      const d = Math.abs((z[i] ?? 0) - (x[i] ?? 0))
      if (d > maxDiff) maxDiff = d
    }
    x = z
    if (maxDiff < 1e-10) break
  }
  return projectWeightedBoxSimplex(x, budgetWeights, upper, 1)
}

const solveContinuousQp = (
  muNet: readonly number[],
  signedCov: readonly (readonly number[])[],
  caps: readonly number[],
  budgetWeights: readonly number[],
  totalBudget: number,
  gamma: number,
  stopFracs: readonly number[],
  maxRiskUsd: number,
): number[] => {
  const k = muNet.length
  if (k === 0 || totalBudget <= 0) return Array.from({ length: k }, () => 0)
  const scale = Math.max(totalBudget, 1)
  const capU = caps.map((c) => Math.max(0, c) / scale)
  const lip = Math.max(estimateMaxEigenvalue(signedCov) * gamma, 1e-9)
  const step = 0.85 / lip
  const riskLimU = Math.max(0, maxRiskUsd) / scale
  let w = Array.from({ length: k }, () => 0)

  for (let iter = 0; iter < 400; iter += 1) {
    const cand: number[] = Array.from({ length: k }, () => 0)
    for (let i = 0; i < k; i += 1) {
      let sw = 0
      const row = signedCov[i] ?? []
      for (let j = 0; j < k; j += 1) sw += (row[j] ?? 0) * (w[j] ?? 0)
      cand[i] = (w[i] ?? 0) + step * ((muNet[i] ?? 0) - gamma * sw)
    }
    const next = projectBudgetRiskBox(cand, budgetWeights, capU, stopFracs, riskLimU)
    let maxDiff = 0
    for (let i = 0; i < k; i += 1) {
      const d = Math.abs((next[i] ?? 0) - (w[i] ?? 0))
      if (d > maxDiff) maxDiff = d
    }
    w = next
    if (maxDiff < 1e-9) break
  }
  return w.map((x) => x * scale)
}

const floorMicrosToCents = (micros: bigint): bigint => (micros <= 0n ? 0n : (micros / CENT_MICROS) * CENT_MICROS)

const requiredCashMicros = (side: 'LONG' | 'SHORT', notionalMicros: bigint): bigint =>
  side === 'SHORT'
    ? (notionalMicros * SHORT_COLLATERAL_NUM + SHORT_COLLATERAL_DEN - 1n) / SHORT_COLLATERAL_DEN
    : notionalMicros

const stopRiskMicros = (notionalMicros: bigint, stopDistanceBps: number): bigint =>
  notionalMicros <= 0n || stopDistanceBps <= 0
    ? 0n
    : (notionalMicros * BigInt(Math.round(stopDistanceBps)) + BPS_SCALE - 1n) / BPS_SCALE

const volParitySplitMicros = (
  indices: readonly number[],
  atrBps: readonly number[],
  totalMicros: bigint,
  capsMicros: readonly bigint[],
): Map<number, bigint> => {
  const out = new Map<number, bigint>()
  for (const idx of indices) out.set(idx, 0n)
  if (indices.length === 0 || totalMicros <= 0n) return out
  const weights = indices.map((i) => 1 / Math.max(atrBps[i] ?? DEFAULT_ATR_BPS, 1))
  let rem = totalMicros
  let active = indices.map((_, j) => j)
  for (let pass = 0; pass < indices.length; pass += 1) {
    if (active.length === 0 || rem <= 0n) break
    const wSum = active.reduce((acc, j) => acc + (weights[j] ?? 0), 0)
    if (wSum <= 0) break
    let cappedAny = false
    const nextActive: number[] = []
    for (const j of active) {
      const idx = indices[j]!
      const wRatio = (weights[j] ?? 0) / wSum
      const prop = floorMicrosToCents(BigInt(Math.floor(Number(rem) * wRatio)))
      const cap = capsMicros[idx] ?? 0n
      if (prop >= cap) {
        out.set(idx, floorMicrosToCents(cap))
        rem -= floorMicrosToCents(cap)
        cappedAny = true
      } else {
        nextActive.push(j)
      }
    }
    if (!cappedAny) {
      for (const j of active) {
        const idx = indices[j]!
        const wRatio = (weights[j] ?? 0) / wSum
        const alloc = floorMicrosToCents(BigInt(Math.floor(Number(rem) * wRatio)))
        const cap = floorMicrosToCents(capsMicros[idx] ?? 0n)
        out.set(idx, alloc < cap ? alloc : cap)
      }
      break
    }
    active = nextActive
  }
  return out
}

const defaultHalfSpreadForSymbol = (symbol: string): number => {
  if (Object.hasOwn(defaultXenonFrozenRankingInputs, symbol)) {
    return defaultXenonFrozenRankingInputs[symbol as keyof typeof defaultXenonFrozenRankingInputs][0]
  }
  return 1.5
}

const diversificationRatioBps = (
  notionals: readonly bigint[],
  atrBps: readonly number[],
  signedCov: readonly (readonly number[])[],
): number => {
  let weightedVol = 0
  let varSum = 0
  for (let i = 0; i < notionals.length; i += 1) {
    const wi = notionalMicrosToUsd(notionals[i] ?? 0n)
    weightedVol += wi * ((atrBps[i] ?? DEFAULT_ATR_BPS) / 10_000)
    const row = signedCov[i] ?? []
    for (let j = 0; j < notionals.length; j += 1) {
      const wj = notionalMicrosToUsd(notionals[j] ?? 0n)
      varSum += wi * wj * (row[j] ?? 0)
    }
  }
  if (weightedVol <= 0 || varSum <= 0) return 10_000
  return Math.round((weightedVol / Math.sqrt(varSum)) * 10_000)
}

export interface XenonMarginalAllocationInput {
  readonly orders: readonly XenonPlannedEnterOrder[]
  readonly equityMicros: bigint
  readonly availableCashMicros: bigint
  readonly remainingOpenRiskMicros: bigint
  readonly history: XenonHistorySnapshot
  readonly policy?: XenonMarginalAllocationPolicy
  readonly tobDepthMicrosBySymbol?: Readonly<Record<string, bigint>>
  readonly halfSpreadBpsBySymbol?: Readonly<Record<string, number>>
  readonly signalMinute?: number
  readonly rqBps?: number | null
  readonly benchmarkAtr10Bps?: number | null
  readonly macroBps?: number | null
  readonly p2BasketsCompleted?: number
}

export interface XenonMarginalAllocationReceipt {
  readonly schemaVersion: typeof XENON_MARGINAL_ALLOCATION_SCHEMA_VERSION
  readonly mode: 'SHADOW_ONLY'
  readonly grantsLiveCapitalAuthority: false
  readonly allocatedOrders: readonly XenonPlannedEnterOrder[]
  readonly droppedReasons: Readonly<Record<string, string>>
  readonly bindingConstraint: XenonAllocationBindingConstraint
  readonly diversificationRatioBps: number
  readonly cashUtilizationBps: number
  readonly shortCollateralReservedMicros: string
  readonly totalAllocatedNotionalMicros: string
  readonly totalAllocatedRiskMicros: string
  readonly tobClippedSymbols: readonly string[]
  readonly policyHash: string
  readonly decisionHash: string
}

const finalizeReceipt = (
  policyHash: string,
  allocatedOrders: readonly XenonPlannedEnterOrder[],
  droppedReasons: Readonly<Record<string, string>>,
  bindingConstraint: XenonAllocationBindingConstraint,
  divRatioBps: number,
  equityMicros: bigint,
  tobClippedSymbols: readonly string[],
): Result.Result<XenonMarginalAllocationReceipt, JevContractError> => {
  let shortCollateral = 0n
  let totalCash = 0n
  let totalNotional = 0n
  let totalRisk = 0n
  for (const order of allocatedOrders) {
    totalNotional += order.notionalMicros
    totalCash += requiredCashMicros(order.side, order.notionalMicros)
    if (order.side === 'SHORT') {
      shortCollateral += requiredCashMicros('SHORT', order.notionalMicros)
    }
    totalRisk += stopRiskMicros(order.notionalMicros, order.bracketMicros.stopDistanceBps)
  }
  const cashUtilBps = equityMicros > 0n ? Number((totalCash * BPS_SCALE) / equityMicros) : 0
  const material = {
    schemaVersion: XENON_MARGINAL_ALLOCATION_SCHEMA_VERSION,
    mode: 'SHADOW_ONLY' as const,
    grantsLiveCapitalAuthority: false as const,
    allocated: allocatedOrders.map((o) => ({
      symbol: o.symbol,
      side: o.side,
      tag: o.tag,
      notionalMicros: o.notionalMicros.toString(),
    })),
    droppedReasons: Object.fromEntries(Object.entries(droppedReasons).toSorted(([a], [b]) => compareCodePoint(a, b))),
    bindingConstraint,
    diversificationRatioBps: divRatioBps,
    cashUtilizationBps: cashUtilBps,
    shortCollateralReservedMicros: shortCollateral.toString(),
    totalAllocatedNotionalMicros: totalNotional.toString(),
    totalAllocatedRiskMicros: totalRisk.toString(),
    tobClippedSymbols: [...tobClippedSymbols].toSorted(compareCodePoint),
    policyHash,
  }
  return canonicalHashV1Result(material).pipe(
    Result.map((decisionHash) => ({
      schemaVersion: XENON_MARGINAL_ALLOCATION_SCHEMA_VERSION,
      mode: 'SHADOW_ONLY' as const,
      grantsLiveCapitalAuthority: false as const,
      allocatedOrders,
      droppedReasons: material.droppedReasons,
      bindingConstraint,
      diversificationRatioBps: divRatioBps,
      cashUtilizationBps: cashUtilBps,
      shortCollateralReservedMicros: material.shortCollateralReservedMicros,
      totalAllocatedNotionalMicros: material.totalAllocatedNotionalMicros,
      totalAllocatedRiskMicros: material.totalAllocatedRiskMicros,
      tobClippedSymbols: material.tobClippedSymbols,
      policyHash,
      decisionHash,
    })),
    Result.mapError((cause) => new JevContractError({ message: 'Failed to hash Xenon allocation receipt', cause })),
  )
}

const withNotional = (order: XenonPlannedEnterOrder, notionalMicros: bigint): XenonPlannedEnterOrder => ({
  ...order,
  notionalMicros,
  notionalUsd: notionalMicrosToUsd(notionalMicros),
})

/**
 * Pure, exact-BigInt, SHA-256 hash-bound SHADOW_ONLY marginal dollar allocator for
 * simultaneous Xenon entry baskets. Guarantees by construction (via floor-to-cents
 * quantization and final exact-BigInt cap clamping) that:
 * - sum(long + 1.5 * short) <= floor(availableCashMicros * (1 - cashReserveBps/10000))
 * - every allocated leg <= min(plannedCap, tobDepthMicros)
 * - sum(stopRiskMicros) <= remainingOpenRiskMicros
 * - every allocated leg >= policy.minOrderNotionalMicros (or dropped)
 */
export const allocateXenonMarginalBasket = (
  input: XenonMarginalAllocationInput,
): Result.Result<XenonMarginalAllocationReceipt, JevContractError> =>
  Result.gen(function* () {
    const policy = input.policy ?? defaultXenonMarginalAllocationPolicy
    if (!isValidPolicy(policy)) {
      return yield* Result.fail(new JevContractError({ message: 'Invalid Xenon marginal allocation policy' }))
    }
    if (input.equityMicros <= 0n || input.availableCashMicros < 0n || input.remainingOpenRiskMicros < 0n) {
      return yield* Result.fail(
        new JevContractError({ message: 'Xenon allocation requires positive equity and non-negative cash/risk' }),
      )
    }
    const policyHash = yield* xenonMarginalAllocationPolicyHash(policy)
    const enters = input.orders
    if (enters.length === 0) {
      return yield* finalizeReceipt(policyHash, [], {}, 'UNCONSTRAINED', 10_000, input.equityMicros, [])
    }

    const minNotionalMicros = BigInt(policy.minOrderNotionalMicros)
    const reserveBudgetMicros = floorMicrosToCents(
      (input.availableCashMicros * (BPS_SCALE - BigInt(policy.cashReserveBps))) / BPS_SCALE,
    )
    const isP2 = enters.some((o) => o.tag.startsWith('P2_'))
    const isF3b = enters.some((o) => o.tag === 'F3_W1B_ETF')
    const isF3a = enters.some((o) => o.tag.startsWith('F3_W1A'))
    const isF1 = enters.some((o) => o.tag.startsWith('F1_'))

    const dropAll = (reason: string) => {
      const dropped: Record<string, string> = {}
      for (const order of enters) dropped[order.symbol] = reason
      return finalizeReceipt(policyHash, [], dropped, 'CASH_HURDLE', 10_000, input.equityMicros, [])
    }

    if (policy.enableCashHurdle) {
      if (isF3b) return yield* dropAll('CASH_HURDLE_F3_W1B')
      if (isP2) {
        const rqAbs = input.rqBps !== null && input.rqBps !== undefined ? Math.abs(input.rqBps) : 0
        const benchAtr = Math.max(input.benchmarkAtr10Bps ?? DEFAULT_ATR_BPS, policy.atrFloorBps)
        const reqRq = Math.max(policy.strongP2MinRqBps, policy.strongP2MinVolRatio * benchAtr)
        const late = input.signalMinute !== undefined && input.signalMinute > policy.strongP2MaxMinute
        if ((input.p2BasketsCompleted ?? 0) >= 1 || late || rqAbs < reqRq) {
          return yield* dropAll('CASH_HURDLE_P2_WEAK_OR_CAPPED')
        }
      }
      if (isF1) {
        const macAbs = input.macroBps !== null && input.macroBps !== undefined ? Math.abs(input.macroBps) : 0
        if (macAbs < policy.strongF1MinMacBps) {
          return yield* dropAll('CASH_HURDLE_F1_WEAK_MACRO')
        }
      }
    }

    const symbols = enters.map((o) => o.symbol)
    const sides = enters.map((o) => (o.side === 'LONG' ? 1 : -1))
    const covEst = computeCausalShrunkCovariance(input.history, symbols, policy.corrShrinkageBps, policy.atrFloorBps)
    const signedCov = covEst.covDecimal.map((row, i) => row.map((v, j) => v * sides[i]! * sides[j]!))
    const stopBps = enters.map((o) => o.bracketMicros.stopDistanceBps)
    const stopFracs = stopBps.map((b) => b / 10_000)

    const tobClippedSymbols: string[] = []
    const droppedReasons: Record<string, string> = {}
    const capsMicros: bigint[] = enters.map((order) => {
      let cap = floorMicrosToCents(order.notionalMicros)
      if (policy.enforceTobCap && input.tobDepthMicrosBySymbol !== undefined) {
        const tob = input.tobDepthMicrosBySymbol[order.symbol]
        if (tob !== undefined) {
          const tobFloor = floorMicrosToCents(tob)
          if (tobFloor < cap) {
            cap = tobFloor
            tobClippedSymbols.push(order.symbol)
          }
        }
      }
      return cap
    })

    const budgetWeights = enters.map((o) => (o.side === 'SHORT' ? 1.5 : 1.0))
    const rawNotionals: bigint[] = Array.from({ length: enters.length }, () => 0n)
    let binding: XenonAllocationBindingConstraint = 'UNCONSTRAINED'

    if (isF3a && policy.volParityF3Pairs) {
      const totalPlanned = enters.reduce((acc, o) => acc + o.notionalMicros, 0n)
      const sideBudgetMax = floorMicrosToCents((reserveBudgetMicros * 2n) / 5n) // long(1.0) + short(1.5) = 2.5x per pair side
      const perSideTarget = totalPlanned / 2n < sideBudgetMax ? totalPlanned / 2n : sideBudgetMax
      const longs = enters.flatMap((o, i) => (o.side === 'LONG' ? [i] : []))
      const shorts = enters.flatMap((o, i) => (o.side === 'SHORT' ? [i] : []))
      for (const [idx, val] of volParitySplitMicros(longs, covEst.atrBps, perSideTarget, capsMicros)) {
        rawNotionals[idx] = val
      }
      for (const [idx, val] of volParitySplitMicros(shorts, covEst.atrBps, perSideTarget, capsMicros)) {
        rawNotionals[idx] = val
      }
      binding = tobClippedSymbols.length > 0 ? 'TOB_DEPTH' : 'PER_LEG_CAP'
    } else {
      const costVec = enters.map((o) => {
        const halfSpread = input.halfSpreadBpsBySymbol?.[o.symbol] ?? defaultHalfSpreadForSymbol(o.symbol)
        return (2 * halfSpread + 2 * BASE_SLIP_PER_SIDE_BPS) / 10_000
      })
      const muNet = enters.map((_, i) => {
        const sigma = (covEst.atrBps[i] ?? DEFAULT_ATR_BPS) / 10_000
        const gross =
          policy.enableCashHurdle && isP2
            ? (30 *
                (Math.abs(input.rqBps ?? 0) /
                  Math.max(input.benchmarkAtr10Bps ?? DEFAULT_ATR_BPS, policy.atrFloorBps))) /
              10_000
            : policy.muPriorVolMultiple * sigma
        const net = gross - (costVec[i] ?? 0)
        return policy.enableCashHurdle ? net : Math.max(net, 1 / 10_000)
      })
      const hadF1Hedge = isF1 && enters.some((o) => o.tag === 'F1_MEGA_HEDGE')
      let remBudgetMicros = reserveBudgetMicros
      let remRiskMicros = input.remainingOpenRiskMicros
      const qpIndices: number[] = []
      if (hadF1Hedge) {
        for (let i = 0; i < enters.length; i += 1) {
          const o = enters[i]!
          if (o.tag === 'F1_MEGA_HEDGE') {
            const maxByCash =
              o.side === 'SHORT'
                ? floorMicrosToCents((remBudgetMicros * SHORT_COLLATERAL_DEN) / SHORT_COLLATERAL_NUM)
                : floorMicrosToCents(remBudgetMicros)
            const stopBpsH = Math.max(1, Math.round(stopBps[i] ?? 0))
            const maxByRisk = floorMicrosToCents((remRiskMicros * BPS_SCALE) / BigInt(stopBpsH))
            let val = capsMicros[i] ?? 0n
            if (maxByCash < val) val = maxByCash
            if (maxByRisk < val) val = maxByRisk
            val = floorMicrosToCents(val)
            if (val < minNotionalMicros) {
              return yield* dropAll('F1_HEDGE_DROPPED')
            }
            rawNotionals[i] = val
            const hCash = requiredCashMicros(o.side, val)
            const hRisk = stopRiskMicros(val, stopBps[i] ?? 0)
            remBudgetMicros = remBudgetMicros > hCash ? remBudgetMicros - hCash : 0n
            remRiskMicros = remRiskMicros > hRisk ? remRiskMicros - hRisk : 0n
          } else {
            qpIndices.push(i)
          }
        }
      } else {
        for (let i = 0; i < enters.length; i += 1) qpIndices.push(i)
      }
      const totalPlannedCash = qpIndices.reduce(
        (acc, i) => acc + requiredCashMicros(enters[i]!.side, enters[i]!.notionalMicros),
        0n,
      )
      const effectiveBudgetMicros = totalPlannedCash < remBudgetMicros ? totalPlannedCash : remBudgetMicros
      const budgetUsd = notionalMicrosToUsd(effectiveBudgetMicros)
      const maxRiskUsd = notionalMicrosToUsd(remRiskMicros)
      const capsUsd = capsMicros.map(notionalMicrosToUsd)
      const qpIndexSet = new Set(qpIndices)
      const activeMask = muNet.map((m, i) => qpIndexSet.has(i) && m > 0 && (capsMicros[i] ?? 0n) >= minNotionalMicros)
      const solveActive = (mask: readonly boolean[]) => {
        const idxs = mask.flatMap((ok, i) => (ok ? [i] : []))
        if (idxs.length === 0) return Array.from({ length: enters.length }, () => 0)
        const subMu = idxs.map((i) => muNet[i] ?? 0)
        const subCov = idxs.map((i) => idxs.map((j) => signedCov[i]![j] ?? 0))
        const subCaps = idxs.map((i) => capsUsd[i] ?? 0)
        const subBw = idxs.map((i) => budgetWeights[i] ?? 1)
        const subSf = idxs.map((i) => stopFracs[i] ?? 0)
        const subSol = solveContinuousQp(
          subMu,
          subCov,
          subCaps,
          subBw,
          budgetUsd,
          policy.riskAversionScale,
          subSf,
          maxRiskUsd,
        )
        const full = Array.from({ length: enters.length }, () => 0)
        idxs.forEach((origIdx, j) => {
          full[origIdx] = subSol[j] ?? 0
        })
        return full
      }
      let solUsd = solveActive(activeMask)
      const minUsd = notionalMicrosToUsd(minNotionalMicros)
      const keptMask = activeMask.map((ok, i) => ok && (solUsd[i] ?? 0) >= minUsd)
      if (keptMask.some((ok, i) => ok !== activeMask[i])) {
        solUsd = solveActive(keptMask)
      }
      for (const i of qpIndices) {
        const floored = floorMicrosToCents(BigInt(Math.floor(Math.max(0, solUsd[i] ?? 0) * 1_000_000)))
        const capped = floored < (capsMicros[i] ?? 0n) ? floored : (capsMicros[i] ?? 0n)
        rawNotionals[i] = capped >= minNotionalMicros ? capped : 0n
      }
      binding = tobClippedSymbols.length > 0 ? 'TOB_DEPTH' : 'CASH_BUDGET'
    }

    // Final exact-BigInt invariant enforcement: cash/collateral & stop-risk can NEVER overshoot.
    let usedCash = 0n
    let usedRisk = 0n
    for (let i = 0; i < enters.length; i += 1) {
      const n = rawNotionals[i] ?? 0n
      usedCash += requiredCashMicros(enters[i]!.side, n)
      usedRisk += stopRiskMicros(n, stopBps[i] ?? 0)
    }
    if (usedCash > reserveBudgetMicros && usedCash > 0n) {
      for (let i = 0; i < enters.length; i += 1) {
        rawNotionals[i] = floorMicrosToCents(((rawNotionals[i] ?? 0n) * reserveBudgetMicros) / usedCash)
      }
      binding = 'CASH_BUDGET'
      usedRisk = enters.reduce(
        (acc, o, i) => acc + stopRiskMicros(rawNotionals[i] ?? 0n, o.bracketMicros.stopDistanceBps),
        0n,
      )
    }
    if (usedRisk > input.remainingOpenRiskMicros && usedRisk > 0n) {
      for (let i = 0; i < enters.length; i += 1) {
        rawNotionals[i] = floorMicrosToCents(((rawNotionals[i] ?? 0n) * input.remainingOpenRiskMicros) / usedRisk)
      }
      binding = 'RISK_BUDGET'
    }

    const allocatedOrders: XenonPlannedEnterOrder[] = []
    const finalNotionals: bigint[] = []
    for (let i = 0; i < enters.length; i += 1) {
      const order = enters[i]!
      const n = floorMicrosToCents(rawNotionals[i] ?? 0n)
      if (n >= minNotionalMicros) {
        allocatedOrders.push(withNotional(order, n))
        finalNotionals.push(n)
      } else {
        finalNotionals.push(0n)
        droppedReasons[order.symbol] =
          tobClippedSymbols.includes(order.symbol) && (capsMicros[i] ?? 0n) < minNotionalMicros
            ? 'TOB_BELOW_MIN_NOTIONAL'
            : policy.enableCashHurdle
              ? 'BELOW_MARGINAL_HURDLE_OR_MIN_NOTIONAL'
              : 'BELOW_MIN_NOTIONAL'
      }
    }
    let finalOrders: XenonPlannedEnterOrder[] = allocatedOrders
    if (allocatedOrders.length === 0) {
      binding = policy.enableCashHurdle ? 'CASH_HURDLE' : 'MIN_NOTIONAL'
    } else if (isF1 && enters.some((o) => o.tag === 'F1_MEGA_HEDGE')) {
      const hasHedge = allocatedOrders.some((o) => o.tag === 'F1_MEGA_HEDGE')
      const hasDir = allocatedOrders.some((o) => o.tag !== 'F1_MEGA_HEDGE')
      if (!hasHedge) {
        return yield* dropAll('F1_HEDGE_DROPPED')
      }
      if (!hasDir) {
        return yield* dropAll('F1_ORPHAN_HEDGE')
      }
    } else if (isF3a) {
      const survivingLongs = allocatedOrders.filter((o) => o.side === 'LONG')
      const survivingShorts = allocatedOrders.filter((o) => o.side === 'SHORT')
      const pairCount = Math.min(survivingLongs.length, survivingShorts.length)
      if (pairCount === 0) {
        return yield* dropAll('F3_UNPAIRED_AFTER_PRUNE')
      }
      if (survivingLongs.length !== survivingShorts.length) {
        const keepSyms = new Set<string>([
          ...survivingLongs.slice(0, pairCount).map((o) => o.symbol),
          ...survivingShorts.slice(0, pairCount).map((o) => o.symbol),
        ])
        for (const o of allocatedOrders) {
          if (!keepSyms.has(o.symbol)) droppedReasons[o.symbol] = 'F3_UNPAIRED_AFTER_PRUNE'
        }
        finalOrders = allocatedOrders.filter((o) => keepSyms.has(o.symbol))
      }
    }
    const finalOrderSet = new Set(finalOrders.map((o) => o.symbol))
    const reconciledNotionals = enters.map((o, i) => (finalOrderSet.has(o.symbol) ? (finalNotionals[i] ?? 0n) : 0n))
    const divRatio = diversificationRatioBps(reconciledNotionals, covEst.atrBps, signedCov)
    return yield* finalizeReceipt(
      policyHash,
      finalOrders,
      droppedReasons,
      binding,
      divRatio,
      input.equityMicros,
      tobClippedSymbols,
    )
  })
