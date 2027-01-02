import { expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { Cause, Deferred, Effect, Fiber, FileSystem, Path, Result, Stream } from 'effect'
import { gunzipSync, gzipSync, zstdDecompressSync } from 'node:zlib'

import { canonicalHashV1Result, sha256 } from '../hash'
import { verifyOriginalMarketArrivalPayload, type OriginalMarketArrivalV2 } from '../market-data/streaming/historical'
import {
  makeNativeArrivalChunk,
  type NativeArrivalChunk,
  type NativeArrivalChunkHeaderV1,
} from '../market-data/streaming/native-arrival'
import { nativeArrivalExportFixture as fixture } from './native-arrival-export.test-support'
import { parseNativeArrivalExportArgs } from '../native-arrival-export-command'
import { exportNativeArrivalPrefix } from './native-arrival-export'
import {
  openBacktestSource,
  ReplaySourceFailure,
  validateBacktestSourceManifest,
  validateBacktestSourceReceipt,
} from './source'

test('exports exact zstd frames and validates the complete original prefix through the controls reader', async () => {
  const data = fixture()
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      const outputPath = path.join(root, 'export')
      const report = yield* exportNativeArrivalPrefix({
        ...data,
        throughOrdinal: 1,
        outputPath,
        chunks: Stream.fromIterable(data.chunks),
      })
      expect(report.encoding).toBe('ndjson-zstd')
      expect(report.arrivalsFile).toBe('arrivals.ndjson.zst')
      const bytes = yield* fs.readFile(path.join(outputPath, 'arrivals.ndjson.zst'))
      expect(bytes).toEqual(new Uint8Array(Buffer.concat(data.chunks.map((chunk) => Buffer.from(chunk.compressed)))))
      expect(zstdDecompressSync(bytes).toString()).toBe(
        data.records.map((record) => JSON.stringify(record) + '\n').join(''),
      )
      expect(report.recordCount).toBe(data.records.length)
      expect(report.dataSha256).toBe(sha256(bytes))
      expect(report.sourceReceiptSha256).toBe(
        sha256(yield* fs.readFileString(path.join(outputPath, 'source-receipt.json'))),
      )
      expect(Number((yield* fs.stat(outputPath)).mode) & 0o777).toBe(0o700)
      expect(Number((yield* fs.stat(path.join(outputPath, 'source-receipt.json'))).mode) & 0o777).toBe(0o600)
      const retry = yield* exportNativeArrivalPrefix({
        ...data,
        throughOrdinal: 1,
        outputPath,
        chunks: Stream.fromIterable(data.chunks),
      }).pipe(Effect.result)
      expect(Result.isFailure(retry)).toBe(true)
      expect(report.sourceReceiptSha256).toBe(
        sha256(yield* fs.readFileString(path.join(outputPath, 'source-receipt.json'))),
      )

      // Verify concatenated multi-frame RFC 8878 zstd export decodes cleanly in real Node 24 runtime via our multi-frame reader.
      const builtNodeReader = yield* Effect.promise(() =>
        Bun.build({
          entrypoints: [`${import.meta.dir}/../market-data/streaming/zstd-stream.ts`],
          target: 'node',
          outdir: path.join(root, 'node-zstd-reader'),
        }),
      )
      expect(builtNodeReader.success).toBe(true)
      const readerModulePath = path.join(root, 'node-zstd-reader', 'zstd-stream.js')
      const nodeCheck = Bun.spawn(
        [
          'node',
          '--input-type=module',
          '-e',
          `import { createReadStream } from 'node:fs';
import { pathToFileURL } from 'node:url';
const { createMultiFrameZstdDecompress } = await import(pathToFileURL(process.argv[1]).href);
const chunks = [];
const dec = createMultiFrameZstdDecompress();
dec.on('data', (c) => chunks.push(c));
await new Promise((res, rej) => {
  dec.on('end', res);
  dec.on('error', rej);
  createReadStream(process.argv[2], { highWaterMark: 13 }).pipe(dec);
});
const streamText = Buffer.concat(chunks).toString('utf8');
process.stdout.write(String(streamText.trimEnd().split('\\n').length));`,
          readerModulePath,
          path.join(outputPath, 'arrivals.ndjson.zst'),
        ],
        { stdout: 'pipe', stderr: 'pipe' },
      )
      const [nodeExit, nodeStdout, nodeStderr] = yield* Effect.promise(() =>
        Promise.all([nodeCheck.exited, new Response(nodeCheck.stdout).text(), new Response(nodeCheck.stderr).text()]),
      )
      expect({ nodeExit, nodeStderr }).toEqual({ nodeExit: 0, nodeStderr: '' })
      expect(Number(nodeStdout)).toBe(data.records.length)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

const makeLegacyV1ExportChunks = (data: ReturnType<typeof fixture>): readonly NativeArrivalChunk[] => {
  const legacyV2Records: OriginalMarketArrivalV2[] = data.records.map((record) => {
    const source = data.epoch.sources.find((candidate) => Object.values(candidate.topics).includes(record.record.topic))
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
  const split = Math.ceil(legacyV2Records.length / 2)
  const makeV1 = (ordinal: number, previousHash: string | null, subset: readonly OriginalMarketArrivalV2[]) => {
    const utf8 = Buffer.from(subset.map((r) => `${JSON.stringify(r)}\n`).join(''), 'utf8')
    const compressed = gzipSync(utf8, { level: 6 })
    const header: NativeArrivalChunkHeaderV1 = {
      schemaVersion: 'bayn.native-arrival-chunk.v1',
      captureId: data.epoch.captureId,
      ordinal,
      previousHash,
      firstConsumerSequence: subset[0]!.receipt.consumerSequence,
      lastConsumerSequence: subset.at(-1)!.receipt.consumerSequence,
      firstAvailableAtMs: subset[0]!.availableAtMs,
      lastAvailableAtMs: subset.at(-1)!.availableAtMs,
      uncompressedBytes: utf8.byteLength,
      recordsHash: sha256(utf8),
      compressedHash: sha256(compressed),
    }
    return {
      header,
      contentHash: Result.getOrThrow(canonicalHashV1Result(header)),
      compressed,
    } satisfies NativeArrivalChunk
  }
  const first = makeV1(0, null, legacyV2Records.slice(0, split))
  const second = makeV1(1, first.contentHash, legacyV2Records.slice(split))
  return [first, second]
}

test('exports homogeneous legacy v1 gzip epochs as arrivals.ndjson.gz and cleanly transcodes mixed v1+v2 epochs', async () => {
  const data = fixture()
  const legacyChunks = makeLegacyV1ExportChunks(data)
  const v1First = legacyChunks[0]!
  const v1Second = legacyChunks[1]!
  const split = v1First.header.lastConsumerSequence
  // Build a v2 second chunk chained cleanly to v1First, and a v1 second chunk chained cleanly to v2First.
  const v2ChainedAfterV1 = Result.getOrThrow(
    makeNativeArrivalChunk(data.epoch, 1, v1First.contentHash, data.records.slice(split)),
  )
  const v2First = data.chunks[0]!
  const v1SecondUtf8 = gunzipSync(v1Second.compressed)
  const v1SecondHeader: NativeArrivalChunkHeaderV1 = {
    ...(v1Second.header as NativeArrivalChunkHeaderV1),
    previousHash: v2First.contentHash,
  }
  const v1ChainedAfterV2: NativeArrivalChunk = {
    header: v1SecondHeader,
    contentHash: Result.getOrThrow(canonicalHashV1Result(v1SecondHeader)),
    compressed: v1Second.compressed,
  }

  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()

      // 1. Homogeneous v1 gzip epoch -> exact gzip bytes in arrivals.ndjson.gz.
      const legacyOut = path.join(root, 'legacy-v1')
      const legacyReport = yield* exportNativeArrivalPrefix({
        epoch: data.epoch,
        throughOrdinal: 1,
        outputPath: legacyOut,
        chunks: Stream.fromIterable(legacyChunks),
      })
      expect(legacyReport.encoding).toBe('ndjson-gzip')
      expect(legacyReport.arrivalsFile).toBe('arrivals.ndjson.gz')
      const legacyBytes = yield* fs.readFile(path.join(legacyOut, 'arrivals.ndjson.gz'))
      expect(legacyBytes).toEqual(new Uint8Array(Buffer.concat([v1First.compressed, v1Second.compressed])))
      expect(gunzipSync(legacyBytes).toString('utf8').trimEnd().split('\n')).toHaveLength(data.records.length)

      // 2. Mixed v1 (gzip) followed by v2 (zstd) -> transcoded to single valid ndjson-gzip stream.
      const mixedGzOut = path.join(root, 'mixed-v1-v2')
      const mixedGzReport = yield* exportNativeArrivalPrefix({
        epoch: data.epoch,
        throughOrdinal: 1,
        outputPath: mixedGzOut,
        chunks: Stream.fromIterable([v1First, v2ChainedAfterV1]),
      })
      expect(mixedGzReport.encoding).toBe('ndjson-gzip')
      expect(mixedGzReport.arrivalsFile).toBe('arrivals.ndjson.gz')
      expect(mixedGzReport.recordCount).toBe(data.records.length)
      const mixedGzBytes = yield* fs.readFile(path.join(mixedGzOut, 'arrivals.ndjson.gz'))
      expect(gunzipSync(mixedGzBytes).toString('utf8').trimEnd().split('\n')).toHaveLength(data.records.length)

      // 3. Mixed v2 (zstd) followed by v1 (gzip) -> transcoded to single valid ndjson-zstd stream.
      const mixedZstOut = path.join(root, 'mixed-v2-v1')
      const mixedZstReport = yield* exportNativeArrivalPrefix({
        epoch: data.epoch,
        throughOrdinal: 1,
        outputPath: mixedZstOut,
        chunks: Stream.fromIterable([v2First, v1ChainedAfterV2]),
      })
      expect(mixedZstReport.encoding).toBe('ndjson-zstd')
      expect(mixedZstReport.arrivalsFile).toBe('arrivals.ndjson.zst')
      expect(mixedZstReport.recordCount).toBe(data.records.length)
      const mixedZstBytes = yield* fs.readFile(path.join(mixedZstOut, 'arrivals.ndjson.zst'))
      expect(zstdDecompressSync(mixedZstBytes).toString('utf8')).toBe(
        `${data.records
          .slice(0, split)
          .map((record) => `${JSON.stringify(record)}\n`)
          .join('')}${v1SecondUtf8.toString('utf8')}`,
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

test('concurrent Uint8Array mutation across write yield cannot alter exported bytes or manifest hash parity', async () => {
  const data = fixture()
  const first = data.chunks[0]
  const second = data.chunks[1]
  if (first === undefined || second === undefined) throw new Error('Fixture chunks are absent')
  const mutableCompressed = new Uint8Array(first.compressed)
  const expectedBytes = new Uint8Array(Buffer.concat([first.compressed, second.compressed]))
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      const outputPath = path.join(root, 'export-concurrent-mutation')
      let mutated = false
      const report = yield* exportNativeArrivalPrefix({
        epoch: data.epoch,
        throughOrdinal: 1,
        outputPath,
        chunks: Stream.fromIterable([{ ...first, compressed: mutableCompressed }, second]),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          open: (filePath, options) =>
            Effect.gen(function* () {
              const file = yield* fs.open(filePath, options)
              if (!filePath.endsWith('arrivals.ndjson.zst')) return file
              return new Proxy(file, {
                get(target, property) {
                  if (property !== 'writeAll') return Reflect.get(target, property, target)
                  return (chunkBytes: Uint8Array) =>
                    Effect.suspend(() => {
                      if (!mutated) {
                        mutated = true
                        // Mutate caller's compressed buffer at write yield; defensive copy must keep exported bytes intact.
                        mutableCompressed[4] = (mutableCompressed[4] ?? 0) ^ 0x01
                      }
                      return target.writeAll(chunkBytes)
                    })
                },
              })
            }),
        }),
      )
      expect(mutated).toBe(true)
      const exportedBytes = yield* fs.readFile(path.join(outputPath, 'arrivals.ndjson.zst'))
      expect(exportedBytes).toEqual(expectedBytes)
      expect(sha256(exportedBytes.subarray(0, first.compressed.byteLength))).toBe(first.header.compressedHash)
      expect(report.dataSha256).toBe(sha256(expectedBytes))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

test('native observation stops at its projection sequence within a millisecond and verifies its partition positions', async () => {
  const data = fixture()
  const [first, next] = data.records
  if (first === undefined || next === undefined) throw new Error('Fixture requires an intra-millisecond cut')
  expect(first.availableAtMs).toBe(next.availableAtMs)
  expect(first.receipt.projectionSequence).toBeLessThan(next.receipt.projectionSequence)
  const cut = {
    bootstrap: data.epoch.bootstrap,
    sequence: first.receipt.projectionSequence,
    positions: data.epoch.bootstrap.partitions.map(({ topic, partition, startOffset }) => ({
      topic,
      partition,
      offset:
        topic === first.record.topic && partition === first.record.partition
          ? String(BigInt(first.record.offset) + 1n)
          : startOffset,
    })),
  }
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      const outputPath = path.join(root, 'export')
      const evidence = yield* exportNativeArrivalPrefix({
        epoch: data.epoch,
        throughOrdinal: 1,
        outputPath,
        chunks: Stream.fromIterable(data.chunks),
      })
      const manifest = yield* Effect.fromResult(
        validateBacktestSourceManifest(JSON.parse(yield* fs.readFileString(path.join(outputPath, 'source.json')))),
      )
      const receipt = yield* Effect.fromResult(
        validateBacktestSourceReceipt(
          yield* fs.readFileString(path.join(outputPath, 'source-receipt.json')),
          evidence.sourceReceiptSha256,
        ),
      )
      const open = () =>
        openBacktestSource(path.join(outputPath, 'arrivals.ndjson.zst'), manifest, evidence.exportManifestHash, receipt)
      const source = yield* open()
      yield* source.advanceToNativeCut(first.availableAtMs, cut)
      expect((yield* source.cursor).processedRecords).toBe(first.receipt.consumerSequence)
      expect(yield* source.nextAvailableAtMs).toBe(first.availableAtMs)
      yield* source.advanceTo(first.availableAtMs, (work) => work)
      expect((yield* source.cursor).processedRecords).toBeGreaterThan(first.receipt.consumerSequence)
      expect((yield* Effect.result(source.advanceToNativeCut(first.availableAtMs, cut)))._tag).toBe('Failure')

      for (const invalid of [
        { ...cut, bootstrap: { ...cut.bootstrap, epoch: 'different-native-worker' } },
        { ...cut, sequence: data.records.length + 1 },
        { ...cut, positions: cut.positions.slice(1) },
        { ...cut, positions: cut.positions.map((p) => ({ ...p, offset: String(BigInt(p.offset) + 1n) })) },
      ]) {
        const other = yield* open()
        expect((yield* Effect.result(other.advanceToNativeCut(first.availableAtMs, invalid)))._tag).toBe('Failure')
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

test.each([
  'missing-first',
  'missing-last',
  'wrong-epoch',
  'foreign-consumer-epoch',
  'altered-bytes',
  'forged-unchecked-records',
  'mutated-bytes-before-decode',
  'truncated-compressed-member',
  'reversed',
  'unreproducible-disposition',
  'failed-read',
  'defect',
] as const)('failed export publishes no usable receipt: %s', async (failure) => {
  const data = fixture()
  const first = data.chunks[0]
  const second = data.chunks[1]
  if (first === undefined || second === undefined) throw new Error('Fixture chunks are absent')
  let chunks = data.chunks
  if (failure === 'missing-first') chunks = [second]
  if (failure === 'missing-last') chunks = [first]
  if (failure === 'wrong-epoch') chunks = [{ ...first, header: { ...first.header, captureId: '0'.repeat(64) } }, second]
  if (failure === 'foreign-consumer-epoch') {
    const foreign = data.records
      .slice(0, first.header.lastConsumerSequence)
      .map((record) => ({ ...record, receipt: { ...record.receipt, consumerEpoch: 'foreign-consumer' } }))
    chunks = [Result.getOrThrow(makeNativeArrivalChunk(data.epoch, 0, null, foreign)), second]
  }
  if (failure === 'altered-bytes') chunks = [{ ...first, compressed: Uint8Array.of(0) }, second]
  if (failure === 'forged-unchecked-records') {
    const forged = {
      ...first,
      compressed: Uint8Array.of(0),
      records: data.records.slice(0, first.header.lastConsumerSequence),
    }
    chunks = [forged, second]
  }
  if (failure === 'mutated-bytes-before-decode') {
    const mutable = Uint8Array.from(first.compressed)
    mutable[0] = (mutable[0] ?? 0) ^ 0xff
    chunks = [{ ...first, compressed: mutable }, second]
  }
  if (failure === 'truncated-compressed-member') {
    chunks = [{ ...first, compressed: first.compressed.subarray(0, 12) }, second]
  }
  if (failure === 'reversed') chunks = [second, first]
  if (failure === 'unreproducible-disposition') {
    const records = data.records.map((record) => ({
      ...record,
      receipt: { ...record.receipt, projectionSequence: 9_000_000 },
    }))
    chunks = [Result.getOrThrow(makeNativeArrivalChunk(data.epoch, 0, null, records))]
  }
  const stream =
    failure === 'failed-read'
      ? Stream.concat(Stream.make(first), Stream.fail(new ReplaySourceFailure({ message: 'Interrupted archive read' })))
      : failure === 'defect'
        ? Stream.die('archive defect')
        : Stream.fromIterable(chunks)
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      const outputPath = path.join(root, 'export')
      const exit = yield* exportNativeArrivalPrefix({
        epoch: data.epoch,
        throughOrdinal: failure === 'unreproducible-disposition' ? 0 : 1,
        chunks: stream,
        outputPath,
      }).pipe(Effect.exit)
      expect(exit._tag).toBe('Failure')
      expect(yield* fs.exists(path.join(outputPath, 'source-receipt.json'))).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

test('interruption closes the chunk stream and publishes no receipt', async () => {
  const data = fixture()
  await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      const outputPath = path.join(root, 'export')
      const started = yield* Deferred.make<void>()
      const closed = yield* Deferred.make<void>()
      const stream = Stream.fromEffect(Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))).pipe(
        Stream.ensuring(Deferred.succeed(closed, undefined)),
      )
      const fiber = yield* exportNativeArrivalPrefix({
        epoch: data.epoch,
        throughOrdinal: 1,
        chunks: stream,
        outputPath,
      }).pipe(Effect.forkScoped)
      yield* Deferred.await(started)
      yield* Fiber.interrupt(fiber)
      const exit = yield* Fiber.await(fiber)
      expect(exit._tag === 'Failure' && Cause.hasInterrupts(exit.cause)).toBe(true)
      yield* Deferred.await(closed)
      expect(yield* fs.exists(path.join(outputPath, 'source-receipt.json'))).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

test('CLI requires an explicit immutable consumer prefix and a new output directory', () => {
  const args = ['--capture-id', '1'.repeat(64), '--through-ordinal', '12', '--output', '/private/export']
  expect(Result.getOrThrow(parseNativeArrivalExportArgs(args))).toMatchObject({ _tag: 'Export', throughOrdinal: 12 })
  for (const bad of ['', '-1', '1.5', '01', '9007199254740992', 'Infinity'])
    expect(Result.isFailure(parseNativeArrivalExportArgs([...args.slice(0, 3), bad, ...args.slice(4)]))).toBe(true)
  expect(Result.isFailure(parseNativeArrivalExportArgs(args.slice(0, 4)))).toBe(true)
  expect(Result.getOrThrow(parseNativeArrivalExportArgs(['--help']))).toEqual({ _tag: 'Help' })
})

test('the CLI reports the actionable failure alongside its incomplete-export warning', async () => {
  const child = Bun.spawn([process.execPath, `${import.meta.dir}/../native-arrival-export-command.ts`, '--invalid'], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  expect(code).toBe(1)
  expect(stdout).toBe('')
  expect(stderr).toContain('Usage: bayn-native-arrival-export')
  expect(stderr).toContain('without source-receipt.json is incomplete')
})

test('an invalid archive URL remains diagnosable without exposing its credential', async () => {
  const secret = 'synthetic-password-never-log'
  const child = Bun.spawn(
    [
      process.execPath,
      `${import.meta.dir}/../native-arrival-export-command.ts`,
      '--capture-id',
      '1'.repeat(64),
      '--through-ordinal',
      '0',
      '--output',
      '/synthetic-unused-export',
    ],
    {
      env: {
        ...process.env,
        BAYN_POSTGRES_URL: `postgresql://fixture:${secret}@[invalid`,
        BAYN_POSTGRES_TLS: 'false',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    },
  )
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  expect(code).toBe(1)
  expect(stdout).toBe('')
  expect(stderr).toContain('invalid PostgreSQL connection URL')
  expect(stderr).not.toContain(secret)
})
