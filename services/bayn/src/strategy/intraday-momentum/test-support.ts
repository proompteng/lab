import { decideIntradayMomentum } from './decision'
import type { IntradayMomentumStrategyDefinition, IntradayMomentumMarketContext } from './model'
import type { VerifiedStrategyContext } from '../core'
import { Result } from 'effect'
import { equityClockSession } from '../../equity-hours'
import type { JevProtocol } from '../../jev/protocol'
import type { MarketCalendarObservation } from '../../broker/alpaca/model'
import { canonicalHashV1Result } from '../../hash'
import { IntradaySnapshotPurpose, type IntradaySnapshotRequest } from '../../market-data/intraday/model'
import type { IntradayMarketSnapshot } from '../../market-data/intraday/model'
import { utcInstantFromEpochMillis } from '../../time'
import type { IntradayMomentumProtocol } from './protocol'
import { compareCodePoint } from '../../compare'

export const intradayTestArchiveTopics = Object.freeze({
  bars: 'torghut.bars.1m.v1',
  quotes: 'torghut.quotes.v1',
  trades: 'torghut.trades.v1',
} as const)

export const makeIntradayMomentumTestSnapshot = (
  inputProtocol:
    | Pick<IntradayMomentumProtocol, 'delayClass' | 'feed' | 'universe' | 'universeId' | 'universeSymbolHash'>
    | JevProtocol,
  request: IntradaySnapshotRequest,
  premiums: Readonly<Record<string, number>> = {},
  basePrice = 100,
  bidSizes: Readonly<Record<string, number>> = {},
): IntradayMarketSnapshot & { readonly manifest: { readonly calendar: MarketCalendarObservation } } => {
  const protocol =
    'marketProfiles' in inputProtocol
      ? inputProtocol.marketProfiles.find((profile) => profile.feed === 'iex')
      : inputProtocol
  if (protocol === undefined) throw new Error('Equity fixture requires its declared source profile')
  if (request.calendar.schemaVersion === 'bayn.continuous-market-hours.v1')
    throw new Error('equity fixture requires exchange hours')
  const rangeStartEpoch = Date.parse(request.rangeStartAt)
  const rangeMinutes = (Date.parse(request.rangeEndAt) - rangeStartEpoch) / 60_000
  const requestedSymbols = request.symbols ?? request.universe
  const identity = (
    symbol: string,
    sourceTopic: string,
    sourceOffset: number,
    eventAt: string,
    ingestedAt: string = request.observedAt,
  ) => ({
    provider: 'alpaca' as const,
    universeId: protocol.universeId,
    universeSymbolHash: protocol.universeSymbolHash,
    feed: protocol.feed,
    marketSession: protocol.feed === 'iex' ? (equityClockSession(eventAt) ?? 'regular') : ('regular' as const),
    delayClass: protocol.delayClass,
    symbol,
    eventAt,
    ingestedAt,
    sourceTopic,
    sourcePartition: 0,
    sourceOffset: String(sourceOffset),
    schemaVersion: 1 as const,
  })
  const compareRecords = (left: { eventAt: string; symbol: string }, right: { eventAt: string; symbol: string }) =>
    compareCodePoint(left.eventAt, right.eventAt) || compareCodePoint(left.symbol, right.symbol)
  const quoteOnly = request.purpose !== undefined
  const bars =
    quoteOnly &&
    request.purpose !== IntradaySnapshotPurpose.ProtectionExcursion &&
    request.purpose !== IntradaySnapshotPurpose.BreadthRegime
      ? []
      : requestedSymbols
          .flatMap((symbol, symbolIndex) =>
            Array.from({ length: rangeMinutes }, (_, minute) => ({
              ...identity(
                symbol,
                intradayTestArchiveTopics.bars,
                symbolIndex * rangeMinutes + minute + 1,
                utcInstantFromEpochMillis(rangeStartEpoch + minute * 60_000),
                utcInstantFromEpochMillis(rangeStartEpoch + (minute + 1) * 60_000),
              ),
              channel: 'bars' as const,
              final: true,
              open: basePrice,
              high: basePrice * 1.01,
              low: basePrice * 0.99,
              close: basePrice,
              volume: 1_000,
              vwap: basePrice,
              tradeCount: '100',
            })),
          )
          .toSorted(compareRecords)
  const quoteAt = utcInstantFromEpochMillis(Date.parse(request.observedAt) - 1_000)
  const halfSpread = basePrice * 0.0001
  const quotes = requestedSymbols
    .map((symbol, index) => {
      const midpoint = basePrice * (1 + (premiums[symbol] ?? 0))
      return {
        ...identity(symbol, intradayTestArchiveTopics.quotes, index + 1, quoteAt, quoteAt),
        bidPrice: midpoint - halfSpread,
        bidSize: bidSizes[symbol] ?? 100,
        askPrice: midpoint + halfSpread,
        askSize: 100,
      }
    })
    .toSorted(compareRecords)
  const trades = quoteOnly
    ? []
    : requestedSymbols
        .map((symbol, index) => {
          const price = basePrice * (1 + (premiums[symbol] ?? 0))
          return {
            ...identity(symbol, intradayTestArchiveTopics.trades, index + 1, quoteAt, quoteAt),
            price,
            size: 10,
          }
        })
        .toSorted(compareRecords)
  const lineage = [
    { sourceTopic: intradayTestArchiveTopics.bars, recordCount: bars.length },
    { sourceTopic: intradayTestArchiveTopics.quotes, recordCount: quotes.length },
    { sourceTopic: intradayTestArchiveTopics.trades, recordCount: trades.length },
  ]
    .filter(({ recordCount }) => recordCount > 0)
    .sort((left, right) => compareCodePoint(left.sourceTopic, right.sourceTopic))
    .map(({ sourceTopic, recordCount }) => ({
      sourceTopic,
      sourcePartition: 0,
      firstOffset: '1',
      lastOffset: String(recordCount),
      recordCount,
    }))
  const material = {
    schemaVersion: 'bayn.intraday-market-snapshot.v1' as const,
    sessionDate: request.sessionDate,
    calendar: request.calendar,
    rangeStartAt: request.rangeStartAt,
    rangeEndAt: request.rangeEndAt,
    observedAt: request.observedAt,
    universeId: request.universeId,
    universeSymbolHash: request.universeSymbolHash,
    ...(request.symbols === undefined ? {} : { universe: [...request.universe].sort() }),
    symbols: [...requestedSymbols].sort(),
    ...(request.purpose === undefined ? {} : { purpose: request.purpose }),
    feed: request.feed,
    delayClass: request.delayClass,
    sourceTopics: request.sourceTopics,
    archiveWatermarks: [...request.archiveWatermarks].sort((left, right) =>
      compareCodePoint(left.sourceTopic, right.sourceTopic),
    ),
    maximumQuoteAgeMs: request.maximumQuoteAgeMs,
    minimumWatermarkLagMs: request.minimumWatermarkLagMs,
    barCount: bars.length,
    quoteCount: quotes.length,
    tradeCount: trades.length,
    barsContentHash: Result.getOrThrow(canonicalHashV1Result(bars)),
    quotesContentHash: Result.getOrThrow(canonicalHashV1Result(quotes)),
    tradesContentHash: Result.getOrThrow(canonicalHashV1Result(trades)),
    lineage,
  }
  const contentHash = Result.getOrThrow(canonicalHashV1Result(material))
  return {
    bars,
    quotes,
    trades,
    latestQuotes: Object.fromEntries(quotes.map((quote) => [quote.symbol, quote])),
    manifest: {
      ...material,
      contentHash,
      snapshotId: Result.getOrThrow(canonicalHashV1Result({ ...material, contentHash })),
    },
  }
}

export const makeIntradayMomentumDefinition = (
  protocol: IntradayMomentumProtocol,
): IntradayMomentumStrategyDefinition => ({
  name: 'intraday-momentum',
  holdingPeriod: 'INTRADAY',
  parameters: protocol,
  decide: (context: VerifiedStrategyContext<IntradayMomentumMarketContext>) =>
    decideIntradayMomentum(context.market, protocol),
})
