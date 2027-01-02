import { execFileSync } from 'node:child_process'
import {
  comparePerformanceRuns,
  DEFAULT_TAIL_SAMPLE_FLOOR,
  summarizeLatencySeries,
  type LatencySeriesSummary,
  type PerformanceComparisonReport,
  type PerformanceComparisonVerdict,
  type PerformanceRunMetrics,
} from '../../src/system-assessment/execution-performance'
import type { ExecutionStageTiming } from '../../src/telemetry'
import type { IsoDate } from '../../src/types'
import type { ComparePayload } from './execution-performance'

export { summarizeLatencySeries }

export const MATCHED_WORKLOAD_SCHEMA_VERSION = 'bayn.matched-workload-performance.v1' as const
export const MATCHED_WORKLOAD_ARM_SCHEMA_VERSION = 'bayn.matched-workload-arm.v1' as const
export const ALL_MATCHED_WORKLOAD_SCENARIOS = [
  'entry-due-to-submit',
  'managed-positions-exit-advice',
  'fill-to-confirmation',
] as const
export type MatchedWorkloadScenario = (typeof ALL_MATCHED_WORKLOAD_SCENARIOS)[number]
export const ALL_MATCHED_WORKLOAD_LOADS = ['observed', 'double'] as const
export type MatchedWorkloadLoad = (typeof ALL_MATCHED_WORKLOAD_LOADS)[number]
export type MatchedWorkloadPhase = 'cold' | 'warm'
export type MatchedWorkloadArmRole = 'reference' | 'candidate'

export interface ScenarioProfile {
  readonly measurementBoundary: string
  readonly boundaryKind: 'local-controller-pg-boundary' | 'component-only'
  readonly boundaryDescription: string
  readonly deadlineBudgetMs: number
  readonly stallThresholdMs: number
  readonly arrival: Readonly<
    Record<MatchedWorkloadLoad, { readonly interArrivalMs: number; readonly targetRatePerSec: number }>
  >
}

export const SCENARIO_PROFILES: Readonly<Record<MatchedWorkloadScenario, ScenarioProfile>> = {
  'fill-to-confirmation': {
    measurementBoundary: 'close-recovery-and-accounting-pg',
    boundaryKind: 'local-controller-pg-boundary',
    boundaryDescription:
      'Local PG + controller boundary: BrokerEventStore.ingest -> FillAccountingStore.accountMany (local Journal capture) -> exact flat reconciliation -> executeBoundExecutionCycle (RECOVER_SUBMIT via makeExecutionProgram.recover) -> CycleStoreLive.finish(Completed) (paper_cycle_completion_evidence_matches) + independent PG readback. Excludes live Alpaca, TigerBeetle consensus, Kafka/Valkey, and Restate.',
    deadlineBudgetMs: 2_000,
    stallThresholdMs: 500,
    arrival: {
      observed: { interArrivalMs: 150, targetRatePerSec: 1_000 / 150 },
      double: { interArrivalMs: 75, targetRatePerSec: 1_000 / 75 },
    },
  },
  'entry-due-to-submit': {
    measurementBoundary: 'component-entry-jev-eval-to-replay-submit',
    boundaryKind: 'component-only',
    boundaryDescription:
      'Component benchmark only (NOT end-to-end): prepareJevTradingSignalBatch -> makeJevDispatch -> evaluateClaimedEntryInferences (local JevClient stub) -> IntentStoreLive.commit -> makeExecutionProgram.submit -> makeReplayBroker. Fixed 1-intent unit; double load doubles arrival rate only.',
    deadlineBudgetMs: 2_000,
    stallThresholdMs: 500,
    arrival: {
      observed: { interArrivalMs: 200, targetRatePerSec: 5 },
      double: { interArrivalMs: 100, targetRatePerSec: 10 },
    },
  },
  'managed-positions-exit-advice': {
    measurementBoundary: 'component-exit-advice-pg-store',
    boundaryKind: 'component-only',
    boundaryDescription:
      'Component benchmark only (NOT end-to-end): makeJevExitAdviceStore readPositionHistory/claimRequest/recordOutcome on fixed 4 held symbols + 520 distractors; double load doubles arrival rate only.',
    deadlineBudgetMs: 750,
    stallThresholdMs: 250,
    arrival: {
      observed: { interArrivalMs: 20, targetRatePerSec: 50 },
      double: { interArrivalMs: 10, targetRatePerSec: 100 },
    },
  },
}

export const UNMEASURED_FILL_STAGES: readonly string[] = [
  'notificationToObserve',
  'ownerWait',
  'feeRecovery',
  'transactionCommitSplit',
]
export const MEASURED_FILL_STAGE_NAMES = [
  'orderAndFillIngest',
  'accountingPrepare',
  'ledgerPost',
  'receiptPersist',
  'closeRecoveryAndReconcile',
  'cycleFinish',
] as const
export type MeasuredFillStageName = (typeof MEASURED_FILL_STAGE_NAMES)[number]

export interface MatchedWorkloadConfig {
  readonly scenarios: readonly MatchedWorkloadScenario[]
  readonly loads: readonly MatchedWorkloadLoad[]
  readonly pairs: number
  readonly warmUnits: number
  readonly coldUnits: number
  readonly warmupUnits: number
  readonly tailFloor: number
  readonly referenceDir: string
  readonly candidateDir: string
  readonly outputPath?: string
  readonly compareOutputPath?: string
}

