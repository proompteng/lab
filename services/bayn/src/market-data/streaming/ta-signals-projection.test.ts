import { expect, test } from 'bun:test'
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../../hash'
import { cryptoMarketFixture } from '../../testing/crypto-market-fixture'
import { simulationFixture } from '../../testing/simulated-streaming-fixture'
import { streamingFixture } from '../../testing/streaming-market-fixture'
import { IntradayBenchmarkEvidencePolicy, IntradaySnapshotPurpose } from '../intraday/model'
import { persistIntradayRecordRows } from '../intraday/verification'
import { createLiveStreamingProjection, emptyStreamingProjection, incorporateMarketRecord } from './projection'
import { compactStreamingProjection } from './query-cut'
import { reproduceSimulatedSnapshot, reproduceStrategySnapshot, reproduceStreamingSnapshot } from './replay'
import { constructSimulatedSnapshot, constructStreamingSnapshot } from './snapshot'
import { taSignalAvroSchema, taSignalSchemaId, taSignalsTopic, taSignalWireMagicByte } from './ta-signal'
import {
  compareTaSignalRevisions,
  TaSignalReceiptSchema,
  emptyTaSignalsProjection,
  selectTaSignals,
  taSignalMaximumRetainedPt1mWindows,
  taSignalMaximumRetainedPt1sWindows,
  taSignalMaximumRetainedRevisionsPerWindow,
  taSignalsSnapshotEvidence,
  type ObservedTaSignal,
} from './ta-signals-projection'
import { emptyWebullProjection } from './webull-projection'

interface AvscTypeLike {
  toBuffer(value: unknown): Buffer
}

interface AvscLike {
  readonly Type: {
    forSchema(
      schema: unknown,
      options: {
        readonly wrapUnions: boolean
        readonly registry: Readonly<Record<string, unknown>>
      },
    ): AvscTypeLike
  }
  readonly types: {
    readonly LongType: {
      __with(spec: {
        fromBuffer(buf: Buffer): bigint
        toBuffer(value: bigint): Buffer
        fromJSON(value: string | number): bigint
        toJSON(value: bigint): string
        isValid(value: unknown): boolean
        compare(left: bigint, right: bigint): number
      }): unknown
    }
  }
}

const loadAvsc = (): AvscLike => {
  const req = createRequire(import.meta.url)
  const kafkaEntry = realpathSync(req.resolve('@platformatic/kafka'))
  const kafkaReq = createRequire(kafkaEntry)
  return kafkaReq('avsc') as AvscLike
}

const avsc = loadAvsc()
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
const avroType = avsc.Type.forSchema(taSignalAvroSchema, {
  wrapUnions: false,
  registry: { long: bigIntLongType },
})

interface TaSignalInput {
  readonly symbol?: string
  readonly seq?: bigint
  readonly size?: 'PT1S' | 'PT1M'
  readonly step?: string | null
  readonly windowStartMs?: number
  readonly windowEndMs?: number
  readonly eventTs?: string
  readonly ingestTs?: string
  readonly isFinal?: boolean | null
  readonly source?: string | null
  readonly version?: number | null
  readonly ema12?: number
  readonly ema26?: number
  readonly rsi14?: number | null
}

const fixture = streamingFixture()
const rangeEndMs = Date.parse(fixture.query.rangeEndAt)
const observedAtMs = Date.parse(fixture.query.observedAt)
const baseSource = fixture.cut.projection.sources.get(fixture.query.universeId)
if (baseSource === undefined) throw new Error('Missing fixture source')
const universe = { ...baseSource, topics: { ...baseSource.topics, taSignals: taSignalsTopic } }

const encodeTaSignalBase64 = (input: TaSignalInput = {}): string => {
  const size = input.size ?? 'PT1S'
  const durationMs = size === 'PT1M' ? 60_000 : 1_000
  const windowEndMs = input.windowEndMs ?? (size === 'PT1M' ? rangeEndMs : observedAtMs - 1_000)
  const windowStartMs = input.windowStartMs ?? windowEndMs - durationMs
  const eventTs = input.eventTs ?? new Date(size === 'PT1S' ? windowEndMs : windowStartMs).toISOString()
  const ingestTs = input.ingestTs ?? new Date(windowEndMs + 200).toISOString()
  const body = avroType.toBuffer({
    ingest_ts: ingestTs,
    event_ts: eventTs,
    symbol: input.symbol ?? 'AAPL',
    seq: input.seq ?? 10n,
    is_final: input.isFinal === undefined ? true : input.isFinal,
    source: input.source === undefined ? 'ta' : input.source,
    window: {
      size,
      step: input.step === undefined ? size : input.step,
      start: new Date(windowStartMs).toISOString(),
      end: new Date(windowEndMs).toISOString(),
    },
    macd: { macd: 0.12, signal: 0.08, hist: 0.04 },
    ema: { ema12: input.ema12 ?? 101.25, ema26: input.ema26 ?? 100.75 },
    rsi14: input.rsi14 === undefined ? 58.5 : input.rsi14,
    boll: { mid: 100.5, upper: 102.0, lower: 99.0 },
    vwap: { session: 100.8, w5m: 101.0 },
    imbalance: { spread: 0.01, bid_px: 101.0, ask_px: 101.01, bid_sz: 200, ask_sz: 150 },
    vol_realized: { w60s: 0.0012 },
    microstructure_signal_v1: null,
    version: input.version === undefined ? 2 : input.version,
  })
  const header = Buffer.allocUnsafe(5)
  header.writeUInt8(taSignalWireMagicByte, 0)
  header.writeUInt32BE(taSignalSchemaId, 1)
  return Buffer.concat([header, body]).toString('base64')
}

const makeRecord = (
  offset: string,
  input: TaSignalInput = {},
  overrides: { readonly partition?: number; readonly timestampMs?: number; readonly value?: string } = {},
) => {
  const size = input.size ?? 'PT1S'
  const durationMs = size === 'PT1M' ? 60_000 : 1_000
  const windowEndMs = input.windowEndMs ?? (size === 'PT1M' ? rangeEndMs : observedAtMs - 1_000)
  const windowStartMs = input.windowStartMs ?? windowEndMs - durationMs
  const eventTs = input.eventTs ?? new Date(size === 'PT1S' ? windowEndMs : windowStartMs).toISOString()
  return {
    topic: taSignalsTopic,
    partition: overrides.partition ?? 0,
    offset,
    timestampMs: overrides.timestampMs ?? Date.parse(eventTs),
    value: overrides.value ?? encodeTaSignalBase64(input),
  }
}

const initial = () => emptyStreamingProjection('ta-test', undefined, undefined, taSignalsTopic)

const makeCut = (
  baseCut: ReturnType<typeof streamingFixture>['cut'],
  projection: ReturnType<typeof initial>,
  extraTopics: readonly { readonly topic: string; readonly partition: number; readonly endOffset: string }[] = [],
) => {
  const partitionEnds = new Map<string, { topic: string; partition: number; endOffset: string }>()
  for (const partition of baseCut.bootstrap.partitions) {
    partitionEnds.set(`${partition.topic}:${partition.partition}`, {
      topic: partition.topic,
      partition: partition.partition,
      endOffset: partition.endOffset,
    })
  }
  for (const [key, offset] of projection.offsets) {
    if (key.startsWith(`${taSignalsTopic}:`)) {
      const partition = Number(key.slice(key.lastIndexOf(':') + 1))
      partitionEnds.set(key, { topic: taSignalsTopic, partition, endOffset: String(BigInt(offset) + 1n) })
    }
  }
  for (const entry of extraTopics) {
    partitionEnds.set(`${entry.topic}:${entry.partition}`, entry)
  }
  if (![...partitionEnds.values()].some((entry) => entry.topic === taSignalsTopic)) {
    partitionEnds.set(`${taSignalsTopic}:0`, { topic: taSignalsTopic, partition: 0, endOffset: '0' })
  }
  const ordered = [...partitionEnds.values()].toSorted((a, b) =>
    a.topic < b.topic ? -1 : a.topic > b.topic ? 1 : a.partition - b.partition,
  )
  return {
    ...baseCut,
    projection,
    positions: ordered.map(({ topic, partition, endOffset }) => ({ topic, partition, offset: endOffset })),
    bootstrap: {
      ...baseCut.bootstrap,
      partitions: ordered.map(({ topic, partition, endOffset }) => ({
        topic,
        partition,
        logStartOffset: '0',
        startOffset: '0',
        endOffset,
      })),
    },
  }
}

const recomputeHashes = <T extends Record<string, unknown>>(manifest: T): T => {
  const { contentHash: _c, snapshotId: _s, ...material } = manifest
  const contentHash = Result.getOrThrow(canonicalHashV1Result(material))
  const snapshotId = Result.getOrThrow(canonicalHashV1Result({ ...material, contentHash }))
  return { ...manifest, contentHash, snapshotId }
}

