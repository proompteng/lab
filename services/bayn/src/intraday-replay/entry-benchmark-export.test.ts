import { expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { Effect, FileSystem, Result, Stream } from 'effect'
import { canonicalHashV1Result, sha256 } from '../hash'
import { nativeJevDecisionEvidence, nativeJevFixture } from '../jev/native.test-support'
import { makeJevObservation } from '../jev/observation'
import { kafkaCaptureDisposition } from '../market-data/streaming/kafka'
import { makeNativeArrivalChunk, nativeArrival, nativeArrivalCaptureId } from '../market-data/streaming/native-arrival'
import { nativeArrivalEpochFixture } from '../market-data/streaming/native-arrival.test-support'
import { emptyStreamingProjection, incorporateMarketRecord } from '../market-data/streaming/projection'
import { constructStreamingSnapshot } from '../market-data/streaming/snapshot'
import { historicalRawArrivals } from '../testing/historical-streaming-fixture'
import { runEntryBenchmarkExport } from './entry-benchmark-export'
import { matchedCommittedDecisionFixture } from './matched-entry.test-support'
import { exportNativeArrivalPrefix } from './native-arrival-export'
import { validateBacktestSourceManifest, validateBacktestSourceReceipt } from './source'

const fixture = (lateBenchmarkQuote: boolean, frontierDelayMs = 0) =>
  Effect.gen(function* () {
    const base = nativeJevFixture()
    const market = base.cut.projection.sources.get(base.query.universeId)
    if (market === undefined) return yield* Effect.die('Missing synthetic equity source')
    const at = Date.parse(base.snapshot.manifest.observedAt)
    const quotes = lateBenchmarkQuote
      ? base.snapshot.quotes.filter((quote) => quote.symbol !== 'SPY')
      : base.snapshot.quotes
    const raw = [
      ...historicalRawArrivals({ ...base.snapshot, quotes }, at).map(({ record }) => ({
        ...record,
        timestampMs: Date.parse((JSON.parse(record.value) as { ingestTs: string }).ingestTs),
      })),
      ...[...base.cut.projection.features.values()].flat().map((feature) => ({
        topic: feature.topic,
        partition: feature.partition,
        offset: feature.offset,
        value: JSON.stringify(feature.value),
        timestampMs: feature.value.computedAtMs,
      })),
    ].sort(
      (a, b) =>
        a.topic.localeCompare(b.topic) || a.partition - b.partition || Number(BigInt(a.offset) - BigInt(b.offset)),
    )
    const bootstrap = {
      ...base.cut.bootstrap,
      partitions: base.cut.bootstrap.partitions.map((partition) => {
        const first = raw.find((record) => record.topic === partition.topic && record.partition === partition.partition)
        const startOffset = first?.offset ?? partition.startOffset
        return { ...partition, startOffset, endOffset: startOffset }
      }),
    }
    const epoch = {
      ...nativeArrivalEpochFixture,
      bootstrap,
      sources: [market] as const,
      captureId: Result.getOrThrow(nativeArrivalCaptureId(nativeArrivalEpochFixture.build, bootstrap, [market])),
    }
    let projection = emptyStreamingProjection(bootstrap.epoch)
    const records = raw.map((wire, index) => {
      const prior = projection
      projection = incorporateMarketRecord(projection, wire, market, at)
      const rawValue = Buffer.from(wire.value)
      return nativeArrival(epoch, {
        record: { ...wire, leaderEpoch: 0, rawValue, rawValueSha256: sha256(rawValue), rawByteLength: rawValue.length },
        availableAtMs: at,
        consumerSequence: index + 1,
        projectionSequence: projection.sequence,
        disposition: kafkaCaptureDisposition(prior, projection),
        assignmentInvalidated: false,
      })
    })
    const appendBenchmarkQuote = (availableAtMs: number) => {
      const benchmarkQuote = base.snapshot.latestQuotes['SPY']
      if (benchmarkQuote === undefined) throw new Error('Missing synthetic SPY quote')
      const [quote] = historicalRawArrivals({ bars: [], trades: [], quotes: [benchmarkQuote] }, at)
      if (quote === undefined) throw new Error('Missing synthetic SPY quote')
      const prior = projection
      const key = `${quote.record.topic}:${quote.record.partition}`
      const payload = {
        ...quote.record,
        offset: String(BigInt(projection.offsets.get(key) ?? '-1') + 1n),
        timestampMs: Date.parse(benchmarkQuote.ingestedAt),
      }
      projection = incorporateMarketRecord(projection, payload, market, availableAtMs)
      const rawValue = Buffer.from(payload.value)
      records.push(
        nativeArrival(epoch, {
          record: {
            ...payload,
            leaderEpoch: 0,
            rawValue,
            rawValueSha256: sha256(rawValue),
            rawByteLength: rawValue.length,
          },
          availableAtMs,
          consumerSequence: records.length + 1,
          projectionSequence: projection.sequence,
          disposition: kafkaCaptureDisposition(prior, projection),
          assignmentInvalidated: false,
        }),
      )
    }
    if (frontierDelayMs > 0) appendBenchmarkQuote(at + frontierDelayMs)
    const positions = bootstrap.partitions.map(({ topic, partition, startOffset }) => {
      const last = projection.offsets.get(`${topic}:${partition}`)
      return { topic, partition, offset: last === undefined ? startOffset : String(BigInt(last) + 1n) }
    })
    const snapshot = Result.getOrThrow(
      constructStreamingSnapshot(
        { projection, positions, bootstrap },
        { ...base.query, symbols: base.query.candidateSymbols ?? [] },
      ),
    )
    const observation = Result.getOrThrow(
      makeJevObservation({
        cycleId: base.observation.payload.cycleId,
        authorityGenerationHash: base.observation.payload.authorityGenerationHash,
        protocol: base.protocol,
        portfolio: base.portfolio,
        snapshot,
      }),
    )
    const native = { ...base, snapshot, observation }
    const decision = yield* matchedCommittedDecisionFixture(native, nativeJevDecisionEvidence(native))
    if (lateBenchmarkQuote && frontierDelayMs === 0) appendBenchmarkQuote(at)
    const fs = yield* FileSystem.FileSystem
    const root = yield* fs.makeTempDirectoryScoped()
    const outputPath = `${root}/capture`
    const chunk = Result.getOrThrow(makeNativeArrivalChunk(epoch, 0, null, records))
    const exported = yield* exportNativeArrivalPrefix({
      epoch,
      outputPath,
      throughOrdinal: 0,
      chunks: Stream.make(chunk),
    })
    const source = Result.getOrThrow(
      validateBacktestSourceManifest(JSON.parse(yield* fs.readFileString(`${outputPath}/source.json`))),
    )
    const capture = Result.getOrThrow(
      validateBacktestSourceReceipt(
        yield* fs.readFileString(`${outputPath}/source-receipt.json`),
        exported.sourceReceiptSha256,
      ),
    )
    const decisionText = JSON.stringify(decision)
    const path = `${root}/decision.json`
    yield* fs.writeFileString(path, decisionText)
    const input = {
      schemaVersion: 'bayn.jev-entry-benchmark-input.v1',
      replayRevision: 'a'.repeat(40),
      source,
      decisions: [{ path, sha256: sha256(decisionText) }],
    }
    return { input, capture, source, decision, snapshot, arrivals: `${outputPath}/arrivals.ndjson.gz` }
  })

test('separate original-cut benchmark selects SPY-relative momentum without changing the native decision', async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const data = yield* fixture(false)
      const result = yield* runEntryBenchmarkExport(data.input, data.arrivals, data.capture)
      expect(data.snapshot.manifest.symbols).not.toContain('SPY')
      expect(result.qualification).toBe('UNQUALIFIED')
      expect(result.decisions).toHaveLength(1)
      const witness = result.decisions[0]!
      expect(witness.momentumSymbol).toBe('AAPL')
      expect(witness.decisionHash).toBe(data.decision.contentHash)
      expect(witness.snapshotHash).toBe(data.snapshot.manifest.contentHash)
      expect(witness.comparatorSnapshotHash).not.toBe(witness.snapshotHash)
      const { receiptHash, ...material } = result
      expect(receiptHash).toBe(Result.getOrThrow(canonicalHashV1Result(material)))

      const file = data.input.decisions[0]!
      const changed = { ...data.input, decisions: [{ ...file, sha256: '0'.repeat(64) }] }
      expect((yield* Effect.result(runEntryBenchmarkExport(changed, data.arrivals, data.capture)))._tag).toBe('Failure')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

test('a benchmark quote delivered after the native cut in the same millisecond does not prove SPY availability', async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const data = yield* fixture(true)
      const result = yield* Effect.result(runEntryBenchmarkExport(data.input, data.arrivals, data.capture))
      expect(Result.isFailure(result)).toBe(true)
      if (Result.isFailure(result)) {
        expect(result.failure).toMatchObject({
          _tag: 'EntryBenchmarkExportFailure',
          message: 'SPY comparator cannot be reproduced at the native observation cut',
        })
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

test('an archived frontier can follow the observation without exposing the later quote to the benchmark', async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const data = yield* fixture(false, 2)
      const result = yield* runEntryBenchmarkExport(data.input, data.arrivals, data.capture)
      expect(result.qualification).toBe('UNQUALIFIED')
      expect(result.decisions[0]).toMatchObject({
        projectionSequence: data.snapshot.manifest.streaming.sequence,
        visibleProjectionSequence: data.snapshot.manifest.streaming.sequence - 1,
        frontierAvailableAtMs: Date.parse(data.snapshot.manifest.observedAt) + 2,
        momentumSymbol: 'AAPL',
      })

      const withoutEarlySpy = yield* fixture(true, 2)
      const missingSpy = yield* Effect.result(
        runEntryBenchmarkExport(withoutEarlySpy.input, withoutEarlySpy.arrivals, withoutEarlySpy.capture),
      )
      expect(Result.isFailure(missingSpy)).toBe(true)
      if (Result.isFailure(missingSpy)) {
        expect(missingSpy.failure).toMatchObject({
          _tag: 'EntryBenchmarkExportFailure',
          message: 'SPY comparator cannot be reproduced at the native observation cut',
        })
      }

      const afterResult = yield* fixture(false, 101)
      const unconfirmed = yield* Effect.result(
        runEntryBenchmarkExport(afterResult.input, afterResult.arrivals, afterResult.capture),
      )
      expect(Result.isFailure(unconfirmed)).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
