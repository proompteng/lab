import { Result, Schema } from 'effect'

import { makeStrategyProtocolHashResult } from '../contracts'
import { canonicalHashV1Result } from '../hash'
import { MarketKind } from '../instruments'
import { marketHistoryMinutes, marketQuoteMaximumAgeMs } from '../market-data/history'
import { IntradayCandidateEvidencePolicy } from '../market-data/intraday/model'
import { strictParseOptions } from '../schemas'
import { intradayDecisionDelaySeconds, intradayExecutionModel } from '../strategy/intraday-market'
import { defaultXenonIntradayCorePolicy as xenon } from '../strategy/xenon-intraday-core/policy'
import { JevContractError, jevModel, retainedJevModel, retainedJevModelV49 } from './contract'
import type { JevInstructions } from './instructions-contract'
import {
  currentEquityMarketProfile,
  currentJevCandidateSymbols,
  currentJevMarketProfiles,
  currentJevUniverse,
  equityOnlyJevMarketProfiles,
  jevCandidateSymbols,
  jevMarketProfiles,
  jevUniverse,
  v52EquityOnlyJevMarketProfiles,
} from './markets'
import { hasRiskSymmetryProtocol, isJevProtocolV59, isJevProtocolV60, isJevProtocolV61 } from './protocol-features'
import { jevProtocolDescriptor } from './protocol-registry'
import { jevBehaviorHashForProtocol, retainedFixedBehaviorHash } from './serving-policy'
import {
  JevProtocolSchema,
  RegisteredJevProtocolSchema,
  compositeQuestionPolicyHash,
  entryQuestionPolicyHash,
  hashCompositeQuestions,
  longShortQuestionPolicyHash,
  morningV59EquityPolicyHash,
  retainedRollingV59EquityPolicyHash,
  retainedVetoV59EquityPolicyHash,
  retainedVerifiedStopQuestionPolicyHash,
  symmetricQuestionPolicyHash,
  v58EquityPolicyHash,
  v59EquityPolicyHash,
  v60EquityPolicyHash,
  v60OrderFlowEquityPolicyHash,
  v61EquityPolicyHash,
  verifiedStopQuestionPolicyHash,
  type JevProtocol,
  type RegisteredJevProtocol,
} from './protocol-schema'
import type { JevProtocolMaterial } from './retained-protocol-schemas'
import {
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
  v57EquityPolicyHash,
  v60MaximumGrossWeight,
  v60MaximumPositions,
  v60MaximumSymbolWeight,
} from './v47-equity-policy'

export {
  isJevProtocolV45,
  isJevProtocolV46,
  isJevProtocolV50,
  hasPostStopCooldownProtocol,
  hasShortBidDepthGateProtocol,
  hasRiskSymmetryProtocol,
  hasCompositeEntryProtocol,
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
  isJevProtocolV57OrNewer,
  isJevProtocolV58,
  isJevProtocolV59,
  isJevProtocolV59OrNewer,
  isJevProtocolV60,
  isJevProtocolV60OrNewer,
  isJevProtocolV61,
  isXenonProtocol,
  supportsXenonTripleRiskSizing,
  usesSetupPolicyBinding,
  usesXenonExecutionParityV2,
  usesXenonJevSystemOneFilter,
} from './protocol-features'

export {
  incumbentJevServingPolicy,
  incumbentXenonPolicyDescriptor,
  jevBehaviorHashForProtocol,
  jevServingBehaviorHash,
  retainedFixedBehaviorHash,
} from './serving-policy'

export {
  JevProtocolSchema,
  RegisteredJevProtocolSchema,
  XENON_TRIPLE_RISK_FLAG_KEY,
  XENON_V60_BASELINE_ENTRY_RISK_BUDGET_BPS,
  XENON_V60_BASELINE_RISK_MULTIPLIER,
  XENON_V60_TRIPLE_ENTRY_RISK_BUDGET_BPS,
  XENON_V60_TRIPLE_RISK_MULTIPLIER,
  XenonRiskScaleProfileSchema,
  canSelectXenonTripleRisk,
  compositeQuestionPolicyHash,
  jevProtocolSchemaForQuestionPolicy,
  reconciledXenonEquityPolicyHashes,
  requireXenonRiskScaleSelection,
  resolveXenonRiskScaleSelection,
  symmetricQuestionPolicyHash,
  usesReconciledXenonBaskets,
  usesXenonCompletedOrderFlow,
  usesXenonVetoes,
  v58EquityPolicyHash,
  v59EquityPolicy,
  v59EquityPolicyHash,
  v60EquityPolicy,
  v60EquityPolicyHash,
  v60EquityPolicyHashes,
  v60OrderFlowEquityPolicy,
  v60OrderFlowEquityPolicyHash,
  v61EquityPolicy,
  v61EquityPolicyHash,
  v60XenonScaledSizingPolicy,
  verifiedStopQuestionPolicyHash,
  xenonBaselineRiskSelection,
  xenonTripleRiskSelection,
  type JevProtocol,
  type RegisteredJevProtocol,
  type XenonRiskScaleProfile,
  type XenonRiskScaleSelection,
} from './protocol-schema'

