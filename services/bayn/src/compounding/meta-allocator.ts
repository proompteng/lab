import { Data, Result, Schema } from 'effect'

import { PositiveMicrosSchema, StrictNonEmptyStringSchema, SymbolSchema, UnsignedMicrosSchema } from '../schemas'
import { floorDiv } from '../system-assessment/sequential-confidence'
import { COMPOUNDING_SCALE, cppiCostReservedLeverageMicros, type CompoundingPolicy } from './kernel'

export class MetaAllocatorError extends Data.TaggedError('MetaAllocatorError')<{
  readonly message: string
}> {}

export const MetaSleeveInputSchema = Schema.Struct({
  sleeveId: StrictNonEmptyStringSchema,
  scoreMicros: UnsignedMicrosSchema,
  promoted: Schema.Boolean,
  decayed: Schema.Boolean,
  killed: Schema.Boolean,
  maxWeightMicros: UnsignedMicrosSchema,
  ownedSymbols: Schema.optional(Schema.Array(SymbolSchema)),
})
export type MetaSleeveInput = typeof MetaSleeveInputSchema.Type

export const MetaAllocationRequestSchema = Schema.Struct({
  globalKill: Schema.Boolean,
  totalCapMicros: UnsignedMicrosSchema,
  /** Portfolio-wide cap across ALL unpromoted experiment sleeves combined (`Bayn.experiment_allocation_respects_aggregate_budget`). */
  aggregateExperimentCapMicros: UnsignedMicrosSchema,
  shadowMicroCapMicros: UnsignedMicrosSchema,
  sleeves: Schema.Array(MetaSleeveInputSchema),
})
export type MetaAllocationRequest = typeof MetaAllocationRequestSchema.Type

export interface MetaSleeveAllocation {
  readonly sleeveId: string
  readonly weightMicros: string
  readonly effectiveCapMicros: string
  readonly promoted: boolean
  readonly decayed: boolean
  readonly killed: boolean
  readonly ownedSymbols: readonly string[]
}

export interface MetaAllocationPlan {
  readonly totalCapMicros: string
  readonly experimentAllocatedMicros: string
  readonly promotedAllocatedMicros: string
  readonly allocatedMicros: string
  readonly residualCarryMicros: string
  readonly globalKill: boolean
  readonly allocations: readonly MetaSleeveAllocation[]
}

const minBigInt = (left: bigint, right: bigint): bigint => (left < right ? left : right)
const maxBigInt = (left: bigint, right: bigint): bigint => (left > right ? left : right)

interface WaterfillItem {
  readonly cap: bigint
  readonly score: bigint
}

/**
 * Exact iterative active-set water-filling matching `Bayn.waterfill` bit-for-bit.
 * Eliminates capital stranding when high-scoring sleeves hit their per-sleeve caps.
 */
export const waterfillWeights = (budget: bigint, items: readonly WaterfillItem[]): bigint[] => {
  const n = items.length
  const weights: bigint[] = Array.from({ length: n }, () => 0n)
  if (budget <= 0n || n === 0) return weights

  let remainingBudget = budget
  let active: WaterfillItem[] = items.map((item) => ({
    cap: item.cap > 0n ? item.cap : 0n,
    score: item.score > 0n ? item.score : 0n,
  }))

  for (let round = 0; round <= n; round += 1) {
    let totalScore = 0n
    for (const item of active) {
      if (item.cap > 0n) totalScore += item.score
    }
    if (remainingBudget <= 0n || totalScore <= 0n) break

    let anySaturated = false
    let pinnedTotal = 0n
    const nextActive: WaterfillItem[] = []
    for (let i = 0; i < n; i += 1) {
      const item = active[i]
      if (item === undefined) {
        nextActive.push({ cap: 0n, score: 0n })
        continue
      }
      const saturates = item.cap > 0n && item.score > 0n && item.cap * totalScore <= remainingBudget * item.score
      if (saturates) {
        anySaturated = true
        weights[i] = (weights[i] ?? 0n) + item.cap
        pinnedTotal += item.cap
        nextActive.push({ cap: 0n, score: 0n })
      } else {
        nextActive.push(item)
      }
    }

    if (anySaturated) {
      remainingBudget = remainingBudget > pinnedTotal ? remainingBudget - pinnedTotal : 0n
      active = nextActive
    } else {
      for (let i = 0; i < n; i += 1) {
        const item = active[i]
        if (item !== undefined && item.cap > 0n && item.score > 0n) {
          const share = minBigInt(item.cap, (remainingBudget * item.score) / totalScore)
          weights[i] = (weights[i] ?? 0n) + share
        }
      }
      break
    }
  }

  return weights
}

