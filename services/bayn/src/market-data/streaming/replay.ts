import { Result, Schema } from 'effect'

import { canonicalCollectionHashesV1Result, canonicalHashV1Result } from '../../hash'
import { strictParseOptions } from '../../schemas'
import { IntradaySnapshotFailure, IntradaySnapshotPurpose, type IntradaySnapshotQuery } from '../intraday/model'
import { decodeIntradayBarRows, decodeIntradayQuoteRows, decodeIntradayTradeRows } from '../intraday/rows'
import {
  normalizeBar,
  normalizeQuote,
  normalizeTrade,
  type PersistedIntradaySnapshotRows,
} from '../intraday/verification'
import { canonicalPositions } from './bootstrap'
import {
  SimulatedSnapshotEvidenceSchema,
  SimulatedSnapshotSourceSchema,
  StreamingSnapshotEvidenceSchema,
} from './evidence-schema'
import {
  emptyStreamingProjection,
  incorporateMarketRecord,
  incorporateSimulatedMarketRecord,
  incorporateRecordedMarketValue,
  topicPartitionKey,
} from './projection'
import {
  constructSimulatedSnapshot,
  constructStreamingSnapshot,
  type SimulatedMarketSnapshot,
  type SimulatedSnapshotManifest,
  type StreamingSnapshotEvidence,
  type StreamingMarketSnapshot,
  type StreamingSnapshotManifest,
} from './snapshot'
import type { StreamingUniverse } from './raw-events'
import { verifyRecordedTaSignalReceipt } from './ta-signals-projection'
import { isContinuousMarket, regularEquitySessions } from '../../market-hours'
import { restoreWebullBars, restoreWebullMqtt, type SymbolWebullMqttState } from './webull-projection'
import { StrategySnapshotManifestSchema } from './manifest-schema'
import type { StrategyMarketSnapshot } from './snapshot'

const fail = (message: string, cause?: unknown) =>
  new IntradaySnapshotFailure({ reason: 'hash', message, ...(cause === undefined ? {} : { cause }) })
const coordinate = (topic: string, partition: number, offset: string) =>
  `${topicPartitionKey(topic, partition)}:${offset}`
const decodeManifest = Schema.decodeUnknownResult(StrategySnapshotManifestSchema, strictParseOptions)
const decodeStreamingEvidence = Schema.decodeUnknownResult(StreamingSnapshotEvidenceSchema, strictParseOptions)
const decodeSimulatedEvidence = Schema.decodeUnknownResult(SimulatedSnapshotEvidenceSchema, strictParseOptions)

const matchesReproducedManifest = (
  manifest: StreamingSnapshotManifest | SimulatedSnapshotManifest,
  reproduced: StreamingSnapshotManifest | SimulatedSnapshotManifest,
) =>
  Result.gen(function* () {
    const { contentHash, snapshotId, ...material } = manifest
    // Construction already commits every reproduced field. Bind all supplied material once,
    // including the complete input cut, rather than hashing both large manifests and subtrees again.
    const supplied = yield* canonicalHashV1Result(material).pipe(
      Result.mapError((cause) => fail('Snapshot manifest is not canonical', cause)),
    )
    return (
      supplied === reproduced.contentHash &&
      contentHash === reproduced.contentHash &&
      snapshotId === reproduced.snapshotId
    )
  })

export const reproduceStrategySnapshot = (
  input: unknown,
  rows: PersistedIntradaySnapshotRows,
): Result.Result<StrategyMarketSnapshot, IntradaySnapshotFailure> =>
  Result.gen(function* () {
    const manifest = yield* decodeManifest(input).pipe(
      Result.mapError((cause) => fail('Recorded market snapshot manifest is invalid', cause)),
    )
    return yield* manifest.schemaVersion === 'bayn.streaming-market-snapshot.v1'
      ? replayStreaming(manifest, rows, manifest.streaming)
      : replaySimulated(manifest, rows, manifest.streaming)
  })

/** Reproduces a saved cut; this does not grant a replay document live source authority. */
export const reproduceStreamingSnapshot = (
  manifest: StreamingSnapshotManifest,
  rows: PersistedIntradaySnapshotRows,
): Result.Result<StreamingMarketSnapshot, IntradaySnapshotFailure> =>
  decodeStreamingEvidence(manifest.streaming).pipe(
    Result.mapError((cause) => fail('Invalid recorded streaming evidence', cause)),
    Result.flatMap((evidence) => replayStreaming(manifest, rows, evidence)),
  )

