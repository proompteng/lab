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
  type XenonPlannedEnterOrder,
  planXenonProtectiveBracket,
  usdToMicros,
} from '../strategy/xenon-intraday-core/signals'
import { AlphaGateSide, evaluateShortDisplayedBidDepthGate } from './alpha-gates'
import { JevContractError } from './contract'
import { jevExitLimitValue } from './liquidation-economics'
import { JevPurpose, type JevPortfolio } from './portfolio'
import type { JevProtocolMaterial } from './protocol'
import { jevProtocolDescriptor } from './protocol-registry'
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
import { trailing5sTradeBucketForSymbol } from './trading-signals'
import {
  protectiveStopLimitSlippageBps,
  v58SafetyTakeProfitBps,
  v59MarketableTightTradeAnchoredEntryPolicy,
  v59XenonTradeAnchoredEntryPolicy,
  XENON_V59_GRACE_ANTI_CHASE_MAX_DRIFT_BPS,
  XENON_V59_TRADE_ANCHORED_ENTRY_OFFSET_BPS,
} from './v47-equity-policy'
import { originatingXenonDecisionMinute } from './xenon-signals'

export type XenonExecutionParityMode = 'v58_legacy' | 'v59_bundle_l1_l2t10_l3_g2'

export {
  v59MarketableTightTradeAnchoredEntryPolicy,
  v59XenonTradeAnchoredEntryPolicy,
  XENON_V59_GRACE_ANTI_CHASE_MAX_DRIFT_BPS,
  XENON_V59_TRADE_ANCHORED_ENTRY_OFFSET_BPS,
}

export const XENON_ENTRY_EXECUTION_SHADOW_CANDIDATE_SCHEMA_VERSION =
  'bayn.xenon-entry-execution-shadow-candidate.v1' as const
export const XENON_ENTRY_EXECUTION_SHADOW_COMPARISON_SCHEMA_VERSION =
  'bayn.xenon-entry-execution-shadow-comparison.v1' as const

const v59MarketableTightTradeAnchoredEntryPolicyHash = Result.getOrThrow(
  canonicalHashV1Result(v59MarketableTightTradeAnchoredEntryPolicy),
)
const v59MarketableTightEntryShadowSpec = Object.freeze({
  schemaVersion: XENON_ENTRY_EXECUTION_SHADOW_CANDIDATE_SCHEMA_VERSION,
  candidateId: 'xenon-v59-marketable-tight-10bp.v1' as const,
  mode: 'shadow' as const,
  grantsLiveCapitalAuthority: false as const,
  tradeAnchoredEntryPolicyHash: v59MarketableTightTradeAnchoredEntryPolicyHash,
})

export const v59MarketableTightEntryShadowCandidate = Object.freeze({
  ...v59MarketableTightEntryShadowSpec,
  policyHash: Result.getOrThrow(canonicalHashV1Result(v59MarketableTightEntryShadowSpec)),
})

export interface XenonEntryExecutionShadowComparison {
  readonly schemaVersion: typeof XENON_ENTRY_EXECUTION_SHADOW_COMPARISON_SCHEMA_VERSION
  readonly mode: 'shadow'
  readonly grantsLiveCapitalAuthority: false
  readonly candidateId: typeof v59MarketableTightEntryShadowCandidate.candidateId
  readonly candidatePolicyHash: string
  readonly symbol: string
  readonly side: XenonPlannedEnterOrder['side']
  readonly controlAdmitted: boolean
  readonly candidateAdmitted: boolean
  readonly controlEntryLimitMicros: string | null
  readonly candidateEntryLimitMicros: string | null
  readonly controlClampedToDisplayedQuote: boolean | null
  readonly candidateClampedToDisplayedQuote: boolean | null
  readonly limitHeadroomGainBpsMicros: string | null
  readonly diverged: boolean
  readonly contentHash: string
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

export type XenonEntryFeatureFlags = BaynFeatureFlags & {
  readonly xenonTightQuoteUnclampedEntry?: boolean | undefined
  readonly jevEntryEvidenceDriftGuard?: boolean | undefined
}

export const isXenonPaperParityV2Protocol = (protocol: { readonly schemaVersion: string }): boolean => {
  const descriptor = jevProtocolDescriptor(protocol)
  return descriptor?.capabilities.xenonExecutionParityV2 === true && descriptor.sandboxOnly === true
}

export const resolveXenonTradeAnchoredEntryPolicy = (
  basePolicy: TradeAnchoredEntryPolicyV2,
  protocol: { readonly schemaVersion: string },
  featureFlags?: XenonEntryFeatureFlags,
): TradeAnchoredEntryPolicyV2 => {
  if (featureFlags?.xenonTightQuoteUnclampedEntry !== true || !isXenonPaperParityV2Protocol(protocol)) {
    return basePolicy
  }
  return basePolicy === v59XenonTradeAnchoredEntryPolicy
    ? v59MarketableTightTradeAnchoredEntryPolicy
    : Object.freeze({ ...basePolicy, clampTightQuoteToDisplayedTouch: false })
}

export interface XenonFundingOptions {
  readonly executionParityMode?: XenonExecutionParityMode
  readonly minute?: number
  readonly originatingMinute?: number
  readonly originatingBarCloseMicros?: bigint
  readonly shortLiquidityGatePolicy?: ShortLiquidityGatePolicyV2
  readonly tradeAnchoredEntryPolicy?: TradeAnchoredEntryPolicyV2
  readonly graceAntiChaseMaxDriftBps?: number
  readonly featureFlags?: XenonEntryFeatureFlags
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

