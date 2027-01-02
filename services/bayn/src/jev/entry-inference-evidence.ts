import { types } from 'node:util'
import { hasBoxChartProtocol, isJevProtocolV62OrNewer, usesXenonJevSystemOneFilter } from './protocol-features'
import { isDormantV62XenonProtocol } from './protocol-schema'
import {
  buildRetainedV60FocusedLegacyLegendXenonJevRequestFromEntryInput,
  buildRetainedV60XenonJevRequestFromEntryInput,
  buildV59XenonJevRequestFromEntryInput,
  type BuiltV59XenonCandidateRequest,
} from './v59-xenon-candidate-request'
import { incumbentXenonEntryPolicy, type IncumbentXenonEntrySetup } from './setups/incumbent-entry'
import { lookupSetupByTag } from './setups/registry'
import type { AnySetupDefinition, CompiledServingPolicy } from './setups/types'
import { isPaperXenonV60OrNewerProtocol } from './xenon-rolling-flags'
import {
  ChartStageInferenceSchema,
  ChartStageUsageSchema,
  decodeChartStageResponse,
  validChartStageUsage,
} from './chart-stage-contract'
import { Result, Schema } from 'effect'

import { canonicalHashV1Result, canonicalJsonEqualV1 } from '../hash'
import { freezeEvidence, isFrozenEvidence } from '../immutable-evidence'
import { createInternalSlot } from '../internal-brand'
import { Sha256Schema, UtcInstantSchema, strictParseOptions } from '../schemas'
import { makeNativeChartEvidence, type NativeChartEvidence } from './chart-evidence'
import { ChartAssessmentsSchema, type ChartAssessmentsMaterial } from './chart-assessments'
import {
  authenticateJevResponse,
  decodeJevResponse,
  isPreparedJevRequestObject,
  isVerifiedJevResponse,
  JevContractError,
  JevFailure,
  JevInferenceSchema,
  JevRequestSchema,
  type JevRequest,
  JevResponseSchema,
  prepareJevRequest,
} from './contract'
import {
  decodeDecisionsResponse,
  prepareDecisionsRequest,
  type DecisionsError,
  type DecisionsResponse,
} from './decisions'
import {
  deriveEntryDispositionForChart,
  hasFeasibleEntrySource,
  presentInstalledSetupEntryRequest,
  type EntryHandoffMaterial,
  type EntryInferenceCompletion,
  type EntryStageTransition,
  type XenonV59EntryHandoff,
} from './entry-inference'
import type { JevEvaluationRequest } from './evidence'
import {
  isPreparedEntryInferenceSource,
  prepareEntryInferenceInput,
  verifyEntryInferenceSource,
  type PreparedEntryInferenceSource,
  type EntryInferenceInput,
  type EntryInferenceMaterial,
} from './entry-inference-input'
import { EntrySetup, ProposalRejection } from './entry-proposals'
import { NativeEntryProposalSchema } from './native-entry-proposal'
import { makeEntryJudgmentRequest } from './entry-questions'
import {
  BaseStartEvidenceSchema,
  makeStagedSkipReceipt,
  stageResponseIdentity,
  type ChartStageCodecs,
  type ChartCheckpointCodecs,
} from './staged-checkpoint-schema'
import * as chartStages from './staged-chart-questions'
import { JevProviderDiagnosticsSchema } from './provider-diagnostics'

const HttpStatus = Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 })))
const Evaluation = Schema.Struct({
  proposals: Schema.Array(NativeEntryProposalSchema).check(Schema.isMaxLength(4)),
  rejections: Schema.Array(Schema.Struct({ setup: Schema.Enum(EntrySetup), reason: Schema.Enum(ProposalRejection) })),
})
const makeDispositionSchema = <S extends Schema.Top>(assessments: S) =>
  Schema.Union([
    Schema.Struct({ status: Schema.Literal('SOURCE_INFEASIBLE') }),
    Schema.Struct({
      status: Schema.Literal('VISUAL_FAILED'),
      failure: Schema.Struct({
        category: Schema.Literals(['REQUEST', 'TRANSPORT', 'STATUS', 'RESPONSE', 'DEADLINE']),
        httpStatus: HttpStatus,
        responseHash: Schema.NullOr(Sha256Schema),
        usage: Schema.NullOr(ChartStageUsageSchema),
        providerDiagnostics: Schema.optionalKey(JevProviderDiagnosticsSchema),
      }),
    }),
    Schema.Struct({
      status: Schema.Literal('PREPARATION_FAILED'),
      visual: ChartStageInferenceSchema,
      reason: Schema.Literals(['VISUAL_RECEIPT_MISMATCH', 'DERIVATION_CONTRACT', 'BASE_START_FAILED']),
    }),
    Schema.Struct({
      status: Schema.Literal('NO_FUNDED_PROPOSALS'),
      visual: ChartStageInferenceSchema,
      assessments,
      evaluation: Evaluation,
    }),
    Schema.Struct({
      status: Schema.Literal('READY'),
      visual: ChartStageInferenceSchema,
      assessments,
      evaluation: Evaluation,
      jevRequest: JevRequestSchema,
      jevRequestHash: Sha256Schema,
    }),
  ])
