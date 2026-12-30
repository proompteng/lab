import { describe, expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import { cryptoMaximumTakerFeeBps } from '../broker/crypto-fees'
import { RiskOutcome } from '../execution/contracts'
import { quantityScale } from '../quantity'
import { calculateSessionFees } from '../strategy/execution-model/fees'
import {
  defaultXenonFrozenRankingInputs,
  makeXenonIntradayCorePolicy,
  XENON_BASE_RISK_MULTIPLIER,
  XENON_TRIPLE_RISK_MULTIPLIER,
  xenonIntradayCoreIdentity,
} from '../strategy/xenon-intraday-core/policy'
import {
  planXenonProtectiveBracket,
  usdToMicros,
  type XenonPlannedEnterOrder,
  type XenonSymbolMeta,
} from '../strategy/xenon-intraday-core/signals'
import { XenonIntradayCorePlanner } from '../strategy/xenon-intraday-core/signals'
import { decideJevEntry, JevEntryTargetSchema } from './decision'
import { entryCapacity } from './entry-capacity'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import { candidateJevProtocolV59Document } from './protocol'
import { v60EquityPolicyHash } from './protocol-schema'
import { compileJevEntry } from './runtime'
import { ShortLiquidityGateMode } from './short-liquidity-gate'
import { v52CandidateSymbols } from './v47-equity-policy'
import { selectFundedXenonBasket } from './xenon-basket'
import { fundXenonEntry, type FundedXenonEntry } from './xenon-orders'
import {
  buildAndDecodeExecutionDoc,
  buildBatchResultForFixture,
  makeScaleFixture,
  TRIPLE_RISK_FLAGS,
  type HeldPositionSpec,
} from './xenon-risk.test-support'
import { evaluateXenonPlanWithFullBasket, originatingXenonDecisionMinute } from './xenon-signals'

const entryPriceOf = (funded: FundedXenonEntry): bigint =>
  BigInt(
    'minimumEntryPriceMicros' in funded.exitPlan.levels
      ? funded.exitPlan.levels.minimumEntryPriceMicros
      : funded.exitPlan.levels.maximumEntryPriceMicros,
  )

const sharesOf = (funded: FundedXenonEntry): bigint => BigInt(funded.exitPlan.maximumQuantityAtoms) / quantityScale

const makeCustomSymbols = (
  overrides: Readonly<Record<string, Partial<Pick<XenonSymbolMeta, 'baseHalfSpreadBps' | 'tobUsd'>>>> = {},
): XenonSymbolMeta[] =>
  v52CandidateSymbols.map((symbol) => {
    const [baseHalfSpreadBps, tobUsd] = defaultXenonFrozenRankingInputs[symbol]
    const override = overrides[symbol]
    return {
      symbol,
      baseHalfSpreadBps: override?.baseHalfSpreadBps ?? baseHalfSpreadBps,
      tobUsd: override?.tobUsd ?? tobUsd,
      cluster: portfolioRiskClusterForSymbol(symbol) ?? 'OTHER',
    }
  })

const makeManualOrder = (input: {
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly refPriceUsd: number
  readonly notionalMicros: bigint
  readonly tag: XenonPlannedEnterOrder['tag']
  readonly stopBps?: number
  readonly maxHoldMinutes?: number
}): XenonPlannedEnterOrder => {
  const stopBps = input.stopBps ?? 150
  const bracketMicros = planXenonProtectiveBracket({
    symbol: input.symbol,
    side: input.side,
    refPriceMicros: usdToMicros(input.refPriceUsd),
    stopBps,
    stopLimitSlippageBps: 20,
    entryLimitSlippageBps: 10,
  })!
  return {
    action: 'ENTER',
    symbol: input.symbol,
    side: input.side,
    notionalUsd: Number(input.notionalMicros) / 1_000_000,
    notionalMicros: input.notionalMicros,
    stopPrice: Number(bracketMicros.stopPriceMicros) / 1_000_000,
    maxHoldMinutes: input.maxHoldMinutes ?? 149,
    tag: input.tag,
    bracketMicros,
  }
}

const runP2Planner = (input: {
  readonly equityMicros: bigint
  readonly riskMultiplier: 1 | 3
  readonly useStopLimitBracketRiskCapForP2?: boolean
  readonly symbols?: readonly XenonSymbolMeta[]
  readonly priceBySymbol?: Readonly<Record<string, number>>
  readonly defaultPrice?: number
  readonly direction?: 'LONG' | 'SHORT'
}) => {
  const policy = Result.getOrThrow(makeXenonIntradayCorePolicy('v2d_2phase'))
  const symbols = input.symbols ?? makeCustomSymbols()
  const nSym = symbols.length
  const allValid = Array.from({ length: nSym }, () => true)
  const equityUsd = Number(input.equityMicros) / 1_000_000
  const defaultPrice = input.defaultPrice ?? 100
  const dir = input.direction ?? 'LONG'
  const c150 = symbols.map((s) => input.priceBySymbol?.[s.symbol] ?? defaultPrice)
  const cm = c150.map((p) => Number((p * (dir === 'LONG' ? 1.004 : 0.996)).toFixed(4)))
  const vm = Array.from({ length: nSym }, () => 50_000)

  const planner = new XenonIntradayCorePlanner(policy, {
    riskMultiplier: input.riskMultiplier,
    ...(input.useStopLimitBracketRiskCapForP2 === undefined
      ? {}
      : { useStopLimitBracketRiskCapForP2: input.useStopLimitBracketRiskCapForP2 }),
  })
  planner.importHistory({
    histCloses: [symbols.map(() => defaultPrice)],
    histRanges: [symbols.map(() => 180)],
    histDvols: [symbols.map(() => 50_000_000)],
    lastSymbols: v52CandidateSymbols,
  })
  planner.onSessionStart({
    date: '2026-12-29',
    equityUsd,
    equityMicros: input.equityMicros,
    totalMinutes: 390,
    flattenBeforeCloseMinutes: 5,
    symbols,
    hasPrevDay: true,
    prevDay: { close: symbols.map(() => defaultPrice), rangeBps: symbols.map(() => 180) },
  })
  return planner
    .onBar(180, {
      totalMinutes: 390,
      positions: [],
      cm,
      vm,
      c150,
      valM: allValid,
      val150: allValid,
    })
    .filter((o): o is XenonPlannedEnterOrder => o.action === 'ENTER')
}

const makeFundingObs = (fixture: ReturnType<typeof makeScaleFixture>) => ({
  protocol: fixture.protocol,
  snapshot: fixture.snapshot,
  portfolio: fixture.portfolio,
  ...(fixture.observation.payload.equityShortEligibility === undefined
    ? {}
    : { equityShortEligibility: fixture.observation.payload.equityShortEligibility }),
  ...(fixture.observation.payload.xenonFilledSymbols === undefined
    ? {}
    : { xenonFilledSymbols: fixture.observation.payload.xenonFilledSymbols }),
})

const customLookupFromBatch = (batch: Awaited<ReturnType<typeof buildBatchResultForFixture>>) => {
  const bySymbol = new Map<
    string,
    { readonly request: NonNullable<ReturnType<typeof batch.requestsBySymbol.get>>; readonly rawResponse: unknown }
  >()
  for (const [symbol, request] of batch.requestsBySymbol.entries()) {
    bySymbol.set(symbol, { request, rawResponse: batch.responsesBySymbol.get(symbol) })
  }
  return (symbol: string) => bySymbol.get(symbol)
}

describe('V60 P2 sizing and reservation correctness', () => {
  test('P2 stop-limit risk cap releases stranded budget to ETF at $80k post-DD and INTC $15 SHORT tick-rounded boundaries while preserving V59/1x parity', () => {
    const policy = Result.getOrThrow(makeXenonIntradayCorePolicy('v2d_2phase'))
    const baseIdentity = Result.getOrThrow(xenonIntradayCoreIdentity(policy))

    // 1. Post-drawdown $80,000 equity (inside V8's $16,867.37 DD cap)
    const legacy80k = runP2Planner({
      equityMicros: 80_000_000_000n,
      riskMultiplier: XENON_TRIPLE_RISK_MULTIPLIER,
      useStopLimitBracketRiskCapForP2: false,
      defaultPrice: 100,
    })
    const fixed80k = runP2Planner({
      equityMicros: 80_000_000_000n,
      riskMultiplier: XENON_TRIPLE_RISK_MULTIPLIER,
      useStopLimitBracketRiskCapForP2: true,
      defaultPrice: 100,
    })
    expect(legacy80k).toHaveLength(3)
    expect(fixed80k).toHaveLength(3)
    const legacyEtf80k = legacy80k.find((o) => o.tag === 'P2_MID_ETF')!
    const fixedEtf80k = fixed80k.find((o) => o.tag === 'P2_MID_ETF')!
    expect(legacyEtf80k.notionalMicros).toBe(14_400_000_000n)
    // Each Core leg at ~$100.40 caps below $108k (~$93.4k), freeing ~$29k+ to ETF.
    expect(fixedEtf80k.notionalMicros).toBeGreaterThan(42_000_000_000n)
    expect(fixedEtf80k.notionalMicros - legacyEtf80k.notionalMicros).toBeGreaterThan(28_000_000_000n)
    const sumFixed80k = fixed80k.reduce((sum, o) => sum + o.notionalMicros, 0n)
    expect(sumFixed80k).toBeLessThanOrEqual((80_000_000_000n * 288n) / 100n)
    for (const o of fixed80k) {
      const perShare = o.bracketMicros.entryLimitPriceMicros - o.bracketMicros.stopLimitPriceMicros
      const shares = o.notionalMicros / o.bracketMicros.entryLimitPriceMicros
      expect(shares * perShare).toBeLessThanOrEqual((80_000_000_000n * 210n) / 10_000n)
    }

    // 2. Tuesday $92,500 equity with INTC SHORT @ $15.00 outward tick rounding (entry=$14.99, stopLimit=$15.27, risk=$0.28)
    const intcSymbols = makeCustomSymbols({
      INTC: { baseHalfSpreadBps: 0.5, tobUsd: 100_000 },
      NVDA: { baseHalfSpreadBps: 0.5, tobUsd: 100_000 },
    })
    const intcRefPx = 15 / 0.996
    const legacyIntc92k = runP2Planner({
      equityMicros: 92_500_000_000n,
      riskMultiplier: XENON_TRIPLE_RISK_MULTIPLIER,
      useStopLimitBracketRiskCapForP2: false,
      symbols: intcSymbols,
      priceBySymbol: { INTC: intcRefPx },
      direction: 'SHORT',
    })
    const fixedIntc92k = runP2Planner({
      equityMicros: 92_500_000_000n,
      riskMultiplier: XENON_TRIPLE_RISK_MULTIPLIER,
      useStopLimitBracketRiskCapForP2: true,
      symbols: intcSymbols,
      priceBySymbol: { INTC: intcRefPx },
      direction: 'SHORT',
    })
    const legacyIntc = legacyIntc92k.find((o) => o.symbol === 'INTC')!
    const fixedIntc = fixedIntc92k.find((o) => o.symbol === 'INTC')!
    expect(legacyIntc.notionalMicros).toBe(108_000_000_000n)
    expect(fixedIntc.bracketMicros.entryLimitPriceMicros).toBe(14_990_000n)
    expect(fixedIntc.bracketMicros.stopLimitPriceMicros).toBe(15_270_000n)
    // Exact floor(1942.50 / 0.28) * 14.99 = 6937 * 14.99 = $103,985.63
    expect(fixedIntc.notionalMicros).toBe(103_985_630_000n)
    expect(legacyIntc.notionalMicros - fixedIntc.notionalMicros).toBe(4_014_370_000n)

    // 3. $30,000 equity with INTC SHORT @ $15.00: legacy starves ETF below $3,000 minOrderNotionalUsd and drops it.
    const legacy30k = runP2Planner({
      equityMicros: 30_000_000_000n,
      riskMultiplier: XENON_TRIPLE_RISK_MULTIPLIER,
      useStopLimitBracketRiskCapForP2: false,
      symbols: intcSymbols,
      priceBySymbol: { INTC: intcRefPx },
      direction: 'SHORT',
    })
    const fixed30k = runP2Planner({
      equityMicros: 30_000_000_000n,
      riskMultiplier: XENON_TRIPLE_RISK_MULTIPLIER,
      useStopLimitBracketRiskCapForP2: true,
      symbols: intcSymbols,
      priceBySymbol: { INTC: intcRefPx },
      direction: 'SHORT',
    })
    expect(legacy30k.find((o) => o.tag === 'P2_MID_ETF')).toBeUndefined()
    const fixedEtf30k = fixed30k.find((o) => o.tag === 'P2_MID_ETF')
    expect(fixedEtf30k).toBeDefined()
    expect(fixedEtf30k!.notionalMicros).toBeGreaterThan(15_000_000_000n)

    // 4. Control: 1x planner output is unchanged whether flag is unset or false; V59 protocol identity untouched.
    const base1xDefault = runP2Planner({
      equityMicros: 92_500_000_000n,
      riskMultiplier: XENON_BASE_RISK_MULTIPLIER,
    })
    const base1xFalse = runP2Planner({
      equityMicros: 92_500_000_000n,
      riskMultiplier: XENON_BASE_RISK_MULTIPLIER,
      useStopLimitBracketRiskCapForP2: false,
    })
    expect(base1xFalse).toEqual(base1xDefault)
    expect(Result.getOrThrow(xenonIntradayCoreIdentity(policy))).toEqual(baseIdentity)
    expect(v60EquityPolicyHash).toBe('1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab')

    // 5. Caller wiring: evaluateXenonPlanWithFullBasket enables stop-limit cap for V60 only, never V59.
    const v60Fix = makeScaleFixture({
      minute: 180,
      shortAllowed: false,
      equityMicros: '80000000000',
      buyingPowerMicros: '320000000000',
    })
    const v59Fix = makeScaleFixture({
      minute: 180,
      shortAllowed: false,
      equityMicros: '80000000000',
      buyingPowerMicros: '320000000000',
      protocolDocument: candidateJevProtocolV59Document,
    })
    const v60Plan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(v60Fix.owned.verified, { graceMinutes: 2, featureFlags: TRIPLE_RISK_FLAGS }),
    ).fullOriginatingOrders.filter((o): o is XenonPlannedEnterOrder => o.action === 'ENTER')
    const v59Plan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(v59Fix.owned.verified, { graceMinutes: 2, featureFlags: TRIPLE_RISK_FLAGS }),
    ).fullOriginatingOrders.filter((o): o is XenonPlannedEnterOrder => o.action === 'ENTER')
    expect(v60Plan.find((o) => o.tag === 'P2_MID_ETF')!.notionalMicros).toBeGreaterThan(40_000_000_000n)
    expect(v59Plan.find((o) => o.tag === 'P2_MID_ETF')!.notionalMicros).toBe(4_800_000_000n)
  })

  test('V60 SHORT caps executable shares by prior-1m volume and sparse bid depth, freeing BP for sibling legs, and keeps V59 untouched', async () => {
    // 1. Mega-cap V60 3x SHORT with prior1mVolumeShares=1_200 -> 25% cap = 300 shares (instead of failing null).
    const thinShortFixture = makeScaleFixture({
      minute: 180,
      shortAllowed: true,
      decliningP2: true,
      barVolume: 1_200,
    })
    const thinObs = makeFundingObs(thinShortFixture)
    const thinOrder = makeManualOrder({
      symbol: 'QQQ',
      side: 'SHORT',
      refPriceUsd: 100,
      notionalMicros: 108_000_000_000n,
      tag: 'P2_MID_ETF',
    })
    const cap = entryCapacity(
      { protocol: thinShortFixture.protocol, portfolio: thinShortFixture.portfolio },
      { featureFlags: TRIPLE_RISK_FLAGS },
    )!
    const fundedThinShort = Result.getOrThrow(
      fundXenonEntry(thinObs, thinOrder, cap.availableSharesFor, {
        executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
        minute: 180,
        originatingMinute: 180,
        originatingBarCloseMicros: usdToMicros(100),
        featureFlags: TRIPLE_RISK_FLAGS,
        remainingOpenRiskMicros: cap.remainingOpenRiskMicros,
        buyingPowerMicros: cap.buyingPowerMicros,
      }),
    )
    expect(fundedThinShort).not.toBeNull()
    expect(sharesOf(fundedThinShort!)).toBe(300n)
    expect(fundedThinShort!.shortLiquidityGateDecision?.admitted).toBe(true)
    expect(fundedThinShort!.shortLiquidityGateDecision?.mode).toBe(ShortLiquidityGateMode.MegaCapTradeTapeParticipation)

    // Adverse: prior1mVolumeShares = 0 or 3 (25% = 0 shares) fails closed.
    for (const badVol of [0, 3]) {
      const badFix = makeScaleFixture({ minute: 180, shortAllowed: true, decliningP2: true, barVolume: badVol })
      expect(
        Result.getOrThrow(
          fundXenonEntry(makeFundingObs(badFix), thinOrder, cap.availableSharesFor, {
            executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
            minute: 180,
            originatingMinute: 180,
            originatingBarCloseMicros: usdToMicros(100),
            featureFlags: TRIPLE_RISK_FLAGS,
            remainingOpenRiskMicros: cap.remainingOpenRiskMicros,
            buyingPowerMicros: cap.buyingPowerMicros,
          }),
        ),
      ).toBeNull()
    }

    // Adverse: stale trade fails closed even when volume allows 300 shares.
    const staleTradeMs = Date.parse(thinShortFixture.snapshot.manifest.observedAt) - 35_000
    const staleIso = new Date(staleTradeMs).toISOString()
    const staleShortObs = {
      ...thinObs,
      snapshot: {
        ...thinShortFixture.snapshot,
        trades: thinShortFixture.snapshot.trades.map((t) =>
          t.symbol === 'QQQ' ? { ...t, eventAt: staleIso, ingestedAt: staleIso } : t,
        ),
        latestQuotes: {
          ...thinShortFixture.snapshot.latestQuotes,
          QQQ: {
            ...thinShortFixture.snapshot.latestQuotes['QQQ']!,
            bidPrice: 99.9,
            askPrice: 100.1,
          },
        },
      },
    }
    expect(
      Result.getOrThrow(
        fundXenonEntry(staleShortObs, thinOrder, cap.availableSharesFor, {
          executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
          minute: 180,
          originatingMinute: 180,
          originatingBarCloseMicros: usdToMicros(100),
          featureFlags: TRIPLE_RISK_FLAGS,
          remainingOpenRiskMicros: cap.remainingOpenRiskMicros,
          buyingPowerMicros: cap.buyingPowerMicros,
        }),
      ),
    ).toBeNull()

    // 2. Sparse IEX COHR V60 3x SHORT: partial displayed depth bidSize=150 caps to exact 150 shares; bidSize=0 fails closed.
    const cohrOrder = makeManualOrder({
      symbol: 'COHR',
      side: 'SHORT',
      refPriceUsd: 100,
      notionalMicros: 50_000_000_000n,
      tag: 'P2_MID_SEMI',
    })
    const withCohrBidSize = (bidSize: number) => ({
      ...thinObs,
      snapshot: {
        ...thinShortFixture.snapshot,
        latestQuotes: {
          ...thinShortFixture.snapshot.latestQuotes,
          COHR: { ...thinShortFixture.snapshot.latestQuotes['COHR']!, bidSize },
        },
      },
    })
    const cohrPartial = Result.getOrThrow(
      fundXenonEntry(withCohrBidSize(150), cohrOrder, cap.availableSharesFor, {
        executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
        minute: 180,
        originatingMinute: 180,
        originatingBarCloseMicros: usdToMicros(100),
        featureFlags: TRIPLE_RISK_FLAGS,
        remainingOpenRiskMicros: cap.remainingOpenRiskMicros,
        buyingPowerMicros: cap.buyingPowerMicros,
      }),
    )
    expect(cohrPartial).not.toBeNull()
    expect(sharesOf(cohrPartial!)).toBe(150n)
    expect(cohrPartial!.shortLiquidityGateDecision?.mode).toBe(ShortLiquidityGateMode.LegacyIexBidDepth90Pct)

    expect(
      Result.getOrThrow(
        fundXenonEntry(withCohrBidSize(0), cohrOrder, cap.availableSharesFor, {
          executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
          minute: 180,
          originatingMinute: 180,
          originatingBarCloseMicros: usdToMicros(100),
          featureFlags: TRIPLE_RISK_FLAGS,
          remainingOpenRiskMicros: cap.remainingOpenRiskMicros,
          buyingPowerMicros: cap.buyingPowerMicros,
        }),
      ),
    ).toBeNull()

    // 3. V59 short liquidity rejection stays untouched.
    const v59Fix = makeScaleFixture({
      minute: 180,
      shortAllowed: true,
      decliningP2: true,
      barVolume: 1_200,
      protocolDocument: candidateJevProtocolV59Document,
    })
    const v59Cap = entryCapacity({ protocol: v59Fix.protocol, portfolio: v59Fix.portfolio })!
    expect(
      Result.getOrThrow(
        fundXenonEntry(makeFundingObs(v59Fix), thinOrder, v59Cap.availableSharesFor, {
          executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
          minute: 180,
          originatingMinute: 180,
          originatingBarCloseMicros: usdToMicros(100),
        }),
      ),
    ).toBeNull()

    // 4. End-to-end V60 P2 SHORT multi-leg basket: thin Leg 1 capped to 300 shares ($45k BP) frees BP so legs 2 & 3 execute at full capacity.
    const basketFix = makeScaleFixture({
      minute: 180,
      shortAllowed: true,
      decliningP2: true,
      barVolume: 50_000,
      buyingPowerMicros: '250000000000', // $250k BP
    })
    const basePlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(basketFix.owned.verified, { graceMinutes: 2, featureFlags: TRIPLE_RISK_FLAGS }),
    )
    expect(basePlan.featureContexts.length).toBe(3)
    const thinLegSym = basePlan.featureContexts[0]!.order.symbol
    const patchedSnapshot = {
      ...basketFix.snapshot,
      bars: basketFix.snapshot.bars.map((b) => (b.symbol === thinLegSym ? { ...b, volume: 1_200 } : b)),
    }
    const basketObs = { ...makeFundingObs(basketFix), snapshot: patchedSnapshot }
    const basketCap = entryCapacity(
      { protocol: basketFix.protocol, portfolio: basketFix.portfolio },
      { featureFlags: TRIPLE_RISK_FLAGS },
    )!
    const batch = await buildBatchResultForFixture(basketFix, TRIPLE_RISK_FLAGS)
    const basketRes = Result.getOrThrow(
      selectFundedXenonBasket(basketObs, basketCap, basePlan, customLookupFromBatch(batch), {
        featureFlags: TRIPLE_RISK_FLAGS,
      }),
    )
    expect(basketRes.selected).toHaveLength(1)
    expect(basketRes.selected[0]!.symbol).toBe(thinLegSym)
    expect(BigInt(basketRes.selected[0]!.exitPlan.maximumQuantityAtoms) / quantityScale).toBe(300n)

    // Full V8 execution document path succeeds with dispatchable: true & Approved.
    const thinDocBatch = await buildBatchResultForFixture(thinShortFixture, TRIPLE_RISK_FLAGS)
    const thinDocTarget = Result.getOrThrow(decideJevEntry(thinDocBatch.evidence, { featureFlags: TRIPLE_RISK_FLAGS }))
    expect(thinDocTarget.selectedSymbols).toHaveLength(1)
    const thinDocSym = thinDocTarget.selectedSymbols[0]!
    const thinDocPricing = thinShortFixture.makePricingSnapshot(
      thinDocTarget.selectedSymbols,
      new Date(Date.parse(thinDocBatch.decidedAt) + 10).toISOString(),
    )
    const thinDocCompiled = Result.getOrThrow(
      compileJevEntry(thinDocTarget, thinShortFixture.snapshot, thinDocPricing, { featureFlags: TRIPLE_RISK_FLAGS }),
    )
    const thinDoc = await buildAndDecodeExecutionDoc(thinShortFixture, thinDocCompiled)
    expect(thinDoc.dispatchable).toBe(true)
    expect(thinDoc.deltaRisk[0]?.evaluation.decision.outcome).toBe(RiskOutcome.Approved)
    expect(BigInt(thinDoc.targetPlan.intentTargets[0]!.quantityAtoms) / quantityScale).toBe(300n)
    expect(thinDoc.targetPlan.intentTargets[0]!.symbol).toBe(thinDocSym)
  })

  test('upperPpb no longer strands headroom on gross nominal excess or double-floors exact tick/share boundaries', async () => {
    // 1. 2-leg P2 LONG basket where raw nominal ($237.5k) > BP ($215k), while actual executable basket (~$214k) fits.
    const fixture = makeScaleFixture({
      minute: 180,
      shortAllowed: false,
      barVolume: 50_000,
      equityMicros: '100000000000', // $100k
      buyingPowerMicros: '215000000000', // $215k BP
    })
    const fullPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fixture.owned.verified, { graceMinutes: 2, featureFlags: TRIPLE_RISK_FLAGS }),
    )
    const [ctxA, ctxB] = fullPlan.featureContexts
    const orderA = makeManualOrder({
      symbol: ctxA!.order.symbol,
      side: 'LONG',
      refPriceUsd: 100.2,
      notionalMicros: 120_000_000_000n, // gross nominal exceeds per-order risk cap (~$116.6k executable)
      tag: 'P2_MID_SEMI',
    })
    const orderB = makeManualOrder({
      symbol: ctxB!.order.symbol,
      side: 'LONG',
      refPriceUsd: 100.2,
      notionalMicros: 117_500_000_000n, // capped down by per-order risk cap (~$116.6k or less)
      tag: 'P2_MID_ETF',
    })
    // Compute exact standalone executable cost of orderA + orderB so BP fits executable basket strictly below raw nominal ($237.5k).
    const baseCap = entryCapacity(
      { protocol: fixture.protocol, portfolio: fixture.portfolio },
      { featureFlags: TRIPLE_RISK_FLAGS },
    )!
    const standaloneA = Result.getOrThrow(
      fundXenonEntry(makeFundingObs(fixture), orderA, baseCap.availableSharesFor, {
        executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
        minute: 180,
        originatingMinute: 180,
        originatingBarCloseMicros: usdToMicros(100.2),
        featureFlags: TRIPLE_RISK_FLAGS,
        remainingOpenRiskMicros: baseCap.remainingOpenRiskMicros,
        buyingPowerMicros: 400_000_000_000n,
      }),
    )!
    const standaloneB = Result.getOrThrow(
      fundXenonEntry(makeFundingObs(fixture), orderB, baseCap.availableSharesFor, {
        executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
        minute: 180,
        originatingMinute: 180,
        originatingBarCloseMicros: usdToMicros(100.2),
        featureFlags: TRIPLE_RISK_FLAGS,
        remainingOpenRiskMicros: baseCap.remainingOpenRiskMicros,
        buyingPowerMicros: 400_000_000_000n,
      }),
    )!
    const exactExecBp =
      BigInt('acquisitionCostMicros' in standaloneA.exitPlan ? standaloneA.exitPlan.acquisitionCostMicros : '0') +
      BigInt('acquisitionCostMicros' in standaloneB.exitPlan ? standaloneB.exitPlan.acquisitionCostMicros : '0')
    expect(exactExecBp).toBeLessThan(orderA.notionalMicros + orderB.notionalMicros)

    const tightBpFixture = makeScaleFixture({
      minute: 180,
      shortAllowed: false,
      barVolume: 50_000,
      equityMicros: '100000000000',
      buyingPowerMicros: exactExecBp.toString(),
    })
    const tightCap = entryCapacity(
      { protocol: tightBpFixture.protocol, portfolio: tightBpFixture.portfolio },
      { featureFlags: TRIPLE_RISK_FLAGS },
    )!
    const batch = await buildBatchResultForFixture(tightBpFixture, TRIPLE_RISK_FLAGS)
    const twoLegPlan = {
      ...fullPlan,
      fullOriginatingOrders: [orderA, orderB],
      featureContexts: [
        { ...ctxA!, order: orderA },
        { ...ctxB!, order: orderB },
      ],
    }
    const twoLegBasket = Result.getOrThrow(
      selectFundedXenonBasket(makeFundingObs(tightBpFixture), tightCap, twoLegPlan, customLookupFromBatch(batch), {
        featureFlags: TRIPLE_RISK_FLAGS,
      }),
    )
    expect(twoLegBasket.selected).toHaveLength(1)
    // Leg A must execute at 100% of its standalone shares (zero stranding from gross-nominal upperPpb).
    expect(BigInt(twoLegBasket.selected[0]!.exitPlan.maximumQuantityAtoms) / quantityScale).toBe(sharesOf(standaloneA))

    // 2. Exact 1-share and 100-share tick boundaries (LONG and SHORT at $650.00):
    // Double-flooring upperPpb + scaleNotionalMicrosFloorToCents previously dropped $650.00 -> $649.99 (0 or 99 shares).
    for (const side of ['LONG', 'SHORT'] as const) {
      for (const targetShares of [1n, 100n] as const) {
        const pxUsd = 650
        const bFix = makeScaleFixture({
          minute: 180,
          shortAllowed: true,
          decliningP2: side === 'SHORT',
          quotePriceUsd: pxUsd,
          barVolume: 50_000,
          equityMicros: '100000000000',
          buyingPowerMicros: '400000000000',
        })
        const bPlan = Result.getOrThrow(
          evaluateXenonPlanWithFullBasket(bFix.owned.verified, { graceMinutes: 2, featureFlags: TRIPLE_RISK_FLAGS }),
        )
        const leg = bPlan.featureContexts[0]!
        const order = makeManualOrder({
          symbol: leg.order.symbol,
          side,
          refPriceUsd: pxUsd,
          notionalMicros: targetShares * 650_000_000n + 20_000_000n, // slight excess nominal to force scaling check
          tag: 'P2_MID_SEMI',
        })
        const entryLimit = side === 'LONG' ? 650_020_000n : 649_980_000n
        const notional = targetShares * entryLimit
        const entryFees = Result.getOrThrow(
          calculateSessionFees(
            [
              {
                symbol: leg.order.symbol,
                side: side === 'SHORT' ? 'sell' : 'buy',
                quantityAtoms: targetShares * quantityScale,
                notionalMicros: notional,
              },
            ],
            bFix.protocol.executionModel,
            1_000_000n,
            cryptoMaximumTakerFeeBps,
            bFix.snapshot.manifest.rangeEndAt,
          ),
        ).cashMicros
        const exactBp = side === 'SHORT' ? (notional * 3n + 1n) / 2n + entryFees : notional + entryFees
        const exactFix = makeScaleFixture({
          minute: 180,
          shortAllowed: true,
          decliningP2: side === 'SHORT',
          quotePriceUsd: pxUsd,
          barVolume: 50_000,
          equityMicros: '100000000000',
          buyingPowerMicros: exactBp.toString(),
        })
        const exactCap = entryCapacity(
          { protocol: exactFix.protocol, portfolio: exactFix.portfolio },
          { featureFlags: TRIPLE_RISK_FLAGS },
        )!
        const bBatch = await buildBatchResultForFixture(exactFix, TRIPLE_RISK_FLAGS)
        const oneLegPlan = {
          ...bPlan,
          fullOriginatingOrders: [order],
          featureContexts: [{ ...leg, order, originatingBarCloseMicros: usdToMicros(pxUsd) }],
        }
        const exactObs = {
          ...makeFundingObs(exactFix),
          snapshot: {
            ...exactFix.snapshot,
            bars: exactFix.snapshot.bars.map((b) => ({
              ...b,
              close: pxUsd,
              open: pxUsd,
              high: pxUsd + 0.05,
              low: pxUsd - 0.05,
            })),
          },
        }
        const exactRes = Result.getOrThrow(
          selectFundedXenonBasket(exactObs, exactCap, oneLegPlan, customLookupFromBatch(bBatch), {
            featureFlags: TRIPLE_RISK_FLAGS,
          }),
        )
        expect(exactRes.selected).toHaveLength(1)
        expect(BigInt(exactRes.selected[0]!.exitPlan.maximumQuantityAtoms) / quantityScale).toBe(targetShares)

        // Adverse: 1 micro below exact BP drops 1 share (or rejects at 1 share).
        const shortBpFix = makeScaleFixture({
          minute: 180,
          shortAllowed: true,
          decliningP2: side === 'SHORT',
          quotePriceUsd: pxUsd,
          barVolume: 50_000,
          equityMicros: '100000000000',
          buyingPowerMicros: (exactBp - 1n).toString(),
        })
        const shortBpCap = entryCapacity(
          { protocol: shortBpFix.protocol, portfolio: shortBpFix.portfolio },
          { featureFlags: TRIPLE_RISK_FLAGS },
        )!
        const shortBpObs = {
          ...makeFundingObs(shortBpFix),
          snapshot: {
            ...shortBpFix.snapshot,
            bars: shortBpFix.snapshot.bars.map((b) => ({
              ...b,
              close: pxUsd,
              open: pxUsd,
              high: pxUsd + 0.05,
              low: pxUsd - 0.05,
            })),
          },
        }
        const shortBpRes = Result.getOrThrow(
          selectFundedXenonBasket(shortBpObs, shortBpCap, oneLegPlan, customLookupFromBatch(bBatch), {
            featureFlags: TRIPLE_RISK_FLAGS,
          }),
        )
        if (targetShares === 1n) {
          expect(shortBpRes.selected).toEqual([])
        } else {
          expect(shortBpRes.selected).toHaveLength(1)
          expect(BigInt(shortBpRes.selected[0]!.exitPlan.maximumQuantityAtoms) / quantityScale).toBe(targetShares - 1n)
        }
      }
    }
  })

  test('heldCapPpb does not shrink follow-on P2 leg when leader filled 100% of its stop-limit cap, and enforces slot/cluster limits', async () => {
    // 1. P2_MID_ETF wins priority and fills 100% of its 210bp per-order stop-limit cap (~$108k < nominal $135k).
    // Follow-on Core leg must NOT be falsely shrunk by heldCapPpb to ($108k/$135k = 0.8x).
    const baseFix = makeScaleFixture({
      minute: 180,
      shortAllowed: false,
      barVolume: 50_000,
    })
    const fullPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(baseFix.owned.verified, { graceMinutes: 2, featureFlags: TRIPLE_RISK_FLAGS }),
    )
    const etfCtx = fullPlan.featureContexts.find((c) => c.order.tag === 'P2_MID_ETF')!
    const coreCtx = fullPlan.featureContexts.find((c) => c.order.tag !== 'P2_MID_ETF')!
    const etfOrder = makeManualOrder({
      symbol: etfCtx.order.symbol,
      side: 'LONG',
      refPriceUsd: 100.2,
      notionalMicros: 135_000_000_000n,
      tag: 'P2_MID_ETF',
    })
    const coreOrder = makeManualOrder({
      symbol: coreCtx.order.symbol,
      side: 'LONG',
      refPriceUsd: 100.2,
      notionalMicros: 108_000_000_000n,
      tag: coreCtx.order.tag,
    })
    const flatCap = entryCapacity(
      { protocol: baseFix.protocol, portfolio: baseFix.portfolio },
      { featureFlags: TRIPLE_RISK_FLAGS },
    )!
    const etfStandalone = Result.getOrThrow(
      fundXenonEntry(makeFundingObs(baseFix), etfOrder, flatCap.availableSharesFor, {
        executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
        minute: 180,
        originatingMinute: 180,
        originatingBarCloseMicros: usdToMicros(100.2),
        featureFlags: TRIPLE_RISK_FLAGS,
        remainingOpenRiskMicros: flatCap.remainingOpenRiskMicros,
        buyingPowerMicros: flatCap.buyingPowerMicros,
      }),
    )!
    const coreStandalone = Result.getOrThrow(
      fundXenonEntry(makeFundingObs(baseFix), coreOrder, flatCap.availableSharesFor, {
        executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
        minute: 180,
        originatingMinute: 180,
        originatingBarCloseMicros: usdToMicros(100.2),
        featureFlags: TRIPLE_RISK_FLAGS,
        remainingOpenRiskMicros: flatCap.remainingOpenRiskMicros,
        buyingPowerMicros: flatCap.buyingPowerMicros,
      }),
    )!
    const etfShares = sharesOf(etfStandalone)
    const etfEntry = entryPriceOf(etfStandalone)
    const etfHeld: HeldPositionSpec = {
      symbol: etfOrder.symbol,
      quantityAtoms: (etfShares * quantityScale).toString(),
      marketPriceMicros: etfEntry.toString(),
      averageEntryPriceMicros: etfEntry.toString(),
      stopPriceMicros: etfStandalone.exitPlan.levels.stopPriceMicros,
      stopLimitPriceMicros: etfStandalone.exitPlan.levels.stopLimitPriceMicros,
      profitLimitPriceMicros: etfStandalone.exitPlan.levels.profitLimitPriceMicros,
    }
    const followFix = makeScaleFixture({
      minute: 180,
      shortAllowed: false,
      barVolume: 50_000,
      heldPositions: [etfHeld],
      xenonFilledSymbols: [etfOrder.symbol],
    })
    const followCap = entryCapacity(
      { protocol: followFix.protocol, portfolio: followFix.portfolio },
      { featureFlags: TRIPLE_RISK_FLAGS },
    )!
    const followBatch = await buildBatchResultForFixture(followFix, TRIPLE_RISK_FLAGS)
    const followPlan = {
      ...fullPlan,
      fullOriginatingOrders: [etfOrder, coreOrder],
      featureContexts: [
        { ...etfCtx, order: etfOrder },
        { ...coreCtx, order: coreOrder },
      ],
    }
    const followBasket = Result.getOrThrow(
      selectFundedXenonBasket(makeFundingObs(followFix), followCap, followPlan, customLookupFromBatch(followBatch), {
        featureFlags: TRIPLE_RISK_FLAGS,
      }),
    )
    expect(followBasket.selected).toHaveLength(1)
    expect(followBasket.selected[0]!.symbol).toBe(coreOrder.symbol)
    expect(BigInt(followBasket.selected[0]!.exitPlan.maximumQuantityAtoms) / quantityScale).toBe(
      sharesOf(coreStandalone),
    )

    // 2. Existing 3 held positions leave only 1 of 4 maximumPositions slots:
    // fundV60Basket must reject the illegal 2-pending-leg choice so the top-priority single leg gets full capacity.
    const heldThree: HeldPositionSpec[] = ['AAPL', 'MSFT', 'GOOGL'].map((symbol) => ({
      symbol,
      quantityAtoms: (50n * quantityScale).toString(),
      marketPriceMicros: '100200000',
      stopPriceMicros: '98700000',
      stopLimitPriceMicros: '98500000',
      profitLimitPriceMicros: '115000000',
    }))
    const threeHeldFix = makeScaleFixture({
      minute: 180,
      shortAllowed: false,
      barVolume: 50_000,
      heldPositions: heldThree,
    })
    const threeHeldCap = entryCapacity(
      { protocol: threeHeldFix.protocol, portfolio: threeHeldFix.portfolio },
      { featureFlags: TRIPLE_RISK_FLAGS },
    )!
    const threeHeldPending = fullPlan.featureContexts.filter((c) => !['AAPL', 'MSFT', 'GOOGL'].includes(c.order.symbol))
    expect(threeHeldPending.length).toBeGreaterThanOrEqual(2)
    const threeHeldPlan = {
      ...fullPlan,
      fullOriginatingOrders: threeHeldPending.map((c) => c.order),
      featureContexts: threeHeldPending,
    }
    const threeHeldBatch = await buildBatchResultForFixture(baseFix, TRIPLE_RISK_FLAGS)
    const threeHeldRes = Result.getOrThrow(
      selectFundedXenonBasket(
        makeFundingObs(threeHeldFix),
        threeHeldCap,
        threeHeldPlan,
        customLookupFromBatch(threeHeldBatch),
        { featureFlags: TRIPLE_RISK_FLAGS },
      ),
    )
    expect(threeHeldRes.selected).toHaveLength(1)
    const selectedLeg = threeHeldRes.selected[0]!
    const selectedOrder = threeHeldPlan.featureContexts.find((c) => c.order.symbol === selectedLeg.symbol)!.order
    const selectedStandalone = Result.getOrThrow(
      fundXenonEntry(makeFundingObs(threeHeldFix), selectedOrder, threeHeldCap.availableSharesFor, {
        executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
        minute: 180,
        originatingMinute: originatingXenonDecisionMinute(180, 2, threeHeldFix.protocol)!,
        originatingBarCloseMicros: usdToMicros(100.2),
        featureFlags: TRIPLE_RISK_FLAGS,
        remainingOpenRiskMicros: threeHeldCap.remainingOpenRiskMicros,
        buyingPowerMicros: threeHeldCap.buyingPowerMicros,
      }),
    )!
    expect(BigInt(selectedLeg.exitPlan.maximumQuantityAtoms) / quantityScale).toBe(sharesOf(selectedStandalone))

    // 2b. Existing 1 SEMICONDUCTORS:LONG position leaves only 1 cluster slot:
    // fundV60Basket must reject 2 pending SEMICONDUCTORS:LONG legs so the top-priority leg gets full capacity.
    const semiHeldFix = makeScaleFixture({
      minute: 180,
      shortAllowed: false,
      barVolume: 50_000,
      heldPositions: [
        {
          symbol: 'AMD',
          quantityAtoms: (50n * quantityScale).toString(),
          marketPriceMicros: '100200000',
          stopPriceMicros: '98700000',
          stopLimitPriceMicros: '98500000',
          profitLimitPriceMicros: '115000000',
        },
      ],
    })
    const semiHeldCap = entryCapacity(
      { protocol: semiHeldFix.protocol, portfolio: semiHeldFix.portfolio },
      { featureFlags: TRIPLE_RISK_FLAGS },
    )!
    const semiPending = fullPlan.featureContexts.filter(
      (c) => portfolioRiskClusterForSymbol(c.order.symbol) === 'SEMICONDUCTORS' && c.order.symbol !== 'AMD',
    )
    expect(semiPending.length).toBe(2)
    const semiHeldPlan = {
      ...fullPlan,
      fullOriginatingOrders: semiPending.map((c) => c.order),
      featureContexts: semiPending,
    }
    const semiHeldRes = Result.getOrThrow(
      selectFundedXenonBasket(
        makeFundingObs(semiHeldFix),
        semiHeldCap,
        semiHeldPlan,
        customLookupFromBatch(threeHeldBatch),
        { featureFlags: TRIPLE_RISK_FLAGS },
      ),
    )
    expect(semiHeldRes.selected).toHaveLength(1)
    const semiSelected = semiHeldRes.selected[0]!
    const semiOrder = semiPending.find((c) => c.order.symbol === semiSelected.symbol)!.order
    const semiStandalone = Result.getOrThrow(
      fundXenonEntry(makeFundingObs(semiHeldFix), semiOrder, semiHeldCap.availableSharesFor, {
        executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
        minute: 180,
        originatingMinute: originatingXenonDecisionMinute(180, 2, semiHeldFix.protocol)!,
        originatingBarCloseMicros: usdToMicros(100.2),
        featureFlags: TRIPLE_RISK_FLAGS,
        remainingOpenRiskMicros: semiHeldCap.remainingOpenRiskMicros,
        buyingPowerMicros: semiHeldCap.buyingPowerMicros,
      }),
    )!
    expect(BigInt(semiSelected.exitPlan.maximumQuantityAtoms) / quantityScale).toBe(sharesOf(semiStandalone))

    // 3. End-to-end invariant: cold replay, compile, V8 execution doc, and per-order risk bound.
    const docFix = makeScaleFixture({
      minute: 180,
      shortAllowed: false,
      barVolume: 50_000,
      equityMicros: '80000000000',
      buyingPowerMicros: '320000000000',
    })
    const docBatch = await buildBatchResultForFixture(docFix, TRIPLE_RISK_FLAGS)
    const docTarget = Result.getOrThrow(decideJevEntry(docBatch.evidence, { featureFlags: TRIPLE_RISK_FLAGS }))
    expect(docTarget.selectedSymbols).toHaveLength(1)
    const coldDecoded = Schema.decodeUnknownSync(JevEntryTargetSchema)(JSON.parse(JSON.stringify(docTarget)))
    const docPricing = docFix.makePricingSnapshot(
      coldDecoded.selectedSymbols,
      new Date(Date.parse(docBatch.decidedAt) + 10).toISOString(),
    )
    const docCompiled = Result.getOrThrow(
      compileJevEntry(coldDecoded, docFix.snapshot, docPricing, { featureFlags: TRIPLE_RISK_FLAGS }),
    )
    const doc = await buildAndDecodeExecutionDoc(docFix, docCompiled)
    expect(doc.dispatchable).toBe(true)
    expect(doc.deltaRisk[0]?.evaluation.decision.outcome).toBe(RiskOutcome.Approved)
    const docSym = coldDecoded.selectedSymbols[0]!
    const docPlan = coldDecoded.exitPolicy.plans[docSym]!
    const docLoss =
      'collateralMicros' in docPlan
        ? -BigInt(docPlan.estimatedStopPnlMicros)
        : BigInt(docPlan.acquisitionCostMicros) - BigInt(docPlan.estimatedStopNetMicros)
    expect(docLoss).toBeLessThanOrEqual((80_000_000_000n * 210n) / 10_000n)
  })

  test('F1 short hedge is not independently clipped under thin short liquidity, and held P2 SHORT partial fill stays capped under falling volume', async () => {
    // 1. P1 regression: V60 F1_MEGA_HEDGE SHORT exceeding prior-1m liquidity must fail closed in fundXenonEntry
    // rather than independently shrinking the hedge leg against unscaled long siblings.
    const f1Fix = makeScaleFixture({
      minute: 1,
      shortAllowed: true,
      barVolume: 50_000,
    })
    const f1Plan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(f1Fix.owned.verified, { graceMinutes: 2, featureFlags: TRIPLE_RISK_FLAGS }),
    )
    const f1Hedge = f1Plan.fullOriginatingOrders.find(
      (o): o is Extract<typeof o, { readonly action: 'ENTER' }> => o.action === 'ENTER' && o.tag === 'F1_MEGA_HEDGE',
    )!
    expect(f1Hedge.side).toBe('SHORT')
    const thinF1Obs = {
      ...makeFundingObs(f1Fix),
      snapshot: {
        ...f1Fix.snapshot,
        bars: f1Fix.snapshot.bars.map((b) => (b.symbol === f1Hedge.symbol ? { ...b, volume: 1_200 } : b)),
      },
    }
    const f1Cap = entryCapacity(
      { protocol: f1Fix.protocol, portfolio: f1Fix.portfolio },
      { featureFlags: TRIPLE_RISK_FLAGS },
    )!
    const thinF1Result = Result.getOrThrow(
      fundXenonEntry(thinF1Obs, f1Hedge, f1Cap.availableSharesFor, {
        executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
        minute: 1,
        originatingMinute: 1,
        originatingBarCloseMicros: usdToMicros(100.2),
        featureFlags: TRIPLE_RISK_FLAGS,
        remainingOpenRiskMicros: f1Cap.remainingOpenRiskMicros,
        buyingPowerMicros: f1Cap.buyingPowerMicros,
      }),
    )
    expect(thinF1Result).toBeNull()

    // 2. P2 regression: a 50% partial fill on a held P2 SHORT leg keeps its heldCapPpb ceiling
    // even when latest bar volume falls on a follow-on grace bar (no live liquidity drift).
    const baseShortFix = makeScaleFixture({
      minute: 180,
      shortAllowed: true,
      decliningP2: true,
      barVolume: 50_000,
    })
    const shortPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(baseShortFix.owned.verified, {
        graceMinutes: 2,
        featureFlags: TRIPLE_RISK_FLAGS,
      }),
    )
    expect(shortPlan.featureContexts.length).toBeGreaterThanOrEqual(2)
    const [leaderCtx, siblingCtx] = shortPlan.featureContexts
    const leaderOrder = leaderCtx!.order
    const siblingOrder = siblingCtx!.order
    expect(leaderOrder.side).toBe('SHORT')
    expect(siblingOrder.side).toBe('SHORT')

    const shortFlatCap = entryCapacity(
      { protocol: baseShortFix.protocol, portfolio: baseShortFix.portfolio },
      { featureFlags: TRIPLE_RISK_FLAGS },
    )!
    const leaderFull = Result.getOrThrow(
      fundXenonEntry(makeFundingObs(baseShortFix), leaderOrder, shortFlatCap.availableSharesFor, {
        executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
        minute: 180,
        originatingMinute: 180,
        originatingBarCloseMicros: usdToMicros(100),
        featureFlags: TRIPLE_RISK_FLAGS,
        remainingOpenRiskMicros: shortFlatCap.remainingOpenRiskMicros,
        buyingPowerMicros: shortFlatCap.buyingPowerMicros,
      }),
    )!
    const siblingFull = Result.getOrThrow(
      fundXenonEntry(makeFundingObs(baseShortFix), siblingOrder, shortFlatCap.availableSharesFor, {
        executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
        minute: 180,
        originatingMinute: 180,
        originatingBarCloseMicros: usdToMicros(100),
        featureFlags: TRIPLE_RISK_FLAGS,
        remainingOpenRiskMicros: shortFlatCap.remainingOpenRiskMicros,
        buyingPowerMicros: shortFlatCap.buyingPowerMicros,
      }),
    )!
    const leaderHalfShares = sharesOf(leaderFull) / 2n
    const leaderEntry = entryPriceOf(leaderFull)
    const heldShortFollowFix = makeScaleFixture({
      minute: 180,
      shortAllowed: true,
      decliningP2: true,
      barVolume: 50_000,
      heldPositions: [
        {
          symbol: leaderOrder.symbol,
          quantityAtoms: (-(leaderHalfShares * quantityScale)).toString(),
          marketPriceMicros: leaderEntry.toString(),
          averageEntryPriceMicros: leaderEntry.toString(),
          stopPriceMicros: leaderFull.exitPlan.levels.stopPriceMicros,
          stopLimitPriceMicros: leaderFull.exitPlan.levels.stopLimitPriceMicros,
          profitLimitPriceMicros: leaderFull.exitPlan.levels.profitLimitPriceMicros,
        },
      ],
      xenonFilledSymbols: [leaderOrder.symbol],
    })
    const fallenVolumeObs = {
      ...makeFundingObs(heldShortFollowFix),
      snapshot: {
        ...heldShortFollowFix.snapshot,
        bars: heldShortFollowFix.snapshot.bars.map((b) =>
          b.symbol === leaderOrder.symbol ? { ...b, volume: 400 } : b,
        ),
      },
    }
    const followCap = entryCapacity(
      { protocol: heldShortFollowFix.protocol, portfolio: heldShortFollowFix.portfolio },
      { featureFlags: TRIPLE_RISK_FLAGS },
    )!
    const followBatch = await buildBatchResultForFixture(heldShortFollowFix, TRIPLE_RISK_FLAGS)
    const twoLegPlan = {
      ...shortPlan,
      fullOriginatingOrders: [leaderOrder, siblingOrder],
      featureContexts: [leaderCtx!, siblingCtx!],
    }
    const followRes = Result.getOrThrow(
      selectFundedXenonBasket(fallenVolumeObs, followCap, twoLegPlan, customLookupFromBatch(followBatch), {
        featureFlags: TRIPLE_RISK_FLAGS,
      }),
    )
    expect(followRes.selected).toHaveLength(1)
    expect(followRes.selected[0]!.symbol).toBe(siblingOrder.symbol)
    const siblingShares = BigInt(followRes.selected[0]!.exitPlan.maximumQuantityAtoms) / quantityScale
    // Must stay scaled near ~50% of standalone sibling shares, not erased by falling leader bar volume.
    expect(siblingShares).toBeLessThanOrEqual((sharesOf(siblingFull) * 55n) / 100n)
    expect(siblingShares).toBeGreaterThan((sharesOf(siblingFull) * 45n) / 100n)
  })
})
