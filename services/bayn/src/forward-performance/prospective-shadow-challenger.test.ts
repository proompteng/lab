import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { canonicalHashV1Result } from '../hash'
import {
  buildSelfLearningFeedbackReceipt,
  compareLiveVsShadowChallengers,
  type LiveSessionSummaryForComparison,
  type ShadowChallengerReceiptLike,
} from './prospective-shadow-challenger'

const makeLiveSession = (
  date: string,
  netMicros: string | null,
  overrides: Partial<LiveSessionSummaryForComparison> = {},
): LiveSessionSummaryForComparison => ({
  date,
  metrics: {
    netRealizedMicros: netMicros,
    entryFillRate: 0.8,
    collarMissRate: 0.1,
    entryVsSignal: { samples: 2, meanBps: 2.0, medianBps: 2.0 },
    entryVsReference: { samples: 2, meanBps: 1.0, medianBps: 1.0 },
    roundTrip: { samples: 2, meanBps: 4.0, medianBps: 4.0 },
    entries: 4,
    fills: 4,
    ...overrides.metrics,
  },
  evidence: {
    openingEquityMicros: '100000000000',
    reconciliationExact: true,
    pendingFees: 0,
    eodEvidence: true,
    unresolvedOrders: 0,
    unresolvedFills: 0,
    unverifiedDecisions: 0,
    missingFillEvents: 0,
    ...overrides.evidence,
  },
  ...(overrides.entries === undefined ? {} : { entries: overrides.entries }),
  ...(overrides.byTag === undefined ? {} : { byTag: overrides.byTag }),
  ...(overrides.skipAttribution === undefined ? {} : { skipAttribution: overrides.skipAttribution }),
  ...(overrides.executionLatency === undefined ? {} : { executionLatency: overrides.executionLatency }),
})

const makeChallenger = (
  challengerId: string,
  sessionDate: string,
  netPnlMicros: string | null,
  status: ShadowChallengerReceiptLike['status'] = 'MEASURED',
): ShadowChallengerReceiptLike => {
  const material = {
    schemaVersion: 'bayn.shadow-challenger-session.v1' as const,
    mode: 'shadow' as const,
    grantsLiveCapitalAuthority: false as const,
    challengerId,
    strategyName: challengerId === 'jev-v57-shadow' ? 'jev' : 'xenon-intraday-core',
    protocolSchemaVersion: challengerId === 'jev-v57-shadow' ? 'bayn.jev.protocol.v57' : 'bayn.jev.protocol.v58',
    sessionDate,
    status,
    entries: 4,
    fills: 4,
    grossPnlMicros: netPnlMicros,
    feesMicros: '0',
    netPnlMicros,
    tradedNotionalMicros: '100000000000',
    entryFillRate: 1.0,
    entryVsSignalMedianBps: 1.5,
    entryVsReferenceMedianBps: 0.5,
    roundTrip: { samples: 4, meanBps: 3.0, medianBps: 3.0 },
  }
  return { ...material, contentHash: Result.getOrThrow(canonicalHashV1Result(material)) }
}

