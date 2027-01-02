import {
  isOwnedMarketSnapshot,
  type StrategyMarketSnapshot,
  type VerifiedStrategyMarketSnapshot,
} from '../market-data/streaming/snapshot'
import { Data, Effect, Result, Schema } from 'effect'

import { quantizeInstrumentPriceMicros } from '../broker/alpaca-price'
import type { OperationalError } from '../errors'
import {
  defaultQuoteOnlyLiquidationExitPricingPolicy,
  EXIT_PRICING_BPS_SCALE,
  guardEquityClosingQuote,
  type ExitPositionSide,
  type ExitUrgency,
  type GuardedExitPricingPolicy,
  type GuardedExitTrade,
} from '../execution/exit-pricing'
import { freezeEvidence, isFrozenEvidence } from '../immutable-evidence'
import { instrumentMarket, MarketKind } from '../instruments'
import { marketFeatureClockSkewAllowanceMs } from '../market-data/features/feature-core'
import { priceNumberToMicros } from '../strategy/execution-model/fixed-point'
import { intradayAgeNanos, intradayInstantNanos, millisecondsAsNanos } from '../market-data/intraday/time'
import { type IntradayMarketDataService, type IntradaySnapshotQuery } from '../market-data/intraday/model'
import { restoreWebullBars, restoreWebullMqtt } from '../market-data/streaming/webull-projection'
import { isContinuousMarket, regularEquitySessions } from '../market-hours'
import { strictParseOptions } from '../schemas'
import { withObservedStage } from '../telemetry'
import { utcInstantFromEpochMillis } from '../time'
import { ExecutionMarketDataBindingSchema, type ExecutionMarketDataBinding } from '../shadow-decision-contract'
import { markOwnedExecutionMarketDataBinding } from '../shadow-decision-contract/market-data-binding'

export class IntradayMarketDataFailure extends Data.TaggedError('IntradayMarketDataFailure')<{
  readonly operation: 'entry-decision' | 'close-quote-not-ready' | 'prices' | 'binding'
  readonly message: string
  readonly cause?: unknown
  readonly symbol?: string
  readonly eventAt?: string
}> {}

const failure = (
  operation: IntradayMarketDataFailure['operation'],
  message: string,
  cause?: unknown,
): IntradayMarketDataFailure => new IntradayMarketDataFailure({ operation, message, cause })

export const loadIntradaySnapshot = (
  marketData: IntradayMarketDataService,
  query: IntradaySnapshotQuery,
): Effect.Effect<VerifiedStrategyMarketSnapshot, OperationalError> =>
  Effect.suspend(() => marketData.loadSnapshot(query)).pipe(
    withObservedStage('bayn.market-data.snapshot', { dependency: 'market-data', operation: query.purpose ?? 'signal' }),
  )

const decodeExecutionMarketDataBinding = Schema.decodeUnknownResult(
  ExecutionMarketDataBindingSchema,
  strictParseOptions,
)

const ownedExecutionBindingCache = new WeakMap<object, ExecutionMarketDataBinding>()

export const executionMarketDataBinding = (
  snapshot: StrategyMarketSnapshot,
): Result.Result<ExecutionMarketDataBinding, IntradayMarketDataFailure> => {
  if (isOwnedMarketSnapshot(snapshot) && isFrozenEvidence(snapshot.manifest)) {
    const cached = ownedExecutionBindingCache.get(snapshot.manifest)
    if (cached !== undefined) return Result.succeed(cached)
    const { schemaVersion, ...material } = snapshot.manifest
    const candidate = {
      ...material,
      schemaVersion:
        schemaVersion === 'bayn.simulated-market-snapshot.v2'
          ? ('bayn.execution-market-data-binding.v4' as const)
          : ('bayn.execution-market-data-binding.v3' as const),
      snapshotSchemaVersion: schemaVersion,
      streaming: freezeEvidence(material.streaming),
    } as ExecutionMarketDataBinding
    const binding = markOwnedExecutionMarketDataBinding(candidate)
    if (isFrozenEvidence(binding)) ownedExecutionBindingCache.set(snapshot.manifest, binding)
    return Result.succeed(binding)
  }
  const { schemaVersion, ...material } = snapshot.manifest
  return Result.mapError(
    decodeExecutionMarketDataBinding({
      ...material,
      schemaVersion:
        schemaVersion === 'bayn.simulated-market-snapshot.v2'
          ? 'bayn.execution-market-data-binding.v4'
          : 'bayn.execution-market-data-binding.v3',
      snapshotSchemaVersion: schemaVersion,
    }),
    (cause) => failure('binding', 'streaming execution market data binding is invalid', cause),
  )
}

