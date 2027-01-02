import { createHash } from 'node:crypto'
import { constants as zlibConstants, zstdCompressSync } from 'node:zlib'
import type { PgClient } from '@effect/sql-pg'
import { Config, Data, DateTime, Effect, Option, Redacted, Result, Schema, Stream } from 'effect'

import { createMultiFrameZstdDecompress } from '../market-data/streaming/zstd-stream'
import {
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  Sha256Schema,
  StrictNonEmptyStringSchema,
  UtcDatabaseInstantSchema,
  strictParseOptions,
} from '../schemas'
import { createS3SigV4Client, parseS3Uri, S3SigV4Error, type S3SigV4Client } from '../storage/s3-sigv4'

export const CONTROLLER_OBSERVATION_ARCHIVE_SCHEMA_VERSION = 'bayn.controller-observation-archive.v1' as const
export const CONTROLLER_OBSERVATION_ARCHIVE_ROW_SCHEMA_VERSION = 'bayn.controller-observation-archive-row.v1' as const
export const LEGACY_CONTROLLER_OBSERVATION_PARTITION = 'execution_controller_observations_legacy' as const
export const DEFAULT_CONTROLLER_OBSERVATION_PARTITION = 'execution_controller_observations_default' as const
export const DEFAULT_CONTROLLER_OBSERVATION_ARCHIVE_MIN_AGE_DAYS = 14
export const DEFAULT_CONTROLLER_OBSERVATION_QUALIFICATION_GRACE_DAYS = 7
export const DEFAULT_CONTROLLER_OBSERVATION_ARCHIVE_KEY_PREFIX = 'controller-observations/v1'
export const DEFAULT_CONTROLLER_OBSERVATION_ARCHIVE_PAGE_SIZE = 100
export const MAX_CONTROLLER_OBSERVATION_ARCHIVE_PAGE_SIZE = 2_000
export const CONTROLLER_OBSERVATION_ARCHIVE_ZSTD_LEVEL = 3
export const CONTROLLER_OBSERVATION_DROP_LOCK_TIMEOUT = '2s' as const

const DAY_MS = 86_400_000
const PARTITION_NAME_PATTERN = /^execution_controller_observations_[a-z0-9_]+$/
const RANGE_BOUND_PATTERN = /^FOR VALUES FROM \((MINVALUE|'[^']+')\) TO \((MAXVALUE|'[^']+')\)$/
const SIGNED_BIGINT_STRING_PATTERN = /^(?:0|-?[1-9][0-9]*)$/
const UNSIGNED_BIGINT_STRING_PATTERN = /^(?:0|[1-9][0-9]*)$/
const CONTENT_LENGTH_PATTERN = /^\d+$/

const SignedBigIntStringSchema = Schema.String.check(Schema.isPattern(SIGNED_BIGINT_STRING_PATTERN))
const UnsignedBigIntStringSchema = Schema.String.check(Schema.isPattern(UNSIGNED_BIGINT_STRING_PATTERN))

export const ControllerObservationPartitionNameSchema = StrictNonEmptyStringSchema.check(
  Schema.makeFilter(
    (value: string) =>
      value.length <= 63 && PARTITION_NAME_PATTERN.test(value) && value !== DEFAULT_CONTROLLER_OBSERVATION_PARTITION,
    {
      expected: 'a non-default public.execution_controller_observations child partition identifier',
    },
  ),
)

export class ControllerObservationArchiveError extends Data.TaggedError('ControllerObservationArchiveError')<{
  readonly message: string
  readonly partitionName?: string | undefined
  readonly cause?: unknown
}> {}

export type ParsedRangePartitionBound =
  | { readonly _tag: 'Default' }
  | {
      readonly _tag: 'Range'
      readonly fromRaw: string | null
      readonly toRaw: string | null
    }

export const parseRangePartitionBoundExpression = (
  expr: string,
): Result.Result<ParsedRangePartitionBound, ControllerObservationArchiveError> => {
  const trimmed = expr.trim()
  if (trimmed === 'DEFAULT') {
    return Result.succeed({ _tag: 'Default' } as const)
  }
  const match = RANGE_BOUND_PATTERN.exec(trimmed)
  if (match === null) {
    return Result.fail(
      new ControllerObservationArchiveError({
        message: `Unrecognized PostgreSQL range partition bound expression: ${trimmed}`,
      }),
    )
  }
  const rawFrom = match[1]
  const rawTo = match[2]
  if (rawFrom === undefined || rawTo === undefined) {
    return Result.fail(
      new ControllerObservationArchiveError({
        message: `Incomplete PostgreSQL range partition bound expression: ${trimmed}`,
      }),
    )
  }
  const unquote = (token: string): string => token.slice(1, -1)
  return Result.succeed({
    _tag: 'Range',
    fromRaw: rawFrom === 'MINVALUE' ? null : unquote(rawFrom),
    toRaw: rawTo === 'MAXVALUE' ? null : unquote(rawTo),
  } as const)
}

export const ControllerObservationArchiveReceiptSchema = Schema.Struct({
  partitionName: ControllerObservationPartitionNameSchema,
  schemaVersion: Schema.Literal(CONTROLLER_OBSERVATION_ARCHIVE_SCHEMA_VERSION),
  recordedFrom: Schema.NullOr(UtcDatabaseInstantSchema),
  recordedTo: UtcDatabaseInstantSchema,
  rowCount: NonNegativeIntegerSchema,
  minObservationId: Schema.NullOr(SignedBigIntStringSchema),
  maxObservationId: Schema.NullOr(SignedBigIntStringSchema),
  dataS3Uri: StrictNonEmptyStringSchema,
  dataSha256: Sha256Schema,
  dataBytes: PositiveIntegerSchema,
  verifiedAt: UtcDatabaseInstantSchema,
  recordedAt: UtcDatabaseInstantSchema,
})
export type ControllerObservationArchiveReceipt = typeof ControllerObservationArchiveReceiptSchema.Type

export const ControllerObservationArchiveRecordSchema = Schema.Struct({
  schemaVersion: Schema.Literal(CONTROLLER_OBSERVATION_ARCHIVE_ROW_SCHEMA_VERSION),
  partitionName: ControllerObservationPartitionNameSchema,
  observationId: SignedBigIntStringSchema,
  controllerKey: StrictNonEmptyStringSchema,
  recordedAt: UtcDatabaseInstantSchema,
  status: Schema.Record(Schema.String, Schema.Unknown),
  ordersSha256: Schema.NullOr(Sha256Schema),
  ordersSourceId: Schema.NullOr(SignedBigIntStringSchema),
  calendarBlobSha256: Schema.NullOr(Sha256Schema),
  entryAbstentionBlobSha256: Schema.NullOr(Sha256Schema),
  ordersBlobSha256: Schema.NullOr(Sha256Schema),
  holdSourceBlobSha256: Schema.NullOr(Sha256Schema),
  insertedXid: Schema.NullOr(UnsignedBigIntStringSchema),
  planHash: Schema.NullOr(Schema.String),
  active: Schema.NullOr(Schema.Boolean),
  epoch: Schema.NullOr(SignedBigIntStringSchema),
  lastSequence: Schema.NullOr(SignedBigIntStringSchema),
  lastReceiptHash: Schema.NullOr(Schema.String),
  completedAt: Schema.NullOr(UtcDatabaseInstantSchema),
  executionIssuedAt: Schema.NullOr(UtcDatabaseInstantSchema),
  executionBuildSourceRevision: Schema.NullOr(Schema.String),
  executionBuildImageDigest: Schema.NullOr(Schema.String),
  hasLastPassObject: Schema.NullOr(Schema.Boolean),
})
export type ControllerObservationArchiveRecord = typeof ControllerObservationArchiveRecordSchema.Type

export interface ControllerObservationPartitionProtection {
  readonly activeGeneration: {
    readonly generationHash: string
    readonly activatedAt: string
  } | null
  readonly qualificationRegistration: {
    readonly registrationHash: string
    readonly firstOpenAt: string
    readonly lastCloseAt: string
  } | null
}

export interface ArchivableControllerObservationPartition {
  readonly partitionName: string
  readonly isLegacy: boolean
  readonly recordedFrom: string | null
  readonly recordedTo: string
  readonly settled: boolean
  readonly eligibleByAge: boolean
  readonly protectedByActiveGeneration: boolean
  readonly protectedByQualification: boolean
  readonly eligible: boolean
  readonly alreadyArchived: boolean
  readonly receipt: ControllerObservationArchiveReceipt | null
  readonly totalBytes: number
  readonly toastBytes: number
  readonly protection: ControllerObservationPartitionProtection
}

export interface ListControllerObservationPartitionsOptions {
  readonly partitionName?: string | undefined
  readonly minAgeDays?: number | undefined
  readonly qualificationGraceDays?: number | undefined
  readonly includeArchived?: boolean | undefined
  readonly limit?: number | undefined
  readonly now?: DateTime.Utc | undefined
}

export interface VerifiedControllerArchiveReadback {
  readonly dataS3Uri: string
  readonly dataSha256: string
  readonly dataBytes: number
  readonly uncompressedSha256: string
  readonly rowCount: number
  readonly minObservationId: string | null
  readonly maxObservationId: string | null
  readonly minRecordedAt: string | null
  readonly maxRecordedAt: string | null
}

