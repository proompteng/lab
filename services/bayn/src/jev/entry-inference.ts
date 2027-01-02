import type { ChartStageInferenceSchema, ChartStageUsageSchema } from './chart-stage-contract'
import { Context, Data, type Effect, Option, Result, Schema } from 'effect'

import type { OperationalError } from '../errors'
import { instrumentMarket, MarketKind } from '../instruments'
import { parseUtcMillis } from '../time'
import { makeNativeChartEvidence, type NativeChartEvidence } from './chart-evidence'
import type { PreparedChartRequest } from './chart-questions'
import {
  makeStagedDispatchClaim,
  stageResponseIdentity,
  type StagedDispatchClaim,
  type StagedTerminalReceipt,
  type BaseStartEvidence,
} from './staged-checkpoint-schema'
import { type ChartAssessments, type ChartAssessmentsMaterial } from './chart-assessments'
import { assessPreparedChart, makeInitialChartStageRequest } from './staged-chart-questions'
import type { JevInference } from './client'
import { JevFailure, JevResponseSchema, type JevRequest } from './contract'
import type { DecisionsError } from './decisions'
type ChartStageInference = typeof ChartStageInferenceSchema.Type
import { jevEntryEconomics } from './entry-economics'
import { makeShortEntryProposals, mayHaveFundableShortSource } from './short-entry'
import { isLongEntryProposal, type NativeEntryProposal } from './native-entry-proposal'
import { makeNativeEntryJudgmentRequest } from './short-entry-questions'
import {
  compositeEntryContext,
  matchesEntryObservation,
  prepareEntryInferenceInput,
  type EntryInferenceInput,
  type EntryInferenceMaterial,
} from './entry-inference-input'
import { makeEntrySourceCandidates, makeEntryProposals, EntrySetup, ProposalRejection } from './entry-proposals'
import { makeEntryJudgmentRequest } from './entry-questions'
import { evaluateCompositeProposalStructure, makeCompositeEntryJudgmentRequest } from './composite-questions'
import {
  hasEquityShortProtocol,
  hasRiskSymmetryProtocol,
  isJevProtocolV54OrNewer,
  usesTimedAlphaFilter,
  usesXenonJevSystemOneFilter,
  hasCompositeEntryProtocol,
} from './protocol-features'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { classifyV60EntrySemantics } from './v60-xenon-evidence'
import { isDormantV62XenonProtocol } from './protocol-schema'
import { isPaperXenonV60OrNewerProtocol } from './xenon-rolling-flags'
import { decodeSetupCandidateNumericalContext } from './setup-candidate'
import { incumbentXenonEntryPolicy, type IncumbentXenonEntrySetup } from './setups/incumbent-entry'
import { lookupSetupById, lookupSetupByTag } from './setups/registry'
import type { AnySetupDefinition, CompiledServingPolicy } from './setups/types'
import { equityRiskParityMode, MacroContextSchema } from './v47-equity-policy'
import { hasPostStopCooldownProtocol } from './protocol'
import type { JevProviderDiagnostics } from './provider-diagnostics'

export type VisualFailureEvidence = {
  readonly category: DecisionsError['category']
  readonly httpStatus: number | null
  readonly responseHash: string | null
  readonly usage: typeof ChartStageUsageSchema.Type | null
  readonly providerDiagnostics?: JevProviderDiagnostics
}
type ProposalEvaluation = {
  readonly proposals: readonly NativeEntryProposal[]
  readonly rejections: readonly { readonly setup: EntrySetup; readonly reason: ProposalRejection }[]
}
type HandoffDispositionFor<A extends ChartAssessmentsMaterial> =
  | { readonly status: 'SOURCE_INFEASIBLE' }
  | { readonly status: 'VISUAL_FAILED'; readonly failure: VisualFailureEvidence }
  | {
      readonly status: 'PREPARATION_FAILED'
      readonly visual: ChartStageInference
      readonly reason: 'VISUAL_RECEIPT_MISMATCH' | 'DERIVATION_CONTRACT' | 'BASE_START_FAILED'
    }
  | {
      readonly status: 'NO_FUNDED_PROPOSALS'
      readonly visual: ChartStageInference
      readonly assessments: A
      readonly evaluation: ProposalEvaluation
    }
  | {
      readonly status: 'READY'
      readonly visual: ChartStageInference
      readonly assessments: A
      readonly evaluation: ProposalEvaluation
      readonly jevRequest: JevRequest
      readonly jevRequestHash: string
    }

