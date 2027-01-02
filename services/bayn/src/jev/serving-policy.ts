import { Result, Schema } from 'effect'

import { BAYN_XENON_OBSERVED_RANKING_FLAG_KEY, BAYN_XENON_TRIPLE_RISK_FLAG_KEY } from '../feature-flags/catalog'
import { canonicalHashV1Result, sha256 } from '../hash'
import {
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  Sha256Schema,
  StrictNonEmptyStringSchema,
  SymbolSchema,
} from '../schemas'
import { OBSERVED_P2_RANKING_CONFIG } from '../strategy/xenon-intraday-core/observed-ranking'
import { XENON_ORDER_TAGS } from '../strategy/xenon-intraday-core/signals'
import { jevModel } from './contract'
import {
  JEV_EXIT_ADVICE_CHOICE_COMPANION_NOULS,
  JEV_EXIT_ADVICE_QUESTION_NAMES,
  jevExitAdvicePolicyHash,
} from './exit-advice-policy'
import { defaultSessionReentryPolicy } from './session-reentry-policy'
import { incumbentXenonPolicyDescriptor, type IncumbentXenonSetupSpec } from './setups/incumbent-policy'
import { lookupSetupByTag, requireSetupByTag, resolveSetupGroupConflicts } from './setups/registry'
import {
  v57ShortLiquidityGatePolicy,
  v59XenonTradeAnchoredEntryPolicy,
  v60EntryDriftPolicy,
  v60PortfolioRiskPolicy,
  v60XenonAdmissionPolicy,
  XENON_V59_GRACE_ANTI_CHASE_MAX_DRIFT_BPS,
} from './v47-equity-policy'
import { v60OrderFlowXenonJevPolicyHash } from './v59-xenon-prompt'
import {
  BENCHMARK_SESSION_VWAP_NEUTRAL_BAND_BPS,
  MarketContextWithBenchmarkTechnicalSchema,
  WEBULL_IEX_CLOSE_ALIGNED_MAX_BPS,
  XENON_BENCHMARK_TECHNICAL_EVIDENCE_SCHEMA_VERSION,
} from './xenon-market-context'
import { ObservedMarketSchema } from './xenon-observed-market'
import { XENON_COMPLETED_ORDER_FLOW_SCHEMA_VERSION } from './xenon-order-flow'
import { PEER_CONTEXT_CONFIG, PeerContextSchema } from './xenon-peer-context'
import { TaSignalsContextSchema, XENON_TA_SIGNALS_EVIDENCE_SCHEMA_VERSION } from './xenon-ta-signals'
import { TapeContextWithOrderFlowSchema } from './xenon-tape-context'

export const JEV_SERVING_POLICY_SCHEMA_VERSION = 'bayn.jev-serving-policy.v1' as const
export const JEV_SERVING_CONFLICT_RESOLUTION = 'INCUMBENT_PRIORITY_TIE_ABSTAIN_PRESERVE_PAIRS' as const

export const JevSetupVersionSnapshotSchema = Schema.Struct({
  setupId: StrictNonEmptyStringSchema,
  family: Schema.Literals(['OPENING_DIRECTIONAL', 'OPENING_PAIR', 'ROLLING']),
  version: StrictNonEmptyStringSchema,
  /** Independent of deployment git revision; changes only when setup behavior changes. */
  behaviorHash: Sha256Schema,
  parameterHash: Sha256Schema,
  versionHash: Sha256Schema,
})
export type JevSetupVersionSnapshot = typeof JevSetupVersionSnapshotSchema.Type

const FixedMinuteRuleSchema = Schema.Struct({
  minute: NonNegativeIntegerSchema,
  requireFlattenMarginAtLeast: Schema.optionalKey(NonNegativeIntegerSchema),
  requireOpenBeforeMax: Schema.optionalKey(PositiveIntegerSchema),
  blockIfRollingPastLimit: Schema.optionalKey(Schema.Boolean),
})

const RollingScheduleRuleSchema = Schema.Struct({
  firstMinute: NonNegativeIntegerSchema,
  intervalMinutes: PositiveIntegerSchema,
  lookbackMinutes: PositiveIntegerSchema,
  minimumMinutesBeforeFlatten: NonNegativeIntegerSchema,
  latestExitMinute: PositiveIntegerSchema,
})

const SessionScheduleSnapshotSchema = Schema.Struct({
  fixedMinutes: Schema.Array(FixedMinuteRuleSchema),
  rolling: Schema.NullOr(RollingScheduleRuleSchema),
  graceMinutes: Schema.Literals([0, 2]),
  hardFlatBeforeCloseMinutes: NonNegativeIntegerSchema,
  concurrentWindowRule: Schema.Literals([
    'SAME_WINDOW_ONLY',
    'ALLOW_PRIOR_OPENING_FOR_REBALANCE',
    'ALWAYS_ALLOW_ROLLING',
  ]),
  allowConcurrentWhenOriginMinutes: Schema.optionalKey(Schema.Array(NonNegativeIntegerSchema)),
})

