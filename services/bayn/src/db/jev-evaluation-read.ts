import type { PgClient } from '@effect/sql-pg'
import { Effect, Schema } from 'effect'

import { operationalError } from '../errors'
import { canonicalHashV1Result, canonicalJsonEqualV1 } from '../hash'
import { createBoundedLruMap, type BoundedLruMap } from '../lru'
import {
  decodeJevEvaluationReceipt,
  decodeJevEvaluationRequest,
  isPreparedJevEvaluationRequestObject,
  JevOutcome,
  type JevEvaluationReceipt,
  type JevEvaluationRequest,
} from '../jev/evidence'
import { decodeEntryHandoff } from '../jev/entry-inference-evidence'
import { decodeJevResolution, type JevEvaluationEvidence, type JevResolution } from '../jev/resolution'
import { incumbentXenonPolicyDescriptor } from '../jev/setups/incumbent-policy'
import type { AnySetupDefinition, CompiledServingPolicy } from '../jev/setups/types'
import { Sha256Schema, strictParseOptions } from '../schemas'
import { withObservedStage } from '../telemetry'

const StoredRow = Schema.Struct({
  request_id: Sha256Schema,
  request: Schema.Unknown,
  receipt: Schema.NullOr(Schema.Unknown),
  handoff: Schema.NullOr(Schema.Unknown),
  resolution: Schema.NullOr(Schema.Unknown),
})
const ObservationRow = Schema.Struct({
  content_hash: Sha256Schema,
  payload: Schema.Unknown,
  matching_request_ids: Schema.Array(Sha256Schema),
})
export interface VerifiedObservationBindings {
  readonly authorityGenerationHash: string
  readonly observedAt: string
  readonly manifestObservedAt: string
  readonly manifestSnapshotId: string
  readonly eligibleSymbols: readonly string[]
}

export interface VerifiedObservationTuple {
  readonly contentHash: string
  readonly tupleVersion: string
  readonly pgSha256: string
  readonly bindings?: VerifiedObservationBindings
}

export interface VerifiedEvaluationRequestTuple {
  readonly requestId: string
  readonly tupleVersion: string
  readonly request: JevEvaluationRequest
}

const observationTuplesByClient = new WeakMap<PgClient.PgClient, BoundedLruMap<string, VerifiedObservationTuple>>()
const observationHashesByCycleByClient = new WeakMap<PgClient.PgClient, BoundedLruMap<string, string>>()
const observationHashesByBatchByClient = new WeakMap<PgClient.PgClient, BoundedLruMap<string, string>>()
const requestTuplesByClient = new WeakMap<PgClient.PgClient, BoundedLruMap<string, VerifiedEvaluationRequestTuple>>()

const observationTupleCacheFor = (sql: PgClient.PgClient) => {
  let cache = observationTuplesByClient.get(sql)
  if (cache === undefined) {
    cache = createBoundedLruMap<string, VerifiedObservationTuple>(16)
    observationTuplesByClient.set(sql, cache)
  }
  return cache
}

const cycleObservationCacheFor = (sql: PgClient.PgClient) => {
  let cache = observationHashesByCycleByClient.get(sql)
  if (cache === undefined) {
    cache = createBoundedLruMap<string, string>(16)
    observationHashesByCycleByClient.set(sql, cache)
  }
  return cache
}

const batchObservationCacheFor = (sql: PgClient.PgClient) => {
  let cache = observationHashesByBatchByClient.get(sql)
  if (cache === undefined) {
    cache = createBoundedLruMap<string, string>(32)
    observationHashesByBatchByClient.set(sql, cache)
  }
  return cache
}

const requestTupleCacheFor = (sql: PgClient.PgClient) => {
  let cache = requestTuplesByClient.get(sql)
  if (cache === undefined) {
    cache = createBoundedLruMap<string, VerifiedEvaluationRequestTuple>(256)
    requestTuplesByClient.set(sql, cache)
  }
  return cache
}

export const getVerifiedObservationTuple = (
  sql: PgClient.PgClient,
  contentHash: string,
): VerifiedObservationTuple | undefined => observationTupleCacheFor(sql).get(contentHash)

