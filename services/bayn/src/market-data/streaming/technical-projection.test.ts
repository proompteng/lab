import { withProviderSessions } from '../../testing/market-calendar-fixture'
import { summarizeStreamingSymbol } from '../../streaming-diagnostics-command'
import { expect, test } from 'bun:test'
import { Result } from 'effect'
import technicalFixture from '../features/fixtures/technical-indicators-v1.json'
import technicalFixtureV3 from '../features/fixtures/technical-indicators-v3.json'
import technicalFixtureV4 from '../features/fixtures/technical-indicators-v4.json'
import rollingFixture from '../features/fixtures/observed-price-window-v1.json'
import {
  decodeTechnicalMarketFeature,
  TechnicalFeatureDefinition,
  technicalInputRevisionSum,
  technicalInputsDigest,
  TechnicalReadiness,
} from '../features/technical-contract'
import { decodeRollingMarketFeature, featureBarContentHash } from '../features/contract'
import { canonicalHashV1Result, sha256 } from '../../hash'
import {
  IntradayBenchmarkEvidencePolicy,
  IntradayCandidateEvidencePolicy,
  type IntradayBar,
  type IntradaySnapshotQuery,
} from '../intraday/model'
import { persistIntradayRecordRows } from '../intraday/verification'
import {
  createLiveStreamingProjection,
  emptyStreamingProjection,
  incorporateMarketRecord,
  incorporateRecordedMarketValue,
  type StreamingProjection,
} from './projection'
import { selectStreamingInputs } from './inputs'
import { constructSimulatedSnapshot, constructStreamingSnapshot } from './snapshot'
import { reproduceSimulatedSnapshot, reproduceStreamingSnapshot } from './replay'
import { advanceHistoricalMarketCursor, createHistoricalMarketCursor } from './historical'
import { KafkaBootstrapTimestampPolicy } from './bootstrap'

