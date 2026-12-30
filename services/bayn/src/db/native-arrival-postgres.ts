import type { PgClient } from '@effect/sql-pg'
import { Array as Arr, Duration, Effect, Schedule, Schema, Stream } from 'effect'
import { isSqlError, type SqlError } from 'effect/sql/SqlError'

import { canonicalHashV1Result, canonicalJsonV1Result, sha256 } from '../hash'
import {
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
const transientNativeArrivalSqlError = (cause: unknown): SqlError | undefined => {
  if (cause instanceof NativeArrivalCaptureError) return transientNativeArrivalSqlError(cause.cause)
  if (!isSqlError(cause)) return undefined
  return cause.reason._tag === 'ConnectionError' ||
    cause.reason._tag === 'StatementTimeoutError' ||
    (cause.reason._tag === 'UnknownError' && Schema.is(CannotConnectNow)(cause.reason.cause))
    ? cause
    : undefined
}
const retryableNativeArrivalFailure = (cause: unknown): boolean => transientNativeArrivalSqlError(cause) !== undefined
const appendRecoverySchedule = Schedule.exponential('1 second').pipe(
  Schedule.modifyDelay(({ duration }) => Effect.succeed(Duration.min(duration, Duration.seconds(30)))),
)
// End seals run inside the journal's 5-second finalizer deadline, so transient retries start faster than append.
const endRecoverySchedule = Schedule.exponential('100 millis').pipe(
  Schedule.modifyDelay(({ duration }) => Effect.succeed(Duration.min(duration, Duration.seconds(5)))),
)
const recoverTransientSqlWrite =
  <O, SE>(schedule: Schedule.Schedule<O, unknown, SE, never>) =>
  <A, E, R>(effect: Effect.Effect<A, E | SqlError, R>) =>
    effect.pipe(
      // A lost or timed-out COMMIT acknowledgement may follow a committed write. Only promote when every
      // reason in the cause is a retryable SQL transport/timeout/startup-refusal error.
      Effect.catchCause((cause): Effect.Effect<never, E | SqlError> => {
        const errors = cause.reasons.map((reason) =>
          reason._tag === 'Fail' ? reason.error : reason._tag === 'Die' ? reason.defect : undefined,
        )
        const first = transientNativeArrivalSqlError(errors[0])
        return first !== undefined && errors.every(retryableNativeArrivalFailure)
          ? Effect.fail(first)
          : Effect.failCause(cause)
      }),
      Effect.retry({
        schedule,
        while: retryableNativeArrivalFailure,
      }),
    )
const matches = Schema.decodeUnknownEffect(
  Schema.Tuple([Schema.Struct({ matches: Schema.Literal(true) })]),
  strictParseOptions,
)
const ExistingChunks = Schema.Array(
  Schema.Struct({ ordinal: Schema.String, content_hash: Sha256Schema, header: Schema.String }),
)
const maxInsertBatchChunks = 32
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
          // Separate statement so READ COMMITTED takes a fresh MVCC snapshot after acquiring the lock.
          yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(${first.header.captureId},49181))`
          const ordinals = material.map(({ chunk }) => BigInt(chunk.header.ordinal))
          const prior = yield* Schema.decodeUnknownEffect(
            ExistingChunks,
            strictParseOptions,
          )(
            yield* sql`SELECT ordinal::text,content_hash,header FROM native_arrival_chunks
            WHERE capture_id=${first.header.captureId} AND ordinal = ANY(${ordinals}::bigint[])`,
          )
          const existing = new Map(prior.map((row) => [row.ordinal, row]))
          const additions: {
            capture_id: string
            ordinal: number
            content_hash: string
            header: string
            compressed: Uint8Array
          }[] = []
          for (const { chunk, header } of material) {
            const stored = existing.get(String(chunk.header.ordinal))
            if (stored !== undefined) {
              if (stored.content_hash !== chunk.contentHash || stored.header !== header)
                return yield* error('Existing native arrival ordinal differs from its exact content')
            } else {
              additions.push({
                capture_id: chunk.header.captureId,
                ordinal: chunk.header.ordinal,
                content_hash: chunk.contentHash,
                header,
                compressed: chunk.compressed,
              })
            }
          }
          let batch: typeof additions = []
          let bytes = 0
          for (const addition of additions) {
            if (
              Arr.isArrayNonEmpty(batch) &&
              (batch.length >= maxInsertBatchChunks || bytes + addition.compressed.byteLength > maxInsertBatchBytes)
            ) {
              yield* sql`INSERT INTO native_arrival_chunks ${sql.insert(batch)}`
              batch = []
              bytes = 0
            }
            batch.push(addition)
            bytes += addition.compressed.byteLength
          }
          if (Arr.isArrayNonEmpty(batch)) yield* sql`INSERT INTO native_arrival_chunks ${sql.insert(batch)}`
          if (additions.length === 0) {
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
      // Transient append recovery has no total retry deadline. Each attempt retains its SQL/socket deadline,
      // and the existing compressed byte bound backpressures ingestion while this exact batch waits.
      recoverTransientSqlWrite(appendRecoverySchedule),
      Effect.mapError(error),
      withObservedStage('bayn.native-arrival.append', { dependency: 'postgresql', slowAfterMs: 1_000 }),
      Effect.annotateLogs({
        captureId: chunks[0]?.header.captureId ?? null,
        appendChunkCount: chunks.length,
        appendCompressedBytes: chunks.reduce((bytes, chunk) => bytes + chunk.compressed.byteLength, 0),
        appendFirstConsumerSequence: chunks[0]?.header.firstConsumerSequence ?? null,
        appendLastConsumerSequence: chunks.at(-1)?.header.lastConsumerSequence ?? null,
      }),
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
          if (prior.length > 0) {
            const endDigest = yield* Effect.fromResult(canonicalHashV1Result(end))
            // A visible prior COMMIT may still be waiting for its synchronous standby. Transactional WAL
            // makes this acknowledgement wait for the configured durability even when the seal already exists.
            yield* matches(
              yield* sql`SELECT pg_logical_emit_message(true,'bayn.native-arrival-end-ack.v1',
                ${endDigest}) > '0/0'::pg_lsn AS matches`,
            )
          }
        }),
      )
      .pipe(
        recoverTransientSqlWrite(endRecoverySchedule),
        Effect.mapError(error),
        withObservedStage('bayn.native-arrival.end', { dependency: 'postgresql', slowAfterMs: 1_000 }),
        Effect.annotateLogs({
          captureId: end.captureId,
          endStatus: end.status,
          observedConsumerSequence: end.observedConsumerSequence,
          durableConsumerSequence: end.durableConsumerSequence,
        }),
        Effect.asVoid,
      ),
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

/** Pages retain compressed bytes without decoding payloads; consumers verify each consumed chunk against its epoch once. */
export const streamNativeArrivalChunkPage = (
  sql: PgClient.PgClient,
  epoch: NativeArrivalEpoch,
  afterOrdinal: number,
): Stream.Stream<NativeArrivalChunk, NativeArrivalCaptureError> =>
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
      return { after, rows }
    }),
  ).pipe(
    Stream.flatMap(({ after, rows }) =>
      Stream.fromIterable(rows).pipe(
        Stream.mapEffect((row) =>
          Effect.gen(function* () {
            const header = yield* Schema.decodeUnknownEffect(
              Schema.fromJsonString(NativeArrivalChunkHeaderSchema),
              strictParseOptions,
            )(row.header)
            if (
              sha256(row.header) !== row.content_hash ||
              header.captureId !== epoch.captureId ||
              header.ordinal <= after ||
              (yield* Effect.fromResult(canonicalHashV1Result(header))) !== row.content_hash
            )
              return yield* error('Native chunk header does not match its capture epoch or content hash')
            return { header, contentHash: row.content_hash, compressed: row.compressed }
          }),
        ),
      ),
    ),
    Stream.mapError(error),
  )
