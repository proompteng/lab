import { NodeServices } from '@effect/platform-node'
import { PgClient, PgMigrator } from '@effect/sql-pg'
import { Effect, Layer, ManagedRuntime, Redacted } from 'effect'

import { migrationLoader } from '../db/migrations'
import { postgresMigrations } from '../db/postgres-migrations'

export type PostgresTestDatabase = {
  readonly url: string
  readonly clone: () => Promise<PostgresTestDatabase>
  readonly dispose: () => Promise<void>
}

export type PostgresTestTemplate = {
  readonly clone: () => Promise<PostgresTestDatabase>
  readonly dispose: () => Promise<void>
}

export type PostgresMigrationLadder = {
  readonly cloneThrough: (maxMigrationId: number) => Promise<PostgresTestDatabase>
  readonly dispose: () => Promise<void>
}

const shardTemplatePattern = /^bayn_shard_template_[a-f0-9]{32}_test$/

const validateLocalTestUrl = (testUrl: string): URL => {
  const url = new URL(testUrl)
  if (
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    !url.pathname.endsWith('_test') ||
    url.searchParams.has('host') ||
    url.searchParams.has('dbname')
  )
    throw new Error('Database clones require a local PostgreSQL _test database')
  return url
}

const readShardTemplate = (): string | undefined => {
  const value = process.env['BAYN_TEST_POSTGRES_MIGRATED_TEMPLATE']
  if (value === undefined || value === '') return undefined
  if (!shardTemplatePattern.test(value)) throw new Error('Invalid PostgreSQL shard template database name')
  return value
}

const makeDatabaseUrl = (base: URL, name: string): string => {
  const clone = new URL(base)
  clone.pathname = `/${name}`
  return clone.toString()
}

const runMigrationsThrough = (databaseUrl: string, maxMigrationId: number, minExclusive = -Infinity) => {
  const runtime = ManagedRuntime.make(
    PgClient.layer({ url: Redacted.make(databaseUrl), maxConnections: 1 }).pipe(Layer.provideMerge(NodeServices.layer)),
  )
  return runtime
    .runPromise(
      PgMigrator.run({
        loader: migrationLoader.pipe(
          Effect.map((rows) => rows.filter(([id]) => id > minExclusive && id <= maxMigrationId)),
        ),
        table: 'schema_migrations',
      }),
    )
    .finally(() => runtime.dispose())
}

const runFullMigrations = (databaseUrl: string) => {
  const runtime = ManagedRuntime.make(
    PgClient.layer({ url: Redacted.make(databaseUrl), maxConnections: 1 }).pipe(Layer.provideMerge(NodeServices.layer)),
  )
  return runtime.runPromise(postgresMigrations).finally(() => runtime.dispose())
}