export const makeEntryHandoffSchema = <
  V extends
    | 'bayn.entry-handoff.v1'
    | 'bayn.entry-handoff.v2'
    | 'bayn.entry-handoff.v3'
    | 'bayn.entry-handoff.v4'
    | 'bayn.entry-handoff.v5',
  S extends Schema.Top,
>(
  schemaVersion: V,
  assessments: S,
) =>
  Schema.Struct({
    schemaVersion: Schema.Literal(schemaVersion),
    requestId: Sha256Schema,
    inputHash: Sha256Schema,
    visualRequestHash: Sha256Schema,
    recordedAt: UtcInstantSchema,
    disposition: makeDispositionSchema(assessments),
    handoffHash: Sha256Schema,
  })
const RetainedStagedHandoffSchema = Schema.Struct({
  ...makeEntryHandoffSchema('bayn.entry-handoff.v4', ChartAssessmentsSchema).fields,
  baseStart: Schema.suspend(() => BaseStartEvidenceSchema),
})
export const XenonV59EntryHandoffSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.entry-handoff.v6'),
  requestId: Sha256Schema,
  inputHash: Sha256Schema,
  visualRequestHash: Sha256Schema,
  recordedAt: UtcInstantSchema,
  disposition: Schema.Union([
    Schema.Struct({ status: Schema.Literal('SOURCE_INFEASIBLE') }),
    Schema.Struct({
      status: Schema.Literal('READY'),
      jevRequest: JevRequestSchema,
      jevRequestHash: Sha256Schema,
    }),
  ]),
  handoffHash: Sha256Schema,
})
export const CurrentEntryHandoffSchema = makeEntryHandoffSchema('bayn.entry-handoff.v5', ChartAssessmentsSchema)
export const EntryHandoffSchema = Schema.Union([
  XenonV59EntryHandoffSchema,
  CurrentEntryHandoffSchema,
  RetainedStagedHandoffSchema,
])
export const makeEntryInferenceCompletionSchema = <S extends Schema.Top>(handoff: S) =>
  Schema.Struct({
    handoff,
    completedAt: UtcInstantSchema,
    jev: Schema.Union([
      Schema.Struct({ status: Schema.Literal('RECEIVED'), inference: JevInferenceSchema }),
      Schema.Struct({
        status: Schema.Literal('FAILED'),
        failure: Schema.Enum(JevFailure),
        httpStatus: HttpStatus,
        responseHash: Schema.NullOr(Sha256Schema),
        usage: Schema.NullOr(JevResponseSchema.fields.usage),
        providerDiagnostics: Schema.optionalKey(JevProviderDiagnosticsSchema),
      }),
      Schema.Struct({ status: Schema.Literal('NOT_REQUESTED') }),
      Schema.Struct({ status: Schema.Literal('NOT_DISPATCHED') }),
      Schema.Struct({ status: Schema.Literal('OMITTED_BY_POLICY') }),
    ]),
  })
const EntryInferenceCompletionEnvelopeSchema = makeEntryInferenceCompletionSchema(Schema.Unknown)
export const EntryInferenceCompletionSchema = makeEntryInferenceCompletionSchema(EntryHandoffSchema)

type EntrySource = {
  readonly requestId: string
  readonly input: EntryInferenceInput
  readonly observedAt: string
  readonly expiresAt: string
  readonly servingPolicy?: CompiledServingPolicy<AnySetupDefinition>
}
const invalid = (message: string) => Result.fail(new JevContractError({ message }))

export const decodeEntryHandoff = (source: EntrySource, input: unknown) =>
  Result.gen(function* () {
    const prepared = yield* prepareEntryInferenceInput(
      source.input,
      source.servingPolicy === undefined ? undefined : { servingPolicy: source.servingPolicy },
    )
    if (isJevProtocolV62OrNewer(prepared.input.protocol) && !isDormantV62XenonProtocol(prepared.input.protocol))
      return yield* invalid('Xenon v62 handoff verification requires trusted bayn.jev.protocol.v62 policy binding')
    if (usesXenonJevSystemOneFilter(prepared.input.protocol) || isDormantV62XenonProtocol(prepared.input.protocol))
      return yield* decodeXenonV59EntryHandoff({ ...source, input: prepared.input }, input, prepared.requestHash)
    return yield* decodeBoxEntryHandoff(
      { ...source, input: prepared.input },
      input,
      prepared.requestHash,
      makeEntryJudgmentRequest,
    )
  })

/**
 * Verifies a Xenon single-stage handoff against an already-materialized `EntryInferenceMaterial`,
 * including dormant `bayn.jev.protocol.v62` bound to `v62EquityPolicyHash`, without activating v62
 * inside `JevProtocolSchema` or `prepareEntryInferenceInput`.
 */
