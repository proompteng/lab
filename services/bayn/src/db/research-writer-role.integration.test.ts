import { describe, expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { PgClient, PgMigrator } from '@effect/sql-pg'
import { Effect, Layer, Redacted } from 'effect'

import researchWriterGrants from '../../migrations/0238_research_writer_grants'
import { localPostgresTestUrl } from '@/tools/ci/postgres-test-databases'
import { baynTestPostgresUrl } from '../test-environment.test-support'
import { migrationLoader } from './migrations'
import { postgresMigrations } from './postgres-migrations'

const integration = baynTestPostgresUrl === undefined ? describe.skip : describe

const upsertSignature =
  'public.upsert_research_experiment(text,date,text,text[],text,double precision,double precision,double precision,double precision,text,jsonb,text,text,text,text)'

const assertWriterSurface = (sql: PgClient.PgClient) =>
  Effect.gen(function* () {
    expect(
      yield* sql`
        SELECT p.prosecdef, p.proconfig, has_function_privilege('public', p.oid, 'EXECUTE') AS public_execute
        FROM pg_proc p
        WHERE p.oid = ${upsertSignature}::regprocedure
      `,
    ).toEqual([
      {
        prosecdef: true,
        proconfig: ['search_path=pg_catalog, public, pg_temp'],
        public_execute: false,
      },
    ])

    expect(
      yield* sql`
        SELECT rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls
        FROM pg_roles
        WHERE rolname = 'bayn_research_writer'
      `,
    ).toEqual([
      {
        rolsuper: false,
        rolinherit: false,
        rolcreaterole: false,
        rolcreatedb: false,
        rolreplication: false,
        rolbypassrls: false,
      },
    ])

    expect(
      yield* sql`
        SELECT m.roleid::regrole::text AS role_name
        FROM pg_auth_members m
        JOIN pg_roles r ON r.oid = m.member
        WHERE r.rolname = 'bayn_research_writer'
      `,
    ).toEqual([])

    expect(
      yield* sql`
        SELECT p.proname
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND p.prosecdef
          AND has_function_privilege('bayn_research_writer', p.oid, 'EXECUTE')
        ORDER BY p.proname
      `,
    ).toEqual([{ proname: 'upsert_research_experiment' }])

    expect(
      yield* sql`
        SELECT p.proname
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        JOIN pg_roles w ON w.rolname = 'bayn_research_writer'
        WHERE n.nspname = 'public'
          AND (
            CASE WHEN array_length(p.proacl, 1) > 0 THEN EXISTS (
              SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = w.oid
            ) ELSE false END
          )
        ORDER BY p.proname
      `,
    ).toEqual([{ proname: 'upsert_research_experiment' }])

    expect(
      yield* sql`
        SELECT c.relname
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relkind = 'S'
          AND (
            CASE WHEN c.relkind = 'S'
              THEN has_sequence_privilege('bayn_research_writer', c.oid, 'USAGE, SELECT, UPDATE')
              ELSE false
            END
          )
      `,
    ).toEqual([])

    expect(
      yield* sql`
        SELECT
          has_database_privilege('bayn_research_writer', current_database(), 'CONNECT') AS db_connect,
          has_database_privilege('bayn_research_writer', current_database(), 'CREATE') AS db_create,
          has_schema_privilege('bayn_research_writer', 'public', 'USAGE') AS schema_usage,
          has_schema_privilege('bayn_research_writer', 'public', 'CREATE') AS schema_create
      `,
    ).toEqual([{ db_connect: true, db_create: false, schema_usage: true, schema_create: false }])
  })

const assertWriterBehavior = (sql: PgClient.PgClient, experimentId: string) =>
  Effect.gen(function* () {
    const upsert = (notes: string) =>
      sql`SELECT public.upsert_research_experiment(
        ${experimentId}, '2026-11-29'::date, 'Writer permission fixture', ARRAY['SPY'], 'cpu',
        0.1, 0.9, NULL, NULL, 'NO_PROMOTION', '{"5bp":{"sharpe":1.25}}'::jsonb,
        NULL, ${'a'.repeat(64)}, ${'b'.repeat(40)}, ${notes}
      )`
    yield* upsert('initial')
    yield* upsert('revised')
    expect(
      yield* sql`SELECT experiment_id, notes FROM public.research_experiments WHERE experiment_id = ${experimentId}`,
    ).toEqual([{ experiment_id: experimentId, notes: 'revised' }])

    // Verify pg_temp shadowing cannot redirect the SECURITY DEFINER upsert away from public.research_experiments.
    const tempAttempt = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`CREATE TEMP TABLE research_experiments (experiment_id text)`
          yield* upsert('after-temp-shadow')
          return yield* sql`SELECT count(*)::int AS count FROM pg_temp.research_experiments`
        }),
      )
      .pipe(Effect.result)
    if (tempAttempt._tag === 'Success') {
      expect(tempAttempt.success).toEqual([{ count: 0 }])
      expect(
        yield* sql`SELECT experiment_id, notes FROM public.research_experiments WHERE experiment_id = ${experimentId}`,
      ).toEqual([{ experiment_id: experimentId, notes: 'after-temp-shadow' }])
    }

    expect(
      yield* sql`
        SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','f')
          AND has_any_column_privilege(c.oid, 'SELECT')
        ORDER BY c.relname
      `,
    ).toEqual([{ relname: 'research_experiments' }])
    expect(
      yield* sql`
        SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','f')
          AND (has_table_privilege(c.oid, 'DELETE, TRUNCATE, TRIGGER, MAINTAIN')
            OR has_any_column_privilege(c.oid, 'INSERT, UPDATE, REFERENCES, SELECT WITH GRANT OPTION'))
      `,
    ).toEqual([])

    for (const statement of [
      sql`INSERT INTO public.research_experiments (
        experiment_id, experiment_date, hypothesis, universe, compute_target, verdict, artifact_sha256, git_commit
      ) VALUES (
        'DIRECT-INSERT-DENIED', '2026-12-09'::date, 'denied', ARRAY['SPY'], 'cpu', 'NO_PROMOTION',
        ${'a'.repeat(64)}, ${'b'.repeat(40)}
      )`,
      sql`DELETE FROM public.research_experiments WHERE false`,
      sql`TRUNCATE public.research_experiments`,
      sql`DROP TABLE public.research_experiments`,
      sql`ALTER TABLE public.research_experiments ADD COLUMN unexpected_col text`,
      sql`CREATE TABLE public.writer_ddl_test (id integer)`,
      sql`CREATE SCHEMA writer_schema_test`,
      sql`UPDATE public.research_experiments SET notes = NULL WHERE false`,
      sql`SELECT 1 FROM public.orders LIMIT 0`,
      sql`SELECT 1 FROM public.positions LIMIT 0`,
      sql`SELECT 1 FROM public.live_capital_grants LIMIT 0`,
      sql`SELECT 1 FROM public.authority_state LIMIT 0`,
      sql`INSERT INTO public.fills DEFAULT VALUES`,
      sql`SELECT public.insert_execution_decision_reference_targets('SHADOW_DECISION', 'k', 'c', 'd', '{}'::jsonb)`,
    ]) {
      const denied = yield* sql.withTransaction(statement).pipe(Effect.result)
      expect(denied).toMatchObject({
        _tag: 'Failure',
        failure: { reason: { cause: { code: '42501' } } },
      })
      if (denied._tag === 'Failure') {
        const cause = denied.failure.reason.cause
        expect(cause instanceof Error ? cause.message : cause).toMatch(/permission denied|must be owner/)
      }
    }
  })

