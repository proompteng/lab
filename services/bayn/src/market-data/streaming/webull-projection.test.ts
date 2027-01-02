import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { Result } from 'effect'

import { jevSignalFor } from '../../jev/trading-signals'
import { jevRequestForSnapshot } from '../../jev/native.test-support'
import { streamingFixture } from '../../testing/streaming-market-fixture'
import { persistIntradayRecordRows } from '../intraday/verification'
import { createLiveStreamingProjection, emptyStreamingProjection, incorporateMarketRecord } from './projection'
import { reproduceStreamingSnapshot } from './replay'
import { constructStreamingSnapshot } from './snapshot'
import { WebullProducerClockDirection } from './webull-capture'
import { kafkaCaptureDisposition } from './kafka'
import { CaptureDisposition } from './transport-evidence'
import {
  restoreWebullBars,
  restoreWebullMqtt,
  selectWebullBars,
  selectWebullMqtt,
  webullSnapshotEvidence,
} from './webull-projection'

const topic = 'dorvud.webull.raw.v1'
const fixture = streamingFixture()
const end = Date.parse(fixture.query.rangeEndAt)
const source = fixture.cut.projection.sources.get(fixture.query.universeId)
if (source === undefined) throw new Error('Missing fixture source')
const universe = { ...source, topics: { ...source.topics, webullBars: topic } }
const payloadBar = {
  time: new Date(end - 60_000).toISOString().replace('Z', '+0000'),
  trading_session: 'RTH',
  open: '100',
  high: '102',
  low: '99',
  close: '101.000000000000000001',
  volume: '25000',
}
const record = (
  offset = '0',
  close = payloadBar.close,
  receivedAtMs = end + 1000,
  options: {
    readonly gap?: string
    readonly symbols?: readonly string[]
    readonly omitGapSymbols?: boolean
    readonly topic?: string
    readonly minute?: number
    readonly empty?: boolean
    readonly receivedAt?: string
  } = {},
) => {
  const symbols = options.symbols ?? ['AAPL', 'SPY']
  const recordTopic = options.topic ?? topic
  const bytes = Buffer.from(
    JSON.stringify(
      options.gap === undefined
        ? {
            result: symbols.map((symbol) => ({
              symbol,
              delay_minutes: '0',
              result: options.empty
                ? []
                : [
                    {
                      ...payloadBar,
                      close,
                      time: new Date(options.minute ?? end - 60_000).toISOString().replace('Z', '+0000'),
                    },
                  ],
            })),
          }
        : options.omitGapSymbols
          ? { channel: options.gap, reason: 'collector_wide_gap' }
          : { channel: options.gap, symbols },
    ),
  )
  return {
    topic: recordTopic,
    partition: 0,
    offset,
    timestampMs: receivedAtMs,
    value: JSON.stringify({
      version: 1,
      provider: 'webull',
      feed: 'nasdaq_basic',
      captureId: `8e8cfeb4-538f-42bd-b2bf-${offset.padStart(12, '0')}`,
      receivedAt: options.receivedAt ?? new Date(receivedAtMs).toISOString(),
      source:
        options.gap === undefined
          ? {
              type: 'http',
              endpoint: '/market-data/stocks/bars/list',
              requestedSymbols: symbols,
              requestBody: JSON.stringify({
                symbols,
                category: 'US_STOCK',
                timespan: 'M1',
                count: '5',
                real_time_required: true,
                trading_sessions: 'PRE,RTH,ATH',
                start_time: end - 300_000,
                end_time: end - 1,
              }),
            }
          : { type: 'collector', operation: 'gap' },
      payloadBase64: bytes.toString('base64'),
      payloadSha256: createHash('sha256').update(bytes).digest('hex'),
    }),
  }
}
const initial = () => emptyStreamingProjection('webull-test', undefined, topic)
const select = (state: ReturnType<typeof initial>, at = end + 3000) =>
  selectWebullBars(state.webull, ['AAPL', 'SPY'], end, at)

const decisionCut = () => {
  const projection = incorporateMarketRecord(fixture.cut.projection, record(), universe, end + 1500)
  const position = { topic, partition: 0, offset: '1' }
  return {
    ...fixture.cut,
    projection,
    positions: [...fixture.cut.positions, position].toSorted((a, b) => a.topic.localeCompare(b.topic)),
    bootstrap: {
      ...fixture.cut.bootstrap,
      partitions: [
        ...fixture.cut.bootstrap.partitions,
        { topic, partition: 0, logStartOffset: '0', startOffset: '0', endOffset: '1' },
      ].toSorted((a, b) => a.topic.localeCompare(b.topic)),
    },
  }
}

test('native Webull evidence reaches model input without changing IEX chart or execution prices', () => {
  const snapshot = Result.getOrThrow(constructStreamingSnapshot(decisionCut(), fixture.query))
  const actual = Result.getOrThrow(jevRequestForSnapshot(snapshot, 'AAPL')).input
  const baseline = Result.getOrThrow(jevRequestForSnapshot(fixture.snapshot, 'AAPL')).input
  expect(actual.numericalState['webullContext']).toMatchObject({
    schemaVersion: 'bayn.jev-webull-entry-context.v1',
    provider: 'webull',
    feed: 'nasdaq_basic',
    symbol: 'AAPL',
    close: payloadBar.close,
    volume: payloadBar.volume,
    availableAt: new Date(end + 1500).toISOString(),
    availabilityLagMs: 1500,
  })
  expect(actual.chartSource).toEqual(baseline.chartSource)
  expect(actual.funding).toEqual(baseline.funding)
  expect(actual.numericalState['candidate']).toEqual(baseline.numericalState['candidate'])
  expect(baseline.numericalState['webullContext']).toBeNull()
})

test('the existing consumer accepts native batches once and retains real first availability', () => {
  const state = incorporateMarketRecord(initial(), record(), universe, end + 1500)
  expect(state.sequence).toBe(1)
  expect(state.offsets.get(`${topic}:0`)).toBe('0')
  expect(select(state).map((bar) => bar.value.symbol)).toEqual(['AAPL', 'SPY'])
  expect(select(state)[0]?.value.close).toBe(payloadBar.close)
  const replay = incorporateMarketRecord(state, record(), universe, end + 2000)
  expect(replay).toBe(state)
  const repeated = incorporateMarketRecord(state, record('1', payloadBar.close, end + 2000), universe, end + 2500)
  expect(select(repeated)[0]?.delivery.availableAtMs).toBe(end + 1500)
  expect(select(repeated)[0]?.delivery.record.offset).toBe('0')
  expect(repeated.webull.bars.get('AAPL')).toHaveLength(1)
  expect(select(state, end + 1499)).toHaveLength(0)
  expect(selectWebullBars(state.webull, ['AAPL'], end + 60_000, end + 61_000)).toHaveLength(0)
  expect(select(state, end + 61_000)).toHaveLength(0)
})

