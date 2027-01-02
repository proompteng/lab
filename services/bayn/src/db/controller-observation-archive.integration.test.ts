import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { constants as zlibConstants, zstdCompressSync } from 'node:zlib'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { Cause, ConfigProvider, DateTime, Effect, Exit, Layer, ManagedRuntime, Redacted } from 'effect'

import { runControllerArchiveCommand } from '../controller-archive-command'
import { sha256 } from '../hash'
import { createMultiFrameZstdDecompress } from '../market-data/streaming/zstd-stream'
import { createS3SigV4Client, type S3SigV4Client } from '../storage/s3-sigv4'
import { startMockS3Server, type MockS3Server } from '../storage/mock-s3-server.test-support'
import { preparedAlphaRegistrationFixture } from '../system-assessment/prepared-alpha-registration.test-support'
import {
  nativeRegistrationFixture,
  registrationFixture,
  withRegistrationCommitments,
} from '../system-assessment/fixtures.test-support'
import { initializeQualificationHistory, registerSystemQualification } from '../system-assessment/postgres'
import { baynTestPostgresUrl } from '../test-environment.test-support'
import { migratePostgresSchemaWhere, resetAndMigratePostgresSchemaWhere } from '../testing/postgres-schema.test-support'
import {
  prepareClonedPostgres,
  type PostgresTestDatabase,
  type PostgresTestTemplate,
} from '../testing/postgres-template.test-support'
import {
  archiveControllerObservationPartition,
  controllerObservationArchiveObjectKey,
  countNonLegacyOrdersSourceReferences,
  DEFAULT_CONTROLLER_OBSERVATION_PARTITION,
  dropArchivedControllerObservationPartition,
  inspectControllerObservationPartitions,
  LEGACY_CONTROLLER_OBSERVATION_PARTITION,
  listArchivableControllerObservationPartitions,
  readControllerObservationArchiveReceipt,
} from './controller-observation-archive'
import { PostgresClientLive } from './postgres-client'
import { PostgresMigrationsLive } from './postgres-migrations'

const testUrl = baynTestPostgresUrl ?? 'postgresql://bayn@127.0.0.1:55444/bayn_controller_archive_test'
const describePostgres = baynTestPostgresUrl === undefined ? describe.skip : describe
const postgres = (url: string) => ({ url: Redacted.make(url), tls: false, caPath: '/unused' })
const makeRuntime = (url: string, operationTimeoutMs: number) =>
  ManagedRuntime.make(
    PostgresClientLive({ operationTimeoutMs, postgres: postgres(url) }).pipe(Layer.provideMerge(NodeServices.layer)),
  )

const decompressMultiFrameZstd = async (bytes: Uint8Array): Promise<string> => {
  const decompressor = createMultiFrameZstdDecompress()
  const chunks: Buffer[] = []
  const consume = (async () => {
    for await (const chunk of decompressor) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }
  })()
  decompressor.end(bytes)
  await consume
  return Buffer.concat(chunks).toString('utf8')
}

const seedPre0292LegacyAndUpgrade = (sql: PgClient.PgClient) =>
  Effect.gen(function* () {
    yield* resetAndMigratePostgresSchemaWhere((id) => id <= 291)
    const legacyOrders = [{ id: 'legacy-ord-1', qty: '5.00', amount: 1.0 }]
    const makeLegacyStatus = (seq: number, receiptChar: string) => ({
      controller_key: 'legacy-ctrl',
      plan_hash: 'f'.repeat(64),
      active: true,
      epoch: 1,
      last_sequence: seq,
      last_receipt_hash: receiptChar.repeat(64),
      completed_at: `2026-02-01T15:0${seq}:00.000Z`,
      last_pass: {
        result: 'SUCCESS',
        outcome: 'RECOVERED',
        recoveryAction: 'WAITING',
        waitReason: 'JEV_POSITION_HELD',
        observedAt: `2026-02-01T15:0${seq}:00.000Z`,
        positionHold: {
          evidence: {
            portfolio: { brokerState: { orders: legacyOrders, cash: '100' } },
          },
        },
      },
    })
    yield* sql`INSERT INTO public.execution_controller_observations (controller_key, recorded_at, status)
      VALUES
        ('legacy-ctrl', '2026-02-01T15:01:00.123456Z'::timestamptz, ${sql.json(makeLegacyStatus(1, 'a'))}),
        ('legacy-ctrl', '2026-02-01T15:02:00.234567Z'::timestamptz, ${sql.json(makeLegacyStatus(2, 'b'))}),
        ('legacy-ctrl', '2026-02-01T15:03:00.345678Z'::timestamptz, ${sql.json(makeLegacyStatus(3, 'c'))})`

    const [legacyAnchor] = yield* sql<{ observation_id: string; sha_hex: string }>`
      SELECT observation_id::text, encode(orders_sha256, 'hex') AS sha_hex
      FROM public.execution_controller_observations
      WHERE controller_key = 'legacy-ctrl' AND orders_source_id IS NULL
      ORDER BY observation_id ASC
      LIMIT 1
    `
    if (legacyAnchor === undefined) throw new Error('Expected pre-0292 legacy orders anchor row')

    // Confirm rows 2 & 3 deduplicated via orders_source_id before 0292 upgrade.
    const [deduped] = yield* sql<{ count: number }>`
      SELECT count(*)::integer AS count
      FROM public.execution_controller_observations
      WHERE controller_key = 'legacy-ctrl' AND orders_source_id = ${legacyAnchor.observation_id}::bigint
    `
    expect(deduped?.count).toBe(2)

    yield* sql`INSERT INTO public.execution_controller_status (
      controller_key, plan_hash, active, epoch, next_sequence, last_sequence, last_outcome,
      last_receipt_hash, completed_at, last_pass, last_pass_orders_sha256, last_pass_orders_source_id
    ) VALUES (
      'legacy-ctrl', ${'f'.repeat(64)}, true, 1, 4, 3, 'Waiting', ${'c'.repeat(64)},
      '2026-02-01T15:03:00.000Z',
      '{"result":"SUCCESS","outcome":"RECOVERED","recoveryAction":"WAITING","waitReason":"JEV_POSITION_HELD","observedAt":"2026-02-01T15:03:00.000Z","positionHold":{"evidence":{"portfolio":{"brokerState":{"cash":"100"}}}}}'::jsonb,
      decode(${legacyAnchor.sha_hex}, 'hex'),
      ${legacyAnchor.observation_id}::bigint
    )`

    yield* migratePostgresSchemaWhere((id) => id >= 292)

    return { legacyOrders, legacyAnchor }
  })

