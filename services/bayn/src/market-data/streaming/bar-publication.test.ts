import { expect, test } from 'bun:test'
import { Result, Schema } from 'effect'
import { canonicalHashV1Result } from '../../hash'
import { streamingFixture, streamingFixtureFromRaw } from '../../testing/streaming-market-fixture'
import { makeIntradayMomentumTestSnapshot } from '../../strategy/intraday-momentum/test-support'
import { featureBarContentHash } from '../features/contract'
import { persistIntradayRecordRows } from '../intraday/verification'
import { intradayInstantNanos } from '../intraday/time'
import { incorporateMarketRecord, incorporateRecordedMarketValue } from './projection'
import { constructSimulatedSnapshot, constructStreamingSnapshot } from './snapshot'
import { simulationFixture } from '../../testing/simulated-streaming-fixture'
import { reproduceSimulatedSnapshot, reproduceStreamingSnapshot } from './replay'
import { StreamingSnapshotEvidenceSchema } from './evidence-schema'
import { compactStreamingProjection } from './query-cut'

for (const symbol of ['AAPL', 'SPY']) {
  test(`accepts normal corrected bars for ${symbol} independently of quote age`, () => {
    const { protocol, query } = streamingFixture()
    const raw = makeIntradayMomentumTestSnapshot(
      protocol,
      { ...query, archiveWatermarks: [] },
      { AAPL: 0.02, AMZN: 0.01 },
    )
    const first = raw.bars.find((bar) => bar.symbol === symbol)
    if (first === undefined) throw new Error('Missing test bar')
    const bars = raw.bars.map((bar) =>
      bar === first
        ? {
            ...bar,
            channel: 'updatedBars' as const,
            ingestedAt: new Date(Date.parse(bar.eventAt) + 90_000).toISOString(),
          }
        : bar,
    )
    const { snapshot, rows } = streamingFixtureFromRaw({ ...raw, bars }, query)
    expect(snapshot.manifest.candidateExclusions).toEqual([])
    expect(Result.getOrThrow(reproduceStreamingSnapshot(snapshot.manifest, rows)).manifest.snapshotId).toBe(
      snapshot.manifest.snapshotId,
    )
  })
}

