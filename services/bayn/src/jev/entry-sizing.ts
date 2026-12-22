import { Result } from 'effect'

import { instrumentMarket, MarketKind } from '../instruments'
import type { ExecutionModel } from '../execution-model-contract'
import { quantityScale, quantityFromNumber } from '../quantity'
import { desiredQuantityAtoms } from '../strategy/execution-model/fixed-point'
import type { FundedEntryExitPlan } from '../strategy/funded-exit-plan'
import { AlphaGateSide, evaluateShortDisplayedBidDepthGate } from './alpha-gates'
import { JevContractError } from './contract'
import {
  defaultRiskParitySizingPolicy,
  evaluateRiskParityEntrySizing,
  RiskParitySide,
  type EntrySizingMode,
  type RiskParitySizingDecision,
} from './risk-parity-sizing'
import {
  isMegaCapShortLiquidityTierSymbol,
  maxShortSharesForAdvCap,
  maxShortSharesForPrior1mVolumeCap,
  shortLiquidityGateForSizingMode,
  type ShortLiquidityGatePolicyV2,
} from './short-liquidity-gate'
import { compareCodePoint } from '../compare'

export interface RiskParitySizingWiringOptions {
  /** Explicit opt-in sizing mode. Defaults to v45 equal-notional sizing when unset or `'equal-notional'`. */
  readonly sizingMode?: EntrySizingMode
  /** Original planned entry price per symbol for post-drift stop-floor evaluation; defaults to plan entry price. */
  readonly plannedEntryPriceMicros?: Readonly<Record<string, string>>
  /** Optional remaining gross exposure budget in micros for portfolio-level capping. */
  readonly remainingGrossExposureMicros?: string
  /** When true (v52 concurrent headroom capping), bound risk-parity notional by targetWeights[symbol] * capitalMicros. */
  readonly enforceTargetWeightCap?: boolean
}

export interface FundedSizingEvaluation {
  readonly quantities: Readonly<Record<string, string>>
  readonly riskParityDecisions: Readonly<Record<string, RiskParitySizingDecision>>
}

const isShortFundedExitPlan = (
  plan: FundedEntryExitPlan,
): plan is Extract<
  FundedEntryExitPlan,
  { readonly schemaVersion: 'bayn.jev-short-funded-exit-plan.v1' | 'bayn.intraday-alpha-short-funded-exit-plan.v1' }
> =>
  plan.schemaVersion === 'bayn.jev-short-funded-exit-plan.v1' ||
  plan.schemaVersion === 'bayn.intraday-alpha-short-funded-exit-plan.v1'

const fundedPlanEntryPriceMicros = (plan: FundedEntryExitPlan): string =>
  isShortFundedExitPlan(plan) ? plan.levels.minimumEntryPriceMicros : plan.levels.maximumEntryPriceMicros

export const maximumAllocatedBuyQuantities = (input: {
  readonly askPriceMicros: Readonly<Record<string, string>>
  readonly targetWeights: Readonly<Record<string, number>>
  readonly capitalMicros: string
  readonly precision: ExecutionModel['precision']
  readonly maximumWeight?: number
}) =>
  Result.gen(function* () {
    const quantities: Record<string, string> = {}
    for (const [symbol, weight] of Object.entries(input.targetWeights).sort(([a], [b]) => compareCodePoint(a, b))) {
      quantities[symbol] =
        weight <= 0
          ? '0'
          : (yield* desiredQuantityAtoms(
              BigInt(input.capitalMicros),
              weight,
              BigInt(input.askPriceMicros[symbol] ?? '0'),
              {
                precision: {
                  ...input.precision,
                  quantityIncrementAtoms:
                    instrumentMarket(symbol) === MarketKind.Equity
                      ? quantityScale.toString()
                      : input.precision.quantityIncrementAtoms,
                },
              },
              input.maximumWeight === undefined ? undefined : { maximumWeight: input.maximumWeight },
            ).pipe(
              Result.mapError(
                (cause) =>
                  new JevContractError({ message: `Allocated entry quantity for ${symbol} is invalid`, cause }),
              ),
            )).toString()
    }
    return Object.freeze(quantities)
  })

