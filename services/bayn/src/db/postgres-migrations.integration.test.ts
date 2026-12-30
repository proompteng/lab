import { expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { PgClient, PgMigrator } from '@effect/sql-pg'
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Redacted, Schedule, Schema, Scope } from 'effect'
import { SqlClient } from 'effect/sql'

import { baynTestPostgresUrl } from '../test-environment.test-support'
import { resetPublicSchema } from '../testing/postgres-schema.test-support'
import { classifyMigrationFailure } from './migration-deadline'
import { PostgresClientLive } from './postgres-client'
import {
  MIGRATION_STARTUP_LOCK_KEY,
  MIGRATION_STARTUP_LOCK_NAMESPACE,
  runStartupMigrations,
} from './postgres-migrations'

const postgresTest = baynTestPostgresUrl === undefined ? test.skip : test

const fixtureUrl = () => {
  if (baynTestPostgresUrl === undefined) throw new Error('Missing isolated PostgreSQL fixture')
  const url = new URL(baynTestPostgresUrl)
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !url.pathname.endsWith('_test'))
    throw new Error('Migration startup tests require an isolated local _test database')
  return Redacted.make(url.toString())
}

const configFor = (url: Redacted.Redacted<string>) => ({
  postgres: { url, tls: false, caPath: '/unused' },
})

const CountRow = Schema.Tuple([Schema.Struct({ count: Schema.Int })])
const decodeCount = Schema.decodeUnknownEffect(CountRow)
const MigrationIds = Schema.Array(Schema.Struct({ migration_id: Schema.Int, name: Schema.String }))
const decodeMigrationIds = Schema.decodeUnknownEffect(MigrationIds)

const waitForZeroMigrationSessions = (sql: PgClient.PgClient) =>
  sql`
    SELECT count(*)::integer AS count FROM pg_stat_activity
    WHERE datname = current_database() AND application_name = 'bayn-migrations'
  `.pipe(
    Effect.flatMap(decodeCount),
    Effect.repeat({ while: ([row]) => row.count !== 0, schedule: Schedule.spaced('10 millis') }),
    Effect.timeout('2 seconds'),
  )

const assertNoLeakedStartupLocksOrSessions = (sql: PgClient.PgClient) =>
  Effect.gen(function* () {
    const [remaining] = yield* waitForZeroMigrationSessions(sql)
    expect(remaining.count).toBe(0)
    const [locks] = yield* sql`
      SELECT count(*)::integer AS count FROM pg_locks
      WHERE locktype = 'advisory'
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND objsubid = 2
        AND classid = (${MIGRATION_STARTUP_LOCK_NAMESPACE}::integer)::oid
        AND objid = (${MIGRATION_STARTUP_LOCK_KEY}::integer)::oid
    `.pipe(Effect.flatMap(decodeCount))
    expect(locks.count).toBe(0)
  })

const baseSchemaEffect = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`CREATE TABLE IF NOT EXISTS intents_fixture (id integer PRIMARY KEY)`
  yield* sql`CREATE TABLE IF NOT EXISTS accounting_fixture (id integer PRIMARY KEY)`
  yield* sql`CREATE TABLE IF NOT EXISTS effect_log (id serial PRIMARY KEY, note text NOT NULL)`
})

const makeLoader = (stepTwoName: string, stepTwo: Effect.Effect<void, unknown, SqlClient.SqlClient>) =>
  PgMigrator.fromRecord({
    '1_initial_schema': baseSchemaEffect,
    [`2_${stepTwoName}`]: stepTwo,
  })

const withAdmin = <A, E>(
  url: Redacted.Redacted<string>,
  effect: (
    sql: PgClient.PgClient,
  ) => Effect.Effect<A, E, PgClient.PgClient | Scope.Scope | Layer.Success<typeof NodeServices.layer>>,
) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    yield* resetPublicSchema(sql)
    return yield* effect(sql)
  }).pipe(
    Effect.scoped,
    Effect.provide(PostgresClientLive({ ...configFor(url), operationTimeoutMs: 30_000 })),
    Effect.provide(NodeServices.layer),
  )

