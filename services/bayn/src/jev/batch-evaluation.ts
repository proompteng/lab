import { Clock, Context, Data, Effect, Exit } from 'effect'

import type { OperationalError } from '../errors'
import { freezeEvidence, isFrozenEvidence } from '../immutable-evidence'
import { createInternalSlot } from '../internal-brand'
import {
  JevCandidatePlanStatus,
  isVerifiedJevBatchPlan,
  JevCandidateResultStatus,
  makeJevBatchResult,
  preserveVerifiedJevBatchResult,
  type JevBatchPlan,
  type JevBatchResult,
} from './batch'
import { JevEvaluationStore, isJevDispatch, type JevDispatch, type JevEvaluationRecord } from './evaluation'
import { evaluateClaimedEntryInferences, type EntryInferenceEvaluationOptions } from './entry-inference-batch'

export type JevBatchAdmissionKind = 'DeferredToDurableWorker' | 'ClaimedForLocalEvaluation' | 'AlreadyCompleted'
import { JevOutcome, makeJevEvaluationReceipt } from './evidence'
import { JevResolutionStatus, makeJevResolution } from './resolution'
import { JevEvidenceError } from './evidence'
import { utcInstantFromEpochMillis } from '../time'
import type { MarketSnapshotReference } from '../market-data/intraday/model'
import { isPreparedJevBatch, type PreparedJevBatch } from './trading-signals'
import type { AnySetupDefinition, CompiledServingPolicy } from './setups/types'

export interface JevBatchEvidence {
  readonly plan: JevBatchPlan
  readonly result: JevBatchResult | null
}

const batchPreparationSlot = createInternalSlot<PreparedJevBatch>('bayn.jev.batchPreparation')

export const retainJevBatchPreparation = (evidence: JevBatchEvidence, prepared: PreparedJevBatch) => {
  if (!isPreparedJevBatch(prepared) || evidence.plan.batchId !== prepared.plan.batchId) return evidence
  if (batchPreparationSlot.get(evidence) === prepared) return evidence
  const target = Object.isExtensible(evidence) ? evidence : { ...evidence }
  batchPreparationSlot.attach(target, prepared)
  return target === evidence ? evidence : Object.freeze(target)
}

export const retainedJevBatchPreparation = (evidence: JevBatchEvidence) => batchPreparationSlot.get(evidence)

const ClaimedJevSourceTypeId: unique symbol = Symbol('ClaimedJevSource')
export type ClaimedJevSource = { readonly [ClaimedJevSourceTypeId]: true }

export interface ClaimedJevSourcePins {
  readonly planTupleVersion: string
  readonly observationTupleVersion: string
  readonly observationBindingsVerified: boolean
}

const claimedSourceSlot = createInternalSlot<{
  readonly plan: JevBatchPlan
  readonly seal: string
  readonly pins?: ClaimedJevSourcePins
}>('bayn.jev.claimedSource')
const verifiedCompletionSlot = createInternalSlot<JevBatchPlan>('bayn.jev.verifiedCompletion')

export const makeClaimedJevSource = (
  plan: JevBatchPlan,
  seal: string,
  pins?: ClaimedJevSourcePins,
): ClaimedJevSource => {
  const source: ClaimedJevSource = { [ClaimedJevSourceTypeId]: true }
  claimedSourceSlot.attach(source, {
    plan: freezeEvidence(plan),
    seal,
    ...(pins === undefined ? {} : { pins: Object.freeze({ ...pins }) }),
  })
  return Object.freeze(source)
}

export const readClaimedJevSource = (input: unknown) => claimedSourceSlot.get(input)

export const isVerifiedJevCompletion = (plan: JevBatchPlan, result: JevBatchResult) =>
  isFrozenEvidence(result) && verifiedCompletionSlot.get(result) === plan

const attachVerifiedJevCompletion = (plan: JevBatchPlan, result: JevBatchResult): JevBatchResult => {
  if (Object.isExtensible(result)) {
    verifiedCompletionSlot.attach(result, plan)
    return freezeEvidence(result)
  }
  const copy = { ...result }
  verifiedCompletionSlot.attach(copy, plan)
  preserveVerifiedJevBatchResult(plan, result, copy)
  return freezeEvidence(copy)
}

export interface JevBatchAdmission extends JevBatchEvidence {
  /** Null means admitted for durable inference; an empty array retains claimed-work recovery. */
  readonly dispatches: readonly JevDispatch[] | null
  readonly admissionKind?: JevBatchAdmissionKind
}

