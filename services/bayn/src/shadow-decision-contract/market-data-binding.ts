import { Result, Schema } from 'effect'

import { PositiveMicrosSchema } from '../execution/contracts'
import { canonicalHashV1Result, sha256 } from '../hash'
import { freezeEvidence, isFrozenEvidence } from '../immutable-evidence'
import { createInternalFlag, createInternalSlot } from '../internal-brand'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import {
  SimulatedSnapshotEvidenceSchema,
  StreamingSnapshotEvidenceSchema,
} from '../market-data/streaming/evidence-schema'
import {
  SnapshotCalendarSchema as ExecutionCalendarObservationSchema,
  SnapshotManifestFields as ExecutionMarketDataBindingFields,
} from '../market-data/streaming/manifest-schema'
import { reproduceSimulatedSnapshot, reproduceStreamingSnapshot } from '../market-data/streaming/replay'
import {
  isOwnedMarketSnapshot,
  type SimulatedMarketSnapshot,
  type StrategyMarketSnapshot,
  type StreamingMarketSnapshot,
} from '../market-data/streaming/snapshot'
import { isContinuousMarket, marketHoursAreCanonical } from '../market-hours'
import { IsoDateSchema, Sha256Schema, SignedMicrosSchema, SymbolSchema, UtcInstantSchema } from '../schemas'

export const reconciledPositionLiquidationBindingSchemaVersion =
  'bayn.reconciled-position-liquidation-binding.v1' as const

export const compareCanonicalText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)

export const sameStrings = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((value, index) => value === right[index])

const compareTopicPartition = (
  left: { readonly sourceTopic: string; readonly sourcePartition: number },
  right: { readonly sourceTopic: string; readonly sourcePartition: number },
): number => compareCanonicalText(left.sourceTopic, right.sourceTopic) || left.sourcePartition - right.sourcePartition

export const ExecutionMarketDataBindingBase = Schema.Union([
  Schema.Struct({
    ...ExecutionMarketDataBindingFields,
    schemaVersion: Schema.Literal('bayn.execution-market-data-binding.v4'),
    snapshotSchemaVersion: Schema.Literal('bayn.simulated-market-snapshot.v2'),
    universe: Schema.Array(SymbolSchema).check(Schema.isMinLength(1), Schema.isUnique()),
    streaming: SimulatedSnapshotEvidenceSchema,
  }),
  Schema.Struct({
    ...ExecutionMarketDataBindingFields,
    schemaVersion: Schema.Literal('bayn.execution-market-data-binding.v3'),
    snapshotSchemaVersion: Schema.Literal('bayn.streaming-market-snapshot.v1'),
    universe: Schema.Array(SymbolSchema).check(Schema.isMinLength(1), Schema.isUnique()),
    streaming: StreamingSnapshotEvidenceSchema,
  }),
])

const ReconciledPositionLiquidationBindingBase = Schema.Struct({
  schemaVersion: Schema.Literal(reconciledPositionLiquidationBindingSchemaVersion),
  purpose: Schema.Literal(IntradaySnapshotPurpose.Liquidation),
  source: Schema.Literal('alpaca-v2-positions'),
  sessionDate: IsoDateSchema,
  calendar: ExecutionCalendarObservationSchema,
  observedAt: UtcInstantSchema,
  symbols: Schema.Array(SymbolSchema).check(Schema.isMinLength(1), Schema.isUnique()),
  positionsObservedAt: UtcInstantSchema,
  reconciliationId: Sha256Schema,
  reconciliationHash: Sha256Schema,
  positions: Schema.Array(
    Schema.Struct({
      symbol: SymbolSchema,
      quantityAtoms: SignedMicrosSchema,
      marketPriceMicros: PositiveMicrosSchema,
      observedAt: UtcInstantSchema,
    }),
  ).check(Schema.isMinLength(1)),
  contentHash: Sha256Schema,
  snapshotId: Sha256Schema,
})