const feature = Result.getOrThrow(
  decodeTechnicalMarketFeature({ ...technicalFixture, computedAtMs: technicalFixture.material.windowEndMs + 1000 }),
)
const end = feature.material.windowEndMs
const start = end - 30 * 60_000
const observed = end + 3000
const topic = 'torghut.technical-features.v1'
const universe = {
  universeId: feature.material.universeId,
  universeSymbolHash: feature.material.universeSymbolHash,
  symbols: ['AAPL'],
  topics: {
    bars: 'torghut.bars.1m.v1',
    quotes: 'torghut.quotes.v1',
    trades: 'torghut.trades.v1',
    features: 'torghut.market-features.v1',
    technicalFeatures: topic,
  },
}
const bars: IntradayBar[] = feature.material.inputs.slice(-30).map((input) => ({
  provider: 'alpaca',
  feed: 'iex',
  delayClass: 'real_time_exchange_only',
  marketSession: 'regular',
  universeId: universe.universeId,
  universeSymbolHash: universe.universeSymbolHash,
  symbol: 'AAPL',
  channel: 'bars',
  final: true,
  schemaVersion: 1,
  eventAt: new Date(Number(BigInt(input.eventTimeNanos) / 1_000_000n)).toISOString(),
  ingestedAt: new Date(Number(BigInt(input.ingestionTimeNanos) / 1_000_000n)).toISOString(),
  sourceTopic: input.sourceTopic,
  sourcePartition: input.sourcePartition,
  sourceOffset: input.sourceOffset,
  open: 100,
  high: 101,
  low: 99,
  close: 100,
  volume: 2,
  vwap: 99.5,
  tradeCount: '2',
}))
const rollingMaterial = {
  ...rollingFixture.material,
  windowStartMs: start,
  windowEndMs: end,
  inputs: feature.material.inputs.slice(-30),
  values: {
    referencePriceMicros: '100000000',
    rangeHighPriceMicros: '101000000',
    rangeLowPriceMicros: '99000000',
    lastClosePriceMicros: '100000000',
    totalVolumeMicros: '60000000',
  },
}
const rolling = Result.getOrThrow(
  decodeRollingMarketFeature({
    ...rollingFixture,
    material: rollingMaterial,
    featureId: Result.getOrThrow(canonicalHashV1Result(rollingMaterial)),
    computedAtMs: end + 1000,
  }),
)
const calendar = withProviderSessions({
  schemaVersion: 'bayn.alpaca-market-calendar-observation.v2' as const,
  source: 'alpaca-v2-calendar' as const,
  requestedRange: { start: '2026-09-11', end: '2026-09-11' },
  timeZone: 'UTC' as const,
  sessions: [{ date: '2026-09-11', openAt: '2026-09-11T13:30:00.000Z', closeAt: '2026-09-11T20:00:00.000Z' }],
})
const query: IntradaySnapshotQuery = {
  sessionDate: '2026-09-11',
  calendar: { ...calendar, normalizedResponseHash: Result.getOrThrow(canonicalHashV1Result(calendar)) },
  rangeStartAt: new Date(start).toISOString(),
  rangeEndAt: new Date(end).toISOString(),
  observedAt: new Date(observed).toISOString(),
  universeId: universe.universeId,
  universeSymbolHash: universe.universeSymbolHash,
  universe: universe.symbols,
  symbols: universe.symbols,
  feed: 'iex',
  delayClass: 'real_time_exchange_only',
  sourceTopics: { bars: universe.topics.bars, quotes: universe.topics.quotes, trades: universe.topics.trades },
  maximumQuoteAgeMs: 2000,
  minimumWatermarkLagMs: 2000,
}
const record = (offset = '0', value: unknown = feature) => ({
  topic,
  partition: 0,
  offset,
  timestampMs: feature.computedAtMs,
  value: JSON.stringify(value),
})
const initial = () => {
  let state = emptyStreamingProjection('technical-test', topic)
  for (const bar of bars) state = incorporateRecordedMarketValue(state, bar, universe, end + 2000)
  for (const channel of ['quotes', 'trades'] as const)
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
          symbol: 'AAPL',
          eventTs: new Date(end + 2000).toISOString(),
          ingestTs: new Date(end + 2000).toISOString(),
          version: 2,
          payload: {
            t: new Date(end + 2000).toISOString(),
            ...(channel === 'quotes' ? { bp: 100, ap: 100.01, bs: 100, as: 100 } : { p: 100, s: 100 }),
          },
        }),
      },
      universe,
      end + 2000,
    )
  return incorporateMarketRecord(
    state,
    { topic: universe.topics.features, partition: 0, offset: '0', value: JSON.stringify(rolling) },
    universe,
    end + 2000,
  )
}
const cut = (projection: StreamingProjection) => {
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
      observedAtMs: end + 1000,
      lowerTimestampMs: start - 5000,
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
const select = (state: StreamingProjection) => Result.getOrThrow(selectStreamingInputs(state, query))

test('optional technical inputs preserve baseline data when absent, malformed or late', () => {
  const base = initial()
  const selected = select(base)
  expect(selected.technical?.unavailableSymbols).toEqual(['AAPL'])
  const bad = incorporateMarketRecord(base, record('0', { broken: true }), universe, end + 2200)
  expect(bad.rejections.size).toBe(0)
  expect(bad.technicalRejections).toHaveLength(1)
  expect(select(bad).featureReceipts).toEqual(selected.featureReceipts)
  expect(select(bad).bars).toEqual(selected.bars)
  const late = incorporateMarketRecord(base, record(), universe, observed + 1)
  expect(select(late).technical?.features).toHaveLength(0)
  const snapshot = Result.getOrThrow(constructStreamingSnapshot(cut(bad), query))
  expect(
    Result.getOrThrow(
      reproduceStreamingSnapshot(snapshot.manifest, Result.getOrThrow(persistIntradayRecordRows(snapshot))),
    ).manifest,
  ).toEqual(snapshot.manifest)
})

test('exact technical suffix joins as-of and immutable conflicts remove optional evidence', () => {
  const base = initial()
  const ready = incorporateMarketRecord(base, record(), universe, end + 2200)
  expect(select(ready).technical?.features[0]?.value).toEqual(feature)
  expect(select(ready).technical?.unavailableSymbols).toEqual([])
  expect(summarizeStreamingSymbol(ready, 'AAPL', observed).technical?.matchedFeatures[0]).toMatchObject({
    featureId: feature.featureId,
    matchedRawBars: 30,
    values: feature.material.values,
  })
  const duplicate = incorporateMarketRecord(ready, record('1'), universe, end + 2300)
  expect(duplicate.technicalFeatures.get('AAPL')).toHaveLength(1)
  expect(select(duplicate).technical?.features[0]?.availableAtMs).toBe(end + 2200)
  const conflict = incorporateMarketRecord(
    ready,
    record('0', { ...feature, producerRevision: 'conflict' }),
    universe,
    end + 2400,
  )
  expect(select(conflict).technical?.features).toHaveLength(0)
  expect(summarizeStreamingSymbol(conflict, 'AAPL', observed).technical?.matchedFeatures).toHaveLength(0)
  const malformed = incorporateMarketRecord(ready, { ...record('2'), value: '{' }, universe, end + 2400)
  const discarded = {
    ...ready,
    technicalRejectionsDiscardedThrough: { availableAtMs: end + 2200, sequence: ready.sequence },
  }
  for (const invalidated of [malformed, discarded]) {
    expect(select(invalidated).technical?.features).toHaveLength(0)
    expect(summarizeStreamingSymbol(invalidated, 'AAPL', observed).technical?.matchedFeatures).toHaveLength(0)
  }
  expect(select(conflict).featureReceipts).toEqual(select(base).featureReceipts)
  const wrong = { ...feature.material, universeId: 'other' }
  expect(
    select(
      incorporateMarketRecord(
        base,
        record('0', { ...feature, material: wrong, featureId: Result.getOrThrow(canonicalHashV1Result(wrong)) }),
        universe,
        end + 2200,
      ),
    ).technical?.features,
  ).toHaveLength(0)
  const corrected = {
    ...feature.material,
    inputs: feature.material.inputs.map((input, index) => (index === 60 ? { ...input, sourceOffset: '9999' } : input)),
  }
  expect(
    select(
      incorporateMarketRecord(
        base,
        record('0', {
          ...feature,
          material: corrected,
          featureId: Result.getOrThrow(canonicalHashV1Result(corrected)),
        }),
        universe,
        end + 2200,
      ),
    ).technical?.features,
  ).toHaveLength(0)
})

test('a valid technical record after an evicted rejection in the same millisecond is available', () => {
  let state = initial()
  for (let offset = 0; offset < 257; offset++) {
    state = incorporateMarketRecord(state, record(String(offset), { invalid: true }), universe, end + 2200)
  }
  expect(state.technicalRejections).toHaveLength(256)
  expect(select(state).technical?.features).toHaveLength(0)
  const recovered = incorporateMarketRecord(state, record('257'), universe, end + 2200)
  expect(select(recovered).technical?.features[0]?.value.featureId).toBe(feature.featureId)
  expect(summarizeStreamingSymbol(recovered, 'AAPL', observed).technical?.matchedFeatures[0]?.featureId).toBe(
    feature.featureId,
  )
})

test('a new technical revision supersedes the previous value before matching raw correction arrives', () => {
  const ready = incorporateMarketRecord(initial(), record(), universe, end + 2200)
  const material = {
    ...feature.material,
    inputs: feature.material.inputs.map((input, index) => (index === 60 ? { ...input, sourceOffset: '9999' } : input)),
  }
  const corrected = { ...feature, material, featureId: Result.getOrThrow(canonicalHashV1Result(material)) }
  const waiting = incorporateMarketRecord(ready, record('1', corrected), universe, end + 2500)
  expect(select(waiting).technical?.features).toHaveLength(0)
  expect(select(waiting).technical?.unavailableSymbols).toEqual(['AAPL'])
  expect(summarizeStreamingSymbol(waiting, 'AAPL', observed).technical?.matchedFeatures).toHaveLength(0)
  const earlier = Result.getOrThrow(
    selectStreamingInputs(waiting, { ...query, observedAt: new Date(end + 2400).toISOString() }),
  )
  expect(earlier.technical?.features[0]?.value.featureId).toBe(feature.featureId)
  const original = bars.at(-1)
  if (original === undefined) throw new Error('missing final bar')
  const correctedBar = { ...original, sourceOffset: '9999' }
  const updatedRaw = incorporateRecordedMarketValue(waiting, correctedBar, universe, end + 2600)
  const updatedRollingMaterial = { ...rollingMaterial, inputs: material.inputs.slice(-30) }
  const updated = incorporateMarketRecord(
    updatedRaw,
    {
      topic: universe.topics.features,
      partition: 0,
      offset: '1',
      value: JSON.stringify({
        ...rolling,
        material: updatedRollingMaterial,
        featureId: Result.getOrThrow(canonicalHashV1Result(updatedRollingMaterial)),
      }),
    },
    universe,
    end + 2700,
  )
  expect(select(updated).technical?.features[0]?.value.featureId).toBe(corrected.featureId)
  expect(
    summarizeStreamingSymbol(updated, 'AAPL', observed).technical?.matchedFeatures.map((value) => value.featureId),
  ).toEqual([corrected.featureId])
})

test('rolling regeneration time cannot admit technical records computed after their arrival', () => {
  const regeneratedAtMs = end + 86_400_000
  const source = Result.getOrThrow(createHistoricalMarketCursor('d'.repeat(64), [universe], regeneratedAtMs))
  const rollingCursor = Result.getOrThrow(
    advanceHistoricalMarketCursor(source, {
      availableAtMs: observed,
      record: {
        topic: universe.topics.features,
        partition: 0,
        offset: '0',
        value: JSON.stringify({ ...rolling, computedAtMs: regeneratedAtMs }),
      },
    }),
  )
  expect(rollingCursor.projection.features.get('AAPL')).toHaveLength(1)
  const rejected = Result.getOrThrow(
    advanceHistoricalMarketCursor(rollingCursor, {
      availableAtMs: observed + 1,
      record: {
        ...record(),
        timestampMs: regeneratedAtMs,
        value: JSON.stringify({ ...feature, computedAtMs: regeneratedAtMs }),
      },
    }),
  )
  expect(rejected.projection.technicalFeatures.size).toBe(0)
  expect(rejected.projection.technicalRejections[0]?.reason).toBe('technical-identity-or-availability')
  expect(rejected.projection.features.get('AAPL')).toHaveLength(1)
  const accepted = Result.getOrThrow(
    advanceHistoricalMarketCursor(rejected, { availableAtMs: observed + 2, record: record('1') }),
  )
  expect(accepted.projection.technicalFeatures.get('AAPL')).toHaveLength(1)
})

test('explicit technical regeneration preserves computation time and reproduces the modeled input cut', () => {
  const recordedAtMs = end + 86_400_000
  const source = {
    runId: 'c'.repeat(64),
    sourceManifestHash: 'e'.repeat(64),
    marketSources: [universe] as const,
    regeneratedTechnicalFeaturesRecordedAtMs: recordedAtMs,
    deliveryModel: {
      schemaVersion: 'bayn.supplied-arrival-times.v1' as const,
      description: 'Explicit regenerated technical availability',
      tieBreak: 'availability-topic-partition-offset' as const,
    },
  }
  const empty = Result.getOrThrow(createHistoricalMarketCursor(source.runId, [universe], undefined, source))
  const cursor = Result.getOrThrow(
    advanceHistoricalMarketCursor(
      {
        ...empty,
        projection: { ...initial(), epoch: empty.projection.epoch, availabilityMode: 'simulated' as const },
      },
      {
        availableAtMs: end + 2200,
        record: {
          ...record(),
          timestampMs: recordedAtMs,
          value: JSON.stringify({ ...feature, computedAtMs: recordedAtMs }),
        },
      },
    ),
  )
  expect(cursor.projection.technicalRejections).toHaveLength(0)
  const simulated = Result.getOrThrow(constructSimulatedSnapshot(cursor, source, query))
  const retained = simulated.manifest.streaming.technical?.features[0]
  expect(retained?.value.computedAtMs).toBe(recordedAtMs)
  expect(retained?.availableAtMs).toBe(end + 2200)
  const rows = Result.getOrThrow(persistIntradayRecordRows(simulated))
  expect(Result.getOrThrow(reproduceSimulatedSnapshot(simulated.manifest, rows)).manifest).toEqual(simulated.manifest)
  expect(
    Result.isFailure(
      constructSimulatedSnapshot(
        cursor,
        { ...source, regeneratedTechnicalFeaturesRecordedAtMs: recordedAtMs - 1 },
        query,
      ),
    ),
  ).toBe(true)
  const tooEarly = Result.getOrThrow(
    createHistoricalMarketCursor(source.runId, [universe], undefined, {
      ...source,
      regeneratedTechnicalFeaturesRecordedAtMs: recordedAtMs - 10_000,
    }),
  )
  const rejected = Result.getOrThrow(
    advanceHistoricalMarketCursor(tooEarly, {
      availableAtMs: end + 2200,
      record: {
        ...record(),
        timestampMs: recordedAtMs,
        value: JSON.stringify({ ...feature, computedAtMs: recordedAtMs }),
      },
    }),
  )
  expect(rejected.projection.technicalFeatures.size).toBe(0)
  expect(rejected.projection.technicalRejections[0]?.reason).toBe('technical-identity-or-availability')
})

test('live and simulated snapshots reproduce technical payload and provenance, rejecting tampering', () => {
  const ready = incorporateMarketRecord(initial(), record(), universe, end + 2200)
  const snapshot = Result.getOrThrow(constructStreamingSnapshot(cut(ready), query))
  const rows = Result.getOrThrow(persistIntradayRecordRows(snapshot))
  expect(Result.getOrThrow(reproduceStreamingSnapshot(snapshot.manifest, rows)).manifest).toEqual(snapshot.manifest)
  const technical = snapshot.manifest.streaming.technical
  if (technical === undefined) throw new Error('missing optional evidence')
  for (const changed of [
    { ...technical, topic: 'other' },
    { ...technical, features: [] },
    { ...technical, features: technical.features.map((receipt) => ({ ...receipt, availableAtMs: observed + 1 })) },
    { ...technical, features: technical.features.map((receipt) => ({ ...receipt, offset: '99' })) },
    { ...technical, unavailableSymbols: ['AAPL'] },
  ])
    expect(
      Result.isFailure(
        reproduceStreamingSnapshot(
          { ...snapshot.manifest, streaming: { ...snapshot.manifest.streaming, technical: changed } },
          rows,
        ),
      ),
    ).toBe(true)
  const source = {
    runId: 'a'.repeat(64),
    sourceManifestHash: 'b'.repeat(64),
    marketSources: [universe] as const,
    deliveryModel: {
      schemaVersion: 'bayn.supplied-arrival-times.v1' as const,
      description: 'literal test availability',
      tieBreak: 'availability-topic-partition-offset' as const,
    },
  }
  const empty = Result.getOrThrow(createHistoricalMarketCursor(source.runId, [universe], undefined, source))
  const cursor = {
    ...empty,
    projection: { ...ready, epoch: empty.projection.epoch, availabilityMode: 'simulated' as const },
  }
  const simulated = Result.getOrThrow(constructSimulatedSnapshot(cursor, source, query))
  expect(Result.getOrThrow(reproduceSimulatedSnapshot(simulated.manifest, rows)).manifest).toEqual(simulated.manifest)
  expect(
    Result.isFailure(
      constructSimulatedSnapshot(
        cursor,
        { ...source, marketSources: [{ ...universe, topics: { ...universe.topics, technicalFeatures: 'other' } }] },
        query,
      ),
    ),
  ).toBe(true)
})

test('selectStreamingInputs rejects a technical feature whose inputs include a bar missing from the snapshot window', () => {
  const base = initial()
  const ready = incorporateMarketRecord(base, record(), universe, end + 2200)
  expect(select(ready).technical?.features).toHaveLength(1)

  // Drop the opening bar inside [rangeStartAt, rangeEndAt) while keeping the technical feature
  // that was computed over all 30 bars in that window.
  const missingFirstBar = (ready.bars.get('AAPL') ?? []).filter((entry) => Date.parse(entry.value.eventAt) !== start)
  const sparseState: StreamingProjection = {
    ...ready,
    bars: new Map(ready.bars).set('AAPL', missingFirstBar),
  }
  const selected = Result.getOrThrow(
    selectStreamingInputs(sparseState, {
      ...query,
      candidateSymbols: ['AAPL'],
      candidateEvidencePolicy: IntradayCandidateEvidencePolicy.MarketQuotesV2,
    }),
  )
  expect(selected.technical?.features).toHaveLength(0)
  expect(selected.technical?.unavailableSymbols).toEqual(['AAPL'])
})

test('stale same-window technical revisions and subsets do not displace a matching newer revision', () => {
  const originalBar = bars.at(-1)
  if (originalBar === undefined) throw new Error('missing final bar')
  const correctedBar = { ...originalBar, sourceOffset: '9999' }
  const correctedMaterial = {
    ...feature.material,
    inputs: feature.material.inputs.map((input, index) => (index === 60 ? { ...input, sourceOffset: '9999' } : input)),
  }
  const correctedFeature = Result.getOrThrow(
    decodeTechnicalMarketFeature({
      ...feature,
      material: correctedMaterial,
      featureId: Result.getOrThrow(canonicalHashV1Result(correctedMaterial)),
    }),
  )
  const correctedRollingMaterial = { ...rollingMaterial, inputs: correctedMaterial.inputs.slice(-30) }
  const correctedRolling = Result.getOrThrow(
    decodeRollingMarketFeature({
      ...rolling,
      material: correctedRollingMaterial,
      featureId: Result.getOrThrow(canonicalHashV1Result(correctedRollingMaterial)),
    }),
  )
  const gap = { status: TechnicalReadiness.Gap, value: null }
  const subsetMaterial = {
    ...correctedMaterial,
    inputs: correctedMaterial.inputs.slice(1),
    values: {
      ...correctedMaterial.values,
      ema12PriceMicros: gap,
      ema26PriceMicros: gap,
      macdPriceMicros: gap,
      macdSignalPriceMicros: gap,
      macdHistogramPriceMicros: gap,
      rsi14Micros: gap,
      weightedCloseSessionPriceMicros: gap,
      vwapSessionPriceMicros: gap,
      realizedVolatility60ReturnsPpm: { status: TechnicalReadiness.Warming, value: null },
    },
  }
  const subsetFeature = Result.getOrThrow(
    decodeTechnicalMarketFeature({
      ...feature,
      material: subsetMaterial,
      featureId: Result.getOrThrow(canonicalHashV1Result(subsetMaterial)),
    }),
  )

  let base = incorporateRecordedMarketValue(initial(), correctedBar, universe, end + 2000)
  base = incorporateMarketRecord(
    base,
    { topic: universe.topics.features, partition: 0, offset: '1', value: JSON.stringify(correctedRolling) },
    universe,
    end + 2000,
  )
  const ready = incorporateMarketRecord(base, record('0', correctedFeature), universe, end + 2200)
  expect(select(ready).technical?.features[0]?.value.featureId).toBe(correctedFeature.featureId)

  // Delayed stale bar revision arrives after the matching newer revision.
  const afterStale = incorporateMarketRecord(ready, record('1', feature), universe, end + 2500)
  expect(select(afterStale).technical?.features[0]?.value.featureId).toBe(correctedFeature.featureId)
  expect(select(afterStale).technical?.unavailableSymbols).toEqual([])
  expect(summarizeStreamingSymbol(afterStale, 'AAPL', observed).technical?.matchedFeatures[0]?.featureId).toBe(
    correctedFeature.featureId,
  )

  // Delayed subset (missing opening bar) arrives after the complete matching revision.
  const afterSubset = incorporateMarketRecord(afterStale, record('2', subsetFeature), universe, end + 2600)
  expect(select(afterSubset).technical?.features[0]?.value.featureId).toBe(correctedFeature.featureId)
  expect(select(afterSubset).technical?.unavailableSymbols).toEqual([])

  const snapshot = Result.getOrThrow(constructStreamingSnapshot(cut(afterSubset), query))
  expect(snapshot.manifest.streaming.technical?.features[0]?.value.featureId).toBe(correctedFeature.featureId)
  expect(
    Result.getOrThrow(
      reproduceStreamingSnapshot(snapshot.manifest, Result.getOrThrow(persistIntradayRecordRows(snapshot))),
    ).manifest,
  ).toEqual(snapshot.manifest)

  // Pre-constructed state where a stale older revision has a higher sequence at the same observedAtMs.
  const existing = ready.technicalFeatures.get('AAPL') ?? []
  const matching = existing[0]
  if (matching === undefined) throw new Error('missing matching technical entry')
  const staleEntry = {
    ...matching,
    value: feature,
    sequence: ready.sequence + 10,
    availableAtMs: end + 2200,
    offset: '99',
  }
  const reordered: StreamingProjection = {
    ...ready,
    sequence: ready.sequence + 10,
    technicalFeatures: new Map(ready.technicalFeatures).set('AAPL', [staleEntry, matching]),
  }
  expect(select(reordered).technical?.features[0]?.value.featureId).toBe(correctedFeature.featureId)
  expect(select(reordered).technical?.unavailableSymbols).toEqual([])
})

test('newer-window revision bursts cannot evict the prior exact decision window', () => {
  const ready = incorporateMarketRecord(initial(), record('0', feature), universe, end + 2200)
  const nextWindowEnd = end + 60_000
  const lastInput = feature.material.inputs.at(-1)
  if (lastInput === undefined) throw new Error('missing final input')
  let state = ready
  for (let i = 1; i <= 65; i++) {
    const nextMaterial = {
      ...feature.material,
      windowEndMs: nextWindowEnd,
      inputs: [
        ...feature.material.inputs,
        {
          eventTimeNanos: String(BigInt(end) * 1_000_000n),
          ingestionTimeNanos: String(BigInt(nextWindowEnd + 1000) * 1_000_000n),
          sourceTopic: lastInput.sourceTopic,
          sourcePartition: 0,
          sourceOffset: String(1000 + i),
          contentHash: lastInput.contentHash,
        },
      ],
    }
    const nextFeature = Result.getOrThrow(
      decodeTechnicalMarketFeature({
        ...feature,
        computedAtMs: nextWindowEnd + 1000,
        material: nextMaterial,
        featureId: Result.getOrThrow(canonicalHashV1Result(nextMaterial)),
      }),
    )
    state = incorporateMarketRecord(
      state,
      {
        topic,
        partition: 0,
        offset: String(i),
        timestampMs: nextFeature.computedAtMs,
        value: JSON.stringify(nextFeature),
      },
      universe,
      nextWindowEnd + 1000 + i,
    )
  }
  expect(state.technicalRejections).toHaveLength(0)
  expect(state.technicalFeatures.get('AAPL')).toHaveLength(5)
  const selected = select(state)
  expect(selected.technical?.features[0]?.value.featureId).toBe(feature.featureId)
  expect(selected.technical?.unavailableSymbols).toEqual([])
  expect(summarizeStreamingSymbol(state, 'AAPL', end + 3000).technical?.matchedFeatures[0]?.featureId).toBe(
    feature.featureId,
  )
})

test('only pinned v2 and v3 technical definitions can validate a receipt for the equity topic', () => {
  const ready = incorporateMarketRecord(initial(), record('0', feature), universe, end + 2200)
  const v3Material = {
    ...feature.material,
    definitionId: 'dorvud.technical-indicators-1m.v3',
    definitionHash: '0'.repeat(64),
  }
  const badHashV3 = incorporateMarketRecord(
    ready,
    record('10', {
      ...feature,
      material: v3Material,
      featureId: Result.getOrThrow(canonicalHashV1Result(v3Material)),
    }),
    universe,
    end + 2250,
  )
  expect(badHashV3.technicalRejections).toHaveLength(1)
  expect(select(badHashV3).technical?.features).toHaveLength(0)

  const foreignMaterial = { ...feature.material, definitionId: 'dorvud.technical-indicators-1m.v1' }
  const afterForeign = incorporateMarketRecord(
    ready,
    record('1', {
      ...feature,
      material: foreignMaterial,
      featureId: Result.getOrThrow(canonicalHashV1Result(foreignMaterial)),
    }),
    universe,
    end + 2300,
  )
  expect(afterForeign.technicalRejections).toHaveLength(1)
  expect(select(afterForeign).technical?.features).toHaveLength(0)
  expect(select(afterForeign).featureReceipts).toEqual(select(ready).featureReceipts)

  const v3Feature = Result.getOrThrow(decodeTechnicalMarketFeature({ ...technicalFixtureV3, computedAtMs: end + 1000 }))
  const afterV3 = incorporateMarketRecord(ready, record('11', v3Feature), universe, end + 2350)
  expect(afterV3.technicalRejections).toHaveLength(0)
  expect(select(afterV3).technical?.features).toHaveLength(1)
  expect(select(afterV3).technical?.features[0]?.value.featureId).toBe(v3Feature.featureId)
  expect(select(afterV3).technical?.features[0]?.value.material.definitionId).toBe(
    TechnicalFeatureDefinition.Indicators1mV3,
  )

  for (const [offset, payload] of [
    ['2', '{'],
    ['3', JSON.stringify({ broken: true })],
    ['4', JSON.stringify({ material: { definitionId: '' } })],
    ['5', JSON.stringify({ ...feature, featureId: 'bad' })],
    ['6', JSON.stringify({ material: { definitionId: 'garbage' } })],
  ] as const) {
    const rejected = incorporateMarketRecord(
      ready,
      { topic, partition: 0, offset, timestampMs: feature.computedAtMs, value: payload },
      universe,
      end + 2400,
    )
    expect(rejected.technicalRejections).toHaveLength(1)
    expect(select(rejected).technical?.features).toHaveLength(0)
  }
})

test('scopes symbol-identified technicalRejections per symbol while keeping unidentifiable corruption fail-closed', () => {
  const multiUniverse = {
    ...universe,
    universeSymbolHash: sha256(['AAPL', 'MSFT'].join(',')),
    symbols: ['AAPL', 'MSFT'],
  }
  const makeSymbolInputs = (symbol: string, sourcePartition: number) =>
    feature.material.inputs.map((input, index) => {
      const eventAt = new Date(Number(BigInt(input.eventTimeNanos) / 1_000_000n)).toISOString()
      const ingestedAt = new Date(Number(BigInt(input.ingestionTimeNanos) / 1_000_000n)).toISOString()
      const syntheticBar: IntradayBar = {
        provider: 'alpaca',
        feed: 'iex',
        delayClass: 'real_time_exchange_only',
        marketSession: 'regular',
        universeId: multiUniverse.universeId,
        universeSymbolHash: multiUniverse.universeSymbolHash,
        symbol,
        channel: 'bars',
        final: true,
        schemaVersion: 1,
        eventAt,
        ingestedAt,
        sourceTopic: input.sourceTopic,
        sourcePartition,
        sourceOffset: input.sourceOffset,
        open: 100,
        high: 101,
        low: 99,
        close: 100,
        volume: 2,
        vwap: 99.5,
        tradeCount: '2',
      }
      return {
        bar: syntheticBar,
        input: {
          ...input,
          sourcePartition,
          contentHash: Result.getOrThrow(featureBarContentHash(syntheticBar)),
        },
        inWindow: index >= feature.material.inputs.length - 30,
      }
    })

  const aaplSeries = makeSymbolInputs('AAPL', 0)
  const msftSeries = makeSymbolInputs('MSFT', 1)
  const makeFeatureForSeries = (symbol: string, series: ReturnType<typeof makeSymbolInputs>) => {
    const material = {
      ...feature.material,
      universeSymbolHash: multiUniverse.universeSymbolHash,
      symbol,
      inputs: series.map((entry) => entry.input),
    }
    return Result.getOrThrow(
      decodeTechnicalMarketFeature({
        ...feature,
        material,
        featureId: Result.getOrThrow(canonicalHashV1Result(material)),
      }),
    )
  }
  const aaplTech = makeFeatureForSeries('AAPL', aaplSeries)
  const msftTech = makeFeatureForSeries('MSFT', msftSeries)
  const tslaTech = makeFeatureForSeries('TSLA', makeSymbolInputs('TSLA', 2))

  let base = emptyStreamingProjection('multi-symbol-tech', topic)
  for (const [symbol, sourcePartition, series] of [
    ['AAPL', 0, aaplSeries],
    ['MSFT', 1, msftSeries],
  ] as const) {
    for (const entry of series) {
      if (!entry.inWindow) continue
      base = incorporateRecordedMarketValue(base, entry.bar, multiUniverse, end + 2000)
    }
    for (const channel of ['quotes', 'trades'] as const) {
      base = incorporateMarketRecord(
        base,
        {
          topic: multiUniverse.topics[channel],
          partition: sourcePartition,
          offset: '0',
          value: JSON.stringify({
            provider: 'alpaca',
            feed: 'iex',
            delayClass: 'real_time_exchange_only',
            marketSession: 'regular',
            channel,
            symbol,
            eventTs: new Date(end + 2000).toISOString(),
            ingestTs: new Date(end + 2000).toISOString(),
            version: 2,
            payload: {
              t: new Date(end + 2000).toISOString(),
              ...(channel === 'quotes' ? { bp: 100, ap: 100.01, bs: 100, as: 100 } : { p: 100, s: 100 }),
            },
          }),
        },
        multiUniverse,
        end + 2000,
      )
    }
    const symRollingMaterial = {
      ...rollingMaterial,
      universeSymbolHash: multiUniverse.universeSymbolHash,
      symbol,
      inputs: series.slice(-30).map((entry) => entry.input),
    }
    const symRolling = Result.getOrThrow(
      decodeRollingMarketFeature({
        ...rolling,
        material: symRollingMaterial,
        featureId: Result.getOrThrow(canonicalHashV1Result(symRollingMaterial)),
      }),
    )
    base = incorporateMarketRecord(
      base,
      {
        topic: multiUniverse.topics.features,
        partition: sourcePartition,
        offset: '0',
        value: JSON.stringify(symRolling),
      },
      multiUniverse,
      end + 2000,
    )
  }

  const multiQuery: IntradaySnapshotQuery = {
    ...query,
    universeSymbolHash: multiUniverse.universeSymbolHash,
    universe: multiUniverse.symbols,
    symbols: multiUniverse.symbols,
  }

  let state = incorporateMarketRecord(base, record('0', aaplTech), multiUniverse, end + 2200)
  state = incorporateMarketRecord(state, record('1', msftTech), multiUniverse, end + 2210)

  // Delayed/future MSFT technical record, bad-hash MSFT record, immutable MSFT conflict, and foreign TSLA record
  // must only withhold MSFT and leave healthy AAPL intact.
  state = incorporateMarketRecord(
    state,
    {
      topic,
      partition: 0,
      offset: '2',
      timestampMs: end + 20_000,
      value: JSON.stringify({ ...msftTech, computedAtMs: end + 20_000 }),
    },
    multiUniverse,
    end + 2220,
  )
  state = incorporateMarketRecord(
    state,
    record('3', {
      ...msftTech,
      material: { ...msftTech.material, definitionHash: '0'.repeat(64) },
    }),
    multiUniverse,
    end + 2230,
  )
  state = incorporateMarketRecord(
    state,
    record('1', { ...msftTech, producerRevision: 'conflict' }),
    multiUniverse,
    end + 2240,
  )
  state = incorporateMarketRecord(state, record('4', tslaTech), multiUniverse, end + 2250)

  expect(state.technicalRejections.map((r) => r.symbol)).toEqual(['MSFT', 'MSFT', 'MSFT', 'TSLA'])
  const selected = Result.getOrThrow(selectStreamingInputs(state, multiQuery))
  expect(selected.technical?.features.map((f) => f.value.material.symbol)).toEqual(['AAPL'])
  expect(selected.technical?.unavailableSymbols).toEqual(['MSFT'])

  // Unidentifiable corrupt JSON has symbol=undefined and fails closed for all symbols.
  const corrupted = incorporateMarketRecord(
    state,
    { topic, partition: 0, offset: '5', timestampMs: feature.computedAtMs, value: '{' },
    multiUniverse,
    end + 2260,
  )
  expect(corrupted.technicalRejections.at(-1)?.symbol).toBeUndefined()
  expect(Result.getOrThrow(selectStreamingInputs(corrupted, multiQuery)).technical?.features).toHaveLength(0)

  // LiveStreamingProjection mutable path records identical per-symbol rejections.
  const live = createLiveStreamingProjection('live-parity-tech', topic)
  let pureParity = emptyStreamingProjection('live-parity-tech', topic)
  const parityRecords = [
    record('0', aaplTech),
    record('1', msftTech),
    record('2', { ...msftTech, computedAtMs: end + 20_000 }),
    record('3', { ...msftTech, material: { ...msftTech.material, definitionHash: '0'.repeat(64) } }),
    record('1', { ...msftTech, producerRevision: 'conflict' }),
    record('4', tslaTech),
    { topic, partition: 0, offset: '5', timestampMs: feature.computedAtMs, value: '{' },
  ]
  for (const [index, rec] of parityRecords.entries()) {
    pureParity = incorporateMarketRecord(pureParity, rec, multiUniverse, end + 2200 + index * 10)
    live.incorporate(rec, multiUniverse, end + 2200 + index * 10)
  }
  expect(live.snapshot().technicalRejections).toEqual(pureParity.technicalRejections)
})

const fullSessionBars: IntradayBar[] = feature.material.inputs.map((input) => ({
  provider: 'alpaca',
  feed: 'iex',
  delayClass: 'real_time_exchange_only',
  marketSession: 'regular',
  universeId: universe.universeId,
  universeSymbolHash: universe.universeSymbolHash,
  symbol: 'AAPL',
  channel: 'bars',
  final: true,
  schemaVersion: 1,
  eventAt: new Date(Number(BigInt(input.eventTimeNanos) / 1_000_000n)).toISOString(),
  ingestedAt: new Date(Number(BigInt(input.ingestionTimeNanos) / 1_000_000n)).toISOString(),
  sourceTopic: input.sourceTopic,
  sourcePartition: input.sourcePartition,
  sourceOffset: input.sourceOffset,
  open: 100,
  high: 101,
  low: 99,
  close: 100,
  volume: 2,
  vwap: 99.5,
  tradeCount: '2',
}))
const fullSessionQuery: IntradaySnapshotQuery = {
  ...query,
  rangeStartAt: new Date(feature.material.windowStartMs).toISOString(),
  candidateSymbols: ['AAPL'],
  candidateEvidencePolicy: IntradayCandidateEvidencePolicy.MarketQuotesV2,
  benchmarkEvidencePolicy: IntradayBenchmarkEvidencePolicy.CompletedBars,
  benchmarkSymbols: ['AAPL'],
}
const initialFullSession = () => {
  let state = emptyStreamingProjection('technical-test', topic)
  for (const bar of fullSessionBars) state = incorporateRecordedMarketValue(state, bar, universe, end + 2000)
  for (const channel of ['quotes', 'trades'] as const)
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
          symbol: 'AAPL',
          eventTs: new Date(end + 2000).toISOString(),
          ingestTs: new Date(end + 2000).toISOString(),
          version: 2,
          payload: {
            t: new Date(end + 2000).toISOString(),
            ...(channel === 'quotes' ? { bp: 100, ap: 100.01, bs: 100, as: 100 } : { p: 100, s: 100 }),
          },
        }),
      },
      universe,
      end + 2000,
    )
  return incorporateMarketRecord(
    state,
    { topic: universe.topics.features, partition: 0, offset: '0', value: JSON.stringify(rolling) },
    universe,
    end + 2000,
  )
}
const selectFullSession = (state: StreamingProjection) =>
  Result.getOrThrow(selectStreamingInputs(state, fullSessionQuery))

