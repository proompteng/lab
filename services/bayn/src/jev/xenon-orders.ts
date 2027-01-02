import { Result, Schema } from 'effect'

import { quantizeInstrumentPriceMicros } from '../broker/alpaca-price'
import { cryptoMaximumTakerFeeBps } from '../broker/crypto-fees'
import { equityClockSession } from '../equity-hours'
import { OrderSide } from '../execution/contracts'
import { equityShortIsEligible, type EquityShortEligibility } from '../execution/equity-short'
import type { AdaptiveStopCollarDecision } from '../execution/exit-pricing'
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
import { isJevProtocolV60OrNewer, isJevProtocolV62OrNewer } from './protocol-features'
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
  isTradeAnchoredEntryPolicyV2,
  TradeAnchoredEntryRejectionReason,
  TradeAnchoredEntrySide,
  type TradeAnchoredEntryDecision,
  type TradeAnchoredEntryPolicyV2,
} from './trade-anchored-entry'
import { trailing5sTradeBucketForSymbol } from './trade-anchored-snapshot'
import {
  protectiveStopLimitSlippageBps,
  shortLiquidityGatePolicyForProtocol,
  tradeAnchoredEntryPolicyForProtocol,
  v51ProtectiveStopLimitSlippageBps,
  v58SafetyTakeProfitBps,
  v59XenonTradeAnchoredEntryPolicy,
  XENON_V59_GRACE_ANTI_CHASE_MAX_DRIFT_BPS,
  XENON_V59_TRADE_ANCHORED_ENTRY_OFFSET_BPS,
} from './v47-equity-policy'
import { computeV62AdaptiveStopCollar, displayedSpreadBpsFromQuoteMicros } from './v62-risk-policy'
import { cappedMicros, xenonPaperEntryLimits } from './xenon-capital'
import { isPaperXenonV60OrNewerProtocol } from './xenon-rolling-flags'
import {
  conservativeXenonExposurePriceMicros,
  maxExecutableV60Shares,
  type ConservativeXenonEntryEconomics,
} from './xenon-economics'
import { lookupIncumbentLeg } from './setups/incumbent-metadata'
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
  /** Optional explicit ATR14 (in bps) override for dormant `v62` adaptive stop-limit collar origination. */
  readonly atr14Bps?: number
}

export type XenonFundingObservation = {
  readonly protocol: JevProtocolMaterial
  readonly snapshot: StrategyMarketSnapshot
  readonly portfolio?: JevPortfolio
  readonly equityShortEligibility?: Readonly<Record<string, EquityShortEligibility>>
  readonly xenonFilledWaterfillQuantities?: Readonly<Record<string, string>>
}

export type FundedXenonEntry = {
  readonly symbol: string
  readonly weight: number
  readonly exitPlan: JevFundedExitPlan | ShortFundedExitPlan
  readonly shortLiquidityGateDecision?: ShortLiquidityGateDecision
  readonly tradeAnchoredEntryDecision?: TradeAnchoredEntryDecision
  readonly adaptiveStopCollar?: AdaptiveStopCollarDecision
  readonly perOrderMaxShares?: bigint
  readonly touchPriceMicros?: bigint
  readonly conservativeEconomics?: ConservativeXenonEntryEconomics
}

/**
 * Computes strictly causal trailing ATR14 (in bps, up to 14 completed bars ending at `lastBarEventAt`)
 * for dormant `bayn.jev.protocol.v62` protective stop-limit collar origination.
 */
