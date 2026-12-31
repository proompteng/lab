import { hasBoxChartProtocol, hasRiskSymmetryProtocol } from './protocol-features'
import { Result, Schema } from 'effect'
import { cryptoMaximumTakerFeeBps, cryptoTakerFeeBps, type CryptoFeeTier } from '../broker/crypto-fees'
import { quantizeInstrumentPriceMicros } from '../broker/alpaca-price'

import { deriveExecutionIntentPricing } from '../execution/intent-pricing'
import { OrderSide, OrderType } from '../execution/contracts'
import { cashSpotLimitTimeInForce } from '../execution/order-terms'
import { instrumentMarket, MarketKind } from '../instruments'
import { quantityScale } from '../quantity'
import { calculateSessionFees, equityFeeScheduleAt, receivedCryptoFee } from '../strategy/execution-model/fees'
import { OBSERVED_P2_RANKING_CONFIG } from '../strategy/xenon-intraday-core/observed-ranking'
import { JevContractError } from './contract'
import { maximumAllocatedBuyQuantities } from './entry-sizing'
import { jevBreakEvenExitBid, jevBreakEvenExitLimitPrice, jevExitLimitValue } from './liquidation-economics'
import type { JevProtocolMaterial } from './protocol'
import { isMegaCapShortLiquidityTierSymbol } from './short-liquidity-gate'
import { isTradeAnchoredEntryPolicyV2 } from './trade-anchored-entry'
import {
  protectiveStopLimitSlippageBps,
  shortLiquidityGatePolicyForProtocol,
  tradeAnchoredEntryPolicyForProtocol,
} from './v47-equity-policy'

export const jevEntryPriceAllowances = (protocol: JevProtocolMaterial, symbol: string) =>
  // Retired protocols retain their original price arithmetic for immutable financial evidence.
  protocol.schemaVersion === 'bayn.jev.protocol.v41' ||
  protocol.schemaVersion === 'bayn.jev.protocol.v40' ||
  protocol.schemaVersion === 'bayn.jev.protocol.v39' ||
  protocol.schemaVersion === 'bayn.jev.protocol.v38' ||
  protocol.schemaVersion === 'bayn.jev.protocol.v37' ||
  protocol.schemaVersion === 'bayn.jev.protocol.v36' ||
  protocol.schemaVersion === 'bayn.jev.protocol.v35' ||
  protocol.schemaVersion === 'bayn.jev.protocol.v34' ||
  protocol.schemaVersion === 'bayn.jev.protocol.v33' ||
  protocol.schemaVersion === 'bayn.jev.protocol.v32' ||
  protocol.schemaVersion === 'bayn.jev.protocol.v31' ||
  protocol.schemaVersion === 'bayn.jev.protocol.v30' ||
  protocol.schemaVersion === 'bayn.jev.protocol.v29' ||
  protocol.schemaVersion === 'bayn.jev.protocol.v28' ||
  ((protocol.schemaVersion === 'bayn.jev.protocol.v27' || hasRiskSymmetryProtocol(protocol)) &&
    instrumentMarket(symbol) === MarketKind.Crypto)
    ? { quoteDriftBps: 0, limitSlippageBps: 0 }
    : {
        quoteDriftBps: protocol.maximumEntryQuoteDriftBps,
        limitSlippageBps: protocol.maximumEntryLimitSlippageBps,
      }

export const jevMaximumEntryAskMicros = (
  protocol: JevProtocolMaterial,
  symbol: string,
  observedAsk: bigint,
): bigint => {
  const maximumAsk = (observedAsk * BigInt(10_000 + jevEntryPriceAllowances(protocol, symbol).quoteDriftBps)) / 10_000n
  return hasBoxChartProtocol(protocol) ||
    protocol.schemaVersion === 'bayn.jev.protocol.v39' ||
    protocol.schemaVersion === 'bayn.jev.protocol.v38' ||
    protocol.schemaVersion === 'bayn.jev.protocol.v37' ||
    protocol.schemaVersion === 'bayn.jev.protocol.v36' ||
    protocol.schemaVersion === 'bayn.jev.protocol.v35' ||
    protocol.schemaVersion === 'bayn.jev.protocol.v34' ||
    protocol.schemaVersion === 'bayn.jev.protocol.v33' ||
    protocol.schemaVersion === 'bayn.jev.protocol.v32' ||
    protocol.schemaVersion === 'bayn.jev.protocol.v31' ||
    protocol.schemaVersion === 'bayn.jev.protocol.v30' ||
    protocol.schemaVersion === 'bayn.jev.protocol.v29' ||
    protocol.schemaVersion === 'bayn.jev.protocol.v28'
    ? quantizeInstrumentPriceMicros(symbol, maximumAsk, 'UP')
    : maximumAsk
}

