import { BAYN_XENON_OBSERVED_RANKING_FLAG_KEY, BAYN_XENON_TRIPLE_RISK_FLAG_KEY } from '../feature-flags/catalog'
import { OBSERVED_P2_RANKING_CONFIG } from '../strategy/xenon-intraday-core/observed-ranking'
import { defaultSessionReentryPolicy } from './session-reentry-policy'
import {
  BENCHMARK_SESSION_VWAP_NEUTRAL_BAND_BPS,
  MarketContextSchema,
  MarketContextWithBenchmarkTechnicalSchema,
  WEBULL_IEX_CLOSE_ALIGNED_MAX_BPS,
  XENON_BENCHMARK_TECHNICAL_EVIDENCE_SCHEMA_VERSION,
} from './xenon-market-context'
import { TapeContextSchema, TapeContextWithOrderFlowSchema } from './xenon-tape-context'
import { PeerContextSchema, PEER_CONTEXT_CONFIG } from './xenon-peer-context'
import { ObservedMarketSchema } from './xenon-observed-market'
import { XENON_COMPLETED_ORDER_FLOW_SCHEMA_VERSION } from './xenon-order-flow'
import { TaSignalsContextSchema, XENON_TA_SIGNALS_EVIDENCE_SCHEMA_VERSION } from './xenon-ta-signals'
import { Result, Schema } from 'effect'

import { BrokerEnvironment } from '../broker/identity'
import { maximumUnverifiedGap, openingContextMinutes } from './xenon-history'
import { ExecutionModelV6Schema } from '../execution-model-contract'
import { canonicalHashV1Result } from '../hash'
import { MarketKind } from '../instruments'
import { marketHistoryMinutes, marketQuoteMaximumAgeMs } from '../market-data/history'
import { IntradayCandidateEvidencePolicy } from '../market-data/intraday/model'
import { maximumIntradayObservationLagMs } from '../market-data/intraday/verification'
import { PositiveIntegerSchema, SymbolSchema, UnitIntervalSchema } from '../schemas'
import {
  intradayDecisionDelaySeconds,
  intradayExecutionModel,
  intradayLookbackMinutes,
  retainedIntradayExecutionModel,
} from '../strategy/intraday-market'
import { defaultXenonIntradayCorePolicy as xenon, rollingXenonSchedule } from '../strategy/xenon-intraday-core/policy'
import { compositeChartQuestionPolicy, retainedCompositeChartQuestionPolicy } from './chart-questions'
import { compositeEntryJudgmentPolicy, verifiedStopJudgmentPolicy } from './composite-questions'
import { JevContractError, jevModel, retainedJevModel, retainedJevModelV49 } from './contract'
import { entryJudgmentPolicy, retainedEntryJudgmentPolicy, symmetricEntryJudgmentPolicy } from './entry-questions'
import {
  CurrentJevMarketProfilesSchema,
  EquityOnlyJevMarketProfilesSchema,
  JevMarketProfilesSchema,
  V52EquityOnlyJevMarketProfilesSchema,
  currentEquityMarketProfile,
  currentJevCandidateSymbols,
  currentJevUniverse,
  jevUniverse,
} from './markets'
import {
  JEV_PROTOCOL_VERSIONS,
  jevProtocolDescriptor,
  jevProtocolRegistry,
  type JevCandidateSymbolRule,
  type JevEquityPolicyProfile,
  type JevMarketProfileKind,
  type JevProtocolDescriptor,
  type JevQuestionPolicyKind,
  type JevUniverseKind,
} from './protocol-registry'
import { retainedFilteredChartStages, retainedObservedChartStages } from './retained-chart-questions'
import { retainedMarketEntryJudgmentPolicy } from './retained-entry-questions'
import { shortEntryJudgmentPolicy, symmetricShortEntryJudgmentPolicy } from './short-entry-questions'
import { stagedChartQuestionPolicy } from './staged-chart-questions'
import {
  v47EquityPolicyHash,
  v51CandidateSymbols,
  v51EntryCutoffMinutesBeforeClose,
  v51EquityPolicyHash,
  v51IntradayExecutionModel,
  v52CandidateSymbols,
  v52EntryCutoffMinutesBeforeClose,
  v52EquityPolicyHash,
  v52IntradayExecutionModel,
  v52MaximumPositions,
  v53EntryMaxMinutesFromOpen,
  v53EquityPolicyHash,
  v54EquityPolicyHash,
  v55EquityPolicyHash,
  v56DecisionDelaySeconds,
  v56EquityPolicyHash,
  v56PortfolioRiskPolicy,
  v57EquityPolicyHash,
  v57ShortLiquidityGatePolicy,
  v58SafetyTakeProfitBps,
  v59XenonTradeAnchoredEntryPolicy,
  v60PortfolioRiskPolicy,
  v60XenonAdmissionPolicy,
  v60EntryDriftPolicy,
  XENON_V59_GRACE_ANTI_CHASE_MAX_DRIFT_BPS,
} from './v47-equity-policy'
import { supportsXenonTripleRiskSizing } from './protocol-features'
import { incumbentJevServingPolicy } from './serving-policy'
import { v59XenonJevCompletePolicyHash, v59XenonJevPolicyHash } from './v59-xenon-features'
import { v60OrderFlowXenonJevPolicyHash, v60XenonJevPolicyHash, type XenonQuestionSetVersion } from './v59-xenon-prompt'
import { v62PortfolioRiskPolicy, v62RiskPolicyBundle, v62RiskPolicyHash } from './v62-risk-policy'
import { v62XenonJevPolicyHash } from './v62-xenon-prompt'

