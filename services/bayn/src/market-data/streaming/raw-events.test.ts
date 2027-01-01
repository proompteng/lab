import { expect, test } from 'bun:test'
import { Result, Schema } from 'effect'
import fc from 'fast-check'

import { sha256 } from '../../hash'
import { cryptoMarketProfile, currentEquityMarketProfile } from '../../jev/markets'
import { checkProperty } from '../../testing/property-test-support'
import {
  BarPayloadSchema,
  decodeRawBarPayload,
  decodeRawEnvelope,
  decodeRawMarketRecord,
  decodeRawQuotePayload,
  decodeRawTradePayload,
  EnvelopeSchema,
  isLiveMarketRoster,
  QuotePayloadSchema,
  RawMarketEventKind,
  TradePayloadSchema,
  type StreamingUniverse,
} from './raw-events'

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

const assertMatchesEffectSchema = <A>(
  fast: (raw: unknown) => Result.Result<A, unknown>,
  schema: Schema.Codec<A, A>,
  samples: readonly unknown[],
) => {
  const reference = Schema.decodeUnknownResult(schema)
  for (const sample of samples) {
    const actual = fast(sample)
    const expected = reference(sample)
    expect(Result.isSuccess(actual)).toBe(Result.isSuccess(expected))
    if (Result.isSuccess(actual) && Result.isSuccess(expected)) {
      expect(actual.success).toEqual(expected.success)
      expect(JSON.stringify(actual.success)).toBe(JSON.stringify(expected.success))
    } else if (Result.isFailure(actual) && Result.isFailure(expected)) {
      expect(String(actual.failure)).toBe(String(expected.failure))
    }
  }
}

