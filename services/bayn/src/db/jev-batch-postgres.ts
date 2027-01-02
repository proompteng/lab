import {
  makeJevDispatch,
  verifyDeferredXenonDispatch,
  type JevDispatch,
  type JevEvaluationRecord,
} from '../jev/evaluation'
import { recordInitialEntryVisualClaims } from './entry-inference-postgres'
import { InferenceWorkPayloadPaths, ObservationPayloadPaths, jsonbText, jsonbValue } from './jsonb-paths'
import { PgClient } from '@effect/sql-pg'
import { Array as Arr, Cause, Clock, Effect, Exit, Layer, Option, Schema } from 'effect'
import type { Statement } from 'effect/sql'

import { operationalError } from '../errors'
import { canonicalHashV1Result } from '../hash'
import {
  decodeJevBatchPlan,
  decodeJevBatchResult,
  JevCandidatePlanStatus,
  JevCandidateResultStatus,
  makeJevBatchResult,
  type JevBatchPlan,
  type JevBatchResult,
} from '../jev/batch'
import {
  JevBatchExpired,
  JevBatchStore,
  isVerifiedJevCompletion,
  readClaimedJevSource,
  retainJevBatchPreparation,
  type JevBatchAdmissionOptions,
  type JevBatchEvidence,
  type JevBatchStorePolicyOptions,
} from '../jev/batch-evaluation'
import { prewarmNativeChartEvidenceBatch } from '../jev/chart-evidence'
import { usesXenonJevSystemOneFilter } from '../jev/protocol-features'
import { prewarmV59XenonChartBatch } from '../jev/v59-xenon-candidate-request'
import { decodeJevEvaluationReceipt, decodeJevEvaluationRequest } from '../jev/evidence'
import { jevInferenceWorkChannel } from '../jev/inference-work'
import { incumbentXenonPolicyDescriptor } from '../jev/setups/incumbent-policy'
import type { AnySetupDefinition, CompiledServingPolicy } from '../jev/setups/types'
import {
  decodeJevResolution,
  makeJevResolution,
  JevResolutionStatus,
  type JevEvaluationEvidence,
  type JevResolution,
} from '../jev/resolution'
import { isPreparedJevBatch, type PreparedJevBatch } from '../jev/trading-signals'
import { Sha256Schema, SymbolSchema, UtcDatabaseInstantSchema, strictParseOptions } from '../schemas'
import { utcInstantFromEpochMillis } from '../time'
import { withObservedStage } from '../telemetry'
import { createBoundedLruMap } from '../lru'
import { isFrozenEvidence } from '../immutable-evidence'
import {
  getVerifiedObservationTuple,
  readJevEvaluationEvidence,
  setVerifiedObservationTuple,
  setVerifiedRequestTuple,
  type VerifiedEvaluationRequestTuple,
  type VerifiedJevEvaluationExpectation,
} from './jev-evaluation-read'
import { recordReproducedJevObservation } from './candidate-observation-postgres'

const StoredRow = Schema.Struct({
  plan: Schema.NullOr(Schema.Unknown),
  plan_pg_sha256: Sha256Schema,
  plan_tuple_version: Schema.String,
  plan_matches: Schema.Boolean,
  result: Schema.NullOr(Schema.Unknown),
})
const StoredEvaluationRow = Schema.Struct({
  request_id: Sha256Schema,
  request: Schema.Unknown,
  receipt: Schema.NullOr(Schema.Unknown),
  resolution: Schema.NullOr(Schema.Unknown),
})
const OneBatch = Schema.Tuple([Schema.Struct({ batch_id: Sha256Schema })])
const Matches = Schema.Tuple([Schema.Struct({ matches: Schema.Literal(true) })])
const InsertedBatchIds = Schema.Array(Schema.Struct({ batch_id: Sha256Schema }))
const InsertedRequestTuples = Schema.Array(
  Schema.Struct({
    request_id: Sha256Schema,
    tuple_version: Schema.String,
    public_table: Schema.Boolean,
  }),
)
const CompletionWriteRow = Schema.Tuple([
  Schema.Struct({
    all_fresh: Schema.Boolean,
    result_inserted: Schema.Boolean,
    result_matches: Schema.Literal(true),
  }),
])

const insertJevEvaluationCompletion = (
  sql: PgClient.PgClient,
  entries: Arr.NonEmptyReadonlyArray<JevEvaluationRecord & { readonly resolution: JevResolution }>,
  plan: JevBatchPlan,
  result: JevBatchResult,
) =>
  sql`WITH submitted_receipts AS (
    SELECT * FROM jsonb_to_recordset(${sql.json(
      entries.map(({ request, receipt }) => ({
        request_id: request.requestId,
        receipt_hash: receipt.receiptHash,
        payload: receipt,
      })),
    )}::jsonb) AS expected(request_id text, receipt_hash text, payload jsonb)
  ), inserted_receipts AS (
    INSERT INTO jev_evaluation_receipts (request_id, receipt_hash, payload)
    SELECT request_id, receipt_hash, payload FROM submitted_receipts
    ORDER BY request_id COLLATE "C"
    ON CONFLICT (request_id) DO NOTHING
    RETURNING request_id, receipt_hash, payload
  ), matched_receipts AS (
    SELECT inserted_receipts.request_id
    FROM inserted_receipts
    JOIN submitted_receipts USING (request_id, receipt_hash, payload)
  ), submitted_resolutions AS (
    SELECT * FROM jsonb_to_recordset(${sql.json(
      entries.map(({ resolution }) => ({
        request_id: resolution.requestId,
        resolution_hash: resolution.resolutionHash,
        payload: resolution,
      })),
    )}::jsonb) AS expected(request_id text, resolution_hash text, payload jsonb)
  ), inserted_resolutions AS (
    INSERT INTO jev_evaluation_resolutions (request_id, resolution_hash, payload)
    SELECT submitted_resolutions.request_id, submitted_resolutions.resolution_hash, submitted_resolutions.payload
    FROM submitted_resolutions
    JOIN matched_receipts USING (request_id)
    ORDER BY submitted_resolutions.request_id COLLATE "C"
    ON CONFLICT (request_id) DO NOTHING
    RETURNING request_id, resolution_hash, payload
  ), matched_resolutions AS (
    SELECT inserted_resolutions.request_id
    FROM inserted_resolutions
    JOIN submitted_resolutions USING (request_id, resolution_hash, payload)
  ), submitted_result AS (
    SELECT ${plan.batchId}::text AS batch_id, ${result.resultHash}::text AS result_hash,
      ${sql.json(result)}::jsonb AS payload
  ), fresh_state AS (
    SELECT
      (SELECT count(DISTINCT request_id) FROM matched_receipts) = ${entries.length}
        AND (SELECT count(*) FROM matched_receipts) = ${entries.length}
        AND (SELECT count(DISTINCT request_id) FROM matched_resolutions) = ${entries.length}
        AND (SELECT count(*) FROM matched_resolutions) = ${entries.length}
        AS all_fresh
  ), inserted_result AS (
    INSERT INTO jev_batch_results (batch_id, result_hash, payload)
    SELECT submitted_result.batch_id, submitted_result.result_hash, submitted_result.payload
    FROM submitted_result
    CROSS JOIN fresh_state
    WHERE fresh_state.all_fresh
    ON CONFLICT DO NOTHING
    RETURNING batch_id, result_hash, payload
  )
  SELECT
    fresh_state.all_fresh,
    (SELECT count(*) FROM inserted_result) = 1 AS result_inserted,
    COALESCE(
      (
        SELECT bool_and(
          inserted_result.batch_id = submitted_result.batch_id
          AND inserted_result.result_hash = submitted_result.result_hash
          AND inserted_result.payload = submitted_result.payload
        )
        FROM inserted_result
        CROSS JOIN submitted_result
      ),
      true
    ) AS result_matches
  FROM fresh_state`

const SettlementBatchIds = Schema.Array(
  Schema.Struct({
    batch_id: Sha256Schema,
    terminal_at: UtcDatabaseInstantSchema,
  }),
)

/** Keep recovery work bounded; the native expense owner will retry the remainder next pass. */
export const jevTerminalBatchSettlementLimit = 64
/**
 * A malformed historical plan must not pin the first settlement page forever. A
 * pass can walk four keyset pages when a page contains failures, but never turns
 * the background owner into an unbounded history scan. The cursor is advanced
 * over every fetched row, so a fresh owner pass reaches later valid plans even
 * when the oldest page is permanently undecodable.
 */
