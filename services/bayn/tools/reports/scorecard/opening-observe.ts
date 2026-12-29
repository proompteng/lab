import type { PgClient } from '@effect/sql-pg'
import { Effect, Result, Schema } from 'effect'

import { embeddedBuildMetadata } from '@/src/build'
import { canonicalHashV1Result } from '@/src/hash'
import { reproduceJevCandidateObservation } from '@/src/jev/observation'
import { fundObservedOpening, planObservedOpening } from '@/src/jev/observed-opening'
import {
  buildOpeningAdmissionRequest,
  evaluateOpeningAdmission,
  openingAdmissionPolicyHash,
} from '@/src/jev/opening-admission'
import { buildOpeningChartRequest, OpeningChartHistorySchema } from '@/src/jev/opening-chart'
import { JevPurpose } from '@/src/jev/portfolio'
import { matchesQualifyingJevProtocolIdentity } from '@/src/jev/protocol'
import { strictParseOptions } from '@/src/schemas'
import { xenonV59Protocols } from './jev-cohort'

const digest = (value: unknown) => Result.getOrThrow(canonicalHashV1Result(value))

type OpeningChartHistory = typeof OpeningChartHistorySchema.Encoded

export type OpeningCapture = {
  readonly sessionDate: string
  readonly sourceRevision: string
} & (
  | { readonly status: 'READY'; readonly history: OpeningChartHistory; readonly historyHash: string }
  | {
      readonly status: 'CLOSED'
      readonly previousSession: string
      readonly nextSession: string
      readonly calendarHash: string
    }
  | { readonly status: 'READ_FAILED' | 'LATE' }
)

export const historyDigest = (history: OpeningChartHistory) => digest(history)

export const summarizeCapture = (capture: OpeningCapture) => {
  if (capture.status !== 'READY') return capture
  const { history, ...summary } = capture
  return { ...summary, bars: history.prior.length, capturedAtMs: history.prior[0]?.ingested }
}

export interface OpeningRow {
  readonly cycle: string
  readonly hash: string
  readonly strategyProtocol: string
  readonly observedAt: Date
  readonly payload: unknown
}

// Offline studies can supply responses to these exact requests. The scheduled reader supplies none.
export const replayOpeningCut = (
  account: string,
  date: string,
  row: OpeningRow,
  capture?: OpeningCapture,
  receipts: Parameters<typeof evaluateOpeningAdmission>[1] = [],
) => {
  const source = {
    cycle: row.cycle,
    observationHash: row.hash,
    strategyProtocol: row.strategyProtocol,
    observedAt: row.observedAt.toISOString(),
  }
  const decoded = reproduceJevCandidateObservation(row.payload)
  const invalid = { ...source, status: 'INVALID_OBSERVATION' as const }
  if (Result.isFailure(decoded)) return invalid
  const observation = decoded.success
  const { manifest } = observation.snapshot
  const open = Date.parse(manifest.rangeStartAt)
  const minute = (Date.parse(manifest.rangeEndAt) - open) / 60_000 - 1
  if (
    observation.cycleId !== row.cycle ||
    observation.contentHash !== row.hash ||
    observation.observedAt !== source.observedAt ||
    observation.portfolio.purpose !== JevPurpose.Entry ||
    observation.portfolio.brokerState.account.accountId !== account ||
    !xenonV59Protocols.includes(row.strategyProtocol) ||
    !matchesQualifyingJevProtocolIdentity(observation.protocol, row.strategyProtocol) ||
    manifest.sessionDate !== date ||
    !Number.isInteger(minute) ||
    minute < 1 ||
    minute > 3 ||
    Date.parse(manifest.rangeEndAt) > row.observedAt.getTime()
  )
    return invalid
  const planned = planObservedOpening(observation)
  if (Result.isFailure(planned)) return { ...source, status: 'INVALID_PLAN' as const }
  const plan = planned.success
  const basket = {
    ...source,
    minute,
    trailingBucketsRecorded: observation.trailing5sTradeBuckets !== undefined,
    baseline: plan.baseline.map(({ symbol }) => symbol),
    hedge: plan.hedge,
    rejected: plan.rejected,
    filledSymbols: plan.filledSymbols,
    candidates: plan.contexts.map(({ order: { symbol, side, tag } }) => ({ symbol, side, tag })),
  }
  if (plan.contexts.length === 0) return { ...basket, status: 'NO_CANDIDATES' as const }
  if (capture === undefined) return { ...basket, status: 'MISSING_CAPTURE' as const }
  if (capture.status !== 'READY') return { ...basket, status: capture.status }
  const history = Schema.decodeUnknownResult(OpeningChartHistorySchema, strictParseOptions)(capture.history)
  if (
    capture.sessionDate !== date ||
    Result.isFailure(history) ||
    historyDigest(capture.history) !== capture.historyHash ||
    history.success.prior.some((bar) => bar.ingested >= open)
  )
    return { ...basket, status: 'INVALID_CAPTURE' as const }
  const charts = []
  const legs = []
  const inputs: Result.Result.Success<ReturnType<typeof buildOpeningAdmissionRequest>>[] = []
  for (const ctx of plan.contexts) {
    const built = buildOpeningChartRequest(observation, ctx, history.success)
    if (Result.isFailure(built))
      return {
        ...basket,
        status: 'CHART_UNAVAILABLE' as const,
        symbol: ctx.order.symbol,
        reason: built.failure.message,
      }
    const { request, ...receipt } = built.success
    const prepared = buildOpeningAdmissionRequest(request)
    if (Result.isFailure(prepared)) return { ...basket, status: 'INVALID_REQUEST' as const, symbol: ctx.order.symbol }
    inputs.push(prepared.success)
    charts.push({ symbol: ctx.order.symbol, ...receipt })
    legs.push({ order: ctx.order, request })
  }
  // These candidates use new charts and questions. Recorded PAPER responses cannot answer them.
  const filled = plan.orders.filter((order) => plan.filledSymbols.includes(order.symbol))
  const admission = evaluateOpeningAdmission(legs, receipts, filled)
  const proof = {
    ...basket,
    charts,
    inputs,
    admission,
    historyHash: capture.historyHash,
    responses: receipts
      .filter((r) => inputs.some((i) => i.requestHash === r.requestHash))
      .map(({ requestHash, responseHash }) => ({ requestHash, responseHash })),
  }
  if (admission.status === 'UNKNOWN') return { ...proof, status: 'UNKNOWN' as const }
  const funding = fundObservedOpening(plan, new Set(admission.symbols))
  if (Result.isFailure(funding)) return { ...proof, status: 'INVALID_FUNDING' as const }
  return {
    ...proof,
    status: 'OBSERVED' as const,
    rejected: funding.success.rejected,
    funded: funding.success.funded.map(({ order, quantityAtoms, entryPriceMicros }) => ({
      symbol: order.symbol,
      side: order.side,
      quantityAtoms,
      entryPriceMicros,
    })),
  }
}