postgresTest(
  'concurrent startup workers coordinate via advisory lease without duplicate execution during reconciliation waits',
  async () => {
    const url = fixtureUrl()
    const config = configFor(url)
    await Effect.runPromise(
      withAdmin(url, (sql) =>
        Effect.gen(function* () {
          yield* runStartupMigrations(config, {
            loader: PgMigrator.fromRecord({ '1_initial_schema': baseSchemaEffect }),
          })
          let gateOpen = false
          let stepTwoAttempts = 0
          const firstBlocked = yield* Deferred.make<void>()
          const loader = makeLoader(
            'gated_cutover',
            Effect.gen(function* () {
              stepTwoAttempts += 1
              const tx = yield* SqlClient.SqlClient
              if (!gateOpen) {
                yield* Deferred.succeed(firstBlocked, undefined)
                yield* tx`DO $$
                BEGIN
                  RAISE EXCEPTION 'stale reconciliation'
                    USING ERRCODE = '55000', DETAIL = 'BAYN_STALE_CUTOVER_RECONCILIATION';
                END $$`
              }
              yield* tx`INSERT INTO effect_log (note) VALUES ('committed')`
            }),
          )
          const options = {
            loader,
            operationTimeoutMs: 10_000,
            lockWaitChunkMs: 100,
            retryPolicy: { reconciliationRetryDelayMs: 150 },
          }
          const workerA = yield* Effect.forkChild(runStartupMigrations(config, options), { startImmediately: true })
          const workerB = yield* Effect.forkChild(runStartupMigrations(config, options), { startImmediately: true })
          yield* Deferred.await(firstBlocked)
          // Allow the follower to hit the lease and wait across chunks while the leader sleeps before retrying.
          yield* Effect.sleep('100 millis')
          expect(stepTwoAttempts).toBe(1)
          gateOpen = true
          yield* Effect.all([Fiber.join(workerA), Fiber.join(workerB)])
          expect(stepTwoAttempts).toBe(2)
          const [effects] = yield* sql`SELECT count(*)::integer AS count FROM effect_log`.pipe(
            Effect.flatMap(decodeCount),
          )
          expect(effects.count).toBe(1)
          const ids = yield* sql`SELECT migration_id, name FROM schema_migrations ORDER BY migration_id`.pipe(
            Effect.flatMap(decodeMigrationIds),
          )
          expect(ids).toEqual([
            { migration_id: 1, name: 'initial_schema' },
            { migration_id: 2, name: 'gated_cutover' },
          ])
          yield* assertNoLeakedStartupLocksOrSessions(sql)
        }),
      ),
    )
  },
  30_000,
)

postgresTest(
  'real PostgreSQL AB-BA deadlock rolls back cleanly and retries to a single commit',
  async () => {
    const url = fixtureUrl()
    const config = configFor(url)
    await Effect.runPromise(
      withAdmin(url, (sql) =>
        Effect.gen(function* () {
          yield* runStartupMigrations(config, {
            loader: PgMigrator.fromRecord({ '1_initial_schema': baseSchemaEffect }),
          })
          let attempts = 0
          const migrationStarted = yield* Deferred.make<void>()
          const releaseBlocker = yield* Deferred.make<void>()
          const blocker = yield* sql.reserve
          const blockerFiber = yield* Effect.gen(function* () {
            yield* blocker.executeUnprepared('BEGIN', [], undefined)
            yield* blocker.execute('SELECT 1 FROM accounting_fixture', [], undefined)
            yield* Deferred.await(migrationStarted)
            // Wait until migration holds AccessExclusiveLock on intents_fixture and waits on accounting_fixture.
            yield* sql`
              SELECT count(*)::integer AS count
              FROM pg_locks waiting
              JOIN pg_locks holding ON holding.relation = waiting.relation AND holding.granted AND holding.pid <> waiting.pid
              JOIN pg_class c ON c.oid = waiting.relation
              WHERE NOT waiting.granted AND waiting.mode = 'AccessExclusiveLock' AND c.relname = 'accounting_fixture'
            `.pipe(
              Effect.flatMap(decodeCount),
              Effect.repeat({ while: ([row]) => row.count === 0, schedule: Schedule.spaced('15 millis') }),
              Effect.timeout('5 seconds'),
            )
            // Acquire AccessShareLock on intents_fixture to close the exact AB-BA cycle observed on 2026-12-30.
            const reverse = yield* Effect.exit(blocker.execute('SELECT 1 FROM intents_fixture', [], undefined))
            if (Exit.isSuccess(reverse)) {
              yield* blocker.executeUnprepared('COMMIT', [], undefined)
            } else {
              yield* blocker.executeUnprepared('ROLLBACK', [], undefined).pipe(Effect.ignore)
            }
            yield* Deferred.succeed(releaseBlocker, undefined)
          }).pipe(Effect.forkChild({ startImmediately: true }))

          const loader = makeLoader(
            'ab_ba_cutover',
            Effect.gen(function* () {
              attempts += 1
              const tx = yield* SqlClient.SqlClient
              if (attempts === 1) yield* Deferred.succeed(migrationStarted, undefined)
              yield* tx`LOCK TABLE intents_fixture, accounting_fixture IN ACCESS EXCLUSIVE MODE`
              yield* tx`INSERT INTO effect_log (note) VALUES ('after-deadlock')`
            }),
          )

          yield* runStartupMigrations(config, {
            loader,
            operationTimeoutMs: 15_000,
            retryPolicy: { transactionConflictBaseDelayMs: 50, transactionConflictMaxDelayMs: 200 },
          })
          yield* Fiber.join(blockerFiber)
          expect(attempts).toBe(2)
          const [effects] = yield* sql`SELECT count(*)::integer AS count FROM effect_log`.pipe(
            Effect.flatMap(decodeCount),
          )
          expect(effects.count).toBe(1)
          const ids = yield* sql`SELECT migration_id, name FROM schema_migrations ORDER BY migration_id`.pipe(
            Effect.flatMap(decodeMigrationIds),
          )
          expect(ids).toEqual([
            { migration_id: 1, name: 'initial_schema' },
            { migration_id: 2, name: 'ab_ba_cutover' },
          ])
          yield* assertNoLeakedStartupLocksOrSessions(sql)
        }),
      ),
    )
  },
  30_000,
)