test('selects exact PT1M rangeEnd and newest completed PT1S within 30s per symbol', () => {
  let state = initial()
  const wrongPt1m = makeRecord('0', { symbol: 'AAPL', size: 'PT1M', windowEndMs: rangeEndMs - 60_000 })
  const exactPt1m = makeRecord('1', { symbol: 'AAPL', size: 'PT1M', windowEndMs: rangeEndMs })
  const stalePt1s = makeRecord('2', { symbol: 'AAPL', size: 'PT1S', windowEndMs: observedAtMs - 31_000 })
  const exact30sPt1s = makeRecord('3', { symbol: 'AMZN', size: 'PT1S', windowEndMs: observedAtMs - 30_000 })
  const olderPt1s = makeRecord('4', { symbol: 'AAPL', size: 'PT1S', windowEndMs: observedAtMs - 5_000 })
  const newestPt1s = makeRecord('5', { symbol: 'AAPL', size: 'PT1S', windowEndMs: observedAtMs - 1_000 })
  const futurePt1s = makeRecord('6', {
    symbol: 'AAPL',
    size: 'PT1S',
    windowEndMs: observedAtMs + 1_000,
    ingestTs: new Date(observedAtMs + 1_100).toISOString(),
  })
  for (const record of [wrongPt1m, exactPt1m, stalePt1s, exact30sPt1s, olderPt1s, newestPt1s, futurePt1s]) {
    state = incorporateMarketRecord(state, record, universe, observedAtMs)
  }

  const selected = selectTaSignals(state.taSignals, fixture.query, ['AAPL', 'AMZN'])
  expect(selected.map((entry) => entry.offset)).toEqual(['1', '3', '5'])
  expect(selected.map((entry) => `${entry.value.symbol}:${entry.windowSize}`)).toEqual([
    'AAPL:PT1M',
    'AMZN:PT1S',
    'AAPL:PT1S',
  ])

  // At observedAtMs + 1ms, AMZN's PT1S window is 30_001ms old and must expire.
  const oneMsLater = selectTaSignals(
    state.taSignals,
    { ...fixture.query, observedAt: new Date(observedAtMs + 1).toISOString() },
    ['AAPL', 'AMZN'],
  )
  expect(oneMsLater.map((entry) => entry.offset)).toEqual(['1', '5'])
})

test('filters premarket, postmarket, and early-close out-of-session signals without harming IEX snapshot', () => {
  const premarketEndMs = Date.parse('2026-09-04T13:29:00.000Z')
  const postmarketEndMs = Date.parse('2026-09-04T20:01:00.000Z')
  const regularEndMs = rangeEndMs
  let projection = fixture.cut.projection
  projection = incorporateMarketRecord(
    projection,
    makeRecord('0', { symbol: 'AAPL', size: 'PT1M', windowEndMs: premarketEndMs }),
    universe,
    premarketEndMs + 500,
  )
  projection = incorporateMarketRecord(
    projection,
    makeRecord('1', { symbol: 'AAPL', size: 'PT1M', windowEndMs: postmarketEndMs }),
    universe,
    postmarketEndMs + 500,
  )
  projection = incorporateMarketRecord(
    projection,
    makeRecord('2', { symbol: 'AAPL', size: 'PT1M', windowEndMs: regularEndMs }),
    universe,
    regularEndMs + 500,
  )
  expect(projection.taSignals.symbols.get('AAPL')?.pt1m).toHaveLength(1)
  expect(projection.taSignals.rejections).toHaveLength(0)

  // Early-close session ending before rangeEndMs withholds even regular-clock records beyond calendar close.
  const earlyCalendar = {
    ...fixture.query.calendar,
    sessions: fixture.query.calendar.sessions.map((s) => ({ ...s, closeAt: '2026-09-04T14:29:00.000Z' })),
    providerSessions: fixture.query.calendar.providerSessions.map((s) => ({
      ...s,
      regularCloseAt: '2026-09-04T14:29:00.000Z',
    })),
  }
  expect(selectTaSignals(projection.taSignals, { ...fixture.query, calendar: earlyCalendar }, ['AAPL'])).toHaveLength(0)

  const snapshot = Result.getOrThrow(constructStreamingSnapshot(makeCut(fixture.cut, projection), fixture.query))
  expect(snapshot.manifest.streaming.taSignals?.records).toHaveLength(1)
  expect(snapshot.manifest.streaming.taSignals?.records[0]?.offset).toBe('2')
  expect(snapshot.bars).toEqual(fixture.snapshot.bars)
})

test('enforces strict ingestTs <= observedAt and availableAtMs <= observedAt with event-time Kafka timestamp', () => {
  const subMsFutureIngest = new Date(observedAtMs).toISOString().replace(/\.(\d{3})Z$/, '.$1000001Z')
  let state = initial()
  // Kafka timestampMs is event time (60s earlier than ingestTs/availableAtMs) and must be accepted.
  const pt1mEventTime = makeRecord('0', {
    symbol: 'AAPL',
    size: 'PT1M',
    windowEndMs: rangeEndMs,
    ingestTs: new Date(observedAtMs).toISOString(),
  })
  expect(pt1mEventTime.timestampMs).toBe(rangeEndMs - 60_000)
  state = incorporateMarketRecord(state, pt1mEventTime, universe, observedAtMs)

  // Sub-millisecond ingestTs past observedAt must be withheld until observedAt advances past it.
  const futureIngest = makeRecord('1', {
    symbol: 'AAPL',
    size: 'PT1S',
    windowEndMs: observedAtMs - 1_000,
    ingestTs: subMsFutureIngest,
  })
  state = incorporateMarketRecord(state, futureIngest, universe, observedAtMs)

  // Arrival past observedAt must be withheld at observedAt.
  const lateArrival = makeRecord('2', {
    symbol: 'AMZN',
    size: 'PT1S',
    windowEndMs: observedAtMs - 1_000,
    ingestTs: new Date(observedAtMs - 500).toISOString(),
  })
  state = incorporateMarketRecord(state, lateArrival, universe, observedAtMs + 1)

  expect(selectTaSignals(state.taSignals, fixture.query, ['AAPL', 'AMZN']).map((e) => e.offset)).toEqual(['0'])
  const atNextMs = selectTaSignals(
    state.taSignals,
    { ...fixture.query, observedAt: new Date(observedAtMs + 1).toISOString() },
    ['AAPL', 'AMZN'],
  )
  expect(atNextMs.map((e) => e.offset)).toEqual(['0', '1', '2'])
})

test('bounds per-symbol retained PT1M and PT1S windows and revisions', () => {
  let state = initial()
  for (let i = 0; i < 20; i++) {
    const windowEndMs = rangeEndMs - (20 - i) * 60_000
    state = incorporateMarketRecord(
      state,
      makeRecord(String(i), { symbol: 'AAPL', size: 'PT1M', windowEndMs, seq: BigInt(i + 1) }),
      universe,
      windowEndMs + 500,
    )
  }
  for (let i = 0; i < 100; i++) {
    const windowEndMs = observedAtMs - (100 - i) * 1_000
    state = incorporateMarketRecord(
      state,
      makeRecord(String(100 + i), { symbol: 'AAPL', size: 'PT1S', windowEndMs, seq: BigInt(100 + i) }),
      universe,
      windowEndMs + 500,
    )
  }
  const retained = state.taSignals.symbols.get('AAPL')
  expect(retained?.pt1m).toHaveLength(taSignalMaximumRetainedPt1mWindows)
  expect(retained?.pt1s).toHaveLength(taSignalMaximumRetainedPt1sWindows)
  expect(retained?.pt1m[0]?.windowEndMs).toBe(rangeEndMs - 60_000)
  expect(retained?.pt1s[0]?.windowEndMs).toBe(observedAtMs - 1_000)

  // Bound revisions per window as well.
  for (let rev = 0; rev < 8; rev++) {
    state = incorporateMarketRecord(
      state,
      makeRecord(String(1000 + rev), {
        symbol: 'AAPL',
        size: 'PT1M',
        windowEndMs: rangeEndMs,
        seq: BigInt(rev + 1),
        ingestTs: new Date(rangeEndMs + 200 + rev).toISOString(),
        ema12: 100 + rev,
      }),
      universe,
      rangeEndMs + 500 + rev,
    )
  }
  const newestGroup = (state.taSignals.symbols.get('AAPL')?.pt1m ?? []).filter(
    (entry) => entry.windowEndMs === rangeEndMs,
  )
  expect(newestGroup).toHaveLength(taSignalMaximumRetainedRevisionsPerWindow)
  expect(newestGroup[0]?.value.ema?.ema12).toBe(107)
})

test('handles producer restart seq reset, symmetric partition/offset order, duplicate bytes, and conflicts', () => {
  const ingestAt = new Date(rangeEndMs + 300).toISOString()
  const preRestart = makeRecord('0', {
    symbol: 'AAPL',
    size: 'PT1M',
    windowEndMs: rangeEndMs,
    seq: 5_000n,
    ingestTs: ingestAt,
    ema12: 101.0,
  })
  const postRestart = makeRecord('1', {
    symbol: 'AAPL',
    size: 'PT1M',
    windowEndMs: rangeEndMs,
    seq: 1n,
    ingestTs: new Date(rangeEndMs + 400).toISOString(),
    ema12: 102.5,
  })
  const withPre = incorporateMarketRecord(initial(), preRestart, universe, rangeEndMs + 500)
  const withBoth = incorporateMarketRecord(withPre, postRestart, universe, rangeEndMs + 900)

  // Earlier cut sees only pre-restart record (no future revision leak).
  expect(
    selectTaSignals(withBoth.taSignals, { ...fixture.query, observedAt: new Date(rangeEndMs + 700).toISOString() }, [
      'AAPL',
    ])[0]?.value.ema?.ema12,
  ).toBe(101.0)
  // Later cut selects post-restart revision even though seq reset from 5000 -> 1.
  expect(selectTaSignals(withBoth.taSignals, fixture.query, ['AAPL'])[0]?.value.ema?.ema12).toBe(102.5)

  // Symmetric tie-break across partitions independent of arrival order.
  const partA = makeRecord(
    '5',
    { symbol: 'AAPL', size: 'PT1M', windowEndMs: rangeEndMs, seq: 99n, ingestTs: ingestAt, ema12: 101.1 },
    { partition: 0 },
  )
  const partB = makeRecord(
    '2',
    { symbol: 'AAPL', size: 'PT1M', windowEndMs: rangeEndMs, seq: 1n, ingestTs: ingestAt, ema12: 101.9 },
    { partition: 1 },
  )
  const ab = incorporateMarketRecord(
    incorporateMarketRecord(initial(), partA, universe, rangeEndMs + 500),
    partB,
    universe,
    rangeEndMs + 500,
  )
  const ba = incorporateMarketRecord(
    incorporateMarketRecord(initial(), partB, universe, rangeEndMs + 500),
    partA,
    universe,
    rangeEndMs + 500,
  )
  expect(selectTaSignals(ab.taSignals, fixture.query, ['AAPL'])[0]?.value.ema?.ema12).toBe(101.9)
  expect(selectTaSignals(ba.taSignals, fixture.query, ['AAPL'])[0]?.value.ema?.ema12).toBe(101.9)

  // Exact byte duplicate preserves first availability.
  const duplicate = incorporateMarketRecord(withPre, { ...preRestart, offset: '2' }, universe, rangeEndMs + 1_200)
  expect(selectTaSignals(duplicate.taSignals, fixture.query, ['AAPL'])[0]?.availableAtMs).toBe(rangeEndMs + 500)

  // Conflicting immutable record at the same (topic, partition, offset) withholds TA signals without harming IEX.
  const conflict = incorporateMarketRecord(
    withPre,
    {
      ...preRestart,
      value: encodeTaSignalBase64({ symbol: 'AAPL', size: 'PT1M', windowEndMs: rangeEndMs, ema12: 199 }),
    },
    universe,
    rangeEndMs + 1_500,
  )
  expect(conflict.rejections).toBe(withPre.rejections)
  expect(conflict.taSignals.rejections.at(-1)?.conflict).toBe(true)
  expect(selectTaSignals(conflict.taSignals, fixture.query, ['AAPL'])).toHaveLength(0)
  // Earlier cut before conflict arrival still reproduces original record.
  expect(
    selectTaSignals(conflict.taSignals, { ...fixture.query, observedAt: new Date(rangeEndMs + 1_499).toISOString() }, [
      'AAPL',
    ]),
  ).toHaveLength(1)
})

