import { Effect } from 'effect'

import { afterDirectFees } from '@/tools/reports/live-profitability/evidence'
import {
  analyzeProfitability,
  type ClosedEpisode,
} from '@/tools/reports/live-profitability/live-profitability-audit-core'
import { buildScorecard, scorecardError } from '@/tools/reports/scorecard/multi-horizon-scorecard-core'
import { readPaperDay } from '@/tools/reports/scorecard/runner'

import type { readGainQuotes } from './gain-quotes'
import { measurePositionGains } from './position-gains'

export interface DailyReceipts {
  readonly sessionDate: string
}

export interface ScorePaperDayOptions {
  readonly gainQuotes?: typeof readGainQuotes
}

export const scorePaperDay = Effect.fn('daily-sleeves.scorePaperDay')(function* (
  receipts: DailyReceipts,
  { input, executionQuality, daily, overnightCash, clocks }: Effect.Success<ReturnType<typeof readPaperDay>>,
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

  const episodes: ClosedEpisode[] = []
  const audit = analyzeProfitability(input, (episode) => episodes.push(episode))
  const analyzedSession = audit.sessions[0]!
  const scorecard = yield* Effect.fromResult(buildScorecard({ intraday: [audit], executionQuality }, daily))
  const scored = scorecard.sessions.find((row) => row.date === session.date)
  if (scored?.trading === undefined) return yield* scorecardError('Missing scheduled session economics', null)

  const { date, asOf, metrics, evidence, positions, bySleeve, extraCostSensitivity, alerts } = analyzedSession
  const flatToFlat =
    evidence.eodEvidence &&
    positions.every(
      (row) => row.openingQuantity === '0' && row.lastLedgerQuantity === '0' && row.lastBrokerQuantity === '0',
    )
  const positionGains = yield* measurePositionGains(
    daily.strategyProtocol,
    session,
    analyzedSession,
    episodes,
    flatToFlat,
    options?.gainQuotes,
    clocks,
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
    directFeesMicros: metrics.directFeesMicros,
    netRealizedMicros: scored.netMicros,
    strategyProtocolHashes: scored.strategyProtocolHashes ?? [],
    feeSettlementStatus: scored.trading.feeSettlementStatus,
    lastCashFeePostedAt: scored.trading.lastCashFeePostedAt,
    ...(scored.trading.byBasket === undefined ? {} : { byBasket: scored.trading.byBasket }),
    ...(scored.trading.byPolicy === undefined ? {} : { byPolicy: scored.trading.byPolicy }),
    tradedNotionalMicros: metrics.tradedNotionalMicros,
    unallocatedPostedFeesMicros: metrics.unallocatedPostedFeesMicros,
    evidence,
    bySleeve: bySleeve.map(({ sleeve, entries, fills, realizedMicros, directFeesMicros, tradedNotionalMicros }) => ({
      sleeve,
      entries,
      fills,
      realizedMicros,
      directFeesMicros,
      afterDirectFeesMicros: afterDirectFees(realizedMicros, directFeesMicros),
      tradedNotionalMicros,
    })),
    ...(positionGains === undefined ? {} : { positionGains }),
  }

  return { scorecard, intraday }
})

export type IntradayResult = Effect.Success<ReturnType<typeof scorePaperDay>>['intraday']

export const dailyScorecard = (receipts: DailyReceipts) =>
  readPaperDay(receipts.sessionDate).pipe(Effect.flatMap((day) => scorePaperDay(receipts, day)))
