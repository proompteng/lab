import { Data, Schema } from 'effect'
import { isSqlError } from 'effect/sql/SqlError'

import { BrokerEnvironment } from '@/src/broker/identity'
import {
  DigitsSchema,
  IsoDateSchema,
  NonNegativeFiniteSchema,
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  Sha256Schema,
  StrictNonEmptyStringSchema,
  UtcDatabaseInstantSchema,
  UtcSourceTimestampSchema,
} from '@/src/schemas'

export enum ControllerBuildCoverageStatus {
  Complete = 'COMPLETE',
  Truncated = 'TRUNCATED',
  Empty = 'EMPTY',
}

export enum ControllerBuildTruncationReason {
  WallClockBudgetExceeded = 'WALL_CLOCK_BUDGET_EXCEEDED',
  ChunkLimitExceeded = 'CHUNK_LIMIT_EXCEEDED',
  SingleRowStatementTimeout = 'SINGLE_ROW_STATEMENT_TIMEOUT',
}

export enum DiagnosticEvidenceClass {
  DiagnosticOnlyNonQualifying = 'DIAGNOSTIC_ONLY_NON_QUALIFYING',
}

export const defaultControllerBuildBudget = {
  maxRowsPerChunk: 256,
  maxDiskBytesPerChunk: 4 * 1024 * 1024,
  chunkTimeoutMs: 2_000,
  subsectionTimeoutMs: 2_000,
  maxTotalDurationMs: 20_000,
  maxChunks: 256,
} as const

export const defaultOmittedAndUnmeasuredSources: readonly string[] = [
  'original_worker_market_arrival_clock:standby_native_arrival_tables_empty_and_ungranted_to_bayn_audit_ro',
  'per_mutation_source_revision_and_image_digest:absent_on_mutation_events_orders_fills_broker_events_controller_builds_are_window_bracket_only',
  'raw_broker_source_events_and_activity_payloads:ungranted_to_bayn_audit_ro',
  'canonical_fill_latency_unmeasured_segments:provider_publication,notification_to_fill_identity,durable_wake_to_capture_identity,exclusive_owner_wait,per_fill_quota_wait,per_fill_materialization,missing_provider_events,per_event_source_revision,independent_ledger_readback',
]

export const ControllerObservationRefSchema = Schema.Struct({
  observationId: DigitsSchema,
  version: DigitsSchema,
  recordedAt: UtcDatabaseInstantSchema,
  statusDiskBytes: NonNegativeIntegerSchema,
})
export type ControllerObservationRef = typeof ControllerObservationRefSchema.Type

export const ControllerBuildGroupSchema = Schema.Struct({
  rev: StrictNonEmptyStringSchema,
  digest: StrictNonEmptyStringSchema,
  n: PositiveIntegerSchema,
  lo: UtcDatabaseInstantSchema,
  hi: UtcDatabaseInstantSchema,
})
export type ControllerBuildGroup = typeof ControllerBuildGroupSchema.Type

export const ControllerBuildScopeSchema = Schema.Struct({
  accountId: StrictNonEmptyStringSchema,
  brokerEnvironment: Schema.Enum(BrokerEnvironment),
  controllerKeys: Schema.Array(Sha256Schema).check(Schema.isMinLength(1)),
  startAt: UtcSourceTimestampSchema,
  endAtExclusive: UtcSourceTimestampSchema,
})
export type ControllerBuildScope = typeof ControllerBuildScopeSchema.Type

export const ControllerBuildCoverageSchema = Schema.Struct({
  totalObservations: NonNegativeIntegerSchema,
  scannedObservations: NonNegativeIntegerSchema,
  remainingObservations: NonNegativeIntegerSchema,
  totalStatusDiskBytes: NonNegativeIntegerSchema,
  scannedStatusDiskBytes: NonNegativeIntegerSchema,
  coveredThroughObservationId: Schema.NullOr(DigitsSchema),
  coveredThroughRecordedAt: Schema.NullOr(UtcDatabaseInstantSchema),
  nextObservationId: Schema.NullOr(DigitsSchema),
  chunksCompleted: NonNegativeIntegerSchema,
  chunksTimedOutAndSplit: NonNegativeIntegerSchema,
})
export type ControllerBuildCoverage = typeof ControllerBuildCoverageSchema.Type

export const ControllerBuildEvidenceSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.postclose-controller-builds.v1'),
  status: Schema.Enum(ControllerBuildCoverageStatus),
  complete: Schema.Boolean,
  truncationReason: Schema.NullOr(Schema.Enum(ControllerBuildTruncationReason)),
  windowBracketOnly: Schema.Literal(true),
  doesNotBindIndividualMutations: Schema.Literal(true),
  scope: ControllerBuildScopeSchema,
  coverage: ControllerBuildCoverageSchema,
  builds: Schema.Array(ControllerBuildGroupSchema),
})
export type ControllerBuildEvidence = typeof ControllerBuildEvidenceSchema.Type