export const decodeXenonEntryHandoff = (
  source: Omit<EntrySource, 'input'> & { readonly input: EntryInferenceMaterial },
  input: unknown,
) =>
  Result.gen(function* () {
    const { protocol } = source.input
    if (isJevProtocolV62OrNewer(protocol) && !isDormantV62XenonProtocol(protocol))
      return yield* invalid('Xenon v62 handoff verification requires trusted bayn.jev.protocol.v62 policy binding')
    if (!usesXenonJevSystemOneFilter(protocol) && !isDormantV62XenonProtocol(protocol))
      return yield* invalid('Xenon entry handoff requires a Xenon System One protocol')
    const verified = yield* verifyEntryInferenceSource(
      source.input,
      source.servingPolicy === undefined ? undefined : { servingPolicy: source.servingPolicy },
    )
    return yield* decodeXenonV59EntryHandoff(source, input, verified.requestHash)
  })

const XenonV59ReadyHandoffEnvelopeSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.entry-handoff.v6'),
  requestId: Sha256Schema,
  inputHash: Sha256Schema,
  visualRequestHash: Sha256Schema,
  recordedAt: UtcInstantSchema,
  disposition: Schema.Struct({
    status: Schema.Literal('READY'),
    jevRequest: Schema.Unknown,
    jevRequestHash: Sha256Schema,
  }),
  handoffHash: Sha256Schema,
})
const decodeXenonV59ReadyHandoffEnvelope = Schema.decodeUnknownResult(
  XenonV59ReadyHandoffEnvelopeSchema,
  strictParseOptions,
)

type XenonV59HandoffBinding = {
  readonly requestId: string
  readonly observedAt: string
}

const authenticatedXenonV59HandoffSlot = createInternalSlot<
  XenonV59HandoffBinding & {
    readonly inputHash: string
    readonly policyVersionHash: string
    readonly handoff: XenonV59EntryHandoff
  }
>('bayn.jev.authenticatedXenonV59Handoff')

const entryPolicyVersionHash = (servingPolicy?: CompiledServingPolicy<AnySetupDefinition>): string =>
  (servingPolicy ?? incumbentXenonEntryPolicy).policyVersionHash

export const authenticateXenonV59EntryHandoff = (
  source: XenonV59HandoffBinding,
  inputHash: string,
  handoff: XenonV59EntryHandoff,
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
): XenonV59EntryHandoff => {
  if (isAuthenticatedXenonV59EntryHandoff(source, inputHash, handoff, servingPolicy)) return handoff
  const target = Object.isExtensible(handoff) ? handoff : Object.assign({}, handoff)
  authenticatedXenonV59HandoffSlot.attach(target, {
    requestId: source.requestId,
    observedAt: source.observedAt,
    inputHash,
    policyVersionHash: entryPolicyVersionHash(servingPolicy),
    handoff: target,
  })
  return freezeEvidence(target)
}

export const isAuthenticatedXenonV59EntryHandoff = (
  source: XenonV59HandoffBinding,
  inputHash: string,
  value: unknown,
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
): value is XenonV59EntryHandoff => {
  if (!isFrozenEvidence(value)) return false
  const record = authenticatedXenonV59HandoffSlot.get(value)
  return (
    record !== undefined &&
    record.handoff === value &&
    record.requestId === source.requestId &&
    record.observedAt === source.observedAt &&
    record.inputHash === inputHash &&
    record.policyVersionHash === entryPolicyVersionHash(servingPolicy) &&
    record.handoff.recordedAt >= source.observedAt
  )
}

const transitionVerifiedRequestSlot = createInternalSlot<JevEvaluationRequest>('bayn.jev.transitionVerifiedRequest')

export const attachTransitionVerifiedRequest = (
  transition: EntryStageTransition,
  request: JevEvaluationRequest,
): EntryStageTransition => {
  const target = Object.isExtensible(transition) ? transition : Object.assign({}, transition)
  return transitionVerifiedRequestSlot.attach(target, request)
}

export const readTransitionVerifiedRequest = (transition: unknown): JevEvaluationRequest | undefined =>
  transitionVerifiedRequestSlot.get(transition)