const WEIGHT_SCALE = 1_000_000_000n

const effectiveWeightCappedGrossExposureMicros = (
  capitalMicros: string,
  weight: number,
  maxPositionNotionalBps: number,
  plannedEntryPriceMicros: string,
  effectiveEntryPriceMicros: string,
  remainingGrossExposureMicros?: string,
  enforceTargetWeightCap = false,
): string | undefined => {
  if (!enforceTargetWeightCap) return remainingGrossExposureMicros
  const weightBillionths = BigInt(Math.round(weight * Number(WEIGHT_SCALE)))
  const rawWeightCap =
    weightBillionths > 0n && weightBillionths * 10_000n < BigInt(maxPositionNotionalBps) * WEIGHT_SCALE
      ? (BigInt(capitalMicros) * weightBillionths) / WEIGHT_SCALE
      : undefined
  if (rawWeightCap === undefined) return remainingGrossExposureMicros
  const planned = BigInt(plannedEntryPriceMicros)
  const effective = BigInt(effectiveEntryPriceMicros)
  // Preserve the integer share ceiling derived at plannedEntryPrice even when executable price moves lower
  // (e.g., short bid dropping below minimumEntryPrice must not expand shares past remaining open-risk budget).
  const sharePreservingCap =
    planned > 0n && effective > 0n && effective < planned ? (rawWeightCap / planned) * effective : rawWeightCap
  const capFromWeight = sharePreservingCap < rawWeightCap ? sharePreservingCap : rawWeightCap
  if (remainingGrossExposureMicros === undefined) return capFromWeight.toString()
  const existing = BigInt(remainingGrossExposureMicros)
  return (capFromWeight < existing ? capFromWeight : existing).toString()
}

export const evaluateFundedBuySizing = (
  input: Parameters<typeof maximumAllocatedBuyQuantities>[0] &
    RiskParitySizingWiringOptions & {
      readonly plans: Readonly<Record<string, FundedEntryExitPlan>>
    },
): Result.Result<FundedSizingEvaluation, JevContractError> =>
  Result.gen(function* () {
    if (input.sizingMode?.mode !== 'risk-parity') {
      const allocated = yield* maximumAllocatedBuyQuantities(input)
      const quantities: Record<string, string> = {}
      for (const [symbol, quantity] of Object.entries(allocated)) {
        if (quantity === '0') {
          quantities[symbol] = '0'
          continue
        }
        const plan = input.plans[symbol]
        if (plan === undefined)
          return yield* Result.fail(
            new JevContractError({ message: `Entry quantity for ${symbol} has no funded strategy plan` }),
          )
        const ceiling = BigInt(plan.maximumQuantityAtoms)
        quantities[symbol] = (BigInt(quantity) < ceiling ? BigInt(quantity) : ceiling).toString()
      }
      return {
        quantities: Object.freeze(quantities),
        riskParityDecisions: Object.freeze({}),
      }
    }

    const policy = input.sizingMode.policy ?? defaultRiskParitySizingPolicy
    const quantities: Record<string, string> = {}
    const riskParityDecisions: Record<string, RiskParitySizingDecision> = {}

    for (const [symbol, weight] of Object.entries(input.targetWeights).sort(([a], [b]) => compareCodePoint(a, b))) {
      if (weight <= 0) {
        quantities[symbol] = '0'
        continue
      }
      const plan = input.plans[symbol]
      if (plan === undefined) {
        return yield* Result.fail(
          new JevContractError({ message: `Entry quantity for ${symbol} has no funded strategy plan` }),
        )
      }
      if (isShortFundedExitPlan(plan)) {
        return yield* Result.fail(
          new JevContractError({ message: `Long risk-parity entry quantity for ${symbol} cannot use a short plan` }),
        )
      }
      const effectiveEntryPriceMicros = input.askPriceMicros[symbol]
      if (effectiveEntryPriceMicros === undefined) {
        return yield* Result.fail(
          new JevContractError({ message: `Risk-parity buy sizing for ${symbol} lacks executable ask price` }),
        )
      }
      const plannedEntryPriceMicros = input.plannedEntryPriceMicros?.[symbol] ?? fundedPlanEntryPriceMicros(plan)
      const quantityIncrementAtoms =
        instrumentMarket(symbol) === MarketKind.Equity
          ? quantityScale.toString()
          : input.precision.quantityIncrementAtoms

      const effectiveRemainingGrossExposureMicros = effectiveWeightCappedGrossExposureMicros(
        input.capitalMicros,
        weight,
        policy.maximumWeightBps,
        plannedEntryPriceMicros,
        effectiveEntryPriceMicros,
        input.remainingGrossExposureMicros,
        input.enforceTargetWeightCap === true,
      )
      const decision = yield* evaluateRiskParityEntrySizing(
        {
          side: RiskParitySide.Long,
          equityMicros: input.capitalMicros,
          plannedEntryPriceMicros,
          effectiveEntryPriceMicros,
          stopPriceMicros: plan.levels.stopPriceMicros,
          quantityIncrementAtoms,
          ...(effectiveRemainingGrossExposureMicros === undefined
            ? {}
            : { remainingGrossExposureMicros: effectiveRemainingGrossExposureMicros }),
        },
        policy,
      )
      riskParityDecisions[symbol] = decision
      if (!decision.admitted) {
        quantities[symbol] = '0'
        continue
      }
      const target = BigInt(decision.targetQuantityAtoms)
      const ceiling = BigInt(plan.maximumQuantityAtoms)
      quantities[symbol] = (target < ceiling ? target : ceiling).toString()
    }

    return {
      quantities: Object.freeze(quantities),
      riskParityDecisions: Object.freeze(riskParityDecisions),
    }
  })

