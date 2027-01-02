import { nearestRank95 } from './controller-latency'

export const DEFAULT_TAIL_SAMPLE_FLOOR = 1000
export const MAX_P95_REGRESSION_RATIO = 1.05
export const MAX_P99_REGRESSION_RATIO = 1.1
export const MAX_RESOURCE_GROWTH_RATIO = 1.1

/** Nearest-rank empirical percentile over non-negative safe integer milliseconds. */
export const nearestRankPercentile = (values: readonly number[], percentile: number): number | null => {
  if (
    !Number.isFinite(percentile) ||
    percentile <= 0 ||
    percentile > 100 ||
    values.length === 0 ||
    values.some((value) => !Number.isFinite(value) || value < 0)
  ) {
    return null
  }
  const sorted = values.toSorted((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((percentile * sorted.length) / 100) - 1))
  return sorted[index] ?? null
}

export interface LatencySeriesSummary {
  readonly count: number
  readonly totalEligible: number
  readonly censoredCount: number
  readonly minMs: number | null
  readonly p50Ms: number | null
  readonly p95Ms: number | null
  readonly p99Ms: number | null
  readonly maxMs: number | null
  readonly tailStatus: 'MEASURED' | 'INCONCLUSIVE_BELOW_FLOOR'
}

/**
 * Summarize a latency distribution while keeping absent starts and censored completions
 * in the denominator. Do not sum parallel stage p95s.
 */
export const summarizeLatencySeries = (
  observedMs: readonly number[],
  options?: { readonly totalEligible?: number; readonly tailFloor?: number },
): LatencySeriesSummary => {
  const valid = observedMs.filter((value) => Number.isFinite(value) && value >= 0).toSorted((a, b) => a - b)
  const totalEligible = Math.max(options?.totalEligible ?? valid.length, valid.length)
  const tailFloor = options?.tailFloor ?? DEFAULT_TAIL_SAMPLE_FLOOR
  const allSafeInts = valid.length > 0 && valid.every((value) => Number.isSafeInteger(value))
  const p95Ms = allSafeInts ? nearestRank95(valid) : nearestRankPercentile(valid, 95)
  return {
    count: valid.length,
    totalEligible,
    censoredCount: totalEligible - valid.length,
    minMs: valid[0] ?? null,
    p50Ms: nearestRankPercentile(valid, 50),
    p95Ms,
    p99Ms: nearestRankPercentile(valid, 99),
    maxMs: valid.at(-1) ?? null,
    tailStatus: valid.length >= tailFloor ? 'MEASURED' : 'INCONCLUSIVE_BELOW_FLOOR',
  }
}

export type FillStageName =
  | 'notificationToObserve'
  | 'ownerWait'
  | 'reconciliation'
  | 'feeRecovery'
  | 'ledgerTransfer'
  | 'receiptWrite'
  | 'transactionCommit'
  | 'nextControllerWake'

export interface FillLifecycleTimestamps {
  readonly eventId: string
  readonly brokerEventAt: string
  readonly durableNotificationAt: string
  readonly firstObservedAt: string
  readonly ownerWaitStartedAt: string
  readonly reconciliationStartedAt: string
  readonly feeRecoveryStartedAt: string
  readonly ledgerTransferStartedAt: string
  readonly receiptWriteStartedAt: string
  readonly transactionCommitStartedAt: string
  readonly receiptRecordedAt: string
  readonly nextControllerWakeAt?: string
  readonly cycleCompletedAt?: string
  readonly originalTransferIds: readonly string[]
  readonly verifiedTransferIds: readonly string[]
}

export interface FillLifecycleTrace {
  readonly eventId: string
  readonly stagesMs: Readonly<Record<FillStageName, number | null>>
  readonly fillToReceiptMs: number
  readonly sourceToReceiptMs: number
  readonly lastReceiptToConfirmationMs: number | null
  readonly finalFillToConfirmationMs: number | null
  readonly transferIdsVerified: boolean
  readonly limitingOperation: FillStageName | 'NONE'
  readonly invalidClockReasons: readonly string[]
}

