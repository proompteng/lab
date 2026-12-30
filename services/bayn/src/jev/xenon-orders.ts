import { Result, Schema } from 'effect'

import { quantizeInstrumentPriceMicros } from '../broker/alpaca-price'
import { cryptoMaximumTakerFeeBps } from '../broker/crypto-fees'
import { equityClockSession } from '../equity-hours'
import { equityShortIsEligible, type EquityShortEligibility } from '../execution/equity-short'
import type { BaynFeatureFlags } from '../feature-flags/catalog'
import { canonicalHashV1Result } from '../hash'
import { compareIntradayInstants, intradayAgeNanos, millisecondsAsNanos } from '../market-data/intraday/time'
import type { StrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { isContinuousMarket, regularEquitySessionCloseAt, regularEquitySessions } from '../market-hours'
import { quantityFromNumber, quantityScale } from '../quantity'
import { calculateSessionFees } from '../strategy/execution-model/fees'
import { priceNumberToMicros } from '../strategy/execution-model/fixed-point'
import {
  notionalMicrosToUsd,
  type XenonPlannedEnterOrder,
  planXenonProtectiveBracket,
  scaleNotionalMicrosFloorToCents,
  usdToMicros,
} from '../strategy/xenon-intraday-core/signals'
import { AlphaGateSide, evaluateShortDisplayedBidDepthGate } from './alpha-gates'
import { JevContractError } from './contract'
import type { entryCapacity } from './entry-capacity'
import { jevExitLimitValue } from './liquidation-economics'
import { JevPurpose, type JevPortfolio } from './portfolio'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import type { JevProtocolMaterial } from './protocol'
import { isJevProtocolV60 } from './protocol-features'
import { jevProtocolDescriptor } from './protocol-registry'
import { resolveXenonRiskScaleSelection } from './protocol-schema'
import { isSideInPostStopCooldown, postStopCooldownWindowForProtocol } from './session-stop-cooldown'
import { shortCoverCostMicros } from './short-entry'
import { ShortFundedExitPlanSchema, type ShortFundedExitPlan } from './short-exit-plan'
import {
  defaultShortLiquidityGatePolicyV2,
  evaluateShortLiquidityGateV2,
  type ShortLiquidityGateDecision,
  type ShortLiquidityGatePolicyV2,
} from './short-liquidity-gate'
import { JevFundedExitPlanSchema, type JevFundedExitPlan } from './strategy-exit-plan'
import {
  evaluateTradeAnchoredEntryPrice,
  TradeAnchoredEntryRejectionReason,
  TradeAnchoredEntrySide,
  type TradeAnchoredEntryDecision,
  type TradeAnchoredEntryPolicyV2,
} from './trade-anchored-entry'
import { trailing5sTradeBucketForSymbol } from './trade-anchored-snapshot'
import {
  protectiveStopLimitSlippageBps,
  v58SafetyTakeProfitBps,
  v59XenonTradeAnchoredEntryPolicy,
  XENON_V59_GRACE_ANTI_CHASE_MAX_DRIFT_BPS,
  XENON_V59_TRADE_ANCHORED_ENTRY_OFFSET_BPS,
} from './v47-equity-policy'
import { cappedMicros, xenonPaperEntryLimits } from './xenon-capital'
import { originatingXenonDecisionMinute } from './xenon-signals'

export type XenonExecutionParityMode = 'v58_legacy' | 'v59_bundle_l1_l2t10_l3_g2'

export {
  v59XenonTradeAnchoredEntryPolicy,
  XENON_V59_GRACE_ANTI_CHASE_MAX_DRIFT_BPS,
  XENON_V59_TRADE_ANCHORED_ENTRY_OFFSET_BPS,
}

export interface XenonGraceAntiChaseDecision {
  readonly admitted: boolean
  readonly isGraceContinuation: boolean
  readonly adverseDriftBpsMicros: string | null
  readonly maxDriftBps: number
  readonly rejectionReason:
    | 'INVALID_GRACE_MINUTE_WINDOW'
    | 'MISSING_ORIGINATING_BAR_CLOSE'
    | 'INVALID_REFERENCE_PRICE'
    | 'GRACE_ANTI_CHASE_DRIFT_EXCEEDS_CAP'
    | null
}

export const isXenonPaperParityV2Protocol = (protocol: { readonly schemaVersion: string }): boolean => {
  const descriptor = jevProtocolDescriptor(protocol)
  return descriptor?.capabilities.xenonExecutionParityV2 === true && descriptor.sandboxOnly === true
}

export interface XenonFundingOptions {
  readonly executionParityMode?: XenonExecutionParityMode
  readonly minute?: number
  readonly originatingMinute?: number
  readonly originatingBarCloseMicros?: bigint
  readonly shortLiquidityGatePolicy?: ShortLiquidityGatePolicyV2
  readonly tradeAnchoredEntryPolicy?: TradeAnchoredEntryPolicyV2
  readonly graceAntiChaseMaxDriftBps?: number
  readonly featureFlags?: BaynFeatureFlags
  readonly remainingOpenRiskMicros?: bigint
  readonly buyingPowerMicros?: bigint
}

export type XenonFundingObservation = {
  readonly protocol: JevProtocolMaterial
  readonly snapshot: StrategyMarketSnapshot
  readonly portfolio?: JevPortfolio
  readonly equityShortEligibility?: Readonly<Record<string, EquityShortEligibility>>
}

export type FundedXenonEntry = {
  readonly symbol: string
  readonly weight: number
  readonly exitPlan: JevFundedExitPlan | ShortFundedExitPlan
  readonly shortLiquidityGateDecision?: ShortLiquidityGateDecision
  readonly tradeAnchoredEntryDecision?: TradeAnchoredEntryDecision
  readonly perOrderMaxShares?: bigint
}

export type ConservativeXenonEntryEconomics = {
  readonly quantityAtoms: bigint
  readonly notionalMicros: bigint
  readonly exposureNotionalMicros: bigint
  readonly entryFeeMicros: bigint
  readonly conservativeStopLossMicros: bigint
  readonly requiredBuyingPowerMicros: bigint
} & (
  | {
      readonly side: 'SHORT'
      readonly saleNetProceedsMicros: bigint
      readonly collateralMicros: bigint
      readonly stopCoverCostMicros: bigint
    }
  | {
      readonly side: 'LONG'
      readonly acquisitionCostMicros: bigint
      readonly stopExit: Result.Result.Success<ReturnType<typeof jevExitLimitValue>>
    }
)

export const conservativeXenonEntryEconomics = (input: {
  readonly protocol: JevProtocolMaterial
  readonly symbol: string
  readonly side: XenonPlannedEnterOrder['side']
  readonly feeAt: string
  readonly entryPriceMicros: bigint
  readonly exposurePriceMicros: bigint
  readonly stopLimitPriceMicros: bigint
  readonly shares: bigint
}) =>
  Result.gen(function* () {
    const short = input.side === 'SHORT'
    const quantityAtoms = input.shares * quantityScale
    const notionalMicros = input.shares * input.entryPriceMicros
    const exposureNotionalMicros = input.shares * input.exposurePriceMicros
    const entryFees = yield* calculateSessionFees(
      [{ symbol: input.symbol, side: short ? 'sell' : 'buy', quantityAtoms, notionalMicros }],
      input.protocol.executionModel,
      1_000_000n,
      cryptoMaximumTakerFeeBps,
      input.feeAt,
    )
    if (short) {
      const saleNetProceedsMicros = notionalMicros - entryFees.cashMicros
      const collateralMicros = (notionalMicros * 3n + 1n) / 2n
      const exposureCollateralMicros = (exposureNotionalMicros * 3n + 1n) / 2n
      const stopCoverCostMicrosValue = yield* shortCoverCostMicros({
        protocol: input.protocol,
        symbol: input.symbol,
        feeAt: input.feeAt,
        quantityAtoms,
        priceMicros: input.stopLimitPriceMicros,
      })
      const conservativeStopLossMicros =
        stopCoverCostMicrosValue > saleNetProceedsMicros ? stopCoverCostMicrosValue - saleNetProceedsMicros : 0n
      const requiredBuyingPowerMicros =
        (collateralMicros > exposureCollateralMicros ? collateralMicros : exposureCollateralMicros) +
        entryFees.cashMicros
      const result: ConservativeXenonEntryEconomics = {
        side: 'SHORT',
        quantityAtoms,
        notionalMicros,
        exposureNotionalMicros,
        entryFeeMicros: entryFees.cashMicros,
        conservativeStopLossMicros,
        requiredBuyingPowerMicros,
        saleNetProceedsMicros,
        collateralMicros,
        stopCoverCostMicros: stopCoverCostMicrosValue,
      }
      return result
    }
    const acquisitionCostMicros = notionalMicros + entryFees.cashMicros
    const stopExit = yield* jevExitLimitValue({
      protocol: input.protocol,
      symbol: input.symbol,
      feeAt: input.feeAt,
      quantityAtoms,
      limitPriceMicros: input.stopLimitPriceMicros,
    })
    const conservativeStopLossMicros =
      acquisitionCostMicros > stopExit.conservativeNetMicros
        ? acquisitionCostMicros - stopExit.conservativeNetMicros
        : 0n
    const exposureWithFeesMicros = exposureNotionalMicros + entryFees.cashMicros
    const requiredBuyingPowerMicros =
      acquisitionCostMicros > exposureWithFeesMicros ? acquisitionCostMicros : exposureWithFeesMicros
    const result: ConservativeXenonEntryEconomics = {
      side: 'LONG',
      quantityAtoms,
      notionalMicros,
      exposureNotionalMicros,
      entryFeeMicros: entryFees.cashMicros,
      conservativeStopLossMicros,
      requiredBuyingPowerMicros,
      acquisitionCostMicros,
      stopExit,
    }
    return result
  })

export const evaluateXenonGraceAntiChaseGuard = (input: {
  readonly side: XenonPlannedEnterOrder['side']
  readonly minute: number
  readonly originatingMinute: number
  readonly originatingBarCloseMicros: bigint | null | undefined
  readonly referencePriceMicros: bigint
  readonly maxDriftBps?: number
  readonly maxGraceMinutes?: number
}): XenonGraceAntiChaseDecision => {
  const maxDriftBps = input.maxDriftBps ?? XENON_V59_GRACE_ANTI_CHASE_MAX_DRIFT_BPS
  const maxGraceMinutes = input.maxGraceMinutes ?? 2
  if (
    !Number.isInteger(input.minute) ||
    !Number.isInteger(input.originatingMinute) ||
    input.minute < input.originatingMinute ||
    !Number.isInteger(maxGraceMinutes) ||
    maxGraceMinutes < 0 ||
    input.minute - input.originatingMinute > maxGraceMinutes ||
    !Number.isInteger(maxDriftBps) ||
    maxDriftBps < 0
  ) {
    return {
      admitted: false,
      isGraceContinuation: false,
      adverseDriftBpsMicros: null,
      maxDriftBps,
      rejectionReason: 'INVALID_GRACE_MINUTE_WINDOW',
    }
  }
  if (input.minute === input.originatingMinute) {
    return {
      admitted: true,
      isGraceContinuation: false,
      adverseDriftBpsMicros: '0',
      maxDriftBps,
      rejectionReason: null,
    }
  }
  const orig = input.originatingBarCloseMicros
  if (orig === undefined || orig === null || orig <= 0n) {
    return {
      admitted: false,
      isGraceContinuation: true,
      adverseDriftBpsMicros: null,
      maxDriftBps,
      rejectionReason: 'MISSING_ORIGINATING_BAR_CLOSE',
    }
  }
  const ref = input.referencePriceMicros
  if (ref <= 0n) {
    return {
      admitted: false,
      isGraceContinuation: true,
      adverseDriftBpsMicros: null,
      maxDriftBps,
      rejectionReason: 'INVALID_REFERENCE_PRICE',
    }
  }
  const adverse = input.side === 'LONG' ? (ref > orig ? ref - orig : 0n) : orig > ref ? orig - ref : 0n
  const adverseDriftBpsMicros = ((adverse * 10_000n * 1_000_000n) / orig).toString()
  const admitted = adverse * 10_000n <= orig * BigInt(maxDriftBps)
  return {
    admitted,
    isGraceContinuation: true,
    adverseDriftBpsMicros,
    maxDriftBps,
    rejectionReason: admitted ? null : 'GRACE_ANTI_CHASE_DRIFT_EXCEEDS_CAP',
  }
}

/** Shared pre-sizing price gate: a rejected quote must not take an observed P2 slot. */
export const priceXenonEntry = (input: {
  readonly protocol: JevProtocolMaterial
  readonly snapshot: StrategyMarketSnapshot
  readonly symbol: string
  readonly side: XenonPlannedEnterOrder['side']
  readonly stopBps: number
  readonly lastBar: StrategyMarketSnapshot['bars'][number]
  readonly originatingBarCloseMicros: bigint
  readonly minute: number
  readonly originatingMinute: number
  readonly options?:
    | Pick<XenonFundingOptions, 'shortLiquidityGatePolicy' | 'tradeAnchoredEntryPolicy' | 'graceAntiChaseMaxDriftBps'>
    | undefined
}) =>
  Result.gen(function* () {
    const { symbol, side, protocol, snapshot, lastBar, originatingBarCloseMicros, options } = input
    const quote = snapshot.latestQuotes[symbol]
    if (quote === undefined) return null
    const { observedAt } = snapshot.manifest
    const short = side === 'SHORT'
    const shortLiquidityGatePolicy = options?.shortLiquidityGatePolicy ?? defaultShortLiquidityGatePolicyV2
    const tradeAnchoredPolicy = options?.tradeAnchoredEntryPolicy ?? v59XenonTradeAnchoredEntryPolicy

    const bracket = planXenonProtectiveBracket({
      symbol,
      side,
      refPriceMicros: originatingBarCloseMicros,
      stopBps: input.stopBps,
      stopLimitSlippageBps: protectiveStopLimitSlippageBps(protocol),
      entryLimitSlippageBps: tradeAnchoredPolicy.maximumEntryLimitOffsetBps,
      safetyTakeProfitBps: v58SafetyTakeProfitBps,
    })
    if (bracket === null || bracket.safetyTakeProfitPriceMicros === null) return null
    const { stopPriceMicros, stopLimitPriceMicros, safetyTakeProfitPriceMicros: target } = bracket

    const bid = yield* priceNumberToMicros(quote.bidPrice, 'bid', 'DOWN')
    const ask = yield* priceNumberToMicros(quote.askPrice, 'ask', 'UP')
    const lastBarCloseMicros = usdToMicros(lastBar.close)
    const prior1mVolumeShares =
      Number.isFinite(lastBar.volume) && lastBar.volume > 0 ? BigInt(Math.floor(lastBar.volume)) : 0n
    let latestTrade: StrategyMarketSnapshot['trades'][number] | undefined
    for (const trade of snapshot.trades) {
      if (trade.symbol !== symbol) continue
      if (latestTrade === undefined || compareIntradayInstants(latestTrade.eventAt, trade.eventAt) <= 0)
        latestTrade = trade
    }
    const tradeMicros =
      latestTrade !== undefined ? yield* priceNumberToMicros(latestTrade.price, 'trade', 'NEAREST') : undefined
    const quoteAgeNanos = intradayAgeNanos(observedAt, quote.eventAt)
    const quoteFresh =
      quoteAgeNanos >= 0n &&
      quoteAgeNanos <= millisecondsAsNanos(tradeAnchoredPolicy.maximumQuoteAgeMs) &&
      (quote.ingestedAt === undefined ||
        (compareIntradayInstants(quote.ingestedAt, observedAt) <= 0 &&
          compareIntradayInstants(quote.ingestedAt, quote.eventAt) >= 0))
    const tightFreshQuoteConfirmed =
      quoteFresh &&
      bid > 0n &&
      ask >= bid &&
      quote.bidSize > 0 &&
      quote.askSize > 0 &&
      (ask - bid) * 20_000n <= BigInt(shortLiquidityGatePolicy.tightQuoteFallbackMaxSpreadBps) * (ask + bid)
    const tightFreshEntryQuoteConfirmed =
      quoteFresh &&
      bid > 0n &&
      ask >= bid &&
      quote.bidSize > 0 &&
      quote.askSize > 0 &&
      (ask - bid) * 20_000n <= BigInt(tradeAnchoredPolicy.baselineFlatSpreadCapBps) * (ask + bid)

    let entry: bigint | undefined
    let tradeAnchoredEntryDecision: TradeAnchoredEntryDecision | undefined
    let antiChaseReferenceMicros: bigint | undefined
    if (latestTrade !== undefined && tradeMicros !== undefined) {
      const trailing5sTradeBucket = yield* trailing5sTradeBucketForSymbol(snapshot, symbol)
      const decision = yield* Result.try({
        try: () =>
          evaluateTradeAnchoredEntryPrice({
            policy: tradeAnchoredPolicy,
            observation: {
              symbol,
              side: short ? TradeAnchoredEntrySide.Short : TradeAnchoredEntrySide.Long,
              feed: snapshot.manifest.feed,
              observedAt,
              quote: {
                bidPriceMicros: bid.toString(),
                askPriceMicros: ask.toString(),
                eventAt: quote.eventAt,
                ...(quote.ingestedAt === undefined ? {} : { ingestedAt: quote.ingestedAt }),
              },
              freshTrade: {
                priceMicros: tradeMicros.toString(),
                eventAt: latestTrade.eventAt,
                ...(latestTrade.ingestedAt === undefined ? {} : { ingestedAt: latestTrade.ingestedAt }),
              },
              completedBarClosePriceMicros: lastBarCloseMicros.toString(),
              prior1mVolumeShares: prior1mVolumeShares.toString(),
              ...(trailing5sTradeBucket === undefined ? {} : { trailing5sTradeBucket }),
              stopPriceMicros: stopPriceMicros.toString(),
              takeProfitPriceMicros: target.toString(),
            },
          }),
        catch: (cause) =>
          new JevContractError({ message: `Trade-anchored entry evaluation failed for ${symbol}`, cause }),
      })
      if (!decision.admitted || decision.entryLimitPriceMicros === null || decision.anchorPriceMicros === null) {
        if (
          short ||
          decision.rejectionReason !== TradeAnchoredEntryRejectionReason.StaleTrade ||
          !tightFreshEntryQuoteConfirmed ||
          snapshot.manifest.feed !== tradeAnchoredPolicy.feed
        ) {
          return null
        }
      } else {
        if (!decision.recoveredFromWideIexSpread && (quote.bidSize <= 0 || quote.askSize <= 0)) return null
        entry = BigInt(decision.entryLimitPriceMicros)
        antiChaseReferenceMicros =
          tradeAnchoredPolicy.clampTightQuoteToDisplayedTouch === false && !decision.recoveredFromWideIexSpread
            ? short
              ? bid
              : ask
            : BigInt(decision.anchorPriceMicros)
        tradeAnchoredEntryDecision = decision
      }
    }
    if (entry === undefined || antiChaseReferenceMicros === undefined) {
      if (
        !(short ? tightFreshQuoteConfirmed : tightFreshEntryQuoteConfirmed) ||
        snapshot.manifest.feed !== tradeAnchoredPolicy.feed
      )
        return null
      const offsetBps = BigInt(tradeAnchoredPolicy.maximumEntryLimitOffsetBps)
      const minStopBps = BigInt(tradeAnchoredPolicy.minimumEffectiveStopDistanceBps)
      if (short) {
        entry = quantizeInstrumentPriceMicros(symbol, (bid * (10_000n - offsetBps) + 9_999n) / 10_000n, 'UP')
        if (
          entry <= 0n ||
          entry >= stopPriceMicros ||
          bid >= stopPriceMicros ||
          entry <= target ||
          bid <= target ||
          (stopPriceMicros - entry) * 10_000n < minStopBps * entry ||
          (stopPriceMicros - bid) * 10_000n < minStopBps * bid
        )
          return null
        antiChaseReferenceMicros = bid
      } else {
        entry = quantizeInstrumentPriceMicros(symbol, (ask * (10_000n + offsetBps)) / 10_000n, 'DOWN')
        if (
          entry <= stopPriceMicros ||
          ask <= stopPriceMicros ||
          entry >= target ||
          ask >= target ||
          (entry - stopPriceMicros) * 10_000n < minStopBps * entry ||
          (ask - stopPriceMicros) * 10_000n < minStopBps * ask
        )
          return null
        antiChaseReferenceMicros = ask
      }
    }

    const validBracketOrdering = short
      ? target > 0n && target < entry && entry < stopPriceMicros && stopPriceMicros <= stopLimitPriceMicros
      : stopLimitPriceMicros > 0n &&
        stopLimitPriceMicros <= stopPriceMicros &&
        stopPriceMicros < entry &&
        entry < target
    if (!validBracketOrdering) return null

    const antiChase = evaluateXenonGraceAntiChaseGuard({
      side,
      minute: input.minute,
      originatingMinute: input.originatingMinute,
      originatingBarCloseMicros,
      referencePriceMicros: antiChaseReferenceMicros,
      ...(options?.graceAntiChaseMaxDriftBps === undefined ? {} : { maxDriftBps: options.graceAntiChaseMaxDriftBps }),
    })
    if (!antiChase.admitted) return null

    return {
      entry,
      stopPriceMicros,
      stopLimitPriceMicros,
      target,
      tradeAnchoredEntryDecision,
      bid,
      ask,
      prior1mVolumeShares,
      latestTrade,
      tradeMicros,
      lastBarCloseMicros,
      tightFreshQuoteConfirmed,
      shortLiquidityGatePolicy,
    }
  })

export type PricedXenonEntry = NonNullable<Result.Result.Success<ReturnType<typeof priceXenonEntry>>>

const BASKET_SCALE_DENOM = 1_000_000_000n
const CENT_MICROS_LOCAL = 10_000n
const absBigInt = (value: bigint): bigint => (value < 0n ? -value : value)
const minBigInt = (a: bigint, b: bigint): bigint => (a < b ? a : b)
const maxBigInt = (a: bigint, b: bigint): bigint => (a > b ? a : b)
const clampNonNegative = (value: bigint): bigint => (value > 0n ? value : 0n)

const sizeAndValidateV60XenonEntry = (input: {
  readonly observation: XenonFundingObservation
  readonly order: XenonPlannedEnterOrder
  readonly priced: PricedXenonEntry
  readonly availableShares: bigint
  readonly equity: bigint
  readonly checkShortBorrow: boolean
  readonly options?: XenonFundingOptions
}) =>
  Result.gen(function* () {
    const { observation, order, priced, availableShares, equity, checkShortBorrow, options } = input
    const { symbol, side } = order
    const { protocol, snapshot, portfolio } = observation
    const { observedAt, rangeEndAt } = snapshot.manifest
    const regularCloseAt = regularEquitySessionCloseAt(snapshot.manifest.calendar, snapshot.manifest.sessionDate)
    const quote = snapshot.latestQuotes[symbol]
    if (portfolio === undefined || quote === undefined || equity <= 0n) return null
    const account = portfolio.brokerState.account
    const short = side === 'SHORT'
    const {
      entry,
      stopLimitPriceMicros,
      bid,
      ask,
      prior1mVolumeShares,
      latestTrade,
      tradeMicros,
      lastBarCloseMicros,
      tightFreshQuoteConfirmed,
      shortLiquidityGatePolicy,
      tradeAnchoredEntryDecision,
    } = priced
    const requestedShares = order.notionalMicros / entry
    const maxSymbolWeightBps = BigInt(Math.round(protocol.maximumSymbolWeight * 10_000))
    const maxSymbolWeightShares = (equity * maxSymbolWeightBps) / (10_000n * entry)

    const riskScale = resolveXenonRiskScaleSelection(protocol, options?.featureFlags?.xenonTripleRisk)
    const tripleRisk = riskScale.targetScaleFactor === 3
    const paperLimits = xenonPaperEntryLimits(equity, tripleRisk)
    const perOrderRiskBudgetMicros = (equity * BigInt(riskScale.entryRiskBudgetBps)) / 10_000n
    const effectiveRiskBudgetMicros =
      options?.remainingOpenRiskMicros !== undefined && options.remainingOpenRiskMicros < perOrderRiskBudgetMicros
        ? options.remainingOpenRiskMicros
        : perOrderRiskBudgetMicros
    const effectiveBuyingPowerMicros = options?.buyingPowerMicros ?? BigInt(account.buyingPowerMicros)
    const effectiveMaxSymbolMicros = cappedMicros(
      paperLimits.maxOrderNotionalMicros,
      paperLimits.maxSymbolExposureMicros,
    )
    const recoveredWideQuote = tradeAnchoredEntryDecision?.recoveredFromWideIexSpread === true
    const exposurePriceMicros = recoveredWideQuote
      ? entry
      : short
        ? bid > entry
          ? bid
          : entry
        : ask > entry
          ? ask
          : entry
    const minimumBuyNotionalMicros = BigInt(protocol.executionModel.precision.minimumBuyNotionalMicros)
    const perSharePriceRisk = short ? stopLimitPriceMicros - entry : entry - stopLimitPriceMicros
    if (perSharePriceRisk <= 0n || effectiveRiskBudgetMicros <= 0n || effectiveBuyingPowerMicros <= 0n) return null

    const evalAtShares = (candidateShares: bigint) =>
      conservativeXenonEntryEconomics({
        protocol,
        symbol,
        side,
        feeAt: rangeEndAt,
        entryPriceMicros: entry,
        exposurePriceMicros,
        stopLimitPriceMicros,
        shares: candidateShares,
      })
    const meetsMinima = (econ: ConservativeXenonEntryEconomics): boolean =>
      econ.side === 'SHORT' ? econ.saleNetProceedsMicros > 0n : econ.notionalMicros >= minimumBuyNotionalMicros
    const maxSharesMatching = (upper: bigint, predicate: (econ: ConservativeXenonEntryEconomics) => boolean) =>
      Result.gen(function* () {
        if (upper <= 0n) return { shares: 0n, econ: undefined as ConservativeXenonEntryEconomics | undefined }
        const upperEcon = yield* evalAtShares(upper)
        if (predicate(upperEcon)) return { shares: upper, econ: upperEcon }
        let low = 0n
        let high = upper - 1n
        let bestShares = 0n
        let bestEcon: ConservativeXenonEntryEconomics | undefined
        while (low < high) {
          const mid = (low + high + 1n) / 2n
          const econ = yield* evalAtShares(mid)
          if (predicate(econ)) {
            low = mid
            bestShares = mid
            bestEcon = econ
          } else {
            high = mid - 1n
          }
        }
        return { shares: bestShares, econ: bestEcon }
      })

    const perOrderMaxExposureShares = effectiveMaxSymbolMicros / exposurePriceMicros
    let perOrderUpperShares = requestedShares < maxSymbolWeightShares ? requestedShares : maxSymbolWeightShares
    if (perOrderMaxExposureShares < perOrderUpperShares) perOrderUpperShares = perOrderMaxExposureShares
    const perOrderRiskUpperShares = perOrderRiskBudgetMicros / perSharePriceRisk
    if (perOrderRiskUpperShares < perOrderUpperShares) perOrderUpperShares = perOrderRiskUpperShares
    const perOrderFit = yield* maxSharesMatching(
      perOrderUpperShares,
      (econ) =>
        econ.conservativeStopLossMicros <= perOrderRiskBudgetMicros &&
        econ.exposureNotionalMicros <= effectiveMaxSymbolMicros,
    )
    if (perOrderFit.shares <= 0n || perOrderFit.econ === undefined || !meetsMinima(perOrderFit.econ)) return null
    const perOrderMaxShares = perOrderFit.shares

    let aggregateUpperShares = perOrderMaxShares < availableShares ? perOrderMaxShares : availableShares
    const aggRiskUpperShares = effectiveRiskBudgetMicros / perSharePriceRisk
    if (aggRiskUpperShares < aggregateUpperShares) aggregateUpperShares = aggRiskUpperShares
    let shares: bigint
    let finalizedEconomics: ConservativeXenonEntryEconomics
    if (
      aggregateUpperShares === perOrderMaxShares &&
      perOrderFit.econ.conservativeStopLossMicros <= effectiveRiskBudgetMicros &&
      perOrderFit.econ.requiredBuyingPowerMicros <= effectiveBuyingPowerMicros
    ) {
      shares = perOrderFit.shares
      finalizedEconomics = perOrderFit.econ
    } else {
      const aggregateFit = yield* maxSharesMatching(
        aggregateUpperShares,
        (econ) =>
          econ.conservativeStopLossMicros <= effectiveRiskBudgetMicros &&
          econ.requiredBuyingPowerMicros <= effectiveBuyingPowerMicros &&
          econ.exposureNotionalMicros <= effectiveMaxSymbolMicros,
      )
      if (aggregateFit.shares <= 0n || aggregateFit.econ === undefined || !meetsMinima(aggregateFit.econ)) return null
      shares = aggregateFit.shares
      finalizedEconomics = aggregateFit.econ
    }
    const quantityAtoms = shares * quantityScale
    let shortLiquidityGateDecision: ShortLiquidityGateDecision | undefined
    if (short) {
      if (equityClockSession(observedAt, regularCloseAt) !== 'regular') return null
      if (
        checkShortBorrow &&
        !equityShortIsEligible(observation.equityShortEligibility?.[symbol], account.accountId, symbol, observedAt)
      )
        return null
      const displayedBidQuantityAtoms = yield* quantityFromNumber(quote.bidSize)
      const plannedNotionalMicros = shares * entry
      shortLiquidityGateDecision = yield* Result.try({
        try: () =>
          evaluateShortLiquidityGateV2(
            {
              symbol,
              side: 'SHORT',
              plannedQuantityAtoms: quantityAtoms,
              plannedNotionalMicros,
              prior1mVolumeShares,
              displayedBidQuantityAtoms,
              observedAt,
              ...(latestTrade !== undefined && tradeMicros !== undefined
                ? {
                    freshTrade: {
                      priceMicros: tradeMicros.toString(),
                      eventAt: latestTrade.eventAt,
                      ...(latestTrade.ingestedAt === undefined ? {} : { ingestedAt: latestTrade.ingestedAt }),
                    },
                  }
                : {}),
              completedBarClosePriceMicros: lastBarCloseMicros,
              tightFreshQuoteConfirmed,
            },
            shortLiquidityGatePolicy,
          ),
        catch: (cause) =>
          new JevContractError({ message: `Short liquidity gate evaluation failed for ${symbol}`, cause }),
      })
      if (!shortLiquidityGateDecision.admitted) return null
    }
    return { shares, quantityAtoms, perOrderMaxShares, finalizedEconomics, shortLiquidityGateDecision }
  })

export const canFundV60ObservedOrder = (input: {
  readonly observation: XenonFundingObservation
  readonly order: XenonPlannedEnterOrder
  readonly priced: PricedXenonEntry
  readonly capacity: NonNullable<ReturnType<typeof entryCapacity>>
  readonly heldSummary: {
    readonly heldGrossMicros: bigint
    readonly heldNetMicros: bigint
    readonly maxBasketGrossMicros: bigint
  }
  readonly pinnedOrders?: readonly XenonPlannedEnterOrder[]
  readonly stage: 'preflight' | 'verified'
  readonly featureFlags?: BaynFeatureFlags
}): Result.Result<boolean, JevContractError> =>
  Result.gen(function* () {
    const { observation, order, priced, capacity, heldSummary, pinnedOrders, stage, featureFlags } = input
    const { symbol, side, bracketMicros, maxHoldMinutes } = order
    const { protocol, portfolio } = observation
    if (
      portfolio?.purpose !== JevPurpose.Entry ||
      maxHoldMinutes > protocol.maximumHoldingMinutes ||
      priced.stopPriceMicros !== bracketMicros.stopPriceMicros ||
      priced.stopLimitPriceMicros !== bracketMicros.stopLimitPriceMicros
    )
      return false
    const cluster = portfolioRiskClusterForSymbol(symbol)
    if (
      cluster !== undefined &&
      (capacity.heldClusterDirectionCounts.get(`${cluster}:${side}`) ?? 0) >=
        capacity.portfolioRiskPolicy.maxSameDirectionPerCluster
    )
      return false

    const { equityMicros, buyingPowerMicros, remainingOpenRiskMicros, perOrderRiskBudgetMicros } = capacity
    const { heldGrossMicros, heldNetMicros, maxBasketGrossMicros } = heldSummary
    const tripleRisk = resolveXenonRiskScaleSelection(protocol, featureFlags?.xenonTripleRisk).targetScaleFactor === 3
    const {
      maxGrossExposureMicros: effectiveMaxGrossMicros,
      maxNetExposureMicros: effectiveMaxNetMicros,
      maxSymbolExposureMicros: effectiveMaxSymbolMicros,
    } = xenonPaperEntryLimits(equityMicros, tripleRisk)
    const effectiveRemainingGrossMicros = clampNonNegative(effectiveMaxGrossMicros - heldGrossMicros)

    let heldCapPpb = BASKET_SCALE_DENOM
    if (pinnedOrders !== undefined && pinnedOrders.length > 0) {
      const positions = portfolio.brokerState.positions
      for (const pinned of pinnedOrders) {
        const pos = positions.find((p) => p.symbol === pinned.symbol)
        if (pos === undefined || pinned.notionalMicros <= 0n) continue
        const absQtyAtoms = absBigInt(BigInt(pos.quantityAtoms))
        if (absQtyAtoms === 0n) continue
        const avgEntryMicros = BigInt(pos.averageEntryPriceMicros)
        const fillNotionalMicros = (absQtyAtoms * avgEntryMicros) / quantityScale
        const heldWholeShares = absQtyAtoms / quantityScale
        const unitPriceMicros = maxBigInt(avgEntryMicros, pinned.bracketMicros.entryLimitPriceMicros)
        if (
          fillNotionalMicros < pinned.notionalMicros &&
          (heldWholeShares + 1n) * unitPriceMicros <= pinned.notionalMicros
        ) {
          heldCapPpb = minBigInt(heldCapPpb, (fillNotionalMicros * BASKET_SCALE_DENOM) / pinned.notionalMicros)
        }
      }
    }

    const computeUpperPpb = (rawGross: bigint, rawBp: bigint, rawNet: bigint, rawMaxLeg: bigint): bigint => {
      let upper = heldCapPpb
      if (rawGross > 0n) upper = minBigInt(upper, (effectiveRemainingGrossMicros * BASKET_SCALE_DENOM) / rawGross)
      if (rawBp > 0n) upper = minBigInt(upper, (clampNonNegative(buyingPowerMicros) * BASKET_SCALE_DENOM) / rawBp)
      if (rawNet > 0n)
        upper = minBigInt(upper, (clampNonNegative(effectiveMaxNetMicros - heldNetMicros) * BASKET_SCALE_DENOM) / rawNet)
      else if (rawNet < 0n)
        upper = minBigInt(
          upper,
          (clampNonNegative(effectiveMaxNetMicros + heldNetMicros) * BASKET_SCALE_DENOM) / -rawNet,
        )
      else if (absBigInt(heldNetMicros) > effectiveMaxNetMicros) upper = 0n
      if (rawMaxLeg > 0n) upper = minBigInt(upper, (effectiveMaxSymbolMicros * BASKET_SCALE_DENOM) / rawMaxLeg)
      return upper
    }

    const short = side === 'SHORT'
    const singleUpperPpb = computeUpperPpb(
      order.notionalMicros,
      short ? (order.notionalMicros * 3n + 1n) / 2n : order.notionalMicros,
      short ? -order.notionalMicros : order.notionalMicros,
      order.notionalMicros,
    )
    if (singleUpperPpb <= 0n) return false

    const availableShares = capacity.availableSharesFor(side, priced.entry, priced.stopLimitPriceMicros)
    const sizingOptions: XenonFundingOptions = {
      ...(featureFlags === undefined ? {} : { featureFlags }),
      remainingOpenRiskMicros,
      buyingPowerMicros,
    }
    const evalAtScale = (scalePpb: bigint) =>
      Result.gen(function* () {
        const scaledNotionalMicros =
          scalePpb === BASKET_SCALE_DENOM
            ? order.notionalMicros
            : scaleNotionalMicrosFloorToCents(order.notionalMicros, scalePpb, BASKET_SCALE_DENOM)
        if (scaledNotionalMicros <= 0n) return null
        const scaledOrder: XenonPlannedEnterOrder =
          scaledNotionalMicros === order.notionalMicros
            ? order
            : { ...order, notionalMicros: scaledNotionalMicros, notionalUsd: notionalMicrosToUsd(scaledNotionalMicros) }
        return yield* sizeAndValidateV60XenonEntry({
          observation,
          order: scaledOrder,
          priced,
          availableShares,
          equity: equityMicros,
          checkShortBorrow: stage === 'verified',
          options: sizingOptions,
        })
      })
    const fitsAggregate = (econ: ConservativeXenonEntryEconomics): boolean => {
      const signedEntry = short ? -econ.notionalMicros : econ.notionalMicros
      const signedExposure = short ? -econ.exposureNotionalMicros : econ.exposureNotionalMicros
      return (
        econ.exposureNotionalMicros <= effectiveMaxSymbolMicros &&
        heldGrossMicros + econ.exposureNotionalMicros <= effectiveMaxGrossMicros &&
        absBigInt(heldNetMicros + signedEntry) <= effectiveMaxNetMicros &&
        absBigInt(heldNetMicros + signedExposure) <= effectiveMaxNetMicros &&
        econ.requiredBuyingPowerMicros <= buyingPowerMicros &&
        econ.conservativeStopLossMicros <= remainingOpenRiskMicros &&
        econ.conservativeStopLossMicros <= perOrderRiskBudgetMicros
      )
    }
    const minimumBuyNotionalMicros = BigInt(protocol.executionModel.precision.minimumBuyNotionalMicros)
    const minOneSharePpb = (() => {
      if (order.notionalMicros <= 0n || priced.entry <= 0n) return null
      const minFloor = short ? priced.entry : maxBigInt(priced.entry, minimumBuyNotionalMicros)
      const neededNotional = ((minFloor + CENT_MICROS_LOCAL - 1n) / CENT_MICROS_LOCAL) * CENT_MICROS_LOCAL
      return (neededNotional * BASKET_SCALE_DENOM + order.notionalMicros - 1n) / order.notionalMicros
    })()
    const fitsSingleLegAtScale = (scalePpb: bigint) =>
      Result.gen(function* () {
        const sized = yield* evalAtScale(scalePpb)
        if (sized === null) return false
        if (fitsAggregate(sized.finalizedEconomics)) return true
        if (minOneSharePpb === null || minOneSharePpb >= scalePpb) return false
        const atMin = yield* evalAtScale(minOneSharePpb)
        return atMin !== null && fitsAggregate(atMin.finalizedEconomics)
      })

    if (yield* fitsSingleLegAtScale(singleUpperPpb)) return true
    if (short) {
      const basketGross = maxBigInt(order.notionalMicros, maxBasketGrossMicros)
      const minBasketUpperPpb = computeUpperPpb(
        basketGross,
        (basketGross * 3n + 1n) / 2n,
        -basketGross,
        order.notionalMicros,
      )
      if (minOneSharePpb !== null && minOneSharePpb <= singleUpperPpb) {
        const probeScalePpb = maxBigInt(minBasketUpperPpb, minOneSharePpb)
        if (probeScalePpb > 0n && probeScalePpb < singleUpperPpb) {
          return yield* fitsSingleLegAtScale(probeScalePpb)
        }
      }
    }
    return false
  }).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Could not evaluate V60 observed order funding', cause })),
  )

