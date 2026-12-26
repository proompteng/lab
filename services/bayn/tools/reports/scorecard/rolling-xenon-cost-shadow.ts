import type { PgClient } from '@effect/sql-pg'
import { Effect, Result } from 'effect'

import { cryptoMaximumTakerFeeBps } from '@/src/broker/crypto-fees'
import { OrderSide } from '@/src/execution/contracts'
import { reproduceJevCandidateObservation } from '@/src/jev/observation'
import {
  estimateRollingXenonEdge,
  evaluateRollingXenonCostShadow,
  type RollingXenonSessionReturn,
} from '@/src/jev/rolling-xenon-cost-shadow'
import { xenonEntryOrdersWithFeatures } from '@/src/jev/xenon-signals'
import { compareIntradayInstants, intradayAgeNanos, millisecondsAsNanos } from '@/src/market-data/intraday/time'
import { utcInstantFromEpochMillis } from '@/src/time'
import { quantityScale } from '@/src/quantity'
import {
  decodeRegisteredJevExecutionDecisionDocument,
  isSnapshotExecutionMarketDataBinding,
  reconstructBoundIntradaySnapshot,
} from '@/src/shadow-decision-contract'
import { calculateSessionFees } from '@/src/strategy/execution-model/fees'
import { intradayExecutionModel } from '@/src/strategy/intraday-market'
import { rollingXenonProgram } from './jev-cohort'

type RollingProgram = NonNullable<ReturnType<typeof rollingXenonProgram>>
const minuteMs = 60_000
const markMinutes = 15

type Reference = { date: string; cycle: string; hash: string; created: Date }
type Quote = {
  bidPrice: number
  askPrice: number
  bidSize: number
  askSize: number
  eventAt: string
  ingestedAt?: string
}

interface Candidate {
  symbol: string
  side: 'LONG' | 'SHORT'
  signalClose: number
  signalEndMs: number
  decidedAt: string
  pricedAt: string | null
  maximumQuoteAgeMs: number | null
  quote: Quote | undefined
  quantityAtoms: bigint | null
}

const isFreshCausalQuote = (
  quote: Quote,
  observedAt: string,
  maximumQuoteAgeMs: number | null,
  earliestEventAt?: string,
): boolean => {
  const { bidPrice, askPrice, bidSize, askSize, eventAt, ingestedAt } = quote
  if (
    ![bidPrice, askPrice, bidSize, askSize].every(Number.isFinite) ||
    bidPrice <= 0 ||
    askPrice < bidPrice ||
    bidSize <= 0 ||
    askSize <= 0 ||
    maximumQuoteAgeMs === null ||
    !Number.isSafeInteger(maximumQuoteAgeMs) ||
    maximumQuoteAgeMs <= 0
  )
    return false
  if (compareIntradayInstants(eventAt, observedAt) > 0) return false
  if (earliestEventAt !== undefined && compareIntradayInstants(eventAt, earliestEventAt) < 0) return false
  if (intradayAgeNanos(observedAt, eventAt) > millisecondsAsNanos(maximumQuoteAgeMs)) return false
  if (
    ingestedAt !== undefined &&
    (compareIntradayInstants(ingestedAt, eventAt) < 0 || compareIntradayInstants(ingestedAt, observedAt) > 0)
  )
    return false
  return true
}

const roundTripFeeBps = ({ symbol, quantityAtoms }: Candidate, mid: number, date: string) => {
  if (quantityAtoms === null) return null
  const notionalMicros = (BigInt(Math.round(mid * 1_000_000)) * quantityAtoms) / quantityScale
  const fills = (['buy', 'sell'] as const).map((side) => ({ symbol, side, quantityAtoms, notionalMicros }))
  const fees = calculateSessionFees(fills, intradayExecutionModel, 1_000_000n, cryptoMaximumTakerFeeBps, date)
  return Result.isFailure(fees) || notionalMicros === 0n
    ? null
    : (Number(fees.success.totalMicros) / Number(notionalMicros)) * 10_000
}

