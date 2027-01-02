import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'
import fc from 'fast-check'

import { canonicalHashV1Result, sha256 } from '../../hash'
import { checkProperty } from '../../testing/property-test-support'
import { streamingFixture, streamingFixtureFromRaw } from '../../testing/streaming-market-fixture'
import { marketFeatureClockSkewAllowanceMs } from '../features/feature-core'
import { IntradaySnapshotPurpose, type IntradaySnapshotQuery } from '../intraday/model'
import { latestQuotes, persistIntradayRecordRows } from '../intraday/verification'
import { reproduceStreamingSnapshot } from './replay'
import { inspectObservedPricingQuote } from './inputs'
import { constructStreamingSnapshot, inspectStreamingPricingQuote, trailing5sTradeBucketsForSnapshot } from './snapshot'
import { compactStreamingProjection } from './query-cut'
import { cryptoMarketFixture } from '../../testing/crypto-market-fixture'
import { jevProtectiveQuoteIsFresh } from '../../jev/exit'
import { EquityCutFeed, SipDelayClass, sipTopics } from '../sip/provenance'

const fixture = streamingFixture()
const { candidateSymbols: _candidates, candidateEvidencePolicy: _policy, ...baseQuery } = fixture.query
const query: IntradaySnapshotQuery = {
  ...baseQuery,
  symbols: ['AAPL'],
  rangeStartAt: '2026-09-04T14:29:00.000Z',
  maximumQuoteAgeMs: 10_000,
  minimumWatermarkLagMs: 0,
  purpose: IntradaySnapshotPurpose.EntryPricing,
}
const quote = fixture.snapshot.latestQuotes['AAPL']
if (quote === undefined) throw new Error('Missing fixture quote')

test('QQQ and SMH can price a fresh SIP cut but cannot reuse an IEX quote during handoff', () => {
  const symbols = ['QQQ', 'SMH']
  const iexQuotes = fixture.snapshot.quotes.filter((entry) => symbols.includes(entry.symbol))
  const iexCut = streamingFixtureFromRaw(
    {
      bars: [],
      trades: [],
      quotes: iexQuotes.map((entry) =>
        entry.symbol === 'SMH'
          ? { ...entry, eventAt: '2026-09-04T14:29:56.000Z', ingestedAt: '2026-09-04T14:29:56.000Z' }
          : entry,
      ),
    },
    { ...query, symbols },
  ).snapshot
  expect(Object.keys(iexCut.latestQuotes).sort()).toEqual(symbols)
  const sipQuery = {
    ...query,
    symbols,
    feed: EquityCutFeed.Sip,
    delayClass: SipDelayClass.RealTimeConsolidated,
    universeId: 'sip-cutover-fixture',
    universeSymbolHash: sha256(symbols.join(',')),
    universe: symbols,
    sourceTopics: sipTopics,
  }
  const sipQuotes = iexQuotes.map((entry) => ({
    ...entry,
    feed: sipQuery.feed,
    delayClass: sipQuery.delayClass,
    universeId: sipQuery.universeId,
    universeSymbolHash: sipQuery.universeSymbolHash,
    sourceTopic: sipTopics.quotes,
  }))
  const { cut, snapshot } = streamingFixtureFromRaw({ bars: [], trades: [], quotes: sipQuotes }, sipQuery)
  const oldQuote = iexCut.latestQuotes['SMH']
  const current = cut.projection.quoteHistory.get('SMH')?.at(-1)
  if (oldQuote === undefined || current === undefined) throw new Error('Missing SMH cutover quotes')
  const mixed = {
    ...cut,
    projection: {
      ...cut.projection,
      quoteHistory: new Map(cut.projection.quoteHistory).set('SMH', [{ ...current, value: oldQuote }]),
    },
  }
  expect(constructStreamingSnapshot(mixed, sipQuery)).toMatchObject({
    _tag: 'Failure',
    failure: { reason: 'identity' },
  })
  expect(compactStreamingProjection(mixed, sipQuery)).toMatchObject({
    _tag: 'Failure',
    failure: { reason: 'identity' },
  })
  expect(snapshot.manifest.observedAt).toBe(iexCut.manifest.observedAt)
  expect(snapshot.quotes.map(({ symbol, feed }) => [symbol, feed])).toEqual(symbols.map((symbol) => [symbol, 'sip']))
  expect(
    Result.getOrThrow(
      reproduceStreamingSnapshot(snapshot.manifest, Result.getOrThrow(persistIntradayRecordRows(snapshot))),
    ),
  ).toEqual(snapshot)
})

