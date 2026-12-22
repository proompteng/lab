import {
  isJevProtocolV52OrNewer,
  isJevProtocolV56OrNewer,
  usesTimedAlphaFilter,
  usesXenonExecutionParityV2,
} from './jev/protocol-features'
import { executionRiskParityMode, shortLiquidityGatePolicyForProtocol } from './jev/v47-equity-policy'
import { isMegaCapShortLiquidityTierSymbol } from './jev/short-liquidity-gate'
import { isIntradayAlphaTarget } from './strategy/runtime-decision'
import {
  entryAblationStrategyIdentity,
  makeEntryAblationPolicy,
  type EntryAblationPolicy,
} from './jev/entry-ablation-policy'
import {
  isProtectedEntryTarget,
  protectedEntryExpiresAtMs,
  protectedEntryBuyPriceCeilings,
  protectedEntrySellPriceFloors,
  protectedEntryShortEligibility,
  FlatExecutionTargetSchema,
  type RecordedRuntimeStrategyDecision,
} from './strategy/runtime-decision'
import { MarketKind, instrumentMarket } from './instruments'
import { compareRecords, normalizeBar, normalizeQuote, normalizeTrade } from './market-data/intraday/verification'
import { decodeIntradayBarRows, decodeIntradayQuoteRows, decodeIntradayTradeRows } from './market-data/intraday/rows'
import { RetainedJevEntryTargetSchema, RetainedJevExitTargetSchema } from './jev/retained-jev-targets'
import { RetainedJevAblationTargetSchema, RetainedJevMomentumTargetSchema } from './jev/retained-jev-control-targets'
import { JevContractError } from './jev/contract'
import {
  makeRepeatedMomentumPolicy,
  repeatedMomentumStrategyIdentity,
  type RepeatedMomentumPolicy,
} from './strategy/repeated-momentum/policy'
import {
  intradayAlphaStrategyIdentity,
  makeIntradayAlphaPolicy,
  makePureEtfPolicy,
  type IntradayAlphaPolicyMaterial,
} from './strategy/intraday-alpha/policy'
import { entryBracketProtection } from './execution/position-protection'
import { jevProfitTargetLimitFloors, jevProfitTargetLimitCeilings } from './jev/exit'
import { isShortExitPlan } from './strategy/funded-exit-plan'
import { NativeProtectionSchema } from './execution/contracts'
import { intentPlanSchemaVersion } from './execution/contracts'
import { MarketSourcesSchema } from './market-data/streaming/raw-events'
import { exchangeSessions } from './market-hours'
import {
  isContinuousMarket,
  sameMarketHours,
  marketHoursAreCanonical,
  executionCloseRecoveryExpiry,
} from './market-hours'

import { quantityFromNumber } from './quantity'
import { makeStrategyProtocolHashResult } from './contracts'
import { defaultMinimumShortBidDepthCoverageBps } from './jev/alpha-gates'
import { JevEntryExclusion } from './jev/batch'
import {
  isP2ShadowEntry,
  jevEntryQuoteMaximumAgeMs,
  jevPlanningTargetWeights,
  verifiedJevEntryTargetHash,
} from './jev/decision'
import { maximumFundedBuyQuantities, maximumFundedSellQuantities } from './jev/entry-sizing'
import { jevEntryPriceAllowances, jevMaximumEntryAskMicros } from './jev/entry-economics'
import {
  decodeChartJevProtocol,
  defaultJevProtocolDocument,
  jevDocumentsByVersion,
  retainedJevProtocolV38Document,
  retainedJevProtocolV39Document,
  hasShortBidDepthGateProtocol,
  jevBehaviorHash,
  type JevProtocol,
  type RetainedVisualJevProtocolSchema,
} from './jev/protocol'
import { evaluateTradeAnchoredEntryPrice, TradeAnchoredEntrySide } from './jev/trade-anchored-entry'
import { tradeAnchoredEntryPolicyForProtocol } from './jev/v47-equity-policy'
import { jevEntryQuoteExclusion } from './jev/trading-signals'
import {
  SnapshotCalendarSchema as ExecutionCalendarObservationSchema,
  SnapshotManifestFields as ExecutionMarketDataBindingFields,
} from './market-data/streaming/manifest-schema'
import type {
  SimulatedMarketSnapshot,
  StreamingMarketSnapshot,
  StrategyMarketSnapshot,
} from './market-data/streaming/snapshot'
import { reproduceSimulatedSnapshot, reproduceStreamingSnapshot } from './market-data/streaming/replay'
import {
  SimulatedSnapshotEvidenceSchema,
  StreamingSnapshotEvidenceSchema,
} from './market-data/streaming/evidence-schema'
import { Data, Result, Schema } from 'effect'

import { quantizeInstrumentPriceMicros } from './broker/alpaca-price'
import { makeExecutionCalendarObservation } from './cycle/construction'
import { priceNumberToMicros } from './strategy/execution-model/fixed-point'
import { ceilDiv } from './strategy/execution-model/fixed-point'
import {
  executionIntentIdForDecodedPlan,
  intentIdForPlan,
  makeExecutionIntentFromDecodedPlan,
} from './execution/intents/domain'
import { ExecutionSessionBindingSchema } from './execution-session'
import { canonicalHashV1Result, canonicalJsonEqualV1, sha256 } from './hash'
import { isFrozenEvidence } from './immutable-evidence'
import { compareIntradayInstants, intradayAgeNanos, millisecondsAsNanos } from './market-data/intraday/time'
import { IntradaySnapshotPurpose, sameIntradaySource } from './market-data/intraday/model'
import {
  AuthorityStateSchema,
  OrderSide,
  OrderType,
  PositionSchema,
  PositiveMicrosSchema,
  RiskOutcome,
  TimeInForce,
  type Position,
} from './execution/contracts'
import { deriveExecutionIntentPricing } from './execution/intent-pricing'
import { legacyExecutionAuthorityToken, legacyObserveAuthorityToken } from './execution/legacy-wire'
import { reconciledStateHash } from './simulation-reconciliation/broker-model'
import {
  EvaluationSchema,
  PolicySchema,
  Reason,
  type State,
  StateSchema,
  evaluate,
  isAuthorityNotGrantedReason,
} from './risk'
import {
  IsoDateSchema,
  NonNegativeIntegerSchema,
  Sha256Schema,
  SignedMicrosSchema,
  StrictNonEmptyStringSchema,
  SymbolSchema,
  UnsignedMicrosSchema,
  UtcInstantSchema,
  strictParseOptions,
} from './schemas'
import {
  TargetPlannerInputSchema,
  TargetPlanResultSchema,
  TargetPlanStatus,
  extractJevEntryDefiningBar,
  planTargets,
  quoteBoundTargetPlannerInputSchemaVersion,
  type PlannedTargetQuantity,
  type TargetPlannerInput,
} from './target-planner/index'
import { verifyIntradayMomentumDecisionEnvelope } from './strategy/intraday-momentum/decision'
import { deriveIntradayMomentumSignalMetrics } from './strategy/intraday-momentum/decision-core'
import { isFlatExecutionTarget, RuntimeStrategyDecisionSchema } from './strategy/runtime-decision'
import { decodeJevPortfolio, JevPurpose } from './jev/portfolio'
import {
  intradayMomentumSignalRejectionReasons,
  selectCanonicalIntradayMomentumSignals,
} from './strategy/intraday-momentum/model'
import {
  defaultIntradayMomentumProtocolDocument,
  intradayMomentumSnapshotSymbols,
} from './strategy/intraday-momentum/protocol'
import { utcInstantFromEpochMillis } from './time'

export const executionCycleDecisionSchemaVersion = 'bayn.paper-cycle-decision.v2' as const
export const observeShadowDecisionSchemaVersion = 'bayn.observe-shadow-decision.v2' as const

const ExecutionMarketDataBindingBase = Schema.Union([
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

export const reconciledPositionLiquidationBindingSchemaVersion =
  'bayn.reconciled-position-liquidation-binding.v1' as const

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

const compareCanonicalText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)

const compareTopicPartition = (
  left: { readonly sourceTopic: string; readonly sourcePartition: number },
  right: { readonly sourceTopic: string; readonly sourcePartition: number },
): number => compareCanonicalText(left.sourceTopic, right.sourceTopic) || left.sourcePartition - right.sourcePartition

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

const SnapshotExecutionMarketDataBindingSchema = ExecutionMarketDataBindingBase.check(
  Schema.makeFilter(marketDataBindingIssues),
)

export const ExecutionMarketDataBindingSchema = Schema.Union([
  SnapshotExecutionMarketDataBindingSchema,
  ReconciledPositionLiquidationBindingSchema,
])
export type ExecutionMarketDataBinding = typeof ExecutionMarketDataBindingSchema.Type

export const isSnapshotExecutionMarketDataBinding = (
  binding: ExecutionMarketDataBinding | undefined,
): binding is SnapshotExecutionMarketDataBinding =>
  binding?.schemaVersion === 'bayn.execution-market-data-binding.v3' ||
  binding?.schemaVersion === 'bayn.execution-market-data-binding.v4'

const sameStrings = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((value, index) => value === right[index])

const ShadowDecisionBindingsSchema = Schema.Struct({
  strategyName: StrictNonEmptyStringSchema,
  cycleId: Sha256Schema,
  strategyProtocolHash: Sha256Schema,
  snapshotId: Sha256Schema,
  snapshotContentHash: Sha256Schema,
  snapshotFinalizedAt: UtcInstantSchema,
  strategyDecisionHash: Sha256Schema,
  policyHash: Sha256Schema,
  accountId: StrictNonEmptyStringSchema,
  planningBrokerStateHash: Sha256Schema,
  reconciliationId: Sha256Schema,
  reconciliationHash: Sha256Schema,
  decisionMarketData: Schema.optionalKey(ExecutionMarketDataBindingSchema),
  executionMarketData: Schema.optionalKey(ExecutionMarketDataBindingSchema),
})

const deltaRiskEvaluationSchema = <S extends Schema.Top>(state: S) =>
  Schema.Struct({
    protection: Schema.optionalKey(NativeProtectionSchema),
    notionalLimitMicros: PositiveMicrosSchema,
    limitPriceMicros: PositiveMicrosSchema,
    facts: Schema.optionalKey(
      Schema.Struct({
        state,
        proposedPositions: Schema.Array(PositionSchema),
      }),
    ),
    evaluation: EvaluationSchema,
  })
const DeltaRiskEvaluationSchema = deltaRiskEvaluationSchema(StateSchema)
export type DeltaRiskEvaluation = typeof DeltaRiskEvaluationSchema.Type

const RecordedState = Schema.Union([
  Schema.Struct({ ...StateSchema.fields, orders: Schema.Literal('PLANNER') }),
  StateSchema,
])
const RecordedDeltaRisk = deltaRiskEvaluationSchema(RecordedState)

export const executionRiskState = (
  state: typeof RecordedState.Type,
  planner: TargetPlannerInput | undefined,
): State | undefined => {
  const orders = state.orders === 'PLANNER' ? planner?.brokerState.orders : state.orders
  return orders === undefined ? undefined : { ...state, orders }
}

const ObserveShadowDecisionMaterialSchema = Schema.Struct({
  schemaVersion: Schema.Literal(observeShadowDecisionSchemaVersion),
  mode: Schema.Literal(legacyObserveAuthorityToken),
  dispatchable: Schema.Literal(false),
  bindings: ShadowDecisionBindingsSchema,
  targetPlan: TargetPlanResultSchema,
  deltaRisk: Schema.Array(DeltaRiskEvaluationSchema),
  createdAt: UtcInstantSchema,
  submissionCutoffAt: UtcInstantSchema,
  expiresAt: UtcInstantSchema,
})
export type ObserveShadowDecisionMaterial = typeof ObserveShadowDecisionMaterialSchema.Type

const materialIssues = (document: ObserveShadowDecisionMaterial): readonly Schema.FilterIssue[] => {
  const issues: Schema.FilterIssue[] = []
  if (document.expiresAt !== document.submissionCutoffAt) {
    issues.push({ path: ['expiresAt'], issue: 'must equal the immutable cycle submission cutoff' })
  }
  if (document.createdAt >= document.submissionCutoffAt) {
    issues.push({ path: ['createdAt'], issue: 'must precede the immutable cycle submission cutoff' })
  }

  const targets = document.targetPlan.intentTargets
  const expectedRiskCount = document.targetPlan.status === TargetPlanStatus.Planned ? targets.length : 0
  if (document.deltaRisk.length !== expectedRiskCount) {
    issues.push({ path: ['deltaRisk'], issue: 'must align one-for-one with the ordered planned target deltas' })
  }
  for (const [index, target] of targets.entries()) {
    if (
      target.strategyName !== document.bindings.strategyName ||
      target.cycleId !== document.bindings.cycleId ||
      target.decisionHash !== document.bindings.strategyDecisionHash ||
      target.policyHash !== document.bindings.policyHash ||
      target.accountId !== document.bindings.accountId ||
      target.createdAt !== document.createdAt
    ) {
      issues.push({ path: ['targetPlan', 'intentTargets', index], issue: 'must match the shadow decision bindings' })
    }
  }
  for (const [index, risk] of document.deltaRisk.entries()) {
    const evaluation = risk.evaluation
    const target = targets[index]
    if (target !== undefined) {
      const identity = intentIdForPlan({
        schemaVersion: intentPlanSchemaVersion,
        ...target,
        notionalLimitMicros: risk.notionalLimitMicros,
        limitPriceMicros: risk.limitPriceMicros,
        ...(risk.protection === undefined ? {} : { protection: risk.protection }),
      })
      if (Result.isFailure(identity)) {
        issues.push({
          path: ['deltaRisk', index, 'evaluation', 'input', 'intentId'],
          issue: 'corresponding ordered target delta must have a canonical identity',
        })
      } else if (evaluation.input.intentId !== identity.success) {
        issues.push({
          path: ['deltaRisk', index, 'evaluation', 'input', 'intentId'],
          issue: 'must bind the corresponding ordered target delta',
        })
      }
    }
    if (evaluation.policyHash !== document.bindings.policyHash) {
      issues.push({ path: ['deltaRisk', index, 'evaluation', 'policyHash'], issue: 'must match the bound policy' })
    }
    if (
      evaluation.decision.outcome !== RiskOutcome.Blocked ||
      !evaluation.decision.reasonCodes.some(isAuthorityNotGrantedReason)
    ) {
      issues.push({
        path: ['deltaRisk', index, 'evaluation', 'decision'],
        issue: 'OBSERVE risk must remain blocked while execution authority is unavailable',
      })
    }
    if (
      evaluation.decision.decidedAt !== document.createdAt ||
      evaluation.decision.expiresAt > document.submissionCutoffAt
    ) {
      issues.push({
        path: ['deltaRisk', index, 'evaluation', 'decision'],
        issue: 'must be evaluated with this shadow decision and expire by the cycle cutoff',
      })
    }
  }
  return issues
}

const ObserveShadowDecisionDocumentBase = Schema.Struct({
  ...ObserveShadowDecisionMaterialSchema.fields,
  contentHash: Sha256Schema,
})

const ObserveShadowDecisionDocumentSemanticSchema = ObserveShadowDecisionDocumentBase.check(
  Schema.makeFilter((document) => materialIssues(document)),
)

const documentHashIssues = (
  document: typeof ObserveShadowDecisionDocumentSemanticSchema.Type,
): readonly Schema.FilterIssue[] => {
  const { contentHash, ...material } = document
  const expectedHash = canonicalHashV1Result(material)
  if (Result.isFailure(expectedHash)) {
    return [{ path: ['contentHash'], issue: 'shadow decision material must be canonicalizable' }]
  }
  return contentHash === expectedHash.success
    ? []
    : [{ path: ['contentHash'], issue: 'must match the canonical shadow decision material' }]
}

export const ObserveShadowDecisionDocumentSchema = ObserveShadowDecisionDocumentSemanticSchema.check(
  Schema.makeFilter(documentHashIssues),
)
export type ObserveShadowDecisionDocument = typeof ObserveShadowDecisionDocumentSchema.Type

const ExecutionDecisionBindingsSchema = Schema.Struct({
  ...ShadowDecisionBindingsSchema.fields,
  qualificationRunId: Sha256Schema,
  authorityGenerationHash: Sha256Schema,
  riskContext: Schema.optionalKey(
    Schema.Struct({
      authority: AuthorityStateSchema,
      authorityObservedAt: UtcInstantSchema,
      unknownMutationCount: NonNegativeIntegerSchema,
      dailyTradedNotionalMicros: UnsignedMicrosSchema,
      dayStartEquityMicros: SignedMicrosSchema,
      peakEquityMicros: SignedMicrosSchema,
    }),
  ),
})

const ExecutionRiskBlockSchema = Schema.Struct({
  intentId: Sha256Schema,
  decisionId: Sha256Schema,
  reasonCodes: Schema.Array(StrictNonEmptyStringSchema).check(Schema.isMinLength(1), Schema.isUnique()),
})

const PersistedIntradaySnapshotRowsSchema = Schema.Struct({
  bars: Schema.Array(Schema.Unknown),
  quotes: Schema.Array(Schema.Unknown),
  trades: Schema.Array(Schema.Unknown),
})

const RecordedPlannerInputSchema = Schema.Struct({
  ...TargetPlannerInputSchema.fields,
  brokerState: Schema.optionalKey(TargetPlannerInputSchema.fields.brokerState),
  refreshedReconciliation: Schema.optionalKey(TargetPlannerInputSchema.fields.brokerState.fields.reconciliation),
})

const ExecutionDecisionMaterialSchema = Schema.Struct({
  schemaVersion: Schema.Literal(executionCycleDecisionSchemaVersion),
  mode: Schema.Literal(legacyExecutionAuthorityToken),
  dispatchable: Schema.Boolean,
  bindings: ExecutionDecisionBindingsSchema,
  /** Persist validated planner facts so durable decoding can reproduce every quantity and reference price. */
  plannerInput: Schema.optionalKey(RecordedPlannerInputSchema),
  /** Persist the complete signal/session binding so a close plan can be built after data services expire. */
  executionSession: Schema.optionalKey(ExecutionSessionBindingSchema),
  /** Persist the pure strategy output that authorized the targets. */
  strategyDecision: Schema.optionalKey(RuntimeStrategyDecisionSchema),
  /** Exact archive rows reverified before a durable intraday entry is accepted. */
  decisionMarketDataRows: Schema.optionalKey(PersistedIntradaySnapshotRowsSchema),
  executionMarketDataRows: Schema.optionalKey(PersistedIntradaySnapshotRowsSchema),
  /** Persist the exact risk policy so durable decoding can reproduce every gate and derived metric. */
  riskPolicy: Schema.optionalKey(PolicySchema),
  entryLimitSlippageBps: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 9_999 }))),
  closeLimitSlippageBps: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 9_999 }))),
  targetPlan: TargetPlanResultSchema,
  deltaRisk: Schema.Array(RecordedDeltaRisk),
  orderedIntentIds: Schema.Array(Sha256Schema),
  riskBlock: Schema.optionalKey(ExecutionRiskBlockSchema),
  /** Previous close-plan content hash used to derive a distinct residual close identity. */
  replanGenerationHash: Schema.optionalKey(Sha256Schema),
  createdAt: UtcInstantSchema,
  submissionCutoffAt: UtcInstantSchema,
  expiresAt: UtcInstantSchema,
})

