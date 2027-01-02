import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { mock } from 'node:test'
import { AuthenticationError, Consumer, MultipleErrors, ProtocolError } from '@platformatic/kafka'
import { Clock, Deferred, Effect, Exit, Logger, Redacted, Result, Scope } from 'effect'
import { MarketChangeReason } from '../execution/events.ts'
import { cryptoMarketProfile } from '../jev/markets.ts'
import { IntradayBenchmarkEvidencePolicy } from '../market-data/intraday/model.ts'
import { persistIntradayRecordRows } from '../market-data/intraday/verification.ts'
import { KafkaBootstrapTimestampPolicy } from '../market-data/streaming/bootstrap.ts'
import { advanceHistoricalMarketCursor, createHistoricalMarketCursor } from '../market-data/streaming/historical.ts'
import { makeKafkaMarketProjection, platformaticProjectionTransport } from '../market-data/streaming/kafka.ts'
import { decodeNativeArrivalChunk, nativeArrivalCaptureId } from '../market-data/streaming/native-arrival.ts'
import { makeNativeArrivalJournal } from '../market-data/streaming/native-arrival-journal.ts'
import { reproduceStreamingSnapshot } from '../market-data/streaming/replay.ts'
import { constructStreamingSnapshot } from '../market-data/streaming/snapshot.ts'
import { taSignalAvroSchema, taSignalSchemaId, taSignalWireMagicByte } from '../market-data/streaming/ta-signal.ts'
import { CaptureDisposition } from '../market-data/streaming/transport-evidence.ts'
import { historicalRawArrivals } from './historical-streaming-fixture.ts'
import { streamingFixture } from './streaming-market-fixture.ts'

const mode = process.argv[2]
const originalClose = Reflect.get(Consumer.prototype, 'close')
const closeMock = mock.method(Consumer.prototype, 'close', function (force, callback) {
  if (mode === 'coordinator-close' || mode === 'coordinator-fatal-close') {
    callback(closeFailure)
    return
  }
  return originalClose.call(this, force, callback)
})
const commitMock = mock.method(Consumer.prototype, 'commit', () => {
  throw new Error('ephemeral market readers must not commit offsets')
})

