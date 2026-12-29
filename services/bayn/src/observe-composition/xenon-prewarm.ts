import { Cause, Clock, Duration, Effect, Option, Result } from 'effect'

import { BrokerRead, type BrokerReadShape } from '../broker/alpaca/model'
import { marketCalendarQueryFromSession } from '../cycle/runner/calendar-decisions'
import { retryableOperationalError, type OperationalError } from '../errors'
import { v52EquityMarketProfile as market } from '../jev/markets'
import { isXenonProtocol } from '../jev/protocol-features'
import { XenonHistorySource, type XenonHistoryPrewarmOutcome } from '../market-data/intraday/xenon-history'
import { marketHoursAreCanonical, regularEquitySessions } from '../market-hours'
import {
  isIntradayAlphaRuntime,
  isRepeatedMomentumRuntime,
  strategyTradingProtocol,
  type StrategyRuntime,
} from '../strategy'
import { withObservedStage } from '../telemetry'
import { accountTradingDate, utcInstantFromEpochMillis } from '../time'
import { compareCodePoint } from '../compare'

export type XenonPrewarmPhase =
  | 'Idle'
  | 'WarmedUnverified'
  | 'VerifyingPreOpen'
  | 'VerifiedForSession'
  | 'DegradedStaleAtOpen'

export const classifyXenonPrewarmState = (input: {
  readonly alreadyCached: boolean
  readonly inPreOpenVerifyWindow: boolean
  readonly openReached: boolean
  readonly verifiedForSession: boolean
}): XenonPrewarmPhase => {
  if (input.verifiedForSession) return 'VerifiedForSession'
  if (!input.alreadyCached) return 'Idle'
  if (input.openReached) return 'DegradedStaleAtOpen'
  if (input.inPreOpenVerifyWindow) return 'VerifyingPreOpen'
  return 'WarmedUnverified'
}

export const defaultXenonPrewarmAttemptTimeoutMs = 20_000
export const defaultXenonPrewarmRetryDelayMs = 60_000
export const defaultXenonPrewarmPollIntervalMs = 5 * 60_000
export const defaultXenonPrewarmPreOpenVerifyLeadMs = 10 * 60_000
// Alpaca updatedBars arrive up to ~100s after bar close (see bar-publication.ts); wait 5m before rolling over.
export const defaultXenonPrewarmPostCloseSettleMs = 5 * 60_000

export interface XenonPrewarmOptions {
  readonly attemptTimeoutMs?: number
  readonly retryDelayMs?: number
  readonly pollIntervalMs?: number
  readonly preOpenVerifyLeadMs?: number
  readonly postCloseSettleMs?: number
  readonly verifiedPreOpenSessions?: Set<string>
}

export type XenonPrewarmResult =
  | { readonly _tag: 'Skipped'; readonly reason: 'strategy-not-xenon' | 'source-unavailable' }
  | {
      readonly _tag: 'Deferred'
      readonly sessionDate: string
      readonly sessionOpenAt: string
      readonly sessionCloseAt: string
      readonly readyAtMs: number
      readonly reason: 'prior-session-settling'
    }
  | {
      readonly _tag: 'AlreadyWarm'
      readonly sessionDate: string
      readonly sessionOpenAt: string
      readonly sessionCloseAt: string
    }
  | {
      readonly _tag: 'Warmed'
      readonly sessionDate: string
      readonly sessionOpenAt: string
      readonly sessionCloseAt: string
      readonly outcome: XenonHistoryPrewarmOutcome
    }
  | {
      readonly _tag: 'Failed'
      readonly sessionDate?: string
      readonly reason: 'calendar-unavailable' | 'session-unavailable' | 'timeout' | 'load-failed'
      readonly message: string
    }

export const isXenonPrewarmStrategy = (strategy: StrategyRuntime): boolean =>
  strategy.definition.name === 'jev' &&
  strategy.definition.holdingPeriod === 'INTRADAY' &&
  !isIntradayAlphaRuntime(strategy) &&
  !isRepeatedMomentumRuntime(strategy) &&
  isXenonProtocol(strategyTradingProtocol(strategy))

export interface UpcomingXenonSession {
  readonly date: string
  readonly openAt: string
  readonly closeAt: string
  readonly mostRecentClosed?: {
    readonly date: string
    readonly closeAt: string
  }
}