export const hashCompositeQuestions = (instructions: string) =>
  canonicalHashV1Result({
    chart: compositeChartQuestionPolicy,
    jev: { ...verifiedStopJudgmentPolicy, instructions },
  })

export const compositeQuestionPolicyHash = Result.getOrThrow(
  canonicalHashV1Result({
    chart: retainedCompositeChartQuestionPolicy,
    jev: { ...compositeEntryJudgmentPolicy, model: retainedJevModelV49 },
  }),
)

export const retainedVerifiedStopQuestionPolicyHash = Result.getOrThrow(
  canonicalHashV1Result({
    chart: retainedCompositeChartQuestionPolicy,
    jev: { ...verifiedStopJudgmentPolicy, model: retainedJevModelV49 },
  }),
)

export const verifiedStopQuestionPolicyHash = Result.getOrThrow(
  hashCompositeQuestions(verifiedStopJudgmentPolicy.instructions),
)

export const entryQuestionPolicyHash = Result.getOrThrow(
  canonicalHashV1Result({ chart: stagedChartQuestionPolicy, jev: entryJudgmentPolicy }),
)

export const longShortQuestionPolicyHash = Result.getOrThrow(
  canonicalHashV1Result({
    chart: stagedChartQuestionPolicy,
    jev: entryJudgmentPolicy,
    short: shortEntryJudgmentPolicy,
  }),
)

export const symmetricQuestionPolicyHash = Result.getOrThrow(
  canonicalHashV1Result({
    chart: stagedChartQuestionPolicy,
    jev: symmetricEntryJudgmentPolicy,
    short: symmetricShortEntryJudgmentPolicy,
  }),
)

export const observedQuestionPolicyHash = Result.getOrThrow(
  canonicalHashV1Result({
    chart: retainedObservedChartStages.stagedChartQuestionPolicy,
    jev: retainedEntryJudgmentPolicy,
  }),
)

export const retainedMarketQuestionPolicyHash = Result.getOrThrow(
  canonicalHashV1Result({
    chart: retainedFilteredChartStages.stagedChartQuestionPolicy,
    jev: retainedMarketEntryJudgmentPolicy,
  }),
)

export const v58EquityPolicyHash = Result.getOrThrow(
  canonicalHashV1Result({
    xenon,
    portfolioRisk: v56PortfolioRiskPolicy,
    brokerEnvironment: BrokerEnvironment.Sandbox,
    safetyTakeProfitBps: v58SafetyTakeProfitBps,
  }),
)

const morningV59EquityPolicy = Object.freeze({
  schemaVersion: 'bayn.v59-equity-policy.v1' as const,
  xenon,
  portfolioRisk: v56PortfolioRiskPolicy,
  brokerEnvironment: BrokerEnvironment.Sandbox,
  safetyTakeProfitBps: v58SafetyTakeProfitBps,
  ratchet: Object.freeze({ kind: 'DISABLED' as const }),
  xenonJevFilterPolicyHash: v59XenonJevPolicyHash,
  shortLiquidityGatePolicy: v57ShortLiquidityGatePolicy,
  tradeAnchoredEntryPolicy: v59XenonTradeAnchoredEntryPolicy,
  graceMinutes: 2 as const,
  graceAntiChaseMaxDriftBps: XENON_V59_GRACE_ANTI_CHASE_MAX_DRIFT_BPS,
})

export const morningV59EquityPolicyHash = Result.getOrThrow(canonicalHashV1Result(morningV59EquityPolicy))
const { entryMaxMinutesFromOpen: _morningLimit, ...sessionXenon } = xenon
const rollingV59EquityPolicy = Object.freeze({
  ...morningV59EquityPolicy,
  xenon: Object.freeze({ ...sessionXenon, rollingSchedule: rollingXenonSchedule }),
})
export const retainedRollingV59EquityPolicyHash = Result.getOrThrow(canonicalHashV1Result(rollingV59EquityPolicy))
const vetoV59EquityPolicy = Object.freeze({
  ...rollingV59EquityPolicy,
  admission: 'XENON_WITH_JEV_VETOES_V1',
  vetoes: Object.freeze(['RED_FLAG_VETO', 'UNREADABLE_CHART', 'REGIME_EXHAUSTION', 'TWO_PEAKS']),
  scoringPolicyHash: v59XenonJevCompletePolicyHash,
  openingContextMinutes,
  maximumUnverifiedGap,
})
export const retainedVetoV59EquityPolicyHash = Result.getOrThrow(canonicalHashV1Result(vetoV59EquityPolicy))
export const v59EquityPolicy = Object.freeze({
  ...vetoV59EquityPolicy,
  basketExecution: Object.freeze({
    opening: 'COMPLETE_PARTNER_OR_UNWIND_V1',
    rolling: 'RECONCILE_ORIGIN_AND_TERMINAL_FILLS_V1',
  }),
})
export const v59EquityPolicyHash = Result.getOrThrow(canonicalHashV1Result(v59EquityPolicy))

