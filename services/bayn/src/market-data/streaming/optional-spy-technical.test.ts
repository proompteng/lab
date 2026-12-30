import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { zstdDecompressSync } from 'node:zlib'
import { Effect, Layer, Logger, Redacted, Result, Schema } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import { TestClock } from 'effect/testing'

import { canonicalHashV1Result, sha256 } from '../../hash'
import { JevBatchPlanVersion, JevCandidatePlanStatus, type JevBatchPlan } from '../../jev/batch'
import { JevBatchStore, evaluateAdmittedJevBatch } from '../../jev/batch-evaluation'
import { decideJevEntry } from '../../jev/decision'
import { entryInferenceFixtureLayer } from '../../jev/entry-inference.test-support'
import { JevClientLive } from '../../jev/client'
import { JevEvaluationStore, makeJevDispatch } from '../../jev/evaluation'
import { candidateJevProtocolV60Document, candidateJevProtocolV60OrderFlowDocument } from '../../jev/protocol'
import {
  makeJevTradingSignalRequest,
  prepareJevTradingSignalBatch,
  reproduceJevTradingSignalBatch,
  type PreparedJevBatch,
} from '../../jev/trading-signals'
import { buildV59XenonJevRequestFromEntryInput } from '../../jev/v59-xenon-candidate-request'
import { makeV59Response } from '../../jev/v59-xenon-cutover.test-support'
import {
  V59XenonJevRequestSchema,
  isMarketContextWithBenchmarkTechnical,
  lintV59XenonJevRequest,
  verifyBenchmarkTechnicalEvidence,
  type BenchmarkTechnicalEvidence,
  type V59XenonJevRequest,
} from '../../jev/v59-xenon-jev-questions'
import {
  TECHNICAL_FEATURES_TOPIC,
  attachStreamingTopicToCut,
  buildObservedCandidateRequest,
  makeObservedEntryFixture,
  xenonTestSession,
  type StreamingFixtureCut,
  type StreamingFixtureQuery,
} from '../../jev/xenon-observed.test-support'
import { OBSERVED_ON_FLAGS } from '../../jev/xenon-risk.test-support'
import { TA_SIGNALS_TOPIC, UNAVAILABLE_TA_SIGNALS_CONTEXT } from '../../jev/xenon-ta-signals'
import { withProviderSessions } from '../../testing/market-calendar-fixture'
import { featureBarContentHash, decodeRollingMarketFeature } from '../features/contract'
import rollingFixture from '../features/fixtures/observed-price-window-v1.json'
import technicalFixture from '../features/fixtures/technical-indicators-v1.json'
import {
  decodeTechnicalMarketFeature,
  TechnicalReadiness,
  type TechnicalMarketFeature,
} from '../features/technical-contract'
import {
  IntradayBenchmarkEvidencePolicy,
  IntradayCandidateEvidencePolicy,
  IntradaySnapshotPurpose,
  type IntradayBar,
  type IntradaySnapshotQuery,
} from '../intraday/model'
import { persistIntradayRecordRows } from '../intraday/verification'
import { WebullSession } from '../webull-contract'
import { KafkaBootstrapTimestampPolicy } from './bootstrap'
import { hasObservedEntryFeature, selectStreamingInputs } from './inputs'
import { emptyStreamingProjection, incorporateMarketRecord, incorporateRecordedMarketValue } from './projection'
import { compactStreamingProjection } from './query-cut'
import { reproduceStreamingSnapshot } from './replay'
import { constructStreamingSnapshot } from './snapshot'
import { taSignalAvroSchema, taSignalSchemaId, taSignalWireMagicByte } from './ta-signal'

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

const WEBULL_TOPIC = 'dorvud.webull.raw.v1'

interface AvscTypeLike {
  toBuffer(value: unknown): Buffer
}

interface AvscLike {
  readonly Type: {
    forSchema(
      schema: unknown,
      options: {
        readonly wrapUnions: boolean
        readonly registry: Readonly<Record<string, unknown>>
      },
    ): AvscTypeLike
  }
  readonly types: {
    readonly LongType: {
      __with(spec: {
        fromBuffer(buf: Buffer): bigint
        toBuffer(value: bigint): Buffer
        fromJSON(value: string | number): bigint
        toJSON(value: bigint): string
        isValid(value: unknown): boolean
        compare(left: bigint, right: bigint): number
      }): unknown
    }
  }
}

const loadAvsc = (): AvscLike => {
  const req = createRequire(import.meta.url)
  const kafkaEntry = realpathSync(req.resolve('@platformatic/kafka'))
  const kafkaReq = createRequire(kafkaEntry)
  return kafkaReq('avsc') as AvscLike
}

const avsc = loadAvsc()
const bigIntLongType = avsc.types.LongType.__with({
  fromBuffer: (buf) => buf.readBigInt64LE(0),
  toBuffer: (value) => {
    const buf = Buffer.allocUnsafe(8)
    buf.writeBigInt64LE(value, 0)
    return buf
  },
  fromJSON: (value) => BigInt(value),
  toJSON: (value) => value.toString(),
  isValid: (value) => typeof value === 'bigint',
  compare: (left, right) => (left < right ? -1 : left > right ? 1 : 0),
})
const taSignalAvroType = avsc.Type.forSchema(taSignalAvroSchema, {
  wrapUnions: false,
  registry: { long: bigIntLongType },
})

const encodeTaSignalBase64 = (input: {
  readonly symbol: string
  readonly seq: bigint
  readonly size: 'PT1S' | 'PT1M'
  readonly start: string
  readonly end: string
  readonly ingestTs: string
  readonly ema?: { readonly ema12: number; readonly ema26: number } | null
  readonly macd?: { readonly macd: number; readonly signal: number; readonly hist: number } | null
  readonly rsi14?: number | null
  readonly boll?: { readonly mid: number; readonly upper: number; readonly lower: number } | null
  readonly vwap?: { readonly session: number; readonly w5m: number | null } | null
  readonly volRealized?: { readonly w60s: number } | null
  readonly imbalance?: {
    readonly spread: number
    readonly bidPx: number
    readonly askPx: number
    readonly bidSz: number
    readonly askSz: number
  } | null
}): string => {
  const payload = taSignalAvroType.toBuffer({
    ingest_ts: input.ingestTs,
    event_ts: input.size === 'PT1S' ? input.end : input.start,
    symbol: input.symbol,
    seq: input.seq,
    is_final: true,
    source: 'ta',
    window: { size: input.size, step: input.size, start: input.start, end: input.end },
    macd: input.macd ?? null,
    ema: input.ema ?? null,
    rsi14: input.rsi14 ?? null,
    boll: input.boll ?? null,
    vwap: input.vwap ?? null,
    imbalance:
      input.imbalance === undefined || input.imbalance === null
        ? null
        : {
            spread: input.imbalance.spread,
            bid_px: input.imbalance.bidPx,
            ask_px: input.imbalance.askPx,
            bid_sz: input.imbalance.bidSz,
            ask_sz: input.imbalance.askSz,
          },
    vol_realized: input.volRealized ?? null,
    microstructure_signal_v1: null,
    version: 2,
  })
  const header = Buffer.allocUnsafe(5)
  header.writeUInt8(taSignalWireMagicByte, 0)
  header.writeUInt32BE(taSignalSchemaId, 1)
  return Buffer.concat([header, payload]).toString('base64')
}

