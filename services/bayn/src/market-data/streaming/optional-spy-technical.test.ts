import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { canonicalHashV1Result, sha256 } from '../../hash'
import { withProviderSessions } from '../../testing/market-calendar-fixture'
import { featureBarContentHash } from '../features/contract'
import rollingFixture from '../features/fixtures/observed-price-window-v1.json'
import technicalFixture from '../features/fixtures/technical-indicators-v1.json'
import { decodeRollingMarketFeature } from '../features/contract'
import { decodeTechnicalMarketFeature, TechnicalReadiness } from '../features/technical-contract'
import {
  IntradayBenchmarkEvidencePolicy,
  IntradayCandidateEvidencePolicy,
  IntradaySnapshotPurpose,
  type IntradayBar,
  type IntradaySnapshotQuery,
} from '../intraday/model'
import { persistIntradayRecordRows } from '../intraday/verification'
import { KafkaBootstrapTimestampPolicy } from './bootstrap'
import { selectStreamingInputs } from './inputs'
import { emptyStreamingProjection, incorporateMarketRecord, incorporateRecordedMarketValue } from './projection'
import { compactStreamingProjection } from './query-cut'
import { reproduceStreamingSnapshot } from './replay'
import { constructStreamingSnapshot } from './snapshot'

const TECHNICAL_TOPIC = 'torghut.technical-features.v1'
const BASE_START_MS = Date.parse('2026-09-11T13:30:00.000Z')
const WINDOW_MINUTES = 30
const WINDOW_END_MS = BASE_START_MS + WINDOW_MINUTES * 60_000
const OBSERVED_MS = WINDOW_END_MS + 3_000

const baseSymbols = ['SMH', 'SPY'] as const
const universe = {
  universeId: technicalFixture.material.universeId,
  universeSymbolHash: sha256(baseSymbols.join(',')),
  symbols: baseSymbols,
  topics: {
    bars: 'torghut.bars.1m.v1',
    quotes: 'torghut.quotes.v1',
    trades: 'torghut.trades.v1',
    features: 'torghut.market-features.v1',
    technicalFeatures: TECHNICAL_TOPIC,
  },
}

const calendar = withProviderSessions({
  schemaVersion: 'bayn.alpaca-market-calendar-observation.v2' as const,
  source: 'alpaca-v2-calendar' as const,
  requestedRange: { start: '2026-09-11', end: '2026-09-11' },
  timeZone: 'UTC' as const,
  sessions: [{ date: '2026-09-11', openAt: '2026-09-11T13:30:00.000Z', closeAt: '2026-09-11T20:00:00.000Z' }],
})

const makeQuery = (overrides: Partial<IntradaySnapshotQuery> = {}): IntradaySnapshotQuery => ({
  sessionDate: '2026-09-11',
  calendar: { ...calendar, normalizedResponseHash: Result.getOrThrow(canonicalHashV1Result(calendar)) },
  rangeStartAt: new Date(BASE_START_MS).toISOString(),
  rangeEndAt: new Date(WINDOW_END_MS).toISOString(),
  observedAt: new Date(OBSERVED_MS).toISOString(),
  universeId: universe.universeId,
  universeSymbolHash: universe.universeSymbolHash,
  universe: universe.symbols,
  symbols: universe.symbols,
  candidateSymbols: ['SMH'],
  benchmarkSymbols: ['SPY'],
  benchmarkEvidencePolicy: IntradayBenchmarkEvidencePolicy.OptionalSpyBars,
  candidateEvidencePolicy: IntradayCandidateEvidencePolicy.MarketQuotesV2,
  feed: 'iex',
  delayClass: 'real_time_exchange_only',
  sourceTopics: { bars: universe.topics.bars, quotes: universe.topics.quotes, trades: universe.topics.trades },
  maximumQuoteAgeMs: 10_000,
  minimumWatermarkLagMs: 2_000,
  ...overrides,
})