test('late original arrivals and late corrections cannot qualify; earlier cuts still reproduce the earlier value', () => {
  const late = incorporateMarketRecord(initial(), record(), universe, end + 10_001)
  expect(select(late, end + 20_000)).toHaveLength(0)
  const original = incorporateMarketRecord(initial(), record(), universe, end + 1500)
  const correction = incorporateMarketRecord(original, record('1', '100.9', end + 11_000), universe, end + 11_100)
  expect(select(correction)[0]?.value.close).toBe(payloadBar.close)
  expect(select(correction, end + 12_000)).toHaveLength(0)
  const reversion = incorporateMarketRecord(
    correction,
    record('2', payloadBar.close, end + 12_000),
    universe,
    end + 12_100,
  )
  expect(select(reversion, end + 13_000)).toHaveLength(0)
  expect(select(reversion)[0]?.delivery.record.offset).toBe('0')
  const emptyMinute = incorporateMarketRecord(
    initial(),
    record('0', payloadBar.close, end + 1000, { minute: end - 120_000 }),
    universe,
    end + 1500,
  )
  expect(select(emptyMinute)).toHaveLength(0)
})

test('bar gaps and invalid captures remove only optional context, with scope and as-of availability preserved', () => {
  const original = incorporateMarketRecord(initial(), record(), universe, end + 1500)
  const mqttGap = incorporateMarketRecord(
    original,
    record('1', undefined, end + 2000, { gap: 'mqtt' }),
    universe,
    end + 2000,
  )
  expect(select(mqttGap)).toHaveLength(2)
  const barGap = incorporateMarketRecord(
    mqttGap,
    record('2', undefined, end + 2500, { gap: 'bars', symbols: ['AAPL'] }),
    universe,
    end + 2500,
  )
  expect(select(barGap).map((bar) => bar.value.symbol)).toEqual(['SPY'])
  expect(select(barGap, end + 2499)).toHaveLength(2)
  const invalid = incorporateMarketRecord(original, { ...record('1'), value: '{' }, universe, end + 2000)
  expect(select(invalid)).toHaveLength(0)
  expect(invalid.rejections).toBe(original.rejections)
  expect(invalid.bars).toBe(original.bars)
  const conflicting = incorporateMarketRecord(original, record('0', '100.9'), universe, end + 2000)
  expect(select(conflicting)).toHaveLength(0)
})

test.each([-6000, 6000])(
  'clock difference %i retains its diagnostic and isolates rejection strictly to affected symbols',
  (difference) => {
    const original = decisionCut().projection
    const native = record('1', undefined, end + 1000, { symbols: ['AAPL'], empty: true })
    const rejected = incorporateMarketRecord(
      original,
      { ...native, timestampMs: native.timestampMs + difference },
      universe,
      end + 8000,
    )
    expect(select(rejected, end + 7999).map((bar) => bar.value.symbol)).toEqual(['AAPL', 'SPY'])
    expect(select(rejected, end + 8000).map((bar) => bar.value.symbol)).toEqual(['SPY'])
    expect(rejected.webull.rejections.at(-1)).toEqual({
      availableAtMs: end + 8000,
      sequence: original.sequence + 1,
      reason: 'Webull timestamp violates the producer clock contract',
      symbols: ['AAPL'],
      producerClock: {
        kafkaTimestampMs: native.timestampMs + difference,
        collectorReceivedAtMs: native.timestampMs,
        kafkaMinusCollectorReceiptMs: difference,
        maximumDifferenceMs: 5000,
        direction:
          difference > 0
            ? WebullProducerClockDirection.KafkaAfterCollectorReceipt
            : WebullProducerClockDirection.KafkaBeforeCollectorReceipt,
      },
    })
    expect(rejected.webull.bars).toBe(original.webull.bars)
    expect(rejected.rejections).toBe(original.rejections)
    expect(rejected.bars).toBe(original.bars)
    expect(rejected.quotes).toBe(original.quotes)
    expect(rejected.trades).toBe(original.trades)
    expect(rejected.features).toBe(original.features)
  },
)

test('a recorded decision cut binds native proof and replays without changing IEX bars or pricing', () => {
  const cut = decisionCut()
  const projection = cut.projection
  const snapshot = Result.getOrThrow(constructStreamingSnapshot(cut, fixture.query))
  expect(snapshot.bars).toEqual(fixture.snapshot.bars)
  expect(snapshot.latestQuotes).toEqual(fixture.snapshot.latestQuotes)
  expect(snapshot.manifest.streaming.webull?.bars.map((bar) => bar.symbol)).toEqual(['AAPL', 'SPY'])
  expect(snapshot.manifest.streaming.webull?.captures).toHaveLength(1)
  const rows = Result.getOrThrow(persistIntradayRecordRows(snapshot))
  expect(Result.getOrThrow(reproduceStreamingSnapshot(snapshot.manifest, rows)).manifest).toEqual(snapshot.manifest)
  const gapped = incorporateMarketRecord(
    projection,
    record('1', undefined, end + 1700, { gap: 'bars', symbols: ['AAPL'] }),
    universe,
    end + 1800,
  )
  const gapSnapshot = Result.getOrThrow(
    constructStreamingSnapshot(
      {
        ...cut,
        projection: gapped,
        positions: cut.positions.map((position) =>
          position.topic === topic ? { ...position, offset: '2' } : position,
        ),
      },
      fixture.query,
    ),
  )
  expect(gapSnapshot.manifest.streaming.webull?.bars.map((bar) => bar.symbol)).toEqual(['SPY'])
  expect(
    Result.getOrThrow(
      reproduceStreamingSnapshot(gapSnapshot.manifest, Result.getOrThrow(persistIntradayRecordRows(gapSnapshot))),
    ).manifest,
  ).toEqual(gapSnapshot.manifest)
  const evidence = snapshot.manifest.streaming.webull
  if (evidence === undefined) throw new Error('Missing Webull evidence')
  const first = evidence.captures[0]
  if (first === undefined) throw new Error('Missing native proof')
  for (const mutation of [
    { ...evidence, captures: [{ ...first, record: { ...first.record, value: '{}' } }] },
    { ...evidence, captures: [{ ...first, availableAtMs: end + 10_001 }] },
    { ...evidence, captures: [{ ...first, sequence: projection.sequence + 1 }] },
    { ...evidence, captures: [{ ...first, record: { ...first.record, offset: '1' } }] },
    { ...evidence, bars: [...evidence.bars, evidence.bars[0]!] },
    { ...evidence, topic: universe.topics.bars },
  ]) {
    const manifest = { ...snapshot.manifest, streaming: { ...snapshot.manifest.streaming, webull: mutation } }
    expect(Result.isFailure(reproduceStreamingSnapshot(manifest, rows))).toBe(true)
  }
})

