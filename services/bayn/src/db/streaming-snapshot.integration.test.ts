import { TestClock } from 'effect/testing'
import { OperationDeadlineClock } from '../operation-timeout'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Clock, Context, Deferred, Effect, Exit, Fiber, Layer, ManagedRuntime, Redacted } from 'effect'
import { baynTestPostgresUrl } from '../test-environment.test-support'
import { PostgresClientLive } from './postgres-client'
import { streamingFixture, streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { recoverStreamingSnapshotReference, streamingSnapshotReference } from '../market-data/streaming/reference'
import { StreamingIntradayMarketDataLive } from '../market-data/streaming/service'
import { KafkaMarketProjection } from '../market-data/streaming/kafka'
import { IntradayCandidateEvidencePolicy, IntradayMarketData } from '../market-data/intraday/model'
import { simulationFixture } from '../testing/simulated-streaming-fixture'
import { prepareFreshReplayDatabase } from '../intraday-replay/backtest'
import { makeSimulatedMarketData } from '../market-data/streaming/simulation-service'
import { loadIntradaySnapshot } from '../observe-composition/intraday-market-data'
import originalSimulationTable from '../../migrations/0068_simulated_snapshot_references'
import mixedMarketReplayMigration from '../../migrations/0120_mixed_market_replay'
import { canonicalHashV1Result } from '../hash'
import { resetPublicSchema } from '../testing/postgres-schema.test-support'
import { prepareMigratedPostgres, type PostgresTestTemplate } from '../testing/postgres-template.test-support'

const testUrl = baynTestPostgresUrl ?? 'postgresql://bayn@127.0.0.1:55439/bayn_streaming_test'
const describePostgres = baynTestPostgresUrl === undefined ? describe.skip : describe
const makePostgres = (url: string) =>
  PostgresClientLive({
    operationTimeoutMs: 5000,
    postgres: { url: Redacted.make(url), tls: false, caPath: '/unused' },
  })
const makeRuntime = (url = testUrl) =>
  ManagedRuntime.make(makePostgres(url).pipe(Layer.provideMerge(NodeServices.layer)))
const fixture = streamingFixture()
const insert = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient
  const reference = streamingSnapshotReference(fixture.snapshot)
  const manifest = reference.manifest
  yield* sql`INSERT INTO streaming_snapshot_references (snapshot_id,schema_version,content_hash,observed_at,manifest)
    VALUES (${manifest.snapshotId},${reference.schemaVersion},${manifest.contentHash},${manifest.observedAt}::timestamptz,${sql.json(manifest)})`
})

