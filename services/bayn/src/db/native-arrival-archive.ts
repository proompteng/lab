import { createHash } from 'node:crypto'
import type { PgClient } from '@effect/sql-pg'
import { Config, Data, DateTime, Effect, Option, Redacted, Schema, Stream } from 'effect'

import { canonicalHashV1Result, sha256 } from '../hash'
import { NativeArrivalExportManifestSchema } from '../intraday-replay/native-arrival-export'
import {
  validateBacktestSourceCuts,
  validateBacktestSourceManifest,
  validateBacktestSourceReceipt,
  type BacktestSourceManifest,
  type BacktestSourceReceipt,
} from '../intraday-replay/source'
import {
  advanceHistoricalMarketCursor,
  arrivalPosition,
  compareArrivalPositions,
  createHistoricalMarketCursor,
  type HistoricalMarketArrival,
  type HistoricalMarketCursor,
} from '../market-data/streaming/historical'
import {
  decodeNativeArrivalChunk,
  NativeArrivalChunkHeaderSchema,
  type NativeArrivalChunk,
  type NativeArrivalChunkHeader,
  type NativeArrivalEpoch,
} from '../market-data/streaming/native-arrival'
import {
  DigitsSchema,
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  Sha256Schema,
  StrictNonEmptyStringSchema,
  strictParseOptions,
} from '../schemas'
import { createS3SigV4Client, parseS3Uri, S3SigV4Error, type S3SigV4Client } from '../storage/s3-sigv4'
import { readNativeArrivalEpoch, streamNativeArrivalChunkPage } from './native-arrival-postgres'

export const DEFAULT_NATIVE_ARRIVAL_ARCHIVE_MIN_AGE_DAYS = 14
export const DEFAULT_QUALIFICATION_PROTECTION_GRACE_DAYS = 7
export const DEFAULT_NATIVE_ARRIVAL_ARCHIVE_KEY_PREFIX = 'native-arrival/v1'
export const DEFAULT_NATIVE_ARRIVAL_PURGE_BATCH_SIZE = 256
const MAX_NATIVE_ARRIVAL_PURGE_BATCH_SIZE = 4_096
const MAX_RECEIPT_DOWNLOAD_BYTES = 1024 * 1024
const MAX_INDEX_BYTES = 32 * 1024 * 1024
const DAY_MS = 86_400_000

export class NativeArrivalArchiveError extends Data.TaggedError('NativeArrivalArchiveError')<{
  readonly message: string
  readonly captureId?: string | undefined
  readonly cause?: unknown
}> {}

export const NativeArrivalArchiveReceiptSchema = Schema.Struct({
  captureId: Sha256Schema,
  schemaVersion: Schema.Literal('bayn.native-arrival-archive.v1'),
  chunkSchemaVersion: Schema.Literals(['bayn.native-arrival-chunk.v1', 'bayn.native-arrival-chunk.v2']),
  throughOrdinal: NonNegativeIntegerSchema,
  finalChunkHash: Sha256Schema,
  dataS3Uri: StrictNonEmptyStringSchema,
  dataSha256: Sha256Schema,
  dataBytes: PositiveIntegerSchema,
  manifestS3Uri: StrictNonEmptyStringSchema,
  manifestSha256: Sha256Schema,
  sourceReceiptS3Uri: StrictNonEmptyStringSchema,
  sourceReceiptSha256: Sha256Schema,
  verifiedAt: StrictNonEmptyStringSchema,
  recordedAt: StrictNonEmptyStringSchema,
})
export type NativeArrivalArchiveReceipt = typeof NativeArrivalArchiveReceiptSchema.Type

export interface ArchivableNativeArrivalEpoch {
  readonly captureId: string
  readonly endStatus: 'STOPPED' | 'INCOMPLETE'
  readonly endRecordedAt: string
  readonly durableConsumerSequence: number
  readonly lastChunkHash: string
  readonly throughOrdinal: number
  readonly chunkCount: number
  readonly alreadyArchived: boolean
}

export interface ListArchivableSealedNativeArrivalEpochsOptions {
  readonly captureId?: string | undefined
  readonly minAgeDays?: number | undefined
  readonly qualificationGraceDays?: number | undefined
  readonly includeArchived?: boolean | undefined
  readonly limit?: number | undefined
  readonly now?: DateTime.Utc | undefined
}

export interface ArchiveSealedNativeArrivalEpochInput {
  readonly captureId: string
  readonly keyPrefix?: string | undefined
  readonly qualificationGraceDays?: number | undefined
  readonly now?: DateTime.Utc | undefined
}

export type ArchiveSealedNativeArrivalEpochResult =
  | {
      readonly status: 'already-archived'
      readonly receipt: NativeArrivalArchiveReceipt
    }
  | {
      readonly status: 'archived'
      readonly receipt: NativeArrivalArchiveReceipt
      readonly arrivalsFile: 'arrivals.ndjson.gz' | 'arrivals.ndjson.zst'
      readonly recordCount: number
      readonly exportManifestHash: string
    }

export interface PurgeArchivedNativeArrivalChunksInput {
  readonly captureId: string
  readonly batchSize?: number | undefined
  readonly qualificationGraceDays?: number | undefined
  readonly now?: DateTime.Utc | undefined
}

export interface PurgeArchivedNativeArrivalChunksResult {
  readonly captureId: string
  readonly throughOrdinal: number
  readonly deletedChunks: number
  readonly batches: number
  readonly readbackRechecked: boolean
}

const ArchiveRowSchema = Schema.Struct({
  captureId: Sha256Schema,
  schemaVersion: Schema.Literal('bayn.native-arrival-archive.v1'),
  chunkSchemaVersion: Schema.Literals(['bayn.native-arrival-chunk.v1', 'bayn.native-arrival-chunk.v2']),
  throughOrdinal: DigitsSchema,
  finalChunkHash: Sha256Schema,
  dataS3Uri: StrictNonEmptyStringSchema,
  dataSha256: Sha256Schema,
  dataBytes: DigitsSchema,
  manifestS3Uri: StrictNonEmptyStringSchema,
  manifestSha256: Sha256Schema,
  sourceReceiptS3Uri: StrictNonEmptyStringSchema,
  sourceReceiptSha256: Sha256Schema,
  verifiedAt: StrictNonEmptyStringSchema,
  recordedAt: StrictNonEmptyStringSchema,
})

const EligibleEpochRowSchema = Schema.Struct({
  captureId: Sha256Schema,
  endStatus: Schema.Literals(['STOPPED', 'INCOMPLETE']),
  endRecordedAt: StrictNonEmptyStringSchema,
  durableConsumerSequence: DigitsSchema,
  lastChunkHash: Sha256Schema,
  throughOrdinal: DigitsSchema,
  chunkCount: DigitsSchema,
  alreadyArchived: Schema.Boolean,
})

const SealedEndRowSchema = Schema.Struct({
  captureId: Sha256Schema,
  endStatus: Schema.Literals(['STOPPED', 'INCOMPLETE']),
  durableConsumerSequence: DigitsSchema,
  lastChunkHash: Schema.NullOr(Sha256Schema),
})

const FinalChunkRowSchema = Schema.Struct({
  ordinal: DigitsSchema,
  contentHash: Sha256Schema,
  header: Schema.String,
})

