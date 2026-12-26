import { json } from 'node:stream/consumers'
import { Result, Schema } from 'effect'
import { canonicalHashV1Result } from '../../src/hash'
import { JevInferenceSchema } from '../../src/jev/contract'
import { entryCapacity } from '../../src/jev/entry-capacity'
import { reproduceJevCandidateObservation } from '../../src/jev/observation'
import { jevSignalDueAtMs, jevSignalIntervalMs } from '../../src/jev/observation-query'
import { planObservedOpening, type ObservedOpeningPlan } from '../../src/jev/observed-opening'
import { xenonV59RequestFromObservation } from '../../src/jev/trading-signals'
import { buildV59XenonJevRequestFromEntryInput } from '../../src/jev/v59-xenon-candidate-request'
import type { V59XenonJevRequest } from '../../src/jev/v59-xenon-jev-questions'
import { selectFundedXenonBasket } from '../../src/jev/xenon-basket'
import { xenonEntryWindow } from '../../src/jev/xenon-window'
import { intradayAgeNanos, millisecondsAsNanos } from '../../src/market-data/intraday/time'
import { isContinuousMarket, regularEquitySessions } from '../../src/market-hours'
import { quantityScale } from '../../src/quantity'
import { Sha256Schema, strictParseOptions } from '../../src/schemas'
import type { XenonPlannedEnterOrder } from '../../src/strategy/xenon-intraday-core/signals'
import {
  reconstructOpeningExecutionOutcome,
  type OpeningBar,
  type OpeningExecutionOptions,
  type OpeningOrderExecution,
} from './opening-outcomes'

const OpeningBarSchema = Schema.Struct({
  symbol: Schema.NonEmptyString,
  minute: Schema.Int,
  open: Schema.Finite,
  high: Schema.Finite,
  low: Schema.Finite,
  close: Schema.Finite,
  volume: Schema.Finite,
})

const OpeningOrderExecutionSchema = Schema.Struct({
  symbol: Schema.NonEmptyString,
  status: Schema.Literals(['FILLED', 'PARTIALLY_FILLED', 'UNFILLED', 'ABORTED', 'REJECTED']),
  fillMinute: Schema.optionalKey(Schema.Int),
  fillPriceUsd: Schema.optionalKey(Schema.Finite),
  filledQuantityAtoms: Schema.optionalKey(Schema.NonEmptyString),
  exitMinute: Schema.optionalKey(Schema.Int),
  exitPriceUsd: Schema.optionalKey(Schema.Finite),
  reason: Schema.optionalKey(Schema.String),
})

const OpeningExecutionOptionsSchema = Schema.Struct({
  unmatchedPolicy: Schema.optionalKey(Schema.Literals(['XENON_UNMATCHED_OPENING', 'STRANDED_MAX_HOLD'])),
  unwindMinute: Schema.optionalKey(Schema.Int),
  sessionLastMinute: Schema.optionalKey(Schema.Int),
  executionCostBps: Schema.optionalKey(Schema.Literals([0, 3, 6])),
})

const OpeningExecutionPayloadSchema = Schema.Struct({
  bars: Schema.Array(OpeningBarSchema),
  executions: Schema.Array(OpeningOrderExecutionSchema),
  options: Schema.optionalKey(OpeningExecutionOptionsSchema),
})

const decode = Schema.decodeUnknownSync(
  Schema.Struct({
    contentHash: Sha256Schema,
    payload: Schema.Unknown,
    inferences: Schema.optionalKey(Schema.Array(JevInferenceSchema)),
    execution: Schema.optionalKey(OpeningExecutionPayloadSchema),
  }),
  strictParseOptions,
)

type Observation = ObservedOpeningPlan['observation']

export type OpeningHedgeStatus =
  | 'NONE'
  | 'AWAITING_INFERENCE'
  | 'HEDGED'
  | 'PARTIAL_HEDGE'
  | 'COMPLETING_HEDGE'
  | 'ABORTED_HEDGE_UNWIND_REQUIRED'

export interface OpeningFilledLegSummary {
  readonly symbol: string
  readonly side: XenonPlannedEnterOrder['side']
  readonly tag: XenonPlannedEnterOrder['tag']
  readonly plannedNotionalUsd: number
  readonly filledQuantityAtoms: string
  readonly filledNotionalUsd: number
  readonly fillRatio: number
  readonly isPartialFill: boolean
}

