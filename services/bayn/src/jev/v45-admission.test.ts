import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { OrderSide, OrderStatus, OrderType, TimeInForce, type Fill, type Order } from '../execution/contracts'
import { shortEligibilityFixture } from '../execution/equity-short.test-support'
import { MarketKind } from '../instruments'
import { JevBatchPlanVersion, JevCandidatePlanStatus, JevEntryExclusion } from './batch'
import { makeNativeChartEvidence } from './chart-evidence'
import { decideJevEntry, selectJevEntryCandidates } from './decision'
import { evaluateEntrySourceFeasibility, deriveEntryDispositionForChart } from './entry-inference'
import { prepareEntryInferenceInput } from './entry-inference-input'
import {
  EntrySetup,
  ProposalRejection,
  hasRequiredRewardRiskRatio,
  minimumProtectiveStopDistanceBps,
} from './entry-proposals'
import { makeEntryJudgmentRequest } from './entry-questions'
import { maximumFundedSellQuantities } from './entry-sizing'
import { nativeJevBatchResult, nativeJevFixture } from './native.test-support'
import { makeJevObservation } from './observation'
import { decodeJevPortfolio, JevPurpose } from './portfolio'
import {
  decodeJevProtocol,
  retainedJevProtocolV44Document,
  retainedJevProtocolV45Document,
  type JevProtocolMaterial,
} from './protocol'
import { compileJevEntry } from './runtime'
import {
  deriveSessionStoppedSides,
  isSideInPostStopCooldown,
  symbolPostStopCooldownSides,
} from './session-stop-cooldown'
import {
  ShortEntrySetup,
  allowsShortBaseBreakdown,
  isShortPayoffFunded,
  jevShortEntryEconomics,
  makeShortEntryProposals,
  mayHaveFundableShortSource,
} from './short-entry'
import { shortNativeEntryFixture } from './short-entry.test-support'
import { makeJevTradingSignalBatch, makeJevTradingSignalRequest } from './trading-signals'
import { chartInferenceFixture } from './entry-inference.test-support'
import { makeInitialChartStageRequest, assessPreparedChart } from './staged-chart-questions'
import { stageResponseIdentity } from './staged-checkpoint'

const makeStopFixture = (
  protocol: JevProtocolMaterial = retainedJevProtocolV45Document,
  supportLow = 97,
  displayedBidQuantityAtoms?: bigint,
) => {
  const chart = Result.getOrThrow(
    makeNativeChartEvidence({
      symbol: 'AAPL',
      windowEndAt: '2026-11-13T15:00:00.000Z',
      bars: [
        {
          minuteBeforeWindowEnd: 6,
          open: Math.max(99, supportLow),
          high: 100,
          low: supportLow,
          close: Math.max(99.5, supportLow),
          volume: 1200,
        },
        { minuteBeforeWindowEnd: 5, open: 101.5, high: 102, low: 101, close: 101.2, volume: 1000 },
        { minuteBeforeWindowEnd: 4, open: 101.2, high: 101.9, low: 101, close: 101.4, volume: 1100 },
        { minuteBeforeWindowEnd: 3, open: 101.4, high: 101.8, low: 101.1, close: 101.3, volume: 1000 },
        { minuteBeforeWindowEnd: 2, open: 101.3, high: 101.3, low: 100.4, close: 100.6, volume: 2200 },
        { minuteBeforeWindowEnd: 1, open: 100.6, high: 100.7, low: 100.3, close: 100.5, volume: 2000 },
      ],
    }),
  )
  const assessed = (barId: string) => ({ status: 'ASSESSED' as const, barId, probability: 0.9 })
  const presence = { status: 'ASSESSED' as const, probability: 0.9 }
  return {
    chart,
    protocol,
    bidMicros: 100_500_000n,
    askMicros: 100_520_000n,
    capitalMicros: '100000000000',
    ...(displayedBidQuantityAtoms === undefined ? {} : { displayedBidQuantityAtoms }),
    assessments: {
      schemaVersion: 'bayn.chart-assessments.v4' as const,
      symbol: chart.symbol,
      windowEndAt: chart.windowEndAt,
      barsHash: chart.barsHash,
      pngHash: chart.pngHash,
      support: { presence, anchor: assessed(chart.bars[0]!.id) },
      resistance: { presence, anchor: assessed(chart.bars[1]!.id) },
      base: { presence, first: assessed(chart.bars[1]!.id), last: assessed(chart.bars[3]!.id) },
    },
  }
}

