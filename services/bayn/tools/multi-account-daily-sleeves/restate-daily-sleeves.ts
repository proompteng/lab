import * as restate from '@restatedev/restate-sdk'

import { accountTradingDate, utcInstantFromEpochMillis } from '@/src/time'

import { historyDigest, summarizeCapture, type OpeningHistory, type OpeningCapture } from './opening-capture'
import type { DailyReceipts, IntradayResult } from './paper-results'
import { learnReentries, reentryPolicy, type ReentryDay, type ReentryTrack } from './reentry'
import { learnPressure, pressurePolicy, type PressureResult, type PressureTrack } from './pressure'
import {
  learnV4Shadow,
  v4ShadowKey,
  v4ShadowPolicy,
  v4ShadowService,
  type V4ShadowDay,
  type V4ShadowSessionReceipt,
  type V4ShadowTrack,
} from './v4-shadow'
import {
  learnXenonShadow,
  xenonShadowPolicy,
  type XenonShadowDay,
  type XenonShadowReport,
  type XenonShadowTrack,
} from './xenon-shadow'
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
  readonly v4ShadowDay?: V4ShadowDay | null
  readonly xenonShadowDay?: XenonShadowDay | null
  readonly error?: string
}

export interface DailySleevesStatus {
  readonly openingDueAt: string | null
  readonly openingCapture: ReturnType<typeof summarizeCapture> | null
  readonly nextScheduledFor: string | null
  readonly lastRunAt: string | null
  readonly latestScorecard: ScorecardRecord | null
  readonly scorecardRefresh: ScorecardRefresh | null
  readonly reentry: ReentryStatus | null
  readonly pressure: PressureStatus | null
  readonly v4Shadow: V4ShadowStatus | null
  readonly xenonShadow: XenonShadowStatus | null
}

export interface RunScheduledInput {
  readonly scheduledFor: string
}

export interface DailySleevesRuntime {
  readonly readOpeningHistory: (date: string, signal: AbortSignal) => Promise<OpeningHistory | null>
  readonly sourceRevision: string
  readonly runScorecard: (receipts: DailyReceipts, signal: AbortSignal) => Promise<ScorecardRecord>
}