export {
  HistoricalJevProtocolSchema,
  RetainedJevProtocolV30Schema,
  RetainedJevProtocolV31Schema,
  RetainedJevProtocolV32Schema,
  RetainedJevProtocolV33Schema,
  RetainedJevProtocolV34Schema,
  RetainedJevProtocolV35Schema,
  RetainedJevProtocolV36Schema,
  RetainedJevProtocolV37Schema,
  RetainedJevProtocolV38Schema,
  RetainedJevProtocolV39Schema,
  RetainedVisualJevProtocolSchema,
  retainedJevProtocolV37ParameterHash,
  type JevProtocolMaterial,
} from './retained-protocol-schemas'

export const usesJevOnlyInference = (protocol: Pick<JevProtocolMaterial, 'schemaVersion'>) =>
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
export const retainedRollingV59Document = Object.freeze({
  ...sessionV59,
  equityPolicyHash: retainedRollingV59EquityPolicyHash,
} as const)
export const retainedVetoV59Document = Object.freeze({
  ...sessionV59,
  equityPolicyHash: retainedVetoV59EquityPolicyHash,
})
export const candidateJevProtocolV59Document = Object.freeze({
  ...sessionV59,
  equityPolicyHash: v59EquityPolicyHash,
} as const)

export const candidateJevProtocolV60Document = Object.freeze({
  ...candidateJevProtocolV59Document,
  schemaVersion: 'bayn.jev.protocol.v60',
  equityPolicyHash: v60EquityPolicyHash,
  maximumPositions: v60MaximumPositions,
  maximumGrossWeight: v60MaximumGrossWeight,
  maximumSymbolWeight: v60MaximumSymbolWeight,
} as const)

export const candidateJevProtocolV60OrderFlowDocument = Object.freeze({
  ...candidateJevProtocolV60Document,
  equityPolicyHash: v60OrderFlowEquityPolicyHash,
} as const)

export const candidateJevProtocolV61Document = Object.freeze({
  ...candidateJevProtocolV60OrderFlowDocument,
  schemaVersion: 'bayn.jev.protocol.v61',
  equityPolicyHash: v61EquityPolicyHash,
} as const)