export interface AlternatingPairEntry {
  readonly pairIndex: number
  readonly order: readonly [MatchedWorkloadArmRole, MatchedWorkloadArmRole]
}

export interface ArrivalScheduleSummary {
  readonly targetRatePerSec: number
  readonly interArrivalMs: number
  readonly achievedRatePerSec: number
  readonly scheduledUnits: number
  readonly startedUnits: number
  readonly missedBeforeStart: number
  readonly releasedPreparedUnits: number
  readonly lateStarts: number
  readonly maxQueueWaitMs: number
  readonly queueWaitMs: LatencySeriesSummary
  readonly serviceMs: LatencySeriesSummary
}

export interface ArmCompletenessSummary {
  readonly eligibleUnits: number
  readonly completedUnits: number
  readonly missedUnits: number
  readonly missedBeforeStart: number
  readonly lostEligibleWork: number
  readonly incompleteCycles: number
  readonly deadlineMisses: number
  readonly stalledUnits: number
  readonly duplicatePaidCalls: number
  readonly extraOrders: number
  readonly financialMismatches: number
  readonly verifiedReceipts: number
  readonly transferIdsVerifiedCount: number
}

export interface FillBoundarySample {
  readonly fillToReceiptMs: number
  readonly finalFillToConfirmationMs: number | null
  readonly measuredStagesMs: Readonly<Record<MeasuredFillStageName, number | null>>
  readonly transferIdsVerified: boolean
  readonly invalidClock: boolean
}

export interface CloseRecoverySummary {
  readonly totalControllerPasses: number
  readonly totalReconciliationRefreshes: number
  readonly totalPostMutationWaits: number
  readonly totalScheduledPostMutationDelayMs: number
  readonly completedCyclesVerified: number
}

export interface MatchedArmPhaseReport {
  readonly measurementBoundary: string
  readonly boundaryKind: ScenarioProfile['boundaryKind']
  readonly metrics: PerformanceRunMetrics
  readonly arrivalSchedule: ArrivalScheduleSummary
  readonly totalWallMs: number
  readonly totalSqlStatements: number
  readonly totalJevCalls: number
  readonly totalCpuMs: number
  readonly totalWalBytes: number
  readonly sqlStatementsByOperation: Readonly<Record<string, number>>
  readonly stageLatenciesMs: Readonly<Record<string, LatencySeriesSummary>>
  readonly observedExecutionStages: ReturnType<typeof summarizeObservedExecutionStages>
  readonly completeness: ArmCompletenessSummary
  readonly fillBoundaries?: ReturnType<typeof summarizeFillBoundaries>
  readonly closeRecovery?: CloseRecoverySummary
  readonly deadlineBudgetMs: number
  readonly stallThresholdMs: number
}

export interface MatchedArmRunOutput {
  readonly schemaVersion: typeof MATCHED_WORKLOAD_ARM_SCHEMA_VERSION
  readonly arm: MatchedWorkloadArmRole
  readonly pairIndex: number
  readonly scenario: MatchedWorkloadScenario
  readonly load: MatchedWorkloadLoad
  readonly baynRoot: string
  readonly sourceRevision: string
  readonly measurementBoundary: string
  readonly boundaryKind: ScenarioProfile['boundaryKind']
  readonly cold: MatchedArmPhaseReport
  readonly warm: MatchedArmPhaseReport
  readonly errorCount: number
}

export interface MatchedWorkloadReport {
  readonly schemaVersion: typeof MATCHED_WORKLOAD_SCHEMA_VERSION
  readonly generatedAt: string
  readonly overallVerdict: PerformanceComparisonVerdict
  readonly config: MatchedWorkloadConfig & { readonly referenceRevision: string; readonly candidateRevision: string }
  readonly host: {
    readonly platform: string
    readonly arch: string
    readonly cpuCount: number
    readonly loadAverage: readonly [number, number, number]
    readonly nodeVersion: string
    readonly bunVersion: string
    readonly postgresVersions: Readonly<Record<string, string>>
  }
  readonly alternatingSchedule: readonly AlternatingPairEntry[]
  readonly scenarioProfiles: Readonly<Record<MatchedWorkloadScenario, ScenarioProfile>>
  readonly comparisons: readonly MatchedScenarioComparison[]
  readonly armRuns: readonly MatchedArmRunOutput[]
  readonly unmeasuredLimitations: readonly string[]
}

export const MATCHED_WORKLOAD_USAGE = [
  'Usage: bun services/bayn/tools/operations/matched-workload-performance.ts [options]',
  '  --scenarios <csv>        entry-due-to-submit,managed-positions-exit-advice,fill-to-confirmation',
  '  --loads <csv>            observed,double',
  '  --pairs <n>              Alternating pairs (default: 5)',
  '  --units <n>              Warm eligible units per arm run (default: 1000)',
  '  --cold-units <n>         Cold units per subprocess (default: 1)',
  '  --warmup <n>             Untimed warmup units (default: 10)',
  '  --tail-floor <n>         Minimum samples for MEASURED tail (default: 1000)',
  '  --reference-dir <path>   Reference services/bayn directory',
  '  --candidate-dir <path>   Candidate services/bayn directory',
  '  --output <path>          Write full JSON report outside checkout',
  '  --compare-output <path>  Write ComparePayload JSON for execution-performance.ts --compare',
  'Requires BAYN_TEST_POSTGRES_URL pointing to a local *_test PostgreSQL database.',
].join('\n')

