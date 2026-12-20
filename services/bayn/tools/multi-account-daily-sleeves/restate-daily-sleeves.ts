import * as restate from '@restatedev/restate-sdk'
import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '@/src/hash'
import { accountTradingDate, utcInstantFromEpochMillis } from '@/src/time'
import type { OrderRequest } from '@/tools/macro-canary-runner/alpaca'
import { Mode, TimeInForce } from '@/tools/macro-canary-runner/contract'
import type { PaperOpeningWindow } from '@/tools/macro-canary-runner/paper-rebalance'
import type { Snapshot } from '@/tools/macro-canary-runner/planner'
import {
  decodePaperExecutionBinding,
  makePaperExecutionBinding,
  PaperExecutionState,
  reconciledShortfalls,
  recoverPaperExecutionBinding,
  type PaperExecutionBinding,
  type PaperExecutionObservation,
} from '@/tools/multi-account-daily-sleeves/paper-execution-observation'
import { CanaryReceipt } from '@/tools/reports/scorecard/multi-horizon-scorecard-receipts'

import type { DailyReceipts, IntradayResult } from './paper-results'
import { learnReentries, reentryPolicy, type ReentryDay, type ReentryTrack } from './reentry'
import { learnPressure, pressurePolicy, type PressureResult, type PressureTrack } from './pressure'
import { learnV51Shadow, v51ShadowPolicy, type V51ShadowDay, type V51ShadowTrack } from './v51-shadow'
import { learnV52Shadow, v52ShadowPolicy, type V52ShadowDay, type V52ShadowTrack } from './v52-shadow'
import {
  buildDailyMetaAllocationPlan,
  learnMacroSwingGrowthShadow,
  macroSwingGrowthShadowPolicy,
  type DailyMetaAllocationSnapshot,
  type MacroSwingGrowthShadowReceipt,
  type MacroSwingGrowthShadowReport,
  type MacroSwingGrowthShadowTrack,
} from './macro-swing-growth-shadow'
import {
  learnV4Shadow,
  v4ShadowKey,
  v4ShadowPolicy,
  v4ShadowService,
  type V4ShadowDay,
  type V4ShadowSessionReceipt,
  type V4ShadowTrack,
} from './v4-shadow'
import { shadowKey, shadowService } from './intraday-shadow/runtime'

export const baynDailySleevesName = 'BaynDailySleeves'

const newYorkFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  weekday: 'short',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
})

interface NewYorkParts {
  readonly weekday: string
  readonly year: number
  readonly month: number
  readonly day: number
  readonly hour: number
  readonly minute: number
  readonly second: number
}

const readNewYorkParts = (epochMs: number): NewYorkParts => {
  const parts = newYorkFormatter.formatToParts(new Date(epochMs))
  const get = (type: Intl.DateTimeFormatPartTypes): string => parts.find((part) => part.type === type)?.value ?? ''
  return {
    weekday: get('weekday'),
    year: Number(get('year')),
    month: Number(get('month')),
    day: Number(get('day')),
    hour: Number(get('hour')),
    minute: Number(get('minute')),
    second: Number(get('second')),
  }
}

const newYorkWallClockToUtcMs = (year: number, month: number, day: number, hour: number, minute: number): number => {
  // Start with EST (UTC-5) and refine once against the actual America/New_York wall clock (handles EST/EDT DST).
  const targetWallUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0)
  let guess = targetWallUtc + 5 * 60 * 60_000
  for (let i = 0; i < 2; i++) {
    const observed = readNewYorkParts(guess)
    const observedWallUtc = Date.UTC(
      observed.year,
      observed.month - 1,
      observed.day,
      observed.hour,
      observed.minute,
      observed.second,
      0,
    )
    const delta = targetWallUtc - observedWallUtc
    if (delta === 0) break
    guess += delta
  }
  return guess
}

/**
 * Returns the next weekday (Mon-Fri) 20:20:00 America/New_York instant strictly after `nowMs`,
 * matching the post-SIP-embargo daily rebalance window across EST and EDT transitions.
 */
export const nextWeekdayEveningRunMs = (nowMs: number): { readonly scheduledFor: string; readonly delayMs: number } => {
  const current = readNewYorkParts(nowMs)
  for (let offsetDays = 0; offsetDays <= 7; offsetDays++) {
    const candidateDate = new Date(Date.UTC(current.year, current.month - 1, current.day + offsetDays, 12, 0, 0, 0))
    const utcMs = newYorkWallClockToUtcMs(
      candidateDate.getUTCFullYear(),
      candidateDate.getUTCMonth() + 1,
      candidateDate.getUTCDate(),
      20,
      20,
    )
    if (utcMs <= nowMs) continue
    const ny = readNewYorkParts(utcMs)
    if (ny.weekday === 'Sat' || ny.weekday === 'Sun') continue
    return {
      scheduledFor: new Date(utcMs).toISOString(),
      delayMs: Math.max(1_000, utcMs - nowMs),
    }
  }
  throw new Error('Failed to compute next weekday 20:20 America/New_York run instant')
}

export interface SubmissionJournalEntry {
  readonly planSha256: string
  readonly outcome: 'prepared' | 'dispatching' | 'acknowledged' | 'uncertain'
  readonly at: string
  readonly orderCount?: number
  readonly clientOrderId?: string
  readonly request?: OrderRequest
  readonly ack?: unknown
  readonly error?: string
}

export interface SleeveReceiptRecord {
  readonly ok: boolean
  readonly phase?:
    | 'planned'
    | 'submitting'
    | 'submitted'
    | 'filled'
    | 'incomplete'
    | 'unresolved'
    | 'completed'
    | 'idle'
    | 'failed'
  readonly ranAt: string
  readonly receipt?: unknown
  readonly journal?: readonly SubmissionJournalEntry[]
  readonly error?: string
  readonly execution?: PaperExecutionObservation
  readonly allocation?: {
    readonly reviewedAt: string
    readonly executionSession: string
    readonly planSha256: string
    readonly nextAction: 'resize-at-next-review'
    readonly unfilled: NonNullable<ReturnType<typeof reconciledShortfalls>>
    readonly outsideBand: readonly {
      readonly symbol: string
      readonly currentWeight: number | null
      readonly targetWeight: number
      readonly reviewedTargetWeight: number
    }[]
  }
}

export interface PaperExecutionRecord {
  readonly binding: PaperExecutionBinding
  readonly observation: PaperExecutionObservation | null
  readonly lastObservationIndex: number
  readonly final: boolean
}

interface ObservePaperInput {
  readonly sleeve: 'canary' | 'v3'
  readonly planSha256: string
  readonly observationIndex: number
}

export type PlannedSleeveResult =
  | {
      readonly ok: true
      readonly ranAt: string
      readonly receipt: unknown
      readonly planSha256: string
      readonly blocked: string | null
      readonly orders: readonly OrderRequest[]
      readonly snapshot: Snapshot
      readonly window: PaperOpeningWindow
    }
  | {
      readonly ok: false
      readonly ranAt: string
      readonly error: string
    }

export type VerifiedWindowResult =
  | { readonly ok: true; readonly dispatchDeadline: number }
  | { readonly ok: false; readonly error: string }

export type SubmittedOrderResult =
  | { readonly ok: true; readonly ack: unknown }
  | { readonly ok: false; readonly error: string }

export interface ScorecardRecord {
  readonly ok: boolean
  readonly ranAt: string
  readonly scorecard?: unknown
  readonly intraday?: IntradayResult
  readonly reentryDay?: ReentryDay | null
  readonly pressureDay?: PressureResult | null
  readonly v51ShadowDay?: V51ShadowDay | null
  readonly v52ShadowDay?: V52ShadowDay | null
  readonly v4ShadowDay?: V4ShadowDay | null
  readonly error?: string
}

export interface DailySleevesStatus {
  readonly nextScheduledFor: string | null
  readonly lastRunAt: string | null
  readonly latestCore: SleeveReceiptRecord | null
  readonly latestCanary: SleeveReceiptRecord | null
  readonly latestV3: SleeveReceiptRecord | null
  readonly latestScorecard: ScorecardRecord | null
  readonly scorecardRefresh: ScorecardRefresh | null
  readonly reentry: ReentryStatus | null
  readonly pressure: PressureStatus | null
  readonly v51Shadow: V51ShadowStatus | null
  readonly v52Shadow: V52ShadowStatus | null
  readonly v4Shadow: V4ShadowStatus | null
  readonly latestCanaryExecution: PaperExecutionRecord | null
  readonly latestV3Execution: PaperExecutionRecord | null
  readonly latestSwingGrowth?: SleeveReceiptRecord | null
  readonly swingGrowthShadow?: MacroSwingGrowthShadowReport | null
  readonly dailyMetaPlan?: DailyMetaAllocationSnapshot | null
}