describePostgres('PostgreSQL streaming decision source evidence', () => {
  let runtime: ReturnType<typeof makeRuntime>
  let template: PostgresTestTemplate
  beforeAll(async () => {
    const parsed = new URL(testUrl)
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) || !parsed.pathname.endsWith('_test'))
      throw new Error('Streaming integration tests require a local _test database')
    runtime = makeRuntime()
    template = await prepareMigratedPostgres(testUrl)
  })
  const runMigrated = async <A, E>(
    effect: Effect.Effect<A, E, Layer.Success<ReturnType<typeof makePostgres>> | NodeServices.NodeServices>,
  ): Promise<A> => {
    const database = await template.clone()
    const clonedRuntime = makeRuntime(database.url)
    try {
      return await clonedRuntime.runPromise(effect)
    } finally {
      try {
        await clonedRuntime.dispose()
      } finally {
        await database.dispose()
      }
    }
  }
  afterAll(async () => {
    try {
      await runtime?.dispose()
    } finally {
      await template?.dispose()
    }
  })

  test('mixed-source cutover preserves immutable old evidence and rejects new retired writes', async () => {
    await runMigrated(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const fixture = simulationFixture()
        const market = yield* makeSimulatedMarketData(fixture.source, Effect.succeed(fixture.cursor))
        const snapshot = yield* market.loadSnapshot(fixture.query)
        const { contentHash: _hash, snapshotId: _id, ...manifest } = snapshot.manifest
        const { marketSources, ...streaming } = manifest.streaming
        const source = marketSources[0]
        const material = {
          ...manifest,
          schemaVersion: 'bayn.simulated-market-snapshot.v1',
          streaming: {
            ...streaming,
            schemaVersion: 'bayn.simulated-input-cut.v1',
            featureTopic: source.topics.features,
            ...(source.topics.technicalFeatures === undefined
              ? {}
              : { technicalFeatureTopic: source.topics.technicalFeatures }),
          },
        }
        const contentHash = yield* Effect.fromResult(canonicalHashV1Result(material))
        const snapshotId = yield* Effect.fromResult(canonicalHashV1Result({ ...material, contentHash }))
        const historical = { ...material, contentHash, snapshotId }
        yield* sql`DROP TABLE simulated_snapshot_references`
        yield* originalSimulationTable
        yield* sql`INSERT INTO simulated_snapshot_references (snapshot_id,schema_version,content_hash,observed_at,manifest)
        VALUES (${snapshotId},'bayn.simulated-snapshot-reference.v1',${contentHash},${historical.observedAt}::timestamptz,${sql.json(historical)})`
        const before = yield* sql`SELECT * FROM simulated_snapshot_references WHERE snapshot_id=${snapshotId}`
        yield* mixedMarketReplayMigration
        expect(yield* sql`SELECT * FROM simulated_snapshot_references WHERE snapshot_id=${snapshotId}`).toEqual(before)
        const retiredWrite =
          yield* Effect.exit(sql`INSERT INTO simulated_snapshot_references (snapshot_id,schema_version,content_hash,observed_at,manifest)
        VALUES (${'d'.repeat(64)},'bayn.simulated-snapshot-reference.v1',${contentHash},${historical.observedAt}::timestamptz,${sql.json({ ...historical, snapshotId: 'd'.repeat(64) })})`)
        expect(Exit.isFailure(retiredWrite)).toBe(true)
        expect(
          Exit.isFailure(
            yield* Effect.exit(sql`DELETE FROM simulated_snapshot_references WHERE snapshot_id=${snapshotId}`),
          ),
        ).toBe(true)
      }),
    )
  })

  test('fresh replay rejects an occupied old schema before applying any migration', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* resetPublicSchema(sql)
        yield* sql`CREATE TABLE authority_state (legacy_value text NOT NULL)`
        yield* sql`INSERT INTO authority_state VALUES ('preserve-existing-run')`
        const outcome = yield* Effect.exit(prepareFreshReplayDatabase())
        expect(Exit.isFailure(outcome)).toBe(true)
        expect(JSON.stringify(outcome)).toContain('Fresh replay requires an unused database')
        expect(yield* sql`SELECT legacy_value FROM authority_state`).toEqual([
          { legacy_value: 'preserve-existing-run' },
        ])
        expect(yield* sql`SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`).toEqual([
          { tablename: 'authority_state' },
        ])
      }),
    )
  })

  test('fresh replay preserves a pre-authority schema and its migration history', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* resetPublicSchema(sql)
        yield* sql`CREATE TABLE schema_migrations (migration_id integer, name text)`
        yield* sql`INSERT INTO schema_migrations VALUES (1, 'initial_schema')`
        yield* sql`CREATE TABLE evaluation_runs (run_id text)`
        yield* sql`INSERT INTO evaluation_runs VALUES ('preserve-pre-authority-evidence')`
        const outcome = yield* Effect.exit(prepareFreshReplayDatabase())
        expect(Exit.isFailure(outcome)).toBe(true)
        expect(JSON.stringify(outcome)).toContain('Fresh replay requires an unused database')
        expect(yield* sql`SELECT * FROM schema_migrations`).toEqual([{ migration_id: 1, name: 'initial_schema' }])
        expect(yield* sql`SELECT * FROM evaluation_runs`).toEqual([{ run_id: 'preserve-pre-authority-evidence' }])
        expect(yield* sql`SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`).toEqual([
          { tablename: 'evaluation_runs' },
          { tablename: 'schema_migrations' },
        ])
      }),
    )
  })

  test('fresh replay rejects a different effective schema without migrating it', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* resetPublicSchema(sql)
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`CREATE SCHEMA replay_schema_guard_test`
            yield* sql`CREATE TABLE replay_schema_guard_test.evaluation_runs (run_id text)`
            yield* sql`INSERT INTO replay_schema_guard_test.evaluation_runs VALUES ('preserve-other-schema')`
            yield* sql`SET LOCAL search_path TO replay_schema_guard_test, public`
            const outcome = yield* Effect.exit(prepareFreshReplayDatabase())
            expect(Exit.isFailure(outcome)).toBe(true)
            expect(JSON.stringify(outcome)).toContain('only effective schema')
            expect(yield* sql`SELECT * FROM replay_schema_guard_test.evaluation_runs`).toEqual([
              { run_id: 'preserve-other-schema' },
            ])
            expect(yield* sql`SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname = 'public'`).toEqual([])
            expect(
              yield* sql`SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname = 'replay_schema_guard_test'`,
            ).toEqual([{ tablename: 'evaluation_runs' }])
            yield* sql`DROP SCHEMA replay_schema_guard_test CASCADE`
          }),
        )
      }),
    )
  })

  test('fresh replay preserves routines and domains in an otherwise table-free schema', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* resetPublicSchema(sql)
        yield* sql`CREATE FUNCTION public.replay_guard_existing_function() RETURNS integer LANGUAGE sql AS 'SELECT 73'`
        yield* sql`CREATE DOMAIN public.replay_guard_existing_domain AS integer CHECK (VALUE > 0)`
        const outcome = yield* Effect.exit(prepareFreshReplayDatabase())
        expect(Exit.isFailure(outcome)).toBe(true)
        expect(JSON.stringify(outcome)).toContain('empty public schema')
        expect(yield* sql`SELECT public.replay_guard_existing_function() AS result`).toEqual([{ result: 73 }])
        expect(
          yield* sql`SELECT typname FROM pg_catalog.pg_type WHERE typnamespace = 'public'::regnamespace AND typtype = 'd'`,
        ).toEqual([{ typname: 'replay_guard_existing_domain' }])
        expect(yield* sql`SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname = 'public'`).toEqual([])
      }),
    )
  })

  test('a locked replay catalog times out on the live clock without advancing frozen market time', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const live = yield* Clock.clockWith(Effect.succeed)
        yield* resetPublicSchema(sql)
        const locked = yield* Deferred.make<void>()
        const lockContext = yield* Layer.build(
          PgClient.layerFrom(PgClient.make({ url: Redacted.make(testUrl), maxConnections: 1 })),
        )
        const lockSql = Context.get(lockContext, PgClient.PgClient)
        const holder = yield* lockSql
          .withTransaction(
            Effect.gen(function* () {
              yield* lockSql`LOCK TABLE pg_catalog.pg_depend IN ACCESS EXCLUSIVE MODE`
              yield* Deferred.succeed(locked, undefined)
              return yield* Effect.never
            }),
          )
          .pipe(Effect.forkScoped)
        yield* Deferred.await(locked)
        const result = yield* Effect.gen(function* () {
          yield* TestClock.setTime(1000)
          const outcome = yield* Effect.exit(prepareFreshReplayDatabase(50))
          return { outcome, atMs: yield* Clock.currentTimeMillis }
        }).pipe(Effect.provide(TestClock.layer()), Effect.provideService(OperationDeadlineClock, live))
        expect(Exit.isFailure(result.outcome)).toBe(true)
        expect(JSON.stringify(result.outcome)).toContain('Replay database setup exceeded 50ms')
        expect(result.atMs).toBe(1000)
        yield* Fiber.interrupt(holder)
        expect(yield* sql`SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname = 'public'`).toEqual([])
      }).pipe(Effect.scoped, Effect.timeout('3 seconds')),
    )
  })

  test('fresh replay migrates only an empty public schema', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* resetPublicSchema(sql)
        yield* prepareFreshReplayDatabase()
        expect(yield* sql`SELECT count(*)::int AS count FROM authority_state`).toEqual([{ count: 0 }])
        const second = yield* Effect.exit(prepareFreshReplayDatabase())
        expect(Exit.isFailure(second)).toBe(true)
      }),
    )
  })

  test.each([false, true])(
    'simulation recovers only its committed source (technical configured: %s)',
    async (technical) => {
      const fixture = simulationFixture(undefined, technical ? 'torghut.technical-features.v1' : undefined)
      const result = await runMigrated(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const market = yield* makeSimulatedMarketData(fixture.source, Effect.succeed(fixture.cursor))
          const snapshot = yield* market.loadSnapshot(fixture.query)
          expect(snapshot.manifest.streaming.technical !== undefined).toBe(technical)
          const loaded = yield* loadIntradaySnapshot(market, fixture.query)
          const reference = yield* market.verifyReference(snapshot)
          const fresh = yield* makeSimulatedMarketData(fixture.source, Effect.succeed(fixture.cursor))
          const missing = yield* Effect.exit(fresh.verifyReference(snapshot))
          const insert = sql`INSERT INTO simulated_snapshot_references (snapshot_id,schema_version,content_hash,observed_at,manifest)
        VALUES (${snapshot.manifest.snapshotId},${reference.schemaVersion},${snapshot.manifest.contentHash},${snapshot.manifest.observedAt}::timestamptz,${sql.json(snapshot.manifest)})`
          yield* Effect.exit(sql.withTransaction(insert.pipe(Effect.andThen(Effect.fail('decision rejected')))))
          const rolledBack = yield* Effect.exit(fresh.verifyReference(snapshot))
          yield* sql.withTransaction(insert)
          const recovered = yield* fresh.verifyReference(snapshot)
          const other = yield* makeSimulatedMarketData(
            { ...fixture.source, runId: 'f'.repeat(64) },
            Effect.succeed(fixture.cursor),
          )
          const crossRun = yield* Effect.exit(other.verifyReference(snapshot))
          const changed = yield* Effect.exit(fresh.verifyReference({ ...snapshot, bars: [] }))
          const liveTable =
            yield* Effect.exit(sql`INSERT INTO streaming_snapshot_references (snapshot_id,schema_version,content_hash,observed_at,manifest)
        VALUES (${snapshot.manifest.snapshotId},'bayn.streaming-snapshot-reference.v1',${snapshot.manifest.contentHash},${snapshot.manifest.observedAt}::timestamptz,${sql.json(snapshot.manifest)})`)
          const update = yield* Effect.exit(
            sql`UPDATE simulated_snapshot_references SET content_hash = ${'c'.repeat(64)}`,
          )
          const remove = yield* Effect.exit(sql`DELETE FROM simulated_snapshot_references`)
          const truncate = yield* Effect.exit(sql`TRUNCATE simulated_snapshot_references`)
          return {
            snapshot,
            loaded,
            recovered,
            missing,
            rolledBack,
            crossRun,
            changed,
            liveTable,
            update,
            remove,
            truncate,
          }
        }),
      )
      expect(result.loaded.manifest).toEqual(result.snapshot.manifest)
      expect(result.recovered.manifest).toEqual(result.snapshot.manifest)
      for (const rejected of [
        result.missing,
        result.rolledBack,
        result.crossRun,
        result.changed,
        result.liveTable,
        result.update,
        result.remove,
        result.truncate,
      ])
        expect(rejected._tag).toBe('Failure')
    },
  )

  test('only recovers an exact committed cut and rolls evidence back with a failed decision transaction', async () => {
    const result = await runMigrated(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const missing = yield* Effect.exit(recoverStreamingSnapshotReference(fixture.snapshot.manifest))
        yield* Effect.exit(sql.withTransaction(insert.pipe(Effect.andThen(Effect.fail('decision rejected')))))
        const rolledBack = yield* Effect.exit(recoverStreamingSnapshotReference(fixture.snapshot.manifest))
        yield* sql.withTransaction(insert)
        const exact = yield* recoverStreamingSnapshotReference(fixture.snapshot.manifest)
        const different = yield* Effect.exit(
          recoverStreamingSnapshotReference({ ...fixture.snapshot.manifest, observedAt: '2026-09-04T14:30:03.000Z' }),
        )
        return { missing, rolledBack, exact, different }
      }),
    )
    expect(Exit.isFailure(result.missing)).toBe(true)
    expect(Exit.isFailure(result.rolledBack)).toBe(true)
    expect(result.exact.manifest).toEqual(fixture.snapshot.manifest)
    expect(Exit.isFailure(result.different)).toBe(true)
  })

  test('rejects incomplete manifests and every mutation of saved source evidence', async () => {
    const result = await runMigrated(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const incomplete =
          yield* Effect.exit(sql`INSERT INTO streaming_snapshot_references (snapshot_id,schema_version,content_hash,observed_at,manifest)
        VALUES (${'a'.repeat(64)},'bayn.streaming-snapshot-reference.v1',${'b'.repeat(64)},${fixture.query.observedAt}::timestamptz,'{}'::jsonb)`)
        yield* insert
        const update = yield* Effect.exit(
          sql`UPDATE streaming_snapshot_references SET content_hash = ${'c'.repeat(64)}`,
        )
        const remove = yield* Effect.exit(sql`DELETE FROM streaming_snapshot_references`)
        const truncate = yield* Effect.exit(sql`TRUNCATE streaming_snapshot_references`)
        const exact = yield* recoverStreamingSnapshotReference(fixture.snapshot.manifest)
        return { incomplete, update, remove, truncate, exact }
      }),
    )
    for (const rejected of [result.incomplete, result.update, result.remove, result.truncate])
      expect(rejected._tag).toBe('Failure')
    expect(result.exact.manifest.snapshotId).toBe(fixture.snapshot.manifest.snapshotId)
  })

  test('persists and recovers a consumed snapshot with an unavailable candidate quote', async () => {
    const query = { ...fixture.query, candidateEvidencePolicy: IntradayCandidateEvidencePolicy.MarketQuotesV2 }
    const withdrawn = streamingFixtureFromRaw(
      {
        ...fixture.archive,
        quotes: fixture.archive.quotes.map((quote) =>
          quote.symbol === 'AAPL' ? { ...quote, askPrice: 0, askSize: 0 } : quote,
        ),
      },
      query,
    )
    await runMigrated(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const live = StreamingIntradayMarketDataLive.pipe(
          Layer.provide(Layer.succeed(PgClient.PgClient, sql)),
          Layer.provide(
            Layer.succeed(KafkaMarketProjection, {
              startWakeups: () => Effect.void,
              check: Effect.void,
              hasEntryFeature: () => Effect.succeed(true),
              read: () => Effect.succeed(withdrawn.cut),
              status: Effect.succeed({
                epoch: 'fixture-epoch',
                ready: true,
                bootstrapDeadlineAtMs: null,
                sequence: withdrawn.cut.projection.sequence,
              }),
            }),
          ),
        )
        const reference = yield* Effect.gen(function* () {
          const service = yield* IntradayMarketData
          const snapshot = yield* service.loadSnapshot(query)
          expect(snapshot.latestQuotes['AAPL']?.askPrice).toBe(0)
          expect(snapshot.manifest.candidateExclusions?.find(({ symbol }) => symbol === 'AAPL')?.reason).toBe(
            'not-ready',
          )
          return yield* service.verifyReference(snapshot)
        }).pipe(Effect.provide(live))
        if (reference.schemaVersion !== 'bayn.streaming-snapshot-reference.v1')
          throw new Error('Live quote evidence must retain a streaming reference')
        yield* sql`INSERT INTO streaming_snapshot_references (snapshot_id,schema_version,content_hash,observed_at,manifest)
        VALUES (${reference.manifest.snapshotId},${reference.schemaVersion},${reference.manifest.contentHash},${reference.manifest.observedAt}::timestamptz,${sql.json(reference.manifest)})`
        expect((yield* recoverStreamingSnapshotReference(reference.manifest)).manifest).toEqual(
          withdrawn.snapshot.manifest,
        )
      }),
    )
  })

  test('verifies a consumed Kafka cut and rejects forged rows through the canonical adapter', async () => {
    const result = await runMigrated(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const live = StreamingIntradayMarketDataLive.pipe(
          Layer.provide(Layer.succeed(PgClient.PgClient, sql)),
          Layer.provide(
            Layer.succeed(KafkaMarketProjection, {
              startWakeups: () => Effect.void,
              check: Effect.void,
              hasEntryFeature: () => Effect.succeed(true),
              read: () => Effect.succeed(fixture.cut),
              status: Effect.succeed({
                epoch: 'fixture-epoch',
                ready: true,
                bootstrapDeadlineAtMs: null,
                sequence: fixture.cut.projection.sequence,
              }),
            }),
          ),
        )
        return yield* Effect.gen(function* () {
          const service = yield* IntradayMarketData
          const snapshot = yield* service.loadSnapshot(fixture.query)
          const reference = yield* service.verifyReference(snapshot)
          const forged = yield* Effect.exit(service.verifyReference({ ...snapshot, bars: snapshot.bars.slice(1) }))
          return { reference, forged }
        }).pipe(Effect.provide(live))
      }),
    )
    expect(result.reference.manifest.snapshotId).toBe(fixture.snapshot.manifest.snapshotId)
    expect(Exit.isFailure(result.forged)).toBe(true)
  })
})
