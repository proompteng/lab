import type { PgClient } from '@effect/sql-pg'
import { Effect, Schema } from 'effect'

import { operationalError } from '../errors'
import { canonicalHashV1Result, canonicalJsonEqualV1 } from '../hash'
import {
  decodeJevEvaluationReceipt,
  decodeJevEvaluationRequest,
  JevOutcome,
  type JevEvaluationReceipt,
  type JevEvaluationRequest,
} from '../jev/evidence'
import { decodeEntryHandoff } from '../jev/entry-inference-evidence'
import { decodeJevResolution, type JevEvaluationEvidence, type JevResolution } from '../jev/resolution'
import { Sha256Schema, StrictNonEmptyStringSchema, strictParseOptions } from '../schemas'
import { withObservedStage } from '../telemetry'

const ObservationSealMetadataSchema = Schema.Struct({
  authorityGenerationHash: Schema.String,
  observedAt: Schema.String,
  manifestObservedAt: Schema.String,
  snapshotId: Schema.String,
  candidateSymbols: Schema.Unknown,
  candidateExclusions: Schema.Unknown,
})

export type VerifiedObservationSealMetadata = typeof ObservationSealMetadataSchema.Type

export interface VerifiedObservationSeal {
  readonly pgSha256: string
  readonly tupleVersion?: string
  readonly metadata?: VerifiedObservationSealMetadata
}