const buildE2eTechnicalFeature = (
  query: StreamingFixtureQuery,
  symbol: string,
  symbolBars: readonly IntradayBar[],
  vwapSessionMicros: string,
  overrides: {
    readonly vwapSessionStatus?: TechnicalReadiness
    readonly universeId?: string
    readonly universeSymbolHash?: string
    readonly producerRevision?: string
    readonly tamperLastOffset?: string
    readonly gapped?: boolean
  } = {},
) => {
  const ordered = symbolBars.toSorted((a, b) => Date.parse(a.eventAt) - Date.parse(b.eventAt))
  const lastCloseMicros = String(Math.round(ordered.at(-1)!.close * 1_000_000))
  const expectedMinutes = (Date.parse(query.rangeEndAt) - xenonTestSession.openMs) / 60_000
  const hasGaps = overrides.gapped === true || ordered.length !== expectedMinutes
  const readiness = (count: number, recursive: boolean) =>
    recursive && hasGaps
      ? TechnicalReadiness.Gap
      : ordered.length < count
        ? TechnicalReadiness.Warming
        : TechnicalReadiness.Ready
  const valOrNull = (status: TechnicalReadiness, value: string) =>
    status === TechnicalReadiness.Ready ? { status, value } : { status, value: null }
  const vwapStatus = overrides.vwapSessionStatus ?? (hasGaps ? TechnicalReadiness.Gap : TechnicalReadiness.Ready)
  const material = {
    ...technicalFixture.material,
    symbol,
    universeId: overrides.universeId ?? query.universeId,
    universeSymbolHash: overrides.universeSymbolHash ?? query.universeSymbolHash,
    sessionDate: query.sessionDate,
    windowStartMs: xenonTestSession.openMs,
    windowEndMs: Date.parse(query.rangeEndAt),
    inputs: ordered.map((bar, index) => ({
      eventTimeNanos: String(BigInt(Date.parse(bar.eventAt)) * 1_000_000n),
      ingestionTimeNanos: String(BigInt(Date.parse(bar.ingestedAt)) * 1_000_000n),
      sourceTopic: bar.sourceTopic,
      sourcePartition: bar.sourcePartition,
      sourceOffset:
        overrides.tamperLastOffset !== undefined && index === ordered.length - 1
          ? overrides.tamperLastOffset
          : bar.sourceOffset,
      contentHash: Result.getOrThrow(featureBarContentHash(bar)),
    })),
    values: {
      ema12PriceMicros: valOrNull(readiness(12, true), lastCloseMicros),
      ema26PriceMicros: valOrNull(readiness(26, true), lastCloseMicros),
      macdPriceMicros: valOrNull(readiness(34, true), '100000'),
      macdSignalPriceMicros: valOrNull(readiness(34, true), '50000'),
      macdHistogramPriceMicros: valOrNull(readiness(34, true), '50000'),
      rsi14Micros: valOrNull(readiness(15, true), '58000000'),
      bollingerMiddlePriceMicros: valOrNull(readiness(20, false), lastCloseMicros),
      bollingerUpperPriceMicros: valOrNull(readiness(20, false), String(Number(lastCloseMicros) + 1_000_000)),
      bollingerLowerPriceMicros: valOrNull(readiness(20, false), String(Number(lastCloseMicros) - 1_000_000)),
      weightedClose5mPriceMicros: valOrNull(readiness(5, false), lastCloseMicros),
      weightedCloseSessionPriceMicros: valOrNull(readiness(1, true), lastCloseMicros),
      vwap5mPriceMicros: valOrNull(readiness(5, false), vwapSessionMicros),
      vwapSessionPriceMicros:
        vwapStatus === TechnicalReadiness.Ready
          ? { status: vwapStatus, value: vwapSessionMicros }
          : { status: vwapStatus, value: null },
      realizedVolatility60ReturnsPpm: valOrNull(readiness(61, false), '1100'),
    },
  }
  return Result.getOrThrow(
    decodeTechnicalMarketFeature({
      material,
      featureId: Result.getOrThrow(canonicalHashV1Result(material)),
      producerRevision: overrides.producerRevision ?? 'spy-path-e2e',
      computedAtMs: Date.parse(query.observedAt),
    }),
  )
}