if (mode === 'ta-signals-mixed-restart') {
  const taTopic = 'torghut.ta.signals.v1'
  const kafkaReq = createRequire(import.meta.resolve('@platformatic/kafka'))
  const avsc = kafkaReq('avsc')
  const bigIntLongType = avsc.types.LongType.__with({
    fromBuffer: (buf) => buf.readBigInt64LE(0),
    toBuffer: (value) => {
      const buf = Buffer.allocUnsafe(8)
      buf.writeBigInt64LE(value, 0)
      return buf
    },
    fromJSON: (value) => BigInt(value),
    toJSON: (value) => value.toString(),
    isValid: (value) => typeof value === 'bigint',
    compare: (left, right) => (left < right ? -1 : left > right ? 1 : 0),
  })
  const taAvroType = avsc.Type.forSchema(taSignalAvroSchema, {
    wrapUnions: false,
    registry: { long: bigIntLongType },
  })
  const encodeTa = ({ symbol = 'AAPL', size = 'PT1S', windowEndMs, seq = 1n, source = 'ta' }) => {
    const durationMs = size === 'PT1M' ? 60_000 : 1_000
    const windowStartMs = windowEndMs - durationMs
    const eventTs = new Date(size === 'PT1S' ? windowEndMs : windowStartMs).toISOString()
    const ingestTs = new Date(windowEndMs + 200).toISOString()
    const body = taAvroType.toBuffer({
      ingest_ts: ingestTs,
      event_ts: eventTs,
      symbol,
      seq,
      is_final: true,
      source,
      window: {
        size,
        step: size,
        start: new Date(windowStartMs).toISOString(),
        end: new Date(windowEndMs).toISOString(),
      },
      macd: { macd: 0.12, signal: 0.08, hist: 0.04 },
      ema: { ema12: 101.25, ema26: 100.75 },
      rsi14: 58.5,
      boll: { mid: 101.0, upper: 102.0, lower: 100.0 },
      vwap: { session: 100.9, w5m: 101.1 },
      vol_realized: { w60s: 0.002 },
      imbalance: { spread: 0.01, bid_px: 101.2, ask_px: 101.21, bid_sz: 200, ask_sz: 150 },
      version: 2,
      microstructure_signal_v1: null,
    })
    const header = Buffer.alloc(5)
    header.writeUInt8(taSignalWireMagicByte, 0)
    header.writeUInt32BE(taSignalSchemaId, 1)
    return Buffer.concat([header, body])
  }
  const fixture = streamingFixture()
  const baseSource = fixture.cut.projection.sources.get(fixture.query.universeId)
  assert.ok(baseSource !== undefined)
  const equitySource = {
    ...baseSource,
    topics: { ...baseSource.topics, taSignals: taTopic },
  }
  const cryptoSource = {
    universeId: cryptoMarketProfile.universeId,
    universeSymbolHash: cryptoMarketProfile.universeSymbolHash,
    symbols: cryptoMarketProfile.universe,
    topics: {
      ...cryptoMarketProfile.sourceTopics,
      features: cryptoMarketProfile.streamingInput.featureTopic,
    },
  }
  const marketSources = [equitySource, cryptoSource]
  const observedAtMs = Date.parse(fixture.query.observedAt)
  const rangeEndMs = Date.parse(fixture.query.rangeEndAt)
  const spyQuery = {
    ...fixture.query,
    benchmarkEvidencePolicy: IntradayBenchmarkEvidencePolicy.OptionalSpyBars,
    benchmarkSymbols: ['SPY'],
  }

  const allTopics = [...new Set(marketSources.flatMap((source) => Object.values(source.topics)))]
  const topicIdsByName = new Map(allTopics.map((topic, index) => [topic, `topic-id-${index}`]))
  const topicNamesById = new Map(allTopics.map((topic, index) => [`topic-id-${index}`, topic]))
  const topicLogs = new Map(allTopics.map((topic) => [topic, { entries: new Map(), start: null, end: 0n }]))
  const setLog = (topic, offset, value, timestampMs) => {
    const log = topicLogs.get(topic)
    assert.ok(log !== undefined)
    const bigOffset = BigInt(offset)
    log.entries.set(bigOffset, { offset: bigOffset, timestampMs, value })
    if (log.start === null || bigOffset < log.start) log.start = bigOffset
    if (bigOffset + 1n > log.end) log.end = bigOffset + 1n
  }
  const appendLog = (topic, value, timestampMs) => {
    const log = topicLogs.get(topic)
    assert.ok(log !== undefined)
    const offset = log.end
    setLog(topic, offset, value, timestampMs)
    return offset
  }

  // Seed initial equity bars/quotes/trades (omitting SPY quotes/trades) + features + crypto quote.
  // Keep exact fixture offsets so nativeFeatureMatchesBars validates every feature binding.
  // Keep torghut.ta.signals.v1 empty at initial boot.
  const rawArrivals = historicalRawArrivals(
    {
      bars: fixture.snapshot.bars,
      quotes: fixture.snapshot.quotes.filter((quote) => quote.symbol !== 'SPY'),
      trades: fixture.snapshot.trades.filter((trade) => trade.symbol !== 'SPY'),
    },
    observedAtMs,
  )
  for (const arrival of rawArrivals) {
    const parsed = JSON.parse(arrival.record.value)
    setLog(
      arrival.record.topic,
      arrival.record.offset,
      Buffer.from(arrival.record.value, 'utf8'),
      Date.parse(parsed.ingestTs),
    )
  }
  for (const feature of fixture.snapshot.manifest.streaming.features) {
    setLog(
      feature.topic,
      feature.offset,
      Buffer.from(JSON.stringify(feature.value), 'utf8'),
      feature.value.computedAtMs,
    )
  }
  const cryptoQuoteRaw = Buffer.from(
    JSON.stringify({
      version: 2,
      provider: 'alpaca',
      feed: 'us',
      delayClass: 'real_time_crypto',
      marketSession: 'continuous',
      symbol: 'BTC/USD',
      channel: 'quotes',
      seq: 1,
      eventTs: new Date(observedAtMs).toISOString(),
      ingestTs: new Date(observedAtMs).toISOString(),
      payload: { T: 'q', S: 'BTC/USD', t: new Date(observedAtMs).toISOString(), bp: 65000, ap: 65001, bs: 1, as: 1 },
    }),
    'utf8',
  )
  setLog(cryptoSource.topics.quotes, 0n, cryptoQuoteRaw, observedAtMs)

  const sortedEntries = (log) =>
    [...log.entries.values()].sort((a, b) => (a.offset < b.offset ? -1 : a.offset > b.offset ? 1 : 0))

  const consumers = []
  mock.method(Consumer.prototype, 'joinGroup', function (_options, callback) {
    consumers.push(this)
    setImmediate(() => {
      this.memberId = `mixed-member-${consumers.length}`
      this.assignments = allTopics.map((topic) => ({ topic, partitions: [0] }))
      callback(null, this.memberId)
    })
  })
  mock.method(Consumer.prototype, 'listOffsets', function (options, callback) {
    const map = new Map()
    for (const topic of options.topics) {
      const log = topicLogs.get(topic)
      const ts = Number(options.timestamp)
      let offset
      if (log === undefined || log.start === null) offset = 0n
      else if (ts === -2) offset = log.start
      else if (ts === -1) offset = log.end
      else {
        const match = sortedEntries(log).find((entry) => entry.timestampMs >= ts)
        offset = match === undefined ? -1n : match.offset
      }
      map.set(topic, [offset])
    }
    if (typeof callback === 'function') {
      setImmediate(() => callback(null, map))
      return
    }
    return Promise.resolve(map)
  })
  mock.method(Consumer.prototype, 'metadata', (_options, callback) =>
    setImmediate(() =>
      callback(null, {
        topics: new Map(
          allTopics.map((topic) => [
            topic,
            { id: topicIdsByName.get(topic), partitions: [{ leader: 0, leaderEpoch: 1, replicas: [0] }] },
          ]),
        ),
        brokers: new Map([[0, {}]]),
      }),
    ),
  )
  mock.method(Consumer.prototype, 'fetch', (options, callback) => {
    const responses = []
    let hasRecords = false
    for (const req of options.topics) {
      const topic = topicNamesById.get(req.topicId)
      const log = topicLogs.get(topic)
      const partitions = []
      for (const partition of req.partitions) {
        const start = BigInt(partition.fetchOffset)
        const slice = log === undefined ? [] : sortedEntries(log).filter((entry) => entry.offset >= start)
        if (slice.length > 0) {
          hasRecords = true
          const first = slice[0]
          partitions.push({
            partitionIndex: partition.partition,
            records: [
              {
                firstOffset: first.offset,
                firstTimestamp: BigInt(first.timestampMs),
                lastOffsetDelta: Number(slice.at(-1).offset - first.offset),
                attributes: 0,
                partitionLeaderEpoch: 1,
                records: slice.map((entry) => ({
                  value: entry.value,
                  offsetDelta: Number(entry.offset - first.offset),
                  timestampDelta: BigInt(entry.timestampMs - first.timestampMs),
                  key: null,
                  headers: [],
                })),
              },
            ],
          })
        } else {
          partitions.push({ partitionIndex: partition.partition, records: [] })
        }
      }
      responses.push({ topicId: req.topicId, partitions })
    }
    const send = () => callback(null, { responses })
    if (hasRecords) setImmediate(send)
    else setTimeout(send, 15).unref()
  })

  const captureBuild = {
    sourceRevision: '1'.repeat(40),
    imageRepository: 'example.test/bayn',
    imageDigest: `sha256:${'2'.repeat(64)}`,
    strategyBehaviorHash: '3'.repeat(64),
    strategyParameterHash: '4'.repeat(64),
    verification: 'development-configured',
  }
  const epochs = []
  const chunksByCapture = new Map()
  const endsByCapture = new Map()
  const reasons = []
  const captureStore = {
    begin: (epoch) =>
      Effect.sync(() => {
        epochs.push(epoch)
        chunksByCapture.set(epoch.captureId, [])
      }),
    append: (chunks) =>
      Effect.sync(() => {
        for (const chunk of chunks) chunksByCapture.get(chunk.header.captureId)?.push(chunk)
      }),
    end: (end) =>
      Effect.sync(() => {
        endsByCapture.set(end.captureId, end)
      }),
  }

  const rawTaPt1s = encodeTa({ symbol: 'AAPL', size: 'PT1S', windowEndMs: observedAtMs - 1_000, seq: 1n })
  const rawTaPt1m = encodeTa({ symbol: 'AAPL', size: 'PT1M', windowEndMs: rangeEndMs, seq: 2n })
  const rawTaIgnored = encodeTa({ symbol: 'UNCONFIGURED', size: 'PT1S', windowEndMs: observedAtMs - 1_000, seq: 3n })
  const rawTaRest = encodeTa({
    symbol: 'AAPL',
    size: 'PT1S',
    windowEndMs: observedAtMs - 1_000,
    seq: 4n,
    source: 'rest',
  })
  const rawTaBad = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x09, 0x80, 0x81, 0xfe, 0xff, 0xc0, 0xaf, 0x00, 0x01])
  const rawTaEpoch2 = encodeTa({ symbol: 'AMZN', size: 'PT1S', windowEndMs: observedAtMs - 1_000, seq: 5n })

  const realClock = Effect.runSync(Clock.Clock)
  const fixtureClock = {
    currentTimeMillis: Effect.sync(() => observedAtMs),
    currentTimeMillisUnsafe: () => observedAtMs,
    currentTimeNanos: Effect.sync(() => BigInt(observedAtMs) * 1_000_000n),
    currentTimeNanosUnsafe: () => BigInt(observedAtMs) * 1_000_000n,
    monotonicTimeNanos: realClock.monotonicTimeNanos,
    monotonicTimeNanosUnsafe: () => realClock.monotonicTimeNanosUnsafe(),
    sleep: (duration) => realClock.sleep(duration),
    sleepMillis: (ms) => realClock.sleepMillis(ms),
  }
  const scope = Effect.runSync(Scope.make())
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        let readyCount = 0
        let readyGate = yield* Deferred.make()
        const market = yield* makeKafkaMarketProjection(
          {
            brokers: ['127.0.0.1:1'],
            username: 'test',
            password: Redacted.make('unused'),
            groupPrefix: 'bayn-mixed-node',
            operationTimeoutMs: 2_000,
            bootstrapTimeoutMs: 10_000,
            timestampPolicy: KafkaBootstrapTimestampPolicy.ProducerClock,
            taSignalsTopic: taTopic,
          },
          marketSources,
          platformaticProjectionTransport,
          Date.parse(fixture.query.rangeStartAt) - 60_000,
          (bootstrap, sources) => {
            const captureEpoch = {
              schemaVersion: 'bayn.native-arrival-epoch.v1',
              build: captureBuild,
              bootstrap,
              sources,
              captureId: Result.getOrThrow(nativeArrivalCaptureId(captureBuild, bootstrap, sources)),
            }
            return makeNativeArrivalJournal(captureEpoch, captureStore, {
              chunkBytes: 1,
              queueBytes: 8 * 1024 * 1024,
            })
          },
          {
            changed: (reason) =>
              Effect.gen(function* () {
                reasons.push(reason)
                if (reason === MarketChangeReason.Ready) {
                  readyCount++
                  yield* Deferred.succeed(readyGate, readyCount)
                }
              }),
          },
          { windows: [{ startMs: observedAtMs, untilMs: observedAtMs + 120_000 }] },
        ).pipe(Effect.provideService(Scope.Scope, scope), Effect.provideService(Clock.Clock, fixtureClock))

        // Wait for Epoch 1 ready with 0 TA packets.
        yield* Deferred.await(readyGate).pipe(Effect.timeout('5 seconds'))
        const cut1Empty = yield* market.read
        assert.equal((yield* market.status).ready, true)
        assert.equal(cut1Empty.projection.taSignals.topic, taTopic)
        assert.equal(cut1Empty.projection.rejections.size, 0)
        assert.equal(yield* market.hasEntryFeature(spyQuery), true)
        const emptySnap = Result.getOrThrow(constructStreamingSnapshot(cut1Empty, spyQuery))
        assert.deepEqual(emptySnap.manifest.streaming.taSignals, { topic: taTopic, records: [] })
        const emptyRows = Result.getOrThrow(persistIntradayRecordRows(emptySnap))
        assert.deepEqual(
          Result.getOrThrow(reproduceStreamingSnapshot(emptySnap.manifest, emptyRows)).manifest,
          emptySnap.manifest,
        )

        // Stream live TA messages in Epoch 1 (accepted PT1S/PT1M, ignored out-of-universe, rejected rest & malformed).
        reasons.length = 0
        appendLog(taTopic, rawTaPt1s, observedAtMs - 1_000)
        appendLog(taTopic, rawTaPt1m, rangeEndMs)
        appendLog(taTopic, rawTaIgnored, observedAtMs - 1_000)
        appendLog(taTopic, rawTaRest, observedAtMs - 1_000)
        appendLog(taTopic, rawTaBad, observedAtMs - 1_000)

        const deadline1 = Date.now() + 3_000
        while (Date.now() < deadline1) {
          const cut = yield* market.read
          if (cut.projection.offsets.get(`${taTopic}:0`) === '4') break
          yield* Effect.sleep('20 millis')
        }
        const cut1After = yield* market.read
        assert.equal(cut1After.projection.offsets.get(`${taTopic}:0`), '4')
        assert.equal(cut1After.projection.rejections.size, 0)
        assert.equal(cut1After.projection.taSignals.symbols.get('AAPL')?.pt1s.length, 1)
        assert.equal(cut1After.projection.taSignals.symbols.get('AAPL')?.pt1m.length, 1)
        assert.equal(cut1After.projection.taSignals.rejections.length, 2)
        assert.equal(reasons.includes(MarketChangeReason.Data), false)
        const snap1 = Result.getOrThrow(constructStreamingSnapshot(cut1After, spyQuery))
        assert.deepEqual(snap1.manifest.candidateExclusions ?? [], [])
        assert.equal(snap1.manifest.streaming.taSignals?.records.length, 2)
        const rows1 = Result.getOrThrow(persistIntradayRecordRows(snap1))
        assert.deepEqual(Result.getOrThrow(reproduceStreamingSnapshot(snap1.manifest, rows1)).manifest, snap1.manifest)

        // Advance TA log to an empty retained tail before Epoch 2 recovery to prove pre-first-packet readiness.
        topicLogs.set(taTopic, { entries: new Map(), start: 5n, end: 5n })
        readyGate = yield* Deferred.make()
        consumers[0].emit('consumer:group:rebalance')
        yield* Deferred.await(readyGate).pipe(Effect.timeout('5 seconds'))

        const cut2 = yield* market.read
        assert.notEqual(cut2.projection.epoch, cut1Empty.projection.epoch)
        assert.equal(cut2.projection.taSignals.topic, taTopic)
        assert.equal(cut2.projection.taSignals.symbols.size, 0)
        assert.equal((yield* market.status).ready, true)
        assert.equal(yield* market.hasEntryFeature(spyQuery), true)

        // Deliver a fresh TA packet in Epoch 2.
        appendLog(taTopic, rawTaEpoch2, observedAtMs - 1_000)
        const deadline2 = Date.now() + 3_000
        while (Date.now() < deadline2) {
          const cut = yield* market.read
          if (cut.projection.taSignals.symbols.get('AMZN')?.pt1s.length === 1) break
          yield* Effect.sleep('20 millis')
        }
        const cut2After = yield* market.read
        assert.equal(cut2After.projection.taSignals.symbols.get('AMZN')?.pt1s.length, 1)
        assert.equal(cut2After.projection.rejections.size, 0)
      }).pipe(Effect.provide(Logger.layer([]))),
    )
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void))
  }

  assert.equal(epochs.length, 2)
  const [epoch1, epoch2] = epochs
  assert.notEqual(epoch1.captureId, epoch2.captureId)
  assert.equal(endsByCapture.get(epoch1.captureId)?.status, 'STOPPED')
  assert.equal(endsByCapture.get(epoch2.captureId)?.status, 'STOPPED')

  const epoch1Records = (chunksByCapture.get(epoch1.captureId) ?? []).flatMap((chunk) =>
    Result.getOrThrow(decodeNativeArrivalChunk(chunk, epoch1)),
  )
  const taArrivals = epoch1Records.filter((record) => record.record.topic === taTopic)
  assert.equal(taArrivals.length, 5)
  assert.deepEqual(
    taArrivals.map((record) => record.receipt.disposition),
    [
      CaptureDisposition.Accepted,
      CaptureDisposition.Accepted,
      CaptureDisposition.Ignored,
      CaptureDisposition.Rejected,
      CaptureDisposition.Rejected,
    ],
  )
  assert.equal(taArrivals[0].schemaVersion, 'bayn.original-market-arrival.v3')
  assert.equal(taArrivals[0].rawEncoding, 'base64')
  assert.equal(Buffer.from(taArrivals[0].rawValue, 'base64').equals(rawTaPt1s), true)
  const cryptoArrival = epoch1Records.find((record) => record.record.topic === cryptoSource.topics.quotes)
  assert.ok(cryptoArrival !== undefined)
  assert.equal(cryptoArrival.schemaVersion, 'bayn.original-market-arrival.v3')
  assert.equal(cryptoArrival.rawEncoding, 'utf8')
  assert.equal(cryptoArrival.rawValue, cryptoQuoteRaw.toString('utf8'))

  const replaySource = {
    runId: '6'.repeat(64),
    sourceManifestHash: '5'.repeat(64),
    marketSources,
    deliveryModel: {
      schemaVersion: 'bayn.original-capture-arrivals.v1',
      description: 'Node mixed IEX + crypto + TA capture replay',
      tieBreak: 'availability-receipt-sequence',
      captureId: epoch1.captureId,
      consumerEpoch: epoch1.bootstrap.epoch,
      exportManifestHash: '4'.repeat(64),
      intervalReceiptHash: '3'.repeat(64),
      finalConsumerSequence: epoch1Records.length,
    },
  }
  let cursor = Result.getOrThrow(
    createHistoricalMarketCursor(replaySource.runId, marketSources, undefined, replaySource),
  )
  for (const arrival of epoch1Records) {
    cursor = Result.getOrThrow(advanceHistoricalMarketCursor(cursor, arrival))
  }
  assert.equal(cursor.projection.taSignals.topic, taTopic)
  assert.equal(cursor.projection.taSignals.symbols.get('AAPL')?.pt1s.length, 1)
  assert.equal(cursor.projection.taSignals.symbols.get('AAPL')?.pt1m.length, 1)
  assert.equal(cursor.projection.taSignals.rejections.length, 2)
  assert.equal(cursor.projection.quotes.has('BTC/USD'), true)
  assert.equal(cursor.projection.rejections.size, 0)

  await nextTurn()
  assert.equal(closeMock.mock.callCount(), 2)
  for (const call of closeMock.mock.calls) {
    assert.equal(call.this.closed, true)
    assert.equal(call.this.streamsCount, 0)
  }
  assert.equal(commitMock.mock.callCount(), 0)
  mock.restoreAll()
  console.log(`${mode}: Kafka stream owned and closed without an unhandled error`)
  process.exit(0)
}

