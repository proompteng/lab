import { BrokerEnvironment } from '../broker/identity'
import { rollingXenonSchedule } from '../strategy/xenon-intraday-core/policy'
import { MarketKind } from '../instruments'
import { marketHistoryMinutes, marketQuoteMaximumAgeMs } from '../market-data/history'
import {
  JevMarketProfilesSchema,
  jevMarketProfiles,
  jevUniverse,
  jevCandidateSymbols,
  CurrentJevMarketProfilesSchema,
  currentJevMarketProfiles,
  currentJevUniverse,
  currentJevCandidateSymbols,
  currentEquityMarketProfile,
  EquityOnlyJevMarketProfilesSchema,
  equityOnlyJevMarketProfiles,
  V52EquityOnlyJevMarketProfilesSchema,
  v52EquityOnlyJevMarketProfiles,
} from './markets'
import { IntradayCandidateEvidencePolicy } from '../market-data/intraday/model'
import { Result, Schema } from 'effect'

import { makeStrategyProtocolHashResult } from '../contracts'
import { ExecutionModelV6Schema } from '../execution-model-contract'
import { canonicalHashV1Result, sha256 } from '../hash'
import { maximumIntradayObservationLagMs } from '../market-data/intraday/verification'
import { PositiveIntegerSchema, SymbolSchema, UnitIntervalSchema, strictParseOptions } from '../schemas'
import {
  intradayExecutionModel,
  retainedIntradayExecutionModel,
  intradayLookbackMinutes,
  intradayDecisionDelaySeconds,
} from '../strategy/intraday-market'
import { JevContractError, jevModel, retainedJevModel, retainedJevModelV49 } from './contract'
import { stagedChartQuestionPolicy } from './staged-chart-questions'
import { stagedChartQuestionPolicy as retainedJevChartPolicy } from './retained-jev-staged-chart-questions'
import { retainedFilteredChartStages, retainedObservedChartStages } from './retained-chart-questions'
import { entryJudgmentPolicy, retainedEntryJudgmentPolicy, symmetricEntryJudgmentPolicy } from './entry-questions'
import { shortEntryJudgmentPolicy, symmetricShortEntryJudgmentPolicy } from './short-entry-questions'
import { retainedMarketEntryJudgmentPolicy } from './retained-entry-questions'

import {
  hasPostStopCooldownProtocol,
  hasRiskSymmetryProtocol,
  hasCompositeEntryProtocol,
  hasVerifiedStopProtocol,
  isJevProtocolV48,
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
import { compositeChartQuestionPolicy, retainedCompositeChartQuestionPolicy } from './chart-questions'
import { compositeEntryJudgmentPolicy, verifiedStopJudgmentPolicy } from './composite-questions'
import type { JevInstructions } from './instructions-contract'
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
  v52MaximumGrossWeight,
  v52MaximumPositions,
  v52MaximumSymbolWeight,
  v53EntryCutoffMinutesBeforeClose,
  v53EntryMaxMinutesFromOpen,
  v53EquityPolicyHash,
  v53IntradayExecutionModel,
  v53MaximumGrossWeight,
  v53MaximumPositions,
  v53MaximumSymbolWeight,
  v54EquityPolicyHash,
  v54MaximumGrossWeight,
  v54MaximumPositions,
  v54MaximumSymbolWeight,
  v55EquityPolicyHash,
  v55HorizonMinutes,
  v55MaximumGrossWeight,
  v55MaximumHoldingMinutes,
  v55MaximumPositions,
  v55MaximumSymbolWeight,
  v56DecisionDelaySeconds,
  v56EquityPolicyHash,
  v56HorizonMinutes,
  v56MaximumGrossWeight,
  v56MaximumHoldingMinutes,
  v56MaximumPositions,
  v56MaximumSymbolWeight,
  v56PortfolioRiskPolicy,
  v57EquityPolicyHash,
  v57ShortLiquidityGatePolicy,
  v58SafetyTakeProfitBps,
  v59XenonTradeAnchoredEntryPolicy,
  XENON_V59_GRACE_ANTI_CHASE_MAX_DRIFT_BPS,
  XENON_V59_TRADE_ANCHORED_ENTRY_OFFSET_BPS,
} from './v47-equity-policy'
import { v59XenonJevPolicyHash } from './v59-xenon-jev-questions'
import { defaultXenonIntradayCorePolicy as xenon } from '../strategy/xenon-intraday-core/policy'
import {
  V48DeterministicCoreProtocolSchema,
  v48DeterministicCoreProtocolDocument,
  type V48DeterministicCoreProtocol,
} from './v48-deterministic-core-policy'

export {
  makeV48DeterministicCoreProtocol,
  v48DeterministicCoreIdentity,
  v48DeterministicCoreProtocolDocument,
  V48DeterministicCoreProtocolSchema,
  type V48DeterministicCoreProtocol,
} from './v48-deterministic-core-policy'