const computeUnwindDeadlineAt = (observation: Observation): string | null => {
  const { protocol, snapshot } = observation
  const { manifest } = snapshot
  if (isContinuousMarket(manifest.calendar)) return null
  const session = regularEquitySessions(manifest.calendar).find((day) => day.date === manifest.sessionDate)
  if (session === undefined) return null
  const window = xenonEntryWindow(session, protocol, manifest.rangeEndAt)
  if (window === null) return null
  const deadlineMs =
    jevSignalDueAtMs(Date.parse(window.lastRangeEndAt) + jevSignalIntervalMs, protocol) +
    protocol.inferenceValidityMs +
    protocol.maximumQuoteAgeMs
  return new Date(deadlineMs).toISOString()
}

const summarizeFilledLegs = (
  observation: Observation,
  plannedOrders: readonly XenonPlannedEnterOrder[],
): {
  readonly filledLegs: OpeningFilledLegSummary[]
  readonly filledGrossExposureUsd: number
  readonly filledNetExposureUsd: number
} => {
  const filledSymbols = new Set(observation.xenonFilledSymbols ?? [])
  if (filledSymbols.size === 0) {
    return { filledLegs: [], filledGrossExposureUsd: 0, filledNetExposureUsd: 0 }
  }
  const plannedBySymbol = new Map(plannedOrders.map((order) => [order.symbol, order]))
  const filledLegs: OpeningFilledLegSummary[] = []
  let filledGrossExposureUsd = 0
  let signedNetUsd = 0
  for (const position of observation.portfolio.brokerState.positions) {
    if (!filledSymbols.has(position.symbol)) continue
    const qtyAtoms = BigInt(position.quantityAtoms)
    if (qtyAtoms === 0n) continue
    const absQtyAtoms = qtyAtoms < 0n ? -qtyAtoms : qtyAtoms
    const planned = plannedBySymbol.get(position.symbol)
    if (planned === undefined) continue
    const avgEntryMicros = BigInt(position.averageEntryPriceMicros)
    const entryPriceUsd = Number(avgEntryMicros) / 1e6
    const filledNotionalMicros = (absQtyAtoms * avgEntryMicros) / quantityScale
    const filledNotionalUsd = Number(filledNotionalMicros) / 1e6
    const plannedShares = entryPriceUsd > 0 ? BigInt(Math.floor(planned.notionalUsd / entryPriceUsd)) : 0n
    const filledShares = absQtyAtoms / quantityScale
    const isPartialFill = plannedShares > 0n && filledShares < plannedShares
    const fillRatio = planned.notionalUsd > 0 ? filledNotionalUsd / planned.notionalUsd : 0
    filledGrossExposureUsd += filledNotionalUsd
    signedNetUsd += qtyAtoms > 0n ? filledNotionalUsd : -filledNotionalUsd
    filledLegs.push({
      symbol: position.symbol,
      side: qtyAtoms > 0n ? 'LONG' : 'SHORT',
      tag: planned.tag,
      plannedNotionalUsd: planned.notionalUsd,
      filledQuantityAtoms: absQtyAtoms.toString(),
      filledNotionalUsd,
      fillRatio,
      isPartialFill,
    })
  }
  return {
    filledLegs,
    filledGrossExposureUsd,
    filledNetExposureUsd: Math.abs(signedNetUsd),
  }
}

