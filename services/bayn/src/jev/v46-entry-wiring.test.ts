import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { makeStrategyProtocolHashResult } from '../contracts'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { canonicalHashV1Result } from '../hash'
import { EquityCutFeed } from '../market-data/sip/provenance'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { JevBatchPlanVersion, JevCandidatePlanStatus, JevEntryExclusion } from './batch'
import { makeNativeChartEvidence } from './chart-evidence'
import { decideJevEntry } from './decision'
import { jevEntryEconomics } from './entry-economics'
import { EntrySetup, makeEntryProposals, ProposalRejection } from './entry-proposals'
import {
  evaluateFundedBuySizing,
  evaluateFundedSellSizing,
  maximumFundedBuyQuantities,
  maximumFundedSellQuantities,
} from './entry-sizing'
import { nativeJevBatchResult, nativeJevDecisionEvidence, nativeJevFixture } from './native.test-support'
import { makeJevObservation } from './observation'
import { retainedJevProtocolV45Document, jevBehaviorHash } from './protocol'
import {
  defaultEntrySizingMode,
  defaultRiskParitySizingPolicy,
  RiskParityBindingConstraint,
  RiskParityRejectionReason,
} from './risk-parity-sizing'
import { compileJevEntry, JevAwaitingEvidence, jevPricingQuery } from './runtime'
import { makeShortEntryProposals, ShortEntrySetup } from './short-entry'
import { shortNativeEntryFixture } from './short-entry.test-support'
import {
  defaultEntryPricingMode,
  defaultTradeAnchoredEntryPolicy,
  type TradeAnchoredProposalContext,
} from './trade-anchored-entry'
import { makeJevTradingSignalBatch } from './trading-signals'

const EXPECTED_V45_PARAMETER_HASH = '1356e848c46946a3899aaa304fa9db7fdbf9fc22e012bf73d00649e36ef36423'
const EXPECTED_V45_PROTOCOL_HASH = '462f3486a769f1cc5bfe17f8bde9f81c61213aee24ff4bf0230c56160ccf6dde'
const EXPECTED_V45_BEHAVIOR_HASH = '76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67'

const makeLongChartAndAssessments = (input: {
  readonly supportLow: number
  readonly resistanceHigh: number
  readonly lastClose: number
}) => {
  const chart = Result.getOrThrow(
    makeNativeChartEvidence({
      symbol: 'AAPL',
      windowEndAt: '2026-12-11T15:00:00.000Z',
      bars: [
        {
          minuteBeforeWindowEnd: 6,
          open: Math.max(input.lastClose - 0.5, input.supportLow),
          high: input.lastClose,
          low: input.supportLow,
          close: Math.max(input.lastClose - 0.1, input.supportLow),
          volume: 1500,
        },
        {
          minuteBeforeWindowEnd: 5,
          open: input.lastClose - 0.1,
          high: input.lastClose + 0.1,
          low: input.lastClose - 0.2,
          close: input.lastClose,
          volume: 1200,
        },
        {
          minuteBeforeWindowEnd: 4,
          open: input.lastClose,
          high: input.lastClose + 0.15,
          low: input.lastClose - 0.15,
          close: input.lastClose + 0.05,
          volume: 1100,
        },
        {
          minuteBeforeWindowEnd: 3,
          open: input.lastClose + 0.05,
          high: input.lastClose + 0.1,
          low: input.lastClose - 0.1,
          close: input.lastClose,
          volume: 1000,
        },
        {
          minuteBeforeWindowEnd: 2,
          open: input.lastClose,
          high: input.resistanceHigh,
          low: input.lastClose - 0.05,
          close: input.lastClose + 0.05,
          volume: 2000,
        },
        {
          minuteBeforeWindowEnd: 1,
          open: input.lastClose + 0.05,
          high: input.lastClose + 0.1,
          low: input.lastClose - 0.05,
          close: input.lastClose,
          volume: 1800,
        },
      ],
    }),
  )
  const assessed = (barId: string) => ({ status: 'ASSESSED' as const, barId, probability: 0.9 })
  const presence = { status: 'ASSESSED' as const, probability: 0.9 }
  const assessments = {
    schemaVersion: 'bayn.chart-assessments.v4' as const,
    symbol: chart.symbol,
    windowEndAt: chart.windowEndAt,
    barsHash: chart.barsHash,
    pngHash: chart.pngHash,
    support: { presence, anchor: assessed(chart.bars[0]!.id) },
    resistance: { presence, anchor: assessed(chart.bars[4]!.id) },
    base: { presence, first: { status: 'NOT_IDENTIFIED' as const }, last: { status: 'NOT_IDENTIFIED' as const } },
  }
  return { chart, assessments }
}

