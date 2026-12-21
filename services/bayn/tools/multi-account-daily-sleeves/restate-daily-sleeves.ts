import * as restate from '@restatedev/restate-sdk'

import { accountTradingDate, utcInstantFromEpochMillis } from '@/src/time'

import type { DailyReceipts, IntradayResult } from './paper-results'
import { learnReentries, reentryPolicy, type ReentryDay, type ReentryTrack } from './reentry'
import { learnPressure, pressurePolicy, type PressureResult, type PressureTrack } from './pressure'
import { learnV51Shadow, v51ShadowPolicy, type V51ShadowDay, type V51ShadowTrack } from './v51-shadow'
import { learnV52Shadow, v52ShadowPolicy, type V52ShadowDay, type V52ShadowTrack } from './v52-shadow'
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
  readonly latestScorecard: ScorecardRecord | null
  readonly scorecardRefresh: ScorecardRefresh | null
  readonly reentry: ReentryStatus | null
  readonly pressure: PressureStatus | null
  readonly v51Shadow: V51ShadowStatus | null
  readonly v52Shadow: V52ShadowStatus | null
  readonly v4Shadow: V4ShadowStatus | null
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
  scorecardRefresh: 'scorecardRefresh',
  nextScheduledFor: 'nextScheduledFor',
  lastRunAt: 'lastRunAt',
  lastScheduledRun: 'lastScheduledRun',
} as const

const dailyOwner = 'daily'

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
  v4Shadow: V4ShadowSessionReceipt | null = null,
  sip?: unknown,
): DailyReceipts => ({
  sessionDate,
  ...(v4Shadow === null ? {} : { v4Shadow }),
  ...(sip === undefined ? {} : { sip }),
})

const storeScorecard = (ctx: restate.ObjectContext, sessionDate: string, record: ScorecardRecord) => {
  ctx.set(stateKeys.latestScorecard, record)
  if (record.ok && record.intraday?.date === sessionDate) ctx.set('intraday:' + sessionDate, record.intraday)
}

const executeDailySession = async (ctx: restate.ObjectContext, runtime: DailySleevesRuntime, sessionDate: string) => {
  const signal = ctx.request().attemptCompletedSignal
  const v4ShadowReceipt = await readV4ShadowReceipt(ctx, sessionDate)
  const latestScorecard = await ctx.run(
    'daily-scorecard',
    () => runtime.runScorecard(scorecardReceipts(sessionDate, v4ShadowReceipt), signal),
    { maxRetryAttempts: 1 },
  )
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
  runSession: async (ctx: restate.ObjectContext) => {
    const next = await armNextWeekdayRun(ctx)
    const sessionDate = accountTradingDate(utcInstantFromEpochMillis(await ctx.date.now()))
    const session = await executeDailySession(ctx, runtime, sessionDate)
    return { ...session, next }
  },
  ensureScheduled: async (ctx: restate.ObjectContext) => {
    const next = await armNextWeekdayRun(ctx)
    await armScorecardRefresh(ctx)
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
    const receipts = scorecardReceipts(sessionDate, v4ShadowReceipt)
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
    const result = await executeDailySession(ctx, runtime, sessionDate)
    await armScorecardRefresh(ctx)
    return { skipped: false, scheduledFor: input.scheduledFor, result, next }
  },
  status: restate.handlers.object.shared(
    async (ctx: restate.ObjectSharedContext): Promise<DailySleevesStatus> => ({
      nextScheduledFor: (await ctx.get<string>(stateKeys.nextScheduledFor)) ?? null,
      lastRunAt: (await ctx.get<string>(stateKeys.lastRunAt)) ?? null,
      latestScorecard: (await ctx.get<ScorecardRecord>(stateKeys.latestScorecard)) ?? null,
      scorecardRefresh: (await ctx.get<ScorecardRefresh>(stateKeys.scorecardRefresh)) ?? null,
      reentry: await ctx.get<ReentryStatus>('latestReentry'),
      pressure: await ctx.get<PressureStatus>('latestPressure'),
      v51Shadow: await ctx.get<V51ShadowStatus>('latestV51Shadow'),
      v52Shadow: await ctx.get<V52ShadowStatus>('latestV52Shadow'),
      v4Shadow: await ctx.get<V4ShadowStatus>('latestV4Shadow'),
    }),
  ),
})

export const makeBaynDailySleeves = (runtime: DailySleevesRuntime, hooks: readonly restate.HooksProvider[] = []) =>
  restate.object({
    name: baynDailySleevesName,
    options: { inactivityTimeout: 300_000, abortTimeout: 15_000, hooks: [...hooks] },
    handlers: makeBaynDailySleevesHandlers(runtime),
  })