export const XENON_TRIPLE_RISK_FLAG_KEY = BAYN_XENON_TRIPLE_RISK_FLAG_KEY
export const XENON_V60_BASELINE_RISK_MULTIPLIER = 1 as const
export const XENON_V60_TRIPLE_RISK_MULTIPLIER = 3 as const
export const XENON_V60_BASELINE_ENTRY_RISK_BUDGET_BPS = 70 as const
export const XENON_V60_TRIPLE_ENTRY_RISK_BUDGET_BPS = 210 as const

export const XenonRiskScaleProfileSchema = Schema.Literals(['BASELINE_1X', 'TRIPLE_3X'])
export type XenonRiskScaleProfile = typeof XenonRiskScaleProfileSchema.Type

export interface XenonRiskScaleSelection {
  readonly profile: XenonRiskScaleProfile
  readonly flagKey: typeof XENON_TRIPLE_RISK_FLAG_KEY
  readonly flagEnabled: boolean
  readonly targetScaleFactor: typeof XENON_V60_BASELINE_RISK_MULTIPLIER | typeof XENON_V60_TRIPLE_RISK_MULTIPLIER
  readonly entryRiskBudgetBps:
    | typeof XENON_V60_BASELINE_ENTRY_RISK_BUDGET_BPS
    | typeof XENON_V60_TRIPLE_ENTRY_RISK_BUDGET_BPS
}

export const xenonBaselineRiskSelection: XenonRiskScaleSelection = Object.freeze({
  profile: 'BASELINE_1X',
  flagKey: XENON_TRIPLE_RISK_FLAG_KEY,
  flagEnabled: false,
  targetScaleFactor: XENON_V60_BASELINE_RISK_MULTIPLIER,
  entryRiskBudgetBps: XENON_V60_BASELINE_ENTRY_RISK_BUDGET_BPS,
})

export const xenonTripleRiskSelection: XenonRiskScaleSelection = Object.freeze({
  profile: 'TRIPLE_3X',
  flagKey: XENON_TRIPLE_RISK_FLAG_KEY,
  flagEnabled: true,
  targetScaleFactor: XENON_V60_TRIPLE_RISK_MULTIPLIER,
  entryRiskBudgetBps: XENON_V60_TRIPLE_ENTRY_RISK_BUDGET_BPS,
})

export const v60XenonScaledSizingPolicy = Object.freeze({
  schemaVersion: 'bayn.xenon-scaled-sizing-policy.v1' as const,
  flagKey: XENON_TRIPLE_RISK_FLAG_KEY,
  defaultFlagEnabled: false as const,
  defaultProfile: 'BASELINE_1X' as const,
  allowedProfiles: Object.freeze(['BASELINE_1X', 'TRIPLE_3X'] as const),
  baselineTargetScaleFactor: XENON_V60_BASELINE_RISK_MULTIPLIER,
  scaledTargetScaleFactor: XENON_V60_TRIPLE_RISK_MULTIPLIER,
  baselineEntryRiskBudgetBps: XENON_V60_BASELINE_ENTRY_RISK_BUDGET_BPS,
  maximumEntryRiskBudgetBps: XENON_V60_TRIPLE_ENTRY_RISK_BUDGET_BPS,
  stopDistancesUnchanged: true as const,
  scalePreFundingBaseTargetsIncludingHedgeOnceOnly: true as const,
})

export const v60EquityPolicy = Object.freeze({
  ...v59EquityPolicy,
  schemaVersion: 'bayn.v60-equity-policy.v1' as const,
  portfolioRisk: v60PortfolioRiskPolicy,
  xenonJevFilterPolicyHash: v60XenonJevPolicyHash,
  vetoes: Object.freeze([
    'RED_FLAG_VETO',
    'UNREADABLE_CHART',
    'REGIME_EXHAUSTION',
    'THESIS_UNSUPPORTED',
    'MIDDLE_BAND_UNCERTAIN',
    'BIMODAL_SCORE_RISK',
  ]),
  stopBudget: 'STOP_LIMIT_WITH_EXIT_COSTS',
  candidateContext: Object.freeze({
    market: Object.freeze(Object.keys(MarketContextSchema.fields).sort()),
    closeToleranceBps: Number(WEBULL_IEX_CLOSE_ALIGNED_MAX_BPS),
    tape: Object.freeze(Object.keys(TapeContextSchema.fields).sort()),
    peers: Object.freeze(Object.keys(PeerContextSchema.fields).sort()),
    peerSelection: PEER_CONTEXT_CONFIG,
  }),
  scaledSizing: v60XenonScaledSizingPolicy,
  admission: v60XenonAdmissionPolicy,
  entryDrift: v60EntryDriftPolicy,
  sessionReentry: defaultSessionReentryPolicy,
  observedRanking: Object.freeze({
    flagKey: BAYN_XENON_OBSERVED_RANKING_FLAG_KEY,
    defaultFlagEnabled: false,
    selection: OBSERVED_P2_RANKING_CONFIG,
    marketFacts: Object.freeze(Object.keys(ObservedMarketSchema.fields).sort()),
  }),
})
export const v60EquityPolicyHash = Result.getOrThrow(canonicalHashV1Result(v60EquityPolicy))

