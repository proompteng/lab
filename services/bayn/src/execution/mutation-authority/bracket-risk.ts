import { Result, Schema } from 'effect'
import type { Order, Position } from '../../broker/alpaca/model'
import {
  alpacaOrderSideToContract,
  alpacaOrderTypeToContract,
  alpacaProtectionActivity,
} from '../../broker/alpaca/wire-adapters'
import { heldStopRiskBreakdown, type RiskExposureBreakdown } from '../../jev/held-stop-risk'
import { candidateJevProtocolV60Document } from '../../jev/protocol'
import { conservativeXenonEntryEconomics } from '../../jev/xenon-economics'
import { quantityScale } from '../../quantity'
import { divideUp, type SessionDrawdown } from '../../risk/account-protection'
import { PositiveMicrosSchema, SignedMicrosSchema, type NativeProtection, type Intent } from '../contracts'
import { flattenOpenOrders, ocoOrderGroupKey } from './order-pricing'
import type { ExecutionCapitalLimitFailure, ExecutionCapitalSnapshot } from './types'

type Entry = Pick<Intent, 'quantityAtoms' | 'limitPriceMicros' | 'symbol'>
type Bracket = Extract<NativeProtection, { readonly _tag: 'Bracket' | 'EquityShortBracket' }>
type Unverified = Extract<ExecutionCapitalLimitFailure, { readonly _tag: 'EntryProtectionUnverified' }>

export const bracketEntryRisk = (intent: Entry, protection: Bracket): Result.Result<bigint, Unverified> => {
  const sign = protection._tag === 'Bracket' ? 1n : -1n
  const quantity = BigInt(intent.quantityAtoms)
  const entryLimit = BigInt(intent.limitPriceMicros)
  const trigger = BigInt(protection.stopPriceMicros)
  const limit = BigInt(protection.stopLimitPriceMicros)
  const distance = sign * (entryLimit - limit)
  if (
    quantity <= 0n ||
    entryLimit <= 0n ||
    trigger <= 0n ||
    limit <= 0n ||
    sign * (trigger - limit) < 0n ||
    distance <= 0n
  )
    return Result.fail({ _tag: 'EntryProtectionUnverified', symbol: intent.symbol })
  return Result.succeed(divideUp(quantity * distance, quantityScale))
}

// Use the sealed V60 fee schedule at the current observation, including when the 3x flag is off.
// Earlier protocols retain their price-only stop-limit budget.
export const priceBracketEntry = (
  intent: Entry,
  protection: Bracket,
  v60FeeAt: string | undefined,
  referencePriceMicros?: bigint,
): Result.Result<{ readonly lossMicros: bigint; readonly requiredBuyingPowerMicros?: bigint }, Unverified> => {
  const risk = bracketEntryRisk(intent, protection)
  if (Result.isFailure(risk)) return Result.fail(risk.failure)
  if (v60FeeAt === undefined) return Result.succeed({ lossMicros: risk.success })
  const short = protection._tag === 'EquityShortBracket'
  const quantity = BigInt(intent.quantityAtoms)
  const entry = BigInt(intent.limitPriceMicros)
  const trigger = BigInt(protection.stopPriceMicros)
  const profit = BigInt(protection.profitLimitPriceMicros)
  if (
    quantity % quantityScale !== 0n ||
    !(short ? profit < entry && entry < trigger : trigger < entry && entry < profit)
  )
    return Result.fail({ _tag: 'EntryProtectionUnverified', symbol: intent.symbol })
  const priced = conservativeXenonEntryEconomics({
    protocol: candidateJevProtocolV60Document,
    symbol: intent.symbol,
    side: short ? 'SHORT' : 'LONG',
    feeAt: v60FeeAt,
    entryPriceMicros: entry,
    exposurePriceMicros:
      referencePriceMicros !== undefined && referencePriceMicros > entry ? referencePriceMicros : entry,
    stopLimitPriceMicros: BigInt(protection.stopLimitPriceMicros),
    shares: quantity / quantityScale,
  })
  if (Result.isFailure(priced)) return Result.fail({ _tag: 'EntryProtectionUnverified', symbol: intent.symbol })
  return Result.succeed({
    lossMicros: priced.success.conservativeStopLossMicros,
    requiredBuyingPowerMicros: priced.success.requiredBuyingPowerMicros,
  })
}

export type AggregateRiskBudgetKey = 'open' | 'daily' | 'drawdown' | 'session'
export type EntryRiskBudgetKey = AggregateRiskBudgetKey | 'order'

export interface BracketRiskBudgets {
  readonly open: bigint
  readonly daily: bigint
  readonly drawdown: bigint
  readonly session?: bigint
}