describe('bayn.jev.protocol.v45 protocol and admission gates', () => {
  test('v45 sets 45m holding horizon while retaining v44 at 15m and rejecting >60m or v44 >30m', () => {
    const v45 = Result.getOrThrow(decodeJevProtocol(retainedJevProtocolV45Document))
    const v44 = Result.getOrThrow(decodeJevProtocol(retainedJevProtocolV44Document))
    expect(v45.schemaVersion).toBe('bayn.jev.protocol.v45')
    expect(v45.horizonMinutes).toBe(45)
    expect(v45.maximumHoldingMinutes).toBe(45)
    expect(v45.lookbackMinutes).toEqual({ equity: 30, crypto: 120 })
    expect(v44.schemaVersion).toBe('bayn.jev.protocol.v44')
    expect(v44.horizonMinutes).toBe(15)
    expect(v44.maximumHoldingMinutes).toBe(15)
    expect(
      Result.isFailure(
        decodeJevProtocol({ ...retainedJevProtocolV44Document, horizonMinutes: 45, maximumHoldingMinutes: 45 }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeJevProtocol({ ...retainedJevProtocolV45Document, horizonMinutes: 61, maximumHoldingMinutes: 61 }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decodeJevProtocol({ ...retainedJevProtocolV45Document, horizonMinutes: 15, maximumHoldingMinutes: 45 }),
      ),
    ).toBe(true)
  })

  test('Rule A: v45 enforces exact BigInt RR >= 1.20 on equity shorts and crypto while keeping equity longs at positive net target', () => {
    expect(minimumProtectiveStopDistanceBps(retainedJevProtocolV45Document)).toBe(15n)
    // Exact boundary: gain * 5 >= loss * 6 -> 119_999 * 5 < 100_000 * 6, 120_000 * 5 === 100_000 * 6
    expect(
      hasRequiredRewardRiskRatio(retainedJevProtocolV45Document, MarketKind.Equity, 119_999n, 100_000n, 'short'),
    ).toBe(false)
    expect(
      hasRequiredRewardRiskRatio(retainedJevProtocolV45Document, MarketKind.Equity, 120_000n, 100_000n, 'short'),
    ).toBe(true)
    expect(isShortPayoffFunded(retainedJevProtocolV45Document, 119_999n, -100_000n)).toBe(false)
    expect(isShortPayoffFunded(retainedJevProtocolV45Document, 120_000n, -100_000n)).toBe(true)
    // Equity longs retain positive net target behavior (v44)
    expect(
      hasRequiredRewardRiskRatio(retainedJevProtocolV45Document, MarketKind.Equity, 50_000n, 100_000n, 'long'),
    ).toBe(true)
    // Crypto keeps >= 1.20
    expect(
      hasRequiredRewardRiskRatio(retainedJevProtocolV45Document, MarketKind.Crypto, 119_999n, 100_000n, 'long'),
    ).toBe(false)
    expect(
      hasRequiredRewardRiskRatio(retainedJevProtocolV45Document, MarketKind.Crypto, 120_000n, 100_000n, 'long'),
    ).toBe(true)
    // Retained v44 still accepts sub-1.20 equity shorts
    expect(isShortPayoffFunded(retainedJevProtocolV44Document, 50_000n, -100_000n)).toBe(true)

    // Real proposal test: sub-1.20 resistance rejection is rejected in v45, admitted in v44
    const subRatio = makeStopFixture(retainedJevProtocolV45Document, 99.0, 250_000_000_000n)
    expect(Result.getOrThrow(makeShortEntryProposals(subRatio))).toEqual([])
    const v44SubRatio = makeStopFixture(retainedJevProtocolV44Document, 99.0)
    expect(Result.getOrThrow(makeShortEntryProposals(v44SubRatio)).map((p) => p.source.setup)).toContain(
      ShortEntrySetup.ResistanceRejection,
    )
  })

  test('Rule B: v45 disables BASE_BREAKDOWN short proposals and preflight while preserving RESISTANCE_REJECTION', () => {
    expect(allowsShortBaseBreakdown(retainedJevProtocolV45Document)).toBe(false)
    expect(allowsShortBaseBreakdown(retainedJevProtocolV44Document)).toBe(true)

    const v45Input = makeStopFixture(retainedJevProtocolV45Document, 97, 250_000_000_000n)
    const v45Proposals = Result.getOrThrow(makeShortEntryProposals(v45Input))
    expect(v45Proposals.map((p) => p.source.setup)).toEqual([ShortEntrySetup.ResistanceRejection])

    // Chart where ONLY BASE_BREAKDOWN would be fundable (support low > bid so resistance rejection is impossible)
    const baseOnlyChart = Result.getOrThrow(
      makeNativeChartEvidence({
        symbol: 'AAPL',
        windowEndAt: '2026-11-13T15:00:00.000Z',
        bars: [
          { minuteBeforeWindowEnd: 5, open: 102.0, high: 102.5, low: 101.0, close: 101.5, volume: 1000 },
          { minuteBeforeWindowEnd: 4, open: 101.5, high: 102.4, low: 101.0, close: 101.2, volume: 1000 },
          { minuteBeforeWindowEnd: 3, open: 101.2, high: 102.3, low: 101.0, close: 101.1, volume: 1000 },
          { minuteBeforeWindowEnd: 2, open: 101.0, high: 101.0, low: 100.5, close: 100.6, volume: 1500 },
          { minuteBeforeWindowEnd: 1, open: 100.6, high: 100.7, low: 100.5, close: 100.5, volume: 1500 },
        ],
      }),
    )
    expect(
      Result.getOrThrow(
        mayHaveFundableShortSource({
          chart: baseOnlyChart,
          protocol: retainedJevProtocolV45Document,
          bidMicros: 100_500_000n,
          askMicros: 100_520_000n,
          capitalMicros: '100000000000',
          displayedBidQuantityAtoms: 250_000_000_000n,
        }),
      ),
    ).toBe(false)
    expect(
      Result.getOrThrow(
        mayHaveFundableShortSource({
          chart: baseOnlyChart,
          protocol: retainedJevProtocolV44Document,
          bidMicros: 100_500_000n,
          askMicros: 100_520_000n,
          capitalMicros: '100000000000',
        }),
      ),
    ).toBe(true)
  })

  test('Rule C: v45 enforces G1 short displayed IEX bid-depth >= 90% at both proposal funding and execution compilation', () => {
    // At bid=100.50, allowances=5bp+5bp -> minEntry ~= 100.40 -> $20,000 / $100.40 = 199 shares target.
    // 90% of 199 = 179.1 -> 179 shares fails (< 90%), 180 shares passes (>= 90%), missing fails closed!
    const missingBidDepth = makeStopFixture(retainedJevProtocolV45Document, 97, undefined)
    expect(Result.getOrThrow(makeShortEntryProposals(missingBidDepth))).toEqual([])

    const thinBidDepth = makeStopFixture(retainedJevProtocolV45Document, 97, 179_000_000_000n)
    expect(Result.getOrThrow(makeShortEntryProposals(thinBidDepth))).toEqual([])
    expect(
      Result.getOrThrow(
        jevShortEntryEconomics({
          protocol: retainedJevProtocolV45Document,
          symbol: 'AAPL',
          feeAt: '2026-11-13T15:00:00.000Z',
          bidMicros: 100_500_000n,
          capitalMicros: '100000000000',
          displayedBidQuantityAtoms: 179_000_000_000n,
        }),
      ),
    ).toBeNull()

    const boundaryPass = makeStopFixture(retainedJevProtocolV45Document, 97, 180_000_000_000n)
    expect(Result.getOrThrow(makeShortEntryProposals(boundaryPass)).map((p) => p.source.setup)).toEqual([
      ShortEntrySetup.ResistanceRejection,
    ])

    // Execution compilation (compileJevEntry) also fails closed via maximumSellQuantityAtoms='0'
    // (blocking target-planner with InsufficientSellLiquidity) if refreshed bidSize drops < 90%
    const opening = Result.getOrThrow(shortNativeEntryFixture('jev-v45-bid-depth', retainedJevProtocolV45Document))
    const plan = opening.decision.exitPolicy.plans['AAPL']
    if (plan?.schemaVersion !== 'bayn.jev-short-funded-exit-plan.v1') throw new Error('Expected short plan')
    const plannedShares = Number(BigInt(plan.maximumQuantityAtoms) / 1_000_000_000n)
    const thinQuote = opening.snapshot.latestQuotes['AAPL']!
    const thinPricingSnapshot = {
      ...opening.snapshot,
      latestQuotes: {
        ...opening.snapshot.latestQuotes,
        AAPL: { ...thinQuote, bidSize: Math.floor(plannedShares * 0.5) },
      },
    }
    const compiledThin = Result.getOrThrow(compileJevEntry(opening.decision, opening.snapshot, thinPricingSnapshot))
    expect(compiledThin.maximumSellQuantityAtoms['AAPL']).toBe('0')

    const sufficientPricingSnapshot = {
      ...opening.snapshot,
      latestQuotes: {
        ...opening.snapshot.latestQuotes,
        AAPL: { ...thinQuote, bidSize: plannedShares },
      },
    }
    const compiledSufficient = Result.getOrThrow(
      compileJevEntry(opening.decision, opening.snapshot, sufficientPricingSnapshot),
    )
    expect(BigInt(compiledSufficient.maximumSellQuantityAtoms['AAPL'] ?? '0')).toBeGreaterThan(0n)

    // maximumFundedSellQuantities with minimumBidDepthCoverageBps=9000 zeroes thin shorts (<90% of untruncated)
    const thinShares = Math.floor(plannedShares * 0.89)
    const sized = Result.getOrThrow(
      maximumFundedSellQuantities({
        bidPriceMicros: { AAPL: '100000000' },
        bidSize: { AAPL: thinShares },
        targetWeights: { AAPL: -0.2 },
        capitalMicros: '100000000000',
        precision: retainedJevProtocolV45Document.executionModel.precision,
        plans: { AAPL: plan },
        minimumBidDepthCoverageBps: 9_000,
      }),
    )
    expect(sized['AAPL']).toBe('0')
  })

  test('Rule D: deriveSessionStoppedSides isolates same-session STOP_LIMIT fills by direction and ignores limit exits and prior sessions', () => {
    const accountId = 'acct-1'
    const observedAt = '2026-12-11T16:00:00.000Z'
    const orders: readonly Order[] = [
      // Today's BUY STOP_LIMIT (closed an NVDA SHORT)
      {
        schemaVersion: 'bayn.order.v3',
        accountId,
        brokerOrderId: 'stop-short-nvda-today',
        clientOrderId: 'c1',
        symbol: 'NVDA',
        side: OrderSide.Buy,
        orderType: OrderType.StopLimit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: '100000000000',
        filledQuantityAtoms: '100000000000',
        limitPriceMicros: '185500000',
        stopPriceMicros: '185400000',
        status: OrderStatus.Filled,
        observedAt,
      },
      // Today's SELL STOP_LIMIT (closed an AAPL LONG)
      {
        schemaVersion: 'bayn.order.v3',
        accountId,
        brokerOrderId: 'stop-long-aapl-today',
        clientOrderId: 'c2',
        symbol: 'AAPL',
        side: OrderSide.Sell,
        orderType: OrderType.StopLimit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: '50000000000',
        filledQuantityAtoms: '50000000000',
        limitPriceMicros: '190000000',
        stopPriceMicros: '190100000',
        status: OrderStatus.Filled,
        observedAt,
      },
      // Today's profit-target LIMIT fill on MSFT (must NOT trigger cooldown)
      {
        schemaVersion: 'bayn.order.v3',
        accountId,
        brokerOrderId: 'tp-long-msft-today',
        clientOrderId: 'c3',
        symbol: 'MSFT',
        side: OrderSide.Sell,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: '20000000000',
        filledQuantityAtoms: '20000000000',
        limitPriceMicros: '442520000',
        status: OrderStatus.Filled,
        observedAt,
      },
      // Yesterday's BUY STOP_LIMIT on META (must NOT carry over to today)
      {
        schemaVersion: 'bayn.order.v3',
        accountId,
        brokerOrderId: 'stop-short-meta-yesterday',
        clientOrderId: 'c4',
        symbol: 'META',
        side: OrderSide.Buy,
        orderType: OrderType.StopLimit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: '10000000000',
        filledQuantityAtoms: '10000000000',
        limitPriceMicros: '610000000',
        stopPriceMicros: '609500000',
        status: OrderStatus.Filled,
        observedAt,
      },
    ]
    const fills: readonly Fill[] = [
      {
        schemaVersion: 'bayn.fill.v2',
        accountId,
        fillId: 'f1',
        brokerOrderId: 'stop-short-nvda-today',
        clientOrderId: 'c1',
        symbol: 'NVDA',
        side: OrderSide.Buy,
        quantityAtoms: '100000000000',
        priceAtoms: '185450000000',
        feeMicros: '0',
        occurredAt: '2026-12-11T15:09:12.000Z',
      },
      {
        schemaVersion: 'bayn.fill.v2',
        accountId,
        fillId: 'f2',
        brokerOrderId: 'stop-long-aapl-today',
        clientOrderId: 'c2',
        symbol: 'AAPL',
        side: OrderSide.Sell,
        quantityAtoms: '50000000000',
        priceAtoms: '190050000000',
        feeMicros: '0',
        occurredAt: '2026-12-11T15:20:00.000Z',
      },
      {
        schemaVersion: 'bayn.fill.v2',
        accountId,
        fillId: 'f3',
        brokerOrderId: 'tp-long-msft-today',
        clientOrderId: 'c3',
        symbol: 'MSFT',
        side: OrderSide.Sell,
        quantityAtoms: '20000000000',
        priceAtoms: '442520000000',
        feeMicros: '0',
        occurredAt: '2026-12-11T15:30:00.000Z',
      },
      {
        schemaVersion: 'bayn.fill.v2',
        accountId,
        fillId: 'f4',
        brokerOrderId: 'stop-short-meta-yesterday',
        clientOrderId: 'c4',
        symbol: 'META',
        side: OrderSide.Buy,
        quantityAtoms: '10000000000',
        priceAtoms: '609800000000',
        feeMicros: '0',
        occurredAt: '2026-12-10T18:00:00.000Z',
      },
    ]

    const stopped = deriveSessionStoppedSides({ orders, fills, sessionDate: '2026-12-11' })
    expect(stopped).toEqual([
      { symbol: 'AAPL', side: 'LONG', stoppedAt: '2026-12-11T15:20:00.000Z' },
      { symbol: 'NVDA', side: 'SHORT', stoppedAt: '2026-12-11T15:09:12.000Z' },
    ])
    expect(isSideInPostStopCooldown(stopped, 'NVDA', 'SHORT')).toBe(true)
    expect(isSideInPostStopCooldown(stopped, 'NVDA', 'LONG')).toBe(false)
    expect(isSideInPostStopCooldown(stopped, 'AAPL', 'LONG')).toBe(true)
    expect(isSideInPostStopCooldown(stopped, 'AAPL', 'SHORT')).toBe(false)
    expect(isSideInPostStopCooldown(stopped, 'MSFT', 'LONG')).toBe(false)
    expect(isSideInPostStopCooldown(stopped, 'META', 'SHORT')).toBe(false)
    expect(symbolPostStopCooldownSides(stopped, 'NVDA')).toEqual(['SHORT'])
  })

  test('Rule D: post-stop cooldown blocks same-side re-entry while keeping opposite side open and excluding fully-blocked symbols', () => {
    const accountId = 'jev-v45-cooldown'
    const native = nativeJevFixture(
      JevPurpose.Entry,
      undefined,
      accountId,
      retainedJevProtocolV45Document,
      undefined,
      undefined,
      undefined,
      true,
      true,
      true,
    )
    const observedAt = native.observation.payload.observedAt

    // Case 1: AAPL SHORT stopped out -> SHORT blocked (equityShortEligibility omitted), LONG still requested!
    const shortStoppedPortfolio = Result.getOrThrow(
      decodeJevPortfolio({
        purpose: JevPurpose.Entry,
        brokerState: native.portfolio.brokerState,
        sessionStoppedSides: [{ symbol: 'AAPL', side: 'SHORT' }],
      }),
    )
    const obsShortStopped = Result.getOrThrow(
      makeJevObservation({
        ...native.input,
        portfolio: shortStoppedPortfolio,
        equityShortEligibility: { AAPL: shortEligibilityFixture(accountId, 'AAPL', observedAt) },
      }),
    )
    const reqShortStopped = Result.getOrThrow(makeJevTradingSignalRequest(obsShortStopped.payload, 'AAPL'))
    expect(reqShortStopped.input.funding.postStopCooldownSides).toEqual(['SHORT'])
    expect(reqShortStopped.input.funding.equityShortEligibility).toBeUndefined()

    // Case 2: AAPL LONG stopped out AND not short-eligible -> excluded from batch with PostStopCooldown!
    const longStoppedPortfolio = Result.getOrThrow(
      decodeJevPortfolio({
        purpose: JevPurpose.Entry,
        brokerState: native.portfolio.brokerState,
        sessionStoppedSides: [{ symbol: 'AAPL', side: 'LONG' }],
      }),
    )
    const obsLongStopped = Result.getOrThrow(
      makeJevObservation({
        ...native.input,
        portfolio: longStoppedPortfolio,
      }),
    )
    const batchLongStopped = Result.getOrThrow(
      makeJevTradingSignalBatch({
        observation: obsLongStopped.payload,
        expiresAt: new Date(Date.parse(observedAt) + native.protocol.inferenceValidityMs).toISOString(),
        planVersion: JevBatchPlanVersion.V8,
      }),
    )
    const aaplCandidate = batchLongStopped.candidates.find((c) => c.symbol === 'AAPL')
    expect(aaplCandidate).toMatchObject({
      symbol: 'AAPL',
      status: JevCandidatePlanStatus.Excluded,
      reason: JevEntryExclusion.PostStopCooldown,
    })

    // Case 3: AAPL LONG stopped out BUT AAPL IS short-eligible -> requested with postStopCooldownSides: ['LONG'],
    // long proposals rejected with PostStopCooldown while short proposal proceeds!
    const obsLongStoppedShortOk = Result.getOrThrow(
      makeJevObservation({
        ...native.input,
        portfolio: longStoppedPortfolio,
        equityShortEligibility: { AAPL: shortEligibilityFixture(accountId, 'AAPL', observedAt) },
      }),
    )
    const reqLongStoppedShortOk = Result.getOrThrow(makeJevTradingSignalRequest(obsLongStoppedShortOk.payload, 'AAPL'))
    expect(reqLongStoppedShortOk.input.funding.postStopCooldownSides).toEqual(['LONG'])
    expect(reqLongStoppedShortOk.input.funding.equityShortEligibility).toBeDefined()
    const chart = Result.getOrThrow(makeNativeChartEvidence(reqLongStoppedShortOk.input.chartSource))
    const feasibility = Result.getOrThrow(evaluateEntrySourceFeasibility(reqLongStoppedShortOk.input, chart))
    expect(feasibility.supportBarCount).toBe(0)
    expect(feasibility.resistanceBarCount).toBe(0)
    expect(feasibility.baseWindowCount).toBe(0)
    expect(feasibility.feasible).toBe(true)

    const visual = chartInferenceFixture(reqLongStoppedShortOk.input, observedAt)
    const initial = Result.getOrThrow(
      makeInitialChartStageRequest({
        chart,
        protocol: reqLongStoppedShortOk.input.protocol,
        funding: reqLongStoppedShortOk.input.funding,
      }),
    )
    const assessments = Result.getOrThrow(
      assessPreparedChart(
        { chart, protocol: reqLongStoppedShortOk.input.protocol, funding: reqLongStoppedShortOk.input.funding },
        initial,
        stageResponseIdentity(visual),
      ),
    )
    const disposition = Result.getOrThrow(
      deriveEntryDispositionForChart(reqLongStoppedShortOk.input, visual, chart, assessments, makeEntryJudgmentRequest),
    )
    expect(disposition.status).toBe('READY')
    if (disposition.status === 'READY') {
      expect(disposition.evaluation.rejections).toEqual([
        { setup: EntrySetup.SupportRecovery, reason: ProposalRejection.PostStopCooldown },
        { setup: EntrySetup.BaseBreakout, reason: ProposalRejection.PostStopCooldown },
      ])
      expect(
        disposition.evaluation.proposals.every((p) => p.schemaVersion === 'bayn.equity-short-entry-proposal.v1'),
      ).toBe(true)
    }

    // Case 4: Defense-in-depth in selectJevEntryCandidates also blocks a stopped-out side
    const normalOpening = Result.getOrThrow(shortNativeEntryFixture('jev-v45-defense', retainedJevProtocolV45Document))
    const blockedPortfolio = Result.getOrThrow(
      decodeJevPortfolio({
        purpose: JevPurpose.Entry,
        brokerState: normalOpening.portfolio.brokerState,
        sessionStoppedSides: [{ symbol: 'AAPL', side: 'SHORT' }],
      }),
    )
    const batchResult = nativeJevBatchResult(
      normalOpening.batchPlan,
      normalOpening.decision.decidedAt,
      (s) => s === 'AAPL',
    )
    expect(batchResult.batchId).toBe(normalOpening.batchPlan.batchId)
    const rawDecision = Result.getOrThrow(decideJevEntry(normalOpening.evidence))
    expect(rawDecision.selectedSymbols).toEqual(['AAPL'])
    const selectedAfterStop = Result.getOrThrow(
      selectJevEntryCandidates(
        {
          snapshot: normalOpening.snapshot,
          protocol: normalOpening.protocol,
          portfolio: blockedPortfolio,
        },
        normalOpening.batchResult.candidates
          .filter((c) => c.status === 'RESOLVED' && c.receipt?.outcome.status === 'COMPLETED')
          .map((c) => {
            if (c.status !== 'RESOLVED' || c.receipt?.outcome.status !== 'COMPLETED')
              throw new Error('Expected completed')
            return { symbol: c.symbol, requestId: c.requestId, inference: c.receipt.outcome.completion }
          }),
        normalOpening.batchPlan.candidates.filter((c) => c.status === JevCandidatePlanStatus.Requested),
      ),
    )
    expect(selectedAfterStop.selected).toEqual([])
  })

  test('Rule C/D funding fields fail closed if supplied on retained v44 requests', () => {
    const native = nativeJevFixture(JevPurpose.Entry, undefined, 'acct-v44', retainedJevProtocolV44Document)
    const req = Result.getOrThrow(makeJevTradingSignalRequest(native.observation.payload, 'AAPL'))
    expect(
      Result.isFailure(
        prepareEntryInferenceInput({
          ...req.input,
          funding: { ...req.input.funding, displayedBidQuantityAtoms: '200000000000' },
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        prepareEntryInferenceInput({
          ...req.input,
          funding: { ...req.input.funding, postStopCooldownSides: ['SHORT'] },
        }),
      ),
    ).toBe(true)
  })
})