export const v60OrderFlowEquityPolicy = Object.freeze({
  ...v60EquityPolicy,
  schemaVersion: 'bayn.v60-equity-policy.v2-order-flow' as const,
  xenonJevFilterPolicyHash: v60OrderFlowXenonJevPolicyHash,
  candidateContext: Object.freeze({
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
  }),
})
export const v60OrderFlowEquityPolicyHash = Result.getOrThrow(canonicalHashV1Result(v60OrderFlowEquityPolicy))

export const v61EquityPolicy = Object.freeze({
  ...v60OrderFlowEquityPolicy,
  schemaVersion: 'bayn.v61-equity-policy.v1' as const,
  servingPolicy: incumbentJevServingPolicy,
  servingPolicyHash: incumbentJevServingPolicy.policyHash,
})
export const v61EquityPolicyHash = Result.getOrThrow(canonicalHashV1Result(v61EquityPolicy))

/**
 * Dormant `bayn.jev.protocol.v62` equity policy binding the v62 portfolio risk envelope and
 * risk-policy bundle on top of `v61EquityPolicy`. Remains unregistered in `protocol-registry.ts`
 * and `JevProtocolSchema` so signed `v61` stays the sole active serving protocol.
 */
export const v62EquityPolicy = Object.freeze({
  ...v61EquityPolicy,
  schemaVersion: 'bayn.v62-equity-policy.v1' as const,
  portfolioRisk: v62PortfolioRiskPolicy,
  riskPolicy: v62RiskPolicyBundle,
  riskPolicyHash: v62RiskPolicyHash,
})
export const v62EquityPolicyHash = Result.getOrThrow(canonicalHashV1Result(v62EquityPolicy))

export const v60EquityPolicyHashes = Object.freeze([v60EquityPolicyHash, v60OrderFlowEquityPolicyHash] as const)

export const reconciledXenonEquityPolicyHashes = Object.freeze([
  v59EquityPolicyHash,
  v60EquityPolicyHash,
  v60OrderFlowEquityPolicyHash,
  v61EquityPolicyHash,
] as const)

interface XenonPolicyIdentity {
  readonly schemaVersion: string
  readonly equityPolicyHash?: string
}

export type XenonRuntimeQuestionSetVersion = XenonQuestionSetVersion | 'v62'

export const isDormantV62XenonProtocol = (protocol: XenonPolicyIdentity): boolean =>
  protocol.schemaVersion === 'bayn.jev.protocol.v62' && protocol.equityPolicyHash === v62EquityPolicyHash

export const usesXenonCompletedOrderFlow = (protocol: XenonPolicyIdentity): boolean =>
  (protocol.schemaVersion === 'bayn.jev.protocol.v60' && protocol.equityPolicyHash === v60OrderFlowEquityPolicyHash) ||
  (protocol.schemaVersion === 'bayn.jev.protocol.v61' && protocol.equityPolicyHash === v61EquityPolicyHash) ||
  isDormantV62XenonProtocol(protocol)

export const xenonQuestionSetForProtocol = (protocol: XenonPolicyIdentity): XenonQuestionSetVersion =>
  usesXenonCompletedOrderFlow(protocol)
    ? 'v60_order_flow'
    : protocol.schemaVersion === 'bayn.jev.protocol.v60'
      ? 'v60'
      : 'v59'

export const xenonRuntimeQuestionSetForProtocol = (protocol: XenonPolicyIdentity): XenonRuntimeQuestionSetVersion =>
  isDormantV62XenonProtocol(protocol) ? 'v62' : xenonQuestionSetForProtocol(protocol)

export const xenonEntryQuestionPolicyHashForProtocol = (protocol: XenonPolicyIdentity): string => {
  const questionSet = xenonRuntimeQuestionSetForProtocol(protocol)
  return questionSet === 'v62'
    ? v62XenonJevPolicyHash
    : questionSet === 'v60_order_flow'
      ? v60OrderFlowXenonJevPolicyHash
      : questionSet === 'v60'
        ? v60XenonJevPolicyHash
        : v59XenonJevPolicyHash
}

export const usesReconciledXenonBaskets = (protocol: XenonPolicyIdentity): boolean =>
  (protocol.schemaVersion === 'bayn.jev.protocol.v59' && protocol.equityPolicyHash === v59EquityPolicyHash) ||
  (protocol.schemaVersion === 'bayn.jev.protocol.v60' &&
    (protocol.equityPolicyHash === v60EquityPolicyHash ||
      protocol.equityPolicyHash === v60OrderFlowEquityPolicyHash)) ||
  (protocol.schemaVersion === 'bayn.jev.protocol.v61' && protocol.equityPolicyHash === v61EquityPolicyHash) ||
  isDormantV62XenonProtocol(protocol)

