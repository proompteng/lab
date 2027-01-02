import { Result, Schema } from 'effect'

import { MarketCalendarObservationSchema } from '../broker/alpaca/model'
import { compareCodePoint } from '../compare'
import { approvedExecutionRiskPolicyHashes } from '../execution/risk-policy'
import { canonicalHashV1Result, canonicalJsonEqualV1, sha256 } from '../hash'
import {
  InferenceRateCardSchema,
  inferenceRatesCoverWindow,
  prepareInferenceRateCard,
  priceInferenceUsage,
} from '../inference-costs'
import { BacktestInputV13Schema } from '../intraday-replay/backtest'
import { JevResearchPolicy } from '../jev/acceptance'
import { sourceJevProtocolDocument } from '../jev/protocol'
import { compareIntradayInstants } from '../market-data/intraday/time'
import { validateOperatingCostWindow } from '../operating-cost-window'
import { makeOperatingCostReport, OperatingCostEvidenceSchema, type OperatingCostReport } from '../operating-costs'
import { PolicySchema } from '../risk'
import {
  IsoDateSchema,
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  PositiveMicrosSchema,
  Sha256Schema,
  SignedMicrosSchema,
  StrictNonEmptyStringSchema,
  SymbolSchema,
  UnsignedMicrosSchema,
  UtcInstantSchema,
  UtcOrderTimestampSchema,
  strictParseOptions,
} from '../schemas'

const EvidenceTimestampSchema = Schema.Union([UtcInstantSchema, UtcOrderTimestampSchema])
import { qualificationCalendar } from './calendar'
import {
  conditionalBound,
  ConditionalStatisticalPlanSchema,
  ConditionalStatisticalSupportSchema,
  validateConditionalStatisticalPlan,
  type ConditionalStatisticalPlan,
} from './conditional-confidence'
import { CostAllocationPlanSchema, validateCostAllocationPlans, validateFrozenCostAllocations } from './cost-allocation'
import { costAttributionRule } from './cost-attribution'
import { markedRisk, netTradingPnl, SystemAssessmentError } from './economics'
import {
  classifyOpeningRangePosition,
  evaluateExitPolicyComparison,
  ExclusionDisposition,
  ExitEvaluationInputSchema,
  NoXenonProposalReason,
  OpeningRangeInputSchema,
  RollingSideSchema,
  RollingSlotAlternativeResultSchema,
  summarizeExclusionBreakdown,
  SymbolCheckRecordSchema,
  type ExitEvaluationReport,
} from './policy-comparison-experiments'
import {
  exactStrategyPolicyMaterial,
  makeResearchStrategyBinding,
  ResearchStrategyBindingSchema,
  ResearchStrategyEngine,
  researchStrategyEngineMatchesRole,
  researchStrategyInferenceModels,
  resolveExactResearchStrategyBinding,
  validateResearchStrategyBinding,
} from './strategy-binding'

const QUANTITY_ATOMS_PER_SHARE = 1_000_000_000n
const PICO_PER_MICRO = 1_000_000n

export const ComparisonArmIdSchema = Schema.Literals(['CONTROL', 'TREATMENT', 'RANK_ONLY'])
export type ComparisonArmId = typeof ComparisonArmIdSchema.Type

export const PolicyComparisonExperimentKindSchema = Schema.Literals([
  'SELECTION_ALTERNATIVE',
  'EVIDENCE_OPENING_RANGE',
  'EXIT_MANAGEMENT',
  'PLUMBING_IDENTICAL_ARM',
])
export type PolicyComparisonExperimentKind = typeof PolicyComparisonExperimentKindSchema.Type

export const PolicyComparisonScopeSchema = Schema.Literals(['SELECTION', 'EVIDENCE', 'EXIT', 'PLUMBING'])

export const PolicyMaterialHashesSchema = Schema.Struct({
  strategyHash: Sha256Schema,
  parametersHash: Sha256Schema,
  protocolHash: Sha256Schema,
  promptsHash: Sha256Schema,
  continuationAndExitsHash: Sha256Schema,
  executionModelHash: Sha256Schema,
})

export const ComparisonArmRegistrationSchema = Schema.Struct({
  armId: ComparisonArmIdSchema,
  role: Schema.Enum(JevResearchPolicy),
  strategyBinding: ResearchStrategyBindingSchema,
  policyMaterialHashes: PolicyMaterialHashesSchema,
  build: BacktestInputV13Schema.fields.build,
  frozenModel: StrictNonEmptyStringSchema,
  accountId: StrictNonEmptyStringSchema,
  accountBindingHash: Sha256Schema,
  authorityGenerationHash: Sha256Schema,
  riskPolicy: PolicySchema,
  riskPolicyHash: Sha256Schema,
  inferenceRateCard: InferenceRateCardSchema,
  costAllocationRuleHash: Sha256Schema,
  incumbentServingDigest: Schema.optionalKey(Sha256Schema),
})
export type ComparisonArmRegistration = typeof ComparisonArmRegistrationSchema.Type

export const ProspectiveQualificationWitnessSchema = Schema.Struct({
  incumbentStoreId: StrictNonEmptyStringSchema,
  candidateStoreId: StrictNonEmptyStringSchema,
  incumbentAccountId: StrictNonEmptyStringSchema,
  candidateAccountId: StrictNonEmptyStringSchema,
  incumbentWitnessHash: Sha256Schema,
  pairSealHash: Sha256Schema,
})

export const PolicyComparisonRegistrationSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-policy-comparison-registration.v1'),
  experimentKind: PolicyComparisonExperimentKindSchema,
  registeredAt: UtcInstantSchema,
  attemptIndex: PositiveIntegerSchema,
  registeredClaimCount: PositiveIntegerSchema,
  calendar: MarketCalendarObservationSchema,
  informationCutoffRule: Schema.Literal('DECISION_OBSERVED_AT_NO_LOOKAHEAD'),
  primaryOutcome: Schema.Literal('PAIRED_NET_PROFIT_PER_REGISTERED_SESSION_AFTER_COSTS'),
  treatment: Schema.Struct({
    singleFactorScope: PolicyComparisonScopeSchema,
    changedField: StrictNonEmptyStringSchema,
    controlValue: Schema.Json,
    treatmentValue: Schema.Json,
    description: StrictNonEmptyStringSchema,
  }),
  arms: Schema.Struct({
    control: ComparisonArmRegistrationSchema,
    treatment: ComparisonArmRegistrationSchema,
    rankOnly: Schema.optionalKey(ComparisonArmRegistrationSchema),
  }),
  costAllocationPlans: Schema.Array(CostAllocationPlanSchema),
  comparisonRule: Schema.Struct({
    maxPaidRequestsPerOpportunity: PositiveIntegerSchema,
    minimumUsefulNetImprovementPerSessionMicros: PositiveMicrosSchema,
    minimumUsefulSourceHash: Sha256Schema,
    stoppingRule: Schema.Struct({
      kind: Schema.Literal('FIXED_REGISTERED_CALENDAR_NO_INTERIM_STOP'),
      minimumRegisteredSessions: PositiveIntegerSchema,
      maximumBudgetMicros: PositiveMicrosSchema,
    }),
    statisticalPlan: Schema.Struct({
      ...ConditionalStatisticalPlanSchema.fields,
      supports: Schema.Array(
        Schema.Struct({ ...ConditionalStatisticalSupportSchema.fields, policy: ComparisonArmIdSchema }),
      ),
    }),
  }),
  prospectiveQualification: Schema.optionalKey(ProspectiveQualificationWitnessSchema),
})
export type PolicyComparisonRegistration = typeof PolicyComparisonRegistrationSchema.Type

const ScheduledWorkEvidenceSchema = Schema.Struct({
  workId: StrictNonEmptyStringSchema,
  completedOnTime: Schema.Boolean,
})

const AttemptEvidenceSchema = Schema.Struct({
  attemptId: StrictNonEmptyStringSchema,
  workId: StrictNonEmptyStringSchema,
  succeeded: Schema.Boolean,
})

const PlanEvidenceSchema = Schema.Struct({
  planId: StrictNonEmptyStringSchema,
  opportunityKey: StrictNonEmptyStringSchema,
  maxPaidRequestsPerOpportunity: Schema.optionalKey(PositiveIntegerSchema),
  symbolChecks: Schema.Array(SymbolCheckRecordSchema),
  slotSelection: Schema.optionalKey(RollingSlotAlternativeResultSchema),
  openingRange: Schema.optionalKey(OpeningRangeInputSchema),
})

const JudgmentReceiptArtifactSchema = Schema.Struct({
  armId: ComparisonArmIdSchema,
  protocolHash: Sha256Schema,
  requestHash: Sha256Schema,
  responseHash: Schema.optionalKey(Sha256Schema),
  opportunityKey: StrictNonEmptyStringSchema,
  judgmentId: StrictNonEmptyStringSchema,
})

export const verifyJudgmentReceiptArtifact = (input: {
  readonly receiptHash: string
  readonly artifacts: ReadonlyMap<string, Uint8Array>
  readonly expected: {
    readonly armId: ComparisonArmId
    readonly protocolHash: string
    readonly requestHash: string
    readonly responseHash?: string
    readonly opportunityKey: string
    readonly judgmentId: string
  }
}): Result.Result<
  | { readonly status: 'MISSING' }
  | { readonly status: 'VALID'; readonly receipt: typeof JudgmentReceiptArtifactSchema.Type },
  SystemAssessmentError
> =>
  Result.gen(function* () {
    const receiptBytes = input.artifacts.get(input.receiptHash)
    if (receiptBytes === undefined) {
      return { status: 'MISSING' as const }
    }
    if (sha256(receiptBytes) !== input.receiptHash) {
      return yield* fail(
        `Receipt artifact digest mismatch for judgment ${input.expected.judgmentId} in arm ${input.expected.armId}`,
      )
    }
    const receiptText = new TextDecoder().decode(receiptBytes)
    const receipt = yield* Schema.decodeUnknownResult(
      Schema.fromJsonString(JudgmentReceiptArtifactSchema),
      strictParseOptions,
    )(receiptText).pipe(
      Result.mapError(
        (cause) =>
          new SystemAssessmentError({
            message: `Invalid receipt artifact for judgment ${input.expected.judgmentId} in arm ${input.expected.armId}`,
            cause,
          }),
      ),
    )
    if (
      receipt.armId !== input.expected.armId ||
      receipt.protocolHash !== input.expected.protocolHash ||
      receipt.requestHash !== input.expected.requestHash ||
      receipt.responseHash !== input.expected.responseHash ||
      receipt.opportunityKey !== input.expected.opportunityKey ||
      receipt.judgmentId !== input.expected.judgmentId
    ) {
      return yield* fail(
        `Wrong-arm or mismatched receipt artifact payload for judgment ${input.expected.judgmentId} in arm ${input.expected.armId}`,
      )
    }
    return { status: 'VALID' as const, receipt }
  })

const JudgmentEvidenceSchema = Schema.Struct({
  judgmentId: StrictNonEmptyStringSchema,
  opportunityKey: StrictNonEmptyStringSchema,
  armId: ComparisonArmIdSchema,
  protocolHash: Sha256Schema,
  requestHash: Sha256Schema,
  responseHash: Schema.optionalKey(Sha256Schema),
  questionsHash: Sha256Schema,
  stateHash: Sha256Schema,
  imageReferences: Schema.Array(StrictNonEmptyStringSchema),
  decisionCutoffAt: UtcInstantSchema,
  evidenceCutoffAt: UtcInstantSchema,
  receiptArmId: Schema.NullOr(ComparisonArmIdSchema),
  receiptRequestHash: Schema.NullOr(Sha256Schema),
  receiptHash: Schema.NullOr(Sha256Schema),
  decisionOutcome: Schema.Literals(['ENTER_LONG', 'ENTER_SHORT', 'PASS', 'VETO', 'EXIT', 'HOLD']),
})

const DecisionEvidenceSchema = Schema.Struct({
  decisionId: StrictNonEmptyStringSchema,
  opportunityKey: StrictNonEmptyStringSchema,
  armId: ComparisonArmIdSchema,
  protocolHash: Sha256Schema,
  action: Schema.Literals(['TRADE', 'NO_TRADE', 'EXIT', 'HOLD']),
})

const OrderEvidenceSchema = Schema.Struct({
  brokerOrderId: StrictNonEmptyStringSchema,
  armId: ComparisonArmIdSchema,
  accountId: StrictNonEmptyStringSchema,
  symbol: SymbolSchema,
  side: RollingSideSchema,
  requestedQuantityAtoms: PositiveMicrosSchema,
  filledQuantityAtoms: UnsignedMicrosSchema,
  status: Schema.Literals(['FILLED', 'PARTIALLY_FILLED', 'REJECTED', 'CANCELED', 'EXPIRED']),
})

