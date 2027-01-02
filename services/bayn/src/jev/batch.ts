import { RecordedEntryFeatureFlagsSchema } from '../feature-flags/catalog'
import { SessionReentryHistorySchema } from './session-reentry-policy'
import { compositeEntryJudgmentPolicy } from './composite-questions'
import {
  hasBoxChartProtocol,
  hasRiskSymmetryProtocol,
  hasCompositeEntryProtocol,
  isJevProtocolV60OrNewer,
  isJevProtocolV62OrNewer,
  usesSetupPolicyBinding,
  usesXenonJevSystemOneFilter,
} from './protocol-features'
import { incumbentXenonPolicyDescriptor } from './serving-policy'
import {
  hashRecordedEntryFlags,
  servingPolicyHashForCompiledPolicy,
  verifyJevSetupProposalBinding,
} from './setup-binding'
import { decodeSetupCandidateNumericalContext, extractSetupBindingFromNumericalState } from './setup-candidate'
import { lookupVerifiedSetupBuilderRevisionForSetup } from './setups/builder-identity'
import { lookupSetupById } from './setups/registry'
import type { AnySetupDefinition, CompiledServingPolicy } from './setups/types'
import { isDormantV62XenonProtocol, usesXenonCompletedOrderFlow } from './protocol-schema'
import { v59XenonJevPolicyHash, v60OrderFlowXenonJevPolicyHash, v60XenonJevPolicyHash } from './v59-xenon-jev-questions'
import { v62XenonJevPolicyHash } from './v62-xenon-prompt'
import type { EntryInferenceMaterial } from './entry-inference-input'
import { makeNativeChartEvidence } from './chart-evidence'
import { buildChartQuestions, chartPolicyFor } from './chart-questions'
import * as retainedJevChartStages from './retained-jev-staged-chart-questions'
import { entryJudgmentPolicy, symmetricEntryJudgmentPolicy } from './entry-questions'
import { shortEntryJudgmentPolicy, symmetricShortEntryJudgmentPolicy } from './short-entry-questions'
import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { freezeEvidence, isFrozenEvidence } from '../immutable-evidence'
import { createInternalFlag, createInternalSlot } from '../internal-brand'
import { Sha256Schema, SymbolSchema, UtcInstantSchema, strictParseOptions } from '../schemas'
import { parseUtcMillis } from '../time'
import {
  decodeJevEvaluationReceipt,
  decodePreparedJevEvaluationRequest,
  decodePreparedJevEvaluationReceipt,
  isPreparedJevEvaluationRequest,
  isPreparedJevEvaluationRequestObject,
  isVerifiedJevEvaluationReceipt,
  type PreparedJevEvaluationRequest,
  JevEvaluationReceiptSchema,
  JevEvaluationRequestSchema,
  JevEvidenceError,
  JevAvailabilityReason,
  entryInferenceAvailableAt,
} from './evidence'
import { decodeJevResolution, isVerifiedJevResolution, JevResolutionSchema, JevResolutionStatus } from './resolution'

export enum JevCandidatePlanStatus {
  Requested = 'REQUESTED',
  Excluded = 'EXCLUDED',
}

export enum JevCandidateResultStatus {
  Resolved = 'RESOLVED',
  Excluded = 'EXCLUDED',
  Unattempted = 'UNATTEMPTED',
}

export enum JevSourceExclusion {
  NotReady = 'not-ready',
  Freshness = 'freshness',
}

export enum JevEntryExclusion {
  DeterministicSignal = 'deterministic-signal',
  Spread = 'spread',
  DisplayedSize = 'displayed-size',
  PostStopCooldown = 'post-stop-cooldown',
  IncompleteObstructionWindow = 'incomplete-obstruction-window',
  ConcurrentPositionOccupied = 'concurrent-position-occupied',
}

export enum JevBatchPlanVersion {
  V8 = 'bayn.jev-batch-plan.v8',
  Ablation = 'bayn.entry-ablation-batch.v1',
}

export const JevCandidateExclusionSchema = Schema.Struct({
  status: Schema.Literal(JevCandidatePlanStatus.Excluded),
  symbol: SymbolSchema,
  reason: Schema.Union([Schema.Enum(JevSourceExclusion), Schema.Enum(JevEntryExclusion)]),
  message: Schema.NonEmptyString,
})
const CandidatePlanSchema = Schema.Union([
  Schema.Struct({
    status: Schema.Literal(JevCandidatePlanStatus.Requested),
    symbol: SymbolSchema,
    request: JevEvaluationRequestSchema,
  }),
  JevCandidateExclusionSchema,
])

const PlanBindingSchema = Schema.Struct({
  schemaVersion: Schema.Enum(JevBatchPlanVersion),
  cycleId: Sha256Schema,
  authorityGenerationHash: Sha256Schema,
  observationHash: Sha256Schema,
  protocolHash: Sha256Schema,
  setupPolicyHash: Schema.optionalKey(Sha256Schema),
  featureFlags: Schema.optionalKey(RecordedEntryFeatureFlagsSchema),
  sessionReentry: Schema.optionalKey(SessionReentryHistorySchema),
  snapshotId: Sha256Schema,
  observedAt: UtcInstantSchema,
  expiresAt: UtcInstantSchema,
})
const PlanMaterialSchema = Schema.Struct({
  ...PlanBindingSchema.fields,
  questionSetHash: Sha256Schema,
  candidates: Schema.Array(CandidatePlanSchema),
})