postgresTest(
  'real PostgreSQL lock_timeout retries transiently and fails fast when persistent',
  async () => {
    const url = fixtureUrl()
    const config = configFor(url)
    await Effect.runPromise(
      withAdmin(url, (sql) =>
        Effect.gen(function* () {
          yield* runStartupMigrations(config, {
            loader: PgMigrator.fromRecord({ '1_initial_schema': baseSchemaEffect }),
          })

          // Transient case: blocker holds ACCESS SHARE long enough to trigger attempt 1 lock_timeout, then releases.
          const holder = yield* sql.reserve
          let transientAttempts = 0
          const transientHit = yield* Deferred.make<void>()
          yield* holder.executeUnprepared('BEGIN', [], undefined)
          yield* holder.execute('SELECT 1 FROM intents_fixture', [], undefined)
          const releaseHolder = yield* Effect.gen(function* () {
            yield* Deferred.await(transientHit)
            yield* Effect.sleep('120 millis')
            yield* holder.executeUnprepared('COMMIT', [], undefined)
          }).pipe(Effect.forkChild({ startImmediately: true }))

          const transientLoader = makeLoader(
            'lock_timeout_cutover',
            Effect.gen(function* () {
              transientAttempts += 1
              const tx = yield* SqlClient.SqlClient
              yield* tx`SET LOCAL lock_timeout = '50ms'`
              if (transientAttempts === 1) yield* Deferred.succeed(transientHit, undefined)
              yield* tx`LOCK TABLE intents_fixture IN ACCESS EXCLUSIVE MODE`
              yield* tx`INSERT INTO effect_log (note) VALUES ('after-lock-timeout')`
            }),
          )
          yield* runStartupMigrations(config, {
            loader: transientLoader,
            operationTimeoutMs: 10_000,
            retryPolicy: { transactionConflictBaseDelayMs: 50, transactionConflictMaxDelayMs: 150 },
          })
          yield* Fiber.join(releaseHolder)
          expect(transientAttempts).toBeGreaterThanOrEqual(2)
          const [effects] = yield* sql`SELECT count(*)::integer AS count FROM effect_log`.pipe(
            Effect.flatMap(decodeCount),
          )
          expect(effects.count).toBe(1)

          // Persistent case: blocker holds ACCESS SHARE across all allowed conflict retries.
          const persistentHolder = yield* sql.reserve
          let persistentAttempts = 0
          yield* persistentHolder.executeUnprepared('BEGIN', [], undefined)
          yield* persistentHolder.execute('SELECT 1 FROM accounting_fixture', [], undefined)
          const persistentLoader = PgMigrator.fromRecord({
            '1_initial_schema': baseSchemaEffect,
            '2_lock_timeout_cutover': Effect.void,
            '3_persistent_lock_timeout': Effect.gen(function* () {
              persistentAttempts += 1
              const tx = yield* SqlClient.SqlClient
              yield* tx`SET LOCAL lock_timeout = '50ms'`
              yield* tx`LOCK TABLE accounting_fixture IN ACCESS EXCLUSIVE MODE`
              yield* tx`INSERT INTO effect_log (note) VALUES ('should-never-commit')`
            }),
          })
          const failed = yield* Effect.exit(
            runStartupMigrations(config, {
              loader: persistentLoader,
              operationTimeoutMs: 10_000,
              retryPolicy: {
                transactionConflictBaseDelayMs: 25,
                transactionConflictMaxDelayMs: 50,
                maxConsecutiveTransactionConflicts: 2,
              },
            }),
          )
          yield* persistentHolder.executeUnprepared('COMMIT', [], undefined)
          expect(persistentAttempts).toBe(3)
          expect(Exit.isFailure(failed)).toBe(true)
          if (Exit.isFailure(failed)) {
            const error = Cause.squash(failed.cause)
            expect(classifyMigrationFailure(error as Parameters<typeof classifyMigrationFailure>[0])).toMatchObject({
              kind: 'transaction-conflict',
              reason: 'LockTimeoutError',
              sqlState: '55P03',
            })
          }
          const [afterPersistent] = yield* sql`SELECT count(*)::integer AS count FROM effect_log`.pipe(
            Effect.flatMap(decodeCount),
          )
          expect(afterPersistent.count).toBe(1)
          const ids = yield* sql`SELECT migration_id, name FROM schema_migrations ORDER BY migration_id`.pipe(
            Effect.flatMap(decodeMigrationIds),
          )
          expect(ids.map((row) => row.migration_id)).toEqual([1, 2])
          yield* assertNoLeakedStartupLocksOrSessions(sql)
        }),
      ),
    )
  },
  30_000,
)

