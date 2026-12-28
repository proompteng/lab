import { expect, test } from 'bun:test'
import { Result } from 'effect'
import fc from 'fast-check'

import { sha256 } from '../../hash'
import { cryptoMarketProfile, currentEquityMarketProfile } from '../../jev/markets'
import { checkProperty } from '../../testing/property-test-support'
import { isLiveMarketRoster, decodeRawMarketRecord, RawMarketEventKind, type StreamingUniverse } from './raw-events'

const universe: StreamingUniverse = {
  universeId: 'timestamp-contract',
  universeSymbolHash: '0'.repeat(64),
  symbols: ['AAPL'],
  topics: { bars: 'bars', quotes: 'quotes', trades: 'trades', features: 'features' },
}
const decode = (eventTs: string, ingestTs: string, source = universe, symbol = 'AAPL') =>
  decodeRawMarketRecord(
    {
      topic: source.topics.quotes,
      partition: 0,
      offset: '1',
      value: JSON.stringify({
        version: 2,
        provider: 'alpaca',
        feed: 'iex',
        delayClass: 'real_time_exchange_only',
        marketSession: 'regular',
        channel: 'quotes',
        symbol,
        eventTs,
        ingestTs,
        payload: { t: eventTs, bp: 200, ap: 200.01, bs: 100, as: 100 },
      }),
    },
    source,
  )

test.each([
  ['2026-09-11T14:00:02Z', '2026-09-11T14:00:02Z', '2026-09-11T14:00:02.000000000Z', '2026-09-11T14:00:02.000000000Z'],
  [
    '2026-09-11T14:00:02.123456789Z',
    '2026-09-11T14:00:02.123456789Z',
    '2026-09-11T14:00:02.123456789Z',
    '2026-09-11T14:00:02.123456789Z',
  ],
  [
    '2026-09-11T14:00:02.1Z',
    '2026-09-11T14:00:02.100000000Z',
    '2026-09-11T14:00:02.100000000Z',
    '2026-09-11T14:00:02.100000000Z',
  ],
  [
    '2026-09-11T14:00:02.123456789Z',
    '2026-09-11T14:00:02.123456790Z',
    '2026-09-11T14:00:02.123456789Z',
    '2026-09-11T14:00:02.123456790Z',
  ],
])('raw timestamps preserve equal and independent instants: %s / %s', (eventTs, ingestTs, eventAt, ingestedAt) => {
  const decoded = Result.getOrThrow(decode(eventTs, ingestTs))
  expect(decoded.kind).toBe(RawMarketEventKind.Quote)
  if (decoded.kind !== RawMarketEventKind.Quote) throw new Error('quote expected')
  expect(decoded.value.eventAt).toBe(eventAt)
  expect(decoded.value.ingestedAt).toBe(ingestedAt)
})

test.each(['invalid', '2026-02-30T14:00:02Z', '2026-09-11T14:00:02.1234567890Z', '2026-09-11T14:00:02+00:00'])(
  'raw timestamps reject invalid equal and independent ingestion values: %s',
  (invalid) => {
    expect(Result.isFailure(decode(invalid, invalid))).toBe(true)
    expect(Result.isFailure(decode('2026-09-11T14:00:02Z', invalid))).toBe(true)
  },
)

test.each([
  { bp: 718.33, bs: 280, ap: 0, as: 0 },
  { bp: 0, bs: 0, ap: 718.34, as: 280 },
  { bp: 0, bs: 0, ap: 0, as: 0 },
])('a missing quote side remains observed market data: %j', (payload) => {
  const at = '2026-10-20T20:24:00.778607188Z'
  const result = Result.getOrThrow(
    decodeRawMarketRecord(
      {
        topic: 'quotes',
        partition: 0,
        offset: '42',
        value: JSON.stringify({
          version: 2,
          provider: 'alpaca',
          feed: 'iex',
          delayClass: 'real_time_exchange_only',
          marketSession: 'post',
          channel: 'quotes',
          symbol: 'AAPL',
          eventTs: at,
          ingestTs: at,
          payload: { ...payload, t: at },
        }),
      },
      universe,
    ),
  )
  expect(result.kind).toBe(RawMarketEventKind.Quote)
  if (result.kind !== RawMarketEventKind.Quote) throw new Error('Withdrawal must replace the previous quote')
  expect([result.value.bidPrice, result.value.bidSize, result.value.askPrice, result.value.askSize]).toEqual([
    payload.bp,
    payload.bs,
    payload.ap,
    payload.as,
  ])
})

test.each([
  { bp: -1, bs: 0, ap: 718.34, as: 10 },
  { bp: 0, bs: 10, ap: 718.34, as: 10 },
  { bp: 718.33, bs: 10, ap: 0, as: 10 },
  { bp: 718.35, bs: 10, ap: 718.34, as: 10 },
])('contradictory or crossed quote sides still reject the input: %j', (payload) => {
  const at = '2026-10-20T20:24:00.778607188Z'
  expect(
    Result.isFailure(
      decodeRawMarketRecord(
        {
          topic: 'quotes',
          partition: 0,
          offset: '42',
          value: JSON.stringify({
            version: 2,
            provider: 'alpaca',
            feed: 'iex',
            delayClass: 'real_time_exchange_only',
            marketSession: 'post',
            channel: 'quotes',
            symbol: 'AAPL',
            eventTs: at,
            ingestTs: at,
            payload: { ...payload, t: at },
          }),
        },
        universe,
      ),
    ),
  ).toBe(true)
})

