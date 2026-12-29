import { Result } from 'effect'

import { normalizeMarketCalendarResult } from '@/src/broker/alpaca/normalizers'
import { AccountStatus, ReconciliationStatus } from '@/src/execution/contracts'
import type { EquityShortEligibility } from '@/src/execution/equity-short'
import { sha256 } from '@/src/hash'
import { JevPurpose, type JevPortfolio } from '@/src/jev/portfolio'
import { BarPublicationPolicy } from '@/src/market-data/intraday/bar-publication'
import type { IntradayBar, IntradayQuote } from '@/src/market-data/intraday/model'
import type { IntradayAlphaTrailingBaseline } from '@/src/market-data/intraday/trailing-baseline'
import { KafkaBootstrapTimestampPolicy, type KafkaBootstrapEvidence } from '@/src/market-data/streaming/bootstrap'
import type { StrategyMarketSnapshot, StreamingSnapshotManifest } from '@/src/market-data/streaming/snapshot'
import { quantityScale } from '@/src/quantity'
import type { Panel } from '@/src/strategy/deterministic-intraday-core/model'
import type { IntradayAlphaFundingObservation } from '@/src/strategy/intraday-alpha/exit-plan'
import { intradayAlphaEquityMarketProfile } from '@/src/strategy/intraday-alpha/policy'
import { utcInstantFromEpochMillis } from '@/src/time'
import type { Quotes } from '../intraday-shadow/book'
import { minuteMs } from '../intraday-shadow/data'
import type { ShadowSession, V4AssetShortInfo } from '../intraday-shadow/market'
import { shadowAccountId, sharedProtocol, v4AllSymbols } from './policy'
import { formatNYWallTime, requireIsoDate } from './types'

export const buildV4ShadowSnapshot = (input: {
  readonly day: ShadowSession
  readonly throughMinute: number
  readonly observedAtMs: number
  readonly panel: Panel
  readonly indications: Quotes
}): StrategyMarketSnapshot => {
  const { day, throughMinute, observedAtMs, panel, indications } = input
  const sessionDate = requireIsoDate(day.session)
  const wall = formatNYWallTime(day.minutes)
  const calendar = Result.getOrThrow(
    normalizeMarketCalendarResult(
      [
        {
          date: sessionDate,
          open: wall.open,
          close: wall.close,
          session_open: '0400',
          session_close: '2000',
        },
      ],
      {
        start: sessionDate,
        end: sessionDate,
      },
    ),
  )
  const rangeStartAt = utcInstantFromEpochMillis(day.openMs)
  const rangeEndAt = utcInstantFromEpochMillis(day.openMs + (throughMinute + 1) * minuteMs)
  const observedAt = utcInstantFromEpochMillis(observedAtMs)

  const bars: IntradayBar[] = []
  let offsetCounter = 1
  for (const symbol of v4AllSymbols) {
    const series = panel[symbol]
    if (series === undefined) continue
    const limit = Math.min(series.length, throughMinute + 1)
    for (let m = 0; m < limit; m++) {
      const bar = series[m]
      if (bar === null || bar === undefined) continue
      const barStartMs = day.openMs + m * minuteMs
      bars.push({
        provider: 'alpaca',
        universeId: intradayAlphaEquityMarketProfile.universeId,
        universeSymbolHash: intradayAlphaEquityMarketProfile.universeSymbolHash,
        feed: 'iex',
        marketSession: 'regular',
        delayClass: 'real_time_exchange_only',
        symbol,
        eventAt: utcInstantFromEpochMillis(barStartMs),
        ingestedAt: utcInstantFromEpochMillis(barStartMs + minuteMs),
        sourceTopic: intradayAlphaEquityMarketProfile.sourceTopics.bars,
        sourcePartition: 0,
        sourceOffset: String(offsetCounter++),
        schemaVersion: 1,
        channel: 'bars',
        final: true,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volume: bar.volume,
        vwap: bar.vwap,
        tradeCount: null,
      })
    }
  }

  const latestQuotes: Record<string, IntradayQuote> = {}
  const quotes: IntradayQuote[] = []
  for (const symbol of v4AllSymbols) {
    const q = indications[symbol]
    if (q === null || q === undefined) continue
    const quoteRecord: IntradayQuote = {
      provider: 'alpaca',
      universeId: intradayAlphaEquityMarketProfile.universeId,
      universeSymbolHash: intradayAlphaEquityMarketProfile.universeSymbolHash,
      feed: 'iex',
      marketSession: 'regular',
      delayClass: 'real_time_exchange_only',
      symbol,
      eventAt: q.at,
      ingestedAt: observedAt,
      sourceTopic: intradayAlphaEquityMarketProfile.sourceTopics.quotes,
      sourcePartition: 0,
      sourceOffset: String(offsetCounter++),
      schemaVersion: 1,
      bidPrice: q.bid,
      bidSize: q.bidSize,
      askPrice: q.ask,
      askSize: q.askSize,
    }
    latestQuotes[symbol] = quoteRecord
    quotes.push(quoteRecord)
  }

  const snapshotId = sha256(JSON.stringify([day.session, throughMinute, observedAt, bars.length, quotes.length]))
  const bootstrap: KafkaBootstrapEvidence = {
    schemaVersion: 'bayn.kafka-bootstrap.v1',
    epoch: 'shadow-iex',
    observedAtMs,
    lowerTimestampMs: day.openMs,
    timestampPolicy: KafkaBootstrapTimestampPolicy.ProducerClock,
    partitions: [],
  }
  const manifest: StreamingSnapshotManifest = {
    schemaVersion: 'bayn.streaming-market-snapshot.v1',
    snapshotId,
    contentHash: snapshotId,
    sessionDate,
    calendar,
    rangeStartAt,
    rangeEndAt,
    observedAt,
    universeId: intradayAlphaEquityMarketProfile.universeId,
    universeSymbolHash: intradayAlphaEquityMarketProfile.universeSymbolHash,
    universe: intradayAlphaEquityMarketProfile.universe,
    symbols: v4AllSymbols,
    candidateExclusions: [],
    feed: 'iex',
    delayClass: 'real_time_exchange_only',
    sourceTopics: intradayAlphaEquityMarketProfile.sourceTopics,
    maximumQuoteAgeMs: sharedProtocol.maximumQuoteAgeMs,
    minimumWatermarkLagMs: 0,
    barCount: bars.length,
    quoteCount: quotes.length,
    tradeCount: 0,
    barsContentHash: sha256(JSON.stringify([snapshotId, 'bars', bars.length])),
    quotesContentHash: sha256(JSON.stringify([snapshotId, 'quotes', quotes.length])),
    tradesContentHash: sha256(JSON.stringify([snapshotId, 'trades', 0])),
    lineage: [],
    streaming: {
      schemaVersion: 'bayn.streaming-input-cut.v1',
      barPublicationPolicy: BarPublicationPolicy.ObservedHistory,
      bootstrap,
      positions: [],
      sequence: throughMinute + 1,
      records: [],
      features: [],
    },
  }
  return {
    manifest,
    bars,
    quotes,
    trades: [],
    latestQuotes,
  }
}