test('an IEX-excluded candidate retains independent Webull evidence without becoming tradable', () => {
  const cut = decisionCut()
  const bars = new Map(cut.projection.bars)
  bars.set(
    'AAPL',
    (bars.get('AAPL') ?? []).filter((bar) => Date.parse(bar.value.eventAt) !== end - 60_000),
  )
  const snapshot = Result.getOrThrow(
    constructStreamingSnapshot({ ...cut, projection: { ...cut.projection, bars } }, fixture.query),
  )
  expect(snapshot.manifest.candidateExclusions?.some((entry) => entry.symbol === 'AAPL')).toBe(true)
  expect(snapshot.manifest.streaming.webull?.bars.map((bar) => bar.symbol)).toEqual(['AAPL', 'SPY'])
  expect(Result.isFailure(jevSignalFor(snapshot, 'AAPL'))).toBe(true)
  const rows = Result.getOrThrow(persistIntradayRecordRows(snapshot))
  expect(Result.getOrThrow(reproduceStreamingSnapshot(snapshot.manifest, rows)).manifest).toEqual(snapshot.manifest)
})
test('native evidence does not grow with recovery polls and never refreshes old bars', () => {
  let state = initial()
  for (let i = 0; i < 100; i++)
    state = incorporateMarketRecord(
      state,
      record(String(i), payloadBar.close, end + 1000 + i),
      universe,
      end + 1500 + i,
    )
  expect(state.webull.bars.get('AAPL')).toHaveLength(1)
  expect(webullSnapshotEvidence(state.webull, ['AAPL', 'SPY'], end, end + 3000)?.captures).toHaveLength(1)
  expect(select(state)[0]?.delivery.availableAtMs).toBe(end + 1500)
})

test('withholds skewed future-received and delayed-received Webull bars without harming IEX snapshots', () => {
  const observedAtMs = end + 1_000
  const subMsFuture = new Date(observedAtMs).toISOString().replace(/\.(\d{3})Z$/, '.$1000001Z')
  const skewedCases = [
    {
      name: 'sub-millisecond receivedAt past observedAt',
      rec: record('0', payloadBar.close, observedAtMs, { receivedAt: subMsFuture }),
      availableAtMs: observedAtMs,
      observedAtMs,
    },
    {
      name: 'NTP-skewed receivedAt 500ms past observedAt',
      rec: record('0', payloadBar.close, end + 1_500),
      availableAtMs: end + 900,
      observedAtMs,
    },
    {
      name: 'collector receivedAt past 10s lag while consumer availableAt lags inside 10s',
      rec: record('0', payloadBar.close, end + 10_001),
      availableAtMs: end + 9_500,
      observedAtMs: end + 15_000,
    },
  ] as const

  for (const scenario of skewedCases) {
    const state = incorporateMarketRecord(initial(), scenario.rec, universe, scenario.availableAtMs)
    expect(selectWebullBars(state.webull, ['AAPL', 'SPY'], end, scenario.observedAtMs), scenario.name).toEqual([])
    const forgedEvidence = {
      policy: 'bayn.webull-completed-m1-context.v1' as const,
      topic,
      captures: [{ record: scenario.rec, availableAtMs: scenario.availableAtMs, sequence: 1 }],
      bars: [{ symbol: 'AAPL', captureId: '8e8cfeb4-538f-42bd-b2bf-000000000000' }],
      unavailableSymbols: ['SPY'],
    }
    expect(Result.isFailure(restoreWebullBars(forgedEvidence, end, scenario.observedAtMs)), scenario.name).toBe(true)
  }

  // Live streaming snapshot with NTP-skewed Webull bar remains valid and simply omits the Webull bar.
  const fixtureObservedAtMs = Date.parse(fixture.query.observedAt)
  const skewedCutProjection = incorporateMarketRecord(
    fixture.cut.projection,
    record('0', payloadBar.close, fixtureObservedAtMs + 500),
    universe,
    fixtureObservedAtMs - 100,
  )
  const skewedCut = {
    ...fixture.cut,
    projection: skewedCutProjection,
    positions: [...fixture.cut.positions, { topic, partition: 0, offset: '1' }].toSorted((a, b) =>
      a.topic.localeCompare(b.topic),
    ),
    bootstrap: {
      ...fixture.cut.bootstrap,
      partitions: [
        ...fixture.cut.bootstrap.partitions,
        { topic, partition: 0, logStartOffset: '0', startOffset: '0', endOffset: '1' },
      ].toSorted((a, b) => a.topic.localeCompare(b.topic)),
    },
  }
  const snapshot = Result.getOrThrow(constructStreamingSnapshot(skewedCut, fixture.query))
  expect(snapshot.bars).toEqual(fixture.snapshot.bars)
  expect(snapshot.latestQuotes).toEqual(fixture.snapshot.latestQuotes)
  expect(snapshot.manifest.streaming.webull?.bars).toEqual([])
  const rows = Result.getOrThrow(persistIntradayRecordRows(snapshot))
  expect(Result.getOrThrow(reproduceStreamingSnapshot(snapshot.manifest, rows)).manifest).toEqual(snapshot.manifest)
})

const encodeVarint = (value: number | bigint): number[] => {
  let remaining = BigInt(value)
  const out: number[] = []
  while (remaining >= 0x80n) {
    out.push(Number((remaining & 0x7fn) | 0x80n))
    remaining >>= 7n
  }
  out.push(Number(remaining))
  return out
}

const pbBytes = (fieldNumber: number, payload: Uint8Array): Buffer =>
  Buffer.concat([
    Buffer.from(encodeVarint((fieldNumber << 3) | 2)),
    Buffer.from(encodeVarint(payload.byteLength)),
    Buffer.from(payload),
  ])

const pbString = (fieldNumber: number, value: string): Buffer => pbBytes(fieldNumber, Buffer.from(value, 'utf-8'))

const makeMqttRecord = (input: {
  readonly offset: string
  readonly sessionId?: string
  readonly captureId?: string
  readonly topic: 'tick' | 'quote'
  readonly symbol: string
  readonly providerMessageAtMs: number
  readonly receivedAtMs?: number
  readonly session?: string
  readonly price?: string
  readonly volume?: string
  readonly side?: string
  readonly tradeClock?: string
  readonly bid?: readonly [string, string] | null
  readonly ask?: readonly [string, string] | null
}) => {
  const sessionId = input.sessionId ?? '11111111-1111-4111-8111-111111111111'
  const receivedAtMs = input.receivedAtMs ?? input.providerMessageAtMs + 45
  const basic = Buffer.concat([
    pbString(1, input.symbol),
    pbString(2, `inst-${input.symbol}`),
    pbString(3, String(input.providerMessageAtMs)),
    ...(input.session === undefined ? [] : [pbString(4, input.session)]),
  ])
  const level = (fieldNumber: number, pair: readonly [string, string]) =>
    pbBytes(fieldNumber, Buffer.concat([pbString(1, pair[0]), pbString(2, pair[1])]))
  const payload =
    input.topic === 'tick'
      ? Buffer.concat([
          pbBytes(1, basic),
          pbString(2, input.tradeClock ?? '10:00:00'),
          pbString(3, input.price ?? '100.50'),
          pbString(4, input.volume ?? '100'),
          ...(input.side === undefined ? [] : [pbString(5, input.side)]),
        ])
      : Buffer.concat([
          pbBytes(1, basic),
          ...(input.ask ? [level(2, input.ask)] : []),
          ...(input.bid ? [level(3, input.bid)] : []),
        ])
  return {
    topic,
    partition: 0,
    offset: input.offset,
    timestampMs: receivedAtMs,
    value: JSON.stringify({
      version: 1,
      provider: 'webull',
      feed: 'nasdaq_basic',
      captureId: input.captureId ?? `9e8cfeb4-538f-42bd-b2bf-${input.offset.padStart(12, '0')}`,
      receivedAt: new Date(receivedAtMs).toISOString(),
      source: { type: 'mqtt', sessionId, topic: input.topic },
      payloadBase64: payload.toString('base64'),
      payloadSha256: createHash('sha256').update(payload).digest('hex'),
    }),
  }
}

