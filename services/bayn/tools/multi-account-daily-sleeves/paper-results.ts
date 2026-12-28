import { Clock, Effect } from 'effect'
import type { HttpClient } from 'effect/http'
import type { ShadowChallengerReceiptLike } from '@/src/forward-performance/prospective-shadow-challenger'
import { measureV53Ct50Shadow } from '@/src/forward-performance/v53-ct50-shadow'
import type { AuditSession } from '@/tools/reports/live-profitability/evidence'
import {
  analyzeProfitability,
  paperTouch,
  type ClosedEpisode,
} from '@/tools/reports/live-profitability/live-profitability-audit-core'
import { tryReadSipShadowParityReport } from '@/tools/market-data/verify-sip-vs-iex-shadow'
import { measureReentries } from './reentry'
import { measurePositionGains } from './position-gains'
import type { readGainQuotes } from './gain-quotes'
import { measureRollingClusterShadow } from './rolling-cluster-shadow'
import { measurePressure } from './pressure'
import { measureV4Shadow, type V4ShadowSessionReceipt } from './v4-shadow'
import {
  buildXenonShadowDay,
  collectXenonShadowChallengers,
  defaultXenonParityMarketReaders,
  isXenonV58Session,
  measureXenonParity,
  type XenonParityMarketReaders,
} from './xenon-shadow'
import { buildScorecard, scorecardError } from '@/tools/reports/scorecard/multi-horizon-scorecard-core'
import { readPaperDay } from '@/tools/reports/scorecard/runner'
import { isClosedWeekdayGap, paperSessionSipBars, v53ShadowOneMinBars } from './intraday-shadow/market'
import { paperFillQuotes } from './intraday-shadow/quotes'

import type { OpeningCapture } from './opening-capture'

export interface DailyReceipts {
  readonly openingCapture?: OpeningCapture
  readonly sessionDate: string
  readonly v4Shadow?: V4ShadowSessionReceipt | null
  readonly sip?: unknown
  readonly shadowChallengers?: readonly ShadowChallengerReceiptLike[]
}

export interface ScorePaperDayOptions<E = unknown, R = HttpClient.HttpClient> {
  readonly gainQuotes?: typeof readGainQuotes
  readonly xenonMarket?: XenonParityMarketReaders<E, R>
}

type SipBarsEnrichmentResult =
  | { readonly session: AuditSession; readonly status: 'skipped' | 'unconfigured' | 'ok' }
  | { readonly session: AuditSession; readonly status: 'unavailable'; readonly reason: string }

const enrichSessionSipBars = (
  session: AuditSession,
): Effect.Effect<SipBarsEnrichmentResult, never, HttpClient.HttpClient> => {
  if (session.calendar === null) {
    return Effect.succeed({ session, status: 'skipped' })
  }
  const retainedSipKeys = new Set(
    session.market.bars.filter((bar) => bar.feed === 'sip').map((bar) => `${bar.symbol}|${Date.parse(bar.at)}`),
  )
  const missingIexBars = session.market.bars.filter(
    (bar) => bar.feed === 'iex' && !retainedSipKeys.has(`${bar.symbol}|${Date.parse(bar.at)}`),
  )
  if (missingIexBars.length === 0) {
    return Effect.succeed({ session, status: 'skipped' })
  }
  return paperSessionSipBars({ ...session, market: { bars: missingIexBars } }).pipe(
    Effect.timeout('30 seconds'),
    Effect.matchEffect({
      onFailure: (error): Effect.Effect<SipBarsEnrichmentResult> => {
        if (error._tag === 'IntradayShadowMarketError' && error.stage === 'config') {
          return Effect.succeed({ session, status: 'unconfigured' })
        }
        const reason = error._tag === 'TimeoutError' ? 'timeout' : error.message
        return Effect.logWarning('SIP 1m bar drift enrichment failed', {
          sessionDate: session.date,
          reason,
        }).pipe(Effect.as({ session, status: 'unavailable', reason }))
      },
      onSuccess: (sipBars): Effect.Effect<SipBarsEnrichmentResult> => {
        if (sipBars.length === 0) return Effect.succeed({ session, status: 'ok' })
        const seen = new Set(session.market.bars.map((bar) => `${bar.symbol}|${Date.parse(bar.at)}|${bar.feed}`))
        const additions = sipBars.filter((bar) => {
          const key = `${bar.symbol}|${Date.parse(bar.at)}|${bar.feed}`
          if (seen.has(key)) return false
          seen.add(key)
          return true
        })
        if (additions.length === 0) return Effect.succeed({ session, status: 'ok' })
        return Effect.succeed({
          status: 'ok',
          session: {
            ...session,
            market: {
              ...session.market,
              bars: [...session.market.bars, ...additions],
            },
          },
        })
      },
    }),
  )
}

