import { PgClient } from '@effect/sql-pg'
import { Effect, Match } from 'effect'

import { legacyExecutionAuthorityToken } from '../../execution/legacy-wire'
import { TargetPlanStatus } from '../../target-planner/index'
import { CycleState, type CycleCompletionState, type CycleTerminalReason } from '../model'
import {
  decideAcquire,
  decideActivation,
  decideCompletion,
  makeInitialCycle,
  validateCompletionDocument,
  validateCompletionMetadata,
  type ActivationDecision,
  type CompletionDecision,
  type CompletionDecisionMetadata,
} from './decisions'
import {
  exactlyOneCycle,
  failCycleStore,
  liftCycleDecision,
  runCycleStore,
  type CycleMutationReceipt,
  type CycleStoreInternalError,
  type CycleStoreShape,
} from './model'
import type { CycleMutationPrimitives } from './mutations'
import type { CompletionDecisionVerificationRow, CycleQueries } from './queries'
import {
  decodeBlockInput,
  decodeCycleDraft,
  decodeCycleIdInput,
  decodeFinishInput,
  decodeObservedAt,
  decodeStoredCycles,
} from './rows'

export interface CycleLifecyclePrograms {
  readonly acquire: CycleStoreShape['acquire']
  readonly activate: CycleStoreShape['activate']
  readonly finish: CycleStoreShape['finish']
  readonly block: CycleStoreShape['block']
}

