import { Result } from 'effect'

import type { StrategyDefinition, TargetPortfolio, VerifiedStrategyContext } from '../core'
import {
  type EquityKTrancheError,
  type EquityKTranchePolicy,
  EquityKTrancheProfile,
  equityKTrancheFailure,
  equityKTrancheSectorColumns,
  equityKTrancheUniverse,
} from './policy'

const NORM_EPS = 1e-12
const AUDIT_TOL = 1e-9

export type EquityKTrancheRiskSnapshot = Readonly<{
  /** Per-asset eligibility flags aligned to `policy.universe`. */
  readonly available: readonly boolean[]
  /** Causal SPY beta per asset aligned to `policy.universe`. */
  readonly spyBeta: readonly number[]
  /** Causal Macro V3 beta per asset (required for ALPHA-58 macro-orthogonal profile). */
  readonly macroBeta?: readonly number[]
  /** Trailing close-to-close return history `[lookbackDay][assetIndex]` for ex-ante forecast vol. */
  readonly returnHistory: readonly (readonly number[])[]
  /** Per-asset annualized (or consistent daily) diagonal volatility aligned to `policy.universe`. */
  readonly diagonalVol: readonly number[]
}>

export type EquityKTrancheMarketContext = Readonly<{
  readonly sessionDate: string
  readonly symbols: readonly string[]
  /** Five-seed standardized/raw scores from the Residual expert `[seedIdx][assetIdx]`. */
  readonly residualSeedScores: readonly (readonly number[])[]
  /** Five-seed standardized/raw scores from the Session Tug expert `[seedIdx][assetIdx]`. */
  readonly tugSeedScores: readonly (readonly number[])[]
  /** Parameter-free original-vintage XBRL quality composite `[assetIdx]` (NaN for missing). */
  readonly xbrlQualityScores: readonly number[]
  /** Up to `trancheDepth - 1` prior feasible same-phase K1 tranches `[lagIdx][assetIdx]`. */
  readonly priorSamePhaseTranches: readonly (readonly number[])[]
  readonly risk: EquityKTrancheRiskSnapshot
}>

export type EquityKTrancheAudit = Readonly<{
  readonly gross: number
  readonly forecastVol: number
  readonly maxDiagonalShare: number
  readonly dollarResidual: number
  readonly sectorBetaResidual: number
  readonly maxSectorNet: number
  readonly spyBetaResidual: number
  readonly macroBetaResidual: number
  readonly activeNames: number
  readonly trancheCount: number
}>

export type EquityKTrancheTarget = TargetPortfolio &
  Readonly<{
    readonly policyHash: string
    readonly sessionDate: string
    readonly authority: 'OBSERVE'
    readonly currentTranche: readonly number[]
    readonly weights: readonly number[]
    readonly audit: EquityKTrancheAudit
  }>

export const standardizeCrossSection = (
  scores: readonly number[],
  available: readonly boolean[],
): readonly number[] => {
  const n = available.length
  let count = 0
  let sum = 0
  for (let i = 0; i < n; i += 1) {
    const v = scores[i]
    if (available[i] === true && v !== undefined && Number.isFinite(v)) {
      sum += v
      count += 1
    }
  }
  if (count === 0) return Array<number>(n).fill(0)
  const mean = sum / count
  let sq = 0
  const centered = Array<number>(n).fill(0)
  for (let i = 0; i < n; i += 1) {
    const v = scores[i]
    if (available[i] === true && v !== undefined && Number.isFinite(v)) {
      const c = v - mean
      centered[i] = c
      sq += c * c
    }
  }
  const scale = Math.max(Math.sqrt(sq / count), NORM_EPS)
  for (let i = 0; i < n; i += 1) {
    centered[i] = (centered[i] ?? 0) / scale
  }
  return centered
}