export const JevBatchPlanSchema = Schema.Struct({ ...PlanMaterialSchema.fields, batchId: Sha256Schema })
export type JevBatchPlan = typeof JevBatchPlanSchema.Type

const CandidateResultSchema = Schema.Union([
  Schema.Struct({ status: Schema.Literal(JevCandidateResultStatus.Excluded), symbol: SymbolSchema }),
  Schema.Struct({
    status: Schema.Literal(JevCandidateResultStatus.Unattempted),
    symbol: SymbolSchema,
    requestId: Sha256Schema,
  }),
  Schema.Struct({
    status: Schema.Literal(JevCandidateResultStatus.Resolved),
    symbol: SymbolSchema,
    requestId: Sha256Schema,
    receipt: Schema.NullOr(JevEvaluationReceiptSchema),
    resolution: JevResolutionSchema,
  }),
])
const ResultMaterialSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-batch-result.v1'),
  batchId: Sha256Schema,
  completedAt: UtcInstantSchema,
  candidates: Schema.Array(CandidateResultSchema),
})
export const JevBatchResultSchema = Schema.Struct({ ...ResultMaterialSchema.fields, resultHash: Sha256Schema })
export type JevBatchResult = typeof JevBatchResultSchema.Type

const invalid = (message: string, availabilityReason?: JevAvailabilityReason) =>
  Result.fail(new JevEvidenceError({ message, ...(availabilityReason === undefined ? {} : { availabilityReason }) }))
const hash = (value: unknown) =>
  canonicalHashV1Result(value).pipe(
    Result.mapError(() => new JevEvidenceError({ message: 'Jev batch evidence cannot be hashed' })),
  )

const PreparedJevBatchPlanTypeId: unique symbol = Symbol('PreparedJevBatchPlan')

export type PreparedJevBatchCandidate =
  | typeof JevCandidateExclusionSchema.Type
  | {
      readonly status: JevCandidatePlanStatus.Requested
      readonly symbol: string
      readonly request: PreparedJevEvaluationRequest
    }

export interface PreparedJevBatchPlan {
  readonly [PreparedJevBatchPlanTypeId]: true
  readonly plan: JevBatchPlan
  readonly requests: readonly (PreparedJevEvaluationRequest | undefined)[]
}

const preparedJevBatchPlanFlag = createInternalFlag('bayn.jev.preparedJevBatchPlan')
const preparedPlanByPlanSlot = createInternalSlot<{
  readonly prepared: PreparedJevBatchPlan
  readonly policyVersionHash: string
}>('bayn.jev.preparedPlanByPlan')
const verifiedBatchResultSlot = createInternalSlot<{
  readonly planBatchId: string
  readonly result: JevBatchResult
  readonly policyVersionHash: string
}>('bayn.jev.verifiedBatchResult')

const batchPolicyVersionHash = (servingPolicy?: CompiledServingPolicy<AnySetupDefinition>): string =>
  (servingPolicy ?? incumbentXenonPolicyDescriptor).policyVersionHash

export const isPreparedJevBatchPlan = (value: unknown): value is PreparedJevBatchPlan =>
  preparedJevBatchPlanFlag.has(value)

export const isVerifiedJevBatchPlan = (
  value: unknown,
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
): value is JevBatchPlan => {
  if (!isFrozenEvidence(value)) return false
  const record = preparedPlanByPlanSlot.get(value)
  return (
    record !== undefined &&
    (servingPolicy === undefined || record.policyVersionHash === servingPolicy.policyVersionHash)
  )
}

export const isVerifiedJevBatchResult = (
  plan: JevBatchPlan,
  value: unknown,
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
): value is JevBatchResult => {
  if (!isFrozenEvidence(plan) || !isFrozenEvidence(value)) return false
  const planRecord = preparedPlanByPlanSlot.get(plan)
  if (planRecord === undefined) return false
  const verified = verifiedBatchResultSlot.get(value)
  const expectedPolicyHash = servingPolicy?.policyVersionHash ?? planRecord.policyVersionHash
  return (
    verified !== undefined &&
    verified.result === value &&
    verified.planBatchId === plan.batchId &&
    verified.policyVersionHash === expectedPolicyHash
  )
}

/** Transfers verified batch-result ownership onto a detached top-level copy before freezing. */
export const preserveVerifiedJevBatchResult = (
  plan: JevBatchPlan,
  source: JevBatchResult,
  target: JevBatchResult,
): void => {
  const verified = isFrozenEvidence(source) ? verifiedBatchResultSlot.get(source) : undefined
  if (verified !== undefined && verified.result === source && isVerifiedJevBatchResult(plan, source)) {
    verifiedBatchResultSlot.attach(target, {
      planBatchId: plan.batchId,
      result: target,
      policyVersionHash: verified.policyVersionHash,
    })
  }
}