/**
 * Matches `Bayn.updateSleeveScoreLogGradient` bit-for-bit:
 * uses the exact first-order log-growth gradient `(r_i - r_P) / (1 + r_P)` conservatively floored.
 */
export const updateSleeveScoreLogGradientMicros = (
  scale: bigint,
  floorScoreMicros: bigint,
  scoreMicros: bigint,
  learningRateMicros: bigint,
  sleeveReturnMicros: bigint,
  portfolioReturnMicros: bigint,
): bigint => {
  const safeFloor = floorScoreMicros > 0n ? floorScoreMicros : 0n
  const grossDenom = scale + portfolioReturnMicros
  if (scale <= 0n || scoreMicros < 0n || learningRateMicros < 0n || grossDenom <= 0n) return safeFloor
  const relGrad = floorDiv((sleeveReturnMicros - portfolioReturnMicros) * scale, grossDenom)
  const denom = scale * scale
  const numer = denom + learningRateMicros * relGrad
  if (numer <= 0n) return safeFloor
  return maxBigInt(safeFloor, (scoreMicros * numer) / denom)
}

/**
 * Exact Lean-conformant two-tier water-filling meta-allocator across strategy sleeves:
 * 1. Allocates unpromoted experiment sleeves via water-filling inside `min(totalCap, aggregateExperimentCapMicros)`
 *    so spawning many candidates NEVER multiplies aggregate experiment risk.
 * 2. Allocates promoted sleeves via water-filling inside remaining `totalCap - sum(experimentWeights)`,
 *    eliminating capital stranding when individual sleeves hit `maxWeightMicros`.
 * 3. Enforces kill/decay dominance and fails closed on overlapping active symbol writers.
 *
 * Advisory portfolio sizing only: never grants broker or live capital authority.
 */