/** Bayn's PAPER bracket requires a take-profit leg even for time-based Xenon exits. */
export const fundXenonEntry = (
  observation: XenonFundingObservation,
  order: XenonPlannedEnterOrder,
  availableSharesFor: (
    side: XenonPlannedEnterOrder['side'],
    entryPriceMicros: bigint,
    stopLimitPriceMicros: bigint,
  ) => bigint,
  options?: XenonFundingOptions,
): Result.Result<FundedXenonEntry | null, JevContractError> =>
  Result.gen(function* () {
    const executionParityMode = options?.executionParityMode ?? 'v58_legacy'
    const { symbol, side, bracketMicros, maxHoldMinutes } = order
    const { protocol, snapshot, portfolio } = observation
    const { observedAt, rangeStartAt, rangeEndAt, snapshotId } = snapshot.manifest
    const regularCloseAt = regularEquitySessionCloseAt(snapshot.manifest.calendar, snapshot.manifest.sessionDate)
    const quote = snapshot.latestQuotes[symbol]
    if (
      portfolio?.purpose !== JevPurpose.Entry ||
      quote === undefined ||
      maxHoldMinutes > protocol.maximumHoldingMinutes ||
      isSideInPostStopCooldown(
        portfolio.sessionStoppedSides,
        symbol,
        side,
        postStopCooldownWindowForProtocol(protocol, observedAt),
      )
    )
      return null
    const lastBar = snapshot.bars.findLast(
      (bar) => bar.symbol === symbol && bar.final && Date.parse(bar.eventAt) === Date.parse(rangeEndAt) - 60_000,
    )
    if (lastBar === undefined) return null

    const account = portfolio.brokerState.account
    const equity = BigInt(account.equityMicros)
    const short = side === 'SHORT'

    let entry: bigint | undefined
    let stopPriceMicros: bigint
    let stopLimitPriceMicros: bigint
    let target: bigint
    let shares: bigint
    let quantityAtoms: bigint
    let shortLiquidityGateDecision: ShortLiquidityGateDecision | undefined
    let tradeAnchoredEntryDecision: TradeAnchoredEntryDecision | undefined
    let perOrderMaxShares: bigint | undefined
    let finalizedEconomics: ConservativeXenonEntryEconomics | undefined

    if (executionParityMode === 'v58_legacy') {
      const bracket = planXenonProtectiveBracket({
        symbol,
        side,
        refPriceMicros: usdToMicros(lastBar.close),
        stopBps: bracketMicros.stopDistanceBps,
        stopLimitSlippageBps: protectiveStopLimitSlippageBps(protocol),
        entryLimitSlippageBps: protocol.maximumEntryLimitSlippageBps,
        safetyTakeProfitBps: v58SafetyTakeProfitBps,
      })
      if (
        bracket === null ||
        bracket.safetyTakeProfitPriceMicros === null ||
        bracket.stopPriceMicros !== bracketMicros.stopPriceMicros ||
        bracket.stopLimitPriceMicros !== bracketMicros.stopLimitPriceMicros
      )
        return null
      entry = bracket.entryLimitPriceMicros
      stopPriceMicros = bracket.stopPriceMicros
      stopLimitPriceMicros = bracket.stopLimitPriceMicros
      target = bracket.safetyTakeProfitPriceMicros
      const availableShares = availableSharesFor(side, entry, stopLimitPriceMicros)
      const requestedShares = order.notionalMicros / entry
      const maxSymbolWeightBps = BigInt(Math.round(protocol.maximumSymbolWeight * 10_000))
      const maxSymbolWeightShares = equity > 0n && entry > 0n ? (equity * maxSymbolWeightBps) / (10_000n * entry) : 0n
      shares = requestedShares < availableShares ? requestedShares : availableShares
      if (maxSymbolWeightShares < shares) shares = maxSymbolWeightShares
      if (shares <= 0n || equity <= 0n) return null
      quantityAtoms = shares * quantityScale
      if (short) {
        if (
          equityClockSession(observedAt, regularCloseAt) !== 'regular' ||
          !equityShortIsEligible(observation.equityShortEligibility?.[symbol], account.accountId, symbol, observedAt)
        )
          return null
        const depth = evaluateShortDisplayedBidDepthGate({
          side: AlphaGateSide.Short,
          plannedTargetQuantityAtoms: quantityAtoms,
          displayedBidQuantityAtoms: yield* quantityFromNumber(quote.bidSize),
        })
        if (!depth.admitted) return null
      }
    } else {
      if (!Number.isFinite(lastBar.close) || lastBar.close <= 0) return null
      const derivedMinute = (Date.parse(rangeEndAt) - Date.parse(rangeStartAt)) / 60_000 - 1
      const effectiveMinute = options?.minute ?? derivedMinute
      const session = isContinuousMarket(snapshot.manifest.calendar)
        ? undefined
        : regularEquitySessions(snapshot.manifest.calendar).find((day) => day.date === snapshot.manifest.sessionDate)
      const totalMinutes =
        session === undefined ? undefined : (Date.parse(session.closeAt) - Date.parse(session.openAt)) / 60_000
      const effectiveOriginatingMinute =
        options?.originatingMinute ?? originatingXenonDecisionMinute(effectiveMinute, 2, protocol, totalMinutes)
      if (
        !Number.isInteger(effectiveMinute) ||
        effectiveOriginatingMinute === null ||
        !Number.isInteger(effectiveOriginatingMinute) ||
        effectiveMinute < effectiveOriginatingMinute
      )
        return null

      let originatingBarCloseMicros: bigint
      if (options?.originatingBarCloseMicros !== undefined) {
        if (options.originatingBarCloseMicros <= 0n) return null
        originatingBarCloseMicros = options.originatingBarCloseMicros
      } else if (effectiveMinute === effectiveOriginatingMinute) {
        originatingBarCloseMicros = usdToMicros(lastBar.close)
      } else {
        const originatingBar = snapshot.bars.findLast(
          (bar) =>
            bar.symbol === symbol &&
            bar.final &&
            Date.parse(bar.eventAt) === Date.parse(rangeStartAt) + effectiveOriginatingMinute * 60_000,
        )
        if (originatingBar === undefined || !Number.isFinite(originatingBar.close) || originatingBar.close <= 0)
          return null
        originatingBarCloseMicros = usdToMicros(originatingBar.close)
      }

      const priced = yield* priceXenonEntry({
        symbol,
        side,
        protocol,
        snapshot,
        lastBar,
        originatingBarCloseMicros,
        minute: effectiveMinute,
        originatingMinute: effectiveOriginatingMinute,
        stopBps: bracketMicros.stopDistanceBps,
        options,
      })
      if (
        priced === null ||
        priced.stopPriceMicros !== bracketMicros.stopPriceMicros ||
        priced.stopLimitPriceMicros !== bracketMicros.stopLimitPriceMicros
      )
        return null
      const {
        prior1mVolumeShares,
        latestTrade,
        tradeMicros,
        lastBarCloseMicros,
        tightFreshQuoteConfirmed,
        shortLiquidityGatePolicy,
      } = priced
      entry = priced.entry
      stopPriceMicros = priced.stopPriceMicros
      stopLimitPriceMicros = priced.stopLimitPriceMicros
      target = priced.target
      tradeAnchoredEntryDecision = priced.tradeAnchoredEntryDecision

      const availableShares = availableSharesFor(side, entry, stopLimitPriceMicros)
      const requestedShares = order.notionalMicros / entry
      const maxSymbolWeightBps = BigInt(Math.round(protocol.maximumSymbolWeight * 10_000))
      const maxSymbolWeightShares = equity > 0n && entry > 0n ? (equity * maxSymbolWeightBps) / (10_000n * entry) : 0n
      if (isJevProtocolV60(protocol)) {
        const v60 = yield* sizeAndValidateV60XenonEntry({
          observation,
          order,
          priced,
          availableShares,
          equity,
          checkShortBorrow: true,
          ...(options === undefined ? {} : { options }),
        })
        if (v60 === null) return null
        shares = v60.shares
        quantityAtoms = v60.quantityAtoms
        perOrderMaxShares = v60.perOrderMaxShares
        finalizedEconomics = v60.finalizedEconomics
        shortLiquidityGateDecision = v60.shortLiquidityGateDecision
      } else {
        shares = requestedShares < availableShares ? requestedShares : availableShares
        if (maxSymbolWeightShares < shares) shares = maxSymbolWeightShares
        if (shares <= 0n || equity <= 0n) return null
        quantityAtoms = shares * quantityScale
        if (short) {
          if (
            equityClockSession(observedAt, regularCloseAt) !== 'regular' ||
            !equityShortIsEligible(observation.equityShortEligibility?.[symbol], account.accountId, symbol, observedAt)
          )
            return null
          const displayedBidQuantityAtoms = yield* quantityFromNumber(quote.bidSize)
          const plannedNotionalMicros = shares * entry
          shortLiquidityGateDecision = yield* Result.try({
            try: () =>
              evaluateShortLiquidityGateV2(
                {
                  symbol,
                  side: 'SHORT',
                  plannedQuantityAtoms: quantityAtoms,
                  plannedNotionalMicros,
                  prior1mVolumeShares,
                  displayedBidQuantityAtoms,
                  observedAt,
                  ...(latestTrade !== undefined && tradeMicros !== undefined
                    ? {
                        freshTrade: {
                          priceMicros: tradeMicros.toString(),
                          eventAt: latestTrade.eventAt,
                          ...(latestTrade.ingestedAt === undefined ? {} : { ingestedAt: latestTrade.ingestedAt }),
                        },
                      }
                    : {}),
                  completedBarClosePriceMicros: lastBarCloseMicros,
                  tightFreshQuoteConfirmed,
                },
                shortLiquidityGatePolicy,
              ),
            catch: (cause) =>
              new JevContractError({ message: `Short liquidity gate evaluation failed for ${symbol}`, cause }),
          })
          if (!shortLiquidityGateDecision.admitted) return null
        }
      }
    }

    const notionalMicros = shares * entry
    const weight = Number((notionalMicros * 1_000_000_000n + equity - 1n) / equity) / 1_000_000_000
    const entryFeeMicros =
      finalizedEconomics !== undefined
        ? finalizedEconomics.entryFeeMicros
        : (yield* calculateSessionFees(
            [{ symbol, side: short ? 'sell' : 'buy', quantityAtoms, notionalMicros }],
            protocol.executionModel,
            1_000_000n,
            cryptoMaximumTakerFeeBps,
            rangeEndAt,
          )).cashMicros
    const terms = {
      symbol,
      source: { setup: 'XENON_V2D', tag: order.tag, targetBasis: 'PROTECTIVE_BRACKET' },
      sourceStartAt: rangeStartAt,
      sourceEndAt: rangeEndAt,
      maximumHoldingMinutes: maxHoldMinutes,
      stopPriceMicros: stopPriceMicros.toString(),
      stopLimitPriceMicros: stopLimitPriceMicros.toString(),
      profitLimitPriceMicros: target.toString(),
      rule: 'source-anchored-complete-plan',
    } as const
    const maximumQuantityAtoms = quantityAtoms.toString()
    const proposalId = yield* canonicalHashV1Result({
      ...terms,
      snapshotId,
      side,
      entry: entry.toString(),
      maximumQuantityAtoms,
      protocol: protocol.schemaVersion,
    })
    const economics = { protocol, symbol, feeAt: rangeEndAt, quantityAtoms }
    if (short) {
      const proceeds =
        finalizedEconomics?.side === 'SHORT'
          ? finalizedEconomics.saleNetProceedsMicros
          : notionalMicros - entryFeeMicros
      const collateral =
        finalizedEconomics?.side === 'SHORT' ? finalizedEconomics.collateralMicros : (notionalMicros * 3n + 1n) / 2n
      const stopCost =
        finalizedEconomics?.side === 'SHORT'
          ? finalizedEconomics.stopCoverCostMicros
          : yield* shortCoverCostMicros({ ...economics, priceMicros: stopLimitPriceMicros })
      const profitCost = yield* shortCoverCostMicros({ ...economics, priceMicros: target })
      const exitPlan = yield* Schema.decodeUnknownResult(ShortFundedExitPlanSchema)({
        schemaVersion: 'bayn.jev-short-funded-exit-plan.v1',
        levels: {
          ...terms,
          proposalId,
          schemaVersion: 'bayn.jev-short-strategy-exit-plan.v1',
          positionSide: 'SHORT',
          minimumEntryPriceMicros: entry.toString(),
        },
        maximumQuantityAtoms,
        saleNetProceedsMicros: proceeds.toString(),
        collateralMicros: collateral.toString(),
        estimatedStopPnlMicros: (proceeds - stopCost).toString(),
        estimatedTargetPnlMicros: (proceeds - profitCost).toString(),
      })
      return {
        symbol,
        weight: -weight,
        exitPlan,
        ...(shortLiquidityGateDecision === undefined ? {} : { shortLiquidityGateDecision }),
        ...(tradeAnchoredEntryDecision === undefined ? {} : { tradeAnchoredEntryDecision }),
        ...(perOrderMaxShares === undefined ? {} : { perOrderMaxShares }),
      }
    }
    const acquisitionCostMicros =
      finalizedEconomics?.side === 'LONG' ? finalizedEconomics.acquisitionCostMicros : notionalMicros + entryFeeMicros
    const stop =
      finalizedEconomics?.side === 'LONG'
        ? finalizedEconomics.stopExit
        : yield* jevExitLimitValue({ ...economics, limitPriceMicros: stopLimitPriceMicros })
    const profit = yield* jevExitLimitValue({ ...economics, limitPriceMicros: target })
    const exitPlan = yield* Schema.decodeUnknownResult(JevFundedExitPlanSchema)({
      schemaVersion: 'bayn.jev-funded-exit-plan.v4',
      levels: {
        ...terms,
        proposalId,
        schemaVersion: 'bayn.jev-strategy-exit-plan.v4',
        maximumEntryPriceMicros: entry.toString(),
      },
      maximumQuantityAtoms,
      acquisitionCostMicros: acquisitionCostMicros.toString(),
      estimatedStopNetMicros: stop.conservativeNetMicros.toString(),
      estimatedTargetNetMicros: profit.conservativeNetMicros.toString(),
    })
    return {
      symbol,
      weight,
      exitPlan,
      ...(tradeAnchoredEntryDecision === undefined ? {} : { tradeAnchoredEntryDecision }),
      ...(perOrderMaxShares === undefined ? {} : { perOrderMaxShares }),
    }
  }).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Could not fund Xenon protective bracket', cause })),
  )