export const usesXenonVetoes = (protocol: XenonPolicyIdentity): boolean =>
  usesReconciledXenonBaskets(protocol) ||
  (protocol.schemaVersion === 'bayn.jev.protocol.v59' && protocol.equityPolicyHash === retainedVetoV59EquityPolicyHash)

export const canSelectXenonTripleRisk = (protocol: XenonPolicyIdentity): boolean =>
  supportsXenonTripleRiskSizing(protocol) &&
  (protocol.equityPolicyHash === v60EquityPolicyHash ||
    protocol.equityPolicyHash === v60OrderFlowEquityPolicyHash ||
    protocol.equityPolicyHash === v61EquityPolicyHash)

export const resolveXenonRiskScaleSelection = (
  protocol: XenonPolicyIdentity,
  tripleRiskEnabled = false,
): XenonRiskScaleSelection =>
  tripleRiskEnabled && canSelectXenonTripleRisk(protocol) ? xenonTripleRiskSelection : xenonBaselineRiskSelection

export const requireXenonRiskScaleSelection = (
  protocol: XenonPolicyIdentity,
  profile: XenonRiskScaleProfile,
): Result.Result<XenonRiskScaleSelection, JevContractError> => {
  if (profile === 'BASELINE_1X') return Result.succeed(xenonBaselineRiskSelection)
  if (!canSelectXenonTripleRisk(protocol)) {
    return Result.fail(
      new JevContractError({
        message: 'Xenon 3x risk selection requires bayn.jev.protocol.v60 bound to v60EquityPolicyHash',
      }),
    )
  }
  return Result.succeed(xenonTripleRiskSelection)
}

const questionPolicyHashByKind: Readonly<Record<JevQuestionPolicyKind, string>> = Object.freeze({
  entry: entryQuestionPolicyHash,
  'long-short': longShortQuestionPolicyHash,
  symmetric: symmetricQuestionPolicyHash,
  composite: compositeQuestionPolicyHash,
  'retained-verified-stop': retainedVerifiedStopQuestionPolicyHash,
  'verified-stop': verifiedStopQuestionPolicyHash,
})

const equityPolicyHashByProfile: Readonly<Record<Exclude<JevEquityPolicyProfile, 'none' | 'v59'>, string>> =
  Object.freeze({
    v47: v47EquityPolicyHash,
    v51: v51EquityPolicyHash,
    v52: v52EquityPolicyHash,
    v53: v53EquityPolicyHash,
    v54: v54EquityPolicyHash,
    v55: v55EquityPolicyHash,
    v56: v56EquityPolicyHash,
    v57: v57EquityPolicyHash,
    v58: v58EquityPolicyHash,
    v60: v60EquityPolicyHash,
    v61: v61EquityPolicyHash,
  })

const expectedUniverseByKind: Readonly<Record<JevUniverseKind, readonly string[]>> = Object.freeze({
  legacy: jevUniverse,
  current: currentJevUniverse,
  'equity-only': currentEquityMarketProfile.universe,
})

const matchesMarketProfileKind = (kind: JevMarketProfileKind, marketProfiles: unknown): boolean => {
  switch (kind) {
    case 'legacy':
      return Schema.is(JevMarketProfilesSchema)(marketProfiles)
    case 'current':
      return Schema.is(CurrentJevMarketProfilesSchema)(marketProfiles)
    case 'equity-only':
      return Schema.is(EquityOnlyJevMarketProfilesSchema)(marketProfiles)
    case 'v52-equity-only':
      return Schema.is(V52EquityOnlyJevMarketProfilesSchema)(marketProfiles)
  }
}

const matchesCandidateSymbolRule = (rule: JevCandidateSymbolRule, candidateSymbols: readonly string[]): boolean => {
  switch (rule) {
    case 'universe-subset':
      return true
    case 'current-subset':
      return candidateSymbols.every((symbol) => currentJevCandidateSymbols.includes(symbol))
    case 'equity-subset':
      return candidateSymbols.every((symbol) =>
        currentEquityMarketProfile.candidateSymbols.some((candidate) => candidate === symbol),
      )
    case 'v51-exact':
      return candidateSymbols.join(',') === v51CandidateSymbols.join(',')
    case 'v52-exact':
      return candidateSymbols.join(',') === v52CandidateSymbols.join(',')
  }
}

const equityPolicyHashForProtocol = (protocol: {
  readonly schemaVersion: string
  readonly entryMaxMinutesFromOpen?: number
  readonly equityPolicyHash?: string
}): string | undefined => {
  const profile = jevProtocolDescriptor(protocol)?.equityPolicyProfile ?? 'none'
  if (profile === 'none') return undefined
  if (profile === 'v59') {
    if (protocol.entryMaxMinutesFromOpen !== undefined) return morningV59EquityPolicyHash
    if (protocol.equityPolicyHash === retainedVetoV59EquityPolicyHash) return retainedVetoV59EquityPolicyHash
    return protocol.equityPolicyHash === retainedRollingV59EquityPolicyHash
      ? retainedRollingV59EquityPolicyHash
      : v59EquityPolicyHash
  }
  if (profile === 'v60') {
    return protocol.equityPolicyHash === v60OrderFlowEquityPolicyHash
      ? v60OrderFlowEquityPolicyHash
      : v60EquityPolicyHash
  }
  if (profile === 'v61') {
    return v61EquityPolicyHash
  }
  return equityPolicyHashByProfile[profile]
}