const makeShortChartAndAssessments = (input: {
  readonly resistanceHigh: number
  readonly supportLow: number
  readonly lastClose: number
}) => {
  const chart = Result.getOrThrow(
    makeNativeChartEvidence({
      symbol: 'AAPL',
      windowEndAt: '2026-12-11T15:00:00.000Z',
      bars: [
        {
          minuteBeforeWindowEnd: 6,
          open: input.lastClose,
          high: input.lastClose + 0.2,
          low: input.supportLow,
          close: input.lastClose - 0.1,
          volume: 1400,
        },
        {
          minuteBeforeWindowEnd: 5,
          open: input.lastClose,
          high: input.resistanceHigh,
          low: input.lastClose - 0.1,
          close: input.lastClose + 0.1,
          volume: 1600,
        },
        {
          minuteBeforeWindowEnd: 4,
          open: input.lastClose + 0.1,
          high: input.lastClose + 0.2,
          low: input.lastClose - 0.1,
          close: input.lastClose,
          volume: 1100,
        },
        {
          minuteBeforeWindowEnd: 3,
          open: input.lastClose,
          high: input.lastClose + 0.1,
          low: input.lastClose - 0.1,
          close: input.lastClose,
          volume: 1000,
        },
        {
          minuteBeforeWindowEnd: 2,
          open: input.lastClose,
          high: input.lastClose + 0.1,
          low: input.lastClose - 0.1,
          close: input.lastClose,
          volume: 1200,
        },
        {
          minuteBeforeWindowEnd: 1,
          open: input.lastClose,
          high: input.lastClose + 0.05,
          low: input.lastClose - 0.05,
          close: input.lastClose,
          volume: 1300,
        },
      ],
    }),
  )
  const assessed = (barId: string) => ({ status: 'ASSESSED' as const, barId, probability: 0.9 })
  const presence = { status: 'ASSESSED' as const, probability: 0.9 }
  const assessments = {
    schemaVersion: 'bayn.chart-assessments.v4' as const,
    symbol: chart.symbol,
    windowEndAt: chart.windowEndAt,
    barsHash: chart.barsHash,
    pngHash: chart.pngHash,
    support: { presence, anchor: assessed(chart.bars[0]!.id) },
    resistance: { presence, anchor: assessed(chart.bars[1]!.id) },
    base: { presence, first: { status: 'NOT_IDENTIFIED' as const }, last: { status: 'NOT_IDENTIFIED' as const } },
  }
  return { chart, assessments }
}

const makeCompiledEntryFixture = (overrides: {
  readonly bidPrice: number
  readonly askPrice: number
  readonly tradePrice?: number
  readonly tradeEventAt?: string
  readonly bidSize?: number
  readonly askSize?: number
  readonly quoteEventAt?: string
}) => {
  const fixture = nativeJevFixture(undefined, undefined, undefined, {
    ...retainedJevProtocolV45Document,
    candidateSymbols: ['AAPL'],
  })
  const retained = nativeJevDecisionEvidence(fixture)
  const batchPlan = Result.getOrThrow(
    makeJevTradingSignalBatch({
      observation: retained.observation,
      expiresAt: retained.batchPlan.expiresAt,
      planVersion: JevBatchPlanVersion.V8,
    }),
  )
  const decision = Result.getOrThrow(
    decideJevEntry({
      ...retained,
      batchPlan,
      batchResult: nativeJevBatchResult(batchPlan, retained.decidedAt),
    }),
  )
  const pricingAt = new Date(Date.parse(decision.decidedAt) + 100).toISOString()
  const query = Result.getOrThrow(
    jevPricingQuery(fixture.draft, fixture.protocol, fixture.snapshot.manifest.calendar, pricingAt, ['AAPL']),
  )
  const quoteAt = overrides.quoteEventAt ?? decision.decidedAt
  const tradeAt = overrides.tradeEventAt ?? decision.decidedAt
  const decisionSnapshotWithTrade =
    overrides.tradePrice === undefined
      ? fixture.snapshot
      : {
          ...fixture.snapshot,
          trades: fixture.snapshot.trades.map((trade) =>
            trade.symbol === 'AAPL'
              ? {
                  ...trade,
                  price: overrides.tradePrice!,
                  eventAt: tradeAt,
                  ingestedAt: tradeAt,
                }
              : trade,
          ),
        }
  const { snapshot: pricing } = streamingFixtureFromRaw(
    {
      ...fixture.snapshot,
      quotes: fixture.snapshot.quotes.map((quote) =>
        quote.symbol === 'AAPL'
          ? {
              ...quote,
              bidPrice: overrides.bidPrice,
              askPrice: overrides.askPrice,
              bidSize: overrides.bidSize ?? 100,
              askSize: overrides.askSize ?? 100,
              eventAt: quoteAt,
              ingestedAt: quoteAt,
            }
          : quote,
      ),
      trades: [],
    },
    query,
  )
  return { fixture: { ...fixture, snapshot: decisionSnapshotWithTrade }, decision, pricing }
}

