import { PgClient } from '@effect/sql-pg'
import { withObservedStage } from '../../telemetry'
import { Effect, Layer, Schema } from 'effect'
import { isSqlError } from 'effect/sql/SqlError'

import { Sha256Schema, UtcInstantSchema, strictParseOptions } from '../../schemas'
import { reconciliationIncompleteRestrictionReason } from '../authority'
import {
  strategyProtocolCutoverRestrictionReason,
  executionActivationExpiredRestrictionReason,
  executionMandateCompletedRestrictionReason,
  executionMandateFailureRestrictionPrefix,
  legacyExecutionActivationExpiredRestrictionReason,
  legacyExecutionMandateFailureRestrictionPattern,
  legacyExecutionMandateFailureRestrictionPrefix,
  legacyV1CompletedRestrictionReason,
  reconciliationDiscrepancyRestrictionPattern,
} from '../mandate'
import {
  BlockedCycleIntentStore,
  BlockedCycleIntentStoreError,
  type BlockedCycleIntentStoreShape,
  type BlockedCycleIntentTerminalizationInput,
  type CurrentTerminalGenerationSettlementInput,
  type CurrentTerminalGenerationSettlementReceipt,
} from './blocked-cycle'

const InputSchema = Schema.Struct({
  authorityGenerationHash: Sha256Schema,
  cycleId: Sha256Schema,
  observedAt: UtcInstantSchema,
})

