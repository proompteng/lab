import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { decideJevEntry } from './decision'
import {
  compositeReversalDriftShadowCandidate,
  evaluateJevEntryEvidenceDrift,
  isXenonMiddayContinuationPlan,
  JEV_ENTRY_DRIFT_TIGHT_QUOTE_MAX_SPREAD_BPS,
  JEV_ENTRY_EVIDENCE_SHADOW_CANDIDATE_SCHEMA_VERSION,
  jevEligibleEntryBoundaryCrossed,
  jevEntryEvidenceShadowCandidates,
  jevPendingEntryBoundaryCrossed,
  latestFreshTradeMicros,
  v59EvidenceDriftP2ReversalShadowCandidate,
  verifyJevEntryEvidenceShadowCandidate,
  type JevEntryEvidenceShadowCandidate,
} from './entry-invalidation'
import { nativeJevDecisionEvidence, nativeJevFixture } from './native.test-support'
import { shortNativeEntryFixture } from './short-entry.test-support'
import { jevPricingQuery } from './runtime'
import { isShortExitPlan } from '../strategy/funded-exit-plan'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { persistIntradayRecordRows } from '../market-data/intraday/verification'
import { makeJevMarketTestSnapshot } from '../testing/jev-market-fixture'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'

const long = nativeJevFixture()
const short = Result.getOrThrow(shortNativeEntryFixture())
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