const ProtectionFlagRowSchema = Schema.Tuple([Schema.Struct({ protected: Schema.Boolean })])
const DeletedCountRowSchema = Schema.Tuple([Schema.Struct({ deletedCount: NonNegativeIntegerSchema })])

type ArchiveStreamEncoding = 'ndjson-gzip' | 'ndjson-zstd'

const archiveChunkEncoding = (header: NativeArrivalChunkHeader): ArchiveStreamEncoding =>
  header.schemaVersion === 'bayn.native-arrival-chunk.v2' ? 'ndjson-zstd' : 'ndjson-gzip'

const archiveFileNameForEncoding = (encoding: ArchiveStreamEncoding): 'arrivals.ndjson.gz' | 'arrivals.ndjson.zst' =>
  encoding === 'ndjson-zstd' ? 'arrivals.ndjson.zst' : 'arrivals.ndjson.gz'

const partitionKey = (topic: string, partition: number): string => `${topic}:${partition}`

const archiveFailure = (message: string, captureId?: string, cause?: unknown) =>
  new NativeArrivalArchiveError({ message, captureId, cause })

const decodeSafeIntegerDigits = (raw: string, label: string, captureId?: string) =>
  Effect.gen(function* () {
    const parsed = Number(raw)
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      return yield* archiveFailure(`Invalid non-negative integer for ${label}: ${raw}`, captureId)
    }
    return parsed
  })

const decodeArchiveReceiptRow = (row: typeof ArchiveRowSchema.Type) =>
  Effect.gen(function* () {
    const throughOrdinal = yield* decodeSafeIntegerDigits(row.throughOrdinal, 'through_ordinal', row.captureId)
    const dataBytes = yield* decodeSafeIntegerDigits(row.dataBytes, 'data_bytes', row.captureId)
    if (dataBytes <= 0) {
      return yield* archiveFailure('Archive receipt data_bytes must be positive', row.captureId)
    }
    return yield* Schema.decodeUnknownEffect(
      NativeArrivalArchiveReceiptSchema,
      strictParseOptions,
    )({
      ...row,
      throughOrdinal,
      dataBytes,
    }).pipe(
      Effect.mapError((cause) =>
        archiveFailure('Stored archive receipt failed schema validation', row.captureId, cause),
      ),
    )
  })

const subtractDaysIso = (now: DateTime.Utc, days: number): string =>
  DateTime.formatIso(DateTime.makeUnsafe(DateTime.toEpochMillis(now) - days * DAY_MS))

const normalizeKeyPrefix = (raw: string | undefined): Effect.Effect<string, NativeArrivalArchiveError> =>
  Effect.gen(function* () {
    const trimmed = (raw ?? DEFAULT_NATIVE_ARRIVAL_ARCHIVE_KEY_PREFIX).trim().replace(/^\/+|\/+$/g, '')
    if (
      trimmed.length === 0 ||
      /\s/.test(trimmed) ||
      trimmed.includes('\0') ||
      trimmed.split('/').some((segment) => segment.length === 0 || segment === '.' || segment === '..')
    ) {
      return yield* archiveFailure('Archive S3 keyPrefix must be a normalized non-empty relative path')
    }
    return trimmed
  })

const prefixChunks = (
  sql: PgClient.PgClient,
  epoch: NativeArrivalEpoch,
  throughOrdinal?: number,
): Stream.Stream<NativeArrivalChunk, NativeArrivalArchiveError> =>
  Stream.paginate(-1, (after) =>
    Effect.gen(function* () {
      const chunks = streamNativeArrivalChunkPage(sql, epoch, after)
      const page = yield* Stream.runCollect(
        throughOrdinal === undefined ? chunks : chunks.pipe(Stream.take(throughOrdinal - after)),
      )
      const last = page.at(-1)?.header.ordinal
      return [
        page,
        last === undefined || (throughOrdinal !== undefined && last >= throughOrdinal)
          ? Option.none()
          : Option.some(last),
      ] as const
    }),
  ).pipe(Stream.mapError((cause) => archiveFailure('Failed reading native arrival journal', epoch.captureId, cause)))

const verifyArchivedPrefix = (input: {
  readonly epoch: NativeArrivalEpoch
  readonly chunks: Stream.Stream<NativeArrivalChunk, NativeArrivalArchiveError>
  readonly manifest: BacktestSourceManifest
  readonly exportManifestHash: string
  readonly receipt: BacktestSourceReceipt
}) =>
  Effect.gen(function* () {
    const { epoch, manifest, exportManifestHash, receipt } = input
    const { captureId } = epoch
    yield* Effect.fromResult(validateBacktestSourceCuts(manifest, receipt)).pipe(
      Effect.mapError((cause) => archiveFailure('Archive source manifest differs from receipt cuts', captureId, cause)),
    )
    const sourceManifestHash = yield* Effect.fromResult(canonicalHashV1Result(manifest)).pipe(
      Effect.mapError((cause) => archiveFailure('Failed to hash archive source manifest', captureId, cause)),
    )
    if (
      manifest.firstAvailableAtMs > manifest.lastAvailableAtMs ||
      manifest.coverageStartMs > manifest.firstAvailableAtMs ||
      manifest.coverageEndMs < manifest.lastAvailableAtMs
    ) {
      return yield* archiveFailure('Archive availability bounds are reversed', captureId)
    }
    const bounds = new Map(
      manifest.positions.map((position) => [
        partitionKey(position.topic, position.partition),
        { start: BigInt(position.startOffset), end: BigInt(position.endOffsetExclusive) },
      ]),
    )
    let cursor: HistoricalMarketCursor = yield* Effect.fromResult(
      createHistoricalMarketCursor(exportManifestHash, manifest.marketSources, undefined, {
        runId: exportManifestHash,
        sourceManifestHash,
        deliveryModel: manifest.deliveryModel,
        marketSources: manifest.marketSources,
      }),
    ).pipe(
      Effect.mapError((cause) => archiveFailure('Failed to initialize archive verification cursor', captureId, cause)),
    )
    let count = 0
    let firstMs: number | undefined
    let last: HistoricalMarketArrival | undefined
    const offsets = new Map<string, bigint>()

    yield* Stream.runForEach(input.chunks, (chunk) =>
      Effect.gen(function* () {
        const arrivals = yield* Effect.fromResult(decodeNativeArrivalChunk(chunk, epoch)).pipe(
          Effect.mapError((cause) =>
            archiveFailure('Archive frame failed native arrival verification', captureId, cause),
          ),
        )
        for (const event of arrivals) {
          cursor = yield* Effect.fromResult(advanceHistoricalMarketCursor(cursor, event)).pipe(
            Effect.mapError((cause) =>
              archiveFailure('Cold archive arrival failed cryptographic/reducer verification', captureId, cause),
            ),
          )
          const key = partitionKey(event.record.topic, event.record.partition)
          const bound = bounds.get(key)
          const offset = BigInt(event.record.offset)
          const previousOffset = offsets.get(key)
          if (bound === undefined || offset < bound.start || offset >= bound.end) {
            return yield* archiveFailure('Cold archive arrival is outside source partition bounds', captureId)
          }
          if (
            (last !== undefined && compareArrivalPositions(arrivalPosition(last), arrivalPosition(event)) > 0) ||
            (previousOffset !== undefined && offset < previousOffset)
          ) {
            return yield* archiveFailure('Cold archive arrivals reverse time or partition offset', captureId)
          }
          count += 1
          firstMs ??= event.availableAtMs
          last = event
          offsets.set(key, offset)
        }
      }),
    )
    if (
      count !== manifest.recordCount ||
      firstMs !== manifest.firstAvailableAtMs ||
      last?.availableAtMs !== manifest.lastAvailableAtMs
    ) {
      return yield* archiveFailure('Cold archive record count or availability bounds differ from manifest', captureId)
    }
  })