export const BrokerObservationSummarySchema = Schema.Struct({
  account_id: StrictNonEmptyStringSchema,
  source_revision: StrictNonEmptyStringSchema,
  available: Schema.Boolean,
  completed_at: Schema.NullOr(UtcDatabaseInstantSchema),
})
export type BrokerObservationSummary = typeof BrokerObservationSummarySchema.Type

export const ReconciliationSummarySchema = Schema.Struct({
  account_id: StrictNonEmptyStringSchema,
  status: StrictNonEmptyStringSchema,
  n: PositiveIntegerSchema,
  hi: UtcDatabaseInstantSchema,
})
export type ReconciliationSummary = typeof ReconciliationSummarySchema.Type

export const StandbyIdentitySchema = Schema.Struct({
  dbUser: StrictNonEmptyStringSchema,
  isInRecovery: Schema.Boolean,
  transactionReadOnly: Schema.Boolean,
  replayLagSeconds: Schema.NullOr(NonNegativeFiniteSchema),
})
export type StandbyIdentity = typeof StandbyIdentitySchema.Type

export const PostcloseStandbyWitnessSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.postclose-standby-witness.v1'),
  queriedAt: UtcDatabaseInstantSchema,
  standbyVerified: Schema.Boolean,
  standby: StandbyIdentitySchema,
  scope: Schema.Struct({
    accountId: StrictNonEmptyStringSchema,
    brokerEnvironment: Schema.Enum(BrokerEnvironment),
    sessionDate: IsoDateSchema,
    startAt: UtcSourceTimestampSchema,
    endAtExclusive: UtcSourceTimestampSchema,
    controllerKeys: Schema.Array(Sha256Schema).check(Schema.isMinLength(1)),
    promotionEligible: Schema.Literal(false),
    evidenceClass: Schema.Enum(DiagnosticEvidenceClass),
    sealedBindingSha256: Schema.NullOr(Sha256Schema),
  }),
  brokerObs: Schema.Array(BrokerObservationSummarySchema),
  controllerBuilds: ControllerBuildEvidenceSchema,
  reconciliations: Schema.Array(ReconciliationSummarySchema),
  orderChurn: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
  fillSlippage: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
  omittedAndUnmeasuredSources: Schema.Array(StrictNonEmptyStringSchema),
})
export type PostcloseStandbyWitness = typeof PostcloseStandbyWitnessSchema.Type

export class ControllerEvidenceError extends Data.TaggedError('ControllerEvidenceError')<{
  readonly code:
    | 'INVALID_INPUT'
    | 'STANDBY_REQUIRED'
    | 'UNBOUND_CONTROLLER_KEY'
    | 'INTEGRITY_MISMATCH'
    | 'QUERY_FAILED'
    | 'OUTPUT_EXISTS'
    | 'IO_FAILED'
  readonly message: string
  readonly cause?: unknown
}> {}

export interface ByteChunkPlanOptions {
  readonly maxRowsPerChunk: number
  readonly maxDiskBytesPerChunk: number
}

/**
 * Pack ordered observation refs into contiguous chunks bounded by both row count and on-disk TOAST bytes.
 * A single observation whose compressed TOAST exceeds maxDiskBytesPerChunk gets its own 1-row chunk so
 * scanning remains lossless without starving or exceeding per-chunk memory/time budgets on ordinary rows.
 */