test('identical late republications preserve timeliness and exact feature lineage after revision eviction', () => {
  const { cut, query, protocol, snapshot: initial } = streamingFixture()
  const first = initial.bars.find((bar) => bar.symbol === 'SPY')
  const feature = initial.manifest.streaming.features.find((receipt) => receipt.value.material.symbol === 'SPY')
  if (first === undefined || feature === undefined) throw new Error('Missing benchmark fixtures')
  const universe = {
    universeId: protocol.universeId,
    universeSymbolHash: protocol.universeSymbolHash,
    symbols: protocol.universe,
    topics: { ...protocol.sourceTopics, features: protocol.streamingInput.featureTopic },
  }
  let projection = cut.projection
  let last = first
  for (let index = 0; index < 6; index++) {
    last = {
      ...first,
      sourceOffset: String(10_000 + index),
      ingestedAt: new Date(Date.parse(first.eventAt) + (20 + index) * 60_000).toISOString(),
    }
    projection = incorporateRecordedMarketValue(projection, last, universe, Date.parse(query.observedAt) + index + 1)
  }
  const material = {
    ...feature.value.material,
    inputs: feature.value.material.inputs.map((input) =>
      input.eventTimeNanos === intradayInstantNanos(first.eventAt).toString()
        ? {
            ...input,
            sourceOffset: last.sourceOffset,
            ingestionTimeNanos: intradayInstantNanos(last.ingestedAt).toString(),
            contentHash: Result.getOrThrow(featureBarContentHash(last)),
          }
        : input,
    ),
  }
  const replacement = {
    ...feature.value,
    material,
    featureId: Result.getOrThrow(canonicalHashV1Result(material)),
    computedAtMs: Date.parse(query.observedAt) + 7,
  }
  projection = incorporateMarketRecord(
    projection,
    { topic: universe.topics.features, partition: 0, offset: '10000', value: JSON.stringify(replacement) },
    universe,
    replacement.computedAtMs,
  )
  const positions = [...projection.offsets]
    .map(([key, offset]) => ({
      topic: key.slice(0, key.lastIndexOf(':')),
      partition: Number(key.slice(key.lastIndexOf(':') + 1)),
      offset: String(BigInt(offset) + 1n),
    }))
    .sort((a, b) => a.topic.localeCompare(b.topic) || a.partition - b.partition)
  expect(
    Result.isFailure(
      constructStreamingSnapshot(
        { ...cut, projection: { ...projection, features: cut.projection.features }, positions },
        { ...query, observedAt: new Date(replacement.computedAtMs).toISOString() },
      ),
    ),
  ).toBe(true)
  const snapshot = Result.getOrThrow(
    constructStreamingSnapshot(
      { ...cut, projection, positions },
      {
        ...query,
        observedAt: new Date(replacement.computedAtMs).toISOString(),
      },
    ),
  )
  expect(snapshot.manifest.candidateExclusions).toEqual([])
  const compact = Result.getOrThrow(
    compactStreamingProjection(
      { ...cut, projection, positions },
      { ...query, observedAt: new Date(replacement.computedAtMs).toISOString() },
    ),
  )
  const transferred = Result.getOrThrow(
    constructStreamingSnapshot(
      { ...cut, projection: compact, positions },
      { ...query, observedAt: new Date(replacement.computedAtMs).toISOString() },
    ),
  )
  expect(transferred).toEqual(snapshot)
  expect(snapshot.bars.find((bar) => bar.symbol === 'SPY' && bar.eventAt === first.eventAt)?.sourceOffset).toBe(
    last.sourceOffset,
  )
  expect(
    snapshot.manifest.streaming.features.find((receipt) => receipt.value.material.symbol === 'SPY')?.value.featureId,
  ).toBe(replacement.featureId)
  expect(
    Result.getOrThrow(
      reproduceStreamingSnapshot(snapshot.manifest, Result.getOrThrow(persistIntradayRecordRows(snapshot))),
    ).manifest.snapshotId,
  ).toBe(snapshot.manifest.snapshotId)
  const publications = snapshot.manifest.streaming.barPublications
  if (publications === undefined || publications.length !== 1) throw new Error('Missing publication witness')
  const rows = Result.getOrThrow(persistIntradayRecordRows(snapshot))
  expect(
    Result.isFailure(
      reproduceStreamingSnapshot(
        {
          ...snapshot.manifest,
          streaming: {
            ...snapshot.manifest.streaming,
            barPublications: publications.map((publication) => ({
              ...publication,
              row: { ...publication.row, close: 999 },
            })),
          },
        },
        rows,
      ),
    ),
  ).toBe(true)
  expect(
    Result.isFailure(
      reproduceStreamingSnapshot(
        {
          ...snapshot.manifest,
          streaming: {
            ...snapshot.manifest.streaming,
            barPublications: publications.map((publication) => ({
              ...publication,
              receipt: { ...publication.receipt, availableAtMs: replacement.computedAtMs + 1 },
            })),
          },
        },
        rows,
      ),
    ),
  ).toBe(true)
  const simulation = simulationFixture()
  const simulated = Result.getOrThrow(
    constructSimulatedSnapshot(
      {
        ...simulation.cursor,
        lastArrival: null,
        projection: { ...projection, availabilityMode: 'simulated', epoch: simulation.cursor.projection.epoch },
      },
      simulation.source,
      { ...query, observedAt: new Date(replacement.computedAtMs).toISOString() },
    ),
  )
  expect(Result.getOrThrow(reproduceSimulatedSnapshot(simulated.manifest, rows)).manifest).toEqual(simulated.manifest)

  const changed = {
    ...last,
    volume: last.volume + 1,
    sourceOffset: '10006',
    ingestedAt: new Date(Date.parse(first.eventAt) + 26 * 60_000).toISOString(),
  }
  const changedAt = replacement.computedAtMs + 1
  const changedMaterial = {
    ...replacement.material,
    inputs: replacement.material.inputs.map((input) =>
      input.eventTimeNanos === intradayInstantNanos(changed.eventAt).toString()
        ? {
            ...input,
            sourceOffset: changed.sourceOffset,
            ingestionTimeNanos: intradayInstantNanos(changed.ingestedAt).toString(),
            contentHash: Result.getOrThrow(featureBarContentHash(changed)),
          }
        : input,
    ),
    values: {
      ...replacement.material.values,
      totalVolumeMicros: String(BigInt(replacement.material.values.totalVolumeMicros) + 1_000_000n),
    },
  }
  const changedProjection = incorporateMarketRecord(
    incorporateRecordedMarketValue(projection, changed, universe, changedAt),
    {
      topic: universe.topics.features,
      partition: 0,
      offset: '10001',
      value: JSON.stringify({
        ...replacement,
        material: changedMaterial,
        featureId: Result.getOrThrow(canonicalHashV1Result(changedMaterial)),
        computedAtMs: changedAt,
      }),
    },
    universe,
    changedAt,
  )
  const rejected = constructStreamingSnapshot(
    {
      ...cut,
      projection: changedProjection,
      positions: positions.map((position) =>
        position.topic === universe.topics.bars || position.topic === universe.topics.features
          ? { ...position, offset: '20000' }
          : position,
      ),
    },
    { ...query, observedAt: new Date(changedAt).toISOString() },
  )
  expect(Result.isSuccess(rejected)).toBe(true)
  expect(
    Result.getOrThrow(rejected).bars.find((bar) => bar.symbol === 'SPY' && bar.eventAt === first.eventAt)?.volume,
  ).toBe(changed.volume)
})

