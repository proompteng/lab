import {
  isOwnedMarketSnapshot,
  type StrategyMarketSnapshot,
  type VerifiedStrategyMarketSnapshot,
} from '../market-data/streaming/snapshot'
import { Data, Effect, Result, Schema } from 'effect'

import { quantizeInstrumentPriceMicros } from '../broker/alpaca-price'
import type { OperationalError } from '../errors'
import {
  guardEquityClosingQuote,
  type ExitPositionSide,
  type GuardedExitPositionMark,
  type GuardedExitPricingPolicy,
} from '../execution/exit-pricing'
import { freezeEvidence, isFrozenEvidence } from '../immutable-evidence'
import { instrumentMarket, MarketKind } from '../instruments'
import { marketFeatureClockSkewAllowanceMs } from '../market-data/features/feature-core'
import { priceNumberToMicros } from '../strategy/execution-model/fixed-point'
import { intradayAgeNanos, millisecondsAsNanos } from '../market-data/intraday/time'
import { type IntradayMarketDataService, type IntradaySnapshotQuery } from '../market-data/intraday/model'
import { strictParseOptions } from '../schemas'
import { withObservedStage } from '../telemetry'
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
  readonly positionMarks?: Readonly<Record<string, GuardedExitPositionMark>>
  readonly policy?: GuardedExitPricingPolicy
}

export interface AdverseClosingQuotePrices extends AdverseQuotePrices {
  readonly displayedSpreadBps: Readonly<Record<string, bigint>>
}

export const adverseClosingQuoteWithSpread = (
  snapshot: StrategyMarketSnapshot,
  symbols: readonly string[],
  options?: AdverseClosingQuoteOptions,
): Result.Result<AdverseClosingQuotePrices, IntradayMarketDataFailure> => {
  const maximumQuoteAge = millisecondsAsNanos(snapshot.manifest.maximumQuoteAgeMs)
  const displayedSpreadBps: Record<string, bigint> = {}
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
      const positionMark = options?.positionMarks?.[symbol]
      const guarded = guardEquityClosingQuote({
        symbol,
        positionSide: options?.positionSides?.[symbol] ?? 'LONG',
        urgency: 'URGENT_CLOSE',
        observedAt: snapshot.manifest.observedAt,
        quote: {
          bidPriceMicros: prices.success.bid,
          askPriceMicros: prices.success.ask,
          eventAt: quote.eventAt,
          ingestedAt: quote.ingestedAt,
        },
        bidSize: quote.bidSize,
        askSize: quote.askSize,
        ...(positionMark === undefined ? {} : { positionMark }),
        trade: null,
        maximumQuoteAgeMs: snapshot.manifest.maximumQuoteAgeMs,
        clockSkewAllowanceMs: marketFeatureClockSkewAllowanceMs,
        ...(options?.policy === undefined ? {} : { policy: options.policy }),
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
      displayedSpreadBps[symbol] = guarded.success.displayedSpreadBps
    }
  }
  return Result.map(adverseQuotePrices(snapshot, symbols), (quoted) => ({
    ...quoted,
    displayedSpreadBps: Object.freeze(displayedSpreadBps),
  }))
}

export const adverseClosingQuotePrices = (
  snapshot: StrategyMarketSnapshot,
  symbols: readonly string[],
  options?: AdverseClosingQuoteOptions,
): Result.Result<AdverseQuotePrices, IntradayMarketDataFailure> =>
  Result.map(adverseClosingQuoteWithSpread(snapshot, symbols, options), ({ bidPriceMicros, askPriceMicros }) => ({
    bidPriceMicros,
    askPriceMicros,
  }))
