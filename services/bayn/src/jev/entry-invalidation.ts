import { v59XenonTradeAnchoredEntryPolicy, v60EntryDriftPolicy } from './v47-equity-policy'
import { Result } from 'effect'

import { JevContractError } from './contract'
import { jevEntryQuoteIsFresh, jevProtectiveQuoteIsFresh, reproducePositionQuote } from './exit'
import { verifiedObservationSnapshot } from './observation'
import { jevSignalWindowEndMs } from './observation-query'
import { isShortExitPlan } from '../strategy/funded-exit-plan'
import type { ProtectedEntryTarget } from '../strategy/runtime-decision'
import { JevEntryExclusion } from './batch'
import { isJevProtocolV52OrNewer, isJevProtocolV62OrNewer } from './protocol-features'
import { jevEntryQuoteExclusion } from './trading-signals'
import { entryDriftLimitsForV62Symbol } from './v62-risk-policy'
import { isPaperXenonV60OrNewerProtocol } from './xenon-rolling-flags'
import { originatingXenonDecisionMinute } from './xenon-signals'
import { isContinuousMarket, regularEquitySessions } from '../market-hours'
import type { IntradayQuote, IntradayTrade } from '../market-data/intraday/model'
import { reproduceStrategySnapshot } from '../market-data/streaming/replay'
import { priceNumberToMicros } from '../strategy/execution-model/fixed-point'
import { compareIntradayInstants, intradayAgeNanos, millisecondsAsNanos } from '../market-data/intraday/time'

export type JevEntryEvidenceDriftFailureKind =
  | 'POST_OBSERVATION_CHASE'
  | 'POST_OBSERVATION_REVERSAL'
  | 'SIGNAL_BAR_REVERSAL'
  | 'MISSING_DRIFT_ANCHOR'

export type JevEntryEvidenceDriftAnchorKind = 'tight-quote-midpoint' | 'fresh-trade'

export interface JevEntryEvidenceDriftEvaluation {
  readonly valid: boolean
  readonly kind: JevEntryEvidenceDriftFailureKind | null
  readonly reason: string | null
  readonly observationAnchorKind: JevEntryEvidenceDriftAnchorKind | null
  readonly pricingAnchorKind: JevEntryEvidenceDriftAnchorKind | null
}

const isNonNegativeSafeInteger = (value: number): boolean => Number.isSafeInteger(value) && value >= 0

const tightQuoteBounds = (
  quote: IntradayQuote,
  maximumSpreadBps: number,
  freshness?: { readonly observedAt: string; readonly maximumQuoteAgeMs: number },
): Result.Result<
  { readonly bid: bigint; readonly ask: bigint; readonly doubledMid: bigint } | null,
  JevContractError
> =>
  Result.gen(function* () {
    if (quote.bidSize <= 0 || quote.askSize <= 0) return null
    if (freshness !== undefined && !jevEntryQuoteIsFresh(quote, freshness.observedAt, freshness.maximumQuoteAgeMs)) {
      return null
    }
    const bid = yield* priceNumberToMicros(quote.bidPrice, 'bid', 'DOWN')
    const ask = yield* priceNumberToMicros(quote.askPrice, 'ask', 'UP')
    if (bid <= 0n || ask < bid) return null
    const doubledMid = bid + ask
    // Spread in bps is 2 * (ask - bid) * 10_000 / (bid + ask), so compare against 20_000n.
    return (ask - bid) * 20_000n <= BigInt(maximumSpreadBps) * doubledMid ? { bid, ask, doubledMid } : null
  }).pipe(Result.mapError((cause) => new JevContractError({ message: 'Entry drift quote price is invalid', cause })))

export const isXenonMiddayContinuationPlan = (plan: { readonly levels: { readonly source: unknown } }): boolean => {
  const source = plan.levels.source
  return (
    typeof source === 'object' &&
    source !== null &&
    'setup' in source &&
    source.setup === 'XENON_V2D' &&
    'tag' in source &&
    typeof source.tag === 'string' &&
    source.tag.startsWith('P2_')
  )
}