export const getVerifiedObservationTupleForCycle = (
  sql: PgClient.PgClient,
  cycleId: string,
): VerifiedObservationTuple | undefined => {
  const contentHash = cycleObservationCacheFor(sql).get(cycleId)
  return contentHash === undefined ? undefined : observationTupleCacheFor(sql).get(contentHash)
}

export const getVerifiedObservationTupleForBatch = (
  sql: PgClient.PgClient,
  batchId: string,
): VerifiedObservationTuple | undefined => {
  const contentHash = batchObservationCacheFor(sql).get(batchId)
  return contentHash === undefined ? undefined : observationTupleCacheFor(sql).get(contentHash)
}

export const setVerifiedObservationTuple = (
  sql: PgClient.PgClient,
  entry: VerifiedObservationTuple,
  scope?: { readonly cycleId?: string; readonly batchId?: string },
): void => {
  const cache = observationTupleCacheFor(sql)
  const existing = cache.get(entry.contentHash)
  const merged =
    entry.bindings === undefined &&
    existing?.bindings !== undefined &&
    existing.tupleVersion === entry.tupleVersion &&
    existing.pgSha256 === entry.pgSha256
      ? { ...entry, bindings: existing.bindings }
      : entry
  cache.set(entry.contentHash, merged)
  if (scope?.cycleId !== undefined) cycleObservationCacheFor(sql).set(scope.cycleId, entry.contentHash)
  if (scope?.batchId !== undefined) batchObservationCacheFor(sql).set(scope.batchId, entry.contentHash)
}

const requestTupleKey = (requestId: string, servingPolicy?: CompiledServingPolicy<AnySetupDefinition>): string =>
  `${(servingPolicy ?? incumbentXenonPolicyDescriptor).policyVersionHash}:${requestId}`

export const getVerifiedRequestTuple = (
  sql: PgClient.PgClient,
  requestId: string,
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
): VerifiedEvaluationRequestTuple | undefined =>
  requestTupleCacheFor(sql).get(requestTupleKey(requestId, servingPolicy))

export const setVerifiedRequestTuple = (
  sql: PgClient.PgClient,
  entry: VerifiedEvaluationRequestTuple,
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
): void => {
  if (
    !isPreparedJevEvaluationRequestObject(entry.request, servingPolicy) ||
    entry.request.requestId !== entry.requestId
  )
    return
  requestTupleCacheFor(sql).set(requestTupleKey(entry.requestId, servingPolicy), entry)
}

const SealedObservationRow = Schema.Struct({
  content_hash: Sha256Schema,
  payload: Schema.NullOr(Schema.Unknown),
  observation_pg_sha256: Sha256Schema,
  observation_tuple_version: Schema.String,
  seal_verified: Schema.Boolean,
  matching_request_ids: Schema.Array(Sha256Schema),
})

export interface VerifiedJevEvaluationExpectation {
  readonly request: JevEvaluationRequest
  readonly receipt: JevEvaluationReceipt | null
  readonly resolution: JevResolution
}

export interface ReadJevEvaluationEvidenceOptions {
  readonly expectedByRequestId?: ReadonlyMap<string, VerifiedJevEvaluationExpectation>
  readonly verifiedObservationSeals?: ReadonlyMap<string, string>
  readonly onObservationSealVerified?: (contentHash: string, pgSha256Hex: string) => void
  readonly servingPolicy?: CompiledServingPolicy<AnySetupDefinition>
}

const jevEvaluationReadError = (cause: unknown) =>
  operationalError({
    component: 'database',
    operation: 'jev-evaluation',
    message: 'Jev evaluation evidence could not be durably verified',
    cause,
  })