test('accepts v4 compact receipts alongside v3 on full-session cuts, rejects partial windows and bar-40 drift', () => {
  const v3Feature = Result.getOrThrow(decodeTechnicalMarketFeature({ ...technicalFixtureV3, computedAtMs: end + 1000 }))
  const v4Feature = Result.getOrThrow(decodeTechnicalMarketFeature({ ...technicalFixtureV4, computedAtMs: end + 1000 }))
  const base = initialFullSession()

  // Rolling deploy: v3 accepted first, then v4 for the same full session supersedes cleanly and reproduces in snapshots.
  const withV3 = incorporateMarketRecord(base, record('0', v3Feature), universe, end + 2100)
  expect(selectFullSession(withV3).technical?.features[0]?.value.material.definitionId).toBe(
    TechnicalFeatureDefinition.Indicators1mV3,
  )
  const withV4 = incorporateMarketRecord(withV3, record('1', v4Feature), universe, end + 2200)
  expect(withV4.technicalRejections).toHaveLength(0)
  expect(selectFullSession(withV4).technical?.features[0]?.value.featureId).toBe(v4Feature.featureId)
  expect(selectFullSession(withV4).technical?.features[0]?.value.material.definitionId).toBe(
    TechnicalFeatureDefinition.Indicators1mV4,
  )
  expect(summarizeStreamingSymbol(withV4, 'AAPL', observed).technical?.matchedFeatures[0]).toMatchObject({
    featureId: v4Feature.featureId,
    matchedRawBars: 61,
  })

  // Partial 30m query MUST fail closed on v4 (never attaches unverified partial window; v3 remains unaffected).
  expect(select(withV4).technical?.features).toHaveLength(0)
  expect(select(withV4).technical?.unavailableSymbols).toEqual(['AAPL'])
  expect(select(withV3).technical?.features[0]?.value.featureId).toBe(v3Feature.featureId)

  // Correcting non-latest bar 40 (price + revision, even after rolling feature catches up) or earlier bar 10
  // while keeping latest bar 60 unchanged MUST fail closed against stale v4.
  const bar40 = fullSessionBars[40]!
  const correctedBar40: IntradayBar = {
    ...bar40,
    close: 100.25,
    ingestedAt: new Date(Date.parse(fullSessionBars.at(-1)!.ingestedAt) + 1_000).toISOString(),
    sourceOffset: '61',
  }
  const correctedRolling40Inputs = rollingMaterial.inputs.map((input, idx) =>
    idx === 40 - 31
      ? {
          ...input,
          ingestionTimeNanos: String(BigInt(Date.parse(correctedBar40.ingestedAt)) * 1_000_000n),
          sourceOffset: correctedBar40.sourceOffset,
          contentHash: Result.getOrThrow(featureBarContentHash(correctedBar40)),
        }
      : input,
  )
  const correctedRolling40Material = { ...rollingMaterial, inputs: correctedRolling40Inputs }
  const correctedRolling40 = Result.getOrThrow(
    decodeRollingMarketFeature({
      ...rolling,
      material: correctedRolling40Material,
      featureId: Result.getOrThrow(canonicalHashV1Result(correctedRolling40Material)),
    }),
  )
  let afterBar40Correction = incorporateRecordedMarketValue(withV4, correctedBar40, universe, end + 2250)
  afterBar40Correction = incorporateMarketRecord(
    afterBar40Correction,
    { topic: universe.topics.features, partition: 0, offset: '1', value: JSON.stringify(correctedRolling40) },
    universe,
    end + 2260,
  )
  expect(selectFullSession(afterBar40Correction).technical?.features).toHaveLength(0)
  expect(selectFullSession(afterBar40Correction).technical?.unavailableSymbols).toEqual(['AAPL'])

  const bar10 = fullSessionBars[10]!
  const correctedBar10: IntradayBar = {
    ...bar10,
    close: 100.25,
    ingestedAt: new Date(Date.parse(fullSessionBars.at(-1)!.ingestedAt) + 1_000).toISOString(),
    sourceOffset: '62',
  }
  const afterBar10Correction = incorporateRecordedMarketValue(withV4, correctedBar10, universe, end + 2270)
  expect(selectFullSession(afterBar10Correction).technical?.features).toHaveLength(0)
  expect(selectFullSession(afterBar10Correction).technical?.unavailableSymbols).toEqual(['AAPL'])

  const snapshot = Result.getOrThrow(constructStreamingSnapshot(cut(withV4), fullSessionQuery))
  expect(snapshot.manifest.streaming.technical?.features[0]?.value.featureId).toBe(v4Feature.featureId)
  expect(
    Result.getOrThrow(
      reproduceStreamingSnapshot(snapshot.manifest, Result.getOrThrow(persistIntradayRecordRows(snapshot))),
    ).manifest,
  ).toEqual(snapshot.manifest)

  // Stale gapped v4 (inputCount=60) arriving after complete v4 (inputCount=61) MUST NOT displace the complete v4.
  const gap = { status: TechnicalReadiness.Gap, value: null }
  const gappedInputs = v3Feature.material.inputs.filter((_, idx) => idx !== 5)
  const gappedV4Material = {
    ...v4Feature.material,
    inputsDigest: Result.getOrThrow(technicalInputsDigest(gappedInputs)),
    inputCount: 60,
    inputRevisionSum: technicalInputRevisionSum(gappedInputs),
    suffixCount: 55,
    openAnchored: true,
    maxGap: 1,
    vwapCarried: true,
    barTraded: true,
    values: {
      ...v4Feature.material.values,
      realizedVolatility60ReturnsPpm: gap,
    },
  }
  const gappedV4 = Result.getOrThrow(
    decodeTechnicalMarketFeature({
      ...v4Feature,
      material: gappedV4Material,
      featureId: Result.getOrThrow(canonicalHashV1Result(gappedV4Material)),
    }),
  )
  const afterStaleSubset = incorporateMarketRecord(withV4, record('2', gappedV4), universe, end + 2300)
  expect(afterStaleSubset.technicalRejections).toHaveLength(0)
  expect(selectFullSession(afterStaleSubset).technical?.features[0]?.value.featureId).toBe(v4Feature.featureId)

  // Conversely, complete v4 (inputCount=61) arriving AFTER gapped v4 (inputCount=60) supersedes it via inputCount dominance.
  const live = createLiveStreamingProjection('live-v4-repair', topic)
  let pure = emptyStreamingProjection('live-v4-repair', topic)
  const r0 = record('0', gappedV4)
  const r1 = record('1', v4Feature)
  pure = incorporateMarketRecord(pure, r0, universe, end + 2100)
  pure = incorporateMarketRecord(pure, r1, universe, end + 2200)
  live.incorporate(r0, universe, end + 2100)
  live.incorporate(r1, universe, end + 2200)
  expect(live.snapshot().technicalFeatures.get('AAPL')?.[0]?.value.featureId).toBe(v4Feature.featureId)
  expect(pure.technicalFeatures.get('AAPL')?.[0]?.value.featureId).toBe(v4Feature.featureId)
})

