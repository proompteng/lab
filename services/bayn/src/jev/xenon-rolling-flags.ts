import { compareCodePoint } from '../compare'
import type { Fill } from '../execution/contracts'
import { compareIntradayInstants } from '../market-data/intraday/time'
import { accountTradingDate } from '../time'
import { jevProtocolDescriptor, type JevProtocolDescriptor } from './protocol-registry'

/**
 * Restricts rolling Xenon policy promotions strictly to V60+ PAPER (`sandboxOnly`)
 * protocol descriptors that enable the Xenon Jev System-1 filter.
 * Never applies to v59, v58, or any non-sandbox LIVE protocol.
 */
export const isV60PaperXenonDescriptor = (
  descriptor: Pick<JevProtocolDescriptor, 'sandboxOnly' | 'capabilities' | 'versionNumber'> | undefined,
): boolean =>
  descriptor !== undefined &&
  descriptor.sandboxOnly === true &&
  descriptor.capabilities.xenon === true &&
  descriptor.capabilities.xenonJevSystemOneFilter === true &&
  descriptor.versionNumber >= 60

export const isV60PaperXenonProtocol = (protocol: { readonly schemaVersion: string } | undefined): boolean => {
  if (protocol === undefined) return false
  return isV60PaperXenonDescriptor(jevProtocolDescriptor(protocol))
}

/**
 * Restricts rolling Xenon protocol scope checks to PAPER (`sandboxOnly`) protocol
 * descriptors that enable the v59+ Xenon Jev System-1 filter.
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