export const jevEntryEconomics = (input: {
  readonly feeAt: string
  readonly protocol: JevProtocolMaterial
  readonly symbol: string
  readonly bidMicros: bigint
  readonly askMicros: bigint
  readonly capitalMicros: string
  readonly cryptoFeeTier: CryptoFeeTier | null
}) =>
  Result.gen(function* () {
    const { protocol, symbol } = input
    const entryAllowances = jevEntryPriceAllowances(protocol, symbol)
    const maximumAsk = jevMaximumEntryAskMicros(protocol, symbol, input.askMicros)
    const maximumEntryPrice = (yield* deriveExecutionIntentPricing({
      symbol,
      side: OrderSide.Buy,
      orderType: OrderType.Limit,
      timeInForce: cashSpotLimitTimeInForce(instrumentMarket(symbol)),
      quantityAtoms: quantityScale,
      referencePriceMicros: maximumAsk,
      limitSlippageBps: BigInt(entryAllowances.limitSlippageBps),
    })).expectedExecutionPriceMicros
    const maximumTargetWeight = Math.min(protocol.maximumGrossWeight, protocol.maximumSymbolWeight)
    const quantities = yield* maximumAllocatedBuyQuantities({
      askPriceMicros: { [symbol]: maximumEntryPrice.toString() },
      targetWeights: { [symbol]: maximumTargetWeight },
      capitalMicros: input.capitalMicros,
      precision: protocol.executionModel.precision,
      ...(maximumTargetWeight > 1 ? { maximumWeight: maximumTargetWeight } : {}),
    })
    const quantity = BigInt(quantities[symbol] ?? '0')
    if (quantity <= 0n) return null
    const buy = {
      symbol,
      side: 'buy' as const,
      quantityAtoms: quantity,
      notionalMicros: (maximumEntryPrice * quantity + quantityScale - 1n) / quantityScale,
    }
    const crypto = instrumentMarket(symbol) === MarketKind.Crypto
    const entryFeeTier = crypto ? input.cryptoFeeTier : null
    const entryTakerFeeBps = cryptoTakerFeeBps(entryFeeTier)
    const fees = yield* calculateSessionFees([buy], protocol.executionModel, 1_000_000n, entryTakerFeeBps, input.feeAt)
    const received = quantity - receivedCryptoFee(buy, 1_000_000n, entryTakerFeeBps).quantityAtoms
    if (received <= 0n) return null
    const acquisitionCost = buy.notionalMicros + fees.cashMicros
    const breakEvenBid = yield* jevBreakEvenExitBid({
      protocol,
      feeAt: input.feeAt,
      symbol,
      quantityAtoms: received,
      acquisitionCostMicros: acquisitionCost,
      upperBidMicros: maximumEntryPrice * 2n,
    })
    const breakEvenLimit = yield* jevBreakEvenExitLimitPrice({
      protocol,
      feeAt: input.feeAt,
      symbol,
      quantityAtoms: received,
      acquisitionCostMicros: acquisitionCost,
      upperLimitPriceMicros: maximumEntryPrice * 2n,
    })
    return {
      maximumEntryPriceMicros: maximumEntryPrice.toString(),
      maximumQuantityAtoms: quantity.toString(),
      maximumTargetWeight,
      acquisitionCostMicros: acquisitionCost.toString(),
      receivedQuantityAtoms: received.toString(),
      maximumEntryPriceUsd: Number(maximumEntryPrice) / 1_000_000,
      assumedEntryQuantity: Number(quantity) / Number(quantityScale),
      estimatedEntryFeesUsd: Number(fees.totalMicros) / 1_000_000,
      entryCryptoFeeTier: entryFeeTier,
      entryTakerFeeBps: crypto ? entryTakerFeeBps : 0,
      maximumExitTakerFeeBps: crypto ? cryptoMaximumTakerFeeBps : 0,
      holdingExitBreakEvenBidUsd: Number(breakEvenBid) / 1_000_000,
      holdingExitRequiredBidRiseBps: Number(((breakEvenBid - input.bidMicros) * 10_000_000n) / input.bidMicros) / 1000,
      takeProfitBreakEvenLimitUsd: Number(breakEvenLimit) / 1_000_000,
      takeProfitRequiredBidRiseBps: Number(((breakEvenLimit - input.bidMicros) * 10_000_000n) / input.bidMicros) / 1000,
      maximumHoldingMinutes: protocol.maximumHoldingMinutes,
      // v38 and earlier retain their emitted bytes. v39 describes the effective entry cap;
      // shared protocol allowances still bind exit and proposal economics.
      maximumEntryQuoteDriftBps:
        hasBoxChartProtocol(protocol) || protocol.schemaVersion === 'bayn.jev.protocol.v39'
          ? entryAllowances.quoteDriftBps
          : protocol.maximumEntryQuoteDriftBps,
      maximumEntryLimitSlippageBps:
        hasBoxChartProtocol(protocol) || protocol.schemaVersion === 'bayn.jev.protocol.v39'
          ? entryAllowances.limitSlippageBps
          : protocol.maximumEntryLimitSlippageBps,
      operatingCostCoverage: 'UNKNOWN',
    }
  }).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Jev entry economics could not be estimated', cause })),
  )