test('Webull MQTT projection stays bounded, drops non-universe symbols, dedups retries, and isolates channels', () => {
  const observedAtMs = Date.parse(fixture.query.observedAt)
  const sessionOpenMs = Date.parse(fixture.query.rangeStartAt)
  const sessionCloseMs = sessionOpenMs + 390 * 60_000
  const mqttQuery = { sessionOpenMs, sessionCloseMs, observedAtMs, maximumFreshAgeMs: 10_000 }
  let state = initial()
  const barState = incorporateMarketRecord(state, record('0'), universe, end + 1500)
  state = barState

  // Drop non-universe symbols with zero allocation.
  const beforeNonUniverse = state.webull.mqtt
  state = incorporateMarketRecord(
    state,
    makeMqttRecord({ offset: '1', topic: 'tick', symbol: 'ZZZZ', providerMessageAtMs: observedAtMs - 1_000 }),
    universe,
    observedAtMs - 900,
  )
  expect(state.webull.mqtt).toBe(beforeNonUniverse)

  // Realistic high-throughput burst across 40 seconds (2,500 ticks + 400 quotes across AAPL and SPY).
  let offset = 2
  const baseMs = observedAtMs - 40_000
  for (let i = 0; i < 2500; i++) {
    const symbol = i % 2 === 0 ? 'AAPL' : 'SPY'
    const ts = baseMs + Math.floor((i * 39_500) / 2500)
    const latency = 20 + (i % 150)
    const side = i % 5 === 0 ? 'S' : i % 7 === 0 ? 'N' : 'B'
    state = incorporateMarketRecord(
      state,
      makeMqttRecord({
        offset: String(offset++),
        topic: 'tick',
        symbol,
        providerMessageAtMs: ts,
        receivedAtMs: ts + latency,
        session: 'RTH',
        price: (100 + (i % 20) * 0.01).toFixed(2),
        volume: '10',
        side,
      }),
      universe,
      ts + latency + 30,
    )
  }
  for (let i = 0; i < 400; i++) {
    const symbol = i % 2 === 0 ? 'AAPL' : 'SPY'
    const ts = baseMs + Math.floor((i * 39_500) / 400)
    state = incorporateMarketRecord(
      state,
      makeMqttRecord({
        offset: String(offset++),
        topic: 'quote',
        symbol,
        providerMessageAtMs: ts,
        receivedAtMs: ts + 40,
        session: 'RTH',
        bid: ['100.00', '300'],
        ask: ['100.05', '100'],
      }),
      universe,
      ts + 70,
    )
  }

  // Publisher retry with duplicate captureId does not double-count.
  const retryCapId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const firstTick = makeMqttRecord({
    offset: String(offset++),
    captureId: retryCapId,
    topic: 'tick',
    symbol: 'AAPL',
    providerMessageAtMs: observedAtMs - 12_000,
    receivedAtMs: observedAtMs - 11_950,
    session: 'RTH',
    price: '100.12',
    volume: '50',
    side: 'G',
  })
  const beforeFirst = state
  const afterFirst = incorporateMarketRecord(state, firstTick, universe, observedAtMs - 11_900)
  const retryTick = makeMqttRecord({
    offset: String(offset++),
    captureId: retryCapId,
    topic: 'tick',
    symbol: 'AAPL',
    providerMessageAtMs: observedAtMs - 12_000,
    receivedAtMs: observedAtMs - 11_950,
    session: 'RTH',
    price: '100.12',
    volume: '50',
    side: 'G',
  })
  const afterRetry = incorporateMarketRecord(afterFirst, retryTick, universe, observedAtMs - 11_800)
  expect(afterRetry.webull.mqtt).toBe(afterFirst.webull.mqtt)
  state = afterRetry

  // Bounded memory per symbol.
  const aaplState = state.webull.mqtt.get('AAPL')!
  expect(aaplState.buckets.length).toBeLessThanOrEqual(8)
  expect(aaplState.ticks.length).toBeLessThanOrEqual(8)
  expect(aaplState.quotes.length).toBeLessThanOrEqual(8)
  expect(aaplState.recentCaptureIds.length).toBeLessThanOrEqual(256)

  const selected = selectWebullMqtt(state.webull, ['AAPL', 'SPY'], mqttQuery)
  expect(selected.quotes).toHaveLength(2)
  expect(selected.ticks).toHaveLength(2)
  expect(selected.tradeBuckets.filter((b) => b.symbol === 'AAPL').length).toBeLessThanOrEqual(6)
  expect(selected.tradeBuckets.filter((b) => b.symbol === 'AAPL').length).toBeGreaterThanOrEqual(2)

  // MQTT gap invalidates MQTT prior to gap without touching HTTP bars.
  const mqttGapped = incorporateMarketRecord(
    state,
    record(String(offset++), undefined, observedAtMs - 500, { gap: 'mqtt' }),
    universe,
    observedAtMs - 500,
  )
  expect(selectWebullMqtt(mqttGapped.webull, ['AAPL', 'SPY'], mqttQuery)).toEqual({
    quotes: [],
    ticks: [],
    tradeBuckets: [],
  })
  expect(select(mqttGapped, observedAtMs)).toHaveLength(2)
  // As-of cut strictly before MQTT gap still reproduces prior MQTT data.
  expect(
    selectWebullMqtt(mqttGapped.webull, ['AAPL', 'SPY'], { ...mqttQuery, observedAtMs: observedAtMs - 501 }).quotes,
  ).toHaveLength(2)

  // Invalid MQTT payload only adds to mqttRejections, not bar rejections.
  const badMqtt = incorporateMarketRecord(
    state,
    {
      topic,
      partition: 0,
      offset: String(offset++),
      timestampMs: observedAtMs,
      value: JSON.stringify({
        version: 1,
        provider: 'webull',
        feed: 'nasdaq_basic',
        captureId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        receivedAt: new Date(observedAtMs).toISOString(),
        source: { type: 'mqtt', sessionId: '11111111-1111-4111-8111-111111111111', topic: 'tick' },
        payloadBase64: Buffer.from('bad').toString('base64'),
        payloadSha256: createHash('sha256').update(Buffer.from('bad')).digest('hex'),
      }),
    },
    universe,
    observedAtMs,
  )
  expect(badMqtt.webull.rejections).toBe(state.webull.rejections)
  expect(badMqtt.webull.mqttRejections.length).toBe(state.webull.mqttRejections.length + 1)
  expect(kafkaCaptureDisposition(state, badMqtt)).toBe(CaptureDisposition.Rejected)
  expect(kafkaCaptureDisposition(beforeFirst, afterFirst)).toBe(CaptureDisposition.Accepted)

  // Session reset isolates old sessionId buckets/quotes.
  const session2 = '22222222-2222-4222-8222-222222222222'
  const afterReconnect = incorporateMarketRecord(
    state,
    makeMqttRecord({
      offset: String(offset++),
      sessionId: session2,
      topic: 'tick',
      symbol: 'AAPL',
      providerMessageAtMs: observedAtMs - 500,
      receivedAtMs: observedAtMs - 450,
      session: 'RTH',
      price: '101.00',
      volume: '25',
      side: 'B',
    }),
    universe,
    observedAtMs - 400,
  )
  const postReconnect = selectWebullMqtt(afterReconnect.webull, ['AAPL'], mqttQuery)
  expect(postReconnect.quotes).toHaveLength(0)
  expect(postReconnect.ticks).toHaveLength(1)
  expect(postReconnect.ticks[0]?.sessionId).toBe(session2)
  expect(postReconnect.tradeBuckets).toHaveLength(0)

  // Non-RTH provider session is withheld cleanly.
  const afterPremarket = incorporateMarketRecord(
    initial(),
    makeMqttRecord({
      offset: '0',
      topic: 'quote',
      symbol: 'AAPL',
      providerMessageAtMs: observedAtMs - 500,
      receivedAtMs: observedAtMs - 450,
      session: 'PRE',
      bid: ['100', '10'],
      ask: ['101', '10'],
    }),
    universe,
    observedAtMs - 400,
  )
  expect(selectWebullMqtt(afterPremarket.webull, ['AAPL'], mqttQuery).quotes).toHaveLength(0)
})