const makePurposeQuery = (purpose: IntradaySnapshotPurpose, symbols: readonly string[]): IntradaySnapshotQuery => ({
  sessionDate: '2026-09-11',
  calendar: { ...calendar, normalizedResponseHash: Result.getOrThrow(canonicalHashV1Result(calendar)) },
  rangeStartAt: new Date(BASE_START_MS).toISOString(),
  rangeEndAt: new Date(WINDOW_END_MS).toISOString(),
  observedAt: new Date(OBSERVED_MS).toISOString(),
  universeId: universe.universeId,
  universeSymbolHash: universe.universeSymbolHash,
  universe: universe.symbols,
  symbols,
  purpose,
  feed: 'iex',
  delayClass: 'real_time_exchange_only',
  sourceTopics: { bars: universe.topics.bars, quotes: universe.topics.quotes, trades: universe.topics.trades },
  maximumQuoteAgeMs: 10_000,
  minimumWatermarkLagMs: 2_000,
})

const makeBars = (symbol: string, offsetBase: number, closeBase: number, minutes = WINDOW_MINUTES): IntradayBar[] =>
  Array.from({ length: minutes }, (_, i) => {
    const eventMs = BASE_START_MS + i * 60_000
    const ingestMs = eventMs + 60_500
    const close = closeBase + i * 0.1
    return {
      provider: 'alpaca',
      feed: 'iex',
      delayClass: 'real_time_exchange_only',
      marketSession: 'regular',
      universeId: universe.universeId,
      universeSymbolHash: universe.universeSymbolHash,
      symbol,
      channel: 'bars',
      final: true,
      schemaVersion: 1,
      eventAt: new Date(eventMs).toISOString(),
      ingestedAt: new Date(ingestMs).toISOString(),
      sourceTopic: universe.topics.bars,
      sourcePartition: 0,
      sourceOffset: String(offsetBase + i),
      open: close - 0.05,
      high: close + 0.25,
      low: close - 0.25,
      close,
      volume: 1_000 + i * 10,
      vwap: close - 0.02,
      tradeCount: '50',
    }
  })

const makeRollingFeature = (symbol: string, bars: readonly IntradayBar[]) => {
  const inputs = bars.map((bar) => ({
    eventTimeNanos: String(BigInt(Date.parse(bar.eventAt)) * 1_000_000n),
    ingestionTimeNanos: String(BigInt(Date.parse(bar.ingestedAt)) * 1_000_000n),
    sourceTopic: bar.sourceTopic,
    sourcePartition: bar.sourcePartition,
    sourceOffset: bar.sourceOffset,
    contentHash: Result.getOrThrow(featureBarContentHash(bar)),
  }))
  const material = {
    ...rollingFixture.material,
    symbol,
    sessionDate: '2026-09-11',
    universeId: universe.universeId,
    universeSymbolHash: universe.universeSymbolHash,
    windowStartMs: BASE_START_MS,
    windowEndMs: WINDOW_END_MS,
    inputs,
    values: {
      referencePriceMicros: String(Math.round(bars[0]!.open * 1_000_000)),
      rangeHighPriceMicros: String(Math.round(Math.max(...bars.map((b) => b.high)) * 1_000_000)),
      rangeLowPriceMicros: String(Math.round(Math.min(...bars.map((b) => b.low)) * 1_000_000)),
      lastClosePriceMicros: String(Math.round(bars.at(-1)!.close * 1_000_000)),
      totalVolumeMicros: String(Math.round(bars.reduce((s, b) => s + b.volume, 0) * 1_000_000)),
    },
  }
  return Result.getOrThrow(
    decodeRollingMarketFeature({
      ...rollingFixture,
      material,
      featureId: Result.getOrThrow(canonicalHashV1Result(material)),
      computedAtMs: WINDOW_END_MS + 1_000,
    }),
  )
}

