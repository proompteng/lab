import { describe, expect, test } from 'bun:test'
import { Result, Schema } from 'effect'
import fc from 'fast-check'

import {
  HftOfiGateDecisionSchema,
  HftOfiQuoteBucketSchema,
  HftOfiRejectionReason,
  HftOfiSide,
  defaultHftOfiGatePolicy,
  evaluateHftOfiGate,
  neutralFallbackHftOfiGatePolicy,
  HftOfiTradeBucketSchema,
} from '../../jev/hft-ofi-gate'
import { quantityScale } from '../../quantity'
import { strictParseOptions } from '../../schemas'
import { checkProperty } from '../../testing/property-test-support'
import { streamingFixture } from '../../testing/streaming-market-fixture'
import type { IntradayQuote, IntradayTrade } from '../intraday/model'
import { intradayInstantNanos } from '../intraday/time'
import { persistIntradayRecordRows } from '../intraday/verification'
import {
  HFT_OFI_DEFAULT_BUCKET_DURATION_MS,
  HFT_OFI_DEFAULT_MAX_BUCKETS_PER_SYMBOL,
  buildHftOfiGateCandidate,
  classifyTickSignedVolumeAtoms,
  computeCksOfiDeltaAtoms,
  emptyHftOfiProjection,
  evaluateHftOfiGateFromBuckets,
  incorporateHftOfiQuoteTick,
  incorporateHftOfiTradeTick,
  incorporateStreamingQuote,
  incorporateStreamingTrade,
  priceNumberToExactMicros,
  readHftOfiSymbolBuckets,
  selectCompletedHftOfiQuoteBuckets,
  selectCompletedHftOfiTradeBuckets,
  selectTrailingCompleted5sTradeRange,
  sizeNumberToExactAtoms,
} from './hft-ofi-buckets'
import { emptyStreamingProjection, incorporateMarketRecord } from './projection'
import { compactStreamingProjection } from './query-cut'
import type { KafkaMarketRecord, StreamingUniverse } from './raw-events'
import { reproduceStreamingSnapshot } from './replay'
import {
  buildHftOfiGateCandidateFromCut,
  buildHftOfiGateCandidateFromProjection,
  constructStreamingSnapshot,
  evaluateStreamingHftOfiGate,
  readStreamingHftOfiBuckets,
} from './snapshot'

const BASE_ISO = '2026-11-24T14:51:00.000Z'
const BASE_MS = Date.parse(BASE_ISO)
const BASE_NANOS = intradayInstantNanos(BASE_ISO)

const isoAt = (offsetMs: number): string => new Date(BASE_MS + offsetMs).toISOString()
const nanosAt = (offsetMs: number, extraNanos = 0n): bigint => BASE_NANOS + BigInt(offsetMs) * 1_000_000n + extraNanos

const makeQuoteTick = (
  symbol: string,
  offsetMs: number,
  bidPriceMicros: bigint,
  askPriceMicros: bigint,
  bidSizeAtoms: bigint,
  askSizeAtoms: bigint,
  options?: {
    readonly extraNanos?: bigint
    readonly availableAtMs?: number
    readonly topic?: string
    readonly partition?: number
    readonly offset?: string
  },
) => ({
  symbol,
  eventAtNanos: nanosAt(offsetMs, options?.extraNanos ?? 0n),
  availableAtMs: options?.availableAtMs ?? BASE_MS + offsetMs,
  bidPriceMicros,
  askPriceMicros,
  bidSizeAtoms,
  askSizeAtoms,
  ...(options?.offset === undefined
    ? {}
    : {
        coordinate: {
          sourceTopic: options.topic ?? 'torghut.quotes.v1',
          sourcePartition: options.partition ?? 0,
          sourceOffset: options.offset,
        },
      }),
})

const makeTradeTick = (
  symbol: string,
  offsetMs: number,
  priceMicros: bigint,
  sizeAtoms: bigint,
  options?: {
    readonly extraNanos?: bigint
    readonly availableAtMs?: number
    readonly topic?: string
    readonly partition?: number
    readonly offset?: string
  },
) => ({
  symbol,
  eventAtNanos: nanosAt(offsetMs, options?.extraNanos ?? 0n),
  availableAtMs: options?.availableAtMs ?? BASE_MS + offsetMs,
  priceMicros,
  sizeAtoms,
  ...(options?.offset === undefined
    ? {}
    : {
        coordinate: {
          sourceTopic: options.topic ?? 'torghut.trades.v1',
          sourcePartition: options.partition ?? 0,
          sourceOffset: options.offset,
        },
      }),
})

const assertQuoteBucketSchema = (bucket: unknown) => {
  expect(Result.isSuccess(Schema.decodeUnknownResult(HftOfiQuoteBucketSchema, strictParseOptions)(bucket))).toBe(true)
}

const assertTradeBucketSchema = (bucket: unknown) => {
  expect(Result.isSuccess(Schema.decodeUnknownResult(HftOfiTradeBucketSchema, strictParseOptions)(bucket))).toBe(true)
}

const assertDecisionSchema = (decision: unknown) => {
  expect(Result.isSuccess(Schema.decodeUnknownResult(HftOfiGateDecisionSchema, strictParseOptions)(decision))).toBe(
    true,
  )
}