const verifyXenonV59HandoffAgainstBuilt = (
  source: Omit<EntrySource, 'input'> & { readonly input: EntryInferenceMaterial },
  input: unknown,
  inputHash: string,
  built: Pick<BuiltV59XenonCandidateRequest, 'chartHash' | 'jevRequestHash'> & {
    readonly jevRequest: JevRequest
  },
) =>
  Result.gen(function* () {
    const maybeReady =
      typeof input === 'object' &&
      input !== null &&
      'disposition' in input &&
      typeof input.disposition === 'object' &&
      input.disposition !== null &&
      'status' in input.disposition &&
      input.disposition.status === 'READY' &&
      'jevRequest' in input.disposition &&
      isPreparedJevRequestObject(input.disposition.jevRequest, built.jevRequestHash)
    if (maybeReady) {
      const handoff = yield* decodeXenonV59ReadyHandoffEnvelope(input)
      const { handoffHash, ...material } = handoff
      if (
        handoff.requestId !== source.requestId ||
        handoff.inputHash !== inputHash ||
        handoff.visualRequestHash !== built.chartHash ||
        handoff.recordedAt < source.observedAt ||
        handoff.disposition.jevRequestHash !== built.jevRequestHash ||
        !isPreparedJevRequestObject(handoff.disposition.jevRequest, built.jevRequestHash) ||
        handoffHash !== (yield* canonicalHashV1Result(material))
      )
        return yield* invalid('Xenon v59 handoff identity or chart binding does not reproduce')
      return authenticateXenonV59EntryHandoff(
        source,
        inputHash,
        handoff as typeof XenonV59EntryHandoffSchema.Type,
        source.servingPolicy,
      )
    }
    const isColdReady =
      typeof input === 'object' &&
      input !== null &&
      'disposition' in input &&
      typeof input.disposition === 'object' &&
      input.disposition !== null &&
      'status' in input.disposition &&
      input.disposition.status === 'READY'
    if (isColdReady) {
      const handoff = yield* decodeXenonV59ReadyHandoffEnvelope(input)
      const { handoffHash, ...material } = handoff
      if (
        handoff.requestId !== source.requestId ||
        handoff.inputHash !== inputHash ||
        handoff.visualRequestHash !== built.chartHash ||
        handoff.recordedAt < source.observedAt ||
        handoff.disposition.jevRequestHash !== built.jevRequestHash ||
        types.isProxy(handoff.disposition.jevRequest) ||
        !canonicalJsonEqualV1(handoff.disposition.jevRequest, built.jevRequest)
      )
        return yield* invalid('Xenon v59 handoff identity or chart binding does not reproduce')
      const normalizedMaterial = {
        ...material,
        disposition: {
          status: 'READY' as const,
          jevRequest: built.jevRequest,
          jevRequestHash: built.jevRequestHash,
        },
      }
      if (handoffHash !== (yield* canonicalHashV1Result(normalizedMaterial)))
        return yield* invalid('Xenon v59 handoff identity or chart binding does not reproduce')
      return authenticateXenonV59EntryHandoff(
        source,
        inputHash,
        { ...normalizedMaterial, handoffHash },
        source.servingPolicy,
      )
    }
    const handoff = yield* Schema.decodeUnknownResult(XenonV59EntryHandoffSchema, strictParseOptions)(input)
    const { handoffHash, ...material } = handoff
    if (
      handoff.requestId !== source.requestId ||
      handoff.inputHash !== inputHash ||
      handoff.visualRequestHash !== built.chartHash ||
      handoff.recordedAt < source.observedAt ||
      handoffHash !== (yield* canonicalHashV1Result(material))
    )
      return yield* invalid('Xenon v59 handoff identity or chart binding does not reproduce')
    if (handoff.disposition.status === 'READY') {
      if (
        handoff.disposition.jevRequestHash !== built.jevRequestHash ||
        (yield* canonicalHashV1Result(handoff.disposition.jevRequest)) !== built.jevRequestHash
      )
        return yield* invalid('Xenon v59 handoff changes the single-stage Jev request')
    }
    return authenticateXenonV59EntryHandoff(source, inputHash, handoff, source.servingPolicy)
  })

const decodeXenonV59EntryHandoff = (
  source: Omit<EntrySource, 'input'> & { readonly input: EntryInferenceMaterial },
  input: unknown,
  inputHash: string,
) =>
  Result.gen(function* () {
    if (isAuthenticatedXenonV59EntryHandoff(source, inputHash, input, source.servingPolicy)) return input
    if (source.input.numericalState['setupCandidate'] !== undefined) {
      const built = yield* presentInstalledSetupEntryRequest(source.input, source.servingPolicy)
      return yield* verifyXenonV59HandoffAgainstBuilt(source, input, inputHash, built)
    }
    const rawXenonCandidate = source.input.numericalState['xenonCandidate']
    const activeEntryPolicy = source.servingPolicy ?? incumbentXenonEntryPolicy
    const built =
      typeof rawXenonCandidate === 'object' &&
      rawXenonCandidate !== null &&
      'tag' in rawXenonCandidate &&
      typeof rawXenonCandidate['tag'] === 'string'
        ? yield* lookupSetupByTag(activeEntryPolicy, rawXenonCandidate['tag']).pipe(
            Result.flatMap((setup) =>
              setup.workflow !== undefined
                ? invalid(`Workflow setup tag ${rawXenonCandidate['tag']} cannot use incumbent Xenon entry presenter`)
                : (setup as IncumbentXenonEntrySetup).entry.present(source.input, activeEntryPolicy),
            ),
          )
        : yield* buildV59XenonJevRequestFromEntryInput(source.input, source.servingPolicy)
    const primary = verifyXenonV59HandoffAgainstBuilt(source, input, inputHash, built)
    if (Result.isSuccess(primary)) return primary.success
    if (
      isPaperXenonV60OrNewerProtocol(source.input.protocol) &&
      typeof input === 'object' &&
      input !== null &&
      'visualRequestHash' in input
    ) {
      if (input.visualRequestHash !== built.chartHash) {
        const retained = yield* buildRetainedV60XenonJevRequestFromEntryInput(source.input)
        if (input.visualRequestHash === retained.chartHash) {
          return yield* verifyXenonV59HandoffAgainstBuilt(source, input, inputHash, retained)
        }
      } else if (built.jevRequest.state.legend.price_scale_layout !== undefined) {
        const retainedLegacyLegend = yield* buildRetainedV60FocusedLegacyLegendXenonJevRequestFromEntryInput(
          source.input,
        )
        return yield* verifyXenonV59HandoffAgainstBuilt(source, input, inputHash, retainedLegacyLegend)
      }
    }
    return yield* primary
  })

