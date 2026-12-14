import { retainedJevProtocolV38Document } from './protocol'
import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { MarketKind } from '../instruments'
import { makeNativeChartEvidence } from './chart-evidence'
import { jevEntryEconomics } from './entry-economics'
import {
  EntrySetup,
  hasRequiredRewardRiskRatio,
  makeEntryProposals,
  makeEntrySourceCandidates,
  mayHaveRetainedFundableSourceProposal,
  ProposalRejection,
} from './entry-proposals'
import {
  defaultJevProtocolDocument,
  retainedJevProtocolV41Document,
  retainedJevProtocolV42Document,
  retainedJevProtocolV43Document,
  type JevProtocolMaterial,
} from './protocol'

const source = {
  symbol: 'AAPL',
  windowEndAt: '2026-10-25T07:00:00.000Z',
  bars: [
    { minuteBeforeWindowEnd: 6, open: 100, high: 103, low: 97, close: 101, volume: 100 },
    { minuteBeforeWindowEnd: 5, open: 101, high: 102, low: 99, close: 100, volume: 100 },
    { minuteBeforeWindowEnd: 4, open: 100, high: 102, low: 99, close: 101, volume: 100 },
    { minuteBeforeWindowEnd: 3, open: 101, high: 102, low: 99, close: 100, volume: 100 },
    { minuteBeforeWindowEnd: 2, open: 103, high: 108, low: 102, close: 104, volume: 100 },
    { minuteBeforeWindowEnd: 1, open: 104, high: 105, low: 103, close: 104, volume: 100 },
  ],
}
const fixture = (input = source, protocol: JevProtocolMaterial = defaultJevProtocolDocument) => {
  const chart = Result.getOrThrow(makeNativeChartEvidence(input))
  const first = chart.bars[0],
    resistance = chart.bars[4],
    last = chart.bars[2]
  if (first === undefined || resistance === undefined || last === undefined) throw new Error('Missing fixture anchors')
  const assessments = {
    schemaVersion: 'bayn.chart-assessments.v3' as const,
    symbol: chart.symbol,
    windowEndAt: chart.windowEndAt,
    barsHash: chart.barsHash,
    pngHash: chart.pngHash,
    support: {
      presence: { status: 'ASSESSED' as const, probability: 0.8 },
      anchor: { status: 'ASSESSED' as const, barId: first.id, probability: 0.8 },
    },
    resistance: {
      presence: { status: 'ASSESSED' as const, probability: 0.8 },
      anchor: { status: 'ASSESSED' as const, barId: resistance.id, probability: 0.8 },
    },
    base: {
      presence: { status: 'ASSESSED' as const, probability: 0.8 },
      first: { status: 'ASSESSED' as const, barId: first.id, probability: 0.8 },
      last: { status: 'ASSESSED' as const, barId: last.id, probability: 0.8 },
    },
  }
  const economics = Result.getOrThrow(
    jevEntryEconomics({
      feeAt: '2026-09-04T14:15:00.000Z',
      protocol,
      symbol: chart.symbol,
      bidMicros: 104_000_000n,
      askMicros: 104_020_000n,
      capitalMicros: '100000000000',
      cryptoFeeTier: null,
    }),
  )
  if (economics === null) throw new Error('Expected funded test quantity')
  return { chart, assessments, economics, protocol, bidMicros: 104_000_000n, capitalMicros: '100000000000' }
}