/** Build an orthonormal basis spanning active GICS sector indicators and causal SPY beta. */
export const buildNeutralBasis = (
  available: readonly boolean[],
  spyBeta: readonly number[],
  sectorColumns: readonly (readonly number[])[] = equityKTrancheSectorColumns,
): readonly (readonly number[])[] => {
  const n = available.length
  const basis: number[][] = []

  // Disjoint GICS sector indicators are mutually orthogonal; normalize each active sector vector.
  for (const members of sectorColumns) {
    let activeCount = 0
    for (const idx of members) {
      if (available[idx] === true) activeCount += 1
    }
    if (activeCount === 0) continue
    const vec = Array<number>(n).fill(0)
    const invNorm = 1 / Math.sqrt(activeCount)
    for (const idx of members) {
      if (available[idx] === true) vec[idx] = invNorm
    }
    basis.push(vec)
  }

  // Orthogonalize causal SPY beta against the sector span (double Gram-Schmidt for float64 accuracy).
  const betaVec = Array<number>(n).fill(0)
  for (let i = 0; i < n; i += 1) {
    const b = spyBeta[i]
    if (available[i] === true && b !== undefined && Number.isFinite(b)) betaVec[i] = b
  }
  for (let pass = 0; pass < 2; pass += 1) {
    for (const u of basis) {
      let dot = 0
      for (let i = 0; i < n; i += 1) dot += (betaVec[i] ?? 0) * (u[i] ?? 0)
      for (let i = 0; i < n; i += 1) betaVec[i] = (betaVec[i] ?? 0) - dot * (u[i] ?? 0)
    }
  }
  let betaNormSq = 0
  for (let i = 0; i < n; i += 1) {
    const v = betaVec[i] ?? 0
    betaNormSq += v * v
  }
  const betaNorm = Math.sqrt(betaNormSq)
  if (betaNorm > NORM_EPS) {
    for (let i = 0; i < n; i += 1) betaVec[i] = (betaVec[i] ?? 0) / betaNorm
    basis.push(betaVec)
  }

  return basis
}

/**
 * Per-stock causal paired OLS beta against aligned Macro V3 net returns through each close.
 * Mirrors `bayn_research.models.alpha58_macro_orthogonal.trailing_macro_beta` in float64.
 */
export const computeTrailingMacroBeta = (
  stockReturns: readonly (readonly number[])[],
  macroReturns: readonly number[],
  available: readonly boolean[],
  options?: {
    readonly lookbackSessions?: number
    readonly minPaired?: number
    readonly varEpsilon?: number
  },
): readonly number[] => {
  const lookback = options?.lookbackSessions ?? 126
  const minPaired = options?.minPaired ?? 63
  const varEpsilon = options?.varEpsilon ?? 1e-12
  const n = available.length
  const out = Array<number>(n).fill(0)
  const totalSessions = Math.min(stockReturns.length, macroReturns.length)
  if (totalSessions < lookback) return out
  const start = totalSessions - lookback

  for (let i = 0; i < n; i += 1) {
    if (available[i] !== true) continue
    let count = 0
    let sumR = 0
    let sumM = 0
    for (let t = start; t < totalSessions; t += 1) {
      const r = stockReturns[t]?.[i]
      const m = macroReturns[t]
      if (r !== undefined && m !== undefined && Number.isFinite(r) && Number.isFinite(m)) {
        sumR += r
        sumM += m
        count += 1
      }
    }
    if (count < minPaired) continue
    const meanR = sumR / count
    const meanM = sumM / count
    let varM = 0
    let cov = 0
    for (let t = start; t < totalSessions; t += 1) {
      const r = stockReturns[t]?.[i]
      const m = macroReturns[t]
      if (r !== undefined && m !== undefined && Number.isFinite(r) && Number.isFinite(m)) {
        const dr = r - meanR
        const dm = m - meanM
        varM += dm * dm
        cov += dr * dm
      }
    }
    varM /= count
    cov /= count
    if (varM > varEpsilon) {
      out[i] = cov / (varM + varEpsilon)
    }
  }
  return out
}

/**
 * Build an orthonormal factor basis spanning `[1_active, spyBeta, macroBeta]` via double Gram-Schmidt.
 * Matches `bayn_research.models.alpha58_macro_orthogonal.factor_basis` in float64.
 */
