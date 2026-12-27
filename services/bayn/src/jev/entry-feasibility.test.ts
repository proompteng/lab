import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'
import fc from 'fast-check'

import { canonicalHashV1Result } from '../hash'
import { InferenceStage, InferenceUsageStatus } from '../inference-costs'
import { makeInferenceExpenseQuotes } from '../inference-expense'
import { makeNativeChartEvidence } from './chart-evidence'
import { jevEntryEconomics } from './entry-economics'
import { decodeEntryHandoff } from './entry-inference-evidence'
import { prepareEntryInferenceInput } from './entry-inference-input'
import { entryEvaluationRequestFixture } from './entry-inference.test-support'
import { makeEntryProposals, makeEntrySourceCandidates } from './entry-proposals'
import { JevOutcome, makeJevEvaluationReceipt, makeJevEvaluationRequest } from './evidence'
import { retainedJevProtocolV41Document } from './protocol'
import { JevResolutionStatus, makeJevResolution } from './resolution'
import { makeInitialChartStageRequest } from './staged-chart-questions'
import type { ChartAssessments } from './chart-assessments'

const sourceIsFeasible = (input: Parameters<typeof makeEntrySourceCandidates>[0]) =>
  makeEntrySourceCandidates(input).pipe(
    Result.map((c) => c.baseWindows.length > 0 || (c.supportBarIds.length > 0 && c.resistanceBarIds.length > 0)),
  )

const check = (symbol: string, values: readonly { high: number; low: number }[], bid: number, capital: string) => {
  const request = entryEvaluationRequestFixture(undefined, symbol)
  const chart = Result.getOrThrow(
    makeNativeChartEvidence({
      ...request.request.chartSource,
      bars: values.map((value, i) => ({
        minuteBeforeWindowEnd: values.length - i,
        open: value.low,
        close: value.high,
        high: value.high,
        low: value.low,
        volume: 1,
      })),
    }),
  )
  const economics = Result.getOrThrow(
    jevEntryEconomics({
      feeAt: '2026-09-04T14:15:00.000Z',
      protocol: request.request.protocol,
      symbol,
      bidMicros: BigInt(bid),
      askMicros: BigInt(bid + 10_000),
      capitalMicros: capital,
      cryptoFeeTier: symbol.includes('/') ? 4 : null,
    }),
  )
  if (economics === null) return
  const input = { chart, economics, protocol: request.request.protocol, bidMicros: BigInt(bid), capitalMicros: capital }
  const feasible = Result.getOrThrow(sourceIsFeasible(input))
  const first = chart.bars[0]
  if (first === undefined) throw new Error('Expected source bars')
  const refused = { status: 'REFUSED' } as const
  const assessed = { status: 'ASSESSED', probability: 1 } as const
  const anchor = (barId: string) => ({ ...assessed, barId })
  const assessments: ChartAssessments = {
    schemaVersion: 'bayn.chart-assessments.v4',
    symbol,
    windowEndAt: chart.windowEndAt,
    barsHash: chart.barsHash,
    pngHash: chart.pngHash,
    support: { presence: assessed, anchor: anchor(first.id) },
    resistance: { presence: assessed, anchor: anchor(first.id) },
    base: { presence: refused, first: refused, last: refused },
  }
  let anyFunded = false
  for (const support of chart.bars)
    for (const resistance of chart.bars) {
      const result = Result.getOrThrow(
        makeEntryProposals({
          ...input,
          assessments: {
            ...assessments,
            support: { presence: assessed, anchor: anchor(support.id) },
            resistance: { presence: assessed, anchor: anchor(resistance.id) },
          },
        }),
      )
      anyFunded ||= result.proposals.length > 0
    }
  for (const firstBar of chart.bars)
    for (const lastBar of chart.bars) {
      const result = Result.getOrThrow(
        makeEntryProposals({
          ...input,
          assessments: {
            ...assessments,
            support: { presence: refused, anchor: refused },
            base: { presence: assessed, first: anchor(firstBar.id), last: anchor(lastBar.id) },
          },
        }),
      )
      anyFunded ||= result.proposals.length > 0
    }
  expect(feasible).toBe(anyFunded)
}