const stateKeys = {
  openingDueAt: 'openingDueAt',
  openingCapture: 'openingCapture',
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

const scorecardReceipts = async (ctx: restate.ObjectContext, sessionDate: string): Promise<DailyReceipts> => {
  const v4Shadow = await readV4ShadowReceipt(ctx, sessionDate)
  const openingCapture = await ctx.get<OpeningCapture>('opening:' + sessionDate)
  return {
    sessionDate,
    ...(v4Shadow === null ? {} : { v4Shadow }),
    ...(openingCapture === null ? {} : { openingCapture }),
  }
}

const isoDatePattern = /^\d{4}-\d{2}-\d{2}$/
const isIsoDate = (value: unknown): value is string => typeof value === 'string' && isoDatePattern.test(value)

const scorecardSessionDate = (record: ScorecardRecord | null): string | null => {
  if (record === null) return null
  if (isIsoDate(record.intraday?.date)) return record.intraday.date
  if (record.scorecard !== null && typeof record.scorecard === 'object' && 'sessions' in record.scorecard) {
    const sessions = (record.scorecard as { readonly sessions?: unknown }).sessions
    if (Array.isArray(sessions)) {
      let maxDate: string | null = null
      for (const entry of sessions) {
        if (entry !== null && typeof entry === 'object' && 'date' in entry) {
          const date = (entry as { readonly date?: unknown }).date
          if (isIsoDate(date) && (maxDate === null || date > maxDate)) maxDate = date
        }
      }
      if (maxDate !== null) return maxDate
    }
  }
  if (isIsoDate(record.xenonShadowDay?.sessionDate)) return record.xenonShadowDay.sessionDate
  if (isIsoDate(record.v4ShadowDay?.date)) return record.v4ShadowDay.date
  if (isIsoDate(record.reentryDay?.date)) return record.reentryDay.date
  if (record.pressureDay != null && 'open' in record.pressureDay) {
    const openDate = record.pressureDay.open.slice(0, 10)
    if (isIsoDate(openDate)) return openDate
  }
  return null
}

const isSupersededByNewerSession = async (
  ctx: restate.ObjectContext,
  sessionDate: string,
  scheduledMs?: number,
): Promise<boolean> => {
  const [storedDate, latestScorecard] = await Promise.all([
    ctx.get<string>(stateKeys.latestScorecardSessionDate),
    ctx.get<ScorecardRecord>(stateKeys.latestScorecard),
  ])
  const recordDate = scorecardSessionDate(latestScorecard)
  const latestDate =
    latestScorecard === null
      ? null
      : isIsoDate(storedDate) && recordDate !== null
        ? storedDate > recordDate
          ? storedDate
          : recordDate
        : (recordDate ?? (isIsoDate(storedDate) ? storedDate : null))
  if (latestDate !== null) return sessionDate < latestDate
  if (scheduledMs === undefined) return false
  // Pre-upgrade fallback when latestScorecard had no structured date and no latestScorecardSessionDate.
  for (const timestamp of [await ctx.get<string>(stateKeys.lastRunAt), latestScorecard?.ranAt ?? null]) {
    if (timestamp === null) continue
    const ms = Date.parse(timestamp)
    if (Number.isFinite(ms) && ms > scheduledMs && accountTradingDate(timestamp) > sessionDate) return true
  }
  return false
}

const storeScorecard = (ctx: restate.ObjectContext, sessionDate: string, record: ScorecardRecord) => {
  ctx.set(stateKeys.latestScorecard, record)
  ctx.set(stateKeys.latestScorecardSessionDate, sessionDate)
  if (record.ok && record.intraday?.date === sessionDate) ctx.set('intraday:' + sessionDate, record.intraday)
  if (record.ok && record.xenonShadowDay?.sessionDate === sessionDate) {
    ctx.set('xenonShadowDay:' + sessionDate, record.xenonShadowDay)
  }
}

const executeDailySession = async (ctx: restate.ObjectContext, runtime: DailySleevesRuntime, sessionDate: string) => {
  const signal = ctx.request().attemptCompletedSignal
  const receipts = await scorecardReceipts(ctx, sessionDate)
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

type XenonShadowStatus =
  | XenonShadowReport
  | {
      readonly mode: 'shadow'
      readonly grantsLiveCapitalAuthority: false
      readonly session: string
      readonly blocked: 'evidence' | 'continuity'
    }
const xenonShadowTrackKey = 'xenonShadow:' + xenonShadowPolicy.hash
const settleXenonShadow = async (
  ctx: restate.ObjectContext,
  record: ScorecardRecord,
  frozenAt: string,
  revision: string,
) => {
  const intraday = record.intraday
  const day = record.xenonShadowDay
  if (intraday == null || day == null) return
  try {
    const complete =
      day.sessionDate === intraday.date &&
      day.liveBridge.netRealizedMicros === intraday.netRealizedMicros &&
      !intraday.alerts.includes('NO_SESSION_CONTROLLER_PASSES') &&
      !intraday.alerts.includes('POST_REGULAR_CLOSE_ACTIVITY') &&
      !intraday.alerts.includes('REGULAR_CLOSE_BREACH')
    const stored = complete ? await ctx.get<XenonShadowTrack>(xenonShadowTrackKey) : null
    if (
      stored !== null &&
      (typeof stored !== 'object' ||
        !Array.isArray(stored.observations) ||
        typeof stored.lastFrozenAt !== 'string' ||
        typeof stored.historyHash !== 'string' ||
        typeof stored.policy !== 'string' ||
        typeof stored.accountHash !== 'string')
    ) {
      throw new Error('corrupted xenonShadow track')
    }
    const result = complete ? learnXenonShadow(stored, day, frozenAt, revision) : null
    if (result !== null) ctx.set(xenonShadowTrackKey, result.track)
    const status: XenonShadowStatus = result?.report ?? {
      mode: 'shadow',
      grantsLiveCapitalAuthority: false,
      session: intraday.date,
      blocked: complete ? 'continuity' : 'evidence',
    }
    ctx.set('latestXenonShadow', status)
    ctx.set(xenonShadowTrackKey + ':' + intraday.date, status)
  } catch {
    const status: XenonShadowStatus = {
      mode: 'shadow',
      grantsLiveCapitalAuthority: false,
      session: intraday.date,
      blocked: 'evidence',
    }
    ctx.set('latestXenonShadow', status)
    ctx.set(xenonShadowTrackKey + ':' + intraday.date, status)
  }
}

const armNextWeekdayRun = async (ctx: restate.ObjectContext) => {
  if (ctx.key !== dailyOwner) throw new restate.TerminalError('The evening schedule requires the daily owner')
  const nowMs = await ctx.date.now()
  const next = nextWeekdayEveningRunMs(nowMs)
  // An evening timer can already be armed when a new revision adds the opening capture.
  const day = readNewYorkParts(Date.parse(next.scheduledFor))
  const at = newYorkWallClockToUtcMs(day.year, day.month, day.day, 9, 15)
  const scheduledFor = new Date(at).toISOString()
  if (nowMs < at + 15 * 60_000 && (await ctx.get<string>(stateKeys.openingDueAt)) !== scheduledFor) {
    ctx.set(stateKeys.openingDueAt, scheduledFor)
    ctx.genericSend({
      service: baynDailySleevesName,
      method: 'captureOpeningHistory',
      key: dailyOwner,
      parameter: { scheduledFor },
      inputSerde: scheduledInputSerde,
      delay: Math.max(0, at - nowMs),
      idempotencyKey: 'opening-history-' + scheduledFor,
    })
  }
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
  captureOpeningHistory: async (ctx: restate.ObjectContext, input: RunScheduledInput) => {
    if (
      ctx.key !== dailyOwner ||
      typeof input?.scheduledFor !== 'string' ||
      (await ctx.get(stateKeys.openingDueAt)) !== input.scheduledFor
    )
      return
    const sessionDate = accountTradingDate(input.scheduledFor)
    const key = 'opening:' + sessionDate
    if ((await ctx.get(key)) !== null) return
    const at = Date.parse(input.scheduledFor)
    let now = await ctx.date.now()
    if (!Number.isFinite(at) || at - now > earlyDeliveryGraceMs) return
    if (now < at) now = await sleepUntilDue(ctx, at)
    const open = at + 15 * 60_000
    const source = { sessionDate, sourceRevision: runtime.sourceRevision }
    const signal = ctx.request().attemptCompletedSignal
    const capture: OpeningCapture =
      now >= open
        ? { ...source, status: 'LATE' }
        : await ctx.run(
            'opening-history',
            async (): Promise<OpeningCapture> => {
              try {
                const history = await runtime.readOpeningHistory(sessionDate, signal)
                if (history === null) return { ...source, status: 'CLOSED' }
                if (history.prior.some((bar) => bar.ingested < at || bar.ingested >= open))
                  return { ...source, status: 'LATE' }
                return { ...source, status: 'READY', history, historyHash: historyDigest(history) }
              } catch {
                return { ...source, status: 'READ_FAILED' }
              }
            },
            { maxRetryAttempts: 1 },
          )
    ctx.set(key, capture)
    ctx.set(stateKeys.openingCapture, summarizeCapture(capture))
  },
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
    ctx.genericSend({
      service: shadowService,
      method: 'ensureScheduled',
      key: shadowKey,
      parameter: {},
      inputSerde: restate.serde.json.schema<Record<string, never>>({ type: 'object', additionalProperties: false }),
      idempotencyKey: `ensure-scheduled-${shadowService}-${shadowKey}`,
    })
    ctx.genericSend({
      service: v4ShadowService,
      method: 'ensureScheduled',
      key: v4ShadowKey,
      parameter: {},
      inputSerde: restate.serde.json.schema<Record<string, never>>({ type: 'object', additionalProperties: false }),
      idempotencyKey: `ensure-scheduled-${v4ShadowService}-${v4ShadowKey}`,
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
  v4ShadowResult: restate.handlers.object.shared(
    async (ctx: restate.ObjectSharedContext, input: { session: string }): Promise<V4ShadowStatus | null> => {
      if (ctx.key !== dailyOwner || typeof input?.session !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(input.session))
        return null
      return ctx.get<V4ShadowStatus>(v4ShadowTrackKey + ':' + input.session)
    },
  ),
  xenonShadowResult: restate.handlers.object.shared(
    async (ctx: restate.ObjectSharedContext, input: { session: string }): Promise<XenonShadowStatus | null> => {
      if (ctx.key !== dailyOwner || typeof input?.session !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(input.session))
        return null
      return ctx.get<XenonShadowStatus>(xenonShadowTrackKey + ':' + input.session)
    },
  ),
  xenonShadowDayResult: restate.handlers.object.shared(
    async (ctx: restate.ObjectSharedContext, input: { session: string }): Promise<XenonShadowDay | null> => {
      if (ctx.key !== dailyOwner || typeof input?.session !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(input.session))
        return null
      return ctx.get<XenonShadowDay>('xenonShadowDay:' + input.session)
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
    const receipts = await scorecardReceipts(ctx, sessionDate)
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
      await settleV4Shadow(ctx, record, new Date(finished).toISOString(), runtime.sourceRevision)
      await settleXenonShadow(ctx, record, new Date(finished).toISOString(), runtime.sourceRevision)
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
      (await isSupersededByNewerSession(ctx, sessionDate, scheduledMs))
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
      openingDueAt: await ctx.get<string>(stateKeys.openingDueAt),
      openingCapture: await ctx.get<ReturnType<typeof summarizeCapture>>(stateKeys.openingCapture),
      nextScheduledFor: (await ctx.get<string>(stateKeys.nextScheduledFor)) ?? null,
      lastRunAt: (await ctx.get<string>(stateKeys.lastRunAt)) ?? null,
      latestScorecard: (await ctx.get<ScorecardRecord>(stateKeys.latestScorecard)) ?? null,
      scorecardRefresh: (await ctx.get<ScorecardRefresh>(stateKeys.scorecardRefresh)) ?? null,
      reentry: await ctx.get<ReentryStatus>('latestReentry'),
      pressure: await ctx.get<PressureStatus>('latestPressure'),
      v4Shadow: await ctx.get<V4ShadowStatus>('latestV4Shadow'),
      xenonShadow: await ctx.get<XenonShadowStatus>('latestXenonShadow'),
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
