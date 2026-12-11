import type { PgClient } from '@effect/sql-pg'
import { Array as Arr, Duration, Effect, Schedule, Schema, Stream } from 'effect'
import { isSqlError, type SqlError } from 'effect/sql/SqlError'

import { canonicalJsonV1Result, sha256 } from '../hash'
import {
  decodeNativeArrivalChunk,
  NativeArrivalCaptureError,
  NativeArrivalChunkHeaderSchema,
  NativeArrivalEpochSchema,
  nativeArrivalCaptureId,
  type NativeArrivalChunk,
  type NativeArrivalEpoch,
} from '../market-data/streaming/native-arrival'
import type { NativeArrivalStore } from '../market-data/streaming/native-arrival-journal'
import { Sha256Schema, strictParseOptions } from '../schemas'
import { withObservedStage } from '../telemetry'

const PersistedChunk = Schema.Struct({
  content_hash: Sha256Schema,
  header: Schema.String,
  compressed: Schema.Uint8Array,
})
const error = (cause: unknown) =>
  new NativeArrivalCaptureError({ message: 'Native arrival PostgreSQL evidence write failed', cause })
const CannotConnectNow = Schema.Struct({ code: Schema.Literal('57P03') })
const transientAppendSqlError = (cause: unknown): SqlError | undefined => {
  if (cause instanceof NativeArrivalCaptureError) return transientAppendSqlError(cause.cause)
  if (!isSqlError(cause)) return undefined
  return cause.reason._tag === 'ConnectionError' ||
    cause.reason._tag === 'StatementTimeoutError' ||
    (cause.reason._tag === 'UnknownError' && Schema.is(CannotConnectNow)(cause.reason.cause))
    ? cause
    : undefined
}
const retryableAppendFailure = (cause: unknown): boolean => transientAppendSqlError(cause) !== undefined
const appendRecoverySchedule = Schedule.exponential('1 second').pipe(
  Schedule.modifyDelay(({ duration }) => Effect.succeed(Duration.min(duration, Duration.seconds(30)))),
)
const matches = Schema.decodeUnknownEffect(
  Schema.Tuple([Schema.Struct({ matches: Schema.Literal(true) })]),
  strictParseOptions,
)
const InsertedOrdinals = Schema.Array(Schema.Struct({ ordinal: Schema.String }))
const ExistingChunks = Schema.Array(
  Schema.Struct({ ordinal: Schema.String, content_hash: Sha256Schema, header: Schema.String }),
)
const maxInsertBatchChunks = 48
const maxInsertBatchBytes = 4 * 1024 * 1024