test.each(['BTC/USD', 'ETH/USD', 'SOL/USD'] as const)(
  'held %s pricing needs no entry chart history and retains replay and stale-quote rejection',
  (symbol) => {
    const crypto = cryptoMarketFixture(symbol)
    const { candidateSymbols: _candidates, candidateEvidencePolicy: _policy, ...request } = crypto.query
    const pricing = {
      ...request,
      purpose: IntradaySnapshotPurpose.Liquidation,
      rangeStartAt: new Date(Date.parse(request.rangeEndAt) - 60_000).toISOString(),
      minimumWatermarkLagMs: 0,
    }
    const original = Result.getOrThrow(constructStreamingSnapshot(crypto.cut, pricing))
    const projection = Result.getOrThrow(compactStreamingProjection(crypto.cut, pricing))
    expect(projection.bars.size).toBe(0)
    expect(projection.features.size).toBe(0)
    const recent = {
      ...crypto.cut,
      projection,
      bootstrap: {
        ...crypto.cut.bootstrap,
        observedAtMs: Date.parse(pricing.observedAt) - 1000,
        lowerTimestampMs: Date.parse(pricing.rangeEndAt) - 125_000,
      },
    }
    const snapshot = Result.getOrThrow(constructStreamingSnapshot(recent, pricing))
    expect(snapshot.latestQuotes).toEqual(original.latestQuotes)
    expect(
      Result.getOrThrow(
        reproduceStreamingSnapshot(snapshot.manifest, Result.getOrThrow(persistIntradayRecordRows(snapshot))),
      ),
    ).toEqual(snapshot)
    const heldQuote = snapshot.latestQuotes[symbol]
    if (heldQuote === undefined) throw new Error('Held crypto pricing fixture must retain its executable quote')
    expect(jevProtectiveQuoteIsFresh(heldQuote, pricing.observedAt, pricing.maximumQuoteAgeMs)).toBe(true)
    expect(
      jevProtectiveQuoteIsFresh(
        heldQuote,
        new Date(Date.parse(pricing.observedAt) + 11_000).toISOString(),
        pricing.maximumQuoteAgeMs,
      ),
    ).toBe(false)
  },
)

describe.each([IntradaySnapshotPurpose.EntryPricing, IntradaySnapshotPurpose.Liquidation])(
  '%s quotes across the completed-minute boundary',
  (purpose) => {
    test.each(['2026-09-04T14:29:59.000Z', '2026-09-04T14:29:52.000Z'])(
      'constructs and reproduces pricing with the still-fresh quote at %s',
      (eventAt) => {
        const snapshot = streamingFixtureFromRaw(
          {
            ...fixture.archive,
            quotes: [{ ...quote, eventAt, ingestedAt: eventAt }],
          },
          { ...query, purpose },
        ).snapshot
        expect(snapshot.latestQuotes['AAPL']?.eventAt).toBe(eventAt)
        expect(
          Result.getOrThrow(
            reproduceStreamingSnapshot(snapshot.manifest, Result.getOrThrow(persistIntradayRecordRows(snapshot))),
          ),
        ).toEqual(snapshot)
      },
    )

    test.each([
      ['2026-09-04T14:29:52.000000000Z', true],
      ['2026-09-04T14:29:51.999999999Z', false],
    ] as const)('preserves the exact quote-age boundary at %s', (eventAt, accepted) => {
      expect(
        Result.isSuccess(latestQuotes({ ...query, purpose }, [{ ...quote, eventAt, ingestedAt: eventAt }], [])),
      ).toBe(accepted)
    })

    test('still fails the complete pricing snapshot when a required symbol has no quote', () => {
      expect(latestQuotes({ ...query, purpose, symbols: ['AAPL', 'AMZN'] }, [quote], [])).toMatchObject({
        _tag: 'Failure',
        failure: { reason: 'not-ready', facts: { symbol: 'AMZN' } },
      })
    })

    test.each(['event', 'ingestion'] as const)('rejects future %s beyond the permitted producer clock skew', (kind) => {
      const ingestedAt = new Date(Date.parse(query.observedAt) + marketFeatureClockSkewAllowanceMs + 1).toISOString()
      const eventAt = kind === 'event' ? ingestedAt : '2026-09-04T14:29:59.000Z'
      expect(() =>
        streamingFixtureFromRaw(
          { ...fixture.archive, quotes: [{ ...quote, eventAt, ingestedAt }] },
          { ...query, purpose },
        ),
      ).toThrow()
    })
  },
)