const deltaMs = (startIso: string, endIso: string): number | null => {
  const start = Date.parse(startIso)
  const end = Date.parse(endIso)
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null
  return end - start
}

const sameTransferSet = (expected: readonly string[], observed: readonly string[]): boolean => {
  if (expected.length === 0 || expected.length !== observed.length) return false
  const left = expected.toSorted()
  const right = observed.toSorted()
  return left.every((id, index) => id.length > 0 && id === right[index])
}

/**
 * Trace a fill starting at the durable notification, separating fill-to-receipt from
 * final-fill-to-confirmation, verifying original transfer IDs, and naming the limiting stage.
 */
export const traceFillToConfirmation = (input: FillLifecycleTimestamps): FillLifecycleTrace => {
  const stagesMs: Record<FillStageName, number | null> = {
    notificationToObserve: deltaMs(input.durableNotificationAt, input.firstObservedAt),
    ownerWait: deltaMs(input.ownerWaitStartedAt, input.reconciliationStartedAt),
    reconciliation: deltaMs(input.reconciliationStartedAt, input.feeRecoveryStartedAt),
    feeRecovery: deltaMs(input.feeRecoveryStartedAt, input.ledgerTransferStartedAt),
    ledgerTransfer: deltaMs(input.ledgerTransferStartedAt, input.receiptWriteStartedAt),
    receiptWrite: deltaMs(input.receiptWriteStartedAt, input.transactionCommitStartedAt),
    transactionCommit: deltaMs(input.transactionCommitStartedAt, input.receiptRecordedAt),
    nextControllerWake:
      input.nextControllerWakeAt === undefined ? null : deltaMs(input.receiptRecordedAt, input.nextControllerWakeAt),
  }
  const invalidClockReasons: string[] = []
  for (const [stage, duration] of Object.entries(stagesMs)) {
    if (duration !== null && duration < 0) {
      invalidClockReasons.push(`NEGATIVE_STAGE:${stage}`)
    }
  }
  const fillToReceiptMs = deltaMs(input.firstObservedAt, input.receiptRecordedAt) ?? Number.NaN
  const sourceToReceiptMs = deltaMs(input.brokerEventAt, input.receiptRecordedAt) ?? Number.NaN
  const lastReceiptToConfirmationMs =
    input.cycleCompletedAt === undefined ? null : deltaMs(input.receiptRecordedAt, input.cycleCompletedAt)
  const finalFillToConfirmationMs =
    input.cycleCompletedAt === undefined ? null : deltaMs(input.firstObservedAt, input.cycleCompletedAt)
  if (!Number.isFinite(fillToReceiptMs) || fillToReceiptMs < 0) {
    invalidClockReasons.push('INVALID_FILL_TO_RECEIPT_CLOCK')
  }
  if (lastReceiptToConfirmationMs !== null && lastReceiptToConfirmationMs < 0) {
    invalidClockReasons.push('INVALID_CONFIRMATION_CLOCK')
  }
  let limitingOperation: FillStageName | 'NONE' = 'NONE'
  let limitingDuration = -1
  for (const [stage, duration] of Object.entries(stagesMs) as [FillStageName, number | null][]) {
    if (duration !== null && duration >= 0 && duration > limitingDuration) {
      limitingDuration = duration
      limitingOperation = stage
    }
  }
  return {
    eventId: input.eventId,
    stagesMs,
    fillToReceiptMs,
    sourceToReceiptMs,
    lastReceiptToConfirmationMs,
    finalFillToConfirmationMs,
    transferIdsVerified: sameTransferSet(input.originalTransferIds, input.verifiedTransferIds),
    limitingOperation,
    invalidClockReasons,
  }
}

export interface PerformanceRunMetrics {
  readonly scenario: string
  readonly phase: 'cold' | 'warm'
  readonly latency: LatencySeriesSummary
  readonly deadlineMisses: number
  readonly sqlRoundTripsPerUnit: number
  readonly jevCallsPerUnit: number
  readonly cpuMsPerUnit: number
  readonly peakRssBytes: number
  readonly walBytesPerUnit: number
  readonly workIds: readonly string[]
  readonly lostEligibleWork: number
  readonly duplicatePaidCalls: number
  readonly extraOrders: number
  readonly financialMismatches: number
}