type HandoffDisposition = HandoffDispositionFor<ChartAssessments>

export type XenonV59HandoffDisposition =
  | { readonly status: 'SOURCE_INFEASIBLE' }
  | {
      readonly status: 'READY'
      readonly jevRequest: JevRequest
      readonly jevRequestHash: string
    }

export interface XenonV59EntryHandoff {
  readonly schemaVersion: 'bayn.entry-handoff.v6'
  readonly requestId: string
  readonly inputHash: string
  readonly visualRequestHash: string
  readonly recordedAt: string
  readonly disposition: XenonV59HandoffDisposition
  readonly handoffHash: string
}

export interface CurrentEntryHandoff {
  readonly schemaVersion: 'bayn.entry-handoff.v5'
  readonly requestId: string
  readonly inputHash: string
  readonly visualRequestHash: string
  readonly recordedAt: string
  readonly disposition: HandoffDisposition
  readonly handoffHash: string
}
export type EntryHandoff =
  | XenonV59EntryHandoff
  | CurrentEntryHandoff
  | (Omit<CurrentEntryHandoff, 'schemaVersion'> & {
      readonly schemaVersion: 'bayn.entry-handoff.v4'
      readonly baseStart: BaseStartEvidence
    })

export type EntryHandoffMaterial =
  | XenonV59EntryHandoff
  | (Omit<CurrentEntryHandoff, 'disposition' | 'schemaVersion'> & {
      readonly schemaVersion:
        | 'bayn.entry-handoff.v1'
        | 'bayn.entry-handoff.v2'
        | 'bayn.entry-handoff.v3'
        | 'bayn.entry-handoff.v4'
        | 'bayn.entry-handoff.v5'
      readonly disposition: HandoffDispositionFor<ChartAssessmentsMaterial>
      readonly baseStart?: BaseStartEvidence
    })

export type VisualTransition = {
  readonly terminal: StagedTerminalReceipt
  readonly successor: { readonly kind: 'NONE' } | { readonly kind: 'HANDOFF'; readonly handoff: EntryHandoff }
}

export type EntryStageTransition =
  | VisualTransition
  | { readonly terminal: null; readonly successor: { readonly kind: 'HANDOFF'; readonly handoff: EntryHandoff } }

export class EntryInferenceJournal extends Context.Service<
  EntryInferenceJournal,
  {
    readonly recordVisualClaims: (
      claims: readonly StagedDispatchClaim[],
    ) => Effect.Effect<readonly { readonly requestId: string; readonly dispatchAllowed: boolean }[], OperationalError>
    readonly recordTransitions: (
      transitions: readonly EntryStageTransition[],
    ) => Effect.Effect<readonly { readonly requestId: string; readonly dispatchAllowed: boolean }[], OperationalError>
  }
>()('@proompteng/bayn/EntryInferenceJournal') {}

export interface EntryInferenceClaim {
  readonly requestId: string
  readonly input: EntryInferenceInput
  readonly observedAt: string
  readonly expiresAt: string
  readonly claimedAt: string
  readonly servingPolicy?: CompiledServingPolicy<AnySetupDefinition>
}

export interface PresentedInstalledSetupEntryRequest {
  readonly jevRequest: JevRequest
  readonly jevRequestHash: string
  readonly chartHash: string
}