describe('v45 bit-for-bit preservation regression proof', () => {
  test('bayn.jev.protocol.v45 retains exact parameterHash, protocolHash, behaviorHash, and default execution behavior', () => {
    expect(retainedJevProtocolV45Document.schemaVersion).toBe('bayn.jev.protocol.v45')
    const parameterHash = Result.getOrThrow(canonicalHashV1Result(retainedJevProtocolV45Document))
    const protocolHash = Result.getOrThrow(
      makeStrategyProtocolHashResult({
        name: 'jev',
        behaviorHash: jevBehaviorHash,
        parameterHash,
        parameterSchemaVersion: retainedJevProtocolV45Document.schemaVersion,
      }),
    )
    expect(parameterHash).toBe(EXPECTED_V45_PARAMETER_HASH)
    expect(protocolHash).toBe(EXPECTED_V45_PROTOCOL_HASH)
    expect(jevBehaviorHash).toBe(EXPECTED_V45_BEHAVIOR_HASH)

    // Default compileJevEntry without options matches explicit default modes bit-for-bit
    const { fixture, decision, pricing } = makeCompiledEntryFixture({
      bidPrice: 100.0,
      askPrice: 100.02,
      tradePrice: 100.01,
    })
    const baseline = Result.getOrThrow(compileJevEntry(decision, fixture.snapshot, pricing))
    const explicitDefaults = Result.getOrThrow(
      compileJevEntry(decision, fixture.snapshot, pricing, {
        sizingMode: defaultEntrySizingMode,
        pricingMode: defaultEntryPricingMode,
      }),
    )
    expect(explicitDefaults).toEqual(baseline)
    expect('tradeAnchoredDecisions' in baseline).toBe(false)
    expect('riskParityDecisions' in baseline).toBe(false)

    // Default v45 rejects a 25 bps wide IEX spread
    const wideSpread = makeCompiledEntryFixture({
      bidPrice: 99.9,
      askPrice: 100.15,
      tradePrice: 100.02,
    })
    expect(
      Result.isFailure(compileJevEntry(wideSpread.decision, wideSpread.fixture.snapshot, wideSpread.pricing)),
    ).toBe(true)
  })
})