export const requireJevCandidateObservations = (
  sql: PgClient.PgClient,
  requests: readonly JevEvaluationRequest[],
  options?: Pick<ReadJevEvaluationEvidenceOptions, 'verifiedObservationSeals' | 'onObservationSealVerified'>,
) =>
  Effect.gen(function* () {
    if (requests.length === 0) return []
    const requested = requests.map((request) => ({
      request_id: request.requestId,
      cycle_id: request.cycleId,
      observed_at: request.observedAt,
      authority_generation_hash: request.authorityGenerationHash,
      snapshot_id: request.snapshotId,
      symbol: request.symbol,
    }))
    const scopes = [
      ...new Map(requests.map((request) => [`${request.cycleId}/${request.observedAt}`, request])).values(),
    ]
    // Expose the exact indexed scopes independently of recordset estimates so
    // PostgreSQL can bound the source lookup before checking request membership.
    const scope = sql.or(
      scopes.map(
        (request) => sql`observation.cycle_id = ${request.cycleId}
          AND observation.observed_at = ${request.observedAt}::timestamptz`,
      ),
    )
    // Expand each observation once. Extracting each field directly can detoast the entire payload per field.
    const matchedObservations = sql`
      scoped_observations AS MATERIALIZED (
        SELECT observation.content_hash, observation.cycle_id, observation.observed_at,
          source."authorityGenerationHash" AS authority_generation_hash,
          source."observedAt" AS payload_observed_at,
          source.manifest->>'observedAt' AS manifest_observed_at,
          source.manifest->>'snapshotId' AS snapshot_id,
          source.manifest->'candidateSymbols' AS candidate_symbols,
          source.manifest->'candidateExclusions' AS candidate_exclusions
        FROM intraday_candidate_observations AS observation
        CROSS JOIN LATERAL jsonb_to_record(candidate_observation_payload(observation.payload)) AS source(
          "authorityGenerationHash" text, "observedAt" text, manifest jsonb
        )
        WHERE ${scope}
      ), matched AS (
        SELECT observation.content_hash,
          array_agg(requested.request_id ORDER BY requested.request_id COLLATE "C") AS matching_request_ids
        FROM jsonb_to_recordset(${sql.json(requested)}::jsonb) AS requested(
          request_id text, cycle_id text, observed_at text,
          authority_generation_hash text, snapshot_id text, symbol text
        )
        JOIN scoped_observations AS observation
          ON observation.cycle_id = requested.cycle_id
          AND observation.observed_at = requested.observed_at::timestamptz
          AND observation.authority_generation_hash = requested.authority_generation_hash
          AND observation.payload_observed_at = requested.observed_at
          AND observation.manifest_observed_at = requested.observed_at
          AND observation.snapshot_id = requested.snapshot_id
          AND observation.candidate_symbols ? requested.symbol
          AND NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements(observation.candidate_exclusions) AS excluded
            WHERE excluded->>'symbol' = requested.symbol
          )
        GROUP BY observation.content_hash
      )
    `
    const trackSeals =
      options?.verifiedObservationSeals !== undefined || options?.onObservationSealVerified !== undefined
    const matched = new Set<string>()
    let rows: readonly { readonly content_hash: string; readonly matching_request_ids: readonly string[] }[]
    if (!trackSeals) {
      const unsealedRows = yield* Schema.decodeUnknownEffect(
        Schema.Array(ObservationRow),
        strictParseOptions,
      )(
        yield* sql`
          WITH ${matchedObservations}
          SELECT observation.content_hash, candidate_observation_payload(observation.payload) AS payload, matched.matching_request_ids
          FROM matched JOIN intraday_candidate_observations AS observation USING (content_hash)
          ORDER BY observation.content_hash COLLATE "C"
        `,
      )
      for (const row of unsealedRows) {
        if ((yield* Effect.fromResult(canonicalHashV1Result(row.payload))) !== row.content_hash)
          return yield* jevEvaluationReadError('Jev candidate observation content differs from its committed identity')
        for (const requestId of row.matching_request_ids) matched.add(requestId)
      }
      rows = unsealedRows
    } else {
      const sealEntries =
        options?.verifiedObservationSeals === undefined ? [] : [...options.verifiedObservationSeals.entries()]
      const useSingleSeal = sealEntries.length === 1
      const singleSealHash = useSingleSeal ? sealEntries[0]![0] : null
      const singleSealDigest = useSingleSeal ? sealEntries[0]![1] : null
      const pinnedTuple = singleSealHash === null ? undefined : getVerifiedObservationTuple(sql, singleSealHash)
      const singleSealTupleVersion =
        pinnedTuple !== undefined && pinnedTuple.pgSha256 === singleSealDigest ? pinnedTuple.tupleVersion : null
      const sealedRows = yield* Schema.decodeUnknownEffect(
        Schema.Array(SealedObservationRow),
        strictParseOptions,
      )(
        yield* sql`
          WITH ${matchedObservations}, digested AS MATERIALIZED (
            SELECT observation.content_hash, observation.payload, matched.matching_request_ids,
              (observation.tableoid::text || ':' || pg_relation_filenode(observation.tableoid)::text || ':' || observation.ctid::text || ':' || observation.xmin::text || ':' || observation.cmin::text) AS observation_tuple_version,
              CASE
                WHEN ${singleSealHash}::text IS NOT NULL
                  AND ${singleSealTupleVersion}::text IS NOT NULL
                  AND observation.content_hash = ${singleSealHash}::text
                  AND (observation.tableoid::text || ':' || pg_relation_filenode(observation.tableoid)::text || ':' || observation.ctid::text || ':' || observation.xmin::text || ':' || observation.cmin::text) = ${singleSealTupleVersion}::text
                THEN ${singleSealDigest}::text
                ELSE encode(sha256(convert_to(candidate_observation_payload(observation.payload)::text, 'UTF8')), 'hex')
              END AS pg_sha256
            FROM matched
            JOIN intraday_candidate_observations AS observation USING (content_hash)
          )
          SELECT observation.content_hash,
            CASE
              WHEN ${singleSealHash}::text IS NOT NULL
                AND observation.content_hash = ${singleSealHash}::text
                AND observation.pg_sha256 = ${singleSealDigest}::text
              THEN NULL
              ELSE candidate_observation_payload(observation.payload)
            END AS payload,
            observation.pg_sha256 AS observation_pg_sha256,
            observation.observation_tuple_version,
            (
              ${singleSealHash}::text IS NOT NULL
              AND observation.content_hash = ${singleSealHash}::text
              AND observation.pg_sha256 = ${singleSealDigest}::text
            ) AS seal_verified,
            observation.matching_request_ids
          FROM digested AS observation
          ORDER BY observation.content_hash COLLATE "C"
        `,
      )
      for (const row of sealedRows) {
        if (row.seal_verified && row.payload === null) {
          if (options?.verifiedObservationSeals?.get(row.content_hash) !== row.observation_pg_sha256)
            return yield* jevEvaluationReadError('Jev candidate observation seal differs from its committed identity')
          setVerifiedObservationTuple(sql, {
            contentHash: row.content_hash,
            tupleVersion: row.observation_tuple_version,
            pgSha256: row.observation_pg_sha256,
          })
        } else {
          if (
            row.payload === null ||
            (yield* Effect.fromResult(canonicalHashV1Result(row.payload))) !== row.content_hash
          )
            return yield* jevEvaluationReadError(
              'Jev candidate observation content differs from its committed identity',
            )
          options?.onObservationSealVerified?.(row.content_hash, row.observation_pg_sha256)
          setVerifiedObservationTuple(sql, {
            contentHash: row.content_hash,
            tupleVersion: row.observation_tuple_version,
            pgSha256: row.observation_pg_sha256,
          })
        }
        for (const requestId of row.matching_request_ids) matched.add(requestId)
      }
      rows = sealedRows
    }
    if (requests.some((request) => !matched.has(request.requestId)))
      return yield* jevEvaluationReadError(
        'Jev request has no matching persisted candidate observation for its cycle, generation, snapshot, symbol and time',
      )
    return rows
  }).pipe(withObservedStage('bayn.jev.observation-integrity', { dependency: 'postgresql' }))