const ArchiveFrameSchema = Schema.Tuple([
  PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(4 * 1024 * 1024)),
  PositiveIntegerSchema,
  NonNegativeIntegerSchema,
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  Sha256Schema,
  Sha256Schema,
])
const ArchiveIndexSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.native-arrival-index.v1'),
  exportManifestHash: Sha256Schema,
  exportManifestSha256: Sha256Schema,
  intervalSha256: Sha256Schema,
  sourceSha256: Sha256Schema,
  frames: Schema.Array(ArchiveFrameSchema),
})

const uploadNativeArrivalArchive = (input: {
  readonly epoch: NativeArrivalEpoch
  readonly throughOrdinal: number
  readonly chunks: Stream.Stream<NativeArrivalChunk, NativeArrivalArchiveError>
  readonly encoding: ArchiveStreamEncoding
  readonly dataKey: string
  readonly s3: S3SigV4Client
}) =>
  Effect.gen(function* () {
    const { epoch, throughOrdinal, encoding } = input
    const { captureId } = epoch
    const frames: (typeof ArchiveFrameSchema.Type)[] = []
    const digest = createHash('sha256')
    const positions = new Map(
      epoch.bootstrap.partitions.map(({ topic, partition, startOffset }) => [
        partitionKey(topic, partition),
        { topic, partition, startOffset, endOffsetExclusive: startOffset },
      ]),
    )
    let dataBytes = 0
    let previous: Pick<NativeArrivalChunk, 'header' | 'contentHash'> | undefined
    let firstAvailableAtMs: number | undefined

    const data = Stream.mapEffect(input.chunks, (chunk) =>
      Effect.gen(function* () {
        const { header, contentHash, compressed } = chunk
        if (
          header.captureId !== captureId ||
          header.ordinal !== (previous?.header.ordinal ?? -1) + 1 ||
          header.ordinal > throughOrdinal ||
          header.previousHash !== (previous?.contentHash ?? null) ||
          header.firstConsumerSequence !== (previous?.header.lastConsumerSequence ?? 0) + 1 ||
          header.firstAvailableAtMs < (previous?.header.lastAvailableAtMs ?? 0)
        ) {
          return yield* archiveFailure('Archive chunks are not one complete ordered prefix', captureId)
        }
        const records = yield* Effect.fromResult(
          decodeNativeArrivalChunk({ header, contentHash, compressed }, epoch),
        ).pipe(
          Effect.mapError((cause) =>
            archiveFailure('Archive chunk cryptographic verification failed', captureId, cause),
          ),
        )
        for (const record of records) {
          const position = positions.get(partitionKey(record.record.topic, record.record.partition))
          if (record.receipt.consumerEpoch !== epoch.bootstrap.epoch || position === undefined) {
            return yield* archiveFailure('Archive record is outside the original consumer inventory', captureId)
          }
          if (BigInt(record.record.offset) < BigInt(position.startOffset)) {
            return yield* archiveFailure('Archive record precedes the original bootstrap offset', captureId)
          }
          position.endOffsetExclusive = String(BigInt(record.record.offset) + 1n)
        }
        if (archiveChunkEncoding(header) !== encoding)
          return yield* archiveFailure(
            'A mixed-codec epoch cannot be archived without changing its original chunk hashes',
            captureId,
          )
        digest.update(compressed)
        dataBytes += compressed.byteLength
        frames.push([
          compressed.byteLength,
          header.lastConsumerSequence,
          header.firstAvailableAtMs,
          header.lastAvailableAtMs,
          header.uncompressedBytes,
          header.recordsHash,
          header.compressedHash,
        ])
        firstAvailableAtMs ??= header.firstAvailableAtMs
        previous = { header, contentHash }
        return compressed
      }),
    )
    const existing = yield* Effect.tryPromise({
      try: (signal) => input.s3.headObject({ key: input.dataKey, signal }),
      catch: (cause) => archiveFailure('Cannot check for a previous multipart upload', captureId, cause),
    })
    if (existing.exists) yield* Stream.runDrain(data)
    else
      yield* putObjectAllowingExisting(input.s3, captureId, {
        key: input.dataKey,
        body: yield* Stream.toAsyncIterableEffect(data),
        contentType: encoding === 'ndjson-zstd' ? 'application/zstd' : 'application/gzip',
      })
    if (
      previous === undefined ||
      previous.header.ordinal !== throughOrdinal ||
      firstAvailableAtMs === undefined ||
      dataBytes <= 0
    )
      return yield* archiveFailure('Archive ended before the pinned final chunk', captureId)
    const final = previous
    const dataSha256 = digest.digest('hex')
    const inventory = [...positions.values()].sort((left, right) =>
      left.topic < right.topic ? -1 : left.topic > right.topic ? 1 : left.partition - right.partition,
    )
    const exportManifest: typeof NativeArrivalExportManifestSchema.Type = {
      schemaVersion: 'bayn.native-arrival-export.v1',
      epoch,
      throughOrdinal,
      finalChunkHash: final.contentHash,
      dataSha256,
    }
    const exportManifestHash = yield* Effect.fromResult(canonicalHashV1Result(exportManifest)).pipe(
      Effect.mapError((cause) => archiveFailure('Failed to hash export manifest', captureId, cause)),
    )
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
      captureId,
      consumerEpoch: epoch.bootstrap.epoch,
      exportManifestHash,
      intervalReceiptHash: yield* Effect.fromResult(canonicalHashV1Result(interval)).pipe(
        Effect.mapError((cause) => archiveFailure('Failed to hash interval receipt', captureId, cause)),
      ),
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
        origin: `bayn-native-arrival:${captureId}`,
        positions: inventory,
        nativeVisiblePartitions: inventory.map(({ topic, partition }) => ({ topic, partition })),
        marketSources: epoch.sources,
        deliveryModel,
      }),
    ).pipe(Effect.mapError((cause) => archiveFailure('Archive source manifest validation failed', captureId, cause)))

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
    const receipt = yield* Effect.fromResult(validateBacktestSourceReceipt(receiptText, sourceReceiptSha256)).pipe(
      Effect.mapError((cause) => archiveFailure('Archive source receipt validation failed', captureId, cause)),
    )

    return {
      exportManifest,
      frames,
      interval,
      source,
      receiptText,
      receipt,
      encoding,
      arrivalsFile: archiveFileNameForEncoding(encoding),
      dataBytes,
      captureId,
      throughOrdinal,
      finalChunkHash: final.contentHash,
      recordCount: source.recordCount,
      firstAvailableAtMs,
      lastAvailableAtMs: source.lastAvailableAtMs,
      dataSha256,
      sourceReceiptSha256,
      exportManifestHash,
    }
  })