export const latestFreshTradeMicros = (
  trades: readonly IntradayTrade[],
  symbol: string,
  observedAt: string,
  maximumTradeAgeMs: number,
): Result.Result<bigint | undefined, JevContractError> =>
  Result.gen(function* () {
    if (!isNonNegativeSafeInteger(maximumTradeAgeMs)) {
      return yield* Result.fail(
        new JevContractError({ message: 'maximumTradeAgeMs must be a non-negative safe integer' }),
      )
    }
    const maxAgeNanos = millisecondsAsNanos(maximumTradeAgeMs)
    let latest: IntradayTrade | undefined
    for (const trade of trades) {
      if (trade.symbol !== symbol) continue
      if (!Number.isFinite(trade.price) || trade.price <= 0) continue
      if (compareIntradayInstants(trade.eventAt, observedAt) > 0) continue
      if (
        trade.ingestedAt !== undefined &&
        (compareIntradayInstants(trade.ingestedAt, observedAt) > 0 ||
          compareIntradayInstants(trade.ingestedAt, trade.eventAt) < 0)
      ) {
        continue
      }
      const ageNanos = intradayAgeNanos(observedAt, trade.eventAt)
      if (ageNanos < 0n || ageNanos > maxAgeNanos) continue
      if (latest === undefined || compareIntradayInstants(latest.eventAt, trade.eventAt) <= 0) {
        latest = trade
      }
    }
    if (latest === undefined) return undefined
    return yield* priceNumberToMicros(latest.price, 'trade', 'NEAREST').pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Fresh entry drift trade price is invalid', cause })),
    )
  })