const ExecutionEvidenceSchema = Schema.Struct({
  brokerEventId: StrictNonEmptyStringSchema,
  brokerOrderId: StrictNonEmptyStringSchema,
  armId: ComparisonArmIdSchema,
  accountId: StrictNonEmptyStringSchema,
  symbol: SymbolSchema,
  side: RollingSideSchema,
  quantityAtoms: PositiveMicrosSchema,
  priceMicros: Schema.NullOr(PositiveMicrosSchema),
  referencePriceMicros: Schema.NullOr(PositiveMicrosSchema),
  executionFeeMicros: UnsignedMicrosSchema,
  feeVerified: Schema.Boolean,
  realizedPnlMicros: Schema.NullOr(SignedMicrosSchema),
  adverseExcursionMicros: Schema.optionalKey(UnsignedMicrosSchema),
  executedAt: EvidenceTimestampSchema,
})

export const DelayedFeeEvidenceSchema = Schema.Struct({
  feeEventId: StrictNonEmptyStringSchema,
  armId: ComparisonArmIdSchema,
  accountId: StrictNonEmptyStringSchema,
  amountMicros: UnsignedMicrosSchema,
  verified: Schema.Boolean,
  incurredAt: UtcInstantSchema,
})

const TransferEvidenceSchema = Schema.Struct({
  transferId: StrictNonEmptyStringSchema,
  armId: ComparisonArmIdSchema,
  accountId: StrictNonEmptyStringSchema,
  amountMicros: SignedMicrosSchema,
  kind: Schema.Literals(['EXTERNAL_FUNDING', 'PASSIVE_YIELD', 'FEE_SETTLEMENT']),
  occurredAt: UtcInstantSchema,
})

const MarkEvidenceSchema = Schema.Struct({
  markId: StrictNonEmptyStringSchema,
  at: EvidenceTimestampSchema,
  equityMicros: Schema.NullOr(SignedMicrosSchema),
  missingMark: Schema.optionalKey(Schema.Boolean),
})

const InferenceCallEvidenceSchema = Schema.Struct({
  callId: StrictNonEmptyStringSchema,
  opportunityKey: StrictNonEmptyStringSchema,
  armId: ComparisonArmIdSchema,
  accountId: StrictNonEmptyStringSchema,
  protocolHash: Sha256Schema,
  requestHash: Sha256Schema,
  provider: Schema.Literals(['typesafe', 'openai']),
  model: StrictNonEmptyStringSchema,
  startedAt: UtcInstantSchema,
  completedAt: Schema.optionalKey(UtcInstantSchema),
  inputTokens: NonNegativeIntegerSchema,
  outputTokens: NonNegativeIntegerSchema,
  cachedInputTokens: Schema.optionalKey(NonNegativeIntegerSchema),
  cacheWriteInputTokens: Schema.optionalKey(NonNegativeIntegerSchema),
  paid: Schema.Boolean,
})

const SessionComparisonEvidenceSchema = Schema.Struct({
  sessionDate: IsoDateSchema,
  scheduledWork: Schema.Array(ScheduledWorkEvidenceSchema),
  attempts: Schema.Array(AttemptEvidenceSchema),
  plans: Schema.Array(PlanEvidenceSchema),
  judgments: Schema.Array(JudgmentEvidenceSchema),
  decisions: Schema.Array(DecisionEvidenceSchema),
  orders: Schema.Array(OrderEvidenceSchema),
  executions: Schema.Array(ExecutionEvidenceSchema),
  delayedFees: Schema.Array(DelayedFeeEvidenceSchema),
  transfers: Schema.Array(TransferEvidenceSchema),
  marks: Schema.Array(MarkEvidenceSchema),
  inferenceCalls: Schema.Array(InferenceCallEvidenceSchema),
  operatingCosts: OperatingCostEvidenceSchema,
  exitEvaluation: Schema.optionalKey(ExitEvaluationInputSchema),
  openingPositionCount: Schema.optionalKey(NonNegativeIntegerSchema),
  openingPositions: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        symbol: SymbolSchema,
        side: RollingSideSchema,
        quantityAtoms: PositiveMicrosSchema,
      }),
    ),
  ),
  closingPositionCount: Schema.optionalKey(NonNegativeIntegerSchema),
  openingUnrealizedPnlMicros: Schema.optionalKey(Schema.NullOr(SignedMicrosSchema)),
  closingUnrealizedPnlMicros: Schema.optionalKey(Schema.NullOr(SignedMicrosSchema)),
  stoppedEarlyAt: Schema.optionalKey(UtcInstantSchema),
})

const ComparisonArmEvidenceSchema = Schema.Struct({
  armId: ComparisonArmIdSchema,
  accountId: StrictNonEmptyStringSchema,
  authorityGenerationHash: Sha256Schema,
  protocolHash: Sha256Schema,
  runId: StrictNonEmptyStringSchema,
  sessions: Schema.Array(SessionComparisonEvidenceSchema),
})
export type ComparisonArmEvidence = typeof ComparisonArmEvidenceSchema.Type

export const PolicyComparisonEvidenceSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-policy-comparison-evidence.v1'),
  registration: PolicyComparisonRegistrationSchema,
  asOf: UtcInstantSchema,
  incumbentServingDigestAfter: Schema.optionalKey(Sha256Schema),
  arms: Schema.Struct({
    control: ComparisonArmEvidenceSchema,
    treatment: ComparisonArmEvidenceSchema,
    rankOnly: Schema.optionalKey(ComparisonArmEvidenceSchema),
  }),
})
export type PolicyComparisonEvidence = typeof PolicyComparisonEvidenceSchema.Type

export interface IncompleteComparisonReason {
  readonly armId: ComparisonArmId
  readonly sessionDate: string
  readonly code:
    | 'MISSING_RECEIPT'
    | 'UNVERIFIED_FEE'
    | 'MISSING_MARK'
    | 'ABSENT_PRICE'
    | 'UNKNOWN_COST'
    | 'UNRESOLVED_PARTIAL_FILL'
    | 'UNPRICED_INFERENCE_CALL'
    | 'DIVERGENT_PRICING_GAP'
    | 'EARLY_STOP_BEFORE_CALENDAR_CLOSE'
  readonly detail: string
}

export interface ArmSessionMetrics {
  readonly sessionDate: string
  readonly complete: boolean
  readonly incompleteReasons: readonly IncompleteComparisonReason[]
  readonly scheduledWorkCount: number
  readonly missedWorkCount: number
  readonly attemptCount: number
  readonly planCount: number
  readonly judgmentCount: number
  readonly decisionCount: number
  readonly orderCount: number
  readonly rejectedOrderCount: number
  readonly partialFillOrderCount: number
  readonly executionCount: number
  readonly zeroTradeSession: boolean
  readonly tradingPnlMicros: string | null
  readonly executionFeeMicros: string
  readonly delayedFeeMicros: string
  readonly netTransferMicros: string
  readonly totalInferenceTariffMicros: string | null
  readonly netEconomicPnlMicros: string | null
  readonly turnoverNotionalMicros: string | null
  readonly slippageMicros: string | null
  readonly maxDrawdownMicros: string | null
  readonly maxSessionLossMicros: string | null
  readonly maxAdverseExcursionMicros: string
  readonly concentration: {
    readonly distinctTradedSymbols: number
    readonly maxSymbolNotionalShareBps: number
    readonly hhiNotionalBps: number
  }
  readonly selectionFunnel: {
    readonly alternativeExistsCount: number
    readonly reachedJevCount: number
    readonly changedDecisionCount: number
    readonly filledCount: number
    readonly displacedCount: number
    readonly unchangedWindowCount: number
  }
  readonly openingRangeSummary: {
    readonly availableCount: number
    readonly unavailableCount: number
    readonly earlyEntryUnchangedCount: number
  }
  readonly operatingCostSummary: {
    readonly fullyCosted: boolean
    readonly knownInvoicedOperatingCostMicros: string
    readonly totalOperatingCostMicros: string | null
    readonly categories: OperatingCostReport['categories']
  }
  readonly exitEvaluation: ExitEvaluationReport | null
}

const EXPERIMENT_SCOPE_MAP: Readonly<Record<PolicyComparisonExperimentKind, typeof PolicyComparisonScopeSchema.Type>> =
  {
    SELECTION_ALTERNATIVE: 'SELECTION',
    EVIDENCE_OPENING_RANGE: 'EVIDENCE',
    EXIT_MANAGEMENT: 'EXIT',
    PLUMBING_IDENTICAL_ARM: 'PLUMBING',
  }

const fail = (message: string, cause?: unknown) => Result.fail(new SystemAssessmentError({ message, cause }))

const isMultiFactorChangedField = (field: string): boolean => /[,+;\s|]/.test(field.trim())

const deduplicateByKey = <T>(
  items: readonly T[],
  keyOf: (item: T) => string,
  entityLabel: string,
): Result.Result<readonly T[], SystemAssessmentError> =>
  Result.gen(function* () {
    const map = new Map<string, { readonly item: T; readonly digest: string }>()
    for (const item of items) {
      const key = keyOf(item)
      const digest = yield* canonicalHashV1Result(item).pipe(
        Result.mapError((cause) => new SystemAssessmentError({ message: `Failed to hash ${entityLabel}`, cause })),
      )
      const existing = map.get(key)
      if (existing !== undefined) {
        if (existing.digest !== digest) {
          return yield* fail(`Conflicting duplicate ${entityLabel} for key ${key}`)
        }
        continue
      }
      map.set(key, { item, digest })
    }
    return [...map.values()].map((entry) => entry.item)
  })

const accountNeutralRiskHash = (riskPolicy: typeof PolicySchema.Type) =>
  canonicalHashV1Result({ ...riskPolicy, accountId: '' }).pipe(
    Result.mapError((cause) => new SystemAssessmentError({ message: 'Failed to hash account-neutral risk', cause })),
  )

const armEntriesFromRegistration = (registration: PolicyComparisonRegistration): ComparisonArmRegistration[] => {
  const entries: ComparisonArmRegistration[] = [registration.arms.control, registration.arms.treatment]
  if (registration.arms.rankOnly !== undefined) entries.push(registration.arms.rankOnly)
  return entries
}

const validateSingleArmRegistration = (
  arm: ComparisonArmRegistration,
  expectedArmId: ComparisonArmId,
  interval: { readonly startAt: string; readonly endAt: string },
  expectedCostRuleHash: string,
) =>
  Result.gen(function* () {
    if (arm.armId !== expectedArmId) {
      return yield* fail(`Registered arm slot ${expectedArmId} cannot bind armId ${arm.armId}`)
    }
    const binding = yield* validateResearchStrategyBinding(arm.strategyBinding)
    if (!researchStrategyEngineMatchesRole(arm.role, binding.engine)) {
      return yield* fail(`Arm ${arm.armId} role ${arm.role} does not match engine ${binding.engine}`)
    }
    if (binding.engine !== ResearchStrategyEngine.Jev) {
      return yield* fail(`Arm ${arm.armId} must bind an exact compiled Jev strategy protocol`)
    }
    const sourceProtocol = sourceJevProtocolDocument(binding.parameters)
    if (
      sourceProtocol.schemaVersion === 'bayn.jev.protocol.v38' ||
      sourceProtocol.schemaVersion === 'bayn.jev.protocol.v39'
    ) {
      return yield* fail(`Arm ${arm.armId} strategy binding does not match a compiled source-controlled Jev protocol`)
    }
    const compiledBinding = yield* makeResearchStrategyBinding({
      engine: ResearchStrategyEngine.Jev,
      parameters: sourceProtocol,
    })
    yield* resolveExactResearchStrategyBinding(binding, [compiledBinding]).pipe(
      Result.mapError(
        (cause) =>
          new SystemAssessmentError({
            message: `Arm ${arm.armId} strategy binding does not match a compiled source-controlled Jev protocol`,
            cause,
          }),
      ),
    )
    const material = yield* exactStrategyPolicyMaterial(binding)
    if (
      arm.policyMaterialHashes.strategyHash !== material.strategyHash ||
      arm.policyMaterialHashes.parametersHash !== material.parametersHash ||
      arm.policyMaterialHashes.protocolHash !== material.protocolHash ||
      arm.policyMaterialHashes.promptsHash !== material.promptsHash ||
      arm.policyMaterialHashes.continuationAndExitsHash !== material.continuationAndExitsHash ||
      arm.policyMaterialHashes.executionModelHash !== material.executionModelHash
    ) {
      return yield* fail(`Arm ${arm.armId} policyMaterialHashes differ from its exact strategy binding`)
    }
    if (
      arm.build.strategyBehaviorHash !== binding.strategy.behaviorHash ||
      arm.build.strategyParameterHash !== binding.strategy.parameterHash
    ) {
      return yield* fail(`Arm ${arm.armId} build identity differs from its strategy binding`)
    }
    const expectedAccountBindingHash = yield* canonicalHashV1Result({
      schemaVersion: 'bayn.inference-cost-account.v1',
      accountId: arm.accountId,
    }).pipe(Result.mapError((cause) => new SystemAssessmentError({ message: 'Account binding hash failed', cause })))
    if (arm.accountBindingHash !== expectedAccountBindingHash) {
      return yield* fail(`Arm ${arm.armId} accountBindingHash does not match accountId`)
    }
    if (arm.riskPolicy.accountId !== arm.accountId) {
      return yield* fail(`Arm ${arm.armId} risk policy belongs to a different account`)
    }
    const computedRiskHash = yield* canonicalHashV1Result(arm.riskPolicy).pipe(
      Result.mapError((cause) => new SystemAssessmentError({ message: 'Risk policy hash failed', cause })),
    )
    if (arm.riskPolicyHash !== computedRiskHash) {
      return yield* fail(`Arm ${arm.armId} riskPolicyHash differs from its risk policy document`)
    }
    const approvedRiskHashes = yield* approvedExecutionRiskPolicyHashes(
      arm.accountId,
      arm.riskPolicy.allowedSymbols,
      binding.engine === ResearchStrategyEngine.Jev ? { schemaVersion: binding.parameters.schemaVersion } : undefined,
    ).pipe(Result.mapError((cause) => new SystemAssessmentError({ message: 'Risk approval check failed', cause })))
    if (!approvedRiskHashes.includes(arm.riskPolicyHash)) {
      return yield* fail(`Arm ${arm.armId} risk limits do not match an approved execution risk policy`)
    }
    if (arm.costAllocationRuleHash !== expectedCostRuleHash) {
      return yield* fail(`Arm ${arm.armId} must freeze the canonical cost attribution rule`)
    }
    if (binding.engine === ResearchStrategyEngine.Jev && arm.frozenModel !== binding.parameters.model) {
      return yield* fail(`Arm ${arm.armId} frozenModel differs from its exact Jev protocol model`)
    }
    const preparedRates = yield* prepareInferenceRateCard(arm.inferenceRateCard).pipe(
      Result.mapError((cause) => new SystemAssessmentError({ message: `Arm ${arm.armId} rate card invalid`, cause })),
    )
    const rateList = preparedRates.rates.map(({ rate }) => rate)
    for (const model of researchStrategyInferenceModels(binding)) {
      if (
        !inferenceRatesCoverWindow(rateList, {
          provider: model.provider,
          model: model.model,
          startAt: interval.startAt,
          endAt: interval.endAt,
        })
      ) {
        return yield* fail(
          `Arm ${arm.armId} inference rate card does not continuously cover ${model.provider}/${model.model}`,
        )
      }
    }
    return { binding, material }
  })