export type JevEntryEconomics = NonNullable<Result.Result.Success<ReturnType<typeof jevEntryEconomics>>>

export const V60SpreadAdmissionModeSchema = Schema.Literals(['TIGHT_NATIVE', 'TRADE_ANCHORED_ACTIVE_TAPE_BYPASS'])
export type V60SpreadAdmissionMode = typeof V60SpreadAdmissionModeSchema.Type

const jevShortCoverLimitCost = (input: {
  readonly feeAt: string
  readonly protocol: JevProtocolMaterial
  readonly symbol: string
  readonly quantityAtoms: bigint
  readonly limitPriceMicros: bigint
}) =>
  Result.gen(function* () {
    if (input.limitPriceMicros <= 0n || input.quantityAtoms <= 0n)
      return yield* Result.fail(new JevContractError({ message: 'A cover limit and quantity must be positive' }))
    const notionalMicros = (input.quantityAtoms * input.limitPriceMicros + quantityScale - 1n) / quantityScale
    const fees = yield* calculateSessionFees(
      [{ symbol: input.symbol, side: 'buy', quantityAtoms: input.quantityAtoms, notionalMicros }],
      input.protocol.executionModel,
      1_000_000n,
      cryptoMaximumTakerFeeBps,
      input.feeAt,
    )
    return {
      notionalMicros,
      feesMicros: fees.cashMicros,
      totalCostMicros: notionalMicros + fees.cashMicros,
    }
  }).pipe(
    Result.mapError(
      (cause) => new JevContractError({ message: 'Jev short cover-limit cost could not be estimated', cause }),
    ),
  )

const jevShortCoverAskCost = (input: {
  readonly feeAt: string
  readonly protocol: JevProtocolMaterial
  readonly symbol: string
  readonly quantityAtoms: bigint
  readonly askMicros: bigint
}) =>
  Result.gen(function* () {
    const pricing = yield* deriveExecutionIntentPricing({
      symbol: input.symbol,
      side: OrderSide.Buy,
      orderType: OrderType.Limit,
      timeInForce: cashSpotLimitTimeInForce(instrumentMarket(input.symbol)),
      quantityAtoms: input.quantityAtoms,
      referencePriceMicros: input.askMicros,
      limitSlippageBps: BigInt(input.protocol.maximumEntryLimitSlippageBps),
    })
    return yield* jevShortCoverLimitCost({
      feeAt: input.feeAt,
      protocol: input.protocol,
      symbol: input.symbol,
      quantityAtoms: input.quantityAtoms,
      limitPriceMicros: pricing.expectedExecutionPriceMicros,
    })
  }).pipe(
    Result.mapError(
      (cause) => new JevContractError({ message: 'Jev short cover-ask cost could not be estimated', cause }),
    ),
  )

