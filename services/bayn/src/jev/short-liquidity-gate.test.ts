import { describe, expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import { quantityScale } from '../quantity'
import { evaluateFundedSellSizing } from './entry-sizing'
import { ShortEntrySetup } from './short-entry'
import {
  DEFAULT_CONSOLIDATED_ADV_USD_M,
  EXCLUDED_SPARSE_IEX_SYMBOLS,
  MEGA_CAP_ADV_TIER_SYMBOLS,
  ShortLiquidityGateDecisionSchema,
  ShortLiquidityGateMode,
  ShortLiquidityGatePolicyV2Schema,
  ShortLiquidityGateRejectionReason,
  defaultShortLiquidityGatePolicyV2,
  defaultShortLiquidityGatePolicyV2Hash,
  evaluateShortLiquidityGateV2,
  isMegaCapShortLiquidityTierSymbol,
  maxShortSharesForAdvCap,
  maxShortSharesForMegaCapLiquidity,
  maxShortSharesForPrior1mVolumeCap,
} from './short-liquidity-gate'
import { executionRiskParityMode } from './v47-equity-policy'
import { candidateJevProtocolV56Document, candidateJevProtocolV57Document, decodeJevProtocol } from './protocol'

const v56 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV56Document))
const v57 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV57Document))

const observedAt = '2026-12-21T15:00:10.000Z'
const freshTradeAt = '2026-12-21T15:00:00.000Z' // 10s old (<= 30s)
const staleTradeAt = '2026-12-21T14:59:39.999Z' // 30.001s old (> 30s)
const futureTradeAt = '2026-12-21T15:00:10.001Z' // -1ms (future)