export interface SessionDrawdownEvaluation {
  readonly limitBps: number
  readonly highWaterEquityMicros: bigint
  readonly incurredLossMicros: bigint
  readonly observedBpsFloor: number | null
  readonly halted: boolean
  readonly remainingScaledMicros: bigint
  readonly haltLineScaledMicros: bigint
  readonly remainingHeadroomMicros: bigint
}

export interface EntryRiskBudgetEvaluation {
  readonly aggregateBudgets: BracketRiskBudgets
  readonly bindingAggregateBudget: AggregateRiskBudgetKey
  readonly bindingAggregateLimitMicros: bigint
  readonly existingRisk: RiskExposureBreakdown
  readonly remainingAggregateRiskMicros: bigint
  readonly baseMaxOrderRiskMicros?: bigint
  readonly maxOrderRiskMicros?: bigint
  readonly effectiveSingleOrderBudgetMicros: bigint
  readonly bindingOrderBudget: EntryRiskBudgetKey
  readonly sessionDrawdown?: SessionDrawdownEvaluation
}

export const evaluateSessionDrawdownState = (input: {
  readonly equityMicros: string
  readonly recorded: SessionDrawdown
  readonly hardHaltDrawdownBps: number
  readonly symbol: string
}): Result.Result<SessionDrawdownEvaluation, Unverified> => {
  const limitBps = input.hardHaltDrawdownBps
  if (
    !Number.isInteger(limitBps) ||
    limitBps <= 0 ||
    limitBps > 10_000 ||
    !Number.isInteger(input.recorded.maxDrawdownBpsFloor) ||
    input.recorded.maxDrawdownBpsFloor < 0 ||
    input.recorded.maxDrawdownBpsFloor > 10_000
  ) {
    return Result.fail({ _tag: 'EntryProtectionUnverified', symbol: input.symbol })
  }
  if (input.recorded.priorDenial) {
    const highWater = Schema.is(PositiveMicrosSchema)(input.recorded.highWaterEquityMicros)
      ? BigInt(input.recorded.highWaterEquityMicros)
      : 0n
    const equity = Schema.is(SignedMicrosSchema)(input.equityMicros) ? BigInt(input.equityMicros) : highWater
    return Result.succeed({
      limitBps,
      highWaterEquityMicros: highWater,
      incurredLossMicros: highWater > equity ? highWater - equity : 0n,
      observedBpsFloor: null,
      halted: true,
      remainingScaledMicros: 0n,
      haltLineScaledMicros: highWater * BigInt(limitBps),
      remainingHeadroomMicros: 0n,
    })
  }
  if (
    !Schema.is(SignedMicrosSchema)(input.equityMicros) ||
    !Schema.is(PositiveMicrosSchema)(input.recorded.highWaterEquityMicros)
  ) {
    return Result.fail({ _tag: 'EntryProtectionUnverified', symbol: input.symbol })
  }
  const equity = BigInt(input.equityMicros)
  const recordedHigh = BigInt(input.recorded.highWaterEquityMicros)
  if (equity <= 0n) {
    return Result.succeed({
      limitBps,
      highWaterEquityMicros: recordedHigh,
      incurredLossMicros: recordedHigh - equity,
      observedBpsFloor: 10_000,
      halted: true,
      remainingScaledMicros: 0n,
      haltLineScaledMicros: recordedHigh * BigInt(limitBps),
      remainingHeadroomMicros: 0n,
    })
  }
  const highWaterEquityMicros = equity > recordedHigh ? equity : recordedHigh
  const incurredLossMicros = highWaterEquityMicros - equity
  const haltLineScaledMicros = highWaterEquityMicros * BigInt(limitBps)
  const scaledLoss = incurredLossMicros * 10_000n
  const currentBpsFloor = Number(scaledLoss / highWaterEquityMicros)
  const observedBpsFloor = Math.max(input.recorded.maxDrawdownBpsFloor, currentBpsFloor)
  const halted = observedBpsFloor >= limitBps || scaledLoss >= haltLineScaledMicros
  const remainingScaledMicros = halted ? 0n : haltLineScaledMicros - scaledLoss
  // Exact integer proof: (incurred + L) * 10_000 < H * limitBps iff L <= (remainingScaled - 1) / 10_000.
  const remainingHeadroomMicros = halted || remainingScaledMicros <= 0n ? 0n : (remainingScaledMicros - 1n) / 10_000n
  return Result.succeed({
    limitBps,
    highWaterEquityMicros,
    incurredLossMicros,
    observedBpsFloor,
    halted,
    remainingScaledMicros,
    haltLineScaledMicros,
    remainingHeadroomMicros,
  })
}