const decodeBoxEntryHandoff = (
  source: Omit<EntrySource, 'input'> & { readonly input: EntryInferenceMaterial },
  input: unknown,
  inputHash: string,
  prepareJudgments: typeof makeEntryJudgmentRequest,
) =>
  Result.gen(function* () {
    const chart = yield* makeNativeChartEvidence(source.input.chartSource)
    const handoff = yield* Schema.decodeUnknownResult(CurrentEntryHandoffSchema, strictParseOptions)(input)
    const { handoffHash, ...material } = handoff
    const chartSource = { chart, protocol: source.input.protocol, funding: source.input.funding }
    const initial = yield* chartStages.makeInitialChartStageRequest(chartSource)
    if (
      handoff.requestId !== source.requestId ||
      handoff.inputHash !== inputHash ||
      handoff.visualRequestHash !== initial.requestHash ||
      handoff.recordedAt < source.observedAt ||
      handoffHash !== (yield* canonicalHashV1Result(material))
    )
      return yield* invalid('Box handoff identity or source does not reproduce')
    const disposition = handoff.disposition
    if (disposition.status === 'SOURCE_INFEASIBLE') {
      if (yield* hasFeasibleEntrySource(source.input, chart))
        return yield* invalid('Box handoff omitted a feasible source')
      return handoff
    }
    if (disposition.status === 'VISUAL_FAILED') {
      if (disposition.failure.usage !== null && !validChartStageUsage(disposition.failure.usage))
        return yield* invalid('Failed Box call has invalid metering')
      return handoff
    }
    const visual = disposition.visual
    if (
      visual.requestHash !== initial.requestHash ||
      visual.responseHash !== (yield* canonicalHashV1Result(visual.response)) ||
      visual.startedAt < source.observedAt ||
      visual.startedAt >= source.expiresAt ||
      visual.completedAt < visual.startedAt ||
      visual.completedAt > handoff.recordedAt ||
      Result.isFailure(decodeChartStageResponse(initial.request, visual.response))
    )
      return yield* invalid('Box response changes its original source or clocks')
    const derived = chartStages
      .assessPreparedChart(chartSource, initial, stageResponseIdentity(visual))
      .pipe(
        Result.flatMap((assessments) =>
          deriveEntryDispositionForChart(source.input, visual, chart, assessments, prepareJudgments),
        ),
      )
    if (disposition.status === 'PREPARATION_FAILED') {
      if (disposition.reason !== 'DERIVATION_CONTRACT' || Result.isSuccess(derived))
        return yield* invalid('Box preparation failure contradicts its retained response')
      return handoff
    }
    if ((yield* canonicalHashV1Result(yield* derived)) !== (yield* canonicalHashV1Result(disposition)))
      return yield* invalid('Box handoff changes source anchors, proposals or final judgments')
    return handoff
  })