export const validatePolicyComparisonRegistration = (input: unknown) =>
  Result.gen(function* () {
    const registration = yield* Schema.decodeUnknownResult(
      PolicyComparisonRegistrationSchema,
      strictParseOptions,
    )(input).pipe(
      Result.mapError(
        (cause) => new SystemAssessmentError({ message: 'Invalid policy comparison registration', cause }),
      ),
    )
    const { sessions, requestedRange } = yield* qualificationCalendar(registration.calendar)
    const first = sessions[0]
    const last = sessions.at(-1)
    if (
      first === undefined ||
      last === undefined ||
      first.sessionDate !== requestedRange.start ||
      last.sessionDate !== requestedRange.end ||
      registration.registeredAt >= first.openAt
    ) {
      return yield* fail('Policy comparison registration must precede the first open of a nonempty closed calendar')
    }
    if (registration.comparisonRule.stoppingRule.minimumRegisteredSessions > sessions.length) {
      return yield* fail('Stopping rule minimumRegisteredSessions exceeds registered calendar length')
    }
    const expectedScope = EXPERIMENT_SCOPE_MAP[registration.experimentKind]
    if (registration.treatment.singleFactorScope !== expectedScope) {
      return yield* fail(`Experiment kind ${registration.experimentKind} requires singleFactorScope ${expectedScope}`)
    }
    if (isMultiFactorChangedField(registration.treatment.changedField)) {
      return yield* fail('A comparison registration may change only a single factor per experiment')
    }

    const expectedCostRuleHash = yield* canonicalHashV1Result(costAttributionRule).pipe(
      Result.mapError((cause) => new SystemAssessmentError({ message: 'Cost attribution rule hash failed', cause })),
    )
    const interval = { startAt: first.openAt, endAt: last.closeAt }
    const controlValidated = yield* validateSingleArmRegistration(
      registration.arms.control,
      'CONTROL',
      interval,
      expectedCostRuleHash,
    )
    const treatmentValidated = yield* validateSingleArmRegistration(
      registration.arms.treatment,
      'TREATMENT',
      interval,
      expectedCostRuleHash,
    )
    if (registration.arms.rankOnly !== undefined) {
      yield* validateSingleArmRegistration(registration.arms.rankOnly, 'RANK_ONLY', interval, expectedCostRuleHash)
    }

    const arms = armEntriesFromRegistration(registration)
    if (new Set(arms.map((arm) => arm.accountId)).size !== arms.length) {
      return yield* fail('Every comparison arm must execute in its own isolated account')
    }
    if (new Set(arms.map((arm) => arm.accountBindingHash)).size !== arms.length) {
      return yield* fail('Every comparison arm must bind a distinct cost account hash')
    }
    if (new Set(arms.map((arm) => arm.authorityGenerationHash)).size !== arms.length) {
      return yield* fail('Every comparison arm must bind a distinct authority generation hash')
    }

    const controlNeutralRisk = yield* accountNeutralRiskHash(registration.arms.control.riskPolicy)
    const treatmentNeutralRisk = yield* accountNeutralRiskHash(registration.arms.treatment.riskPolicy)
    if (controlNeutralRisk !== treatmentNeutralRisk) {
      return yield* fail('Control and treatment must share identical account-neutral execution risk limits')
    }
    if (registration.arms.rankOnly !== undefined) {
      const rankOnlyNeutralRisk = yield* accountNeutralRiskHash(registration.arms.rankOnly.riskPolicy)
      if (rankOnlyNeutralRisk !== controlNeutralRisk) {
        return yield* fail('Rank-only arm must share identical account-neutral execution risk limits')
      }
    }

    const sameTreatmentValue = canonicalJsonEqualV1(
      registration.treatment.controlValue,
      registration.treatment.treatmentValue,
    )
    if (registration.experimentKind === 'PLUMBING_IDENTICAL_ARM') {
      if (
        !sameTreatmentValue ||
        controlValidated.material.policyMaterialHash !== treatmentValidated.material.policyMaterialHash
      ) {
        return yield* fail('Plumbing identical-arm run requires matching treatment values and policy material')
      }
    } else {
      if (sameTreatmentValue) {
        return yield* fail('Non-plumbing treatment must declare a distinct changed field value')
      }
      if (
        registration.arms.control.frozenModel !== registration.arms.treatment.frozenModel ||
        registration.arms.control.strategyBinding.engine !== registration.arms.treatment.strategyBinding.engine ||
        registration.arms.control.policyMaterialHashes.strategyHash !==
          registration.arms.treatment.policyMaterialHashes.strategyHash ||
        registration.arms.control.policyMaterialHashes.executionModelHash !==
          registration.arms.treatment.policyMaterialHashes.executionModelHash
      ) {
        return yield* fail(
          `Experiment ${registration.experimentKind} changed shared model, engine, strategy, or execution model outside its single-factor scope`,
        )
      }
      if (registration.arms.rankOnly !== undefined) {
        if (
          registration.arms.control.frozenModel !== registration.arms.rankOnly.frozenModel ||
          registration.arms.control.strategyBinding.engine !== registration.arms.rankOnly.strategyBinding.engine ||
          registration.arms.control.policyMaterialHashes.strategyHash !==
            registration.arms.rankOnly.policyMaterialHashes.strategyHash ||
          registration.arms.control.policyMaterialHashes.executionModelHash !==
            registration.arms.rankOnly.policyMaterialHashes.executionModelHash
        ) {
          return yield* fail(
            `Experiment ${registration.experimentKind} rankOnly arm changed shared model, engine, strategy, or execution model outside its single-factor scope`,
          )
        }
        if (
          (registration.experimentKind === 'SELECTION_ALTERNATIVE' ||
            registration.experimentKind === 'EXIT_MANAGEMENT') &&
          registration.arms.control.policyMaterialHashes.promptsHash !==
            registration.arms.rankOnly.policyMaterialHashes.promptsHash
        ) {
          return yield* fail(
            `Experiment ${registration.experimentKind} rankOnly arm changed prompt material outside its single-factor scope`,
          )
        }
      }
      if (
        controlValidated.binding.engine === ResearchStrategyEngine.Jev &&
        treatmentValidated.binding.engine === ResearchStrategyEngine.Jev
      ) {
        const cProto = controlValidated.binding.parameters
        const tProto = treatmentValidated.binding.parameters
        if (
          !canonicalJsonEqualV1(cProto.candidateSymbols, tProto.candidateSymbols) ||
          !canonicalJsonEqualV1(cProto.universe, tProto.universe) ||
          cProto.entryFeePolicy !== tProto.entryFeePolicy ||
          cProto.entryCutoffMinutesBeforeClose !== tProto.entryCutoffMinutesBeforeClose ||
          cProto.flattenBeforeCloseMinutes !== tProto.flattenBeforeCloseMinutes ||
          cProto.hardFlatBeforeCloseMinutes !== tProto.hardFlatBeforeCloseMinutes
        ) {
          return yield* fail(
            `Experiment ${registration.experimentKind} changed candidate symbols, universe, fee policy, or session cutoff rules outside its single-factor scope`,
          )
        }
        if (registration.experimentKind === 'SELECTION_ALTERNATIVE') {
          if (
            registration.arms.control.policyMaterialHashes.promptsHash !==
              registration.arms.treatment.policyMaterialHashes.promptsHash ||
            cProto.entryQuestionPolicyHash !== tProto.entryQuestionPolicyHash ||
            cProto.horizonMinutes !== tProto.horizonMinutes ||
            cProto.maximumHoldingMinutes !== tProto.maximumHoldingMinutes ||
            cProto.maximumPositions !== tProto.maximumPositions ||
            cProto.maximumGrossWeight !== tProto.maximumGrossWeight ||
            cProto.maximumSymbolWeight !== tProto.maximumSymbolWeight ||
            cProto.entrySizingPolicy !== tProto.entrySizingPolicy
          ) {
            return yield* fail(
              'SELECTION_ALTERNATIVE experiment changed prompt, question, horizon, sizing, fee, or exposure policy outside its single-factor scope',
            )
          }
        } else if (registration.experimentKind === 'EVIDENCE_OPENING_RANGE') {
          if (
            cProto.entrySelectionPolicy !== tProto.entrySelectionPolicy ||
            cProto.horizonMinutes !== tProto.horizonMinutes ||
            cProto.maximumHoldingMinutes !== tProto.maximumHoldingMinutes ||
            cProto.maximumPositions !== tProto.maximumPositions ||
            cProto.maximumGrossWeight !== tProto.maximumGrossWeight ||
            cProto.maximumSymbolWeight !== tProto.maximumSymbolWeight ||
            cProto.entrySizingPolicy !== tProto.entrySizingPolicy
          ) {
            return yield* fail(
              'EVIDENCE_OPENING_RANGE experiment changed selection, horizon, sizing, fee, or exposure policy outside its single-factor scope',
            )
          }
        } else if (registration.experimentKind === 'EXIT_MANAGEMENT') {
          if (
            registration.arms.control.policyMaterialHashes.promptsHash !==
              registration.arms.treatment.policyMaterialHashes.promptsHash ||
            cProto.entryQuestionPolicyHash !== tProto.entryQuestionPolicyHash ||
            cProto.entrySelectionPolicy !== tProto.entrySelectionPolicy ||
            cProto.entrySizingPolicy !== tProto.entrySizingPolicy ||
            cProto.maximumPositions !== tProto.maximumPositions ||
            cProto.maximumGrossWeight !== tProto.maximumGrossWeight ||
            cProto.maximumSymbolWeight !== tProto.maximumSymbolWeight
          ) {
            return yield* fail(
              'EXIT_MANAGEMENT experiment changed prompt, question, selection, sizing, or exposure policy outside its single-factor scope',
            )
          }
        }
      }
    }

    const accountScopes = new Set(arms.map((arm) => arm.accountBindingHash))
    const sessionDates = new Set(sessions.map((session) => session.sessionDate))
    yield* validateCostAllocationPlans(registration.costAllocationPlans, accountScopes, sessionDates).pipe(
      Result.mapError((cause) => new SystemAssessmentError({ message: 'Invalid cost allocation plans', cause })),
    )
    yield* validateConditionalStatisticalPlan(
      registration.comparisonRule.statisticalPlan,
      arms.map((arm) => arm.armId),
    )

    if (registration.prospectiveQualification !== undefined) {
      const pq = registration.prospectiveQualification
      if (pq.incumbentStoreId === pq.candidateStoreId || pq.incumbentAccountId === pq.candidateAccountId) {
        return yield* fail(
          'Prospective qualification requires two independently authorized accounts and separate stores',
        )
      }
      if (
        pq.incumbentAccountId !== registration.arms.control.accountId ||
        pq.candidateAccountId !== registration.arms.treatment.accountId
      ) {
        return yield* fail('Prospective qualification accounts must match control and treatment accounts')
      }
    }

    const registrationHash = yield* canonicalHashV1Result(registration).pipe(
      Result.mapError((cause) => new SystemAssessmentError({ message: 'Registration hash failed', cause })),
    )
    return { registration, registrationHash, sessions }
  })

