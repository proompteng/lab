import { Result } from 'effect'

import { makeStrategyProtocolHashResult } from '@/src/contracts'
import { canonicalHashV1Result } from '@/src/hash'
import { jevBehaviorHash, jevDocumentsByVersion } from '@/src/jev/protocol'
import type { AuditSession } from '@/tools/reports/scorecard/multi-horizon-scorecard-receipts'

const protocol = jevDocumentsByVersion['bayn.jev.protocol.v49']
export const jevV49ProtocolHash = Result.getOrThrow(
  makeStrategyProtocolHashResult({
    name: 'jev',
    behaviorHash: jevBehaviorHash,
    parameterHash: Result.getOrThrow(canonicalHashV1Result(protocol)),
    parameterSchemaVersion: protocol.schemaVersion,
  }),
)

export const hasJevV49 = (audit: AuditSession) =>
  audit.entries.some((entry) => entry.sleeve === 'JEV_V49') || audit.bySleeve.some((row) => row.sleeve === 'JEV_V49')

const candidate = (symbol: string) => protocol.candidateSymbols.some((s) => symbol === s)

export const inJevV49Scope = ({ entries, bySleeve, bySymbol, metrics, slippageGate: b0 }: AuditSession) =>
  b0.samples === 0 &&
  b0.unmatchedFilledEntries === 0 &&
  b0.unmeasuredRoundTrips === 0 &&
  (b0.roundTripBps?.length ?? 0) === 0 &&
  entries.length === metrics.entries &&
  new Set(entries.map((entry) => entry.id)).size === entries.length &&
  entries.every(
    (entry) =>
      entry.sleeve === 'JEV_V49' &&
      candidate(entry.symbol) &&
      entry.holdMinutes === protocol.maximumHoldingMinutes &&
      BigInt(entry.filledQuantityAtoms) <= BigInt(entry.quantityAtoms),
  ) &&
  bySleeve.every(({ sleeve, fills, entries }) => sleeve === 'JEV_V49' || (fills === 0 && entries === 0)) &&
  bySleeve.reduce((n, row) => n + row.fills, 0) === metrics.fills &&
  bySleeve.reduce((n, row) => n + row.entries, 0) === metrics.entries &&
  bySymbol.every(({ symbol, fills, entries }) => (fills === 0 && entries === 0) || candidate(symbol)) &&
  bySymbol.reduce((n, row) => n + row.entries, 0) === metrics.entries &&
  bySymbol.reduce((n, row) => n + row.fills, 0) === metrics.fills

export const measuredJevV49Trips = ({ entries, metrics }: AuditSession) => {
  const { samples, meanBps, medianBps } = metrics.roundTrip
  const filled = entries.filter((entry) => BigInt(entry.filledQuantityAtoms) > 0n).length
  return (
    metrics.unmeasuredRoundTrips === 0 &&
    samples === filled &&
    (samples === 0 ? metrics.fills === 0 : metrics.fills > 0 && meanBps !== null && medianBps !== null)
  )
}

export const jevV49Slippage = (audits: readonly AuditSession[]) => {
  const measured = audits
    .filter(inJevV49Scope)
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((row) => row.metrics.roundTrip)
    .filter((row) => row.samples > 0)
  const samples = measured.reduce((n, row) => n + row.samples, 0)
  return {
    samples,
    meanBps:
      measured.length === 0 || measured.some((row) => row.meanBps === null)
        ? null
        : measured.reduce((sum, row) => sum + (row.samples / samples) * row.meanBps!, 0),
    medianBps: measured.length === 1 ? measured[0]!.medianBps : null,
  }
}