test('fast-path Envelope, Bar, Quote, and Trade payload decoders match Effect Schema byte-for-byte', () => {
  const ts = '2026-09-11T14:00:02.123456789Z'
  assertMatchesEffectSchema(decodeRawEnvelope, EnvelopeSchema, [
    {
      provider: 'alpaca',
      feed: 'iex',
      delayClass: 'real_time_exchange_only',
      marketSession: 'regular',
      channel: 'quotes',
      symbol: 'AAPL',
      eventTs: ts,
      ingestTs: ts,
      version: 2,
      payload: { bp: 100, bs: 10, ap: 100.01, as: 10, t: ts },
    },
    {
      provider: 'alpaca',
      feed: 'us',
      delayClass: 'real_time_crypto',
      marketSession: 'continuous',
      channel: 'bars',
      source: 'ws',
      seq: 42,
      symbol: 'BTC/USD',
      eventTs: ts,
      ingestTs: ts,
      version: 2,
      isFinal: false,
      payload: { o: 1, h: 2, l: 1, c: 2, v: 3, t: ts },
      extraExcessField: 'must-be-stripped',
    },
    {
      provider: 'alpaca',
      feed: 'iex',
      delayClass: 'real_time_exchange_only',
      marketSession: 'pre',
      channel: 'trades',
      symbol: 'AAPL',
      eventTs: ts,
      ingestTs: ts,
      version: 2,
      isFinal: undefined,
      payload: null,
    },
    // Invalid cases must fall back to Effect Schema with identical errors.
    null,
    'not-an-object',
    { provider: 'polygon', version: 2 },
    {
      provider: 'alpaca',
      feed: 'iex',
      delayClass: 'real_time_exchange_only',
      marketSession: 'regular',
      channel: 'quotes',
      source: undefined,
      symbol: 'AAPL',
      eventTs: ts,
      ingestTs: ts,
      version: 2,
      payload: {},
    },
    {
      provider: 'alpaca',
      feed: 'iex',
      delayClass: 'real_time_exchange_only',
      marketSession: 'regular',
      channel: 'quotes',
      seq: 0,
      symbol: 'AAPL',
      eventTs: ts,
      ingestTs: ts,
      version: 2,
      payload: {},
    },
    {
      provider: 'alpaca',
      feed: 'iex',
      delayClass: 'real_time_exchange_only',
      marketSession: 'regular',
      channel: 'quotes',
      seq: 1.5,
      symbol: 'AAPL',
      eventTs: ts,
      ingestTs: ts,
      version: 2,
      payload: {},
    },
    {
      provider: 'alpaca',
      feed: 'iex',
      delayClass: 'real_time_exchange_only',
      marketSession: 'regular',
      channel: 'quotes',
      symbol: 'AAPL',
      eventTs: ts,
      ingestTs: ts,
      version: 3,
      payload: {},
    },
  ])

  assertMatchesEffectSchema(decodeRawBarPayload, BarPayloadSchema, [
    { o: 100, h: 102, l: 99, c: 101, v: 500, t: ts },
    { o: 100, h: 102, l: 99, c: 101, v: 500, vw: 100.5, n: 12, t: ts, excess: 99 },
    { o: 100, h: 102, l: 99, c: 101, v: 0, vw: null, n: null, t: ts },
    { o: 100, h: 102, l: 99, c: 101, v: 0, vw: undefined, n: undefined, t: ts },
    { o: Number.NaN, h: 102, l: 99, c: 101, v: 500, t: ts },
    { o: 100, h: Number.POSITIVE_INFINITY, l: 99, c: 101, v: 500, t: ts },
    { o: 100, h: 102, l: 99, c: 101, v: 500, n: -1, t: ts },
    { o: 100, h: 102, l: 99, c: 101, v: 500, n: 1.25, t: ts },
    null,
  ])

  assertMatchesEffectSchema(decodeRawQuotePayload, QuotePayloadSchema, [
    { bp: 200, bs: 100, ap: 200.01, as: 120, t: ts },
    { S: 'AAPL', bp: 200, bs: 100, ap: 200.01, as: 120, t: ts, extra: true },
    { S: undefined, bp: 200, bs: 100, ap: 200.01, as: 120, t: ts },
    { bp: Number.NaN, bs: 100, ap: 200.01, as: 120, t: ts },
    { bp: '200', bs: 100, ap: 200.01, as: 120, t: ts },
    null,
  ])

  assertMatchesEffectSchema(decodeRawTradePayload, TradePayloadSchema, [
    { p: 200.05, s: 50, t: ts },
    { i: 12345, p: 200.05, s: 50, t: ts, extra: 'drop' },
    { i: '98765432109876543210', p: 200.05, s: 50, t: ts },
    { i: null, p: 200.05, s: 50, t: ts },
    { i: undefined, p: 200.05, s: 50, t: ts },
    { i: Number.NaN, p: 200.05, s: 50, t: ts },
    { p: Number.POSITIVE_INFINITY, s: 50, t: ts },
    { p: 200.05, s: '50', t: ts },
    null,
  ])
})

test('property: fast-path raw payload decoders agree with Effect Schema across randomized valid and malformed inputs', () => {
  const finiteNum = fc.double({ min: -1e6, max: 1e6, noNaN: true, noDefaultInfinity: true })
  checkProperty(
    'raw-fast-decoder-parity',
    fc.property(
      fc.record({
        bp: fc.oneof(finiteNum, fc.constant(Number.NaN), fc.constant('bad')),
        bs: finiteNum,
        ap: finiteNum,
        as: finiteNum,
        t: fc.oneof(fc.constant('2026-09-11T14:00:02.123456789Z'), fc.integer()),
      }),
      fc.record({
        i: fc.oneof(fc.constant(undefined), fc.constant(null), fc.integer(), fc.string(), fc.constant(Number.NaN)),
        p: finiteNum,
        s: finiteNum,
        t: fc.constant('2026-09-11T14:00:02.123456789Z'),
      }),
      (quoteCandidate, tradeCandidate) => {
        assertMatchesEffectSchema(decodeRawQuotePayload, QuotePayloadSchema, [quoteCandidate])
        assertMatchesEffectSchema(decodeRawTradePayload, TradePayloadSchema, [tradeCandidate])
      },
    ),
    60,
  )
})