export const buildMacroOrthogonalBasis = (
  available: readonly boolean[],
  spyBeta: readonly number[],
  macroBeta: readonly number[],
  minNorm = NORM_EPS,
): readonly (readonly number[])[] => {
  const n = available.length
  const inputs: readonly (readonly number[])[] = [available.map((ok) => (ok ? 1 : 0)), spyBeta, macroBeta]
  const basis: number[][] = []
  for (const values of inputs) {
    const row = Array<number>(n).fill(0)
    for (let i = 0; i < n; i += 1) {
      const v = values[i]
      if (available[i] === true && v !== undefined && Number.isFinite(v)) row[i] = v
    }
    for (let pass = 0; pass < 2; pass += 1) {
      for (const prior of basis) {
        let dot = 0
        for (let i = 0; i < n; i += 1) dot += (row[i] ?? 0) * (prior[i] ?? 0)
        for (let i = 0; i < n; i += 1) row[i] = (row[i] ?? 0) - dot * (prior[i] ?? 0)
      }
    }
    let normSq = 0
    for (let i = 0; i < n; i += 1) {
      const v = row[i] ?? 0
      normSq += v * v
    }
    const norm = Math.sqrt(normSq)
    if (norm >= minNorm) {
      for (let i = 0; i < n; i += 1) row[i] = (row[i] ?? 0) / norm
      basis.push(row)
    }
  }
  return basis
}

export const projectNullspace = (
  raw: readonly number[],
  basis: readonly (readonly number[])[],
  available: readonly boolean[],
): readonly number[] => {
  const n = available.length
  const w = Array<number>(n).fill(0)
  for (let i = 0; i < n; i += 1) {
    const v = raw[i]
    if (available[i] === true && v !== undefined && Number.isFinite(v)) w[i] = v
  }
  for (const u of basis) {
    let dot = 0
    for (let i = 0; i < n; i += 1) dot += (w[i] ?? 0) * (u[i] ?? 0)
    for (let i = 0; i < n; i += 1) w[i] = (w[i] ?? 0) - dot * (u[i] ?? 0)
  }
  for (let i = 0; i < n; i += 1) {
    if (available[i] !== true) w[i] = 0
  }
  return w
}

const unitGross = (w: readonly number[]): readonly number[] => {
  let gross = 0
  for (const v of w) gross += Math.abs(v)
  if (gross <= NORM_EPS) return Array<number>(w.length).fill(0)
  return w.map((v) => v / gross)
}

export const diagonalRiskShare = (
  weights: readonly number[],
  diagonalVol: readonly number[],
  available?: readonly boolean[],
): number => {
  let maxVar = 0
  let totalVar = 0
  for (let i = 0; i < weights.length; i += 1) {
    if (available !== undefined && available[i] !== true) continue
    const weight = weights[i] ?? 0
    if (weight === 0) continue
    const vol = diagonalVol[i]
    if (!Number.isFinite(weight) || vol === undefined || !Number.isFinite(vol) || vol <= 0) {
      return Number.POSITIVE_INFINITY
    }
    const term = weight * vol
    const v = term * term
    totalVar += v
    if (v > maxVar) maxVar = v
  }
  if (!Number.isFinite(totalVar) || !Number.isFinite(maxVar)) return Number.POSITIVE_INFINITY
  return totalVar > 1e-20 ? maxVar / totalVar : 0
}

export const forecastAnnualizedVol = (
  weights: readonly number[],
  returnHistory: readonly (readonly number[])[],
  annualSessions: number,
): number => {
  const days = returnHistory.length
  if (days === 0) return 0
  let mean = 0
  const series = Array<number>(days).fill(0)
  for (let d = 0; d < days; d += 1) {
    const row = returnHistory[d]
    if (row === undefined) continue
    let r = 0
    for (let i = 0; i < weights.length; i += 1) {
      r += (weights[i] ?? 0) * (row[i] ?? 0)
    }
    series[d] = r
    mean += r
  }
  mean /= days
  let variance = 0
  for (let d = 0; d < days; d += 1) {
    const diff = (series[d] ?? 0) - mean
    variance += diff * diff
  }
  return Math.sqrt(variance / days) * Math.sqrt(annualSessions)
}

