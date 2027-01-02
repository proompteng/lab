import { cappedMicros, committedTripleRisk, xenonPaperEntryLimits } from '../../jev/xenon-capital'
import { Result } from 'effect'

import { OrderSide, OrderType, type NativeProtection } from '../../execution/contracts'
import { deriveExecutionIntentPricing } from '../../execution/intent-pricing'
import {
  evaluateEntryRiskBudget,
  evaluateSessionDrawdownState,
  jevBracketRiskBudgets,
  priceBracketEntry,
  type EntryRiskBudgetEvaluation,
} from '../../execution/mutation-authority/bracket-risk'
import { cashSpotLimitTimeInForce } from '../../execution/order-terms'
import { reconciledOpenProtectionOrders } from '../../execution/reconciled-protection-orders'
import { MarketKind, instrumentMarket } from '../../instruments'
import { isJevProtocolV52OrNewer, isJevProtocolV60OrNewer, isJevProtocolV62OrNewer } from '../../jev/protocol-features'
import { incumbentLegByTag } from '../../jev/setups/incumbent-metadata'
import { portfolioRiskPolicyForProtocol } from '../../jev/v47-equity-policy'
import {
  evaluateV62DualRiskBudgets,
  evaluateV62OpeningEquityDailyLossState,
  isV62HedgeNettingEligibleTag,
  v62PortfolioRiskPolicyForRiskScale,
  type V62SleeveStopRiskLeg,
} from '../../jev/v62-risk-policy'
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
import { defaultXenonIntradayCorePolicy } from '../../strategy/xenon-intraday-core/policy'
import { usdToNotionalMicros } from '../../strategy/xenon-intraday-core/signals'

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
  /** Optional per-symbol entry limit slippage override (e.g. mixed trade-anchored + tight-quoted v62 baskets). */
  readonly entryLimitSlippageBpsBySymbol?: Readonly<Record<string, number>>
  /** Optional explicit proven F1/F3 hedge-eligible held symbols under dormant v62. */
  readonly heldHedgeEligibleSymbols?: ReadonlySet<string>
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
  readonly isF3W1a: boolean
  readonly tag?: string
  readonly quantityIncrementAtoms: string
}

const deriveProvenV62HeldHedgeEligibleSymbols = (
  entryDecision: ProtectedEntryTarget,
  explicit?: ReadonlySet<string>,
): ReadonlySet<string> | undefined => {
  const result = new Set<string>(explicit)
  const filledDirSymbols =
    entryDecision.schemaVersion === 'bayn.jev-entry-target.v7'
      ? entryDecision.evidence.observation.xenonFilledSymbols
      : undefined
  if (filledDirSymbols !== undefined && filledDirSymbols.length > 0) {
    const hasF1HedgeCandidate = entryDecision.selectedSymbols.some((symbol) => {
      const plan = entryDecision.exitPolicy.plans[symbol]
      const tag =
        plan !== undefined &&
        typeof plan.levels.source === 'object' &&
        plan.levels.source !== null &&
        'tag' in plan.levels.source &&
        typeof plan.levels.source.tag === 'string'
          ? plan.levels.source.tag
          : undefined
      return tag !== undefined && incumbentLegByTag.get(tag)?.isHedgeLeg === true && isV62HedgeNettingEligibleTag(tag)
    })
    if (hasF1HedgeCandidate) {
      for (const symbol of filledDirSymbols) {
        result.add(symbol)
      }
    }
  }
  return result.size > 0 ? result : undefined
}