test('Dorvud REST updatedBars correction preserves earlier cuts, accepts timely correction, and bounds late completion', () => {
  const { protocol, query } = streamingFixture()
  const raw = makeIntradayMomentumTestSnapshot(
    protocol,
    { ...query, archiveWatermarks: [] },
    { AAPL: 0.02, AMZN: 0.01 },
  )
  const target = raw.bars.findLast((bar) => bar.symbol === 'AAPL')
  if (target === undefined) throw new Error('Missing AAPL completion bar')
  const eventMs = Date.parse(target.eventAt)
  const targetAt = intradayInstantNanos(target.eventAt)
  const originalValues = {
    open: 86.89,
    high: 87.08,
    low: 86.34,
    close: 87.02,
    volume: 23796,
    vwap: 86.670217,
    tradeCount: '308',
  }
  const correctedValues = {
    open: 86.89,
    high: 87.08,
    low: 86.34,
    close: 86.98,
    volume: 24172,
    vwap: 86.674842,
    tradeCount: '313',
  }
  const originalBar = { ...target, ...originalValues }
  const baseBars = raw.bars.map((bar) => (bar === target ? originalBar : bar))
  const { cut, snapshot: beforeSnapshot } = streamingFixtureFromRaw({ ...raw, bars: baseBars }, query)
  const beforeRows = Result.getOrThrow(persistIntradayRecordRows(beforeSnapshot))
  const universe = {
    universeId: protocol.universeId,
    universeSymbolHash: protocol.universeSymbolHash,
    symbols: protocol.universe,
    topics: { ...protocol.sourceTopics, features: protocol.streamingInput.featureTopic },
  }
  const barRecord = (
    offset: string,
    channel: 'bars' | 'updatedBars',
    source: 'ws' | 'rest',
    ingestAtMs: number,
    values: typeof originalValues,
  ) => ({
    topic: universe.topics.bars,
    partition: 0,
    offset,
    value: JSON.stringify({
      provider: 'alpaca',
      feed: 'iex',
      delayClass: 'real_time_exchange_only',
      marketSession: 'regular',
      channel,
      source,
      seq: Number(offset),
      symbol: 'AAPL',
      eventTs: target.eventAt,
      ingestTs: new Date(ingestAtMs).toISOString(),
      version: 2,
      isFinal: true,
      payload: {
        T: channel === 'updatedBars' ? 'u' : 'b',
        S: 'AAPL',
        o: values.open,
        h: values.high,
        l: values.low,
        c: values.close,
        v: values.volume,
        vw: values.vwap,
        n: Number(values.tradeCount),
        t: target.eventAt,
      },
    }),
  })
  const featureFor = (
    previousFeature: (typeof beforeSnapshot.manifest.streaming.features)[number]['value'],
    updatedBar: typeof originalBar,
    computedAtMs: number,
    offset: string,
  ) => {
    const material = {
      ...previousFeature.material,
      inputs: previousFeature.material.inputs.map((input) =>
        input.eventTimeNanos === intradayInstantNanos(updatedBar.eventAt).toString()
          ? {
              ...input,
              sourceOffset: updatedBar.sourceOffset,
              ingestionTimeNanos: intradayInstantNanos(updatedBar.ingestedAt).toString(),
              contentHash: Result.getOrThrow(featureBarContentHash(updatedBar)),
            }
          : input,
      ),
      values: {
        ...previousFeature.material.values,
        lastClosePriceMicros: String(Math.round(updatedBar.close * 1_000_000)),
        totalVolumeMicros: String(
          BigInt(previousFeature.material.values.totalVolumeMicros) +
            BigInt(Math.round((updatedBar.volume - originalValues.volume) * 1_000_000)),
        ),
      },
    }
    return {
      topic: universe.topics.features,
      partition: 0,
      offset,
      value: JSON.stringify({
        ...previousFeature,
        material,
        featureId: Result.getOrThrow(canonicalHashV1Result(material)),
        computedAtMs,
      }),
    }
  }
  const priorFeature = beforeSnapshot.manifest.streaming.features.find(
    (entry) => entry.value.material.symbol === 'AAPL',
  )?.value
  if (priorFeature === undefined) throw new Error('Missing AAPL feature')
  const freshTicks = (observedAtMs: number, offsetStart: number) => [
    ...universe.symbols.map((symbol, index) => ({
      topic: universe.topics.quotes,
      partition: 0,
      offset: String(offsetStart + index),
      value: JSON.stringify({
        provider: 'alpaca',
        feed: 'iex',
        delayClass: 'real_time_exchange_only',
        marketSession: 'regular',
        channel: 'quotes',
        source: 'ws',
        seq: offsetStart + index,
        symbol,
        eventTs: new Date(observedAtMs - 1_000).toISOString(),
        ingestTs: new Date(observedAtMs - 1_000).toISOString(),
        version: 2,
        isFinal: true,
        payload: {
          T: 'q',
          S: symbol,
          bp: 99.99,
          bs: 100,
          ap: 100.01,
          as: 100,
          t: new Date(observedAtMs - 1_000).toISOString(),
        },
      }),
    })),
    ...universe.symbols.map((symbol, index) => ({
      topic: universe.topics.trades,
      partition: 0,
      offset: String(offsetStart + index),
      value: JSON.stringify({
        provider: 'alpaca',
        feed: 'iex',
        delayClass: 'real_time_exchange_only',
        marketSession: 'regular',
        channel: 'trades',
        source: 'ws',
        seq: offsetStart + index,
        symbol,
        eventTs: new Date(observedAtMs - 1_000).toISOString(),
        ingestTs: new Date(observedAtMs - 1_000).toISOString(),
        version: 2,
        isFinal: true,
        payload: { T: 't', S: symbol, p: 100, s: 10, t: new Date(observedAtMs - 1_000).toISOString() },
      }),
    })),
  ]
  const positionsFor = (projection: typeof cut.projection) =>
    [...projection.offsets]
      .map(([key, offset]) => ({
        topic: key.slice(0, key.lastIndexOf(':')),
        partition: Number(key.slice(key.lastIndexOf(':') + 1)),
        offset: String(BigInt(offset) + 1n),
      }))
      .sort((a, b) => a.topic.localeCompare(b.topic) || a.partition - b.partition)
  const cutForPositions = (projection: typeof cut.projection, positions: ReturnType<typeof positionsFor>) => ({
    ...cut,
    projection,
    positions,
    bootstrap: {
      ...cut.bootstrap,
      partitions: cut.bootstrap.partitions.map((partition) => ({
        ...partition,
        endOffset:
          positions.find((pos) => pos.topic === partition.topic && pos.partition === partition.partition)?.offset ??
          partition.endOffset,
      })),
    },
  })

  // Timely REST updatedBars correction (95s <= 105s window for updatedBars).
  const correctionIngestMs = eventMs + 95_000
  const correctionAvailableMs = Math.max(Date.parse(query.observedAt) + 1_000, correctionIngestMs)
  const correctionOffset = '50000'
  const correctedBar = {
    ...originalBar,
    ...correctedValues,
    channel: 'updatedBars' as const,
    sourceOffset: correctionOffset,
    ingestedAt: new Date(correctionIngestMs).toISOString(),
  }
  let afterProjection = incorporateMarketRecord(
    cut.projection,
    barRecord(correctionOffset, 'updatedBars', 'rest', correctionIngestMs, correctedValues),
    universe,
    correctionAvailableMs,
  )
  const afterFeature = featureFor(priorFeature, correctedBar, correctionAvailableMs, '50000')
  afterProjection = incorporateMarketRecord(afterProjection, afterFeature, universe, correctionAvailableMs)
  for (const tick of freshTicks(correctionAvailableMs, 50_000)) {
    afterProjection = incorporateMarketRecord(afterProjection, tick, universe, correctionAvailableMs)
  }
  const afterPositions = positionsFor(afterProjection)
  const afterQuery = { ...query, observedAt: new Date(correctionAvailableMs).toISOString() }
  const afterCut = cutForPositions(afterProjection, afterPositions)
  const afterSnapshot = Result.getOrThrow(constructStreamingSnapshot(afterCut, afterQuery))
  expect(afterSnapshot.manifest.candidateExclusions).toEqual([])
  expect(
    afterSnapshot.bars.find((bar) => bar.symbol === 'AAPL' && intradayInstantNanos(bar.eventAt) === targetAt),
  ).toMatchObject({
    channel: 'updatedBars',
    close: correctedValues.close,
    volume: correctedValues.volume,
    tradeCount: correctedValues.tradeCount,
    sourceOffset: correctionOffset,
  })
  const spyBefore = beforeSnapshot.bars.find(
    (bar) => bar.symbol === 'SPY' && intradayInstantNanos(bar.eventAt) === targetAt,
  )
  expect(spyBefore).toBeDefined()
  const spyAfter = afterSnapshot.bars.find(
    (bar) => bar.symbol === 'SPY' && intradayInstantNanos(bar.eventAt) === targetAt,
  )
  expect(spyAfter?.sourceOffset).toBe(spyBefore?.sourceOffset)

  // Earlier point-in-time cut remains intact and reproduces identically.
  expect(Result.getOrThrow(reproduceStreamingSnapshot(beforeSnapshot.manifest, beforeRows)).manifest.snapshotId).toBe(
    beforeSnapshot.manifest.snapshotId,
  )
  // Later cut compacts and reproduces identically.
  const compacted = Result.getOrThrow(compactStreamingProjection(afterCut, afterQuery))
  expect(Result.getOrThrow(constructStreamingSnapshot({ ...afterCut, projection: compacted }, afterQuery))).toEqual(
    afterSnapshot,
  )
  expect(
    Result.getOrThrow(
      reproduceStreamingSnapshot(afterSnapshot.manifest, Result.getOrThrow(persistIntradayRecordRows(afterSnapshot))),
    ).manifest.snapshotId,
  ).toBe(afterSnapshot.manifest.snapshotId)

  // Post-restart identical REST republication (channel='bars') preserves the updatedBars firstPublication witness.
  const restartIngestMs = eventMs + 240_000
  const restartOffset = '50001'
  const restartedBar = {
    ...correctedBar,
    channel: 'bars' as const,
    sourceOffset: restartOffset,
    ingestedAt: new Date(restartIngestMs).toISOString(),
  }
  let restartProjection = incorporateMarketRecord(
    afterProjection,
    barRecord(restartOffset, 'bars', 'rest', restartIngestMs, correctedValues),
    universe,
    restartIngestMs,
  )
  restartProjection = incorporateMarketRecord(
    restartProjection,
    featureFor(priorFeature, restartedBar, restartIngestMs, '50001'),
    universe,
    restartIngestMs,
  )
  for (const tick of freshTicks(restartIngestMs, 50_100)) {
    restartProjection = incorporateMarketRecord(restartProjection, tick, universe, restartIngestMs)
  }
  const restartPositions = positionsFor(restartProjection)
  const restartCut = cutForPositions(restartProjection, restartPositions)
  const restartSnapshot = Result.getOrThrow(
    constructStreamingSnapshot(restartCut, { ...query, observedAt: new Date(restartIngestMs).toISOString() }),
  )
  expect(restartSnapshot.manifest.candidateExclusions).toEqual([])
  expect(restartSnapshot.manifest.streaming.barPublications?.[0]?.row.channel).toBe('updatedBars')
  expect(
    Result.getOrThrow(
      reproduceStreamingSnapshot(
        restartSnapshot.manifest,
        Result.getOrThrow(persistIntradayRecordRows(restartSnapshot)),
      ),
    ).manifest.snapshotId,
  ).toBe(restartSnapshot.manifest.snapshotId)

  // Late REST updatedBars correction (120s > 105s) is excluded as completion minute,
  // and accepted as historical evidence on the subsequent minute cut.
  const lateIngestMs = eventMs + 120_000
  const lateObservedMs = lateIngestMs + 5_000
  const lateRaw = {
    ...raw,
    bars: raw.bars.map((bar) =>
      bar === target
        ? {
            ...target,
            ...correctedValues,
            channel: 'updatedBars' as const,
            ingestedAt: new Date(lateIngestMs).toISOString(),
          }
        : bar,
    ),
    quotes: raw.quotes.map((quote) => ({
      ...quote,
      eventAt: new Date(lateObservedMs - 1_000).toISOString(),
      ingestedAt: new Date(lateObservedMs - 1_000).toISOString(),
    })),
    trades: raw.trades.map((trade) => ({
      ...trade,
      eventAt: new Date(lateObservedMs - 1_000).toISOString(),
      ingestedAt: new Date(lateObservedMs - 1_000).toISOString(),
    })),
  }
  const lateQuery = { ...query, observedAt: new Date(lateObservedMs).toISOString() }
  const lateCompletion = streamingFixtureFromRaw(lateRaw, lateQuery).snapshot
  expect(lateCompletion.manifest.candidateExclusions?.map((entry) => entry.symbol)).toEqual(['AAPL'])

  const nextMinuteEndMs = Date.parse(query.rangeEndAt) + 60_000
  const nextMinuteStartMs = Date.parse(query.rangeStartAt) + 60_000
  const nextMinuteBars = [
    ...lateRaw.bars.filter((bar) => Date.parse(bar.eventAt) >= nextMinuteStartMs),
    ...universe.symbols.map((symbol, index) => {
      const base = lateRaw.bars.findLast((bar) => bar.symbol === symbol) ?? target
      return {
        ...base,
        symbol,
        channel: 'bars' as const,
        eventAt: new Date(nextMinuteEndMs - 60_000).toISOString(),
        ingestedAt: new Date(nextMinuteEndMs + 1_000).toISOString(),
        sourceOffset: String(60_000 + index),
      }
    }),
  ]
  const nextMinuteQuotes = raw.quotes.map((quote) => ({
    ...quote,
    eventAt: new Date(nextMinuteEndMs + 4_000).toISOString(),
    ingestedAt: new Date(nextMinuteEndMs + 4_000).toISOString(),
    sourceOffset: String(70_000 + Number(quote.sourceOffset)),
  }))
  const nextMinuteTrades = raw.trades.map((trade) => ({
    ...trade,
    eventAt: new Date(nextMinuteEndMs + 4_000).toISOString(),
    ingestedAt: new Date(nextMinuteEndMs + 4_000).toISOString(),
    sourceOffset: String(80_000 + Number(trade.sourceOffset)),
  }))
  const historicalAccepted = streamingFixtureFromRaw(
    { bars: nextMinuteBars, quotes: nextMinuteQuotes, trades: nextMinuteTrades },
    {
      ...query,
      rangeStartAt: new Date(nextMinuteStartMs).toISOString(),
      rangeEndAt: new Date(nextMinuteEndMs).toISOString(),
      observedAt: new Date(nextMinuteEndMs + 5_000).toISOString(),
    },
  ).snapshot
  expect(historicalAccepted.manifest.candidateExclusions).toEqual([])
  expect(
    historicalAccepted.bars.find((bar) => bar.symbol === 'AAPL' && intradayInstantNanos(bar.eventAt) === targetAt),
  ).toMatchObject({
    channel: 'updatedBars',
    close: correctedValues.close,
    volume: correctedValues.volume,
  })
})

