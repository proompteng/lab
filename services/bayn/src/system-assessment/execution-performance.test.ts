import { describe, expect, test } from 'bun:test'

import {
  comparePerformanceRuns,
  DEFAULT_TAIL_SAMPLE_FLOOR,
  nearestRankPercentile,
  summarizeLatencySeries,
  traceFillToConfirmation,
  type PerformanceRunMetrics,
} from './execution-performance'

const makeRun = (overrides: Partial<PerformanceRunMetrics> = {}): PerformanceRunMetrics => ({
  scenario: 'four-held-positions',
  phase: 'warm',
  latency: summarizeLatencySeries(
    Array.from({ length: DEFAULT_TAIL_SAMPLE_FLOOR }, (_, i) => i + 1),
    { totalEligible: DEFAULT_TAIL_SAMPLE_FLOOR },
  ),
  deadlineMisses: 0,
  sqlRoundTripsPerUnit: 1,
  jevCallsPerUnit: 1,
  cpuMsPerUnit: 10,
  peakRssBytes: 128 * 1024 * 1024,
  walBytesPerUnit: 4096,
  workIds: ['w1', 'w2', 'w3'],
  lostEligibleWork: 0,
  duplicatePaidCalls: 0,
  extraOrders: 0,
  financialMismatches: 0,
  ...overrides,
})

