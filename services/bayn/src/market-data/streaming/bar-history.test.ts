import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'
import fc from 'fast-check'

import { sha256 } from '../../hash'
import { checkProperty } from '../../testing/property-test-support'
import { sameBarMarketValues } from '../intraday/bar-publication'
import type { IntradayBar } from '../intraday/model'
import { compareIntradayInstants } from '../intraday/time'
import {
  compareBarRevisions,
  emptyStreamingProjection,
  incorporateMarketRecord,
  incorporateRecordedMarketValue,
  type ObservedBar,
} from './projection'
import { decodeRawMarketRecord, RawMarketEventKind, type KafkaMarketRecord, type StreamingUniverse } from './raw-events'

const start = Date.parse('2026-10-12T13:30:00.000Z')
const eventTime = (minute: number) =>
  start + Math.floor(minute / 390) * 86_400_000 + (((minute % 390) + 390) % 390) * 60_000
const universe: StreamingUniverse = {
  universeId: 'synthetic-bar-history',
  universeSymbolHash: 'a'.repeat(64),
  symbols: ['AAPL'],
  topics: { bars: 'test.bars', quotes: 'test.quotes', trades: 'test.trades', features: 'test.features' },
}
const recordFor = (index: number, minute: number, publication: number, price: number): KafkaMarketRecord => {
  const eventTs = new Date(eventTime(minute)).toISOString()
  return {
    topic: universe.topics.bars,
    partition: index % 3,
    offset: String(9_007_199_254_740_993n + BigInt(index)),
    value: JSON.stringify({
      provider: 'alpaca',
      feed: 'iex',
      delayClass: 'real_time_exchange_only',
      marketSession: 'regular',
      channel: 'bars',
      symbol: 'AAPL',
      eventTs,
      ingestTs: new Date(eventTime(minute) + 60_000 + publication * 1000).toISOString(),
      version: 2,
      isFinal: true,
      payload: { o: price, h: 110, l: 90, c: 100, v: 10, vw: 100, n: 2, t: eventTs },
    }),
  }
}

// Independent full-sort reference retained from the previous bar reduction algorithm.
const referenceHistory = (
  existing: readonly ObservedBar[],
  bar: IntradayBar,
  availableAtMs: number,
  sequence: number,
  recordHash: string,
  previousMinimum: number,
) => {
  const current = existing.find((entry) => compareIntradayInstants(entry.value.eventAt, bar.eventAt) === 0)
  if (current !== undefined && compareBarRevisions(bar, current.value) <= 0)
    return { bars: existing, minimumObservationMs: previousMinimum }
  const firstPublication =
    current !== undefined && sameBarMarketValues(current.value, bar)
      ? (current.firstPublication ?? {
          value: current.value,
          availableAtMs: current.availableAtMs,
          sequence: current.sequence,
          recordHash: current.recordHash,
        })
      : undefined
  const revision: ObservedBar = {
    value: bar,
    availableAtMs,
    sequence,
    recordHash,
    ...(firstPublication === undefined ? {} : { firstPublication }),
  }
  const ordered = [...existing, revision].toSorted(
    (a, b) => compareIntradayInstants(b.value.eventAt, a.value.eventAt) || compareBarRevisions(b.value, a.value),
  )
  const counts = new Map<string, number>()
  const bars: ObservedBar[] = []
  let minimumObservationMs = previousMinimum
  for (const entry of ordered) {
    const minute = entry.value.eventAt.slice(0, -1).padEnd(29, '0')
    const count = counts.get(minute) ?? 0
    if (count === 0 && counts.size === 391) continue
    counts.set(minute, count + 1)
    if (count < 4) bars.push(entry)
    else {
      const earliest = bars.findLast(
        (retained) => compareIntradayInstants(retained.value.eventAt, entry.value.eventAt) === 0,
      )
      minimumObservationMs = Math.max(minimumObservationMs, earliest?.availableAtMs ?? availableAtMs)
    }
  }
  return { bars, minimumObservationMs }
}