test('v4 earlier-bar same-count repair strictly dominates stale receipts arriving at higher sequence', () => {
  const v3Feature = Result.getOrThrow(decodeTechnicalMarketFeature({ ...technicalFixtureV3, computedAtMs: end + 1000 }))
  const v4Stale = Result.getOrThrow(decodeTechnicalMarketFeature({ ...technicalFixtureV4, computedAtMs: end + 1000 }))

  const bar5 = fullSessionBars[5]!
  const repairedBar5ByIngestion: IntradayBar = {
    ...bar5,
    ingestedAt: new Date(Date.parse(bar5.ingestedAt) + 5_000).toISOString(),
    sourceOffset: '9005',
  }
  const repairedBar5ByOffset: IntradayBar = {
    ...bar5,
    sourceOffset: '9006',
  }

  const buildRepairedV4 = (repairedBar5: IntradayBar, vwapMicros: string) => {
    const repairedInputs = v3Feature.material.inputs.map((input, idx) =>
      idx === 5
        ? {
            ...input,
            ingestionTimeNanos: String(BigInt(Date.parse(repairedBar5.ingestedAt)) * 1_000_000n),
            sourceOffset: repairedBar5.sourceOffset,
            contentHash: Result.getOrThrow(featureBarContentHash(repairedBar5)),
          }
        : input,
    )
    const repairedMaterial = {
      ...v4Stale.material,
      inputsDigest: Result.getOrThrow(technicalInputsDigest(repairedInputs)),
      inputRevisionSum: technicalInputRevisionSum(repairedInputs),
      values: {
        ...v4Stale.material.values,
        vwapSessionPriceMicros: { status: TechnicalReadiness.Ready, value: vwapMicros },
      },
    }
    return Result.getOrThrow(
      decodeTechnicalMarketFeature({
        ...v4Stale,
        material: repairedMaterial,
        featureId: Result.getOrThrow(canonicalHashV1Result(repairedMaterial)),
      }),
    )
  }

  const cases = [
    { bar5: repairedBar5ByIngestion, repaired: buildRepairedV4(repairedBar5ByIngestion, '99600000') },
    { bar5: repairedBar5ByOffset, repaired: buildRepairedV4(repairedBar5ByOffset, '99700000') },
  ]

  for (const { bar5: nextBar5, repaired } of cases) {
    // 1. Repaired v4 + matching repaired raw bar 5 incorporated first, then stale v4 arrives at a higher sequence.
    const withRepairedBar = incorporateRecordedMarketValue(initialFullSession(), nextBar5, universe, end + 2050)
    const withRepaired = incorporateMarketRecord(withRepairedBar, record('0', repaired), universe, end + 2100)
    const afterLateStale = incorporateMarketRecord(withRepaired, record('1', v4Stale), universe, end + 2200)
    expect(afterLateStale.technicalRejections).toHaveLength(0)
    expect(selectFullSession(afterLateStale).technical?.features[0]?.value.featureId).toBe(repaired.featureId)

    // 2. Pre-constructed state where stale v4 sits at a strictly higher sequence alongside repaired v4.
    const retained = withRepaired.technicalFeatures.get('AAPL') ?? []
    const repairedEntry = retained[0]!
    const staleEntry = {
      ...repairedEntry,
      value: v4Stale,
      sequence: withRepaired.sequence + 10,
      availableAtMs: end + 2100,
      offset: '99',
    }
    const reordered: StreamingProjection = {
      ...withRepaired,
      sequence: withRepaired.sequence + 10,
      technicalFeatures: new Map(withRepaired.technicalFeatures).set('AAPL', [staleEntry, repairedEntry]),
    }
    expect(selectFullSession(reordered).technical?.features[0]?.value.featureId).toBe(repaired.featureId)

    // 3. Mutable LiveStreamingProjection preserves identical dominance against late stale v4 and stale v3.
    const live = createLiveStreamingProjection('live-v4-earlier-repair', topic)
    live.incorporate(record('0', repaired), universe, end + 2100)
    live.incorporate(record('1', v4Stale), universe, end + 2200)
    live.incorporate(record('2', v3Feature), universe, end + 2300)
    expect(
      live
        .snapshot()
        .technicalFeatures.get('AAPL')
        ?.map((entry) => entry.value.featureId),
    ).toEqual([repaired.featureId])
  }
})