test('Webull MQTT snapshot binds native captures, cold-replays identically, and rejects tampering', () => {
  const observedAtMs = Date.parse(fixture.query.observedAt)
  const sessionOpenMs = Date.parse(fixture.query.rangeStartAt)
  const sessionCloseMs = sessionOpenMs + 390 * 60_000
  const bucketStart = Math.floor((observedAtMs - 10_000) / 5_000) * 5_000
  let projection = incorporateMarketRecord(fixture.cut.projection, record('0'), universe, end + 1500)
  projection = incorporateMarketRecord(
    projection,
    makeMqttRecord({
      offset: '1',
      topic: 'tick',
      symbol: 'AAPL',
      providerMessageAtMs: bucketStart + 500,
      receivedAtMs: bucketStart + 540,
      session: 'RTH',
      price: '100.10',
      volume: '200',
      side: 'B',
    }),
    universe,
    bucketStart + 600,
  )
  projection = incorporateMarketRecord(
    projection,
    makeMqttRecord({
      offset: '2',
      topic: 'tick',
      symbol: 'AAPL',
      providerMessageAtMs: bucketStart + 4_500,
      receivedAtMs: bucketStart + 4_540,
      session: 'RTH',
      price: '100.25',
      volume: '50',
      side: 'S',
    }),
    universe,
    bucketStart + 4_600,
  )
  projection = incorporateMarketRecord(
    projection,
    makeMqttRecord({
      offset: '3',
      topic: 'quote',
      symbol: 'AAPL',
      providerMessageAtMs: observedAtMs - 1_000,
      receivedAtMs: observedAtMs - 950,
      session: 'RTH',
      bid: ['100.20', '400'],
      ask: ['100.25', '100'],
    }),
    universe,
    observedAtMs - 900,
  )
  const cut = {
    ...fixture.cut,
    projection,
    positions: [...fixture.cut.positions, { topic, partition: 0, offset: '4' }].toSorted((a, b) =>
      a.topic.localeCompare(b.topic),
    ),
    bootstrap: {
      ...fixture.cut.bootstrap,
      partitions: [
        ...fixture.cut.bootstrap.partitions,
        { topic, partition: 0, logStartOffset: '0', startOffset: '0', endOffset: '4' },
      ].toSorted((a, b) => a.topic.localeCompare(b.topic)),
    },
  }
  const snapshot = Result.getOrThrow(constructStreamingSnapshot(cut, fixture.query))
  expect(snapshot.bars).toEqual(fixture.snapshot.bars)
  expect(snapshot.latestQuotes).toEqual(fixture.snapshot.latestQuotes)
  expect(snapshot.manifest.streaming.webull?.mqtt?.quotes).toHaveLength(1)
  expect(snapshot.manifest.streaming.webull?.mqtt?.ticks).toHaveLength(1)
  expect(snapshot.manifest.streaming.webull?.mqtt?.tradeBuckets).toHaveLength(1)

  const rows = Result.getOrThrow(persistIntradayRecordRows(snapshot))
  const replayed = Result.getOrThrow(reproduceStreamingSnapshot(snapshot.manifest, rows))
  expect(replayed.manifest).toEqual(snapshot.manifest)

  const mqttEvidence = snapshot.manifest.streaming.webull!.mqtt!
  const firstBucket = mqttEvidence.tradeBuckets[0]!
  const mutations = [
    { ...mqttEvidence, tradeBuckets: [{ ...firstBucket, totalVolume: '9999' }] },
    { ...mqttEvidence, tradeBuckets: [{ ...firstBucket, lowPrice: '200' }] },
    { ...mqttEvidence, tradeBuckets: [{ ...firstBucket, sessionId: '33333333-3333-4333-8333-333333333333' }] },
    {
      ...mqttEvidence,
      captures: [
        { ...mqttEvidence.captures[0]!, record: { ...mqttEvidence.captures[0]!.record, value: '{}' } },
        ...mqttEvidence.captures.slice(1),
      ],
    },
    {
      ...mqttEvidence,
      captures: [{ ...mqttEvidence.captures[0]!, availableAtMs: observedAtMs + 1 }, ...mqttEvidence.captures.slice(1)],
    },
  ]
  for (const mutated of mutations) {
    expect(
      Result.isFailure(
        restoreWebullMqtt(mutated, topic, {
          sessionOpenMs,
          sessionCloseMs,
          observedAtMs,
          maximumFreshAgeMs: fixture.query.maximumQuoteAgeMs,
          stateSequence: snapshot.manifest.streaming.sequence,
        }),
      ),
    ).toBe(true)
    const tamperedManifest = {
      ...snapshot.manifest,
      streaming: {
        ...snapshot.manifest.streaming,
        webull: { ...snapshot.manifest.streaming.webull!, mqtt: mutated },
      },
    }
    expect(Result.isFailure(reproduceStreamingSnapshot(tamperedManifest, rows))).toBe(true)
  }
})

