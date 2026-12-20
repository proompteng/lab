import { expect, test } from 'bun:test'
import { Result } from 'effect'

import { makeNativeChartEvidence, type NativeChartEvidence } from './chart-evidence'
import { makeInitialChartStageRequest } from './staged-chart-questions'
import { jevEntryEconomics } from './entry-economics'
import { EntrySetup, ProposalRejection, makeEntryProposals, makeEntrySourceCandidates } from './entry-proposals'
import { defaultJevProtocolDocument, retainedJevProtocolV41Document, retainedJevProtocolV50Document } from './protocol'
import { equityRiskParityMode } from './v47-equity-policy'

const source = {
  symbol: 'AAPL',
  windowEndAt: '2026-10-26T19:00:00.000Z',
  bars: [
    { minuteBeforeWindowEnd: 8, open: 101, high: 104, low: 100, close: 103, volume: 100 },
    { minuteBeforeWindowEnd: 7, open: 103, high: 106, low: 101, close: 104, volume: 100 },
    { minuteBeforeWindowEnd: 6, open: 104, high: 104, low: 102, close: 103, volume: 100 },
    { minuteBeforeWindowEnd: 5, open: 104.2, high: 104.5, low: 104, close: 104.4, volume: 100 },
    { minuteBeforeWindowEnd: 4, open: 104.4, high: 104.6, low: 104.2, close: 104.3, volume: 100 },
    { minuteBeforeWindowEnd: 3, open: 104.3, high: 105, low: 104.3, close: 104.9, volume: 100 },
    { minuteBeforeWindowEnd: 2, open: 104.9, high: 105.3, low: 104.8, close: 105.2, volume: 100 },
    { minuteBeforeWindowEnd: 1, open: 105.2, high: 105.4, low: 105, close: 105.3, volume: 100 },
  ],
}
const context = (
  chart: NativeChartEvidence,
  bidMicros = 105_500_000n,
  askMicros = 105_550_000n,
  protocol:
    | typeof defaultJevProtocolDocument
    | typeof retainedJevProtocolV50Document
    | typeof retainedJevProtocolV41Document = defaultJevProtocolDocument,
) => {
  const funding = {
    bidMicros: bidMicros.toString(),
    askMicros: askMicros.toString(),
    capitalMicros: '100000000000',
    cryptoFeeTier: null,
  }
  const economics = Result.getOrThrow(
    jevEntryEconomics({
      feeAt: '2026-09-04T14:15:00.000Z',
      protocol,
      symbol: chart.symbol,
      bidMicros,
      askMicros,
      capitalMicros: funding.capitalMicros,
      cryptoFeeTier: funding.cryptoFeeTier,
    }),
  )
  if (economics === null) throw new Error('Expected funded fixture quantity')
  return { chart, economics, protocol, bidMicros, capitalMicros: funding.capitalMicros, funding }
}
const assessments = (chart: NativeChartEvidence) => ({
  schemaVersion: 'bayn.chart-assessments.v4' as const,
  symbol: chart.symbol,
  windowEndAt: chart.windowEndAt,
  barsHash: chart.barsHash,
  pngHash: chart.pngHash,
  support: { presence: { status: 'ASSESSED' as const, probability: 1 }, anchor: { status: 'NOT_IDENTIFIED' as const } },
  resistance: {
    presence: { status: 'ASSESSED' as const, probability: 1 },
    anchor: { status: 'NOT_IDENTIFIED' as const },
  },
  base: {
    presence: { status: 'ASSESSED' as const, probability: 1 },
    first: { status: 'NOT_IDENTIFIED' as const },
    last: { status: 'NOT_IDENTIFIED' as const },
  },
})

