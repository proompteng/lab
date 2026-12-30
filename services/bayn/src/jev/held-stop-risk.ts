import { Result } from 'effect'

import { OrderSide, OrderType, type Order, type Position } from '../execution/contracts'
import { quantityScale } from '../quantity'
import { absolute, divideUp } from '../risk/account-protection'
import { jevExitLimitValue } from './liquidation-economics'
import type { JevProtocolMaterial } from './protocol'
import { shortCoverCostMicros } from './short-entry'
import { conservativeXenonEntryEconomics } from './xenon-economics'

export interface StopExitCosts {
  readonly protocol: JevProtocolMaterial
  readonly feeAt: string
}

export interface RiskExposureBreakdown {
  readonly heldMarkedRiskMicros: bigint
  readonly openReservationRiskMicros: bigint
  readonly totalRiskMicros: bigint
}

interface PartialBracketCoverage {
  readonly symbol: string
  readonly signedAtoms: bigint
  readonly stopTriggerMicros: bigint
  readonly stopLimitPriceMicros: bigint
}

type ProtectionOrder = Pick<
  Order,
  | 'brokerOrderId'
  | 'parentBrokerOrderId'
  | 'symbol'
  | 'side'
  | 'quantityAtoms'
  | 'filledQuantityAtoms'
  | 'stopPriceMicros'
  | 'limitPriceMicros'
> & {
  readonly orderType: OrderType | undefined
  readonly group: string | undefined
  readonly activity: 'WORKING' | 'HELD' | 'INACTIVE'
}

const remaining = (order: ProtectionOrder) => {
  if (order.quantityAtoms === undefined) return 0n
  const filled = BigInt(order.filledQuantityAtoms)
  return filled < 0n ? 0n : BigInt(order.quantityAtoms) - filled
}

// Only exit legs belonging to an existing position can be removed from the
// outstanding order book. A held stop needs its active profit sibling.
const consumeProtection = (stop: ProtectionOrder, outstanding: Map<string, ProtectionOrder>) => {
  const parent = stop.parentBrokerOrderId
  let sibling: ProtectionOrder | undefined
  if (parent !== undefined) {
    for (const other of outstanding.values()) {
      if (
        other.symbol === stop.symbol &&
        other.side === stop.side &&
        other.orderType === OrderType.Limit &&
        other.group === parent &&
        other.activity === 'WORKING' &&
        remaining(other) === remaining(stop)
      ) {
        sibling = other
        break
      }
    }
  }
  if (stop.activity !== 'WORKING' && !(stop.activity === 'HELD' && sibling !== undefined)) return false
  if (sibling !== undefined) outstanding.delete(sibling.brokerOrderId)
  return outstanding.delete(stop.brokerOrderId)
}

const parsePositive = (value: string | undefined): bigint | null => {
  if (value === undefined || !/^[1-9][0-9]*$/.test(value)) return null
  return BigInt(value)
}

const parseNonNegative = (value: string): bigint | null => {
  if (!/^(?:0|[1-9][0-9]*)$/.test(value)) return null
  return BigInt(value)
}

// A working opening bracket reserves entry-to-stop-limit risk on its unfilled remainder
// and transfers stop coverage to its filled shares without double-counting the OCO pair.
const consumeWorkingOpeningBrackets = (
  outstanding: Map<string, ProtectionOrder>,
  costs: StopExitCosts | undefined,
): Result.Result<
  {
    readonly openReservationRiskMicros: bigint
    readonly partialCoverageBySymbol: Map<string, PartialBracketCoverage[]>
  },
  { readonly _tag: 'EntryProtectionUnverified'; readonly symbol: string }