const replayStreaming = (
  manifest: StreamingSnapshotManifest,
  rows: PersistedIntradaySnapshotRows,
  evidence: typeof StreamingSnapshotEvidenceSchema.Type,
): Result.Result<StreamingMarketSnapshot, IntradaySnapshotFailure> =>
  Result.gen(function* () {
    const featureTopics = [...new Set(evidence.features.map((feature) => feature.topic))]
    const rawTopics = new Set(Object.values(manifest.sourceTopics))
    const bootstrapFeatureTopics = [
      ...new Set(evidence.bootstrap.partitions.map((partition) => partition.topic)),
    ].filter(
      (topic) =>
        !rawTopics.has(topic) &&
        topic !== evidence.technical?.topic &&
        topic !== evidence.webull?.topic &&
        topic !== evidence.taSignals?.topic,
    )
    const featureTopic = bootstrapFeatureTopics[0]
    const taBootstrapPartitions =
      evidence.taSignals === undefined
        ? undefined
        : new Map(
            evidence.bootstrap.partitions
              .filter((partition) => partition.topic === evidence.taSignals?.topic)
              .map((partition) => [partition.partition, partition]),
          )
    if (
      (evidence.technical !== undefined &&
        (rawTopics.has(evidence.technical.topic) ||
          !evidence.bootstrap.partitions.some((partition) => partition.topic === evidence.technical?.topic))) ||
      (evidence.webull !== undefined &&
        (rawTopics.has(evidence.webull.topic) ||
          evidence.webull.topic === evidence.technical?.topic ||
          !evidence.bootstrap.partitions.some((partition) => partition.topic === evidence.webull?.topic))) ||
      (evidence.taSignals !== undefined &&
        (rawTopics.has(evidence.taSignals.topic) ||
          evidence.taSignals.topic === evidence.technical?.topic ||
          evidence.taSignals.topic === evidence.webull?.topic ||
          taBootstrapPartitions === undefined ||
          taBootstrapPartitions.size === 0)) ||
      bootstrapFeatureTopics.length !== 1 ||
      featureTopic === undefined ||
      featureTopics.some((topic) => topic !== featureTopic)
    )
      return yield* Result.fail(fail('Recorded feature source is not bound by the bootstrap topic set'))
    if (
      evidence.webull?.mqtt !== undefined &&
      evidence.webull.mqtt.captures.some((capture) => {
        const partition = evidence.bootstrap.partitions.find(
          (entry) => entry.topic === capture.record.topic && entry.partition === capture.record.partition,
        )
        return partition === undefined || BigInt(capture.record.offset) < BigInt(partition.startOffset)
      })
    )
      return yield* Result.fail(
        fail('Recorded Webull MQTT capture precedes its bootstrap start or has no corresponding partition'),
      )
    if (
      evidence.taSignals !== undefined &&
      taBootstrapPartitions !== undefined &&
      evidence.taSignals.records.some((receipt) => {
        const partition = taBootstrapPartitions.get(receipt.partition)
        // Bootstrap end is a catch-up target. constructStreamingSnapshot checks the
        // exclusive upper bound against the position at this decision.
        return partition === undefined || BigInt(receipt.offset) < BigInt(partition.startOffset)
      })
    )
      return yield* Result.fail(
        fail('Recorded TA signal precedes its bootstrap start or has no corresponding partition'),
      )
    const universe: StreamingUniverse = {
      universeId: manifest.universeId,
      universeSymbolHash: manifest.universeSymbolHash,
      symbols: manifest.universe,
      topics: {
        ...manifest.sourceTopics,
        features: featureTopic,
        ...(evidence.technical === undefined ? {} : { technicalFeatures: evidence.technical.topic }),
        ...(evidence.webull === undefined ? {} : { webullBars: evidence.webull.topic }),
        ...(evidence.taSignals === undefined ? {} : { taSignals: evidence.taSignals.topic }),
      },
    }
    const projection = yield* restoreRecordedProjection(manifest, rows, evidence, universe, evidence.bootstrap.epoch)
    const query: IntradaySnapshotQuery = {
      sessionDate: manifest.sessionDate,
      calendar: manifest.calendar,
      rangeStartAt: manifest.rangeStartAt,
      rangeEndAt: manifest.rangeEndAt,
      observedAt: manifest.observedAt,
      universeId: manifest.universeId,
      universeSymbolHash: manifest.universeSymbolHash,
      universe: manifest.universe,
      symbols: manifest.symbols,
      ...(manifest.candidateSymbols === undefined ? {} : { candidateSymbols: manifest.candidateSymbols }),
      ...(manifest.purpose === undefined ? {} : { purpose: manifest.purpose }),
      feed: manifest.feed,
      delayClass: manifest.delayClass,
      sourceTopics: manifest.sourceTopics,
      maximumQuoteAgeMs: manifest.maximumQuoteAgeMs,
      minimumWatermarkLagMs: manifest.minimumWatermarkLagMs,
      ...(manifest.candidateEvidencePolicy === undefined
        ? {}
        : { candidateEvidencePolicy: manifest.candidateEvidencePolicy }),
      ...(manifest.benchmarkEvidencePolicy === undefined
        ? {}
        : { benchmarkEvidencePolicy: manifest.benchmarkEvidencePolicy }),
      ...(manifest.benchmarkSymbols === undefined ? {} : { benchmarkSymbols: manifest.benchmarkSymbols }),
    }
    const reproduced = yield* constructStreamingSnapshot(
      { projection, bootstrap: evidence.bootstrap, positions: evidence.positions },
      query,
    )
    if (!(yield* matchesReproducedManifest(manifest, reproduced.manifest)))
      return yield* Result.fail(fail('Recorded inputs do not reproduce the bound streaming snapshot'))
    return reproduced
  })