describe('bounded streaming bar history', () => {
  test('property: full reducers preserve sorted-reference revisions, publication identity and immutable cuts', () => {
    checkProperty(
      'bar-history-retention',
      fc.property(
        fc.array(
          fc.record({
            minute: fc.integer({ min: -1000, max: 1000 }),
            publication: fc.integer({ min: 61_000, max: 62_000 }),
            price: fc.integer({ min: 98, max: 102 }),
            arrival: fc.integer({ min: 0, max: 100 }),
          }),
          { minLength: 80, maxLength: 160 },
        ),
        (changes) => {
          let state = emptyStreamingProjection('bar-history')
          let reference: { bars: readonly ObservedBar[]; minimumObservationMs: number } = {
            bars: [],
            minimumObservationMs: 0,
          }
          const retained: { readonly state: typeof state; readonly hash: string }[] = []
          const digest = (projection: typeof state) =>
            sha256(JSON.stringify(projection, (_key, value: unknown) => (value instanceof Map ? [...value] : value)))
          const prelude = Array.from({ length: 65 * 5 }, (_, index) => ({
            minute: Math.floor(index / 5),
            publication: index,
            price: 100,
            arrival: index,
          }))
          for (const [index, change] of [...prelude, ...changes].entries()) {
            const record = recordFor(index, change.minute, change.publication, change.price)
            const decoded = Result.getOrThrow(decodeRawMarketRecord(record, universe))
            if (decoded.kind !== RawMarketEventKind.Bar) throw new Error('expected bar fixture')
            const recorded = index % 3 === 0
            const bar = recorded
              ? { ...decoded.value, eventAt: new Date(eventTime(change.minute)).toISOString() }
              : decoded.value
            const availableAtMs = start + 1_000_000_000 + change.arrival * 1000
            reference = referenceHistory(
              reference.bars,
              bar,
              availableAtMs,
              index + 1,
              recorded ? sha256(JSON.stringify(bar)) : sha256(record.value),
              reference.minimumObservationMs,
            )
            const previous = state
            state = recorded
              ? incorporateRecordedMarketValue(state, bar, universe, availableAtMs)
              : incorporateMarketRecord(state, record, universe, availableAtMs)
            expect(state.bars.get('AAPL')).toEqual(reference.bars)
            expect(state.minimumObservationMs).toBe(reference.minimumObservationMs)
            expect(state.minimumObservationMs).toBeGreaterThanOrEqual(previous.minimumObservationMs)
            expect(state.sequence).toBe(index + 1)
            expect(state.rejections.size).toBe(0)
            if (index % 100 === 0) {
              for (const history of state.bars.values()) Object.freeze(history)
              retained.push({ state, hash: digest(state) })
            }
          }
          for (const cut of retained) expect(digest(cut.state)).toBe(cut.hash)
        },
      ),
      20,
    )
  }, 150_000)

  test('duplicates, conflicting receipts and invalid offset encodings retain the same bar history', () => {
    const record = recordFor(0, 0, 0, 100)
    const availableAtMs = start + 1_000_000_000
    const initial = incorporateMarketRecord(emptyStreamingProjection('duplicate'), record, universe, availableAtMs)
    const history = initial.bars.get('AAPL')
    expect(history).toHaveLength(1)
    expect(incorporateMarketRecord(initial, record, universe, availableAtMs + 1)).toBe(initial)
    const conflict = incorporateMarketRecord(
      initial,
      { ...record, value: record.value + ' ' },
      universe,
      availableAtMs + 1,
    )
    expect(conflict.bars).toBe(initial.bars)
    expect(conflict.rejections.get(`${record.topic}:0`)?.at(-1)?.reason).toBe('conflicting-immutable-record')
    for (const offset of ['01', '-1', '1.0', '9223372036854775808']) {
      const invalid = incorporateMarketRecord(initial, { ...record, offset }, universe, availableAtMs + 1)
      expect(invalid.bars).toBe(initial.bars)
      expect(invalid.rejections.get(`${record.topic}:0`)?.at(-1)?.reason).toBe('invalid-transport-coordinate')
    }
    expect(initial.bars.get('AAPL')).toBe(history)
  })

  test('full-capacity bar revisions, late minutes, over-cap groups and crypto retention match full-sort reference', () => {
    const multiUniverse: StreamingUniverse = {
      ...universe,
      symbols: ['AAPL', 'MSFT'],
    }
    const barRecordFor = (
      symbol: string,
      index: number,
      minute: number,
      publication: number,
      price: number,
    ): KafkaMarketRecord => {
      const eventTs = new Date(eventTime(minute)).toISOString()
      return {
        topic: multiUniverse.topics.bars,
        partition: index % 2,
        offset: String(1_000_000 + index),
        value: JSON.stringify({
          provider: 'alpaca',
          feed: 'iex',
          delayClass: 'real_time_exchange_only',
          marketSession: 'regular',
          channel: 'bars',
          symbol,
          eventTs,
          ingestTs: new Date(eventTime(minute) + 60_000 + publication * 1000).toISOString(),
          version: 2,
          isFinal: true,
          payload: { o: price, h: 110, l: 90, c: 100, v: 10, vw: 100, n: 2, t: eventTs },
        }),
      }
    }
    const digest = (projection: ReturnType<typeof emptyStreamingProjection>) =>
      sha256(JSON.stringify(projection, (_key, value: unknown) => (value instanceof Map ? [...value] : value)))

    let state = emptyStreamingProjection('full-capacity-revisions')
    const refs = new Map<string, readonly ObservedBar[]>([
      ['AAPL', []],
      ['MSFT', []],
    ])
    let refMin = 0
    let seq = 0
    let offset = 0
    const snapshots: { readonly state: typeof state; readonly hash: string }[] = []

    const applyBar = (symbol: string, minute: number, publication: number, price: number, recorded = false) => {
      const record = barRecordFor(symbol, offset++, minute, publication, price)
      const decoded = Result.getOrThrow(decodeRawMarketRecord(record, multiUniverse))
      if (decoded.kind !== RawMarketEventKind.Bar) throw new Error('expected bar')
      const bar = recorded ? { ...decoded.value, eventAt: new Date(eventTime(minute)).toISOString() } : decoded.value
      const availableAtMs = start + 1_000_000_000 + offset * 100
      seq += 1
      const refNext = referenceHistory(
        refs.get(symbol) ?? [],
        bar,
        availableAtMs,
        seq,
        recorded ? sha256(JSON.stringify(bar)) : sha256(record.value),
        refMin,
      )
      refs.set(symbol, refNext.bars)
      refMin = refNext.minimumObservationMs
      const prevBars = state.bars
      const prevSymbolBars = prevBars.get(symbol)
      if (prevSymbolBars !== undefined) Object.freeze(prevSymbolBars)
      state = recorded
        ? incorporateRecordedMarketValue(state, bar, multiUniverse, availableAtMs)
        : incorporateMarketRecord(state, record, multiUniverse, availableAtMs)
      expect(state.bars.get(symbol)).toEqual(refNext.bars)
      expect(state.minimumObservationMs).toBe(refMin)
      return { prevBars, nextBars: state.bars }
    }

    // Fill AAPL to full 391-minute capacity and MSFT to 10 minutes.
    for (let minute = 0; minute < 391; minute++) applyBar('AAPL', minute, 1, 100)
    for (let minute = 0; minute < 10; minute++) applyBar('MSFT', minute, 1, 100)
    snapshots.push({ state, hash: digest(state) })

    // Revise newest (390), middle (200), and oldest retained (0) minutes across 2..6 revisions (mixed precision & values).
    for (const targetMinute of [390, 200, 0]) {
      for (let pub = 2; pub <= 6; pub++) {
        applyBar('AAPL', targetMinute, pub, pub <= 3 ? 100 : 100 + pub, pub % 2 === 0)
      }
      // Superseded older revision must keep bars map reference identical (ignored disposition).
      const superseded = applyBar('AAPL', targetMinute, 1, 99)
      expect(superseded.nextBars).toBe(superseded.prevBars)
    }
    snapshots.push({ state, hash: digest(state) })

    // Insert a late minute older than the oldest retained minute (minute -1 -> dropped past 391-minute cap),
    // then roll past 391 with a new newest minute (391) and revise an intermediate minute after eviction.
    const dropped = applyBar('AAPL', -1, 1, 100)
    expect(dropped.nextBars).toBe(dropped.prevBars)
    // Externally cloned full-capacity history (uncached WeakMap entry) still drops without replacing state.bars.
    const clonedHistory = state.bars.get('AAPL')!.slice()
    Object.freeze(clonedHistory)
    const clonedState = { ...state, bars: new Map(state.bars).set('AAPL', clonedHistory) }
    const uncachedDropRecord = barRecordFor('AAPL', offset++, -2, 1, 100)
    const uncachedDrop = incorporateMarketRecord(clonedState, uncachedDropRecord, multiUniverse, start + 2_000_000_000)
    expect(uncachedDrop.bars).toBe(clonedState.bars)
    expect(
      uncachedDrop.offsets.get(`${multiUniverse.topics.bars}:0`) ??
        uncachedDrop.offsets.get(`${multiUniverse.topics.bars}:1`),
    ).toBeDefined()
    applyBar('AAPL', 391, 1, 101)
    applyBar('AAPL', 392, 1, 102)
    expect(state.bars.get('AAPL')?.some((entry) => entry.value.eventAt === new Date(eventTime(0)).toISOString())).toBe(
      false,
    )
    // Rolling past minute 0 prunes its evicted-revision key from minimumBarRevisionObservationMs.
    const minute0Key = new Date(eventTime(0)).toISOString().replace('.000Z', '.000000000Z')
    expect(state.minimumBarRevisionObservationMs.get('AAPL')?.has(minute0Key) ?? false).toBe(false)
    // Verify duplicate & conflict detection at head [0] and deep retained revision inside multi-symbol bars.
    const deepBar = state.bars.get('AAPL')?.at(150)
    if (deepBar === undefined) throw new Error('expected deep retained bar')
    const deepConflict = incorporateMarketRecord(
      state,
      {
        topic: deepBar.value.sourceTopic,
        partition: deepBar.value.sourcePartition,
        offset: deepBar.value.sourceOffset,
        value: '{}',
      },
      multiUniverse,
      start + 2_000_000_000,
    )
    expect(
      deepConflict.rejections.get(`${deepBar.value.sourceTopic}:${deepBar.value.sourcePartition}`)?.at(-1)?.reason,
    ).toBe('conflicting-immutable-record')

    // Adversarial externally-constructed over-cap (>4) revision group for an existing minute.
    const target = state.bars.get('MSFT')
    if (target === undefined) throw new Error('expected MSFT bars')
    const targetMinuteEntry = target[0]!
    const overCapExisting: ObservedBar[] = [
      targetMinuteEntry,
      { ...targetMinuteEntry, availableAtMs: targetMinuteEntry.availableAtMs - 10 },
      { ...targetMinuteEntry, availableAtMs: targetMinuteEntry.availableAtMs - 20 },
      { ...targetMinuteEntry, availableAtMs: targetMinuteEntry.availableAtMs - 30 },
      { ...targetMinuteEntry, availableAtMs: targetMinuteEntry.availableAtMs - 40 },
      ...target.slice(1),
    ]
    Object.freeze(overCapExisting)
    const overCapState = { ...state, bars: new Map(state.bars).set('MSFT', overCapExisting) }
    const nextMsftRecord = barRecordFor('MSFT', offset++, 9, 10, 105)
    const decodedMsft = Result.getOrThrow(decodeRawMarketRecord(nextMsftRecord, multiUniverse))
    if (decodedMsft.kind !== RawMarketEventKind.Bar) throw new Error('expected MSFT bar')
    const overCapAvailable = start + 2_000_000_100
    const overCapNext = incorporateMarketRecord(overCapState, nextMsftRecord, multiUniverse, overCapAvailable)
    const overCapRef = referenceHistory(
      overCapExisting,
      decodedMsft.value,
      overCapAvailable,
      overCapState.sequence + 1,
      sha256(nextMsftRecord.value),
      overCapState.minimumObservationMs,
    )
    expect(overCapNext.bars.get('MSFT')).toEqual(overCapRef.bars)
    expect(overCapNext.minimumObservationMs).toBe(overCapRef.minimumObservationMs)

    // Crypto feed ('us') retains 121 minutes (120 + 1).
    const cryptoUniverse: StreamingUniverse = {
      universeId: 'synthetic-crypto-bars',
      universeSymbolHash: 'b'.repeat(64),
      symbols: ['BTC/USD'],
      topics: {
        bars: 'test.crypto.raw',
        quotes: 'test.crypto.raw',
        trades: 'test.crypto.raw',
        features: 'test.crypto.features',
      },
    }
    let cryptoState = emptyStreamingProjection('crypto-bars')
    const cryptoStart = Date.parse('2026-10-12T00:00:00.000Z')
    for (let minute = 0; minute < 125; minute++) {
      const eventTs = new Date(cryptoStart + minute * 60_000).toISOString()
      const record: KafkaMarketRecord = {
        topic: cryptoUniverse.topics.bars,
        partition: 0,
        offset: String(minute),
        value: JSON.stringify({
          provider: 'alpaca',
          feed: 'us',
          delayClass: 'real_time_crypto',
          marketSession: 'continuous',
          channel: 'bars',
          seq: minute + 1,
          symbol: 'BTC/USD',
          eventTs,
          ingestTs: new Date(cryptoStart + (minute + 1) * 60_000).toISOString(),
          version: 2,
          isFinal: true,
          payload: {
            T: 'b',
            S: 'BTC/USD',
            o: 60_000 + minute,
            h: 61_000,
            l: 59_900,
            c: 60_050,
            v: 1,
            vw: 60_025,
            n: 5,
            t: eventTs,
          },
        }),
      }
      cryptoState = incorporateMarketRecord(cryptoState, record, cryptoUniverse, cryptoStart + (minute + 2) * 60_000)
    }
    expect(cryptoState.rejections.size).toBe(0)
    expect(cryptoState.bars.get('BTC/USD')).toHaveLength(121)

    for (const saved of snapshots) expect(digest(saved.state)).toBe(saved.hash)
  })
})