test('ignores explicitly non-RTH ticks carrying regular-hours timestamps before bucket aggregation', () => {
  const fixture = streamingFixture()
  const observedAtMs = Date.parse(fixture.query.observedAt)
  const sessionOpenMs = Date.parse(fixture.query.rangeStartAt)
  const sessionCloseMs = sessionOpenMs + 6.5 * 3_600_000
  const topic = 'dorvud.webull.raw.v1'
  const universe = {
    universeId: fixture.query.universeId,
    universeSymbolHash: fixture.query.universeSymbolHash,
    symbols: ['AAPL'],
    topics: { ...fixture.query.sourceTopics, features: 'features', webullBars: topic },
  }
  const bucketStart = Math.floor((observedAtMs - 10_000) / 5_000) * 5_000
  let state = emptyStreamingProjection('epoch', undefined, topic)
  state = incorporateMarketRecord(
    state,
    makeMqttRecord({
      offset: '0',
      captureId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      topic: 'tick',
      symbol: 'AAPL',
      providerMessageAtMs: bucketStart + 1_000,
      receivedAtMs: bucketStart + 1_050,
      session: 'PRE',
      price: '100.50',
      volume: '500',
      side: 'B',
    }),
    universe,
    bucketStart + 1_100,
  )
  state = incorporateMarketRecord(
    state,
    makeMqttRecord({
      offset: '1',
      captureId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      topic: 'tick',
      symbol: 'AAPL',
      providerMessageAtMs: bucketStart + 2_000,
      receivedAtMs: bucketStart + 2_050,
      session: 'ATH',
      price: '100.60',
      volume: '500',
      side: 'S',
    }),
    universe,
    bucketStart + 2_100,
  )
  expect(state.webull.mqtt.get('AAPL')).toBeUndefined()
  const selected = selectWebullMqtt(state.webull, ['AAPL'], {
    sessionOpenMs,
    sessionCloseMs,
    observedAtMs,
    maximumFreshAgeMs: 10_000,
  })
  expect(selected).toEqual({ quotes: [], ticks: [], tradeBuckets: [] })
})

test('fast-path skips non-universe observations without invalidating snapshotCache while preserving multi-symbol batches and control gaps', () => {
  const observedAtMs = Date.parse(fixture.query.observedAt)
  const sessionOpenMs = Date.parse(fixture.query.rangeStartAt)
  const sessionCloseMs = sessionOpenMs + 390 * 60_000
  const mqttQuery = { sessionOpenMs, sessionCloseMs, observedAtMs, maximumFreshAgeMs: 10_000 }

  let pure = initial()
  const live = createLiveStreamingProjection('webull-test', undefined, topic)
  const step = (rec: ReturnType<typeof record>, atMs: number) => {
    pure = incorporateMarketRecord(pure, rec, universe, atMs)
    live.incorporate(rec, universe, atMs)
    expect(live.snapshot()).toEqual(pure)
  }

  // Multi-symbol bar batch whose first symbol is non-universe still incorporates universe symbol AAPL.
  step(record('0', payloadBar.close, end + 1000, { symbols: ['ZZZZ', 'AAPL'] }), end + 1500)
  expect(selectWebullBars(pure.webull, ['AAPL', 'SPY'], end, end + 3000).map((bar) => bar.value.symbol)).toEqual([
    'AAPL',
  ])

  // Incorporate universe bar for SPY and MQTT ticks for both AAPL and SPY.
  step(record('1', payloadBar.close, end + 1100, { symbols: ['SPY'] }), end + 1600)
  step(
    makeMqttRecord({
      offset: '2',
      topic: 'tick',
      symbol: 'AAPL',
      providerMessageAtMs: observedAtMs - 1_000,
      receivedAtMs: observedAtMs - 950,
      session: 'RTH',
    }),
    observedAtMs - 900,
  )
  step(
    makeMqttRecord({
      offset: '3',
      topic: 'tick',
      symbol: 'SPY',
      providerMessageAtMs: observedAtMs - 900,
      receivedAtMs: observedAtMs - 850,
      session: 'RTH',
    }),
    observedAtMs - 800,
  )

  // Non-universe MQTT tick and non-universe HTTP bars skip without changing state or invalidating snapshotCache.
  const cachedSnap = live.snapshot()
  const prevPure = pure
  const nonUniverseMqtt = makeMqttRecord({
    offset: '4',
    topic: 'tick',
    symbol: 'ZZZZ',
    providerMessageAtMs: observedAtMs - 800,
    receivedAtMs: observedAtMs - 750,
    session: 'RTH',
  })
  const nonUniverseBars = record('5', payloadBar.close, end + 1200, { symbols: ['ZZZZ', 'YYYY'] })
  const skewedNonUniverseBars = {
    ...record('6', payloadBar.close, end + 1300, { symbols: ['ZZZZ'] }),
    timestampMs: end + 8000,
  }
  for (const skipped of [nonUniverseMqtt, nonUniverseBars, skewedNonUniverseBars]) {
    pure = incorporateMarketRecord(pure, skipped, universe, observedAtMs - 700)
    live.incorporate(skipped, universe, observedAtMs - 700)
    expect(pure).toBe(prevPure)
    expect(live.snapshot()).toBe(cachedSnap)
  }

  // Single-symbol MQTT producer clock error isolates rejection strictly to AAPL, preserving SPY MQTT.
  const skewedAaplMqtt = {
    ...makeMqttRecord({
      offset: '7',
      topic: 'tick',
      symbol: 'AAPL',
      providerMessageAtMs: observedAtMs - 600,
      receivedAtMs: observedAtMs - 550,
      session: 'RTH',
    }),
    timestampMs: observedAtMs + 6_000,
  }
  step(skewedAaplMqtt, observedAtMs - 500)
  expect(pure.webull.mqttRejections.at(-1)?.symbols).toEqual(['AAPL'])
  expect(selectWebullMqtt(pure.webull, ['AAPL', 'SPY'], mqttQuery).ticks.map((entry) => entry.value.symbol)).toEqual([
    'SPY',
  ])

  // Collector-wide control gap without symbols still fails closed globally for its channel.
  step(record('8', undefined, observedAtMs - 400, { gap: 'mqtt', omitGapSymbols: true }), observedAtMs - 400)
  expect(pure.webull.mqttRejections.at(-1)?.symbols).toBeUndefined()
  expect(selectWebullMqtt(pure.webull, ['AAPL', 'SPY'], mqttQuery).ticks).toHaveLength(0)
  expect(selectWebullBars(pure.webull, ['AAPL', 'SPY'], end, end + 3000)).toHaveLength(2)

  step(record('9', undefined, end + 2500, { gap: 'bars', omitGapSymbols: true }), end + 2500)
  expect(pure.webull.rejections.at(-1)?.symbols).toBeUndefined()
  expect(selectWebullBars(pure.webull, ['AAPL', 'SPY'], end, end + 3000)).toHaveLength(0)
})