export const selectMigrationCheckpoints = (targetMaxIds: readonly number[], stride = 12): readonly number[] => {
  if (targetMaxIds.length === 0) return []
  const normalizedStride = Math.max(1, Math.trunc(stride))
  const counts = new Map<number, number>()
  for (const id of targetMaxIds) {
    counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  const sortedIds = [...counts.keys()].sort((left, right) => left - right)
  const checkpoints: number[] = []
  let lastCheckpoint: number | undefined
  for (const id of sortedIds) {
    const count = counts.get(id) ?? 0
    if (lastCheckpoint === undefined || count >= 3 || id - lastCheckpoint >= normalizedStride) {
      checkpoints.push(id)
      lastCheckpoint = id
    }
  }
  return checkpoints
}

export const prepareClonedPostgres = async (
  testUrl: string,
  initialize: (url: string) => Promise<unknown>,
  sourceTemplate = 'template0',
): Promise<PostgresTestTemplate> => {
  const url = validateLocalTestUrl(testUrl)
  const prefix = `bayn_${crypto.randomUUID().replaceAll('-', '')}`
  const template = `${prefix}_template_test`
  const admin = ManagedRuntime.make(PgClient.layer({ url: Redacted.make(testUrl), maxConnections: 1 }))
  const create = (name: string, source: string) =>
    admin.runPromise(
      Effect.flatMap(PgClient.PgClient, (sql) => sql`CREATE DATABASE ${sql(name)} TEMPLATE ${sql(source)}`),
    )
  const drop = (name: string) =>
    admin.runPromise(
      Effect.flatMap(PgClient.PgClient, (sql) => sql`DROP DATABASE IF EXISTS ${sql(name)} WITH (FORCE)`).pipe(
        Effect.asVoid,
      ),
    )
  const dispose = async () => {
    try {
      await drop(template)
    } finally {
      await admin.dispose()
    }
  }

  try {
    await create(template, sourceTemplate)
    // PostgreSQL can clone the database after the initializer closes its pool.
    await initialize(makeDatabaseUrl(url, template))
  } catch (error) {
    try {
      await dispose()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Failed to initialize and remove PostgreSQL test template')
    }
    throw error
  }
  let next = 0
  const clone = async (source: string): Promise<PostgresTestDatabase> => {
    const database = `${prefix}_${next++}_test`
    await create(database, source)
    return {
      url: makeDatabaseUrl(url, database),
      clone: () => clone(database),
      dispose: () => drop(database),
    }
  }
  return {
    clone: () => clone(template),
    dispose,
  }
}

export const prepareMigratedPostgres = async (
  testUrl: string,
  initialize?: (url: string) => Promise<unknown>,
): Promise<PostgresTestTemplate> => {
  const url = validateLocalTestUrl(testUrl)
  const shardTemplate = readShardTemplate()
  if (shardTemplate !== undefined) {
    if (initialize !== undefined) {
      return prepareClonedPostgres(testUrl, initialize, shardTemplate)
    }
    const prefix = `bayn_${crypto.randomUUID().replaceAll('-', '')}`
    const admin = ManagedRuntime.make(PgClient.layer({ url: Redacted.make(testUrl), maxConnections: 1 }))
    const create = (name: string, source: string) =>
      admin.runPromise(
        Effect.flatMap(PgClient.PgClient, (sql) => sql`CREATE DATABASE ${sql(name)} TEMPLATE ${sql(source)}`),
      )
    const drop = (name: string) =>
      admin.runPromise(
        Effect.flatMap(PgClient.PgClient, (sql) => sql`DROP DATABASE IF EXISTS ${sql(name)} WITH (FORCE)`).pipe(
          Effect.asVoid,
        ),
      )
    let next = 0
    const clone = async (source: string): Promise<PostgresTestDatabase> => {
      const database = `${prefix}_${next++}_test`
      await create(database, source)
      return {
        url: makeDatabaseUrl(url, database),
        clone: () => clone(database),
        dispose: () => drop(database),
      }
    }
    return {
      clone: () => clone(shardTemplate),
      dispose: () => admin.dispose(),
    }
  }

  return prepareClonedPostgres(testUrl, async (templateUrl) => {
    await runFullMigrations(templateUrl)
    if (initialize !== undefined) await initialize(templateUrl)
  })
}

export const prepareMigrationLadder = async (
  testUrl: string,
  targetMaxIds: readonly number[],
  stride = 12,
): Promise<PostgresMigrationLadder> => {
  const url = validateLocalTestUrl(testUrl)
  const prefix = `bayn_${crypto.randomUUID().replaceAll('-', '')}`
  const admin = ManagedRuntime.make(PgClient.layer({ url: Redacted.make(testUrl), maxConnections: 1 }))
  const create = (name: string, source: string) =>
    admin.runPromise(
      Effect.flatMap(PgClient.PgClient, (sql) => sql`CREATE DATABASE ${sql(name)} TEMPLATE ${sql(source)}`),
    )
  const drop = (name: string) =>
    admin.runPromise(
      Effect.flatMap(PgClient.PgClient, (sql) => sql`DROP DATABASE IF EXISTS ${sql(name)} WITH (FORCE)`).pipe(
        Effect.asVoid,
      ),
    )

  const checkpoints = selectMigrationCheckpoints(targetMaxIds, stride)
  const built: Array<{ readonly maxId: number; readonly database: string }> = []
  const dispose = async () => {
    try {
      for (const entry of built.toReversed()) {
        await drop(entry.database)
      }
    } finally {
      await admin.dispose()
    }
  }

  try {
    let previousMax = -Infinity
    let previousDatabase = 'template0'
    for (const checkpoint of checkpoints) {
      const database = `${prefix}_cp_${checkpoint}_test`
      await create(database, previousDatabase)
      built.push({ maxId: checkpoint, database })
      await runMigrationsThrough(makeDatabaseUrl(url, database), checkpoint, previousMax)
      previousMax = checkpoint
      previousDatabase = database
    }
  } catch (error) {
    try {
      await dispose()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Failed to build and remove PostgreSQL migration ladder')
    }
    throw error
  }

  let next = 0
  const cloneFrom = async (source: string): Promise<PostgresTestDatabase> => {
    const database = `${prefix}_${next++}_test`
    await create(database, source)
    return {
      url: makeDatabaseUrl(url, database),
      clone: () => cloneFrom(database),
      dispose: () => drop(database),
    }
  }

  return {
    cloneThrough: async (maxMigrationId: number): Promise<PostgresTestDatabase> => {
      let base: { readonly maxId: number; readonly database: string } | undefined
      for (const entry of built) {
        if (entry.maxId <= maxMigrationId) base = entry
        else break
      }
      const database = await cloneFrom(base?.database ?? 'template0')
      if (base === undefined || base.maxId < maxMigrationId) {
        try {
          await runMigrationsThrough(database.url, maxMigrationId, base?.maxId ?? -Infinity)
        } catch (error) {
          await database.dispose()
          throw error
        }
      }
      return database
    },
    dispose,
  }
}
