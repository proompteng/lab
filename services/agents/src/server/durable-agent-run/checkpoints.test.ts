import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { describe, expect, it } from 'vitest'

import type { AgentsDatabase } from '../db'
import { __test__ as migrationsTest } from '../kysely-migrations'
import { up } from '../migrations/20261213_agents_durable_execution_checkpoints'

const compileMigrationSql = async () => {
  const statements: string[] = []
  const db = new Kysely<AgentsDatabase>({
    dialect: {
      createDriver: () => new DummyDriver(),
      createAdapter: () => new PostgresAdapter(),
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
    log: ({ level, query }) => {
      if (level === 'query') {
        statements.push(query.sql.replace(/\s+/g, ' ').trim())
      }
    },
  })
  try {
    await up(db)
  } finally {
    await db.destroy()
  }
  return statements
}

describe('durable AgentRun checkpoint backing schema migration', () => {
  it('registers the checkpoint migration in Kysely migration history', () => {
    expect(migrationsTest.getRegisteredMigrations()).toContain('20261213_agents_durable_execution_checkpoints')
  })

  it('creates bounded, fenced checkpoint and operation tables with SQL-enforced invariants and no scheduler queue', async () => {
    const statements = await compileMigrationSql()

    expect(statements).toHaveLength(4)
    const [checkpointsTable, checkpointsIndex, operationsTable, operationsIndex] = statements

    expect(checkpointsTable).toMatch(/^CREATE TABLE IF NOT EXISTS agent_run_durable_checkpoints \(/)
    expect(checkpointsTable).toContain('agent_run_uid TEXT PRIMARY KEY')
    expect(checkpointsTable).toContain("spec_hash TEXT NOT NULL CHECK (spec_hash ~ '^[a-f0-9]{64}$')")
    expect(checkpointsTable).toContain('workspace_uid TEXT NOT NULL')
    expect(checkpointsTable).toContain('current_attempt INTEGER NOT NULL CHECK (current_attempt >= 1)')
    expect(checkpointsTable).toContain('version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1)')
    expect(checkpointsTable).toContain(
      'completed_turns INTEGER NOT NULL DEFAULT 0 CHECK (completed_turns >= 0 AND completed_turns <= turn_index)',
    )
    expect(checkpointsTable).toContain(
      'steering_last_acked_seq >= 0 AND steering_last_acked_seq <= steering_last_observed_seq',
    )
    expect(checkpointsTable).toContain('steering_gate_seq >= 0 AND steering_gate_seq <= steering_last_observed_seq')
    expect(checkpointsTable).toContain('octet_length(state::text) <= 12288')
    expect(checkpointsTable).not.toMatch(/next_run_at|lease_expires_at|scheduled_for|policy_rules/i)

    expect(checkpointsIndex).toBe(
      'CREATE INDEX IF NOT EXISTS agent_run_durable_checkpoints_ns_name_idx ON agent_run_durable_checkpoints(agent_run_namespace, agent_run_name)',
    )

    expect(operationsTable).toMatch(/^CREATE TABLE IF NOT EXISTS agent_run_durable_operations \(/)
    expect(operationsTable).toContain('PRIMARY KEY (agent_run_uid, operation_id)')
    expect(operationsTable).toContain('REFERENCES agent_run_durable_checkpoints(agent_run_uid) ON DELETE CASCADE')
    expect(operationsTable).toContain(
      "lower(operation_id) <> lower(input_digest) AND lower(operation_id) <> 'sha256:' || lower(input_digest)",
    )
    expect(operationsTable).toContain("CHECK (status <> 'succeeded' OR NOT resumable OR result_ref IS NOT NULL)")
    expect(operationsTable).toContain(
      "CHECK (status <> 'unknown_outcome' OR (outcome_certainty = 'unknown' AND dispatch_count >= 1 AND NOT retryable))",
    )
    expect(operationsTable).toContain(
      "CHECK (status <> 'failed' OR (completed_at IS NOT NULL AND (outcome_certainty <> 'unknown' OR NOT retryable)))",
    )
    expect(operationsTable).toContain('octet_length(result_ref::text) <= 4096')

    expect(operationsIndex).toBe(
      'CREATE INDEX IF NOT EXISTS agent_run_durable_operations_run_created_idx ON agent_run_durable_operations(agent_run_uid, created_at, operation_id)',
    )
  })
})