const ReviewedQuestionsSnapshotSchema = Schema.Struct({
  questionSetId: StrictNonEmptyStringSchema,
  questionNames: Schema.Array(StrictNonEmptyStringSchema).check(Schema.isMinLength(1)),
})

export const JevBoundSetupSnapshotSchema = Schema.Struct({
  ref: JevSetupVersionSnapshotSchema,
  priority: PositiveIntegerSchema,
  requiresCompletePair: Schema.Boolean,
  legTags: Schema.Array(Schema.Literals(XENON_ORDER_TAGS)).check(Schema.isMinLength(1), Schema.isUnique()),
  symbols: Schema.Array(SymbolSchema).check(Schema.isMinLength(1), Schema.isUnique()),
  schedule: SessionScheduleSnapshotSchema,
  inputs: Schema.Struct({
    requiredPriorSessions: NonNegativeIntegerSchema,
    requiredLookbackMinutes: NonNegativeIntegerSchema,
    requiresOpeningHistory: Schema.Boolean,
    requiresObservedQuotes: Schema.Boolean,
    requiresOrderFlow: Schema.Boolean,
  }),
  entryQuestions: ReviewedQuestionsSnapshotSchema,
  management: Schema.Struct({
    ruleId: StrictNonEmptyStringSchema,
    policyHash: Sha256Schema,
  }),
  exitQuestions: ReviewedQuestionsSnapshotSchema,
})
export type JevBoundSetupSnapshot = typeof JevBoundSetupSnapshotSchema.Type

const JevServingPolicyMaterialSchema = Schema.Struct({
  schemaVersion: Schema.Literal(JEV_SERVING_POLICY_SCHEMA_VERSION),
  model: Schema.Literal(jevModel),
  conflictResolution: Schema.Literal(JEV_SERVING_CONFLICT_RESOLUTION),
  compiledPolicyVersionHash: Sha256Schema,
  maxAdmittedGroupsPerBatch: PositiveIntegerSchema,
  maxAdmittedLegsPerBatch: PositiveIntegerSchema,
  orderedSetups: Schema.Array(JevBoundSetupSnapshotSchema).check(Schema.isMinLength(1)),
  orderFlowHash: Sha256Schema,
  basketPolicyHash: Sha256Schema,
  riskPolicyHash: Sha256Schema,
  entryQuestionsHash: Sha256Schema,
  entryRulesHash: Sha256Schema,
  exitQuestionsHash: Sha256Schema,
  exitAdvicePolicyHash: Sha256Schema,
})

export const JevServingPolicySchema = Schema.Struct({
  ...JevServingPolicyMaterialSchema.fields,
  policyHash: Sha256Schema,
}).check(
  Schema.makeFilter((policy) => {
    const issues: Schema.FilterIssue[] = []
    const seenIds = new Set<string>()
    let previousPriority = Number.POSITIVE_INFINITY
    for (const [index, setup] of policy.orderedSetups.entries()) {
      if (seenIds.has(setup.ref.setupId)) {
        issues.push({
          path: ['orderedSetups', index, 'ref', 'setupId'],
          issue: 'serving setups must have unique setupId values',
        })
      }
      seenIds.add(setup.ref.setupId)
      if (setup.priority >= previousPriority) {
        issues.push({
          path: ['orderedSetups', index, 'priority'],
          issue: 'ordered serving setups must have strictly descending priority values (higher wins)',
        })
      }
      previousPriority = setup.priority
    }
    const { policyHash, ...material } = policy
    const expected = canonicalHashV1Result(material)
    if (Result.isFailure(expected) || expected.success !== policyHash) {
      issues.push({ path: ['policyHash'], issue: 'must match canonical hash of the serving policy material' })
    }
    return issues
  }),
)
export type JevServingPolicy = typeof JevServingPolicySchema.Type

