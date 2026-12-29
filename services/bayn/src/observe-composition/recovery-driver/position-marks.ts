import { Result, Schema } from 'effect'
import {
  JevPositionMarkSchema,
  JevPositionMarksSchema,
  type JevPositionMark,
} from '../../cycle/runner/pass-observation'
import { OrderSide } from '../../execution/contracts'
import { currentEquityMarketProfile as market } from '../../jev/markets'
import { JevPurpose } from '../../jev/portfolio'
import { usesXenonExecutionParityV2 } from '../../jev/protocol-features'
import { IntradayQuoteRowSchema } from '../../market-data/intraday/rows'
import type { AutonomousCyclePassObservation } from '../../runtime-state'
import { priceNumberToMicros } from '../../strategy/execution-model/fixed-point'
import type { RecoveryFirstWaitingCycleResult } from '../model'

const isQuote = Schema.is(IntradayQuoteRowSchema)
const validMark = Schema.is(JevPositionMarkSchema)
const validMarks = Schema.is(JevPositionMarksSchema)

// The scheduler selects one wake. Each raw hold still owns its evaluation time and
// single-symbol liquidation quote. Project only those fields after the timed pass.
export const retainPositionMarks = (
  observation: AutonomousCyclePassObservation,
  waits: readonly RecoveryFirstWaitingCycleResult[],
): AutonomousCyclePassObservation => {
  if (observation.result !== 'SUCCESS' || waits.length === 0) return observation
  const marks: JevPositionMark[] = []
  for (const { cycle, waitReason, positionHold } of waits) {
    if (waitReason !== 'JEV_POSITION_HELD' || positionHold === undefined) continue
    const { protocol, portfolio, cycleId, source, symbol, observedAt } = positionHold.evidence
    if (
      !usesXenonExecutionParityV2(protocol) ||
      portfolio.purpose !== JevPurpose.Manage ||
      cycleId !== cycle.identity.cycleId ||
      observedAt > observation.observedAt ||
      source.rows.quotes.length !== 1
    )
      continue
    const q = source.rows.quotes[0]
    if (
      !isQuote(q) ||
      q.feed !== market.feed ||
      q.source_topic !== market.sourceTopics.quotes ||
      q.market_session !== 'regular' ||
      q.universe_id !== market.universeId ||
      q.universe_symbol_hash !== market.universeSymbolHash ||
      (symbol !== undefined && symbol !== q.symbol) ||
      Number(q.bid_size) <= 0 ||
      Number(q.ask_size) <= 0
    )
      continue
    const fills = portfolio.entryFills.filter((f) => f.symbol === q.symbol)
    const fill = fills[0]
    if (fill?.intentId === undefined || fills.some((f) => f.intentId !== fill.intentId || f.side !== fill.side))
      continue
    const long = fill.side === OrderSide.Buy
    const price = priceNumberToMicros(
      Number(long ? q.bid_price : q.ask_price),
      long ? 'bid' : 'ask',
      long ? 'DOWN' : 'UP',
    )
    const oppositePrice = priceNumberToMicros(
      Number(long ? q.ask_price : q.bid_price),
      long ? 'ask' : 'bid',
      long ? 'UP' : 'DOWN',
    )
    if (Result.isFailure(price) || Result.isFailure(oppositePrice)) continue
    const mark = {
      entryId: fill.intentId,
      symbol: q.symbol,
      side: fill.side,
      observedAt,
      eventAt: q.event_at,
      ingestedAt: q.ingested_at,
      priceMicros: price.success.toString(),
      oppositePriceMicros: oppositePrice.success.toString(),
      displayedShares: Number(long ? q.bid_size : q.ask_size),
    }
    if (validMark(mark)) marks.push(mark)
  }
  return validMarks(marks) ? { ...observation, positionMarks: marks } : observation
}
