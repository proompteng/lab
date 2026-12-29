import { Result } from 'effect'
import type { Order, Position } from '../../broker/alpaca/model'
import {
  alpacaOrderSideToContract,
  alpacaOrderTypeToContract,
  isAlpacaActiveRawOrderStatus,
  isAlpacaHeldOrderStatus,
} from '../../broker/alpaca/wire-adapters'
import { heldStopRisk, type StopExitCosts } from '../../jev/held-stop-risk'
import { quantityScale } from '../../quantity'
import { divideUp } from '../../risk/account-protection'
import { type NativeProtection, type Intent } from '../contracts'
import { ocoOrderGroupKey } from './order-pricing'
import type { ExecutionCapitalLimitFailure, ExecutionCapitalSnapshot } from './types'

export const bracketEntryRisk = (
  intent: Pick<Intent, 'quantityAtoms' | 'limitPriceMicros' | 'symbol'>,
  protection: Extract<NativeProtection, { readonly _tag: 'Bracket' | 'EquityShortBracket' }>,
): Result.Result<bigint, Extract<ExecutionCapitalLimitFailure, { readonly _tag: 'EntryProtectionUnverified' }>> => {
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

export const heldBracketRisk = (
  positions: readonly Pick<Position, 'symbol' | 'quantityAtoms' | 'marketPriceMicros'>[],
  openOrders: readonly Order[],
  costs?: StopExitCosts,
) =>
  heldStopRisk(
    positions,
    openOrders.map((order) => ({
      ...order,
      side: alpacaOrderSideToContract(order.side),
      orderType: alpacaOrderTypeToContract(order.orderType),
      group: ocoOrderGroupKey(order),
      working: isAlpacaActiveRawOrderStatus(order.status),
      held: isAlpacaHeldOrderStatus(order.status),
    })),
    costs,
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
  intent: Pick<Intent, 'quantityAtoms' | 'limitPriceMicros' | 'symbol'>,
  protection: Extract<NativeProtection, { readonly _tag: 'Bracket' | 'EquityShortBracket' }>,
  budgets: Record<'open' | 'daily' | 'drawdown', bigint>,
): Result.Result<void, ExecutionCapitalLimitFailure> => {
  const entry = bracketEntryRisk(intent, protection)
  if (Result.isFailure(entry)) return Result.fail(entry.failure)
  const held = heldBracketRisk(snapshot.positions, snapshot.openOrders)
  if (Result.isFailure(held)) return Result.fail(held.failure)
  const projected = entry.success + held.success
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
  return Result.succeed(undefined)
}
