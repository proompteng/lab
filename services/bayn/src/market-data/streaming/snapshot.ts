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
import type { TaSignalsSnapshotEvidence, ObservedTaSignal } from './ta-signals-projection'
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
import { IntradaySnapshotFailure, IntradaySnapshotPurpose, type ObservedPricingQuoteState } from '../intraday/model'
import { compareRecords, lineageOf, replayedBarRow, verifyIntradaySnapshotQuery } from '../intraday/verification'
import type { NativeMarketFeature } from '../features/native-feature'
import type { KafkaProjectionCut, LiveKafkaProjectionCut } from './kafka'
import type { KafkaBootstrapEvidence, KafkaPartitionPosition } from './bootstrap'
import { kafkaBootstrapComplete, verifyKafkaSourceBounds } from './bootstrap'
import {
  topicPartitionKey,
  type ObservedFeature,
  type StreamingProjection,
  type ObservedMarketValue,
} from './projection'
import { inspectObservedPricingQuote, selectStreamingInputs } from './inputs'
import {
  buildHftOfiGateCandidate,
  evaluateHftOfiGateFromBuckets,
  readHftOfiSymbolBuckets,
  selectTrailingCompleted5sTradeRange,
  type HftOfiGateEvaluationInput,
  type HftOfiSymbolBuckets,
  type ReadHftOfiBucketsOptions,
} from './hft-ofi-buckets'
import type { HftOfiGateCandidate, HftOfiGateDecision, HftOfiGatePolicy } from '../../jev/hft-ofi-gate'
import {
  TRAILING_5S_TRADE_BUCKET_DURATION_MS,
  TRAILING_5S_TRADE_BUCKET_MAX_AGE_MS,
  type TimedTrailing5sTradeBucket,
  type Trailing5sTradeBucket,
} from '../../jev/trade-anchored-entry'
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
  readonly taSignals?: TaSignalsSnapshotEvidence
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
const streamingSnapshotPendingBarRevisionsSlot = createInternalSlot<Readonly<Record<string, number>>>(
  'bayn.marketData.streamingSnapshotPendingBarRevisions',
)
const streamingSnapshotTrailing5sEvaluatedSymbolsSlot = createInternalSlot<ReadonlySet<string>>(
  'bayn.marketData.streamingSnapshotTrailing5sEvaluatedSymbols',
)

export const isOwnedMarketSnapshot = (snapshot: StrategyMarketSnapshot): snapshot is VerifiedStrategyMarketSnapshot =>
  isFrozenEvidence(snapshot) && ownedSnapshotFlag.has(snapshot)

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
 * Read side-channel map of symbol -> earliest `availableAtMs` among already-incorporated bar
 * revisions in `[rangeStartAt, rangeEndAt)` that were hidden at `observedAt`. Always returns a
 * frozen object (empty when none exist) for owned snapshots, or `undefined` for unowned copies.
 * Never alters the snapshot manifest or content hashes.
 */
export const pendingBarRevisionAvailableAtForSnapshot = (
  snapshot: StrategyMarketSnapshot,
): Readonly<Record<string, number>> | undefined => streamingSnapshotPendingBarRevisionsSlot.get(snapshot)

/** Returns true when a live or simulated snapshot already evaluated completed 5s trade range for `symbol`. */
export const hasEvaluatedTrailing5sTradeBucketForSnapshot = (
  snapshot: StrategyMarketSnapshot,
  symbol: string,
): boolean => streamingSnapshotTrailing5sEvaluatedSymbolsSlot.get(snapshot)?.has(symbol) ?? false

// Replay must not mutate a shared snapshot or grant live snapshot ownership.
export const replayWithTrailing5sTradeBuckets = (
  snapshot: StrategyMarketSnapshot,
  buckets: Readonly<Record<string, Trailing5sTradeBucket | null>>,
): StrategyMarketSnapshot => {
  const frozen: Record<string, Trailing5sTradeBucket> = {}
  const evaluated = new Set<string>()
  let hasAny = false
  for (const [symbol, bucket] of Object.entries(buckets)) {
    evaluated.add(symbol)
    if (bucket !== null) {
      frozen[symbol] = Object.freeze({ ...bucket })
      hasAny = true
    }
  }
  const replay = { ...snapshot }
  if (hasAny) {
    streamingSnapshotTrailing5sTradeBucketsSlot.attach(replay, Object.freeze(frozen))
  }
  if (evaluated.size > 0) {
    streamingSnapshotTrailing5sEvaluatedSymbolsSlot.attach(replay, evaluated)
  }
  return Object.freeze(replay)
}