const hashCompositeQuestions = (instructions: string) =>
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
const retainedVerifiedStopQuestionPolicyHash = Result.getOrThrow(
  canonicalHashV1Result({
    chart: retainedCompositeChartQuestionPolicy,
    jev: { ...verifiedStopJudgmentPolicy, model: retainedJevModelV49 },
  }),
)
export const verifiedStopQuestionPolicyHash = Result.getOrThrow(
  hashCompositeQuestions(verifiedStopJudgmentPolicy.instructions),
)

const entryQuestionPolicyHash = Result.getOrThrow(
  canonicalHashV1Result({ chart: stagedChartQuestionPolicy, jev: entryJudgmentPolicy }),
)
const longShortQuestionPolicyHash = Result.getOrThrow(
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
const observedQuestionPolicyHash = Result.getOrThrow(
  canonicalHashV1Result({
    chart: retainedObservedChartStages.stagedChartQuestionPolicy,
    jev: retainedEntryJudgmentPolicy,
  }),
)
const retainedMarketQuestionPolicyHash = Result.getOrThrow(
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

const morningV59EquityPolicyHash = Result.getOrThrow(canonicalHashV1Result(morningV59EquityPolicy))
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

const protocolFields = (entryQuestionPolicyHash: string) => ({
  entrySizingPolicy: Schema.Literal('capital-weighted-session-limit'),
  entryFeePolicy: Schema.Literal('broker-tier-buy-and-maximum-sell'),
  entrySelectionPolicy: Schema.Literal('source-anchored-proposal-judgments'),
  entryQuestionPolicyHash: Schema.Literal(entryQuestionPolicyHash),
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

const CurrentProtocol = Schema.Struct({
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
const validateProtocol = (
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
  entryQuestionPolicyHash: string,
  version: V = 'bayn.jev.protocol.v24' as V,
) =>
  Schema.Struct({
    ...protocolFields(entryQuestionPolicyHash),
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

export const RetainedJevProtocolV30Schema = Schema.Struct({
  ...CurrentProtocol.fields,
  inputDefinition: Schema.Literal('bayn.jev-entry-state.v22'),
  ...protocolFields(retainedMarketQuestionPolicyHash),
  schemaVersion: Schema.Literal('bayn.jev.protocol.v30'),
}).check(
  Schema.makeFilter((protocol) =>
    validateProtocol(
      protocol,
      Math.min(protocol.lookbackMinutes.equity, protocol.lookbackMinutes.crypto),
      IntradayCandidateEvidencePolicy.MarketQuotes,
    ),
  ),
)

export const RetainedJevProtocolV31Schema = Schema.Struct({
  ...CurrentProtocol.fields,
  inputDefinition: Schema.Literal('bayn.jev-entry-state.v22'),
  ...protocolFields(retainedMarketQuestionPolicyHash),
  schemaVersion: Schema.Literal('bayn.jev.protocol.v31'),
}).check(
  Schema.makeFilter((protocol) =>
    validateProtocol(
      protocol,
      Math.min(protocol.lookbackMinutes.equity, protocol.lookbackMinutes.crypto),
      IntradayCandidateEvidencePolicy.MarketQuotesV2,
    ),
  ),
)

export const RetainedJevProtocolV32Schema = Schema.Struct({
  ...CurrentProtocol.fields,
  inputDefinition: Schema.Literal('bayn.jev-entry-state.v22'),
  ...protocolFields('c6c8032291a3840de13db71ca02aaf8149b8d862e425cc24fdc5327b47cd3c03'),
  schemaVersion: Schema.Literal('bayn.jev.protocol.v32'),
}).check(
  Schema.makeFilter((protocol) =>
    validateProtocol(
      protocol,
      Math.min(protocol.lookbackMinutes.equity, protocol.lookbackMinutes.crypto),
      IntradayCandidateEvidencePolicy.MarketQuotesV2,
    ),
  ),
)

export const RetainedJevProtocolV33Schema = Schema.Struct({
  ...CurrentProtocol.fields,
  ...protocolFields('864658b2565a176ecad7e6e2460a9f9be9340bf9f304d5af41db81ce49551158'),
  inputDefinition: Schema.Literal('bayn.jev-entry-state.v22'),
  schemaVersion: Schema.Literal('bayn.jev.protocol.v33'),
}).check(
  Schema.makeFilter((protocol) =>
    validateProtocol(
      protocol,
      Math.min(protocol.lookbackMinutes.equity, protocol.lookbackMinutes.crypto),
      IntradayCandidateEvidencePolicy.MarketQuotesV2,
    ),
  ),
)

export const RetainedJevProtocolV34Schema = Schema.Struct({
  ...CurrentProtocol.fields,
  inputDefinition: Schema.Literal('bayn.jev-entry-state.v23'),
  ...protocolFields('864658b2565a176ecad7e6e2460a9f9be9340bf9f304d5af41db81ce49551158'),
  schemaVersion: Schema.Literal('bayn.jev.protocol.v34'),
}).check(
  Schema.makeFilter((protocol) =>
    validateProtocol(
      protocol,
      Math.min(protocol.lookbackMinutes.equity, protocol.lookbackMinutes.crypto),
      IntradayCandidateEvidencePolicy.MarketQuotesV2,
    ),
  ),
)

export const RetainedJevProtocolV35Schema = Schema.Struct({
  ...CurrentProtocol.fields,
  inputDefinition: Schema.Literal('bayn.jev-entry-state.v23'),
  ...protocolFields(observedQuestionPolicyHash),
  schemaVersion: Schema.Literal('bayn.jev.protocol.v35'),
}).check(
  Schema.makeFilter((protocol) =>
    validateProtocol(
      protocol,
      Math.min(protocol.lookbackMinutes.equity, protocol.lookbackMinutes.crypto),
      IntradayCandidateEvidencePolicy.MarketQuotesV2,
    ),
  ),
)

export const RetainedJevProtocolV36Schema = Schema.Struct({
  ...CurrentProtocol.fields,
  inputDefinition: Schema.Literal('bayn.jev-entry-state.v23'),
  ...protocolFields(observedQuestionPolicyHash),
  schemaVersion: Schema.Literal('bayn.jev.protocol.v36'),
}).check(
  Schema.makeFilter((protocol) =>
    validateProtocol(
      protocol,
      Math.min(protocol.lookbackMinutes.equity, protocol.lookbackMinutes.crypto),
      IntradayCandidateEvidencePolicy.MarketQuotesV2,
      true,
    ),
  ),
)

// Original default at 4467bce540bb135b96a59b1ee37396885914df0a; retained readers cannot substitute new parameters.
export const retainedJevProtocolV37ParameterHash = '4b6e3e1012a6439823c36fd3d7d982a87b263f13fccf079ff19e7f5d359953d6'

export const RetainedJevProtocolV37Schema = Schema.Struct({
  ...CurrentProtocol.fields,
  ...protocolFields(
    Result.getOrThrow(canonicalHashV1Result({ chart: retainedJevChartPolicy, jev: retainedEntryJudgmentPolicy })),
  ),
  schemaVersion: Schema.Literal('bayn.jev.protocol.v37'),
  inputDefinition: Schema.Literal('bayn.jev-entry-state.v23'),
  entrySignalPolicy: Schema.Literal('jev-only'),
}).check(
  Schema.makeFilter((protocol) =>
    validateProtocol(
      protocol,
      Math.min(protocol.lookbackMinutes.equity, protocol.lookbackMinutes.crypto),
      IntradayCandidateEvidencePolicy.MarketQuotesV2,
      true,
    ),
  ),
)

export const RetainedJevProtocolV38Schema = Schema.Struct({
  ...CurrentProtocol.fields,
  schemaVersion: Schema.Literal('bayn.jev.protocol.v38'),
  model: Schema.Literal(retainedJevModel),
  entryQuestionPolicyHash: Schema.Literal('885a786fd4f29564b999c745a5740e0087fcf63aced4d92dcf6b98f0d8a7270f'),
}).check(
  Schema.makeFilter((protocol) =>
    validateProtocol(
      protocol,
      Math.min(protocol.lookbackMinutes.equity, protocol.lookbackMinutes.crypto),
      IntradayCandidateEvidencePolicy.MarketQuotesV2,
      true,
    ),
  ),
)

export const RetainedJevProtocolV39Schema = Schema.Struct({
  ...RetainedJevProtocolV38Schema.fields,
  schemaVersion: Schema.Literal('bayn.jev.protocol.v39'),
}).check(
  Schema.makeFilter((protocol) =>
    validateProtocol(
      protocol,
      Math.min(protocol.lookbackMinutes.equity, protocol.lookbackMinutes.crypto),
      IntradayCandidateEvidencePolicy.MarketQuotesV2,
      true,
    ),
  ),
)

export const RetainedVisualJevProtocolSchema = Schema.Union([
  RetainedJevProtocolV38Schema,
  RetainedJevProtocolV39Schema,
])

export type JevProtocol = typeof JevProtocolSchema.Type
export const RegisteredJevProtocolSchema = Schema.Union([JevProtocolSchema, V48DeterministicCoreProtocolSchema])
export type RegisteredJevProtocol = typeof RegisteredJevProtocolSchema.Type
// Historical registration started at v28. This reader never admits a protocol for execution.
export const HistoricalJevProtocolSchema = Schema.Union([
  JevProtocolSchema,
  RetainedJevProtocolV39Schema,
  RetainedJevProtocolV38Schema,
  RetainedJevProtocolV37Schema,
  RetainedJevProtocolV35Schema,
  RetainedJevProtocolV36Schema,
  jevProtocolSchemaForQuestionPolicy(
    'abf1e97da2d6a9bdef380aa224cde4245aa332c2686976bb9d755ad9a1a60910',
    'bayn.jev.protocol.v28',
  ),
  jevProtocolSchemaForQuestionPolicy(
    'abf1e97da2d6a9bdef380aa224cde4245aa332c2686976bb9d755ad9a1a60910',
    'bayn.jev.protocol.v29',
  ),
  RetainedJevProtocolV30Schema,
  RetainedJevProtocolV31Schema,
  RetainedJevProtocolV32Schema,
  RetainedJevProtocolV33Schema,
  RetainedJevProtocolV34Schema,
])
export type JevProtocolMaterial =
  | JevProtocol
  | typeof RetainedJevProtocolV39Schema.Type
  | typeof RetainedJevProtocolV38Schema.Type
  | typeof RetainedJevProtocolV37Schema.Type
  | typeof RetainedJevProtocolV30Schema.Type
  | typeof RetainedJevProtocolV31Schema.Type
  | typeof RetainedJevProtocolV32Schema.Type
  | typeof RetainedJevProtocolV33Schema.Type
  | typeof RetainedJevProtocolV34Schema.Type
  | typeof RetainedJevProtocolV35Schema.Type
  | typeof RetainedJevProtocolV36Schema.Type
  | (Omit<JevProtocol, 'schemaVersion' | 'lookbackMinutes' | 'inputDefinition' | 'entrySignalPolicy' | 'model'> & {
      readonly model: typeof retainedJevModel
      readonly entrySignalPolicy: 'openai-decisions-then-jev'
      readonly inputDefinition: 'bayn.jev-entry-state.v22'
      readonly lookbackMinutes: 30
      readonly schemaVersion:
        | 'bayn.jev.protocol.v24'
        | 'bayn.jev.protocol.v25'
        | 'bayn.jev.protocol.v26'
        | 'bayn.jev.protocol.v27'
        | 'bayn.jev.protocol.v28'
        | 'bayn.jev.protocol.v29'
    })

export {
  isJevProtocolV45,
  isJevProtocolV46,
  isJevProtocolV50,
  hasPostStopCooldownProtocol,
  hasShortBidDepthGateProtocol,
  hasRiskSymmetryProtocol,
  hasCompositeEntryProtocol,
  hasVerifiedStopProtocol,
  isJevProtocolV48,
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
  isJevProtocolV57OrNewer,
  isJevProtocolV58,
  isJevProtocolV59,
  isXenonProtocol,
  usesXenonExecutionParityV2,
  usesXenonJevSystemOneFilter,
} from './protocol-features'

export const usesJevOnlyInference = (
  protocol: Pick<JevProtocolMaterial | V48DeterministicCoreProtocol, 'schemaVersion'>,
) =>
  isJevProtocolV48(protocol) ||
  hasRiskSymmetryProtocol(protocol) ||
  protocol.schemaVersion === 'bayn.jev.protocol.v41' ||
  protocol.schemaVersion === 'bayn.jev.protocol.v40' ||
  protocol.schemaVersion === 'bayn.jev.protocol.v39' ||
  protocol.schemaVersion === 'bayn.jev.protocol.v38' ||
  protocol.schemaVersion === 'bayn.jev.protocol.v37'

export const retainedJevProtocolV40Document = Object.freeze({
  schemaVersion: 'bayn.jev.protocol.v40',
  entrySizingPolicy: 'capital-weighted-session-limit',
  entryFeePolicy: 'broker-tier-buy-and-maximum-sell',
  entrySelectionPolicy: 'source-anchored-proposal-judgments',
  entryQuestionPolicyHash,
  maximumEntryQuoteDriftBps: 10,
  maximumEntryLimitSlippageBps: 10,
  entrySignalPolicy: 'jev-only',
  model: retainedJevModelV49,
  inputDefinition: 'bayn.jev-entry-state.v24',
  marketProfiles: jevMarketProfiles,
  universe: jevUniverse,
  candidateSymbols: jevCandidateSymbols,
  positionPolicy: 'long-only',
  lookbackMinutes: Object.freeze({
    equity: marketHistoryMinutes[MarketKind.Equity],
    crypto: marketHistoryMinutes[MarketKind.Crypto],
  }),
  decisionDelaySeconds: intradayDecisionDelaySeconds,
  maximumDecisionLagMs: 60_000,
  maximumQuoteAgeMs: marketQuoteMaximumAgeMs,
  candidateEvidencePolicy: IntradayCandidateEvidencePolicy.MarketQuotesV2,
  warmupMinutesAfterOpen: 0,
  entryCutoffMinutesBeforeClose: 5,
  flattenBeforeCloseMinutes: 5,
  hardFlatBeforeCloseMinutes: 0,
  maximumPositions: 1,
  maximumGrossWeight: 0.2,
  maximumSymbolWeight: 0.2,
  inferenceValidityMs: 10_000,
  horizonMinutes: 15,
  maximumHoldingMinutes: 15,
  allocation: 'equal-weight',
  executionModel: intradayExecutionModel,
} as const)

export const retainedJevProtocolV41Document = Object.freeze({
  ...retainedJevProtocolV40Document,
  schemaVersion: 'bayn.jev.protocol.v41',
  positionPolicy: 'equity-long-short',
  entryQuestionPolicyHash: longShortQuestionPolicyHash,
  marketProfiles: currentJevMarketProfiles,
  universe: currentJevUniverse,
  candidateSymbols: currentJevCandidateSymbols,
} as const)

export const retainedJevProtocolV42Document = Object.freeze({
  ...retainedJevProtocolV41Document,
  schemaVersion: 'bayn.jev.protocol.v42',
  maximumEntryQuoteDriftBps: 5,
  maximumEntryLimitSlippageBps: 5,
  entryQuestionPolicyHash: symmetricQuestionPolicyHash,
} as const)

export const retainedJevProtocolV43Document = Object.freeze({
  ...retainedJevProtocolV42Document,
  schemaVersion: 'bayn.jev.protocol.v43',
} as const)

export const retainedJevProtocolV44Document = Object.freeze({
  ...retainedJevProtocolV43Document,
  schemaVersion: 'bayn.jev.protocol.v44',
} as const)

export const retainedJevProtocolV45Document = Object.freeze({
  ...retainedJevProtocolV44Document,
  schemaVersion: 'bayn.jev.protocol.v45',
  horizonMinutes: 45,
  maximumHoldingMinutes: 45,
} as const)

export const retainedJevProtocolV46Document = Object.freeze({
  ...retainedJevProtocolV45Document,
  schemaVersion: 'bayn.jev.protocol.v46',
} as const)

export const retainedJevProtocolV47Document = Object.freeze({
  ...retainedJevProtocolV46Document,
  schemaVersion: 'bayn.jev.protocol.v47',
  entryQuestionPolicyHash: compositeQuestionPolicyHash,
  equityPolicyHash: v47EquityPolicyHash,
  marketProfiles: equityOnlyJevMarketProfiles,
  universe: currentEquityMarketProfile.universe,
  candidateSymbols: currentEquityMarketProfile.candidateSymbols,
} as const)

export const retainedJevProtocolV49Document = Object.freeze({
  ...retainedJevProtocolV47Document,
  schemaVersion: 'bayn.jev.protocol.v49',
  entryQuestionPolicyHash: retainedVerifiedStopQuestionPolicyHash,
} as const)

export const defaultJevProtocolDocument = Object.freeze({
  ...retainedJevProtocolV49Document,
  schemaVersion: 'bayn.jev.protocol.v50',
  model: jevModel,
  entryQuestionPolicyHash: verifiedStopQuestionPolicyHash,
} as const)

export const candidateJevProtocolV51Document = Object.freeze({
  ...defaultJevProtocolDocument,
  schemaVersion: 'bayn.jev.protocol.v51',
  equityPolicyHash: v51EquityPolicyHash,
  entryCutoffMinutesBeforeClose: v51EntryCutoffMinutesBeforeClose,
  candidateSymbols: v51CandidateSymbols,
  executionModel: v51IntradayExecutionModel,
} as const)

export const candidateJevProtocolV52Document = Object.freeze({
  ...defaultJevProtocolDocument,
  schemaVersion: 'bayn.jev.protocol.v52',
  equityPolicyHash: v52EquityPolicyHash,
  entryCutoffMinutesBeforeClose: v52EntryCutoffMinutesBeforeClose,
  maximumPositions: v52MaximumPositions,
  maximumGrossWeight: v52MaximumGrossWeight,
  maximumSymbolWeight: v52MaximumSymbolWeight,
  marketProfiles: v52EquityOnlyJevMarketProfiles,
  candidateSymbols: v52CandidateSymbols,
  executionModel: v52IntradayExecutionModel,
} as const)

export const candidateJevProtocolV53Document = Object.freeze({
  ...defaultJevProtocolDocument,
  schemaVersion: 'bayn.jev.protocol.v53',
  equityPolicyHash: v53EquityPolicyHash,
  entryCutoffMinutesBeforeClose: v53EntryCutoffMinutesBeforeClose,
  entryMaxMinutesFromOpen: v53EntryMaxMinutesFromOpen,
  maximumPositions: v53MaximumPositions,
  maximumGrossWeight: v53MaximumGrossWeight,
  maximumSymbolWeight: v53MaximumSymbolWeight,
  marketProfiles: v52EquityOnlyJevMarketProfiles,
  candidateSymbols: v52CandidateSymbols,
  executionModel: v53IntradayExecutionModel,
} as const)

export const candidateJevProtocolV54Document = Object.freeze({
  ...candidateJevProtocolV53Document,
  schemaVersion: 'bayn.jev.protocol.v54',
  equityPolicyHash: v54EquityPolicyHash,
  maximumPositions: v54MaximumPositions,
  maximumGrossWeight: v54MaximumGrossWeight,
  maximumSymbolWeight: v54MaximumSymbolWeight,
} as const)

export const candidateJevProtocolV55Document = Object.freeze({
  ...candidateJevProtocolV54Document,
  schemaVersion: 'bayn.jev.protocol.v55',
  equityPolicyHash: v55EquityPolicyHash,
  horizonMinutes: v55HorizonMinutes,
  maximumHoldingMinutes: v55MaximumHoldingMinutes,
  maximumPositions: v55MaximumPositions,
  maximumGrossWeight: v55MaximumGrossWeight,
  maximumSymbolWeight: v55MaximumSymbolWeight,
} as const)

export const candidateJevProtocolV56Document = Object.freeze({
  ...candidateJevProtocolV55Document,
  schemaVersion: 'bayn.jev.protocol.v56',
  decisionDelaySeconds: v56DecisionDelaySeconds,
  equityPolicyHash: v56EquityPolicyHash,
  horizonMinutes: v56HorizonMinutes,
  maximumHoldingMinutes: v56MaximumHoldingMinutes,
  maximumPositions: v56MaximumPositions,
  maximumGrossWeight: v56MaximumGrossWeight,
  maximumSymbolWeight: v56MaximumSymbolWeight,
} as const)

export const candidateJevProtocolV57Document = Object.freeze({
  ...candidateJevProtocolV56Document,
  schemaVersion: 'bayn.jev.protocol.v57',
  equityPolicyHash: v57EquityPolicyHash,
} as const)

export const candidateJevProtocolV58Document = Object.freeze({
  ...candidateJevProtocolV56Document,
  schemaVersion: 'bayn.jev.protocol.v58',
  equityPolicyHash: v58EquityPolicyHash,
  horizonMinutes: xenon.maximumHoldingMinutes,
  maximumHoldingMinutes: xenon.maximumHoldingMinutes,
  entryMaxMinutesFromOpen: xenon.entryMaxMinutesFromOpen,
} as const)

export const retainedMorningV59Document = Object.freeze({
  ...candidateJevProtocolV58Document,
  schemaVersion: 'bayn.jev.protocol.v59',
  equityPolicyHash: morningV59EquityPolicyHash,
  maximumEntryLimitSlippageBps: XENON_V59_TRADE_ANCHORED_ENTRY_OFFSET_BPS,
  maximumEntryQuoteDriftBps: XENON_V59_TRADE_ANCHORED_ENTRY_OFFSET_BPS,
} as const)

const { entryMaxMinutesFromOpen: _retainedMorningLimit, ...sessionV59 } = retainedMorningV59Document
export const candidateJevProtocolV59Document = Object.freeze({
  ...sessionV59,
  equityPolicyHash: v59EquityPolicyHash,
} as const)

// The variant compiler replaces the instruction module. Bind its receipt to the document that
// executable will actually produce, without admitting the variant as the active protocol.
export const jevInstructionVariantParameterHash = (instructions: JevInstructions) =>
  hashCompositeQuestions(instructions.entry).pipe(
    Result.flatMap((entryQuestionPolicyHash) =>
      canonicalHashV1Result({ ...defaultJevProtocolDocument, entryQuestionPolicyHash }),
    ),
  )

export const retainedJevProtocolV39Document = Object.freeze({
  ...retainedJevProtocolV40Document,
  schemaVersion: 'bayn.jev.protocol.v39' as const,
  model: retainedJevModel,
  entryQuestionPolicyHash: '885a786fd4f29564b999c745a5740e0087fcf63aced4d92dcf6b98f0d8a7270f',
})
export const retainedJevProtocolV38Document = Object.freeze({
  ...retainedJevProtocolV39Document,
  schemaVersion: 'bayn.jev.protocol.v38' as const,
})

export const jevDocumentsByVersion = {
  'bayn.jev.protocol.v38': retainedJevProtocolV38Document,
  'bayn.jev.protocol.v39': retainedJevProtocolV39Document,
  'bayn.jev.protocol.v40': retainedJevProtocolV40Document,
  'bayn.jev.protocol.v41': retainedJevProtocolV41Document,
  'bayn.jev.protocol.v42': retainedJevProtocolV42Document,
  'bayn.jev.protocol.v43': retainedJevProtocolV43Document,
  'bayn.jev.protocol.v44': retainedJevProtocolV44Document,
  'bayn.jev.protocol.v45': retainedJevProtocolV45Document,
  'bayn.jev.protocol.v46': retainedJevProtocolV46Document,
  'bayn.jev.protocol.v47': retainedJevProtocolV47Document,
  'bayn.jev.protocol.v48': v48DeterministicCoreProtocolDocument,
  'bayn.jev.protocol.v49': retainedJevProtocolV49Document,
  'bayn.jev.protocol.v50': defaultJevProtocolDocument,
  'bayn.jev.protocol.v51': candidateJevProtocolV51Document,
  'bayn.jev.protocol.v52': candidateJevProtocolV52Document,
  'bayn.jev.protocol.v53': candidateJevProtocolV53Document,
  'bayn.jev.protocol.v54': candidateJevProtocolV54Document,
  'bayn.jev.protocol.v55': candidateJevProtocolV55Document,
  'bayn.jev.protocol.v56': candidateJevProtocolV56Document,
  'bayn.jev.protocol.v57': candidateJevProtocolV57Document,
  'bayn.jev.protocol.v58': candidateJevProtocolV58Document,
  'bayn.jev.protocol.v59': candidateJevProtocolV59Document,
} as const

/**
 * Qualification verifier for active and retained Jev protocols (v50, v52..v59).
 * Kept in `jev/protocol.ts` so `shadow-decision-contract.ts` stays disjoint from cutover PRs.
 */
export const matchesQualifyingJevProtocolIdentity = (protocol: JevProtocol, strategyProtocolHash: string): boolean => {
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
  const expected = canonicalHashV1Result(
    isJevProtocolV59(protocol) && protocol.equityPolicyHash === morningV59EquityPolicyHash
      ? retainedMorningV59Document
      : jevDocumentsByVersion[protocol.schemaVersion],
  )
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

export const decodeChartJevProtocol = (input: unknown) =>
  Schema.decodeUnknownResult(
    JevProtocolSchema,
    strictParseOptions,
  )(input).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Jev strategy protocol is invalid', cause })),
  )

export function decodeJevProtocol<T extends Pick<JevProtocol, 'schemaVersion'>>(
  input: T,
): Result.Result<JevProtocol, JevContractError>
export function decodeJevProtocol<T extends Pick<V48DeterministicCoreProtocol, 'schemaVersion'>>(
  input: T,
): Result.Result<V48DeterministicCoreProtocol, JevContractError>
export function decodeJevProtocol(input: unknown): Result.Result<RegisteredJevProtocol, JevContractError>
export function decodeJevProtocol(input: unknown) {
  return Schema.decodeUnknownResult(
    RegisteredJevProtocolSchema,
    strictParseOptions,
  )(input).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Jev strategy protocol is invalid', cause })),
  )
}

export const jevBehaviorHash = sha256('bayn.candidate-chart-entry.behavior.v1')

const v51ParameterHash = Result.getOrThrow(canonicalHashV1Result(candidateJevProtocolV51Document))
export const candidateJevProtocolV51Identity = Object.freeze({
  schemaVersion: candidateJevProtocolV51Document.schemaVersion,
  behaviorHash: jevBehaviorHash,
  parameterHash: v51ParameterHash,
  equityPolicyHash: v51EquityPolicyHash,
  protocolHash: Result.getOrThrow(
    makeStrategyProtocolHashResult({
      name: 'jev',
      behaviorHash: jevBehaviorHash,
      parameterHash: v51ParameterHash,
      parameterSchemaVersion: candidateJevProtocolV51Document.schemaVersion,
    }),
  ),
})

const v52ParameterHash = Result.getOrThrow(canonicalHashV1Result(candidateJevProtocolV52Document))
export const candidateJevProtocolV52Identity = Object.freeze({
  schemaVersion: candidateJevProtocolV52Document.schemaVersion,
  behaviorHash: jevBehaviorHash,
  parameterHash: v52ParameterHash,
  equityPolicyHash: v52EquityPolicyHash,
  protocolHash: Result.getOrThrow(
    makeStrategyProtocolHashResult({
      name: 'jev',
      behaviorHash: jevBehaviorHash,
      parameterHash: v52ParameterHash,
      parameterSchemaVersion: candidateJevProtocolV52Document.schemaVersion,
    }),
  ),
})

const v53ParameterHash = Result.getOrThrow(canonicalHashV1Result(candidateJevProtocolV53Document))
export const candidateJevProtocolV53Identity = Object.freeze({
  schemaVersion: candidateJevProtocolV53Document.schemaVersion,
  behaviorHash: jevBehaviorHash,
  parameterHash: v53ParameterHash,
  equityPolicyHash: v53EquityPolicyHash,
  protocolHash: Result.getOrThrow(
    makeStrategyProtocolHashResult({
      name: 'jev',
      behaviorHash: jevBehaviorHash,
      parameterHash: v53ParameterHash,
      parameterSchemaVersion: candidateJevProtocolV53Document.schemaVersion,
    }),
  ),
})

const v54ParameterHash = Result.getOrThrow(canonicalHashV1Result(candidateJevProtocolV54Document))
export const candidateJevProtocolV54Identity = Object.freeze({
  schemaVersion: candidateJevProtocolV54Document.schemaVersion,
  behaviorHash: jevBehaviorHash,
  parameterHash: v54ParameterHash,
  equityPolicyHash: v54EquityPolicyHash,
  protocolHash: Result.getOrThrow(
    makeStrategyProtocolHashResult({
      name: 'jev',
      behaviorHash: jevBehaviorHash,
      parameterHash: v54ParameterHash,
      parameterSchemaVersion: candidateJevProtocolV54Document.schemaVersion,
    }),
  ),
})

const v55ParameterHash = Result.getOrThrow(canonicalHashV1Result(candidateJevProtocolV55Document))
export const candidateJevProtocolV55Identity = Object.freeze({
  schemaVersion: candidateJevProtocolV55Document.schemaVersion,
  behaviorHash: jevBehaviorHash,
  parameterHash: v55ParameterHash,
  equityPolicyHash: v55EquityPolicyHash,
  protocolHash: Result.getOrThrow(
    makeStrategyProtocolHashResult({
      name: 'jev',
      behaviorHash: jevBehaviorHash,
      parameterHash: v55ParameterHash,
      parameterSchemaVersion: candidateJevProtocolV55Document.schemaVersion,
    }),
  ),
})

const v56ParameterHash = Result.getOrThrow(canonicalHashV1Result(candidateJevProtocolV56Document))
export const candidateJevProtocolV56Identity = Object.freeze({
  schemaVersion: candidateJevProtocolV56Document.schemaVersion,
  behaviorHash: jevBehaviorHash,
  parameterHash: v56ParameterHash,
  equityPolicyHash: v56EquityPolicyHash,
  protocolHash: Result.getOrThrow(
    makeStrategyProtocolHashResult({
      name: 'jev',
      behaviorHash: jevBehaviorHash,
      parameterHash: v56ParameterHash,
      parameterSchemaVersion: candidateJevProtocolV56Document.schemaVersion,
    }),
  ),
})

const v57ParameterHash = Result.getOrThrow(canonicalHashV1Result(candidateJevProtocolV57Document))
export const candidateJevProtocolV57Identity = Object.freeze({
  schemaVersion: candidateJevProtocolV57Document.schemaVersion,
  behaviorHash: jevBehaviorHash,
  parameterHash: v57ParameterHash,
  equityPolicyHash: v57EquityPolicyHash,
  protocolHash: Result.getOrThrow(
    makeStrategyProtocolHashResult({
      name: 'jev',
      behaviorHash: jevBehaviorHash,
      parameterHash: v57ParameterHash,
      parameterSchemaVersion: candidateJevProtocolV57Document.schemaVersion,
    }),
  ),
})

const v58ParameterHash = Result.getOrThrow(canonicalHashV1Result(candidateJevProtocolV58Document))
export const candidateJevProtocolV58Identity = Object.freeze({
  schemaVersion: candidateJevProtocolV58Document.schemaVersion,
  behaviorHash: jevBehaviorHash,
  parameterHash: v58ParameterHash,
  equityPolicyHash: v58EquityPolicyHash,
  protocolHash: Result.getOrThrow(
    makeStrategyProtocolHashResult({
      name: 'jev',
      behaviorHash: jevBehaviorHash,
      parameterHash: v58ParameterHash,
      parameterSchemaVersion: candidateJevProtocolV58Document.schemaVersion,
    }),
  ),
})

const v59ParameterHash = Result.getOrThrow(canonicalHashV1Result(candidateJevProtocolV59Document))
export const candidateJevProtocolV59Identity = Object.freeze({
  schemaVersion: candidateJevProtocolV59Document.schemaVersion,
  behaviorHash: jevBehaviorHash,
  parameterHash: v59ParameterHash,
  equityPolicyHash: v59EquityPolicyHash,
  protocolHash: Result.getOrThrow(
    makeStrategyProtocolHashResult({
      name: 'jev',
      behaviorHash: jevBehaviorHash,
      parameterHash: v59ParameterHash,
      parameterSchemaVersion: candidateJevProtocolV59Document.schemaVersion,
    }),
  ),
})