const marketDataBindingIssues = (
  binding: typeof ExecutionMarketDataBindingBase.Type,
): readonly Schema.FilterIssue[] => {
  const issues: Schema.FilterIssue[] = []
  if (!marketHoursAreCanonical(binding.calendar))
    issues.push({ path: ['calendar'], issue: 'must bind canonical market hours' })

  const topics = Object.values(binding.sourceTopics)
  if (new Set(topics).size !== (isContinuousMarket(binding.calendar) ? 1 : topics.length)) {
    issues.push({ path: ['sourceTopics'], issue: 'bar, quote, and trade topics must be distinct' })
  }
  const universe = binding.universe
  const candidateSymbols = binding.candidateSymbols
  const candidateExclusions = binding.candidateExclusions
  if ((candidateSymbols === undefined) !== (candidateExclusions === undefined)) {
    issues.push({
      path: ['candidateSymbols'],
      issue: 'independent candidate evidence must include candidate symbols and exclusions together',
    })
  }
  if (candidateSymbols !== undefined || candidateExclusions !== undefined) {
    if (binding.purpose !== undefined) {
      issues.push({
        path: ['purpose'],
        issue: 'independent candidate evidence cannot be attached to quote-only market data',
      })
    }
    if (candidateSymbols !== undefined) {
      const orderedCandidates = candidateSymbols.toSorted(compareCanonicalText)
      if (candidateSymbols.some((symbol, index) => symbol !== orderedCandidates[index])) {
        issues.push({ path: ['candidateSymbols'], issue: 'must be canonically ordered' })
      }
      if (candidateSymbols.some((symbol) => !binding.symbols.includes(symbol))) {
        issues.push({
          path: ['candidateSymbols'],
          issue: 'must be a subset of the bound decision snapshot symbols',
        })
      }
    }
    if (candidateExclusions !== undefined) {
      const orderedExclusions = candidateExclusions.toSorted((left, right) =>
        compareCanonicalText(left.symbol, right.symbol),
      )
      if (candidateExclusions.some((exclusion, index) => exclusion !== orderedExclusions[index])) {
        issues.push({ path: ['candidateExclusions'], issue: 'must be canonically ordered by symbol' })
      }
      const exclusionSymbols = candidateExclusions.map(({ symbol }) => symbol)
      if (
        new Set(exclusionSymbols).size !== exclusionSymbols.length ||
        (candidateSymbols !== undefined && exclusionSymbols.some((symbol) => !candidateSymbols.includes(symbol)))
      ) {
        issues.push({
          path: ['candidateExclusions'],
          issue: 'must contain unique symbols from the bound candidate universe',
        })
      }
    }
  }
  const orderedUniverse = universe?.toSorted(compareCanonicalText)
  const orderedSymbols = binding.symbols.toSorted(compareCanonicalText)
  if (universe !== undefined && universe.some((symbol, index) => symbol !== orderedUniverse?.[index])) {
    issues.push({ path: ['universe'], issue: 'must be canonically ordered' })
  }
  if (binding.symbols.some((symbol, index) => symbol !== orderedSymbols[index])) {
    issues.push({ path: ['symbols'], issue: 'must be canonically ordered' })
  }
  if (
    universe !== undefined &&
    (sha256(universe.join(',')) !== binding.universeSymbolHash ||
      binding.symbols.some((symbol) => !universe.includes(symbol)))
  ) {
    issues.push({ path: ['symbols'], issue: 'must be a subset of the canonical bound universe' })
  }
  if (binding.purpose === undefined && binding.barCount === 0) {
    issues.push({ path: ['barCount'], issue: 'must be positive for decision evidence' })
  }
  if (binding.purpose === undefined && binding.tradeCount === 0) {
    issues.push({ path: ['tradeCount'], issue: 'must be positive for decision evidence' })
  }
  const watermarks = binding.streaming.positions
    .filter((position) => BigInt(position.offset) > 0n)
    .map((position) => ({
      sourceTopic: position.topic,
      sourcePartition: position.partition,
      inclusiveLastOffset: String(BigInt(position.offset) - 1n),
    }))
  const lineage = binding.lineage
  const orderedWatermarks = watermarks.toSorted(compareTopicPartition)
  const orderedLineage = lineage.toSorted(compareTopicPartition)
  if (watermarks.some((watermark, index) => watermark !== orderedWatermarks[index])) {
    issues.push({ path: ['archiveWatermarks'], issue: 'must be canonically ordered by topic and partition' })
  }
  if (lineage.some((entry, index) => entry !== orderedLineage[index])) {
    issues.push({ path: ['lineage'], issue: 'must be canonically ordered by topic and partition' })
  }
  const watermarkKeys = watermarks.map(({ sourceTopic, sourcePartition }) => `${sourceTopic}\u0000${sourcePartition}`)
  const lineageKeys = lineage.map(({ sourceTopic, sourcePartition }) => `${sourceTopic}\u0000${sourcePartition}`)
  if (new Set(watermarkKeys).size !== watermarkKeys.length) {
    issues.push({ path: ['archiveWatermarks'], issue: 'topic and partition pairs must be unique' })
  }
  if (new Set(lineageKeys).size !== lineageKeys.length) {
    issues.push({ path: ['lineage'], issue: 'topic and partition pairs must be unique' })
  }

  const { contentHash, snapshotId, schemaVersion: _, snapshotSchemaVersion, ...bindingMaterial } = binding
  const snapshotMaterial = { schemaVersion: snapshotSchemaVersion, ...bindingMaterial }
  const expectedContentHash = canonicalHashV1Result(snapshotMaterial)
  if (Result.isFailure(expectedContentHash) || expectedContentHash.success !== contentHash) {
    issues.push({ path: ['contentHash'], issue: 'must match the complete canonical intraday snapshot material' })
  } else {
    const expectedSnapshotId = canonicalHashV1Result({ ...snapshotMaterial, contentHash })
    if (Result.isFailure(expectedSnapshotId) || expectedSnapshotId.success !== snapshotId) {
      issues.push({ path: ['snapshotId'], issue: 'must match the complete canonical intraday snapshot identity' })
    }
  }
  return issues
}

