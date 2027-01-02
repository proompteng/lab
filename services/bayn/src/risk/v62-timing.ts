import { utcInstantFromEpochMillis } from '../time'

const JEV_PROTOCOL_VERSION_PATTERN = /^bayn\.jev\.protocol\.v(\d+)$/

/**
 * Leaf protocol-version predicate for `src/risk/` (no `src/risk/ -> src/jev/` dependency).
 * Returns `true` for `bayn.jev.protocol.v62` and any future `>= 62` version; `false` for `v61` and earlier.
 */
export const isV62OrNewerProtocolSchemaVersion = (protocolSchemaVersion: string | undefined): boolean => {
  if (protocolSchemaVersion === undefined) return false
  const match = JEV_PROTOCOL_VERSION_PATTERN.exec(protocolSchemaVersion)
  if (match === null) return false
  const version = Number.parseInt(match[1]!, 10)
  return Number.isSafeInteger(version) && version >= 62
}

/**
 * Decoupled `v62` order timing policy:
 * - Pre-submit quote approval TTL: `10s` (prevents submitting on stale quotes).
 * - Post-acceptance broker resting TTL: `15–20s` (default `18s`, prevents premature 6s cancels).
 * - Partial-fill completion grace window: `3–5s` (default `4s`, stops 1-share full-basket cancels).
 */
export const v62ExecutionTimingPolicy = Object.freeze({
  schemaVersion: 'bayn.v62-execution-timing-policy.v1' as const,
  preSubmitQuoteApprovalTtlMs: 10_000 as const,
  minBrokerRestingTtlMs: 15_000 as const,
  defaultBrokerRestingTtlMs: 18_000 as const,
  maxBrokerRestingTtlMs: 20_000 as const,
  minPartialFillGraceMs: 3_000 as const,
  defaultPartialFillGraceMs: 4_000 as const,
  maxPartialFillGraceMs: 5_000 as const,
})

const earliestFiniteMillis = (timestamps: readonly (string | undefined)[]): number | undefined => {
  let earliest: number | undefined
  for (const value of timestamps) {
    if (value === undefined) continue
    const ms = Date.parse(value)
    if (!Number.isFinite(ms)) continue
    earliest = earliest === undefined || ms < earliest ? ms : earliest
  }
  return earliest
}

export const computeV62PreSubmitApprovalExpiresAt = (input: {
  readonly evaluatedAt: string
  readonly quoteExpiresAt?: string
  readonly submissionCutoffAt: string
  readonly rolloverAt?: string
}): string => {
  const evaluatedMs = Date.parse(input.evaluatedAt)
  const approvalCapAt = Number.isFinite(evaluatedMs)
    ? utcInstantFromEpochMillis(evaluatedMs + v62ExecutionTimingPolicy.preSubmitQuoteApprovalTtlMs)
    : undefined
  const earliest = earliestFiniteMillis([
    approvalCapAt,
    input.quoteExpiresAt,
    input.submissionCutoffAt,
    input.rolloverAt,
  ])
  return earliest === undefined ? input.submissionCutoffAt : utcInstantFromEpochMillis(earliest)
}

export const computeV62BrokerRestingExpiresAt = (input: {
  readonly acceptedAt: string
  readonly submissionCutoffAt: string
  readonly rolloverAt?: string
  readonly restingTtlMs?: number
}): string => {
  const clampedRestingTtlMs = Math.min(
    v62ExecutionTimingPolicy.maxBrokerRestingTtlMs,
    Math.max(
      v62ExecutionTimingPolicy.minBrokerRestingTtlMs,
      Math.floor(input.restingTtlMs ?? v62ExecutionTimingPolicy.defaultBrokerRestingTtlMs),
    ),
  )
  const acceptedMs = Date.parse(input.acceptedAt)
  const restingCapAt = Number.isFinite(acceptedMs)
    ? utcInstantFromEpochMillis(acceptedMs + clampedRestingTtlMs)
    : undefined
  const earliest = earliestFiniteMillis([restingCapAt, input.submissionCutoffAt, input.rolloverAt])
  return earliest === undefined ? input.submissionCutoffAt : utcInstantFromEpochMillis(earliest)
}

export const computeV62PartialFillCancelDueAt = (input: {
  readonly anchorObservedAt: string
  readonly restingExpiresAt: string
  readonly graceMs?: number
}): string => {
  const clampedGraceMs = Math.min(
    v62ExecutionTimingPolicy.maxPartialFillGraceMs,
    Math.max(
      v62ExecutionTimingPolicy.minPartialFillGraceMs,
      Math.floor(input.graceMs ?? v62ExecutionTimingPolicy.defaultPartialFillGraceMs),
    ),
  )
  const anchorMs = Date.parse(input.anchorObservedAt)
  const restingMs = Date.parse(input.restingExpiresAt)
  if (!Number.isFinite(anchorMs)) return input.restingExpiresAt
  const graceDueMs = anchorMs + clampedGraceMs
  const effectiveMs = Number.isFinite(restingMs) ? Math.min(graceDueMs, restingMs) : graceDueMs
  return utcInstantFromEpochMillis(effectiveMs)
}
