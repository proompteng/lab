import { Result, Schema } from 'effect'

import { equityClockSession, equityFeatureSegmentStartMs } from '@/src/equity-hours'
import { instrumentMarket, MarketKind } from '@/src/instruments'
import { JevCandidatePlanStatus, JevCandidateResultStatus } from '@/src/jev/batch'
import { ChartSourceSchema, makeNativeChartEvidence, type NativeChartEvidence } from '@/src/jev/chart-evidence'
import { buildChartJevRequest } from '@/src/jev/chart-questions'
import type { JevResponse } from '@/src/jev/contract'
import type { JevEntryTarget } from '@/src/jev/decision'
import { JevOutcome } from '@/src/jev/evidence'
import { entryJudgmentThresholds } from '@/src/jev/judgment-policy'
import {
  isShortEntryProposal,
  nativeModeledGainMicros,
  nativeModeledLossMicros,
  NativeEntryProposalSchema,
  type NativeEntryProposal,
} from '@/src/jev/native-entry-proposal'
import { retainedJevProtocolV44Document } from '@/src/jev/protocol'
import { quantityScale } from '@/src/quantity'
import { NonNegativeIntegerSchema, strictParseOptions, UnitIntervalSchema, UtcInstantSchema } from '@/src/schemas'
import { calibrationInventoryDevelopmentCutoffDate } from '../calibration-inventory'
import { labelTargetObstruction } from '../target-obstruction-reference'
import { lintRequest } from './jaggedness'

const { affirmativeAtLeast, negativeAtMost } = entryJudgmentThresholds

export const compareGates = (
  setup: number,
  stop: number,
  obstruction: number,
  reference: ReturnType<typeof labelTargetObstruction>['status'],
) => {
  const eligible = setup >= affirmativeAtLeast && stop >= affirmativeAtLeast
  const passes = obstruction <= negativeAtMost
  return {
    original: eligible && passes,
    replacement: eligible && reference === 'ABSENT',
    soleVeto: eligible && !passes,
    band: passes ? 'low' : obstruction >= affirmativeAtLeast ? 'high' : 'middle',
  }
}

const noul = (answers: JevResponse['answers'], name: string) => {
  const answer = answers[name]
  if (answer?.type !== 'noul') throw new Error('Missing proposal-specific Noul')
  return answer.noul
}

const label = (
  chart: NativeChartEvidence,
  proposal: NativeEntryProposal,
  answers: JevResponse['answers'],
  expected: number,
) => {
  const reference = labelTargetObstruction(chart, proposal, expected)
  const prefix = 'equity_' + proposal.source.setup.toLowerCase()
  const confirmation = noul(answers, prefix + '_confirmed')
  const stop = noul(answers, prefix + '_stop_invalidates')
  const obstruction = noul(answers, prefix + '_target_obstructed')
  const short = isShortEntryProposal(proposal)
  return {
    session: chart.windowEndAt.slice(0, 10),
    barsHash: chart.barsHash,
    proposalId: proposal.proposalId,
    cut: chart.windowEndAt,
    symbol: proposal.symbol,
    side: short ? 'SHORT' : 'LONG',
    setup: proposal.source.setup,
    gainMicros: nativeModeledGainMicros(proposal).toString(),
    lossMicros: nativeModeledLossMicros(proposal).toString(),
    entryMicros: short ? proposal.minimumEntryPriceMicros : proposal.maximumEntryPriceMicros,
    targetMicros: proposal.profitLimitPriceMicros,
    confirmation,
    stop,
    obstruction,
    reference,
    ...compareGates(confirmation, stop, obstruction, reference.status),
    image: chart.image.slice('data:image/png;base64,'.length),
  }
}

// An ontology projection has a content-addressed proposal, not the complete sealed decision.
const projection = Schema.Struct({
  proposal: NativeEntryProposalSchema,
  answers: Schema.Record(Schema.String, Schema.Struct({ type: Schema.Literal('noul'), noul: UnitIntervalSchema })),
  source: ChartSourceSchema,
  chartTokens: NonNegativeIntegerSchema,
})

export function labelProjection(data: unknown) {
  const { source, proposal, answers, chartTokens } = Result.getOrThrow(
    Schema.decodeUnknownResult(projection, strictParseOptions)(data),
  )
  const chart = Result.getOrThrow(makeNativeChartEvidence(source))
  const cut = Date.parse(chart.windowEndAt)
  if (
    instrumentMarket(proposal.symbol) !== MarketKind.Equity ||
    equityClockSession(chart.windowEndAt) !== 'regular' ||
    chart.windowEndAt.slice(0, 10) >= calibrationInventoryDevelopmentCutoffDate ||
    chart.symbol !== proposal.symbol ||
    chart.windowEndAt !== proposal.sourceEndAt ||
    chart.barsHash !== proposal.barsHash
  )
    throw new Error('Projected proposal does not bind this development equity chart')
  const expected = Math.min(
    retainedJevProtocolV44Document.lookbackMinutes.equity,
    (cut - equityFeatureSegmentStartMs(cut)) / 60_000,
  )
  return { ...label(chart, proposal, answers, expected), chartTokens }
}