test('excludes resistance behind the current bounded entry even when it is above the last candle close', () => {
  const chart = Result.getOrThrow(
    makeNativeChartEvidence({
      ...source,
      bars: source.bars.map((bar, index) => (index === 1 ? { ...bar, high: 112 } : bar)),
    }),
  )
  const input = context(chart)
  const recent = chart.bars.at(-1)
  if (recent === undefined) throw new Error('Missing fixture candle')
  expect(recent.high).toBeGreaterThan(recent.close)
  expect(BigInt(Math.round(recent.high * 1_000_000))).toBeLessThan(input.bidMicros)
  const candidates = Result.getOrThrow(makeEntrySourceCandidates(input))
  expect(candidates.resistanceBarIds).not.toContain(recent.id)
  expect(candidates.resistanceBarIds).toEqual([chart.bars[1]?.id])
  expect(candidates.supportBarIds.length).toBeGreaterThan(0)
})

test('chart anchor questions expose observed overhead sources and allow no matching structure', () => {
  const chart = Result.getOrThrow(makeNativeChartEvidence(source))
  const input = context(chart)
  const prepared = Result.getOrThrow(makeInitialChartStageRequest(input))
  const resistance = prepared.request.questions['resistance_region']
  expect(resistance?.type).toBe('box')
})

test('keeps observed resistance available when it obstructs a funded breakout but cannot itself cover crypto fees', () => {
  const chart = Result.getOrThrow(makeNativeChartEvidence({ ...source, symbol: 'ETH/USD' }))
  const input = context(chart, undefined, undefined, retainedJevProtocolV41Document)
  const candidates = Result.getOrThrow(makeEntrySourceCandidates(input))
  expect(candidates.baseWindows.length).toBeGreaterThan(0)
  expect(candidates.resistanceBarIds).toEqual([])

  const prepared = Result.getOrThrow(makeInitialChartStageRequest(input))
  const resistance = prepared.request.questions['resistance_region']
  expect(resistance?.type).toBe('box')
})

test('does not substitute a farther funded target for a selected closer unfunded resistance', () => {
  const chart = Result.getOrThrow(
    makeNativeChartEvidence({
      ...source,
      symbol: 'ETH/USD',
      bars: source.bars.map((bar, index) => (index === 0 ? { ...bar, high: 108 } : bar)),
    }),
  )
  const input = context(chart)
  const support = chart.bars[0]
  const nearby = chart.bars[1]
  if (support === undefined || nearby === undefined) throw new Error('Expected source anchors')
  const funded = Result.getOrThrow(makeEntrySourceCandidates(input))
  expect(funded.resistanceBarIds).toEqual([support.id])
  const prepared = Result.getOrThrow(makeInitialChartStageRequest(input))
  const resistance = prepared.request.questions['resistance_region']
  expect(resistance?.type).toBe('box')

  const evidence = assessments(chart)
  const result = Result.getOrThrow(
    makeEntryProposals({
      ...input,
      assessments: {
        ...evidence,
        support: { ...evidence.support, anchor: { status: 'ASSESSED', barId: support.id, probability: 1 } },
        resistance: { ...evidence.resistance, anchor: { status: 'ASSESSED', barId: nearby.id, probability: 1 } },
      },
    }),
  )
  expect(result.proposals).toEqual([])
  expect(result.rejections).toContainEqual({ setup: EntrySetup.SupportRecovery, reason: ProposalRejection.Unfunded })
})

test('candidate filtering retains every fundable support pair and excludes every unfundable pair', () => {
  const chart = Result.getOrThrow(makeNativeChartEvidence(source))
  const input = context(chart)
  const candidates = Result.getOrThrow(makeEntrySourceCandidates(input))
  const evidence = assessments(chart)
  for (const support of chart.bars)
    for (const resistance of chart.bars) {
      const result = Result.getOrThrow(
        makeEntryProposals({
          ...input,
          assessments: {
            ...evidence,
            support: { ...evidence.support, anchor: { status: 'ASSESSED', barId: support.id, probability: 1 } },
            resistance: {
              ...evidence.resistance,
              anchor: { status: 'ASSESSED', barId: resistance.id, probability: 1 },
            },
          },
        }),
      )
      expect(candidates.supportBarIds.includes(support.id) && candidates.resistanceBarIds.includes(resistance.id)).toBe(
        result.proposals.length === 1,
      )
    }
})