const describeCut = (account: string, date: string, row: OpeningRow, capture?: OpeningCapture) => {
  const cut = replayOpeningCut(account, date, row, capture)
  if (!('inputs' in cut)) return cut
  const { inputs: _privateRequests, ...summary } = cut
  return summary
}

const summarizeCuts = (cuts: readonly ReturnType<typeof describeCut>[]) => {
  if (cuts.length === 0) return 'NO_OBSERVATIONS'
  if (cuts.some((c) => c.status !== 'UNKNOWN' && c.status !== 'NO_CANDIDATES')) return 'INCOMPLETE'
  return cuts.some((c) => c.status === 'UNKNOWN') ? 'UNKNOWN' : 'NO_CANDIDATES'
}

const report = (
  account: string,
  date: string,
  capture: OpeningCapture | undefined,
  cuts: readonly ReturnType<typeof describeCut>[],
  failure?: 'UNAVAILABLE' | 'EXCESS_OBSERVATIONS',
) => {
  const material = {
    schemaVersion: 'bayn.opening-observe.v1',
    mode: 'OBSERVE_ONLY',
    sessionDate: date,
    accountHash: digest(account),
    sourceRevision: embeddedBuildMetadata?.sourceRevision ?? null,
    grantsLiveCapitalAuthority: false,
    capture: capture === undefined ? null : summarizeCapture(capture),
    policyHash: openingAdmissionPolicyHash,
    status: failure ?? summarizeCuts(cuts),
    cuts,
  }
  return { ...material, contentHash: digest(material) }
}

export const readOpeningObserve = (sql: PgClient.PgClient, account: string, date: string, capture?: OpeningCapture) =>
  Effect.gen(function* () {
    // One native opening decision and two grace minutes. Bound excess retry data without silently sampling it.
    const rows = yield* sql<OpeningRow>`
      SELECT o.cycle_id AS cycle,o.content_hash AS hash,o.observed_at AS "observedAt",
             c.strategy_protocol_hash AS "strategyProtocol",o.payload
      FROM autonomous_cycles c JOIN intraday_candidate_observations o USING(cycle_id)
      WHERE c.account_id=${account} AND c.execution_session_date=${date}::date AND c.strategy_name='jev'
        AND c.execution_calendar_source='alpaca-v2-calendar' AND c.strategy_protocol_hash=ANY(${xenonV59Protocols}::text[])
        AND o.observed_at>=c.execution_open_at+interval '2 minutes'
        AND o.observed_at<c.execution_open_at+interval '5 minutes'
        AND o.payload#>>'{portfolio,purpose}'='ENTRY'
      ORDER BY o.observed_at,o.content_hash LIMIT 4`
    if (rows.length > 3) return report(account, date, capture, [], 'EXCESS_OBSERVATIONS')
    return yield* Effect.try({
      try: () =>
        report(
          account,
          date,
          capture,
          rows.map((row) => describeCut(account, date, row, capture)),
        ),
      catch: () => 'INVALID_OPENING_EVIDENCE' as const,
    })
  }).pipe(
    Effect.timeout('15 seconds'),
    Effect.orElseSucceed(() => report(account, date, undefined, [], 'UNAVAILABLE')),
  )
