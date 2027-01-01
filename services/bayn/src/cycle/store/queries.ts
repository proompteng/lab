import { isIntradayAlphaTarget } from '../../strategy/runtime-decision'
import { PgClient } from '@effect/sql-pg'
import { Effect, Schema } from 'effect'
import { isFragment, type Fragment } from 'effect/sql/Statement'
import type { StreamingVerifiedSnapshotReference } from '../../market-data/streaming/reference'
import { postgresWallClock, type DatabaseClock } from '../../db/clock'
import { peakEquityQuery } from '../../db/risk-valuation-query'
import { PositiveMicrosSchema } from '../../execution/contracts'
import type { SimulatedExecutionClock } from '../../intraday-replay/clock'

import { serializeJsonWithCachedFrozenSubtrees } from '../../hash'
import { createInternalSlot } from '../../internal-brand'
import { createBoundedLruMap } from '../../lru'
import { legacyExecutionAuthorityToken } from '../../execution/legacy-wire'
import { Sha256Schema, StrictNonEmptyStringSchema, strictParseOptions } from '../../schemas'
import { isChartEntryTarget } from '../../strategy/runtime-decision'
import {
  decodeCycleDecisionDocument,
  type CycleDecisionDocument,
  type ExecutionDecisionDocument,
} from '../../shadow-decision-contract'
import { withObservedStage } from '../../telemetry'
import { CycleState, type AutonomousCycle } from '../model'
import { attachCycleDecisionStoreEvidence } from './decision-contract'
import {
  DecisionEvidenceMismatch,
  failCycleStore,
  type CycleAuthoritySlot,
  type CycleRecoveryScope,
  type CycleStoreInternalError,
  type ReadDecisionDocumentOptions,
} from './model'
import {
  decodeDecisionEvidenceMatch,
  decodeDecisionEvidenceMismatch,
  decodeStoredCycles,
  decodeStoredDecisionDocumentRows,
} from './rows'

export interface RetainedDecisionInputTuple {
  readonly cycleId: string
  readonly decisionHash: string | null
  readonly tupleVersion: string
  readonly bytes?: number
}

export interface PersistedDecisionWithEvidence {
  readonly mismatch: DecisionEvidenceMismatch | null
  readonly decisionHash: string | null
  readonly tupleVersion: string | null
  readonly documentBytes: number | null
  readonly foldedSnapshotReferenceDiverged?: boolean
  readonly foldedPricingSnapshotReferenceDiverged?: boolean
}

export interface PersistDecisionWithEvidenceOptions {
  readonly foldedStreamingSnapshotReference?: StreamingVerifiedSnapshotReference
  readonly foldedPricingSnapshotReference?: StreamingVerifiedSnapshotReference
}

type PersistDecisionWithEvidenceFn = (
  cycleId: string,
  document: CycleDecisionDocument,
  options?: PersistDecisionWithEvidenceOptions,
) => Effect.Effect<PersistedDecisionWithEvidence, CycleStoreInternalError>

const combinedDecisionPersisterSlot = createInternalSlot<PersistDecisionWithEvidenceFn>(
  'bayn.cycle.combinedDecisionPersister',
)

export const getCombinedDecisionPersister = (
  decisionEvidenceMismatch: CycleQueries['decisionEvidenceMismatch'],
): PersistDecisionWithEvidenceFn | undefined => combinedDecisionPersisterSlot.get(decisionEvidenceMismatch)

const CombinedDecisionInsertRowsSchema = Schema.Tuple([
  Schema.Struct({
    mismatch: Schema.NullOr(Schema.Enum(DecisionEvidenceMismatch)),
    decision_hash: Schema.NullOr(Sha256Schema),
    tuple_version: Schema.NullOr(StrictNonEmptyStringSchema),
    snapshot_ref_matched: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
    pricing_ref_matched: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  }),
])
const decodeCombinedDecisionInsertRows = Schema.decodeUnknownEffect(
  CombinedDecisionInsertRowsSchema,
  strictParseOptions,
)

export interface CycleQueries {
  readonly retainDecisionInput: (
    document: CycleDecisionDocument,
    inputDigest: string | null,
    retainedTuple?: RetainedDecisionInputTuple,
  ) => Effect.Effect<void, CycleStoreInternalError>
  readonly selectCycle: (
    cycleId: string,
    locked: boolean,
  ) => Effect.Effect<readonly AutonomousCycle[], CycleStoreInternalError>
  readonly selectCycleByAuthoritySlot: (
    slot: CycleAuthoritySlot,
  ) => Effect.Effect<readonly AutonomousCycle[], CycleStoreInternalError>
  readonly selectDecisionDocuments: (
    cycleId: string,
    options?: ReadDecisionDocumentOptions,
  ) => Effect.Effect<readonly CycleDecisionDocument[], CycleStoreInternalError>
  readonly selectOldestUnfinishedCycle: (
    scope: CycleRecoveryScope,
  ) => Effect.Effect<readonly AutonomousCycle[], CycleStoreInternalError>
  readonly selectUnfinishedCycles: (
    scope: CycleRecoveryScope,
  ) => Effect.Effect<readonly AutonomousCycle[], CycleStoreInternalError>
  readonly decisionEvidenceMismatch: (
    document: CycleDecisionDocument,
  ) => Effect.Effect<DecisionEvidenceMismatch | null, CycleStoreInternalError>
  readonly executionCompletionEvidenceMatches: (
    document: ExecutionDecisionDocument,
    observedAt: string,
  ) => Effect.Effect<boolean, CycleStoreInternalError>
  readonly executionGenerationIsSuperseded: (
    document: ExecutionDecisionDocument,
  ) => Effect.Effect<boolean, CycleStoreInternalError>
}

const REPLAY_ACCOUNT_ID_PATTERN = /^replay-[0-9a-f]{64}$/

export interface ReplayCycleOpeningPeak {
  readonly clock: SimulatedExecutionClock
  readonly openingPeakEquityMicros: string
}

export type CycleStoreClock = DatabaseClock | ReplayCycleOpeningPeak

interface VerifiedReplayOpeningPeak {
  readonly accountId: string
  readonly sourceManifestHash: string
  readonly peakEquityMicros: string
}

const isReplayCycleOpeningPeak = (config: CycleStoreClock | undefined): config is ReplayCycleOpeningPeak =>
  typeof config === 'object' && config !== null && ('clock' in config || 'openingPeakEquityMicros' in config)

const isReplayClockBoundToAccount = (sql: PgClient.PgClient, clock: object, accountId: string): boolean => {
  if (!('now' in clock) || !isFragment(clock.now)) return false
  const [actualSql, actualParams] = sql`SELECT ${clock.now}`.compile()
  const [expectedSql, expectedParams] = sql`SELECT execution_account_now(${accountId})`.compile()
  return (
    actualSql === expectedSql &&
    expectedParams.length === 1 &&
    expectedParams[0] === accountId &&
    actualParams.length === 1 &&
    actualParams[0] === accountId
  )
}

const verifyReplayOpeningPeak = (
  sql: PgClient.PgClient,
  replay: ReplayCycleOpeningPeak,
): VerifiedReplayOpeningPeak | undefined => {
  const clock: unknown = replay.clock
  if (typeof clock !== 'object' || clock === null) return undefined
  const accountId = 'accountId' in clock ? clock.accountId : undefined
  const sourceManifestHash = 'sourceManifestHash' in clock ? clock.sourceManifestHash : undefined
  const peakEquityMicros: unknown = replay.openingPeakEquityMicros
  if (
    typeof accountId !== 'string' ||
    typeof sourceManifestHash !== 'string' ||
    !REPLAY_ACCOUNT_ID_PATTERN.test(accountId) ||
    !Schema.is(Sha256Schema)(sourceManifestHash) ||
    !Schema.is(PositiveMicrosSchema)(peakEquityMicros) ||
    !isReplayClockBoundToAccount(sql, clock, accountId)
  )
    return undefined
  return { accountId, sourceManifestHash, peakEquityMicros }
}

export const maximumRetainedDecisionEntries = 16
export const maximumRetainedDecisionEntryBytes = 16 * 1024 * 1024
export const maximumRetainedDecisionTotalBytes = 32 * 1024 * 1024

interface RetainedDecisionEntry {
  readonly document: CycleDecisionDocument
  readonly digest: string | null
  readonly bytes: number
  readonly cycleId?: string
  readonly decisionHash?: string | null
  readonly tupleVersion?: string
}