export const presentInstalledSetupEntryRequest = (
  input: Pick<EntryInferenceMaterial, 'numericalState'>,
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
) =>
  Result.gen(function* () {
    const candidate = yield* decodeSetupCandidateNumericalContext(input.numericalState['setupCandidate'])
    const policy = servingPolicy ?? incumbentXenonEntryPolicy
    if (policy.policyVersionHash !== candidate.policyVersionHash) {
      return yield* Result.fail(
        new EntryInferenceError({
          category: 'INPUT',
          message: 'Installed setup candidate policyVersionHash does not match the active servingPolicy',
        }),
      )
    }
    const setup = yield* lookupSetupById(policy, candidate.setupId).pipe(
      Result.mapError((cause) => new EntryInferenceError({ category: 'INPUT', message: cause.message, cause })),
    )
    if (
      setup.workflow === undefined ||
      setup.ref.versionHash !== candidate.setupVersionHash ||
      setup.tags?.includes(candidate.tag) !== true
    ) {
      return yield* Result.fail(
        new EntryInferenceError({
          category: 'INPUT',
          message: `Installed setup ${candidate.setupId} does not match candidate version, tag, or workflow adapter`,
        }),
      )
    }
    const facts = yield* setup.workflow
      .decodeEntryFacts(candidate.entryFacts)
      .pipe(Result.mapError((cause) => new EntryInferenceError({ category: 'INPUT', message: cause.message, cause })))
    const presented = yield* setup.workflow
      .presentEntry(facts)
      .pipe(Result.mapError((cause) => new EntryInferenceError({ category: 'INPUT', message: cause.message, cause })))
    return {
      jevRequest: presented.request,
      jevRequestHash: presented.requestHash,
      chartHash: presented.bindingHash,
    } satisfies PresentedInstalledSetupEntryRequest
  })

