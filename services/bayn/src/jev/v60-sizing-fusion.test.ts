import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { priceBracketEntry } from '../execution/mutation-authority/bracket-risk'
import { quantityScale } from '../quantity'
import {
  planXenonProtectiveBracket,
  usdToMicros,
  type XenonPlannedEnterOrder,
} from '../strategy/xenon-intraday-core/signals'
import { JevBatchPlanVersion } from './batch'
import { entryCapacity } from './entry-capacity'
import { candidateJevProtocolV59Document } from './protocol'
import { portfolioRiskPolicyHash } from './portfolio-risk-allocator'
import { v60EquityPolicyHash } from './protocol-schema'
import { ShortLiquidityGateMode } from './short-liquidity-gate'
import { prepareJevTradingSignalBatch } from './trading-signals'
import {
  protectiveStopLimitSlippageBps,
  tradeAnchoredEntryPolicyForProtocol,
  v58SafetyTakeProfitBps,
  v60PortfolioRiskPolicy,
} from './v47-equity-policy'
import { isTradeAnchoredEntryPolicyV2 } from './trade-anchored-entry'
import { selectFundedXenonBasket } from './xenon-basket'
import {
  conservativeXenonEntryEconomics,
  conservativeXenonExposurePriceMicros,
  maxExecutableV60Shares,
} from './xenon-economics'
import { requestedCandidateSymbols } from './xenon-observed.test-support'
import { canFundV60ObservedOrder, fundXenonEntry, priceXenonEntry, v60HeldP2ScaleCapPpb } from './xenon-orders'
import {
  buildBatchResultForFixture,
  makeScaleFixture,
  OBSERVED_TRIPLE_RISK_FLAGS,
  TRIPLE_RISK_FLAGS,
  type HeldPositionSpec,
} from './xenon-risk.test-support'
import { evaluateXenonPlanWithFullBasket, originatingXenonDecisionMinute } from './xenon-signals'

type Fixture = ReturnType<typeof makeScaleFixture>
type Capacity = NonNullable<ReturnType<typeof entryCapacity>>
type Batch = Awaited<ReturnType<typeof buildBatchResultForFixture>>

const capOf = (fix: Fixture, flags = OBSERVED_TRIPLE_RISK_FLAGS): Capacity =>
  entryCapacity({ protocol: fix.protocol, portfolio: fix.portfolio }, { featureFlags: flags })!

const obsOf = (fix: Fixture) => ({
  protocol: fix.protocol,
  snapshot: fix.snapshot,
  portfolio: fix.portfolio,
  ...(fix.observation.payload.equityShortEligibility === undefined
    ? {}
    : { equityShortEligibility: fix.observation.payload.equityShortEligibility }),
  ...(fix.observation.payload.xenonFilledSymbols === undefined
    ? {}
    : { xenonFilledSymbols: fix.observation.payload.xenonFilledSymbols }),
})

const lookupFrom = (batch: Batch) => (symbol: string) => {
  const request = batch.requestsBySymbol.get(symbol)
  return request === undefined ? undefined : { request, rawResponse: batch.responsesBySymbol.get(symbol) }
}

const makeOrder = (
  fix: Fixture,
  symbol: string,
  side: 'LONG' | 'SHORT',
  originPxUsd: number,
  notionalMicros: bigint,
  tag: XenonPlannedEnterOrder['tag'] = 'P2_MID_ETF',
  stopBps = tag === 'P2_MID_ETF' ? 100 : 150,
): XenonPlannedEnterOrder => {
  const policy = tradeAnchoredEntryPolicyForProtocol(fix.protocol)
  const bracketMicros = planXenonProtectiveBracket({
    symbol,
    side,
    refPriceMicros: usdToMicros(originPxUsd),
    stopBps,
    stopLimitSlippageBps: protectiveStopLimitSlippageBps(fix.protocol),
    entryLimitSlippageBps: isTradeAnchoredEntryPolicyV2(policy) ? policy.maximumEntryLimitOffsetBps : 10,
    safetyTakeProfitBps: v58SafetyTakeProfitBps,
  })!
  return {
    action: 'ENTER',
    symbol,
    side,
    tag,
    notionalUsd: Number(notionalMicros) / 1_000_000,
    notionalMicros,
    stopPrice: Number(bracketMicros.stopPriceMicros) / 1_000_000,
    maxHoldMinutes: 90,
    bracketMicros,
  }
}