export const decodeStagedEntryHandoff = (
  source: Omit<EntrySource, 'input'> & { readonly input: EntryInferenceMaterial },
  input: unknown,
  inputHash: string,
  prepareJudgments: typeof makeEntryJudgmentRequest,
  stages: ChartCheckpointCodecs & Pick<ChartStageCodecs, 'stagedChartAssessments'>,
) =>
  Result.gen(function* () {
    if (isJevProtocolV62OrNewer(source.input.protocol) && !isDormantV62XenonProtocol(source.input.protocol))
      return yield* invalid('Xenon v62 handoff verification requires trusted bayn.jev.protocol.v62 policy binding')
    if (usesXenonJevSystemOneFilter(source.input.protocol) || isDormantV62XenonProtocol(source.input.protocol))
      return yield* decodeXenonV59EntryHandoff(source, input, inputHash)
    if (hasBoxChartProtocol(source.input.protocol))
      return yield* decodeBoxEntryHandoff(source, input, inputHash, prepareJudgments)
    if (stages.makeSelectedBaseStartStageRequest === undefined)
      return yield* invalid('Retained staged handoff requires its original chart codec')
    const chart = yield* makeNativeChartEvidence(source.input.chartSource)
    const handoff = yield* Schema.decodeUnknownResult(RetainedStagedHandoffSchema, strictParseOptions)(input)
    const { handoffHash, ...material } = handoff
    const initial = yield* stages.makeInitialChartStageRequest({
      chart,
      protocol: source.input.protocol,
      funding: source.input.funding,
    })
    if (
      handoff.requestId !== source.requestId ||
      handoff.inputHash !== inputHash ||
      handoff.visualRequestHash !== initial.requestHash ||
      handoff.recordedAt < source.observedAt ||
      handoffHash !== (yield* canonicalHashV1Result(material))
    )
      return yield* invalid('Staged handoff identity or source does not reproduce')
    const base = handoff.baseStart
    if (base.status === 'NOT_REQUESTED') {
      const { skipHash, ...skipMaterial } = base.skip
      const expected = yield* makeStagedSkipReceipt(skipMaterial)
      if (
        skipHash !== expected.skipHash ||
        base.skip.requestId !== source.requestId ||
        base.skip.recordedAt < source.observedAt ||
        base.skip.recordedAt > handoff.recordedAt
      )
        return yield* invalid('Staged handoff has an unbound skip receipt')
    }
    const disposition = handoff.disposition
    if (disposition.status === 'SOURCE_INFEASIBLE') {
      if (
        (yield* hasFeasibleEntrySource(source.input, chart)) ||
        base.status !== 'NOT_REQUESTED' ||
        base.skip.reason !== 'SOURCE_INFEASIBLE' ||
        base.skip.predecessorHash !== null
      )
        return yield* invalid('Staged source-infeasible handoff contradicts its source or skip')
      return handoff
    }
    if (disposition.status === 'VISUAL_FAILED') {
      if (
        (disposition.failure.usage !== null && !validChartStageUsage(disposition.failure.usage)) ||
        base.status !== 'NOT_REQUESTED' ||
        base.skip.reason !== 'CHART_FAILED' ||
        base.skip.predecessorHash === null
      )
        return yield* invalid('Failed staged chart has invalid costs or skip evidence')
      return handoff
    }
    const visual = disposition.visual
    if (
      visual.requestHash !== initial.requestHash ||
      visual.responseHash !== (yield* canonicalHashV1Result(visual.response)) ||
      visual.startedAt < source.observedAt ||
      visual.startedAt >= source.expiresAt ||
      visual.completedAt < visual.startedAt ||
      visual.completedAt > handoff.recordedAt ||
      Result.isFailure(decodeChartStageResponse(initial.request, visual.response))
    )
      return yield* invalid('Staged chart response differs from its original source or clocks')
    const next = yield* stages.makeSelectedBaseStartStageRequest(
      { chart, protocol: source.input.protocol, funding: source.input.funding },
      stageResponseIdentity(visual),
    )
    if (next.status === 'NOT_REQUESTED') {
      if (
        base.status !== 'NOT_REQUESTED' ||
        base.skip.reason !== next.reason ||
        base.skip.predecessorHash === null ||
        base.skip.recordedAt < visual.completedAt
      )
        return yield* invalid('Base start skip does not reproduce the selected chart outcome')
    } else {
      if (base.status === 'NOT_REQUESTED') return yield* invalid('Selected base start cannot be silently skipped')
      if (base.status === 'FAILED') {
        if (base.failure.usage !== null && !validChartStageUsage(base.failure.usage))
          return yield* invalid('Failed base start has inconsistent usage')
        if (disposition.status !== 'PREPARATION_FAILED' || disposition.reason !== 'BASE_START_FAILED')
          return yield* invalid('Failed base start cannot authorize a dependent proposal')
        return handoff
      }
      const inference = base.inference
      if (
        inference.requestHash !== next.requestHash ||
        inference.responseHash !== (yield* canonicalHashV1Result(inference.response)) ||
        inference.startedAt < visual.completedAt ||
        inference.startedAt >= source.expiresAt ||
        inference.completedAt < inference.startedAt ||
        inference.completedAt > handoff.recordedAt ||
        Result.isFailure(decodeChartStageResponse(next.request, inference.response))
      )
        return yield* invalid('Base start response changes its selected predecessor or clocks')
    }
    const assessed = stages.stagedChartAssessments(
      { chart, protocol: source.input.protocol, funding: source.input.funding },
      stageResponseIdentity(visual),
      base.status === 'RECEIVED' ? stageResponseIdentity(base.inference) : null,
    )
    const derive =
      assessed._tag === 'Failure'
        ? Result.fail(assessed.failure)
        : deriveEntryDispositionForChart(source.input, visual, chart, assessed.success, prepareJudgments)
    if (disposition.status === 'PREPARATION_FAILED') {
      if (disposition.reason !== 'DERIVATION_CONTRACT' || Result.isSuccess(derive))
        return yield* invalid('Staged preparation failure contradicts reproducible evidence')
      return handoff
    }
    const expected = yield* derive
    if ((yield* canonicalHashV1Result(expected)) !== (yield* canonicalHashV1Result(disposition)))
      return yield* invalid('Staged handoff changes assessments, proposals or the dependent Jev request')
    return handoff
  })