export const allocateMetaPortfolio = (
  request: MetaAllocationRequest,
): Result.Result<MetaAllocationPlan, MetaAllocatorError> => {
  const totalCap = BigInt(request.totalCapMicros)
  const aggregateExperimentCap = BigInt(request.aggregateExperimentCapMicros)
  const shadowCap = BigInt(request.shadowMicroCapMicros)
  if (totalCap < 0n || aggregateExperimentCap < 0n || shadowCap < 0n) {
    return Result.fail(new MetaAllocatorError({ message: 'Capital caps must be non-negative' }))
  }

  const globalKillActive = request.globalKill
  const seenSleeves = new Set<string>()
  const experimentItems: WaterfillItem[] = []
  const promotedItems: WaterfillItem[] = []

  for (const sleeve of request.sleeves) {
    if (seenSleeves.has(sleeve.sleeveId)) {
      return Result.fail(new MetaAllocatorError({ message: `Duplicate sleeveId: ${sleeve.sleeveId}` }))
    }
    seenSleeves.add(sleeve.sleeveId)
    const score = BigInt(sleeve.scoreMicros)
    const maxWeight = BigInt(sleeve.maxWeightMicros)
    const stopped = globalKillActive || sleeve.killed || sleeve.decayed

    const expCap = stopped || sleeve.promoted ? 0n : minBigInt(maxWeight, shadowCap)
    const promoCap = stopped || !sleeve.promoted ? 0n : maxWeight
    experimentItems.push({ cap: expCap, score })
    promotedItems.push({ cap: promoCap, score })
  }

  const expBudget = globalKillActive ? 0n : minBigInt(totalCap, aggregateExperimentCap)
  const expWeights = waterfillWeights(expBudget, experimentItems)
  let expAllocated = 0n
  for (const w of expWeights) expAllocated += w

  const promoBudget = globalKillActive ? 0n : totalCap - expAllocated
  const promoWeights = waterfillWeights(promoBudget, promotedItems)
  let promoAllocated = 0n
  for (const w of promoWeights) promoAllocated += w

  const activeSymbolOwners = new Map<string, string>()
  const allocations: MetaSleeveAllocation[] = []

  for (let i = 0; i < request.sleeves.length; i += 1) {
    const sleeve = request.sleeves[i]
    if (sleeve === undefined) continue
    const expW = expWeights[i] ?? 0n
    const promoW = promoWeights[i] ?? 0n
    const weight = expW + promoW
    const effectiveCap = (experimentItems[i]?.cap ?? 0n) + (promotedItems[i]?.cap ?? 0n)
    const symbols = sleeve.ownedSymbols ?? []
    if (weight > 0n) {
      for (const symbol of symbols) {
        const existing = activeSymbolOwners.get(symbol)
        if (existing !== undefined && existing !== sleeve.sleeveId) {
          return Result.fail(
            new MetaAllocatorError({
              message: `Overlapping symbol writer detected for ${symbol}: ${existing} and ${sleeve.sleeveId}`,
            }),
          )
        }
        activeSymbolOwners.set(symbol, sleeve.sleeveId)
      }
    }
    allocations.push({
      sleeveId: sleeve.sleeveId,
      weightMicros: weight.toString(),
      effectiveCapMicros: effectiveCap.toString(),
      promoted: sleeve.promoted,
      decayed: sleeve.decayed,
      killed: sleeve.killed,
      ownedSymbols: symbols,
    })
  }

  const allocatedTotal = expAllocated + promoAllocated
  return Result.succeed({
    totalCapMicros: totalCap.toString(),
    experimentAllocatedMicros: expAllocated.toString(),
    promotedAllocatedMicros: promoAllocated.toString(),
    allocatedMicros: allocatedTotal.toString(),
    residualCarryMicros: (totalCap - allocatedTotal).toString(),
    globalKill: request.globalKill,
    allocations,
  })
}

/**
 * Combines the cost-reserved CPPI drawdown-barrier kernel with the two-tier water-filling
 * meta-allocator so gross exposure automatically scales down toward the protected floor.
 */
export const computeDrawdownGuardedMetaPlan = (input: {
  readonly policy: CompoundingPolicy
  readonly wealthMicros: bigint
  readonly peakMicros: bigint
  readonly maxStepCostMicros?: bigint
  readonly globalKill: boolean
  readonly aggregateExperimentCapMicros: bigint
  readonly shadowMicroCapMicros: bigint
  readonly sleeves: readonly MetaSleeveInput[]
}): Result.Result<MetaAllocationPlan, MetaAllocatorError> => {
  const scale = BigInt(input.policy.scale)
  const totalCap = cppiCostReservedLeverageMicros(
    scale,
    input.wealthMicros,
    input.peakMicros,
    BigInt(input.policy.maxDrawdownMicros),
    BigInt(input.policy.maxStepLossMicros),
    input.maxStepCostMicros ?? 0n,
    BigInt(input.policy.maxLeverageMicros),
  )
  return allocateMetaPortfolio({
    globalKill: input.globalKill,
    totalCapMicros: totalCap.toString(),
    aggregateExperimentCapMicros: input.aggregateExperimentCapMicros.toString(),
    shadowMicroCapMicros: input.shadowMicroCapMicros.toString(),
    sleeves: input.sleeves,
  })
}

export const MetaScoreUpdateConfigSchema = Schema.Struct({
  scale: PositiveMicrosSchema,
  floorScoreMicros: PositiveMicrosSchema,
  learningRateMicros: PositiveMicrosSchema,
})
export type MetaScoreUpdateConfig = typeof MetaScoreUpdateConfigSchema.Type

export const defaultMetaScoreUpdateConfig: MetaScoreUpdateConfig = {
  scale: COMPOUNDING_SCALE.toString(),
  floorScoreMicros: '100000',
  learningRateMicros: '500000',
}