const makeTechnicalFeature = (
  symbol: string,
  bars: readonly IntradayBar[],
  overrides: {
    readonly computedAtMs?: number
    readonly windowStartMs?: number
    readonly windowEndMs?: number
    readonly sessionDate?: string
    readonly tamperLastOffset?: string
    readonly producerRevision?: string
  } = {},
) => {
  const inputs = bars.map((bar, index) => ({
    eventTimeNanos: String(BigInt(Date.parse(bar.eventAt)) * 1_000_000n),
    ingestionTimeNanos: String(BigInt(Date.parse(bar.ingestedAt)) * 1_000_000n),
    sourceTopic: bar.sourceTopic,
    sourcePartition: bar.sourcePartition,
    sourceOffset:
      overrides.tamperLastOffset !== undefined && index === bars.length - 1
        ? overrides.tamperLastOffset
        : bar.sourceOffset,
    contentHash: Result.getOrThrow(featureBarContentHash(bar)),
  }))
  const lastCloseMicros = String(Math.round(bars.at(-1)!.close * 1_000_000))
  const vwapMicros = String(Math.round((bars.at(-1)!.close - 0.5) * 1_000_000))
  const material = {
    ...technicalFixture.material,
    symbol,
    sessionDate: overrides.sessionDate ?? '2026-09-11',
    universeId: universe.universeId,
    universeSymbolHash: universe.universeSymbolHash,
    windowStartMs: overrides.windowStartMs ?? BASE_START_MS,
    windowEndMs: overrides.windowEndMs ?? WINDOW_END_MS,
    inputs,
    values: {
      ema12PriceMicros: { status: TechnicalReadiness.Ready, value: lastCloseMicros },
      ema26PriceMicros: { status: TechnicalReadiness.Ready, value: lastCloseMicros },
      macdPriceMicros: { status: TechnicalReadiness.Warming, value: null },
      macdSignalPriceMicros: { status: TechnicalReadiness.Warming, value: null },
      macdHistogramPriceMicros: { status: TechnicalReadiness.Warming, value: null },
      rsi14Micros: { status: TechnicalReadiness.Ready, value: '55000000' },
      bollingerMiddlePriceMicros: { status: TechnicalReadiness.Ready, value: lastCloseMicros },
      bollingerUpperPriceMicros: {
        status: TechnicalReadiness.Ready,
        value: String(Number(lastCloseMicros) + 1_000_000),
      },
      bollingerLowerPriceMicros: {
        status: TechnicalReadiness.Ready,
        value: String(Number(lastCloseMicros) - 1_000_000),
      },
      weightedClose5mPriceMicros: { status: TechnicalReadiness.Ready, value: lastCloseMicros },
      weightedCloseSessionPriceMicros: { status: TechnicalReadiness.Ready, value: lastCloseMicros },
      vwap5mPriceMicros: { status: TechnicalReadiness.Ready, value: vwapMicros },
      vwapSessionPriceMicros: { status: TechnicalReadiness.Ready, value: vwapMicros },
      realizedVolatility60ReturnsPpm: { status: TechnicalReadiness.Warming, value: null },
    },
  }
  return Result.getOrThrow(
    decodeTechnicalMarketFeature({
      ...technicalFixture,
      producerRevision: overrides.producerRevision ?? 'rev-1',
      material,
      featureId: Result.getOrThrow(canonicalHashV1Result(material)),
      computedAtMs: overrides.computedAtMs ?? WINDOW_END_MS + 1_000,
    }),
  )
}

