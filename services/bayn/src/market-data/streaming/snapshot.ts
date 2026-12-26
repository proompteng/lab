import { BarPublicationPolicy } from '../intraday/bar-publication'
import { isDeepStrictEqual } from 'node:util'
import { Result, Schema } from 'effect'
import {
  SimulatedSnapshotSourceSchema,
  type StreamingSnapshotEvidenceSchema,
  type SimulatedSnapshotEvidenceSchema,
  type TechnicalSnapshotEvidenceSchema,
} from './evidence-schema'
import { strictParseOptions } from '../../schemas'
import type { WebullSnapshotEvidence } from './webull-projection'
import type { HistoricalMarketCursor } from './historical'

import {
  canonicalCollectionHashesV1Result,
  canonicalHashV1Result,
  canonicalJsonEqualV1,
  canonicalJsonV1Result,
  sha256,
} from '../../hash'
import { freezeEvidence, isFrozenEvidence } from '../../immutable-evidence'
import { createInternalFlag, createInternalSlot } from '../../internal-brand'
import type {
  IntradayMarketSnapshot,
  IntradayRecordIdentity,
  IntradaySnapshotManifest,
  IntradaySnapshotQuery,
} from '../intraday/model'
import { IntradaySnapshotFailure, IntradaySnapshotPurpose } from '../intraday/model'
import { compareRecords, lineageOf, replayedBarRow, verifyIntradaySnapshotQuery } from '../intraday/verification'
import type { NativeMarketFeature } from '../features/native-feature'
import type { KafkaProjectionCut } from './kafka'
import type { KafkaBootstrapEvidence, KafkaPartitionPosition } from './bootstrap'
import { kafkaBootstrapComplete, verifyKafkaSourceBounds } from './bootstrap'
import {
  discardedRejectionsOverlap,
  topicPartitionKey,
  type StreamingProjection,
  type ObservedMarketValue,
} from './projection'
import { priceNumberToMicros } from '../../strategy/execution-model/fixed-point'
import { selectStreamingInputs } from './inputs'
import {
  buildHftOfiGateCandidate,
  evaluateHftOfiGateFromBuckets,
  readHftOfiSymbolBuckets,
  selectLatestCausalTradeAnchor,
  selectTrailingCompleted5sTradeRange,
  type CausalTradeAnchor,
  type HftOfiGateEvaluationInput,
  type HftOfiSymbolBuckets,
  type ReadHftOfiBucketsOptions,
} from './hft-ofi-buckets'
import type { HftOfiGateCandidate, HftOfiGateDecision, HftOfiGatePolicy } from '../../jev/hft-ofi-gate'
import type { Trailing5sTradeBucket } from '../../jev/trade-anchored-entry'
import { InputReadinessReason } from '../intraday/input-readiness'
import { MarketFeatureDefinition } from '../features/contract'
import { intradayInstantNanos } from '../intraday/time'
import { isContinuousMarket } from '../../market-hours'
import { StrategySnapshotManifestSchema } from './manifest-schema'
import { compareCodePoint } from '../../compare'

export interface StreamingRecordReceipt {
  readonly sourceTopic: string
  readonly sourcePartition: number
  readonly sourceOffset: string
  readonly availableAtMs: number
  readonly sequence: number
  readonly contentHash: string
}
export interface StreamingFeatureReceipt<A = NativeMarketFeature> {
  readonly topic: string
  readonly partition: number
  readonly offset: string
  readonly availableAtMs: number
  readonly sequence: number
  readonly value: A
}
export interface StreamingSnapshotEvidence {
  readonly schemaVersion: 'bayn.streaming-input-cut.v1'
  readonly barPublicationPolicy: BarPublicationPolicy.ObservedHistory
  readonly bootstrap: KafkaBootstrapEvidence
  readonly positions: readonly KafkaPartitionPosition[]
  readonly sequence: number
  readonly records: readonly StreamingRecordReceipt[]
  readonly features: readonly StreamingFeatureReceipt[]
  readonly barPublications?: (typeof StreamingSnapshotEvidenceSchema.Type)['barPublications']
  readonly webull?: WebullSnapshotEvidence
  readonly technical?: typeof TechnicalSnapshotEvidenceSchema.Type
}
export interface StreamingSnapshotManifest extends Omit<
  IntradaySnapshotManifest,
  'schemaVersion' | 'archiveWatermarks'