const windowSchema = Schema.Struct({
  rangeStartAt: UtcInstantSchema,
  rangeEndAt: UtcInstantSchema,
  feed: Schema.Literal('iex'),
})
const quoteSchema = Schema.Struct({ quote: Schema.Struct({ bidSize: Schema.Finite }) })

// Only called after reproducing the whole sealed decision, including chart, handoff and response hashes.
export function auditTarget(target: JevEntryTarget, decisionHash: string) {
  const { observation, batchPlan, batchResult } = target.evidence
  const window = Result.getOrThrow(Schema.decodeUnknownResult(windowSchema)(observation.manifest))
  const expected = (Date.parse(window.rangeEndAt) - Date.parse(window.rangeStartAt)) / 60_000
  const rows = []
  const stages = []
  let unavailable = 0
  for (const candidate of batchPlan.candidates) {
    if (candidate.status !== JevCandidatePlanStatus.Requested) continue
    const source = candidate.request.request
    if (
      instrumentMarket(candidate.symbol) !== MarketKind.Equity ||
      source.chartSource.windowEndAt !== window.rangeEndAt
    )
      throw new Error('Expected same-cut IEX equity evidence')
    const result = batchResult.candidates.find((other) => other.symbol === candidate.symbol)
    if (
      result?.status !== JevCandidateResultStatus.Resolved ||
      result.receipt?.outcome.status !== JevOutcome.Completed
    ) {
      unavailable++
      continue
    }
    const { handoff, jev } = result.receipt.outcome.completion
    if (
      handoff.schemaVersion === 'bayn.entry-handoff.v6' ||
      (handoff.disposition.status !== 'READY' && handoff.disposition.status !== 'NO_FUNDED_PROPOSALS')
    ) {
      unavailable++
      continue
    }
    const disposition = handoff.disposition
    const chart = Result.getOrThrow(makeNativeChartEvidence(source.chartSource))
    const prepared = Result.getOrThrow(
      buildChartJevRequest({ chart, protocol: source.protocol, funding: source.funding }),
    )
    if (
      prepared.requestHash !== disposition.visual.requestHash ||
      disposition.visual.response.model !== source.protocol.model
    )
      throw new Error('Chart request does not reproduce. Use Node.')
    stages.push({
      kind: 'chart',
      issues: lintRequest(prepared.request, source.protocol.model),
      tokens: disposition.visual.response.usage.input_tokens,
    })
    if (disposition.status !== 'READY') continue
    if (jev.status !== 'RECEIVED') {
      unavailable++
      continue
    }
    const { response, requestHash, responseHash } = jev.inference
    if (response.model !== source.protocol.model) throw new Error('Unexpected entry model')
    stages.push({
      kind: 'entry',
      issues: lintRequest(disposition.jevRequest, source.protocol.model),
      tokens: response.usage.input_tokens,
    })
    const { quote } = Result.getOrThrow(Schema.decodeUnknownResult(quoteSchema)(source.numericalState['candidate']))
    if (disposition.status !== 'READY' || !('evaluation' in disposition)) continue
    for (const proposal of disposition.evaluation.proposals) {
      rows.push({
        ...label(chart, proposal, response.answers, expected),
        decisionHash,
        requestHash,
        responseHash,
        chartRequestHash: prepared.requestHash,
        chartResponseHash: disposition.visual.responseHash,
        bidDepth: quote.bidSize / (Number(proposal.funding.maximumQuantityAtoms) / Number(quantityScale)),
        selected: target.exitPolicy.plans[candidate.symbol]?.levels.proposalId === proposal.proposalId,
        chartTokens: disposition.visual.response.usage.input_tokens,
      })
    }
  }
  return { rows, stages, unavailable }
}

type Row = ReturnType<typeof label>

export function summarize(rows: readonly Row[]) {
  const known = rows.filter((r) => r.reference.status !== 'UNKNOWN')
  const brier = known.reduce((sum, r) => sum + (r.obstruction - Number(r.reference.status === 'PRESENT')) ** 2, 0)
  return {
    proposals: rows.length,
    original: rows.filter((r) => r.original).length,
    soleVeto: rows.filter((r) => r.soleVeto).length,
    released: rows.filter((r) => r.soleVeto && r.replacement).length,
    blocked: rows.filter((r) => r.original && r.reference.status === 'PRESENT').length,
    withheld: rows.filter((r) => r.original && r.reference.status === 'UNKNOWN').length,
    replacement: rows.filter((r) => r.replacement).length,
    resolved: known.length,
    chartBrier: known.length > 0 ? brier / known.length : null,
    bands: ['low', 'middle', 'high'].map((band) => {
      const group = rows.filter((r) => r.band === band)
      return {
        band,
        present: group.filter((r) => r.reference.status === 'PRESENT').length,
        absent: group.filter((r) => r.reference.status === 'ABSENT').length,
        unknown: group.filter((r) => r.reference.status === 'UNKNOWN').length,
      }
    }),
  }
}