/** Exact Euclidean projection onto the diagonal-variance concentration cone in risk units. */
export const projectDiagonalConcentration = (
  values: readonly number[],
  available: readonly boolean[],
  limit: number,
): readonly number[] => {
  const n = values.length
  let eligibleCount = 0
  for (let i = 0; i < n; i += 1) {
    if (available[i] === true) eligibleCount += 1
  }
  if (eligibleCount < Math.ceil(1 / limit)) return Array<number>(n).fill(0)

  const cap = Math.sqrt(limit)
  const choices = Math.min(Math.floor(1 / limit) + 1, n)
  const indices = Array.from({ length: n }, (_, i) => i)
  indices.sort((a, b) => {
    const ma = available[a] === true ? Math.abs(values[a] ?? 0) : -1
    const mb = available[b] === true ? Math.abs(values[b] ?? 0) : -1
    return mb !== ma ? mb - ma : a - b
  })

  const ordered = indices.map((idx) => (available[idx] === true ? Math.abs(values[idx] ?? 0) : 0))
  const tailSq = Array<number>(n).fill(0)
  let running = 0
  for (let k = n - 1; k >= 0; k -= 1) {
    const v = ordered[k] ?? 0
    running += v * v
    tailSq[k] = running
  }

  let amount = choices - 1
  for (let k = 0; k < choices; k += 1) {
    const remaining = Math.sqrt(Math.max(0, 1 - limit * k))
    const tail = Math.sqrt(tailSq[k] ?? 0)
    if ((ordered[k] ?? 0) * remaining <= cap * tail) {
      amount = k
      break
    }
  }

  const scale = Math.sqrt(Math.max(0, 1 - limit * amount))
  const tailLen = Math.sqrt(tailSq[amount] ?? 0)
  const denom = Math.max(eligibleCount - amount, 1)
  const uniform = scale / Math.sqrt(denom)

  const direction = Array<number>(n).fill(0)
  let dot = 0
  for (let k = 0; k < n; k += 1) {
    const idx = indices[k] ?? 0
    if (available[idx] !== true) continue
    const d = k < amount ? cap : tailLen > 0 ? ((ordered[k] ?? 0) * scale) / tailLen : uniform
    direction[k] = d
    dot += (ordered[k] ?? 0) * d
  }

  const signed = Array<number>(n).fill(0)
  for (let k = 0; k < n; k += 1) {
    const idx = indices[k] ?? 0
    const v = values[idx] ?? 0
    signed[idx] = (direction[k] ?? 0) * dot * (v < 0 ? -1 : 1)
  }
  return signed
}

export const blendConvictionScores = (
  residualSeeds: readonly (readonly number[])[],
  tugSeeds: readonly (readonly number[])[],
  xbrlQuality: readonly number[],
  available: readonly boolean[],
  policy: EquityKTranchePolicy,
): readonly number[] => {
  const n = available.length
  const poolSeeds = (seedRows: readonly (readonly number[])[]) => {
    const mean = Array<number>(n).fill(0)
    if (seedRows.length === 0) return mean
    for (const row of seedRows) {
      const z = standardizeCrossSection(row, available)
      for (let i = 0; i < n; i += 1) mean[i] = (mean[i] ?? 0) + (z[i] ?? 0) / seedRows.length
    }
    return standardizeCrossSection(mean, available)
  }

  const res = poolSeeds(residualSeeds)
  const tug = poolSeeds(tugSeeds)
  const xbrl = standardizeCrossSection(xbrlQuality, available)
  const { mix, convictionPower, concentrationCutoff } = policy.parameters
  const combined = Array<number>(n).fill(0)
  for (let i = 0; i < n; i += 1) {
    combined[i] = mix.residual * (res[i] ?? 0) + mix.tug * (tug[i] ?? 0) + mix.xbrl * (xbrl[i] ?? 0)
  }
  const standardized = standardizeCrossSection(combined, available)
  return standardized.map((z, i) => {
    if (available[i] !== true) return 0
    const mag = Math.max(Math.abs(z) - concentrationCutoff, 0)
    if (mag === 0) return 0
    return (z < 0 ? -1 : 1) * Math.pow(mag, convictionPower)
  })
}