export const makeCycleLifecyclePrograms = (
  sql: PgClient.PgClient,
  queries: CycleQueries,
  mutations: CycleMutationPrimitives,
): CycleLifecyclePrograms => {
  const acquire: CycleStoreShape['acquire'] = (draft, observedAt) =>
    runCycleStore(
      'acquire',
      decodeCycleDraft(draft).pipe(
        Effect.bindTo('draft'),
        Effect.bind('observedAt', () => decodeObservedAt(observedAt)),
        Effect.map(({ draft: decodedDraft, observedAt: decodedTime }) => ({
          draft: decodedDraft,
          observedAt: decodedTime,
          candidate: makeInitialCycle(decodedDraft, decodedTime),
        })),
        Effect.flatMap(({ draft: decodedDraft, candidate }) =>
          sql.withTransaction(
            mutations.insertCycle(candidate).pipe(
              Effect.bindTo('inserted'),
              Effect.bind('storedCycleId', () => mutations.lockAuthoritySlot(candidate)),
              Effect.bind('stored', ({ storedCycleId }) => mutations.readLocked('acquire', storedCycleId)),
              Effect.flatMap(({ inserted, stored }) =>
                liftCycleDecision('acquire', decideAcquire(stored, decodedDraft, inserted.length === 1)),
              ),
              Effect.flatMap((receipt) => {
                if (
                  !receipt.created ||
                  candidate.createdAt < receipt.cycle.window.submissionOpenAt ||
                  candidate.createdAt >= receipt.cycle.window.submissionCutoffAt
                )
                  return Effect.succeed(receipt)
                // Immediate admission and its guarded activation share one durable commit.
                return activate(receipt.cycle.identity.cycleId, candidate.createdAt).pipe(
                  Effect.map(({ cycle }) => ({ ...receipt, cycle })),
                )
              }),
            ),
          ),
        ),
      ),
    )

  const persistActivation = (
    observedAt: string,
    decision: Extract<ActivationDecision, { readonly _tag: 'Persist' }>,
  ): Effect.Effect<CycleMutationReceipt, CycleStoreInternalError> =>
    sql<Record<string, unknown>>`
      UPDATE autonomous_cycles
      SET
        state = ${decision.state},
        state_version = ${decision.cycle.stateVersion + 1},
        updated_at = ${observedAt}
      WHERE cycle_id = ${decision.cycle.identity.cycleId}
        AND state = ${decision.cycle.state}
        AND state_version = ${decision.cycle.stateVersion}
        AND (
          schema_version IN ('bayn.autonomous-cycle.v3', 'bayn.autonomous-cycle.v4')
          OR snapshot_id IS NOT NULL
        )
      RETURNING cycle_id
    `.pipe(
      Effect.flatMap((rows) => mutations.requireApplied('activate', rows)),
      Effect.flatMap(() => mutations.readLocked('activate', decision.cycle.identity.cycleId)),
      Effect.map((cycle) => ({ cycle, changed: true })),
    )

  const interpretActivationDecision = (
    observedAt: string,
    decision: ActivationDecision,
  ): Effect.Effect<CycleMutationReceipt, CycleStoreInternalError> =>
    Match.value(decision).pipe(
      Match.tagsExhaustive({
        Replay: ({ cycle }) => Effect.succeed({ cycle, changed: false }),
        Persist: (persist) => persistActivation(observedAt, persist),
        Block: ({ cycle, reason }) => mutations.blockCycle('activate', cycle, reason, observedAt),
      }),
    )

  const activate: CycleStoreShape['activate'] = (cycleId, observedAt) =>
    runCycleStore(
      'activate',
      decodeCycleIdInput({ cycleId, observedAt }).pipe(
        Effect.flatMap((input) =>
          sql.withTransaction(
            mutations.readLocked('activate', input.cycleId).pipe(
              Effect.flatMap((cycle) => liftCycleDecision('activate', decideActivation(cycle, input.observedAt))),
              Effect.flatMap((decision) => interpretActivationDecision(input.observedAt, decision)),
            ),
          ),
        ),
      ),
    )

  const toCompletionDecisionMetadata = (
    row: CompletionDecisionVerificationRow,
  ): CompletionDecisionMetadata | undefined => {
    if (!row.has_metadata || row.decision_hash === null || row.meta_has_risk_block === null) return undefined
    const mode =
      row.meta_mode === legacyExecutionAuthorityToken && row.meta_schema_version === 'bayn.paper-cycle-decision.v2'
        ? legacyExecutionAuthorityToken
        : row.meta_mode === 'OBSERVE' && row.meta_schema_version === 'bayn.observe-shadow-decision.v2'
          ? 'OBSERVE'
          : undefined
    if (mode === undefined) return undefined
    const targetPlanStatus =
      row.meta_target_plan_status === null
        ? null
        : row.meta_target_plan_status === TargetPlanStatus.Planned ||
            row.meta_target_plan_status === TargetPlanStatus.NoTrade ||
            row.meta_target_plan_status === TargetPlanStatus.Blocked
          ? row.meta_target_plan_status
          : undefined
    if (targetPlanStatus === undefined) return undefined
    return {
      decisionHash: row.decision_hash,
      mode,
      targetPlanStatus,
      hasRiskBlock: row.meta_has_risk_block,
      executionCompletionEvidenceMatches: row.execution_completion_evidence_matches,
    }
  }

  const persistCompletion = (
    observedAt: string,
    decision: Extract<CompletionDecision, { readonly _tag: 'VerifyDecision' }>,
  ): Effect.Effect<CycleMutationReceipt, CycleStoreInternalError> =>
    sql<Record<string, unknown>>`
      UPDATE autonomous_cycles
      SET
        state = ${decision.state},
        state_version = ${decision.cycle.stateVersion + 1},
        updated_at = ${observedAt},
        terminal_at = ${observedAt}
      WHERE cycle_id = ${decision.cycle.identity.cycleId}
        AND state = ${decision.cycle.state}
        AND state_version = ${decision.cycle.stateVersion}
        AND decision_hash = ${decision.decisionHash}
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
    `.pipe(
      Effect.flatMap((rows) =>
        rows.length === 1
          ? decodeStoredCycles(rows).pipe(Effect.flatMap((decoded) => exactlyOneCycle('finish', decoded)))
          : failCycleStore('finish', 'conflict', 'cycle changed concurrently before the conditional update'),
      ),
      Effect.map((cycle) => ({ cycle, changed: true })),
    )

  const verifyCompletionDecisionFromDocument = (
    observedAt: string,
    verification: Extract<CompletionDecision, { readonly _tag: 'VerifyDecision' }>,
  ) =>
    queries.selectDecisionDocuments(verification.cycle.identity.cycleId, { includeStoreEvidence: false }).pipe(
      Effect.flatMap((documents) => {
        const document = documents[0]
        if (document === undefined || document.mode !== legacyExecutionAuthorityToken) {
          return liftCycleDecision('finish', validateCompletionDocument(verification, documents))
        }
        if (verification.state !== CycleState.Completed) {
          return liftCycleDecision('finish', validateCompletionDocument(verification, documents))
        }
        return queries
          .executionCompletionEvidenceMatches(document, observedAt)
          .pipe(
            Effect.flatMap((matches) =>
              liftCycleDecision('finish', validateCompletionDocument(verification, documents, matches)),
            ),
          )
      }),
    )

  const interpretCompletionDecision = (
    observedAt: string,
    decision: CompletionDecision,
  ): Effect.Effect<CycleMutationReceipt, CycleStoreInternalError> =>
    Match.value(decision).pipe(
      Match.tagsExhaustive({
        Replay: ({ cycle }) => Effect.succeed({ cycle, changed: false }),
        VerifyDecision: (verification) =>
          queries
            .selectCompletionDecisionVerification(
              verification.cycle.identity.cycleId,
              verification.decisionHash,
              verification.state,
              observedAt,
            )
            .pipe(
              Effect.flatMap((rows) => {
                if (rows.length !== 1) {
                  return liftCycleDecision('finish', validateCompletionMetadata(verification, []))
                }
                const metadata = toCompletionDecisionMetadata(rows[0]!)
                if (metadata !== undefined) {
                  return liftCycleDecision('finish', validateCompletionMetadata(verification, [metadata]))
                }
                return verifyCompletionDecisionFromDocument(observedAt, verification)
              }),
              Effect.andThen(persistCompletion(observedAt, verification)),
            ),
      }),
    )

  const finish = (
    cycleId: string,
    state: CycleCompletionState,
    observedAt: string,
  ): ReturnType<CycleStoreShape['finish']> =>
    runCycleStore(
      'finish',
      decodeFinishInput({ cycleId, state, observedAt }).pipe(
        Effect.flatMap((input) =>
          sql.withTransaction(
            mutations.readLocked('finish', input.cycleId).pipe(
              Effect.flatMap((cycle) =>
                liftCycleDecision('finish', decideCompletion(cycle, input.state, input.observedAt)),
              ),
              Effect.flatMap((decision) => interpretCompletionDecision(input.observedAt, decision)),
            ),
          ),
        ),
      ),
    )

  const block = (
    cycleId: string,
    reason: CycleTerminalReason,
    observedAt: string,
  ): ReturnType<CycleStoreShape['block']> =>
    runCycleStore(
      'block',
      decodeBlockInput({ cycleId, reason, observedAt }).pipe(
        Effect.flatMap((input) =>
          sql.withTransaction(
            mutations
              .readLocked('block', input.cycleId)
              .pipe(Effect.flatMap((cycle) => mutations.blockCycle('block', cycle, input.reason, input.observedAt))),
          ),
        ),
      ),
    )

  return { acquire, activate, finish, block }
}
