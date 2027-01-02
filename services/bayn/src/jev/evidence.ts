import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { freezeEvidence, isFrozenEvidence } from '../immutable-evidence'
import { createInternalFlag, createInternalSlot } from '../internal-brand'
import { Sha256Schema, SymbolSchema, UtcInstantSchema, strictParseOptions } from '../schemas'
import { parseUtcMillis } from '../time'
import { JevFailure } from './contract'
import { JevAvailabilityReason, JevEvidenceError } from './evidence-error'
import {
  EntryInferenceInputSchema,
  isPreparedEntryInferenceInput,
  matchesEntryObservation,
  prepareEntryInferenceInput,
  preparedEntryInferencePolicyHash,
  preparedEntryInferenceSource,
  type EntryInferenceInput,
  type PreparedEntryInferenceInput,
  type PreparedEntryInferenceSource,
} from './entry-inference-input'
import {
  EntryInferenceCompletionSchema,
  decodeEntryInferenceCompletion,
  decodePreparedEntryInferenceCompletion,
  isAuthenticatedEntryInferenceCompletion,
} from './entry-inference-evidence'
import { incumbentXenonPolicyDescriptor } from './setups/incumbent-policy'
import type { AnySetupDefinition, CompiledServingPolicy } from './setups/types'

const RequestBindingSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-evaluation-request.v3'),
  cycleId: Sha256Schema,
  authorityGenerationHash: Sha256Schema,
  snapshotId: Sha256Schema,
  symbol: SymbolSchema,
  observedAt: UtcInstantSchema,
  expiresAt: UtcInstantSchema,
})
const RequestMaterialSchema = Schema.Struct({
  ...RequestBindingSchema.fields,
  requestHash: Sha256Schema,
  request: EntryInferenceInputSchema,
})
const RequestMaterialEnvelopeSchema = Schema.Struct({
  ...RequestBindingSchema.fields,
  requestHash: Sha256Schema,
  request: Schema.Unknown,
})
const JevEvaluationRequestEnvelopeSchema = Schema.Struct({
  ...RequestMaterialEnvelopeSchema.fields,
  requestId: Sha256Schema,
})
export const JevEvaluationRequestSchema = Schema.Struct({ ...RequestMaterialSchema.fields, requestId: Sha256Schema })
export type JevEvaluationRequest = typeof JevEvaluationRequestSchema.Type

export enum JevOutcome {
  Completed = 'COMPLETED',
  Failed = 'FAILED',
}
const ReceiptMaterialSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-evaluation-receipt.v3'),
  requestId: Sha256Schema,
  startedAt: UtcInstantSchema,
  completedAt: UtcInstantSchema,
  outcome: Schema.Union([
    Schema.Struct({
      status: Schema.Literal(JevOutcome.Completed),
      completion: Schema.suspend(() => EntryInferenceCompletionSchema),
    }),
    Schema.Struct({ status: Schema.Literal(JevOutcome.Failed), failure: Schema.Enum(JevFailure) }),
  ]),
})
export const JevEvaluationReceiptSchema = Schema.Struct({ ...ReceiptMaterialSchema.fields, receiptHash: Sha256Schema })
export type JevEvaluationReceipt = typeof JevEvaluationReceiptSchema.Type

export { JevAvailabilityReason, JevEvidenceError, jevAvailabilityMessage } from './evidence-error'

const invalid = (message: string, availabilityReason?: JevAvailabilityReason) =>
  Result.fail(new JevEvidenceError({ message, ...(availabilityReason === undefined ? {} : { availabilityReason }) }))
const entrySource = (request: JevEvaluationRequest) => ({
  requestId: request.requestId,
  input: request.request,
  observedAt: request.observedAt,
  expiresAt: request.expiresAt,
})

const PreparedJevEvaluationRequestTypeId: unique symbol = Symbol('PreparedJevEvaluationRequest')

