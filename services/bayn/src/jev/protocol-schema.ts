import { Result, Schema } from 'effect'

import { BrokerEnvironment } from '../broker/identity'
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
import { jevModel, retainedJevModel, retainedJevModelV49 } from './contract'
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
  hasCompositeEntryProtocol,
  hasPostStopCooldownProtocol,
  hasRiskSymmetryProtocol,
  hasVerifiedStopProtocol,
  isJevProtocolV51,
  isJevProtocolV52,
  isJevProtocolV52OrNewer,
  isJevProtocolV53,
  isJevProtocolV53OrNewer,
  isJevProtocolV54,
  isJevProtocolV55,
  isJevProtocolV55OrNewer,
  isJevProtocolV56,
  isJevProtocolV56OrNewer,
  isJevProtocolV57,
  isJevProtocolV58,
  isJevProtocolV59,
  isXenonProtocol,
  usesJev116,
} from './protocol-features'
import { retainedFilteredChartStages, retainedObservedChartStages } from './retained-chart-questions'
import { retainedMarketEntryJudgmentPolicy } from './retained-entry-questions'
import { shortEntryJudgmentPolicy, symmetricShortEntryJudgmentPolicy } from './short-entry-questions'
import { stagedChartQuestionPolicy } from './staged-chart-questions'
import {
  XENON_V59_GRACE_ANTI_CHASE_MAX_DRIFT_BPS,
  XENON_V59_TRADE_ANCHORED_ENTRY_OFFSET_BPS,
  v47EquityPolicyHash,
  v51CandidateSymbols,
  v51EntryCutoffMinutesBeforeClose,
  v51EquityPolicyHash,
  v51IntradayExecutionModel,
  v52CandidateSymbols,
  v52EntryCutoffMinutesBeforeClose,
  v52EquityPolicyHash,
  v52IntradayExecutionModel,
  v52MaximumGrossWeight,
  v52MaximumPositions,
  v52MaximumSymbolWeight,
  v53EntryCutoffMinutesBeforeClose,
  v53EntryMaxMinutesFromOpen,
  v53EquityPolicyHash,
  v53MaximumGrossWeight,
  v53MaximumSymbolWeight,
  v54EquityPolicyHash,
  v54MaximumGrossWeight,
  v54MaximumSymbolWeight,
  v55EquityPolicyHash,
  v55HorizonMinutes,
  v55MaximumGrossWeight,
  v55MaximumHoldingMinutes,
  v55MaximumSymbolWeight,
  v56DecisionDelaySeconds,
  v56EquityPolicyHash,
  v56MaximumGrossWeight,
  v56MaximumSymbolWeight,
  v56PortfolioRiskPolicy,
  v57EquityPolicyHash,
  v57ShortLiquidityGatePolicy,
  v58SafetyTakeProfitBps,
  v59XenonTradeAnchoredEntryPolicy,
} from './v47-equity-policy'
import { V48DeterministicCoreProtocolSchema } from './v48-deterministic-core-policy'
import { v59XenonJevPolicyHash } from './v59-xenon-jev-questions'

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
export const v59EquityPolicy = Object.freeze({
  ...morningV59EquityPolicy,
  xenon: Object.freeze({ ...sessionXenon, rollingSchedule: rollingXenonSchedule }),
})
export const v59EquityPolicyHash = Result.getOrThrow(canonicalHashV1Result(v59EquityPolicy))