export interface AdverseQuotePrices {
  readonly bidPriceMicros: Readonly<Record<string, string>>
  readonly askPriceMicros: Readonly<Record<string, string>>
}

export const adverseQuotePrices = (
  snapshot: {
    readonly latestQuotes: Readonly<Record<string, { readonly bidPrice: number; readonly askPrice: number }>>
  },
  symbols: readonly string[],
): Result.Result<AdverseQuotePrices, IntradayMarketDataFailure> => {
  const bidPriceMicros: Record<string, string> = {}
  const askPriceMicros: Record<string, string> = {}
  for (const symbol of [...new Set(symbols)].sort()) {
    const quote = snapshot.latestQuotes[symbol]
    if (quote === undefined) {
      return Result.fail(failure('prices', `intraday snapshot has no verified quote for ${symbol}`))
    }
    const prices = Result.all({
      bid: priceNumberToMicros(quote.bidPrice, `bid price for ${symbol}`, 'DOWN'),
      ask: priceNumberToMicros(quote.askPrice, `ask price for ${symbol}`, 'UP'),
    })
    if (Result.isFailure(prices) || prices.success.bid <= 0n || prices.success.ask <= 0n) {
      return Result.fail(failure('prices', `quote for ${symbol} is outside the exact price domain`))
    }
    bidPriceMicros[symbol] = quantizeInstrumentPriceMicros(symbol, prices.success.bid, 'DOWN').toString()
    askPriceMicros[symbol] = quantizeInstrumentPriceMicros(symbol, prices.success.ask, 'UP').toString()
  }
  return Result.succeed({
    bidPriceMicros: Object.freeze(bidPriceMicros),
    askPriceMicros: Object.freeze(askPriceMicros),
  })
}

export interface AdverseClosingQuoteOptions {
  readonly positionSides?: Readonly<Record<string, ExitPositionSide>>
  readonly urgency?: ExitUrgency
  readonly policy?: GuardedExitPricingPolicy
  readonly trades?: Readonly<Record<string, GuardedExitTrade>>
  readonly priorBarCloseMicros?: Readonly<Record<string, bigint>>
}

export interface SnapshotClosingAnchors {
  readonly trades: Readonly<Record<string, GuardedExitTrade>>
  readonly priorBarCloseMicros: Readonly<Record<string, bigint>>
}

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