export interface RunSessionInput {
  readonly bootstrapEmptyBook?: boolean
}

export interface RunScheduledInput {
  readonly scheduledFor: string
}

type OpeningSleeve = 'canary' | 'v3'
type OpeningPlan = Extract<PlannedSleeveResult, { readonly ok: true }>

interface RunOpeningInput {
  readonly sleeve: OpeningSleeve
  readonly executionDate: string
  readonly planSha256: string
}

const openingInputSerde = restate.serde.json.schema<RunOpeningInput>({
  type: 'object',
  properties: { sleeve: { enum: ['canary', 'v3'] }, executionDate: { type: 'string' }, planSha256: { type: 'string' } },
  required: ['sleeve', 'executionDate', 'planSha256'],
  additionalProperties: false,
})

export interface PaperSleeveRuntimeOps {
  readonly plan: (bootstrapEmptyBook: boolean, signal: AbortSignal) => Promise<PlannedSleeveResult>
  readonly verifyWindow: (
    planned: Extract<PlannedSleeveResult, { readonly ok: true }>,
    signal: AbortSignal,
  ) => Promise<VerifiedWindowResult>
  readonly submitOrder: (
    request: OrderRequest,
    dispatchDeadline: number,
    signal: AbortSignal,
  ) => Promise<SubmittedOrderResult>
  readonly observeExecution: (binding: PaperExecutionBinding, signal: AbortSignal) => Promise<PaperExecutionObservation>
}

export interface DailySleevesRuntime {
  readonly sourceRevision: string
  readonly runCore: (signal: AbortSignal) => Promise<SleeveReceiptRecord>
  readonly runSwingGrowth?: (signal: AbortSignal) => Promise<SleeveReceiptRecord>
  readonly canary: PaperSleeveRuntimeOps
  readonly v3: PaperSleeveRuntimeOps
  readonly runScorecard: (receipts: DailyReceipts, signal: AbortSignal) => Promise<ScorecardRecord>
}

const receiptSession = (receipt: unknown): string | null => {
  if (receipt === null || typeof receipt !== 'object') return null
  const value = (receipt as Record<string, unknown>)['executionSession']
  return typeof value === 'string' && value.length > 0 ? value : null
}

const receiptBlocked = (receipt: unknown): string | null | undefined => {
  if (receipt === null || typeof receipt !== 'object') return undefined
  const plan = (receipt as Record<string, unknown>)['plan']
  if (plan === null || typeof plan !== 'object') return undefined
  const blocked = (plan as Record<string, unknown>)['blocked']
  return blocked === null || typeof blocked === 'string' ? blocked : undefined
}

const shouldPreserveCleanCoreBaseline = (prior: SleeveReceiptRecord | null, next: SleeveReceiptRecord): boolean => {
  if (prior === null || !prior.ok || prior.receipt === undefined) return false
  if (!next.ok || next.receipt === undefined) return true
  const priorSession = receiptSession(prior.receipt)
  const nextSession = receiptSession(next.receipt)
  return (
    priorSession !== null &&
    priorSession === nextSession &&
    receiptBlocked(prior.receipt) === null &&
    receiptBlocked(next.receipt) !== null
  )
}

const mergeFailedSleeveRecord = (prior: SleeveReceiptRecord | null, next: SleeveReceiptRecord): SleeveReceiptRecord => {
  if (
    prior !== null &&
    prior.ok &&
    prior.receipt !== undefined &&
    receiptSession(prior.receipt) !== null &&
    receiptSession(prior.receipt) === receiptSession(next.receipt)
  ) {
    const mergedJournal = [...(prior.journal ?? []), ...(next.journal ?? [])]
    return {
      ok: true,
      phase: prior.phase ?? 'completed',
      ranAt: prior.ranAt,
      receipt: prior.receipt,
      ...(mergedJournal.length > 0 ? { journal: mergedJournal } : {}),
      ...(next.error === undefined ? {} : { error: next.error }),
    }
  }
  return next
}

const stateKeys = {
  latestCore: 'latestCore',
  latestCanary: 'latestCanary',
  latestV3: 'latestV3',
  latestSwingGrowth: 'latestSwingGrowth',
  latestSwingGrowthShadow: 'latestSwingGrowthShadow',
  latestDailyMetaPlan: 'latestDailyMetaPlan',
  latestScorecard: 'latestScorecard',
  scorecardRefresh: 'scorecardRefresh',
  nextScheduledFor: 'nextScheduledFor',
  lastRunAt: 'lastRunAt',
  lastScheduledRun: 'lastScheduledRun',
  latestCanaryExecution: 'latestCanaryExecution',
  latestV3Execution: 'latestV3Execution',
} as const

const paperExecutionKey = (sleeve: 'canary' | 'v3', planSha256: string) => `paperExecution:${sleeve}:${planSha256}`
const latestExecutionKey = (sleeve: 'canary' | 'v3') =>
  sleeve === 'canary' ? stateKeys.latestCanaryExecution : stateKeys.latestV3Execution
const latestReceiptKey = (sleeve: 'canary' | 'v3') =>
  sleeve === 'canary' ? stateKeys.latestCanary : stateKeys.latestV3
const receiptPlanSha256 = (receipt: unknown): string | null => {
  if (receipt === null || typeof receipt !== 'object') return null
  const value = (receipt as Record<string, unknown>)['planSha256']
  return typeof value === 'string' ? value : null
}

const observeInputSerde = restate.serde.json.schema<ObservePaperInput>({
  type: 'object',
  properties: {
    sleeve: { type: 'string', enum: ['canary', 'v3'] },
    planSha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
    observationIndex: { type: 'integer', minimum: 0, maximum: 2 },
  },
  required: ['sleeve', 'planSha256', 'observationIndex'],
  additionalProperties: false,
})

const paperExecutionInputSerde = restate.serde.json.schema<Pick<ObservePaperInput, 'sleeve' | 'planSha256'>>({
  type: 'object',
  properties: {
    sleeve: { type: 'string', enum: ['canary', 'v3'] },
    planSha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
  },
  required: ['sleeve', 'planSha256'],
  additionalProperties: false,
})

const sendPaperObservation = async (
  ctx: restate.ObjectContext,
  sleeve: 'canary' | 'v3',
  binding: PaperExecutionBinding,
  observationIndex: number,
) => {
  const at = binding.observationTimes[observationIndex]
  if (at === undefined) return
  ctx.genericSend({
    service: baynDailySleevesName,
    method: 'observePaper',
    key: ctx.key,
    parameter: { sleeve, planSha256: binding.planSha256, observationIndex } satisfies ObservePaperInput,
    inputSerde: observeInputSerde,
    delay: Math.max(1_000, Date.parse(at) - (await ctx.date.now())),
    idempotencyKey: `paper-observation-${ctx.key}-${sleeve}-${binding.planSha256}-${observationIndex}`,
  })
}

const armPaperObservations = async (
  ctx: restate.ObjectContext,
  sleeve: 'canary' | 'v3',
  binding: PaperExecutionBinding,
) => {
  const key = paperExecutionKey(sleeve, binding.planSha256)
  const prior = await ctx.get<PaperExecutionRecord>(key)
  if (prior !== null) return
  const record: PaperExecutionRecord = { binding, observation: null, lastObservationIndex: -1, final: false }
  ctx.set(key, record)
  ctx.set(latestExecutionKey(sleeve), record)
  await sendPaperObservation(ctx, sleeve, binding, 0)
}

const restorePaperObservations = async (ctx: restate.ObjectContext) => {
  for (const sleeve of ['canary', 'v3'] as const) {
    if (ctx.key !== dailyOwner && ctx.key !== openingStateKeys[sleeve].owner) continue
    const opening = ctx.key === dailyOwner ? null : await ctx.get<OpeningReceipt>(openingReceiptKey)
    const prior =
      ctx.key === dailyOwner ? await ctx.get<SleeveReceiptRecord>(latestReceiptKey(sleeve)) : opening?.record
    if (prior?.journal?.some(({ outcome }) => outcome === 'dispatching') !== true) continue
    const binding = recoverPaperExecutionBinding(prior.receipt)
    if (
      binding === null ||
      (opening !== null &&
        (opening.planSha256 !== binding.planSha256 || opening.executionDate !== binding.executionSession))
    )
      continue
    await armPaperObservations(ctx, sleeve, binding)
  }
}