type ExecutionDecisionValidationMaterial = Omit<typeof ExecutionDecisionMaterialSchema.Type, 'strategyDecision'> & {
  readonly strategyDecision?: RecordedRuntimeStrategyDecision
}

export const executionDecisionPlannerInput = (
  document: Pick<ExecutionDecisionValidationMaterial, 'plannerInput' | 'strategyDecision'>,
): TargetPlannerInput | undefined => {
  const input = document.plannerInput
  if (input === undefined) return undefined
  const { brokerState, refreshedReconciliation, ...facts } = input
  if (brokerState !== undefined) return refreshedReconciliation === undefined ? { ...facts, brokerState } : undefined
  const source = document.strategyDecision
  if (!isProtectedEntryTarget(source)) return undefined
  const observed = source.evidence.observation.portfolio.brokerState
  return {
    ...facts,
    brokerState:
      refreshedReconciliation === undefined ? observed : { ...observed, reconciliation: refreshedReconciliation },
  }
}

const executionBindingMatchesIntradayMomentumProtocol = (binding: SnapshotExecutionMarketDataBinding): boolean =>
  binding.universeId === defaultIntradayMomentumProtocolDocument.universeId &&
  binding.universeSymbolHash === defaultIntradayMomentumProtocolDocument.universeSymbolHash &&
  binding.universe.length === defaultIntradayMomentumProtocolDocument.universe.length &&
  binding.universe.every((symbol, index) => symbol === defaultIntradayMomentumProtocolDocument.universe[index]) &&
  binding.feed === defaultIntradayMomentumProtocolDocument.feed &&
  binding.delayClass === defaultIntradayMomentumProtocolDocument.delayClass &&
  binding.sourceTopics.bars === defaultIntradayMomentumProtocolDocument.sourceTopics.bars &&
  binding.sourceTopics.quotes === defaultIntradayMomentumProtocolDocument.sourceTopics.quotes &&
  binding.sourceTopics.trades === defaultIntradayMomentumProtocolDocument.sourceTopics.trades &&
  binding.maximumQuoteAgeMs === defaultIntradayMomentumProtocolDocument.maximumQuoteAgeMs &&
  (binding.candidateSymbols === undefined ||
    sameStrings(binding.candidateSymbols, defaultIntradayMomentumProtocolDocument.candidateSymbols))

const intradayMomentumAllocationIssues = (
  targetPlan: typeof TargetPlanResultSchema.Type,
  strategyDecision: Extract<
    typeof RuntimeStrategyDecisionSchema.Type,
    { readonly schemaVersion: 'bayn.intraday-momentum.target.v3' }
  >,
): readonly Schema.FilterIssue[] => {
  const issues: Schema.FilterIssue[] = []
  const signalSymbols = strategyDecision.signals.map(({ symbol }) => symbol)
  const excludedCandidateSymbols = strategyDecision.excludedCandidates.map(({ symbol }) => symbol)
  const allCandidateSymbols = [...signalSymbols, ...excludedCandidateSymbols]
  const expectedCandidateSymbols: readonly string[] = defaultIntradayMomentumProtocolDocument.candidateSymbols
  if (
    new Set(signalSymbols).size !== signalSymbols.length ||
    signalSymbols.some((symbol) => !expectedCandidateSymbols.includes(symbol)) ||
    signalSymbols.some((symbol, index) => {
      const previous = index === 0 ? undefined : signalSymbols[index - 1]
      return previous !== undefined && previous > symbol
    }) ||
    new Set(excludedCandidateSymbols).size !== excludedCandidateSymbols.length ||
    excludedCandidateSymbols.some((symbol) => !expectedCandidateSymbols.includes(symbol)) ||
    !sameStrings(allCandidateSymbols.toSorted(compareCanonicalText), expectedCandidateSymbols)
  ) {
    issues.push({
      path: ['strategyDecision', 'signals'],
      issue:
        'intraday-momentum signals and exclusions must cover the source-controlled candidate universe exactly once',
    })
  }
  const benchmark = strategyDecision.benchmark
  const benchmarkAge = intradayAgeNanos(strategyDecision.observedAt, benchmark.quoteObservedAt)
  if (
    benchmark.symbol !== defaultIntradayMomentumProtocolDocument.benchmarkSymbol ||
    BigInt(benchmark.askPriceMicros) < BigInt(benchmark.bidPriceMicros) ||
    benchmark.bidSizeMicros === '0' ||
    benchmark.askSizeMicros === '0' ||
    benchmarkAge < 0n ||
    benchmarkAge > millisecondsAsNanos(defaultIntradayMomentumProtocolDocument.maximumQuoteAgeMs)
  ) {
    issues.push({
      path: ['strategyDecision', 'benchmark'],
      issue: 'intraday-momentum benchmark evidence must match the source-controlled fresh executable quote contract',
    })
  }
  const benchmarkPrices = {
    reference: BigInt(benchmark.referencePriceMicros),
    bid: BigInt(benchmark.bidPriceMicros),
    ask: BigInt(benchmark.askPriceMicros),
  }

  const canonicalSignals = strategyDecision.signals.map((signal, index) => {
    const derived = deriveIntradayMomentumSignalMetrics(
      {
        reference: BigInt(signal.referencePriceMicros),
        high: BigInt(signal.rangeHighPriceMicros),
        low: BigInt(signal.rangeLowPriceMicros),
        bid: BigInt(signal.bidPriceMicros),
        ask: BigInt(signal.askPriceMicros),
        trade: BigInt(signal.confirmationTradePriceMicros),
      },
      signal.symbol,
      benchmarkPrices,
    )
    const canonicalMetrics = Result.isFailure(derived) ? undefined : derived.success.metrics
    const canonicalExcessReturn = Result.isFailure(derived) ? undefined : derived.success.excessReturn
    if (
      canonicalMetrics === undefined ||
      canonicalExcessReturn === undefined ||
      signal.lookbackReturnBps !== canonicalMetrics.lookbackReturnBps ||
      signal.benchmarkReturnBps !== canonicalMetrics.benchmarkReturnBps ||
      signal.excessReturnBps !== canonicalMetrics.excessReturnBps ||
      signal.breakoutBps !== canonicalMetrics.breakoutBps ||
      signal.rangeLocationPpm !== canonicalMetrics.rangeLocationPpm ||
      signal.spreadBps !== canonicalMetrics.spreadBps ||
      signal.excessReturnNumerator !== String(canonicalExcessReturn.numerator) ||
      signal.excessReturnDenominator !== String(canonicalExcessReturn.denominator)
    ) {
      issues.push({
        path: ['strategyDecision', 'signals', index],
        issue: 'intraday-momentum signal metrics must match persisted price evidence',
      })
    }
    const canonicalSignal =
      canonicalMetrics === undefined || canonicalExcessReturn === undefined
        ? signal
        : {
            ...signal,
            ...canonicalMetrics,
            excessReturnNumerator: String(canonicalExcessReturn.numerator),
            excessReturnDenominator: String(canonicalExcessReturn.denominator),
          }
    const rejectionReasons = intradayMomentumSignalRejectionReasons(
      canonicalSignal,
      strategyDecision.observedAt,
      defaultIntradayMomentumProtocolDocument,
    )
    const eligible = rejectionReasons.length === 0
    if (!sameStrings(signal.rejectionReasons, rejectionReasons) || signal.eligible !== eligible) {
      issues.push({
        path: ['strategyDecision', 'signals', index, 'eligible'],
        issue: 'intraday-momentum eligibility must match source-controlled thresholds and persisted signal evidence',
      })
    }
    return Object.freeze({ ...canonicalSignal, eligible, rejectionReasons, rank: null })
  })
  const canonicalSelection = selectCanonicalIntradayMomentumSignals(
    canonicalSignals,
    defaultIntradayMomentumProtocolDocument.maximumPositions,
  )
  const canonicalSelectedSymbols = canonicalSelection.map(({ symbol }) => symbol)
  const canonicalRankBySymbol = new Map(canonicalSelectedSymbols.map((symbol, index) => [symbol, index + 1]))
  if (
    !sameStrings(strategyDecision.selectedSymbols, canonicalSelectedSymbols) ||
    strategyDecision.signals.some(({ symbol, rank }) => rank !== (canonicalRankBySymbol.get(symbol) ?? null))
  ) {
    issues.push({
      path: ['strategyDecision', 'selectedSymbols'],
      issue: 'intraday-momentum selection and ranks must match the canonical source-controlled signal ranking',
    })
  }

  if (targetPlan.status !== TargetPlanStatus.Blocked) {
    const targetSymbols = new Set(targetPlan.targets.map(({ symbol }) => symbol))
    const decisionSymbols = Object.entries(strategyDecision.targetWeights)
      .filter(([, weight]) => weight > 0)
      .map(([symbol]) => symbol)
    const missingDecisionTarget = decisionSymbols.some((symbol) => !targetSymbols.has(symbol))
    const invalidAdditionalTarget = targetPlan.targets.some(
      ({ symbol, targetWeight, currentQuantityAtoms }) =>
        !(symbol in strategyDecision.targetWeights) && (targetWeight !== 0 || BigInt(currentQuantityAtoms) === 0n),
    )
    if (missingDecisionTarget || invalidAdditionalTarget) {
      issues.push({
        path: ['targetPlan', 'targets'],
        issue:
          'intraday-momentum entry targets must retain every positive strategy weight and only add held close targets',
      })
    }
  }
  const selectedTargets = targetPlan.targets.filter(({ targetWeight }) => targetWeight > 0)
  if (selectedTargets.length > defaultIntradayMomentumProtocolDocument.maximumPositions) {
    issues.push({
      path: ['targetPlan', 'targets'],
      issue: 'intraday-momentum entry exceeds the source-controlled maximum position count',
    })
  }
  if (selectedTargets.length > 0) {
    const weightScale = 1_000_000
    const expectedWeight =
      Math.min(
        Math.floor(defaultIntradayMomentumProtocolDocument.maximumSymbolWeight * weightScale),
        Math.floor((defaultIntradayMomentumProtocolDocument.maximumGrossWeight * weightScale) / selectedTargets.length),
      ) / weightScale
    if (selectedTargets.some(({ targetWeight }) => targetWeight !== expectedWeight)) {
      issues.push({
        path: ['targetPlan', 'targets'],
        issue: 'intraday-momentum entry weights must match the source-controlled equal-weight allocation',
      })
    }
  }

  const plannedSymbols = selectedTargets.map(({ symbol }) => symbol).toSorted()
  const selectedSymbols = [...strategyDecision.selectedSymbols].sort()
  if (
    targetPlan.targets.length > 0 &&
    (plannedSymbols.length !== selectedSymbols.length ||
      plannedSymbols.some((symbol, index) => symbol !== selectedSymbols[index]))
  ) {
    issues.push({
      path: ['targetPlan', 'targets'],
      issue: 'intraday-momentum entry targets must exactly match the persisted selected signals',
    })
  }
  if (selectedTargets.some(({ symbol, targetWeight }) => strategyDecision.targetWeights[symbol] !== targetWeight)) {
    issues.push({
      path: ['targetPlan', 'targets'],
      issue: 'intraday-momentum entry target weights must exactly match the persisted strategy decision',
    })
  }
  return issues
}

const intradayMomentumSnapshotEvidenceIssues = (
  document: ExecutionDecisionValidationMaterial,
  binding: SnapshotExecutionMarketDataBinding,
): readonly Schema.FilterIssue[] => {
  const rows = document.decisionMarketDataRows
  if (rows === undefined) {
    return [
      {
        path: ['decisionMarketDataRows'],
        issue: 'intraday-momentum entry requires the exact archive rows that produced its strategy decision',
      },
    ]
  }
  const snapshot = reconstructBoundIntradaySnapshot(binding, rows)
  if (snapshot === undefined) {
    return [
      {
        path: ['decisionMarketDataRows'],
        issue: 'intraday-momentum archive rows must reproduce the exact bound market-data snapshot',
      },
    ]
  }
  if (isContinuousMarket(binding.calendar))
    return [{ path: ['calendar'], issue: 'the retired equity research strategy cannot consume crypto' }]
  const session = exchangeSessions(binding.calendar).find(({ date }) => date === binding.sessionDate)
  const executionCalendar =
    session === undefined
      ? undefined
      : makeExecutionCalendarObservation({
          schemaVersion: binding.calendar.schemaVersion,
          source: binding.calendar.source,
          ...session,
        })
  if (session === undefined || executionCalendar === undefined || Result.isFailure(executionCalendar)) {
    return [
      {
        path: ['bindings', 'executionMarketData', 'calendar'],
        issue: 'intraday-momentum snapshot evidence requires its exact verified execution calendar',
      },
    ]
  }
  const reproduced = verifyIntradayMomentumDecisionEnvelope(
    {
      snapshot,
      session: {
        sessionDate: binding.sessionDate,
        openAt: session.openAt,
        closeAt: session.closeAt,
        calendarHash: executionCalendar.success.executionCalendarHash,
      },
    },
    defaultIntradayMomentumProtocolDocument,
    document.bindings.strategyDecisionHash,
  )
  if (Result.isFailure(reproduced)) {
    return [
      {
        path: ['strategyDecision'],
        issue: 'intraday-momentum strategy decision must be reproduced from its exact verified archive rows',
      },
    ]
  }
  return []
}