const PreparedRequestedCandidateSchema = Schema.Struct({
  status: Schema.Literal(JevCandidatePlanStatus.Requested),
  symbol: SymbolSchema,
  request: Schema.Unknown,
})

const StoredCandidatePlanSchema = Schema.Union([
  Schema.Struct({
    status: Schema.Literal(JevCandidatePlanStatus.Requested),
    symbol: SymbolSchema,
    request: Schema.Unknown,
  }),
  JevCandidateExclusionSchema,
])
const StoredPlanMaterialSchema = Schema.Struct({
  ...PlanBindingSchema.fields,
  questionSetHash: Sha256Schema,
  candidates: Schema.Array(StoredCandidatePlanSchema),
})
const StoredJevBatchPlanSchema = Schema.Struct({ ...StoredPlanMaterialSchema.fields, batchId: Sha256Schema })

const sealJevBatchPlan = (
  binding: typeof PlanBindingSchema.Type,
  proposed: readonly (PreparedJevBatchCandidate | typeof StoredCandidatePlanSchema.Type)[],
  declaredQuestionSetHash?: string,
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
) =>
  Result.gen(function* () {
    const activePolicy = servingPolicy ?? incumbentXenonPolicyDescriptor
    const expectedServingPolicyHash = servingPolicyHashForCompiledPolicy(activePolicy)
    const expiresAtMs = parseUtcMillis(binding.expiresAt)
    const observedAtMs = parseUtcMillis(binding.observedAt)
    const lifetime = expiresAtMs !== undefined && observedAtMs !== undefined ? expiresAtMs - observedAtMs : Number.NaN
    if (!Number.isFinite(lifetime) || lifetime <= 0 || lifetime > 10_000 || proposed.length === 0)
      return yield* invalid('Jev batch requires candidates and a bounded validity window')
    const candidates: (typeof CandidatePlanSchema.Type)[] = []
    const requests: (PreparedJevEvaluationRequest | undefined)[] = []
    let previous = ''
    for (const candidate of proposed) {
      if (candidate.symbol <= previous) return yield* invalid('Jev batch candidates must be unique and sorted')
      previous = candidate.symbol
      if (candidate.status === JevCandidatePlanStatus.Excluded) {
        candidates.push(candidate)
        requests.push(undefined)
        continue
      }
      const prepared =
        isPreparedJevEvaluationRequest(candidate.request) &&
        isPreparedJevEvaluationRequestObject(candidate.request.request, servingPolicy)
          ? candidate.request
          : yield* decodePreparedJevEvaluationRequest(
              isPreparedJevEvaluationRequest(candidate.request) ? candidate.request.request : candidate.request,
              servingPolicy,
            )
      const request = prepared.request
      if (
        request.request.schemaVersion !==
          (binding.schemaVersion === JevBatchPlanVersion.Ablation
            ? 'bayn.entry-ablation-input.v1'
            : 'bayn.entry-inference-input.v8') ||
        request.symbol !== candidate.symbol ||
        request.cycleId !== binding.cycleId ||
        request.authorityGenerationHash !== binding.authorityGenerationHash ||
        request.snapshotId !== binding.snapshotId ||
        request.observedAt !== binding.observedAt ||
        request.expiresAt !== binding.expiresAt
      )
        return yield* invalid('Jev batch mixes candidate identity, observation, deadline or question set')
      candidates.push({ status: JevCandidatePlanStatus.Requested, symbol: candidate.symbol, request })
      requests.push(prepared)
    }
    for (const candidate of candidates) {
      if (candidate.status !== JevCandidatePlanStatus.Requested) continue
      const rawSetupCandidate = candidate.request.request.numericalState['setupCandidate']
      if (rawSetupCandidate === undefined) continue
      const sc = yield* decodeSetupCandidateNumericalContext(rawSetupCandidate).pipe(
        Result.mapError(() => new JevEvidenceError({ message: 'Jev batch installed setup candidate is malformed' })),
      )
      const setup = yield* lookupSetupById(activePolicy, sc.setupId).pipe(
        Result.mapError(
          () =>
            new JevEvidenceError({
              message: `Jev batch candidate setup ${sc.setupId} is not registered in the active serving policy`,
            }),
        ),
      )
      if (
        setup.workflow === undefined ||
        setup.ref.versionHash !== sc.setupVersionHash ||
        activePolicy.policyVersionHash !== sc.policyVersionHash ||
        setup.tags?.includes(sc.tag) !== true
      ) {
        return yield* invalid('Jev batch installed setup candidate differs from the active serving policy')
      }
      yield* lookupVerifiedSetupBuilderRevisionForSetup(setup).pipe(
        Result.mapError(
          () =>
            new JevEvidenceError({
              message: `Jev batch candidate setup ${sc.setupId} builder revision verification failed`,
            }),
        ),
      )
    }
    const requestedSetupBound = candidates.some(
      (candidate) =>
        candidate.status === JevCandidatePlanStatus.Requested &&
        (usesSetupPolicyBinding(candidate.request.request.protocol) ||
          isDormantV62XenonProtocol(candidate.request.request.protocol)),
    )
    if (requestedSetupBound || binding.setupPolicyHash !== undefined) {
      if (binding.setupPolicyHash !== expectedServingPolicyHash)
        return yield* invalid('Jev batch setupPolicyHash differs from the active serving policy')
      const expectedFlagsHash = hashRecordedEntryFlags(binding.featureFlags)
      for (const candidate of candidates) {
        if (candidate.status !== JevCandidatePlanStatus.Requested) continue
        if (
          !usesSetupPolicyBinding(candidate.request.request.protocol) &&
          !isDormantV62XenonProtocol(candidate.request.request.protocol)
        )
          return yield* invalid('Jev batch mixes setup-policy-bound and unbound candidate requests')
        const setupBinding = extractSetupBindingFromNumericalState(candidate.request.request.numericalState)
        yield* verifyJevSetupProposalBinding(
          setupBinding,
          {
            servingPolicyHash: binding.setupPolicyHash,
            protocolHash: binding.protocolHash,
            authorityGenerationHash: binding.authorityGenerationHash,
            observationHash: binding.observationHash,
            availableAt: binding.observedAt,
            expiresAt: binding.expiresAt,
            recordedFlagsHash: expectedFlagsHash,
            symbol: candidate.symbol,
            requestId: null,
            batchId: null,
          },
          activePolicy,
        ).pipe(
          Result.mapError(
            () =>
              new JevEvidenceError({
                message: 'Jev batch candidate setup binding does not match sealed batch binding',
              }),
          ),
        )
      }
    }
    const questionSetHash = yield* hashJevBatchQuestionSet(candidates, requests, activePolicy)
    if (declaredQuestionSetHash !== undefined && questionSetHash !== declaredQuestionSetHash)
      return yield* invalid('Jev batch question set differs from its sealed candidate requests')
    const material = { ...binding, questionSetHash, candidates }
    const plan: JevBatchPlan = { ...material, batchId: yield* hash(material) }
    const sealed: PreparedJevBatchPlan = {
      [PreparedJevBatchPlanTypeId]: true,
      plan,
      requests: Object.freeze(requests),
    }
    preparedJevBatchPlanFlag.mark(sealed)
    preparedPlanByPlanSlot.attach(plan, { prepared: sealed, policyVersionHash: activePolicy.policyVersionHash })
    freezeEvidence(plan)
    return Object.freeze(sealed)
  })