export const prepareClaimedEntry = (claim: EntryInferenceClaim) =>
  Result.gen(function* () {
    const prepared = yield* prepareEntryInferenceInput(
      claim.input,
      claim.servingPolicy === undefined ? undefined : { servingPolicy: claim.servingPolicy },
    )
    const observed = parseUtcMillis(claim.observedAt)
    const expires = parseUtcMillis(claim.expiresAt)
    const started = parseUtcMillis(claim.claimedAt)
    const windowEnd = parseUtcMillis(prepared.input.chartSource.windowEndAt)
    if (
      observed === undefined ||
      expires === undefined ||
      started === undefined ||
      windowEnd === undefined ||
      ![observed, expires, started, windowEnd].every(Number.isSafeInteger) ||
      !matchesEntryObservation(prepared.input, claim.observedAt) ||
      started < observed ||
      started >= expires ||
      windowEnd > observed ||
      expires - observed !== prepared.input.protocol.inferenceValidityMs
    )
      return yield* Result.fail(
        new EntryInferenceError({
          category: 'DEADLINE',
          message: 'Entry inference claim is outside its original evidence window',
        }),
      )
    if (usesXenonJevSystemOneFilter(prepared.input.protocol) || isDormantV62XenonProtocol(prepared.input.protocol)) {
      if (prepared.input.numericalState['setupCandidate'] !== undefined) {
        const installedSetupPrepared = yield* presentInstalledSetupEntryRequest(prepared.input, claim.servingPolicy)
        return {
          claim,
          prepared,
          chart: null,
          visualRequest: null,
          visualClaim: null,
          xenonPrepared: null,
          installedSetupPrepared,
          sourceFeasibility: {
            feasible: true,
            reason: EntrySourceFeasibilityReason.Feasible,
            supportBarCount: prepared.input.chartSource.bars.length,
            resistanceBarCount: prepared.input.chartSource.bars.length,
            baseWindowCount: 1,
          },
        }
      }
      if (
        (isPaperXenonV60OrNewerProtocol(prepared.input.protocol) ||
          isDormantV62XenonProtocol(prepared.input.protocol)) &&
        classifyV60EntrySemantics(prepared.input) !== 'active'
      ) {
        return yield* Result.fail(
          new EntryInferenceError({
            category: 'INPUT',
            message: 'Live V60 entry inference requires active V60 entry economics semantics',
          }),
        )
      }
      const rawXenonCandidate = prepared.input.numericalState['xenonCandidate']
      const xenonPrepared = yield* (() => {
        if (
          typeof rawXenonCandidate === 'object' &&
          rawXenonCandidate !== null &&
          'tag' in rawXenonCandidate &&
          typeof rawXenonCandidate['tag'] === 'string'
        ) {
          const activeEntryPolicy = claim.servingPolicy ?? incumbentXenonEntryPolicy
          const resolvedSetup = lookupSetupByTag(activeEntryPolicy, rawXenonCandidate['tag'])
          if (Result.isFailure(resolvedSetup)) {
            return Result.fail(
              new EntryInferenceError({
                category: 'INPUT',
                message: resolvedSetup.failure.message,
                cause: resolvedSetup.failure,
              }),
            )
          }
          if (resolvedSetup.success.workflow !== undefined) {
            return Result.fail(
              new EntryInferenceError({
                category: 'INPUT',
                message: `Workflow setup tag ${rawXenonCandidate['tag']} cannot use incumbent Xenon entry presenter`,
              }),
            )
          }
          return (resolvedSetup.success as IncumbentXenonEntrySetup).entry.present(prepared.input, activeEntryPolicy)
        }
        return buildV59XenonJevRequestFromEntryInput(prepared.input, claim.servingPolicy)
      })()
      return {
        claim,
        prepared,
        chart: null,
        visualRequest: null,
        visualClaim: null,
        xenonPrepared,
        installedSetupPrepared: null,
        sourceFeasibility: {
          feasible: true,
          reason: EntrySourceFeasibilityReason.Feasible,
          supportBarCount: prepared.input.chartSource.bars.length,
          resistanceBarCount: prepared.input.chartSource.bars.length,
          baseWindowCount: 1,
        },
      }
    }
    const chart = yield* makeNativeChartEvidence(prepared.input.chartSource)
    const visualRequest = yield* makeInitialChartStageRequest({
      chart,
      protocol: prepared.input.protocol,
      funding: prepared.input.funding,
    })
    const sourceFeasibility = yield* evaluateEntrySourceFeasibility(prepared.input, chart)
    const visualClaim = sourceFeasibility.feasible
      ? yield* makeStagedDispatchClaim({
          schemaVersion: 'bayn.staged-dispatch-claim.v1',
          stage: 'CHART',
          requestId: claim.requestId,
          providerRequestHash: visualRequest.requestHash,
          predecessorHash: null,
          selectedEnd: null,
          claimedAt: claim.claimedAt,
          expiresAt: claim.expiresAt,
        })
      : null
    return {
      claim,
      prepared,
      chart,
      visualRequest,
      visualClaim,
      xenonPrepared: null,
      installedSetupPrepared: null,
      sourceFeasibility,
    }
  })

export class EntryInferenceError extends Data.TaggedError('EntryInferenceError')<{
  readonly message: string
  readonly category: 'INPUT' | 'DEADLINE' | 'EXISTING_HANDOFF'
  readonly cause?: unknown
}> {}

const decodeMacroContext = Schema.decodeUnknownResult(MacroContextSchema)
const decodeSessionObservedAt = Schema.decodeUnknownOption(Schema.Struct({ observedAt: Schema.String }))

export type EntryInferenceCompletion = {
  readonly handoff: EntryHandoff
  readonly completedAt: string
  readonly jev:
    | { readonly status: 'RECEIVED'; readonly inference: JevInference }
    | {
        readonly status: 'FAILED'
        readonly failure: JevFailure
        readonly httpStatus: number | null
        readonly responseHash: string | null
        readonly usage: typeof JevResponseSchema.fields.usage.Type | null
        readonly providerDiagnostics?: JevProviderDiagnostics
      }
    | { readonly status: 'NOT_REQUESTED' }
    | { readonly status: 'NOT_DISPATCHED' }
    | { readonly status: 'OMITTED_BY_POLICY' }
}