const equityPolicyHashForProtocol = (protocol: {
  readonly schemaVersion: string
  readonly entryMaxMinutesFromOpen?: number
}) => {
  if (!hasCompositeEntryProtocol(protocol)) return undefined
  if (isJevProtocolV59(protocol))
    return protocol.entryMaxMinutesFromOpen === undefined ? v59EquityPolicyHash : morningV59EquityPolicyHash
  if (isJevProtocolV58(protocol)) return v58EquityPolicyHash
  if (isJevProtocolV57(protocol)) return v57EquityPolicyHash
  if (isJevProtocolV56(protocol)) return v56EquityPolicyHash
  if (isJevProtocolV55(protocol)) return v55EquityPolicyHash
  if (isJevProtocolV54(protocol)) return v54EquityPolicyHash
  if (isJevProtocolV53(protocol)) return v53EquityPolicyHash
  if (isJevProtocolV52(protocol)) return v52EquityPolicyHash
  if (isJevProtocolV51(protocol)) return v51EquityPolicyHash
  return v47EquityPolicyHash
}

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
  schemaVersion: Schema.Literals([
    'bayn.jev.protocol.v40',
    'bayn.jev.protocol.v41',
    'bayn.jev.protocol.v42',
    'bayn.jev.protocol.v43',
    'bayn.jev.protocol.v44',
    'bayn.jev.protocol.v45',
    'bayn.jev.protocol.v46',
    'bayn.jev.protocol.v47',
    'bayn.jev.protocol.v49',
    'bayn.jev.protocol.v50',
    'bayn.jev.protocol.v51',
    'bayn.jev.protocol.v52',
    'bayn.jev.protocol.v53',
    'bayn.jev.protocol.v54',
    'bayn.jev.protocol.v55',
    'bayn.jev.protocol.v56',
    'bayn.jev.protocol.v57',
    'bayn.jev.protocol.v58',
    'bayn.jev.protocol.v59',
  ]),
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
      v59EquityPolicyHash,
    ]),
  ),
  marketProfiles: Schema.Union([
    JevMarketProfilesSchema,
    CurrentJevMarketProfilesSchema,
    EquityOnlyJevMarketProfilesSchema,
    V52EquityOnlyJevMarketProfilesSchema,
  ]),
}).check(
  Schema.makeFilter((protocol) => [
    ...validateProtocol(
      protocol,
      isJevProtocolV55OrNewer(protocol)
        ? v55MaximumHoldingMinutes
        : hasPostStopCooldownProtocol(protocol)
          ? 60
          : Math.min(protocol.lookbackMinutes.equity, protocol.lookbackMinutes.crypto),
      IntradayCandidateEvidencePolicy.MarketQuotesV2,
      true,
      protocol.schemaVersion === 'bayn.jev.protocol.v40'
        ? jevUniverse
        : hasCompositeEntryProtocol(protocol)
          ? currentEquityMarketProfile.universe
          : currentJevUniverse,
    ),
    ...(protocol.decisionDelaySeconds ===
    (isJevProtocolV56OrNewer(protocol) ? v56DecisionDelaySeconds : intradayDecisionDelaySeconds)
      ? []
      : [{ path: ['decisionDelaySeconds'], issue: 'decision delay must match the protocol version' }]),
    ...(protocol.model === (usesJev116(protocol) ? jevModel : retainedJevModelV49)
      ? []
      : [{ path: ['model'], issue: 'Jev model must match the protocol version' }]),
    ...(protocol.equityPolicyHash === equityPolicyHashForProtocol(protocol)
      ? []
      : [{ path: ['equityPolicyHash'], issue: 'only composite protocols bind the equity execution policy' }]),
    ...(protocol.entryCutoffMinutesBeforeClose ===
    (isJevProtocolV53OrNewer(protocol)
      ? v53EntryCutoffMinutesBeforeClose
      : isJevProtocolV52(protocol)
        ? v52EntryCutoffMinutesBeforeClose
        : isJevProtocolV51(protocol)
          ? v51EntryCutoffMinutesBeforeClose
          : 5)
      ? []
      : [{ path: ['entryCutoffMinutesBeforeClose'], issue: 'entry cutoff must match the protocol version' }]),
    ...(protocol.entryMaxMinutesFromOpen ===
    (isJevProtocolV59(protocol) && protocol.equityPolicyHash === v59EquityPolicyHash
      ? undefined
      : isXenonProtocol(protocol)
        ? xenon.entryMaxMinutesFromOpen
        : isJevProtocolV53OrNewer(protocol)
          ? v53EntryMaxMinutesFromOpen
          : undefined)
      ? []
      : [{ path: ['entryMaxMinutesFromOpen'], issue: 'entry max minutes from open must match the protocol version' }]),
    ...(protocol.maximumPositions === (isJevProtocolV52OrNewer(protocol) ? v52MaximumPositions : 1)
      ? []
      : [{ path: ['maximumPositions'], issue: 'maximum positions must match the protocol version' }]),
    ...(isJevProtocolV56OrNewer(protocol) || protocol.maximumSymbolWeight <= 1
      ? []
      : [{ path: ['maximumSymbolWeight'], issue: 'symbol weight above 1 requires v56 or newer' }]),
    ...((
      hasCompositeEntryProtocol(protocol)
        ? protocol.positionPolicy === 'equity-long-short' &&
          protocol.entryQuestionPolicyHash ===
            (usesJev116(protocol)
              ? verifiedStopQuestionPolicyHash
              : hasVerifiedStopProtocol(protocol)
                ? retainedVerifiedStopQuestionPolicyHash
                : compositeQuestionPolicyHash) &&
          protocol.maximumEntryQuoteDriftBps ===
            (isJevProtocolV59(protocol) ? XENON_V59_TRADE_ANCHORED_ENTRY_OFFSET_BPS : 5) &&
          protocol.maximumEntryLimitSlippageBps ===
            (isJevProtocolV59(protocol) ? XENON_V59_TRADE_ANCHORED_ENTRY_OFFSET_BPS : 5) &&
          (isJevProtocolV56OrNewer(protocol)
            ? protocol.maximumGrossWeight === v56MaximumGrossWeight &&
              protocol.maximumSymbolWeight === v56MaximumSymbolWeight
            : isJevProtocolV55(protocol)
              ? protocol.maximumGrossWeight === v55MaximumGrossWeight &&
                protocol.maximumSymbolWeight === v55MaximumSymbolWeight
              : isJevProtocolV54(protocol)
                ? protocol.maximumGrossWeight === v54MaximumGrossWeight &&
                  protocol.maximumSymbolWeight === v54MaximumSymbolWeight
                : isJevProtocolV53(protocol)
                  ? protocol.maximumGrossWeight === v53MaximumGrossWeight &&
                    protocol.maximumSymbolWeight === v53MaximumSymbolWeight
                  : isJevProtocolV52(protocol)
                    ? protocol.maximumGrossWeight === v52MaximumGrossWeight &&
                      protocol.maximumSymbolWeight === v52MaximumSymbolWeight
                    : protocol.maximumGrossWeight <= 0.2) &&
          protocol.horizonMinutes ===
            (isXenonProtocol(protocol)
              ? xenon.maximumHoldingMinutes
              : isJevProtocolV55OrNewer(protocol)
                ? v55HorizonMinutes
                : 45) &&
          (isJevProtocolV52OrNewer(protocol)
            ? Schema.is(V52EquityOnlyJevMarketProfilesSchema)(protocol.marketProfiles)
            : Schema.is(EquityOnlyJevMarketProfilesSchema)(protocol.marketProfiles)) &&
          (isJevProtocolV52OrNewer(protocol)
            ? protocol.candidateSymbols.join(',') === v52CandidateSymbols.join(',')
            : isJevProtocolV51(protocol)
              ? protocol.candidateSymbols.join(',') === v51CandidateSymbols.join(',')
              : protocol.candidateSymbols.every((symbol) =>
                  currentEquityMarketProfile.candidateSymbols.some((candidate) => candidate === symbol),
                ))
        : hasRiskSymmetryProtocol(protocol)
          ? protocol.positionPolicy === 'equity-long-short' &&
            protocol.entryQuestionPolicyHash === symmetricQuestionPolicyHash &&
            protocol.maximumEntryQuoteDriftBps === 5 &&
            protocol.maximumEntryLimitSlippageBps === 5 &&
            protocol.maximumGrossWeight <= 1 &&
            Schema.is(CurrentJevMarketProfilesSchema)(protocol.marketProfiles) &&
            protocol.candidateSymbols.every((symbol) => currentJevCandidateSymbols.includes(symbol))
          : protocol.schemaVersion === 'bayn.jev.protocol.v41'
            ? protocol.positionPolicy === 'equity-long-short' &&
              protocol.entryQuestionPolicyHash === longShortQuestionPolicyHash &&
              protocol.maximumEntryQuoteDriftBps === 10 &&
              protocol.maximumEntryLimitSlippageBps === 10 &&
              protocol.maximumGrossWeight <= 1 &&
              Schema.is(CurrentJevMarketProfilesSchema)(protocol.marketProfiles) &&
              protocol.candidateSymbols.every((symbol) => currentJevCandidateSymbols.includes(symbol))
            : protocol.positionPolicy === 'long-only' &&
              protocol.entryQuestionPolicyHash === entryQuestionPolicyHash &&
              protocol.maximumEntryQuoteDriftBps === 10 &&
              protocol.maximumEntryLimitSlippageBps === 10 &&
              protocol.maximumGrossWeight <= 1 &&
              Schema.is(JevMarketProfilesSchema)(protocol.marketProfiles)
    )
      ? []
      : [{ path: ['positionPolicy'], issue: 'direction and question policy must match the protocol version' }]),
  ]),
)

export type JevProtocol = typeof JevProtocolSchema.Type
export const RegisteredJevProtocolSchema = Schema.Union([JevProtocolSchema, V48DeterministicCoreProtocolSchema])
export type RegisteredJevProtocol = typeof RegisteredJevProtocolSchema.Type
