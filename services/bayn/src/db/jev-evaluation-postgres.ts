import { PgClient } from '@effect/sql-pg'
import { Array as Arr, Effect, Layer, Option, Result, Schema } from 'effect'

import { operationalError } from '../errors'
import { canonicalJsonEqualV1 } from '../hash'
import { decodeJevEvaluationReceipt, decodeJevEvaluationRequest, type JevEvaluationRequest } from '../jev/evidence'
import { JevEvaluationStore, type JevEvaluationRecord } from '../jev/evaluation'
import { JevResolutionStatus, makeJevResolution, type JevResolution } from '../jev/resolution'
import type { AnySetupDefinition, CompiledServingPolicy } from '../jev/setups/types'
import { Sha256Schema, strictParseOptions } from '../schemas'
import { readJevEvaluationEvidence } from './jev-evaluation-read'

const Matches = Schema.Tuple([Schema.Struct({ matches: Schema.Literal(true) })])
const InsertedRequestIds = Schema.Array(Schema.Struct({ request_id: Sha256Schema }))
const persistError = (cause: unknown) =>
  operationalError({
    component: 'database',
    operation: 'jev-evaluation',
    message: 'Jev evaluation evidence could not be durably verified',
    cause,
  })

export const hasAllInsertedRequestIds = (rows: unknown, expectedRequestIds: readonly string[]): boolean => {
  const decoded = Schema.decodeUnknownResult(InsertedRequestIds, strictParseOptions)(rows)
  if (Result.isFailure(decoded) || decoded.success.length !== expectedRequestIds.length) return false
  const insertedIds = new Set(decoded.success.map((row) => row.request_id))
  return insertedIds.size === expectedRequestIds.length && expectedRequestIds.every((id) => insertedIds.has(id))
}

// RETURNING reflects BEFORE INSERT triggers. Count only exact rows as fresh.
// A conflict or omitted row needs a new statement snapshot under READ COMMITTED.
export const insertJevEvaluationReceipts = (
  sql: PgClient.PgClient,
  entries: Arr.NonEmptyReadonlyArray<JevEvaluationRecord>,
) =>
  sql`WITH submitted AS (
    SELECT * FROM jsonb_to_recordset(${sql.json(
      entries.map(({ request, receipt }) => ({
        request_id: request.requestId,
        receipt_hash: receipt.receiptHash,
        payload: receipt,
      })),
    )}::jsonb) AS expected(request_id text, receipt_hash text, payload jsonb)
  ), inserted AS (
    INSERT INTO jev_evaluation_receipts (request_id, receipt_hash, payload)
    SELECT request_id, receipt_hash, payload FROM submitted
    ON CONFLICT (request_id) DO NOTHING RETURNING request_id, receipt_hash, payload
  )
  SELECT request_id FROM inserted JOIN submitted USING (request_id, receipt_hash, payload)`

export const insertJevEvaluationResolutions = (
  sql: PgClient.PgClient,
  resolutions: Arr.NonEmptyReadonlyArray<JevResolution>,
) =>
  sql`WITH submitted AS (
    SELECT * FROM jsonb_to_recordset(${sql.json(
      resolutions.map((resolution) => ({
        request_id: resolution.requestId,
        resolution_hash: resolution.resolutionHash,
        payload: resolution,
      })),
    )}::jsonb) AS expected(request_id text, resolution_hash text, payload jsonb)
  ), inserted AS (
    INSERT INTO jev_evaluation_resolutions (request_id, resolution_hash, payload)
    SELECT request_id, resolution_hash, payload FROM submitted
    ON CONFLICT (request_id) DO NOTHING RETURNING request_id, resolution_hash, payload
  )
  SELECT request_id FROM inserted JOIN submitted USING (request_id, resolution_hash, payload)`

