import {
  isOwnedMarketSnapshot,
  type StrategyMarketSnapshot,
  type VerifiedStrategyMarketSnapshot,
} from '../market-data/streaming/snapshot'
import { Data, Effect, Result, Schema } from 'effect'

import { quantizeInstrumentPriceMicros } from '../broker/alpaca-price'
import type { OperationalError } from '../errors'
import {
  type ExitPositionSide,
  type ExitUrgency,
  type GuardedExitPricingPolicy,
  type GuardedExitTrade,
} from '../execution/exit-pricing'
import { freezeEvidence, isFrozenEvidence } from '../immutable-evidence'
import { instrumentMarket, MarketKind } from '../instruments'
import { priceNumberToMicros } from '../strategy/execution-model/fixed-point'
import { intradayAgeNanos, millisecondsAsNanos } from '../market-data/intraday/time'
import { type IntradayMarketDataService, type IntradaySnapshotQuery } from '../market-data/intraday/model'
import { strictParseOptions } from '../schemas'
import { withObservedStage } from '../telemetry'
import { ExecutionMarketDataBindingSchema, type ExecutionMarketDataBinding } from '../shadow-decision-contract'
import {
  effectiveClosingExitPricingPolicy,
  evaluateGuardedEquityClosingQuote,
  extractSnapshotClosingAnchors,
  type SnapshotClosingAnchors,
} from '../shadow-decision-contract/closing-anchors'
import { markOwnedExecutionMarketDataBinding } from '../shadow-decision-contract/market-data-binding'

export { extractSnapshotClosingAnchors, type SnapshotClosingAnchors }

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

export const adverseClosingQuotePrices = (
  snapshot: StrategyMarketSnapshot,
  symbols: readonly string[],
  options?: AdverseClosingQuoteOptions,
): Result.Result<AdverseQuotePrices, IntradayMarketDataFailure> => {
  const maximumQuoteAge = millisecondsAsNanos(snapshot.manifest.maximumQuoteAgeMs)
  const urgency: ExitUrgency = options?.urgency ?? 'URGENT_CLOSE'
  const effectivePolicy = effectiveClosingExitPricingPolicy(snapshot, options?.policy)
  const snapshotAnchors = extractSnapshotClosingAnchors(snapshot, symbols, {
    maximumTradeAgeMs: effectivePolicy.maximumTradeAgeMs,
    tightQuoteAnchorSpreadBps: effectivePolicy.tightSpreadThresholdBps,
  })
  const supplementalAnchors =
    options?.trades === undefined && options?.priorBarCloseMicros === undefined
      ? undefined
      : {
          ...(options.trades === undefined ? {} : { trades: options.trades }),
          ...(options.priorBarCloseMicros === undefined ? {} : { priorBarCloseMicros: options.priorBarCloseMicros }),
        }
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
      const guarded = evaluateGuardedEquityClosingQuote({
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
        maximumQuoteAgeMs: snapshot.manifest.maximumQuoteAgeMs,
        policy: effectivePolicy,
        snapshotAnchors,
        ...(supplementalAnchors === undefined ? {} : { supplementalAnchors }),
      })
      if (Result.isFailure(guarded)) {
        if (guarded.failure._tag === 'GuardedPricingFailure') {
          return Result.fail(
            new IntradayMarketDataFailure({
              operation: 'close-quote-not-ready',
              message: `closing quote for ${symbol} rejected by guarded exit pricing (${guarded.failure.cause.reason}): ${guarded.failure.cause.message}`,
              cause: guarded.failure.cause,
              symbol,
              eventAt: quote.eventAt,
            }),
          )
        }
        return Result.fail(
          new IntradayMarketDataFailure({
            operation: 'close-quote-not-ready',
            message: `closing quote for ${symbol} executable boundary diverges from corroborated ${guarded.failure.decision.anchorSource} anchor`,
            cause: guarded.failure.decision,
            symbol,
            eventAt: quote.eventAt,
          }),
        )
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
