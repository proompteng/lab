import * as restate from '@restatedev/restate-sdk'

import type { OrderRequest } from '@/tools/macro-canary-runner/alpaca'
import type { Window } from '@/tools/macro-canary-runner/market'
import type { Snapshot } from '@/tools/macro-canary-runner/planner'
import {
  decodePaperExecutionBinding,
  makePaperExecutionBinding,
  PaperExecutionState,
  recoverPaperExecutionBinding,
  type PaperExecutionBinding,
  type PaperExecutionObservation,
} from '@/tools/multi-account-daily-sleeves/paper-execution-observation'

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
      readonly window: Window
      readonly journalPrefix: string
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
  readonly error?: string
}

export interface DailySleevesStatus {
  readonly nextScheduledFor: string | null
  readonly lastRunAt: string | null
  readonly latestCore: SleeveReceiptRecord | null
  readonly latestCanary: SleeveReceiptRecord | null
  readonly latestV3: SleeveReceiptRecord | null
  readonly latestScorecard: ScorecardRecord | null
  readonly latestCanaryExecution: PaperExecutionRecord | null
  readonly latestV3Execution: PaperExecutionRecord | null
}

export interface RunSessionInput {
  readonly bootstrapEmptyBook?: boolean
}

export interface RunScheduledInput {
  readonly scheduledFor: string
}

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
  readonly runCore: (signal: AbortSignal) => Promise<SleeveReceiptRecord>
  readonly canary: PaperSleeveRuntimeOps
  readonly v3: PaperSleeveRuntimeOps
  readonly runScorecard: (
    receipts: {
      readonly core?: unknown
      readonly canary?: unknown
      readonly v3?: unknown
    },
    signal: AbortSignal,
  ) => Promise<ScorecardRecord>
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
  latestScorecard: 'latestScorecard',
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
    const prior = await ctx.get<SleeveReceiptRecord>(latestReceiptKey(sleeve))
    if (prior?.journal?.some(({ outcome }) => outcome === 'dispatching') !== true) continue
    const binding = recoverPaperExecutionBinding(prior.receipt)
    if (binding !== null) await armPaperObservations(ctx, sleeve, binding)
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

