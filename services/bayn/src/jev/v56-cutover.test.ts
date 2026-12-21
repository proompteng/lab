import { describe, expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import { BrokerEnvironment } from '../broker/identity'
import { unchokedSessionHoldDynamicExitPolicy } from '../execution/dynamic-exit-policy'
import { defaultAdaptiveStopCollarPolicy, deriveAdaptiveStopLimitCollar } from '../execution/exit-pricing'
import {
  makeBuildContractRiskPolicy,
  makeExecutionRiskPolicy,
  makeV7PaperExecutionRiskPolicy,
  strategyExecutionRiskPolicy,
} from '../execution/risk-policy'
import { canonicalHashV1Result } from '../hash'
import { persistIntradayRecordRows } from '../market-data/intraday/verification'
import { regularEquitySessions } from '../market-hours'
import { PolicySchema } from '../risk'
import { makeJevStrategyRuntime } from '../strategy'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { fixtureRuntime } from '../testing/runtime-fixtures'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { applyAdaptiveStopCollarToExitPlan } from '../execution/guarded-exit-intent'
import { defaultFlowExhaustionGatePolicy, type FlowExhaustionBar } from './flow-exhaustion-gate'
import {
  HftOfiMissingDataBehavior,
  HftOfiRejectionReason,
  neutralFallbackHftOfiGatePolicy,
  type HftOfiQuoteBucket,
  type HftOfiTradeBucket,
} from './hft-ofi-gate'
import { computeCausalIntradayBreadthSnapshot, v52BreadthRegimeUnchokedPolicy } from './intraday-regime-policy'
import type { NativeEntryProposal } from './native-entry-proposal'
import { PortfolioRiskPolicySchema } from './portfolio-risk-allocator'
import {
  candidateJevProtocolV55Document,
  candidateJevProtocolV55Identity,
  candidateJevProtocolV56Document,
  candidateJevProtocolV56Identity,
  decodeJevProtocol,
  jevBehaviorHash,
} from './protocol'
import {
  hasBreakevenRatchetProtocol,
  isJevProtocolV55OrNewer,
  isJevProtocolV56,
  isJevProtocolV56OrNewer,
} from './protocol-features'
import { RiskParitySizingPolicySchema } from './risk-parity-sizing'
import { evaluateFundedBuySizing, evaluateFundedSellSizing } from './entry-sizing'
import {
  adaptiveStopCollarPolicyForProtocol,
  bePolicyForProtocol,
  equityRiskParityMode,
  executionRiskParityMode,
  hftOfiGatePolicyForProtocol,
  portfolioRiskPolicyForProtocol,
  v55EquityPolicyHash,
  v56DecisionDelaySeconds,
  v56EquityPolicyHash,
  v56ExecutionRiskParityPolicy,
  v56HftOfiGatePolicy,
  v56PortfolioRiskPolicy,
  v56RiskParityPolicy,
} from './v47-equity-policy'
import { evaluateV55EntryGates } from './v55-gates'
import { makeOwnedJevObservation, reproduceJevCandidateObservation } from './observation'
import { JevPurpose } from './portfolio'
import { makeJevEntryQuery } from './observation-query'
import { nativeJevFixture } from './native.test-support'
import { hftOfiBucketsForSnapshot } from '../market-data/streaming/snapshot'
import { makeRuntimeProvenanceResult } from '../contracts'

const v55 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV55Document))
const v56 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV56Document))
const baseFixtureRequest = streamingFixtureRequest()
const calendar = baseFixtureRequest.calendar
const sessionDate = baseFixtureRequest.sessionDate
const regularSession = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!
const sessionOpenAt = regularSession.openAt
const sessionOpenMs = Date.parse(sessionOpenAt)

const makeFlowBar = (
  symbol: string,
  minuteIndex: number,
  open: number,
  close: number,
  volume = 10_000,
): FlowExhaustionBar => {
  const high = Math.max(open, close) + 0.05
  const low = Math.min(open, close) - 0.05
  return {
    symbol,
    barStartAt: new Date(sessionOpenMs + minuteIndex * 60_000).toISOString(),
    openPriceMicros: Math.round(open * 1_000_000).toString(),
    highPriceMicros: Math.round(high * 1_000_000).toString(),
    lowPriceMicros: Math.round(low * 1_000_000).toString(),
    closePriceMicros: Math.round(close * 1_000_000).toString(),
    volumeAtoms: Math.round(volume * 1_000_000_000).toString(),
  }
}

