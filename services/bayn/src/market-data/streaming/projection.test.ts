import { withProviderSessions } from '../../testing/market-calendar-fixture'
import { jevStalePricingSymbols } from '../../jev/trading-signals'
import { replayHistoricalMarketArrivals } from './historical'
import { featureAvailabilityMeasurement, projectionCoverageMeasurements } from './telemetry'
import { reproduceStreamingSnapshot } from './replay'
import { persistIntradayRecordRows } from '../intraday/verification'
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { Result, Schema } from 'effect'
import fc from 'fast-check'

import { constructStreamingSnapshot, inspectStreamingPricingQuote } from './snapshot'
import { compactStreamingProjection } from './query-cut'
import { hasObservedEntryFeature, selectStreamingInputs } from './inputs'
import { KafkaBootstrapTimestampPolicy } from './bootstrap'
import type { KafkaProjectionCut } from './kafka'
import { IntradaySnapshotPurpose, type IntradayQuote, type IntradaySnapshotQuery } from '../intraday/model'
import { sha256, canonicalHashV1Result } from '../../hash'
import { checkProperty } from '../../testing/property-test-support'
import {
  captureKafkaTransport,
  OriginalKafkaTransportSchema,
  restoreKafkaTransportTimestamp,
} from './transport-evidence'
import { decodeRollingMarketFeature, featureBarContentHash } from '../features/contract'
import {
  decodeRawMarketRecord,
  RawMarketEventKind,
  utf8KafkaRecordSha256,
  type KafkaMarketRecord,
  type StreamingUniverse,
} from './raw-events'
import { decodeKafkaTransportValue } from './kafka'
import { intradayInstantNanos } from '../intraday/time'
import {
  emptyStreamingProjection,
  incorporateMarketRecord,
  incorporateRecordedMarketValue,
  incorporateSimulatedMarketRecord,
  incorporateSimulatedMarketRecordWithQuote,
  observedBarsAt,
  observedQuoteAt,
  type ObservedMarketValue,
} from './projection'

const fixture: unknown = JSON.parse(
  readFileSync(new URL('../features/fixtures/observed-price-window-v1.json', import.meta.url), 'utf8'),
)
const feature = Result.getOrThrow(decodeRollingMarketFeature(fixture))
const start = feature.material.windowStartMs
const end = feature.material.windowEndMs
const universe: StreamingUniverse = {
  universeId: feature.material.universeId,
  universeSymbolHash: feature.material.universeSymbolHash,
  symbols: ['AAPL'],
  topics: {
    bars: 'torghut.bars.1m.v1',
    quotes: 'torghut.quotes.v1',
    trades: 'torghut.trades.v1',
    features: 'torghut.market-features.v1',
  },
}
const rawRecord = (
  channel: 'bars' | 'quotes' | 'trades',
  offset: number,
  at: number,
  payload: object,
  symbol = 'AAPL',
): KafkaMarketRecord => ({
  topic: universe.topics[channel],
  partition: 0,
  offset: String(offset),
  value: JSON.stringify({
    provider: 'alpaca',
    feed: 'iex',
    delayClass: 'real_time_exchange_only',
    marketSession: 'regular',
    channel,
    symbol,
    eventTs: new Date(at).toISOString(),
    ingestTs: new Date(channel === 'bars' ? at + 61_000 : at).toISOString(),
    version: 2,
    isFinal: true,
    payload: { ...payload, t: new Date(at).toISOString() },
  }),
})
const barRecord = (index: number) =>
  rawRecord('bars', index, start + index * 60_000, {
    o: 100 + index,
    h: 102 + index,
    l: 99 + index,
    c: 101 + index,
    v: 10.25,
    vw: 100.5 + index,
    n: 2,
  })
const quote = rawRecord('quotes', 1, end + 2000, { bp: 130, ap: 131, bs: 100, as: 100 })
const trade = rawRecord('trades', 1, end + 2000, { p: 130, s: 100 })
const featureRecord: KafkaMarketRecord = {
  topic: universe.topics.features,
  partition: 0,
  offset: '0',
  value: JSON.stringify(feature),
}
const incorporate = (records: readonly KafkaMarketRecord[], available = end + 3000) =>
  records.reduce(
    (state, record) => incorporateMarketRecord(state, record, universe, available),
    emptyStreamingProjection('test-epoch'),
  )
const raw = () => [...Array.from({ length: 30 }, (_, index) => barRecord(index)), quote, trade]
const select = (state: ReturnType<typeof incorporate>, at = end + 3000) =>
  selectStreamingInputs(state, { ...query, observedAt: new Date(at).toISOString() })