export const maximumFundedBuyQuantities = (
  input: Parameters<typeof evaluateFundedBuySizing>[0],
): Result.Result<Readonly<Record<string, string>>, JevContractError> =>
  evaluateFundedBuySizing(input).pipe(Result.map((evaluated) => evaluated.quantities))

export const evaluateFundedSellSizing = (
  input: RiskParitySizingWiringOptions & {
    readonly bidPriceMicros: Readonly<Record<string, string>>
    readonly bidSize: Readonly<Record<string, number>>
    readonly targetWeights: Readonly<Record<string, number>>
    readonly capitalMicros: string
    readonly precision: ExecutionModel['precision']
    readonly plans: Readonly<Record<string, FundedEntryExitPlan>>
    readonly ignoreDisplayedBidSize?: boolean
    readonly minimumBidDepthCoverageBps?: number
    /** Optional buying-power base for 150% Reg-T short collateral (defaults to capitalMicros for pre-v56). */
    readonly collateralCapitalMicros?: string
    /** Optional v57 short liquidity gate policy (defaults to `sizingMode.shortLiquidityGatePolicy`). */
    readonly shortLiquidityGatePolicy?: ShortLiquidityGatePolicyV2
    /** Optional prior 1m bar volume (whole shares) per symbol for direct callers enforcing 25% participation cap. */
    readonly prior1mVolumeShares?: Readonly<Record<string, bigint>>
    readonly maximumWeight?: number
  },
): Result.Result<FundedSizingEvaluation, JevContractError> =>
  Result.gen(function* () {
    if (input.sizingMode?.mode !== 'risk-parity') {
      const shortLiquidityGate = input.shortLiquidityGatePolicy ?? shortLiquidityGateForSizingMode(input.sizingMode)
      const allocated = yield* maximumAllocatedBuyQuantities({
        ...input,
        askPriceMicros: input.bidPriceMicros,
        targetWeights: Object.fromEntries(
          Object.entries(input.targetWeights).map(([symbol, weight]) => [symbol, Math.max(0, -weight)]),
        ),
      })
      const quantities: Record<string, string> = {}
      for (const [symbol, plan] of Object.entries(input.plans).sort(([a], [b]) => compareCodePoint(a, b))) {
        const quantity = BigInt(allocated[symbol] ?? '0')
        const maximum = isShortFundedExitPlan(plan) ? BigInt(plan.maximumQuantityAtoms) : 0n
        let untruncated = quantity < maximum ? quantity : maximum
        if (input.ignoreDisplayedBidSize === true) {
          quantities[symbol] = untruncated.toString()
          continue
        }
        if (shortLiquidityGate !== undefined && isMegaCapShortLiquidityTierSymbol(symbol, shortLiquidityGate)) {
          const entryPrice = BigInt(input.bidPriceMicros[symbol] ?? '0')
          const advMaxShares = maxShortSharesForAdvCap(symbol, entryPrice, shortLiquidityGate)
          if (advMaxShares === null || advMaxShares <= 0n) {
            quantities[symbol] = '0'
            continue
          }
          const advMaxAtoms = advMaxShares * quantityScale
          if (advMaxAtoms < untruncated) untruncated = advMaxAtoms
          const prior1mVol = input.prior1mVolumeShares?.[symbol]
          if (prior1mVol !== undefined) {
            const volMaxAtoms = maxShortSharesForPrior1mVolumeCap(prior1mVol, shortLiquidityGate) * quantityScale
            if (volMaxAtoms < untruncated) untruncated = volMaxAtoms
          }
          quantities[symbol] = untruncated.toString()
          continue
        }
        const displayed = yield* quantityFromNumber(input.bidSize[symbol] ?? 0).pipe(
          Result.mapError(
            (cause) => new JevContractError({ message: 'Short displayed bid quantity is invalid', cause }),
          ),
        )
        if (input.minimumBidDepthCoverageBps !== undefined && untruncated > 0n) {
          const bidDepthGate = evaluateShortDisplayedBidDepthGate({
            side: AlphaGateSide.Short,
            plannedTargetQuantityAtoms: untruncated,
            displayedBidQuantityAtoms: displayed,
            minimumShortBidDepthCoverageBps: input.minimumBidDepthCoverageBps,
          })
          if (!bidDepthGate.admitted) {
            quantities[symbol] = '0'
            continue
          }
        }
        quantities[symbol] = [untruncated, (displayed / quantityScale) * quantityScale]
          .reduce((a, b) => (a < b ? a : b))
          .toString()
      }
      return {
        quantities,
        riskParityDecisions: Object.freeze({}),
      }
    }

    const policy = input.sizingMode.policy ?? defaultRiskParitySizingPolicy
    const shortLiquidityGate = input.shortLiquidityGatePolicy ?? shortLiquidityGateForSizingMode(input.sizingMode)
    const quantities: Record<string, string> = {}
    const riskParityDecisions: Record<string, RiskParitySizingDecision> = {}

    for (const [symbol, plan] of Object.entries(input.plans).sort(([a], [b]) => compareCodePoint(a, b))) {
      const shortWeight = Math.max(0, -(input.targetWeights[symbol] ?? 0))
      if (!isShortFundedExitPlan(plan) || shortWeight <= 0) {
        quantities[symbol] = '0'
        continue
      }
      const effectiveEntryPriceMicros = input.bidPriceMicros[symbol]
      if (effectiveEntryPriceMicros === undefined) {
        return yield* Result.fail(
          new JevContractError({ message: `Risk-parity short sizing for ${symbol} lacks executable bid price` }),
        )
      }
      const plannedEntryPriceMicros = input.plannedEntryPriceMicros?.[symbol] ?? fundedPlanEntryPriceMicros(plan)
      const effectiveRemainingGrossExposureMicros = effectiveWeightCappedGrossExposureMicros(
        input.capitalMicros,
        shortWeight,
        policy.maximumWeightBps,
        plannedEntryPriceMicros,
        effectiveEntryPriceMicros,
        input.remainingGrossExposureMicros,
        input.enforceTargetWeightCap === true,
      )
      const baseCandidate = {
        side: RiskParitySide.Short,
        equityMicros: input.capitalMicros,
        plannedEntryPriceMicros,
        effectiveEntryPriceMicros,
        stopPriceMicros: plan.levels.stopPriceMicros,
        quantityIncrementAtoms: quantityScale.toString(),
        ...(effectiveRemainingGrossExposureMicros === undefined
          ? {}
          : { remainingGrossExposureMicros: effectiveRemainingGrossExposureMicros }),
      }

      const untruncatedDecision = yield* evaluateRiskParityEntrySizing(baseCandidate, policy)
      if (!untruncatedDecision.admitted) {
        riskParityDecisions[symbol] = untruncatedDecision
        quantities[symbol] = '0'
        continue
      }

      const maximum = BigInt(plan.maximumQuantityAtoms)
      const collateralBaseMicros = BigInt(input.collateralCapitalMicros ?? input.capitalMicros)
      const collateralCeilingAtoms =
        ((collateralBaseMicros * 2n) / (BigInt(effectiveEntryPriceMicros) * 3n)) * quantityScale
      let untruncated = BigInt(untruncatedDecision.targetQuantityAtoms)
      if (maximum < untruncated) untruncated = maximum
      if (collateralCeilingAtoms < untruncated) untruncated = collateralCeilingAtoms

      if (input.ignoreDisplayedBidSize === true) {
        riskParityDecisions[symbol] = untruncatedDecision
        quantities[symbol] = untruncated.toString()
        continue
      }

      if (shortLiquidityGate !== undefined && isMegaCapShortLiquidityTierSymbol(symbol, shortLiquidityGate)) {
        const advMaxShares = maxShortSharesForAdvCap(symbol, BigInt(effectiveEntryPriceMicros), shortLiquidityGate)
        if (advMaxShares === null || advMaxShares <= 0n) {
          riskParityDecisions[symbol] = untruncatedDecision
          quantities[symbol] = '0'
          continue
        }
        const advMaxAtoms = advMaxShares * quantityScale
        if (advMaxAtoms < untruncated) untruncated = advMaxAtoms
        const prior1mVol = input.prior1mVolumeShares?.[symbol]
        if (prior1mVol !== undefined) {
          const volMaxAtoms = maxShortSharesForPrior1mVolumeCap(prior1mVol, shortLiquidityGate) * quantityScale
          if (volMaxAtoms < untruncated) untruncated = volMaxAtoms
        }
        riskParityDecisions[symbol] = untruncatedDecision
        quantities[symbol] = untruncated.toString()
        continue
      }

      const displayed = yield* quantityFromNumber(input.bidSize[symbol] ?? 0).pipe(
        Result.mapError((cause) => new JevContractError({ message: 'Short displayed bid quantity is invalid', cause })),
      )
      if (input.minimumBidDepthCoverageBps !== undefined && untruncated > 0n) {
        const bidDepthGate = evaluateShortDisplayedBidDepthGate({
          side: AlphaGateSide.Short,
          plannedTargetQuantityAtoms: untruncated,
          displayedBidQuantityAtoms: displayed,
          minimumShortBidDepthCoverageBps: input.minimumBidDepthCoverageBps,
        })
        if (!bidDepthGate.admitted) {
          riskParityDecisions[symbol] = untruncatedDecision
          quantities[symbol] = '0'
          continue
        }
      }

      const depthAwareDecision = yield* evaluateRiskParityEntrySizing(
        {
          ...baseCandidate,
          displayedBidQuantityAtoms: displayed.toString(),
        },
        policy,
      )
      riskParityDecisions[symbol] = depthAwareDecision
      if (!depthAwareDecision.admitted) {
        quantities[symbol] = '0'
        continue
      }
      const depthTarget = BigInt(depthAwareDecision.targetQuantityAtoms)
      quantities[symbol] = (depthTarget < untruncated ? depthTarget : untruncated).toString()
    }

    return {
      quantities: Object.freeze(quantities),
      riskParityDecisions: Object.freeze(riskParityDecisions),
    }
  })

/** Short quantities use the executable sale bid and the original funded whole-share ceiling. */
export const maximumFundedSellQuantities = (
  input: Parameters<typeof evaluateFundedSellSizing>[0],
): Result.Result<Readonly<Record<string, string>>, JevContractError> =>
  evaluateFundedSellSizing(input).pipe(Result.map((evaluated) => evaluated.quantities))