export interface PreparedJevEvaluationRequest {
  readonly [PreparedJevEvaluationRequestTypeId]: true
  readonly request: JevEvaluationRequest
  readonly input: PreparedEntryInferenceSource
}

const policyVersionHashOf = (servingPolicy?: CompiledServingPolicy<AnySetupDefinition>): string =>
  (servingPolicy ?? incumbentXenonPolicyDescriptor).policyVersionHash

const preparedJevEvaluationRequestFlag = createInternalFlag('bayn.jev.preparedJevEvaluationRequest')
const preparedEvaluationRequestByRequestSlot = createInternalSlot<{
  readonly evaluation: PreparedJevEvaluationRequest
  readonly policyVersionHash: string
}>('bayn.jev.preparedEvaluationRequestByRequest')
const verifiedEvaluationReceiptSlot = createInternalSlot<{
  readonly requestId: string
  readonly receipt: JevEvaluationReceipt
  readonly policyVersionHash: string
}>('bayn.jev.verifiedEvaluationReceipt')

export const isVerifiedJevEvaluationReceipt = (
  requestId: string,
  value: unknown,
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
): value is JevEvaluationReceipt => {
  if (!isFrozenEvidence(value)) return false
  const record = verifiedEvaluationReceiptSlot.get(value)
  return (
    record !== undefined &&
    record.receipt === value &&
    record.requestId === requestId &&
    record.policyVersionHash === policyVersionHashOf(servingPolicy)
  )
}

export const isPreparedJevEvaluationRequest = (value: unknown): value is PreparedJevEvaluationRequest =>
  preparedJevEvaluationRequestFlag.has(value)

export const isPreparedJevEvaluationRequestObject = (
  value: unknown,
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
): value is JevEvaluationRequest => {
  if (!isFrozenEvidence(value)) return false
  const existing = preparedEvaluationRequestByRequestSlot.get(value)
  return (
    existing !== undefined &&
    existing.evaluation.request === value &&
    existing.policyVersionHash === policyVersionHashOf(servingPolicy)
  )
}

const sealJevEvaluationRequest = (
  material: typeof RequestMaterialEnvelopeSchema.Type,
  prepared: PreparedEntryInferenceInput,
) =>
  Result.gen(function* () {
    const source = yield* preparedEntryInferenceSource(prepared)
    const expiresAtMs = parseUtcMillis(material.expiresAt)
    const observedAtMs = parseUtcMillis(material.observedAt)
    if (
      material.symbol !== source.input.chartSource.symbol ||
      !matchesEntryObservation(source.input, material.observedAt) ||
      source.input.chartSource.windowEndAt > material.observedAt ||
      source.requestHash !== material.requestHash ||
      expiresAtMs === undefined ||
      observedAtMs === undefined ||
      expiresAtMs - observedAtMs !== source.input.protocol.inferenceValidityMs
    )
      return yield* invalid('Entry evaluation request has a mismatched source, hash or original validity interval')
    const requestMaterial = { ...material, request: source.input }
    const request: JevEvaluationRequest = {
      ...requestMaterial,
      requestId: yield* canonicalHashV1Result(requestMaterial),
    }
    const evaluation: PreparedJevEvaluationRequest = {
      [PreparedJevEvaluationRequestTypeId]: true,
      request,
      input: source,
    }
    const policyVersionHash =
      preparedEntryInferencePolicyHash(prepared) ?? incumbentXenonPolicyDescriptor.policyVersionHash
    preparedJevEvaluationRequestFlag.mark(evaluation)
    preparedEvaluationRequestByRequestSlot.attach(request, { evaluation, policyVersionHash })
    freezeEvidence(request)
    return Object.freeze(evaluation)
  })

const invalidRequest = () =>
  new JevEvidenceError({ message: 'Entry evaluation request is malformed or does not reproduce' })