export const prepareJevBatchPlan = (
  binding: typeof PlanBindingSchema.Type,
  candidates: readonly PreparedJevBatchCandidate[],
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
) =>
  Result.gen(function* () {
    const decoded = yield* Schema.decodeUnknownResult(
      PlanBindingSchema,
      strictParseOptions,
    )(binding).pipe(Result.mapError(() => new JevEvidenceError({ message: 'Jev batch plan is malformed' })))
    if (!Array.isArray(candidates)) return yield* invalid('Jev batch plan is malformed')
    const verified: PreparedJevBatchCandidate[] = []
    for (const candidate of candidates) {
      if (typeof candidate !== 'object' || candidate === null || !('status' in candidate))
        return yield* invalid('Jev batch plan is malformed')
      if (candidate.status === JevCandidatePlanStatus.Excluded) {
        verified.push(
          yield* Schema.decodeUnknownResult(
            JevCandidateExclusionSchema,
            strictParseOptions,
          )(candidate).pipe(Result.mapError(() => new JevEvidenceError({ message: 'Jev batch plan is malformed' }))),
        )
        continue
      }
      const requested = yield* Schema.decodeUnknownResult(
        PreparedRequestedCandidateSchema,
        strictParseOptions,
      )(candidate).pipe(Result.mapError(() => new JevEvidenceError({ message: 'Jev batch plan is malformed' })))
      if (!isPreparedJevEvaluationRequest(requested.request))
        return yield* invalid('Jev batch plan requires authenticated prepared candidate requests')
      verified.push({
        status: JevCandidatePlanStatus.Requested,
        symbol: requested.symbol,
        request: requested.request,
      })
    }
    return yield* sealJevBatchPlan(decoded, verified, undefined, servingPolicy)
  })

const prepareStoredJevBatchMaterial = (
  { questionSetHash, candidates, ...binding }: typeof StoredPlanMaterialSchema.Type,
  malformedMessage: string,
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
) =>
  sealJevBatchPlan(binding, candidates, questionSetHash, servingPolicy).pipe(
    Result.mapError((error) =>
      error instanceof JevEvidenceError && error.message === 'Stored entry request is malformed or does not reproduce'
        ? new JevEvidenceError({ message: malformedMessage })
        : error,
    ),
  )