export const decodeEntryHandoffForChart = <H extends EntryHandoffMaterial>({
  source,
  input,
  inputHash,
  chart,
  handoffSchema,
  sourceFeasible,
  prepareVisual,
  assessVisual,
  prepareJudgments,
}: {
  readonly source: Omit<EntrySource, 'input'> & { readonly input: EntryInferenceMaterial }
  readonly input: unknown
  readonly inputHash: string
  readonly chart: NativeChartEvidence
  readonly handoffSchema: Schema.Decoder<H>
  readonly sourceFeasible: boolean | null
  readonly prepareVisual: (
    chart: NativeChartEvidence,
  ) => Result.Result<
    Pick<Result.Result.Success<ReturnType<typeof prepareDecisionsRequest>>, 'request' | 'requestHash'>,
    JevContractError | DecisionsError
  >
  readonly assessVisual: (
    chart: NativeChartEvidence,
    response: DecisionsResponse,
  ) => Result.Result<ChartAssessmentsMaterial, JevContractError | DecisionsError>
  readonly prepareJudgments: typeof makeEntryJudgmentRequest
}) =>
  Result.gen(function* () {
    const handoff = yield* Schema.decodeUnknownResult(handoffSchema, strictParseOptions)(input)
    const { handoffHash, ...material } = handoff
    const visualRequest = yield* prepareVisual(chart)
    if (
      handoff.requestId !== source.requestId ||
      handoff.inputHash !== inputHash ||
      handoff.visualRequestHash !== visualRequest.requestHash ||
      handoff.recordedAt < source.observedAt ||
      (yield* canonicalHashV1Result(material)) !== handoffHash
    )
      return yield* invalid('Entry handoff identity or source input does not reproduce')
    const handoffMaterial: EntryHandoffMaterial = handoff
    if (handoffMaterial.schemaVersion === 'bayn.entry-handoff.v6')
      return yield* invalid('Xenon v59 single-stage handoff does not use chart derivation')
    const disposition = handoffMaterial.disposition
    if (disposition.status === 'SOURCE_INFEASIBLE') {
      if (sourceFeasible !== false)
        return yield* invalid('Source-infeasible evidence contains a fundable source or retired input')
      return handoff
    }
    if (disposition.status === 'VISUAL_FAILED') {
      if (disposition.failure.usage !== null && !validChartStageUsage(disposition.failure.usage))
        return yield* invalid('Failed chart inference contains inconsistent metering')
      return handoff
    }
    const visual = disposition.visual
    const decodedVisual = decodeDecisionsResponse(visualRequest.request, visual.response)
    const derive = () =>
      decodedVisual.pipe(
        Result.flatMap((response) => assessVisual(chart, response)),
        Result.flatMap((assessments) =>
          deriveEntryDispositionForChart(source.input, visual, chart, assessments, prepareJudgments),
        ),
      )
    const visualBound =
      visual.requestHash === visualRequest.requestHash &&
      (yield* canonicalHashV1Result(visual.response)) === visual.responseHash &&
      visual.startedAt >= source.observedAt &&
      visual.completedAt >= visual.startedAt &&
      visual.completedAt <= handoff.recordedAt &&
      Result.isSuccess(decodedVisual)
    if (disposition.status === 'PREPARATION_FAILED') {
      if (disposition.reason === 'BASE_START_FAILED')
        return yield* invalid('Historical handoff cannot contain a staged failure')
      if (disposition.reason === 'VISUAL_RECEIPT_MISMATCH' ? visualBound : !visualBound)
        return yield* invalid('Preparation failure contradicts its chart inference receipt')
      if (disposition.reason === 'DERIVATION_CONTRACT' && Result.isSuccess(derive()))
        return yield* invalid('A successful derivation cannot be recorded as a preparation failure')
      return handoff
    }
    if (!visualBound) return yield* invalid('Entry handoff has an unbound chart inference receipt')
    const expected = yield* derive()
    const { visual: _expectedVisual, ...expectedDerivation } = expected
    const { visual: _recordedVisual, ...recordedDerivation } = disposition
    if ((yield* canonicalHashV1Result(expectedDerivation)) !== (yield* canonicalHashV1Result(recordedDerivation)))
      return yield* invalid('Entry handoff changes chart judgments, funded proposals or the dependent Jev request')
    return handoff
  }).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Entry handoff evidence does not reproduce', cause })),
  )

type EntryCompletionBinding = {
  readonly requestId: string
  readonly observedAt: string
  readonly expiresAt: string
  readonly inputHash: string
}

const authenticatedCompletionSlot = createInternalSlot<
  EntryCompletionBinding & { readonly policyVersionHash: string; readonly completion: EntryInferenceCompletion }
>('bayn.jev.authenticatedCompletion')

/**
 * Registers a verified in-process completion bound to its exact request identity,
 * observation window, and input hash so receipt sealing can skip redundant full re-decoding.
 */
export const authenticateEntryInferenceCompletion = (
  source: EntryCompletionBinding,
  completion: EntryInferenceCompletion,
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
): EntryInferenceCompletion => {
  if (isAuthenticatedEntryInferenceCompletion(source, completion, servingPolicy)) return completion
  const target = Object.isExtensible(completion) ? completion : Object.assign({}, completion)
  authenticatedCompletionSlot.attach(target, {
    requestId: source.requestId,
    observedAt: source.observedAt,
    expiresAt: source.expiresAt,
    inputHash: source.inputHash,
    policyVersionHash: entryPolicyVersionHash(servingPolicy),
    completion: target,
  })
  return freezeEvidence(target)
}

export const isAuthenticatedEntryInferenceCompletion = (
  source: EntryCompletionBinding,
  value: unknown,
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
): value is EntryInferenceCompletion => {
  if (!isFrozenEvidence(value)) return false
  const record = authenticatedCompletionSlot.get(value)
  return (
    record !== undefined &&
    record.completion === value &&
    record.requestId === source.requestId &&
    record.observedAt === source.observedAt &&
    record.expiresAt === source.expiresAt &&
    record.inputHash === source.inputHash &&
    record.policyVersionHash === entryPolicyVersionHash(servingPolicy)
  )
}