type SnapshotExecutionMarketDataBinding = Extract<
  ExecutionMarketDataBinding,
  {
    readonly schemaVersion: 'bayn.execution-market-data-binding.v3' | 'bayn.execution-market-data-binding.v4'
  }
>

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

const quoteBoundLiquidationSnapshotIssues = (
  document: ExecutionDecisionValidationMaterial,
  binding: SnapshotExecutionMarketDataBinding,
): readonly Schema.FilterIssue[] => {
  const executionSession = document.executionSession
  const observedAtEpoch = Date.parse(document.createdAt)
  const rangeEndEpoch = Math.floor(observedAtEpoch / 60_000) * 60_000
  const expectedRangeEndAt = utcInstantFromEpochMillis(rangeEndEpoch)
  const expectedRangeStartAt = utcInstantFromEpochMillis(rangeEndEpoch - 60_000)
  const timingIssues: Schema.FilterIssue[] = []
  if (binding.observedAt !== document.createdAt) {
    timingIssues.push({
      path: ['bindings', 'executionMarketData', 'observedAt'],
      issue: 'quote-bound liquidation observation must equal the close decision instant',
    })
  }
  if (binding.rangeStartAt !== expectedRangeStartAt || binding.rangeEndAt !== expectedRangeEndAt) {
    timingIssues.push({
      path: ['bindings', 'executionMarketData', 'rangeEndAt'],
      issue: 'quote-bound liquidation must bind the exact completed one-minute window at the close decision instant',
    })
  }
  if (
    executionSession === undefined ||
    binding.sessionDate !== executionSession.executionSession.date ||
    !sameMarketHours(binding.calendar, executionSession.calendar)
  ) {
    timingIssues.push({
      path: ['bindings', 'executionMarketData', 'calendar'],
      issue: 'quote-bound liquidation market data must match the persisted execution session and calendar',
    })
  }
  const rows = document.decisionMarketDataRows
  if (rows === undefined) {
    return [
      ...timingIssues,
      {
        path: ['decisionMarketDataRows'],
        issue: 'quote-bound liquidation requires the exact archive rows that produced its reference prices',
      },
    ]
  }
  const snapshot = reconstructBoundIntradaySnapshot(binding, rows)
  if (snapshot === undefined) {
    return [
      ...timingIssues,
      {
        path: ['decisionMarketDataRows'],
        issue: 'quote-bound liquidation archive rows must reproduce the exact bound market-data snapshot',
      },
    ]
  }
  const referencePrices = document.plannerInput?.referencePrices
  if (referencePrices?.schemaVersion !== 'bayn.intraday-snapshot-reference-prices.v1') {
    return [
      ...timingIssues,
      {
        path: ['plannerInput', 'referencePrices'],
        issue: 'quote-bound liquidation requires archive-bound intraday reference prices',
      },
    ]
  }

  for (const symbol of binding.symbols) {
    const quote = snapshot.latestQuotes[symbol]
    if (quote === undefined) {
      return [
        ...timingIssues,
        {
          path: ['decisionMarketDataRows', 'quotes'],
          issue: `quote-bound liquidation archive rows must include the verified closing quote for ${symbol}`,
        },
      ]
    }
    const converted = Result.all({
      bid: priceNumberToMicros(quote.bidPrice, `bid price for ${symbol}`, 'DOWN'),
      ask: priceNumberToMicros(quote.askPrice, `ask price for ${symbol}`, 'UP'),
    })
    if (Result.isFailure(converted) || converted.success.bid <= 0n || converted.success.ask <= 0n) {
      return [
        ...timingIssues,
        {
          path: ['decisionMarketDataRows', 'quotes'],
          issue: `quote-bound liquidation archive price for ${symbol} is outside the exact price domain`,
        },
      ]
    }
    const bid = quantizeInstrumentPriceMicros(symbol, converted.success.bid, 'DOWN').toString()
    const ask = quantizeInstrumentPriceMicros(symbol, converted.success.ask, 'UP').toString()
    if (
      referencePrices.bidPriceMicros[symbol] !== bid ||
      referencePrices.askPriceMicros[symbol] !== ask ||
      referencePrices.priceMicros[symbol] !== ask
    ) {
      return [
        ...timingIssues,
        {
          path: ['plannerInput', 'referencePrices'],
          issue: 'quote-bound liquidation reference prices must match its exact verified archive rows',
        },
      ]
    }
  }
  return timingIssues
}

const streamingPricingEvidenceIssues = (
  document: ExecutionDecisionValidationMaterial,
  reconstructedSnapshot?: StrategyMarketSnapshot,
): readonly Schema.FilterIssue[] => {
  const binding = document.bindings.executionMarketData
  if (
    (binding?.schemaVersion !== 'bayn.execution-market-data-binding.v3' &&
      binding?.schemaVersion !== 'bayn.execution-market-data-binding.v4') ||
    binding.purpose !== IntradaySnapshotPurpose.EntryPricing
  )
    return []
  const rows = document.executionMarketDataRows
  const snapshot =
    reconstructedSnapshot ?? (rows === undefined ? undefined : reconstructBoundIntradaySnapshot(binding, rows))
  if (snapshot === undefined)
    return [
      { path: ['executionMarketDataRows'], issue: 'streaming execution prices require their reproducible input cut' },
    ]
  const plannerInput = document.plannerInput
  const prices = plannerInput?.referencePrices
  const terms =
    document.plannerInput !== undefined && 'executionTerms' in document.plannerInput
      ? document.plannerInput.executionTerms
      : undefined
  if (
    plannerInput === undefined ||
    prices?.schemaVersion !== 'bayn.intraday-snapshot-reference-prices.v1' ||
    terms === undefined
  )
    return [{ path: ['plannerInput'], issue: 'streaming execution requires quote-bound planner inputs' }]
  const target = document.strategyDecision
  const isIntradayAlpha = isIntradayAlphaTarget(target)
  const alphaBarCloses = isIntradayAlpha
    ? Result.gen(function* () {
        const rangeEndAt = target.evidence.observation.manifest['rangeEndAt']
        if (typeof rangeEndAt !== 'string')
          return yield* Result.fail(
            new JevContractError({ message: 'Intraday alpha observation manifest lacks rangeEndAt' }),
          )
        const expectedBarMs = Date.parse(rangeEndAt) - 60_000
        const decodedBars = yield* decodeIntradayBarRows(target.evidence.observation.rows.bars)
        const bars = yield* Result.all(decodedBars.map(normalizeBar))
        const closes = new Map<string, { readonly bid: bigint; readonly ask: bigint }>()
        for (const bar of bars) {
          if (Date.parse(bar.eventAt) !== expectedBarMs) continue
          if (!Number.isFinite(bar.close) || bar.close <= 0) continue
          const bid = quantizeInstrumentPriceMicros(
            bar.symbol,
            yield* priceNumberToMicros(bar.close, `bar close for ${bar.symbol}`, 'DOWN'),
            'DOWN',
          )
          const ask = quantizeInstrumentPriceMicros(
            bar.symbol,
            yield* priceNumberToMicros(bar.close, `bar close for ${bar.symbol}`, 'UP'),
            'UP',
          )
          if (bid > 0n && ask > 0n) closes.set(bar.symbol, { bid, ask })
        }
        return closes
      })
    : undefined
  if (alphaBarCloses !== undefined && Result.isFailure(alphaBarCloses))
    return [{ path: ['strategyDecision', 'evidence'], issue: 'intraday alpha bar evidence is invalid' }]
  for (const symbol of binding.symbols) {
    const quote = snapshot.latestQuotes[symbol]
    if (quote === undefined)
      return [{ path: ['executionMarketDataRows'], issue: `missing executable quote for ${symbol}` }]
    const values = Result.all({
      bid: priceNumberToMicros(quote.bidPrice, 'streaming bid', 'DOWN'),
      ask: priceNumberToMicros(quote.askPrice, 'streaming ask', 'UP'),
      bidSize: quantityFromNumber(quote.bidSize),
      askSize: quantityFromNumber(quote.askSize),
    })
    if (Result.isFailure(values))
      return [{ path: ['executionMarketDataRows'], issue: 'streaming quote exceeds exact numeric bounds' }]
    const { bid, ask, bidSize, askSize } = values.success
    const anchoredTarget =
      !isIntradayAlpha &&
      isProtectedEntryTarget(target) &&
      (usesTimedAlphaFilter(target.evidence.observation.protocol) ||
        usesXenonExecutionParityV2(target.evidence.observation.protocol)) &&
      instrumentMarket(symbol) === MarketKind.Equity &&
      target.selectedSymbols.includes(symbol)
        ? target
        : undefined
    const quoteExclusion = anchoredTarget !== undefined ? jevEntryQuoteExclusion(quote) : undefined
    const wideSpreadAnchor =
      anchoredTarget !== undefined &&
      quoteExclusion !== undefined &&
      Result.isSuccess(quoteExclusion) &&
      quoteExclusion.success === JevEntryExclusion.Spread
        ? Result.gen(function* () {
            const plan = anchoredTarget.exitPolicy.plans[symbol]
            if (plan === undefined)
              return yield* Result.fail(new JevContractError({ message: `Missing exit plan for ${symbol}` }))
            const short = isShortExitPlan(plan)
            const expectedPricingBarMs = Date.parse(snapshot.manifest.rangeEndAt) - 60_000
            const rangeEndAt = anchoredTarget.evidence.observation.manifest['rangeEndAt']
            const expectedDecisionBarMs = typeof rangeEndAt === 'string' ? Date.parse(rangeEndAt) - 60_000 : NaN
            let latestTrade: (typeof snapshot.trades)[number] | undefined
            for (const trade of snapshot.trades) {
              if (trade.symbol !== symbol) continue
              if (latestTrade === undefined || compareIntradayInstants(latestTrade.eventAt, trade.eventAt) <= 0)
                latestTrade = trade
            }
            if (latestTrade === undefined) {
              const decisionTrades = yield* decodeIntradayTradeRows(
                anchoredTarget.evidence.observation.rows.trades,
              ).pipe(Result.flatMap((tradeRows) => Result.all(tradeRows.map(normalizeTrade))))
              for (const trade of decisionTrades) {
                if (trade.symbol !== symbol) continue
                if (latestTrade === undefined || compareIntradayInstants(latestTrade.eventAt, trade.eventAt) <= 0)
                  latestTrade = trade
              }
            }
            if (latestTrade === undefined)
              return yield* Result.fail(new JevContractError({ message: `Missing fresh trade for ${symbol}` }))
            const pricingBar = snapshot.bars.find(
              (entry) => entry.symbol === symbol && Date.parse(entry.eventAt) === expectedPricingBarMs,
            )
            const bar =
              pricingBar ??
              (yield* decodeIntradayBarRows(anchoredTarget.evidence.observation.rows.bars).pipe(
                Result.flatMap((barRows) => Result.all(barRows.map(normalizeBar))),
              )).find((entry) => entry.symbol === symbol && Date.parse(entry.eventAt) === expectedDecisionBarMs)
            if (bar === undefined || !Number.isFinite(bar.close) || bar.close <= 0)
              return yield* Result.fail(new JevContractError({ message: `Missing completed bar close for ${symbol}` }))
            const tradeMicros = yield* priceNumberToMicros(latestTrade.price, 'trade', 'NEAREST')
            const barCloseMicros = yield* priceNumberToMicros(bar.close, `bar close for ${symbol}`, 'NEAREST')
            const anchored = yield* Result.try({
              try: () =>
                evaluateTradeAnchoredEntryPrice({
                  policy: tradeAnchoredEntryPolicyForProtocol(anchoredTarget.evidence.observation.protocol),
                  observation: {
                    symbol,
                    side: short ? TradeAnchoredEntrySide.Short : TradeAnchoredEntrySide.Long,
                    feed: snapshot.manifest.feed,
                    observedAt: snapshot.manifest.observedAt,
                    quote: {
                      bidPriceMicros: bid.toString(),
                      askPriceMicros: ask.toString(),
                      eventAt: quote.eventAt,
                      ...(quote.ingestedAt === undefined ? {} : { ingestedAt: quote.ingestedAt }),
                    },
                    freshTrade: {
                      priceMicros: tradeMicros.toString(),
                      eventAt: latestTrade.eventAt,
                      ...(latestTrade.ingestedAt === undefined ? {} : { ingestedAt: latestTrade.ingestedAt }),
                    },
                    completedBarClosePriceMicros: barCloseMicros.toString(),
                    stopPriceMicros: plan.levels.stopPriceMicros,
                    takeProfitPriceMicros: plan.levels.profitLimitPriceMicros,
                  },
                }),
              catch: (cause) =>
                new JevContractError({ message: `Trade-anchored verification failed for ${symbol}`, cause }),
            })
            if (!anchored.admitted || anchored.entryLimitPriceMicros === null)
              return yield* Result.fail(new JevContractError({ message: `Trade-anchored gate rejected ${symbol}` }))
            return { short, entryLimitPriceMicros: anchored.entryLimitPriceMicros } as const
          })
        : undefined
    if (wideSpreadAnchor !== undefined && Result.isFailure(wideSpreadAnchor))
      return [
        {
          path: ['executionMarketDataRows'],
          issue: `trade-anchored entry price could not be reproduced for ${symbol}`,
        },
      ]
    if (isProtectedEntryTarget(target) && target.selectedSymbols.includes(symbol)) {
      const plan = target.exitPolicy.plans[symbol]
      const short = plan !== undefined && isShortExitPlan(plan)
      if (isIntradayAlpha || wideSpreadAnchor !== undefined) {
        const twoSided = bid > 0n && ask > 0n
        if (
          plan === undefined ||
          (twoSided &&
            (short
              ? bid >= BigInt(plan.levels.stopPriceMicros) && ask >= BigInt(plan.levels.stopPriceMicros)
              : bid <= BigInt(plan.levels.stopPriceMicros) && ask <= BigInt(plan.levels.stopPriceMicros))) ||
          (twoSided &&
            (short
              ? bid <= BigInt(plan.levels.profitLimitPriceMicros) && ask <= BigInt(plan.levels.profitLimitPriceMicros)
              : bid >= BigInt(plan.levels.profitLimitPriceMicros) && ask >= BigInt(plan.levels.profitLimitPriceMicros)))
        )
          return [
            {
              path: ['executionMarketDataRows'],
              issue: 'entry pricing must remain strictly between the selected stop and profit target',
            },
          ]
      } else {
        // Match compileJevEntry at the exact executable closing side before price quantization.
        if (
          plan === undefined ||
          (short ? ask >= BigInt(plan.levels.stopPriceMicros) : bid <= BigInt(plan.levels.stopPriceMicros)) ||
          (short
            ? ask <= BigInt(plan.levels.profitLimitPriceMicros)
            : bid >= BigInt(plan.levels.profitLimitPriceMicros))
        )
          return [
            {
              path: ['executionMarketDataRows'],
              issue: 'entry pricing must remain strictly between the selected stop and profit target',
            },
          ]
      }
    }
    const increment = BigInt(plannerInput.precision.quantityIncrementAtoms)
    const shortLiquidityGate = isProtectedEntryTarget(target)
      ? shortLiquidityGatePolicyForProtocol(target.evidence.observation.protocol)
      : undefined
    const skipDisplayedBidSizeCheck =
      shortLiquidityGate !== undefined && isMegaCapShortLiquidityTierSymbol(symbol, shortLiquidityGate)
    if (isIntradayAlpha) {
      const barClose = alphaBarCloses?.success.get(symbol)
      if (
        barClose === undefined ||
        prices.bidPriceMicros[symbol] !== barClose.bid.toString() ||
        prices.askPriceMicros[symbol] !== barClose.ask.toString() ||
        prices.priceMicros[symbol] !== prices.askPriceMicros[symbol]
      )
        return [
          {
            path: ['plannerInput'],
            issue: `intraday alpha entry price does not match the verified completed bar close for ${symbol}`,
          },
        ]
    } else if (wideSpreadAnchor !== undefined && Result.isSuccess(wideSpreadAnchor)) {
      const quantizedBid = quantizeInstrumentPriceMicros(symbol, bid, 'DOWN')
      const quantizedAsk = quantizeInstrumentPriceMicros(symbol, ask, 'UP')
      const anchoredLimit = BigInt(wideSpreadAnchor.success.entryLimitPriceMicros)
      const expectedBid = (
        wideSpreadAnchor.success.short ? anchoredLimit : quantizedBid > anchoredLimit ? anchoredLimit : quantizedBid
      ).toString()
      const expectedAsk = (
        wideSpreadAnchor.success.short ? (quantizedAsk < anchoredLimit ? anchoredLimit : quantizedAsk) : anchoredLimit
      ).toString()
      if (
        prices.bidPriceMicros[symbol] !== expectedBid ||
        prices.askPriceMicros[symbol] !== expectedAsk ||
        prices.priceMicros[symbol] !== expectedAsk ||
        askSize === 0n ||
        bidSize === 0n ||
        (!skipDisplayedBidSizeCheck &&
          BigInt(terms.maximumSellQuantityAtoms[symbol] ?? '0') > (bidSize / increment) * increment)
      )
        return [
          {
            path: ['plannerInput'],
            issue: `trade-anchored entry price or displayed quantity does not match verified quote/trade for ${symbol}`,
          },
        ]
    } else if (
      prices.bidPriceMicros[symbol] !== quantizeInstrumentPriceMicros(symbol, bid, 'DOWN').toString() ||
      prices.askPriceMicros[symbol] !== quantizeInstrumentPriceMicros(symbol, ask, 'UP').toString() ||
      prices.priceMicros[symbol] !== prices.askPriceMicros[symbol] ||
      (BigInt(terms.maximumBuyQuantityAtoms[symbol] ?? '0') > 0n && (askSize === 0n || bidSize === 0n)) ||
      (!skipDisplayedBidSizeCheck &&
        BigInt(terms.maximumSellQuantityAtoms[symbol] ?? '0') > (bidSize / increment) * increment)
    )
      return [
        {
          path: ['plannerInput'],
          issue: `streaming price or displayed quantity does not match the verified quote for ${symbol}`,
        },
      ]
    for (const delta of document.deltaRisk) {
      const facts = delta.facts
      if (
        facts?.state.marketDataSymbol === symbol &&
        facts.state.entryQuote !== undefined &&
        (facts.state.entryQuote.eventAt !== quote.eventAt ||
          facts.state.entryQuote.maximumAgeMs !==
            entryQuoteAgeLimit(document, quote.eventAt, binding.maximumQuoteAgeMs))
      )
        return [
          { path: ['deltaRisk'], issue: `streaming entry deadline does not bind the verified quote for ${symbol}` },
        ]
    }
  }
  return []
}