export const heldBracketRiskBreakdown = (
  positions: readonly Pick<Position, 'symbol' | 'quantityAtoms' | 'marketPriceMicros'>[],
  openOrders: readonly Order[],
  v60FeeAt?: string,
): Result.Result<RiskExposureBreakdown, Unverified> => {
  const flat = flattenOpenOrders(openOrders)
  if (Result.isFailure(flat)) return Result.fail(flat.failure)
  return heldStopRiskBreakdown(
    positions,
    flat.success.map((order) => ({
      ...order,
      side: alpacaOrderSideToContract(order.side),
      orderType: alpacaOrderTypeToContract(order.orderType),
      group: ocoOrderGroupKey(order),
      activity: alpacaProtectionActivity(order.status),
    })),
    v60FeeAt === undefined ? undefined : { protocol: candidateJevProtocolV60Document, feeAt: v60FeeAt },
  )
}

export const heldBracketRisk = (
  positions: readonly Pick<Position, 'symbol' | 'quantityAtoms' | 'marketPriceMicros'>[],
  openOrders: readonly Order[],
  v60FeeAt?: string,
) => Result.map(heldBracketRiskBreakdown(positions, openOrders, v60FeeAt), (breakdown) => breakdown.totalRiskMicros)

export const jevBracketRiskBudgets = (input: {
  readonly equityMicros: bigint
  readonly maxAggregateOpenRiskBps: number
  readonly maxDailyLossMicros: bigint
  readonly dailyAnchorEquityMicros: bigint
  readonly maxDrawdownMicros: bigint
  readonly peakEquityMicros: bigint
  readonly sessionHeadroomMicros?: bigint
}): BracketRiskBudgets => {
  const observedDrawdown =
    input.peakEquityMicros > input.equityMicros ? input.peakEquityMicros - input.equityMicros : 0n
  return {
    open: (input.equityMicros * BigInt(input.maxAggregateOpenRiskBps)) / 10_000n,
    daily: input.maxDailyLossMicros + (input.equityMicros - input.dailyAnchorEquityMicros),
    drawdown: input.maxDrawdownMicros - observedDrawdown,
    ...(input.sessionHeadroomMicros === undefined ? {} : { session: input.sessionHeadroomMicros }),
  }
}

const bindingBudgetFrom = (
  budgets: BracketRiskBudgets,
): { readonly key: AggregateRiskBudgetKey; readonly limitMicros: bigint } => {
  let key: AggregateRiskBudgetKey = 'open'
  let limitMicros = budgets.open
  for (const candidate of ['daily', 'drawdown', 'session'] as const) {
    const value = budgets[candidate]
    if (value !== undefined && value < limitMicros) {
      key = candidate
      limitMicros = value
    }
  }
  return { key, limitMicros }
}

const throttledOrderRiskMicros = (
  equityMicros: bigint,
  baseMaxOrderRiskMicros: bigint,
  sessionDrawdown: SessionDrawdownEvaluation | undefined,
  entryRiskBudgetBps: number | undefined,
): bigint => {
  if (sessionDrawdown === undefined || entryRiskBudgetBps === undefined) return baseMaxOrderRiskMicros
  if (sessionDrawdown.halted || equityMicros <= 0n || sessionDrawdown.haltLineScaledMicros <= 0n) return 0n
  const throttled =
    (equityMicros * BigInt(entryRiskBudgetBps) * sessionDrawdown.remainingScaledMicros) /
    (10_000n * sessionDrawdown.haltLineScaledMicros)
  return throttled < baseMaxOrderRiskMicros ? throttled : baseMaxOrderRiskMicros
}