type ResolvedSipShadow =
  | { readonly status: 'provided'; readonly receipt: unknown }
  | { readonly status: 'ok'; readonly receipt: unknown }
  | { readonly status: 'pending'; readonly receipt: null }
  | { readonly status: 'unconfigured'; readonly receipt: null }
  | { readonly status: 'unavailable'; readonly receipt: null; readonly reason: string }

const resolveSipShadowReceipt = (
  receipts: DailyReceipts,
  session: AuditSession,
): Effect.Effect<ResolvedSipShadow, never, HttpClient.HttpClient> => {
  if (receipts.sip !== undefined) {
    return Effect.succeed({ status: 'provided', receipt: receipts.sip })
  }
  if (session.calendar === null) {
    return Effect.succeed({ status: 'unconfigured', receipt: null })
  }
  const calendar = session.calendar
  return Clock.currentTimeMillis.pipe(
    Effect.flatMap((now): Effect.Effect<ResolvedSipShadow, never, HttpClient.HttpClient> => {
      if (Date.parse(calendar.closeAt) > now) {
        return Effect.succeed({ status: 'pending', receipt: null })
      }
      return tryReadSipShadowParityReport({
        date: session.date,
        openAt: calendar.openAt,
        closeAt: calendar.closeAt,
      }).pipe(
        Effect.tap((outcome) =>
          outcome.status === 'unavailable'
            ? Effect.logWarning('SIP shadow parity archive read failed', {
                sessionDate: session.date,
                reason: outcome.reason,
              })
            : Effect.void,
        ),
        Effect.map(
          (outcome): ResolvedSipShadow =>
            outcome.status === 'ok'
              ? { status: 'ok', receipt: outcome.report }
              : outcome.status === 'unavailable'
                ? { status: 'unavailable', receipt: null, reason: outcome.reason }
                : { status: 'unconfigured', receipt: null },
        ),
      )
    }),
  )
}

export const compareFills = (session: AuditSession) =>
  paperFillQuotes(session.fills).pipe(
    Effect.timeout('90 seconds'),
    Effect.match({
      onFailure: (error) => ({
        status: 'unavailable' as const,
        reason: error._tag === 'TimeoutError' ? 'timeout' : error.reason,
      }),
      onSuccess: (quotes) => {
        const touch = paperTouch(session, quotes)
        const status =
          session.fills.length === 0
            ? ('empty' as const)
            : touch.coveredFills === session.fills.length
              ? ('complete' as const)
              : ('partial' as const)
        return { status, ...touch }
      },
    }),
  )