describePostgres('PostgreSQL controller observation S3 cold archiver and safe partition drop', () => {
  let template: PostgresTestTemplate
  let database: PostgresTestDatabase
  let runtime: ReturnType<typeof makeRuntime>
  let mockS3: MockS3Server
  let s3: S3SigV4Client

  const bucket = 'bayn-controller-cold-archive'
  const accessKeyId = 'BAYNCTRLARCHIVEKEY01'
  const secretAccessKey = 'bayn-ctrl-archive-secret-key-xyz'

  beforeAll(async () => {
    template = await prepareClonedPostgres(testUrl, (url) =>
      Effect.runPromise(
        Effect.void.pipe(
          Effect.provide(PostgresMigrationsLive({ postgres: postgres(url) }).pipe(Layer.provide(NodeServices.layer))),
          Effect.timeout('15 seconds'),
        ),
      ),
    )
  })

  beforeEach(async () => {
    database = await template.clone()
    runtime = makeRuntime(database.url, 20_000)
    mockS3 = await startMockS3Server({ bucket, accessKeyId, secretAccessKey })
    s3 = createS3SigV4Client({
      endpoint: mockS3.endpoint,
      bucket,
      accessKeyId,
      secretAccessKey,
      multipartThresholdBytes: 512,
      multipartPartSizeBytes: 256,
    })
  })

  afterEach(async () => {
    try {
      await mockS3?.close()
    } finally {
      try {
        await runtime?.dispose()
      } finally {
        await database?.dispose()
      }
    }
  })

  afterAll(async () => template?.dispose())

  test('fails closed without a 0293 receipt, archives legacy with multi-page streaming, and detaches+drops with DEFAULT present while keeping replay_controller_status and xmin=inserted_xid intact', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const { legacyOrders } = yield* seedPre0292LegacyAndUpgrade(sql)

        // Insert post-0292 slimmed rows into current weekly partition and a far-future row into DEFAULT.
        const post0292Orders = [{ id: 'post-ord-1', qty: '10.00' }]
        const post0292Status = {
          controller_key: 'post-ctrl',
          plan_hash: '1'.repeat(64),
          active: true,
          epoch: 2,
          last_sequence: 10,
          last_receipt_hash: '2'.repeat(64),
          completed_at: '2026-06-01T16:00:00.000Z',
          last_pass: {
            result: 'SUCCESS',
            outcome: 'RECOVERED',
            observedAt: '2026-06-01T16:00:00.000Z',
            closedEntryWindow: { calendar: { sessions: [{ date: '2026-06-01' }] } },
            entryAbstention: { result: 'SKIPPED', reason: 'TEST' },
            positionHold: {
              evidence: {
                source: { provider: 'alpaca', rows: [1, 2, 3] },
                portfolio: { brokerState: { orders: post0292Orders, cash: '500' } },
              },
            },
          },
        }
        yield* sql`INSERT INTO public.execution_controller_observations (controller_key, recorded_at, status)
          VALUES
            ('post-ctrl', clock_timestamp() + interval '5 seconds', ${sql.json(post0292Status)}),
            ('default-ctrl', clock_timestamp() + interval '365 days', '{"last_pass":{"result":"SUCCESS","outcome":"FUTURE_DEFAULT"}}'::jsonb)`

        const weeklyBefore = yield* sql<{
          observation_id: string
          xmin: string
          inserted_xid: string
          part: string
        }>`
          SELECT
            observation_id::text,
            xmin::text,
            inserted_xid::text,
            tableoid::regclass::text AS part
          FROM public.execution_controller_observations
          WHERE controller_key = 'post-ctrl'
        `
        expect(weeklyBefore).toHaveLength(1)
        expect(weeklyBefore[0]!.part).toMatch(/^execution_controller_observations_w\d{4}_\d{2}_\d{2}$/)
        expect(weeklyBefore[0]!.inserted_xid).not.toBeNull()

        // Confirm DEFAULT partition exists and holds the far-future row.
        expect(
          yield* sql`SELECT count(*)::integer AS count FROM public.execution_controller_observations_default`,
        ).toEqual([{ count: 1 }])

        const now = yield* DateTime.now
        const future = DateTime.makeUnsafe(DateTime.toEpochMillis(now) + 21 * 86_400_000)

        // (a) Drop MUST fail closed without a committed 0293 receipt.
        const dropWithoutReceipt = yield* Effect.exit(
          dropArchivedControllerObservationPartition(sql, s3, {
            partitionName: LEGACY_CONTROLLER_OBSERVATION_PARTITION,
            minAgeDays: 14,
            now: future,
          }),
        )
        expect(Exit.isFailure(dropWithoutReceipt)).toBe(true)
        if (Exit.isFailure(dropWithoutReceipt)) {
          expect(Cause.pretty(dropWithoutReceipt.cause)).toContain('0293 receipt')
        }
        expect(yield* sql`SELECT to_regclass('public.execution_controller_observations_legacy')::text AS rel`).toEqual([
          { rel: LEGACY_CONTROLLER_OBSERVATION_PARTITION },
        ])

        // Freshly cutover _legacy is excluded at minAgeDays=14 with `now`, and included at `future` (>14 days later).
        const eligibleNow = yield* listArchivableControllerObservationPartitions(sql, {
          partitionName: LEGACY_CONTROLLER_OBSERVATION_PARTITION,
          minAgeDays: 14,
          now,
        })
        expect(eligibleNow).toEqual([])
        const eligibleFuture = yield* listArchivableControllerObservationPartitions(sql, {
          partitionName: LEGACY_CONTROLLER_OBSERVATION_PARTITION,
          minAgeDays: 14,
          now: future,
        })
        expect(eligibleFuture.map((p) => p.partitionName)).toEqual([LEGACY_CONTROLLER_OBSERVATION_PARTITION])
        expect(eligibleFuture[0]!.recordedFrom).toBeNull()

        // Archive _legacy with pageSize=1 to exercise multi-frame zstd streaming + multipart S3 upload!
        const archived = yield* archiveControllerObservationPartition(sql, s3, {
          partitionName: LEGACY_CONTROLLER_OBSERVATION_PARTITION,
          minAgeDays: 14,
          pageSize: 1,
          now: future,
        })
        expect(archived.status).toBe('archived')
        if (archived.status !== 'archived') throw new Error('Expected archived result')
        expect(archived.recoveredExistingS3Object).toBe(false)
        expect(archived.receipt.partitionName).toBe(LEGACY_CONTROLLER_OBSERVATION_PARTITION)
        expect(archived.receipt.recordedFrom).toBeNull()
        expect(archived.receipt.rowCount).toBe(4)
        expect(archived.receipt.minObservationId).not.toBeNull()
        expect(archived.receipt.maxObservationId).not.toBeNull()
        expect(archived.receipt.dataBytes).toBeGreaterThan(0)

        // Independently decompress S3 object and verify all 4 legacy rows (3 direct + 1 status trigger) rehydrated their orders cleanly.
        const dataKey = controllerObservationArchiveObjectKey(
          'controller-observations/v1',
          LEGACY_CONTROLLER_OBSERVATION_PARTITION,
        )
        const storedObject = mockS3.objects.get(dataKey)
        expect(storedObject).toBeDefined()
        expect(sha256(storedObject!.bytes)).toBe(archived.receipt.dataSha256)
        const decodedText = yield* Effect.promise(() => decompressMultiFrameZstd(storedObject!.bytes))
        const decodedLines = decodedText
          .trimEnd()
          .split('\n')
          .map((line) => JSON.parse(line))
        expect(decodedLines).toHaveLength(4)
        for (const rec of decodedLines) {
          expect(rec.status.last_pass.positionHold.evidence.portfolio.brokerState.orders).toEqual(legacyOrders)
        }

        // Idempotent re-archive returns already-archived with identical receipt.
        const replay = yield* archiveControllerObservationPartition(sql, s3, {
          partitionName: LEGACY_CONTROLLER_OBSERVATION_PARTITION,
          minAgeDays: 14,
          now: future,
        })
        expect(replay).toEqual({ status: 'already-archived', receipt: archived.receipt })

        // Receipt table remains strictly append-only (0293 triggers intact).
        for (const stmt of [
          sql`UPDATE public.execution_controller_observation_archives SET row_count = 0`,
          sql`DELETE FROM public.execution_controller_observation_archives`,
          sql`TRUNCATE public.execution_controller_observation_archives`,
        ]) {
          expect(Exit.isFailure(yield* Effect.exit(stmt))).toBe(true)
        }

        // Drop MUST fail closed if S3 readback detects corruption!
        mockS3.corruptGetKeys.add(dataKey)
        const corruptedDrop = yield* Effect.exit(
          dropArchivedControllerObservationPartition(sql, s3, {
            partitionName: LEGACY_CONTROLLER_OBSERVATION_PARTITION,
            minAgeDays: 14,
            now: future,
          }),
        )
        expect(Exit.isFailure(corruptedDrop)).toBe(true)
        expect(yield* sql`SELECT to_regclass('public.execution_controller_observations_legacy')::text AS rel`).toEqual([
          { rel: LEGACY_CONTROLLER_OBSERVATION_PARTITION },
        ])
        mockS3.corruptGetKeys.delete(dataKey)

        // (d) Verified detach (SET LOCAL lock_timeout = '2s', non-concurrent) + drop succeeds WITH DEFAULT present!
        const dropped = yield* dropArchivedControllerObservationPartition(sql, s3, {
          partitionName: LEGACY_CONTROLLER_OBSERVATION_PARTITION,
          minAgeDays: 14,
          now: future,
        })
        expect(dropped).toEqual({
          partitionName: LEGACY_CONTROLLER_OBSERVATION_PARTITION,
          receipt: archived.receipt,
          dropped: true,
          readbackRechecked: true,
          legacyOrdersSourceRefCount: 0,
          lockTimeout: '2s',
        })

        // Legacy partition is completely gone, DEFAULT partition & weekly partition are intact.
        expect(yield* sql`SELECT to_regclass('public.execution_controller_observations_legacy') AS rel`).toEqual([
          { rel: null },
        ])
        expect(yield* sql`SELECT to_regclass('public.execution_controller_observations_default')::text AS rel`).toEqual(
          [{ rel: DEFAULT_CONTROLLER_OBSERVATION_PARTITION }],
        )

        // replay_controller_status remains 100% intact across all remaining rows!
        const replayedRemaining = yield* sql<{
          controller_key: string
          orders: unknown
          calendar: unknown
          abstention: unknown
          hold_source: unknown
          xmin: string
          inserted_xid: string | null
          xid_matches: boolean
        }>`
          SELECT
            o.controller_key,
            public.replay_controller_status(o) #> '{last_pass,positionHold,evidence,portfolio,brokerState,orders}' AS orders,
            public.replay_controller_status(o) #> '{last_pass,closedEntryWindow,calendar}' AS calendar,
            public.replay_controller_status(o) #> '{last_pass,entryAbstention}' AS abstention,
            public.replay_controller_status(o) #> '{last_pass,positionHold,evidence,source}' AS hold_source,
            o.xmin::text AS xmin,
            o.inserted_xid::text AS inserted_xid,
            (o.inserted_xid IS NOT NULL AND o.xmin <> '2'::xid AND o.xmin = o.inserted_xid::xid) AS xid_matches
          FROM public.execution_controller_observations AS o
          ORDER BY o.observation_id ASC
        `
        expect(replayedRemaining).toHaveLength(2)
        expect(replayedRemaining[0]!.controller_key).toBe('post-ctrl')
        expect(replayedRemaining[0]!.orders).toEqual(post0292Orders)
        expect(replayedRemaining[0]!.calendar).toEqual({ sessions: [{ date: '2026-06-01' }] })
        expect(replayedRemaining[0]!.abstention).toEqual({ result: 'SKIPPED', reason: 'TEST' })
        expect(replayedRemaining[0]!.hold_source).toEqual({ provider: 'alpaca', rows: [1, 2, 3] })
        // xmin = inserted_xid invariant preserved 100%!
        expect(replayedRemaining[0]!.xid_matches).toBe(true)
        expect(replayedRemaining[0]!.xmin).toBe(weeklyBefore[0]!.xmin)
        expect(replayedRemaining[0]!.inserted_xid).toBe(weeklyBefore[0]!.inserted_xid)
        expect(replayedRemaining[1]!.controller_key).toBe('default-ctrl')

        // Post-drop live inserts and ensure_execution_controller_observation_partition continue working cleanly.
        yield* sql`SELECT public.ensure_execution_controller_observation_partition(clock_timestamp() + interval '150 days')`
        yield* sql`INSERT INTO public.execution_controller_observations (controller_key, status)
          VALUES ('after-drop-ctrl', '{"last_pass":{"result":"SUCCESS"}}'::jsonb)`
        expect(
          yield* sql`SELECT count(*)::integer AS count FROM public.execution_controller_observations WHERE controller_key = 'after-drop-ctrl'`,
        ).toEqual([{ count: 1 }])
      }),
    )
  }, 45_000)

  test('aborts before receipt insert on SHA-256 readback mismatch, supports crash-recovery, and archives+drops 0-row settled weekly partitions', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        // Pick two weekly partitions: one with rows and one empty (0 rows).
        const partitions = yield* inspectControllerObservationPartitions(sql, { minAgeDays: 0 })
        const weekly = partitions.filter((p) => !p.isLegacy)
        expect(weekly.length).toBeGreaterThanOrEqual(2)
        const populatedWeek = weekly[0]!
        const emptyWeek = weekly[1]!

        yield* sql`INSERT INTO public.execution_controller_observations (controller_key, recorded_at, status)
          VALUES
            ('week-ctrl', ${populatedWeek.recordedFrom}::timestamptz + interval '1 minute', '{"last_pass":{"result":"SUCCESS","outcome":"W1"}}'::jsonb),
            ('week-ctrl', ${populatedWeek.recordedFrom}::timestamptz + interval '2 minutes', '{"last_pass":{"result":"SUCCESS","outcome":"W2"}}'::jsonb)`

        const future = DateTime.makeUnsafe(Date.parse(emptyWeek.recordedTo) + 15 * 86_400_000)
        const dataKey = controllerObservationArchiveObjectKey('controller-observations/v1', populatedWeek.partitionName)

        // (b) Inject S3 GET readback corruption BEFORE archiving -> MUST fail closed with ZERO receipts inserted!
        mockS3.corruptGetKeys.add(dataKey)
        const failedArchive = yield* Effect.exit(
          archiveControllerObservationPartition(sql, s3, {
            partitionName: populatedWeek.partitionName,
            minAgeDays: 14,
            pageSize: 1,
            now: future,
          }),
        )
        expect(Exit.isFailure(failedArchive)).toBe(true)
        expect(yield* readControllerObservationArchiveReceipt(sql, populatedWeek.partitionName)).toBeNull()

        // Clear corruption -> retry recovers cleanly over existing immutable S3 object and commits 0293 receipt!
        mockS3.corruptGetKeys.delete(dataKey)
        const recovered = yield* archiveControllerObservationPartition(sql, s3, {
          partitionName: populatedWeek.partitionName,
          minAgeDays: 14,
          pageSize: 2,
          now: future,
        })
        expect(recovered.status).toBe('archived')
        if (recovered.status !== 'archived') throw new Error('Expected recovered archive result')
        expect(recovered.recoveredExistingS3Object).toBe(true)
        expect(recovered.receipt.rowCount).toBe(2)
        expect(recovered.receipt.recordedFrom).toBe(populatedWeek.recordedFrom)
        expect(recovered.receipt.recordedTo).toBe(populatedWeek.recordedTo)

        // Drop the verified populated weekly partition.
        const droppedPopulated = yield* dropArchivedControllerObservationPartition(sql, s3, {
          partitionName: populatedWeek.partitionName,
          minAgeDays: 14,
          now: future,
        })
        expect(droppedPopulated.dropped).toBe(true)
        expect(droppedPopulated.legacyOrdersSourceRefCount).toBeNull()
        expect(yield* sql`SELECT to_regclass(${`public.${populatedWeek.partitionName}`}) AS rel`).toEqual([
          { rel: null },
        ])

        // Tampered pre-existing S3 object (both invalid zstd AND valid-zstd content mismatch) MUST fail closed on crash-recovery!
        const emptyKey = controllerObservationArchiveObjectKey('controller-observations/v1', emptyWeek.partitionName)
        yield* Effect.promise(() =>
          s3.putObject({ key: emptyKey, body: 'not-valid-zstd', contentType: 'application/zstd' }),
        )
        const tamperedExisting = yield* Effect.exit(
          archiveControllerObservationPartition(sql, s3, {
            partitionName: emptyWeek.partitionName,
            minAgeDays: 14,
            now: future,
          }),
        )
        expect(Exit.isFailure(tamperedExisting)).toBe(true)
        expect(yield* readControllerObservationArchiveReceipt(sql, emptyWeek.partitionName)).toBeNull()

        // Valid zstd frame with wrong content (SHA-256 / uncompressed NDJSON mismatch) MUST also fail closed before receipt insert!
        const wrongValidZstd = zstdCompressSync(
          Buffer.from(
            `${JSON.stringify({
              schemaVersion: 'bayn.controller-observation-archive-row.v1',
              partitionName: emptyWeek.partitionName,
              observationId: '999',
              controllerKey: 'forged-ctrl',
              recordedAt: emptyWeek.recordedFrom,
              status: { forged: true },
              ordersSha256: null,
              ordersSourceId: null,
              calendarBlobSha256: null,
              entryAbstentionBlobSha256: null,
              ordersBlobSha256: null,
              holdSourceBlobSha256: null,
              insertedXid: null,
              planHash: null,
              active: null,
              epoch: null,
              lastSequence: null,
              lastReceiptHash: null,
              completedAt: null,
              executionIssuedAt: null,
              executionBuildSourceRevision: null,
              executionBuildImageDigest: null,
              hasLastPassObject: null,
            })}\n`,
            'utf8',
          ),
          { params: { [zlibConstants.ZSTD_c_compressionLevel]: 3, [zlibConstants.ZSTD_c_checksumFlag]: 1 } },
        )
        mockS3.objects.set(emptyKey, {
          bytes: wrongValidZstd,
          contentType: 'application/zstd',
          etag: '"forged-etag"',
        })
        const validZstdMismatch = yield* Effect.exit(
          archiveControllerObservationPartition(sql, s3, {
            partitionName: emptyWeek.partitionName,
            minAgeDays: 14,
            now: future,
          }),
        )
        expect(Exit.isFailure(validZstdMismatch)).toBe(true)
        expect(yield* readControllerObservationArchiveReceipt(sql, emptyWeek.partitionName)).toBeNull()
        mockS3.objects.delete(emptyKey)

        // Clean archive + drop of 0-row settled weekly partition satisfies 0293's row_count=0 & data_bytes>0 CHECKs!
        const archivedEmpty = yield* archiveControllerObservationPartition(sql, s3, {
          partitionName: emptyWeek.partitionName,
          minAgeDays: 14,
          now: future,
        })
        expect(archivedEmpty.status).toBe('archived')
        if (archivedEmpty.status !== 'archived') throw new Error('Expected archived empty result')
        expect(archivedEmpty.receipt.rowCount).toBe(0)
        expect(archivedEmpty.receipt.minObservationId).toBeNull()
        expect(archivedEmpty.receipt.maxObservationId).toBeNull()
        expect(archivedEmpty.receipt.dataBytes).toBeGreaterThan(0)

        const droppedEmpty = yield* dropArchivedControllerObservationPartition(sql, s3, {
          partitionName: emptyWeek.partitionName,
          minAgeDays: 14,
          now: future,
        })
        expect(droppedEmpty.dropped).toBe(true)
      }),
    )
  }, 45_000)

  test('blocks _legacy drop when any non-legacy partition holds orders_source_id IS NOT NULL', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const { legacyAnchor, legacyOrders } = yield* seedPre0292LegacyAndUpgrade(sql)

        const now = yield* DateTime.now
        const future = DateTime.makeUnsafe(DateTime.toEpochMillis(now) + 21 * 86_400_000)

        // Archive _legacy cleanly so it has a verified 0293 receipt.
        const archived = yield* archiveControllerObservationPartition(sql, s3, {
          partitionName: LEGACY_CONTROLLER_OBSERVATION_PARTITION,
          minAgeDays: 14,
          now: future,
        })
        expect(archived.status).toBe('archived')

        // Simulate a non-legacy row referencing legacyAnchor.observation_id via orders_source_id.
        const partitions = yield* inspectControllerObservationPartitions(sql, { minAgeDays: 0, now: future })
        const weeklyPart = partitions.find((p) => !p.isLegacy)
        if (weeklyPart === undefined) throw new Error('Expected a weekly partition')

        yield* sql.unsafe(
          `ALTER TABLE public.${weeklyPart.partitionName} DISABLE TRIGGER execution_controller_observations_orders`,
        )
        yield* sql`INSERT INTO public.execution_controller_observations (
          controller_key, recorded_at, status, orders_sha256, orders_source_id
        ) VALUES (
          'legacy-ctrl',
          ${weeklyPart.recordedFrom}::timestamptz + interval '10 seconds',
          '{"last_pass":{"positionHold":{"evidence":{"portfolio":{"brokerState":{"cash":"100"}}}}}}'::jsonb,
          decode(${legacyAnchor.sha_hex}, 'hex'),
          ${legacyAnchor.observation_id}::bigint
        )`
        yield* sql.unsafe(
          `ALTER TABLE public.${weeklyPart.partitionName} ENABLE TRIGGER execution_controller_observations_orders`,
        )

        expect(yield* countNonLegacyOrdersSourceReferences(sql)).toBe(1)

        // (c) Non-zero orders_source_id in a non-legacy partition MUST block _legacy drop!
        const blockedDrop = yield* Effect.exit(
          dropArchivedControllerObservationPartition(sql, s3, {
            partitionName: LEGACY_CONTROLLER_OBSERVATION_PARTITION,
            minAgeDays: 14,
            now: future,
          }),
        )
        expect(Exit.isFailure(blockedDrop)).toBe(true)
        if (Exit.isFailure(blockedDrop)) {
          expect(Cause.pretty(blockedDrop.cause)).toContain('orders_source_id IS NOT NULL')
        }

        // _legacy remains attached and replay_controller_status on the non-legacy row still resolves!
        expect(yield* sql`SELECT to_regclass('public.execution_controller_observations_legacy')::text AS rel`).toEqual([
          { rel: LEGACY_CONTROLLER_OBSERVATION_PARTITION },
        ])
        const replayed = yield* sql<{ orders: unknown }>`
          SELECT public.replay_controller_status(o) #> '{last_pass,positionHold,evidence,portfolio,brokerState,orders}' AS orders
          FROM public.execution_controller_observations AS o
          WHERE o.tableoid = ${`public.${weeklyPart.partitionName}`}::regclass
        `
        expect(replayed).toEqual([{ orders: legacyOrders }])
      }),
    )
  }, 45_000)

  test('protects DEFAULT partition, active authority generation windows, and active/recent qualification registrations', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient

        // 1. DEFAULT partition is never listed and always rejected.
        const all = yield* inspectControllerObservationPartitions(sql, { minAgeDays: 0 })
        expect(all.some((p) => p.partitionName === DEFAULT_CONTROLLER_OBSERVATION_PARTITION)).toBe(false)
        expect(
          Exit.isFailure(
            yield* Effect.exit(
              archiveControllerObservationPartition(sql, s3, {
                partitionName: DEFAULT_CONTROLLER_OBSERVATION_PARTITION,
                minAgeDays: 0,
              }),
            ),
          ),
        ).toBe(true)
        expect(
          Exit.isFailure(
            yield* Effect.exit(
              dropArchivedControllerObservationPartition(sql, s3, {
                partitionName: DEFAULT_CONTROLLER_OBSERVATION_PARTITION,
                minAgeDays: 0,
              }),
            ),
          ),
        ).toBe(true)

        const target = all.find((p) => !p.isLegacy)
        if (target === undefined || target.recordedFrom === null) throw new Error('Expected a weekly partition')

        // 2. Active or recently closed system_qualification_registrations overlapping a weekly partition protects it during grace period.
        const nowMs = Date.now()
        const registeredAt = new Date(nowMs - 5_000).toISOString()
        const history = {
          schemaVersion: 'bayn.system-qualification-history.v1' as const,
          program: 'BAYN_SYSTEM_QUALIFICATION' as const,
          historySourceHash: sha256('ctrl-archive-qual-history'),
          auditedAt: new Date(nowMs - 60_000).toISOString(),
          attempts: [],
        }
        const baseReg = preparedAlphaRegistrationFixture(
          nativeRegistrationFixture(registrationFixture(registeredAt, 2)),
        )
        const origin = yield* initializeQualificationHistory(history, new Set([history.historySourceHash]))
        const registration = withRegistrationCommitments({
          ...baseReg,
          priorAttemptHash: origin.priorAttemptHash,
        })
        const verifiedSources = new Set<string>([
          registration.calendar.sourceHash,
          ...('statisticalPlan' in registration ? registration.statisticalPlan.supports.map((s) => s.sourceHash) : []),
          ...registration.costAllocationPlans.map((p) => p.basisSourceHash),
        ])
        yield* registerSystemQualification(registration, verifiedSources)

        const firstOpenMs = Date.parse(registration.calendar.sessions[0]!.openAt)
        const lastCloseMs = Date.parse(registration.calendar.sessions.at(-1)!.closeAt)
        const allForQual = yield* inspectControllerObservationPartitions(sql, {
          minAgeDays: 0,
          qualificationGraceDays: 7,
          now: DateTime.makeUnsafe(lastCloseMs + 2 * 86_400_000),
        })
        const qualOverlapping = allForQual.find(
          (p) =>
            Date.parse(p.recordedTo) > firstOpenMs &&
            (p.recordedFrom === null || Date.parse(p.recordedFrom) <= lastCloseMs),
        )
        expect(qualOverlapping).toBeDefined()
        expect(qualOverlapping!.protectedByQualification).toBe(true)
        expect(qualOverlapping!.eligible).toBe(false)

        // After the 7-day qualification grace window expires, protection clears.
        const afterGrace = yield* inspectControllerObservationPartitions(sql, {
          partitionName: qualOverlapping!.partitionName,
          minAgeDays: 0,
          qualificationGraceDays: 7,
          now: DateTime.makeUnsafe(lastCloseMs + 8 * 86_400_000),
        })
        expect(afterGrace[0]!.protectedByQualification).toBe(false)

        // 3. Active authority generation whose activated_at < target.recordedTo protects target.
        const gen1 = sha256('ctrl-archive-gen-1')
        const gen1ActivatedAt = new Date(Date.parse(target.recordedFrom) - 60_000).toISOString()
        yield* sql`INSERT INTO public.authority_generations (
          generation_hash, schema_version, maximum, authority_version, activated_at
        ) VALUES (
          ${gen1}, 'bayn.authority-generation-history.v1', 'OBSERVE', 1, ${gen1ActivatedAt}::timestamptz
        )`
        yield* sql`INSERT INTO public.authority_state (
          singleton, schema_version, generation_hash, maximum, effective, kill_state, reason, version, updated_at
        ) VALUES (
          true, 'bayn.paper-authority.v1', ${gen1}, 'OBSERVE', 'OBSERVE', 'CLEAR', NULL, 1, ${gen1ActivatedAt}::timestamptz
        )`

        const afterQualFuture = DateTime.makeUnsafe(
          Math.max(Date.parse(target.recordedTo) + 30 * 86_400_000, lastCloseMs + 15 * 86_400_000),
        )
        const protectedByGen = yield* inspectControllerObservationPartitions(sql, {
          partitionName: target.partitionName,
          minAgeDays: 14,
          now: afterQualFuture,
        })
        expect(protectedByGen[0]!.protectedByActiveGeneration).toBe(true)
        expect(protectedByGen[0]!.eligible).toBe(false)
        expect(
          Exit.isFailure(
            yield* Effect.exit(
              archiveControllerObservationPartition(sql, s3, {
                partitionName: target.partitionName,
                minAgeDays: 14,
                now: afterQualFuture,
              }),
            ),
          ),
        ).toBe(true)

        // Advance active authority generation past target.recordedTo -> target is no longer protected by generation.
        const gen2 = sha256('ctrl-archive-gen-2')
        yield* sql`INSERT INTO public.authority_generations (
          generation_hash, schema_version, previous_generation_hash, maximum, authority_version, activated_at
        ) VALUES (
          ${gen2}, 'bayn.authority-generation-history.v1', ${gen1}, 'OBSERVE', 2, ${target.recordedTo}::timestamptz
        )`
        yield* sql`UPDATE public.authority_state
          SET generation_hash = ${gen2}, version = 2, updated_at = ${target.recordedTo}::timestamptz
          WHERE singleton = true`

        const afterGenAdvance = yield* inspectControllerObservationPartitions(sql, {
          partitionName: target.partitionName,
          minAgeDays: 14,
          now: afterQualFuture,
        })
        expect(afterGenAdvance[0]!.protectedByActiveGeneration).toBe(false)
        expect(afterGenAdvance[0]!.eligible).toBe(true)
      }),
    )
  }, 45_000)

  test('CLI end-to-end supports default --dry-run, --apply-archive, and --apply-drop against Postgres 18 and mock S3', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* seedPre0292LegacyAndUpgrade(sql)

        const envConfig = ConfigProvider.fromUnknown({
          BAYN_POSTGRES_URL: database.url,
          BAYN_POSTGRES_TLS: 'false',
          BAYN_RESEARCH_CAPTURE_ENDPOINT: mockS3.endpoint,
          BAYN_RESEARCH_CAPTURE_BUCKET: bucket,
          AWS_ACCESS_KEY_ID: accessKeyId,
          AWS_SECRET_ACCESS_KEY: secretAccessKey,
        })

        // 1. Default --dry-run: zero S3 writes, zero DB receipts, zero partition drops.
        yield* runControllerArchiveCommand([
          '--partition',
          LEGACY_CONTROLLER_OBSERVATION_PARTITION,
          '--min-age-days',
          '0',
        ]).pipe(Effect.provideService(ConfigProvider.ConfigProvider, envConfig))
        expect(mockS3.objects.size).toBe(0)
        expect(yield* readControllerObservationArchiveReceipt(sql, LEGACY_CONTROLLER_OBSERVATION_PARTITION)).toBeNull()
        expect(yield* sql`SELECT to_regclass('public.execution_controller_observations_legacy')::text AS rel`).toEqual([
          { rel: LEGACY_CONTROLLER_OBSERVATION_PARTITION },
        ])

        // 2. --apply-drop alone without a 0293 receipt MUST fail closed.
        const dropNoReceipt = yield* Effect.exit(
          runControllerArchiveCommand([
            '--partition',
            LEGACY_CONTROLLER_OBSERVATION_PARTITION,
            '--min-age-days',
            '0',
            '--apply-drop',
          ]).pipe(Effect.provideService(ConfigProvider.ConfigProvider, envConfig)),
        )
        expect(Exit.isFailure(dropNoReceipt)).toBe(true)
        expect(yield* sql`SELECT to_regclass('public.execution_controller_observations_legacy')::text AS rel`).toEqual([
          { rel: LEGACY_CONTROLLER_OBSERVATION_PARTITION },
        ])

        // 3. --apply-archive streams to S3, verifies readback, commits 0293 receipt, and drops zero tables.
        yield* runControllerArchiveCommand([
          '--partition',
          LEGACY_CONTROLLER_OBSERVATION_PARTITION,
          '--min-age-days',
          '0',
          '--page-size',
          '2',
          '--apply-archive',
        ]).pipe(Effect.provideService(ConfigProvider.ConfigProvider, envConfig))
        expect(mockS3.objects.size).toBe(1)
        expect(
          yield* readControllerObservationArchiveReceipt(sql, LEGACY_CONTROLLER_OBSERVATION_PARTITION),
        ).not.toBeNull()
        expect(yield* sql`SELECT to_regclass('public.execution_controller_observations_legacy')::text AS rel`).toEqual([
          { rel: LEGACY_CONTROLLER_OBSERVATION_PARTITION },
        ])

        // 4. Plain --dry-run WITHOUT --verify-s3 MUST perform 0 S3 GETs even when S3 env vars are configured and a receipt exists!
        const s3GetsBeforeDryRun = mockS3.requests.filter((req) => req.method === 'GET').length
        yield* runControllerArchiveCommand([
          '--partition',
          LEGACY_CONTROLLER_OBSERVATION_PARTITION,
          '--min-age-days',
          '0',
          '--dry-run',
        ]).pipe(Effect.provideService(ConfigProvider.ConfigProvider, envConfig))
        expect(mockS3.requests.filter((req) => req.method === 'GET')).toHaveLength(s3GetsBeforeDryRun)

        // 5. --dry-run --verify-s3 explicitly performs S3 readback verification without dropping.
        yield* runControllerArchiveCommand([
          '--partition',
          LEGACY_CONTROLLER_OBSERVATION_PARTITION,
          '--min-age-days',
          '0',
          '--dry-run',
          '--verify-s3',
        ]).pipe(Effect.provideService(ConfigProvider.ConfigProvider, envConfig))
        expect(mockS3.requests.filter((req) => req.method === 'GET')).toHaveLength(s3GetsBeforeDryRun + 1)
        expect(yield* sql`SELECT to_regclass('public.execution_controller_observations_legacy')::text AS rel`).toEqual([
          { rel: LEGACY_CONTROLLER_OBSERVATION_PARTITION },
        ])

        // 6. --apply-drop verifies receipt + S3 readback + guards, then detaches & drops cleanly!
        yield* runControllerArchiveCommand([
          '--partition',
          LEGACY_CONTROLLER_OBSERVATION_PARTITION,
          '--min-age-days',
          '0',
          '--apply-drop',
        ]).pipe(Effect.provideService(ConfigProvider.ConfigProvider, envConfig))
        expect(yield* sql`SELECT to_regclass('public.execution_controller_observations_legacy') AS rel`).toEqual([
          { rel: null },
        ])
        expect(yield* sql`SELECT to_regclass('public.execution_controller_observations_default')::text AS rel`).toEqual(
          [{ rel: DEFAULT_CONTROLLER_OBSERVATION_PARTITION }],
        )
      }),
    )
  }, 45_000)

  test('CLI filters by actionable mode state before applying --limit for both --apply-archive and --apply-drop', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const allPartitions = yield* inspectControllerObservationPartitions(sql, { minAgeDays: 0 })
        expect(allPartitions.length).toBeGreaterThanOrEqual(3)
        const p0 = allPartitions[0]!
        const p1 = allPartitions[1]!
        const p2 = allPartitions[2]!

        const future = DateTime.makeUnsafe(Date.parse(p2.recordedTo) + 21 * 86_400_000)
        const envConfig = ConfigProvider.fromUnknown({
          BAYN_POSTGRES_URL: database.url,
          BAYN_POSTGRES_TLS: 'false',
          BAYN_RESEARCH_CAPTURE_ENDPOINT: mockS3.endpoint,
          BAYN_RESEARCH_CAPTURE_BUCKET: bucket,
          AWS_ACCESS_KEY_ID: accessKeyId,
          AWS_SECRET_ACCESS_KEY: secretAccessKey,
        })

        // Pre-archive ONLY p1 (leaving earlier p0 unarchived and later p2 unarchived).
        yield* runControllerArchiveCommand(
          ['--partition', p1.partitionName, '--apply-archive'],
          undefined,
          future,
        ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, envConfig))
        expect(yield* readControllerObservationArchiveReceipt(sql, p0.partitionName)).toBeNull()
        expect(yield* readControllerObservationArchiveReceipt(sql, p1.partitionName)).not.toBeNull()
        expect(yield* readControllerObservationArchiveReceipt(sql, p2.partitionName)).toBeNull()

        // --apply-drop --limit 1 must skip unarchived p0 and drop actionable p1!
        yield* runControllerArchiveCommand(['--apply-drop', '--limit', '1'], undefined, future).pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, envConfig),
        )
        expect(yield* sql`SELECT to_regclass(${`public.${p0.partitionName}`})::text AS rel`).toEqual([
          { rel: p0.partitionName },
        ])
        expect(yield* sql`SELECT to_regclass(${`public.${p1.partitionName}`}) AS rel`).toEqual([{ rel: null }])
        expect(yield* sql`SELECT to_regclass(${`public.${p2.partitionName}`})::text AS rel`).toEqual([
          { rel: p2.partitionName },
        ])

        // Archive p0 directly, then run --apply-archive --limit 1: must skip already-archived p0 and archive p2!
        yield* runControllerArchiveCommand(
          ['--partition', p0.partitionName, '--apply-archive'],
          undefined,
          future,
        ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, envConfig))
        expect(yield* readControllerObservationArchiveReceipt(sql, p0.partitionName)).not.toBeNull()
        expect(yield* readControllerObservationArchiveReceipt(sql, p2.partitionName)).toBeNull()

        yield* runControllerArchiveCommand(['--apply-archive', '--limit', '1'], undefined, future).pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, envConfig),
        )
        expect(yield* readControllerObservationArchiveReceipt(sql, p2.partitionName)).not.toBeNull()
      }),
    )
  }, 45_000)
})