let finishJoin
const coordinatorFailure = new ProtocolError('COORDINATOR_NOT_AVAILABLE')
const closeFailure =
  mode === 'coordinator-fatal-close'
    ? new MultipleErrors('failed group shutdown', [coordinatorFailure, new AuthenticationError('private detail')])
    : coordinatorFailure
mock.method(Consumer.prototype, 'joinGroup', function (_options, callback) {
  finishJoin = () => {
    this.memberId = 'test-member'
    if (mode === 'payloads') this.assignments = [{ topic: 'bars', partitions: [0] }]
    if (mode === 'ta-signals-base64')
      this.assignments = [
        { topic: 'bars', partitions: [0] },
        { topic: 'torghut.ta.signals.v1', partitions: [0] },
      ]
    callback(null, this.memberId)
  }
})

const transport = platformaticProjectionTransport(
  {
    brokers: ['127.0.0.1:1'],
    username: 'test',
    password: Redacted.make('unused'),
    groupPrefix: 'test',
    operationTimeoutMs: 100,
    bootstrapTimeoutMs: 100,
    timestampPolicy: KafkaBootstrapTimestampPolicy.ProducerClock,
    ...(mode === 'ta-signals-base64' ? { taSignalsTopic: 'torghut.ta.signals.v1' } : {}),
  },
  'late-stream',
  mode === 'ta-signals-base64',
  mode === 'ta-signals-base64',
  mode === 'ta-signals-base64' ? new Set(['torghut.ta.signals.v1']) : undefined,
)
const positions =
  mode === 'ta-signals-base64'
    ? [
        { topic: 'bars', partition: 0, offset: '0' },
        { topic: 'torghut.ta.signals.v1', partition: 0, offset: '0' },
      ]
    : [{ topic: 'bars', partition: 0, offset: '0' }]