const baseTrade = fixture.snapshot.trades.find((entry) => entry.symbol === 'AAPL')
if (baseTrade === undefined) throw new Error('Missing fixture trade')
const trade = (offset: number, relativeMs: number, price: number) => {
  const eventAt = new Date(Date.parse(query.rangeEndAt) + relativeMs).toISOString()
  return { ...baseTrade, sourceOffset: String(offset), eventAt, ingestedAt: eventAt, price }
}

test('EntryPricing captures a fresh post-decision trade while excluding trades after observedAt', () => {
  const decisionTrade = trade(101, -10_000, 100.1)
  const freshTrade = trade(102, 1_000, 100.25)
  const { cut, snapshot } = streamingFixtureFromRaw(
    {
      bars: [],
      quotes: [quote],
      trades: [decisionTrade, freshTrade],
    },
    query,
  )
  const history = cut.projection.tradeHistory.get('AAPL')!
  const futureCut = {
    ...cut,
    projection: {
      ...cut.projection,
      tradeHistory: new Map(cut.projection.tradeHistory).set('AAPL', [
        ...history,
        {
          ...history.at(-1)!,
          availableAtMs: Date.parse(query.observedAt) + 1,
          value: trade(103, 3_000, 100.9),
        },
      ]),
    },
  }
  const actual = Result.getOrThrow(constructStreamingSnapshot(futureCut, query))
  expect(actual).toEqual(snapshot)
  expect(actual.trades).toHaveLength(1)
  expect(actual.trades[0]).toMatchObject({ symbol: 'AAPL', price: 100.25, eventAt: freshTrade.eventAt })
  const compact = Result.getOrThrow(compactStreamingProjection(futureCut, query))
  expect(compact.trades.size).toBe(1)
  expect(compact.trades.get('AAPL')?.value.price).toBe(100.25)
  expect(
    Result.getOrThrow(
      reproduceStreamingSnapshot(actual.manifest, Result.getOrThrow(persistIntradayRecordRows(actual))),
    ),
  ).toEqual(actual)
})

test('property: pricing preserves only the fresh completed trade range across retries, late prints and compaction', () => {
  checkProperty(
    'pricing-completed-trades',
    fc.property(
      fc.array(fc.integer({ min: 9_000, max: 11_000 }), { maxLength: 12 }),
      fc.integer({ min: 0, max: 8 }),
      fc.integer({ min: 1, max: 1_999 }),
      (cents, bucketsAgo, jitter) => {
        const start = -(bucketsAgo + 1) * 5_000
        const trades = cents.flatMap((price, i) => {
          const at = start + jitter + i * 200
          const print = trade(2 * i, at, price / 100)
          return [print, print, trade(2 * i + 1, at - 1, 200)]
        })
        const current = trade(100, jitter, 120)
        const { cut } = streamingFixtureFromRaw({ bars: [], quotes: [quote], trades: [...trades, current] }, query)
        const projection = Result.getOrThrow(compactStreamingProjection(cut, query))
        const snapshot = Result.getOrThrow(constructStreamingSnapshot({ ...cut, projection }, query))
        expect(snapshot.trades).toEqual([current])
        const range = trailing5sTradeBucketsForSnapshot(snapshot)?.['AAPL']
        const age = Date.parse(query.observedAt) - Date.parse(query.rangeEndAt) + bucketsAgo * 5_000
        const close = cents.at(-1)
        if (close === undefined || age > 30_000) {
          expect(range).toBeUndefined()
        } else {
          const bucketStartMs = Date.parse(query.rangeEndAt) + start
          expect(range).toEqual({
            bucketStartAt: new Date(bucketStartMs).toISOString(),
            bucketEndAt: new Date(bucketStartMs + 5_000).toISOString(),
            highPriceMicros: String(Math.max(...cents) * 10_000),
            lowPriceMicros: String(Math.min(...cents) * 10_000),
            closePriceMicros: String(close * 10_000),
            tradeCount: cents.length,
          })
        }
      },
    ),
  )
}, 150_000)

