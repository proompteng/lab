import type { SimulatedSnapshotReference } from '../../market-data/streaming/simulation-service'
import type { StreamingVerifiedSnapshotReference } from '../../market-data/streaming/reference'
import { PgClient } from '@effect/sql-pg'
import { Effect, Match } from 'effect'
import { legacyExecutionAuthorityToken } from '../../execution/legacy-wire'
import { canonicalJsonEqualV1, serializeJsonWithCachedFrozenSubtrees } from '../../hash'
import { isChartEntryTarget } from '../../strategy/runtime-decision'

import {
  isSnapshotExecutionMarketDataBinding,
  type CycleDecisionDocument,
  type ExecutionMarketDataBinding,
} from '../../shadow-decision-contract'
import { CycleState } from '../model'
import { decideDecisionBinding, type DecisionBindingDecision } from './decisions'
import {
  exactlyOneCycle,
  failCycleStore,
  liftCycleDecision,
  runCycleStore,
  type DecisionEvidenceMismatch,
  type CycleMutationReceipt,
  type CycleDecisionBindingEvidence,
  type CycleStoreInternalError,
  type CycleStoreShape,
} from './model'
import type { CycleMutationPrimitives } from './mutations'
import { getCombinedDecisionPersister, type CycleQueries } from './queries'
import { decodeDecisionInput, decodeDecisionInputDigestRows, decodeStoredCycles } from './rows'

export interface CycleBindingPrograms {
  readonly bindDecision: CycleStoreShape['bindDecision']
}

