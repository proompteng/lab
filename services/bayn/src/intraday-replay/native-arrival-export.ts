import { createHash } from 'node:crypto'
import { constants as zlibConstants, gzipSync, zstdCompressSync } from 'node:zlib'
import { DateTime, Effect, FileSystem, Path, Schema, Stream } from 'effect'

import { canonicalHashV1Result, sha256 } from '../hash'
import {
  decodeNativeArrivalChunk,
  decompressNativeArrivalChunkBytes,
  nativeArrivalCaptureId,
  nativeArrivalZstdCompressionLevel,
  NativeArrivalEpochSchema,
  type NativeArrivalChunk,
  type NativeArrivalChunkHeader,
  type NativeArrivalEpoch,
} from '../market-data/streaming/native-arrival'
import { NonNegativeIntegerSchema, Sha256Schema } from '../schemas'
import {
  verifyExportedSource,
  ReplaySourceFailure,
  validateBacktestSourceManifest,
  validateBacktestSourceReceipt,
} from './source'

export const NativeArrivalExportManifestSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.native-arrival-export.v1'),
  epoch: NativeArrivalEpochSchema,
  throughOrdinal: NonNegativeIntegerSchema,
  finalChunkHash: Sha256Schema,
  dataSha256: Sha256Schema,
})

type ExportStreamEncoding = 'ndjson-gzip' | 'ndjson-zstd'

const chunkStreamEncoding = (header: NativeArrivalChunkHeader): ExportStreamEncoding =>
  header.schemaVersion === 'bayn.native-arrival-chunk.v2' ? 'ndjson-zstd' : 'ndjson-gzip'

const arrivalsFileNameForEncoding = (encoding: ExportStreamEncoding): 'arrivals.ndjson.gz' | 'arrivals.ndjson.zst' =>
  encoding === 'ndjson-zstd' ? 'arrivals.ndjson.zst' : 'arrivals.ndjson.gz'