export const evaluateEntryRiskBudget = (input: {
  readonly equityMicros: bigint
  readonly positions: readonly Pick<Position, 'symbol' | 'quantityAtoms' | 'marketPriceMicros'>[]
  readonly openOrders: readonly Order[]
  readonly v60FeeAt?: string
  readonly budgets: BracketRiskBudgets
  readonly sessionDrawdown?: SessionDrawdownEvaluation
  readonly entryRiskBudgetBps?: number
  readonly baseMaxOrderRiskMicros?: bigint
}): Result.Result<EntryRiskBudgetEvaluation, Unverified> => {
  const existing = heldBracketRiskBreakdown(input.positions, input.openOrders, input.v60FeeAt)
  if (Result.isFailure(existing)) return Result.fail(existing.failure)
  const aggregateBudgets: BracketRiskBudgets =
    input.sessionDrawdown !== undefined && input.budgets.session === undefined
      ? { ...input.budgets, session: input.sessionDrawdown.remainingHeadroomMicros }
      : input.budgets
  const binding = bindingBudgetFrom(aggregateBudgets)
  const remainingAggregateRiskMicros = binding.limitMicros - existing.success.totalRiskMicros
  const maxOrderRiskMicros =
    input.baseMaxOrderRiskMicros === undefined
      ? undefined
      : throttledOrderRiskMicros(
          input.equityMicros,
          input.baseMaxOrderRiskMicros,
          input.sessionDrawdown,
          input.entryRiskBudgetBps,
        )
  const clampedRemaining = remainingAggregateRiskMicros > 0n ? remainingAggregateRiskMicros : 0n
  const orderBinds = maxOrderRiskMicros !== undefined && maxOrderRiskMicros < clampedRemaining
  return Result.succeed({
    aggregateBudgets,
    bindingAggregateBudget: binding.key,
    bindingAggregateLimitMicros: binding.limitMicros,
    existingRisk: existing.success,
    remainingAggregateRiskMicros,
    ...(input.baseMaxOrderRiskMicros === undefined ? {} : { baseMaxOrderRiskMicros: input.baseMaxOrderRiskMicros }),
    ...(maxOrderRiskMicros === undefined ? {} : { maxOrderRiskMicros }),
    effectiveSingleOrderBudgetMicros: orderBinds ? maxOrderRiskMicros : clampedRemaining,
    bindingOrderBudget: orderBinds ? 'order' : binding.key,
    ...(input.sessionDrawdown === undefined ? {} : { sessionDrawdown: input.sessionDrawdown }),
  })
}

export const validateBracketRisk = (
  snapshot: ExecutionCapitalSnapshot,
  intent: Entry,
  protection: Bracket,
  budgets: BracketRiskBudgets,
  v60?: {
    readonly maxOrderRiskMicros: bigint
    readonly openingFundingMicros: bigint
    readonly referencePriceMicros: bigint | undefined
    readonly sessionDrawdown?: SessionDrawdownEvaluation
    readonly entryRiskBudgetBps?: number
  },
): Result.Result<void, ExecutionCapitalLimitFailure> => {
  const feeAt = v60 === undefined ? undefined : snapshot.account.observedAt
  const entry = priceBracketEntry(intent, protection, feeAt, v60?.referencePriceMicros)
  if (Result.isFailure(entry)) return Result.fail(entry.failure)
  const { lossMicros, requiredBuyingPowerMicros } = entry.success
  if (v60 !== undefined && requiredBuyingPowerMicros !== undefined) {
    const funding = v60.openingFundingMicros + requiredBuyingPowerMicros
    if (funding > BigInt(snapshot.account.buyingPowerMicros))
      return Result.fail({
        _tag: 'BuyingPowerExceeded',
        availableMicros: snapshot.account.buyingPowerMicros,
        proposedMicros: funding.toString(),
      })
  }
  const evaluation = evaluateEntryRiskBudget({
    equityMicros: BigInt(snapshot.account.equityMicros),
    positions: snapshot.positions,
    openOrders: snapshot.openOrders,
    ...(feeAt === undefined ? {} : { v60FeeAt: feeAt }),
    budgets,
    ...(v60?.sessionDrawdown === undefined ? {} : { sessionDrawdown: v60.sessionDrawdown }),
    ...(v60?.entryRiskBudgetBps === undefined ? {} : { entryRiskBudgetBps: v60.entryRiskBudgetBps }),
    ...(v60 === undefined ? {} : { baseMaxOrderRiskMicros: v60.maxOrderRiskMicros }),
  })
  if (Result.isFailure(evaluation)) return Result.fail(evaluation.failure)
  const budgetEval = evaluation.success
  const projected = lossMicros + budgetEval.existingRisk.totalRiskMicros
  if (projected > budgetEval.bindingAggregateLimitMicros)
    return Result.fail({
      _tag: 'ProjectedEntryRiskExceeded',
      budget: budgetEval.bindingAggregateBudget,
      remainingMicros: budgetEval.bindingAggregateLimitMicros.toString(),
      projectedMicros: projected.toString(),
    })
  if (budgetEval.maxOrderRiskMicros !== undefined && lossMicros > budgetEval.maxOrderRiskMicros)
    return Result.fail({
      _tag: 'ProjectedEntryRiskExceeded',
      budget: 'order',
      remainingMicros: budgetEval.maxOrderRiskMicros.toString(),
      projectedMicros: lossMicros.toString(),
    })
  return Result.succeed(undefined)
}