const jevTerminalBatchSettlementScanPages = 4

export const makeJevBatchStoreWithOptions = (storeOptions?: JevBatchStorePolicyOptions) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    let lastAdmitted: PreparedJevBatch | undefined
    // Pure byte-seal + MVCC tuple caches keyed by immutable batchId / contentHash. Every read
    // falls back to live SHA-256 and full decode whenever a tuple version changes or misses.
    const verifiedPlans = createBoundedLruMap<
      string,
      {
        readonly plan: JevBatchPlan
        readonly pgSha256: string
        readonly tupleVersion: string
        readonly policyVersionHash: string
      }
    >(8)
    const verifiedObservationSeals = createBoundedLruMap<string, string>(8)
    const attachPreparation = (evidence: JevBatchEvidence) =>
      lastAdmitted === undefined ? evidence : retainJevBatchPreparation(evidence, lastAdmitted)
    const persistError = (cause: unknown) =>
      operationalError({
        component: 'database',
        operation: 'jev-batch',
        message: 'Jev batch evidence could not be durably verified',
        cause,
      })
    const resolveStorePolicy = (callPolicy?: CompiledServingPolicy<AnySetupDefinition>) => {
      const storePolicy = storeOptions?.servingPolicy
      if (
        storePolicy !== undefined &&
        callPolicy !== undefined &&
        storePolicy.policyVersionHash !== callPolicy.policyVersionHash
      ) {
        return Effect.fail(persistError('Jev batch servingPolicy conflicts with store servingPolicy'))
      }
      return Effect.succeed(callPolicy ?? storePolicy)
    }
    const policyHashOf = (policy?: CompiledServingPolicy<AnySetupDefinition>) =>
      (policy ?? incumbentXenonPolicyDescriptor).policyVersionHash
    const requireAutocommit = Effect.gen(function* () {
      if (Option.isSome(yield* Effect.serviceOption(sql.transactionService)))
        return yield* persistError('Jev batches must commit independently before inference or decision use')
    })

    const read = (input: string, readOptions?: JevBatchStorePolicyOptions) =>
      Effect.gen(function* () {
        const effectivePolicy = yield* resolveStorePolicy(readOptions?.servingPolicy)
        const expectedPolicyHash = policyHashOf(effectivePolicy)
        const batchId = yield* Schema.decodeUnknownEffect(Sha256Schema, strictParseOptions)(input)
        const cachedPlan = verifiedPlans.get(batchId)
        const usableCachedPlan =
          cachedPlan !== undefined && cachedPlan.policyVersionHash === expectedPolicyHash ? cachedPlan : undefined
        const knownPlanDigest = usableCachedPlan?.pgSha256 ?? null
        const knownPlanTupleVersion = usableCachedPlan?.tupleVersion ?? null
        const rows = yield* Schema.decodeUnknownEffect(
          Schema.Array(StoredRow),
          strictParseOptions,
        )(
          yield* sql`
          WITH digested AS MATERIALIZED (
            SELECT plan.batch_id, plan.payload,
              (plan.tableoid::text || ':' || pg_relation_filenode(plan.tableoid)::text || ':' || plan.ctid::text || ':' || plan.xmin::text || ':' || plan.cmin::text) AS plan_tuple_version,
              CASE
                WHEN ${knownPlanDigest}::text IS NOT NULL
                  AND ${knownPlanTupleVersion}::text IS NOT NULL
                  AND (plan.tableoid::text || ':' || pg_relation_filenode(plan.tableoid)::text || ':' || plan.ctid::text || ':' || plan.xmin::text || ':' || plan.cmin::text) = ${knownPlanTupleVersion}::text
                THEN ${knownPlanDigest}::text
                WHEN plan.inserted_xid IS NOT NULL
                  AND plan.xmin <> '2'::xid
                  AND plan.xmin = plan.inserted_xid::xid
                  AND plan.payload_sha256 IS NOT NULL
                THEN encode(plan.payload_sha256, 'hex')
                ELSE encode(sha256(convert_to(plan.payload::text, 'UTF8')), 'hex')
              END AS pg_sha256
            FROM jev_batch_plans AS plan
            WHERE plan.batch_id = ${batchId}
          )
          SELECT
            CASE
              WHEN ${knownPlanDigest}::text IS NOT NULL AND plan.pg_sha256 = ${knownPlanDigest}::text
              THEN NULL
              ELSE plan.payload
            END AS plan,
            plan.pg_sha256 AS plan_pg_sha256,
            plan.plan_tuple_version,
            (${knownPlanDigest}::text IS NOT NULL AND plan.pg_sha256 = ${knownPlanDigest}::text) AS plan_matches,
            result.payload AS result
          FROM digested AS plan
          LEFT JOIN jev_batch_results AS result USING (batch_id)
        `,
        )
        const row = rows[0]
        if (row === undefined) return null
        let plan: JevBatchPlan
        if (
          row.plan_matches &&
          row.plan === null &&
          usableCachedPlan !== undefined &&
          usableCachedPlan.pgSha256 === row.plan_pg_sha256
        ) {
          plan = usableCachedPlan.plan
          if (usableCachedPlan.tupleVersion !== row.plan_tuple_version) {
            verifiedPlans.set(batchId, {
              plan,
              pgSha256: row.plan_pg_sha256,
              tupleVersion: row.plan_tuple_version,
              policyVersionHash: expectedPolicyHash,
            })
          }
        } else {
          if (row.plan === null) return yield* persistError('Stored Jev batch plan payload is missing')
          plan = yield* Effect.fromResult(decodeJevBatchPlan(row.plan, effectivePolicy))
          if (plan.batchId !== batchId) return yield* persistError('Stored Jev batch identity differs')
          if (isFrozenEvidence(plan)) {
            verifiedPlans.set(batchId, {
              plan,
              pgSha256: row.plan_pg_sha256,
              tupleVersion: row.plan_tuple_version,
              policyVersionHash: expectedPolicyHash,
            })
          }
        }
        if (row.result === null) return attachPreparation({ plan, result: null })
        const result = yield* Effect.fromResult(decodeJevBatchResult(plan, row.result, effectivePolicy))
        const plannedByRequestId = new Map(
          plan.candidates.flatMap((candidate) =>
            candidate.status === JevCandidatePlanStatus.Requested
              ? [[candidate.request.requestId, candidate.request] as const]
              : [],
          ),
        )
        const expectedByRequestId = new Map<string, VerifiedJevEvaluationExpectation>()
        for (const candidate of result.candidates) {
          if (candidate.status !== JevCandidateResultStatus.Resolved) continue
          const request = plannedByRequestId.get(candidate.requestId)
          if (request !== undefined) {
            expectedByRequestId.set(candidate.requestId, {
              request,
              receipt: candidate.receipt,
              resolution: candidate.resolution,
            })
          }
        }
        const cachedObservationDigest = verifiedObservationSeals.get(plan.observationHash)
        const singleObservationSeal =
          cachedObservationDigest === undefined ? undefined : new Map([[plan.observationHash, cachedObservationDigest]])
        const { evidence: evidenceByRequestId } = yield* readJevEvaluationEvidence(
          sql,
          result.candidates.flatMap((candidate) =>
            candidate.status === JevCandidateResultStatus.Excluded ? [] : [candidate.requestId],
          ),
          {
            expectedByRequestId,
            ...(singleObservationSeal === undefined ? {} : { verifiedObservationSeals: singleObservationSeal }),
            onObservationSealVerified: (contentHash, pgSha256Hex) => {
              verifiedObservationSeals.set(contentHash, pgSha256Hex)
            },
            ...(effectivePolicy === undefined ? {} : { servingPolicy: effectivePolicy }),
          },
        )
        for (const candidate of result.candidates) {
          if (candidate.status === JevCandidateResultStatus.Excluded) continue
          const evidence = evidenceByRequestId.get(candidate.requestId) ?? null
          if (candidate.status === JevCandidateResultStatus.Unattempted) {
            if (evidence !== null) return yield* persistError('A sealed unattempted candidate has a request claim')
          } else if (
            evidence?.resolution?.resolutionHash !== candidate.resolution.resolutionHash ||
            (candidate.receipt !== null && evidence.receipt?.receiptHash !== candidate.receipt.receiptHash)
          )
            return yield* persistError('Jev batch differs from its independently committed candidate evidence')
        }
        return attachPreparation({ plan, result })
      }).pipe(Effect.mapError(persistError))

    const begin = (batch: PreparedJevBatch, options?: JevBatchAdmissionOptions) =>
      Effect.gen(function* () {
        yield* requireAutocommit
        const effectivePolicy = yield* resolveStorePolicy(options?.servingPolicy)
        const policyOptions: JevBatchStorePolicyOptions | undefined =
          effectivePolicy === undefined ? undefined : { servingPolicy: effectivePolicy }
        if (!isPreparedJevBatch(batch)) return yield* persistError('Jev admission requires a prepared batch')
        const { plan, source } = batch
        yield* Effect.annotateCurrentSpan({
          'bayn.jev.batch_id': plan.batchId,
          'bayn.cycle.id': plan.cycleId,
          'bayn.jev.observed_at': plan.observedAt,
          'bayn.jev.expires_at': plan.expiresAt,
        })
        const cachedObservationTuple = getVerifiedObservationTuple(sql, plan.observationHash)
        const pinnedObservationTupleVersion = cachedObservationTuple?.tupleVersion ?? null
        const [precheck] = yield* Schema.decodeUnknownEffect(
          Schema.Tuple([
            Schema.Struct({
              observation_payload: Schema.NullOr(Schema.Unknown),
              observation_tuple_matches: Schema.Boolean,
              batch_exists: Schema.Boolean,
            }),
          ]),
          strictParseOptions,
        )(
          yield* sql`SELECT
          (
            SELECT CASE
              WHEN ${pinnedObservationTupleVersion}::text IS NOT NULL
                AND (observation.tableoid::text || ':' || pg_relation_filenode(observation.tableoid)::text || ':' || observation.ctid::text || ':' || observation.xmin::text || ':' || observation.cmin::text) = ${pinnedObservationTupleVersion}::text
              THEN NULL
              ELSE candidate_observation_payload(observation.payload)
            END
            FROM intraday_candidate_observations AS observation
            WHERE observation.content_hash = ${plan.observationHash}
          ) AS observation_payload,
          COALESCE(
            (
              SELECT (observation.tableoid::text || ':' || pg_relation_filenode(observation.tableoid)::text || ':' || observation.ctid::text || ':' || observation.xmin::text || ':' || observation.cmin::text) = ${pinnedObservationTupleVersion}::text
              FROM intraday_candidate_observations AS observation
              WHERE ${pinnedObservationTupleVersion}::text IS NOT NULL
                AND observation.content_hash = ${plan.observationHash}
            ),
            false
          ) AS observation_tuple_matches,
          EXISTS (SELECT 1 FROM jev_batch_plans WHERE batch_id = ${plan.batchId}) AS batch_exists`,
        )
        if (
          !precheck.observation_tuple_matches &&
          precheck.observation_payload !== null &&
          (yield* Effect.fromResult(canonicalHashV1Result(precheck.observation_payload))) !==
            source.verified.contentHash
        )
          return yield* persistError('Jev batch observation bytes differ from their stored hash')
        if (precheck.batch_exists) {
          const existing = yield* read(plan.batchId, policyOptions)
          if (existing !== null) {
            yield* Effect.annotateCurrentSpan('bayn.jev.admission.status', 'recorded')
            lastAdmitted = batch
            return { ...existing, dispatches: [] }
          }
        }
        const checkWindow = Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const checkedAt = utcInstantFromEpochMillis(now)
          yield* Effect.annotateCurrentSpan({
            'bayn.jev.admission.checked_at': checkedAt,
            'bayn.jev.admission.lag_ms': now - Date.parse(plan.observedAt),
          })
          if (now < Date.parse(plan.observedAt))
            return yield* persistError('Jev batch clock regressed before observation')
          const expiresAt = Math.min(
            Date.parse(plan.expiresAt),
            options?.admissionDeadlineAt ?? Date.parse(plan.expiresAt),
          )
          if (now >= expiresAt) {
            yield* Effect.annotateCurrentSpan('bayn.jev.admission.status', 'expired')
            return yield* new JevBatchExpired({
              batchId: plan.batchId,
              cycleId: plan.cycleId,
              observedAt: plan.observedAt,
              expiresAt: utcInstantFromEpochMillis(expiresAt),
              checkedAt,
            })
          }
          return checkedAt
        })
        yield* checkWindow
        const deferProviderDispatch = options?.deferProviderDispatch === true
        const candidateRequests = plan.candidates.flatMap((candidate) =>
          candidate.status === JevCandidatePlanStatus.Requested ? [candidate.request] : [],
        )
        if (candidateRequests.length > 0) {
          const v59Inputs = []
          const legacySources = []
          for (const request of candidateRequests) {
            if (usesXenonJevSystemOneFilter(request.request.protocol)) {
              if (!deferProviderDispatch && request.request.numericalState['setupCandidate'] === undefined) {
                v59Inputs.push(request.request)
              }
            } else {
              legacySources.push(request.request.chartSource)
            }
          }
          if (v59Inputs.length > 0) yield* prewarmV59XenonChartBatch(v59Inputs)
          if (legacySources.length > 0) yield* prewarmNativeChartEvidenceBatch(legacySources)
        }
        let committedObservationPgSha256: string | undefined
        let committedObservationTupleVersion: string | undefined
        let committedPlanTupleVersion: string | undefined
        let committedPlanPgSha256: string | undefined
        let committedRequestTuples: readonly VerifiedEvaluationRequestTuple[] = []
        const tx = yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* recordReproducedJevObservation(sql, source.verified, plan.schemaVersion)
            const checkedAt = yield* checkWindow
            yield* Effect.annotateCurrentSpan('bayn.jev.admission.status', 'new')
            const requests = plan.candidates.flatMap((candidate) =>
              candidate.status === JevCandidatePlanStatus.Requested ? [candidate.request] : [],
            )
            if (!Arr.isArrayNonEmpty(requests)) {
              const result = yield* Effect.fromResult(
                makeJevBatchResult(
                  plan,
                  {
                    schemaVersion: 'bayn.jev-batch-result.v1',
                    batchId: plan.batchId,
                    completedAt: checkedAt,
                    candidates: plan.candidates.map(({ symbol }) => ({
                      symbol,
                      status: JevCandidateResultStatus.Excluded,
                    })),
                  },
                  effectivePolicy,
                ),
              )
              // With no inference claims to wait for, admission can commit the plan and
              // final result together. RETURNING keeps a racing retry from rewriting an
              // existing plan or result, including unfinished plans from older workers.
              const inserted = yield* Schema.decodeUnknownEffect(
                InsertedBatchIds,
                strictParseOptions,
              )(
                yield* sql`
          WITH admitted AS (
            INSERT INTO jev_batch_plans (batch_id, cycle_id, authority_generation_hash, observation_hash, payload)
            VALUES (${plan.batchId}, ${plan.cycleId}, ${plan.authorityGenerationHash}, ${plan.observationHash}, ${sql.json(plan)})
            ON CONFLICT DO NOTHING
            RETURNING batch_id
          )
          INSERT INTO jev_batch_results (batch_id, result_hash, payload)
          SELECT admitted.batch_id, ${result.resultHash}, ${sql.json(result)} FROM admitted
          RETURNING batch_id
        `,
              )
              const wasInserted = inserted.length === 1 && inserted[0]?.batch_id === plan.batchId
              if (inserted.length > 0 && !wasInserted)
                return yield* persistError('Admitted Jev batch result identity differs')
              return { inserted: wasInserted, result: wasInserted ? result : null, dispatches: [] }
            } else {
              const inserted = yield* Schema.decodeUnknownEffect(
                InsertedBatchIds,
                strictParseOptions,
              )(
                yield* sql`
        INSERT INTO jev_batch_plans (batch_id, cycle_id, authority_generation_hash, observation_hash, payload)
        VALUES (${plan.batchId}, ${plan.cycleId}, ${plan.authorityGenerationHash}, ${plan.observationHash}, ${sql.json(plan)})
        ON CONFLICT DO NOTHING RETURNING batch_id
      `,
              )
              if (inserted.length === 0) return { inserted: false, result: null, dispatches: [] }
              if (inserted.length !== 1 || inserted[0]?.batch_id !== plan.batchId)
                return yield* persistError('Admitted Jev batch plan identity differs')
              const insertedRequests = yield* Schema.decodeUnknownEffect(
                InsertedRequestTuples,
                strictParseOptions,
              )(
                yield* sql`INSERT INTO jev_evaluation_requests ${sql.insert(
                  Arr.map(requests, (request) => ({
                    request_id: request.requestId,
                    cycle_id: request.cycleId,
                    authority_generation_hash: request.authorityGenerationHash,
                    payload: sql.json(request),
                  })),
                )}
              RETURNING request_id,
                (tableoid::text || ':' || pg_relation_filenode(tableoid)::text || ':' || ctid::text || ':' || xmin::text || ':' || cmin::text) AS tuple_version,
                to_regclass('pg_temp.jev_evaluation_requests') IS NULL AS public_table`,
              )
              if (insertedRequests.length === requests.length) {
                const requestById = new Map(requests.map((request) => [request.requestId, request]))
                committedRequestTuples = insertedRequests.flatMap((row) => {
                  if (!row.public_table) return []
                  const request = requestById.get(row.request_id)
                  return request === undefined
                    ? []
                    : [{ requestId: row.request_id, tupleVersion: row.tuple_version, request }]
                })
              }
              const dispatches: JevDispatch[] = []
              const deferredDispatches: {
                readonly requestId: string
                readonly claimedAt: string
                readonly visualClaim: JevDispatch['visualClaim']
              }[] = []
              const initialVisualClaims = []
              for (const request of requests) {
                if (deferProviderDispatch && usesXenonJevSystemOneFilter(request.request.protocol)) {
                  deferredDispatches.push(
                    yield* Effect.fromResult(
                      verifyDeferredXenonDispatch({
                        request,
                        claimedAt: checkedAt,
                        ...(effectivePolicy === undefined ? {} : { servingPolicy: effectivePolicy }),
                      }),
                    ),
                  )
                  continue
                }
                const dispatch = yield* Effect.fromResult(
                  makeJevDispatch({
                    request,
                    claimedAt: checkedAt,
                    ...(effectivePolicy === undefined ? {} : { servingPolicy: effectivePolicy }),
                  }),
                )
                if (dispatch.visualClaim !== null) {
                  initialVisualClaims.push({ request, claim: dispatch.visualClaim })
                }
                if (deferProviderDispatch) {
                  deferredDispatches.push({
                    requestId: dispatch.request.requestId,
                    claimedAt: dispatch.claimedAt,
                    visualClaim: dispatch.visualClaim,
                  })
                } else {
                  dispatches.push(dispatch)
                }
              }
              if (initialVisualClaims.length > 0) {
                // This transaction inserted the requests. Their checkpoints are empty and
                // no other transaction can create dependent rows before this commit.
                const admitted = yield* recordInitialEntryVisualClaims(sql, initialVisualClaims, effectivePolicy)
                if (!admitted.dispatchAllowed)
                  return yield* persistError('Initial visual claim could not be admitted with its request')
              }
              if (options?.deferProviderDispatch === true) {
                const reference = options.sourceReference
                const manifest = reference.manifest
                if (
                  manifest.snapshotId !== plan.snapshotId ||
                  (yield* Effect.fromResult(canonicalHashV1Result(manifest))) !==
                    (yield* Effect.fromResult(canonicalHashV1Result(source.verified.snapshot.manifest)))
                )
                  return yield* persistError('Deferred inference source differs from its verified live reference')
                const [admittedWork] = yield* Schema.decodeUnknownEffect(
                  Schema.Tuple([
                    Schema.Struct({
                      notified: Schema.Unknown,
                      observation_pg_sha256: Sha256Schema,
                      observation_tuple_version: Schema.String,
                      plan_tuple_version: Schema.String,
                      plan_pg_sha256: Sha256Schema,
                    }),
                  ]),
                  strictParseOptions,
                )(
                  yield* sql`WITH admitted AS (
                  INSERT INTO jev_inference_work (batch_id, dispatches, admission_deadline_at)
                  VALUES (${plan.batchId}, ${sql.json(deferredDispatches)}, ${options.admissionDeadlineAt === undefined ? null : utcInstantFromEpochMillis(options.admissionDeadlineAt)}::timestamptz)
                  RETURNING batch_id, source_sha256
                )
                SELECT pg_notify(${jevInferenceWorkChannel}, '') AS notified,
                  encode(admitted.source_sha256, 'hex') AS observation_pg_sha256,
                  (observation.tableoid::text || ':' || pg_relation_filenode(observation.tableoid)::text || ':' || observation.ctid::text || ':' || observation.xmin::text || ':' || observation.cmin::text) AS observation_tuple_version,
                  (plan.tableoid::text || ':' || pg_relation_filenode(plan.tableoid)::text || ':' || plan.ctid::text || ':' || plan.xmin::text || ':' || plan.cmin::text) AS plan_tuple_version,
                  encode(
                    CASE
                      WHEN plan.inserted_xid IS NOT NULL
                        AND plan.xmin <> '2'::xid
                        AND plan.xmin = plan.inserted_xid::xid
                        AND plan.payload_sha256 IS NOT NULL
                      THEN plan.payload_sha256
                      ELSE pg_catalog.sha256(pg_catalog.convert_to(plan.payload::text, 'UTF8'))
                    END,
                    'hex'
                  ) AS plan_pg_sha256
                FROM admitted
                JOIN jev_batch_plans AS plan USING (batch_id)
                JOIN intraday_candidate_observations AS observation ON observation.content_hash = plan.observation_hash`,
                )
                committedObservationPgSha256 = admittedWork.observation_pg_sha256
                committedObservationTupleVersion = admittedWork.observation_tuple_version
                committedPlanTupleVersion = admittedWork.plan_tuple_version
                committedPlanPgSha256 = admittedWork.plan_pg_sha256
                return { inserted: true, result: null, dispatches: null }
              }
              return { inserted: true, result: null, dispatches }
            }
          }),
        )
        for (const entry of committedRequestTuples) {
          setVerifiedRequestTuple(sql, entry, effectivePolicy)
        }
        if (committedObservationPgSha256 !== undefined) {
          verifiedObservationSeals.set(plan.observationHash, committedObservationPgSha256)
          if (committedObservationTupleVersion !== undefined) {
            const manifest = source.verified.snapshot.manifest
            const bindings =
              manifest.candidateSymbols === undefined || manifest.candidateExclusions === undefined
                ? undefined
                : (() => {
                    const excludedSymbols = new Set(manifest.candidateExclusions.map((excluded) => excluded.symbol))
                    return {
                      authorityGenerationHash: source.verified.authorityGenerationHash,
                      observedAt: source.verified.observedAt,
                      manifestObservedAt: manifest.observedAt,
                      manifestSnapshotId: manifest.snapshotId,
                      eligibleSymbols: manifest.candidateSymbols.filter((symbol) => !excludedSymbols.has(symbol)),
                    }
                  })()
            setVerifiedObservationTuple(
              sql,
              {
                contentHash: plan.observationHash,
                tupleVersion: committedObservationTupleVersion,
                pgSha256: committedObservationPgSha256,
                ...(bindings === undefined ? {} : { bindings }),
              },
              { cycleId: plan.cycleId, batchId: plan.batchId },
            )
          }
        }
        if (committedPlanTupleVersion !== undefined && committedPlanPgSha256 !== undefined && isFrozenEvidence(plan)) {
          verifiedPlans.set(plan.batchId, {
            plan,
            pgSha256: committedPlanPgSha256,
            tupleVersion: committedPlanTupleVersion,
            policyVersionHash: policyHashOf(effectivePolicy),
          })
        }
        if (tx.inserted) {
          lastAdmitted = batch
          return { ...attachPreparation({ plan, result: tx.result }), dispatches: tx.dispatches }
        }
        const saved = yield* read(plan.batchId, policyOptions)
        if (saved === null) return yield* persistError('Committed Jev batch plan is missing')
        lastAdmitted = batch
        return { ...saved, dispatches: tx.dispatches }
      }).pipe(
        Effect.mapError((cause) => (cause instanceof JevBatchExpired ? cause : persistError(cause))),
        withObservedStage('bayn.jev.batch-admission', { dependency: 'postgresql' }),
      )

    const recordResult = (plan: JevBatchPlan, result: JevBatchResult, policyOptions?: JevBatchStorePolicyOptions) =>
      Effect.gen(function* () {
        const rows = yield* Schema.decodeUnknownEffect(
          Schema.Array(Schema.Struct({ matches: Schema.Literal(true) })),
          strictParseOptions,
        )(
          yield* sql`WITH submitted AS (
          SELECT ${plan.batchId}::text AS batch_id, ${result.resultHash}::text AS result_hash,
            ${sql.json(result)}::jsonb AS payload
        ), inserted AS (
          INSERT INTO jev_batch_results (batch_id, result_hash, payload)
          SELECT batch_id, result_hash, payload FROM submitted
          ON CONFLICT DO NOTHING RETURNING batch_id, result_hash, payload
        )
        SELECT inserted.batch_id=submitted.batch_id AND inserted.result_hash=submitted.result_hash
          AND inserted.payload=submitted.payload AS matches
        FROM inserted CROSS JOIN submitted`,
        )
        if (rows.length === 1) return { plan, result } satisfies JevBatchEvidence
        const saved = yield* read(plan.batchId, policyOptions)
        if (saved === null || saved.result === null)
          return yield* persistError('A competing Jev batch result did not commit')
        return saved
      })

    const finish = (input: string, finishOptions?: JevBatchStorePolicyOptions) =>
      Effect.gen(function* () {
        yield* requireAutocommit
        const effectivePolicy = yield* resolveStorePolicy(finishOptions?.servingPolicy)
        const policyOptions: JevBatchStorePolicyOptions | undefined =
          effectivePolicy === undefined ? undefined : { servingPolicy: effectivePolicy }
        const batchId = yield* Schema.decodeUnknownEffect(Sha256Schema, strictParseOptions)(input)
        // An all-excluded admission or normal cohort completion may have committed the
        // final batch atomically. Its immutable result needs no new durability wait.
        const committed = yield* read(batchId, policyOptions)
        if (committed !== null && committed.result !== null) return committed
        if (committed !== null) {
          const requests = committed.plan.candidates.flatMap((candidate) =>
            candidate.status === JevCandidatePlanStatus.Requested ? [candidate.request.requestId] : [],
          )
          const { evidence, observationHashes } = yield* readJevEvaluationEvidence(sql, requests, policyOptions)
          const candidates: JevBatchResult['candidates'][number][] = []
          for (const candidate of committed.plan.candidates) {
            if (candidate.status === JevCandidatePlanStatus.Excluded) {
              candidates.push({ symbol: candidate.symbol, status: JevCandidateResultStatus.Excluded })
              continue
            }
            const recorded = evidence.get(candidate.request.requestId)
            if (recorded === undefined || recorded.resolution === null) break
            candidates.push({
              symbol: candidate.symbol,
              status: JevCandidateResultStatus.Resolved,
              requestId: candidate.request.requestId,
              receipt: recorded.receipt,
              resolution: recorded.resolution,
            })
          }
          if (requests.length > 0 && candidates.length === committed.plan.candidates.length) {
            if (!observationHashes.includes(committed.plan.observationHash))
              return yield* persistError('Jev batch observation is not among its verified candidate sources')
            // Do not append a second whole-cohort validation to the final receipt's
            // synchronous chunk while competing finalizers still await socket I/O.
            yield* Effect.yieldNow
            const now = yield* Clock.currentTimeMillis
            if (now < Date.parse(committed.plan.observedAt))
              return yield* persistError('Jev batch clock regressed before observation')
            const result = yield* Effect.fromResult(
              makeJevBatchResult(
                committed.plan,
                {
                  schemaVersion: 'bayn.jev-batch-result.v1',
                  batchId,
                  completedAt: utcInstantFromEpochMillis(now),
                  candidates,
                },
                effectivePolicy,
              ),
            )
            // The plan, observation, requests and resolutions are already committed
            // immutable evidence. Only unresolved claims require recovery locks.
            return yield* recordResult(committed.plan, result, policyOptions)
          }
        }
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* Schema.decodeUnknownEffect(
              OneBatch,
              strictParseOptions,
            )(
              yield* sql`
          SELECT batch_id FROM jev_batch_plans WHERE batch_id = ${batchId} FOR NO KEY UPDATE
        `,
            )
            const saved = yield* read(batchId, policyOptions)
            if (saved === null) return yield* persistError('Jev batch plan is missing during finalization')
            if (saved.result !== null) return saved
            const cachedObservationTuple = getVerifiedObservationTuple(sql, saved.plan.observationHash)
            const pinnedObservationTupleVersion = cachedObservationTuple?.tupleVersion ?? null
            const [observationCheck] = yield* Schema.decodeUnknownEffect(
              Schema.Tuple([
                Schema.Struct({
                  payload: Schema.NullOr(Schema.Unknown),
                  tuple_matches: Schema.Boolean,
                }),
              ]),
              strictParseOptions,
            )(
              yield* sql`SELECT
              CASE
                WHEN ${pinnedObservationTupleVersion}::text IS NOT NULL
                  AND (observation.tableoid::text || ':' || pg_relation_filenode(observation.tableoid)::text || ':' || observation.ctid::text || ':' || observation.xmin::text || ':' || observation.cmin::text) = ${pinnedObservationTupleVersion}::text
                THEN NULL
                ELSE candidate_observation_payload(observation.payload)
              END AS payload,
              (${pinnedObservationTupleVersion}::text IS NOT NULL
                AND (observation.tableoid::text || ':' || pg_relation_filenode(observation.tableoid)::text || ':' || observation.ctid::text || ':' || observation.xmin::text || ':' || observation.cmin::text) = ${pinnedObservationTupleVersion}::text) AS tuple_matches
            FROM intraday_candidate_observations AS observation
            WHERE observation.content_hash = ${saved.plan.observationHash}`,
            )
            if (
              !observationCheck.tuple_matches &&
              (yield* Effect.fromResult(canonicalHashV1Result(observationCheck.payload))) !== saved.plan.observationHash
            )
              return yield* persistError('Jev batch observation bytes differ from their stored hash')
            const requested = saved.plan.candidates.flatMap((candidate) =>
              candidate.status === JevCandidatePlanStatus.Requested
                ? [{ requestId: candidate.request.requestId, symbol: candidate.symbol }]
                : [],
            )
            const requestIds = requested.map((candidate) => candidate.requestId)
            if (requested.length > 0) {
              const rows = yield* Schema.decodeUnknownEffect(
                Schema.Array(
                  Schema.Struct({
                    content_hash: Sha256Schema,
                    payload: Schema.NullOr(Schema.Unknown),
                    tuple_matches: Schema.Boolean,
                    matching_symbols: Schema.Array(SymbolSchema),
                  }),
                ),
                strictParseOptions,
              )(
                yield* sql`
                SELECT observation.content_hash,
                  CASE
                    WHEN observation.content_hash = ${saved.plan.observationHash}
                      AND ${pinnedObservationTupleVersion}::text IS NOT NULL
                      AND (observation.tableoid::text || ':' || pg_relation_filenode(observation.tableoid)::text || ':' || observation.ctid::text || ':' || observation.xmin::text || ':' || observation.cmin::text) = ${pinnedObservationTupleVersion}::text
                    THEN NULL
                    ELSE candidate_observation_payload(observation.payload)
                  END AS payload,
                  (observation.content_hash = ${saved.plan.observationHash}
                    AND ${pinnedObservationTupleVersion}::text IS NOT NULL
                    AND (observation.tableoid::text || ':' || pg_relation_filenode(observation.tableoid)::text || ':' || observation.ctid::text || ':' || observation.xmin::text || ':' || observation.cmin::text) = ${pinnedObservationTupleVersion}::text) AS tuple_matches,
                  ARRAY(
                    SELECT candidate.symbol
                    FROM jsonb_array_elements_text(candidate_manifest(observation.payload)->'candidateSymbols') AS candidate(symbol)
                    WHERE candidate.symbol IN ${sql.in(requested.map((candidate) => candidate.symbol))}
                      AND NOT EXISTS (
                        SELECT 1 FROM jsonb_array_elements(candidate_manifest(observation.payload)->'candidateExclusions') AS excluded
                        WHERE excluded->>'symbol' = candidate.symbol
                      )
                  ) AS matching_symbols
                FROM intraday_candidate_observations AS observation
                WHERE observation.cycle_id = ${saved.plan.cycleId}
                  AND observation.observed_at = ${saved.plan.observedAt}::timestamptz
                  AND ${jsonbText('observation.payload', ObservationPayloadPaths.authorityGenerationHash)} = ${saved.plan.authorityGenerationHash}
                  AND ${jsonbText('observation.payload', ObservationPayloadPaths.observedAt)} = ${saved.plan.observedAt}
                  AND ${jsonbText('observation.payload', ObservationPayloadPaths.manifestObservedAt)} = ${saved.plan.observedAt}
                  AND ${jsonbText('observation.payload', ObservationPayloadPaths.manifestSnapshotId)} = ${saved.plan.snapshotId}
              `,
              )
              const matched = new Set<string>()
              for (const row of rows) {
                if (row.matching_symbols.length === 0) continue
                if (
                  !row.tuple_matches &&
                  (yield* Effect.fromResult(canonicalHashV1Result(row.payload))) !== row.content_hash
                )
                  return yield* persistError('Jev candidate observation content differs from its committed identity')
                for (const symbol of row.matching_symbols) matched.add(symbol)
              }
              if (requested.some((candidate) => !matched.has(candidate.symbol)))
                return yield* persistError('Jev batch request has no matching persisted candidate observation')
            }
            const rows =
              requestIds.length === 0
                ? []
                : yield* Effect.gen(function* () {
                    yield* sql`
                    SELECT request_id FROM jev_evaluation_requests
                    WHERE request_id IN ${sql.in(requestIds)} FOR UPDATE
                  `
                    return yield* Schema.decodeUnknownEffect(
                      Schema.Array(StoredEvaluationRow),
                      strictParseOptions,
                    )(
                      yield* sql`
                    SELECT request.request_id, request.payload AS request, receipt.payload AS receipt,
                      resolution.payload AS resolution
                    FROM jev_evaluation_requests AS request
                    LEFT JOIN jev_evaluation_receipts AS receipt USING (request_id)
                    LEFT JOIN jev_evaluation_resolutions AS resolution USING (request_id)
                    WHERE request.request_id IN ${sql.in(requestIds)}
                  `,
                    )
                  })
            const evidenceByRequestId = new Map<string, JevEvaluationEvidence>()
            for (const row of rows) {
              const request = yield* Effect.fromResult(decodeJevEvaluationRequest(row.request, effectivePolicy))
              if (request.requestId !== row.request_id)
                return yield* persistError('Stored Jev request identity differs')
              const receipt =
                row.receipt === null
                  ? null
                  : yield* Effect.fromResult(decodeJevEvaluationReceipt(request, row.receipt, effectivePolicy))
              const resolution =
                row.resolution === null
                  ? null
                  : yield* Effect.fromResult(decodeJevResolution(request, receipt, row.resolution))
              if (receipt !== null && resolution === null)
                return yield* persistError('A Jev receipt has no committed resolution')
              evidenceByRequestId.set(request.requestId, { request, receipt, resolution })
            }
            const pending = []
            for (const planned of saved.plan.candidates) {
              if (planned.status === JevCandidatePlanStatus.Excluded) continue
              const evidence = evidenceByRequestId.get(planned.request.requestId) ?? null
              pending.push({ planned, evidence })
            }
            const now = yield* Clock.currentTimeMillis
            if (now < Date.parse(saved.plan.observedAt))
              return yield* persistError('Jev batch clock regressed before observation')
            const expired = now >= Date.parse(saved.plan.expiresAt)
            if (!expired && pending.some(({ evidence }) => evidence?.resolution == null)) return saved
            const completedAt = utcInstantFromEpochMillis(now)
            const candidates: JevBatchResult['candidates'][number][] = []
            for (const planned of saved.plan.candidates) {
              if (planned.status === JevCandidatePlanStatus.Excluded) {
                candidates.push({ symbol: planned.symbol, status: JevCandidateResultStatus.Excluded })
                continue
              }
              const found = pending.find((entry) => entry.planned.symbol === planned.symbol)
              if (found === undefined) return yield* persistError('Jev finalization lost a planned candidate')
              if (found.evidence === null) {
                candidates.push({
                  symbol: planned.symbol,
                  status: JevCandidateResultStatus.Unattempted,
                  requestId: planned.request.requestId,
                })
                continue
              }
              let resolution = found.evidence.resolution
              if (resolution === null) {
                resolution = yield* Effect.fromResult(
                  makeJevResolution(planned.request, found.evidence.receipt, {
                    schemaVersion: 'bayn.jev-evaluation-resolution.v1',
                    requestId: planned.request.requestId,
                    status: JevResolutionStatus.Abandoned,
                    abandonedAt: completedAt,
                  }),
                )
                yield* sql`INSERT INTO jev_evaluation_resolutions (request_id, resolution_hash, payload)
              VALUES (${resolution.requestId}, ${resolution.resolutionHash}, ${sql.json(resolution)})`
              }
              candidates.push({
                symbol: planned.symbol,
                status: JevCandidateResultStatus.Resolved,
                requestId: planned.request.requestId,
                receipt: found.evidence.receipt,
                resolution,
              })
            }
            const result = yield* Effect.fromResult(
              makeJevBatchResult(
                saved.plan,
                {
                  schemaVersion: 'bayn.jev-batch-result.v1',
                  batchId,
                  completedAt,
                  candidates,
                },
                effectivePolicy,
              ),
            )
            return yield* recordResult(saved.plan, result, policyOptions)
          }),
        )
      }).pipe(Effect.mapError(persistError))

    const pending = (cycleId: string, authorityGenerationHash?: string) =>
      Effect.gen(function* () {
        yield* Schema.decodeUnknownEffect(Sha256Schema)(cycleId)
        if (authorityGenerationHash !== undefined)
          yield* Schema.decodeUnknownEffect(Sha256Schema)(authorityGenerationHash)
        const rows = yield* Schema.decodeUnknownEffect(
          Schema.Array(Schema.Struct({ batch_id: Sha256Schema })),
          strictParseOptions,
        )(
          yield* sql`
          SELECT plan.batch_id FROM jev_batch_plans AS plan
          LEFT JOIN jev_batch_results AS result USING (batch_id)
          WHERE plan.cycle_id = ${cycleId}
            AND ${authorityGenerationHash === undefined ? sql`true` : sql`plan.authority_generation_hash = ${authorityGenerationHash}`}
            AND result.batch_id IS NULL
          ORDER BY ${jsonbText('plan.payload', InferenceWorkPayloadPaths.observedAt)}, plan.batch_id COLLATE "C"
        `,
        )
        return rows.map((row) => row.batch_id)
      }).pipe(Effect.mapError(persistError))

    const complete = (
      sourcePlan: JevBatchPlan,
      observation: unknown,
      sourceResult: JevBatchResult,
      completeOptions?: JevBatchStorePolicyOptions,
    ) =>
      Effect.gen(function* () {
        yield* requireAutocommit
        const effectivePolicy = yield* resolveStorePolicy(completeOptions?.servingPolicy)
        const policyOptions: JevBatchStorePolicyOptions | undefined =
          effectivePolicy === undefined ? undefined : { servingPolicy: effectivePolicy }
        const source = readClaimedJevSource(observation)
        if (source !== undefined && source.plan !== sourcePlan)
          return yield* persistError('Completed batch claim differs from its admitted plan')
        const { plan, result, entries } = yield* Effect.gen(function* () {
          const plan = source?.plan ?? (yield* Effect.fromResult(decodeJevBatchPlan(sourcePlan, effectivePolicy)))
          const result =
            source !== undefined && isVerifiedJevCompletion(plan, sourceResult)
              ? sourceResult
              : yield* Effect.fromResult(decodeJevBatchResult(plan, sourceResult, effectivePolicy))
          if (
            source === undefined &&
            (yield* Effect.fromResult(canonicalHashV1Result(observation))) !== plan.observationHash
          )
            return yield* persistError('Completed batch observation differs from its admitted source')
          const entries = []
          for (const [index, candidate] of result.candidates.entries()) {
            if (candidate.status === JevCandidateResultStatus.Excluded) continue
            const planned = plan.candidates[index]
            if (
              planned?.status !== JevCandidatePlanStatus.Requested ||
              candidate.status !== JevCandidateResultStatus.Resolved ||
              candidate.receipt === null ||
              candidate.resolution.status !== JevResolutionStatus.Recorded
            )
              return yield* persistError('Normal batch completion requires every committed candidate result')
            entries.push({ request: planned.request, receipt: candidate.receipt, resolution: candidate.resolution })
          }
          return { plan, result, entries }
        }).pipe(
          withObservedStage('bayn.jev.batch-completion.phase', {
            operation: 'validation',
            diagnosticOnly: true,
          }),
        )
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            // Take the batch lock before its request locks, as the independent receipt writer does.
            // When claim() pinned both MVCC tuple versions and verified observation bindings, skip
            // detoasting/re-hashing unmodified tuples; any tuple mismatch falls back to the full SQL check.
            const pins = source?.pins
            const verifyLock = Effect.gen(function* () {
              if (source !== undefined && pins !== undefined && pins.observationBindingsVerified) {
                const expectedRequests = entries.map((entry) => ({ payload: entry.request }))
                const [fast] = yield* Schema.decodeUnknownEffect(
                  Schema.Tuple([Schema.Struct({ tuple_matched: Schema.Boolean, matches: Schema.Boolean })]),
                  strictParseOptions,
                )(
                  yield* sql`WITH locked_plan AS MATERIALIZED (
                  SELECT plan.batch_id, plan.cycle_id, plan.authority_generation_hash
                  FROM jev_batch_plans plan
                  JOIN intraday_candidate_observations observation ON observation.content_hash=plan.observation_hash
                  WHERE plan.batch_id=${plan.batchId}
                    AND plan.observation_hash=${plan.observationHash}
                    AND plan.cycle_id=${plan.cycleId}
                    AND plan.authority_generation_hash=${plan.authorityGenerationHash}
                    AND observation.cycle_id=plan.cycle_id
                    AND observation.observed_at=${plan.observedAt}::timestamptz
                    AND (plan.tableoid::text || ':' || pg_relation_filenode(plan.tableoid)::text || ':' || plan.ctid::text || ':' || plan.xmin::text || ':' || plan.cmin::text)=${pins.planTupleVersion}::text
                    AND (observation.tableoid::text || ':' || pg_relation_filenode(observation.tableoid)::text || ':' || observation.ctid::text || ':' || observation.xmin::text || ':' || observation.cmin::text)=${pins.observationTupleVersion}::text
                    AND EXISTS (
                      SELECT 1 FROM jev_inference_work work WHERE work.batch_id=plan.batch_id
                        AND work.claimed_at IS NOT NULL
                        AND work.source_sha256=decode(${source.seal},'hex')
                    )
                  FOR UPDATE OF plan
                ), requested AS MATERIALIZED (
                  SELECT r.payload->>'requestId' AS request_id, r.payload, plan.cycle_id,
                    plan.authority_generation_hash
                  FROM locked_plan plan
                  CROSS JOIN LATERAL jsonb_to_recordset(${sql.json(expectedRequests)}::jsonb) AS r(payload jsonb)
                ), locked_requests AS MATERIALIZED (
                  SELECT request.request_id FROM requested
                  JOIN jev_evaluation_requests request ON request.request_id=requested.request_id
                    AND CASE
                      WHEN request.inserted_xid IS NOT NULL
                        AND request.xmin <> '2'::xid
                        AND request.xmin = request.inserted_xid::xid
                        AND request.payload_sha256 IS NOT NULL
                      THEN request.payload_sha256 = pg_catalog.sha256(pg_catalog.convert_to(requested.payload::text, 'UTF8'))
                      ELSE request.payload = requested.payload
                    END
                    AND request.cycle_id=requested.cycle_id
                    AND request.authority_generation_hash=requested.authority_generation_hash
                  ORDER BY request.request_id COLLATE "C" FOR UPDATE OF request
                )
                SELECT EXISTS (SELECT 1 FROM locked_plan) AS tuple_matched,
                  (SELECT count(*) FROM locked_requests)=${entries.length}
                  AND NOT EXISTS (
                    SELECT 1 FROM locked_requests
                    JOIN jev_evaluation_receipts receipt USING (request_id)
                    LEFT JOIN jev_evaluation_resolutions resolution USING (request_id)
                    WHERE resolution.request_id IS NULL
                  ) AS matches`,
                )
                if (fast.tuple_matched) {
                  if (!fast.matches) return yield* persistError('Claimed batch request locks failed verification')
                  return
                }
              }
              yield* sql`WITH locked_plan AS MATERIALIZED (
              SELECT plan.batch_id, plan.cycle_id, plan.authority_generation_hash, plan.payload,
                source.manifest
              FROM jev_batch_plans plan
              JOIN intraday_candidate_observations observation ON observation.content_hash=plan.observation_hash
              CROSS JOIN LATERAL jsonb_to_record(candidate_observation_payload(observation.payload)) AS source(
                "authorityGenerationHash" text, "observedAt" text, manifest jsonb
              )
              WHERE plan.batch_id=${plan.batchId}
                AND plan.payload=${sql.json(plan)} AND plan.observation_hash=${plan.observationHash}
                AND plan.cycle_id=${plan.cycleId} AND plan.authority_generation_hash=${plan.authorityGenerationHash}
                AND observation.cycle_id=plan.cycle_id AND observation.observed_at=${plan.observedAt}::timestamptz
                AND ${
                  source === undefined
                    ? sql`candidate_observation_payload(observation.payload)=${sql.json(observation)}`
                    : sql`EXISTS (
                      SELECT 1 FROM jev_inference_work work WHERE work.batch_id=plan.batch_id
                        AND work.claimed_at IS NOT NULL
                        AND work.source_sha256=decode(${source.seal},'hex')
                        AND sha256(convert_to(candidate_observation_payload(observation.payload)::text, 'UTF8'))=work.source_sha256
                    )`
                }
                AND source."authorityGenerationHash"=plan.authority_generation_hash
                AND source."observedAt"=${plan.observedAt}
                AND source.manifest->>'observedAt'=${plan.observedAt}
                AND source.manifest->>'snapshotId'=${plan.snapshotId}
              FOR UPDATE OF plan
            ), requested AS MATERIALIZED (
              SELECT candidate->>'symbol' AS symbol, candidate->'request' AS payload, plan.cycle_id,
                plan.authority_generation_hash, plan.manifest
              FROM locked_plan plan CROSS JOIN LATERAL jsonb_array_elements(${jsonbValue('plan.payload', InferenceWorkPayloadPaths.candidates)}) candidate
              WHERE candidate->>'status'=${JevCandidatePlanStatus.Requested}
            ), locked_requests AS MATERIALIZED (
              SELECT request.request_id FROM requested
              JOIN jev_evaluation_requests request ON request.request_id=requested.payload->>'requestId'
                AND CASE
                  WHEN request.inserted_xid IS NOT NULL
                    AND request.xmin <> '2'::xid
                    AND request.xmin = request.inserted_xid::xid
                    AND request.payload_sha256 IS NOT NULL
                  THEN request.payload_sha256 = pg_catalog.sha256(pg_catalog.convert_to(requested.payload::text, 'UTF8'))
                  ELSE request.payload = requested.payload
                END
                AND request.cycle_id=requested.cycle_id
                AND request.authority_generation_hash=requested.authority_generation_hash
              WHERE (requested.manifest->'candidateSymbols') ? requested.symbol
                AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(requested.manifest->'candidateExclusions') excluded
                  WHERE excluded->>'symbol'=requested.symbol)
              ORDER BY request.request_id COLLATE "C" FOR UPDATE OF request
            )
            SELECT EXISTS (SELECT 1 FROM locked_plan)
              AND (SELECT count(*) FROM locked_requests)=${entries.length}
              AND NOT EXISTS (
                SELECT 1 FROM locked_requests
                JOIN jev_evaluation_receipts receipt USING (request_id)
                LEFT JOIN jev_evaluation_resolutions resolution USING (request_id)
                WHERE resolution.request_id IS NULL
              ) AS matches`.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Matches, strictParseOptions)))
            })
            yield* verifyLock.pipe(
              withObservedStage('bayn.jev.batch-completion.phase', {
                dependency: 'postgresql',
                operation: 'lock',
                diagnosticOnly: true,
              }),
            )
            if (Arr.isArrayNonEmpty(entries)) {
              const [completion] = yield* insertJevEvaluationCompletion(sql, entries, plan, result).pipe(
                Effect.flatMap(Schema.decodeUnknownEffect(CompletionWriteRow, strictParseOptions)),
                withObservedStage('bayn.jev.batch-completion.phase', {
                  dependency: 'postgresql',
                  operation: 'receipts',
                  diagnosticOnly: true,
                }),
              )
              if (completion.all_fresh) {
                if (completion.result_inserted) return { plan, result } satisfies JevBatchEvidence
                return yield* Effect.gen(function* () {
                  const saved = yield* read(plan.batchId, policyOptions)
                  if (saved === null || saved.result === null)
                    return yield* persistError('A competing Jev batch result did not commit')
                  return saved
                }).pipe(
                  withObservedStage('bayn.jev.batch-completion.phase', {
                    dependency: 'postgresql',
                    operation: 'result',
                    diagnosticOnly: true,
                  }),
                )
              }
              // The receipt insert trigger checks the independent committed handoff.
              // Conflicting receipts and prior abandonment cannot seal a fresh batch.
              // Any conflict falls back to full evidence verification before recording the batch result.
              yield* sql`SELECT NOT EXISTS (
              SELECT 1 FROM jsonb_array_elements(${sql.json(result.candidates)}::jsonb) candidate
              LEFT JOIN jev_evaluation_receipts receipt ON receipt.request_id=candidate->>'requestId'
              LEFT JOIN jev_evaluation_resolutions resolution ON resolution.request_id=candidate->>'requestId'
              WHERE candidate->>'status'=${JevCandidateResultStatus.Resolved}
                AND (receipt.payload IS DISTINCT FROM candidate->'receipt'
                  OR resolution.payload IS DISTINCT FROM candidate->'resolution'
                  OR receipt.receipt_hash IS DISTINCT FROM candidate#>>'{receipt,receiptHash}'
                  OR resolution.resolution_hash IS DISTINCT FROM candidate#>>'{resolution,resolutionHash}')
            ) AS matches`.pipe(
                Effect.flatMap(Schema.decodeUnknownEffect(Matches, strictParseOptions)),
                withObservedStage('bayn.jev.batch-completion.phase', {
                  dependency: 'postgresql',
                  operation: 'evidence',
                  diagnosticOnly: true,
                }),
              )
            }
            return yield* recordResult(plan, result, policyOptions).pipe(
              withObservedStage('bayn.jev.batch-completion.phase', {
                dependency: 'postgresql',
                operation: 'result',
                diagnosticOnly: true,
              }),
            )
          }),
        )
      }).pipe(
        Effect.mapError(persistError),
        withObservedStage('bayn.jev.batch-completion', { dependency: 'postgresql' }),
      )

    return { read, pending, begin, finish, complete } satisfies typeof JevBatchStore.Service
  })