export const LOCAL_WORKLOAD_LIMITATIONS: readonly string[] = [
  'Only fill-to-confirmation exercises close recovery + accounting + completion evidence together on PostgreSQL (local-controller-pg-boundary); entry-due-to-submit and managed-positions-exit-advice are component benchmarks only.',
  'Alpaca live HTTP/TLS, REST quota pacing (next_poll_not_before), broker queueing, liquidity, and slippage are replaced by local fixtures and makeReplayBroker.',
  'TypeSafe/Jev live inference network latency, GPU queueing, and token generation are replaced by deterministic local JevClient stubs (0 paid calls).',
  'TigerBeetle consensus/fsync latency is replaced by an in-process JournalService capturing real LedgerPlan transfer IDs for independent readback verification.',
  'Production Restate scheduling, Kubernetes CPU throttling, and CNPG replication WAL/autovacuum stalls are absent on a single local PostgreSQL node.',
  'Unmeasured fill sub-stages (notificationToObserve, ownerWait, feeRecovery, transactionCommitSplit) are explicitly omitted instead of populated with zero/duplicate timestamps.',
  'Cold-phase runs execute 1 fresh-process unit per arm per pair, so cold tails stay below the tail floor and report INCONCLUSIVE_BELOW_FLOOR.',
]

export const scenarioKeyFor = (scenario: MatchedWorkloadScenario, load: MatchedWorkloadLoad): string =>
  `${scenario}:${load}`

export const validateLocalTestPostgresUrl = (rawUrl: string | undefined): URL => {
  if (rawUrl === undefined || rawUrl.trim() === '')
    throw new Error('BAYN_TEST_POSTGRES_URL is required (local *_test PostgreSQL URL)')
  const parsed = new URL(rawUrl)
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol))
    throw new Error('BAYN_TEST_POSTGRES_URL must use postgres: or postgresql: protocol')
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname))
    throw new Error(`BAYN_TEST_POSTGRES_URL host must be local loopback, got ${parsed.hostname}`)
  if (!parsed.pathname.endsWith('_test'))
    throw new Error(`BAYN_TEST_POSTGRES_URL database name must end with _test, got ${parsed.pathname}`)
  if (parsed.searchParams.has('host') || parsed.searchParams.has('dbname'))
    throw new Error('BAYN_TEST_POSTGRES_URL must not override host or dbname via query parameters')
  return parsed
}

export const buildAlternatingSchedule = (pairs: number): readonly AlternatingPairEntry[] => {
  if (!Number.isInteger(pairs) || pairs < 1) throw new Error('--pairs must be a positive integer')
  return Array.from({ length: pairs }, (_, pairIndex) => ({
    pairIndex,
    order: pairIndex % 2 === 0 ? (['reference', 'candidate'] as const) : (['candidate', 'reference'] as const),
  }))
}

export const readGitRevision = (dir: string): string => {
  try {
    return execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return 'unknown'
  }
}

export const evaluateArrivalSlot = (input: {
  readonly unitIndex: number
  readonly interArrivalMs: number
  readonly elapsedMs: number
  readonly deadlineBudgetMs: number
}) => {
  const elapsedMs = Math.max(0, input.elapsedMs)
  const scheduledArrivalMs = input.unitIndex * input.interArrivalMs
  const sleepMs = Math.max(0, scheduledArrivalMs - elapsedMs)
  const effectiveStartMs = Math.max(elapsedMs, scheduledArrivalMs)
  const queueWaitMs = Math.max(0, elapsedMs - scheduledArrivalMs)
  return {
    scheduledArrivalMs,
    sleepMs,
    effectiveStartMs,
    queueWaitMs,
    lateStart: queueWaitMs > 0,
    missedBeforeStart: queueWaitMs >= input.deadlineBudgetMs,
  }
}

export const computeAchievedRatePerSec = (startedUnits: number, elapsedWallMs: number): number =>
  startedUnits > 0 && elapsedWallMs > 0 ? (startedUnits * 1_000) / elapsedWallMs : 0

export interface FillUnitSessionSlot {
  readonly unitIndex: number
  readonly dayOffset: number
  readonly slotInSession: number
  readonly unitsPerSession: number
  readonly entryAttemptOrdinal: number
  readonly sessionDate: IsoDate
  readonly previousSessionDate: IsoDate
  readonly calendarRangeEndDate: IsoDate
  readonly executionOpenAt: string
  readonly executionCloseAt: string
  readonly previousExecutionOpenAt: string
  readonly previousExecutionCloseAt: string
  readonly submissionOpenAt: string
  readonly submissionCutoffAt: string
  readonly entryAtMs: number
}

const DAY_MS = 86_400_000

const isUtcWeekday = (utcMs: number): boolean => {
  const day = new Date(utcMs).getUTCDay()
  return day !== 0 && day !== 6
}