describe('streaming raw and rolling feature projection', () => {
  test.each(['quotes', 'trades'] as const)(
    'conflicting redelivery of a retained older %s record blocks the cut',
    (channel) => {
      const payload = channel === 'quotes' ? { bp: 130, ap: 131, bs: 100, as: 100 } : { p: 130, s: 100 }
      const original = rawRecord(channel, 10, end + 2000, payload)
      const newer = rawRecord(channel, 11, end + 2500, payload)
      const state = incorporate([...raw(), featureRecord, original, newer])
      expect(Result.isSuccess(select(state))).toBe(true)
      expect(incorporateMarketRecord(state, original, universe, end + 4000)).toBe(state)
      const conflict = incorporateMarketRecord(
        state,
        rawRecord(channel, 10, end + 2000, { ...payload, ...(channel === 'quotes' ? { ap: 132 } : { p: 131 }) }),
        universe,
        end + 4000,
      )
      expect(conflict.rejections.get(`${universe.topics[channel]}:0`)?.at(-1)?.reason).toBe(
        'conflicting-immutable-record',
      )
      expect(Result.isFailure(select(conflict, end + 4000))).toBe(true)
      expect(conflict.quoteHistory).toBe(state.quoteHistory)
      expect(conflict.tradeHistory).toBe(state.tradeHistory)
      expect(conflict.sequence).toBe(state.sequence)
      expect(state.rejections.size).toBe(0)
    },
  )

  test.each(['quotes', 'trades'] as const)(
    'immutable %s conflict checks stop at the retained history boundary',
    (channel) => {
      const payload = channel === 'quotes' ? { bp: 130, ap: 131, bs: 100, as: 100 } : { p: 130, s: 100 }
      const records = Array.from({ length: 513 }, (_, offset) =>
        rawRecord(channel, offset, end + 2000 + offset, payload),
      )
      const state = incorporate(records)
      const history = (channel === 'quotes' ? state.quoteHistory : state.tradeHistory).get('AAPL')
      expect(history).toHaveLength(512)
      expect(history?.[0]?.value.sourceOffset).toBe('1')
      const changed = (offset: number) =>
        rawRecord(channel, offset, end + 2000 + offset, {
          ...payload,
          ...(channel === 'quotes' ? { ap: 132 } : { p: 131 }),
        })
      // An evicted coordinate has no retained bytes to compare. Do not invent a conflict.
      expect(incorporateMarketRecord(state, changed(0), universe, end + 4000)).toBe(state)
      const retained = incorporateMarketRecord(state, changed(1), universe, end + 4000)
      expect(retained.rejections.get(`${universe.topics[channel]}:0`)?.at(-1)?.reason).toBe(
        'conflicting-immutable-record',
      )
      // The same numeric offset in another partition is a distinct transport coordinate.
      const otherPartition = incorporateMarketRecord(state, { ...changed(1), partition: 1 }, universe, end + 4000)
      expect(otherPartition.rejections.size).toBe(0)
      expect(otherPartition.offsets.get(`${universe.topics[channel]}:1`)).toBe('1')
      const advancedPartition = incorporateMarketRecord(
        otherPartition,
        { ...changed(20), partition: 1 },
        universe,
        end + 4000,
      )
      expect(advancedPartition.offsets.get(`${universe.topics[channel]}:1`)).toBe('20')
      // This now enters the older-offset branch. Partition 0's retained offset 1
      // must not be mistaken for partition 1's already superseded event.
      expect(incorporateMarketRecord(advancedPartition, { ...changed(1), partition: 1 }, universe, end + 4000)).toBe(
        advancedPartition,
      )
      expect(state.rejections.size).toBe(0)
      expect((channel === 'quotes' ? retained.quoteHistory : retained.tradeHistory).get('AAPL')).toBe(history)
    },
  )

  test('other feature definitions neither reject nor authorize the selected observed-history contract', () => {
    const unrelated = {
      ...featureRecord,
      value: JSON.stringify({ material: { definitionId: 'research.unrelated-feature.v1' } }),
    }
    const unselected = incorporate([...raw(), unrelated])
    expect(unselected.rejections.size).toBe(0)
    expect(Result.isFailure(select(unselected))).toBe(true)
    const selected = incorporateMarketRecord(unselected, { ...featureRecord, offset: '1' }, universe, end + 3000)
    expect(selected.rejections.size).toBe(0)
    expect(Result.getOrThrow(select(selected)).featureReceipts[0]?.value.featureId).toBe(feature.featureId)
  })

  test('a malformed selected feature definition still rejects the whole cut', () => {
    const malformed = {
      ...featureRecord,
      offset: '1',
      value: JSON.stringify({ material: { definitionId: feature.material.definitionId } }),
    }
    const state = incorporate([...raw(), featureRecord, malformed])
    expect(state.rejections.get(`${universe.topics.features}:0`)).toHaveLength(1)
    expect(Result.isFailure(constructStreamingSnapshot(cutFor(state), query))).toBe(true)
  })

  test.each([0, 511, 512, 513])(
    'property: quote history preserves bounded immutable cuts after %i updates',
    (priorCount) => {
      checkProperty(
        `quote-history-${priorCount}`,
        fc.property(
          fc.array(fc.integer({ min: 0, max: 8 }), { minLength: priorCount + 1, maxLength: priorCount + 1 }),
          (delays) => {
            const digest = (state: ReturnType<typeof incorporate>) =>
              sha256(JSON.stringify(state, (_key, value: unknown) => (value instanceof Map ? [...value] : value)))
            let state = emptyStreamingProjection('quote-history-property')
            const retained = [{ state, hash: digest(state) }]
            const accepted: ObservedMarketValue<IntradayQuote>[] = []
            let latestRecord = quote
            for (const [index, delay] of delays.entries()) {
              const previousHistory = state.quoteHistory.get('AAPL')
              if (previousHistory !== undefined) Object.freeze(previousHistory)
              const record = rawRecord('quotes', index, end + 2000 + Math.floor(index / 2), {
                bp: 130,
                ap: 131 + index / 1000,
                bs: 100,
                as: 100,
              })
              const decoded = Result.getOrThrow(decodeRawMarketRecord(record, universe))
              if (decoded.kind !== RawMarketEventKind.Quote) throw new Error('expected quote fixture')
              const availableAtMs = end + 3000 + delay
              accepted.push({
                value: decoded.value,
                availableAtMs,
                sequence: index + 1,
                recordHash: sha256(record.value),
              })
              state = incorporateMarketRecord(state, record, universe, availableAtMs)
              latestRecord = record
              if ([1, 511, 512, 513].includes(index + 1)) retained.push({ state, hash: digest(state) })
            }
            const expected = accepted.slice(Math.max(0, accepted.length - 512))
            const discarded = accepted.slice(0, Math.max(0, accepted.length - 512))
            const minimumObservationMs = Math.max(0, ...discarded.map((entry) => entry.availableAtMs))
            expect(state.quoteHistory.get('AAPL')).toEqual(expected)
            expect(state.quotes.get('AAPL')).toEqual(accepted.at(-1))
            expect(state.sequence).toBe(priorCount + 1)
            expect(state.offsets.get(`${universe.topics.quotes}:0`)).toBe(String(priorCount))
            expect(state.minimumObservationMs).toBe(minimumObservationMs)
            expect(state.minimumQuoteObservationMs.get('AAPL')).toBe(
              discarded.length === 0 ? undefined : minimumObservationMs,
            )
            const at = end + 3004
            expect(observedQuoteAt(state, 'AAPL', at)).toEqual(
              expected.filter((entry) => entry.availableAtMs <= at).at(-1),
            )
            expect(observedQuoteAt(state, 'AAPL', end + 3008)).toEqual(accepted.at(-1))

            const history = state.quoteHistory.get('AAPL')
            if (history === undefined) throw new Error('missing accepted quote history')
            const first = history[0]
            if (first === undefined) throw new Error('missing first retained quote')
            const source = {
              topic: first.value.sourceTopic,
              partition: first.value.sourcePartition,
              offset: first.value.sourceOffset,
              availableAtMs: first.availableAtMs,
            }
            expect(observedQuoteAt(state, 'AAPL', end + 5000, source)).toEqual(first)
            expect(observedQuoteAt(state, 'AAPL', first.availableAtMs - 1, source)).toBeUndefined()
            for (const mismatched of [
              { ...source, topic: 'other.quote.topic' },
              { ...source, partition: source.partition + 1 },
              { ...source, offset: String(BigInt(source.offset) + 1_000_000n) },
              { ...source, availableAtMs: source.availableAtMs + 1 },
            ])
              expect(observedQuoteAt(state, 'AAPL', end + 5000, mismatched)).toBeUndefined()
            Object.freeze(history)
            const duplicate = incorporateMarketRecord(state, latestRecord, universe, end + 4000)
            expect(duplicate).toBe(state)
            const conflict = incorporateMarketRecord(
              state,
              { ...latestRecord, value: `${latestRecord.value} ` },
              universe,
              end + 4000,
            )
            expect(conflict.rejections.get(`${universe.topics.quotes}:0`)).toEqual([
              { availableAtMs: end + 4000, offset: String(priorCount), reason: 'conflicting-immutable-record' },
            ])
            const lateRecord = rawRecord('quotes', priorCount + 1, end + 1000, { bp: 1, ap: 2, bs: 1, as: 1 })
            const late = incorporateMarketRecord(state, lateRecord, universe, end + 4000)
            expect(late.sequence).toBe(priorCount + 2)
            expect(late.offsets.get(`${universe.topics.quotes}:0`)).toBe(String(priorCount + 1))
            const rejected = incorporateMarketRecord(
              late,
              { ...lateRecord, offset: String(priorCount + 2), value: '{' },
              universe,
              end + 4001,
            )
            expect(rejected.sequence).toBe(priorCount + 3)
            expect(rejected.rejections.get(`${universe.topics.quotes}:0`)).toEqual([
              { availableAtMs: end + 4001, offset: String(priorCount + 2), reason: 'schema' },
            ])
            for (const unchanged of [conflict, late, rejected]) {
              expect(unchanged.quoteHistory).toBe(state.quoteHistory)
              expect(unchanged.quotes).toBe(state.quotes)
              expect(unchanged.minimumObservationMs).toBe(state.minimumObservationMs)
              expect(unchanged.minimumQuoteObservationMs).toBe(state.minimumQuoteObservationMs)
            }
            for (const previous of retained) expect(digest(previous.state)).toBe(previous.hash)
          },
        ),
        10,
      )
    },
  )

  test.each([
    'valid',
    'missing',
    'late',
    'nan',
    'positive-infinity',
    'negative-infinity',
    'negative-zero',
    'fraction',
    'unsafe',
  ] as const)('original transport round-trip preserves quote and feature decisions (%s)', (mode) => {
    for (const record of [quote, featureRecord]) {
      const producerTime = record.topic === universe.topics.features ? feature.computedAtMs : end + 2000
      const timestampMs = {
        valid: producerTime,
        missing: undefined,
        late: producerTime + 5001,
        nan: NaN,
        'positive-infinity': Infinity,
        'negative-infinity': -Infinity,
        'negative-zero': -0,
        fraction: producerTime + 0.5,
        unsafe: Number.MAX_SAFE_INTEGER + 1,
      }[mode]
      const initial = emptyStreamingProjection('transport-clock')
      const observed = incorporateMarketRecord(
        initial,
        { ...record, ...(timestampMs === undefined ? {} : { timestampMs }) },
        universe,
        end + 3000,
      )
      const transport = Result.getOrThrow(
        Schema.decodeUnknownResult(Schema.fromJsonString(OriginalKafkaTransportSchema))(
          JSON.stringify(captureKafkaTransport(timestampMs)),
        ),
      )
      const restoredTimestamp = restoreKafkaTransportTimestamp(transport)
      const replayed = incorporateMarketRecord(
        initial,
        {
          ...record,
          value: Buffer.from(record.value, 'utf8').toString('utf8'),
          ...(restoredTimestamp === undefined ? {} : { timestampMs: restoredTimestamp }),
        },
        universe,
        end + 3000,
      )
      expect(replayed).toEqual(observed)
      expect(replayed.rejections.size).toBe(mode === 'valid' || mode === 'missing' ? 0 : 1)
      expect(incorporateMarketRecord(initial, record, universe, end + 3000).rejections.size).toBe(0)
    }
  })
  test('very late accepted features retain arrival evidence even when newer windows fill join history', () => {
    const receivedAtMs = end + 65 * 60_000
    let state = emptyStreamingProjection('late-feature-epoch')
    for (let index = 1; index <= 64; index++) {
      const shiftMs = index * 60_000
      const material = {
        ...feature.material,
        windowStartMs: start + shiftMs,
        windowEndMs: end + shiftMs,
        inputs: feature.material.inputs.map((input) => ({
          ...input,
          eventTimeNanos: String(BigInt(input.eventTimeNanos) + BigInt(shiftMs) * 1_000_000n),
          ingestionTimeNanos: String(BigInt(input.ingestionTimeNanos) + BigInt(shiftMs) * 1_000_000n),
        })),
      }
      state = incorporateMarketRecord(
        state,
        {
          ...featureRecord,
          offset: String(index),
          value: JSON.stringify({
            ...feature,
            material,
            featureId: Result.getOrThrow(canonicalHashV1Result(material)),
            computedAtMs: feature.computedAtMs + shiftMs,
          }),
        },
        universe,
        receivedAtMs,
      )
    }
    expect(state.features.get('AAPL')).toHaveLength(64)
    const late = incorporateMarketRecord(state, { ...featureRecord, offset: '65' }, universe, receivedAtMs)
    expect(late.features.get('AAPL')).toHaveLength(64)
    expect(late.features.get('AAPL')?.some((entry) => entry.value.featureId === feature.featureId)).toBe(false)
    expect(late.featureArrival?.value.featureId).toBe(feature.featureId)
    if (late.featureArrival === null) throw new Error('late arrival measurement was lost')
    expect(featureAvailabilityMeasurement(late.epoch, late.featureArrival).windowAvailabilityDelayMs).toBe(65 * 60_000)
  })

  test('arrival measurements preserve real computation time and distinguish pending raw joins', () => {
    const pending = incorporate([featureRecord], end + 5000)
    const pendingMeasurements = projectionCoverageMeasurements(pending, ['AAPL'], end + 5000)
    expect(pendingMeasurements.symbols[0]).toMatchObject({
      observedBars: 0,
      windowFeatures: 1,
      matchedFeatures: 0,
      unmatchedFeatures: 1,
    })
    const joined = incorporate([...raw(), featureRecord], end + 5000)
    const inputs = Result.getOrThrow(select(joined, end + 5000))
    const arrival = joined.featureArrival
    if (arrival === null) throw new Error('expected incorporated feature arrival')
    const { recordHash: _recordHash, ...receipt } = arrival
    expect(inputs.featureReceipts[0]).toEqual(receipt)
    expect(featureAvailabilityMeasurement(joined.epoch, arrival)).toMatchObject({
      computedAtMs: feature.computedAtMs,
      availableAtMs: end + 5000,
      windowAvailabilityDelayMs: 5000,
      consumerDelayMs: end + 5000 - feature.computedAtMs,
    })
    expect(projectionCoverageMeasurements(joined, ['AAPL'], end + 5000).symbols[0]).toMatchObject({
      observedBars: 30,
      matchedFeatures: 1,
      unmatchedFeatures: 0,
      quoteAgeMs: 3000,
      tradeAgeMs: 3000,
    })
  })

  test('joins the Kotlin feature only after its exact raw inputs are incorporated', () => {
    let state = incorporate([featureRecord, quote, trade])
    expect(Result.isFailure(select(state))).toBe(true)
    for (let index = 0; index < 30; index++)
      state = incorporateMarketRecord(state, barRecord(index), universe, end + 3000)
    const inputs = Result.getOrThrow(select(state))
    expect(inputs.featureReceipts[0]?.value.featureId).toBe(feature.featureId)
    expect(inputs.bars).toHaveLength(30)
    expect(inputs.quotes[0]?.askPrice).toBe(131)
  })

  test('feature receipt controls eligibility independently of computation time', () => {
    const state = incorporate([...raw(), featureRecord], end + 5000)
    expect(Result.isFailure(select(state, end + 4000))).toBe(true)
    expect(Result.isSuccess(select(state, end + 5000))).toBe(true)
  })

  test('raw-first and feature-first arrivals reach the same normalized inputs', () => {
    const first = Result.getOrThrow(select(incorporate([featureRecord, ...raw()])))
    const last = Result.getOrThrow(select(incorporate([...raw(), featureRecord])))
    expect(first.bars).toEqual(last.bars)
    expect(first.featureReceipts[0]?.value).toEqual(last.featureReceipts[0]?.value)
    expect(first.featureReceipts[0]?.sequence).not.toBe(last.featureReceipts[0]?.sequence)
  })

  test('correction invalidates the old feature until its replacement arrives, and retries cannot reverse it', () => {
    const initial = incorporate([...raw(), featureRecord])
    const correctedRecord = rawRecord('bars', 30, start, { o: 100.5, h: 102, l: 99, c: 101, v: 10.25, vw: 100.5, n: 2 })
    const decoded = Result.getOrThrow(decodeRawMarketRecord(correctedRecord, universe))
    expect(decoded.kind).toBe(RawMarketEventKind.Bar)
    if (decoded.kind !== RawMarketEventKind.Bar) throw new Error('expected bar')
    const inputs = feature.material.inputs.map((input, index) =>
      index === 0
        ? {
            ...input,
            sourceOffset: '30',
            contentHash: Result.getOrThrow(featureBarContentHash(decoded.value)),
          }
        : input,
    )
    const material = {
      ...feature.material,
      inputs,
      values: { ...feature.material.values, referencePriceMicros: '100500000' },
    }
    const replacement = { ...feature, material, featureId: Result.getOrThrow(canonicalHashV1Result(material)) }
    const corrected = incorporateMarketRecord(initial, correctedRecord, universe, end + 4000)
    expect(Result.getOrThrow(select(corrected, end + 3000)).featureReceipts[0]?.value.featureId).toBe(feature.featureId)
    const previousCut = Result.getOrThrow(constructStreamingSnapshot(cutFor(corrected), query))
    expect(previousCut.bars.find((bar) => Date.parse(bar.eventAt) === start)?.open).toBe(100)
    expect(Result.isFailure(select(corrected, end + 4000))).toBe(true)
    const replaced = incorporateMarketRecord(
      corrected,
      { ...featureRecord, offset: '1', value: JSON.stringify(replacement) },
      universe,
      end + 5000,
    )
    expect(Result.getOrThrow(select(replaced, end + 5000)).featureReceipts[0]?.value.featureId).toBe(
      replacement.featureId,
    )
    const retried = incorporateMarketRecord(replaced, { ...featureRecord, offset: '2' }, universe, end + 6000)
    expect(Result.getOrThrow(select(retried, end + 6000)).featureReceipts[0]?.value.featureId).toBe(
      replacement.featureId,
    )
    expect(Result.getOrThrow(select(initial)).featureReceipts[0]?.value.featureId).toBe(feature.featureId)
  })

  test('bounds bar revision history and rejects observations that need an evicted revision', () => {
    let state = incorporate([...raw(), featureRecord])
    for (let index = 0; index < 8; index++) {
      const correction = rawRecord('bars', 30 + index, start, {
        o: 100.5,
        h: 102,
        l: 99,
        c: 101,
        v: 10.25,
        vw: 100.5,
        n: 2,
      })
      state = incorporateMarketRecord(state, correction, universe, end + 4000 + index)
    }
    expect(state.bars.get('AAPL')).toHaveLength(33)
    expect(state.minimumObservationMs).toBe(end + 4004)
    expect(Result.isFailure(select(state, end + 3000))).toBe(true)
    expect(Result.isFailure(constructStreamingSnapshot(cutFor(state), query))).toBe(true)
  })

  test('mixed recorded timestamp precision shares one bounded minute revision history', () => {
    const parsed = Result.getOrThrow(decodeRawMarketRecord(barRecord(0), universe))
    if (parsed.kind !== RawMarketEventKind.Bar) throw new Error('Expected a bar fixture')
    let state = emptyStreamingProjection('mixed-precision')
    for (let index = 0; index < 8; index++)
      state = incorporateRecordedMarketValue(
        state,
        {
          ...parsed.value,
          eventAt: index % 2 === 0 ? new Date(start).toISOString() : parsed.value.eventAt,
          sourceOffset: String(index),
        },
        universe,
        end + index,
      )
    expect(state.bars.get('AAPL')?.map((entry) => entry.value.sourceOffset)).toEqual(['7', '6', '5', '4'])
    expect(state.minimumObservationMs).toBe(end + 4)
    expect(state.rejections.size).toBe(0)
  })

  test('duplicates preserve the original receipt and conflicting immutable payloads block the cut', () => {
    const initial = incorporate([...raw(), featureRecord])
    const duplicate = incorporateMarketRecord(initial, { ...featureRecord, offset: '1' }, universe, end + 4000)
    expect(Result.getOrThrow(select(duplicate, end + 4000)).featureReceipts[0]?.availableAtMs).toBe(end + 3000)
    const conflict = incorporateMarketRecord(
      initial,
      { ...quote, value: quote.value.replace('"ap":131', '"ap":132') },
      universe,
      end + 4000,
    )
    expect(Result.isFailure(select(conflict, end + 4000))).toBe(true)
  })

  test('a missing minute, mixed feed, or malformed source coordinate cannot provide a snapshot', () => {
    expect(
      Result.isFailure(
        select(
          incorporate([
            ...raw().filter((record) => record.topic !== universe.topics.bars || record.offset !== '10'),
            featureRecord,
          ]),
        ),
      ),
    ).toBe(true)
    const mixed = { ...quote, value: quote.value.replace('"iex"', '"sip"') }
    expect(
      Result.isFailure(select(incorporate([...raw().filter((record) => record !== quote), mixed, featureRecord]))),
    ).toBe(true)
    const invalid = incorporateMarketRecord(
      emptyStreamingProjection('invalid'),
      { ...quote, offset: 'bad' },
      universe,
      end + 3000,
    )
    expect(invalid.rejections.size).toBe(1)
    expect(invalid.offsets.size).toBe(0)
  })

  test('raw channels preserve timestamp equality across precision and reject invalid matching timestamps', () => {
    for (const record of [barRecord(0), quote, trade]) {
      const envelope = JSON.parse(record.value)
      const decoded = Result.getOrThrow(decodeRawMarketRecord(record, universe))
      for (const t of [envelope.eventTs, envelope.eventTs.replace('.000Z', '.000000000Z')]) {
        const sameInstant = { ...envelope, payload: { ...envelope.payload, t } }
        expect(
          Result.getOrThrow(decodeRawMarketRecord({ ...record, value: JSON.stringify(sameInstant) }, universe)),
        ).toEqual(decoded)
      }
      for (const invalid of [
        'invalid',
        '2026-02-30T14:30:00.000Z',
        envelope.eventTs.replace('.000Z', '.0000000000Z'),
      ]) {
        for (const eventTs of [envelope.eventTs, invalid]) {
          const changed = { ...envelope, eventTs, payload: { ...envelope.payload, t: invalid } }
          expect(
            Result.isFailure(decodeRawMarketRecord({ ...record, value: JSON.stringify(changed) }, universe)),
          ).toBeTrue()
        }
      }
      const differentInstant = {
        ...envelope,
        payload: { ...envelope.payload, t: new Date(Date.parse(envelope.eventTs) + 1).toISOString() },
      }
      expect(
        Result.isFailure(decodeRawMarketRecord({ ...record, value: JSON.stringify(differentInstant) }, universe)),
      ).toBeTrue()
    }
  })

  test('validates off-session payloads before ignoring their market data', () => {
    for (const session of ['pre', 'post', 'overnight']) {
      for (const record of [barRecord(0), quote, trade]) {
        const outsideSession = {
          ...record,
          value: record.value.replace('"marketSession":"regular"', `"marketSession":"${session}"`),
        }
        expect(Result.getOrThrow(decodeRawMarketRecord(outsideSession, universe)).kind).toBe(RawMarketEventKind.Ignored)
        const malformed = {
          ...outsideSession,
          value: JSON.stringify({ ...JSON.parse(outsideSession.value), payload: null }),
        }
        expect(Result.isFailure(decodeRawMarketRecord(malformed, universe))).toBe(true)
      }
    }
    const state = incorporate([...raw(), featureRecord])
    const malformed = {
      ...quote,
      offset: '2',
      value: JSON.stringify({ ...JSON.parse(quote.value), marketSession: 'post', payload: null }),
    }
    expect(
      Result.isFailure(
        constructStreamingSnapshot(cutFor(incorporateMarketRecord(state, malformed, universe, end + 3000)), query),
      ),
    ).toBe(true)
  })

  test('rejects unknown raw-envelope versions before interpreting their payloads', () => {
    for (const version of [1, 3]) {
      const future = { ...quote, value: quote.value.replace('"version":2', `"version":${version}`) }
      expect(Result.isFailure(decodeRawMarketRecord(future, universe))).toBe(true)
      const state = incorporate([...raw().filter((record) => record !== quote), future, featureRecord])
      expect(Result.isFailure(select(state))).toBe(true)
    }
  })

  test('later corrections do not mutate an earlier persisted projection and raw retention is bounded', () => {
    const initial = incorporate([...raw(), featureRecord])
    let current = initial
    for (let index = 30; index < 390; index++)
      current = incorporateMarketRecord(current, barRecord(index), universe, start + (index + 2) * 60_000)
    const nextDayStart = start + 3 * 24 * 60 * 60_000
    for (let index = 0; index < 20; index++) {
      const at = nextDayStart + index * 60_000
      current = incorporateMarketRecord(
        current,
        rawRecord('bars', 390 + index, at, {
          o: 100 + index,
          h: 102 + index,
          l: 99 + index,
          c: 101 + index,
          v: 10.25,
          vw: 100.5 + index,
          n: 2,
        }),
        universe,
        at + 120_000,
      )
    }
    expect(current.bars.get('AAPL')).toHaveLength(391)
    expect(Result.isSuccess(select(initial))).toBe(true)
  })
})

