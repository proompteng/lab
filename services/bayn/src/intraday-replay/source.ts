import { createHash } from 'node:crypto'
import { createGunzip } from 'node:zlib'
import { NodeStream } from '@effect/platform-node'
import {
  Array as Arr,
  Cause,
  Data,
  Effect,
  Exit,
  FileSystem,
  Option,
  Pull,
  Result,
  Schema,
  Semaphore,
  Stream,
} from 'effect'
import { canonicalHashV1Result, sha256 } from '../hash'
import { cryptoMarketProfile } from '../jev/markets'
import { ModeledAlphaWarmupSchema } from '../market-data/alpaca-history/modeled-alpha-warmup'
import {
  alpacaRestArrivalNormalization,
  alpacaRestReplayReceiptVersion,
  LegacyQuoteLotSizesSchema,
  matchesLegacyQuoteLotSizes,
} from '../market-data/alpaca-history/model'
import { MarketSourcesSchema, type MarketSource } from '../market-data/streaming/raw-events'
import { createMultiFrameZstdDecompress } from '../market-data/streaming/zstd-stream'
import type { IntradayQuote } from '../market-data/intraday/model'
import type { ObservedMarketValue } from '../market-data/streaming/projection'
import {
  HistoricalMarketArrivalSchema,
  advanceHistoricalMarketCursor,
  advanceHistoricalMarketCursorWithQuote,
  arrivalPosition,
  compareArrivalPositions,
  createHistoricalMarketCursor,
  isOriginalMarketArrival,
  type HistoricalMarketArrival,
  type HistoricalMarketCursor,
} from '../market-data/streaming/historical'
import {
  OriginalCaptureDeliverySchema,
  SimulatedSnapshotSourceSchema,
  type StreamingSnapshotEvidenceSchema,
} from '../market-data/streaming/evidence-schema'
import {
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  Sha256Schema,
  StrictNonEmptyStringSchema,
  SymbolSchema,
  UnsignedMicrosSchema,
  UtcInstantSchema,
  strictParseOptions,
} from '../schemas'
import { compareCodePoint } from '../compare'

const SourcePositionSchema = Schema.Struct({
  topic: StrictNonEmptyStringSchema,
  partition: NonNegativeIntegerSchema,
  startOffset: UnsignedMicrosSchema,
  endOffsetExclusive: UnsignedMicrosSchema,
})
const UnobservedArchivePartitionSchema = Schema.Struct({
  topic: StrictNonEmptyStringSchema,
  partition: NonNegativeIntegerSchema,
})
export const BacktestSourceManifestSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.backtest-source.v2'),
  encoding: Schema.Literals(['ndjson-gzip', 'ndjson-zstd']),
  transport: Schema.Literals(['captured-kafka', 'alpaca-rest', 'archive-reconstruction', 'original-capture']),
  dataSha256: Sha256Schema,
  recordCount: PositiveIntegerSchema,
  coverageStartMs: NonNegativeIntegerSchema,
  coverageEndMs: NonNegativeIntegerSchema,
  firstAvailableAtMs: NonNegativeIntegerSchema,
  lastAvailableAtMs: NonNegativeIntegerSchema,
  origin: StrictNonEmptyStringSchema,
  positions: Schema.Array(SourcePositionSchema).check(Schema.isMinLength(1)),
  archiveUnobservedPartitions: Schema.optionalKey(Schema.Array(UnobservedArchivePartitionSchema)),
  nativeVisiblePartitions: Schema.optionalKey(Schema.Array(UnobservedArchivePartitionSchema)),
  marketSources: MarketSourcesSchema,
  deliveryModel: SimulatedSnapshotSourceSchema.fields.deliveryModel,
  regeneratedFeaturesRecordedAtMs: Schema.optionalKey(NonNegativeIntegerSchema),
  regeneratedTechnicalFeaturesRecordedAtMs: Schema.optionalKey(NonNegativeIntegerSchema),
})
export type BacktestSourceManifest = typeof BacktestSourceManifestSchema.Type
export class ReplaySourceFailure extends Data.TaggedError('ReplaySourceFailure')<{
  readonly message: string
  readonly cause?: unknown
}> {}
const fail = (message: string, cause?: unknown) => new ReplaySourceFailure({ message, cause })
const partitionKey = (topic: string, partition: number) => `${topic}:${partition}`

type NativeCut = Pick<typeof StreamingSnapshotEvidenceSchema.Type, 'bootstrap' | 'positions' | 'sequence'>

