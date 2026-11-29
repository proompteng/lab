import { Data, Result, Schema } from 'effect'

import { PositiveMicrosSchema, SignedMicrosSchema, UnsignedMicrosSchema } from '../schemas'

export const COMPOUNDING_SCALE = 1_000_000n

export class CompoundingKernelError extends Data.TaggedError('CompoundingKernelError')<{
  readonly message: string
}> {}

export const CompoundingPolicySchema = Schema.Struct({
  scale: PositiveMicrosSchema,
  maxDrawdownMicros: PositiveMicrosSchema,
  maxStepLossMicros: PositiveMicrosSchema,
  maxLeverageMicros: PositiveMicrosSchema,
  kellyFractionMicros: PositiveMicrosSchema,
})
export type CompoundingPolicy = typeof CompoundingPolicySchema.Type

export const defaultCompoundingPolicy: CompoundingPolicy = {
  scale: COMPOUNDING_SCALE.toString(),
  maxDrawdownMicros: '150000', // 15% peak-to-trough drawdown barrier
  maxStepLossMicros: '50000', // 5% worst-case single-step adverse move
  maxLeverageMicros: '2000000', // 2.0x hard gross leverage cap
  kellyFractionMicros: '500000', // Half-Kelly (75% max log-growth, 25% variance)
}

export interface CompoundingStepDecision {
  readonly barrierFloorMicros: string
  readonly kellyLeverageMicros: string
  readonly cppiLeverageMicros: string
  readonly effectiveLeverageMicros: string
  readonly nextWealthMicros: string
  readonly nextPeakMicros: string
  readonly survivedBarrier: boolean
}

export const MarginOrthogonalityInputSchema = Schema.Struct({
  scale: PositiveMicrosSchema,
  newMeanMicros: SignedMicrosSchema,
  newVolMicros: PositiveMicrosSchema,
  portfolioMeanMicros: SignedMicrosSchema,
  portfolioVolMicros: PositiveMicrosSchema,
  corrMicros: SignedMicrosSchema,
})
export type MarginOrthogonalityInput = typeof MarginOrthogonalityInputSchema.Type

export const CapacityInputSchema = Schema.Struct({
  scale: PositiveMicrosSchema,
  grossMeanMicros: SignedMicrosSchema,
  impactCoeffMicros: UnsignedMicrosSchema,
  participationMicros: UnsignedMicrosSchema,
})
export type CapacityInput = typeof CapacityInputSchema.Type

/** Exact ceiling equity floor `ceil(peak * (scale - maxDrawdownMicros) / scale)`. Matches `Bayn.drawdownBarrierFloor`. */
export const drawdownBarrierFloor = (scale: bigint, peak: bigint, maxDrawdownMicros: bigint): bigint => {
  if (scale <= 0n || peak <= 0n || maxDrawdownMicros < 0n || scale <= maxDrawdownMicros) return 0n
  return (peak * (scale - maxDrawdownMicros) + scale - 1n) / scale
}

/**
 * Exact multiplicative wealth step `floor(wealth * (scale^2 + leverage * return) / scale^2)`.
 * Matches `Bayn.wealthStep` bit-for-bit.
 */
export const stepMultiplicativeWealth = (
  scale: bigint,
  wealth: bigint,
  leverageMicros: bigint,
  returnMicros: bigint,
): bigint => {
  if (scale <= 0n || wealth <= 0n || leverageMicros < 0n) return 0n
  const denom = scale * scale
  const numer = denom + leverageMicros * returnMicros
  if (numer <= 0n) return 0n
  return (wealth * numer) / denom
}

/** Net multiplicative wealth step after explicit execution/financing costs `costMicros`. Matches `Bayn.wealthStepNet`. */
export const stepMultiplicativeWealthNet = (
  scale: bigint,
  wealth: bigint,
  leverageMicros: bigint,
  costMicros: bigint,
  returnMicros: bigint,
): bigint => {
  const gross = stepMultiplicativeWealth(scale, wealth, leverageMicros, returnMicros)
  if (costMicros <= 0n) return gross
  return gross > costMicros ? gross - costMicros : 0n
}