export interface ArchiveControllerObservationPartitionInput {
  readonly partitionName: string
  readonly keyPrefix?: string | undefined
  readonly minAgeDays?: number | undefined
  readonly qualificationGraceDays?: number | undefined
  readonly pageSize?: number | undefined
  readonly now?: DateTime.Utc | undefined
}

export type ArchiveControllerObservationPartitionResult =
  | {
      readonly status: 'already-archived'
      readonly receipt: ControllerObservationArchiveReceipt
    }
  | {
      readonly status: 'archived'
      readonly receipt: ControllerObservationArchiveReceipt
      readonly readback: VerifiedControllerArchiveReadback
      readonly recoveredExistingS3Object: boolean
    }

export interface DropArchivedControllerObservationPartitionInput {
  readonly partitionName: string
  readonly minAgeDays?: number | undefined
  readonly qualificationGraceDays?: number | undefined
  readonly now?: DateTime.Utc | undefined
}

export interface DropArchivedControllerObservationPartitionResult {
  readonly partitionName: string
  readonly receipt: ControllerObservationArchiveReceipt
  readonly dropped: true
  readonly readbackRechecked: true
  readonly legacyOrdersSourceRefCount: number | null
  readonly lockTimeout: typeof CONTROLLER_OBSERVATION_DROP_LOCK_TIMEOUT
}

export interface PartitionRowStats {
  readonly rowCount: number
  readonly minObservationId: string | null
  readonly maxObservationId: string | null
}

const ArchiveReceiptRowSchema = Schema.Struct({
  partitionName: ControllerObservationPartitionNameSchema,
  schemaVersion: Schema.Literal(CONTROLLER_OBSERVATION_ARCHIVE_SCHEMA_VERSION),
  recordedFrom: Schema.NullOr(UtcDatabaseInstantSchema),
  recordedTo: UtcDatabaseInstantSchema,
  rowCount: UnsignedBigIntStringSchema,
  minObservationId: Schema.NullOr(SignedBigIntStringSchema),
  maxObservationId: Schema.NullOr(SignedBigIntStringSchema),
  dataS3Uri: StrictNonEmptyStringSchema,
  dataSha256: Sha256Schema,
  dataBytes: UnsignedBigIntStringSchema,
  verifiedAt: UtcDatabaseInstantSchema,
  recordedAt: UtcDatabaseInstantSchema,
})

const PartitionCatalogRowSchema = Schema.Struct({
  partitionName: Schema.String,
  boundExpr: Schema.String,
  recordedFrom: Schema.NullOr(UtcDatabaseInstantSchema),
  recordedTo: Schema.NullOr(UtcDatabaseInstantSchema),
  totalBytes: UnsignedBigIntStringSchema,
  toastBytes: UnsignedBigIntStringSchema,
  settled: Schema.Boolean,
  eligibleByAge: Schema.Boolean,
  activeGenerationHash: Schema.NullOr(Sha256Schema),
  activeGenerationActivatedAt: Schema.NullOr(UtcDatabaseInstantSchema),
  qualificationRegistrationHash: Schema.NullOr(Sha256Schema),
  qualificationFirstOpenAt: Schema.NullOr(UtcDatabaseInstantSchema),
  qualificationLastCloseAt: Schema.NullOr(UtcDatabaseInstantSchema),
})

const PagedObservationRowSchema = Schema.Struct({
  observationId: SignedBigIntStringSchema,
  controllerKey: StrictNonEmptyStringSchema,
  recordedAt: UtcDatabaseInstantSchema,
  statusJson: Schema.String,
  ordersSha256: Schema.NullOr(Sha256Schema),
  ordersSourceId: Schema.NullOr(SignedBigIntStringSchema),
  calendarBlobSha256: Schema.NullOr(Sha256Schema),
  entryAbstentionBlobSha256: Schema.NullOr(Sha256Schema),
  ordersBlobSha256: Schema.NullOr(Sha256Schema),
  holdSourceBlobSha256: Schema.NullOr(Sha256Schema),
  insertedXid: Schema.NullOr(UnsignedBigIntStringSchema),
  planHash: Schema.NullOr(Schema.String),
  active: Schema.NullOr(Schema.Boolean),
  epoch: Schema.NullOr(SignedBigIntStringSchema),
  lastSequence: Schema.NullOr(SignedBigIntStringSchema),
  lastReceiptHash: Schema.NullOr(Schema.String),
  completedAt: Schema.NullOr(UtcDatabaseInstantSchema),
  executionIssuedAt: Schema.NullOr(UtcDatabaseInstantSchema),
  executionBuildSourceRevision: Schema.NullOr(Schema.String),
  executionBuildImageDigest: Schema.NullOr(Schema.String),
  hasLastPassObject: Schema.NullOr(Schema.Boolean),
})
export type PagedControllerObservationRow = typeof PagedObservationRowSchema.Type

const PartitionAggregateRowSchema = Schema.Tuple([
  Schema.Struct({
    rowCount: UnsignedBigIntStringSchema,
    minObservationId: Schema.NullOr(SignedBigIntStringSchema),
    maxObservationId: Schema.NullOr(SignedBigIntStringSchema),
  }),
])

const CountRowSchema = Schema.Tuple([Schema.Struct({ count: UnsignedBigIntStringSchema })])

const archiveFailure = (message: string, partitionName?: string, cause?: unknown) =>
  new ControllerObservationArchiveError({ message, partitionName, cause })

const subtractDaysIso = (now: DateTime.Utc, days: number): string =>
  DateTime.formatIso(DateTime.makeUnsafe(DateTime.toEpochMillis(now) - days * DAY_MS))

const decodeSafeNonNegativeInteger = (
  raw: string,
  label: string,
  partitionName?: string,
): Effect.Effect<number, ControllerObservationArchiveError> =>
  Effect.gen(function* () {
    const parsed = Number(raw)
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      return yield* archiveFailure(`Invalid non-negative integer for ${label}: ${raw}`, partitionName)
    }
    return parsed
  })

const decodeArchiveReceiptRow = (
  row: typeof ArchiveReceiptRowSchema.Type,
): Effect.Effect<ControllerObservationArchiveReceipt, ControllerObservationArchiveError> =>
  Effect.gen(function* () {
    const rowCount = yield* decodeSafeNonNegativeInteger(row.rowCount, 'row_count', row.partitionName)
    const dataBytes = yield* decodeSafeNonNegativeInteger(row.dataBytes, 'data_bytes', row.partitionName)
    if (dataBytes <= 0) {
      return yield* archiveFailure('Archive receipt data_bytes must be positive', row.partitionName)
    }
    if (rowCount === 0 && (row.minObservationId !== null || row.maxObservationId !== null)) {
      return yield* archiveFailure(
        'Zero-row archive receipt must have null min_observation_id and max_observation_id',
        row.partitionName,
      )
    }
    if (
      rowCount > 0 &&
      (row.minObservationId === null ||
        row.maxObservationId === null ||
        BigInt(row.minObservationId) > BigInt(row.maxObservationId))
    ) {
      return yield* archiveFailure(
        'Non-empty archive receipt has invalid min_observation_id / max_observation_id bounds',
        row.partitionName,
      )
    }
    return yield* Schema.decodeUnknownEffect(
      ControllerObservationArchiveReceiptSchema,
      strictParseOptions,
    )({
      ...row,
      rowCount,
      dataBytes,
    }).pipe(
      Effect.mapError((cause) =>
        archiveFailure(
          'Stored controller observation archive receipt failed schema validation',
          row.partitionName,
          cause,
        ),
      ),
    )
  })

