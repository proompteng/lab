import { type Kysely, sql } from 'kysely'

import type { AgentsDatabase } from '../db'

export const up = async (db: Kysely<AgentsDatabase>) => {
  await sql`
    CREATE TABLE IF NOT EXISTS agent_run_tool_fences (
      agent_run_uid TEXT PRIMARY KEY,
      workspace_uid TEXT NOT NULL,
      attempt_generation INTEGER NOT NULL CHECK (attempt_generation >= 1),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `.execute(db)

  await sql`
    CREATE TABLE IF NOT EXISTS agent_run_tool_operations (
      agent_run_uid TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      receipt_id TEXT NOT NULL,
      agent_run TEXT NOT NULL,
      namespace TEXT NOT NULL,
      logical_step_id TEXT NOT NULL,
      operation TEXT NOT NULL,
      input_digest TEXT NOT NULL CHECK (input_digest ~ '^[a-f0-9]{64}$'),
      effect_policy JSONB NOT NULL,
      authority_digest TEXT NOT NULL CHECK (authority_digest ~ '^[a-f0-9]{64}$'),
      fence JSONB NOT NULL,
      state TEXT NOT NULL CHECK (
        state IN ('reserved', 'in_flight', 'succeeded', 'failed', 'cancelled', 'indeterminate')
      ),
      attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      result_ref_id TEXT,
      result_ref JSONB,
      relay_receipt JSONB,
      shell_receipt JSONB,
      error_code TEXT,
      indeterminate_reason TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      started_at TIMESTAMPTZ,
      completed_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (agent_run_uid, operation_id)
    )
  `.execute(db)

  await sql`
    CREATE UNIQUE INDEX IF NOT EXISTS agent_run_tool_operations_result_ref_idx
    ON agent_run_tool_operations(agent_run_uid, result_ref_id)
    WHERE result_ref_id IS NOT NULL
  `.execute(db)

  await sql`
    CREATE INDEX IF NOT EXISTS agent_run_tool_operations_run_updated_idx
    ON agent_run_tool_operations(agent_run_uid, updated_at, operation_id)
  `.execute(db)
}

export const down = async (_db: Kysely<AgentsDatabase>) => {}