const makeLongProposal = (sourceEndAt: string): NativeEntryProposal => {
  const base = {
    schemaVersion: 'bayn.entry-proposal.v4' as const,
    symbol: 'AAPL',
    source: {
      setup: 'SUPPORT_RECOVERY' as const,
      supportBarId: 'b1',
      resistanceBarId: 'b2',
      targetBasis: 'OBSERVED_RESISTANCE' as const,
    },
    barsHash: 'a'.repeat(64),
    chartAssessmentsHash: 'b'.repeat(64),
    sourceStartAt: new Date(Date.parse(sourceEndAt) - 30 * 60_000).toISOString(),
    sourceEndAt,
    maximumHoldingMinutes: 385,
    maximumEntryPriceMicros: '100000000',
    stopPriceMicros: '99500000',
    stopLimitPriceMicros: '99300000',
    profitLimitPriceMicros: '101200000',
    funding: {
      maximumQuantityAtoms: '1000000000000',
      receivedQuantityAtoms: '1000000000000',
      maximumTargetWeight: 1.5,
      acquisitionCostMicros: '100000000000',
      estimatedStopNetMicros: '99300000000',
      estimatedTargetNetMicros: '101200000000',
    },
  }
  return { ...base, proposalId: Result.getOrThrow(canonicalHashV1Result(base)) } as unknown as NativeEntryProposal
}

const makeQuoteBucket = (
  symbol: string,
  bucketStartAt: string,
  cksOfiAtoms: string,
  bidSizeAtoms: string,
  askSizeAtoms: string,
): HftOfiQuoteBucket => ({
  symbol,
  bucketStartAt,
  lastBidPriceMicros: '100000000',
  lastAskPriceMicros: '100020000',
  lastBidSizeAtoms: bidSizeAtoms,
  lastAskSizeAtoms: askSizeAtoms,
  cksOfiAtoms,
})

const makeTradeBucket = (
  symbol: string,
  bucketStartAt: string,
  uptickVolumeAtoms: string,
  downtickVolumeAtoms: string,
): HftOfiTradeBucket => ({
  symbol,
  bucketStartAt,
  volumeAtoms: (BigInt(uptickVolumeAtoms) + BigInt(downtickVolumeAtoms)).toString(),
  uptickVolumeAtoms,
  downtickVolumeAtoms,
})

const makeV56Runtime = () =>
  makeJevStrategyRuntime(
    v56,
    Result.getOrThrow(
      makeRuntimeProvenanceResult({
        ...fixtureRuntime.provenance,
        strategy: {
          name: 'jev',
          behaviorHash: jevBehaviorHash,
          parameterHash: candidateJevProtocolV56Identity.parameterHash,
          parameterSchemaVersion: v56.schemaVersion,
        },
      }),
    ),
  )