describe('v46 opt-in risk-parity sizing wiring (entry-sizing, proposals, and compileJevEntry)', () => {
  test('scales wide-stop long proposals down to R = 12 bps risk budget and caps tight stops at w <= 20%', () => {
    const capitalMicros = '100000000000' // $100,000 equity -> 12 bps risk budget = $120.00 (120_000_000 micros)

    // Case A: Wide ~101 bps stop ($100.00 entry, $99.00 stop) -> risk-parity scales well below 20% equal-notional!
    const wideChart = makeLongChartAndAssessments({ supportLow: 99.01, resistanceHigh: 103.0, lastClose: 100.0 })
    const wideEcon = Result.getOrThrow(
      jevEntryEconomics({
        feeAt: wideChart.chart.windowEndAt,
        protocol: retainedJevProtocolV45Document,
        symbol: 'AAPL',
        bidMicros: 100_000_000n,
        askMicros: 100_020_000n,
        capitalMicros,
        cryptoFeeTier: null,
      }),
    )!

    const v45Wide = Result.getOrThrow(
      makeEntryProposals({
        chart: wideChart.chart,
        assessments: wideChart.assessments,
        economics: wideEcon,
        protocol: retainedJevProtocolV45Document,
        bidMicros: 100_000_000n,
      }),
    )
    const rpWide = Result.getOrThrow(
      makeEntryProposals({
        chart: wideChart.chart,
        assessments: wideChart.assessments,
        economics: wideEcon,
        protocol: retainedJevProtocolV45Document,
        bidMicros: 100_000_000n,
        capitalMicros,
        sizingMode: { mode: 'risk-parity' },
      }),
    )
    expect(v45Wide.proposals).toHaveLength(1)
    expect(rpWide.proposals).toHaveLength(1)
    const v45Qty = BigInt(v45Wide.proposals[0]!.funding.maximumQuantityAtoms)
    const rpProposal = rpWide.proposals[0]!
    const rpQty = BigInt(rpProposal.funding.maximumQuantityAtoms)
    expect(rpQty).toBeLessThan(v45Qty)
    expect(rpProposal.funding.maximumTargetWeight).toBeLessThan(0.2)
    // Unconditional BigInt risk budget invariant: qty * (entry - stop) / 1e9 <= 120_000_000 micros
    const effectiveStopDist = BigInt(rpProposal.maximumEntryPriceMicros) - BigInt(rpProposal.stopPriceMicros)
    const worstCaseStopLoss = (rpQty * effectiveStopDist) / 1_000_000_000n
    expect(worstCaseStopLoss).toBeLessThanOrEqual(120_000_000n)

    // Case B: Tight 30 bps stop ($100.00 entry, $99.70 stop) -> hits w = 20% MaxWeight cap
    const tightChart = makeLongChartAndAssessments({ supportLow: 99.71, resistanceHigh: 102.0, lastClose: 100.0 })
    const rpTight = Result.getOrThrow(
      makeEntryProposals({
        chart: tightChart.chart,
        assessments: tightChart.assessments,
        economics: wideEcon,
        protocol: retainedJevProtocolV45Document,
        bidMicros: 100_000_000n,
        capitalMicros,
        sizingMode: { mode: 'risk-parity' },
      }),
    )
    expect(rpTight.proposals).toHaveLength(1)
    expect(rpTight.proposals[0]!.funding.maximumQuantityAtoms).toBe(wideEcon.maximumQuantityAtoms)

    // Case C: Missing capitalMicros with risk-parity fails closed
    expect(
      Result.isFailure(
        makeEntryProposals({
          chart: wideChart.chart,
          assessments: wideChart.assessments,
          economics: wideEcon,
          protocol: retainedJevProtocolV45Document,
          bidMicros: 100_000_000n,
          sizingMode: { mode: 'risk-parity' },
        }),
      ),
    ).toBe(true)
  })

  test('enforces exact BigInt >= 15 bps post-drift effective stop floor in entry-sizing and compileJevEntry', () => {
    const { fixture, decision, pricing } = makeCompiledEntryFixture({
      bidPrice: 100.0,
      askPrice: 100.02,
      tradePrice: 100.01,
    })
    const plan = decision.exitPolicy.plans['AAPL']!
    const stopMicros = BigInt(plan.levels.stopPriceMicros)
    const capitalMicros = decision.evidence.observation.portfolio.brokerState.account.equityMicros

    // Drift live ask down to exactly 14 bps above stop (strictly > stop, so v45 equal-notional still admits,
    // while opt-in risk-parity post-drift >= 15 bps stop guard MUST fail closed!)
    const driftedAskMicros = (stopMicros * 10_000n) / 9_986n // ~14 bps above stop
    const driftedBidPrice = Number(driftedAskMicros - 10_000n) / 1_000_000
    const driftedAskPrice = Number(driftedAskMicros) / 1_000_000

    const sizing = Result.getOrThrow(
      evaluateFundedBuySizing({
        plans: { AAPL: plan },
        askPriceMicros: { AAPL: driftedAskMicros.toString() },
        targetWeights: { AAPL: 0.2 },
        capitalMicros,
        precision: fixture.protocol.executionModel.precision,
        sizingMode: { mode: 'risk-parity' },
      }),
    )
    expect(sizing.quantities['AAPL']).toBe('0')
    expect(sizing.riskParityDecisions['AAPL']?.admitted).toBe(false)
    expect(sizing.riskParityDecisions['AAPL']?.rejectionReasons).toEqual([
      RiskParityRejectionReason.EffectiveStopCollapsedBelowFloor,
    ])

    // Without risk-parity (v45 default), maximumFundedBuyQuantities still returns positive shares
    const v45Quantities = Result.getOrThrow(
      maximumFundedBuyQuantities({
        plans: { AAPL: plan },
        askPriceMicros: { AAPL: driftedAskMicros.toString() },
        targetWeights: { AAPL: 0.2 },
        capitalMicros,
        precision: fixture.protocol.executionModel.precision,
      }),
    )
    expect(BigInt(v45Quantities['AAPL'] ?? '0')).toBeGreaterThan(0n)

    // In compileJevEntry with risk-parity, post-drift stop collapse fails closed with JevAwaitingEvidence
    const driftedFixture = makeCompiledEntryFixture({
      bidPrice: driftedBidPrice,
      askPrice: driftedAskPrice,
      tradePrice: driftedAskPrice,
    })
    const compiledDrifted = compileJevEntry(
      driftedFixture.decision,
      driftedFixture.fixture.snapshot,
      driftedFixture.pricing,
      { sizingMode: { mode: 'risk-parity' } },
    )
    expect(Result.isFailure(compiledDrifted)).toBe(true)
    if (Result.isFailure(compiledDrifted)) {
      expect(compiledDrifted.failure).toBeInstanceOf(JevAwaitingEvidence)
      expect(compiledDrifted.failure).toMatchObject({
        readiness: DecisionReadinessReason.NoEligibleCandidate,
        message: expect.stringContaining('EFFECTIVE_STOP_COLLAPSED_BELOW_FLOOR'),
      })
    }

    // Exact BigInt boundary: 15.000000 bps passes while 14.999999 bps fails closed!
    if (plan.schemaVersion !== 'bayn.jev-funded-exit-plan.v4') {
      throw new Error('Expected long Jev funded exit plan')
    }
    const exact15BpsPlan = {
      ...plan,
      levels: {
        ...plan.levels,
        maximumEntryPriceMicros: '100000000',
        stopPriceMicros: '99850000', // exactly 15.000000 bps below $100.00
        stopLimitPriceMicros: '99800000',
      },
    }
    const exactPass = Result.getOrThrow(
      evaluateFundedBuySizing({
        plans: { AAPL: exact15BpsPlan },
        askPriceMicros: { AAPL: '100000000' },
        targetWeights: { AAPL: 0.2 },
        capitalMicros,
        precision: fixture.protocol.executionModel.precision,
        sizingMode: { mode: 'risk-parity' },
      }),
    )
    expect(exactPass.riskParityDecisions['AAPL']?.admitted).toBe(true)
    expect(BigInt(exactPass.quantities['AAPL'] ?? '0')).toBeGreaterThan(0n)

    const oneMicroBelow15Bps = Result.getOrThrow(
      evaluateFundedBuySizing({
        plans: { AAPL: exact15BpsPlan },
        askPriceMicros: { AAPL: '99999999' }, // 149_999 / 99_999_999 < 15 / 10_000
        targetWeights: { AAPL: 0.2 },
        capitalMicros,
        precision: fixture.protocol.executionModel.precision,
        sizingMode: { mode: 'risk-parity' },
      }),
    )
    expect(oneMicroBelow15Bps.quantities['AAPL']).toBe('0')
    expect(oneMicroBelow15Bps.riskParityDecisions['AAPL']?.admitted).toBe(false)
    expect(oneMicroBelow15Bps.riskParityDecisions['AAPL']?.rejectionReasons).toEqual([
      RiskParityRejectionReason.EffectiveStopCollapsedBelowFloor,
    ])

    // Healthy un-drifted quote compiles cleanly with risk-parity decision artifact attached
    const compiledHealthy = Result.getOrThrow(
      compileJevEntry(decision, fixture.snapshot, pricing, { sizingMode: { mode: 'risk-parity' } }),
    )
    expect(compiledHealthy.riskParityDecisions?.['AAPL']?.admitted).toBe(true)
    expect(
      [RiskParityBindingConstraint.RiskBudget, RiskParityBindingConstraint.MaxWeight].includes(
        compiledHealthy.riskParityDecisions!['AAPL']!.bindingConstraint,
      ),
    ).toBe(true)
  })

  test('sizes SHORT proposals and short execution quantities with risk-parity, bid-depth gate, and 15 bps stop guard', () => {
    const capitalMicros = '100000000000'
    // Wide ~150 bps short stop ($100.00 entry, $101.50 stop) -> risk-parity scales down from 199 shares to ~79 shares
    const wideShort = makeShortChartAndAssessments({ resistanceHigh: 101.49, supportLow: 97.0, lastClose: 100.0 })
    const v45Short = Result.getOrThrow(
      makeShortEntryProposals({
        chart: wideShort.chart,
        assessments: wideShort.assessments,
        protocol: retainedJevProtocolV45Document,
        bidMicros: 100_000_000n,
        askMicros: 100_020_000n,
        capitalMicros,
        displayedBidQuantityAtoms: 250_000_000_000n,
      }),
    )
    const rpShort = Result.getOrThrow(
      makeShortEntryProposals({
        chart: wideShort.chart,
        assessments: wideShort.assessments,
        protocol: retainedJevProtocolV45Document,
        bidMicros: 100_000_000n,
        askMicros: 100_020_000n,
        capitalMicros,
        // 100 shares displayed bid: fails equal-notional 20% (199 shares -> 50% < 90%),
        // but PASSES risk-parity (~75 shares -> 100 >= 90% of 75)!
        displayedBidQuantityAtoms: 100_000_000_000n,
        sizingMode: { mode: 'risk-parity' },
      }),
    )
    expect(v45Short).toHaveLength(1)
    expect(rpShort).toHaveLength(1)
    expect(rpShort[0]!.source.setup).toBe(ShortEntrySetup.ResistanceRejection)
    expect(BigInt(rpShort[0]!.funding.maximumQuantityAtoms)).toBeLessThan(
      BigInt(v45Short[0]!.funding.maximumQuantityAtoms),
    )

    // Short entry-sizing: thin bid-depth < 90% still zeroes allocation under risk-parity!
    const opening = Result.getOrThrow(shortNativeEntryFixture('jev-v46-rp-short', retainedJevProtocolV45Document))
    const shortPlan = opening.decision.exitPolicy.plans['AAPL']!
    const evaluatedShort = Result.getOrThrow(
      evaluateFundedSellSizing({
        bidPriceMicros: { AAPL: '100000000' },
        bidSize: { AAPL: 500 },
        targetWeights: { AAPL: -0.2 },
        capitalMicros,
        precision: retainedJevProtocolV45Document.executionModel.precision,
        plans: { AAPL: shortPlan },
        minimumBidDepthCoverageBps: 9_000,
        sizingMode: { mode: 'risk-parity', policy: defaultRiskParitySizingPolicy },
      }),
    )
    const fullTargetShares = Number(BigInt(evaluatedShort.quantities['AAPL'] ?? '0') / 1_000_000_000n)
    expect(fullTargetShares).toBeGreaterThan(0)
    const thinShort = Result.getOrThrow(
      maximumFundedSellQuantities({
        bidPriceMicros: { AAPL: '100000000' },
        bidSize: { AAPL: Math.max(1, Math.floor(fullTargetShares * 0.5)) },
        targetWeights: { AAPL: -0.2 },
        capitalMicros,
        precision: retainedJevProtocolV45Document.executionModel.precision,
        plans: { AAPL: shortPlan },
        minimumBidDepthCoverageBps: 9_000,
        sizingMode: { mode: 'risk-parity', policy: defaultRiskParitySizingPolicy },
      }),
    )
    expect(thinShort['AAPL']).toBe('0')
  })
})