export const readJevEvaluationEvidence = (
  sql: PgClient.PgClient,
  input: readonly string[],
  options?: ReadJevEvaluationEvidenceOptions,
) =>
  Effect.gen(function* () {
    const requestIds = [
      ...new Set(yield* Schema.decodeUnknownEffect(Schema.Array(Sha256Schema), strictParseOptions)(input)),
    ]
    const evidence = new Map<string, JevEvaluationEvidence>()
    const observationHashes: string[] = []
    if (requestIds.length === 0) return { evidence, observationHashes }
    const rows = yield* Schema.decodeUnknownEffect(
      Schema.Array(StoredRow),
      strictParseOptions,
    )(
      yield* sql`
        SELECT request.request_id, request.payload AS request, receipt.payload AS receipt, handoff.payload AS handoff,
          resolution.payload AS resolution
        FROM jev_evaluation_requests AS request
        LEFT JOIN jev_evaluation_receipts AS receipt USING (request_id)
        LEFT JOIN jev_inference_handoffs AS handoff USING (request_id)
        LEFT JOIN jev_evaluation_resolutions AS resolution USING (request_id)
        WHERE request.request_id IN ${sql.in(requestIds)}
      `,
    )
    const decoded: {
      readonly row: typeof StoredRow.Type
      readonly request: JevEvaluationRequest
      readonly expected: VerifiedJevEvaluationExpectation | undefined
    }[] = []
    for (const row of rows) {
      // Reproduction is synchronous CPU work. Let other connections service their
      // sockets between candidates without changing any database/deadline budget.
      yield* Effect.yieldNow
      const expected = options?.expectedByRequestId?.get(row.request_id)
      let request: JevEvaluationRequest
      if (
        expected !== undefined &&
        expected.request.requestId === row.request_id &&
        canonicalJsonEqualV1(row.request, expected.request)
      ) {
        request = expected.request
      } else {
        request = yield* Effect.fromResult(decodeJevEvaluationRequest(row.request, options?.servingPolicy))
        if (request.requestId !== row.request_id)
          return yield* jevEvaluationReadError('Stored Jev request identity differs')
      }
      decoded.push({ row, request, expected })
    }
    const observations = yield* requireJevCandidateObservations(
      sql,
      decoded.map(({ request }) => request),
      options,
    )
    observationHashes.push(...observations.map((observation) => observation.content_hash))
    for (const { row, request, expected } of decoded) {
      yield* Effect.yieldNow
      let receipt: JevEvaluationReceipt | null
      if (
        expected !== undefined &&
        expected.receipt !== null &&
        row.receipt !== null &&
        canonicalJsonEqualV1(row.receipt, expected.receipt)
      ) {
        receipt = expected.receipt
      } else {
        receipt =
          row.receipt === null
            ? null
            : yield* Effect.fromResult(decodeJevEvaluationReceipt(request, row.receipt, options?.servingPolicy))
      }
      if (receipt?.outcome.status === JevOutcome.Completed) {
        // Receipt decoding already reproduces its entire handoff. Require the independent stored
        // copy to contain exactly those verified bytes instead of reproducing the same source twice.
        if (
          row.handoff === null ||
          (expected !== undefined && expected.receipt === receipt
            ? !canonicalJsonEqualV1(row.handoff, receipt.outcome.completion.handoff)
            : (yield* Effect.fromResult(canonicalHashV1Result(row.handoff))) !==
              (yield* Effect.fromResult(canonicalHashV1Result(receipt.outcome.completion.handoff))))
        )
          return yield* jevEvaluationReadError('Entry receipt differs from its committed provider handoff')
      } else if (row.handoff !== null)
        yield* Effect.fromResult(
          decodeEntryHandoff(
            {
              requestId: request.requestId,
              input: request.request,
              observedAt: request.observedAt,
              expiresAt: request.expiresAt,
              ...(options?.servingPolicy === undefined ? {} : { servingPolicy: options.servingPolicy }),
            },
            row.handoff,
          ),
        )
      let resolution: JevResolution | null
      if (
        expected !== undefined &&
        expected.receipt === receipt &&
        row.resolution !== null &&
        canonicalJsonEqualV1(row.resolution, expected.resolution)
      ) {
        resolution = expected.resolution
      } else {
        resolution =
          row.resolution === null
            ? null
            : yield* Effect.fromResult(decodeJevResolution(request, receipt, row.resolution))
      }
      if (receipt !== null && resolution === null)
        return yield* jevEvaluationReadError('A Jev receipt has no committed resolution')
      evidence.set(request.requestId, { request, receipt, resolution })
    }
    return { evidence, observationHashes }
  }).pipe(Effect.mapError(jevEvaluationReadError))