/**
 * Evaluates the single authoritative entry risk budget (open, daily, drawdown, and for V60/V61 PAPER
 * the 4% session high-water cap; for dormant V62 PAPER the opening-equity daily-loss halt decoupled
 * from the 1,125 bp aggregate open-stop budget) against current reconciled marks and armed protective orders.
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
    | 'heldHedgeEligibleSymbols'
  >,
): Result.Result<EntryRiskBudgetEvaluation, string> => {
  const protocol = { schemaVersion: input.protocolSchemaVersion }
  const isV62 = isJevProtocolV62OrNewer(protocol)
  const isV60 = isJevProtocolV60OrNewer(protocol) || isV62
  const isV60Paper =
    isV60 &&
    (input.riskPolicySchemaVersion === undefined || input.riskPolicySchemaVersion === 'bayn.execution-risk-policy.v8')
  const openOrders = reconciledOpenProtectionOrders(input.reconciliation)
  if (openOrders === null) {
    return Result.fail('Held broker orders do not form verified protection groups')
  }
  const { account, positions } = input.reconciliation.brokerState
  const feeAt = isV60 ? account.observedAt : undefined
  const triple = committedTripleRisk(input.entryDecision)
  const riskPolicy = isV62
    ? v62PortfolioRiskPolicyForRiskScale(triple)
    : portfolioRiskPolicyForProtocol(protocol, triple)
  const paperLimits = isV60 ? xenonPaperEntryLimits(input.equityMicros, triple, protocol) : undefined
  const dayStartEquityMicros = BigInt(input.reconciliation.riskContext.dayStartEquityMicros)
  const effectiveMaxDailyLossMicros =
    paperLimits === undefined
      ? BigInt(input.maxDailyLossMicros)
      : cappedMicros(BigInt(input.maxDailyLossMicros), paperLimits.maxDailyLossMicros)

  let sessionState
  if (isV60Paper && isV62) {
    const recorded = input.reconciliation.riskContext.sessionDrawdown
    if (recorded === undefined) {
      return Result.fail('Session drawdown risk context is unavailable for V62 PAPER bracket sizing')
    }
    const openingDailyLoss = evaluateV62OpeningEquityDailyLossState({
      openingEquityMicros: dayStartEquityMicros,
      currentEquityMicros: input.equityMicros,
      maxDailyLossMicros: effectiveMaxDailyLossMicros,
      priorDenial: recorded.priorDenial,
      symbol: input.entryDecision.selectedSymbols[0] ?? 'ACCOUNT',
    })
    if (Result.isFailure(openingDailyLoss)) {
      return Result.fail('Opening-equity daily loss risk context is invalid for V62 PAPER bracket sizing')
    }
    if (openingDailyLoss.success.halted) {
      return Result.fail('Opening-equity daily loss halt is active; remaining daily loss budget is exhausted')
    }
  } else if (isV60Paper) {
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

  const lastEquityMicrosStr = input.lastEquityMicros ?? reconciliationLastEquityMicros(input.reconciliation)
  const lastEquityMicros = lastEquityMicrosStr === undefined ? dayStartEquityMicros : BigInt(lastEquityMicrosStr)
  const dailyAnchorEquityMicros = isV62
    ? dayStartEquityMicros
    : dayStartEquityMicros > lastEquityMicros
      ? dayStartEquityMicros
      : lastEquityMicros
  const budgets = jevBracketRiskBudgets({
    equityMicros: input.equityMicros,
    maxAggregateOpenRiskBps: riskPolicy.maxAggregateOpenRiskBps,
    maxDailyLossMicros: effectiveMaxDailyLossMicros,
    dailyAnchorEquityMicros,
    maxDrawdownMicros:
      paperLimits === undefined
        ? BigInt(input.maxDrawdownMicros)
        : cappedMicros(BigInt(input.maxDrawdownMicros), paperLimits.maxDrawdownMicros),
    peakEquityMicros: BigInt(input.reconciliation.riskContext.peakEquityMicros),
    ...(sessionState === undefined ? {} : { sessionHeadroomMicros: sessionState.remainingHeadroomMicros }),
  })
  const provenHedgeEligibleSymbols = isV62
    ? deriveProvenV62HeldHedgeEligibleSymbols(input.entryDecision, input.heldHedgeEligibleSymbols)
    : undefined
  const evaluation = evaluateEntryRiskBudget({
    positions,
    openOrders,
    ...(feeAt === undefined ? {} : { v60FeeAt: feeAt }),
    protocol,
    ...(provenHedgeEligibleSymbols === undefined ? {} : { hedgeEligibleSymbols: provenHedgeEligibleSymbols }),
    budgets,
    ...(sessionState === undefined ? {} : { sessionDrawdown: sessionState }),
    ...(paperLimits === undefined ? {} : { maxOrderRiskMicros: paperLimits.maxOrderRiskMicros }),
  })
  if (Result.isFailure(evaluation)) {
    return Result.fail(
      `Held position protection is unverified or stop limit is breached for ${evaluation.failure.symbol}`,
    )
  }
  return Result.succeed(evaluation.success)
}

/**
 * Aligns pre-commit Jev v52+ allocation capital with the final broker fence's
 * authoritative risk budget (min of open, daily, drawdown, and V60 PAPER session high-water
 * headroom minus held mark-to-stop-limit risk; V62 decouples opening-equity daily loss and
 * nets F1/F3 opposing hedged stop risk).
 * Leaves allocationCapitalMicros unchanged when the planned basket already fits.
 */