export const resolveUpcomingXenonSession = (
  marketCalendar: BrokerReadShape['marketCalendar'],
  nowMs: number,
): Effect.Effect<UpcomingXenonSession, OperationalError> =>
  Effect.gen(function* () {
    const todayEt = accountTradingDate(utcInstantFromEpochMillis(nowMs))
    const queryResult = marketCalendarQueryFromSession(todayEt)
    if (Result.isFailure(queryResult)) {
      return yield* retryableOperationalError({
        component: 'market-data',
        operation: 'xenon-prewarm',
        message: 'Could not derive forward market calendar query for Xenon prewarm',
        cause: queryResult.failure,
      })
    }
    const { value } = yield* marketCalendar(queryResult.success).pipe(
      Effect.mapError((cause) =>
        retryableOperationalError({
          component: 'market-data',
          operation: 'xenon-prewarm',
          message: 'Forward market calendar read failed during Xenon prewarm',
          cause,
        }),
      ),
    )
    if (!marketHoursAreCanonical(value)) {
      return yield* retryableOperationalError({
        component: 'market-data',
        operation: 'xenon-prewarm',
        message: 'Forward market calendar is not canonical during Xenon prewarm',
      })
    }
    const sessions = regularEquitySessions(value)
    const upcoming = sessions
      .filter((session) => Date.parse(session.closeAt) > nowMs)
      .toSorted((left, right) => compareCodePoint(left.date, right.date))[0]
    if (upcoming === undefined) {
      return yield* retryableOperationalError({
        component: 'market-data',
        operation: 'xenon-prewarm',
        message: 'No upcoming regular equity session found for Xenon prewarm',
      })
    }
    const recentClosed = sessions
      .filter((session) => Date.parse(session.closeAt) <= nowMs)
      .toSorted((left, right) => compareCodePoint(right.date, left.date))[0]
    return {
      date: upcoming.date,
      openAt: upcoming.openAt,
      closeAt: upcoming.closeAt,
      ...(recentClosed === undefined
        ? {}
        : { mostRecentClosed: { date: recentClosed.date, closeAt: recentClosed.closeAt } }),
    }
  })

const logPrewarmFailure = (
  result: Extract<XenonPrewarmResult, { readonly _tag: 'Failed' }>,
  retainingWarmSnapshot = false,
): Effect.Effect<Extract<XenonPrewarmResult, { readonly _tag: 'Failed' }>> =>
  Effect.logWarning(
    retainingWarmSnapshot
      ? 'Xenon pre-open history refresh failed; retaining previously warmed snapshot'
      : 'Xenon history prewarm attempt failed; on-demand fallback remains armed',
  ).pipe(
    Effect.annotateLogs({
      service: 'bayn',
      ...(result.sessionDate === undefined ? {} : { targetSessionDate: result.sessionDate }),
      reason: result.reason,
      error: result.message,
    }),
    Effect.as(result),
  )

const maxRetainedVerifiedSessions = 16

const rememberBoundedSession = (sessions: Set<string> | undefined, sessionDate: string): void => {
  if (sessions === undefined) return
  sessions.delete(sessionDate)
  sessions.add(sessionDate)
  while (sessions.size > maxRetainedVerifiedSessions) {
    const oldest = sessions.keys().next().value
    if (oldest === undefined) break
    sessions.delete(oldest)
  }
}

const logPreOpenReadinessVerified = (
  session: UpcomingXenonSession,
  nowMs: number,
  verifiedPreOpenSessions: Set<string> | undefined,
  refreshed: boolean,
): Effect.Effect<void> => {
  const openMs = Date.parse(session.openAt)
  if (nowMs >= openMs || verifiedPreOpenSessions?.has(session.date) === true) return Effect.void
  rememberBoundedSession(verifiedPreOpenSessions, session.date)
  return Effect.logInfo('Xenon pre-open history readiness verified').pipe(
    Effect.annotateLogs({
      service: 'bayn',
      sessionDate: session.date,
      sessionOpenAt: session.openAt,
      msBeforeOpen: Math.max(0, openMs - nowMs),
      warm: true,
      refreshed,
    }),
  )
}

