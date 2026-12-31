import { describe, expect, test } from 'bun:test'
import { PgClient } from '@effect/sql-pg'
import { Effect } from 'effect'
import { Reactivity } from 'effect/reactivity'
import type { Statement } from 'effect/sql/Statement'

import { makePostgresFixture } from '../testing/postgres-fixture.test-support'
import { makeResearchStore } from './store'

const makeMockPgClient = (onQuery: (sql: string) => ReadonlyArray<Record<string, unknown>>) =>
  Effect.gen(function* () {
    const client = yield* makePostgresFixture({
      acquirer: Effect.die('Synthetic research SQL must not connect to PostgreSQL'),
      compiler: PgClient.makeCompiler(undefined, false),
      spanAttributes: [],
    })
    return new Proxy(client, {
      apply(target, receiver, args) {
        const statement: Statement<Record<string, unknown>> = Reflect.apply(target, receiver, args)
        const [query] = statement.compile()
        return Effect.succeed(onQuery(query))
      },
    })
  })

describe('research inference store detoast avoidance', () => {
  test('pending, continuation, and coverage read stored scalar columns without detoasting payload jsonb', async () => {
    const queries: string[] = []
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* makeMockPgClient((query) => {
            queries.push(query)
            if (query.includes('AS "nextWakeAt"')) return [{ pending: false, nextWakeAt: null }]
            if (query.includes('AS unpriced')) {
              return [
                {
                  unpriced: 0,
                  unallocated: 0,
                  unsuccessful: 0,
                  verified: 1,
                  activeVerified: 1,
                  activePending: 0,
                  activeUnpriced: 0,
                  activeUnallocated: 0,
                  activeUnsuccessful: 0,
                  lastUnpriced: 0,
                  pending: 0,
                  lag: 0,
                  ambiguous: 0,
                },
              ]
            }
            return []
          })
          const store = makeResearchStore(sql)
          expect(yield* store.pending).toEqual([])
          expect(yield* store.continuation).toEqual({ pending: false, nextWakeAt: null })
          const cov = yield* store.coverage
          expect(cov.verified).toBe(1)
        }),
      ).pipe(Effect.provide(Reactivity.layer)),
    )
    expect(queries).toHaveLength(3)
    for (const query of queries) {
      expect(query).not.toContain("payload->>'costPicoUsd'")
      expect(query).not.toContain("payload->>'schemaVersion'")
      expect(query).not.toContain("payload->>'outcome'")
      expect(query).not.toContain("payload->>'costBasis'")
      expect(query).toContain('has_cost_pico_usd')
    }
    expect(queries[2]).toContain('schema_version')
    expect(queries[2]).toContain('outcome')
    expect(queries[2]).toContain('run.has_cost_basis')
  })
})