const priceOrder = (
  obs: ReturnType<typeof obsOf>,
  order: XenonPlannedEnterOrder,
  minute: number,
  originPxUsd: number,
) => {
  const lastBar = obs.snapshot.bars.findLast(
    (bar) =>
      bar.symbol === order.symbol &&
      bar.final &&
      Date.parse(bar.eventAt) === Date.parse(obs.snapshot.manifest.rangeEndAt) - 60_000,
  )!
  const tradePolicy = tradeAnchoredEntryPolicyForProtocol(obs.protocol)
  return Result.getOrThrow(
    priceXenonEntry({
      symbol: order.symbol,
      side: order.side,
      protocol: obs.protocol,
      snapshot: obs.snapshot,
      lastBar,
      originatingBarCloseMicros: usdToMicros(originPxUsd),
      minute,
      originatingMinute: originatingXenonDecisionMinute(minute, 2, obs.protocol) ?? minute,
      stopBps: order.bracketMicros.stopDistanceBps,
      options: isTradeAnchoredEntryPolicyV2(tradePolicy) ? { tradeAnchoredEntryPolicy: tradePolicy } : undefined,
    }),
  )
}

const fundLeg = (
  obs: ReturnType<typeof obsOf>,
  order: XenonPlannedEnterOrder,
  cap: Capacity,
  minute: number,
  originPxUsd: number,
) => {
  const tradePolicy = tradeAnchoredEntryPolicyForProtocol(obs.protocol)
  return Result.getOrThrow(
    fundXenonEntry(obs, order, cap.availableSharesFor, {
      executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
      minute,
      originatingMinute: originatingXenonDecisionMinute(minute, 2, obs.protocol) ?? minute,
      originatingBarCloseMicros: usdToMicros(originPxUsd),
      featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
      remainingOpenRiskMicros: cap.remainingOpenRiskMicros,
      buyingPowerMicros: cap.buyingPowerMicros,
      ...(isTradeAnchoredEntryPolicyV2(tradePolicy) ? { tradeAnchoredEntryPolicy: tradePolicy } : {}),
    }),
  )
}