const expectedEntryMaxMinutesFromOpen = (
  descriptor: JevProtocolDescriptor,
  equityPolicyHash: string | undefined,
): number | undefined =>
  descriptor.equityPolicyProfile === 'v59'
    ? equityPolicyHash === v59EquityPolicyHash ||
      equityPolicyHash === retainedVetoV59EquityPolicyHash ||
      equityPolicyHash === retainedRollingV59EquityPolicyHash
      ? descriptor.defaultEntryMaxMinutesFromOpen
      : descriptor.morningEntryMaxMinutesFromOpen
    : descriptor.defaultEntryMaxMinutesFromOpen

const Minutes = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(60))
const SessionMinutes = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(390))
const Weight = UnitIntervalSchema.check(Schema.isGreaterThan(0))
const SymbolWeight = Schema.Finite.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(4))
const GrossWeight = Schema.Finite.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(4))

export const protocolFields = (questionPolicyHash: string) => ({
  entrySizingPolicy: Schema.Literal('capital-weighted-session-limit'),
  entryFeePolicy: Schema.Literal('broker-tier-buy-and-maximum-sell'),
  entrySelectionPolicy: Schema.Literal('source-anchored-proposal-judgments'),
  entryQuestionPolicyHash: Schema.Literal(questionPolicyHash),
  maximumEntryQuoteDriftBps: Schema.Literal(10),
  maximumEntryLimitSlippageBps: Schema.Literal(10),
  entrySignalPolicy: Schema.Literal('openai-decisions-then-jev'),
  model: Schema.Literal(retainedJevModel),
  marketProfiles: JevMarketProfilesSchema,
  universe: Schema.Array(SymbolSchema),
  candidateSymbols: Schema.Array(SymbolSchema).check(Schema.isMinLength(1), Schema.isMaxLength(18)),
  positionPolicy: Schema.Literal('long-only'),
  decisionDelaySeconds: Schema.Literal(intradayDecisionDelaySeconds),
  maximumDecisionLagMs: PositiveIntegerSchema,
  maximumQuoteAgeMs: Schema.Literal(marketQuoteMaximumAgeMs),
  candidateEvidencePolicy: Schema.optionalKey(Schema.Enum(IntradayCandidateEvidencePolicy)),
  warmupMinutesAfterOpen: Schema.Literal(0),
  entryCutoffMinutesBeforeClose: Schema.Literal(5),
  flattenBeforeCloseMinutes: Schema.Literal(5),
  hardFlatBeforeCloseMinutes: Schema.Literal(0),
  maximumPositions: Schema.Literal(1),
  maximumGrossWeight: Weight,
  maximumSymbolWeight: Weight,
  inferenceValidityMs: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(10_000)),
  horizonMinutes: Minutes,
  maximumHoldingMinutes: Minutes,
  allocation: Schema.Literal('equal-weight'),
  executionModel: ExecutionModelV6Schema,
})

export const CurrentProtocol = Schema.Struct({
  ...protocolFields(entryQuestionPolicyHash),
  inputDefinition: Schema.Literal('bayn.jev-entry-state.v24'),
  schemaVersion: Schema.Literal('bayn.jev.protocol.v40'),
  model: Schema.Literal(retainedJevModelV49),
  entrySignalPolicy: Schema.Literal('jev-only'),
  lookbackMinutes: Schema.Struct({
    equity: Schema.Literal(marketHistoryMinutes[MarketKind.Equity]),
    crypto: Schema.Literal(marketHistoryMinutes[MarketKind.Crypto]),
  }),
})

type ProtocolFields = Omit<
  typeof CurrentProtocol.Type,
  | 'schemaVersion'
  | 'lookbackMinutes'
  | 'inputDefinition'
  | 'entrySignalPolicy'
  | 'model'
  | 'positionPolicy'
  | 'entryQuestionPolicyHash'
  | 'maximumEntryQuoteDriftBps'
  | 'maximumEntryLimitSlippageBps'
  | 'entryCutoffMinutesBeforeClose'
  | 'maximumPositions'
  | 'decisionDelaySeconds'
> & {
  readonly model: typeof jevModel | typeof retainedJevModelV49 | typeof retainedJevModel
  readonly positionPolicy: 'long-only' | 'equity-long-short'
  readonly entryQuestionPolicyHash: string
  readonly maximumEntryQuoteDriftBps: 5 | 10
  readonly maximumEntryLimitSlippageBps: 5 | 10
  readonly decisionDelaySeconds: typeof v56DecisionDelaySeconds | typeof intradayDecisionDelaySeconds
  readonly entryCutoffMinutesBeforeClose:
    | 5
    | typeof v51EntryCutoffMinutesBeforeClose
    | typeof v52EntryCutoffMinutesBeforeClose
  readonly maximumPositions: 1 | typeof v52MaximumPositions
}