const verifyNativeCut = (
  bounds: ReadonlyMap<string, typeof SourcePositionSchema.Type>,
  cursor: HistoricalMarketCursor,
  cut: NativeCut,
) => {
  if (cursor.projection.sequence !== cut.sequence) return false
  const starts = new Map(cut.bootstrap.partitions.map((p) => [partitionKey(p.topic, p.partition), p.startOffset]))
  const checked = new Set<string>()
  for (const position of cut.positions) {
    const key = partitionKey(position.topic, position.partition)
    const start = starts.get(key)
    if (checked.has(key) || start === undefined || bounds.get(key)?.startOffset !== start) return false
    checked.add(key)
    const supplied = cursor.suppliedOffsets.get(key)
    const next = supplied === undefined ? start : String(BigInt(supplied) + 1n)
    if (position.offset !== next) return false
  }
  return checked.size === starts.size && checked.size > 0
}

const CapturedKafkaSourceReceiptSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.replay-source-capture.v2'),
  capturedAt: UtcInstantSchema,
  origin: StrictNonEmptyStringSchema,
  coverageStartMs: NonNegativeIntegerSchema,
  coverageEndMs: NonNegativeIntegerSchema,
  marketSources: BacktestSourceManifestSchema.fields.marketSources,
  positions: BacktestSourceManifestSchema.fields.positions,
})

export const BacktestSourceReceiptSchema = Schema.Union([
  CapturedKafkaSourceReceiptSchema,
  Schema.Struct({
    schemaVersion: Schema.Literal('bayn.original-capture-replay-receipt.v2'),
    recordedAt: UtcInstantSchema,
    origin: StrictNonEmptyStringSchema,
    coverageStartMs: NonNegativeIntegerSchema,
    coverageEndMs: NonNegativeIntegerSchema,
    marketSources: BacktestSourceManifestSchema.fields.marketSources,
    positions: BacktestSourceManifestSchema.fields.positions,
    nativeVisiblePartitions: Schema.Array(UnobservedArchivePartitionSchema).check(Schema.isMinLength(1)),
    deliveryModel: OriginalCaptureDeliverySchema,
    sourceDataSha256: Sha256Schema,
  }),
  Schema.Struct({
    schemaVersion: Schema.Literal('bayn.archive-reconstruction-receipt.v2'),
    recordedAt: UtcInstantSchema,
    origin: StrictNonEmptyStringSchema,
    queryHashes: Schema.Array(Sha256Schema).check(Schema.isMinLength(1), Schema.isUnique()),
    archiveResponseHashes: Schema.Array(Sha256Schema).check(Schema.isMinLength(1), Schema.isUnique()),
    sourceDataSha256: Sha256Schema,
    normalization: Schema.Literal('bayn.archive-envelope-reconstruction.v1'),
    originalStreamAvailability: Schema.Literal('NOT_OBSERVED'),
    completeness: Schema.Literal('RETAINED_ROWS_ONLY'),
    emptyPartitions: Schema.Literal('NO_RETAINED_RECORDS_NOT_PROOF_OF_EMPTY_LOG'),
    archiveUnobservedPartitions: Schema.optionalKey(Schema.Array(UnobservedArchivePartitionSchema)),
    coverageStartMs: NonNegativeIntegerSchema,
    coverageEndMs: NonNegativeIntegerSchema,
    marketSources: BacktestSourceManifestSchema.fields.marketSources,
    positions: BacktestSourceManifestSchema.fields.positions,
  }),
  Schema.Struct({
    schemaVersion: Schema.Literal(alpacaRestReplayReceiptVersion),
    recordedAt: UtcInstantSchema,
    origin: StrictNonEmptyStringSchema,
    datasetId: Sha256Schema,
    acquiredSymbols: Schema.Array(SymbolSchema).check(Schema.isMinLength(1), Schema.isUnique()),
    unacquiredSymbols: Schema.Array(SymbolSchema).check(Schema.isUnique()),
    rawChunkHashes: Schema.Array(Sha256Schema).check(Schema.isMinLength(1), Schema.isUnique()),
    featureReceiptHash: Sha256Schema,
    sourceDataSha256: Sha256Schema,
    normalization: Schema.Literal(alpacaRestArrivalNormalization),
    legacyQuoteLotSizes: Schema.optionalKey(LegacyQuoteLotSizesSchema),
    modeledAlphaWarmup: Schema.optionalKey(ModeledAlphaWarmupSchema),
    coordinates: Schema.Literal('virtual-topic-partition-zero-offset-order'),
    originalStreamAvailability: Schema.Literal('NOT_OBSERVED'),
    coverageStartMs: NonNegativeIntegerSchema,
    coverageEndMs: NonNegativeIntegerSchema,
    marketSources: BacktestSourceManifestSchema.fields.marketSources,
    positions: BacktestSourceManifestSchema.fields.positions,
  }),
])