export const makeJevBatchPlan = (input: unknown, servingPolicy?: CompiledServingPolicy<AnySetupDefinition>) =>
  Schema.decodeUnknownResult(
    StoredPlanMaterialSchema,
    strictParseOptions,
  )(input).pipe(
    Result.mapError(() => new JevEvidenceError({ message: 'Jev batch plan is malformed' })),
    Result.flatMap((material) => prepareStoredJevBatchMaterial(material, 'Jev batch plan is malformed', servingPolicy)),
    Result.map(({ plan }) => plan),
  )

const decodePreparedJevBatchPlan = (input: unknown, servingPolicy?: CompiledServingPolicy<AnySetupDefinition>) =>
  Result.gen(function* () {
    const expectedPolicyHash = batchPolicyVersionHash(servingPolicy)
    const existing = isFrozenEvidence(input) ? preparedPlanByPlanSlot.get(input) : undefined
    if (
      existing !== undefined &&
      existing.prepared.plan === input &&
      existing.policyVersionHash === expectedPolicyHash
    ) {
      return existing.prepared
    }
    const { batchId, ...material } = yield* Schema.decodeUnknownResult(
      StoredJevBatchPlanSchema,
      strictParseOptions,
    )(input).pipe(Result.mapError(() => new JevEvidenceError({ message: 'Stored Jev batch plan is malformed' })))
    const prepared = yield* prepareStoredJevBatchMaterial(material, 'Stored Jev batch plan is malformed', servingPolicy)
    if (prepared.plan.batchId !== batchId) return yield* invalid('Stored Jev batch identity differs')
    return prepared
  })

export const decodeJevBatchPlan = (input: unknown, servingPolicy?: CompiledServingPolicy<AnySetupDefinition>) =>
  Result.map(decodePreparedJevBatchPlan(input, servingPolicy), ({ plan }) => plan)

const sealJevBatchResult = (
  plan: JevBatchPlan,
  material: typeof ResultMaterialSchema.Type,
  requests?: PreparedJevBatchPlan['requests'],
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
) =>
  Result.gen(function* () {
    if (
      material.batchId !== plan.batchId ||
      material.completedAt < plan.observedAt ||
      material.candidates.length !== plan.candidates.length
    )
      return yield* invalid('Jev batch result must cover its entire plan after observation')
    const verifiedCandidates: (typeof ResultMaterialSchema.Type)['candidates'][number][] = []
    for (const [index, candidate] of material.candidates.entries()) {
      const planned = plan.candidates[index]
      if (planned === undefined || planned.symbol !== candidate.symbol)
        return yield* invalid('Jev batch result omits, repeats or reorders a planned candidate')
      if (planned.status === JevCandidatePlanStatus.Excluded) {
        if (candidate.status !== JevCandidateResultStatus.Excluded)
          return yield* invalid('An excluded Jev candidate cannot acquire an inference')
        verifiedCandidates.push(candidate)
        continue
      }
      if (candidate.status === JevCandidateResultStatus.Excluded || candidate.requestId !== planned.request.requestId)
        return yield* invalid('Jev batch result does not bind the planned request')
      if (candidate.status === JevCandidateResultStatus.Unattempted) {
        if (material.completedAt < plan.expiresAt)
          return yield* invalid('An unattempted Jev request cannot finalize before the batch deadline')
        verifiedCandidates.push(candidate)
        continue
      }
      const prepared = requests?.[index]
      const receipt =
        candidate.receipt === null
          ? null
          : yield* prepared === undefined
              ? decodeJevEvaluationReceipt(planned.request, candidate.receipt, servingPolicy)
              : decodePreparedJevEvaluationReceipt(prepared, candidate.receipt, servingPolicy)
      const resolution = yield* decodeJevResolution(planned.request, receipt, candidate.resolution)
      if (
        (receipt !== null && receipt.completedAt > material.completedAt) ||
        (resolution.status === JevResolutionStatus.Abandoned && resolution.abandonedAt > material.completedAt)
      )
        return yield* invalid('Jev batch completion precedes a candidate result or abandonment')
      verifiedCandidates.push({ ...candidate, receipt, resolution })
    }
    const verifiedMaterial: typeof ResultMaterialSchema.Type = { ...material, candidates: verifiedCandidates }
    const result = { ...verifiedMaterial, resultHash: yield* hash(verifiedMaterial) }
    const planRecord = isFrozenEvidence(plan) ? preparedPlanByPlanSlot.get(plan) : undefined
    const expectedPolicyHash = batchPolicyVersionHash(servingPolicy)
    if (planRecord !== undefined && planRecord.policyVersionHash === expectedPolicyHash) {
      verifiedBatchResultSlot.attach(result, {
        planBatchId: plan.batchId,
        result,
        policyVersionHash: expectedPolicyHash,
      })
      return freezeEvidence(result)
    }
    return result
  })