export const runXenonHistoryPrewarmOnce = (
  options: Pick<
    XenonPrewarmOptions,
    'attemptTimeoutMs' | 'preOpenVerifyLeadMs' | 'postCloseSettleMs' | 'verifiedPreOpenSessions'
  > = {},
): Effect.Effect<XenonPrewarmResult, never, BrokerRead> =>
  Effect.gen(function* () {
    const source = yield* Effect.serviceOption(XenonHistorySource)
    if (Option.isNone(source)) return { _tag: 'Skipped', reason: 'source-unavailable' } as const

    const brokerRead = yield* BrokerRead
    const nowMs = yield* Clock.currentTimeMillis
    const attemptTimeoutMs = options.attemptTimeoutMs ?? defaultXenonPrewarmAttemptTimeoutMs
    const preOpenVerifyLeadMs = options.preOpenVerifyLeadMs ?? defaultXenonPrewarmPreOpenVerifyLeadMs
    const postCloseSettleMs = options.postCloseSettleMs ?? defaultXenonPrewarmPostCloseSettleMs

    // Uses brokerRead.marketCalendar so the forward session calendar cache is warmed and shared.
    const sessionOutcome = yield* resolveUpcomingXenonSession(brokerRead.marketCalendar, nowMs).pipe(
      Effect.timeoutOption(Duration.millis(attemptTimeoutMs)),
      Effect.result,
    )
    if (Result.isFailure(sessionOutcome)) {
      const error = sessionOutcome.failure
      const reason = error.message.includes('No upcoming regular equity session')
        ? 'session-unavailable'
        : 'calendar-unavailable'
      return yield* logPrewarmFailure({ _tag: 'Failed', reason, message: error.message })
    }
    if (Option.isNone(sessionOutcome.success)) {
      return yield* logPrewarmFailure({
        _tag: 'Failed',
        reason: 'timeout',
        message: `Xenon prewarm calendar resolution timed out after ${attemptTimeoutMs}ms`,
      })
    }
    const session = sessionOutcome.success.value
    const openMs = Date.parse(session.openAt)
    const inPreOpenVerifyWindow = nowMs >= openMs - preOpenVerifyLeadMs && nowMs < openMs
    const alreadyCached = source.value.cachedSessionDate?.() === session.date

    if (!alreadyCached && session.mostRecentClosed !== undefined) {
      const readyAtMs = Date.parse(session.mostRecentClosed.closeAt) + postCloseSettleMs
      if (nowMs < readyAtMs) {
        yield* Effect.logInfo('Deferring Xenon history prewarm until prior session bar publication settles').pipe(
          Effect.annotateLogs({
            service: 'bayn',
            targetSessionDate: session.date,
            priorSessionDate: session.mostRecentClosed.date,
            readyAt: utcInstantFromEpochMillis(readyAtMs),
          }),
        )
        return {
          _tag: 'Deferred',
          sessionDate: session.date,
          sessionOpenAt: session.openAt,
          sessionCloseAt: session.closeAt,
          readyAtMs,
          reason: 'prior-session-settling',
        } as const
      }
    }

    const verifiedForSession = options.verifiedPreOpenSessions?.has(session.date) === true
    const phase = classifyXenonPrewarmState({
      alreadyCached,
      inPreOpenVerifyWindow,
      openReached: nowMs >= openMs,
      verifiedForSession,
    })
    const forceRefresh = phase === 'VerifyingPreOpen'
    if (alreadyCached && !forceRefresh) {
      if (phase === 'DegradedStaleAtOpen') {
        yield* Effect.logWarning('Xenon history entered market open with unverified cached snapshot').pipe(
          Effect.annotateLogs({
            service: 'bayn',
            sessionDate: session.date,
            sessionOpenAt: session.openAt,
            msAfterOpen: Math.max(0, nowMs - openMs),
            warm: true,
            verified: false,
          }),
        )
      }
      return {
        _tag: 'AlreadyWarm',
        sessionDate: session.date,
        sessionOpenAt: session.openAt,
        sessionCloseAt: session.closeAt,
      } as const
    }

    // Use fresh calendar reader for the 30-day lookback so makeSessionMarketCalendarRead's forward slot stays warm.
    const priorCalendar = brokerRead.projection?.fresh.marketCalendar ?? brokerRead.marketCalendar
    const loadEffect: Effect.Effect<XenonHistoryPrewarmOutcome, OperationalError> =
      source.value.prewarm !== undefined
        ? source.value.prewarm(session.date, priorCalendar, forceRefresh ? { forceRefresh: true } : undefined)
        : Effect.gen(function* () {
            const startedAt = yield* Clock.currentTimeMillis
            const history = yield* source.value.load(session.date, priorCalendar)
            const finishedAt = yield* Clock.currentTimeMillis
            return {
              sessionDate: session.date,
              status: 'warmed' as const,
              firstPriorSessionDate: history[0]?.sessionDate ?? '',
              lastPriorSessionDate: history.at(-1)?.sessionDate ?? '',
              sessionCount: history.length,
              symbolCount: market.candidateSymbols.length,
              calendarMs: 0,
              queryMs: Math.max(0, finishedAt - startedAt),
              decodeMs: 0,
              totalMs: Math.max(0, finishedAt - startedAt),
            }
          })

    const warmOutcome = yield* loadEffect.pipe(
      withObservedStage('bayn.market-data.xenon-prewarm', {
        dependency: 'clickhouse',
        operation: 'xenon-prewarm',
        diagnosticOnly: true,
      }),
      Effect.timeoutOption(Duration.millis(attemptTimeoutMs)),
      Effect.result,
    )
    if (Result.isFailure(warmOutcome)) {
      return yield* logPrewarmFailure(
        {
          _tag: 'Failed',
          sessionDate: session.date,
          reason: 'load-failed',
          message: warmOutcome.failure.message,
        },
        forceRefresh,
      )
    }
    if (Option.isNone(warmOutcome.success)) {
      return yield* logPrewarmFailure(
        {
          _tag: 'Failed',
          sessionDate: session.date,
          reason: 'timeout',
          message: `Xenon history prewarm timed out after ${attemptTimeoutMs}ms`,
        },
        forceRefresh,
      )
    }

    const outcome = warmOutcome.success.value
    const finishedMs = yield* Clock.currentTimeMillis
    yield* Effect.logInfo(
      forceRefresh
        ? 'Xenon history refreshed for pre-open verification'
        : 'Xenon history prewarmed for trading session',
    ).pipe(
      Effect.annotateLogs({
        service: 'bayn',
        sessionOpenAt: session.openAt,
        msBeforeOpen: Math.max(0, openMs - finishedMs),
        refreshed: forceRefresh,
        ...outcome,
      }),
    )
    if (inPreOpenVerifyWindow || finishedMs >= openMs - preOpenVerifyLeadMs) {
      yield* logPreOpenReadinessVerified(session, finishedMs, options.verifiedPreOpenSessions, forceRefresh)
    }
    return {
      _tag: 'Warmed',
      sessionDate: session.date,
      sessionOpenAt: session.openAt,
      sessionCloseAt: session.closeAt,
      outcome,
    } as const
  })