test('an unrepresentable unselected high cannot remove a usable support low', () => {
  const chart = Result.getOrThrow(
    makeNativeChartEvidence({
      ...source,
      bars: source.bars.map((bar, index) =>
        index === 0 ? { ...bar, high: 1e15 } : index === 1 ? { ...bar, high: 113 } : bar,
      ),
    }),
  )
  const input = context(chart)
  const support = chart.bars[0]
  const resistance = chart.bars[1]
  if (support === undefined || resistance === undefined) throw new Error('Missing source anchors')
  const evidence = assessments(chart)
  const complete = Result.getOrThrow(
    makeEntryProposals({
      ...input,
      assessments: {
        ...evidence,
        support: { ...evidence.support, anchor: { status: 'ASSESSED', barId: support.id, probability: 1 } },
        resistance: { ...evidence.resistance, anchor: { status: 'ASSESSED', barId: resistance.id, probability: 1 } },
      },
    }),
  )
  expect(complete.proposals).toHaveLength(1)
  const candidates = Result.getOrThrow(makeEntrySourceCandidates(input))
  expect(candidates.supportBarIds).toContain(support.id)
  expect(candidates.resistanceBarIds).toContain(resistance.id)
  expect(candidates.resistanceBarIds).not.toContain(support.id)
})

test('base candidates match complete-plan construction for every source interval', () => {
  const chart = Result.getOrThrow(makeNativeChartEvidence(source))
  const input = context(chart)
  const candidates = Result.getOrThrow(makeEntrySourceCandidates(input))
  const evidence = assessments(chart)
  for (const first of chart.bars)
    for (const last of chart.bars) {
      const result = Result.getOrThrow(
        makeEntryProposals({
          ...input,
          assessments: {
            ...evidence,
            base: {
              presence: evidence.base.presence,
              first: { status: 'ASSESSED', barId: first.id, probability: 1 },
              last: { status: 'ASSESSED', barId: last.id, probability: 1 },
            },
          },
        }),
      )
      expect(candidates.baseWindows.some((span) => span.firstBarId === first.id && span.lastBarId === last.id)).toBe(
        result.proposals.length === 1,
      )
    }
})

test('a quiet crypto window remains infeasible after fees', () => {
  const chart = Result.getOrThrow(
    makeNativeChartEvidence({
      ...source,
      symbol: 'ETH/USD',
      bars: source.bars.map((bar) => ({ ...bar, open: 100, high: 100.03, low: 99.99, close: 100 })),
    }),
  )
  const candidates = Result.getOrThrow(makeEntrySourceCandidates(context(chart, 100_000_000n, 100_010_000n)))
  expect(candidates).toEqual({ supportBarIds: [], resistanceBarIds: [], baseWindows: [] })
})