/** The expected hash is supplied by the capture authority, independently of the editable session manifest. */
export const validateBacktestSourceReceipt = (text: string, expectedHash: string) =>
  Result.gen(function* () {
    yield* Schema.decodeUnknownResult(Sha256Schema)(expectedHash)
    if (sha256(text) !== expectedHash)
      return yield* Result.fail(fail('Source capture bytes differ from the independently pinned capture hash'))
    const value = yield* Schema.decodeUnknownResult(
      Schema.fromJsonString(BacktestSourceReceiptSchema),
      strictParseOptions,
    )(text)
    if (
      value.coverageStartMs > value.coverageEndMs ||
      Date.parse(value.schemaVersion === 'bayn.replay-source-capture.v2' ? value.capturedAt : value.recordedAt) <
        value.coverageEndMs
    )
      return yield* Result.fail(fail('Source capture must observe the complete export interval'))
    if (
      value.schemaVersion === alpacaRestReplayReceiptVersion &&
      (value.acquiredSymbols.join(',') !== [...value.acquiredSymbols].sort().join(',') ||
        value.acquiredSymbols.some(
          (symbol) => !value.marketSources.some((source) => source.symbols.includes(symbol)),
        ) ||
        value.unacquiredSymbols.join(',') !==
          value.marketSources
            .flatMap((source) => source.symbols)
            .filter((symbol) => !value.acquiredSymbols.includes(symbol))
            .join(','))
    )
      return yield* Result.fail(
        fail('REST receipt must distinguish acquired symbols from unacquired strategy candidates'),
      )
    if (
      value.schemaVersion === alpacaRestReplayReceiptVersion &&
      !matchesLegacyQuoteLotSizes(value.coverageStartMs, value.acquiredSymbols, value.legacyQuoteLotSizes)
    )
      return yield* Result.fail(fail('REST receipt quote lot sizes must match the acquired symbols and covered dates'))
    return { value, contentHash: expectedHash }
  })
export type BacktestSourceReceipt = Result.Result.Success<ReturnType<typeof validateBacktestSourceReceipt>>

export const validateBacktestSourceCuts = (manifest: BacktestSourceManifest, capture: BacktestSourceReceipt) =>
  Result.gen(function* () {
    const expectedTransport =
      capture.value.schemaVersion === 'bayn.original-capture-replay-receipt.v2'
        ? 'original-capture'
        : capture.value.schemaVersion === 'bayn.replay-source-capture.v2'
          ? 'captured-kafka'
          : capture.value.schemaVersion === alpacaRestReplayReceiptVersion
            ? 'alpaca-rest'
            : 'archive-reconstruction'
    if (manifest.transport !== expectedTransport)
      return yield* Result.fail(fail('Source transport differs from its independently pinned receipt'))
    if (
      capture.value.schemaVersion === 'bayn.original-capture-replay-receipt.v2' &&
      ((yield* canonicalHashV1Result(manifest.deliveryModel)) !==
        (yield* canonicalHashV1Result(capture.value.deliveryModel)) ||
        (yield* canonicalHashV1Result(manifest.nativeVisiblePartitions)) !==
          (yield* canonicalHashV1Result(capture.value.nativeVisiblePartitions)) ||
        manifest.origin !== capture.value.origin ||
        manifest.recordCount !== capture.value.deliveryModel.finalConsumerSequence)
    )
      return yield* Result.fail(fail('Original source differs from its frozen capture interval provenance'))
    if (
      capture.value.schemaVersion !== 'bayn.replay-source-capture.v2' &&
      capture.value.sourceDataSha256 !== manifest.dataSha256
    )
      return yield* Result.fail(fail('Reconstructed replay bytes differ from the export receipt'))
    if (
      capture.value.schemaVersion === 'bayn.archive-reconstruction-receipt.v2' &&
      capture.value.origin !== manifest.origin
    )
      return yield* Result.fail(fail('Archive reconstruction origin differs from the receipt'))
    if (
      capture.value.schemaVersion === 'bayn.archive-reconstruction-receipt.v2' &&
      (yield* canonicalHashV1Result(manifest.archiveUnobservedPartitions ?? [])) !==
        (yield* canonicalHashV1Result(capture.value.archiveUnobservedPartitions ?? []))
    )
      return yield* Result.fail(fail('Unobserved archive partitions differ from the reconstruction receipt'))
    const cuts = (
      value: Pick<BacktestSourceManifest, 'coverageStartMs' | 'coverageEndMs' | 'marketSources' | 'positions'>,
    ) => ({
      coverageStartMs: value.coverageStartMs,
      coverageEndMs: value.coverageEndMs,
      marketSources: value.marketSources,
      positions: value.positions,
    })
    if ((yield* canonicalHashV1Result(cuts(manifest))) !== (yield* canonicalHashV1Result(cuts(capture.value))))
      return yield* Result.fail(fail('Source partition cuts differ from the independently pinned receipt'))
  })