export const validateProtocol = (
  protocol: ProtocolFields,
  shortestLookbackMinutes: number,
  evidencePolicy?: IntradayCandidateEvidencePolicy,
  currentFees = false,
  expectedUniverse: readonly string[] = jevUniverse,
) => {
  const issues: Schema.FilterIssue[] = []
  if (
    evidencePolicy !== undefined
      ? protocol.candidateEvidencePolicy !== evidencePolicy
      : protocol.candidateEvidencePolicy !== undefined &&
        protocol.candidateEvidencePolicy !== IntradayCandidateEvidencePolicy.QuoteWithWindowTrade
  )
    issues.push({ path: ['candidateEvidencePolicy'], issue: 'must match the protocol evidence contract' })
  if (protocol.universe.join(',') !== expectedUniverse.join(','))
    issues.push({ path: ['universe'], issue: 'must match the reviewed equity and crypto universe' })
  const candidates = [...new Set(protocol.candidateSymbols)].sort()
  if (
    candidates.join(',') !== protocol.candidateSymbols.join(',') ||
    candidates.includes('SPY') ||
    candidates.some((symbol) => !protocol.universe.includes(symbol))
  )
    issues.push({
      path: ['candidateSymbols'],
      issue: 'must be unique sorted universe members excluding the benchmark',
    })
  if (protocol.maximumSymbolWeight > protocol.maximumGrossWeight)
    issues.push({ path: ['maximumSymbolWeight'], issue: 'cannot exceed the gross allocation' })
  if (protocol.decisionDelaySeconds * 1000 + protocol.maximumDecisionLagMs > maximumIntradayObservationLagMs)
    issues.push({ path: ['maximumDecisionLagMs'], issue: 'must fit the verified observation lag' })
  if (
    protocol.horizonMinutes !== protocol.maximumHoldingMinutes ||
    protocol.maximumHoldingMinutes > shortestLookbackMinutes
  )
    issues.push({
      path: ['horizonMinutes'],
      issue: 'must equal the holding horizon and fit its completed source window',
    })
  const expectedModel = canonicalHashV1Result(
    currentFees
      ? protocol.entryCutoffMinutesBeforeClose === v52EntryCutoffMinutesBeforeClose
        ? v52IntradayExecutionModel
        : protocol.entryCutoffMinutesBeforeClose === v51EntryCutoffMinutesBeforeClose
          ? v51IntradayExecutionModel
          : intradayExecutionModel
      : retainedIntradayExecutionModel,
  )
  const actualModel = canonicalHashV1Result(protocol.executionModel)
  if (
    protocol.executionModel.order.submissionCutoffBeforeCloseMs !== protocol.entryCutoffMinutesBeforeClose * 60_000 ||
    Result.isFailure(expectedModel) ||
    Result.isFailure(actualModel) ||
    expectedModel.success !== actualModel.success
  )
    issues.push({ path: ['executionModel'], issue: 'must preserve the reviewed session-limit execution contract' })
  return issues
}

// Retained readers reproduce immutable financial evidence, not new execution authority.
export const jevProtocolSchemaForQuestionPolicy = <
  V extends
    | 'bayn.jev.protocol.v24'
    | 'bayn.jev.protocol.v25'
    | 'bayn.jev.protocol.v26'
    | 'bayn.jev.protocol.v27'
    | 'bayn.jev.protocol.v28'
    | 'bayn.jev.protocol.v29' = 'bayn.jev.protocol.v24',
>(
  questionPolicyHash: string,
  version: V = 'bayn.jev.protocol.v24' as V,
) =>
  Schema.Struct({
    ...protocolFields(questionPolicyHash),
    inputDefinition: Schema.Literal('bayn.jev-entry-state.v22'),
    schemaVersion: Schema.Literal(version),
    lookbackMinutes: Schema.Literal(intradayLookbackMinutes),
  }).check(
    Schema.makeFilter((protocol) =>
      validateProtocol(
        protocol,
        protocol.lookbackMinutes,
        version === 'bayn.jev.protocol.v29' ? IntradayCandidateEvidencePolicy.MarketQuotes : undefined,
      ),
    ),
  )

