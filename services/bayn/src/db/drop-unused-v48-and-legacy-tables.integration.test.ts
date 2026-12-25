import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { PgClient, PgMigrator } from '@effect/sql-pg'
import { Cause, Effect, Exit, Layer, ManagedRuntime, Redacted } from 'effect'

import dropUnusedV48AndLegacyTables from '../../migrations/0262_drop_unused_v48_and_legacy_tables'
import { baynTestPostgresUrl } from '../test-environment.test-support'
import { migrationLoader } from './migrations'
import { PostgresClientLive } from './postgres-client'
import { postgresMigrations } from './postgres-migrations'

const describePostgres = baynTestPostgresUrl === undefined ? describe.skip : describe
const testUrl = baynTestPostgresUrl ?? 'postgresql://bayn:bayn@127.0.0.1:5432/bayn_test'

const retiredTables = [
  'v48_shadow_history',
  'v48_shadow_cuts',
  'v48_shadow_inferences',
  'v48_shadow_decisions',
  'v48_shadow_be30',
  'qualification_trials',
] as const

const retiredFunctions = [
  'burn_completed_evaluation',
  'enforce_v48_shadow_history_insert',
  'enforce_v48_shadow_cut_insert',
  'enforce_v48_shadow_inference_insert',
  'enforce_v48_shadow_decision_insert',
  'enforce_v48_shadow_be30_insert',
  'enforce_v48_shadow_decision_be30_commit',
] as const

const retainedTables = [
  'evaluation_runs',
  'qualification_locks',
  'qualification_results',
  'simulated_broker_checkpoints',
] as const

describePostgres('v48 and legacy qualification table drop', () => {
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
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* sql`DROP SCHEMA public CASCADE`
        yield* sql`CREATE SCHEMA public`
        yield* PgMigrator.run({
          loader: migrationLoader.pipe(Effect.map((rows) => rows.filter(([id]) => id < 262))),
          table: 'schema_migrations',
        })
      }),
    )
  })

  afterAll(() => runtime.dispose())

  test('drops empty retired tables and functions while preserving retained schema and idempotency', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        for (const table of retiredTables)
          expect(yield* sql`SELECT to_regclass(${`public.${table}`})::text AS relation`).toEqual([{ relation: table }])

        yield* postgresMigrations

        expect(yield* sql`SELECT migration_id::integer AS id FROM schema_migrations WHERE migration_id = 262`).toEqual([
          { id: 262 },
        ])
        for (const table of retiredTables)
          expect(yield* sql`SELECT to_regclass(${`public.${table}`}) AS relation`).toEqual([{ relation: null }])
        for (const fn of retiredFunctions)
          expect(yield* sql`SELECT proname FROM pg_proc WHERE proname = ${fn}`).toEqual([])
        expect(
          yield* sql`SELECT tgname FROM pg_trigger WHERE tgname = 'burn_completed_evaluation' AND NOT tgisinternal`,
        ).toEqual([])
        for (const table of retainedTables)
          expect(yield* sql`SELECT to_regclass(${`public.${table}`})::text AS relation`).toEqual([{ relation: table }])

        yield* postgresMigrations
      }),
    )
  })

  test('refuses to drop when v48_shadow_history contains a row and rolls back cleanly', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const protocolHash = 'a'.repeat(64)
        const historyHash = 'b'.repeat(64)
        const document = {
          protocolHash,
          source: {
            feed: 'iex',
            calendar: {
              date: '2026-10-20',
              regularOpenAt: '2026-10-20T13:30:00.000Z',
              regularCloseAt: '2026-10-20T20:00:00.000Z',
            },
            observedAt: '2026-10-20T20:05:00.000Z',
          },
          roundTripBps: 2,
          returns: [0, 0, 0, 0],
          priorHashes: [],
        }
        yield* sql`INSERT INTO v48_shadow_history (protocol_hash, session_date, history_hash, document)
          VALUES (${protocolHash}, '2026-10-20', ${historyHash}, ${sql.json(document)})`

        const result = yield* Effect.exit(sql.withTransaction(dropUnusedV48AndLegacyTables))
        expect(Exit.isFailure(result)).toBe(true)
        if (Exit.isFailure(result)) expect(Cause.pretty(result.cause)).toContain('requires empty retired tables')
        for (const table of retiredTables)
          expect(yield* sql`SELECT to_regclass(${`public.${table}`})::text AS relation`).toEqual([{ relation: table }])
        expect(yield* sql`SELECT history_hash FROM v48_shadow_history`).toEqual([{ history_hash: historyHash }])
      }),
    )
  })

  test('refuses to drop when qualification_trials contains a row and rolls back cleanly', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const hash = 'c'.repeat(64)
        const revision = 'd'.repeat(40)
        yield* sql`INSERT INTO protocol_locks (
          protocol_hash, schema_version, strategy_name, behavior_hash, parameter_hash, parameters
        ) VALUES (
          ${hash}, 'bayn.risk-balanced-trend.protocol.v2', 'risk-balanced-trend', ${hash}, ${hash}, '{}'::jsonb
        )`
        yield* sql`INSERT INTO snapshot_references (
          snapshot_id, schema_version, database_name, table_name, dataset_version, source, source_feed,
          adjustment, content_hash, row_count, first_session, last_session, manifest
        ) VALUES (
          ${hash}, 'bayn.finalized-snapshot.v3', 'signal', 'adjusted_daily_bars_v2',
          'signal.adjusted-daily-snapshot.v2', 'alpaca', 'sip', 'all', ${hash}, 1,
          '2026-10-20', '2026-10-20', '{}'::jsonb
        )`
        yield* sql`INSERT INTO evaluation_runs (
          run_id, protocol_hash, snapshot_id, evaluation_schema_version, source_revision, image_repository,
          image_digest, strategy_name, initial_capital_micros, expected_artifact_count, expected_event_count,
          expected_gate_count, status, completed_at
        ) VALUES (
          ${hash}, ${hash}, ${hash}, 'bayn.evaluation.v6', ${revision}, 'registry.example.test/bayn',
          ${`sha256:${hash}`}, 'risk-balanced-trend', 1000000, 1, 0, 1, 'COMPLETE', '2026-10-20T20:00:00Z'
        )`
        yield* sql`INSERT INTO qualification_trials (
          run_id, schema_version, disposition, reason_codes, observed_at
        ) VALUES (
          ${hash}, 'bayn.qualification-trial.v1', 'BURNED', ARRAY['PRE_LOCK_RESULT_OBSERVED'], '2026-10-20T20:00:00Z'
        )`

        const result = yield* Effect.exit(sql.withTransaction(dropUnusedV48AndLegacyTables))
        expect(Exit.isFailure(result)).toBe(true)
        if (Exit.isFailure(result)) expect(Cause.pretty(result.cause)).toContain('requires empty retired tables')
        for (const table of retiredTables)
          expect(yield* sql`SELECT to_regclass(${`public.${table}`})::text AS relation`).toEqual([{ relation: table }])
        expect(yield* sql`SELECT run_id FROM qualification_trials`).toEqual([{ run_id: hash }])
      }),
    )
  })
})