test('accepts non-default priority topic name across streaming snapshots and cold replay', () => {
  const priorityTopic = 'dorvud.webull.priority.v1'
  const priorityUniverse = { ...source, topics: { ...source.topics, webullBars: priorityTopic } }
  const observedAtMs = Date.parse(fixture.query.observedAt)
  let projection = incorporateMarketRecord(
    fixture.cut.projection,
    record('0', payloadBar.close, end + 1000, { topic: priorityTopic }),
    priorityUniverse,
    end + 1500,
  )
  projection = incorporateMarketRecord(
    projection,
    {
      ...makeMqttRecord({
        offset: '1',
        topic: 'quote',
        symbol: 'AAPL',
        providerMessageAtMs: observedAtMs - 1_000,
        receivedAtMs: observedAtMs - 950,
        session: 'RTH',
        bid: ['100.20', '400'],
        ask: ['100.25', '100'],
      }),
      topic: priorityTopic,
    },
    priorityUniverse,
    observedAtMs - 900,
  )
  const cut = {
    ...fixture.cut,
    projection,
    positions: [...fixture.cut.positions, { topic: priorityTopic, partition: 0, offset: '2' }].toSorted((a, b) =>
      a.topic.localeCompare(b.topic),
    ),
    bootstrap: {
      ...fixture.cut.bootstrap,
      partitions: [
        ...fixture.cut.bootstrap.partitions,
        { topic: priorityTopic, partition: 0, logStartOffset: '0', startOffset: '0', endOffset: '2' },
      ].toSorted((a, b) => a.topic.localeCompare(b.topic)),
    },
  }
  const snapshot = Result.getOrThrow(constructStreamingSnapshot(cut, fixture.query))
  expect(snapshot.manifest.streaming.webull?.topic).toBe(priorityTopic)
  expect(snapshot.manifest.streaming.webull?.bars.map((bar) => bar.symbol)).toEqual(['AAPL', 'SPY'])
  expect(snapshot.manifest.streaming.webull?.mqtt?.quotes.map((quote) => quote.symbol)).toEqual(['AAPL'])
  const rows = Result.getOrThrow(persistIntradayRecordRows(snapshot))
  expect(Result.getOrThrow(reproduceStreamingSnapshot(snapshot.manifest, rows)).manifest).toEqual(snapshot.manifest)
})

test('priority topic preserves fail-closed rejection for malformed MQTT captures and synthetic overflow gaps', () => {
  const priorityTopic = 'dorvud.webull.priority.v1'
  const priorityUniverse = { ...source, topics: { ...source.topics, webullBars: priorityTopic } }
  const observedAtMs = Date.parse(fixture.query.observedAt)
  const sessionOpenMs = Date.parse(fixture.query.rangeStartAt)
  const sessionCloseMs = sessionOpenMs + 390 * 60_000
  const mqttQuery = { sessionOpenMs, sessionCloseMs, observedAtMs, maximumFreshAgeMs: 10_000 }
  const sessionId = '11111111-1111-4111-8111-111111111111'

  const makeRawMqttEnvelope = (offset: string, payload: Buffer, receivedAtMs: number) => ({
    topic: priorityTopic,
    partition: 0,
    offset,
    timestampMs: receivedAtMs,
    value: JSON.stringify({
      version: 1,
      provider: 'webull',
      feed: 'nasdaq_basic',
      captureId: `ae8cfeb4-538f-42bd-b2bf-${offset.padStart(12, '0')}`,
      receivedAt: new Date(receivedAtMs).toISOString(),
      source: { type: 'mqtt', sessionId, topic: 'tick' },
      payloadBase64: payload.toString('base64'),
      payloadSha256: createHash('sha256').update(payload).digest('hex'),
    }),
  })

  const makeOverflowGap = (offset: string, channel: 'mqtt' | 'bars', receivedAtMs: number) => {
    const body = Buffer.from(
      JSON.stringify({
        channel,
        reason: 'priority_buffer_overflow',
        scope: 'priority_topic',
        droppedCaptures: 10,
      }),
    )
    return {
      topic: priorityTopic,
      partition: 0,
      offset,
      timestampMs: receivedAtMs,
      value: JSON.stringify({
        version: 1,
        provider: 'webull',
        feed: 'nasdaq_basic',
        captureId: `be8cfeb4-538f-42bd-b2bf-${offset.padStart(12, '0')}`,
        receivedAt: new Date(receivedAtMs).toISOString(),
        source: { type: 'collector', operation: 'gap' },
        payloadBase64: body.toString('base64'),
        payloadSha256: createHash('sha256').update(body).digest('hex'),
      }),
    }
  }

  let state = emptyStreamingProjection('priority-test', undefined, priorityTopic)
  state = incorporateMarketRecord(
    state,
    {
      ...makeMqttRecord({
        offset: '0',
        topic: 'tick',
        symbol: 'AAPL',
        providerMessageAtMs: observedAtMs - 2_000,
        receivedAtMs: observedAtMs - 1_950,
        session: 'RTH',
      }),
      topic: priorityTopic,
    },
    priorityUniverse,
    observedAtMs - 1_900,
  )
  state = incorporateMarketRecord(
    state,
    {
      ...makeMqttRecord({
        offset: '1',
        topic: 'tick',
        symbol: 'SPY',
        providerMessageAtMs: observedAtMs - 1_900,
        receivedAtMs: observedAtMs - 1_850,
        session: 'RTH',
      }),
      topic: priorityTopic,
    },
    priorityUniverse,
    observedAtMs - 1_800,
  )

  // Malformed AAPL tick (missing trade clock, valid Basic.symbol = AAPL) rejects only AAPL.
  const malformedAaplBasic = Buffer.concat([
    pbString(1, 'AAPL'),
    pbString(2, 'inst-AAPL'),
    pbString(3, String(observedAtMs - 1_700)),
    pbString(4, 'RTH'),
  ])
  const malformedAaplPayload = Buffer.concat([pbBytes(1, malformedAaplBasic), pbString(3, '100.50'), pbString(4, '10')])
  state = incorporateMarketRecord(
    state,
    makeRawMqttEnvelope('2', malformedAaplPayload, observedAtMs - 1_650),
    priorityUniverse,
    observedAtMs - 1_600,
  )
  expect(state.webull.mqttRejections.at(-1)?.symbols).toEqual(['AAPL'])
  expect(selectWebullMqtt(state.webull, ['AAPL', 'SPY'], mqttQuery).ticks.map((entry) => entry.value.symbol)).toEqual([
    'SPY',
  ])

  // Corrupt MQTT tick with unreadable symbol rejects MQTT globally.
  state = incorporateMarketRecord(
    state,
    makeRawMqttEnvelope('3', Buffer.from([0x12, 0x05, 0x01]), observedAtMs - 1_550),
    priorityUniverse,
    observedAtMs - 1_500,
  )
  expect(state.webull.mqttRejections.at(-1)?.symbols).toBeUndefined()
  expect(selectWebullMqtt(state.webull, ['AAPL', 'SPY'], mqttQuery).ticks).toHaveLength(0)

  // Synthetic priority_buffer_overflow gap rejects pre-gap observations while accepting post-gap observations.
  state = incorporateMarketRecord(
    state,
    {
      ...makeMqttRecord({
        offset: '4',
        topic: 'tick',
        symbol: 'AAPL',
        providerMessageAtMs: observedAtMs - 1_400,
        receivedAtMs: observedAtMs - 1_350,
        session: 'RTH',
      }),
      topic: priorityTopic,
    },
    priorityUniverse,
    observedAtMs - 1_300,
  )
  state = incorporateMarketRecord(
    state,
    makeOverflowGap('5', 'mqtt', observedAtMs - 1_200),
    priorityUniverse,
    observedAtMs - 1_200,
  )
  expect(selectWebullMqtt(state.webull, ['AAPL'], mqttQuery).ticks).toHaveLength(0)

  state = incorporateMarketRecord(
    state,
    {
      ...makeMqttRecord({
        offset: '6',
        topic: 'tick',
        symbol: 'AAPL',
        providerMessageAtMs: observedAtMs - 1_000,
        receivedAtMs: observedAtMs - 950,
        session: 'RTH',
      }),
      topic: priorityTopic,
    },
    priorityUniverse,
    observedAtMs - 900,
  )
  expect(selectWebullMqtt(state.webull, ['AAPL'], mqttQuery).ticks.map((entry) => entry.value.symbol)).toEqual(['AAPL'])
})