const nativeCryptoSource = (source: MarketSource) =>
  source.universeId === cryptoMarketProfile.universeId &&
  source.universeSymbolHash === cryptoMarketProfile.universeSymbolHash &&
  source.symbols.join(',') === cryptoMarketProfile.universe.join(',') &&
  source.topics.bars === cryptoMarketProfile.sourceTopics.bars &&
  source.topics.quotes === cryptoMarketProfile.sourceTopics.quotes &&
  source.topics.trades === cryptoMarketProfile.sourceTopics.trades &&
  source.topics.features === cryptoMarketProfile.streamingInput.featureTopic &&
  source.topics.technicalFeatures === undefined &&
  source.topics.taSignals === undefined

/** The current Torghut capture profile matches the committed KafkaTopic topology, not observed records. */
export const backtestSourcePartitions = (manifest: BacktestSourceManifest) =>
  manifest.transport === 'original-capture'
    ? (manifest.nativeVisiblePartitions ?? [])
    : manifest.marketSources
        .flatMap((source) =>
          [...new Set(Object.values(source.topics))].flatMap((topic) =>
            Array.from(
              {
                length:
                  manifest.transport === 'alpaca-rest'
                    ? 1
                    : nativeCryptoSource(source)
                      ? 3
                      : topic === source.topics.quotes
                        ? 13
                        : (topic === source.topics.features &&
                              manifest.regeneratedFeaturesRecordedAtMs !== undefined) ||
                            (topic === source.topics.technicalFeatures &&
                              manifest.regeneratedTechnicalFeaturesRecordedAtMs !== undefined)
                          ? 1
                          : 3,
              },
              (_, partition) => ({ topic, partition }),
            ),
          ),
        )
        .sort((a, b) => compareCodePoint(a.topic, b.topic) || a.partition - b.partition)