describe('bayn.jev-short-liquidity-gate-policy.v2', () => {
  test('policy schema, tier lists, and canonical hash are valid and deterministic', () => {
    expect(MEGA_CAP_ADV_TIER_SYMBOLS).toHaveLength(16)
    expect(EXCLUDED_SPARSE_IEX_SYMBOLS).toEqual(['COHR', 'CRDO', 'LITE', 'WDC', 'SNDK'])
    for (const sym of MEGA_CAP_ADV_TIER_SYMBOLS) {
      expect(isMegaCapShortLiquidityTierSymbol(sym)).toBe(true)
      expect(DEFAULT_CONSOLIDATED_ADV_USD_M[sym]).toBeGreaterThan(0)
    }
    for (const sym of EXCLUDED_SPARSE_IEX_SYMBOLS) {
      expect(isMegaCapShortLiquidityTierSymbol(sym)).toBe(false)
    }
    expect(isMegaCapShortLiquidityTierSymbol('XYZ')).toBe(false)
    expect(
      Result.isSuccess(Schema.decodeUnknownResult(ShortLiquidityGatePolicyV2Schema)(defaultShortLiquidityGatePolicyV2)),
    ).toBe(true)
    expect(defaultShortLiquidityGatePolicyV2Hash).toBe(
      '61520ea7e62d3291ca8531676bbaebc37f57d26e38c7228d2604efbd8a0d1800',
    )
    // Overlapping mega-cap and excluded symbols must fail schema validation.
    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(ShortLiquidityGatePolicyV2Schema)({
          ...defaultShortLiquidityGatePolicyV2,
          excludedSparseSymbols: ['AAPL'],
        }),
      ),
    ).toBe(true)
  })

  test('LONG entries are NOT_APPLICABLE and always admitted', () => {
    const decision = evaluateShortLiquidityGateV2({
      symbol: 'COHR',
      side: 'LONG',
      plannedQuantityAtoms: 500n * quantityScale,
      plannedNotionalMicros: 50_000_000_000n,
      displayedBidQuantityAtoms: 0n,
    })
    expect(decision.admitted).toBe(true)
    expect(decision.mode).toBe(ShortLiquidityGateMode.NotApplicable)
    expect(decision.rejectionReasons).toEqual([])
    expect(Result.isSuccess(Schema.decodeUnknownResult(ShortLiquidityGateDecisionSchema)(decision))).toBe(true)
  })

  test('mega-cap short with 10% IEX bid depth PASSES under 25% prior-1m vol, 5bp ADV, and fresh trade', () => {
    // AMD: ADV = $8,292.1M -> 5bp = $4,146,050. Price = $150 -> 500 shares = $75k (way below 5bp ADV).
    // Prior 1m vol = 4,000 shares -> 25% = 1,000 shares >= 500 shares.
    // Displayed IEX bid = 50 shares (only 10% of planned 500 shares).
    const decision = evaluateShortLiquidityGateV2({
      symbol: 'AMD',
      side: 'SHORT',
      plannedQuantityAtoms: 500n * quantityScale,
      plannedNotionalMicros: 500n * 150_000_000n,
      prior1mVolumeShares: 4_000n,
      displayedBidQuantityAtoms: 50n * quantityScale,
      observedAt,
      freshTrade: { priceMicros: '150000000', eventAt: freshTradeAt },
      completedBarClosePriceMicros: 150_150_000n, // 10bp drift (<= 25bp)
    })
    expect(decision.admitted).toBe(true)
    expect(decision.mode).toBe(ShortLiquidityGateMode.MegaCapTradeTapeParticipation)
    expect(decision.usedTightQuoteFallback).toBe(false)
    expect(decision.rejectionReasons).toEqual([])
    expect(Result.isSuccess(Schema.decodeUnknownResult(ShortLiquidityGateDecisionSchema)(decision))).toBe(true)
  })

  test('enforces prior-1m volume availability and 25% participation cap', () => {
    const missing = evaluateShortLiquidityGateV2({
      symbol: 'NVDA',
      side: 'SHORT',
      plannedQuantityAtoms: 100n * quantityScale,
      plannedNotionalMicros: 100n * 140_000_000n,
      prior1mVolumeShares: 0n,
      observedAt,
      freshTrade: { priceMicros: '140000000', eventAt: freshTradeAt },
      completedBarClosePriceMicros: 140_000_000n,
    })
    expect(missing.admitted).toBe(false)
    expect(missing.rejectionReasons).toContain(ShortLiquidityGateRejectionReason.Prior1mVolumeUnavailable)

    const overCap = evaluateShortLiquidityGateV2({
      symbol: 'NVDA',
      side: 'SHORT',
      plannedQuantityAtoms: 251n * quantityScale,
      plannedNotionalMicros: 251n * 140_000_000n,
      prior1mVolumeShares: 1_000n, // 25% cap = 250 shares
      observedAt,
      freshTrade: { priceMicros: '140000000', eventAt: freshTradeAt },
      completedBarClosePriceMicros: 140_000_000n,
    })
    expect(overCap.admitted).toBe(false)
    expect(overCap.rejectionReasons).toContain(ShortLiquidityGateRejectionReason.Prior1mVolumeParticipationExceedsCap)
    expect(maxShortSharesForPrior1mVolumeCap(1_000n)).toBe(250n)
  })

  test('enforces 5bp consolidated ADV notional cap', () => {
    // MRVL ADV = $1,988.3M -> 5bp = $994,150.
    const advCapShares = maxShortSharesForAdvCap('MRVL', 100_000_000n)
    expect(advCapShares).toBe(9_941n)
    const overAdv = evaluateShortLiquidityGateV2({
      symbol: 'MRVL',
      side: 'SHORT',
      plannedQuantityAtoms: 9_942n * quantityScale,
      plannedNotionalMicros: 9_942n * 100_000_000n,
      prior1mVolumeShares: 1_000_000n,
      observedAt,
      freshTrade: { priceMicros: '100000000', eventAt: freshTradeAt },
      completedBarClosePriceMicros: 100_000_000n,
    })
    expect(overAdv.admitted).toBe(false)
    expect(overAdv.rejectionReasons).toContain(ShortLiquidityGateRejectionReason.ConsolidatedAdvNotionalExceedsCap)
    expect(
      maxShortSharesForMegaCapLiquidity({
        symbol: 'MRVL',
        entryPriceMicros: 100_000_000n,
        prior1mVolumeShares: 10_000n,
      }),
    ).toBe(2_500n) // min(9941 ADV, 2500 vol)
  })

  test('fails closed on stale, future, or drifted trades and supports tight-quote fallback when trade absent', () => {
    const stale = evaluateShortLiquidityGateV2({
      symbol: 'TSLA',
      side: 'SHORT',
      plannedQuantityAtoms: 100n * quantityScale,
      plannedNotionalMicros: 100n * 400_000_000n,
      prior1mVolumeShares: 10_000n,
      observedAt,
      freshTrade: { priceMicros: '400000000', eventAt: staleTradeAt },
      completedBarClosePriceMicros: 400_000_000n,
    })
    expect(stale.admitted).toBe(false)
    expect(stale.rejectionReasons).toContain(ShortLiquidityGateRejectionReason.StaleTrade)

    const future = evaluateShortLiquidityGateV2({
      symbol: 'TSLA',
      side: 'SHORT',
      plannedQuantityAtoms: 100n * quantityScale,
      plannedNotionalMicros: 100n * 400_000_000n,
      prior1mVolumeShares: 10_000n,
      observedAt,
      freshTrade: { priceMicros: '400000000', eventAt: futureTradeAt },
      completedBarClosePriceMicros: 400_000_000n,
    })
    expect(future.admitted).toBe(false)
    expect(future.rejectionReasons).toContain(ShortLiquidityGateRejectionReason.FutureTrade)

    const drifted = evaluateShortLiquidityGateV2({
      symbol: 'TSLA',
      side: 'SHORT',
      plannedQuantityAtoms: 100n * quantityScale,
      plannedNotionalMicros: 100n * 400_000_000n,
      prior1mVolumeShares: 10_000n,
      observedAt,
      freshTrade: { priceMicros: '401040000', eventAt: freshTradeAt }, // 26bp drift (> 25bp)
      completedBarClosePriceMicros: 400_000_000n,
    })
    expect(drifted.admitted).toBe(false)
    expect(drifted.rejectionReasons).toContain(ShortLiquidityGateRejectionReason.TradeToBarCloseDriftExceedsCap)

    const tightFallback = evaluateShortLiquidityGateV2({
      symbol: 'AAPL',
      side: 'SHORT',
      plannedQuantityAtoms: 100n * quantityScale,
      plannedNotionalMicros: 100n * 230_000_000n,
      prior1mVolumeShares: 10_000n,
      observedAt,
      tightFreshQuoteConfirmed: true,
    })
    expect(tightFallback.admitted).toBe(true)
    expect(tightFallback.usedTightQuoteFallback).toBe(true)

    const noEvidence = evaluateShortLiquidityGateV2({
      symbol: 'AAPL',
      side: 'SHORT',
      plannedQuantityAtoms: 100n * quantityScale,
      plannedNotionalMicros: 100n * 230_000_000n,
      prior1mVolumeShares: 10_000n,
      observedAt,
    })
    expect(noEvidence.admitted).toBe(false)
    expect(noEvidence.rejectionReasons).toContain(ShortLiquidityGateRejectionReason.MissingFreshTradeAndTightQuote)
  })

  test('falls back to confirmed tight fresh quote on merely stale trades while staying fail-closed on corrupt, future, or fresh drifted trades', () => {
    const stale45s = '2026-12-21T14:59:25.000Z'
    const base = {
      symbol: 'QQQ',
      side: 'SHORT' as const,
      plannedQuantityAtoms: 100n * quantityScale,
      plannedNotionalMicros: 100n * 500_000_000n,
      prior1mVolumeShares: 10_000n,
      observedAt,
      completedBarClosePriceMicros: 500_000_000n,
    }

    // Merely stale trade (45s > 30s, valid provenance, positive price) + tightFreshQuoteConfirmed: true
    // admits via fallback even if the stale print differs by >25bp from current bar close.
    const staleWithFallback = evaluateShortLiquidityGateV2({
      ...base,
      freshTrade: { priceMicros: '505000000', eventAt: stale45s, ingestedAt: stale45s },
      tightFreshQuoteConfirmed: true,
    })
    expect(staleWithFallback.admitted).toBe(true)
    expect(staleWithFallback.usedTightQuoteFallback).toBe(true)
    expect(staleWithFallback.rejectionReasons).toEqual([])

    // Stale trade without confirmed tight fresh quote still rejects with STALE_TRADE.
    const staleWithoutFallback = evaluateShortLiquidityGateV2({
      ...base,
      freshTrade: { priceMicros: '500000000', eventAt: stale45s, ingestedAt: stale45s },
      tightFreshQuoteConfirmed: false,
    })
    expect(staleWithoutFallback.admitted).toBe(false)
    expect(staleWithoutFallback.usedTightQuoteFallback).toBe(false)
    expect(staleWithoutFallback.rejectionReasons).toEqual([ShortLiquidityGateRejectionReason.StaleTrade])

    // Future trade, future ingestedAt, inverted provenance, or non-positive price NEVER fall back.
    const futureEvent = evaluateShortLiquidityGateV2({
      ...base,
      freshTrade: { priceMicros: '500000000', eventAt: futureTradeAt },
      tightFreshQuoteConfirmed: true,
    })
    expect(futureEvent.admitted).toBe(false)
    expect(futureEvent.usedTightQuoteFallback).toBe(false)
    expect(futureEvent.rejectionReasons).toContain(ShortLiquidityGateRejectionReason.FutureTrade)

    const futureIngest = evaluateShortLiquidityGateV2({
      ...base,
      freshTrade: { priceMicros: '500000000', eventAt: stale45s, ingestedAt: futureTradeAt },
      tightFreshQuoteConfirmed: true,
    })
    expect(futureIngest.admitted).toBe(false)
    expect(futureIngest.usedTightQuoteFallback).toBe(false)
    expect(futureIngest.rejectionReasons).toContain(ShortLiquidityGateRejectionReason.FutureTrade)

    const invertedProvenance = evaluateShortLiquidityGateV2({
      ...base,
      freshTrade: {
        priceMicros: '500000000',
        eventAt: stale45s,
        ingestedAt: '2026-12-21T14:59:24.999Z',
      },
      tightFreshQuoteConfirmed: true,
    })
    expect(invertedProvenance.admitted).toBe(false)
    expect(invertedProvenance.usedTightQuoteFallback).toBe(false)
    expect(invertedProvenance.rejectionReasons).toContain(ShortLiquidityGateRejectionReason.InvalidTradeProvenance)

    const nonPositivePrice = evaluateShortLiquidityGateV2({
      ...base,
      freshTrade: { priceMicros: '0', eventAt: stale45s, ingestedAt: stale45s },
      tightFreshQuoteConfirmed: true,
    })
    expect(nonPositivePrice.admitted).toBe(false)
    expect(nonPositivePrice.usedTightQuoteFallback).toBe(false)
    expect(nonPositivePrice.rejectionReasons).toContain(ShortLiquidityGateRejectionReason.InvalidTradePrice)

    // Fresh trade with >25bp drift from bar close STILL fails closed even with tightFreshQuoteConfirmed: true.
    const freshDrifted = evaluateShortLiquidityGateV2({
      ...base,
      freshTrade: { priceMicros: '501300000', eventAt: freshTradeAt, ingestedAt: freshTradeAt }, // 26bp drift
      tightFreshQuoteConfirmed: true,
    })
    expect(freshDrifted.admitted).toBe(false)
    expect(freshDrifted.usedTightQuoteFallback).toBe(false)
    expect(freshDrifted.rejectionReasons).toContain(ShortLiquidityGateRejectionReason.TradeToBarCloseDriftExceedsCap)
  })

  test('non-mega-cap and excluded sparse symbols retain strict legacy 90% IEX bid-depth enforcement', () => {
    for (const symbol of [...EXCLUDED_SPARSE_IEX_SYMBOLS, 'XYZ']) {
      const fail89 = evaluateShortLiquidityGateV2({
        symbol,
        side: 'SHORT',
        plannedQuantityAtoms: 100n * quantityScale,
        plannedNotionalMicros: 100n * 100_000_000n,
        prior1mVolumeShares: 50_000n,
        displayedBidQuantityAtoms: 89n * quantityScale,
        observedAt,
        freshTrade: { priceMicros: '100000000', eventAt: freshTradeAt },
        completedBarClosePriceMicros: 100_000_000n,
      })
      expect(fail89.admitted).toBe(false)
      expect(fail89.mode).toBe(ShortLiquidityGateMode.LegacyIexBidDepth90Pct)
      expect(fail89.rejectionReasons).toEqual([ShortLiquidityGateRejectionReason.DisplayedBidDepthBelowMinimum])

      const pass90 = evaluateShortLiquidityGateV2({
        symbol,
        side: 'SHORT',
        plannedQuantityAtoms: 100n * quantityScale,
        plannedNotionalMicros: 100n * 100_000_000n,
        displayedBidQuantityAtoms: 90n * quantityScale,
      })
      expect(pass90.admitted).toBe(true)
      expect(pass90.mode).toBe(ShortLiquidityGateMode.LegacyIexBidDepth90Pct)
    }
  })

  test('evaluateFundedSellSizing under v57 keeps full mega-cap short size with 10% IEX bid depth while rejecting COHR and v56', () => {
    const makeShortPlan = (symbol: string, maxShares: bigint) => ({
      schemaVersion: 'bayn.jev-short-funded-exit-plan.v1' as const,
      maximumQuantityAtoms: (maxShares * quantityScale).toString(),
      saleNetProceedsMicros: (maxShares * 150_000_000n).toString(),
      collateralMicros: (maxShares * 225_000_000n).toString(),
      estimatedStopPnlMicros: '-1000000000',
      estimatedTargetPnlMicros: '2000000000',
      levels: {
        schemaVersion: 'bayn.jev-short-strategy-exit-plan.v1' as const,
        positionSide: 'SHORT' as const,
        rule: 'source-anchored-complete-plan' as const,
        source: {
          setup: ShortEntrySetup.ResistanceRejection as const,
          resistanceBarId: 'b1',
          supportBarId: 'b2',
          targetBasis: 'OBSERVED_SUPPORT' as const,
        },
        proposalId: 'a'.repeat(64),
        symbol,
        sourceStartAt: '2026-12-21T14:30:00.000Z',
        sourceEndAt: '2026-12-21T15:00:00.000Z',
        maximumHoldingMinutes: 385,
        minimumEntryPriceMicros: '150000000',
        stopPriceMicros: '151000000',
        stopLimitPriceMicros: '151300000',
        profitLimitPriceMicros: '148000000',
      },
    })
    const common = {
      capitalMicros: '100000000000', // $100k
      collateralCapitalMicros: '400000000000', // $400k BP
      precision: v57.executionModel.precision,
      enforceTargetWeightCap: true,
      minimumBidDepthCoverageBps: 9_000,
    }
    const amdPlan = makeShortPlan('AMD', 600n)
    const cohrPlan = makeShortPlan('COHR', 600n)

    // v57 mega-cap AMD with only 50 shares displayed bid (<< 90%) PASSES without truncation,
    // including after structuredClone / JSON round-trip (no WeakMap identity coupling).
    const clonedMode = JSON.parse(JSON.stringify(executionRiskParityMode(v57))) as ReturnType<
      typeof executionRiskParityMode
    >
    const v57Amd = Result.getOrThrow(
      evaluateFundedSellSizing({
        ...common,
        sizingMode: clonedMode,
        plans: { AMD: amdPlan },
        bidPriceMicros: { AMD: '150000000' },
        bidSize: { AMD: 50 },
        targetWeights: { AMD: -1.0 },
        plannedEntryPriceMicros: { AMD: '150000000' },
      }),
    )
    expect(BigInt(v57Amd.quantities['AMD']!)).toBe(600n * quantityScale)

    // v57 excluded sparse COHR with only 50 shares displayed bid FAILS legacy 90% gate!
    const v57Cohr = Result.getOrThrow(
      evaluateFundedSellSizing({
        ...common,
        sizingMode: executionRiskParityMode(v57),
        plans: { COHR: cohrPlan },
        bidPriceMicros: { COHR: '150000000' },
        bidSize: { COHR: 50 },
        targetWeights: { COHR: -1.0 },
        plannedEntryPriceMicros: { COHR: '150000000' },
      }),
    )
    expect(v57Cohr.quantities['COHR']).toBe('0')

    // v56 mega-cap AMD with only 50 shares displayed bid STILL FAILS legacy 90% gate!
    const v56Amd = Result.getOrThrow(
      evaluateFundedSellSizing({
        ...common,
        sizingMode: executionRiskParityMode(v56),
        plans: { AMD: amdPlan },
        bidPriceMicros: { AMD: '150000000' },
        bidSize: { AMD: 50 },
        targetWeights: { AMD: -1.0 },
        plannedEntryPriceMicros: { AMD: '150000000' },
      }),
    )
    expect(v56Amd.quantities['AMD']).toBe('0')
  })
})