/** Writes in the caller's transaction so final receipts and their batch share one commit. */
export const recordJevEvaluationReceipts = (
  sql: PgClient.PgClient,
  inputs: readonly JevEvaluationRecord[],
  options?: { readonly servingPolicy?: CompiledServingPolicy<AnySetupDefinition> },
) =>
  Effect.gen(function* () {
    const entries = yield* Effect.forEach(inputs, (input) =>
      Effect.gen(function* () {
        const request = yield* Effect.fromResult(decodeJevEvaluationRequest(input.request, options?.servingPolicy))
        return {
          request,
          receipt: yield* Effect.fromResult(decodeJevEvaluationReceipt(request, input.receipt, options?.servingPolicy)),
        }
      }),
    )
    if (new Set(entries.map(({ request }) => request.requestId)).size !== entries.length)
      return yield* persistError('A receipt batch repeats a request')
    const resolutions = new Map<string, JevResolution>()
    if (!Arr.isArrayNonEmpty(entries)) return resolutions
    const ids = entries.map(({ request }) => request.requestId)
    const scopes = [
      ...new Map(
        entries.map(({ request }) => [
          `${request.cycleId}/${request.authorityGenerationHash}/${request.snapshotId}`,
          request,
        ]),
      ).values(),
    ]
    const scope = sql.or(
      scopes.map(
        (request) => sql`plan.cycle_id=${request.cycleId}
      AND plan.authority_generation_hash=${request.authorityGenerationHash} AND plan.snapshot_id=${request.snapshotId}`,
      ),
    )
    // Receipt retention and finalization acquire batch locks before request locks.
    yield* sql`SELECT plan.batch_id FROM jev_batch_plans plan
      WHERE ${scope} AND EXISTS (SELECT 1 FROM jsonb_array_elements(plan.payload->'candidates') candidate
        WHERE candidate#>>'{request,requestId}' IN ${sql.in(ids)})
      ORDER BY plan.batch_id COLLATE "C" FOR UPDATE OF plan`
    const rows = yield* Schema.decodeUnknownEffect(
      Schema.Array(Schema.Struct({ request_id: Schema.String, payload: Schema.Unknown })),
      strictParseOptions,
    )(
      yield* sql`SELECT request_id,payload FROM jev_evaluation_requests
        WHERE request_id IN ${sql.in(ids)} ORDER BY request_id COLLATE "C" FOR UPDATE`,
    )
    if (rows.length !== entries.length) return yield* persistError('Receipt batch has a missing request')
    const stored = new Map(rows.map((row) => [row.request_id, row.payload]))
    for (const { request } of entries) {
      if (!canonicalJsonEqualV1(stored.get(request.requestId), request))
        return yield* persistError('Receipt request differs from its committed payload')
    }
    const { evidence } = yield* readJevEvaluationEvidence(
      sql,
      ids,
      options?.servingPolicy === undefined ? undefined : { servingPolicy: options.servingPolicy },
    )
    const insertedReceipts = yield* insertJevEvaluationReceipts(sql, entries)
    if (!hasAllInsertedRequestIds(insertedReceipts, ids)) {
      yield* Schema.decodeUnknownEffect(
        Matches,
        strictParseOptions,
      )(
        yield* sql`SELECT NOT EXISTS (
          SELECT 1 FROM jsonb_to_recordset(${sql.json(
            Arr.map(entries, ({ request, receipt }) => ({
              request_id: request.requestId,
              receipt_hash: receipt.receiptHash,
              payload: receipt,
            })),
          )}::jsonb) AS expected(request_id text, receipt_hash text, payload jsonb)
          LEFT JOIN jev_evaluation_receipts AS stored USING (request_id)
          WHERE stored.receipt_hash IS DISTINCT FROM expected.receipt_hash
            OR stored.payload IS DISTINCT FROM expected.payload
        ) AS matches`,
      )
    }
    const pending: JevResolution[] = []
    for (const { request, receipt } of entries) {
      const existing = evidence.get(request.requestId)?.resolution
      const resolution =
        existing ??
        (yield* Effect.fromResult(
          makeJevResolution(request, receipt, {
            schemaVersion: 'bayn.jev-evaluation-resolution.v1',
            requestId: request.requestId,
            status: JevResolutionStatus.Recorded,
            receiptHash: receipt.receiptHash,
          }),
        ))
      if (existing == null) pending.push(resolution)
      resolutions.set(request.requestId, resolution)
    }
    if (Arr.isArrayNonEmpty(pending)) {
      const inserted = yield* insertJevEvaluationResolutions(sql, pending)
      if (inserted.length !== pending.length) return yield* persistError('A competing evaluation resolution committed')
    }
    return resolutions
  }).pipe(Effect.mapError(persistError))

export const makeJevEvaluationStoreWithOptions = (options?: {
  readonly servingPolicy?: CompiledServingPolicy<AnySetupDefinition>
}) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const servingPolicy = options?.servingPolicy
    const readOptions = servingPolicy === undefined ? undefined : { servingPolicy }
    const requireAutocommit = Effect.gen(function* () {
      if (Option.isSome(yield* Effect.serviceOption(sql.transactionService)))
        return yield* persistError('Jev evidence must commit independently before inference or decision use')
    })
    const read = (input: string) =>
      readJevEvaluationEvidence(sql, [input], readOptions).pipe(
        Effect.map(({ evidence }) => evidence.get(input) ?? null),
      )
    const lockRequest = (request: JevEvaluationRequest) =>
      sql`
    SELECT payload=${sql.json(request)} AS matches FROM jev_evaluation_requests WHERE request_id=${request.requestId} FOR UPDATE
  `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Matches, strictParseOptions)))
    const insertResolution = (resolution: JevResolution) =>
      sql`
    INSERT INTO jev_evaluation_resolutions (request_id,resolution_hash,payload)
    VALUES (${resolution.requestId},${resolution.resolutionHash},${sql.json(resolution)})
  `.pipe(Effect.as(resolution))
    return {
      read,
      recordAll: (entries: readonly JevEvaluationRecord[]) =>
        Effect.gen(function* () {
          yield* requireAutocommit
          return yield* sql.withTransaction(recordJevEvaluationReceipts(sql, entries, readOptions))
        }).pipe(Effect.mapError(persistError)),
      abandon: (input: JevEvaluationRequest, abandonedAt: string) =>
        Effect.gen(function* () {
          yield* requireAutocommit
          const request = yield* Effect.fromResult(decodeJevEvaluationRequest(input, servingPolicy))
          const resolution = yield* Effect.fromResult(
            makeJevResolution(request, null, {
              schemaVersion: 'bayn.jev-evaluation-resolution.v1',
              requestId: request.requestId,
              status: JevResolutionStatus.Abandoned,
              abandonedAt,
            }),
          )
          return yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* lockRequest(request)
              const existing = yield* read(request.requestId)
              if (existing !== null && existing.resolution !== null) return existing.resolution
              return yield* insertResolution(resolution)
            }),
          )
        }).pipe(Effect.mapError(persistError)),
    } satisfies typeof JevEvaluationStore.Service
  })

export const makeJevEvaluationStore = makeJevEvaluationStoreWithOptions()

export const JevEvaluationStoreLive = Layer.effect(JevEvaluationStore, makeJevEvaluationStore)
