import { createReadStream } from 'node:fs'
import type { PgClient } from '@effect/sql-pg'
import { Data, DateTime, Effect, FileSystem, Path, Schema, Stream } from 'effect'

import { sha256 } from '../hash'
import { exportNativeArrivalPrefix } from '../intraday-replay/native-arrival-export'
import {
  validateBacktestSourceCuts,
  validateBacktestSourceManifest,
  validateBacktestSourceReceipt,
} from '../intraday-replay/source'
import {
  NativeArrivalChunkHeaderSchema,
  type NativeArrivalCaptureError,
  type NativeArrivalChunk,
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
import { parseS3Uri, S3SigV4Error, type S3SigV4Client } from '../storage/s3-sigv4'
import { readNativeArrivalEpoch, streamNativeArrivalChunkPage } from './native-arrival-postgres'

export const DEFAULT_NATIVE_ARRIVAL_ARCHIVE_MIN_AGE_DAYS = 14
export const DEFAULT_QUALIFICATION_PROTECTION_GRACE_DAYS = 7
export const DEFAULT_NATIVE_ARRIVAL_ARCHIVE_KEY_PREFIX = 'native-arrival/v1'
export const DEFAULT_NATIVE_ARRIVAL_PURGE_BATCH_SIZE = 256
const MAX_NATIVE_ARRIVAL_PURGE_BATCH_SIZE = 4_096
const MAX_RECEIPT_DOWNLOAD_BYTES = 1024 * 1024
const READ_STREAM_HIGH_WATER_MARK = 256 * 1024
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
  readonly enforceQualificationGate?: boolean | undefined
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
  readonly skipReadbackRecheck?: boolean | undefined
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
  throughOrdinal: number,
  after = -1,
): Stream.Stream<NativeArrivalChunk, NativeArrivalCaptureError> =>
  Stream.suspend(() => {
    let lastOrdinal = after
    return streamNativeArrivalChunkPage(sql, epoch, after).pipe(
      Stream.take(throughOrdinal - after),
      Stream.tap((chunk) =>
        Effect.sync(() => {
          lastOrdinal = chunk.header.ordinal
        }),
      ),
      Stream.concat(
        Stream.suspend(() =>
          lastOrdinal === after || lastOrdinal >= throughOrdinal
            ? Stream.empty
            : prefixChunks(sql, epoch, throughOrdinal, lastOrdinal),
        ),
      ),
    )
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
    readonly bytes?: number | undefined
  },
): Effect.Effect<{ readonly sha256: string; readonly bytes: number }, NativeArrivalArchiveError> =>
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
    if (expected.bytes !== undefined && readback.bytes !== expected.bytes) {
      return yield* archiveFailure(
        `S3 readback byte-length mismatch for ${expected.key}: expected ${expected.bytes}, observed ${readback.bytes}`,
        captureId,
      )
    }
    return { sha256: readback.sha256, bytes: readback.bytes }
  })