const ReceiptRows = Schema.Tuple([
  Schema.Struct({
    blocked_intent_count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    expired_intent_count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    terminal_intent_count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    nonterminal_intent_count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
])

const CurrentSettlementInputSchema = Schema.Struct({
  accountId: Schema.NonEmptyString,
  observedAt: UtcInstantSchema,
})

const CurrentSettlementRows = Schema.Tuple([
  Schema.Struct({
    authority_generation_hash: Schema.NullOr(Sha256Schema),
    preserve_cycle_plan_hash: Schema.NullOr(Sha256Schema),
    blocked_cycle_count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    blocked_intent_count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    expired_intent_count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    intent_count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    terminal_intent_count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    nonterminal_intent_count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
])

const storeError = (
  failure: BlockedCycleIntentStoreError['failure'],
  message: string,
  cause?: unknown,
): BlockedCycleIntentStoreError => new BlockedCycleIntentStoreError({ failure, message, cause })

const classifyCause = (cause: unknown): BlockedCycleIntentStoreError => {
  if (cause instanceof BlockedCycleIntentStoreError) return cause
  if (Schema.isSchemaError(cause)) return storeError('decode', 'blocked-cycle intent evidence failed decoding', cause)
  if (isSqlError(cause)) {
    const failure =
      cause.reason._tag === 'ConstraintError' || cause.reason._tag === 'UniqueViolation' ? 'conflict' : 'query'
    return storeError(failure, 'blocked-cycle intent terminalization failed', cause)
  }
  return storeError('query', 'blocked-cycle intent terminalization failed', cause)
}

const terminalizeUntouchedApproved = (sql: PgClient.PgClient, candidate: BlockedCycleIntentTerminalizationInput) =>
  Schema.decodeUnknownEffect(
    InputSchema,
    strictParseOptions,
  )(candidate).pipe(
    Effect.flatMap((input) =>
      Effect.gen(function* () {
        const rows = yield* sql<Record<string, unknown>>`
            WITH bound_cycle AS MATERIALIZED (
              SELECT cycle.cycle_id, cycle.submission_cutoff_at
              FROM autonomous_cycles AS cycle
              JOIN autonomous_cycle_shadow_decisions AS decision
                ON decision.cycle_id = cycle.cycle_id
               AND decision.decision_hash = cycle.decision_hash
              LEFT JOIN execution_shadow_decision_metadata AS meta
                ON to_regclass('pg_temp.autonomous_cycle_shadow_decisions') IS NULL
               AND meta.cycle_id = decision.cycle_id
               AND meta.decision_hash = decision.decision_hash
              WHERE cycle.cycle_id = ${input.cycleId}
                AND cycle.state = 'BLOCKED'
                AND cycle.terminal_at <= ${input.observedAt}
                AND COALESCE(meta.schema_version, decision.document ->> 'schemaVersion') = 'bayn.paper-cycle-decision.v2'
                AND COALESCE(meta.mode, decision.document ->> 'mode') = 'PAPER'
                AND COALESCE(meta.authority_generation_hash, decision.document #>> '{bindings,authorityGenerationHash}') = ${input.authorityGenerationHash}
              FOR UPDATE OF cycle
            ), terminalized AS (
              UPDATE intents AS intent
              SET
                state = 'TERMINAL',
                terminal_outcome = CASE
                  WHEN decision.expires_at <= ${input.observedAt}::timestamptz
                    OR cycle.submission_cutoff_at <= ${input.observedAt}::timestamptz
                  THEN 'EXPIRED'
                  ELSE 'BLOCKED'
                END,
                state_version = intent.state_version + 1,
                updated_at = GREATEST(
                  ${input.observedAt}::timestamptz,
                  intent.updated_at + interval '1 millisecond'
                )
              FROM bound_cycle AS cycle
              JOIN risk_decisions AS decision ON true
              WHERE intent.cycle_id = cycle.cycle_id
                AND intent.authority_generation_hash = ${input.authorityGenerationHash}
                AND intent.state = 'APPROVED'
                AND decision.decision_id = intent.risk_decision_id
                AND decision.intent_id = intent.intent_id
                AND NOT EXISTS (
                  SELECT 1 FROM mutation_events AS event WHERE event.intent_id = intent.intent_id
                )
                AND NOT EXISTS (
                  SELECT 1 FROM orders AS broker_order WHERE broker_order.intent_id = intent.intent_id
                )
                AND NOT EXISTS (
                  SELECT 1 FROM fills AS fill WHERE fill.intent_id = intent.intent_id
                )
              RETURNING intent.intent_id, intent.terminal_outcome
            ), counts AS (
              SELECT
                count(*) FILTER (WHERE terminal_outcome = 'BLOCKED')::integer AS blocked_intent_count,
                count(*) FILTER (WHERE terminal_outcome = 'EXPIRED')::integer AS expired_intent_count
              FROM terminalized
            )
            SELECT
              counts.blocked_intent_count,
              counts.expired_intent_count,
              count(*) FILTER (
                WHERE intent.state = 'TERMINAL' OR terminalized.intent_id IS NOT NULL
              )::integer AS terminal_intent_count,
              count(*) FILTER (
                WHERE intent.state <> 'TERMINAL' AND terminalized.intent_id IS NULL
              )::integer AS nonterminal_intent_count
            FROM counts
            JOIN bound_cycle AS cycle ON true
            LEFT JOIN intents AS intent
              ON intent.cycle_id = cycle.cycle_id
             AND intent.authority_generation_hash = ${input.authorityGenerationHash}
            LEFT JOIN terminalized ON terminalized.intent_id = intent.intent_id
            GROUP BY counts.blocked_intent_count, counts.expired_intent_count
          `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(ReceiptRows, strictParseOptions)))
        const [receipt] = rows
        if (receipt.nonterminal_intent_count !== 0) {
          return yield* storeError(
            'invariant',
            'blocked cycle retains an intent that cannot be terminalized without broker recovery',
            { nonterminalIntentCount: receipt.nonterminal_intent_count },
          )
        }
        return {
          blockedIntentCount: receipt.blocked_intent_count,
          expiredIntentCount: receipt.expired_intent_count,
          terminalIntentCount: receipt.terminal_intent_count,
        }
      }),
    ),
    Effect.mapError(classifyCause),
  )

const settleCurrentTerminalGeneration = (sql: PgClient.PgClient, candidate: CurrentTerminalGenerationSettlementInput) =>
  Schema.decodeUnknownEffect(
    CurrentSettlementInputSchema,
    strictParseOptions,
  )(candidate).pipe(
    Effect.flatMap((input) =>
      sql<Record<string, unknown>>`
        WITH current_generation AS MATERIALIZED (
          SELECT
            state.generation_hash,
            generation.account_id,
            generation.activation_schema_version,
            generation.qualification_run_id,
            generation.research_plan_hash,
            generation.strategy_protocol_hash,
            state.reason AS restriction_reason,
            state.updated_at AS restricted_at,
            (
              state.reason LIKE ${`${executionMandateFailureRestrictionPrefix}%`}
              OR state.reason LIKE ${`${legacyExecutionMandateFailureRestrictionPrefix}%`}
              OR state.reason = ${reconciliationIncompleteRestrictionReason}
            ) AS requires_blocked_cycle,
            state.reason ~ ${legacyExecutionMandateFailureRestrictionPattern} AS legacy_failure_restriction
          FROM authority_state AS state
          JOIN authority_generations AS generation
            ON generation.generation_hash = state.generation_hash
          WHERE state.singleton
            AND state.maximum = 'PAPER'
            AND state.effective = 'OBSERVE'
            AND state.kill_state = 'ACTIVE'
            AND (
              state.reason LIKE ${`${executionMandateFailureRestrictionPrefix}%`}
              OR state.reason LIKE ${`${legacyExecutionMandateFailureRestrictionPrefix}%`}
              OR state.reason ~ ${legacyExecutionMandateFailureRestrictionPattern}
              OR state.reason ~ ${reconciliationDiscrepancyRestrictionPattern}
              OR state.reason = ${reconciliationIncompleteRestrictionReason}
              OR state.reason = ${strategyProtocolCutoverRestrictionReason}
              OR (
                state.reason IN (
                  ${executionMandateCompletedRestrictionReason},
                  ${executionActivationExpiredRestrictionReason},
                  ${legacyV1CompletedRestrictionReason},
                  ${legacyExecutionActivationExpiredRestrictionReason}
                )
                AND (
                  EXISTS (
                    SELECT 1
                    FROM autonomous_forward_performance_receipts AS receipt
                    WHERE receipt.authority_generation_hash = state.generation_hash
                  )
                  OR research_paper_expired_zero_execution(state.generation_hash)
                )
              )
            )
            AND generation.maximum = 'PAPER'
            AND generation.activation_schema_version IN (
              'bayn.paper-authority-generation.v2',
              'bayn.paper-authority-generation.v3'
            )
            AND generation.account_id = ${input.accountId}
          FOR UPDATE OF state
        ), blocked_cycle_ids AS MATERIALIZED (
          SELECT cycle.cycle_id
          FROM current_generation AS generation
          JOIN execution_shadow_decision_metadata AS meta
            ON to_regclass('pg_temp.autonomous_cycle_shadow_decisions') IS NULL
           AND meta.authority_generation_hash = generation.generation_hash
          JOIN autonomous_cycles AS cycle
            ON cycle.cycle_id = meta.cycle_id
           AND cycle.decision_hash = meta.decision_hash
           AND cycle.account_id = generation.account_id
          WHERE cycle.state = 'BLOCKED'
            AND cycle.terminal_at <= ${input.observedAt}::timestamptz
            AND (
              NOT generation.requires_blocked_cycle
              OR cycle.terminal_at >= generation.restricted_at
            )
            AND meta.schema_version = 'bayn.paper-cycle-decision.v2'
            AND meta.mode = 'PAPER'
          UNION
          SELECT cycle.cycle_id
          FROM current_generation AS generation
          JOIN autonomous_cycle_shadow_decisions AS decision
            ON decision.document #>> '{bindings,authorityGenerationHash}' = generation.generation_hash
          JOIN autonomous_cycles AS cycle
            ON cycle.cycle_id = decision.cycle_id
           AND cycle.decision_hash = decision.decision_hash
           AND cycle.account_id = generation.account_id
          WHERE NOT (
              to_regclass('pg_temp.autonomous_cycle_shadow_decisions') IS NULL
              AND EXISTS (
                SELECT 1
                FROM execution_shadow_decision_metadata AS meta
                WHERE meta.cycle_id = decision.cycle_id
                  AND meta.decision_hash = decision.decision_hash
              )
            )
            AND cycle.state = 'BLOCKED'
            AND cycle.terminal_at <= ${input.observedAt}::timestamptz
            AND (
              NOT generation.requires_blocked_cycle
              OR cycle.terminal_at >= generation.restricted_at
            )
            AND decision.document ->> 'schemaVersion' = 'bayn.paper-cycle-decision.v2'
            AND decision.document ->> 'mode' = 'PAPER'
          UNION
          SELECT cycle.cycle_id
          FROM current_generation AS generation
          JOIN autonomous_cycles AS cycle
            ON cycle.account_id = generation.account_id
          WHERE cycle.state = 'BLOCKED'
            AND cycle.decision_hash IS NULL
            AND cycle.terminal_at <= ${input.observedAt}::timestamptz
            AND (
              NOT generation.requires_blocked_cycle
              OR cycle.terminal_at >= generation.restricted_at
            )
            AND cycle.qualification_run_id = CASE generation.activation_schema_version
              WHEN 'bayn.paper-authority-generation.v2' THEN generation.qualification_run_id
              WHEN 'bayn.paper-authority-generation.v3' THEN generation.research_plan_hash
              ELSE NULL
            END
        ), blocked_cycles AS MATERIALIZED (
          SELECT cycle.cycle_id, cycle.submission_cutoff_at
          FROM blocked_cycle_ids AS candidate
          JOIN autonomous_cycles AS cycle
            ON cycle.cycle_id = candidate.cycle_id
          WHERE cycle.state = 'BLOCKED'
            AND cycle.terminal_at <= ${input.observedAt}::timestamptz
          FOR UPDATE OF cycle
        ), preserved_cycles AS MATERIALIZED (
          SELECT cycle.cycle_id
          FROM current_generation AS generation
          JOIN autonomous_cycles AS cycle
            ON cycle.account_id = generation.account_id
           AND cycle.qualification_run_id = generation.research_plan_hash
           AND cycle.strategy_protocol_hash = generation.strategy_protocol_hash
          WHERE (
              generation.requires_blocked_cycle
              OR generation.legacy_failure_restriction
              OR generation.restriction_reason ~ ${reconciliationDiscrepancyRestrictionPattern}
            )
            AND generation.activation_schema_version = 'bayn.paper-authority-generation.v3'
            AND cycle.schema_version IN ('bayn.autonomous-cycle.v3', 'bayn.autonomous-cycle.v4')
            AND cycle.identity_schema_version IN (
              'bayn.autonomous-cycle-identity.v3',
              'bayn.autonomous-cycle-identity.v4'
            )
            AND cycle.state IN ('PENDING', 'ACTIVE')
            AND cycle.snapshot_id IS NULL
            AND cycle.decision_hash IS NULL
            AND cycle.updated_at <= ${input.observedAt}::timestamptz
            AND ${input.observedAt}::timestamptz < cycle.submission_cutoff_at
            AND NOT EXISTS (
              SELECT 1
              FROM autonomous_cycle_shadow_decisions AS decision
              WHERE decision.cycle_id = cycle.cycle_id
            )
            AND NOT EXISTS (
              SELECT 1
              FROM intents AS intent
              WHERE intent.cycle_id = cycle.cycle_id
            )
          FOR UPDATE OF cycle
        ), zero_target_cycles AS MATERIALIZED (
          SELECT cycle.cycle_id, meta.decision_hash
          FROM current_generation AS generation
          JOIN execution_shadow_decision_metadata AS meta
            ON to_regclass('pg_temp.autonomous_cycle_shadow_decisions') IS NULL
           AND meta.authority_generation_hash = generation.generation_hash
           AND meta.metadata_version >= 3
          JOIN autonomous_cycles AS cycle
            ON cycle.cycle_id = meta.cycle_id
           AND cycle.decision_hash = meta.decision_hash
           AND cycle.account_id = generation.account_id
           AND cycle.qualification_run_id = generation.research_plan_hash
           AND cycle.strategy_protocol_hash = generation.strategy_protocol_hash
          WHERE generation.activation_schema_version = 'bayn.paper-authority-generation.v3'
            AND cycle.schema_version = 'bayn.autonomous-cycle.v4'
            AND cycle.state = 'NO_TRADE'
            AND cycle.terminal_at <= ${input.observedAt}::timestamptz
            AND meta.schema_version = 'bayn.paper-cycle-decision.v2'
            AND meta.mode = 'PAPER'
            AND meta.account_id = cycle.account_id
            AND meta.strategy_name = cycle.strategy_name
            AND meta.dispatchable
            AND NOT meta.has_risk_block
            AND meta.target_plan_status = 'NO_TRADE'
            AND meta.ordered_intent_ids = '[]'::jsonb
            AND COALESCE(meta.target_plan_intent_targets_empty, false)
            AND meta.bindings_cycle_id = cycle.cycle_id
            AND meta.bindings_qualification_run_id = cycle.qualification_run_id
            AND meta.bindings_strategy_protocol_hash = cycle.strategy_protocol_hash
            AND meta.bindings_snapshot_id = cycle.snapshot_id
            AND meta.submission_cutoff_at = cycle.submission_cutoff_at
            AND meta.created_at >= cycle.created_at
            AND meta.created_at >= cycle.submission_open_at
            AND meta.created_at <= cycle.updated_at
            AND NOT EXISTS (SELECT 1 FROM intents intent WHERE intent.cycle_id = cycle.cycle_id)
          UNION ALL
          SELECT cycle.cycle_id, decision.decision_hash
          FROM current_generation AS generation
          JOIN autonomous_cycle_shadow_decisions AS decision
            ON decision.document #>> '{bindings,authorityGenerationHash}' = generation.generation_hash
          JOIN autonomous_cycles AS cycle
            ON cycle.cycle_id = decision.cycle_id
           AND cycle.decision_hash = decision.decision_hash
           AND cycle.account_id = generation.account_id
           AND cycle.qualification_run_id = generation.research_plan_hash
           AND cycle.strategy_protocol_hash = generation.strategy_protocol_hash
          WHERE generation.activation_schema_version = 'bayn.paper-authority-generation.v3'
            AND NOT (
              to_regclass('pg_temp.autonomous_cycle_shadow_decisions') IS NULL
              AND EXISTS (
                SELECT 1
                FROM execution_shadow_decision_metadata AS meta
                WHERE meta.cycle_id = decision.cycle_id
                  AND meta.decision_hash = decision.decision_hash
                  AND meta.metadata_version >= 3
              )
            )
            AND cycle.schema_version = 'bayn.autonomous-cycle.v4'
            AND cycle.state = 'NO_TRADE'
            AND cycle.terminal_at <= ${input.observedAt}::timestamptz
            AND decision.document ->> 'schemaVersion' = 'bayn.paper-cycle-decision.v2'
            AND decision.document ->> 'mode' = 'PAPER'
            AND decision.document #>> '{bindings,accountId}' = cycle.account_id
            AND decision.document #>> '{bindings,strategyName}' = cycle.strategy_name
            AND decision.document -> 'dispatchable' = 'true'::jsonb
            AND decision.document -> 'riskBlock' IS NULL
            AND decision.document #>> '{targetPlan,status}' = 'NO_TRADE'
            AND decision.document -> 'orderedIntentIds' = '[]'::jsonb
            AND decision.document #> '{targetPlan,intentTargets}' = '[]'::jsonb
            AND decision.document #>> '{bindings,cycleId}' = cycle.cycle_id
            AND decision.document #>> '{bindings,qualificationRunId}' = cycle.qualification_run_id
            AND decision.document #>> '{bindings,strategyProtocolHash}' = cycle.strategy_protocol_hash
            AND decision.document #>> '{bindings,snapshotId}' = cycle.snapshot_id
            AND (decision.document ->> 'submissionCutoffAt')::timestamptz = cycle.submission_cutoff_at
            AND decision.created_at >= cycle.created_at
            AND decision.created_at >= cycle.submission_open_at
            AND decision.created_at <= cycle.updated_at
            AND NOT EXISTS (SELECT 1 FROM intents intent WHERE intent.cycle_id = cycle.cycle_id)
        ), settled_cycle_ids AS MATERIALIZED (
          SELECT cycle.cycle_id
          FROM current_generation AS generation
          JOIN execution_shadow_decision_metadata AS meta
            ON to_regclass('pg_temp.autonomous_cycle_shadow_decisions') IS NULL
           AND meta.authority_generation_hash = generation.generation_hash
          JOIN autonomous_cycles AS cycle
            ON cycle.cycle_id = meta.cycle_id
           AND cycle.decision_hash = meta.decision_hash
           AND cycle.account_id = generation.account_id
          WHERE generation.requires_blocked_cycle
            AND cycle.state IN ('COMPLETED', 'NO_TRADE')
            AND cycle.terminal_at <= ${input.observedAt}::timestamptz
            AND (
              (cycle.state = 'COMPLETED' AND paper_cycle_completion_evidence_matches(
                cycle.cycle_id, cycle.decision_hash, ${input.observedAt}::timestamptz
              ))
              OR (
                EXISTS (
                  SELECT 1 FROM zero_target_cycles AS zero_target
                  WHERE zero_target.cycle_id = cycle.cycle_id
                    AND zero_target.decision_hash = cycle.decision_hash
                )
              )
            )
          UNION
          SELECT cycle.cycle_id
          FROM current_generation AS generation
          JOIN autonomous_cycle_shadow_decisions AS decision
            ON decision.document #>> '{bindings,authorityGenerationHash}' = generation.generation_hash
          JOIN autonomous_cycles AS cycle
            ON cycle.cycle_id = decision.cycle_id
           AND cycle.decision_hash = decision.decision_hash
           AND cycle.account_id = generation.account_id
          WHERE generation.requires_blocked_cycle
            AND NOT (
              to_regclass('pg_temp.autonomous_cycle_shadow_decisions') IS NULL
              AND EXISTS (
                SELECT 1
                FROM execution_shadow_decision_metadata AS meta
                WHERE meta.cycle_id = decision.cycle_id
                  AND meta.decision_hash = decision.decision_hash
              )
            )
            AND cycle.state IN ('COMPLETED', 'NO_TRADE')
            AND cycle.terminal_at <= ${input.observedAt}::timestamptz
            AND (
              (cycle.state = 'COMPLETED' AND paper_cycle_completion_evidence_matches(
                cycle.cycle_id, cycle.decision_hash, ${input.observedAt}::timestamptz
              ))
              OR (
                EXISTS (
                  SELECT 1 FROM zero_target_cycles AS zero_target
                  WHERE zero_target.cycle_id = cycle.cycle_id
                    AND zero_target.decision_hash = cycle.decision_hash
                )
              )
            )
        ), settled_cycles AS MATERIALIZED (
          SELECT cycle.cycle_id, cycle.decision_hash, cycle.terminal_at
          FROM settled_cycle_ids AS candidate
          JOIN autonomous_cycles AS cycle
            ON cycle.cycle_id = candidate.cycle_id
          WHERE cycle.state IN ('COMPLETED', 'NO_TRADE')
            AND cycle.terminal_at <= ${input.observedAt}::timestamptz
          FOR UPDATE OF cycle
        ), recoverable_generation AS MATERIALIZED (
          -- Both unbound decision lookups must match migration 0104's generation index.
          -- Joining metadata before filtering would also scan pre-projection history.
          SELECT generation.*
          FROM current_generation AS generation
          WHERE (
              NOT generation.requires_blocked_cycle
              OR EXISTS (SELECT 1 FROM blocked_cycles)
              OR EXISTS (SELECT 1 FROM preserved_cycles)
              OR EXISTS (
                SELECT 1 FROM settled_cycles AS cycle
                WHERE cycle.terminal_at >= generation.restricted_at
              )
              OR (
                generation.activation_schema_version = 'bayn.paper-authority-generation.v3'
                AND EXISTS (
                  SELECT 1 FROM intents AS intent
                  JOIN mutation_events AS event ON event.intent_id = intent.intent_id
                  WHERE intent.authority_generation_hash = generation.generation_hash
                )
                AND NOT EXISTS (
                  SELECT 1 FROM autonomous_cycles AS cycle
                  WHERE cycle.account_id = generation.account_id
                    AND cycle.state IN ('PENDING', 'ACTIVE')
                )
                AND observe_recovery_account_settled(
                  generation.generation_hash, generation.account_id, ${input.observedAt}::timestamptz
                )
                AND NOT EXISTS (
                  SELECT 1 FROM autonomous_cycle_shadow_decisions AS decision
                  WHERE decision.document #>> '{bindings,authorityGenerationHash}' = generation.generation_hash
                    AND NOT EXISTS (
                      SELECT 1 FROM settled_cycles AS cycle
                      WHERE cycle.cycle_id = decision.cycle_id AND cycle.decision_hash = decision.decision_hash
                    )
                  OFFSET 0
                )
              )
              OR (
                generation.activation_schema_version = 'bayn.paper-authority-generation.v3'
                AND NOT EXISTS (
                  SELECT 1
                  FROM autonomous_cycle_shadow_decisions AS decision
                  WHERE decision.document #>> '{bindings,authorityGenerationHash}' = generation.generation_hash
                    AND NOT EXISTS (
                      SELECT 1 FROM zero_target_cycles AS zero_target
                      WHERE zero_target.cycle_id = decision.cycle_id
                        AND zero_target.decision_hash = decision.decision_hash
                    )
                  -- Retain correlation so the planner cannot hash and decode every historical JSON document.
                  OFFSET 0
                )
                AND NOT EXISTS (
                  SELECT 1
                  FROM intents AS intent
                  WHERE intent.authority_generation_hash = generation.generation_hash
                )
                AND NOT EXISTS (
                  SELECT 1
                  FROM autonomous_cycles AS cycle
                  WHERE cycle.account_id = generation.account_id
                    AND cycle.qualification_run_id = generation.research_plan_hash
                    AND cycle.state IN ('PENDING', 'ACTIVE')
                )
              )
            )
            AND NOT EXISTS (
              SELECT 1
              FROM autonomous_cycles AS cycle
              WHERE cycle.account_id = generation.account_id
                AND cycle.state IN ('PENDING', 'ACTIVE')
                AND cycle.decision_hash IS NOT NULL
            )
        ), terminalized AS (
          UPDATE intents AS intent
          SET
            state = 'TERMINAL',
            terminal_outcome = CASE
              WHEN decision.expires_at <= ${input.observedAt}::timestamptz
                OR cycle.submission_cutoff_at <= ${input.observedAt}::timestamptz
              THEN 'EXPIRED'
              ELSE 'BLOCKED'
            END,
            state_version = intent.state_version + 1,
            updated_at = GREATEST(
              ${input.observedAt}::timestamptz,
              intent.updated_at + interval '1 millisecond'
            )
          FROM recoverable_generation AS generation
          JOIN blocked_cycles AS cycle ON true
          JOIN risk_decisions AS decision ON true
          WHERE intent.authority_generation_hash = generation.generation_hash
            AND intent.cycle_id = cycle.cycle_id
            AND intent.state = 'APPROVED'
            AND decision.decision_id = intent.risk_decision_id
            AND decision.intent_id = intent.intent_id
            AND NOT EXISTS (
              SELECT 1 FROM mutation_events AS event WHERE event.intent_id = intent.intent_id
            )
            AND NOT EXISTS (
              SELECT 1 FROM orders AS broker_order WHERE broker_order.intent_id = intent.intent_id
            )
            AND NOT EXISTS (
              SELECT 1 FROM fills AS fill WHERE fill.intent_id = intent.intent_id
            )
          RETURNING intent.intent_id, intent.terminal_outcome
        ), terminalized_counts AS (
          SELECT
            count(*) FILTER (WHERE terminal_outcome = 'BLOCKED')::integer AS blocked_intent_count,
            count(*) FILTER (WHERE terminal_outcome = 'EXPIRED')::integer AS expired_intent_count
          FROM terminalized
        ), intent_counts AS (
          SELECT
            count(intent.intent_id)::integer AS intent_count,
            count(intent.intent_id) FILTER (
              WHERE intent.state = 'TERMINAL' OR terminalized.intent_id IS NOT NULL
            )::integer AS terminal_intent_count,
            count(intent.intent_id) FILTER (
              WHERE intent.state <> 'TERMINAL' AND terminalized.intent_id IS NULL
            )::integer AS nonterminal_intent_count
          FROM recoverable_generation AS generation
          LEFT JOIN intents AS intent
            ON intent.authority_generation_hash = generation.generation_hash
          LEFT JOIN terminalized ON terminalized.intent_id = intent.intent_id
        ), canonicalized_authority AS (
          UPDATE authority_state AS state
          SET
            reason = ${executionMandateFailureRestrictionPrefix} || ' ' || state.reason,
            version = state.version + 1,
            updated_at = GREATEST(
              ${input.observedAt}::timestamptz,
              state.updated_at + interval '1 millisecond'
            )
          FROM recoverable_generation AS generation
          WHERE state.singleton
            AND state.generation_hash = generation.generation_hash
            AND generation.legacy_failure_restriction
          RETURNING state.generation_hash
        )
        SELECT
          (SELECT generation_hash FROM recoverable_generation) AS authority_generation_hash,
          (
            SELECT CASE
              WHEN activation_schema_version = 'bayn.paper-authority-generation.v3'
                AND (
                  requires_blocked_cycle
                  OR legacy_failure_restriction
                  OR EXISTS (SELECT 1 FROM preserved_cycles)
                )
              THEN research_plan_hash
              ELSE NULL
            END
            FROM recoverable_generation
          ) AS preserve_cycle_plan_hash,
          (SELECT count(*)::integer FROM blocked_cycles) AS blocked_cycle_count,
          terminalized_counts.blocked_intent_count,
          terminalized_counts.expired_intent_count,
          intent_counts.intent_count,
          intent_counts.terminal_intent_count,
          intent_counts.nonterminal_intent_count
        FROM terminalized_counts, intent_counts
      `.pipe(
        withObservedStage('bayn.postgres.generation-settlement', { dependency: 'postgresql' }),
        Effect.flatMap(Schema.decodeUnknownEffect(CurrentSettlementRows, strictParseOptions)),
      ),
    ),
    Effect.flatMap(
      ([receipt]): Effect.Effect<CurrentTerminalGenerationSettlementReceipt, BlockedCycleIntentStoreError> => {
        if (receipt.authority_generation_hash === null) {
          return Effect.succeed({ _tag: 'NoTerminalGeneration' as const })
        }
        if (receipt.nonterminal_intent_count !== 0) {
          return Effect.fail(
            storeError(
              'invariant',
              `current blocked generation retains ${receipt.nonterminal_intent_count} intent(s) that require broker recovery after inspecting ${receipt.blocked_cycle_count} blocked cycle(s) and terminalizing ${receipt.blocked_intent_count} blocked/${receipt.expired_intent_count} expired intent(s)`,
            ),
          )
        }
        return Effect.succeed({
          _tag: 'TerminalGenerationSettled' as const,
          authorityGenerationHash: receipt.authority_generation_hash,
          ...(receipt.preserve_cycle_plan_hash === null
            ? {}
            : { preserveCyclePlanHash: receipt.preserve_cycle_plan_hash }),
          blockedCycleCount: receipt.blocked_cycle_count,
          blockedIntentCount: receipt.blocked_intent_count,
          expiredIntentCount: receipt.expired_intent_count,
          intentCount: receipt.intent_count,
          terminalIntentCount: receipt.terminal_intent_count,
        })
      },
    ),
    Effect.mapError(classifyCause),
  )

const makeStore = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient
  return {
    terminalizeUntouchedApproved: (input) => terminalizeUntouchedApproved(sql, input),
    settleCurrentTerminalGeneration: (input) => settleCurrentTerminalGeneration(sql, input),
  } satisfies BlockedCycleIntentStoreShape
})

export const BlockedCycleIntentStoreLive = Layer.effect(BlockedCycleIntentStore, makeStore)