export const normalizeControllerArchiveKeyPrefix = (
  raw: string | undefined,
): Effect.Effect<string, ControllerObservationArchiveError> =>
  Effect.gen(function* () {
    const trimmed = (raw ?? DEFAULT_CONTROLLER_OBSERVATION_ARCHIVE_KEY_PREFIX).trim().replace(/^\/+|\/+$/g, '')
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

export const controllerObservationArchiveObjectKey = (keyPrefix: string, partitionName: string): string =>
  `${keyPrefix}/${partitionName}.ndjson.zst`

const validatePartitionName = (partitionName: string): Effect.Effect<string, ControllerObservationArchiveError> =>
  Schema.decodeUnknownEffect(ControllerObservationPartitionNameSchema)(partitionName).pipe(
    Effect.mapError((cause) =>
      archiveFailure(
        `Invalid controller observation partition name (DEFAULT partition cannot be archived or dropped): ${partitionName}`,
        partitionName,
        cause,
      ),
    ),
  )

export const serializeControllerObservationArchiveRecord = (
  partitionName: string,
  row: PagedControllerObservationRow,
): Result.Result<string, ControllerObservationArchiveError> => {
  const statusJson = row.statusJson
  if (
    !statusJson.startsWith('{') ||
    !statusJson.endsWith('}') ||
    statusJson.includes('\n') ||
    statusJson.includes('\r')
  ) {
    return Result.fail(
      archiveFailure(
        `Replayed controller observation status for observation_id=${row.observationId} is not a single-line JSON object`,
        partitionName,
      ),
    )
  }
  // Emit a deterministic single-line JSON record preserving PostgreSQL jsonb::text numeric precision verbatim.
  const prefix = JSON.stringify({
    schemaVersion: CONTROLLER_OBSERVATION_ARCHIVE_ROW_SCHEMA_VERSION,
    partitionName,
    observationId: row.observationId,
    controllerKey: row.controllerKey,
    recordedAt: row.recordedAt,
  })
  const suffix = JSON.stringify({
    ordersSha256: row.ordersSha256,
    ordersSourceId: row.ordersSourceId,
    calendarBlobSha256: row.calendarBlobSha256,
    entryAbstentionBlobSha256: row.entryAbstentionBlobSha256,
    ordersBlobSha256: row.ordersBlobSha256,
    holdSourceBlobSha256: row.holdSourceBlobSha256,
    insertedXid: row.insertedXid,
    planHash: row.planHash,
    active: row.active,
    epoch: row.epoch,
    lastSequence: row.lastSequence,
    lastReceiptHash: row.lastReceiptHash,
    completedAt: row.completedAt,
    executionIssuedAt: row.executionIssuedAt,
    executionBuildSourceRevision: row.executionBuildSourceRevision,
    executionBuildImageDigest: row.executionBuildImageDigest,
    hasLastPassObject: row.hasLastPassObject,
  })
  return Result.succeed(`${prefix.slice(0, -1)},"status":${statusJson},${suffix.slice(1)}\n`)
}

const zstdCompressOptions = {
  params: {
    [zlibConstants.ZSTD_c_compressionLevel]: CONTROLLER_OBSERVATION_ARCHIVE_ZSTD_LEVEL,
    [zlibConstants.ZSTD_c_checksumFlag]: 1,
  },
} as const

const compressZstdFrame = (payload: Uint8Array): Uint8Array => zstdCompressSync(payload, zstdCompressOptions)

export const controllerObservationArchiveClient = Effect.gen(function* () {
  const endpoint = yield* Config.option(
    Config.schema(StrictNonEmptyStringSchema, 'BAYN_CONTROLLER_ARCHIVE_ENDPOINT'),
  ).pipe(
    Effect.flatMap(
      Option.match({
        onSome: Effect.succeed,
        onNone: () => Config.schema(StrictNonEmptyStringSchema, 'BAYN_RESEARCH_CAPTURE_ENDPOINT'),
      }),
    ),
  )
  const bucket = yield* Config.option(Config.schema(StrictNonEmptyStringSchema, 'BAYN_CONTROLLER_ARCHIVE_BUCKET')).pipe(
    Effect.flatMap(
      Option.match({
        onSome: Effect.succeed,
        onNone: () => Config.schema(StrictNonEmptyStringSchema, 'BAYN_RESEARCH_CAPTURE_BUCKET'),
      }),
    ),
  )
  const accessKeyId = yield* Config.Redacted('AWS_ACCESS_KEY_ID')
  const secretAccessKey = yield* Config.Redacted('AWS_SECRET_ACCESS_KEY')
  const sessionToken = yield* Config.option(Config.Redacted('AWS_SESSION_TOKEN'))
  const region = yield* Config.option(Config.schema(StrictNonEmptyStringSchema, 'AWS_REGION'))
  return yield* Effect.try({
    try: () =>
      createS3SigV4Client({
        endpoint,
        bucket,
        region: Option.getOrUndefined(region),
        accessKeyId: Redacted.value(accessKeyId),
        secretAccessKey: Redacted.value(secretAccessKey),
        sessionToken: Option.isSome(sessionToken) ? Redacted.value(sessionToken.value) : undefined,
      }),
    catch: (cause) => archiveFailure('Invalid controller observation archive S3 configuration', undefined, cause),
  })
})

export const readControllerObservationArchiveReceipt = (
  sql: PgClient.PgClient,
  partitionName: string,
): Effect.Effect<ControllerObservationArchiveReceipt | null, ControllerObservationArchiveError> =>
  Effect.gen(function* () {
    const validName = yield* validatePartitionName(partitionName)
    const rows = yield* sql`SELECT
        partition_name AS "partitionName",
        schema_version AS "schemaVersion",
        CASE
          WHEN recorded_from IS NULL THEN NULL
          ELSE to_char(recorded_from AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
        END AS "recordedFrom",
        to_char(recorded_to AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "recordedTo",
        row_count::text AS "rowCount",
        min_observation_id::text AS "minObservationId",
        max_observation_id::text AS "maxObservationId",
        data_s3_uri AS "dataS3Uri",
        data_sha256 AS "dataSha256",
        data_bytes::text AS "dataBytes",
        to_char(verified_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "verifiedAt",
        to_char(recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "recordedAt"
      FROM public.execution_controller_observation_archives
      WHERE partition_name = ${validName}`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(ArchiveReceiptRowSchema), strictParseOptions)),
      Effect.mapError((cause) =>
        archiveFailure('Failed to read execution_controller_observation_archives receipt', validName, cause),
      ),
    )
    const row = rows[0]
    return row === undefined ? null : yield* decodeArchiveReceiptRow(row)
  })

const readAllArchiveReceiptsMap = (
  sql: PgClient.PgClient,
): Effect.Effect<ReadonlyMap<string, ControllerObservationArchiveReceipt>, ControllerObservationArchiveError> =>
  Effect.gen(function* () {
    const rows = yield* sql`SELECT
        partition_name AS "partitionName",
        schema_version AS "schemaVersion",
        CASE
          WHEN recorded_from IS NULL THEN NULL
          ELSE to_char(recorded_from AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
        END AS "recordedFrom",
        to_char(recorded_to AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "recordedTo",
        row_count::text AS "rowCount",
        min_observation_id::text AS "minObservationId",
        max_observation_id::text AS "maxObservationId",
        data_s3_uri AS "dataS3Uri",
        data_sha256 AS "dataSha256",
        data_bytes::text AS "dataBytes",
        to_char(verified_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "verifiedAt",
        to_char(recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "recordedAt"
      FROM public.execution_controller_observation_archives`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(ArchiveReceiptRowSchema), strictParseOptions)),
      Effect.mapError((cause) =>
        archiveFailure('Failed to read execution_controller_observation_archives receipts', undefined, cause),
      ),
    )
    const map = new Map<string, ControllerObservationArchiveReceipt>()
    for (const row of rows) {
      map.set(row.partitionName, yield* decodeArchiveReceiptRow(row))
    }
    return map
  })