describe('pre-chart source feasibility', () => {
  test('matches exhaustive native proposal construction for equity and crypto source windows', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('AAPL', 'BTC/USD', 'ETH/USD', 'SOL/USD'),
        fc.array(fc.record({ low: fc.integer({ min: 90, max: 110 }), width: fc.integer({ min: 0, max: 12 }) }), {
          minLength: 1,
          maxLength: 6,
        }),
        fc.integer({ min: 90_000_000, max: 125_000_000 }),
        (symbol, values, bid) =>
          check(
            symbol,
            values.map(({ low, width }) => ({ low, high: low + width })),
            bid,
            '100000000000',
          ),
      ),
      { numRuns: 120, seed: 664 },
    )
  })

  test('retains possible input when an unselected source price cannot be represented', () => {
    const request = entryEvaluationRequestFixture()
    const bars = request.request.chartSource.bars.map((bar, index) => (index === 4 ? { ...bar, high: 1e12 } : bar))
    const chart = Result.getOrThrow(makeNativeChartEvidence({ ...request.request.chartSource, bars }))
    const economics = Result.getOrThrow(
      jevEntryEconomics({
        feeAt: '2026-09-04T14:15:00.000Z',
        protocol: request.request.protocol,
        symbol: chart.symbol,
        bidMicros: 104_000_000n,
        askMicros: 104_020_000n,
        capitalMicros: '100000000000',
        cryptoFeeTier: null,
      }),
    )
    if (economics === null) throw new Error('Expected funded quantity')
    const support = chart.bars[1]
    const resistance = chart.bars[3]
    if (support === undefined || resistance === undefined) throw new Error('Expected selectable source bars')
    const assessed = { status: 'ASSESSED', probability: 1 } as const
    const refused = { status: 'REFUSED' } as const
    const proposals = Result.getOrThrow(
      makeEntryProposals({
        chart,
        economics,
        protocol: request.request.protocol,
        bidMicros: 104_000_000n,
        capitalMicros: '100000000000',
        assessments: {
          schemaVersion: 'bayn.chart-assessments.v1',
          symbol: chart.symbol,
          windowEndAt: chart.windowEndAt,
          barsHash: chart.barsHash,
          pngHash: chart.pngHash,
          support: { presence: assessed, anchor: { ...assessed, barId: support.id } },
          resistance: { presence: assessed, anchor: { ...assessed, barId: resistance.id } },
          base: { presence: refused, first: refused, last: refused },
        },
      }),
    )
    expect(proposals.proposals).toHaveLength(1)
    expect(
      Result.getOrThrow(
        sourceIsFeasible({
          chart,
          economics,
          protocol: request.request.protocol,
          bidMicros: 104_000_000n,
          capitalMicros: '100000000000',
        }),
      ),
    ).toBe(true)
  })

  test('does not invent base intervals across missing source minutes', () => {
    const request = entryEvaluationRequestFixture(undefined, undefined, undefined, retainedJevProtocolV41Document)
    for (const gap of [false, true]) {
      const chart = Result.getOrThrow(
        makeNativeChartEvidence({
          ...request.request.chartSource,
          bars: [
            { minuteBeforeWindowEnd: gap ? 4 : 3, open: 100, close: 100, high: 101, low: 99, volume: 1 },
            { minuteBeforeWindowEnd: 2, open: 100, close: 100, high: 101, low: 99, volume: 1 },
            { minuteBeforeWindowEnd: 1, open: 100, close: 100, high: 101, low: 100, volume: 1 },
          ],
        }),
      )
      const economics = Result.getOrThrow(
        jevEntryEconomics({
          feeAt: '2026-09-04T14:15:00.000Z',
          protocol: request.request.protocol,
          symbol: chart.symbol,
          bidMicros: 101_500_000n,
          askMicros: 101_510_000n,
          capitalMicros: '100000000000',
          cryptoFeeTier: null,
        }),
      )
      if (economics === null) throw new Error('Expected funded quantity')
      expect(
        Result.getOrThrow(
          sourceIsFeasible({
            chart,
            economics,
            protocol: request.request.protocol,
            bidMicros: 101_500_000n,
          }),
        ),
      ).toBe(!gap)
    }
  })

  const skippedInfeasible = () => {
    const { requestId: _, ...base } = entryEvaluationRequestFixture()
    const prepared = Result.getOrThrow(
      prepareEntryInferenceInput({
        ...base.request,
        funding: { ...base.request.funding, bidMicros: '500000000', askMicros: '500020000' },
      }),
    )
    const request = Result.getOrThrow(
      makeJevEvaluationRequest({ ...base, request: prepared.input, requestHash: prepared.requestHash }),
    )
    const chart = Result.getOrThrow(makeNativeChartEvidence(request.request.chartSource))
    const visual = Result.getOrThrow(
      makeInitialChartStageRequest({ chart, protocol: request.request.protocol, funding: request.request.funding }),
    )
    const material = {
      schemaVersion: 'bayn.entry-handoff.v5' as const,
      requestId: request.requestId,
      inputHash: request.requestHash,
      visualRequestHash: visual.requestHash,
      recordedAt: request.observedAt,
      disposition: { status: 'SOURCE_INFEASIBLE' as const },
    }
    const handoff = Result.getOrThrow(
      decodeEntryHandoff(
        {
          requestId: request.requestId,
          input: request.request,
          observedAt: request.observedAt,
          expiresAt: request.expiresAt,
        },
        { ...material, handoffHash: Result.getOrThrow(canonicalHashV1Result(material)) },
      ),
    )
    const receipt = Result.getOrThrow(
      makeJevEvaluationReceipt(request, {
        schemaVersion: 'bayn.jev-evaluation-receipt.v3',
        requestId: request.requestId,
        startedAt: request.observedAt,
        completedAt: request.observedAt,
        outcome: {
          status: JevOutcome.Completed,
          completion: { handoff, completedAt: request.observedAt, jev: { status: 'NOT_REQUESTED' } },
        },
      }),
    )
    return { request, handoff, receipt, stagedCheckpoint: { claims: [], terminals: [], skips: [] } }
  }

  for (const completed of [true, false])
    test(`prices authenticated undispatched stages after the infeasible handoff, completion=${completed}`, () => {
      const row = skippedInfeasible()
      const quotes = Result.getOrThrow(
        makeInferenceExpenseQuotes(
          {
            ...row,
            receipt: completed ? row.receipt : null,
            resolution: completed
              ? Result.getOrThrow(
                  makeJevResolution(row.request, row.receipt, {
                    schemaVersion: 'bayn.jev-evaluation-resolution.v1',
                    requestId: row.request.requestId,
                    status: JevResolutionStatus.Recorded,
                    receiptHash: row.receipt.receiptHash,
                  }),
                )
              : null,
            requestId: row.request.requestId,
            cycleId: row.request.cycleId,
            authorityGenerationHash: row.request.authorityGenerationHash,
            accountId: 'source-feasibility-test',
            sessionDate: '2026-10-25',
            asOf: row.request.expiresAt,
          },
          { schemaVersion: 'bayn.inference-rate-card.v1', rates: [] },
        ),
      )
      expect(quotes).toHaveLength(completed ? 2 : 0)
      expect(quotes.map((q) => ('stage' in q.line ? q.line.stage : '')).toSorted((a, b) => a.localeCompare(b))).toEqual(
        completed ? [InferenceStage.Chart, InferenceStage.Jev] : [],
      )
      for (const quote of quotes) {
        expect(quote.line.usageStatus).toBe(InferenceUsageStatus.NotDispatched)
        expect(quote.line.inputTokens).toBe('0')
        expect(quote.line.outputTokens).toBe('0')
        expect(quote.line.estimatedCostPicoUsd).toBe('0')
        expect(quote.rate).toBeNull()
      }
    })
})