export const buildShortEligibilityMap = (
  accountId: string,
  assets: Readonly<Record<string, V4AssetShortInfo>>,
  observedAt: string,
): Readonly<Record<string, EquityShortEligibility>> => {
  const accountHash = sha256(`v4-shadow-account:${accountId}`)
  const configurationHash = sha256(`v4-shadow-config:${accountId}:margin-short`)
  const out: Record<string, EquityShortEligibility> = {}
  for (const [symbol, info] of Object.entries(assets)) {
    out[symbol] = {
      schemaVersion: 'bayn.equity-short-eligibility.v1',
      accountId,
      symbol,
      accountHash,
      configurationHash,
      assetHash: info.assetHash,
      accountObservedAt: observedAt,
      configurationObservedAt: observedAt,
      assetObservedAt: info.observedAt,
      accountActive: true,
      shortingEnabled: true,
      noShorting: false,
      assetActive: info.assetActive,
      tradable: info.tradable,
      marginable: info.marginable,
      shortable: info.shortable,
      easyToBorrow: info.easyToBorrow,
    }
  }
  return Object.freeze(out)
}

export const makeShadowFundingObservation = (input: {
  readonly snapshot: StrategyMarketSnapshot
  readonly trailingBaseline: IntradayAlphaTrailingBaseline
  readonly observedAt: string
  readonly equityMicros: string
  readonly occupiedSymbols: readonly string[]
}): IntradayAlphaFundingObservation => {
  const { snapshot, trailingBaseline, observedAt, equityMicros, occupiedSymbols } = input
  const hash = sha256(JSON.stringify([snapshot.manifest.snapshotId, observedAt, equityMicros, occupiedSymbols]))
  const portfolio: JevPortfolio = {
    purpose: JevPurpose.Entry,
    brokerState: {
      account: {
        schemaVersion: 'bayn.paper-account-snapshot.v2',
        accountId: shadowAccountId,
        status: AccountStatus.Active,
        currency: 'USD',
        equityMicros,
        cashMicros: equityMicros,
        buyingPowerMicros: (BigInt(equityMicros) * 2n).toString(),
        cryptoFeeTier: null,
        observedAt,
      },
      positions: occupiedSymbols.map((symbol) => ({
        schemaVersion: 'bayn.position.v2',
        accountId: shadowAccountId,
        symbol,
        quantityAtoms: quantityScale.toString(),
        averageEntryPriceMicros: '100000000',
        costBasisMicros: '100000000',
        marketPriceMicros: '100000000',
        marketValueMicros: '100000000',
        unrealizedPnlMicros: '0',
        observedAt,
      })),
      positionsObservedAt: observedAt,
      orders: [],
      ordersObservedAt: observedAt,
      unknownOrderCount: 0,
      reconciliation: {
        schemaVersion: 'bayn.paper-reconciliation.v1',
        reconciliationId: hash,
        accountId: shadowAccountId,
        expectedHash: hash,
        observedHash: hash,
        contentHash: hash,
        status: ReconciliationStatus.Exact,
        discrepancies: [],
        reconciledAt: observedAt,
      },
      accountingHash: hash,
    },
  }
  return {
    snapshot,
    portfolio,
    observedAt,
    contentHash: hash,
    trailingBaseline,
  }
}
