import { cappedMicros, committedTripleRisk, xenonPaperEntryLimits } from '../../jev/xenon-capital'
import { Result } from 'effect'

import { alpacaOrderSideToContract } from '../../broker/alpaca/wire-adapters'
import { OrderSide, OrderType, type NativeProtection } from '../../execution/contracts'
import { deriveExecutionIntentPricing } from '../../execution/intent-pricing'
import {
  evaluateEntryRiskBudget,
  evaluateSessionDrawdownState,
  jevBracketRiskBudgets,
  priceBracketEntry,
  type EntryRiskBudgetEvaluation,
} from '../../execution/mutation-authority/bracket-risk'
import {
  absolute,
  existingOpeningOrderFundingMicros,
  flattenOpenOrders,
  ocoOrderGroupKey,
  priceOpenOrders,
  verifiedWorkingOpeningBracketSets,
} from '../../execution/mutation-authority/order-pricing'
import type { PendingOrderAmount } from '../../execution/pending-exposure'
import { cashSpotLimitTimeInForce } from '../../execution/order-terms'
import { reconciledOpenProtectionOrders } from '../../execution/reconciled-protection-orders'
import { MarketKind, instrumentMarket } from '../../instruments'
import { isJevProtocolV52OrNewer, isJevProtocolV60 } from '../../jev/protocol-features'
import { portfolioRiskPolicyForProtocol } from '../../jev/v47-equity-policy'
import { quantityScale } from '../../quantity'
import type { ReconciliationPassResult } from '../../reconciler'
import { reconciliationLastEquityMicros } from '../../reconciliation/broker-reconciler-program'
import type { Policy } from '../../risk'
import { desiredQuantityAtoms } from '../../strategy/execution-model/fixed-point'
import { isShortExitPlan } from '../../strategy/funded-exit-plan'
import {
  protectedEntryBuyPriceCeilings,
  protectedEntrySellPriceFloors,
  type ProtectedEntryTarget,
} from '../../strategy/runtime-decision'

export interface BracketRiskAllocationInput {
  readonly allocationCapitalMicros: bigint
  readonly equityMicros: bigint
  readonly lastEquityMicros?: string
  readonly protocolSchemaVersion: string
  readonly riskPolicySchemaVersion?: Policy['schemaVersion']
  readonly maxDailyLossMicros: string
  readonly maxDrawdownMicros: string
  readonly reconciliation: ReconciliationPassResult
  readonly entryDecision: ProtectedEntryTarget
  readonly planningTargetWeights: Readonly<Record<string, number>>
  readonly bidPriceMicros: Readonly<Record<string, string>>
  readonly askPriceMicros: Readonly<Record<string, string>>
  readonly maximumBuyQuantityAtoms: Readonly<Record<string, string>>
  readonly maximumSellQuantityAtoms: Readonly<Record<string, string>>
  readonly entryLimitSlippageBps: number
  readonly precision: {
    readonly quantityIncrementAtoms: string
    readonly priceIncrementMicros: string
    readonly minimumBuyNotionalMicros: string
  }
  readonly maximumSymbolWeight?: number
}

interface SizedLeg {
  readonly symbol: string
  readonly absWeight: number
  readonly refPriceMicros: bigint
  readonly maxQuantityAtoms: bigint
  readonly limitPriceMicros: string
  readonly protection: Extract<NativeProtection, { readonly _tag: 'Bracket' | 'EquityShortBracket' }>
  readonly isBuy: boolean
  readonly quantityIncrementAtoms: string
}

/**
 * Evaluates the single authoritative entry risk budget (open, daily, drawdown, and for V60 PAPER
 * the 4% session high-water cap with drawdown throttle) against current reconciled marks and
 * verified unfilled/partially filled opening bracket reservations.
 */