describe('source-anchored complete entry proposals', () => {
  for (const structure of ['support', 'resistance', 'base'] as const) {
    for (const probability of [0, 0.1, 0.3]) {
      test(`negative ${structure} presence ${probability} blocks only its dependent setup`, () => {
        const input = fixture(source, retainedJevProtocolV41Document)
        input.assessments[structure].presence.probability = probability
        const result = Result.getOrThrow(makeEntryProposals(input))
        const rejected = structure === 'base' ? EntrySetup.BaseBreakout : EntrySetup.SupportRecovery
        const surviving = structure === 'base' ? EntrySetup.SupportRecovery : EntrySetup.BaseBreakout
        expect(result.proposals.map((proposal) => proposal.source.setup)).toEqual([surviving])
        expect(result.rejections).toEqual([{ setup: rejected, reason: ProposalRejection.NoStructure }])
      })
    }
    for (const probability of [0.30000000000000004, 0.5, 0.7, 1]) {
      test(`uncertain or positive ${structure} presence ${probability} retains its anchored proposal`, () => {
        const input = fixture(source, retainedJevProtocolV41Document)
        input.assessments[structure].presence.probability = probability
        const result = Result.getOrThrow(makeEntryProposals(input))
        expect(result.proposals.map((proposal) => proposal.source.setup)).toEqual([
          EntrySetup.SupportRecovery,
          EntrySetup.BaseBreakout,
        ])
        expect(result.rejections).toEqual([])
      })
    }
  }

  test('retained v38 proposals preserve negative presence and selected anchors as original evidence', () => {
    const input = fixture(source, retainedJevProtocolV38Document)
    input.assessments.support.presence.probability = 0.1
    input.assessments.resistance.presence.probability = 0.25
    input.assessments.base.presence.probability = 0.1
    const result = Result.getOrThrow(makeEntryProposals(input))
    expect(result.proposals.map((proposal) => proposal.source.setup)).toEqual([
      EntrySetup.SupportRecovery,
      EntrySetup.BaseBreakout,
    ])
  })

  test('an unidentified base cannot remove an independently funded recovery', () => {
    const input = fixture({
      ...source,
      bars: source.bars.map((bar, index) => (index === 4 ? { ...bar, high: 113 } : bar)),
    })
    const result = Result.getOrThrow(
      makeEntryProposals({
        ...input,
        assessments: {
          ...input.assessments,
          base: { ...input.assessments.base, first: { status: 'NOT_IDENTIFIED' } },
        },
      }),
    )
    expect(result.proposals.map((proposal) => proposal.source.setup)).toEqual([EntrySetup.SupportRecovery])
    expect(result.rejections).toEqual([{ setup: EntrySetup.BaseBreakout, reason: ProposalRejection.NoStructure }])
  })

  test('constructs recovery and breakout plans from selected real anchors with conservative funding', () => {
    const input = fixture(source, retainedJevProtocolV41Document)
    const { proposals, rejections } = Result.getOrThrow(makeEntryProposals(input))
    expect(rejections).toEqual([])
    expect(proposals).toHaveLength(2)
    const recovery = proposals.find((proposal) => proposal.source.setup === EntrySetup.SupportRecovery)
    const breakout = proposals.find((proposal) => proposal.source.setup === EntrySetup.BaseBreakout)
    expect(recovery?.profitLimitPriceMicros).toBe('107990000')
    expect(breakout?.profitLimitPriceMicros).toBe('109000000')
    for (const proposal of proposals) {
      expect(proposal.stopPriceMicros).toBe('96990000')
      expect(proposal.maximumHoldingMinutes).toBe(15)
      expect(proposal.funding.maximumTargetWeight).toBe(input.economics.maximumTargetWeight)
      expect(BigInt(proposal.funding.estimatedStopNetMicros)).toBeLessThan(
        BigInt(proposal.funding.acquisitionCostMicros),
      )
      expect(BigInt(proposal.funding.estimatedTargetNetMicros)).toBeGreaterThan(
        BigInt(proposal.funding.acquisitionCostMicros),
      )
      const { proposalId, ...material } = proposal
      expect(proposalId).toBe(Result.getOrThrow(canonicalHashV1Result(material)))
    }
    expect(breakout?.source.targetBasis).toBe('PROJECTED_MEASURED_BASE_RANGE')
    expect(recovery?.source.targetBasis).toBe('OBSERVED_RESISTANCE')
  })

  test('does not require a breakout judgment to construct a recovery proposal', () => {
    const input = fixture({
      ...source,
      bars: source.bars.map((bar, index) => (index === 4 ? { ...bar, high: 113 } : bar)),
    })
    const refused = { status: 'REFUSED' } as const
    const result = Result.getOrThrow(
      makeEntryProposals({
        ...input,
        assessments: { ...input.assessments, base: { presence: refused, first: refused, last: refused } },
      }),
    )
    expect(result.proposals.map((proposal) => proposal.source.setup)).toEqual([EntrySetup.SupportRecovery])
    expect(result.rejections).toEqual([{ setup: EntrySetup.BaseBreakout, reason: ProposalRejection.ChartRefused }])
  })

  test('does not require an observed overhead resistance to construct a breakout projection', () => {
    const input = fixture(source, retainedJevProtocolV41Document)
    const refused = { status: 'REFUSED' } as const
    const result = Result.getOrThrow(
      makeEntryProposals({
        ...input,
        assessments: { ...input.assessments, resistance: { presence: refused, anchor: refused } },
      }),
    )
    expect(result.proposals.map((proposal) => proposal.source.setup)).toEqual([EntrySetup.BaseBreakout])
  })

  test('v42 rejects sub-unity modeled risk-reward setups and admits G/L >= 1.0 recoveries', () => {
    const rejected = Result.getOrThrow(makeEntryProposals(fixture(source, retainedJevProtocolV42Document)))
    expect(rejected.proposals).toEqual([])
    expect(rejected.rejections).toEqual([
      { setup: EntrySetup.SupportRecovery, reason: ProposalRejection.Unfunded },
      { setup: EntrySetup.BaseBreakout, reason: ProposalRejection.Unfunded },
    ])

    const favorable = fixture(
      {
        ...source,
        bars: source.bars.map((bar, index) => (index === 4 ? { ...bar, high: 112 } : bar)),
      },
      retainedJevProtocolV42Document,
    )
    const admitted = Result.getOrThrow(makeEntryProposals(favorable))
    expect(admitted.proposals.map((proposal) => proposal.source.setup)).toEqual([EntrySetup.SupportRecovery])
    expect(admitted.rejections).toEqual([{ setup: EntrySetup.BaseBreakout, reason: ProposalRejection.Unfunded }])
  })

  test('v44 keeps the existing modeled reward-to-risk cutoff for crypto', () => {
    expect(hasRequiredRewardRiskRatio(defaultJevProtocolDocument, MarketKind.Crypto, 119n, 100n)).toBe(false)
    expect(hasRequiredRewardRiskRatio(defaultJevProtocolDocument, MarketKind.Crypto, 120n, 100n)).toBe(true)
  })

  test('v44 retains the 15 bps long stop floor while accepting positive targets rejected by v43', () => {
    const subRatioSource = {
      ...source,
      bars: source.bars.map((bar, index) => (index === 4 ? { ...bar, high: 112 } : bar)),
    }
    const subRatio = fixture(subRatioSource, retainedJevProtocolV43Document)
    const rejectedSubRatio = Result.getOrThrow(makeEntryProposals(subRatio))
    expect(rejectedSubRatio.proposals).toEqual([])
    expect(rejectedSubRatio.rejections).toEqual([
      { setup: EntrySetup.SupportRecovery, reason: ProposalRejection.Unfunded },
      { setup: EntrySetup.BaseBreakout, reason: ProposalRejection.Unfunded },
    ])

    const active = Result.getOrThrow(makeEntryProposals(fixture(subRatioSource)))
    expect(active.proposals.map((proposal) => proposal.source.setup)).toContain(EntrySetup.SupportRecovery)

    const favorable = fixture(
      {
        ...source,
        bars: source.bars.map((bar, index) => (index === 4 ? { ...bar, high: 113 } : bar)),
      },
      retainedJevProtocolV43Document,
    )
    const admitted = Result.getOrThrow(makeEntryProposals(favorable))
    expect(admitted.proposals.map((proposal) => proposal.source.setup)).toEqual([EntrySetup.SupportRecovery])

    const makeStopFloorChart = (supportLow: number) =>
      Result.getOrThrow(
        makeNativeChartEvidence({
          symbol: 'AAPL',
          windowEndAt: '2026-10-25T07:00:00.000Z',
          bars: [
            { minuteBeforeWindowEnd: 5, open: 100.0, high: 100.5, low: supportLow, close: 100.0, volume: 100 },
            { minuteBeforeWindowEnd: 4, open: 100.0, high: 100.5, low: 99.95, close: 100.0, volume: 100 },
            { minuteBeforeWindowEnd: 3, open: 100.0, high: 100.5, low: 99.95, close: 100.0, volume: 100 },
            { minuteBeforeWindowEnd: 2, open: 100.0, high: 120.0, low: 99.95, close: 100.0, volume: 100 },
            { minuteBeforeWindowEnd: 1, open: 100.0, high: 100.2, low: 99.95, close: 100.0, volume: 100 },
          ],
        }),
      )
    const economics = Result.getOrThrow(
      jevEntryEconomics({
        feeAt: '2026-09-04T14:15:00.000Z',
        protocol: defaultJevProtocolDocument,
        symbol: 'AAPL',
        bidMicros: 100_000_000n,
        askMicros: 100_000_000n,
        capitalMicros: '100000000000',
        cryptoFeeTier: null,
      }),
    )
    if (economics === null) throw new Error('Expected funded stop floor test quantity')

    // bid = 100.00: low = 99.86 -> stop = 99.85 (15 bps) admitted; low = 99.87 -> stop = 99.86 (14 bps) rejected
    const baseAssessments = fixture().assessments
    const tightChart = makeStopFloorChart(99.87)
    const tightResult = Result.getOrThrow(
      makeEntryProposals({
        chart: tightChart,
        assessments: {
          ...baseAssessments,
          barsHash: tightChart.barsHash,
          pngHash: tightChart.pngHash,
          support: {
            ...baseAssessments.support,
            anchor: { status: 'ASSESSED', barId: tightChart.bars[0]!.id, probability: 0.8 },
          },
          resistance: {
            ...baseAssessments.resistance,
            anchor: { status: 'ASSESSED', barId: tightChart.bars[3]!.id, probability: 0.8 },
          },
          base: { ...baseAssessments.base, presence: { status: 'ASSESSED', probability: 0.1 } },
        },
        economics,
        protocol: defaultJevProtocolDocument,
        bidMicros: 100_000_000n,
        capitalMicros: '100000000000',
      }),
    )
    expect(tightResult.proposals).toEqual([])
    expect(tightResult.rejections).toContainEqual({
      setup: EntrySetup.SupportRecovery,
      reason: ProposalRejection.InvalidPrices,
    })
    expect(
      Result.getOrThrow(
        makeEntrySourceCandidates({
          chart: tightChart,
          economics,
          protocol: defaultJevProtocolDocument,
          bidMicros: 100_000_000n,
          capitalMicros: '100000000000',
        }),
      ).supportBarIds,
    ).toEqual([])
    expect(
      Result.getOrThrow(
        mayHaveRetainedFundableSourceProposal({
          chart: tightChart,
          economics,
          protocol: defaultJevProtocolDocument,
          bidMicros: 100_000_000n,
        }),
      ),
    ).toBe(false)

    const validChart = makeStopFloorChart(99.86)
    const validResult = Result.getOrThrow(
      makeEntryProposals({
        chart: validChart,
        assessments: {
          ...baseAssessments,
          barsHash: validChart.barsHash,
          pngHash: validChart.pngHash,
          support: {
            ...baseAssessments.support,
            anchor: { status: 'ASSESSED', barId: validChart.bars[0]!.id, probability: 0.8 },
          },
          resistance: {
            ...baseAssessments.resistance,
            anchor: { status: 'ASSESSED', barId: validChart.bars[3]!.id, probability: 0.8 },
          },
          base: { ...baseAssessments.base, presence: { status: 'ASSESSED', probability: 0.1 } },
        },
        economics,
        protocol: defaultJevProtocolDocument,
        bidMicros: 100_000_000n,
        capitalMicros: '100000000000',
      }),
    )
    expect(validResult.proposals.map((proposal) => proposal.source.setup)).toEqual([EntrySetup.SupportRecovery])
    expect(validResult.proposals[0]?.stopPriceMicros).toBe('99850000')
    expect(
      Result.getOrThrow(
        makeEntrySourceCandidates({
          chart: validChart,
          economics,
          protocol: defaultJevProtocolDocument,
          bidMicros: 100_000_000n,
          capitalMicros: '100000000000',
        }),
      ).supportBarIds,
    ).toEqual([validChart.bars[0]!.id])
    expect(
      Result.getOrThrow(
        mayHaveRetainedFundableSourceProposal({
          chart: validChart,
          economics,
          protocol: defaultJevProtocolDocument,
          bidMicros: 100_000_000n,
        }),
      ),
    ).toBe(true)
  })

  test('rejects an incoherent consolidation and a quote that has not broken its high', () => {
    const input = fixture(source, retainedJevProtocolV41Document)
    const sameBar = { ...input.assessments, base: { ...input.assessments.base, last: input.assessments.base.first } }
    for (const changed of [
      { ...input, assessments: sameBar },
      { ...input, bidMicros: 103_000_000n },
    ]) {
      const result = Result.getOrThrow(makeEntryProposals(changed))
      expect(result.rejections).toContainEqual({
        setup: EntrySetup.BaseBreakout,
        reason: ProposalRejection.IncoherentStructure,
      })
      expect(result.proposals.some((proposal) => proposal.source.setup === EntrySetup.BaseBreakout)).toBe(false)
    }
  })

  test('rejects a crypto target that is above entry but fails after fees', () => {
    const input = fixture({
      ...source,
      symbol: 'ETH/USD',
      bars: source.bars.map((bar, index) => (index === 4 ? { ...bar, high: 104.5 } : bar)),
    })
    const result = Result.getOrThrow(makeEntryProposals(input))
    expect(result.proposals.some((proposal) => proposal.source.setup === EntrySetup.SupportRecovery)).toBe(false)
    expect(result.rejections).toContainEqual({ setup: EntrySetup.SupportRecovery, reason: ProposalRejection.Unfunded })
  })

  test('refuses foreign anchor identifiers and mismatched source hashes', () => {
    const input = fixture()
    for (const assessments of [
      { ...input.assessments, barsHash: 'f'.repeat(64) },
      {
        ...input.assessments,
        support: {
          ...input.assessments.support,
          anchor: { status: 'ASSESSED', barId: 'invented_bar', probability: 0.8 } as const,
        },
      },
    ])
      expect(Result.isFailure(makeEntryProposals({ ...input, assessments }))).toBe(true)
  })

  test('uses conservative source-price rounding without changing provider bar precision', () => {
    const input = fixture({
      ...source,
      bars: source.bars.map((bar, index) =>
        index === 0 ? { ...bar, low: 97.00000000000001 } : index === 4 ? { ...bar, high: 113 } : bar,
      ),
    })
    const result = Result.getOrThrow(makeEntryProposals(input))
    expect(result.proposals[0]?.stopPriceMicros).toBe('96990000')
    expect(input.chart.bars[0]?.low).toBe(97.00000000000001)
  })
})