test('filters foreign symbols, unapproved sources, non-final frames, and invalid bytes without poisoning state', () => {
  let projection = fixture.cut.projection
  const records = [
    makeRecord('0', { symbol: 'ZZZZ', size: 'PT1S', windowEndMs: observedAtMs - 1_000 }),
    makeRecord('1', { symbol: 'AAPL', size: 'PT1S', windowEndMs: observedAtMs - 1_000, source: 'rest' }),
    makeRecord('2', { symbol: 'AAPL', size: 'PT1S', windowEndMs: observedAtMs - 1_000, isFinal: false }),
    makeRecord('3', {}, { value: 'not-base64!!!' }),
    makeRecord('4', {}, { value: Buffer.from([1, 2, 3, 4, 5, 6]).toString('base64') }),
    makeRecord('5', { symbol: 'AAPL', size: 'PT1S', windowEndMs: observedAtMs - 1_000 }),
    makeRecord('6', { symbol: 'AMZN', size: 'PT1S', windowEndMs: observedAtMs - 1_000 }),
  ]
  for (const record of records) {
    projection = incorporateMarketRecord(projection, record, universe, observedAtMs)
  }
  expect(projection.rejections).toBe(fixture.cut.projection.rejections)
  expect(projection.taSignals.symbols.has('ZZZZ')).toBe(false)
  // Non-relevant symbol omitted when query.symbols selects only AAPL.
  const aaplOnlyQuery = { ...fixture.query, symbols: ['AAPL'], candidateSymbols: ['AAPL'] }
  const snapshot = Result.getOrThrow(constructStreamingSnapshot(makeCut(fixture.cut, projection), aaplOnlyQuery))
  expect(snapshot.manifest.streaming.taSignals?.records.map((r) => r.symbol)).toEqual(['AAPL'])
  expect(snapshot.bars.every((bar) => bar.symbol === 'AAPL')).toBe(true)
})

test('streaming and simulated snapshots round-trip and reject every tamper vector including self-consistent hashes', () => {
  let projection = fixture.cut.projection
  const pt1m = makeRecord('0', { symbol: 'AAPL', size: 'PT1M', windowEndMs: rangeEndMs })
  const pt1s = makeRecord('1', { symbol: 'AAPL', size: 'PT1S', windowEndMs: observedAtMs - 1_000 })
  projection = incorporateMarketRecord(projection, pt1m, universe, rangeEndMs + 300)
  projection = incorporateMarketRecord(projection, pt1s, universe, observedAtMs - 500)

  const snapshot = Result.getOrThrow(constructStreamingSnapshot(makeCut(fixture.cut, projection), fixture.query))
  const rows = Result.getOrThrow(persistIntradayRecordRows(snapshot))
  expect(Result.getOrThrow(reproduceStreamingSnapshot(snapshot.manifest, rows)).manifest).toEqual(snapshot.manifest)
  expect(Result.getOrThrow(reproduceStrategySnapshot(snapshot.manifest, rows)).manifest).toEqual(snapshot.manifest)

  const evidence = snapshot.manifest.streaming.taSignals
  if (evidence === undefined) throw new Error('Expected taSignals evidence')
  const first = evidence.records[0]!
  const second = evidence.records[1]!

  const mutations = [
    { ...evidence, topic: 'other.ta.topic' },
    { ...evidence, topic: universe.topics.bars },
    { ...evidence, records: [{ ...first, symbol: 'AMZN' }, second] },
    { ...evidence, records: [{ ...first, partition: 1 }, second] },
    { ...evidence, records: [{ ...first, offset: '99' }, second] },
    { ...evidence, records: [{ ...first, sequence: projection.sequence + 1 }, second] },
    { ...evidence, records: [{ ...first, availableAtMs: observedAtMs + 1 }, second] },
    { ...evidence, records: [{ ...first, value: Buffer.from('tampered').toString('base64') }, second] },
    {
      ...evidence,
      records: [
        first,
        second,
        {
          symbol: 'AAPL',
          partition: 0,
          offset: '2',
          sequence: projection.sequence + 1,
          availableAtMs: observedAtMs - 400,
          value: encodeTaSignalBase64({ symbol: 'AAPL', size: 'PT1S', windowEndMs: observedAtMs - 2_000 }),
        },
      ],
    },
    {
      ...evidence,
      records: [
        first,
        {
          ...second,
          value: encodeTaSignalBase64({ symbol: 'AAPL', size: 'PT1S', windowEndMs: observedAtMs - 31_000 }),
        },
      ],
    },
    {
      ...evidence,
      records: [
        {
          ...first,
          value: encodeTaSignalBase64({ symbol: 'AAPL', size: 'PT1M', windowEndMs: rangeEndMs - 60_000 }),
        },
        second,
      ],
    },
    {
      ...evidence,
      records: [
        {
          ...first,
          value: encodeTaSignalBase64({
            symbol: 'AAPL',
            size: 'PT1M',
            windowEndMs: rangeEndMs,
            ingestTs: new Date(observedAtMs + 1).toISOString(),
          }),
        },
        second,
      ],
    },
    {
      ...evidence,
      records: [
        {
          ...first,
          value: encodeTaSignalBase64({
            symbol: 'AAPL',
            size: 'PT1M',
            windowEndMs: Date.parse('2026-09-04T13:29:00.000Z'),
          }),
        },
        second,
      ],
    },
    {
      ...evidence,
      records: [
        {
          ...first,
          symbol: 'ZZZZ',
          value: encodeTaSignalBase64({ symbol: 'ZZZZ', size: 'PT1M', windowEndMs: rangeEndMs }),
        },
        second,
      ],
    },
  ]

  for (const mutated of mutations) {
    const manifest = recomputeHashes({
      ...snapshot.manifest,
      streaming: { ...snapshot.manifest.streaming, taSignals: mutated },
    })
    expect(Result.isFailure(reproduceStreamingSnapshot(manifest, rows))).toBe(true)
  }

  // Simulated snapshot round-trip and mismatch check.
  const sim = simulationFixture()
  const simUniverse = {
    ...sim.source.marketSources[0]!,
    topics: { ...sim.source.marketSources[0]!.topics, taSignals: taSignalsTopic },
  }
  const simSource = { ...sim.source, marketSources: [simUniverse] as const }
  const simEndMs = Date.parse(sim.query.rangeEndAt)
  const simObservedMs = Date.parse(sim.query.observedAt)
  const simProjection = incorporateMarketRecord(
    {
      ...sim.cursor.projection,
      taSignals: emptyTaSignalsProjection(taSignalsTopic),
      sources: new Map([[simUniverse.universeId, simUniverse]]),
    },
    makeRecord('0', { symbol: simUniverse.symbols[0]!, size: 'PT1S', windowEndMs: simObservedMs - 1_000 }),
    simUniverse,
    simEndMs + 1_000,
  )
  const simCursor = {
    ...sim.cursor,
    source: simSource,
    marketSources: [simUniverse] as const,
    projection: simProjection,
  }
  const simSnapshot = Result.getOrThrow(constructSimulatedSnapshot(simCursor, simSource, sim.query))
  expect(simSnapshot.manifest.streaming.taSignals?.records).toHaveLength(1)
  const simRows = Result.getOrThrow(persistIntradayRecordRows(simSnapshot))
  expect(Result.getOrThrow(reproduceSimulatedSnapshot(simSnapshot.manifest, simRows)).manifest).toEqual(
    simSnapshot.manifest,
  )
  expect(
    Result.isFailure(
      reproduceSimulatedSnapshot(
        recomputeHashes({
          ...simSnapshot.manifest,
          streaming: {
            ...simSnapshot.manifest.streaming,
            taSignals: { ...simSnapshot.manifest.streaming.taSignals!, topic: 'other.topic' },
          },
        }),
        simRows,
      ),
    ),
  ).toBe(true)
})

