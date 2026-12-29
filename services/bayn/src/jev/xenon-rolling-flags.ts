import { Result } from 'effect'

import { compareCodePoint } from '../compare'
import type { Fill, Order } from '../execution/contracts'
import { compareIntradayInstants } from '../market-data/intraday/time'
import { accountTradingDate } from '../time'
import { JevContractError } from './contract'
import { jevProtocolDescriptor, type JevProtocolDescriptor } from './protocol-registry'

/**
 * Restricts rolling Xenon feature flags strictly to PAPER (`sandboxOnly`) protocol
 * descriptors that enable the v59+ Xenon Jev System-1 filter (v59 PAPER and upcoming v60 PAPER).
 * Never applies to v58, v57 or older, or any non-sandbox LIVE protocol.
 */
export const isPaperRollingXenonDescriptor = (
  descriptor: Pick<JevProtocolDescriptor, 'sandboxOnly' | 'capabilities'> | undefined,
): boolean =>
  descriptor !== undefined &&
  descriptor.sandboxOnly === true &&
  descriptor.capabilities.xenonJevSystemOneFilter === true

export const isPaperRollingXenonProtocol = (protocol: { readonly schemaVersion: string } | undefined): boolean => {
  if (protocol === undefined) return false
  return isPaperRollingXenonDescriptor(jevProtocolDescriptor(protocol))
}

const parseAtoms = (value: string): bigint | null => {
  if (!/^(?:0|[1-9][0-9]*)$/.test(value)) return null
  try {
    return BigInt(value)
  } catch {
    return null
  }
}

const compareFillsCanonical = (left: Fill, right: Fill): number => {
  const byTime = compareIntradayInstants(left.occurredAt, right.occurredAt)
  return byTime !== 0 ? byTime : compareCodePoint(left.fillId, right.fillId)
}

/**
 * Filter broker fills to positive-quantity fills occurring in `sessionDate` (ET trading day),
 * optionally restricted to `occurredAt <= reconciledAt`, sorted canonically by `(occurredAt, fillId)`.
 */
export const canonicalSessionFills = (
  fills: readonly Fill[],
  sessionDate: string,
  reconciledAt?: string,
): readonly Fill[] => {
  const selected: Fill[] = []
  for (const fill of fills) {
    const qty = parseAtoms(fill.quantityAtoms)
    if (qty === null || qty <= 0n) continue
    if (accountTradingDate(fill.occurredAt) !== sessionDate) continue
    if (reconciledAt !== undefined && compareIntradayInstants(fill.occurredAt, reconciledAt) > 0) continue
    selected.push(fill)
  }
  selected.sort(compareFillsCanonical)
  return selected
}

const invalid = (message: string) => Result.fail(new JevContractError({ message }))

/**
 * Verify and canonicalize causal session fill history against the observation's reconciled
 * broker orders and cut timestamp. Does not depend on polling-refreshed `order.observedAt`.
 */
export const verifySessionFillsForObservation = (
  fills: readonly Fill[],
  observation: {
    readonly snapshot: { readonly manifest: { readonly sessionDate: string } }
    readonly portfolio: {
      readonly brokerState: {
        readonly account: { readonly accountId: string }
        readonly orders: readonly Order[]
        readonly reconciliation: { readonly reconciledAt: string }
      }
    }
  },
): Result.Result<readonly Fill[], JevContractError> => {
  const sessionDate = observation.snapshot.manifest.sessionDate
  const state = observation.portfolio.brokerState
  const accountId = state.account.accountId
  const reconciledAt = state.reconciliation.reconciledAt

  const ordersById = new Map<string, Order>()
  for (const order of state.orders) {
    if (ordersById.has(order.brokerOrderId)) {
      return invalid(`Duplicate brokerOrderId in observation orders: ${order.brokerOrderId}`)
    }
    ordersById.set(order.brokerOrderId, order)
  }

  const seenFillIds = new Set<string>()
  const sameSession: Fill[] = []
  const filledAtomsByOrderId = new Map<string, bigint>()

  for (const fill of fills) {
    if (seenFillIds.has(fill.fillId)) {
      return invalid(`Duplicate fillId in sessionFills: ${fill.fillId}`)
    }
    seenFillIds.add(fill.fillId)

    const qty = parseAtoms(fill.quantityAtoms)
    if (qty === null || qty <= 0n) {
      return invalid(`Invalid non-positive quantityAtoms in sessionFills for fillId: ${fill.fillId}`)
    }
    if (fill.accountId !== accountId) {
      return invalid(`sessionFills account mismatch for fillId: ${fill.fillId}`)
    }
    if (compareIntradayInstants(fill.occurredAt, reconciledAt) > 0) {
      return invalid(`sessionFills entry occurs after reconciliation cut for fillId: ${fill.fillId}`)
    }
    if (accountTradingDate(fill.occurredAt) !== sessionDate) continue

    const order = ordersById.get(fill.brokerOrderId)
    if (order === undefined) {
      return invalid(`sessionFills references unknown brokerOrderId: ${fill.brokerOrderId}`)
    }
    if (
      order.clientOrderId !== fill.clientOrderId ||
      order.intentId !== fill.intentId ||
      order.accountId !== fill.accountId ||
      order.symbol !== fill.symbol ||
      order.side !== fill.side
    ) {
      return invalid(`sessionFills identity mismatch against reconciled order: ${fill.brokerOrderId}`)
    }
    sameSession.push(fill)
    filledAtomsByOrderId.set(order.brokerOrderId, (filledAtomsByOrderId.get(order.brokerOrderId) ?? 0n) + qty)
  }

  for (const [brokerOrderId, sumAtoms] of filledAtomsByOrderId) {
    const order = ordersById.get(brokerOrderId)!
    const orderFilled = parseAtoms(order.filledQuantityAtoms)
    if (orderFilled === null || sumAtoms !== orderFilled) {
      return invalid(`sessionFills quantity sum does not match reconciled order filledQuantityAtoms: ${brokerOrderId}`)
    }
  }

  sameSession.sort(compareFillsCanonical)
  return Result.succeed(sameSession)
}
