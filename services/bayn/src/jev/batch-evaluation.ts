import { Clock, Context, Data, Effect, Exit } from 'effect'

import type { OperationalError } from '../errors'
import { readBaynFeatureFlagsSnapshot } from '../feature-flags/service'
import { freezeEvidence, isFrozenEvidence } from '../immutable-evidence'
import { createInternalSlot } from '../internal-brand'
import {
  JevCandidatePlanStatus,
  JevCandidateResultStatus,
  makeJevBatchResult,
  preserveVerifiedJevBatchResult,
  type JevBatchPlan,
  type JevBatchResult,
} from './batch'
import { JevEvaluationStore, type JevDispatch, type JevEvaluationRecord } from './evaluation'
import { evaluateClaimedEntryInferences, type EntryInferenceEvaluationOptions } from './entry-inference-batch'

export type JevBatchAdmissionKind = 'DeferredToDurableWorker' | 'ClaimedForLocalEvaluation' | 'AlreadyCompleted'
import { JevOutcome, makeJevEvaluationReceipt } from './evidence'
import { JevResolutionStatus, makeJevResolution } from './resolution'
import { JevEvidenceError } from './evidence'
import { utcInstantFromEpochMillis } from '../time'
import type { MarketSnapshotReference } from '../market-data/intraday/model'
import { isPreparedJevBatch, type PreparedJevBatch } from './trading-signals'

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

export type JevBatchEvaluationOptions = EntryInferenceEvaluationOptions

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

export class JevBatchStore extends Context.Service<
  JevBatchStore,
  {
    readonly read: (batchId: string) => Effect.Effect<JevBatchEvidence | null, OperationalError>
    readonly pending: (
      cycleId: string,
      authorityGenerationHash?: string,
    ) => Effect.Effect<readonly string[], OperationalError>
    readonly begin: (
      batch: PreparedJevBatch,
      options?: JevBatchAdmissionOptions,
    ) => Effect.Effect<JevBatchAdmission, OperationalError | JevBatchExpired>
    readonly finish: (batchId: string) => Effect.Effect<JevBatchEvidence, OperationalError>
    readonly complete: (
      plan: JevBatchPlan,
      observation: unknown,
      result: JevBatchResult,
    ) => Effect.Effect<JevBatchEvidence, OperationalError>
  }
>()('@proompteng/bayn/JevBatchStore') {}

export const evaluateJevBatch = (batch: PreparedJevBatch, options: JevBatchEvaluationOptions = {}) =>
  Effect.gen(function* () {
    const featureFlags = options.featureFlags ?? (yield* readBaynFeatureFlagsSnapshot)
    const effectiveOptions: JevBatchEvaluationOptions = { ...options, featureFlags }
    const store = yield* JevBatchStore
    const saved = yield* store.begin(batch, effectiveOptions)
    const disposition = classifyJevBatchAdmission(saved)
    if (disposition.kind === 'AlreadyCompleted') return { plan: disposition.plan, result: disposition.result }
    return yield* evaluateAdmittedJevBatch(saved, batch.source.payload, effectiveOptions)
  })

/** The same admitted cohort is used by local replay and the provider-only durable worker. */
export const evaluateAdmittedJevBatch = (
  saved: JevBatchAdmission,
  observation: unknown,
  options: JevBatchEvaluationOptions = {},
) =>
  Effect.gen(function* () {
    const featureFlags = options.featureFlags ?? (yield* readBaynFeatureFlagsSnapshot)
    const effectiveOptions: JevBatchEvaluationOptions = { ...options, featureFlags }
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
    const { dispatches, requiresFinishRecovery } = disposition
    if (requiresFinishRecovery) return yield* store.finish(saved.plan.batchId)
    const completions = yield* evaluateClaimedEntryInferences(dispatches, effectiveOptions).pipe(
      Effect.catchTag('EntryInferenceError', () => Effect.succeed(null)),
    )
    if (completions === null) return yield* store.finish(saved.plan.batchId)
    const byRequest = new Map(completions.map((completion) => [completion.handoff.requestId, completion]))
    const dispatchByRequest = new Map(dispatches.map((item) => [item.request.requestId, item]))
    const records: JevEvaluationRecord[] = []
    return yield* Effect.gen(function* () {
      const candidates: JevBatchResult['candidates'][number][] = []
      for (const candidate of saved.plan.candidates) {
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
          makeJevEvaluationReceipt(request, {
            schemaVersion: 'bayn.jev-evaluation-receipt.v3',
            requestId: request.requestId,
            startedAt: dispatch.claimedAt,
            completedAt: completion.completedAt,
            outcome: { status: JevOutcome.Completed, completion },
          }),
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
        makeJevBatchResult(saved.plan, {
          schemaVersion: 'bayn.jev-batch-result.v1',
          batchId: saved.plan.batchId,
          completedAt: utcInstantFromEpochMillis(yield* Clock.currentTimeMillis),
          candidates,
        }),
      )
      const verifiedResult =
        readClaimedJevSource(observation)?.plan === saved.plan
          ? attachVerifiedJevCompletion(saved.plan, result)
          : result
      const completed = yield* store.complete(saved.plan, observation, verifiedResult)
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