test('preserves old snapshots unchanged when unconfigured and handles configured zero-record snapshots', () => {
  expect(fixture.snapshot.manifest.streaming.taSignals).toBeUndefined()
  const replayed = Result.getOrThrow(reproduceStreamingSnapshot(fixture.snapshot.manifest, fixture.rows))
  expect(replayed.manifest).toEqual(fixture.snapshot.manifest)

  const configuredEmpty = {
    ...fixture.cut.projection,
    sources: new Map([[universe.universeId, universe]]),
    taSignals: emptyTaSignalsProjection(taSignalsTopic),
  }
  const emptySnapshot = Result.getOrThrow(
    constructStreamingSnapshot(makeCut(fixture.cut, configuredEmpty), fixture.query),
  )
  expect(emptySnapshot.manifest.streaming.taSignals).toEqual({ topic: taSignalsTopic, records: [] })
  const rows = Result.getOrThrow(persistIntradayRecordRows(emptySnapshot))
  expect(Result.getOrThrow(reproduceStreamingSnapshot(emptySnapshot.manifest, rows)).manifest).toEqual(
    emptySnapshot.manifest,
  )
})

test('protects optional SPY, Webull coexistence, crypto exclusion, non-entry purposes, and compaction', () => {
  // Optional SPY without quotes/trades succeeds alongside TA signals.
  const spyQuery = {
    ...fixture.query,
    benchmarkEvidencePolicy: IntradayBenchmarkEvidencePolicy.OptionalSpyBars,
    benchmarkSymbols: ['SPY'],
  }
  const spyQuotes = new Map(fixture.cut.projection.quoteHistory)
  spyQuotes.delete('SPY')
  const spyTrades = new Map(fixture.cut.projection.tradeHistory)
  spyTrades.delete('SPY')
  const spyProjection = incorporateMarketRecord(
    { ...fixture.cut.projection, quoteHistory: spyQuotes, tradeHistory: spyTrades },
    makeRecord('0', { symbol: 'AAPL', size: 'PT1S', windowEndMs: observedAtMs - 1_000 }),
    universe,
    observedAtMs - 500,
  )
  const spySnapshot = Result.getOrThrow(constructStreamingSnapshot(makeCut(fixture.cut, spyProjection), spyQuery))
  expect(spySnapshot.manifest.streaming.taSignals?.records.map((r) => r.symbol)).toEqual(['AAPL'])
  expect(
    Result.getOrThrow(
      reproduceStreamingSnapshot(spySnapshot.manifest, Result.getOrThrow(persistIntradayRecordRows(spySnapshot))),
    ).manifest,
  ).toEqual(spySnapshot.manifest)

  // Non-entry purposes emit empty TA signal records even when fresh signals exist.
  for (const purpose of [
    IntradaySnapshotPurpose.EntryPricing,
    IntradaySnapshotPurpose.Liquidation,
    IntradaySnapshotPurpose.PositionCheckpoint,
    IntradaySnapshotPurpose.ProtectionExcursion,
    IntradaySnapshotPurpose.BreadthRegime,
  ]) {
    expect(
      taSignalsSnapshotEvidence(spyProjection.taSignals, { ...fixture.query, purpose }, ['AAPL'])?.records,
    ).toEqual([])
  }

  // Crypto universe is rejected by incorporateTaSignalRecord and produces no taSignals evidence.
  const crypto = cryptoMarketFixture()
  expect(crypto.snapshot.manifest.streaming.taSignals).toBeUndefined()
  const cryptoSource = crypto.cut.projection.sources.get(crypto.query.universeId)!
  const cryptoRejected = incorporateMarketRecord(
    crypto.cut.projection,
    makeRecord('0', { symbol: 'AAPL', size: 'PT1S', windowEndMs: observedAtMs - 1_000 }),
    { ...cryptoSource, topics: { ...cryptoSource.topics, taSignals: taSignalsTopic } },
    observedAtMs,
  )
  expect(cryptoRejected.taSignals.symbols.size).toBe(0)
  expect(cryptoRejected.taSignals.rejections.at(-1)?.reason).toBe('ta-signal-equity-only')

  // Compaction keeps only selected TA records and preserves exact snapshot hashes.
  let richProjection = incorporateMarketRecord(
    { ...fixture.cut.projection, webull: emptyWebullProjection('dorvud.webull.raw.v1') },
    makeRecord('0', { symbol: 'AAPL', size: 'PT1S', windowEndMs: observedAtMs - 5_000 }),
    universe,
    observedAtMs - 4_000,
  )
  richProjection = incorporateMarketRecord(
    richProjection,
    makeRecord('1', { symbol: 'AAPL', size: 'PT1S', windowEndMs: observedAtMs - 1_000 }),
    universe,
    observedAtMs - 500,
  )
  const richCut = makeCut(fixture.cut, richProjection, [
    { topic: 'dorvud.webull.raw.v1', partition: 0, endOffset: '0' },
  ])
  const fullSnapshot = Result.getOrThrow(constructStreamingSnapshot(richCut, fixture.query))
  const compacted = Result.getOrThrow(compactStreamingProjection(richCut, fixture.query))
  expect(compacted.taSignals.symbols.get('AAPL')?.pt1s).toHaveLength(1)
  expect(compacted.taSignals.symbols.get('AAPL')?.pt1s[0]?.offset).toBe('1')
  const compactedSnapshot = Result.getOrThrow(
    constructStreamingSnapshot({ ...richCut, projection: compacted }, fixture.query),
  )
  expect(compactedSnapshot.manifest).toEqual(fullSnapshot.manifest)
})

test('rejects future transport timestampMs and double-skew windowEnd beyond availableAtMs', () => {
  const futureTimestamp = makeRecord(
    '0',
    { symbol: 'AAPL', size: 'PT1M', windowEndMs: rangeEndMs },
    { timestampMs: observedAtMs + 5_001 },
  )
  const rejectedFutureTs = incorporateMarketRecord(initial(), futureTimestamp, universe, observedAtMs)
  expect(rejectedFutureTs.offsets.size).toBe(0)
  expect(rejectedFutureTs.taSignals.symbols.size).toBe(0)
  expect(rejectedFutureTs.taSignals.rejections.at(-1)?.reason).toBe('invalid-ta-signal-transport')

  const overflowTimestamp = makeRecord(
    '0',
    { symbol: 'AAPL', size: 'PT1M', windowEndMs: rangeEndMs },
    { timestampMs: 253402300800000 },
  )
  const rejectedOverflowTs = incorporateMarketRecord(initial(), overflowTimestamp, universe, observedAtMs)
  expect(rejectedOverflowTs.offsets.size).toBe(0)
  expect(rejectedOverflowTs.taSignals.rejections.at(-1)?.reason).toBe('invalid-ta-signal-transport')

  // Double-skew: ingestTs is within +5s of availableAtMs and within 5s before windowEndMs,
  // yet windowEndMs itself is +6s in the future relative to availableAtMs.
  const doubleSkew = makeRecord('0', {
    symbol: 'AAPL',
    size: 'PT1M',
    windowEndMs: rangeEndMs,
    ingestTs: new Date(rangeEndMs - 2_000).toISOString(),
  })
  const rejectedDoubleSkew = incorporateMarketRecord(initial(), doubleSkew, universe, rangeEndMs - 6_000)
  expect(rejectedDoubleSkew.taSignals.symbols.size).toBe(0)
  expect(rejectedDoubleSkew.taSignals.rejections.at(-1)?.reason).toBe('window')

  // Legitimate event-time PT1M timestampMs (60s earlier) and within-skew ingestTs (+200ms) remain accepted.
  let clean = incorporateMarketRecord(
    initial(),
    makeRecord('0', {
      symbol: 'AAPL',
      size: 'PT1M',
      windowEndMs: rangeEndMs,
      ingestTs: new Date(rangeEndMs + 200).toISOString(),
    }),
    universe,
    rangeEndMs,
  )
  expect(clean.taSignals.rejections).toHaveLength(0)
  expect(
    selectTaSignals(clean.taSignals, { ...fixture.query, observedAt: new Date(rangeEndMs).toISOString() }, ['AAPL']),
  ).toHaveLength(0)
  expect(
    selectTaSignals(clean.taSignals, { ...fixture.query, observedAt: new Date(rangeEndMs + 200).toISOString() }, [
      'AAPL',
    ]).map((entry) => entry.offset),
  ).toEqual(['0'])
})

test('detects immutable conflicts across duplicate-byte, evicted, rejected, and unseen out-of-order offsets', () => {
  // Duplicate-byte offset ('2' matches '0') later redelivered at '2' with conflicting bytes.
  const orig = makeRecord('0', { symbol: 'AAPL', size: 'PT1M', windowEndMs: rangeEndMs, ema12: 101 })
  let dupState = incorporateMarketRecord(initial(), orig, universe, rangeEndMs + 300)
  dupState = incorporateMarketRecord(dupState, { ...orig, offset: '2' }, universe, rangeEndMs + 400)
  const dupConflict = incorporateMarketRecord(
    dupState,
    makeRecord('2', { symbol: 'AAPL', size: 'PT1M', windowEndMs: rangeEndMs, ema12: 199 }),
    universe,
    rangeEndMs + 500,
  )
  expect(dupConflict.taSignals.rejections.at(-1)?.conflict).toBe(true)

  // Offset '0' evicted after >4 PT1M windows ('0'..'4') later redelivered with conflicting bytes.
  let evictedState = initial()
  for (let i = 0; i <= taSignalMaximumRetainedPt1mWindows; i++) {
    const windowEndMs = rangeEndMs - (taSignalMaximumRetainedPt1mWindows - i) * 60_000
    evictedState = incorporateMarketRecord(
      evictedState,
      makeRecord(String(i), { symbol: 'AAPL', size: 'PT1M', windowEndMs, seq: BigInt(i + 1) }),
      universe,
      windowEndMs + 500,
    )
  }
  const evictedConflict = incorporateMarketRecord(
    evictedState,
    makeRecord('0', {
      symbol: 'AAPL',
      size: 'PT1M',
      windowEndMs: rangeEndMs - taSignalMaximumRetainedPt1mWindows * 60_000,
      ema12: 299,
    }),
    universe,
    rangeEndMs + 1_000,
  )
  expect(evictedConflict.taSignals.rejections.at(-1)?.conflict).toBe(true)

  // Rejected source='rest' offset '0' followed by valid offset '1', then conflicting redelivery at '0'.
  let rejectedState = incorporateMarketRecord(
    initial(),
    makeRecord('0', { symbol: 'AAPL', size: 'PT1S', windowEndMs: observedAtMs - 1_000, source: 'rest' }),
    universe,
    observedAtMs - 500,
  )
  rejectedState = incorporateMarketRecord(
    rejectedState,
    makeRecord('1', { symbol: 'AAPL', size: 'PT1S', windowEndMs: observedAtMs - 1_000 }),
    universe,
    observedAtMs - 400,
  )
  const rejectedConflict = incorporateMarketRecord(
    rejectedState,
    makeRecord('0', { symbol: 'AAPL', size: 'PT1S', windowEndMs: observedAtMs - 1_000, ema12: 188 }),
    universe,
    observedAtMs - 300,
  )
  expect(rejectedConflict.taSignals.rejections.at(-1)?.conflict).toBe(true)

  // Unseen out-of-order offset '1' injected between tracked offsets '0' and '2'.
  let gapState = incorporateMarketRecord(
    initial(),
    makeRecord('0', { symbol: 'AAPL', size: 'PT1M', windowEndMs: rangeEndMs, ema12: 101 }),
    universe,
    rangeEndMs + 300,
  )
  gapState = incorporateMarketRecord(
    gapState,
    makeRecord('2', { symbol: 'AAPL', size: 'PT1M', windowEndMs: rangeEndMs, ema12: 102 }),
    universe,
    rangeEndMs + 400,
  )
  const gapConflict = incorporateMarketRecord(
    gapState,
    makeRecord('1', { symbol: 'AAPL', size: 'PT1M', windowEndMs: rangeEndMs, ema12: 103 }),
    universe,
    rangeEndMs + 500,
  )
  expect(gapConflict.taSignals.rejections.at(-1)?.conflict).toBe(true)
})