const restoreRecordedProjection = (
  manifest: StreamingSnapshotManifest | SimulatedSnapshotManifest,
  rows: PersistedIntradaySnapshotRows,
  evidence: Pick<
    StreamingSnapshotEvidence,
    'records' | 'features' | 'sequence' | 'technical' | 'webull' | 'taSignals' | 'barPublications'
  >,
  universe: StreamingUniverse,
  epoch: string,
  simulation?: typeof SimulatedSnapshotSourceSchema.Type,
) =>
  Result.gen(function* () {
    const decoded = yield* Result.all({
      bars: decodeIntradayBarRows([
        ...rows.bars,
        ...(evidence.barPublications ?? []).map((publication) => publication.row),
      ]).pipe(Result.flatMap((values) => Result.all(values.map(normalizeBar)))),
      quotes: decodeIntradayQuoteRows(rows.quotes).pipe(
        Result.flatMap((values) => Result.all(values.map(normalizeQuote))),
      ),
      trades: decodeIntradayTradeRows(rows.trades).pipe(
        Result.flatMap((values) => Result.all(values.map(normalizeTrade))),
      ),
    })
    const records = [...evidence.records, ...(evidence.barPublications ?? []).map((publication) => publication.receipt)]
    const values = [...decoded.bars, ...decoded.quotes, ...decoded.trades]
    const byCoordinate = new Map(
      values.map((value) => [coordinate(value.sourceTopic, value.sourcePartition, value.sourceOffset), value]),
    )
    if (byCoordinate.size !== values.length || records.length !== values.length)
      return yield* Result.fail(fail('Recorded rows and receipts must have exactly one matching source coordinate'))
    // Share the encoder across the cut. Receipt order can differ from archive order, so look up each record by coordinate.
    const { itemHashes } = yield* canonicalCollectionHashesV1Result(values).pipe(
      Result.mapError((cause) => fail('Recorded raw value is not canonical', cause)),
    )
    let projection = {
      ...emptyStreamingProjection(
        epoch,
        universe.topics.technicalFeatures,
        universe.topics.webullBars,
        universe.topics.taSignals,
      ),
      availabilityMode: simulation === undefined ? ('observed' as const) : ('simulated' as const),
    }
    const receiptKeys = new Set<string>()
    const deliveries = [
      ...records.map((receipt) => ({ kind: 'raw' as const, receipt })),
      ...evidence.features.map((receipt) => ({ kind: 'feature' as const, receipt })),
      ...(evidence.technical?.features ?? []).map((receipt) => ({ kind: 'technical' as const, receipt })),
      ...(evidence.taSignals === undefined
        ? []
        : evidence.taSignals.records.map((receipt) => ({
            kind: 'taSignal' as const,
            topic: evidence.taSignals!.topic,
            receipt,
          }))),
      ...(evidence.webull?.captures ?? []).map((receipt) => ({ kind: 'webull' as const, receipt })),
      ...(evidence.webull?.mqtt?.captures ?? []).map((receipt) => ({ kind: 'webull' as const, receipt })),
    ].toSorted((a, b) => a.receipt.sequence - b.receipt.sequence)
    const observedAtMs = Date.parse(manifest.observedAt)
    let previousSequence = 0
    for (const delivery of deliveries) {
      const receipt = delivery.receipt
      if (
        receipt.sequence <= previousSequence ||
        receipt.sequence > evidence.sequence ||
        receipt.availableAtMs > observedAtMs
      )
        return yield* Result.fail(fail('Recorded delivery sequence or availability lies outside the snapshot cut'))
      previousSequence = receipt.sequence
      projection = { ...projection, sequence: receipt.sequence - 1 }
      if (delivery.kind === 'taSignal') {
        const receipt = delivery.receipt
        yield* verifyRecordedTaSignalReceipt(receipt).pipe(
          Result.mapError((message) => fail('Invalid recorded TA signal receipt', message)),
        )
        if (!manifest.symbols.includes(receipt.symbol))
          return yield* Result.fail(fail('Recorded TA signal symbol lies outside the snapshot'))
        const next = incorporateMarketRecord(
          projection,
          {
            topic: delivery.topic,
            partition: receipt.partition,
            offset: receipt.offset,
            value: receipt.value,
          },
          universe,
          receipt.availableAtMs,
        )
        if (next.taSignals.symbols === projection.taSignals.symbols)
          return yield* Result.fail(fail('Recorded TA signal was not accepted by projection'))
        projection = next
      } else if (delivery.kind === 'webull') {
        projection = incorporateMarketRecord(
          projection,
          delivery.receipt.record,
          universe,
          delivery.receipt.availableAtMs,
        )
      } else if (delivery.kind === 'raw') {
        const raw = delivery.receipt
        const key = coordinate(raw.sourceTopic, raw.sourcePartition, raw.sourceOffset)
        const value = byCoordinate.get(key)
        if (value === undefined || receiptKeys.has(key))
          return yield* Result.fail(fail('Recorded source receipt is missing or duplicated'))
        receiptKeys.add(key)
        if (itemHashes.get(value) !== raw.contentHash)
          return yield* Result.fail(fail('Recorded raw content differs from its receipt'))
        projection = incorporateRecordedMarketValue(projection, value, universe, raw.availableAtMs)
      } else {
        const feature = delivery.receipt
        projection = (simulation === undefined ? incorporateMarketRecord : incorporateSimulatedMarketRecord)(
          projection,
          {
            topic: feature.topic,
            partition: feature.partition,
            offset: feature.offset,
            value: JSON.stringify(feature.value),
          },
          universe,
          feature.availableAtMs,
          simulation?.regeneratedFeaturesRecordedAtMs ?? feature.availableAtMs,
          simulation?.regeneratedTechnicalFeaturesRecordedAtMs ?? feature.availableAtMs,
        )
      }
    }
    if (evidence.webull !== undefined) {
      const bars = yield* restoreWebullBars(evidence.webull, Date.parse(manifest.rangeEndAt), observedAtMs).pipe(
        Result.mapError((message) => fail(message)),
      )
      if (bars.some((bar) => !manifest.symbols.includes(bar.value.symbol)))
        return yield* Result.fail(fail('Recorded Webull symbol lies outside the snapshot'))
      let mqtt = projection.webull.mqtt
      if (evidence.webull.mqtt !== undefined) {
        if (
          (manifest.purpose !== undefined &&
            manifest.purpose !== IntradaySnapshotPurpose.Liquidation &&
            manifest.purpose !== IntradaySnapshotPurpose.EntryPricing) ||
          manifest.feed !== 'iex' ||
          isContinuousMarket(manifest.calendar)
        ) {
          return yield* Result.fail(
            fail('Recorded Webull MQTT context requires a regular equity signal, pricing, or liquidation snapshot'),
          )
        }
        const regularSession = regularEquitySessions(manifest.calendar).find(
          (entry) => entry.date === manifest.sessionDate,
        )
        if (regularSession === undefined) {
          return yield* Result.fail(fail('Recorded Webull MQTT context lacks a matching regular equity session'))
        }
        const restoredMqtt = yield* restoreWebullMqtt(evidence.webull.mqtt, evidence.webull.topic, {
          sessionOpenMs: Date.parse(regularSession.openAt),
          sessionCloseMs: Date.parse(regularSession.closeAt),
          observedAtMs,
          maximumFreshAgeMs: manifest.maximumQuoteAgeMs,
          stateSequence: evidence.sequence,
        }).pipe(Result.mapError((message) => fail(message)))
        if (
          restoredMqtt.quotes.some((q) => !manifest.symbols.includes(q.value.symbol)) ||
          restoredMqtt.ticks.some((t) => !manifest.symbols.includes(t.value.symbol)) ||
          restoredMqtt.tradeBuckets.some((b) => !manifest.symbols.includes(b.symbol))
        ) {
          return yield* Result.fail(fail('Recorded Webull MQTT symbol lies outside the snapshot'))
        }
        const nextMqtt = new Map<string, SymbolWebullMqttState>()
        const ensureSymbol = (symbol: string): SymbolWebullMqttState => {
          let entry = nextMqtt.get(symbol)
          if (entry === undefined) {
            entry = { quotes: [], ticks: [], buckets: [], recentCaptureIds: [] }
            nextMqtt.set(symbol, entry)
          }
          return entry
        }
        for (const quote of restoredMqtt.quotes) {
          const entry = ensureSymbol(quote.value.symbol)
          nextMqtt.set(quote.value.symbol, { ...entry, quotes: [...entry.quotes, quote] })
        }
        for (const tick of restoredMqtt.ticks) {
          const entry = ensureSymbol(tick.value.symbol)
          nextMqtt.set(tick.value.symbol, { ...entry, ticks: [...entry.ticks, tick] })
        }
        for (const bucket of restoredMqtt.tradeBuckets) {
          const entry = ensureSymbol(bucket.symbol)
          nextMqtt.set(bucket.symbol, { ...entry, buckets: [...entry.buckets, bucket] })
        }
        mqtt = nextMqtt
      }
      // A compacted cut retains positive observations only, including their native proof.
      projection = {
        ...projection,
        webull: { ...projection.webull, bars: new Map(bars.map((bar) => [bar.value.symbol, [bar]])), mqtt },
      }
    }
    projection = { ...projection, sequence: evidence.sequence }
    return projection
  })

