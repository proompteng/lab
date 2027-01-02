import { Result } from 'effect'

import { OrderSide, OrderType } from '../../execution/contracts'
import { deriveExecutionIntentPricing } from '../../execution/intent-pricing'
import { cashSpotLimitTimeInForce } from '../../execution/order-terms'
import { MarketKind, instrumentMarket } from '../../instruments'
import { quantityScale } from '../../quantity'
import { desiredQuantityAtoms } from '../../strategy/execution-model/fixed-point'

export interface FundingCapacityCapitalLimits {
  readonly maxOrderNotionalMicros?: bigint
  readonly maxSymbolExposureMicros?: bigint
  readonly grossHeadroomMicros?: bigint
  readonly longNetHeadroomMicros?: bigint
  readonly shortNetHeadroomMicros?: bigint
  readonly remainingDailyTradedNotionalMicros?: bigint | null
}

export interface FundingCapacityAllocationInput {
  readonly allocationCapitalMicros: bigint
  readonly availableBuyingPowerMicros: bigint
  readonly positions: readonly { readonly symbol: string; readonly quantityAtoms: string }[]
  readonly planningTargetWeights: Readonly<Record<string, number>>
  readonly bidPriceMicros: Readonly<Record<string, string>>
  readonly askPriceMicros: Readonly<Record<string, string>>
  readonly maximumBuyQuantityAtoms: Readonly<Record<string, string>>
  readonly maximumSellQuantityAtoms: Readonly<Record<string, string>>
  readonly entryLimitSlippageBps: number
  /** Optional per-symbol entry limit slippage override (e.g. mixed trade-anchored + tight-quoted v62 baskets). */
  readonly entryLimitSlippageBpsBySymbol?: Readonly<Record<string, number>>
  readonly buyCeilings?: Readonly<Record<string, bigint>>
  readonly sellFloors?: Readonly<Record<string, bigint>>
  readonly capitalLimits?: FundingCapacityCapitalLimits
  readonly precision: {
    readonly quantityIncrementAtoms: string
    readonly priceIncrementMicros: string
    readonly minimumBuyNotionalMicros: string
  }
  readonly maximumSymbolWeight?: number
}

interface FundedLeg {
  readonly symbol: string
  readonly weight: number
  readonly absWeight: number
  readonly currentQuantityAtoms: bigint
  readonly bidPriceMicros: bigint
  readonly askPriceMicros: bigint
  readonly maxBuyQuantityAtoms: bigint
  readonly maxSellQuantityAtoms: bigint
  buyLimitPriceMicros: bigint | undefined
  sellLimitPriceMicros: bigint | undefined
  readonly quantityIncrementAtoms: string
}

const ceilDiv = (numerator: bigint, denominator: bigint): bigint =>
  numerator <= 0n ? 0n : (numerator + denominator - 1n) / denominator

const shortCollateralForNotional = (notionalMicros: bigint): bigint => (notionalMicros * 3n + 1n) / 2n

/**
 * Aligns pre-commit allocation capital with available buying power and 150% Reg-T short collateral
 * at both quote-bound reference prices (`target-planner`) and executable limit prices
 * (`mutation-authority`), reproducing exact whole-share rounding and liquidity clamps.
 * Leaves allocationCapitalMicros unchanged when the planned basket already fits.
 */