const executeDurablePaperSleeve = async (
  ctx: restate.ObjectContext,
  stateKey: typeof stateKeys.latestCanary | typeof stateKeys.latestV3,
  sleeve: 'canary' | 'v3',
  ops: PaperSleeveRuntimeOps,
  bootstrapEmptyBook: boolean,
  signal: AbortSignal,
): Promise<SleeveReceiptRecord> => {
  const prior = (await ctx.get<SleeveReceiptRecord>(stateKey)) ?? null
  const planned = await ctx.run(`plan-${sleeve}`, () => ops.plan(bootstrapEmptyBook, signal), {
    maxRetryAttempts: 1,
  })
  // The broker may have accepted a dispatch before its history becomes visible to another invocation.
  if (prior !== null && prior.journal?.some(({ outcome }) => outcome === 'dispatching') === true) {
    if (!planned.ok) {
      const failed: SleeveReceiptRecord = { ...prior, ok: false, phase: 'failed', error: planned.error }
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
    return idleRecord
  }

  const binding = makePaperExecutionBinding(planned)
  if (binding === null) {
    const failed: SleeveReceiptRecord = {
      ok: false,
      phase: 'failed',
      ranAt: planned.ranAt,
      receipt: planned.receipt,
      error: 'Cannot bind paper execution observation to the verified account, plan and calendar',
    }
    ctx.set(stateKey, failed)
    return failed
  }

  const journal: SubmissionJournalEntry[] = []
  ctx.set(stateKey, {
    ok: false,
    phase: 'planned',
    ranAt: planned.ranAt,
    receipt: planned.receipt,
    journal,
  } satisfies SleeveReceiptRecord)

  const verified = await ctx.run(`verify-${sleeve}-window`, () => ops.verifyWindow(planned, signal), {
    maxRetryAttempts: 0,
  })
  if (!verified.ok) {
    const failed = mergeFailedSleeveRecord(prior, {
      ok: false,
      phase: 'failed',
      ranAt: planned.ranAt,
      receipt: planned.receipt,
      journal,
      error: verified.error,
    })
    ctx.set(stateKey, failed)
    return failed
  }

  journal.push({
    planSha256: planned.planSha256,
    outcome: 'prepared',
    at: new Date(await ctx.date.now()).toISOString(),
    orderCount: planned.orders.length,
  })
  // Arm the read-only fill observer before the first broker POST, including uncertain submissions.
  await armPaperObservations(ctx, sleeve, binding)
  ctx.set(stateKey, {
    ok: false,
    phase: 'submitting',
    ranAt: planned.ranAt,
    receipt: planned.receipt,
    journal: [...journal],
  } satisfies SleeveReceiptRecord)

  for (const request of planned.orders) {
    // Commit the dispatching intent durably in Restate state before sending the broker POST.
    journal.push({
      planSha256: planned.planSha256,
      outcome: 'dispatching',
      at: new Date(await ctx.date.now()).toISOString(),
      clientOrderId: request.client_order_id,
      request,
    })
    ctx.set(stateKey, {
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
      ctx.set(stateKey, uncertainRecord)
      return uncertainRecord
    }

    journal.push({
      planSha256: planned.planSha256,
      outcome: 'acknowledged',
      at: new Date(await ctx.date.now()).toISOString(),
      clientOrderId: request.client_order_id,
      ack: submitted.ack,
    })
    ctx.set(stateKey, {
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
  ctx.set(stateKey, completed)
  return completed
}

const executeDailySession = async (
  ctx: restate.ObjectContext,
  runtime: DailySleevesRuntime,
  bootstrapEmptyBook: boolean,
) => {
  const signal = ctx.request().attemptCompletedSignal
  const priorCore = (await ctx.get<SleeveReceiptRecord>(stateKeys.latestCore)) ?? null
  const coreAttempt = await ctx.run('macro-core-shadow', () => runtime.runCore(signal), { maxRetryAttempts: 1 })
  const latestCore = shouldPreserveCleanCoreBaseline(priorCore, coreAttempt) ? (priorCore ?? coreAttempt) : coreAttempt
  ctx.set(stateKeys.latestCore, latestCore)

  const latestCanary = await executeDurablePaperSleeve(
    ctx,
    stateKeys.latestCanary,
    'canary',
    runtime.canary,
    bootstrapEmptyBook,
    signal,
  )
  const latestV3 = await executeDurablePaperSleeve(
    ctx,
    stateKeys.latestV3,
    'v3',
    runtime.v3,
    bootstrapEmptyBook,
    signal,
  )

  const latestScorecard = await ctx.run(
    'daily-scorecard',
    () =>
      runtime.runScorecard(
        {
          ...(latestCore.receipt === undefined ? {} : { core: latestCore.receipt }),
          ...(latestCanary.receipt === undefined ? {} : { canary: latestCanary.receipt }),
          ...(latestV3.receipt === undefined ? {} : { v3: latestV3.receipt }),
        },
        signal,
      ),
    { maxRetryAttempts: 1 },
  )
  ctx.set(stateKeys.latestScorecard, latestScorecard)

  const lastRunAt = new Date(await ctx.date.now()).toISOString()
  ctx.set(stateKeys.lastRunAt, lastRunAt)
  return {
    lastRunAt,
    core: latestCore,
    canary: latestCanary,
    v3: latestV3,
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

const armNextWeekdayRun = async (ctx: restate.ObjectContext) => {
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
    const session = await executeDailySession(ctx, runtime, bootstrapEmptyBook)
    return { ...session, next }
  },
  ensureScheduled: async (ctx: restate.ObjectContext) => {
    const next = await armNextWeekdayRun(ctx)
    await restorePaperObservations(ctx)
    return next
  },
  observePaper: restate.handlers.object.exclusive(
    { input: observeInputSerde },
    async (ctx: restate.ObjectContext, input: ObservePaperInput) => {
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
      const receipt = await ctx.get<SleeveReceiptRecord>(latestReceiptKey(input.sleeve))
      if (receipt !== null && receiptPlanSha256(receipt.receipt) === input.planSha256) {
        ctx.set(latestReceiptKey(input.sleeve), {
          ...receipt,
          ok: observation.state === PaperExecutionState.Filled,
          phase: observation.state === PaperExecutionState.Pending ? 'submitted' : observation.state,
          execution: observation,
        } satisfies SleeveReceiptRecord)
      }
      return { skipped: false, record }
    },
  ),
  paperExecution: restate.handlers.object.shared(
    { input: paperExecutionInputSerde },
    async (ctx: restate.ObjectSharedContext, input: Pick<ObservePaperInput, 'sleeve' | 'planSha256'>) =>
      ctx.get<PaperExecutionRecord>(paperExecutionKey(input.sleeve, input.planSha256)),
  ),
  runScheduled: async (ctx: restate.ObjectContext, input: RunScheduledInput) => {
    const lastScheduledRun = (await ctx.get<string>(stateKeys.lastScheduledRun)) ?? null
    const next = await armNextWeekdayRun(ctx)
    if (lastScheduledRun === input.scheduledFor) return { skipped: true, scheduledFor: input.scheduledFor, next }
    ctx.set(stateKeys.lastScheduledRun, input.scheduledFor)
    const result = await executeDailySession(ctx, runtime, true)
    return { skipped: false, scheduledFor: input.scheduledFor, result, next }
  },
  status: restate.handlers.object.shared(
    async (ctx: restate.ObjectSharedContext): Promise<DailySleevesStatus> => ({
      nextScheduledFor: (await ctx.get<string>(stateKeys.nextScheduledFor)) ?? null,
      lastRunAt: (await ctx.get<string>(stateKeys.lastRunAt)) ?? null,
      latestCore: (await ctx.get<SleeveReceiptRecord>(stateKeys.latestCore)) ?? null,
      latestCanary: paperReceiptStatus((await ctx.get<SleeveReceiptRecord>(stateKeys.latestCanary)) ?? null),
      latestV3: paperReceiptStatus((await ctx.get<SleeveReceiptRecord>(stateKeys.latestV3)) ?? null),
      latestScorecard: (await ctx.get<ScorecardRecord>(stateKeys.latestScorecard)) ?? null,
      latestCanaryExecution: (await ctx.get<PaperExecutionRecord>(stateKeys.latestCanaryExecution)) ?? null,
      latestV3Execution: (await ctx.get<PaperExecutionRecord>(stateKeys.latestV3Execution)) ?? null,
    }),
  ),
})

export const makeBaynDailySleeves = (runtime: DailySleevesRuntime, hooks: readonly restate.HooksProvider[] = []) =>
  restate.object({
    name: baynDailySleevesName,
    options: { inactivityTimeout: 300_000, abortTimeout: 15_000, hooks: [...hooks] },
    handlers: makeBaynDailySleevesHandlers(runtime),
  })