> => {
  let openReservationRiskMicros = 0n
  const partialCoverageBySymbol = new Map<string, PartialBracketCoverage[]>()
  const childrenByParent = new Map<string, ProtectionOrder[]>()
  for (const order of outstanding.values()) {
    if (order.parentBrokerOrderId === undefined) continue
    const list = childrenByParent.get(order.parentBrokerOrderId) ?? []
    list.push(order)
    childrenByParent.set(order.parentBrokerOrderId, list)
  }

  for (const [parentId, children] of childrenByParent) {
    const parent = outstanding.get(parentId)
    if (parent === undefined) continue
    // Same-side parent+child groups are protective OCO exits handled in Phase 2, not opening brackets.
    if (children.every((child) => child.side === parent.side)) continue
    const qty = parsePositive(parent.quantityAtoms)
    const filled = parseNonNegative(parent.filledQuantityAtoms)
    const entryLimit = parsePositive(parent.limitPriceMicros)
    if (
      parent.parentBrokerOrderId !== undefined ||
      parent.orderType !== OrderType.Limit ||
      parent.activity !== 'WORKING' ||
      qty === null ||
      filled === null ||
      filled >= qty ||
      entryLimit === null ||
      children.length !== 2
    ) {
      return Result.fail({ _tag: 'EntryProtectionUnverified', symbol: parent.symbol })
    }
    const oppositeSide = parent.side === OrderSide.Buy ? OrderSide.Sell : OrderSide.Buy
    const stop = children.find((child) => child.orderType === OrderType.StopLimit)
    const profit = children.find((child) => child.orderType === OrderType.Limit)
    if (stop === undefined || profit === undefined || stop === profit) {
      return Result.fail({ _tag: 'EntryProtectionUnverified', symbol: parent.symbol })
    }
    for (const child of [stop, profit]) {
      const childQty = parsePositive(child.quantityAtoms)
      const childFilled = parseNonNegative(child.filledQuantityAtoms)
      if (
        child.symbol !== parent.symbol ||
        child.side !== oppositeSide ||
        childQty !== qty ||
        childFilled !== 0n ||
        (child.activity !== 'WORKING' && child.activity !== 'HELD')
      ) {
        return Result.fail({ _tag: 'EntryProtectionUnverified', symbol: parent.symbol })
      }
    }
    const stopTrigger = parsePositive(stop.stopPriceMicros)
    const stopLimit = parsePositive(stop.limitPriceMicros)
    const profitLimit = parsePositive(profit.limitPriceMicros)
    const sign = parent.side === OrderSide.Buy ? 1n : -1n
    if (
      stopTrigger === null ||
      stopLimit === null ||
      profitLimit === null ||
      sign * (stopTrigger - stopLimit) < 0n ||
      sign * (entryLimit - stopTrigger) <= 0n ||
      sign * (entryLimit - stopLimit) <= 0n ||
      sign * (profitLimit - entryLimit) <= 0n
    ) {
      return Result.fail({ _tag: 'EntryProtectionUnverified', symbol: parent.symbol })
    }
    const unfilled = qty - filled
    if (costs !== undefined) {
      if (unfilled % quantityScale !== 0n) {
        return Result.fail({ _tag: 'EntryProtectionUnverified', symbol: parent.symbol })
      }
      const priced = conservativeXenonEntryEconomics({
        protocol: costs.protocol,
        symbol: parent.symbol,
        side: parent.side === OrderSide.Buy ? 'LONG' : 'SHORT',
        feeAt: costs.feeAt,
        entryPriceMicros: entryLimit,
        exposurePriceMicros: entryLimit,
        stopLimitPriceMicros: stopLimit,
        shares: unfilled / quantityScale,
      })
      if (Result.isFailure(priced)) {
        return Result.fail({ _tag: 'EntryProtectionUnverified', symbol: parent.symbol })
      }
      openReservationRiskMicros += priced.success.conservativeStopLossMicros
    } else {
      openReservationRiskMicros += divideUp(unfilled * (sign * (entryLimit - stopLimit)), quantityScale)
    }
    outstanding.delete(parent.brokerOrderId)
    outstanding.delete(stop.brokerOrderId)
    outstanding.delete(profit.brokerOrderId)
    if (filled > 0n) {
      const list = partialCoverageBySymbol.get(parent.symbol) ?? []
      list.push({
        symbol: parent.symbol,
        signedAtoms: sign * filled,
        stopTriggerMicros: stopTrigger,
        stopLimitPriceMicros: stopLimit,
      })
      partialCoverageBySymbol.set(parent.symbol, list)
    }
  }

  return Result.succeed({ openReservationRiskMicros, partialCoverageBySymbol })
}