const prepareOpeningPlan = (input: unknown) => {
  const { payload, contentHash, inferences = [], execution } = decode(input)
  const observation = Result.getOrThrow(reproduceJevCandidateObservation(payload))
  if (observation.contentHash !== contentHash) throw new Error('Observation hash mismatch')
  const openingPlan = Result.getOrThrow(planObservedOpening(observation))
  const { baseline, basket: plan, contexts, hedge, rejected } = openingPlan
  const unwindDeadlineAt = computeUnwindDeadlineAt(observation)
  const plannedOrders = plan.fullOriginatingOrders.filter(
    (order): order is XenonPlannedEnterOrder => order.action === 'ENTER',
  )
  const filledSummary = summarizeFilledLegs(observation, plannedOrders)
  return {
    observation,
    capacity: entryCapacity(observation),
    baseline,
    plan,
    plannedOrders,
    contexts,
    hedge,
    rejected,
    inferences,
    execution,
    unwindDeadlineAt,
    filledSummary,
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

const executionOptionsWithDeadline = (
  observation: Observation,
  unwindDeadlineAt: string | null,
  options?: OpeningExecutionOptions,
): OpeningExecutionOptions => {
  const rangeStartMs = Date.parse(observation.snapshot.manifest.rangeStartAt)
  const derivedUnwindMinute =
    unwindDeadlineAt === null ? undefined : Math.floor((Date.parse(unwindDeadlineAt) - rangeStartMs) / 60_000)
  return {
    ...(derivedUnwindMinute !== undefined && derivedUnwindMinute >= 2 ? { unwindMinute: derivedUnwindMinute } : {}),
    ...options,
  }
}

export const prepareOpeningHedge = (input: unknown) => {
  const prepared = prepareOpeningPlan(input)
  if (!prepared.baseline.some((o) => o.tag.startsWith('F1_'))) {
    throw new Error('Expected an F1 opening or grace observation')
  }
  const requests = prepared.contexts.map((ctx) => {
    const req = Result.getOrThrow(xenonV59RequestFromObservation(prepared.observation, ctx))
    const { jevRequest, jevRequestHash } = Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(req.input))
    return { symbol: ctx.order.symbol, requestHash: jevRequestHash, request: jevRequest as V59XenonJevRequest }
  })
  return {
    observation: prepared.observation,
    capacity: prepared.capacity,
    plan: prepared.plan,
    plannedOrders: prepared.plannedOrders,
    requests,
    inferences: prepared.inferences,
    execution: prepared.execution,
    unwindDeadlineAt: prepared.unwindDeadlineAt,
    filledSummary: prepared.filledSummary,
    report: prepared.report,
  }
}

export const replayOpeningHedge = (input: unknown) => {
  const {
    observation,
    capacity,
    plan,
    plannedOrders,
    requests,
    inferences,
    execution,
    unwindDeadlineAt,
    filledSummary,
    report,
  } = prepareOpeningHedge(input)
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
  const filteredRejections =
    decision === null
      ? null
      : Object.fromEntries(
          Object.entries(decision.entryPlanRejections).filter(([symbol]) => !Object.hasOwn(report.rejected, symbol)),
        )
  const { filledLegs, filledGrossExposureUsd, filledNetExposureUsd } = filledSummary
  const hasLong = filledLegs.some((l) => l.side === 'LONG')
  const hasShort = filledLegs.some((l) => l.side === 'SHORT')
  const selectedOrder = first === undefined ? undefined : plannedOrders.find((order) => order.symbol === first.symbol)
  let hedgeStatus: OpeningHedgeStatus
  if (filledLegs.length === 0) {
    hedgeStatus = 'NONE'
  } else if (missing.length > 0) {
    hedgeStatus = 'AWAITING_INFERENCE'
  } else if (hasLong && hasShort) {
    hedgeStatus = filledLegs.some((l) => l.isPartialFill) ? 'PARTIAL_HEDGE' : 'HEDGED'
  } else if (selectedOrder !== undefined && filledLegs.some((l) => l.side !== selectedOrder.side)) {
    hedgeStatus = 'COMPLETING_HEDGE'
  } else {
    hedgeStatus = 'ABORTED_HEDGE_UNWIND_REQUIRED'
  }

  const executionOutcome =
    execution === undefined
      ? null
      : reconstructOpeningExecutionOutcome({
          orders: plannedOrders,
          executions: execution.executions as readonly OpeningOrderExecution[],
          bars: execution.bars as readonly OpeningBar[],
          sessionDate: observation.snapshot.manifest.sessionDate,
          options: executionOptionsWithDeadline(observation, unwindDeadlineAt, execution.options),
        })

  return {
    ...report,
    requests: requests.map(({ symbol, requestHash }) => ({ symbol, requestHash })),
    missing,
    selected:
      first === undefined ? null : { symbol: first.symbol, maximumQuantityAtoms: first.exitPlan.maximumQuantityAtoms },
    rejections: filteredRejections,
    filledLegs,
    filledGrossExposureUsd,
    filledNetExposureUsd,
    hedgeStatus,
    unwindDeadlineAt,
    executionOutcome,
    realizedCostUsd: executionOutcome === null ? null : executionOutcome.netUsd,
  }
}

export const reconstructOpeningHedgeExecution = (input: unknown) => {
  const prepared = prepareOpeningPlan(input)
  if (prepared.execution === undefined) {
    throw new Error('Expected execution payload to reconstruct opening outcome')
  }
  const executionOutcome = reconstructOpeningExecutionOutcome({
    orders: prepared.plannedOrders,
    executions: prepared.execution.executions as readonly OpeningOrderExecution[],
    bars: prepared.execution.bars as readonly OpeningBar[],
    sessionDate: prepared.observation.snapshot.manifest.sessionDate,
    options: executionOptionsWithDeadline(prepared.observation, prepared.unwindDeadlineAt, prepared.execution.options),
  })
  return {
    ...prepared.report,
    filledLegs: prepared.filledSummary.filledLegs,
    filledGrossExposureUsd: prepared.filledSummary.filledGrossExposureUsd,
    filledNetExposureUsd: prepared.filledSummary.filledNetExposureUsd,
    unwindDeadlineAt: prepared.unwindDeadlineAt,
    executionOutcome,
    realizedCostUsd: executionOutcome.netUsd,
  }
}

if (import.meta.main) console.log(JSON.stringify(replayOpeningHedge(await json(process.stdin))))
