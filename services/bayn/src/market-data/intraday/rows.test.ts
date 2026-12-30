import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import {
  decodeGeneratedIntradayBarRow,
  decodeGeneratedIntradayBarRows,
  decodeGeneratedIntradayQuoteRows,
  decodeGeneratedIntradayTradeRows,
  decodeIntradayArchiveWatermarkRows,
  decodeIntradayBarRows,
  decodeIntradayQuoteRows,
  decodeIntradayTradeRows,
} from './rows'

const identity = {
  provider: 'alpaca',
  universe_id: 'torghut-core-equity-v1',
  universe_symbol_hash: 'a'.repeat(64),
  feed: 'sip',
  market_session: 'regular',
  delay_class: 'real_time_consolidated',
  symbol: 'NVDA',
  event_at: '2026-08-18T13:35:15.123456789Z',
  ingested_at: '2026-08-18T13:35:15.223456789Z',
  source_topic: 'torghut.quotes.v1',
  source_partition: '0',
  source_offset: '42',
  schema_version: '1',
} as const

describe('intraday archive row decoding', () => {
  test('reused decoders preserve strict failures without contaminating later reads', () => {
    const quote = { ...identity, bid_price: '100.01', bid_size: '12', ask_price: '100.02', ask_size: '13' }
    const watermark = { source_topic: identity.source_topic, source_partition: '0', inclusive_last_offset: '42' }
    for (let attempt = 0; attempt < 3; attempt++) {
      const invalidQuote = decodeIntradayQuoteRows([quote, { ...quote, ask_price: 'NaN' }])
      if (Result.isSuccess(invalidQuote)) throw new Error('non-finite quote was accepted')
      expect(invalidQuote.failure.reason).toBe('rows')
      expect(invalidQuote.failure.message).toBe('intraday quotes rows do not match the archive contract')
      expect(invalidQuote.failure.cause).toBeDefined()
      expect(Result.isFailure(decodeIntradayArchiveWatermarkRows([{ ...watermark, extra: true }]))).toBe(true)
      expect(Result.getOrThrow(decodeIntradayQuoteRows([quote]))).toEqual([quote])
      expect(Result.getOrThrow(decodeIntradayArchiveWatermarkRows([watermark]))).toEqual([watermark])
      expect(Result.getOrThrow(decodeIntradayQuoteRows([]))).toEqual([])
    }
  })

  test('enforces the archived bar market invariants', () => {
    const bar = {
      ...identity,
      event_at: '2026-08-18T13:35:00.000Z',
      ingested_at: '2026-08-18T13:36:00.000Z',
      source_topic: 'torghut.bars.v1',
      channel: 'bars',
      is_final: '1',
      open: '100.00',
      high: '101.00',
      low: '99.50',
      close: '100.50',
      volume: '1000',
      vwap: '100.25',
      trade_count: '50',
    } as const
    expect(Result.isSuccess(decodeIntradayBarRows([bar]))).toBe(true)
    expect(Result.isFailure(decodeIntradayBarRows([{ ...bar, open: '0' }]))).toBe(true)
    expect(Result.isFailure(decodeIntradayBarRows([{ ...bar, high: '100.49' }]))).toBe(true)
    expect(Result.isFailure(decodeIntradayBarRows([{ ...bar, low: '100.01' }]))).toBe(true)
    expect(Result.isFailure(decodeIntradayBarRows([{ ...bar, volume: '-1' }]))).toBe(true)
    expect(Result.isFailure(decodeIntradayBarRows([{ ...bar, vwap: '0' }]))).toBe(true)
    expect(Result.isFailure(decodeIntradayBarRows([{ ...bar, delay_class: 'delayed_15m_consolidated' }]))).toBe(true)
  })

  test('accepts finite numeric strings and rejects non-finite market values', () => {
    const quote = {
      ...identity,
      bid_price: '100.01',
      bid_size: '12',
      ask_price: '100.02',
      ask_size: '13',
    }
    expect(Result.isSuccess(decodeIntradayQuoteRows([quote]))).toBe(true)
    expect(Result.isFailure(decodeIntradayQuoteRows([{ ...quote, ask_price: 'NaN' }]))).toBe(true)
    expect(Result.isFailure(decodeIntradayQuoteRows([{ ...quote, bid_size: 'Infinity' }]))).toBe(true)
    expect(Result.isFailure(decodeIntradayQuoteRows([{ ...quote, ask_size: ' 13' }]))).toBe(true)
    expect(Result.isFailure(decodeIntradayQuoteRows([{ ...quote, bid_price: '0' }]))).toBe(true)
    expect(Result.isFailure(decodeIntradayQuoteRows([{ ...quote, ask_price: '-1' }]))).toBe(true)
    expect(Result.isFailure(decodeIntradayQuoteRows([{ ...quote, bid_size: '-1' }]))).toBe(true)
    expect(Result.isFailure(decodeIntradayQuoteRows([{ ...quote, ask_size: '-1' }]))).toBe(true)
    expect(Result.isFailure(decodeIntradayQuoteRows([{ ...quote, bid_price: '100.03' }]))).toBe(true)
    expect(Result.isFailure(decodeIntradayQuoteRows([{ ...quote, delay_class: 'delayed_15m_consolidated' }]))).toBe(
      true,
    )

    const trade = {
      ...identity,
      source_topic: 'torghut.trades.v1',
      price: '100.015',
      size: '5',
    }
    expect(Result.isSuccess(decodeIntradayTradeRows([trade]))).toBe(true)
    expect(Result.isFailure(decodeIntradayTradeRows([{ ...trade, price: '-Infinity' }]))).toBe(true)
    expect(Result.isFailure(decodeIntradayTradeRows([{ ...trade, price: '0' }]))).toBe(true)
    expect(Result.isFailure(decodeIntradayTradeRows([{ ...trade, size: '-1' }]))).toBe(true)
    expect(Result.isFailure(decodeIntradayTradeRows([{ ...trade, delay_class: 'real_time_exchange_only' }]))).toBe(true)
  })

  test('fast row decoders preserve strict/generated parity, detached copies, and native_payload semantics', () => {
    const bar = {
      ...identity,
      event_at: '2026-08-18T13:35:00.000Z',
      ingested_at: '2026-08-18T13:36:00.000Z',
      source_topic: 'torghut.bars.v1',
      channel: 'bars' as const,
      is_final: 1 as const,
      open: 100,
      high: 101,
      low: 99.5,
      close: 100.5,
      volume: 0,
      vwap: null,
      trade_count: null,
    }
    const quote = {
      ...identity,
      bid_price: 0,
      bid_size: 0,
      ask_price: 100.02,
      ask_size: 13,
    }
    const trade = {
      ...identity,
      source_topic: 'torghut.trades.v1',
      price: 100.015,
      size: 5,
    }

    const hideTopicAndAddExtra = (row: object) =>
      Object.defineProperty({ ...row, extra: true }, 'source_topic', { enumerable: false })
    const watermark = { source_topic: identity.source_topic, source_partition: '0', inclusive_last_offset: '42' }
    expect(Result.isFailure(decodeIntradayBarRows([hideTopicAndAddExtra(bar)]))).toBe(true)
    expect(Result.isFailure(decodeIntradayQuoteRows([hideTopicAndAddExtra(quote)]))).toBe(true)
    expect(Result.isFailure(decodeIntradayTradeRows([hideTopicAndAddExtra(trade)]))).toBe(true)
    expect(Result.isFailure(decodeIntradayArchiveWatermarkRows([hideTopicAndAddExtra(watermark)]))).toBe(true)

    // Detached copy: mutating input does not mutate decoded output.
    const snapshots = [bar, { ...bar, native_payload: '{}' }]
    const reads: string[] = []
    const archived = new Proxy(snapshots, {
      get(rows, key, receiver) {
        if (key === '0' || key === '1') reads.push(key)
        return Reflect.get(rows, key, receiver)
      },
    })
    expect(Result.getOrThrow(decodeIntradayBarRows(archived))).toEqual(snapshots)
    expect(reads).toEqual(['0', '1'])

    const mutableBar = { ...bar }
    const decodedBar = Result.getOrThrow(decodeIntradayBarRows([mutableBar]))[0]!
    mutableBar.open = 999
    expect(decodedBar.open).toBe(100)
    expect(Object.hasOwn(decodedBar, 'native_payload')).toBe(false)

    // Single-row generated decoder matches array decoder.
    const singleBar = Result.getOrThrow(decodeGeneratedIntradayBarRow(bar))
    expect(singleBar).toEqual(Result.getOrThrow(decodeGeneratedIntradayBarRows([bar]))[0]!)

    // native_payload: undefined must fail in both archive and generated decoders.
    const barWithUndefinedNative = { ...bar, native_payload: undefined }
    expect(Result.isFailure(decodeIntradayBarRows([barWithUndefinedNative]))).toBe(true)
    expect(Result.isFailure(decodeGeneratedIntradayBarRows([barWithUndefinedNative]))).toBe(true)
    expect(Result.isFailure(decodeGeneratedIntradayBarRow(barWithUndefinedNative))).toBe(true)

    // Excess properties rejected by archive decoders, stripped by generated decoders.
    const barWithExcess = { ...bar, extra_field: true }
    const quoteWithExcess = { ...quote, extra_field: true }
    const tradeWithExcess = { ...trade, extra_field: true }
    expect(Result.isFailure(decodeIntradayBarRows([barWithExcess]))).toBe(true)
    expect(Result.isFailure(decodeIntradayQuoteRows([quoteWithExcess]))).toBe(true)
    expect(Result.isFailure(decodeIntradayTradeRows([tradeWithExcess]))).toBe(true)
    expect(Object.hasOwn(Result.getOrThrow(decodeGeneratedIntradayBarRows([barWithExcess]))[0]!, 'extra_field')).toBe(
      false,
    )
    expect(
      Object.hasOwn(Result.getOrThrow(decodeGeneratedIntradayQuoteRows([quoteWithExcess]))[0]!, 'extra_field'),
    ).toBe(false)
    expect(
      Object.hasOwn(Result.getOrThrow(decodeGeneratedIntradayTradeRows([tradeWithExcess]))[0]!, 'extra_field'),
    ).toBe(false)

    // Valid withdrawn quote side (0 price with 0 size) accepted; 0 price with >0 size rejected.
    expect(Result.isSuccess(decodeIntradayQuoteRows([quote]))).toBe(true)
    expect(Result.isFailure(decodeIntradayQuoteRows([{ ...quote, bid_size: 1 }]))).toBe(true)

    // Crypto rows require native_payload string.
    const cryptoTrade = {
      ...trade,
      feed: 'us' as const,
      market_session: 'continuous' as const,
      delay_class: 'real_time_crypto' as const,
      native_payload: '{"T":"t"}',
    }
    expect(Result.isSuccess(decodeIntradayTradeRows([cryptoTrade]))).toBe(true)
    const { native_payload: _omitted, ...cryptoWithoutNative } = cryptoTrade
    expect(Result.isFailure(decodeIntradayTradeRows([cryptoWithoutNative]))).toBe(true)

    // Non-plain object prototype falls back cleanly to Schema decoder.
    const protoBar = Object.create(null)
    Object.assign(protoBar, bar)
    expect(Result.getOrThrow(decodeIntradayBarRows([protoBar]))[0]).toEqual(bar)
    expect(Result.isFailure(decodeIntradayBarRows([null]))).toBe(true)
    expect(Result.isFailure(decodeIntradayBarRows([{ ...bar, open: '\u00a0100' }]))).toBe(true)
  })
})
