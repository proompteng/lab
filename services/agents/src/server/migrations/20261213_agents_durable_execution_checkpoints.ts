import { type Kysely, sql } from 'kysely'

import type { AgentsDatabase } from '../db'

export const up = async (db: Kysely<AgentsDatabase>) => {
  await sql`
    CREATE TABLE IF NOT EXISTS agent_run_durable_checkpoints (
      agent_run_uid TEXT PRIMARY KEY,
      agent_run_namespace TEXT NOT NULL,
      agent_run_name TEXT NOT NULL,
      spec_hash TEXT NOT NULL CHECK (spec_hash ~ '^[a-f0-9]{64}$'),
      workspace_uid TEXT NOT NULL,
      invocation_id TEXT,
      provider TEXT NOT NULL,
      adapter TEXT NOT NULL CHECK (adapter IN ('codex-app-server', 'agy-cli', 'exec', 'custom')),
      current_attempt INTEGER NOT NULL CHECK (current_attempt >= 1),
      attempt_owner_id TEXT,
      version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
      status TEXT NOT NULL CHECK (
        status IN ('initializing', 'running', 'paused', 'cancelling', 'succeeded', 'failed', 'cancelled')
      ),
      turn_index INTEGER NOT NULL DEFAULT 0 CHECK (turn_index >= 0),
      completed_turns INTEGER NOT NULL DEFAULT 0 CHECK (completed_turns >= 0 AND completed_turns <= turn_index),
      steering_last_observed_seq BIGINT NOT NULL DEFAULT 0 CHECK (steering_last_observed_seq >= 0),
      steering_last_acked_seq BIGINT NOT NULL DEFAULT 0 CHECK (
        steering_last_acked_seq >= 0 AND steering_last_acked_seq <= steering_last_observed_seq
      ),
      steering_gate_seq BIGINT NOT NULL DEFAULT 0 CHECK (
        steering_gate_seq >= 0 AND steering_gate_seq <= steering_last_observed_seq
      ),
      steering_paused BOOLEAN NOT NULL DEFAULT FALSE,
      cancellation_requested_at TIMESTAMPTZ,
      terminal_status TEXT CHECK (
        terminal_status IS NULL OR terminal_status IN ('succeeded', 'failed', 'cancelled')
      ),
      terminal_operation_id TEXT,
      terminal_at TIMESTAMPTZ,
      state JSONB NOT NULL CHECK (octet_length(state::text) <= 12288),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CHECK (
        (status IN ('succeeded', 'failed', 'cancelled') AND terminal_status = status AND terminal_at IS NOT NULL)
        OR
        (status NOT IN ('succeeded', 'failed', 'cancelled') AND terminal_status IS NULL AND terminal_at IS NULL)
      ),
      CHECK (status <> 'cancelling' OR cancellation_requested_at IS NOT NULL)
    )
  `.execute(db)

  await sql`
    CREATE INDEX IF NOT EXISTS agent_run_durable_checkpoints_ns_name_idx
    ON agent_run_durable_checkpoints(agent_run_namespace, agent_run_name)
  `.execute(db)

  await sql`
    CREATE TABLE IF NOT EXISTS agent_run_durable_operations (
      agent_run_uid TEXT NOT NULL REFERENCES agent_run_durable_checkpoints(agent_run_uid) ON DELETE CASCADE,
      operation_id TEXT NOT NULL,
      input_digest TEXT NOT NULL CHECK (input_digest ~ '^[a-f0-9]{64}$'),
      kind TEXT NOT NULL CHECK (
        kind IN (
          'workspace_prepare',
          'provider_turn',
          'tool_call',
          'steering_apply',
          'artifact_publish',
          'external_write',
          'finalize',
          'custom'
        )
      ),
      effect_class TEXT NOT NULL CHECK (effect_class IN ('read_only', 'idempotent_write', 'non_idempotent_write')),
      resumable BOOLEAN NOT NULL DEFAULT FALSE,
      status TEXT NOT NULL CHECK (
        status IN ('pending', 'in_flight', 'unknown_outcome', 'succeeded', 'failed', 'cancelled')
      ),
      outcome_certainty TEXT NOT NULL CHECK (
        outcome_certainty IN ('confirmed_not_applied', 'confirmed_applied', 'unknown')
      ),
      version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
      created_attempt INTEGER NOT NULL CHECK (created_attempt >= 1),
      fenced_attempt INTEGER NOT NULL CHECK (fenced_attempt >= created_attempt),
      dispatch_count INTEGER NOT NULL DEFAULT 0 CHECK (dispatch_count >= 0),
      result_ref JSONB CHECK (result_ref IS NULL OR octet_length(result_ref::text) <= 4096),
      error_code TEXT CHECK (error_code IS NULL OR char_length(error_code) <= 100),
      error_summary TEXT CHECK (error_summary IS NULL OR char_length(error_summary) <= 256),
      retryable BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      started_at TIMESTAMPTZ,
      completed_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (agent_run_uid, operation_id),
      CHECK (
        lower(operation_id) <> lower(input_digest)
        AND lower(operation_id) <> 'sha256:' || lower(input_digest)
      ),
      CHECK (status <> 'pending' OR (outcome_certainty = 'confirmed_not_applied' AND result_ref IS NULL)),
      CHECK (status <> 'in_flight' OR (dispatch_count >= 1 AND started_at IS NOT NULL AND completed_at IS NULL)),
      CHECK (status <> 'unknown_outcome' OR (outcome_certainty = 'unknown' AND dispatch_count >= 1 AND NOT retryable)),
      CHECK (status <> 'succeeded' OR (outcome_certainty = 'confirmed_applied' AND completed_at IS NOT NULL)),
      CHECK (status <> 'succeeded' OR NOT resumable OR result_ref IS NOT NULL),
      CHECK (status <> 'failed' OR (completed_at IS NOT NULL AND (outcome_certainty <> 'unknown' OR NOT retryable))),
      CHECK (status <> 'cancelled' OR completed_at IS NOT NULL)
    )
  `.execute(db)

  await sql`
    CREATE INDEX IF NOT EXISTS agent_run_durable_operations_run_created_idx
    ON agent_run_durable_operations(agent_run_uid, created_at, operation_id)
  `.execute(db)
}

export const down = async (_db: Kysely<AgentsDatabase>) => {}