export const validateBacktestSourceManifest = (input: unknown) =>
  Result.gen(function* () {
    const manifest = yield* Schema.decodeUnknownResult(BacktestSourceManifestSchema, strictParseOptions)(input)
    const original = manifest.transport === 'original-capture'
    if (
      original !== (manifest.deliveryModel.schemaVersion === 'bayn.original-capture-arrivals.v1') ||
      original !== (manifest.nativeVisiblePartitions !== undefined) ||
      (original &&
        (manifest.regeneratedFeaturesRecordedAtMs !== undefined ||
          manifest.regeneratedTechnicalFeaturesRecordedAtMs !== undefined))
    )
      return yield* Result.fail(fail('Original capture provenance cannot mix with legacy or regenerated delivery'))
    const topics = [...new Set(manifest.marketSources.flatMap((source) => Object.values(source.topics)))]
    if (
      manifest.marketSources.some(
        (source) =>
          new Set(Object.values(source.topics)).size !== Object.values(source.topics).length &&
          !nativeCryptoSource(source),
      )
    )
      return yield* Result.fail(fail('Raw and derived source topics must be distinct'))
    if (
      manifest.regeneratedTechnicalFeaturesRecordedAtMs !== undefined &&
      !manifest.marketSources.some((source) => source.topics.technicalFeatures !== undefined)
    )
      return yield* Result.fail(fail('Technical regeneration requires its bound source topic'))
    if (
      manifest.marketSources.length !== 1 &&
      (manifest.regeneratedFeaturesRecordedAtMs !== undefined ||
        manifest.regeneratedTechnicalFeaturesRecordedAtMs !== undefined)
    )
      return yield* Result.fail(fail('Regenerated sources require one explicitly bound market'))
    const expected = backtestSourcePartitions(manifest)
    if (
      original &&
      (expected.length === 0 ||
        new Set(expected.map(({ topic, partition }) => partitionKey(topic, partition))).size !== expected.length ||
        topics.some((topic) => !expected.some((position) => position.topic === topic)) ||
        expected.some((position) => !topics.includes(position.topic)))
    )
      return yield* Result.fail(
        fail('Original source inventory must account for every configured topic without duplicates'),
      )
    const unobserved = manifest.archiveUnobservedPartitions ?? []
    if (
      manifest.transport === 'archive-reconstruction' &&
      manifest.positions.some((position) => position.startOffset === position.endOffsetExclusive)
    )
      return yield* Result.fail(
        fail('No-record archive partitions must be declared unobserved, not assigned empty log offsets'),
      )
    if (manifest.transport !== 'archive-reconstruction' && manifest.archiveUnobservedPartitions !== undefined)
      return yield* Result.fail(fail('Only archive reconstruction can declare unobserved partitions'))
    const suppliedTopology = [...manifest.positions, ...unobserved].sort(
      (a, b) => compareCodePoint(a.topic, b.topic) || a.partition - b.partition,
    )
    if (
      suppliedTopology.length !== expected.length ||
      expected.some((partition, index) => {
        const supplied = suppliedTopology[index]
        return supplied?.topic !== partition.topic || supplied.partition !== partition.partition
      })
    )
      return yield* Result.fail(fail('Source cuts must include every partition in the declared source topology'))
    if (
      unobserved.some((partition, index) => {
        const previous = unobserved[index - 1]
        return (
          previous !== undefined &&
          (previous.topic > partition.topic ||
            (previous.topic === partition.topic && previous.partition >= partition.partition))
        )
      })
    )
      return yield* Result.fail(fail('Unobserved archive partition declarations must be unique and ordered'))
    if (
      manifest.positions.some((position, index) => {
        const previous = manifest.positions[index - 1]
        return (
          BigInt(position.startOffset) > BigInt(position.endOffsetExclusive) ||
          (previous !== undefined &&
            (previous.topic > position.topic ||
              (previous.topic === position.topic && previous.partition >= position.partition)))
        )
      })
    )
      return yield* Result.fail(
        fail('Source partition cuts must be ordered by topic then partition with nonnegative spans'),
      )
    return manifest
  })

const decodeArrival = Schema.decodeUnknownEffect(HistoricalMarketArrivalSchema, strictParseOptions)