export const makeNativeArrivalStore = (sql: PgClient.PgClient): NativeArrivalStore => ({
  begin: (input) =>
    Effect.gen(function* () {
      const epoch = yield* Schema.decodeUnknownEffect(NativeArrivalEpochSchema, strictParseOptions)(input)
      if (
        (yield* Effect.fromResult(nativeArrivalCaptureId(epoch.build, epoch.bootstrap, epoch.sources))) !==
        epoch.captureId
      )
        return yield* error('Native capture ID differs from its build, bootstrap and sources')
      const payload = yield* Effect.fromResult(canonicalJsonV1Result(epoch))
      const hash = sha256(payload)
      yield* sql`INSERT INTO native_arrival_epochs (capture_id,content_hash,payload)
      VALUES (${epoch.captureId},${hash},${payload}) ON CONFLICT DO NOTHING`
      yield* matches(
        yield* sql`SELECT content_hash=${hash} AND payload=${payload} AS matches
      FROM native_arrival_epochs WHERE capture_id=${epoch.captureId}`,
      )
    }).pipe(Effect.mapError(error), Effect.asVoid),
  append: (chunks) =>
    Effect.gen(function* () {
      if (chunks.length === 0) return
      const first = chunks[0]
      if (first === undefined || chunks.some((chunk) => chunk.header.captureId !== first.header.captureId))
        return yield* error('Arrival batch spans more than one epoch')
      const material: { readonly chunk: NativeArrivalChunk; readonly header: string }[] = []
      const seenOrdinals = new Set<number>()
      for (const chunk of chunks) {
        if (seenOrdinals.has(chunk.header.ordinal)) return yield* error('Arrival batch contains duplicate ordinal')
        seenOrdinals.add(chunk.header.ordinal)
        material.push({ chunk, header: yield* Effect.fromResult(canonicalJsonV1Result(chunk.header)) })
      }
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(${first.header.captureId},49181))`
          type AdditionRow = {
            capture_id: string
            ordinal: number
            content_hash: string
            header: string
            compressed: Uint8Array
          }
          const inserted = new Set<string>()
          const flushInsertBatch = (batch: readonly [AdditionRow, ...AdditionRow[]]) =>
            Effect.gen(function* () {
              const rows = yield* Schema.decodeUnknownEffect(
                InsertedOrdinals,
                strictParseOptions,
              )(
                yield* sql`INSERT INTO native_arrival_chunks ${sql.insert(batch)}
                  ON CONFLICT (capture_id, ordinal) DO NOTHING RETURNING ordinal::text`,
              )
              for (const row of rows) inserted.add(row.ordinal)
            })
          let batch: AdditionRow[] = []
          let bytes = 0
          for (const { chunk, header } of material) {
            const addition: AdditionRow = {
              capture_id: chunk.header.captureId,
              ordinal: chunk.header.ordinal,
              content_hash: chunk.contentHash,
              header,
              compressed: chunk.compressed,
            }
            if (
              Arr.isArrayNonEmpty(batch) &&
              (batch.length >= maxInsertBatchChunks || bytes + addition.compressed.byteLength > maxInsertBatchBytes)
            ) {
              yield* flushInsertBatch(batch)
              batch = []
              bytes = 0
            }
            batch.push(addition)
            bytes += addition.compressed.byteLength
          }
          if (Arr.isArrayNonEmpty(batch)) yield* flushInsertBatch(batch)
          const existingCandidates = material.filter(({ chunk }) => !inserted.has(String(chunk.header.ordinal)))
          if (existingCandidates.length > 0) {
            const ordinals = existingCandidates.map(({ chunk }) => BigInt(chunk.header.ordinal))
            const prior = yield* Schema.decodeUnknownEffect(
              ExistingChunks,
              strictParseOptions,
            )(
              yield* sql`SELECT ordinal::text,content_hash,header FROM native_arrival_chunks
              WHERE capture_id=${first.header.captureId} AND ordinal = ANY(${ordinals}::bigint[])`,
            )
            const existing = new Map(prior.map((row) => [row.ordinal, row]))
            for (const { chunk, header } of existingCandidates) {
              const stored = existing.get(String(chunk.header.ordinal))
              if (stored === undefined || stored.content_hash !== chunk.contentHash || stored.header !== header)
                return yield* error('Existing native arrival ordinal differs from its exact content')
            }
          }
          if (inserted.size === 0) {
            // A visible prior COMMIT may still be waiting for its synchronous standby. Transactional WAL
            // makes this acknowledgement wait for the configured durability even when no rows are new.
            yield* matches(
              yield* sql`SELECT pg_logical_emit_message(true,'bayn.native-arrival-ack.v1',
                ${sha256(chunks.map((chunk) => chunk.contentHash).join(''))}) > '0/0'::pg_lsn AS matches`,
            )
          }
        }),
      )
    }).pipe(
      // A lost or timed-out COMMIT acknowledgement may follow a committed write. Reconcile the same immutable
      // ordinals before retrying, including the synchronous durability barrier when every ordinal already exists.
      Effect.catchCause((cause) => {
        const errors = cause.reasons.map((reason) =>
          reason._tag === 'Fail' ? reason.error : reason._tag === 'Die' ? reason.defect : undefined,
        )
        const first = transientAppendSqlError(errors[0])
        return first !== undefined && errors.every(retryableAppendFailure)
          ? Effect.fail(first)
          : Effect.failCause(cause)
      }),
      Effect.retry({
        // Transient append recovery has no total retry deadline. Each attempt retains its SQL/socket deadline,
        // and the existing compressed byte bound backpressures ingestion while this exact batch waits.
        schedule: appendRecoverySchedule,
        while: retryableAppendFailure,
      }),
      Effect.mapError(error),
      withObservedStage('bayn.native-arrival.append', { dependency: 'postgresql', slowAfterMs: 1_000 }),
    ),
  end: (end) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(${end.captureId},49181))`
          const prior = yield* sql`SELECT capture_id FROM native_arrival_ends WHERE capture_id=${end.captureId}`
          if (prior.length === 0)
            yield* sql`INSERT INTO native_arrival_ends (capture_id,payload) VALUES (${end.captureId},${sql.json(end)})`
          yield* matches(
            yield* sql`SELECT payload=${sql.json(end)} AS matches FROM native_arrival_ends WHERE capture_id=${end.captureId}`,
          )
        }),
      )
      .pipe(Effect.mapError(error), Effect.asVoid),
})

export const readNativeArrivalEpoch = (sql: PgClient.PgClient, captureId: string) =>
  Effect.gen(function* () {
    const id = yield* Schema.decodeUnknownEffect(Sha256Schema)(captureId)
    const rows = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([Schema.Struct({ content_hash: Sha256Schema, payload: Schema.String })]),
      strictParseOptions,
    )(yield* sql`SELECT content_hash,payload FROM native_arrival_epochs WHERE capture_id=${id}`)
    const row = rows[0]
    const epoch = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(NativeArrivalEpochSchema),
      strictParseOptions,
    )(row.payload)
    if (
      sha256(row.payload) !== row.content_hash ||
      epoch.captureId !== id ||
      (yield* Effect.fromResult(nativeArrivalCaptureId(epoch.build, epoch.bootstrap, epoch.sources))) !== id
    )
      return yield* error('Native capture epoch content or identity differs')
    return epoch
  }).pipe(Effect.mapError(error))

/** Pages retain compressed bytes; only the consumed chunk is decoded at a time. */
export const streamNativeArrivalChunkPage = (sql: PgClient.PgClient, epoch: NativeArrivalEpoch, afterOrdinal: number) =>
  Stream.fromEffect(
    Effect.gen(function* () {
      const after = yield* Schema.decodeUnknownEffect(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(-1), Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER)),
      )(afterOrdinal)
      const rows = yield* Schema.decodeUnknownEffect(
        Schema.Array(PersistedChunk),
        strictParseOptions,
      )(
        yield* sql`SELECT content_hash,header,compressed FROM native_arrival_chunks
        WHERE capture_id=${epoch.captureId} AND ordinal>${after} ORDER BY ordinal LIMIT 32`,
      )
      return rows
    }),
  ).pipe(
    Stream.flatMap(Stream.fromIterable),
    Stream.mapEffect((row) =>
      Effect.gen(function* () {
        const header = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(NativeArrivalChunkHeaderSchema),
          strictParseOptions,
        )(row.header)
        const chunk = { header, contentHash: row.content_hash, compressed: row.compressed }
        const records = yield* Effect.fromResult(decodeNativeArrivalChunk(chunk))
        if (
          header.captureId !== epoch.captureId ||
          records.some((record) => record.receipt.consumerEpoch !== epoch.bootstrap.epoch)
        )
          return yield* error('Native chunk belongs to a different consumer epoch')
        return { ...chunk, records }
      }),
    ),
    Stream.mapError(error),
  )