const ReconciledPositionLiquidationBindingSchema = ReconciledPositionLiquidationBindingBase.check(
  Schema.makeFilter((binding: typeof ReconciledPositionLiquidationBindingBase.Type): readonly Schema.FilterIssue[] => {
    const issues: Schema.FilterIssue[] = []
    if (!marketHoursAreCanonical(binding.calendar))
      issues.push({ path: ['calendar'], issue: 'must bind canonical market hours' })

    const orderedSymbols = binding.symbols.toSorted(compareCanonicalText)
    const orderedPositions = binding.positions.toSorted((left, right) =>
      compareCanonicalText(left.symbol, right.symbol),
    )
    if (binding.symbols.some((symbol, index) => symbol !== orderedSymbols[index])) {
      issues.push({ path: ['symbols'], issue: 'must be canonically ordered' })
    }
    if (
      binding.positions.some((position, index) => position !== orderedPositions[index]) ||
      new Set(binding.positions.map(({ symbol }) => symbol)).size !== binding.positions.length
    ) {
      issues.push({ path: ['positions'], issue: 'must contain unique positions in canonical symbol order' })
    }
    const positionSymbols = binding.positions.map(({ symbol }) => symbol)
    if (
      positionSymbols.length !== binding.symbols.length ||
      positionSymbols.some((symbol, index) => symbol !== binding.symbols[index])
    ) {
      issues.push({ path: ['positions'], issue: 'must bind exactly one nonzero reconciled position per symbol' })
    }
    for (const [index, position] of binding.positions.entries()) {
      if (BigInt(position.quantityAtoms) === 0n) {
        issues.push({ path: ['positions', index, 'quantityAtoms'], issue: 'must be nonzero' })
      }
      if (position.observedAt !== binding.positionsObservedAt) {
        issues.push({ path: ['positions', index, 'observedAt'], issue: 'must match positionsObservedAt' })
      }
    }
    if (binding.observedAt !== binding.positionsObservedAt) {
      issues.push({ path: ['observedAt'], issue: 'must match the reconciled position observation time' })
    }

    const { contentHash, snapshotId, ...material } = binding
    const expectedContentHash = canonicalHashV1Result(material)
    if (Result.isFailure(expectedContentHash) || expectedContentHash.success !== contentHash) {
      issues.push({ path: ['contentHash'], issue: 'must match the complete canonical liquidation material' })
    } else {
      const expectedSnapshotId = canonicalHashV1Result({ ...material, contentHash })
      if (Result.isFailure(expectedSnapshotId) || expectedSnapshotId.success !== snapshotId) {
        issues.push({ path: ['snapshotId'], issue: 'must match the complete canonical liquidation identity' })
      }
    }
    return issues
  }),
)

export const SnapshotExecutionMarketDataBindingSchema = ExecutionMarketDataBindingBase.check(
  Schema.makeFilter(marketDataBindingIssues),
)

export const ExecutionMarketDataBindingSchema = Schema.Union([
  SnapshotExecutionMarketDataBindingSchema,
  ReconciledPositionLiquidationBindingSchema,
])
export type ExecutionMarketDataBinding = typeof ExecutionMarketDataBindingSchema.Type

export type SnapshotExecutionMarketDataBinding = Extract<
  ExecutionMarketDataBinding,
  {
    readonly schemaVersion: 'bayn.execution-market-data-binding.v3' | 'bayn.execution-market-data-binding.v4'
  }