export const inspectControllerObservationPartitions = (
  sql: PgClient.PgClient,
  options: Omit<ListControllerObservationPartitionsOptions, 'includeArchived' | 'limit'> = {},
): Effect.Effect<readonly ArchivableControllerObservationPartition[], ControllerObservationArchiveError> =>
  Effect.gen(function* () {
    const minAgeDays = yield* Schema.decodeUnknownEffect(NonNegativeIntegerSchema)(
      options.minAgeDays ?? DEFAULT_CONTROLLER_OBSERVATION_ARCHIVE_MIN_AGE_DAYS,
    ).pipe(Effect.mapError((cause) => archiveFailure('minAgeDays must be a non-negative integer', undefined, cause)))
    const qualificationGraceDays = yield* Schema.decodeUnknownEffect(NonNegativeIntegerSchema)(
      options.qualificationGraceDays ?? DEFAULT_CONTROLLER_OBSERVATION_QUALIFICATION_GRACE_DAYS,
    ).pipe(
      Effect.mapError((cause) =>
        archiveFailure('qualificationGraceDays must be a non-negative integer', undefined, cause),
      ),
    )
    const filterName = options.partitionName === undefined ? null : yield* validatePartitionName(options.partitionName)
    const now = options.now ?? (yield* DateTime.now)
    const nowIso = DateTime.formatIso(now)
    const ageCutoffIso = subtractDaysIso(now, minAgeDays)
    const qualificationCutoffIso = subtractDaysIso(now, qualificationGraceDays)

    const receipts = yield* readAllArchiveReceiptsMap(sql)
    const rows = yield* sql`WITH raw_partitions AS (
        SELECT
          c.oid,
          c.relname AS partition_name,
          pg_get_expr(c.relpartbound, c.oid) AS bound_expr,
          pg_total_relation_size(c.oid) AS total_bytes,
          CASE
            WHEN c.reltoastrelid <> 0 THEN pg_total_relation_size(c.reltoastrelid)
            ELSE 0
          END AS toast_bytes
        FROM pg_inherits AS inh
        JOIN pg_class AS c ON c.oid = inh.inhrelid
        JOIN pg_namespace AS n ON n.oid = c.relnamespace
        WHERE inh.inhparent = 'public.execution_controller_observations'::regclass
          AND n.nspname = 'public'
          AND c.relkind = 'r'
          AND (${filterName}::text IS NULL OR c.relname = ${filterName}::text)
      ),
      parsed_bounds AS (
        SELECT
          p.partition_name,
          p.bound_expr,
          p.total_bytes,
          p.toast_bytes,
          CASE
            WHEN p.bound_expr = 'DEFAULT' THEN NULL
            WHEN (regexp_match(p.bound_expr, '^FOR VALUES FROM \\((MINVALUE|''[^'']+'')\\) TO \\((MAXVALUE|''[^'']+'')\\)$'))[1] = 'MINVALUE'
              THEN NULL
            ELSE btrim(
              (regexp_match(p.bound_expr, '^FOR VALUES FROM \\((MINVALUE|''[^'']+'')\\) TO \\((MAXVALUE|''[^'']+'')\\)$'))[1],
              ''''
            )::timestamptz
          END AS recorded_from_ts,
          CASE
            WHEN p.bound_expr = 'DEFAULT' THEN NULL
            WHEN (regexp_match(p.bound_expr, '^FOR VALUES FROM \\((MINVALUE|''[^'']+'')\\) TO \\((MAXVALUE|''[^'']+'')\\)$'))[2] = 'MAXVALUE'
              THEN NULL
            ELSE btrim(
              (regexp_match(p.bound_expr, '^FOR VALUES FROM \\((MINVALUE|''[^'']+'')\\) TO \\((MAXVALUE|''[^'']+'')\\)$'))[2],
              ''''
            )::timestamptz
          END AS recorded_to_ts
        FROM raw_partitions AS p
        WHERE p.bound_expr <> 'DEFAULT'
          AND p.partition_name <> ${DEFAULT_CONTROLLER_OBSERVATION_PARTITION}
      )
      SELECT
        b.partition_name AS "partitionName",
        b.bound_expr AS "boundExpr",
        CASE
          WHEN b.recorded_from_ts IS NULL THEN NULL
          ELSE to_char(b.recorded_from_ts AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
        END AS "recordedFrom",
        CASE
          WHEN b.recorded_to_ts IS NULL THEN NULL
          ELSE to_char(b.recorded_to_ts AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
        END AS "recordedTo",
        b.total_bytes::text AS "totalBytes",
        b.toast_bytes::text AS "toastBytes",
        (b.recorded_to_ts IS NOT NULL AND b.recorded_to_ts <= ${nowIso}::timestamptz) AS settled,
        (b.recorded_to_ts IS NOT NULL AND b.recorded_to_ts <= ${ageCutoffIso}::timestamptz) AS "eligibleByAge",
        active_gen.generation_hash AS "activeGenerationHash",
        CASE
          WHEN active_gen.activated_at IS NULL THEN NULL
          ELSE to_char(active_gen.activated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
        END AS "activeGenerationActivatedAt",
        qual_reg.registration_hash AS "qualificationRegistrationHash",
        CASE
          WHEN qual_reg.first_open_at IS NULL THEN NULL
          ELSE to_char(qual_reg.first_open_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
        END AS "qualificationFirstOpenAt",
        CASE
          WHEN qual_reg.last_close_at IS NULL THEN NULL
          ELSE to_char(qual_reg.last_close_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
        END AS "qualificationLastCloseAt"
      FROM parsed_bounds AS b
      LEFT JOIN LATERAL (
        SELECT g.generation_hash, g.activated_at
        FROM public.authority_state AS s
        JOIN public.authority_generations AS g ON g.generation_hash = s.generation_hash
        WHERE b.recorded_to_ts IS NOT NULL
          AND b.recorded_to_ts > g.activated_at
        ORDER BY g.activated_at ASC
        LIMIT 1
      ) AS active_gen ON true
      LEFT JOIN LATERAL (
        SELECT r.registration_hash, r.first_open_at, r.last_close_at
        FROM public.system_qualification_registrations AS r
        WHERE r.last_close_at >= ${qualificationCutoffIso}::timestamptz
          AND b.recorded_to_ts IS NOT NULL
          AND b.recorded_to_ts > r.first_open_at
          AND (b.recorded_from_ts IS NULL OR b.recorded_from_ts <= r.last_close_at)
        ORDER BY r.last_close_at DESC, r.registration_hash ASC
        LIMIT 1
      ) AS qual_reg ON true
      ORDER BY b.recorded_to_ts ASC NULLS LAST, b.partition_name ASC`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(PartitionCatalogRowSchema), strictParseOptions)),
      Effect.mapError((cause) =>
        archiveFailure(
          'Failed to inspect public.execution_controller_observations partitions',
          filterName ?? undefined,
          cause,
        ),
      ),
    )

    const result: ArchivableControllerObservationPartition[] = []
    for (const row of rows) {
      const validName = yield* validatePartitionName(row.partitionName)
      const parsedBound = yield* Effect.fromResult(parseRangePartitionBoundExpression(row.boundExpr))
      if (parsedBound._tag !== 'Range' || parsedBound.toRaw === null || row.recordedTo === null) {
        return yield* archiveFailure(
          `Partition ${validName} does not have a finite upper RANGE bound: ${row.boundExpr}`,
          validName,
        )
      }
      const totalBytes = yield* decodeSafeNonNegativeInteger(row.totalBytes, 'totalBytes', validName)
      const toastBytes = yield* decodeSafeNonNegativeInteger(row.toastBytes, 'toastBytes', validName)
      const receipt = receipts.get(validName) ?? null
      const activeGeneration =
        row.activeGenerationHash !== null && row.activeGenerationActivatedAt !== null
          ? {
              generationHash: row.activeGenerationHash,
              activatedAt: row.activeGenerationActivatedAt,
            }
          : null
      const qualificationRegistration =
        row.qualificationRegistrationHash !== null &&
        row.qualificationFirstOpenAt !== null &&
        row.qualificationLastCloseAt !== null
          ? {
              registrationHash: row.qualificationRegistrationHash,
              firstOpenAt: row.qualificationFirstOpenAt,
              lastCloseAt: row.qualificationLastCloseAt,
            }
          : null
      const protectedByActiveGeneration = activeGeneration !== null
      const protectedByQualification = qualificationRegistration !== null
      const eligible = row.settled && row.eligibleByAge && !protectedByActiveGeneration && !protectedByQualification

      result.push({
        partitionName: validName,
        isLegacy: validName === LEGACY_CONTROLLER_OBSERVATION_PARTITION,
        recordedFrom: row.recordedFrom,
        recordedTo: row.recordedTo,
        settled: row.settled,
        eligibleByAge: row.eligibleByAge,
        protectedByActiveGeneration,
        protectedByQualification,
        eligible,
        alreadyArchived: receipt !== null,
        receipt,
        totalBytes,
        toastBytes,
        protection: {
          activeGeneration,
          qualificationRegistration,
        },
      })
    }
    return result
  })

export const listArchivableControllerObservationPartitions = (
  sql: PgClient.PgClient,
  options: ListControllerObservationPartitionsOptions = {},
): Effect.Effect<readonly ArchivableControllerObservationPartition[], ControllerObservationArchiveError> =>
  Effect.gen(function* () {
    const limit = yield* Schema.decodeUnknownEffect(PositiveIntegerSchema)(options.limit ?? 100).pipe(
      Effect.mapError((cause) => archiveFailure('limit must be a positive integer', undefined, cause)),
    )
    const includeArchived = options.includeArchived === true
    const inspected = yield* inspectControllerObservationPartitions(sql, {
      partitionName: options.partitionName,
      minAgeDays: options.minAgeDays,
      qualificationGraceDays: options.qualificationGraceDays,
      now: options.now,
    })
    return inspected
      .filter((partition) => partition.eligible && (includeArchived || !partition.alreadyArchived))
      .slice(0, limit)
  })

export const countNonLegacyOrdersSourceReferences = (
  sql: PgClient.PgClient,
): Effect.Effect<number, ControllerObservationArchiveError> =>
  Effect.gen(function* () {
    const [row] = yield* sql`SELECT count(*)::text AS count
      FROM public.execution_controller_observations
      WHERE tableoid <> 'public.execution_controller_observations_legacy'::regclass
        AND orders_source_id IS NOT NULL`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(CountRowSchema, strictParseOptions)),
      Effect.mapError((cause) =>
        archiveFailure(
          'Failed to verify non-legacy orders_source_id guard before detaching execution_controller_observations_legacy',
          LEGACY_CONTROLLER_OBSERVATION_PARTITION,
          cause,
        ),
      ),
    )
    return yield* decodeSafeNonNegativeInteger(
      row.count,
      'non-legacy orders_source_id reference count',
      LEGACY_CONTROLLER_OBSERVATION_PARTITION,
    )
  })

export const readPartitionRowStats = (
  sql: PgClient.PgClient,
  partition: Pick<ArchivableControllerObservationPartition, 'partitionName' | 'recordedFrom' | 'recordedTo'>,
): Effect.Effect<PartitionRowStats, ControllerObservationArchiveError> =>
  Effect.gen(function* () {
    const validName = yield* validatePartitionName(partition.partitionName)
    const regclass = `public.${validName}`
    const recordedFromPredicate =
      partition.recordedFrom === null ? sql`true` : sql`o.recorded_at >= ${partition.recordedFrom}::timestamptz`
    const [row] = yield* sql`SELECT
        count(*)::text AS "rowCount",
        min(o.observation_id)::text AS "minObservationId",
        max(o.observation_id)::text AS "maxObservationId"
      FROM public.execution_controller_observations AS o
      WHERE o.tableoid = ${regclass}::regclass
        AND ${recordedFromPredicate}
        AND o.recorded_at < ${partition.recordedTo}::timestamptz`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(PartitionAggregateRowSchema, strictParseOptions)),
      Effect.mapError((cause) =>
        archiveFailure('Failed to compute live partition row count and observation_id bounds', validName, cause),
      ),
    )
    const rowCount = yield* decodeSafeNonNegativeInteger(row.rowCount, 'rowCount', validName)
    return {
      rowCount,
      minObservationId: row.minObservationId,
      maxObservationId: row.maxObservationId,
    }
  })

