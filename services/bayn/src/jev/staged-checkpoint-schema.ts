import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { Sha256Schema, UtcInstantSchema, strictParseOptions } from '../schemas'
import { ChartStageInferenceSchema, ChartStageUsageSchema } from './chart-stage-contract'
import { JevProviderDiagnosticsSchema } from './provider-diagnostics'
import type { DecisionsStagedChartCodecs } from './retained-chart-questions'
import type * as retainedJevChartStages from './retained-jev-staged-chart-questions'
import type * as chartStages from './staged-chart-questions'

export const VisualStageSchema = Schema.Literals(['CHART', 'BASE_START'])
export type ChartStageCodecs = typeof chartStages | typeof retainedJevChartStages | DecisionsStagedChartCodecs
export type ChartCheckpointCodecs = Pick<ChartStageCodecs, 'makeInitialChartStageRequest'> & {
  readonly makeSelectedBaseStartStageRequest?: (
    | typeof retainedJevChartStages
    | DecisionsStagedChartCodecs
  )['makeSelectedBaseStartStageRequest']
}
export const VisualStageFailureSchema = Schema.Struct({
  category: Schema.Literals(['REQUEST', 'TRANSPORT', 'STATUS', 'RESPONSE', 'DEADLINE']),
  httpStatus: Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 }))),
  responseHash: Schema.NullOr(Sha256Schema),
  usage: Schema.NullOr(ChartStageUsageSchema),
  providerDiagnostics: Schema.optionalKey(JevProviderDiagnosticsSchema),
})
const ClaimMaterial = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.staged-dispatch-claim.v1'),
  stage: VisualStageSchema,
  requestId: Sha256Schema,
  providerRequestHash: Sha256Schema,
  predecessorHash: Schema.NullOr(Sha256Schema),
  selectedEnd: Schema.NullOr(Schema.NonEmptyString),
  claimedAt: UtcInstantSchema,
  expiresAt: UtcInstantSchema,
})
export const StagedDispatchClaimSchema = Schema.Struct({ ...ClaimMaterial.fields, claimHash: Sha256Schema })
export type StagedDispatchClaim = typeof StagedDispatchClaimSchema.Type
export const StageTerminalOutcomeSchema = Schema.Union([
  Schema.Struct({ status: Schema.Literal('RECEIVED'), inference: ChartStageInferenceSchema }),
  Schema.Struct({ status: Schema.Literal('FAILED'), failure: VisualStageFailureSchema }),
])
const RetainedTerminalMaterial = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.staged-terminal-receipt.v1'),
  stage: VisualStageSchema,
  requestId: Sha256Schema,
  claimHash: Sha256Schema,
  recordedAt: UtcInstantSchema,
  outcome: StageTerminalOutcomeSchema,
})
const UndispatchedTerminalMaterial = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.staged-terminal-receipt.v2'),
  stage: VisualStageSchema,
  requestId: Sha256Schema,
  claimHash: Sha256Schema,
  recordedAt: UtcInstantSchema,
  outcome: Schema.Struct({
    status: Schema.Literal('NOT_DISPATCHED'),
    reason: Schema.Literals(['ORIGINAL_EXPIRY', 'ADMISSION_EXPIRY']),
    deadlineAt: UtcInstantSchema,
    checkedAt: UtcInstantSchema,
  }),
})
const TerminalMaterial = Schema.Union([RetainedTerminalMaterial, UndispatchedTerminalMaterial])
export const StagedTerminalReceiptSchema = Schema.Union([
  Schema.Struct({ ...RetainedTerminalMaterial.fields, terminalHash: Sha256Schema }),
  Schema.Struct({ ...UndispatchedTerminalMaterial.fields, terminalHash: Sha256Schema }),
])
export type StagedTerminalReceipt = typeof StagedTerminalReceiptSchema.Type
export const BaseStartSkipReasonSchema = Schema.Literals([
  'INSUFFICIENT_BARS',
  'NO_ELIGIBLE_BASE',
  'END_REFUSED',
  'NO_BASE',
  'CHART_FAILED',
  'SOURCE_INFEASIBLE',
])
const SkipMaterial = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.staged-skip-receipt.v1'),
  stage: Schema.Literal('BASE_START'),
  requestId: Sha256Schema,
  predecessorHash: Schema.NullOr(Sha256Schema),
  reason: BaseStartSkipReasonSchema,
  recordedAt: UtcInstantSchema,
})
export const StagedSkipReceiptSchema = Schema.Struct({ ...SkipMaterial.fields, skipHash: Sha256Schema })
export const StagedCheckpointSchema = Schema.Struct({
  claims: Schema.Array(StagedDispatchClaimSchema).check(Schema.isMaxLength(2)),
  terminals: Schema.Array(StagedTerminalReceiptSchema).check(Schema.isMaxLength(2)),
  skips: Schema.Array(StagedSkipReceiptSchema).check(Schema.isMaxLength(1)),
})
export type StagedCheckpoint = typeof StagedCheckpointSchema.Type
export const BaseStartEvidenceSchema = Schema.Union([
  Schema.Struct({ status: Schema.Literal('NOT_REQUESTED'), skip: StagedSkipReceiptSchema }),
  Schema.Struct({ status: Schema.Literal('RECEIVED'), inference: ChartStageInferenceSchema }),
  Schema.Struct({ status: Schema.Literal('FAILED'), failure: VisualStageFailureSchema }),
])
export type BaseStartEvidence = typeof BaseStartEvidenceSchema.Type

export const makeStagedDispatchClaim = (input: typeof ClaimMaterial.Type) =>
  Result.gen(function* () {
    const value = yield* Schema.decodeUnknownResult(ClaimMaterial, strictParseOptions)(input)
    return { ...value, claimHash: yield* canonicalHashV1Result(value) }
  })

const decodeTerminalReceipt = (input: typeof TerminalMaterial.Type) =>
  Result.gen(function* () {
    const value = yield* Schema.decodeUnknownResult(TerminalMaterial, strictParseOptions)(input)
    return { ...value, terminalHash: yield* canonicalHashV1Result(value) }
  })

type TerminalReceiptFailure = Result.Result.Failure<ReturnType<typeof decodeTerminalReceipt>>
export function makeStagedTerminalReceipt(
  input: typeof RetainedTerminalMaterial.Type,
): Result.Result<
  Extract<StagedTerminalReceipt, { readonly schemaVersion: 'bayn.staged-terminal-receipt.v1' }>,
  TerminalReceiptFailure
>
export function makeStagedTerminalReceipt(
  input: typeof UndispatchedTerminalMaterial.Type,
): Result.Result<
  Extract<StagedTerminalReceipt, { readonly schemaVersion: 'bayn.staged-terminal-receipt.v2' }>,
  TerminalReceiptFailure
>
export function makeStagedTerminalReceipt(input: typeof TerminalMaterial.Type) {
  return decodeTerminalReceipt(input)
}

export const makeStagedSkipReceipt = (input: typeof SkipMaterial.Type) =>
  Result.gen(function* () {
    const value = yield* Schema.decodeUnknownResult(SkipMaterial, strictParseOptions)(input)
    return { ...value, skipHash: yield* canonicalHashV1Result(value) }
  })

export const stageResponseIdentity = (inference: typeof ChartStageInferenceSchema.Type) => ({
  requestHash: inference.requestHash,
  responseHash: inference.responseHash,
  response: inference.response,
})