export const inspectBracketRiskBudget = (
  input: Pick<
    BracketRiskAllocationInput,
    | 'equityMicros'
    | 'lastEquityMicros'
    | 'protocolSchemaVersion'
    | 'riskPolicySchemaVersion'
    | 'maxDailyLossMicros'
    | 'maxDrawdownMicros'
    | 'reconciliation'
    | 'entryDecision'
  >,
): Result.Result<
  {
    readonly evaluation: EntryRiskBudgetEvaluation
    readonly existingOpeningFundingMicros: bigint
    readonly openOrders: NonNullable<ReturnType<typeof reconciledOpenProtectionOrders>>
  },
  string
> => {
  const protocol = { schemaVersion: input.protocolSchemaVersion }
  const isV60 = isJevProtocolV60(protocol)
  const isV60Paper =
    isV60 &&
    (input.riskPolicySchemaVersion === undefined || input.riskPolicySchemaVersion === 'bayn.execution-risk-policy.v8')
  const openOrders = reconciledOpenProtectionOrders(input.reconciliation, {
    includeOpeningBracketReservations: isV60,
  })
  if (openOrders === null) {
    return Result.fail('Held broker orders do not form verified protection groups')
  }
  const { account, positions } = input.reconciliation.brokerState
  const feeAt = isV60 ? account.observedAt : undefined
  const triple = committedTripleRisk(input.entryDecision)
  const riskPolicy = portfolioRiskPolicyForProtocol(protocol, triple)
  const paperLimits = isV60 ? xenonPaperEntryLimits(input.equityMicros, triple) : undefined

  let sessionState
  if (isV60Paper) {
    const recorded = input.reconciliation.riskContext.sessionDrawdown
    if (recorded === undefined) {
      return Result.fail('Session drawdown risk context is unavailable for V60 PAPER bracket sizing')
    }
    const evaluatedSession = evaluateSessionDrawdownState({
      equityMicros: input.equityMicros.toString(),
      recorded,
      hardHaltDrawdownBps: riskPolicy.hardHaltDrawdownBps,
      symbol: input.entryDecision.selectedSymbols[0] ?? 'ACCOUNT',
    })
    if (Result.isFailure(evaluatedSession)) {
      return Result.fail('Session drawdown risk context is invalid for V60 PAPER bracket sizing')
    }
    sessionState = evaluatedSession.success
  }

  const dayStartEquityMicros = BigInt(input.reconciliation.riskContext.dayStartEquityMicros)
  const lastEquityMicrosStr = input.lastEquityMicros ?? reconciliationLastEquityMicros(input.reconciliation)
  const lastEquityMicros = lastEquityMicrosStr === undefined ? dayStartEquityMicros : BigInt(lastEquityMicrosStr)
  const dailyAnchorEquityMicros = dayStartEquityMicros > lastEquityMicros ? dayStartEquityMicros : lastEquityMicros
  const budgets = jevBracketRiskBudgets({
    equityMicros: input.equityMicros,
    maxAggregateOpenRiskBps: riskPolicy.maxAggregateOpenRiskBps,
    maxDailyLossMicros:
      paperLimits === undefined
        ? BigInt(input.maxDailyLossMicros)
        : cappedMicros(BigInt(input.maxDailyLossMicros), paperLimits.maxDailyLossMicros),
    dailyAnchorEquityMicros,
    maxDrawdownMicros:
      paperLimits === undefined
        ? BigInt(input.maxDrawdownMicros)
        : cappedMicros(BigInt(input.maxDrawdownMicros), paperLimits.maxDrawdownMicros),
    peakEquityMicros: BigInt(input.reconciliation.riskContext.peakEquityMicros),
    ...(sessionState === undefined ? {} : { sessionHeadroomMicros: sessionState.remainingHeadroomMicros }),
  })
  const evaluation = evaluateEntryRiskBudget({
    equityMicros: input.equityMicros,
    positions,
    openOrders,
    ...(feeAt === undefined ? {} : { v60FeeAt: feeAt }),
    budgets,
    ...(sessionState === undefined ? {} : { sessionDrawdown: sessionState }),
    ...(isV60Paper && paperLimits !== undefined ? { entryRiskBudgetBps: paperLimits.maxOrderRiskBps } : {}),
    ...(paperLimits === undefined ? {} : { baseMaxOrderRiskMicros: paperLimits.maxOrderRiskMicros }),
  })
  if (Result.isFailure(evaluation)) {
    return Result.fail(
      `Held position protection is unverified or stop limit is breached for ${evaluation.failure.symbol}`,
    )
  }

  let existingOpeningFunding = 0n
  if (isV60 && openOrders.length > 0) {
    const flat = flattenOpenOrders(openOrders)
    if (Result.isFailure(flat)) {
      return Result.fail(`Held position protection is unverified for ${flat.failure.symbol}`)
    }
    const pricedOrders = priceOpenOrders(flat.success)
    if (Result.isFailure(pricedOrders)) {
      return Result.fail('Unable to price existing open broker orders for funding headroom')
    }
    const openingBrackets = verifiedWorkingOpeningBracketSets(flat.success)
    const pendingOrders: PendingOrderAmount[] = []
    for (const order of flat.success) {
      if (openingBrackets.contingentChildIds.has(order.brokerOrderId)) continue
      const notional = pricedOrders.success.get(order.brokerOrderId)
      if (notional === undefined) {
        return Result.fail(`Missing notional for open broker order ${order.brokerOrderId}`)
      }
      pendingOrders.push({
        symbol: order.symbol,
        side: alpacaOrderSideToContract(order.side) === OrderSide.Buy ? 'BUY' : 'SELL',
        amount: absolute(notional),
        group: ocoOrderGroupKey(order),
        remainingAtoms:
          order.quantityAtoms === undefined
            ? undefined
            : BigInt(order.quantityAtoms) - BigInt(order.filledQuantityAtoms),
      })
    }
    existingOpeningFunding = existingOpeningOrderFundingMicros(positions, pendingOrders)
  }
  return Result.succeed({
    evaluation: evaluation.success,
    existingOpeningFundingMicros: existingOpeningFunding,
    openOrders,
  })
}