export const sizeNeutralBook = (
  raw: readonly number[],
  risk: EquityKTrancheRiskSnapshot,
  basis: readonly (readonly number[])[],
  policy: EquityKTranchePolicy,
): Result.Result<readonly number[], EquityKTrancheError> => {
  const { grossLimit, volTarget, maxDiagonalShare, repairLimit, repairSteps, annualSessions } = policy.parameters
  let w = unitGross(projectNullspace(raw, basis, risk.available))
  const hadSignal = w.some((v) => v !== 0)

  for (let step = 0; step < repairSteps; step += 1) {
    if (diagonalRiskShare(w, risk.diagonalVol, risk.available) <= maxDiagonalShare) break
    const riskUnits = w.map((v, i) => (risk.available[i] === true && v !== 0 ? v * (risk.diagonalVol[i] ?? 0) : 0))
    const cone = projectDiagonalConcentration(riskUnits, risk.available, repairLimit)
    const back = cone.map((v, i) => {
      const dv = risk.diagonalVol[i] ?? 0
      return risk.available[i] === true && dv > 0 ? v / dv : 0
    })
    w = unitGross(projectNullspace(back, basis, risk.available))
  }

  const finalShare = diagonalRiskShare(w, risk.diagonalVol, risk.available)
  const collapsed = hadSignal && w.every((v) => v === 0)
  if (!Number.isFinite(finalShare) || finalShare > maxDiagonalShare + AUDIT_TOL || collapsed) {
    return equityKTrancheFailure(
      `Diagonal concentration repair failed to converge (share=${finalShare.toFixed(6)}, collapsed=${String(collapsed)})`,
    )
  }

  const vol = forecastAnnualizedVol(w, risk.returnHistory, annualSessions)
  if (!Number.isFinite(vol)) {
    return equityKTrancheFailure('Forecast volatility estimate is non-finite')
  }
  const scale = Math.min(grossLimit, volTarget / Math.max(vol, NORM_EPS))
  return Result.succeed(w.map((v) => v * scale))
}

const computeMaxSectorNet = (
  weights: readonly number[],
  sectorColumns: readonly (readonly number[])[] = equityKTrancheSectorColumns,
): number => {
  let maxNet = 0
  for (const members of sectorColumns) {
    let sum = 0
    for (const idx of members) sum += weights[idx] ?? 0
    const absSum = Math.abs(sum)
    if (absSum > maxNet) maxNet = absSum
  }
  return maxNet
}

/**
 * Size an ALPHA-58 macro-orthogonal, sector-capped book matching `MacroOrthogonalRisk.size` in float64.
 */
export const sizeMacroOrthogonalBook = (
  raw: readonly number[],
  risk: EquityKTrancheRiskSnapshot,
  basis: readonly (readonly number[])[],
  policy: Extract<EquityKTranchePolicy, { profile: EquityKTrancheProfile.ResTugXbrlMacroOrthogonalK4 }>,
  sectorColumns: readonly (readonly number[])[] = equityKTrancheSectorColumns,
): Result.Result<readonly number[], EquityKTrancheError> => {
  const {
    grossLimit,
    volTarget,
    maxDiagonalShare,
    repairLimit,
    repairSteps,
    annualSessions,
    feasibilitySteps,
    innerSectorNet,
  } = policy.parameters
  const n = risk.available.length
  const sectorCounts = sectorColumns.map((members) => {
    let count = 0
    for (const idx of members) {
      if (risk.available[idx] === true) count += 1
    }
    return Math.max(count, 1)
  })

  let w = unitGross(projectNullspace(raw, basis, risk.available))
  const hadSignal = w.some((v) => v !== 0)
  let coneSteps = 0

  for (let step = 0; step < feasibilitySteps; step += 1) {
    let gross = 0
    for (const v of w) gross += Math.abs(v)
    const over = diagonalRiskShare(w, risk.diagonalVol, risk.available) > maxDiagonalShare && coneSteps < repairSteps
    let sectorOver = false
    const nets = sectorColumns.map((members) => {
      let sum = 0
      for (const idx of members) sum += w[idx] ?? 0
      if (Math.abs(sum) > (innerSectorNet + 1e-12) * gross) sectorOver = true
      return sum
    })
    if (!over && !sectorOver) break

    let current = w
    if (over) {
      const riskUnits = current.map((v, i) =>
        risk.available[i] === true && v !== 0 ? v * (risk.diagonalVol[i] ?? 0) : 0,
      )
      const cone = projectDiagonalConcentration(riskUnits, risk.available, repairLimit)
      current = cone.map((v, i) => {
        const dv = risk.diagonalVol[i] ?? 0
        return risk.available[i] === true && dv > 0 ? v / dv : 0
      })
      coneSteps += 1
      gross = 0
      for (const v of current) gross += Math.abs(v)
      for (let s = 0; s < sectorColumns.length; s += 1) {
        let sum = 0
        for (const idx of sectorColumns[s] ?? []) sum += current[idx] ?? 0
        nets[s] = sum
      }
    }

    const cap = innerSectorNet * gross
    const adjusted = [...current]
    for (let s = 0; s < sectorColumns.length; s += 1) {
      const net = nets[s] ?? 0
      const clamped = Math.max(-cap, Math.min(cap, net))
      const excess = net - clamped
      if (excess === 0) continue
      const delta = excess / (sectorCounts[s] ?? 1)
      for (const idx of sectorColumns[s] ?? []) {
        adjusted[idx] = (adjusted[idx] ?? 0) - delta
      }
    }
    w = projectNullspace(adjusted, basis, risk.available)
  }

  w = projectNullspace(w, basis, risk.available)
  let gross = 0
  for (let i = 0; i < n; i += 1) gross += Math.abs(w[i] ?? 0)
  const vol = forecastAnnualizedVol(w, risk.returnHistory, annualSessions)
  if (!Number.isFinite(gross) || !Number.isFinite(vol)) {
    return equityKTrancheFailure('ALPHA-58 sizing produced non-finite gross or forecast volatility')
  }
  const collapsed = hadSignal && gross <= NORM_EPS
  if (collapsed) {
    return equityKTrancheFailure('ALPHA-58 alternating feasibility repair collapsed the portfolio to zero')
  }
  if (gross <= NORM_EPS) {
    return Result.succeed(Array<number>(n).fill(0))
  }
  // Match Python `GROSS_LIMIT - 4 * torch.finfo(float64).eps` roundoff headroom below unit gross.
  const ceiling = grossLimit - 4 * Number.EPSILON
  const scale = Math.min(ceiling / Math.max(gross, NORM_EPS), volTarget / Math.max(vol, NORM_EPS))
  const scaled = w.map((v) => v * scale)
  // Audit every sized tranche before returning or blending into K4 so non-convergent repair fails closed.
  const audited = auditNeutralBook(scaled, risk, basis, policy, 1)
  if (Result.isFailure(audited)) return Result.fail(audited.failure)
  return Result.succeed(scaled)
}

