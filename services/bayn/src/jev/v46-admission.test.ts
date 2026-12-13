import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { makeStrategyProtocolHashResult } from '../contracts'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { OrderSide, OrderStatus, OrderType, TimeInForce, type Fill, type Order } from '../execution/contracts'
import { canonicalHashV1Result } from '../hash'
import { MarketKind } from '../instruments'
import { EquityCutFeed } from '../market-data/sip/provenance'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { JevBatchPlanVersion, JevCandidatePlanStatus, JevEntryExclusion } from './batch'
import { makeNativeChartEvidence } from './chart-evidence'
import { decideJevEntry, selectJevEntryCandidates } from './decision'
import { jevEntryEconomics } from './entry-economics'
import { deriveEntryDispositionForChart, evaluateEntrySourceFeasibility } from './entry-inference'
import { prepareEntryInferenceInput } from './entry-inference-input'
import { chartInferenceFixture } from './entry-inference.test-support'
import {
  EntrySetup,
  ProposalRejection,
  hasRequiredRewardRiskRatio,
  makeEntryProposals,
  minimumProtectiveStopDistanceBps,
} from './entry-proposals'
import { makeEntryJudgmentRequest } from './entry-questions'
import {
  evaluateFundedBuySizing,
  evaluateFundedSellSizing,
  maximumFundedBuyQuantities,
  maximumFundedSellQuantities,
} from './entry-sizing'
import { nativeJevBatchResult, nativeJevDecisionEvidence, nativeJevFixture } from './native.test-support'
import { makeJevObservation } from './observation'
import { decodeJevPortfolio, JevPurpose } from './portfolio'
import {
  decodeJevProtocol,
  retainedJevProtocolV46Document,
  jevBehaviorHash,
  retainedJevProtocolV44Document,
  retainedJevProtocolV45Document,
  type JevProtocolMaterial,
} from './protocol'
import {
  defaultRiskParitySizingPolicy,
  RiskParityBindingConstraint,
  RiskParityRejectionReason,
} from './risk-parity-sizing'
import { compileJevEntry, JevAwaitingEvidence, jevPricingQuery } from './runtime'
import {
  deriveSessionStoppedSides,
  isSideInPostStopCooldown,
  postStopCooldownWindowForProtocol,
  symbolPostStopCooldownSides,
} from './session-stop-cooldown'
import { ShortEntrySetup, allowsShortBaseBreakdown, isShortPayoffFunded, makeShortEntryProposals } from './short-entry'
import { shortNativeEntryFixture } from './short-entry.test-support'
import { assessPreparedChart, makeInitialChartStageRequest } from './staged-chart-questions'
import { stageResponseIdentity } from './staged-checkpoint'
import type { TradeAnchoredProposalContext } from './trade-anchored-entry'
import {
  jevTradeAnchoredQuoteExclusion,
  makeJevTradingSignalBatch,
  makeJevTradingSignalRequest,
} from './trading-signals'