export const computeCausalAtr14BpsFromSnapshotBars = (
  bars: readonly StrategyMarketSnapshot['bars'][number][],
  symbol: string,
  lastBarEventAt: string,
): number => {
  const cutoffMs = Date.parse(lastBarEventAt)
  if (!Number.isFinite(cutoffMs)) return 0
  const eligible = bars
    .filter((bar) => {
      if (bar.symbol !== symbol || !bar.final) return false
      const barMs = Date.parse(bar.eventAt)
      return (
        Number.isFinite(barMs) &&
        barMs <= cutoffMs &&
        Number.isFinite(bar.high) &&
        Number.isFinite(bar.low) &&
        Number.isFinite(bar.close) &&
        bar.low > 0 &&
        bar.close > 0 &&
        bar.high >= bar.low
      )
    })
    .toSorted((a, b) => compareIntradayInstants(a.eventAt, b.eventAt))
  if (eligible.length === 0) return 0
  const startIdx = Math.max(0, eligible.length - 14)
  let sumTrBps = 0
  let count = 0
  for (let i = startIdx; i < eligible.length; i++) {
    const cur = eligible[i]!
    const prev = i > 0 ? eligible[i - 1] : undefined
    const tr =
      prev !== undefined && Number.isFinite(prev.close) && prev.close > 0
        ? Math.max(cur.high - cur.low, Math.abs(cur.high - prev.close), Math.abs(cur.low - prev.close))
        : cur.high - cur.low
    const trBps = (tr / cur.close) * 10_000
    if (Number.isFinite(trBps) && trBps >= 0) {
      sumTrBps += trBps
      count += 1
    }
  }
  return count > 0 ? Math.ceil(sumTrBps / count) : 0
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

/** Shared snapshot quote/trade/liquidity extraction for both incumbent and setup-policy entry pricing. */
const extractSnapshotMarketMicros = (input: {
  readonly snapshot: StrategyMarketSnapshot
  readonly symbol: string
  readonly lastBar: StrategyMarketSnapshot['bars'][number]
  readonly shortLiquidityGatePolicy: ShortLiquidityGatePolicyV2
  readonly tradeAnchoredPolicy: TradeAnchoredEntryPolicyV2
}) =>
  Result.gen(function* () {
    const { snapshot, symbol, lastBar, shortLiquidityGatePolicy, tradeAnchoredPolicy } = input
    const quote = snapshot.latestQuotes[symbol]
    if (quote === undefined) return null
    const { observedAt } = snapshot.manifest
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
    return {
      quote,
      observedAt,
      bid,
      ask,
      lastBarCloseMicros,
      prior1mVolumeShares,
      latestTrade,
      tradeMicros,
      quoteFresh,
      tightFreshQuoteConfirmed,
      tightFreshEntryQuoteConfirmed,
    }
  })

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
    | Pick<
        XenonFundingOptions,
        'shortLiquidityGatePolicy' | 'tradeAnchoredEntryPolicy' | 'graceAntiChaseMaxDriftBps' | 'atr14Bps'
      >
    | undefined
}) =>
  Result.gen(function* () {
    const { symbol, side, protocol, snapshot, lastBar, originatingBarCloseMicros, options } = input
    const short = side === 'SHORT'
    const isV62 = isJevProtocolV62OrNewer(protocol)
    const shortLiquidityGatePolicy = options?.shortLiquidityGatePolicy ?? defaultShortLiquidityGatePolicyV2
    const tradeAnchoredPolicy = options?.tradeAnchoredEntryPolicy ?? v59XenonTradeAnchoredEntryPolicy

    const bracket = planXenonProtectiveBracket({
      symbol,
      side,
      refPriceMicros: originatingBarCloseMicros,
      stopBps: input.stopBps,
      stopLimitSlippageBps: isV62 ? v51ProtectiveStopLimitSlippageBps : protectiveStopLimitSlippageBps(protocol),
      entryLimitSlippageBps: tradeAnchoredPolicy.maximumEntryLimitOffsetBps,
      safetyTakeProfitBps: v58SafetyTakeProfitBps,
    })
    if (bracket === null || bracket.safetyTakeProfitPriceMicros === null) return null
    const { stopPriceMicros, safetyTakeProfitPriceMicros: target } = bracket
    let stopLimitPriceMicros = bracket.stopLimitPriceMicros

    const market = yield* extractSnapshotMarketMicros({
      snapshot,
      symbol,
      lastBar,
      shortLiquidityGatePolicy,
      tradeAnchoredPolicy,
    })
    if (market === null) return null
    const {
      quote,
      observedAt,
      bid,
      ask,
      lastBarCloseMicros,
      prior1mVolumeShares,
      latestTrade,
      tradeMicros,
      quoteFresh,
      tightFreshQuoteConfirmed,
      tightFreshEntryQuoteConfirmed,
    } = market

    let adaptiveStopCollar: AdaptiveStopCollarDecision | undefined
    if (isV62) {
      const atr14Bps =
        options?.atr14Bps !== undefined
          ? options.atr14Bps
          : computeCausalAtr14BpsFromSnapshotBars(snapshot.bars, symbol, lastBar.eventAt)
      const displayedSpreadBps = displayedSpreadBpsFromQuoteMicros(bid.toString(), ask.toString())
      const collarResult = computeV62AdaptiveStopCollar({
        symbol,
        positionSide: side,
        stopPriceMicros,
        atr14Bps,
        ...(displayedSpreadBps === undefined ? {} : { displayedSpreadBps }),
      })
      if (Result.isFailure(collarResult)) return null
      adaptiveStopCollar = collarResult.success
      stopLimitPriceMicros = collarResult.success.stopLimitPriceMicros
    }

    const isV60 = isJevProtocolV60OrNewer(protocol) || isV62
    const offsetBps = BigInt(tradeAnchoredPolicy.maximumEntryLimitOffsetBps)
    const quoteLimit = () =>
      short
        ? quantizeInstrumentPriceMicros(symbol, (bid * (10_000n - offsetBps) + 9_999n) / 10_000n, 'UP')
        : quantizeInstrumentPriceMicros(symbol, (ask * (10_000n + offsetBps)) / 10_000n, 'DOWN')
    let entry: bigint | undefined
    let tradeAnchoredEntryDecision: TradeAnchoredEntryDecision | undefined
    let antiChaseReferenceMicros: bigint | undefined
    if (latestTrade !== undefined && tradeMicros !== undefined) {
      const trailing5sTradeBucket = yield* trailing5sTradeBucketForSymbol(snapshot, symbol, {
        evaluatedAt: observedAt,
        maximumAgeMs: tradeAnchoredPolicy.maximumTradeAgeMs,
      })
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
        entry = isV60 ? quantizeInstrumentPriceMicros(symbol, bid, 'DOWN') : quoteLimit()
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
        antiChaseReferenceMicros = isV60 ? entry : bid
      } else {
        entry = isV60 ? quantizeInstrumentPriceMicros(symbol, ask, 'UP') : quoteLimit()
        if (
          entry <= 0n ||
          entry <= stopPriceMicros ||
          ask <= stopPriceMicros ||
          (isV60 && bid <= stopPriceMicros) ||
          entry >= target ||
          ask >= target ||
          (entry - stopPriceMicros) * 10_000n < minStopBps * entry ||
          (ask - stopPriceMicros) * 10_000n < minStopBps * ask
        )
          return null
        antiChaseReferenceMicros = isV60 ? entry : ask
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
      ...(adaptiveStopCollar === undefined ? {} : { adaptiveStopCollar }),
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

const isHeldP2LiquidityCappedFullFill = (input: {
  readonly protocol: JevProtocolMaterial
  readonly order: XenonPlannedEnterOrder
  readonly heldEntryPriceMicros: bigint
  readonly heldWholeShares: bigint
  readonly execFitShares: bigint
  readonly orders?: readonly NonNullable<XenonFundingObservation['portfolio']>['brokerState']['orders'][number][]
  readonly snapshot?: Pick<XenonFundingObservation['snapshot'], 'bars' | 'latestQuotes' | 'manifest'>
  readonly windowMinutes?: { readonly originatingMinute: number; readonly signalMinute: number }
}): Result.Result<boolean, JevContractError> =>
  Result.gen(function* () {
    const { protocol, order, heldEntryPriceMicros, heldWholeShares, execFitShares, orders, snapshot, windowMinutes } =
      input
    if (
      snapshot === undefined ||
      order.side !== 'SHORT' ||
      !order.tag.startsWith('P2_MID') ||
      heldWholeShares <= 0n ||
      heldWholeShares >= execFitShares
    )
      return false
    if (orders !== undefined) {
      const expectedEntrySide = order.side === 'SHORT' ? OrderSide.Sell : OrderSide.Buy
      const matchingEntries = orders.filter(
        (o) =>
          o.parentBrokerOrderId === undefined &&
          o.symbol === order.symbol &&
          o.side === expectedEntrySide &&
          BigInt(o.filledQuantityAtoms) > 0n,
      )
      if (
        matchingEntries.some(
          (o) => o.quantityAtoms === undefined || BigInt(o.filledQuantityAtoms) < BigInt(o.quantityAtoms),
        )
      ) {
        return false
      }
    }
    const policy = shortLiquidityGatePolicyForProtocol(protocol)
    if (policy === undefined) return false
    if (isMegaCapShortLiquidityTierSymbol(order.symbol, policy)) {
      const rangeStartMs = Date.parse(snapshot.manifest.rangeStartAt)
      const rangeEndMs = Date.parse(snapshot.manifest.rangeEndAt)
      if (!Number.isFinite(rangeStartMs) || !Number.isFinite(rangeEndMs) || rangeEndMs <= rangeStartMs) return false
      const derivedSignalMinute = (rangeEndMs - rangeStartMs) / 60_000 - 1
      const signalMinute = windowMinutes?.signalMinute ?? derivedSignalMinute
      const targetBarMinute =
        windowMinutes?.originatingMinute ?? originatingXenonDecisionMinute(signalMinute, 2, protocol) ?? signalMinute
      // Bind strictly to the originating bar's liquidity cap so a later thinner bar
      // during a grace retry cannot disguise a partial fill as complete.
      const bar = snapshot.bars.findLast((b) => {
        if (b.symbol !== order.symbol || !b.final || !Number.isFinite(b.volume) || b.volume <= 0) return false
        const barMs = Date.parse(b.eventAt)
        return Number.isFinite(barMs) && Math.round((barMs - rangeStartMs) / 60_000) === targetBarMinute
      })
      if (bar === undefined) return false
      const prior1mVolumeShares = BigInt(Math.floor(bar.volume))
      const liqCapShares = maxShortSharesForMegaCapLiquidity({
        symbol: order.symbol,
        entryPriceMicros: heldEntryPriceMicros,
        prior1mVolumeShares,
        policy,
      })
      return (
        liqCapShares > 0n &&
        liqCapShares < execFitShares &&
        heldWholeShares >= liqCapShares - 1n &&
        heldWholeShares <= liqCapShares
      )
    }
    const quote = snapshot.latestQuotes[order.symbol]
    if (quote === undefined || !Number.isFinite(quote.bidSize) || quote.bidSize <= 0) return false
    const displayedBidAtoms = yield* quantityFromNumber(quote.bidSize).pipe(
      Result.mapError(
        (cause) => new JevContractError({ message: 'Invalid displayed bid size for held P2 liquidity check', cause }),
      ),
    )
    const displayedBidShares = displayedBidAtoms / quantityScale
    return (
      displayedBidShares > 0n &&
      displayedBidShares < execFitShares &&
      heldWholeShares >= displayedBidShares - 1n &&
      heldWholeShares <= displayedBidShares
    )
  })

export const v60HeldP2ScaleCapPpb = (input: {
  readonly protocol: JevProtocolMaterial
  readonly feeAt: string
  readonly equityMicros: bigint
  readonly maxSymbolExposureMicros: bigint
  readonly perOrderRiskBudgetMicros: bigint
  readonly positions: readonly NonNullable<XenonFundingObservation['portfolio']>['brokerState']['positions'][number][]
  readonly heldOrders: readonly XenonPlannedEnterOrder[]
  readonly useExecutableRiskCap: boolean
  readonly orders?: readonly NonNullable<XenonFundingObservation['portfolio']>['brokerState']['orders'][number][]
  readonly snapshot?: Pick<XenonFundingObservation['snapshot'], 'bars' | 'latestQuotes' | 'manifest'>
  readonly windowMinutes?: { readonly originatingMinute: number; readonly signalMinute: number }
  readonly waterfillAllocatedQuantities?: Readonly<Record<string, string>>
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
        if (
          yield* isHeldP2LiquidityCappedFullFill({
            protocol: input.protocol,
            order,
            heldEntryPriceMicros,
            heldWholeShares,
            execFitShares: execFit.shares,
            ...(input.orders === undefined ? {} : { orders: input.orders }),
            ...(input.snapshot === undefined ? {} : { snapshot: input.snapshot }),
            ...(input.windowMinutes === undefined ? {} : { windowMinutes: input.windowMinutes }),
          })
        )
          continue
        const allocatedAtoms = input.waterfillAllocatedQuantities?.[order.symbol]
        if (allocatedAtoms !== undefined) {
          const allocatedWholeShares = BigInt(allocatedAtoms) / quantityScale
          const expectedEntrySide = order.side === 'SHORT' ? OrderSide.Sell : OrderSide.Buy
          const hasBrokerPartial =
            input.orders !== undefined &&
            input.orders.some(
              (o) =>
                o.parentBrokerOrderId === undefined &&
                o.symbol === order.symbol &&
                o.side === expectedEntrySide &&
                BigInt(o.filledQuantityAtoms) > 0n &&
                (o.quantityAtoms === undefined || BigInt(o.filledQuantityAtoms) < BigInt(o.quantityAtoms)),
            )
          if (!hasBrokerPartial && allocatedWholeShares > 0n && heldWholeShares >= allocatedWholeShares) continue
        }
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

    const isV62 = isJevProtocolV62OrNewer(protocol)
    const tripleRisk = isV62
      ? options?.featureFlags?.xenonTripleRisk === true
      : resolveXenonRiskScaleSelection(protocol, options?.featureFlags?.xenonTripleRisk).targetScaleFactor === 3
    const paperLimits = xenonPaperEntryLimits(equity, tripleRisk, protocol)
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
    const incumbentLeg = lookupIncumbentLeg(order.tag)
    const shortTierRule = Result.isSuccess(incumbentLeg) ? incumbentLeg.success.shortLiquidityTierRule : undefined
    const isF3W1aShort = short && shortTierRule === 'F3_W1A_SHORT'
    const effectiveMaxSymbolWeightShares = short
      ? exposurePriceMicros > 0n
        ? (equity * maxSymbolWeightBps) / (10_000n * exposurePriceMicros)
        : 0n
      : maxSymbolWeightShares
    let perOrderUpperShares =
      requestedShares < effectiveMaxSymbolWeightShares ? requestedShares : effectiveMaxSymbolWeightShares
    if (short && shortTierRule === 'P2_MID_SHORT') {
      let shortLiquidityMaxShares: bigint
      if (isMegaCapShortLiquidityTierSymbol(symbol, shortLiquidityGatePolicy)) {
        shortLiquidityMaxShares = maxShortSharesForMegaCapLiquidity({
          symbol,
          entryPriceMicros: entry,
          prior1mVolumeShares,
          policy: shortLiquidityGatePolicy,
        })
      } else {
        displayedBidQuantityAtoms = yield* quantityFromNumber(quote.bidSize)
        shortLiquidityMaxShares = displayedBidQuantityAtoms / quantityScale
      }
      if (shortLiquidityMaxShares < perOrderUpperShares) perOrderUpperShares = shortLiquidityMaxShares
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
}): Result.Result<boolean, JevContractError> =>
  Result.gen(function* () {
    const { observation, order, priced, capacity, pinnedOrders, stage, featureFlags } = input
    const { symbol, side, bracketMicros, maxHoldMinutes } = order
    const { protocol, snapshot, portfolio } = observation
    const isV62 = isJevProtocolV62OrNewer(protocol)
    if (
      portfolio?.purpose !== JevPurpose.Entry ||
      maxHoldMinutes > protocol.maximumHoldingMinutes ||
      priced.stopPriceMicros !== bracketMicros.stopPriceMicros ||
      (isV62
        ? priced.adaptiveStopCollar === undefined
        : priced.stopLimitPriceMicros !== bracketMicros.stopLimitPriceMicros) ||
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
            orders: portfolio.brokerState.orders,
            snapshot,
            ...(capacity.isTripleRisk &&
            featureFlags?.xenonObservedRanking === true &&
            observation.xenonFilledWaterfillQuantities !== undefined
              ? { waterfillAllocatedQuantities: observation.xenonFilledWaterfillQuantities }
              : {}),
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
    const effectiveRemainingOpenRiskMicros = capacity.isTripleRisk
      ? minBigInt(remainingOpenRiskMicros, capacity.remainingSessionRiskMicros)
      : remainingOpenRiskMicros
    if (effectiveRemainingOpenRiskMicros <= 0n) return false
    const sized = yield* sizeAndValidateV60XenonEntry({
      observation,
      order: scaledOrder,
      priced,
      availableSharesFor: capacity.availableSharesFor,
      equity: equityMicros,
      checkShortBorrow: stage === 'verified',
      options: {
        ...(featureFlags === undefined ? {} : { featureFlags }),
        remainingOpenRiskMicros: effectiveRemainingOpenRiskMicros,
        buyingPowerMicros,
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
      conservativeStopLossMicros <= effectiveRemainingOpenRiskMicros &&
      conservativeStopLossMicros <= perOrderRiskBudgetMicros
    )
  }).pipe(
    Result.mapError(
      (cause) => new JevContractError({ message: 'Could not evaluate V60 observed order funding', cause }),
    ),
  )

/** Single shared weight, fee, collateral, and funded exit-plan builder for all bracket entries. */
const finalizeFundedBracketEntry = (input: {
  readonly protocol: JevProtocolMaterial
  readonly snapshotId: string
  readonly rangeStartAt: string
  readonly rangeEndAt: string
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly levelsSource:
    | { readonly setup: 'XENON_V2D'; readonly tag: string; readonly targetBasis: 'PROTECTIVE_BRACKET' }
    | {
        readonly setup: 'SETUP_POLICY'
        readonly setupId: string
        readonly setupVersionHash: string
        readonly tag: string
        readonly targetBasis: 'PROTECTIVE_BRACKET'
        readonly state?: Readonly<Record<string, unknown>>
      }
  readonly effectiveHoldMinutes: number
  readonly equity: bigint
  readonly shares: bigint
  readonly quantityAtoms: bigint
  readonly entry: bigint
  readonly stopPriceMicros: bigint
  readonly stopLimitPriceMicros: bigint
  readonly target: bigint
  readonly finalizedEconomics?: ConservativeXenonEntryEconomics | undefined
  readonly v60TargetEconomics?: V60TargetEconomics | undefined
  readonly shortLiquidityGateDecision?: ShortLiquidityGateDecision | undefined
  readonly tradeAnchoredEntryDecision?: TradeAnchoredEntryDecision | undefined
  readonly adaptiveStopCollar?: AdaptiveStopCollarDecision | undefined
  readonly perOrderMaxShares?: bigint | undefined
  readonly touchPriceMicros?: bigint | undefined
}): Result.Result<FundedXenonEntry | null, unknown> =>
  Result.gen(function* () {
    const {
      protocol,
      snapshotId,
      rangeStartAt,
      rangeEndAt,
      symbol,
      side,
      levelsSource,
      effectiveHoldMinutes,
      equity,
      shares,
      quantityAtoms,
      entry,
      stopPriceMicros,
      stopLimitPriceMicros,
      target,
      finalizedEconomics,
      v60TargetEconomics,
      shortLiquidityGateDecision,
      tradeAnchoredEntryDecision,
      adaptiveStopCollar,
      perOrderMaxShares,
      touchPriceMicros,
    } = input
    const short = side === 'SHORT'
    const isV60 = isJevProtocolV60OrNewer(protocol) || isJevProtocolV62OrNewer(protocol)
    const notionalMicros = shares * entry
    const v60ShortEconomics = isV60 && short ? finalizedEconomics : undefined
    const weightTargetMicros =
      v60ShortEconomics !== undefined ? v60ShortEconomics.exposureNotionalMicros : notionalMicros
    const weightUnitMicros = v60ShortEconomics !== undefined ? v60ShortEconomics.exposureNotionalMicros / shares : entry
    const weightScale = 1_000_000_000n
    const ceilBillionths = (weightTargetMicros * weightScale + equity - 1n) / equity
    const floorBillionths = (weightTargetMicros * weightScale) / equity
    const candidateBillionths =
      weightUnitMicros > 0n && (equity * ceilBillionths) / weightScale < (shares + 1n) * weightUnitMicros
        ? ceilBillionths
        : floorBillionths
    const weightBillionths =
      v60ShortEconomics !== undefined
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
      source: levelsSource,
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
      if (isV60 && (proceeds >= stopCost || proceeds <= profitCost)) return null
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
        ...(adaptiveStopCollar === undefined ? {} : { adaptiveStopCollar }),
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
      isV60 &&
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
      ...(adaptiveStopCollar === undefined ? {} : { adaptiveStopCollar }),
      ...(perOrderMaxShares === undefined ? {} : { perOrderMaxShares }),
      ...(touchPriceMicros === undefined ? {} : { touchPriceMicros }),
      ...(finalizedEconomics === undefined ? {} : { conservativeEconomics: finalizedEconomics }),
    }
  })

/**
 * Funds a setup-policy candidate through the exact same snapshot market extraction,
 * V60 sizing, short-borrow/liquidity gates, aggregate risk checks, fees, and funded
 * exit-plan builder used by incumbent Xenon entries.
 */
export const fundSetupEntryOrder = (input: {
  readonly observation: XenonFundingObservation
  readonly capacity: NonNullable<ReturnType<typeof entryCapacity>>
  readonly setup: {
    readonly setupId: string
    readonly setupVersionHash: string
    readonly tag: string
    readonly symbol: string
    readonly side: 'LONG' | 'SHORT'
    readonly notionalMicros: bigint
    readonly maxHoldMinutes: number
    readonly bracketMicros: {
      readonly entryLimitPriceMicros: bigint
      readonly stopPriceMicros: bigint
      readonly stopLimitPriceMicros: bigint
      readonly takeProfitPriceMicros: bigint
      readonly stopDistanceBps: number
    }
    readonly state?: Readonly<Record<string, unknown>>
  }
  readonly options?: Pick<XenonFundingOptions, 'featureFlags' | 'atr14Bps'> | undefined
}): Result.Result<FundedXenonEntry | null, JevContractError> =>
  Result.gen(function* () {
    const { observation, capacity, setup, options } = input
    const { protocol, snapshot, portfolio } = observation
    const isV62 = isJevProtocolV62OrNewer(protocol)
    const { observedAt, rangeStartAt, rangeEndAt, snapshotId } = snapshot.manifest
    const { symbol, side, maxHoldMinutes, bracketMicros } = setup
    if (
      portfolio?.purpose !== JevPurpose.Entry ||
      capacity.equityMicros <= 0n ||
      capacity.heldSymbols.has(symbol) ||
      capacity.heldSymbols.size + 1 > protocol.maximumPositions ||
      maxHoldMinutes > protocol.maximumHoldingMinutes ||
      isSideInPostStopCooldown(
        portfolio.sessionStoppedSides,
        symbol,
        side,
        postStopCooldownWindowForProtocol(protocol, observedAt),
      )
    ) {
      return null
    }
    const cluster = portfolioRiskClusterForSymbol(symbol)
    if (
      cluster !== undefined &&
      (capacity.heldClusterDirectionCounts.get(`${cluster}:${side}`) ?? 0) >=
        capacity.portfolioRiskPolicy.maxSameDirectionPerCluster
    ) {
      return null
    }
    const lastBar = snapshot.bars.findLast(
      (bar) => bar.symbol === symbol && bar.final && Date.parse(bar.eventAt) === Date.parse(rangeEndAt) - 60_000,
    )
    if (lastBar === undefined) return null

    const short = side === 'SHORT'
    const entry = quantizeInstrumentPriceMicros(symbol, bracketMicros.entryLimitPriceMicros, short ? 'DOWN' : 'UP')
    const stopPriceMicros = quantizeInstrumentPriceMicros(symbol, bracketMicros.stopPriceMicros, short ? 'UP' : 'DOWN')
    let stopLimitPriceMicros = quantizeInstrumentPriceMicros(
      symbol,
      bracketMicros.stopLimitPriceMicros,
      short ? 'UP' : 'DOWN',
    )
    const target = quantizeInstrumentPriceMicros(symbol, bracketMicros.takeProfitPriceMicros, short ? 'DOWN' : 'UP')

    const shortLiquidityGatePolicy = shortLiquidityGatePolicyForProtocol(protocol) ?? defaultShortLiquidityGatePolicyV2
    const resolvedTradePolicy = tradeAnchoredEntryPolicyForProtocol(protocol)
    const tradeAnchoredPolicy = isTradeAnchoredEntryPolicyV2(resolvedTradePolicy)
      ? resolvedTradePolicy
      : v59XenonTradeAnchoredEntryPolicy
    const market = yield* extractSnapshotMarketMicros({
      snapshot,
      symbol,
      lastBar,
      shortLiquidityGatePolicy,
      tradeAnchoredPolicy,
    })
    if (market === null) return null

    let adaptiveStopCollar: AdaptiveStopCollarDecision | undefined
    if (isV62) {
      const atr14Bps =
        options?.atr14Bps !== undefined
          ? options.atr14Bps
          : computeCausalAtr14BpsFromSnapshotBars(snapshot.bars, symbol, lastBar.eventAt)
      const displayedSpreadBps = displayedSpreadBpsFromQuoteMicros(market.bid.toString(), market.ask.toString())
      const collarResult = computeV62AdaptiveStopCollar({
        symbol,
        positionSide: side,
        stopPriceMicros,
        atr14Bps,
        ...(displayedSpreadBps === undefined ? {} : { displayedSpreadBps }),
      })
      if (Result.isFailure(collarResult)) return null
      adaptiveStopCollar = collarResult.success
      stopLimitPriceMicros = collarResult.success.stopLimitPriceMicros
    }

    const validBracketOrdering = short
      ? target > 0n && target < entry && entry < stopPriceMicros && stopPriceMicros <= stopLimitPriceMicros
      : stopLimitPriceMicros > 0n &&
        stopLimitPriceMicros <= stopPriceMicros &&
        stopPriceMicros < entry &&
        entry < target
    if (!validBracketOrdering) return null

    const priced: PricedXenonEntry = {
      entry,
      stopPriceMicros,
      stopLimitPriceMicros,
      ...(adaptiveStopCollar === undefined ? {} : { adaptiveStopCollar }),
      target,
      tradeAnchoredEntryDecision: undefined,
      bid: market.bid,
      ask: market.ask,
      prior1mVolumeShares: market.prior1mVolumeShares,
      latestTrade: market.latestTrade,
      tradeMicros: market.tradeMicros,
      lastBarCloseMicros: market.lastBarCloseMicros,
      tightFreshQuoteConfirmed: market.tightFreshQuoteConfirmed,
      shortLiquidityGatePolicy,
    }
    const order = {
      action: 'ENTER',
      symbol,
      side,
      tag: setup.tag,
      notionalMicros: setup.notionalMicros,
      notionalUsd: notionalMicrosToUsd(setup.notionalMicros),
      maxHoldMinutes,
      bracketMicros: {
        entryLimitPriceMicros: entry,
        stopPriceMicros,
        stopLimitPriceMicros,
        safetyTakeProfitPriceMicros: target,
        stopDistanceBps: bracketMicros.stopDistanceBps,
      },
    } as unknown as XenonPlannedEnterOrder

    const effectiveRemainingOpenRiskMicros = capacity.isTripleRisk
      ? minBigInt(capacity.remainingOpenRiskMicros, capacity.remainingSessionRiskMicros)
      : capacity.remainingOpenRiskMicros
    const sized = yield* sizeAndValidateV60XenonEntry({
      observation,
      order,
      priced,
      availableSharesFor: capacity.availableSharesFor,
      equity: capacity.equityMicros,
      checkShortBorrow: true,
      options: {
        ...(options?.featureFlags === undefined ? {} : { featureFlags: options.featureFlags }),
        remainingOpenRiskMicros: effectiveRemainingOpenRiskMicros,
        buyingPowerMicros: capacity.buyingPowerMicros,
      },
    })
    if (sized === null) return null

    const { notionalMicros, exposureNotionalMicros, requiredBuyingPowerMicros, conservativeStopLossMicros } =
      sized.finalizedEconomics
    const maxSymbolMicros = capacity.maxSymbolExposureMicros ?? capacity.maxPortfolioGrossMicros
    const minNet = capacity.heldNetMicros + (short ? -exposureNotionalMicros : notionalMicros)
    const maxNet = capacity.heldNetMicros + (short ? -notionalMicros : exposureNotionalMicros)
    if (
      exposureNotionalMicros > maxSymbolMicros ||
      exposureNotionalMicros > capacity.remainingGrossMicros ||
      minNet < -capacity.maxPortfolioNetMicros ||
      maxNet > capacity.maxPortfolioNetMicros ||
      requiredBuyingPowerMicros > capacity.buyingPowerMicros ||
      conservativeStopLossMicros > effectiveRemainingOpenRiskMicros ||
      conservativeStopLossMicros > capacity.perOrderRiskBudgetMicros
    ) {
      return null
    }

    return yield* finalizeFundedBracketEntry({
      protocol,
      snapshotId,
      rangeStartAt,
      rangeEndAt,
      symbol,
      side,
      levelsSource: {
        setup: 'SETUP_POLICY',
        setupId: setup.setupId,
        setupVersionHash: setup.setupVersionHash,
        tag: setup.tag,
        targetBasis: 'PROTECTIVE_BRACKET',
        ...(setup.state === undefined ? {} : { state: setup.state }),
      },
      effectiveHoldMinutes: maxHoldMinutes,
      equity: capacity.equityMicros,
      shares: sized.shares,
      quantityAtoms: sized.quantityAtoms,
      entry,
      stopPriceMicros,
      stopLimitPriceMicros,
      target,
      finalizedEconomics: sized.finalizedEconomics,
      v60TargetEconomics: sized.targetEconomics,
      shortLiquidityGateDecision: sized.shortLiquidityGateDecision,
      adaptiveStopCollar,
      perOrderMaxShares: sized.perOrderMaxShares,
      touchPriceMicros: sized.touchPriceMicros,
    })
  }).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Could not fund setup policy entry bracket', cause })),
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
    let adaptiveStopCollar: AdaptiveStopCollarDecision | undefined
    let perOrderMaxShares: bigint | undefined
    let touchPriceMicros: bigint | undefined
    let finalizedEconomics: ConservativeXenonEntryEconomics | undefined
    let v60TargetEconomics: V60TargetEconomics | undefined
    const isV62 = isJevProtocolV62OrNewer(protocol)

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
      if (isPaperXenonV60OrNewerProtocol(protocol) || isV62) {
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
        (isV62
          ? priced.adaptiveStopCollar === undefined
          : priced.stopLimitPriceMicros !== bracketMicros.stopLimitPriceMicros)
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
      adaptiveStopCollar = priced.adaptiveStopCollar

      const requestedShares = order.notionalMicros / entry
      const maxSymbolWeightBps = BigInt(Math.round(protocol.maximumSymbolWeight * 10_000))
      const maxSymbolWeightShares = equity > 0n && entry > 0n ? (equity * maxSymbolWeightBps) / (10_000n * entry) : 0n
      if (isJevProtocolV60OrNewer(protocol) || isV62) {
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

    return yield* finalizeFundedBracketEntry({
      protocol,
      snapshotId,
      rangeStartAt,
      rangeEndAt,
      symbol,
      side,
      levelsSource: { setup: 'XENON_V2D', tag: order.tag, targetBasis: 'PROTECTIVE_BRACKET' },
      effectiveHoldMinutes,
      equity,
      shares,
      quantityAtoms,
      entry,
      stopPriceMicros,
      stopLimitPriceMicros,
      target,
      finalizedEconomics,
      v60TargetEconomics,
      shortLiquidityGateDecision,
      tradeAnchoredEntryDecision,
      adaptiveStopCollar,
      perOrderMaxShares,
      touchPriceMicros,
    })
  }).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Could not fund Xenon protective bracket', cause })),
  )