const targetPlannerEvidenceIssues = (document: ExecutionDecisionValidationMaterial): readonly Schema.FilterIssue[] => {
  const input = executionDecisionPlannerInput(document)
  const executionMarketData = document.bindings.executionMarketData
  const requiresQuoteBoundLiquidationEvidence =
    isSnapshotExecutionMarketDataBinding(executionMarketData) &&
    executionMarketData.purpose === 'LIQUIDATION' &&
    document.targetPlan.executionTerms?.priceReference === 'verified-adverse-quote-boundary'
  if (input === undefined) {
    if (document.plannerInput !== undefined)
      return [
        {
          path: ['plannerInput', 'brokerState'],
          issue: 'planner evidence requires its exact broker state or a verified entry observation',
        },
      ]
    return requiresQuoteBoundLiquidationEvidence
      ? [
          {
            path: ['plannerInput'],
            issue: 'quote-bound liquidation requires persisted target-planner evidence',
          },
        ]
      : []
  }

  const issues: Schema.FilterIssue[] = []
  if (
    input.strategyName !== document.bindings.strategyName ||
    input.cycleId !== document.bindings.cycleId ||
    input.decisionHash !== document.bindings.strategyDecisionHash ||
    input.policyHash !== document.bindings.policyHash ||
    input.accountId !== document.bindings.accountId ||
    input.observedAt !== document.createdAt ||
    input.submissionCutoffAt !== document.submissionCutoffAt
  ) {
    issues.push({
      path: ['plannerInput'],
      issue: 'persisted target-planner evidence must match the execution decision identity and timing',
    })
  }

  const planningBrokerStateHash = reconciledStateHash({
    account: input.brokerState.account,
    positions: input.brokerState.positions,
    positionsObservedAt: input.brokerState.positionsObservedAt,
    orders: input.brokerState.orders,
    ordersObservedAt: input.brokerState.ordersObservedAt,
    accountingHash: input.brokerState.accountingHash,
  })
  if (
    Result.isFailure(planningBrokerStateHash) ||
    planningBrokerStateHash.success !== document.bindings.planningBrokerStateHash ||
    input.brokerState.reconciliation.reconciliationId !== document.bindings.reconciliationId ||
    input.brokerState.reconciliation.contentHash !== document.bindings.reconciliationHash
  ) {
    issues.push({
      path: ['plannerInput', 'brokerState'],
      issue: 'persisted target-planner evidence must match the exact reconciled broker state',
    })
  }

  const reproducedPlan = planTargets(input)
  if (
    input.protectionClose !== undefined &&
    (document.strategyDecision?.schemaVersion !== 'bayn.jev-exit-target.v5' ||
      document.bindings.authorityGenerationHash !== input.protectionClose.authorityGenerationHash ||
      document.orderedIntentIds.length !== 1)
  ) {
    issues.push({
      path: ['plannerInput', 'protectionClose'],
      issue: 'a protection release must bind one Jev exit intent under the current authority generation',
    })
  }
  if (Result.isFailure(reproducedPlan) || reproducedPlan.success.outputHash !== document.targetPlan.outputHash) {
    issues.push({
      path: ['targetPlan'],
      issue: 'persisted target-planner evidence must reproduce the exact target plan',
    })
  }
  return issues
}

const quantityScale = 1_000_000_000n
const absoluteMicros = (value: bigint): bigint => (value < 0n ? -value : value)
const dividePositionMicrosAwayFromZero = (numerator: bigint): bigint => {
  const magnitude = absoluteMicros(numerator)
  const rounded = magnitude === 0n ? 0n : (magnitude + quantityScale - 1n) / quantityScale
  return numerator < 0n ? -rounded : rounded
}
const comparePositionSymbols = (left: Position, right: Position): number => {
  if (left.symbol < right.symbol) return -1
  if (left.symbol > right.symbol) return 1
  return 0
}

const revaluePosition = (position: Position, referencePriceMicros: string): Position => {
  const quantity = BigInt(position.quantityAtoms)
  const referencePrice = BigInt(referencePriceMicros)
  const averageEntryPrice = BigInt(position.averageEntryPriceMicros)
  return {
    ...position,
    marketPriceMicros: referencePriceMicros,
    marketValueMicros: dividePositionMicrosAwayFromZero(quantity * referencePrice).toString(),
    unrealizedPnlMicros: dividePositionMicrosAwayFromZero(quantity * (referencePrice - averageEntryPrice)).toString(),
  }
}

const projectTargetPosition = (
  positions: readonly Position[],
  target: PlannedTargetQuantity,
  accountId: string,
  observedAt: string,
): readonly Position[] => {
  const retained = positions.filter((position) => position.symbol !== target.symbol)
  const quantity = BigInt(target.targetQuantityAtoms)
  if (quantity === 0n) return retained

  const previous = positions.find((position) => position.symbol === target.symbol)
  const referencePrice = BigInt(target.referencePriceMicros)
  const averageEntryPrice = BigInt(previous?.averageEntryPriceMicros ?? target.referencePriceMicros)
  const projected: Position = {
    schemaVersion: 'bayn.position.v2',
    costBasisMicros: dividePositionMicrosAwayFromZero(quantity * averageEntryPrice).toString(),
    accountId: previous?.accountId ?? accountId,
    symbol: target.symbol,
    quantityAtoms: target.targetQuantityAtoms,
    averageEntryPriceMicros: averageEntryPrice.toString(),
    marketPriceMicros: target.referencePriceMicros,
    marketValueMicros: dividePositionMicrosAwayFromZero(quantity * referencePrice).toString(),
    unrealizedPnlMicros: dividePositionMicrosAwayFromZero(quantity * (referencePrice - averageEntryPrice)).toString(),
    observedAt: previous?.observedAt ?? observedAt,
  }
  return [...retained, projected].sort(comparePositionSymbols)
}

const reconstructProposedPositionSequence = (
  input: TargetPlannerInput,
  targetPlan: typeof TargetPlanResultSchema.Type,
): readonly (readonly Position[])[] | undefined => {
  const preserveUnselectedMarks =
    input.schemaVersion === quoteBoundTargetPlannerInputSchemaVersion &&
    input.executionTerms.executionPurpose !== undefined
  const initial: Position[] = []
  for (const position of input.brokerState.positions) {
    const referencePrice = input.referencePrices.priceMicros[position.symbol]
    if (referencePrice === undefined && !preserveUnselectedMarks) return undefined
    initial.push(referencePrice === undefined ? position : revaluePosition(position, referencePrice))
  }

  const targetsBySymbol = new Map(targetPlan.targets.map((target) => [target.symbol, target]))
  const sequence: (readonly Position[])[] = []
  let projected: readonly Position[] = initial.sort(comparePositionSymbols)
  for (const intent of targetPlan.intentTargets) {
    sequence.push(projected)
    const target = targetsBySymbol.get(intent.symbol)
    if (target === undefined) return undefined
    projected = projectTargetPosition(projected, target, input.accountId, input.brokerState.positionsObservedAt)
  }
  return sequence
}

export const jevProtocolIdentityMatches = (protocol: JevProtocol, strategyProtocolHash: string): boolean => {
  if (
    protocol.schemaVersion !== 'bayn.jev.protocol.v59' &&
    protocol.schemaVersion !== 'bayn.jev.protocol.v58' &&
    protocol.schemaVersion !== 'bayn.jev.protocol.v57' &&
    protocol.schemaVersion !== 'bayn.jev.protocol.v56' &&
    protocol.schemaVersion !== 'bayn.jev.protocol.v55' &&
    protocol.schemaVersion !== 'bayn.jev.protocol.v54' &&
    protocol.schemaVersion !== 'bayn.jev.protocol.v53' &&
    protocol.schemaVersion !== 'bayn.jev.protocol.v52' &&
    protocol.schemaVersion !== 'bayn.jev.protocol.v50'
  )
    return false
  const parameters = canonicalHashV1Result(protocol)
  const expected = canonicalHashV1Result(jevDocumentsByVersion[protocol.schemaVersion])
  if (Result.isFailure(parameters) || Result.isFailure(expected) || parameters.success !== expected.success)
    return false
  const identity = makeStrategyProtocolHashResult({
    name: 'jev',
    behaviorHash: jevBehaviorHash,
    parameterHash: parameters.success,
    parameterSchemaVersion: protocol.schemaVersion,
  })
  return Result.isSuccess(identity) && identity.success === strategyProtocolHash
}

// Recorded decisions reproduce the parameter document that governed their original admission.
const recordedJevProtocolIdentityMatches = (
  protocol: JevProtocol | typeof RetainedVisualJevProtocolSchema.Type,
  strategyProtocolHash: string,
  expectedProtocol?: JevProtocol,
): boolean => {
  const parameters = canonicalHashV1Result(protocol)
  const expected = canonicalHashV1Result(expectedProtocol ?? retainedExpectedProtocolDocument(protocol))
  if (Result.isFailure(parameters) || Result.isFailure(expected) || parameters.success !== expected.success)
    return false
  const identity = makeStrategyProtocolHashResult({
    name: 'jev',
    behaviorHash: jevBehaviorHash,
    parameterHash: parameters.success,
    parameterSchemaVersion: protocol.schemaVersion,
  })
  return Result.isSuccess(identity) && identity.success === strategyProtocolHash
}

const retainedExpectedProtocolDocument = (protocol: JevProtocol | typeof RetainedVisualJevProtocolSchema.Type) =>
  jevDocumentsByVersion[protocol.schemaVersion]

const ablationProtocolIdentityMatches = (
  policy: Omit<EntryAblationPolicy, 'sharedProtocol' | 'questionPolicyHash'> & {
    readonly sharedProtocol: JevProtocol | typeof RetainedVisualJevProtocolSchema.Type
    readonly questionPolicyHash: string
  },
  strategyProtocolHash: string,
): boolean => {
  const parameters = canonicalHashV1Result(policy.sharedProtocol)
  const expected = canonicalHashV1Result({ ...retainedExpectedProtocolDocument(policy.sharedProtocol) })
  if (Result.isFailure(parameters) || Result.isFailure(expected) || parameters.success !== expected.success)
    return false
  const identity = entryAblationStrategyIdentity(policy)
  return Result.isSuccess(identity) && identity.success.protocolHash === strategyProtocolHash
}

const momentumProtocolIdentityMatches = (
  policy: Omit<RepeatedMomentumPolicy, 'sharedProtocol'> & {
    readonly sharedProtocol: JevProtocol | typeof RetainedVisualJevProtocolSchema.Type
  },
  strategyProtocolHash: string,
): boolean => {
  const parameters = canonicalHashV1Result(policy.sharedProtocol)
  const expected = canonicalHashV1Result({ ...retainedExpectedProtocolDocument(policy.sharedProtocol) })
  const identity = repeatedMomentumStrategyIdentity(policy)
  return (
    Result.isSuccess(parameters) &&
    Result.isSuccess(expected) &&
    parameters.success === expected.success &&
    Result.isSuccess(identity) &&
    identity.success.protocolHash === strategyProtocolHash
  )
}

const intradayAlphaProtocolIdentityMatches = (
  policy: IntradayAlphaPolicyMaterial,
  strategyProtocolHash: string,
): boolean => {
  const parameters = canonicalHashV1Result(policy.sharedProtocol)
  const expected = canonicalHashV1Result(defaultJevProtocolDocument)
  const identity = intradayAlphaStrategyIdentity(policy)
  return (
    Result.isSuccess(parameters) &&
    Result.isSuccess(expected) &&
    parameters.success === expected.success &&
    Result.isSuccess(identity) &&
    identity.success.protocolHash === strategyProtocolHash
  )
}