> {
  readonly schemaVersion: 'bayn.streaming-market-snapshot.v1'
  readonly universe: readonly string[]
  readonly streaming: StreamingSnapshotEvidence
}
export interface StreamingMarketSnapshot extends Omit<IntradayMarketSnapshot, 'manifest'> {
  readonly manifest: StreamingSnapshotManifest
}
const StreamingVerifiedSnapshotTypeId: unique symbol = Symbol('StreamingVerifiedSnapshot')
export type StreamingVerifiedMarketSnapshot = StreamingMarketSnapshot & {
  readonly [StreamingVerifiedSnapshotTypeId]: true
}
export interface SimulatedSnapshotManifest extends Omit<StreamingSnapshotManifest, 'schemaVersion' | 'streaming'> {
  readonly schemaVersion: 'bayn.simulated-market-snapshot.v2'
  readonly streaming: typeof SimulatedSnapshotEvidenceSchema.Type
}
export interface SimulatedMarketSnapshot extends Omit<IntradayMarketSnapshot, 'manifest'> {
  readonly manifest: SimulatedSnapshotManifest
}
const SimulatedVerifiedSnapshotTypeId: unique symbol = Symbol('SimulatedVerifiedSnapshot')
export type SimulatedVerifiedMarketSnapshot = SimulatedMarketSnapshot & {
  readonly [SimulatedVerifiedSnapshotTypeId]: true
}
export type StrategyMarketSnapshot = StreamingMarketSnapshot | SimulatedMarketSnapshot
export type VerifiedStrategyMarketSnapshot = StreamingVerifiedMarketSnapshot | SimulatedVerifiedMarketSnapshot

const ownedSnapshotFlag = createInternalFlag('bayn.marketData.ownedSnapshot')
const streamingSnapshotHftOfiBucketsSlot = createInternalSlot<Readonly<Record<string, HftOfiSymbolBuckets>>>(
  'bayn.marketData.streamingSnapshotHftOfiBuckets',
)
const streamingSnapshotTrailing5sTradeBucketsSlot = createInternalSlot<Readonly<Record<string, Trailing5sTradeBucket>>>(
  'bayn.marketData.streamingSnapshotTrailing5sTradeBuckets',
)
const streamingSnapshotLiquidationTradeAnchorsSlot = createInternalSlot<Readonly<Record<string, CausalTradeAnchor>>>(
  'bayn.marketData.streamingSnapshotLiquidationTradeAnchors',
)

export const isOwnedMarketSnapshot = (snapshot: StrategyMarketSnapshot): snapshot is VerifiedStrategyMarketSnapshot =>
  ownedSnapshotFlag.has(snapshot)

/** Read side-channel completed 5s CKS OFI & trade buckets captured with a live streaming snapshot. */
export const hftOfiBucketsForSnapshot = (
  snapshot: StrategyMarketSnapshot,
): Readonly<Record<string, HftOfiSymbolBuckets>> | undefined => streamingSnapshotHftOfiBucketsSlot.get(snapshot)

/**
 * Read side-channel completed 5s trade OHLC range buckets captured before streaming latest-trade
 * compaction. Never alters the snapshot manifest or content hashes.
 */
export const trailing5sTradeBucketsForSnapshot = (
  snapshot: StrategyMarketSnapshot,
): Readonly<Record<string, Trailing5sTradeBucket>> | undefined =>
  streamingSnapshotTrailing5sTradeBucketsSlot.get(snapshot)

/**
 * Read side-channel latest causal trade anchors captured alongside a quote-only `Liquidation`
 * snapshot. Never alters the snapshot manifest, `snapshot.trades`, or content hashes.
 */
export const liquidationTradeAnchorsForSnapshot = (
  snapshot: StrategyMarketSnapshot,
): Readonly<Record<string, CausalTradeAnchor>> | undefined => streamingSnapshotLiquidationTradeAnchorsSlot.get(snapshot)

// Replay must not mutate a shared snapshot or grant live snapshot ownership.
export const replayWithTrailing5sTradeBuckets = (
  snapshot: StrategyMarketSnapshot,
  buckets: Readonly<Record<string, Trailing5sTradeBucket>>,
): StrategyMarketSnapshot => {
  const replay = { ...snapshot }
  streamingSnapshotTrailing5sTradeBucketsSlot.attach(replay, buckets)
  return Object.freeze(replay)
}