const verifySourceFile = (snapshot: FileSystem.File, input: unknown, runId: string, capture: BacktestSourceReceipt) =>
  Effect.gen(function* () {
    const manifest = yield* Effect.fromResult(validateBacktestSourceManifest(input))
    yield* Effect.fromResult(validateBacktestSourceCuts(manifest, capture))
    const sourceManifestHash = yield* Effect.fromResult(canonicalHashV1Result(manifest))
    if (
      manifest.firstAvailableAtMs > manifest.lastAvailableAtMs ||
      manifest.coverageStartMs > manifest.firstAvailableAtMs ||
      manifest.coverageEndMs < manifest.lastAvailableAtMs
    )
      return yield* fail('Source availability bounds are reversed')
    const bounds = new Map(
      manifest.positions.map((position) => [
        partitionKey(position.topic, position.partition),
        { ...position, start: BigInt(position.startOffset), end: BigInt(position.endOffsetExclusive) },
      ]),
    )
    yield* snapshot.seek(0n, 'start')
    const source = {
      runId,
      sourceManifestHash,
      deliveryModel: manifest.deliveryModel,
      marketSources: manifest.marketSources,
      ...(manifest.regeneratedFeaturesRecordedAtMs === undefined
        ? {}
        : { regeneratedFeaturesRecordedAtMs: manifest.regeneratedFeaturesRecordedAtMs }),
      ...(manifest.regeneratedTechnicalFeaturesRecordedAtMs === undefined
        ? {}
        : { regeneratedTechnicalFeaturesRecordedAtMs: manifest.regeneratedTechnicalFeaturesRecordedAtMs }),
    }
    const newCursor = () =>
      Effect.fromResult(
        createHistoricalMarketCursor(runId, manifest.marketSources, manifest.regeneratedFeaturesRecordedAtMs, source),
      )
    const read = (initial?: HistoricalMarketCursor) => {
      const original = manifest.deliveryModel.schemaVersion === 'bayn.original-capture-arrivals.v1'
      let validationCursor = initial
      const digest = createHash('sha256')
      let count = 0
      let firstMs: number | undefined
      let last: HistoricalMarketArrival | undefined
      const offsets = new Map<string, bigint>()
      const stream = Stream.fromPull(
        Effect.succeed(
          snapshot
            .readAlloc(64 * 1024)
            .pipe(
              Effect.flatMap(Option.match({ onNone: () => Cause.done(), onSome: (chunk) => Effect.succeed([chunk]) })),
            ),
        ),
      ).pipe(
        Stream.tap((chunk) =>
          Effect.sync(() => {
            digest.update(chunk)
          }),
        ),
        NodeStream.pipeThroughDuplex({
          evaluate: () => (manifest.encoding === 'ndjson-zstd' ? createMultiFrameZstdDecompress() : createGunzip()),
          onError: (cause) => fail('Invalid compressed backtest source', cause),
        }),
        Stream.decodeText({ encoding: 'utf-8' }),
        Stream.splitLines,
        // Decode one bounded stream chunk at a time. The replay clock still publishes each arrival separately.
        Stream.mapArrayEffect((lines) =>
          Effect.gen(function* () {
            const events: HistoricalMarketArrival[] = []
            for (const line of lines) {
              const json = yield* Effect.try({
                try: (): unknown => JSON.parse(line),
                catch: (cause) => fail('Invalid arrival JSON', cause),
              })
              const event = yield* decodeArrival(json)
              if ('receipt' in event && (!original || !isOriginalMarketArrival(event)))
                return yield* fail('Original receipt export requires a separately qualified capture manifest')
              if (original) {
                if (!isOriginalMarketArrival(event))
                  return yield* fail('Original capture cannot contain legacy arrival records')
                if (event.receipt.tombstone || event.receipt.reason === 'assignment-invalidated')
                  return yield* fail('Original replay source includes termination of its native consumer epoch')
                // During replay the consumer projects each event at its visibility boundary.
                if (validationCursor !== undefined)
                  validationCursor = yield* Effect.fromResult(advanceHistoricalMarketCursor(validationCursor, event))
              }
              const key = partitionKey(event.record.topic, event.record.partition)
              const bound = bounds.get(key)
              const offset = BigInt(event.record.offset)
              const previous = offsets.get(key)
              if (bound === undefined || offset < bound.start || offset >= bound.end)
                return yield* fail('Arrival is outside frozen source partition bounds')
              if (!original && previous === undefined && offset !== bound.start)
                return yield* fail('Source omits the first data record of a declared partition cut')
              // Archive envelopes retain original coordinates, not every record in the underlying Kafka log.
              // The separately hashed reconstruction receipt explicitly limits completeness to retained rows.
              if (
                manifest.transport !== 'archive-reconstruction' &&
                !original &&
                previous !== undefined &&
                offset !== previous + 1n
              )
                return yield* fail('Source partition cuts must contain every consecutive source offset')
              if (
                (last !== undefined && compareArrivalPositions(arrivalPosition(last), arrivalPosition(event)) > 0) ||
                (previous !== undefined && (original ? offset < previous : offset <= previous))
              )
                return yield* fail('Source arrivals reverse time or repeat/reverse a source coordinate')
              count++
              firstMs ??= event.availableAtMs
              last = event
              offsets.set(key, offset)
              events.push(event)
            }
            if (!Arr.isArrayNonEmpty(events)) return yield* fail('Empty replay chunk')
            return events
          }),
        ),
      )
      const verify = Effect.suspend(() =>
        count !== manifest.recordCount ||
        firstMs !== manifest.firstAvailableAtMs ||
        last?.availableAtMs !== manifest.lastAvailableAtMs ||
        (!original &&
          manifest.positions.some((bound) =>
            bound.startOffset === bound.endOffsetExclusive
              ? offsets.has(partitionKey(bound.topic, bound.partition))
              : offsets.get(partitionKey(bound.topic, bound.partition)) !== BigInt(bound.endOffsetExclusive) - 1n,
          )) ||
        digest.digest('hex') !== manifest.dataSha256
          ? Effect.fail(fail('Source bytes, record count, or availability bounds differ from the frozen manifest'))
          : Effect.void,
      )
      return { stream, verify }
    }
    const preflight = read(yield* newCursor())
    yield* Stream.runDrain(preflight.stream).pipe(
      Effect.andThen(preflight.verify),
      Effect.withSpan('bayn.backtest.source-preflight'),
    )
    // All readers share one unlinked file descriptor and must have exclusive use of its offset.
    let inUse = false
    const reserve = Effect.suspend(() => {
      if (inUse) return Effect.fail(fail('Replay snapshot already has a reader'))
      inUse = true
      return Effect.void
    })
    const release = () => {
      inUse = false
    }
    return { manifest, source, bounds, snapshot, newCursor, read, reserve, release }
  })

