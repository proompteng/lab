import { describe, expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import { BrokerEnvironment } from '../broker/identity'
import { makeRuntimeProvenanceResult } from '../contracts'
import { unchokedSessionHoldDynamicExitPolicy } from '../execution/dynamic-exit-policy'
import { defaultAdaptiveStopCollarPolicy } from '../execution/exit-pricing'
import {
  makeBuildContractRiskPolicy,
  makeExecutionRiskPolicy,
  makeV7PaperExecutionRiskPolicy,
  strategyExecutionRiskPolicy,
} from '../execution/risk-policy'
import { canonicalHashV1Result } from '../hash'
import { EquityCutFeed } from '../market-data/sip/provenance'
import {
  emptyHftOfiProjection,
  incorporateHftOfiTradeTick,
  selectTrailingCompleted5sTradeRange,
} from '../market-data/streaming/hft-ofi-buckets'
import { quantityScale } from '../quantity'
import { makeJevStrategyRuntime } from '../strategy'
import { fixtureRuntime } from '../testing/runtime-fixtures'
import { decideJevEntry, JevEntryTargetSchema } from './decision'
import { evaluateFundedSellSizing, maximumFundedSellQuantities } from './entry-sizing'
import { defaultFlowExhaustionGatePolicy } from './flow-exhaustion-gate'
import { neutralFallbackHftOfiGatePolicy } from './hft-ofi-gate'
import { v52BreadthRegimeUnchokedPolicy } from './intraday-regime-policy'
import { calOnlyV53OosFoldPolicy } from './probability-calibration'
import {
  candidateJevProtocolV55Identity,
  candidateJevProtocolV56Document,
  candidateJevProtocolV56Identity,
  candidateJevProtocolV57Document,
  candidateJevProtocolV57Identity,
  decodeJevProtocol,
  jevBehaviorHash,
  jevDocumentsByVersion,
  matchesQualifyingJevProtocolIdentity,
} from './protocol'
import {
  hasBreakevenRatchetProtocol,
  hasShortBidDepthGateProtocol,
  isJevProtocolV55OrNewer,
  isJevProtocolV56OrNewer,
  isJevProtocolV57,
  isJevProtocolV57OrNewer,
} from './protocol-features'
import { compileJevEntry } from './runtime'
import { shortNativeEntryFixture } from './short-entry.test-support'
import { ShortLiquidityGateMode, defaultShortLiquidityGatePolicyV2Hash } from './short-liquidity-gate'
import {
  TradeAnchoredEntryPolicyV2Schema,
  TradeAnchoredEntryRejectionReason,
  TradeAnchoredEntrySide,
  defaultTradeAnchoredEntryPolicy,
  defaultTradeAnchoredEntryPolicyV2,
  evaluateTradeAnchoredEntryPrice,
  evaluateTradeAnchoredQuoteAnchor,
} from './trade-anchored-entry'
import {
  adaptiveStopCollarPolicyForProtocol,
  bePolicyForProtocol,
  executionRiskParityMode,
  flowExhaustionGatePolicyForProtocol,
  hftOfiGatePolicyForProtocol,
  intradayRegimePolicyForProtocol,
  portfolioRiskPolicyForProtocol,
  probabilityCalibrationPolicyForProtocol,
  shortLiquidityGatePolicyForProtocol,
  tradeAnchoredEntryPolicyForProtocol,
  v55EquityPolicyHash,
  v56DecisionDelaySeconds,
  v56EquityPolicyHash,
  v56PortfolioRiskPolicy,
  v57EquityPolicyHash,
  v57ShortLiquidityGatePolicy,
  v57TradeAnchoredEntryPolicy,
} from './v47-equity-policy'

const v56 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV56Document))
const v57 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV57Document))

const makeV57Runtime = () =>
  makeJevStrategyRuntime(
    v57,
    Result.getOrThrow(
      makeRuntimeProvenanceResult({
        ...fixtureRuntime.provenance,
        strategy: {
          name: 'jev',
          behaviorHash: jevBehaviorHash,
          parameterHash: candidateJevProtocolV57Identity.parameterHash,
          parameterSchemaVersion: v57.schemaVersion,
        },
      }),
    ),
  )