const computeLiquidationTradeAnchors = (
  state: StreamingProjection,
  request: IntradaySnapshotQuery,
): Readonly<Record<string, CausalTradeAnchor>> | undefined => {
  if (request.purpose !== IntradaySnapshotPurpose.Liquidation) return undefined
  const rangeStartMs = Date.parse(request.rangeStartAt)
  const observedAtMs = Date.parse(request.observedAt)
  const tradeTopic = request.sourceTopics.trades
  if (discardedRejectionsOverlap(state, rangeStartMs, tradeTopic)) {
    return undefined
  }
  const tradePrefix = `${tradeTopic}:`
  for (const [key, history] of state.rejections) {
    if (!key.startsWith(tradePrefix)) continue
    if (history.some((entry) => entry.availableAtMs >= rangeStartMs && entry.availableAtMs <= observedAtMs)) {
      return undefined
    }
  }
  const targetSymbols = [...new Set(request.symbols ?? request.universe)].sort()
  if (targetSymbols.length === 0) return undefined
  const rangeStartNanos = intradayInstantNanos(request.rangeStartAt)
  const observedAtNanos = intradayInstantNanos(request.observedAt)
  const anchorsBySymbol: Record<string, CausalTradeAnchor> = {}
  let hasAny = false
  for (const symbol of targetSymbols) {
    const historyAnchor = state.tradeHistory
      .get(symbol)
      ?.findLast(
        (entry) =>
          entry.availableAtMs <= observedAtMs &&
          intradayInstantNanos(entry.value.eventAt) <= observedAtNanos &&
          intradayInstantNanos(entry.value.eventAt) >= rangeStartNanos,
      )
    if (historyAnchor !== undefined) {
      const priceMicros = priceNumberToMicros(historyAnchor.value.price, `trade price for ${symbol}`, 'DOWN')
      if (Result.isSuccess(priceMicros) && priceMicros.success > 0n) {
        anchorsBySymbol[symbol] = Object.freeze({
          priceMicros: priceMicros.success,
          eventAt: historyAnchor.value.eventAt,
          ingestedAt: historyAnchor.value.ingestedAt,
        })
        hasAny = true
        continue
      }
    }
    const anchor = selectLatestCausalTradeAnchor(state.hftOfi, symbol, request.observedAt, observedAtMs)
    if (anchor !== undefined && intradayInstantNanos(anchor.eventAt) >= rangeStartNanos) {
      anchorsBySymbol[symbol] = Object.freeze(anchor)
      hasAny = true
    }
  }
  return hasAny ? Object.freeze(anchorsBySymbol) : undefined
}

const computeTrailing5sTradeBuckets = (
  state: Pick<StreamingProjection, 'hftOfi'>,
  request: IntradaySnapshotQuery,
): Readonly<Record<string, Trailing5sTradeBucket>> | undefined => {
  if (request.purpose !== undefined && request.purpose !== IntradaySnapshotPurpose.EntryPricing) return undefined
  const targetSymbols = [...new Set(request.candidateSymbols ?? request.universe)].sort()
  if (targetSymbols.length === 0) return undefined
  const observedAtMs = Date.parse(request.observedAt)
  const rangeBySymbol: Record<string, Trailing5sTradeBucket> = {}
  let hasAny = false
  for (const symbol of targetSymbols) {
    const range = selectTrailingCompleted5sTradeRange(state.hftOfi, symbol, request.observedAt, {
      observedAtMs,
      bucketDurationMs: 5_000,
      maximumAgeMs: 30_000,
    })
    if (range !== undefined) {
      rangeBySymbol[symbol] = Object.freeze(range)
      hasAny = true
    }
  }
  return hasAny ? Object.freeze(rangeBySymbol) : undefined
}

const decodeGeneratedManifest = Schema.decodeUnknownResult(StrategySnapshotManifestSchema)
const decodeStrictManifest = Schema.decodeUnknownResult(StrategySnapshotManifestSchema, strictParseOptions)