const shiftUtcTradingDays = (utcMidnightMs: number, tradingDays: number): number => {
  const step = tradingDays >= 0 ? DAY_MS : -DAY_MS
  let remaining = Math.abs(tradingDays)
  let current = utcMidnightMs
  while (remaining > 0) {
    current += step
    if (isUtcWeekday(current)) remaining -= 1
  }
  return current
}

export interface FillSessionPlanBase {
  readonly firstSessionDate: string
  readonly firstSessionOpenAt: string
  readonly firstSessionCloseAt: string
  readonly firstSessionStartAt: string
  readonly warmupAfterOpenMs: number
  readonly submissionCutoffBeforeCloseMs: number
  readonly flattenBeforeCloseMs: number
  readonly stepMs: number
  readonly unitDurationMs: number
  readonly safetyMarginMs?: number
}

const resolveSessionGeometry = (input: FillSessionPlanBase) => {
  if (!Number.isFinite(input.stepMs) || !Number.isFinite(input.unitDurationMs) || input.stepMs <= input.unitDurationMs)
    throw new Error(`stepMs (${input.stepMs}) must be greater than unitDurationMs (${input.unitDurationMs})`)
  const safetyMarginMs = input.safetyMarginMs ?? 60_000
  if (!Number.isFinite(safetyMarginMs) || safetyMarginMs < 0)
    throw new Error(`safetyMarginMs must be non-negative, got ${safetyMarginMs}`)

  const day0OpenMs = Date.parse(input.firstSessionOpenAt)
  const day0CloseMs = Date.parse(input.firstSessionCloseAt)
  const firstStartMs = Date.parse(input.firstSessionStartAt)
  const dateAnchorMs = Date.parse(`${input.firstSessionDate}T00:00:00.000Z`)
  if (
    !Number.isFinite(day0OpenMs) ||
    !Number.isFinite(day0CloseMs) ||
    !Number.isFinite(firstStartMs) ||
    !Number.isFinite(dateAnchorMs)
  ) {
    throw new Error('Invalid session date or timestamp in planFillUnitSessionSlot')
  }
  if (!isUtcWeekday(dateAnchorMs))
    throw new Error(`firstSessionDate (${input.firstSessionDate}) must be a weekday exchange session`)
  if (day0CloseMs <= day0OpenMs)
    throw new Error(`firstSessionCloseAt (${input.firstSessionCloseAt}) must follow firstSessionOpenAt`)

  const openOffsetMs = day0OpenMs - dateAnchorMs
  const closeOffsetMs = day0CloseMs - dateAnchorMs
  const day0SubmissionOpenMs = day0OpenMs + input.warmupAfterOpenMs
  const day0SubmissionCutoffMs = day0CloseMs - input.submissionCutoffBeforeCloseMs
  const day0EffectiveEndMs =
    Math.min(day0SubmissionCutoffMs, day0CloseMs - input.flattenBeforeCloseMs) - input.unitDurationMs - safetyMarginMs
  const day0StartMs = Math.max(firstStartMs, day0SubmissionOpenMs + 1_000)
  const cap0 = day0EffectiveEndMs >= day0StartMs ? Math.floor((day0EffectiveEndMs - day0StartMs) / input.stepMs) + 1 : 0

  const nextDayStartOffsetFromOpenMs = cap0 > 0 ? day0StartMs - day0OpenMs : input.warmupAfterOpenMs + 1_000
  const nextDayEndOffsetFromOpenMs = day0EffectiveEndMs - day0OpenMs
  const capNext =
    nextDayEndOffsetFromOpenMs >= nextDayStartOffsetFromOpenMs
      ? Math.floor((nextDayEndOffsetFromOpenMs - nextDayStartOffsetFromOpenMs) / input.stepMs) + 1
      : 0
  if (capNext < 1) {
    throw new Error(
      `Session window ${input.firstSessionOpenAt}..${input.firstSessionCloseAt} cannot fit a fill unit (submissionOpenAt=${new Date(day0SubmissionOpenMs).toISOString()}, effectiveEnd=${new Date(day0EffectiveEndMs).toISOString()})`,
    )
  }

  const shiftIso = (ms: number) => new Date(ms).toISOString()
  const isoDate = (ms: number): IsoDate => shiftIso(ms).slice(0, 10) as IsoDate
  const buildSlot = (
    unitIndex: number,
    dayOffset: number,
    slotInSession: number,
    entryAtMs: number,
  ): FillUnitSessionSlot => {
    const sessionMidnightMs = shiftUtcTradingDays(dateAnchorMs, dayOffset)
    const prevSessionMidnightMs = shiftUtcTradingDays(sessionMidnightMs, -1)
    const executionOpenMs = sessionMidnightMs + openOffsetMs
    const executionCloseMs = sessionMidnightMs + closeOffsetMs
    const prevExecutionOpenMs = prevSessionMidnightMs + openOffsetMs
    const prevExecutionCloseMs = prevSessionMidnightMs + closeOffsetMs
    return {
      unitIndex,
      dayOffset,
      slotInSession,
      unitsPerSession: dayOffset === 0 ? cap0 : capNext,
      entryAttemptOrdinal: slotInSession + 11,
      sessionDate: isoDate(sessionMidnightMs),
      previousSessionDate: isoDate(prevSessionMidnightMs),
      calendarRangeEndDate: isoDate(sessionMidnightMs + 30 * DAY_MS),
      executionOpenAt: shiftIso(executionOpenMs),
      executionCloseAt: shiftIso(executionCloseMs),
      previousExecutionOpenAt: shiftIso(prevExecutionOpenMs),
      previousExecutionCloseAt: shiftIso(prevExecutionCloseMs),
      submissionOpenAt: shiftIso(executionOpenMs + input.warmupAfterOpenMs),
      submissionCutoffAt: shiftIso(executionCloseMs - input.submissionCutoffBeforeCloseMs),
      entryAtMs,
    }
  }

  return {
    dateAnchorMs,
    openOffsetMs,
    safetyMarginMs,
    day0StartMs,
    cap0,
    capNext,
    nextDayStartOffsetFromOpenMs,
    buildSlot,
  }
}

