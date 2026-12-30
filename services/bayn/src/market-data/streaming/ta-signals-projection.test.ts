import { expect, test } from 'bun:test'
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { Result } from 'effect'

import { canonicalHashV1Result } from '../../hash'
import { cryptoMarketFixture } from '../../testing/crypto-market-fixture'
import { simulationFixture } from '../../testing/simulated-streaming-fixture'
import { streamingFixture } from '../../testing/streaming-market-fixture'
import { IntradayBenchmarkEvidencePolicy, IntradaySnapshotPurpose } from '../intraday/model'
import { persistIntradayRecordRows } from '../intraday/verification'
import { emptyStreamingProjection, incorporateMarketRecord } from './projection'
import { compactStreamingProjection } from './query-cut'
import { reproduceSimulatedSnapshot, reproduceStrategySnapshot, reproduceStreamingSnapshot } from './replay'
import { constructSimulatedSnapshot, constructStreamingSnapshot } from './snapshot'
import { taSignalAvroSchema, taSignalSchemaId, taSignalsTopic, taSignalWireMagicByte } from './ta-signal'
import {
  emptyTaSignalsProjection,
  selectTaSignals,
  taSignalMaximumRetainedPt1mWindows,
  taSignalMaximumRetainedPt1sWindows,
  taSignalMaximumRetainedRevisionsPerWindow,
  taSignalsSnapshotEvidence,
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