postgresTest(
  'non-transient SQL errors fail immediately on the first attempt with clean rollback',
  async () => {
    const url = fixtureUrl()
    const config = configFor(url)
    await Effect.runPromise(
      withAdmin(url, (sql) =>
        Effect.gen(function* () {
          yield* runStartupMigrations(config, {
            loader: PgMigrator.fromRecord({ '1_initial_schema': baseSchemaEffect }),
          })

          // Case 1: 55000 without BAYN_STALE_CUTOVER_RECONCILIATION detail.
          let preconditionAttempts = 0
          const preconditionFail = yield* Effect.exit(
            runStartupMigrations(config, {
              loader: makeLoader(
                'unsettled_precondition',
                Effect.gen(function* () {
                  preconditionAttempts += 1
                  const tx = yield* SqlClient.SqlClient
                  yield* tx`INSERT INTO effect_log (note) VALUES ('rolled-back-precondition')`
                  yield* tx`DO $$
                  BEGIN
                    RAISE EXCEPTION 'unsettled cutover precondition' USING ERRCODE = '55000';
                  END $$`
                }),
              ),
              operationTimeoutMs: 5_000,
            }),
          )
          expect(preconditionAttempts).toBe(1)
          expect(Exit.isFailure(preconditionFail)).toBe(true)

          // Case 2: SQL syntax error (42601).
          let syntaxAttempts = 0
          const syntaxFail = yield* Effect.exit(
            runStartupMigrations(config, {
              loader: makeLoader(
                'syntax_failure',
                Effect.gen(function* () {
                  syntaxAttempts += 1
                  const tx = yield* SqlClient.SqlClient
                  yield* tx`INSERT INTO effect_log (note) VALUES ('rolled-back-syntax')`
                  yield* tx.unsafe('SELECT FROM WHERE')
                }),
              ),
              operationTimeoutMs: 5_000,
            }),
          )
          expect(syntaxAttempts).toBe(1)
          expect(Exit.isFailure(syntaxFail)).toBe(true)

          const [effects] = yield* sql`SELECT count(*)::integer AS count FROM effect_log`.pipe(
            Effect.flatMap(decodeCount),
          )
          expect(effects.count).toBe(0)
          const ids = yield* sql`SELECT migration_id, name FROM schema_migrations ORDER BY migration_id`.pipe(
            Effect.flatMap(decodeMigrationIds),
          )
          expect(ids).toEqual([{ migration_id: 1, name: 'initial_schema' }])
          yield* assertNoLeakedStartupLocksOrSessions(sql)
        }),
      ),
    )
  },
  30_000,
)