export type JevBatchAdmissionDisposition =
  | {
      readonly kind: 'AlreadyCompleted'
      readonly plan: JevBatchPlan
      readonly result: JevBatchResult
    }
  | {
      readonly kind: 'DeferredToDurableWorker'
      readonly plan: JevBatchPlan
    }
  | {
      readonly kind: 'ClaimedForLocalEvaluation'
      readonly plan: JevBatchPlan
      readonly dispatches: readonly JevDispatch[]
      readonly requiresFinishRecovery: boolean
    }

export const classifyJevBatchAdmission = (saved: JevBatchAdmission): JevBatchAdmissionDisposition => {
  if (saved.result !== null) {
    return { kind: 'AlreadyCompleted', plan: saved.plan, result: saved.result }
  }
  if (saved.dispatches === null) {
    return { kind: 'DeferredToDurableWorker', plan: saved.plan }
  }
  const requestedCount = saved.plan.candidates.filter(
    (candidate) => candidate.status === JevCandidatePlanStatus.Requested,
  ).length
  return {
    kind: 'ClaimedForLocalEvaluation',
    plan: saved.plan,
    dispatches: saved.dispatches,
    requiresFinishRecovery: saved.dispatches.length !== requestedCount,
  }
}

export type JevBatchEvaluationOptions = EntryInferenceEvaluationOptions & {
  readonly servingPolicy?: CompiledServingPolicy<AnySetupDefinition>
}

export type JevBatchAdmissionOptions = JevBatchEvaluationOptions &
  (
    | { readonly deferProviderDispatch: true; readonly sourceReference: MarketSnapshotReference }
    | { readonly deferProviderDispatch?: never }
  )

export class JevBatchExpired extends Data.TaggedError('JevBatchExpired')<{
  readonly batchId: string
  readonly cycleId: string
  readonly observedAt: string
  readonly expiresAt: string
  readonly checkedAt: string
}> {}

export interface JevBatchStorePolicyOptions {
  readonly servingPolicy?: CompiledServingPolicy<AnySetupDefinition>
}

export class JevBatchStore extends Context.Service<
  JevBatchStore,
  {
    readonly read: (
      batchId: string,
      options?: JevBatchStorePolicyOptions,
    ) => Effect.Effect<JevBatchEvidence | null, OperationalError>
    readonly pending: (
      cycleId: string,
      authorityGenerationHash?: string,
    ) => Effect.Effect<readonly string[], OperationalError>
    readonly begin: (
      batch: PreparedJevBatch,
      options?: JevBatchAdmissionOptions,
    ) => Effect.Effect<JevBatchAdmission, OperationalError | JevBatchExpired>
    readonly finish: (
      batchId: string,
      options?: JevBatchStorePolicyOptions,
    ) => Effect.Effect<JevBatchEvidence, OperationalError>
    readonly complete: (
      plan: JevBatchPlan,
      observation: unknown,
      result: JevBatchResult,
      options?: JevBatchStorePolicyOptions,
    ) => Effect.Effect<JevBatchEvidence, OperationalError>
  }
>()('@proompteng/bayn/JevBatchStore') {}

export const evaluateJevBatch = (batch: PreparedJevBatch, options: JevBatchEvaluationOptions = {}) =>
  Effect.gen(function* () {
    const store = yield* JevBatchStore
    const saved = yield* store.begin(batch, options)
    const disposition = classifyJevBatchAdmission(saved)
    if (disposition.kind === 'AlreadyCompleted') return { plan: disposition.plan, result: disposition.result }
    return yield* evaluateAdmittedJevBatch(saved, batch, options)
  })

