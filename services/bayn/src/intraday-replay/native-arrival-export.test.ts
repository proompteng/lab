import { expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { Cause, Deferred, Effect, Fiber, FileSystem, Path, Result, Stream } from 'effect'
import { gunzipSync } from 'node:zlib'

import { sha256 } from '../hash'
import { makeNativeArrivalChunk } from '../market-data/streaming/native-arrival'
import { nativeArrivalExportFixture as fixture } from './native-arrival-export.test-support'
import { parseNativeArrivalExportArgs } from '../native-arrival-export-command'
import { exportNativeArrivalPrefix } from './native-arrival-export'
import {
  openBacktestSource,
  ReplaySourceFailure,
  validateBacktestSourceManifest,
  validateBacktestSourceReceipt,
} from './source'

test('exports exact gzip members and validates the complete original prefix through the controls reader', async () => {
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
      const bytes = yield* fs.readFile(path.join(outputPath, 'arrivals.ndjson.gz'))
      expect(bytes).toEqual(new Uint8Array(Buffer.concat(data.chunks.map((chunk) => Buffer.from(chunk.compressed)))))
      expect(gunzipSync(bytes).toString()).toBe(data.records.map((record) => JSON.stringify(record) + '\n').join(''))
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
              if (!filePath.endsWith('arrivals.ndjson.gz')) return file
              return new Proxy(file, {
                get(target, property) {
                  if (property !== 'writeAll') return Reflect.get(target, property, target)
                  return (chunkBytes: Uint8Array) =>
                    Effect.suspend(() => {
                      if (!mutated) {
                        mutated = true
                        // Mutate gzip MTIME header byte in caller buffer at write yield: valid gzip, same NDJSON, different SHA-256.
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
      const exportedBytes = yield* fs.readFile(path.join(outputPath, 'arrivals.ndjson.gz'))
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
        openBacktestSource(path.join(outputPath, 'arrivals.ndjson.gz'), manifest, evidence.exportManifestHash, receipt)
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