      const shortLiquidityGatePolicy = options?.shortLiquidityGatePolicy ?? defaultShortLiquidityGatePolicyV2
      const tradeAnchoredPolicy =
        options?.tradeAnchoredEntryPolicy ??
        resolveXenonTradeAnchoredEntryPolicy(v59XenonTradeAnchoredEntryPolicy, protocol, options?.featureFlags)

      const bracket = planXenonProtectiveBracket({
        symbol,
        side,
        refPriceMicros: originatingBarCloseMicros,
        stopBps: bracketMicros.stopDistanceBps,
        stopLimitSlippageBps: protectiveStopLimitSlippageBps(protocol),
        entryLimitSlippageBps: tradeAnchoredPolicy.maximumEntryLimitOffsetBps,
        safetyTakeProfitBps: v58SafetyTakeProfitBps,
      })
      if (
        bracket === null ||
        bracket.safetyTakeProfitPriceMicros === null ||
        bracket.stopPriceMicros !== bracketMicros.stopPriceMicros ||
        bracket.stopLimitPriceMicros !== bracketMicros.stopLimitPriceMicros
      )
        return null
      stopPriceMicros = bracket.stopPriceMicros
      stopLimitPriceMicros = bracket.stopLimitPriceMicros
      target = bracket.safetyTakeProfitPriceMicros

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
        minute: effectiveMinute,
        originatingMinute: effectiveOriginatingMinute,
        originatingBarCloseMicros,
        referencePriceMicros: antiChaseReferenceMicros,
        ...(options?.graceAntiChaseMaxDriftBps === undefined ? {} : { maxDriftBps: options.graceAntiChaseMaxDriftBps }),
      })
      if (!antiChase.admitted) return null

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

    const notionalMicros = shares * entry
    const weight = Number((notionalMicros * 1_000_000_000n + equity - 1n) / equity) / 1_000_000_000
    const fees = yield* calculateSessionFees(
      [{ symbol, side: short ? 'sell' : 'buy', quantityAtoms, notionalMicros }],
      protocol.executionModel,
      1_000_000n,
      cryptoMaximumTakerFeeBps,
      rangeEndAt,
    )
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
      const proceeds = notionalMicros - fees.cashMicros
      const stopCost = yield* shortCoverCostMicros({ ...economics, priceMicros: stopLimitPriceMicros })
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
        collateralMicros: ((notionalMicros * 3n + 1n) / 2n).toString(),
        estimatedStopPnlMicros: (proceeds - stopCost).toString(),
        estimatedTargetPnlMicros: (proceeds - profitCost).toString(),
      })
      return {
        symbol,
        weight: -weight,
        exitPlan,
        ...(shortLiquidityGateDecision === undefined ? {} : { shortLiquidityGateDecision }),
        ...(tradeAnchoredEntryDecision === undefined ? {} : { tradeAnchoredEntryDecision }),
      }
    }
    const stop = yield* jevExitLimitValue({ ...economics, limitPriceMicros: stopLimitPriceMicros })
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
      acquisitionCostMicros: (notionalMicros + fees.cashMicros).toString(),
      estimatedStopNetMicros: stop.conservativeNetMicros.toString(),
      estimatedTargetNetMicros: profit.conservativeNetMicros.toString(),
    })
    return {
      symbol,
      weight,
      exitPlan,
      ...(tradeAnchoredEntryDecision === undefined ? {} : { tradeAnchoredEntryDecision }),
    }
  }).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Could not fund Xenon protective bracket', cause })),
  )