const decodeEntryCompletion = (source: EntrySource, input: unknown, prepared?: PreparedEntryInferenceSource) =>
  Result.gen(function* () {
    const { handoff: rawHandoff, ...completion } = yield* Schema.decodeUnknownResult(
      EntryInferenceCompletionEnvelopeSchema,
      strictParseOptions,
    )(input)
    const request =
      prepared ??
      (yield* prepareEntryInferenceInput(
        source.input,
        source.servingPolicy === undefined ? undefined : { servingPolicy: source.servingPolicy },
      ))
    if (isJevProtocolV62OrNewer(request.input.protocol) && !isDormantV62XenonProtocol(request.input.protocol))
      return yield* invalid('Xenon v62 completion verification requires trusted bayn.jev.protocol.v62 policy binding')
    const handoff =
      usesXenonJevSystemOneFilter(request.input.protocol) || isDormantV62XenonProtocol(request.input.protocol)
        ? yield* decodeXenonV59EntryHandoff({ ...source, input: request.input }, rawHandoff, request.requestHash)
        : yield* decodeBoxEntryHandoff(
            { ...source, input: request.input },
            rawHandoff,
            request.requestHash,
            makeEntryJudgmentRequest,
          )
    const verified = yield* verifyEntryCompletion(source, completion, handoff)
    return authenticateEntryInferenceCompletion(
      {
        requestId: source.requestId,
        observedAt: source.observedAt,
        expiresAt: source.expiresAt,
        inputHash: request.requestHash,
      },
      verified,
      source.servingPolicy,
    )
  }).pipe(
    Result.mapError(
      (cause) => new JevContractError({ message: 'Entry inference completion does not reproduce', cause }),
    ),
  )

export const decodeEntryInferenceCompletion = (source: EntrySource, input: unknown) =>
  decodeEntryCompletion(source, input)

export const decodePreparedEntryInferenceCompletion = (
  source: Omit<EntrySource, 'input'>,
  request: PreparedEntryInferenceSource,
  input: unknown,
) =>
  isPreparedEntryInferenceSource(request)
    ? decodeEntryCompletion({ ...source, input: request.input }, input, request)
    : invalid('Entry inference completion does not reproduce')

export const verifyEntryCompletion = <H extends EntryHandoffMaterial>(
  source: Pick<EntrySource, 'expiresAt'> & {
    readonly input: Pick<EntryInferenceMaterial, 'schemaVersion'>
  },
  completion: Omit<typeof EntryInferenceCompletionSchema.Type, 'handoff'>,
  handoff: H,
) =>
  Result.gen(function* () {
    const verified = { ...completion, handoff }
    if (completion.completedAt < handoff.recordedAt)
      return yield* invalid('Inference completion precedes its provider handoff')
    const outcome = completion.jev
    if (handoff.disposition.status !== 'READY') {
      if (outcome.status !== 'NOT_REQUESTED')
        return yield* invalid('Jev cannot be dispatched without a prepared funded proposal')
      return verified
    }
    if (source.input.schemaVersion === 'bayn.entry-ablation-input.v1') {
      if (outcome.status !== 'OMITTED_BY_POLICY')
        return yield* invalid('An ablation request must omit Jev under its source selection policy')
      return verified
    }
    if (outcome.status === 'OMITTED_BY_POLICY')
      return yield* invalid('Only an explicit ablation request may omit Jev policy evidence')
    if (outcome.status === 'NOT_REQUESTED')
      return yield* invalid('A prepared Jev request must retain its dispatch disposition')
    if (outcome.status === 'NOT_DISPATCHED') {
      if (completion.completedAt < source.expiresAt)
        return yield* invalid('Undispatched Jev evidence must prove original deadline expiry')
      return verified
    }
    if (outcome.status === 'FAILED') return verified
    const inference = outcome.inference
    const prepared = yield* prepareJevRequest(handoff.disposition.jevRequest)
    const alreadyVerified = isVerifiedJevResponse(prepared.requestHash, inference.responseHash, inference.response)
    if (
      prepared.requestHash !== handoff.disposition.jevRequestHash ||
      inference.requestHash !== prepared.requestHash ||
      inference.startedAt < handoff.recordedAt ||
      inference.completedAt < inference.startedAt ||
      inference.completedAt > completion.completedAt
    )
      return yield* invalid('Dependent Jev inference differs from the committed request or response')
    if (alreadyVerified) return verified
    if ((yield* canonicalHashV1Result(inference.response)) !== inference.responseHash)
      return yield* invalid('Dependent Jev inference differs from the committed request or response')
    const decodedResponse = yield* decodeJevResponse(prepared.request, inference.response)
    if ((yield* canonicalHashV1Result(decodedResponse)) !== inference.responseHash)
      return yield* invalid('Dependent Jev inference differs from the committed request or response')
    const authenticatedResponse = authenticateJevResponse(prepared.requestHash, inference.responseHash, decodedResponse)
    return {
      ...verified,
      jev: {
        ...outcome,
        inference: { ...inference, response: authenticatedResponse },
      },
    }
  }).pipe(
    Result.mapError(
      (cause) => new JevContractError({ message: 'Entry inference completion does not reproduce', cause }),
    ),
  )