const assertPartitionEligible = (
  partition: ArchivableControllerObservationPartition,
  minAgeDays: number,
): Effect.Effect<void, ControllerObservationArchiveError> =>
  Effect.gen(function* () {
    if (!partition.settled) {
      return yield* archiveFailure(
        `Partition ${partition.partitionName} is not settled (recorded_to=${partition.recordedTo} is in the future)`,
        partition.partitionName,
      )
    }
    if (!partition.eligibleByAge) {
      return yield* archiveFailure(
        `Partition ${partition.partitionName} is younger than minAgeDays=${minAgeDays} (recorded_to=${partition.recordedTo})`,
        partition.partitionName,
      )
    }
    if (partition.protection.activeGeneration !== null) {
      return yield* archiveFailure(
        `Partition ${partition.partitionName} overlaps active authority generation ${partition.protection.activeGeneration.generationHash} (activated_at=${partition.protection.activeGeneration.activatedAt}, recorded_to=${partition.recordedTo})`,
        partition.partitionName,
      )
    }
    if (partition.protection.qualificationRegistration !== null) {
      return yield* archiveFailure(
        `Partition ${partition.partitionName} is protected by qualification registration ${partition.protection.qualificationRegistration.registrationHash} (${partition.protection.qualificationRegistration.firstOpenAt}..${partition.protection.qualificationRegistration.lastCloseAt})`,
        partition.partitionName,
      )
    }
  })

const fetchPartitionPage = (
  sql: PgClient.PgClient,
  partition: Pick<ArchivableControllerObservationPartition, 'partitionName' | 'recordedFrom' | 'recordedTo'>,
  after: { readonly observationId: string; readonly recordedAt: string } | null,
  pageSize: number,
): Effect.Effect<readonly PagedControllerObservationRow[], ControllerObservationArchiveError> => {
  const regclass = `public.${partition.partitionName}`
  const recordedFromPredicate =
    partition.recordedFrom === null ? sql`true` : sql`o.recorded_at >= ${partition.recordedFrom}::timestamptz`
  const cursorPredicate =
    after === null
      ? sql`true`
      : sql`(o.observation_id, o.recorded_at) > (${after.observationId}::bigint, ${after.recordedAt}::timestamptz)`
  return sql`SELECT
      o.observation_id::text AS "observationId",
      o.controller_key AS "controllerKey",
      to_char(o.recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "recordedAt",
      public.replay_controller_status(o)::text AS "statusJson",
      encode(o.orders_sha256, 'hex') AS "ordersSha256",
      o.orders_source_id::text AS "ordersSourceId",
      encode(o.calendar_blob_sha256, 'hex') AS "calendarBlobSha256",
      encode(o.entry_abstention_blob_sha256, 'hex') AS "entryAbstentionBlobSha256",
      encode(o.orders_blob_sha256, 'hex') AS "ordersBlobSha256",
      encode(o.hold_source_blob_sha256, 'hex') AS "holdSourceBlobSha256",
      o.inserted_xid::text AS "insertedXid",
      o.plan_hash AS "planHash",
      o.active AS active,
      o.epoch::text AS epoch,
      o.last_sequence::text AS "lastSequence",
      o.last_receipt_hash AS "lastReceiptHash",
      CASE
        WHEN o.completed_at IS NULL THEN NULL
        ELSE to_char(o.completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
      END AS "completedAt",
      CASE
        WHEN o.execution_issued_at IS NULL THEN NULL
        ELSE to_char(o.execution_issued_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
      END AS "executionIssuedAt",
      o.execution_build_source_revision AS "executionBuildSourceRevision",
      o.execution_build_image_digest AS "executionBuildImageDigest",
      o.has_last_pass_object AS "hasLastPassObject"
    FROM public.execution_controller_observations AS o
    WHERE o.tableoid = ${regclass}::regclass
      AND ${recordedFromPredicate}
      AND o.recorded_at < ${partition.recordedTo}::timestamptz
      AND ${cursorPredicate}
    ORDER BY o.observation_id ASC, o.recorded_at ASC
    LIMIT ${pageSize}`.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(PagedObservationRowSchema), strictParseOptions)),
    Effect.mapError((cause) =>
      archiveFailure(
        'Failed streaming replayed controller observations from partition',
        partition.partitionName,
        cause,
      ),
    ),
  )
}

interface StreamedPartitionSummary {
  readonly rowCount: number
  readonly minObservationId: string | null
  readonly maxObservationId: string | null
  readonly minRecordedAt: string | null
  readonly maxRecordedAt: string | null
  readonly uncompressedSha256: string
  readonly compressedSha256: string
  readonly compressedBytes: number
}

const buildCompressedPartitionStream = (
  sql: PgClient.PgClient,
  partition: Pick<ArchivableControllerObservationPartition, 'partitionName' | 'recordedFrom' | 'recordedTo'>,
  pageSize: number,
): {
  readonly stream: Stream.Stream<Uint8Array, ControllerObservationArchiveError>
  readonly finalizeSummary: () => StreamedPartitionSummary
} => {
  const uncompressedHash = createHash('sha256')
  const compressedHash = createHash('sha256')
  let rowCount = 0
  let minObservationId: string | null = null
  let maxObservationId: string | null = null
  let minRecordedAt: string | null = null
  let maxRecordedAt: string | null = null
  let compressedBytes = 0
  let emittedFrames = 0

  type PageState = {
    readonly cursor: { readonly observationId: string; readonly recordedAt: string } | null
    readonly done: boolean
  }

  const stream = Stream.paginate({ cursor: null, done: false } as PageState, (state) =>
    Effect.gen(function* () {
      if (state.done) {
        return [[] as readonly Uint8Array[], Option.none<PageState>()] as const
      }
      const rows = yield* fetchPartitionPage(sql, partition, state.cursor, pageSize)
      if (rows.length === 0) {
        if (emittedFrames === 0) {
          const emptyFrame = compressZstdFrame(Buffer.alloc(0))
          compressedHash.update(emptyFrame)
          compressedBytes += emptyFrame.byteLength
          emittedFrames += 1
          return [[emptyFrame] as readonly Uint8Array[], Option.none<PageState>()] as const
        }
        return [[] as readonly Uint8Array[], Option.none<PageState>()] as const
      }

      const lines: string[] = []
      for (const row of rows) {
        if (partition.recordedFrom !== null && row.recordedAt < partition.recordedFrom) {
          return yield* archiveFailure(
            `Observation ${row.observationId} recorded_at=${row.recordedAt} precedes partition lower bound ${partition.recordedFrom}`,
            partition.partitionName,
          )
        }
        if (row.recordedAt >= partition.recordedTo) {
          return yield* archiveFailure(
            `Observation ${row.observationId} recorded_at=${row.recordedAt} is outside partition upper bound ${partition.recordedTo}`,
            partition.partitionName,
          )
        }
        const line = yield* Effect.fromResult(serializeControllerObservationArchiveRecord(partition.partitionName, row))
        lines.push(line)
        rowCount += 1
        if (minObservationId === null || BigInt(row.observationId) < BigInt(minObservationId)) {
          minObservationId = row.observationId
        }
        if (maxObservationId === null || BigInt(row.observationId) > BigInt(maxObservationId)) {
          maxObservationId = row.observationId
        }
        if (minRecordedAt === null || row.recordedAt < minRecordedAt) {
          minRecordedAt = row.recordedAt
        }
        if (maxRecordedAt === null || row.recordedAt > maxRecordedAt) {
          maxRecordedAt = row.recordedAt
        }
      }

      const rawPage = Buffer.from(lines.join(''), 'utf8')
      uncompressedHash.update(rawPage)
      const frame = compressZstdFrame(rawPage)
      compressedHash.update(frame)
      compressedBytes += frame.byteLength
      emittedFrames += 1

      const last = rows.at(-1)
      const next: Option.Option<PageState> =
        rows.length < pageSize || last === undefined
          ? Option.none()
          : Option.some({
              cursor: { observationId: last.observationId, recordedAt: last.recordedAt },
              done: false,
            })
      return [[frame] as readonly Uint8Array[], next] as const
    }),
  )

  return {
    stream,
    finalizeSummary: () => ({
      rowCount,
      minObservationId,
      maxObservationId,
      minRecordedAt,
      maxRecordedAt,
      uncompressedSha256: uncompressedHash.digest('hex'),
      compressedSha256: compressedHash.digest('hex'),
      compressedBytes,
    }),
  }
}

const putObjectAllowingExisting = (
  s3: S3SigV4Client,
  partitionName: string,
  input: {
    readonly key: string
    readonly body: AsyncIterable<Uint8Array>
    readonly contentType: string
  },
): Effect.Effect<{ readonly existed: boolean }, ControllerObservationArchiveError> =>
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
    catch: (cause) => archiveFailure(`S3 upload failed for ${input.key}`, partitionName, cause),
  })

const parseContentLengthHeader = (value: string | null): number | null => {
  if (value === null) return null
  const trimmed = value.trim()
  if (!CONTENT_LENGTH_PATTERN.test(trimmed)) return null
  const parsed = Number(trimmed)
  return Number.isSafeInteger(parsed) ? parsed : null
}

