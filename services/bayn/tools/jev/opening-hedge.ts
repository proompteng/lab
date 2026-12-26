import { json } from 'node:stream/consumers'
import { Result, Schema } from 'effect'
import { canonicalHashV1Result } from '../../src/hash'
import { JevInferenceSchema } from '../../src/jev/contract'
import { entryCapacity } from '../../src/jev/entry-capacity'
import { reproduceJevCandidateObservation } from '../../src/jev/observation'
import { planObservedOpening } from '../../src/jev/observed-opening'
import { xenonV59RequestFromObservation } from '../../src/jev/trading-signals'
import { buildV59XenonJevRequestFromEntryInput } from '../../src/jev/v59-xenon-candidate-request'
import type { V59XenonJevRequest } from '../../src/jev/v59-xenon-jev-questions'
import { selectFundedXenonBasket } from '../../src/jev/xenon-basket'
import { intradayAgeNanos, millisecondsAsNanos } from '../../src/market-data/intraday/time'
import { Sha256Schema, strictParseOptions } from '../../src/schemas'

const decode = Schema.decodeUnknownSync(
  Schema.Struct({
    contentHash: Sha256Schema,
    payload: Schema.Unknown,
    inferences: Schema.optionalKey(Schema.Array(JevInferenceSchema)),
  }),
  strictParseOptions,
)

export const prepareOpeningHedge = (input: unknown) => {
  const { payload, contentHash, inferences = [] } = decode(input)
  const observation = Result.getOrThrow(reproduceJevCandidateObservation(payload))
  if (observation.contentHash !== contentHash) throw new Error('Observation hash mismatch')
  const { baseline, basket: plan, contexts, hedge, rejected } = Result.getOrThrow(planObservedOpening(observation))
  if (!baseline.some((o) => o.tag.startsWith('F1_'))) throw new Error('Expected an F1 opening or grace observation')
  const requests = contexts.map((ctx) => {
    const prepared = Result.getOrThrow(xenonV59RequestFromObservation(observation, ctx))
    const { jevRequest, jevRequestHash } = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(prepared.input))
    return { symbol: ctx.order.symbol, requestHash: jevRequestHash, request: jevRequest as V59XenonJevRequest }
  })
  return {
    observation,
    capacity: entryCapacity(observation),
    plan,
    requests,
    inferences,
    report: {
      contentHash,
      observedAt: observation.snapshot.manifest.observedAt,
      baseline: baseline.map(({ symbol, side, tag, notionalUsd }) => ({ symbol, side, tag, notionalUsd })),
      rejected,
      hedge,
      coverage: {
        baseline: baseline.some((o) => o.tag === 'F1_MEGA_HEDGE' && o.symbol === hedge),
        ranked: hedge !== null,
      },
    },
  }
}

export const replayOpeningHedge = (input: unknown) => {
  const { observation, capacity, plan, requests, inferences, report } = prepareOpeningHedge(input)
  const responses = new Map<string, { request: V59XenonJevRequest; rawResponse: unknown }>()
  for (const inf of inferences) {
    const match = requests.find((r) => r.requestHash === inf.requestHash)
    if (
      match === undefined ||
      responses.has(match.symbol) ||
      Result.getOrThrow(canonicalHashV1Result(inf.response)) !== inf.responseHash
    )
      throw new Error('Unexpected, duplicate or corrupt inference')
    if (
      intradayAgeNanos(inf.startedAt, report.observedAt) < 0n ||
      intradayAgeNanos(inf.completedAt, inf.startedAt) < 0n ||
      intradayAgeNanos(inf.completedAt, report.observedAt) >
        millisecondsAsNanos(observation.protocol.inferenceValidityMs)
    )
      throw new Error('Inference outside observation validity')
    responses.set(match.symbol, { request: match.request, rawResponse: inf.response })
  }
  const missing = requests.filter((r) => !responses.has(r.symbol)).map((r) => r.symbol)
  const decision =
    capacity === null || missing.length !== 0 || requests.length === 0
      ? null
      : Result.getOrThrow(selectFundedXenonBasket(observation, capacity, plan, (symbol) => responses.get(symbol)))
  const first = decision?.selected[0]
  return {
    ...report,
    requests: requests.map(({ symbol, requestHash }) => ({ symbol, requestHash })),
    missing,
    selected:
      first === undefined ? null : { symbol: first.symbol, maximumQuantityAtoms: first.exitPlan.maximumQuantityAtoms },
    rejections:
      decision === null
        ? null
        : Object.fromEntries(
            Object.entries(decision.entryPlanRejections).filter(([symbol]) => !Object.hasOwn(report.rejected, symbol)),
          ),
    realizedCostUsd: null,
  }
}

if (import.meta.main) console.log(JSON.stringify(replayOpeningHedge(await json(process.stdin))))