const incumbentOrderFlowSemantics = Object.freeze({
  market: Object.freeze(Object.keys(MarketContextWithBenchmarkTechnicalSchema.fields).sort()),
  closeToleranceBps: Number(WEBULL_IEX_CLOSE_ALIGNED_MAX_BPS),
  benchmarkVwapNeutralBandBps: Number(BENCHMARK_SESSION_VWAP_NEUTRAL_BAND_BPS),
  benchmarkTechnicalSchemaVersion: XENON_BENCHMARK_TECHNICAL_EVIDENCE_SCHEMA_VERSION,
  tape: Object.freeze(Object.keys(TapeContextWithOrderFlowSchema.fields).sort()),
  tapeSemantics: 'DIRECTIONAL_DISJOINT_ORDERED_PRINT_WITH_SAMPLED_5S_FLOW_V1' as const,
  openingPairSleeveFamily: 'OPENING_MOMENTUM_PAIR' as const,
  orderFlowSchemaVersion: XENON_COMPLETED_ORDER_FLOW_SCHEMA_VERSION,
  taSignals: Object.freeze(Object.keys(TaSignalsContextSchema.fields).sort()),
  taSignalsEvidenceSchemaVersion: XENON_TA_SIGNALS_EVIDENCE_SCHEMA_VERSION,
  peers: Object.freeze(Object.keys(PeerContextSchema.fields).sort()),
  peerSelection: PEER_CONTEXT_CONFIG,
  observedMarketFacts: Object.freeze(Object.keys(ObservedMarketSchema.fields).sort()),
})

const incumbentBasketPolicy = Object.freeze({
  opening: 'COMPLETE_PARTNER_OR_UNWIND_V1' as const,
  rolling: 'RECONCILE_ORIGIN_AND_TERMINAL_FILLS_V1' as const,
  orderTags: XENON_ORDER_TAGS,
  graceMinutes: 2 as const,
  graceAntiChaseMaxDriftBps: XENON_V59_GRACE_ANTI_CHASE_MAX_DRIFT_BPS,
})

const incumbentEntryRules = Object.freeze({
  vetoes: Object.freeze([
    'RED_FLAG_VETO',
    'UNREADABLE_CHART',
    'REGIME_EXHAUSTION',
    'THESIS_UNSUPPORTED',
    'MIDDLE_BAND_UNCERTAIN',
    'BIMODAL_SCORE_RISK',
  ]),
  admission: v60XenonAdmissionPolicy,
  basketExecution: incumbentBasketPolicy,
  stopBudget: 'STOP_LIMIT_WITH_EXIT_COSTS' as const,
  tradeAnchoredEntryPolicy: v59XenonTradeAnchoredEntryPolicy,
  shortLiquidityGatePolicy: v57ShortLiquidityGatePolicy,
  entryDrift: v60EntryDriftPolicy,
  sessionReentry: defaultSessionReentryPolicy,
  scaledSizing: Object.freeze({
    tripleRiskFlagKey: BAYN_XENON_TRIPLE_RISK_FLAG_KEY,
    baselineRiskMultiplier: 1 as const,
    tripleRiskMultiplier: 3 as const,
    baselineEntryRiskBudgetBps: 70 as const,
    tripleEntryRiskBudgetBps: 210 as const,
  }),
  observedRanking: Object.freeze({
    flagKey: BAYN_XENON_OBSERVED_RANKING_FLAG_KEY,
    defaultFlagEnabled: false as const,
    selection: OBSERVED_P2_RANKING_CONFIG,
  }),
})

const incumbentExitQuestions = Object.freeze({
  schemaVersion: 'bayn.jev-exit-advice-questions.v1' as const,
  model: jevModel,
  questionNames: JEV_EXIT_ADVICE_QUESTION_NAMES,
  companionNouls: JEV_EXIT_ADVICE_CHOICE_COMPANION_NOULS,
})

const normalizePolicyJson = (value: unknown): unknown => {
  if (typeof value === 'bigint') return value.toString()
  if (Array.isArray(value)) return value.map(normalizePolicyJson)
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalizePolicyJson(item)]))
  }
  return value
}

const incumbentOrderFlowHash = Result.getOrThrow(canonicalHashV1Result(incumbentOrderFlowSemantics))
const incumbentBasketPolicyHash = Result.getOrThrow(canonicalHashV1Result(incumbentBasketPolicy))
const incumbentRiskPolicyHash = Result.getOrThrow(canonicalHashV1Result(v60PortfolioRiskPolicy))
const incumbentExitQuestionsHash = Result.getOrThrow(canonicalHashV1Result(incumbentExitQuestions))
const incumbentEntryRulesHash = Result.getOrThrow(canonicalHashV1Result(normalizePolicyJson(incumbentEntryRules)))

const toIncumbentFamily = (family: string): 'OPENING_DIRECTIONAL' | 'OPENING_PAIR' | 'ROLLING' => {
  if (family === 'OPENING_DIRECTIONAL' || family === 'OPENING_PAIR' || family === 'ROLLING') return family
  throw new Error(`Unsupported incumbent serving setup family: ${family}`)
}