export const constrainAllocationCapitalByBuyingPower = (
  input: FundingCapacityAllocationInput,
): Result.Result<bigint, string> => {
  if (input.allocationCapitalMicros <= 0n) {
    return Result.succeed(input.allocationCapitalMicros)
  }
  const entries = Object.entries(input.planningTargetWeights).filter(([, weight]) => weight !== 0)
  if (entries.length === 0) {
    return Result.succeed(input.allocationCapitalMicros)
  }

  const positionQuantities = new Map<string, bigint>()
  for (const position of input.positions) {
    positionQuantities.set(
      position.symbol,
      (positionQuantities.get(position.symbol) ?? 0n) + BigInt(position.quantityAtoms),
    )
  }

  const legs: FundedLeg[] = []
  for (const [symbol, weight] of entries) {
    const bidStr = input.bidPriceMicros[symbol]
    const askStr = input.askPriceMicros[symbol]
    const maxBuyStr = input.maximumBuyQuantityAtoms[symbol]
    const maxSellStr = input.maximumSellQuantityAtoms[symbol]
    if (bidStr === undefined || askStr === undefined || maxBuyStr === undefined || maxSellStr === undefined) {
      return Result.fail(`Selected symbol ${symbol} lacks quote-bound price or liquidity limit`)
    }
    const bidPriceMicros = BigInt(bidStr)
    const askPriceMicros = BigInt(askStr)
    const maxBuyQuantityAtoms = BigInt(maxBuyStr)
    const maxSellQuantityAtoms = BigInt(maxSellStr)
    const currentQuantityAtoms = positionQuantities.get(symbol) ?? 0n

    legs.push({
      symbol,
      weight,
      absWeight: Math.abs(weight),
      currentQuantityAtoms,
      bidPriceMicros,
      askPriceMicros,
      maxBuyQuantityAtoms,
      maxSellQuantityAtoms,
      buyLimitPriceMicros: undefined,
      sellLimitPriceMicros: undefined,
      quantityIncrementAtoms:
        instrumentMarket(symbol) === MarketKind.Equity
          ? quantityScale.toString()
          : input.precision.quantityIncrementAtoms,
    })
  }

  let pricingError: string | undefined
  const resolveBuyLimitPrice = (leg: FundedLeg): bigint | undefined => {
    if (leg.buyLimitPriceMicros !== undefined) return leg.buyLimitPriceMicros
    const maximumBuyPriceMicros = input.buyCeilings?.[leg.symbol]
    const pricing = deriveExecutionIntentPricing({
      symbol: leg.symbol,
      side: OrderSide.Buy,
      orderType: OrderType.Limit,
      timeInForce: cashSpotLimitTimeInForce(instrumentMarket(leg.symbol)),
      quantityAtoms: quantityScale,
      referencePriceMicros: leg.askPriceMicros,
      limitSlippageBps: BigInt(input.entryLimitSlippageBpsBySymbol?.[leg.symbol] ?? input.entryLimitSlippageBps),
      ...(maximumBuyPriceMicros === undefined ? {} : { maximumBuyPriceMicros }),
    })
    if (Result.isFailure(pricing)) {
      pricingError = `Selected symbol ${leg.symbol} limit price could not be derived`
      return undefined
    }
    leg.buyLimitPriceMicros = pricing.success.expectedExecutionPriceMicros
    return leg.buyLimitPriceMicros
  }

  const resolveSellLimitPrice = (leg: FundedLeg): bigint | undefined => {
    if (leg.sellLimitPriceMicros !== undefined) return leg.sellLimitPriceMicros
    const minimumSellPriceMicros = input.sellFloors?.[leg.symbol]
    const pricing = deriveExecutionIntentPricing({
      symbol: leg.symbol,
      side: OrderSide.Sell,
      orderType: OrderType.Limit,
      timeInForce: cashSpotLimitTimeInForce(instrumentMarket(leg.symbol)),
      quantityAtoms: quantityScale,
      referencePriceMicros: leg.bidPriceMicros,
      limitSlippageBps: BigInt(input.entryLimitSlippageBpsBySymbol?.[leg.symbol] ?? input.entryLimitSlippageBps),
      ...(minimumSellPriceMicros === undefined ? {} : { minimumSellPriceMicros }),
    })
    if (Result.isFailure(pricing)) {
      pricingError = `Selected symbol ${leg.symbol} limit price could not be derived`
      return undefined
    }
    leg.sellLimitPriceMicros = pricing.success.expectedExecutionPriceMicros
    return leg.sellLimitPriceMicros
  }

  const minimumBuyNotionalMicros = BigInt(input.precision.minimumBuyNotionalMicros)
  const maxWeightOption =
    input.maximumSymbolWeight === undefined ? undefined : { maximumWeight: input.maximumSymbolWeight }

  const enforceCapitalLimits = input.capitalLimits !== undefined && legs.every((leg) => leg.currentQuantityAtoms === 0n)

  const evaluateCapital = (capital: bigint) => {
    let totalOpeningAtoms = 0n
    let refBuyNotional = 0n
    let limitBuyNotional = 0n
    let refShortCollateral = 0n
    let limitShortCollateral = 0n
    let maxLegOrderNotional = 0n
    let maxLegSymbolExposure = 0n
    let addedGross = 0n
    let addedLongNet = 0n
    let addedShortNet = 0n
    let totalLimitOrderNotional = 0n
    let meetsMinBuy = true
    let hasZeroShortLeg = false

    for (const leg of legs) {
      const precisionOpt = {
        precision: {
          ...input.precision,
          quantityIncrementAtoms: leg.quantityIncrementAtoms,
        },
      }
      const bidDesired = desiredQuantityAtoms(capital, leg.absWeight, leg.bidPriceMicros, precisionOpt, maxWeightOption)
      const askDesired = desiredQuantityAtoms(capital, leg.absWeight, leg.askPriceMicros, precisionOpt, maxWeightOption)
      if (Result.isFailure(bidDesired) || Result.isFailure(askDesired)) return null
      const bidTarget = leg.weight < 0 ? -bidDesired.success : bidDesired.success
      const askTarget = leg.weight < 0 ? -askDesired.success : askDesired.success

      // Reproduce exact quote-bound selection from target-planner/facts.ts.
      const selectedQty =
        leg.currentQuantityAtoms < askTarget
          ? askTarget
          : leg.currentQuantityAtoms > bidTarget
            ? bidTarget
            : leg.currentQuantityAtoms
      const desiredDelta = selectedQty - leg.currentQuantityAtoms
      const targetQty =
        desiredDelta > 0n && desiredDelta > leg.maxBuyQuantityAtoms
          ? leg.currentQuantityAtoms + leg.maxBuyQuantityAtoms
          : selectedQty < 0n &&
              desiredDelta < 0n &&
              leg.maxSellQuantityAtoms > 0n &&
              -desiredDelta > leg.maxSellQuantityAtoms
            ? leg.currentQuantityAtoms - leg.maxSellQuantityAtoms
            : selectedQty
      const delta = targetQty - leg.currentQuantityAtoms

      if (leg.weight < 0 && targetQty === 0n) {
        hasZeroShortLeg = true
      }

      const isCoveringShortToFlat =
        leg.currentQuantityAtoms < 0n && targetQty === 0n && delta === -leg.currentQuantityAtoms
      if (delta > 0n && !isCoveringShortToFlat) {
        const buyLimit = resolveBuyLimitPrice(leg)
        if (buyLimit === undefined) return null
        totalOpeningAtoms += delta
        const refNotional = ceilDiv(delta * leg.askPriceMicros, quantityScale)
        if (refNotional < minimumBuyNotionalMicros) meetsMinBuy = false
        refBuyNotional += refNotional
        const limitNotional = ceilDiv(delta * buyLimit, quantityScale)
        limitBuyNotional += limitNotional
        const legExposure = refNotional >= limitNotional ? refNotional : limitNotional
        if (limitNotional > maxLegOrderNotional) maxLegOrderNotional = limitNotional
        if (leg.currentQuantityAtoms === 0n && legExposure > maxLegSymbolExposure) maxLegSymbolExposure = legExposure
        addedGross += legExposure
        addedLongNet += legExposure
        totalLimitOrderNotional += limitNotional
      }

      if (targetQty < 0n && leg.currentQuantityAtoms > targetQty) {
        const sellLimit = resolveSellLimitPrice(leg)
        if (sellLimit === undefined) return null
        const increase = leg.currentQuantityAtoms - targetQty
        totalOpeningAtoms += increase
        const refNotional = ceilDiv(increase * leg.bidPriceMicros, quantityScale)
        refShortCollateral += shortCollateralForNotional(refNotional)
        const limitNotional = ceilDiv(increase * sellLimit, quantityScale)
        limitShortCollateral += shortCollateralForNotional(limitNotional)
        const legExposure = refNotional >= limitNotional ? refNotional : limitNotional
        if (limitNotional > maxLegOrderNotional) maxLegOrderNotional = limitNotional
        if (leg.currentQuantityAtoms === 0n && legExposure > maxLegSymbolExposure) maxLegSymbolExposure = legExposure
        addedGross += legExposure
        addedShortNet += legExposure
        totalLimitOrderNotional += limitNotional
      }
    }

    const refTotal = refBuyNotional + refShortCollateral
    const limitTotal = limitBuyNotional + limitShortCollateral
    return {
      totalOpeningAtoms,
      requiredFunding: refTotal >= limitTotal ? refTotal : limitTotal,
      maxLegOrderNotional,
      maxLegSymbolExposure,
      addedGross,
      addedLongNet,
      addedShortNet,
      totalLimitOrderNotional,
      meetsMinBuy,
      hasZeroShortLeg,
    }
  }

  type EvaluatedCapital = NonNullable<ReturnType<typeof evaluateCapital>>
  const fitsBuyingPower = (candidate: EvaluatedCapital): boolean =>
    input.availableBuyingPowerMicros > 0n && candidate.requiredFunding <= input.availableBuyingPowerMicros
  const fitsCapitalLimits = (candidate: EvaluatedCapital): boolean => {
    if (!enforceCapitalLimits || input.capitalLimits === undefined) return true
    const limits = input.capitalLimits
    if (limits.maxOrderNotionalMicros !== undefined && candidate.maxLegOrderNotional > limits.maxOrderNotionalMicros) {
      return false
    }
    if (
      limits.maxSymbolExposureMicros !== undefined &&
      candidate.maxLegSymbolExposure > limits.maxSymbolExposureMicros
    ) {
      return false
    }
    if (limits.grossHeadroomMicros !== undefined && candidate.addedGross > limits.grossHeadroomMicros) {
      return false
    }
    if (limits.longNetHeadroomMicros !== undefined && candidate.addedLongNet > limits.longNetHeadroomMicros) {
      return false
    }
    if (limits.shortNetHeadroomMicros !== undefined && candidate.addedShortNet > limits.shortNetHeadroomMicros) {
      return false
    }
    if (
      limits.remainingDailyTradedNotionalMicros !== null &&
      limits.remainingDailyTradedNotionalMicros !== undefined &&
      candidate.totalLimitOrderNotional > limits.remainingDailyTradedNotionalMicros
    ) {
      return false
    }
    return true
  }
  const fits = (candidate: EvaluatedCapital): boolean => fitsBuyingPower(candidate) && fitsCapitalLimits(candidate)

  const maxFittingCapital = (predicate: (candidate: EvaluatedCapital) => boolean): Result.Result<bigint, string> => {
    let low = 0n
    let high = input.allocationCapitalMicros
    while (low < high) {
      const mid = (low + high + 1n) / 2n
      const candidate = evaluateCapital(mid)
      if (pricingError !== undefined) {
        return Result.fail(pricingError)
      }
      if (candidate !== null && predicate(candidate)) {
        low = mid
      } else {
        high = mid - 1n
      }
    }
    return Result.succeed(low)
  }

  const isViable = (capital: bigint, candidate: EvaluatedCapital | null): boolean =>
    capital > 0n &&
    candidate !== null &&
    candidate.totalOpeningAtoms > 0n &&
    candidate.meetsMinBuy &&
    !candidate.hasZeroShortLeg

  const initial = evaluateCapital(input.allocationCapitalMicros)
  if (initial === null) {
    return Result.fail(pricingError ?? 'Unable to compute pre-commit buying-power requirement for target allocation')
  }
  if (initial.totalOpeningAtoms === 0n || fits(initial)) {
    return Result.succeed(input.allocationCapitalMicros)
  }
  if (input.availableBuyingPowerMicros <= 0n) {
    return Result.fail('Available buying power cannot fund a minimum whole-share entry')
  }

  const lowResult = maxFittingCapital(fits)
  if (Result.isFailure(lowResult)) return lowResult
  const low = lowResult.success
  const sized = evaluateCapital(low)
  if (pricingError !== undefined) {
    return Result.fail(pricingError)
  }
  if (!isViable(low, sized)) {
    if (enforceCapitalLimits) {
      const bpOnlyLow = maxFittingCapital(fitsBuyingPower)
      if (Result.isSuccess(bpOnlyLow) && isViable(bpOnlyLow.success, evaluateCapital(bpOnlyLow.success))) {
        return Result.fail('Execution capital limits cannot fund a minimum whole-share entry')
      }
    }
    return Result.fail('Available buying power cannot fund a minimum whole-share entry')
  }
  return Result.succeed(low)
}