export const planFillUnitSessionSlot = (
  input: FillSessionPlanBase & { readonly unitIndex: number },
): FillUnitSessionSlot => {
  if (!Number.isInteger(input.unitIndex) || input.unitIndex < 0)
    throw new Error(`unitIndex must be a non-negative integer, got ${input.unitIndex}`)
  const geo = resolveSessionGeometry(input)
  if (input.unitIndex < geo.cap0) {
    return geo.buildSlot(input.unitIndex, 0, input.unitIndex, geo.day0StartMs + input.unitIndex * input.stepMs)
  }
  const rem = input.unitIndex - geo.cap0
  const dayOffset = 1 + Math.floor(rem / geo.capNext)
  const slotInSession = rem % geo.capNext
  const executionOpenMs = shiftUtcTradingDays(geo.dateAnchorMs, dayOffset) + geo.openOffsetMs
  return geo.buildSlot(
    input.unitIndex,
    dayOffset,
    slotInSession,
    executionOpenMs + geo.nextDayStartOffsetFromOpenMs + slotInSession * input.stepMs,
  )
}

const sameTransferIdSet = (left: readonly string[], right: readonly string[]): boolean => {
  if (left.length === 0 || left.length !== right.length) return false
  const a = left.toSorted(),
    b = right.toSorted()
  return a.every((id, i) => id.length > 0 && id === b[i])
}

export const verifyTransferIdMatch = (i: {
  readonly capturedJournalTransferIds: readonly string[]
  readonly receiptTransferIds: readonly string[]
  readonly persistedTransferIds: readonly string[]
}): boolean =>
  sameTransferIdSet(i.capturedJournalTransferIds, i.persistedTransferIds) &&
  sameTransferIdSet(i.capturedJournalTransferIds, i.receiptTransferIds)