const makeWebullMultiBarRecord = (
  endMs: number,
  offset: string,
  captureSuffix: string,
  bars: readonly {
    readonly symbol: string
    readonly open: string
    readonly high: string
    readonly low: string
    readonly close: string
    readonly volume: string
  }[],
) => {
  const receivedAtMs = endMs + 400
  const bytes = Buffer.from(
    JSON.stringify({
      result: bars.map((bar) => ({
        symbol: bar.symbol,
        delay_minutes: '0',
        result: [
          {
            time: new Date(endMs - 60_000).toISOString().replace('Z', '+0000'),
            trading_session: WebullSession.Regular,
            open: bar.open,
            high: bar.high,
            low: bar.low,
            close: bar.close,
            volume: bar.volume,
          },
        ],
      })),
    }),
  )
  return {
    topic: WEBULL_TOPIC,
    partition: 0,
    offset,
    timestampMs: receivedAtMs,
    value: JSON.stringify({
      version: 1,
      provider: 'webull',
      feed: 'nasdaq_basic',
      captureId: `9e8cfeb4-538f-42bd-b2bf-${captureSuffix.padStart(12, '0')}`,
      receivedAt: new Date(receivedAtMs).toISOString(),
      source: {
        type: 'http',
        endpoint: '/market-data/stocks/bars/list',
        requestedSymbols: bars.map((bar) => bar.symbol),
        requestBody: JSON.stringify({
          symbols: bars.map((bar) => bar.symbol),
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

const attachTopicsToCut = (
  cut: StreamingFixtureCut,
  query: StreamingFixtureQuery,
  observedAt: string,
  options: {
    readonly technicalRecords?: readonly (TechnicalMarketFeature | string)[]
    readonly taRecords?: readonly { readonly value: string; readonly availableAtMs: number }[]
    readonly webullRecords?: readonly ReturnType<typeof makeWebullMultiBarRecord>[]
    readonly repeatUniverseBeforeTech?: boolean
    readonly foreignUniverseTech?: TechnicalMarketFeature
  },
): StreamingFixtureCut => {
  const anyRolling = [...cut.projection.features.values()][0]?.[0]
  if (anyRolling === undefined) throw new Error('Missing rolling feature in cut')
  const techList = options.technicalRecords ?? []
  const taList = options.taRecords ?? []
  const webullList = options.webullRecords ?? []
  const streamUniverse = {
    universeId: query.universeId,
    universeSymbolHash: query.universeSymbolHash,
    symbols: query.universe,
    topics: {
      ...query.sourceTopics,
      features: anyRolling.topic,
      ...(techList.length > 0 || options.foreignUniverseTech !== undefined
        ? { technicalFeatures: TECHNICAL_FEATURES_TOPIC }
        : {}),
      ...(taList.length > 0 ? { taSignals: TA_SIGNALS_TOPIC } : {}),
      ...(webullList.length > 0 ? { webullBars: WEBULL_TOPIC } : {}),
    },
  }
  let projection: StreamingFixtureCut['projection'] = {
    ...cut.projection,
    sources: options.repeatUniverseBeforeTech
      ? new Map(cut.projection.sources).set(query.universeId, { ...streamUniverse })
      : cut.projection.sources,
    ...(streamUniverse.topics.technicalFeatures === undefined ? {} : { technicalTopic: TECHNICAL_FEATURES_TOPIC }),
    ...(streamUniverse.topics.taSignals === undefined
      ? {}
      : { taSignals: { ...cut.projection.taSignals, topic: TA_SIGNALS_TOPIC } }),
    ...(streamUniverse.topics.webullBars === undefined
      ? {}
      : { webull: { ...cut.projection.webull, topic: WEBULL_TOPIC } }),
  }
  const availableAtMs = Date.parse(observedAt)
  let techOffset = 0
  if (options.foreignUniverseTech !== undefined) {
    projection = incorporateMarketRecord(
      projection,
      {
        topic: TECHNICAL_FEATURES_TOPIC,
        partition: 0,
        offset: String(techOffset++),
        timestampMs: options.foreignUniverseTech.computedAtMs,
        value: JSON.stringify(options.foreignUniverseTech),
      },
      streamUniverse,
      availableAtMs,
    )
  }
  for (const rec of techList) {
    const raw = typeof rec === 'string' ? rec : JSON.stringify(rec)
    const timestampMs = typeof rec === 'string' ? availableAtMs : rec.computedAtMs
    projection = incorporateMarketRecord(
      projection,
      {
        topic: TECHNICAL_FEATURES_TOPIC,
        partition: 0,
        offset: String(techOffset++),
        timestampMs,
        value: raw,
      },
      streamUniverse,
      availableAtMs,
    )
  }
  for (let i = 0; i < taList.length; i++) {
    const rec = taList[i]!
    projection = incorporateMarketRecord(
      projection,
      {
        topic: TA_SIGNALS_TOPIC,
        partition: 0,
        offset: String(i),
        value: rec.value,
      },
      streamUniverse,
      rec.availableAtMs,
    )
  }
  for (const rec of webullList) {
    projection = incorporateMarketRecord(projection, rec, streamUniverse, rec.timestampMs + 200)
  }
  const endOffsets = new Map<string, string>()
  if (techOffset > 0) endOffsets.set(TECHNICAL_FEATURES_TOPIC, String(techOffset))
  if (taList.length > 0) endOffsets.set(TA_SIGNALS_TOPIC, String(taList.length))
  if (webullList.length > 0) endOffsets.set(WEBULL_TOPIC, String(webullList.length))
  let nextCut = cut
  for (const topic of endOffsets.keys()) {
    nextCut = attachStreamingTopicToCut(nextCut, topic, projection)
  }
  return {
    ...nextCut,
    projection,
    positions: nextCut.positions
      .map((p) => (endOffsets.has(p.topic) ? { ...p, offset: endOffsets.get(p.topic)! } : p))
      .toSorted((a, b) => a.topic.localeCompare(b.topic)),
    bootstrap: {
      ...nextCut.bootstrap,
      partitions: nextCut.bootstrap.partitions
        .map((p) => (endOffsets.has(p.topic) ? { ...p, endOffset: endOffsets.get(p.topic)! } : p))
        .toSorted((a, b) => a.topic.localeCompare(b.topic)),
    },
  }
}

const decodeWire = Schema.decodeUnknownSync(V59XenonJevRequestSchema)

const dispatchAndDecide = async (
  fixture: ReturnType<typeof makeObservedEntryFixture>,
  batch: PreparedJevBatch,
  plan: JevBatchPlan,
  responseOverrides?: { readonly catalyst?: number; readonly excursion?: number },
) => {
  const dispatches = plan.candidates.flatMap((entry) =>
    entry.status === JevCandidatePlanStatus.Requested
      ? [Result.getOrThrow(makeJevDispatch({ request: entry.request, claimedAt: plan.observedAt }))]
      : [],
  )
  const sent: V59XenonJevRequest[] = []
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      if (request.body._tag !== 'Uint8Array') throw new Error('Expected byte body')
      const bytes =
        request.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(request.body.body) : request.body.body
      const parsed = decodeWire(JSON.parse(Buffer.from(bytes).toString('utf8')))
      sent.push(parsed)
      return HttpClientResponse.fromWeb(request, Response.json(makeV59Response(parsed, responseOverrides)))
    }),
  )
  const layer = Layer.mergeAll(
    Logger.layer([]),
    JevClientLive(Redacted.make('replay'), 10_000).pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, http))),
    entryInferenceFixtureLayer,
    Layer.succeed(JevEvaluationStore, {
      read: () => Effect.succeed(null),
      abandon: () => Effect.die('Unexpected abandonment'),
      recordAll: () => Effect.succeed(new Map()),
    }),
    Layer.succeed(JevBatchStore, {
      read: () => Effect.succeed(null),
      pending: () => Effect.succeed([]),
      begin: () => Effect.die('Already admitted'),
      finish: () => Effect.die('Incomplete batch'),
      complete: (p, _obs, result) => Effect.succeed({ plan: p, result }),
    }),
  )
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(plan.observedAt))
      return yield* evaluateAdmittedJevBatch({ plan, result: null, dispatches }, batch)
    }).pipe(Effect.provide(layer), Effect.provide(TestClock.layer()), Effect.result),
  )
  const batchResult = Result.getOrThrow(outcome).result!
  const target = Result.getOrThrow(
    decideJevEntry(
      {
        observation: fixture.observation.payload,
        batchPlan: plan,
        batchResult,
        decidedAt: batchResult.completedAt,
      },
      { featureFlags: OBSERVED_ON_FLAGS },
    ),
  )
  return { sent, batchResult, target }
}

const sortedSymbolBars = (projection: StreamingFixtureCut['projection'], symbol: string): IntradayBar[] =>
  [...(projection.bars.get(symbol) ?? [])]
    .map((entry) => entry.value)
    .toSorted((a, b) => Date.parse(a.eventAt) - Date.parse(b.eventAt))