describe('V60 unified sizing, collateral economics, and preselection fusion', () => {
  test('preserves pinned V60 policy hashes and V59 replay independence', () => {
    expect(v60EquityPolicyHash).toBe('1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab')
    expect(Result.getOrThrow(portfolioRiskPolicyHash(v60PortfolioRiskPolicy))).toBe(
      '8e76ec33f9bbaae10073c14d85d3b1694c6b5d7c126292da664d0990e63458dd',
    )

    const v59Fix = makeScaleFixture({
      minute: 180,
      shortAllowed: false,
      equityMicros: '80000000000',
      buyingPowerMicros: '320000000000',
      protocolDocument: candidateJevProtocolV59Document,
    })
    const v59Plan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(v59Fix.owned.verified, { graceMinutes: 2, featureFlags: TRIPLE_RISK_FLAGS }),
    ).fullOriginatingOrders.filter((o): o is XenonPlannedEnterOrder => o.action === 'ENTER')
    expect(v59Plan.find((o) => o.tag === 'P2_MID_ETF')!.notionalMicros).toBe(4_800_000_000n)
  })

  test('binds exposurePriceMicros and fees-at-collateral identically across preselection, funding, and P7 authority for LONG and SHORT', () => {
    for (const side of ['LONG', 'SHORT'] as const) {
      const short = side === 'SHORT'
      const fix = makeScaleFixture({
        minute: 180,
        shortAllowed: short,
        decliningP2: short,
        quotePriceUsd: 100.02,
        initialHalfSpreadUsd: 0.02,
        barVolume: 200_000,
      })
      const baseObs = obsOf(fix)
      const obs = {
        ...baseObs,
        snapshot: {
          ...baseObs.snapshot,
          trades: baseObs.snapshot.trades.filter((t) => t.symbol !== 'NVDA'),
        },
      }
      const order = makeOrder(fix, 'NVDA', side, 100.0, 120_000_000_000n, 'P2_MID_SEMI', 150)
      const priced = priceOrder(obs, order, 180, 100.0)!
      expect(priced).not.toBeNull()

      const expectedExposurePrice = conservativeXenonExposurePriceMicros({
        side,
        entryPriceMicros: priced.entry,
        bidMicros: priced.bid,
        askMicros: priced.ask,
        recoveredWideQuote: priced.tradeAnchoredEntryDecision?.recoveredFromWideIexSpread === true,
      })
      expect(expectedExposurePrice).toBeGreaterThanOrEqual(priced.entry)
      if (short) expect(expectedExposurePrice).toBe(priced.bid > priced.entry ? priced.bid : priced.entry)
      else expect(expectedExposurePrice).toBe(priced.ask > priced.entry ? priced.ask : priced.entry)

      const baseCap = capOf(fix)
      const observedExposureArgs: (bigint | undefined)[] = []
      const spyCap: Capacity = {
        ...baseCap,
        availableSharesFor: (s, e, sl, exp) => {
          observedExposureArgs.push(exp)
          return baseCap.availableSharesFor(s, e, sl, exp)
        },
      }

      const preOk = Result.getOrThrow(
        canFundV60ObservedOrder({
          observation: obs,
          order,
          priced,
          originatingBarCloseMicros: usdToMicros(100.0),
          minute: 180,
          originatingMinute: 180,
          capacity: spyCap,
          stage: 'verified',
          featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
        }),
      )
      const funded = fundLeg(obs, order, spyCap, 180, 100.0)!
      expect(preOk).toBe(true)
      expect(funded).not.toBeNull()
      expect(observedExposureArgs).toEqual([expectedExposurePrice, expectedExposurePrice])

      const econ = funded.conservativeEconomics!
      const shares = BigInt(econ.quantityAtoms) / quantityScale
      const feeAt = obs.snapshot.manifest.rangeEndAt
      const recomputed = Result.getOrThrow(
        conservativeXenonEntryEconomics({
          protocol: fix.protocol,
          symbol: 'NVDA',
          side,
          feeAt,
          entryPriceMicros: priced.entry,
          exposurePriceMicros: expectedExposurePrice,
          stopLimitPriceMicros: priced.stopLimitPriceMicros,
          shares,
        }),
      )
      expect(econ).toEqual(recomputed)

      const authority = Result.getOrThrow(
        priceBracketEntry(
          { symbol: 'NVDA', quantityAtoms: econ.quantityAtoms.toString(), limitPriceMicros: priced.entry.toString() },
          short
            ? {
                _tag: 'EquityShortBracket',
                stopPriceMicros: priced.stopPriceMicros.toString(),
                stopLimitPriceMicros: priced.stopLimitPriceMicros.toString(),
                profitLimitPriceMicros: priced.target.toString(),
              }
            : {
                _tag: 'Bracket',
                stopPriceMicros: priced.stopPriceMicros.toString(),
                stopLimitPriceMicros: priced.stopLimitPriceMicros.toString(),
                profitLimitPriceMicros: priced.target.toString(),
              },
          feeAt,
          expectedExposurePrice,
        ),
      )
      expect(authority.lossMicros).toBe(econ.conservativeStopLossMicros)
      expect(authority.requiredBuyingPowerMicros).toBe(econ.requiredBuyingPowerMicros)

      // Exact BP boundary: exact requiredBuyingPowerMicros passes both preselection and funding; -1n drops 1 share.
      const exactBpCap: Capacity = { ...baseCap, buyingPowerMicros: econ.requiredBuyingPowerMicros }
      const minusOneBpCap: Capacity = { ...baseCap, buyingPowerMicros: econ.requiredBuyingPowerMicros - 1n }
      expect(
        Result.getOrThrow(
          canFundV60ObservedOrder({
            observation: obs,
            order,
            priced,
            originatingBarCloseMicros: usdToMicros(100.0),
            minute: 180,
            originatingMinute: 180,
            capacity: exactBpCap,
            stage: 'verified',
            featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
          }),
        ),
      ).toBe(true)
      expect(fundLeg(obs, order, exactBpCap, 180, 100.0)?.conservativeEconomics?.quantityAtoms).toBe(econ.quantityAtoms)
      expect(fundLeg(obs, order, minusOneBpCap, 180, 100.0)?.conservativeEconomics?.quantityAtoms).toBe(
        (shares - 1n) * quantityScale,
      )
      // Exposure price < entry price must fail closed to 0 shares in maxExecutableV60Shares.
      const inverted = Result.getOrThrow(
        maxExecutableV60Shares({
          protocol: fix.protocol,
          symbol: 'NVDA',
          side,
          feeAt,
          entryPriceMicros: priced.entry,
          exposurePriceMicros: priced.entry - 1n,
          stopLimitPriceMicros: priced.stopLimitPriceMicros,
          upperShares: shares,
          maxSymbolExposureMicros: baseCap.maxSymbolExposureMicros!,
          riskBudgetMicros: baseCap.perOrderRiskBudgetMicros,
        }),
      )
      expect(inverted.shares).toBe(0n)
    }
  })

  test('agrees across preselection and final funding on 3x triple notional with constrained depth (full, partial, zero, F1 hedge)', () => {
    const fix = makeScaleFixture({ minute: 180, shortAllowed: true, decliningP2: true, barVolume: 1_200 })
    const obs = obsOf(fix)
    const cap = capOf(fix)
    const qqqOrder = makeOrder(fix, 'QQQ', 'SHORT', 100, 108_000_000_000n, 'P2_MID_ETF')
    const qqqPriced = priceOrder(obs, qqqOrder, 180, 100)!

    // Partial mega-cap SHORT (volume=1,200 -> 25% = 300 shares) admitted at both preselection and funding.
    expect(
      Result.getOrThrow(
        canFundV60ObservedOrder({
          observation: obs,
          order: qqqOrder,
          priced: qqqPriced,
          originatingBarCloseMicros: usdToMicros(100),
          minute: 180,
          originatingMinute: 180,
          capacity: cap,
          stage: 'verified',
          featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
        }),
      ),
    ).toBe(true)
    const qqqFunded = fundLeg(obs, qqqOrder, cap, 180, 100)!
    expect(BigInt(qqqFunded.exitPlan.maximumQuantityAtoms) / quantityScale).toBe(300n)
    expect(qqqFunded.shortLiquidityGateDecision?.mode).toBe(ShortLiquidityGateMode.MegaCapTradeTapeParticipation)

    // Zero whole-share mega-cap SHORT (volume=3 -> 25% = 0 shares) rejected identically at both.
    const zeroFix = makeScaleFixture({ minute: 180, shortAllowed: true, decliningP2: true, barVolume: 3 })
    const zeroObs = obsOf(zeroFix)
    const zeroPriced = priceOrder(zeroObs, qqqOrder, 180, 100)!
    expect(
      Result.getOrThrow(
        canFundV60ObservedOrder({
          observation: zeroObs,
          order: qqqOrder,
          priced: zeroPriced,
          originatingBarCloseMicros: usdToMicros(100),
          minute: 180,
          originatingMinute: 180,
          capacity: capOf(zeroFix),
          stage: 'verified',
          featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
        }),
      ),
    ).toBe(false)
    expect(fundLeg(zeroObs, qqqOrder, capOf(zeroFix), 180, 100)).toBeNull()

    // F1 opening hedge must remain fail-closed under constrained volume (no asymmetric hedge shrinking).
    const f1Fix = makeScaleFixture({ minute: 1, shortAllowed: true, barVolume: 50_000 })
    const f1Hedge = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(f1Fix.owned.verified, { graceMinutes: 2, featureFlags: TRIPLE_RISK_FLAGS }),
    ).fullOriginatingOrders.find((o): o is XenonPlannedEnterOrder => o.action === 'ENTER' && o.tag === 'F1_MEGA_HEDGE')!
    const thinF1Obs = {
      ...obsOf(f1Fix),
      snapshot: {
        ...f1Fix.snapshot,
        bars: f1Fix.snapshot.bars.map((b) => (b.symbol === f1Hedge.symbol ? { ...b, volume: 1_200 } : b)),
      },
    }
    expect(fundLeg(thinF1Obs, f1Hedge, capOf(f1Fix), 1, 100.2)).toBeNull()
  })

  test('enforces #17870 post-fee profitability identically at preselection and final funding', () => {
    // Construct a LONG order where target barely equals entry so fees erode profit <= acquisitionCostMicros.
    const fix = makeScaleFixture({ minute: 180, shortAllowed: false, barVolume: 50_000 })
    const obs = obsOf(fix)
    const cap = capOf(fix)
    const baseOrder = makeOrder(fix, 'NVDA', 'LONG', 100, 108_000_000_000n, 'P2_MID_SEMI', 150)
    const basePriced = priceOrder(obs, baseOrder, 180, 100)!
    const zeroProfitPriced = { ...basePriced, target: basePriced.entry + 1_000n } // +0.1bp < round-trip fees

    expect(
      Result.getOrThrow(
        canFundV60ObservedOrder({
          observation: obs,
          order: baseOrder,
          priced: zeroProfitPriced,
          originatingBarCloseMicros: usdToMicros(100),
          minute: 180,
          originatingMinute: 180,
          capacity: cap,
          stage: 'verified',
          featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
        }),
      ),
    ).toBe(false)

    // Wide spread / stale trade where #17870 priceXenonEntry returns null fails closed at preselection too.
    const staleIso = new Date(Date.parse(fix.snapshot.manifest.observedAt) - 35_000).toISOString()
    const staleObs = {
      ...obs,
      snapshot: {
        ...obs.snapshot,
        trades: obs.snapshot.trades.map((t) =>
          t.symbol === 'NVDA' ? { ...t, eventAt: staleIso, ingestedAt: staleIso } : t,
        ),
        latestQuotes: {
          ...obs.snapshot.latestQuotes,
          NVDA: { ...obs.snapshot.latestQuotes['NVDA']!, bidPrice: 99.8, askPrice: 100.2 },
        },
      },
    }
    expect(priceOrder(staleObs, baseOrder, 180, 100)).toBeNull()
    expect(fundLeg(staleObs, baseOrder, cap, 180, 100)).toBeNull()
  })

  test('shares v60HeldP2ScaleCapPpb between preselection and basket funding on held P2 SHORT price improvement', async () => {
    const baseFix = makeScaleFixture({
      minute: 180,
      shortAllowed: true,
      decliningP2: true,
      barVolume: 50_000,
      equityMicros: '93005280000',
      buyingPowerMicros: '372021120000',
    })
    const plan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(baseFix.owned.verified, {
        graceMinutes: 2,
        featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
      }),
    )
    const firstOrder = plan.fullOriginatingOrders.find(
      (o): o is XenonPlannedEnterOrder => o.action === 'ENTER' && o.side === 'SHORT',
    )!
    const followOn = plan.fullOriginatingOrders.find(
      (o): o is XenonPlannedEnterOrder => o.action === 'ENTER' && o.symbol !== firstOrder.symbol,
    )!
    const limitPx = firstOrder.bracketMicros.entryLimitPriceMicros
    const avgFillPx = limitPx + 40_000n // filled $0.04 better than SHORT limit
    const stopPx = firstOrder.bracketMicros.stopPriceMicros
    const stopLimPx = firstOrder.bracketMicros.stopLimitPriceMicros
    const cap0 = capOf(baseFix)
    const heldFit = Result.getOrThrow(
      maxExecutableV60Shares({
        protocol: baseFix.protocol,
        symbol: firstOrder.symbol,
        side: 'SHORT',
        feeAt: baseFix.snapshot.manifest.rangeEndAt,
        entryPriceMicros: limitPx,
        exposurePriceMicros: avgFillPx,
        stopLimitPriceMicros: stopLimPx,
        upperShares: firstOrder.notionalMicros / limitPx,
        maxSymbolExposureMicros: cap0.maxSymbolExposureMicros!,
        riskBudgetMicros: cap0.perOrderRiskBudgetMicros,
      }),
    )
    expect(heldFit.shares).toBeGreaterThan(0n)

    const heldSpec: HeldPositionSpec = {
      symbol: firstOrder.symbol,
      quantityAtoms: (-heldFit.shares * quantityScale).toString(),
      averageEntryPriceMicros: avgFillPx.toString(),
      marketPriceMicros: avgFillPx.toString(),
      stopPriceMicros: stopPx.toString(),
      stopLimitPriceMicros: stopLimPx.toString(),
      profitLimitPriceMicros: (firstOrder.bracketMicros.safetyTakeProfitPriceMicros ?? 80_000_000n).toString(),
    }
    const heldFix = makeScaleFixture({
      minute: 181,
      shortAllowed: true,
      decliningP2: true,
      barVolume: 50_000,
      equityMicros: '93005280000',
      buyingPowerMicros: '372021120000',
      heldPositions: [heldSpec],
      xenonFilledSymbols: [firstOrder.symbol],
    })
    const heldCap = capOf(heldFix)
    const scaleCap = Result.getOrThrow(
      v60HeldP2ScaleCapPpb({
        protocol: heldFix.protocol,
        feeAt: heldFix.snapshot.manifest.rangeEndAt,
        equityMicros: heldCap.equityMicros,
        maxSymbolExposureMicros: heldCap.maxSymbolExposureMicros!,
        perOrderRiskBudgetMicros: heldCap.perOrderRiskBudgetMicros,
        positions: heldFix.portfolio.brokerState.positions,
        heldOrders: [firstOrder],
        useExecutableRiskCap: true,
      }),
    )
    expect(scaleCap).toBe(1_000_000_000n)

    const batch = await buildBatchResultForFixture(heldFix, OBSERVED_TRIPLE_RISK_FLAGS)
    const basket = Result.getOrThrow(
      selectFundedXenonBasket(obsOf(heldFix), heldCap, plan, lookupFrom(batch), {
        featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
      }),
    )
    expect(basket.selected.length).toBeGreaterThanOrEqual(1)
    expect(basket.entryPlanRejections).toEqual({})

    const followOnCtx = plan.featureContexts.find((c) => c.order.symbol === followOn.symbol)!
    const followOnPriced = priceOrder(
      obsOf(heldFix),
      followOn,
      181,
      Number(followOnCtx.originatingBarCloseMicros) / 1_000_000,
    )
    expect(followOnPriced).not.toBeNull()
    expect(
      Result.getOrThrow(
        canFundV60ObservedOrder({
          observation: obsOf(heldFix),
          order: followOn,
          priced: followOnPriced!,
          originatingBarCloseMicros: followOnCtx.originatingBarCloseMicros,
          minute: 181,
          originatingMinute: 180,
          capacity: heldCap,
          pinnedOrders: [firstOrder],
          stage: 'verified',
          featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
        }),
      ),
    ).toBe(true)
  })

  test('fails closed on breached held protection and rejects adverse heldNetMicros exceeding maxPortfolioNetMicros', () => {
    // Breached LONG stop-limit (mark <= stopLimitPriceMicros) must yield entryCapacity === null and zero Jev calls.
    const breached = makeScaleFixture({
      minute: 180,
      shortAllowed: false,
      heldPositions: [
        {
          symbol: 'AMZN',
          quantityAtoms: (100n * quantityScale).toString(),
          averageEntryPriceMicros: '100000000',
          marketPriceMicros: '98000000',
          stopPriceMicros: '98500000',
          stopLimitPriceMicros: '98300000',
          profitLimitPriceMicros: '115000000',
        },
      ],
    })
    expect(entryCapacity(breached.owned.verified, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS })).toBeNull()
    const expiresAt = new Date(
      Date.parse(breached.observation.payload.observedAt) + breached.protocol.inferenceValidityMs,
    ).toISOString()
    const prepared = Result.getOrThrow(
      prepareJevTradingSignalBatch(breached.owned, expiresAt, JevBatchPlanVersion.V8, {
        featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
      }),
    )
    expect(requestedCandidateSymbols(prepared.plan)).toEqual([])

    // Adverse heldNetMicros already at maxPortfolioNetMicros rejects new same-side exposure at preselection.
    const cleanFix = makeScaleFixture({ minute: 180, shortAllowed: false, barVolume: 50_000 })
    const cleanObs = obsOf(cleanFix)
    const order = makeOrder(cleanFix, 'NVDA', 'LONG', 100, 50_000_000_000n, 'P2_MID_SEMI', 150)
    const priced = priceOrder(cleanObs, order, 180, 100)!
    const baseCap = capOf(cleanFix)
    const adverseCap: Capacity = {
      ...baseCap,
      heldNetMicros: baseCap.maxPortfolioNetMicros,
      availableSharesFor: (side, e, sl, exp) => baseCap.availableSharesFor(side, e, sl, exp),
    }
    expect(
      Result.getOrThrow(
        canFundV60ObservedOrder({
          observation: cleanObs,
          order,
          priced,
          originatingBarCloseMicros: usdToMicros(100),
          minute: 180,
          originatingMinute: 180,
          capacity: adverseCap,
          stage: 'verified',
          featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
        }),
      ),
    ).toBe(false)
  })

  test('enforces 3x #17870 (88474b21) marketable overlap of trade and quote limits for LONG and SHORT across preselection, funding, and P7 authority', () => {
    for (const side of ['LONG', 'SHORT'] as const) {
      const short = side === 'SHORT'
      const fix = makeScaleFixture({
        minute: 180,
        shortAllowed: short,
        decliningP2: short,
        quotePriceUsd: 100.0,
        initialHalfSpreadUsd: 0.01,
        barVolume: 200_000,
      })
      const baseObs = obsOf(fix)
      const q = baseObs.snapshot.latestQuotes['NVDA']!
      // Small pullback leaves fresh trade just outside the spread (100.01 LONG, 99.99 SHORT);
      // overlap of the trade and quote limits retains 100.10 LONG / 99.90 SHORT.
      const bidPrice = short ? 100 : 99.98
      const askPrice = short ? 100.02 : 100
      const tradePrice = short ? 99.99 : 100.01
      const tradeEventAt = new Date(Date.parse(baseObs.snapshot.manifest.observedAt) - 2_000).toISOString()
      const obs = {
        ...baseObs,
        snapshot: {
          ...baseObs.snapshot,
          latestQuotes: {
            ...baseObs.snapshot.latestQuotes,
            NVDA: { ...q, bidPrice, askPrice, bidSize: 5_000, askSize: 5_000 },
          },
          trades: [
            ...baseObs.snapshot.trades.filter((t) => t.symbol !== 'NVDA'),
            {
              ...baseObs.snapshot.trades.find((t) => t.symbol === 'NVDA')!,
              price: tradePrice,
              eventAt: tradeEventAt,
              ingestedAt: tradeEventAt,
            },
          ],
        },
      }
      const order = makeOrder(fix, 'NVDA', side, 100.0, 120_000_000_000n, 'P2_MID_SEMI', 150)
      const priced = priceOrder(obs, order, 180, 100.0)!
      expect(priced).not.toBeNull()
      // Bounded marketable overlap retains 100.10 LONG / 99.90 SHORT.
      expect(priced.entry).toBe(short ? 99_900_000n : 100_100_000n)

      const cap = capOf(fix)
      const preOk = Result.getOrThrow(
        canFundV60ObservedOrder({
          observation: obs,
          order,
          priced,
          originatingBarCloseMicros: usdToMicros(100.0),
          minute: 180,
          originatingMinute: 180,
          capacity: cap,
          stage: 'verified',
          featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
        }),
      )
      const funded = fundLeg(obs, order, cap, 180, 100.0)!
      expect(preOk).toBe(true)
      expect(funded).not.toBeNull()
      const econ = funded.conservativeEconomics!
      expect(econ.exposureNotionalMicros).toBe(
        (BigInt(econ.quantityAtoms) / quantityScale) *
          conservativeXenonExposurePriceMicros({
            side,
            entryPriceMicros: priced.entry,
            bidMicros: priced.bid,
            askMicros: priced.ask,
            recoveredWideQuote: priced.tradeAnchoredEntryDecision?.recoveredFromWideIexSpread === true,
          }),
      )
      const authority = Result.getOrThrow(
        priceBracketEntry(
          { symbol: 'NVDA', quantityAtoms: econ.quantityAtoms.toString(), limitPriceMicros: priced.entry.toString() },
          short
            ? {
                _tag: 'EquityShortBracket',
                stopPriceMicros: priced.stopPriceMicros.toString(),
                stopLimitPriceMicros: priced.stopLimitPriceMicros.toString(),
                profitLimitPriceMicros: priced.target.toString(),
              }
            : {
                _tag: 'Bracket',
                stopPriceMicros: priced.stopPriceMicros.toString(),
                stopLimitPriceMicros: priced.stopLimitPriceMicros.toString(),
                profitLimitPriceMicros: priced.target.toString(),
              },
          obs.snapshot.manifest.rangeEndAt,
          econ.exposureNotionalMicros / (BigInt(econ.quantityAtoms) / quantityScale),
        ),
      )
      expect(authority.lossMicros).toBe(econ.conservativeStopLossMicros)
      expect(authority.requiredBuyingPowerMicros).toBe(econ.requiredBuyingPowerMicros)
    }
  })
})