const calendarMaterial = withProviderSessions({
  schemaVersion: 'bayn.alpaca-market-calendar-observation.v2' as const,
  source: 'alpaca-v2-calendar' as const,
  requestedRange: { start: '2026-09-11', end: '2026-09-11' },
  timeZone: 'UTC' as const,
  sessions: [{ date: '2026-09-11', openAt: '2026-09-11T13:30:00.000Z', closeAt: '2026-09-11T20:00:00.000Z' }],
})
const query: IntradaySnapshotQuery = {
  sessionDate: '2026-09-11',
  calendar: { ...calendarMaterial, normalizedResponseHash: Result.getOrThrow(canonicalHashV1Result(calendarMaterial)) },
  rangeStartAt: new Date(start).toISOString(),
  rangeEndAt: new Date(end).toISOString(),
  observedAt: new Date(end + 3000).toISOString(),
  universeId: universe.universeId,
  universeSymbolHash: universe.universeSymbolHash,
  universe: universe.symbols,
  symbols: universe.symbols,
  feed: 'iex',
  delayClass: 'real_time_exchange_only',
  sourceTopics: { bars: universe.topics.bars, quotes: universe.topics.quotes, trades: universe.topics.trades },
  maximumQuoteAgeMs: 2000,
  minimumWatermarkLagMs: 2000,
}
const cutFor = (projection: ReturnType<typeof incorporate>): KafkaProjectionCut => {
  const positions = Object.values(universe.topics)
    .sort()
    .map((topic) => ({
      topic,
      partition: 0,
      offset: String(BigInt(projection.offsets.get(`${topic}:0`) ?? '-1') + 1n),
    }))
  return {
    projection,
    positions,
    bootstrap: {
      schemaVersion: 'bayn.kafka-bootstrap.v1',
      epoch: projection.epoch,
      observedAtMs: end + 1000,
      lowerTimestampMs: start - 5000,
      timestampPolicy: KafkaBootstrapTimestampPolicy.ProducerClock,
      partitions: positions.map((position) => ({
        topic: position.topic,
        partition: position.partition,
        logStartOffset: '0',
        startOffset: '0',
        endOffset: position.offset,
      })),
    },
  }
}
describe('verified streaming decision snapshot', () => {
  test('only a decoded unrelated quote rejection is skipped throughout liquidation pricing and replay', () => {
    const symbols = ['AAPL', 'MSFT']
    const multiple = { ...universe, symbols, universeSymbolHash: sha256(symbols.join(',')) }
    const liquidation = {
      ...query,
      universe: symbols,
      universeSymbolHash: multiple.universeSymbolHash,
      purpose: IntradaySnapshotPurpose.Liquidation,
    }
    const initial = incorporateMarketRecord(emptyStreamingProjection('test-epoch'), quote, multiple, end + 2000)
    const futureQuote = (symbol: string, offset: number, payloadSymbol = symbol) =>
      rawRecord('quotes', offset, end + 10_000, { S: payloadSymbol, bp: 230, ap: 231, bs: 100, as: 100 }, symbol)
    const state = incorporateMarketRecord(initial, futureQuote('MSFT', 2), multiple, end + 2500)
    const cut = cutFor(state)
    const stale = { ...liquidation, observedAt: new Date(end + 5000).toISOString() }
    expect(inspectStreamingPricingQuote(cut, stale, 60_000)).toMatchObject({
      _tag: 'TransientStaleQuote',
      symbol: 'AAPL',
    })
    expect(inspectStreamingPricingQuote(cut, liquidation, 60_000)).toEqual({ _tag: 'LoadSnapshot' })
    const snapshot = Result.getOrThrow(constructStreamingSnapshot(cut, liquidation))
    expect(Object.keys(snapshot.latestQuotes)).toEqual(['AAPL'])
    const projection = Result.getOrThrow(compactStreamingProjection(cut, liquidation))
    expect(Result.getOrThrow(constructStreamingSnapshot({ ...cut, projection }, liquidation))).toEqual(snapshot)
    expect(
      Result.getOrThrow(
        reproduceStreamingSnapshot(snapshot.manifest, Result.getOrThrow(persistIntradayRecordRows(snapshot))),
      ),
    ).toEqual(snapshot)
    for (const request of [
      { ...liquidation, symbols },
      { ...liquidation, purpose: IntradaySnapshotPurpose.EntryPricing },
    ]) {
      expect(constructStreamingSnapshot(cut, request)).toMatchObject({ _tag: 'Failure', failure: { reason: 'rows' } })
    }
    for (const record of [
      futureQuote('AAPL', 3),
      { ...futureQuote('MSFT', 3), value: '{' },
      futureQuote('MSFT', 3, 'AAPL'),
    ]) {
      const blocked = cutFor(incorporateMarketRecord(state, record, multiple, end + 2600))
      expect(inspectStreamingPricingQuote(blocked, stale, 60_000)).toEqual({ _tag: 'LoadSnapshot' })
      expect(constructStreamingSnapshot(blocked, liquidation)).toMatchObject({
        _tag: 'Failure',
        failure: { reason: 'rows' },
      })
    }
  })

  test('batch pricing identifies the oldest transient quote only when every peer is observable and valid', () => {
    const symbols = ['AAPL', 'MSFT']
    const multiple = { ...universe, symbols, universeSymbolHash: sha256(symbols.join(',')) }
    const liquidation = {
      ...query,
      symbols,
      universe: symbols,
      universeSymbolHash: multiple.universeSymbolHash,
      observedAt: new Date(end + 6000).toISOString(),
      purpose: IntradaySnapshotPurpose.Liquidation,
    }
    const aapl = incorporateMarketRecord(emptyStreamingProjection('test-epoch'), quote, multiple, end + 2000)
    const inspect = (at: number, bp = 230, bs = 100) => {
      const peer = rawRecord('quotes', 2, end + at, { bp, ap: 231, bs, as: 100 }, 'MSFT')
      const cut = cutFor(incorporateMarketRecord(aapl, peer, multiple, end + 5500))
      return inspectStreamingPricingQuote(cut, liquidation, 60_000)
    }
    expect(inspect(1000)).toMatchObject({ _tag: 'TransientStaleQuote', symbol: 'MSFT', quoteAgeMs: 5000 })
    expect(inspect(3000)).toMatchObject({ _tag: 'TransientStaleQuote', symbol: 'AAPL', quoteAgeMs: 4000 })
    expect(inspect(-54_000)).toEqual({ _tag: 'LoadSnapshot' })
    expect(inspect(5000, 232)).toEqual({ _tag: 'LoadSnapshot' })
    expect(inspect(5000, 0, 0)).toEqual({ _tag: 'LoadSnapshot' })
    expect(inspect(6001)).toEqual({ _tag: 'LoadSnapshot' })
  })

  test('unheld symbol quote eviction does not invalidate a retained held-symbol liquidation quote', () => {
    const symbols = ['AAPL', 'MSFT']
    const multiple = { ...universe, symbols, universeSymbolHash: sha256(symbols.join(',')) }
    let state = incorporateMarketRecord(emptyStreamingProjection('test-epoch'), quote, multiple, end + 2000)
    state = incorporateMarketRecord(
      state,
      rawRecord('quotes', 2, end + 2000, { bp: 230, ap: 231, bs: 100, as: 100 }, 'MSFT'),
      multiple,
      end + 2000,
    )
    const liquidation = {
      ...query,
      universe: symbols,
      universeSymbolHash: multiple.universeSymbolHash,
      purpose: IntradaySnapshotPurpose.Liquidation,
    }
    expect(Result.isSuccess(constructStreamingSnapshot(cutFor(state), { ...liquidation, symbols }))).toBe(true)
    for (let index = 0; index < 514; index++) {
      state = incorporateMarketRecord(
        state,
        rawRecord('quotes', 1000 + index, end + 2001 + index, { bp: 230, ap: 231, bs: 100, as: 100 }, 'MSFT'),
        multiple,
        end + 4000 + index,
      )
    }
    const snapshot = Result.getOrThrow(constructStreamingSnapshot(cutFor(state), liquidation))
    expect(snapshot.latestQuotes['AAPL']?.eventAt).toBe('2026-09-11T14:00:02.000000000Z')
    expect(
      Result.getOrThrow(
        reproduceStreamingSnapshot(snapshot.manifest, Result.getOrThrow(persistIntradayRecordRows(snapshot))),
      ),
    ).toEqual(snapshot)
    expect(Result.isFailure(constructStreamingSnapshot(cutFor(state), { ...liquidation, symbols }))).toBe(true)
  })

  test.each(['bars', 'trades'] as const)(
    'discarded valid %s history does not invalidate a retained liquidation quote',
    (channel) => {
      let state = incorporate([...raw(), featureRecord], end + 2000)
      for (let index = 0; index < 514; index++) {
        const record = rawRecord(
          channel,
          1000 + index,
          channel === 'bars' ? end - 60_000 : end + 2001 + index,
          channel === 'bars'
            ? { o: 129, h: 131, l: 128, c: 130 + index / 1000, v: 100, vw: 130, n: 1 }
            : { p: 130, s: 100 },
        )
        state = incorporateMarketRecord(state, record, universe, end + 4000 + index)
      }
      expect(state.minimumObservationMs).toBeGreaterThan(Date.parse(query.observedAt))
      const liquidation = { ...query, purpose: IntradaySnapshotPurpose.Liquidation }
      const snapshot = Result.getOrThrow(constructStreamingSnapshot(cutFor(state), liquidation))
      expect(snapshot.latestQuotes['AAPL']).toEqual(
        Result.getOrThrow(constructStreamingSnapshot(cutFor(incorporate([quote])), liquidation)).latestQuotes['AAPL'],
      )
      expect(
        Result.getOrThrow(
          reproduceStreamingSnapshot(snapshot.manifest, Result.getOrThrow(persistIntradayRecordRows(snapshot))),
        ),
      ).toEqual(snapshot)
      expect(Result.isFailure(constructStreamingSnapshot(cutFor(state), query))).toBe(true)
      for (let index = 0; index < 514; index++) {
        state = incorporateMarketRecord(
          state,
          rawRecord('quotes', 1000 + index, end + 2001 + index, { bp: 130, ap: 131, bs: 100, as: 100 }),
          universe,
          end + 4000 + index,
        )
      }
      expect(Result.isFailure(constructStreamingSnapshot(cutFor(state), liquidation))).toBe(true)
    },
  )

  test.each(['bars', 'trades', 'features'] as const)(
    'discarded %s rejections do not block liquidation, but discarded quote rejections do',
    (channel) => {
      let state = incorporate([...raw(), featureRecord], end + 2000)
      for (let index = 0; index < 257; index++) {
        state = incorporateMarketRecord(
          state,
          { topic: universe.topics[channel], partition: 0, offset: String(1000 + index), value: '{' },
          universe,
          end + 2500,
        )
      }
      const liquidation = { ...query, purpose: IntradaySnapshotPurpose.Liquidation }
      const snapshot = Result.getOrThrow(constructStreamingSnapshot(cutFor(state), liquidation))
      expect(
        Result.getOrThrow(
          reproduceStreamingSnapshot(snapshot.manifest, Result.getOrThrow(persistIntradayRecordRows(snapshot))),
        ),
      ).toEqual(snapshot)
      expect(Result.isFailure(constructStreamingSnapshot(cutFor(state), query))).toBe(true)
      expect(
        Result.isFailure(
          constructStreamingSnapshot(cutFor(state), { ...query, purpose: IntradaySnapshotPurpose.EntryPricing }),
        ),
      ).toBe(true)
      for (let index = 0; index < 257; index++) {
        state = incorporateMarketRecord(
          state,
          { topic: universe.topics.quotes, partition: 0, offset: String(1000 + index), value: '{' },
          universe,
          index === 0 ? end + 2500 : end + 4000,
        )
      }
      expect(
        state.rejections.get(`${universe.topics.quotes}:0`)?.every((entry) => entry.availableAtMs > end + 3000),
      ).toBe(true)
      expect(Result.isFailure(constructStreamingSnapshot(cutFor(state), liquidation))).toBe(true)
    },
  )

  test('liquidation reproduces a complete quote cut while entry history rebuilds', () => {
    const state = incorporate([rawRecord('quotes', 2, end + 2000, { bp: 130, ap: 131, bs: 100, as: 100 })])
    const cut = cutFor(state)
    const rebuilding = {
      ...cut,
      bootstrap: {
        ...cut.bootstrap,
        partitions: cut.bootstrap.partitions.map((partition) =>
          partition.topic === universe.topics.quotes ? partition : { ...partition, endOffset: '500' },
        ),
      },
    }
    const liquidation = { ...query, purpose: IntradaySnapshotPurpose.Liquidation }
    const snapshot = Result.getOrThrow(constructStreamingSnapshot(rebuilding, liquidation))
    const rows = Result.getOrThrow(persistIntradayRecordRows(snapshot))
    expect(Result.getOrThrow(reproduceStreamingSnapshot(snapshot.manifest, rows))).toEqual(snapshot)
    expect(Result.isFailure(constructStreamingSnapshot(rebuilding, query))).toBe(true)
    expect(
      Result.isFailure(
        constructStreamingSnapshot(rebuilding, {
          ...liquidation,
          purpose: IntradaySnapshotPurpose.EntryPricing,
        }),
      ),
    ).toBe(true)
    const incompleteQuotes = {
      ...rebuilding,
      positions: rebuilding.positions.map((position) => ({ ...position, offset: '0' })),
    }
    expect(Result.isFailure(constructStreamingSnapshot(incompleteQuotes, liquidation))).toBe(true)
    expect(
      Result.isFailure(
        constructStreamingSnapshot(
          {
            ...rebuilding,
            bootstrap: { ...rebuilding.bootstrap, epoch: 'old-assignment' },
          },
          liquidation,
        ),
      ),
    ).toBe(true)
    const rejectedHistory = {
      ...rebuilding,
      projection: incorporateMarketRecord(
        state,
        { topic: universe.topics.bars, partition: 0, offset: '0', value: '{' },
        universe,
        end + 2500,
      ),
    }
    const quoteOnly = Result.getOrThrow(constructStreamingSnapshot(rejectedHistory, liquidation))
    expect(
      Result.getOrThrow(
        reproduceStreamingSnapshot(quoteOnly.manifest, Result.getOrThrow(persistIntradayRecordRows(quoteOnly))),
      ),
    ).toEqual(quoteOnly)
    const rejectedQuote = {
      ...rebuilding,
      projection: incorporateMarketRecord(
        state,
        { topic: universe.topics.quotes, partition: 0, offset: '3', value: '{' },
        universe,
        end + 2500,
      ),
    }
    expect(Result.isFailure(constructStreamingSnapshot(rejectedQuote, liquidation))).toBe(true)
  })

  test('Dorvud latest REST samples retain event time and reproduce the immutable decision snapshot', () => {
    const fixture = Schema.decodeUnknownSync(Schema.Struct({ envelopes: Schema.Array(Schema.Unknown) }))(
      JSON.parse(readFileSync(new URL('../../../../dorvud/fixtures/alpaca-latest-v1.json', import.meta.url), 'utf8')),
    )
    const records = fixture.envelopes.flatMap((value): KafkaMarketRecord[] => {
      const sample = Schema.decodeUnknownSync(
        Schema.Struct({ symbol: Schema.String, channel: Schema.Literals(['quotes', 'trades']) }),
      )(value)
      return sample.symbol === 'AAPL'
        ? [
            {
              topic: universe.topics[sample.channel],
              partition: 0,
              offset: '1',
              timestampMs: end + 3000,
              value: JSON.stringify(value),
            },
          ]
        : []
    })
    const bars = Array.from({ length: 30 }, (_, index) => barRecord(index))
    const state = incorporate([...bars, ...records, featureRecord])
    const snapshot = Result.getOrThrow(constructStreamingSnapshot(cutFor(state), query))
    expect(snapshot.latestQuotes['AAPL']?.eventAt).toBe('2026-09-11T14:00:02.123456789Z')
    const rows = Result.getOrThrow(persistIntradayRecordRows(snapshot))
    expect(Result.getOrThrow(reproduceStreamingSnapshot(snapshot.manifest, rows))).toEqual(snapshot)
    expect(
      snapshot.manifest.streaming.records.filter((record) =>
        [universe.topics.quotes, universe.topics.trades].includes(record.sourceTopic),
      ),
    ).toHaveLength(2)
    for (const missing of ['quotes', 'trades'] as const) {
      const incomplete = incorporate([
        ...bars,
        ...records.filter((record) => record.topic !== universe.topics[missing]),
        featureRecord,
      ])
      expect(Result.isFailure(constructStreamingSnapshot(cutFor(incomplete), query))).toBe(true)
    }
    const stale = { ...query, observedAt: new Date(end + 30_000).toISOString() }
    expect(jevStalePricingSymbols(snapshot)).toEqual([])
    expect(jevStalePricingSymbols(Result.getOrThrow(constructStreamingSnapshot(cutFor(state), stale)))).toEqual([
      'AAPL',
    ])
  })

  test.each([IntradaySnapshotPurpose.EntryPricing, IntradaySnapshotPurpose.Liquidation])(
    '%s waits for a current quote when the latest received quote predates the requested range',
    (purpose) => {
      const old = rawRecord('quotes', 1, end - 120_000, { bp: 130, ap: 131, bs: 100, as: 100 })
      const pricing = { ...query, purpose, rangeStartAt: new Date(end - 60_000).toISOString() }
      const initial = incorporate([old])
      const unavailable = constructStreamingSnapshot(cutFor(initial), pricing)
      expect(Result.isFailure(unavailable)).toBe(true)
      if (Result.isFailure(unavailable)) expect(unavailable.failure.reason).toBe('not-ready')
      const fresh = rawRecord('quotes', 2, end + 2000, { bp: 130, ap: 131, bs: 100, as: 100 })
      const available = incorporateMarketRecord(initial, fresh, universe, end + 3000)
      const snapshot = Result.getOrThrow(constructStreamingSnapshot(cutFor(available), pricing))
      expect(snapshot.latestQuotes['AAPL']?.eventAt).toBe('2026-09-11T14:00:02.000000000Z')
      expect(snapshot.manifest.streaming.records).toHaveLength(1)
    },
  )

  test('EntryPricing includes the latest observed trade alongside the fresh quote while Liquidation stays quote-only', () => {
    const staleTrade = rawRecord('trades', 1, end - 12_000, { p: 130.1, s: 100 })
    const freshQuote = rawRecord('quotes', 2, end + 2000, { bp: 130.0, ap: 130.4, bs: 100, as: 100 })
    const freshTrade = rawRecord('trades', 3, end + 1500, { p: 130.2, s: 50 })
    const state = incorporate([staleTrade, freshQuote, freshTrade])
    const entryPricing = Result.getOrThrow(
      constructStreamingSnapshot(cutFor(state), {
        ...query,
        purpose: IntradaySnapshotPurpose.EntryPricing,
        rangeStartAt: new Date(end - 60_000).toISOString(),
      }),
    )
    expect(entryPricing.latestQuotes['AAPL']?.eventAt).toBe('2026-09-11T14:00:02.000000000Z')
    expect(entryPricing.trades).toHaveLength(1)
    expect(entryPricing.trades[0]).toMatchObject({
      symbol: 'AAPL',
      price: 130.2,
      eventAt: '2026-09-11T14:00:01.500000000Z',
    })
    expect(entryPricing.manifest.streaming.records).toHaveLength(2)

    const liquidation = Result.getOrThrow(
      constructStreamingSnapshot(cutFor(state), {
        ...query,
        purpose: IntradaySnapshotPurpose.Liquidation,
        rangeStartAt: new Date(end - 60_000).toISOString(),
      }),
    )
    expect(liquidation.trades).toHaveLength(0)
    expect(liquidation.manifest.streaming.records).toHaveLength(1)
  })

  test.each(['quotes', 'trades'] as const)(
    'signal evidence waits when the latest received %s record predates the requested range',
    (channel) => {
      const old = rawRecord(
        channel,
        1,
        start - 1,
        channel === 'quotes' ? { bp: 130, ap: 131, bs: 100, as: 100 } : { p: 130, s: 100 },
      )
      const current = incorporate([
        ...raw().filter((record) => record.topic !== universe.topics[channel]),
        old,
        featureRecord,
      ])
      const unavailable = constructStreamingSnapshot(cutFor(current), query)
      expect(Result.isFailure(unavailable)).toBe(true)
      if (Result.isFailure(unavailable)) expect(unavailable.failure.reason).toBe('not-ready')
    },
  )

  test('later rejection cannot erase the rejection applicable to an earlier observation', () => {
    const initial = incorporate([...raw(), featureRecord], end + 2000)
    expect(Result.isSuccess(constructStreamingSnapshot(cutFor(initial), query))).toBe(true)
    const malformed = (offset: string) => ({ topic: universe.topics.features, partition: 0, offset, value: '{' })
    const first = incorporateMarketRecord(initial, malformed('100'), universe, end + 2500)
    const later = incorporateMarketRecord(first, malformed('101'), universe, end + 4000)
    expect(Result.isFailure(constructStreamingSnapshot(cutFor(later), query))).toBe(true)
    expect(later.rejections.get(`${universe.topics.features}:0`)).toHaveLength(2)
    let bounded = first
    for (let index = 0; index < 256; index++)
      bounded = incorporateMarketRecord(bounded, malformed(String(101 + index)), universe, end + 2600 + index)
    expect(bounded.rejections.get(`${universe.topics.features}:0`)).toHaveLength(256)
    expect(bounded.discardedRejectionsThroughMs.get(`${universe.topics.features}:0`)).toBe(end + 2500)
    expect(Result.isFailure(constructStreamingSnapshot(cutFor(bounded), query))).toBe(true)
  })

  test('binds calendar, exact raw receipts, selected feature and source cut without archive provenance', () => {
    const snapshot = Result.getOrThrow(
      constructStreamingSnapshot(cutFor(incorporate([...raw(), featureRecord])), query),
    )
    expect(snapshot.manifest.schemaVersion).toBe('bayn.streaming-market-snapshot.v1')
    expect('archiveWatermarks' in snapshot.manifest).toBe(false)
    expect(snapshot.manifest.streaming.records).toHaveLength(32)
    expect(snapshot.manifest.streaming.features[0]?.value.featureId).toBe(feature.featureId)
    const { snapshotId, contentHash, ...material } = snapshot.manifest
    expect(contentHash).toBe(Result.getOrThrow(canonicalHashV1Result(material)))
    expect(snapshotId).toBe(Result.getOrThrow(canonicalHashV1Result({ ...material, contentHash })))
  })

  test('selects quote state as of observation even when a newer quote is incorporated before the request executes', () => {
    const initial = incorporate([...raw(), featureRecord])
    const later = rawRecord('quotes', 2, end + 4000, { bp: 132, ap: 133, bs: 100, as: 100 })
    const current = incorporateMarketRecord(initial, later, universe, end + 4000)
    const snapshot = Result.getOrThrow(constructStreamingSnapshot(cutFor(current), query))
    expect(snapshot.latestQuotes['AAPL']?.askPrice).toBe(131)
  })

  test('retained projection and snapshot survive later quote-history eviction', () => {
    const initial = incorporate([...raw(), featureRecord])
    const initialHistory = initial.quoteHistory.get('AAPL')
    if (initialHistory === undefined) throw new Error('missing initial quote history')
    Object.freeze(initialHistory)
    const initialCut = cutFor(initial)
    const snapshot = Result.getOrThrow(constructStreamingSnapshot(initialCut, query))
    const snapshotHash = sha256(JSON.stringify(snapshot))
    let current = initial
    for (let index = 0; index < 514; index++) {
      current = incorporateMarketRecord(
        current,
        rawRecord('quotes', index + 2, end + 4000 + index, { bp: 132, ap: 133, bs: 100, as: 100 }),
        universe,
        end + 4000 + index,
      )
    }
    expect(current.quoteHistory.get('AAPL')).toHaveLength(512)
    expect(current.minimumQuoteObservationMs.get('AAPL')).toBe(end + 4001)
    expect(constructStreamingSnapshot(cutFor(current), query)).toMatchObject({ _tag: 'Failure' })
    expect(initial.quoteHistory.get('AAPL')).toBe(initialHistory)
    expect(initialHistory.map((entry) => entry.value.sourceOffset)).toEqual(['1'])
    expect(Result.getOrThrow(constructStreamingSnapshot(initialCut, query))).toEqual(snapshot)
    expect(sha256(JSON.stringify(snapshot))).toBe(snapshotHash)
    expect(
      Result.getOrThrow(
        reproduceStreamingSnapshot(snapshot.manifest, Result.getOrThrow(persistIntradayRecordRows(snapshot))),
      ),
    ).toEqual(snapshot)
  })

  test('ProtectionExcursion allows missing IEX minutes only when allowSparseExcursionBars is enabled (v52)', () => {
    const windowStart = end - 3 * 60_000
    const sparseRecords = [
      rawRecord('bars', 1, windowStart, { o: 130, h: 131, l: 129.5, c: 130.5, v: 100 }),
      rawRecord('bars', 2, windowStart + 2 * 60_000, { o: 130.5, h: 132, l: 130, c: 131.5, v: 100 }),
      rawRecord('quotes', 3, end + 1_000, { bp: 131.4, ap: 131.6, bs: 100, as: 100 }),
    ]
    const state = incorporate(sparseRecords, end + 2_000)
    const excursionQuery: IntradaySnapshotQuery = {
      ...query,
      purpose: IntradaySnapshotPurpose.ProtectionExcursion,
      symbols: ['AAPL'],
      rangeStartAt: new Date(windowStart).toISOString(),
      rangeEndAt: new Date(end).toISOString(),
      observedAt: new Date(end + 2_000).toISOString(),
    }

    expect(Result.isFailure(constructStreamingSnapshot(cutFor(state), excursionQuery))).toBe(true)

    const v52Snapshot = Result.getOrThrow(
      constructStreamingSnapshot(cutFor(state), { ...excursionQuery, allowSparseExcursionBars: true }),
    )
    expect(v52Snapshot.bars.map((bar) => Date.parse(bar.eventAt))).toEqual([windowStart, windowStart + 2 * 60_000])

    const noBarState = incorporate(
      [rawRecord('quotes', 1, end + 1_000, { bp: 131.4, ap: 131.6, bs: 100, as: 100 })],
      end + 2_000,
    )
    expect(
      Result.isFailure(
        constructStreamingSnapshot(cutFor(noBarState), { ...excursionQuery, allowSparseExcursionBars: true }),
      ),
    ).toBe(true)

    expect(
      Result.isFailure(
        constructStreamingSnapshot(cutFor(state), {
          ...excursionQuery,
          purpose: IntradaySnapshotPurpose.Liquidation,
          allowSparseExcursionBars: true,
        }),
      ),
    ).toBe(true)
  })

  test('cannot create entry evidence without the required feature or a complete source barrier', () => {
    expect(Result.isFailure(constructStreamingSnapshot(cutFor(incorporate(raw())), query))).toBe(true)
    const cut = cutFor(incorporate([...raw(), featureRecord]))
    expect(Result.isFailure(constructStreamingSnapshot({ ...cut, positions: [] }, query))).toBe(true)
    expect(
      Result.isFailure(constructStreamingSnapshot(cut, { ...query, rangeStartAt: '2026-09-11T13:29:00.000Z' })),
    ).toBe(true)
  })
})

