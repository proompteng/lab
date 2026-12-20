import { Result } from 'effect'

import { JevContractError } from './contract'
import { jevProtectiveQuoteIsFresh, reproducePositionQuote } from './exit'
import { isShortExitPlan } from '../strategy/funded-exit-plan'
import type { ProtectedEntryTarget } from '../strategy/runtime-decision'
import { JevEntryExclusion } from './batch'
import { isJevProtocolV52OrNewer } from './protocol-features'
import { jevEntryQuoteExclusion } from './trading-signals'
import type { IntradayQuote } from '../market-data/intraday/model'
import { priceNumberToMicros } from '../strategy/execution-model/fixed-point'
import { compareIntradayInstants } from '../market-data/intraday/time'

export const jevEligibleEntryBoundaryCrossed = (
  levels: { readonly short: boolean; readonly stopPriceMicros: string; readonly profitLimitPriceMicros: string },
  quote: IntradayQuote,
  allowWideQuoteTwoSidedBoundary = false,
) =>
  Result.gen(function* () {
    // A one-sided IEX widening is not an actionable entry quote; v52 invalidates on wide quotes
    // only when both displayed sides cross the protective stop or profit target.
    const exclusion = yield* jevEntryQuoteExclusion(quote)
    if (exclusion !== null) {
      if (
        !allowWideQuoteTwoSidedBoundary ||
        exclusion !== JevEntryExclusion.Spread ||
        quote.bidSize <= 0 ||
        quote.askSize <= 0
      )
        return false
      const bid = yield* priceNumberToMicros(quote.bidPrice, 'bid', 'DOWN')
      const ask = yield* priceNumberToMicros(quote.askPrice, 'ask', 'UP')
      if (bid <= 0n || ask <= 0n) return false
      const stop = BigInt(levels.stopPriceMicros)
      const profit = BigInt(levels.profitLimitPriceMicros)
      return levels.short
        ? (bid >= stop && ask >= stop) || (bid <= profit && ask <= profit)
        : (bid <= stop && ask <= stop) || (bid >= profit && ask >= profit)
    }
    const price = yield* priceNumberToMicros(
      levels.short ? quote.askPrice : quote.bidPrice,
      levels.short ? 'ask' : 'bid',
      levels.short ? 'UP' : 'DOWN',
    )
    return levels.short
      ? price >= BigInt(levels.stopPriceMicros) || price <= BigInt(levels.profitLimitPriceMicros)
      : price <= BigInt(levels.stopPriceMicros) || price >= BigInt(levels.profitLimitPriceMicros)
  })

/** Cancellation only: reuse the entry's original closing-side stop and target boundaries. */
export const jevPendingEntryBoundaryCrossed = (
  target: ProtectedEntryTarget,
  symbol: string,
  observedAt: string,
  evaluatedAt: string,
  source: Parameters<typeof reproducePositionQuote>[1],
) =>
  Result.gen(function* () {
    const plan = target.exitPolicy.plans[symbol]
    if (plan === undefined || !target.selectedSymbols.includes(symbol))
      return yield* Result.fail(new JevContractError({ message: 'Pending entry requires its selected funded plan' }))
    const protocol = target.evidence.observation.protocol
    const short = isShortExitPlan(plan)
    const { quote } = yield* reproducePositionQuote(
      {
        protocol,
        sessionDate: target.sessionDate,
        observedAt,
        symbol,
        ...(short ? { positionSide: 'SHORT' as const } : {}),
      },
      source,
    )
    if (
      observedAt < target.evidence.decidedAt ||
      evaluatedAt < observedAt ||
      compareIntradayInstants(quote.eventAt, observedAt) > 0
    )
      return yield* Result.fail(
        new JevContractError({ message: 'Pending entry cancellation evidence cannot precede its decision or quote' }),
      )
    if (!jevProtectiveQuoteIsFresh(quote, evaluatedAt, protocol.maximumQuoteAgeMs)) return false
    return yield* jevEligibleEntryBoundaryCrossed({ ...plan.levels, short }, quote, isJevProtocolV52OrNewer(protocol))
  })