// This chart protocol is embedded in funded observations. Never admit a challenger there.
export const JevProtocolSchema = Schema.Struct({
  ...CurrentProtocol.fields,
  schemaVersion: Schema.Literals(JEV_PROTOCOL_VERSIONS),
  horizonMinutes: SessionMinutes,
  maximumHoldingMinutes: SessionMinutes,
  model: Schema.Literals([retainedJevModelV49, jevModel]),
  decisionDelaySeconds: Schema.Literals([v56DecisionDelaySeconds, intradayDecisionDelaySeconds]),
  maximumEntryQuoteDriftBps: Schema.Literals([5, 10]),
  maximumEntryLimitSlippageBps: Schema.Literals([5, 10]),
  entryCutoffMinutesBeforeClose: Schema.Literals([
    5,
    v51EntryCutoffMinutesBeforeClose,
    v52EntryCutoffMinutesBeforeClose,
  ]),
  entryMaxMinutesFromOpen: Schema.optionalKey(
    Schema.Literals([v53EntryMaxMinutesFromOpen, xenon.entryMaxMinutesFromOpen]),
  ),
  maximumPositions: Schema.Literals([1, v52MaximumPositions]),
  maximumGrossWeight: GrossWeight,
  maximumSymbolWeight: SymbolWeight,
  positionPolicy: Schema.Literals(['long-only', 'equity-long-short']),
  entryQuestionPolicyHash: Schema.Literals([
    entryQuestionPolicyHash,
    longShortQuestionPolicyHash,
    symmetricQuestionPolicyHash,
    compositeQuestionPolicyHash,
    retainedVerifiedStopQuestionPolicyHash,
    verifiedStopQuestionPolicyHash,
  ]),
  equityPolicyHash: Schema.optionalKey(
    Schema.Literals([
      v47EquityPolicyHash,
      v51EquityPolicyHash,
      v52EquityPolicyHash,
      v53EquityPolicyHash,
      v54EquityPolicyHash,
      v55EquityPolicyHash,
      v56EquityPolicyHash,
      v57EquityPolicyHash,
      v58EquityPolicyHash,
      morningV59EquityPolicyHash,
      retainedRollingV59EquityPolicyHash,
      retainedVetoV59EquityPolicyHash,
      v59EquityPolicyHash,
      v60EquityPolicyHash,
      v60OrderFlowEquityPolicyHash,
      v61EquityPolicyHash,
    ]),
  ),
  marketProfiles: Schema.Union([
    JevMarketProfilesSchema,
    CurrentJevMarketProfilesSchema,
    EquityOnlyJevMarketProfilesSchema,
    V52EquityOnlyJevMarketProfilesSchema,
  ]),
}).check(
  Schema.makeFilter((protocol) => {
    const descriptor = jevProtocolRegistry[protocol.schemaVersion]
    const weightsMatch =
      descriptor.exactGrossWeight !== null && descriptor.exactSymbolWeight !== null
        ? protocol.maximumGrossWeight === descriptor.exactGrossWeight &&
          protocol.maximumSymbolWeight === descriptor.exactSymbolWeight
        : protocol.maximumGrossWeight <= descriptor.maxGrossWeight
    return [
      ...validateProtocol(
        protocol,
        descriptor.shortestLookbackOverrideMinutes ??
          Math.min(protocol.lookbackMinutes.equity, protocol.lookbackMinutes.crypto),
        IntradayCandidateEvidencePolicy.MarketQuotesV2,
        true,
        expectedUniverseByKind[descriptor.universeKind],
      ),
      ...(protocol.decisionDelaySeconds === descriptor.decisionDelaySeconds
        ? []
        : [{ path: ['decisionDelaySeconds'], issue: 'decision delay must match the protocol version' }]),
      ...(protocol.model === (descriptor.modelGeneration === 'jev-1.16' ? jevModel : retainedJevModelV49)
        ? []
        : [{ path: ['model'], issue: 'Jev model must match the protocol version' }]),
      ...(protocol.equityPolicyHash === equityPolicyHashForProtocol(protocol)
        ? []
        : [{ path: ['equityPolicyHash'], issue: 'only composite protocols bind the equity execution policy' }]),
      ...(protocol.entryCutoffMinutesBeforeClose === descriptor.entryCutoffMinutesBeforeClose
        ? []
        : [{ path: ['entryCutoffMinutesBeforeClose'], issue: 'entry cutoff must match the protocol version' }]),
      ...(protocol.entryMaxMinutesFromOpen === expectedEntryMaxMinutesFromOpen(descriptor, protocol.equityPolicyHash)
        ? []
        : [
            { path: ['entryMaxMinutesFromOpen'], issue: 'entry max minutes from open must match the protocol version' },
          ]),
      ...(protocol.maximumPositions === descriptor.maximumPositions
        ? []
        : [{ path: ['maximumPositions'], issue: 'maximum positions must match the protocol version' }]),
      ...(protocol.maximumSymbolWeight <= descriptor.maxSymbolWeight
        ? []
        : [{ path: ['maximumSymbolWeight'], issue: 'symbol weight above 1 requires v56 or newer' }]),
      ...(protocol.positionPolicy === descriptor.positionPolicy &&
      protocol.entryQuestionPolicyHash === questionPolicyHashByKind[descriptor.questionPolicyKind] &&
      protocol.maximumEntryQuoteDriftBps === descriptor.maximumEntryQuoteDriftBps &&
      protocol.maximumEntryLimitSlippageBps === descriptor.maximumEntryLimitSlippageBps &&
      weightsMatch &&
      (descriptor.exactHorizonMinutes === null || protocol.horizonMinutes === descriptor.exactHorizonMinutes) &&
      matchesMarketProfileKind(descriptor.marketProfileKind, protocol.marketProfiles) &&
      matchesCandidateSymbolRule(descriptor.candidateSymbolRule, protocol.candidateSymbols)
        ? []
        : [{ path: ['positionPolicy'], issue: 'direction and question policy must match the protocol version' }]),
    ]
  }),
)

export type JevProtocol = typeof JevProtocolSchema.Type
export const RegisteredJevProtocolSchema = JevProtocolSchema
export type RegisteredJevProtocol = JevProtocol
