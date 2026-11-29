import { describe, expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Effect, Layer, Redacted } from 'effect'

import researchWriterRole from '../../migrations/0234_research_writer_role'
import { localPostgresTestUrl } from '@/tools/ci/postgres-test-databases'
import { baynTestPostgresUrl } from '../test-environment.test-support'
import { postgresMigrations } from './postgres-migrations'

const integration = baynTestPostgresUrl === undefined ? describe.skip : describe

integration('Bayn research writer role', () => {
  test('can upsert and read research but cannot otherwise mutate it or access trading data', async () => {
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
              yield* researchWriterRole
              yield* sql`SET LOCAL ROLE bayn_research_writer`

              const upsert = (notes: string) =>
                sql`SELECT public.upsert_research_experiment(
                  'WRITER-TEST', '2026-11-29'::date, 'Writer permission fixture', ARRAY['SPY'], 'cpu',
                  0.1, 0.9, NULL, NULL, 'NO_PROMOTION', '{"5bp":{"sharpe":1.25}}'::jsonb,
                  NULL, ${'a'.repeat(64)}, ${'b'.repeat(40)}, ${notes}
                )`
              yield* upsert('initial')
              yield* upsert('revised')
              expect(
                yield* sql`SELECT experiment_id, notes FROM public.research_experiments WHERE experiment_id = 'WRITER-TEST'`,
              ).toEqual([{ experiment_id: 'WRITER-TEST', notes: 'revised' }])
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
                sql`DELETE FROM public.research_experiments WHERE false`,
                sql`TRUNCATE public.research_experiments`,
                sql`DROP TABLE public.research_experiments`,
                sql`CREATE TABLE public.writer_ddl_test (id integer)`,
                sql`UPDATE public.research_experiments SET notes = NULL WHERE false`,
                sql`SELECT 1 FROM public.orders LIMIT 0`,
                sql`SELECT 1 FROM public.positions LIMIT 0`,
                sql`SELECT 1 FROM public.live_capital_grants LIMIT 0`,
                sql`INSERT INTO public.fills DEFAULT VALUES`,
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
              return yield* Effect.fail(rollback)
            }),
          )
          .pipe(Effect.flip)
      }).pipe(Effect.provide(client)),
    )
    expect(result).toBe(rollback)
  }, 30_000)
})
