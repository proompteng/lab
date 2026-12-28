import { PgClient } from '@effect/sql-pg'
import { Cause, Effect, Exit, ManagedRuntime, Redacted } from 'effect'

export type PostgresTestDatabase = {
  readonly url: string
  readonly clone: () => Promise<PostgresTestDatabase>
  readonly dispose: () => Promise<void>
}

export type PostgresTestTemplate = {
  readonly clone: () => Promise<PostgresTestDatabase>
  readonly dispose: () => Promise<void>
}

// The CI worker removes all databases under the file prefix even when Bun cannot run afterAll.
// Match its 14-hex suffix to keep the complete name under PostgreSQL's 63-byte identifier limit.
export const postgresCloneName = (parent: URL): string => {
  const prefix = /^\/(bayn_file_[a-f0-9]{32}_)[a-f0-9]{14}_test$/.exec(parent.pathname)?.[1]
  const id = crypto.randomUUID().replaceAll('-', '')
  return prefix === undefined ? `bayn_${id}_test` : `${prefix}${id.slice(0, 14)}_test`
}

export const prepareClonedPostgres = async (
  testUrl: string,
  initialize: (url: string) => Promise<unknown>,
): Promise<PostgresTestTemplate> => {
  const url = new URL(testUrl)
  if (
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    !url.pathname.endsWith('_test') ||
    url.searchParams.has('host') ||
    url.searchParams.has('dbname')
  )
    throw new Error('Database clones require a local PostgreSQL _test database')

  const template = postgresCloneName(url)
  const admin = ManagedRuntime.make(PgClient.layer({ url: Redacted.make(testUrl), maxConnections: 1 }))
  const databaseUrl = (name: string) => {
    const clone = new URL(url)
    clone.pathname = `/${name}`
    return clone.toString()
  }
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
    await create(template, 'template0')
    // PostgreSQL can clone the database after the initializer closes its pool.
    await initialize(databaseUrl(template))
  } catch (error) {
    try {
      await dispose()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Failed to initialize and remove PostgreSQL test template')
    }
    throw error
  }
  const clone = async (source: string): Promise<PostgresTestDatabase> => {
    const database = postgresCloneName(url)
    await create(database, source)
    return {
      url: databaseUrl(database),
      clone: () => clone(database),
      dispose: () => drop(database),
    }
  }
  return {
    clone: () => clone(template),
    dispose,
  }
}

export const withPostgresClone = <A, E>(
  template: Promise<PostgresTestTemplate>,
  use: (url: string) => Effect.Effect<A, E>,
) =>
  Effect.acquireUseRelease(
    Effect.promise(async () => (await template).clone()),
    ({ url }) => use(url),
    (database) => Effect.promise(database.dispose),
  )

export const runPostgresTest = async <E>(
  onTestFinished: (cleanup: () => Promise<void>, timeout: number) => void,
  program: Effect.Effect<void, E>,
) => {
  const controller = new AbortController()
  const completed = Effect.runPromiseExit(program, { signal: controller.signal })
  // Bun stops awaiting the body on timeout. Wait for acquisition and teardown before the next test.
  let settled = false
  onTestFinished(async () => {
    if (settled) return
    controller.abort()
    const result = await completed
    if (Exit.isFailure(result) && !Cause.hasInterruptsOnly(result.cause)) throw Cause.squash(result.cause)
  }, 30_000)
  const result = await completed
  settled = true
  if (!controller.signal.aborted && Exit.isFailure(result)) throw Cause.squash(result.cause)
}