describe('explicit historical delivery model', () => {
  test('regenerated features keep their computation time and cannot supply live execution evidence', () => {
    const recordedAtMs = end + 86_400_000
    const regenerated = { ...featureRecord, value: JSON.stringify({ ...feature, computedAtMs: recordedAtMs }) }
    const input = {
      schemaVersion: 'bayn.historical-market-arrivals.v1',
      runId: 'b'.repeat(64),
      deliveryModel: {
        schemaVersion: 'bayn.supplied-arrival-times.v1',
        description: 'Counterfactual three-second delivery',
        tieBreak: 'availability-topic-partition-offset',
      },
      regeneratedFeatures: { runId: 'c'.repeat(64), recordedAtMs },
      observedAtMs: end + 3000,
      events: [...raw(), regenerated].map((record) => ({ record, availableAtMs: end + 3000 })),
    }
    const replay = Result.getOrThrow(replayHistoricalMarketArrivals(input, [universe]))
    expect(Result.getOrThrow(select(replay.projection)).featureReceipts[0]?.value.computedAtMs).toBe(recordedAtMs)
    expect(replay.regeneratedFeatures?.runId).toBe('c'.repeat(64))
    expect(Result.isFailure(constructStreamingSnapshot(cutFor(replay.projection), query))).toBe(true)
    const live = incorporate([...raw(), regenerated])
    expect(Result.isFailure(select(live))).toBe(true)
    const { regeneratedFeatures: _regenerated, ...undeclared } = input
    expect(
      Result.isFailure(select(Result.getOrThrow(replayHistoricalMarketArrivals(undeclared, [universe])).projection)),
    ).toBe(true)
  })

  test('uses the same reducer and retains late feature availability and supplied computation time', () => {
    const input = {
      schemaVersion: 'bayn.historical-market-arrivals.v1',
      runId: 'a'.repeat(64),
      deliveryModel: {
        schemaVersion: 'bayn.supplied-arrival-times.v1',
        description: 'Raw ingestion plus 2s; feature publication plus 3s',
        tieBreak: 'availability-topic-partition-offset',
      },
      observedAtMs: end + 3000,
      events: [
        ...raw().map((record) => ({ record, availableAtMs: end + 3000 })),
        { record: featureRecord, availableAtMs: end + 5000 },
      ],
    }
    const before = Result.getOrThrow(replayHistoricalMarketArrivals(input, [universe]))
    expect(before.evidenceMode).toBe('simulated-consumer-availability')
    expect(Result.isFailure(select(before.projection, end + 3000))).toBe(true)
    const after = Result.getOrThrow(replayHistoricalMarketArrivals({ ...input, observedAtMs: end + 5000 }, [universe]))
    expect(Result.getOrThrow(select(after.projection, end + 5000)).featureReceipts[0]?.value.computedAtMs).toBe(
      feature.computedAtMs,
    )
    expect(after.inputHash).not.toBe(before.inputHash)
  })
})