const ownSnapshot = <A extends VerifiedStrategyMarketSnapshot>(
  snapshot: A,
  attachments?: {
    readonly hftOfiBuckets?: Readonly<Record<string, HftOfiSymbolBuckets>> | undefined
    readonly trailing5sTradeBuckets?: Readonly<Record<string, Trailing5sTradeBucket>> | undefined
    readonly liquidationTradeAnchors?: Readonly<Record<string, CausalTradeAnchor>> | undefined
  },
) =>
  Result.gen(function* () {
    // The manifest has already passed canonical hashing and been cloned. An unchanged
    // decode proves no fields were stripped; use the strict decoder for mismatch diagnostics.
    const decoded = decodeGeneratedManifest(snapshot.manifest)
    if (Result.isFailure(decoded) || !isDeepStrictEqual(decoded.success, snapshot.manifest)) {
      const strict = yield* decodeStrictManifest(snapshot.manifest).pipe(
        Result.mapError(() => failure('watermark', 'Market snapshot manifest violates its retained schema')),
      )
      if (!canonicalJsonEqualV1(strict, snapshot.manifest))
        return yield* Result.fail(failure('watermark', 'Market snapshot manifest differs from its retained encoding'))
    }
    ownedSnapshotFlag.mark(snapshot)
    if (attachments?.hftOfiBuckets !== undefined) {
      streamingSnapshotHftOfiBucketsSlot.attach(snapshot, attachments.hftOfiBuckets)
    }
    if (attachments?.trailing5sTradeBuckets !== undefined) {
      streamingSnapshotTrailing5sTradeBucketsSlot.attach(snapshot, attachments.trailing5sTradeBuckets)
    }
    if (attachments?.liquidationTradeAnchors !== undefined) {
      streamingSnapshotLiquidationTradeAnchorsSlot.attach(snapshot, attachments.liquidationTradeAnchors)
    }
    return freezeEvidence(snapshot)
  })

const failure = (reason: IntradaySnapshotFailure['reason'], message: string, cause?: unknown) =>
  new IntradaySnapshotFailure({ reason, message, ...(cause === undefined ? {} : { cause }) })
const hash = (value: unknown) =>
  canonicalHashV1Result(value).pipe(
    Result.mapError((cause) => failure('hash', 'Streaming input is not canonical', cause)),
  )
const hashEncoded = (body: string) =>
  Result.try({
    try: () => sha256(body),
    catch: (cause) =>
      failure('hash', 'Streaming input is not canonical', {
        _tag: 'CanonicalJsonFailure',
        path: '$',
        reason: 'sha256-failed',
        actualType: 'canonical-json',
        operation: 'sha256',
        cause,
      }),
  })

const hashRecords = (records: readonly IntradayRecordIdentity[], hashes: Map<IntradayRecordIdentity, string>) =>
  canonicalCollectionHashesV1Result(records).pipe(
    Result.mapError((cause) => failure('hash', 'Streaming input is not canonical', cause)),
    Result.map(({ collectionHash, itemHashes }) => {
      for (const [record, digest] of itemHashes) hashes.set(record, digest)
      return collectionHash
    }),
  )

const recordReceipt = (
  entry: ObservedMarketValue<IntradayRecordIdentity>,
  hashes: ReadonlyMap<IntradayRecordIdentity, string>,
) => {
  const known = hashes.get(entry.value)
  return Result.map(
    known === undefined ? hash(entry.value) : Result.succeed(known),
    (contentHash): StreamingRecordReceipt => ({
      sourceTopic: entry.value.sourceTopic,
      sourcePartition: entry.value.sourcePartition,
      sourceOffset: entry.value.sourceOffset,
      availableAtMs: entry.availableAtMs,
      sequence: entry.sequence,
      contentHash,
    }),
  )
}

const isolateRecord = <A extends IntradayRecordIdentity>(record: A): A =>
  isFrozenEvidence(record) ? record : freezeEvidence({ ...record })

const snapshotHashes = (material: object) =>
  Result.gen(function* () {
    // The two v1 hashes differ only by the top-level contentHash field. Split at its sorted key.
    const before: Record<string, unknown> = {}
    const after: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(material)) (key < 'contentHash' ? before : after)[key] = value
    const leading = yield* canonicalJsonV1Result(before).pipe(
      Result.mapError((cause) => failure('hash', 'Streaming input is not canonical', cause)),
    )
    const trailing = yield* canonicalJsonV1Result(after).pipe(
      Result.mapError((cause) => failure('hash', 'Streaming input is not canonical', cause)),
    )
    const prefix = leading.slice(0, -1)
    const suffix = trailing.slice(1)
    const contentHash = yield* hashEncoded(`${prefix},${suffix}`)
    const snapshotId = yield* hashEncoded(`${prefix},"contentHash":"${contentHash}",${suffix}`)
    return { contentHash, snapshotId }
  })