const isEpochProtectedByQualification = (
  sql: PgClient.PgClient,
  captureId: string,
  qualificationCutoffIso: string,
): Effect.Effect<boolean, NativeArrivalArchiveError> =>
  Effect.gen(function* () {
    const [row] = yield* Schema.decodeUnknownEffect(
      ProtectionFlagRowSchema,
      strictParseOptions,
    )(
      yield* sql`SELECT EXISTS (
        SELECT 1
        FROM public.native_arrival_epochs AS ep
        JOIN public.system_qualification_registrations AS r
          ON r.last_close_at >= ${qualificationCutoffIso}::timestamptz
        CROSS JOIN LATERAL jsonb_array_elements(r.payload_text::jsonb->'policies') AS p(policy)
        WHERE ep.capture_id = ${captureId}
          AND ep.payload::jsonb #>> '{build,sourceRevision}' = p.policy->>'sourceRevision'
          AND ep.payload::jsonb #>> '{build,imageDigest}' = ('sha256:' || (p.policy->>'imageDigest'))
          AND ep.payload::jsonb #>> '{build,strategyBehaviorHash}' = p.policy->>'strategyHash'
          AND ep.payload::jsonb #>> '{build,strategyParameterHash}' = p.policy->>'parametersHash'
      ) AS protected`,
    )
    return row.protected
  }).pipe(
    Effect.mapError((cause) =>
      cause instanceof NativeArrivalArchiveError
        ? cause
        : archiveFailure('Failed to evaluate qualification retention protection gate', captureId, cause),
    ),
  )

export const readNativeArrivalArchiveReceipt = (
  sql: PgClient.PgClient,
  captureId: string,
): Effect.Effect<NativeArrivalArchiveReceipt | null, NativeArrivalArchiveError> =>
  Effect.gen(function* () {
    const id = yield* Schema.decodeUnknownEffect(Sha256Schema)(captureId).pipe(
      Effect.mapError((cause) => archiveFailure('Invalid capture_id for archive receipt lookup', captureId, cause)),
    )
    const rows = yield* sql`SELECT
        capture_id AS "captureId",
        schema_version AS "schemaVersion",
        chunk_schema_version AS "chunkSchemaVersion",
        through_ordinal::text AS "throughOrdinal",
        final_chunk_hash AS "finalChunkHash",
        data_s3_uri AS "dataS3Uri",
        data_sha256 AS "dataSha256",
        data_bytes::text AS "dataBytes",
        manifest_s3_uri AS "manifestS3Uri",
        manifest_sha256 AS "manifestSha256",
        source_receipt_s3_uri AS "sourceReceiptS3Uri",
        source_receipt_sha256 AS "sourceReceiptSha256",
        to_char(verified_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "verifiedAt",
        to_char(recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "recordedAt"
      FROM public.native_arrival_archives
      WHERE capture_id = ${id}`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(ArchiveRowSchema), strictParseOptions)),
      Effect.mapError((cause) => archiveFailure('Failed to read native_arrival_archives receipt', id, cause)),
    )
    const row = rows[0]
    return row === undefined ? null : yield* decodeArchiveReceiptRow(row)
  })

export const listArchivableSealedNativeArrivalEpochs = (
  sql: PgClient.PgClient,
  options: ListArchivableSealedNativeArrivalEpochsOptions = {},
): Effect.Effect<readonly ArchivableNativeArrivalEpoch[], NativeArrivalArchiveError> =>
  Effect.gen(function* () {
    const minAgeDays = yield* Schema.decodeUnknownEffect(NonNegativeIntegerSchema)(
      options.minAgeDays ?? DEFAULT_NATIVE_ARRIVAL_ARCHIVE_MIN_AGE_DAYS,
    ).pipe(Effect.mapError((cause) => archiveFailure('minAgeDays must be a non-negative integer', undefined, cause)))
    const qualificationGraceDays = yield* Schema.decodeUnknownEffect(NonNegativeIntegerSchema)(
      options.qualificationGraceDays ?? DEFAULT_QUALIFICATION_PROTECTION_GRACE_DAYS,
    ).pipe(
      Effect.mapError((cause) =>
        archiveFailure('qualificationGraceDays must be a non-negative integer', undefined, cause),
      ),
    )
    const limit = yield* Schema.decodeUnknownEffect(PositiveIntegerSchema)(options.limit ?? 100).pipe(
      Effect.mapError((cause) => archiveFailure('limit must be a positive integer', undefined, cause)),
    )
    const includeArchived = options.includeArchived === true
    const now = options.now ?? (yield* DateTime.now)
    const endCutoffIso = subtractDaysIso(now, minAgeDays)
    const qualificationCutoffIso = subtractDaysIso(now, qualificationGraceDays)

    const rows = yield* sql`SELECT
        e.capture_id AS "captureId",
        e.payload->>'status' AS "endStatus",
        to_char(e.recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "endRecordedAt",
        (e.payload->>'durableConsumerSequence')::text AS "durableConsumerSequence",
        e.payload->>'lastChunkHash' AS "lastChunkHash",
        chunk_stats.through_ordinal::text AS "throughOrdinal",
        chunk_stats.chunk_count::text AS "chunkCount",
        (a.capture_id IS NOT NULL) AS "alreadyArchived"
      FROM public.native_arrival_ends AS e
      JOIN public.native_arrival_epochs AS ep ON ep.capture_id = e.capture_id
      LEFT JOIN public.native_arrival_archives AS a ON a.capture_id = e.capture_id
      JOIN LATERAL (
        SELECT max(c.ordinal) AS through_ordinal, count(*) AS chunk_count
        FROM public.native_arrival_chunks AS c
        WHERE c.capture_id = e.capture_id
      ) AS chunk_stats ON chunk_stats.chunk_count > 0
      WHERE e.recorded_at <= ${endCutoffIso}::timestamptz
        AND (${options.captureId ?? null}::text IS NULL OR e.capture_id = ${options.captureId ?? null})
        AND e.payload->>'lastChunkHash' IS NOT NULL
        AND (${includeArchived}::boolean OR a.capture_id IS NULL)
        AND NOT EXISTS (
          SELECT 1
          FROM public.system_qualification_registrations AS r
          CROSS JOIN LATERAL jsonb_array_elements(r.payload_text::jsonb->'policies') AS p(policy)
          WHERE r.last_close_at >= ${qualificationCutoffIso}::timestamptz
            AND ep.payload::jsonb #>> '{build,sourceRevision}' = p.policy->>'sourceRevision'
            AND ep.payload::jsonb #>> '{build,imageDigest}' = ('sha256:' || (p.policy->>'imageDigest'))
            AND ep.payload::jsonb #>> '{build,strategyBehaviorHash}' = p.policy->>'strategyHash'
            AND ep.payload::jsonb #>> '{build,strategyParameterHash}' = p.policy->>'parametersHash'
        )
      ORDER BY e.recorded_at ASC, e.capture_id ASC
      LIMIT ${limit}`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(EligibleEpochRowSchema), strictParseOptions)),
      Effect.mapError((cause) =>
        archiveFailure('Failed to query archivable sealed native arrival epochs', undefined, cause),
      ),
    )

    const epochs: ArchivableNativeArrivalEpoch[] = []
    for (const row of rows) {
      epochs.push({
        captureId: row.captureId,
        endStatus: row.endStatus,
        endRecordedAt: row.endRecordedAt,
        durableConsumerSequence: yield* decodeSafeIntegerDigits(
          row.durableConsumerSequence,
          'durableConsumerSequence',
          row.captureId,
        ),
        lastChunkHash: row.lastChunkHash,
        throughOrdinal: yield* decodeSafeIntegerDigits(row.throughOrdinal, 'throughOrdinal', row.captureId),
        chunkCount: yield* decodeSafeIntegerDigits(row.chunkCount, 'chunkCount', row.captureId),
        alreadyArchived: row.alreadyArchived,
      })
    }
    return epochs
  })