// The variant compiler replaces the instruction module. Bind its receipt to the document that
// executable will actually produce, without admitting the variant as the active protocol.
export const jevInstructionVariantParameterHash = (instructions: JevInstructions) =>
  hashCompositeQuestions(instructions.entry).pipe(
    Result.flatMap((questionPolicyHash) =>
      canonicalHashV1Result({ ...defaultJevProtocolDocument, entryQuestionPolicyHash: questionPolicyHash }),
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

export const activeJevProtocolDocument = candidateJevProtocolV61Document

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
  'bayn.jev.protocol.v60': candidateJevProtocolV60OrderFlowDocument,
  'bayn.jev.protocol.v61': activeJevProtocolDocument,
} as const

export const sourceJevProtocolDocument = (protocol: {
  readonly schemaVersion: keyof typeof jevDocumentsByVersion
  readonly equityPolicyHash?: string
}) => {
  if (isJevProtocolV59(protocol)) {
    if (protocol.equityPolicyHash === morningV59EquityPolicyHash) return retainedMorningV59Document
    if (protocol.equityPolicyHash === retainedRollingV59EquityPolicyHash) return retainedRollingV59Document
    if (protocol.equityPolicyHash === retainedVetoV59EquityPolicyHash) return retainedVetoV59Document
  }
  if (isJevProtocolV60(protocol) && protocol.equityPolicyHash === v60EquityPolicyHash) {
    return candidateJevProtocolV60Document
  }
  if (isJevProtocolV61(protocol)) {
    return candidateJevProtocolV61Document
  }
  return jevDocumentsByVersion[protocol.schemaVersion]
}

/**
 * Returns the canonical qualifying strategy protocol hash when `protocol` matches its registered
 * source document and `qualifyingForLiveAdmission` is true; otherwise returns `null`.
 */
export const qualifyingJevProtocolHash = (protocol: JevProtocol): string | null => {
  if (jevProtocolDescriptor(protocol)?.qualifyingForLiveAdmission !== true) return null
  const parameters = canonicalHashV1Result(protocol)
  const expected = canonicalHashV1Result(sourceJevProtocolDocument(protocol))
  if (Result.isFailure(parameters) || Result.isFailure(expected) || parameters.success !== expected.success) {
    return null
  }
  const identity = makeStrategyProtocolHashResult({
    name: 'jev',
    behaviorHash: jevBehaviorHashForProtocol(protocol),
    parameterHash: parameters.success,
    parameterSchemaVersion: protocol.schemaVersion,
  })
  return Result.isSuccess(identity) ? identity.success : null
}

/**
 * Qualification verifier for active and retained Jev protocols (v50, v52..v60).
 * Kept in `jev/protocol.ts` so `shadow-decision-contract.ts` stays disjoint from cutover PRs.
 */
export const matchesQualifyingJevProtocolIdentity = (protocol: JevProtocol, strategyProtocolHash: string): boolean => {
  const protocolHash = qualifyingJevProtocolHash(protocol)
  return protocolHash !== null && protocolHash === strategyProtocolHash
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
export function decodeJevProtocol(input: unknown): Result.Result<RegisteredJevProtocol, JevContractError>
export function decodeJevProtocol(input: unknown) {
  return Schema.decodeUnknownResult(
    RegisteredJevProtocolSchema,
    strictParseOptions,
  )(input).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Jev strategy protocol is invalid', cause })),
  )
}

export const jevBehaviorHash = retainedFixedBehaviorHash

const makeCandidateJevProtocolIdentity = <S extends string>(
  document: { readonly schemaVersion: S },
  equityPolicyHash: string,
) => {
  const behaviorHash = jevBehaviorHashForProtocol(document)
  const parameterHash = Result.getOrThrow(canonicalHashV1Result(document))
  return Object.freeze({
    schemaVersion: document.schemaVersion,
    behaviorHash,
    parameterHash,
    equityPolicyHash,
    protocolHash: Result.getOrThrow(
      makeStrategyProtocolHashResult({
        name: 'jev',
        behaviorHash,
        parameterHash,
        parameterSchemaVersion: document.schemaVersion,
      }),
    ),
  })
}

export const candidateJevProtocolV51Identity = makeCandidateJevProtocolIdentity(
  candidateJevProtocolV51Document,
  v51EquityPolicyHash,
)
export const candidateJevProtocolV52Identity = makeCandidateJevProtocolIdentity(
  candidateJevProtocolV52Document,
  v52EquityPolicyHash,
)
export const candidateJevProtocolV53Identity = makeCandidateJevProtocolIdentity(
  candidateJevProtocolV53Document,
  v53EquityPolicyHash,
)
export const candidateJevProtocolV54Identity = makeCandidateJevProtocolIdentity(
  candidateJevProtocolV54Document,
  v54EquityPolicyHash,
)
export const candidateJevProtocolV55Identity = makeCandidateJevProtocolIdentity(
  candidateJevProtocolV55Document,
  v55EquityPolicyHash,
)
export const candidateJevProtocolV56Identity = makeCandidateJevProtocolIdentity(
  candidateJevProtocolV56Document,
  v56EquityPolicyHash,
)
export const candidateJevProtocolV57Identity = makeCandidateJevProtocolIdentity(
  candidateJevProtocolV57Document,
  v57EquityPolicyHash,
)
export const candidateJevProtocolV58Identity = makeCandidateJevProtocolIdentity(
  candidateJevProtocolV58Document,
  v58EquityPolicyHash,
)
export const candidateJevProtocolV59Identity = makeCandidateJevProtocolIdentity(
  candidateJevProtocolV59Document,
  v59EquityPolicyHash,
)
export const candidateJevProtocolV60Identity = makeCandidateJevProtocolIdentity(
  candidateJevProtocolV60Document,
  v60EquityPolicyHash,
)
export const candidateJevProtocolV60OrderFlowIdentity = makeCandidateJevProtocolIdentity(
  candidateJevProtocolV60OrderFlowDocument,
  v60OrderFlowEquityPolicyHash,
)
export const candidateJevProtocolV61Identity = makeCandidateJevProtocolIdentity(
  candidateJevProtocolV61Document,
  v61EquityPolicyHash,
)