test('retired bar timing policies cannot reconstruct a current observation', () => {
  const { cut, query } = streamingFixture()
  const snapshot = Result.getOrThrow(constructStreamingSnapshot(cut, query))
  expect(
    Result.isFailure(
      Schema.decodeUnknownResult(StreamingSnapshotEvidenceSchema)({
        ...snapshot.manifest.streaming,
        barPublicationPolicy: 'legacy-quote-age',
      }),
    ),
  ).toBe(true)
})

for (const scenario of [
  'late-original',
  'late-correction',
  'future-publication',
  'premature',
  'non-final',
  'stale-quote',
] as const) {
  test(`bar publication policy still rejects ${scenario}`, () => {
    const { protocol, query } = streamingFixture()
    const raw = makeIntradayMomentumTestSnapshot(protocol, { ...query, archiveWatermarks: [] }, {})
    const first = raw.bars.findLast((bar) => bar.symbol === 'SPY')
    if (first === undefined) throw new Error('Missing benchmark')
    const delay = scenario === 'late-correction' ? 105_001 : scenario === 'premature' ? 50_000 : 75_001
    const bars = raw.bars.map((bar) =>
      bar !== first || scenario === 'stale-quote'
        ? bar
        : {
            ...bar,
            channel: scenario === 'late-correction' ? ('updatedBars' as const) : ('bars' as const),
            final: scenario !== 'non-final',
            ingestedAt: new Date(
              scenario === 'future-publication'
                ? Date.parse(query.observedAt) + 10_000
                : Date.parse(bar.eventAt) + delay,
            ).toISOString(),
          },
    )
    const quotes =
      scenario !== 'stale-quote'
        ? raw.quotes
        : raw.quotes.map((quote) =>
            quote.symbol !== 'SPY'
              ? quote
              : {
                  ...quote,
                  eventAt: new Date(Date.parse(query.observedAt) - protocol.maximumQuoteAgeMs - 1).toISOString(),
                },
          )
    expect(() => streamingFixtureFromRaw({ ...raw, bars, quotes }, query)).toThrow()
  })
}
