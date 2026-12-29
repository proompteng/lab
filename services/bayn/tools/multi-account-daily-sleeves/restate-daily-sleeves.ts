import * as restate from '@restatedev/restate-sdk'

import { accountTradingDate, utcInstantFromEpochMillis } from '@/src/time'

import type { DailyReceipts, IntradayResult } from './paper-results'
import { paperSettlementFailure } from './settled-paper'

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
 * matching the post-SIP-embargo daily scorecard window across EST and EDT transitions.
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

export interface ScorecardRecord {
  readonly ok: boolean
  readonly ranAt: string
  readonly scorecard?: unknown
  readonly intraday?: IntradayResult
  readonly error?: string
}

export interface ScorecardRefresh {
  readonly scheduledFor: string
  readonly lastRunAt: string
  readonly dueAt: string
  readonly completedAt: string | null
  readonly error: string | null
  readonly outcome?: 'closed_day'
}

export interface DailySleevesStatus {
  readonly nextScheduledFor: string | null
  readonly lastRunAt: string | null
  readonly latestScorecard: ScorecardRecord | null
  readonly scorecardRefresh: ScorecardRefresh | null
}

export interface RunScheduledInput {
  readonly scheduledFor: string
}

export interface DailySleevesRuntime {
  readonly sourceRevision: string
  readonly runScorecard: (receipts: DailyReceipts, signal: AbortSignal) => Promise<ScorecardRecord>
}

const stateKeys = {
  latestScorecard: 'latestScorecard',
  latestScorecardSessionDate: 'latestScorecardSessionDate',
  scorecardRefresh: 'scorecardRefresh',
  nextScheduledFor: 'nextScheduledFor',
  lastRunAt: 'lastRunAt',
  lastScheduledRun: 'lastScheduledRun',
} as const

const dailyOwner = 'daily'
const earlyDeliveryGraceMs = 60_000

const sleepUntilDue = async (ctx: restate.ObjectContext, dueMs: number): Promise<number> => {
  let now = await ctx.date.now()
  while (now < dueMs) {
    await ctx.sleep(dueMs - now)
    now = await ctx.date.now()
  }
  return now
}

const sanitizeScorecardRecord = (record: ScorecardRecord | null): ScorecardRecord | null => {
  if (record === null) return null
  return {
    ok: record.ok,
    ranAt: record.ranAt,
    ...(record.scorecard === undefined ? {} : { scorecard: record.scorecard }),
    ...(record.intraday === undefined ? {} : { intraday: record.intraday }),
    ...(record.error === undefined ? {} : { error: record.error }),
  }
}

const isSupersededByNewerSession = async (ctx: restate.ObjectContext, sessionDate: string): Promise<boolean> => {
  const savedDate = await ctx.get<string>(stateKeys.latestScorecardSessionDate)
  if (savedDate !== null) return sessionDate < savedDate

  // A successful report owns its intraday session. Only undated failures need the run clock.
  const latest = await ctx.get<ScorecardRecord>(stateKeys.latestScorecard)
  return latest !== null && sessionDate < (latest.intraday?.date ?? accountTradingDate(latest.ranAt))
}

const storeScorecard = (ctx: restate.ObjectContext, sessionDate: string, record: ScorecardRecord) => {
  ctx.set(stateKeys.latestScorecard, record)
  ctx.set(stateKeys.latestScorecardSessionDate, sessionDate)
  if (record.ok && record.intraday?.date === sessionDate) ctx.set('intraday:' + sessionDate, record.intraday)
}