const EXPECTED_V46_BEHAVIOR_HASH = '76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67'
const EXPECTED_V46_PARAMETER_HASH = '541fdfbd605f4c02262c0bab214209d1cd00588d3c2e85d96f19bc502a7fcdcb'
const EXPECTED_V46_PROTOCOL_HASH = 'd066459dba810cb630f2dc5047a2130775a44662a1f8c989ac7edad60a3f6adb'
const EXPECTED_V45_PARAMETER_HASH = '1356e848c46946a3899aaa304fa9db7fdbf9fc22e012bf73d00649e36ef36423'
const EXPECTED_V45_PROTOCOL_HASH = '462f3486a769f1cc5bfe17f8bde9f81c61213aee24ff4bf0230c56160ccf6dde'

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
          high: input.lastClose + 0.05,
          low: input.supportLow,
          close: input.lastClose - 0.02,
          volume: 1400,
        },
        {
          minuteBeforeWindowEnd: 5,
          open: input.lastClose,
          high: input.resistanceHigh,
          low: input.lastClose - 0.05,
          close: input.lastClose + 0.02,
          volume: 1600,
        },
        {
          minuteBeforeWindowEnd: 4,
          open: input.lastClose,
          high: input.lastClose + 0.05,
          low: input.lastClose - 0.05,
          close: input.lastClose,
          volume: 1100,
        },
        {
          minuteBeforeWindowEnd: 3,
          open: input.lastClose,
          high: input.lastClose + 0.05,
          low: input.lastClose - 0.05,
          close: input.lastClose,
          volume: 1000,
        },
        {
          minuteBeforeWindowEnd: 2,
          open: input.lastClose,
          high: input.lastClose + 0.05,
          low: input.lastClose - 0.05,
          close: input.lastClose,
          volume: 1200,
        },
        {
          minuteBeforeWindowEnd: 1,
          open: input.lastClose,
          high: input.lastClose + 0.02,
          low: input.lastClose - 0.02,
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

const makeV46CompiledEntryFixture = (overrides: {
  readonly protocol?: JevProtocolMaterial
  readonly bidPrice: number
  readonly askPrice: number
  readonly tradePrice?: number | null
  readonly tradeEventAt?: string
  readonly bidSize?: number
  readonly askSize?: number
  readonly quoteEventAt?: string
}) => {
  const protocolDoc = overrides.protocol ?? retainedJevProtocolV46Document
  const fixture = nativeJevFixture(undefined, undefined, undefined, {
    ...protocolDoc,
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
      : overrides.tradePrice === null
        ? { ...fixture.snapshot, trades: fixture.snapshot.trades.filter((trade) => trade.symbol !== 'AAPL') }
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

describe('bayn.jev.protocol.v46 protocol identity and all 4 admission rules', () => {
  test('Rule 1 & Identity: v46 compiles deterministic hashes, sets 45m hold, and retains v44 & v45 immutable', () => {
    const v46 = Result.getOrThrow(decodeJevProtocol(retainedJevProtocolV46Document))
    const v45 = Result.getOrThrow(decodeJevProtocol(retainedJevProtocolV45Document))
    const v44 = Result.getOrThrow(decodeJevProtocol(retainedJevProtocolV44Document))

    expect(v46.schemaVersion).toBe('bayn.jev.protocol.v46')
    expect(v46.horizonMinutes).toBe(45)
    expect(v46.maximumHoldingMinutes).toBe(45)
    expect(v46.lookbackMinutes).toEqual({ equity: 30, crypto: 120 })
    expect(minimumProtectiveStopDistanceBps(v46)).toBe(15n)

    const v46ParamHash = Result.getOrThrow(canonicalHashV1Result(v46))
    const v46ProtoHash = Result.getOrThrow(
      makeStrategyProtocolHashResult({
        name: 'jev',
        behaviorHash: jevBehaviorHash,
        parameterHash: v46ParamHash,
        parameterSchemaVersion: v46.schemaVersion,
      }),
    )
    expect(jevBehaviorHash).toBe(EXPECTED_V46_BEHAVIOR_HASH)
    expect(v46ParamHash).toBe(EXPECTED_V46_PARAMETER_HASH)
    expect(v46ProtoHash).toBe(EXPECTED_V46_PROTOCOL_HASH)

    // Retained v45 & v44 identities stay bit-for-bit immutable
    const v45ParamHash = Result.getOrThrow(canonicalHashV1Result(v45))
    const v45ProtoHash = Result.getOrThrow(
      makeStrategyProtocolHashResult({
        name: 'jev',
        behaviorHash: jevBehaviorHash,
        parameterHash: v45ParamHash,
        parameterSchemaVersion: v45.schemaVersion,
      }),
    )
    expect(v45ParamHash).toBe(EXPECTED_V45_PARAMETER_HASH)
    expect(v45ProtoHash).toBe(EXPECTED_V45_PROTOCOL_HASH)
    expect(v44.horizonMinutes).toBe(15)

    // Holding invariants fail closed
    expect(
      Result.isFailure(
        decodeJevProtocol({ ...retainedJevProtocolV46Document, horizonMinutes: 61, maximumHoldingMinutes: 61 }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeJevProtocol({ ...retainedJevProtocolV46Document, horizonMinutes: 15, maximumHoldingMinutes: 45 }),
      ),
    ).toBe(true)
  })

  test('Rule 2A: v46 replaces v45 SHORT modeled_rr >= 1.20 starvation with exact-BigInt [0.25, 0.50) dead-zone exclusion on both LONG & SHORT', () => {
    // Exact BigInt boundaries: [2500, 5000) bps rejected, < 2500 and >= 5000 admitted for equity LONG and SHORT
    for (const side of ['long', 'short'] as const) {
      expect(
        hasRequiredRewardRiskRatio(retainedJevProtocolV46Document, MarketKind.Equity, 24_999n, 100_000n, side),
      ).toBe(true)
      expect(
        hasRequiredRewardRiskRatio(retainedJevProtocolV46Document, MarketKind.Equity, 25_000n, 100_000n, side),
      ).toBe(false)
      expect(
        hasRequiredRewardRiskRatio(retainedJevProtocolV46Document, MarketKind.Equity, 45_810n, 100_000n, side),
      ).toBe(false)
      expect(
        hasRequiredRewardRiskRatio(retainedJevProtocolV46Document, MarketKind.Equity, 49_999n, 100_000n, side),
      ).toBe(false)
      expect(
        hasRequiredRewardRiskRatio(retainedJevProtocolV46Document, MarketKind.Equity, 50_000n, 100_000n, side),
      ).toBe(true)
      expect(
        hasRequiredRewardRiskRatio(retainedJevProtocolV46Document, MarketKind.Equity, 57_000n, 100_000n, side),
      ).toBe(true)
    }

    // Crypto retains >= 1.20 floor
    expect(
      hasRequiredRewardRiskRatio(retainedJevProtocolV46Document, MarketKind.Crypto, 119_999n, 100_000n, 'long'),
    ).toBe(false)
    expect(
      hasRequiredRewardRiskRatio(retainedJevProtocolV46Document, MarketKind.Crypto, 120_000n, 100_000n, 'long'),
    ).toBe(true)

    // Retained v45 still enforces SHORT >= 1.20, whereas v46 admits healthy 0.57 modeled_rr short!
    expect(isShortPayoffFunded(retainedJevProtocolV45Document, 57_000n, -100_000n)).toBe(false)
    expect(isShortPayoffFunded(retainedJevProtocolV46Document, 57_000n, -100_000n)).toBe(true)

    // Real proposal proof: healthy plan_rr ≈ 1.50 / modeled_rr ≈ 0.57 short (bid=100.00, ask=100.02, stop=100.20, target=99.70)
    // After 5bp drift + 5bp entry slip + 5bp stop-limit slip (~15 bps buffer):
    // minimumEntry ≈ 99.90, stopLimit ≈ 100.25 -> modeledLoss ≈ $0.35/sh, modeledGain ≈ $0.20/sh -> modeled_rr ≈ 0.571!
    const capitalMicros = '100000000000'
    const healthyShortChart = makeShortChartAndAssessments({
      resistanceHigh: 100.19,
      supportLow: 99.69,
      lastClose: 100.0,
    })
    const v45Starved = Result.getOrThrow(
      makeShortEntryProposals({
        chart: healthyShortChart.chart,
        assessments: healthyShortChart.assessments,
        protocol: retainedJevProtocolV45Document,
        bidMicros: 100_000_000n,
        askMicros: 100_020_000n,
        capitalMicros,
        displayedBidQuantityAtoms: 500_000_000_000n,
      }),
    )
    const v46Admitted = Result.getOrThrow(
      makeShortEntryProposals({
        chart: healthyShortChart.chart,
        assessments: healthyShortChart.assessments,
        protocol: retainedJevProtocolV46Document,
        bidMicros: 100_000_000n,
        askMicros: 100_020_000n,
        capitalMicros,
        displayedBidQuantityAtoms: 500_000_000_000n,
      }),
    )
    expect(v45Starved).toEqual([])
    expect(v46Admitted).toHaveLength(1)
    expect(v46Admitted[0]!.source.setup).toBe(ShortEntrySetup.ResistanceRejection)
    const shortGain = BigInt(v46Admitted[0]!.funding.estimatedTargetPnlMicros)
    const shortLoss = -BigInt(v46Admitted[0]!.funding.estimatedStopPnlMicros)
    const shortRrBps = (shortGain * 10_000n) / shortLoss
    expect(shortRrBps).toBeGreaterThanOrEqual(5_000n)
    expect(shortRrBps).toBeLessThan(12_000n)

    // Real proposal dead-zone rejection on SHORT: modeled_rr ≈ 0.35 in [0.25, 0.50) -> rejected in v46!
    const deadZoneShortChart = makeShortChartAndAssessments({
      resistanceHigh: 100.39, // stop=100.40, stopLimit=100.45 -> loss ≈ $0.55/sh
      supportLow: 99.69, // target=99.70 -> gain ≈ $0.20/sh -> modeled_rr ≈ 0.36 in [0.25, 0.50)
      lastClose: 100.0,
    })
    expect(
      Result.getOrThrow(
        makeShortEntryProposals({
          chart: deadZoneShortChart.chart,
          assessments: deadZoneShortChart.assessments,
          protocol: retainedJevProtocolV46Document,
          bidMicros: 100_000_000n,
          askMicros: 100_020_000n,
          capitalMicros,
          displayedBidQuantityAtoms: 500_000_000_000n,
        }),
      ),
    ).toEqual([])

    // Real proposal dead-zone rejection on LONG: modeled_rr ≈ 0.40 in [0.25, 0.50) -> rejected in v46, admitted in v45!
    const deadZoneLongChart = makeLongChartAndAssessments({
      supportLow: 99.01, // stop=99.00, stopLimit=98.95 -> loss ≈ $1.15/sh from entry $100.10
      resistanceHigh: 100.56, // target=100.55 -> gain ≈ $0.45/sh -> modeled_rr ≈ 0.39 in [0.25, 0.50)
      lastClose: 100.0,
    })
    const longEconV46 = Result.getOrThrow(
      jevEntryEconomics({
        feeAt: deadZoneLongChart.chart.windowEndAt,
        protocol: retainedJevProtocolV46Document,
        symbol: 'AAPL',
        bidMicros: 100_000_000n,
        askMicros: 100_000_000n,
        capitalMicros,
        cryptoFeeTier: null,
      }),
    )!
    const longEconV45 = Result.getOrThrow(
      jevEntryEconomics({
        feeAt: deadZoneLongChart.chart.windowEndAt,
        protocol: retainedJevProtocolV45Document,
        symbol: 'AAPL',
        bidMicros: 100_000_000n,
        askMicros: 100_000_000n,
        capitalMicros,
        cryptoFeeTier: null,
      }),
    )!
    const v46DeadZoneLong = Result.getOrThrow(
      makeEntryProposals({
        chart: deadZoneLongChart.chart,
        assessments: deadZoneLongChart.assessments,
        economics: longEconV46,
        protocol: retainedJevProtocolV46Document,
        bidMicros: 100_000_000n,
        capitalMicros,
      }),
    )
    expect(v46DeadZoneLong.proposals).toEqual([])
    expect(v46DeadZoneLong.rejections).toContainEqual({
      setup: EntrySetup.SupportRecovery,
      reason: ProposalRejection.Unfunded,
    })
    const v45DeadZoneLong = Result.getOrThrow(
      makeEntryProposals({
        chart: deadZoneLongChart.chart,
        assessments: deadZoneLongChart.assessments,
        economics: longEconV45,
        protocol: retainedJevProtocolV45Document,
        bidMicros: 100_000_000n,
      }),
    )
    expect(v45DeadZoneLong.proposals.map((p) => p.source.setup)).toEqual([EntrySetup.SupportRecovery])

    // BASE_BREAKDOWN remains excluded in v46 and G1 >= 90% short bid-depth gate remains enforced
    expect(allowsShortBaseBreakdown(retainedJevProtocolV46Document)).toBe(false)
    expect(
      Result.getOrThrow(
        makeShortEntryProposals({
          chart: healthyShortChart.chart,
          assessments: healthyShortChart.assessments,
          protocol: retainedJevProtocolV46Document,
          bidMicros: 100_000_000n,
          askMicros: 100_020_000n,
          capitalMicros,
        }),
      ),
    ).toEqual([])
    const targetShares = BigInt(v46Admitted[0]!.funding.maximumQuantityAtoms) / 1_000_000_000n
    const thinShares = ((targetShares * 9n) / 10n - 1n) * 1_000_000_000n
    expect(
      Result.getOrThrow(
        makeShortEntryProposals({
          chart: healthyShortChart.chart,
          assessments: healthyShortChart.assessments,
          protocol: retainedJevProtocolV46Document,
          bidMicros: 100_000_000n,
          askMicros: 100_020_000n,
          capitalMicros,
          displayedBidQuantityAtoms: thinShares,
        }),
      ),
    ).toEqual([])
  })

  test('Rule 2B: v46 enforces bounded 15m (900,000ms) post-stop cooldown, admits after expiry, and fails closed on missing/future stoppedAt', () => {
    const accountId = 'acct-v46-cooldown'
    const orders: readonly Order[] = [
      {
        schemaVersion: 'bayn.order.v3',
        accountId,
        brokerOrderId: 'stop-long-intc-early',
        clientOrderId: 'c1',
        symbol: 'INTC',
        side: OrderSide.Sell,
        orderType: OrderType.StopLimit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: '100000000000',
        filledQuantityAtoms: '100000000000',
        limitPriceMicros: '21000000',
        stopPriceMicros: '21010000',
        status: OrderStatus.Filled,
        observedAt: '2026-12-11T15:10:00.000Z',
      },
      {
        schemaVersion: 'bayn.order.v3',
        accountId,
        brokerOrderId: 'stop-long-intc-latest',
        clientOrderId: 'c2',
        symbol: 'INTC',
        side: OrderSide.Sell,
        orderType: OrderType.StopLimit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: '100000000000',
        filledQuantityAtoms: '100000000000',
        limitPriceMicros: '21000000',
        stopPriceMicros: '21010000',
        status: OrderStatus.Filled,
        observedAt: '2026-12-11T15:25:00.000Z',
      },
    ]
    const fills: readonly Fill[] = [
      {
        schemaVersion: 'bayn.fill.v2',
        accountId,
        fillId: 'f1',
        brokerOrderId: 'stop-long-intc-early',
        clientOrderId: 'c1',
        symbol: 'INTC',
        side: OrderSide.Sell,
        quantityAtoms: '100000000000',
        priceAtoms: '21005000000',
        feeMicros: '0',
        occurredAt: '2026-12-11T15:05:00.000Z',
      },
      {
        schemaVersion: 'bayn.fill.v2',
        accountId,
        fillId: 'f2',
        brokerOrderId: 'stop-long-intc-latest',
        clientOrderId: 'c2',
        symbol: 'INTC',
        side: OrderSide.Sell,
        quantityAtoms: '100000000000',
        priceAtoms: '21005000000',
        feeMicros: '0',
        occurredAt: '2026-12-11T15:20:00.000Z',
      },
    ]

    // deriveSessionStoppedSides records the latest same-session STOP_LIMIT timestamp
    const stopped = deriveSessionStoppedSides({ orders, fills, sessionDate: '2026-12-11' })
    expect(stopped).toEqual([{ symbol: 'INTC', side: 'LONG', stoppedAt: '2026-12-11T15:20:00.000Z' }])

    // 1ms before 15m expiry (15:34:59.999Z) -> BLOCKED in v46
    const beforeExpiryWindow = postStopCooldownWindowForProtocol(
      retainedJevProtocolV46Document,
      '2026-12-11T15:34:59.999Z',
    )
    expect(isSideInPostStopCooldown(stopped, 'INTC', 'LONG', beforeExpiryWindow)).toBe(true)
    expect(isSideInPostStopCooldown(stopped, 'INTC', 'SHORT', beforeExpiryWindow)).toBe(false)
    expect(symbolPostStopCooldownSides(stopped, 'INTC', beforeExpiryWindow)).toEqual(['LONG'])

    // Exact 15m expiry (900_000ms -> 15:35:00.000Z) -> ADMITTED in v46!
    const atExpiryWindow = postStopCooldownWindowForProtocol(retainedJevProtocolV46Document, '2026-12-11T15:35:00.000Z')
    expect(isSideInPostStopCooldown(stopped, 'INTC', 'LONG', atExpiryWindow)).toBe(false)
    expect(symbolPostStopCooldownSides(stopped, 'INTC', atExpiryWindow)).toEqual([])

    // Retained v45 STILL blocks after 15m (full-session lockout preserved)
    const v45Window = postStopCooldownWindowForProtocol(retainedJevProtocolV45Document, '2026-12-11T15:35:00.000Z')
    expect(v45Window).toBeUndefined()
    expect(isSideInPostStopCooldown(stopped, 'INTC', 'LONG', v45Window)).toBe(true)

    // Fail-closed in v46 when stoppedAt is missing or future-dated
    const missingStoppedAt = [{ symbol: 'INTC', side: 'LONG' as const }]
    expect(isSideInPostStopCooldown(missingStoppedAt, 'INTC', 'LONG', atExpiryWindow)).toBe(true)
    const futureWindow = postStopCooldownWindowForProtocol(retainedJevProtocolV46Document, '2026-12-11T15:19:59.999Z')
    expect(isSideInPostStopCooldown(stopped, 'INTC', 'LONG', futureWindow)).toBe(true)

    // End-to-end batch & selectJevEntryCandidates proof: within 15m excludes AAPL; at >= 15m admits AAPL!
    const native = nativeJevFixture(
      JevPurpose.Entry,
      undefined,
      accountId,
      retainedJevProtocolV46Document,
      undefined,
      undefined,
      undefined,
      true,
      true,
      true,
    )
    const observedAt = native.observation.payload.observedAt
    const observedMs = Date.parse(observedAt)
    const activeStopAt = new Date(observedMs - 899_000).toISOString() // 14m59s ago -> active!
    const expiredStopAt = new Date(observedMs - 900_000).toISOString() // exactly 15m00s ago -> expired!

    const activeCooldownPortfolio = Result.getOrThrow(
      decodeJevPortfolio({
        purpose: JevPurpose.Entry,
        brokerState: native.portfolio.brokerState,
        sessionStoppedSides: [{ symbol: 'AAPL', side: 'LONG', stoppedAt: activeStopAt }],
      }),
    )
    const obsActive = Result.getOrThrow(
      makeJevObservation({ ...native.input, portfolio: activeCooldownPortfolio }),
    ).payload
    const batchActive = Result.getOrThrow(
      makeJevTradingSignalBatch({
        observation: obsActive,
        expiresAt: new Date(observedMs + native.protocol.inferenceValidityMs).toISOString(),
        planVersion: JevBatchPlanVersion.V8,
      }),
    )
    expect(batchActive.candidates.find((c) => c.symbol === 'AAPL')).toMatchObject({
      symbol: 'AAPL',
      status: JevCandidatePlanStatus.Excluded,
      reason: JevEntryExclusion.PostStopCooldown,
    })

    const expiredCooldownPortfolio = Result.getOrThrow(
      decodeJevPortfolio({
        purpose: JevPurpose.Entry,
        brokerState: native.portfolio.brokerState,
        sessionStoppedSides: [{ symbol: 'AAPL', side: 'LONG', stoppedAt: expiredStopAt }],
      }),
    )
    const obsExpired = Result.getOrThrow(
      makeJevObservation({ ...native.input, portfolio: expiredCooldownPortfolio }),
    ).payload
    const batchExpired = Result.getOrThrow(
      makeJevTradingSignalBatch({
        observation: obsExpired,
        expiresAt: new Date(observedMs + native.protocol.inferenceValidityMs).toISOString(),
        planVersion: JevBatchPlanVersion.V8,
      }),
    )
    expect(batchExpired.candidates.find((c) => c.symbol === 'AAPL')).toMatchObject({
      symbol: 'AAPL',
      status: JevCandidatePlanStatus.Requested,
    })

    // Defense-in-depth in selectJevEntryCandidates also honors 15m boundary on SHORT
    const shortOpening = Result.getOrThrow(
      shortNativeEntryFixture('jev-v46-cooldown-defense', retainedJevProtocolV46Document),
    )
    const shortObsMs = Date.parse(shortOpening.snapshot.manifest.observedAt)
    const shortActivePortfolio = Result.getOrThrow(
      decodeJevPortfolio({
        purpose: JevPurpose.Entry,
        brokerState: shortOpening.portfolio.brokerState,
        sessionStoppedSides: [
          { symbol: 'AAPL', side: 'SHORT', stoppedAt: new Date(shortObsMs - 300_000).toISOString() },
        ],
      }),
    )
    const shortExpiredPortfolio = Result.getOrThrow(
      decodeJevPortfolio({
        purpose: JevPurpose.Entry,
        brokerState: shortOpening.portfolio.brokerState,
        sessionStoppedSides: [
          { symbol: 'AAPL', side: 'SHORT', stoppedAt: new Date(shortObsMs - 900_000).toISOString() },
        ],
      }),
    )
    const inferences = shortOpening.batchResult.candidates
      .filter((c) => c.status === 'RESOLVED' && c.receipt?.outcome.status === 'COMPLETED')
      .map((c) => {
        if (c.status !== 'RESOLVED' || c.receipt?.outcome.status !== 'COMPLETED') throw new Error('Expected completed')
        return { symbol: c.symbol, requestId: c.requestId, inference: c.receipt.outcome.completion }
      })
    const requested = shortOpening.batchPlan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested)
    expect(
      Result.getOrThrow(
        selectJevEntryCandidates(
          { snapshot: shortOpening.snapshot, protocol: shortOpening.protocol, portfolio: shortActivePortfolio },
          inferences,
          requested,
        ),
      ).selected,
    ).toEqual([])
    expect(
      Result.getOrThrow(
        selectJevEntryCandidates(
          { snapshot: shortOpening.snapshot, protocol: shortOpening.protocol, portfolio: shortExpiredPortfolio },
          inferences,
          requested,
        ),
      ).selected.map((s) => s.symbol),
    ).toEqual(['AAPL'])
  })

  test('Rule 3: v46 defaults equity entries to Risk-Parity 12 bps sizing and >= 15 bps post-drift effective stop floor', () => {
    const capitalMicros = '100000000000' // $100,000 -> 12 bps risk budget = $120 (120_000_000 micros)
    const wideLong = makeLongChartAndAssessments({ supportLow: 99.01, resistanceHigh: 103.0, lastClose: 100.0 })
    const econV46 = Result.getOrThrow(
      jevEntryEconomics({
        feeAt: wideLong.chart.windowEndAt,
        protocol: retainedJevProtocolV46Document,
        symbol: 'AAPL',
        bidMicros: 100_000_000n,
        askMicros: 100_020_000n,
        capitalMicros,
        cryptoFeeTier: null,
      }),
    )!
    const econV45 = Result.getOrThrow(
      jevEntryEconomics({
        feeAt: wideLong.chart.windowEndAt,
        protocol: retainedJevProtocolV45Document,
        symbol: 'AAPL',
        bidMicros: 100_000_000n,
        askMicros: 100_020_000n,
        capitalMicros,
        cryptoFeeTier: null,
      }),
    )!

    // Default v46 (NO sizingMode option) scales down to 12 bps risk budget; v45 stays on equal-notional 20%
    const v46Long = Result.getOrThrow(
      makeEntryProposals({
        chart: wideLong.chart,
        assessments: wideLong.assessments,
        economics: econV46,
        protocol: retainedJevProtocolV46Document,
        bidMicros: 100_000_000n,
        capitalMicros,
      }),
    )
    const v45Long = Result.getOrThrow(
      makeEntryProposals({
        chart: wideLong.chart,
        assessments: wideLong.assessments,
        economics: econV45,
        protocol: retainedJevProtocolV45Document,
        bidMicros: 100_000_000n,
      }),
    )
    expect(v46Long.proposals).toHaveLength(1)
    expect(v45Long.proposals).toHaveLength(1)
    const v46Prop = v46Long.proposals[0]!
    expect(BigInt(v46Prop.funding.maximumQuantityAtoms)).toBeLessThan(
      BigInt(v45Long.proposals[0]!.funding.maximumQuantityAtoms),
    )
    expect(v46Prop.funding.maximumTargetWeight).toBeLessThan(0.2)
    const effectiveStopDist = BigInt(v46Prop.maximumEntryPriceMicros) - BigInt(v46Prop.stopPriceMicros)
    expect((BigInt(v46Prop.funding.maximumQuantityAtoms) * effectiveStopDist) / 1_000_000_000n).toBeLessThanOrEqual(
      120_000_000n,
    )

    // Tight 30 bps stop ($100.00 entry, $99.70 stop) hits w = 20% MaxWeight cap
    const tightChart = makeLongChartAndAssessments({ supportLow: 99.71, resistanceHigh: 102.0, lastClose: 100.0 })
    const v46TightLong = Result.getOrThrow(
      makeEntryProposals({
        chart: tightChart.chart,
        assessments: tightChart.assessments,
        economics: econV46,
        protocol: retainedJevProtocolV46Document,
        bidMicros: 100_000_000n,
        capitalMicros,
      }),
    )
    expect(v46TightLong.proposals).toHaveLength(1)
    expect(v46TightLong.proposals[0]!.funding.maximumQuantityAtoms).toBe(econV46.maximumQuantityAtoms)

    // Missing capitalMicros under v46 risk-parity fails closed
    expect(
      Result.isFailure(
        makeEntryProposals({
          chart: wideLong.chart,
          assessments: wideLong.assessments,
          economics: econV46,
          protocol: retainedJevProtocolV46Document,
          bidMicros: 100_000_000n,
        }),
      ),
    ).toBe(true)

    // Default v46 compileJevEntry enforces risk-parity + >= 15 bps post-drift effective stop floor!
    const healthy = makeV46CompiledEntryFixture({ bidPrice: 100.0, askPrice: 100.02, tradePrice: null })
    const compiledHealthy = Result.getOrThrow(
      compileJevEntry(healthy.decision, healthy.fixture.snapshot, healthy.pricing),
    )
    expect(compiledHealthy.riskParityDecisions?.['AAPL']?.admitted).toBe(true)
    expect(
      [RiskParityBindingConstraint.RiskBudget, RiskParityBindingConstraint.MaxWeight].includes(
        compiledHealthy.riskParityDecisions!['AAPL']!.bindingConstraint,
      ),
    ).toBe(true)
    expect(BigInt(compiledHealthy.maximumBuyQuantityAtoms['AAPL'] ?? '0')).toBeGreaterThan(0n)

    // Default v45 compileJevEntry preserves equal-notional without attaching v46 decision artifacts
    const v45Healthy = makeV46CompiledEntryFixture({
      protocol: retainedJevProtocolV45Document,
      bidPrice: 100.0,
      askPrice: 100.02,
      tradePrice: 100.01,
    })
    const compiledV45Healthy = Result.getOrThrow(
      compileJevEntry(v45Healthy.decision, v45Healthy.fixture.snapshot, v45Healthy.pricing),
    )
    expect('tradeAnchoredDecisions' in compiledV45Healthy).toBe(false)
    expect('riskParityDecisions' in compiledV45Healthy).toBe(false)

    const plan = healthy.decision.exitPolicy.plans['AAPL']!
    const stopMicros = BigInt(plan.levels.stopPriceMicros)
    const driftedAskMicros = (stopMicros * 10_000n) / 9_986n // ~14 bps above stop (< 15 bps floor!)
    const obsCapitalMicros = healthy.decision.evidence.observation.portfolio.brokerState.account.equityMicros

    // Direct entry-sizing contrast: risk-parity rejects ~14 bps post-drift stop collapse; v45 equal-notional still admits
    const driftedRpSizing = Result.getOrThrow(
      evaluateFundedBuySizing({
        plans: { AAPL: plan },
        askPriceMicros: { AAPL: driftedAskMicros.toString() },
        targetWeights: { AAPL: 0.2 },
        capitalMicros: obsCapitalMicros,
        precision: healthy.fixture.protocol.executionModel.precision,
        sizingMode: { mode: 'risk-parity' },
      }),
    )
    expect(driftedRpSizing.quantities['AAPL']).toBe('0')
    expect(driftedRpSizing.riskParityDecisions['AAPL']?.admitted).toBe(false)
    expect(driftedRpSizing.riskParityDecisions['AAPL']?.rejectionReasons).toEqual([
      RiskParityRejectionReason.EffectiveStopCollapsedBelowFloor,
    ])
    const v45DriftedQuantities = Result.getOrThrow(
      maximumFundedBuyQuantities({
        plans: { AAPL: plan },
        askPriceMicros: { AAPL: driftedAskMicros.toString() },
        targetWeights: { AAPL: 0.2 },
        capitalMicros: obsCapitalMicros,
        precision: healthy.fixture.protocol.executionModel.precision,
      }),
    )
    expect(BigInt(v45DriftedQuantities['AAPL'] ?? '0')).toBeGreaterThan(0n)

    // Exact BigInt boundary: 15.000000 bps passes while 14.999999 bps fails closed
    if (plan.schemaVersion !== 'bayn.jev-funded-exit-plan.v4') {
      throw new Error('Expected long Jev funded exit plan')
    }
    const exact15BpsPlan = {
      ...plan,
      levels: {
        ...plan.levels,
        maximumEntryPriceMicros: '100000000',
        stopPriceMicros: '99850000',
        stopLimitPriceMicros: '99800000',
      },
    }
    const exactPass = Result.getOrThrow(
      evaluateFundedBuySizing({
        plans: { AAPL: exact15BpsPlan },
        askPriceMicros: { AAPL: '100000000' },
        targetWeights: { AAPL: 0.2 },
        capitalMicros: obsCapitalMicros,
        precision: healthy.fixture.protocol.executionModel.precision,
        sizingMode: { mode: 'risk-parity' },
      }),
    )
    expect(exactPass.riskParityDecisions['AAPL']?.admitted).toBe(true)
    expect(BigInt(exactPass.quantities['AAPL'] ?? '0')).toBeGreaterThan(0n)
    const oneMicroBelow15Bps = Result.getOrThrow(
      evaluateFundedBuySizing({
        plans: { AAPL: exact15BpsPlan },
        askPriceMicros: { AAPL: '99999999' },
        targetWeights: { AAPL: 0.2 },
        capitalMicros: obsCapitalMicros,
        precision: healthy.fixture.protocol.executionModel.precision,
        sizingMode: { mode: 'risk-parity' },
      }),
    )
    expect(oneMicroBelow15Bps.quantities['AAPL']).toBe('0')
    expect(oneMicroBelow15Bps.riskParityDecisions['AAPL']?.admitted).toBe(false)
    expect(oneMicroBelow15Bps.riskParityDecisions['AAPL']?.rejectionReasons).toEqual([
      RiskParityRejectionReason.EffectiveStopCollapsedBelowFloor,
    ])

    const drifted = makeV46CompiledEntryFixture({
      bidPrice: Number(driftedAskMicros - 10_000n) / 1_000_000,
      askPrice: Number(driftedAskMicros) / 1_000_000,
      tradePrice: Number(driftedAskMicros) / 1_000_000,
    })
    const compiledDrifted = compileJevEntry(drifted.decision, drifted.fixture.snapshot, drifted.pricing)
    expect(Result.isFailure(compiledDrifted)).toBe(true)
    if (Result.isFailure(compiledDrifted)) {
      expect(compiledDrifted.failure).toBeInstanceOf(JevAwaitingEvidence)
      expect(compiledDrifted.failure).toMatchObject({
        readiness: DecisionReadinessReason.NoEligibleCandidate,
        message: expect.stringContaining('EFFECTIVE_STOP_COLLAPSED_BELOW_FLOOR'),
      })
    }

    // SHORT risk-parity scales wide-stop allocation down (so 100 shares displayed bid passes RP) and thin bid-depth < 90% zeroes allocation
    const wideShort = makeShortChartAndAssessments({ resistanceHigh: 101.49, supportLow: 97.0, lastClose: 100.0 })
    const v45WideShort = Result.getOrThrow(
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
    const v46WideShort = Result.getOrThrow(
      makeShortEntryProposals({
        chart: wideShort.chart,
        assessments: wideShort.assessments,
        protocol: retainedJevProtocolV46Document,
        bidMicros: 100_000_000n,
        askMicros: 100_020_000n,
        capitalMicros,
        displayedBidQuantityAtoms: 100_000_000_000n,
      }),
    )
    expect(v45WideShort).toHaveLength(1)
    expect(v46WideShort).toHaveLength(1)
    expect(v46WideShort[0]!.source.setup).toBe(ShortEntrySetup.ResistanceRejection)
    expect(BigInt(v46WideShort[0]!.funding.maximumQuantityAtoms)).toBeLessThan(
      BigInt(v45WideShort[0]!.funding.maximumQuantityAtoms),
    )

    const shortOpening = Result.getOrThrow(
      shortNativeEntryFixture('jev-v46-rp-short-sizing', retainedJevProtocolV46Document),
    )
    const shortPlan = shortOpening.decision.exitPolicy.plans['AAPL']!
    const evaluatedShort = Result.getOrThrow(
      evaluateFundedSellSizing({
        bidPriceMicros: { AAPL: '100000000' },
        bidSize: { AAPL: 500 },
        targetWeights: { AAPL: -0.2 },
        capitalMicros,
        precision: retainedJevProtocolV46Document.executionModel.precision,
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
        precision: retainedJevProtocolV46Document.executionModel.precision,
        plans: { AAPL: shortPlan },
        minimumBidDepthCoverageBps: 9_000,
        sizingMode: { mode: 'risk-parity', policy: defaultRiskParitySizingPolicy },
      }),
    )
    expect(thinShort['AAPL']).toBe('0')
  })

  test('Rule 4: v46 defaults equity entries to Trade-Anchored pricing — tight quotes pass without trade print, wide 25 bps spreads recover cleanly, >50 bps fails closed', () => {
    // 1. Tight quote (2 bps <= 5 bps) with NO fresh trade print passes natively through batch & compileJevEntry!
    const tightNoTrade = makeV46CompiledEntryFixture({
      bidPrice: 100.0,
      askPrice: 100.02,
      tradePrice: null, // zero trades for AAPL!
    })
    expect(
      Result.getOrThrow(jevTradeAnchoredQuoteExclusion({ snapshot: tightNoTrade.pricing, symbol: 'AAPL' })),
    ).toBeNull()
    const compiledTight = Result.getOrThrow(
      compileJevEntry(tightNoTrade.decision, tightNoTrade.fixture.snapshot, tightNoTrade.pricing),
    )
    expect(compiledTight.tradeAnchoredDecisions).toBeUndefined()
    expect(compiledTight.riskParityDecisions?.['AAPL']?.admitted).toBe(true)
    expect(BigInt(compiledTight.maximumBuyQuantityAtoms['AAPL'] ?? '0')).toBeGreaterThan(0n)

    // 2. Wide 25 bps IEX spread recovers AUTOMATICALLY on v46 (without opt-in options) through batch, request, inference, decision, and compileJevEntry!
    const baseFixture = nativeJevFixture(undefined, undefined, undefined, {
      ...retainedJevProtocolV46Document,
      candidateSymbols: ['AAPL'],
    })
    const latestBar = baseFixture.snapshot.bars
      .filter((bar) => bar.symbol === 'AAPL')
      .toSorted((left, right) => left.eventAt.localeCompare(right.eventAt))
      .at(-1)!
    const barClose = latestBar.close
    const wideBid = Number((barClose * 0.9988).toFixed(2))
    const wideAsk = Number((barClose * 1.0013).toFixed(2))
    const wideSnapshot = streamingFixtureFromRaw(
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
    const wideObs = Result.getOrThrow(makeJevObservation({ ...baseFixture.input, snapshot: wideSnapshot })).payload
    const expiresAt = new Date(
      Date.parse(wideSnapshot.manifest.observedAt) + baseFixture.protocol.inferenceValidityMs,
    ).toISOString()

    // Default v46 batch ADMITS the 25 bps wide spread while v45 excludes it on spread!
    const v45WideObs = Result.getOrThrow(
      makeJevObservation({
        ...baseFixture.input,
        protocol: Result.getOrThrow(
          decodeJevProtocol({ ...retainedJevProtocolV45Document, candidateSymbols: ['AAPL'] }),
        ),
        snapshot: wideSnapshot,
      }),
    ).payload
    const v45WideBatch = Result.getOrThrow(
      makeJevTradingSignalBatch({
        observation: v45WideObs,
        expiresAt,
        planVersion: JevBatchPlanVersion.V8,
      }),
    )
    expect(v45WideBatch.candidates[0]).toMatchObject({
      symbol: 'AAPL',
      status: JevCandidatePlanStatus.Excluded,
      reason: JevEntryExclusion.Spread,
    })
    const v45WideSpread = makeV46CompiledEntryFixture({
      protocol: retainedJevProtocolV45Document,
      bidPrice: 99.9,
      askPrice: 100.15,
      tradePrice: 100.02,
    })
    expect(
      Result.isFailure(compileJevEntry(v45WideSpread.decision, v45WideSpread.fixture.snapshot, v45WideSpread.pricing)),
    ).toBe(true)

    const v46Batch = Result.getOrThrow(
      makeJevTradingSignalBatch({
        observation: wideObs,
        expiresAt,
        planVersion: JevBatchPlanVersion.V8,
      }),
    )
    expect(v46Batch.candidates[0]).toMatchObject({
      symbol: 'AAPL',
      status: JevCandidatePlanStatus.Requested,
    })

    // Request carries verified tradeAnchoredContext; supplying it on v45 fails closed!
    const v46Req = Result.getOrThrow(makeJevTradingSignalRequest(wideObs, 'AAPL'))
    expect(v46Req.input.funding.tradeAnchoredContext).toBeDefined()
    const v45Native = nativeJevFixture(JevPurpose.Entry, undefined, 'acct-v45-no-ta', retainedJevProtocolV45Document)
    const v45Req = Result.getOrThrow(makeJevTradingSignalRequest(v45Native.observation.payload, 'AAPL'))
    expect(
      Result.isFailure(
        prepareEntryInferenceInput({
          ...v45Req.input,
          funding: { ...v45Req.input.funding, tradeAnchoredContext: v46Req.input.funding.tradeAnchoredContext },
        }),
      ),
    ).toBe(true)

    // Full inference + decideJevEntry + compileJevEntry on wide 25 bps spread succeeds with zero opt-in flags!
    const chart = Result.getOrThrow(makeNativeChartEvidence(v46Req.input.chartSource))
    expect(Result.getOrThrow(evaluateEntrySourceFeasibility(v46Req.input, chart)).feasible).toBe(true)
    const visual = chartInferenceFixture(v46Req.input, wideSnapshot.manifest.observedAt)
    const initial = Result.getOrThrow(
      makeInitialChartStageRequest({ chart, protocol: v46Req.input.protocol, funding: v46Req.input.funding }),
    )
    const assessments = Result.getOrThrow(
      assessPreparedChart(
        { chart, protocol: v46Req.input.protocol, funding: v46Req.input.funding },
        initial,
        stageResponseIdentity(visual),
      ),
    )
    const disposition = Result.getOrThrow(
      deriveEntryDispositionForChart(v46Req.input, visual, chart, assessments, makeEntryJudgmentRequest),
    )
    expect(disposition.status).toBe('READY')

    const wideDecidedAt = new Date(Date.parse(wideSnapshot.manifest.observedAt) + 100).toISOString()
    const wideDecision = Result.getOrThrow(
      decideJevEntry({
        observation: wideObs,
        batchPlan: v46Batch,
        batchResult: nativeJevBatchResult(v46Batch, wideDecidedAt),
        decidedAt: wideDecidedAt,
      }),
    )
    expect(wideDecision.selectedSymbols).toEqual(['AAPL'])
    const wideCompiled = Result.getOrThrow(compileJevEntry(wideDecision, wideSnapshot, wideSnapshot))
    expect(wideCompiled.tradeAnchoredDecisions?.['AAPL']?.admitted).toBe(true)
    expect(wideCompiled.tradeAnchoredDecisions?.['AAPL']?.recoveredFromWideIexSpread).toBe(true)
    expect(wideCompiled.askPriceMicros['AAPL']).toBe(
      wideCompiled.tradeAnchoredDecisions!['AAPL']!.entryLimitPriceMicros!,
    )
    expect(wideCompiled.priceMicros['AAPL']).toBe(wideCompiled.tradeAnchoredDecisions!['AAPL']!.entryLimitPriceMicros!)
    expect(wideCompiled.riskParityDecisions?.['AAPL']?.admitted).toBe(true)

    // Direct v46 proposal construction automatically uses trade-anchored pricing when tradeAnchoredContext is provided
    const tradeContext: TradeAnchoredProposalContext = {
      feed: EquityCutFeed.Iex,
      observedAt: '2026-12-11T15:00:05.000Z',
      quote: {
        bidPriceMicros: '99880000',
        askPriceMicros: '100130000',
        eventAt: '2026-12-11T15:00:04.000Z',
        ingestedAt: '2026-12-11T15:00:04.500Z',
      },
      freshTrade: {
        priceMicros: '100000000',
        eventAt: '2026-12-11T15:00:04.000Z',
        ingestedAt: '2026-12-11T15:00:04.500Z',
      },
    }
    const longChart = makeLongChartAndAssessments({ supportLow: 99.01, resistanceHigh: 103.0, lastClose: 100.0 })
    const longEcon = Result.getOrThrow(
      jevEntryEconomics({
        feeAt: longChart.chart.windowEndAt,
        protocol: retainedJevProtocolV46Document,
        symbol: 'AAPL',
        bidMicros: 99_880_000n,
        askMicros: 100_130_000n,
        capitalMicros: '100000000000',
        cryptoFeeTier: null,
      }),
    )!
    const v46AnchoredLong = Result.getOrThrow(
      makeEntryProposals({
        chart: longChart.chart,
        assessments: longChart.assessments,
        economics: longEcon,
        protocol: retainedJevProtocolV46Document,
        bidMicros: 99_880_000n,
        capitalMicros: '100000000000',
        tradeAnchoredContext: tradeContext,
      }),
    )
    expect(v46AnchoredLong.proposals).toHaveLength(1)
    expect(v46AnchoredLong.proposals[0]!.maximumEntryPriceMicros).toBe('100050000')

    // Short RESISTANCE_REJECTION proposal anchored to freshTrade $100.00 - 5 bps = $99.95
    const shortChart = makeShortChartAndAssessments({ resistanceHigh: 101.0, supportLow: 97.5, lastClose: 100.0 })
    const v46AnchoredShort = Result.getOrThrow(
      makeShortEntryProposals({
        chart: shortChart.chart,
        assessments: shortChart.assessments,
        protocol: retainedJevProtocolV46Document,
        bidMicros: 99_880_000n,
        askMicros: 100_130_000n,
        capitalMicros: '100000000000',
        displayedBidQuantityAtoms: 200_000_000_000n,
        tradeAnchoredContext: tradeContext,
      }),
    )
    expect(v46AnchoredShort).toHaveLength(1)
    expect(v46AnchoredShort[0]!.minimumEntryPriceMicros).toBe('99950000')

    // Reject hair-trigger stop < 15 bps under trade-anchored proposal mode
    const hairTriggerChart = makeLongChartAndAssessments({ supportLow: 99.91, resistanceHigh: 102.0, lastClose: 100.0 })
    const rejectedHairTrigger = Result.getOrThrow(
      makeEntryProposals({
        chart: hairTriggerChart.chart,
        assessments: hairTriggerChart.assessments,
        economics: longEcon,
        protocol: retainedJevProtocolV46Document,
        bidMicros: 99_880_000n,
        capitalMicros: '100000000000',
        tradeAnchoredContext: tradeContext,
      }),
    )
    expect(rejectedHairTrigger.proposals).toHaveLength(0)
    expect(rejectedHairTrigger.rejections).toContainEqual({
      setup: EntrySetup.SupportRecovery,
      reason: ProposalRejection.InvalidPrices,
    })

    // 3. Fail-closed on > 50 bps spread ceiling and > 10 bps drifted trade in default v46 compileJevEntry
    const overCeiling = makeV46CompiledEntryFixture({ bidPrice: 99.7, askPrice: 100.3, tradePrice: 100.0 })
    expect(compileJevEntry(overCeiling.decision, overCeiling.fixture.snapshot, overCeiling.pricing)).toMatchObject({
      _tag: 'Failure',
      failure: {
        readiness: DecisionReadinessReason.NoEligibleCandidate,
        message: expect.stringContaining('DISPLAYED_IEX_SPREAD_EXCEEDS_CEILING'),
      },
    })
    const driftedTrade = makeV46CompiledEntryFixture({ bidPrice: 99.88, askPrice: 100.25, tradePrice: 100.2 })
    expect(compileJevEntry(driftedTrade.decision, driftedTrade.fixture.snapshot, driftedTrade.pricing)).toMatchObject({
      _tag: 'Failure',
      failure: {
        readiness: DecisionReadinessReason.NoEligibleCandidate,
        message: expect.stringContaining('TRADE_TO_BAR_CLOSE_DRIFT_EXCEEDS_CAP'),
      },
    })

    // 4. Fail-closed on wide 25 bps spread with missing trade print
    const wideNoTrade = makeV46CompiledEntryFixture({ bidPrice: 99.88, askPrice: 100.13, tradePrice: null })
    expect(compileJevEntry(wideNoTrade.decision, wideNoTrade.fixture.snapshot, wideNoTrade.pricing)).toMatchObject({
      _tag: 'Failure',
      failure: {
        readiness: DecisionReadinessReason.NoEligibleCandidate,
        message: expect.stringContaining('lacks a fresh execution trade'),
      },
    })

    // 5. Fail-closed on wide 25 bps spread with stale trade (> 10s)
    const staleTrade = makeV46CompiledEntryFixture({
      bidPrice: 99.88,
      askPrice: 100.13,
      tradePrice: 100.0,
      tradeEventAt: '2026-09-04T14:29:00.000Z',
    })
    expect(compileJevEntry(staleTrade.decision, staleTrade.fixture.snapshot, staleTrade.pricing)).toMatchObject({
      _tag: 'Failure',
      failure: {
        readiness: DecisionReadinessReason.SnapshotStale,
        message: expect.stringContaining('STALE_TRADE'),
      },
    })

    // 6. SHORT (RESISTANCE_REJECTION) wide 25 bps IEX spread: fails closed on v45, recovers + risk-parity sizes on v46
    const shortV45 = Result.getOrThrow(shortNativeEntryFixture('jev-v45-short-wide', retainedJevProtocolV45Document))
    const shortV46 = Result.getOrThrow(shortNativeEntryFixture('jev-v46-short-wide', retainedJevProtocolV46Document))
    const makeShortWidePricing = (opening: typeof shortV46) => {
      const shortBar = opening.snapshot.bars
        .filter((bar) => bar.symbol === 'AAPL')
        .toSorted((left, right) => left.eventAt.localeCompare(right.eventAt))
        .at(-1)!
      const shortClose = shortBar.close
      const shortQuote = opening.snapshot.latestQuotes['AAPL']!
      return {
        ...opening.snapshot,
        latestQuotes: {
          ...opening.snapshot.latestQuotes,
          AAPL: {
            ...shortQuote,
            bidPrice: Number((shortClose * 0.9988).toFixed(2)),
            askPrice: Number((shortClose * 1.0013).toFixed(2)),
            bidSize: 500,
            askSize: 500,
          },
        },
        trades: opening.snapshot.trades.map((trade) =>
          trade.symbol === 'AAPL'
            ? {
                ...trade,
                price: shortClose,
                eventAt: opening.snapshot.manifest.observedAt,
                ingestedAt: opening.snapshot.manifest.observedAt,
              }
            : trade,
        ),
      }
    }
    expect(
      Result.isFailure(compileJevEntry(shortV45.decision, shortV45.snapshot, makeShortWidePricing(shortV45))),
    ).toBe(true)
    const compiledShortV46 = Result.getOrThrow(
      compileJevEntry(shortV46.decision, shortV46.snapshot, makeShortWidePricing(shortV46)),
    )
    expect(compiledShortV46.tradeAnchoredDecisions?.['AAPL']?.admitted).toBe(true)
    expect(compiledShortV46.tradeAnchoredDecisions?.['AAPL']?.recoveredFromWideIexSpread).toBe(true)
    expect(compiledShortV46.bidPriceMicros['AAPL']).toBe(
      compiledShortV46.tradeAnchoredDecisions!['AAPL']!.entryLimitPriceMicros!,
    )
    expect(compiledShortV46.riskParityDecisions?.['AAPL']?.admitted).toBe(true)
    expect(BigInt(compiledShortV46.maximumSellQuantityAtoms['AAPL'] ?? '0')).toBeGreaterThan(0n)
  })
})