export const extractVerifiedObservationSealMetadata = (
  payload: unknown,
): VerifiedObservationSealMetadata | undefined => {
  if (typeof payload !== 'object' || payload === null) return undefined
  const record = payload as Record<string, unknown>
  const manifest = record['manifest']
  if (typeof manifest !== 'object' || manifest === null) return undefined
  const manifestRecord = manifest as Record<string, unknown>
  if (
    typeof record['authorityGenerationHash'] !== 'string' ||
    typeof record['observedAt'] !== 'string' ||
    typeof manifestRecord['observedAt'] !== 'string' ||
    typeof manifestRecord['snapshotId'] !== 'string' ||
    !Array.isArray(manifestRecord['candidateSymbols']) ||
    !Array.isArray(manifestRecord['candidateExclusions'])
  )
    return undefined
  return {
    authorityGenerationHash: record['authorityGenerationHash'],
    observedAt: record['observedAt'],
    manifestObservedAt: manifestRecord['observedAt'],
    snapshotId: manifestRecord['snapshotId'],
    candidateSymbols: manifestRecord['candidateSymbols'],
    candidateExclusions: manifestRecord['candidateExclusions'],
  }
}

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
const SealedObservationRow = Schema.Struct({
  content_hash: Sha256Schema,
  payload: Schema.NullOr(Schema.Unknown),
  observation_pg_sha256: Sha256Schema,
  observation_tuple_version: Schema.optionalKey(StrictNonEmptyStringSchema),
  observation_meta: Schema.optionalKey(Schema.NullOr(ObservationSealMetadataSchema)),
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
  readonly verifiedObservationSeals?: ReadonlyMap<string, string | VerifiedObservationSeal>
  readonly onObservationSealVerified?: (
    contentHash: string,
    pgSha256Hex: string,
    tupleVersion?: string,
    metadata?: VerifiedObservationSealMetadata,
  ) => void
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
    const trackSeals =
      options?.verifiedObservationSeals !== undefined || options?.onObservationSealVerified !== undefined
    const matched = new Set<string>()
    let rows: readonly { readonly content_hash: string; readonly matching_request_ids: readonly string[] }[]
    if (!trackSeals) {
      // Detoast shared source metadata once via jsonb_to_record instead of extracting 6 separate paths.
      const unsealedRows = yield* Schema.decodeUnknownEffect(
        Schema.Array(ObservationRow),
        strictParseOptions,
      )(
        yield* sql`
          WITH scoped_observations AS MATERIALIZED (
            SELECT observation.content_hash, observation.cycle_id, observation.observed_at,
              obs."authorityGenerationHash" AS authority_generation_hash,
              obs."observedAt" AS payload_observed_at,
              obs.manifest->>'observedAt' AS manifest_observed_at,
              obs.manifest->>'snapshotId' AS snapshot_id,
              obs.manifest->'candidateSymbols' AS candidate_symbols,
              obs.manifest->'candidateExclusions' AS candidate_exclusions
            FROM intraday_candidate_observations AS observation
            CROSS JOIN LATERAL jsonb_to_record(observation.payload) AS obs(
              "authorityGenerationHash" text,
              "observedAt" text,
              manifest jsonb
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
          SELECT observation.content_hash, observation.payload, matched.matching_request_ids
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
      const singleSealValue = useSingleSeal ? sealEntries[0]![1] : undefined
      const singleSeal: VerifiedObservationSeal | undefined =
        singleSealValue === undefined
          ? undefined
          : typeof singleSealValue === 'string'
            ? { pgSha256: singleSealValue }
            : singleSealValue
      const singleSealDigest = singleSeal?.pgSha256 ?? null
      const singleSealTuple =
        singleSeal?.tupleVersion !== undefined && singleSeal.metadata !== undefined ? singleSeal.tupleVersion : null
      const singleSealMetaJson = singleSealTuple === null ? null : (singleSeal?.metadata ?? null)
      // When the live MVCC tuple version matches a previously verified observation seal,
      // skip both jsonb_to_record and sha256 detoasting entirely. Any UPDATE, DELETE+INSERT,
      // or temp-table shadow changes (tableoid, relfilenode, ctid, xmin, cmin) and falls back
      // to a single jsonb_to_record detoast + sha256/canonicalHash verification.
      const sealedRows = yield* Schema.decodeUnknownEffect(
        Schema.Array(SealedObservationRow),
        strictParseOptions,
      )(
        yield* sql`
          WITH scoped_observations AS MATERIALIZED (
            SELECT observation.content_hash, observation.cycle_id, observation.observed_at,
              tv.tuple_version,
              (
                ${singleSealHash}::text IS NOT NULL
                AND ${singleSealTuple}::text IS NOT NULL
                AND observation.content_hash = ${singleSealHash}::text
                AND tv.tuple_version = ${singleSealTuple}::text
              ) AS tuple_matches,
              CASE
                WHEN ${singleSealHash}::text IS NOT NULL
                  AND ${singleSealTuple}::text IS NOT NULL
                  AND observation.content_hash = ${singleSealHash}::text
                  AND tv.tuple_version = ${singleSealTuple}::text
                THEN ${singleSealMetaJson === null ? null : sql.json(singleSealMetaJson)}::jsonb
                ELSE jsonb_build_object(
                  'authorityGenerationHash', obs."authorityGenerationHash",
                  'observedAt', obs."observedAt",
                  'manifestObservedAt', obs.manifest->>'observedAt',
                  'snapshotId', obs.manifest->>'snapshotId',
                  'candidateSymbols', obs.manifest->'candidateSymbols',
                  'candidateExclusions', obs.manifest->'candidateExclusions'
                )
              END AS observation_meta,
              CASE
                WHEN ${singleSealHash}::text IS NOT NULL
                  AND ${singleSealTuple}::text IS NOT NULL
                  AND observation.content_hash = ${singleSealHash}::text
                  AND tv.tuple_version = ${singleSealTuple}::text
                THEN ${singleSealDigest}::text
                ELSE encode(sha256(convert_to(observation.payload::text, 'UTF8')), 'hex')
              END AS pg_sha256,
              CASE
                WHEN ${singleSealHash}::text IS NOT NULL
                  AND ${singleSealTuple}::text IS NOT NULL
                  AND observation.content_hash = ${singleSealHash}::text
                  AND tv.tuple_version = ${singleSealTuple}::text
                THEN NULL
                ELSE observation.payload
              END AS live_payload
            FROM intraday_candidate_observations AS observation
            CROSS JOIN LATERAL (
              SELECT
                observation.tableoid::text || ':' ||
                pg_relation_filenode(observation.tableoid)::text || ':' ||
                observation.ctid::text || ':' ||
                observation.xmin::text || ':' ||
                observation.cmin::text AS tuple_version
            ) AS tv
            LEFT JOIN LATERAL jsonb_to_record(
              CASE
                WHEN ${singleSealHash}::text IS NOT NULL
                  AND ${singleSealTuple}::text IS NOT NULL
                  AND observation.content_hash = ${singleSealHash}::text
                  AND tv.tuple_version = ${singleSealTuple}::text
                THEN '{}'::jsonb
                ELSE observation.payload
              END
            ) AS obs(
              "authorityGenerationHash" text,
              "observedAt" text,
              manifest jsonb
            ) ON true
            WHERE ${scope}
          ), matched_ids AS (
            SELECT observation.content_hash,
              array_agg(requested.request_id ORDER BY requested.request_id COLLATE "C") AS matching_request_ids
            FROM jsonb_to_recordset(${sql.json(requested)}::jsonb) AS requested(
              request_id text, cycle_id text, observed_at text,
              authority_generation_hash text, snapshot_id text, symbol text
            )
            JOIN scoped_observations AS observation
              ON observation.cycle_id = requested.cycle_id
              AND observation.observed_at = requested.observed_at::timestamptz
              AND observation.observation_meta->>'authorityGenerationHash' = requested.authority_generation_hash
              AND observation.observation_meta->>'observedAt' = requested.observed_at
              AND observation.observation_meta->>'manifestObservedAt' = requested.observed_at
              AND observation.observation_meta->>'snapshotId' = requested.snapshot_id
              AND (observation.observation_meta->'candidateSymbols') ? requested.symbol
              AND NOT EXISTS (
                SELECT 1 FROM jsonb_array_elements(observation.observation_meta->'candidateExclusions') AS excluded
                WHERE excluded->>'symbol' = requested.symbol
              )
            GROUP BY observation.content_hash
          )
          SELECT obs.content_hash,
            CASE
              WHEN obs.tuple_matches
                OR (
                  ${singleSealHash}::text IS NOT NULL
                  AND obs.content_hash = ${singleSealHash}::text
                  AND obs.pg_sha256 = ${singleSealDigest}::text
                )
              THEN NULL
              ELSE obs.live_payload
            END AS payload,
            obs.pg_sha256 AS observation_pg_sha256,
            obs.tuple_version AS observation_tuple_version,
            obs.observation_meta AS observation_meta,
            (
              obs.tuple_matches
              OR (
                ${singleSealHash}::text IS NOT NULL
                AND obs.content_hash = ${singleSealHash}::text
                AND obs.pg_sha256 = ${singleSealDigest}::text
              )
            ) AS seal_verified,
            matched_ids.matching_request_ids
          FROM matched_ids
          JOIN scoped_observations AS obs USING (content_hash)
          ORDER BY obs.content_hash COLLATE "C"
        `,
      )
      for (const row of sealedRows) {
        if (row.seal_verified && row.payload === null) {
          const cached = options?.verifiedObservationSeals?.get(row.content_hash)
          const cachedDigest = typeof cached === 'string' ? cached : cached?.pgSha256
          if (cachedDigest !== row.observation_pg_sha256)
            return yield* jevEvaluationReadError('Jev candidate observation seal differs from its committed identity')
          if (typeof cached !== 'string' && cached?.tupleVersion !== row.observation_tuple_version) {
            options?.onObservationSealVerified?.(
              row.content_hash,
              row.observation_pg_sha256,
              row.observation_tuple_version,
              row.observation_meta ?? undefined,
            )
          }
        } else {
          if (
            row.payload === null ||
            (yield* Effect.fromResult(canonicalHashV1Result(row.payload))) !== row.content_hash
          )
            return yield* jevEvaluationReadError(
              'Jev candidate observation content differs from its committed identity',
            )
          options?.onObservationSealVerified?.(
            row.content_hash,
            row.observation_pg_sha256,
            row.observation_tuple_version,
            row.observation_meta ?? extractVerifiedObservationSealMetadata(row.payload),
          )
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
        request = yield* Effect.fromResult(decodeJevEvaluationRequest(row.request))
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
          row.receipt === null ? null : yield* Effect.fromResult(decodeJevEvaluationReceipt(request, row.receipt))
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
