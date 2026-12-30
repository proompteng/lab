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
import { effectiveXenonHoldMinutes } from '../strategy/xenon-intraday-core/policy'
import {
  CENT_MICROS,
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
  isMegaCapShortLiquidityTierSymbol,
  maxShortSharesForAdvCap,
  maxShortSharesForMegaCapLiquidity,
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
import { isV60PaperXenonProtocol } from './xenon-rolling-flags'
import {
  conservativeXenonExposurePriceMicros,
  maxExecutableV60Shares,
  type ConservativeXenonEntryEconomics,
} from './xenon-economics'
import { displayedExecutableTouchQuantityAtoms, originatingXenonDecisionMinute } from './xenon-signals'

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
  readonly deferObservedP2TouchSizeCheck?: boolean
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
  readonly touchPriceMicros?: bigint
  readonly conservativeEconomics?: ConservativeXenonEntryEconomics
}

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

    const isV60 = isJevProtocolV60(protocol)
    const offsetBps = BigInt(tradeAnchoredPolicy.maximumEntryLimitOffsetBps)
    const quoteLimit = () =>
      short
        ? quantizeInstrumentPriceMicros(symbol, (bid * (10_000n - offsetBps) + 9_999n) / 10_000n, 'UP')
        : quantizeInstrumentPriceMicros(symbol, (ask * (10_000n + offsetBps)) / 10_000n, 'DOWN')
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
        if ((isV60 || !decision.recoveredFromWideIexSpread) && (quote.bidSize <= 0 || quote.askSize <= 0)) return null
        entry = BigInt(decision.entryLimitPriceMicros)
        if (isV60 && !decision.recoveredFromWideIexSpread) {
          if (!quoteFresh) return null
          const touch = quantizeInstrumentPriceMicros(symbol, short ? bid : ask, short ? 'DOWN' : 'UP')
          if (touch <= 0n || (!decision.clampedToDisplayedQuote && (short ? touch < entry : touch > entry))) return null
          const minStopBps = BigInt(tradeAnchoredPolicy.minimumEffectiveStopDistanceBps)
          const stopDistance = short ? stopPriceMicros - touch : touch - stopPriceMicros
          if (stopDistance * 10_000n < minStopBps * touch || (short ? ask >= stopPriceMicros : bid <= stopPriceMicros))
            return null
          // A small pullback can leave the last print just outside the spread. Retain only
          // the overlap of the trade and quote limits. A displaced print cannot buy room.
          const cap = quoteLimit()
          const anchor = BigInt(decision.anchorPriceMicros)
          const outside = short ? anchor < cap || cap > touch : anchor > cap || cap < touch
          if (decision.clampedToDisplayedQuote || outside) entry = touch
          else if (short ? entry < cap : entry > cap) entry = cap
          antiChaseReferenceMicros = touch
        } else {
          antiChaseReferenceMicros =
            tradeAnchoredPolicy.clampTightQuoteToDisplayedTouch === false && !decision.recoveredFromWideIexSpread
              ? short
                ? bid
                : ask
              : BigInt(decision.anchorPriceMicros)
        }
        tradeAnchoredEntryDecision = decision
      }
    }
    if (entry === undefined || antiChaseReferenceMicros === undefined) {
      if (
        !(short ? tightFreshQuoteConfirmed : tightFreshEntryQuoteConfirmed) ||
        snapshot.manifest.feed !== tradeAnchoredPolicy.feed
      )
        return null
      const minStopBps = BigInt(tradeAnchoredPolicy.minimumEffectiveStopDistanceBps)
      if (short) {
        entry = quoteLimit()
        if (
          entry <= 0n ||
          entry >= stopPriceMicros ||
          bid >= stopPriceMicros ||
          (isV60 && ask >= stopPriceMicros) ||
          entry <= target ||
          bid <= target ||
          (stopPriceMicros - entry) * 10_000n < minStopBps * entry ||
          (stopPriceMicros - bid) * 10_000n < minStopBps * bid
        )
          return null
        antiChaseReferenceMicros = bid
      } else {
        entry = quoteLimit()
        if (
          entry <= stopPriceMicros ||
          ask <= stopPriceMicros ||
          (isV60 && bid <= stopPriceMicros) ||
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
const absBigInt = (value: bigint): bigint => (value < 0n ? -value : value)
const minBigInt = (a: bigint, b: bigint): bigint => (a < b ? a : b)
const maxBigInt = (a: bigint, b: bigint): bigint => (a > b ? a : b)

type V60TargetEconomics =
  | { readonly side: 'SHORT'; readonly profitCostMicros: bigint }
  | { readonly side: 'LONG'; readonly profitExit: Result.Result.Success<ReturnType<typeof jevExitLimitValue>> }

export const v60HeldP2ScaleCapPpb = (input: {
  readonly protocol: JevProtocolMaterial
  readonly feeAt: string
  readonly equityMicros: bigint
  readonly maxSymbolExposureMicros: bigint
  readonly perOrderRiskBudgetMicros: bigint
  readonly positions: readonly NonNullable<XenonFundingObservation['portfolio']>['brokerState']['positions'][number][]
  readonly heldOrders: readonly XenonPlannedEnterOrder[]
  readonly useExecutableRiskCap: boolean
}) =>
  Result.gen(function* () {
    const heldPositionBySymbol = new Map<string, (typeof input.positions)[number]>()
    for (const position of input.positions) {
      if (BigInt(position.quantityAtoms) !== 0n) heldPositionBySymbol.set(position.symbol, position)
    }
    let heldCapPpb = BASKET_SCALE_DENOM
    for (const order of input.heldOrders) {
      const pos = heldPositionBySymbol.get(order.symbol)
      if (pos === undefined || order.notionalMicros <= 0n) continue
      const absQtyAtoms = absBigInt(BigInt(pos.quantityAtoms))
      if (absQtyAtoms === 0n) continue
      const avgEntryMicros = BigInt(pos.averageEntryPriceMicros)
      const fillNotionalMicros = (absQtyAtoms * avgEntryMicros) / quantityScale
      const heldWholeShares = absQtyAtoms / quantityScale
      const unitPriceMicros = maxBigInt(avgEntryMicros, order.bracketMicros.entryLimitPriceMicros)
      let effectiveTargetMicros = order.notionalMicros
      if (input.useExecutableRiskCap && unitPriceMicros > 0n) {
        const heldEntryPriceMicros =
          order.side === 'SHORT'
            ? minBigInt(avgEntryMicros, order.bracketMicros.entryLimitPriceMicros)
            : maxBigInt(avgEntryMicros, order.bracketMicros.entryLimitPriceMicros)
        const heldExposurePriceMicros = maxBigInt(avgEntryMicros, order.bracketMicros.entryLimitPriceMicros)
        const nominalWholeShares = heldEntryPriceMicros > 0n ? order.notionalMicros / heldEntryPriceMicros : 0n
        const maxSymbolWeightBps = BigInt(Math.round(input.protocol.maximumSymbolWeight * 10_000))
        const maxSymbolWeightShares =
          input.equityMicros > 0n && heldEntryPriceMicros > 0n
            ? (input.equityMicros * maxSymbolWeightBps) / (10_000n * heldEntryPriceMicros)
            : 0n
        const heldUpperShares = minBigInt(nominalWholeShares, maxSymbolWeightShares)
        const execFit = yield* maxExecutableV60Shares({
          protocol: input.protocol,
          symbol: order.symbol,
          side: order.side,
          feeAt: input.feeAt,
          entryPriceMicros: heldEntryPriceMicros,
          exposurePriceMicros: heldExposurePriceMicros,
          stopLimitPriceMicros: order.bracketMicros.stopLimitPriceMicros,
          upperShares: heldUpperShares,
          maxSymbolExposureMicros: input.maxSymbolExposureMicros,
          riskBudgetMicros: input.perOrderRiskBudgetMicros,
        })
        if (execFit.shares > 0n && heldWholeShares >= execFit.shares) continue
        if (execFit.shares < nominalWholeShares) {
          effectiveTargetMicros = minBigInt(order.notionalMicros, execFit.shares * unitPriceMicros)
        }
      }
      if (
        effectiveTargetMicros > 0n &&
        fillNotionalMicros < effectiveTargetMicros &&
        (heldWholeShares + 1n) * unitPriceMicros <= effectiveTargetMicros
      ) {
        heldCapPpb = minBigInt(heldCapPpb, (fillNotionalMicros * BASKET_SCALE_DENOM) / effectiveTargetMicros)
      }
    }
    return heldCapPpb
  })

const sizeAndValidateV60XenonEntry = (input: {
  readonly observation: XenonFundingObservation
  readonly order: XenonPlannedEnterOrder
  readonly priced: PricedXenonEntry
  readonly availableSharesFor: (
    side: XenonPlannedEnterOrder['side'],
    entryPriceMicros: bigint,
    stopLimitPriceMicros: bigint,
    exposurePriceMicros?: bigint,
  ) => bigint
  readonly equity: bigint
  readonly checkShortBorrow: boolean
  readonly options?: XenonFundingOptions
}) =>
  Result.gen(function* () {
    const { observation, order, priced, availableSharesFor, equity, checkShortBorrow, options } = input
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
      target,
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
    const perOrderRiskBudgetMicros = paperLimits.maxOrderRiskMicros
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
    const exposurePriceMicros = conservativeXenonExposurePriceMicros({
      side,
      entryPriceMicros: entry,
      bidMicros: bid,
      askMicros: ask,
      recoveredWideQuote,
    })
    const minimumBuyNotionalMicros = BigInt(protocol.executionModel.precision.minimumBuyNotionalMicros)
    const perSharePriceRisk = short ? stopLimitPriceMicros - entry : entry - stopLimitPriceMicros
    const availableShares = availableSharesFor(side, entry, stopLimitPriceMicros, exposurePriceMicros)
    if (
      perSharePriceRisk <= 0n ||
      effectiveRiskBudgetMicros <= 0n ||
      effectiveBuyingPowerMicros <= 0n ||
      availableShares <= 0n
    )
      return null

    let displayedBidQuantityAtoms: bigint | undefined
    const isObservedP2 =
      isV60PaperXenonProtocol(protocol) &&
      options?.featureFlags?.xenonObservedRanking === true &&
      order.tag.startsWith('P2_MID')
    const isF3W1aShort = short && order.tag === 'F3_W1A_S'
    const effectiveMaxSymbolWeightShares = isF3W1aShort
      ? exposurePriceMicros > 0n
        ? (equity * maxSymbolWeightBps) / (10_000n * exposurePriceMicros)
        : 0n
      : maxSymbolWeightShares
    let perOrderUpperShares =
      requestedShares < effectiveMaxSymbolWeightShares ? requestedShares : effectiveMaxSymbolWeightShares
    if (short && order.tag.startsWith('P2_MID')) {
      if (isMegaCapShortLiquidityTierSymbol(symbol, shortLiquidityGatePolicy)) {
        const shortLiquidityMaxShares = maxShortSharesForMegaCapLiquidity({
          symbol,
          entryPriceMicros: entry,
          prior1mVolumeShares,
          policy: shortLiquidityGatePolicy,
        })
        if (shortLiquidityMaxShares < perOrderUpperShares) perOrderUpperShares = shortLiquidityMaxShares
      } else if (!isObservedP2) {
        displayedBidQuantityAtoms = yield* quantityFromNumber(quote.bidSize)
        const shortLiquidityMaxShares = displayedBidQuantityAtoms / quantityScale
        if (shortLiquidityMaxShares < perOrderUpperShares) perOrderUpperShares = shortLiquidityMaxShares
      }
    } else if (isF3W1aShort) {
      let shortLiquidityMaxShares: bigint
      if (isMegaCapShortLiquidityTierSymbol(symbol, shortLiquidityGatePolicy)) {
        const entryAdvVolCap = maxShortSharesForMegaCapLiquidity({
          symbol,
          entryPriceMicros: entry,
          prior1mVolumeShares,
          policy: shortLiquidityGatePolicy,
        })
        const expAdvCap = maxShortSharesForAdvCap(symbol, exposurePriceMicros, shortLiquidityGatePolicy) ?? 0n
        shortLiquidityMaxShares = entryAdvVolCap < expAdvCap ? entryAdvVolCap : expAdvCap
      } else {
        displayedBidQuantityAtoms = yield* quantityFromNumber(quote.bidSize)
        shortLiquidityMaxShares = displayedBidQuantityAtoms / quantityScale
      }
      if (shortLiquidityMaxShares <= 0n) return null
      if (shortLiquidityMaxShares < perOrderUpperShares) perOrderUpperShares = shortLiquidityMaxShares
    }
    const touchPriceMicros = recoveredWideQuote
      ? entry
      : short
        ? exposurePriceMicros
        : ask > 0n && ask < entry
          ? ask
          : entry
    const perOrderFit = yield* maxExecutableV60Shares({
      protocol,
      symbol,
      side,
      feeAt: rangeEndAt,
      entryPriceMicros: entry,
      exposurePriceMicros,
      stopLimitPriceMicros,
      upperShares: perOrderUpperShares,
      maxSymbolExposureMicros: effectiveMaxSymbolMicros,
      riskBudgetMicros: perOrderRiskBudgetMicros,
      minimumBuyNotionalMicros,
    })
    if (perOrderFit.shares <= 0n || perOrderFit.econ === undefined) return null
    const perOrderMaxShares = perOrderFit.shares

    const aggregateUpperShares = perOrderMaxShares < availableShares ? perOrderMaxShares : availableShares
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
      const aggregateFit = yield* maxExecutableV60Shares({
        protocol,
        symbol,
        side,
        feeAt: rangeEndAt,
        entryPriceMicros: entry,
        exposurePriceMicros,
        stopLimitPriceMicros,
        upperShares: aggregateUpperShares,
        maxSymbolExposureMicros: effectiveMaxSymbolMicros,
        riskBudgetMicros: effectiveRiskBudgetMicros,
        buyingPowerMicros: effectiveBuyingPowerMicros,
        minimumBuyNotionalMicros,
      })
      if (aggregateFit.shares <= 0n || aggregateFit.econ === undefined) return null
      shares = aggregateFit.shares
      finalizedEconomics = aggregateFit.econ
    }

    const quantityAtoms = finalizedEconomics.quantityAtoms
    if (isObservedP2 && options?.deferObservedP2TouchSizeCheck !== true) {
      const displayedTouchAtoms = yield* displayedExecutableTouchQuantityAtoms(side, quote)
      if (short) displayedBidQuantityAtoms = displayedTouchAtoms
      if (displayedTouchAtoms < quantityAtoms) return null
    }
    let shortLiquidityGateDecision: ShortLiquidityGateDecision | undefined
    if (short) {
      if (equityClockSession(observedAt, regularCloseAt) !== 'regular') return null
      if (
        checkShortBorrow &&
        !equityShortIsEligible(observation.equityShortEligibility?.[symbol], account.accountId, symbol, observedAt)
      )
        return null
      const resolvedDisplayedBidQuantityAtoms = displayedBidQuantityAtoms ?? (yield* quantityFromNumber(quote.bidSize))
      shortLiquidityGateDecision = yield* Result.try({
        try: () =>
          evaluateShortLiquidityGateV2(
            {
              symbol,
              side: 'SHORT',
              plannedQuantityAtoms: quantityAtoms,
              plannedNotionalMicros: finalizedEconomics.notionalMicros,
              prior1mVolumeShares,
              displayedBidQuantityAtoms: resolvedDisplayedBidQuantityAtoms,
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

    const economics = { protocol, symbol, feeAt: rangeEndAt, quantityAtoms }
    let targetEconomics: V60TargetEconomics
    if (finalizedEconomics.side === 'SHORT') {
      const profitCostMicros = yield* shortCoverCostMicros({ ...economics, priceMicros: target })
      if (
        finalizedEconomics.saleNetProceedsMicros >= finalizedEconomics.stopCoverCostMicros ||
        finalizedEconomics.saleNetProceedsMicros <= profitCostMicros
      )
        return null
      targetEconomics = { side: 'SHORT', profitCostMicros }
    } else {
      const profitExit = yield* jevExitLimitValue({ ...economics, limitPriceMicros: target })
      if (
        finalizedEconomics.stopExit.conservativeNetMicros >= finalizedEconomics.acquisitionCostMicros ||
        profitExit.conservativeNetMicros <= finalizedEconomics.acquisitionCostMicros
      )
        return null
      targetEconomics = { side: 'LONG', profitExit }
    }

    return {
      shares,
      quantityAtoms,
      perOrderMaxShares,
      touchPriceMicros,
      finalizedEconomics,
      shortLiquidityGateDecision,
      targetEconomics,
    }
  })

export const canFundV60ObservedOrder = (input: {
  readonly observation: XenonFundingObservation
  readonly order: XenonPlannedEnterOrder
  readonly priced: PricedXenonEntry
  readonly capacity: NonNullable<ReturnType<typeof entryCapacity>>
  readonly pinnedOrders?: readonly XenonPlannedEnterOrder[]
  readonly stage: 'preflight' | 'verified'
  readonly featureFlags?: BaynFeatureFlags
  readonly deferObservedP2TouchSizeCheck?: boolean
}): Result.Result<boolean, JevContractError> =>
  Result.gen(function* () {
    const { observation, order, priced, capacity, pinnedOrders, stage, featureFlags, deferObservedP2TouchSizeCheck } =
      input
    const { symbol, side, bracketMicros, maxHoldMinutes } = order
    const { protocol, snapshot, portfolio } = observation
    if (
      portfolio?.purpose !== JevPurpose.Entry ||
      maxHoldMinutes > protocol.maximumHoldingMinutes ||
      priced.stopPriceMicros !== bracketMicros.stopPriceMicros ||
      priced.stopLimitPriceMicros !== bracketMicros.stopLimitPriceMicros ||
      capacity.heldSymbols.size + 1 > protocol.maximumPositions
    )
      return false
    const cluster = portfolioRiskClusterForSymbol(symbol)
    if (
      cluster !== undefined &&
      (capacity.heldClusterDirectionCounts.get(`${cluster}:${side}`) ?? 0) >=
        capacity.portfolioRiskPolicy.maxSameDirectionPerCluster
    )
      return false

    const {
      equityMicros,
      buyingPowerMicros,
      heldNetMicros,
      maxPortfolioNetMicros,
      remainingGrossMicros,
      remainingOpenRiskMicros,
      perOrderRiskBudgetMicros,
    } = capacity
    const maxSymbolMicros = capacity.maxSymbolExposureMicros ?? capacity.maxPortfolioGrossMicros
    const heldCapPpb =
      pinnedOrders !== undefined && pinnedOrders.length > 0
        ? yield* v60HeldP2ScaleCapPpb({
            protocol,
            feeAt: snapshot.manifest.rangeEndAt,
            equityMicros,
            maxSymbolExposureMicros: maxSymbolMicros,
            perOrderRiskBudgetMicros,
            positions: portfolio.brokerState.positions,
            heldOrders: pinnedOrders,
            useExecutableRiskCap: true,
          })
        : BASKET_SCALE_DENOM
    if (heldCapPpb <= 0n) return false

    const scaledNotionalMicros =
      heldCapPpb === BASKET_SCALE_DENOM
        ? order.notionalMicros
        : scaleNotionalMicrosFloorToCents(order.notionalMicros, heldCapPpb, BASKET_SCALE_DENOM)
    if (scaledNotionalMicros <= 0n) return false
    const scaledOrder: XenonPlannedEnterOrder =
      scaledNotionalMicros === order.notionalMicros
        ? order
        : { ...order, notionalMicros: scaledNotionalMicros, notionalUsd: notionalMicrosToUsd(scaledNotionalMicros) }
    const sized = yield* sizeAndValidateV60XenonEntry({
      observation,
      order: scaledOrder,
      priced,
      availableSharesFor: capacity.availableSharesFor,
      equity: equityMicros,
      checkShortBorrow: stage === 'verified',
      options: {
        ...(featureFlags === undefined ? {} : { featureFlags }),
        remainingOpenRiskMicros,
        buyingPowerMicros,
        ...(deferObservedP2TouchSizeCheck === undefined ? {} : { deferObservedP2TouchSizeCheck }),
      },
    })
    if (sized === null) return false

    const { notionalMicros, exposureNotionalMicros, requiredBuyingPowerMicros, conservativeStopLossMicros } =
      sized.finalizedEconomics
    const short = side === 'SHORT'
    const minNet = heldNetMicros + (short ? -exposureNotionalMicros : notionalMicros)
    const maxNet = heldNetMicros + (short ? -notionalMicros : exposureNotionalMicros)
    return (
      exposureNotionalMicros <= maxSymbolMicros &&
      exposureNotionalMicros <= remainingGrossMicros &&
      minNet >= -maxPortfolioNetMicros &&
      maxNet <= maxPortfolioNetMicros &&
      requiredBuyingPowerMicros <= buyingPowerMicros &&
      conservativeStopLossMicros <= remainingOpenRiskMicros &&
      conservativeStopLossMicros <= perOrderRiskBudgetMicros
    )
  }).pipe(
    Result.mapError(
      (cause) => new JevContractError({ message: 'Could not evaluate V60 observed order funding', cause }),
    ),
  )

const clampNonNegativeBigInt = (value: bigint): bigint => (value > 0n ? value : 0n)

export const filterObservedP2OrdersSupportedByQuote = (input: {
  readonly observation: XenonFundingObservation
  readonly capacity: NonNullable<ReturnType<typeof entryCapacity>>
  readonly pricedFor: (symbol: string, side: XenonPlannedEnterOrder['side']) => PricedXenonEntry | null | undefined
  readonly pendingOrders: readonly XenonPlannedEnterOrder[]
  readonly pinnedOrders: readonly XenonPlannedEnterOrder[]
  readonly stage: 'preflight' | 'verified'
  readonly featureFlags?: BaynFeatureFlags
}): Result.Result<readonly XenonPlannedEnterOrder[], JevContractError> =>
  Result.gen(function* () {
    const { observation, capacity, pricedFor, pendingOrders, pinnedOrders, stage, featureFlags } = input
    if (pendingOrders.length === 0) return []
    const { protocol, snapshot, portfolio } = observation
    if (portfolio?.purpose !== JevPurpose.Entry) return []

    const {
      equityMicros,
      buyingPowerMicros,
      heldSymbols,
      heldNetMicros,
      maxPortfolioNetMicros,
      remainingGrossMicros,
      remainingOpenRiskMicros,
      perOrderRiskBudgetMicros,
      availableSharesFor,
    } = capacity
    const maxSymbolMicros = capacity.maxSymbolExposureMicros ?? capacity.maxPortfolioGrossMicros
    const minimumBuyNotionalMicros = BigInt(protocol.executionModel.precision.minimumBuyNotionalMicros)

    const heldCapPpb =
      pinnedOrders.length > 0
        ? yield* v60HeldP2ScaleCapPpb({
            protocol,
            feeAt: snapshot.manifest.rangeEndAt,
            equityMicros,
            maxSymbolExposureMicros: maxSymbolMicros,
            perOrderRiskBudgetMicros,
            positions: portfolio.brokerState.positions,
            heldOrders: pinnedOrders,
            useExecutableRiskCap: true,
          })
        : BASKET_SCALE_DENOM
    if (heldCapPpb <= 0n) return []

    const solveSubsetShares = (subset: readonly XenonPlannedEnterOrder[]) =>
      Result.gen(function* () {
        if (subset.length === 0) return undefined
        if (heldSymbols.size + subset.length > protocol.maximumPositions) return undefined
        const clusterCounts = new Map(capacity.heldClusterDirectionCounts)
        for (const order of subset) {
          const cluster = portfolioRiskClusterForSymbol(order.symbol)
          if (cluster === undefined) continue
          const key = `${cluster}:${order.side}`
          const nextCount = (clusterCounts.get(key) ?? 0) + 1
          if (nextCount > capacity.portfolioRiskPolicy.maxSameDirectionPerCluster) return undefined
          clusterCounts.set(key, nextCount)
        }

        let rawGross = 0n
        let rawBp = 0n
        let rawNet = 0n
        let rawMaxLeg = 0n
        for (const order of subset) {
          rawGross += order.notionalMicros
          rawBp += order.side === 'SHORT' ? (order.notionalMicros * 3n + 1n) / 2n : order.notionalMicros
          rawNet += order.side === 'SHORT' ? -order.notionalMicros : order.notionalMicros
          if (order.notionalMicros > rawMaxLeg) rawMaxLeg = order.notionalMicros
        }
        let probePpb = heldCapPpb
        if (rawGross > 0n) {
          probePpb = minBigInt(probePpb, (remainingGrossMicros * BASKET_SCALE_DENOM) / rawGross)
        }
        if (rawBp > 0n) {
          probePpb = minBigInt(probePpb, (clampNonNegativeBigInt(buyingPowerMicros) * BASKET_SCALE_DENOM) / rawBp)
        }
        if (rawNet > 0n) {
          probePpb = minBigInt(
            probePpb,
            (clampNonNegativeBigInt(maxPortfolioNetMicros - heldNetMicros) * BASKET_SCALE_DENOM) / rawNet,
          )
        } else if (rawNet < 0n) {
          probePpb = minBigInt(
            probePpb,
            (clampNonNegativeBigInt(maxPortfolioNetMicros + heldNetMicros) * BASKET_SCALE_DENOM) / -rawNet,
          )
        } else if (absBigInt(heldNetMicros) > maxPortfolioNetMicros) {
          probePpb = 0n
        }
        if (rawMaxLeg > 0n) {
          probePpb = minBigInt(probePpb, (maxSymbolMicros * BASKET_SCALE_DENOM) / rawMaxLeg)
        }
        if (probePpb <= 0n) return undefined

        const evaluateSubset = (scalePpb: bigint) =>
          Result.gen(function* () {
            const entries: {
              readonly order: XenonPlannedEnterOrder
              readonly quantityAtoms: bigint
              readonly entryPriceMicros: bigint
            }[] = []
            let sumExposure = 0n
            let sumBp = 0n
            let sumOpenRisk = 0n
            let minNet = heldNetMicros
            let maxNet = heldNetMicros
            let fitsPrefixNet = true
            let fitsPerSymbol = true
            let anyDisproportionatelyClipped = false

            for (const order of subset) {
              const scaledNotionalMicros =
                scalePpb === BASKET_SCALE_DENOM
                  ? order.notionalMicros
                  : scaleNotionalMicrosFloorToCents(order.notionalMicros, scalePpb, BASKET_SCALE_DENOM)
              if (scaledNotionalMicros <= 0n) continue
              const priced = pricedFor(order.symbol, order.side)
              if (
                priced === null ||
                priced === undefined ||
                order.maxHoldMinutes > protocol.maximumHoldingMinutes ||
                priced.stopPriceMicros !== order.bracketMicros.stopPriceMicros ||
                priced.stopLimitPriceMicros !== order.bracketMicros.stopLimitPriceMicros
              )
                continue
              const scaledOrder: XenonPlannedEnterOrder =
                scaledNotionalMicros === order.notionalMicros
                  ? order
                  : {
                      ...order,
                      notionalMicros: scaledNotionalMicros,
                      notionalUsd: notionalMicrosToUsd(scaledNotionalMicros),
                    }
              const sized = yield* sizeAndValidateV60XenonEntry({
                observation,
                order: scaledOrder,
                priced,
                availableSharesFor,
                equity: equityMicros,
                checkShortBorrow: stage === 'verified',
                options: {
                  ...(featureFlags === undefined ? {} : { featureFlags }),
                  remainingOpenRiskMicros,
                  buyingPowerMicros,
                  deferObservedP2TouchSizeCheck: true,
                },
              })
              if (sized === null) continue
              if (subset.length > 1 && sized.shares < sized.perOrderMaxShares) {
                anyDisproportionatelyClipped = true
              }
              const { notionalMicros, exposureNotionalMicros, requiredBuyingPowerMicros, conservativeStopLossMicros } =
                sized.finalizedEconomics
              if (exposureNotionalMicros > maxSymbolMicros || conservativeStopLossMicros > perOrderRiskBudgetMicros) {
                fitsPerSymbol = false
              }
              sumExposure += exposureNotionalMicros
              sumBp += requiredBuyingPowerMicros
              sumOpenRisk += conservativeStopLossMicros
              minNet += order.side === 'SHORT' ? -exposureNotionalMicros : notionalMicros
              maxNet += order.side === 'SHORT' ? -notionalMicros : exposureNotionalMicros
              if (minNet < -maxPortfolioNetMicros || maxNet > maxPortfolioNetMicros) {
                fitsPrefixNet = false
              }
              entries.push({ order, quantityAtoms: sized.quantityAtoms, entryPriceMicros: priced.entry })
            }

            const complete = entries.length === subset.length
            const fitsAggregate =
              complete &&
              !anyDisproportionatelyClipped &&
              fitsPerSymbol &&
              fitsPrefixNet &&
              sumExposure <= remainingGrossMicros &&
              sumBp <= buyingPowerMicros &&
              sumOpenRisk <= remainingOpenRiskMicros
            return { complete, entries, fitsAggregate }
          })

        const minOneSharePpbFor = (
          entries: readonly { readonly order: XenonPlannedEnterOrder; readonly entryPriceMicros: bigint }[],
        ): bigint => {
          let minPpb = 1n
          for (const { order, entryPriceMicros } of entries) {
            if (order.notionalMicros <= 0n || entryPriceMicros <= 0n) continue
            const minFloor =
              order.side === 'SHORT' ? entryPriceMicros : maxBigInt(entryPriceMicros, minimumBuyNotionalMicros)
            const neededNotional = ((minFloor + CENT_MICROS - 1n) / CENT_MICROS) * CENT_MICROS
            const legMinPpb = (neededNotional * BASKET_SCALE_DENOM + order.notionalMicros - 1n) / order.notionalMicros
            if (legMinPpb > minPpb) minPpb = legMinPpb
          }
          return minPpb
        }

        const maxScalePpb = heldCapPpb
        const probe = yield* evaluateSubset(probePpb)
        let low: bigint
        let high: bigint
        let bestEval: typeof probe
        if (probe.fitsAggregate) {
          if (probePpb >= maxScalePpb) return probe.entries
          const full = yield* evaluateSubset(maxScalePpb)
          if (full.fitsAggregate) return full.entries
          low = probePpb
          high = maxScalePpb - 1n
          bestEval = probe
        } else {
          const boundEval = probe.complete || probePpb >= maxScalePpb ? probe : yield* evaluateSubset(maxScalePpb)
          if (!boundEval.complete) return undefined
          if (boundEval.fitsAggregate) return boundEval.entries
          low = minOneSharePpbFor(boundEval.entries)
          high = (boundEval === probe ? probePpb : maxScalePpb) - 1n
          if (low > high) return undefined
          bestEval = yield* evaluateSubset(low)
          if (!bestEval.fitsAggregate) return undefined
        }
        while (low < high) {
          const mid = (low + high + 1n) / 2n
          const candidate = yield* evaluateSubset(mid)
          if (candidate.fitsAggregate) {
            low = mid
            bestEval = candidate
          } else {
            high = mid - 1n
          }
        }
        return bestEval.entries
      })

    const failingSymbolsFor = (
      entries: readonly { readonly order: XenonPlannedEnterOrder; readonly quantityAtoms: bigint }[],
    ) =>
      Result.gen(function* () {
        const failing = new Set<string>()
        for (const { order, quantityAtoms } of entries) {
          const quote = snapshot.latestQuotes[order.symbol]
          if (quote === undefined || quantityAtoms <= 0n) {
            failing.add(order.symbol)
            continue
          }
          const displayedTouchAtoms = yield* displayedExecutableTouchQuantityAtoms(order.side, quote)
          if (displayedTouchAtoms < quantityAtoms) failing.add(order.symbol)
        }
        return failing
      })

    let current: readonly XenonPlannedEnterOrder[] = pendingOrders
    for (let iter = 0; iter < pendingOrders.length && current.length > 0; iter++) {
      const solved = yield* solveSubsetShares(current)
      if (solved !== undefined) {
        const failing = yield* failingSymbolsFor(solved)
        if (failing.size === 0) return current
        current = current.filter((order) => !failing.has(order.symbol))
        continue
      }
      const supportedSymbols = new Set<string>()
      const totalMasks = 1 << current.length
      for (let mask = 1; mask < totalMasks - 1; mask++) {
        const subset = current.filter((_, idx) => (mask & (1 << idx)) !== 0)
        const subsetSolved = yield* solveSubsetShares(subset)
        if (subsetSolved === undefined) continue
        const failing = yield* failingSymbolsFor(subsetSolved)
        if (failing.size === 0) {
          for (const order of subset) supportedSymbols.add(order.symbol)
        }
      }
      const next = current.filter((order) => supportedSymbols.has(order.symbol))
      if (next.length === current.length) return current
      current = next
    }
    return current
  }).pipe(
    Result.mapError(
      (cause) => new JevContractError({ message: 'Could not filter observed P2 orders by displayed touch size', cause }),
    ),
  )

/** Bayn's PAPER bracket requires a take-profit leg even for time-based Xenon exits. */
export const fundXenonEntry = (
  observation: XenonFundingObservation,
  order: XenonPlannedEnterOrder,
  availableSharesFor: (
    side: XenonPlannedEnterOrder['side'],
    entryPriceMicros: bigint,
    stopLimitPriceMicros: bigint,
    exposurePriceMicros?: bigint,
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
    let effectiveHoldMinutes = maxHoldMinutes
    let shortLiquidityGateDecision: ShortLiquidityGateDecision | undefined
    let tradeAnchoredEntryDecision: TradeAnchoredEntryDecision | undefined
    let perOrderMaxShares: bigint | undefined
    let touchPriceMicros: bigint | undefined
    let finalizedEconomics: ConservativeXenonEntryEconomics | undefined
    let v60TargetEconomics: V60TargetEconomics | undefined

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
      if (isV60PaperXenonProtocol(protocol)) {
        if (totalMinutes === undefined || !Number.isInteger(totalMinutes) || totalMinutes <= 0) return null
        const v60Hold = effectiveXenonHoldMinutes({ tag: order.tag, effectiveMinute, totalMinutes })
        if (v60Hold <= 0 || v60Hold > protocol.maximumHoldingMinutes || maxHoldMinutes < v60Hold) return null
        effectiveHoldMinutes = v60Hold
      }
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

      const requestedShares = order.notionalMicros / entry
      const maxSymbolWeightBps = BigInt(Math.round(protocol.maximumSymbolWeight * 10_000))
      const maxSymbolWeightShares = equity > 0n && entry > 0n ? (equity * maxSymbolWeightBps) / (10_000n * entry) : 0n
      if (isJevProtocolV60(protocol)) {
        const v60 = yield* sizeAndValidateV60XenonEntry({
          observation,
          order,
          priced,
          availableSharesFor,
          equity,
          checkShortBorrow: true,
          ...(options === undefined ? {} : { options }),
        })
        if (v60 === null) return null
        shares = v60.shares
        quantityAtoms = v60.quantityAtoms
        perOrderMaxShares = v60.perOrderMaxShares
        touchPriceMicros = v60.touchPriceMicros
        finalizedEconomics = v60.finalizedEconomics
        shortLiquidityGateDecision = v60.shortLiquidityGateDecision
        v60TargetEconomics = v60.targetEconomics
      } else {
        const availableShares = availableSharesFor(side, entry, stopLimitPriceMicros)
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
    const f3ShortEconomics =
      isJevProtocolV60(protocol) && short && order.tag === 'F3_W1A_S' ? finalizedEconomics : undefined
    const weightTargetMicros = f3ShortEconomics !== undefined ? f3ShortEconomics.exposureNotionalMicros : notionalMicros
    const weightUnitMicros = f3ShortEconomics !== undefined ? f3ShortEconomics.exposureNotionalMicros / shares : entry
    const weightScale = 1_000_000_000n
    const ceilBillionths = (weightTargetMicros * weightScale + equity - 1n) / equity
    const floorBillionths = (weightTargetMicros * weightScale) / equity
    const candidateBillionths =
      weightUnitMicros > 0n && (equity * ceilBillionths) / weightScale < (shares + 1n) * weightUnitMicros
        ? ceilBillionths
        : floorBillionths
    const weightBillionths =
      f3ShortEconomics !== undefined
        ? minBigInt(candidateBillionths, BigInt(Math.round(protocol.maximumSymbolWeight * Number(weightScale))))
        : candidateBillionths
    const weight = Number(weightBillionths) / Number(weightScale)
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
      maximumHoldingMinutes: effectiveHoldMinutes,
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
      const profitCost =
        v60TargetEconomics?.side === 'SHORT'
          ? v60TargetEconomics.profitCostMicros
          : yield* shortCoverCostMicros({ ...economics, priceMicros: target })
      if (isJevProtocolV60(protocol) && (proceeds >= stopCost || proceeds <= profitCost)) return null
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
        ...(touchPriceMicros === undefined ? {} : { touchPriceMicros }),
        ...(finalizedEconomics === undefined ? {} : { conservativeEconomics: finalizedEconomics }),
      }
    }
    const acquisitionCostMicros =
      finalizedEconomics?.side === 'LONG' ? finalizedEconomics.acquisitionCostMicros : notionalMicros + entryFeeMicros
    const stop =
      finalizedEconomics?.side === 'LONG'
        ? finalizedEconomics.stopExit
        : yield* jevExitLimitValue({ ...economics, limitPriceMicros: stopLimitPriceMicros })
    const profit =
      v60TargetEconomics?.side === 'LONG'
        ? v60TargetEconomics.profitExit
        : yield* jevExitLimitValue({ ...economics, limitPriceMicros: target })
    if (
      isJevProtocolV60(protocol) &&
      (stop.conservativeNetMicros >= acquisitionCostMicros || profit.conservativeNetMicros <= acquisitionCostMicros)
    )
      return null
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
      ...(touchPriceMicros === undefined ? {} : { touchPriceMicros }),
      ...(finalizedEconomics === undefined ? {} : { conservativeEconomics: finalizedEconomics }),
    }
  }).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Could not fund Xenon protective bracket', cause })),
  )
