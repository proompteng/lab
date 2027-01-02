import { Schema } from 'effect'

import { AuthorityStateSchema } from '../execution/contracts'
import { legacyExecutionAuthorityToken } from '../execution/legacy-wire'
import { ExecutionSessionBindingSchema } from '../execution-session'
import { Trailing5sTradeBucketSchema } from '../jev/trade-anchored-entry'
import { PolicySchema } from '../risk'
import {
  NonNegativeIntegerSchema,
  Sha256Schema,
  SignedMicrosSchema,
  StrictNonEmptyStringSchema,
  SymbolSchema,
  UnsignedMicrosSchema,
  UtcInstantSchema,
} from '../schemas'
import {
  RuntimeStrategyDecisionSchema,
  isProtectedEntryTarget,
  type RecordedRuntimeStrategyDecision,
} from '../strategy/runtime-decision'
import { TargetPlanResultSchema, TargetPlannerInputSchema, type TargetPlannerInput } from '../target-planner/index'
import { PersistedIntradaySnapshotRowsSchema, SnapshotExecutionMarketDataBindingSchema } from './market-data-binding'
import { RecordedDeltaRisk, ShadowDecisionBindingsSchema } from './observe-shadow'

export const executionCycleDecisionSchemaVersion = 'bayn.paper-cycle-decision.v2' as const

export const ExecutionDecisionBindingsSchema = Schema.Struct({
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

export const ExecutionRiskBlockSchema = Schema.Struct({
  intentId: Sha256Schema,
  decisionId: Sha256Schema,
  reasonCodes: Schema.Array(StrictNonEmptyStringSchema).check(Schema.isMinLength(1), Schema.isUnique()),
})

export const RecordedPlannerInputSchema = Schema.Struct({
  ...TargetPlannerInputSchema.fields,
  entryRestriction: Schema.optionalKey(Schema.Literal('P2_SHADOW_ONLY')),
  brokerState: Schema.optionalKey(TargetPlannerInputSchema.fields.brokerState),
  refreshedReconciliation: Schema.optionalKey(TargetPlannerInputSchema.fields.brokerState.fields.reconciliation),
})

// A compacted price cut retains only the last print. Null records an evaluated wide
// quote with no completed bucket. Earlier decisions have no execution-range evidence.
export const PersistedExecutionMarketDataRowsSchema = Schema.Struct({
  ...PersistedIntradaySnapshotRowsSchema.fields,
  trailing5sTradeBuckets: Schema.optionalKey(Schema.Record(SymbolSchema, Schema.NullOr(Trailing5sTradeBucketSchema))),
})
export type PersistedExecutionMarketDataRows = typeof PersistedExecutionMarketDataRowsSchema.Type

export const PersistedCloseCorroborationSnapshotSchema = Schema.Struct({
  binding: SnapshotExecutionMarketDataBindingSchema,
  rows: PersistedIntradaySnapshotRowsSchema,
})
export type PersistedCloseCorroborationSnapshot = typeof PersistedCloseCorroborationSnapshotSchema.Type

export const ExecutionDecisionMaterialSchema = Schema.Struct({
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
  executionMarketDataRows: Schema.optionalKey(PersistedExecutionMarketDataRowsSchema),
  /** Exact supplemental EntryPricing snapshot used to corroborate a v62 passive protection-release close. */
  closeCorroborationSnapshot: Schema.optionalKey(PersistedCloseCorroborationSnapshotSchema),
  /** Persist the exact risk policy so durable decoding can reproduce every gate and derived metric. */
  riskPolicy: Schema.optionalKey(PolicySchema),
  entryLimitSlippageBps: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 9_999 }))),
  entryLimitSlippageBpsBySymbol: Schema.optionalKey(
    Schema.Record(SymbolSchema, Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 9_999 }))),
  ),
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

export type ExecutionDecisionValidationMaterial = Omit<
  typeof ExecutionDecisionMaterialSchema.Type,
  'strategyDecision'
> & {
  readonly strategyDecision?: RecordedRuntimeStrategyDecision
}

export const executionDecisionLimitSlippageBpsForSymbol = (
  document: Pick<
    ExecutionDecisionValidationMaterial,
    'entryLimitSlippageBps' | 'entryLimitSlippageBpsBySymbol' | 'closeLimitSlippageBps'
  >,
  symbol: string,
): number =>
  document.entryLimitSlippageBpsBySymbol?.[symbol] ??
  document.entryLimitSlippageBps ??
  document.closeLimitSlippageBps ??
  0

export const strategyDecisionBrokerState = (source: RecordedRuntimeStrategyDecision | undefined) => {
  if (isProtectedEntryTarget(source)) return source.evidence.observation.portfolio.brokerState
  if (source?.schemaVersion === 'bayn.jev-exit-target.v5') return source.evidence.portfolio.brokerState
  return undefined
}

export const executionDecisionPlannerInput = (
  document: Pick<ExecutionDecisionValidationMaterial, 'plannerInput' | 'strategyDecision'>,
): (TargetPlannerInput & Pick<typeof RecordedPlannerInputSchema.Type, 'entryRestriction'>) | undefined => {
  const input = document.plannerInput
  if (input === undefined) return undefined
  const { brokerState, refreshedReconciliation, ...facts } = input
  if (brokerState !== undefined) return refreshedReconciliation === undefined ? { ...facts, brokerState } : undefined
  const observed = strategyDecisionBrokerState(document.strategyDecision)
  if (observed === undefined) return undefined
  return {
    ...facts,
    brokerState:
      refreshedReconciliation === undefined ? observed : { ...observed, reconciliation: refreshedReconciliation },
  }
}