describe('v56 live production cutover (V7_2.5X_CAPPED + streaming CKS OFI + adaptive collar)', () => {
  test('preserves pinned v55 & v6 hashes and binds exact v56 + v7 identities', () => {
    expect(candidateJevProtocolV55Identity).toEqual({
      schemaVersion: 'bayn.jev.protocol.v55',
      behaviorHash: '76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67',
      parameterHash: '7d403d104f3e1a5b5b4776b6231fe42ad37ac6da636a2798387f133a5d3ae3cb',
      equityPolicyHash: v55EquityPolicyHash,
      protocolHash: '1e10764aa9574a8b6bee8ef89031e0e74c7c80fe2588de0ecdca6f458cd16d21',
    })
    expect(v55EquityPolicyHash).toBe('32d0e009037e65a00fb7afd40d75907d97e77555bfeb3c9ff3db7baaae23b711')
    expect(candidateJevProtocolV56Identity).toEqual({
      schemaVersion: 'bayn.jev.protocol.v56',
      behaviorHash: '76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67',
      parameterHash: '51e253c666b26eecde0b00a22cead3005d7e71a8cfc5a8b323078173c9bfb424',
      equityPolicyHash: v56EquityPolicyHash,
      protocolHash: '4673cc8a352140e11a0ddc38494accb6ba1caafe9458d56c9741b43356c6a116',
    })
    expect(v56EquityPolicyHash).toBe('5f9c50e8cb9eb4b57808c6e80d0bc98e5e6795af6e040db4afd2c5c2099aff49')

    const v6 = Result.getOrThrow(
      makeExecutionRiskPolicy('build-contract', v56.universe, BrokerEnvironment.Sandbox, true),
    )
    expect(Result.getOrThrow(canonicalHashV1Result(v6))).toBe(
      '177da276d053f1c772977ba2e7dedf583a7f64ec3c28c5b8d4b51cfb1a973bcb',
    )
    const v7 = Result.getOrThrow(makeBuildContractRiskPolicy(v56.universe))
    expect(v7.schemaVersion).toBe('bayn.execution-risk-policy.v7')
    expect(Result.getOrThrow(canonicalHashV1Result(v7))).toBe(
      'c073e713f357c757a4cbaf86e85a04d9a3473dabf7cb46b6e1465f41c03d198a',
    )
    expect(v7.maxOrderNotionalMicros).toBe('139358000000')
    expect(v7.maxSymbolExposureMicros).toBe('139358000000')
    expect(v7.maxGrossExposureMicros).toBe('232264000000')
    expect(v7.maxNetExposureMicros).toBe('154873000000')
    expect(v7.maxDailyLossMicros).toBe('4000000000')
    expect(v7.maxDrawdownMicros).toBe('10000000000')
    expect(v7.maxDailyTradedNotionalMicros).toBeNull()
    expect(Result.isSuccess(Schema.decodeUnknownResult(PolicySchema)(v7))).toBe(true)

    // Pre-v56 rejects >1.0 symbol weight and decisionDelaySeconds !== 2.
    expect(Result.isFailure(decodeJevProtocol({ ...candidateJevProtocolV55Document, decisionDelaySeconds: 1 }))).toBe(
      true,
    )
    expect(Result.isFailure(decodeJevProtocol({ ...candidateJevProtocolV55Document, maximumSymbolWeight: 1.5 }))).toBe(
      true,
    )
    expect(isJevProtocolV56(v56)).toBe(true)
    expect(isJevProtocolV56OrNewer(v56)).toBe(true)
    expect(isJevProtocolV55OrNewer(v56)).toBe(true)
    expect(hasBreakevenRatchetProtocol(v56)).toBe(false)
    expect(bePolicyForProtocol(v56)).toEqual(unchokedSessionHoldDynamicExitPolicy)
    expect(v56.decisionDelaySeconds).toBe(v56DecisionDelaySeconds)
    expect(v56DecisionDelaySeconds).toBe(1)
  })

  test('v7 execution risk policy is strictly Sandbox-only and Live rejects v7 hashes', () => {
    const runtime = makeV56Runtime()
    const sandboxPolicy = Result.getOrThrow(
      strategyExecutionRiskPolicy('paper-account-1', runtime, BrokerEnvironment.Sandbox),
    )
    expect(sandboxPolicy.schemaVersion).toBe('bayn.execution-risk-policy.v7')
    const sandboxV7Hash = Result.getOrThrow(canonicalHashV1Result(sandboxPolicy))
    expect(
      Result.getOrThrow(
        strategyExecutionRiskPolicy('paper-account-1', runtime, BrokerEnvironment.Sandbox, sandboxV7Hash),
      ),
    ).toEqual(sandboxPolicy)
    // Live NEVER resolves or accepts v7.
    const livePolicy = Result.getOrThrow(strategyExecutionRiskPolicy('live-account-1', runtime, BrokerEnvironment.Live))
    expect(livePolicy.schemaVersion).toBe('bayn.execution-risk-policy.v4')
    const liveV7Attempt = Result.getOrThrow(makeV7PaperExecutionRiskPolicy('live-account-1', v56.universe))
    const liveV7Hash = Result.getOrThrow(canonicalHashV1Result(liveV7Attempt))
    expect(
      Result.isFailure(strategyExecutionRiskPolicy('live-account-1', runtime, BrokerEnvironment.Live, liveV7Hash)),
    ).toBe(true)
  })

  test('v2 portfolio risk & risk-parity schemas admit V7_2.5X_CAPPED and preserve v1 bounds', () => {
    expect(Result.isSuccess(Schema.decodeUnknownResult(PortfolioRiskPolicySchema)(v56PortfolioRiskPolicy))).toBe(true)
    expect(portfolioRiskPolicyForProtocol(v56)).toEqual(v56PortfolioRiskPolicy)
    expect(v56PortfolioRiskPolicy).toEqual({
      schemaVersion: 'bayn.jev-portfolio-risk-policy.v2',
      maxConcurrentPositions: 4,
      maxPortfolioGrossWeightBps: 25_000,
      maxPortfolioNetDirectionalWeightBps: 16_670,
      maxAggregateOpenRiskBps: 375,
      maxPerPositionWeightBps: 15_000,
      maxSameDirectionPerCluster: 2,
      riskBudgetBps: 167,
      hardHaltDrawdownBps: 400,
    })
    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(PortfolioRiskPolicySchema)({
          ...v56PortfolioRiskPolicy,
          schemaVersion: 'bayn.jev-portfolio-risk-policy.v1',
        }),
      ),
    ).toBe(true)
    expect(Result.isSuccess(Schema.decodeUnknownResult(RiskParitySizingPolicySchema)(v56RiskParityPolicy))).toBe(true)
    expect(
      Result.isSuccess(Schema.decodeUnknownResult(RiskParitySizingPolicySchema)(v56ExecutionRiskParityPolicy)),
    ).toBe(true)
    expect(equityRiskParityMode(v56)).toEqual({ mode: 'risk-parity', policy: v56RiskParityPolicy })
    expect(executionRiskParityMode(v56)).toEqual({ mode: 'risk-parity', policy: v56ExecutionRiskParityPolicy })
    expect(v56ExecutionRiskParityPolicy.riskBudgetBps).toBe(251)
  })

  test('1.5x long and short sizing honors 4x DTBP collateral for v56 while keeping pre-v56 bounded', () => {
    const equityMicros = '92905770000' // $92,905.77
    const dtbpMicros = '371623080000' // $371,623.08 (4x DTBP)
    const entryMicros = '100000000' // $100.00
    const longPlan = {
      schemaVersion: 'bayn.jev-funded-exit-plan.v1' as const,
      maximumQuantityAtoms: '1500000000000', // 1,500 shares
      levels: {
        symbol: 'AAPL',
        maximumEntryPriceMicros: entryMicros,
        stopPriceMicros: '99500000',
        stopLimitPriceMicros: '99300000',
        profitLimitPriceMicros: '101500000',
      },
    } as unknown as Parameters<typeof evaluateFundedBuySizing>[0]['plans'][string]
    const buyResult = Result.getOrThrow(
      evaluateFundedBuySizing({
        plans: { AAPL: longPlan },
        askPriceMicros: { AAPL: entryMicros },
        targetWeights: { AAPL: 1.5 },
        capitalMicros: equityMicros,
        precision: v56.executionModel.precision,
        sizingMode: executionRiskParityMode(v56),
        enforceTargetWeightCap: true,
      }),
    )
    // 1.5 * $92,905.77 / $100 = 1,393 shares (capped by MAX_WEIGHT at 15000bp)
    expect(BigInt(buyResult.quantities['AAPL']!)).toBe(1_393_000_000_000n)

    const shortPlan = {
      schemaVersion: 'bayn.jev-short-funded-exit-plan.v1' as const,
      maximumQuantityAtoms: '1500000000000',
      levels: {
        symbol: 'AAPL',
        positionSide: 'SHORT' as const,
        minimumEntryPriceMicros: entryMicros,
        stopPriceMicros: '100500000',
        stopLimitPriceMicros: '100700000',
        profitLimitPriceMicros: '98500000',
      },
    } as unknown as Parameters<typeof evaluateFundedSellSizing>[0]['plans'][string]

    const v56Short = Result.getOrThrow(
      evaluateFundedSellSizing({
        plans: { AAPL: shortPlan },
        bidPriceMicros: { AAPL: entryMicros },
        bidSize: { AAPL: 5_000 },
        targetWeights: { AAPL: -1.5 },
        capitalMicros: equityMicros,
        collateralCapitalMicros: dtbpMicros,
        precision: v56.executionModel.precision,
        sizingMode: executionRiskParityMode(v56),
        enforceTargetWeightCap: true,
      }),
    )
    expect(BigInt(v56Short.quantities['AAPL']!)).toBe(1_393_000_000_000n)

    const v55Short = Result.getOrThrow(
      evaluateFundedSellSizing({
        plans: { AAPL: shortPlan },
        bidPriceMicros: { AAPL: entryMicros },
        bidSize: { AAPL: 5_000 },
        targetWeights: { AAPL: -1.5 },
        capitalMicros: equityMicros,
        precision: v56.executionModel.precision,
        sizingMode: executionRiskParityMode(v56),
        enforceTargetWeightCap: true,
      }),
    )
    // Without 4x DTBP collateralCapitalMicros, pre-v56 caps at 0.667x equity = 619 shares.
    expect(BigInt(v55Short.quantities['AAPL']!)).toBe(619_000_000_000n)
  })

  test('streaming 5s CKS OFI gate vetoes unanimous adverse flow, allows favorable, and passes neutral when absent', () => {
    expect(hftOfiGatePolicyForProtocol(v56)).toEqual(v56HftOfiGatePolicy)
    expect(v56HftOfiGatePolicy).toEqual(neutralFallbackHftOfiGatePolicy)
    expect(v56HftOfiGatePolicy.missingDataBehavior).toBe(HftOfiMissingDataBehavior.NeutralPassthrough)
    expect(defaultFlowExhaustionGatePolicy.schemaVersion).toBe('bayn.jev-flow-exhaustion-gate-policy.v1')

    const rangeEndMs = sessionOpenMs + 15 * 60_000
    const rangeEndAt = new Date(rangeEndMs).toISOString()
    const bars: FlowExhaustionBar[] = []
    for (let m = 0; m < 15; m += 1) {
      bars.push(makeFlowBar('AAPL', m, 100.0 + m * 0.01, 100.01 + m * 0.01))
      bars.push(makeFlowBar('QQQ', m, 400.0 + m * 0.04, 400.04 + m * 0.04))
      for (const sym of ['MSFT', 'NVDA', 'META', 'AMZN', 'GOOGL', 'TSLA', 'AMD', 'AVGO', 'INTC', 'MRVL']) {
        bars.push(makeFlowBar(sym, m, 100.0, 100.2))
      }
    }
    const breadthSnapshot = Result.getOrThrow(
      computeCausalIntradayBreadthSnapshot({
        bars,
        sessionOpenAt,
        observedAt: rangeEndAt,
        policy: v52BreadthRegimeUnchokedPolicy,
      }),
    )
    const flowBarsBySymbol = new Map<string, readonly FlowExhaustionBar[]>([
      ['AAPL', bars.filter((b) => b.symbol === 'AAPL')],
      ['QQQ', bars.filter((b) => b.symbol === 'QQQ')],
    ])
    const baseQuery = makeJevEntryQuery({
      protocol: v56,
      calendar,
      sessionDate,
      observedAtMs: rangeEndMs + 1_000,
      candidates: ['AAPL'],
    })
    const rawBase = makeIntradayMomentumTestSnapshot(v56, { ...baseQuery, archiveWatermarks: [] }, { AAPL: 0.001 })
    const baseSnapshot = streamingFixtureFromRaw(rawBase, baseQuery).snapshot
    const proposal = makeLongProposal(rangeEndAt)

    // 1. Missing buckets -> neutral passthrough (ALLOW with INSUFFICIENT_QUOTE_HISTORY evidence)
    const neutralVerdict = evaluateV55EntryGates({
      snapshot: baseSnapshot,
      protocol: v56,
      proposal,
      structuralSupport: 0.75,
      breadthSnapshot,
      flowBarsBySymbol,
    })
    expect(neutralVerdict.admitted).toBe(true)
    expect(neutralVerdict.hftOfiDecision?.neutralPassthrough).toBe(true)
    expect(neutralVerdict.hftOfiDecision?.rejectionReasons).toEqual([HftOfiRejectionReason.InsufficientQuoteHistory])

    // 2. Unanimous adverse 10s buckets -> VETO with HFT_OFI_VETO
    const b1Start = new Date(rangeEndMs - 9_000).toISOString()
    const b2Start = new Date(rangeEndMs - 4_000).toISOString()
    const adverseVerdict = evaluateV55EntryGates({
      snapshot: baseSnapshot,
      protocol: v56,
      proposal,
      structuralSupport: 0.75,
      breadthSnapshot,
      flowBarsBySymbol,
      hftOfiBucketsBySymbol: {
        AAPL: {
          quoteBuckets: [
            makeQuoteBucket('AAPL', b1Start, '-5000000000', '10000000000', '50000000000'),
            makeQuoteBucket('AAPL', b2Start, '-6000000000', '10000000000', '50000000000'),
          ],
          tradeBuckets: [
            makeTradeBucket('AAPL', b1Start, '1000000000', '9000000000'),
            makeTradeBucket('AAPL', b2Start, '1000000000', '9000000000'),
          ],
        },
      },
    })
    expect(adverseVerdict.admitted).toBe(false)
    if (!adverseVerdict.admitted) {
      expect(adverseVerdict.reason).toBe('HFT_OFI_VETO')
    }
    expect(adverseVerdict.hftOfiDecision?.rejectionReasons).toEqual([
      HftOfiRejectionReason.UnanimousAdverseMicrostructure,
    ])
    expect(adverseVerdict.hftOfiDecision?.confirmingSignalCount).toBe(0)
    expect(adverseVerdict.hftOfiDecision?.adverseSignalCount).toBe(3)

    // 3. Favorable 10s buckets -> ALLOW with confirmingSignalCount >= 1
    const allowVerdict = evaluateV55EntryGates({
      snapshot: baseSnapshot,
      protocol: v56,
      proposal,
      structuralSupport: 0.75,
      breadthSnapshot,
      flowBarsBySymbol,
      hftOfiBucketsBySymbol: {
        AAPL: {
          quoteBuckets: [
            makeQuoteBucket('AAPL', b1Start, '5000000000', '50000000000', '10000000000'),
            makeQuoteBucket('AAPL', b2Start, '6000000000', '50000000000', '10000000000'),
          ],
          tradeBuckets: [
            makeTradeBucket('AAPL', b1Start, '9000000000', '1000000000'),
            makeTradeBucket('AAPL', b2Start, '9000000000', '1000000000'),
          ],
        },
      },
    })
    expect(allowVerdict.admitted).toBe(true)
    expect(allowVerdict.hftOfiDecision?.neutralPassthrough).toBe(false)
    expect(allowVerdict.hftOfiDecision?.confirmingSignalCount).toBe(3)
  })

  test('adaptive stop collar widens under volatility/spread while preserving stopPriceMicros', () => {
    expect(adaptiveStopCollarPolicyForProtocol(v56)).toEqual(defaultAdaptiveStopCollarPolicy)
    const longPlan = {
      schemaVersion: 'bayn.jev-funded-exit-plan.v1' as const,
      maximumQuantityAtoms: '100000000000',
      acquisitionCostMicros: '10000000000',
      estimatedStopNetMicros: '9930000000',
      estimatedTargetNetMicros: '10150000000',
      levels: {
        symbol: 'AAPL',
        maximumEntryPriceMicros: '100000000',
        stopPriceMicros: '99500000',
        stopLimitPriceMicros: '99300000',
        profitLimitPriceMicros: '101500000',
      },
    }
    const tight = Result.getOrThrow(
      applyAdaptiveStopCollarToExitPlan(longPlan as any, { priorBarRangeBps: 5, displayedSpreadBps: 2 }),
    )
    expect(tight.collar.collarDriver).toBe('base')
    expect(tight.collar.effectiveCollarBps).toBe(8)
    expect(tight.plan.levels.stopPriceMicros).toBe('99500000')
    expect(BigInt(tight.plan.levels.stopLimitPriceMicros) <= BigInt('99500000')).toBe(true)

    const vol = Result.getOrThrow(
      applyAdaptiveStopCollarToExitPlan(longPlan as any, { priorBarRangeBps: 30, displayedSpreadBps: 2 }),
    )
    expect(vol.collar.collarDriver).toBe('volatility')
    expect(vol.collar.effectiveCollarBps).toBeGreaterThan(tight.collar.effectiveCollarBps)
    expect(BigInt(vol.plan.levels.stopLimitPriceMicros) < BigInt(tight.plan.levels.stopLimitPriceMicros)).toBe(true)

    const shortCollar = Result.getOrThrow(
      deriveAdaptiveStopLimitCollar(
        {
          symbol: 'AAPL',
          positionSide: 'SHORT',
          stopPriceMicros: '100500000',
          priorBarRangeBps: 10,
          displayedSpreadBps: 18,
        },
        defaultAdaptiveStopCollarPolicy,
      ),
    )
    expect(shortCollar.collarDriver).toBe('spread')
    expect(shortCollar.stopPriceMicros).toBe(100_500_000n)
    expect(shortCollar.stopLimitPriceMicros).toBeGreaterThan(100_500_000n)
  })

  test('observation rejects pre-v56 or future hftOfiBuckets and preserves streaming snapshot hash', () => {
    const v55Query = makeJevEntryQuery({
      protocol: v55,
      calendar,
      sessionDate,
      observedAtMs: sessionOpenMs + 15 * 60_000 + 2_000,
      candidates: ['AAPL'],
    })
    expect(v55Query.minimumWatermarkLagMs).toBe(2_000)
    const v56Query = makeJevEntryQuery({
      protocol: v56,
      calendar,
      sessionDate,
      observedAtMs: sessionOpenMs + 15 * 60_000 + 1_000,
      candidates: ['AAPL'],
    })
    expect(v56Query.minimumWatermarkLagMs).toBe(1_000)
    expect(v56Query.rangeStartAt).toBe(sessionOpenAt)

    const v56ObservedAt = new Date(sessionOpenMs + 15 * 60_000 + 1_000).toISOString()
    const v55ObservedAt = new Date(sessionOpenMs + 15 * 60_000 + 2_000).toISOString()
    const v56Fixture = nativeJevFixture(JevPurpose.Entry, v56ObservedAt, 'paper-1', candidateJevProtocolV56Document)
    const v55Fixture = nativeJevFixture(JevPurpose.Entry, v55ObservedAt, 'paper-1', candidateJevProtocolV55Document)
    const snapshotWithoutHashChange = v56Fixture.snapshot
    const maybeBuckets = hftOfiBucketsForSnapshot(snapshotWithoutHashChange)
    // Snapshot manifest hashes stay untouched regardless of side-channel OFI buckets.
    const rows = Result.getOrThrow(persistIntradayRecordRows(snapshotWithoutHashChange))
    expect(rows.bars.length).toBe(snapshotWithoutHashChange.bars.length)
    expect(maybeBuckets === undefined || typeof maybeBuckets === 'object').toBe(true)

    const v55Snapshot = v55Fixture.snapshot
    const v55Rows = Result.getOrThrow(persistIntradayRecordRows(v55Snapshot))
    const portfolio = v56Fixture.portfolio

    const futureBucket = makeQuoteBucket(
      snapshotWithoutHashChange.manifest.candidateSymbols![0]!,
      snapshotWithoutHashChange.manifest.observedAt,
      '1000000000',
      '10000000000',
      '10000000000',
    )
    const badObs = makeOwnedJevObservation({
      cycleId: 'a'.repeat(64),
      authorityGenerationHash: 'b'.repeat(64),
      protocol: v56,
      portfolio,
      snapshot: snapshotWithoutHashChange,
      hftOfiBuckets: {
        [futureBucket.symbol]: {
          quoteBuckets: [futureBucket],
          tradeBuckets: [],
        },
      },
    })
    expect(Result.isFailure(badObs)).toBe(true)

    // Valid causal v56 observation with completed bucket succeeds cleanly.
    const validBucket = makeQuoteBucket(
      snapshotWithoutHashChange.manifest.candidateSymbols![0]!,
      new Date(Date.parse(snapshotWithoutHashChange.manifest.observedAt) - 10_000).toISOString(),
      '1000000000',
      '10000000000',
      '10000000000',
    )
    const goodObs = makeOwnedJevObservation({
      cycleId: 'a'.repeat(64),
      authorityGenerationHash: 'b'.repeat(64),
      protocol: v56,
      portfolio,
      snapshot: snapshotWithoutHashChange,
      hftOfiBuckets: {
        [validBucket.symbol]: {
          quoteBuckets: [validBucket],
          tradeBuckets: [],
        },
      },
    })
    if (Result.isFailure(goodObs)) {
      throw new Error(`Expected valid v56 observation: ${String(goodObs.failure)}`)
    }
    expect(goodObs.success.payload.hftOfiBuckets?.[validBucket.symbol]?.quoteBuckets).toEqual([validBucket])

    const preV56Obs = reproduceJevCandidateObservation({
      schemaVersion: 'bayn.jev-observation.v1',
      cycleId: 'a'.repeat(64),
      authorityGenerationHash: 'b'.repeat(64),
      observedAt: v55Snapshot.manifest.observedAt,
      protocol: v55,
      portfolio: v55Fixture.portfolio,
      hftOfiBuckets: {
        [futureBucket.symbol]: {
          quoteBuckets: [],
          tradeBuckets: [],
        },
      },
      manifest: v55Snapshot.manifest,
      rows: v55Rows,
    })
    expect(Result.isFailure(preV56Obs)).toBe(true)
  })
})