test('prevents retroactive conflict leakage and cross-partition opportunity loss under rejection churn', () => {
  const baseAapl = makeRecord(
    '0',
    { symbol: 'AAPL', size: 'PT1M', windowEndMs: rangeEndMs, ema12: 101 },
    { partition: 0 },
  )
  const baseAmzn = makeRecord(
    '0',
    { symbol: 'AMZN', size: 'PT1M', windowEndMs: rangeEndMs, ema12: 201 },
    { partition: 1 },
  )
  let state = incorporateMarketRecord(initial(), baseAapl, universe, rangeEndMs + 500)
  state = incorporateMarketRecord(state, baseAmzn, universe, rangeEndMs + 600)
  state = incorporateMarketRecord(
    state,
    makeRecord('0', { symbol: 'AAPL', size: 'PT1M', windowEndMs: rangeEndMs, ema12: 199 }, { partition: 0 }),
    universe,
    rangeEndMs + 1_500,
  )

  // Churn 300 unrelated source=rest and ingest-skew rejections on partition 0.
  for (let i = 1; i <= 300; i++) {
    const rec =
      i % 2 === 0
        ? makeRecord(
            String(i),
            { symbol: 'AAPL', size: 'PT1S', windowEndMs: observedAtMs - 1_000, source: 'rest' },
            { partition: 0 },
          )
        : makeRecord(
            String(i),
            {
              symbol: 'AAPL',
              size: 'PT1S',
              windowEndMs: observedAtMs - 1_000,
              ingestTs: new Date(rangeEndMs + 20_000 + i).toISOString(),
            },
            { partition: 0 },
          )
    state = incorporateMarketRecord(state, rec, universe, rangeEndMs + 2_000 + i)
  }

  // Before conflict arrival: both AAPL and AMZN remain selected (zero backward leakage).
  expect(
    selectTaSignals(state.taSignals, { ...fixture.query, observedAt: new Date(rangeEndMs + 1_499).toISOString() }, [
      'AAPL',
      'AMZN',
    ]).map((entry) => entry.value.symbol),
  ).toEqual(['AAPL', 'AMZN'])

  // After conflict arrival: AAPL (partition 0) withheld, AMZN (partition 1) still selected.
  expect(
    selectTaSignals(state.taSignals, { ...fixture.query, observedAt: new Date(rangeEndMs + 2_500).toISOString() }, [
      'AAPL',
      'AMZN',
    ]).map((entry) => entry.value.symbol),
  ).toEqual(['AMZN'])

  // Even 270 conflicts (>256) on partition 0 must not retroactively leak into cuts before the earliest conflict.
  let overflowState = incorporateMarketRecord(initial(), baseAapl, universe, rangeEndMs + 500)
  for (let i = 0; i < 270; i++) {
    overflowState = incorporateMarketRecord(
      overflowState,
      makeRecord('0', { symbol: 'AAPL', size: 'PT1M', windowEndMs: rangeEndMs, ema12: 200 + i }, { partition: 0 }),
      universe,
      rangeEndMs + 1_500 + i,
    )
  }
  expect(
    selectTaSignals(
      overflowState.taSignals,
      { ...fixture.query, observedAt: new Date(rangeEndMs + 1_499).toISOString() },
      ['AAPL'],
    ).map((entry) => entry.value.symbol),
  ).toEqual(['AAPL'])
  expect(
    selectTaSignals(
      overflowState.taSignals,
      { ...fixture.query, observedAt: new Date(rangeEndMs + 1_500).toISOString() },
      ['AAPL'],
    ),
  ).toHaveLength(0)
})

test('withholds future corrected offsets and falls back to clean PT1S when newer window has skewed ingest', () => {
  let corrected = incorporateMarketRecord(
    initial(),
    makeRecord('0', {
      symbol: 'AAPL',
      size: 'PT1M',
      windowEndMs: rangeEndMs,
      ingestTs: new Date(rangeEndMs + 200).toISOString(),
      ema12: 101,
    }),
    universe,
    rangeEndMs + 300,
  )
  corrected = incorporateMarketRecord(
    corrected,
    makeRecord('1', {
      symbol: 'AAPL',
      size: 'PT1M',
      windowEndMs: rangeEndMs,
      ingestTs: new Date(rangeEndMs + 250).toISOString(),
      ema12: 109,
    }),
    universe,
    rangeEndMs + 900,
  )
  expect(
    selectTaSignals(corrected.taSignals, { ...fixture.query, observedAt: new Date(rangeEndMs + 500).toISOString() }, [
      'AAPL',
    ])[0]?.value.ema?.ema12,
  ).toBe(101)
  expect(
    selectTaSignals(corrected.taSignals, { ...fixture.query, observedAt: new Date(rangeEndMs + 900).toISOString() }, [
      'AAPL',
    ])[0]?.value.ema?.ema12,
  ).toBe(109)

  // Clean -3s window followed by newer -1s window whose ingestTs is +500ms past observedAt.
  let skewed = incorporateMarketRecord(
    initial(),
    makeRecord('0', {
      symbol: 'AAPL',
      size: 'PT1S',
      windowEndMs: observedAtMs - 3_000,
      ingestTs: new Date(observedAtMs - 2_800).toISOString(),
    }),
    universe,
    observedAtMs - 2_500,
  )
  skewed = incorporateMarketRecord(
    skewed,
    makeRecord('1', {
      symbol: 'AAPL',
      size: 'PT1S',
      windowEndMs: observedAtMs - 1_000,
      ingestTs: new Date(observedAtMs + 500).toISOString(),
    }),
    universe,
    observedAtMs,
  )
  expect(selectTaSignals(skewed.taSignals, fixture.query, ['AAPL']).map((entry) => entry.offset)).toEqual(['0'])
  expect(
    selectTaSignals(skewed.taSignals, { ...fixture.query, observedAt: new Date(observedAtMs + 500).toISOString() }, [
      'AAPL',
    ]).map((entry) => entry.offset),
  ).toEqual(['1'])
})

test('does not substitute stale or previous-session data and keeps retained sparse offset protected', () => {
  let sparse = incorporateMarketRecord(
    initial(),
    makeRecord('0', {
      symbol: 'AMZN',
      size: 'PT1M',
      windowEndMs: Date.parse('2026-09-04T13:31:00.000Z'),
    }),
    universe,
    Date.parse('2026-09-04T13:31:00.500Z'),
  )
  sparse = incorporateMarketRecord(
    sparse,
    makeRecord('1', {
      symbol: 'AMZN',
      size: 'PT1S',
      windowEndMs: Date.parse('2026-09-04T13:31:05.000Z'),
    }),
    universe,
    Date.parse('2026-09-04T13:31:05.500Z'),
  )
  sparse = incorporateMarketRecord(
    sparse,
    makeRecord('2', {
      symbol: 'AMZN',
      size: 'PT1M',
      windowEndMs: Date.parse('2026-09-03T18:30:00.000Z'),
    }),
    universe,
    Date.parse('2026-09-03T18:30:00.500Z'),
  )
  expect(selectTaSignals(sparse.taSignals, fixture.query, ['AMZN'])).toHaveLength(0)

  // Dense AAPL churn of 300 offsets must not lose conflict protection on AMZN's still-retained offset '0'.
  for (let i = 0; i < 300; i++) {
    const windowEndMs = observedAtMs - (300 - i) * 1_000
    sparse = incorporateMarketRecord(
      sparse,
      makeRecord(String(3 + i), { symbol: 'AAPL', size: 'PT1S', windowEndMs, seq: BigInt(10 + i) }),
      universe,
      windowEndMs + 500,
    )
  }
  const conflictOnSparse = incorporateMarketRecord(
    sparse,
    makeRecord('0', {
      symbol: 'AMZN',
      size: 'PT1M',
      windowEndMs: Date.parse('2026-09-04T13:31:00.000Z'),
      ema12: 777,
    }),
    universe,
    observedAtMs,
  )
  expect(conflictOnSparse.taSignals.rejections.at(-1)?.conflict).toBe(true)
})