export const nextXenonPrewarmDelayMs = (
  result: XenonPrewarmResult,
  nowMs: number,
  options: Pick<
    XenonPrewarmOptions,
    'retryDelayMs' | 'pollIntervalMs' | 'preOpenVerifyLeadMs' | 'postCloseSettleMs'
  > = {},
): number | undefined => {
  const retryDelayMs = options.retryDelayMs ?? defaultXenonPrewarmRetryDelayMs
  const pollIntervalMs = options.pollIntervalMs ?? defaultXenonPrewarmPollIntervalMs
  const preOpenVerifyLeadMs = options.preOpenVerifyLeadMs ?? defaultXenonPrewarmPreOpenVerifyLeadMs
  const postCloseSettleMs = options.postCloseSettleMs ?? defaultXenonPrewarmPostCloseSettleMs

  if (result._tag === 'Skipped') return undefined
  if (result._tag === 'Failed') return Math.max(1_000, retryDelayMs)
  if (result._tag === 'Deferred') return Math.max(1_000, result.readyAtMs - nowMs)

  const openMs = Date.parse(result.sessionOpenAt)
  const closeMs = Date.parse(result.sessionCloseAt)
  const preOpenCheckAtMs = openMs - preOpenVerifyLeadMs
  if (nowMs < preOpenCheckAtMs) {
    return Math.min(pollIntervalMs, Math.max(1_000, preOpenCheckAtMs - nowMs))
  }
  if (nowMs < closeMs) {
    return Math.min(pollIntervalMs, Math.max(1_000, closeMs + postCloseSettleMs - nowMs))
  }
  return Math.min(pollIntervalMs, Math.max(1_000, retryDelayMs))
}

export const startXenonHistoryPrewarm = (strategy: StrategyRuntime, options: XenonPrewarmOptions = {}) => {
  if (!isXenonPrewarmStrategy(strategy)) return Effect.void
  const verifiedPreOpenSessions = options.verifiedPreOpenSessions ?? new Set<string>()
  const loop: Effect.Effect<void, never, BrokerRead> = Effect.gen(function* () {
    for (;;) {
      const result = yield* runXenonHistoryPrewarmOnce({
        ...(options.attemptTimeoutMs === undefined ? {} : { attemptTimeoutMs: options.attemptTimeoutMs }),
        ...(options.preOpenVerifyLeadMs === undefined ? {} : { preOpenVerifyLeadMs: options.preOpenVerifyLeadMs }),
        ...(options.postCloseSettleMs === undefined ? {} : { postCloseSettleMs: options.postCloseSettleMs }),
        verifiedPreOpenSessions,
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.failCause(cause)
            : Effect.logWarning('Xenon history prewarm encountered an unexpected error; retrying').pipe(
                Effect.annotateLogs({ service: 'bayn', error: String(cause) }),
                Effect.as<XenonPrewarmResult>({
                  _tag: 'Failed',
                  reason: 'load-failed',
                  message: 'Unexpected error in Xenon history prewarm loop',
                }),
              ),
        ),
      )
      const nowMs = yield* Clock.currentTimeMillis
      const delayMs = nextXenonPrewarmDelayMs(result, nowMs, options)
      if (delayMs === undefined) return
      yield* Effect.sleep(Duration.millis(delayMs))
    }
  })
  return Effect.forkScoped(loop)
}