const putObjectAllowingExisting = (
  s3: S3SigV4Client,
  captureId: string,
  input: {
    readonly key: string
    readonly body: Uint8Array | string | AsyncIterable<Uint8Array>
    readonly contentType: string
  },
): Effect.Effect<{ readonly existed: boolean }, NativeArrivalArchiveError> =>
  Effect.tryPromise({
    try: async (signal) => {
      try {
        await s3.putObject({
          key: input.key,
          body: input.body,
          contentType: input.contentType,
          ifNoneMatch: '*',
          signal,
        })
        return { existed: false }
      } catch (cause) {
        if (cause instanceof S3SigV4Error && cause.code === 'PRECONDITION_FAILED') {
          return { existed: true }
        }
        throw cause
      }
    },
    catch: (cause) => archiveFailure(`S3 upload failed for ${input.key}`, captureId, cause),
  })

const verifyReadbackObject = (
  s3: S3SigV4Client,
  captureId: string,
  expected: {
    readonly key: string
    readonly sha256: string
  },
): Effect.Effect<void, NativeArrivalArchiveError> =>
  Effect.gen(function* () {
    const readback = yield* Effect.tryPromise({
      try: (signal) => s3.getObjectStreamAndHash({ key: expected.key, signal }),
      catch: (cause) => archiveFailure(`S3 full-GET readback failed for ${expected.key}`, captureId, cause),
    })
    if (readback.sha256 !== expected.sha256) {
      return yield* archiveFailure(
        `S3 readback SHA-256 mismatch for ${expected.key}: expected ${expected.sha256}, observed ${readback.sha256}`,
        captureId,
      )
    }
  })