const observedAt = '2026-12-21T15:05:10.000Z'
const freshQuoteAt = '2026-12-21T15:05:08.000Z' // 2s old (<= 10s)
const tradeAt15s = '2026-12-21T15:04:55.000Z' // 15s old (<= 30s)
const tradeAt31s = '2026-12-21T15:04:39.000Z' // 31s old (> 30s)

const makeWideTslaObservation = (overrides?: Record<string, unknown>) => ({
  symbol: 'TSLA',
  side: TradeAnchoredEntrySide.Long,
  feed: EquityCutFeed.Iex,
  observedAt,
  quote: {
    // Mid = $400.00, spread = $4.08 => 102bp wide IEX stub quote.
    bidPriceMicros: '397960000',
    askPriceMicros: '402040000',
    eventAt: freshQuoteAt,
  },
  freshTrade: {
    // 10bp above completed bar close ($400.00) -> inside 25bp drift cap.
    priceMicros: '400400000',
    eventAt: tradeAt15s,
  },
  completedBarClosePriceMicros: '400000000',
  prior1mVolumeShares: '5000',
  stopPriceMicros: '398000000',
  takeProfitPriceMicros: '405000000',
  ...overrides,
})

describe('bayn.jev.protocol.v57 cutover (IEX starvation fix)', () => {
  test('preserves pinned v55, v56, v6, v7, and trade-anchored v1 hashes and binds exact v57 identity', () => {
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
    expect(Result.getOrThrow(canonicalHashV1Result(defaultTradeAnchoredEntryPolicy))).toBe(
      'd71461bac3375cb44a2f6389706342953466748a765c3d1ba9d399ad6eb2eb50',
    )

    expect(candidateJevProtocolV57Identity).toEqual({
      schemaVersion: 'bayn.jev.protocol.v57',
      behaviorHash: '76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67',
      parameterHash: '09269cf5b7db8c590799335d8fb22e982d7762b352054f5c64d62b710bea149b',
      equityPolicyHash: 'f2428284d746b4f3459a99cbfc079b0ea387bbe44c4e72c8132af20304acfbf2',
      protocolHash: 'd5a887b0423c6bc93a78c9b0bb78d492f1c0a1ba7ffc407667af8aac5793548f',
    })
    expect(v57EquityPolicyHash).toBe('f2428284d746b4f3459a99cbfc079b0ea387bbe44c4e72c8132af20304acfbf2')
    expect(defaultShortLiquidityGatePolicyV2Hash).toBe(
      '61520ea7e62d3291ca8531676bbaebc37f57d26e38c7228d2604efbd8a0d1800',
    )
    expect(Result.getOrThrow(canonicalHashV1Result(defaultTradeAnchoredEntryPolicyV2))).toBe(
      '1d079bdddb8bda417b661a4c50c18d4ec3b9d7fa2e794b9b8878798b1ab79a60',
    )
    expect(
      Result.isSuccess(Schema.decodeUnknownResult(TradeAnchoredEntryPolicyV2Schema)(defaultTradeAnchoredEntryPolicyV2)),
    ).toBe(true)

    const v6 = Result.getOrThrow(
      makeExecutionRiskPolicy('build-contract', v57.universe, BrokerEnvironment.Sandbox, true),
    )
    expect(Result.getOrThrow(canonicalHashV1Result(v6))).toBe(
      '177da276d053f1c772977ba2e7dedf583a7f64ec3c28c5b8d4b51cfb1a973bcb',
    )
    const v7 = Result.getOrThrow(makeBuildContractRiskPolicy(v57.universe))
    expect(v7.schemaVersion).toBe('bayn.execution-risk-policy.v7')
    expect(Result.getOrThrow(canonicalHashV1Result(v7))).toBe(
      'c073e713f357c757a4cbaf86e85a04d9a3473dabf7cb46b6e1465f41c03d198a',
    )

    // Preserved v56 behaviors.
    expect(isJevProtocolV57(v57)).toBe(true)
    expect(isJevProtocolV57OrNewer(v57)).toBe(true)
    expect(isJevProtocolV56OrNewer(v57)).toBe(true)
    expect(isJevProtocolV55OrNewer(v57)).toBe(true)
    expect(hasBreakevenRatchetProtocol(v57)).toBe(false)
    expect(bePolicyForProtocol(v57)).toEqual(unchokedSessionHoldDynamicExitPolicy)
    expect(probabilityCalibrationPolicyForProtocol(v57)).toEqual(calOnlyV53OosFoldPolicy)
    expect(flowExhaustionGatePolicyForProtocol(v57)).toEqual(defaultFlowExhaustionGatePolicy)
    expect(intradayRegimePolicyForProtocol(v57)).toEqual(v52BreadthRegimeUnchokedPolicy)
    expect(hftOfiGatePolicyForProtocol(v57)).toEqual(neutralFallbackHftOfiGatePolicy)
    expect(adaptiveStopCollarPolicyForProtocol(v57)).toEqual(defaultAdaptiveStopCollarPolicy)
    expect(portfolioRiskPolicyForProtocol(v57)).toEqual(v56PortfolioRiskPolicy)
    expect(v57.decisionDelaySeconds).toBe(v56DecisionDelaySeconds)
    expect(tradeAnchoredEntryPolicyForProtocol(v57)).toEqual(v57TradeAnchoredEntryPolicy)
    expect(shortLiquidityGatePolicyForProtocol(v57)).toEqual(v57ShortLiquidityGatePolicy)
    expect(shortLiquidityGatePolicyForProtocol(v56)).toBeUndefined()
    expect(jevDocumentsByVersion['bayn.jev.protocol.v57']).toBe(candidateJevProtocolV57Document)
  })

  test('v57 reuses v7 execution risk policy strictly in Sandbox while Live rejects v7', () => {
    const runtime = makeV57Runtime()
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
    const livePolicy = Result.getOrThrow(strategyExecutionRiskPolicy('live-account-1', runtime, BrokerEnvironment.Live))
    expect(livePolicy.schemaVersion).toBe('bayn.execution-risk-policy.v4')
    const liveV7Attempt = Result.getOrThrow(makeV7PaperExecutionRiskPolicy('live-account-1', v57.universe))
    const liveV7Hash = Result.getOrThrow(canonicalHashV1Result(liveV7Attempt))
    expect(
      Result.isFailure(strategyExecutionRiskPolicy('live-account-1', runtime, BrokerEnvironment.Live, liveV7Hash)),
    ).toBe(true)
  })

  test('TradeAnchoredEntryPolicyV2 recovers wide-IEX mega-caps with active-tape guards and rejects excluded/stale/drifted', () => {
    // 1. Wide-IEX TSLA (102bp) + fresh 15s trade within 10bp of bar close + 5000 prior 1m shares PASSES (LONG).
    const longDecision = evaluateTradeAnchoredEntryPrice({
      policy: v57TradeAnchoredEntryPolicy,
      observation: makeWideTslaObservation(),
    })
    expect(longDecision.admitted).toBe(true)
    expect(longDecision.recoveredFromWideIexSpread).toBe(true)
    // $400.40 * 1.0005 = $400.6002 -> quantized penny-UP = $400.61.
    expect(longDecision.entryLimitPriceMicros).toBe('400610000')

    // Exact shadow-decision-contract.ts replay parity: omitting optional prior1mVolumeShares / trailing5sTradeBucket
    // yields the identical admitted entryLimitPriceMicros.
    const replayObs = { ...makeWideTslaObservation() }
    delete (replayObs as Record<string, unknown>)['prior1mVolumeShares']
    const replayDecision = evaluateTradeAnchoredEntryPrice({
      policy: v57TradeAnchoredEntryPolicy,
      observation: replayObs,
    })
    expect(replayDecision.admitted).toBe(true)
    expect(replayDecision.entryLimitPriceMicros).toBe(longDecision.entryLimitPriceMicros)

    // 2. SHORT quantized penny-DOWN: $400.40 * 0.9995 = $400.1998 -> quantized penny-DOWN = $400.19.
    const shortDecision = evaluateTradeAnchoredEntryPrice({
      policy: v57TradeAnchoredEntryPolicy,
      observation: makeWideTslaObservation({
        side: TradeAnchoredEntrySide.Short,
        stopPriceMicros: '402500000',
        takeProfitPriceMicros: '395000000',
      }),
    })
    expect(shortDecision.admitted).toBe(true)
    expect(shortDecision.entryLimitPriceMicros).toBe('400190000')

    // 3. trailing5sTradeBucket: 35bp passes, 36bp fails, tradeCount: 0 fails.
    const bucket35bp = evaluateTradeAnchoredEntryPrice({
      policy: v57TradeAnchoredEntryPolicy,
      observation: makeWideTslaObservation({
        trailing5sTradeBucket: {
          highPriceMicros: '401400000',
          lowPriceMicros: '400000000',
          closePriceMicros: '400400000',
          tradeCount: 3,
        },
      }),
    })
    expect(bucket35bp.admitted).toBe(true)

    const bucket36bp = evaluateTradeAnchoredEntryPrice({
      policy: v57TradeAnchoredEntryPolicy,
      observation: makeWideTslaObservation({
        trailing5sTradeBucket: {
          highPriceMicros: '401450000',
          lowPriceMicros: '400000000',
          closePriceMicros: '400400000',
          tradeCount: 3,
        },
      }),
    })
    expect(bucket36bp.admitted).toBe(false)
    expect(bucket36bp.rejectionReason).toBe(TradeAnchoredEntryRejectionReason.Trailing5sTradeRangeExceedsCap)

    const bucketZeroTrades = evaluateTradeAnchoredEntryPrice({
      policy: v57TradeAnchoredEntryPolicy,
      observation: makeWideTslaObservation({
        trailing5sTradeBucket: {
          highPriceMicros: '400400000',
          lowPriceMicros: '400400000',
          closePriceMicros: '400400000',
          tradeCount: 0,
        },
      }),
    })
    expect(bucketZeroTrades.admitted).toBe(false)
    expect(bucketZeroTrades.rejectionReason).toBe(TradeAnchoredEntryRejectionReason.Trailing5sTradeRangeExceedsCap)

    // 4. prior1mVolumeShares < 100 fails closed.
    const lowVol = evaluateTradeAnchoredEntryPrice({
      policy: v57TradeAnchoredEntryPolicy,
      observation: makeWideTslaObservation({ prior1mVolumeShares: '99' }),
    })
    expect(lowVol.admitted).toBe(false)
    expect(lowVol.rejectionReason).toBe(TradeAnchoredEntryRejectionReason.Prior1mVolumeBelowMinimumForBypass)

    // 5. Excluded sparse symbols (COHR/CRDO) and non-mega-cap fail at 60bp spread.
    for (const symbol of ['COHR', 'CRDO', 'XYZ']) {
      const excluded = evaluateTradeAnchoredQuoteAnchor({
        policy: v57TradeAnchoredEntryPolicy,
        observation: {
          symbol,
          feed: EquityCutFeed.Iex,
          observedAt,
          quote: {
            bidPriceMicros: '99700000',
            askPriceMicros: '100300000', // 60bp
            eventAt: freshQuoteAt,
          },
          freshTrade: { priceMicros: '100000000', eventAt: tradeAt15s },
          completedBarClosePriceMicros: '100000000',
          prior1mVolumeShares: '5000',
        },
      })
      expect(excluded.admitted).toBe(false)
      expect(excluded.rejectionReason).toBe(TradeAnchoredEntryRejectionReason.SymbolExcludedFromSpreadBypass)
    }

    // 6. Spread > 250bp fails closed even on TSLA.
    const overCeiling = evaluateTradeAnchoredEntryPrice({
      policy: v57TradeAnchoredEntryPolicy,
      observation: makeWideTslaObservation({
        quote: {
          bidPriceMicros: '394960000',
          askPriceMicros: '405040000', // 252bp
          eventAt: freshQuoteAt,
        },
      }),
    })
    expect(overCeiling.admitted).toBe(false)
    expect(overCeiling.rejectionReason).toBe(TradeAnchoredEntryRejectionReason.DisplayedIexSpreadExceedsCeiling)

    // 7. Stale trade (31s > 30s) and drifted trade (26bp > 25bp) fail closed.
    const stale = evaluateTradeAnchoredEntryPrice({
      policy: v57TradeAnchoredEntryPolicy,
      observation: makeWideTslaObservation({
        freshTrade: { priceMicros: '400400000', eventAt: tradeAt31s },
      }),
    })
    expect(stale.admitted).toBe(false)
    expect(stale.rejectionReason).toBe(TradeAnchoredEntryRejectionReason.StaleTrade)

    const drifted = evaluateTradeAnchoredEntryPrice({
      policy: v57TradeAnchoredEntryPolicy,
      observation: makeWideTslaObservation({
        freshTrade: { priceMicros: '401040000', eventAt: tradeAt15s }, // 26bp drift
      }),
    })
    expect(drifted.admitted).toBe(false)
    expect(drifted.rejectionReason).toBe(TradeAnchoredEntryRejectionReason.TradeToBarCloseDriftExceedsCap)
  })

  test('end-to-end v57 mega-cap short with 10% IEX bid depth survives decideJevEntry + compileJevEntry and matches shadow replay sizing', () => {
    const opening = Result.getOrThrow(shortNativeEntryFixture('jev-v57-test', candidateJevProtocolV57Document))
    const reproduced = Result.getOrThrow(decideJevEntry(opening.decision.evidence))
    expect(Result.isSuccess(Schema.decodeUnknownResult(JevEntryTargetSchema)(reproduced))).toBe(true)
    expect(reproduced.selectedSymbols).toEqual(['AAPL'])
    expect(reproduced.shortLiquidityGateDecisions?.length).toBeGreaterThan(0)
    const aaplGate = reproduced.shortLiquidityGateDecisions!.find((d) => d.symbol === 'AAPL')
    expect(aaplGate?.admitted).toBe(true)
    expect(aaplGate?.mode).toBe(ShortLiquidityGateMode.MegaCapTradeTapeParticipation)

    // Clone pricing snapshot with thin IEX displayed bid size (~10% of planned shares) while keeping active volume.
    const origQuote = opening.snapshot.latestQuotes['AAPL']!
    const thinPricingSnapshot = {
      ...opening.snapshot,
      latestQuotes: {
        ...opening.snapshot.latestQuotes,
        AAPL: {
          ...origQuote,
          bidSize: 1, // << 90% of planned shares
        },
      },
    }
    const compiled = Result.getOrThrow(compileJevEntry(reproduced, opening.snapshot, thinPricingSnapshot))
    const sellQty = BigInt(compiled.maximumSellQuantityAtoms['AAPL'] ?? '0')
    expect(sellQty).toBeGreaterThan(1n * quantityScale)

    // Reproduce exact `shadow-decision-contract.ts` maximumFundedSellQuantities call (no extra v57 fields passed!).
    const shadowReplayedSell = Result.getOrThrow(
      maximumFundedSellQuantities({
        plans: reproduced.exitPolicy.plans,
        bidPriceMicros: compiled.bidPriceMicros,
        bidSize: { AAPL: 1 },
        targetWeights: reproduced.targetWeights,
        capitalMicros: opening.decision.evidence.observation.portfolio.brokerState.account.equityMicros,
        collateralCapitalMicros: opening.decision.evidence.observation.portfolio.brokerState.account.buyingPowerMicros,
        precision: v57.executionModel.precision,
        ...(hasShortBidDepthGateProtocol(v57) ? { minimumBidDepthCoverageBps: 9_000 } : {}),
        sizingMode: executionRiskParityMode(v57),
        enforceTargetWeightCap: true,
      }),
    )
    expect(shadowReplayedSell['AAPL']).toBe(compiled.maximumSellQuantityAtoms['AAPL'])

    // Verify v56 STILL rejects the exact same 1-share displayed bid depth!
    const v56ReplayedSell = Result.getOrThrow(
      evaluateFundedSellSizing({
        plans: reproduced.exitPolicy.plans,
        bidPriceMicros: compiled.bidPriceMicros,
        bidSize: { AAPL: 1 },
        targetWeights: reproduced.targetWeights,
        capitalMicros: opening.decision.evidence.observation.portfolio.brokerState.account.equityMicros,
        collateralCapitalMicros: opening.decision.evidence.observation.portfolio.brokerState.account.buyingPowerMicros,
        precision: v56.executionModel.precision,
        minimumBidDepthCoverageBps: 9_000,
        sizingMode: executionRiskParityMode(v56),
        enforceTargetWeightCap: true,
      }),
    )
    expect(v56ReplayedSell.quantities['AAPL']).toBe('0')
  })

  test('matchesQualifyingJevProtocolIdentity admits exact v57 and rejects wrong hash or tampered protocol', () => {
    expect(matchesQualifyingJevProtocolIdentity(v57, candidateJevProtocolV57Identity.protocolHash)).toBe(true)
    expect(matchesQualifyingJevProtocolIdentity(v57, '0'.repeat(64))).toBe(false)
    expect(
      matchesQualifyingJevProtocolIdentity(
        { ...v57, maximumSymbolWeight: 1.0 },
        candidateJevProtocolV57Identity.protocolHash,
      ),
    ).toBe(false)
    expect(matchesQualifyingJevProtocolIdentity(v56, candidateJevProtocolV56Identity.protocolHash)).toBe(true)
  })

  test('pre-compaction 5s trade OHLC range captures volatile intra-bucket high/low and rejects >35bp buckets', () => {
    const bucketBaseMs = Date.parse('2026-12-21T15:05:00.000Z')
    let proj = emptyHftOfiProjection()
    // Volatile completed 5s bucket [15:05:00, 15:05:05): trades swing $400.00 -> $401.60 -> $400.40 (40bp range > 35bp).
    proj = incorporateHftOfiTradeTick(proj, {
      symbol: 'TSLA',
      eventAtNanos: BigInt(bucketBaseMs + 500) * 1_000_000n,
      availableAtMs: bucketBaseMs + 600,
      priceMicros: 400_000_000n,
      sizeAtoms: 100n * quantityScale,
    })
    proj = incorporateHftOfiTradeTick(proj, {
      symbol: 'TSLA',
      eventAtNanos: BigInt(bucketBaseMs + 1_500) * 1_000_000n,
      availableAtMs: bucketBaseMs + 1_600,
      priceMicros: 401_600_000n,
      sizeAtoms: 100n * quantityScale,
    })
    proj = incorporateHftOfiTradeTick(proj, {
      symbol: 'TSLA',
      eventAtNanos: BigInt(bucketBaseMs + 2_500) * 1_000_000n,
      availableAtMs: bucketBaseMs + 2_600,
      priceMicros: 400_400_000n,
      sizeAtoms: 100n * quantityScale,
    })
    const volatileBucket = selectTrailingCompleted5sTradeRange(proj, 'TSLA', observedAt, {
      observedAtMs: Date.parse(observedAt),
      bucketDurationMs: 5_000,
      maximumAgeMs: 30_000,
    })
    expect(volatileBucket).toEqual({
      highPriceMicros: '401600000',
      lowPriceMicros: '400000000',
      closePriceMicros: '400400000',
      tradeCount: 3,
    })
    const rejected = evaluateTradeAnchoredEntryPrice({
      policy: v57TradeAnchoredEntryPolicy,
      observation: makeWideTslaObservation({ trailing5sTradeBucket: volatileBucket }),
    })
    expect(rejected.admitted).toBe(false)
    expect(rejected.rejectionReason).toBe(TradeAnchoredEntryRejectionReason.Trailing5sTradeRangeExceedsCap)

    // Calm completed 5s bucket [15:05:05, 15:05:10): trades swing $400.00 -> $400.80 -> $400.40 (20bp <= 35bp).
    const calmBaseMs = Date.parse('2026-12-21T15:05:05.000Z')
    proj = incorporateHftOfiTradeTick(proj, {
      symbol: 'TSLA',
      eventAtNanos: BigInt(calmBaseMs + 500) * 1_000_000n,
      availableAtMs: calmBaseMs + 600,
      priceMicros: 400_000_000n,
      sizeAtoms: 100n * quantityScale,
    })
    proj = incorporateHftOfiTradeTick(proj, {
      symbol: 'TSLA',
      eventAtNanos: BigInt(calmBaseMs + 1_500) * 1_000_000n,
      availableAtMs: calmBaseMs + 1_600,
      priceMicros: 400_800_000n,
      sizeAtoms: 100n * quantityScale,
    })
    proj = incorporateHftOfiTradeTick(proj, {
      symbol: 'TSLA',
      eventAtNanos: BigInt(calmBaseMs + 2_500) * 1_000_000n,
      availableAtMs: calmBaseMs + 2_600,
      priceMicros: 400_400_000n,
      sizeAtoms: 100n * quantityScale,
    })
    const calmBucket = selectTrailingCompleted5sTradeRange(proj, 'TSLA', observedAt, {
      observedAtMs: Date.parse(observedAt),
      bucketDurationMs: 5_000,
      maximumAgeMs: 30_000,
    })
    expect(calmBucket).toEqual({
      highPriceMicros: '400800000',
      lowPriceMicros: '400000000',
      closePriceMicros: '400400000',
      tradeCount: 3,
    })
    const admitted = evaluateTradeAnchoredEntryPrice({
      policy: v57TradeAnchoredEntryPolicy,
      observation: makeWideTslaObservation({ trailing5sTradeBucket: calmBucket }),
    })
    expect(admitted.admitted).toBe(true)
  })
})
