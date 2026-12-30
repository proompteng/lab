import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { Result } from 'effect'

import { canonicalHashV1Result } from '../../hash'
import { candidateJevProtocolV60Document } from '../../jev/protocol'
import { xenonOpeningPortfolioAt } from '../../jev/native.test-support'
import { fundXenonEntry } from '../../jev/xenon-orders'
import { observedMarketForCandidate } from '../../jev/xenon-observed-market'
import { tapeContextForCandidate } from '../../jev/xenon-tape-context'
import { defaultXenonIntradayCorePolicy } from '../../strategy/xenon-intraday-core/policy'
import { planXenonProtectiveBracket, usdToMicros } from '../../strategy/xenon-intraday-core/signals'
import { withProviderSessions } from '../../testing/market-calendar-fixture'
import { decodeRollingMarketFeature } from '../features/contract'
import { IntradayCandidateEvidencePolicy, type IntradaySnapshotQuery } from '../intraday/model'
import { persistIntradayRecordRows } from '../intraday/verification'
import { KafkaBootstrapTimestampPolicy } from './bootstrap'
import { selectCompletedHftOfiQuoteBuckets, selectCompletedHftOfiTradeBuckets } from './hft-ofi-buckets'
import type { KafkaProjectionCut } from './kafka'
import { emptyStreamingProjection, incorporateMarketRecord } from './projection'
import { decodeRawMarketRecord, RawMarketEventKind, type KafkaMarketRecord, type StreamingUniverse } from './raw-events'
import { reproduceStreamingSnapshot } from './replay'
import { constructStreamingSnapshot } from './snapshot'

const featureFixture: unknown = JSON.parse(
  readFileSync(new URL('../features/fixtures/observed-price-window-v1.json', import.meta.url), 'utf8'),
)
const feature = Result.getOrThrow(decodeRollingMarketFeature(featureFixture))
const start = feature.material.windowStartMs
const end = feature.material.windowEndMs

const universe: StreamingUniverse = {
  universeId: feature.material.universeId,
  universeSymbolHash: feature.material.universeSymbolHash,
  symbols: ['AAPL'],
  topics: {
    bars: 'torghut.bars.1m.v1',
    quotes: 'torghut.quotes.v1',
    trades: 'torghut.trades.v1',
    features: 'torghut.market-features.v1',
  },
}

const calendarMaterial = withProviderSessions({
  schemaVersion: 'bayn.alpaca-market-calendar-observation.v2' as const,
  source: 'alpaca-v2-calendar' as const,
  requestedRange: { start: '2026-09-11', end: '2026-09-11' },
  timeZone: 'UTC' as const,
  sessions: [{ date: '2026-09-11', openAt: '2026-09-11T13:30:00.000Z', closeAt: '2026-09-11T20:00:00.000Z' }],
})

const makeQuery = (overrides?: Partial<IntradaySnapshotQuery>): IntradaySnapshotQuery => ({
  sessionDate: '2026-09-11',
  calendar: { ...calendarMaterial, normalizedResponseHash: Result.getOrThrow(canonicalHashV1Result(calendarMaterial)) },
  rangeStartAt: new Date(start).toISOString(),
  rangeEndAt: new Date(end).toISOString(),
  observedAt: new Date(end + 3_000).toISOString(),
  universeId: universe.universeId,
  universeSymbolHash: universe.universeSymbolHash,
  universe: universe.symbols,
  symbols: universe.symbols,
  candidateSymbols: universe.symbols,
  candidateEvidencePolicy: IntradayCandidateEvidencePolicy.MarketQuotesV2,
  feed: 'iex',
  delayClass: 'real_time_exchange_only',
  sourceTopics: { bars: universe.topics.bars, quotes: universe.topics.quotes, trades: universe.topics.trades },
  maximumQuoteAgeMs: 10_000,
  minimumWatermarkLagMs: 2_000,
  ...overrides,
})