test('replay binds restarted bootstrap startOffset, receipt clocks, partial symbols, and empty simulated cuts', () => {
  const makeRestartedCut = (projection: ReturnType<typeof initial>, startOffset: string, endOffset: string) => {
    const cut = makeCut(fixture.cut, projection, [{ topic: taSignalsTopic, partition: 0, endOffset }])
    return {
      ...cut,
      bootstrap: {
        ...cut.bootstrap,
        partitions: cut.bootstrap.partitions.map((partition) =>
          partition.topic === taSignalsTopic && partition.partition === 0
            ? { ...partition, logStartOffset: '0', startOffset, endOffset }
            : partition,
        ),
      },
    }
  }

  let restartedProjection = incorporateMarketRecord(
    fixture.cut.projection,
    makeRecord('502', { symbol: 'AAPL', size: 'PT1M', windowEndMs: rangeEndMs }),
    universe,
    rangeEndMs + 300,
  )
  restartedProjection = incorporateMarketRecord(
    restartedProjection,
    makeRecord('503', { symbol: 'AMZN', size: 'PT1S', windowEndMs: observedAtMs - 1_000 }),
    universe,
    observedAtMs - 500,
  )
  const restartedSnapshot = Result.getOrThrow(
    constructStreamingSnapshot(makeRestartedCut(restartedProjection, '500', '505'), fixture.query),
  )
  const restartedRows = Result.getOrThrow(persistIntradayRecordRows(restartedSnapshot))
  expect(Result.getOrThrow(reproduceStreamingSnapshot(restartedSnapshot.manifest, restartedRows)).manifest).toEqual(
    restartedSnapshot.manifest,
  )
  expect(Result.getOrThrow(reproduceStrategySnapshot(restartedSnapshot.manifest, restartedRows)).manifest).toEqual(
    restartedSnapshot.manifest,
  )

  // At startup Kafka was caught up at 500. The consumer then advanced to 505 before this decision.
  const advancedCut = makeRestartedCut(restartedProjection, '500', '500')
  const advanced = Result.getOrThrow(
    constructStreamingSnapshot(
      { ...advancedCut, positions: restartedSnapshot.manifest.streaming.positions },
      fixture.query,
    ),
  )
  const advancedRows = Result.getOrThrow(persistIntradayRecordRows(advanced))
  expect(advanced.manifest.streaming.taSignals?.records.map((receipt) => receipt.offset)).toEqual(['502', '503'])
  expect(Result.getOrThrow(reproduceStrategySnapshot(advanced.manifest, advancedRows)).manifest).toEqual(
    advanced.manifest,
  )
  const beyondPosition = recomputeHashes({
    ...advanced.manifest,
    streaming: {
      ...advanced.manifest.streaming,
      positions: advanced.manifest.streaming.positions.map((position) =>
        position.topic === taSignalsTopic ? { ...position, offset: '503' } : position,
      ),
    },
  })
  expect(Result.isFailure(reproduceStreamingSnapshot(beyondPosition, advancedRows))).toBe(true)

  // Restarted empty cut round-trips cleanly.
  const emptyRestartedProjection = {
    ...fixture.cut.projection,
    sources: new Map([[universe.universeId, universe]]),
    taSignals: emptyTaSignalsProjection(taSignalsTopic),
  }
  const emptyRestartedSnapshot = Result.getOrThrow(
    constructStreamingSnapshot(makeRestartedCut(emptyRestartedProjection, '500', '500'), fixture.query),
  )
  expect(emptyRestartedSnapshot.manifest.streaming.taSignals).toEqual({ topic: taSignalsTopic, records: [] })
  const emptyRestartedRows = Result.getOrThrow(persistIntradayRecordRows(emptyRestartedSnapshot))
  expect(
    Result.getOrThrow(reproduceStreamingSnapshot(emptyRestartedSnapshot.manifest, emptyRestartedRows)).manifest,
  ).toEqual(emptyRestartedSnapshot.manifest)

  // Tampered pre-restart receipt (offset '499' < startOffset '500') must fail even with valid hashes.
  const baseEvidence = restartedSnapshot.manifest.streaming.taSignals!
  const preRestartTamper = recomputeHashes({
    ...restartedSnapshot.manifest,
    streaming: {
      ...restartedSnapshot.manifest.streaming,
      taSignals: {
        ...baseEvidence,
        records: [{ ...baseEvidence.records[0]!, offset: '499' }, baseEvidence.records[1]!],
      },
    },
  })
  expect(Result.isFailure(reproduceStreamingSnapshot(preRestartTamper, restartedRows))).toBe(true)

  // Tampered receipt whose availableAtMs is >5s before windowEndMs (double-skew) must fail.
  const doubleSkewTamper = recomputeHashes({
    ...restartedSnapshot.manifest,
    streaming: {
      ...restartedSnapshot.manifest.streaming,
      taSignals: {
        ...baseEvidence,
        records: [
          {
            ...baseEvidence.records[0]!,
            availableAtMs: rangeEndMs - 6_000,
            value: encodeTaSignalBase64({
              symbol: 'AAPL',
              size: 'PT1M',
              windowEndMs: rangeEndMs,
              ingestTs: new Date(rangeEndMs - 2_000).toISOString(),
            }),
          },
          baseEvidence.records[1]!,
        ],
      },
    },
  })
  expect(Result.isFailure(reproduceStreamingSnapshot(doubleSkewTamper, restartedRows))).toBe(true)

  // Tampered premarket receipt must fail replay.
  const premarketTamper = recomputeHashes({
    ...restartedSnapshot.manifest,
    streaming: {
      ...restartedSnapshot.manifest.streaming,
      taSignals: {
        ...baseEvidence,
        records: [
          {
            ...baseEvidence.records[0]!,
            value: encodeTaSignalBase64({
              symbol: 'AAPL',
              size: 'PT1M',
              windowEndMs: Date.parse('2026-09-04T13:29:00.000Z'),
            }),
          },
          baseEvidence.records[1]!,
        ],
      },
    },
  })
  expect(Result.isFailure(reproduceStreamingSnapshot(premarketTamper, restartedRows))).toBe(true)

  // Zero-record simulated snapshot with taSignals configured round-trips cleanly.
  const sim = simulationFixture()
  const simUniverse = {
    ...sim.source.marketSources[0]!,
    topics: { ...sim.source.marketSources[0]!.topics, taSignals: taSignalsTopic },
  }
  const simSource = { ...sim.source, marketSources: [simUniverse] as const }
  const simEmptyCursor = {
    ...sim.cursor,
    source: simSource,
    marketSources: [simUniverse] as const,
    projection: {
      ...sim.cursor.projection,
      taSignals: emptyTaSignalsProjection(taSignalsTopic),
      sources: new Map([[simUniverse.universeId, simUniverse]]),
    },
  }
  const simEmptySnapshot = Result.getOrThrow(constructSimulatedSnapshot(simEmptyCursor, simSource, sim.query))
  expect(simEmptySnapshot.manifest.streaming.taSignals).toEqual({ topic: taSignalsTopic, records: [] })
  const simEmptyRows = Result.getOrThrow(persistIntradayRecordRows(simEmptySnapshot))
  expect(Result.getOrThrow(reproduceSimulatedSnapshot(simEmptySnapshot.manifest, simEmptyRows)).manifest).toEqual(
    simEmptySnapshot.manifest,
  )
})

test('preserves symbols map and window array references when incoming packet makes no retained change', () => {
  let state = initial()
  for (let rev = 0; rev < taSignalMaximumRetainedRevisionsPerWindow; rev++) {
    state = incorporateMarketRecord(
      state,
      makeRecord(String(rev), {
        symbol: 'AAPL',
        size: 'PT1M',
        windowEndMs: rangeEndMs,
        seq: BigInt(rev + 1),
        ingestTs: new Date(rangeEndMs + 200 + rev).toISOString(),
        ema12: 100 + rev,
      }),
      universe,
      rangeEndMs + 300 + rev,
    )
  }
  const beforeOldRev = state
  const oldRev = incorporateMarketRecord(
    beforeOldRev,
    makeRecord('10', {
      symbol: 'AAPL',
      size: 'PT1M',
      windowEndMs: rangeEndMs,
      seq: 10n,
      ingestTs: new Date(rangeEndMs + 100).toISOString(),
      ema12: 99,
    }),
    universe,
    rangeEndMs + 500,
  )
  expect(oldRev.sequence).toBe(beforeOldRev.sequence + 1)
  expect(oldRev.offsets.get(`${taSignalsTopic}:0`)).toBe('10')
  expect(oldRev.taSignals.symbols).toBe(beforeOldRev.taSignals.symbols)
  expect(oldRev.taSignals.symbols.get('AAPL')?.pt1m).toBe(beforeOldRev.taSignals.symbols.get('AAPL')?.pt1m)
  expect(selectTaSignals(oldRev.taSignals, fixture.query, ['AAPL'])[0]?.value.ema?.ema12).toBe(103)

  // Fill PT1S to window cap and verify an older-than-cap PT1S window preserves references.
  for (let i = 0; i < taSignalMaximumRetainedPt1sWindows; i++) {
    const windowEndMs = observedAtMs - (taSignalMaximumRetainedPt1sWindows - i) * 1_000
    state = incorporateMarketRecord(
      state,
      makeRecord(String(20 + i), {
        symbol: 'AAPL',
        size: 'PT1S',
        windowEndMs,
        seq: BigInt(20 + i),
      }),
      universe,
      windowEndMs + 500,
    )
  }
  const beforeOldWindow = state
  const oldWindow = incorporateMarketRecord(
    beforeOldWindow,
    makeRecord('200', {
      symbol: 'AAPL',
      size: 'PT1S',
      windowEndMs: observedAtMs - (taSignalMaximumRetainedPt1sWindows + 5) * 1_000,
      seq: 200n,
    }),
    universe,
    observedAtMs,
  )
  expect(oldWindow.sequence).toBe(beforeOldWindow.sequence + 1)
  expect(oldWindow.offsets.get(`${taSignalsTopic}:0`)).toBe('200')
  expect(oldWindow.taSignals.symbols).toBe(beforeOldWindow.taSignals.symbols)
  expect(oldWindow.taSignals.symbols.get('AAPL')?.pt1s).toHaveLength(taSignalMaximumRetainedPt1sWindows)

  // Exact byte duplicate on a new offset preserves symbols map and window array references.
  const duplicateInput: TaSignalInput = {
    symbol: 'AAPL',
    size: 'PT1S',
    windowEndMs: observedAtMs - 1_000,
    seq: 999n,
    ingestTs: new Date(observedAtMs - 800).toISOString(),
  }
  const withDupSeed = incorporateMarketRecord(
    oldWindow,
    makeRecord('201', duplicateInput),
    universe,
    observedAtMs - 500,
  )
  const withDup = incorporateMarketRecord(withDupSeed, makeRecord('202', duplicateInput), universe, observedAtMs - 400)
  expect(withDup.sequence).toBe(withDupSeed.sequence + 1)
  expect(withDup.taSignals.symbols).toBe(withDupSeed.taSignals.symbols)
  expect(withDup.taSignals.symbols.get('AAPL')?.pt1s).toBe(withDupSeed.taSignals.symbols.get('AAPL')?.pt1s)
})

