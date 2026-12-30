import { PgClient } from '@effect/sql-pg'
import { describe, expect, test } from 'bun:test'
import { Effect } from 'effect'

import { postgresQueryFixture } from './postgres-fixture.test-support'
import { resetPostgresPublicSchema, resetPublicSchema } from './postgres-schema.test-support'

describe('postgres-schema test support', () => {
  test('resetPublicSchema drops and recreates the public schema in order', async () => {
    const queries: string[] = []
    const sql = postgresQueryFixture((strings) => {
      queries.push(strings.join(''))
      return Effect.succeed([])
    })

    await Effect.runPromise(resetPublicSchema(sql))

    expect(queries).toEqual(['DROP SCHEMA public CASCADE', 'CREATE SCHEMA public'])
  })

  test('resetPostgresPublicSchema resolves PgClient from context', async () => {
    const queries: string[] = []
    const sql = postgresQueryFixture((strings) => {
      queries.push(strings.join(''))
      return Effect.succeed([])
    })

    await Effect.runPromise(resetPostgresPublicSchema.pipe(Effect.provideService(PgClient.PgClient, sql)))

    expect(queries).toEqual(['DROP SCHEMA public CASCADE', 'CREATE SCHEMA public'])
  })
})