export enum EntrySourceFeasibilityReason {
  Feasible = 'FEASIBLE',
  NoExecutableQuantity = 'NO_EXECUTABLE_QUANTITY',
  NoFundedSourceStructure = 'NO_FUNDED_SOURCE_STRUCTURE',
}

export interface EntrySourceFeasibility {
  readonly feasible: boolean
  readonly reason: EntrySourceFeasibilityReason
  readonly supportBarCount: number
  readonly resistanceBarCount: number
  readonly baseWindowCount: number
}

export const evaluateEntrySourceFeasibility = (
  input: Pick<EntryInferenceMaterial, 'protocol' | 'funding'> & Partial<Pick<EntryInferenceMaterial, 'numericalState'>>,
  chart: Result.Result.Success<ReturnType<typeof makeNativeChartEvidence>>,
) =>
  Result.gen(function* () {
    const economics = yield* jevEntryEconomics({
      feeAt: chart.windowEndAt,
      protocol: input.protocol,
      symbol: chart.symbol,
      bidMicros: BigInt(input.funding.bidMicros),
      askMicros: BigInt(input.funding.askMicros),
      capitalMicros: input.funding.capitalMicros,
      cryptoFeeTier: input.funding.cryptoFeeTier,
    })
    if (economics === null)
      return {
        feasible: false,
        reason: EntrySourceFeasibilityReason.NoExecutableQuantity,
        supportBarCount: 0,
        resistanceBarCount: 0,
        baseWindowCount: 0,
      } satisfies EntrySourceFeasibility
    const macro = hasCompositeEntryProtocol(input.protocol)
      ? yield* decodeMacroContext(input.numericalState?.['macro'])
      : undefined
    const usesEquityFunding =
      usesTimedAlphaFilter(input.protocol) && instrumentMarket(chart.symbol) === MarketKind.Equity
    const cooldownSides = hasPostStopCooldownProtocol(input.protocol) ? (input.funding.postStopCooldownSides ?? []) : []
    const longBlocked = cooldownSides.includes('LONG')
    const shortBlocked = cooldownSides.includes('SHORT')
    const candidates = longBlocked
      ? { supportBarIds: [] as readonly string[], resistanceBarIds: [] as readonly string[], baseWindows: [] as const }
      : yield* makeEntrySourceCandidates({
          ...(macro === undefined ? {} : { sizingMode: equityRiskParityMode(input.protocol, macro.long) }),
          chart,
          economics,
          protocol: input.protocol,
          bidMicros: BigInt(input.funding.bidMicros),
          ...(usesEquityFunding
            ? {
                capitalMicros: input.funding.capitalMicros,
                ...(input.funding.tradeAnchoredContext === undefined
                  ? {}
                  : { tradeAnchoredContext: input.funding.tradeAnchoredContext }),
              }
            : {}),
        })
    const shortEnabled = hasEquityShortProtocol(input.protocol)
    const shortFeasible =
      shortEnabled && !shortBlocked && input.funding.equityShortEligibility !== undefined
        ? yield* mayHaveFundableShortSource({
            ...(macro === undefined ? {} : { sizingMode: equityRiskParityMode(input.protocol, macro.short) }),
            chart,
            protocol: input.protocol,
            bidMicros: BigInt(input.funding.bidMicros),
            askMicros: BigInt(input.funding.askMicros),
            capitalMicros: input.funding.capitalMicros,
            ...(input.funding.displayedBidQuantityAtoms === undefined
              ? {}
              : { displayedBidQuantityAtoms: BigInt(input.funding.displayedBidQuantityAtoms) }),
            ...(usesEquityFunding && input.funding.tradeAnchoredContext !== undefined
              ? { tradeAnchoredContext: input.funding.tradeAnchoredContext }
              : {}),
          })
        : false
    const feasible =
      shortFeasible ||
      candidates.baseWindows.length > 0 ||
      (candidates.supportBarIds.length > 0 && candidates.resistanceBarIds.length > 0)
    return {
      feasible,
      reason: feasible ? EntrySourceFeasibilityReason.Feasible : EntrySourceFeasibilityReason.NoFundedSourceStructure,
      supportBarCount: candidates.supportBarIds.length,
      resistanceBarCount: candidates.resistanceBarIds.length,
      baseWindowCount: candidates.baseWindows.length,
    } satisfies EntrySourceFeasibility
  })

