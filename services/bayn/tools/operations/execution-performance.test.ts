import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DEFAULT_TAIL_SAMPLE_FLOOR,
  summarizeLatencySeries,
  type FillLifecycleTimestamps,
  type PerformanceRunMetrics,
} from '../../src/system-assessment/execution-performance'
import { runComparePayload, runTraceFillsPayload } from './execution-performance'

const makeRun = (overrides: Partial<PerformanceRunMetrics> = {}): PerformanceRunMetrics => ({
  scenario: 'exit-advice-recovery',
  phase: 'warm',
  latency: summarizeLatencySeries(
    Array.from({ length: DEFAULT_TAIL_SAMPLE_FLOOR }, (_, i) => i + 1),
    { totalEligible: DEFAULT_TAIL_SAMPLE_FLOOR },
  ),
  deadlineMisses: 0,
  sqlRoundTripsPerUnit: 2,
  jevCallsPerUnit: 1,
  cpuMsPerUnit: 5,
  peakRssBytes: 64 * 1024 * 1024,
  walBytesPerUnit: 512,
  workIds: ['a', 'b'],
  lostEligibleWork: 0,
  duplicatePaidCalls: 0,
  extraOrders: 0,
  financialMismatches: 0,
  ...overrides,
})

describe('execution-performance CLI consumer', () => {
  test('compares paired runs and handles canonical fill latency JSON with censored cycles', () => {
    const pass = runComparePayload({
      scenario: 'exit-advice-recovery',
      phase: 'warm',
      baseRuns: [makeRun()],
      candidateRuns: [
        makeRun({
          latency: summarizeLatencySeries(
            Array.from({ length: DEFAULT_TAIL_SAMPLE_FLOOR }, (_, i) => Math.max(1, i - 10)),
            { totalEligible: DEFAULT_TAIL_SAMPLE_FLOOR },
          ),
        }),
      ],
    })
    expect(pass.verdict).toBe('PASS')

    const canonical = runTraceFillsPayload({
      schemaVersion: 'bayn.canonical-fill-latency.v1',
      status: 'MEASURED',
      events: [
        { fillToReceiptMs: 120, sourceToReceiptMs: 157 },
        { fillToReceiptMs: 340, sourceToReceiptMs: -5 },
        { fillToReceiptMs: null, sourceToReceiptMs: null },
      ],
      cycleConfirmations: [
        {
          cycleId: 'c1',
          cycleState: 'COMPLETED',
          completeInWindow: true,
          accountFlatStatus: 'CONFIRMED',
          finalFillToAllPostingsMs: 8607,
          finalFillToAccountFlatMs: 8618,
          finalFillToCycleTerminalMs: 27199,
          finalFillToCycleCompletionMs: 27199,
        },
        {
          cycleId: 'c2',
          cycleState: 'COMPLETED',
          completeInWindow: false,
          accountFlatStatus: 'OVERLAPPED_OR_REENTERED',
          finalFillToAllPostingsMs: null,
          finalFillToAccountFlatMs: null,
          finalFillToCycleTerminalMs: 1500,
          finalFillToCycleCompletionMs: null,
        },
        {
          cycleId: 'c-blocked',
          cycleState: 'BLOCKED',
          completeInWindow: true,
          accountFlatStatus: 'UNCONFIRMED',
          finalFillToAllPostingsMs: -12,
          finalFillToAccountFlatMs: null,
          finalFillToCycleTerminalMs: 900,
          finalFillToCycleCompletionMs: 900,
        },
        {
          cycleId: 'c-overlap-with-flat-ignored',
          cycleState: 'COMPLETED',
          completeInWindow: false,
          accountFlatStatus: 'OVERLAPPED_OR_REENTERED',
          finalFillToAllPostingsMs: 500,
          finalFillToAccountFlatMs: 99999,
          finalFillToCycleTerminalMs: null,
          finalFillToCycleCompletionMs: null,
        },
      ],
    })
    expect(canonical.kind).toBe('canonical-fill-latency')
    if (canonical.kind === 'canonical-fill-latency') {
      expect(canonical.fillToReceiptLatency.count).toBe(2)
      expect(canonical.fillToReceiptLatency.totalEligible).toBe(3)
      expect(canonical.fillToReceiptLatency.censoredCount).toBe(1)
      expect(canonical.finalFillToAllPostingsLatency.count).toBe(2)
      expect(canonical.finalFillToAllPostingsLatency.totalEligible).toBe(4)
      expect(canonical.finalFillToAccountFlatLatency.count).toBe(1)
      expect(canonical.finalFillToAccountFlatLatency.maxMs).toBe(8618)
      expect(canonical.finalFillToAccountFlatLatency.totalEligible).toBe(4)
      expect(canonical.finalFillToAccountFlatLatency.censoredCount).toBe(3)
      expect(canonical.finalFillToCycleCompletionLatency.count).toBe(1)
      expect(canonical.finalFillToCycleCompletionLatency.totalEligible).toBe(4)
      expect(canonical.censoredCycles).toBe(3)
      expect(canonical.negativeIntervalCount).toBe(2)
    }

    const traces: FillLifecycleTimestamps[] = [
      {
        eventId: 'ev-1',
        brokerEventAt: '2026-12-31T18:00:00.000Z',
        durableNotificationAt: '2026-12-31T18:00:00.010Z',
        firstObservedAt: '2026-12-31T18:00:00.020Z',
        ownerWaitStartedAt: '2026-12-31T18:00:00.020Z',
        reconciliationStartedAt: '2026-12-31T18:00:00.120Z',
        feeRecoveryStartedAt: '2026-12-31T18:00:00.150Z',
        ledgerTransferStartedAt: '2026-12-31T18:00:00.200Z',
        receiptWriteStartedAt: '2026-12-31T18:00:00.250Z',
        transactionCommitStartedAt: '2026-12-31T18:00:00.270Z',
        receiptRecordedAt: '2026-12-31T18:00:00.300Z',
        cycleCompletedAt: '2026-12-31T18:00:01.020Z',
        originalTransferIds: ['t1'],
        verifiedTransferIds: ['t1'],
      },
    ]
    const traced = runTraceFillsPayload(traces)
    expect(traced.kind).toBe('lifecycle-traces')
    if (traced.kind === 'lifecycle-traces') {
      expect(traced.traces[0]?.fillToReceiptMs).toBe(280)
      expect(traced.traces[0]?.finalFillToConfirmationMs).toBe(1000)
      expect(traced.traces[0]?.limitingOperation).toBe('ownerWait')
    }
  })

  test('CLI exits 0 for --help and 1 when --compare verdict is FAIL', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bayn-exec-perf-'))
    try {
      const helpProc = Bun.spawnSync([process.execPath, join(import.meta.dir, 'execution-performance.ts'), '--help'])
      expect(helpProc.exitCode).toBe(0)
      expect(helpProc.stdout.toString()).toContain('--compare')

      const failPath = join(dir, 'fail.json')
      writeFileSync(
        failPath,
        JSON.stringify({
          scenario: 'exit-advice-recovery',
          phase: 'warm',
          baseRuns: [makeRun()],
          candidateRuns: [makeRun({ duplicatePaidCalls: 1 })],
        }),
      )
      const failProc = Bun.spawnSync([
        process.execPath,
        join(import.meta.dir, 'execution-performance.ts'),
        '--compare',
        failPath,
      ])
      expect(failProc.exitCode).toBe(1)
      expect(JSON.parse(failProc.stdout.toString()).verdict).toBe('FAIL')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('runComparePayload rejects mixed cold/warm runs instead of passing as cold comparison', () => {
    const coldLatency = summarizeLatencySeries(
      Array.from({ length: DEFAULT_TAIL_SAMPLE_FLOOR }, () => 100),
      { totalEligible: DEFAULT_TAIL_SAMPLE_FLOOR },
    )
    const warmLatency = summarizeLatencySeries(
      Array.from({ length: DEFAULT_TAIL_SAMPLE_FLOOR }, () => 50),
      { totalEligible: DEFAULT_TAIL_SAMPLE_FLOOR },
    )
    const mixed = runComparePayload({
      scenario: 'exit-advice-recovery',
      phase: 'cold',
      baseRuns: [makeRun({ phase: 'cold', latency: coldLatency })],
      candidateRuns: [makeRun({ phase: 'warm', latency: warmLatency })],
    })
    expect(mixed.verdict).toBe('FAIL')
    expect(mixed.failures).toContain('PHASE_MISMATCH:candidate-0')
    expect(mixed.baseMedianP95Ms).toBeNull()
    expect(mixed.candidateMedianP95Ms).toBeNull()
  })

  test('runComparePayload returns INCONCLUSIVE when candidate p99Ms is null', () => {
    const baseLatency = summarizeLatencySeries(
      Array.from({ length: DEFAULT_TAIL_SAMPLE_FLOOR }, () => 100),
      { totalEligible: DEFAULT_TAIL_SAMPLE_FLOOR },
    )
    const fastLatency = summarizeLatencySeries(
      Array.from({ length: DEFAULT_TAIL_SAMPLE_FLOOR }, () => 50),
      { totalEligible: DEFAULT_TAIL_SAMPLE_FLOOR },
    )
    const missingP99 = runComparePayload({
      scenario: 'exit-advice-recovery',
      phase: 'warm',
      baseRuns: [makeRun({ latency: baseLatency })],
      candidateRuns: [makeRun({ latency: { ...fastLatency, p99Ms: null } })],
    })
    expect(missingP99.verdict).toBe('INCONCLUSIVE')
    expect(missingP99.inconclusiveReasons).toContain('P99_UNMEASURED:pair-0')
    expect(missingP99.baseMedianP99Ms).toBeNull()
    expect(missingP99.candidateMedianP99Ms).toBeNull()
  })
})