export const archiveSealedNativeArrivalEpoch = (
  sql: PgClient.PgClient,
  s3: S3SigV4Client,
  input: ArchiveSealedNativeArrivalEpochInput,
): Effect.Effect<ArchiveSealedNativeArrivalEpochResult, NativeArrivalArchiveError, FileSystem.FileSystem | Path.Path> =>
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

    if (input.enforceQualificationGate !== false) {
      const now = input.now ?? (yield* DateTime.now)
      const qualificationCutoffIso = subtractDaysIso(now, qualificationGraceDays)
      if (yield* isEpochProtectedByQualification(sql, captureId, qualificationCutoffIso)) {
        return yield* archiveFailure(
          'Sealed native arrival epoch is protected by an active or recent qualification registration window',
          captureId,
        )
      }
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

    const staged = yield* Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const tempRoot = yield* fs
          .makeTempDirectoryScoped({ prefix: 'bayn-cold-archive-' })
          .pipe(
            Effect.mapError((cause) =>
              archiveFailure('Failed to create private archive staging directory', captureId, cause),
            ),
          )
        const outputPath = path.join(tempRoot, captureId)

        const exported = yield* exportNativeArrivalPrefix({
          epoch,
          throughOrdinal,
          chunks: prefixChunks(sql, epoch, throughOrdinal),
          outputPath,
        }).pipe(
          Effect.mapError((cause) =>
            archiveFailure('Native arrival prefix verification and export failed', captureId, cause),
          ),
        )

        if (
          exported.finalChunkHash !== end.lastChunkHash ||
          exported.throughOrdinal !== throughOrdinal ||
          exported.recordCount !== durableConsumerSequence
        ) {
          return yield* archiveFailure(
            'Exported prefix summary differs from sealed native_arrival_ends boundary',
            captureId,
          )
        }

        const arrivalsPath = path.join(outputPath, exported.arrivalsFile)
        const arrivalsStat = yield* fs
          .stat(arrivalsPath)
          .pipe(Effect.mapError((cause) => archiveFailure('Failed to stat staged arrivals file', captureId, cause)))
        const dataBytes = Number(arrivalsStat.size)
        if (!Number.isSafeInteger(dataBytes) || dataBytes <= 0) {
          return yield* archiveFailure('Staged arrivals file has invalid byte length', captureId)
        }

        const readStagedBytes = (fileName: string) =>
          fs
            .readFile(path.join(outputPath, fileName))
            .pipe(Effect.mapError((cause) => archiveFailure(`Failed to read staged ${fileName}`, captureId, cause)))

        const manifestBytes = yield* readStagedBytes('export-manifest.json')
        const intervalBytes = yield* readStagedBytes('interval-receipt.json')
        const sourceBytes = yield* readStagedBytes('source.json')
        const sourceReceiptBytes = yield* readStagedBytes('source-receipt.json')

        const manifestSha256 = sha256(manifestBytes)
        const intervalSha256 = sha256(intervalBytes)
        const sourceSha256 = sha256(sourceBytes)
        const localSourceReceiptSha256 = sha256(sourceReceiptBytes)
        if (localSourceReceiptSha256 !== exported.sourceReceiptSha256) {
          return yield* archiveFailure('Staged source-receipt.json SHA-256 differs from export receipt', captureId)
        }

        const baseKey = `${keyPrefix}/${captureId}`
        const dataKey = `${baseKey}/${exported.arrivalsFile}`
        const manifestKey = `${baseKey}/export-manifest.json`
        const intervalKey = `${baseKey}/interval-receipt.json`
        const sourceKey = `${baseKey}/source.json`
        const sourceReceiptKey = `${baseKey}/source-receipt.json`

        const dataContentType = exported.encoding === 'ndjson-zstd' ? 'application/zstd' : 'application/gzip'

        // Upload data stream and deterministic metadata first; publish source-receipt.json last.
        yield* putObjectAllowingExisting(s3, captureId, {
          key: dataKey,
          body: createReadStream(arrivalsPath, { highWaterMark: READ_STREAM_HIGH_WATER_MARK }),
          contentType: dataContentType,
        })
        yield* putObjectAllowingExisting(s3, captureId, {
          key: manifestKey,
          body: manifestBytes,
          contentType: 'application/json',
        })
        yield* putObjectAllowingExisting(s3, captureId, {
          key: intervalKey,
          body: intervalBytes,
          contentType: 'application/json',
        })
        yield* putObjectAllowingExisting(s3, captureId, {
          key: sourceKey,
          body: sourceBytes,
          contentType: 'application/json',
        })
        const receiptUpload = yield* putObjectAllowingExisting(s3, captureId, {
          key: sourceReceiptKey,
          body: sourceReceiptBytes,
          contentType: 'application/json',
        })

        let expectedSourceReceiptSha256 = localSourceReceiptSha256
        let expectedSourceReceiptBytes = sourceReceiptBytes.byteLength
        if (receiptUpload.existed) {
          // On crash-recovery where source-receipt.json already exists in S3 (with an earlier recordedAt),
          // validate that the existing S3 receipt cryptographically binds this exact source manifest & data SHA-256.
          const existing = yield* Effect.tryPromise({
            try: (signal) => s3.getObjectBytes({ key: sourceReceiptKey, maxBytes: MAX_RECEIPT_DOWNLOAD_BYTES, signal }),
            catch: (cause) =>
              archiveFailure('Failed to download existing S3 source-receipt.json for verification', captureId, cause),
          })
          const existingText = new TextDecoder('utf-8', { fatal: true }).decode(existing.bytes)
          const parsedSourceManifest = yield* Effect.try({
            try: (): unknown => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(sourceBytes)),
            catch: (cause) => archiveFailure('Failed to parse local source.json', captureId, cause),
          })
          const validatedSource = yield* Effect.fromResult(validateBacktestSourceManifest(parsedSourceManifest)).pipe(
            Effect.mapError((cause) =>
              archiveFailure('Local source.json failed manifest validation', captureId, cause),
            ),
          )
          const validatedReceipt = yield* Effect.fromResult(
            validateBacktestSourceReceipt(existingText, existing.sha256),
          ).pipe(
            Effect.mapError((cause) =>
              archiveFailure('Existing S3 source-receipt.json failed schema/hash validation', captureId, cause),
            ),
          )
          yield* Effect.fromResult(validateBacktestSourceCuts(validatedSource, validatedReceipt)).pipe(
            Effect.mapError((cause) =>
              archiveFailure('Existing S3 source-receipt.json does not match staged source manifest', captureId, cause),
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
          expectedSourceReceiptBytes = existing.bytes.byteLength
        }

        // Mandatory full-GET SHA-256 + byte-length readback verification before committing any DB receipt.
        yield* verifyReadbackObject(s3, captureId, {
          key: dataKey,
          sha256: exported.dataSha256,
          bytes: dataBytes,
        })
        yield* verifyReadbackObject(s3, captureId, {
          key: manifestKey,
          sha256: manifestSha256,
          bytes: manifestBytes.byteLength,
        })
        yield* verifyReadbackObject(s3, captureId, {
          key: intervalKey,
          sha256: intervalSha256,
          bytes: intervalBytes.byteLength,
        })
        yield* verifyReadbackObject(s3, captureId, {
          key: sourceKey,
          sha256: sourceSha256,
          bytes: sourceBytes.byteLength,
        })
        yield* verifyReadbackObject(s3, captureId, {
          key: sourceReceiptKey,
          sha256: expectedSourceReceiptSha256,
          bytes: expectedSourceReceiptBytes,
        })

        return {
          exported,
          dataBytes,
          dataKey,
          manifestKey,
          manifestSha256,
          sourceReceiptKey,
          sourceReceiptSha256: expectedSourceReceiptSha256,
        }
      }),
    )

    const verifiedAt = DateTime.formatIso(yield* DateTime.now)
    const chunkSchemaVersion =
      staged.exported.encoding === 'ndjson-zstd' ? 'bayn.native-arrival-chunk.v2' : 'bayn.native-arrival-chunk.v1'
    const dataS3Uri = s3.s3Uri(staged.dataKey)
    const manifestS3Uri = s3.s3Uri(staged.manifestKey)
    const sourceReceiptS3Uri = s3.s3Uri(staged.sourceReceiptKey)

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
        ${staged.exported.finalChunkHash},
        ${dataS3Uri},
        ${staged.exported.dataSha256},
        ${staged.dataBytes},
        ${manifestS3Uri},
        ${staged.manifestSha256},
        ${sourceReceiptS3Uri},
        ${staged.sourceReceiptSha256},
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
      arrivalsFile: staged.exported.arrivalsFile,
      recordCount: staged.exported.recordCount,
      exportManifestHash: staged.exported.exportManifestHash,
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

    const readbackRechecked = input.skipReadbackRecheck !== true
    if (readbackRechecked) {
      const dataKey = yield* parseReceiptKeyForBucket(receipt.dataS3Uri, s3.bucket, captureId)
      const manifestKey = yield* parseReceiptKeyForBucket(receipt.manifestS3Uri, s3.bucket, captureId)
      const sourceReceiptKey = yield* parseReceiptKeyForBucket(receipt.sourceReceiptS3Uri, s3.bucket, captureId)
      yield* verifyReadbackObject(s3, captureId, {
        key: dataKey,
        sha256: receipt.dataSha256,
        bytes: receipt.dataBytes,
      })
      yield* verifyReadbackObject(s3, captureId, {
        key: manifestKey,
        sha256: receipt.manifestSha256,
      })
      yield* verifyReadbackObject(s3, captureId, {
        key: sourceReceiptKey,
        sha256: receipt.sourceReceiptSha256,
      })
    }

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
      readbackRechecked,
    }
  })
