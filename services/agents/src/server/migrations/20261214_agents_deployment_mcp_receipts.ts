import { type Kysely, sql } from 'kysely'

import type { AgentsDatabase } from '../db'

export const up = async (db: Kysely<AgentsDatabase>) => {
  await sql`
    CREATE TABLE IF NOT EXISTS deployment_mcp_receipts (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      agent_run_uid TEXT NOT NULL,
      agent_run_name TEXT NOT NULL,
      agent_run_namespace TEXT NOT NULL,
      provider_name TEXT NOT NULL,
      service_account TEXT NOT NULL,
      operation TEXT NOT NULL CHECK (
        operation IN (
          'inspect_release',
          'sync_argo_application',
          'retry_kargo_promotion',
          'run_application_checks'
        )
      ),
      application TEXT NOT NULL,
      environment TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      canonical_argument_hash TEXT NOT NULL,
      state TEXT NOT NULL CHECK (
        state IN (
          'preparing',
          'in_flight',
          'succeeded',
          'already_satisfied',
          'failed',
          'denied',
          'indeterminate'
        )
      ),
      authorization_mode TEXT NOT NULL,
      authorization_receipt_id TEXT,
      approved_by TEXT,
      source_commit TEXT,
      ci_evidence_json JSONB,
      freight_name TEXT,
      eligible_image_digests_json JSONB,
      kargo_promotion_name TEXT,
      argo_revision TEXT,
      diff_digest TEXT,
      workload_health_json JSONB,
      acceptance_checks_json JSONB,
      lifecycle_stages_json JSONB NOT NULL DEFAULT '{}'::jsonb,
      blockers_json JSONB NOT NULL DEFAULT '[]'::jsonb,
      error_code TEXT,
      error_message TEXT,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      started_at TIMESTAMPTZ,
      completed_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `.execute(db)

  await sql`
    CREATE UNIQUE INDEX IF NOT EXISTS deployment_mcp_receipts_idempotency_idx
    ON deployment_mcp_receipts(agent_run_uid, operation, idempotency_key);
  `.execute(db)

  await sql`
    CREATE INDEX IF NOT EXISTS deployment_mcp_receipts_run_updated_idx
    ON deployment_mcp_receipts(agent_run_uid, updated_at DESC);
  `.execute(db)

  await sql`
    CREATE INDEX IF NOT EXISTS deployment_mcp_receipts_app_updated_idx
    ON deployment_mcp_receipts(application, updated_at DESC);
  `.execute(db)

  await sql`
    CREATE INDEX IF NOT EXISTS deployment_mcp_receipts_state_updated_idx
    ON deployment_mcp_receipts(state, updated_at DESC);
  `.execute(db)
}

export const down = async (_db: Kysely<AgentsDatabase>) => {}