const paperReceiptStatus = (record: SleeveReceiptRecord | null): SleeveReceiptRecord | null => {
  if (
    record?.phase !== 'completed' ||
    record.execution !== undefined ||
    record.journal?.some(({ outcome }) => outcome === 'dispatching') !== true
  )
    return record
  return { ...record, ok: false, phase: 'submitted' }
}

const openingStateKeys = {
  canary: { latest: stateKeys.latestCanary, plan: 'canaryOpeningPlan', owner: 'macro-canary' },
  v3: { latest: stateKeys.latestV3, plan: 'v3OpeningPlan', owner: 'macro-core' },
} as const
const dailyOwner = 'daily'
const openingReceiptKey = 'openingReceipt'

interface OpeningReceipt {
  readonly executionDate: string
  readonly planSha256: string
  readonly record: SleeveReceiptRecord
}

const requestOpening = (planned: OpeningPlan, sleeve: OpeningSleeve): RunOpeningInput => ({
  sleeve,
  executionDate: planned.window.executionDate,
  planSha256: planned.planSha256,
})

const currentSleeveReceipt = async (
  ctx: restate.ObjectSharedContext,
  sleeve: OpeningSleeve,
): Promise<SleeveReceiptRecord | null> => {
  const { latest, plan, owner } = openingStateKeys[sleeve]
  const record = await ctx.get<SleeveReceiptRecord>(latest)
  const planned = await ctx.get<OpeningPlan>(plan)
  if (
    record === null ||
    planned === null ||
    receiptSession(record.receipt) !== planned.window.executionDate ||
    receiptPlanSha256(record.receipt) !== planned.planSha256
  )
    return record
  const opening = await ctx.genericCall<RunOpeningInput, SleeveReceiptRecord | null>({
    service: baynDailySleevesName,
    method: 'openingReceipt',
    key: owner,
    parameter: requestOpening(planned, sleeve),
    inputSerde: openingInputSerde,
    outputSerde: restate.serde.json.schema<SleeveReceiptRecord | null>({ type: ['object', 'null'] }),
  })
  if (opening === null) return record
  return record.error === undefined ? opening : { ...opening, error: record.error }
}

const paperExecutionForPlan = async (
  ctx: restate.ObjectSharedContext,
  sleeve: OpeningSleeve,
  planSha256: string,
): Promise<PaperExecutionRecord | null> => {
  const local = await ctx.get<PaperExecutionRecord>(paperExecutionKey(sleeve, planSha256))
  if (local !== null) return local
  if (ctx.key !== dailyOwner) return null
  return ctx.genericCall<Pick<ObservePaperInput, 'sleeve' | 'planSha256'>, PaperExecutionRecord | null>({
    service: baynDailySleevesName,
    method: 'paperExecution',
    key: openingStateKeys[sleeve].owner,
    parameter: { sleeve, planSha256 },
    inputSerde: paperExecutionInputSerde,
    outputSerde: restate.serde.json.schema<PaperExecutionRecord | null>({ type: ['object', 'null'] }),
  })
}

const currentPaperExecution = async (ctx: restate.ObjectSharedContext, sleeve: OpeningSleeve) => {
  const receipt = await ctx.get<SleeveReceiptRecord>(latestReceiptKey(sleeve))
  const planSha256 = receiptPlanSha256(receipt?.receipt)
  return planSha256 === null ? null : paperExecutionForPlan(ctx, sleeve, planSha256)
}

const verifiedCanary = (value: unknown): value is CanaryReceipt => {
  if (!Schema.is(CanaryReceipt)(value)) return false
  const { mode, timestamp: _timestamp, planSha256, ...material } = value
  const digest = canonicalHashV1Result(material)
  return (
    mode === Mode.PaperSubmit &&
    value.tif === TimeInForce.ImmediateOrCancel &&
    Result.isSuccess(digest) &&
    digest.success === planSha256
  )
}

const canaryAllocation = async (
  ctx: restate.ObjectSharedContext,
  record: SleeveReceiptRecord,
): Promise<SleeveReceiptRecord> => {
  const current = record.receipt
  if (record.phase !== 'idle') return record
  const unresolved: SleeveReceiptRecord = {
    ...record,
    ok: false,
    phase: 'unresolved',
    error: 'O1 execution does not reconcile to the current book',
  }
  if (!verifiedCanary(current)) return unresolved
  if (current.signals.reviewDue || current.plan.blocked !== null) return record
  const outsideBand = current.plan.sizing.filter(({ managed, outsideBand }) => managed && outsideBand)
  if (outsideBand.length === 0) return record
  const reviewed = await ctx.get<OpeningPlan>(openingStateKeys.canary.plan)
  if (reviewed === null) return record
  const source = reviewed.receipt
  if (
    !verifiedCanary(source) ||
    source.reconciliation.account.id !== current.reconciliation.account.id ||
    source.planSha256 !== reviewed.planSha256
  )
    return unresolved
  if (
    !source.signals.reviewDue ||
    source.signalSession !== current.signals.reviewedAt ||
    source.executionSession > current.signalSession
  )
    return record
  const execution = await paperExecutionForPlan(ctx, 'canary', source.planSha256)
  const observation = execution?.observation
  if (
    execution?.final !== true ||
    observation == null ||
    observation.planSha256 !== source.planSha256 ||
    observation.executionSession !== source.executionSession ||
    observation.accountId !== current.reconciliation.account.id ||
    observation.outstandingOrders !== 0
  )
    return unresolved
  const binding = recoverPaperExecutionBinding(source)
  const unfilled = binding === null ? null : reconciledShortfalls(binding, observation.orders, current.reconciliation)
  if (unfilled === null) return unresolved
  if (unfilled.length === 0) return observation.state === PaperExecutionState.Filled ? record : unresolved
  if (observation.state !== PaperExecutionState.Incomplete) return unresolved
  if (!unfilled.some(({ symbol }) => outsideBand.some((row) => row.symbol === symbol))) return record
  const drift = []
  for (const { symbol, currentWeight, targetWeight } of outsideBand) {
    const reviewedRow = source.plan.sizing.find((row) => row.symbol === symbol)
    if (reviewedRow === undefined) return unresolved
    drift.push({ symbol, currentWeight, targetWeight, reviewedTargetWeight: reviewedRow.targetWeight })
  }
  return {
    ...record,
    ok: false,
    phase: 'incomplete',
    allocation: {
      reviewedAt: current.signals.reviewedAt,
      executionSession: observation.executionSession,
      planSha256: observation.planSha256,
      nextAction: 'resize-at-next-review',
      unfilled,
      outsideBand: drift,
    },
  }
}

const stagePaperOpening = async (
  ctx: restate.ObjectContext,
  sleeve: OpeningSleeve,
  ops: PaperSleeveRuntimeOps,
  bootstrapEmptyBook: boolean,
  signal: AbortSignal,
): Promise<SleeveReceiptRecord> => {
  const { latest: stateKey, plan: planKey, owner } = openingStateKeys[sleeve]
  const prior = await currentSleeveReceipt(ctx, sleeve)
  const planned = await ctx.run(`plan-${sleeve}`, () => ops.plan(bootstrapEmptyBook, signal), {
    maxRetryAttempts: 1,
  })
  // The broker may have accepted a dispatch before its history becomes visible to another invocation.
  if (
    prior !== null &&
    (prior.phase === 'planned' || prior.journal?.some(({ outcome }) => outcome === 'dispatching') === true)
  ) {
    if (!planned.ok) {
      const failed: SleeveReceiptRecord = {
        ...prior,
        ok: false,
        phase: prior.phase === 'planned' ? 'planned' : 'failed',
        error: planned.error,
      }
      ctx.set(stateKey, failed)
      return failed
    }
    const priorSession = receiptSession(prior.receipt)
    if (priorSession === null || priorSession >= planned.window.executionDate) return prior
  }
  if (!planned.ok) {
    const failed = mergeFailedSleeveRecord(prior, {
      ok: false,
      phase: 'failed',
      ranAt: planned.ranAt,
      error: planned.error,
    })
    ctx.set(stateKey, failed)
    return failed
  }

  // Persist the canonical plan receipt in Restate state before any verification or broker mutation.
  if (planned.blocked !== null) {
    const blockedRecord = mergeFailedSleeveRecord(prior, {
      ok: false,
      phase: 'failed',
      ranAt: planned.ranAt,
      receipt: planned.receipt,
      error: planned.blocked,
    })
    ctx.set(stateKey, blockedRecord)
    return blockedRecord
  }
  if (planned.orders.length === 0) {
    const idleRecord: SleeveReceiptRecord = {
      ok: true,
      phase: 'idle',
      ranAt: planned.ranAt,
      receipt: planned.receipt,
    }
    ctx.set(stateKey, idleRecord)
    return sleeve === 'canary' ? canaryAllocation(ctx, idleRecord) : idleRecord
  }

  const record: SleeveReceiptRecord = {
    ok: false,
    phase: 'planned',
    ranAt: planned.ranAt,
    receipt: planned.receipt,
  }
  const delay = Date.parse(planned.window.executionOpenAt) + 2_000 - (await ctx.date.now())
  if (!Number.isSafeInteger(delay) || delay <= 0) {
    const failed: SleeveReceiptRecord = {
      ...record,
      phase: 'failed',
      error: 'Opening plan no longer has a future dispatch',
    }
    ctx.set(stateKey, failed)
    return failed
  }
  ctx.set(planKey, planned)
  ctx.set(stateKey, record)
  ctx.genericSend({
    service: baynDailySleevesName,
    method: 'runOpening',
    key: owner,
    parameter: requestOpening(planned, sleeve),
    inputSerde: openingInputSerde,
    delay,
    idempotencyKey: `daily-sleeves-opening-${sleeve}-${planned.window.executionDate}`,
  })
  return record
}