const dropSpyQuotesTrades = (cut: StreamingFixtureCut): StreamingFixtureCut => {
  const quoteHistory = new Map(cut.projection.quoteHistory)
  const tradeHistory = new Map(cut.projection.tradeHistory)
  const quotes = new Map(cut.projection.quotes)
  const trades = new Map(cut.projection.trades)
  quoteHistory.delete('SPY')
  tradeHistory.delete('SPY')
  quotes.delete('SPY')
  trades.delete('SPY')
  return { ...cut, projection: { ...cut.projection, quoteHistory, tradeHistory, quotes, trades } }
}

const verifySnapshotRoundTrip = (cut: StreamingFixtureCut, query: StreamingFixtureQuery) => {
  const snapshot = Result.getOrThrow(constructStreamingSnapshot(cut, query))
  const rows = Result.getOrThrow(persistIntradayRecordRows(snapshot))
  const replayed = Result.getOrThrow(reproduceStreamingSnapshot(snapshot.manifest, rows))
  expect(replayed.manifest.contentHash).toBe(snapshot.manifest.contentHash)
  expect(replayed.manifest.snapshotId).toBe(snapshot.manifest.snapshotId)
  const compacted = Result.getOrThrow(compactStreamingProjection(cut, query))
  const compactedSnapshot = Result.getOrThrow(constructStreamingSnapshot({ ...cut, projection: compacted }, query))
  expect(compactedSnapshot.manifest.contentHash).toBe(snapshot.manifest.contentHash)
  expect(compactedSnapshot.manifest.snapshotId).toBe(snapshot.manifest.snapshotId)
  return snapshot
}