export const prepareJevEvaluationRequest = (
  binding: typeof RequestBindingSchema.Type,
  input: PreparedEntryInferenceInput,
) => {
  if (!isPreparedEntryInferenceInput(input)) return Result.fail(invalidRequest())
  return Schema.decodeUnknownResult(
    RequestBindingSchema,
    strictParseOptions,
  )(binding).pipe(
    Result.flatMap((material) =>
      sealJevEvaluationRequest({ ...material, request: input.input, requestHash: input.requestHash }, input),
    ),
    Result.mapError(invalidRequest),
  )
}

export const makeJevEvaluationRequest = (
  input: unknown,
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
) =>
  Result.gen(function* () {
    const material = yield* Schema.decodeUnknownResult(RequestMaterialEnvelopeSchema, strictParseOptions)(input)
    const prepared = yield* prepareEntryInferenceInput(
      material.request,
      servingPolicy === undefined ? undefined : { servingPolicy },
    )
    return (yield* sealJevEvaluationRequest(material, prepared)).request
  }).pipe(Result.mapError(invalidRequest))

export const decodePreparedJevEvaluationRequest = (
  input: unknown,
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
) => {
  const expectedPolicyHash = policyVersionHashOf(servingPolicy)
  if (isFrozenEvidence(input)) {
    const existing = preparedEvaluationRequestByRequestSlot.get(input)
    if (
      existing !== undefined &&
      existing.evaluation.request === input &&
      existing.policyVersionHash === expectedPolicyHash
    ) {
      return Result.succeed(existing.evaluation)
    }
  }
  return Result.gen(function* () {
    const { requestId, ...material } = yield* Schema.decodeUnknownResult(
      JevEvaluationRequestEnvelopeSchema,
      strictParseOptions,
    )(input)
    const prepared = yield* prepareEntryInferenceInput(
      material.request,
      servingPolicy === undefined ? undefined : { servingPolicy },
    )
    const evaluation = yield* sealJevEvaluationRequest(material, prepared)
    if (evaluation.request.requestId !== requestId) return yield* invalid('Stored entry request identity differs')
    return evaluation
  }).pipe(
    Result.mapError(() => new JevEvidenceError({ message: 'Stored entry request is malformed or does not reproduce' })),
  )
}

export const decodeJevEvaluationRequest = (
  input: unknown,
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
) => Result.map(decodePreparedJevEvaluationRequest(input, servingPolicy), ({ request }) => request)

const ReceiptEnvelopeMaterialSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-evaluation-receipt.v3'),
  requestId: Sha256Schema,
  startedAt: UtcInstantSchema,
  completedAt: UtcInstantSchema,
  outcome: Schema.Union([
    Schema.Struct({
      status: Schema.Literal(JevOutcome.Completed),
      completion: Schema.Unknown,
    }),
    Schema.Struct({ status: Schema.Literal(JevOutcome.Failed), failure: Schema.Enum(JevFailure) }),
  ]),
})
const ReceiptEnvelopeSchema = Schema.Struct({
  ...ReceiptEnvelopeMaterialSchema.fields,
  receiptHash: Sha256Schema,
})
const PreparedCompletedReceiptMaterialSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-evaluation-receipt.v3'),
  requestId: Sha256Schema,
  startedAt: UtcInstantSchema,
  completedAt: UtcInstantSchema,
  outcome: Schema.Struct({
    status: Schema.Literal(JevOutcome.Completed),
    completion: Schema.Unknown,
  }),
})
const decodePreparedCompletedReceiptMaterial = Schema.decodeUnknownResult(
  PreparedCompletedReceiptMaterialSchema,
  strictParseOptions,
)
const decodeReceiptMaterial = Schema.decodeUnknownResult(ReceiptMaterialSchema, strictParseOptions)

const completionBinding = (request: JevEvaluationRequest) => ({
  requestId: request.requestId,
  observedAt: request.observedAt,
  expiresAt: request.expiresAt,
  inputHash: request.requestHash,
})