const rawRecord = (
  channel: 'bars' | 'quotes' | 'trades' | 'updatedBars',
  offset: number,
  eventAtMs: number,
  payload: object,
  options?: {
    readonly source?: string | undefined
    readonly ingestAtMs?: number
    readonly symbol?: string
    readonly partition?: number
    readonly topic?: string
    readonly eventAtIso?: string
    readonly ingestAtIso?: string
  },
): KafkaMarketRecord => {
  const eventAt = options?.eventAtIso ?? new Date(eventAtMs).toISOString()
  const ingestAt =
    options?.ingestAtIso ??
    new Date(
      options?.ingestAtMs ?? (channel === 'bars' || channel === 'updatedBars' ? eventAtMs + 61_000 : eventAtMs),
    ).toISOString()
  const topic = options?.topic ?? (channel === 'updatedBars' ? universe.topics.bars : universe.topics[channel])
  return {
    topic,
    partition: options?.partition ?? 0,
    offset: String(offset),
    value: JSON.stringify({
      provider: 'alpaca',
      feed: 'iex',
      delayClass: 'real_time_exchange_only',
      marketSession: 'regular',
      channel,
      ...(options?.source === undefined ? {} : { source: options.source }),
      symbol: options?.symbol ?? 'AAPL',
      eventTs: eventAt,
      ingestTs: ingestAt,
      version: 2,
      isFinal: true,
      payload: { ...payload, t: eventAt },
    }),
  }
}

const barRecord = (index: number) =>
  rawRecord('bars', index, start + index * 60_000, {
    o: 100 + index,
    h: 102 + index,
    l: 99 + index,
    c: 101 + index,
    v: 10.25,
    vw: 100.5 + index,
    n: 2,
  })

const baseBars = () => Array.from({ length: 30 }, (_, index) => barRecord(index))
const featureRecord: KafkaMarketRecord = {
  topic: universe.topics.features,
  partition: 0,
  offset: '0',
  value: JSON.stringify(feature),
}

