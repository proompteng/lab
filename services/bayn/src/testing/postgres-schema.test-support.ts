import { PgClient, PgMigrator } from '@effect/sql-pg'
import { Effect } from 'effect'

import { migrationLoader } from '../db/migrations'
import { postgresMigrations } from '../db/postgres-migrations'

/** Drop and recreate the `public` schema on an existing PostgreSQL client. */
export const resetPublicSchema = (sql: PgClient.PgClient) =>
  Effect.gen(function* () {
    yield* sql`DROP SCHEMA public CASCADE`
    yield* sql`CREATE SCHEMA public`
  })

/** Drop and recreate the `public` schema using the `PgClient` service from context. */
export const resetPostgresPublicSchema = Effect.flatMap(PgClient.PgClient, resetPublicSchema)

/** Drop and recreate the `public` schema, then apply all PostgreSQL migrations. */
export const resetAndMigratePostgresSchema = Effect.gen(function* () {
  yield* resetPostgresPublicSchema
  yield* postgresMigrations
})

/** Apply PostgreSQL migrations matching `predicate` on the current schema without resetting. */
export const migratePostgresSchemaWhere = (predicate: (migrationId: number) => boolean) =>
  PgMigrator.run({
    loader: migrationLoader.pipe(Effect.map((rows) => rows.filter(([id]) => predicate(id)))),
    table: 'schema_migrations',
  })

/** Drop and recreate the `public` schema, then apply migrations matching `predicate`. */
export const resetAndMigratePostgresSchemaWhere = (predicate: (migrationId: number) => boolean) =>
  Effect.gen(function* () {
    yield* resetPostgresPublicSchema
    yield* migratePostgresSchemaWhere(predicate)
  })