export const rollingXenonQuoteCosts = (leg: Candidate, date: string) => {
  const { side, signalClose, signalEndMs, decidedAt, pricedAt, maximumQuoteAgeMs, quote, quantityAtoms } = leg
  const unavailable = {
    entrySpreadBps: null,
    spreadBps: null,
    delayCostBps: null,
    feeBps: null,
    plannedShares: null,
    displayedShares: null,
    depthCoverageRatio: null,
    quoteAgeMs: null,
  }
  const decidedAtMs = Date.parse(decidedAt)
  const pricedAtMs = pricedAt === null ? Number.NaN : Date.parse(pricedAt)
  if (
    quote === undefined ||
    pricedAt === null ||
    !Number.isFinite(decidedAtMs) ||
    !Number.isFinite(pricedAtMs) ||
    !Number.isFinite(signalEndMs) ||
    compareIntradayInstants(pricedAt, decidedAt) < 0 ||
    signalEndMs > decidedAtMs ||
    !Number.isFinite(signalClose) ||
    signalClose <= 0 ||
    quantityAtoms === null ||
    quantityAtoms <= 0n ||
    !isFreshCausalQuote(quote, pricedAt, maximumQuoteAgeMs, utcInstantFromEpochMillis(signalEndMs))
  )
    return unavailable
  const { bidPrice, askPrice, bidSize, askSize } = quote
  const mid = (askPrice + bidPrice) / 2
  const entrySpreadBps = ((askPrice - bidPrice) / mid) * 10_000
  const delayCostBps = Math.max(0, (((side === 'LONG' ? 1 : -1) * (mid - signalClose)) / signalClose) * 10_000)
  const feeBps = roundTripFeeBps(leg, mid, date)
  const plannedShares = Number(quantityAtoms) / Number(quantityScale)
  const displayedShares = side === 'LONG' ? askSize : bidSize
  const depthCoverageRatio = displayedShares / plannedShares
  const quoteAgeMs = Number(intradayAgeNanos(pricedAt, quote.eventAt)) / 1_000_000
  return {
    entrySpreadBps,
    spreadBps: entrySpreadBps,
    delayCostBps,
    feeBps,
    plannedShares,
    displayedShares,
    depthCoverageRatio,
    quoteAgeMs,
  }
}

const selected = (
  rolling: RollingProgram,
  account: string,
  ref: Reference,
  document: unknown,
): Candidate | undefined => {
  const decoded = decodeRegisteredJevExecutionDecisionDocument(document, rolling.protocol)
  if (Result.isFailure(decoded)) return
  const decision = decoded.success
  const target = decision.strategyDecision
  if (
    decision.contentHash !== ref.hash ||
    decision.bindings.cycleId !== ref.cycle ||
    decision.bindings.accountId !== account ||
    decision.createdAt !== ref.created.toISOString() ||
    decision.bindings.strategyProtocolHash !== rolling.strategyProtocol ||
    target?.schemaVersion !== 'bayn.jev-entry-target.v7' ||
    target.sessionDate !== ref.date ||
    target.selectedSymbols.length !== 1
  )
    return
  const symbol = target.selectedSymbols[0]!
  const exit = target.exitPolicy.plans[symbol]
  const source = exit?.levels.source
  if (
    exit === undefined ||
    source === undefined ||
    !('setup' in source) ||
    source.setup !== 'XENON_V2D' ||
    (source.tag !== 'P2_MID_ETF' && source.tag !== 'P2_MID_SEMI')
  )
    return
  const observation = Result.getOrUndefined(reproduceJevCandidateObservation(target.evidence.observation))
  if (observation === undefined || observation.snapshot.manifest.feed !== 'iex') return
  const contexts = Result.getOrUndefined(xenonEntryOrdersWithFeatures(observation, { graceMinutes: 2 }))
  const context = contexts?.find((ctx) => ctx.order.symbol === symbol && ctx.order.tag === source.tag)
  if (context === undefined) return
  const binding = decision.bindings.executionMarketData
  const pricing =
    binding !== undefined &&
    isSnapshotExecutionMarketDataBinding(binding) &&
    decision.executionMarketDataRows !== undefined
      ? reconstructBoundIntradaySnapshot(binding, decision.executionMarketDataRows)
      : undefined
  const signalEndMs =
    Date.parse(observation.snapshot.manifest.rangeEndAt) - (context.signalMinute - context.originatingMinute) * minuteMs
  const side = context.order.side === 'LONG' ? OrderSide.Buy : OrderSide.Sell
  const planned = decision.targetPlan.intentTargets.filter((row) => row.symbol === symbol && row.side === side)
  const quantity = planned.length === 1 ? planned[0]?.quantityAtoms : undefined
  const quantityAtoms = quantity !== undefined && BigInt(quantity) > 0n ? BigInt(quantity) : null
  return {
    symbol,
    side: context.order.side,
    signalClose: Number(context.originatingBarCloseMicros) / 1_000_000,
    signalEndMs,
    decidedAt: target.decidedAt,
    pricedAt: pricing?.manifest.observedAt ?? null,
    maximumQuoteAgeMs: pricing?.manifest.maximumQuoteAgeMs ?? null,
    quote: pricing?.latestQuotes[symbol],
    quantityAtoms,
  }
}

