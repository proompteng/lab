import { continuousExecutionPolicy } from '../market-hours'
import { parseUtcMillis } from '../time'
import type { AutonomousCycle } from './model'

export const unusedEntryExpiresAt = (cycle: Pick<AutonomousCycle, 'createdAt' | 'window'>): number => {
  const cutoffMs = parseUtcMillis(cycle.window.submissionCutoffAt)
  const createdMs = parseUtcMillis(cycle.createdAt)
  const openMs = parseUtcMillis(cycle.window.submissionOpenAt)
  if (cutoffMs === undefined || createdMs === undefined || openMs === undefined) return Number.NaN
  return Math.min(cutoffMs, Math.max(createdMs, openMs) + continuousExecutionPolicy.entryValidityMs)
}

export const hasExpiredUnusedEntryAdmission = (cycle: AutonomousCycle, observedAt: string): boolean => {
  if (
    cycle.schemaVersion !== 'bayn.autonomous-cycle.v4' ||
    cycle.bindings.snapshotId !== undefined ||
    cycle.bindings.decisionHash !== undefined
  ) {
    return false
  }
  const observedAtMs = parseUtcMillis(observedAt)
  const expiresAtMs = unusedEntryExpiresAt(cycle)
  // Fail closed so malformed observation or cycle window timestamps never bypass unused-entry expiry.
  return observedAtMs === undefined || !Number.isFinite(expiresAtMs) || observedAtMs >= expiresAtMs
}
