import { Effect } from 'effect'
import { measureV53Ct50Shadow } from '@/src/forward-performance/v53-ct50-shadow'
import type { AuditSession } from '@/tools/reports/live-profitability/evidence'
import {
  analyzeProfitability,
  paperTouch,
  type ClosedEpisode,
} from '@/tools/reports/live-profitability/live-profitability-audit-core'
import { measureReentries } from './reentry'
import { measurePressure } from './pressure'
import { measureV51Shadow } from './v51-shadow'
import { measureV52Shadow } from './v52-shadow'
import { measureV4Shadow, type V4ShadowSessionReceipt } from './v4-shadow'
import { buildScorecard, scorecardError } from '@/tools/reports/scorecard/multi-horizon-scorecard-core'
import { readPaperDay } from '@/tools/reports/scorecard/runner'
import { v53ShadowOneMinBars } from './intraday-shadow/market'
import { paperFillQuotes } from './intraday-shadow/quotes'

export interface DailyReceipts {
  readonly sessionDate: string
  readonly core?: unknown
  readonly canary?: unknown
  readonly v3?: unknown
  readonly v4Shadow?: V4ShadowSessionReceipt | null
}

const atMostOne = (value: unknown) => (value === undefined ? [] : [value])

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
  const episodes: ClosedEpisode[] = []
  const audit = analyzeProfitability(input, (episode) => episodes.push(episode))
  const scorecard = yield* Effect.fromResult(
    buildScorecard(
      {
        intraday: [audit],
        executionQuality,
        macroCore: atMostOne(receipts.core),
        macroCanary: atMostOne(receipts.canary),
        macroV3: atMostOne(receipts.v3),
      },
      daily,
    ),
  )

  // Price the separate comparisons only after the official scorecard is final.
  const { date, asOf, metrics, evidence, positions, bySleeve, extraCostSensitivity, alerts } = audit.sessions[0]!
  const flatToFlat =
    evidence.eodEvidence &&
    positions.every(
      (row) => row.openingQuantity === '0' && row.lastLedgerQuantity === '0' && row.lastBrokerQuantity === '0',
    )
  const { sip, v53Ct50Shadow } = yield* Effect.all(
    {
      sip: compareFills(session),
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
    ...(v53Ct50Shadow === null ? {} : { v53Ct50Shadow }),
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