test('property: pricing admits a quote before the minute boundary only within its exact freshness bound', () => {
  const end = Date.parse(query.rangeEndAt)
  checkProperty(
    'pricing-minute-boundary',
    fc.property(
      fc.integer({ min: 1, max: 10_000 }),
      fc.integer({ min: 1, max: 10_001 }),
      fc.constantFrom(IntradaySnapshotPurpose.EntryPricing, IntradaySnapshotPurpose.Liquidation),
      (afterBoundaryMs, beforeBoundaryMs, purpose) => {
        const eventAt = new Date(end - beforeBoundaryMs).toISOString()
        const observedAt = new Date(end + afterBoundaryMs).toISOString()
        expect(
          Result.isSuccess(
            latestQuotes({ ...query, purpose, observedAt }, [{ ...quote, eventAt, ingestedAt: eventAt }], []),
          ),
        ).toBe(beforeBoundaryMs + afterBoundaryMs <= query.maximumQuoteAgeMs)
      },
    ),
  )
})

describe('inspectObservedPricingQuote and inspectStreamingPricingQuote', () => {
  const sustainedStaleAfterMs = 60_000
  const liquidationQuery: IntradaySnapshotQuery = {
    ...query,
    purpose: IntradaySnapshotPurpose.Liquidation,
  }
  const rangeEndMs = Date.parse(liquidationQuery.rangeEndAt)
  const makeCut = (
    observedAt: string,
    quotes: (typeof quote)[],
    options?: {
      readonly availabilityMode?: 'observed' | 'simulated'
      readonly rejectedQuote?: boolean
      readonly queryOverride?: Partial<IntradaySnapshotQuery>
    },
  ) => {
    const q: IntradaySnapshotQuery = { ...liquidationQuery, observedAt, ...options?.queryOverride }
    const freshAt = new Date(rangeEndMs + 1_000).toISOString()
    const freshQuery: IntradaySnapshotQuery = {
      ...liquidationQuery,
      observedAt: new Date(rangeEndMs + 2_000).toISOString(),
    }
    const built = streamingFixtureFromRaw(
      { bars: [], quotes: [{ ...quote, eventAt: freshAt, ingestedAt: freshAt }], trades: [] },
      freshQuery,
    )
    const quoteHistory = new Map(built.cut.projection.quoteHistory)
    if (quotes.length === 0) {
      quoteHistory.delete('AAPL')
    } else {
      quoteHistory.set(
        'AAPL',
        quotes.map((value, index) => ({
          value,
          availableAtMs: Math.min(Date.parse(value.ingestedAt), Date.parse(q.observedAt)),
          sequence: index + 1,
          recordHash: Result.getOrThrow(canonicalHashV1Result(value)),
        })),
      )
    }
    const projection = {
      ...built.cut.projection,
      quoteHistory,
      ...(options?.availabilityMode === undefined ? {} : { availabilityMode: options.availabilityMode }),
      ...(options?.rejectedQuote
        ? {
            rejections: new Map([
              [
                `${q.sourceTopics.quotes}:0`,
                [{ reason: 'malformed', availableAtMs: Date.parse(q.observedAt), offset: '0' }],
              ],
            ]),
          }
        : {}),
    }
    return { query: q, cut: { ...built.cut, projection } }
  }

  test('returns LoadSnapshot for fresh quotes and EntryPricing queries', () => {
    const observedAt = new Date(rangeEndMs + 15_000).toISOString()
    const freshAt = new Date(rangeEndMs + 5_000).toISOString()
    const fresh = makeCut(observedAt, [{ ...quote, eventAt: freshAt, ingestedAt: freshAt }])
    expect(inspectObservedPricingQuote(fresh.cut.projection, fresh.query, sustainedStaleAfterMs)).toEqual({
      _tag: 'LoadSnapshot',
    })
    expect(inspectStreamingPricingQuote(fresh.cut, fresh.query, sustainedStaleAfterMs)).toEqual({
      _tag: 'LoadSnapshot',
    })

    const staleAt = new Date(rangeEndMs - 20_000).toISOString()
    const entryQuery = makeCut(observedAt, [{ ...quote, eventAt: staleAt, ingestedAt: staleAt }], {
      queryOverride: { purpose: IntradaySnapshotPurpose.EntryPricing },
    })
    expect(inspectObservedPricingQuote(entryQuery.cut.projection, entryQuery.query, sustainedStaleAfterMs)).toEqual({
      _tag: 'LoadSnapshot',
    })
  })

  test('classifies healthy 10s-60s sparse-tape quotes as TransientStaleQuote for both pre-range and post-range', () => {
    const observedAt = new Date(rangeEndMs + 37_000).toISOString()
    const preRangeAt = new Date(rangeEndMs - 5_000).toISOString()
    const preRange = makeCut(observedAt, [{ ...quote, eventAt: preRangeAt, ingestedAt: preRangeAt }])
    expect(inspectStreamingPricingQuote(preRange.cut, preRange.query, sustainedStaleAfterMs)).toEqual({
      _tag: 'TransientStaleQuote',
      symbol: 'AAPL',
      eventAt: preRangeAt,
      quoteAgeMs: 42_000,
    })

    const postRangeAt = new Date(rangeEndMs + 1_000).toISOString()
    const postRange = makeCut(observedAt, [{ ...quote, eventAt: postRangeAt, ingestedAt: postRangeAt }])
    expect(inspectStreamingPricingQuote(postRange.cut, postRange.query, sustainedStaleAfterMs)).toEqual({
      _tag: 'TransientStaleQuote',
      symbol: 'AAPL',
      eventAt: postRangeAt,
      quoteAgeMs: 36_000,
    })
  })

  test('returns LoadSnapshot for sustained stale (>=60s) and absent quotes so snapshot verification fails loudly', () => {
    const observedAt = new Date(rangeEndMs + 30_000).toISOString()
    const sustainedAt = new Date(Date.parse(observedAt) - sustainedStaleAfterMs).toISOString()
    const sustained = makeCut(observedAt, [{ ...quote, eventAt: sustainedAt, ingestedAt: sustainedAt }])
    expect(inspectStreamingPricingQuote(sustained.cut, sustained.query, sustainedStaleAfterMs)).toEqual({
      _tag: 'LoadSnapshot',
    })
    const sustainedSnapshot = constructStreamingSnapshot(sustained.cut, sustained.query)
    expect(Result.isFailure(sustainedSnapshot)).toBe(true)
    if (Result.isFailure(sustainedSnapshot)) {
      expect(sustainedSnapshot.failure.reason).toBe('not-ready')
    }

    const absent = makeCut(observedAt, [])
    expect(inspectStreamingPricingQuote(absent.cut, absent.query, sustainedStaleAfterMs)).toEqual({
      _tag: 'LoadSnapshot',
    })
    const absentSnapshot = constructStreamingSnapshot(absent.cut, absent.query)
    expect(Result.isFailure(absentSnapshot)).toBe(true)
    if (Result.isFailure(absentSnapshot)) {
      expect(absentSnapshot.failure.reason).toBe('not-ready')
    }
  })

  test('returns LoadSnapshot for withdrawn quotes, bad ingestion delay, unbootstrapped cuts, or quote rejections', () => {
    const observedAt = new Date(rangeEndMs + 30_000).toISOString()
    const staleAt = new Date(rangeEndMs + 5_000).toISOString()

    for (const withdrawn of [
      { ...quote, eventAt: staleAt, ingestedAt: staleAt, bidPrice: 0 },
      { ...quote, eventAt: staleAt, ingestedAt: staleAt, askPrice: 0 },
    ]) {
      const cut = makeCut(observedAt, [withdrawn])
      expect(inspectStreamingPricingQuote(cut.cut, cut.query, sustainedStaleAfterMs)).toEqual({
        _tag: 'LoadSnapshot',
      })
    }

    const lateIngestedAt = new Date(
      Date.parse(staleAt) + liquidationQuery.maximumQuoteAgeMs + marketFeatureClockSkewAllowanceMs + 1,
    ).toISOString()
    const late = makeCut(observedAt, [{ ...quote, eventAt: staleAt, ingestedAt: lateIngestedAt }])
    expect(inspectStreamingPricingQuote(late.cut, late.query, sustainedStaleAfterMs)).toEqual({
      _tag: 'LoadSnapshot',
    })

    const unbootstrapped = makeCut(observedAt, [{ ...quote, eventAt: staleAt, ingestedAt: staleAt }], {
      availabilityMode: 'simulated',
    })
    expect(inspectStreamingPricingQuote(unbootstrapped.cut, unbootstrapped.query, sustainedStaleAfterMs)).toEqual({
      _tag: 'LoadSnapshot',
    })

    const rejected = makeCut(observedAt, [{ ...quote, eventAt: staleAt, ingestedAt: staleAt }], {
      rejectedQuote: true,
    })
    expect(inspectStreamingPricingQuote(rejected.cut, rejected.query, sustainedStaleAfterMs)).toEqual({
      _tag: 'LoadSnapshot',
    })
  })

  test('ignores unrelated-symbol quote rejections while still failing closed on target-symbol rejections', () => {
    const observedAt = new Date(rangeEndMs + 30_000).toISOString()
    const staleAt = new Date(rangeEndMs + 5_000).toISOString()
    const base = makeCut(observedAt, [{ ...quote, eventAt: staleAt, ingestedAt: staleAt }])

    const unrelatedRejection = {
      ...base.cut,
      projection: {
        ...base.cut.projection,
        rejections: new Map([
          [
            `${base.query.sourceTopics.quotes}:0`,
            [{ reason: 'availability', availableAtMs: Date.parse(observedAt), offset: '0', symbol: 'NVDA' }],
          ],
        ]),
      },
    }
    expect(inspectStreamingPricingQuote(unrelatedRejection, base.query, sustainedStaleAfterMs)).toEqual({
      _tag: 'TransientStaleQuote',
      symbol: 'AAPL',
      eventAt: staleAt,
      quoteAgeMs: 25_000,
    })

    const targetRejection = {
      ...base.cut,
      projection: {
        ...base.cut.projection,
        rejections: new Map([
          [
            `${base.query.sourceTopics.quotes}:0`,
            [{ reason: 'availability', availableAtMs: Date.parse(observedAt), offset: '0', symbol: 'AAPL' }],
          ],
        ]),
      },
    }
    expect(inspectStreamingPricingQuote(targetRejection, base.query, sustainedStaleAfterMs)).toEqual({
      _tag: 'LoadSnapshot',
    })
  })

  test('classifies multi-symbol liquidation queries when one leg is transiently stale and peers are fresh', () => {
    const observedAt = new Date(rangeEndMs + 30_000).toISOString()
    const staleAt = new Date(rangeEndMs + 5_000).toISOString()
    const freshAt = new Date(rangeEndMs + 28_000).toISOString()
    const aaplQuote = { ...quote, symbol: 'AAPL', eventAt: staleAt, ingestedAt: staleAt }
    const qqqQuote = { ...quote, symbol: 'QQQ', eventAt: freshAt, ingestedAt: freshAt }
    const base = makeCut(observedAt, [aaplQuote], {
      queryOverride: { symbols: ['AAPL', 'QQQ'] },
    })
    const quoteHistory = new Map(base.cut.projection.quoteHistory)
    quoteHistory.set('QQQ', [
      {
        value: qqqQuote,
        availableAtMs: Math.min(Date.parse(qqqQuote.ingestedAt), Date.parse(observedAt)),
        sequence: 2,
        recordHash: Result.getOrThrow(canonicalHashV1Result(qqqQuote)),
      },
    ])
    const multiCut = { ...base.cut, projection: { ...base.cut.projection, quoteHistory } }
    expect(inspectStreamingPricingQuote(multiCut, base.query, sustainedStaleAfterMs)).toEqual({
      _tag: 'TransientStaleQuote',
      symbol: 'AAPL',
      eventAt: staleAt,
      quoteAgeMs: 25_000,
    })
  })
})