const parseIntInRange = (flag: string, raw: string | undefined, min: number, max: number): number => {
  if (raw === undefined || !/^\d+$/.test(raw)) throw new Error(`${flag} requires an integer in [${min}, ${max}]`)
  const value = Number.parseInt(raw, 10)
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${flag} must be in [${min}, ${max}]`)
  return value
}

const parseCsvEnum = <T extends string>(flag: string, raw: string | undefined, allowed: readonly T[]): readonly T[] => {
  if (raw === undefined || raw.trim() === '') throw new Error(`${flag} requires values from: ${allowed.join(', ')}`)
  const out: T[] = []
  for (const part of raw.split(',')) {
    const v = part.trim()
    if (v === '') continue
    if (!(allowed as readonly string[]).includes(v))
      throw new Error(`${flag} unsupported value "${v}"; allowed: ${allowed.join(', ')}`)
    if (!out.includes(v as T)) out.push(v as T)
  }
  if (out.length === 0) throw new Error(`${flag} cannot be empty`)
  return out
}

export const parseMatchedWorkloadArgs = (
  argv: readonly string[],
  defaultBaynDir: string,
): { readonly help: true } | { readonly help: false; readonly config: MatchedWorkloadConfig } => {
  if (argv.includes('--help') || argv.includes('-h')) return { help: true }
  let scenarios: readonly MatchedWorkloadScenario[] = ALL_MATCHED_WORKLOAD_SCENARIOS
  let loads: readonly MatchedWorkloadLoad[] = ALL_MATCHED_WORKLOAD_LOADS
  let pairs = 5,
    warmUnits = 1000,
    coldUnits = 1,
    warmupUnits = 10,
    tailFloor = DEFAULT_TAIL_SAMPLE_FLOOR
  let referenceDir = defaultBaynDir,
    candidateDir = defaultBaynDir
  let outputPath: string | undefined, compareOutputPath: string | undefined
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!,
      next = argv[++i]
    const needPath = () => {
      if (next === undefined || next.trim() === '') throw new Error(`${arg} requires a path`)
      return next
    }
    if (arg === '--scenarios') scenarios = parseCsvEnum(arg, next, ALL_MATCHED_WORKLOAD_SCENARIOS)
    else if (arg === '--loads') loads = parseCsvEnum(arg, next, ALL_MATCHED_WORKLOAD_LOADS)
    else if (arg === '--pairs') pairs = parseIntInRange(arg, next, 1, 25)
    else if (arg === '--units') warmUnits = parseIntInRange(arg, next, 1, 50_000)
    else if (arg === '--cold-units') coldUnits = parseIntInRange(arg, next, 1, 100)
    else if (arg === '--warmup') warmupUnits = parseIntInRange(arg, next, 0, 5_000)
    else if (arg === '--tail-floor') tailFloor = parseIntInRange(arg, next, 1, 50_000)
    else if (arg === '--reference-dir') referenceDir = needPath()
    else if (arg === '--candidate-dir') candidateDir = needPath()
    else if (arg === '--output') outputPath = needPath()
    else if (arg === '--compare-output') compareOutputPath = needPath()
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return {
    help: false,
    config: {
      scenarios,
      loads,
      pairs,
      warmUnits,
      coldUnits,
      warmupUnits,
      tailFloor,
      referenceDir,
      candidateDir,
      ...(outputPath === undefined ? {} : { outputPath }),
      ...(compareOutputPath === undefined ? {} : { compareOutputPath }),
    },
  }
}

export const medianOf = (values: readonly number[]): number | null => {
  if (values.length === 0) return null
  const sorted = values.toSorted((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

const ratioOrNull = (cand: number | null, base: number | null) =>
  cand !== null && base !== null && Number.isFinite(cand) && Number.isFinite(base) && base > 0 ? cand / base : null
const medianNums = (vals: readonly (number | null | undefined)[]) =>
  medianOf(vals.filter((v): v is number => typeof v === 'number' && Number.isFinite(v)))
const metricRatio = (base: readonly number[], cand: readonly number[]) => {
  const b = medianOf(base),
    c = medianOf(cand)
  return [b, c, ratioOrNull(c, b)] as const
}

export const summarizeStageMap = (
  stageSamples: ReadonlyMap<string, readonly number[]>,
  totalEligible: number,
  tailFloor: number,
) =>
  Object.fromEntries(
    [...stageSamples.keys()]
      .toSorted()
      .map((k) => [k, summarizeLatencySeries(stageSamples.get(k) ?? [], { totalEligible, tailFloor })]),
  )

export const summarizeObservedExecutionStages = (timings: ReadonlyMap<string, ExecutionStageTiming>) =>
  [...timings.values()]
    .map((e) => ({
      stage: e.stage,
      ...(e.dependency === undefined ? {} : { dependency: e.dependency }),
      ...(e.operation === undefined ? {} : { operation: e.operation }),
      count: e.count,
      totalInclusiveMs: e.inclusiveElapsedMs,
      meanInclusiveMs: e.count > 0 ? e.inclusiveElapsedMs / e.count : 0,
      maxElapsedMs: e.maxElapsedMs,
      failures: e.failures,
      interruptions: e.interruptions,
    }))
    .toSorted((a, b) => b.totalInclusiveMs - a.totalInclusiveMs)

export const summarizeFillBoundaries = (
  samples: readonly FillBoundarySample[],
  totalEligibleFills: number,
  tailFloor: number,
) => {
  const opts = { totalEligible: totalEligibleFills, tailFloor }
  return {
    totalFills: samples.length,
    fillToReceiptLatency: summarizeLatencySeries(
      samples.map((s) => s.fillToReceiptMs).filter((v) => Number.isFinite(v) && v >= 0),
      opts,
    ),
    finalFillToConfirmationLatency: summarizeLatencySeries(
      samples.map((s) => s.finalFillToConfirmationMs).filter((v): v is number => v !== null && v >= 0),
      opts,
    ),
    measuredStagesMs: Object.fromEntries(
      MEASURED_FILL_STAGE_NAMES.map((stage) => [
        stage,
        summarizeLatencySeries(
          samples.map((s) => s.measuredStagesMs[stage]).filter((v): v is number => v !== null && v >= 0),
          opts,
        ),
      ]),
    ) as Record<MeasuredFillStageName, LatencySeriesSummary>,
    unmeasuredStages: UNMEASURED_FILL_STAGES,
    invalidClockCount: samples.filter((s) => s.invalidClock).length,
    unverifiedTransferCount: samples.filter((s) => !s.transferIdsVerified).length,
  }
}

export const buildArmPhaseReport = (i: {
  readonly scenario: MatchedWorkloadScenario
  readonly load: MatchedWorkloadLoad
  readonly phase: MatchedWorkloadPhase
  readonly eligibleUnits: number
  readonly observedUnitLatenciesMs: readonly number[]
  readonly workIds: readonly string[]
  readonly stageSamples: ReadonlyMap<string, readonly number[]>
  readonly observedStages: ReadonlyMap<string, ExecutionStageTiming>
  readonly arrivalSchedule: ArrivalScheduleSummary
  readonly totalWallMs: number
  readonly totalSqlStatements: number
  readonly totalJevCalls: number
  readonly totalCpuMs: number
  readonly peakRssBytes: number
  readonly totalWalBytes: number
  readonly sqlStatementsByOperation: Readonly<Record<string, number>>
  readonly deadlineBudgetMs: number
  readonly stallThresholdMs: number
  readonly tailFloor: number
  readonly completeness: ArmCompletenessSummary
  readonly fillBoundaries?: ReturnType<typeof summarizeFillBoundaries>
  readonly closeRecovery?: CloseRecoverySummary
}): MatchedArmPhaseReport => {
  const profile = SCENARIO_PROFILES[i.scenario],
    denom = Math.max(i.eligibleUnits, 1)
  return {
    measurementBoundary: profile.measurementBoundary,
    boundaryKind: profile.boundaryKind,
    metrics: {
      scenario: scenarioKeyFor(i.scenario, i.load),
      phase: i.phase,
      latency: summarizeLatencySeries(i.observedUnitLatenciesMs, {
        totalEligible: i.eligibleUnits,
        tailFloor: i.tailFloor,
      }),
      deadlineMisses: i.completeness.deadlineMisses,
      sqlRoundTripsPerUnit: i.totalSqlStatements / denom,
      jevCallsPerUnit: i.totalJevCalls / denom,
      cpuMsPerUnit: i.totalCpuMs / denom,
      peakRssBytes: i.peakRssBytes,
      walBytesPerUnit: i.totalWalBytes / denom,
      workIds: i.workIds,
      lostEligibleWork: i.completeness.lostEligibleWork,
      duplicatePaidCalls: i.completeness.duplicatePaidCalls,
      extraOrders: i.completeness.extraOrders,
      financialMismatches: i.completeness.financialMismatches,
    },
    arrivalSchedule: i.arrivalSchedule,
    totalWallMs: i.totalWallMs,
    totalSqlStatements: i.totalSqlStatements,
    totalJevCalls: i.totalJevCalls,
    totalCpuMs: i.totalCpuMs,
    totalWalBytes: i.totalWalBytes,
    sqlStatementsByOperation: i.sqlStatementsByOperation,
    stageLatenciesMs: summarizeStageMap(i.stageSamples, i.eligibleUnits, i.tailFloor),
    observedExecutionStages: summarizeObservedExecutionStages(i.observedStages),
    completeness: i.completeness,
    ...(i.fillBoundaries === undefined ? {} : { fillBoundaries: i.fillBoundaries }),
    ...(i.closeRecovery === undefined ? {} : { closeRecovery: i.closeRecovery }),
    deadlineBudgetMs: i.deadlineBudgetMs,
    stallThresholdMs: i.stallThresholdMs,
  }
}

const COMPLETENESS_KEYS = [
  'eligibleUnits',
  'completedUnits',
  'missedUnits',
  'missedBeforeStart',
  'lostEligibleWork',
  'incompleteCycles',
  'deadlineMisses',
  'stalledUnits',
  'duplicatePaidCalls',
  'extraOrders',
  'financialMismatches',
  'verifiedReceipts',
  'transferIdsVerifiedCount',
] as const
const sumCompleteness = (reports: readonly MatchedArmPhaseReport[]): ArmCompletenessSummary => {
  const out = Object.fromEntries(COMPLETENESS_KEYS.map((k) => [k, 0])) as Record<
    (typeof COMPLETENESS_KEYS)[number],
    number
  >
  for (const r of reports) for (const k of COMPLETENESS_KEYS) out[k] += r.completeness[k]
  return out
}
const medianStageP95s = (reports: readonly MatchedArmPhaseReport[]) =>
  Object.fromEntries(
    [...new Set(reports.flatMap((r) => Object.keys(r.stageLatenciesMs)))]
      .toSorted()
      .map((k) => [k, medianNums(reports.map((r) => r.stageLatenciesMs[k]?.p95Ms))]),
  )
const medianPerUnit = (
  reports: readonly MatchedArmPhaseReport[],
  pick: (r: MatchedArmPhaseReport) => number | undefined,
) =>
  medianNums(
    reports.map((r) => {
      const v = pick(r)
      return v === undefined ? undefined : v / Math.max(r.completeness.eligibleUnits, 1)
    }),
  )

export const compareMatchedArmSeries = (i: {
  readonly scenario: MatchedWorkloadScenario
  readonly load: MatchedWorkloadLoad
  readonly phase: MatchedWorkloadPhase
  readonly basePhases: readonly MatchedArmPhaseReport[]
  readonly candidatePhases: readonly MatchedArmPhaseReport[]
  readonly tailFloor: number
}) => {
  const profile = SCENARIO_PROFILES[i.scenario]
  const baseRuns = i.basePhases.map((p) => p.metrics),
    candidateRuns = i.candidatePhases.map((p) => p.metrics)
  const comparePayload: ComparePayload = {
    scenario: scenarioKeyFor(i.scenario, i.load),
    phase: i.phase,
    baseRuns,
    candidateRuns,
    tailFloor: i.tailFloor,
  }
  const [baseMedianCpuMsPerUnit, candidateMedianCpuMsPerUnit, cpuRatio] = metricRatio(
    baseRuns.map((r) => r.cpuMsPerUnit),
    candidateRuns.map((r) => r.cpuMsPerUnit),
  )
  const [baseMedianPeakRssBytes, candidateMedianPeakRssBytes, rssRatio] = metricRatio(
    baseRuns.map((r) => r.peakRssBytes),
    candidateRuns.map((r) => r.peakRssBytes),
  )
  const [baseMedianWalBytesPerUnit, candidateMedianWalBytesPerUnit, walRatio] = metricRatio(
    baseRuns.map((r) => r.walBytesPerUnit),
    candidateRuns.map((r) => r.walBytesPerUnit),
  )
  const [baseMedianSqlPerUnit, candidateMedianSqlPerUnit, sqlRatio] = metricRatio(
    baseRuns.map((r) => r.sqlRoundTripsPerUnit),
    candidateRuns.map((r) => r.sqlRoundTripsPerUnit),
  )
  const [baseMedianJevPerUnit, candidateMedianJevPerUnit, jevRatio] = metricRatio(
    baseRuns.map((r) => r.jevCallsPerUnit),
    candidateRuns.map((r) => r.jevCallsPerUnit),
  )
  return {
    scenarioKey: comparePayload.scenario,
    scenario: i.scenario,
    load: i.load,
    phase: i.phase,
    measurementBoundary: profile.measurementBoundary,
    boundaryKind: profile.boundaryKind,
    comparePayload,
    comparison: comparePerformanceRuns(comparePayload) as PerformanceComparisonReport,
    resources: {
      baseMedianCpuMsPerUnit,
      candidateMedianCpuMsPerUnit,
      cpuRatio,
      baseMedianPeakRssBytes,
      candidateMedianPeakRssBytes,
      rssRatio,
      baseMedianWalBytesPerUnit,
      candidateMedianWalBytesPerUnit,
      walRatio,
      baseMedianSqlPerUnit,
      candidateMedianSqlPerUnit,
      sqlRatio,
      baseMedianJevPerUnit,
      candidateMedianJevPerUnit,
      jevRatio,
    },
    baseMedianP50Ms: medianNums(baseRuns.map((r) => r.latency.p50Ms)),
    candidateMedianP50Ms: medianNums(candidateRuns.map((r) => r.latency.p50Ms)),
    baseMedianTotalWallMs: medianOf(i.basePhases.map((p) => p.totalWallMs)),
    candidateMedianTotalWallMs: medianOf(i.candidatePhases.map((p) => p.totalWallMs)),
    baseMedianAchievedRatePerSec: medianOf(i.basePhases.map((p) => p.arrivalSchedule.achievedRatePerSec)),
    candidateMedianAchievedRatePerSec: medianOf(i.candidatePhases.map((p) => p.arrivalSchedule.achievedRatePerSec)),
    baseStageMediansP95Ms: medianStageP95s(i.basePhases),
    candidateStageMediansP95Ms: medianStageP95s(i.candidatePhases),
    baseCompleteness: sumCompleteness(i.basePhases),
    candidateCompleteness: sumCompleteness(i.candidatePhases),
    ...(i.scenario === 'fill-to-confirmation'
      ? {
          baseFillToReceiptMedianP95Ms: medianNums(
            i.basePhases.map((p) => p.fillBoundaries?.fillToReceiptLatency.p95Ms),
          ),
          candidateFillToReceiptMedianP95Ms: medianNums(
            i.candidatePhases.map((p) => p.fillBoundaries?.fillToReceiptLatency.p95Ms),
          ),
          baseFinalFillToConfirmationMedianP95Ms: medianNums(
            i.basePhases.map((p) => p.fillBoundaries?.finalFillToConfirmationLatency.p95Ms),
          ),
          candidateFinalFillToConfirmationMedianP95Ms: medianNums(
            i.candidatePhases.map((p) => p.fillBoundaries?.finalFillToConfirmationLatency.p95Ms),
          ),
          closeRecovery: {
            baseMedianPassesPerUnit: medianPerUnit(i.basePhases, (p) => p.closeRecovery?.totalControllerPasses),
            candidateMedianPassesPerUnit: medianPerUnit(
              i.candidatePhases,
              (p) => p.closeRecovery?.totalControllerPasses,
            ),
            baseMedianRefreshesPerUnit: medianPerUnit(
              i.basePhases,
              (p) => p.closeRecovery?.totalReconciliationRefreshes,
            ),
            candidateMedianRefreshesPerUnit: medianPerUnit(
              i.candidatePhases,
              (p) => p.closeRecovery?.totalReconciliationRefreshes,
            ),
            baseMedianPostMutationWaitsPerUnit: medianPerUnit(
              i.basePhases,
              (p) => p.closeRecovery?.totalPostMutationWaits,
            ),
            candidateMedianPostMutationWaitsPerUnit: medianPerUnit(
              i.candidatePhases,
              (p) => p.closeRecovery?.totalPostMutationWaits,
            ),
            baseMedianScheduledDelayMsPerUnit: medianPerUnit(
              i.basePhases,
              (p) => p.closeRecovery?.totalScheduledPostMutationDelayMs,
            ),
            candidateMedianScheduledDelayMsPerUnit: medianPerUnit(
              i.candidatePhases,
              (p) => p.closeRecovery?.totalScheduledPostMutationDelayMs,
            ),
          },
        }
      : {}),
  }
}
export type MatchedScenarioComparison = ReturnType<typeof compareMatchedArmSeries>

export const aggregateVerdict = (comparisons: readonly MatchedScenarioComparison[]): PerformanceComparisonVerdict =>
  comparisons.length === 0
    ? 'INCONCLUSIVE'
    : comparisons.some((c) => c.comparison.verdict === 'FAIL')
      ? 'FAIL'
      : comparisons.some((c) => c.comparison.verdict === 'INCONCLUSIVE')
        ? 'INCONCLUSIVE'
        : 'PASS'