export const prepareStreamingSnapshotCut = (cut: KafkaProjectionCut, query: IntradaySnapshotQuery) =>
  Result.gen(function* () {
    const request = yield* verifyIntradaySnapshotQuery(query)
    const state = cut.projection
    const observedAtMs = Date.parse(request.observedAt)
    const source = state.sources.get(request.universeId)
    if (source === undefined) return yield* Result.fail(failure('not-ready', 'Market source has no incorporated input'))
    const sourceTopics = new Set(Object.values(source.topics))
    const sourceBootstrap = {
      ...cut.bootstrap,
      partitions: cut.bootstrap.partitions.filter((partition) => sourceTopics.has(partition.topic)),
    }
    const sourcePositions = cut.positions.filter((position) => sourceTopics.has(position.topic))
    yield* verifyKafkaSourceBounds(sourceBootstrap, sourcePositions).pipe(
      Result.mapError((cause) => failure('watermark', cause.message)),
    )
    const requiredPartitions =
      request.purpose === IntradaySnapshotPurpose.Liquidation
        ? sourceBootstrap.partitions.filter((partition) => partition.topic === request.sourceTopics.quotes)
        : sourceBootstrap.partitions
    const requiredTopics = new Set(requiredPartitions.map((partition) => partition.topic))
    if (
      state.availabilityMode !== 'observed' ||
      cut.bootstrap.epoch !== state.epoch ||
      requiredPartitions.length === 0 ||
      !kafkaBootstrapComplete(
        { ...cut.bootstrap, partitions: requiredPartitions },
        cut.positions.filter((position) => requiredTopics.has(position.topic)),
      ) ||
      cut.bootstrap.observedAtMs > observedAtMs
    )
      return yield* Result.fail(
        failure('not-ready', 'Streaming projection has no complete retained cut for this observation'),
      )
    return { request, sourceBootstrap, sourcePositions }
  })

export const constructStreamingSnapshot = (
  cut: KafkaProjectionCut,
  query: IntradaySnapshotQuery,
): Result.Result<StreamingVerifiedMarketSnapshot, IntradaySnapshotFailure> =>
  Result.gen(function* () {
    const { request, sourceBootstrap, sourcePositions } = yield* prepareStreamingSnapshotCut(cut, query)
    const state = cut.projection
    const snapshot = yield* constructSnapshotMaterial(state, request, structuredClone(sourcePositions), {
      schemaVersion: 'bayn.streaming-market-snapshot.v1',
      streaming: { schemaVersion: 'bayn.streaming-input-cut.v1', bootstrap: structuredClone(sourceBootstrap) },
    })
    let hftOfiBuckets: Readonly<Record<string, HftOfiSymbolBuckets>> | undefined
    if (
      request.purpose === undefined &&
      request.candidateSymbols !== undefined &&
      request.candidateSymbols.length > 0
    ) {
      const observedAtMs = Date.parse(request.observedAt)
      const bucketsBySymbol: Record<string, HftOfiSymbolBuckets> = {}
      let hasAnyBucket = false
      for (const symbol of [...new Set(request.candidateSymbols)].sort()) {
        const buckets = readStreamingHftOfiBuckets(state, symbol, request.observedAt, {
          observedAtMs,
          bucketDurationMs: 5_000,
        })
        if (buckets.quoteBuckets.length > 0 || buckets.tradeBuckets.length > 0) {
          bucketsBySymbol[symbol] = Object.freeze({
            quoteBuckets: Object.freeze(buckets.quoteBuckets),
            tradeBuckets: Object.freeze(buckets.tradeBuckets),
          })
          hasAnyBucket = true
        }
      }
      if (hasAnyBucket) {
        hftOfiBuckets = Object.freeze(bucketsBySymbol)
      }
    }
    const trailing5sTradeBuckets = computeTrailing5sTradeBuckets(state, request)
    const liquidationTradeAnchors = computeLiquidationTradeAnchors(state, request)
    return yield* ownSnapshot(
      { ...snapshot, [StreamingVerifiedSnapshotTypeId]: true as const },
      { hftOfiBuckets, trailing5sTradeBuckets, liquidationTradeAnchors },
    )
  })

