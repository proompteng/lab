import { Result } from 'effect'

import type { Fill } from '../execution/contracts'
import { jevProtocolDescriptor, type JevProtocolDescriptor } from './protocol-registry'
import { extractCanonicalSessionFills } from './session-reentry-policy'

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

/**
 * Filter broker fills to positive-quantity fills occurring in `sessionDate` (ET trading day),
 * optionally restricted to `occurredAt <= reconciledAt` and `accountId`, sorted canonically
 * by `(occurredAt, fillId)`. Delegates to `extractCanonicalSessionFills`.
 */
export const canonicalSessionFills = (
  fills: readonly Fill[],
  sessionDate: string,
  reconciledAt?: string,
  accountId?: string,
): readonly Fill[] => {
  const extracted = extractCanonicalSessionFills({
    fills,
    sessionDate,
    ...(accountId === undefined ? {} : { accountId }),
    ...(reconciledAt === undefined ? {} : { asOf: reconciledAt, asOfInclusive: true }),
  })
  return Result.isSuccess(extracted) ? extracted.success : []
}