export const archiveSealedNativeArrivalEpoch = (
  sql: PgClient.PgClient,
  s3: S3SigV4Client,
  input: ArchiveSealedNativeArrivalEpochInput,
): Effect.Effect<ArchiveSealedNativeArrivalEpochResult, NativeArrivalArchiveError> =>
  Effect.gen(function* () {
    const captureId = yield* Schema.decodeUnknownEffect(Sha256Schema)(input.captureId).pipe(
      Effect.mapError((cause) => archiveFailure('Invalid captureId for cold archive', input.captureId, cause)),
    )
    const keyPrefix = yield* normalizeKeyPrefix(input.keyPrefix)
    const qualificationGraceDays = yield* Schema.decodeUnknownEffect(NonNegativeIntegerSchema)(
      input.qualificationGraceDays ?? DEFAULT_QUALIFICATION_PROTECTION_GRACE_DAYS,
    ).pipe(
      Effect.mapError((cause) =>
        archiveFailure('qualificationGraceDays must be a non-negative integer', captureId, cause),
      ),
    )

    const existingReceipt = yield* readNativeArrivalArchiveReceipt(sql, captureId)
    if (existingReceipt !== null) {
      return { status: 'already-archived', receipt: existingReceipt } as const
    }

    const now = input.now ?? (yield* DateTime.now)
    const qualificationCutoffIso = subtractDaysIso(now, qualificationGraceDays)
    if (yield* isEpochProtectedByQualification(sql, captureId, qualificationCutoffIso)) {
      return yield* archiveFailure(
        'Sealed native arrival epoch is protected by an active or recent qualification registration window',
        captureId,
      )
    }

    const endRows = yield* sql`SELECT
        capture_id AS "captureId",
        payload->>'status' AS "endStatus",
        (payload->>'durableConsumerSequence')::text AS "durableConsumerSequence",
        payload->>'lastChunkHash' AS "lastChunkHash"
      FROM public.native_arrival_ends
      WHERE capture_id = ${captureId}`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(SealedEndRowSchema), strictParseOptions)),
      Effect.mapError((cause) => archiveFailure('Failed to read native_arrival_ends seal', captureId, cause)),
    )
    const end = endRows[0]
    if (end === undefined) {
      return yield* archiveFailure('Native arrival epoch is not sealed in native_arrival_ends', captureId)
    }
    if (end.lastChunkHash === null) {
      return yield* archiveFailure(
        'Sealed native arrival epoch has zero durable chunks (lastChunkHash is null)',
        captureId,
      )
    }
    const durableConsumerSequence = yield* decodeSafeIntegerDigits(
      end.durableConsumerSequence,
      'durableConsumerSequence',
      captureId,
    )
    if (durableConsumerSequence <= 0) {
      return yield* archiveFailure('Sealed native arrival epoch durableConsumerSequence must be positive', captureId)
    }

    const finalChunkRows = yield* sql`SELECT ordinal::text AS ordinal, content_hash AS "contentHash", header
        FROM public.native_arrival_chunks
        WHERE capture_id = ${captureId}
        ORDER BY ordinal DESC
        LIMIT 1`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(FinalChunkRowSchema), strictParseOptions)),
      Effect.mapError((cause) => archiveFailure('Failed to inspect final native arrival chunk', captureId, cause)),
    )
    const finalChunk = finalChunkRows[0]
    if (finalChunk === undefined) {
      return yield* archiveFailure('Sealed native arrival epoch has no retained chunks to archive', captureId)
    }
    const throughOrdinal = yield* decodeSafeIntegerDigits(finalChunk.ordinal, 'ordinal', captureId)
    const finalHeader = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(NativeArrivalChunkHeaderSchema),
      strictParseOptions,
    )(finalChunk.header).pipe(
      Effect.mapError((cause) =>
        archiveFailure('Final native arrival chunk header failed validation', captureId, cause),
      ),
    )
    if (
      finalChunk.contentHash !== end.lastChunkHash ||
      finalHeader.ordinal !== throughOrdinal ||
      finalHeader.lastConsumerSequence !== durableConsumerSequence
    ) {
      return yield* archiveFailure(
        'Retained final chunk does not match native_arrival_ends lastChunkHash and durableConsumerSequence',
        captureId,
      )
    }

    const epoch = yield* readNativeArrivalEpoch(sql, captureId).pipe(
      Effect.mapError((cause) => archiveFailure('Failed to verify native_arrival_epochs metadata', captureId, cause)),
    )

    const baseKey = `${keyPrefix}/${captureId}`
    const encoding = archiveChunkEncoding(finalHeader)
    const dataKey = `${baseKey}/${archiveFileNameForEncoding(encoding)}`
    const exported = yield* uploadNativeArrivalArchive({
      epoch,
      throughOrdinal,
      chunks: prefixChunks(sql, epoch, throughOrdinal),
      s3,
      dataKey,
      encoding,
    })
    if (
      exported.finalChunkHash !== end.lastChunkHash ||
      exported.throughOrdinal !== throughOrdinal ||
      exported.recordCount !== durableConsumerSequence
    ) {
      return yield* archiveFailure('Cold archive summary differs from sealed native_arrival_ends boundary', captureId)
    }

    const { dataBytes } = exported
    const json = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + '\n')
    const exportManifestBytes = json(exported.exportManifest)
    const intervalBytes = json(exported.interval)
    const sourceBytes = json(exported.source)
    const sourceReceiptBytes = Buffer.from(exported.receiptText)
    const index: typeof ArchiveIndexSchema.Type = {
      schemaVersion: 'bayn.native-arrival-index.v1',
      exportManifestHash: exported.exportManifestHash,
      exportManifestSha256: sha256(exportManifestBytes),
      intervalSha256: sha256(intervalBytes),
      sourceSha256: sha256(sourceBytes),
      frames: exported.frames,
    }
    const manifestBytes = Buffer.from(JSON.stringify(index) + '\n')
    if (manifestBytes.length > MAX_INDEX_BYTES)
      return yield* archiveFailure('Archive index exceeds readback limit', captureId)
    const manifestSha256 = sha256(manifestBytes)
    const manifestKey = `${baseKey}/archive-index.json`
    const sourceReceiptKey = `${baseKey}/source-receipt.json`
    for (const [name, body] of [
      ['export-manifest.json', exportManifestBytes],
      ['interval-receipt.json', intervalBytes],
      ['source.json', sourceBytes],
    ] as const)
      yield* putObjectAllowingExisting(s3, captureId, {
        key: `${baseKey}/${name}`,
        body,
        contentType: 'application/json',
      })
    yield* putObjectAllowingExisting(s3, captureId, {
      key: manifestKey,
      body: manifestBytes,
      contentType: 'application/json',
    })
    const receiptUpload = yield* putObjectAllowingExisting(s3, captureId, {
      key: sourceReceiptKey,
      body: sourceReceiptBytes,
      contentType: 'application/json',
    })

    let expectedSourceReceiptSha256 = exported.sourceReceiptSha256
    if (receiptUpload.existed) {
      // On crash-recovery where source-receipt.json already exists in S3 (with an earlier recordedAt),
      // validate that the existing S3 receipt cryptographically binds this exact source manifest & data SHA-256.
      const existing = yield* Effect.tryPromise({
        try: (signal) => s3.getObjectBytes({ key: sourceReceiptKey, maxBytes: MAX_RECEIPT_DOWNLOAD_BYTES, signal }),
        catch: (cause) =>
          archiveFailure('Failed to download existing S3 source-receipt.json for verification', captureId, cause),
      })
      const existingText = new TextDecoder('utf-8', { fatal: true }).decode(existing.bytes)
      const validatedReceipt = yield* Effect.fromResult(
        validateBacktestSourceReceipt(existingText, existing.sha256),
      ).pipe(
        Effect.mapError((cause) =>
          archiveFailure('Existing S3 source-receipt.json failed schema/hash validation', captureId, cause),
        ),
      )
      yield* Effect.fromResult(validateBacktestSourceCuts(exported.source, validatedReceipt)).pipe(
        Effect.mapError((cause) =>
          archiveFailure('Existing S3 source-receipt.json does not match source manifest', captureId, cause),
        ),
      )
      if (
        validatedReceipt.value.schemaVersion !== 'bayn.original-capture-replay-receipt.v2' ||
        validatedReceipt.value.sourceDataSha256 !== exported.dataSha256
      ) {
        return yield* archiveFailure(
          'Existing S3 source-receipt.json does not bind this exact archived data SHA-256',
          captureId,
        )
      }
      expectedSourceReceiptSha256 = existing.sha256
    }

    const chunkSchemaVersion = finalHeader.schemaVersion
    const dataS3Uri = s3.s3Uri(dataKey)
    const manifestS3Uri = s3.s3Uri(manifestKey)
    const sourceReceiptS3Uri = s3.s3Uri(sourceReceiptKey)
    const candidate = {
      captureId,
      throughOrdinal,
      finalChunkHash: exported.finalChunkHash,
      chunkSchemaVersion,
      dataS3Uri,
      dataBytes,
      dataSha256: exported.dataSha256,
      manifestS3Uri,
      manifestSha256,
      sourceReceiptS3Uri,
      sourceReceiptSha256: expectedSourceReceiptSha256,
    }
    yield* verifyArchivedPrefix({
      epoch,
      chunks: streamArchive(s3, epoch, candidate),
      manifest: exported.source,
      receipt: exported.receipt,
      exportManifestHash: exported.exportManifestHash,
    })
    const verifiedAt = DateTime.formatIso(yield* DateTime.now)
    const insertedRows = yield* sql`INSERT INTO public.native_arrival_archives (
        capture_id,
        schema_version,
        chunk_schema_version,
        through_ordinal,
        final_chunk_hash,
        data_s3_uri,
        data_sha256,
        data_bytes,
        manifest_s3_uri,
        manifest_sha256,
        source_receipt_s3_uri,
        source_receipt_sha256,
        verified_at
      ) VALUES (
        ${captureId},
        'bayn.native-arrival-archive.v1',
        ${chunkSchemaVersion},
        ${throughOrdinal},
        ${exported.finalChunkHash},
        ${dataS3Uri},
        ${exported.dataSha256},
        ${dataBytes},
        ${manifestS3Uri},
        ${manifestSha256},
        ${sourceReceiptS3Uri},
        ${expectedSourceReceiptSha256},
        ${verifiedAt}::timestamptz
      )
      RETURNING
        capture_id AS "captureId",
        schema_version AS "schemaVersion",
        chunk_schema_version AS "chunkSchemaVersion",
        through_ordinal::text AS "throughOrdinal",
        final_chunk_hash AS "finalChunkHash",
        data_s3_uri AS "dataS3Uri",
        data_sha256 AS "dataSha256",
        data_bytes::text AS "dataBytes",
        manifest_s3_uri AS "manifestS3Uri",
        manifest_sha256 AS "manifestSha256",
        source_receipt_s3_uri AS "sourceReceiptS3Uri",
        source_receipt_sha256 AS "sourceReceiptSha256",
        to_char(verified_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "verifiedAt",
        to_char(recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "recordedAt"`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Tuple([ArchiveRowSchema]), strictParseOptions)),
      Effect.mapError((cause) =>
        archiveFailure('Failed to commit immutable native_arrival_archives receipt', captureId, cause),
      ),
    )

    const receipt = yield* decodeArchiveReceiptRow(insertedRows[0])
    return {
      status: 'archived',
      receipt,
      arrivalsFile: exported.arrivalsFile,
      recordCount: exported.recordCount,
      exportManifestHash: exported.exportManifestHash,
    } as const
  })