const fundedEntryLimitMicros = (entry: FundedXenonEntry | null): string | null => {
  if (entry === null) return null
  const levels = entry.exitPlan.levels
  return 'minimumEntryPriceMicros' in levels ? levels.minimumEntryPriceMicros : levels.maximumEntryPriceMicros
}

/**
 * Paired shadow-only comparison running unmodified `fundXenonEntry` (control) alongside the
 * opt-in `v59MarketableTightTradeAnchoredEntryPolicy` candidate. Never mutates control output.
 */
export const compareXenonEntryExecutionShadow = (
  observation: XenonFundingObservation,
  order: XenonPlannedEnterOrder,
  availableSharesFor: (
    side: XenonPlannedEnterOrder['side'],
    entryPriceMicros: bigint,
    stopLimitPriceMicros: bigint,
  ) => bigint,
  options?: XenonFundingOptions,
): Result.Result<
  {
    readonly control: FundedXenonEntry | null
    readonly candidate: FundedXenonEntry | null
    readonly comparison: XenonEntryExecutionShadowComparison
  },
  JevContractError
> =>
  Result.gen(function* () {
    if (options?.executionParityMode !== undefined && options.executionParityMode !== 'v59_bundle_l1_l2t10_l3_g2') {
      return yield* Result.fail(
        new JevContractError({
          message: `Xenon entry execution shadow comparison requires v59_bundle_l1_l2t10_l3_g2, got ${options.executionParityMode}`,
        }),
      )
    }
    const v59Options: XenonFundingOptions = {
      ...options,
      executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
    }
    const control = yield* fundXenonEntry(observation, order, availableSharesFor, v59Options)
    const candidate = yield* fundXenonEntry(observation, order, availableSharesFor, {
      ...v59Options,
      tradeAnchoredEntryPolicy: v59MarketableTightTradeAnchoredEntryPolicy,
    })
    const controlEntryLimitMicros = fundedEntryLimitMicros(control)
    const candidateEntryLimitMicros = fundedEntryLimitMicros(candidate)
    const controlClamped = control?.tradeAnchoredEntryDecision?.clampedToDisplayedQuote ?? null
    const candidateClamped = candidate?.tradeAnchoredEntryDecision?.clampedToDisplayedQuote ?? null
    let limitHeadroomGainBpsMicros: string | null = null
    if (controlEntryLimitMicros !== null && candidateEntryLimitMicros !== null) {
      const ctrl = BigInt(controlEntryLimitMicros)
      const cand = BigInt(candidateEntryLimitMicros)
      if (ctrl > 0n) {
        const gain = order.side === 'LONG' ? cand - ctrl : ctrl - cand
        limitHeadroomGainBpsMicros = ((gain * 10_000n * 1_000_000n) / ctrl).toString()
      }
    }
    const material = {
      schemaVersion: XENON_ENTRY_EXECUTION_SHADOW_COMPARISON_SCHEMA_VERSION,
      mode: 'shadow' as const,
      grantsLiveCapitalAuthority: false as const,
      candidateId: v59MarketableTightEntryShadowCandidate.candidateId,
      candidatePolicyHash: v59MarketableTightEntryShadowCandidate.policyHash,
      symbol: order.symbol,
      side: order.side,
      controlAdmitted: control !== null,
      candidateAdmitted: candidate !== null,
      controlEntryLimitMicros,
      candidateEntryLimitMicros,
      controlClampedToDisplayedQuote: controlClamped,
      candidateClampedToDisplayedQuote: candidateClamped,
      limitHeadroomGainBpsMicros,
      diverged:
        (control !== null) !== (candidate !== null) ||
        controlEntryLimitMicros !== candidateEntryLimitMicros ||
        controlClamped !== candidateClamped,
    }
    const contentHash = yield* canonicalHashV1Result(material).pipe(
      Result.mapError(
        (cause) => new JevContractError({ message: 'Could not hash Xenon entry execution shadow comparison', cause }),
      ),
    )
    return { control, candidate, comparison: { ...material, contentHash } }
  })