const jevEntryEvidenceIssues = (
  document: ExecutionDecisionValidationMaterial,
  expectedJevProtocol?: JevProtocol,
): readonly Schema.FilterIssue[] => {
  const target = document.strategyDecision
  const plannerInput = executionDecisionPlannerInput(document)
  if (!isProtectedEntryTarget(target) || plannerInput === undefined)
    return [
      { path: ['strategyDecision'], issue: 'Jev entry requires its complete inference evidence and planner input' },
    ]
  const issues: Schema.FilterIssue[] = []
  const { observation } = target.evidence
  let pricingSnapshot: StrategyMarketSnapshot | undefined
  if (
    plannerInput.schemaVersion === quoteBoundTargetPlannerInputSchemaVersion &&
    plannerInput.referencePrices.schemaVersion === 'bayn.intraday-snapshot-reference-prices.v1'
  ) {
    const useRiskParity =
      !isIntradayAlphaTarget(target) &&
      usesTimedAlphaFilter(observation.protocol) &&
      target.selectedSymbols.some((symbol) => instrumentMarket(symbol) === MarketKind.Equity)
    const enforceTargetWeightCap = !isIntradayAlphaTarget(target) && isJevProtocolV52OrNewer(observation.protocol)
    const expected = maximumFundedBuyQuantities({
      plans: target.exitPolicy.plans,
      askPriceMicros: plannerInput.referencePrices.askPriceMicros,
      targetWeights: jevPlanningTargetWeights(target),
      capitalMicros: observation.portfolio.brokerState.account.equityMicros,
      precision: observation.protocol.executionModel.precision,
      ...(useRiskParity
        ? {
            sizingMode: executionRiskParityMode(observation.protocol),
            ...(enforceTargetWeightCap ? { enforceTargetWeightCap: true } : {}),
          }
        : {}),
    })
    const actualHash = canonicalHashV1Result(plannerInput.executionTerms.maximumBuyQuantityAtoms)
    const expectedHash = Result.flatMap(expected, canonicalHashV1Result)
    if (Result.isFailure(actualHash) || Result.isFailure(expectedHash) || actualHash.success !== expectedHash.success)
      issues.push({
        path: ['plannerInput', 'executionTerms', 'maximumBuyQuantityAtoms'],
        issue:
          'Jev entry quantity limits must reproduce the recorded capital, selected weights, funded strategy ceiling and instrument precision',
      })
    if (Object.values(target.exitPolicy.plans).some(isShortExitPlan)) {
      const pricingBinding = document.bindings.executionMarketData
      pricingSnapshot =
        pricingBinding !== undefined &&
        document.executionMarketDataRows !== undefined &&
        isSnapshotExecutionMarketDataBinding(pricingBinding)
          ? reconstructBoundIntradaySnapshot(pricingBinding, document.executionMarketDataRows)
          : undefined
      const expectedShortTerms = Result.gen(function* () {
        return {
          maximumSellQuantityAtoms: yield* maximumFundedSellQuantities({
            plans: target.exitPolicy.plans,
            bidPriceMicros: plannerInput.referencePrices.bidPriceMicros,
            bidSize: Object.fromEntries(
              target.selectedSymbols.map((symbol) => [symbol, pricingSnapshot?.latestQuotes[symbol]?.bidSize ?? 0]),
            ),
            targetWeights: jevPlanningTargetWeights(target),
            capitalMicros: observation.portfolio.brokerState.account.equityMicros,
            precision: observation.protocol.executionModel.precision,
            ...(isIntradayAlphaTarget(target) ? { ignoreDisplayedBidSize: true } : {}),
            ...(hasShortBidDepthGateProtocol(observation.protocol) && !isIntradayAlphaTarget(target)
              ? { minimumBidDepthCoverageBps: defaultMinimumShortBidDepthCoverageBps }
              : {}),
            ...(isJevProtocolV56OrNewer(observation.protocol) && !isIntradayAlphaTarget(target)
              ? { collateralCapitalMicros: observation.portfolio.brokerState.account.buyingPowerMicros }
              : {}),
            ...(usesXenonExecutionParityV2(observation.protocol) && !isIntradayAlphaTarget(target)
              ? (() => {
                  const gate = shortLiquidityGatePolicyForProtocol(observation.protocol)
                  return gate === undefined ? {} : { shortLiquidityGatePolicy: gate }
                })()
              : {}),
            ...(useRiskParity
              ? {
                  sizingMode: executionRiskParityMode(observation.protocol),
                  ...(enforceTargetWeightCap ? { enforceTargetWeightCap: true } : {}),
                }
              : {}),
          }),
          equityShortEntries: protectedEntryShortEligibility(target),
        }
      }).pipe(Result.flatMap(canonicalHashV1Result))
      const actualShortTerms = canonicalHashV1Result({
        maximumSellQuantityAtoms: plannerInput.executionTerms.maximumSellQuantityAtoms,
        equityShortEntries: plannerInput.executionTerms.equityShortEntries ?? {},
      })
      if (
        Result.isFailure(expectedShortTerms) ||
        Result.isFailure(actualShortTerms) ||
        expectedShortTerms.success !== actualShortTerms.success
      )
        issues.push({
          path: ['plannerInput', 'executionTerms'],
          issue: 'short sale quantities and borrow evidence must reproduce the native entry target',
        })
    }
    // The target schema has already verified the complete observation. Its selected symbols use
    // the final quote in canonical source order, so pricing needs no second full-history replay.
    if (target.selectedSymbols.length > 0) {
      const selectedSymbolSet = new Set(target.selectedSymbols)
      const hasVerifiedTarget = verifiedJevEntryTargetHash(target) !== undefined
      const candidateQuoteRows = hasVerifiedTarget
        ? observation.rows.quotes.filter(
            (row) =>
              typeof row === 'object' &&
              row !== null &&
              'symbol' in row &&
              typeof (row as { symbol?: unknown }).symbol === 'string' &&
              selectedSymbolSet.has((row as { symbol: string }).symbol),
          )
        : observation.rows.quotes
      const latestQuotesBySymbol = decodeIntradayQuoteRows(candidateQuoteRows).pipe(
        Result.flatMap((rows) => Result.all(rows.map(normalizeQuote))),
        Result.map((quotes) => {
          const latest = new Map<string, (typeof quotes)[number]>()
          for (const quote of quotes) {
            if (!selectedSymbolSet.has(quote.symbol)) continue
            const previous = latest.get(quote.symbol)
            if (previous === undefined || compareRecords(previous, quote) <= 0) {
              latest.set(quote.symbol, quote)
            }
          }
          return latest
        }),
      )
      for (const symbol of target.selectedSymbols) {
        const originalAsk = Result.gen(function* () {
          const quote = (yield* latestQuotesBySymbol).get(symbol)
          if (quote === undefined)
            return yield* Result.fail(
              new JevContractError({ message: 'Selected entry lacks its original verified quote' }),
            )
          return yield* priceNumberToMicros(quote.askPrice, 'ask', 'UP')
        })
        const pricedAsk = plannerInput.referencePrices.askPriceMicros[symbol]
        if (
          Result.isFailure(originalAsk) ||
          pricedAsk === undefined ||
          (instrumentMarket(symbol) === MarketKind.Crypto &&
            BigInt(pricedAsk) > jevMaximumEntryAskMicros(observation.protocol, symbol, originalAsk.success))
        )
          issues.push({
            path: ['plannerInput', 'referencePrices'],
            issue: 'entry pricing exceeds the inference-bound cost ceiling',
          })
      }
    }
  }
  if (
    target.selectedSymbols.some(
      (symbol) =>
        (document.entryLimitSlippageBps ?? 0) >
        (isIntradayAlphaTarget(target)
          ? target.policy.entryLimitSlippageBps
          : jevEntryPriceAllowances(observation.protocol, symbol).limitSlippageBps),
    )
  )
    issues.push({
      path: ['entryLimitSlippageBps'],
      issue: 'entry limit allowance exceeds the inference-bound cost ceiling',
    })
  const source = document.bindings.decisionMarketData ?? document.bindings.executionMarketData
  const pricing = document.bindings.executionMarketData
  // The target schema has reproduced the observation. Bind its manifest here and verify any retained duplicate
  // rows without reconstructing or copying the same complete source again.
  const sourceManifest = isSnapshotExecutionMarketDataBinding(source)
    ? (({ schemaVersion: _, snapshotSchemaVersion, ...material }) => ({
        ...material,
        schemaVersion: snapshotSchemaVersion,
      }))(source)
    : undefined
  const equal = canonicalJsonEqualV1
  if (
    !(expectedJevProtocol !== undefined
      ? target.schemaVersion === 'bayn.jev-entry-target.v7' &&
        recordedJevProtocolIdentityMatches(
          observation.protocol,
          document.bindings.strategyProtocolHash,
          expectedJevProtocol,
        )
      : target.schemaVersion === 'bayn.repeated-momentum-target.v1'
        ? momentumProtocolIdentityMatches(target.policy, document.bindings.strategyProtocolHash)
        : isIntradayAlphaTarget(target)
          ? intradayAlphaProtocolIdentityMatches(target.policy, document.bindings.strategyProtocolHash)
          : target.schemaVersion === 'bayn.entry-ablation-target.v1'
            ? ablationProtocolIdentityMatches(target.policy, document.bindings.strategyProtocolHash)
            : recordedJevProtocolIdentityMatches(observation.protocol, document.bindings.strategyProtocolHash)) ||
    observation.cycleId !== document.bindings.cycleId ||
    observation.authorityGenerationHash !== document.bindings.authorityGenerationHash ||
    observation.portfolio.brokerState.account.accountId !== document.bindings.accountId ||
    observation.portfolio.purpose !== 'ENTRY' ||
    observation.observedAt > target.decidedAt ||
    target.decidedAt > document.createdAt ||
    Date.parse(document.createdAt) >= protectedEntryExpiresAtMs(target)
  )
    issues.push({
      path: ['strategyDecision', 'evidence'],
      issue:
        'Jev entry must bind this cycle, account, generation, source-controlled protocol and unexpired complete inference batch',
    })
  if (
    sourceManifest === undefined ||
    !equal(sourceManifest, observation.manifest) ||
    (document.decisionMarketDataRows !== undefined && !equal(document.decisionMarketDataRows, observation.rows)) ||
    source?.snapshotId !== document.bindings.snapshotId ||
    source.contentHash !== document.bindings.snapshotContentHash ||
    source.observedAt !== document.bindings.snapshotFinalizedAt
  )
    issues.push({
      path: ['decisionMarketDataRows'],
      issue: 'Jev source rows and snapshot must exactly match the recorded observation',
    })
  const validEntryBook =
    plannerInput.executionTerms.executionPurpose === 'disjoint-entry'
      ? (isIntradayAlphaTarget(target) ||
          (target.schemaVersion === 'bayn.jev-entry-target.v7' && observation.protocol.maximumPositions > 1)) &&
        observation.portfolio.purpose === JevPurpose.Entry &&
        observation.portfolio.concurrentDisjointPositions === true &&
        Result.isSuccess(
          decodeJevPortfolio({
            purpose: JevPurpose.Entry,
            concurrentDisjointPositions: true,
            brokerState: plannerInput.brokerState,
          }),
        )
      : plannerInput.brokerState.positions.every((position) => BigInt(position.quantityAtoms) === 0n)
  if (
    !validEntryBook ||
    plannerInput.brokerState.reconciliation.reconciledAt <
      observation.portfolio.brokerState.reconciliation.reconciledAt ||
    !equal(plannerInput.targetWeights, jevPlanningTargetWeights(target)) ||
    document.targetPlan.intentTargets.some((intent) => {
      const plan = target.exitPolicy.plans[intent.symbol]
      return plan === undefined || intent.side !== (isShortExitPlan(plan) ? OrderSide.Sell : OrderSide.Buy)
    })
  )
    issues.push({
      path: ['plannerInput'],
      issue: 'Jev entry requires fresh flat or authorized disjoint reconciliation and the exact strategy weights',
    })
  if (
    !isSnapshotExecutionMarketDataBinding(source) ||
    !isSnapshotExecutionMarketDataBinding(pricing) ||
    !sameIntradaySource(source, pricing) ||
    document.executionSession === undefined ||
    !sameMarketHours(source.calendar, document.executionSession.calendar) ||
    !sameMarketHours(pricing.calendar, source.calendar) ||
    source.sessionDate !== target.sessionDate ||
    pricing.sessionDate !== target.sessionDate ||
    target.sessionDate !== document.executionSession.executionSession.date ||
    pricing.observedAt > document.createdAt ||
    (document.bindings.decisionMarketData === undefined
      ? document.targetPlan.intentTargets.length > 0
      : pricing.purpose !== IntradaySnapshotPurpose.EntryPricing || pricing.observedAt < target.decidedAt)
  )
    issues.push({
      path: ['bindings'],
      issue: 'Jev execution requires fresh quote pricing from the same verified market source and session',
    })
  issues.push(...streamingPricingEvidenceIssues(document, pricingSnapshot))
  return issues
}

const entryQuoteAgeLimit = (document: ExecutionDecisionValidationMaterial, eventAt: string, limit: number) =>
  isProtectedEntryTarget(document.strategyDecision)
    ? jevEntryQuoteMaximumAgeMs(document.strategyDecision, eventAt, limit)
    : limit

const jevExitEvidenceIssues = (
  document: ExecutionDecisionValidationMaterial,
  expectedJevProtocol?: JevProtocol,
): readonly Schema.FilterIssue[] => {
  const target = document.strategyDecision
  if (target?.schemaVersion !== 'bayn.jev-exit-target.v5') return []
  const evidence = target.evidence
  const input = executionDecisionPlannerInput(document)
  const exitSymbol = target.symbols[0]
  const position =
    exitSymbol === undefined
      ? undefined
      : evidence.portfolio.brokerState.positions.find(
          ({ symbol, quantityAtoms }) => symbol === exitSymbol && BigInt(quantityAtoms) !== 0n,
        )
  const priorPositionsBySymbol = new Map(
    evidence.portfolio.brokerState.positions
      .filter(({ quantityAtoms }) => BigInt(quantityAtoms) !== 0n)
      .map((held) => [held.symbol, held] as const),
  )
  if (
    input === undefined ||
    position === undefined ||
    evidence.portfolio.purpose !== 'MANAGE' ||
    !(expectedJevProtocol !== undefined
      ? recordedJevProtocolIdentityMatches(
          evidence.protocol,
          document.bindings.strategyProtocolHash,
          expectedJevProtocol,
        )
      : recordedJevProtocolIdentityMatches(evidence.protocol, document.bindings.strategyProtocolHash) ||
        ablationProtocolIdentityMatches(
          makeEntryAblationPolicy(evidence.protocol),
          document.bindings.strategyProtocolHash,
        ) ||
        momentumProtocolIdentityMatches(
          makeRepeatedMomentumPolicy(evidence.protocol),
          document.bindings.strategyProtocolHash,
        ) ||
        intradayAlphaProtocolIdentityMatches(
          makeIntradayAlphaPolicy(evidence.protocol),
          document.bindings.strategyProtocolHash,
        ) ||
        intradayAlphaProtocolIdentityMatches(
          makePureEtfPolicy(evidence.protocol),
          document.bindings.strategyProtocolHash,
        )) ||
    target.cycleId !== document.bindings.cycleId ||
    target.sessionDate !== document.executionSession?.executionSession.date ||
    evidence.portfolio.brokerState.account.accountId !== document.bindings.accountId ||
    document.createdAt < target.observedAt ||
    (document.replanGenerationHash === undefined && document.createdAt >= target.commitDeadlineAt) ||
    input.brokerState.reconciliation.reconciledAt < evidence.portfolio.brokerState.reconciliation.reconciledAt ||
    input.brokerState.positions.some((held) => {
      if (BigInt(held.quantityAtoms) === 0n) return false
      const prior = priorPositionsBySymbol.get(held.symbol)
      return (
        prior === undefined ||
        BigInt(held.quantityAtoms) < 0n !== BigInt(prior.quantityAtoms) < 0n ||
        absoluteMicros(BigInt(held.quantityAtoms)) > absoluteMicros(BigInt(prior.quantityAtoms))
      )
    }) ||
    Object.values(input.targetWeights).some((weight) => weight !== 0) ||
    document.targetPlan.intentTargets.some(
      (intent) =>
        intent.side !== (BigInt(position.quantityAtoms) < 0n ? OrderSide.Buy : OrderSide.Sell) ||
        intent.symbol !== position.symbol,
    )
  )
    return [
      {
        path: ['strategyDecision', 'evidence'],
        issue:
          'Jev exit must bind this account, native protocol, cycle, session and decreasing held position; its initial close must commit before evidence expiry',
      },
    ]
  return []
}

