import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'
import { freezeEvidence } from '../immutable-evidence'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { compactStreamingProjection } from '../market-data/streaming/query-cut'
import {
  constructStreamingSnapshot,
  replayWithTrailing5sTradeBuckets,
  trailing5sTradeBucketsForSnapshot,
} from '../market-data/streaming/snapshot'
import { streamingFixture, streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { trailing5sTradeBucketForSymbol } from './trade-anchored-snapshot'
import { jevSignalFor } from './trading-signals'

const { snapshot, query } = streamingFixture()
const trade = (at: string, price: number) => ({
  ...snapshot.trades.find((t) => t.symbol === 'AAPL')!,
  eventAt: '2026-09-04T14:' + at + 'Z',
  ingestedAt: '2026-09-04T14:' + at + 'Z',
  price,
})
const mixed = [trade('30:01', 101), trade('30:01.100', 102), trade('30:01.100000001', 103)]
const latest = (trades: typeof mixed) => Result.getOrThrow(jevSignalFor({ ...snapshot, trades }, 'AAPL'))
const bucket = (trades: typeof mixed, options?: Parameters<typeof trailing5sTradeBucketForSymbol>[2]) =>
  Result.getOrThrow(trailing5sTradeBucketForSymbol({ ...snapshot, trades }, 'AAPL', options))

test('Jev chooses the latest print at mixed UTC precision, independent of input order', () => {
  for (const trades of [mixed, mixed.toReversed()]) {
    const state = latest(trades)
    expect(state.prices.trade).toBe(103_000_000n)
    expect(state.state.latestTrade?.price).toBe(103)
    expect(state.state.latestTrade?.ageMs).toBe(899.999999)
  }
})

test('the five-second close preserves nanoseconds and excludes the current open bucket', () => {
  const earlier = trade('29:59.999999998', 99)
  const final = trade('29:59.999999999', 103)
  const trades = [trade('29:54.999999999', 1000), trade('29:55', 101), final, earlier, trade('30:00', 200)]
  const expected = {
    bucketStartAt: '2026-09-04T14:29:55.000Z',
    bucketEndAt: '2026-09-04T14:30:00.000Z',
    highPriceMicros: '103000000',
    lowPriceMicros: '99000000',
    closePriceMicros: '103000000',
    tradeCount: 3,
  }
  expect(bucket(trades)).toEqual(expected)
  expect(bucket(trades.toReversed())).toEqual(expected)
  expect(bucket(mixed)).toBeUndefined()
})

test('exact time ties retain the final source row and other symbols cannot change the close', () => {
  const trades = [trade('29:59.110', 101), trade('29:59.11', 99), { ...trade('29:59.9', 104), symbol: 'MSFT' }]
  expect(bucket(trades)?.closePriceMicros).toBe('99000000')
  expect(latest(trades).state.latestTrade?.price).toBe(99)
})

test('a reordered raw bucket and the signal use the same source offset for simultaneous prints', () => {
  const earlier = { ...trade('29:59.110', 102), sourceOffset: '99' }
  const later = { ...trade('29:59.11', 104), sourceOffset: '100' }
  for (const rows of [
    [earlier, later],
    [later, earlier],
  ]) {
    expect(latest(rows).state.latestTrade?.price).toBe(104)
    expect(bucket(rows)?.closePriceMicros).toBe('104000000')
  }
})

test('mutating a working tape cannot poison a frozen decision or a replay attachment', () => {
  const trades = mixed.slice(0, 1)
  const working = { ...snapshot, trades }
  const read = () => Result.getOrThrow(jevSignalFor(working, 'AAPL')).state.latestTrade?.price
  expect(read()).toBe(101)
  trades[0] = mixed[2]
  expect(read()).toBe(103)
  const fixed = freezeEvidence({ ...snapshot, trades: [...mixed] })
  const compact = {
    highPriceMicros: '105000000',
    lowPriceMicros: '98000000',
    closePriceMicros: '103000000',
    tradeCount: 25,
  }
  const replay = replayWithTrailing5sTradeBuckets(fixed, { AAPL: compact })
  expect(Result.getOrThrow(trailing5sTradeBucketForSymbol(replay, 'AAPL'))).toEqual(compact)
  expect(Result.getOrThrow(trailing5sTradeBucketForSymbol(fixed, 'AAPL'))).toBeUndefined()
  expect(Result.getOrThrow(jevSignalFor(fixed, 'AAPL')).state.latestTrade?.price).toBe(103)
})

describe('trailing 5s trade range time provenance and raw/compacted parity', () => {
  test('aligns raw and compacted selection for sparse symbols (older than one 5s interval, within 30s) and out-of-order input', () => {
    const baseMs = Date.parse('2026-09-04T14:30:02.000Z')
    // Sparse prints 17.101s before observedAt (bucket [14:29:40, 14:29:45), matching MSFT Wed 17.101s case)
    const baseRow = snapshot.trades.find((t) => t.symbol === 'AAPL')!
    const sparseTrades = [
      {
        ...baseRow,
        sourceOffset: '10',
        eventAt: '2026-09-04T14:29:44.899Z',
        ingestedAt: '2026-09-04T14:29:44.900Z',
        price: 417.6,
      },
      {
        ...baseRow,
        sourceOffset: '11',
        eventAt: '2026-09-04T14:29:44.950Z',
        ingestedAt: '2026-09-04T14:29:44.951Z',
        price: 418.0,
      },
      {
        ...baseRow,
        sourceOffset: '12',
        eventAt: '2026-09-04T14:29:44.999Z',
        ingestedAt: '2026-09-04T14:29:45.000Z',
        price: 417.95,
      },
    ]
    const { candidateSymbols: _c, candidateEvidencePolicy: _p, ...baseEntryQuery } = query
    const entryQuery = {
      ...baseEntryQuery,
      symbols: ['AAPL'],
      rangeStartAt: '2026-09-04T14:29:00.000Z',
      observedAt: new Date(baseMs).toISOString(),
      maximumQuoteAgeMs: 10_000,
      minimumWatermarkLagMs: 0,
      purpose: IntradaySnapshotPurpose.EntryPricing,
    }
    const aaplQuote = {
      ...snapshot.quotes.find((q) => q.symbol === 'AAPL')!,
      sourceOffset: '1',
      bidPrice: 417.9,
      askPrice: 418.0,
    }
    const rawSnapshot = {
      ...snapshot,
      manifest: { ...snapshot.manifest, observedAt: entryQuery.observedAt },
      trades: sparseTrades,
    }
    const expected = {
      bucketStartAt: '2026-09-04T14:29:40.000Z',
      bucketEndAt: '2026-09-04T14:29:45.000Z',
      highPriceMicros: '418000000',
      lowPriceMicros: '417600000',
      closePriceMicros: '417950000',
      tradeCount: 3,
    }
    expect(Result.getOrThrow(trailing5sTradeBucketForSymbol(rawSnapshot, 'AAPL'))).toEqual(expected)
    expect(
      Result.getOrThrow(trailing5sTradeBucketForSymbol({ ...rawSnapshot, trades: sparseTrades.toReversed() }, 'AAPL')),
    ).toEqual(expected)

    // Compacted streaming snapshot matches raw output identically
    const { cut } = streamingFixtureFromRaw(
      {
        bars: [],
        quotes: [{ ...aaplQuote, eventAt: entryQuery.observedAt, ingestedAt: entryQuery.observedAt }],
        trades: sparseTrades,
      },
      entryQuery,
    )
    const compacted = Result.getOrThrow(compactStreamingProjection(cut, entryQuery))
    const liveSnapshot = Result.getOrThrow(constructStreamingSnapshot({ ...cut, projection: compacted }, entryQuery))
    expect(trailing5sTradeBucketsForSnapshot(liveSnapshot)?.['AAPL']).toEqual(expected)
    expect(Result.getOrThrow(trailing5sTradeBucketForSymbol(liveSnapshot, 'AAPL'))).toEqual(expected)
    // Cutoff age: 30.000s inclusive, 30.000000001s exclusive
    expect(
      Result.getOrThrow(
        trailing5sTradeBucketForSymbol(liveSnapshot, 'AAPL', { evaluatedAt: '2026-09-04T14:30:15.000Z' }),
      ),
    ).toEqual(expected)
    expect(
      Result.getOrThrow(
        trailing5sTradeBucketForSymbol(liveSnapshot, 'AAPL', { evaluatedAt: '2026-09-04T14:30:15.000000001Z' }),
      ),
    ).toBeUndefined()
    expect(
      Result.getOrThrow(
        trailing5sTradeBucketForSymbol(rawSnapshot, 'AAPL', { evaluatedAt: '2026-09-04T14:30:15.000000001Z' }),
      ),
    ).toBeUndefined()
  })

  test('never lets a cached snapshot bucket (timed or untimed #17969 revSnap) outlive max age or expose open buckets', () => {
    // 1. Open bucket trade on cached snapshot cut at 14:30:02 must remain excluded at 14:30:06
    expect(bucket(mixed, { evaluatedAt: '2026-09-04T14:30:06.000Z' })).toBeUndefined()

    // 2. #17969 MSFT Dec 30 revSnap (untimed precompacted bucket) at +48s fresh quote returns undefined
    const revBase = freezeEvidence({
      ...snapshot,
      manifest: { ...snapshot.manifest, observedAt: '2026-12-30T15:35:02.000Z' },
      trades: [],
    })
    const revSnap = replayWithTrailing5sTradeBuckets(revBase, {
      MSFT: {
        highPriceMicros: '418000000',
        lowPriceMicros: '417600000',
        closePriceMicros: '417950000',
        tradeCount: 5,
      },
    })
    expect(Result.getOrThrow(trailing5sTradeBucketForSymbol(revSnap, 'MSFT'))?.tradeCount).toBe(5)
    expect(
      Result.getOrThrow(trailing5sTradeBucketForSymbol(revSnap, 'MSFT', { evaluatedAt: '2026-12-30T15:35:50.000Z' })),
    ).toBeUndefined()
    expect(Result.getOrThrow(trailing5sTradeBucketForSymbol(revSnap, 'MSFT', { maximumAgeMs: 10_000 }))).toBeUndefined()

    // 3. Timed precompacted bucket expires once evaluatedAt - bucketEndAt > 30s
    const timedSnap = replayWithTrailing5sTradeBuckets(revBase, {
      MSFT: {
        bucketStartAt: '2026-12-30T15:34:35.000Z',
        bucketEndAt: '2026-12-30T15:34:40.000Z',
        highPriceMicros: '418000000',
        lowPriceMicros: '417600000',
        closePriceMicros: '417950000',
        tradeCount: 5,
      },
    })
    // At 15:35:10.000Z (exact 30.000s age from bucketEndAt 15:34:40.000Z) it is inclusive; at +1ms and +48s it is expired.
    expect(
      Result.getOrThrow(trailing5sTradeBucketForSymbol(timedSnap, 'MSFT', { evaluatedAt: '2026-12-30T15:35:10.000Z' }))
        ?.bucketEndAt,
    ).toBe('2026-12-30T15:34:40.000Z')
    expect(
      Result.getOrThrow(trailing5sTradeBucketForSymbol(timedSnap, 'MSFT', { evaluatedAt: '2026-12-30T15:35:10.001Z' })),
    ).toBeUndefined()
    expect(
      Result.getOrThrow(trailing5sTradeBucketForSymbol(timedSnap, 'MSFT', { evaluatedAt: '2026-12-30T15:35:50.000Z' })),
    ).toBeUndefined()

    // 4. Current pricing-time snapshot overrides stale cached snapshot at +48s
    const currentBucket = {
      bucketStartAt: '2026-12-30T15:35:45.000Z',
      bucketEndAt: '2026-12-30T15:35:50.000Z',
      highPriceMicros: '418200000',
      lowPriceMicros: '418050000',
      closePriceMicros: '418150000',
      tradeCount: 4,
    }
    const currentSnap = replayWithTrailing5sTradeBuckets(
      freezeEvidence({
        ...snapshot,
        manifest: {
          ...snapshot.manifest,
          observedAt: '2026-12-30T15:35:50.000Z',
          purpose: IntradaySnapshotPurpose.EntryPricing,
        },
        trades: [],
      }),
      { MSFT: currentBucket },
    )
    expect(
      Result.getOrThrow(
        trailing5sTradeBucketForSymbol(timedSnap, 'MSFT', {
          evaluatedAt: '2026-12-30T15:35:50.000Z',
          currentSnapshot: currentSnap,
        }),
      ),
    ).toEqual(currentBucket)

    // 5. Liquidation current snapshot (no trades, not evaluated) falls through only if cached bucket is fresh
    const freshTimedSnap = replayWithTrailing5sTradeBuckets(revBase, {
      MSFT: {
        bucketStartAt: '2026-12-30T15:34:55.000Z',
        bucketEndAt: '2026-12-30T15:35:00.000Z',
        highPriceMicros: '418000000',
        lowPriceMicros: '417600000',
        closePriceMicros: '417950000',
        tradeCount: 5,
      },
    })
    const liqSnap = freezeEvidence({
      ...snapshot,
      manifest: {
        ...snapshot.manifest,
        observedAt: '2026-12-30T15:35:10.000Z',
        purpose: IntradaySnapshotPurpose.Liquidation,
      },
      trades: [],
    })
    expect(
      Result.getOrThrow(
        trailing5sTradeBucketForSymbol(freshTimedSnap, 'MSFT', {
          evaluatedAt: '2026-12-30T15:35:10.000Z',
          currentSnapshot: liqSnap,
        }),
      )?.bucketEndAt,
    ).toBe('2026-12-30T15:35:00.000Z')
    expect(
      Result.getOrThrow(
        trailing5sTradeBucketForSymbol(freshTimedSnap, 'MSFT', {
          evaluatedAt: '2026-12-30T15:35:50.000Z',
          currentSnapshot: { ...liqSnap, manifest: { ...liqSnap.manifest, observedAt: '2026-12-30T15:35:50.000Z' } },
        }),
      ),
    ).toBeUndefined()
  })

  test('authoritative empty EntryPricing currentSnapshot blocks fallback to older cached snapshot', () => {
    const t0 = '2026-09-04T14:30:02.000Z'
    const t1 = '2026-09-04T14:30:10.000Z'
    const cachedBucket = {
      bucketStartAt: '2026-09-04T14:29:55.000Z',
      bucketEndAt: '2026-09-04T14:30:00.000Z',
      highPriceMicros: '101000000',
      lowPriceMicros: '100000000',
      closePriceMicros: '100500000',
      tradeCount: 2,
    }
    const cached = replayWithTrailing5sTradeBuckets(
      freezeEvidence({ ...snapshot, manifest: { ...snapshot.manifest, observedAt: t0 }, trades: [] }),
      { AAPL: cachedBucket },
    )
    const { candidateSymbols: _c, candidateEvidencePolicy: _p, ...basePricingQuery } = query
    const emptyPricingQuery = {
      ...basePricingQuery,
      symbols: ['AAPL'],
      rangeStartAt: '2026-09-04T14:29:00.000Z',
      observedAt: t1,
      maximumQuoteAgeMs: 10_000,
      minimumWatermarkLagMs: 0,
      purpose: IntradaySnapshotPurpose.EntryPricing,
    }
    const aaplQuote = snapshot.quotes.find((q) => q.symbol === 'AAPL')!
    const { cut } = streamingFixtureFromRaw(
      { bars: [], quotes: [{ ...aaplQuote, eventAt: t1, ingestedAt: t1 }], trades: [] },
      emptyPricingQuery,
    )
    const emptyCurrent = Result.getOrThrow(constructStreamingSnapshot(cut, emptyPricingQuery))
    expect(
      Result.getOrThrow(
        trailing5sTradeBucketForSymbol(cached, 'AAPL', { evaluatedAt: t1, currentSnapshot: emptyCurrent }),
      ),
    ).toBeUndefined()
  })
})