describe('execution performance tracing and release comparison', () => {
  test('summarizeLatencySeries keeps censored items in denominator and flags tail below 1000-sample floor', () => {
    const belowFloor = summarizeLatencySeries([10, 20, 30, 40, 50], { totalEligible: 8 })
    expect(belowFloor.count).toBe(5)
    expect(belowFloor.totalEligible).toBe(8)
    expect(belowFloor.censoredCount).toBe(3)
    expect(belowFloor.minMs).toBe(10)
    expect(belowFloor.p50Ms).toBe(30)
    expect(belowFloor.p95Ms).toBe(50)
    expect(belowFloor.p99Ms).toBe(50)
    expect(belowFloor.maxMs).toBe(50)
    expect(belowFloor.tailStatus).toBe('INCONCLUSIVE_BELOW_FLOOR')

    const measured = summarizeLatencySeries(
      Array.from({ length: 1000 }, (_, i) => i + 1),
      { totalEligible: 1000 },
    )
    expect(measured.tailStatus).toBe('MEASURED')
    expect(measured.p50Ms).toBe(500)
    expect(measured.p95Ms).toBe(950)
    expect(measured.p99Ms).toBe(990)
    expect(nearestRankPercentile([], 95)).toBeNull()
  })

  test('traceFillToConfirmation separates fill-to-receipt from final-fill-to-confirmation and finds limiting stage', () => {
    // Mirrors the observed 4th fill timeline: 37 ms observe, 8,607 ms receipt, 18,592 ms to cycle completion (27,236 ms total).
    const trace = traceFillToConfirmation({
      eventId: 'fill-cover-2',
      brokerEventAt: '2026-12-31T18:00:40.041Z',
      durableNotificationAt: '2026-12-31T18:00:40.060Z',
      firstObservedAt: '2026-12-31T18:00:40.078Z',
      ownerWaitStartedAt: '2026-12-31T18:00:40.078Z',
      reconciliationStartedAt: '2026-12-31T18:00:46.500Z',
      feeRecoveryStartedAt: '2026-12-31T18:00:47.500Z',
      ledgerTransferStartedAt: '2026-12-31T18:00:48.000Z',
      receiptWriteStartedAt: '2026-12-31T18:00:48.400Z',
      transactionCommitStartedAt: '2026-12-31T18:00:48.550Z',
      receiptRecordedAt: '2026-12-31T18:00:48.685Z',
      nextControllerWakeAt: '2026-12-31T18:00:50.000Z',
      cycleCompletedAt: '2026-12-31T18:01:07.277Z',
      originalTransferIds: ['tb-101', 'tb-102'],
      verifiedTransferIds: ['tb-102', 'tb-101'],
    })

    expect(trace.fillToReceiptMs).toBe(8_607)
    expect(trace.sourceToReceiptMs).toBe(8_644)
    expect(trace.lastReceiptToConfirmationMs).toBe(18_592)
    expect(trace.finalFillToConfirmationMs).toBe(27_199)
    expect(trace.stagesMs.notificationToObserve).toBe(18)
    expect(trace.stagesMs.ownerWait).toBe(6_422)
    expect(trace.limitingOperation).toBe('ownerWait')
    expect(trace.transferIdsVerified).toBe(true)
    expect(trace.invalidClockReasons).toEqual([])

    const mismatch = traceFillToConfirmation({
      eventId: 'fill-mismatch',
      brokerEventAt: '2026-12-31T18:00:40.041Z',
      durableNotificationAt: '2026-12-31T18:00:40.060Z',
      firstObservedAt: '2026-12-31T18:00:40.078Z',
      ownerWaitStartedAt: '2026-12-31T18:00:40.078Z',
      reconciliationStartedAt: '2026-12-31T18:00:40.100Z',
      feeRecoveryStartedAt: '2026-12-31T18:00:40.120Z',
      ledgerTransferStartedAt: '2026-12-31T18:00:40.140Z',
      receiptWriteStartedAt: '2026-12-31T18:00:40.160Z',
      transactionCommitStartedAt: '2026-12-31T18:00:40.180Z',
      receiptRecordedAt: '2026-12-31T18:00:40.200Z',
      originalTransferIds: ['tb-101', 'tb-102'],
      verifiedTransferIds: ['tb-101', 'tb-999'],
    })
    expect(mismatch.transferIdsVerified).toBe(false)
  })

  test('comparePerformanceRuns enforces tolerances, work parity, SQL/Jev bounds, and tail floor', () => {
    const base = Array.from({ length: 5 }, (_, i) =>
      makeRun({
        latency: summarizeLatencySeries(
          Array.from({ length: 1000 }, (_, n) => n + 1 + i),
          { totalEligible: 1000 },
        ),
      }),
    )
    const fasterCandidate = Array.from({ length: 5 }, () =>
      makeRun({
        latency: summarizeLatencySeries(
          Array.from({ length: 1000 }, (_, n) => Math.max(0, n - 50)),
          { totalEligible: 1000 },
        ),
      }),
    )
    const pass = comparePerformanceRuns({
      scenario: 'four-held-positions',
      phase: 'warm',
      baseRuns: base,
      candidateRuns: fasterCandidate,
    })
    expect(pass.verdict).toBe('PASS')
    expect(pass.failures).toEqual([])

    const p95Regression = comparePerformanceRuns({
      scenario: 'four-held-positions',
      phase: 'warm',
      baseRuns: base,
      candidateRuns: Array.from({ length: 5 }, () =>
        makeRun({
          latency: summarizeLatencySeries(
            Array.from({ length: 1000 }, (_, n) => Math.round((n + 1) * 1.08)),
            { totalEligible: 1000 },
          ),
        }),
      ),
    })
    expect(p95Regression.verdict).toBe('FAIL')
    expect(p95Regression.failures).toContain('P95_REGRESSION_EXCEEDED')

    const extraSql = comparePerformanceRuns({
      scenario: 'four-held-positions',
      phase: 'warm',
      baseRuns: [makeRun()],
      candidateRuns: [makeRun({ sqlRoundTripsPerUnit: 2 })],
    })
    expect(extraSql.verdict).toBe('FAIL')
    expect(extraSql.failures).toContain('EXTRA_SQL_ROUND_TRIPS:pair-0')

    const wrongWork = comparePerformanceRuns({
      scenario: 'four-held-positions',
      phase: 'warm',
      baseRuns: [makeRun({ workIds: ['w1', 'w2'] })],
      candidateRuns: [makeRun({ workIds: ['w1', 'w3'] })],
    })
    expect(wrongWork.verdict).toBe('FAIL')
    expect(wrongWork.failures).toContain('WORK_ID_MISMATCH:pair-0')

    const belowFloor = comparePerformanceRuns({
      scenario: 'four-held-positions',
      phase: 'warm',
      baseRuns: [makeRun({ latency: summarizeLatencySeries([10, 12, 15], { totalEligible: 3 }) })],
      candidateRuns: [makeRun({ latency: summarizeLatencySeries([9, 11, 14], { totalEligible: 3 }) })],
    })
    expect(belowFloor.verdict).toBe('INCONCLUSIVE')
    expect(belowFloor.inconclusiveReasons).toContain('TAIL_BELOW_FLOOR:pair-0')
  })

  test('comparePerformanceRuns never passes unmatched run counts and checks trailing candidate correctness', () => {
    const cleanUnmatched = comparePerformanceRuns({
      scenario: 'four-held-positions',
      phase: 'warm',
      baseRuns: [makeRun()],
      candidateRuns: [makeRun(), makeRun()],
    })
    expect(cleanUnmatched.verdict).toBe('INCONCLUSIVE')
    expect(cleanUnmatched.inconclusiveReasons).toContain('UNMATCHED_RUN_COUNT')

    const failingTrailing = comparePerformanceRuns({
      scenario: 'four-held-positions',
      phase: 'warm',
      baseRuns: [makeRun()],
      candidateRuns: [makeRun(), makeRun({ financialMismatches: 1, duplicatePaidCalls: 1 })],
    })
    expect(failingTrailing.verdict).toBe('FAIL')
    expect(failingTrailing.failures).toContain('FINANCIAL_MISMATCH:pair-1')
    expect(failingTrailing.failures).toContain('DUPLICATE_PAID_CALLS:pair-1')
  })

  test('comparePerformanceRuns guards against censored survivor bias and zero/unmeasured WAL baselines', () => {
    const censoredCandidate = comparePerformanceRuns({
      scenario: 'four-held-positions',
      phase: 'warm',
      baseRuns: [
        makeRun({
          latency: summarizeLatencySeries(
            Array.from({ length: 10_000 }, () => 100),
            { totalEligible: 10_000 },
          ),
        }),
      ],
      candidateRuns: [
        makeRun({
          latency: summarizeLatencySeries(
            Array.from({ length: 1000 }, () => 10),
            { totalEligible: 10_000 },
          ),
        }),
      ],
    })
    expect(censoredCandidate.verdict).toBe('INCONCLUSIVE')
    expect(censoredCandidate.inconclusiveReasons).toContain('CENSORED_COMPLETIONS:pair-0')

    const fasterLatency = summarizeLatencySeries(
      Array.from({ length: DEFAULT_TAIL_SAMPLE_FLOOR }, () => 80),
      { totalEligible: DEFAULT_TAIL_SAMPLE_FLOOR },
    )
    const baseLatency = summarizeLatencySeries(
      Array.from({ length: DEFAULT_TAIL_SAMPLE_FLOOR }, () => 100),
      { totalEligible: DEFAULT_TAIL_SAMPLE_FLOOR },
    )

    const zeroToHugeWal = comparePerformanceRuns({
      scenario: 'read-only-history',
      phase: 'warm',
      baseRuns: [makeRun({ scenario: 'read-only-history', latency: baseLatency, walBytesPerUnit: 0 })],
      candidateRuns: [makeRun({ scenario: 'read-only-history', latency: fasterLatency, walBytesPerUnit: 1_000_000 })],
    })
    expect(zeroToHugeWal.verdict).toBe('FAIL')
    expect(zeroToHugeWal.failures).toContain('WAL_GROWTH_EXCEEDED:pair-0')

    const zeroToZeroWal = comparePerformanceRuns({
      scenario: 'read-only-history',
      phase: 'warm',
      baseRuns: [makeRun({ scenario: 'read-only-history', latency: baseLatency, walBytesPerUnit: 0 })],
      candidateRuns: [makeRun({ scenario: 'read-only-history', latency: fasterLatency, walBytesPerUnit: 0 })],
    })
    expect(zeroToZeroWal.verdict).toBe('PASS')
    expect(zeroToZeroWal.failures).toEqual([])

    const unmeasuredWal = comparePerformanceRuns({
      scenario: 'read-only-history',
      phase: 'warm',
      baseRuns: [makeRun({ scenario: 'read-only-history', latency: baseLatency, walBytesPerUnit: -1 })],
      candidateRuns: [makeRun({ scenario: 'read-only-history', latency: fasterLatency, walBytesPerUnit: 0 })],
    })
    expect(unmeasuredWal.verdict).toBe('INCONCLUSIVE')
    expect(unmeasuredWal.inconclusiveReasons).toContain('WAL_UNMEASURED:pair-0')
  })

  test('comparePerformanceRuns enforces zero-baseline latency, missing-base invariants, and base-larger unmatched runs', () => {
    const zeroLatency = summarizeLatencySeries(
      Array.from({ length: DEFAULT_TAIL_SAMPLE_FLOOR }, () => 0),
      { totalEligible: DEFAULT_TAIL_SAMPLE_FLOOR },
    )
    const hundredMsLatency = summarizeLatencySeries(
      Array.from({ length: DEFAULT_TAIL_SAMPLE_FLOOR }, () => 100),
      { totalEligible: DEFAULT_TAIL_SAMPLE_FLOOR },
    )

    const zeroToHundred = comparePerformanceRuns({
      scenario: 'cached-read',
      phase: 'warm',
      baseRuns: [makeRun({ scenario: 'cached-read', latency: zeroLatency })],
      candidateRuns: [makeRun({ scenario: 'cached-read', latency: hundredMsLatency })],
    })
    expect(zeroToHundred.verdict).toBe('FAIL')
    expect(zeroToHundred.failures).toContain('P95_REGRESSION_EXCEEDED')
    expect(zeroToHundred.failures).toContain('P99_REGRESSION_EXCEEDED')

    const zeroToZero = comparePerformanceRuns({
      scenario: 'cached-read',
      phase: 'warm',
      baseRuns: [makeRun({ scenario: 'cached-read', latency: zeroLatency })],
      candidateRuns: [makeRun({ scenario: 'cached-read', latency: zeroLatency })],
    })
    expect(zeroToZero.verdict).toBe('INCONCLUSIVE')
    expect(zeroToZero.failures).toEqual([])
    expect(zeroToZero.inconclusiveReasons).toContain('P95_WITHIN_REPEAT_VARIATION')

    const moreBaseThanCandidate = comparePerformanceRuns({
      scenario: 'four-held-positions',
      phase: 'warm',
      baseRuns: [makeRun(), makeRun()],
      candidateRuns: [makeRun()],
    })
    expect(moreBaseThanCandidate.verdict).toBe('INCONCLUSIVE')
    expect(moreBaseThanCandidate.inconclusiveReasons).toContain('UNMATCHED_RUN_COUNT')

    const emptyBaseWithFailingCandidate = comparePerformanceRuns({
      scenario: 'four-held-positions',
      phase: 'warm',
      baseRuns: [],
      candidateRuns: [makeRun({ extraOrders: 1 })],
    })
    expect(emptyBaseWithFailingCandidate.verdict).toBe('FAIL')
    expect(emptyBaseWithFailingCandidate.failures).toContain('EXTRA_ORDERS:pair-0')
    expect(emptyBaseWithFailingCandidate.inconclusiveReasons).toContain('UNMATCHED_RUN_COUNT')

    const censoredRegressingCandidate = comparePerformanceRuns({
      scenario: 'four-held-positions',
      phase: 'warm',
      baseRuns: [makeRun({ latency: summarizeLatencySeries(Array.from({ length: 1000 }, () => 100)) })],
      candidateRuns: [
        makeRun({
          latency: summarizeLatencySeries(
            Array.from({ length: 1000 }, () => 120),
            { totalEligible: 1200 },
          ),
        }),
      ],
    })
    expect(censoredRegressingCandidate.verdict).toBe('FAIL')
    expect(censoredRegressingCandidate.failures).toContain('P95_REGRESSION_EXCEEDED')
    expect(censoredRegressingCandidate.inconclusiveReasons).toContain('CENSORED_COMPLETIONS:pair-0')
  })

  test('comparePerformanceRuns rejects mismatched scenario or phase before computing paired tolerances', () => {
    const coldLatency = summarizeLatencySeries(
      Array.from({ length: DEFAULT_TAIL_SAMPLE_FLOOR }, () => 100),
      { totalEligible: DEFAULT_TAIL_SAMPLE_FLOOR },
    )
    const warmLatency = summarizeLatencySeries(
      Array.from({ length: DEFAULT_TAIL_SAMPLE_FLOOR }, () => 50),
      { totalEligible: DEFAULT_TAIL_SAMPLE_FLOOR },
    )
    const mixedPhase = comparePerformanceRuns({
      scenario: 'four-held-positions',
      phase: 'cold',
      baseRuns: [makeRun({ phase: 'cold', latency: coldLatency })],
      candidateRuns: [makeRun({ phase: 'warm', latency: warmLatency })],
    })
    expect(mixedPhase.verdict).toBe('FAIL')
    expect(mixedPhase.failures).toContain('PHASE_MISMATCH:candidate-0')
    expect(mixedPhase.baseMedianP95Ms).toBeNull()
    expect(mixedPhase.candidateMedianP95Ms).toBeNull()

    const wrongScenarioBase = comparePerformanceRuns({
      scenario: 'four-held-positions',
      phase: 'warm',
      baseRuns: [makeRun({ scenario: 'other-scenario', latency: coldLatency })],
      candidateRuns: [makeRun({ latency: warmLatency })],
    })
    expect(wrongScenarioBase.verdict).toBe('FAIL')
    expect(wrongScenarioBase.failures).toContain('SCENARIO_MISMATCH:base-0')
    expect(wrongScenarioBase.baseMedianP95Ms).toBeNull()
    expect(wrongScenarioBase.candidateMedianP95Ms).toBeNull()

    const wrongScenarioTrailing = comparePerformanceRuns({
      scenario: 'four-held-positions',
      phase: 'warm',
      baseRuns: [makeRun({ latency: coldLatency })],
      candidateRuns: [makeRun({ latency: warmLatency }), makeRun({ scenario: 'trailing-mismatch' })],
    })
    expect(wrongScenarioTrailing.verdict).toBe('FAIL')
    expect(wrongScenarioTrailing.failures).toContain('SCENARIO_MISMATCH:candidate-1')
    expect(wrongScenarioTrailing.baseMedianP95Ms).toBeNull()
    expect(wrongScenarioTrailing.candidateMedianP95Ms).toBeNull()
  })

  test('comparePerformanceRuns requires measured finite p95 and p99 for every paired run', () => {
    const baseLatency = summarizeLatencySeries(
      Array.from({ length: DEFAULT_TAIL_SAMPLE_FLOOR }, () => 100),
      { totalEligible: DEFAULT_TAIL_SAMPLE_FLOOR },
    )
    const fastLatency = summarizeLatencySeries(
      Array.from({ length: DEFAULT_TAIL_SAMPLE_FLOOR }, () => 50),
      { totalEligible: DEFAULT_TAIL_SAMPLE_FLOOR },
    )

    const nullP99 = comparePerformanceRuns({
      scenario: 'four-held-positions',
      phase: 'warm',
      baseRuns: [makeRun({ latency: baseLatency })],
      candidateRuns: [makeRun({ latency: { ...fastLatency, p99Ms: null } })],
    })
    expect(nullP99.verdict).toBe('INCONCLUSIVE')
    expect(nullP99.inconclusiveReasons).toContain('P99_UNMEASURED:pair-0')
    expect(nullP99.baseMedianP99Ms).toBeNull()
    expect(nullP99.candidateMedianP99Ms).toBeNull()

    const nullP95SecondPair = comparePerformanceRuns({
      scenario: 'four-held-positions',
      phase: 'warm',
      baseRuns: [makeRun({ latency: baseLatency }), makeRun({ latency: baseLatency })],
      candidateRuns: [makeRun({ latency: fastLatency }), makeRun({ latency: { ...fastLatency, p95Ms: null } })],
    })
    expect(nullP95SecondPair.verdict).toBe('INCONCLUSIVE')
    expect(nullP95SecondPair.inconclusiveReasons).toContain('P95_UNMEASURED:pair-1')
    expect(nullP95SecondPair.baseMedianP95Ms).toBeNull()
    expect(nullP95SecondPair.candidateMedianP95Ms).toBeNull()

    const nonFiniteP99 = comparePerformanceRuns({
      scenario: 'four-held-positions',
      phase: 'warm',
      baseRuns: [makeRun({ latency: baseLatency }), makeRun({ latency: baseLatency })],
      candidateRuns: [makeRun({ latency: fastLatency }), makeRun({ latency: { ...fastLatency, p99Ms: Number.NaN } })],
    })
    expect(nonFiniteP99.verdict).toBe('INCONCLUSIVE')
    expect(nonFiniteP99.inconclusiveReasons).toContain('P99_UNMEASURED:pair-1')
    expect(nonFiniteP99.baseMedianP99Ms).toBeNull()
    expect(nonFiniteP99.candidateMedianP99Ms).toBeNull()

    const negativeP99 = comparePerformanceRuns({
      scenario: 'four-held-positions',
      phase: 'warm',
      baseRuns: [makeRun({ latency: baseLatency }), makeRun({ latency: baseLatency })],
      candidateRuns: [makeRun({ latency: fastLatency }), makeRun({ latency: { ...fastLatency, p99Ms: -1 } })],
    })
    expect(negativeP99.verdict).toBe('INCONCLUSIVE')
    expect(negativeP99.inconclusiveReasons).toContain('P99_UNMEASURED:pair-1')
    expect(negativeP99.baseMedianP99Ms).toBeNull()
    expect(negativeP99.candidateMedianP99Ms).toBeNull()
  })
})
