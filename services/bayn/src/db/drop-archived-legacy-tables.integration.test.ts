import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Cause, Effect, Exit, Layer, ManagedRuntime, Redacted } from 'effect'

import dropArchivedLegacyTables from '../../migrations/0263_drop_archived_legacy_tables'
import { baynTestPostgresUrl } from '../test-environment.test-support'
import { resetAndMigratePostgresSchemaWhere } from '../testing/postgres-schema.test-support'
import { PostgresClientLive } from './postgres-client'
import { postgresMigrations } from './postgres-migrations'

const describePostgres = baynTestPostgresUrl === undefined ? describe.skip : describe
const testUrl = baynTestPostgresUrl ?? 'postgresql://bayn:bayn@127.0.0.1:5432/bayn_test'

const retiredTables = [
  'intraday_archive_availability',
  'lifecycle_commands',
  'broker_notification_receipts',
  'evaluation_events',
  'research_capture_chunks',
  'evaluation_artifacts',
  'gate_outcomes',
  'research_capture_seals',
  'status_history',
] as const

const retiredFunctions = ['enforce_lifecycle_command_transition', 'research_capture_append_boundary'] as const

const retainedTables = [
  'evaluation_runs',
  'broker_source_events',
  'native_arrival_chunks',
  'accounting_transactions',
  'authority_state',
] as const

describePostgres('archived legacy table drop', () => {
  const runtime = ManagedRuntime.make(
    PostgresClientLive({
      operationTimeoutMs: 10_000,
      postgres: { url: Redacted.make(testUrl), tls: false, caPath: '/unused' },
    }).pipe(Layer.provideMerge(NodeServices.layer)),
  )

  beforeAll(() => {
    const url = new URL(testUrl)
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !url.pathname.endsWith('_test'))
      throw new Error('Migration tests require a local _test database')
  })

  beforeEach(async () => {
    await runtime.runPromise(resetAndMigratePostgresSchemaWhere((id) => id < 263))
  })

  afterAll(() => runtime.dispose())

  test('drops archived legacy tables within verified ceilings, preserves shared functions and retained schema, and is idempotent', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        for (const table of retiredTables)
          expect(yield* sql`SELECT to_regclass(${`public.${table}`})::text AS relation`).toEqual([{ relation: table }])

        // Seed archived rows within the verified ceiling (4,355) to confirm live-sized tables pass cleanly.
        yield* sql`INSERT INTO broker_notification_receipts(account_id, event_id, source_revision, received_at)
          SELECT 'archive-test', lpad(to_hex(g), 64, '0'), repeat('a', 40), '2026-12-22T00:00:00Z'::timestamptz
          FROM generate_series(1, 5) AS g`

        yield* postgresMigrations

        expect(yield* sql`SELECT migration_id::integer AS id FROM schema_migrations WHERE migration_id = 263`).toEqual([
          { id: 263 },
        ])
        for (const table of retiredTables)
          expect(yield* sql`SELECT to_regclass(${`public.${table}`}) AS relation`).toEqual([{ relation: null }])
        for (const fn of retiredFunctions)
          expect(yield* sql`SELECT proname FROM pg_proc WHERE proname = ${fn}`).toEqual([])
        expect(yield* sql`SELECT proname FROM pg_proc WHERE proname = 'reject_evidence_mutation'`).toEqual([
          { proname: 'reject_evidence_mutation' },
        ])
        for (const table of retainedTables)
          expect(yield* sql`SELECT to_regclass(${`public.${table}`})::text AS relation`).toEqual([{ relation: table }])

        yield* postgresMigrations
      }),
    )
  })

  test('refuses to drop and rolls back cleanly when any table exceeds its verified archive row ceiling', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* sql`INSERT INTO broker_notification_receipts(account_id, event_id, source_revision, received_at)
          SELECT 'overflow-test', lpad(to_hex(g), 64, '0'), repeat('b', 40), '2026-12-22T00:00:00Z'::timestamptz
          FROM generate_series(1, 4356) AS g`

        const failed = yield* Effect.exit(sql.withTransaction(dropArchivedLegacyTables))
        expect(Exit.isFailure(failed)).toBe(true)
        if (Exit.isFailure(failed)) expect(Cause.pretty(failed.cause)).toContain('unarchived rows exceed verified')

        for (const table of retiredTables)
          expect(yield* sql`SELECT to_regclass(${`public.${table}`})::text AS relation`).toEqual([{ relation: table }])
        expect(yield* sql`SELECT count(*)::integer AS count FROM broker_notification_receipts`).toEqual([
          { count: 4356 },
        ])
      }),
    )
  })
})
