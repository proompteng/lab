import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { SQL } from 'bun'
import { Layer, ManagedRuntime, Redacted } from 'effect'

import { postgresMigrations } from '../../src/db/postgres-migrations'

export const localPostgresTestUrl = (value: string | undefined): URL => {
  if (value === undefined) throw new Error('Missing isolated PostgreSQL shard database')

  const url = new URL(value)
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    !url.pathname.endsWith('_test') ||
    url.searchParams.has('host') ||
    url.searchParams.has('dbname')
  ) {
    throw new Error('PostgreSQL file isolation requires a local _test database')
  }
  return url
}

export const postgresFilePrefix = (value: string | undefined): string => {
  if (value === undefined || !/^bayn_file_[a-f0-9]{32}_$/.test(value))
    throw new Error('Missing PostgreSQL test run prefix')
  return value
}

const shardTemplatePattern = /^bayn_shard_template_[a-f0-9]{32}_test$/
const safeTestDatabasePattern = /^bayn_[a-z0-9_]+_test$/

export const postgresShardTemplateName = (value: string | undefined): string | undefined => {
  if (value === undefined || value === '') return undefined
  if (!shardTemplatePattern.test(value)) throw new Error('Invalid PostgreSQL shard template database name')
  return value
}

export const dropPostgresDatabase = async (url: URL, database: string): Promise<void> => {
  if (!safeTestDatabasePattern.test(database)) throw new Error('Refusing to drop unexpected PostgreSQL test database')
  const admin = new SQL({ url: url.toString(), max: 1 })
  try {
    await admin`DROP DATABASE IF EXISTS ${admin(database)} WITH (FORCE)`
  } finally {
    await admin.close()
  }
}

export const createMigratedPostgresTemplate = async (url: URL): Promise<string> => {
  const database = `bayn_shard_template_${crypto.randomUUID().replaceAll('-', '')}_test`
  const admin = new SQL({ url: url.toString(), max: 1 })
  try {
    await admin`CREATE DATABASE ${admin(database)} TEMPLATE template0`
    const templateUrl = new URL(url)
    templateUrl.pathname = `/${database}`
    const migrator = ManagedRuntime.make(
      PgClient.layer({ url: Redacted.make(templateUrl.toString()), maxConnections: 1 }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    )
    try {
      await migrator.runPromise(postgresMigrations)
    } finally {
      await migrator.dispose()
    }
    return database
  } catch (error) {
    try {
      await admin`DROP DATABASE IF EXISTS ${admin(database)} WITH (FORCE)`
    } catch (cleanupError) {
      throw new Error(`Failed to initialize and remove PostgreSQL shard template: ${String(error)}`, {
        cause: cleanupError,
      })
    }
    throw error
  } finally {
    await admin.close()
  }
}

export const removePostgresTestDatabases = async (url: URL, prefix: string): Promise<void> => {
  const runPrefix = postgresFilePrefix(prefix)
  const admin = new SQL({ url: url.toString(), max: 1 })
  try {
    const databases = await admin<readonly { readonly datname: string }[]>`
      SELECT datname FROM pg_database WHERE starts_with(datname, ${runPrefix})
    `
    for (const { datname } of databases) await admin`DROP DATABASE IF EXISTS ${admin(datname)} WITH (FORCE)`
  } finally {
    await admin.close()
  }
}