>

export const isSnapshotExecutionMarketDataBinding = (
  binding: ExecutionMarketDataBinding | undefined,
): binding is SnapshotExecutionMarketDataBinding =>
  binding?.schemaVersion === 'bayn.execution-market-data-binding.v3' ||
  binding?.schemaVersion === 'bayn.execution-market-data-binding.v4'

const ownedExecutionMarketDataBindingFlag = createInternalFlag('bayn.marketData.ownedExecutionBinding')

export const markOwnedExecutionMarketDataBinding = <A extends ExecutionMarketDataBinding>(binding: A): A => {
  if (isFrozenEvidence(binding) && ownedExecutionMarketDataBindingFlag.has(binding)) return binding
  const target = Object.isExtensible(binding) ? binding : ({ ...binding } as A)
  ownedExecutionMarketDataBindingFlag.mark(target)
  return freezeEvidence(target)
}

export const isOwnedExecutionMarketDataBinding = (value: unknown): value is ExecutionMarketDataBinding =>
  isFrozenEvidence(value) && ownedExecutionMarketDataBindingFlag.has(value)

const verifiedExecutionMarketDataRowsSnapshotSlot = createInternalSlot<StrategyMarketSnapshot>(
  'bayn.marketData.verifiedExecutionMarketDataRowsSnapshot',
)

/**
 * Retains the verified owned pricing snapshot alongside its exact persisted executionMarketDataRows
 * without altering the rows' enumerable JSON shape. Requires an owned snapshot and freezes the rows.
 */
export const retainVerifiedExecutionMarketDataRows = <A extends object>(
  rows: A,
  snapshot: StrategyMarketSnapshot,
): A => {
  if (!isOwnedMarketSnapshot(snapshot)) return rows
  const existing = verifiedExecutionMarketDataRowsSnapshotSlot.get(rows)
  if (existing === snapshot && isFrozenEvidence(rows)) return rows
  const target = Object.isExtensible(rows) ? rows : ({ ...rows } as A)
  verifiedExecutionMarketDataRowsSnapshotSlot.attach(target, snapshot)
  return freezeEvidence(target)
}

export const verifiedExecutionMarketDataRowsSnapshot = (rows: unknown): StrategyMarketSnapshot | undefined =>
  isFrozenEvidence(rows) ? verifiedExecutionMarketDataRowsSnapshotSlot.get(rows) : undefined

export const PersistedIntradaySnapshotRowsSchema = Schema.Struct({
  bars: Schema.Array(Schema.Unknown),
  quotes: Schema.Array(Schema.Unknown),
  trades: Schema.Array(Schema.Unknown),
})

export function reconstructBoundIntradaySnapshot(
  binding: Extract<
    SnapshotExecutionMarketDataBinding,
    { readonly schemaVersion: 'bayn.execution-market-data-binding.v3' }
  >,
  rows: typeof PersistedIntradaySnapshotRowsSchema.Type,
): StreamingMarketSnapshot | undefined
export function reconstructBoundIntradaySnapshot(
  binding: Extract<
    SnapshotExecutionMarketDataBinding,
    { readonly schemaVersion: 'bayn.execution-market-data-binding.v4' }
  >,
  rows: typeof PersistedIntradaySnapshotRowsSchema.Type,
): SimulatedMarketSnapshot | undefined
export function reconstructBoundIntradaySnapshot(
  binding: SnapshotExecutionMarketDataBinding,
  rows: typeof PersistedIntradaySnapshotRowsSchema.Type,
): StrategyMarketSnapshot | undefined
export function reconstructBoundIntradaySnapshot(
  binding: SnapshotExecutionMarketDataBinding,
  rows: typeof PersistedIntradaySnapshotRowsSchema.Type,
): StrategyMarketSnapshot | undefined {
  if (binding.schemaVersion === 'bayn.execution-market-data-binding.v4') {
    const { schemaVersion: _bindingVersion, snapshotSchemaVersion, ...material } = binding
    const replay = reproduceSimulatedSnapshot({ ...material, schemaVersion: snapshotSchemaVersion }, rows)
    return Result.isSuccess(replay) ? replay.success : undefined
  }
  const { schemaVersion: _bindingVersion, snapshotSchemaVersion, ...material } = binding
  const replay = reproduceStreamingSnapshot({ ...material, schemaVersion: snapshotSchemaVersion }, rows)
  return Result.isSuccess(replay) ? replay.success : undefined
}