test('uses a single partition-aware conflict model without vestigial conflictThroughSequence or cross-partition overflow leakage', () => {
  const empty = emptyTaSignalsProjection(taSignalsTopic)
  expect(empty.conflictsByPartition).toBeInstanceOf(Map)
  expect(empty.recentRecordHashes).toBeInstanceOf(Map)
  expect('conflictThroughSequence' in empty).toBe(false)
  expect('discardedConflictsByPartition' in empty).toBe(false)

  let state = incorporateMarketRecord(
    initial(),
    makeRecord('0', { symbol: 'AAPL', size: 'PT1M', windowEndMs: rangeEndMs, ema12: 101 }, { partition: 0 }),
    universe,
    rangeEndMs + 500,
  )
  // Clean record on partition 1 whose sequence is LOWER than partition 0's discarded conflict sequence.
  state = incorporateMarketRecord(
    state,
    makeRecord('0', { symbol: 'AMZN', size: 'PT1M', windowEndMs: rangeEndMs, ema12: 205 }, { partition: 1 }),
    universe,
    rangeEndMs + 600,
  )
  // Overflow >256 conflicts on partition 0.
  for (let i = 0; i < 270; i++) {
    state = incorporateMarketRecord(
      state,
      makeRecord('0', { symbol: 'AAPL', size: 'PT1M', windowEndMs: rangeEndMs, ema12: 200 + i }, { partition: 0 }),
      universe,
      rangeEndMs + 1_500 + i,
    )
  }

  expect(
    selectTaSignals(state.taSignals, { ...fixture.query, observedAt: new Date(rangeEndMs + 1_499).toISOString() }, [
      'AAPL',
      'AMZN',
    ]).map((entry) => entry.value.symbol),
  ).toEqual(['AAPL', 'AMZN'])
  expect(
    selectTaSignals(state.taSignals, { ...fixture.query, observedAt: new Date(rangeEndMs + 2_000).toISOString() }, [
      'AAPL',
      'AMZN',
    ]).map((entry) => entry.value.symbol),
  ).toEqual(['AMZN'])
})

test('maintains descending window and revision order across out-of-order inserts, evictions, and replay cuts', () => {
  const m = (minutesAgo: number) => rangeEndMs - minutesAgo * 60_000
  const assertOrdered = (entries: readonly ObservedTaSignal[]) => {
    for (let i = 1; i < entries.length; i++) {
      const prev = entries[i - 1]!
      const curr = entries[i]!
      expect(prev.windowEndNanos >= curr.windowEndNanos).toBe(true)
      if (prev.windowEndNanos === curr.windowEndNanos) {
        expect(compareTaSignalRevisions(prev, curr)).toBeGreaterThan(0)
      }
    }
  }

  let state = fixture.cut.projection
  const steps: readonly { offset: string; windowEndMs: number; ingestDelta: number; ema12: number; avail: number }[] = [
    // Multiple revisions on oldest window (m(4)).
    { offset: '0', windowEndMs: m(4), ingestDelta: 200, ema12: 100, avail: m(4) + 300 },
    { offset: '1', windowEndMs: m(4), ingestDelta: 201, ema12: 101, avail: m(4) + 301 },
    // Insert newer windows out of order: m(0), m(2), m(3) -> 4 distinct windows [m(0), m(2), m(3), m(4)].
    { offset: '2', windowEndMs: m(0), ingestDelta: 200, ema12: 110, avail: m(0) + 300 },
    { offset: '3', windowEndMs: m(2), ingestDelta: 200, ema12: 120, avail: m(2) + 300 },
    { offset: '4', windowEndMs: m(3), ingestDelta: 200, ema12: 130, avail: m(3) + 300 },
    // Insert m(1) between m(0) and m(2) -> evicts ALL revisions of m(4).
    { offset: '5', windowEndMs: m(1), ingestDelta: 200, ema12: 140, avail: m(1) + 300 },
    // Older-than-cap m(5) is dropped.
    { offset: '6', windowEndMs: m(5), ingestDelta: 200, ema12: 150, avail: m(0) + 400 },
    // Fill middle window m(2) to 4 revisions then push a 5th newer revision that replaces the oldest of m(2).
    { offset: '7', windowEndMs: m(2), ingestDelta: 201, ema12: 121, avail: m(2) + 301 },
    { offset: '8', windowEndMs: m(2), ingestDelta: 202, ema12: 122, avail: m(2) + 302 },
    { offset: '9', windowEndMs: m(2), ingestDelta: 203, ema12: 123, avail: m(2) + 303 },
    { offset: '10', windowEndMs: m(2), ingestDelta: 204, ema12: 124, avail: m(2) + 304 },
    // Late correction on m(0) with later ingestTs.
    { offset: '11', windowEndMs: m(0), ingestDelta: 500, ema12: 119, avail: m(0) + 800 },
  ]
  for (const step of steps) {
    state = incorporateMarketRecord(
      state,
      makeRecord(step.offset, {
        symbol: 'AAPL',
        size: 'PT1M',
        windowEndMs: step.windowEndMs,
        seq: BigInt(Number(step.offset) + 1),
        ingestTs: new Date(step.windowEndMs + step.ingestDelta).toISOString(),
        ema12: step.ema12,
      }),
      universe,
      step.avail,
    )
    const pt1m = state.taSignals.symbols.get('AAPL')?.pt1m ?? []
    assertOrdered(pt1m)
  }

  const pt1m = state.taSignals.symbols.get('AAPL')?.pt1m ?? []
  const distinctWindows = [...new Set(pt1m.map((entry) => entry.windowEndMs))]
  expect(distinctWindows).toEqual([m(0), m(1), m(2), m(3)])
  expect(pt1m.filter((entry) => entry.windowEndMs === m(4))).toHaveLength(0)
  expect(pt1m.filter((entry) => entry.windowEndMs === m(5))).toHaveLength(0)
  const m2Revs = pt1m.filter((entry) => entry.windowEndMs === m(2))
  expect(m2Revs).toHaveLength(taSignalMaximumRetainedRevisionsPerWindow)
  expect(m2Revs.map((entry) => entry.value.ema?.ema12)).toEqual([124, 123, 122, 121])

  // Earlier observedAt cut selects original m(0) revision; later cut selects late correction.
  expect(
    selectTaSignals(state.taSignals, { ...fixture.query, observedAt: new Date(m(0) + 500).toISOString() }, ['AAPL'])[0]
      ?.value.ema?.ema12,
  ).toBe(110)
  expect(selectTaSignals(state.taSignals, fixture.query, ['AAPL'])[0]?.value.ema?.ema12).toBe(119)

  // Replay round-trip on normal cut and post-startup restarted cut (positions > bootstrap.endOffset).
  const normalSnapshot = Result.getOrThrow(constructStreamingSnapshot(makeCut(fixture.cut, state), fixture.query))
  const normalRows = Result.getOrThrow(persistIntradayRecordRows(normalSnapshot))
  expect(Result.getOrThrow(reproduceStreamingSnapshot(normalSnapshot.manifest, normalRows)).manifest).toEqual(
    normalSnapshot.manifest,
  )
  expect(Result.getOrThrow(reproduceStrategySnapshot(normalSnapshot.manifest, normalRows)).manifest).toEqual(
    normalSnapshot.manifest,
  )

  const restartedCut = makeCut(fixture.cut, state, [{ topic: taSignalsTopic, partition: 0, endOffset: '0' }])
  const restartedSnapshot = Result.getOrThrow(
    constructStreamingSnapshot(
      {
        ...restartedCut,
        positions: normalSnapshot.manifest.streaming.positions,
        bootstrap: {
          ...restartedCut.bootstrap,
          partitions: restartedCut.bootstrap.partitions.map((partition) =>
            partition.topic === taSignalsTopic && partition.partition === 0
              ? { ...partition, logStartOffset: '0', startOffset: '0', endOffset: '0' }
              : partition,
          ),
        },
      },
      fixture.query,
    ),
  )
  const restartedRows = Result.getOrThrow(persistIntradayRecordRows(restartedSnapshot))
  expect(Result.getOrThrow(reproduceStreamingSnapshot(restartedSnapshot.manifest, restartedRows)).manifest).toEqual(
    restartedSnapshot.manifest,
  )
})