const executionMaterialIssues = (
  document: ExecutionDecisionValidationMaterial,
  expectedJevProtocol?: JevProtocol,
): readonly Schema.FilterIssue[] => {
  const issues: Schema.FilterIssue[] = []
  const planned = document.targetPlan.status === TargetPlanStatus.Planned
  const intradayStrategy = ['intraday-momentum', 'jev'].includes(document.bindings.strategyName)
  const requiresDurableRiskFacts = intradayStrategy && planned
  const riskContext = document.bindings.riskContext
  if (requiresDurableRiskFacts && riskContext === undefined) {
    issues.push({
      path: ['bindings', 'riskContext'],
      issue: 'intraday execution requires externally verifiable authority and risk-context bindings',
    })
  } else if (
    riskContext !== undefined &&
    riskContext.authority.generationHash !== document.bindings.authorityGenerationHash
  ) {
    issues.push({
      path: ['bindings', 'riskContext', 'authority', 'generationHash'],
      issue: 'must match the execution authority generation',
    })
  }
  if (document.expiresAt !== document.submissionCutoffAt) {
    issues.push({ path: ['expiresAt'], issue: 'must equal the immutable cycle submission cutoff' })
  }
  if (document.riskPolicy !== undefined) {
    const riskPolicyHash = canonicalHashV1Result(document.riskPolicy)
    if (Result.isFailure(riskPolicyHash) || riskPolicyHash.success !== document.bindings.policyHash) {
      issues.push({ path: ['riskPolicy'], issue: 'must match the exact policy hash in the execution bindings' })
    }
  } else if (requiresDurableRiskFacts) {
    issues.push({ path: ['riskPolicy'], issue: 'intraday execution requires its complete durable risk policy' })
  }
  if (document.createdAt >= document.expiresAt) {
    issues.push({ path: ['createdAt'], issue: 'must precede execution authority expiry' })
  }
  const strategyDecision = document.strategyDecision
  if (strategyDecision !== undefined) {
    const knownStrategyHash = verifiedJevEntryTargetHash(strategyDecision)
    const strategyDecisionHash =
      knownStrategyHash !== undefined ? Result.succeed(knownStrategyHash) : canonicalHashV1Result(strategyDecision)
    if (
      Result.isFailure(strategyDecisionHash) ||
      strategyDecisionHash.success !== document.bindings.strategyDecisionHash
    ) {
      issues.push({
        path: ['strategyDecision'],
        issue: 'must match the exact strategy decision hash in the execution bindings',
      })
    }
  }
  const usesReconciledPositionMark =
    document.targetPlan.executionTerms?.priceReference === 'reconciled-broker-position-mark'
  const executionMarketData = document.bindings.executionMarketData
  const decisionMarketData = document.bindings.decisionMarketData ?? executionMarketData
  const reconciledPositionBinding =
    executionMarketData?.schemaVersion === reconciledPositionLiquidationBindingSchemaVersion
      ? executionMarketData
      : undefined
  const usesLiquidationMarketData = executionMarketData?.purpose === IntradaySnapshotPurpose.Liquidation
  const usesEntryPricingMarketData = executionMarketData?.purpose === IntradaySnapshotPurpose.EntryPricing
  const targetExecutionTerms = document.targetPlan.executionTerms
  const usesExtendedCloseLease =
    document.executionSession !== undefined &&
    document.submissionCutoffAt > document.executionSession.submissionCutoffAt
  if (
    document.executionSession !== undefined &&
    document.createdAt >= document.executionSession.executionSession.closeAt
  ) {
    const deadline = executionCloseRecoveryExpiry(document.executionSession.calendar, document.createdAt)
    if (deadline === null || document.expiresAt > deadline || !usesReconciledPositionMark)
      issues.push({
        path: ['expiresAt'],
        issue:
          'post-session recovery requires a bounded close lease within verified broker hours and fresh reconciled positions',
      })
  }
  const isClosePlan = isFlatExecutionTarget(strategyDecision) || usesExtendedCloseLease
  const shadowP2 = strategyDecision?.schemaVersion === 'bayn.jev-entry-target.v7' && isP2ShadowEntry(strategyDecision)
  if (
    shadowP2 !== (document.plannerInput?.entryRestriction === 'P2_SHADOW_ONLY') ||
    (shadowP2 &&
      (document.targetPlan.status === TargetPlanStatus.Planned || document.targetPlan.intentTargets.length !== 0))
  ) {
    issues.push({
      path: ['plannerInput', 'entryRestriction'],
      issue: 'P2 shadow decisions must retain the execution restriction and never emit intents',
    })
  }
  if (
    document.entryLimitSlippageBps !== undefined &&
    (isClosePlan ||
      !intradayStrategy ||
      document.riskPolicy === undefined ||
      document.entryLimitSlippageBps > document.riskPolicy.maxAdverseSlippageBps)
  ) {
    issues.push({
      path: ['entryLimitSlippageBps'],
      issue: 'entry limit allowance must stay within the bound intraday risk policy',
    })
  }
  if (
    document.closeLimitSlippageBps !== undefined &&
    (!isClosePlan ||
      !intradayStrategy ||
      targetExecutionTerms?.orderType !== OrderType.Limit ||
      !([TimeInForce.Day, TimeInForce.ImmediateOrCancel] as const).some(
        (duration) => duration === targetExecutionTerms.timeInForce,
      ) ||
      document.riskPolicy === undefined ||
      document.closeLimitSlippageBps > document.riskPolicy.maxAdverseSlippageBps)
  ) {
    issues.push({
      path: ['closeLimitSlippageBps'],
      issue: 'close limit allowance must bind a close-only limit plan within the intraday risk policy',
    })
  }
  const requiresLiquidationMarketData = targetExecutionTerms?.executionPurpose === 'forced-close'
  const intentTargetSymbols = document.targetPlan.intentTargets.map(({ symbol }) => symbol).toSorted()
  const plannedTargetSymbols = document.targetPlan.targets.map(({ symbol }) => symbol).toSorted()
  if (usesLiquidationMarketData !== requiresLiquidationMarketData) {
    issues.push({
      path: ['bindings', 'executionMarketData', 'purpose'],
      issue: 'liquidation market data must bind a close-only target plan and must not bind an entry plan',
    })
  }
  if (usesEntryPricingMarketData && (isClosePlan || !intradayStrategy)) {
    issues.push({
      path: ['bindings', 'executionMarketData', 'purpose'],
      issue: 'entry-pricing market data may bind only an intraday-momentum entry plan',
    })
  }
  if (usesReconciledPositionMark !== (reconciledPositionBinding !== undefined)) {
    issues.push({
      path: ['bindings', 'executionMarketData'],
      issue: 'reconciled broker-position execution terms require their exact liquidation binding and vice versa',
    })
  }
  if (
    executionMarketData !== undefined &&
    targetExecutionTerms !== undefined &&
    (executionMarketData.snapshotId !== targetExecutionTerms.snapshotId ||
      executionMarketData.contentHash !== targetExecutionTerms.snapshotContentHash)
  ) {
    issues.push({
      path: ['bindings', 'executionMarketData', 'snapshotId'],
      issue: 'must match the exact market-data snapshot persisted by the target plan',
    })
  }
  const simulatedBindings = [decisionMarketData, executionMarketData].filter(
    (binding) => binding?.schemaVersion === 'bayn.execution-market-data-binding.v4',
  )
  for (const binding of simulatedBindings) {
    if (
      document.bindings.accountId !== `replay-${binding.streaming.runId}` ||
      [decisionMarketData, executionMarketData].some(
        (other) =>
          other !== undefined &&
          (other.schemaVersion !== 'bayn.execution-market-data-binding.v4' ||
            other.streaming.runId !== binding.streaming.runId ||
            other.streaming.sourceManifestHash !== binding.streaming.sourceManifestHash ||
            other.streaming.regeneratedFeaturesRecordedAtMs !== binding.streaming.regeneratedFeaturesRecordedAtMs ||
            other.streaming.regeneratedTechnicalFeaturesRecordedAtMs !==
              binding.streaming.regeneratedTechnicalFeaturesRecordedAtMs ||
            !Schema.toEquivalence(MarketSourcesSchema)(
              other.streaming.marketSources,
              binding.streaming.marketSources,
            ) ||
            other.streaming.deliveryModel.description !== binding.streaming.deliveryModel.description),
      )
    )
      issues.push({
        path: ['bindings'],
        issue: 'simulated input cuts require one source manifest, replay run, and its synthetic account',
      })
  }
  if (
    document.plannerInput?.entrySizingControl !== undefined &&
    (isClosePlan ||
      document.bindings.strategyName !== 'jev' ||
      strategyDecision?.schemaVersion !== 'bayn.jev-entry-target.v7' ||
      decisionMarketData?.schemaVersion !== 'bayn.execution-market-data-binding.v4' ||
      executionMarketData?.schemaVersion !== 'bayn.execution-market-data-binding.v4' ||
      document.bindings.accountId !== `replay-${executionMarketData.streaming.runId}`)
  ) {
    issues.push({
      path: ['plannerInput', 'entrySizingControl'],
      issue: 'replay entry sizing control may bind only simulated replay Jev entry decisions',
    })
  }
  if (
    document.plannerInput?.freshAnchorControl !== undefined ||
    document.plannerInput?.freshAnchorEvaluation !== undefined
  ) {
    if (
      document.plannerInput.freshAnchorControl === undefined ||
      document.plannerInput.entrySizingControl !== undefined ||
      isClosePlan ||
      document.bindings.strategyName !== 'jev' ||
      strategyDecision?.schemaVersion !== 'bayn.jev-entry-target.v7' ||
      decisionMarketData?.schemaVersion !== 'bayn.execution-market-data-binding.v4' ||
      executionMarketData?.schemaVersion !== 'bayn.execution-market-data-binding.v4' ||
      document.bindings.accountId !== `replay-${executionMarketData.streaming.runId}`
    ) {
      issues.push({
        path: ['plannerInput', 'freshAnchorControl'],
        issue:
          'replay fresh-anchor control may bind only simulated replay Jev entry decisions without entrySizingControl',
      })
    } else if (strategyDecision.selectedSymbols.length === 0) {
      if (document.plannerInput.freshAnchorEvaluation !== undefined) {
        issues.push({
          path: ['plannerInput', 'freshAnchorEvaluation'],
          issue: 'fresh-anchor evaluation must be absent when no symbol is selected',
        })
      }
    } else {
      const evaluation = document.plannerInput.freshAnchorEvaluation
      const definingBar = extractJevEntryDefiningBar(strategyDecision)
      if (
        evaluation === undefined ||
        Result.isFailure(definingBar) ||
        evaluation.selectionAt !== strategyDecision.decidedAt ||
        !canonicalJsonEqualV1(definingBar.success, evaluation.definingBar) ||
        (evaluation.stopWitness !== null && evaluation.stopWitness.accountId !== document.bindings.accountId)
      ) {
        issues.push({
          path: ['plannerInput', 'freshAnchorEvaluation'],
          issue:
            'fresh-anchor evaluation must bind the exact Jev entry selection time, defining invalidation bar and account',
        })
      }
    }
  }
  if (document.bindings.strategyName === 'jev' && !isClosePlan)
    issues.push(...jevEntryEvidenceIssues(document, expectedJevProtocol))
  issues.push(...jevExitEvidenceIssues(document, expectedJevProtocol))
  if (document.bindings.strategyName === 'intraday-momentum' && !isClosePlan) {
    if (document.plannerInput === undefined) {
      issues.push({
        path: ['plannerInput'],
        issue: 'intraday-momentum entry requires persisted target-planner evidence',
      })
    }
    if (strategyDecision?.schemaVersion !== 'bayn.intraday-momentum.target.v3') {
      issues.push({
        path: ['strategyDecision'],
        issue: 'intraday-momentum entry requires its complete persisted selected-signal evidence',
      })
    } else {
      issues.push(...intradayMomentumAllocationIssues(document.targetPlan, strategyDecision))
    }
    if (
      !isSnapshotExecutionMarketDataBinding(executionMarketData) ||
      !isSnapshotExecutionMarketDataBinding(decisionMarketData)
    ) {
      issues.push({
        path: ['bindings', 'executionMarketData', 'schemaVersion'],
        issue: 'intraday-momentum entry requires verified decision and execution snapshot bindings',
      })
    } else {
      issues.push(...intradayMomentumSnapshotEvidenceIssues(document, decisionMarketData))
      issues.push(...streamingPricingEvidenceIssues(document))
      if (
        !executionBindingMatchesIntradayMomentumProtocol(decisionMarketData) ||
        !executionBindingMatchesIntradayMomentumProtocol(executionMarketData)
      ) {
        issues.push({
          path: ['bindings', 'executionMarketData'],
          issue: 'intraday-momentum entry must bind the source-controlled market-data protocol',
        })
      }
      const executionSession = document.executionSession
      if (
        executionSession === undefined ||
        decisionMarketData.sessionDate !== executionSession.executionSession.date ||
        !sameMarketHours(decisionMarketData.calendar, executionSession.calendar) ||
        executionMarketData.sessionDate !== executionSession.executionSession.date ||
        !sameMarketHours(executionMarketData.calendar, executionSession.calendar)
      ) {
        issues.push({
          path: ['bindings', 'executionMarketData', 'calendar'],
          issue: 'intraday-momentum decision and execution market-data calendars must match the execution session',
        })
      }
      const selectedCalendarSession = isContinuousMarket(decisionMarketData.calendar)
        ? undefined
        : exchangeSessions(decisionMarketData.calendar).find(({ date }) => date === decisionMarketData.sessionDate)
      const executionCalendar =
        selectedCalendarSession === undefined
          ? undefined
          : makeExecutionCalendarObservation({
              schemaVersion: decisionMarketData.calendar.schemaVersion,
              source: decisionMarketData.calendar.source,
              ...selectedCalendarSession,
            })
      if (
        strategyDecision?.schemaVersion === 'bayn.intraday-momentum.target.v3' &&
        (strategyDecision.snapshotId !== decisionMarketData.snapshotId ||
          strategyDecision.sessionDate !== decisionMarketData.sessionDate ||
          strategyDecision.observedAt !== decisionMarketData.observedAt ||
          executionCalendar === undefined ||
          Result.isFailure(executionCalendar) ||
          strategyDecision.calendarHash !== executionCalendar.success.executionCalendarHash)
      ) {
        issues.push({
          path: ['strategyDecision'],
          issue: 'intraday-momentum strategy decision must match its exact market-data snapshot and session',
        })
      }
      const decisionAt = Date.parse(document.createdAt)
      const minuteMs = 60_000
      const expectedRangeEndAt = utcInstantFromEpochMillis(
        Math.floor((decisionAt - defaultIntradayMomentumProtocolDocument.decisionDelaySeconds * 1_000) / minuteMs) *
          minuteMs,
      )
      const expectedRangeStartAt = utcInstantFromEpochMillis(
        Date.parse(expectedRangeEndAt) - defaultIntradayMomentumProtocolDocument.lookbackMinutes * minuteMs,
      )
      if (decisionMarketData.observedAt !== document.createdAt) {
        issues.push({
          path: ['bindings', 'decisionMarketData', 'observedAt'],
          issue: 'intraday-momentum entry observation must equal the decision instant',
        })
      }
      if (
        decisionMarketData.rangeStartAt !== expectedRangeStartAt ||
        decisionMarketData.rangeEndAt !== expectedRangeEndAt
      ) {
        issues.push({
          path: ['bindings', 'decisionMarketData', 'rangeEndAt'],
          issue: 'intraday-momentum entry must bind the exact rolling window at the decision instant',
        })
      }
      if (decisionMarketData.purpose !== undefined) {
        issues.push({
          path: ['bindings', 'decisionMarketData', 'purpose'],
          issue: 'intraday-momentum entry decision evidence must include bars and trades',
        })
      }
      if (
        decisionMarketData.snapshotId !== document.bindings.snapshotId ||
        decisionMarketData.contentHash !== document.bindings.snapshotContentHash
      ) {
        issues.push({
          path: ['bindings', 'decisionMarketData', 'snapshotId'],
          issue: 'intraday-momentum decision evidence must match the outer decision snapshot identity and content hash',
        })
      }
      if (document.bindings.decisionMarketData === undefined) {
        const expectedDecisionSymbols = intradayMomentumSnapshotSymbols(defaultIntradayMomentumProtocolDocument)
        if (intentTargetSymbols.length > 0 || !sameStrings(executionMarketData.symbols, expectedDecisionSymbols)) {
          issues.push({
            path: ['bindings', 'executionMarketData', 'symbols'],
            issue: 'a sole intraday entry binding must cover the exact decision symbols and have no execution targets',
          })
        }
      } else {
        if (executionMarketData.purpose !== IntradaySnapshotPurpose.EntryPricing) {
          issues.push({
            path: ['bindings', 'executionMarketData', 'purpose'],
            issue: 'dedicated intraday execution pricing must be explicitly quote-only',
          })
        }
        if (!sameIntradaySource(decisionMarketData, executionMarketData)) {
          issues.push({
            path: ['bindings', 'executionMarketData', 'universe'],
            issue: 'intraday decision and execution pricing evidence must share one immutable source universe',
          })
        }
        const reusesDecisionSymbols = sameStrings(executionMarketData.symbols, decisionMarketData.symbols)
        const bindsPlannedSymbols = sameStrings(executionMarketData.symbols, plannedTargetSymbols)
        if (intentTargetSymbols.length > 0 && !reusesDecisionSymbols && !bindsPlannedSymbols) {
          issues.push({
            path: ['bindings', 'executionMarketData', 'symbols'],
            issue: 'intraday execution pricing must bind either the decision universe or every persisted target symbol',
          })
        }
      }
    }
  }
  if (
    isSnapshotExecutionMarketDataBinding(executionMarketData) &&
    executionMarketData.purpose === 'LIQUIDATION' &&
    targetExecutionTerms?.priceReference === 'verified-adverse-quote-boundary'
  ) {
    issues.push(...quoteBoundLiquidationSnapshotIssues(document, executionMarketData))
  }
  issues.push(...targetPlannerEvidenceIssues(document))
  if (usesLiquidationMarketData && executionMarketData !== undefined) {
    const bindsTargetSymbols =
      executionMarketData.symbols.length === intentTargetSymbols.length &&
      executionMarketData.symbols.every((symbol, index) => symbol === intentTargetSymbols[index])
    if (!bindsTargetSymbols) {
      issues.push({
        path: ['bindings', 'executionMarketData', 'symbols'],
        issue: 'liquidation market-data symbols must exactly match the ordered close targets',
      })
    }
  }
  if (reconciledPositionBinding !== undefined) {
    if (
      reconciledPositionBinding.reconciliationId !== document.bindings.reconciliationId ||
      reconciledPositionBinding.reconciliationHash !== document.bindings.reconciliationHash
    ) {
      issues.push({
        path: ['bindings', 'executionMarketData', 'reconciliationId'],
        issue: 'must match the outer decision reconciliation identity and content hash',
      })
    }
    const targets = document.targetPlan.targets
    const bindsTargetPositions =
      reconciledPositionBinding.positions.length === targets.length &&
      reconciledPositionBinding.positions.every((position, index) => {
        const target = targets[index]
        const normalizedMarketPrice = quantizeInstrumentPriceMicros(
          position.symbol,
          BigInt(position.marketPriceMicros),
          BigInt(position.quantityAtoms) < 0n ? 'UP' : 'DOWN',
        ).toString()
        return (
          target !== undefined &&
          position.symbol === target.symbol &&
          position.quantityAtoms === target.currentQuantityAtoms &&
          normalizedMarketPrice === target.referencePriceMicros
        )
      })
    if (!bindsTargetPositions) {
      issues.push({
        path: ['bindings', 'executionMarketData', 'positions'],
        issue: 'must match the exact ordered symbols, quantities, and reference marks in the target plan',
      })
    }
  }
  const targets = document.targetPlan.intentTargets
  const riskBlocked = document.riskBlock !== undefined
  const riskCount = document.deltaRisk.length
  const plannerInput = executionDecisionPlannerInput(document)
  const proposedPositionSequence =
    plannerInput === undefined ? undefined : reconstructProposedPositionSequence(plannerInput, document.targetPlan)
  if (requiresDurableRiskFacts && proposedPositionSequence === undefined) {
    issues.push({
      path: ['deltaRisk', 'facts', 'proposedPositions'],
      issue: 'must be reconstructable from the exact target-planning broker state and ordered target deltas',
    })
  }
  if (
    document.orderedIntentIds.length !== riskCount ||
    (planned && !riskBlocked && riskCount !== targets.length) ||
    (planned && riskBlocked && (riskCount < 1 || riskCount > targets.length)) ||
    (!planned && riskCount !== 0)
  ) {
    issues.push({
      path: ['orderedIntentIds'],
      issue: 'must align with the exact executable plan or cumulative risk-block prefix',
    })
  }
  if (
    (planned && riskBlocked && document.dispatchable) ||
    (planned && !riskBlocked && !document.dispatchable) ||
    (!planned && (!document.dispatchable || riskBlocked))
  ) {
    issues.push({
      path: ['dispatchable'],
      issue: 'must be false only for a planned execution decision with exact blocked risk evidence',
    })
  }
  if (new Set(document.orderedIntentIds).size !== document.orderedIntentIds.length) {
    issues.push({ path: ['orderedIntentIds'], issue: 'must not contain duplicate intent identities' })
  }
  const floorResult = jevProfitTargetLimitFloors(
    document.strategyDecision?.schemaVersion === 'bayn.jev-exit-target.v5' ? document.strategyDecision : undefined,
    document.createdAt,
    document.targetPlan.targets,
  )
  if (Result.isFailure(floorResult))
    issues.push({ path: ['strategyDecision'], issue: 'profit limits require the exact entry-bound exit plan' })
  const profitFloors: Readonly<Record<string, bigint>> = {
    ...(Result.isSuccess(floorResult) ? floorResult.success : {}),
    ...protectedEntrySellPriceFloors(document.strategyDecision),
  }
  const ceilingResult = jevProfitTargetLimitCeilings(
    document.strategyDecision?.schemaVersion === 'bayn.jev-exit-target.v5' ? document.strategyDecision : undefined,
    document.createdAt,
    document.targetPlan.targets,
  )
  if (Result.isFailure(ceilingResult))
    issues.push({ path: ['strategyDecision'], issue: 'short profit covers require the exact entry-bound exit plan' })
  const buyCeilings = {
    ...protectedEntryBuyPriceCeilings(document.strategyDecision),
    ...(Result.isSuccess(ceilingResult) ? ceilingResult.success : {}),
  }
  for (const [index, target] of targets.entries()) {
    if (
      target.strategyName !== document.bindings.strategyName ||
      target.cycleId !== document.bindings.cycleId ||
      target.decisionHash !== document.bindings.strategyDecisionHash ||
      target.policyHash !== document.bindings.policyHash ||
      target.accountId !== document.bindings.accountId ||
      target.createdAt !== document.createdAt
    ) {
      issues.push({ path: ['targetPlan', 'intentTargets', index], issue: 'must match the execution decision bindings' })
    }
    const risk = document.deltaRisk[index]
    if (risk === undefined) continue
    const expectedProtection = entryBracketProtection(
      target.symbol,
      target.quantityAtoms,
      target.createdAt,
      isProtectedEntryTarget(document.strategyDecision)
        ? document.strategyDecision.exitPolicy.plans[target.symbol]
        : undefined,
    )
    if (JSON.stringify(risk.protection) !== JSON.stringify(expectedProtection))
      issues.push({
        path: ['deltaRisk', index, 'protection'],
        issue: 'must bind the strategy prices and supported entry protection',
      })
    const plan = {
      schemaVersion: intentPlanSchemaVersion,
      ...target,
      notionalLimitMicros: risk.notionalLimitMicros,
      limitPriceMicros: risk.limitPriceMicros,
      ...(risk.protection === undefined ? {} : { protection: risk.protection }),
      ...(document.replanGenerationHash === undefined ? {} : { replanGenerationHash: document.replanGenerationHash }),
    } as const
    const identity = executionIntentIdForDecodedPlan(plan, document.bindings.authorityGenerationHash)
    if (Result.isFailure(identity) || document.orderedIntentIds[index] !== identity.success) {
      issues.push({ path: ['orderedIntentIds', index], issue: 'must bind the exact ordered target content' })
    }
    if (risk.evaluation.input.intentId !== document.orderedIntentIds[index]) {
      issues.push({ path: ['deltaRisk', index], issue: 'must bind the corresponding ordered intent identity' })
    }
    // Rehydrate before evaluate() runs the full StateSchema checks and reproduces every approval hash.
    if (
      risk.facts?.state.orders === 'PLANNER' &&
      (!requiresDurableRiskFacts || !isProtectedEntryTarget(document.strategyDecision) || plannerInput === undefined)
    ) {
      issues.push({
        path: ['deltaRisk', index, 'facts', 'state', 'orders'],
        issue: 'requires the verified entry planner order history',
      })
      continue
    }
    const state = risk.facts === undefined ? undefined : executionRiskState(risk.facts.state, plannerInput)
    const facts = risk.facts === undefined || state === undefined ? undefined : { ...risk.facts, state }
    if (
      (plannerInput?.protectionClose !== undefined || facts?.state.protectionClose !== undefined) &&
      !canonicalJsonEqualV1(plannerInput?.protectionClose, facts?.state.protectionClose)
    ) {
      issues.push({
        path: ['deltaRisk', index, 'facts', 'state', 'protectionClose'],
        issue: 'must preserve the same protection release in planning and risk approval',
      })
    }
    if (
      facts !== undefined &&
      (isClosePlan
        ? facts.state.closeOnly !== true || facts.state.closeOnlyExpiresAt !== document.expiresAt
        : facts.state.closeOnly === true || facts.state.closeOnlyExpiresAt !== undefined)
    ) {
      issues.push({
        path: ['deltaRisk', index, 'facts', 'state', 'closeOnly'],
        issue: 'must bind non-close-only entry state or the exact close-only lease to the target-plan phase',
      })
    }
    if (requiresDurableRiskFacts) {
      const policy = document.riskPolicy
      const executionIntent = makeExecutionIntentFromDecodedPlan(plan, document.bindings.authorityGenerationHash)
      const expectedProposedPositions = proposedPositionSequence?.[index]
      const plannedTarget = document.targetPlan.targets.find(({ symbol }) => symbol === target.symbol)
      const minimumSellPriceMicros = profitFloors[target.symbol]
      const maximumBuyPriceMicros = buyCeilings[target.symbol]
      const pricing =
        plannedTarget === undefined
          ? undefined
          : deriveExecutionIntentPricing({
              symbol: target.symbol,
              side: target.side,
              orderType: target.orderType,
              timeInForce: target.timeInForce,
              quantityAtoms: BigInt(target.quantityAtoms),
              referencePriceMicros: BigInt(plannedTarget.referencePriceMicros),
              limitSlippageBps: BigInt(document.entryLimitSlippageBps ?? document.closeLimitSlippageBps ?? 0),
              ...(minimumSellPriceMicros === undefined ? {} : { minimumSellPriceMicros }),
              ...(maximumBuyPriceMicros === undefined ? {} : { maximumBuyPriceMicros }),
            })
      const expectedProposedPositionsHash =
        expectedProposedPositions === undefined ? undefined : canonicalHashV1Result(expectedProposedPositions)
      const recordedProposedPositionsHash =
        facts === undefined ? undefined : canonicalHashV1Result(facts.proposedPositions)
      const proposedPositionsMatch =
        expectedProposedPositionsHash !== undefined &&
        recordedProposedPositionsHash !== undefined &&
        Result.isSuccess(expectedProposedPositionsHash) &&
        Result.isSuccess(recordedProposedPositionsHash) &&
        expectedProposedPositionsHash.success === recordedProposedPositionsHash.success
      const reproduced =
        facts === undefined ||
        policy === undefined ||
        expectedProposedPositions === undefined ||
        Result.isFailure(executionIntent)
          ? undefined
          : evaluate({
              intent: executionIntent.success,
              state: facts.state,
              policy,
              proposedPositions: expectedProposedPositions,
            })
      const reproducedHash =
        reproduced === undefined || Result.isFailure(reproduced) ? undefined : canonicalHashV1Result(reproduced.success)
      const recordedHash = canonicalHashV1Result(risk.evaluation)
      if (
        facts === undefined ||
        policy === undefined ||
        riskContext === undefined ||
        pricing === undefined ||
        Result.isFailure(pricing) ||
        risk.notionalLimitMicros !== pricing.success.notionalLimitMicros.toString() ||
        risk.limitPriceMicros !== pricing.success.expectedExecutionPriceMicros.toString() ||
        facts.state.expectedExecutionPriceMicros !== pricing.success.expectedExecutionPriceMicros.toString() ||
        !proposedPositionsMatch ||
        Result.isFailure(executionIntent) ||
        reproduced === undefined ||
        Result.isFailure(reproduced) ||
        reproducedHash === undefined ||
        Result.isFailure(reproducedHash) ||
        Result.isFailure(recordedHash) ||
        reproducedHash.success !== recordedHash.success
      ) {
        issues.push({
          path: ['deltaRisk', index, 'facts'],
          issue: 'must reproduce the exact persisted risk gates, metrics, decision, and input hashes',
        })
      } else {
        const brokerStateHash = reconciledStateHash({
          account: facts.state.account,
          positions: facts.state.positions,
          positionsObservedAt: facts.state.positionsObservedAt,
          orders: facts.state.orders,
          ordersObservedAt: facts.state.ordersObservedAt,
          accountingHash: facts.state.accountingHash,
        })
        const expectedMarketDataHash = executionMarketData?.contentHash ?? document.bindings.snapshotContentHash
        const previousEvaluation = document.deltaRisk[index - 1]?.evaluation
        const expectedAuthorityHash = canonicalHashV1Result(riskContext.authority)
        const recordedAuthorityHash = canonicalHashV1Result(facts.state.authority)
        const expectedDailyTradedNotionalMicros =
          previousEvaluation?.metrics.dailyTradedNotionalMicros ?? riskContext.dailyTradedNotionalMicros
        if (
          Result.isFailure(brokerStateHash) ||
          brokerStateHash.success !== document.bindings.planningBrokerStateHash ||
          facts.state.reconciliation.reconciliationId !== document.bindings.reconciliationId ||
          facts.state.reconciliation.contentHash !== document.bindings.reconciliationHash ||
          facts.state.evaluatedAt !== document.createdAt ||
          Result.isFailure(expectedAuthorityHash) ||
          Result.isFailure(recordedAuthorityHash) ||
          expectedAuthorityHash.success !== recordedAuthorityHash.success ||
          facts.state.authorityObservedAt !== riskContext.authorityObservedAt ||
          facts.state.unknownMutationCount !== riskContext.unknownMutationCount ||
          facts.state.dailyTradedNotionalMicros !== expectedDailyTradedNotionalMicros ||
          facts.state.dayStartEquityMicros !== riskContext.dayStartEquityMicros ||
          facts.state.peakEquityMicros !== riskContext.peakEquityMicros ||
          facts.state.marketDataSymbol !== target.symbol ||
          (facts.state.entryQuote !== undefined &&
            (executionMarketData === undefined ||
              !('maximumQuoteAgeMs' in executionMarketData) ||
              facts.state.entryQuote.maximumAgeMs !==
                entryQuoteAgeLimit(document, facts.state.entryQuote.eventAt, executionMarketData.maximumQuoteAgeMs))) ||
          facts.state.marketDataHash !== expectedMarketDataHash ||
          facts.state.executionMarketDataHash !== executionMarketData?.contentHash ||
          facts.state.referencePriceMicros !==
            document.targetPlan.targets.find(({ symbol }) => symbol === target.symbol)?.referencePriceMicros ||
          (previousEvaluation !== undefined &&
            (facts.state.reservedBuyingPowerMicros !== previousEvaluation.metrics.aggregateBuyingPowerMicros ||
              facts.state.dailyTradedNotionalMicros !== previousEvaluation.metrics.dailyTradedNotionalMicros))
        ) {
          issues.push({
            path: ['deltaRisk', index, 'facts'],
            issue: 'must match the exact planner, authority, market-data, reconciliation, and cumulative risk facts',
          })
        }
      }
    }
    const expectedNotional =
      facts === undefined
        ? Result.succeed(BigInt(risk.notionalLimitMicros))
        : ceilDiv(BigInt(target.quantityAtoms) * BigInt(facts.state.expectedExecutionPriceMicros), quantityScale)
    if (Result.isFailure(expectedNotional)) {
      issues.push({
        path: ['deltaRisk', index],
        issue: 'execution risk notional must be representable at the broker price boundary',
      })
      continue
    }
    const notional = expectedNotional.success
    const previousRisk = document.deltaRisk[index - 1]
    const expectedAggregateBuyingPower =
      (previousRisk === undefined ? 0n : BigInt(previousRisk.evaluation.metrics.aggregateBuyingPowerMicros)) +
      (risk.protection?._tag === 'EquityShortBracket'
        ? (notional * 3n + 1n) / 2n
        : target.side === OrderSide.Buy
          ? notional
          : 0n)
    const expectedOutcome = riskBlocked && index === riskCount - 1 ? RiskOutcome.Blocked : RiskOutcome.Approved
    if (
      risk.evaluation.policyHash !== document.bindings.policyHash ||
      risk.evaluation.input.evaluatedAt !== document.createdAt ||
      risk.evaluation.decision.outcome !== expectedOutcome ||
      risk.evaluation.decision.decidedAt !== document.createdAt ||
      risk.evaluation.decision.expiresAt > document.expiresAt ||
      risk.evaluation.metrics.orderNotionalMicros !== notional.toString() ||
      BigInt(risk.evaluation.metrics.aggregateBuyingPowerMicros) !== expectedAggregateBuyingPower ||
      (previousRisk !== undefined &&
        BigInt(risk.evaluation.metrics.dailyTradedNotionalMicros) !==
          BigInt(previousRisk.evaluation.metrics.dailyTradedNotionalMicros) + notional)
    ) {
      issues.push({
        path: ['deltaRisk', index],
        issue: 'must contain complete cumulative execution risk evidence through the first blocked delta',
      })
    }
  }
  if (document.riskBlock !== undefined) {
    const blockedRisk = document.deltaRisk.at(-1)
    const blockedDecision = blockedRisk?.evaluation.decision
    const knownReasonCodes = Object.values(Reason)
    if (
      blockedDecision === undefined ||
      blockedDecision.outcome !== RiskOutcome.Blocked ||
      blockedDecision.intentId !== document.riskBlock.intentId ||
      blockedDecision.decisionId !== document.riskBlock.decisionId ||
      blockedDecision.reasonCodes.length !== document.riskBlock.reasonCodes.length ||
      blockedDecision.reasonCodes.some((reason, index) => reason !== document.riskBlock?.reasonCodes[index]) ||
      blockedDecision.reasonCodes.some((reason) => !knownReasonCodes.includes(reason as Reason)) ||
      blockedDecision.reasonCodes.some(isAuthorityNotGrantedReason)
    ) {
      issues.push({
        path: ['riskBlock'],
        issue: 'must bind the final blocked execution risk decision and its exact non-authority reasons',
      })
    }
  }
  return issues
}