export const constrainAllocationCapitalByBracketRisk = (
  input: BracketRiskAllocationInput,
): Result.Result<bigint, string> => {
  const protocol = { schemaVersion: input.protocolSchemaVersion }
  const isV62 = isJevProtocolV62OrNewer(protocol)
  const isV60 = isJevProtocolV60OrNewer(protocol) || isV62
  if (!isJevProtocolV52OrNewer(protocol) && !isV62) {
    return Result.succeed(input.allocationCapitalMicros)
  }
  if (input.allocationCapitalMicros <= 0n || input.entryDecision.selectedSymbols.length === 0) {
    return Result.succeed(input.allocationCapitalMicros)
  }
  const { account } = input.reconciliation.brokerState
  const feeAt = isV60 ? account.observedAt : undefined
  const inspected = inspectBracketRiskBudget(input)
  if (Result.isFailure(inspected)) return Result.fail(inspected.failure)
  const budgetEval = inspected.success
  if (budgetEval.sessionDrawdown?.halted === true) {
    return Result.fail('Session drawdown halt is active; remaining session risk budget is exhausted')
  }
  const remainingBudget = budgetEval.remainingAggregateRiskMicros
  const heldGrossRiskMicros = budgetEval.heldGrossRiskMicros ?? budgetEval.heldRiskMicros
  const heldHedgedLongRiskMicros = budgetEval.heldHedgedLongRiskMicros ?? 0n
  const heldHedgedShortRiskMicros = budgetEval.heldHedgedShortRiskMicros ?? 0n
  const heldUnhedgedRiskMicros = budgetEval.heldUnhedgedRiskMicros ?? 0n
  const v62AccountCapMicros =
    budgetEval.aggregateBudgets.daily < budgetEval.aggregateBudgets.drawdown
      ? budgetEval.aggregateBudgets.daily
      : budgetEval.aggregateBudgets.drawdown
  if (
    isV62
      ? v62AccountCapMicros <= heldGrossRiskMicros || budgetEval.aggregateBudgets.open <= heldUnhedgedRiskMicros
      : remainingBudget <= 0n
  ) {
    return Result.fail(`Remaining ${budgetEval.bindingAggregateBudget} risk budget is exhausted`)
  }
  const paperLimits = isV60
    ? xenonPaperEntryLimits(input.equityMicros, committedTripleRisk(input.entryDecision), protocol)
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
    const legSlippageBps = input.entryLimitSlippageBpsBySymbol?.[symbol] ?? input.entryLimitSlippageBps
    const pricing = deriveExecutionIntentPricing({
      symbol,
      side,
      orderType: OrderType.Limit,
      timeInForce: cashSpotLimitTimeInForce(instrumentMarket(symbol)),
      quantityAtoms: quantityScale,
      referencePriceMicros: refPriceMicros,
      limitSlippageBps: BigInt(legSlippageBps),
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
      protocol,
    )
    if (Result.isFailure(unitRisk)) {
      return Result.fail(`Selected symbol ${symbol} has invalid or breached bracket stop limits`)
    }
    const legTag =
      typeof plan.levels.source === 'object' &&
      plan.levels.source !== null &&
      'tag' in plan.levels.source &&
      typeof plan.levels.source.tag === 'string'
        ? plan.levels.source.tag
        : undefined
    legs.push({
      symbol,
      absWeight: Math.abs(weight),
      refPriceMicros,
      maxQuantityAtoms,
      limitPriceMicros,
      protection,
      isBuy,
      isF3W1a: isV60 && legTag !== undefined && incumbentLegByTag.get(legTag)?.isPairLeg === true,
      ...(legTag === undefined ? {} : { tag: legTag }),
      quantityIncrementAtoms:
        instrumentMarket(symbol) === MarketKind.Equity
          ? quantityScale.toString()
          : input.precision.quantityIncrementAtoms,
    })
  }
  if (legs.length === 0) return Result.succeed(input.allocationCapitalMicros)

  const minimumBuyNotionalMicros = BigInt(input.precision.minimumBuyNotionalMicros)
  const f3MinOrderNotionalMicros = usdToNotionalMicros(defaultXenonIntradayCorePolicy.minOrderNotionalUsd)
  const maxWeightOption =
    input.maximumSymbolWeight === undefined ? undefined : { maximumWeight: input.maximumSymbolWeight }
  const heldDirectionalLegs: readonly V62SleeveStopRiskLeg[] = isV62
    ? [
        ...(heldHedgedLongRiskMicros > 0n
          ? [{ side: 'LONG' as const, riskMicros: heldHedgedLongRiskMicros, hedgeEligible: true }]
          : []),
        ...(heldHedgedShortRiskMicros > 0n
          ? [{ side: 'SHORT' as const, riskMicros: heldHedgedShortRiskMicros, hedgeEligible: true }]
          : []),
        ...(heldUnhedgedRiskMicros > 0n
          ? [{ side: 'LONG' as const, riskMicros: heldUnhedgedRiskMicros, hedgeEligible: false }]
          : []),
      ]
    : []

  const evaluateCapital = (capital: bigint) => {
    let totalAtoms = 0n
    let totalRisk = 0n
    let maxOrderRisk = 0n
    let requiredFunding = 0n
    let meetsMinBuy = true
    let hasMissingLeg = false
    const candidateRiskLegs: V62SleeveStopRiskLeg[] = []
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
          protocol,
        )
        if (Result.isFailure(legRisk)) return null
        const { lossMicros, requiredBuyingPowerMicros } = legRisk.success
        totalRisk += lossMicros
        if (isV62) {
          candidateRiskLegs.push({
            side: leg.isBuy ? 'LONG' : 'SHORT',
            riskMicros: lossMicros,
            ...(leg.tag === undefined ? {} : { tag: leg.tag }),
          })
        }
        if (lossMicros > maxOrderRisk) maxOrderRisk = lossMicros
        if (requiredBuyingPowerMicros !== undefined) requiredFunding += requiredBuyingPowerMicros
      }
      if (leg.isBuy && qty > 0n) {
        const refBuyNotional = (qty * leg.refPriceMicros + quantityScale - 1n) / quantityScale
        if (refBuyNotional < minimumBuyNotionalMicros) meetsMinBuy = false
      }
      if (leg.isF3W1a && qty > 0n) {
        const refNotional = (qty * leg.refPriceMicros) / quantityScale
        const limitNotional = (qty * BigInt(leg.limitPriceMicros)) / quantityScale
        if (refNotional < f3MinOrderNotionalMicros || limitNotional < f3MinOrderNotionalMicros) {
          meetsMinBuy = false
        }
      }
    }
    const riskFits = isV62
      ? evaluateV62DualRiskBudgets({
          legs: [...heldDirectionalLegs, ...candidateRiskLegs],
          openLimitMicros: budgetEval.aggregateBudgets.open,
          dailyLimitMicros: budgetEval.aggregateBudgets.daily,
          drawdownLimitMicros: budgetEval.aggregateBudgets.drawdown,
        }).fits
      : totalRisk <= remainingBudget
    const fits =
      riskFits &&
      (maxOrderRiskLimit === undefined ||
        (maxOrderRisk <= maxOrderRiskLimit && requiredFunding <= BigInt(account.buyingPowerMicros)))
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