describe('recorded streaming cut replay', () => {
  test('replays both raw-first and feature-first receipts to the identical snapshot identity', () => {
    for (const records of [
      [...raw(), featureRecord],
      [featureRecord, ...raw()],
    ]) {
      const snapshot = Result.getOrThrow(constructStreamingSnapshot(cutFor(incorporate(records)), query))
      const rows = Result.getOrThrow(persistIntradayRecordRows(snapshot))
      const replay = Result.getOrThrow(reproduceStreamingSnapshot(snapshot.manifest, rows))
      expect(replay.manifest).toEqual(snapshot.manifest)
      expect(replay.bars).toEqual(snapshot.bars)
    }
  })
  test('rejects altered raw rows, future feature receipts, and forged local sequence', () => {
    const snapshot = Result.getOrThrow(
      constructStreamingSnapshot(cutFor(incorporate([...raw(), featureRecord])), query),
    )
    const rows = Result.getOrThrow(persistIntradayRecordRows(snapshot))
    expect(Result.isFailure(reproduceStreamingSnapshot(snapshot.manifest, { ...rows, bars: rows.bars.slice(1) }))).toBe(
      true,
    )
    const changed = {
      ...snapshot.manifest,
      streaming: {
        ...snapshot.manifest.streaming,
        features: snapshot.manifest.streaming.features.map((receipt) => ({ ...receipt, availableAtMs: end + 4000 })),
      },
    }
    expect(Result.isFailure(reproduceStreamingSnapshot(changed, rows))).toBe(true)
    expect(
      Result.isFailure(
        reproduceStreamingSnapshot(
          { ...snapshot.manifest, streaming: { ...snapshot.manifest.streaming, sequence: 1 } },
          rows,
        ),
      ),
    ).toBe(true)
  })
})