export const verifyExportedSource = (
  path: string,
  input: BacktestSourceManifest,
  runId: string,
  capture: BacktestSourceReceipt,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const file = yield* fs.open(path, { flag: 'r' })
    yield* verifySourceFile(file, input, runId, capture)
  }).pipe(Effect.mapError((cause) => fail('Cannot verify exported replay source', cause)))

const verifyBacktestSource = (path: string, input: unknown, runId: string, capture: BacktestSourceReceipt) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    // Replay needs an unlinked snapshot so the caller cannot replace the bytes between verification and execution.
    const snapshotPath = yield* fs.makeTempFileScoped({ prefix: 'bayn-replay-source-' })
    const snapshot = yield* fs.open(snapshotPath, { flag: 'r+' })
    yield* fs.remove(snapshotPath)
    yield* Stream.runForEach(fs.stream(path), (chunk) => snapshot.writeAll(chunk))
    return yield* verifySourceFile(snapshot, input, runId, capture)
  }).pipe(Effect.mapError((cause) => fail('Cannot verify retained replay source', cause)))

const openReplay = (tape: Effect.Success<ReturnType<typeof verifyBacktestSource>>) =>
  Effect.gen(function* () {
    const { manifest, source, bounds } = tape
    let advanceFailure: ReplaySourceFailure | undefined
    yield* Effect.acquireRelease(tape.reserve, () =>
      Effect.sync(() => {
        advanceFailure = fail('Replay reader is closed')
        tape.release()
      }),
    )
    yield* tape.snapshot.seek(0n, 'start')
    let cursor: HistoricalMarketCursor = yield* tape.newCursor()
    const replay = tape.read()
    const pull = yield* Stream.toPull(replay.stream)
    const pending: HistoricalMarketArrival[] = []
    let pendingIndex = 0
    let ended = false
    let advancedToMs = 0
    let arrivalRevision = 0
    let brokerObserver:
      | ((atMs: number, quote: ObservedMarketValue<IntradayQuote> | null) => Effect.Effect<void, ReplaySourceFailure>)
      | undefined
    const permit = yield* Semaphore.make(1)
    const peek = (ahead = 0) =>
      Effect.gen(function* () {
        while (pendingIndex + ahead >= pending.length && !ended) {
          const chunk = yield* pull.pipe(Pull.catchDone(() => Effect.void))
          if (chunk === undefined) {
            ended = true
            yield* replay.verify
          } else {
            if (pendingIndex > 0) {
              pending.splice(0, pendingIndex)
              pendingIndex = 0
            }
            pending.push(...chunk)
          }
        }
        return pending[pendingIndex + ahead]
      })
    const peekNext = peek()
    const advanceTo = (
      atMs: number,
      publishBroker: boolean,
      readSource: <E>(work: Effect.Effect<void, E>) => Effect.Effect<void, E | ReplaySourceFailure>,
      cut?: NativeCut,
      inferenceCompletedAtMs?: number,
      onVisibleArrival?: (arrival: HistoricalMarketArrival, current: HistoricalMarketCursor) => void,
    ) =>
      permit.withPermit(
        Effect.gen(function* () {
          if (advanceFailure !== undefined) return yield* advanceFailure
          if (!Number.isSafeInteger(atMs) || atMs < advancedToMs)
            return yield* fail('Source clock cannot move backwards')
          if (cut !== undefined) {
            const delivery = manifest.deliveryModel
            if (
              manifest.transport !== 'original-capture' ||
              delivery.schemaVersion !== 'bayn.original-capture-arrivals.v1' ||
              delivery.consumerEpoch !== cut.bootstrap.epoch ||
              cut.sequence < cursor.projection.sequence ||
              brokerObserver !== undefined
            )
              return yield* fail('Native cut requires its original epoch and an unpassed replay frontier')
          }
          if (
            inferenceCompletedAtMs !== undefined &&
            (!Number.isSafeInteger(inferenceCompletedAtMs) || inferenceCompletedAtMs < atMs)
          )
            return yield* fail('Benchmark inference completion precedes its market observation')
          const next = pending[pendingIndex]
          const beforeCut = () => cut === undefined || cursor.projection.sequence < cut.sequence
          const consumesSource = beforeCut() && (next === undefined ? !ended : next.availableAtMs <= atMs)
          const consume = Effect.gen(function* () {
            while (beforeCut()) {
              const next = pending[pendingIndex] ?? (yield* peekNext)
              if (next === undefined || next.availableAtMs > atMs) break
              const advanced = yield* Effect.fromResult(advanceHistoricalMarketCursorWithQuote(cursor, next))
              cursor = advanced.cursor
              pendingIndex++
              arrivalRevision++
              if (publishBroker && brokerObserver !== undefined) {
                yield* brokerObserver(next.availableAtMs, advanced.acceptedQuote)
              }
              if (onVisibleArrival !== undefined) onVisibleArrival(next, cursor)
            }
          })
          // Empty time advances do no fixture I/O. Broker deadline work still runs on the measured clock.
          yield* consumesSource ? readSource(consume) : consume
          let frontier = cursor
          if (cut !== undefined && inferenceCompletedAtMs !== undefined) {
            // The recorded worker frontier can advance after the query's observation time.
            // Verify that frontier without making its later arrivals visible to the comparator or subsequent reads.
            for (let ahead = 0; frontier.projection.sequence < cut.sequence; ahead++) {
              const next = yield* peek(ahead)
              if (next === undefined || next.availableAtMs >= inferenceCompletedAtMs) break
              frontier = yield* Effect.fromResult(advanceHistoricalMarketCursor(frontier, next))
            }
          }
          if (cut !== undefined && !verifyNativeCut(bounds, frontier, cut))
            return yield* fail(
              'Original arrivals do not reproduce the native projection sequence and partition offsets',
            )
          if (publishBroker && brokerObserver !== undefined) yield* brokerObserver(atMs, null)
          advancedToMs = atMs
          return frontier
        }).pipe(
          Effect.mapError((cause) => fail('Replay source or broker observation failed', cause)),
          Effect.onExit((exit) =>
            Exit.isSuccess(exit)
              ? Effect.void
              : Effect.sync(() => {
                  advanceFailure = fail(
                    'Replay advancement did not complete; restore source and broker together',
                    Cause.squash(exit.cause),
                  )
                }),
          ),
        ),
      )
    return {
      manifest,
      source,
      cursor: Effect.sync(() => cursor),
      // The prevalidated file supplies only the next arrival time here; values remain unpublished until advanceTo.
      nextAvailableAtMs: permit.withPermit(
        Effect.suspend(() =>
          advanceFailure === undefined
            ? peekNext.pipe(Effect.map((arrival) => arrival?.availableAtMs ?? null))
            : Effect.fail(advanceFailure),
        ),
      ),
      sourceRevision: Effect.sync(() => arrivalRevision),
      advanceTo: (atMs: number, readSource: Parameters<typeof advanceTo>[2]) =>
        advanceTo(atMs, true, readSource).pipe(Effect.asVoid),
      advanceToNativeCut: (atMs: number, cut: NativeCut) =>
        advanceTo(atMs, false, (work) => work, cut).pipe(Effect.asVoid),
      advanceToBenchmarkCut: (
        atMs: number,
        cut: NativeCut,
        inferenceCompletedAtMs: number,
        onVisibleArrival?: (arrival: HistoricalMarketArrival, current: HistoricalMarketCursor) => void,
      ) => advanceTo(atMs, false, (work) => work, cut, inferenceCompletedAtMs, onVisibleArrival),
      observeBroker: (observer: NonNullable<typeof brokerObserver>) =>
        Effect.acquireRelease(
          Effect.gen(function* () {
            if (brokerObserver !== undefined) return yield* fail('Replay source already has its broker observer')
            brokerObserver = observer
          }),
          () =>
            Effect.sync(() => {
              brokerObserver = undefined
            }),
        ),
      finish: Effect.suspend(() =>
        advanceTo(Math.max(manifest.lastAvailableAtMs, advancedToMs), false, (work) => work),
      ).pipe(
        Effect.andThen(
          Effect.suspend(() => (ended ? Effect.void : Effect.fail(fail('Source was not fully consumed')))),
        ),
        Effect.withSpan('bayn.backtest.source-tail'),
      ),
    }
  }).pipe(Effect.mapError((cause) => fail('Cannot open or advance retained replay source', cause)))

/** Verify the entire snapshot once. Each policy opens a scoped replay with a fresh cursor. */
export const prepareBacktestSource = (path: string, input: unknown, runId: string, capture: BacktestSourceReceipt) =>
  Effect.map(verifyBacktestSource(path, input, runId, capture), (tape) => ({ open: openReplay(tape) }))

export const openBacktestSource = (path: string, input: unknown, runId: string, capture: BacktestSourceReceipt) =>
  Effect.flatMap(verifyBacktestSource(path, input, runId, capture), openReplay)