export const makeCycleQueries = (sql: PgClient.PgClient, clock?: CycleStoreClock): CycleQueries => {
  const replay = isReplayCycleOpeningPeak(clock) ? clock : undefined
  const verifiedReplayOpeningPeak = replay === undefined ? undefined : verifyReplayOpeningPeak(sql, replay)
  const databaseClock: DatabaseClock = isReplayCycleOpeningPeak(clock)
    ? verifiedReplayOpeningPeak !== undefined
      ? { now: sql`execution_account_now(${verifiedReplayOpeningPeak.accountId})` }
      : postgresWallClock(sql)
    : (clock ?? postgresWallClock(sql))
  // A receipt binds a verified body to a digest computed by PostgreSQL from the
  // actual row, never its claimed contentHash. Every read refreshes live guards.
  // Once PostgreSQL verifies the row digest, we also pin the row's MVCC tuple
  // version (tableoid, relfilenode, ctid, xmin, cmin) so subsequent reads of an
  // unmodified tuple avoid detoasting and re-hashing the multi-MB JSONB body,
  // while any update, delete+insert, or temp-table shadow falls back to sha256.
  // Retain a small byte-bounded LRU keyed by cycleId so concurrent Xenon cycles
  // do not thrash a single slot.
  const retainedDecisions = createBoundedLruMap<string, RetainedDecisionEntry>(maximumRetainedDecisionEntries)
  let retainedDecisionTotalBytes = 0

  const deleteRetainedDecision = (cycleId: string): void => {
    const existing = retainedDecisions.get(cycleId)
    if (existing !== undefined) {
      retainedDecisions.delete(cycleId)
      retainedDecisionTotalBytes = Math.max(0, retainedDecisionTotalBytes - existing.bytes)
    }
  }

  const storeRetainedDecision = (cycleId: string, entry: RetainedDecisionEntry): void => {
    if (entry.bytes > maximumRetainedDecisionEntryBytes) {
      deleteRetainedDecision(cycleId)
      return
    }
    deleteRetainedDecision(cycleId)
    while (retainedDecisionTotalBytes + entry.bytes > maximumRetainedDecisionTotalBytes) {
      const oldestKey = retainedDecisions.keys().next().value
      if (oldestKey === undefined) break
      deleteRetainedDecision(oldestKey)
    }
    if (retainedDecisions.size() >= maximumRetainedDecisionEntries) {
      const oldestKey = retainedDecisions.keys().next().value
      if (oldestKey !== undefined) deleteRetainedDecision(oldestKey)
    }
    retainedDecisions.set(cycleId, entry)
    retainedDecisionTotalBytes += entry.bytes
  }

  const retainDecisionForCycle = (
    targetCycleId: string | undefined,
    input: CycleDecisionDocument,
    inputDigest: string | null,
    retainedTuple?: Omit<RetainedDecisionInputTuple, 'bytes'> & { readonly bytes?: number },
  ) =>
    Effect.gen(function* () {
      // Binding supplies its decoded, private graph. Unknown objects still cross
      // the full boundary; only the decoder's owned frozen receipt can be reused.
      const document = yield* Effect.fromResult(decodeCycleDecisionDocument(input))
      const cycleId = targetCycleId ?? retainedTuple?.cycleId ?? document.bindings.cycleId
      const bytes = retainedTuple?.bytes ?? Buffer.byteLength(JSON.stringify(document), 'utf8')
      if (bytes > maximumRetainedDecisionEntryBytes) {
        deleteRetainedDecision(cycleId)
        return
      }
      storeRetainedDecision(cycleId, {
        document,
        digest: inputDigest,
        bytes,
        ...(retainedTuple === undefined
          ? {}
          : {
              cycleId: retainedTuple.cycleId,
              decisionHash: retainedTuple.decisionHash,
              tupleVersion: retainedTuple.tupleVersion,
            }),
      })
    })

  const retainDecisionInput: CycleQueries['retainDecisionInput'] = (input, inputDigest, retainedTuple) =>
    retainDecisionForCycle(undefined, input, inputDigest, retainedTuple)

  const selectCycle: CycleQueries['selectCycle'] = (cycleId, locked) => {
    const rows = locked
      ? sql<Record<string, unknown>>`
          SELECT
            cycle_id, schema_version, identity_schema_version, strategy_name,
            qualification_run_id, strategy_protocol_hash, account_id, entry_attempt_ordinal,
            signal_session_date::text AS signal_session_date, signal_calendar_version,
            execution_policy_schema_version, execution_policy_hash,
            strategy_execution_model_hash, submission_window_ms, submission_cutoff_before_open_ms,
            submission_cutoff_after_open_ms, warmup_after_open_ms, submission_cutoff_before_close_ms,
            window_schema_version, execution_calendar_schema_version,
            execution_calendar_source, execution_calendar_hash,
            execution_session_date::text AS execution_session_date,
            signal_close_at, publication_deadline_at, submission_open_at,
            execution_open_at, execution_close_at, submission_cutoff_at, state, snapshot_id,
            decision_hash, terminal_reason, state_version, created_at, updated_at, terminal_at
          FROM autonomous_cycles
          WHERE cycle_id = ${cycleId}
          FOR UPDATE
        `
      : sql<Record<string, unknown>>`
          SELECT
            cycle_id, schema_version, identity_schema_version, strategy_name,
            qualification_run_id, strategy_protocol_hash, account_id, entry_attempt_ordinal,
            signal_session_date::text AS signal_session_date, signal_calendar_version,
            execution_policy_schema_version, execution_policy_hash,
            strategy_execution_model_hash, submission_window_ms, submission_cutoff_before_open_ms,
            submission_cutoff_after_open_ms, warmup_after_open_ms, submission_cutoff_before_close_ms,
            window_schema_version, execution_calendar_schema_version,
            execution_calendar_source, execution_calendar_hash,
            execution_session_date::text AS execution_session_date,
            signal_close_at, publication_deadline_at, submission_open_at,
            execution_open_at, execution_close_at, submission_cutoff_at, state, snapshot_id,
            decision_hash, terminal_reason, state_version, created_at, updated_at, terminal_at
          FROM autonomous_cycles
          WHERE cycle_id = ${cycleId}
        `
    return rows.pipe(Effect.flatMap(decodeStoredCycles))
  }

  const selectCycleByAuthoritySlot: CycleQueries['selectCycleByAuthoritySlot'] = (slot) => {
    const query = sql<Record<string, unknown>>`
          SELECT
            cycle_id, schema_version, identity_schema_version, strategy_name,
            qualification_run_id, strategy_protocol_hash, account_id, entry_attempt_ordinal,
            signal_session_date::text AS signal_session_date, signal_calendar_version,
            execution_policy_schema_version, execution_policy_hash,
            strategy_execution_model_hash, submission_window_ms, submission_cutoff_before_open_ms,
            submission_cutoff_after_open_ms, warmup_after_open_ms, submission_cutoff_before_close_ms,
            window_schema_version, execution_calendar_schema_version,
            execution_calendar_source, execution_calendar_hash,
            execution_session_date::text AS execution_session_date,
            signal_close_at, publication_deadline_at, submission_open_at,
            execution_open_at, execution_close_at, submission_cutoff_at, state, snapshot_id,
            decision_hash, terminal_reason, state_version, created_at, updated_at, terminal_at
          FROM autonomous_cycles
          WHERE qualification_run_id = ${slot.qualificationRunId}
            AND account_id = ${slot.accountId}
            AND schema_version = 'bayn.autonomous-cycle.v4'
            AND strategy_name = 'jev'
            AND execution_session_date = ${slot.executionSessionDate}
          ORDER BY entry_attempt_ordinal DESC
          LIMIT 1
        `
    return query.pipe(Effect.flatMap(decodeStoredCycles))
  }

  const selectDecisionDocuments: CycleQueries['selectDecisionDocuments'] = (cycleId, options) =>
    Effect.gen(function* () {
      const storeEvidenceMode =
        options?.includeStoreEvidence === false
          ? 'none'
          : options?.includeStoreEvidence === 'completion-only'
            ? 'completion-only'
            : 'full'
      // Capture once: another fiber may replace the slot while this query waits.
      const retained = retainedDecisions.get(cycleId)
      const retainedTuple =
        retained !== undefined && retained.cycleId === cycleId && retained.tupleVersion !== undefined
          ? retained
          : undefined
      const tupleGuardEnabled = retainedTuple !== undefined
      const retainedTupleCycleId = retainedTuple?.cycleId ?? null
      const retainedTupleDecisionHash = retainedTuple?.decisionHash ?? null
      const retainedTupleVersion = retainedTuple?.tupleVersion ?? null
      const retainedTupleDigest = retainedTuple?.digest ?? retainedTuple?.document.contentHash ?? null
      yield* Effect.annotateCurrentSpan({
        'bayn.cycle.decision-read.include_store_evidence': storeEvidenceMode !== 'none',
        'bayn.cycle.decision-read.store_evidence_mode': storeEvidenceMode,
        'bayn.cycle.decision-read.retained_available': retained !== undefined,
        'bayn.cycle.decision-read.retained_wire_bytes': retained?.bytes ?? 0,
        'bayn.cycle.decision-read.tuple_guard_available': tupleGuardEnabled,
      })
      const rows = yield* storeEvidenceMode === 'full'
        ? sql<Record<string, unknown>>`
      WITH decision_read AS MATERIALIZED (
        SELECT
          autonomous_cycle_shadow_decisions.decision_hash,
          guard.tuple_version,
          guard.tuple_matches,
          CASE
            WHEN guard.tuple_matches THEN ${retainedTupleDigest}::text
            WHEN meta.document_digest IS NOT NULL THEN meta.document_digest
            ELSE encode(sha256(convert_to(document::text, 'UTF8')), 'hex')
          END AS document_digest,
          NULL::integer AS document_bytes,
          CASE
            WHEN guard.tuple_matches THEN NULL
            ELSE document
          END AS document,
          paper_cycle_completion_evidence_matches(
            autonomous_cycle_shadow_decisions.cycle_id,
            autonomous_cycle_shadow_decisions.decision_hash,
            ${databaseClock.now}
          ) AS execution_completion_evidence_matches,
          paper_cycle_generation_is_superseded(
            autonomous_cycle_shadow_decisions.cycle_id,
            autonomous_cycle_shadow_decisions.decision_hash
          ) AS execution_generation_is_superseded
        FROM autonomous_cycle_shadow_decisions
        LEFT JOIN execution_shadow_decision_metadata AS meta
          ON to_regclass('pg_temp.autonomous_cycle_shadow_decisions') IS NULL
         AND meta.cycle_id = autonomous_cycle_shadow_decisions.cycle_id
         AND meta.decision_hash = autonomous_cycle_shadow_decisions.decision_hash
        CROSS JOIN LATERAL (
          SELECT
            tv.tuple_version,
            (
              ${tupleGuardEnabled}::boolean
              AND autonomous_cycle_shadow_decisions.cycle_id = ${retainedTupleCycleId}::text
              AND autonomous_cycle_shadow_decisions.decision_hash IS NOT DISTINCT FROM ${retainedTupleDecisionHash}::text
              AND tv.tuple_version = ${retainedTupleVersion}::text
            ) AS tuple_matches
          FROM (
            SELECT
              autonomous_cycle_shadow_decisions.tableoid::text || ':' ||
              pg_relation_filenode(autonomous_cycle_shadow_decisions.tableoid)::text || ':' ||
              autonomous_cycle_shadow_decisions.ctid::text || ':' ||
              autonomous_cycle_shadow_decisions.xmin::text || ':' ||
              autonomous_cycle_shadow_decisions.cmin::text AS tuple_version
          ) AS tv
        ) AS guard
        WHERE autonomous_cycle_shadow_decisions.cycle_id = ${cycleId}
      )
      SELECT
        CASE WHEN tuple_matches OR document_digest = ${retained?.digest ?? null} THEN NULL ELSE document END AS document,
        CASE WHEN tuple_matches THEN true ELSE COALESCE(document_digest = ${retained?.digest ?? null}, false) END AS matches_retained_document,
        document_digest,
        document_bytes,
        decision_hash,
        tuple_version,
        execution_completion_evidence_matches,
        execution_generation_is_superseded
      FROM decision_read
      `.pipe(Effect.flatMap(decodeStoredDecisionDocumentRows))
        : storeEvidenceMode === 'completion-only'
          ? sql<Record<string, unknown>>`
      WITH decision_read AS MATERIALIZED (
        SELECT
          autonomous_cycle_shadow_decisions.decision_hash,
          guard.tuple_version,
          guard.tuple_matches,
          CASE
            WHEN guard.tuple_matches THEN ${retainedTupleDigest}::text
            WHEN meta.document_digest IS NOT NULL THEN meta.document_digest
            ELSE encode(sha256(convert_to(document::text, 'UTF8')), 'hex')
          END AS document_digest,
          CASE
            WHEN guard.tuple_matches THEN NULL::integer
            ELSE meta.document_bytes
          END AS document_bytes,
          CASE
            WHEN guard.tuple_matches THEN NULL
            ELSE document
          END AS document,
          paper_cycle_completion_evidence_matches(
            autonomous_cycle_shadow_decisions.cycle_id,
            autonomous_cycle_shadow_decisions.decision_hash,
            ${databaseClock.now}
          ) AS execution_completion_evidence_matches,
          NULL::boolean AS execution_generation_is_superseded
        FROM autonomous_cycle_shadow_decisions
        LEFT JOIN execution_shadow_decision_metadata AS meta
          ON to_regclass('pg_temp.autonomous_cycle_shadow_decisions') IS NULL
         AND meta.cycle_id = autonomous_cycle_shadow_decisions.cycle_id
         AND meta.decision_hash = autonomous_cycle_shadow_decisions.decision_hash
        CROSS JOIN LATERAL (
          SELECT
            tv.tuple_version,
            (
              ${tupleGuardEnabled}::boolean
              AND autonomous_cycle_shadow_decisions.cycle_id = ${retainedTupleCycleId}::text
              AND autonomous_cycle_shadow_decisions.decision_hash IS NOT DISTINCT FROM ${retainedTupleDecisionHash}::text
              AND tv.tuple_version = ${retainedTupleVersion}::text
            ) AS tuple_matches
          FROM (
            SELECT
              autonomous_cycle_shadow_decisions.tableoid::text || ':' ||
              pg_relation_filenode(autonomous_cycle_shadow_decisions.tableoid)::text || ':' ||
              autonomous_cycle_shadow_decisions.ctid::text || ':' ||
              autonomous_cycle_shadow_decisions.xmin::text || ':' ||
              autonomous_cycle_shadow_decisions.cmin::text AS tuple_version
          ) AS tv
        ) AS guard
        WHERE autonomous_cycle_shadow_decisions.cycle_id = ${cycleId}
      )
      SELECT
        CASE WHEN tuple_matches OR document_digest = ${retained?.digest ?? null} THEN NULL ELSE document END AS document,
        CASE WHEN tuple_matches THEN true ELSE COALESCE(document_digest = ${retained?.digest ?? null}, false) END AS matches_retained_document,
        document_digest,
        document_bytes,
        decision_hash,
        tuple_version,
        execution_completion_evidence_matches,
        execution_generation_is_superseded
      FROM decision_read
      `.pipe(Effect.flatMap(decodeStoredDecisionDocumentRows))
          : sql<Record<string, unknown>>`
      WITH decision_read AS MATERIALIZED (
        SELECT
          autonomous_cycle_shadow_decisions.decision_hash,
          guard.tuple_version,
          guard.tuple_matches,
          CASE
            WHEN guard.tuple_matches THEN ${retainedTupleDigest}::text
            WHEN meta.document_digest IS NOT NULL THEN meta.document_digest
            ELSE encode(sha256(encoded.utf8_bytes), 'hex')
          END AS document_digest,
          CASE
            WHEN guard.tuple_matches THEN NULL::integer
            WHEN meta.document_bytes IS NOT NULL THEN meta.document_bytes
            ELSE octet_length(encoded.utf8_bytes)::integer
          END AS document_bytes,
          CASE
            WHEN guard.tuple_matches THEN NULL
            ELSE document
          END AS document,
          NULL::boolean AS execution_completion_evidence_matches,
          NULL::boolean AS execution_generation_is_superseded
        FROM autonomous_cycle_shadow_decisions
        LEFT JOIN execution_shadow_decision_metadata AS meta
          ON to_regclass('pg_temp.autonomous_cycle_shadow_decisions') IS NULL
         AND meta.cycle_id = autonomous_cycle_shadow_decisions.cycle_id
         AND meta.decision_hash = autonomous_cycle_shadow_decisions.decision_hash
        CROSS JOIN LATERAL (
          SELECT
            tv.tuple_version,
            (
              ${tupleGuardEnabled}::boolean
              AND autonomous_cycle_shadow_decisions.cycle_id = ${retainedTupleCycleId}::text
              AND autonomous_cycle_shadow_decisions.decision_hash IS NOT DISTINCT FROM ${retainedTupleDecisionHash}::text
              AND tv.tuple_version = ${retainedTupleVersion}::text
            ) AS tuple_matches
          FROM (
            SELECT
              autonomous_cycle_shadow_decisions.tableoid::text || ':' ||
              pg_relation_filenode(autonomous_cycle_shadow_decisions.tableoid)::text || ':' ||
              autonomous_cycle_shadow_decisions.ctid::text || ':' ||
              autonomous_cycle_shadow_decisions.xmin::text || ':' ||
              autonomous_cycle_shadow_decisions.cmin::text AS tuple_version
          ) AS tv
        ) AS guard
        CROSS JOIN LATERAL (
          SELECT
            CASE
              WHEN guard.tuple_matches OR (meta.document_digest IS NOT NULL AND meta.document_bytes IS NOT NULL) THEN NULL
              ELSE convert_to(document::text, 'UTF8')
            END AS utf8_bytes
        ) AS encoded
        WHERE autonomous_cycle_shadow_decisions.cycle_id = ${cycleId}
      )
      SELECT
        CASE WHEN tuple_matches OR document_digest = ${retained?.digest ?? null} THEN NULL ELSE document END AS document,
        CASE WHEN tuple_matches THEN true ELSE COALESCE(document_digest = ${retained?.digest ?? null}, false) END AS matches_retained_document,
        document_digest,
        document_bytes,
        decision_hash,
        tuple_version,
        execution_completion_evidence_matches,
        execution_generation_is_superseded
      FROM decision_read
      `.pipe(Effect.flatMap(decodeStoredDecisionDocumentRows))
      yield* Effect.annotateCurrentSpan({
        'bayn.cycle.decision-read.matched_rows': rows.filter((row) => row.matches_retained_document).length,
        'bayn.cycle.decision-read.body_rows': rows.filter((row) => !row.matches_retained_document).length,
      })
      return yield* Effect.forEach(rows, (row) =>
        Effect.gen(function* () {
          const document =
            retained !== undefined && row.matches_retained_document
              ? retained.document
              : yield* Effect.fromResult(decodeCycleDecisionDocument(row.document))
          if (!row.matches_retained_document) {
            yield* retainDecisionForCycle(cycleId, document, row.document_digest, {
              cycleId,
              decisionHash: row.decision_hash,
              tupleVersion: row.tuple_version,
              ...(row.document_bytes == null ? {} : { bytes: row.document_bytes }),
            })
          } else if (
            retained !== undefined &&
            retainedDecisions.get(cycleId) === retained &&
            (retained.cycleId !== cycleId ||
              retained.decisionHash !== row.decision_hash ||
              retained.tupleVersion !== row.tuple_version)
          ) {
            storeRetainedDecision(cycleId, {
              ...retained,
              cycleId,
              decisionHash: row.decision_hash,
              tupleVersion: row.tuple_version,
            })
          }
          if (storeEvidenceMode === 'none') {
            return Object.freeze({ ...document })
          }
          if (storeEvidenceMode === 'completion-only') {
            if (row.execution_completion_evidence_matches === null) {
              return yield* failCycleStore(
                'read-decision-document',
                'invariant',
                'cycle decision completion evidence was missing',
              )
            }
            return attachCycleDecisionStoreEvidence(document, {
              executionCompletionEvidenceMatches: row.execution_completion_evidence_matches,
            })
          }
          if (row.execution_completion_evidence_matches === null || row.execution_generation_is_superseded === null) {
            return yield* failCycleStore(
              'read-decision-document',
              'invariant',
              'cycle decision store evidence was missing',
            )
          }
          return attachCycleDecisionStoreEvidence(document, {
            executionCompletionEvidenceMatches: row.execution_completion_evidence_matches,
            executionGenerationIsSuperseded: row.execution_generation_is_superseded,
          })
        }),
      )
    }).pipe(
      withObservedStage('bayn.cycle.decision-read', { dependency: 'postgresql', operation: 'read-decision-document' }),
    )

  const selectUnfinishedCycles: CycleQueries['selectUnfinishedCycles'] = (scope) =>
    sql<Record<string, unknown>>`
      WITH cycle_candidates AS (
        SELECT
          cycle.*,
          decision.ordered_intent_ids IS NOT NULL AS is_planned_execution,
          CASE
            WHEN decision.ordered_intent_ids IS NULL THEN false
            ELSE paper_cycle_generation_is_superseded(cycle.cycle_id, cycle.decision_hash)
          END AS generation_is_superseded,
          CASE
            WHEN decision.ordered_intent_ids IS NULL THEN false
            ELSE EXISTS (
              SELECT 1
              FROM jsonb_array_elements_text(decision.ordered_intent_ids) AS planned(intent_id)
              JOIN intents AS intent
                ON intent.intent_id = planned.intent_id
                AND intent.account_id = cycle.account_id
                AND intent.cycle_id = cycle.cycle_id
                AND intent.decision_hash = decision.strategy_decision_hash
              JOIN LATERAL (
                SELECT
                  event.operation,
                  event.event_type
                FROM mutation_events AS event
                WHERE event.intent_id = intent.intent_id
                ORDER BY
                  CASE event.operation WHEN 'CANCEL' THEN 1 ELSE 0 END DESC,
                  event.sequence DESC
                LIMIT 1
              ) AS latest ON true
              WHERE intent.state <> 'TERMINAL'
                OR (
                  intent.state = 'TERMINAL'
                  AND intent.terminal_outcome = 'FILLED'
                )
                OR (
                  intent.state = 'TERMINAL'
                  AND intent.terminal_outcome <> 'FILLED'
                  AND EXISTS (
                    SELECT 1
                    FROM orders AS partial_order
                    WHERE partial_order.account_id = intent.account_id
                      AND partial_order.intent_id = intent.intent_id
                      AND partial_order.filled_quantity_atoms > 0
                  )
                )
                OR (
                  latest.operation = 'SUBMIT'
                  AND latest.event_type NOT IN (
                    'SUBMIT_ACCEPTED',
                    'SUBMIT_REJECTED',
                    'SUBMIT_DENIED',
                    'RECOVERY_FOUND'
                  )
                )
                OR (
                  latest.operation = 'CANCEL'
                  AND latest.event_type <> 'RECOVERY_FOUND'
                )
            )
          END AS has_mutation_work
        FROM autonomous_cycles AS cycle
        LEFT JOIN execution_shadow_decision_metadata AS decision_meta
          ON decision_meta.cycle_id = cycle.cycle_id
          AND decision_meta.decision_hash = cycle.decision_hash
        LEFT JOIN LATERAL (
          SELECT
            CASE
              WHEN decision_meta.cycle_id IS NOT NULL THEN
                CASE
                  WHEN decision_meta.schema_version = 'bayn.paper-cycle-decision.v2'
                    AND decision_meta.mode = 'PAPER'
                    AND decision_meta.target_plan_status = 'PLANNED'
                    THEN decision_meta.ordered_intent_ids
                  ELSE NULL::jsonb
                END
              ELSE fallback.ordered_intent_ids
            END AS ordered_intent_ids,
            CASE
              WHEN decision_meta.cycle_id IS NOT NULL THEN
                CASE
                  WHEN decision_meta.schema_version = 'bayn.paper-cycle-decision.v2'
                    AND decision_meta.mode = 'PAPER'
                    AND decision_meta.target_plan_status = 'PLANNED'
                    THEN decision_meta.strategy_decision_hash
                  ELSE NULL::text
                END
              ELSE fallback.strategy_decision_hash
            END AS strategy_decision_hash
          FROM (SELECT 1) AS _gate
          LEFT JOIN LATERAL (
            SELECT
              CASE
                WHEN jsonb_typeof(stored.document -> 'orderedIntentIds') = 'array'
                  THEN stored.document -> 'orderedIntentIds'
                ELSE '[]'::jsonb
              END AS ordered_intent_ids,
              stored.document #>> '{bindings,strategyDecisionHash}' AS strategy_decision_hash
            FROM autonomous_cycle_shadow_decisions AS stored
            WHERE decision_meta.cycle_id IS NULL
              AND stored.cycle_id = cycle.cycle_id
              AND stored.decision_hash = cycle.decision_hash
              AND stored.document ->> 'schemaVersion' = 'bayn.paper-cycle-decision.v2'
              AND stored.document ->> 'mode' = 'PAPER'
              AND stored.document #>> '{targetPlan,status}' = 'PLANNED'
            OFFSET 0
          ) AS fallback ON decision_meta.cycle_id IS NULL
        ) AS decision ON true
        WHERE cycle.account_id = ${scope.accountId}
          AND cycle.state IN (${CycleState.Pending}, ${CycleState.Active})
      ), eligible_cycles AS (
        SELECT *
        FROM cycle_candidates
        WHERE qualification_run_id = ${scope.qualificationRunId}
          OR (
            state = ${CycleState.Active}
            AND is_planned_execution
            AND (has_mutation_work OR generation_is_superseded)
          )
      )
      SELECT
        cycle.cycle_id, cycle.schema_version, cycle.identity_schema_version, cycle.strategy_name,
        cycle.qualification_run_id, cycle.strategy_protocol_hash, cycle.account_id, cycle.entry_attempt_ordinal,
        cycle.signal_session_date::text AS signal_session_date, cycle.signal_calendar_version,
        cycle.execution_policy_schema_version, cycle.execution_policy_hash,
        cycle.strategy_execution_model_hash, cycle.submission_window_ms, cycle.submission_cutoff_before_open_ms,
        cycle.submission_cutoff_after_open_ms, cycle.warmup_after_open_ms, cycle.submission_cutoff_before_close_ms,
        cycle.window_schema_version, cycle.execution_calendar_schema_version,
        cycle.execution_calendar_source, cycle.execution_calendar_hash,
        cycle.execution_session_date::text AS execution_session_date,
        cycle.signal_close_at, cycle.publication_deadline_at, cycle.submission_open_at,
        cycle.execution_open_at, cycle.execution_close_at, cycle.submission_cutoff_at, cycle.state, cycle.snapshot_id,
        cycle.decision_hash, cycle.terminal_reason, cycle.state_version, cycle.created_at, cycle.updated_at, cycle.terminal_at
      FROM eligible_cycles AS cycle
      ORDER BY
        CASE
          WHEN cycle.has_mutation_work THEN 0
          WHEN cycle.is_planned_execution THEN 1
          ELSE 2
        END ASC,
        cycle.execution_session_date ASC,
        -- Recovery returns after one actionable cycle. Revisit the first protection
        -- release before starting another one, even across retries and restarts.
        CASE WHEN cycle.decision_hash IS NOT NULL THEN (
          SELECT min(command.requested_at)
          FROM intents owner
          JOIN native_protection_cancel_commands command USING (account_id, intent_id)
          WHERE owner.account_id = cycle.account_id AND owner.cycle_id = cycle.cycle_id
            AND NOT command.reanchor
        ) END ASC NULLS LAST,
        cycle.entry_attempt_ordinal ASC,
        cycle.cycle_id ASC
    `.pipe(Effect.flatMap(decodeStoredCycles))

  const selectOldestUnfinishedCycle: CycleQueries['selectOldestUnfinishedCycle'] = (scope) =>
    selectUnfinishedCycles(scope).pipe(Effect.map((rows) => rows.slice(0, 1)))

  const buildDecisionEvidenceMismatchCase = (
    document: CycleDecisionDocument,
    documentJsonbExpr?: Fragment,
    foldedStreamingSnapshotId?: string,
    foldedPricingSnapshotId?: string,
  ): Fragment => {
    const executionMarketData = document.bindings.executionMarketData
    const decisionMarketData = document.bindings.decisionMarketData ?? executionMarketData
    const riskContext = document.mode === legacyExecutionAuthorityToken ? document.bindings.riskContext : undefined
    const riskState = document.mode === legacyExecutionAuthorityToken ? document.deltaRisk[0]?.facts?.state : undefined
    const riskContextEvidence =
      riskContext === undefined
        ? sql`${document.mode !== legacyExecutionAuthorityToken}`
        : sql`
            ${
              riskState === undefined
                ? sql`${document.targetPlan.intentTargets.length === 0 && document.deltaRisk.length === 0}`
                : sql`reconciliation.reconciled_at = ${riskState.reconciliation.reconciledAt}::timestamptz`
            }
            AND EXISTS (
              SELECT 1
              FROM authority_state AS authority
              JOIN authority_generations AS generation
                ON generation.generation_hash = authority.generation_hash
              WHERE authority.singleton
                AND authority.schema_version = ${riskContext.authority.schemaVersion}
                AND authority.generation_hash = ${riskContext.authority.generationHash}
                AND authority.maximum = ${riskContext.authority.maximum}
                AND authority.effective = ${riskContext.authority.effective}
                AND authority.kill_state = ${riskContext.authority.kill}
                AND authority.reason IS NOT DISTINCT FROM ${riskContext.authority.reason ?? null}::text
                AND authority.version = ${riskContext.authority.version}
                AND authority.updated_at = ${riskContext.authority.updatedAt}::timestamptz
                AND generation.risk_policy_hash = ${document.bindings.policyHash}
            )
            AND ${riskContext.authorityObservedAt}::timestamptz <= ${document.createdAt}::timestamptz
            AND coalesce((
              SELECT sum(transaction.notional_micros)::text
              FROM accounting_transactions AS transaction
              WHERE transaction.account_id = ${document.bindings.accountId}
                AND transaction.occurred_at <= reconciliation.reconciled_at
                AND (transaction.occurred_at AT TIME ZONE 'America/New_York')::date =
                  (reconciliation.reconciled_at AT TIME ZONE 'America/New_York')::date
            ), '0') = ${riskContext.dailyTradedNotionalMicros}
            AND (
              SELECT valuation.equity_micros::text
              FROM valuations AS valuation
              WHERE valuation.account_id = ${document.bindings.accountId}
                AND valuation.as_of <= reconciliation.reconciled_at
                AND (valuation.as_of AT TIME ZONE 'America/New_York')::date =
                  (reconciliation.reconciled_at AT TIME ZONE 'America/New_York')::date
              ORDER BY valuation.as_of, valuation.valuation_id COLLATE "C"
              LIMIT 1
            ) = ${riskContext.dayStartEquityMicros}
            AND ${
              replay === undefined
                ? sql`(
              SELECT max(valuation.equity_micros)::text
              FROM valuations AS valuation
              WHERE valuation.account_id = ${document.bindings.accountId}
                AND valuation.as_of <= reconciliation.reconciled_at
            ) = ${riskContext.peakEquityMicros}`
                : verifiedReplayOpeningPeak !== undefined &&
                    verifiedReplayOpeningPeak.accountId === document.bindings.accountId
                  ? sql`EXISTS (
              SELECT 1
              FROM simulated_execution_clocks AS replay_clock
              WHERE replay_clock.account_id = ${document.bindings.accountId}
                AND replay_clock.source_manifest_hash = ${verifiedReplayOpeningPeak.sourceManifestHash}
            )
            AND (
              ${peakEquityQuery(
                sql,
                document.bindings.accountId,
                sql`reconciliation.reconciled_at`,
                verifiedReplayOpeningPeak.peakEquityMicros,
              )}
            ) = ${riskContext.peakEquityMicros}`
                  : sql`false`
            }
            AND (
              CASE
                WHEN to_regclass('pg_temp.intents') IS NULL
                  AND to_regclass('pg_temp.mutation_events') IS NULL
                  AND EXISTS (
                    SELECT 1
                    FROM pg_catalog.pg_trigger AS trg
                    JOIN pg_catalog.pg_class AS cls ON cls.oid = trg.tgrelid
                    WHERE cls.relnamespace = 'public'::regnamespace
                      AND cls.relname = 'mutation_events'
                      AND trg.tgname = 'intent_mutation_summary_row'
                      AND trg.tgenabled IN ('O', 'A')
                  )
                THEN (
                  SELECT count(*)::integer
                  FROM (
                    SELECT intent_id FROM intents
                    WHERE account_id = ${document.bindings.accountId}
                      AND state <> 'TERMINAL'
                    UNION
                    SELECT intent_id FROM intents
                    WHERE account_id = ${document.bindings.accountId}
                      AND updated_at > reconciliation.reconciled_at
                    UNION
                    SELECT intent_id FROM intent_mutation_summary
                    WHERE account_id = ${document.bindings.accountId}
                      AND max_occurred_at > reconciliation.reconciled_at
                    UNION
                    SELECT intent_id FROM intent_mutation_summary
                    WHERE account_id = ${document.bindings.accountId}
                      AND is_unknown_tip
                  ) AS candidate
                  JOIN intents AS intent ON intent.intent_id = candidate.intent_id
                  JOIN LATERAL (
                    SELECT event.operation, event.event_type
                    FROM mutation_events AS event
                    WHERE event.intent_id = intent.intent_id
                      AND event.occurred_at <= reconciliation.reconciled_at
                    ORDER BY
                      CASE event.operation WHEN 'CANCEL' THEN 1 ELSE 0 END DESC,
                      event.sequence DESC
                    LIMIT 1
                  ) AS latest ON true
                  WHERE intent.account_id = ${document.bindings.accountId}
                    AND (
                      latest.event_type IN (
                        'SUBMIT_STARTED', 'SUBMIT_UNKNOWN', 'RECOVERY_NOT_FOUND', 'RECOVERY_UNKNOWN',
                        'CANCEL_STARTED', 'CANCEL_ACCEPTED', 'CANCEL_UNKNOWN'
                      )
                      OR (
                        latest.operation = 'CANCEL'
                        AND latest.event_type = 'RECOVERY_FOUND'
                        AND (
                          intent.state <> 'TERMINAL'
                          OR intent.updated_at > reconciliation.reconciled_at
                        )
                      )
                    )
                )
                ELSE (
                  SELECT count(*)::integer
                  FROM intents AS intent
                  JOIN LATERAL (
                    SELECT event.operation, event.event_type
                    FROM mutation_events AS event
                    WHERE event.intent_id = intent.intent_id
                      AND event.occurred_at <= reconciliation.reconciled_at
                    ORDER BY
                      CASE event.operation WHEN 'CANCEL' THEN 1 ELSE 0 END DESC,
                      event.sequence DESC
                    LIMIT 1
                  ) AS latest ON true
                  WHERE intent.account_id = ${document.bindings.accountId}
                    AND (
                      latest.event_type IN (
                        'SUBMIT_STARTED', 'SUBMIT_UNKNOWN', 'RECOVERY_NOT_FOUND', 'RECOVERY_UNKNOWN',
                        'CANCEL_STARTED', 'CANCEL_ACCEPTED', 'CANCEL_UNKNOWN'
                      )
                      OR (
                        latest.operation = 'CANCEL'
                        AND latest.event_type = 'RECOVERY_FOUND'
                        AND (
                          intent.state <> 'TERMINAL'
                          OR intent.updated_at > reconciliation.reconciled_at
                        )
                      )
                    )
                )
              END
            ) = ${riskContext.unknownMutationCount}
          `
    const snapshotEvidence =
      decisionMarketData === undefined
        ? sql`
            EXISTS (
              SELECT 1
              FROM snapshot_references AS snapshot
              WHERE snapshot.snapshot_id = ${document.bindings.snapshotId}
                AND snapshot.content_hash = ${document.bindings.snapshotContentHash}
                AND snapshot.manifest ->> 'finalizedAt' = ${document.bindings.snapshotFinalizedAt}
            )
          `
        : decisionMarketData.schemaVersion === 'bayn.execution-market-data-binding.v3' ||
            decisionMarketData.schemaVersion === 'bayn.execution-market-data-binding.v4'
          ? decisionMarketData.schemaVersion === 'bayn.execution-market-data-binding.v3' &&
            foldedStreamingSnapshotId !== undefined &&
            decisionMarketData.snapshotId === foldedStreamingSnapshotId
            ? sql`
              ${document.bindings.snapshotId} = ${decisionMarketData.snapshotId}
              AND ${document.bindings.snapshotContentHash} = ${decisionMarketData.contentHash}
              AND ${document.bindings.snapshotFinalizedAt} = ${decisionMarketData.observedAt}
              AND snapshot_ref_check.matched
            `
            : decisionMarketData.schemaVersion === 'bayn.execution-market-data-binding.v3' &&
                foldedPricingSnapshotId !== undefined &&
                decisionMarketData.snapshotId === foldedPricingSnapshotId
              ? sql`
              ${document.bindings.snapshotId} = ${decisionMarketData.snapshotId}
              AND ${document.bindings.snapshotContentHash} = ${decisionMarketData.contentHash}
              AND ${document.bindings.snapshotFinalizedAt} = ${decisionMarketData.observedAt}
              AND pricing_ref_check.matched
            `
              : sql`
              ${document.bindings.snapshotId} = ${decisionMarketData.snapshotId}
              AND ${document.bindings.snapshotContentHash} = ${decisionMarketData.contentHash}
              AND ${document.bindings.snapshotFinalizedAt} = ${decisionMarketData.observedAt}
              AND EXISTS (
                SELECT 1
                FROM ${sql(decisionMarketData.schemaVersion === 'bayn.execution-market-data-binding.v4' ? 'simulated_snapshot_references' : 'streaming_snapshot_references')} AS snapshot
                WHERE snapshot.snapshot_id = ${decisionMarketData.snapshotId}
                  AND snapshot.content_hash = ${decisionMarketData.contentHash}
                  AND snapshot.observed_at = ${decisionMarketData.observedAt}::timestamptz
              )
            `
          : sql`
              ${document.bindings.snapshotId} = ${decisionMarketData.snapshotId}
              AND ${document.bindings.snapshotContentHash} = ${decisionMarketData.contentHash}
              AND ${document.bindings.snapshotFinalizedAt} = ${decisionMarketData.observedAt}
            `
    const pricing = document.bindings.executionMarketData
    const pricingEvidence =
      pricing?.schemaVersion === 'bayn.execution-market-data-binding.v3' &&
      foldedPricingSnapshotId !== undefined &&
      pricing.snapshotId === foldedPricingSnapshotId
        ? sql`pricing_ref_check.matched`
        : pricing?.schemaVersion === 'bayn.execution-market-data-binding.v3' &&
            foldedStreamingSnapshotId !== undefined &&
            pricing.snapshotId === foldedStreamingSnapshotId
          ? sql`snapshot_ref_check.matched`
          : pricing?.schemaVersion === 'bayn.execution-market-data-binding.v3' ||
              pricing?.schemaVersion === 'bayn.execution-market-data-binding.v4'
            ? sql`EXISTS (SELECT 1 FROM ${sql(pricing.schemaVersion === 'bayn.execution-market-data-binding.v4' ? 'simulated_snapshot_references' : 'streaming_snapshot_references')} AS snapshot
          WHERE snapshot.snapshot_id = ${pricing.snapshotId}
            AND snapshot.content_hash = ${pricing.contentHash}
            AND snapshot.observed_at = ${pricing.observedAt}::timestamptz)`
            : sql`true`
    const jev =
      document.mode === legacyExecutionAuthorityToken && isChartEntryTarget(document.strategyDecision)
        ? document.strategyDecision.evidence
        : undefined
    const momentum =
      document.mode === legacyExecutionAuthorityToken &&
      (document.strategyDecision?.schemaVersion === 'bayn.repeated-momentum-target.v1' ||
        isIntradayAlphaTarget(document.strategyDecision))
        ? document.strategyDecision.evidence.observation
        : undefined
    const momentumObsExpr =
      momentum === undefined
        ? undefined
        : documentJsonbExpr === undefined
          ? sql`${sql.json(momentum)}::jsonb`
          : sql`(${documentJsonbExpr} #> '{strategyDecision,evidence,observation}')`
    const momentumEvidence =
      momentum === undefined || momentumObsExpr === undefined
        ? sql`true`
        : sql`EXISTS (
      SELECT 1 FROM intraday_candidate_observations AS observation
      WHERE observation.cycle_id = ${document.bindings.cycleId}
        AND observation.observed_at = ${momentum.observedAt}::timestamptz
        AND CASE
          WHEN observation.inserted_xid IS NOT NULL
            AND observation.xmin <> '2'::xid
            AND observation.xmin = observation.inserted_xid::xid
            AND observation.payload_sha256 IS NOT NULL
          THEN observation.payload_sha256 = pg_catalog.sha256(pg_catalog.convert_to((${momentumObsExpr})::text, 'UTF8'))
            AND observation.account_id = ${document.bindings.accountId}
          ELSE observation.payload = (${momentumObsExpr})
            AND observation.payload #>> '{portfolio,brokerState,account,accountId}' = ${document.bindings.accountId}
        END
    )`
    const jevPlanExpr =
      jev === undefined
        ? undefined
        : documentJsonbExpr === undefined
          ? sql`${sql.json(jev.batchPlan)}::jsonb`
          : sql`(${documentJsonbExpr} #> '{strategyDecision,evidence,batchPlan}')`
    const jevResultExpr =
      jev === undefined
        ? undefined
        : documentJsonbExpr === undefined
          ? sql`${sql.json(jev.batchResult)}::jsonb`
          : sql`(${documentJsonbExpr} #> '{strategyDecision,evidence,batchResult}')`
    const jevObservationExpr =
      jev === undefined
        ? undefined
        : documentJsonbExpr === undefined
          ? sql`${sql.json(jev.observation)}::jsonb`
          : sql`(${documentJsonbExpr} #> '{strategyDecision,evidence,observation}')`
    const jevEvidence =
      jev === undefined || jevPlanExpr === undefined || jevResultExpr === undefined || jevObservationExpr === undefined
        ? momentumEvidence
        : sql`EXISTS (
      SELECT 1 FROM jev_batch_plans AS plan
      JOIN jev_batch_results AS result USING (batch_id)
      JOIN intraday_candidate_observations AS observation ON observation.content_hash = plan.observation_hash
      LEFT JOIN jev_inference_work AS work ON work.batch_id = plan.batch_id
      WHERE plan.batch_id = ${jev.batchPlan.batchId}
        AND CASE
          WHEN plan.inserted_xid IS NOT NULL
            AND plan.xmin <> '2'::xid
            AND plan.xmin = plan.inserted_xid::xid
            AND plan.payload_sha256 IS NOT NULL
          THEN plan.payload_sha256 = pg_catalog.sha256(pg_catalog.convert_to((${jevPlanExpr})::text, 'UTF8'))
          ELSE plan.payload = (${jevPlanExpr})
        END
        AND result.result_hash = ${jev.batchResult.resultHash}
        AND CASE
          WHEN result.inserted_xid IS NOT NULL
            AND result.xmin <> '2'::xid
            AND result.xmin = result.inserted_xid::xid
            AND result.payload_sha256 IS NOT NULL
          THEN result.payload_sha256 = pg_catalog.sha256(pg_catalog.convert_to((${jevResultExpr})::text, 'UTF8'))
          ELSE result.payload = (${jevResultExpr})
        END
        AND CASE
          WHEN observation.inserted_xid IS NOT NULL
            AND observation.xmin <> '2'::xid
            AND observation.xmin = observation.inserted_xid::xid
            AND observation.payload_sha256 IS NOT NULL
          THEN observation.payload_sha256 = pg_catalog.sha256(pg_catalog.convert_to((${jevObservationExpr})::text, 'UTF8'))
          WHEN observation.inserted_xid IS NULL AND work.source_sha256 IS NOT NULL
          THEN work.source_sha256 = pg_catalog.sha256(pg_catalog.convert_to((${jevObservationExpr})::text, 'UTF8'))
          ELSE observation.payload = (${jevObservationExpr})
        END
        AND plan.cycle_id = ${document.bindings.cycleId}
    )`
    return sql`CASE
        WHEN reconciliation.reconciliation_id IS NULL THEN ${DecisionEvidenceMismatch.Reconciliation}::text
        WHEN NOT coalesce(${snapshotEvidence}, false) THEN ${DecisionEvidenceMismatch.DecisionMarketData}::text
        WHEN NOT coalesce(${pricingEvidence}, false) THEN ${DecisionEvidenceMismatch.ExecutionMarketData}::text
        WHEN NOT coalesce(${jevEvidence}, false) THEN ${DecisionEvidenceMismatch.Jev}::text
        WHEN NOT coalesce(${riskContextEvidence}, false) THEN ${DecisionEvidenceMismatch.RiskContext}::text
        ELSE NULL
      END`
  }

  const decisionEvidenceMismatch: CycleQueries['decisionEvidenceMismatch'] = (document) =>
    sql<Record<string, unknown>>`
      SELECT ${buildDecisionEvidenceMismatchCase(document)} AS mismatch
      FROM (VALUES (1)) AS scope(singleton)
      LEFT JOIN reconciliations AS reconciliation
        ON reconciliation.reconciliation_id = ${document.bindings.reconciliationId}
        AND reconciliation.account_id = ${document.bindings.accountId}
        AND reconciliation.expected_hash = ${document.bindings.planningBrokerStateHash}
        AND reconciliation.observed_hash = ${document.bindings.planningBrokerStateHash}
        AND reconciliation.content_hash = ${document.bindings.reconciliationHash}
        AND reconciliation.status = 'EXACT'
        AND reconciliation.reconciled_at <= ${document.createdAt}
    `.pipe(
      Effect.flatMap(decodeDecisionEvidenceMismatch),
      Effect.map(([match]) => match.mismatch),
    )

  const persistDecisionWithEvidence: PersistDecisionWithEvidenceFn = (cycleId, document, options) => {
    const serialized = serializeJsonWithCachedFrozenSubtrees(document)
    const documentJson = serialized.json
    const documentBytes = serialized.bytes
    const foldedRef = options?.foldedStreamingSnapshotReference
    const foldedPricingRef = options?.foldedPricingSnapshotReference
    const pricingManifestJson =
      foldedPricingRef === undefined ? undefined : serializeJsonWithCachedFrozenSubtrees(foldedPricingRef.manifest).json
    const query =
      foldedRef === undefined && foldedPricingRef === undefined
        ? sql<Record<string, unknown>>`
            WITH decision_input AS MATERIALIZED (
              SELECT ${documentJson}::jsonb AS document
            ), evidence_check AS MATERIALIZED (
              SELECT ${buildDecisionEvidenceMismatchCase(document, sql`decision_input.document`)} AS mismatch
              FROM decision_input
              LEFT JOIN reconciliations AS reconciliation
                ON reconciliation.reconciliation_id = ${document.bindings.reconciliationId}
                AND reconciliation.account_id = ${document.bindings.accountId}
                AND reconciliation.expected_hash = ${document.bindings.planningBrokerStateHash}
                AND reconciliation.observed_hash = ${document.bindings.planningBrokerStateHash}
                AND reconciliation.content_hash = ${document.bindings.reconciliationHash}
                AND reconciliation.status = 'EXACT'
                AND reconciliation.reconciled_at <= ${document.createdAt}
            ), inserted AS (
              INSERT INTO autonomous_cycle_shadow_decisions (
                cycle_id,
                schema_version,
                document,
                created_at
              ) SELECT
                ${cycleId},
                ${document.schemaVersion},
                decision_input.document,
                ${document.createdAt}
              FROM decision_input
              JOIN evidence_check ON evidence_check.mismatch IS NULL
              RETURNING
                decision_hash,
                tableoid::text || ':' ||
                pg_relation_filenode(tableoid)::text || ':' ||
                ctid::text || ':' ||
                xmin::text || ':' ||
                cmin::text AS tuple_version
            )
            SELECT
              evidence_check.mismatch,
              inserted.decision_hash,
              inserted.tuple_version
            FROM evidence_check
            LEFT JOIN inserted ON true
          `
        : foldedRef !== undefined && foldedPricingRef === undefined
          ? sql<Record<string, unknown>>`
            WITH decision_input AS MATERIALIZED (
              SELECT ${documentJson}::jsonb AS document
            ), snapshot_ref_inserted AS (
              INSERT INTO streaming_snapshot_references (
                snapshot_id, schema_version, content_hash, observed_at, manifest
              )
              SELECT
                ${foldedRef.manifest.snapshotId},
                ${foldedRef.schemaVersion},
                ${foldedRef.manifest.contentHash},
                ${foldedRef.manifest.observedAt}::timestamptz,
                decision_input.document #> '{strategyDecision,evidence,observation,manifest}'
              FROM decision_input
              ON CONFLICT (snapshot_id) DO NOTHING
              RETURNING snapshot_id
            ), snapshot_ref_check AS MATERIALIZED (
              SELECT
                CASE
                  WHEN EXISTS (SELECT 1 FROM snapshot_ref_inserted WHERE snapshot_id = ${foldedRef.manifest.snapshotId}) THEN true
                  ELSE EXISTS (
                    SELECT 1
                    FROM streaming_snapshot_references AS reference
                    CROSS JOIN decision_input
                    WHERE reference.snapshot_id = ${foldedRef.manifest.snapshotId}
                      AND reference.schema_version = ${foldedRef.schemaVersion}
                      AND reference.content_hash = ${foldedRef.manifest.contentHash}
                      AND reference.observed_at = ${foldedRef.manifest.observedAt}::timestamptz
                      AND reference.manifest = (decision_input.document #> '{strategyDecision,evidence,observation,manifest}')
                  )
                END AS matched
            ), evidence_check AS MATERIALIZED (
              SELECT ${buildDecisionEvidenceMismatchCase(document, sql`decision_input.document`, foldedRef.manifest.snapshotId)} AS mismatch
              FROM decision_input
              CROSS JOIN snapshot_ref_check
              LEFT JOIN reconciliations AS reconciliation
                ON reconciliation.reconciliation_id = ${document.bindings.reconciliationId}
                AND reconciliation.account_id = ${document.bindings.accountId}
                AND reconciliation.expected_hash = ${document.bindings.planningBrokerStateHash}
                AND reconciliation.observed_hash = ${document.bindings.planningBrokerStateHash}
                AND reconciliation.content_hash = ${document.bindings.reconciliationHash}
                AND reconciliation.status = 'EXACT'
                AND reconciliation.reconciled_at <= ${document.createdAt}
            ), inserted AS (
              INSERT INTO autonomous_cycle_shadow_decisions (
                cycle_id,
                schema_version,
                document,
                created_at
              ) SELECT
                ${cycleId},
                ${document.schemaVersion},
                decision_input.document,
                ${document.createdAt}
              FROM decision_input
              JOIN evidence_check ON evidence_check.mismatch IS NULL
              JOIN snapshot_ref_check ON snapshot_ref_check.matched
              RETURNING
                decision_hash,
                tableoid::text || ':' ||
                pg_relation_filenode(tableoid)::text || ':' ||
                ctid::text || ':' ||
                xmin::text || ':' ||
                cmin::text AS tuple_version
            )
            SELECT
              evidence_check.mismatch,
              inserted.decision_hash,
              inserted.tuple_version,
              snapshot_ref_check.matched AS snapshot_ref_matched
            FROM evidence_check
            CROSS JOIN snapshot_ref_check
            LEFT JOIN inserted ON true
          `
          : sql<Record<string, unknown>>`
            WITH decision_input AS MATERIALIZED (
              SELECT ${documentJson}::jsonb AS document
            )${
              foldedRef === undefined
                ? sql``
                : sql`, snapshot_ref_inserted AS (
              INSERT INTO streaming_snapshot_references (
                snapshot_id, schema_version, content_hash, observed_at, manifest
              )
              SELECT
                ${foldedRef.manifest.snapshotId},
                ${foldedRef.schemaVersion},
                ${foldedRef.manifest.contentHash},
                ${foldedRef.manifest.observedAt}::timestamptz,
                decision_input.document #> '{strategyDecision,evidence,observation,manifest}'
              FROM decision_input
              ON CONFLICT (snapshot_id) DO NOTHING
              RETURNING snapshot_id
            ), snapshot_ref_check AS MATERIALIZED (
              SELECT
                CASE
                  WHEN EXISTS (SELECT 1 FROM snapshot_ref_inserted WHERE snapshot_id = ${foldedRef.manifest.snapshotId}) THEN true
                  ELSE EXISTS (
                    SELECT 1
                    FROM streaming_snapshot_references AS reference
                    CROSS JOIN decision_input
                    WHERE reference.snapshot_id = ${foldedRef.manifest.snapshotId}
                      AND reference.schema_version = ${foldedRef.schemaVersion}
                      AND reference.content_hash = ${foldedRef.manifest.contentHash}
                      AND reference.observed_at = ${foldedRef.manifest.observedAt}::timestamptz
                      AND reference.manifest = (decision_input.document #> '{strategyDecision,evidence,observation,manifest}')
                  )
                END AS matched
            )`
            }${
              foldedPricingRef === undefined || pricingManifestJson === undefined
                ? sql``
                : sql`, pricing_ref_candidate AS MATERIALIZED (
              SELECT ${pricingManifestJson}::jsonb AS manifest
            ), pricing_ref_inserted AS (
              INSERT INTO streaming_snapshot_references (
                snapshot_id, schema_version, content_hash, observed_at, manifest
              )
              SELECT
                ${foldedPricingRef.manifest.snapshotId},
                ${foldedPricingRef.schemaVersion},
                ${foldedPricingRef.manifest.contentHash},
                ${foldedPricingRef.manifest.observedAt}::timestamptz,
                pricing_ref_candidate.manifest
              FROM pricing_ref_candidate
              ON CONFLICT (snapshot_id) DO NOTHING
              RETURNING snapshot_id
            ), pricing_ref_check AS MATERIALIZED (
              SELECT
                CASE
                  WHEN EXISTS (SELECT 1 FROM pricing_ref_inserted WHERE snapshot_id = ${foldedPricingRef.manifest.snapshotId}) THEN true
                  ELSE EXISTS (
                    SELECT 1
                    FROM streaming_snapshot_references AS reference
                    CROSS JOIN pricing_ref_candidate
                    WHERE reference.snapshot_id = ${foldedPricingRef.manifest.snapshotId}
                      AND reference.schema_version = ${foldedPricingRef.schemaVersion}
                      AND reference.content_hash = ${foldedPricingRef.manifest.contentHash}
                      AND reference.observed_at = ${foldedPricingRef.manifest.observedAt}::timestamptz
                      AND reference.manifest = pricing_ref_candidate.manifest
                  )
                END AS matched
            )`
            }, evidence_check AS MATERIALIZED (
              SELECT ${buildDecisionEvidenceMismatchCase(document, sql`decision_input.document`, foldedRef?.manifest.snapshotId, foldedPricingRef?.manifest.snapshotId)} AS mismatch
              FROM decision_input
              ${foldedRef === undefined ? sql`` : sql`CROSS JOIN snapshot_ref_check`}
              ${foldedPricingRef === undefined ? sql`` : sql`CROSS JOIN pricing_ref_check`}
              LEFT JOIN reconciliations AS reconciliation
                ON reconciliation.reconciliation_id = ${document.bindings.reconciliationId}
                AND reconciliation.account_id = ${document.bindings.accountId}
                AND reconciliation.expected_hash = ${document.bindings.planningBrokerStateHash}
                AND reconciliation.observed_hash = ${document.bindings.planningBrokerStateHash}
                AND reconciliation.content_hash = ${document.bindings.reconciliationHash}
                AND reconciliation.status = 'EXACT'
                AND reconciliation.reconciled_at <= ${document.createdAt}
            ), inserted AS (
              INSERT INTO autonomous_cycle_shadow_decisions (
                cycle_id,
                schema_version,
                document,
                created_at
              ) SELECT
                ${cycleId},
                ${document.schemaVersion},
                decision_input.document,
                ${document.createdAt}
              FROM decision_input
              JOIN evidence_check ON evidence_check.mismatch IS NULL
              ${foldedRef === undefined ? sql`` : sql`JOIN snapshot_ref_check ON snapshot_ref_check.matched`}
              ${foldedPricingRef === undefined ? sql`` : sql`JOIN pricing_ref_check ON pricing_ref_check.matched`}
              RETURNING
                decision_hash,
                tableoid::text || ':' ||
                pg_relation_filenode(tableoid)::text || ':' ||
                ctid::text || ':' ||
                xmin::text || ':' ||
                cmin::text AS tuple_version
            )
            SELECT
              evidence_check.mismatch,
              inserted.decision_hash,
              inserted.tuple_version${
                foldedRef === undefined ? sql`` : sql`, snapshot_ref_check.matched AS snapshot_ref_matched`
              }${foldedPricingRef === undefined ? sql`` : sql`, pricing_ref_check.matched AS pricing_ref_matched`}
            FROM evidence_check
            ${foldedRef === undefined ? sql`` : sql`CROSS JOIN snapshot_ref_check`}
            ${foldedPricingRef === undefined ? sql`` : sql`CROSS JOIN pricing_ref_check`}
            LEFT JOIN inserted ON true
          `
    return query.pipe(
      Effect.flatMap(decodeCombinedDecisionInsertRows),
      Effect.map(([row]) => ({
        mismatch: row.mismatch,
        decisionHash: row.decision_hash,
        tupleVersion: row.tuple_version,
        documentBytes: row.decision_hash === null ? null : documentBytes,
        ...(foldedRef !== undefined && row.snapshot_ref_matched === false
          ? { foldedSnapshotReferenceDiverged: true }
          : {}),
        ...(foldedPricingRef !== undefined && row.pricing_ref_matched === false
          ? { foldedPricingSnapshotReferenceDiverged: true }
          : {}),
      })),
    )
  }

  combinedDecisionPersisterSlot.attach(decisionEvidenceMismatch, persistDecisionWithEvidence)

  const executionCompletionEvidenceMatches: CycleQueries['executionCompletionEvidenceMatches'] = (
    document,
    observedAt,
  ) =>
    sql<Record<string, unknown>>`
      SELECT paper_cycle_completion_evidence_matches(
        ${document.bindings.cycleId},
        ${document.contentHash},
        ${observedAt}::timestamptz
      ) AS matches
    `.pipe(
      Effect.flatMap(decodeDecisionEvidenceMatch),
      Effect.map(([match]) => match.matches),
    )

  const executionGenerationIsSuperseded: CycleQueries['executionGenerationIsSuperseded'] = (document) =>
    sql<Record<string, unknown>>`
      SELECT paper_cycle_generation_is_superseded(
        ${document.bindings.cycleId},
        ${document.contentHash}
      ) AS matches
    `.pipe(
      Effect.flatMap(decodeDecisionEvidenceMatch),
      Effect.map(([match]) => match.matches),
    )

  return {
    retainDecisionInput,
    selectCycle,
    selectCycleByAuthoritySlot,
    selectDecisionDocuments,
    selectOldestUnfinishedCycle,
    selectUnfinishedCycles,
    decisionEvidenceMismatch,
    executionCompletionEvidenceMatches,
    executionGenerationIsSuperseded,
  }
}