type SnapshotProvenance =
  | {
      readonly schemaVersion: StreamingSnapshotManifest['schemaVersion']
      readonly streaming: Pick<StreamingSnapshotEvidence, 'schemaVersion' | 'bootstrap'>
    }
  | {
      readonly schemaVersion: SimulatedSnapshotManifest['schemaVersion']
      readonly streaming: typeof SimulatedSnapshotSourceSchema.Type & {
        readonly schemaVersion: 'bayn.simulated-input-cut.v2'
      }
    }

const constructSnapshotMaterial = <P extends SnapshotProvenance>(
  state: StreamingProjection,
  request: IntradaySnapshotQuery,
  positions: readonly KafkaPartitionPosition[],
  provenance: P,
) =>
  Result.gen(function* () {
    const {
      symbols,
      entries,
      featureReceipts,
      barPublications,
      technical,
      webull,
      bars,
      quotes,
      trades,
      availability,
      exclusions,
      excluded,
    } = yield* selectStreamingInputs(state, request)
    if (
      request.purpose === undefined &&
      request.candidateSymbols !== undefined &&
      request.candidateSymbols.length > 0 &&
      request.candidateSymbols.every((symbol) => excluded.has(symbol))
    )
      return yield* Result.fail(
        new IntradaySnapshotFailure({
          reason: 'not-ready',
          message: 'No candidate has complete raw data and a matching rolling feature',
          facts: {
            inputReadiness: {
              reason: InputReadinessReason.AllCandidatesExcluded,
              observedAt: request.observedAt,
              windowStartAt: request.rangeStartAt,
              windowEndAt: request.rangeEndAt,
              ...(isContinuousMarket(request.calendar)
                ? {}
                : { requiredFeatureDefinition: MarketFeatureDefinition.ObservedPriceWindow }),
              candidateCount: request.candidateSymbols.length,
              matchingFeatureCandidateCount: request.candidateSymbols.filter((symbol) =>
                featureReceipts.some((feature) => feature.value.material.symbol === symbol),
              ).length,
              completedBarCandidateCount: request.candidateSymbols.filter((symbol) =>
                bars.some(
                  (bar) =>
                    bar.symbol === symbol &&
                    intradayInstantNanos(bar.eventAt) === intradayInstantNanos(request.rangeEndAt) - 60_000_000_000n,
                ),
              ).length,
            },
          },
        }),
      )
    const sourcePositions = new Map(
      positions.map((position) => [topicPartitionKey(position.topic, position.partition), BigInt(position.offset)]),
    )
    const deliveries = [
      ...[...entries, ...barPublications].map(({ value, sequence, availableAtMs }) => ({
        topic: value.sourceTopic,
        partition: value.sourcePartition,
        offset: value.sourceOffset,
        sequence,
        availableAtMs,
      })),
      ...featureReceipts,
      ...(technical?.features ?? []),
      ...(webull?.captures ?? []).map(({ record, sequence, availableAtMs }) => ({
        ...record,
        sequence,
        availableAtMs,
      })),
    ].sort((a, b) => a.sequence - b.sequence)
    const priorOffsets = new Map<string, bigint>()
    const observedAtMs = Date.parse(request.observedAt)
    let priorSequence = 0
    for (const delivery of deliveries) {
      const partition = topicPartitionKey(delivery.topic, delivery.partition)
      const maximum = sourcePositions.get(partition)
      const offset = BigInt(delivery.offset)
      if (
        delivery.sequence <= priorSequence ||
        delivery.sequence > state.sequence ||
        delivery.availableAtMs > observedAtMs ||
        maximum === undefined ||
        offset >= maximum ||
        offset <= (priorOffsets.get(partition) ?? -1n)
      )
        return yield* Result.fail(failure('watermark', 'Streaming delivery is outside the incorporated source cut'))
      priorSequence = delivery.sequence
      priorOffsets.set(partition, offset)
    }
    const schemaVersion: P['schemaVersion'] = provenance.schemaVersion
    const streaming: P['streaming'] = provenance.streaming
    // Reuse the collection's per-record digests for the delivery commitments in this cut.
    const recordHashes = new Map<IntradayRecordIdentity, string>()
    const isolatedBars = bars.map(isolateRecord)
    const isolatedQuotes = quotes.map(isolateRecord)
    const isolatedTrades = trades.map(isolateRecord)
    const barHashSource = new Map<IntradayRecordIdentity, IntradayRecordIdentity>()
    for (let i = 0; i < bars.length; i++) barHashSource.set(bars[i]!, isolatedBars[i]!)
    for (let i = 0; i < quotes.length; i++) barHashSource.set(quotes[i]!, isolatedQuotes[i]!)
    for (let i = 0; i < trades.length; i++) barHashSource.set(trades[i]!, isolatedTrades[i]!)
    const material = {
      schemaVersion,
      sessionDate: request.sessionDate,
      calendar: structuredClone(request.calendar),
      rangeStartAt: request.rangeStartAt,
      rangeEndAt: request.rangeEndAt,
      observedAt: request.observedAt,
      universeId: request.universeId,
      universeSymbolHash: request.universeSymbolHash,
      universe: [...request.universe],
      symbols: [...symbols],
      ...(request.candidateSymbols === undefined
        ? {}
        : {
            candidateSymbols: [...request.candidateSymbols],
            candidateExclusions: [...exclusions.values()].toSorted((a, b) => compareCodePoint(a.symbol, b.symbol)),
          }),
      ...(request.purpose === undefined ? {} : { purpose: request.purpose }),
      feed: request.feed,
      delayClass: request.delayClass,
      sourceTopics: {
        bars: request.sourceTopics.bars,
        quotes: request.sourceTopics.quotes,
        trades: request.sourceTopics.trades,
      },
      maximumQuoteAgeMs: request.maximumQuoteAgeMs,
      minimumWatermarkLagMs: request.minimumWatermarkLagMs,
      ...(request.candidateEvidencePolicy === undefined
        ? {}
        : { candidateEvidencePolicy: request.candidateEvidencePolicy }),
      ...(request.benchmarkEvidencePolicy === undefined
        ? {}
        : { benchmarkEvidencePolicy: request.benchmarkEvidencePolicy }),
      ...(request.benchmarkSymbols === undefined ? {} : { benchmarkSymbols: [...request.benchmarkSymbols] }),
      barCount: isolatedBars.length,
      quoteCount: isolatedQuotes.length,
      tradeCount: isolatedTrades.length,
      barsContentHash: yield* hashRecords(isolatedBars, recordHashes),
      quotesContentHash: yield* hashRecords(isolatedQuotes, recordHashes),
      tradesContentHash: yield* hashRecords(isolatedTrades, recordHashes),
      lineage: yield* lineageOf([...isolatedBars, ...isolatedQuotes, ...isolatedTrades].toSorted(compareRecords)),
      streaming: {
        ...streaming,
        barPublicationPolicy: BarPublicationPolicy.ObservedHistory,
        ...(technical === undefined ? {} : { technical: structuredClone(technical) }),
        ...(webull === undefined ? {} : { webull: structuredClone(webull) }),
        ...(barPublications.length === 0
          ? {}
          : {
              barPublications: yield* Result.all(
                barPublications
                  .toSorted((a, b) => a.sequence - b.sequence)
                  .map((entry) =>
                    Result.all({
                      row: replayedBarRow(entry.value),
                      receipt: recordReceipt(
                        { ...entry, value: barHashSource.get(entry.value) ?? entry.value },
                        recordHashes,
                      ),
                    }),
                  ),
              ),
            }),
        positions,
        sequence: state.sequence,
        records: (yield* Result.all(
          entries.map((entry) =>
            recordReceipt({ ...entry, value: barHashSource.get(entry.value) ?? entry.value }, recordHashes),
          ),
        )).toSorted((a, b) => a.sequence - b.sequence),
        features: structuredClone(
          request.candidateEvidencePolicy !== undefined
            ? featureReceipts
            : featureReceipts.filter((feature) => !excluded.has(feature.value.material.symbol)),
        ),
      },
    } as const
    const { contentHash, snapshotId } = yield* snapshotHashes(material)
    return Object.freeze({
      bars: Object.freeze(isolatedBars),
      quotes: Object.freeze(isolatedQuotes),
      trades: Object.freeze(isolatedTrades),
      latestQuotes: structuredClone(availability.latest),
      manifest: Object.freeze({ ...material, contentHash, snapshotId }),
    })
  })