const parseReceiptKeyForBucket = (
  uri: string,
  expectedBucket: string,
  partitionName: string,
): Effect.Effect<string, ControllerObservationArchiveError> =>
  Effect.try({
    try: () => {
      const parsed = parseS3Uri(uri)
      if (parsed.bucket !== expectedBucket) {
        throw archiveFailure(
          `Archive receipt URI bucket ${parsed.bucket} differs from configured S3 bucket ${expectedBucket}`,
          partitionName,
        )
      }
      return parsed.key
    },
    catch: (cause) =>
      cause instanceof ControllerObservationArchiveError
        ? cause
        : archiveFailure(`Invalid S3 URI in archive receipt: ${uri}`, partitionName, cause),
  })

export interface VerifyControllerArchiveReadbackInput {
  readonly partitionName: string
  readonly recordedFrom: string | null
  readonly recordedTo: string
  readonly key: string
  readonly expectedDataSha256?: string | undefined
  readonly expectedDataBytes?: number | undefined
  readonly expectedUncompressedSha256?: string | undefined
  readonly expectedRowCount?: number | undefined
  readonly expectedMinObservationId?: string | null | undefined
  readonly expectedMaxObservationId?: string | null | undefined
  readonly expectedMinRecordedAt?: string | null | undefined
  readonly expectedMaxRecordedAt?: string | null | undefined
}

const decodeArchiveRecordSync = Schema.decodeUnknownSync(ControllerObservationArchiveRecordSchema, strictParseOptions)

export const verifyControllerObservationArchiveS3Readback = (
  s3: S3SigV4Client,
  input: VerifyControllerArchiveReadbackInput,
): Effect.Effect<VerifiedControllerArchiveReadback, ControllerObservationArchiveError> =>
  Effect.gen(function* () {
    const validName = yield* validatePartitionName(input.partitionName)
    const verified = yield* Effect.tryPromise({
      try: async (signal) => {
        const response = await s3.getObjectStream({ key: input.key, signal })
        const contentLength = parseContentLengthHeader(response.headers.get('content-length'))
        if (response.body === null) {
          throw archiveFailure(`S3 GET response missing body stream for ${input.key}`, validName)
        }

        const reader = response.body.getReader()
        const decompressor = createMultiFrameZstdDecompress()
        const compressedHash = createHash('sha256')
        const uncompressedHash = createHash('sha256')
        const decoder = new TextDecoder('utf-8', { fatal: true })

        let compressedBytes = 0
        let rowCount = 0
        let minObservationId: string | null = null
        let maxObservationId: string | null = null
        let minRecordedAt: string | null = null
        let maxRecordedAt: string | null = null
        let previousObservationId: bigint | null = null
        let previousRecordedAt: string | null = null
        let lineBuffer = ''
        let consumerError: unknown

        const processLine = (line: string): void => {
          if (line.length === 0) {
            throw archiveFailure(`Empty NDJSON line encountered in archived object ${input.key}`, validName)
          }
          let parsedJson: unknown
          try {
            parsedJson = JSON.parse(line)
          } catch (cause) {
            throw archiveFailure(`Malformed JSON line in archived object ${input.key}`, validName, cause)
          }
          let record: ControllerObservationArchiveRecord
          try {
            record = decodeArchiveRecordSync(parsedJson)
          } catch (cause) {
            throw archiveFailure(`Archived observation line failed schema validation in ${input.key}`, validName, cause)
          }
          if (record.partitionName !== validName) {
            throw archiveFailure(
              `Archived observation partitionName ${record.partitionName} differs from expected ${validName}`,
              validName,
            )
          }
          if (input.recordedFrom !== null && record.recordedAt < input.recordedFrom) {
            throw archiveFailure(
              `Archived observation ${record.observationId} recordedAt=${record.recordedAt} precedes partition recorded_from=${input.recordedFrom}`,
              validName,
            )
          }
          if (record.recordedAt >= input.recordedTo) {
            throw archiveFailure(
              `Archived observation ${record.observationId} recordedAt=${record.recordedAt} is not below partition recorded_to=${input.recordedTo}`,
              validName,
            )
          }
          const obsId = BigInt(record.observationId)
          if (
            previousObservationId !== null &&
            previousRecordedAt !== null &&
            (obsId < previousObservationId ||
              (obsId === previousObservationId && record.recordedAt <= previousRecordedAt))
          ) {
            throw archiveFailure(
              `Archived observations are not strictly ordered by (observation_id, recorded_at) at observation_id=${record.observationId}`,
              validName,
            )
          }
          previousObservationId = obsId
          previousRecordedAt = record.recordedAt
          rowCount += 1
          if (minObservationId === null || obsId < BigInt(minObservationId)) {
            minObservationId = record.observationId
          }
          if (maxObservationId === null || obsId > BigInt(maxObservationId)) {
            maxObservationId = record.observationId
          }
          if (minRecordedAt === null || record.recordedAt < minRecordedAt) {
            minRecordedAt = record.recordedAt
          }
          if (maxRecordedAt === null || record.recordedAt > maxRecordedAt) {
            maxRecordedAt = record.recordedAt
          }
        }

        const waitForDrainOrClose = (): Promise<void> =>
          new Promise<void>((resolve, reject) => {
            if (decompressor.destroyed || decompressor.errored !== null) {
              reject(decompressor.errored ?? new Error('Decompressor destroyed'))
              return
            }
            const cleanup = () => {
              decompressor.off('drain', onDrain)
              decompressor.off('error', onError)
              decompressor.off('close', onClose)
            }
            const onDrain = () => {
              cleanup()
              resolve()
            }
            const onError = (err: Error) => {
              cleanup()
              reject(err)
            }
            const onClose = () => {
              cleanup()
              if (decompressor.errored !== null) reject(decompressor.errored)
              else resolve()
            }
            decompressor.once('drain', onDrain)
            decompressor.once('error', onError)
            decompressor.once('close', onClose)
          })

        const consumePromise = (async () => {
          try {
            for await (const rawChunk of decompressor) {
              const bytes = rawChunk instanceof Uint8Array ? rawChunk : Buffer.from(rawChunk)
              uncompressedHash.update(bytes)
              lineBuffer += decoder.decode(bytes, { stream: true })
              let newlineIndex = lineBuffer.indexOf('\n')
              while (newlineIndex !== -1) {
                const line = lineBuffer.slice(0, newlineIndex)
                lineBuffer = lineBuffer.slice(newlineIndex + 1)
                processLine(line)
                newlineIndex = lineBuffer.indexOf('\n')
              }
            }
            lineBuffer += decoder.decode()
            if (lineBuffer.length > 0) {
              throw archiveFailure(`Archived NDJSON stream in ${input.key} ended without trailing newline`, validName)
            }
          } catch (cause) {
            consumerError = cause
            decompressor.destroy(cause instanceof Error ? cause : new Error(String(cause), { cause }))
            await reader.cancel().catch(() => undefined)
            throw cause
          }
        })()
        consumePromise.catch(() => undefined)

        const producePromise = (async () => {
          try {
            for (;;) {
              const next = await reader.read()
              if (next.done) break
              const chunk = next.value
              if (chunk.byteLength === 0) continue
              compressedHash.update(chunk)
              compressedBytes += chunk.byteLength
              if (!decompressor.write(chunk)) {
                await waitForDrainOrClose()
              }
              if (consumerError !== undefined) return
            }
            decompressor.end()
          } catch (cause) {
            if (consumerError === undefined) {
              decompressor.destroy(cause instanceof Error ? cause : new Error(String(cause), { cause }))
            }
            await reader.cancel().catch(() => undefined)
            throw cause
          } finally {
            reader.releaseLock()
          }
        })()
        producePromise.catch(() => undefined)

        const [produceResult, consumeResult] = await Promise.allSettled([producePromise, consumePromise])
        if (consumeResult.status === 'rejected') {
          throw consumeResult.reason
        }
        if (produceResult.status === 'rejected') {
          throw produceResult.reason
        }
        if (contentLength !== null && compressedBytes !== contentLength) {
          throw archiveFailure(
            `S3 GET readback truncated for ${input.key}: observed ${compressedBytes} bytes vs Content-Length ${contentLength}`,
            validName,
          )
        }
        if (compressedBytes <= 0) {
          throw archiveFailure(`S3 GET readback returned zero bytes for ${input.key}`, validName)
        }

        return {
          dataS3Uri: s3.s3Uri(input.key),
          dataSha256: compressedHash.digest('hex'),
          dataBytes: compressedBytes,
          uncompressedSha256: uncompressedHash.digest('hex'),
          rowCount,
          minObservationId,
          maxObservationId,
          minRecordedAt,
          maxRecordedAt,
        } satisfies VerifiedControllerArchiveReadback
      },
      catch: (cause) =>
        cause instanceof ControllerObservationArchiveError
          ? cause
          : archiveFailure(`S3 readback verification failed for ${input.key}`, validName, cause),
    })

    if (input.expectedDataSha256 !== undefined && verified.dataSha256 !== input.expectedDataSha256) {
      return yield* archiveFailure(
        `S3 readback SHA-256 mismatch for ${input.key}: expected ${input.expectedDataSha256}, observed ${verified.dataSha256}`,
        validName,
      )
    }
    if (input.expectedDataBytes !== undefined && verified.dataBytes !== input.expectedDataBytes) {
      return yield* archiveFailure(
        `S3 readback byte length mismatch for ${input.key}: expected ${input.expectedDataBytes}, observed ${verified.dataBytes}`,
        validName,
      )
    }
    if (
      input.expectedUncompressedSha256 !== undefined &&
      verified.uncompressedSha256 !== input.expectedUncompressedSha256
    ) {
      return yield* archiveFailure(
        `S3 readback decompressed NDJSON SHA-256 mismatch for ${input.key}: expected ${input.expectedUncompressedSha256}, observed ${verified.uncompressedSha256}`,
        validName,
      )
    }
    if (input.expectedRowCount !== undefined && verified.rowCount !== input.expectedRowCount) {
      return yield* archiveFailure(
        `S3 readback row count mismatch for ${input.key}: expected ${input.expectedRowCount}, observed ${verified.rowCount}`,
        validName,
      )
    }
    if (input.expectedMinObservationId !== undefined && verified.minObservationId !== input.expectedMinObservationId) {
      return yield* archiveFailure(
        `S3 readback min_observation_id mismatch for ${input.key}: expected ${String(input.expectedMinObservationId)}, observed ${String(verified.minObservationId)}`,
        validName,
      )
    }
    if (input.expectedMaxObservationId !== undefined && verified.maxObservationId !== input.expectedMaxObservationId) {
      return yield* archiveFailure(
        `S3 readback max_observation_id mismatch for ${input.key}: expected ${String(input.expectedMaxObservationId)}, observed ${String(verified.maxObservationId)}`,
        validName,
      )
    }
    if (input.expectedMinRecordedAt !== undefined && verified.minRecordedAt !== input.expectedMinRecordedAt) {
      return yield* archiveFailure(
        `S3 readback min recorded_at mismatch for ${input.key}: expected ${String(input.expectedMinRecordedAt)}, observed ${String(verified.minRecordedAt)}`,
        validName,
      )
    }
    if (input.expectedMaxRecordedAt !== undefined && verified.maxRecordedAt !== input.expectedMaxRecordedAt) {
      return yield* archiveFailure(
        `S3 readback max recorded_at mismatch for ${input.key}: expected ${String(input.expectedMaxRecordedAt)}, observed ${String(verified.maxRecordedAt)}`,
        validName,
      )
    }

    return verified
  })