const breakEvenShortCoverPrice = (
  saleNetProceedsMicros: bigint,
  lowerPriceMicros: bigint,
  upperPriceMicros: bigint,
  cost: (price: bigint) => ReturnType<typeof jevShortCoverLimitCost>,
  unavailableMessage: string,
) =>
  Result.gen(function* () {
    if (
      lowerPriceMicros <= 0n ||
      upperPriceMicros < lowerPriceMicros ||
      (yield* cost(lowerPriceMicros)).totalCostMicros > saleNetProceedsMicros
    )
      return yield* Result.fail(new JevContractError({ message: unavailableMessage }))
    if ((yield* cost(upperPriceMicros)).totalCostMicros <= saleNetProceedsMicros) return upperPriceMicros
    let low = lowerPriceMicros
    let high = upperPriceMicros
    while (low < high) {
      const middle = (low + high + 1n) / 2n
      if ((yield* cost(middle)).totalCostMicros <= saleNetProceedsMicros) low = middle
      else high = middle - 1n
    }
    return low
  })

export const jevShortBreakEvenCoverAsk = (input: {
  readonly feeAt: string
  readonly protocol: JevProtocolMaterial
  readonly symbol: string
  readonly quantityAtoms: bigint
  readonly saleNetProceedsMicros: bigint
  readonly upperAskMicros: bigint
}) =>
  breakEvenShortCoverPrice(
    input.saleNetProceedsMicros,
    quantizeInstrumentPriceMicros(input.symbol, 1n, 'UP'),
    input.upperAskMicros,
    (askMicros) =>
      jevShortCoverAskCost({
        feeAt: input.feeAt,
        protocol: input.protocol,
        symbol: input.symbol,
        quantityAtoms: input.quantityAtoms,
        askMicros,
      }),
    'Short cover has no positive break-even ask',
  )

export const jevShortBreakEvenCoverLimitPrice = (input: {
  readonly feeAt: string
  readonly protocol: JevProtocolMaterial
  readonly symbol: string
  readonly quantityAtoms: bigint
  readonly saleNetProceedsMicros: bigint
  readonly upperLimitPriceMicros: bigint
}) =>
  breakEvenShortCoverPrice(
    input.saleNetProceedsMicros,
    1n,
    input.upperLimitPriceMicros,
    (limitPriceMicros) =>
      jevShortCoverLimitCost({
        feeAt: input.feeAt,
        protocol: input.protocol,
        symbol: input.symbol,
        quantityAtoms: input.quantityAtoms,
        limitPriceMicros,
      }),
    'Short cover limit has no positive break-even price',
  )

const buildFeeScheduleSummary = (
  feeSchedule: Result.Result.Success<ReturnType<typeof equityFeeScheduleAt>>,
  side: 'LONG' | 'SHORT',
) => ({
  scheduleVersion: feeSchedule.scheduleVersion,
  commissionBps: feeSchedule.commissionBps,
  secSellBps: feeSchedule.secSellBps,
  tafSellPerShareMicros: feeSchedule.tafSellPerShareMicros,
  catPerShareMicros: feeSchedule.catPerShareMicros,
  sellFeesApplyOn: side === 'SHORT' ? ('ENTRY' as const) : ('EXIT' as const),
})

