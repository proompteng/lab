import { isDeepStrictEqual } from 'node:util'
import { Result } from 'effect'

import { OrderClass, type Order as BrokerOrder } from '../broker/alpaca/model'
import { verifyProtectionGroup, type RatchetedStopLineage } from '../broker/alpaca/protection-group'
import {
  alpacaOrderStatusToContract,
  alpacaOrderTypeToContract,
  alpacaProtectionActivity,
  isAlpacaHeldOrderStatus,
} from '../broker/alpaca/wire-adapters'
import { orderObservation } from '../broker/observations'
import type { ReconciliationPassResult } from '../reconciler'
import {
  isBracketProtection,
  isEquityShortProtection,
  isOcoProtection,
  OrderStatus,
  OrderType,
  type Order,
} from './contracts'

export interface ReconciledProtectionOrdersOptions {
  /**
   * Optional opt-in audited stop-ratchet lineages keyed by parent brokerOrderId or intentId.
   * When omitted (v45 default), every group must match its original unratcheted entry stop terms.
   */
  readonly ratchetedStopLineages?: ReadonlyMap<string, RatchetedStopLineage>
  /**
   * Optional opt-in inclusion of verified working unfilled/partially filled opening brackets
   * so pre-submit planning reserves their opening risk without weakening filled-bracket checks.
   */
  readonly includeOpeningBracketReservations?: boolean
}

const pending = (order: Order) =>
  order.status === OrderStatus.New ||
  order.status === OrderStatus.Pending ||
  order.status === OrderStatus.PartiallyFilled

type ProtectionSnapshot = Pick<ReconciliationPassResult, 'brokerState' | 'protectionGroups'>

export const normalizedProtectionActivity = (status: OrderStatus) =>
  status === OrderStatus.Pending
    ? 'HELD'
    : status === OrderStatus.New || status === OrderStatus.PartiallyFilled
      ? 'WORKING'
      : 'INACTIVE'

// Normalization collapses accepted, held and cancel-pending statuses. Preserve the
// verified distinction in the entry observation without rewriting ledger orders.
export const reconciledProtectionActivity = (result: ProtectionSnapshot) => {
  const ambiguous = result.brokerState.orders.filter(
    (order) => order.status === OrderStatus.Pending || order.status === OrderStatus.PartiallyFilled,
  )
  if (ambiguous.length === 0) return {}
  const verified = new Map(
    reconciledOpenProtectionOrders(result)?.map(
      (order) => [order.brokerOrderId, alpacaProtectionActivity(order.status)] as const,
    ),
  )
  if (ambiguous.every((order) => verified.get(order.brokerOrderId) === normalizedProtectionActivity(order.status)))
    return {}
  return {
    protectionActivity: Object.fromEntries(
      ambiguous.map(({ brokerOrderId }) => [brokerOrderId, verified.get(brokerOrderId) ?? 'INACTIVE'] as const),
    ),
  }
}

/**
 * Reconciliation proves economics; the original nested read and immutable intent prove child identity.
 * Reproduce every admitted order against that same reconciled state before carrying its actual raw
 * exposure into the existing fresh-snapshot and capital checks. Unknown or incomplete groups stay blocked.
 */
