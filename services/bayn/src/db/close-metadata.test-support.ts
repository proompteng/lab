import type { PgClient } from '@effect/sql-pg'
import { Effect } from 'effect'

// These fixtures supply raw decision documents without running the metadata triggers.
// Keep their projections isolated from any public rows with the same cycle IDs.
export const createUnprojectedCloseMetadata = (sql: PgClient.PgClient) =>
  Effect.gen(function* () {
    yield* sql`CREATE TEMP TABLE execution_shadow_decision_metadata (
      cycle_id text, decision_hash text, account_id text, authority_generation_hash text,
      strategy_decision_hash text, strategy_decision_schema_version text, strategy_exit_policy jsonb,
      metadata_version smallint, strategy_observation_xenon_history jsonb, strategy_feature_flags jsonb, created_at timestamptz,
      protocol_schema_version text, strategy_observation_equity_policy_hash text, ordered_intent_ids jsonb
    ) ON COMMIT DROP`
    yield* sql`CREATE TEMP TABLE execution_cycle_closure_metadata (
      cycle_id text, entry_decision_hash text, ordered_intent_ids jsonb
    ) ON COMMIT DROP`
    yield* sql`CREATE TEMP TABLE execution_cycle_close_replan_metadata (
      content_hash text, entry_decision_hash text, ordered_intent_ids jsonb
    ) ON COMMIT DROP`
  })
