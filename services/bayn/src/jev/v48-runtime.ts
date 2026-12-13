import { Clock, Effect, Option, Schema } from 'effect'

import { makeV48ShadowStore } from '../db/v48-shadow-postgres'
import { canonicalJsonEqualV1 } from '../hash'
import { strictParseOptions } from '../schemas'
import { planIntradayEntries } from '../strategy/deterministic-intraday-core'
import { currentUtcInstant } from '../time'
import type { JevInference } from './client'
import { JevInferenceSchema, type JevContractError } from './contract'
import { makeJevDefinition } from './decision'
import { v48DeterministicCoreProtocolDocument } from './protocol'
import { decodeV48Cut, type PreparedV48Cut } from './v48-cut'
import {
  completeV48Decision,
  v48Budget,
  v48InferenceInWindow,
  v48Rotation,
  V48OpenSchema,
  V48OutcomeSchema,
  type V48Outcome,
} from './v48-decision'
import { v48Failure } from './v48-source'
import {
  V48AcknowledgmentSchema,
  v48Acknowledged,
  v48ActiveAcknowledgment,
  type V48Acknowledgment,
  type V48StreamChange,
} from './v48-streams'

/** A shadow feed can attest a subscription or a next-open print, never submit a broker mutation. */
export interface V48ShadowFeed {
  readonly change: (change: V48StreamChange) => Effect.Effect<unknown, JevContractError>
  readonly readOpen: (symbols: readonly string[]) => Effect.Effect<unknown, JevContractError>
}

const beforeDeadline = (deadline: number, operation: Effect.Effect<unknown, JevContractError>) =>
  Effect.gen(function* () {
    const remaining = deadline - (yield* Clock.currentTimeMillis)
    if (remaining <= 0) return null
    return Option.getOrNull(yield* operation.pipe(Effect.timeoutOption(remaining)))
  })

export const runPreparedV48Cut = <E>(
  prepared: PreparedV48Cut,
  feed: V48ShadowFeed,
  recordInference: (cutHash: string, inference: JevInference) => Effect.Effect<void, E>,
) =>
  Effect.gen(function* () {
    const dispatchAt = yield* currentUtcInstant
    if (Date.parse(dispatchAt) < Date.parse(prepared.document.preparedAt))
      return yield* v48Failure('Noncausal v48 dispatch clock')
    const budgetMs = v48Budget(prepared, dispatchAt)
    const proposal =
      prepared.entries === null || budgetMs <= 0 ? null : yield* planIntradayEntries({ ...prepared.entries, budgetMs })
    const evaluatedAt = yield* currentUtcInstant
    if (Date.parse(evaluatedAt) < Date.parse(dispatchAt)) return yield* v48Failure('Noncausal v48 assessment clock')
    const assessment = proposal?.assessment
    if (assessment?.inference != null) {
      const inference = yield* Schema.decodeUnknownEffect(JevInferenceSchema, strictParseOptions)(assessment.inference)
      if (!v48InferenceInWindow(prepared, dispatchAt, evaluatedAt, inference))
        return yield* v48Failure('Inference outside the v48 dispatch window')
      yield* recordInference(prepared.cutHash, inference)
    }
    const assessedAt = yield* currentUtcInstant
    if (Date.parse(assessedAt) < Date.parse(evaluatedAt)) return yield* v48Failure('Noncausal v48 assessment clock')
    const jev =
      assessment == null
        ? null
        : assessment.inference === null
          ? { inference: null, unavailable: assessment.unavailable, status: assessment.status }
          : { inference: assessment.inference, unavailable: null }
    const deadline = Date.parse(prepared.document.deadline)
    const acknowledgments: V48Acknowledgment[] = []
    const changes = v48Rotation(prepared, proposal)
    let previous = v48ActiveAcknowledgment(prepared.document.cut.subscriptions[prepared.document.cut.decisionMinute])
    let ready = Date.parse(assessedAt)
    let confirmed = 0
    for (const change of changes) {
      const raw = yield* beforeDeadline(
        deadline,
        Effect.suspend(() => feed.change(change)),
      )
      if (raw === null) break
      const ack = yield* Schema.decodeUnknownEffect(V48AcknowledgmentSchema, strictParseOptions)(raw)
      const now = yield* Clock.currentTimeMillis
      if (now < ready) return yield* v48Failure('Noncausal v48 acknowledgment clock')
      if (Date.parse(ack.requestedAt) > now || Date.parse(ack.acknowledgedAt) > now)
        return yield* v48Failure('Future subscription acknowledgment')
      acknowledgments.push(ack)
      if (previous === null || !v48Acknowledged(change, ack, ready, deadline, previous)) break
      previous = ack
      ready = Date.parse(ack.acknowledgedAt)
      confirmed++
    }
    let open: V48Outcome['open'] = null
    if (proposal !== null && proposal.entries.length > 0 && confirmed === changes.length) {
      const symbols = [
        ...new Set(
          proposal.entries.flatMap(({ decision, qqqWeightBps }) =>
            qqqWeightBps === 0 ? [decision.candidate.symbol] : [decision.candidate.symbol, 'QQQ'],
          ),
        ),
      ]
      const raw = yield* beforeDeadline(
        deadline,
        Effect.suspend(() => feed.readOpen(symbols)),
      )
      if (raw !== null) open = yield* Schema.decodeUnknownEffect(V48OpenSchema, strictParseOptions)(raw)
    }
    const outcome = yield* Schema.decodeUnknownEffect(
      V48OutcomeSchema,
      strictParseOptions,
    )({
      dispatchAt,
      assessedAt,
      jev,
      acknowledgments,
      open,
      finishedAt: yield* currentUtcInstant,
    })
    return yield* Effect.fromResult(completeV48Decision(prepared, outcome, proposal))
  })

/** Explicit composition, outside the incumbent cycle, mutation fence and inference journals. */
export const makeV48ShadowRuntime = Effect.gen(function* () {
  const store = yield* makeV48ShadowStore
  const definition = makeJevDefinition(v48DeterministicCoreProtocolDocument)
  const replay = (date: string, minute: number) =>
    Effect.gen(function* () {
      const market = yield* store.read(date, minute)
      return yield* Effect.fromResult(definition.decide({ market }))
    })
  const run = (input: unknown, feed: V48ShadowFeed) =>
    Effect.gen(function* () {
      const cut = yield* Effect.fromResult(decodeV48Cut(input))
      const { date, regularOpenAt } = cut.source.calendar
      const history = yield* store.prior(date, regularOpenAt)
      const replacements = cut.book.held.length === 0 ? [] : yield* store.replacements(date)
      const prepared = yield* Effect.fromResult(
        definition.prepare(cut, history, replacements, yield* currentUtcInstant),
      )
      if (!(yield* store.reserve(prepared))) {
        const market = yield* store.read(date, cut.decisionMinute)
        const existing = yield* Schema.decodeUnknownEffect(Schema.Struct({ cut: Schema.Unknown }))(market.document)
        if (!canonicalJsonEqualV1(existing.cut, cut)) return yield* v48Failure('Conflicting v48 cut')
        return {
          replayed: true,
          decision: yield* Effect.fromResult(definition.decide({ market })),
          decisionHash: market.decisionHash,
        }
      }
      const result = yield* runPreparedV48Cut(prepared, feed, store.recordInference)
      yield* store.complete(prepared, result)
      return { replayed: false, ...result }
    })
  return { definition, run, replay, settle: store.settle }
})