const priceInferenceCallMicros = (
  call: typeof InferenceCallEvidenceSchema.Type,
  rates: readonly (typeof InferenceRateCardSchema.Type)['rates'][number][],
): bigint | null => {
  const rate = rates.find(
    (entry) =>
      entry.provider === call.provider &&
      entry.model === call.model &&
      entry.effectiveFrom <= call.startedAt &&
      call.startedAt < entry.effectiveUntil,
  )
  if (rate === undefined) return null
  const pico = priceInferenceUsage(
    {
      inputTokens: BigInt(call.inputTokens),
      outputTokens: BigInt(call.outputTokens),
      cachedInputTokens: BigInt(call.cachedInputTokens ?? 0),
      cacheWriteInputTokens: BigInt(call.cacheWriteInputTokens ?? 0),
    },
    rate,
  )
  if (Result.isFailure(pico)) return null
  return (pico.success + PICO_PER_MICRO - 1n) / PICO_PER_MICRO
}

const evaluateArm = (
  armReg: ComparisonArmRegistration,
  armEvidence: ComparisonArmEvidence,
  sessions: readonly { readonly sessionDate: string; readonly openAt: string; readonly closeAt: string }[],
  registration: PolicyComparisonRegistration,
  asOf: string,
  allocationRuleHash: string,
  verifiedSources: ReadonlySet<string>,
  artifacts: ReadonlyMap<string, Uint8Array>,
) =>
  Result.gen(function* () {
    if (
      armEvidence.armId !== armReg.armId ||
      armEvidence.accountId !== armReg.accountId ||
      armEvidence.authorityGenerationHash !== armReg.authorityGenerationHash ||
      armEvidence.protocolHash !== armReg.policyMaterialHashes.protocolHash
    ) {
      return yield* fail(`Arm ${armReg.armId} evidence identity differs from its registered binding`)
    }
    if (armEvidence.sessions.length !== sessions.length) {
      return yield* fail(`Arm ${armReg.armId} evidence omits or adds sessions outside the registered calendar`)
    }
    const preparedRates = yield* prepareInferenceRateCard(armReg.inferenceRateCard).pipe(
      Result.mapError((cause) => new SystemAssessmentError({ message: 'Invalid arm inference rate card', cause })),
    )
    const rateList = preparedRates.rates.map(({ rate }) => rate)
    const rateCardHash = preparedRates.rateCardHash
    const permittedModels = new Set(
      researchStrategyInferenceModels(armReg.strategyBinding).map((entry) => `${entry.provider}:${entry.model}`),
    )
    const allowedSymbols = new Set(armReg.riskPolicy.allowedSymbols)
    const frozenMaxPaidRequests = registration.comparisonRule.maxPaidRequestsPerOpportunity
    const seenArmFeeEventIds = new Map<string, string>()
    const seenArmExecutionIds = new Map<string, string>()
    const seenArmTransferIds = new Map<string, string>()
    const seenArmCallIds = new Map<string, string>()
    const armDelayedFees: {
      readonly sessionIndex: number
      readonly incurredAt: string
      readonly amountMicros: bigint
    }[] = []

    const sessionMetrics: ArmSessionMetrics[] = []
    const allSymbolChecks: (typeof SymbolCheckRecordSchema.Type)[] = []
    const judgmentsByOpportunity = new Map<
      string,
      { readonly sessionDate: string; readonly judgment: typeof JudgmentEvidenceSchema.Type }
    >()
    const decisionsByOpportunity = new Map<string, typeof DecisionEvidenceSchema.Type>()
    const filledSymbolsBySession = new Map<string, Set<string>>()
    const executionTimeline: {
      readonly sessionDate: string
      readonly executedAt: string
      readonly symbol: string
      readonly side: 'LONG' | 'SHORT'
      readonly quantityAtoms: string
      readonly priceMicros: string | null
    }[] = []
    let firstPortfolioDivergenceCheck: string | null = null
    let totalInferenceCalls = 0
    let totalKnownOperatingCostMicros = 0n
    let totalTariffCostMicros = 0n
    let armHighWaterMark: bigint | undefined
    let maxArmDrawdown = 0n
    let maxArmSessionLoss = 0n
    let cumulativeNonTradingFlowsMicros = 0n
    let prevLastMarkAt: string | undefined
    let prevCloseAdjustedEquity: bigint | undefined
    let prevClosingPositionCount: number | undefined
    let prevClosingUnrealized: string | null | undefined

    for (let index = 0; index < sessions.length; index++) {
      const calendarSession = sessions[index]
      const nextCalendarSession = sessions[index + 1]
      const sessionEv = armEvidence.sessions[index]
      if (calendarSession === undefined || sessionEv === undefined) {
        return yield* fail(`Arm ${armReg.armId} session alignment failed at index ${index}`)
      }
      if (sessionEv.sessionDate !== calendarSession.sessionDate) {
        return yield* fail(
          `Arm ${armReg.armId} session ${sessionEv.sessionDate} differs from registered ${calendarSession.sessionDate}`,
        )
      }

      const reasons: IncompleteComparisonReason[] = []
      const addReason = (code: IncompleteComparisonReason['code'], detail: string) => {
        reasons.push({ armId: armReg.armId, sessionDate: sessionEv.sessionDate, code, detail })
      }

      if (sessionEv.stoppedEarlyAt !== undefined && sessionEv.stoppedEarlyAt < calendarSession.closeAt) {
        addReason('EARLY_STOP_BEFORE_CALENDAR_CLOSE', `Stopped early at ${sessionEv.stoppedEarlyAt}`)
      }

      const scheduledWork = yield* deduplicateByKey(sessionEv.scheduledWork, (item) => item.workId, 'scheduledWork')
      const attempts = yield* deduplicateByKey(sessionEv.attempts, (item) => item.attemptId, 'attempt')
      const plans = yield* deduplicateByKey(sessionEv.plans, (item) => item.planId, 'plan')
      const judgments = yield* deduplicateByKey(sessionEv.judgments, (item) => item.judgmentId, 'judgment')
      const decisions = yield* deduplicateByKey(sessionEv.decisions, (item) => item.decisionId, 'decision')
      const orders = yield* deduplicateByKey(sessionEv.orders, (item) => item.brokerOrderId, 'order')
      const executions = yield* deduplicateByKey(sessionEv.executions, (item) => item.brokerEventId, 'execution')
      const delayedFees = yield* deduplicateByKey(sessionEv.delayedFees, (item) => item.feeEventId, 'delayedFee')
      const transfers = yield* deduplicateByKey(sessionEv.transfers, (item) => item.transferId, 'transfer')
      const marks = yield* deduplicateByKey(sessionEv.marks, (item) => item.markId, 'mark')
      const inferenceCalls = yield* deduplicateByKey(sessionEv.inferenceCalls, (item) => item.callId, 'inferenceCall')

      let alternativeExistsCount = 0
      let reachedJevCount = 0
      let displacedCount = 0
      let unchangedWindowCount = 0
      let openingRangeAvailable = 0
      let openingRangeUnavailable = 0
      let openingRangeEarlyUnchanged = 0

      for (const plan of plans) {
        if (
          plan.maxPaidRequestsPerOpportunity !== undefined &&
          plan.maxPaidRequestsPerOpportunity !== frozenMaxPaidRequests
        ) {
          return yield* fail(
            `Arm ${armReg.armId} plan ${plan.planId} maxPaidRequestsPerOpportunity (${plan.maxPaidRequestsPerOpportunity}) differs from registered limit (${frozenMaxPaidRequests})`,
          )
        }
        for (const check of plan.symbolChecks) {
          allSymbolChecks.push(check)
          if (check.disposition === ExclusionDisposition.ReachedJev) reachedJevCount++
        }
        if (plan.slotSelection !== undefined) {
          if (plan.slotSelection.paidRequestCount > frozenMaxPaidRequests) {
            return yield* fail(
              `Arm ${armReg.armId} plan ${plan.planId} slotSelection paidRequestCount (${plan.slotSelection.paidRequestCount}) exceeds registered limit (${frozenMaxPaidRequests})`,
            )
          }
          if (plan.slotSelection.status === 'REPLACED_SLOT') {
            alternativeExistsCount++
            displacedCount++
          } else {
            unchangedWindowCount++
          }
        }
        if (plan.openingRange !== undefined) {
          const classified = yield* classifyOpeningRangePosition(plan.openingRange)
          if (classified.status === 'AVAILABLE') openingRangeAvailable++
          else if (classified.status === 'UNAVAILABLE') openingRangeUnavailable++
          else openingRangeEarlyUnchanged++
        }
      }

      for (const judgment of judgments) {
        if (judgment.armId !== armReg.armId || judgment.protocolHash !== armReg.policyMaterialHashes.protocolHash) {
          return yield* fail(
            `Wrong-arm judgment ${judgment.judgmentId} bound to ${judgment.armId}/${judgment.protocolHash} in arm ${armReg.armId}`,
          )
        }
        if (
          judgment.decisionCutoffAt > asOf ||
          judgment.decisionCutoffAt < calendarSession.openAt ||
          judgment.decisionCutoffAt > calendarSession.closeAt
        ) {
          return yield* fail(
            `Judgment ${judgment.judgmentId} decisionCutoffAt ${judgment.decisionCutoffAt} falls outside session window [${calendarSession.openAt}, ${calendarSession.closeAt}] or after reporting cutoff ${asOf}`,
          )
        }
        if (judgment.evidenceCutoffAt > judgment.decisionCutoffAt) {
          return yield* fail(
            `Causal cutoff violation on judgment ${judgment.judgmentId}: ${judgment.evidenceCutoffAt} > ${judgment.decisionCutoffAt}`,
          )
        }
        if (judgment.receiptArmId !== null || judgment.receiptRequestHash !== null || judgment.receiptHash !== null) {
          if (
            judgment.receiptArmId !== armReg.armId ||
            judgment.receiptRequestHash !== judgment.requestHash ||
            judgment.receiptHash === null
          ) {
            return yield* fail(
              `Wrong-arm or mismatched receipt on judgment ${judgment.judgmentId} in arm ${armReg.armId}`,
            )
          }
          const verifiedReceipt = yield* verifyJudgmentReceiptArtifact({
            receiptHash: judgment.receiptHash,
            artifacts,
            expected: {
              armId: armReg.armId,
              protocolHash: armReg.policyMaterialHashes.protocolHash,
              requestHash: judgment.requestHash,
              ...(judgment.responseHash === undefined ? {} : { responseHash: judgment.responseHash }),
              opportunityKey: judgment.opportunityKey,
              judgmentId: judgment.judgmentId,
            },
          })
          if (verifiedReceipt.status === 'MISSING') {
            addReason(
              'MISSING_RECEIPT',
              `Judgment ${judgment.judgmentId} references missing receipt artifact ${judgment.receiptHash}`,
            )
          }
        } else {
          addReason('MISSING_RECEIPT', `Judgment ${judgment.judgmentId} lacks a complete matching receipt`)
        }
        const key = `${sessionEv.sessionDate}:${judgment.opportunityKey}`
        if (judgmentsByOpportunity.has(key)) {
          return yield* fail(`Duplicate judgment for opportunity ${key} in arm ${armReg.armId}`)
        }
        judgmentsByOpportunity.set(key, { sessionDate: sessionEv.sessionDate, judgment })
      }

      for (const decision of decisions) {
        if (decision.armId !== armReg.armId || decision.protocolHash !== armReg.policyMaterialHashes.protocolHash) {
          return yield* fail(`Wrong-arm decision ${decision.decisionId} in arm ${armReg.armId}`)
        }
        const key = `${sessionEv.sessionDate}:${decision.opportunityKey}`
        decisionsByOpportunity.set(key, decision)
      }

      const paidByOpportunity = new Map<string, number>()
      let sessionTariffMicros = 0n
      let unresolvedCallCount = 0
      for (const call of inferenceCalls) {
        if (
          call.armId !== armReg.armId ||
          call.accountId !== armReg.accountId ||
          call.protocolHash !== armReg.policyMaterialHashes.protocolHash
        ) {
          return yield* fail(`Wrong-arm inference call ${call.callId} in arm ${armReg.armId}`)
        }
        if (
          call.startedAt > asOf ||
          call.startedAt < calendarSession.openAt ||
          call.startedAt > calendarSession.closeAt
        ) {
          return yield* fail(
            `Inference call ${call.callId} startedAt ${call.startedAt} falls outside session window [${calendarSession.openAt}, ${calendarSession.closeAt}] or after reporting cutoff ${asOf}`,
          )
        }
        if (
          call.completedAt !== undefined &&
          (call.completedAt < call.startedAt || call.completedAt > asOf || call.completedAt > calendarSession.closeAt)
        ) {
          return yield* fail(
            `Inference call ${call.callId} completedAt ${call.completedAt} falls outside [${call.startedAt}, ${calendarSession.closeAt}] or after reporting cutoff ${asOf}`,
          )
        }
        if (!permittedModels.has(`${call.provider}:${call.model}`)) {
          return yield* fail(
            `Inference call ${call.callId} uses unpermitted model ${call.provider}:${call.model} for arm ${armReg.armId}`,
          )
        }
        const priorCallSession = seenArmCallIds.get(call.callId)
        if (priorCallSession !== undefined) {
          return yield* fail(
            `Inference call ${call.callId} assigned to multiple sessions (${priorCallSession} and ${sessionEv.sessionDate}) in arm ${armReg.armId}`,
          )
        }
        seenArmCallIds.set(call.callId, sessionEv.sessionDate)
        const judgmentEntry = judgmentsByOpportunity.get(`${sessionEv.sessionDate}:${call.opportunityKey}`)
        if (judgmentEntry !== undefined) {
          if (call.requestHash !== judgmentEntry.judgment.requestHash) {
            return yield* fail(`Inference call ${call.callId} requestHash differs from its judgment`)
          }
          if (call.startedAt < judgmentEntry.judgment.decisionCutoffAt) {
            return yield* fail(
              `Inference call ${call.callId} startedAt ${call.startedAt} precedes judgment decisionCutoffAt ${judgmentEntry.judgment.decisionCutoffAt}`,
            )
          }
        }
        if (call.paid) {
          const budgetKey = call.opportunityKey.replace(/#slot-\d+$/, '')
          const nextPaid = (paidByOpportunity.get(budgetKey) ?? 0) + 1
          paidByOpportunity.set(budgetKey, nextPaid)
          if (nextPaid > frozenMaxPaidRequests) {
            return yield* fail(
              `Arm ${armReg.armId} exceeded registered maxPaidRequestsPerOpportunity (${nextPaid} > ${frozenMaxPaidRequests}) for ${budgetKey}`,
            )
          }
        }
        const priced = priceInferenceCallMicros(call, rateList)
        if (priced === null) {
          unresolvedCallCount++
          addReason('UNPRICED_INFERENCE_CALL', `Inference call ${call.callId} has no covering tariff rate`)
        } else {
          sessionTariffMicros += priced
        }
      }
      totalInferenceCalls += inferenceCalls.length
      if (unresolvedCallCount === 0) totalTariffCostMicros += sessionTariffMicros

      const orderCloseOnlyInventory = new Map<string, { readonly side: 'LONG' | 'SHORT'; remainingQty: bigint }>()
      const executionCloseOnlyInventory = new Map<string, { readonly side: 'LONG' | 'SHORT'; remainingQty: bigint }>()
      if (sessionEv.openingPositions !== undefined) {
        if (
          sessionEv.openingPositionCount !== undefined &&
          sessionEv.openingPositions.length !== sessionEv.openingPositionCount
        ) {
          return yield* fail(
            `Arm ${armReg.armId} session ${sessionEv.sessionDate} openingPositions length (${sessionEv.openingPositions.length}) differs from openingPositionCount (${sessionEv.openingPositionCount})`,
          )
        }
        for (const pos of sessionEv.openingPositions) {
          if (orderCloseOnlyInventory.has(pos.symbol)) {
            return yield* fail(
              `Duplicate openingPosition symbol ${pos.symbol} on ${sessionEv.sessionDate} in arm ${armReg.armId}`,
            )
          }
          const qty = BigInt(pos.quantityAtoms)
          orderCloseOnlyInventory.set(pos.symbol, { side: pos.side, remainingQty: qty })
          executionCloseOnlyInventory.set(pos.symbol, { side: pos.side, remainingQty: qty })
        }
      }

      const ordersById = new Map<string, typeof OrderEvidenceSchema.Type>()
      let rejectedOrderCount = 0
      let partialFillOrderCount = 0
      for (const order of orders) {
        if (order.armId !== armReg.armId || order.accountId !== armReg.accountId) {
          return yield* fail(`Wrong-arm order ${order.brokerOrderId} in arm ${armReg.armId}`)
        }
        if (!allowedSymbols.has(order.symbol)) {
          const carried = orderCloseOnlyInventory.get(order.symbol)
          const requestedQty = BigInt(order.requestedQuantityAtoms)
          const filledQty = BigInt(order.filledQuantityAtoms)
          if (carried === undefined || carried.side === order.side || requestedQty > carried.remainingQty) {
            return yield* fail(
              `Order ${order.brokerOrderId} on disallowed symbol ${order.symbol} violates frozen allowedSymbols for arm ${armReg.armId}`,
            )
          }
          carried.remainingQty -= filledQty
        }
        ordersById.set(order.brokerOrderId, order)
        if (order.status === 'REJECTED') rejectedOrderCount++
        if (order.status === 'PARTIALLY_FILLED') partialFillOrderCount++
      }

      let hasAbsentPrice = false
      let executionFeeMicros = 0n
      let grossRealizedMicros = 0n
      let turnoverNotionalMicros = 0n
      let slippageMicros = 0n
      let maxAdverseExcursion = 0n
      const notionalBySymbol = new Map<string, bigint>()
      const filledByOrder = new Map<string, bigint>()
      const filledSymbols = new Set<string>()
      const chronologicalExecutions = [...executions].toSorted(
        (a, b) =>
          compareIntradayInstants(a.executedAt, b.executedAt) || compareCodePoint(a.brokerEventId, b.brokerEventId),
      )

      for (const execution of chronologicalExecutions) {
        if (execution.armId !== armReg.armId || execution.accountId !== armReg.accountId) {
          return yield* fail(`Wrong-arm execution ${execution.brokerEventId} in arm ${armReg.armId}`)
        }
        const priorExecSession = seenArmExecutionIds.get(execution.brokerEventId)
        if (priorExecSession !== undefined) {
          return yield* fail(
            `Execution ${execution.brokerEventId} assigned to multiple sessions (${priorExecSession} and ${sessionEv.sessionDate}) in arm ${armReg.armId}`,
          )
        }
        seenArmExecutionIds.set(execution.brokerEventId, sessionEv.sessionDate)
        if (
          compareIntradayInstants(execution.executedAt, asOf) > 0 ||
          compareIntradayInstants(execution.executedAt, calendarSession.openAt) < 0 ||
          compareIntradayInstants(execution.executedAt, calendarSession.closeAt) > 0
        ) {
          return yield* fail(
            `Execution ${execution.brokerEventId} timestamp ${execution.executedAt} falls outside session window or after reporting cutoff ${asOf}`,
          )
        }
        const order = ordersById.get(execution.brokerOrderId)
        if (order === undefined || order.symbol !== execution.symbol || order.side !== execution.side) {
          return yield* fail(`Execution ${execution.brokerEventId} does not match an authorized arm order`)
        }
        const qty = BigInt(execution.quantityAtoms)
        if (!allowedSymbols.has(execution.symbol)) {
          const carried = executionCloseOnlyInventory.get(execution.symbol)
          if (carried === undefined || carried.side === execution.side || qty > carried.remainingQty) {
            return yield* fail(
              `Execution ${execution.brokerEventId} on disallowed symbol ${execution.symbol} violates frozen allowedSymbols for arm ${armReg.armId}`,
            )
          }
          carried.remainingQty -= qty
        }
        executionTimeline.push({
          sessionDate: sessionEv.sessionDate,
          executedAt: execution.executedAt,
          symbol: execution.symbol,
          side: execution.side,
          quantityAtoms: execution.quantityAtoms,
          priceMicros: execution.priceMicros,
        })
        filledByOrder.set(execution.brokerOrderId, (filledByOrder.get(execution.brokerOrderId) ?? 0n) + qty)
        filledSymbols.add(execution.symbol)
        executionFeeMicros += BigInt(execution.executionFeeMicros)
        if (!execution.feeVerified) {
          addReason('UNVERIFIED_FEE', `Execution ${execution.brokerEventId} fee is not verified`)
        }
        if (execution.priceMicros === null || execution.referencePriceMicros === null) {
          hasAbsentPrice = true
          addReason('ABSENT_PRICE', `Execution ${execution.brokerEventId} lacks fill or reference price`)
        } else {
          const fillPrice = BigInt(execution.priceMicros)
          const refPrice = BigInt(execution.referencePriceMicros)
          const notional = (qty * fillPrice) / QUANTITY_ATOMS_PER_SHARE
          turnoverNotionalMicros += notional
          notionalBySymbol.set(execution.symbol, (notionalBySymbol.get(execution.symbol) ?? 0n) + notional)
          const signedDiff = execution.side === 'LONG' ? fillPrice - refPrice : refPrice - fillPrice
          slippageMicros += (qty * signedDiff) / QUANTITY_ATOMS_PER_SHARE
        }
        if (execution.realizedPnlMicros === null) {
          hasAbsentPrice = true
          addReason('ABSENT_PRICE', `Execution ${execution.brokerEventId} lacks realized P&L`)
        } else {
          grossRealizedMicros += BigInt(execution.realizedPnlMicros)
        }
        if (execution.adverseExcursionMicros !== undefined) {
          const mae = BigInt(execution.adverseExcursionMicros)
          if (mae > maxAdverseExcursion) maxAdverseExcursion = mae
        }
        if (
          firstPortfolioDivergenceCheck === null ||
          compareIntradayInstants(execution.executedAt, firstPortfolioDivergenceCheck) < 0
        ) {
          firstPortfolioDivergenceCheck = execution.executedAt
        }
      }
      filledSymbolsBySession.set(sessionEv.sessionDate, filledSymbols)

      let hasUnresolvedPartialFill = false
      for (const order of orders) {
        const filledQty = filledByOrder.get(order.brokerOrderId) ?? 0n
        const declaredFilledQty = BigInt(order.filledQuantityAtoms)
        const requestedQty = BigInt(order.requestedQuantityAtoms)
        if (
          declaredFilledQty > requestedQty ||
          (order.status === 'FILLED' && declaredFilledQty !== requestedQty) ||
          (order.status === 'REJECTED' && declaredFilledQty !== 0n) ||
          filledQty !== declaredFilledQty
        ) {
          hasUnresolvedPartialFill = true
          addReason(
            'UNRESOLVED_PARTIAL_FILL',
            `Order ${order.brokerOrderId} (${order.status}) filledQuantityAtoms ${order.filledQuantityAtoms} differs from executions ${filledQty.toString()}`,
          )
        }
      }

      let delayedFeeMicros = 0n
      for (const fee of delayedFees) {
        if (fee.armId !== armReg.armId || fee.accountId !== armReg.accountId) {
          return yield* fail(`Wrong-arm delayed fee ${fee.feeEventId} in arm ${armReg.armId}`)
        }
        if (fee.incurredAt > asOf || fee.incurredAt < calendarSession.openAt) {
          return yield* fail(
            `Delayed fee ${fee.feeEventId} timestamp ${fee.incurredAt} precedes session open or exceeds reporting cutoff ${asOf}`,
          )
        }
        const priorFeeSession = seenArmFeeEventIds.get(fee.feeEventId)
        if (priorFeeSession !== undefined) {
          return yield* fail(
            `Delayed fee ${fee.feeEventId} assigned to multiple sessions (${priorFeeSession} and ${sessionEv.sessionDate}) in arm ${armReg.armId}`,
          )
        }
        seenArmFeeEventIds.set(fee.feeEventId, sessionEv.sessionDate)
        const feeAmountMicros = BigInt(fee.amountMicros)
        delayedFeeMicros += feeAmountMicros
        armDelayedFees.push({ sessionIndex: index, incurredAt: fee.incurredAt, amountMicros: feeAmountMicros })
        if (!fee.verified) {
          addReason('UNVERIFIED_FEE', `Delayed fee ${fee.feeEventId} is not verified`)
        }
      }

      const sortedMarks = [...marks].toSorted((a, b) => compareIntradayInstants(a.at, b.at))
      const firstMark = sortedMarks[0]
      const lastMark = sortedMarks.at(-1)
      for (const mark of sortedMarks) {
        if (compareIntradayInstants(mark.at, asOf) > 0) {
          return yield* fail(`Future mark ${mark.markId} exceeds reporting cutoff: ${mark.at} > ${asOf}`)
        }
        if (
          compareIntradayInstants(mark.at, calendarSession.openAt) < 0 ||
          (nextCalendarSession !== undefined && compareIntradayInstants(mark.at, nextCalendarSession.openAt) >= 0)
        ) {
          return yield* fail(
            `Mark ${mark.markId} timestamp ${mark.at} falls outside session boundary [${calendarSession.openAt}, ${nextCalendarSession?.openAt ?? asOf}) in arm ${armReg.armId}`,
          )
        }
      }

      let netTransferMicros = 0n
      const transferLowerBound = index === 0 ? calendarSession.openAt : (prevLastMarkAt ?? calendarSession.openAt)
      const transferUpperBound = lastMark?.at ?? calendarSession.closeAt
      for (const transfer of transfers) {
        if (transfer.armId !== armReg.armId || transfer.accountId !== armReg.accountId) {
          return yield* fail(`Wrong-arm transfer ${transfer.transferId} in arm ${armReg.armId}`)
        }
        const priorTransferSession = seenArmTransferIds.get(transfer.transferId)
        if (priorTransferSession !== undefined) {
          return yield* fail(
            `Transfer ${transfer.transferId} assigned to multiple sessions (${priorTransferSession} and ${sessionEv.sessionDate}) in arm ${armReg.armId}`,
          )
        }
        seenArmTransferIds.set(transfer.transferId, sessionEv.sessionDate)
        if (transfer.occurredAt > asOf) {
          return yield* fail(
            `Future transfer ${transfer.transferId} exceeds reporting cutoff: ${transfer.occurredAt} > ${asOf}`,
          )
        }
        if (
          (transfer.kind === 'EXTERNAL_FUNDING' || transfer.kind === 'PASSIVE_YIELD') &&
          (compareIntradayInstants(transfer.occurredAt, transferLowerBound) < 0 ||
            compareIntradayInstants(transfer.occurredAt, transferUpperBound) > 0)
        ) {
          return yield* fail(
            `Non-trading transfer ${transfer.transferId} timestamp ${transfer.occurredAt} falls outside session mark window [${transferLowerBound}, ${transferUpperBound}] in arm ${armReg.armId}`,
          )
        }
        netTransferMicros += BigInt(transfer.amountMicros)
      }

      const openingPositionCount = sessionEv.openingPositionCount ?? 0
      const closingPositionCount = sessionEv.closingPositionCount ?? 0
      if (
        openingPositionCount === 0 &&
        sessionEv.openingUnrealizedPnlMicros !== undefined &&
        sessionEv.openingUnrealizedPnlMicros !== null &&
        BigInt(sessionEv.openingUnrealizedPnlMicros) !== 0n
      ) {
        return yield* fail(
          `Arm ${armReg.armId} session ${sessionEv.sessionDate} reports nonzero openingUnrealizedPnlMicros (${sessionEv.openingUnrealizedPnlMicros}) with zero opening positions`,
        )
      }
      if (
        closingPositionCount === 0 &&
        sessionEv.closingUnrealizedPnlMicros !== undefined &&
        sessionEv.closingUnrealizedPnlMicros !== null &&
        BigInt(sessionEv.closingUnrealizedPnlMicros) !== 0n
      ) {
        return yield* fail(
          `Arm ${armReg.armId} session ${sessionEv.sessionDate} reports nonzero closingUnrealizedPnlMicros (${sessionEv.closingUnrealizedPnlMicros}) with zero closing positions`,
        )
      }
      if (index > 0 && prevClosingPositionCount !== undefined) {
        if (prevClosingPositionCount > 0) {
          if (sessionEv.openingPositionCount !== prevClosingPositionCount) {
            return yield* fail(
              `Arm ${armReg.armId} session ${sessionEv.sessionDate} openingPositionCount (${sessionEv.openingPositionCount}) differs from prior session closingPositionCount (${prevClosingPositionCount})`,
            )
          }
          if (
            prevClosingUnrealized !== undefined &&
            prevClosingUnrealized !== null &&
            sessionEv.openingUnrealizedPnlMicros !== prevClosingUnrealized
          ) {
            return yield* fail(
              `Arm ${armReg.armId} session ${sessionEv.sessionDate} openingUnrealizedPnlMicros (${sessionEv.openingUnrealizedPnlMicros}) differs from prior session closingUnrealizedPnlMicros (${prevClosingUnrealized})`,
            )
          }
        } else if (
          sessionEv.openingPositionCount !== undefined &&
          sessionEv.openingPositionCount !== prevClosingPositionCount
        ) {
          return yield* fail(
            `Arm ${armReg.armId} session ${sessionEv.sessionDate} openingPositionCount (${sessionEv.openingPositionCount}) differs from prior session closingPositionCount (${prevClosingPositionCount})`,
          )
        }
      }

      const missingOpeningUnrealized =
        sessionEv.openingUnrealizedPnlMicros === null ||
        (openingPositionCount > 0 && sessionEv.openingUnrealizedPnlMicros === undefined)
      const missingClosingUnrealized =
        sessionEv.closingUnrealizedPnlMicros === null ||
        (closingPositionCount > 0 && sessionEv.closingUnrealizedPnlMicros === undefined)
      if (missingOpeningUnrealized || missingClosingUnrealized) {
        hasAbsentPrice = true
        addReason('ABSENT_PRICE', 'Session lacks required opening or closing unrealized inventory valuation')
      }
      const tradingPnlMicros = hasAbsentPrice
        ? null
        : netTradingPnl({
            grossRealizedPnlMicros: grossRealizedMicros.toString(),
            openingUnrealizedPnlMicros: sessionEv.openingUnrealizedPnlMicros ?? '0',
            closingUnrealizedPnlMicros: sessionEv.closingUnrealizedPnlMicros ?? '0',
            executionCostMicros: (executionFeeMicros + delayedFeeMicros).toString(),
            cashSettlementRoundingMicros: '0',
          })
      const financialSourceHash = yield* canonicalHashV1Result({
        armId: armReg.armId,
        runId: armEvidence.runId,
        sessionDate: sessionEv.sessionDate,
        tradingPnlMicros: tradingPnlMicros?.toString() ?? null,
        openingUnrealizedPnlMicros: sessionEv.openingUnrealizedPnlMicros ?? null,
        closingUnrealizedPnlMicros: sessionEv.closingUnrealizedPnlMicros ?? null,
        executionFeeMicros: executionFeeMicros.toString(),
        delayedFeeMicros: delayedFeeMicros.toString(),
      }).pipe(Result.mapError((cause) => new SystemAssessmentError({ message: 'Financial hash failed', cause })))

      const inferenceBasisMaterial = {
        schemaVersion: 'bayn.replay-inference-cost-basis.v1',
        accountBindingHash: armReg.accountBindingHash,
        sessionDate: sessionEv.sessionDate,
        asOf: sessionEv.operatingCosts.asOf,
        evidenceHash: yield* canonicalHashV1Result(inferenceCalls).pipe(
          Result.mapError((cause) => new SystemAssessmentError({ message: 'Inference hash failed', cause })),
        ),
        rateCardHash,
        knownEstimatedCostMicros: sessionTariffMicros.toString(),
        estimatedTotalCostMicros: unresolvedCallCount === 0 ? sessionTariffMicros.toString() : null,
        unknownUsageCount: unresolvedCallCount,
        unpricedUsageCount: 0,
      }
      const inferenceBasis = {
        ...inferenceBasisMaterial,
        reportHash: yield* canonicalHashV1Result(inferenceBasisMaterial).pipe(
          Result.mapError((cause) => new SystemAssessmentError({ message: 'Inference report hash failed', cause })),
        ),
      }
      const allocationSources = yield* validateFrozenCostAllocations(
        registration.costAllocationPlans,
        sessionEv.operatingCosts,
      ).pipe(Result.mapError((cause) => new SystemAssessmentError({ message: 'Cost allocation mismatch', cause })))
      const sessionVerifiedSources = new Set([...verifiedSources, allocationRuleHash, financialSourceHash])
      for (const source of allocationSources) {
        if (!verifiedSources.has(source)) {
          addReason('UNKNOWN_COST', `Missing verified cost allocation basis source ${source}`)
        }
      }
      if (
        sessionEv.operatingCosts.accountBindingHash !== armReg.accountBindingHash ||
        sessionEv.operatingCosts.sessionDate !== sessionEv.sessionDate
      ) {
        return yield* fail(`Wrong-arm operating cost evidence on ${sessionEv.sessionDate} in arm ${armReg.armId}`)
      }
      if (sessionEv.operatingCosts.asOf > asOf) {
        return yield* fail(
          `Future operating cost evidence on ${sessionEv.sessionDate} in arm ${armReg.armId}: ${sessionEv.operatingCosts.asOf} > ${asOf}`,
        )
      }
      if (sessionEv.operatingCosts.asOf < calendarSession.closeAt) {
        addReason(
          'UNKNOWN_COST',
          `Operating cost evidence for ${armReg.armId} on ${sessionEv.sessionDate} ends before session close (${sessionEv.operatingCosts.asOf} < ${calendarSession.closeAt})`,
        )
      }
      const operatingInput = {
        ...sessionEv.operatingCosts,
        trading:
          tradingPnlMicros === null
            ? null
            : { netPnlAfterExecutionFeesMicros: tradingPnlMicros.toString(), sourceHash: financialSourceHash },
      }
      const operatingReport = yield* makeOperatingCostReport(
        inferenceBasis,
        operatingInput,
        sessionVerifiedSources,
      ).pipe(Result.mapError((cause) => new SystemAssessmentError({ message: 'Operating cost report failed', cause })))
      if (!operatingReport.fullyCosted) {
        addReason('UNKNOWN_COST', `Operating costs incomplete for ${armReg.armId} on ${sessionEv.sessionDate}`)
      }
      totalKnownOperatingCostMicros += BigInt(operatingReport.knownInvoicedOperatingCostMicros)

      const nonTradingFlows = transfers
        .filter((transfer) => transfer.kind === 'EXTERNAL_FUNDING' || transfer.kind === 'PASSIVE_YIELD')
        .toSorted(
          (a, b) => compareCodePoint(a.occurredAt, b.occurredAt) || compareCodePoint(a.transferId, b.transferId),
        )
      let flowIndex = 0
      let hasMissingMark = sortedMarks.length === 0
      const markValues: bigint[] = []
      if (sortedMarks.length === 0) {
        addReason('MISSING_MARK', `No marks recorded for ${armReg.armId} on ${sessionEv.sessionDate}`)
      } else {
        for (const mark of sortedMarks) {
          while (
            flowIndex < nonTradingFlows.length &&
            compareIntradayInstants(nonTradingFlows[flowIndex]!.occurredAt, mark.at) <= 0
          ) {
            cumulativeNonTradingFlowsMicros += BigInt(nonTradingFlows[flowIndex]?.amountMicros ?? '0')
            flowIndex++
          }
          if (mark.missingMark === true || mark.equityMicros === null) {
            hasMissingMark = true
            addReason('MISSING_MARK', `Mark ${mark.markId} is missing an equity value`)
          } else {
            markValues.push(BigInt(mark.equityMicros) - cumulativeNonTradingFlowsMicros)
          }
        }
        if (
          firstMark === undefined ||
          lastMark === undefined ||
          compareIntradayInstants(firstMark.at, calendarSession.openAt) !== 0 ||
          compareIntradayInstants(lastMark.at, calendarSession.closeAt) < 0
        ) {
          hasMissingMark = true
          addReason(
            'MISSING_MARK',
            `Session marks for ${armReg.armId} on ${sessionEv.sessionDate} must cover opening baseline (${calendarSession.openAt}) and closing boundary (${calendarSession.closeAt})`,
          )
        }
        if (!hasMissingMark && firstMark !== undefined && lastMark !== undefined) {
          const openAdjustedEquity = markValues[0]!
          const closeAdjustedEquity = markValues.at(-1)!
          let interSessionDelayedFees = 0n
          let inSessionDelayedFees = 0n
          let postLastMarkDelayedFeesBeforeNextOpen = 0n
          for (const fee of armDelayedFees) {
            if (fee.sessionIndex < index) {
              if (
                prevLastMarkAt !== undefined &&
                compareIntradayInstants(fee.incurredAt, prevLastMarkAt) > 0 &&
                compareIntradayInstants(fee.incurredAt, firstMark.at) <= 0
              ) {
                interSessionDelayedFees += fee.amountMicros
              } else if (
                compareIntradayInstants(fee.incurredAt, firstMark.at) > 0 &&
                compareIntradayInstants(fee.incurredAt, lastMark.at) <= 0
              ) {
                inSessionDelayedFees += fee.amountMicros
              }
            } else if (fee.sessionIndex === index) {
              if (compareIntradayInstants(fee.incurredAt, lastMark.at) <= 0) {
                inSessionDelayedFees += fee.amountMicros
              } else if (
                nextCalendarSession === undefined ||
                compareIntradayInstants(fee.incurredAt, nextCalendarSession.openAt) < 0
              ) {
                postLastMarkDelayedFeesBeforeNextOpen += fee.amountMicros
              }
            }
          }
          if (
            index > 0 &&
            prevCloseAdjustedEquity !== undefined &&
            openAdjustedEquity !== prevCloseAdjustedEquity - interSessionDelayedFees
          ) {
            return yield* fail(
              `Arm ${armReg.armId} session ${sessionEv.sessionDate} opening adjusted equity (${openAdjustedEquity}) does not reconcile with prior close (${prevCloseAdjustedEquity}) minus inter-session delayed fees (${interSessionDelayedFees})`,
            )
          }
          if (tradingPnlMicros !== null && !hasUnresolvedPartialFill) {
            const expectedMarkDelta =
              grossRealizedMicros +
              BigInt(sessionEv.closingUnrealizedPnlMicros ?? '0') -
              BigInt(sessionEv.openingUnrealizedPnlMicros ?? '0') -
              executionFeeMicros -
              inSessionDelayedFees
            if (closeAdjustedEquity - openAdjustedEquity !== expectedMarkDelta) {
              return yield* fail(
                `Arm ${armReg.armId} session ${sessionEv.sessionDate} adjusted equity change (${closeAdjustedEquity - openAdjustedEquity}) does not reconcile with trading P&L delta (${expectedMarkDelta})`,
              )
            }
          }
          if (postLastMarkDelayedFeesBeforeNextOpen > 0n) {
            markValues.push(closeAdjustedEquity - postLastMarkDelayedFeesBeforeNextOpen)
          }
          for (const equity of markValues) {
            if (armHighWaterMark === undefined || equity > armHighWaterMark) armHighWaterMark = equity
            const cumulativeDd = armHighWaterMark - equity
            if (cumulativeDd > maxArmDrawdown) maxArmDrawdown = cumulativeDd
          }
          prevLastMarkAt = lastMark.at
          prevCloseAdjustedEquity = closeAdjustedEquity
        }
      }
      while (flowIndex < nonTradingFlows.length) {
        cumulativeNonTradingFlowsMicros += BigInt(nonTradingFlows[flowIndex]?.amountMicros ?? '0')
        flowIndex++
      }
      prevClosingPositionCount = sessionEv.closingPositionCount
      prevClosingUnrealized = sessionEv.closingUnrealizedPnlMicros
      const risk = hasMissingMark ? null : markedRisk(markValues)
      if (risk !== null) {
        const sl = BigInt(risk.maximumSessionLossMicros)
        if (sl > maxArmSessionLoss) maxArmSessionLoss = sl
      }

      let exitEval: ExitEvaluationReport | null = null
      if (sessionEv.exitEvaluation !== undefined) {
        exitEval = yield* evaluateExitPolicyComparison(sessionEv.exitEvaluation, {
          asOf,
          sessionOpenAt: calendarSession.openAt,
          sessionCloseAt: calendarSession.closeAt,
        })
        if (exitEval.status === 'INCOMPLETE_DIVERGENT_PRICING_GAP') {
          addReason(
            'DIVERGENT_PRICING_GAP',
            `Exit evaluation stopped at pricing gap ${exitEval.stoppedAtEvidenceGapAt ?? 'unknown'}`,
          )
        }
      }

      let maxSymbolNotionalShareBps = 0
      let hhiNotionalBps = 0
      if (turnoverNotionalMicros > 0n) {
        let maxShare = 0n
        let hhi = 0n
        for (const notional of notionalBySymbol.values()) {
          const shareBps = (notional * 10_000n) / turnoverNotionalMicros
          if (shareBps > maxShare) maxShare = shareBps
          hhi += (shareBps * shareBps) / 10_000n
        }
        maxSymbolNotionalShareBps = Number(maxShare)
        hhiNotionalBps = Number(hhi)
      }

      const complete =
        reasons.length === 0 && operatingReport.netEconomicPnlMicros !== null && asOf >= calendarSession.closeAt
      sessionMetrics.push({
        sessionDate: sessionEv.sessionDate,
        complete,
        incompleteReasons: reasons,
        scheduledWorkCount: scheduledWork.length,
        missedWorkCount: scheduledWork.filter((work) => !work.completedOnTime).length,
        attemptCount: attempts.length,
        planCount: plans.length,
        judgmentCount: judgments.length,
        decisionCount: decisions.length,
        orderCount: orders.length,
        rejectedOrderCount,
        partialFillOrderCount,
        executionCount: executions.length,
        zeroTradeSession: executions.length === 0,
        tradingPnlMicros: tradingPnlMicros?.toString() ?? null,
        executionFeeMicros: executionFeeMicros.toString(),
        delayedFeeMicros: delayedFeeMicros.toString(),
        netTransferMicros: netTransferMicros.toString(),
        totalInferenceTariffMicros: unresolvedCallCount === 0 ? sessionTariffMicros.toString() : null,
        netEconomicPnlMicros: complete ? operatingReport.netEconomicPnlMicros : null,
        turnoverNotionalMicros: hasAbsentPrice ? null : turnoverNotionalMicros.toString(),
        slippageMicros: hasAbsentPrice ? null : slippageMicros.toString(),
        maxDrawdownMicros: risk?.maximumDrawdownMicros ?? null,
        maxSessionLossMicros: risk?.maximumSessionLossMicros ?? null,
        maxAdverseExcursionMicros: maxAdverseExcursion.toString(),
        concentration: {
          distinctTradedSymbols: notionalBySymbol.size,
          maxSymbolNotionalShareBps,
          hhiNotionalBps,
        },
        selectionFunnel: {
          alternativeExistsCount,
          reachedJevCount,
          changedDecisionCount: 0,
          filledCount: executions.length,
          displacedCount,
          unchangedWindowCount,
        },
        openingRangeSummary: {
          availableCount: openingRangeAvailable,
          unavailableCount: openingRangeUnavailable,
          earlyEntryUnchangedCount: openingRangeEarlyUnchanged,
        },
        operatingCostSummary: {
          fullyCosted: operatingReport.fullyCosted,
          knownInvoicedOperatingCostMicros: operatingReport.knownInvoicedOperatingCostMicros,
          totalOperatingCostMicros: operatingReport.totalOperatingCostMicros,
          categories: operatingReport.categories,
        },
        exitEvaluation: exitEval,
      })
    }

    const exclusionBreakdown = yield* summarizeExclusionBreakdown(allSymbolChecks)
    const complete = sessionMetrics.every((session) => session.complete)
    const netProfitSeries = complete ? sessionMetrics.map((session) => session.netEconomicPnlMicros ?? '0') : null
    const totalNetProfitMicros =
      netProfitSeries === null ? null : netProfitSeries.reduce((sum, value) => sum + BigInt(value), 0n).toString()

    return {
      armId: armReg.armId,
      role: armReg.role,
      protocolHash: armReg.policyMaterialHashes.protocolHash,
      accountId: armReg.accountId,
      runId: armEvidence.runId,
      complete,
      totalInferenceCalls,
      totalKnownOperatingCostMicros: totalKnownOperatingCostMicros.toString(),
      totalTariffCostMicros: totalTariffCostMicros.toString(),
      totalNetProfitMicros,
      maxDrawdownMicros: sessionMetrics.every((session) => session.maxDrawdownMicros !== null)
        ? maxArmDrawdown.toString()
        : null,
      maxSessionLossMicros: sessionMetrics.every((session) => session.maxSessionLossMicros !== null)
        ? maxArmSessionLoss.toString()
        : null,
      exclusionBreakdown,
      sessions: sessionMetrics,
      netProfitSeries,
      judgmentsByOpportunity,
      decisionsByOpportunity,
      filledSymbolsBySession,
      executionTimeline: executionTimeline.toSorted(
        (a, b) =>
          compareIntradayInstants(a.executedAt, b.executedAt) ||
          compareCodePoint(a.symbol, b.symbol) ||
          compareCodePoint(a.side, b.side) ||
          compareCodePoint(a.quantityAtoms, b.quantityAtoms) ||
          compareCodePoint(a.priceMicros ?? '', b.priceMicros ?? ''),
      ),
      firstPortfolioDivergenceCheck,
    }
  })

export const assessPolicyComparison = (
  input: unknown,
  expectedRegistrationHash: string,
  artifacts: ReadonlyMap<string, Uint8Array>,
) =>
  Result.gen(function* () {
    const evidence = yield* Schema.decodeUnknownResult(
      PolicyComparisonEvidenceSchema,
      strictParseOptions,
    )(input).pipe(
      Result.mapError((cause) => new SystemAssessmentError({ message: 'Invalid policy comparison evidence', cause })),
    )
    const { registration, registrationHash, sessions } = yield* validatePolicyComparisonRegistration(
      evidence.registration,
    )
    if (registrationHash !== expectedRegistrationHash) {
      return yield* fail('Policy comparison evidence differs from its pinned registration hash')
    }
    const verifyArtifact = (digest: string, label: string) => {
      const bytes = artifacts.get(digest)
      if (bytes === undefined) {
        return fail(`Missing ${label} artifact ${digest}`)
      }
      if (sha256(bytes) !== digest) {
        return fail(`Digest mismatch for ${label} artifact ${digest}`)
      }
      return Result.void
    }
    yield* verifyArtifact(registration.comparisonRule.minimumUsefulSourceHash, 'registered minimumUsefulSourceHash')
    for (const support of registration.comparisonRule.statisticalPlan.supports) {
      yield* verifyArtifact(support.sourceHash, 'registered statistical support')
    }
    let prospectiveAuthorityWitness:
      | 'PAIRED_INDEPENDENT_STORE_WITNESS_REFERENCED'
      | 'NOT_ESTABLISHED_OFFLINE_SIMULATION' = 'NOT_ESTABLISHED_OFFLINE_SIMULATION'
    if (registration.prospectiveQualification !== undefined) {
      const pq = registration.prospectiveQualification
      yield* verifyArtifact(pq.incumbentWitnessHash, 'prospective paired-store incumbent witness')
      yield* verifyArtifact(pq.pairSealHash, 'prospective paired-store pair-seal')
      prospectiveAuthorityWitness = 'PAIRED_INDEPENDENT_STORE_WITNESS_REFERENCED'
    }

    const expectedServingDigest = registration.arms.control.incumbentServingDigest
    if (expectedServingDigest !== undefined) {
      if (
        evidence.incumbentServingDigestAfter === undefined ||
        evidence.incumbentServingDigestAfter !== expectedServingDigest
      ) {
        return yield* fail('Candidate comparison mutated or omitted the incumbent serving digest')
      }
    }

    const runIds = [evidence.arms.control.runId, evidence.arms.treatment.runId]
    if (evidence.arms.rankOnly !== undefined) runIds.push(evidence.arms.rankOnly.runId)
    if (new Set(runIds).size !== runIds.length) {
      return yield* fail('Every comparison arm requires its own distinct isolated runId')
    }
    if ((registration.arms.rankOnly !== undefined) !== (evidence.arms.rankOnly !== undefined)) {
      return yield* fail('Rank-only arm presence must match between registration and evidence')
    }

    const allOperatingSessions = [
      ...evidence.arms.control.sessions.map((session) => session.operatingCosts),
      ...evidence.arms.treatment.sessions.map((session) => session.operatingCosts),
      ...(evidence.arms.rankOnly?.sessions.map((session) => session.operatingCosts) ?? []),
    ]
    yield* validateOperatingCostWindow(allOperatingSessions).pipe(
      Result.mapError((cause) => new SystemAssessmentError({ message: 'Invalid operating cost window', cause })),
    )

    const allocationRuleHash = yield* canonicalHashV1Result(costAttributionRule).pipe(
      Result.mapError((cause) => new SystemAssessmentError({ message: 'Cost rule hash failed', cause })),
    )
    const verifiedSources = new Set<string>([allocationRuleHash])
    for (const [digest, bytes] of artifacts.entries()) {
      if (sha256(bytes) === digest) {
        verifiedSources.add(digest)
      }
    }

    const control = yield* evaluateArm(
      registration.arms.control,
      evidence.arms.control,
      sessions,
      registration,
      evidence.asOf,
      allocationRuleHash,
      verifiedSources,
      artifacts,
    )
    const treatment = yield* evaluateArm(
      registration.arms.treatment,
      evidence.arms.treatment,
      sessions,
      registration,
      evidence.asOf,
      allocationRuleHash,
      verifiedSources,
      artifacts,
    )
    const rankOnly =
      registration.arms.rankOnly !== undefined && evidence.arms.rankOnly !== undefined
        ? yield* evaluateArm(
            registration.arms.rankOnly,
            evidence.arms.rankOnly,
            sessions,
            registration,
            evidence.asOf,
            allocationRuleHash,
            verifiedSources,
            artifacts,
          )
        : null

    const allOpportunityKeys = [
      ...new Set([...control.judgmentsByOpportunity.keys(), ...treatment.judgmentsByOpportunity.keys()]),
    ].toSorted(compareCodePoint)

    const requestDiffs = []
    let observedRequestDiffCount = 0
    let firstDecisionDivergenceAt: string | null = null
    let firstUnmatchedAt: string | null = null
    for (const key of allOpportunityKeys) {
      const c = control.judgmentsByOpportunity.get(key)
      const t = treatment.judgmentsByOpportunity.get(key)
      if (c === undefined || t === undefined) {
        observedRequestDiffCount++
        const unmatchedAt = (c ?? t)?.judgment.decisionCutoffAt
        if (unmatchedAt !== undefined && (firstUnmatchedAt === null || unmatchedAt < firstUnmatchedAt)) {
          firstUnmatchedAt = unmatchedAt
        }
        requestDiffs.push({
          opportunityKey: key,
          matched: false,
          questionsChanged: true,
          stateChanged: true,
          imagesChanged: true,
          requestChanged: true,
          decisionChanged: true,
          controlDecision: c?.judgment.decisionOutcome ?? null,
          treatmentDecision: t?.judgment.decisionOutcome ?? null,
        })
        continue
      }
      const questionsChanged = c.judgment.questionsHash !== t.judgment.questionsHash
      const stateChanged = c.judgment.stateHash !== t.judgment.stateHash
      const imagesChanged = !canonicalJsonEqualV1(c.judgment.imageReferences, t.judgment.imageReferences)
      const requestChanged = c.judgment.requestHash !== t.judgment.requestHash
      const decisionChanged = c.judgment.decisionOutcome !== t.judgment.decisionOutcome
      if (questionsChanged || stateChanged || imagesChanged || requestChanged) {
        observedRequestDiffCount++
      }
      if (
        decisionChanged &&
        (firstDecisionDivergenceAt === null || c.judgment.decisionCutoffAt < firstDecisionDivergenceAt)
      ) {
        firstDecisionDivergenceAt = c.judgment.decisionCutoffAt
      }
      requestDiffs.push({
        opportunityKey: key,
        matched: true,
        questionsChanged,
        stateChanged,
        imagesChanged,
        requestChanged,
        decisionChanged,
        controlDecision: c.judgment.decisionOutcome,
        treatmentDecision: t.judgment.decisionOutcome,
      })
    }

    let firstExecutionDivergenceAt: string | null = null
    const maxExecutions = Math.max(control.executionTimeline.length, treatment.executionTimeline.length)
    for (let i = 0; i < maxExecutions; i++) {
      const ce = control.executionTimeline[i]
      const te = treatment.executionTimeline[i]
      if (
        ce === undefined ||
        te === undefined ||
        ce.sessionDate !== te.sessionDate ||
        compareIntradayInstants(ce.executedAt, te.executedAt) !== 0 ||
        ce.symbol !== te.symbol ||
        ce.side !== te.side ||
        ce.quantityAtoms !== te.quantityAtoms ||
        ce.priceMicros !== te.priceMicros
      ) {
        if (ce !== undefined && te !== undefined) {
          firstExecutionDivergenceAt =
            compareIntradayInstants(ce.executedAt, te.executedAt) <= 0 ? ce.executedAt : te.executedAt
        } else {
          firstExecutionDivergenceAt = (ce ?? te)?.executedAt ?? null
        }
        break
      }
    }

    const earliestCandidate = (a: string | null, b: string | null): string | null =>
      a === null ? b : b === null ? a : compareIntradayInstants(a, b) <= 0 ? a : b
    const firstDivergenceAt =
      earliestCandidate(firstExecutionDivergenceAt, firstUnmatchedAt) ?? firstDecisionDivergenceAt

    const fixedInputOpportunities = requestDiffs.filter((diff) => {
      if (!diff.matched) return false
      if (firstDivergenceAt === null) return true
      const c = control.judgmentsByOpportunity.get(diff.opportunityKey)
      const cutoff = c?.judgment.decisionCutoffAt
      return cutoff === undefined ? false : compareIntradayInstants(cutoff, firstDivergenceAt) <= 0
    })
    const postDivergenceOpportunityCount = requestDiffs.length - fixedInputOpportunities.length

    const incompleteReasons = [
      ...control.sessions.flatMap((session) => session.incompleteReasons),
      ...treatment.sessions.flatMap((session) => session.incompleteReasons),
      ...(rankOnly?.sessions.flatMap((session) => session.incompleteReasons) ?? []),
    ]
    const allArms = [control, treatment, ...(rankOnly === null ? [] : [rankOnly])]
    const finalCloseAt = sessions.at(-1)?.closeAt ?? ''
    const allComplete =
      evidence.asOf >= finalCloseAt &&
      incompleteReasons.length === 0 &&
      allArms.every((arm) => arm.complete && arm.netProfitSeries !== null)

    const hasExitTreatmentActivation =
      registration.experimentKind === 'EXIT_MANAGEMENT' &&
      treatment.sessions.some((session, index) => {
        const tExit = session.exitEvaluation
        const cExit = control.sessions[index]?.exitEvaluation ?? null
        if (tExit === null) return false
        if (cExit === null) {
          return (
            tExit.acceptedExitCount > 0 ||
            tExit.usableAdviceCount > 0 ||
            (tExit.netEarlyExitEffectMicros !== null && tExit.netEarlyExitEffectMicros !== '0')
          )
        }
        return (
          tExit.acceptedExitCount !== cExit.acceptedExitCount ||
          tExit.usableAdviceCount !== cExit.usableAdviceCount ||
          tExit.givebackAvoidedMicros !== cExit.givebackAvoidedMicros ||
          tExit.gainsMissedByEarlyExitMicros !== cExit.gainsMissedByEarlyExitMicros ||
          tExit.netEarlyExitEffectMicros !== cExit.netEarlyExitEffectMicros
        )
      })
    const inconclusiveFlags: string[] = []
    if (evidence.asOf < finalCloseAt) inconclusiveFlags.push('CALENDAR_NOT_CLOSED')
    if (incompleteReasons.length > 0) inconclusiveFlags.push('INCOMPLETE_EVIDENCE')
    if (
      registration.experimentKind !== 'PLUMBING_IDENTICAL_ARM' &&
      observedRequestDiffCount === 0 &&
      !hasExitTreatmentActivation
    ) {
      inconclusiveFlags.push('UNCHANGED_TREATMENT')
    }

    let statisticalComparison: {
      readonly denominator: string
      readonly alpha: { readonly numerator: string; readonly denominator: string }
      readonly claimCount: number
      readonly pairedVsControl: ReturnType<typeof conditionalBound>
      readonly pairedVsRankOnly: ReturnType<typeof conditionalBound> | null
    } | null = null
    let checks: {
      readonly pairedExceedsMinimumUsefulImprovement: boolean
      readonly positiveTreatmentNetProfit: boolean
      readonly withinRiskLimits: boolean
      readonly withinBudget: boolean
    } | null = null

    if (allComplete && control.netProfitSeries !== null && treatment.netProfitSeries !== null) {
      const claimCount = Math.max(allArms.length, registration.registeredClaimCount)
      const k = BigInt(registration.attemptIndex)
      const denominator = 20n * k * (k + 1n) * BigInt(claimCount)
      const statPlan: ConditionalStatisticalPlan<ComparisonArmId> = registration.comparisonRule.statisticalPlan
      const supportFor = (armId: ComparisonArmId) => statPlan.supports.find((support) => support.policy === armId)
      const cSupport = supportFor('CONTROL')
      const tSupport = supportFor('TREATMENT')
      const rSupport = rankOnly === null ? undefined : supportFor('RANK_ONLY')

      const cVals = control.netProfitSeries.map(BigInt)
      const tVals = treatment.netProfitSeries.map(BigInt)
      const rVals = rankOnly?.netProfitSeries?.map(BigInt) ?? null

      if (cSupport !== undefined && tSupport !== undefined) {
        const cLow = BigInt(cSupport.lowerMicros)
        const cHigh = BigInt(cSupport.upperMicros)
        const tLow = BigInt(tSupport.lowerMicros)
        const tHigh = BigInt(tSupport.upperMicros)
        const outOfSupport =
          cVals.some((v) => v < cLow || v > cHigh) ||
          tVals.some((v) => v < tLow || v > tHigh) ||
          (rVals !== null &&
            rSupport !== undefined &&
            rVals.some((v) => v < BigInt(rSupport.lowerMicros) || v > BigInt(rSupport.upperMicros)))
        if (outOfSupport) {
          inconclusiveFlags.push('STATISTICAL_SUPPORT_VIOLATED')
        } else {
          const diffsVsControl = tVals.map((value, index) => value - (cVals[index] ?? 0n))
          const pairedVsControl = conditionalBound(diffsVsControl, tLow - cHigh, tHigh - cLow, denominator)
          const pairedVsRankOnly =
            rVals !== null && rSupport !== undefined
              ? conditionalBound(
                  tVals.map((value, index) => value - (rVals[index] ?? 0n)),
                  tLow - BigInt(rSupport.upperMicros),
                  tHigh - BigInt(rSupport.lowerMicros),
                  denominator,
                )
              : null
          statisticalComparison = {
            denominator: denominator.toString(),
            alpha: { numerator: '1', denominator: denominator.toString() },
            claimCount,
            pairedVsControl,
            pairedVsRankOnly,
          }
          const minUsefulTotal =
            BigInt(registration.comparisonRule.minimumUsefulNetImprovementPerSessionMicros) * BigInt(sessions.length)
          const treatmentTotal = BigInt(treatment.totalNetProfitMicros ?? '0')
          const combinedKnownCost = allArms.reduce((sum, arm) => sum + BigInt(arm.totalKnownOperatingCostMicros), 0n)
          const treatmentRiskOk =
            treatment.maxDrawdownMicros !== null &&
            treatment.maxSessionLossMicros !== null &&
            BigInt(treatment.maxDrawdownMicros) <= BigInt(registration.arms.treatment.riskPolicy.maxDrawdownMicros) &&
            BigInt(treatment.maxSessionLossMicros) <= BigInt(registration.arms.treatment.riskPolicy.maxDailyLossMicros)
          checks = {
            pairedExceedsMinimumUsefulImprovement: BigInt(pairedVsControl.lowerSumMicros) > minUsefulTotal,
            positiveTreatmentNetProfit: treatmentTotal > 0n,
            withinRiskLimits: treatmentRiskOk,
            withinBudget: combinedKnownCost <= BigInt(registration.comparisonRule.stoppingRule.maximumBudgetMicros),
          }
        }
      }
    }

    let verdict: 'PLUMBING_ONLY' | 'INCONCLUSIVE' | 'TREATMENT_SUPPORTED_RESEARCH_ONLY' | 'KEEP_INCUMBENT'
    let recommendedAction: 'PLUMBING_VERIFIED_ONLY' | 'KEEP_INCUMBENT' | 'QUALIFY_PROSPECTIVELY_BEFORE_SERVING'
    if (inconclusiveFlags.length > 0 || checks === null) {
      verdict = 'INCONCLUSIVE'
      recommendedAction = 'KEEP_INCUMBENT'
    } else if (registration.experimentKind === 'PLUMBING_IDENTICAL_ARM') {
      verdict = 'PLUMBING_ONLY'
      recommendedAction = 'PLUMBING_VERIFIED_ONLY'
    } else if (
      checks.pairedExceedsMinimumUsefulImprovement &&
      checks.positiveTreatmentNetProfit &&
      checks.withinRiskLimits &&
      checks.withinBudget
    ) {
      verdict = 'TREATMENT_SUPPORTED_RESEARCH_ONLY'
      recommendedAction = 'QUALIFY_PROSPECTIVELY_BEFORE_SERVING'
    } else {
      verdict = 'KEEP_INCUMBENT'
      recommendedAction = 'KEEP_INCUMBENT'
    }

    const treatmentChangedBySession = new Map<string, number>()
    for (const diff of requestDiffs) {
      if (!diff.matched || !diff.decisionChanged) continue
      const sessionDate = control.judgmentsByOpportunity.get(diff.opportunityKey)?.sessionDate
      if (sessionDate !== undefined) {
        treatmentChangedBySession.set(sessionDate, (treatmentChangedBySession.get(sessionDate) ?? 0) + 1)
      }
    }
    const rankOnlyChangedBySession = new Map<string, number>()
    if (rankOnly !== null) {
      for (const [key, rEntry] of rankOnly.judgmentsByOpportunity.entries()) {
        const cEntry = control.judgmentsByOpportunity.get(key)
        if (cEntry !== undefined && cEntry.judgment.decisionOutcome !== rEntry.judgment.decisionOutcome) {
          rankOnlyChangedBySession.set(cEntry.sessionDate, (rankOnlyChangedBySession.get(cEntry.sessionDate) ?? 0) + 1)
        }
      }
    }

    const projectArm = (
      arm: Result.Result.Success<ReturnType<typeof evaluateArm>>,
      changedBySession?: ReadonlyMap<string, number>,
    ) => ({
      armId: arm.armId,
      role: arm.role,
      protocolHash: arm.protocolHash,
      accountId: arm.accountId,
      runId: arm.runId,
      complete: arm.complete,
      totalInferenceCalls: arm.totalInferenceCalls,
      totalKnownOperatingCostMicros: arm.totalKnownOperatingCostMicros,
      totalTariffCostMicros: arm.totalTariffCostMicros,
      totalNetProfitMicros: arm.totalNetProfitMicros,
      maxDrawdownMicros: arm.maxDrawdownMicros,
      maxSessionLossMicros: arm.maxSessionLossMicros,
      exclusionBreakdown: arm.exclusionBreakdown,
      sessions: arm.sessions.map((session) => ({
        ...session,
        selectionFunnel: {
          ...session.selectionFunnel,
          changedDecisionCount: changedBySession?.get(session.sessionDate) ?? 0,
        },
      })),
    })

    const reportBody = {
      schemaVersion: 'bayn.jev-policy-comparison-report.v1' as const,
      scope: 'RESEARCH_ONLY' as const,
      prospectiveAuthorityWitness,
      experimentKind: registration.experimentKind,
      registrationHash,
      asOf: evidence.asOf,
      registeredSessionCount: sessions.length,
      verdict,
      recommendedAction,
      inconclusiveFlags,
      incompleteReasons,
      checks,
      statisticalComparison,
      requestDiffSummary: {
        totalOpportunities: requestDiffs.length,
        observedRequestDiffCount,
        diffs: requestDiffs,
      },
      studySplit: {
        firstDivergenceAt,
        fixedInputQuestionStudyOpportunityCount: fixedInputOpportunities.length,
        isolatedPortfolioOutcomeOpportunityCount: postDivergenceOpportunityCount,
        sharedAccountSimulation: false as const,
      },
      arms: {
        control: projectArm(control),
        treatment: projectArm(treatment, treatmentChangedBySession),
        ...(rankOnly === null ? {} : { rankOnly: projectArm(rankOnly, rankOnlyChangedBySession) }),
      },
    }
    const reportHash = yield* canonicalHashV1Result(reportBody).pipe(
      Result.mapError((cause) => new SystemAssessmentError({ message: 'Comparison report hash failed', cause })),
    )
    return { ...reportBody, reportHash }
  })

export {
  classifyOpeningRangePosition,
  evaluateExitPolicyComparison,
  ExclusionDisposition,
  NoXenonProposalReason,
  summarizeExclusionBreakdown,
}
