import { Result } from 'effect'

import { OrderSide, OrderType, type Order, type Position } from '../execution/contracts'
import { quantityScale } from '../quantity'
import { absolute, divideUp } from '../risk/account-protection'
import { jevExitLimitValue } from './liquidation-economics'
import type { JevProtocolMaterial } from './protocol'
import { isJevProtocolV62OrNewer } from './protocol-features'
import { shortCoverCostMicros } from './short-entry'
import { netV62SleeveStopRiskMicros, type V62SleeveStopRiskLeg } from './v62-risk-policy'

export interface StopExitCosts {
  readonly protocol: JevProtocolMaterial
  readonly feeAt: string
  /** Optional protocol version override used by dormant v62 callers prior to registry cutover. */
  readonly protocolSchemaVersion?: string
  /** Explicit symbols proven to belong to an F1/F3 hedged basket under v62. */
  readonly hedgeEligibleSymbols?: ReadonlySet<string>
  /** Optional persisted sleeve tags by symbol for F1/F3 hedge eligibility under v62. */
  readonly symbolTags?: Readonly<Record<string, string>>
}

export interface HeldStopRiskBreakdown {
  readonly longRiskMicros: bigint
  readonly shortRiskMicros: bigint
  readonly hedgedLongRiskMicros: bigint
  readonly hedgedShortRiskMicros: bigint
  readonly unhedgedRiskMicros: bigint
  readonly grossRiskMicros: bigint
  readonly nettedRiskMicros: bigint
  readonly effectiveRiskMicros: bigint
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

// Account equity already reflects mark-to-market P&L. The remaining price loss
// starts at that mark, not the historical cost. A limit is a scenario, not a
// guaranteed fill. Missing protection or a gap through the limit admits no new risk.
const heldLoss = (
  position: Pick<Position, 'symbol' | 'quantityAtoms' | 'marketPriceMicros'>,
  outstanding: Map<string, ProtectionOrder>,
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
    const distance = sign * (mark - limit)
    if (limit <= 0n || trigger <= 0n || sign * (trigger - limit) < 0n || distance <= 0n) return null
    groups.add(group)
    covered += size
    if (costs === undefined) {
      loss += size * distance
      continue
    }
    // Each residual settles separately. Round its proceeds down or cover cost up
    // before combining stops, but value the position at its mark only once.
    const leg = { ...costs, symbol: stop.symbol, quantityAtoms: size }
    if (quantity > 0n) {
      const exit = jevExitLimitValue({ ...leg, limitPriceMicros: limit })
      if (Result.isFailure(exit)) return null
      loss += size * mark - exit.success.conservativeNetMicros * quantityScale
    } else {
      const cover = shortCoverCostMicros({ ...leg, priceMicros: limit })
      if (Result.isFailure(cover)) return null
      loss += cover.success * quantityScale - size * mark
    }
  }
  return covered === absolute(quantity) ? divideUp(loss, quantityScale) : null
}

export const heldStopRiskBreakdown = (
  positions: readonly Pick<Position, 'symbol' | 'quantityAtoms' | 'marketPriceMicros'>[],
  openOrders: readonly ProtectionOrder[],
  costs: StopExitCosts | undefined,
): Result.Result<HeldStopRiskBreakdown, { readonly _tag: 'EntryProtectionUnverified'; readonly symbol: string }> => {
  const outstanding = new Map<string, ProtectionOrder>()
  for (const order of openOrders) {
    if (outstanding.has(order.brokerOrderId))
      return Result.fail({ _tag: 'EntryProtectionUnverified', symbol: order.symbol })
    outstanding.set(order.brokerOrderId, order)
  }
  const legs: V62SleeveStopRiskLeg[] = []
  for (const position of positions) {
    const loss = heldLoss(position, outstanding, costs)
    if (loss === null) return Result.fail({ _tag: 'EntryProtectionUnverified', symbol: position.symbol })
    if (loss <= 0n) continue
    const tag = costs?.symbolTags?.[position.symbol]
    const hedgeEligible = costs?.hedgeEligibleSymbols?.has(position.symbol) === true
    legs.push({
      side: BigInt(position.quantityAtoms) < 0n ? 'SHORT' : 'LONG',
      riskMicros: loss,
      ...(tag === undefined ? {} : { tag }),
      ...(hedgeEligible ? { hedgeEligible: true } : {}),
    })
  }
  // An opening root can fill without a current position. Its loss is unknown
  // until its protection is reconciled, even when buying power is sufficient.
  const unverified = outstanding.values().next().value
  if (unverified !== undefined) return Result.fail({ _tag: 'EntryProtectionUnverified', symbol: unverified.symbol })
  const summary = netV62SleeveStopRiskMicros(legs)
  const isV62 = costs !== undefined && isJevProtocolV62OrNewer(costs.protocolSchemaVersion ?? costs.protocol)
  return Result.succeed({
    longRiskMicros: summary.longRiskMicros,
    shortRiskMicros: summary.shortRiskMicros,
    hedgedLongRiskMicros: summary.hedgedLongRiskMicros,
    hedgedShortRiskMicros: summary.hedgedShortRiskMicros,
    unhedgedRiskMicros: summary.unhedgedRiskMicros,
    grossRiskMicros: summary.grossRiskMicros,
    nettedRiskMicros: summary.nettedRiskMicros,
    effectiveRiskMicros: isV62 ? summary.nettedRiskMicros : summary.grossRiskMicros,
  })
}

export const heldStopRisk = (
  positions: readonly Pick<Position, 'symbol' | 'quantityAtoms' | 'marketPriceMicros'>[],
  openOrders: readonly ProtectionOrder[],
  costs: StopExitCosts | undefined,
): Result.Result<bigint, { readonly _tag: 'EntryProtectionUnverified'; readonly symbol: string }> =>
  Result.map(heldStopRiskBreakdown(positions, openOrders, costs), (breakdown) => breakdown.effectiveRiskMicros)