describe('v46 opt-in trade-anchored entry pricing wiring (batch, proposals, compileJevEntry, and combined mode)', () => {
  test('recovers wide 25 bps IEX spread through batch, proposals, and compileJevEntry while rejecting >50 bps / drift / <15 bps stop', () => {
    const capitalMicros = '100000000000'

    // 1. Batch screening: 25 bps wide IEX spread is excluded in v45 default, admitted in opt-in trade-anchored mode
    const baseFixture = nativeJevFixture(undefined, undefined, undefined, {
      ...retainedJevProtocolV45Document,
      candidateSymbols: ['AAPL'],
    })
    const latestAaplBar = baseFixture.snapshot.bars
      .filter((bar) => bar.symbol === 'AAPL')
      .toSorted((left, right) => left.eventAt.localeCompare(right.eventAt))
      .at(-1)!
    const barClose = latestAaplBar.close
    const wideBid = Number((barClose * 0.9988).toFixed(2))
    const wideAsk = Number((barClose * 1.0013).toFixed(2))
    const wideBatchSnapshot = streamingFixtureFromRaw(
      {
        ...baseFixture.snapshot,
        quotes: baseFixture.snapshot.quotes.map((q) =>
          q.symbol === 'AAPL'
            ? {
                ...q,
                bidPrice: wideBid,
                askPrice: wideAsk,
                bidSize: 100,
                askSize: 100,
                eventAt: baseFixture.snapshot.manifest.observedAt,
                ingestedAt: baseFixture.snapshot.manifest.observedAt,
              }
            : q,
        ),
        trades: baseFixture.snapshot.trades.map((t) =>
          t.symbol === 'AAPL'
            ? {
                ...t,
                price: barClose,
                eventAt: baseFixture.snapshot.manifest.observedAt,
                ingestedAt: baseFixture.snapshot.manifest.observedAt,
              }
            : t,
        ),
      },
      baseFixture.query,
    ).snapshot
    const wideObs = Result.getOrThrow(
      makeJevObservation({
        ...baseFixture.input,
        snapshot: wideBatchSnapshot,
      }),
    ).payload
    const expiresAt = new Date(
      Date.parse(wideBatchSnapshot.manifest.observedAt) + baseFixture.protocol.inferenceValidityMs,
    ).toISOString()

    const v45Batch = Result.getOrThrow(
      makeJevTradingSignalBatch({
        observation: wideObs,
        expiresAt,
        planVersion: JevBatchPlanVersion.V8,
      }),
    )
    expect(v45Batch.candidates[0]).toMatchObject({
      symbol: 'AAPL',
      status: JevCandidatePlanStatus.Excluded,
      reason: JevEntryExclusion.Spread,
    })

    const v46Batch = Result.getOrThrow(
      makeJevTradingSignalBatch({
        observation: wideObs,
        expiresAt,
        planVersion: JevBatchPlanVersion.V8,
        pricingMode: { mode: 'trade-anchored' },
      }),
    )
    expect(v46Batch.candidates[0]).toMatchObject({
      symbol: 'AAPL',
      status: JevCandidatePlanStatus.Requested,
    })

    // 2. Long & Short Proposals under opt-in trade-anchored pricing on 25 bps wide IEX spread
    const tradeContext: TradeAnchoredProposalContext = {
      feed: EquityCutFeed.Iex,
      observedAt: '2026-12-11T15:00:05.000Z',
      quote: {
        bidPriceMicros: '99880000', // $99.88
        askPriceMicros: '100130000', // $100.13 (25 bps spread!)
        eventAt: '2026-12-11T15:00:04.000Z',
        ingestedAt: '2026-12-11T15:00:04.500Z',
      },
      freshTrade: {
        priceMicros: '100000000', // $100.00 inside [99.88, 100.13] and 0 bps from $100.00 bar close
        eventAt: '2026-12-11T15:00:04.000Z',
        ingestedAt: '2026-12-11T15:00:04.500Z',
      },
    }
    const longChart = makeLongChartAndAssessments({ supportLow: 99.01, resistanceHigh: 103.0, lastClose: 100.0 })
    const longEcon = Result.getOrThrow(
      jevEntryEconomics({
        feeAt: longChart.chart.windowEndAt,
        protocol: retainedJevProtocolV45Document,
        symbol: 'AAPL',
        bidMicros: 99_880_000n,
        askMicros: 100_130_000n,
        capitalMicros,
        cryptoFeeTier: null,
      }),
    )!
    const anchoredLong = Result.getOrThrow(
      makeEntryProposals({
        chart: longChart.chart,
        assessments: longChart.assessments,
        economics: longEcon,
        protocol: retainedJevProtocolV45Document,
        bidMicros: 99_880_000n,
        capitalMicros,
        pricingMode: { mode: 'trade-anchored' },
        sizingMode: { mode: 'risk-parity' },
        tradeAnchoredContext: tradeContext,
      }),
    )
    expect(anchoredLong.proposals).toHaveLength(1)
    // Anchored to freshTrade $100.00 + 5 bps = $100.05 (NOT the artificial $100.13 IEX ask!)
    expect(anchoredLong.proposals[0]!.maximumEntryPriceMicros).toBe('100050000')
    expect(anchoredLong.proposals[0]!.funding.maximumTargetWeight).toBeLessThan(0.2)

    // Short RESISTANCE_REJECTION proposal anchored to freshTrade $100.00 - 5 bps = $99.95 (NOT $99.88 wide IEX bid!)
    const shortChart = makeShortChartAndAssessments({ resistanceHigh: 101.0, supportLow: 97.5, lastClose: 100.0 })
    const anchoredShort = Result.getOrThrow(
      makeShortEntryProposals({
        chart: shortChart.chart,
        assessments: shortChart.assessments,
        protocol: retainedJevProtocolV45Document,
        bidMicros: 99_880_000n,
        askMicros: 100_130_000n,
        capitalMicros,
        displayedBidQuantityAtoms: 200_000_000_000n,
        pricingMode: { mode: 'trade-anchored' },
        sizingMode: { mode: 'risk-parity' },
        tradeAnchoredContext: tradeContext,
      }),
    )
    expect(anchoredShort).toHaveLength(1)
    expect(anchoredShort[0]!.minimumEntryPriceMicros).toBe('99950000')

    // Reject hair-trigger stop < 15 bps under trade-anchored proposal mode
    const hairTriggerChart = makeLongChartAndAssessments({ supportLow: 99.91, resistanceHigh: 102.0, lastClose: 100.0 })
    const rejectedHairTrigger = Result.getOrThrow(
      makeEntryProposals({
        chart: hairTriggerChart.chart,
        assessments: hairTriggerChart.assessments,
        economics: longEcon,
        protocol: retainedJevProtocolV45Document,
        bidMicros: 99_880_000n,
        capitalMicros,
        pricingMode: { mode: 'trade-anchored' },
        tradeAnchoredContext: tradeContext,
      }),
    )
    expect(rejectedHairTrigger.proposals).toHaveLength(0)
    expect(rejectedHairTrigger.rejections).toContainEqual({
      setup: EntrySetup.SupportRecovery,
      reason: ProposalRejection.InvalidPrices,
    })

    // 3. Combined compileJevEntry: wide 25 bps IEX spread + risk-parity sizing!
    const combinedFixture = makeCompiledEntryFixture({
      bidPrice: 99.88,
      askPrice: 100.13,
      tradePrice: 100.0,
    })
    const compiledCombined = Result.getOrThrow(
      compileJevEntry(combinedFixture.decision, combinedFixture.fixture.snapshot, combinedFixture.pricing, {
        pricingMode: { mode: 'trade-anchored', policy: defaultTradeAnchoredEntryPolicy },
        sizingMode: { mode: 'risk-parity', policy: defaultRiskParitySizingPolicy },
      }),
    )
    const taDecision = compiledCombined.tradeAnchoredDecisions?.['AAPL']
    const rpDecision = compiledCombined.riskParityDecisions?.['AAPL']
    expect(taDecision?.admitted).toBe(true)
    expect(taDecision?.recoveredFromWideIexSpread).toBe(true)
    expect(taDecision?.entryLimitPriceMicros).toBe('100050000')
    expect(compiledCombined.askPriceMicros['AAPL']).toBe('100050000')
    expect(compiledCombined.priceMicros['AAPL']).toBe('100050000')
    expect(rpDecision?.admitted).toBe(true)
    expect(BigInt(compiledCombined.maximumBuyQuantityAtoms['AAPL'] ?? '0')).toBeGreaterThan(0n)

    // Fail-closed compileJevEntry on > 50 bps spread ceiling, stale trade, and drifted trade (> 10 bps from bar close)
    const overCeiling = makeCompiledEntryFixture({ bidPrice: 99.7, askPrice: 100.3, tradePrice: 100.0 }) // 60 bps
    expect(
      compileJevEntry(overCeiling.decision, overCeiling.fixture.snapshot, overCeiling.pricing, {
        pricingMode: { mode: 'trade-anchored' },
      }),
    ).toMatchObject({
      _tag: 'Failure',
      failure: {
        readiness: DecisionReadinessReason.NoEligibleCandidate,
        message: expect.stringContaining('DISPLAYED_IEX_SPREAD_EXCEEDS_CEILING'),
      },
    })

    const driftedTrade = makeCompiledEntryFixture({ bidPrice: 99.88, askPrice: 100.25, tradePrice: 100.2 }) // +20 bps drift
    expect(
      compileJevEntry(driftedTrade.decision, driftedTrade.fixture.snapshot, driftedTrade.pricing, {
        pricingMode: { mode: 'trade-anchored' },
      }),
    ).toMatchObject({
      _tag: 'Failure',
      failure: {
        readiness: DecisionReadinessReason.NoEligibleCandidate,
        message: expect.stringContaining('TRADE_TO_BAR_CLOSE_DRIFT_EXCEEDS_CAP'),
      },
    })

    const staleTrade = makeCompiledEntryFixture({
      bidPrice: 99.88,
      askPrice: 100.13,
      tradePrice: 100.0,
      tradeEventAt: '2026-09-04T14:29:00.000Z', // > 10s stale
    })
    expect(
      compileJevEntry(staleTrade.decision, staleTrade.fixture.snapshot, staleTrade.pricing, {
        pricingMode: { mode: 'trade-anchored' },
      }),
    ).toMatchObject({
      _tag: 'Failure',
      failure: {
        readiness: DecisionReadinessReason.SnapshotStale,
        message: expect.stringContaining('STALE_TRADE'),
      },
    })

    // 4. SHORT (RESISTANCE_REJECTION) combined trade-anchored + risk-parity compileJevEntry on wide 25 bps IEX spread
    const shortOpening = Result.getOrThrow(
      shortNativeEntryFixture('jev-v46-short-combined', retainedJevProtocolV45Document),
    )
    const shortBar = shortOpening.snapshot.bars
      .filter((bar) => bar.symbol === 'AAPL')
      .toSorted((left, right) => left.eventAt.localeCompare(right.eventAt))
      .at(-1)!
    const shortClose = shortBar.close
    const shortWideBid = Number((shortClose * 0.9988).toFixed(2))
    const shortWideAsk = Number((shortClose * 1.0013).toFixed(2))
    const shortQuote = shortOpening.snapshot.latestQuotes['AAPL']!
    const shortPricingSnapshot = {
      ...shortOpening.snapshot,
      latestQuotes: {
        ...shortOpening.snapshot.latestQuotes,
        AAPL: {
          ...shortQuote,
          bidPrice: shortWideBid,
          askPrice: shortWideAsk,
          bidSize: 500,
          askSize: 500,
        },
      },
      trades: shortOpening.snapshot.trades.map((trade) =>
        trade.symbol === 'AAPL'
          ? {
              ...trade,
              price: shortClose,
              eventAt: shortOpening.snapshot.manifest.observedAt,
              ingestedAt: shortOpening.snapshot.manifest.observedAt,
            }
          : trade,
      ),
    }
    // Under v45 default, wide 25 bps spread fails closed
    expect(Result.isFailure(compileJevEntry(shortOpening.decision, shortOpening.snapshot, shortPricingSnapshot))).toBe(
      true,
    )
    // Under opt-in trade-anchored + risk-parity, wide spread recovers and sizes within risk budget
    const compiledShortCombined = Result.getOrThrow(
      compileJevEntry(shortOpening.decision, shortOpening.snapshot, shortPricingSnapshot, {
        pricingMode: { mode: 'trade-anchored' },
        sizingMode: { mode: 'risk-parity' },
      }),
    )
    expect(compiledShortCombined.tradeAnchoredDecisions?.['AAPL']?.admitted).toBe(true)
    expect(compiledShortCombined.tradeAnchoredDecisions?.['AAPL']?.recoveredFromWideIexSpread).toBe(true)
    expect(compiledShortCombined.bidPriceMicros['AAPL']).toBe(
      compiledShortCombined.tradeAnchoredDecisions!['AAPL']!.entryLimitPriceMicros!,
    )
    expect(compiledShortCombined.riskParityDecisions?.['AAPL']?.admitted).toBe(true)
    expect(BigInt(compiledShortCombined.maximumSellQuantityAtoms['AAPL'] ?? '0')).toBeGreaterThan(0n)
  })
})