export const planByteBudgetedChunks = (
  refs: readonly ControllerObservationRef[],
  options: ByteChunkPlanOptions,
): readonly (readonly ControllerObservationRef[])[] => {
  const maxRows = Math.max(1, Math.trunc(options.maxRowsPerChunk))
  const maxBytes = Math.max(1, Math.trunc(options.maxDiskBytesPerChunk))
  const chunks: ControllerObservationRef[][] = []
  let current: ControllerObservationRef[] = []
  let currentBytes = 0

  for (const ref of refs) {
    const exceedsRows = current.length >= maxRows
    const exceedsBytes = current.length > 0 && currentBytes + ref.statusDiskBytes > maxBytes
    if (exceedsRows || exceedsBytes) {
      chunks.push(current)
      current = []
      currentBytes = 0
    }
    current.push(ref)
    currentBytes += ref.statusDiskBytes
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

const buildGroupKey = (group: Pick<ControllerBuildGroup, 'rev' | 'digest'>): string => `${group.rev}\0${group.digest}`

export const mergeBuildGroups = (
  accumulator: Map<string, ControllerBuildGroup>,
  chunkGroups: readonly ControllerBuildGroup[],
): void => {
  for (const group of chunkGroups) {
    const key = buildGroupKey(group)
    const existing = accumulator.get(key)
    if (existing === undefined) {
      accumulator.set(key, { ...group })
      continue
    }
    accumulator.set(key, {
      rev: existing.rev,
      digest: existing.digest,
      n: existing.n + group.n,
      lo: group.lo < existing.lo ? group.lo : existing.lo,
      hi: group.hi > existing.hi ? group.hi : existing.hi,
    })
  }
}

export const sortedBuildGroups = (accumulator: ReadonlyMap<string, ControllerBuildGroup>): ControllerBuildGroup[] =>
  [...accumulator.values()].sort((left, right) => {
    if (left.lo !== right.lo) return left.lo < right.lo ? -1 : 1
    if (left.rev !== right.rev) return left.rev < right.rev ? -1 : 1
    if (left.digest !== right.digest) return left.digest < right.digest ? -1 : 1
    return 0
  })

export const buildControllerEvidenceResult = (input: {
  readonly scope: ControllerBuildScope
  readonly refs: readonly ControllerObservationRef[]
  readonly scannedCount: number
  readonly chunksCompleted: number
  readonly chunksTimedOutAndSplit: number
  readonly truncationReason: ControllerBuildTruncationReason | null
  readonly builds: ReadonlyMap<string, ControllerBuildGroup>
}): ControllerBuildEvidence => {
  const totalObservations = input.refs.length
  const scannedObservations = Math.min(Math.max(0, input.scannedCount), totalObservations)
  const remainingObservations = totalObservations - scannedObservations
  let totalStatusDiskBytes = 0
  let scannedStatusDiskBytes = 0
  for (let index = 0; index < totalObservations; index++) {
    const row = input.refs[index]
    if (row === undefined) continue
    totalStatusDiskBytes += row.statusDiskBytes
    if (index < scannedObservations) scannedStatusDiskBytes += row.statusDiskBytes
  }
  const lastScanned = scannedObservations > 0 ? input.refs[scannedObservations - 1] : undefined
  const nextPending = remainingObservations > 0 ? input.refs[scannedObservations] : undefined
  const complete = remainingObservations === 0 && input.truncationReason === null
  const status = !complete
    ? ControllerBuildCoverageStatus.Truncated
    : totalObservations === 0
      ? ControllerBuildCoverageStatus.Empty
      : ControllerBuildCoverageStatus.Complete

  return {
    schemaVersion: 'bayn.postclose-controller-builds.v1',
    status,
    complete,
    truncationReason: complete
      ? null
      : (input.truncationReason ?? ControllerBuildTruncationReason.WallClockBudgetExceeded),
    windowBracketOnly: true,
    doesNotBindIndividualMutations: true,
    scope: input.scope,
    coverage: {
      totalObservations,
      scannedObservations,
      remainingObservations,
      totalStatusDiskBytes,
      scannedStatusDiskBytes,
      coveredThroughObservationId: lastScanned?.observationId ?? null,
      coveredThroughRecordedAt: lastScanned?.recordedAt ?? null,
      nextObservationId: nextPending?.observationId ?? null,
      chunksCompleted: input.chunksCompleted,
      chunksTimedOutAndSplit: input.chunksTimedOutAndSplit,
    },
    builds: sortedBuildGroups(input.builds),
  }
}

/**
 * Inspect nested @effect/sql-pg / pg error chains strictly for PostgreSQL SQLSTATE 57014
 * (query_canceled due to statement_timeout). Non-timeout failures (e.g. 42501 privilege errors
 * or connection drops) return false so callers fail closed instead of misreporting truncation.
 */
export const isStatementTimeoutError = (cause: unknown): boolean => {
  const seen = new Set<unknown>()
  const queue: unknown[] = [cause]
  while (queue.length > 0) {
    const current = queue.shift()
    if (current === null || current === undefined || typeof current !== 'object' || seen.has(current)) continue
    seen.add(current)
    if (isSqlError(current) && current.reason._tag === 'StatementTimeoutError') return true
    const record = current as Record<string, unknown>
    const code = record['code']
    const message = record['message']
    if (code === '57014') return true
    if (typeof message === 'string' && message.toLowerCase().includes('canceling statement due to statement timeout')) {
      return true
    }
    for (const key of ['cause', 'reason', 'error', 'originalError']) {
      if (key in record) queue.push(record[key])
    }
  }
  return false
}