const failures = []
let progress = 0
const progressed = () => {
  progress++
}
if (mode === 'closed') {
  await transport.close()
  await assert.rejects(
    transport.consume(positions, (cause) => failures.push(cause), progressed),
    /closed/i,
  )
  assert.equal(finishJoin, undefined)
} else if (mode === 'late') {
  const rejected = assert.rejects(
    transport.consume(positions, (cause) => failures.push(cause), progressed),
    /closed/i,
  )
  const closing = transport.close()
  setImmediate(() => finishJoin())
  await closing
  await rejected
} else {
  assert.ok(
    mode === 'construct' ||
      mode === 'shutdown' ||
      mode === 'payloads' ||
      mode === 'ta-signals-base64' ||
      mode === 'coordinator-close' ||
      mode === 'coordinator-fatal-close',
  )
  const constructionError = new Error('offset refresh failed during construction')
  mock.method(Consumer.prototype, 'listOffsets', function (_options, callback) {
    if (mode === 'ta-signals-base64') {
      callback(
        null,
        new Map([
          ['bars', [1n]],
          ['torghut.ta.signals.v1', [1n]],
        ]),
      )
      return
    }
    callback(mode === 'construct' ? constructionError : null, new Map([['bars', [mode === 'payloads' ? 3n : 0n]]]))
  })
  const payloads = [Buffer.from('é'), Buffer.from([0x80]), Buffer.alloc(0)]
  const binaryTaFrame = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x09, 0x80, 0x81, 0xfe, 0xff, 0xc0, 0xaf, 0x00, 0x01])
  if (mode === 'payloads' || mode === 'ta-signals-base64') {
    const originalConsume = Reflect.get(Consumer.prototype, 'consume')
    mock.method(Consumer.prototype, 'consume', function (options, callback) {
      return originalConsume.call(this, { ...options, maxFetches: 1 }, callback)
    })
    mock.method(Consumer.prototype, 'metadata', (_options, callback) =>
      setImmediate(() =>
        callback(null, {
          topics: new Map([
            ['bars', { id: 'bar-id', partitions: [{ leader: 0, leaderEpoch: 1, replicas: [0] }] }],
            ...(mode === 'ta-signals-base64'
              ? [['torghut.ta.signals.v1', { id: 'ta-id', partitions: [{ leader: 0, leaderEpoch: 1, replicas: [0] }] }]]
              : []),
          ]),
          brokers: new Map([[0, {}]]),
        }),
      ),
    )
    mock.method(Consumer.prototype, 'fetch', (_options, callback) =>
      setImmediate(() =>
        callback(null, {
          responses:
            mode === 'ta-signals-base64'
              ? [
                  {
                    topicId: 'bar-id',
                    partitions: [
                      {
                        partitionIndex: 0,
                        records: [
                          {
                            firstOffset: 0n,
                            firstTimestamp: 0n,
                            lastOffsetDelta: 0,
                            attributes: 0,
                            partitionLeaderEpoch: 1,
                            records: [
                              { value: binaryTaFrame, offsetDelta: 0, timestampDelta: 0n, key: null, headers: [] },
                            ],
                          },
                        ],
                      },
                    ],
                  },
                  {
                    topicId: 'ta-id',
                    partitions: [
                      {
                        partitionIndex: 0,
                        records: [
                          {
                            firstOffset: 0n,
                            firstTimestamp: 0n,
                            lastOffsetDelta: 0,
                            attributes: 0,
                            partitionLeaderEpoch: 1,
                            records: [
                              { value: binaryTaFrame, offsetDelta: 0, timestampDelta: 0n, key: null, headers: [] },
                            ],
                          },
                        ],
                      },
                    ],
                  },
                ]
              : [
                  {
                    topicId: 'bar-id',
                    partitions: [
                      {
                        partitionIndex: 0,
                        records: [
                          {
                            firstOffset: 0n,
                            firstTimestamp: 0n,
                            lastOffsetDelta: 2,
                            attributes: 0,
                            partitionLeaderEpoch: 1,
                            records: payloads.map((value, offsetDelta) => ({
                              value,
                              offsetDelta,
                              timestampDelta: 0n,
                              key: null,
                              headers: [],
                            })),
                          },
                        ],
                      },
                    ],
                  },
                ],
        }),
      ),
    )
  }
  const attempt = transport.consume(positions, (cause) => failures.push(cause), progressed)
  setImmediate(() => finishJoin())
  const stream = await attempt
  if (mode === 'construct') {
    await assert.rejects(stream[Symbol.asyncIterator]().next(), constructionError)
    assert.deepEqual(failures, [constructionError])
  } else if (mode === 'payloads') {
    const records = []
    for await (const record of stream) records.push(record)
    assert.equal(records.length, payloads.length)
    assert.ok(progress >= payloads.length)
    payloads.forEach((bytes, index) => {
      assert.equal(records[index].offset, String(index))
      assert.equal(records[index].value, bytes.toString('utf-8'))
      assert.equal(records[index].rawByteLength, bytes.byteLength)
      assert.equal(records[index].rawValue, undefined)
      assert.equal(records[index].rawValueSha256, undefined)
    })
  } else if (mode === 'ta-signals-base64') {
    const records = []
    for await (const record of stream) records.push(record)
    assert.equal(records.length, 2)
    const barRecord = records.find((record) => record.topic === 'bars')
    const taRecord = records.find((record) => record.topic === 'torghut.ta.signals.v1')
    assert.ok(barRecord !== undefined && taRecord !== undefined)
    assert.equal(barRecord.value, binaryTaFrame.toString('utf-8'))
    assert.notEqual(barRecord.value, binaryTaFrame.toString('base64'))
    assert.equal(taRecord.value, binaryTaFrame.toString('base64'))
    assert.deepEqual(Buffer.from(taRecord.value, 'base64'), binaryTaFrame)
    assert.deepEqual(Buffer.from(taRecord.rawValue), binaryTaFrame)
    assert.equal(taRecord.rawByteLength, binaryTaFrame.byteLength)
  } else {
    await nextTurn()
    if (mode === 'coordinator-fatal-close') await assert.rejects(transport.close(), closeFailure)
    else await transport.close()
  }
}
await nextTurn()
if (mode === 'coordinator-fatal-close') await assert.rejects(transport.close(), closeFailure)
else await transport.close()
await nextTurn()
assert.equal(closeMock.mock.callCount(), 1)
assert.equal(closeMock.mock.calls[0].this.closed, true)
assert.equal(closeMock.mock.calls[0].this.streamsCount, 0)
assert.equal(commitMock.mock.callCount(), 0)
if (mode !== 'construct') assert.deepEqual(failures, [])
mock.restoreAll()
console.log(`${mode}: Kafka stream owned and closed without an unhandled error`)