const buildProjection = (
  options: {
    readonly spyBars?: readonly IntradayBar[]
    readonly includeSpyQuote?: boolean
    readonly includeSpyTrade?: boolean
    readonly spyQuoteEventAt?: string
    readonly spyQuoteBid?: number
    readonly spyQuoteAsk?: number
    readonly spyTradeEventAt?: string
    readonly spyTechRecord?: {
      readonly value: string
      readonly offset: string
      readonly availableAtMs: number
      readonly timestampMs?: number
    }
    readonly includeSmhTech?: boolean
  } = {},
) => {
  const smhBars = makeBars('SMH', 0, 250)
  const spyBars = options.spyBars ?? makeBars('SPY', 100, 580)
  let state = emptyStreamingProjection('optional-spy-tech', TECHNICAL_TOPIC)

  for (const bar of [...smhBars, ...spyBars]) {
    state = incorporateRecordedMarketValue(state, bar, universe, WINDOW_END_MS + 1_500)
  }

  for (const channel of ['quotes', 'trades'] as const) {
    state = incorporateMarketRecord(
      state,
      {
        topic: universe.topics[channel],
        partition: 0,
        offset: '0',
        value: JSON.stringify({
          provider: 'alpaca',
          feed: 'iex',
          delayClass: 'real_time_exchange_only',
          marketSession: 'regular',
          channel,
          symbol: 'SMH',
          eventTs: new Date(WINDOW_END_MS + 2_000).toISOString(),
          ingestTs: new Date(WINDOW_END_MS + 2_000).toISOString(),
          version: 2,
          payload: {
            t: new Date(WINDOW_END_MS + 2_000).toISOString(),
            ...(channel === 'quotes' ? { bp: 252.9, ap: 253.0, bs: 200, as: 200 } : { p: 252.95, s: 100 }),
          },
        }),
      },
      universe,
      WINDOW_END_MS + 2_000,
    )
  }

  if (options.includeSpyQuote) {
    const qAt = options.spyQuoteEventAt ?? new Date(WINDOW_END_MS + 2_000).toISOString()
    state = incorporateMarketRecord(
      state,
      {
        topic: universe.topics.quotes,
        partition: 0,
        offset: '1',
        value: JSON.stringify({
          provider: 'alpaca',
          feed: 'iex',
          delayClass: 'real_time_exchange_only',
          marketSession: 'regular',
          channel: 'quotes',
          symbol: 'SPY',
          eventTs: qAt,
          ingestTs: qAt,
          version: 2,
          payload: { t: qAt, bp: options.spyQuoteBid ?? 0, ap: options.spyQuoteAsk ?? 0, bs: 0, as: 0 },
        }),
      },
      universe,
      WINDOW_END_MS + 2_000,
    )
  }

  if (options.includeSpyTrade) {
    const tAt = options.spyTradeEventAt ?? new Date(WINDOW_END_MS - 300_000).toISOString()
    state = incorporateMarketRecord(
      state,
      {
        topic: universe.topics.trades,
        partition: 0,
        offset: '1',
        value: JSON.stringify({
          provider: 'alpaca',
          feed: 'iex',
          delayClass: 'real_time_exchange_only',
          marketSession: 'regular',
          channel: 'trades',
          symbol: 'SPY',
          eventTs: tAt,
          ingestTs: tAt,
          version: 2,
          payload: { t: tAt, p: 582.5, s: 100 },
        }),
      },
      universe,
      WINDOW_END_MS + 2_000,
    )
  }

  state = incorporateMarketRecord(
    state,
    {
      topic: universe.topics.features,
      partition: 0,
      offset: '0',
      value: JSON.stringify(makeRollingFeature('SMH', smhBars)),
    },
    universe,
    WINDOW_END_MS + 2_000,
  )

  if (options.includeSmhTech !== false) {
    const smhTech = makeTechnicalFeature('SMH', smhBars)
    state = incorporateMarketRecord(
      state,
      {
        topic: TECHNICAL_TOPIC,
        partition: 0,
        offset: '0',
        timestampMs: smhTech.computedAtMs,
        value: JSON.stringify(smhTech),
      },
      universe,
      WINDOW_END_MS + 2_100,
    )
  }

  if (options.spyTechRecord !== undefined) {
    state = incorporateMarketRecord(
      state,
      {
        topic: TECHNICAL_TOPIC,
        partition: 0,
        offset: options.spyTechRecord.offset,
        ...(options.spyTechRecord.timestampMs === undefined ? {} : { timestampMs: options.spyTechRecord.timestampMs }),
        value: options.spyTechRecord.value,
      },
      universe,
      options.spyTechRecord.availableAtMs,
    )
  }

  return { state, smhBars, spyBars }
}