export const evaluateJevEntryEvidenceDrift = (input: {
  readonly short: boolean
  readonly maximumChaseDriftBps: number | null
  readonly maximumReversalDriftBps: number | null
  readonly observationQuote: IntradayQuote
  readonly pricingQuote: IntradayQuote
  readonly observationTradeMicros?: bigint
  readonly pricingAnchorMicros?: bigint
  readonly signalBarCloseMicros?: bigint
  readonly maximumTightQuoteSpreadBps?: number
  readonly observationObservedAt?: string
  readonly observationMaximumQuoteAgeMs?: number
  readonly pricingObservedAt?: string
  readonly pricingMaximumQuoteAgeMs?: number
  readonly requireAnchors?: boolean
  readonly enforcePricingExecutableChase?: boolean
}): Result.Result<JevEntryEvidenceDriftEvaluation, JevContractError> =>
  Result.gen(function* () {
    const tightMaxSpreadBps = input.maximumTightQuoteSpreadBps ?? v60EntryDriftPolicy.maximumTightQuoteSpreadBps
    if (
      (input.maximumChaseDriftBps !== null && !isNonNegativeSafeInteger(input.maximumChaseDriftBps)) ||
      (input.maximumReversalDriftBps !== null && !isNonNegativeSafeInteger(input.maximumReversalDriftBps)) ||
      !isNonNegativeSafeInteger(tightMaxSpreadBps) ||
      (input.observationMaximumQuoteAgeMs !== undefined &&
        !isNonNegativeSafeInteger(input.observationMaximumQuoteAgeMs)) ||
      (input.pricingMaximumQuoteAgeMs !== undefined && !isNonNegativeSafeInteger(input.pricingMaximumQuoteAgeMs))
    ) {
      return yield* Result.fail(
        new JevContractError({ message: 'Entry drift thresholds must be non-negative safe integers' }),
      )
    }

    const obsFreshness =
      input.observationObservedAt !== undefined && input.observationMaximumQuoteAgeMs !== undefined
        ? { observedAt: input.observationObservedAt, maximumQuoteAgeMs: input.observationMaximumQuoteAgeMs }
        : undefined
    const curFreshness =
      input.pricingObservedAt !== undefined && input.pricingMaximumQuoteAgeMs !== undefined
        ? { observedAt: input.pricingObservedAt, maximumQuoteAgeMs: input.pricingMaximumQuoteAgeMs }
        : undefined

    const obsTight = yield* tightQuoteBounds(input.observationQuote, tightMaxSpreadBps, obsFreshness)
    const obsAnchor: { readonly kind: JevEntryEvidenceDriftAnchorKind; readonly doubledMicros: bigint } | null =
      obsTight !== null
        ? { kind: 'tight-quote-midpoint', doubledMicros: obsTight.doubledMid }
        : input.observationTradeMicros !== undefined && input.observationTradeMicros > 0n
          ? { kind: 'fresh-trade', doubledMicros: input.observationTradeMicros * 2n }
          : null

    const curTight = yield* tightQuoteBounds(input.pricingQuote, tightMaxSpreadBps, curFreshness)
    const curAnchor: { readonly kind: JevEntryEvidenceDriftAnchorKind; readonly doubledMicros: bigint } | null =
      curTight !== null
        ? { kind: 'tight-quote-midpoint', doubledMicros: curTight.doubledMid }
        : input.pricingAnchorMicros !== undefined && input.pricingAnchorMicros > 0n
          ? { kind: 'fresh-trade', doubledMicros: input.pricingAnchorMicros * 2n }
          : null

    const observationAnchorKind = obsAnchor?.kind ?? null
    const pricingAnchorKind = curAnchor?.kind ?? null

    if (input.requireAnchors === true && (obsAnchor === null || curAnchor === null)) {
      return {
        valid: false,
        kind: 'MISSING_DRIFT_ANCHOR',
        reason: 'Jev entry drift anchor unavailable',
        observationAnchorKind,
        pricingAnchorKind,
      }
    }

    if (input.maximumChaseDriftBps !== null && obsAnchor !== null && curAnchor !== null) {
      const adverse = input.short
        ? obsAnchor.doubledMicros - curAnchor.doubledMicros
        : curAnchor.doubledMicros - obsAnchor.doubledMicros
      if (adverse > 0n && adverse * 10_000n > obsAnchor.doubledMicros * BigInt(input.maximumChaseDriftBps)) {
        return {
          valid: false,
          kind: 'POST_OBSERVATION_CHASE',
          reason: 'Xenon entry quote drift',
          observationAnchorKind,
          pricingAnchorKind,
        }
      }
      if (input.enforcePricingExecutableChase === true && obsAnchor.kind === 'fresh-trade' && curTight !== null) {
        const executableDoubled = (input.short ? curTight.bid : curTight.ask) * 2n
        const executableAdverse = input.short
          ? obsAnchor.doubledMicros - executableDoubled
          : executableDoubled - obsAnchor.doubledMicros
        if (
          executableAdverse > 0n &&
          executableAdverse * 10_000n > obsAnchor.doubledMicros * BigInt(input.maximumChaseDriftBps)
        ) {
          return {
            valid: false,
            kind: 'POST_OBSERVATION_CHASE',
            reason: 'Xenon entry quote drift',
            observationAnchorKind,
            pricingAnchorKind,
          }
        }
      }
    }

    if (input.maximumReversalDriftBps !== null && obsAnchor !== null && curAnchor !== null) {
      const reversal = input.short
        ? curAnchor.doubledMicros - obsAnchor.doubledMicros
        : obsAnchor.doubledMicros - curAnchor.doubledMicros
      if (reversal > 0n && reversal * 10_000n > obsAnchor.doubledMicros * BigInt(input.maximumReversalDriftBps)) {
        return {
          valid: false,
          kind: 'POST_OBSERVATION_REVERSAL',
          reason: 'Jev post-observation thesis reversal',
          observationAnchorKind,
          pricingAnchorKind,
        }
      }
    }

    if (
      input.maximumReversalDriftBps !== null &&
      input.signalBarCloseMicros !== undefined &&
      input.signalBarCloseMicros > 0n &&
      curAnchor !== null
    ) {
      const barDoubled = input.signalBarCloseMicros * 2n
      const barReversal = input.short ? curAnchor.doubledMicros - barDoubled : barDoubled - curAnchor.doubledMicros
      if (barReversal > 0n && barReversal * 10_000n > barDoubled * BigInt(input.maximumReversalDriftBps)) {
        return {
          valid: false,
          kind: 'SIGNAL_BAR_REVERSAL',
          reason: 'Jev signal-bar thesis reversal',
          observationAnchorKind,
          pricingAnchorKind,
        }
      }
    }

    return {
      valid: true,
      kind: null,
      reason: null,
      observationAnchorKind,
      pricingAnchorKind,
    }
  })