const auditNeutralBook = (
  weights: readonly number[],
  risk: EquityKTrancheRiskSnapshot,
  basis: readonly (readonly number[])[],
  policy: EquityKTranchePolicy,
  trancheCount: number,
): Result.Result<EquityKTrancheAudit, EquityKTrancheError> => {
  const { grossLimit, volTarget, maxDiagonalShare, annualSessions } = policy.parameters
  let gross = 0
  let dollarSum = 0
  let spyBetaExposure = 0
  let macroBetaExposure = 0
  let activeNames = 0
  for (let i = 0; i < weights.length; i += 1) {
    const v = weights[i] ?? 0
    if (!Number.isFinite(v)) return equityKTrancheFailure('Non-finite portfolio weight produced')
    if (risk.available[i] !== true && v !== 0) {
      return equityKTrancheFailure(`Unavailable asset index ${String(i)} received non-zero target weight`)
    }
    gross += Math.abs(v)
    dollarSum += v
    if (risk.available[i] === true) {
      spyBetaExposure += v * (risk.spyBeta[i] ?? 0)
      if (risk.macroBeta !== undefined) {
        macroBetaExposure += v * (risk.macroBeta[i] ?? 0)
      }
    }
    if (Math.abs(v) > 1e-12) activeNames += 1
  }
  let sectorBetaResidual = 0
  for (const u of basis) {
    let dot = 0
    for (let i = 0; i < weights.length; i += 1) dot += (weights[i] ?? 0) * (u[i] ?? 0)
    sectorBetaResidual = Math.max(sectorBetaResidual, Math.abs(dot))
  }
  const forecastVol = forecastAnnualizedVol(weights, risk.returnHistory, annualSessions)
  const maxShare = diagonalRiskShare(weights, risk.diagonalVol, risk.available)
  const dollarResidual = Math.abs(dollarSum)
  const spyBetaResidual = Math.abs(spyBetaExposure)
  const macroBetaResidual = Math.abs(macroBetaExposure)
  const maxSectorNet = computeMaxSectorNet(weights)

  if (policy.profile === EquityKTrancheProfile.ResTugXbrlMacroOrthogonalK4) {
    const { neutralityTol, maxSectorNet: sectorLimit } = policy.parameters
    if (
      !Number.isFinite(gross) ||
      !Number.isFinite(forecastVol) ||
      !Number.isFinite(maxShare) ||
      !Number.isFinite(dollarResidual) ||
      !Number.isFinite(spyBetaResidual) ||
      !Number.isFinite(macroBetaResidual) ||
      !Number.isFinite(maxSectorNet) ||
      gross > grossLimit + NORM_EPS ||
      forecastVol > volTarget + NORM_EPS ||
      maxShare > maxDiagonalShare ||
      dollarResidual > neutralityTol ||
      spyBetaResidual > neutralityTol ||
      macroBetaResidual > neutralityTol ||
      maxSectorNet > sectorLimit
    ) {
      return equityKTrancheFailure(
        `ALPHA-58 book violated neutral/risk bounds (gross=${gross}, vol=${forecastVol}, share=${maxShare}, dollar=${dollarResidual}, spyBeta=${spyBetaResidual}, macroBeta=${macroBetaResidual}, sectorNet=${maxSectorNet})`,
      )
    }
  } else if (
    !Number.isFinite(gross) ||
    !Number.isFinite(forecastVol) ||
    !Number.isFinite(maxShare) ||
    !Number.isFinite(dollarResidual) ||
    !Number.isFinite(sectorBetaResidual) ||
    gross > grossLimit + AUDIT_TOL ||
    forecastVol > volTarget + AUDIT_TOL ||
    maxShare > maxDiagonalShare + AUDIT_TOL ||
    dollarResidual > AUDIT_TOL ||
    sectorBetaResidual > AUDIT_TOL
  ) {
    return equityKTrancheFailure(
      `ALPHA-50 book violated neutral/risk bounds (gross=${gross}, vol=${forecastVol}, share=${maxShare}, dollar=${dollarResidual}, basis=${sectorBetaResidual})`,
    )
  }

  return Result.succeed(
    Object.freeze({
      gross,
      forecastVol,
      maxDiagonalShare: maxShare,
      dollarResidual,
      sectorBetaResidual,
      maxSectorNet,
      spyBetaResidual,
      macroBetaResidual,
      activeNames,
      trancheCount,
    }),
  )
}