export const reproduceSimulatedSnapshot = (
  manifest: SimulatedSnapshotManifest,
  rows: PersistedIntradaySnapshotRows,
): Result.Result<SimulatedMarketSnapshot, IntradaySnapshotFailure> =>
  decodeSimulatedEvidence(manifest.streaming).pipe(
    Result.mapError((cause) => fail('Invalid simulated input cut', cause)),
    Result.flatMap((evidence) => replaySimulated(manifest, rows, evidence)),
  )

const replaySimulated = (
  manifest: SimulatedSnapshotManifest,
  rows: PersistedIntradaySnapshotRows,
  evidence: typeof SimulatedSnapshotEvidenceSchema.Type,
): Result.Result<SimulatedMarketSnapshot, IntradaySnapshotFailure> =>
  Result.gen(function* () {
    if (canonicalPositions(evidence.positions).some((position, index) => position !== evidence.positions[index]))
      return yield* Result.fail(fail('Simulated source positions are not canonical'))
    const {
      schemaVersion: _schemaVersion,
      positions: _positions,
      records: _records,
      barPublications: _barPublications,
      barPublicationPolicy: _barPublicationPolicy,
      features: _features,
      technical: _technical,
      taSignals: _taSignals,
      webull: _webull,
      sequence: _sequence,
      ...source
    } = evidence
    const universe = evidence.marketSources.find((source) => source.universeId === manifest.universeId)
    if (
      universe === undefined ||
      universe.topics.technicalFeatures !== evidence.technical?.topic ||
      universe.topics.taSignals !== evidence.taSignals?.topic ||
      universe.topics.webullBars !== evidence.webull?.topic
    )
      return yield* Result.fail(fail('Technical source differs from the simulated input cut'))
    const bounds = new Map(
      evidence.positions.map((position) => [
        topicPartitionKey(position.topic, position.partition),
        BigInt(position.offset),
      ]),
    )
    if (
      bounds.size !== evidence.positions.length ||
      [...bounds.values()].some((offset) => offset <= 0n) ||
      [
        ...[...evidence.records, ...(evidence.barPublications ?? []).map((publication) => publication.receipt)].map(
          (receipt) => ({
            topic: receipt.sourceTopic,
            partition: receipt.sourcePartition,
            offset: receipt.sourceOffset,
          }),
        ),
        ...evidence.features,
        ...(evidence.technical?.features ?? []),
        ...(evidence.taSignals === undefined
          ? []
          : evidence.taSignals.records.map((record) => ({
              topic: evidence.taSignals!.topic,
              partition: record.partition,
              offset: record.offset,
            }))),
        ...(evidence.webull?.captures ?? []).map((capture) => capture.record),
        ...(evidence.webull?.mqtt?.captures ?? []).map((capture) => capture.record),
      ].some(
        (receipt) => BigInt(receipt.offset) >= (bounds.get(topicPartitionKey(receipt.topic, receipt.partition)) ?? -1n),
      )
    )
      return yield* Result.fail(fail('Simulated receipts lie outside their source cut'))
    const projection = yield* restoreRecordedProjection(
      manifest,
      rows,
      evidence,
      universe,
      `historical-${evidence.runId}`,
      source,
    )
    const query: IntradaySnapshotQuery = {
      sessionDate: manifest.sessionDate,
      calendar: manifest.calendar,
      rangeStartAt: manifest.rangeStartAt,
      rangeEndAt: manifest.rangeEndAt,
      observedAt: manifest.observedAt,
      universeId: manifest.universeId,
      universeSymbolHash: manifest.universeSymbolHash,
      universe: manifest.universe,
      symbols: manifest.symbols,
      ...(manifest.candidateSymbols === undefined ? {} : { candidateSymbols: manifest.candidateSymbols }),
      ...(manifest.purpose === undefined ? {} : { purpose: manifest.purpose }),
      feed: manifest.feed,
      delayClass: manifest.delayClass,
      sourceTopics: manifest.sourceTopics,
      maximumQuoteAgeMs: manifest.maximumQuoteAgeMs,
      minimumWatermarkLagMs: manifest.minimumWatermarkLagMs,
      ...(manifest.candidateEvidencePolicy === undefined
        ? {}
        : { candidateEvidencePolicy: manifest.candidateEvidencePolicy }),
      ...(manifest.benchmarkEvidencePolicy === undefined
        ? {}
        : { benchmarkEvidencePolicy: manifest.benchmarkEvidencePolicy }),
      ...(manifest.benchmarkSymbols === undefined ? {} : { benchmarkSymbols: manifest.benchmarkSymbols }),
    }

    const reproduced = yield* constructSimulatedSnapshot(
      {
        runId: evidence.runId,
        source,
        marketSources: evidence.marketSources,
        projection: {
          ...projection,
          offsets: new Map(
            evidence.positions.map((position) => [
              topicPartitionKey(position.topic, position.partition),
              String(BigInt(position.offset) - 1n),
            ]),
          ),
        },
        processedRecords: evidence.sequence,
        suppliedOffsets: projection.offsets,
        lastArrival: null,
        ...(source.regeneratedFeaturesRecordedAtMs === undefined
          ? {}
          : { regeneratedFeaturesRecordedAtMs: source.regeneratedFeaturesRecordedAtMs }),
        ...(source.regeneratedTechnicalFeaturesRecordedAtMs === undefined
          ? {}
          : { regeneratedTechnicalFeaturesRecordedAtMs: source.regeneratedTechnicalFeaturesRecordedAtMs }),
      },
      source,
      query,
    )
    if (!(yield* matchesReproducedManifest(manifest, reproduced.manifest)))
      return yield* Result.fail(fail('Recorded inputs do not reproduce the simulated snapshot'))
    return reproduced
  })