const freshNormalizedClosingTrade = (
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
  options?: { readonly maximumTradeAgeMs?: number; readonly tightQuoteAnchorSpreadBps?: number },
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

export const adverseClosingQuotePrices = (
  snapshot: StrategyMarketSnapshot,
  symbols: readonly string[],
  options?: AdverseClosingQuoteOptions,
): Result.Result<AdverseQuotePrices, IntradayMarketDataFailure> => {
  const maximumQuoteAge = millisecondsAsNanos(snapshot.manifest.maximumQuoteAgeMs)
  const urgency: ExitUrgency = options?.urgency ?? 'URGENT_CLOSE'
  const snapshotQuoteAgeMs = Math.min(30_000, Math.max(100, snapshot.manifest.maximumQuoteAgeMs))
  const effectivePolicy: GuardedExitPricingPolicy = {
    ...(options?.policy ?? defaultQuoteOnlyLiquidationExitPricingPolicy),
    maximumQuoteAgeMs: snapshotQuoteAgeMs,
  }
  const snapshotAnchors = extractSnapshotClosingAnchors(snapshot, symbols, {
    maximumTradeAgeMs: effectivePolicy.maximumTradeAgeMs,
    tightQuoteAnchorSpreadBps: effectivePolicy.tightSpreadThresholdBps,
  })
  const guardedPassiveLimitBySymbol = new Map<
    string,
    { readonly side: ExitPositionSide; readonly limitPriceMicros: bigint }
  >()
  for (const symbol of [...new Set(symbols)].sort()) {
    const quote = snapshot.latestQuotes[symbol]
    if (quote === undefined) {
      return Result.fail(
        new IntradayMarketDataFailure({
          operation: 'close-quote-not-ready',
          message: `intraday snapshot has no verified quote for ${symbol}`,
          symbol,
        }),
      )
    }
    const quoteAge = intradayAgeNanos(snapshot.manifest.observedAt, quote.eventAt)
    if (quoteAge < 0n || quoteAge > maximumQuoteAge) {
      return Result.fail(
        new IntradayMarketDataFailure({
          operation: 'close-quote-not-ready',
          message: `closing quote for ${symbol} is outside the freshness window`,
          symbol,
          eventAt: quote.eventAt,
        }),
      )
    }
    if (instrumentMarket(symbol) === MarketKind.Equity) {
      const prices = Result.all({
        bid: priceNumberToMicros(quote.bidPrice, `bid price for ${symbol}`, 'DOWN'),
        ask: priceNumberToMicros(quote.askPrice, `ask price for ${symbol}`, 'UP'),
      })
      if (Result.isFailure(prices) || prices.success.bid <= 0n || prices.success.ask <= 0n) {
        return Result.fail(failure('prices', `quote for ${symbol} is outside the exact price domain`))
      }
      const positionSide = options?.positionSides?.[symbol] ?? 'LONG'
      const rawExplicitTrade = options?.trades?.[symbol]
      const normalizedExplicitTrade =
        rawExplicitTrade === undefined
          ? undefined
          : freshNormalizedClosingTrade(
              rawExplicitTrade,
              snapshot.manifest.observedAt,
              effectivePolicy.maximumTradeAgeMs,
              marketFeatureClockSkewAllowanceMs,
            )
      const priorBarCloseMicros = options?.priorBarCloseMicros?.[symbol] ?? snapshotAnchors.priorBarCloseMicros[symbol]
      const trade =
        normalizedExplicitTrade ??
        snapshotAnchors.trades[symbol] ??
        (priorBarCloseMicros === undefined ? (rawExplicitTrade ?? null) : null)
      const guarded = guardEquityClosingQuote({
        symbol,
        positionSide,
        urgency,
        observedAt: snapshot.manifest.observedAt,
        quote: {
          bidPriceMicros: prices.success.bid,
          askPriceMicros: prices.success.ask,
          eventAt: quote.eventAt,
          ingestedAt: quote.ingestedAt,
        },
        bidSize: quote.bidSize,
        askSize: quote.askSize,
        trade,
        ...(priorBarCloseMicros === undefined ? {} : { priorBarCloseMicros }),
        maximumQuoteAgeMs: snapshot.manifest.maximumQuoteAgeMs,
        clockSkewAllowanceMs: marketFeatureClockSkewAllowanceMs,
        policy: effectivePolicy,
      })
      if (Result.isFailure(guarded)) {
        return Result.fail(
          new IntradayMarketDataFailure({
            operation: 'close-quote-not-ready',
            message: `closing quote for ${symbol} rejected by guarded exit pricing (${guarded.failure.reason}): ${guarded.failure.message}`,
            cause: guarded.failure,
            symbol,
            eventAt: quote.eventAt,
          }),
        )
      }
      if (guarded.success.anchorSource === 'trade-anchored' || guarded.success.anchorSource === 'bar-anchored') {
        const executableQuoteMicros = positionSide === 'SHORT' ? prices.success.ask : prices.success.bid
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
          adverseDiffMicros * EXIT_PRICING_BPS_SCALE >
            BigInt(effectivePolicy.maximumExitCollarBps) * anchorPriceMicros ||
          totalDiffMicros * EXIT_PRICING_BPS_SCALE >
            BigInt(effectivePolicy.maximumDisplayedSpreadBps) * anchorPriceMicros
        ) {
          return Result.fail(
            new IntradayMarketDataFailure({
              operation: 'close-quote-not-ready',
              message: `closing quote for ${symbol} executable boundary diverges from corroborated ${guarded.success.anchorSource} anchor`,
              cause: guarded.success,
              symbol,
              eventAt: quote.eventAt,
            }),
          )
        }
      }
      if (urgency === 'PASSIVE_TIMED') {
        guardedPassiveLimitBySymbol.set(symbol, {
          side: positionSide,
          limitPriceMicros: guarded.success.limitPriceMicros,
        })
      }
    }
  }
  const basePrices = adverseQuotePrices(snapshot, symbols)
  if (Result.isFailure(basePrices) || guardedPassiveLimitBySymbol.size === 0) return basePrices
  const bidPriceMicros = { ...basePrices.success.bidPriceMicros }
  const askPriceMicros = { ...basePrices.success.askPriceMicros }
  for (const [symbol, { side, limitPriceMicros }] of guardedPassiveLimitBySymbol) {
    if (side === 'LONG') {
      bidPriceMicros[symbol] = limitPriceMicros.toString()
      const currentAsk = askPriceMicros[symbol]
      if (currentAsk !== undefined && limitPriceMicros > BigInt(currentAsk)) {
        askPriceMicros[symbol] = limitPriceMicros.toString()
      }
    } else {
      askPriceMicros[symbol] = limitPriceMicros.toString()
      const currentBid = bidPriceMicros[symbol]
      if (currentBid !== undefined && limitPriceMicros < BigInt(currentBid)) {
        bidPriceMicros[symbol] = limitPriceMicros.toString()
      }
    }
  }
  return Result.succeed({
    bidPriceMicros: Object.freeze(bidPriceMicros),
    askPriceMicros: Object.freeze(askPriceMicros),
  })
}
