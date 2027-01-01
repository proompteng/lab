import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { gzipSync } from 'node:zlib'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import {
  ConfigProvider,
  DateTime,
  Effect,
  Exit,
  FileSystem,
  Layer,
  ManagedRuntime,
  Path,
  Redacted,
  Result,
  Stream,
} from 'effect'

import { canonicalHashV1Result, sha256 } from '../hash'
import { forwardPerformanceSnapshot } from '../forward-performance/postgres/snapshot'
import { acquireValuationQuotes } from '../system-assessment/valuation-quotes'
import { runNativeArrivalExportCommand } from '../native-arrival-export-command'
import { JevResearchPolicy } from '../jev/acceptance'
import { nativeArrivalExportFixture } from '../intraday-replay/native-arrival-export.test-support'
import {
  openBacktestSource,
  validateBacktestSourceManifest,
  validateBacktestSourceReceipt,
} from '../intraday-replay/source'
import { verifyOriginalMarketArrivalPayload, type OriginalMarketArrivalV2 } from '../market-data/streaming/historical'
import {
  makeNativeArrivalChunk,
  nativeArrival,
  nativeArrivalCaptureId,
  type NativeArrivalChunk,
  type NativeArrivalChunkHeaderV1,
  type NativeArrivalEpoch,
} from '../market-data/streaming/native-arrival'
import { CaptureDisposition } from '../market-data/streaming/transport-evidence'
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
import {
  prepareClonedPostgres,
  type PostgresTestDatabase,
  type PostgresTestTemplate,
} from '../testing/postgres-template.test-support'
import {
  parseArchiveNativeArrivalsArgs,
  runArchiveNativeArrivalsCommand,
} from '../../tools/operations/archive-native-arrivals'
import {
  archiveSealedNativeArrivalEpoch,
  listArchivableSealedNativeArrivalEpochs,
  purgeArchivedNativeArrivalChunks,
  readNativeArrivalArchiveReceipt,
  resolveNativeArrivalChunks,
} from './native-arrival-archive'
import { makeNativeArrivalStore } from './native-arrival-postgres'
import { PostgresClientLive } from './postgres-client'
import { PostgresMigrationsLive } from './postgres-migrations'

const testUrl = baynTestPostgresUrl ?? 'postgresql://bayn@127.0.0.1:55444/bayn_cold_archive_test'
const describePostgres = baynTestPostgresUrl === undefined ? describe.skip : describe
const postgres = (url: string) => ({ url: Redacted.make(url), tls: false, caPath: '/unused' })
const makeRuntime = (url: string, operationTimeoutMs: number) =>
  ManagedRuntime.make(
    PostgresClientLive({ operationTimeoutMs, postgres: postgres(url) }).pipe(Layer.provideMerge(NodeServices.layer)),
  )

const buildEpochVariant = (
  suffix: string,
  chunkCount: 2 | 3 = 2,
  buildOverrides: Partial<NativeArrivalEpoch['build']> = {},
  delayLastMs = 0,
) => {
  const base = nativeArrivalExportFixture()
  const bootstrap = { ...base.epoch.bootstrap, epoch: `cold-archive-${suffix}` }
  const build: NativeArrivalEpoch['build'] = {
    ...base.epoch.build,
    sourceRevision: sha256(`rev-${suffix}`).slice(0, 40),
    ...buildOverrides,
  }
  const captureId = Result.getOrThrow(nativeArrivalCaptureId(build, bootstrap, base.epoch.sources))
  const epoch: NativeArrivalEpoch = {
    ...base.epoch,
    build,
    bootstrap,
    captureId,
  }
  const records = base.records.map((record, index) => ({
    ...record,
    availableAtMs: record.availableAtMs + (index === base.records.length - 1 ? delayLastMs : 0),
    receipt: {
      ...record.receipt,
      captureId,
      consumerEpoch: bootstrap.epoch,
    },
  }))

  const splitSize = Math.ceil(records.length / chunkCount)
  const v2Chunks: NativeArrivalChunk[] = []
  let prevHash: string | null = null
  for (let ordinal = 0; ordinal < chunkCount; ordinal++) {
    const slice = records.slice(ordinal * splitSize, (ordinal + 1) * splitSize)
    if (slice.length === 0) continue
    const next: NativeArrivalChunk = Result.getOrThrow(makeNativeArrivalChunk(epoch, v2Chunks.length, prevHash, slice))
    v2Chunks.push(next)
    prevHash = next.contentHash
  }

  const v1Records: OriginalMarketArrivalV2[] = records.map((record) => {
    const source = epoch.sources.find((candidate) => Object.values(candidate.topics).includes(record.record.topic))
    const verified = verifyOriginalMarketArrivalPayload(record, source)
    if (verified === undefined || verified.rawBytes === null) throw new Error('Expected verified fixture record')
    return {
      schemaVersion: 'bayn.original-market-arrival.v2',
      availableAtMs: record.availableAtMs,
      record: { ...record.record, value: verified.value },
      originalTransport: record.originalTransport,
      rawValueBase64: verified.rawBytes.toString('base64'),
      receipt: record.receipt,
    }
  })

  const v1Chunks: NativeArrivalChunk[] = []
  let prevV1Hash: string | null = null
  for (let ordinal = 0; ordinal < chunkCount; ordinal++) {
    const subset = v1Records.slice(ordinal * splitSize, (ordinal + 1) * splitSize)
    if (subset.length === 0) continue
    const utf8 = Buffer.from(subset.map((r) => `${JSON.stringify(r)}\n`).join(''), 'utf8')
    const compressed = gzipSync(utf8, { level: 6 })
    const header: NativeArrivalChunkHeaderV1 = {
      schemaVersion: 'bayn.native-arrival-chunk.v1',
      captureId: epoch.captureId,
      ordinal: v1Chunks.length,
      previousHash: prevV1Hash,
      firstConsumerSequence: subset[0]!.receipt.consumerSequence,
      lastConsumerSequence: subset.at(-1)!.receipt.consumerSequence,
      firstAvailableAtMs: subset[0]!.availableAtMs,
      lastAvailableAtMs: subset.at(-1)!.availableAtMs,
      uncompressedBytes: utf8.byteLength,
      recordsHash: sha256(utf8),
      compressedHash: sha256(compressed),
    }
    const contentHash = Result.getOrThrow(canonicalHashV1Result(header))
    v1Chunks.push({ header, contentHash, compressed })
    prevV1Hash = contentHash
  }

  return { epoch, records, v2Chunks, v1Chunks }
}