const ExecutionDecisionDocumentBaseSchema = Schema.Struct({
  ...ExecutionDecisionMaterialSchema.fields,
  contentHash: Sha256Schema,
})

const ExecutionDecisionDocumentSemanticSchema = ExecutionDecisionDocumentBaseSchema.check(
  Schema.makeFilter((document) => executionMaterialIssues(document)),
)

export const ExecutionDecisionDocumentSchema = ExecutionDecisionDocumentSemanticSchema.check(
  Schema.makeFilter((document) => {
    const { contentHash, ...material } = document
    const expectedHash = canonicalHashV1Result(material)
    return Result.isFailure(expectedHash) || expectedHash.success !== contentHash
      ? [{ path: ['contentHash'], issue: 'must match the canonical execution decision material' }]
      : []
  }),
)
export type ExecutionDecisionDocument = typeof ExecutionDecisionDocumentSchema.Type

/** Retained operational evidence uses all original execution checks without entering current admission. */
export const RetainedJevExecutionDecisionDocumentSchema = Schema.Struct({
  ...ExecutionDecisionMaterialSchema.fields,
  strategyDecision: Schema.optionalKey(
    Schema.Union([
      RetainedJevEntryTargetSchema,
      RetainedJevAblationTargetSchema,
      RetainedJevMomentumTargetSchema,
      RetainedJevExitTargetSchema,
      FlatExecutionTargetSchema,
    ]),
  ),
  contentHash: Sha256Schema,
}).check(
  Schema.makeFilter((document) => executionMaterialIssues(document)),
  Schema.makeFilter((document) => {
    const { contentHash, ...material } = document
    const expected = canonicalHashV1Result(material)
    return document.bindings.strategyName === 'jev' &&
      [retainedJevProtocolV38Document, retainedJevProtocolV39Document].some(
        (protocol) =>
          recordedJevProtocolIdentityMatches(protocol, document.bindings.strategyProtocolHash) ||
          ablationProtocolIdentityMatches(makeEntryAblationPolicy(protocol), document.bindings.strategyProtocolHash) ||
          momentumProtocolIdentityMatches(makeRepeatedMomentumPolicy(protocol), document.bindings.strategyProtocolHash),
      ) &&
      Result.isSuccess(expected) &&
      expected.success === contentHash
      ? []
      : [
          {
            path: ['contentHash'],
            issue: 'retained Jev execution must preserve its exact protocol and canonical document identity',
          },
        ]
  }),
)
export type RetainedJevExecutionDecisionDocument = typeof RetainedJevExecutionDecisionDocumentSchema.Type
export type RecordedExecutionDecisionDocument = ExecutionDecisionDocument | RetainedJevExecutionDecisionDocument