const executeDailySession = async (ctx: restate.ObjectContext, runtime: DailySleevesRuntime, sessionDate: string) => {
  const signal = ctx.request().attemptCompletedSignal
  const receipts: DailyReceipts = { sessionDate }
  const latestScorecard = await ctx.run('daily-scorecard', () => runtime.runScorecard(receipts, signal), {
    maxRetryAttempts: 1,
  })
  storeScorecard(ctx, sessionDate, latestScorecard)

  const lastRunAt = new Date(await ctx.date.now()).toISOString()
  ctx.set(stateKeys.lastRunAt, lastRunAt)
  return {
    lastRunAt,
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
  const sessionDate = accountTradingDate(scheduledFor)
  if (await isSupersededByNewerSession(ctx, sessionDate)) return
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
  return paperSettlementFailure(record.intraday)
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
  runSession: async (ctx: restate.ObjectContext) => {
    const next = await armNextWeekdayRun(ctx)
    const sessionDate = accountTradingDate(utcInstantFromEpochMillis(await ctx.date.now()))
    const session = await executeDailySession(ctx, runtime, sessionDate)
    // A manual same-session run refreshes the evening scorecard without canceling pending overnight settlement.
    const priorRefresh = await ctx.get<ScorecardRefresh>(stateKeys.scorecardRefresh)
    if (
      priorRefresh !== null &&
      priorRefresh.completedAt === null &&
      accountTradingDate(priorRefresh.scheduledFor) === sessionDate
    ) {
      ctx.set(stateKeys.scorecardRefresh, {
        ...priorRefresh,
        lastRunAt: session.lastRunAt,
      } satisfies ScorecardRefresh)
    }
    return { ...session, next }
  },
  ensureScheduled: async (ctx: restate.ObjectContext) => {
    const next = await armNextWeekdayRun(ctx)
    await armScorecardRefresh(ctx)
    return { ...next, sourceRevision: runtime.sourceRevision }
  },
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
  refreshScorecard: async (ctx: restate.ObjectContext, input: RunScheduledInput) => {
    const refresh = await ctx.get<ScorecardRefresh>(stateKeys.scorecardRefresh)
    let now = await ctx.date.now()
    if (
      ctx.key !== dailyOwner ||
      refresh === null ||
      refresh.completedAt !== null ||
      refresh.dueAt !== input?.scheduledFor ||
      (await ctx.get<string>(stateKeys.lastScheduledRun)) !== refresh.scheduledFor ||
      (await ctx.get<string>(stateKeys.lastRunAt)) !== refresh.lastRunAt
    )
      return { skipped: true }

    const start = Date.parse(refresh.scheduledFor)
    if (!Number.isFinite(start) || nextWeekdayEveningRunMs(start - 1).scheduledFor !== refresh.scheduledFor)
      return { skipped: true }
    const sessionDate = accountTradingDate(refresh.scheduledFor)
    if (await isSupersededByNewerSession(ctx, sessionDate)) return { skipped: true }

    const dueMs = Date.parse(refresh.dueAt)
    if (!Number.isFinite(dueMs) || dueMs - now > earlyDeliveryGraceMs) return { skipped: true }
    if (now < dueMs) now = await sleepUntilDue(ctx, dueMs)

    const { retry, weekend, cutoff } = refreshWindow(start)
    if (now >= (Date.parse(refresh.dueAt) === weekend ? cutoff : start + 11 * hourMs)) return { skipped: true }
    const receipts: DailyReceipts = { sessionDate }
    const signal = ctx.request().attemptCompletedSignal
    const record = await ctx.run('refresh-scorecard', () => runtime.runScorecard(receipts, signal), {
      maxRetryAttempts: 1,
    })
    const error = refreshFailure(record, sessionDate)
    const finished = await ctx.date.now()
    if (error === null) storeScorecard(ctx, sessionDate, record)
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
    if (ctx.key !== dailyOwner) throw new restate.TerminalError('The evening schedule requires the daily owner')
    const scheduledMs = typeof input?.scheduledFor === 'string' ? Date.parse(input.scheduledFor) : Number.NaN
    if (!Number.isFinite(scheduledMs) || nextWeekdayEveningRunMs(scheduledMs - 1).scheduledFor !== input.scheduledFor) {
      const next = await armNextWeekdayRun(ctx)
      return { skipped: true, scheduledFor: typeof input?.scheduledFor === 'string' ? input.scheduledFor : '', next }
    }
    let now = await ctx.date.now()
    if (scheduledMs - now > earlyDeliveryGraceMs) {
      const next = await armNextWeekdayRun(ctx)
      return { skipped: true, scheduledFor: input.scheduledFor, next }
    }
    if (now < scheduledMs) now = await sleepUntilDue(ctx, scheduledMs)
    const lastScheduledRun = (await ctx.get<string>(stateKeys.lastScheduledRun)) ?? null
    const next = await armNextWeekdayRun(ctx)
    const lastMs = lastScheduledRun === null ? Number.NaN : Date.parse(lastScheduledRun)
    const nextAfterScheduledMs = Date.parse(nextWeekdayEveningRunMs(scheduledMs).scheduledFor)
    const sessionDate = accountTradingDate(input.scheduledFor)
    if (
      lastScheduledRun === input.scheduledFor ||
      (Number.isFinite(lastMs) && scheduledMs <= lastMs) ||
      now >= nextAfterScheduledMs ||
      (await isSupersededByNewerSession(ctx, sessionDate))
    ) {
      return { skipped: true, scheduledFor: input.scheduledFor, next }
    }
    ctx.set(stateKeys.lastScheduledRun, input.scheduledFor)
    const result = await executeDailySession(ctx, runtime, sessionDate)
    await armScorecardRefresh(ctx)
    return { skipped: false, scheduledFor: input.scheduledFor, result, next }
  },
  status: restate.handlers.object.shared(
    async (ctx: restate.ObjectSharedContext): Promise<DailySleevesStatus> => ({
      nextScheduledFor: (await ctx.get<string>(stateKeys.nextScheduledFor)) ?? null,
      lastRunAt: (await ctx.get<string>(stateKeys.lastRunAt)) ?? null,
      latestScorecard: sanitizeScorecardRecord(await ctx.get<ScorecardRecord>(stateKeys.latestScorecard)),
      scorecardRefresh: (await ctx.get<ScorecardRefresh>(stateKeys.scorecardRefresh)) ?? null,
    }),
  ),
})

export const makeBaynDailySleeves = (runtime: DailySleevesRuntime, hooks: readonly restate.HooksProvider[] = []) => {
  const handlers = makeBaynDailySleevesHandlers(runtime)
  return restate.object({
    name: baynDailySleevesName,
    options: { inactivityTimeout: 300_000, abortTimeout: 15_000, hooks: [...hooks] },
    handlers: {
      ...handlers,
      ensureScheduled: restate.handlers.object.exclusive(
        { idempotencyRetention: 0, journalRetention: 0 },
        handlers.ensureScheduled,
      ),
    },
  })
}
