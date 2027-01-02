import { Result } from 'effect'

import {
  defaultQuoteOnlyLiquidationExitPricingPolicy,
  EXIT_PRICING_BPS_SCALE,
  guardEquityClosingQuote,
  type ExitPositionSide,
  type ExitUrgency,
  type GuardedExitPricingDecision,
  type GuardedExitPricingError,
  type GuardedExitPricingPolicy,
  type GuardedExitTrade,
} from '../execution/exit-pricing'
import { instrumentMarket, MarketKind } from '../instruments'
import { marketFeatureClockSkewAllowanceMs } from '../market-data/features/feature-core'
import { intradayInstantNanos, millisecondsAsNanos } from '../market-data/intraday/time'
import type { StrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { restoreWebullBars, restoreWebullMqtt } from '../market-data/streaming/webull-projection'
import { isContinuousMarket, regularEquitySessions } from '../market-hours'
import { priceNumberToMicros } from '../strategy/execution-model/fixed-point'
import { utcInstantFromEpochMillis } from '../time'

export interface SnapshotClosingAnchors {
  readonly trades: Readonly<Record<string, GuardedExitTrade>>
  readonly priorBarCloseMicros: Readonly<Record<string, bigint>>
}

export interface SnapshotClosingAnchorOptions {
  readonly maximumTradeAgeMs?: number
  readonly tightQuoteAnchorSpreadBps?: number
}

export type GuardedClosingQuoteEvaluationError =
  | { readonly _tag: 'GuardedPricingFailure'; readonly cause: GuardedExitPricingError }
  | { readonly _tag: 'ExecutableBoundaryDivergence'; readonly decision: GuardedExitPricingDecision }

export const effectiveClosingExitPricingPolicy = (
  snapshot: Pick<StrategyMarketSnapshot, 'manifest'>,
  policy?: GuardedExitPricingPolicy,
): GuardedExitPricingPolicy => ({
  ...(policy ?? defaultQuoteOnlyLiquidationExitPricingPolicy),
  maximumQuoteAgeMs: Math.min(30_000, Math.max(100, snapshot.manifest.maximumQuoteAgeMs)),
})

const decimalPriceStringToMicros = (value: string): bigint | undefined => {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(value.trim())
  if (match === null) return undefined
  const whole = BigInt(match[1]!)
  const fraction = (match[2] ?? '').slice(0, 6).padEnd(6, '0')
  const micros = whole * 1_000_000n + BigInt(fraction)
  return micros > 0n ? micros : undefined
}

const normalizeClosingSkewedIngestedAt = (
  eventAt: string,
  ingestedAt: string,
  observedAt: string,
  clockSkewAllowanceMs: number,
): string => {
  if (clockSkewAllowanceMs <= 0) return ingestedAt
  try {
    const eventNanos = intradayInstantNanos(eventAt)
    const ingestedNanos = intradayInstantNanos(ingestedAt)
    const observedNanos = intradayInstantNanos(observedAt)
    if (eventNanos > observedNanos) return ingestedAt
    const skewNanos = millisecondsAsNanos(clockSkewAllowanceMs)
    if (ingestedNanos < eventNanos && eventNanos - ingestedNanos <= skewNanos) return eventAt
    if (ingestedNanos > observedNanos && ingestedNanos - observedNanos <= skewNanos) return observedAt
    return ingestedAt
  } catch {
    return ingestedAt
  }
}

export const freshNormalizedClosingTrade = (
  trade: GuardedExitTrade,
  observedAt: string,
  maximumTradeAgeMs: number,
  clockSkewAllowanceMs: number,
): GuardedExitTrade | undefined => {
  try {
    const observedAtNanos = intradayInstantNanos(observedAt)
    const eventAtNanos = intradayInstantNanos(trade.eventAt)
    const ingestedAt = normalizeClosingSkewedIngestedAt(
      trade.eventAt,
      trade.ingestedAt,
      observedAt,
      clockSkewAllowanceMs,
    )
    const ingestedAtNanos = intradayInstantNanos(ingestedAt)
    if (eventAtNanos > ingestedAtNanos || ingestedAtNanos > observedAtNanos) return undefined
    const ageNanos = observedAtNanos - eventAtNanos
    if (ageNanos < 0n || ageNanos > millisecondsAsNanos(maximumTradeAgeMs)) return undefined
    return ingestedAt === trade.ingestedAt ? trade : { ...trade, ingestedAt }
  } catch {
    return undefined
  }
}

const isTightMidpointAnchor = (bidPriceMicros: bigint, askPriceMicros: bigint, tightSpreadBps: bigint): boolean => {
  if (bidPriceMicros <= 0n || askPriceMicros < bidPriceMicros) return false
  const twiceMid = bidPriceMicros + askPriceMicros
  return 2n * (askPriceMicros - bidPriceMicros) * EXIT_PRICING_BPS_SCALE <= tightSpreadBps * twiceMid
}

export const extractSnapshotClosingAnchors = (
  snapshot: StrategyMarketSnapshot,
  symbols: readonly string[],
  options?: SnapshotClosingAnchorOptions,
): SnapshotClosingAnchors => {
  const symbolSet = new Set(symbols)
  const observedAt = snapshot.manifest.observedAt
  const observedAtNanos = intradayInstantNanos(observedAt)
  const maximumTradeAgeMs = options?.maximumTradeAgeMs ?? defaultQuoteOnlyLiquidationExitPricingPolicy.maximumTradeAgeMs
  const tightQuoteAnchorSpreadBps = BigInt(
    options?.tightQuoteAnchorSpreadBps ?? defaultQuoteOnlyLiquidationExitPricingPolicy.tightSpreadThresholdBps,
  )

  const latestTradeBySymbol = new Map<string, { readonly eventAtNanos: bigint; readonly trade: GuardedExitTrade }>()
  for (const trade of snapshot.trades) {
    if (!symbolSet.has(trade.symbol) || instrumentMarket(trade.symbol) !== MarketKind.Equity) continue
    const price = priceNumberToMicros(trade.price, `trade price for ${trade.symbol}`, 'NEAREST')
    if (Result.isFailure(price) || price.success <= 0n) continue
    const normalized = freshNormalizedClosingTrade(
      { priceMicros: price.success, eventAt: trade.eventAt, ingestedAt: trade.ingestedAt },
      observedAt,
      maximumTradeAgeMs,
      marketFeatureClockSkewAllowanceMs,
    )
    if (normalized === undefined) continue
    const eventAtNanos = intradayInstantNanos(normalized.eventAt)
    const previous = latestTradeBySymbol.get(trade.symbol)
    if (previous === undefined || eventAtNanos >= previous.eventAtNanos) {
      latestTradeBySymbol.set(trade.symbol, { eventAtNanos, trade: normalized })
    }
  }

  const latestBarBySymbol = new Map<string, { readonly eventAtNanos: bigint; readonly closeMicros: bigint }>()
  for (const bar of snapshot.bars) {
    if (!symbolSet.has(bar.symbol) || instrumentMarket(bar.symbol) !== MarketKind.Equity) continue
    const eventAtNanos = intradayInstantNanos(bar.eventAt)
    if (eventAtNanos >= observedAtNanos) continue
    const close = priceNumberToMicros(bar.close, `bar close for ${bar.symbol}`, 'NEAREST')
    if (Result.isFailure(close) || close.success <= 0n) continue
    const previous = latestBarBySymbol.get(bar.symbol)
    if (previous === undefined || eventAtNanos >= previous.eventAtNanos) {
      latestBarBySymbol.set(bar.symbol, { eventAtNanos, closeMicros: close.success })
    }
  }

  const webull =
    snapshot.manifest.schemaVersion === 'bayn.streaming-market-snapshot.v1'
      ? snapshot.manifest.streaming.webull
      : undefined
  if (webull !== undefined) {
    const observedAtMs = Date.parse(observedAt)
    const rangeEndMs = Date.parse(snapshot.manifest.rangeEndAt)
    if (Number.isSafeInteger(observedAtMs) && Number.isSafeInteger(rangeEndMs)) {
      const restoredBars = restoreWebullBars(webull, rangeEndMs, observedAtMs)
      if (Result.isSuccess(restoredBars)) {
        for (const bar of restoredBars.success) {
          if (!symbolSet.has(bar.value.symbol) || latestBarBySymbol.has(bar.value.symbol)) continue
          const closeMicros = decimalPriceStringToMicros(bar.value.close)
          if (closeMicros === undefined) continue
          latestBarBySymbol.set(bar.value.symbol, {
            eventAtNanos: millisecondsAsNanos(bar.value.startMs),
            closeMicros,
          })
        }
      }
      if (webull.mqtt !== undefined && !isContinuousMarket(snapshot.manifest.calendar)) {
        const regularSession = regularEquitySessions(snapshot.manifest.calendar).find(
          (session) => session.date === snapshot.manifest.sessionDate,
        )
        if (regularSession !== undefined && webull.mqtt.maximumFreshAgeMs <= snapshot.manifest.maximumQuoteAgeMs) {
          const restoredMqtt = restoreWebullMqtt(webull.mqtt, webull.topic, {
            sessionOpenMs: Date.parse(regularSession.openAt),
            sessionCloseMs: Date.parse(regularSession.closeAt),
            observedAtMs,
            maximumFreshAgeMs: webull.mqtt.maximumFreshAgeMs,
            stateSequence: snapshot.manifest.streaming.sequence,
          })
          if (Result.isSuccess(restoredMqtt)) {
            for (const tick of restoredMqtt.success.ticks) {
              if (!symbolSet.has(tick.value.symbol) || latestTradeBySymbol.has(tick.value.symbol)) continue
              const priceMicros = decimalPriceStringToMicros(tick.value.price)
              if (priceMicros === undefined) continue
              const eventAt = utcInstantFromEpochMillis(tick.value.providerMessageAtMs)
              const normalized = freshNormalizedClosingTrade(
                { priceMicros, eventAt, ingestedAt: tick.receivedAt },
                observedAt,
                maximumTradeAgeMs,
                marketFeatureClockSkewAllowanceMs,
              )
              if (normalized !== undefined) {
                latestTradeBySymbol.set(tick.value.symbol, {
                  eventAtNanos: intradayInstantNanos(normalized.eventAt),
                  trade: normalized,
                })
              }
            }
            for (const quote of restoredMqtt.success.quotes) {
              if (!symbolSet.has(quote.value.symbol) || latestTradeBySymbol.has(quote.value.symbol)) continue
              if (quote.value.bidPrice === null || quote.value.askPrice === null) continue
              const bidMicros = decimalPriceStringToMicros(quote.value.bidPrice)
              const askMicros = decimalPriceStringToMicros(quote.value.askPrice)
              if (
                bidMicros === undefined ||
                askMicros === undefined ||
                !isTightMidpointAnchor(bidMicros, askMicros, tightQuoteAnchorSpreadBps)
              ) {
                continue
              }
              const eventAt = utcInstantFromEpochMillis(quote.value.providerMessageAtMs)
              const normalized = freshNormalizedClosingTrade(
                { priceMicros: (bidMicros + askMicros) / 2n, eventAt, ingestedAt: quote.receivedAt },
                observedAt,
                maximumTradeAgeMs,
                marketFeatureClockSkewAllowanceMs,
              )
              if (normalized !== undefined) {
                latestTradeBySymbol.set(quote.value.symbol, {
                  eventAtNanos: intradayInstantNanos(normalized.eventAt),
                  trade: normalized,
                })
              }
            }
          }
        }
      }
    }
  }

  const trades: Record<string, GuardedExitTrade> = {}
  for (const [symbol, entry] of latestTradeBySymbol) {
    trades[symbol] = entry.trade
  }
  const priorBarCloseMicros: Record<string, bigint> = {}
  for (const [symbol, entry] of latestBarBySymbol) {
    priorBarCloseMicros[symbol] = entry.closeMicros
  }
  return {
    trades: Object.freeze(trades),
    priorBarCloseMicros: Object.freeze(priorBarCloseMicros),
  }
}

export const evaluateGuardedEquityClosingQuote = (input: {
  readonly symbol: string
  readonly positionSide: ExitPositionSide
  readonly urgency: ExitUrgency
  readonly observedAt: string
  readonly quote: {
    readonly bidPriceMicros: bigint
    readonly askPriceMicros: bigint
    readonly eventAt: string
    readonly ingestedAt: string
  }
  readonly bidSize: number
  readonly askSize: number
  readonly maximumQuoteAgeMs: number
  readonly policy: GuardedExitPricingPolicy
  readonly snapshotAnchors: SnapshotClosingAnchors
  readonly supplementalAnchors?: Partial<SnapshotClosingAnchors>
}): Result.Result<GuardedExitPricingDecision, GuardedClosingQuoteEvaluationError> => {
  const { symbol, positionSide, policy, snapshotAnchors, supplementalAnchors } = input
  const rawExplicitTrade = supplementalAnchors?.trades?.[symbol]
  const normalizedExplicitTrade =
    rawExplicitTrade === undefined
      ? undefined
      : freshNormalizedClosingTrade(
          rawExplicitTrade,
          input.observedAt,
          policy.maximumTradeAgeMs,
          marketFeatureClockSkewAllowanceMs,
        )
  const priorBarCloseMicros =
    supplementalAnchors?.priorBarCloseMicros?.[symbol] ?? snapshotAnchors.priorBarCloseMicros[symbol]
  const trade =
    normalizedExplicitTrade ??
    snapshotAnchors.trades[symbol] ??
    (priorBarCloseMicros === undefined ? (rawExplicitTrade ?? null) : null)
  const guarded = guardEquityClosingQuote({
    symbol,
    positionSide,
    urgency: input.urgency,
    observedAt: input.observedAt,
    quote: input.quote,
    bidSize: input.bidSize,
    askSize: input.askSize,
    trade,
    ...(priorBarCloseMicros === undefined ? {} : { priorBarCloseMicros }),
    maximumQuoteAgeMs: input.maximumQuoteAgeMs,
    clockSkewAllowanceMs: marketFeatureClockSkewAllowanceMs,
    policy,
  })
  if (Result.isFailure(guarded)) {
    return Result.fail({ _tag: 'GuardedPricingFailure', cause: guarded.failure })
  }
  if (guarded.success.anchorSource === 'trade-anchored' || guarded.success.anchorSource === 'bar-anchored') {
    const executableQuoteMicros = positionSide === 'SHORT' ? input.quote.askPriceMicros : input.quote.bidPriceMicros
    const anchorPriceMicros = guarded.success.anchorPriceMicros
    const adverseDiffMicros =
      positionSide === 'SHORT'
        ? executableQuoteMicros > anchorPriceMicros
          ? executableQuoteMicros - anchorPriceMicros
          : 0n
        : executableQuoteMicros < anchorPriceMicros
          ? anchorPriceMicros - executableQuoteMicros
          : 0n
    const totalDiffMicros =
      executableQuoteMicros >= anchorPriceMicros
        ? executableQuoteMicros - anchorPriceMicros
        : anchorPriceMicros - executableQuoteMicros
    if (
      adverseDiffMicros * EXIT_PRICING_BPS_SCALE > BigInt(policy.maximumExitCollarBps) * anchorPriceMicros ||
      totalDiffMicros * EXIT_PRICING_BPS_SCALE > BigInt(policy.maximumDisplayedSpreadBps) * anchorPriceMicros
    ) {
      return Result.fail({ _tag: 'ExecutableBoundaryDivergence', decision: guarded.success })
    }
  }
  return Result.succeed(guarded.success)
}