export const decodeRetainedJevExecutionDecisionDocument = (input: unknown) =>
  Schema.decodeUnknownResult(RetainedJevExecutionDecisionDocumentSchema, strictParseOptions)(input)

export const CycleDecisionDocumentSchema = Schema.Union([
  ObserveShadowDecisionDocumentSchema,
  ExecutionDecisionDocumentSchema,
])
export type CycleDecisionDocument = typeof CycleDecisionDocumentSchema.Type

export const decisionSourceRows = (document: CycleDecisionDocument | RecordedExecutionDecisionDocument) =>
  'strategyDecision' in document && isProtectedEntryTarget(document.strategyDecision)
    ? document.strategyDecision.evidence.observation.rows
    : 'decisionMarketDataRows' in document
      ? document.decisionMarketDataRows
      : undefined

// The bundled constructor worker transfers a validated graph into this owner's heap.
// Other copies and stored JSON still require full validation; a claimed hash earns no reuse.
const verifiedCycleDocuments = new WeakMap<object, CycleDecisionDocument>()
export const retainVerifiedCycleDocument = <A extends CycleDecisionDocument>(owned: A): A => {
  const freeze = (value: unknown): void => {
    if (typeof value !== 'object' || value === null || isFrozenEvidence(value) || Object.isFrozen(value)) return
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index++) freeze(value[index])
    } else {
      const record = value as Record<string, unknown>
      const keys = Object.keys(record)
      for (let index = 0; index < keys.length; index++) freeze(record[keys[index]!])
    }
    Object.freeze(value)
  }
  freeze(owned)
  verifiedCycleDocuments.set(owned, owned)
  return owned
}

const detachCanonicalValue = (value: unknown): unknown => {
  if (typeof value === 'number') return Object.is(value, -0) ? 0 : value
  if (typeof value !== 'object' || value === null) return value
  if (isFrozenEvidence(value)) return value
  if (Array.isArray(value)) {
    return value.map(detachCanonicalValue)
  }
  const copy: Record<string, unknown> = {}
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]!
    copy[key] = detachCanonicalValue(record[key])
  }
  return copy
}

export const decodeCycleDecisionDocument = (input: unknown) => {
  const verified = typeof input === 'object' && input !== null ? verifiedCycleDocuments.get(input) : undefined
  return verified === undefined
    ? Result.map(Schema.decodeUnknownResult(CycleDecisionDocumentSchema, strictParseOptions)(input), (decoded) =>
        retainVerifiedCycleDocument(structuredClone(decoded)),
      )
    : Result.succeed(verified)
}

interface MakeShadowDecisionDocumentIssue {
  readonly operation: 'make'
  readonly reason: 'canonicalization' | 'contract'
}

interface DecodeShadowDecisionDocumentIssue {
  readonly operation: 'decode'
  readonly reason: 'contract'
}

type ShadowDecisionContractIssue = MakeShadowDecisionDocumentIssue | DecodeShadowDecisionDocumentIssue

interface ShadowDecisionContractFailureDetails {
  readonly message: string
  readonly cause?: unknown
}

export const ShadowDecisionContractFailure = Data.TaggedError('ShadowDecisionContractFailure')<
  ShadowDecisionContractIssue & ShadowDecisionContractFailureDetails
>
export type ShadowDecisionContractFailure = InstanceType<typeof ShadowDecisionContractFailure>

type ShadowDecisionContractReason<Operation extends ShadowDecisionContractIssue['operation']> = Extract<
  ShadowDecisionContractIssue,
  { readonly operation: Operation }
>['reason']

const makeDocumentFailure = (
  reason: ShadowDecisionContractReason<'make'>,
  message: string,
  cause?: unknown,
): ShadowDecisionContractFailure => new ShadowDecisionContractFailure({ operation: 'make', reason, message, cause })

const decodeDocumentFailure = (
  reason: ShadowDecisionContractReason<'decode'>,
  message: string,
  cause?: unknown,
): ShadowDecisionContractFailure => new ShadowDecisionContractFailure({ operation: 'decode', reason, message, cause })

const decodeDocumentResult = Schema.decodeUnknownResult(ObserveShadowDecisionDocumentSchema, strictParseOptions)
const decodeExecutionDocumentResult = Schema.decodeUnknownResult(ExecutionDecisionDocumentSchema, strictParseOptions)
const ExecutionDecisionMaterialValidatedSchema = ExecutionDecisionMaterialSchema.check(
  Schema.makeFilter((document) => executionMaterialIssues(document)),
)
const decodeExecutionDecisionMaterialValidated = Schema.decodeUnknownResult(
  ExecutionDecisionMaterialValidatedSchema,
  strictParseOptions,
)
const ExecutionDecisionMaterialWithVerifiedTargetSchema = Schema.Struct({
  ...ExecutionDecisionMaterialSchema.fields,
  strategyDecision: Schema.optionalKey(Schema.Unknown),
})
const decodeExecutionDecisionMaterialWithVerifiedTarget = Schema.decodeUnknownResult(
  ExecutionDecisionMaterialWithVerifiedTargetSchema,
  strictParseOptions,
)

export const makeObserveShadowDecisionDocument = (
  material: unknown,
): Result.Result<ObserveShadowDecisionDocument, ShadowDecisionContractFailure> => {
  if (typeof material !== 'object' || material === null || Array.isArray(material)) {
    return Result.fail(makeDocumentFailure('contract', 'shadow decision material must be an object'))
  }
  return Result.flatMap(
    Result.mapError(canonicalHashV1Result(material), (cause) =>
      makeDocumentFailure('canonicalization', 'shadow decision material is not canonicalizable', cause),
    ),
    (contentHash) =>
      Result.flatMap(
        Result.try({
          try: () => ({ ...material, contentHash }),
          catch: (cause) =>
            makeDocumentFailure('canonicalization', 'shadow decision material is not canonicalizable', cause),
        }),
        (candidate) =>
          Result.mapError(decodeDocumentResult(candidate), (cause) =>
            makeDocumentFailure('contract', 'shadow decision material failed its durable contract', cause),
          ),
      ),
  )
}

export const decodeObserveShadowDecisionDocument = (
  input: unknown,
): Result.Result<ObserveShadowDecisionDocument, ShadowDecisionContractFailure> =>
  Result.mapError(decodeDocumentResult(input), (cause) =>
    decodeDocumentFailure('contract', 'shadow decision document failed its durable contract', cause),
  )

export const makeExecutionDecisionDocument = (
  material: unknown,
): Result.Result<ExecutionDecisionDocument, ShadowDecisionContractFailure> => {
  if (typeof material !== 'object' || material === null || Array.isArray(material)) {
    return Result.fail(makeDocumentFailure('contract', 'execution decision material must be an object'))
  }
  return Result.flatMap(
    Result.mapError(canonicalHashV1Result(material), (cause) =>
      makeDocumentFailure('canonicalization', 'execution decision material is not canonicalizable', cause),
    ),
    (hash) => {
      const detached = detachCanonicalValue(material) as Record<string, unknown>
      const detachedTarget = detached['strategyDecision']
      if (detachedTarget !== undefined && verifiedJevEntryTargetHash(detachedTarget) !== undefined) {
        return Result.flatMap(
          Result.mapError(decodeExecutionDecisionMaterialWithVerifiedTarget(detached), (cause) =>
            makeDocumentFailure('contract', 'execution decision material failed its durable contract', cause),
          ),
          (decoded) => {
            const issues = executionMaterialIssues(decoded as ExecutionDecisionValidationMaterial)
            if (issues.length > 0) {
              return Result.fail(
                makeDocumentFailure('contract', 'execution decision material failed its durable contract', issues),
              )
            }
            return Result.succeed(
              retainVerifiedCycleDocument({ ...(decoded as ExecutionDecisionDocument), contentHash: hash }),
            )
          },
        )
      }
      return Result.map(
        Result.mapError(decodeExecutionDecisionMaterialValidated(detached), (cause) =>
          makeDocumentFailure('contract', 'execution decision material failed its durable contract', cause),
        ),
        (decoded) => retainVerifiedCycleDocument({ ...decoded, contentHash: hash }),
      )
    },
  )
}

export const decodeExecutionDecisionDocument = (
  input: unknown,
): Result.Result<ExecutionDecisionDocument, ShadowDecisionContractFailure> => {
  if (typeof input === 'object' && input !== null) {
    const verified = verifiedCycleDocuments.get(input)
    if (verified !== undefined && verified.mode === legacyExecutionAuthorityToken) return Result.succeed(verified)
  }
  return Result.mapError(decodeExecutionDocumentResult(input), (cause) =>
    decodeDocumentFailure('contract', 'execution decision document failed its durable contract', cause),
  )
}

/** Offline cross-build verifier: reproduce every native execution check against one preregistered Jev protocol. */
export const decodeRegisteredJevExecutionDecisionDocument = (
  input: unknown,
  expectedProtocol: JevProtocol,
): Result.Result<ExecutionDecisionDocument, ShadowDecisionContractFailure> =>
  Result.gen(function* () {
    const protocol = yield* Result.mapError(decodeChartJevProtocol(expectedProtocol), (cause) =>
      decodeDocumentFailure('contract', 'registered Jev protocol is invalid', cause),
    )
    const schema = ExecutionDecisionDocumentBaseSchema.check(
      Schema.makeFilter((document) => {
        const issues = [...executionMaterialIssues(document, protocol)]
        if (
          document.bindings.strategyName !== 'jev' ||
          !recordedJevProtocolIdentityMatches(protocol, document.bindings.strategyProtocolHash, protocol)
        ) {
          issues.push({
            path: ['bindings', 'strategyProtocolHash'],
            issue: 'must match the preregistered Jev protocol identity',
          })
        }
        const { contentHash, ...material } = document
        const expectedHash = canonicalHashV1Result(material)
        if (Result.isFailure(expectedHash) || expectedHash.success !== contentHash) {
          issues.push({ path: ['contentHash'], issue: 'must match the canonical execution decision material' })
        }
        return issues
      }),
    )
    return yield* Result.mapError(Schema.decodeUnknownResult(schema, strictParseOptions)(input), (cause) =>
      decodeDocumentFailure(
        'contract',
        'registered Jev execution decision document failed its durable contract',
        cause,
      ),
    )
  })
