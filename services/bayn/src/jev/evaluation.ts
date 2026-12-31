import { Clock, Context, Effect, Result } from 'effect'

import type { OperationalError } from '../errors'
import { createInternalFlag } from '../internal-brand'
import { parseUtcMillis, utcInstantFromEpochMillis } from '../time'
import { isV60PaperXenonProtocol } from './xenon-rolling-flags'
import { prepareClaimedEntry } from './entry-inference'
import {
  decodeJevEvaluationRequest,
  JevEvidenceError,
  type JevEvaluationReceipt,
  type JevEvaluationRequest,
} from './evidence'
import { type JevEvaluationEvidence, type JevResolution } from './resolution'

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

export const makeJevDispatch = (input: { readonly request: JevEvaluationRequest; readonly claimedAt: string }) =>
  Result.gen(function* () {
    const { claimedAt } = input
    const request = isV60PaperXenonProtocol(input.request.request.protocol)
      ? yield* decodeJevEvaluationRequest(input.request)
      : input.request
    const entry = yield* prepareClaimedEntry({
      requestId: request.requestId,
      input: request.request,
      observedAt: request.observedAt,
      expiresAt: request.expiresAt,
      claimedAt,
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