export type PerformanceComparisonVerdict = 'PASS' | 'FAIL' | 'INCONCLUSIVE'

export interface PerformanceComparisonReport {
  readonly scenario: string
  readonly phase: 'cold' | 'warm'
  readonly pairCount: number
  readonly verdict: PerformanceComparisonVerdict
  readonly baseMedianP95Ms: number | null
  readonly candidateMedianP95Ms: number | null
  readonly baseRangeP95Ms: readonly [number, number] | null
  readonly candidateRangeP95Ms: readonly [number, number] | null
  readonly baseMedianP99Ms: number | null
  readonly candidateMedianP99Ms: number | null
  readonly failures: readonly string[]
  readonly inconclusiveReasons: readonly string[]
}

const isValidMeasuredLatency = (value: number | null): value is number =>
  value !== null && Number.isFinite(value) && value >= 0

const median = (values: readonly number[]): number | null => {
  if (values.length === 0) return null
  const sorted = values.toSorted((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

const range = (values: readonly number[]): readonly [number, number] | null => {
  if (values.length === 0) return null
  const sorted = values.toSorted((a, b) => a - b)
  return [sorted[0]!, sorted.at(-1)!]
}

const sameWorkIds = (left: readonly string[], right: readonly string[]): boolean => {
  if (left.length !== right.length) return false
  const a = left.toSorted()
  const b = right.toSorted()
  return a.every((id, index) => id === b[index])
}

/**
 * Evaluate Section 3 release tolerances across matched alternating base/candidate runs.
 * Reports INCONCLUSIVE when tail samples fall below the floor or differences stay within repeat variation.
 */
export const comparePerformanceRuns = (input: {
  readonly scenario: string
  readonly phase: 'cold' | 'warm'
  readonly baseRuns: readonly PerformanceRunMetrics[]
  readonly candidateRuns: readonly PerformanceRunMetrics[]
  readonly tailFloor?: number
}): PerformanceComparisonReport => {
  const failures: string[] = []
  const inconclusiveReasons: string[] = []
  const tailFloor = input.tailFloor ?? DEFAULT_TAIL_SAMPLE_FLOOR
  const pairCount = Math.min(input.baseRuns.length, input.candidateRuns.length)

  let hasMetadataMismatch = false
  for (let i = 0; i < input.baseRuns.length; i++) {
    const base = input.baseRuns[i]!
    if (base.scenario !== input.scenario) {
      failures.push(`SCENARIO_MISMATCH:base-${i}`)
      hasMetadataMismatch = true
    }
    if (base.phase !== input.phase) {
      failures.push(`PHASE_MISMATCH:base-${i}`)
      hasMetadataMismatch = true
    }
  }
  for (let i = 0; i < input.candidateRuns.length; i++) {
    const candidate = input.candidateRuns[i]!
    if (candidate.scenario !== input.scenario) {
      failures.push(`SCENARIO_MISMATCH:candidate-${i}`)
      hasMetadataMismatch = true
    }
    if (candidate.phase !== input.phase) {
      failures.push(`PHASE_MISMATCH:candidate-${i}`)
      hasMetadataMismatch = true
    }
  }

  if (input.baseRuns.length !== input.candidateRuns.length) {
    inconclusiveReasons.push('UNMATCHED_RUN_COUNT')
  }

  for (let i = 0; i < input.candidateRuns.length; i++) {
    const candidate = input.candidateRuns[i]!
    if (candidate.lostEligibleWork > 0) failures.push(`LOST_ELIGIBLE_WORK:pair-${i}`)
    if (candidate.duplicatePaidCalls > 0) failures.push(`DUPLICATE_PAID_CALLS:pair-${i}`)
    if (candidate.extraOrders > 0) failures.push(`EXTRA_ORDERS:pair-${i}`)
    if (candidate.financialMismatches > 0) failures.push(`FINANCIAL_MISMATCH:pair-${i}`)
  }

  if (hasMetadataMismatch) {
    return {
      scenario: input.scenario,
      phase: input.phase,
      pairCount,
      verdict: 'FAIL',
      baseMedianP95Ms: null,
      candidateMedianP95Ms: null,
      baseRangeP95Ms: null,
      candidateRangeP95Ms: null,
      baseMedianP99Ms: null,
      candidateMedianP99Ms: null,
      failures: [...new Set(failures)],
      inconclusiveReasons: [...new Set(inconclusiveReasons)],
    }
  }

  if (pairCount === 0) {
    inconclusiveReasons.push('NO_PAIRED_RUNS')
    return {
      scenario: input.scenario,
      phase: input.phase,
      pairCount: 0,
      verdict: failures.length > 0 ? 'FAIL' : 'INCONCLUSIVE',
      baseMedianP95Ms: null,
      candidateMedianP95Ms: null,
      baseRangeP95Ms: null,
      candidateRangeP95Ms: null,
      baseMedianP99Ms: null,
      candidateMedianP99Ms: null,
      failures: [...new Set(failures)],
      inconclusiveReasons: [...new Set(inconclusiveReasons)],
    }
  }

  let baseHasCensored = false
  let allPairsHaveP95 = true
  let allPairsHaveP99 = true
  for (let i = 0; i < pairCount; i++) {
    const base = input.baseRuns[i]!
    const candidate = input.candidateRuns[i]!
    if (!sameWorkIds(base.workIds, candidate.workIds)) failures.push(`WORK_ID_MISMATCH:pair-${i}`)
    if (candidate.deadlineMisses > base.deadlineMisses) failures.push(`NEW_DEADLINE_MISS:pair-${i}`)
    if (candidate.sqlRoundTripsPerUnit > base.sqlRoundTripsPerUnit) failures.push(`EXTRA_SQL_ROUND_TRIPS:pair-${i}`)
    if (candidate.jevCallsPerUnit > base.jevCallsPerUnit) failures.push(`EXTRA_JEV_CALLS:pair-${i}`)
    if (
      Number.isFinite(base.cpuMsPerUnit) &&
      Number.isFinite(candidate.cpuMsPerUnit) &&
      base.cpuMsPerUnit >= 0 &&
      candidate.cpuMsPerUnit >= 0
    ) {
      if (candidate.cpuMsPerUnit > base.cpuMsPerUnit * MAX_RESOURCE_GROWTH_RATIO) {
        failures.push(`CPU_GROWTH_EXCEEDED:pair-${i}`)
      }
    } else {
      inconclusiveReasons.push(`CPU_UNMEASURED:pair-${i}`)
    }
    if (
      Number.isFinite(base.peakRssBytes) &&
      Number.isFinite(candidate.peakRssBytes) &&
      base.peakRssBytes > 0 &&
      candidate.peakRssBytes > 0
    ) {
      if (candidate.peakRssBytes > base.peakRssBytes * MAX_RESOURCE_GROWTH_RATIO) {
        failures.push(`RSS_GROWTH_EXCEEDED:pair-${i}`)
      }
    } else {
      inconclusiveReasons.push(`RSS_UNMEASURED:pair-${i}`)
    }
    if (
      Number.isFinite(base.walBytesPerUnit) &&
      Number.isFinite(candidate.walBytesPerUnit) &&
      base.walBytesPerUnit >= 0 &&
      candidate.walBytesPerUnit >= 0
    ) {
      if (candidate.walBytesPerUnit > base.walBytesPerUnit * MAX_RESOURCE_GROWTH_RATIO) {
        failures.push(`WAL_GROWTH_EXCEEDED:pair-${i}`)
      }
    } else {
      inconclusiveReasons.push(`WAL_UNMEASURED:pair-${i}`)
    }
    if (!isValidMeasuredLatency(base.latency.p95Ms) || !isValidMeasuredLatency(candidate.latency.p95Ms)) {
      allPairsHaveP95 = false
      inconclusiveReasons.push(`P95_UNMEASURED:pair-${i}`)
    }
    if (!isValidMeasuredLatency(base.latency.p99Ms) || !isValidMeasuredLatency(candidate.latency.p99Ms)) {
      allPairsHaveP99 = false
      inconclusiveReasons.push(`P99_UNMEASURED:pair-${i}`)
    }
    const baseCensored = Math.max(base.latency.censoredCount, base.latency.totalEligible - base.latency.count)
    const candidateCensored = Math.max(
      candidate.latency.censoredCount,
      candidate.latency.totalEligible - candidate.latency.count,
    )
    if (baseCensored > 0) baseHasCensored = true
    if (baseCensored > 0 || candidateCensored > 0) {
      inconclusiveReasons.push(`CENSORED_COMPLETIONS:pair-${i}`)
    }
    if (base.latency.count < tailFloor || candidate.latency.count < tailFloor) {
      inconclusiveReasons.push(`TAIL_BELOW_FLOOR:pair-${i}`)
    }
  }

  const baseP95s = allPairsHaveP95 ? input.baseRuns.slice(0, pairCount).map((run) => run.latency.p95Ms!) : []
  const candP95s = allPairsHaveP95 ? input.candidateRuns.slice(0, pairCount).map((run) => run.latency.p95Ms!) : []
  const baseP99s = allPairsHaveP99 ? input.baseRuns.slice(0, pairCount).map((run) => run.latency.p99Ms!) : []
  const candP99s = allPairsHaveP99 ? input.candidateRuns.slice(0, pairCount).map((run) => run.latency.p99Ms!) : []

  const baseMedianP95Ms = allPairsHaveP95 ? median(baseP95s) : null
  const candidateMedianP95Ms = allPairsHaveP95 ? median(candP95s) : null
  const baseMedianP99Ms = allPairsHaveP99 ? median(baseP99s) : null
  const candidateMedianP99Ms = allPairsHaveP99 ? median(candP99s) : null
  const baseRangeP95Ms = allPairsHaveP95 ? range(baseP95s) : null
  const candidateRangeP95Ms = allPairsHaveP95 ? range(candP95s) : null

  if (!baseHasCensored && allPairsHaveP95) {
    if (baseMedianP95Ms !== null && candidateMedianP95Ms !== null && baseMedianP95Ms >= 0) {
      if (candidateMedianP95Ms > baseMedianP95Ms * MAX_P95_REGRESSION_RATIO) {
        failures.push('P95_REGRESSION_EXCEEDED')
      } else if (
        baseRangeP95Ms !== null &&
        candidateRangeP95Ms !== null &&
        candidateMedianP95Ms <= baseRangeP95Ms[1] &&
        candidateMedianP95Ms >= baseRangeP95Ms[0]
      ) {
        inconclusiveReasons.push('P95_WITHIN_REPEAT_VARIATION')
      }
    }
  }
  if (
    !baseHasCensored &&
    allPairsHaveP99 &&
    inconclusiveReasons.every((reason) => !reason.startsWith('TAIL_BELOW_FLOOR')) &&
    baseMedianP99Ms !== null &&
    candidateMedianP99Ms !== null &&
    baseMedianP99Ms >= 0 &&
    candidateMedianP99Ms > baseMedianP99Ms * MAX_P99_REGRESSION_RATIO
  ) {
    failures.push('P99_REGRESSION_EXCEEDED')
  }

  return {
    scenario: input.scenario,
    phase: input.phase,
    pairCount,
    verdict: failures.length > 0 ? 'FAIL' : inconclusiveReasons.length > 0 ? 'INCONCLUSIVE' : 'PASS',
    baseMedianP95Ms,
    candidateMedianP95Ms,
    baseRangeP95Ms,
    candidateRangeP95Ms,
    baseMedianP99Ms,
    candidateMedianP99Ms,
    failures: [...new Set(failures)],
    inconclusiveReasons: [...new Set(inconclusiveReasons)],
  }
}
