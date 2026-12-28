import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { canonicalHashV1Result } from '../hash'
import {
  buildSelfLearningFeedbackReceipt,
  compareLiveVsShadowChallengers,
  type LiveSessionSummaryForComparison,
  type ShadowChallengerReceiptLike,
} from './prospective-shadow-challenger'
import type { XenonParityShadowReceipt } from './xenon-parity-shadow'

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
    expect(result.schemaVersion).toBe('bayn.prospective-shadow-comparison.v2')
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

  test('rejects repeated live dates before they can compound statistical evidence', () => {
    const day = makeLiveSession('2026-12-21', '0')
    const candidate = makeChallenger('jev-v57-shadow', day.date, '7000000000')
    const days = [day, makeLiveSession('2026-12-22', '0'), day]
    expect(Result.isFailure(compareLiveVsShadowChallengers(days, [candidate]))).toBe(true)
  })

  test('stresses absolute net and paired lift independently on settled dates, including idle days', () => {
    const days = ['01', '02', '03', '04', '07', '08'].map((day) => '2026-12-' + day)
    const live = ['100', '100', '100', '-100', '1', null].map((net, i) => makeLiveSession(days[i]!, net))
    const shadow = ['101', '102', '103', '-10', '0', '1000'].map((net, i) =>
      makeChallenger('jev-v57-shadow', days[i]!, net, i === 4 ? 'NO_FILLS' : 'MEASURED'),
    )
    const comparison = Result.getOrThrow(compareLiveVsShadowChallengers(live, shadow))
    expect(comparison.challengers[0]).toMatchObject({
      matchedSessions: 5,
      incompleteSessions: 1,
      cumulativeChallengerNetMicros: '296',
      cumulativeExcessNetMicros: '95',
      netExcludingBestThreeMicros: '-10',
      excessExcludingBestThreeMicros: '0',
    })
    const feedback = Result.getOrThrow(
      buildSelfLearningFeedbackReceipt({ liveSessions: live, shadowComparison: comparison }),
    )
    expect(feedback.signals).toContainEqual(
      expect.objectContaining({ code: 'CHALLENGER_CONCENTRATION', severity: 'WATCH' }),
    )
    expect(Result.getOrThrow(compareLiveVsShadowChallengers(live.toReversed(), shadow.toReversed()))).toEqual(
      comparison,
    )
  })

  test('keeps sequential selection visible but withholds outperformance for an unprofitable challenger', () => {
    const live = Array.from({ length: 15 }, (_, i) =>
      makeLiveSession('2026-12-' + String(i + 1).padStart(2, '0'), '-6000000000'),
    )
    for (const net of ['-1000000000', '0', '1000000000']) {
      const shadow = live.map((day) => makeChallenger('jev-v57-shadow', day.date, net))
      const comparison = Result.getOrThrow(compareLiveVsShadowChallengers(live, shadow))
      const positive = BigInt(net) > 0n
      expect(comparison.challengers[0]).toMatchObject({
        qualified: true,
        status: positive ? 'PROMOTED_SIGNAL' : 'CONTINUE',
      })
      const feedback = Result.getOrThrow(
        buildSelfLearningFeedbackReceipt({ liveSessions: live, shadowComparison: comparison }),
      )
      expect(feedback.signals.some((s) => s.code === 'CHALLENGER_OUTPERFORMANCE_SIGNAL')).toBe(positive)
    }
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

  test('emits XENON_COVERAGE_BOTTLENECK for INCOMPLETE parity receipts and omits it when MEASURED', () => {
    const makeParityReceipt = (
      status: XenonParityShadowReceipt['status'],
      primaryBottleneck: XenonParityShadowReceipt['gapAttribution']['primaryBottleneck'],
      gaps: readonly string[],
    ): XenonParityShadowReceipt => ({
      schemaVersion: 'bayn.xenon-parity-shadow.v1',
      mode: 'shadow',
      grantsLiveCapitalAuthority: false,
      sessionDate: '2026-12-28',
      variant: 'v2d_2phase',
      protocolSchemaVersion: 'bayn.jev.protocol.v59',
      rollingEntries: true,
      slippageBps: 2,
      feeBpsPerSide: 0,
      status,
      theoreticalLegCount: 0,
      liveLegCount: 0,
      matchedLegCount: 0,
      missedLegCount: 0,
      extraLiveLegCount: 0,
      coverageGaps: gaps,
      gapAttribution: {
        totalGaps: gaps.length,
        primaryBottleneck,
        byCategory: {},
        byReason: {},
        bySymbol: gaps.length === 0 ? {} : { SMH: gaps.length },
        topSymbols: gaps.length === 0 ? [] : [{ symbol: 'SMH', count: gaps.length }],
      },
      marketDataCoverage: {
        signal: {
          feed: 'iex',
          expectedBars: 6630,
          observedBars: 6600,
          missingBars: 30,
          completeSymbols: 15,
          totalSymbols: 17,
          worstSymbols: [{ symbol: 'SMH', missingBars: 20 }],
        },
        execution: {
          feed: 'sip',
          expectedBars: 6630,
          observedBars: 6630,
          missingBars: 0,
          completeSymbols: 17,
          totalSymbols: 17,
          worstSymbols: [],
        },
      },
      theoreticalGrossPnlMicros: '0',
      theoreticalFeesMicros: '0',
      theoreticalNetPnlMicros: '0',
      theoreticalNotionalMicros: '0',
      liveNetPnlMicros: status === 'INCOMPLETE' ? null : '0',
      totalShortfallMicros: status === 'INCOMPLETE' ? null : '0',
      entrySlippageShortfallMicros: '0',
      exitParityShortfallMicros: '0',
      missedLegOpportunityMicros: '0',
      extraLiveLegPnlMicros: '0',
      missedByReason: {},
      missedByTag: {},
      theoreticalLegs: [],
      comparisons: [],
      v59ApprovalParity: null,
      contentHash: '0'.repeat(64),
    })

    const live = [makeLiveSession('2026-12-28', '0')]
    const clean = Result.getOrThrow(
      buildSelfLearningFeedbackReceipt({
        liveSessions: live,
        xenonParityReceipts: [makeParityReceipt('MEASURED', 'NONE', [])],
      }),
    )
    expect(clean.signals.some((s) => s.code === 'XENON_COVERAGE_BOTTLENECK')).toBe(false)

    const incompleteWatch = Result.getOrThrow(
      buildSelfLearningFeedbackReceipt({
        liveSessions: live,
        xenonParityReceipts: [
          makeParityReceipt('INCOMPLETE', 'ACTIVE_EXECUTION_BARS', [
            'MISSING_ACTIVE_BAR:SMH:m60',
            'MISSING_ACTIVE_BAR:SMH:m61',
          ]),
        ],
      }),
    )
    expect(incompleteWatch.signals).toContainEqual(
      expect.objectContaining({
        code: 'XENON_COVERAGE_BOTTLENECK',
        severity: 'WATCH',
        subject: '2026-12-28:ACTIVE_EXECUTION_BARS',
        observedValue: 2,
        threshold: 0,
        recommendation: expect.stringContaining('iex->sip'),
      }),
    )

    const incompleteAction = Result.getOrThrow(
      buildSelfLearningFeedbackReceipt({
        liveSessions: live,
        xenonParityReceipts: [makeParityReceipt('INCOMPLETE', 'PRIOR_HISTORY', ['INCOMPLETE_PRIOR_HISTORY'])],
      }),
    )
    expect(incompleteAction.signals).toContainEqual(
      expect.objectContaining({
        code: 'XENON_COVERAGE_BOTTLENECK',
        severity: 'ACTION_REQUIRED',
        subject: '2026-12-28:PRIOR_HISTORY',
        observedValue: 1,
      }),
    )
  })
})