/**
 * Aligns pre-commit Jev v52+ allocation capital with the final broker fence's
 * authoritative risk budget (min of open, daily, drawdown, and V60 PAPER session high-water
 * headroom minus marked held and reserved opening bracket risk).
 * Leaves allocationCapitalMicros unchanged when the planned basket already fits.
 */
export const constrainAllocationCapitalByBracketRisk = (
  input: BracketRiskAllocationInput,
): Result.Result<bigint, string> => {
  if (!isJevProtocolV52OrNewer({ schemaVersion: input.protocolSchemaVersion })) {
    return Result.succeed(input.allocationCapitalMicros)
  }
  if (input.allocationCapitalMicros <= 0n || input.entryDecision.selectedSymbols.length === 0) {
    return Result.succeed(input.allocationCapitalMicros)
  }
  const protocol = { schemaVersion: input.protocolSchemaVersion }
  const { account } = input.reconciliation.brokerState
  const feeAt = isJevProtocolV60(protocol) ? account.observedAt : undefined
  const inspected = inspectBracketRiskBudget(input)
  if (Result.isFailure(inspected)) return Result.fail(inspected.failure)
  const { evaluation: budgetEval, existingOpeningFundingMicros: existingOpeningFunding } = inspected.success
  if (budgetEval.sessionDrawdown?.halted === true) {
    return Result.fail('Session drawdown halt is active; remaining session risk budget is exhausted')
  }
  const remainingBudget = budgetEval.remainingAggregateRiskMicros
  if (remainingBudget <= 0n) {
    return Result.fail(`Remaining ${budgetEval.bindingAggregateBudget} risk budget is exhausted`)
  }
  const paperLimits = isJevProtocolV60(protocol)
    ? xenonPaperEntryLimits(input.equityMicros, committedTripleRisk(input.entryDecision))
    : undefined
  const maxOrderRiskLimit = budgetEval.maxOrderRiskMicros

  const heldSymbols = new Set(
    input.reconciliation.brokerState.positions
      .filter((position) => BigInt(position.quantityAtoms) !== 0n)
      .map((position) => position.symbol),
  )
  const buyCeilings = protectedEntryBuyPriceCeilings(input.entryDecision)
  const sellFloors = protectedEntrySellPriceFloors(input.entryDecision)
  const legs: SizedLeg[] = []
  for (const symbol of input.entryDecision.selectedSymbols) {
    const weight = input.planningTargetWeights[symbol] ?? 0
    if (weight === 0) {
      if (paperLimits !== undefined) return Result.fail(`Selected symbol ${symbol} has no executable weight`)
      continue
    }
    if (heldSymbols.has(symbol)) {
      return Result.fail(`Selected symbol ${symbol} already has an open broker position`)
    }
    const plan = input.entryDecision.exitPolicy.plans[symbol]
    if (plan === undefined) {
      return Result.fail(`Selected symbol ${symbol} has no exit plan for bracket risk sizing`)
    }
    const isBuy = weight > 0
    if (isShortExitPlan(plan) !== !isBuy) {
      return Result.fail(`Selected symbol ${symbol} exit plan side disagrees with target weight`)
    }
    const side = isBuy ? OrderSide.Buy : OrderSide.Sell
    const refPriceStr = isBuy ? input.askPriceMicros[symbol] : input.bidPriceMicros[symbol]
    const maxQtyStr = isBuy ? input.maximumBuyQuantityAtoms[symbol] : input.maximumSellQuantityAtoms[symbol]
    if (refPriceStr === undefined || maxQtyStr === undefined) {
      return Result.fail(`Selected symbol ${symbol} lacks quote-bound price or liquidity limit`)
    }
    const refPriceMicros = BigInt(refPriceStr)
    const maxQuantityAtoms = BigInt(maxQtyStr)
    const maximumBuyPriceMicros = buyCeilings[symbol]
    const minimumSellPriceMicros = sellFloors[symbol]
    const pricing = deriveExecutionIntentPricing({
      symbol,
      side,
      orderType: OrderType.Limit,
      timeInForce: cashSpotLimitTimeInForce(instrumentMarket(symbol)),
      quantityAtoms: quantityScale,
      referencePriceMicros: refPriceMicros,
      limitSlippageBps: BigInt(input.entryLimitSlippageBps),
      ...(minimumSellPriceMicros === undefined ? {} : { minimumSellPriceMicros }),
      ...(maximumBuyPriceMicros === undefined ? {} : { maximumBuyPriceMicros }),
    })
    if (Result.isFailure(pricing)) {
      return Result.fail(`Selected symbol ${symbol} limit price could not be derived`)
    }
    const limitPriceMicros = pricing.success.expectedExecutionPriceMicros.toString()
    const protection: Extract<NativeProtection, { readonly _tag: 'Bracket' | 'EquityShortBracket' }> = {
      _tag: isBuy ? 'Bracket' : 'EquityShortBracket',
      stopPriceMicros: plan.levels.stopPriceMicros,
      stopLimitPriceMicros: plan.levels.stopLimitPriceMicros,
      profitLimitPriceMicros: plan.levels.profitLimitPriceMicros,
    }
    const unitRisk = priceBracketEntry(
      { symbol, quantityAtoms: quantityScale.toString(), limitPriceMicros },
      protection,
      feeAt,
      refPriceMicros,
    )
    if (Result.isFailure(unitRisk)) {
      return Result.fail(`Selected symbol ${symbol} has invalid or breached bracket stop limits`)
    }
    legs.push({
      symbol,
      absWeight: Math.abs(weight),
      refPriceMicros,
      maxQuantityAtoms,
      limitPriceMicros,
      protection,
      isBuy,
      quantityIncrementAtoms:
        instrumentMarket(symbol) === MarketKind.Equity
          ? quantityScale.toString()
          : input.precision.quantityIncrementAtoms,
    })
  }
  if (legs.length === 0) return Result.succeed(input.allocationCapitalMicros)

  const minimumBuyNotionalMicros = BigInt(input.precision.minimumBuyNotionalMicros)
  const maxWeightOption =
    input.maximumSymbolWeight === undefined ? undefined : { maximumWeight: input.maximumSymbolWeight }

  const evaluateCapital = (capital: bigint) => {
    let totalAtoms = 0n
    let totalRisk = 0n
    let maxOrderRisk = 0n
    let requiredFunding = 0n
    let meetsMinBuy = true
    let hasMissingLeg = false
    for (const leg of legs) {
      const desired = desiredQuantityAtoms(
        capital,
        leg.absWeight,
        leg.refPriceMicros,
        {
          precision: {
            ...input.precision,
            quantityIncrementAtoms: leg.quantityIncrementAtoms,
          },
        },
        maxWeightOption,
      )
      if (Result.isFailure(desired)) return null
      const qty = desired.success < leg.maxQuantityAtoms ? desired.success : leg.maxQuantityAtoms
      totalAtoms += qty
      if (qty === 0n && (!leg.isBuy || paperLimits !== undefined)) hasMissingLeg = true
      if (qty > 0n) {
        const legRisk = priceBracketEntry(
          { symbol: leg.symbol, quantityAtoms: qty.toString(), limitPriceMicros: leg.limitPriceMicros },
          leg.protection,
          feeAt,
          leg.refPriceMicros,
        )
        if (Result.isFailure(legRisk)) return null
        const { lossMicros, requiredBuyingPowerMicros } = legRisk.success
        totalRisk += lossMicros
        if (lossMicros > maxOrderRisk) maxOrderRisk = lossMicros
        if (requiredBuyingPowerMicros !== undefined) requiredFunding += requiredBuyingPowerMicros
      }
      if (leg.isBuy && qty > 0n) {
        const refBuyNotional = (qty * leg.refPriceMicros + quantityScale - 1n) / quantityScale
        if (refBuyNotional < minimumBuyNotionalMicros) meetsMinBuy = false
      }
    }
    const fits =
      totalRisk <= remainingBudget &&
      (maxOrderRiskLimit === undefined ||
        (maxOrderRisk <= maxOrderRiskLimit &&
          existingOpeningFunding + requiredFunding <= BigInt(account.buyingPowerMicros)))
    return { totalAtoms, fits, meetsMinBuy, hasMissingLeg }
  }

  const initial = evaluateCapital(input.allocationCapitalMicros)
  if (initial === null) {
    return Result.fail('Unable to compute pre-commit bracket risk for target allocation')
  }
  if (initial.fits) {
    if (paperLimits !== undefined && (!initial.meetsMinBuy || initial.hasMissingLeg)) {
      return Result.fail(
        `Remaining ${budgetEval.bindingOrderBudget} risk budget cannot fund a minimum whole-share entry`,
      )
    }
    return Result.succeed(input.allocationCapitalMicros)
  }

  let low = 0n
  let high = input.allocationCapitalMicros
  while (low < high) {
    const mid = (low + high + 1n) / 2n
    const candidate = evaluateCapital(mid)
    if (candidate !== null && candidate.fits) {
      low = mid
    } else {
      high = mid - 1n
    }
  }
  const sized = evaluateCapital(low)
  if (low === 0n || sized === null || sized.totalAtoms === 0n || !sized.meetsMinBuy || sized.hasMissingLeg) {
    return Result.fail(`Remaining ${budgetEval.bindingOrderBudget} risk budget cannot fund a minimum whole-share entry`)
  }
  return Result.succeed(low)
}