const makeCut = (projection: ReturnType<typeof buildProjection>['state']) => {
  const positions = Object.values(universe.topics)
    .sort()
    .map((source) => ({
      topic: source,
      partition: 0,
      offset: String(BigInt(projection.offsets.get(`${source}:0`) ?? '-1') + 1n),
    }))
  return {
    projection,
    positions,
    bootstrap: {
      schemaVersion: 'bayn.kafka-bootstrap.v1' as const,
      epoch: projection.epoch,
      observedAtMs: WINDOW_END_MS + 1_000,
      lowerTimestampMs: BASE_START_MS - 5_000,
      timestampPolicy: KafkaBootstrapTimestampPolicy.ProducerClock,
      partitions: positions.map((position) => ({
        topic: position.topic,
        partition: position.partition,
        logStartOffset: '0',
        startOffset: '0',
        endOffset: position.offset,
      })),
    },
  }
}

describe('optional SPY benchmark technical evidence in streaming inputs', () => {
  test('includes present exact-window SPY technical receipt without SPY quote, trade, or rolling feature', () => {
    const spyBars = makeBars('SPY', 100, 580)
    const spyTech = makeTechnicalFeature('SPY', spyBars)
    const { state } = buildProjection({
      spyBars,
      spyTechRecord: {
        value: JSON.stringify(spyTech),
        offset: '1',
        availableAtMs: WINDOW_END_MS + 2_200,
        timestampMs: spyTech.computedAtMs,
      },
    })
    const query = makeQuery()
    const selected = Result.getOrThrow(selectStreamingInputs(state, query))

    expect(selected.technical?.features.map((f) => f.value.material.symbol)).toEqual(['SMH', 'SPY'])
    expect(selected.technical?.unavailableSymbols).toEqual([])
    expect(selected.featureReceipts.map((f) => f.value.material.symbol)).toEqual(['SMH'])
    expect(selected.quotes.map((q) => q.symbol)).toEqual(['SMH'])
    expect(selected.trades.map((t) => t.symbol)).toEqual(['SMH'])
    expect(selected.exclusions.size).toBe(0)

    const cut = makeCut(state)
    const snapshot = Result.getOrThrow(constructStreamingSnapshot(cut, query))
    expect(snapshot.manifest.streaming.technical?.features.map((f) => f.value.material.symbol)).toEqual(['SMH', 'SPY'])
    expect(snapshot.manifest.streaming.technical?.unavailableSymbols).toEqual([])
    expect(snapshot.manifest.streaming.features.map((f) => f.value.material.symbol)).toEqual(['SMH'])
    expect(snapshot.manifest.quoteCount).toBe(1)
    expect(snapshot.manifest.tradeCount).toBe(1)
    expect(snapshot.manifest.candidateExclusions).toEqual([])

    const rows = Result.getOrThrow(persistIntradayRecordRows(snapshot))
    const replayed = Result.getOrThrow(reproduceStreamingSnapshot(snapshot.manifest, rows))
    expect(replayed.manifest.contentHash).toBe(snapshot.manifest.contentHash)
    expect(replayed.manifest.snapshotId).toBe(snapshot.manifest.snapshotId)

    const compacted = Result.getOrThrow(compactStreamingProjection(cut, query))
    const compactedSnapshot = Result.getOrThrow(constructStreamingSnapshot({ ...cut, projection: compacted }, query))
    expect(compactedSnapshot.manifest.contentHash).toBe(snapshot.manifest.contentHash)
    expect(compactedSnapshot.manifest.snapshotId).toBe(snapshot.manifest.snapshotId)
  })

  test('absent, late, bar-mismatched, corrupt, missing-bar, stale-quote, and non-entry queries keep SMH eligible', () => {
    const spyBars = makeBars('SPY', 100, 580)
    const spyTech = makeTechnicalFeature('SPY', spyBars)
    const mismatchedSpyTech = makeTechnicalFeature('SPY', spyBars, { tamperLastOffset: '99999' })

    const cases: readonly { readonly name: string; readonly build: () => ReturnType<typeof buildProjection> }[] = [
      { name: 'absent', build: () => buildProjection({ spyBars }) },
      {
        name: 'late',
        build: () =>
          buildProjection({
            spyBars,
            spyTechRecord: {
              value: JSON.stringify(spyTech),
              offset: '1',
              availableAtMs: OBSERVED_MS + 1,
              timestampMs: spyTech.computedAtMs,
            },
          }),
      },
      {
        name: 'bar-mismatched',
        build: () =>
          buildProjection({
            spyBars,
            spyTechRecord: {
              value: JSON.stringify(mismatchedSpyTech),
              offset: '1',
              availableAtMs: WINDOW_END_MS + 2_200,
              timestampMs: mismatchedSpyTech.computedAtMs,
            },
          }),
      },
      {
        name: 'corrupt-json',
        build: () =>
          buildProjection({
            spyBars,
            spyTechRecord: {
              value: '{not-json',
              offset: '1',
              availableAtMs: WINDOW_END_MS + 2_200,
            },
          }),
      },
      {
        name: 'missing-spy-bars',
        build: () =>
          buildProjection({
            spyBars: [],
            spyTechRecord: {
              value: JSON.stringify(spyTech),
              offset: '1',
              availableAtMs: WINDOW_END_MS + 2_200,
              timestampMs: spyTech.computedAtMs,
            },
          }),
      },
      {
        name: 'stale-withdrawn-spy-quote-and-old-trade',
        build: () =>
          buildProjection({
            spyBars,
            includeSpyQuote: true,
            spyQuoteEventAt: new Date(BASE_START_MS + 1_000).toISOString(),
            spyQuoteBid: 0,
            spyQuoteAsk: 0,
            includeSpyTrade: true,
            spyTradeEventAt: new Date(BASE_START_MS + 1_000).toISOString(),
          }),
      },
    ]

    const query = makeQuery()
    for (const c of cases) {
      const { state } = c.build()
      const snapshot = Result.getOrThrow(constructStreamingSnapshot(makeCut(state), query))
      expect(snapshot.manifest.candidateExclusions).toEqual([])
      expect(snapshot.manifest.streaming.features.map((f) => f.value.material.symbol)).toEqual(['SMH'])
      expect(snapshot.manifest.streaming.technical?.features.some((f) => f.value.material.symbol === 'SPY')).toBe(false)
      expect(snapshot.manifest.streaming.technical?.unavailableSymbols).toContain('SPY')

      const rows = Result.getOrThrow(persistIntradayRecordRows(snapshot))
      const replayed = Result.getOrThrow(reproduceStreamingSnapshot(snapshot.manifest, rows))
      expect(replayed.manifest.snapshotId).toBe(snapshot.manifest.snapshotId)
    }

    const withSpyTech = buildProjection({
      spyBars,
      spyTechRecord: {
        value: JSON.stringify(spyTech),
        offset: '1',
        availableAtMs: WINDOW_END_MS + 2_200,
        timestampMs: spyTech.computedAtMs,
      },
    })
    for (const purposeQuery of [
      makePurposeQuery(IntradaySnapshotPurpose.BreadthRegime, universe.symbols),
      makePurposeQuery(IntradaySnapshotPurpose.EntryPricing, ['SMH']),
    ]) {
      const snapshot = Result.getOrThrow(constructStreamingSnapshot(makeCut(withSpyTech.state), purposeQuery))
      expect(snapshot.manifest.streaming.technical?.features ?? []).toEqual([])
    }
  })

  test('old recorded snapshot without SPY technical receipt replays identically', () => {
    const { state } = buildProjection({ spyBars: makeBars('SPY', 100, 580) })
    const query = makeQuery()
    const oldSnapshot = Result.getOrThrow(constructStreamingSnapshot(makeCut(state), query))
    expect(oldSnapshot.manifest.streaming.technical?.features.map((f) => f.value.material.symbol)).toEqual(['SMH'])
    expect(oldSnapshot.manifest.streaming.technical?.unavailableSymbols).toEqual(['SPY'])

    const rows = Result.getOrThrow(persistIntradayRecordRows(oldSnapshot))
    const replayed = Result.getOrThrow(reproduceStreamingSnapshot(oldSnapshot.manifest, rows))
    expect(replayed.manifest.contentHash).toBe(oldSnapshot.manifest.contentHash)
    expect(replayed.manifest.snapshotId).toBe(oldSnapshot.manifest.snapshotId)
  })
})