const seedSealedEpoch = (
  sql: PgClient.PgClient,
  epoch: NativeArrivalEpoch,
  chunks: readonly NativeArrivalChunk[],
  recordCount: number,
  status: 'STOPPED' | 'INCOMPLETE' = 'STOPPED',
) =>
  Effect.gen(function* () {
    const store = makeNativeArrivalStore(sql)
    yield* store.begin(epoch)
    yield* store.append(chunks)
    const last = chunks.at(-1)
    if (last === undefined) throw new Error('Expected at least one chunk')
    yield* store.end({
      captureId: epoch.captureId,
      status,
      observedConsumerSequence: status === 'STOPPED' ? recordCount : recordCount + 1,
      durableConsumerSequence: recordCount,
      lastChunkHash: last.contentHash,
      reason: status === 'STOPPED' ? null : 'TEST_UNRETAINED_INPUT',
      consumerScopeCompleted: status === 'STOPPED',
    })
  })

describePostgres('PostgreSQL native arrival cold archive receipts and gated purge', () => {
  let template: PostgresTestTemplate
  let database: PostgresTestDatabase
  let runtime: ReturnType<typeof makeRuntime>
  let mockS3: MockS3Server
  let s3: S3SigV4Client

  const bucket = 'bayn-cold-archive'
  const accessKeyId = 'BAYNPGARCHIVEKEY01'
  const secretAccessKey = 'bayn-pg-archive-secret-key-xyz'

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
    runtime = makeRuntime(database.url, 15_000)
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

  test('archives both legacy v1 gzip and Wave 19B v2 zstd sealed epochs with full-GET SHA-256 readback and idempotent recovery', async () => {
    const v1Data = buildEpochVariant('legacy-v1', 2)
    const v2Data = buildEpochVariant('wave19b-v2', 2)

    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* seedSealedEpoch(sql, v1Data.epoch, v1Data.v1Chunks, v1Data.records.length)
        yield* seedSealedEpoch(sql, v2Data.epoch, v2Data.v2Chunks, v2Data.records.length)

        // With minAgeDays=14 at current time, freshly sealed epochs are not yet eligible; 15 days later they are.
        const now = yield* DateTime.now
        expect(yield* listArchivableSealedNativeArrivalEpochs(sql, { minAgeDays: 14, now })).toEqual([])
        const future = DateTime.makeUnsafe(DateTime.toEpochMillis(now) + 15 * 86_400_000)
        const eligible = yield* listArchivableSealedNativeArrivalEpochs(sql, { minAgeDays: 14, now: future })
        expect(eligible.map((item) => item.captureId).toSorted()).toEqual(
          [v1Data.epoch.captureId, v2Data.epoch.captureId].toSorted(),
        )

        // 1. Archive legacy v1 gzip epoch.
        const archivedV1 = yield* archiveSealedNativeArrivalEpoch(sql, s3, {
          captureId: v1Data.epoch.captureId,
          now: future,
        })
        expect(archivedV1.status).toBe('archived')
        if (archivedV1.status !== 'archived') throw new Error('Expected archived v1 result')
        expect(archivedV1.arrivalsFile).toBe('arrivals.ndjson.gz')
        expect(archivedV1.receipt.chunkSchemaVersion).toBe('bayn.native-arrival-chunk.v1')
        expect(archivedV1.receipt.throughOrdinal).toBe(v1Data.v1Chunks.length - 1)
        expect(archivedV1.receipt.finalChunkHash).toBe(v1Data.v1Chunks.at(-1)!.contentHash)
        expect(archivedV1.receipt.dataS3Uri).toBe(
          `s3://${bucket}/native-arrival/v1/${v1Data.epoch.captureId}/arrivals.ndjson.gz`,
        )

        const v1StoredData = mockS3.objects.get(`native-arrival/v1/${v1Data.epoch.captureId}/arrivals.ndjson.gz`)
        expect(v1StoredData).toBeDefined()
        expect(sha256(v1StoredData!.bytes)).toBe(archivedV1.receipt.dataSha256)
        expect(v1StoredData!.bytes.byteLength).toBe(archivedV1.receipt.dataBytes)
        expect(mockS3.objects.has(`native-arrival/v1/${v1Data.epoch.captureId}/export-manifest.json`)).toBe(true)
        expect(mockS3.objects.has(`native-arrival/v1/${v1Data.epoch.captureId}/interval-receipt.json`)).toBe(true)
        expect(mockS3.objects.has(`native-arrival/v1/${v1Data.epoch.captureId}/source.json`)).toBe(true)
        expect(mockS3.objects.has(`native-arrival/v1/${v1Data.epoch.captureId}/source-receipt.json`)).toBe(true)

        // 2. Archive Wave 19B v2 zstd epoch.
        const archivedV2 = yield* archiveSealedNativeArrivalEpoch(sql, s3, {
          captureId: v2Data.epoch.captureId,
          now: future,
        })
        expect(archivedV2.status).toBe('archived')
        if (archivedV2.status !== 'archived') throw new Error('Expected archived v2 result')
        expect(archivedV2.arrivalsFile).toBe('arrivals.ndjson.zst')
        expect(archivedV2.receipt.chunkSchemaVersion).toBe('bayn.native-arrival-chunk.v2')
        expect(archivedV2.receipt.dataS3Uri).toBe(
          `s3://${bucket}/native-arrival/v1/${v2Data.epoch.captureId}/arrivals.ndjson.zst`,
        )
        const v2StoredData = mockS3.objects.get(`native-arrival/v1/${v2Data.epoch.captureId}/arrivals.ndjson.zst`)
        expect(v2StoredData).toBeDefined()
        expect(sha256(v2StoredData!.bytes)).toBe(archivedV2.receipt.dataSha256)

        // 3. Re-running archive on already archived epoch is idempotent.
        const replay = yield* archiveSealedNativeArrivalEpoch(sql, s3, {
          captureId: v2Data.epoch.captureId,
          now: future,
        })
        expect(replay).toEqual({ status: 'already-archived', receipt: archivedV2.receipt })

        // 4. Listing without includeArchived returns empty; with includeArchived returns both unpurged epochs.
        expect(yield* listArchivableSealedNativeArrivalEpochs(sql, { minAgeDays: 14, now: future })).toEqual([])
        const readyForPurge = yield* listArchivableSealedNativeArrivalEpochs(sql, {
          minAgeDays: 14,
          includeArchived: true,
          now: future,
        })
        expect(readyForPurge.every((item) => item.alreadyArchived)).toBe(true)
        expect(readyForPurge).toHaveLength(2)
      }),
    )
  }, 30_000)

  test.each(['STOPPED', 'INCOMPLETE'] as const)(
    'reads identical chunk hashes, export cuts and valuation frontiers after purging a %s capture',
    async (status) => {
      const { epoch, records, v1Chunks, v2Chunks } = buildEpochVariant(status, 3, {}, 5)
      const chunks = status === 'STOPPED' ? v1Chunks : v2Chunks
      const { captureId, build } = epoch
      const definition = {
        ...registrationFixture().policies[0]!,
        sourceRevision: build.sourceRevision,
        imageDigest: build.imageDigest.slice('sha256:'.length),
        strategyHash: build.strategyBehaviorHash,
        parametersHash: build.strategyParameterHash,
      }
      const before = new Date(records[0]!.availableAtMs + 1).toISOString()
      const last = new Date(records.at(-1)!.availableAtMs).toISOString()
      const acquire = acquireValuationQuotes(
        definition,
        [before, last].map((at) => ({ at, symbols: ['SPY'] })),
      )
      const envConfig = ConfigProvider.fromUnknown({
        BAYN_POSTGRES_URL: database.url,
        BAYN_POSTGRES_TLS: 'false',
        BAYN_RESEARCH_CAPTURE_ENDPOINT: mockS3.endpoint,
        BAYN_RESEARCH_CAPTURE_BUCKET: bucket,
        AWS_ACCESS_KEY_ID: accessKeyId,
        AWS_SECRET_ACCESS_KEY: secretAccessKey,
      })
      await runtime.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const sql = yield* PgClient.PgClient
            const fs = yield* FileSystem.FileSystem
            const root = yield* fs.makeTempDirectoryScoped()
            const dataFile = status === 'STOPPED' ? 'arrivals.ndjson.gz' : 'arrivals.ndjson.zst'
            const exportPrefix = (name: string, ordinal: number) =>
              Effect.gen(function* () {
                const out = `${root}/${name}`
                yield* runNativeArrivalExportCommand([
                  '--capture-id',
                  captureId,
                  '--through-ordinal',
                  String(ordinal),
                  '--output',
                  out,
                ])
                return yield* Effect.forEach(
                  [dataFile, 'export-manifest.json', 'interval-receipt.json', 'source.json'],
                  (file) => fs.readFile(`${out}/${file}`).pipe(Effect.map(sha256)),
                )
              })
            yield* seedSealedEpoch(sql, epoch, chunks, records.length, status)
            const snapshot = forwardPerformanceSnapshot(sql).withTransaction(acquire)
            const quotes = snapshot.pipe(Effect.flatMap((source) => source.verify))
            const beforeTransfer = yield* snapshot
            const hot = yield* beforeTransfer.verify
            expect(hot.get(before)?.get('SPY')?.source.frontier.consumerSequence).toBe(records.length)
            expect(hot.get(last)?.get('SPY')).toBeUndefined()
            const prefix = yield* exportPrefix('prefix', 0)
            const full = yield* exportPrefix('full', chunks.length - 1)
            yield* archiveSealedNativeArrivalEpoch(sql, s3, { captureId })

            const requestsBeforeSnapshot = mockS3.requests.length
            const afterTransfer = yield* snapshot
            expect(mockS3.requests).toHaveLength(requestsBeforeSnapshot)
            const key = `native-arrival/v1/${captureId}/${dataFile}`
            const stored = mockS3.objects.get(key)!
            mockS3.objects.delete(key)
            expect(yield* beforeTransfer.verify).toEqual(hot)
            expect(Exit.isFailure(yield* Effect.exit(afterTransfer.verify))).toBe(true)
            expect(Exit.isFailure(yield* Effect.exit(quotes))).toBe(true)
            expect(Exit.isFailure(yield* Effect.exit(exportPrefix('missing', 0)))).toBe(true)
            mockS3.objects.set(key, { ...stored, bytes: Buffer.concat(chunks.toReversed().map((c) => c.compressed)) })
            expect(Exit.isFailure(yield* Effect.exit(quotes))).toBe(true)
            mockS3.objects.set(key, { ...stored, bytes: stored.bytes.slice(0, -1) })
            const earlyMark = new Date(records[0]!.availableAtMs - 1).toISOString()
            expect(
              Exit.isFailure(
                yield* Effect.exit(
                  acquireValuationQuotes(definition, [{ at: earlyMark, symbols: ['SPY'] }]).pipe(
                    Effect.flatMap((source) => source.verify),
                  ),
                ),
              ),
            ).toBe(true)
            mockS3.objects.set(key, stored)
            mockS3.corruptGetKeys.add(key)
            expect(Exit.isFailure(yield* Effect.exit(exportPrefix('corrupt', 0)))).toBe(true)
            expect(yield* fs.exists(`${root}/corrupt/source-receipt.json`)).toBe(false)
            mockS3.corruptGetKeys.clear()
            const indexKey = `native-arrival/v1/${captureId}/archive-index.json`
            mockS3.corruptGetKeys.add(indexKey)
            expect(Exit.isFailure(yield* Effect.exit(quotes))).toBe(true)
            mockS3.corruptGetKeys.clear()
            expect(yield* quotes).toEqual(hot)
            expect((yield* purgeArchivedNativeArrivalChunks(sql, s3, { captureId, batchSize: 1 })).deletedChunks).toBe(
              chunks.length,
            )
            expect(yield* Stream.runCollect((yield* resolveNativeArrivalChunks(sql, epoch)).chunks)).toEqual(chunks)
            expect(yield* quotes).toEqual(hot)
            expect(yield* exportPrefix('cold-prefix', 0)).toEqual(prefix)
            expect(yield* exportPrefix('cold-full', chunks.length - 1)).toEqual(full)
            expect(yield* beforeTransfer.verify).toEqual(hot)
            expect(yield* afterTransfer.verify).toEqual(hot)

            // Ties must still select the first capture by ID when the journal and archive overlap.
            const second = buildEpochVariant('tie-' + status, 3, build, 5)
            yield* seedSealedEpoch(sql, second.epoch, second.v2Chunks, second.records.length)
            const tied = yield* quotes
            expect(tied.get(before)?.get('SPY')?.source.epoch.captureId).toBe(
              [captureId, second.epoch.captureId].sort()[0],
            )
            yield* archiveSealedNativeArrivalEpoch(sql, s3, { captureId: second.epoch.captureId })
            expect(yield* quotes).toEqual(tied)
          }),
        ).pipe(Effect.provideService(ConfigProvider.ConfigProvider, envConfig)),
      )
    },
    30_000,
  )

  test.each([true, false])(
    'retiring verified arrivals fails closed and preserves other captures (retained row set %s)',
    async (retain) => {
      const load = (name: string) =>
        Bun.file(new URL(`../../tools/operations/native-arrival-retirement/${name}.sql`, import.meta.url)).text()
      const [input, prepare, swap, retire] = await Promise.all([
        load('input'),
        load('prepare'),
        load('swap'),
        load('retire'),
      ])
      const discard = buildEpochVariant('discard', 3)
      const keep = buildEpochVariant('keep', 3)
      const { captureId, build } = discard.epoch
      const definition = {
        ...registrationFixture().policies[0]!,
        sourceRevision: build.sourceRevision,
        imageDigest: build.imageDigest.slice(7),
        strategyHash: build.strategyBehaviorHash,
        parametersHash: build.strategyParameterHash,
      }
      await runtime.runPromise(
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          yield* seedSealedEpoch(sql, discard.epoch, discard.v1Chunks, discard.records.length, 'INCOMPLETE')
          if (retain) yield* seedSealedEpoch(sql, keep.epoch, keep.v2Chunks, keep.records.length)
          const prepareCut = (digest: string) =>
            sql.withTransaction(
              Effect.gen(function* () {
                yield* sql.unsafe(input)
                yield* sql`SET LOCAL TIME ZONE 'UTC'`
                yield* sql`INSERT INTO pg_temp.approved_native_retirements
            SELECT e.capture_id, e.content_hash, s.payload->>'status', s.payload->>'lastChunkHash',
              (s.payload->>'durableConsumerSequence')::bigint, (s.payload->>'observedConsumerSequence')::bigint,
              (SELECT count(*) FROM native_arrival_chunks WHERE capture_id=e.capture_id),
              (SELECT sum(octet_length(compressed)) FROM native_arrival_chunks WHERE capture_id=e.capture_id),
              ${digest}, (SELECT encode(sha256(convert_to(coalesce(string_agg(to_jsonb(x)::text, E'\\n' ORDER BY experiment_id COLLATE "C"),''),'UTF8')),'hex') FROM research_experiments x), ${sha256('independent review')}
            FROM native_arrival_epochs e JOIN native_arrival_ends s USING(capture_id)
            WHERE e.capture_id = ${captureId}`
                yield* sql.unsafe(prepare)
              }),
            )
          expect(Exit.isFailure(yield* Effect.exit(prepareCut(sha256('incorrect'))))).toBe(true)
          const validDigest = sha256(discard.v1Chunks.map((c) => c.contentHash).join(''))
          yield* sql`CREATE VIEW native_arrival_consumer AS SELECT capture_id FROM native_arrival_chunks`
          expect(Exit.isFailure(yield* Effect.exit(prepareCut(validDigest)))).toBe(true)
          yield* sql`DROP VIEW native_arrival_consumer`
          yield* prepareCut(validDigest)
          for (const invalid of [
            sql.unsafe(retire),
            sql`DELETE FROM native_arrival_retirement_plan`,
            sql`SELECT copy_retained_native_arrivals(${captureId}, 1)`,
            sql`SELECT copy_retained_native_arrivals(${keep.epoch.captureId}, 257)`,
          ])
            expect(Exit.isFailure(yield* Effect.exit(invalid))).toBe(true)
          if (retain) {
            const copy = sql`SELECT copy_retained_native_arrivals(${keep.epoch.captureId}, 2) AS n`
            expect(yield* copy).toEqual([{ n: 2 }])
            expect(Exit.isFailure(yield* Effect.exit(sql.unsafe(swap)))).toBe(true)
            expect(yield* copy).toEqual([{ n: 1 }])
            expect(yield* copy).toEqual([{ n: 0 }])
          }
          const newHold = (cut: string) =>
            sql.withTransaction(
              Effect.gen(function* () {
                yield* sql`UPDATE research_experiments SET notes=${captureId} WHERE experiment_id='ALPHA-5A'`
                yield* sql.unsafe(cut)
              }),
            )
          expect(Exit.isFailure(yield* Effect.exit(newHold(swap)))).toBe(true)
          yield* sql.unsafe(swap)
          expect(Exit.isFailure(yield* Effect.exit(newHold(retire)))).toBe(true)
          if (retain)
            expect(yield* Stream.runCollect((yield* resolveNativeArrivalChunks(sql, keep.epoch)).chunks)).toEqual(
              keep.v2Chunks,
            )
          else expect(yield* sql`SELECT count(*)::int AS n FROM native_arrival_chunks`).toEqual([{ n: 0 }])
          expect(
            Exit.isFailure(yield* Effect.exit(resolveNativeArrivalChunks(sql, discard.epoch, { throughOrdinal: 0 }))),
          ).toBe(true)
          expect(
            Exit.isFailure(
              yield* Effect.exit(
                acquireValuationQuotes(definition, [
                  { at: new Date(discard.records[0]!.availableAtMs).toISOString(), symbols: ['SPY'] },
                ]),
              ),
            ),
          ).toBe(true)
          expect(yield* readNativeArrivalArchiveReceipt(sql, captureId)).toBeNull()
          expect(yield* sql`SELECT count(*)::int AS n FROM native_arrival_chunks_superseded`).toEqual([
            { n: retain ? 6 : 3 },
          ])
          for (const blocked of [
            sql`TRUNCATE native_arrival_chunks`,
            ...(retain ? [sql`DELETE FROM native_arrival_chunks`] : []),
            sql`TRUNCATE native_arrival_chunks_superseded`,
            sql`DELETE FROM native_arrival_chunks_superseded`,
            sql`INSERT INTO native_arrival_chunks SELECT * FROM native_arrival_chunks_superseded WHERE capture_id=${captureId}`,
          ])
            expect(Exit.isFailure(yield* Effect.exit(blocked))).toBe(true)
          yield* sql.unsafe(retire)
          expect(yield* sql`SELECT count(*)::int AS n FROM native_arrival_retirements`).toEqual([{ n: 1 }])
          expect(yield* sql`SELECT to_regclass('native_arrival_chunks_superseded') IS NULL AS removed`).toEqual([
            { removed: true },
          ])
          expect(Exit.isFailure(yield* Effect.exit(sql.unsafe(retire)))).toBe(true)
          const next = buildEpochVariant('future')
          yield* seedSealedEpoch(sql, next.epoch, next.v2Chunks, next.records.length)
          expect(yield* Stream.runCollect((yield* resolveNativeArrivalChunks(sql, next.epoch)).chunks)).toEqual(
            next.v2Chunks,
          )
        }),
      )
    },
    30_000,
  )

  test('fails closed and writes zero archive receipts or deletions if S3 readback SHA-256 is corrupted', async () => {
    const v2Data = buildEpochVariant('corrupt-readback', 2)
    const dataKey = `native-arrival/v1/${v2Data.epoch.captureId}/arrivals.ndjson.zst`

    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* seedSealedEpoch(sql, v2Data.epoch, v2Data.v2Chunks, v2Data.records.length)
        const chunksBefore =
          yield* sql`SELECT count(*)::int AS count FROM public.native_arrival_chunks WHERE capture_id = ${v2Data.epoch.captureId}`
        expect(chunksBefore).toEqual([{ count: v2Data.v2Chunks.length }])

        // Inject 1-byte corruption on S3 GET readback of the archived data stream.
        mockS3.corruptGetKeys.add(dataKey)
        const failed = yield* Effect.exit(
          archiveSealedNativeArrivalEpoch(sql, s3, { captureId: v2Data.epoch.captureId }),
        )
        expect(Exit.isFailure(failed)).toBe(true)

        // ZERO receipts committed and ZERO chunks deleted!
        expect(yield* readNativeArrivalArchiveReceipt(sql, v2Data.epoch.captureId)).toBeNull()
        expect(
          yield* sql`SELECT count(*)::int AS count FROM public.native_arrival_chunks WHERE capture_id = ${v2Data.epoch.captureId}`,
        ).toEqual([{ count: v2Data.v2Chunks.length }])

        // Once corruption is cleared, retry cleanly recovers over existing immutable S3 objects (412 -> full-GET verified)!
        mockS3.corruptGetKeys.delete(dataKey)
        const recovered = yield* archiveSealedNativeArrivalEpoch(sql, s3, { captureId: v2Data.epoch.captureId })
        expect(recovered.status).toBe('archived')
        expect(yield* readNativeArrivalArchiveReceipt(sql, v2Data.epoch.captureId)).not.toBeNull()
      }),
    )
  }, 30_000)

  test('excludes epochs protected by an active or recent system_qualification_registrations window', async () => {
    const nowMs = Date.now()
    const registeredAt = new Date(nowMs - 5_000).toISOString()
    const history = {
      schemaVersion: 'bayn.system-qualification-history.v1' as const,
      program: 'BAYN_SYSTEM_QUALIFICATION' as const,
      historySourceHash: sha256('cold-archive-qual-history-source'),
      auditedAt: new Date(nowMs - 60_000).toISOString(),
      attempts: [],
    }
    const baseReg = preparedAlphaRegistrationFixture(nativeRegistrationFixture(registrationFixture(registeredAt, 2)))
    const candidate = baseReg.policies.find((policy) => policy.policy === JevResearchPolicy.Candidate)
    if (candidate === undefined) throw new Error('Expected Candidate policy in preparedAlphaRegistrationFixture')

    const protectedData = buildEpochVariant('qual-protected', 2, {
      sourceRevision: candidate.sourceRevision,
      imageDigest: `sha256:${candidate.imageDigest}`,
      strategyBehaviorHash: candidate.strategyHash,
      strategyParameterHash: candidate.parametersHash,
    })
    const unprotectedData = buildEpochVariant('qual-unprotected', 2)

    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* seedSealedEpoch(sql, protectedData.epoch, protectedData.v2Chunks, protectedData.records.length)
        yield* seedSealedEpoch(sql, unprotectedData.epoch, unprotectedData.v2Chunks, unprotectedData.records.length)

        // Register a real prospective system qualification whose Candidate policy matches protectedData.epoch.build.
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

        const lastCloseMs = Date.parse(registration.calendar.sessions.at(-1)!.closeAt)
        // Inside qualification protection window (3 days after last_close_at, grace = 7 days):
        const withinProtection = DateTime.makeUnsafe(lastCloseMs + 3 * 86_400_000)
        const eligibleDuringProtection = yield* listArchivableSealedNativeArrivalEpochs(sql, {
          minAgeDays: 0,
          qualificationGraceDays: 7,
          now: withinProtection,
        })
        expect(eligibleDuringProtection.map((row) => row.captureId)).toEqual([unprotectedData.epoch.captureId])

        // Direct archive call against the protected epoch also fails closed.
        const blocked = yield* Effect.exit(
          archiveSealedNativeArrivalEpoch(sql, s3, {
            captureId: protectedData.epoch.captureId,
            qualificationGraceDays: 7,
            now: withinProtection,
          }),
        )
        expect(Exit.isFailure(blocked)).toBe(true)

        // After protection grace window expires (8 days after last_close_at):
        const afterProtection = DateTime.makeUnsafe(lastCloseMs + 8 * 86_400_000)
        const eligibleAfterProtection = yield* listArchivableSealedNativeArrivalEpochs(sql, {
          minAgeDays: 0,
          qualificationGraceDays: 7,
          now: afterProtection,
        })
        expect(eligibleAfterProtection.map((row) => row.captureId).toSorted()).toEqual(
          [protectedData.epoch.captureId, unprotectedData.epoch.captureId].toSorted(),
        )
      }),
    )
  }, 30_000)

  test('enforces strict immutability triggers, gated multi-batch purge, and controller observation archive immutability', async () => {
    const archivedEpoch = buildEpochVariant('purge-target', 3)
    const unarchivedEpoch = buildEpochVariant('unarchived-keep', 2)

    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* seedSealedEpoch(sql, archivedEpoch.epoch, archivedEpoch.v2Chunks, archivedEpoch.records.length)
        yield* seedSealedEpoch(sql, unarchivedEpoch.epoch, unarchivedEpoch.v2Chunks, unarchivedEpoch.records.length)
        expect(archivedEpoch.v2Chunks).toHaveLength(3)

        const dummySha = 'a'.repeat(64)
        const validUri = `s3://${bucket}/native-arrival/v1/${archivedEpoch.epoch.captureId}/arrivals.ndjson.zst`

        // 1. BEFORE INSERT guard on native_arrival_archives rejects partial through_ordinal and wrong final_chunk_hash.
        const wrongHashInsert = yield* Effect.exit(
          sql`INSERT INTO public.native_arrival_archives (
            capture_id, schema_version, chunk_schema_version, through_ordinal, final_chunk_hash,
            data_s3_uri, data_sha256, data_bytes, manifest_s3_uri, manifest_sha256,
            source_receipt_s3_uri, source_receipt_sha256, verified_at
          ) VALUES (
            ${archivedEpoch.epoch.captureId}, 'bayn.native-arrival-archive.v1', 'bayn.native-arrival-chunk.v2',
            2, ${dummySha}, ${validUri}, ${dummySha}, 100, ${validUri}, ${dummySha}, ${validUri}, ${dummySha}, now()
          )`,
        )
        expect(Exit.isFailure(wrongHashInsert)).toBe(true)

        const partialOrdinalInsert = yield* Effect.exit(
          sql`INSERT INTO public.native_arrival_archives (
            capture_id, schema_version, chunk_schema_version, through_ordinal, final_chunk_hash,
            data_s3_uri, data_sha256, data_bytes, manifest_s3_uri, manifest_sha256,
            source_receipt_s3_uri, source_receipt_sha256, verified_at
          ) VALUES (
            ${archivedEpoch.epoch.captureId}, 'bayn.native-arrival-archive.v1', 'bayn.native-arrival-chunk.v2',
            1, ${archivedEpoch.v2Chunks[1]!.contentHash}, ${validUri}, ${dummySha}, 100,
            ${validUri}, ${dummySha}, ${validUri}, ${dummySha}, now()
          )`,
        )
        expect(Exit.isFailure(partialOrdinalInsert)).toBe(true)

        // 2. Archive archivedEpoch cleanly (unarchivedEpoch remains unarchived).
        const archived = yield* archiveSealedNativeArrivalEpoch(sql, s3, {
          captureId: archivedEpoch.epoch.captureId,
        })
        expect(archived.status).toBe('archived')

        // 3. Plain DELETE / UPDATE / TRUNCATE on native_arrival_chunks STILL fails closed even after archiving!
        expect(
          Exit.isFailure(
            yield* Effect.exit(
              sql`DELETE FROM public.native_arrival_chunks WHERE capture_id = ${archivedEpoch.epoch.captureId}`,
            ),
          ),
        ).toBe(true)
        expect(
          Exit.isFailure(
            yield* Effect.exit(
              sql.withTransaction(
                Effect.gen(function* () {
                  yield* sql`SET LOCAL bayn.allow_archived_chunk_purge = 'on'`
                  yield* sql`UPDATE public.native_arrival_chunks SET ordinal = ordinal WHERE capture_id = ${archivedEpoch.epoch.captureId}`
                }),
              ),
            ),
          ),
        ).toBe(true)
        expect(
          Exit.isFailure(
            yield* Effect.exit(
              sql.withTransaction(
                Effect.gen(function* () {
                  yield* sql`SET LOCAL bayn.allow_archived_chunk_purge = 'on'`
                  yield* sql`TRUNCATE public.native_arrival_chunks`
                }),
              ),
            ),
          ),
        ).toBe(true)

        // 4. DELETE WITH bayn.allow_archived_chunk_purge = 'on' STILL fails closed for unarchived epochs!
        expect(
          Exit.isFailure(
            yield* Effect.exit(
              sql.withTransaction(
                Effect.gen(function* () {
                  yield* sql`SET LOCAL bayn.allow_archived_chunk_purge = 'on'`
                  yield* sql`DELETE FROM public.native_arrival_chunks WHERE capture_id = ${unarchivedEpoch.epoch.captureId}`
                }),
              ),
            ),
          ),
        ).toBe(true)

        // 5. Purge fails closed with ZERO chunks deleted if S3 readback recheck detects corruption!
        const archivedDataKey = `native-arrival/v1/${archivedEpoch.epoch.captureId}/arrivals.ndjson.zst`
        mockS3.corruptGetKeys.add(archivedDataKey)
        const corruptedPurge = yield* Effect.exit(
          purgeArchivedNativeArrivalChunks(sql, s3, {
            captureId: archivedEpoch.epoch.captureId,
            batchSize: 1,
          }),
        )
        expect(Exit.isFailure(corruptedPurge)).toBe(true)
        expect(
          yield* sql`SELECT count(*)::int AS count FROM public.native_arrival_chunks WHERE capture_id = ${archivedEpoch.epoch.captureId}`,
        ).toEqual([{ count: 3 }])
        mockS3.corruptGetKeys.delete(archivedDataKey)

        // 6. Gated multi-batch purge deletes ONLY archivedEpoch's 3 chunks (batchSize=1 -> 3 batches).
        const purged = yield* purgeArchivedNativeArrivalChunks(sql, s3, {
          captureId: archivedEpoch.epoch.captureId,
          batchSize: 1,
        })
        expect(purged).toEqual({
          captureId: archivedEpoch.epoch.captureId,
          throughOrdinal: 2,
          deletedChunks: 3,
          batches: 3,
          readbackRechecked: true,
        })

        // Archived epoch chunks are purged; unarchived epoch chunks remain 100% intact.
        expect(
          yield* sql`SELECT count(*)::int AS count FROM public.native_arrival_chunks WHERE capture_id = ${archivedEpoch.epoch.captureId}`,
        ).toEqual([{ count: 0 }])
        expect(
          yield* sql`SELECT count(*)::int AS count FROM public.native_arrival_chunks WHERE capture_id = ${unarchivedEpoch.epoch.captureId}`,
        ).toEqual([{ count: unarchivedEpoch.v2Chunks.length }])

        // Metadata & archive receipt tables remain 100% present and immutable!
        expect(
          yield* sql`SELECT count(*)::int AS count FROM public.native_arrival_epochs WHERE capture_id = ${archivedEpoch.epoch.captureId}`,
        ).toEqual([{ count: 1 }])
        expect(
          yield* sql`SELECT count(*)::int AS count FROM public.native_arrival_ends WHERE capture_id = ${archivedEpoch.epoch.captureId}`,
        ).toEqual([{ count: 1 }])
        expect(
          yield* sql`SELECT count(*)::int AS count FROM public.native_arrival_archives WHERE capture_id = ${archivedEpoch.epoch.captureId}`,
        ).toEqual([{ count: 1 }])
        for (const statement of [
          sql`UPDATE public.native_arrival_archives SET data_bytes = data_bytes`,
          sql`DELETE FROM public.native_arrival_archives`,
          sql`TRUNCATE public.native_arrival_archives`,
          sql`DELETE FROM public.native_arrival_ends WHERE capture_id = ${archivedEpoch.epoch.captureId}`,
          sql`DELETE FROM public.native_arrival_epochs WHERE capture_id = ${archivedEpoch.epoch.captureId}`,
        ]) {
          expect(Exit.isFailure(yield* Effect.exit(statement))).toBe(true)
        }

        // 7. execution_controller_observation_archives supports nullable recorded_from and zero-row partitions, and is strictly append-only.
        const obsUri = `s3://${bucket}/controller-observations/v1/legacy_pre_2026_12.ndjson.zst`
        yield* sql`INSERT INTO public.execution_controller_observation_archives (
          partition_name, schema_version, recorded_from, recorded_to, row_count,
          min_observation_id, max_observation_id, data_s3_uri, data_sha256, data_bytes, verified_at
        ) VALUES (
          'execution_controller_observations_legacy', 'bayn.controller-observation-archive.v1',
          NULL, '2026-12-01T00:00:00Z', 4200, 1, 4200, ${obsUri}, ${dummySha}, 8192, now()
        )`
        yield* sql`INSERT INTO public.execution_controller_observation_archives (
          partition_name, schema_version, recorded_from, recorded_to, row_count,
          min_observation_id, max_observation_id, data_s3_uri, data_sha256, data_bytes, verified_at
        ) VALUES (
          'execution_controller_observations_2026_12_01', 'bayn.controller-observation-archive.v1',
          '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z', 0, NULL, NULL, ${obsUri}, ${dummySha}, 64, now()
        )`
        for (const statement of [
          sql`UPDATE public.execution_controller_observation_archives SET row_count = 0`,
          sql`DELETE FROM public.execution_controller_observation_archives`,
          sql`TRUNCATE public.execution_controller_observation_archives`,
        ]) {
          expect(Exit.isFailure(yield* Effect.exit(statement))).toBe(true)
        }
      }),
    )
  }, 30_000)

  test('CLI argument parser enforces safe defaults and validates flags strictly', () => {
    const defaults = Result.getOrThrow(parseArchiveNativeArrivalsArgs([]))
    expect(defaults).toEqual({
      _tag: 'Run',
      captureId: undefined,
      minAgeDays: 14,
      qualificationGraceDays: 7,
      limit: 100,
      keyPrefix: 'native-arrival/v1',
      batchSize: 256,
      apply: false,
      purge: false,
    })

    const help = Result.getOrThrow(parseArchiveNativeArrivalsArgs(['--help']))
    expect(help).toEqual({ _tag: 'Help' })

    const captureId = 'b'.repeat(64)
    const explicit = Result.getOrThrow(
      parseArchiveNativeArrivalsArgs([
        '--capture-id',
        captureId,
        '--min-age-days',
        '30',
        '--qualification-grace-days',
        '10',
        '--limit',
        '25',
        '--key-prefix',
        'custom/prefix',
        '--batch-size',
        '128',
        '--apply',
        '--purge',
      ]),
    )
    expect(explicit).toEqual({
      _tag: 'Run',
      captureId,
      minAgeDays: 30,
      qualificationGraceDays: 10,
      limit: 25,
      keyPrefix: 'custom/prefix',
      batchSize: 128,
      apply: true,
      purge: true,
    })

    expect(Result.isFailure(parseArchiveNativeArrivalsArgs(['--capture-id', 'not-a-sha']))).toBe(true)
    expect(Result.isFailure(parseArchiveNativeArrivalsArgs(['--batch-size', '0']))).toBe(true)
    expect(Result.isFailure(parseArchiveNativeArrivalsArgs(['--unknown']))).toBe(true)
  })

  test('CLI end-to-end supports default dry-run, --apply archive-only, and --apply --purge against PG 17 and mock S3', async () => {
    const cliEpoch = buildEpochVariant('cli-e2e', 2)
    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* seedSealedEpoch(sql, cliEpoch.epoch, cliEpoch.v2Chunks, cliEpoch.records.length)

        const envConfig = ConfigProvider.fromUnknown({
          BAYN_POSTGRES_URL: database.url,
          BAYN_POSTGRES_TLS: 'false',
          BAYN_RESEARCH_CAPTURE_ENDPOINT: mockS3.endpoint,
          BAYN_RESEARCH_CAPTURE_BUCKET: bucket,
          AWS_ACCESS_KEY_ID: accessKeyId,
          AWS_SECRET_ACCESS_KEY: secretAccessKey,
        })

        // 1. Default dry-run: zero S3 writes, zero DB archive receipts, zero chunk deletions.
        yield* runArchiveNativeArrivalsCommand(['--min-age-days', '0']).pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, envConfig),
        )
        expect(mockS3.objects.size).toBe(0)
        expect(yield* readNativeArrivalArchiveReceipt(sql, cliEpoch.epoch.captureId)).toBeNull()
        expect(
          yield* sql`SELECT count(*)::int AS count FROM public.native_arrival_chunks WHERE capture_id = ${cliEpoch.epoch.captureId}`,
        ).toEqual([{ count: cliEpoch.v2Chunks.length }])

        yield* runArchiveNativeArrivalsCommand(['--capture-id', cliEpoch.epoch.captureId, '--apply']).pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, envConfig),
        )
        expect(mockS3.objects.size).toBe(0)

        // 2. --apply without --purge: archives & verifies full-GET SHA-256, deletes zero chunks.
        yield* runArchiveNativeArrivalsCommand([
          '--capture-id',
          cliEpoch.epoch.captureId,
          '--min-age-days',
          '0',
          '--apply',
        ]).pipe(Effect.provideService(ConfigProvider.ConfigProvider, envConfig))
        expect(mockS3.objects.size).toBe(6)
        expect(yield* readNativeArrivalArchiveReceipt(sql, cliEpoch.epoch.captureId)).not.toBeNull()
        expect(
          yield* sql`SELECT count(*)::int AS count FROM public.native_arrival_chunks WHERE capture_id = ${cliEpoch.epoch.captureId}`,
        ).toEqual([{ count: cliEpoch.v2Chunks.length }])

        // 3. --apply --purge: re-verifies S3 readback and deletes archived chunks in bounded batches.
        yield* runArchiveNativeArrivalsCommand(['--min-age-days', '0', '--apply', '--purge', '--batch-size', '1']).pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, envConfig),
        )
        expect(
          yield* sql`SELECT count(*)::int AS count FROM public.native_arrival_chunks WHERE capture_id = ${cliEpoch.epoch.captureId}`,
        ).toEqual([{ count: 0 }])
        expect(yield* readNativeArrivalArchiveReceipt(sql, cliEpoch.epoch.captureId)).not.toBeNull()
      }),
    )
  }, 30_000)

  test('archives and purges sealed epochs containing valid Kafka tombstones without weakening replay openBacktestSource()', async () => {
    const tombstoneBase = buildEpochVariant('tombstone-sealed', 2)
    const lastNormal = tombstoneBase.records.at(-1)
    if (lastNormal === undefined) throw new Error('Expected non-empty fixture records')

    // Append a valid terminal Kafka tombstone record exactly as market-data/streaming/kafka.ts observes before sealing.
    const tombstoneRecord = nativeArrival(tombstoneBase.epoch, {
      record: {
        topic: lastNormal.record.topic,
        partition: lastNormal.record.partition,
        offset: String(BigInt(lastNormal.record.offset) + 1n),
        timestampMs: lastNormal.availableAtMs + 1,
        leaderEpoch: 0,
        value: '',
        tombstone: true,
        rawValue: null,
        rawByteLength: null,
        rawValueSha256: null,
      },
      availableAtMs: lastNormal.availableAtMs + 1,
      consumerSequence: lastNormal.receipt.consumerSequence + 1,
      projectionSequence: lastNormal.receipt.projectionSequence,
      disposition: CaptureDisposition.Rejected,
      assignmentInvalidated: false,
    })
    const allRecords = [...tombstoneBase.records, tombstoneRecord]
    const split = Math.ceil(tombstoneBase.records.length / 2)
    const chunk0 = Result.getOrThrow(makeNativeArrivalChunk(tombstoneBase.epoch, 0, null, allRecords.slice(0, split)))
    const chunk1 = Result.getOrThrow(
      makeNativeArrivalChunk(tombstoneBase.epoch, 1, chunk0.contentHash, allRecords.slice(split)),
    )
    const tombstoneChunks = [chunk0, chunk1]

    // Seed a second normal epoch right after it to prove sequential CLI archiving is not blocked by tombstone epochs.
    const subsequentEpoch = buildEpochVariant('after-tombstone', 2)

    await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        yield* seedSealedEpoch(sql, tombstoneBase.epoch, tombstoneChunks, allRecords.length)
        yield* seedSealedEpoch(sql, subsequentEpoch.epoch, subsequentEpoch.v2Chunks, subsequentEpoch.records.length)

        const envConfig = ConfigProvider.fromUnknown({
          BAYN_POSTGRES_URL: database.url,
          BAYN_POSTGRES_TLS: 'false',
          BAYN_RESEARCH_CAPTURE_ENDPOINT: mockS3.endpoint,
          BAYN_RESEARCH_CAPTURE_BUCKET: bucket,
          AWS_ACCESS_KEY_ID: accessKeyId,
          AWS_SECRET_ACCESS_KEY: secretAccessKey,
        })

        // Sequential CLI run archives AND purges BOTH the tombstone epoch and the subsequent epoch cleanly!
        yield* runArchiveNativeArrivalsCommand(['--min-age-days', '0', '--apply', '--purge', '--batch-size', '1']).pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, envConfig),
        )

        const tombstoneReceipt = yield* readNativeArrivalArchiveReceipt(sql, tombstoneBase.epoch.captureId)
        const subsequentReceipt = yield* readNativeArrivalArchiveReceipt(sql, subsequentEpoch.epoch.captureId)
        expect(tombstoneReceipt).not.toBeNull()
        expect(subsequentReceipt).not.toBeNull()
        expect(
          yield* sql`SELECT count(*)::int AS count FROM public.native_arrival_chunks WHERE capture_id IN (${tombstoneBase.epoch.captureId}, ${subsequentEpoch.epoch.captureId})`,
        ).toEqual([{ count: 0 }])

        // Prove replay eligibility in openBacktestSource() STILL strictly rejects the archived tombstone file!
        const baseKey = `native-arrival/v1/${tombstoneBase.epoch.captureId}`
        const storedArrivals = mockS3.objects.get(`${baseKey}/arrivals.ndjson.zst`)
        const storedSource = mockS3.objects.get(`${baseKey}/source.json`)
        const storedReceipt = mockS3.objects.get(`${baseKey}/source-receipt.json`)
        expect(storedArrivals).toBeDefined()
        expect(storedSource).toBeDefined()
        expect(storedReceipt).toBeDefined()

        const replayExit = yield* Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem
            const path = yield* Path.Path
            const tmp = yield* fs.makeTempDirectoryScoped({ prefix: 'bayn-tombstone-replay-check-' })
            const arrivalsFilePath = path.join(tmp, 'arrivals.ndjson.zst')
            yield* fs.writeFile(arrivalsFilePath, storedArrivals!.bytes)
            const sourceManifest = yield* Effect.fromResult(
              validateBacktestSourceManifest(JSON.parse(new TextDecoder().decode(storedSource!.bytes))),
            )
            const receiptText = new TextDecoder().decode(storedReceipt!.bytes)
            const validatedReceipt = yield* Effect.fromResult(
              validateBacktestSourceReceipt(receiptText, sha256(receiptText)),
            )
            return yield* Effect.exit(
              openBacktestSource(
                arrivalsFilePath,
                sourceManifest,
                sourceManifest.deliveryModel.schemaVersion === 'bayn.original-capture-arrivals.v1'
                  ? sourceManifest.deliveryModel.exportManifestHash
                  : sha256('unused'),
                validatedReceipt,
              ),
            )
          }),
        )
        expect(Exit.isFailure(replayExit)).toBe(true)
      }),
    )
  }, 30_000)
})