/** Simulation authority comes only from an ordered cursor and its frozen source manifest. */
export const constructSimulatedSnapshot = (
  cursor: HistoricalMarketCursor,
  source: typeof SimulatedSnapshotSourceSchema.Type,
  query: IntradaySnapshotQuery,
): Result.Result<SimulatedVerifiedMarketSnapshot, IntradaySnapshotFailure> =>
  Result.gen(function* () {
    const provenance = yield* Schema.decodeUnknownResult(
      SimulatedSnapshotSourceSchema,
      strictParseOptions,
    )(source).pipe(Result.mapError((cause) => failure('hash', 'Invalid simulated source provenance', cause)))
    const request = yield* verifyIntradaySnapshotQuery(query)
    const state = cursor.projection
    const observedAtMs = Date.parse(request.observedAt)
    const universe = provenance.marketSources.find((source) => source.universeId === request.universeId)
    if (
      universe === undefined ||
      state.availabilityMode !== 'simulated' ||
      (yield* hash(cursor.source ?? null)) !== (yield* hash(provenance)) ||
      cursor.runId !== provenance.runId ||
      state.epoch !== `historical-${provenance.runId}` ||
      (yield* hash(cursor.marketSources)) !== (yield* hash(provenance.marketSources)) ||
      universe.universeSymbolHash !== request.universeSymbolHash ||
      universe.topics.bars !== request.sourceTopics.bars ||
      universe.topics.quotes !== request.sourceTopics.quotes ||
      universe.topics.trades !== request.sourceTopics.trades ||
      universe.symbols.join(',') !== request.universe.join(',') ||
      cursor.regeneratedFeaturesRecordedAtMs !== provenance.regeneratedFeaturesRecordedAtMs ||
      cursor.regeneratedTechnicalFeaturesRecordedAtMs !== provenance.regeneratedTechnicalFeaturesRecordedAtMs ||
      (cursor.lastArrival !== null && cursor.lastArrival.availableAtMs > observedAtMs)
    )
      return yield* Result.fail(failure('not-ready', 'Historical cursor does not match the simulated observation'))
    const positions = [...state.offsets]
      .map(([key, offset]) => ({
        topic: key.slice(0, key.lastIndexOf(':')),
        partition: Number(key.slice(key.lastIndexOf(':') + 1)),
        offset: String(BigInt(offset) + 1n),
      }))
      .toSorted((a, b) => compareCodePoint(a.topic, b.topic) || a.partition - b.partition)
    const snapshot = yield* constructSnapshotMaterial(state, request, positions, {
      schemaVersion: 'bayn.simulated-market-snapshot.v2',
      streaming: { schemaVersion: 'bayn.simulated-input-cut.v2', ...structuredClone(provenance) },
    })
    const trailing5sTradeBuckets = computeTrailing5sTradeBuckets(state, request)
    const liquidationTradeAnchors = computeLiquidationTradeAnchors(state, request)
    return yield* ownSnapshot(
      { ...snapshot, [SimulatedVerifiedSnapshotTypeId]: true as const },
      { trailing5sTradeBuckets, liquidationTradeAnchors },
    )
  })