// A holiday has no regular close. Preserve the missing EOD evidence and
// verify only the cash movement, never a trading or shadow observation.
const closedDayReceipt = (
  receipts: DailyReceipts,
  session: AuditSession,
  report: ReturnType<typeof analyzeProfitability>['sessions'][number],
  fees: string | undefined,
  overnight: Effect.Success<ReturnType<typeof readPaperDay>>['overnightCash'],
) => {
  const capture = receipts.openingCapture
  if (
    capture?.status !== 'CLOSED' ||
    capture.sessionDate !== session.date ||
    !/^[a-f0-9]{64}$/.test(capture.calendarHash) ||
    !isClosedWeekdayGap(session.date, capture.previousSession, capture.nextSession) ||
    session.calendar !== null ||
    session.expectedSession !== null ||
    receipts.v4Shadow != null
  )
    return undefined

  const cut = session.reconciliation
  const start = Date.parse(session.dayStartAt)
  const end = Date.parse(session.asOf)
  // The overnight audit covers a full New York weekday. Its last in-day
  // reconciliation must cover the entire regular trading window.
  if (
    end - start !== 86_400_000 ||
    cut === null ||
    !cut.exact ||
    !cut.coversActivity ||
    cut.positionCount !== 0 ||
    cut.positions.length !== 0 ||
    cut.positionsAt === null ||
    Date.parse(cut.positionsAt) < start + 16 * 3_600_000 ||
    cut.positionsAt > cut.at ||
    cut.at >= session.asOf ||
    session.entries.length !== 0 ||
    session.orders.length !== 0 ||
    session.fills.length !== 0 ||
    (session.skippedEntries?.length ?? 0) !== 0 ||
    (session.jevEvaluations?.length ?? 0) !== 0 ||
    session.openingPositions.length !== 0 ||
    report.positions.length !== 0 ||
    report.alerts.length !== 0 ||
    session.missingFillEvents !== 0 ||
    session.unverifiedDecisions !== 0
  )
    return undefined

  if (
    session.pendingFees !== 0 ||
    session.postedFeeDebitMicros !== '0' ||
    report.metrics.directFeesMicros !== '0' ||
    report.metrics.netRealizedMicros !== '0' ||
    session.openingEquityMicros === null ||
    overnight === null ||
    Date.parse(overnight.reconciledAt) < end ||
    fees === undefined ||
    !/^\d+$/.test(fees) ||
    BigInt(session.openingEquityMicros) - BigInt(fees) !== BigInt(overnight.cashMicros)
  )
    return undefined
  return {
    previousSession: capture.previousSession,
    nextSession: capture.nextSession,
    calendarHash: capture.calendarHash,
    priorSessionPostedFeeDebitMicros: fees,
  }
}

