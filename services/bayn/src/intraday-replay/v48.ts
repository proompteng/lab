import { Result, Schema } from 'effect'

import { canonicalJsonEqualV1 } from '../hash'
import { V48CutSchema, prepareV48Cut } from '../jev/v48-cut'
import { V48OutcomeSchema, reproduceV48Decision } from '../jev/v48-decision'
import { V48ReplacementSchema } from '../jev/v48-management'
import { v48Failure, type V48ShadowDay } from '../jev/v48-source'
import { UtcInstantSchema } from '../schemas'

export interface V48ReplayInput {
  readonly cutHash: string
  readonly document: unknown
  readonly decisionHash: string
  readonly decision: unknown
  readonly history: readonly V48ShadowDay[]
}

const recordedCut = Schema.Struct({
  cut: V48CutSchema,
  replacements: Schema.Array(V48ReplacementSchema),
  preparedAt: UtcInstantSchema,
})
const recordedDecision = Schema.Struct({ outcome: V48OutcomeSchema })

// Project only the raw inputs, then compare every field of both retained documents, including all derived fields.
export const replayV48ShadowDecision = (input: V48ReplayInput) =>
  Result.gen(function* () {
    const { cut, replacements, preparedAt } = yield* Schema.decodeUnknownResult(recordedCut)(input.document)
    const { outcome } = yield* Schema.decodeUnknownResult(recordedDecision)(input.decision)
    const prepared = yield* prepareV48Cut(cut, input.history, replacements, preparedAt)
    if (prepared.cutHash !== input.cutHash || !canonicalJsonEqualV1(input.document, prepared.document))
      return yield* Result.fail(v48Failure('The retained v48 cut does not reproduce'))
    const result = yield* reproduceV48Decision(prepared, outcome)
    if (result.decisionHash !== input.decisionHash || !canonicalJsonEqualV1(input.decision, result.decision))
      return yield* Result.fail(v48Failure('The retained v48 decision does not reproduce'))
    return result.decision
  }).pipe(Result.mapError((cause) => v48Failure('Invalid v48 shadow evidence', cause)))