export const jevEligibleEntryBoundaryCrossed = (
  levels: { readonly short: boolean; readonly stopPriceMicros: string; readonly profitLimitPriceMicros: string },
  quote: IntradayQuote,
  allowWideQuoteTwoSidedBoundary = false,
) =>
  Result.gen(function* () {
    // A one-sided IEX widening is not an actionable entry quote; v52 invalidates on wide quotes
    // only when both displayed sides cross the protective stop or profit target.
    const exclusion = yield* jevEntryQuoteExclusion(quote)
    if (exclusion !== null) {
      if (
        !allowWideQuoteTwoSidedBoundary ||
        exclusion !== JevEntryExclusion.Spread ||
        quote.bidSize <= 0 ||
        quote.askSize <= 0
      )
        return false
      const bid = yield* priceNumberToMicros(quote.bidPrice, 'bid', 'DOWN')
      const ask = yield* priceNumberToMicros(quote.askPrice, 'ask', 'UP')
      if (bid <= 0n || ask <= 0n) return false
      const stop = BigInt(levels.stopPriceMicros)
      const profit = BigInt(levels.profitLimitPriceMicros)
      return levels.short
        ? (bid >= stop && ask >= stop) || (bid <= profit && ask <= profit)
        : (bid <= stop && ask <= stop) || (bid >= profit && ask >= profit)
    }
    const price = yield* priceNumberToMicros(
      levels.short ? quote.askPrice : quote.bidPrice,
      levels.short ? 'ask' : 'bid',
      levels.short ? 'UP' : 'DOWN',
    )
    return levels.short
      ? price >= BigInt(levels.stopPriceMicros) || price <= BigInt(levels.profitLimitPriceMicros)
      : price <= BigInt(levels.stopPriceMicros) || price >= BigInt(levels.profitLimitPriceMicros)
  })