export const hasFeasibleEntrySource = (
  input: Pick<EntryInferenceMaterial, 'protocol' | 'funding'> & Partial<Pick<EntryInferenceMaterial, 'numericalState'>>,
  chart: Result.Result.Success<ReturnType<typeof makeNativeChartEvidence>>,
) => evaluateEntrySourceFeasibility(input, chart).pipe(Result.map((result) => result.feasible))

export const deriveEntryHandoffDisposition = (
  {
    input,
    chart,
    visualRequest,
  }: {
    readonly input: EntryInferenceInput
    readonly chart: NativeChartEvidence
    readonly visualRequest: PreparedChartRequest
  },
  visual: ChartStageInference,
) =>
  Result.gen(function* () {
    return yield* deriveEntryDispositionForChart(
      input,
      visual,
      chart,
      yield* assessPreparedChart(
        { chart, protocol: input.protocol, funding: input.funding },
        visualRequest,
        stageResponseIdentity(visual),
      ),
      makeEntryJudgmentRequest,
    )
  })

export const deriveEntryDispositionForChart = <A extends ChartAssessmentsMaterial>(
  input: Pick<EntryInferenceMaterial, 'numericalState' | 'protocol' | 'funding'>,
  visual: ChartStageInference,
  chart: Result.Result.Success<ReturnType<typeof makeNativeChartEvidence>>,
  assessments: A,
  prepareJudgments: typeof makeEntryJudgmentRequest,
) =>
  Result.gen(function* () {
    const economics = yield* jevEntryEconomics({
      feeAt: chart.windowEndAt,
      protocol: input.protocol,
      symbol: chart.symbol,
      bidMicros: BigInt(input.funding.bidMicros),
      askMicros: BigInt(input.funding.askMicros),
      capitalMicros: input.funding.capitalMicros,
      cryptoFeeTier: input.funding.cryptoFeeTier,
    })
    const composite = hasCompositeEntryProtocol(input.protocol)
      ? yield* compositeEntryContext(input.numericalState)
      : undefined
    const macro = composite?.macro
    const usesEquityFunding =
      usesTimedAlphaFilter(input.protocol) && instrumentMarket(chart.symbol) === MarketKind.Equity
    const observedAt = Option.getOrUndefined(
      decodeSessionObservedAt(input.numericalState['session']).pipe(Option.map((session) => session.observedAt)),
    )
    const cooldownSides = hasPostStopCooldownProtocol(input.protocol) ? (input.funding.postStopCooldownSides ?? []) : []
    const longBlocked = cooldownSides.includes('LONG')
    const shortBlocked = cooldownSides.includes('SHORT')
    const evaluation = longBlocked
      ? {
          proposals: [],
          rejections: [EntrySetup.SupportRecovery, EntrySetup.BaseBreakout].map((setup) => ({
            setup,
            reason: ProposalRejection.PostStopCooldown,
          })),
        }
      : economics === null
        ? {
            proposals: [],
            rejections: [EntrySetup.SupportRecovery, EntrySetup.BaseBreakout].map((setup) => ({
              setup,
              reason: ProposalRejection.NoQuantity,
            })),
          }
        : yield* makeEntryProposals({
            ...(macro === undefined ? {} : { sizingMode: equityRiskParityMode(input.protocol, macro.long) }),
            chart,
            assessments,
            economics,
            protocol: input.protocol,
            bidMicros: BigInt(input.funding.bidMicros),
            ...(usesEquityFunding
              ? {
                  capitalMicros: input.funding.capitalMicros,
                  ...(input.funding.tradeAnchoredContext === undefined
                    ? {}
                    : { tradeAnchoredContext: input.funding.tradeAnchoredContext }),
                  ...(observedAt === undefined ? {} : { evaluatedAt: observedAt }),
                }
              : {}),
          })
    const symmetric = hasRiskSymmetryProtocol(input.protocol)
    const shortEnabled = input.protocol.schemaVersion === 'bayn.jev.protocol.v41' || symmetric
    const shortProposals =
      shortEnabled && !shortBlocked && input.funding.equityShortEligibility !== undefined
        ? yield* makeShortEntryProposals({
            ...(macro === undefined ? {} : { sizingMode: equityRiskParityMode(input.protocol, macro.short) }),
            chart,
            assessments,
            protocol: input.protocol,
            bidMicros: BigInt(input.funding.bidMicros),
            askMicros: BigInt(input.funding.askMicros),
            capitalMicros: input.funding.capitalMicros,
            ...(input.funding.displayedBidQuantityAtoms === undefined
              ? {}
              : { displayedBidQuantityAtoms: BigInt(input.funding.displayedBidQuantityAtoms) }),
            ...(usesEquityFunding
              ? {
                  ...(input.funding.tradeAnchoredContext === undefined
                    ? {}
                    : { tradeAnchoredContext: input.funding.tradeAnchoredContext }),
                  ...(observedAt === undefined ? {} : { evaluatedAt: observedAt }),
                }
              : {}),
          })
        : []
    const combinedProposals = [...evaluation.proposals, ...shortProposals]
    let proposalsForStage2: readonly NativeEntryProposal[] = combinedProposals
    let rejectionsForStage2 = evaluation.rejections
    if (composite !== undefined && isJevProtocolV54OrNewer(input.protocol) && combinedProposals.length > 0) {
      const kept: NativeEntryProposal[] = []
      const extraRejections: { readonly setup: EntrySetup; readonly reason: ProposalRejection }[] = []
      for (const proposal of combinedProposals) {
        const structure = yield* evaluateCompositeProposalStructure(
          chart,
          proposal,
          composite.candidate.priceWindow.expectedBarCount,
        )
        if (structure.structurallyValid) {
          kept.push(proposal)
        } else if (isLongEntryProposal(proposal)) {
          extraRejections.push({
            setup: proposal.source.setup,
            reason:
              !structure.stopBeyondStructure || structure.stopTouchedSinceStructure
                ? ProposalRejection.InvalidPrices
                : ProposalRejection.IncoherentStructure,
          })
        }
      }
      proposalsForStage2 = kept
      rejectionsForStage2 = [...evaluation.rejections, ...extraRejections]
    }
    const nativeEvaluation = { ...evaluation, proposals: proposalsForStage2, rejections: rejectionsForStage2 }
    const requestInput = {
      model: input.protocol.model,
      numericalState: input.numericalState,
      chart,
      assessments,
    }
    const jev = yield* composite !== undefined
      ? makeCompositeEntryJudgmentRequest({
          model: input.protocol.model,
          chart,
          assessments,
          proposals: nativeEvaluation.proposals,
          funding: input.funding,
          macro: composite.macro,
          expectedBarCount: composite.candidate.priceWindow.expectedBarCount,
        })
      : shortEnabled
        ? makeNativeEntryJudgmentRequest({ ...requestInput, symmetric, proposals: nativeEvaluation.proposals })
        : prepareJudgments({ ...requestInput, proposals: nativeEvaluation.proposals.filter(isLongEntryProposal) })
    return jev === null
      ? ({ status: 'NO_FUNDED_PROPOSALS', visual, assessments, evaluation: nativeEvaluation } as const)
      : ({
          status: 'READY',
          visual,
          assessments,
          evaluation: nativeEvaluation,
          jevRequest: jev.request,
          jevRequestHash: jev.requestHash,
        } as const)
  })
