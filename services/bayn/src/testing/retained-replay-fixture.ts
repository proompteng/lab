import { Result } from 'effect'
import { gzipSync } from 'node:zlib'
import { sha256 } from '../hash'
import { simulationFixture, nativeSimulationFixture } from './simulated-streaming-fixture'
import { historicalRawArrivals } from './historical-streaming-fixture'
import { nativeJevFixture } from '../jev/native.test-support'
import {
  arrivalPosition,
  compareArrivalPositions,
  type HistoricalMarketArrival,
  type SuppliedMarketArrival,
} from '../market-data/streaming/historical'
import {
  backtestSourcePartitions,
  validateBacktestSourceReceipt,
  type BacktestSourceManifest,
} from '../intraday-replay/source'

export const retainedReplayCaptureFixture = (manifest: BacktestSourceManifest) => {
  const text = JSON.stringify({
    schemaVersion: 'bayn.replay-source-capture.v2',
    capturedAt: new Date(manifest.coverageEndMs + 1).toISOString(),
    origin: 'Independently frozen deterministic capture fixture',
    coverageStartMs: manifest.coverageStartMs,
    coverageEndMs: manifest.coverageEndMs,
    marketSources: manifest.marketSources,
    positions: manifest.positions,
  })
  return validateBacktestSourceReceipt(text, sha256(text)).pipe(Result.getOrThrow)
}

export const retainReplayArrivals = <T extends HistoricalMarketArrival>(
  arrivals: readonly T[],
  marketSources: BacktestSourceManifest['marketSources'],
  deliveryModel: BacktestSourceManifest['deliveryModel'],
) => {
  const events = arrivals.toSorted((a, b) => compareArrivalPositions(arrivalPosition(a), arrivalPosition(b)))
  const body = events.map((event) => JSON.stringify(event)).join('\n') + '\n'
  const gzipped = gzipSync(body)
  const positions = new Map<
    string,
    { topic: string; partition: number; startOffset: string; endOffsetExclusive: string }
  >()
  for (const { record } of events) {
    const key = `${record.topic}:${record.partition}`
    const previous = positions.get(key)
    positions.set(key, {
      topic: record.topic,
      partition: record.partition,
      startOffset: previous?.startOffset ?? record.offset,
      endOffsetExclusive: String(BigInt(record.offset) + 1n),
    })
  }
  const manifest: BacktestSourceManifest = {
    schemaVersion: 'bayn.backtest-source.v2',
    encoding: 'ndjson-gzip',
    transport: 'captured-kafka',
    dataSha256: sha256(gzipped),
    recordCount: events.length,
    firstAvailableAtMs: events[0]?.availableAtMs ?? 0,
    lastAvailableAtMs: events.at(-1)?.availableAtMs ?? 0,
    coverageStartMs: events[0]?.availableAtMs ?? 0,
    coverageEndMs: events.at(-1)?.availableAtMs ?? 0,
    origin: 'deterministic unit fixture',
    positions: [...positions.values()].sort((a, b) =>
      a.topic < b.topic ? -1 : a.topic > b.topic ? 1 : a.partition - b.partition,
    ),
    marketSources,
    deliveryModel,
  }
  const complete = {
    ...manifest,
    positions: backtestSourcePartitions(manifest).map(
      ({ topic, partition }) =>
        positions.get(`${topic}:${partition}`) ?? { topic, partition, startOffset: '0', endOffsetExclusive: '0' },
    ),
  }
  return { body, gzipped, manifest: complete, capture: retainedReplayCaptureFixture(complete), events }
}

const retainedReplayFromSimulation = <
  A extends ReturnType<typeof simulationFixture> | ReturnType<typeof nativeSimulationFixture>,
>(
  input: A,
  arrivals: readonly SuppliedMarketArrival[] = input.input.arrivals.events,
) => ({
  ...retainReplayArrivals(
    arrivals.map((event) =>
      event.record.topic === input.cursor.marketSources[0].topics.features
        ? { ...event, record: { ...event.record, partition: 0 } }
        : event,
    ),
    input.cursor.marketSources,
    input.source.deliveryModel,
  ),
  input,
})

export const retainedReplayFixture = () => retainedReplayFromSimulation(simulationFixture())

export const nativeReplayFixture = () => retainedReplayFromSimulation(nativeSimulationFixture())

/** Current native research uses its own versioned source; legacy transport fixtures remain unchanged. */
export const currentJevReplayFixture = () => {
  const fixture = nativeJevFixture()
  const observedAt = Date.parse(fixture.query.observedAt)
  const market = fixture.protocol.marketProfiles.find((profile) => profile.feed === 'iex')
  if (market === undefined) throw new Error('Missing native equity source')
  const features = [...fixture.cut.projection.features.values()].flat().map((feature) => ({
    availableAtMs: feature.availableAtMs,
    record: { topic: feature.topic, partition: 0, offset: feature.offset, value: JSON.stringify(feature.value) },
  }))
  return {
    ...retainReplayArrivals(
      [...historicalRawArrivals(fixture.snapshot, observedAt), ...features],
      [
        {
          universeId: market.universeId,
          universeSymbolHash: market.universeSymbolHash,
          symbols: market.universe,
          topics: { ...market.sourceTopics, features: market.streamingInput.featureTopic },
        },
      ],
      {
        schemaVersion: 'bayn.supplied-arrival-times.v1',
        description: 'All fixture records retained at their observed availability',
        tieBreak: 'availability-topic-partition-offset',
      },
    ),
    calendar: [
      { session_open: '0930', session_close: '1600', date: fixture.query.sessionDate, open: '09:30', close: '16:00' },
    ],
  }
}

/** Synthetic executable quotes exercise a funded entry and target exit within one signal window. */
export const momentumTradeReplayFixture = () => {
  const input = nativeSimulationFixture(undefined, undefined, undefined, true)
  const startMs = Date.parse(input.query.observedAt)
  const offsets = new Map<string, bigint>()
  for (const { record } of input.input.arrivals.events) {
    const key = `${record.topic}:${record.partition}`
    const offset = BigInt(record.offset)
    if (offset >= (offsets.get(key) ?? -1n)) offsets.set(key, offset)
  }
  const quotes = Array.from({ length: 200 }, (_, index) => {
    const availableAtMs = startMs + (index + 1) * 200
    const at = new Date(availableAtMs).toISOString()
    return historicalRawArrivals(
      {
        bars: [],
        trades: [],
        quotes: input.snapshot.quotes.map((quote) => {
          const key = `${quote.sourceTopic}:${quote.sourcePartition}`
          const offset = (offsets.get(key) ?? -1n) + 1n
          offsets.set(key, offset)
          return {
            ...quote,
            sourceOffset: String(offset),
            eventAt: at,
            ingestedAt: at,
            bidPrice: quote.bidPrice * (quote.symbol === 'AAPL' && index >= 49 ? 1.04 : 1),
            askPrice: quote.askPrice * (quote.symbol === 'AAPL' && index >= 49 ? 1.04 : 1),
            bidSize: 100,
            askSize: 100,
          }
        }),
      },
      availableAtMs,
    )
  }).flat()
  return retainedReplayFromSimulation(input, [...input.input.arrivals.events, ...quotes])
}