describe('streaming projection edge cases and adversarial invariants', () => {
  test('cross-family, shared-topic and multi-universe duplicate/conflict detection preserves exact raw coordinates', () => {
    const sharedTopic = 'torghut.shared.raw.v1'
    const sharedUniverse: StreamingUniverse = {
      universeId: 'shared-raw-universe',
      universeSymbolHash: 'c'.repeat(64),
      symbols: ['AAPL', 'MSFT'],
      topics: {
        bars: sharedTopic,
        quotes: sharedTopic,
        trades: sharedTopic,
        features: 'torghut.shared.features.v1',
      },
    }
    const sharedRecord = (
      channel: 'bars' | 'quotes' | 'trades',
      symbol: string,
      offset: number,
      at: number,
      payload: object,
      partition = 0,
    ): KafkaMarketRecord => ({
      topic: sharedTopic,
      partition,
      offset: String(offset),
      value: JSON.stringify({
        provider: 'alpaca',
        feed: 'iex',
        delayClass: 'real_time_exchange_only',
        marketSession: 'regular',
        channel,
        symbol,
        eventTs: new Date(at).toISOString(),
        ingestTs: new Date(channel === 'bars' ? at + 61_000 : at).toISOString(),
        version: 2,
        isFinal: true,
        payload: { ...payload, t: new Date(at).toISOString() },
      }),
    })

    const bar1 = sharedRecord('bars', 'AAPL', 1, start, { o: 100, h: 102, l: 99, c: 101, v: 10, vw: 100.5, n: 2 })
    const quote1 = sharedRecord('quotes', 'AAPL', 2, end + 1000, { bp: 130, ap: 131, bs: 100, as: 100 })
    const trade1 = sharedRecord('trades', 'MSFT', 3, end + 1500, { p: 400, s: 50 })
    const quote2 = sharedRecord('quotes', 'AAPL', 4, end + 2000, { bp: 131, ap: 132, bs: 100, as: 100 })
    const trade2 = sharedRecord('trades', 'MSFT', 5, end + 2500, { p: 401, s: 50 })

    let state = emptyStreamingProjection('shared-topic-conflicts')
    for (const record of [bar1, quote1, trade1, quote2, trade2]) {
      state = incorporateMarketRecord(state, record, sharedUniverse, end + 3000)
    }

    // Exact duplicates across all three families on the shared topic return the identical projection reference.
    for (const original of [bar1, quote1, trade1, quote2, trade2]) {
      expect(incorporateMarketRecord(state, original, sharedUniverse, end + 4000)).toBe(state)
    }
    // Conflicting bytes at retained older offsets across bars, quoteHistory and tradeHistory reject cleanly.
    for (const original of [bar1, quote1, trade1]) {
      const conflict = incorporateMarketRecord(
        state,
        { ...original, value: `${original.value} ` },
        sharedUniverse,
        end + 4000,
      )
      expect(conflict.rejections.get(`${sharedTopic}:0`)?.at(-1)?.reason).toBe('conflicting-immutable-record')
      expect(conflict.bars).toBe(state.bars)
      expect(conflict.quotes).toBe(state.quotes)
      expect(conflict.trades).toBe(state.trades)
    }

    // Multi-universe cross-family fallback: a second universe mapping sharedTopic to only quotes or trades
    // must still discover the retained bar at offset 1 and reject a conflicting payload.
    const remappedQuoteUniverse: StreamingUniverse = {
      ...sharedUniverse,
      universeId: 'remapped-quote-universe',
      topics: {
        bars: 'torghut.other.bars.v1',
        quotes: sharedTopic,
        trades: 'torghut.other.trades.v1',
        features: 'torghut.other.features.v1',
      },
    }
    const remappedTradeUniverse: StreamingUniverse = {
      ...sharedUniverse,
      universeId: 'remapped-trade-universe',
      topics: {
        bars: 'torghut.other.bars.v1',
        quotes: 'torghut.other.quotes.v1',
        trades: sharedTopic,
        features: 'torghut.other.features.v1',
      },
    }
    for (const remapped of [remappedQuoteUniverse, remappedTradeUniverse]) {
      expect(incorporateMarketRecord(state, bar1, remapped, end + 4000)).toBe(state)
      const conflict = incorporateMarketRecord(state, { ...bar1, value: `${bar1.value} ` }, remapped, end + 4000)
      expect(conflict.rejections.get(`${sharedTopic}:0`)?.at(-1)?.reason).toBe('conflicting-immutable-record')
    }
  })

  test('bounded histories, monotonic floors, sources updates and rejection caps preserve immutable snapshots', () => {
    const first = incorporateMarketRecord(emptyStreamingProjection('bounds'), quote, universe, end + 3000)
    // Reusing the exact universe reference avoids recreating the sources map; passing a distinct object updates it.
    const second = incorporateMarketRecord(
      first,
      rawRecord('quotes', 2, end + 2500, { bp: 131, ap: 132, bs: 100, as: 100 }),
      universe,
      end + 3500,
    )
    expect(second.sources).toBe(first.sources)
    const updatedUniverse: StreamingUniverse = { ...universe, symbols: ['AAPL', 'MSFT'] }
    const third = incorporateMarketRecord(
      second,
      rawRecord('quotes', 3, end + 3000, { bp: 132, ap: 133, bs: 100, as: 100 }),
      updatedUniverse,
      end + 3600,
    )
    expect(third.sources).not.toBe(second.sources)
    expect(third.sources.get(universe.universeId)).toBe(updatedUniverse)
    expect(first.sources.get(universe.universeId)).toBe(universe)

    // Non-monotonic availableAtMs across quote eviction keeps minimumQuoteObservationMs monotonic and reuses the map.
    let qState = emptyStreamingProjection('quote-monotonic')
    for (let i = 0; i < 512; i++) {
      const availableAtMs = i === 0 ? end + 10_000 : end + 5000 + i
      qState = incorporateMarketRecord(
        qState,
        rawRecord('quotes', i, end + 1000 + i, { bp: 130, ap: 131, bs: 100, as: 100 }),
        universe,
        availableAtMs,
      )
    }
    const at512History = qState.quoteHistory.get('AAPL')!
    Object.freeze(at512History)
    const afterFirstEvict = incorporateMarketRecord(
      qState,
      rawRecord('quotes', 512, end + 1512, { bp: 130, ap: 131, bs: 100, as: 100 }),
      universe,
      end + 6000,
    )
    expect(afterFirstEvict.quoteHistory.get('AAPL')).toHaveLength(512)
    expect(afterFirstEvict.minimumQuoteObservationMs.get('AAPL')).toBe(end + 10_000)
    const afterSecondEvict = incorporateMarketRecord(
      afterFirstEvict,
      rawRecord('quotes', 513, end + 1513, { bp: 130, ap: 131, bs: 100, as: 100 }),
      universe,
      end + 6001,
    )
    // Second evicted entry had availableAtMs = end + 5001 < end + 10_000, so floor stays unchanged and map is reused.
    expect(afterSecondEvict.minimumQuoteObservationMs.get('AAPL')).toBe(end + 10_000)
    expect(afterSecondEvict.minimumQuoteObservationMs).toBe(afterFirstEvict.minimumQuoteObservationMs)
    expect(at512History[0]?.value.sourceOffset).toBe('0')

    // Externally oversized (>512) quote history still trims cleanly to 512 without mutating the input array.
    const oversized = [
      ...afterSecondEvict.quoteHistory.get('AAPL')!,
      ...afterSecondEvict.quoteHistory.get('AAPL')!.slice(0, 3),
    ]
    Object.freeze(oversized)
    const oversizedState = {
      ...afterSecondEvict,
      quoteHistory: new Map(afterSecondEvict.quoteHistory).set('AAPL', oversized),
    }
    const trimmed = incorporateMarketRecord(
      oversizedState,
      rawRecord('quotes', 514, end + 1514, { bp: 130, ap: 131, bs: 100, as: 100 }),
      universe,
      end + 6002,
    )
    expect(trimmed.quoteHistory.get('AAPL')).toHaveLength(512)
    expect(trimmed.quoteHistory.get('AAPL')?.at(-1)?.value.sourceOffset).toBe('514')

    // Rejection history cap (256) with non-monotonic availableAtMs preserves discardedRejectionsThroughMs monotonicity.
    let rState = emptyStreamingProjection('reject-monotonic')
    for (let i = 0; i < 256; i++) {
      const availableAtMs = i === 0 ? end + 20_000 : end + 4000 + i
      rState = incorporateMarketRecord(
        rState,
        { topic: universe.topics.features, partition: 0, offset: String(i), value: '{' },
        universe,
        availableAtMs,
      )
    }
    const at256Rejections = rState.rejections.get(`${universe.topics.features}:0`)!
    Object.freeze(at256Rejections)
    const rEvict1 = incorporateMarketRecord(
      rState,
      { topic: universe.topics.features, partition: 0, offset: '256', value: '{' },
      universe,
      end + 5000,
    )
    expect(rEvict1.rejections.get(`${universe.topics.features}:0`)).toHaveLength(256)
    expect(rEvict1.discardedRejectionsThroughMs.get(`${universe.topics.features}:0`)).toBe(end + 20_000)
    const rEvict2 = incorporateMarketRecord(
      rEvict1,
      { topic: universe.topics.features, partition: 0, offset: '257', value: '{' },
      universe,
      end + 5001,
    )
    expect(rEvict2.discardedRejectionsThroughMs.get(`${universe.topics.features}:0`)).toBe(end + 20_000)
    expect(rEvict2.discardedRejectionsThroughMs).toBe(rEvict1.discardedRejectionsThroughMs)
    expect(at256Rejections[0]?.offset).toBe('0')
  })

  test('clock-skew boundaries, simulated steady-state mode and observedBarsAt filtering preserve exact semantics', () => {
    // Clock skew allowance is exactly 5000ms (both equal-length and mixed 3-digit vs 9-digit timestamps).
    const quoteWithTimestamps = (offset: number, eventTs: string, ingestTs: string): KafkaMarketRecord => ({
      topic: universe.topics.quotes,
      partition: 0,
      offset: String(offset),
      value: JSON.stringify({
        provider: 'alpaca',
        feed: 'iex',
        delayClass: 'real_time_exchange_only',
        marketSession: 'regular',
        channel: 'quotes',
        symbol: 'AAPL',
        eventTs,
        ingestTs,
        version: 2,
        isFinal: true,
        payload: { bp: 130, ap: 131, bs: 100, as: 100, t: eventTs },
      }),
    })
    const base = emptyStreamingProjection('clock-skew')
    const equalOk = incorporateMarketRecord(
      base,
      quoteWithTimestamps(1, '2026-09-11T14:00:05.000000000Z', '2026-09-11T14:00:00.000000000Z'),
      universe,
      end + 10_000,
    )
    expect(equalOk.rejections.size).toBe(0)
    expect(equalOk.quotes.get('AAPL')?.value.eventAt).toBe('2026-09-11T14:00:05.000000000Z')
    const equalTooSkewed = incorporateMarketRecord(
      base,
      quoteWithTimestamps(2, '2026-09-11T14:00:05.000000001Z', '2026-09-11T14:00:00.000000000Z'),
      universe,
      end + 10_000,
    )
    expect(equalTooSkewed.rejections.get(`${universe.topics.quotes}:0`)?.at(-1)?.reason).toBe('availability')
    const mixedOk = incorporateMarketRecord(
      base,
      quoteWithTimestamps(3, '2026-09-11T14:00:05.000Z', '2026-09-11T14:00:00.000000000Z'),
      universe,
      end + 10_000,
    )
    expect(mixedOk.rejections.size).toBe(0)
    const mixedTooSkewed = incorporateMarketRecord(
      base,
      quoteWithTimestamps(4, '2026-09-11T14:00:05.001Z', '2026-09-11T14:00:00.000000000Z'),
      universe,
      end + 10_000,
    )
    expect(mixedTooSkewed.rejections.get(`${universe.topics.quotes}:0`)?.at(-1)?.reason).toBe('availability')

    // Simulated mode transitions cleanly from 'observed' and preserves identity on duplicate in steady state.
    const sim1 = incorporateSimulatedMarketRecord(base, quote, universe, end + 3000)
    expect(sim1.availabilityMode).toBe('simulated')
    expect(base.availabilityMode).toBe('observed')
    expect(incorporateSimulatedMarketRecord(sim1, quote, universe, end + 3001)).toBe(sim1)
    const simWithQuoteDup = incorporateSimulatedMarketRecordWithQuote(sim1, quote, universe, end + 3002)
    expect(simWithQuoteDup.projection).toBe(sim1)
    expect(simWithQuoteDup.acceptedQuote).toBeNull()
    const nextQuote = rawRecord('quotes', 2, end + 3000, { bp: 132, ap: 133, bs: 100, as: 100 })
    const simWithQuoteAccepted = incorporateSimulatedMarketRecordWithQuote(sim1, nextQuote, universe, end + 3500)
    expect(simWithQuoteAccepted.projection.availabilityMode).toBe('simulated')
    expect(simWithQuoteAccepted.acceptedQuote).toBe(simWithQuoteAccepted.projection.quotes.get('AAPL') ?? null)

    // observedBarsAt skips bars unavailable at observedAtMs and selects the highest revision per minute in order.
    let barState = emptyStreamingProjection('observed-bars')
    barState = incorporateMarketRecord(barState, barRecord(0), universe, end + 1000)
    barState = incorporateMarketRecord(barState, barRecord(1), universe, end + 2000)
    barState = incorporateMarketRecord(barState, barRecord(2), universe, end + 5000)
    const observed = observedBarsAt(
      barState,
      'AAPL',
      intradayInstantNanos(new Date(start).toISOString()),
      intradayInstantNanos(new Date(start + 3 * 60_000).toISOString()),
      end + 2500,
    )
    expect(observed.map((entry) => entry.value.sourceOffset)).toEqual(['0', '1'])
  })

  test.each([0, 5])(
    'a whole minute rolling out after %i corrections cannot look like a sparse IEX gap',
    (revisions) => {
      const excursion: IntradaySnapshotQuery = {
        ...query,
        purpose: IntradaySnapshotPurpose.ProtectionExcursion,
        allowSparseExcursionBars: true,
      }
      const bar = (offset: number, at: number, high: number) =>
        rawRecord('bars', offset, at, { o: 110, h: high, l: 95, c: 117, v: 123 })
      const initial = incorporate([bar(1, start, 200), bar(2, start + 60_000, 150), quote], end + 2000)
      const snapshot = Result.getOrThrow(constructStreamingSnapshot(cutFor(initial), excursion))
      expect(snapshot.bars.map((entry) => entry.high)).toEqual([200, 150])
      let state = initial
      for (let index = 0; index < revisions; index++) {
        state = incorporateMarketRecord(state, bar(3 + index, start, 190 - index), universe, end + 4000 + index)
      }
      if (revisions > 0) expect(Result.isFailure(selectStreamingInputs(state, excursion))).toBe(true)
      const nextOpen = Date.parse('2026-09-14T13:30:00.000Z')
      for (let index = 0; index < 390; index++) {
        const at = nextOpen + index * 60_000
        state = incorporateMarketRecord(state, bar(100 + index, at, 125), universe, at + 62_000)
      }
      expect(state.bars.get('AAPL')).toHaveLength(391)
      expect(state.minimumBarRevisionObservationMs.has('AAPL')).toBe(false)
      expect(constructStreamingSnapshot(cutFor(state), excursion)).toMatchObject({ failure: { reason: 'not-ready' } })
      expect(Result.isFailure(compactStreamingProjection(cutFor(structuredClone(state)), excursion))).toBe(true)
      const retained = { ...excursion, rangeStartAt: new Date(start + 60_000).toISOString() }
      expect(Result.getOrThrow(constructStreamingSnapshot(cutFor(state), retained)).bars).toEqual(
        snapshot.bars.slice(1),
      )
      expect(Result.getOrThrow(constructStreamingSnapshot(cutFor(initial), excursion))).toEqual(snapshot)
    },
  )

  test('entry pricing rejects the gap between a discarded trade and the first retained arrival', () => {
    const pricing = { ...query, purpose: IntradaySnapshotPurpose.EntryPricing }
    let state = incorporate([quote, trade], end + 2000)
    const next = (offset: number) =>
      incorporateMarketRecord(
        state,
        rawRecord('trades', offset, end + 3000 + offset, { p: 131, s: 100 }),
        universe,
        end + 4000,
      )
    for (let offset = 2; offset <= 512; offset++) state = next(offset)
    expect(Result.getOrThrow(constructStreamingSnapshot(cutFor(state), pricing)).trades[0]?.sourceOffset).toBe('1')
    state = next(513)
    expect(constructStreamingSnapshot(cutFor(state), pricing)).toMatchObject({ failure: { reason: 'not-ready' } })
    expect(Result.isFailure(compactStreamingProjection(cutFor(state), pricing))).toBe(true)
    const current = { ...pricing, observedAt: new Date(end + 4000).toISOString() }
    expect(Result.getOrThrow(constructStreamingSnapshot(cutFor(state), current)).trades[0]?.sourceOffset).toBe('513')
  })

  test('scoped eviction preserves decision cuts across prior-session bars and unrelated evictions while failing closed on read inputs', () => {
    const symbols = ['AAPL', 'MSFT']
    const multiUniverse: StreamingUniverse = {
      ...universe,
      symbols,
      universeSymbolHash: sha256(symbols.join(',')),
    }
    const baseBars = Array.from({ length: 30 }, (_, index) => barRecord(index))
    const decodedBars = baseBars.map((record) => {
      const decoded = Result.getOrThrow(decodeRawMarketRecord(record, multiUniverse))
      if (decoded.kind !== RawMarketEventKind.Bar) throw new Error('Expected bar')
      return decoded.value
    })
    const multiMaterial = {
      ...feature.material,
      universeSymbolHash: multiUniverse.universeSymbolHash,
      inputs: feature.material.inputs.map((input, index) => ({
        ...input,
        contentHash: Result.getOrThrow(featureBarContentHash(decodedBars[index]!)),
      })),
    }
    const multiFeature = {
      ...feature,
      material: multiMaterial,
      featureId: Result.getOrThrow(canonicalHashV1Result(multiMaterial)),
    }
    let state = emptyStreamingProjection('scoped-eviction')
    for (const record of [...baseBars, quote, trade, { ...featureRecord, value: JSON.stringify(multiFeature) }]) {
      state = incorporateMarketRecord(state, record, multiUniverse, end + 3000)
    }
    const multiQuery: IntradaySnapshotQuery = {
      ...query,
      universe: symbols,
      universeSymbolHash: multiUniverse.universeSymbolHash,
      symbols: ['AAPL'],
      candidateSymbols: ['AAPL'],
      observedAt: new Date(end + 3000).toISOString(),
    }
    const { candidateSymbols: _candidateSymbols, ...basePurposeQuery } = multiQuery
    const purposeQuery = (purpose: IntradaySnapshotPurpose): IntradaySnapshotQuery => ({
      ...basePurposeQuery,
      purpose,
      rangeStartAt: new Date(end - 60_000).toISOString(),
      rangeEndAt: new Date(end).toISOString(),
    })

    // 6 republications of a prior-session regular bar advance minimumObservationMs past observedAt
    // but must leave in-window ENTRY feature check, selection, snapshot, compaction, and replay valid.
    let priorBarState = state
    const priorEventMs = Date.parse('2026-09-10T19:59:00.000Z')
    for (let revision = 0; revision < 6; revision++) {
      priorBarState = incorporateMarketRecord(
        priorBarState,
        {
          topic: multiUniverse.topics.bars,
          partition: 0,
          offset: String(1000 + revision),
          value: JSON.stringify({
            provider: 'alpaca',
            feed: 'iex',
            delayClass: 'real_time_exchange_only',
            marketSession: 'regular',
            channel: 'bars',
            symbol: 'AAPL',
            eventTs: new Date(priorEventMs).toISOString(),
            ingestTs: new Date(priorEventMs + 61_000 + revision * 1000).toISOString(),
            version: 2,
            isFinal: true,
            payload: { o: 100, h: 101, l: 99, c: 100.5, v: 10, vw: 100, n: 1, t: new Date(priorEventMs).toISOString() },
          }),
        },
        multiUniverse,
        end + 4000 + revision,
      )
    }
    expect(priorBarState.minimumObservationMs).toBeGreaterThan(end + 3000)
    expect(hasObservedEntryFeature(priorBarState, multiQuery)).toBe(true)
    expect(Result.isSuccess(selectStreamingInputs(priorBarState, multiQuery))).toBe(true)
    const priorSnapshot = Result.getOrThrow(constructStreamingSnapshot(cutFor(priorBarState), multiQuery))
    expect(Result.isSuccess(compactStreamingProjection(cutFor(priorBarState), multiQuery))).toBe(true)
    expect(
      Result.getOrThrow(
        reproduceStreamingSnapshot(priorSnapshot.manifest, Result.getOrThrow(persistIntradayRecordRows(priorSnapshot))),
      ).manifest.snapshotId,
    ).toBe(priorSnapshot.manifest.snapshotId)

    // Unrequested MSFT trade and quote evictions leave AAPL ENTRY and bar-purpose cuts valid.
    let msftEvictState = state
    for (let index = 0; index < 514; index++) {
      msftEvictState = incorporateMarketRecord(
        msftEvictState,
        rawRecord('trades', 2000 + index, end + 2001 + index, { p: 400, s: 10 }, 'MSFT'),
        multiUniverse,
        end + 4000 + index,
      )
      msftEvictState = incorporateMarketRecord(
        msftEvictState,
        rawRecord('quotes', 2000 + index, end + 2001 + index, { bp: 400, ap: 401, bs: 10, as: 10 }, 'MSFT'),
        multiUniverse,
        end + 4000 + index,
      )
    }
    expect(hasObservedEntryFeature(msftEvictState, multiQuery)).toBe(true)
    expect(Result.isSuccess(constructStreamingSnapshot(cutFor(msftEvictState), multiQuery))).toBe(true)
    for (const purpose of [
      IntradaySnapshotPurpose.ProtectionExcursion,
      IntradaySnapshotPurpose.BreadthRegime,
      IntradaySnapshotPurpose.PositionCheckpoint,
    ]) {
      expect(Result.isSuccess(constructStreamingSnapshot(cutFor(msftEvictState), purposeQuery(purpose)))).toBe(true)
    }

    // Same-symbol trade evictions leave bar-only purposes valid while Entry and EntryPricing fail closed.
    let aaplTradeEvictState = state
    for (let index = 0; index < 514; index++) {
      aaplTradeEvictState = incorporateMarketRecord(
        aaplTradeEvictState,
        rawRecord('trades', 3000 + index, end + 2001 + index, { p: 130, s: 10 }, 'AAPL'),
        multiUniverse,
        end + 4000 + index,
      )
    }
    for (const purpose of [
      IntradaySnapshotPurpose.ProtectionExcursion,
      IntradaySnapshotPurpose.BreadthRegime,
      IntradaySnapshotPurpose.PositionCheckpoint,
    ]) {
      expect(Result.isSuccess(constructStreamingSnapshot(cutFor(aaplTradeEvictState), purposeQuery(purpose)))).toBe(
        true,
      )
    }
    expect(hasObservedEntryFeature(aaplTradeEvictState, multiQuery)).toBe(false)
    expect(Result.isFailure(constructStreamingSnapshot(cutFor(aaplTradeEvictState), multiQuery))).toBe(true)
    expect(
      Result.isFailure(
        constructStreamingSnapshot(cutFor(aaplTradeEvictState), purposeQuery(IntradaySnapshotPurpose.EntryPricing)),
      ),
    ).toBe(true)

    // Requested-symbol quote evictions fail closed across bar-based purposes because quotes are included in entries.
    let aaplQuoteEvictState = state
    for (let index = 0; index < 514; index++) {
      aaplQuoteEvictState = incorporateMarketRecord(
        aaplQuoteEvictState,
        rawRecord('quotes', 4000 + index, end + 2001 + index, { bp: 130, ap: 131, bs: 10, as: 10 }, 'AAPL'),
        multiUniverse,
        end + 4000 + index,
      )
    }
    for (const purpose of [
      IntradaySnapshotPurpose.ProtectionExcursion,
      IntradaySnapshotPurpose.BreadthRegime,
      IntradaySnapshotPurpose.PositionCheckpoint,
    ]) {
      expect(Result.isFailure(constructStreamingSnapshot(cutFor(aaplQuoteEvictState), purposeQuery(purpose)))).toBe(
        true,
      )
    }

    expect(aaplQuoteEvictState.minimumObservationMs).toBeGreaterThan(Date.parse(multiQuery.observedAt))
    expect(hasObservedEntryFeature(aaplQuoteEvictState, multiQuery)).toBe(false)
    expect(Result.isFailure(selectStreamingInputs(aaplQuoteEvictState, multiQuery))).toBe(true)

    // In-window bar revision eviction still fails closed.
    let inWindowBarEvictState = state
    for (let revision = 0; revision < 6; revision++) {
      inWindowBarEvictState = incorporateMarketRecord(
        inWindowBarEvictState,
        rawRecord('bars', 5000 + revision, end - 60_000, {
          o: 129,
          h: 140,
          l: 128,
          c: 130 + revision,
          v: 10,
          vw: 130,
          n: 1,
        }),
        multiUniverse,
        end + 4000 + revision,
      )
    }
    expect(hasObservedEntryFeature(inWindowBarEvictState, multiQuery)).toBe(false)
    expect(Result.isFailure(constructStreamingSnapshot(cutFor(inWindowBarEvictState), multiQuery))).toBe(true)
  })

  test('reuses transport rawValueSha256 for valid UTF-8 market records and falls back on missing or replacement UTF-8', () => {
    const bar = rawRecord('bars', 1, end - 60_000, { o: 129, h: 132, l: 128, c: 131, v: 100, vw: 130, n: 5 })
    const quote = rawRecord('quotes', 2, end + 1_000, { bp: 131, ap: 132, bs: 100, as: 100 })
    const trade = rawRecord('trades', 3, end + 1_000, { p: 131.5, s: 50 })

    // Precomputed transport rawValueSha256 produces byte-for-byte identical recordHash as cold hashing.
    const withTransportHash = (record: KafkaMarketRecord): KafkaMarketRecord => ({
      ...record,
      ...decodeKafkaTransportValue(Buffer.from(record.value, 'utf-8'), true),
    })

    let cold = emptyStreamingProjection('cold')
    let warm = emptyStreamingProjection('warm')
    for (const record of [bar, quote, trade, featureRecord]) {
      cold = incorporateMarketRecord(cold, record, universe, end + 3_000)
      warm = incorporateMarketRecord(warm, withTransportHash(record), universe, end + 3_000)
    }

    expect(warm.bars.get('AAPL')?.[0]?.recordHash).toBe(cold.bars.get('AAPL')?.[0]?.recordHash)
    expect(warm.quotes.get('AAPL')?.recordHash).toBe(cold.quotes.get('AAPL')?.recordHash)
    expect(warm.trades.get('AAPL')?.recordHash).toBe(cold.trades.get('AAPL')?.recordHash)
    expect(warm.features.get('AAPL')?.[0]?.recordHash).toBe(cold.features.get('AAPL')?.[0]?.recordHash)

    // Verify fast-path reuse vs safe fallbacks directly on utf8KafkaRecordSha256.
    const sentinel = 'a'.repeat(64)
    expect(utf8KafkaRecordSha256({ ...quote, rawValueSha256: sentinel })).toBe(sentinel)
    expect(utf8KafkaRecordSha256({ ...quote, rawValueSha256: null })).toBe(sha256(quote.value))
    expect(utf8KafkaRecordSha256({ ...quote, rawValueSha256: undefined })).toBe(sha256(quote.value))
    expect(utf8KafkaRecordSha256({ ...quote, rawValueSha256: 'not-a-sha256' })).toBe(sha256(quote.value))

    // Invalid UTF-8 bytes decoded to U+FFFD must NOT reuse raw-byte hash because sha256(rawBytes) !== sha256(value).
    const invalidUtf8 = decodeKafkaTransportValue(Buffer.from([0x80]), true)
    expect(invalidUtf8.value).toBe('\uFFFD')
    expect(invalidUtf8.rawValueSha256).not.toBe(sha256(invalidUtf8.value))
    expect(
      utf8KafkaRecordSha256({
        topic: universe.topics.quotes,
        partition: 0,
        offset: '99',
        value: invalidUtf8.value,
        rawValueSha256: invalidUtf8.rawValueSha256,
      }),
    ).toBe(sha256(invalidUtf8.value))
  })
})