/**
 * Cushion-scaled CPPI drawdown-barrier leverage cap.
 * Guarantees `stepMultiplicativeWealth(..., returnMicros) >= drawdownBarrierFloor(...)`
 * for every `returnMicros >= -maxStepLossMicros`. Matches `Bayn.cppiLeverageMicros`.
 */
export const cppiLeverageMicros = (
  scale: bigint,
  wealth: bigint,
  peak: bigint,
  maxDrawdownMicros: bigint,
  maxStepLossMicros: bigint,
  maxLeverageMicros: bigint,
): bigint => {
  if (
    scale <= 0n ||
    wealth <= 0n ||
    maxStepLossMicros <= 0n ||
    maxLeverageMicros <= 0n ||
    maxDrawdownMicros < 0n ||
    scale <= maxDrawdownMicros
  ) {
    return 0n
  }
  const floor = drawdownBarrierFloor(scale, peak, maxDrawdownMicros)
  if (wealth <= floor) return 0n
  const cushion = wealth - floor
  const barrierCap = (cushion * scale * scale) / (wealth * maxStepLossMicros)
  return barrierCap < maxLeverageMicros ? barrierCap : maxLeverageMicros
}

/**
 * Cost-reserved CPPI leverage cap (`Bayn.cppiCostReservedLeverageMicros`):
 * reserves `maxStepCostMicros` above `drawdownBarrierFloor` so net post-step equity survives
 * `>= drawdownBarrierFloor` for every `returnMicros >= -maxStepLossMicros` and `costMicros <= maxStepCostMicros`.
 * Note: `maxStepLossMicros` is an explicit conditional risk premise; unrestricted shorts have no universal gap bound.
 */
export const cppiCostReservedLeverageMicros = (
  scale: bigint,
  wealth: bigint,
  peak: bigint,
  maxDrawdownMicros: bigint,
  maxStepLossMicros: bigint,
  maxStepCostMicros: bigint,
  maxLeverageMicros: bigint,
): bigint => {
  if (
    scale <= 0n ||
    wealth <= 0n ||
    maxStepLossMicros <= 0n ||
    maxLeverageMicros <= 0n ||
    maxStepCostMicros < 0n ||
    maxDrawdownMicros < 0n ||
    scale <= maxDrawdownMicros
  ) {
    return 0n
  }
  const floor = drawdownBarrierFloor(scale, peak, maxDrawdownMicros)
  const target = floor + maxStepCostMicros
  if (wealth <= target) return 0n
  const cushion = wealth - target
  const barrierCap = (cushion * scale * scale) / (wealth * maxStepLossMicros)
  return barrierCap < maxLeverageMicros ? barrierCap : maxLeverageMicros
}

/**
 * Exact integer fractional Kelly leverage `min(maxLeverage, floor(mean * scale * fraction / variance))`.
 * Matches `Bayn.fractionalKellyMicros`.
 */
export const fractionalKellyMicros = (
  scale: bigint,
  meanMicros: bigint,
  varianceMicros2: bigint,
  fractionMicros: bigint,
  maxLeverageMicros: bigint,
): bigint => {
  if (scale <= 0n || varianceMicros2 <= 0n || meanMicros <= 0n || fractionMicros <= 0n || maxLeverageMicros <= 0n) {
    return 0n
  }
  const raw = (meanMicros * scale * fractionMicros) / varianceMicros2
  return raw < maxLeverageMicros ? raw : maxLeverageMicros
}

/** Capacity impact drag `floor(impactCoeff * participation / scale)`. Matches `Bayn.capacityImpactDragMicros`. */
export const capacityImpactDragMicros = (
  scale: bigint,
  impactCoeffMicros: bigint,
  participationMicros: bigint,
): bigint => {
  if (scale <= 0n || impactCoeffMicros <= 0n || participationMicros <= 0n) return 0n
  return (impactCoeffMicros * participationMicros) / scale
}

/** Net expected return after capacity market-impact drag. Matches `Bayn.capacityAdjustedNetReturnMicros`. */
export const capacityAdjustedNetReturnMicros = (
  scale: bigint,
  grossMeanMicros: bigint,
  impactCoeffMicros: bigint,
  participationMicros: bigint,
): bigint => grossMeanMicros - capacityImpactDragMicros(scale, impactCoeffMicros, participationMicros)

