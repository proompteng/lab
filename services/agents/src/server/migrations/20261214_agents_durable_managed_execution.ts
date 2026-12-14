import { type Kysely, sql } from 'kysely'

import type { AgentsDatabase } from '../db'

export const DURABLE_MANAGED_GENERATIONS_TABLE = 'durable_managed_generations'
export const DURABLE_MANAGED_OPERATIONS_TABLE = 'durable_managed_operations'
export const DURABLE_MANAGED_APPROVALS_TABLE = 'durable_managed_approvals'

export async function up(db: Kysely<AgentsDatabase>): Promise<void> {
  await db.schema
    .createTable(DURABLE_MANAGED_GENERATIONS_TABLE)
    .ifNotExists()
    .addColumn('agent_run_uid', 'text', (col) => col.primaryKey())
    .addColumn('invocation_id', 'text', (col) => col.notNull())
    .addColumn('generation', 'integer', (col) => col.notNull())
    .addColumn('last_transition_id', 'text')
    .addColumn('updated_at', 'timestamptz', (col) => col.notNull().defaultTo(sql`now()`))
    .execute()

  await db.schema
    .createTable(DURABLE_MANAGED_OPERATIONS_TABLE)
    .ifNotExists()
    .addColumn('agent_run_uid', 'text', (col) => col.notNull())
    .addColumn('operation_id', 'text', (col) => col.notNull())
    .addColumn('logical_step_id', 'text', (col) => col.notNull())
    .addColumn('kind', 'text', (col) => col.notNull())
    .addColumn('tool_name', 'text')
    .addColumn('effect_class', 'text')
    .addColumn('input_digest', 'text', (col) => col.notNull())
    .addColumn('workspace_uid', 'text', (col) => col.notNull())
    .addColumn('attempt_generation', 'integer', (col) => col.notNull())
    .addColumn('state', 'text', (col) => col.notNull())
    .addColumn('response_ref_json', 'jsonb')
    .addColumn('decision', 'text')
    .addColumn('tool_calls_json', 'jsonb')
    .addColumn('usage_json', 'jsonb')
    .addColumn('result_ref_json', 'jsonb')
    .addColumn('denied_reason_code', 'text')
    .addColumn('unknown_reason_code', 'text')
    .addColumn('adopted_from_reconciliation', 'boolean')
    .addColumn('updated_at', 'timestamptz', (col) => col.notNull().defaultTo(sql`now()`))
    .addPrimaryKeyConstraint('durable_managed_operations_pk', ['agent_run_uid', 'operation_id'])
    .execute()

  await db.schema
    .createIndex('durable_managed_operations_run_state_idx')
    .ifNotExists()
    .on(DURABLE_MANAGED_OPERATIONS_TABLE)
    .columns(['agent_run_uid', 'state'])
    .execute()

  await db.schema
    .createTable(DURABLE_MANAGED_APPROVALS_TABLE)
    .ifNotExists()
    .addColumn('approval_id', 'text', (col) => col.primaryKey())
    .addColumn('agent_run_uid', 'text', (col) => col.notNull())
    .addColumn('namespace', 'text', (col) => col.notNull())
    .addColumn('agent_run_name', 'text', (col) => col.notNull())
    .addColumn('provider', 'text', (col) => col.notNull())
    .addColumn('operation_id', 'text', (col) => col.notNull())
    .addColumn('logical_step_id', 'text', (col) => col.notNull())
    .addColumn('tool_name', 'text', (col) => col.notNull())
    .addColumn('effect_class', 'text', (col) => col.notNull())
    .addColumn('input_digest', 'text', (col) => col.notNull())
    .addColumn('input_ref_json', 'jsonb', (col) => col.notNull())
    .addColumn('workspace_uid', 'text', (col) => col.notNull())
    .addColumn('attempt_generation', 'integer', (col) => col.notNull())
    .addColumn('status', 'text', (col) => col.notNull())
    .addColumn('expires_at', 'timestamptz', (col) => col.notNull())
    .addColumn('decision_actor_ref', 'text')
    .addColumn('decision_receipt_id', 'text')
    .addColumn('decided_at', 'timestamptz')
    .addColumn('created_at', 'timestamptz', (col) => col.notNull().defaultTo(sql`now()`))
    .execute()

  await db.schema
    .createIndex('durable_managed_approvals_run_status_idx')
    .ifNotExists()
    .on(DURABLE_MANAGED_APPROVALS_TABLE)
    .columns(['agent_run_uid', 'status'])
    .execute()
}

export async function down(db: Kysely<AgentsDatabase>): Promise<void> {
  await db.schema.dropTable(DURABLE_MANAGED_APPROVALS_TABLE).ifExists().execute()
  await db.schema.dropTable(DURABLE_MANAGED_OPERATIONS_TABLE).ifExists().execute()
  await db.schema.dropTable(DURABLE_MANAGED_GENERATIONS_TABLE).ifExists().execute()
}