const PreparedCandidateResultSchema = Schema.Union([
  Schema.Struct({ status: Schema.Literal(JevCandidateResultStatus.Excluded), symbol: SymbolSchema }),
  Schema.Struct({
    status: Schema.Literal(JevCandidateResultStatus.Unattempted),
    symbol: SymbolSchema,
    requestId: Sha256Schema,
  }),
  Schema.Struct({
    status: Schema.Literal(JevCandidateResultStatus.Resolved),
    symbol: SymbolSchema,
    requestId: Sha256Schema,
    receipt: Schema.NullOr(Schema.Unknown),
    resolution: Schema.Unknown,
  }),
])
const PreparedResultMaterialSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-batch-result.v1'),
  batchId: Sha256Schema,
  completedAt: UtcInstantSchema,
  candidates: Schema.Array(PreparedCandidateResultSchema),
})
const decodePreparedResultMaterial = Schema.decodeUnknownResult(PreparedResultMaterialSchema, strictParseOptions)
const decodeResultMaterial = Schema.decodeUnknownResult(ResultMaterialSchema, strictParseOptions)

const allResolvedCandidatesVerified = (
  input: unknown,
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
): boolean => {
  if (typeof input !== 'object' || input === null || !('candidates' in input) || !Array.isArray(input.candidates))
    return false
  for (const candidate of input.candidates) {
    if (typeof candidate !== 'object' || candidate === null || !('status' in candidate)) return false
    if (candidate.status !== JevCandidateResultStatus.Resolved) continue
    if (
      !('requestId' in candidate) ||
      typeof candidate.requestId !== 'string' ||
      !('receipt' in candidate) ||
      !('resolution' in candidate)
    )
      return false
    const rawReceipt = candidate.receipt
    let verifiedReceipt = null
    if (rawReceipt !== null) {
      if (!isVerifiedJevEvaluationReceipt(candidate.requestId, rawReceipt, servingPolicy)) return false
      verifiedReceipt = rawReceipt
    }
    if (!isVerifiedJevResolution(candidate.requestId, verifiedReceipt, candidate.resolution)) return false
  }
  return true
}

export const makeJevBatchResult = (
  plan: JevBatchPlan,
  input: unknown,
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
) => {
  const planRecord = isFrozenEvidence(plan) ? preparedPlanByPlanSlot.get(plan) : undefined
  const expectedPolicyHash = batchPolicyVersionHash(servingPolicy)
  const preparedPlan =
    planRecord !== undefined && planRecord.prepared.plan === plan && planRecord.policyVersionHash === expectedPolicyHash
      ? planRecord.prepared
      : undefined
  if (preparedPlan !== undefined && allResolvedCandidatesVerified(input, servingPolicy)) {
    return decodePreparedResultMaterial(input).pipe(
      Result.mapError(() => new JevEvidenceError({ message: 'Jev batch result is malformed' })),
      Result.flatMap((material) =>
        sealJevBatchResult(plan, material as typeof ResultMaterialSchema.Type, preparedPlan.requests, servingPolicy),
      ),
    )
  }
  return decodeResultMaterial(input).pipe(
    Result.mapError(() => new JevEvidenceError({ message: 'Jev batch result is malformed' })),
    Result.flatMap((material) => sealJevBatchResult(plan, material, preparedPlan?.requests, servingPolicy)),
  )
}

const decodeBatchResult = (
  plan: JevBatchPlan,
  input: unknown,
  requests?: PreparedJevBatchPlan['requests'],
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
) =>
  Result.gen(function* () {
    if (isVerifiedJevBatchResult(plan, input, servingPolicy)) return input
    const { resultHash, ...material } = yield* Schema.decodeUnknownResult(
      JevBatchResultSchema,
      strictParseOptions,
    )(input).pipe(Result.mapError(() => new JevEvidenceError({ message: 'Stored Jev batch result is malformed' })))
    const result = yield* sealJevBatchResult(plan, material, requests, servingPolicy)
    if (result.resultHash !== resultHash) return yield* invalid('Stored Jev batch result identity differs')
    return result
  })

export const decodeJevBatchResult = (
  plan: JevBatchPlan,
  input: unknown,
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
) => decodeBatchResult(plan, input, undefined, servingPolicy)