const sealJevEvaluationReceipt = (
  request: JevEvaluationRequest,
  material: typeof ReceiptEnvelopeMaterialSchema.Type,
  prepared?: PreparedEntryInferenceSource,
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
) =>
  Result.gen(function* () {
    if (
      material.requestId !== request.requestId ||
      material.startedAt < request.observedAt ||
      material.completedAt < material.startedAt
    )
      return yield* invalid('Entry receipt has a mismatched request or regressed clock')
    let sealedMaterial: typeof ReceiptMaterialSchema.Type
    const policyVersionHash = policyVersionHashOf(servingPolicy)
    if (material.outcome.status === JevOutcome.Completed) {
      const effectivePolicy =
        servingPolicy ?? ({ policyVersionHash } as CompiledServingPolicy<AnySetupDefinition>)
      const authenticated = isAuthenticatedEntryInferenceCompletion(
        completionBinding(request),
        material.outcome.completion,
        effectivePolicy,
      )
      const completion = authenticated
        ? material.outcome.completion
        : yield* (() => {
            const source = {
              ...entrySource(request),
              ...(servingPolicy === undefined ? {} : { servingPolicy }),
            }
            const preparedRecord = isFrozenEvidence(request)
              ? preparedEvaluationRequestByRequestSlot.get(request)
              : undefined
            const preparedInput =
              prepared ??
              (preparedRecord !== undefined && preparedRecord.policyVersionHash === policyVersionHash
                ? preparedRecord.evaluation.input
                : undefined)
            return preparedInput === undefined
              ? decodeEntryInferenceCompletion(source, material.outcome.completion)
              : decodePreparedEntryInferenceCompletion(source, preparedInput, material.outcome.completion)
          })()
      if (
        completion.completedAt > material.completedAt ||
        completion.handoff.recordedAt < material.startedAt ||
        ('visual' in completion.handoff.disposition &&
          completion.handoff.disposition.visual.startedAt < material.startedAt)
      )
        return yield* invalid('Entry receipt precedes its provider evidence or dispatch claim')
      sealedMaterial = { ...material, outcome: { status: JevOutcome.Completed, completion } }
    } else {
      if (
        material.outcome.failure === JevFailure.NotDispatched &&
        (material.startedAt >= request.expiresAt || material.completedAt < request.expiresAt)
      ) {
        return yield* invalid('Undispatched entry evidence must prove expiry after a valid original claim')
      }
      sealedMaterial = { ...material, outcome: material.outcome }
    }
    const receipt: JevEvaluationReceipt = {
      ...sealedMaterial,
      receiptHash: yield* canonicalHashV1Result(sealedMaterial),
    }
    verifiedEvaluationReceiptSlot.attach(receipt, { requestId: request.requestId, receipt, policyVersionHash })
    return freezeEvidence(receipt)
  })

export const makeJevEvaluationReceipt = (
  request: JevEvaluationRequest,
  input: unknown,
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
) => {
  const effectivePolicy =
    servingPolicy ??
    ({ policyVersionHash: policyVersionHashOf(servingPolicy) } as CompiledServingPolicy<AnySetupDefinition>)
  if (
    typeof input === 'object' &&
    input !== null &&
    'outcome' in input &&
    typeof input.outcome === 'object' &&
    input.outcome !== null &&
    'status' in input.outcome &&
    input.outcome.status === JevOutcome.Completed &&
    'completion' in input.outcome &&
    isAuthenticatedEntryInferenceCompletion(completionBinding(request), input.outcome.completion, effectivePolicy)
  ) {
    return decodePreparedCompletedReceiptMaterial(input).pipe(
      Result.flatMap((envelope) => {
        if (
          !isAuthenticatedEntryInferenceCompletion(
            completionBinding(request),
            envelope.outcome.completion,
            effectivePolicy,
          )
        )
          return invalid('Entry receipt is malformed or does not reproduce')
        return sealJevEvaluationReceipt(
          request,
          {
            ...envelope,
            outcome: { status: JevOutcome.Completed, completion: envelope.outcome.completion },
          },
          undefined,
          servingPolicy,
        )
      }),
      Result.mapError(() => new JevEvidenceError({ message: 'Entry receipt is malformed or does not reproduce' })),
    )
  }
  return decodeReceiptMaterial(input).pipe(
    Result.flatMap((material) => sealJevEvaluationReceipt(request, material, undefined, servingPolicy)),
    Result.mapError(() => new JevEvidenceError({ message: 'Entry receipt is malformed or does not reproduce' })),
  )
}