describe('V60 order-flow SPY decision-boundary integration', () => {
  test('complete-bar SPY technical receipt with zero VWAP fails closed to UNAVAILABLE without breaking candidate Jev evaluation', () => {
    const fixture = makeObservedEntryFixture({
      minute: 180,
      protocolDocument: candidateJevProtocolV60OrderFlowDocument as typeof candidateJevProtocolV60Document,
      patchCut: (cut, { query, observedAt }) => {
        const base = dropSpyQuotesTrades(cut)
        const spyBars = [...(base.projection.bars.get('SPY') ?? [])].map((entry) => entry.value)
        const zeroVwapSpyTech = buildE2eTechnicalFeature(query, 'SPY', spyBars, '0', {
          vwapSessionStatus: TechnicalReadiness.Ready,
        })
        return attachTopicsToCut(base, query, observedAt, { technicalRecords: [zeroVwapSpyTech] })
      },
    })
    const expiresAt = new Date(Date.parse(fixture.observedAt) + fixture.protocol.inferenceValidityMs).toISOString()
    const batch = Result.getOrThrow(
      prepareJevTradingSignalBatch(fixture.owned, expiresAt, JevBatchPlanVersion.V8, {
        featureFlags: OBSERVED_ON_FLAGS,
      }),
    )
    const amdCandidate = batch.plan.candidates.find((c) => c.symbol === 'AMD')
    expect(amdCandidate?.status).toBe(JevCandidatePlanStatus.Requested)
    const amd = buildObservedCandidateRequest(fixture.owned.verified, OBSERVED_ON_FLAGS, 'AMD')
    const evidence = amd.entryInput.input.numericalState['benchmarkTechnical'] as BenchmarkTechnicalEvidence
    expect(
      verifyBenchmarkTechnicalEvidence(evidence, {
        windowStartAt: xenonTestSession.openAt,
        windowEndAt: fixture.query.rangeEndAt,
      }),
    ).toEqual(evidence)
    expect(evidence.availability).toBe('UNAVAILABLE')
    expect(evidence.vwapSessionPriceMicros).toBeNull()
    expect(evidence.vwapSessionStatus).toBeNull()
    expect(amd.built.jevRequest.state.candidate.marketContext).toMatchObject({
      benchmarkSessionVwapDirection: 'UNAVAILABLE',
      candidateVsBenchmarkVwapAlignment: 'UNAVAILABLE',
    })
    expect(lintV59XenonJevRequest(amd.built.jevRequest)).toEqual([])
  })

  test('rolling P2 decision binds repeated universe, Webull, mixed Avro TA, and counterfactual SPY technical receipts end-to-end', async () => {
    const retFor = (symbol: string) =>
      symbol === 'AMD' ? 95 : symbol === 'MSFT' ? 85 : symbol === 'QQQ' ? 35 : symbol === 'NVDA' ? 2 : 15
    const closeAtMinute = (symbol: string, t: number) => {
      if (symbol === 'SPY') {
        const frac = t <= 175 ? 0 : Math.min(1, (t - 175) / 5)
        return 580 * (1 + (20 * frac) / 10_000)
      }
      const frac = t <= 150 ? 0 : Math.min(1, (t - 150) / 30)
      return 100 * (1 + (retFor(symbol) * frac) / 10_000)
    }

    const buildVariant = (mode: 'confirm' | 'disagree' | 'absent') => {
      let capturedCut: StreamingFixtureCut | undefined
      const fixture = makeObservedEntryFixture({
        minute: 180,
        retFor,
        closeAtMinute,
        protocolDocument: candidateJevProtocolV60OrderFlowDocument as typeof candidateJevProtocolV60Document,
        patchCut: (cut, { query, endMs, observedAt }) => {
          const base = dropSpyQuotesTrades(cut)
          const spyBars = sortedSymbolBars(base.projection, 'SPY')
          const amdBars = sortedSymbolBars(base.projection, 'AMD')
          const amdLastClose = amdBars.at(-1)!.close
          const spyLastClose = spyBars.at(-1)!.close
          const amdCloseMicros = Math.round(amdLastClose * 1_000_000)
          const spyCloseMicros = Math.round(spyLastClose * 1_000_000)
          const amdTech = buildE2eTechnicalFeature(query, 'AMD', amdBars, String(amdCloseMicros - 400_000))
          const foreignSpyTech = buildE2eTechnicalFeature(query, 'SPY', spyBars, String(spyCloseMicros + 5_000_000), {
            universeId: 'foreign-universe',
            producerRevision: 'foreign-rev',
          })
          const technicalRecords: TechnicalMarketFeature[] = [amdTech]
          if (mode !== 'absent') {
            const vwap = mode === 'confirm' ? String(spyCloseMicros - 2_000_000) : String(spyCloseMicros + 2_000_000)
            const spyTech = buildE2eTechnicalFeature(query, 'SPY', spyBars, vwap)
            // Include duplicate identical SPY receipt to prove at-least-once idempotency.
            technicalRecords.push(spyTech, spyTech)
          }
          const pt1mStart = new Date(endMs - 60_000).toISOString()
          const pt1mEnd = new Date(endMs).toISOString()
          const pt1sStart = new Date(endMs - 2_000).toISOString()
          const pt1sEnd = new Date(endMs - 1_000).toISOString()
          const taAvailableAtMs = endMs + 500
          const taIngestTs = new Date(endMs + 200).toISOString()
          // Mixed TA across universe: AMD has PT1M+PT1S, MSFT has PT1S only, SMH absent, SPY has PT1M+PT1S.
          const taRecords = [
            {
              availableAtMs: taAvailableAtMs,
              value: encodeTaSignalBase64({
                symbol: 'AMD',
                seq: 1n,
                size: 'PT1M',
                start: pt1mStart,
                end: pt1mEnd,
                ingestTs: taIngestTs,
                imbalance: {
                  spread: 0.02,
                  bidPx: amdLastClose - 0.01,
                  askPx: amdLastClose + 0.01,
                  bidSz: 600,
                  askSz: 200,
                },
              }),
            },
            {
              availableAtMs: taAvailableAtMs,
              value: encodeTaSignalBase64({
                symbol: 'AMD',
                seq: 2n,
                size: 'PT1S',
                start: pt1sStart,
                end: pt1sEnd,
                ingestTs: taIngestTs,
                ema: { ema12: amdLastClose - 0.05, ema26: amdLastClose - 0.15 },
                macd: { macd: 0.2, signal: 0.1, hist: 0.1 },
                rsi14: 60,
                boll: { mid: amdLastClose - 0.05, upper: amdLastClose + 0.4, lower: amdLastClose - 0.5 },
                vwap: { session: amdLastClose - 0.4, w5m: amdLastClose - 0.15 },
                volRealized: { w60s: 0.0012 },
              }),
            },
            {
              availableAtMs: taAvailableAtMs,
              value: encodeTaSignalBase64({
                symbol: 'MSFT',
                seq: 3n,
                size: 'PT1S',
                start: pt1sStart,
                end: pt1sEnd,
                ingestTs: taIngestTs,
                ema: { ema12: 100.8, ema26: 100.5 },
              }),
            },
            {
              availableAtMs: taAvailableAtMs,
              value: encodeTaSignalBase64({
                symbol: 'SPY',
                seq: 4n,
                size: 'PT1M',
                start: pt1mStart,
                end: pt1mEnd,
                ingestTs: taIngestTs,
                imbalance: {
                  spread: 0.01,
                  bidPx: spyLastClose - 0.01,
                  askPx: spyLastClose,
                  bidSz: 999,
                  askSz: 100,
                },
              }),
            },
            {
              availableAtMs: taAvailableAtMs,
              value: encodeTaSignalBase64({
                symbol: 'SPY',
                seq: 5n,
                size: 'PT1S',
                start: pt1sStart,
                end: pt1sEnd,
                ingestTs: taIngestTs,
                ema: { ema12: spyLastClose - 0.1, ema26: spyLastClose - 0.2 },
                vwap: { session: spyLastClose - 0.5, w5m: spyLastClose - 0.2 },
              }),
            },
          ]
          const webullRecords = [
            makeWebullMultiBarRecord(endMs, '0', '0', [
              {
                symbol: 'AMD',
                open: (amdLastClose - 0.1).toFixed(4),
                high: (amdLastClose + 0.1).toFixed(4),
                low: (amdLastClose - 0.15).toFixed(4),
                close: amdLastClose.toFixed(4),
                volume: '12000',
              },
              {
                symbol: 'SPY',
                open: (spyLastClose - 0.1).toFixed(4),
                high: (spyLastClose + 0.1).toFixed(4),
                low: (spyLastClose - 0.15).toFixed(4),
                close: spyLastClose.toFixed(4),
                volume: '50000',
              },
            ]),
          ]
          capturedCut = attachTopicsToCut(base, query, observedAt, {
            technicalRecords,
            taRecords,
            webullRecords,
            repeatUniverseBeforeTech: true,
            foreignUniverseTech: foreignSpyTech,
          })
          return capturedCut
        },
      })
      const snapshot = verifySnapshotRoundTrip(capturedCut!, fixture.query)
      expect(snapshot.manifest.benchmarkEvidencePolicy).toBe(IntradayBenchmarkEvidencePolicy.OptionalSpyBars)
      expect(snapshot.quotes.some((q) => q.symbol === 'SPY')).toBe(false)
      expect(snapshot.trades.some((t) => t.symbol === 'SPY')).toBe(false)
      expect(snapshot.manifest.candidateExclusions).toEqual([])
      const expiresAt = new Date(Date.parse(fixture.observedAt) + fixture.protocol.inferenceValidityMs).toISOString()
      const batch = Result.getOrThrow(
        prepareJevTradingSignalBatch(fixture.owned, expiresAt, JevBatchPlanVersion.V8, {
          featureFlags: OBSERVED_ON_FLAGS,
        }),
      )
      expect(
        Result.getOrThrow(
          reproduceJevTradingSignalBatch(structuredClone(fixture.observation.payload), structuredClone(batch.plan), {
            featureFlags: OBSERVED_ON_FLAGS,
          }),
        ).batchId,
      ).toBe(batch.plan.batchId)
      const amdEntry = batch.plan.candidates.find((c) => c.symbol === 'AMD')!
      if (amdEntry.status !== JevCandidatePlanStatus.Requested) throw new Error('Expected AMD requested')
      const amdBuilt = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(amdEntry.request.request))
      expect(lintV59XenonJevRequest(amdBuilt.jevRequest)).toEqual([])
      return { fixture, batch, amdBuilt }
    }

    const confirm = buildVariant('confirm')
    const disagree = buildVariant('disagree')
    const absent = buildVariant('absent')

    expect(confirm.amdBuilt.jevRequest.state.candidate.marketContext).toMatchObject({
      webullBarDirection: 'FAVORABLE',
      webullCloseVsIex: 'ALIGNED',
      webullBarAgreement: 'AGREES',
      benchmarkRegime: 'STRONG_TAILWIND',
      benchmarkSessionVwapDirection: 'FAVORABLE',
      candidateVsBenchmarkVwapAlignment: 'BOTH_FAVORABLE',
    })
    expect(confirm.amdBuilt.jevRequest.state.candidate.taSignals).not.toEqual(UNAVAILABLE_TA_SIGNALS_CONTEXT)
    expect(confirm.amdBuilt.jevRequest.state.candidate.taSignals).toMatchObject({
      endDepthBalance: 'FAVORABLE_LEAN',
      endDepthCadence: 'MINUTE',
    })

    // Candidate without TA (SMH) stays UNAVAILABLE and does not inherit SPY TA.
    const smhEntry = confirm.batch.plan.candidates.find((c) => c.symbol === 'SMH')
    if (smhEntry?.status === JevCandidatePlanStatus.Requested) {
      const smhBuilt = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(smhEntry.request.request))
      expect(smhBuilt.jevRequest.state.candidate.taSignals).toEqual(UNAVAILABLE_TA_SIGNALS_CONTEXT)
    }

    expect(disagree.amdBuilt.jevRequest.state.candidate.marketContext).toMatchObject({
      webullBarDirection: 'FAVORABLE',
      benchmarkRegime: 'STRONG_TAILWIND',
      benchmarkSessionVwapDirection: 'ADVERSE',
      candidateVsBenchmarkVwapAlignment: 'CANDIDATE_FAVORABLE_BENCHMARK_ADVERSE',
    })
    expect(absent.amdBuilt.jevRequest.state.candidate.marketContext).toMatchObject({
      webullBarDirection: 'FAVORABLE',
      benchmarkRegime: 'STRONG_TAILWIND',
      benchmarkSessionVwapDirection: 'UNAVAILABLE',
      candidateVsBenchmarkVwapAlignment: 'UNAVAILABLE',
    })

    expect(confirm.amdBuilt.jevRequestHash).not.toBe(disagree.amdBuilt.jevRequestHash)
    expect(confirm.amdBuilt.jevRequestHash).not.toBe(absent.amdBuilt.jevRequestHash)
    expect(disagree.amdBuilt.jevRequestHash).not.toBe(absent.amdBuilt.jevRequestHash)

    const confirmOut = await dispatchAndDecide(confirm.fixture, confirm.batch, confirm.batch.plan, {
      catalyst: 0.85,
      excursion: 0.82,
    })
    expect(confirmOut.target.selectedSymbols).toContain('AMD')

    const disagreeOut = await dispatchAndDecide(disagree.fixture, disagree.batch, disagree.batch.plan, {
      catalyst: 0.2,
      excursion: 0.78,
    })
    expect(disagreeOut.target.selectedSymbols).not.toContain('AMD')
    expect(disagreeOut.target.entryPlanRejections?.['AMD']).toBeDefined()
  }, 30_000)

  test('opening decisions at minute 1 and minute 29 (F3_W1B) bind SPY technical evidence through decideJevEntry', async () => {
    const buildOpening = (minute: 1 | 29, includeSpyTech: boolean) => {
      const closeAtMinute = (symbol: string, t: number) => {
        if (minute === 1) {
          if (symbol === 'SPY') return t === 0 ? 580 : 581
          if (symbol === 'AMD') return t === 0 ? 100 : 102
          if (symbol === 'NVDA') return t === 0 ? 100 : 101.5
          if (symbol === 'SMH') return t === 0 ? 250 : 254
          return t === 0 ? 100 : 100.2
        }
        if (symbol === 'SPY') {
          const frac = t <= 24 ? 0 : (t - 24) / 5
          return 580 * (1 + (25 * frac) / 10_000)
        }
        const ret = symbol === 'AMD' ? 95 : symbol === 'MSFT' ? 85 : symbol === 'QQQ' ? 35 : symbol === 'NVDA' ? 2 : 15
        if (t <= 1) return 100
        return 100 * (1 + (ret * ((t - 1) / 28)) / 10_000)
      }
      let capturedCut: StreamingFixtureCut | undefined
      const fixture = makeObservedEntryFixture({
        minute,
        closeAtMinute,
        protocolDocument: candidateJevProtocolV60OrderFlowDocument as typeof candidateJevProtocolV60Document,
        patchCut: (cut, { query, endMs, observedAt }) => {
          const base = dropSpyQuotesTrades(cut)
          const spyBars = sortedSymbolBars(base.projection, 'SPY')
          const spyLastClose = spyBars.at(-1)!.close
          const spyCloseMicros = Math.round(spyLastClose * 1_000_000)
          const technicalRecords: TechnicalMarketFeature[] = []
          for (const candidateSymbol of ['AMD', 'MSFT', 'NVDA', 'QQQ', 'SMH'] as const) {
            const cBars = sortedSymbolBars(base.projection, candidateSymbol)
            if (cBars.length === 0) continue
            const cCloseMicros = Math.round(cBars.at(-1)!.close * 1_000_000)
            technicalRecords.push(
              buildE2eTechnicalFeature(query, candidateSymbol, cBars, String(cCloseMicros - 400_000)),
            )
          }
          if (includeSpyTech) {
            technicalRecords.push(buildE2eTechnicalFeature(query, 'SPY', spyBars, String(spyCloseMicros - 1_500_000)))
          }
          const pt1mStart = new Date(endMs - 60_000).toISOString()
          const pt1mEnd = new Date(endMs).toISOString()
          const taRecords = [
            {
              availableAtMs: endMs + 500,
              value: encodeTaSignalBase64({
                symbol: 'AMD',
                seq: 1n,
                size: 'PT1M',
                start: pt1mStart,
                end: pt1mEnd,
                ingestTs: new Date(endMs + 200).toISOString(),
                imbalance: { spread: 0.02, bidPx: 100.9, askPx: 100.92, bidSz: 500, askSz: 250 },
              }),
            },
          ]
          const amdBar = sortedSymbolBars(base.projection, 'AMD').at(-1)!
          const webullRecords = [
            makeWebullMultiBarRecord(endMs, '0', '1', [
              {
                symbol: 'AMD',
                open: amdBar.open.toFixed(2),
                high: amdBar.high.toFixed(2),
                low: amdBar.low.toFixed(2),
                close: amdBar.close.toFixed(2),
                volume: '15000',
              },
            ]),
          ]
          capturedCut = attachTopicsToCut(base, query, observedAt, { technicalRecords, taRecords, webullRecords })
          return capturedCut
        },
      })
      const snapshot = verifySnapshotRoundTrip(capturedCut!, fixture.query)
      expect(snapshot.manifest.benchmarkEvidencePolicy).toBe(IntradayBenchmarkEvidencePolicy.OptionalSpyBars)
      const expiresAt = new Date(Date.parse(fixture.observedAt) + fixture.protocol.inferenceValidityMs).toISOString()
      const batch = Result.getOrThrow(
        prepareJevTradingSignalBatch(fixture.owned, expiresAt, JevBatchPlanVersion.V8, {
          featureFlags: OBSERVED_ON_FLAGS,
        }),
      )
      expect(
        Result.getOrThrow(
          reproduceJevTradingSignalBatch(structuredClone(fixture.observation.payload), structuredClone(batch.plan), {
            featureFlags: OBSERVED_ON_FLAGS,
          }),
        ).batchId,
      ).toBe(batch.plan.batchId)
      const requested = batch.plan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)
      expect(requested.length).toBeGreaterThan(0)
      const first = requested[0]!
      if (first.status !== JevCandidatePlanStatus.Requested) throw new Error('Expected requested candidate')
      const built = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(first.request.request))
      expect(lintV59XenonJevRequest(built.jevRequest)).toEqual([])
      return { fixture, batch, first, built }
    }

    const m1With = buildOpening(1, true)
    const m1Without = buildOpening(1, false)
    const m1Side = m1With.built.jevRequest.state.candidate.direction
    expect(m1With.built.jevRequest.state.candidate.marketContext).toMatchObject({
      benchmarkRegime: 'UNAVAILABLE',
      benchmarkSessionVwapDirection: m1Side === 'LONG' ? 'FAVORABLE' : 'ADVERSE',
    })
    expect(m1Without.built.jevRequest.state.candidate.marketContext).toMatchObject({
      benchmarkRegime: 'UNAVAILABLE',
      benchmarkSessionVwapDirection: 'UNAVAILABLE',
      candidateVsBenchmarkVwapAlignment: 'UNAVAILABLE',
    })
    const m1Out = await dispatchAndDecide(m1With.fixture, m1With.batch, m1With.batch.plan)
    expect(m1Out.target.selectedSymbols.length).toBeGreaterThan(0)

    const m29With = buildOpening(29, true)
    const m29Side = m29With.built.jevRequest.state.candidate.direction
    const m29Market = m29With.built.jevRequest.state.candidate.marketContext
    expect(m29Market !== undefined && isMarketContextWithBenchmarkTechnical(m29Market)).toBe(true)
    if (m29Market !== undefined && isMarketContextWithBenchmarkTechnical(m29Market)) {
      expect(m29Market.benchmarkRegime).toBe(m29Side === 'LONG' ? 'STRONG_TAILWIND' : 'STRONG_HEADWIND')
      expect(m29Market.benchmarkSessionVwapDirection).toBe(m29Side === 'LONG' ? 'FAVORABLE' : 'ADVERSE')
      expect(m29Market.candidateVsBenchmarkVwapAlignment).not.toBe('UNAVAILABLE')
    }
    const m29Out = await dispatchAndDecide(m29With.fixture, m29With.batch, m29With.batch.plan)
    expect(m29Out.target.selectedSymbols.length).toBeGreaterThan(0)
  }, 30_000)

  test('SPY is never tradable due to benchmark inclusion, while excluded peers and untradable SPY retain valid benchmark context', () => {
    // 1. SPY carrying full fresh quote, trade, rolling feature, technical, Webull, and TA stays non-tradable.
    const spyBars = makeBars('SPY', 100, 580)
    const spyTech = makeTechnicalFeature('SPY', spyBars)
    const { state } = buildProjection({
      spyBars,
      includeSpyQuote: true,
      spyQuoteEventAt: new Date(WINDOW_END_MS + 2_000).toISOString(),
      spyQuoteBid: 582.8,
      spyQuoteAsk: 582.9,
      includeSpyTrade: true,
      spyTradeEventAt: new Date(WINDOW_END_MS + 2_000).toISOString(),
      spyTechRecord: {
        value: JSON.stringify(spyTech),
        offset: '1',
        availableAtMs: WINDOW_END_MS + 2_200,
        timestampMs: spyTech.computedAtMs,
      },
    })
    const withSpyRolling = incorporateMarketRecord(
      state,
      {
        topic: universe.topics.features,
        partition: 0,
        offset: '1',
        value: JSON.stringify(makeRollingFeature('SPY', spyBars)),
      },
      universe,
      WINDOW_END_MS + 2_000,
    )
    const selected = Result.getOrThrow(selectStreamingInputs(withSpyRolling, makeQuery()))
    expect(selected.quotes.some((q) => q.symbol === 'SPY')).toBe(false)
    expect(selected.trades.some((t) => t.symbol === 'SPY')).toBe(false)
    expect(selected.featureReceipts.some((f) => f.value.material.symbol === 'SPY')).toBe(false)
    expect(selected.technical?.features.some((f) => f.value.material.symbol === 'SPY')).toBe(true)

    // 2. Listing SPY in candidateSymbols under OptionalSpyBars fails closed.
    expect(
      Result.isFailure(selectStreamingInputs(withSpyRolling, makeQuery({ candidateSymbols: ['SMH', 'SPY'] }))),
    ).toBe(true)

    // 3. Stale SPY + excluded candidate peer (AAPL) keep SPY benchmark prices and technical fields live for AMD.
    const fixture = makeObservedEntryFixture({
      minute: 180,
      closeAtMinute: (symbol, t) => {
        if (symbol === 'SPY') {
          const frac = t <= 175 ? 0 : Math.min(1, (t - 175) / 5)
          return 580 * (1 + (20 * frac) / 10_000)
        }
        const ret = symbol === 'AMD' ? 95 : symbol === 'MSFT' ? 85 : symbol === 'QQQ' ? 35 : symbol === 'NVDA' ? 2 : 15
        const frac = t <= 150 ? 0 : Math.min(1, (t - 150) / 30)
        return 100 * (1 + (ret * frac) / 10_000)
      },
      quoteEventAt: {
        AAPL: xenonTestSession.at(1, 0),
        SPY: xenonTestSession.at(1, 0),
      },
      protocolDocument: candidateJevProtocolV60OrderFlowDocument as typeof candidateJevProtocolV60Document,
      patchCut: (cut, { query, observedAt }) => {
        const amdBarsCut = sortedSymbolBars(cut.projection, 'AMD')
        const amdCloseMicros = Math.round(amdBarsCut.at(-1)!.close * 1_000_000)
        const amdTechCut = buildE2eTechnicalFeature(query, 'AMD', amdBarsCut, String(amdCloseMicros - 400_000))
        const spyBarsCut = sortedSymbolBars(cut.projection, 'SPY')
        const spyCloseMicros = Math.round(spyBarsCut.at(-1)!.close * 1_000_000)
        const spyTechCut = buildE2eTechnicalFeature(query, 'SPY', spyBarsCut, String(spyCloseMicros - 2_000_000))
        return attachTopicsToCut(cut, query, observedAt, { technicalRecords: [amdTechCut, spyTechCut] })
      },
    })
    expect(fixture.snapshot.manifest.candidateExclusions?.map((e) => e.symbol)).toEqual(['AAPL'])
    expect(fixture.snapshot.quotes.some((q) => q.symbol === 'SPY')).toBe(false)
    expect(fixture.snapshot.trades.some((t) => t.symbol === 'SPY')).toBe(false)
    const expiresAt = new Date(Date.parse(fixture.observedAt) + fixture.protocol.inferenceValidityMs).toISOString()
    const batch = Result.getOrThrow(
      prepareJevTradingSignalBatch(fixture.owned, expiresAt, JevBatchPlanVersion.V8, {
        featureFlags: OBSERVED_ON_FLAGS,
      }),
    )
    expect(batch.plan.candidates.some((c) => c.symbol === 'SPY')).toBe(false)
    expect(
      Result.isFailure(
        makeJevTradingSignalRequest(fixture.observation.payload, 'SPY', { featureFlags: OBSERVED_ON_FLAGS }),
      ),
    ).toBe(true)
    const amd = buildObservedCandidateRequest(fixture.owned.verified, OBSERVED_ON_FLAGS, 'AMD')
    expect(amd.built.jevRequest.state.candidate.marketContext).toMatchObject({
      benchmarkRegime: 'STRONG_TAILWIND',
      benchmarkSessionVwapDirection: 'FAVORABLE',
      candidateVsBenchmarkVwapAlignment: 'BOTH_FAVORABLE',
    })
  })

  test('gapped SPY bars never forge full-quality VWAP and bar eviction preserves source invariant while tick eviction is ignored', async () => {
    // 1. Interior SPY gap (minute 5 missing) with valid gapped SPY technical receipt.
    const fixture = makeObservedEntryFixture({
      minute: 180,
      closeAtMinute: (symbol, t) => {
        if (symbol === 'SPY') {
          const frac = t <= 175 ? 0 : Math.min(1, (t - 175) / 5)
          return 580 * (1 + (20 * frac) / 10_000)
        }
        const ret = symbol === 'AMD' ? 95 : symbol === 'MSFT' ? 85 : symbol === 'QQQ' ? 35 : symbol === 'NVDA' ? 2 : 15
        const frac = t <= 150 ? 0 : Math.min(1, (t - 150) / 30)
        return 100 * (1 + (ret * frac) / 10_000)
      },
      filterBars: (bar) => !(bar.symbol === 'SPY' && bar.eventAt === xenonTestSession.at(5)),
      protocolDocument: candidateJevProtocolV60OrderFlowDocument as typeof candidateJevProtocolV60Document,
      patchCut: (cut, { query, observedAt }) => {
        const base = dropSpyQuotesTrades(cut)
        const spyBars = [...(base.projection.bars.get('SPY') ?? [])].map((entry) => entry.value)
        const gappedSpyTech = buildE2eTechnicalFeature(query, 'SPY', spyBars, '580000000', { gapped: true })
        return attachTopicsToCut(base, query, observedAt, { technicalRecords: [gappedSpyTech] })
      },
    })
    expect(fixture.snapshot.manifest.streaming.technical?.features.some((f) => f.value.material.symbol === 'SPY')).toBe(
      true,
    )
    const expiresAt = new Date(Date.parse(fixture.observedAt) + fixture.protocol.inferenceValidityMs).toISOString()
    const batch = Result.getOrThrow(
      prepareJevTradingSignalBatch(fixture.owned, expiresAt, JevBatchPlanVersion.V8, {
        featureFlags: OBSERVED_ON_FLAGS,
      }),
    )
    const amd = buildObservedCandidateRequest(fixture.owned.verified, OBSERVED_ON_FLAGS, 'AMD')
    const evidence = amd.entryInput.input.numericalState['benchmarkTechnical'] as BenchmarkTechnicalEvidence
    expect(evidence).toMatchObject({
      availability: 'RECORDED',
      vwapSessionPriceMicros: null,
      vwapSessionStatus: TechnicalReadiness.Gap,
    })
    expect(amd.built.jevRequest.state.candidate.marketContext).toMatchObject({
      benchmarkRegime: 'STRONG_TAILWIND',
      benchmarkSessionVwapDirection: 'UNAVAILABLE',
      candidateVsBenchmarkVwapAlignment: 'UNAVAILABLE',
    })
    const out = await dispatchAndDecide(fixture, batch, batch.plan)
    expect(out.target.selectedSymbols).toContain('AMD')

    // 2. Forged READY SPY technical receipt over gapped SPY bars is rejected by projection and never yields READY.
    const gappedSpyBars = makeBars('SPY', 100, 580).filter((_, i) => i !== 5)
    const forgedMaterial = {
      ...technicalFixture.material,
      symbol: 'SPY',
      sessionDate: '2026-09-11',
      universeId: universe.universeId,
      universeSymbolHash: universe.universeSymbolHash,
      windowStartMs: BASE_START_MS,
      windowEndMs: WINDOW_END_MS,
      inputs: gappedSpyBars.map((bar) => ({
        eventTimeNanos: String(BigInt(Date.parse(bar.eventAt)) * 1_000_000n),
        ingestionTimeNanos: String(BigInt(Date.parse(bar.ingestedAt)) * 1_000_000n),
        sourceTopic: bar.sourceTopic,
        sourcePartition: bar.sourcePartition,
        sourceOffset: bar.sourceOffset,
        contentHash: Result.getOrThrow(featureBarContentHash(bar)),
      })),
      values: {
        ...technicalFixture.material.values,
        vwapSessionPriceMicros: { status: TechnicalReadiness.Ready, value: '580000000' },
      },
    }
    const forgedSpyTech = {
      ...technicalFixture,
      producerRevision: 'forged-ready',
      material: forgedMaterial,
      featureId: Result.getOrThrow(canonicalHashV1Result(forgedMaterial)),
      computedAtMs: WINDOW_END_MS + 1_000,
    }
    expect(Result.isFailure(decodeTechnicalMarketFeature(forgedSpyTech))).toBe(true)
    const { state: forgedState } = buildProjection({
      spyBars: gappedSpyBars,
      spyTechRecord: {
        value: JSON.stringify(forgedSpyTech),
        offset: '1',
        availableAtMs: WINDOW_END_MS + 2_200,
        timestampMs: forgedSpyTech.computedAtMs,
      },
    })
    const forgedSelected = Result.getOrThrow(selectStreamingInputs(forgedState, makeQuery()))
    expect(forgedSelected.technical?.features.some((f) => f.value.material.symbol === 'SPY')).toBe(false)
    expect(forgedSelected.technical?.unavailableSymbols).toContain('SPY')

    // 3. Evicted SPY bars fail closed; evicted SPY quote/trade timestamps do not block readiness.
    const { state } = buildProjection({ spyBars: makeBars('SPY', 100, 580) })
    const query = makeQuery()
    const evictedSpyTicks = {
      ...state,
      minimumQuoteObservationMs: new Map(state.minimumQuoteObservationMs).set('SPY', OBSERVED_MS + 1),
      minimumTradeObservationMs: new Map(state.minimumTradeObservationMs).set('SPY', OBSERVED_MS + 1),
    }
    expect(hasObservedEntryFeature(evictedSpyTicks, query)).toBe(true)
    expect(Result.isSuccess(selectStreamingInputs(evictedSpyTicks, query))).toBe(true)

    const evictedSpyBars = {
      ...state,
      fullBarWindowStarts: new Map(state.fullBarWindowStarts).set(
        'SPY',
        new Date(BASE_START_MS + 60_000).toISOString().replace('Z', '000000Z'),
      ),
    }
    expect(hasObservedEntryFeature(evictedSpyBars, query)).toBe(false)
    expect(Result.isFailure(selectStreamingInputs(evictedSpyBars, query))).toBe(true)
  }, 30_000)
})