/**
 * Exact cross-multiplied marginal log-growth orthogonality criterion:
 * returns true iff `SR_new > rho * SR_portfolio` (`corr * portfolioMean * newVol < scale * newMean * portfolioVol`).
 * Matches `Bayn.hasPositiveMarginalLogGrowth`.
 */
export const hasPositiveMarginalLogGrowth = (input: {
  readonly scale: bigint
  readonly newMeanMicros: bigint
  readonly newVolMicros: bigint
  readonly portfolioMeanMicros: bigint
  readonly portfolioVolMicros: bigint
  readonly corrMicros: bigint
}): boolean => {
  const { scale, newMeanMicros, newVolMicros, portfolioMeanMicros, portfolioVolMicros, corrMicros } = input
  if (scale <= 0n || newVolMicros <= 0n || portfolioVolMicros <= 0n) return false
  if (corrMicros < -scale || corrMicros > scale) return false
  return corrMicros * portfolioMeanMicros * newVolMicros < scale * newMeanMicros * portfolioVolMicros
}

/**
 * Computes effective compounding leverage (`min(fractionalKelly, cppiBarrierCap)`) and advances
 * multiplicative wealth while enforcing the exact drawdown-barrier survival invariant.
 * Advisory sizing calculation only — never grants broker or live capital authority.
 */
export const advanceCompoundingStep = (input: {
  readonly policy: CompoundingPolicy
  readonly wealthMicros: bigint
  readonly peakMicros: bigint
  readonly estimatedMeanMicros: bigint
  readonly estimatedVarianceMicros2: bigint
  readonly realizedReturnMicros: bigint
  readonly maxStepCostMicros?: bigint
  readonly realizedCostMicros?: bigint
}): Result.Result<CompoundingStepDecision, CompoundingKernelError> => {
  const scale = BigInt(input.policy.scale)
  const maxDrawdown = BigInt(input.policy.maxDrawdownMicros)
  const maxStepLoss = BigInt(input.policy.maxStepLossMicros)
  const maxLeverage = BigInt(input.policy.maxLeverageMicros)
  const kellyFraction = BigInt(input.policy.kellyFractionMicros)
  const maxStepCost = input.maxStepCostMicros ?? 0n
  const realizedCost = input.realizedCostMicros ?? 0n
  if (
    scale <= 0n ||
    maxDrawdown <= 0n ||
    maxDrawdown >= scale ||
    maxStepLoss <= 0n ||
    maxLeverage <= 0n ||
    kellyFraction <= 0n ||
    maxStepCost < 0n ||
    realizedCost < 0n ||
    input.wealthMicros < 0n ||
    input.peakMicros < input.wealthMicros
  ) {
    return Result.fail(
      new CompoundingKernelError({
        message:
          'Compounding step requires valid positive policy bounds, non-negative costs, and peakMicros >= wealthMicros >= 0',
      }),
    )
  }

  const floor = drawdownBarrierFloor(scale, input.peakMicros, maxDrawdown)
  const kellyLev = fractionalKellyMicros(
    scale,
    input.estimatedMeanMicros,
    input.estimatedVarianceMicros2,
    kellyFraction,
    maxLeverage,
  )
  const cppiLev =
    maxStepCost === 0n
      ? cppiLeverageMicros(scale, input.wealthMicros, input.peakMicros, maxDrawdown, maxStepLoss, maxLeverage)
      : cppiCostReservedLeverageMicros(
          scale,
          input.wealthMicros,
          input.peakMicros,
          maxDrawdown,
          maxStepLoss,
          maxStepCost,
          maxLeverage,
        )
  const effectiveLev = kellyLev < cppiLev ? kellyLev : cppiLev
  const nextWealth = stepMultiplicativeWealthNet(
    scale,
    input.wealthMicros,
    effectiveLev,
    realizedCost,
    input.realizedReturnMicros,
  )
  const nextPeak = nextWealth > input.peakMicros ? nextWealth : input.peakMicros

  return Result.succeed({
    barrierFloorMicros: floor.toString(),
    kellyLeverageMicros: kellyLev.toString(),
    cppiLeverageMicros: cppiLev.toString(),
    effectiveLeverageMicros: effectiveLev.toString(),
    nextWealthMicros: nextWealth.toString(),
    nextPeakMicros: nextPeak.toString(),
    survivedBarrier: nextWealth >= floor,
  })
}