type SessionMark = RollingXenonSessionReturn & Pick<Candidate, 'symbol'>
type Mark = { hash: string; cycle: string; payload: unknown }
export const rollingXenonSessionMark = (
  leg: Candidate,
  date: string,
  account: string,
  mark: Mark,
): SessionMark | undefined => {
  const observed = Result.getOrUndefined(reproduceJevCandidateObservation(mark.payload))
  const endMs = leg.signalEndMs + markMinutes * minuteMs
  const observedMs = observed === undefined ? Number.NaN : Date.parse(observed.observedAt)
  if (
    observed === undefined ||
    observed.contentHash !== mark.hash ||
    observed.cycleId !== mark.cycle ||
    observed.portfolio.brokerState.account.accountId !== account ||
    observed.snapshot.manifest.sessionDate !== date ||
    observed.snapshot.manifest.feed !== 'iex' ||
    observedMs < endMs ||
    observed.observedAt.slice(0, 10) !== date
  )
    return
  const bars = observed.snapshot.bars.filter(
    (b) => b.symbol === leg.symbol && Date.parse(b.eventAt) === endMs - minuteMs,
  )
  const bar = bars[0]
  const feeBps = roundTripFeeBps(leg, leg.signalClose, date)
  if (bars.length !== 1 || bar === undefined || !bar.final || feeBps === null) return
  const exitQuote = observed.snapshot.latestQuotes[leg.symbol]
  const exitSpreadBps =
    observedMs - endMs <= minuteMs &&
    exitQuote !== undefined &&
    isFreshCausalQuote(
      exitQuote,
      observed.observedAt,
      observed.snapshot.manifest.maximumQuoteAgeMs,
      utcInstantFromEpochMillis(endMs - minuteMs),
    )
      ? ((exitQuote.askPrice - exitQuote.bidPrice) / ((exitQuote.askPrice + exitQuote.bidPrice) / 2)) * 10_000
      : null
  return {
    sessionDate: date,
    symbol: leg.symbol,
    grossBps: (((leg.side === 'LONG' ? 1 : -1) * (bar.close - leg.signalClose)) / leg.signalClose) * 10_000,
    feeBps,
    exitSpreadBps,
  }
}

export const scoreRollingXenonSelection = (
  leg: Candidate,
  date: string,
  hash: string,
  history: readonly SessionMark[],
) => {
  const complete = history
    .filter((row) => row.sessionDate < date)
    .toSorted((a, b) => a.sessionDate.localeCompare(b.sessionDate))
    .slice(-20)
  const { grossEdgeBps, uncertaintyBps, sampleSize, exitSpreadBps, exitSpreadSampleSize } = estimateRollingXenonEdge(
    complete,
    date,
  )
  const priorFirstSelectionsBySymbol: Record<string, number> = {}
  for (const { symbol } of complete)
    priorFirstSelectionsBySymbol[symbol] = (priorFirstSelectionsBySymbol[symbol] ?? 0) + 1
  const quoteCosts = rollingXenonQuoteCosts(leg, date)
  // Avoid underestimating round-trip spread from tight-entry selection bias without discounting wide entry quotes.
  const spreadBps =
    quoteCosts.entrySpreadBps === null || exitSpreadBps === null
      ? null
      : (quoteCosts.entrySpreadBps + Math.max(quoteCosts.entrySpreadBps, exitSpreadBps)) / 2
  const costs = {
    grossEdgeBps,
    uncertaintyBps,
    entrySpreadBps: quoteCosts.entrySpreadBps,
    exitSpreadBps,
    spreadBps,
    delayCostBps: quoteCosts.delayCostBps,
    feeBps: quoteCosts.feeBps,
    slippageBps: 6,
    depthCoverageRatio: quoteCosts.depthCoverageRatio,
  }
  return {
    decisionHash: hash,
    symbol: leg.symbol,
    side: leg.side,
    decidedAt: leg.decidedAt,
    pricedAt: leg.pricedAt,
    signalEndAt: utcInstantFromEpochMillis(leg.signalEndMs),
    sampleSize,
    exitSpreadSampleSize,
    plannedShares: quoteCosts.plannedShares,
    displayedShares: quoteCosts.displayedShares,
    depthCoverageRatio: quoteCosts.depthCoverageRatio,
    quoteAgeMs: quoteCosts.quoteAgeMs,
    priorFirstSelectionsBySymbol,
    costs,
    ...evaluateRollingXenonCostShadow(costs),
  }
}