const snapshotSetupDefinition = (setup: IncumbentXenonSetupSpec): JevBoundSetupSnapshot =>
  Object.freeze({
    ref: Object.freeze({
      setupId: setup.ref.setupId,
      family: toIncumbentFamily(setup.ref.family),
      version: setup.ref.version,
      behaviorHash: setup.ref.behaviorHash,
      parameterHash: setup.ref.parameterHash,
      versionHash: setup.ref.versionHash,
    }),
    priority: setup.priority,
    requiresCompletePair: setup.requiresCompletePair,
    legTags: Object.freeze([...setup.tags]),
    symbols: Object.freeze([...setup.inputs.symbols]),
    schedule: Object.freeze({
      fixedMinutes: Object.freeze(
        setup.schedule.fixedMinutes.map((fixed) =>
          Object.freeze({
            minute: fixed.minute,
            ...(fixed.requireFlattenMarginAtLeast !== undefined
              ? { requireFlattenMarginAtLeast: fixed.requireFlattenMarginAtLeast }
              : {}),
            ...(fixed.requireOpenBeforeMax !== undefined ? { requireOpenBeforeMax: fixed.requireOpenBeforeMax } : {}),
            ...(fixed.blockIfRollingPastLimit !== undefined
              ? { blockIfRollingPastLimit: fixed.blockIfRollingPastLimit }
              : {}),
          }),
        ),
      ),
      rolling: setup.schedule.rolling === null ? null : Object.freeze({ ...setup.schedule.rolling }),
      graceMinutes: setup.schedule.graceMinutes,
      hardFlatBeforeCloseMinutes: setup.schedule.hardFlatBeforeCloseMinutes,
      concurrentWindowRule: setup.schedule.concurrentWindowRule,
      ...(setup.schedule.allowConcurrentWhenOriginMinutes !== undefined
        ? { allowConcurrentWhenOriginMinutes: Object.freeze([...setup.schedule.allowConcurrentWhenOriginMinutes]) }
        : {}),
    }),
    inputs: Object.freeze({
      requiredPriorSessions: setup.inputs.requiredPriorSessions,
      requiredLookbackMinutes: setup.inputs.requiredLookbackMinutes,
      requiresOpeningHistory: setup.inputs.requiresOpeningHistory,
      requiresObservedQuotes: setup.inputs.requiresObservedQuotes,
      requiresOrderFlow: setup.inputs.requiresOrderFlow,
    }),
    entryQuestions: Object.freeze({
      questionSetId: setup.entry.questions.questionSetId,
      questionNames: Object.freeze([...setup.entry.questions.questionNames]),
    }),
    management: Object.freeze({
      ruleId: setup.management.ruleId,
      policyHash: setup.management.policyHash,
    }),
    exitQuestions: Object.freeze({
      questionSetId: setup.exit.questions.questionSetId,
      questionNames: Object.freeze([...setup.exit.questions.questionNames]),
    }),
  })

const incumbentServingPolicyMaterial: typeof JevServingPolicyMaterialSchema.Type = Object.freeze({
  schemaVersion: JEV_SERVING_POLICY_SCHEMA_VERSION,
  model: jevModel,
  conflictResolution: JEV_SERVING_CONFLICT_RESOLUTION,
  compiledPolicyVersionHash: incumbentXenonPolicyDescriptor.policyVersionHash,
  maxAdmittedGroupsPerBatch: incumbentXenonPolicyDescriptor.maxAdmittedGroupsPerBatch,
  maxAdmittedLegsPerBatch: incumbentXenonPolicyDescriptor.maxAdmittedLegsPerBatch,
  orderedSetups: Object.freeze(incumbentXenonPolicyDescriptor.setups.map(snapshotSetupDefinition)),
  orderFlowHash: incumbentOrderFlowHash,
  basketPolicyHash: incumbentBasketPolicyHash,
  riskPolicyHash: incumbentRiskPolicyHash,
  entryQuestionsHash: v60OrderFlowXenonJevPolicyHash,
  entryRulesHash: incumbentEntryRulesHash,
  exitQuestionsHash: incumbentExitQuestionsHash,
  exitAdvicePolicyHash: jevExitAdvicePolicyHash,
})

export const incumbentJevServingPolicy: JevServingPolicy = Object.freeze({
  ...incumbentServingPolicyMaterial,
  policyHash: Result.getOrThrow(canonicalHashV1Result(incumbentServingPolicyMaterial)),
})

/** Historical behavior marker retained strictly for v38..v60 readback and replay parity. */
export const retainedFixedBehaviorHash = sha256('bayn.candidate-chart-entry.behavior.v1')

/** Successor behavior hash derived from the complete ordered serving setup policy. */
export const jevServingBehaviorHash = sha256(`bayn.jev-serving-behavior.v2:${incumbentJevServingPolicy.policyHash}`)

export const jevBehaviorHashForProtocol = (protocol: { readonly schemaVersion: string }): string =>
  protocol.schemaVersion === 'bayn.jev.protocol.v61' ? jevServingBehaviorHash : retainedFixedBehaviorHash

export { incumbentXenonPolicyDescriptor, lookupSetupByTag, requireSetupByTag, resolveSetupGroupConflicts }