describe('prospective-shadow-challenger', () => {
  test('compares live vs shadow challengers with fail-closed incomplete handling', () => {
    const live = [
      makeLiveSession('2026-12-21', '100000000'),
      makeLiveSession('2026-12-22', '50000000'),
      makeLiveSession('2026-12-23', null, {
        evidence: {
          openingEquityMicros: '100000000000',
          reconciliationExact: false,
          pendingFees: 1,
          eodEvidence: false,
          unresolvedOrders: 0,
          unresolvedFills: 0,
          unverifiedDecisions: 0,
          missingFillEvents: 0,
        },
      }),
      makeLiveSession('2026-12-24', '90000000', {
        metrics: {
          netRealizedMicros: '90000000',
          entryFillRate: 1,
          collarMissRate: 0,
          entryVsSignal: { samples: 1, meanBps: 1, medianBps: 1 },
          entryVsReference: { samples: 1, meanBps: 1, medianBps: 1 },
          roundTrip: { samples: 1, meanBps: 2, medianBps: 2 },
          entries: 1,
          fills: 1,
          nonFlatEodPositions: 1,
        },
      }),
    ]
    const challengers = [
      makeChallenger('jev-v57-shadow', '2026-12-21', '250000000'),
      makeChallenger('jev-v57-shadow', '2026-12-22', '150000000'),
      makeChallenger('xenon-v2d-theoretical-parity', '2026-12-21', '120000000'),
      makeChallenger('xenon-v2d-theoretical-parity', '2026-12-22', '60000000'),
    ]
    const result = Result.getOrThrow(compareLiveVsShadowChallengers(live, challengers))
    expect(result.schemaVersion).toBe('bayn.prospective-shadow-comparison.v1')
    expect(result.mode).toBe('shadow')
    expect(result.grantsLiveCapitalAuthority).toBe(false)
    expect(result.totalLiveSessions).toBe(4)
    expect(result.challengers).toHaveLength(2)

    const v57 = result.challengers.find((c) => c.challengerId === 'jev-v57-shadow')!
    expect(v57.matchedSessions).toBe(2)
    expect(v57.incompleteSessions).toBe(2)
    expect(v57.cumulativeLiveNetMicros).toBe('150000000')
    expect(v57.cumulativeChallengerNetMicros).toBe('400000000')
    expect(v57.cumulativeExcessNetMicros).toBe('250000000')
    expect(v57.meanDailyExcessBps).toBe(12.5)
    expect(v57.entryFillRateDelta).toBeCloseTo(0.2, 6)
    expect(v57.entryVsSignalSlippageDeltaBps).toBe(-0.5)
    expect(v57.roundTripSlippageDeltaBps).toBe(-1)
  })

  test('emits self-learning feedback signals for collar miss, short bid depth, latency, and negative tag', () => {
    const live = [
      makeLiveSession('2026-12-21', '-10000000', {
        metrics: {
          netRealizedMicros: '-10000000',
          entryFillRate: 0.5,
          collarMissRate: 0.25,
          entryVsSignal: { samples: 2, meanBps: 7.0, medianBps: 7.0 },
          entryVsReference: { samples: 2, meanBps: 2.0, medianBps: 2.0 },
          roundTrip: { samples: 2, meanBps: 10.0, medianBps: 10.0 },
          entries: 4,
          fills: 4,
        },
        byTag: [{ tag: 'F3_W1A_S', fills: 3, netRealizedMicros: '-25000000' }],
        skipAttribution: {
          totalSkipped: 2,
          byReason: { SHORT_BID_DEPTH: 1, COLLAR_MISS: 1 },
          legs: [
            { side: 'SELL', reason: 'SHORT_BID_DEPTH' },
            { side: 'SELL', reason: 'COLLAR_MISS' },
          ],
        },
        executionLatency: {
          submitToAckMs: { samples: 4, p95Ms: 1800 },
          barCloseToFirstFillMs: { samples: 4, p95Ms: 6200 },
        },
      }),
    ]
    const feedback = Result.getOrThrow(buildSelfLearningFeedbackReceipt({ liveSessions: live }))
    expect(feedback.schemaVersion).toBe('bayn.self-learning-feedback.v1')
    expect(feedback.mode).toBe('shadow')
    expect(feedback.grantsLiveCapitalAuthority).toBe(false)
    const codes = feedback.signals.map((s) => s.code)
    expect(codes).toContain('HIGH_COLLAR_MISS_RATE')
    expect(codes).toContain('SHORT_BID_DEPTH_STARVATION')
    expect(codes).toContain('IMPLEMENTATION_SHORTFALL_DRIFT')
    expect(codes).toContain('LATENCY_BUDGET_BREACH')
    expect(codes).toContain('TAG_NEGATIVE_EXPECTANCY_WATCH')
  })

  test('rejects conflicting duplicate challenger receipts and includes admitted shorts in starvation denominator', () => {
    const live = [makeLiveSession('2026-12-21', '100000000')]
    const a = makeChallenger('jev-v57-shadow', '2026-12-21', '100000000')
    const b = makeChallenger('jev-v57-shadow', '2026-12-21', '200000000')
    // Exact duplicate deduplicates cleanly; conflicting hash fails closed.
    expect(Result.isSuccess(compareLiveVsShadowChallengers(live, [a, a]))).toBe(true)
    expect(Result.isFailure(compareLiveVsShadowChallengers(live, [a, b]))).toBe(true)

    const healthyShorts = [
      makeLiveSession('2026-12-21', '10000000', {
        entries: [
          { side: 'SELL' },
          { side: 'SELL' },
          { side: 'SELL' },
          { side: 'SELL' },
          { side: 'SELL' },
          { side: 'SELL' },
          { side: 'SELL' },
          { side: 'SELL' },
          { side: 'SELL' },
        ],
        skipAttribution: {
          totalSkipped: 1,
          byReason: { SHORT_BID_DEPTH: 1 },
          legs: [{ side: 'SELL', reason: 'SHORT_BID_DEPTH', stage: 'PRE_SUBMIT' }],
        },
      }),
    ]
    const feedback = Result.getOrThrow(buildSelfLearningFeedbackReceipt({ liveSessions: healthyShorts }))
    expect(feedback.signals.some((s) => s.code === 'SHORT_BID_DEPTH_STARVATION')).toBe(false)
  })
})