/** The same admitted cohort is used by local replay and the provider-only durable worker. */
export const evaluateAdmittedJevBatch = (
  saved: JevBatchAdmission,
  source: PreparedJevBatch | ClaimedJevSource,
  options: JevBatchEvaluationOptions = {},
) =>
  Effect.gen(function* () {
    const store = yield* JevBatchStore
    const disposition = classifyJevBatchAdmission(saved)
    switch (disposition.kind) {
      case 'AlreadyCompleted':
        return { plan: disposition.plan, result: disposition.result }
      case 'DeferredToDurableWorker':
        return { plan: disposition.plan, result: null }
      case 'ClaimedForLocalEvaluation':
        break
    }
    const { plan, requiresFinishRecovery } = disposition
    const dispatches = [...disposition.dispatches]
    const effectivePolicy = options.servingPolicy ?? dispatches[0]?.servingPolicy
    const policyOptions: JevBatchStorePolicyOptions | undefined =
      effectivePolicy === undefined ? undefined : { servingPolicy: effectivePolicy }
    if (requiresFinishRecovery) return yield* store.finish(plan.batchId, policyOptions)
    // The chart cannot reconstruct cross-symbol or full-session facts. Bind every dispatch
    // to the original verified cohort before releasing any provider request.
    // The local control journal reconstructs a new, independently sealed copy.
    const local = isPreparedJevBatch(source)
    const claimed = local ? undefined : readClaimedJevSource(source)
    if (
      !isVerifiedJevBatchPlan(plan, effectivePolicy) ||
      (local
        ? source.plan.batchId !== plan.batchId
        : claimed?.plan !== plan || claimed.pins?.observationBindingsVerified !== true)
    )
      return yield* new JevEvidenceError({ message: 'Jev batch differs from its admitted observation' })
    const expected = new Set(
      plan.candidates.flatMap((entry) => (entry.status === JevCandidatePlanStatus.Requested ? [entry.request] : [])),
    )
    if (
      dispatches.some(
        (dispatch) =>
          !isJevDispatch(dispatch) ||
          !expected.delete(dispatch.request) ||
          dispatch.servingPolicy?.policyVersionHash !== effectivePolicy?.policyVersionHash,
      ) ||
      expected.size !== 0
    ) {
      return yield* new JevEvidenceError({ message: 'Jev dispatches do not match the admitted requests' })
    }
    const observation = local ? source.source.payload : source
    const completions = yield* evaluateClaimedEntryInferences(dispatches, options).pipe(
      Effect.catchTag('EntryInferenceError', () => Effect.succeed(null)),
    )
    if (completions === null) return yield* store.finish(plan.batchId, policyOptions)
    const byRequest = new Map(completions.map((completion) => [completion.handoff.requestId, completion]))
    const dispatchByRequest = new Map(dispatches.map((item) => [item.request.requestId, item]))
    const records: JevEvaluationRecord[] = []
    return yield* Effect.gen(function* () {
      const candidates: JevBatchResult['candidates'][number][] = []
      for (const candidate of plan.candidates) {
        if (candidate.status === JevCandidatePlanStatus.Excluded) {
          candidates.push({ symbol: candidate.symbol, status: JevCandidateResultStatus.Excluded })
          continue
        }
        const request = candidate.request
        const completion = byRequest.get(request.requestId)
        const dispatch = dispatchByRequest.get(request.requestId)
        if (completion === undefined || dispatch === undefined)
          return yield* new JevEvidenceError({ message: 'Completed evaluations do not cover the admitted batch' })
        const receipt = yield* Effect.fromResult(
          makeJevEvaluationReceipt(
            request,
            {
              schemaVersion: 'bayn.jev-evaluation-receipt.v3',
              requestId: request.requestId,
              startedAt: dispatch.claimedAt,
              completedAt: completion.completedAt,
              outcome: { status: JevOutcome.Completed, completion },
            },
            effectivePolicy,
          ),
        )
        const resolution = yield* Effect.fromResult(
          makeJevResolution(request, receipt, {
            schemaVersion: 'bayn.jev-evaluation-resolution.v1',
            requestId: request.requestId,
            status: JevResolutionStatus.Recorded,
            receiptHash: receipt.receiptHash,
          }),
        )
        records.push({ request, receipt })
        candidates.push({
          symbol: candidate.symbol,
          status: JevCandidateResultStatus.Resolved,
          requestId: request.requestId,
          receipt,
          resolution,
        })
      }
      const result = yield* Effect.fromResult(
        makeJevBatchResult(
          plan,
          {
            schemaVersion: 'bayn.jev-batch-result.v1',
            batchId: plan.batchId,
            completedAt: utcInstantFromEpochMillis(yield* Clock.currentTimeMillis),
            candidates,
          },
          effectivePolicy,
        ),
      )
      const verifiedResult = claimed !== undefined ? attachVerifiedJevCompletion(plan, result) : result
      const completed = yield* store.complete(plan, observation, verifiedResult, policyOptions)
      return completed
    }).pipe(
      Effect.onExit((exit) =>
        Exit.isFailure(exit) && records.length > 0
          ? Effect.flatMap(JevEvaluationStore, (evaluations) => evaluations.recordAll(records)).pipe(Effect.asVoid)
          : Effect.void,
      ),
    )
  })

export const recoverPendingJevBatches = (cycleId: string, authorityGenerationHash: string) =>
  Effect.gen(function* () {
    const store = yield* JevBatchStore
    const pending = yield* store.pending(cycleId, authorityGenerationHash)
    const recovered = yield* Effect.forEach(pending, (batchId) => store.finish(batchId))
    return recovered.filter((batch) => batch.result === null).map((batch) => batch.plan)
  })
