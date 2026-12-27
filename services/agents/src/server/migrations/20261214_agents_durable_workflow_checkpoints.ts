import { type Kysely, sql } from 'kysely'

import type { AgentsDatabase } from '../db'

export const DURABLE_WORKFLOW_STEP_CHECKPOINTS_TABLE = 'durable_workflow_step_checkpoints'

export async function up(db: Kysely<AgentsDatabase>): Promise<void> {
  await db.schema
    .createTable(DURABLE_WORKFLOW_STEP_CHECKPOINTS_TABLE)
    .ifNotExists()
    .addColumn('agent_run_uid', 'text', (col) => col.notNull())
    .addColumn('logical_operation_id', 'text', (col) => col.notNull())
    .addColumn('namespace', 'text', (col) => col.notNull())
    .addColumn('agent_run_name', 'text', (col) => col.notNull())
    .addColumn('step_index', 'integer', (col) => col.notNull())
    .addColumn('step_name', 'text', (col) => col.notNull())
    .addColumn('iteration', 'integer', (col) => col.notNull().defaultTo(0))
    .addColumn('input_digest', 'text', (col) => col.notNull())
    .addColumn('workspace_uid', 'text', (col) => col.notNull())
    .addColumn('attempt_generation', 'integer', (col) => col.notNull())
    .addColumn('phase', 'text', (col) => col.notNull())
    .addColumn('write_outcome', 'text', (col) => col.notNull())
    .addColumn('job_name', 'text')
    .addColumn('job_namespace', 'text')
    .addColumn('job_uid', 'text')
    .addColumn('restate_invocation_id', 'text')
    .addColumn('result_ref_json', 'jsonb')
    .addColumn('updated_at', 'timestamptz', (col) => col.notNull().defaultTo(sql`now()`))
    .addPrimaryKeyConstraint('durable_workflow_step_checkpoints_pk', ['agent_run_uid', 'logical_operation_id'])
    .execute()

  await db.schema
    .createIndex('durable_workflow_step_checkpoints_run_idx')
    .ifNotExists()
    .on(DURABLE_WORKFLOW_STEP_CHECKPOINTS_TABLE)
    .columns(['namespace', 'agent_run_name', 'updated_at'])
    .execute()
}

export async function down(db: Kysely<AgentsDatabase>): Promise<void> {
  await db.schema.dropTable(DURABLE_WORKFLOW_STEP_CHECKPOINTS_TABLE).ifExists().execute()
}