const computeTrailing5sTradeBuckets = (
  state: Pick<StreamingProjection, 'hftOfi'>,
  request: IntradaySnapshotQuery,
): {
  readonly buckets: Readonly<Record<string, TimedTrailing5sTradeBucket>> | undefined
  readonly evaluatedSymbols: ReadonlySet<string> | undefined
} => {
  if (request.purpose !== undefined && request.purpose !== IntradaySnapshotPurpose.EntryPricing) {
    return { buckets: undefined, evaluatedSymbols: undefined }
  }
  const targetSymbols = [...new Set(request.candidateSymbols ?? request.universe)].sort()
  if (targetSymbols.length === 0) return { buckets: undefined, evaluatedSymbols: undefined }
  const observedAtMs = Date.parse(request.observedAt)
  const rangeBySymbol: Record<string, TimedTrailing5sTradeBucket> = {}
  let hasAny = false
  for (const symbol of targetSymbols) {
    const range = selectTrailingCompleted5sTradeRange(state.hftOfi, symbol, request.observedAt, {
      observedAtMs,
      bucketDurationMs: TRAILING_5S_TRADE_BUCKET_DURATION_MS,
      maximumAgeMs: TRAILING_5S_TRADE_BUCKET_MAX_AGE_MS,
    })
    if (range !== undefined) {
      rangeBySymbol[symbol] = Object.freeze(range)
      hasAny = true
    }
  }
  return {
    buckets: hasAny ? Object.freeze(rangeBySymbol) : undefined,
    evaluatedSymbols: new Set(targetSymbols),
  }
}

const computePendingBarRevisionAvailableAt = (
  state: Pick<StreamingProjection, 'bars'>,
  request: IntradaySnapshotQuery,
): Readonly<Record<string, number>> => {
  const observedAtMs = Date.parse(request.observedAt)
  const startNanos = intradayInstantNanos(request.rangeStartAt)
  const endNanos = intradayInstantNanos(request.rangeEndAt)
  const targetSymbols = [...new Set(request.symbols ?? request.universe)].sort()
  const pending: Record<string, number> = {}
  for (const symbol of targetSymbols) {
    let earliest: number | undefined
    for (const entry of state.bars.get(symbol) ?? []) {
      if (entry.availableAtMs <= observedAtMs) continue
      const minute = intradayInstantNanos(entry.value.eventAt)
      if (minute < startNanos || minute >= endNanos) continue
      if (earliest === undefined || entry.availableAtMs < earliest) {
        earliest = entry.availableAtMs
      }
    }
    if (earliest !== undefined) {
      pending[symbol] = earliest
    }
  }
  return Object.freeze(pending)
}

const decodeGeneratedManifest = Schema.decodeUnknownResult(StrategySnapshotManifestSchema)
const decodeStrictManifest = Schema.decodeUnknownResult(StrategySnapshotManifestSchema, strictParseOptions)