integration('Bayn research writer role', () => {
  test('can upsert and read research on a fresh database without excess privileges', async () => {
    const url = localPostgresTestUrl(baynTestPostgresUrl)
    const client = PgClient.layer({ url: Redacted.make(url.toString()), maxConnections: 1 }).pipe(
      Layer.provideMerge(NodeServices.layer),
    )
    const rollback = Symbol('discard writer fixture and role changes')
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        return yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* postgresMigrations
              // Re-running migration 0238 directly is idempotent.
              yield* researchWriterGrants
              // Require explicit schema grant rather than PostgreSQL's default grant to PUBLIC.
              yield* sql`REVOKE USAGE ON SCHEMA public FROM PUBLIC`
              yield* assertWriterSurface(sql)

              yield* sql`SET LOCAL ROLE bayn_research_writer`
              yield* assertWriterBehavior(sql, 'WRITER-TEST')
              return yield* Effect.fail(rollback)
            }),
          )
          .pipe(Effect.flip)
      }).pipe(Effect.provide(client)),
    )
    expect(result).toBe(rollback)
  }, 30_000)

  test('repairs grants via forward migration 0238 as ordinary non-superuser owner when 0234 skipped', async () => {
    const url = localPostgresTestUrl(baynTestPostgresUrl)
    const client = PgClient.layer({ url: Redacted.make(url.toString()), maxConnections: 1 }).pipe(
      Layer.provideMerge(NodeServices.layer),
    )
    const rollback = Symbol('discard non-superuser owner fixture and role changes')
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        return yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`CREATE ROLE bayn_app_fixture NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE`
              yield* sql`ALTER SCHEMA public OWNER TO bayn_app_fixture`

              yield* sql`SET LOCAL ROLE bayn_app_fixture`
              yield* PgMigrator.run({
                loader: migrationLoader.pipe(Effect.map((rows) => rows.filter(([id]) => id <= 237))),
                table: 'schema_migrations',
              })
              yield* sql`RESET ROLE`

              // Simulate production where 0234 recorded a skip before CNPG provisioned bayn_research_writer.
              yield* sql`DO $setup$
                BEGIN
                  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bayn_research_writer') THEN
                    CREATE ROLE bayn_research_writer LOGIN NOINHERIT NOSUPERUSER
                      NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 6;
                  END IF;
                END $setup$`
              yield* sql`SET LOCAL ROLE bayn_app_fixture`
              yield* sql`ALTER FUNCTION public.upsert_research_experiment(
                text, date, text, text[], text, double precision, double precision,
                double precision, double precision, text, jsonb, text, text, text, text
              ) SECURITY INVOKER SET search_path = pg_catalog, public`
              yield* sql`REVOKE ALL ON SCHEMA public FROM bayn_research_writer`
              yield* sql`REVOKE ALL ON TABLE public.research_experiments FROM bayn_research_writer`
              yield* sql`REVOKE ALL ON FUNCTION public.upsert_research_experiment(
                text, date, text, text[], text, double precision, double precision,
                double precision, double precision, text, jsonb, text, text, text, text
              ) FROM bayn_research_writer`

              // Forward migration 0238 runs as ordinary bayn_app_fixture and grants exact minimal privileges.
              yield* postgresMigrations
              yield* researchWriterGrants
              expect(
                yield* sql`SELECT migration_id, name FROM schema_migrations WHERE migration_id IN (234, 237, 238) ORDER BY migration_id`,
              ).toEqual([
                { migration_id: 234, name: 'research_writer_role' },
                { migration_id: 237, name: 'mutation_event_execution_build' },
                { migration_id: 238, name: 'research_writer_grants' },
              ])
              yield* sql`RESET ROLE`
              yield* sql`REVOKE USAGE ON SCHEMA public FROM PUBLIC`
              yield* assertWriterSurface(sql)

              yield* sql`SET LOCAL ROLE bayn_research_writer`
              yield* assertWriterBehavior(sql, 'WRITER-POST-0234')
              return yield* Effect.fail(rollback)
            }),
          )
          .pipe(Effect.flip)
      }).pipe(Effect.provide(client)),
    )
    expect(result).toBe(rollback)
  }, 30_000)
})