/** Cancellation only: reuse the entry's original closing-side stop and target boundaries. */
export const jevPendingEntryBoundaryCrossed = (
  target: ProtectedEntryTarget,
  symbol: string,
  observedAt: string,
  evaluatedAt: string,
  source: Parameters<typeof reproducePositionQuote>[1],
) =>
  Result.gen(function* () {
    const plan = target.exitPolicy.plans[symbol]
    if (plan === undefined || !target.selectedSymbols.includes(symbol))
      return yield* Result.fail(new JevContractError({ message: 'Pending entry requires its selected funded plan' }))
    const protocol = target.evidence.observation.protocol
    const short = isShortExitPlan(plan)
    const { quote, snapshot } = yield* reproducePositionQuote(
      {
        protocol,
        sessionDate: target.sessionDate,
        observedAt,
        symbol,
        ...(short ? { positionSide: 'SHORT' as const } : {}),
      },
      source,
    )
    if (
      observedAt < target.evidence.decidedAt ||
      evaluatedAt < observedAt ||
      compareIntradayInstants(quote.eventAt, observedAt) > 0
    )
      return yield* Result.fail(
        new JevContractError({ message: 'Pending entry cancellation evidence cannot precede its decision or quote' }),
      )
    if (!jevProtectiveQuoteIsFresh(quote, evaluatedAt, protocol.maximumQuoteAgeMs)) return false
    const isV62 = isJevProtocolV62OrNewer(protocol)
    if (
      yield* jevEligibleEntryBoundaryCrossed(
        { ...plan.levels, short },
        quote,
        isJevProtocolV52OrNewer(protocol) || isV62,
      )
    ) {
      return true
    }
    if (!isPaperXenonV60OrNewerProtocol(protocol) && !isV62) return false
    const driftPolicy = isV62 ? entryDriftLimitsForV62Symbol(symbol) : v60EntryDriftPolicy
    const obsRangeEndMs = Date.parse(String(target.evidence.observation.manifest['rangeEndAt']))
    const evaluatedAtMs = Date.parse(evaluatedAt)
    if (!Number.isFinite(obsRangeEndMs) || !Number.isFinite(evaluatedAtMs)) {
      return yield* Result.fail(new JevContractError({ message: 'Pending entry observation window is invalid' }))
    }
    if (jevSignalWindowEndMs(evaluatedAtMs, protocol) > obsRangeEndMs) return true
    const observationSnapshot =
      verifiedObservationSnapshot(target.evidence.observation) ??
      (yield* reproduceStrategySnapshot(target.evidence.observation.manifest, target.evidence.observation.rows).pipe(
        Result.mapError(
          (cause) =>
            new JevContractError({
              message: 'Pending entry observation snapshot could not be reproduced',
              cause,
            }),
        ),
      ))
    const originalQuote = observationSnapshot.latestQuotes[symbol]
    if (originalQuote === undefined) {
      return yield* Result.fail(
        new JevContractError({ message: `Pending entry observation lacks quote for ${symbol}` }),
      )
    }
    const maxTradeAgeMs = v59XenonTradeAnchoredEntryPolicy.maximumTradeAgeMs
    const observationTradeMicros = yield* latestFreshTradeMicros(
      observationSnapshot.trades,
      symbol,
      observationSnapshot.manifest.observedAt,
      maxTradeAgeMs,
    )
    const pricingAnchorMicros = yield* latestFreshTradeMicros(
      snapshot.trades,
      symbol,
      snapshot.manifest.observedAt,
      maxTradeAgeMs,
    )
    const isP2Mid = isXenonMiddayContinuationPlan(plan)
    const checkSignalBarReversal = isP2Mid && driftPolicy.enforceOriginatingSignalBarReversal
    const startMs = Date.parse(observationSnapshot.manifest.rangeStartAt)
    const endMs = Date.parse(observationSnapshot.manifest.rangeEndAt)
    const session = isContinuousMarket(observationSnapshot.manifest.calendar)
      ? undefined
      : regularEquitySessions(observationSnapshot.manifest.calendar).find(
          (day) => day.date === observationSnapshot.manifest.sessionDate,
        )
    const openMs = session === undefined ? startMs : Date.parse(session.openAt)
    const totalMinutes = session === undefined ? undefined : (Date.parse(session.closeAt) - openMs) / 60_000
    const minute = (endMs - openMs) / 60_000 - 1
    const originatingMinute = Number.isInteger(minute)
      ? originatingXenonDecisionMinute(minute, 2, protocol, totalMinutes)
      : null
    const expectedOriginatingBarMs = originatingMinute === null ? endMs - 60_000 : openMs + originatingMinute * 60_000
    const originatingBar = checkSignalBarReversal
      ? observationSnapshot.bars.findLast(
          (entry) => entry.symbol === symbol && entry.final && Date.parse(entry.eventAt) === expectedOriginatingBarMs,
        )
      : undefined
    const originatingBarCloseMicros =
      originatingBar !== undefined && Number.isFinite(originatingBar.close) && originatingBar.close > 0
        ? yield* priceNumberToMicros(originatingBar.close, `bar close for ${symbol}`, 'NEAREST').pipe(
            Result.mapError(
              (cause) =>
                new JevContractError({
                  message: `Entry drift signal bar close for ${symbol} is invalid`,
                  cause,
                }),
            ),
          )
        : undefined
    const evaluation = yield* evaluateJevEntryEvidenceDrift({
      short,
      maximumChaseDriftBps: driftPolicy.maximumChaseDriftBps,
      maximumReversalDriftBps: isP2Mid ? driftPolicy.maximumReversalDriftBps : null,
      observationQuote: originalQuote,
      pricingQuote: quote,
      maximumTightQuoteSpreadBps: driftPolicy.maximumTightQuoteSpreadBps,
      observationObservedAt: observationSnapshot.manifest.observedAt,
      observationMaximumQuoteAgeMs: observationSnapshot.manifest.maximumQuoteAgeMs,
      pricingObservedAt: snapshot.manifest.observedAt,
      pricingMaximumQuoteAgeMs: protocol.maximumQuoteAgeMs,
      enforcePricingExecutableChase: true,
      ...(observationTradeMicros === undefined ? {} : { observationTradeMicros }),
      ...(pricingAnchorMicros === undefined ? {} : { pricingAnchorMicros }),
      ...(checkSignalBarReversal && originatingBarCloseMicros !== undefined
        ? { signalBarCloseMicros: originatingBarCloseMicros }
        : {}),
    })
    return !evaluation.valid
  })