export interface RollingXenonCostShadowReport {
  mode: 'OBSERVE_ONLY'
  basis: 'IEX_FIRST_SELECTED_15M_MARKOUT'
  status: 'UNAVAILABLE' | 'NO_SELECTIONS' | 'OBSERVED' | 'INCOMPLETE'
  missingDecisions: number
  missingMarks: number
  selections: readonly ReturnType<typeof scoreRollingXenonSelection>[]
}

const unavailable = (): RollingXenonCostShadowReport => ({
  mode: 'OBSERVE_ONLY',
  basis: 'IEX_FIRST_SELECTED_15M_MARKOUT',
  status: 'UNAVAILABLE',
  missingDecisions: 0,
  missingMarks: 0,
  selections: [],
})

export const readRollingXenonCostShadow = (
  sql: PgClient.PgClient,
  account: string,
  date: string,
  strategyProtocol: string | null,
): Effect.Effect<RollingXenonCostShadowReport> =>
  Effect.gen(function* () {
    const rolling = rollingXenonProgram(strategyProtocol)
    if (rolling === undefined) return unavailable()
    const refs = yield* sql<Reference>`
      WITH selected AS MATERIALIZED (
        SELECT c.execution_session_date::text AS date, c.cycle_id AS cycle, d.decision_hash AS hash, d.created_at AS created, d.document
        FROM autonomous_cycles c JOIN autonomous_cycle_shadow_decisions d USING (cycle_id,decision_hash)
        WHERE c.account_id=${account} AND c.strategy_protocol_hash=${rolling.strategyProtocol}
          AND c.execution_session_date BETWEEN ${date}::date-45 AND ${date}::date
      ), matches AS (
        SELECT date,cycle,hash,created,row_number() OVER (PARTITION BY date ORDER BY created,cycle) AS ordinal
        FROM selected WHERE document @? '$.strategyDecision.exitPolicy.plans.*.levels.source.tag ? (@ == "P2_MID_SEMI" || @ == "P2_MID_ETF")'
      )
      SELECT date,cycle,hash,created FROM matches
      WHERE date=${date} OR ordinal=1 ORDER BY date,created,cycle
    `
    const report: RollingXenonCostShadowReport = {
      mode: 'OBSERVE_ONLY',
      basis: 'IEX_FIRST_SELECTED_15M_MARKOUT',
      status: 'NO_SELECTIONS',
      missingDecisions: 0,
      missingMarks: 0,
      selections: [],
    }
    if (!refs.some((r) => r.date === date)) return report
    const selections: ReturnType<typeof scoreRollingXenonSelection>[] = []
    const history: SessionMark[] = []
    for (const ref of refs) {
      const [row] = yield* sql<{ document: unknown }>`SELECT document FROM autonomous_cycle_shadow_decisions
        WHERE cycle_id=${ref.cycle} AND decision_hash=${ref.hash}`
      const leg = selected(rolling, account, ref, row?.document)
      if (leg === undefined) {
        report.missingDecisions++
        continue
      }
      if (ref.date === date) {
        selections.push(scoreRollingXenonSelection(leg, date, ref.hash, history))
        continue
      }
      const [mark] = yield* sql<Mark>`
        SELECT o.content_hash AS hash,o.cycle_id AS cycle,o.payload
        FROM autonomous_cycles c JOIN intraday_candidate_observations o USING(cycle_id)
        WHERE c.account_id=${account} AND c.strategy_protocol_hash=${rolling.strategyProtocol}
          AND c.execution_session_date=${ref.date}::date
          AND o.observed_at>=${utcInstantFromEpochMillis(leg.signalEndMs + markMinutes * minuteMs)} AND o.observed_at<c.execution_close_at
        ORDER BY o.observed_at,o.content_hash LIMIT 1
      `
      const result = mark === undefined ? undefined : rollingXenonSessionMark(leg, ref.date, account, mark)
      if (result === undefined) report.missingMarks++
      else history.push(result)
    }
    report.selections = selections
    report.status =
      report.missingDecisions + report.missingMarks > 0 || selections.some((s) => s.status === 'INSUFFICIENT_EVIDENCE')
        ? 'INCOMPLETE'
        : 'OBSERVED'
    return report
  }).pipe(Effect.timeout('30 seconds'), Effect.orElseSucceed(unavailable))
