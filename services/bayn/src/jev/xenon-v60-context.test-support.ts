import { createHash } from 'node:crypto'
import { Result } from 'effect'

import { resolveBaynFeatureFlagsOverride } from '../feature-flags/catalog'
import { regularEquitySessions } from '../market-hours'
import { incorporateMarketRecord } from '../market-data/streaming/projection'
import { constructStreamingSnapshot } from '../market-data/streaming/snapshot'
import { WebullSession } from '../market-data/webull-contract'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from './native.test-support'
import { makeJevObservation, ownJevObservation } from './observation'
import { JevPurpose } from './portfolio'
import { candidateJevProtocolV59Document, candidateJevProtocolV60Document } from './protocol'
import { v59SessionFixture } from './v59-xenon-cutover.test-support'

export const v60ObservedOnFlags = resolveBaynFeatureFlagsOverride({ xenonObservedRanking: true })
export const v60ObservedOffFlags = resolveBaynFeatureFlagsOverride({ xenonObservedRanking: false })

const webullTopic = 'dorvud.webull.raw.v1'

export interface V60WebullBarFixture {
  readonly symbol?: string
  readonly session?: WebullSession
  readonly open: string
  readonly high: string
  readonly low: string
  readonly close: string
  readonly volume: string
}

const makeWebullRecord = (
  endMs: number,
  offset: string,
  bar: Omit<V60WebullBarFixture, 'symbol'> & { readonly symbol: string },
) => {
  const receivedAtMs = endMs + 400
  const bytes = Buffer.from(
    JSON.stringify({
      result: [
        {
          symbol: bar.symbol,
          delay_minutes: '0',
          result: [
            {
              time: new Date(endMs - 60_000).toISOString().replace('Z', '+0000'),
              trading_session: bar.session ?? WebullSession.Regular,
              open: bar.open,
              high: bar.high,
              low: bar.low,
              close: bar.close,
              volume: bar.volume,
            },
          ],
        },
      ],
    }),
  )
  return {
    topic: webullTopic,
    partition: 0,
    offset,
    timestampMs: receivedAtMs,
    value: JSON.stringify({
      version: 1,
      provider: 'webull',
      feed: 'nasdaq_basic',
      captureId: `9e8cfeb4-538f-42bd-b2bf-${offset.padStart(12, '0')}`,
      receivedAt: new Date(receivedAtMs).toISOString(),
      source: {
        type: 'http',
        endpoint: '/market-data/stocks/bars/list',
        requestedSymbols: [bar.symbol],
        requestBody: JSON.stringify({
          symbols: [bar.symbol],
          category: 'US_STOCK',
          timespan: 'M1',
          count: '5',
          real_time_required: true,
          trading_sessions: 'PRE,RTH,ATH',
          start_time: endMs - 300_000,
          end_time: endMs - 1,
        }),
      },
      payloadBase64: bytes.toString('base64'),
      payloadSha256: createHash('sha256').update(bytes).digest('hex'),
    }),
  }
}

const defaultRetFor = (symbol: string): number =>
  symbol === 'AMD' ? 95 : symbol === 'MSFT' ? 85 : symbol === 'QQQ' ? 35 : symbol === 'NVDA' ? 2 : 15

export interface BuildV60ObservedObservationOptions {
  readonly protocol: typeof candidateJevProtocolV59Document | typeof candidateJevProtocolV60Document
  readonly minute?: number | undefined
  readonly webullBar?: V60WebullBarFixture | undefined
  readonly spyReturnBps?: number | undefined
  readonly includeSpy?: boolean | undefined
  readonly includeTrades?: boolean | undefined
  readonly missingMinutes?: readonly number[] | undefined
  readonly retFor?: ((symbol: string) => number) | undefined
  readonly shortAllowed?: boolean | undefined
}