/** Export one immutable consumer prefix. Never filter markets, reset sequence numbers or stitch epochs. */
export const exportNativeArrivalPrefix = <E, R>(input: {
  readonly epoch: NativeArrivalEpoch
  readonly throughOrdinal: number
  readonly chunks: Stream.Stream<NativeArrivalChunk, E, R>
  readonly outputPath: string
}) =>
  Effect.gen(function* () {
    const { epoch, outputPath } = input
    const throughOrdinal = yield* Schema.decodeUnknownEffect(NonNegativeIntegerSchema)(input.throughOrdinal)
    if (
      (yield* Effect.fromResult(nativeArrivalCaptureId(epoch.build, epoch.bootstrap, epoch.sources))) !==
      epoch.captureId
    )
      return yield* new ReplaySourceFailure({ message: 'Export epoch identity differs' })
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(outputPath, { mode: 0o700 })
    const digest = createHash('sha256')
    const positions = new Map(
      epoch.bootstrap.partitions.map(({ topic, partition, startOffset }) => [
        `${topic}:${partition}`,
        { topic, partition, startOffset, endOffsetExclusive: startOffset },
      ]),
    )
    let encoding: ExportStreamEncoding | undefined
    let arrivalsFile: 'arrivals.ndjson.gz' | 'arrivals.ndjson.zst' | undefined
    let arrivalsPath: string | undefined
    let file: FileSystem.File | undefined
    let previous: Pick<NativeArrivalChunk, 'header' | 'contentHash'> | undefined
    let firstAvailableAtMs: number | undefined
    yield* Stream.runForEach(input.chunks, (chunk) =>
      Effect.gen(function* () {
        if (!(chunk.compressed instanceof Uint8Array))
          return yield* new ReplaySourceFailure({ message: 'Export chunk compressed bytes are invalid' })
        const header = { ...chunk.header }
        const { contentHash } = chunk
        const compressed = new Uint8Array(chunk.compressed)
        if (
          header.captureId !== epoch.captureId ||
          header.ordinal !== (previous?.header.ordinal ?? -1) + 1 ||
          header.ordinal > throughOrdinal ||
          header.previousHash !== (previous?.contentHash ?? null) ||
          header.firstConsumerSequence !== (previous?.header.lastConsumerSequence ?? 0) + 1 ||
          header.firstAvailableAtMs < (previous?.header.lastAvailableAtMs ?? 0)
        )
          return yield* new ReplaySourceFailure({ message: 'Export chunks are not one complete ordered prefix' })
        const records = yield* Effect.fromResult(decodeNativeArrivalChunk({ header, contentHash, compressed }, epoch))
        for (const record of records) {
          const position = positions.get(`${record.record.topic}:${record.record.partition}`)
          if (record.receipt.consumerEpoch !== epoch.bootstrap.epoch || position === undefined)
            return yield* new ReplaySourceFailure({
              message: 'Export record is outside the original consumer inventory',
            })
          if (BigInt(record.record.offset) < BigInt(position.startOffset))
            return yield* new ReplaySourceFailure({ message: 'Export record precedes the original bootstrap offset' })
          position.endOffsetExclusive = String(BigInt(record.record.offset) + 1n)
        }
        const sourceEncoding = chunkStreamEncoding(header)
        if (encoding === undefined) {
          encoding = sourceEncoding
          arrivalsFile = arrivalsFileNameForEncoding(encoding)
          arrivalsPath = path.join(outputPath, arrivalsFile)
          file = yield* fs.open(arrivalsPath, { flag: 'wx', mode: 0o600 })
        }
        // Homogeneous epochs preserve the journal's exact compressed gzip members / RFC 8878 zstd frames.
        // If a mixed v1+v2 epoch is ever encountered, transcode the verified NDJSON bytes cleanly into the stream codec.
        let encodedBytes: Uint8Array = compressed
        if (sourceEncoding !== encoding) {
          const rawNdjson = yield* Effect.fromResult(decompressNativeArrivalChunkBytes(header, compressed))
          encodedBytes = yield* Effect.try({
            try: () =>
              encoding === 'ndjson-zstd'
                ? zstdCompressSync(rawNdjson, {
                    params: { [zlibConstants.ZSTD_c_compressionLevel]: nativeArrivalZstdCompressionLevel },
                  })
                : gzipSync(rawNdjson, { level: 6 }),
            catch: (cause) => new ReplaySourceFailure({ message: 'Export chunk transcoding failed', cause }),
          })
        }
        if (file === undefined) return yield* new ReplaySourceFailure({ message: 'Export output file was not opened' })
        digest.update(encodedBytes)
        yield* file.writeAll(encodedBytes)
        firstAvailableAtMs ??= header.firstAvailableAtMs
        previous = { header, contentHash }
      }),
    )
    if (
      previous === undefined ||
      previous.header.ordinal !== throughOrdinal ||
      firstAvailableAtMs === undefined ||
      file === undefined ||
      encoding === undefined ||
      arrivalsFile === undefined ||
      arrivalsPath === undefined
    )
      return yield* new ReplaySourceFailure({ message: 'Export ended before the pinned final chunk' })
    yield* file.sync
    const final = previous
    const dataSha256 = digest.digest('hex')
    const inventory = [...positions.values()].sort((a, b) =>
      a.topic < b.topic ? -1 : a.topic > b.topic ? 1 : a.partition - b.partition,
    )
    const exportManifest: typeof NativeArrivalExportManifestSchema.Type = {
      schemaVersion: 'bayn.native-arrival-export.v1',
      epoch,
      throughOrdinal,
      finalChunkHash: final.contentHash,
      dataSha256,
    }
    const exportManifestHash = yield* Effect.fromResult(canonicalHashV1Result(exportManifest))
    const interval = {
      schemaVersion: 'bayn.native-arrival-export-interval.v1',
      exportManifestHash,
      firstConsumerSequence: 1,
      finalConsumerSequence: final.header.lastConsumerSequence,
      firstAvailableAtMs,
      lastAvailableAtMs: final.header.lastAvailableAtMs,
      positions: inventory,
    }
    const deliveryModel = {
      schemaVersion: 'bayn.original-capture-arrivals.v1',
      description: 'Complete original consumer prefix, including every captured market and disposition.',
      tieBreak: 'availability-receipt-sequence',
      captureId: epoch.captureId,
      consumerEpoch: epoch.bootstrap.epoch,
      exportManifestHash,
      intervalReceiptHash: yield* Effect.fromResult(canonicalHashV1Result(interval)),
      finalConsumerSequence: final.header.lastConsumerSequence,
    } as const
    const source = yield* Effect.fromResult(
      validateBacktestSourceManifest({
        schemaVersion: 'bayn.backtest-source.v2',
        encoding,
        transport: 'original-capture',
        dataSha256,
        recordCount: final.header.lastConsumerSequence,
        coverageStartMs: firstAvailableAtMs,
        coverageEndMs: final.header.lastAvailableAtMs,
        firstAvailableAtMs,
        lastAvailableAtMs: final.header.lastAvailableAtMs,
        origin: `bayn-native-arrival:${epoch.captureId}`,
        positions: inventory,
        nativeVisiblePartitions: inventory.map(({ topic, partition }) => ({ topic, partition })),
        marketSources: epoch.sources,
        deliveryModel,
      }),
    )
    const receiptText =
      JSON.stringify({
        schemaVersion: 'bayn.original-capture-replay-receipt.v2',
        recordedAt: DateTime.formatIso(yield* DateTime.now),
        origin: source.origin,
        coverageStartMs: source.coverageStartMs,
        coverageEndMs: source.coverageEndMs,
        marketSources: source.marketSources,
        positions: source.positions,
        nativeVisiblePartitions: source.nativeVisiblePartitions,
        deliveryModel,
        sourceDataSha256: dataSha256,
      }) + '\n'
    const sourceReceiptSha256 = sha256(receiptText)
    const receipt = yield* Effect.fromResult(validateBacktestSourceReceipt(receiptText, sourceReceiptSha256))
    // Use the controls' real whole-file reader, including raw bytes, reducer dispositions and sequence checks.
    yield* verifyExportedSource(arrivalsPath, source, exportManifestHash, receipt)
    for (const [name, value] of [
      ['export-manifest.json', exportManifest],
      ['interval-receipt.json', interval],
      ['source.json', source],
    ] as const)
      yield* fs.writeFileString(path.join(outputPath, name), JSON.stringify(value, null, 2) + '\n', {
        flag: 'wx',
        mode: 0o600,
      })
    // Publish the usable receipt last. Failed and interrupted exports cannot masquerade as complete sources.
    const pendingReceipt = path.join(outputPath, 'source-receipt.json.pending')
    const receiptFile = yield* fs.open(pendingReceipt, { flag: 'wx', mode: 0o600 })
    yield* receiptFile.writeAll(new TextEncoder().encode(receiptText))
    yield* receiptFile.sync
    yield* fs.rename(pendingReceipt, path.join(outputPath, 'source-receipt.json'))
    return {
      outputPath,
      encoding,
      arrivalsFile,
      captureId: epoch.captureId,
      throughOrdinal,
      finalChunkHash: final.contentHash,
      recordCount: source.recordCount,
      firstAvailableAtMs,
      lastAvailableAtMs: source.lastAvailableAtMs,
      dataSha256,
      sourceReceiptSha256,
      exportManifestHash,
    }
  }).pipe(Effect.scoped)
