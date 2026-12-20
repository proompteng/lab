import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { decideJevEntry } from './decision'
import { jevEligibleEntryBoundaryCrossed, jevPendingEntryBoundaryCrossed } from './entry-invalidation'
import { nativeJevDecisionEvidence, nativeJevFixture } from './native.test-support'
import { retainedJevProtocolV50Document } from './protocol'
import { shortNativeEntryFixture } from './short-entry.test-support'
import { jevPricingQuery } from './runtime'
import { isShortExitPlan } from '../strategy/funded-exit-plan'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { persistIntradayRecordRows } from '../market-data/intraday/verification'
import { makeJevMarketTestSnapshot } from '../testing/jev-market-fixture'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'

const long = nativeJevFixture(undefined, undefined, undefined, retainedJevProtocolV50Document)
const short = Result.getOrThrow(shortNativeEntryFixture(undefined, retainedJevProtocolV50Document))
const longTarget = Result.getOrThrow(decideJevEntry(nativeJevDecisionEvidence(long)))

describe.each([
  ['long', long, longTarget],
  ['short', short, short.decision],
] as const)('pending %s entry boundary evidence', (_side, fixture, target) => {
  test.each([
    'stop',
    'target',
    'inside',
    'wide-stop',
    'wide-target',
    'stale',
    'future-clock',
    'missing-bid',
    'missing-ask',
    'wrong-symbol',
    'wrong-source',
    'malformed',
  ] as const)('uses the original executable-side boundaries with %s evidence', (scenario) => {
    const plan = target.exitPolicy.plans['AAPL']
    if (plan === undefined) throw new Error('Expected funded plan')
    const shortSide = isShortExitPlan(plan)
    const observedAt = new Date(Date.parse(target.decidedAt) + 1_000).toISOString()
    const evaluatedAt =
      scenario === 'stale'
        ? new Date(Date.parse(observedAt) + fixture.protocol.maximumQuoteAgeMs + 1).toISOString()
        : scenario === 'future-clock'
          ? target.decidedAt
          : observedAt
    const query = Result.getOrThrow(
      jevPricingQuery(
        fixture.draft,
        fixture.protocol,
        fixture.snapshot.manifest.calendar,
        observedAt,
        [scenario === 'wrong-symbol' ? 'AMZN' : 'AAPL'],
        IntradaySnapshotPurpose.Liquidation,
      ),
    )
    const stop = Number(plan.levels.stopPriceMicros) / 1_000_000
    const profit = Number(plan.levels.profitLimitPriceMicros) / 1_000_000
    const boundary =
      scenario === 'target' || scenario === 'wide-target' ? profit : scenario === 'inside' ? (stop + profit) / 2 : stop
    const spread = scenario.startsWith('wide-') ? boundary / 100 : 0.01
    const raw = makeJevMarketTestSnapshot(fixture.protocol, { ...query, archiveWatermarks: [] }, { AAPL: 0.02 }, 10)
    const snapshot = streamingFixtureFromRaw(
      {
        ...raw,
        quotes: raw.quotes.map((quote) => ({
          ...quote,
          eventAt: observedAt,
          bidPrice: shortSide ? boundary - spread : boundary,
          askPrice: shortSide ? boundary : boundary + spread,
          bidSize: scenario === 'missing-bid' ? 0 : 100,
          askSize: scenario === 'missing-ask' ? 0 : 100,
        })),
      },
      query,
    ).snapshot
    const source = {
      manifest:
        scenario === 'wrong-source'
          ? { ...snapshot.manifest, universeId: 'unrelated-source' }
          : scenario === 'malformed'
            ? { ...snapshot.manifest, contentHash: '0'.repeat(64) }
            : snapshot.manifest,
      rows: Result.getOrThrow(persistIntradayRecordRows(snapshot)),
    }
    const result = jevPendingEntryBoundaryCrossed(target, 'AAPL', observedAt, evaluatedAt, source)
    if (
      scenario === 'stop' ||
      scenario === 'target' ||
      scenario === 'inside' ||
      scenario.startsWith('wide-') ||
      scenario === 'stale' ||
      scenario === 'missing-bid' ||
      scenario === 'missing-ask'
    )
      expect(Result.getOrThrow(result)).toBe(scenario === 'stop' || scenario === 'target')
    else expect(Result.isFailure(result)).toBe(true)
  })
})

test.each([
  [153.22, 153.67, false],
  [153.6, 153.61, true],
  [153.58, 153.59, false],
  [153.09, 153.1, true],
] as const)('NVDA pending short quote %s/%s preserves existing entry spread quality', (bidPrice, askPrice, crossed) => {
  const quote = short.snapshot.latestQuotes['AAPL']
  if (quote === undefined) throw new Error('Expected quote fixture')
  expect(
    Result.getOrThrow(
      jevEligibleEntryBoundaryCrossed(
        { short: true, stopPriceMicros: '153600000', profitLimitPriceMicros: '153100000' },
        { ...quote, symbol: 'NVDA', bidPrice, askPrice },
      ),
    ),
  ).toBe(crossed)
})

test('v52 wide-quote boundary invalidation triggers only when both sides cross stop or target', () => {
  const quote = short.snapshot.latestQuotes['AAPL']
  if (quote === undefined) throw new Error('Expected quote fixture')
  const longLevels = { short: false, stopPriceMicros: '100000000', profitLimitPriceMicros: '102000000' }
  const shortLevels = { short: true, stopPriceMicros: '102000000', profitLimitPriceMicros: '100000000' }

  // Wide quote straddling stop (bid 99.50 <= 100.00, ask 100.50 > 100.00): NOT invalidated
  expect(
    Result.getOrThrow(jevEligibleEntryBoundaryCrossed(longLevels, { ...quote, bidPrice: 99.5, askPrice: 100.5 }, true)),
  ).toBe(false)
  // Wide quote with BOTH sides <= stop (bid 99.00, ask 99.90): invalidated in v52, ignored in legacy v50
  expect(
    Result.getOrThrow(jevEligibleEntryBoundaryCrossed(longLevels, { ...quote, bidPrice: 99.0, askPrice: 99.9 }, false)),
  ).toBe(false)
  expect(
    Result.getOrThrow(jevEligibleEntryBoundaryCrossed(longLevels, { ...quote, bidPrice: 99.0, askPrice: 99.9 }, true)),
  ).toBe(true)
  // Wide quote with BOTH sides >= target (bid 102.10, ask 103.00): invalidated in v52
  expect(
    Result.getOrThrow(
      jevEligibleEntryBoundaryCrossed(longLevels, { ...quote, bidPrice: 102.1, askPrice: 103.0 }, true),
    ),
  ).toBe(true)
  // Wide short quote with BOTH sides >= stop (bid 102.10, ask 103.00): invalidated in v52
  expect(
    Result.getOrThrow(
      jevEligibleEntryBoundaryCrossed(shortLevels, { ...quote, bidPrice: 102.1, askPrice: 103.0 }, true),
    ),
  ).toBe(true)
  // Zero displayed size fails closed (not invalidated by empty book)
  expect(
    Result.getOrThrow(
      jevEligibleEntryBoundaryCrossed(longLevels, { ...quote, bidPrice: 99.0, askPrice: 99.9, bidSize: 0 }, true),
    ),
  ).toBe(false)
})