// Account equity already reflects mark-to-market P&L. The remaining price loss
// starts at that mark, not the historical cost. A limit is a scenario, not a
// guaranteed fill. Missing protection or a gap through the limit admits no new risk.
const heldLoss = (
  position: Pick<Position, 'symbol' | 'quantityAtoms' | 'marketPriceMicros'>,
  outstanding: Map<string, ProtectionOrder>,
  partialCoverageBySymbol: Map<string, PartialBracketCoverage[]>,
  costs: StopExitCosts | undefined,
) => {
  const quantity = BigInt(position.quantityAtoms)
  if (quantity === 0n) return 0n
  const sign = quantity > 0n ? 1n : -1n
  const side = quantity > 0n ? OrderSide.Sell : OrderSide.Buy
  const mark = BigInt(position.marketPriceMicros)
  if (mark <= 0n) return null
  const groups = new Set<string>()
  let covered = 0n
  let loss = 0n

  const addStopLoss = (size: bigint, trigger: bigint, limit: bigint): boolean => {
    const distance = sign * (mark - limit)
    if (limit <= 0n || trigger <= 0n || sign * (trigger - limit) < 0n || distance <= 0n) return false
    covered += size
    if (costs === undefined) {
      loss += size * distance
      return true
    }
    // Each residual settles separately. Round its proceeds down or cover cost up
    // before combining stops, but value the position at its mark only once.
    const leg = { ...costs, symbol: position.symbol, quantityAtoms: size }
    if (quantity > 0n) {
      const exit = jevExitLimitValue({ ...leg, limitPriceMicros: limit })
      if (Result.isFailure(exit)) return false
      loss += size * mark - exit.success.conservativeNetMicros * quantityScale
    } else {
      const cover = shortCoverCostMicros({ ...leg, priceMicros: limit })
      if (Result.isFailure(cover)) return false
      loss += cover.success * quantityScale - size * mark
    }
    return true
  }

  const partials = partialCoverageBySymbol.get(position.symbol)
  if (partials !== undefined) {
    partialCoverageBySymbol.delete(position.symbol)
    for (const partial of partials) {
      if (partial.signedAtoms * sign <= 0n) return null
      if (!addStopLoss(absolute(partial.signedAtoms), partial.stopTriggerMicros, partial.stopLimitPriceMicros))
        return null
    }
  }

  for (const stop of outstanding.values()) {
    if (stop.symbol !== position.symbol || stop.side !== side || stop.orderType !== OrderType.StopLimit) continue
    const group = stop.group ?? stop.brokerOrderId
    const size = remaining(stop)
    if (
      size <= 0n ||
      groups.has(group) ||
      !consumeProtection(stop, outstanding) ||
      stop.stopPriceMicros === undefined ||
      stop.limitPriceMicros === undefined
    )
      return null
    const limit = BigInt(stop.limitPriceMicros)
    const trigger = BigInt(stop.stopPriceMicros)
    if (!addStopLoss(size, trigger, limit)) return null
    groups.add(group)
  }
  return covered === absolute(quantity) ? divideUp(loss, quantityScale) : null
}

export const heldStopRiskBreakdown = (
  positions: readonly Pick<Position, 'symbol' | 'quantityAtoms' | 'marketPriceMicros'>[],
  openOrders: readonly ProtectionOrder[],
  costs: StopExitCosts | undefined,
): Result.Result<RiskExposureBreakdown, { readonly _tag: 'EntryProtectionUnverified'; readonly symbol: string }> => {
  const outstanding = new Map<string, ProtectionOrder>()
  for (const order of openOrders) {
    if (outstanding.has(order.brokerOrderId))
      return Result.fail({ _tag: 'EntryProtectionUnverified', symbol: order.symbol })
    outstanding.set(order.brokerOrderId, order)
  }
  const opening = consumeWorkingOpeningBrackets(outstanding, costs)
  if (Result.isFailure(opening)) return Result.fail(opening.failure)
  const { openReservationRiskMicros, partialCoverageBySymbol } = opening.success

  let heldMarkedRiskMicros = 0n
  for (const position of positions) {
    const loss = heldLoss(position, outstanding, partialCoverageBySymbol, costs)
    if (loss === null) return Result.fail({ _tag: 'EntryProtectionUnverified', symbol: position.symbol })
    heldMarkedRiskMicros += loss
  }
  const unmatchedPartial = partialCoverageBySymbol.keys().next().value
  if (unmatchedPartial !== undefined)
    return Result.fail({ _tag: 'EntryProtectionUnverified', symbol: unmatchedPartial })
  // An opening root can fill without a current position. Its loss is unknown
  // until its protection is reconciled, even when buying power is sufficient.
  const unverified = outstanding.values().next().value
  if (unverified !== undefined) return Result.fail({ _tag: 'EntryProtectionUnverified', symbol: unverified.symbol })
  return Result.succeed({
    heldMarkedRiskMicros,
    openReservationRiskMicros,
    totalRiskMicros: heldMarkedRiskMicros + openReservationRiskMicros,
  })
}

export const heldStopRisk = (
  positions: readonly Pick<Position, 'symbol' | 'quantityAtoms' | 'marketPriceMicros'>[],
  openOrders: readonly ProtectionOrder[],
  costs: StopExitCosts | undefined,
): Result.Result<bigint, { readonly _tag: 'EntryProtectionUnverified'; readonly symbol: string }> =>
  Result.map(heldStopRiskBreakdown(positions, openOrders, costs), (breakdown) => breakdown.totalRiskMicros)
