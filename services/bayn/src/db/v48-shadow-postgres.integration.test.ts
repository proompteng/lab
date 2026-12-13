import { expect, test } from 'bun:test'
import { PgClient } from '@effect/sql-pg'
import { Effect, Result } from 'effect'

import { JevClient, JevError } from '../jev/client'
import { JevFailure } from '../jev/contract'
import { makeV48ShadowRuntime } from '../jev/runtime'
import { v48Failure } from '../jev/v48-source'
import { atCut, clientFor, completedHalf, feedFor, holdingCut, priorSource, v48Cut } from '../jev/v48.test-support'
import { describeNativeJevPostgres } from './jev-native-postgres.test-support'
import { postgresMigrations } from './postgres-migrations'
import { makeV48ShadowStore } from './v48-shadow-postgres'

const authority = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient
  return yield* sql`SELECT s.maximum, s.effective, g.strategy_parameter_schema_version, s.kill_state,
    to_jsonb(s)::text AS state, to_jsonb(g)::text AS generation
    FROM authority_state s JOIN authority_generations g USING (generation_hash)`
})
const neverDispatch = () => {
  throw new Error('Unexpected second dispatch')
}

describeNativeJevPostgres(
  (postgres) => {
    test('0247 runs without acquiring even a read lock on v47 PAPER authority and leaves the exact row unchanged', async () => {
      const before = await postgres.runtime.runPromise(authority)
      expect(before).toEqual([
        expect.objectContaining({
          maximum: 'PAPER',
          effective: 'PAPER',
          kill_state: 'CLEAR',
          strategy_parameter_schema_version: 'bayn.jev.protocol.v47',
        }),
      ])
      const challenger = postgres.makeAdditionalRuntime()
      try {
        await postgres.runtime.runPromise(
          Effect.gen(function* () {
            const sql = yield* PgClient.PgClient
            yield* sql.withTransaction(
              Effect.gen(function* () {
                // A conflicting table lock in this disposable clone catches SELECT as well as UPDATE.
                yield* sql`LOCK TABLE authority_state, authority_generations IN ACCESS EXCLUSIVE MODE`
                yield* Effect.promise(() => challenger.runPromise(postgresMigrations))
              }),
            )
          }),
        )
      } finally {
        await challenger.dispose()
      }
      expect(await postgres.runtime.runPromise(authority)).toEqual(before)
    })

    test('prior-only reference settlement, one durable batch, cold retained replay and BE30 lineage share no funded journal', async () => {
      const before = await postgres.runtime.runPromise(authority)
      const cut = { ...v48Cut(), chartSymbol: 'AMD' }
      const day = cut.source.calendar.date
      let calls = 0
      const client = clientFor(cut)
      const original = await postgres.runtime.runPromise(
        Effect.gen(function* () {
          yield* postgresMigrations
          const sql = yield* PgClient.PgClient
          const runtime = yield* makeV48ShadowRuntime
          for (let i = 0; i < 40; i++) {
            const source = priorSource(i)
            const settled = yield* runtime.settle(source)
            expect(settled.returns).toHaveLength(4)
            if (i === 0) {
              expect(yield* runtime.settle(source)).toEqual(settled)
              const conflict = { ...source, previousClose: { ...source.previousClose, AMD: 99 } }
              expect(Result.isFailure(yield* Effect.result(runtime.settle(conflict)))).toBe(true)
            }
          }
          const store = yield* makeV48ShadowStore
          const second = priorSource(1).calendar
          expect(yield* store.prior(second.date, second.regularOpenAt)).toHaveLength(1)
          const run = runtime.run(cut, feedFor(cut)).pipe(
            Effect.provideService(JevClient, {
              evaluate: (input) => {
                calls++
                return client.evaluate(input)
              },
            }),
          )
          const first = yield* atCut(cut.source.observedAt, run)
          expect(first.replayed).toBe(false)
          expect(first.decision.status).toBe('admitted')
          const evidence = yield* store.read(day, 14)
          expect(evidence.history).toHaveLength(40)
          expect(evidence.document).toMatchObject({
            batch: { requestHash: first.decision.outcome.jev!.inference!.requestHash },
          })
          expect(evidence.decision).toEqual(first.decision)
          expect(yield* sql`SELECT document FROM v48_shadow_inferences`).toEqual([
            { document: first.decision.outcome.jev!.inference },
          ])
          expect(yield* atCut(cut.source.observedAt, run)).toEqual({ ...first, replayed: true })
          expect(calls).toBe(1)
          const [journals] = yield* sql`SELECT
            (SELECT count(*)::int FROM v48_shadow_cuts) AS cuts,
            (SELECT count(*)::int FROM v48_shadow_decisions) AS decisions,
            (SELECT count(*)::int FROM jev_evaluation_requests) AS requests,
            (SELECT count(*)::int FROM intents) AS intents`
          expect(journals).toEqual({ cuts: 1, decisions: 1, requests: 0, intents: 0 })
          return first
        }),
      )
      await postgres.restartRuntime()
      await postgres.runtime.runPromise(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const runtime = yield* makeV48ShadowRuntime
          expect(yield* runtime.replay(day, 14)).toEqual(original.decision)
          const next = holdingCut()
          const changed = {
            ...next,
            source: {
              ...next.source,
              one: { ...next.source.one, SPY: next.source.one['SPY']!.map((bar, i) => (i === 0 ? null : bar)) },
            },
          }
          const run = (input: typeof next) =>
            atCut(
              input.source.observedAt,
              runtime.run(input, feedFor(input)).pipe(Effect.provideService(JevClient, { evaluate: neverDispatch })),
            )
          expect(Result.isFailure(yield* Effect.result(run(changed)))).toBe(true)
          const replacement = yield* run(next)
          expect(replacement.decision.management[0]).toMatchObject({ action: 'replace', keepExistingStopActive: true })
          expect(yield* runtime.replay(day, 16)).toEqual(replacement.decision)
          const unconfirmed = yield* run(holdingCut(17))
          expect(unconfirmed.decision.management[0]).toMatchObject({ action: 'reconcile' })
          expect(yield* runtime.replay(day, 17)).toEqual(unconfirmed.decision)
          expect(yield* sql`SELECT slot FROM v48_shadow_be30`).toEqual([{ slot: 2 }])
          const source = completedHalf()
          const revised = {
            ...source,
            one: { ...source.one, SPY: source.one['SPY']!.map((bar, i) => (i === 0 ? null : bar)) },
          }
          expect(Result.isFailure(yield* Effect.result(runtime.settle(revised)))).toBe(true)
          const daily = yield* runtime.settle(source)
          expect(daily.returns.some((value) => value !== 0)).toBe(true)
          expect(yield* runtime.replay(day, 14)).toEqual(original.decision)
          expect(Result.isFailure(yield* Effect.result(run(holdingCut(18))))).toBe(true)

          for (const name of [
            'v48_shadow_history',
            'v48_shadow_cuts',
            'v48_shadow_inferences',
            'v48_shadow_decisions',
            'v48_shadow_be30',
          ]) {
            expect(Result.isFailure(yield* Effect.result(sql`DELETE FROM ${sql(name)}`))).toBe(true)
          }
        }),
      )
      expect(await postgres.runtime.runPromise(authority)).toEqual(before)
    }, 60000)

    test('a lost IEX connection after inference retains the typed receipt without redispatch or targets', async () => {
      const cut = v48Cut(5, 9)
      let calls = 0
      await postgres.runtime.runPromise(
        Effect.gen(function* () {
          yield* postgresMigrations
          const sql = yield* PgClient.PgClient
          const runtime = yield* makeV48ShadowRuntime
          for (let i = 0; i < 14; i++) yield* runtime.settle(priorSource(i))
          const loss = () => Effect.fail(v48Failure('Feed disconnected'))
          const run = atCut(
            cut.source.observedAt,
            runtime.run(cut, { change: loss, readOpen: loss }).pipe(
              Effect.provideService(JevClient, {
                evaluate: (input) => {
                  calls++
                  return clientFor(cut).evaluate(input)
                },
              }),
            ),
          )
          const result = yield* Effect.result(run)
          expect(result).toMatchObject({ _tag: 'Failure', failure: { message: 'Feed disconnected' } })
          expect(Result.isFailure(yield* Effect.result(run))).toBe(true)
          expect(calls).toBe(1)
          expect(
            yield* sql`SELECT i.document->>'requestHash' AS request, c.document->'batch'->>'requestHash' AS reservation
          FROM v48_shadow_inferences i JOIN v48_shadow_cuts c USING(cut_hash)`,
          ).toEqual([
            { request: expect.stringMatching(/^[a-f0-9]{64}$/), reservation: expect.stringMatching(/^[a-f0-9]{64}$/) },
          ])
          expect(
            yield* sql`SELECT 1 FROM v48_shadow_inferences i JOIN v48_shadow_cuts c USING(cut_hash)
          WHERE i.document->>'requestHash' = c.document->'batch'->>'requestHash'`,
          ).toHaveLength(1)
          expect(yield* sql`SELECT 1 FROM v48_shadow_decisions`).toHaveLength(0)
          expect(yield* sql`SELECT 1 FROM intents`).toHaveLength(0)
        }),
      )
    }, 30000)
    test('a failed single dispatch leaves an immutable reservation, never a retry or fabricated decision', async () => {
      const cut = v48Cut(5, 9)
      let attempts = 0
      await postgres.runtime.runPromise(
        Effect.gen(function* () {
          yield* postgresMigrations
          const runtime = yield* makeV48ShadowRuntime
          // A gap or breakout needs at least fourteen complete prior opening sessions.
          for (let i = 0; i < 14; i++) yield* runtime.settle(priorSource(i))
          const run = atCut(
            cut.source.observedAt,
            runtime.run(cut, feedFor(cut)).pipe(
              Effect.provideService(JevClient, {
                evaluate: () => {
                  attempts++
                  return Effect.fail(
                    new JevError({ message: 'fixture contract violation', failure: JevFailure.Response }),
                  )
                },
              }),
            ),
          )
          const results = yield* Effect.all([Effect.result(run), Effect.result(run)], { concurrency: 2 })
          expect(results.every(Result.isFailure)).toBe(true)
          expect(attempts).toBe(1)
          const sql = yield* PgClient.PgClient
          expect(yield* sql`SELECT decision_minute FROM v48_shadow_cuts`).toEqual([{ decision_minute: 5 }])
          expect(yield* sql`SELECT decision_hash FROM v48_shadow_decisions`).toHaveLength(0)
        }),
      )
    }, 30000)
  },
  true,
  246,
)