export const scorePaperDay = Effect.fn('daily-sleeves.scorePaperDay')(function* (
  receipts: DailyReceipts,
  {
    input,
    executionQuality,
    daily,
    overnightCash,
    clocks,
    quoteCuts,
    openingObserve,
    rollingXenonCostShadow,
    closedDayFees,
  }: Effect.Success<ReturnType<typeof readPaperDay>>,
  options?: ScorePaperDayOptions,
) {
  const session = input.sessions[0]
  if (
    session === undefined ||
    input.sessions.length !== 1 ||
    session.date !== receipts.sessionDate ||
    session.date !== daily.date
  )
    return yield* scorecardError('Intraday audit does not match scheduled session', null)
  const enriched = yield* enrichSessionSipBars(session)
  const sipShadow = yield* resolveSipShadowReceipt(receipts, session)
  const episodes: ClosedEpisode[] = []
  const audit = analyzeProfitability({ ...input, sessions: [enriched.session] }, (episode) => episodes.push(episode))
  const analyzedSession = audit.sessions[0]!
  const isXenon = isXenonV58Session(daily.strategyProtocol, session)
  const xenonParity = isXenon
    ? yield* measureXenonParity(
        session,
        analyzedSession,
        episodes,
        daily.strategyProtocol,
        options?.xenonMarket ?? (defaultXenonParityMarketReaders as unknown as XenonParityMarketReaders<unknown>),
      )
    : null
  const shadowChallengers = [...(receipts.shadowChallengers ?? []), ...collectXenonShadowChallengers(xenonParity)]
  const scorecard = yield* Effect.fromResult(
    buildScorecard(
      {
        intraday: [audit],
        executionQuality,
        ...(sipShadow.receipt === null || sipShadow.receipt === undefined ? {} : { sip: [sipShadow.receipt] }),
        ...(shadowChallengers.length === 0 ? {} : { shadowChallengers }),
      },
      daily,
    ),
  )

  const xenonShadowDay =
    isXenon && xenonParity !== null
      ? buildXenonShadowDay({
          accountId: daily.intradayAccountId,
          strategyProtocol: daily.strategyProtocol,
          nextOpen: clocks?.nextOpen ?? null,
          analyzed: analyzedSession,
          parity: xenonParity,
          shadowComparison: 'shadowComparison' in scorecard ? (scorecard.shadowComparison ?? null) : null,
          extraChallengers: receipts.shadowChallengers ?? [],
        })
      : null

  // Price the separate comparisons only after the official scorecard is final.
  const { date, asOf, metrics, evidence, positions, bySleeve, extraCostSensitivity, alerts } = analyzedSession
  const flatToFlat =
    evidence.eodEvidence &&
    positions.every(
      (row) => row.openingQuantity === '0' && row.lastLedgerQuantity === '0' && row.lastBrokerQuantity === '0',
    )
  const { sip, v53Ct50Shadow, positionGains } = yield* Effect.all(
    {
      sip: compareFills(session),
      positionGains: measurePositionGains(
        daily.strategyProtocol,
        session,
        analyzedSession,
        episodes,
        flatToFlat,
        options?.gainQuotes,
        clocks?.positionMarks,
      ),
      v53Ct50Shadow: measureV53Ct50Shadow(
        daily.intradayAccountId,
        { ...session, flatToFlat, evidence },
        episodes,
        clocks,
        v53ShadowOneMinBars,
      ),
    },
    { concurrency: 2 },
  )
  const closedDay = closedDayReceipt(receipts, session, analyzedSession, closedDayFees, overnightCash)
  const rollingClusterShadow = measureRollingClusterShadow({
    strategyProtocol: daily.strategyProtocol,
    session,
    audit: analyzedSession,
    episodes,
    clocks,
    flatToFlat,
    overnightCash,
  })
  const intraday = {
    date,
    asOf,
    overnightCash,
    flatToFlat,
    extraCostSensitivity,
    alerts,
    entries: metrics.entries,
    fills: metrics.fills,
    realizedMicros: metrics.realizedMicros,
    netRealizedMicros: metrics.netRealizedMicros,
    tradedNotionalMicros: metrics.tradedNotionalMicros,
    unallocatedPostedFeesMicros: metrics.unallocatedPostedFeesMicros,
    evidence,
    bySleeve: bySleeve.map(({ sleeve, entries, fills, netRealizedMicros, tradedNotionalMicros }) => ({
      sleeve,
      entries,
      fills,
      netRealizedMicros,
      tradedNotionalMicros,
    })),
    sip,
    ...(closedDay === undefined ? {} : { closedDay }),
    ...(v53Ct50Shadow === null ? {} : { v53Ct50Shadow }),
    ...(openingObserve === undefined ? {} : { openingObserve }),
    ...(rollingXenonCostShadow === undefined ? {} : { rollingXenonCostShadow }),
    ...(positionGains === undefined ? {} : { positionGains }),
    ...(rollingClusterShadow === undefined ? {} : { rollingClusterShadow }),
    ...(analyzedSession.evidenceDriftShadow === undefined
      ? {}
      : { evidenceDriftShadow: analyzedSession.evidenceDriftShadow }),
    ...(xenonShadowDay === null
      ? {}
      : {
          xenonParityShadow: xenonShadowDay.parity,
          selfLearningFeedback: xenonShadowDay.selfLearningFeedback,
          shadowCompoundingSession: xenonShadowDay.shadowSession,
        }),
    ...(enriched.status === 'unavailable'
      ? { sipBars: { status: 'unavailable' as const, reason: enriched.reason } }
      : {}),
    ...(sipShadow.status === 'unavailable'
      ? { sipShadow: { status: 'unavailable' as const, reason: sipShadow.reason } }
      : {}),
  }
  const pressureDay =
    overnightCash !== null && session.calendar !== null && clocks?.nextOpen != null
      ? yield* measurePressure(quoteCuts, session.calendar, clocks.nextOpen, daily.intradayAccountId)
      : null
  return {
    scorecard,
    intraday,
    pressureDay,
    reentryDay: measureReentries(daily.intradayAccountId, session, episodes, clocks),
    v4ShadowDay: measureV4Shadow(daily.intradayAccountId, session, intraday, clocks, receipts.v4Shadow ?? null),
    xenonShadowDay,
  }
})

export type IntradayResult = Effect.Success<ReturnType<typeof scorePaperDay>>['intraday']
export const dailyScorecard = (receipts: DailyReceipts) =>
  readPaperDay(receipts.sessionDate, receipts).pipe(Effect.flatMap((day) => scorePaperDay(receipts, day)))