const dispatchPaperOpening = async (
  ctx: restate.ObjectContext,
  input: RunOpeningInput,
  ops: PaperSleeveRuntimeOps,
): Promise<SleeveReceiptRecord | null> => {
  const { sleeve, executionDate, planSha256 } = input
  const prior = await ctx.get<OpeningReceipt>(openingReceiptKey)
  if (prior !== null && prior.executionDate >= executionDate) return null
  const planned = await ctx.genericCall<RunOpeningInput, OpeningPlan | null>({
    service: baynDailySleevesName,
    method: 'openingPlan',
    key: dailyOwner,
    parameter: input,
    inputSerde: openingInputSerde,
    outputSerde: restate.serde.json.schema<OpeningPlan | null>({ type: ['object', 'null'] }),
  })
  if (planned === null || (await ctx.date.now()) < Date.parse(planned.window.executionOpenAt)) return null

  const retain = (record: SleeveReceiptRecord) => ctx.set(openingReceiptKey, { executionDate, planSha256, record })
  const binding = makePaperExecutionBinding(planned)
  if (binding === null) {
    const failed: SleeveReceiptRecord = {
      ok: false,
      phase: 'failed',
      ranAt: planned.ranAt,
      receipt: planned.receipt,
      error: 'Cannot bind paper execution observation to the verified account, plan and calendar',
    }
    retain(failed)
    return failed
  }
  retain({ ok: false, phase: 'submitting', ranAt: planned.ranAt, receipt: planned.receipt })
  const journal: SubmissionJournalEntry[] = []
  const signal = ctx.request().attemptCompletedSignal

  const verified = await ctx.run(`verify-${sleeve}-window`, () => ops.verifyWindow(planned, signal), {
    maxRetryAttempts: 0,
  })
  if (!verified.ok) {
    const failed: SleeveReceiptRecord = {
      ok: false,
      phase: 'failed',
      ranAt: planned.ranAt,
      receipt: planned.receipt,
      journal,
      error: verified.error,
    }
    retain(failed)
    return failed
  }

  journal.push({
    planSha256: planned.planSha256,
    outcome: 'prepared',
    at: new Date(await ctx.date.now()).toISOString(),
    orderCount: planned.orders.length,
  })
  // The opening owner retains and observes its exact dispatch, including uncertain submissions.
  await armPaperObservations(ctx, sleeve, binding)
  retain({
    ok: false,
    phase: 'submitting',
    ranAt: planned.ranAt,
    receipt: planned.receipt,
    journal: [...journal],
  } satisfies SleeveReceiptRecord)

  for (const request of planned.orders) {
    const dispatchAt = await ctx.date.now()
    if (dispatchAt >= verified.dispatchDeadline) {
      const failed: SleeveReceiptRecord = {
        ok: false,
        phase: 'failed',
        ranAt: planned.ranAt,
        receipt: planned.receipt,
        journal: [...journal],
        error: 'Opening window elapsed before the remaining orders could be sent',
      }
      retain(failed)
      return failed
    }
    // Commit the dispatching intent durably in Restate state before sending the broker POST.
    journal.push({
      planSha256: planned.planSha256,
      outcome: 'dispatching',
      at: new Date(dispatchAt).toISOString(),
      clientOrderId: request.client_order_id,
      request,
    })
    retain({
      ok: false,
      phase: 'submitting',
      ranAt: planned.ranAt,
      receipt: planned.receipt,
      journal: [...journal],
    } satisfies SleeveReceiptRecord)

    // maxRetryAttempts: 0 prevents blind broker retries after an uncertain paper order submission.
    const submitted = await ctx.run(
      `submit-${sleeve}-${request.client_order_id}`,
      () => ops.submitOrder(request, verified.dispatchDeadline, signal),
      { maxRetryAttempts: 0 },
    )
    if (!submitted.ok) {
      journal.push({
        planSha256: planned.planSha256,
        outcome: 'uncertain',
        at: new Date(await ctx.date.now()).toISOString(),
        clientOrderId: request.client_order_id,
        error: submitted.error,
      })
      const uncertainRecord: SleeveReceiptRecord = {
        ok: false,
        phase: 'failed',
        ranAt: planned.ranAt,
        receipt: planned.receipt,
        journal: [...journal],
        error: submitted.error,
      }
      retain(uncertainRecord)
      return uncertainRecord
    }

    journal.push({
      planSha256: planned.planSha256,
      outcome: 'acknowledged',
      at: new Date(await ctx.date.now()).toISOString(),
      clientOrderId: request.client_order_id,
      ack: submitted.ack,
    })
    retain({
      ok: false,
      phase: 'submitting',
      ranAt: planned.ranAt,
      receipt: planned.receipt,
      journal: [...journal],
    } satisfies SleeveReceiptRecord)
  }

  const completed: SleeveReceiptRecord = {
    ok: false,
    phase: 'submitted',
    ranAt: planned.ranAt,
    receipt: planned.receipt,
    journal: [...journal],
  }
  retain(completed)
  return completed
}

interface ScorecardRefresh {
  readonly scheduledFor: string
  readonly lastRunAt: string
  readonly dueAt: string
  readonly completedAt: string | null
  readonly error: string | null
}