export const jevV60EntryEconomics = (input: {
  readonly feeAt: string
  readonly protocol: JevProtocolMaterial
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly bidMicros: bigint
  readonly askMicros: bigint
  readonly capitalMicros: string
  readonly preallocationPlannedNotionalMicros: bigint
  readonly maximumHoldingMinutes: number
  readonly policyBaseHoldingMinutes: number
}) =>
  Result.gen(function* () {
    const { protocol, symbol, side } = input
    if (
      instrumentMarket(symbol) !== MarketKind.Equity ||
      input.bidMicros <= 0n ||
      input.askMicros < input.bidMicros ||
      BigInt(input.capitalMicros) <= 0n ||
      input.preallocationPlannedNotionalMicros <= 0n ||
      !Number.isInteger(input.maximumHoldingMinutes) ||
      input.maximumHoldingMinutes <= 0 ||
      !Number.isInteger(input.policyBaseHoldingMinutes) ||
      input.policyBaseHoldingMinutes <= 0
    ) {
      return yield* Result.fail(new JevContractError({ message: 'V60 entry economics inputs are invalid' }))
    }
    const entryAllowances = jevEntryPriceAllowances(protocol, symbol)
    const protocolMaxSymbolWeight = Math.min(protocol.maximumGrossWeight, protocol.maximumSymbolWeight)
    const maxWeightBps = BigInt(Math.round(protocolMaxSymbolWeight * 10_000))
    const capitalMicros = BigInt(input.capitalMicros)
    const feeSchedule = yield* equityFeeScheduleAt(protocol.executionModel, input.feeAt)
    const common = {
      schemaVersion: 'bayn.v60-entry-economics.v1' as const,
      quantityBasis: 'PREALLOCATION_ESTIMATE_NOT_FINAL_ALLOCATION' as const,
      preallocationPlannedNotionalMicros: input.preallocationPlannedNotionalMicros.toString(),
      protocolMaxSymbolWeight,
      feeSchedule: buildFeeScheduleSummary(feeSchedule, side),
      maximumHoldingMinutes: input.maximumHoldingMinutes,
      policyBaseHoldingMinutes: input.policyBaseHoldingMinutes,
      horizonTruncated: input.maximumHoldingMinutes < input.policyBaseHoldingMinutes,
      maximumEntryQuoteDriftBps: entryAllowances.quoteDriftBps,
      maximumEntryLimitSlippageBps: entryAllowances.limitSlippageBps,
      operatingCostCoverage: 'UNKNOWN' as const,
    }
    if (side === 'LONG') {
      const maximumAsk = jevMaximumEntryAskMicros(protocol, symbol, input.askMicros)
      const maximumEntryPrice = (yield* deriveExecutionIntentPricing({
        symbol,
        side: OrderSide.Buy,
        orderType: OrderType.Limit,
        timeInForce: cashSpotLimitTimeInForce(MarketKind.Equity),
        quantityAtoms: quantityScale,
        referencePriceMicros: maximumAsk,
        limitSlippageBps: BigInt(entryAllowances.limitSlippageBps),
      })).expectedExecutionPriceMicros
      if (maximumEntryPrice <= 0n) return null
      const plannedShares = input.preallocationPlannedNotionalMicros / maximumEntryPrice
      const maxWeightShares = (capitalMicros * maxWeightBps) / (10_000n * maximumEntryPrice)
      const preallocationShares = plannedShares < maxWeightShares ? plannedShares : maxWeightShares
      if (preallocationShares <= 0n) return null
      const quantityAtoms = preallocationShares * quantityScale
      const notionalMicros = preallocationShares * maximumEntryPrice
      const entryFees = yield* calculateSessionFees(
        [{ symbol, side: 'buy', quantityAtoms, notionalMicros }],
        protocol.executionModel,
        1_000_000n,
        cryptoMaximumTakerFeeBps,
        input.feeAt,
      )
      const acquisitionCostMicros = notionalMicros + entryFees.cashMicros
      const breakEvenBid = yield* jevBreakEvenExitBid({
        protocol,
        feeAt: input.feeAt,
        symbol,
        quantityAtoms,
        acquisitionCostMicros,
        upperBidMicros: maximumEntryPrice * 2n,
      })
      const breakEvenLimit = yield* jevBreakEvenExitLimitPrice({
        protocol,
        feeAt: input.feeAt,
        symbol,
        quantityAtoms,
        acquisitionCostMicros,
        upperLimitPriceMicros: maximumEntryPrice * 2n,
      })
      const exitAtBreakEven = yield* jevExitLimitValue({
        protocol,
        feeAt: input.feeAt,
        symbol,
        quantityAtoms,
        limitPriceMicros: breakEvenLimit,
      })
      return {
        ...common,
        side: 'LONG' as const,
        preallocationEstimatedQuantityAtoms: quantityAtoms.toString(),
        preallocationEstimatedShares: Number(preallocationShares),
        maximumEntryPriceMicros: maximumEntryPrice.toString(),
        maximumEntryPriceUsd: Number(maximumEntryPrice) / 1_000_000,
        acquisitionCostMicros: acquisitionCostMicros.toString(),
        estimatedEntryFeesUsd: Number(entryFees.totalMicros) / 1_000_000,
        estimatedExitFeesAtBreakEvenUsd: Number(exitAtBreakEven.feesMicros) / 1_000_000,
        estimatedRoundTripFeesUsd: Number(entryFees.totalMicros + exitAtBreakEven.feesMicros) / 1_000_000,
        holdingExitBreakEvenBidUsd: Number(breakEvenBid) / 1_000_000,
        holdingExitRequiredBidRiseBps:
          Number(((breakEvenBid - input.bidMicros) * 10_000_000n) / input.bidMicros) / 1000,
        takeProfitBreakEvenLimitUsd: Number(breakEvenLimit) / 1_000_000,
        takeProfitRequiredBidRiseBps:
          Number(((breakEvenLimit - input.bidMicros) * 10_000_000n) / input.bidMicros) / 1000,
      }
    }
    const minimumBid = quantizeInstrumentPriceMicros(
      symbol,
      (input.bidMicros * BigInt(10_000 - entryAllowances.quoteDriftBps) + 9_999n) / 10_000n,
      'DOWN',
    )
    const minimumEntryPrice = (yield* deriveExecutionIntentPricing({
      symbol,
      side: OrderSide.Sell,
      orderType: OrderType.Limit,
      timeInForce: cashSpotLimitTimeInForce(MarketKind.Equity),
      quantityAtoms: quantityScale,
      referencePriceMicros: minimumBid,
      limitSlippageBps: BigInt(entryAllowances.limitSlippageBps),
    })).expectedExecutionPriceMicros
    if (minimumEntryPrice <= 0n) return null
    const plannedShares = input.preallocationPlannedNotionalMicros / minimumEntryPrice
    const maxWeightShares = (capitalMicros * maxWeightBps) / (10_000n * minimumEntryPrice)
    // Match `isJevProtocolV56OrNewer` 4x intraday buying power / 150% Reg-T initial collateral cap.
    const sharesByCollateral = (capitalMicros * 8n) / (minimumEntryPrice * 3n)
    const grossCappedShares = plannedShares < maxWeightShares ? plannedShares : maxWeightShares
    const preallocationShares = grossCappedShares < sharesByCollateral ? grossCappedShares : sharesByCollateral
    if (preallocationShares <= 0n) return null
    const quantityAtoms = preallocationShares * quantityScale
    const notionalMicros = preallocationShares * minimumEntryPrice
    const entryFees = yield* calculateSessionFees(
      [{ symbol, side: 'sell', quantityAtoms, notionalMicros }],
      protocol.executionModel,
      1_000_000n,
      cryptoMaximumTakerFeeBps,
      input.feeAt,
    )
    const saleNetProceedsMicros = notionalMicros - entryFees.cashMicros
    if (saleNetProceedsMicros <= 0n) return null
    const initialCollateralMicros = (notionalMicros * 3n + 1n) / 2n
    const breakEvenAsk = yield* jevShortBreakEvenCoverAsk({
      protocol,
      feeAt: input.feeAt,
      symbol,
      quantityAtoms,
      saleNetProceedsMicros,
      upperAskMicros: minimumEntryPrice,
    })
    const breakEvenCoverLimit = yield* jevShortBreakEvenCoverLimitPrice({
      protocol,
      feeAt: input.feeAt,
      symbol,
      quantityAtoms,
      saleNetProceedsMicros,
      upperLimitPriceMicros: minimumEntryPrice,
    })
    const exitCoverFees = yield* jevShortCoverLimitCost({
      protocol,
      feeAt: input.feeAt,
      symbol,
      quantityAtoms,
      limitPriceMicros: breakEvenCoverLimit,
    })
    return {
      ...common,
      side: 'SHORT' as const,
      preallocationEstimatedQuantityAtoms: quantityAtoms.toString(),
      preallocationEstimatedShares: Number(preallocationShares),
      minimumEntryPriceMicros: minimumEntryPrice.toString(),
      minimumEntryPriceUsd: Number(minimumEntryPrice) / 1_000_000,
      saleNetProceedsMicros: saleNetProceedsMicros.toString(),
      initialCollateralMicros: initialCollateralMicros.toString(),
      estimatedEntryFeesUsd: Number(entryFees.totalMicros) / 1_000_000,
      estimatedExitFeesAtBreakEvenUsd: Number(exitCoverFees.feesMicros) / 1_000_000,
      estimatedRoundTripFeesUsd: Number(entryFees.totalMicros + exitCoverFees.feesMicros) / 1_000_000,
      holdingExitBreakEvenAskUsd: Number(breakEvenAsk) / 1_000_000,
      holdingExitRequiredAskDropBps: Number(((input.askMicros - breakEvenAsk) * 10_000_000n) / input.askMicros) / 1000,
      takeProfitBreakEvenCoverLimitUsd: Number(breakEvenCoverLimit) / 1_000_000,
      takeProfitRequiredAskDropBps:
        Number(((input.askMicros - breakEvenCoverLimit) * 10_000_000n) / input.askMicros) / 1000,
    }
  }).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'V60 entry economics could not be estimated', cause })),
  )

