import { Result } from 'effect'
import type { Order, Position } from '../../broker/alpaca/model'
import {
  alpacaOrderSideToContract,
  alpacaOrderTypeToContract,
  alpacaProtectionActivity,
} from '../../broker/alpaca/wire-adapters'
import { heldStopRisk } from '../../jev/held-stop-risk'
import { candidateJevProtocolV60Document } from '../../jev/protocol'
import { conservativeXenonEntryEconomics } from '../../jev/xenon-economics'
import { quantityScale } from '../../quantity'
import { divideUp } from '../../risk/account-protection'
import type { NativeProtection, Intent } from '../contracts'
import { ocoOrderGroupKey } from './order-pricing'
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

export const heldBracketRisk = (
  positions: readonly Pick<Position, 'symbol' | 'quantityAtoms' | 'marketPriceMicros'>[],
  openOrders: readonly Order[],
  v60FeeAt?: string,
) =>
  heldStopRisk(
    positions,
    openOrders.map((order) => ({
      ...order,
      side: alpacaOrderSideToContract(order.side),
      orderType: alpacaOrderTypeToContract(order.orderType),
      group: ocoOrderGroupKey(order),
      activity: alpacaProtectionActivity(order.status),
    })),
    v60FeeAt === undefined ? undefined : { protocol: candidateJevProtocolV60Document, feeAt: v60FeeAt },
  )

export const jevBracketRiskBudgets = (input: {
  readonly equityMicros: bigint
  readonly maxAggregateOpenRiskBps: number
  readonly maxDailyLossMicros: bigint
  readonly dailyAnchorEquityMicros: bigint
  readonly maxDrawdownMicros: bigint
  readonly peakEquityMicros: bigint
}): Record<'open' | 'daily' | 'drawdown', bigint> => {
  const observedDrawdown =
    input.peakEquityMicros > input.equityMicros ? input.peakEquityMicros - input.equityMicros : 0n
  return {
    open: (input.equityMicros * BigInt(input.maxAggregateOpenRiskBps)) / 10_000n,
    daily: input.maxDailyLossMicros + (input.equityMicros - input.dailyAnchorEquityMicros),
    drawdown: input.maxDrawdownMicros - observedDrawdown,
  }
}

export const validateBracketRisk = (
  snapshot: ExecutionCapitalSnapshot,
  intent: Entry,
  protection: Bracket,
  budgets: Record<'open' | 'daily' | 'drawdown', bigint>,
  v60?: {
    readonly maxOrderRiskMicros: bigint
    readonly openingFundingMicros: bigint
    readonly referencePriceMicros: bigint | undefined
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
  const held = heldBracketRisk(snapshot.positions, snapshot.openOrders, feeAt)
  if (Result.isFailure(held)) return Result.fail(held.failure)
  const projected = lossMicros + held.success
  const budget = (['daily', 'drawdown'] as const).reduce<keyof typeof budgets>(
    (smallest, key) => (budgets[key] < budgets[smallest] ? key : smallest),
    'open',
  )
  if (projected > budgets[budget])
    return Result.fail({
      _tag: 'ProjectedEntryRiskExceeded',
      budget,
      remainingMicros: budgets[budget].toString(),
      projectedMicros: projected.toString(),
    })
  if (v60 !== undefined && lossMicros > v60.maxOrderRiskMicros)
    return Result.fail({
      _tag: 'ProjectedEntryRiskExceeded',
      budget: 'order',
      remainingMicros: v60.maxOrderRiskMicros.toString(),
      projectedMicros: lossMicros.toString(),
    })
  return Result.succeed(undefined)
}