test('per-symbol overflow gaps preserve fail-closed isolation across out-of-order multi-partition consumption', () => {
  const priorityTopic = 'dorvud.webull.priority.v1'
  const priorityUniverse = { ...source, topics: { ...source.topics, webullBars: priorityTopic } }
  const observedAtMs = Date.parse(fixture.query.observedAt)
  const sessionOpenMs = Date.parse(fixture.query.rangeStartAt)
  const sessionCloseMs = sessionOpenMs + 390 * 60_000
  const mqttQuery = { sessionOpenMs, sessionCloseMs, observedAtMs, maximumFreshAgeMs: 10_000 }

  const makePartitionOverflowGap = (
    partition: number,
    offset: string,
    channel: 'mqtt' | 'bars',
    symbols: readonly string[],
    receivedAtMs: number,
  ) => {
    const body = Buffer.from(
      JSON.stringify({
        channel,
        reason: 'priority_buffer_overflow',
        scope: 'priority_topic',
        droppedCaptures: 10,
        symbols,
      }),
    )
    return {
      topic: priorityTopic,
      partition,
      offset,
      timestampMs: receivedAtMs,
      value: JSON.stringify({
        version: 1,
        provider: 'webull',
        feed: 'nasdaq_basic',
        captureId: `ce8cfeb4-538f-42bd-b2bf-${String(partition).padStart(4, '0')}${offset.padStart(8, '0')}`,
        receivedAt: new Date(receivedAtMs).toISOString(),
        source: { type: 'collector', operation: 'gap' },
        payloadBase64: body.toString('base64'),
        payloadSha256: createHash('sha256').update(body).digest('hex'),
      }),
    }
  }

  // Partition 0 ("bars") carries all priority bar batches and the single bar overflow gap.
  // Pre-overflow multi-symbol bar batch is rejected by the bar overflow gap, and a post-recovery AAPL bar
  // stays eligible even while MQTT partitions 4 and 1 drain in arbitrary order.
  let state = emptyStreamingProjection('multi-partition-priority', undefined, priorityTopic)
  state = incorporateMarketRecord(
    state,
    {
      ...record('0', payloadBar.close, end + 1000, { topic: priorityTopic, symbols: ['AAPL', 'SPY'] }),
      partition: 0,
    },
    priorityUniverse,
    end + 1100,
  )
  state = incorporateMarketRecord(
    state,
    makePartitionOverflowGap(0, '1', 'bars', ['AAPL', 'SPY'], end + 1200),
    priorityUniverse,
    end + 1200,
  )
  expect(selectWebullBars(state.webull, ['AAPL', 'SPY'], end, end + 3000)).toEqual([])
  state = incorporateMarketRecord(
    state,
    {
      ...record('2', '101.25', end + 1300, { topic: priorityTopic, symbols: ['AAPL'] }),
      partition: 0,
    },
    priorityUniverse,
    end + 1400,
  )
  expect(selectWebullBars(state.webull, ['AAPL', 'SPY'], end, end + 3000).map((bar) => bar.value.symbol)).toEqual([
    'AAPL',
  ])

  // Partition 4 (SPY) drains completely before partition 1 (AAPL) arrives.
  // Because each symbol receives its own ordered overflow gap on its own partition,
  // neither symbol escapes pre-overflow rejection and SPY post-overflow ticks are not rejected by AAPL's later gap.
  state = incorporateMarketRecord(
    state,
    {
      ...makeMqttRecord({
        offset: '0',
        captureId: 'd1000000-0000-4000-8000-000000000001',
        topic: 'tick',
        symbol: 'SPY',
        providerMessageAtMs: observedAtMs - 3_000,
        receivedAtMs: observedAtMs - 2_950,
        session: 'RTH',
        price: '500.00',
      }),
      topic: priorityTopic,
      partition: 4,
    },
    priorityUniverse,
    observedAtMs - 2_900,
  )
  state = incorporateMarketRecord(
    state,
    makePartitionOverflowGap(4, '1', 'mqtt', ['SPY'], observedAtMs - 2_500),
    priorityUniverse,
    observedAtMs - 2_500,
  )
  state = incorporateMarketRecord(
    state,
    {
      ...makeMqttRecord({
        offset: '2',
        captureId: 'd1000000-0000-4000-8000-000000000002',
        topic: 'tick',
        symbol: 'SPY',
        providerMessageAtMs: observedAtMs - 1_500,
        receivedAtMs: observedAtMs - 1_450,
        session: 'RTH',
        price: '501.25',
      }),
      topic: priorityTopic,
      partition: 4,
    },
    priorityUniverse,
    observedAtMs - 1_400,
  )

  // Now partition 1 (AAPL) arrives later with pre-overflow tick followed by AAPL's own partition-local overflow gap.
  state = incorporateMarketRecord(
    state,
    {
      ...makeMqttRecord({
        offset: '0',
        captureId: 'd2000000-0000-4000-8000-000000000001',
        topic: 'tick',
        symbol: 'AAPL',
        providerMessageAtMs: observedAtMs - 3_000,
        receivedAtMs: observedAtMs - 2_950,
        session: 'RTH',
        price: '200.00',
      }),
      topic: priorityTopic,
      partition: 1,
    },
    priorityUniverse,
    observedAtMs - 1_200,
  )
  state = incorporateMarketRecord(
    state,
    makePartitionOverflowGap(1, '1', 'mqtt', ['AAPL'], observedAtMs - 1_100),
    priorityUniverse,
    observedAtMs - 1_100,
  )

  // AAPL's pre-overflow tick is rejected by AAPL's gap, while SPY's post-overflow tick remains eligible.
  const midSelection = selectWebullMqtt(state.webull, ['AAPL', 'SPY'], mqttQuery)
  expect(midSelection.ticks.map((entry) => [entry.value.symbol, entry.value.price])).toEqual([['SPY', '501.25']])

  // Post-overflow AAPL tick on partition 1 becomes eligible immediately.
  state = incorporateMarketRecord(
    state,
    {
      ...makeMqttRecord({
        offset: '2',
        captureId: 'd2000000-0000-4000-8000-000000000002',
        topic: 'tick',
        symbol: 'AAPL',
        providerMessageAtMs: observedAtMs - 900,
        receivedAtMs: observedAtMs - 850,
        session: 'RTH',
        price: '201.50',
      }),
      topic: priorityTopic,
      partition: 1,
    },
    priorityUniverse,
    observedAtMs - 800,
  )
  const finalSelection = selectWebullMqtt(state.webull, ['AAPL', 'SPY'], mqttQuery)
  expect(finalSelection.ticks.map((entry) => [entry.value.symbol, entry.value.price])).toEqual([
    ['AAPL', '201.50'],
    ['SPY', '501.25'],
  ])
  expect(selectWebullBars(state.webull, ['AAPL', 'SPY'], end, end + 3000).map((bar) => bar.value.symbol)).toEqual([
    'AAPL',
  ])
})