export const usablePreparedJevBatchInferences = (
  prepared: PreparedJevBatchPlan,
  sourceResult: JevBatchResult,
  now: number,
  expectedVersion: JevBatchPlanVersion,
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
) =>
  Result.gen(function* () {
    if (!isPreparedJevBatchPlan(prepared))
      return yield* invalid('Jev batch requires an authenticated prepared plan', JevAvailabilityReason.InvalidEvidence)
    const { plan, requests } = prepared
    if (plan.schemaVersion !== expectedVersion)
      return yield* invalid('Entry batch belongs to a different selection policy', JevAvailabilityReason.PolicyMismatch)
    const result = yield* decodeBatchResult(plan, sourceResult, requests, servingPolicy)
    const completedAtMs = parseUtcMillis(result.completedAt)
    const expiresAtMs = parseUtcMillis(plan.expiresAt)
    if (
      !Number.isSafeInteger(now) ||
      completedAtMs === undefined ||
      expiresAtMs === undefined ||
      now < completedAtMs ||
      now >= expiresAtMs
    )
      return yield* invalid(
        'Jev batch decision is outside the complete batch validity window',
        JevAvailabilityReason.OutsideValidityWindow,
      )
    const inferences = []
    for (const [index, candidate] of result.candidates.entries()) {
      const planned = plan.candidates[index]
      if (candidate.status === JevCandidateResultStatus.Excluded) continue
      if (
        planned?.status !== JevCandidatePlanStatus.Requested ||
        candidate.status !== JevCandidateResultStatus.Resolved ||
        candidate.resolution.status !== JevResolutionStatus.Recorded ||
        candidate.receipt === null
      )
        return yield* invalid(
          'Every requested Jev candidate must have a recorded result before selection',
          JevAvailabilityReason.IncompleteBatch,
        )
      const inference = yield* entryInferenceAvailableAt(
        planned.request,
        candidate.receipt,
        now,
        expectedVersion === JevBatchPlanVersion.Ablation
          ? 'bayn.entry-ablation-input.v1'
          : 'bayn.entry-inference-input.v8',
      )
      inferences.push({ symbol: candidate.symbol, requestId: candidate.requestId, inference })
    }
    if (
      inferences.length === 0 &&
      !plan.candidates.some(
        (candidate) =>
          candidate.status === JevCandidatePlanStatus.Excluded &&
          candidate.reason === JevEntryExclusion.DeterministicSignal,
      ) &&
      !plan.candidates.every(
        (candidate) =>
          candidate.status === JevCandidatePlanStatus.Excluded &&
          (candidate.reason === JevEntryExclusion.Spread ||
            candidate.reason === JevEntryExclusion.DisplayedSize ||
            candidate.reason === JevEntryExclusion.PostStopCooldown ||
            candidate.reason === JevEntryExclusion.IncompleteObstructionWindow ||
            candidate.reason === JevEntryExclusion.ConcurrentPositionOccupied),
      )
    )
      return yield* invalid('No Jev candidate has usable inference evidence', JevAvailabilityReason.NoUsableCandidates)
    return inferences
  })

export const usableEntryBatchInferences = (
  sourcePlan: JevBatchPlan,
  sourceResult: JevBatchResult,
  now: number,
  expectedVersion: JevBatchPlanVersion,
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
) =>
  Result.flatMap(decodePreparedJevBatchPlan(sourcePlan, servingPolicy), (plan) =>
    usablePreparedJevBatchInferences(plan, sourceResult, now, expectedVersion, servingPolicy),
  )

type QuestionSetCandidate = { readonly symbol: string; readonly request?: { readonly request: EntryInferenceMaterial } }