const validateMarketContext = (
  market: EquityKTrancheMarketContext,
  policy: EquityKTranchePolicy,
): Result.Result<void, EquityKTrancheError> => {
  const n = policy.universe.length
  if (market.symbols.length !== n) {
    return equityKTrancheFailure(
      `Expected ${String(n)} registered SP100 equities, got ${String(market.symbols.length)}`,
    )
  }
  for (let i = 0; i < n; i += 1) {
    if (market.symbols[i] !== policy.universe[i]) {
      return equityKTrancheFailure(
        `Universe mismatch at index ${String(i)}: expected ${policy.universe[i] ?? 'unknown'}, got ${market.symbols[i] ?? 'missing'}`,
      )
    }
  }
  if (
    market.risk.available.length !== n ||
    market.risk.spyBeta.length !== n ||
    market.risk.diagonalVol.length !== n ||
    market.xbrlQualityScores.length !== n
  ) {
    return equityKTrancheFailure('Risk snapshot or XBRL vector dimension does not match 138-stock universe')
  }
  const requiresMacroBeta = policy.profile === EquityKTrancheProfile.ResTugXbrlMacroOrthogonalK4
  if (requiresMacroBeta && (market.risk.macroBeta === undefined || market.risk.macroBeta.length !== n)) {
    return equityKTrancheFailure('ALPHA-58 macro-orthogonal policy requires a 138-stock causal macroBeta vector')
  }
  if (
    market.residualSeedScores.length !== policy.parameters.seedsPerExpert ||
    market.tugSeedScores.length !== policy.parameters.seedsPerExpert
  ) {
    return equityKTrancheFailure(`Expected ${String(policy.parameters.seedsPerExpert)} fixed seeds per neural expert`)
  }
  for (const row of [...market.residualSeedScores, ...market.tugSeedScores]) {
    if (row.length !== n) return equityKTrancheFailure('Expert seed score vector dimension mismatch')
  }
  if (market.risk.returnHistory.length < 20) {
    return equityKTrancheFailure('Forecast volatility history requires at least 20 trailing sessions')
  }
  for (const row of market.risk.returnHistory) {
    if (row.length !== n || row.some((v) => !Number.isFinite(v))) {
      return equityKTrancheFailure('Return history contains non-finite values or mismatched columns')
    }
  }
  for (let i = 0; i < n; i += 1) {
    if (market.risk.available[i] === true) {
      const dv = market.risk.diagonalVol[i]
      const beta = market.risk.spyBeta[i]
      if (dv === undefined || !Number.isFinite(dv) || dv <= 0 || beta === undefined || !Number.isFinite(beta)) {
        return equityKTrancheFailure(`Available asset ${policy.universe[i] ?? String(i)} has invalid risk estimate`)
      }
      if (requiresMacroBeta) {
        const macroBeta = market.risk.macroBeta?.[i]
        if (macroBeta === undefined || !Number.isFinite(macroBeta)) {
          return equityKTrancheFailure(
            `Available asset ${policy.universe[i] ?? String(i)} has invalid causal Macro V3 beta`,
          )
        }
      }
    }
  }
  for (const tranche of market.priorSamePhaseTranches) {
    if (tranche.length !== n || tranche.some((v) => !Number.isFinite(v))) {
      return equityKTrancheFailure('Prior same-phase tranche contains non-finite values or mismatched length')
    }
  }
  return Result.succeed(undefined)
}