postgresTest(
  'already-migrated fast path skips ACCESS EXCLUSIVE lock on schema_migrations',
  async () => {
    const url = fixtureUrl()
    const config = configFor(url)
    await Effect.runPromise(
      withAdmin(url, (sql) =>
        Effect.gen(function* () {
          const loader = PgMigrator.fromRecord({ '1_initial_schema': baseSchemaEffect })
          yield* runStartupMigrations(config, { loader })

          const reader = yield* sql.reserve
          yield* reader.executeUnprepared('BEGIN', [], undefined)
          yield* reader.execute('SELECT migration_id FROM schema_migrations', [], undefined)
          // Would block forever if runStartupMigrations acquired ACCESS EXCLUSIVE on schema_migrations.
          yield* runStartupMigrations(config, { loader, operationTimeoutMs: 2_000 })
          yield* reader.executeUnprepared('COMMIT', [], undefined)
          yield* assertNoLeakedStartupLocksOrSessions(sql)
        }),
      ),
    )
  },
  30_000,
)

postgresTest(
  'follower takes over promptly and commits once when leader fails or disconnects',
  async () => {
    const url = fixtureUrl()
    const config = configFor(url)
    await Effect.runPromise(
      withAdmin(url, (sql) =>
        Effect.gen(function* () {
          yield* runStartupMigrations(config, {
            loader: PgMigrator.fromRecord({ '1_initial_schema': baseSchemaEffect }),
          })
          const leaderEntered = yield* Deferred.make<void>()
          const loader = makeLoader(
            'handover_cutover',
            Effect.gen(function* () {
              const tx = yield* SqlClient.SqlClient
              if (!(yield* Deferred.isDone(leaderEntered))) {
                yield* Deferred.succeed(leaderEntered, undefined)
                return yield* Effect.never
              }
              yield* tx`INSERT INTO effect_log (note) VALUES ('follower-committed')`
            }),
          )
          const options = { loader, operationTimeoutMs: 10_000, lockWaitChunkMs: 100 }
          const leader = yield* Effect.forkChild(runStartupMigrations(config, options), { startImmediately: true })
          yield* Deferred.await(leaderEntered)
          const follower = yield* Effect.forkChild(runStartupMigrations(config, options), { startImmediately: true })
          yield* Effect.sleep('120 millis')
          yield* Fiber.interrupt(leader)
          yield* Fiber.join(follower)

          const [effects] = yield* sql`SELECT count(*)::integer AS count FROM effect_log`.pipe(
            Effect.flatMap(decodeCount),
          )
          expect(effects.count).toBe(1)
          const ids = yield* sql`SELECT migration_id, name FROM schema_migrations ORDER BY migration_id`.pipe(
            Effect.flatMap(decodeMigrationIds),
          )
          expect(ids).toEqual([
            { migration_id: 1, name: 'initial_schema' },
            { migration_id: 2, name: 'handover_cutover' },
          ])
          yield* assertNoLeakedStartupLocksOrSessions(sql)
        }),
      ),
    )
  },
  30_000,
)

postgresTest(
  'concurrent workers still fail closed at the bounded deadline when stale reconciliation never clears',
  async () => {
    const url = fixtureUrl()
    const config = configFor(url)
    await Effect.runPromise(
      withAdmin(url, (sql) =>
        Effect.gen(function* () {
          yield* runStartupMigrations(config, {
            loader: PgMigrator.fromRecord({ '1_initial_schema': baseSchemaEffect }),
          })
          const loader = makeLoader(
            'never_fresh',
            Effect.gen(function* () {
              const tx = yield* SqlClient.SqlClient
              yield* tx`DO $$
              BEGIN
                RAISE EXCEPTION 'stale reconciliation'
                  USING ERRCODE = '55000', DETAIL = 'BAYN_STALE_CUTOVER_RECONCILIATION';
              END $$`
            }),
          )
          const options = {
            loader,
            operationTimeoutMs: 500,
            lockWaitChunkMs: 100,
            retryPolicy: { reconciliationRetryDelayMs: 100 },
          }
          const [resA, resB] = yield* Effect.all(
            [Effect.exit(runStartupMigrations(config, options)), Effect.exit(runStartupMigrations(config, options))],
            { concurrency: 2 },
          )
          for (const res of [resA, resB]) {
            expect(Exit.isFailure(res)).toBe(true)
            if (Exit.isFailure(res)) {
              expect(Cause.squash(res.cause)).toMatchObject({
                failure: 'migration',
                operation: 'migrate',
                message: 'PostgreSQL migration timed out after 500ms',
              })
            }
          }
          const ids = yield* sql`SELECT migration_id, name FROM schema_migrations ORDER BY migration_id`.pipe(
            Effect.flatMap(decodeMigrationIds),
          )
          expect(ids).toEqual([{ migration_id: 1, name: 'initial_schema' }])
          yield* assertNoLeakedStartupLocksOrSessions(sql)
        }),
      ),
    )
  },
  30_000,
)
