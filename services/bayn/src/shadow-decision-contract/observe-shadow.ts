import { Result, Schema } from 'effect'

import {
  NativeProtectionSchema,
  PositionSchema,
  PositiveMicrosSchema,
  RiskOutcome,
  intentPlanSchemaVersion,
} from '../execution/contracts'
import { intentIdForPlan } from '../execution/intents/domain'
import { legacyObserveAuthorityToken } from '../execution/legacy-wire'
import { canonicalHashV1Result } from '../hash'
import { EvaluationSchema, StateSchema, isAuthorityNotGrantedReason, type State } from '../risk'
import { Sha256Schema, StrictNonEmptyStringSchema, UtcInstantSchema } from '../schemas'
import { TargetPlanResultSchema, TargetPlanStatus, type TargetPlannerInput } from '../target-planner/index'
import { ExecutionMarketDataBindingSchema } from './market-data-binding'

export const observeShadowDecisionSchemaVersion = 'bayn.observe-shadow-decision.v2' as const

export const ShadowDecisionBindingsSchema = Schema.Struct({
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

export const RecordedState = Schema.Union([
  Schema.Struct({ ...StateSchema.fields, orders: Schema.Literal('PLANNER') }),
  StateSchema,
])
export const RecordedDeltaRisk = deltaRiskEvaluationSchema(RecordedState)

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