const assertStatsMatch = (
  partitionName: string,
  label: string,
  expected: PartitionRowStats,
  observed: PartitionRowStats,
): Effect.Effect<void, ControllerObservationArchiveError> => {
  if (
    expected.rowCount !== observed.rowCount ||
    expected.minObservationId !== observed.minObservationId ||
    expected.maxObservationId !== observed.maxObservationId
  ) {
    return Effect.fail(
      archiveFailure(
        `${label} stats mismatch for ${partitionName}: expected (rows=${expected.rowCount}, minId=${String(expected.minObservationId)}, maxId=${String(expected.maxObservationId)}), observed (rows=${observed.rowCount}, minId=${String(observed.minObservationId)}, maxId=${String(observed.maxObservationId)})`,
        partitionName,
      ),
    )
  }
  return Effect.void
}

export const archiveControllerObservationPartition = (
  sql: PgClient.PgClient,
  s3: S3SigV4Client,
  input: ArchiveControllerObservationPartitionInput,
): Effect.Effect<ArchiveControllerObservationPartitionResult, ControllerObservationArchiveError> =>
  Effect.gen(function* () {
    const partitionName = yield* validatePartitionName(input.partitionName)
    const keyPrefix = yield* normalizeControllerArchiveKeyPrefix(input.keyPrefix)
    const minAgeDays = yield* Schema.decodeUnknownEffect(NonNegativeIntegerSchema)(
      input.minAgeDays ?? DEFAULT_CONTROLLER_OBSERVATION_ARCHIVE_MIN_AGE_DAYS,
    ).pipe(
      Effect.mapError((cause) => archiveFailure('minAgeDays must be a non-negative integer', partitionName, cause)),
    )
    const qualificationGraceDays = yield* Schema.decodeUnknownEffect(NonNegativeIntegerSchema)(
      input.qualificationGraceDays ?? DEFAULT_CONTROLLER_OBSERVATION_QUALIFICATION_GRACE_DAYS,
    ).pipe(
      Effect.mapError((cause) =>
        archiveFailure('qualificationGraceDays must be a non-negative integer', partitionName, cause),
      ),
    )
    const pageSize = yield* Schema.decodeUnknownEffect(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_CONTROLLER_OBSERVATION_ARCHIVE_PAGE_SIZE })),
    )(input.pageSize ?? DEFAULT_CONTROLLER_OBSERVATION_ARCHIVE_PAGE_SIZE).pipe(
      Effect.mapError((cause) =>
        archiveFailure(
          `pageSize must be an integer between 1 and ${MAX_CONTROLLER_OBSERVATION_ARCHIVE_PAGE_SIZE}`,
          partitionName,
          cause,
        ),
      ),
    )

    const existingReceipt = yield* readControllerObservationArchiveReceipt(sql, partitionName)
    if (existingReceipt !== null) {
      return { status: 'already-archived', receipt: existingReceipt } as const
    }

    const now = input.now ?? (yield* DateTime.now)
    const inspected = yield* inspectControllerObservationPartitions(sql, {
      partitionName,
      minAgeDays,
      qualificationGraceDays,
      now,
    })
    const partition = inspected[0]
    if (partition === undefined) {
      return yield* archiveFailure(
        `Partition ${partitionName} is not an attached non-default partition of public.execution_controller_observations`,
        partitionName,
      )
    }
    yield* assertPartitionEligible(partition, minAgeDays)

    const dataKey = controllerObservationArchiveObjectKey(keyPrefix, partitionName)
    const existingObject = yield* Effect.tryPromise({
      try: (signal) => s3.headObject({ key: dataKey, signal }),
      catch: (cause) => archiveFailure(`Failed checking existing S3 object ${dataKey}`, partitionName, cause),
    })

    let recoveredExistingS3Object = existingObject.exists
    let streamedSummary: StreamedPartitionSummary

    if (existingObject.exists) {
      const scan = buildCompressedPartitionStream(sql, partition, pageSize)
      yield* Stream.runDrain(scan.stream)
      streamedSummary = scan.finalizeSummary()
    } else {
      const uploadScan = buildCompressedPartitionStream(sql, partition, pageSize)
      const uploadResult = yield* putObjectAllowingExisting(s3, partitionName, {
        key: dataKey,
        body: yield* Stream.toAsyncIterableEffect(uploadScan.stream),
        contentType: 'application/zstd',
      })
      if (uploadResult.existed) {
        recoveredExistingS3Object = true
        const recoveryScan = buildCompressedPartitionStream(sql, partition, pageSize)
        yield* Stream.runDrain(recoveryScan.stream)
        streamedSummary = recoveryScan.finalizeSummary()
      } else {
        streamedSummary = uploadScan.finalizeSummary()
      }
    }

    if (streamedSummary.compressedBytes <= 0) {
      return yield* archiveFailure('Compressed archive stream produced zero bytes', partitionName)
    }

    // Independent full-GET readback verification BEFORE committing any receipt to Postgres.
    const readback = yield* verifyControllerObservationArchiveS3Readback(s3, {
      partitionName,
      recordedFrom: partition.recordedFrom,
      recordedTo: partition.recordedTo,
      key: dataKey,
      expectedDataSha256: recoveredExistingS3Object ? undefined : streamedSummary.compressedSha256,
      expectedDataBytes: recoveredExistingS3Object ? undefined : streamedSummary.compressedBytes,
      expectedUncompressedSha256: streamedSummary.uncompressedSha256,
      expectedRowCount: streamedSummary.rowCount,
      expectedMinObservationId: streamedSummary.minObservationId,
      expectedMaxObservationId: streamedSummary.maxObservationId,
      expectedMinRecordedAt: streamedSummary.minRecordedAt,
      expectedMaxRecordedAt: streamedSummary.maxRecordedAt,
    })

    // Confirm no concurrent rows landed in the partition while streaming.
    const liveStats = yield* readPartitionRowStats(sql, partition)
    yield* assertStatsMatch(partitionName, 'Live partition vs archived stream', streamedSummary, liveStats)

    const verifiedAt = DateTime.formatIso(yield* DateTime.now)
    const insertedRows = yield* sql`INSERT INTO public.execution_controller_observation_archives (
        partition_name,
        schema_version,
        recorded_from,
        recorded_to,
        row_count,
        min_observation_id,
        max_observation_id,
        data_s3_uri,
        data_sha256,
        data_bytes,
        verified_at
      ) VALUES (
        ${partitionName},
        ${CONTROLLER_OBSERVATION_ARCHIVE_SCHEMA_VERSION},
        ${partition.recordedFrom}::timestamptz,
        ${partition.recordedTo}::timestamptz,
        ${readback.rowCount}::bigint,
        ${readback.minObservationId}::bigint,
        ${readback.maxObservationId}::bigint,
        ${readback.dataS3Uri},
        ${readback.dataSha256},
        ${readback.dataBytes}::bigint,
        ${verifiedAt}::timestamptz
      )
      RETURNING
        partition_name AS "partitionName",
        schema_version AS "schemaVersion",
        CASE
          WHEN recorded_from IS NULL THEN NULL
          ELSE to_char(recorded_from AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
        END AS "recordedFrom",
        to_char(recorded_to AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "recordedTo",
        row_count::text AS "rowCount",
        min_observation_id::text AS "minObservationId",
        max_observation_id::text AS "maxObservationId",
        data_s3_uri AS "dataS3Uri",
        data_sha256 AS "dataSha256",
        data_bytes::text AS "dataBytes",
        to_char(verified_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "verifiedAt",
        to_char(recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "recordedAt"`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Tuple([ArchiveReceiptRowSchema]), strictParseOptions)),
      Effect.mapError((cause) =>
        archiveFailure(
          'Failed to commit immutable execution_controller_observation_archives receipt',
          partitionName,
          cause,
        ),
      ),
    )

    const receipt = yield* decodeArchiveReceiptRow(insertedRows[0])
    return {
      status: 'archived',
      receipt,
      readback,
      recoveredExistingS3Object,
    } as const
  })