const ownSnapshot = <A extends VerifiedStrategyMarketSnapshot>(
  snapshot: A,
  attachments?: {
    readonly hftOfiBuckets?: Readonly<Record<string, HftOfiSymbolBuckets>> | undefined
    readonly trailing5sTradeBuckets?: Readonly<Record<string, Trailing5sTradeBucket>> | undefined
    readonly pendingBarRevisions?: Readonly<Record<string, number>> | undefined
    readonly trailing5sEvaluatedSymbols?: ReadonlySet<string> | undefined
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
    if (attachments?.pendingBarRevisions !== undefined) {
      streamingSnapshotPendingBarRevisionsSlot.attach(snapshot, attachments.pendingBarRevisions)
    }
    if (attachments?.trailing5sEvaluatedSymbols !== undefined) {
      streamingSnapshotTrailing5sEvaluatedSymbolsSlot.attach(snapshot, attachments.trailing5sEvaluatedSymbols)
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

export const prepareStreamingSnapshotCut = (cut: LiveKafkaProjectionCut, query: IntradaySnapshotQuery) =>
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

export const inspectStreamingPricingQuote = (
  cut: LiveKafkaProjectionCut,
  query: IntradaySnapshotQuery,
  sustainedStaleAfterMs: number,
): ObservedPricingQuoteState =>
  Result.isFailure(prepareStreamingSnapshotCut(cut, query))
    ? { _tag: 'LoadSnapshot' }
    : inspectObservedPricingQuote(cut.projection, query, sustainedStaleAfterMs)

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
          bucketsBySymbol[symbol] = buckets
          hasAnyBucket = true
        }
      }
      if (hasAnyBucket) {
        hftOfiBuckets = freezeEvidence(bucketsBySymbol)
      }
    }
    const trailing5s = computeTrailing5sTradeBuckets(state, request)
    return yield* ownSnapshot(
      { ...snapshot, [StreamingVerifiedSnapshotTypeId]: true as const },
      {
        hftOfiBuckets,
        trailing5sTradeBuckets: trailing5s.buckets,
        trailing5sEvaluatedSymbols: trailing5s.evaluatedSymbols,
        pendingBarRevisions: computePendingBarRevisionAvailableAt(state, request),
      },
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

export type SelectedStreamingInputs =
  ReturnType<typeof selectStreamingInputs> extends Result.Result<infer A, unknown> ? A : never

export const preselectedStreamingInputsKey = '__baynPreselectedStreamingInputs' as const

type MapArraySnapshot<A> = readonly (readonly [string, readonly A[]])[]
type TaSignalsMapSnapshot = readonly (readonly [
  string,
  StreamingProjection['taSignals']['symbols'] extends ReadonlyMap<string, infer W>
    ? W extends { readonly pt1s: infer S; readonly pt1m: infer M }
      ? readonly [S, M]
      : never
    : never,
])[]
type WebullMqttMapSnapshot = readonly (readonly [
  string,
  StreamingProjection['webull']['mqtt'] extends ReadonlyMap<string, infer S>
    ? S extends { readonly quotes: infer Q; readonly ticks: infer T; readonly buckets: infer B }
      ? readonly [Q, T, B]
      : never
    : never,
])[]

export const observedFeatureMatchesReceipt = <A>(
  entry: ObservedFeature<A>,
  receipt: StreamingFeatureReceipt<A>,
): boolean =>
  entry.value === receipt.value &&
  entry.topic === receipt.topic &&
  entry.partition === receipt.partition &&
  entry.offset === receipt.offset &&
  entry.availableAtMs === receipt.availableAtMs &&
  entry.sequence === receipt.sequence

interface PreselectedStreamingCutStateIdentity {
  readonly sequence: number
  readonly epoch: string
  readonly availabilityMode: StreamingProjection['availabilityMode']
  readonly minimumObservationMs: number
  readonly source: StreamingProjection['sources'] extends ReadonlyMap<string, infer U> ? U | undefined : never
  readonly technicalTopic: string | undefined
  readonly taSignalsTopic: string | undefined
  readonly webullTopic: string | undefined
  readonly webullDiscardedThroughSequence: number
  readonly webullMqttDiscardedThroughSequence: number
  readonly controlStateDigest: string
  readonly bars: MapArraySnapshot<
    StreamingProjection['bars'] extends ReadonlyMap<string, readonly (infer A)[]> ? A : never
  >
  readonly quoteHistory: MapArraySnapshot<
    StreamingProjection['quoteHistory'] extends ReadonlyMap<string, readonly (infer A)[]> ? A : never
  >
  readonly tradeHistory: MapArraySnapshot<
    StreamingProjection['tradeHistory'] extends ReadonlyMap<string, readonly (infer A)[]> ? A : never
  >
  readonly features: MapArraySnapshot<
    StreamingProjection['features'] extends ReadonlyMap<string, readonly (infer A)[]> ? A : never
  >
  readonly technicalFeatures: MapArraySnapshot<
    StreamingProjection['technicalFeatures'] extends ReadonlyMap<string, readonly (infer A)[]> ? A : never
  >
  readonly taSignals: TaSignalsMapSnapshot
  readonly webullBars: MapArraySnapshot<
    StreamingProjection['webull']['bars'] extends ReadonlyMap<string, readonly (infer A)[]> ? A : never
  >
  readonly webullMqtt: WebullMqttMapSnapshot
}

interface PreselectedStreamingCut {
  readonly request: IntradaySnapshotQuery
  readonly selected: SelectedStreamingInputs
  readonly stateIdentity: PreselectedStreamingCutStateIdentity
}

type CompactedStreamingProjection = StreamingProjection & {
  readonly [preselectedStreamingInputsKey]?: PreselectedStreamingCut
}

const snapshotMapArrays = <A>(map: ReadonlyMap<string, readonly A[]>): MapArraySnapshot<A> =>
  [...map].map(([key, entries]) => [key, entries.slice()])

const sameArrayRefs = <A>(actual: readonly A[], expected: readonly A[]): boolean => {
  if (actual.length !== expected.length) return false
  for (let i = 0; i < expected.length; i++) {
    if (actual[i] !== expected[i]) return false
  }
  return true
}

const sameMapArrayRefs = <A>(map: ReadonlyMap<string, readonly A[]>, expected: MapArraySnapshot<A>): boolean => {
  if (map.size !== expected.length) return false
  for (const [key, expectedEntries] of expected) {
    const actual = map.get(key)
    if (actual === undefined || !sameArrayRefs(actual, expectedEntries)) return false
  }
  return true
}

const snapshotTaSignalsMap = (symbols: StreamingProjection['taSignals']['symbols']): TaSignalsMapSnapshot =>
  [...symbols].map(([symbol, windows]) => [symbol, [windows.pt1s.slice(), windows.pt1m.slice()] as const] as const)

const sameTaSignalsMapRefs = (
  symbols: StreamingProjection['taSignals']['symbols'],
  expected: TaSignalsMapSnapshot,
): boolean => {
  if (symbols.size !== expected.length) return false
  for (const [symbol, [expectedPt1s, expectedPt1m]] of expected) {
    const actual = symbols.get(symbol)
    if (actual === undefined || !sameArrayRefs(actual.pt1s, expectedPt1s) || !sameArrayRefs(actual.pt1m, expectedPt1m))
      return false
  }
  return true
}

const snapshotWebullMqttMap = (mqtt: StreamingProjection['webull']['mqtt']): WebullMqttMapSnapshot =>
  [...mqtt].map(
    ([symbol, state]) => [symbol, [state.quotes.slice(), state.ticks.slice(), state.buckets.slice()] as const] as const,
  )

const sameWebullMqttMapRefs = (
  mqtt: StreamingProjection['webull']['mqtt'],
  expected: WebullMqttMapSnapshot,
): boolean => {
  if (mqtt.size !== expected.length) return false
  for (const [symbol, [expectedQuotes, expectedTicks, expectedBuckets]] of expected) {
    const actual = mqtt.get(symbol)
    if (
      actual === undefined ||
      !sameArrayRefs(actual.quotes, expectedQuotes) ||
      !sameArrayRefs(actual.ticks, expectedTicks) ||
      !sameArrayRefs(actual.buckets, expectedBuckets)
    )
      return false
  }
  return true
}

const sortMapEntries = <A>(map: ReadonlyMap<string, A>): readonly (readonly [string, A])[] =>
  [...map].toSorted(([left], [right]) => compareCodePoint(left, right))

const preselectedControlStateDigest = (state: StreamingProjection): string | undefined => {
  if (
    state.technicalRejections.length === 0 &&
    state.technicalRejectionsDiscardedThrough === null &&
    state.discardedRejectionsThroughMs.size === 0 &&
    state.rejections.size === 0 &&
    state.fullBarWindowStarts.size === 0 &&
    state.minimumQuoteObservationMs.size === 0 &&
    state.minimumTradeObservationMs.size === 0 &&
    state.minimumBarRevisionObservationMs.size === 0 &&
    state.taSignals.conflictsByPartition.size === 0 &&
    state.taSignals.rejections.length === 0 &&
    state.webull.rejections.length === 0 &&
    state.webull.mqttRejections.length === 0
  ) {
    return ''
  }
  const hashed = canonicalHashV1Result([
    state.technicalRejections,
    state.technicalRejectionsDiscardedThrough,
    sortMapEntries(state.discardedRejectionsThroughMs),
    sortMapEntries(state.rejections),
    sortMapEntries(state.fullBarWindowStarts),
    sortMapEntries(state.minimumQuoteObservationMs),
    sortMapEntries(state.minimumTradeObservationMs),
    sortMapEntries(state.minimumBarRevisionObservationMs).map(
      ([symbol, minutes]) => [symbol, sortMapEntries(minutes)] as const,
    ),
    sortMapEntries(state.taSignals.conflictsByPartition),
    state.taSignals.rejections,
    state.webull.rejections,
    state.webull.mqttRejections,
  ])
  return Result.isSuccess(hashed) ? hashed.success : undefined
}

const matchPrimaryEntries = (
  state: StreamingProjection,
  selected: SelectedStreamingInputs,
  observedAtMs: number,
): boolean => {
  const retainedEntries = new Set<unknown>()
  const retainedBarPublications = new Set<unknown>()
  for (const [symbol, entries] of state.bars) {
    for (const entry of entries) {
      if (entry.value.symbol !== symbol || entry.availableAtMs > observedAtMs || entry.sequence > state.sequence) {
        return false
      }
      if (entry.firstPublication !== undefined) {
        if (entry.firstPublication.availableAtMs > observedAtMs || entry.firstPublication.sequence >= entry.sequence) {
          return false
        }
        retainedBarPublications.add(entry.firstPublication)
      }
      retainedEntries.add(entry)
    }
  }
  for (const [symbol, entries] of state.quoteHistory) {
    for (const entry of entries) {
      if (entry.value.symbol !== symbol || entry.availableAtMs > observedAtMs || entry.sequence > state.sequence) {
        return false
      }
      retainedEntries.add(entry)
    }
  }
  for (const [symbol, entries] of state.tradeHistory) {
    for (const entry of entries) {
      if (entry.value.symbol !== symbol || entry.availableAtMs > observedAtMs || entry.sequence > state.sequence) {
        return false
      }
      retainedEntries.add(entry)
    }
  }
  if (
    retainedEntries.size !== selected.entries.length ||
    retainedBarPublications.size !== selected.barPublications.length
  ) {
    return false
  }
  for (const entry of selected.entries) {
    if (!retainedEntries.has(entry)) return false
  }
  for (const pub of selected.barPublications) {
    if (!retainedBarPublications.has(pub)) return false
  }
  return true
}

const matchFeatureReceipts = <A extends { readonly material: { readonly symbol: string } }>(
  histories: ReadonlyMap<string, readonly ObservedFeature<A>[]>,
  receipts: readonly StreamingFeatureReceipt<A>[],
  observedAtMs: number,
): boolean => {
  let retainedCount = 0
  for (const [symbol, entries] of histories) {
    for (const entry of entries) {
      if (entry.value.material.symbol !== symbol) return false
      retainedCount++
    }
  }
  if (retainedCount !== receipts.length) return false
  if (receipts.length === 0) return true
  const used = new Map<string, Set<number>>()
  for (const receipt of receipts) {
    if (receipt.availableAtMs > observedAtMs) return false
    const symbol = receipt.value.material.symbol
    const candidates = histories.get(symbol)
    if (candidates === undefined) return false
    let usedIndices = used.get(symbol)
    if (usedIndices === undefined) {
      usedIndices = new Set<number>()
      used.set(symbol, usedIndices)
    }
    let matchedIndex = -1
    for (let i = 0; i < candidates.length; i++) {
      if (!usedIndices.has(i) && observedFeatureMatchesReceipt(candidates[i]!, receipt)) {
        matchedIndex = i
        break
      }
    }
    if (matchedIndex === -1) return false
    usedIndices.add(matchedIndex)
  }
  return true
}

const taSignalMatchesReceipt = (
  entry: ObservedTaSignal,
  receipt: TaSignalsSnapshotEvidence['records'][number],
  topic: string,
  observedAtMs: number,
  observedAtNanos: bigint,
): boolean =>
  entry.topic === topic &&
  entry.value.symbol === receipt.symbol &&
  entry.partition === receipt.partition &&
  entry.offset === receipt.offset &&
  entry.sequence === receipt.sequence &&
  entry.availableAtMs === receipt.availableAtMs &&
  entry.rawValue === receipt.value &&
  entry.availableAtMs <= observedAtMs &&
  entry.ingestNanos <= observedAtNanos &&
  entry.windowEndNanos <= observedAtNanos

const matchTaSignalReceipts = (
  symbols: StreamingProjection['taSignals']['symbols'],
  taSignals: TaSignalsSnapshotEvidence | undefined,
  observedAtMs: number,
  observedAtNanos: bigint,
): boolean => {
  const expected = taSignals?.records ?? []
  let retainedCount = 0
  for (const [symbol, windows] of symbols) {
    for (const entry of windows.pt1s) {
      if (entry.windowSize !== 'PT1S' || entry.value.symbol !== symbol) return false
      retainedCount++
    }
    for (const entry of windows.pt1m) {
      if (entry.windowSize !== 'PT1M' || entry.value.symbol !== symbol) return false
      retainedCount++
    }
  }
  if (retainedCount !== expected.length) return false
  if (expected.length === 0 || taSignals === undefined) return true
  const used = new Map<string, Set<number>>()
  for (const receipt of expected) {
    const windows = symbols.get(receipt.symbol)
    if (windows === undefined) return false
    let usedIndices = used.get(receipt.symbol)
    if (usedIndices === undefined) {
      usedIndices = new Set<number>()
      used.set(receipt.symbol, usedIndices)
    }
    let matchedIndex = -1
    const total = windows.pt1s.length + windows.pt1m.length
    for (let i = 0; i < total; i++) {
      if (usedIndices.has(i)) continue
      const entry = i < windows.pt1s.length ? windows.pt1s[i]! : windows.pt1m[i - windows.pt1s.length]!
      if (taSignalMatchesReceipt(entry, receipt, taSignals.topic, observedAtMs, observedAtNanos)) {
        matchedIndex = i
        break
      }
    }
    if (matchedIndex === -1) return false
    usedIndices.add(matchedIndex)
  }
  return true
}

const matchWebullReceipts = (
  state: StreamingProjection,
  webull: WebullSnapshotEvidence | undefined,
  observedAtMs: number,
): boolean => {
  const expectedBars = webull?.bars ?? []
  const expectedCaptures = new Map((webull?.captures ?? []).map((delivery) => [delivery.sequence, delivery] as const))
  let retainedBarCount = 0
  for (const [symbol, entries] of state.webull.bars) {
    for (const entry of entries) {
      if (entry.value.symbol !== symbol) return false
      retainedBarCount++
    }
  }
  if (retainedBarCount !== expectedBars.length) return false
  if (expectedBars.length > 0) {
    const usedBars = new Map<string, Set<number>>()
    for (const barRef of expectedBars) {
      const candidates = state.webull.bars.get(barRef.symbol)
      if (candidates === undefined) return false
      let usedIndices = usedBars.get(barRef.symbol)
      if (usedIndices === undefined) {
        usedIndices = new Set<number>()
        usedBars.set(barRef.symbol, usedIndices)
      }
      let matchedIndex = -1
      for (let i = 0; i < candidates.length; i++) {
        if (usedIndices.has(i)) continue
        const entry = candidates[i]!
        const expectedDelivery = expectedCaptures.get(entry.delivery.sequence)
        if (
          entry.captureId === barRef.captureId &&
          expectedDelivery !== undefined &&
          entry.delivery === expectedDelivery &&
          entry.delivery.availableAtMs <= observedAtMs &&
          entry.delivery.sequence <= state.sequence &&
          entry.delivery.sequence > state.webull.discardedThroughSequence
        ) {
          matchedIndex = i
          break
        }
      }
      if (matchedIndex === -1) return false
      usedIndices.add(matchedIndex)
    }
  }
  const mqtt = webull?.mqtt
  const expectedQuotes = mqtt?.quotes ?? []
  const expectedTicks = mqtt?.ticks ?? []
  const expectedBuckets = mqtt?.tradeBuckets ?? []
  let retainedQuoteCount = 0
  let retainedTickCount = 0
  let retainedBucketCount = 0
  for (const [symbol, symbolState] of state.webull.mqtt) {
    for (const quote of symbolState.quotes) {
      if (quote.value.symbol !== symbol) return false
      retainedQuoteCount++
    }
    for (const tick of symbolState.ticks) {
      if (tick.value.symbol !== symbol) return false
      retainedTickCount++
    }
    for (const bucket of symbolState.buckets) {
      if (bucket.symbol !== symbol) return false
      retainedBucketCount++
    }
  }
  if (
    retainedQuoteCount !== expectedQuotes.length ||
    retainedTickCount !== expectedTicks.length ||
    retainedBucketCount !== expectedBuckets.length
  ) {
    return false
  }
  if (mqtt !== undefined) {
    const mqttCaptures = new Map(mqtt.captures.map((delivery) => [delivery.sequence, delivery] as const))
    const matchMqttWitness = (
      kind: 'quotes' | 'ticks',
      refs: readonly { readonly symbol: string; readonly captureId: string }[],
    ): boolean => {
      const used = new Map<string, Set<number>>()
      for (const ref of refs) {
        const candidates = state.webull.mqtt.get(ref.symbol)?.[kind]
        if (candidates === undefined) return false
        let usedIndices = used.get(ref.symbol)
        if (usedIndices === undefined) {
          usedIndices = new Set<number>()
          used.set(ref.symbol, usedIndices)
        }
        let matchedIndex = -1
        for (let i = 0; i < candidates.length; i++) {
          if (usedIndices.has(i)) continue
          const entry = candidates[i]!
          const expectedDelivery = mqttCaptures.get(entry.delivery.sequence)
          if (
            entry.captureId === ref.captureId &&
            expectedDelivery !== undefined &&
            entry.delivery === expectedDelivery &&
            entry.delivery.availableAtMs <= observedAtMs &&
            entry.delivery.sequence <= state.sequence &&
            entry.delivery.sequence > state.webull.mqttDiscardedThroughSequence
          ) {
            matchedIndex = i
            break
          }
        }
        if (matchedIndex === -1) return false
        usedIndices.add(matchedIndex)
      }
      return true
    }
    if (!matchMqttWitness('quotes', expectedQuotes) || !matchMqttWitness('ticks', expectedTicks)) return false
    const usedBuckets = new Map<string, Set<number>>()
    for (const expectedBucket of expectedBuckets) {
      const candidates = state.webull.mqtt.get(expectedBucket.symbol)?.buckets
      if (candidates === undefined) return false
      let usedIndices = usedBuckets.get(expectedBucket.symbol)
      if (usedIndices === undefined) {
        usedIndices = new Set<number>()
        usedBuckets.set(expectedBucket.symbol, usedIndices)
      }
      let matchedIndex = -1
      for (let i = 0; i < candidates.length; i++) {
        if (usedIndices.has(i)) continue
        const bucket = candidates[i]!
        if (
          bucket.maxAvailableAtMs <= observedAtMs &&
          bucket.lastSequence <= state.sequence &&
          bucket.firstSequence > state.webull.mqttDiscardedThroughSequence &&
          bucket.lastSequence > state.webull.mqttDiscardedThroughSequence &&
          isDeepStrictEqual(bucket, expectedBucket)
        ) {
          matchedIndex = i
          break
        }
      }
      if (matchedIndex === -1) return false
      usedIndices.add(matchedIndex)
    }
  }
  return true
}

/**
 * Attach worker-selected streaming inputs onto a compacted projection so the main thread can
 * skip redundant `selectStreamingInputs` validation after structured-clone IPC while still
 * falling back to full recomputation on any query change or post-compaction mutation.
 */
export const attachPreselectedStreamingCut = (
  projection: StreamingProjection,
  request: IntradaySnapshotQuery,
  selected: SelectedStreamingInputs,
): StreamingProjection => {
  const controlStateDigest = preselectedControlStateDigest(projection)
  if (controlStateDigest === undefined) return projection
  const preselected: PreselectedStreamingCut = {
    request: structuredClone(request),
    selected,
    stateIdentity: {
      sequence: projection.sequence,
      epoch: projection.epoch,
      availabilityMode: projection.availabilityMode,
      minimumObservationMs: projection.minimumObservationMs,
      source: structuredClone(projection.sources.get(request.universeId)),
      technicalTopic: projection.technicalTopic,
      taSignalsTopic: projection.taSignals.topic,
      webullTopic: projection.webull.topic,
      webullDiscardedThroughSequence: projection.webull.discardedThroughSequence,
      webullMqttDiscardedThroughSequence: projection.webull.mqttDiscardedThroughSequence,
      controlStateDigest,
      bars: snapshotMapArrays(projection.bars),
      quoteHistory: snapshotMapArrays(projection.quoteHistory),
      tradeHistory: snapshotMapArrays(projection.tradeHistory),
      features: snapshotMapArrays(projection.features),
      technicalFeatures: snapshotMapArrays(projection.technicalFeatures),
      taSignals: snapshotTaSignalsMap(projection.taSignals.symbols),
      webullBars: snapshotMapArrays(projection.webull.bars),
      webullMqtt: snapshotWebullMqttMap(projection.webull.mqtt),
    },
  }
  const attached: CompactedStreamingProjection = {
    ...projection,
    [preselectedStreamingInputsKey]: preselected,
  }
  return attached
}

const isPreselectedStreamingCut = (value: unknown): value is PreselectedStreamingCut =>
  typeof value === 'object' && value !== null && 'request' in value && 'selected' in value && 'stateIdentity' in value

const readPreselectedStreamingCut = (
  state: StreamingProjection,
  request: IntradaySnapshotQuery,
): SelectedStreamingInputs | undefined => {
  if (!(preselectedStreamingInputsKey in state)) return undefined
  const raw: unknown = Reflect.get(state, preselectedStreamingInputsKey)
  if (!isPreselectedStreamingCut(raw)) return undefined
  const { request: cachedRequest, selected, stateIdentity } = raw
  if (
    state.sequence !== stateIdentity.sequence ||
    state.epoch !== stateIdentity.epoch ||
    state.availabilityMode !== stateIdentity.availabilityMode ||
    state.minimumObservationMs !== stateIdentity.minimumObservationMs ||
    state.technicalTopic !== stateIdentity.technicalTopic ||
    state.taSignals.topic !== stateIdentity.taSignalsTopic ||
    state.webull.topic !== stateIdentity.webullTopic ||
    state.webull.discardedThroughSequence !== stateIdentity.webullDiscardedThroughSequence ||
    state.webull.mqttDiscardedThroughSequence !== stateIdentity.webullMqttDiscardedThroughSequence
  ) {
    return undefined
  }
  // Verify exact wrapper object identity across all compacted collections (structuredClone
  // deduplicates shared references within one IPC payload, while any post-compaction swap,
  // wrapper edit, or clear breaks identity and falls back cleanly to selectStreamingInputs).
  if (
    !sameMapArrayRefs(state.bars, stateIdentity.bars) ||
    !sameMapArrayRefs(state.quoteHistory, stateIdentity.quoteHistory) ||
    !sameMapArrayRefs(state.tradeHistory, stateIdentity.tradeHistory) ||
    !sameMapArrayRefs(state.features, stateIdentity.features) ||
    !sameMapArrayRefs(state.technicalFeatures, stateIdentity.technicalFeatures) ||
    !sameTaSignalsMapRefs(state.taSignals.symbols, stateIdentity.taSignals) ||
    !sameMapArrayRefs(state.webull.bars, stateIdentity.webullBars) ||
    !sameWebullMqttMapRefs(state.webull.mqtt, stateIdentity.webullMqtt)
  ) {
    return undefined
  }
  const controlStateDigest = preselectedControlStateDigest(state)
  if (
    controlStateDigest === undefined ||
    controlStateDigest !== stateIdentity.controlStateDigest ||
    !isDeepStrictEqual(state.sources.get(request.universeId), stateIdentity.source) ||
    !isDeepStrictEqual(cachedRequest, request)
  ) {
    return undefined
  }
  const observedAtMs = Date.parse(request.observedAt)
  const observedAtNanos = intradayInstantNanos(request.observedAt)
  if (
    !matchPrimaryEntries(state, selected, observedAtMs) ||
    !matchFeatureReceipts(state.features, selected.featureReceipts, observedAtMs) ||
    !matchFeatureReceipts(state.technicalFeatures, selected.technical?.features ?? [], observedAtMs) ||
    !matchTaSignalReceipts(state.taSignals.symbols, selected.taSignals, observedAtMs, observedAtNanos) ||
    !matchWebullReceipts(state, selected.webull, observedAtMs)
  ) {
    return undefined
  }
  return selected
}

const constructSnapshotMaterial = <P extends SnapshotProvenance>(
  state: StreamingProjection,
  request: IntradaySnapshotQuery,
  positions: readonly KafkaPartitionPosition[],
  provenance: P,
) =>
  Result.gen(function* () {
    const preselected = state.availabilityMode === 'observed' ? readPreselectedStreamingCut(state, request) : undefined
    const {
      symbols,
      entries,
      featureReceipts,
      barPublications,
      technical,
      taSignals,
      webull,
      bars,
      quotes,
      trades,
      availability,
      exclusions,
      excluded,
    } = preselected ?? (yield* selectStreamingInputs(state, request))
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
      ...(taSignals === undefined
        ? []
        : taSignals.records.map((record) => ({
            topic: taSignals.topic,
            partition: record.partition,
            offset: record.offset,
            sequence: record.sequence,
            availableAtMs: record.availableAtMs,
          }))),
      ...(webull?.captures ?? []).map(({ record, sequence, availableAtMs }) => ({
        ...record,
        sequence,
        availableAtMs,
      })),
      ...(webull?.mqtt?.captures ?? []).map(({ record, sequence, availableAtMs }) => ({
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
        ...(taSignals === undefined ? {} : { taSignals: structuredClone(taSignals) }),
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
    const trailing5s = computeTrailing5sTradeBuckets(state, request)
    return yield* ownSnapshot(
      { ...snapshot, [SimulatedVerifiedSnapshotTypeId]: true as const },
      {
        trailing5sTradeBuckets: trailing5s.buckets,
        trailing5sEvaluatedSymbols: trailing5s.evaluatedSymbols,
        pendingBarRevisions: computePendingBarRevisionAvailableAt(state, request),
      },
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