const parseReceiptKeyForBucket = (
  uri: string,
  expectedBucket: string,
  captureId: string,
): Effect.Effect<string, NativeArrivalArchiveError> =>
  Effect.try({
    try: () => {
      const parsed = parseS3Uri(uri)
      if (parsed.bucket !== expectedBucket) {
        throw archiveFailure(
          `Archive receipt URI bucket ${parsed.bucket} differs from configured S3 bucket ${expectedBucket}`,
          captureId,
        )
      }
      return parsed.key
    },
    catch: (cause) =>
      cause instanceof NativeArrivalArchiveError
        ? cause
        : archiveFailure(`Invalid S3 URI in archive receipt: ${uri}`, captureId, cause),
  })

export const nativeArrivalArchiveClient = Effect.gen(function* () {
  const endpoint = yield* Config.schema(StrictNonEmptyStringSchema, 'BAYN_RESEARCH_CAPTURE_ENDPOINT')
  const bucket = yield* Config.schema(StrictNonEmptyStringSchema, 'BAYN_RESEARCH_CAPTURE_BUCKET')
  const accessKeyId = yield* Config.Redacted('AWS_ACCESS_KEY_ID')
  const secretAccessKey = yield* Config.Redacted('AWS_SECRET_ACCESS_KEY')
  return yield* Effect.try({
    try: () =>
      createS3SigV4Client({
        endpoint,
        bucket,
        accessKeyId: Redacted.value(accessKeyId),
        secretAccessKey: Redacted.value(secretAccessKey),
      }),
    catch: (cause) => archiveFailure('Invalid research archive configuration', undefined, cause),
  })
})

type ArchiveBoundary = Omit<NativeArrivalArchiveReceipt, 'schemaVersion' | 'verifiedAt' | 'recordedAt'>

const streamArchive = (
  s3: S3SigV4Client,
  epoch: NativeArrivalEpoch,
  receipt: ArchiveBoundary,
): Stream.Stream<NativeArrivalChunk, NativeArrivalArchiveError> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const { captureId } = epoch
      const indexKey = yield* parseReceiptKeyForBucket(receipt.manifestS3Uri, s3.bucket, captureId)
      const dataKey = yield* parseReceiptKeyForBucket(receipt.dataS3Uri, s3.bucket, captureId)
      const receiptKey = yield* parseReceiptKeyForBucket(receipt.sourceReceiptS3Uri, s3.bucket, captureId)
      const baseKey = indexKey.slice(0, indexKey.lastIndexOf('/'))
      const zstd = receipt.chunkSchemaVersion === 'bayn.native-arrival-chunk.v2'
      if (
        captureId !== receipt.captureId ||
        !baseKey.endsWith('/' + captureId) ||
        indexKey !== baseKey + '/archive-index.json' ||
        receiptKey !== baseKey + '/source-receipt.json' ||
        dataKey !== baseKey + (zstd ? '/arrivals.ndjson.zst' : '/arrivals.ndjson.gz')
      )
        return yield* archiveFailure('Archive object paths do not identify a single capture', captureId)
      const file = yield* Effect.tryPromise({
        try: (signal) => s3.getObjectBytes({ key: indexKey, maxBytes: MAX_INDEX_BYTES, signal }),
        catch: (cause) => archiveFailure('Failed reading archive index', captureId, cause),
      })
      if (file.sha256 !== receipt.manifestSha256)
        return yield* archiveFailure('Archive index SHA-256 differs from receipt', captureId)
      const index = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(ArchiveIndexSchema),
        strictParseOptions,
      )(new TextDecoder().decode(file.bytes)).pipe(
        Effect.mapError((cause) => archiveFailure('Invalid archive index', captureId, cause)),
      )
      if (
        index.frames.length !== receipt.throughOrdinal + 1 ||
        index.frames.reduce((sum, [bytes]) => sum + bytes, 0) !== receipt.dataBytes
      )
        return yield* archiveFailure('Archive index differs from sealed byte or ordinal boundary', captureId)
      const exportManifest: typeof NativeArrivalExportManifestSchema.Type = {
        schemaVersion: 'bayn.native-arrival-export.v1',
        epoch,
        throughOrdinal: receipt.throughOrdinal,
        finalChunkHash: receipt.finalChunkHash,
        dataSha256: receipt.dataSha256,
      }
      const identity = yield* Effect.fromResult(canonicalHashV1Result(exportManifest)).pipe(
        Effect.mapError((cause) => archiveFailure('Invalid epoch in archive manifest', captureId, cause)),
      )
      if (identity !== index.exportManifestHash)
        return yield* archiveFailure('Archive export manifest differs from sealed epoch', captureId)
      for (const [key, hash] of [
        [baseKey + '/export-manifest.json', index.exportManifestSha256],
        [baseKey + '/interval-receipt.json', index.intervalSha256],
        [baseKey + '/source.json', index.sourceSha256],
        [receiptKey, receipt.sourceReceiptSha256],
      ] as const)
        yield* verifyReadbackObject(s3, captureId, { key, sha256: hash })

      const { body } = yield* Effect.tryPromise({
        try: (signal) => s3.getObjectStream({ key: dataKey, signal }),
        catch: (cause) => archiveFailure('Failed reading archived capture', captureId, cause),
      })
      if (body === null) return yield* archiveFailure('Archive data is missing', captureId)
      const digest = createHash('sha256')
      let ordinal = 0
      let previousHash: string | null = null
      let firstConsumerSequence = 1
      let compressed: Uint8Array | undefined
      let filled = 0
      return Stream.fromReadableStream({
        evaluate: () => body,
        onError: (cause) => archiveFailure('Archive stream interrupted', captureId, cause),
      }).pipe(
        Stream.mapEffect((part) =>
          Effect.gen(function* () {
            digest.update(part)
            const chunks: NativeArrivalChunk[] = []
            let offset = 0
            while (offset < part.length) {
              const frame = index.frames[ordinal]
              if (frame === undefined)
                return yield* archiveFailure('Unexpected bytes after final archive frame', captureId)
              const [
                length,
                lastConsumerSequence,
                firstAvailableAtMs,
                lastAvailableAtMs,
                uncompressedBytes,
                recordsHash,
                compressedHash,
              ] = frame
              compressed ??= new Uint8Array(length)
              const n = Math.min(length - filled, part.length - offset)
              compressed.set(part.subarray(offset, offset + n), filled)
              filled += n
              offset += n
              if (filled < length) continue
              if (sha256(compressed) !== compressedHash)
                return yield* archiveFailure('Archive frame SHA-256 differs from index', captureId)
              const header: NativeArrivalChunkHeader = {
                ...(zstd
                  ? ({ schemaVersion: 'bayn.native-arrival-chunk.v2', compression: 'zstd' } as const)
                  : ({ schemaVersion: 'bayn.native-arrival-chunk.v1' } as const)),
                captureId,
                ordinal,
                previousHash,
                firstConsumerSequence,
                lastConsumerSequence,
                firstAvailableAtMs,
                lastAvailableAtMs,
                uncompressedBytes,
                recordsHash,
                compressedHash,
              }
              const contentHash = yield* Effect.fromResult(canonicalHashV1Result(header)).pipe(
                Effect.mapError((cause) => archiveFailure('Failed to verify archived chunk header', captureId, cause)),
              )
              chunks.push({ header, contentHash, compressed })
              previousHash = contentHash
              firstConsumerSequence = lastConsumerSequence + 1
              ordinal++
              compressed = undefined
              filled = 0
            }
            return chunks
          }),
        ),
        Stream.flattenIterable,
        Stream.concat(
          Stream.drain(
            Stream.fromEffect(
              Effect.gen(function* () {
                if (
                  ordinal !== index.frames.length ||
                  previousHash !== receipt.finalChunkHash ||
                  digest.digest('hex') !== receipt.dataSha256
                )
                  return yield* archiveFailure('Archive ended outside the sealed hash chain or data SHA-256', captureId)
              }),
            ),
          ),
        ),
      )
    }),
  )