const verifyReceiptAgainstPartitionBounds = (
  partition: Pick<ArchivableControllerObservationPartition, 'partitionName' | 'recordedFrom' | 'recordedTo'>,
  receipt: ControllerObservationArchiveReceipt,
): Effect.Effect<void, ControllerObservationArchiveError> => {
  if (receipt.recordedFrom !== partition.recordedFrom || receipt.recordedTo !== partition.recordedTo) {
    return Effect.fail(
      archiveFailure(
        `Archive receipt bounds (${String(receipt.recordedFrom)}..${receipt.recordedTo}) differ from catalog bounds (${String(partition.recordedFrom)}..${partition.recordedTo}) for ${partition.partitionName}`,
        partition.partitionName,
      ),
    )
  }
  return Effect.void
}

export const verifyCommittedControllerArchiveReceiptS3 = (
  s3: S3SigV4Client,
  receipt: ControllerObservationArchiveReceipt,
): Effect.Effect<VerifiedControllerArchiveReadback, ControllerObservationArchiveError> =>
  Effect.gen(function* () {
    const key = yield* parseReceiptKeyForBucket(receipt.dataS3Uri, s3.bucket, receipt.partitionName)
    return yield* verifyControllerObservationArchiveS3Readback(s3, {
      partitionName: receipt.partitionName,
      recordedFrom: receipt.recordedFrom,
      recordedTo: receipt.recordedTo,
      key,
      expectedDataSha256: receipt.dataSha256,
      expectedDataBytes: receipt.dataBytes,
      expectedRowCount: receipt.rowCount,
      expectedMinObservationId: receipt.minObservationId,
      expectedMaxObservationId: receipt.maxObservationId,
    })
  })

export const dropArchivedControllerObservationPartition = (
  sql: PgClient.PgClient,
  s3: S3SigV4Client,
  input: DropArchivedControllerObservationPartitionInput,
): Effect.Effect<DropArchivedControllerObservationPartitionResult, ControllerObservationArchiveError> =>
  Effect.gen(function* () {
    const partitionName = yield* validatePartitionName(input.partitionName)
    const minAgeDays = yield* Schema.decodeUnknownEffect(NonNegativeIntegerSchema)(
      input.minAgeDays ?? DEFAULT_CONTROLLER_OBSERVATION_ARCHIVE_MIN_AGE_DAYS,
    ).pipe(
      Effect.mapError((cause) => archiveFailure('minAgeDays must be a non-negative integer', partitionName, cause)),
    )
    const qualificationGraceDays = yield* Schema.decodeUnknownEffect(NonNegativeIntegerSchema)(
      input.qualificationGraceDays ?? DEFAULT_CONTROLLER_OBSERVATION_QUALIFICATION_GRACE_DAYS,
    ).pipe(
      Effect.mapError((cause) =>
        archiveFailure('qualificationGraceDays must be a non-negative integer', partitionName, cause),
      ),
    )
    const now = input.now ?? (yield* DateTime.now)

    // 1. Pre-lock fail-closed checks: receipt existence, eligibility, S3 readback, live stats, and _legacy guard.
    const preInspected = yield* inspectControllerObservationPartitions(sql, {
      partitionName,
      minAgeDays,
      qualificationGraceDays,
      now,
    })
    const prePartition = preInspected[0]
    if (prePartition === undefined) {
      return yield* archiveFailure(
        `Partition ${partitionName} is not an attached non-default partition of public.execution_controller_observations`,
        partitionName,
      )
    }
    yield* assertPartitionEligible(prePartition, minAgeDays)

    const preReceipt = yield* readControllerObservationArchiveReceipt(sql, partitionName)
    if (preReceipt === null) {
      return yield* archiveFailure(
        `Cannot detach or drop ${partitionName} without a committed 0293 receipt in public.execution_controller_observation_archives`,
        partitionName,
      )
    }
    yield* verifyReceiptAgainstPartitionBounds(prePartition, preReceipt)

    // Re-verify the archived S3 object end-to-end before acquiring any DDL lock.
    yield* verifyCommittedControllerArchiveReceiptS3(s3, preReceipt)

    const preStats = yield* readPartitionRowStats(sql, prePartition)
    yield* assertStatsMatch(partitionName, 'Committed receipt vs live partition', preReceipt, preStats)

    if (partitionName === LEGACY_CONTROLLER_OBSERVATION_PARTITION) {
      const refCount = yield* countNonLegacyOrdersSourceReferences(sql)
      if (refCount !== 0) {
        return yield* archiveFailure(
          `Refusing to drop ${LEGACY_CONTROLLER_OBSERVATION_PARTITION}: found ${refCount} non-legacy execution_controller_observations row(s) with orders_source_id IS NOT NULL (replay_controller_status dependency)`,
          partitionName,
        )
      }
    }

    // 2. Atomic bounded-lock DETACH PARTITION + DROP TABLE transaction.
    //    PostgreSQL 18 rejects DETACH PARTITION ... CONCURRENTLY whenever a DEFAULT partition exists
    //    (public.execution_controller_observations_default from 0292), so acquire the parent lock with
    //    SET LOCAL lock_timeout = '2s' and execute non-concurrent DETACH PARTITION + DROP TABLE.
    const txResult = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`SET LOCAL lock_timeout = '2s'`
          yield* sql`LOCK TABLE public.execution_controller_observations IN ACCESS EXCLUSIVE MODE`

          const lockedInspected = yield* inspectControllerObservationPartitions(sql, {
            partitionName,
            minAgeDays,
            qualificationGraceDays,
            now,
          })
          const lockedPartition = lockedInspected[0]
          if (lockedPartition === undefined) {
            return yield* archiveFailure(
              `Partition ${partitionName} is no longer attached to public.execution_controller_observations`,
              partitionName,
            )
          }
          yield* assertPartitionEligible(lockedPartition, minAgeDays)

          const lockedReceipt = yield* readControllerObservationArchiveReceipt(sql, partitionName)
          if (lockedReceipt === null) {
            return yield* archiveFailure(
              `Missing 0293 archive receipt for ${partitionName} inside drop transaction`,
              partitionName,
            )
          }
          yield* verifyReceiptAgainstPartitionBounds(lockedPartition, lockedReceipt)

          let legacyOrdersSourceRefCount: number | null = null
          if (partitionName === LEGACY_CONTROLLER_OBSERVATION_PARTITION) {
            legacyOrdersSourceRefCount = yield* countNonLegacyOrdersSourceReferences(sql)
            if (legacyOrdersSourceRefCount !== 0) {
              return yield* archiveFailure(
                `Refusing to drop ${LEGACY_CONTROLLER_OBSERVATION_PARTITION}: found ${legacyOrdersSourceRefCount} non-legacy execution_controller_observations row(s) with orders_source_id IS NOT NULL (replay_controller_status dependency)`,
                partitionName,
              )
            }
          }

          const lockedStats = yield* readPartitionRowStats(sql, lockedPartition)
          yield* assertStatsMatch(
            partitionName,
            'Locked live partition vs committed receipt',
            lockedReceipt,
            lockedStats,
          )

          // Safe identifier: validated against ^execution_controller_observations_[a-z0-9_]+$ and catalog membership.
          yield* sql.unsafe(
            `ALTER TABLE public.execution_controller_observations DETACH PARTITION public.${partitionName}`,
          )
          yield* sql.unsafe(`DROP TABLE public.${partitionName}`)

          return {
            receipt: lockedReceipt,
            legacyOrdersSourceRefCount,
          } as const
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          cause instanceof ControllerObservationArchiveError
            ? cause
            : archiveFailure(`Failed to detach and drop archived partition ${partitionName}`, partitionName, cause),
        ),
      )

    return {
      partitionName,
      receipt: txResult.receipt,
      dropped: true,
      readbackRechecked: true,
      legacyOrdersSourceRefCount: txResult.legacyOrdersSourceRefCount,
      lockTimeout: CONTROLLER_OBSERVATION_DROP_LOCK_TIMEOUT,
    } as const
  })