const cutFor = (
  projection: ReturnType<typeof emptyStreamingProjection>,
  targetUniverse = universe,
): KafkaProjectionCut => {
  const positions = Object.values(targetUniverse.topics)
    .sort()
    .map((topic) => ({
      topic,
      partition: 0,
      offset: String(BigInt(projection.offsets.get(`${topic}:0`) ?? '-1') + 1n),
    }))
  return {
    projection,
    positions,
    bootstrap: {
      schemaVersion: 'bayn.kafka-bootstrap.v1',
      epoch: projection.epoch,
      observedAtMs: end + 1_000,
      lowerTimestampMs: start - 5_000,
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

const incorporate = (records: readonly KafkaMarketRecord[], availableAtMs = end + 3_000, targetUniverse = universe) =>
  records.reduce(
    (state, record) => incorporateMarketRecord(state, record, targetUniverse, availableAtMs),
    emptyStreamingProjection('feed-quality-test'),
  )

describe('IEX WS + REST feed ingestion quality', () => {
  test('ignores historical source=rest trade and quote backfills while preserving rest bars, ws, rest_latest, and omitted sources', () => {
    const quotePayload = { bp: 130.0, bs: 200, ap: 130.02, as: 200 }
    const tradePayload = { p: 130.01, s: 100 }
    const barPayload = { o: 129, h: 131, l: 128.5, c: 130, v: 500, vw: 129.8, n: 12 }

    expect(
      Result.getOrThrow(
        decodeRawMarketRecord(rawRecord('trades', 1, end + 1_000, tradePayload, { source: 'rest' }), universe),
      ).kind,
    ).toBe(RawMarketEventKind.Ignored)
    expect(
      Result.getOrThrow(
        decodeRawMarketRecord(rawRecord('quotes', 2, end + 1_000, quotePayload, { source: 'rest' }), universe),
      ).kind,
    ).toBe(RawMarketEventKind.Ignored)

    // Control: bar recovery uses source='rest' and must stay accepted.
    expect(
      Result.getOrThrow(
        decodeRawMarketRecord(rawRecord('bars', 3, end - 60_000, barPayload, { source: 'rest' }), universe),
      ).kind,
    ).toBe(RawMarketEventKind.Bar)
    expect(
      Result.getOrThrow(
        decodeRawMarketRecord(rawRecord('updatedBars', 4, end - 60_000, barPayload, { source: 'rest' }), universe),
      ).kind,
    ).toBe(RawMarketEventKind.Bar)

    // Controls: ws, rest_latest, and omitted source remain accepted on trades and quotes.
    for (const source of ['ws', 'rest_latest', undefined] as const) {
      expect(
        Result.getOrThrow(
          decodeRawMarketRecord(rawRecord('trades', 5, end + 1_000, tradePayload, { source }), universe),
        ).kind,
      ).toBe(RawMarketEventKind.Trade)
      expect(
        Result.getOrThrow(
          decodeRawMarketRecord(rawRecord('quotes', 6, end + 1_000, quotePayload, { source }), universe),
        ).kind,
      ).toBe(RawMarketEventKind.Quote)
    }

    // End-to-end harmful case from Tuesday 18:54Z restart: live WS trade followed by late historical REST backfill.
    const quote = rawRecord('quotes', 1, end + 1_000, quotePayload, { source: 'ws', ingestAtMs: end + 1_038 })
    const liveTrade = rawRecord('trades', 1, end + 1_000, tradePayload, { source: 'ws', ingestAtMs: end + 1_043 })
    const backfillDup = rawRecord('trades', 2, end + 1_000, tradePayload, { source: 'rest', ingestAtMs: end + 15_200 })
    const backfillOld = rawRecord(
      'trades',
      3,
      end - 10_000,
      { p: 129.5, s: 50 },
      { source: 'rest', ingestAtMs: end + 15_200 },
    )

    let state = incorporate([...baseBars(), featureRecord, quote, liveTrade], end + 2_000)
    state = incorporateMarketRecord(state, backfillDup, universe, end + 16_000)
    state = incorporateMarketRecord(state, backfillOld, universe, end + 16_000)

    const snapshot = Result.getOrThrow(constructStreamingSnapshot(cutFor(state), makeQuery()))
    expect(snapshot.manifest.candidateExclusions).toEqual([])
    expect(snapshot.trades).toHaveLength(1)
    expect(snapshot.trades[0]?.sourceOffset).toBe('1')
    expect(snapshot.trades[0]?.ingestedAt).toBe(new Date(end + 1_043).toISOString().replace('Z', '000000Z'))

    // HFT OFI 5s bucket counts the live trade once, not twice.
    const tradeBuckets = selectCompletedHftOfiTradeBuckets(state.hftOfi, 'AAPL', new Date(end + 10_000).toISOString())
    expect(tradeBuckets).toHaveLength(1)
    expect(tradeBuckets[0]?.volumeAtoms).toBe(String(100n * 1_000_000_000n))

    // Downstream V60 tape context and protective bracket funding remain intact.
    const tape = tapeContextForCandidate({
      symbol: 'AAPL',
      observedAt: snapshot.manifest.observedAt,
      windowEndAt: snapshot.manifest.rangeEndAt,
      lastBarEventAt: new Date(end - 60_000).toISOString(),
      lastClose: 130,
      maximumQuoteAgeMs: snapshot.manifest.maximumQuoteAgeMs,
      session: {
        observedAt: snapshot.manifest.observedAt,
        completedBarWindowEndsAt: snapshot.manifest.rangeEndAt,
      },
      candidate: {
        symbol: 'AAPL',
        quote: {
          bid: snapshot.latestQuotes['AAPL']!.bidPrice,
          ask: snapshot.latestQuotes['AAPL']!.askPrice,
          bidSize: snapshot.latestQuotes['AAPL']!.bidSize,
          askSize: snapshot.latestQuotes['AAPL']!.askSize,
          ageMs: 2_000,
        },
        latestTrade: {
          price: snapshot.trades[0]!.price,
          size: snapshot.trades[0]!.size,
          ageMs: 2_000,
        },
      },
    })
    expect(tape.latestPrintVsQuote).toBe('INSIDE_SPREAD')

    const bracket = planXenonProtectiveBracket({
      symbol: 'AAPL',
      side: 'LONG',
      refPriceMicros: usdToMicros(130),
      stopBps: defaultXenonIntradayCorePolicy.p2StopBps,
      stopLimitSlippageBps: 20,
      entryLimitSlippageBps: 10,
      safetyTakeProfitBps: 1_500,
    })
    if (bracket === null) throw new Error('expected bracket')
    const funded = Result.getOrThrow(
      fundXenonEntry(
        {
          protocol: candidateJevProtocolV60Document,
          snapshot,
          portfolio: xenonOpeningPortfolioAt(snapshot.manifest.observedAt),
        },
        {
          action: 'ENTER',
          symbol: 'AAPL',
          side: 'LONG',
          tag: 'P2_MID_MEGA',
          notionalUsd: 20_000,
          stopPrice: Number(bracket.stopPriceMicros) / 1_000_000,
          maxHoldMinutes: defaultXenonIntradayCorePolicy.p2MidHoldMinutes,
          notionalMicros: 20_000_000_000n,
          bracketMicros: bracket,
        },
        () => 1_000_000n,
        { executionParityMode: 'v59_bundle_l1_l2t10_l3_g2' },
      ),
    )
    expect(funded).not.toBeNull()
    expect(funded?.tradeAnchoredEntryDecision?.admitted).toBe(true)
  })

  test('retains earlier ingestion timestamp on late identical same-eventAt redelivery and avoids OFI double-counting', () => {
    const t = end + 1_000
    const tradePayload = { i: 5001, p: 130.01, s: 100 }
    const quotePayload = { bp: 130.0, bs: 200, ap: 130.02, as: 200 }

    const firstTrade = rawRecord('trades', 10, t, tradePayload, { source: 'rest_latest', ingestAtMs: t + 1_297 })
    const lateRedeliveryTrade = rawRecord('trades', 11, t, tradePayload, {
      source: 'rest_latest',
      ingestAtMs: t + 11_327,
    })
    const firstQuote = rawRecord('quotes', 10, t, quotePayload, { source: 'rest_latest', ingestAtMs: t + 500 })
    const lateRedeliveryQuote = rawRecord('quotes', 11, t, quotePayload, {
      source: 'rest_latest',
      ingestAtMs: t + 11_500,
    })

    let state = incorporate([...baseBars(), featureRecord, firstQuote, firstTrade], t + 1_500)
    state = incorporateMarketRecord(state, lateRedeliveryQuote, universe, t + 12_000)
    state = incorporateMarketRecord(state, lateRedeliveryTrade, universe, t + 12_000)

    // Kafka consumer offsets advance past the redeliveries, while the fresher observations stay intact.
    expect(state.offsets.get(`${universe.topics.quotes}:0`)).toBe('11')
    expect(state.offsets.get(`${universe.topics.trades}:0`)).toBe('11')
    expect(state.quotes.get('AAPL')?.value.sourceOffset).toBe('10')
    expect(state.quotes.get('AAPL')?.value.ingestedAt).toBe(new Date(t + 500).toISOString().replace('Z', '000000Z'))
    expect(state.trades.get('AAPL')?.value.sourceOffset).toBe('10')
    expect(state.trades.get('AAPL')?.value.ingestedAt).toBe(new Date(t + 1_297).toISOString().replace('Z', '000000Z'))
    expect(state.trades.get('AAPL')?.executionId).toBe('5001')

    // Redelivery cannot move the original availability time or add volume.
    const internalQuoteBucket = state.hftOfi.quotes.get('AAPL')?.buckets[0]
    const internalTradeBucket = state.hftOfi.trades.get('AAPL')?.buckets[0]
    expect(internalQuoteBucket?.quoteCount).toBe(1)
    expect(internalQuoteBucket?.flowAvailableAtNanos).toBe(String(BigInt(t + 1_500) * 1_000_000n))
    expect(internalTradeBucket?.tradeCount).toBe(1)
    expect(internalTradeBucket?.volumeAtoms).toBe(String(100n * 1_000_000_000n))
    expect(internalTradeBucket?.maxAvailableAtMs).toBe(t + 1_500)

    // Snapshot remains admitted (no false freshness exclusion from overwritten ingestTs) and replays identically.
    const snapshot = Result.getOrThrow(
      constructStreamingSnapshot(cutFor(state), makeQuery({ observedAt: new Date(t + 2_000).toISOString() })),
    )
    expect(snapshot.manifest.candidateExclusions).toEqual([])
    const rows = Result.getOrThrow(persistIntradayRecordRows(snapshot))
    const replayed = Result.getOrThrow(reproduceStreamingSnapshot(snapshot.manifest, rows))
    expect(replayed.manifest.contentHash).toBe(snapshot.manifest.contentHash)
    expect(replayed.manifest.snapshotId).toBe(snapshot.manifest.snapshotId)
  })

  test('prefers earlier-ingested ws observation over slower rest_latest for identical same-eventAt tick without double-counting OFI', () => {
    const t = end + 1_000
    const quotePayload = { bp: 130.0, bs: 200, ap: 130.02, as: 200 }
    const tradePayload = { i: 5002, p: 130.01, s: 100 }

    const restQuote = rawRecord('quotes', 10, t, quotePayload, { source: 'rest_latest', ingestAtMs: t + 900 })
    const wsQuote = rawRecord('quotes', 11, t, quotePayload, { source: 'ws', ingestAtMs: t + 40 })
    const restTrade = rawRecord('trades', 10, t, tradePayload, { source: 'rest_latest', ingestAtMs: t + 900 })
    const wsTrade = rawRecord('trades', 11, t, tradePayload, { source: 'ws', ingestAtMs: t + 40 })

    let state = incorporate([...baseBars(), featureRecord, restQuote, restTrade], t + 1_000)
    state = incorporateMarketRecord(state, wsQuote, universe, t + 1_050)
    state = incorporateMarketRecord(state, wsTrade, universe, t + 1_050)

    expect(state.quotes.get('AAPL')?.value.sourceOffset).toBe('11')
    expect(state.quotes.get('AAPL')?.value.ingestedAt).toBe(new Date(t + 40).toISOString().replace('Z', '000000Z'))
    expect(state.trades.get('AAPL')?.value.sourceOffset).toBe('11')
    expect(state.trades.get('AAPL')?.value.ingestedAt).toBe(new Date(t + 40).toISOString().replace('Z', '000000Z'))

    // HFT OFI still counts the identical tick exactly once.
    expect(state.hftOfi.quotes.get('AAPL')?.buckets[0]?.quoteCount).toBe(1)
    expect(state.hftOfi.trades.get('AAPL')?.buckets[0]?.tradeCount).toBe(1)
    expect(state.hftOfi.trades.get('AAPL')?.buckets[0]?.volumeAtoms).toBe(String(100n * 1_000_000_000n))
  })

  test('preserves distinct same-eventAt executions with different 64-bit trade IDs or missing IDs', () => {
    const t = end + 1_000
    const tradeWithRawId = (offset: number, rawId: string, ingestAtMs: number): KafkaMarketRecord => {
      const base = rawRecord('trades', offset, t, { p: 130.01, s: 100 }, { source: 'ws', ingestAtMs })
      return {
        ...base,
        value: base.value.replace('"payload":{', `"payload":{"i":${rawId},`),
      }
    }

    const first = tradeWithRawId(10, '9007199254740993', t + 40)
    const distinctLater = tradeWithRawId(11, '9007199254740994', t + 80)
    const distinctEqual = tradeWithRawId(12, '9007199254740995', t + 80)
    const redeliveryOfFirst = tradeWithRawId(13, '9007199254740993', t + 120)
    const missingIdA = rawRecord('trades', 14, t, { p: 130.01, s: 100 }, { source: 'ws', ingestAtMs: t + 130 })
    const missingIdB = rawRecord('trades', 15, t, { p: 130.01, s: 100 }, { source: 'ws', ingestAtMs: t + 140 })

    let state = incorporate([...baseBars(), featureRecord, first], t + 50)
    state = incorporateMarketRecord(state, distinctLater, universe, t + 90)
    state = incorporateMarketRecord(state, distinctEqual, universe, t + 90)
    state = incorporateMarketRecord(state, redeliveryOfFirst, universe, t + 130)
    state = incorporateMarketRecord(state, missingIdA, universe, t + 140)
    state = incorporateMarketRecord(state, missingIdB, universe, t + 150)

    const history = state.tradeHistory.get('AAPL') ?? []
    expect(history.map((entry) => entry.value.sourceOffset)).toEqual(['10', '11', '12', '14', '15'])
    expect(history.map((entry) => entry.executionId)).toEqual([
      '9007199254740993',
      '9007199254740994',
      '9007199254740995',
      undefined,
      undefined,
    ])
    const tradeBucket = state.hftOfi.trades.get('AAPL')?.buckets[0]
    expect(tradeBucket?.tradeCount).toBe(5)
    expect(tradeBucket?.volumeAtoms).toBe(String(500n * 1_000_000_000n))
  })

  test('valid control: distinct same-eventAt quote update replaces prior wide quote and updates spread and print direction', () => {
    const t = end + 1_000
    const wideQuote = rawRecord(
      'quotes',
      10,
      t,
      { bp: 100.0, bs: 200, ap: 101.0, as: 200 },
      { source: 'ws', ingestAtMs: t + 30 },
    )
    const tightQuote = rawRecord(
      'quotes',
      11,
      t,
      { bp: 100.48, bs: 200, ap: 100.5, as: 200 },
      { source: 'ws', ingestAtMs: t + 35 },
    )
    const trade = rawRecord('trades', 10, t, { p: 100.5, s: 100 }, { source: 'ws', ingestAtMs: t + 40 })

    const state = incorporate([...baseBars(), featureRecord, wideQuote, tightQuote, trade], t + 1_000)
    expect(state.quotes.get('AAPL')?.value.sourceOffset).toBe('11')
    expect(state.quotes.get('AAPL')?.value.bidPrice).toBe(100.48)
    expect(state.quotes.get('AAPL')?.value.askPrice).toBe(100.5)
    expect(state.hftOfi.quotes.get('AAPL')?.buckets[0]?.quoteCount).toBe(2)

    const observed = observedMarketForCandidate({
      technical: undefined,
      symbol: 'AAPL',
      windowEndMs: end,
      observedAtMs: t + 1_000,
      lastBarAtMs: end - 60_000,
      lastCloseMicros: 100_490_000n,
      hasMinuteGaps: false,
      quote: {
        symbol: 'AAPL',
        bidPrice: state.quotes.get('AAPL')!.value.bidPrice,
        askPrice: state.quotes.get('AAPL')!.value.askPrice,
        bidSize: state.quotes.get('AAPL')!.value.bidSize,
        askSize: state.quotes.get('AAPL')!.value.askSize,
        ageMs: 1_000,
        maximumQuoteAgeMs: 10_000,
      },
    })
    expect(observed.observedSpread).toBe('TIGHT')

    const tape = tapeContextForCandidate({
      symbol: 'AAPL',
      observedAt: new Date(t + 1_000).toISOString(),
      windowEndAt: new Date(end).toISOString(),
      lastBarEventAt: new Date(end - 60_000).toISOString(),
      lastClose: 100.49,
      maximumQuoteAgeMs: 10_000,
      session: { observedAt: new Date(t + 1_000).toISOString(), completedBarWindowEndsAt: new Date(end).toISOString() },
      candidate: {
        symbol: 'AAPL',
        quote: { bid: 100.48, ask: 100.5, bidSize: 200, askSize: 200, ageMs: 1_000 },
        latestTrade: { price: 100.5, size: 100, ageMs: 1_000 },
      },
    })
    expect(tape.latestPrintVsQuote).toBe('AT_ASK')
    expect(selectCompletedHftOfiQuoteBuckets(state.hftOfi, 'AAPL', new Date(t + 10_000).toISOString())).toHaveLength(1)
  })

  test('adverse control: withdrawn quote side replaces prior two-sided quote and fails closed with not-ready', () => {
    const t = end + 1_000
    const twoSided = rawRecord(
      'quotes',
      10,
      t,
      { bp: 100.0, bs: 200, ap: 100.05, as: 200 },
      { source: 'rest_latest', ingestAtMs: t + 100 },
    )
    const withdrawn = rawRecord(
      'quotes',
      11,
      t + 500,
      { bp: 0, bs: 0, ap: 100.05, as: 100 },
      { source: 'rest_latest', ingestAtMs: t + 600 },
    )
    const trade = rawRecord('trades', 10, t, { p: 100.02, s: 100 }, { source: 'rest_latest', ingestAtMs: t + 100 })

    const state = incorporate([...baseBars(), featureRecord, twoSided, withdrawn, trade], t + 1_000)
    expect(state.quotes.get('AAPL')?.value.bidPrice).toBe(0)
    expect(state.quotes.get('AAPL')?.value.sourceOffset).toBe('11')

    const snapshotResult = constructStreamingSnapshot(
      cutFor(state),
      makeQuery({ observedAt: new Date(t + 1_000).toISOString() }),
    )
    expect(Result.isFailure(snapshotResult)).toBe(true)
    if (Result.isFailure(snapshotResult)) {
      expect(snapshotResult.failure.reason).toBe('not-ready')
    }
  })
})