const hashJevBatchQuestionSet = (
  candidates: readonly QuestionSetCandidate[],
  prepared?: PreparedJevBatchPlan['requests'],
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
) =>
  Result.gen(function* () {
    const activePolicy = servingPolicy ?? incumbentXenonPolicyDescriptor
    const protocols = candidates.flatMap(({ request }) => (request === undefined ? [] : [request.request.protocol]))
    if (protocols.some((p) => isJevProtocolV62OrNewer(p) && !isDormantV62XenonProtocol(p)))
      return yield* invalid('Xenon v62 batch requires trusted bayn.jev.protocol.v62 policy binding')
    const isXenon = (protocol: (typeof protocols)[number]) =>
      usesXenonJevSystemOneFilter(protocol) || isDormantV62XenonProtocol(protocol)
    const isSetupBound = (protocol: (typeof protocols)[number]) =>
      usesSetupPolicyBinding(protocol) || isDormantV62XenonProtocol(protocol)
    if (protocols.some(isXenon)) {
      if (!protocols.every(isXenon)) return yield* invalid('Jev batch mixes Xenon question sets')
      if (protocols.some(isSetupBound)) {
        if (!protocols.every(isSetupBound))
          return yield* invalid('Jev batch mixes setup-policy-bound and legacy Xenon question sets')
        const baseHashFor = (protocol: (typeof protocols)[number]) =>
          isDormantV62XenonProtocol(protocol) ? v62XenonJevPolicyHash : v60OrderFlowXenonJevPolicyHash
        const firstBaseHash = baseHashFor(protocols[0]!)
        if (!protocols.every((protocol) => baseHashFor(protocol) === firstBaseHash))
          return yield* invalid('Jev batch mixes Xenon question sets')
        const candidateBindings = []
        for (const [index, candidate] of candidates.entries()) {
          if (candidate.request === undefined) continue
          const setupBinding = extractSetupBindingFromNumericalState(candidate.request.request.numericalState)
          if (setupBinding === undefined)
            return yield* invalid('Setup-policy-bound Jev batch candidate is missing setupBinding')
          if (setupBinding.questionSetHash !== firstBaseHash)
            return yield* invalid('Jev batch candidate setupBinding questionSetHash mismatches protocol question set')
          candidateBindings.push({
            symbol: candidate.symbol,
            setupId: setupBinding.setupId,
            setupVersion: setupBinding.setupVersion,
            builderRevision: setupBinding.builderRevision,
            proposalHash: setupBinding.proposalHash,
            companionSetHash: setupBinding.companionSetHash,
            questionSetHash: setupBinding.questionSetHash,
            requestHash:
              prepared?.[index]?.input.requestHash ?? (yield* canonicalHashV1Result(candidate.request.request)),
          })
        }
        return yield* hash({
          schemaVersion: 'bayn.jev-batch-question-set.v2',
          servingPolicyHash: servingPolicyHashForCompiledPolicy(activePolicy),
          baseQuestionSetHash: firstBaseHash,
          candidateBindings,
        })
      }
      const hasInstalledSetupCandidate = candidates.some(
        ({ request }) => request !== undefined && request.request.numericalState['setupCandidate'] !== undefined,
      )
      if (hasInstalledSetupCandidate) {
        const candidateBindings = []
        for (const [index, candidate] of candidates.entries()) {
          if (candidate.request === undefined) continue
          const rawSetupCandidate = candidate.request.request.numericalState['setupCandidate']
          if (rawSetupCandidate !== undefined) {
            const sc = yield* decodeSetupCandidateNumericalContext(rawSetupCandidate).pipe(
              Result.mapError(
                () => new JevEvidenceError({ message: 'Jev batch installed setup candidate is malformed' }),
              ),
            )
            const setup = yield* lookupSetupById(activePolicy, sc.setupId).pipe(
              Result.mapError(
                () => new JevEvidenceError({ message: `Unknown setup ${sc.setupId} in active serving policy` }),
              ),
            )
            const builderRevision = yield* lookupVerifiedSetupBuilderRevisionForSetup(setup).pipe(
              Result.mapError(
                () =>
                  new JevEvidenceError({
                    message: `Setup builder revision verification failed for ${sc.setupId}`,
                  }),
              ),
            )
            candidateBindings.push({
              symbol: candidate.symbol,
              kind: 'SETUP_POLICY' as const,
              setupId: sc.setupId,
              setupVersionHash: sc.setupVersionHash,
              builderRevision,
              tag: sc.tag,
              proposalHash: sc.proposalHash,
              questionSetId: setup.entry.questions.questionSetId,
              questionNames: setup.entry.questions.questionNames,
              requestHash:
                prepared?.[index]?.input.requestHash ?? (yield* canonicalHashV1Result(candidate.request.request)),
            })
          } else {
            candidateBindings.push({
              symbol: candidate.symbol,
              kind: 'INCUMBENT' as const,
              requestHash:
                prepared?.[index]?.input.requestHash ?? (yield* canonicalHashV1Result(candidate.request.request)),
            })
          }
        }
        return yield* hash({
          schemaVersion: 'bayn.jev-batch-setup-question-set.v1',
          policyVersionHash: activePolicy.policyVersionHash,
          candidateBindings,
        })
      }
      const policyHashFor = (protocol: (typeof protocols)[number]) =>
        isDormantV62XenonProtocol(protocol)
          ? v62XenonJevPolicyHash
          : usesXenonCompletedOrderFlow(protocol)
            ? v60OrderFlowXenonJevPolicyHash
            : isJevProtocolV60OrNewer(protocol)
              ? v60XenonJevPolicyHash
              : v59XenonJevPolicyHash
      const firstHash = policyHashFor(protocols[0]!)
      if (!protocols.every((protocol) => policyHashFor(protocol) === firstHash))
        return yield* invalid('Jev batch mixes Xenon question sets')
      return firstHash
    }
    const specifications = []
    for (const [index, candidate] of candidates.entries()) {
      if (candidate.request === undefined) continue
      const input = candidate.request.request
      const { protocol } = input
      const usesBoxes = hasBoxChartProtocol(protocol)
      const visual = usesBoxes
        ? { model: protocol.model, questions: buildChartQuestions(chartPolicyFor(protocol)) }
        : (yield* retainedJevChartStages.makeInitialChartStageRequest({
            chart: yield* makeNativeChartEvidence(input.chartSource),
            protocol,
            funding: input.funding,
          })).request
      specifications.push({
        symbol: candidate.symbol,
        visual: { model: visual.model, questions: visual.questions },
        staged: {
          policy: usesBoxes ? chartPolicyFor(protocol) : retainedJevChartStages.stagedChartQuestionPolicy,
          inputHash: prepared?.[index]?.input.requestHash ?? (yield* canonicalHashV1Result(input)),
        },
        jev:
          input.schemaVersion === 'bayn.entry-ablation-input.v1'
            ? { status: 'OMITTED_BY_POLICY', selectionPolicy: input.selectionPolicy }
            : hasCompositeEntryProtocol(protocol)
              ? { ...compositeEntryJudgmentPolicy, model: protocol.model }
              : hasRiskSymmetryProtocol(protocol)
                ? {
                    ...symmetricEntryJudgmentPolicy,
                    model: protocol.model,
                    short: symmetricShortEntryJudgmentPolicy,
                  }
                : {
                    ...entryJudgmentPolicy,
                    model: protocol.model,
                    ...(protocol.schemaVersion === 'bayn.jev.protocol.v41' ? { short: shortEntryJudgmentPolicy } : {}),
                  },
      })
    }
    return yield* hash(specifications)
  })

export const jevBatchQuestionSetHash = (candidates: readonly QuestionSetCandidate[]) =>
  hashJevBatchQuestionSet(candidates)