export const decideEquityKTranche = (
  policy: EquityKTranchePolicy,
  context: VerifiedStrategyContext<EquityKTrancheMarketContext>,
): Result.Result<EquityKTrancheTarget, EquityKTrancheError> => {
  const { market } = context
  const valid = validateMarketContext(market, policy)
  if (Result.isFailure(valid)) return Result.fail(valid.failure)

  const basis =
    policy.profile === EquityKTrancheProfile.ResTugXbrlMacroOrthogonalK4
      ? buildMacroOrthogonalBasis(
          market.risk.available,
          market.risk.spyBeta,
          market.risk.macroBeta ?? [],
          policy.parameters.basisMinNorm,
        )
      : buildNeutralBasis(market.risk.available, market.risk.spyBeta)

  const rawConviction = blendConvictionScores(
    market.residualSeedScores,
    market.tugSeedScores,
    market.xbrlQualityScores,
    market.risk.available,
    policy,
  )
  const size = (scores: readonly number[]) =>
    policy.profile === EquityKTrancheProfile.ResTugXbrlMacroOrthogonalK4
      ? sizeMacroOrthogonalBook(scores, market.risk, basis, policy)
      : sizeNeutralBook(scores, market.risk, basis, policy)

  const freshTranche = size(rawConviction)
  if (Result.isFailure(freshTranche)) return Result.fail(freshTranche.failure)

  const maxPrior = Math.max(0, policy.parameters.trancheDepth - 1)
  const keptPrior = market.priorSamePhaseTranches.slice(-maxPrior)
  const trancheCount = keptPrior.length + 1
  const n = equityKTrancheUniverse.length
  const blended = Array<number>(n).fill(0)
  for (const prior of keptPrior) {
    for (let i = 0; i < n; i += 1) blended[i] = (blended[i] ?? 0) + (prior[i] ?? 0) / trancheCount
  }
  for (let i = 0; i < n; i += 1) {
    blended[i] = (blended[i] ?? 0) + (freshTranche.success[i] ?? 0) / trancheCount
  }

  const finalWeights = trancheCount === 1 ? Result.succeed(freshTranche.success) : size(blended)
  if (Result.isFailure(finalWeights)) return Result.fail(finalWeights.failure)

  const audit = auditNeutralBook(finalWeights.success, market.risk, basis, policy, trancheCount)
  if (Result.isFailure(audit)) return Result.fail(audit.failure)

  const targetWeights: Record<string, number> = {}
  for (let i = 0; i < n; i += 1) {
    const symbol = policy.universe[i]
    const weight = finalWeights.success[i] ?? 0
    if (symbol !== undefined && weight !== 0) targetWeights[symbol] = weight
  }

  return Result.succeed(
    Object.freeze({
      policyHash: policy.hash,
      sessionDate: market.sessionDate,
      authority: policy.parameters.authority,
      currentTranche: Object.freeze([...freshTranche.success]),
      weights: Object.freeze([...finalWeights.success]),
      targetWeights: Object.freeze(targetWeights),
      audit: audit.success,
    }),
  )
}

export const makeEquityKTrancheStrategy = (
  policy: EquityKTranchePolicy,
): StrategyDefinition<EquityKTrancheMarketContext, EquityKTrancheError, EquityKTrancheTarget, EquityKTranchePolicy> =>
  Object.freeze({
    name: `equity-ktranche:${policy.parameters.experimentId}:${policy.profile}`,
    holdingPeriod: 'MULTI_SESSION',
    parameters: policy,
    decide: (context: VerifiedStrategyContext<EquityKTrancheMarketContext>) => decideEquityKTranche(policy, context),
  })