export const makeJevBatchStore = makeJevBatchStoreWithOptions()

export const JevBatchStoreLive = Layer.effect(JevBatchStore, makeJevBatchStore)

export interface JevTerminalBatchSettlementSummary {
  readonly candidates: number
  readonly sealed: number
  readonly pending: number
  readonly failed: number
}

export interface JevTerminalBatchSettlementCursor {
  /** The account binding prevents a progress hint from being reused across owners. */
  readonly accountId: string
  /** Preserve database microseconds; Date truncation can repeat a page. Null restarts at the oldest row. */
  position: { readonly terminalAt: string; readonly batchId: string } | null
}

export const makeJevTerminalBatchSettlementCursor = (accountId: string): JevTerminalBatchSettlementCursor => ({
  accountId,
  position: null,
})

/**
 * Seal expired Jev batches from terminal cycles using the existing finalizer.
 *
 * The metadata query is intentionally bounded and does not select plan payloads. Only
 * those candidate IDs are then decoded by `read`/`finish`, bounding payload reads
 * and finalization work on each 30-second pass.
 */
export const settleExpiredTerminalJevBatches = (
  sql: PgClient.PgClient,
  accountId: string,
  cursor: JevTerminalBatchSettlementCursor = makeJevTerminalBatchSettlementCursor(accountId),
) =>
  Effect.gen(function* () {
    if (cursor.accountId !== accountId)
      return yield* operationalError({
        component: 'database',
        operation: 'jev-terminal-batch-settlement',
        message: 'Jev terminal batch settlement cursor belongs to another account',
      })
    const batches = yield* makeJevBatchStore.pipe(Effect.provideService(PgClient.PgClient, sql))
    let candidates = 0
    let sealed = 0
    let pending = 0
    let failed = 0
    for (let page = 0; page < jevTerminalBatchSettlementScanPages; page += 1) {
      const after: Statement.Fragment =
        cursor.position === null
          ? sql``
          : sql`AND (
              cycle.terminal_at > ${cursor.position.terminalAt}::timestamptz
              OR (
                cycle.terminal_at = ${cursor.position.terminalAt}::timestamptz
                AND unresolved_plan.batch_id COLLATE "C" > ${cursor.position.batchId} COLLATE "C"
              )
            )`
      const rows: ReadonlyArray<{ readonly batch_id: string; readonly terminal_at: string }> =
        yield* Schema.decodeUnknownEffect(
          SettlementBatchIds,
          strictParseOptions,
        )(
          yield* sql`
          WITH metadata_candidates AS MATERIALIZED (
            SELECT unresolved_plan.batch_id, cycle.terminal_at AS terminal_at_sort,
              to_char(cycle.terminal_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS terminal_at
            FROM jev_batch_plans_unresolved AS unresolved_plan
            JOIN autonomous_cycles AS cycle ON cycle.cycle_id = unresolved_plan.cycle_id
              AND cycle.account_id = unresolved_plan.account_id
            WHERE unresolved_plan.account_id = ${accountId}
              AND cycle.strategy_name = 'jev'
              AND cycle.state IN ('COMPLETED', 'NO_TRADE', 'BLOCKED')
              AND cycle.terminal_at IS NOT NULL
              AND NOT EXISTS (
                SELECT 1 FROM jev_batch_results AS result WHERE result.batch_id = unresolved_plan.batch_id
              )
              AND NOT EXISTS (
                SELECT 1 FROM jev_inference_work AS work WHERE work.batch_id = unresolved_plan.batch_id
              )
              ${after}
            ORDER BY cycle.terminal_at, unresolved_plan.batch_id COLLATE "C"
            LIMIT ${jevTerminalBatchSettlementLimit}
          )
          SELECT batch_id, terminal_at FROM metadata_candidates
          ORDER BY terminal_at_sort, batch_id COLLATE "C"
        `,
        )
      if (rows.length === 0) {
        // Reaching the end wraps the non-authoritative hint. A later pass retries
        // failures from the beginning without allowing this pass to rescan them.
        cursor.position = null
        break
      }

      for (const { batch_id: batchId, terminal_at: terminalAt } of rows) {
        cursor.position = { terminalAt, batchId }
        candidates += 1
        const result = yield* Effect.gen(function* () {
          const saved = yield* batches.read(batchId)
          if (saved === null) return 'failed' as const
          if (saved.result !== null) return 'sealed' as const
          if ((yield* Clock.currentTimeMillis) < Date.parse(saved.plan.expiresAt)) return 'pending' as const
          const finished = yield* batches.finish(batchId)
          return finished.result === null ? ('pending' as const) : ('sealed' as const)
        }).pipe(Effect.exit)
        if (Exit.isFailure(result)) {
          if (Cause.hasInterrupts(result.cause) || Cause.hasDies(result.cause))
            return yield* Effect.failCause(result.cause)
          failed += 1
          yield* Effect.logWarning('Jev terminal batch settlement failed').pipe(
            Effect.annotateLogs({ batchId, settlement: 'FINISH_FAILED', cause: Cause.pretty(result.cause) }),
          )
        } else if (result.value === 'sealed') sealed += 1
        else if (result.value === 'pending') pending += 1
        else {
          failed += 1
          yield* Effect.logWarning('Jev terminal batch plan disappeared during settlement').pipe(
            Effect.annotateLogs({ batchId, settlement: 'MISSING_PLAN' }),
          )
        }
      }

      if (rows.length < jevTerminalBatchSettlementLimit) {
        // The next invocation starts a fresh cycle. This keeps failed rows retryable
        // while giving later rows a bounded opportunity on this pass.
        cursor.position = null
        break
      }
    }
    return { candidates, sealed, pending, failed } satisfies JevTerminalBatchSettlementSummary
  }).pipe(Effect.provideService(PgClient.PgClient, sql))