export const reconciledOpenProtectionOrders = (
  result: ProtectionSnapshot,
  options?: ReconciledProtectionOrdersOptions,
): readonly BrokerOrder[] | null => {
  const { brokerState } = result
  const active = brokerState.orders.filter(pending)
  if (active.length === 0) return []
  const byId = new Map(brokerState.orders.map((order) => [order.brokerOrderId, order]))
  if (byId.size !== brokerState.orders.length) return null
  const activeIds = new Set(active.map((order) => order.brokerOrderId))
  const admitted = new Map<string, BrokerOrder>()
  const parents = new Set<string>()
  const clients = new Set<string>()
  const residualBySymbol = new Map<string, bigint>()
  for (const group of result.protectionGroups ?? []) {
    const parent = group.parent.value
    const children = parent.legs ?? []
    if (!activeIds.has(parent.brokerOrderId) && !children.some((child) => activeIds.has(child.brokerOrderId))) continue
    const bracket = isBracketProtection(group.protection)
    const oco = isOcoProtection(group.protection)
    const ratchetedStopLineage =
      group.ratchetedStopLineage ??
      options?.ratchetedStopLineages?.get(parent.brokerOrderId) ??
      options?.ratchetedStopLineages?.get(group.intentId)
    const verified = verifyProtectionGroup(
      parent,
      ratchetedStopLineage === undefined ? group : { ...group, ratchetedStopLineage },
    )
    const parentStatus = alpacaOrderStatusToContract(parent.status)
    const parentFilled = BigInt(parent.filledQuantityAtoms)
    const groupQuantity = BigInt(group.quantityAtoms)
    const filledBracket =
      bracket &&
      parentStatus === OrderStatus.Filled &&
      parent.filledQuantityAtoms === group.quantityAtoms &&
      children.length === 2 &&
      children.every(
        (child) =>
          activeIds.has(child.brokerOrderId) &&
          (child.orderClass === OrderClass.Simple || child.orderClass === OrderClass.Bracket) &&
          !(alpacaOrderTypeToContract(child.orderType) === OrderType.Limit && isAlpacaHeldOrderStatus(child.status)) &&
          child.legs === undefined,
      )
    const workingOpeningBracket =
      options?.includeOpeningBracketReservations === true &&
      bracket &&
      activeIds.has(parent.brokerOrderId) &&
      (parentStatus === OrderStatus.New || parentStatus === OrderStatus.PartiallyFilled) &&
      alpacaProtectionActivity(parent.status) === 'WORKING' &&
      alpacaOrderTypeToContract(parent.orderType) === OrderType.Limit &&
      parentFilled >= 0n &&
      parentFilled < groupQuantity &&
      children.length === 2 &&
      children.every((child) => {
        const childActivity = alpacaProtectionActivity(child.status)
        return (
          activeIds.has(child.brokerOrderId) &&
          (child.orderClass === OrderClass.Simple || child.orderClass === OrderClass.Bracket) &&
          child.legs === undefined &&
          child.filledQuantityAtoms === '0' &&
          (childActivity === 'WORKING' || childActivity === 'HELD')
        )
      })
    const structureValid = bracket
      ? filledBracket || workingOpeningBracket
      : oco &&
        parent.orderClass === OrderClass.OneCancelsOther &&
        alpacaOrderTypeToContract(parent.orderType) === OrderType.Limit &&
        !isAlpacaHeldOrderStatus(parent.status) &&
        activeIds.has(parent.brokerOrderId) &&
        children.length === 1 &&
        children.every(
          (stop) =>
            activeIds.has(stop.brokerOrderId) &&
            alpacaOrderTypeToContract(stop.orderType) === OrderType.StopLimit &&
            (stop.orderClass === OrderClass.Simple || stop.orderClass === OrderClass.OneCancelsOther) &&
            stop.legs === undefined,
        )
    if (
      Result.isFailure(verified) ||
      (!bracket && !oco) ||
      parent.parentBrokerOrderId !== undefined ||
      parent.accountId !== brokerState.account.accountId ||
      parent.symbol !== group.symbol ||
      parents.has(parent.brokerOrderId) ||
      !structureValid
    )
      return null
    if (ratchetedStopLineage !== undefined) {
      for (const step of ratchetedStopLineage.steps) {
        if (activeIds.has(step.priorStop.brokerOrderId) || clients.has(step.priorStop.clientOrderId)) return null
        clients.add(step.priorStop.clientOrderId)
      }
    }
    parents.add(parent.brokerOrderId)
    for (const order of [parent, ...children]) {
      const evidence =
        order === parent ? group.parent.evidence : (group.childEvidence?.[order.brokerOrderId] ?? group.parent.evidence)
      const normalized = orderObservation(order, evidence, group.intentId)
      if (
        Result.isFailure(normalized) ||
        normalized.success._tag !== 'Order' ||
        !isDeepStrictEqual(normalized.success.order, byId.get(order.brokerOrderId)) ||
        clients.has(order.clientOrderId)
      )
        return null
      clients.add(order.clientOrderId)
    }
    const residual = workingOpeningBracket
      ? parentFilled
      : groupQuantity -
        (oco ? parentFilled : 0n) -
        children.reduce((sum, child) => sum + BigInt(child.filledQuantityAtoms), 0n)
    if (workingOpeningBracket ? residual < 0n : residual <= 0n) return null
    if (residual > 0n) {
      const signed = isEquityShortProtection(group.protection) ? -residual : residual
      const previous = residualBySymbol.get(group.symbol) ?? 0n
      if (previous !== 0n && previous < 0n !== signed < 0n) return null
      residualBySymbol.set(group.symbol, previous + signed)
    }
    if (oco || workingOpeningBracket) {
      const { legs: _legs, ...parentLeaf } = parent
      if (admitted.has(parentLeaf.brokerOrderId)) return null
      admitted.set(parentLeaf.brokerOrderId, parentLeaf)
    }
    for (const child of children) {
      if (admitted.has(child.brokerOrderId)) return null
      admitted.set(child.brokerOrderId, child)
    }
  }
  if (admitted.size !== active.length) return null
  for (const [symbol, residual] of residualBySymbol) {
    const positions = brokerState.positions.filter((position) => position.symbol === symbol)
    if (positions.length !== 1) return null
    const position = positions[0]
    if (position === undefined || position.accountId !== brokerState.account.accountId) return null
    const quantity = BigInt(position.quantityAtoms)
    if (residual > 0n ? quantity < residual : quantity > residual) return null
  }
  return [...admitted.values()]
}
