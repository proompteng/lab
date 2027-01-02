import { Clock, Context, Effect, Result } from 'effect'

import type { OperationalError } from '../errors'
import { createInternalFlag } from '../internal-brand'
import { parseUtcMillis, utcInstantFromEpochMillis } from '../time'
import { isPaperXenonV60OrNewerProtocol } from './xenon-rolling-flags'
import { prepareClaimedEntry } from './entry-inference'
import { matchesEntryObservation, prepareEntryInferenceInput } from './entry-inference-input'
import {
  decodeJevEvaluationRequest,
  isPreparedJevEvaluationRequestObject,
  JevEvidenceError,
  type JevEvaluationReceipt,
  type JevEvaluationRequest,
} from './evidence'
import { usesXenonJevSystemOneFilter } from './protocol-features'
import { type JevEvaluationEvidence, type JevResolution } from './resolution'
import type { AnySetupDefinition, CompiledServingPolicy } from './setups/types'
import { classifyV60EntrySemantics } from './v60-xenon-evidence'

export type JevEvaluationRecord = { readonly request: JevEvaluationRequest; readonly receipt: JevEvaluationReceipt }

export class JevEvaluationStore extends Context.Service<
  JevEvaluationStore,
  {
    readonly read: (requestId: string) => Effect.Effect<JevEvaluationEvidence | null, OperationalError>
    readonly recordAll: (
      entries: readonly JevEvaluationRecord[],
    ) => Effect.Effect<ReadonlyMap<string, JevResolution>, OperationalError>
    readonly abandon: (
      request: JevEvaluationRequest,
      abandonedAt: string,
    ) => Effect.Effect<JevResolution, OperationalError>
  }
>()('@proompteng/bayn/JevEvaluationStore') {}

const dispatchFlag = createInternalFlag('bayn.jev.dispatch')

export const makeJevDispatch = (input: {
  readonly request: JevEvaluationRequest
  readonly claimedAt: string
  readonly servingPolicy?: CompiledServingPolicy<AnySetupDefinition>
}) =>
  Result.gen(function* () {
    const { claimedAt, servingPolicy } = input
    const request =
      isPaperXenonV60OrNewerProtocol(input.request.request.protocol) &&
      !isPreparedJevEvaluationRequestObject(input.request, servingPolicy)
        ? yield* decodeJevEvaluationRequest(input.request, servingPolicy)
        : input.request
    const entry = yield* prepareClaimedEntry({
      requestId: request.requestId,
      input: request.request,
      observedAt: request.observedAt,
      expiresAt: request.expiresAt,
      claimedAt,
      ...(servingPolicy === undefined ? {} : { servingPolicy }),
    })
    const visualClaim = entry.visualClaim === null ? null : Object.freeze(entry.visualClaim)
    // Only the single-use dispatch can release the detached request and its verified chart.
    const prepared = {
      ...entry,
      claim: { ...entry.claim, input: entry.prepared.input },
      request: request.request === entry.prepared.input ? request : { ...request, request: entry.prepared.input },
    }
    let consumed = false
    const dispatch = {
      request,
      claimedAt,
      visualClaim,
      ...(servingPolicy === undefined ? {} : { servingPolicy }),
      consume: Effect.suspend(() => {
        if (consumed)
          return Effect.fail(
            new JevEvidenceError({ message: 'An admitted provider dispatch cannot be consumed twice' }),
          )
        consumed = true
        return Effect.succeed(prepared)
      }),
    }
    dispatchFlag.mark(dispatch)
    return Object.freeze(dispatch)
  })

/**
 * Validate a deferred Xenon System One admission claim without rendering the
 * candidate chart PNG or constructing a throwaway provider request (the durable
 * worker builds those on claim and `visualClaim` is always `null` for Xenon).
 */
export const verifyDeferredXenonDispatch = (input: {
  readonly request: JevEvaluationRequest
  readonly claimedAt: string
  readonly servingPolicy?: CompiledServingPolicy<AnySetupDefinition>
}) =>
  Result.gen(function* () {
    const { claimedAt, servingPolicy } = input
    const request =
      isPaperXenonV60OrNewerProtocol(input.request.request.protocol) &&
      !isPreparedJevEvaluationRequestObject(input.request, servingPolicy)
        ? yield* decodeJevEvaluationRequest(input.request, servingPolicy)
        : input.request
    const prepared = yield* prepareEntryInferenceInput(
      request.request,
      servingPolicy === undefined ? undefined : { servingPolicy },
    )
    if (!usesXenonJevSystemOneFilter(prepared.input.protocol)) {
      return yield* Result.fail(
        new JevEvidenceError({ message: 'Deferred Xenon dispatch requires a Xenon System One protocol' }),
      )
    }
    const observed = parseUtcMillis(request.observedAt)
    const expires = parseUtcMillis(request.expiresAt)
    const started = parseUtcMillis(claimedAt)
    const windowEnd = parseUtcMillis(prepared.input.chartSource.windowEndAt)
    if (
      observed === undefined ||
      expires === undefined ||
      started === undefined ||
      windowEnd === undefined ||
      ![observed, expires, started, windowEnd].every(Number.isSafeInteger) ||
      !matchesEntryObservation(prepared.input, request.observedAt) ||
      started < observed ||
      started >= expires ||
      windowEnd > observed ||
      expires - observed !== prepared.input.protocol.inferenceValidityMs
    ) {
      return yield* Result.fail(
        new JevEvidenceError({ message: 'Entry inference claim is outside its original evidence window' }),
      )
    }
    if (
      prepared.input.numericalState['setupCandidate'] === undefined &&
      isPaperXenonV60OrNewerProtocol(prepared.input.protocol) &&
      classifyV60EntrySemantics(prepared.input) !== 'active'
    ) {
      return yield* Result.fail(
        new JevEvidenceError({ message: 'Live V60 entry inference requires active V60 entry economics semantics' }),
      )
    }
    return {
      requestId: request.requestId,
      claimedAt,
      visualClaim: null,
    } as const
  })

export const isJevDispatch = (value: unknown): value is JevDispatch => dispatchFlag.has(value)

export type JevDispatch = Result.Result.Success<ReturnType<typeof makeJevDispatch>>

export const recoverExpiredJevEvaluation = (input: unknown) =>
  Effect.gen(function* () {
    const request = yield* Effect.fromResult(decodeJevEvaluationRequest(input))
    const now = yield* Clock.currentTimeMillis
    const expiresAtMs = parseUtcMillis(request.expiresAt)
    if (expiresAtMs === undefined || now < expiresAtMs)
      return yield* new JevEvidenceError({ message: 'An unexpired Jev evaluation cannot be abandoned' })
    const store = yield* JevEvaluationStore
    const resolution = yield* store.abandon(request, utcInstantFromEpochMillis(now))
    return { request, resolution }
  })