test('matches an unbounded reference oracle across multi-symbol mixed-revision replay cuts', () => {
  const symbols = ['AAPL', 'AMZN', 'MSFT'] as const
  let state = initial()
  const allAccepted: ObservedTaSignal[] = []
  let offset = 0
  const seenBytes = new Set<string>()
  const baseMs = observedAtMs - 90_000

  for (let sec = 0; sec < 110; sec++) {
    for (let sIdx = 0; sIdx < symbols.length; sIdx++) {
      const symbol = symbols[sIdx]!
      const partition = sIdx % 2
      const windowEndMs = baseMs + sec * 1_000
      const avail = windowEndMs + 250
      const payload = encodeTaSignalBase64({
        symbol,
        size: 'PT1S',
        windowEndMs,
        seq: BigInt(sec + 1),
        ingestTs: new Date(windowEndMs + 150).toISOString(),
        ema12: 100 + sec + sIdx * 0.1,
      })
      const rec = makeRecord(String(offset++), {}, { partition, timestampMs: windowEndMs, value: payload })
      const prevSeq = state.sequence
      state = incorporateMarketRecord(state, rec, universe, avail)
      if (!seenBytes.has(payload)) {
        seenBytes.add(payload)
        const inserted = state.taSignals.symbols.get(symbol)?.pt1s.find((e) => e.sequence === prevSeq + 1)
        if (inserted !== undefined) allAccepted.push(inserted)
      }
      // Inject occasional late revisions and older-window repeats.
      if (sec >= 5 && sec % 7 === 0) {
        const revEndMs = windowEndMs - (sec % 2 === 0 ? 1_000 : 3_000)
        const revPayload = encodeTaSignalBase64({
          symbol,
          size: 'PT1S',
          windowEndMs: revEndMs,
          seq: BigInt(1 + (sec % 3)),
          ingestTs: new Date(revEndMs + 200 + (sec % 5) * 10).toISOString(),
          ema12: 200 + sec + sIdx * 0.2,
        })
        const revRec = makeRecord(String(offset++), {}, { partition, timestampMs: revEndMs, value: revPayload })
        const revPrevSeq = state.sequence
        state = incorporateMarketRecord(state, revRec, universe, avail + 50)
        if (!seenBytes.has(revPayload)) {
          seenBytes.add(revPayload)
          const inserted = state.taSignals.symbols.get(symbol)?.pt1s.find((e) => e.sequence === revPrevSeq + 1)
          if (inserted !== undefined) allAccepted.push(inserted)
        }
      }
    }
  }

  // Exact byte duplicate and out-of-universe symbol should not diverge from oracle.
  const latestPayload = allAccepted.at(-1)!.rawValue
  state = incorporateMarketRecord(
    state,
    makeRecord(String(offset++), {}, { partition: 0, value: latestPayload }),
    universe,
    observedAtMs,
  )
  state = incorporateMarketRecord(
    state,
    makeRecord(String(offset++), { symbol: 'ZZZZ', size: 'PT1S', windowEndMs: observedAtMs - 1_000 }),
    universe,
    observedAtMs,
  )

  // Compare selectTaSignals against independent brute-force scan over allAccepted at multiple cuts.
  const oracleSelect = (cutObservedAtMs: number): string[] => {
    const picked: ObservedTaSignal[] = []
    for (const symbol of symbols) {
      let best: ObservedTaSignal | undefined
      for (const entry of allAccepted) {
        if (entry.value.symbol !== symbol || entry.windowSize !== 'PT1S') continue
        if (entry.availableAtMs > cutObservedAtMs) continue
        if (entry.ingestNanos > BigInt(cutObservedAtMs) * 1_000_000n) continue
        if (entry.windowEndMs > cutObservedAtMs || cutObservedAtMs - entry.windowEndMs > 30_000) continue
        if (
          best === undefined ||
          entry.windowEndNanos > best.windowEndNanos ||
          (entry.windowEndNanos === best.windowEndNanos && compareTaSignalRevisions(entry, best) > 0)
        ) {
          best = entry
        }
      }
      if (best !== undefined) picked.push(best)
    }
    return picked.toSorted((a, b) => a.sequence - b.sequence).map((e) => `${e.value.symbol}:${e.partition}:${e.offset}`)
  }

  for (const cutDeltaMs of [0, -10_000, -25_000]) {
    const cutMs = observedAtMs + cutDeltaMs
    const actual = selectTaSignals(
      state.taSignals,
      { ...fixture.query, observedAt: new Date(cutMs).toISOString() },
      symbols,
    ).map((e) => `${e.value.symbol}:${e.partition}:${e.offset}`)
    expect(actual).toEqual(oracleSelect(cutMs))
  }
})

test('replay and Kafka ingestion enforce identical partition and offset domains', () => {
  const record = makeRecord('9223372036854775807', { symbol: 'AAPL', size: 'PT1M', windowEndMs: rangeEndMs })
  const receipt = {
    partition: 2_147_483_647,
    offset: record.offset,
    symbol: 'AAPL',
    value: record.value,
    sequence: 1,
    availableAtMs: observedAtMs,
  }
  const valid = Schema.is(TaSignalReceiptSchema)
  expect(valid(receipt)).toBe(true)
  for (const invalid of [
    { partition: receipt.partition + 1 },
    { offset: '9223372036854775808' },
    { offset: '007' },
    { offset: '9'.repeat(100) },
  ]) {
    expect(valid({ ...receipt, ...invalid })).toBe(false)
    const state = incorporateMarketRecord(initial(), { ...record, ...invalid }, universe, observedAtMs)
    expect(state.taSignals.symbols.size).toBe(0)
    expect(state.offsets.size).toBe(0)
  }
})

test('the decision worker keeps the selected TA windows and conflicts without copying ingestion history', () => {
  const record = makeRecord('9', { symbol: 'AAPL' })
  const other = makeRecord('4', { symbol: 'AMZN' }, { partition: 1 })
  let projection = incorporateMarketRecord(fixture.cut.projection, record, universe, observedAtMs - 300)
  projection = incorporateMarketRecord(projection, other, universe, observedAtMs - 250)
  projection = incorporateMarketRecord(projection, { ...other, value: record.value }, universe, observedAtMs - 100)
  projection = incorporateMarketRecord(projection, { ...record, value: other.value }, universe, observedAtMs + 100)
  const cut = makeCut(fixture.cut, projection)
  expect(projection.taSignals.recentRecordHashes.size).toBe(2)
  expect(projection.taSignals.conflictsByPartition.size).toBe(2)
  const compact = structuredClone(Result.getOrThrow(compactStreamingProjection(cut, fixture.query)))
  expect([...compact.taSignals.symbols.keys()]).toEqual(['AAPL'])
  expect(compact.taSignals.recentRecordHashes.size).toBe(0)
  expect(compact.taSignals.rejections).toHaveLength(0)
  expect([...compact.taSignals.conflictsByPartition.keys()]).toEqual([`${taSignalsTopic}:0`])
  const full = Result.getOrThrow(constructStreamingSnapshot(cut, fixture.query))
  const fromWorker = Result.getOrThrow(constructStreamingSnapshot({ ...cut, projection: compact }, fixture.query))
  expect(fromWorker.manifest).toEqual(full.manifest)
  const future = { ...fixture.query, observedAt: new Date(observedAtMs + 100).toISOString() }
  expect(selectTaSignals(compact.taSignals, future, ['AAPL', 'AMZN'])).toEqual([])
  expect(projection.taSignals.recentRecordHashes.size).toBe(2)
})

test('accepts REST-recovered PT1M TA signals end-to-end and ignores non-Bayn symbols without recording rejections', () => {
  const restPt1m = makeRecord('0', { symbol: 'AAPL', size: 'PT1M', windowEndMs: rangeEndMs, source: 'rest' })
  const foreignCrypto = makeRecord('1', { symbol: 'BTC/USD', size: 'PT1S', windowEndMs: observedAtMs - 1_000 })
  const foreignBadRestPt1s = makeRecord('2', {
    symbol: 'TSLA',
    size: 'PT1S',
    windowEndMs: observedAtMs - 1_000,
    source: 'rest',
    isFinal: false,
  })
  const foreignDotted = makeRecord('3', {
    symbol: 'BRK.B',
    size: 'PT1M',
    windowEndMs: rangeEndMs,
    source: 'ws',
  })

  let pure = fixture.cut.projection
  const live = createLiveStreamingProjection('ta-test', undefined, undefined, taSignalsTopic)
  let pureFromEmpty = initial()
  for (const record of [restPt1m, foreignCrypto, foreignBadRestPt1s, foreignDotted]) {
    pure = incorporateMarketRecord(pure, record, universe, observedAtMs)
    pureFromEmpty = incorporateMarketRecord(pureFromEmpty, record, universe, observedAtMs)
    const result = live.incorporate(record, universe, observedAtMs)
    expect(result.taSignalRejected).toBe(false)
  }

  expect(pure.taSignals.rejections).toHaveLength(0)
  expect(pureFromEmpty.taSignals.rejections).toHaveLength(0)
  expect(live.lastTaSignalRejection()).toBeUndefined()
  expect(live.snapshot()).toEqual(pureFromEmpty)

  const selected = selectTaSignals(pure.taSignals, fixture.query, ['AAPL'])
  expect(selected).toHaveLength(1)
  expect(selected[0]?.value.source).toBe('rest')
  expect(selected[0]?.windowSize).toBe('PT1M')

  const snapshot = Result.getOrThrow(constructStreamingSnapshot(makeCut(fixture.cut, pure), fixture.query))
  expect(snapshot.manifest.streaming.taSignals?.records).toHaveLength(1)
  expect(snapshot.manifest.streaming.taSignals?.records[0]?.offset).toBe('0')
  const rows = Result.getOrThrow(persistIntradayRecordRows(snapshot))
  expect(Result.getOrThrow(reproduceStreamingSnapshot(snapshot.manifest, rows)).manifest).toEqual(snapshot.manifest)

  // Immutable offset conflict detection still tracks ignored non-Bayn offsets.
  const conflictingForeign = incorporateMarketRecord(
    pureFromEmpty,
    makeRecord('1', { symbol: 'BTC/USD', size: 'PT1S', windowEndMs: observedAtMs - 1_000, ema12: 999 }),
    universe,
    observedAtMs + 100,
  )
  expect(conflictingForeign.taSignals.rejections.at(-1)?.conflict).toBe(true)
})