/** Read strictly completed streaming 5s CKS OFI & signed trade buckets without altering snapshot hashes. */
export const readStreamingHftOfiBuckets = (
  state: Pick<StreamingProjection, 'hftOfi'>,
  symbol: string,
  evaluatedAt: string,
  options?: ReadHftOfiBucketsOptions,
): HftOfiSymbolBuckets => readHftOfiSymbolBuckets(state.hftOfi, symbol, evaluatedAt, options)

/** Build a `#17488` `HftOfiGateCandidate` from a live `StreamingProjection`. */
export const buildHftOfiGateCandidateFromProjection = (
  state: Pick<StreamingProjection, 'hftOfi'>,
  input: HftOfiGateEvaluationInput,
): HftOfiGateCandidate => buildHftOfiGateCandidate(state.hftOfi, input)

/** Build a `#17488` `HftOfiGateCandidate` from a `KafkaProjectionCut`. */
export const buildHftOfiGateCandidateFromCut = (
  cut: Pick<KafkaProjectionCut, 'projection'>,
  input: HftOfiGateEvaluationInput,
): HftOfiGateCandidate => buildHftOfiGateCandidate(cut.projection.hftOfi, input)

/** Evaluate `#17488` `evaluateHftOfiGate()` directly against a live `KafkaProjectionCut`. */
export const evaluateStreamingHftOfiGate = (
  cut: Pick<KafkaProjectionCut, 'projection'>,
  input: Omit<HftOfiGateEvaluationInput, 'bucketDurationMs'>,
  policy?: HftOfiGatePolicy,
): HftOfiGateDecision => evaluateHftOfiGateFromBuckets(cut.projection.hftOfi, input, policy)