describe('spread-immune Jev entry evidence drift and thesis-reversal invalidation', () => {
  const baseQuote = short.snapshot.latestQuotes['AAPL']!
  const makeQuote = (bidPrice: number, askPrice: number, bidSize = 100, askSize = 100) => ({
    ...baseQuote,
    bidPrice,
    askPrice,
    bidSize,
    askSize,
  })
  const baseTrade = short.snapshot.trades[0]!
  const observedAt = '2026-09-04T15:00:05.000Z'
  const makeTrade = (price: number, eventAt: string, ingestedAt = eventAt) => ({
    ...baseTrade,
    symbol: 'AAPL',
    price,
    eventAt,
    ingestedAt,
  })

  test('enforces exact 10bp BigInt boundary for chase, post-observation reversal, and signal-bar reversal', () => {
    expect(JEV_ENTRY_DRIFT_TIGHT_QUOTE_MAX_SPREAD_BPS).toBe(15)
    const obsQuote = makeQuote(99.99, 100.01) // midpoint 100.00 (2bp spread)

    // LONG chase: +10.000bp passes, +10.001bp fails
    expect(
      Result.getOrThrow(
        evaluateJevEntryEvidenceDrift({
          short: false,
          maximumChaseDriftBps: 10,
          maximumReversalDriftBps: 10,
          observationQuote: obsQuote,
          pricingQuote: makeQuote(100.09, 100.11), // midpoint 100.10 (+10.000bp)
        }),
      ),
    ).toMatchObject({ valid: true, kind: null, reason: null, observationAnchorKind: 'tight-quote-midpoint' })
    expect(
      Result.getOrThrow(
        evaluateJevEntryEvidenceDrift({
          short: false,
          maximumChaseDriftBps: 10,
          maximumReversalDriftBps: 10,
          observationQuote: obsQuote,
          pricingQuote: makeQuote(100.090001, 100.110001), // midpoint 100.100001 (+10.0001bp)
        }),
      ),
    ).toMatchObject({ valid: false, kind: 'POST_OBSERVATION_CHASE', reason: 'Xenon entry quote drift' })

    // SHORT chase: -10.000bp passes, -10.001bp fails
    expect(
      Result.getOrThrow(
        evaluateJevEntryEvidenceDrift({
          short: true,
          maximumChaseDriftBps: 10,
          maximumReversalDriftBps: 10,
          observationQuote: obsQuote,
          pricingQuote: makeQuote(99.89, 99.91), // midpoint 99.90 (+10.000bp adverse)
        }),
      ),
    ).toMatchObject({ valid: true, kind: null })
    expect(
      Result.getOrThrow(
        evaluateJevEntryEvidenceDrift({
          short: true,
          maximumChaseDriftBps: 10,
          maximumReversalDriftBps: 10,
          observationQuote: obsQuote,
          pricingQuote: makeQuote(99.889999, 99.909999),
        }),
      ),
    ).toMatchObject({ valid: false, kind: 'POST_OBSERVATION_CHASE', reason: 'Xenon entry quote drift' })

    // LONG post-observation reversal: -10.000bp passes, -10.001bp fails
    expect(
      Result.getOrThrow(
        evaluateJevEntryEvidenceDrift({
          short: false,
          maximumChaseDriftBps: 10,
          maximumReversalDriftBps: 10,
          observationQuote: obsQuote,
          pricingQuote: makeQuote(99.89, 99.91),
        }),
      ),
    ).toMatchObject({ valid: true, kind: null })
    expect(
      Result.getOrThrow(
        evaluateJevEntryEvidenceDrift({
          short: false,
          maximumChaseDriftBps: 10,
          maximumReversalDriftBps: 10,
          observationQuote: obsQuote,
          pricingQuote: makeQuote(99.889999, 99.909999),
        }),
      ),
    ).toMatchObject({
      valid: false,
      kind: 'POST_OBSERVATION_REVERSAL',
      reason: 'Jev post-observation thesis reversal',
    })

    // SHORT post-observation reversal: +10.000bp passes, +10.001bp fails
    expect(
      Result.getOrThrow(
        evaluateJevEntryEvidenceDrift({
          short: true,
          maximumChaseDriftBps: 10,
          maximumReversalDriftBps: 10,
          observationQuote: obsQuote,
          pricingQuote: makeQuote(100.09, 100.11),
        }),
      ),
    ).toMatchObject({ valid: true, kind: null })
    expect(
      Result.getOrThrow(
        evaluateJevEntryEvidenceDrift({
          short: true,
          maximumChaseDriftBps: 10,
          maximumReversalDriftBps: 10,
          observationQuote: obsQuote,
          pricingQuote: makeQuote(100.090001, 100.110001),
        }),
      ),
    ).toMatchObject({
      valid: false,
      kind: 'POST_OBSERVATION_REVERSAL',
      reason: 'Jev post-observation thesis reversal',
    })

    // Signal-bar reversal (0bp obs->pricing drift, >10bp bar->pricing reversal)
    expect(
      Result.getOrThrow(
        evaluateJevEntryEvidenceDrift({
          short: false,
          maximumChaseDriftBps: 10,
          maximumReversalDriftBps: 10,
          observationQuote: makeQuote(99.89, 99.91),
          pricingQuote: makeQuote(99.89, 99.91),
          signalBarCloseMicros: 100_000_000n,
        }),
      ),
    ).toMatchObject({ valid: true, kind: null })
    expect(
      Result.getOrThrow(
        evaluateJevEntryEvidenceDrift({
          short: false,
          maximumChaseDriftBps: 10,
          maximumReversalDriftBps: 10,
          observationQuote: makeQuote(99.88, 99.9),
          pricingQuote: makeQuote(99.88, 99.9),
          signalBarCloseMicros: 100_000_000n,
        }),
      ),
    ).toMatchObject({ valid: false, kind: 'SIGNAL_BAR_REVERSAL', reason: 'Jev signal-bar thesis reversal' })
    expect(
      Result.getOrThrow(
        evaluateJevEntryEvidenceDrift({
          short: true,
          maximumChaseDriftBps: 10,
          maximumReversalDriftBps: 10,
          observationQuote: makeQuote(100.1, 100.12),
          pricingQuote: makeQuote(100.1, 100.12),
          signalBarCloseMicros: 100_000_000n,
        }),
      ),
    ).toMatchObject({ valid: false, kind: 'SIGNAL_BAR_REVERSAL', reason: 'Jev signal-bar thesis reversal' })
  })

  test('ignores wide IEX stub quotes and falls back to fresh trade anchors cleanly', () => {
    const wideObs = makeQuote(133.12, 135.58) // ~183bp spread
    const wideCur = makeQuote(133.12, 135.58)

    // Without fresh trade at observation, wide stub does not fabricate midpoint drift.
    expect(
      Result.getOrThrow(
        evaluateJevEntryEvidenceDrift({
          short: false,
          maximumChaseDriftBps: 10,
          maximumReversalDriftBps: 10,
          observationQuote: wideObs,
          pricingQuote: wideCur,
        }),
      ),
    ).toMatchObject({ valid: true, observationAnchorKind: null, pricingAnchorKind: null })

    // With fresh trade anchors on wide spreads: +3.7bp admitted, +12bp chase & -12bp reversal rejected.
    expect(
      Result.getOrThrow(
        evaluateJevEntryEvidenceDrift({
          short: false,
          maximumChaseDriftBps: 10,
          maximumReversalDriftBps: 10,
          observationQuote: wideObs,
          pricingQuote: wideCur,
          observationTradeMicros: 134_350_000n,
          pricingAnchorMicros: 134_400_000n,
        }),
      ),
    ).toMatchObject({ valid: true, observationAnchorKind: 'fresh-trade', pricingAnchorKind: 'fresh-trade' })

    expect(
      Result.getOrThrow(
        evaluateJevEntryEvidenceDrift({
          short: false,
          maximumChaseDriftBps: 10,
          maximumReversalDriftBps: 10,
          observationQuote: wideObs,
          pricingQuote: wideCur,
          observationTradeMicros: 134_350_000n,
          pricingAnchorMicros: 134_512_000n,
        }),
      ),
    ).toMatchObject({
      valid: false,
      kind: 'POST_OBSERVATION_CHASE',
      reason: 'Xenon entry quote drift',
      observationAnchorKind: 'fresh-trade',
      pricingAnchorKind: 'fresh-trade',
    })

    expect(
      Result.getOrThrow(
        evaluateJevEntryEvidenceDrift({
          short: false,
          maximumChaseDriftBps: 10,
          maximumReversalDriftBps: 10,
          observationQuote: wideObs,
          pricingQuote: wideCur,
          observationTradeMicros: 134_350_000n,
          pricingAnchorMicros: 134_188_000n,
        }),
      ),
    ).toMatchObject({
      valid: false,
      kind: 'POST_OBSERVATION_REVERSAL',
      reason: 'Jev post-observation thesis reversal',
      observationAnchorKind: 'fresh-trade',
      pricingAnchorKind: 'fresh-trade',
    })
  })

  test('latestFreshTradeMicros enforces causality and fails closed on invalid inputs', () => {
    const valid = makeTrade(100.25, '2026-09-04T15:00:00.000Z', '2026-09-04T15:00:00.100Z')
    const futureEvent = makeTrade(101.0, '2026-09-04T15:00:06.000Z', '2026-09-04T15:00:06.000Z')
    const futureIngest = makeTrade(102.0, '2026-09-04T15:00:04.000Z', '2026-09-04T15:00:06.000Z')
    const invertedClock = makeTrade(103.0, '2026-09-04T15:00:04.000Z', '2026-09-04T15:00:03.000Z')
    const stale = makeTrade(104.0, '2026-09-04T14:59:30.000Z', '2026-09-04T14:59:30.000Z')
    expect(
      Result.getOrThrow(
        latestFreshTradeMicros([stale, valid, futureEvent, futureIngest, invertedClock], 'AAPL', observedAt, 30_000),
      ),
    ).toBe(100_250_000n)
    expect(Result.getOrThrow(latestFreshTradeMicros([stale], 'AAPL', observedAt, 30_000))).toBeUndefined()
    expect(Result.isFailure(latestFreshTradeMicros([valid], 'AAPL', observedAt, -1))).toBe(true)
    expect(
      Result.isFailure(
        evaluateJevEntryEvidenceDrift({
          short: false,
          maximumChaseDriftBps: -1,
          maximumReversalDriftBps: 10,
          observationQuote: makeQuote(99.99, 100.01),
          pricingQuote: makeQuote(99.99, 100.01),
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        evaluateJevEntryEvidenceDrift({
          short: false,
          maximumChaseDriftBps: 10,
          maximumReversalDriftBps: 10,
          observationQuote: makeQuote(99.99, 100.01),
          pricingQuote: makeQuote(99.99, 100.01),
          maximumTightQuoteSpreadBps: -5,
        }),
      ),
    ).toBe(true)
  })

  test('isXenonMiddayContinuationPlan matches only XENON_V2D P2_ tags', () => {
    expect(isXenonMiddayContinuationPlan({ levels: { source: { setup: 'XENON_V2D', tag: 'P2_MID_SEMI' } } })).toBe(true)
    expect(isXenonMiddayContinuationPlan({ levels: { source: { setup: 'XENON_V2D', tag: 'P2_MID_ETF' } } })).toBe(true)
    expect(isXenonMiddayContinuationPlan({ levels: { source: { setup: 'XENON_V2D', tag: 'F1_DIR_SEMI' } } })).toBe(
      false,
    )
    expect(isXenonMiddayContinuationPlan({ levels: { source: { setup: 'XENON_V2D', tag: 'F3_W1A_L' } } })).toBe(false)
    expect(isXenonMiddayContinuationPlan({ levels: { source: { setup: 'SUPPORT_RECOVERY', tag: 'P2_MID' } } })).toBe(
      false,
    )
  })

  test('verifies registered opt-in shadow candidates and fails closed on tampering', () => {
    expect(Object.keys(jevEntryEvidenceShadowCandidates).sort()).toEqual([
      'jev-composite-reversal-drift.v1',
      'jev-v59-evidence-drift-p2-reversal.v1',
    ])
    for (const candidate of [v59EvidenceDriftP2ReversalShadowCandidate, compositeReversalDriftShadowCandidate]) {
      expect(candidate.schemaVersion).toBe(JEV_ENTRY_EVIDENCE_SHADOW_CANDIDATE_SCHEMA_VERSION)
      expect(candidate.mode).toBe('shadow')
      expect(candidate.grantsLiveCapitalAuthority).toBe(false)
      expect(Result.getOrThrow(verifyJevEntryEvidenceShadowCandidate(candidate))).toEqual(candidate)
    }

    // Tampered threshold with original hash fails closed.
    expect(
      Result.isFailure(
        verifyJevEntryEvidenceShadowCandidate({
          ...v59EvidenceDriftP2ReversalShadowCandidate,
          maximumReversalDriftBps: 25,
        }),
      ),
    ).toBe(true)

    // Tampered threshold even with recomputed hash under existing candidateId fails closed.
    const { policyHash: _origHash, ...origSpec } = v59EvidenceDriftP2ReversalShadowCandidate
    const mutatedSpec = { ...origSpec, maximumReversalDriftBps: 25 }
    expect(
      Result.isFailure(
        verifyJevEntryEvidenceShadowCandidate({
          ...mutatedSpec,
          policyHash: Result.getOrThrow(canonicalHashV1Result(mutatedSpec)),
        }),
      ),
    ).toBe(true)

    // Unknown candidateId fails closed.
    expect(
      Result.isFailure(
        verifyJevEntryEvidenceShadowCandidate({
          ...v59EvidenceDriftP2ReversalShadowCandidate,
          candidateId: 'jev-unknown-shadow.v1' as JevEntryEvidenceShadowCandidate['candidateId'],
        }),
      ),
    ).toBe(true)

    // Non-shadow mode or live capital authority fails closed.
    expect(
      Result.isFailure(
        verifyJevEntryEvidenceShadowCandidate({
          ...v59EvidenceDriftP2ReversalShadowCandidate,
          mode: 'live' as unknown as 'shadow',
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        verifyJevEntryEvidenceShadowCandidate({
          ...v59EvidenceDriftP2ReversalShadowCandidate,
          grantsLiveCapitalAuthority: true as unknown as false,
        }),
      ),
    ).toBe(true)
  })
})