const v4SessionInputSerde = restate.serde.json.schema<{ session: string }>({
  type: 'object',
  additionalProperties: false,
  required: ['session'],
  properties: { session: { type: 'string', pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' } },
})

const v4ReceiptOutputSerde = restate.serde.json.schema<V4ShadowSessionReceipt | null>({
  type: ['object', 'null'],
})

const readV4ShadowReceipt = async (
  ctx: restate.ObjectContext,
  sessionDate: string,
): Promise<V4ShadowSessionReceipt | null> => {
  if (typeof ctx.genericCall !== 'function') return null
  try {
    return await ctx.genericCall<{ session: string }, V4ShadowSessionReceipt | null>({
      service: v4ShadowService,
      method: 'dayReceipt',
      key: v4ShadowKey,
      parameter: { session: sessionDate },
      inputSerde: v4SessionInputSerde,
      outputSerde: v4ReceiptOutputSerde,
    })
  } catch {
    return null
  }
}

const scorecardReceipts = (
  sessionDate: string,
  core: SleeveReceiptRecord | null,
  canary: SleeveReceiptRecord | null,
  v3: SleeveReceiptRecord | null,
  v4Shadow: V4ShadowSessionReceipt | null = null,
): DailyReceipts => ({
  sessionDate,
  ...(core?.receipt === undefined ? {} : { core: core.receipt }),
  ...(canary?.receipt === undefined ? {} : { canary: canary.receipt }),
  ...(v3?.receipt === undefined ? {} : { v3: v3.receipt }),
  ...(v4Shadow === null ? {} : { v4Shadow }),
})

const storeScorecard = (ctx: restate.ObjectContext, sessionDate: string, record: ScorecardRecord) => {
  ctx.set(stateKeys.latestScorecard, record)
  if (record.ok && record.intraday?.date === sessionDate) ctx.set('intraday:' + sessionDate, record.intraday)
}

const swingGrowthShadowKey = 'swingGrowthShadow:' + macroSwingGrowthShadowPolicy.hash

const extractEquityCents = (record: SleeveReceiptRecord | null): number | null => {
  const receipt = record?.receipt
  if (receipt === null || typeof receipt !== 'object') return null
  const plan = (receipt as Record<string, unknown>)['plan']
  if (plan === null || typeof plan !== 'object') return null
  const equityCents = (plan as Record<string, unknown>)['equityCents']
  return typeof equityCents === 'number' && Number.isFinite(equityCents) ? equityCents : null
}

const isSwingGrowthShadowReceipt = (value: unknown): value is MacroSwingGrowthShadowReceipt =>
  value !== null &&
  typeof value === 'object' &&
  (value as Record<string, unknown>)['schemaVersion'] === 'bayn.macro-swing-growth-shadow-receipt.v1'

const settleSwingGrowthShadow = async (
  ctx: restate.ObjectContext,
  record: SleeveReceiptRecord,
  frozenAt: string,
  revision: string,
): Promise<MacroSwingGrowthShadowReport | null> => {
  if (!record.ok || !isSwingGrowthShadowReceipt(record.receipt)) return null
  const prior = await ctx.get<MacroSwingGrowthShadowTrack>(swingGrowthShadowKey)
  const result = learnMacroSwingGrowthShadow(prior, record.receipt, frozenAt, revision)
  if (result === null) return null
  ctx.set(swingGrowthShadowKey, result.track)
  ctx.set(stateKeys.latestSwingGrowthShadow, result.report)
  ctx.set(swingGrowthShadowKey + ':' + result.report.session, result.report)
  return result.report
}

const executeDailySession = async (
  ctx: restate.ObjectContext,
  runtime: DailySleevesRuntime,
  bootstrapEmptyBook: boolean,
  sessionDate: string,
) => {
  const signal = ctx.request().attemptCompletedSignal
  const priorCore = (await ctx.get<SleeveReceiptRecord>(stateKeys.latestCore)) ?? null
  const coreAttempt = await ctx.run('macro-core-shadow', () => runtime.runCore(signal), { maxRetryAttempts: 1 })
  const latestCore = shouldPreserveCleanCoreBaseline(priorCore, coreAttempt) ? (priorCore ?? coreAttempt) : coreAttempt
  ctx.set(stateKeys.latestCore, latestCore)

  const latestCanary = await stagePaperOpening(ctx, 'canary', runtime.canary, bootstrapEmptyBook, signal)
  const latestV3 = await stagePaperOpening(ctx, 'v3', runtime.v3, bootstrapEmptyBook, signal)
  const v4ShadowReceipt = await readV4ShadowReceipt(ctx, sessionDate)

  const nowIso = new Date(await ctx.date.now()).toISOString()
  let latestSwingGrowth: SleeveReceiptRecord | null = null
  let swingGrowthReport: MacroSwingGrowthShadowReport | null =
    (await ctx.get<MacroSwingGrowthShadowReport>(stateKeys.latestSwingGrowthShadow)) ?? null
  if (runtime.runSwingGrowth !== undefined) {
    latestSwingGrowth = await ctx.run('macro-swing-growth-shadow', () => runtime.runSwingGrowth!(signal), {
      maxRetryAttempts: 1,
    })
    ctx.set(stateKeys.latestSwingGrowth, latestSwingGrowth)
    const settled = await settleSwingGrowthShadow(ctx, latestSwingGrowth, nowIso, runtime.sourceRevision)
    if (settled !== null) swingGrowthReport = settled
  }

  const priorMetaPlan = await ctx.get<DailyMetaAllocationSnapshot>(stateKeys.latestDailyMetaPlan)
  const priorPeakMicros =
    priorMetaPlan !== null && /^\d+$/.test(priorMetaPlan.portfolioPeakMicros)
      ? BigInt(priorMetaPlan.portfolioPeakMicros)
      : undefined
  const dailyMetaPlan = buildDailyMetaAllocationPlan({
    sessionDate,
    computedAt: nowIso,
    macroV3EquityCents: extractEquityCents(latestV3),
    macroCanaryEquityCents: extractEquityCents(latestCanary),
    swingGrowthReport,
    priorPeakMicros,
  })
  if (dailyMetaPlan !== null) ctx.set(stateKeys.latestDailyMetaPlan, dailyMetaPlan)

  const latestScorecard = await ctx.run(
    'daily-scorecard',
    () =>
      runtime.runScorecard(scorecardReceipts(sessionDate, latestCore, latestCanary, latestV3, v4ShadowReceipt), signal),
    { maxRetryAttempts: 1 },
  )
  storeScorecard(ctx, sessionDate, latestScorecard)

  const lastRunAt = new Date(await ctx.date.now()).toISOString()
  ctx.set(stateKeys.lastRunAt, lastRunAt)
  return {
    lastRunAt,
    core: latestCore,
    canary: latestCanary,
    v3: latestV3,
    ...(latestSwingGrowth === null ? {} : { swingGrowth: latestSwingGrowth }),
    ...(dailyMetaPlan === null ? {} : { dailyMetaPlan }),
    scorecard: latestScorecard,
  }
}

const scheduledInputSerde = restate.serde.json.schema<RunScheduledInput>({
  type: 'object',
  properties: {
    scheduledFor: { type: 'string' },
  },
  required: ['scheduledFor'],
  additionalProperties: false,
})

const hourMs = 60 * 60_000
const refreshWindow = (start: number) => ({
  retry: start + 10.5 * hourMs,
  weekend: readNewYorkParts(start).weekday === 'Fri' ? start + 12 * hourMs : null,
  cutoff: Date.parse(nextWeekdayEveningRunMs(start).scheduledFor) - 13 * hourMs,
})

const sendScorecardRefresh = (ctx: restate.ObjectContext, refresh: ScorecardRefresh, now: number) => {
  ctx.set(stateKeys.scorecardRefresh, refresh)
  ctx.genericSend({
    service: baynDailySleevesName,
    method: 'refreshScorecard',
    key: ctx.key,
    parameter: { scheduledFor: refresh.dueAt } satisfies RunScheduledInput,
    inputSerde: scheduledInputSerde,
    delay: Math.max(1000, Date.parse(refresh.dueAt) - now),
    idempotencyKey: `refresh-scorecard-${ctx.key}-${refresh.dueAt}`,
  })
}

const armScorecardRefresh = async (ctx: restate.ObjectContext) => {
  const scheduledFor = await ctx.get<string>(stateKeys.lastScheduledRun)
  if (scheduledFor === null) return
  const start = Date.parse(scheduledFor)
  if (!Number.isFinite(start) || nextWeekdayEveningRunMs(start - 1).scheduledFor !== scheduledFor) return
  const now = await ctx.date.now()
  const lastRunAt = await ctx.get<string>(stateKeys.lastRunAt)
  if (lastRunAt === null || !(start <= Date.parse(lastRunAt) && Date.parse(lastRunAt) <= now)) return
  const prior = await ctx.get<ScorecardRefresh>(stateKeys.scorecardRefresh)
  if (prior?.scheduledFor === scheduledFor) {
    const { retry, weekend, cutoff } = refreshWindow(start)
    if (
      weekend !== null &&
      now < cutoff &&
      prior.lastRunAt === lastRunAt &&
      prior.completedAt !== null &&
      prior.error !== null &&
      Date.parse(prior.dueAt) === retry
    ) {
      sendScorecardRefresh(ctx, { ...prior, dueAt: new Date(weekend).toISOString(), completedAt: null }, now)
    }
    return
  }
  if (now >= start + 11 * hourMs) return
  const dueAt = new Date(start + 9 * hourMs).toISOString()
  sendScorecardRefresh(ctx, { scheduledFor, lastRunAt, dueAt, completedAt: null, error: null }, now)
}

const refreshFailure = (record: ScorecardRecord, sessionDate: string) => {
  if (!record.ok || record.intraday?.date !== sessionDate) return record.error ?? 'Missing or misdated intraday result'
  const { evidence, overnightCash, netRealizedMicros } = record.intraday
  if (evidence.pendingFees > 0) return 'Cash fees are still pending'
  if (overnightCash === null) return 'Missing fresh overnight broker cash'
  if (
    !evidence.eodEvidence ||
    evidence.reconciliationExact !== true ||
    !record.intraday.flatToFlat ||
    evidence.unresolvedOrders !== 0 ||
    evidence.unresolvedFills !== 0 ||
    evidence.unverifiedDecisions !== 0 ||
    evidence.missingFillEvents !== 0 ||
    evidence.openingEquityMicros === null ||
    netRealizedMicros === null
  )
    return 'Incomplete intraday ledger'
  return BigInt(evidence.openingEquityMicros) + BigInt(netRealizedMicros) === BigInt(overnightCash.cashMicros)
    ? null
    : 'Overnight broker cash does not match intraday net'
}

type PressureStatus =
  | NonNullable<ReturnType<typeof learnPressure>>['report']
  | { mode: 'shadow'; session: string; blocked: string }
const pressureKey = 'pressure:' + pressurePolicy.hash
const settlePressure = async (
  ctx: restate.ObjectContext,
  record: ScorecardRecord,
  session: string,
  frozenAt: string,
  revision: string,
) => {
  const day = record.pressureDay
  const result =
    day != null && 'open' in day && day.open.slice(0, 10) === session
      ? learnPressure(await ctx.get<PressureTrack>(pressureKey), day, frozenAt, revision)
      : null
  if (result !== null) ctx.set(pressureKey, result.track)
  const status: PressureStatus = result?.report ?? {
    mode: 'shadow',
    session,
    blocked: day == null ? 'evidence' : 'blocked' in day ? day.blocked : 'continuity',
  }
  ctx.set('latestPressure', status)
  ctx.set(pressureKey + ':' + session, status)
}

type ReentryStatus =
  | NonNullable<ReturnType<typeof learnReentries>>['report']
  | { mode: 'shadow'; session: string; blocked: 'evidence' | 'continuity' }
const reentryKey = 'reentry:' + reentryPolicy.hash
const settleReentry = async (
  ctx: restate.ObjectContext,
  record: ScorecardRecord,
  frozenAt: string,
  revision: string,
) => {
  const day = record.reentryDay
  const intraday = record.intraday!
  const complete =
    day != null &&
    day.date === intraday.date &&
    day.netMicros === intraday.netRealizedMicros &&
    !intraday.alerts.includes('NO_SESSION_CONTROLLER_PASSES') &&
    !intraday.alerts.includes('POST_REGULAR_CLOSE_ACTIVITY') &&
    !intraday.alerts.includes('REGULAR_CLOSE_BREACH')
  const result = complete ? learnReentries(await ctx.get<ReentryTrack>(reentryKey), day, frozenAt, revision) : null
  if (result !== null) ctx.set(reentryKey, result.track)
  const status: ReentryStatus = result?.report ?? {
    mode: 'shadow',
    session: intraday.date,
    blocked: complete ? 'continuity' : 'evidence',
  }
  ctx.set('latestReentry', status)
  ctx.set(reentryKey + ':' + intraday.date, status)
}

type V51ShadowStatus =
  | NonNullable<ReturnType<typeof learnV51Shadow>>['report']
  | { mode: 'shadow'; session: string; blocked: 'evidence' | 'continuity' }
const v51ShadowKey = 'v51Shadow:' + v51ShadowPolicy.hash
const settleV51Shadow = async (
  ctx: restate.ObjectContext,
  record: ScorecardRecord,
  frozenAt: string,
  revision: string,
) => {
  const intraday = record.intraday
  if (intraday == null) return
  try {
    const day = record.v51ShadowDay
    const complete =
      day != null &&
      day.date === intraday.date &&
      day.unpricedProtection === 0 &&
      day.paired.controlMicros === intraday.netRealizedMicros &&
      !intraday.alerts.includes('NO_SESSION_CONTROLLER_PASSES') &&
      !intraday.alerts.includes('POST_REGULAR_CLOSE_ACTIVITY') &&
      !intraday.alerts.includes('REGULAR_CLOSE_BREACH')
    const stored = complete ? await ctx.get<V51ShadowTrack>(v51ShadowKey) : null
    if (
      stored !== null &&
      (typeof stored !== 'object' ||
        !Array.isArray(stored.observations) ||
        typeof stored.lastFrozenAt !== 'string' ||
        typeof stored.historyHash !== 'string')
    ) {
      throw new Error('corrupted v51Shadow track')
    }
    const result = complete ? learnV51Shadow(stored, day, frozenAt, revision) : null
    if (result !== null) ctx.set(v51ShadowKey, result.track)
    const status: V51ShadowStatus = result?.report ?? {
      mode: 'shadow',
      session: intraday.date,
      blocked: complete ? 'continuity' : 'evidence',
    }
    ctx.set('latestV51Shadow', status)
    ctx.set(v51ShadowKey + ':' + intraday.date, status)
  } catch {
    const status: V51ShadowStatus = {
      mode: 'shadow',
      session: intraday.date,
      blocked: 'evidence',
    }
    ctx.set('latestV51Shadow', status)
    ctx.set(v51ShadowKey + ':' + intraday.date, status)
  }
}

type V52ShadowStatus =
  | NonNullable<ReturnType<typeof learnV52Shadow>>['report']
  | { mode: 'shadow'; session: string; blocked: 'evidence' | 'continuity' }
const v52ShadowKey = 'v52Shadow:' + v52ShadowPolicy.hash
const settleV52Shadow = async (
  ctx: restate.ObjectContext,
  record: ScorecardRecord,
  frozenAt: string,
  revision: string,
) => {
  const intraday = record.intraday
  if (intraday == null) return
  try {
    const day = record.v52ShadowDay
    const complete =
      day != null &&
      day.date === intraday.date &&
      day.unpricedProtection === 0 &&
      day.paired.controlMicros === intraday.netRealizedMicros &&
      !intraday.alerts.includes('NO_SESSION_CONTROLLER_PASSES') &&
      !intraday.alerts.includes('POST_REGULAR_CLOSE_ACTIVITY') &&
      !intraday.alerts.includes('REGULAR_CLOSE_BREACH')
    const stored = complete ? await ctx.get<V52ShadowTrack>(v52ShadowKey) : null
    if (
      stored !== null &&
      (typeof stored !== 'object' ||
        !Array.isArray(stored.observations) ||
        typeof stored.lastFrozenAt !== 'string' ||
        typeof stored.historyHash !== 'string')
    ) {
      throw new Error('corrupted v52Shadow track')
    }
    const result = complete ? learnV52Shadow(stored, day, frozenAt, revision) : null
    if (result !== null) ctx.set(v52ShadowKey, result.track)
    const status: V52ShadowStatus = result?.report ?? {
      mode: 'shadow',
      session: intraday.date,
      blocked: complete ? 'continuity' : 'evidence',
    }
    ctx.set('latestV52Shadow', status)
    ctx.set(v52ShadowKey + ':' + intraday.date, status)
  } catch {
    const status: V52ShadowStatus = {
      mode: 'shadow',
      session: intraday.date,
      blocked: 'evidence',
    }
    ctx.set('latestV52Shadow', status)
    ctx.set(v52ShadowKey + ':' + intraday.date, status)
  }
}

type V4ShadowStatus =
  | NonNullable<ReturnType<typeof learnV4Shadow>>['report']
  | { mode: 'shadow'; session: string; blocked: 'evidence' | 'continuity' }
const v4ShadowTrackKey = 'v4Shadow:' + v4ShadowPolicy.hash
const settleV4Shadow = async (
  ctx: restate.ObjectContext,
  record: ScorecardRecord,
  frozenAt: string,
  revision: string,
) => {
  const intraday = record.intraday
  if (intraday == null) return
  try {
    const day = record.v4ShadowDay
    const complete =
      day != null &&
      day.date === intraday.date &&
      day.controlNetMicros === intraday.netRealizedMicros &&
      !intraday.alerts.includes('NO_SESSION_CONTROLLER_PASSES') &&
      !intraday.alerts.includes('POST_REGULAR_CLOSE_ACTIVITY') &&
      !intraday.alerts.includes('REGULAR_CLOSE_BREACH')
    const stored = complete ? await ctx.get<V4ShadowTrack>(v4ShadowTrackKey) : null
    if (
      stored !== null &&
      (typeof stored !== 'object' ||
        !Array.isArray(stored.observations) ||
        typeof stored.lastFrozenAt !== 'string' ||
        typeof stored.historyHash !== 'string')
    ) {
      throw new Error('corrupted v4Shadow track')
    }
    const result = complete ? learnV4Shadow(stored, day, frozenAt, revision) : null
    if (result !== null) ctx.set(v4ShadowTrackKey, result.track)
    const status: V4ShadowStatus = result?.report ?? {
      mode: 'shadow',
      session: intraday.date,
      blocked: complete ? 'continuity' : 'evidence',
    }
    ctx.set('latestV4Shadow', status)
    ctx.set(v4ShadowTrackKey + ':' + intraday.date, status)
  } catch {
    const status: V4ShadowStatus = {
      mode: 'shadow',
      session: intraday.date,
      blocked: 'evidence',
    }
    ctx.set('latestV4Shadow', status)
    ctx.set(v4ShadowTrackKey + ':' + intraday.date, status)
  }
}

const armNextWeekdayRun = async (ctx: restate.ObjectContext) => {
  if (ctx.key !== dailyOwner) throw new restate.TerminalError('The evening schedule requires the daily owner')
  const nowMs = await ctx.date.now()
  const next = nextWeekdayEveningRunMs(nowMs)
  const current = (await ctx.get<string>(stateKeys.nextScheduledFor)) ?? null
  if (current === next.scheduledFor) {
    return { scheduledFor: next.scheduledFor, delayMs: next.delayMs, alreadyArmed: true }
  }
  ctx.set(stateKeys.nextScheduledFor, next.scheduledFor)
  ctx.genericSend({
    service: baynDailySleevesName,
    method: 'runScheduled',
    key: ctx.key,
    parameter: { scheduledFor: next.scheduledFor } satisfies RunScheduledInput,
    inputSerde: scheduledInputSerde,
    delay: next.delayMs,
    idempotencyKey: `daily-sleeves-${ctx.key}-${next.scheduledFor}`,
  })
  return { scheduledFor: next.scheduledFor, delayMs: next.delayMs, alreadyArmed: false }
}

export const makeBaynDailySleevesHandlers = (runtime: DailySleevesRuntime) => ({
  runSession: async (ctx: restate.ObjectContext, input?: RunSessionInput) => {
    const bootstrapEmptyBook = input?.bootstrapEmptyBook ?? true
    const next = await armNextWeekdayRun(ctx)
    const sessionDate = accountTradingDate(utcInstantFromEpochMillis(await ctx.date.now()))
    const session = await executeDailySession(ctx, runtime, bootstrapEmptyBook, sessionDate)
    return { ...session, next }
  },
  ensureScheduled: async (ctx: restate.ObjectContext) => {
    const next = await armNextWeekdayRun(ctx)
    await armScorecardRefresh(ctx)
    await restorePaperObservations(ctx)
    for (const sleeve of ['canary', 'v3'] as const)
      ctx.genericSend({
        service: baynDailySleevesName,
        method: 'ensurePaperObservations',
        key: openingStateKeys[sleeve].owner,
        parameter: {},
        inputSerde: restate.serde.json.schema<Record<string, never>>({ type: 'object', additionalProperties: false }),
      })
    ctx.genericSend({
      service: shadowService,
      method: 'ensureScheduled',
      key: shadowKey,
      parameter: {},
      inputSerde: restate.serde.json.schema<Record<string, never>>({ type: 'object', additionalProperties: false }),
    })
    ctx.genericSend({
      service: v4ShadowService,
      method: 'ensureScheduled',
      key: v4ShadowKey,
      parameter: {},
      inputSerde: restate.serde.json.schema<Record<string, never>>({ type: 'object', additionalProperties: false }),
    })
    return { ...next, sourceRevision: runtime.sourceRevision }
  },
  ensurePaperObservations: async (ctx: restate.ObjectContext) => {
    if (ctx.key !== openingStateKeys.canary.owner && ctx.key !== openingStateKeys.v3.owner) return
    await restorePaperObservations(ctx)
  },
  observePaper: restate.handlers.object.exclusive(
    { input: observeInputSerde },
    async (ctx: restate.ObjectContext, input: ObservePaperInput) => {
      if (
        (input?.sleeve !== 'canary' && input?.sleeve !== 'v3') ||
        typeof input.planSha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(input.planSha256) ||
        !Number.isInteger(input.observationIndex) ||
        input.observationIndex < 0 ||
        input.observationIndex > 2
      )
        return { skipped: true, reason: 'Invalid paper observation input' }
      if (ctx.key !== dailyOwner && ctx.key !== openingStateKeys[input.sleeve].owner)
        return { skipped: true, reason: 'Wrong paper execution owner' }
      const key = paperExecutionKey(input.sleeve, input.planSha256)
      const prior = await ctx.get<PaperExecutionRecord>(key)
      if (prior === null) return { skipped: true, reason: 'No retained execution binding' }
      const binding = decodePaperExecutionBinding(prior.binding)
      if (binding === null || binding.planSha256 !== input.planSha256)
        return { skipped: true, reason: 'Invalid retained execution binding' }
      if (prior.final || input.observationIndex <= prior.lastObservationIndex) return { skipped: true, record: prior }
      const due = prior.binding.observationTimes[input.observationIndex]
      if (due === undefined || (await ctx.date.now()) < Date.parse(due))
        return { skipped: true, reason: 'Observation is not due' }
      // Persist the next bounded read before I/O so a failed broker read cannot abandon the observation chain.
      await sendPaperObservation(ctx, input.sleeve, prior.binding, input.observationIndex + 1)
      const observation = await ctx.run(
        `observe-${input.sleeve}-${input.planSha256}-${input.observationIndex}`,
        () => runtime[input.sleeve].observeExecution(prior.binding, ctx.request().attemptCompletedSignal),
        { maxRetryAttempts: 0 },
      )
      const final =
        observation.state === PaperExecutionState.Filled ||
        observation.state === PaperExecutionState.Incomplete ||
        input.observationIndex === prior.binding.observationTimes.length - 1
      const record: PaperExecutionRecord = {
        binding: prior.binding,
        observation,
        lastObservationIndex: input.observationIndex,
        final,
      }
      ctx.set(key, record)
      const latest = await ctx.get<PaperExecutionRecord>(latestExecutionKey(input.sleeve))
      if (latest?.binding.planSha256 === input.planSha256) ctx.set(latestExecutionKey(input.sleeve), record)
      const withObservation = (receipt: SleeveReceiptRecord): SleeveReceiptRecord => ({
        ...receipt,
        ok: observation.state === PaperExecutionState.Filled,
        phase: observation.state === PaperExecutionState.Pending ? 'submitted' : observation.state,
        execution: observation,
      })
      if (ctx.key === dailyOwner) {
        const receipt = await ctx.get<SleeveReceiptRecord>(latestReceiptKey(input.sleeve))
        if (receipt !== null && receiptPlanSha256(receipt.receipt) === input.planSha256)
          ctx.set(latestReceiptKey(input.sleeve), withObservation(receipt))
      } else {
        const opening = await ctx.get<OpeningReceipt>(openingReceiptKey)
        if (opening?.planSha256 === input.planSha256 && opening.executionDate === binding.executionSession)
          ctx.set(openingReceiptKey, { ...opening, record: withObservation(opening.record) })
      }
      return { skipped: false, record }
    },
  ),
  pressureResult: restate.handlers.object.shared(
    async (ctx: restate.ObjectSharedContext, input: { session: string }) => {
      if (ctx.key !== dailyOwner || typeof input?.session !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(input.session))
        return null
      return ctx.get<PressureStatus>(pressureKey + ':' + input.session)
    },
  ),
  reentryResult: restate.handlers.object.shared(
    async (ctx: restate.ObjectSharedContext, input: { session: string }): Promise<ReentryStatus | null> => {
      if (ctx.key !== dailyOwner || typeof input?.session !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(input.session))
        return null
      return ctx.get<ReentryStatus>(reentryKey + ':' + input.session)
    },
  ),
  v51ShadowResult: restate.handlers.object.shared(
    async (ctx: restate.ObjectSharedContext, input: { session: string }): Promise<V51ShadowStatus | null> => {
      if (ctx.key !== dailyOwner || typeof input?.session !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(input.session))
        return null
      return ctx.get<V51ShadowStatus>(v51ShadowKey + ':' + input.session)
    },
  ),
  v52ShadowResult: restate.handlers.object.shared(
    async (ctx: restate.ObjectSharedContext, input: { session: string }): Promise<V52ShadowStatus | null> => {
      if (ctx.key !== dailyOwner || typeof input?.session !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(input.session))
        return null
      return ctx.get<V52ShadowStatus>(v52ShadowKey + ':' + input.session)
    },
  ),
  swingGrowthShadowResult: restate.handlers.object.shared(
    async (
      ctx: restate.ObjectSharedContext,
      input: { session: string },
    ): Promise<MacroSwingGrowthShadowReport | null> => {
      if (ctx.key !== dailyOwner || typeof input?.session !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(input.session))
        return null
      return ctx.get<MacroSwingGrowthShadowReport>(swingGrowthShadowKey + ':' + input.session)
    },
  ),
  v4ShadowResult: restate.handlers.object.shared(
    async (ctx: restate.ObjectSharedContext, input: { session: string }): Promise<V4ShadowStatus | null> => {
      if (ctx.key !== dailyOwner || typeof input?.session !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(input.session))
        return null
      return ctx.get<V4ShadowStatus>(v4ShadowTrackKey + ':' + input.session)
    },
  ),
  intradayResult: restate.handlers.object.shared(
    {
      input: restate.serde.json.schema<{ session: string }>({
        type: 'object',
        additionalProperties: false,
        required: ['session'],
        properties: { session: { type: 'string', pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' } },
      }),
    },
    async (ctx: restate.ObjectSharedContext, input: { session: string }): Promise<IntradayResult | null> => {
      if (ctx.key !== dailyOwner || typeof input?.session !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(input.session))
        return null
      return ctx.get<IntradayResult>('intraday:' + input.session)
    },
  ),
  paperExecution: restate.handlers.object.shared(
    { input: paperExecutionInputSerde },
    async (
      ctx: restate.ObjectSharedContext,
      input: Pick<ObservePaperInput, 'sleeve' | 'planSha256'>,
    ): Promise<PaperExecutionRecord | null> => {
      if (
        (input?.sleeve !== 'canary' && input?.sleeve !== 'v3') ||
        typeof input.planSha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(input.planSha256)
      )
        return null
      if (ctx.key !== dailyOwner && ctx.key !== openingStateKeys[input.sleeve].owner) return null
      return paperExecutionForPlan(ctx, input.sleeve, input.planSha256)
    },
  ),
  runOpening: async (ctx: restate.ObjectContext, input: RunOpeningInput) => {
    if ((input?.sleeve !== 'canary' && input?.sleeve !== 'v3') || ctx.key !== openingStateKeys[input.sleeve].owner)
      return null
    return dispatchPaperOpening(ctx, input, runtime[input.sleeve])
  },
  openingPlan: restate.handlers.object.shared(async (ctx: restate.ObjectSharedContext, input: RunOpeningInput) => {
    if (ctx.key !== dailyOwner || (input?.sleeve !== 'canary' && input?.sleeve !== 'v3')) return null
    const { latest, plan } = openingStateKeys[input.sleeve]
    const record = await ctx.get<SleeveReceiptRecord>(latest)
    const planned = await ctx.get<OpeningPlan>(plan)
    return record?.phase === 'planned' &&
      planned?.window.executionDate === input.executionDate &&
      planned.planSha256 === input.planSha256
      ? planned
      : null
  }),
  openingReceipt: restate.handlers.object.shared(async (ctx: restate.ObjectSharedContext, input: RunOpeningInput) => {
    if ((input?.sleeve !== 'canary' && input?.sleeve !== 'v3') || ctx.key !== openingStateKeys[input.sleeve].owner)
      return null
    const retained = await ctx.get<OpeningReceipt>(openingReceiptKey)
    return retained?.executionDate === input.executionDate && retained.planSha256 === input.planSha256
      ? paperReceiptStatus(retained.record)
      : null
  }),
  refreshScorecard: async (ctx: restate.ObjectContext, input: RunScheduledInput) => {
    const refresh = await ctx.get<ScorecardRefresh>(stateKeys.scorecardRefresh)
    const now = await ctx.date.now()
    if (
      ctx.key !== dailyOwner ||
      refresh === null ||
      refresh.completedAt !== null ||
      refresh.dueAt !== input?.scheduledFor ||
      now < Date.parse(refresh.dueAt) ||
      (await ctx.get<string>(stateKeys.lastScheduledRun)) !== refresh.scheduledFor ||
      (await ctx.get<string>(stateKeys.lastRunAt)) !== refresh.lastRunAt
    )
      return { skipped: true }

    const start = Date.parse(refresh.scheduledFor)
    if (!Number.isFinite(start) || nextWeekdayEveningRunMs(start - 1).scheduledFor !== refresh.scheduledFor)
      return { skipped: true }
    const { retry, weekend, cutoff } = refreshWindow(start)
    if (now >= (Date.parse(refresh.dueAt) === weekend ? cutoff : start + 11 * hourMs)) return { skipped: true }
    const sessionDate = accountTradingDate(refresh.scheduledFor)
    const v4ShadowReceipt = await readV4ShadowReceipt(ctx, sessionDate)
    const receipts = scorecardReceipts(
      sessionDate,
      await ctx.get<SleeveReceiptRecord>(stateKeys.latestCore),
      await ctx.get<SleeveReceiptRecord>(stateKeys.latestCanary),
      await ctx.get<SleeveReceiptRecord>(stateKeys.latestV3),
      v4ShadowReceipt,
    )
    const signal = ctx.request().attemptCompletedSignal
    const record = await ctx.run('refresh-scorecard', () => runtime.runScorecard(receipts, signal), {
      maxRetryAttempts: 1,
    })
    const error = refreshFailure(record, sessionDate)
    const finished = await ctx.date.now()
    if (error === null) {
      storeScorecard(ctx, sessionDate, record)
      await settleReentry(ctx, record, new Date(finished).toISOString(), runtime.sourceRevision)
      await settlePressure(ctx, record, sessionDate, new Date(finished).toISOString(), runtime.sourceRevision)
      await settleV51Shadow(ctx, record, new Date(finished).toISOString(), runtime.sourceRevision)
      await settleV52Shadow(ctx, record, new Date(finished).toISOString(), runtime.sourceRevision)
      await settleV4Shadow(ctx, record, new Date(finished).toISOString(), runtime.sourceRevision)
    }
    const retryAt = finished < retry ? retry : weekend
    if (error !== null && retryAt !== null && finished < retryAt) {
      sendScorecardRefresh(ctx, { ...refresh, dueAt: new Date(retryAt).toISOString(), error }, finished)
    } else {
      ctx.set(stateKeys.scorecardRefresh, {
        ...refresh,
        completedAt: new Date(finished).toISOString(),
        error,
      } satisfies ScorecardRefresh)
    }
    return { skipped: false, sessionDate, error }
  },
  runScheduled: async (ctx: restate.ObjectContext, input: RunScheduledInput) => {
    const lastScheduledRun = (await ctx.get<string>(stateKeys.lastScheduledRun)) ?? null
    const next = await armNextWeekdayRun(ctx)
    if (lastScheduledRun === input.scheduledFor) return { skipped: true, scheduledFor: input.scheduledFor, next }
    ctx.set(stateKeys.lastScheduledRun, input.scheduledFor)
    const sessionDate = Number.isNaN(Date.parse(input.scheduledFor))
      ? accountTradingDate(utcInstantFromEpochMillis(await ctx.date.now()))
      : accountTradingDate(input.scheduledFor)
    const result = await executeDailySession(ctx, runtime, true, sessionDate)
    await armScorecardRefresh(ctx)
    return { skipped: false, scheduledFor: input.scheduledFor, result, next }
  },
  status: restate.handlers.object.shared(async (ctx: restate.ObjectSharedContext): Promise<DailySleevesStatus> => {
    const canary = paperReceiptStatus(await currentSleeveReceipt(ctx, 'canary'))
    const latestSwingGrowth = (await ctx.get<SleeveReceiptRecord>(stateKeys.latestSwingGrowth)) ?? null
    const swingGrowthShadow = (await ctx.get<MacroSwingGrowthShadowReport>(stateKeys.latestSwingGrowthShadow)) ?? null
    const dailyMetaPlan = (await ctx.get<DailyMetaAllocationSnapshot>(stateKeys.latestDailyMetaPlan)) ?? null
    return {
      nextScheduledFor: (await ctx.get<string>(stateKeys.nextScheduledFor)) ?? null,
      lastRunAt: (await ctx.get<string>(stateKeys.lastRunAt)) ?? null,
      latestCore: (await ctx.get<SleeveReceiptRecord>(stateKeys.latestCore)) ?? null,
      latestCanary: canary === null ? null : await canaryAllocation(ctx, canary),
      latestV3: paperReceiptStatus(await currentSleeveReceipt(ctx, 'v3')),
      latestScorecard: (await ctx.get<ScorecardRecord>(stateKeys.latestScorecard)) ?? null,
      scorecardRefresh: (await ctx.get<ScorecardRefresh>(stateKeys.scorecardRefresh)) ?? null,
      reentry: await ctx.get<ReentryStatus>('latestReentry'),
      pressure: await ctx.get<PressureStatus>('latestPressure'),
      v51Shadow: await ctx.get<V51ShadowStatus>('latestV51Shadow'),
      v52Shadow: await ctx.get<V52ShadowStatus>('latestV52Shadow'),
      v4Shadow: await ctx.get<V4ShadowStatus>('latestV4Shadow'),
      latestCanaryExecution: await currentPaperExecution(ctx, 'canary'),
      latestV3Execution: await currentPaperExecution(ctx, 'v3'),
      ...(latestSwingGrowth === null ? {} : { latestSwingGrowth }),
      ...(swingGrowthShadow === null ? {} : { swingGrowthShadow }),
      ...(dailyMetaPlan === null ? {} : { dailyMetaPlan }),
    }
  }),
})

export const makeBaynDailySleeves = (runtime: DailySleevesRuntime, hooks: readonly restate.HooksProvider[] = []) =>
  restate.object({
    name: baynDailySleevesName,
    options: { inactivityTimeout: 300_000, abortTimeout: 15_000, hooks: [...hooks] },
    handlers: makeBaynDailySleevesHandlers(runtime),
  })
