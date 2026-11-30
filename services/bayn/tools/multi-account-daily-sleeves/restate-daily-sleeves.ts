import * as restate from '@restatedev/restate-sdk'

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

export interface SleeveReceiptRecord {
  readonly ok: boolean
  readonly ranAt: string
  readonly receipt?: unknown
  readonly journal?: readonly string[]
  readonly error?: string
}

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
}

export interface RunSessionInput {
  readonly bootstrapEmptyBook?: boolean
}

export interface RunScheduledInput {
  readonly scheduledFor: string
}

export interface DailySleevesRuntime {
  readonly runCore: (signal: AbortSignal) => Promise<SleeveReceiptRecord>
  readonly runCanary: (bootstrapEmptyBook: boolean, signal: AbortSignal) => Promise<SleeveReceiptRecord>
  readonly runV3: (bootstrapEmptyBook: boolean, signal: AbortSignal) => Promise<SleeveReceiptRecord>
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

const mergeSleeveRecord = (prior: SleeveReceiptRecord | null, next: SleeveReceiptRecord): SleeveReceiptRecord => {
  if (next.ok) return next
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
} as const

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

  // maxRetryAttempts: 0 prevents blind broker retries after an uncertain paper order submission.
  const priorCanary = (await ctx.get<SleeveReceiptRecord>(stateKeys.latestCanary)) ?? null
  const canaryAttempt = await ctx.run(
    'macro-canary-paper-submit',
    () => runtime.runCanary(bootstrapEmptyBook, signal),
    { maxRetryAttempts: 0 },
  )
  const latestCanary = mergeSleeveRecord(priorCanary, canaryAttempt)
  ctx.set(stateKeys.latestCanary, latestCanary)

  const priorV3 = (await ctx.get<SleeveReceiptRecord>(stateKeys.latestV3)) ?? null
  const v3Attempt = await ctx.run('macro-v3-paper-submit', () => runtime.runV3(bootstrapEmptyBook, signal), {
    maxRetryAttempts: 0,
  })
  const latestV3 = mergeSleeveRecord(priorV3, v3Attempt)
  ctx.set(stateKeys.latestV3, latestV3)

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
    return executeDailySession(ctx, runtime, bootstrapEmptyBook)
  },
  ensureScheduled: async (ctx: restate.ObjectContext) => armNextWeekdayRun(ctx),
  runScheduled: async (ctx: restate.ObjectContext, input: RunScheduledInput) => {
    const lastScheduledRun = (await ctx.get<string>(stateKeys.lastScheduledRun)) ?? null
    if (lastScheduledRun === input.scheduledFor) {
      const next = await armNextWeekdayRun(ctx)
      return { skipped: true, scheduledFor: input.scheduledFor, next }
    }
    ctx.set(stateKeys.lastScheduledRun, input.scheduledFor)
    const result = await executeDailySession(ctx, runtime, true)
    const next = await armNextWeekdayRun(ctx)
    return { skipped: false, scheduledFor: input.scheduledFor, result, next }
  },
  status: restate.handlers.object.shared(
    async (ctx: restate.ObjectSharedContext): Promise<DailySleevesStatus> => ({
      nextScheduledFor: (await ctx.get<string>(stateKeys.nextScheduledFor)) ?? null,
      lastRunAt: (await ctx.get<string>(stateKeys.lastRunAt)) ?? null,
      latestCore: (await ctx.get<SleeveReceiptRecord>(stateKeys.latestCore)) ?? null,
      latestCanary: (await ctx.get<SleeveReceiptRecord>(stateKeys.latestCanary)) ?? null,
      latestV3: (await ctx.get<SleeveReceiptRecord>(stateKeys.latestV3)) ?? null,
      latestScorecard: (await ctx.get<ScorecardRecord>(stateKeys.latestScorecard)) ?? null,
    }),
  ),
})

export const makeBaynDailySleeves = (runtime: DailySleevesRuntime, hooks: readonly restate.HooksProvider[] = []) =>
  restate.object({
    name: baynDailySleevesName,
    options: { inactivityTimeout: 300_000, abortTimeout: 15_000, hooks: [...hooks] },
    handlers: makeBaynDailySleevesHandlers(runtime),
  })