test('hoisted v47 candidate screening matches exhaustive proposal funding across trade-anchored, dead-zone, cooldown, and strict failures', () => {
  const verifyParity = (input: Parameters<typeof makeEntrySourceCandidates>[0]) => {
    const candidates = Result.getOrThrow(makeEntrySourceCandidates(input))
    const evidence = assessments(input.chart)
    const expectedSupports = new Set<string>()
    const expectedResistances = new Set<string>()
    for (const support of input.chart.bars) {
      for (const resistance of input.chart.bars) {
        const result = Result.getOrThrow(
          makeEntryProposals({
            ...input,
            assessments: {
              ...evidence,
              support: { ...evidence.support, anchor: { status: 'ASSESSED', barId: support.id, probability: 1 } },
              resistance: {
                ...evidence.resistance,
                anchor: { status: 'ASSESSED', barId: resistance.id, probability: 1 },
              },
            },
          }),
        )
        if (result.proposals.some((proposal) => proposal.source.setup === EntrySetup.SupportRecovery)) {
          expectedSupports.add(support.id)
          expectedResistances.add(resistance.id)
        }
      }
    }
    const expectedBases: { firstBarId: string; lastBarId: string }[] = []
    for (let first = 0; first < input.chart.bars.length; first++) {
      for (let last = first + 1; last < input.chart.bars.length - 1; last++) {
        const firstBar = input.chart.bars[first]!
        const lastBar = input.chart.bars[last]!
        const result = Result.getOrThrow(
          makeEntryProposals({
            ...input,
            assessments: {
              ...evidence,
              base: {
                presence: evidence.base.presence,
                first: { status: 'ASSESSED', barId: firstBar.id, probability: 1 },
                last: { status: 'ASSESSED', barId: lastBar.id, probability: 1 },
              },
            },
          }),
        )
        if (result.proposals.some((proposal) => proposal.source.setup === EntrySetup.BaseBreakout)) {
          expectedBases.push({ firstBarId: firstBar.id, lastBarId: lastBar.id })
        }
      }
    }
    expect(candidates.supportBarIds).toEqual(
      input.chart.bars.filter((bar) => expectedSupports.has(bar.id)).map((bar) => bar.id),
    )
    expect(candidates.resistanceBarIds).toEqual(
      input.chart.bars.filter((bar) => expectedResistances.has(bar.id)).map((bar) => bar.id),
    )
    expect(candidates.baseWindows).toEqual(expectedBases)
    return candidates
  }

  // 1. Standard v47 chart with duplicate levels, headwind sizing, and base breakout windows
  const standardChart = Result.getOrThrow(
    makeNativeChartEvidence({
      symbol: 'AAPL',
      windowEndAt: '2026-09-04T14:30:00.000Z',
      bars: [
        { minuteBeforeWindowEnd: 6, open: 100.0, high: 100.8, low: 98.5, close: 100.1, volume: 100 },
        { minuteBeforeWindowEnd: 5, open: 100.1, high: 101.2, low: 98.5, close: 100.2, volume: 100 },
        { minuteBeforeWindowEnd: 4, open: 99.6, high: 99.9, low: 98.8, close: 99.7, volume: 100 },
        { minuteBeforeWindowEnd: 3, open: 99.7, high: 99.9, low: 98.9, close: 99.8, volume: 100 },
        { minuteBeforeWindowEnd: 2, open: 99.8, high: 100.5, low: 99.6, close: 100.0, volume: 100 },
        { minuteBeforeWindowEnd: 1, open: 100.0, high: 101.5, low: 99.8, close: 100.0, volume: 100 },
      ],
    }),
  )
  const standardBase = context(standardChart, 100_000_000n, 100_010_000n, defaultJevProtocolDocument)
  const headwindMode = equityRiskParityMode(defaultJevProtocolDocument, {
    regime: 'STRONG_HEADWIND',
    multiplierBps: 5_000,
  })
  const standardResult = verifyParity({ ...standardBase, sizingMode: headwindMode })
  expect(standardResult.supportBarIds.length).toBeGreaterThan(0)
  expect(standardResult.resistanceBarIds.length).toBeGreaterThan(0)
  expect(standardResult.baseWindows.length).toBeGreaterThan(0)

  // 2. Trade-anchored recoverable 25 bps wide IEX quote vs rejected >50 bps wide quote
  const tradeAnchoredRecoverable = verifyParity({
    ...context(standardChart, 99_880_000n, 100_130_000n, defaultJevProtocolDocument),
    sizingMode: headwindMode,
    tradeAnchoredContext: {
      feed: 'iex',
      observedAt: '2026-09-04T14:30:32.000Z',
      quote: { bidPriceMicros: '99880000', askPriceMicros: '100130000', eventAt: '2026-09-04T14:30:31.000Z' },
      freshTrade: { priceMicros: '100000000', eventAt: '2026-09-04T14:30:30.000Z' },
    },
  })
  expect(tradeAnchoredRecoverable.supportBarIds.length).toBeGreaterThan(0)
  expect(tradeAnchoredRecoverable.baseWindows.length).toBeGreaterThan(0)

  const tradeAnchoredRejected = verifyParity({
    ...context(standardChart, 99_500_000n, 100_500_000n, defaultJevProtocolDocument),
    tradeAnchoredContext: {
      feed: 'iex',
      observedAt: '2026-09-04T14:30:32.000Z',
      quote: { bidPriceMicros: '98500000', askPriceMicros: '101500000', eventAt: '2026-09-04T14:30:31.000Z' },
      freshTrade: { priceMicros: '100000000', eventAt: '2026-09-04T14:30:30.000Z' },
    },
  })
  expect(tradeAnchoredRejected).toEqual({ supportBarIds: [], resistanceBarIds: [], baseWindows: [] })

  // 3. Non-monotonic [0.25, 0.50) modeled RR dead-zone: 100% dead-zone exclusion AND nearer-target recovery
  const allDeadZoneChart = Result.getOrThrow(
    makeNativeChartEvidence({
      symbol: 'AAPL',
      windowEndAt: '2026-09-04T14:30:00.000Z',
      bars: [
        { minuteBeforeWindowEnd: 4, open: 100.0, high: 100.52, low: 98.9, close: 100.0, volume: 100 },
        { minuteBeforeWindowEnd: 3, open: 100.0, high: 100.54, low: 98.92, close: 100.0, volume: 100 },
        { minuteBeforeWindowEnd: 2, open: 100.0, high: 100.56, low: 98.95, close: 100.0, volume: 100 },
        { minuteBeforeWindowEnd: 1, open: 100.0, high: 100.58, low: 98.98, close: 100.0, volume: 100 },
      ],
    }),
  )
  const allDeadZone = verifyParity(context(allDeadZoneChart, 100_000_000n, 100_010_000n, defaultJevProtocolDocument))
  expect(allDeadZone).toEqual({ supportBarIds: [], resistanceBarIds: [], baseWindows: [] })

  const nearerRecoveryChart = Result.getOrThrow(
    makeNativeChartEvidence({
      symbol: 'AAPL',
      windowEndAt: '2026-09-04T14:30:00.000Z',
      bars: [
        { minuteBeforeWindowEnd: 4, open: 100.0, high: 100.52, low: 98.9, close: 100.0, volume: 100 },
        { minuteBeforeWindowEnd: 3, open: 100.0, high: 100.58, low: 98.92, close: 100.0, volume: 100 },
        { minuteBeforeWindowEnd: 2, open: 100.0, high: 100.3, low: 98.95, close: 100.0, volume: 100 },
        { minuteBeforeWindowEnd: 1, open: 100.0, high: 100.55, low: 98.98, close: 100.0, volume: 100 },
      ],
    }),
  )
  const nearerRecovery = verifyParity(
    context(nearerRecoveryChart, 100_000_000n, 100_010_000n, retainedJevProtocolV50Document),
  )
  expect(nearerRecovery.supportBarIds).toHaveLength(4)
  expect(nearerRecovery.resistanceBarIds).toEqual([nearerRecoveryChart.bars[2]!.id])

  // 4. Active vs expired post-stop cooldown
  const activeCooldown = verifyParity({
    ...standardBase,
    evaluatedAt: '2026-09-04T14:30:32.000Z',
    lastSameSideStopAt: '2026-09-04T14:25:00.000Z',
  })
  expect(activeCooldown).toEqual({ supportBarIds: [], resistanceBarIds: [], baseWindows: [] })

  const expiredCooldown = verifyParity({
    ...standardBase,
    evaluatedAt: '2026-09-04T14:30:32.000Z',
    lastSameSideStopAt: '2026-09-04T14:10:00.000Z',
  })
  expect(expiredCooldown.supportBarIds.length).toBeGreaterThan(0)

  // 5. Strict contract failures remain fail-closed
  const { capitalMicros: _omitted, ...withoutCapital } = standardBase
  expect(Result.isFailure(makeEntrySourceCandidates(withoutCapital))).toBe(true)
  expect(Result.isFailure(makeEntrySourceCandidates({ ...standardBase, evaluatedAt: 'not-a-timestamp' }))).toBe(true)
  expect(
    Result.isFailure(
      makeEntrySourceCandidates({
        ...standardBase,
        tradeAnchoredContext: {
          feed: 'iex',
          observedAt: 'not-a-timestamp',
          quote: { bidPriceMicros: '100000000', askPriceMicros: '100010000', eventAt: '2026-09-04T14:30:31.000Z' },
          freshTrade: { priceMicros: '100000000', eventAt: '2026-09-04T14:30:30.000Z' },
        },
      }),
    ),
  ).toBe(true)
})