export type JevV60EntryEconomics = NonNullable<Result.Result.Success<ReturnType<typeof jevV60EntryEconomics>>>

export const buildV60EntryExecutionContext = (input: {
  readonly feeAt: string
  readonly protocol: JevProtocolMaterial
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly tag: string
  readonly stopBps: number
  readonly observedRanking: boolean
  readonly spreadAdmissionMode: V60SpreadAdmissionMode
  readonly effectiveHoldingMinutes: number
  readonly policyBaseHoldingMinutes: number
}) =>
  Result.gen(function* () {
    const tradeAnchoredPolicy = tradeAnchoredEntryPolicyForProtocol(input.protocol)
    const shortPolicy = shortLiquidityGatePolicyForProtocol(input.protocol)
    const feeSchedule = yield* equityFeeScheduleAt(input.protocol.executionModel, input.feeAt)
    const baselineFlatSpreadCapBps = tradeAnchoredPolicy.baselineFlatSpreadCapBps ?? 5
    const tradeAnchoredSpreadBypassEligible =
      isTradeAnchoredEntryPolicyV2(tradeAnchoredPolicy) &&
      tradeAnchoredPolicy.allowSpreadBypassOnActiveTape &&
      tradeAnchoredPolicy.megaCapAdvTierSymbols.includes(input.symbol) &&
      !tradeAnchoredPolicy.excludedSparseSymbols.includes(input.symbol)
    const tradeAnchoredMaxDisplayedIexSpreadBps = tradeAnchoredSpreadBypassEligible
      ? tradeAnchoredPolicy.maximumDisplayedIexSpreadBps
      : baselineFlatSpreadCapBps
    const observedRankingMaxSpreadBps =
      input.observedRanking && input.tag.startsWith('P2_') ? OBSERVED_P2_RANKING_CONFIG.maxObservedSpreadBps : null
    const effectiveMaximumEntrySpreadBps =
      observedRankingMaxSpreadBps !== null
        ? Math.min(tradeAnchoredMaxDisplayedIexSpreadBps, observedRankingMaxSpreadBps)
        : tradeAnchoredMaxDisplayedIexSpreadBps
    const shortLiquidityGateMode =
      input.side === 'LONG'
        ? ('NOT_APPLICABLE' as const)
        : shortPolicy !== undefined && isMegaCapShortLiquidityTierSymbol(input.symbol, shortPolicy)
          ? ('MEGA_CAP_TRADE_TAPE_PARTICIPATION' as const)
          : ('LEGACY_IEX_BID_DEPTH_90PCT' as const)
    return {
      schemaVersion: 'bayn.v60-entry-execution.v1' as const,
      side: input.side,
      orderType: 'LIMIT' as const,
      timeInForce: 'DAY' as const,
      extendedHours: false as const,
      protocolSizingPolicy: input.protocol.entrySizingPolicy,
      effectiveSizingModel: 'XENON_RISK_BUDGET_POST_JEV_ALLOCATION' as const,
      baselineFlatSpreadCapBps,
      tradeAnchoredSpreadBypassEligible,
      tradeAnchoredMaxDisplayedIexSpreadBps,
      observedRankingMaxSpreadBps,
      effectiveMaximumEntrySpreadBps,
      spreadAdmissionMode: input.spreadAdmissionMode,
      maximumEntryLimitOffsetBps: tradeAnchoredPolicy.maximumEntryLimitOffsetBps,
      stopBps: input.stopBps,
      protectiveStopLimitSlippageBps: protectiveStopLimitSlippageBps(input.protocol),
      shortLiquidityGateMode,
      feeSchedule: buildFeeScheduleSummary(feeSchedule, input.side),
      effectiveHoldingMinutes: input.effectiveHoldingMinutes,
      policyBaseHoldingMinutes: input.policyBaseHoldingMinutes,
      horizonTruncated: input.effectiveHoldingMinutes < input.policyBaseHoldingMinutes,
    }
  }).pipe(
    Result.mapError(
      (cause) => new JevContractError({ message: 'V60 entry execution context could not be derived', cause }),
    ),
  )

export type JevV60EntryExecutionContext = Result.Result.Success<ReturnType<typeof buildV60EntryExecutionContext>>