/** Pin storage selection to the caller's snapshot. Archive streams only depend on an immutable receipt. */
export const resolveNativeArrivalChunks = (
  sql: PgClient.PgClient,
  epoch: NativeArrivalEpoch,
  cut?: { readonly throughOrdinal: number } | { readonly afterMs: number },
) =>
  Effect.gen(function* () {
    const receipt = yield* readNativeArrivalArchiveReceipt(sql, epoch.captureId)
    const throughOrdinal = cut !== undefined && 'throughOrdinal' in cut ? cut.throughOrdinal : undefined
    if (receipt === null) {
      // A retired body still has its immutable epoch and seal. Never treat its absence as a live EOF.
      const missing = yield* sql`SELECT 1 FROM public.native_arrival_ends s
        WHERE s.capture_id = ${epoch.captureId} AND (s.payload->>'durableConsumerSequence')::bigint > 0
          AND (NOT EXISTS (SELECT FROM public.native_arrival_chunks c
            WHERE c.capture_id = s.capture_id AND c.ordinal = 0)
          OR (SELECT c.content_hash FROM public.native_arrival_chunks c
            WHERE c.capture_id = s.capture_id ORDER BY c.ordinal DESC LIMIT 1)
            IS DISTINCT FROM s.payload->>'lastChunkHash')`.pipe(
        Effect.mapError((cause) => archiveFailure('Failed to verify sealed journal bounds', epoch.captureId, cause)),
      )
      if (missing.length !== 0)
        return yield* archiveFailure('Sealed arrival body retired or unavailable', epoch.captureId)
      const chunks = prefixChunks(sql, epoch, throughOrdinal)
      return {
        storage: 'postgres',
        chunks:
          cut !== undefined && 'afterMs' in cut
            ? chunks.pipe(Stream.takeUntil((chunk) => chunk.header.lastAvailableAtMs > cut.afterMs))
            : chunks,
      } as const
    }
    const s3 = yield* nativeArrivalArchiveClient
    // Drain the whole object even for a partial export or an early valuation frontier.
    return {
      storage: 'archive',
      chunks: streamArchive(s3, epoch, receipt).pipe(
        Stream.filter((chunk) => throughOrdinal === undefined || chunk.header.ordinal <= throughOrdinal),
      ),
    } as const
  })

export const purgeArchivedNativeArrivalChunks = (
  sql: PgClient.PgClient,
  s3: S3SigV4Client,
  input: PurgeArchivedNativeArrivalChunksInput,
): Effect.Effect<PurgeArchivedNativeArrivalChunksResult, NativeArrivalArchiveError> =>
  Effect.gen(function* () {
    const captureId = yield* Schema.decodeUnknownEffect(Sha256Schema)(input.captureId).pipe(
      Effect.mapError((cause) => archiveFailure('Invalid captureId for archived chunk purge', input.captureId, cause)),
    )
    const batchSize = yield* Schema.decodeUnknownEffect(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_NATIVE_ARRIVAL_PURGE_BATCH_SIZE })),
    )(input.batchSize ?? DEFAULT_NATIVE_ARRIVAL_PURGE_BATCH_SIZE).pipe(
      Effect.mapError((cause) =>
        archiveFailure(
          `batchSize must be an integer between 1 and ${MAX_NATIVE_ARRIVAL_PURGE_BATCH_SIZE}`,
          captureId,
          cause,
        ),
      ),
    )
    const qualificationGraceDays = yield* Schema.decodeUnknownEffect(NonNegativeIntegerSchema)(
      input.qualificationGraceDays ?? DEFAULT_QUALIFICATION_PROTECTION_GRACE_DAYS,
    ).pipe(
      Effect.mapError((cause) =>
        archiveFailure('qualificationGraceDays must be a non-negative integer', captureId, cause),
      ),
    )
    const now = input.now ?? (yield* DateTime.now)
    const qualificationCutoffIso = subtractDaysIso(now, qualificationGraceDays)
    if (yield* isEpochProtectedByQualification(sql, captureId, qualificationCutoffIso)) {
      return yield* archiveFailure(
        'Cannot purge chunks for an epoch protected by an active or recent qualification registration window',
        captureId,
      )
    }

    const receipt = yield* readNativeArrivalArchiveReceipt(sql, captureId)
    if (receipt === null) {
      return yield* archiveFailure(
        'Cannot purge native arrival chunks without a committed native_arrival_archives receipt',
        captureId,
      )
    }

    const sealed = yield* sql`SELECT capture_id FROM public.native_arrival_ends WHERE capture_id = ${captureId}`.pipe(
      Effect.mapError((cause) =>
        archiveFailure('Failed to verify native_arrival_ends seal before purge', captureId, cause),
      ),
    )
    if (sealed.length === 0) {
      return yield* archiveFailure('Cannot purge chunks for an unsealed native arrival epoch', captureId)
    }

    const epoch = yield* readNativeArrivalEpoch(sql, captureId).pipe(
      Effect.mapError((cause) =>
        archiveFailure('Failed to verify native arrival epoch before purge', captureId, cause),
      ),
    )
    yield* Stream.runDrain(streamArchive(s3, epoch, receipt))

    let deletedChunks = 0
    let batches = 0
    for (;;) {
      const deletedCount = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`SET LOCAL bayn.allow_archived_chunk_purge = 'on'`
            const [row] = yield* Schema.decodeUnknownEffect(
              DeletedCountRowSchema,
              strictParseOptions,
            )(
              yield* sql`WITH target AS (
                SELECT c.capture_id, c.ordinal
                FROM public.native_arrival_chunks AS c
                WHERE c.capture_id = ${captureId}
                  AND c.ordinal <= ${receipt.throughOrdinal}
                ORDER BY c.ordinal ASC
                LIMIT ${batchSize}
              ),
              deleted AS (
                DELETE FROM public.native_arrival_chunks AS c
                USING target
                WHERE c.capture_id = target.capture_id
                  AND c.ordinal = target.ordinal
                RETURNING c.ordinal
              )
              SELECT count(*)::integer AS "deletedCount" FROM deleted`,
            )
            return row.deletedCount
          }),
        )
        .pipe(Effect.mapError((cause) => archiveFailure('Gated archived chunk purge batch failed', captureId, cause)))
      if (deletedCount === 0) break
      deletedChunks += deletedCount
      batches += 1
    }

    return {
      captureId,
      throughOrdinal: receipt.throughOrdinal,
      deletedChunks,
      batches,
      readbackRechecked: true,
    }
  })