test('property: every live IEX roster rotation respects the Basic cap across all equity sources', () => {
  const pool = [...currentEquityMarketProfile.universe, ...Array.from({ length: 40 }, (_, i) => 'SYM' + i)]
  const crypto = {
    universeId: cryptoMarketProfile.universeId,
    universeSymbolHash: cryptoMarketProfile.universeSymbolHash,
    symbols: cryptoMarketProfile.universe,
    topics: { ...cryptoMarketProfile.sourceTopics, features: cryptoMarketProfile.streamingInput.featureTopic },
  }
  const source = (symbols: readonly string[], index: number) => ({
    universeId: 'iex-' + index,
    universeSymbolHash: sha256(symbols.join(',')),
    symbols,
    topics: { bars: 'bars' + index, quotes: 'quotes' + index, trades: 'trades' + index, features: 'features' + index },
  })
  const at = '2026-09-11T14:00:02Z'
  checkProperty(
    'iex-basic-rotations',
    fc.property(
      fc.array(fc.shuffledSubarray(pool, { minLength: 1 }), { minLength: 2, maxLength: 12 }),
      fc.nat(),
      (rotations, split) => {
        let active = [source(currentEquityMarketProfile.universe, 0)]
        expect(isLiveMarketRoster([...active, crypto])).toBe(true)
        for (const symbols of [pool.slice(0, 30), pool.slice(0, 31), ...rotations]) {
          const boundary = 1 + (split % symbols.length)
          const proposed = [symbols.slice(0, boundary), symbols.slice(boundary)]
            .filter((part) => part.length > 0)
            .map(source)
          const allowed = isLiveMarketRoster([...proposed, crypto])
          expect(allowed).toBe(symbols.length <= 30)
          if (!allowed) continue
          const retired = active.flatMap((s) => s.symbols).find((symbol) => !symbols.includes(symbol))
          active = proposed
          expect(active.flatMap((s) => s.symbols).length).toBeLessThanOrEqual(30)
          for (const current of active) {
            expect(Result.getOrThrow(decode(at, at, current, current.symbols[0])).kind).toBe(RawMarketEventKind.Quote)
            if (retired !== undefined) expect(Result.isFailure(decode(at, at, current, retired))).toBe(true)
          }
        }
      },
    ),
  )
})

test('fast equity decoder rejects invalid optional source, seq, crossed quotes, bad OHLC, bad VWAP, and timestamp skew identically', () => {
  const at = '2026-09-11T14:00:02.000Z'
  const frozenUniverse: StreamingUniverse = Object.freeze({
    ...universe,
    symbols: Object.freeze(['AAPL']),
  })
  const makeQuote = (overrides: Record<string, unknown>, payloadOverrides: Record<string, unknown> = {}) => ({
    version: 2,
    provider: 'alpaca',
    feed: 'iex',
    delayClass: 'real_time_exchange_only',
    marketSession: 'regular',
    channel: 'quotes',
    symbol: 'AAPL',
    eventTs: at,
    ingestTs: at,
    ...overrides,
    payload: { t: at, bp: 200, ap: 200.01, bs: 100, as: 100, ...payloadOverrides },
  })
  const valid = decodeRawMarketRecord(
    {
      topic: 'quotes',
      partition: 0,
      offset: '1',
      timestampMs: Date.parse(at),
      value: JSON.stringify(makeQuote({ source: 'iex', seq: 1 })),
    },
    frozenUniverse,
  )
  expect(Result.isSuccess(valid) && valid.success.kind).toBe(RawMarketEventKind.Quote)

  const invalidRecords = [
    { topic: 'quotes', partition: 0, offset: '1', value: JSON.stringify(makeQuote({ source: 123 })) },
    { topic: 'quotes', partition: 0, offset: '1', value: JSON.stringify(makeQuote({ seq: 0 })) },
    { topic: 'quotes', partition: 0, offset: '1', value: JSON.stringify(makeQuote({ seq: 1.5 })) },
    { topic: 'quotes', partition: 0, offset: '1', value: JSON.stringify(makeQuote({}, { bp: 201, ap: 200 })) },
    {
      topic: 'quotes',
      partition: 0,
      offset: '1',
      timestampMs: Date.parse(at) + 5_001,
      value: JSON.stringify(makeQuote({})),
    },
    {
      topic: 'bars',
      partition: 0,
      offset: '1',
      value: JSON.stringify({
        ...makeQuote({ channel: 'bars' }),
        payload: { t: at, o: 100, h: 99, l: 98, c: 99, v: 10, vw: 98.5 },
      }),
    },
    {
      topic: 'bars',
      partition: 0,
      offset: '1',
      value: JSON.stringify({
        ...makeQuote({ channel: 'bars' }),
        payload: { t: at, o: 100, h: 101, l: 99, c: 100, v: 10, vw: 102 },
      }),
    },
  ]
  for (const rec of invalidRecords) {
    expect(Result.isFailure(decodeRawMarketRecord(rec, frozenUniverse))).toBe(true)
  }
})
