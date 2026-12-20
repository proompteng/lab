import { Clock, Effect } from 'effect'
import type { AuditSession } from '@/tools/reports/live-profitability/evidence'
import {
  analyzeProfitability,
  paperTouch,
  type ClosedEpisode,
} from '@/tools/reports/live-profitability/live-profitability-audit-core'
import { tryReadSipShadowParityReport } from '@/tools/market-data/verify-sip-vs-iex-shadow'
import { measureReentries } from './reentry'
import { measurePressure } from './pressure'
import { measureV51Shadow } from './v51-shadow'
import { measureV52Shadow } from './v52-shadow'
import { measureV4Shadow, type V4ShadowSessionReceipt } from './v4-shadow'
import { buildScorecard, scorecardError } from '@/tools/reports/scorecard/multi-horizon-scorecard-core'
import { readPaperDay } from '@/tools/reports/scorecard/runner'
import { paperSessionSipBars } from './intraday-shadow/market'
import { paperFillQuotes } from './intraday-shadow/quotes'

export interface DailyReceipts {
  readonly sessionDate: string
  readonly core?: unknown
  readonly canary?: unknown
  readonly v3?: unknown
  readonly v4Shadow?: V4ShadowSessionReceipt | null
  readonly sip?: unknown
}

const atMostOne = (value: unknown) => (value === undefined ? [] : [value])

const enrichSessionSipBars = (session: AuditSession) => {
  if (
    session.calendar === null ||
    !session.market.bars.some((bar) => bar.feed === 'iex') ||
    session.market.bars.some((bar) => bar.feed === 'sip')
  ) {
    return Effect.succeed(session)
  }
  return paperSessionSipBars(session).pipe(
    Effect.timeout('30 seconds'),
    Effect.match({
      onFailure: () => session,
      onSuccess: (sipBars) => {
        if (sipBars.length === 0) return session
        const seen = new Set(session.market.bars.map((bar) => `${bar.symbol}|${Date.parse(bar.at)}|${bar.feed}`))
        const additions = sipBars.filter((bar) => {
          const key = `${bar.symbol}|${Date.parse(bar.at)}|${bar.feed}`
          if (seen.has(key)) return false
          seen.add(key)
          return true
        })
        if (additions.length === 0) return session
        return {
          ...session,
          market: {
            ...session.market,
            bars: [...session.market.bars, ...additions],
          },
        }
      },
    }),
  )
}

const resolveSipShadowReceipt = (receipts: DailyReceipts, session: AuditSession) => {
  if (receipts.sip !== undefined) return Effect.succeed(receipts.sip)
  if (session.calendar === null) return Effect.succeed(null)
  const calendar = session.calendar
  return Clock.currentTimeMillis.pipe(
    Effect.flatMap((now) =>
      Date.parse(calendar.closeAt) > now
        ? Effect.succeed(null)
        : tryReadSipShadowParityReport({
            date: session.date,
            openAt: calendar.openAt,
            closeAt: calendar.closeAt,
          }),
    ),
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

export const scorePaperDay = Effect.fn('daily-sleeves.scorePaperDay')(function* (
  receipts: DailyReceipts,
  { input, executionQuality, daily, overnightCash, clocks, quoteCuts }: Effect.Success<ReturnType<typeof readPaperDay>>,
) {
  const session = input.sessions[0]
  if (
    session === undefined ||
    input.sessions.length !== 1 ||
    session.date !== receipts.sessionDate ||
    session.date !== daily.date
  )
    return yield* scorecardError('Intraday audit does not match scheduled session', null)
  const enrichedSession = yield* enrichSessionSipBars(session)
  const sipShadow = yield* resolveSipShadowReceipt(receipts, session)
  const episodes: ClosedEpisode[] = []
  const audit = analyzeProfitability({ ...input, sessions: [enrichedSession] }, (episode) => episodes.push(episode))
  const scorecard = yield* Effect.fromResult(
    buildScorecard(
      {
        intraday: [audit],
        executionQuality,
        macroCore: atMostOne(receipts.core),
        macroCanary: atMostOne(receipts.canary),
        macroV3: atMostOne(receipts.v3),
        ...(sipShadow === null || sipShadow === undefined ? {} : { sip: [sipShadow] }),
      },
      daily,
    ),
  )

  // Price the separate comparison only after the official scorecard is final.
  const { date, asOf, metrics, evidence, positions, bySleeve, extraCostSensitivity, alerts } = audit.sessions[0]!
  const intraday = {
    date,
    asOf,
    overnightCash,
    flatToFlat:
      evidence.eodEvidence &&
      positions.every(
        (row) => row.openingQuantity === '0' && row.lastLedgerQuantity === '0' && row.lastBrokerQuantity === '0',
      ),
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
    sip: yield* compareFills(session),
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
    v51ShadowDay: measureV51Shadow(daily.intradayAccountId, session, episodes, clocks),
    v52ShadowDay: measureV52Shadow(daily.intradayAccountId, session, episodes, clocks),
    v4ShadowDay: measureV4Shadow(daily.intradayAccountId, session, intraday, clocks, receipts.v4Shadow ?? null),
  }
})

export type IntradayResult = Effect.Success<ReturnType<typeof scorePaperDay>>['intraday']
export const dailyScorecard = (receipts: DailyReceipts) =>
  readPaperDay(receipts.sessionDate, true).pipe(Effect.flatMap((day) => scorePaperDay(receipts, day)))