describe('hft-ofi-buckets', () => {
  test('validates bucket configuration and defaults', () => {
    const empty = emptyHftOfiProjection()
    expect(empty.bucketDurationMs).toBe(HFT_OFI_DEFAULT_BUCKET_DURATION_MS)
    expect(empty.maxBucketsPerSymbol).toBe(HFT_OFI_DEFAULT_MAX_BUCKETS_PER_SYMBOL)
    expect(empty.quotes.size).toBe(0)
    expect(empty.trades.size).toBe(0)

    expect(() => emptyHftOfiProjection({ bucketDurationMs: 0, maxBucketsPerSymbol: 12 })).toThrow(RangeError)
    expect(() => emptyHftOfiProjection({ bucketDurationMs: 60_001, maxBucketsPerSymbol: 12 })).toThrow(RangeError)
    expect(() => emptyHftOfiProjection({ bucketDurationMs: 5_000, maxBucketsPerSymbol: 0 })).toThrow(RangeError)
    expect(() => emptyHftOfiProjection({ bucketDurationMs: 5_000, maxBucketsPerSymbol: 121 })).toThrow(RangeError)
  })

  test('computes all 9 exact-BigInt CKS OFI transition cases and resets on UTC day boundaries', () => {
    const prev = {
      bidPriceMicros: 100_000_000n,
      askPriceMicros: 100_020_000n,
      bidSizeAtoms: 300n,
      askSizeAtoms: 200n,
    }
    expect(computeCksOfiDeltaAtoms(null, prev)).toBe(0n)

    const bidDeltas: readonly (readonly [bigint, bigint, bigint])[] = [
      [100_010_000n, 450n, 450n], // bid up -> +currBidSize
      [100_000_000n, 450n, 150n], // bid eq -> currBidSize - prevBidSize
      [99_990_000n, 450n, -300n], // bid down -> -prevBidSize
    ]
    const askDeltas: readonly (readonly [bigint, bigint, bigint])[] = [
      [100_030_000n, 120n, 200n], // ask up -> +prevAskSize
      [100_020_000n, 120n, 80n], // ask eq -> prevAskSize - currAskSize
      [100_010_000n, 120n, -120n], // ask down -> -currAskSize
    ]
    for (const [bidPriceMicros, bidSizeAtoms, expectedBid] of bidDeltas) {
      for (const [askPriceMicros, askSizeAtoms, expectedAsk] of askDeltas) {
        expect(computeCksOfiDeltaAtoms(prev, { bidPriceMicros, askPriceMicros, bidSizeAtoms, askSizeAtoms })).toBe(
          expectedBid + expectedAsk,
        )
      }
    }

    // Verify UTC day boundary reset matches ClickHouse signal.intraday_quotes_v1 (416/416 resets)
    const day1End = intradayInstantNanos('2026-11-16T23:59:58.000Z')
    const day2Start = intradayInstantNanos('2026-11-17T00:00:01.000Z')
    let state = emptyHftOfiProjection()
    state = incorporateHftOfiQuoteTick(state, {
      symbol: 'AAPL',
      eventAtNanos: day1End,
      availableAtMs: Date.parse('2026-11-16T23:59:58.000Z'),
      bidPriceMicros: 356_850_000n,
      askPriceMicros: 374_850_000n,
      bidSizeAtoms: 80n,
      askSizeAtoms: 40n,
    })
    state = incorporateHftOfiQuoteTick(state, {
      symbol: 'AAPL',
      eventAtNanos: day2Start,
      availableAtMs: Date.parse('2026-11-17T00:00:01.000Z'),
      bidPriceMicros: 350_000_000n,
      askPriceMicros: 355_000_000n,
      bidSizeAtoms: 120n,
      askSizeAtoms: 60n,
    })
    const day2Buckets = selectCompletedHftOfiQuoteBuckets(state, 'AAPL', '2026-11-17T00:00:05.000Z')
    expect(day2Buckets).toHaveLength(2)
    expect(day2Buckets[0]?.cksOfiAtoms).toBe('0')
    expect(day2Buckets[1]?.cksOfiAtoms).toBe('0')
  })

  test('signs trades with strict tick rule (zero-tick contributes zero) and resets across UTC days', () => {
    expect(classifyTickSignedVolumeAtoms(null, 357_460_000n, 10n)).toEqual({ uptickAtoms: 0n, downtickAtoms: 0n })
    expect(classifyTickSignedVolumeAtoms(357_460_000n, 357_550_000n, 10n)).toEqual({
      uptickAtoms: 10n,
      downtickAtoms: 0n,
    })
    expect(classifyTickSignedVolumeAtoms(357_550_000n, 357_400_000n, 10n)).toEqual({
      uptickAtoms: 0n,
      downtickAtoms: 10n,
    })
    expect(classifyTickSignedVolumeAtoms(357_400_000n, 357_400_000n, 25n)).toEqual({
      uptickAtoms: 0n,
      downtickAtoms: 0n,
    })

    // Multi-trade bucket + zero-tick + UTC day reset
    const day1 = intradayInstantNanos('2026-11-16T23:59:56.000Z')
    const day2 = intradayInstantNanos('2026-11-17T00:00:02.000Z')
    let state = emptyHftOfiProjection()
    state = incorporateHftOfiTradeTick(state, {
      symbol: 'AAPL',
      eventAtNanos: day1,
      availableAtMs: Date.parse('2026-11-16T23:59:56.000Z'),
      priceMicros: 357_460_000n,
      sizeAtoms: 10n,
    })
    state = incorporateHftOfiTradeTick(state, {
      symbol: 'AAPL',
      eventAtNanos: day1 + 500_000_000n,
      availableAtMs: Date.parse('2026-11-16T23:59:56.500Z'),
      priceMicros: 357_460_000n, // zero-tick
      sizeAtoms: 25n,
    })
    state = incorporateHftOfiTradeTick(state, {
      symbol: 'AAPL',
      eventAtNanos: day1 + 1_000_000_000n,
      availableAtMs: Date.parse('2026-11-16T23:59:57.000Z'),
      priceMicros: 357_550_000n, // uptick
      sizeAtoms: 15n,
    })
    state = incorporateHftOfiTradeTick(state, {
      symbol: 'AAPL',
      eventAtNanos: day1 + 1_500_000_000n,
      availableAtMs: Date.parse('2026-11-16T23:59:57.500Z'),
      priceMicros: 357_400_000n, // downtick
      sizeAtoms: 20n,
    })
    state = incorporateHftOfiTradeTick(state, {
      symbol: 'AAPL',
      eventAtNanos: day2,
      availableAtMs: Date.parse('2026-11-17T00:00:02.000Z'),
      priceMicros: 350_000_000n, // first trade of new UTC day -> unsigned
      sizeAtoms: 50n,
    })
    const buckets = selectCompletedHftOfiTradeBuckets(state, 'AAPL', '2026-11-17T00:00:05.000Z')
    expect(buckets).toHaveLength(2)
    expect(buckets[0]).toEqual({
      symbol: 'AAPL',
      bucketStartAt: '2026-11-16T23:59:55.000Z',
      volumeAtoms: '70',
      uptickVolumeAtoms: '15',
      downtickVolumeAtoms: '20',
    })
    expect(buckets[1]).toEqual({
      symbol: 'AAPL',
      bucketStartAt: '2026-11-17T00:00:00.000Z',
      volumeAtoms: '50',
      uptickVolumeAtoms: '0',
      downtickVolumeAtoms: '0',
    })
    buckets.forEach(assertTradeBucketSchema)
  })

  test('matches real AAPL 2026-11-16 single-quote CKS OFI transitions from ClickHouse hft_5s_quotes_ofi', () => {
    // Taken verbatim from jev-hft-pack-v1/hft_5s_quotes_ofi_20261111_20261218.tsv.gz:
    // 14:11:00Z: bid 356.85 (80), ask 374.85 (40) -> cks_ofi_5s = 0
    // 14:11:05Z: bid 339.00 (40), ask 374.85 (40) -> cks_ofi_5s = -80
    // 14:19:55Z: bid 357.16 (80), ask 375.16 (40) -> cks_ofi_5s = 120
    // 14:29:55Z: bid 339.11 (40), ask 375.22 (40) -> cks_ofi_5s = -40
    let state = emptyHftOfiProjection()
    const rows = [
      ['2026-11-16T14:11:00.100Z', 356_850_000n, 374_850_000n, 80n, 40n, '0'],
      ['2026-11-16T14:11:05.100Z', 339_000_000n, 374_850_000n, 40n, 40n, '-80'],
      ['2026-11-16T14:19:55.100Z', 357_160_000n, 375_160_000n, 80n, 40n, '120'],
      ['2026-11-16T14:29:55.100Z', 339_110_000n, 375_220_000n, 40n, 40n, '-40'],
    ] as const
    for (const [ts, bid, ask, bsz, asz] of rows) {
      state = incorporateHftOfiQuoteTick(state, {
        symbol: 'AAPL',
        eventAtNanos: intradayInstantNanos(ts),
        availableAtMs: Date.parse(ts),
        bidPriceMicros: bid,
        askPriceMicros: ask,
        bidSizeAtoms: bsz,
        askSizeAtoms: asz,
      })
    }
    const buckets = selectCompletedHftOfiQuoteBuckets(state, 'AAPL', '2026-11-16T14:30:00.000Z')
    expect(buckets.map((b) => b.cksOfiAtoms)).toEqual(rows.map((r) => r[5]))
    buckets.forEach(assertQuoteBucketSchema)
  })

  test('converts prices and sizes exactly without safe-integer overflow on large integer share counts or fractional crypto sizes', () => {
    expect(priceNumberToExactMicros(156.19)).toBe(156_190_000n)
    expect(priceNumberToExactMicros(0)).toBeNull()
    expect(priceNumberToExactMicros(-1)).toBeNull()
    expect(priceNumberToExactMicros(Number.NaN)).toBeNull()
    expect(priceNumberToExactMicros(Number.POSITIVE_INFINITY)).toBeNull()
    expect(priceNumberToExactMicros(1e-9)).toBeNull()
    expect(priceNumberToExactMicros(1e12)).toBeNull()

    // Large integer share size > MAX_SAFE_INTEGER / 1e9 must not overflow!
    expect(sizeNumberToExactAtoms(25_000_000)).toBe(25_000_000n * quantityScale)
    expect(sizeNumberToExactAtoms(0)).toBe(0n)
    expect(sizeNumberToExactAtoms(0.031234567)).toBe(31_234_567n)
    expect(sizeNumberToExactAtoms(-5)).toBeNull()
    expect(sizeNumberToExactAtoms(Number.NaN)).toBeNull()
    expect(sizeNumberToExactAtoms(100, 1n)).toBe(100n)
    expect(sizeNumberToExactAtoms(100.5, 1n)).toBeNull()
  })

  test('enforces bounded ring-buffer FIFO eviction (12 x 5s = 60s) and multi-symbol isolation', () => {
    let state = emptyHftOfiProjection()
    for (let i = 0; i < 25; i++) {
      state = incorporateHftOfiQuoteTick(
        state,
        makeQuoteTick('NVDA', i * 5_000, 100_000_000n, 100_010_000n, BigInt(100 + i), 100n),
      )
      state = incorporateHftOfiTradeTick(state, makeTradeTick('NVDA', i * 5_000, 100_000_000n + BigInt(i), 10n))
    }
    state = incorporateHftOfiQuoteTick(state, makeQuoteTick('AAPL', 0, 200_000_000n, 200_010_000n, 50n, 50n))

    const nvdaQ = selectCompletedHftOfiQuoteBuckets(state, 'NVDA', isoAt(25 * 5_000))
    const nvdaT = selectCompletedHftOfiTradeBuckets(state, 'NVDA', isoAt(25 * 5_000))
    const aaplQ = selectCompletedHftOfiQuoteBuckets(state, 'AAPL', isoAt(25 * 5_000))

    expect(nvdaQ).toHaveLength(12)
    expect(nvdaT).toHaveLength(12)
    // Oldest retained bucket is index 25 - 12 = 13 -> +65_000ms
    expect(nvdaQ[0]?.bucketStartAt).toBe(isoAt(13 * 5_000))
    expect(nvdaQ[11]?.bucketStartAt).toBe(isoAt(24 * 5_000))
    expect(nvdaT[0]?.bucketStartAt).toBe(isoAt(13 * 5_000))
    expect(nvdaT[11]?.bucketStartAt).toBe(isoAt(24 * 5_000))
    expect(aaplQ).toHaveLength(1)
    expect(aaplQ[0]?.bucketStartAt).toBe(isoAt(0))
  })

  test('handles monotonic event-time ordering, same-timestamp coordinate tie-breaking, and immutability', () => {
    const s0 = emptyHftOfiProjection()
    const s1 = incorporateHftOfiQuoteTick(
      s0,
      makeQuoteTick('MSFT', 1_000, 400_000_000n, 400_020_000n, 100n, 100n, { offset: '10' }),
    )
    // Older eventAtNanos ignored (reference equality preserved)
    expect(
      incorporateHftOfiQuoteTick(
        s1,
        makeQuoteTick('MSFT', 500, 400_000_000n, 400_020_000n, 900n, 100n, { offset: '11' }),
      ),
    ).toBe(s1)
    // Same eventAtNanos, same offset ignored
    expect(
      incorporateHftOfiQuoteTick(
        s1,
        makeQuoteTick('MSFT', 1_000, 400_000_000n, 400_020_000n, 900n, 100n, { offset: '10' }),
      ),
    ).toBe(s1)
    // Same eventAtNanos, lower offset ignored
    expect(
      incorporateHftOfiQuoteTick(
        s1,
        makeQuoteTick('MSFT', 1_000, 400_000_000n, 400_020_000n, 900n, 100n, { offset: '9' }),
      ),
    ).toBe(s1)
    // Same eventAtNanos, higher offset accepted
    const s2 = incorporateHftOfiQuoteTick(
      s1,
      makeQuoteTick('MSFT', 1_000, 400_000_000n, 400_020_000n, 200n, 100n, { offset: '11' }),
    )
    expect(s2).not.toBe(s1)
    // Earlier state remains immutable
    expect(selectCompletedHftOfiQuoteBuckets(s1, 'MSFT', isoAt(5_000))[0]?.cksOfiAtoms).toBe('0')
    expect(selectCompletedHftOfiQuoteBuckets(s2, 'MSFT', isoAt(5_000))[0]?.cksOfiAtoms).toBe('100')
    // Same-timestamp without coordinate ignored
    expect(incorporateHftOfiQuoteTick(s2, makeQuoteTick('MSFT', 1_000, 400_000_000n, 400_020_000n, 300n, 100n))).toBe(
      s2,
    )

    // Same ordering guarantees for trades
    const t1 = incorporateHftOfiTradeTick(s0, makeTradeTick('MSFT', 1_000, 400_000_000n, 10n, { offset: '1' }))
    expect(incorporateHftOfiTradeTick(t1, makeTradeTick('MSFT', 999, 401_000_000n, 10n, { offset: '2' }))).toBe(t1)
    expect(incorporateHftOfiTradeTick(t1, makeTradeTick('MSFT', 1_000, 401_000_000n, 10n, { offset: '1' }))).toBe(t1)
    const t2 = incorporateHftOfiTradeTick(t1, makeTradeTick('MSFT', 1_000, 401_000_000n, 20n, { offset: '2' }))
    expect(selectCompletedHftOfiTradeBuckets(t2, 'MSFT', isoAt(5_000))[0]?.uptickVolumeAtoms).toBe('20')
  })

  test('fails closed on crossed, withdrawn, zero-depth, negative-size, and malformed ticks without corrupting prior state', () => {
    let state = emptyHftOfiProjection()
    state = incorporateHftOfiQuoteTick(state, makeQuoteTick('SPY', 0, 500_000_000n, 500_010_000n, 100n, 100n))
    state = incorporateHftOfiTradeTick(state, makeTradeTick('SPY', 0, 500_000_000n, 10n))

    const badQuotes = [
      makeQuoteTick('SPY', 1_000, 500_020_000n, 500_010_000n, 100n, 100n), // crossed
      makeQuoteTick('SPY', 1_000, 0n, 500_010_000n, 100n, 100n), // zero bid
      makeQuoteTick('SPY', 1_000, 500_000_000n, 0n, 100n, 100n), // zero ask
      makeQuoteTick('SPY', 1_000, 500_000_000n, 500_010_000n, 0n, 0n), // zero combined size
      makeQuoteTick('SPY', 1_000, 500_000_000n, 500_010_000n, -1n, 100n), // negative bid size
      makeQuoteTick('SPY', 1_000, 500_000_000n, 500_010_000n, 100n, -1n), // negative ask size
      makeQuoteTick('bad sym', 1_000, 500_000_000n, 500_010_000n, 100n, 100n), // invalid symbol
      makeQuoteTick('SPY', 1_000, 500_000_000n, 500_010_000n, 100n, 100n, { availableAtMs: -1 }), // invalid availability
    ]
    for (const q of badQuotes) {
      expect(incorporateHftOfiQuoteTick(state, q)).toBe(state)
    }

    const badTrades = [
      makeTradeTick('SPY', 1_000, 0n, 10n),
      makeTradeTick('SPY', 1_000, -100n, 10n),
      makeTradeTick('SPY', 1_000, 500_010_000n, 0n),
      makeTradeTick('SPY', 1_000, 500_010_000n, -10n),
      makeTradeTick('bad sym', 1_000, 500_010_000n, 10n),
    ]
    for (const t of badTrades) {
      expect(incorporateHftOfiTradeTick(state, t)).toBe(state)
    }

    // Next valid tick still computes delta against the clean tick at t=0
    state = incorporateHftOfiQuoteTick(state, makeQuoteTick('SPY', 2_000, 500_000_000n, 500_010_000n, 150n, 100n))
    state = incorporateHftOfiTradeTick(state, makeTradeTick('SPY', 2_000, 500_010_000n, 5n))
    const out = readHftOfiSymbolBuckets(state, 'SPY', isoAt(5_000))
    expect(out.quoteBuckets[0]?.cksOfiAtoms).toBe('50')
    expect(out.tradeBuckets[0]?.uptickVolumeAtoms).toBe('5')
    expect(out.tradeBuckets[0]?.volumeAtoms).toBe('15')
  })

  test('enforces zero-lookahead completed-bucket slicing, observedAtMs filtering, and stale bucket retention', () => {
    let state = emptyHftOfiProjection()
    state = incorporateHftOfiQuoteTick(
      state,
      makeQuoteTick('AAPL', 0, 200_000_000n, 200_020_000n, 500n, 500n, { availableAtMs: BASE_MS + 100 }),
    )
    state = incorporateHftOfiQuoteTick(
      state,
      makeQuoteTick('AAPL', 5_000, 200_000_000n, 200_020_000n, 100n, 900n, { availableAtMs: BASE_MS + 10_000 }),
    )

    // At +4.999999999s bucket [0, 5) is still in progress
    expect(selectCompletedHftOfiQuoteBuckets(state, 'AAPL', '2026-11-24T14:51:04.999999999Z')).toHaveLength(0)
    // At exactly +5.000s bucket [0, 5) completes while [5, 10) is still in progress
    expect(selectCompletedHftOfiQuoteBuckets(state, 'AAPL', isoAt(5_000))).toHaveLength(1)
    // observedAtMs before bucket [5, 10)'s late arrival excludes it causally
    expect(
      selectCompletedHftOfiQuoteBuckets(state, 'AAPL', isoAt(12_000), { observedAtMs: BASE_MS + 9_999 }),
    ).toHaveLength(1)
    expect(
      selectCompletedHftOfiQuoteBuckets(state, 'AAPL', isoAt(12_000), { observedAtMs: BASE_MS + 10_000 }),
    ).toHaveLength(2)
    // Mismatched bucketDurationMs fails closed to []
    expect(selectCompletedHftOfiQuoteBuckets(state, 'AAPL', isoAt(12_000), { bucketDurationMs: 1_000 })).toEqual([])

    // Stale bucket (> 15s old but inside 60s ring buffer) is still returned so gate emits StaleQuoteBuckets
    const staleDec = evaluateHftOfiGateFromBuckets(
      state,
      { symbol: 'AAPL', side: HftOfiSide.Long, evaluatedAt: isoAt(30_000) },
      neutralFallbackHftOfiGatePolicy,
    )
    assertDecisionSchema(staleDec)
    expect(staleDec.admitted).toBe(true)
    expect(staleDec.neutralPassthrough).toBe(true)
    expect(staleDec.rejectionReasons).toEqual([HftOfiRejectionReason.StaleQuoteBuckets])
  })

  test('a late tick cannot enter an earlier evaluation, even when the caller supplies a later cut', () => {
    const late = { availableAtMs: BASE_MS + 5_001 }
    let state = emptyHftOfiProjection()
    state = incorporateHftOfiQuoteTick(state, makeQuoteTick('NVDA', 4_999, 100n, 101n, 10n, 10n, late))
    state = incorporateHftOfiTradeTick(state, makeTradeTick('NVDA', 4_999, 100n, 10n, late))
    for (const options of [undefined, { observedAtMs: late.availableAtMs }]) {
      expect(readHftOfiSymbolBuckets(state, 'NVDA', isoAt(5_000), options)).toEqual({
        quoteBuckets: [],
        tradeBuckets: [],
      })
      expect(selectTrailingCompleted5sTradeRange(state, 'NVDA', isoAt(5_000), options)).toBeUndefined()
    }
    expect(selectTrailingCompleted5sTradeRange(state, 'NVDA', isoAt(5_001))?.tradeCount).toBe(1)
    expect(selectCompletedHftOfiQuoteBuckets(state, 'NVDA', isoAt(5_001))).toHaveLength(1)
    expect(selectCompletedHftOfiTradeBuckets(state, 'NVDA', isoAt(5_001))).toHaveLength(1)
  })

  test('a cut before the bucket end does not finalize partial flow or a trailing range', () => {
    let state = emptyHftOfiProjection()
    state = incorporateHftOfiQuoteTick(state, makeQuoteTick('NVDA', 0, 100n, 101n, 10n, 10n))
    state = incorporateHftOfiTradeTick(state, makeTradeTick('NVDA', 0, 100n, 10n))
    const cut = { observedAtMs: BASE_MS + 4_999 }
    expect(readHftOfiSymbolBuckets(state, 'NVDA', isoAt(5_000), cut)).toEqual({ quoteBuckets: [], tradeBuckets: [] })
    expect(selectTrailingCompleted5sTradeRange(state, 'NVDA', isoAt(5_000), cut)).toBeUndefined()
  })

  test('selectTrailingCompleted5sTradeRange emits exact start/end provenance, enforces cutoff age, and isolates per-bucket ingestion lag', () => {
    let state = emptyHftOfiProjection()
    // Sparse MSFT trade 17.101s before evaluation (bucket [0, 5s) evaluated at 20.000s => 15s end age, 17.101s print age)
    state = incorporateHftOfiTradeTick(state, makeTradeTick('MSFT', 2_899, 417_600_000n, 10n))
    state = incorporateHftOfiTradeTick(state, makeTradeTick('MSFT', 3_000, 418_000_000n, 20n))
    state = incorporateHftOfiTradeTick(state, makeTradeTick('MSFT', 3_100, 417_950_000n, 15n))
    const sparse = selectTrailingCompleted5sTradeRange(state, 'MSFT', isoAt(20_000))
    expect(sparse).toEqual({
      bucketStartAt: isoAt(0),
      bucketEndAt: isoAt(5_000),
      highPriceMicros: '418000000',
      lowPriceMicros: '417600000',
      closePriceMicros: '417950000',
      tradeCount: 3,
    })
    // Exact 30s cutoff from bucket end is inclusive; +1ns is stale
    expect(selectTrailingCompleted5sTradeRange(state, 'MSFT', isoAt(35_000))?.bucketEndAt).toBe(isoAt(5_000))
    expect(selectTrailingCompleted5sTradeRange(state, 'MSFT', '2026-11-24T14:51:35.000000001Z')).toBeUndefined()
    // Invalid maximumAgeMs or non-5s bucketDurationMs fail closed
    expect(selectTrailingCompleted5sTradeRange(state, 'MSFT', isoAt(20_000), { maximumAgeMs: -1 })).toBeUndefined()
    expect(selectTrailingCompleted5sTradeRange(state, 'MSFT', isoAt(20_000), { maximumAgeMs: 1.5 })).toBeUndefined()
    const non5s = incorporateHftOfiTradeTick(
      emptyHftOfiProjection({ bucketDurationMs: 1_000, maxBucketsPerSymbol: 12 }),
      makeTradeTick('MSFT', 0, 418_000_000n, 10n),
    )
    expect(selectTrailingCompleted5sTradeRange(non5s, 'MSFT', isoAt(5_000))).toBeUndefined()

    // Per-bucket future ingestedAtNanos poisons only the newer bucket while preserving the earlier on-time bucket
    state = incorporateHftOfiTradeTick(state, {
      ...makeTradeTick('MSFT', 11_000, 419_000_000n, 10n),
      ingestedAtNanos: nanosAt(20_001),
    })
    expect(selectTrailingCompleted5sTradeRange(state, 'MSFT', isoAt(20_000))).toEqual(sparse)
    expect(selectTrailingCompleted5sTradeRange(state, 'MSFT', isoAt(20_001))?.bucketStartAt).toBe(isoAt(10_000))
  })

  test('an evicted baseline still bounds the availability of signed flow, not the independent price range', () => {
    let state = emptyHftOfiProjection({ bucketDurationMs: 5_000, maxBucketsPerSymbol: 1 })
    const late = { availableAtMs: BASE_MS + 10_001 }
    state = incorporateHftOfiQuoteTick(state, makeQuoteTick('NVDA', 4_999, 100n, 101n, 10n, 10n, late))
    state = incorporateHftOfiTradeTick(state, makeTradeTick('NVDA', 4_999, 100n, 10n, late))
    state = incorporateHftOfiQuoteTick(state, makeQuoteTick('NVDA', 5_000, 100n, 101n, 14n, 10n))
    state = incorporateHftOfiTradeTick(state, makeTradeTick('NVDA', 5_000, 101n, 12n))
    const cut = { observedAtMs: BASE_MS + 10_000 }
    expect(readHftOfiSymbolBuckets(state, 'NVDA', isoAt(10_001), cut)).toEqual({ quoteBuckets: [], tradeBuckets: [] })
    expect(selectTrailingCompleted5sTradeRange(state, 'NVDA', isoAt(10_001), cut)?.closePriceMicros).toBe('101')
    const flow = readHftOfiSymbolBuckets(state, 'NVDA', isoAt(10_001))
    expect(flow.quoteBuckets.map((q) => q.cksOfiAtoms)).toEqual(['4'])
    expect(flow.tradeBuckets.map((t) => t.uptickVolumeAtoms)).toEqual(['12'])
  })

  test('a late non-final tick blocks its own bucket but not the next independent delta across a gap', () => {
    const late = { availableAtMs: BASE_MS + 15_001 }
    let state = emptyHftOfiProjection()
    state = incorporateHftOfiQuoteTick(state, makeQuoteTick('NVDA', 0, 100n, 101n, 10n, 10n, late))
    state = incorporateHftOfiTradeTick(state, makeTradeTick('NVDA', 0, 102n, 10n, late))
    state = incorporateHftOfiQuoteTick(state, makeQuoteTick('NVDA', 1_000, 100n, 101n, 12n, 10n))
    state = incorporateHftOfiTradeTick(state, makeTradeTick('NVDA', 1_000, 100n, 7n))
    state = incorporateHftOfiQuoteTick(state, makeQuoteTick('NVDA', 10_000, 100n, 101n, 15n, 10n))
    state = incorporateHftOfiTradeTick(state, makeTradeTick('NVDA', 10_000, 101n, 3n))
    const flow = readHftOfiSymbolBuckets(state, 'NVDA', isoAt(15_000))
    expect(flow.quoteBuckets.map((q) => [q.bucketStartAt, q.cksOfiAtoms])).toEqual([[isoAt(10_000), '3']])
    expect(flow.tradeBuckets.map((t) => [t.bucketStartAt, t.uptickVolumeAtoms])).toEqual([[isoAt(10_000), '3']])
    const later = readHftOfiSymbolBuckets(state, 'NVDA', isoAt(15_001))
    expect(later.quoteBuckets.map((q) => q.cksOfiAtoms)).toEqual(['2', '3'])
    expect(later.tradeBuckets.map((t) => t.downtickVolumeAtoms)).toEqual(['7', '0'])
  })

  test('reproduces #17488 NVDA unanimous-adverse veto end-to-end from raw ticks with exact scale invariance', () => {
    for (const scale of [1n, quantityScale]) {
      let state = emptyHftOfiProjection()
      state = incorporateHftOfiQuoteTick(
        state,
        makeQuoteTick('NVDA', -15_000, 155_860_000n, 156_260_000n, 600n * scale, 3_000n * scale),
      )
      state = incorporateHftOfiQuoteTick(
        state,
        makeQuoteTick('NVDA', -10_000, 155_860_000n, 156_260_000n, 600n * scale, 300n * scale),
      )
      state = incorporateHftOfiQuoteTick(
        state,
        makeQuoteTick('NVDA', -5_000, 156_190_000n, 156_220_000n, 100n * scale, 400n * scale),
      )
      // Trades: -10s bucket net -100, -5s bucket net -400 -> total -500
      state = incorporateHftOfiTradeTick(state, makeTradeTick('NVDA', -15_000, 156_000_000n, 100n * scale))
      state = incorporateHftOfiTradeTick(state, makeTradeTick('NVDA', -10_000, 156_050_000n, 400n * scale)) // +400
      state = incorporateHftOfiTradeTick(state, makeTradeTick('NVDA', -9_000, 156_000_000n, 500n * scale)) // -500
      state = incorporateHftOfiTradeTick(state, makeTradeTick('NVDA', -5_000, 156_050_000n, 300n * scale)) // +300
      state = incorporateHftOfiTradeTick(state, makeTradeTick('NVDA', -4_000, 155_990_000n, 700n * scale)) // -700
      state = incorporateHftOfiTradeTick(state, makeTradeTick('NVDA', -3_000, 155_990_000n, 200n * scale)) // 0-tick
      // Also drop an in-progress +1s tick that MUST NOT leak into evaluatedAt = +4.252s
      state = incorporateHftOfiQuoteTick(
        state,
        makeQuoteTick('NVDA', 1_000, 156_500_000n, 156_520_000n, 9_000n * scale, 100n * scale),
      )
      state = incorporateHftOfiTradeTick(state, makeTradeTick('NVDA', 1_000, 156_500_000n, 5_000n * scale))

      const candidate = buildHftOfiGateCandidate(state, {
        symbol: 'NVDA',
        side: HftOfiSide.Long,
        evaluatedAt: isoAt(4_252),
      })
      // Completed buckets include seeded baseline (-15s) plus the trailing window (-10s, -5s); +1s in-progress is excluded.
      expect(candidate.quoteBuckets).toHaveLength(3)
      expect(candidate.tradeBuckets).toHaveLength(3)
      candidate.quoteBuckets.forEach(assertQuoteBucketSchema)
      candidate.tradeBuckets.forEach(assertTradeBucketSchema)

      const dec = evaluateHftOfiGateFromBuckets(state, {
        symbol: 'NVDA',
        side: HftOfiSide.Long,
        evaluatedAt: isoAt(4_252),
      })
      assertDecisionSchema(dec)
      expect(dec.quoteWindowBucketCount).toBe(2)
      expect(dec.tradeWindowBucketCount).toBe(2)
      // Single confirming signal (OFI = +2400) saves LONG despite depthSkew (-300) and tradeImb (-500)
      expect(dec.admitted).toBe(true)
      expect(dec.confirmingSignalCount).toBe(1)
      expect(dec.adverseSignalCount).toBe(2)
      expect(dec.alignedCksOfiAtoms).toBe((2_400n * scale).toString())
      expect(dec.alignedDepthSkewAtoms).toBe((-300n * scale).toString())
      expect(dec.alignedTradeImbalanceAtoms).toBe((-500n * scale).toString())
      expect(dec.alignedOfiNormalizedBps).toBe('17142') // trunc((2400*10000)/1400)
      expect(dec.alignedTradeAggressionBps).toBe('-2380') // trunc((-500*10000)/2100)
      expect(dec.alignedMicropriceTiltBpsMicros).toBe('-576165')
    }

    // Unanimous-adverse LONG veto + SHORT admit from raw ticks (scale-invariant)
    let vetoState1 = emptyHftOfiProjection()
    let vetoStateAtom = emptyHftOfiProjection()
    for (const [s, target] of [
      [1n, vetoState1],
      [quantityScale, vetoStateAtom],
    ] as const) {
      let cur = target
      cur = incorporateHftOfiQuoteTick(
        cur,
        makeQuoteTick('NVDA', -15_000, 156_200_000n, 156_220_000n, 600n * s, 300n * s),
      )
      cur = incorporateHftOfiQuoteTick(
        cur,
        makeQuoteTick('NVDA', -10_000, 156_180_000n, 156_220_000n, 300n * s, 400n * s),
      )
      cur = incorporateHftOfiQuoteTick(
        cur,
        makeQuoteTick('NVDA', -5_000, 156_170_000n, 156_200_000n, 100n * s, 400n * s),
      )
      cur = incorporateHftOfiTradeTick(cur, makeTradeTick('NVDA', -15_000, 156_200_000n, 100n * s))
      cur = incorporateHftOfiTradeTick(cur, makeTradeTick('NVDA', -10_000, 156_180_000n, 500n * s))
      cur = incorporateHftOfiTradeTick(cur, makeTradeTick('NVDA', -5_000, 156_170_000n, 700n * s))
      if (s === 1n) vetoState1 = cur
      else vetoStateAtom = cur
    }
    const long1 = evaluateHftOfiGateFromBuckets(vetoState1, {
      symbol: 'NVDA',
      side: HftOfiSide.Long,
      evaluatedAt: isoAt(4_000),
    })
    const longAtom = evaluateHftOfiGateFromBuckets(vetoStateAtom, {
      symbol: 'NVDA',
      side: HftOfiSide.Long,
      evaluatedAt: isoAt(4_000),
    })
    const short1 = evaluateHftOfiGateFromBuckets(vetoState1, {
      symbol: 'NVDA',
      side: HftOfiSide.Short,
      evaluatedAt: isoAt(4_000),
    })
    assertDecisionSchema(long1)
    assertDecisionSchema(longAtom)
    assertDecisionSchema(short1)
    expect(long1.admitted).toBe(false)
    expect(long1.rejectionReasons).toEqual([HftOfiRejectionReason.UnanimousAdverseMicrostructure])
    expect(long1.confirmingSignalCount).toBe(0)
    expect(long1.adverseSignalCount).toBe(3)
    expect(longAtom.admitted).toBe(long1.admitted)
    expect(longAtom.alignedOfiNormalizedBps).toBe(long1.alignedOfiNormalizedBps)
    expect(longAtom.alignedTradeAggressionBps).toBe(long1.alignedTradeAggressionBps)
    expect(longAtom.alignedMicropriceTiltBpsMicros).toBe(long1.alignedMicropriceTiltBpsMicros)
    expect(short1.admitted).toBe(true)
    expect(short1.confirmingSignalCount).toBe(3)
    expect(short1.adverseSignalCount).toBe(0)
  })

  test('integrates cleanly with StreamingProjection, compactStreamingProjection, structuredClone, and leaves snapshot hashes untouched', () => {
    const fixture = streamingFixture()
    const baseSnapshot = Result.getOrThrow(constructStreamingSnapshot(fixture.cut, fixture.query))
    const baseRows = Result.getOrThrow(persistIntradayRecordRows(baseSnapshot))
    const replayed = Result.getOrThrow(reproduceStreamingSnapshot(baseSnapshot.manifest, baseRows))
    expect(replayed.manifest.snapshotId).toBe(baseSnapshot.manifest.snapshotId)
    expect(replayed.manifest.contentHash).toBe(baseSnapshot.manifest.contentHash)

    // Verify structuredClone, JSON.stringify (Map -> entries), and compactStreamingProjection preserve hftOfi cleanly
    const cloned = structuredClone(fixture.cut.projection)
    expect(cloned.hftOfi).toEqual(fixture.cut.projection.hftOfi)
    const serialized = JSON.stringify(fixture.cut.projection, (_key, value: unknown) =>
      value instanceof Map ? [...value] : value,
    )
    expect(serialized).toContain('"hftOfi"')
    const compact = Result.getOrThrow(compactStreamingProjection(fixture.cut, fixture.query))
    expect(compact.hftOfi).toBe(fixture.cut.projection.hftOfi)

    // Verify raw Kafka quotes & trades feed live StreamingProjection.hftOfi and snapshot helpers
    const universe: StreamingUniverse = {
      universeId: 'hft-ofi-test',
      universeSymbolHash: 'a'.repeat(64),
      symbols: ['AAPL'],
      topics: {
        bars: 'torghut.bars.1m.v1',
        quotes: 'torghut.quotes.v1',
        trades: 'torghut.trades.v1',
        features: 'torghut.features.v1',
      },
    }
    const mkRaw = (channel: 'quotes' | 'trades', offset: number, atMs: number, payload: object): KafkaMarketRecord => ({
      topic: universe.topics[channel],
      partition: 0,
      offset: String(offset),
      value: JSON.stringify({
        provider: 'alpaca',
        feed: 'iex',
        delayClass: 'real_time_exchange_only',
        marketSession: 'regular',
        channel,
        symbol: 'AAPL',
        eventTs: new Date(atMs).toISOString(),
        ingestTs: new Date(atMs).toISOString(),
        version: 2,
        isFinal: true,
        payload: { ...payload, t: new Date(atMs).toISOString() },
      }),
    })
    let proj = emptyStreamingProjection('hft-epoch')
    const t0 = Date.parse('2026-11-24T14:51:00.000Z')
    proj = incorporateMarketRecord(
      proj,
      mkRaw('quotes', 1, t0, { bp: 200.0, bs: 500, ap: 200.02, as: 200 }),
      universe,
      t0,
    )
    proj = incorporateMarketRecord(
      proj,
      mkRaw('quotes', 2, t0 + 5_000, { bp: 199.98, bs: 100, ap: 200.0, as: 600 }),
      universe,
      t0 + 5_000,
    )
    proj = incorporateMarketRecord(proj, mkRaw('trades', 1, t0, { p: 200.0, s: 100 }), universe, t0)
    proj = incorporateMarketRecord(proj, mkRaw('trades', 2, t0 + 5_000, { p: 199.98, s: 250 }), universe, t0 + 5_000)

    const read = readStreamingHftOfiBuckets(proj, 'AAPL', new Date(t0 + 10_000).toISOString())
    expect(read.quoteBuckets).toHaveLength(2)
    expect(read.tradeBuckets).toHaveLength(2)
    const fromProj = buildHftOfiGateCandidateFromProjection(proj, {
      symbol: 'AAPL',
      side: HftOfiSide.Long,
      evaluatedAt: new Date(t0 + 10_000).toISOString(),
    })
    const fromCut = buildHftOfiGateCandidateFromCut(
      { projection: proj },
      {
        symbol: 'AAPL',
        side: HftOfiSide.Long,
        evaluatedAt: new Date(t0 + 10_000).toISOString(),
      },
    )
    expect(fromCut).toEqual(fromProj)
    const decision = evaluateStreamingHftOfiGate(
      { projection: proj },
      { symbol: 'AAPL', side: HftOfiSide.Long, evaluatedAt: new Date(t0 + 10_000).toISOString() },
      defaultHftOfiGatePolicy,
    )
    assertDecisionSchema(decision)
    expect(decision).toEqual(evaluateHftOfiGate(fromCut, defaultHftOfiGatePolicy))
    expect(decision.admitted).toBe(false)
    expect(decision.rejectionReasons).toEqual([HftOfiRejectionReason.UnanimousAdverseMicrostructure])

    // Adapter ignores invalid IntradayQuote/IntradayTrade cleanly
    const withdrawnQuote: IntradayQuote = {
      ...proj.quotes.get('AAPL')!.value,
      bidPrice: 0,
      bidSize: 0,
      eventAt: new Date(t0 + 6_000).toISOString(),
      sourceOffset: '3',
    }
    expect(incorporateStreamingQuote(proj.hftOfi, withdrawnQuote, t0 + 6_000)).toBe(proj.hftOfi)
    const badTrade: IntradayTrade = {
      ...proj.trades.get('AAPL')!.value,
      price: -1,
      eventAt: new Date(t0 + 6_000).toISOString(),
      sourceOffset: '3',
    }
    expect(incorporateStreamingTrade(proj.hftOfi, badTrade, t0 + 6_000)).toBe(proj.hftOfi)
  })

  test('property: arbitrary quote/trade streams preserve bounds, schema validity, zero lookahead, and scale invariance', () => {
    const tickArb = fc.record({
      kind: fc.constantFrom('quote' as const, 'trade' as const),
      dtMs: fc.integer({ min: -2_000, max: 12_000 }),
      bidMicros: fc.integer({ min: 0, max: 500_000_000 }),
      spreadMicros: fc.integer({ min: -50_000, max: 500_000 }),
      bidSize: fc.integer({ min: -5, max: 5_000 }),
      askSize: fc.integer({ min: -5, max: 5_000 }),
      tradePriceMicros: fc.integer({ min: -10, max: 500_000_000 }),
      tradeSize: fc.integer({ min: -5, max: 5_000 }),
    })

    checkProperty(
      'hft-ofi-buckets-bounds-causality-scale',
      fc.property(
        fc.array(tickArb, { minLength: 1, maxLength: 60 }),
        fc.integer({ min: 0, max: 100_000 }),
        fc.constantFrom(HftOfiSide.Long, HftOfiSide.Short),
        (ticks, evalOffsetMs, side) => {
          let state1 = emptyHftOfiProjection()
          let stateScaled = emptyHftOfiProjection()
          let cursorMs = 0
          let offset = 1
          const evalAtIso = isoAt(evalOffsetMs)

          for (const t of ticks) {
            const eventMs = Math.max(0, cursorMs + t.dtMs)
            cursorMs = Math.max(cursorMs, eventMs)
            const eventNanos = nanosAt(eventMs)
            const coord = { sourceTopic: 't', sourcePartition: 0, sourceOffset: String(offset++) }
            if (t.kind === 'quote') {
              const bid = BigInt(t.bidMicros)
              const ask = bid + BigInt(t.spreadMicros)
              state1 = incorporateHftOfiQuoteTick(state1, {
                symbol: 'NVDA',
                eventAtNanos: eventNanos,
                availableAtMs: BASE_MS + eventMs,
                bidPriceMicros: bid,
                askPriceMicros: ask,
                bidSizeAtoms: BigInt(t.bidSize),
                askSizeAtoms: BigInt(t.askSize),
                coordinate: coord,
              })
              stateScaled = incorporateHftOfiQuoteTick(stateScaled, {
                symbol: 'NVDA',
                eventAtNanos: eventNanos,
                availableAtMs: BASE_MS + eventMs,
                bidPriceMicros: bid,
                askPriceMicros: ask,
                bidSizeAtoms: BigInt(t.bidSize) * quantityScale,
                askSizeAtoms: BigInt(t.askSize) * quantityScale,
                coordinate: coord,
              })
            } else {
              state1 = incorporateHftOfiTradeTick(state1, {
                symbol: 'NVDA',
                eventAtNanos: eventNanos,
                availableAtMs: BASE_MS + eventMs,
                priceMicros: BigInt(t.tradePriceMicros),
                sizeAtoms: BigInt(t.tradeSize),
                coordinate: coord,
              })
              stateScaled = incorporateHftOfiTradeTick(stateScaled, {
                symbol: 'NVDA',
                eventAtNanos: eventNanos,
                availableAtMs: BASE_MS + eventMs,
                priceMicros: BigInt(t.tradePriceMicros),
                sizeAtoms: BigInt(t.tradeSize) * quantityScale,
                coordinate: coord,
              })
            }
          }

          // Ring buffer cap
          const qState = state1.quotes.get('NVDA')
          const tState = state1.trades.get('NVDA')
          expect((qState?.buckets.length ?? 0) <= state1.maxBucketsPerSymbol).toBe(true)
          expect((tState?.buckets.length ?? 0) <= state1.maxBucketsPerSymbol).toBe(true)

          // Completed buckets strictly ascending and schema-valid
          const farIso = isoAt(cursorMs + 60_000)
          const qBuckets = selectCompletedHftOfiQuoteBuckets(state1, 'NVDA', farIso)
          const tBuckets = selectCompletedHftOfiTradeBuckets(state1, 'NVDA', farIso)
          qBuckets.forEach(assertQuoteBucketSchema)
          tBuckets.forEach(assertTradeBucketSchema)
          for (let i = 1; i < qBuckets.length; i++) {
            expect(qBuckets[i]!.bucketStartAt > qBuckets[i - 1]!.bucketStartAt).toBe(true)
          }
          for (let i = 1; i < tBuckets.length; i++) {
            expect(tBuckets[i]!.bucketStartAt > tBuckets[i - 1]!.bucketStartAt).toBe(true)
          }

          // Scale invariance of #17488 gate decision
          const d1 = evaluateHftOfiGateFromBuckets(state1, { symbol: 'NVDA', side, evaluatedAt: farIso })
          const dS = evaluateHftOfiGateFromBuckets(stateScaled, { symbol: 'NVDA', side, evaluatedAt: farIso })
          assertDecisionSchema(d1)
          assertDecisionSchema(dS)
          expect(dS.admitted).toBe(d1.admitted)
          expect(dS.rejectionReasons).toEqual(d1.rejectionReasons)
          expect(dS.confirmingSignalCount).toBe(d1.confirmingSignalCount)
          expect(dS.adverseSignalCount).toBe(d1.adverseSignalCount)
          expect(dS.alignedOfiNormalizedBps).toBe(d1.alignedOfiNormalizedBps)
          expect(dS.alignedTradeAggressionBps).toBe(d1.alignedTradeAggressionBps)
          expect(dS.alignedMicropriceTiltBpsMicros).toBe(d1.alignedMicropriceTiltBpsMicros)

          // Zero lookahead: future ticks appended after evalAtIso must not alter completed buckets at evalAtIso
          // (assuming retained ring buffer did not evict earlier buckets before far future)
          const appended = incorporateHftOfiQuoteTick(
            state1,
            makeQuoteTick('NVDA', Math.max(cursorMs, evalOffsetMs) + 10_000, 300_000_000n, 300_010_000n, 999n, 1n),
          )
          const dNow = evaluateHftOfiGateFromBuckets(state1, { symbol: 'NVDA', side, evaluatedAt: evalAtIso })
          const dAfterFuture = evaluateHftOfiGateFromBuckets(appended, { symbol: 'NVDA', side, evaluatedAt: evalAtIso })
          if (
            state1.quotes.get('NVDA') === undefined ||
            state1.quotes.get('NVDA')!.buckets.length < state1.maxBucketsPerSymbol
          ) {
            expect(dAfterFuture).toEqual(dNow)
          }
        },
      ),
    )
  })
})
