import { json } from 'node:stream/consumers'
import { Result, Schema } from 'effect'
import { canonicalHashV1Result } from '../../src/hash'
import { JevInferenceSchema } from '../../src/jev/contract'
import { entryCapacity } from '../../src/jev/entry-capacity'
import { reproduceJevCandidateObservation } from '../../src/jev/observation'
import { JevPurpose } from '../../src/jev/portfolio'
import { portfolioRiskClusterForSymbol } from '../../src/jev/portfolio-risk-allocator'
import { usesXenonJevSystemOneFilter } from '../../src/jev/protocol-features'
import { jevTradeAnchoredQuoteExclusion, xenonV59RequestFromObservation } from '../../src/jev/trading-signals'
import { tradeAnchoredEntryPolicyForProtocol } from '../../src/jev/v47-equity-policy'
import { buildV59XenonJevRequestFromEntryInput } from '../../src/jev/v59-xenon-candidate-request'
import type { V59XenonJevRequest } from '../../src/jev/v59-xenon-jev-questions'
import { fundV59Order, selectFundedXenonBasket } from '../../src/jev/xenon-basket'
import { evaluateXenonPlanWithFullBasket } from '../../src/jev/xenon-signals'
import { intradayAgeNanos, millisecondsAsNanos } from '../../src/market-data/intraday/time'
import { Sha256Schema, strictParseOptions } from '../../src/schemas'
import type { XenonPlannedEnterOrder } from '../../src/strategy/xenon-intraday-core/signals'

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
  const { protocol, portfolio, snapshot, xenonFilledSymbols = [] } = observation
  const { manifest } = snapshot
  if (portfolio.purpose !== JevPurpose.Entry || !usesXenonJevSystemOneFilter(protocol))
    throw new Error('Expected a Xenon Jev entry')
  const original = Result.getOrThrow(evaluateXenonPlanWithFullBasket(observation, { graceMinutes: 2 }))
  const baseline = original.fullOriginatingOrders.filter(
    (o): o is XenonPlannedEnterOrder => o.action === 'ENTER' && o.tag.startsWith('F1_'),
  )
  if (baseline.length === 0) throw new Error('Expected an F1 opening or grace observation')
  const capacity = entryCapacity(observation)
  const pinned = xenonFilledSymbols.find((symbol) => portfolioRiskClusterForSymbol(symbol) === 'MEGACAP_TECH')
  const rejected: Record<string, string> = {}
  const exclusion = (order: XenonPlannedEnterOrder) => {
    const { symbol } = order
    if (capacity === null || capacity.heldSymbols.has(symbol)) return 'occupied'
    const excluded = manifest.candidateExclusions?.find((entry) => entry.symbol === symbol)
    if (excluded !== undefined) return excluded.reason
    if (manifest.candidateSymbols?.includes(symbol) !== true) return 'outside_universe'
    const quote = snapshot.latestQuotes[symbol]
    if (quote === undefined) return 'missing_quote'
    const age = intradayAgeNanos(manifest.observedAt, quote.eventAt)
    if (age < 0n || age > millisecondsAsNanos(manifest.maximumQuoteAgeMs)) return 'stale_quote'
    const reason = Result.getOrThrow(
      jevTradeAnchoredQuoteExclusion({ snapshot, symbol, policy: tradeAnchoredEntryPolicyForProtocol(protocol) }),
    )
    if (reason !== null) return reason
    return Result.getOrThrow(fundV59Order(observation, capacity, order)) === null ? 'unfunded' : null
  }
  const eligible = (order: XenonPlannedEnterOrder) => {
    const reason = exclusion(order)
    if (reason === null) return true
    rejected[order.symbol] = reason
    return false
  }
  const plan = Result.getOrThrow(
    evaluateXenonPlanWithFullBasket(observation, {
      graceMinutes: 2,
      eligibleF1Hedge: (order) => (pinned === undefined ? eligible(order) : order.symbol === pinned),
    }),
  )
  const contexts = plan.featureContexts.filter((ctx) => ctx.order.tag === 'F1_MEGA_HEDGE' || eligible(ctx.order))
  const available = new Set([...xenonFilledSymbols, ...contexts.map((ctx) => ctx.order.symbol)])
  const hedge = plan.fullOriginatingOrders.find((o) => o.tag === 'F1_MEGA_HEDGE')?.symbol
  const paired =
    capacity !== null &&
    contexts.length > 0 &&
    hedge !== undefined &&
    available.has(hedge) &&
    plan.fullOriginatingOrders.some((o) => o.tag !== 'F1_MEGA_HEDGE' && available.has(o.symbol))
  const requests = (paired ? contexts : []).map((ctx) => {
    const prepared = Result.getOrThrow(xenonV59RequestFromObservation(observation, ctx))
    const { jevRequest, jevRequestHash } = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(prepared.input))
    return { symbol: ctx.order.symbol, requestHash: jevRequestHash, request: jevRequest as V59XenonJevRequest }
  })
  return {
    observation,
    capacity,
    plan,
    requests,
    inferences,
    report: {
      contentHash,
      observedAt: manifest.observedAt,
      baseline: baseline.map(({ symbol, side, tag, notionalUsd }) => ({ symbol, side, tag, notionalUsd })),
      rejected,
      hedge: paired ? hedge : null,
      coverage: {
        baseline: paired && baseline.some((o) => o.tag === 'F1_MEGA_HEDGE' && o.symbol === hedge),
        ranked: paired,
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
    rejections: decision?.entryPlanRejections ?? null,
    realizedCostUsd: null,
  }
}

if (import.meta.main) console.log(JSON.stringify(replayOpeningHedge(await json(process.stdin))))