const decodeReceipt = (
  request: JevEvaluationRequest,
  input: unknown,
  prepared?: PreparedEntryInferenceSource,
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
) => {
  if (isVerifiedJevEvaluationReceipt(request.requestId, input, servingPolicy)) return Result.succeed(input)
  return Result.gen(function* () {
    const { receiptHash, ...material } = yield* Schema.decodeUnknownResult(
      ReceiptEnvelopeSchema,
      strictParseOptions,
    )(input)
    const receipt = yield* sealJevEvaluationReceipt(request, material, prepared, servingPolicy)
    if (receipt.receiptHash !== receiptHash) return yield* invalid('Stored entry receipt identity differs')
    return receipt
  }).pipe(
    Result.mapError(() => new JevEvidenceError({ message: 'Stored entry receipt is malformed or does not reproduce' })),
  )
}

export const decodeJevEvaluationReceipt = (
  request: JevEvaluationRequest,
  input: unknown,
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
) => decodeReceipt(request, input, undefined, servingPolicy)

export const decodePreparedJevEvaluationReceipt = (
  prepared: PreparedJevEvaluationRequest,
  input: unknown,
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
) =>
  isPreparedJevEvaluationRequest(prepared)
    ? decodeReceipt(prepared.request, input, prepared.input, servingPolicy)
    : invalid('Stored entry receipt is malformed or does not reproduce')

export const entryInferenceAvailableAt = (
  request: Pick<JevEvaluationRequest, 'expiresAt'> & {
    readonly request: Pick<EntryInferenceInput, 'schemaVersion'>
  },
  receipt: JevEvaluationReceipt,
  now: number,
  expectedInputVersion: EntryInferenceInput['schemaVersion'],
) => {
  if (request.request.schemaVersion !== expectedInputVersion)
    return invalid('Entry inference belongs to a different selection policy', JevAvailabilityReason.PolicyMismatch)
  const completedAtMs = parseUtcMillis(receipt.completedAt)
  const expiresAtMs = parseUtcMillis(request.expiresAt)
  if (
    !Number.isSafeInteger(now) ||
    completedAtMs === undefined ||
    expiresAtMs === undefined ||
    now < completedAtMs ||
    now >= expiresAtMs
  )
    return invalid(
      'Entry receipt is unavailable or outside its original validity window',
      JevAvailabilityReason.OutsideValidityWindow,
    )
  if (receipt.outcome.status !== JevOutcome.Completed)
    return invalid(
      'Entry inference did not complete and cannot authorize an order',
      JevAvailabilityReason.InferenceIncomplete,
    )
  const completion = receipt.outcome.completion
  if (
    completion.handoff.disposition.status === 'VISUAL_FAILED' ||
    completion.handoff.disposition.status === 'PREPARATION_FAILED' ||
    completion.jev.status === 'FAILED' ||
    completion.jev.status === 'NOT_DISPATCHED' ||
    (completion.jev.status === 'OMITTED_BY_POLICY' && expectedInputVersion !== 'bayn.entry-ablation-input.v1')
  )
    return invalid('Entry inference failed and cannot authorize an order', JevAvailabilityReason.InferenceFailed)
  return Result.succeed(completion)
}