export const makeCycleBindingPrograms = (
  sql: PgClient.PgClient,
  queries: CycleQueries,
  mutations: CycleMutationPrimitives,
): CycleBindingPrograms => {
  const recheckIntradaySnapshotReference = (
    reference: StreamingVerifiedSnapshotReference | SimulatedSnapshotReference,
    manifestJson: string,
  ): Effect.Effect<void, CycleStoreInternalError> => {
    const manifest = reference.manifest
    const table =
      reference.schemaVersion === 'bayn.simulated-snapshot-reference.v2'
        ? 'simulated_snapshot_references'
        : 'streaming_snapshot_references'
    return sql<{ matches: boolean }>`
      SELECT EXISTS (
        SELECT 1
        FROM ${sql(table)} AS reference
        WHERE reference.snapshot_id = ${manifest.snapshotId}
          AND reference.schema_version = ${reference.schemaVersion}
          AND reference.content_hash = ${manifest.contentHash}
          AND reference.observed_at = ${manifest.observedAt}::timestamptz
          AND reference.manifest = ${manifestJson}::jsonb
      ) AS matches
    `.pipe(
      Effect.flatMap(([recheck]) =>
        recheck?.matches === true
          ? Effect.void
          : failCycleStore(
              'bind-decision',
              'conflict',
              'stored intraday snapshot reference diverged from the verified market manifest',
            ),
      ),
    )
  }

  const persistIntradaySnapshotReference = (
    reference: StreamingVerifiedSnapshotReference | SimulatedSnapshotReference,
  ): Effect.Effect<void, CycleStoreInternalError> =>
    Effect.gen(function* () {
      const manifest = reference.manifest
      const manifestJson = JSON.stringify(manifest)
      const table =
        reference.schemaVersion === 'bayn.simulated-snapshot-reference.v2'
          ? 'simulated_snapshot_references'
          : 'streaming_snapshot_references'
      const [match] = yield* sql<{ matched: boolean }>`
        WITH candidate AS MATERIALIZED (
          SELECT ${manifestJson}::jsonb AS manifest
        ), inserted AS (
          INSERT INTO ${sql(table)} (
            snapshot_id, schema_version, content_hash, observed_at, manifest
          )
          SELECT
            ${manifest.snapshotId}, ${reference.schemaVersion}, ${manifest.contentHash},
            ${manifest.observedAt}::timestamptz, candidate.manifest
          FROM candidate
          ON CONFLICT (snapshot_id) DO NOTHING
          RETURNING snapshot_id
        )
        SELECT
          CASE
            WHEN EXISTS (SELECT 1 FROM inserted WHERE snapshot_id = ${manifest.snapshotId}) THEN true
            ELSE EXISTS (
              SELECT 1
              FROM ${sql(table)} AS reference
              CROSS JOIN candidate
              WHERE reference.snapshot_id = ${manifest.snapshotId}
                AND reference.schema_version = ${reference.schemaVersion}
                AND reference.content_hash = ${manifest.contentHash}
                AND reference.observed_at = ${manifest.observedAt}::timestamptz
                AND reference.manifest = candidate.manifest
            )
          END AS matched
      `
      if (match?.matched === true) return
      // Under READ COMMITTED, ON CONFLICT DO NOTHING can wait for a concurrent insert to commit
      // and return no row while the sibling SELECT still sees the pre-commit statement snapshot.
      // Re-check with a fresh statement snapshot before rejecting as divergent.
      yield* recheckIntradaySnapshotReference(reference, manifestJson)
    })

  const persistDecisionEvidence = (
    evidence: CycleDecisionBindingEvidence | undefined,
  ): Effect.Effect<void, CycleStoreInternalError> =>
    Effect.forEach(
      [...(evidence?.streamingSnapshotReferences ?? []), ...(evidence?.simulatedSnapshotReferences ?? [])],
      persistIntradaySnapshotReference,
      {
        concurrency: 1,
        discard: true,
      },
    )

  const rejectDecisionEvidence = (
    document: CycleDecisionDocument,
    mismatch: DecisionEvidenceMismatch,
  ): Effect.Effect<never, CycleStoreInternalError> =>
    Effect.logWarning('Bayn decision evidence rejected').pipe(
      Effect.annotateLogs({
        schemaVersion: 'bayn.decision-evidence-rejection.v1',
        mismatch,
        cycleId: document.bindings.cycleId,
        snapshotId: document.bindings.snapshotId,
        reconciliationId: document.bindings.reconciliationId,
        plannedIntentCount: document.targetPlan.intentTargets.length,
        riskEvaluationCount: document.deltaRisk.length,
        riskContextBound:
          document.mode === legacyExecutionAuthorityToken && document.bindings.riskContext !== undefined,
        firstRiskStatePresent:
          document.mode === legacyExecutionAuthorityToken && document.deltaRisk[0]?.facts?.state !== undefined,
      }),
      Effect.andThen(
        failCycleStore(
          'bind-decision',
          'invariant',
          `decision does not match its durable market-data and exact reconciliation evidence [${mismatch}]`,
        ),
      ),
    )

  const requireDecisionEvidence = (document: CycleDecisionDocument): Effect.Effect<void, CycleStoreInternalError> =>
    queries
      .decisionEvidenceMismatch(document)
      .pipe(
        Effect.flatMap((mismatch) => (mismatch === null ? Effect.void : rejectDecisionEvidence(document, mismatch))),
      )

  const completeDecisionBinding = (
    observedAt: string,
    decision: Extract<DecisionBindingDecision, { readonly _tag: 'Persist' }>,
    inserted: {
      readonly decisionHash: string
      readonly tupleVersion: string
      readonly digest: string | null
      readonly bytes: number
    },
  ): Effect.Effect<CycleMutationReceipt, CycleStoreInternalError> =>
    Effect.gen(function* () {
      const updatedRows = yield* sql<Record<string, unknown>>`
        UPDATE autonomous_cycles
        SET
          snapshot_id = ${decision.document.bindings.snapshotId},
          decision_hash = ${decision.document.contentHash},
          state_version = ${decision.cycle.stateVersion + 1},
          updated_at = ${observedAt}
        WHERE cycle_id = ${decision.cycle.identity.cycleId}
          AND state = ${CycleState.Active}
          AND state_version = ${decision.cycle.stateVersion}
          AND decision_hash IS NULL
          AND (
            snapshot_id = ${decision.document.bindings.snapshotId}
            OR (
              schema_version IN ('bayn.autonomous-cycle.v3', 'bayn.autonomous-cycle.v4')
              AND snapshot_id IS NULL
            )
          )
        RETURNING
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
      `
      if (updatedRows.length !== 1) {
        return yield* failCycleStore(
          'bind-decision',
          'conflict',
          'cycle changed concurrently before the conditional update',
        )
      }
      const cycle = yield* decodeStoredCycles(updatedRows).pipe(
        Effect.flatMap((rows) => exactlyOneCycle('bind-decision', rows)),
      )
      // This is the encoded input digest (or null when fast-path insert skipped PG sha256)
      // and inserted tuple version, not a claim that the transaction committed or a trigger
      // preserved the row. Every read must still match the live tuple/digest and refresh its
      // database guards; an aborted insert's xmin is never visible to subsequent reads.
      yield* queries.retainDecisionInput(decision.document, inserted.digest, {
        cycleId: decision.cycle.identity.cycleId,
        decisionHash: inserted.decisionHash,
        tupleVersion: inserted.tupleVersion,
        bytes: inserted.bytes,
      })
      return { cycle, changed: true }
    })

  const persistDecisionBinding = (
    observedAt: string,
    decision: Extract<DecisionBindingDecision, { readonly _tag: 'Persist' }>,
  ): Effect.Effect<CycleMutationReceipt, CycleStoreInternalError> =>
    Effect.gen(function* () {
      const [input] = yield* sql`
        WITH decision_input AS MATERIALIZED (
          SELECT ${sql.json(decision.document)}::jsonb AS document
        ), decision_encoded AS MATERIALIZED (
          SELECT document, convert_to(document::text, 'UTF8') AS utf8_bytes
          FROM decision_input
        )
        INSERT INTO autonomous_cycle_shadow_decisions (
          cycle_id,
          schema_version,
          document,
          created_at
        ) SELECT
          ${decision.cycle.identity.cycleId},
          ${decision.document.schemaVersion},
          decision_encoded.document,
          ${decision.document.createdAt}
        FROM decision_encoded
        RETURNING
          decision_hash,
          tableoid::text || ':' ||
          pg_relation_filenode(tableoid)::text || ':' ||
          ctid::text || ':' ||
          xmin::text || ':' ||
          cmin::text AS tuple_version,
          (SELECT encode(sha256(utf8_bytes), 'hex') FROM decision_encoded) AS document_digest,
          (SELECT octet_length(utf8_bytes)::integer FROM decision_encoded) AS document_bytes
      `.pipe(Effect.flatMap(decodeDecisionInputDigestRows))
      return yield* completeDecisionBinding(observedAt, decision, {
        decisionHash: input.decision_hash,
        tupleVersion: input.tuple_version,
        digest: input.document_digest,
        bytes: input.document_bytes,
      })
    })

  const persistDecisionBindingWithEvidence = (
    observedAt: string,
    decision: Extract<DecisionBindingDecision, { readonly _tag: 'Persist' }>,
    combinedPersister: NonNullable<ReturnType<typeof getCombinedDecisionPersister>>,
    foldedStreamingSnapshotReference?: StreamingVerifiedSnapshotReference,
    foldedPricingSnapshotReference?: StreamingVerifiedSnapshotReference,
  ): Effect.Effect<CycleMutationReceipt, CycleStoreInternalError> =>
    Effect.gen(function* () {
      const options =
        foldedStreamingSnapshotReference === undefined && foldedPricingSnapshotReference === undefined
          ? undefined
          : {
              ...(foldedStreamingSnapshotReference === undefined ? {} : { foldedStreamingSnapshotReference }),
              ...(foldedPricingSnapshotReference === undefined ? {} : { foldedPricingSnapshotReference }),
            }
      let inserted = yield* combinedPersister(decision.cycle.identity.cycleId, decision.document, options)
      const refDiverged =
        inserted.foldedSnapshotReferenceDiverged === true && foldedStreamingSnapshotReference !== undefined
      const pricingDiverged =
        inserted.foldedPricingSnapshotReferenceDiverged === true && foldedPricingSnapshotReference !== undefined
      if (refDiverged || pricingDiverged) {
        // Re-check with a fresh statement snapshot to distinguish READ COMMITTED conflict wait from true divergence.
        if (refDiverged && foldedStreamingSnapshotReference !== undefined) {
          yield* recheckIntradaySnapshotReference(
            foldedStreamingSnapshotReference,
            serializeJsonWithCachedFrozenSubtrees(foldedStreamingSnapshotReference.manifest).json,
          )
        }
        if (pricingDiverged && foldedPricingSnapshotReference !== undefined) {
          yield* recheckIntradaySnapshotReference(
            foldedPricingSnapshotReference,
            serializeJsonWithCachedFrozenSubtrees(foldedPricingSnapshotReference.manifest).json,
          )
        }
        inserted = yield* combinedPersister(decision.cycle.identity.cycleId, decision.document)
      }
      if (inserted.mismatch !== null) {
        return yield* rejectDecisionEvidence(decision.document, inserted.mismatch)
      }
      if (inserted.decisionHash === null || inserted.tupleVersion === null || inserted.documentBytes === null) {
        return yield* failCycleStore(
          'bind-decision',
          'invariant',
          'combined decision evidence insert did not return the inserted tuple identity',
        )
      }
      return yield* completeDecisionBinding(observedAt, decision, {
        decisionHash: inserted.decisionHash,
        tupleVersion: inserted.tupleVersion,
        digest: null,
        bytes: inserted.documentBytes,
      })
    })

  const sourceManifestFromBinding = (binding: ExecutionMarketDataBinding): Record<string, unknown> | undefined => {
    if (!isSnapshotExecutionMarketDataBinding(binding)) return undefined
    const { schemaVersion: _bindingVersion, snapshotSchemaVersion, ...material } = binding
    return { ...material, schemaVersion: snapshotSchemaVersion }
  }

  const findFoldableStreamingSnapshotReference = (
    document: CycleDecisionDocument,
    evidence: CycleDecisionBindingEvidence | undefined,
  ): StreamingVerifiedSnapshotReference | undefined => {
    const refs = evidence?.streamingSnapshotReferences
    if (refs === undefined || refs.length === 0) return undefined
    if (document.mode !== legacyExecutionAuthorityToken || !isChartEntryTarget(document.strategyDecision)) {
      return undefined
    }
    const observationManifest = document.strategyDecision.evidence.observation.manifest
    return refs.find((ref) => canonicalJsonEqualV1(ref.manifest, observationManifest))
  }

  const findFoldablePricingSnapshotReference = (
    document: CycleDecisionDocument,
    evidence: CycleDecisionBindingEvidence | undefined,
    alreadyFolded: StreamingVerifiedSnapshotReference | undefined,
  ): StreamingVerifiedSnapshotReference | undefined => {
    const refs = evidence?.streamingSnapshotReferences
    if (refs === undefined || refs.length === 0) return undefined
    const pricing = document.bindings.executionMarketData
    if (pricing === undefined || pricing.schemaVersion !== 'bayn.execution-market-data-binding.v3') return undefined
    if (alreadyFolded !== undefined && alreadyFolded.manifest.snapshotId === pricing.snapshotId) return undefined
    const sourceManifest = sourceManifestFromBinding(pricing)
    if (sourceManifest === undefined) return undefined
    return refs.find(
      (ref) =>
        ref !== alreadyFolded &&
        ref.manifest.snapshotId === pricing.snapshotId &&
        ref.manifest.contentHash === pricing.contentHash &&
        ref.manifest.observedAt === pricing.observedAt &&
        canonicalJsonEqualV1(ref.manifest, sourceManifest),
    )
  }

  const interpretDecisionBinding = (
    observedAt: string,
    decision: DecisionBindingDecision,
    document: CycleDecisionDocument,
    evidence: CycleDecisionBindingEvidence | undefined,
  ): Effect.Effect<CycleMutationReceipt, CycleStoreInternalError> =>
    Match.value(decision).pipe(
      Match.tagsExhaustive({
        Replay: ({ cycle }) =>
          persistDecisionEvidence(evidence).pipe(
            Effect.andThen(requireDecisionEvidence(document)),
            Effect.as({ cycle, changed: false }),
          ),
        Persist: (persist) => {
          const combinedPersister = getCombinedDecisionPersister(queries.decisionEvidenceMismatch)
          if (combinedPersister === undefined) {
            return persistDecisionEvidence(evidence).pipe(
              Effect.andThen(requireDecisionEvidence(document)),
              Effect.andThen(persistDecisionBinding(observedAt, persist)),
            )
          }
          const folded = findFoldableStreamingSnapshotReference(document, evidence)
          const foldedPricing = findFoldablePricingSnapshotReference(document, evidence, folded)
          const remainingStreamingRefs =
            (folded === undefined && foldedPricing === undefined) || evidence?.streamingSnapshotReferences === undefined
              ? undefined
              : evidence.streamingSnapshotReferences.filter((ref) => ref !== folded && ref !== foldedPricing)
          const remainingEvidence: CycleDecisionBindingEvidence | undefined =
            (folded === undefined && foldedPricing === undefined) || evidence === undefined
              ? evidence
              : {
                  ...(evidence.simulatedSnapshotReferences === undefined
                    ? {}
                    : { simulatedSnapshotReferences: evidence.simulatedSnapshotReferences }),
                  ...(remainingStreamingRefs === undefined
                    ? {}
                    : { streamingSnapshotReferences: remainingStreamingRefs }),
                }
          return persistDecisionEvidence(remainingEvidence).pipe(
            Effect.andThen(
              persistDecisionBindingWithEvidence(observedAt, persist, combinedPersister, folded, foldedPricing),
            ),
          )
        },
        Block: ({ cycle, reason }) => mutations.blockCycle('bind-decision', cycle, reason, observedAt),
      }),
    )

  const bindDecision: CycleStoreShape['bindDecision'] = (
    cycleId: string,
    document: CycleDecisionDocument,
    observedAt: string,
    evidence?: CycleDecisionBindingEvidence,
  ) =>
    runCycleStore(
      'bind-decision',
      decodeDecisionInput({ cycleId, document, observedAt }).pipe(
        Effect.flatMap((input) =>
          sql.withTransaction(
            mutations.readLocked('bind-decision', input.cycleId).pipe(
              Effect.bindTo('cycle'),
              Effect.bind('documents', ({ cycle }) =>
                cycle.bindings.decisionHash === undefined
                  ? Effect.succeed([])
                  : queries.selectDecisionDocuments(input.cycleId, { includeStoreEvidence: false }),
              ),
              Effect.flatMap(({ cycle, documents }) =>
                liftCycleDecision(
                  'bind-decision',
                  decideDecisionBinding(cycle, input.document, input.observedAt, documents),
                ),
              ),
              Effect.flatMap((decision) =>
                interpretDecisionBinding(input.observedAt, decision, input.document, evidence),
              ),
            ),
          ),
        ),
      ),
    )

  return { bindDecision }
}
