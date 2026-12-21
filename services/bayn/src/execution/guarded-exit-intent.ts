import { Result } from 'effect'

import { instrumentMarket } from '../instruments'
import { JevExitReason } from '../jev/exit'
import type { ShortFundedExitPlan } from '../jev/short-exit-plan'
import type { JevFundedExitPlan } from '../jev/strategy-exit-plan'
import { isShortExitPlan, type FundedEntryExitPlan } from '../strategy/funded-exit-plan'
import { OrderSide, OrderType, type TimeInForce } from './contracts'
import {
  defaultAdaptiveStopCollarPolicy,
  defaultGuardedExitPricingPolicy,
  deriveAdaptiveStopLimitCollar,
  deriveGuardedExitPricing,
  type AdaptiveStopCollarDecision,
  type AdaptiveStopCollarPolicy,
  type ExitPositionSide,
  type ExitUrgency,
  type GuardedExitPricingDecision,
  type GuardedExitPricingError,
  type GuardedExitPricingPolicy,
  type GuardedExitQuote,
  type GuardedExitTrade,
} from './exit-pricing'
import type { ExecutionIntentPricing } from './intent-pricing'
import { cashSpotLimitTimeInForce } from './order-terms'

export const jevExitReasonToUrgency = (reason: JevExitReason): ExitUrgency => {
  switch (reason) {
    case JevExitReason.ProfitTarget:
      return 'PROFIT_TARGET'
    case JevExitReason.MaximumHold:
      return 'PASSIVE_TIMED'
    case JevExitReason.ProtectiveStop:
    case JevExitReason.ProtectionReleased:
    case JevExitReason.OppositeBandExit:
    case JevExitReason.RegimeFlipExit:
    case JevExitReason.XenonRebalance:
    case JevExitReason.XenonPhaseClose:
      return 'URGENT_CLOSE'
  }
}

export interface GuardedExitExecutionIntentInput {
  readonly plan: FundedEntryExitPlan
  readonly reason: JevExitReason
  readonly quantityAtoms: bigint
  readonly observedAt: string
  readonly quote: GuardedExitQuote
  readonly trade: GuardedExitTrade | null
  readonly priorBarCloseMicros?: bigint
  readonly minimumSellPriceMicros?: bigint
  readonly maximumBuyPriceMicros?: bigint
}

export interface GuardedExitExecutionIntent {
  readonly symbol: string
  readonly positionSide: ExitPositionSide
  readonly side: OrderSide
  readonly orderType: OrderType.Limit
  readonly timeInForce: TimeInForce
  readonly quantityAtoms: bigint
  readonly reason: JevExitReason
  readonly pricing: ExecutionIntentPricing
  readonly decision: GuardedExitPricingDecision
}

/**
 * Bridges a funded JEV exit plan and trigger reason into a stub-quote-hardened limit exit intent
 * using `deriveGuardedExitPricing`. For `PROFIT_TARGET`, defaults the price bound to the plan's
 * `profitLimitPriceMicros` unless explicitly overridden.
 */
export const deriveGuardedExitExecutionIntent = (
  input: GuardedExitExecutionIntentInput,
  policy: GuardedExitPricingPolicy = defaultGuardedExitPricingPolicy,
): Result.Result<GuardedExitExecutionIntent, GuardedExitPricingError> => {
  const shortPlan = isShortExitPlan(input.plan)
  const positionSide: ExitPositionSide = shortPlan ? 'SHORT' : 'LONG'
  const side = shortPlan ? OrderSide.Buy : OrderSide.Sell
  const symbol = input.plan.levels.symbol
  const urgency = jevExitReasonToUrgency(input.reason)
  const planProfitLimitMicros = BigInt(input.plan.levels.profitLimitPriceMicros)
  const minimumSellPriceMicros =
    !shortPlan && urgency === 'PROFIT_TARGET'
      ? (input.minimumSellPriceMicros ?? planProfitLimitMicros)
      : input.minimumSellPriceMicros
  const maximumBuyPriceMicros =
    shortPlan && urgency === 'PROFIT_TARGET'
      ? (input.maximumBuyPriceMicros ?? planProfitLimitMicros)
      : input.maximumBuyPriceMicros

  return deriveGuardedExitPricing(
    {
      symbol,
      positionSide,
      urgency,
      quantityAtoms: input.quantityAtoms,
      observedAt: input.observedAt,
      quote: input.quote,
      trade: input.trade,
      ...(input.priorBarCloseMicros === undefined ? {} : { priorBarCloseMicros: input.priorBarCloseMicros }),
      ...(minimumSellPriceMicros === undefined ? {} : { minimumSellPriceMicros }),
      ...(maximumBuyPriceMicros === undefined ? {} : { maximumBuyPriceMicros }),
    },
    policy,
  ).pipe(
    Result.map((decision) => ({
      symbol,
      positionSide,
      side,
      orderType: OrderType.Limit as const,
      timeInForce: cashSpotLimitTimeInForce(instrumentMarket(symbol)),
      quantityAtoms: input.quantityAtoms,
      reason: input.reason,
      pricing: {
        expectedExecutionPriceMicros: decision.limitPriceMicros,
        notionalLimitMicros: decision.notionalLimitMicros,
      },
      decision,
    })),
  )
}

export interface AdaptiveStopCollarPlanUpdateInput {
  readonly priorBarRangeBps: number
  readonly displayedSpreadBps: number
}

export type AdaptiveStopCollarEligibleExitPlan = JevFundedExitPlan | ShortFundedExitPlan

export interface AdaptiveStopCollarPlanUpdate<Plan extends AdaptiveStopCollarEligibleExitPlan> {
  readonly plan: Plan
  readonly collar: AdaptiveStopCollarDecision
}

/**
 * Re-computes only `plan.levels.stopLimitPriceMicros` using volatility- and spread-adaptive
 * stop-limit collar bounds on JEV funded exit plans while keeping `stopPriceMicros` and
 * `profitLimitPriceMicros` invariant. Restricted to JEV long/short funded exit plans so
 * hash-bound `planId` level schemas (`MomentumFundedExitPlan`, `IntradayAlpha*FundedExitPlan`)
 * cannot have `stopLimitPriceMicros` mutated without recomputing their level hash.
 */
export const applyAdaptiveStopCollarToExitPlan = <Plan extends AdaptiveStopCollarEligibleExitPlan>(
  plan: Plan,
  market: AdaptiveStopCollarPlanUpdateInput,
  policy: AdaptiveStopCollarPolicy = defaultAdaptiveStopCollarPolicy,
): Result.Result<AdaptiveStopCollarPlanUpdate<Plan>, GuardedExitPricingError> => {
  const positionSide: ExitPositionSide = isShortExitPlan(plan) ? 'SHORT' : 'LONG'
  return deriveAdaptiveStopLimitCollar(
    {
      symbol: plan.levels.symbol,
      positionSide,
      stopPriceMicros: BigInt(plan.levels.stopPriceMicros),
      priorBarRangeBps: market.priorBarRangeBps,
      displayedSpreadBps: market.displayedSpreadBps,
    },
    policy,
  ).pipe(
    Result.map((collar) => ({
      plan: {
        ...plan,
        levels: {
          ...plan.levels,
          stopLimitPriceMicros: collar.stopLimitPriceMicros.toString(),
        },
      } as Plan,
      collar,
    })),
  )
}