export const buildV60ObservedObservation = (options: BuildV60ObservedObservationOptions) => {
  const { calendar, sessionDate } = streamingFixtureRequest()
  const session = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!
  const openMs = Date.parse(session.openAt)
  const minute = options.minute ?? 180
  const endMs = openMs + (minute + 1) * 60_000
  const observedAt = new Date(endMs + 1_000).toISOString()
  const portfolio = xenonOpeningPortfolioAt(observedAt)
  const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, options.protocol)
  const draft = nativeJevCycleDraft(protocol, calendar, portfolio.brokerState.account.accountId, 'a'.repeat(64))
  const perSymbol = <T>(get: (symbol: string) => T) =>
    Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
  const raw = makeIntradayMomentumTestSnapshot(
    protocol,
    query,
    perSymbol(() => 0.002),
    100,
    perSymbol(() => 10_000),
  )
  const startMs = Date.parse(query.rangeStartAt)
  const retFor = options.retFor ?? defaultRetFor
  const missingSet = new Set(options.missingMinutes ?? [])
  const closeAtMinute = (symbol: string, t: number) => {
    if (symbol === 'SPY' && options.spyReturnBps !== undefined) {
      const lookback = Math.min(5, minute)
      const anchor = minute - lookback
      const frac = lookback === 0 ? 1 : t <= anchor ? 0 : Math.min(1, (t - anchor) / lookback)
      return 100 * (1 + (options.spyReturnBps * frac) / 10_000)
    }
    if (minute < 30) {
      const frac = minute === 0 ? 1 : Math.max(0, Math.min(1, t / minute))
      return 100 * (1 + (retFor(symbol) * frac) / 10_000)
    }
    const anchor = minute - 30
    const frac = t <= anchor ? 0 : Math.min(1, (t - anchor) / 30)
    return 100 * (1 + (retFor(symbol) * frac) / 10_000)
  }
  const bars = raw.bars
    .filter((bar) => options.includeSpy !== false || bar.symbol !== 'SPY')
    .filter((bar) => {
      if (missingSet.size === 0 || bar.symbol === 'SPY') return true
      const barMinute = Math.round((Date.parse(bar.eventAt) - openMs) / 60_000)
      return !missingSet.has(barMinute)
    })
    .map((bar) => {
      const t = Math.round((Date.parse(bar.eventAt) - startMs) / 60_000)
      const barMinute = Math.round((Date.parse(bar.eventAt) - openMs) / 60_000)
      const close = closeAtMinute(bar.symbol, minute < 30 ? barMinute : t)
      return {
        ...bar,
        open: close * 0.9999,
        high: close * 1.0005,
        low: close * 0.9995,
        close,
        volume: 2_000,
        vwap: close,
      }
    })
  const quotes = raw.quotes.map((quote) => {
    const close = closeAtMinute(quote.symbol, minute)
    return {
      ...quote,
      bidPrice: close - 0.01,
      askPrice: close + 0.01,
      bidSize: 500,
      askSize: 700,
    }
  })
  const trades =
    options.includeTrades === false
      ? []
      : raw.trades.map((trade) => ({
          ...trade,
          price: closeAtMinute(trade.symbol, minute),
        }))
  const { cut } = streamingFixtureFromRaw({ ...raw, bars, quotes, trades }, query)
  let snapshotCut = cut
  if (options.webullBar !== undefined) {
    const webullSymbol = options.webullBar.symbol ?? 'AMD'
    const source = cut.projection.sources.get(query.universeId)!
    const universe = { ...source, topics: { ...source.topics, webullBars: webullTopic } }
    const baseProjection = { ...cut.projection, webull: { ...cut.projection.webull, topic: webullTopic } }
    const projection = incorporateMarketRecord(
      baseProjection,
      makeWebullRecord(endMs, '0', { ...options.webullBar, symbol: webullSymbol }),
      universe,
      endMs + 600,
    )
    const position = { topic: webullTopic, partition: 0, offset: '1' }
    snapshotCut = {
      ...cut,
      projection,
      positions: [...cut.positions, position].toSorted((a, b) => a.topic.localeCompare(b.topic)),
      bootstrap: {
        ...cut.bootstrap,
        partitions: [
          ...cut.bootstrap.partitions,
          { topic: webullTopic, partition: 0, logStartOffset: '0', startOffset: '0', endOffset: '1' },
        ].toSorted((a, b) => a.topic.localeCompare(b.topic)),
      },
    }
  }
  const snapshot = Result.getOrThrow(constructStreamingSnapshot(snapshotCut, query))
  const { xenonHistory, equityShortEligibility } = v59SessionFixture(
    query.candidateSymbols,
    portfolio.brokerState.account.accountId,
    observedAt,
    openMs,
    options.shortAllowed ?? true,
    true,
  )
  const observation = Result.getOrThrow(
    makeJevObservation({
      cycleId: draft.identity.cycleId,
      authorityGenerationHash: 'b'.repeat(64),
      portfolio,
      protocol,
      snapshot,
      xenonHistory,
      equityShortEligibility,
    }),
  )
  const owned = Result.getOrThrow(ownJevObservation(observation.payload))
  const expiresAt = new Date(endMs + 1_000 + protocol.inferenceValidityMs).toISOString()
  return {
    owned,
    observationPayload: observation.payload,
    snapshot,
    protocol,
    openMs,
    observedAt,
    expiresAt,
  }
}
