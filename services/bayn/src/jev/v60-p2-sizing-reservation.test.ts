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
  XenonIntradayCorePlanner,
  type XenonPlannedEnterOrder,
  type XenonSymbolMeta,
} from '../strategy/xenon-intraday-core/signals'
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

type Fixture = ReturnType<typeof makeScaleFixture>
type Capacity = NonNullable<ReturnType<typeof entryCapacity>>
type Batch = Awaited<ReturnType<typeof buildBatchResultForFixture>>

const sharesOf = (funded: FundedXenonEntry): bigint => BigInt(funded.exitPlan.maximumQuantityAtoms) / quantityScale
const entryPriceOf = (funded: FundedXenonEntry): bigint =>
  BigInt(
    'minimumEntryPriceMicros' in funded.exitPlan.levels
      ? funded.exitPlan.levels.minimumEntryPriceMicros
      : funded.exitPlan.levels.maximumEntryPriceMicros,
  )
const capOf = (fix: Fixture, flags = TRIPLE_RISK_FLAGS): Capacity =>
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
const fundLeg = (
  obs: ReturnType<typeof obsOf>,
  order: XenonPlannedEnterOrder,
  cap: Capacity,
  minute: number,
  originPxUsd: number,
  isV60 = true,
) =>
  Result.getOrThrow(
    fundXenonEntry(obs, order, cap.availableSharesFor, {
      executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
      minute,
      originatingMinute: originatingXenonDecisionMinute(minute, 2, obs.protocol) ?? minute,
      originatingBarCloseMicros: usdToMicros(originPxUsd),
      ...(isV60
        ? {
            featureFlags: TRIPLE_RISK_FLAGS,
            remainingOpenRiskMicros: cap.remainingOpenRiskMicros,
            buyingPowerMicros: cap.buyingPowerMicros,
          }
        : {}),
    }),
  )
const patchBarVolume = (fix: Fixture, symbol: string, volume: number) => ({
  ...obsOf(fix),
  snapshot: { ...fix.snapshot, bars: fix.snapshot.bars.map((b) => (b.symbol === symbol ? { ...b, volume } : b)) },
})
const patchBarPrice = (fix: Fixture, pxUsd: number) => ({
  ...obsOf(fix),
  snapshot: {
    ...fix.snapshot,
    bars: fix.snapshot.bars.map((b) => ({ ...b, close: pxUsd, open: pxUsd, high: pxUsd + 0.05, low: pxUsd - 0.05 })),
  },
})
const makeOrder = (
  symbol: string,
  side: 'LONG' | 'SHORT',
  refPriceUsd: number,
  notionalMicros: bigint,
  tag: XenonPlannedEnterOrder['tag'],
): XenonPlannedEnterOrder => {
  const bracketMicros = planXenonProtectiveBracket({
    symbol,
    side,
    refPriceMicros: usdToMicros(refPriceUsd),
    stopBps: 150,
    stopLimitSlippageBps: 20,
    entryLimitSlippageBps: 10,
  })!
  return {
    action: 'ENTER',
    symbol,
    side,
    notionalUsd: Number(notionalMicros) / 1_000_000,
    notionalMicros,
    stopPrice: Number(bracketMicros.stopPriceMicros) / 1_000_000,
    maxHoldMinutes: 149,
    tag,
    bracketMicros,
  }
}
const makeSymbols = (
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
const runP2Planner = (input: {
  readonly equityMicros: bigint
  readonly riskMultiplier: 1 | 3
  readonly useStopLimitBracketRiskCapForP2?: boolean
  readonly symbols?: readonly XenonSymbolMeta[]
  readonly priceBySymbol?: Readonly<Record<string, number>>
  readonly direction?: 'LONG' | 'SHORT'
}) => {
  const policy = Result.getOrThrow(makeXenonIntradayCorePolicy('v2d_2phase'))
  const symbols = input.symbols ?? makeSymbols()
  const allValid = symbols.map(() => true)
  const dir = input.direction ?? 'LONG'
  const c150 = symbols.map((s) => input.priceBySymbol?.[s.symbol] ?? 100)
  const planner = new XenonIntradayCorePlanner(policy, {
    riskMultiplier: input.riskMultiplier,
    ...(input.useStopLimitBracketRiskCapForP2 === undefined
      ? {}
      : { useStopLimitBracketRiskCapForP2: input.useStopLimitBracketRiskCapForP2 }),
  })
  planner.importHistory({
    histCloses: [symbols.map(() => 100)],
    histRanges: [symbols.map(() => 180)],
    histDvols: [symbols.map(() => 50_000_000)],
    lastSymbols: v52CandidateSymbols,
  })
  planner.onSessionStart({
    date: '2026-12-29',
    equityUsd: Number(input.equityMicros) / 1_000_000,
    equityMicros: input.equityMicros,
    totalMinutes: 390,
    flattenBeforeCloseMinutes: 5,
    symbols,
    hasPrevDay: true,
    prevDay: { close: symbols.map(() => 100), rangeBps: symbols.map(() => 180) },
  })
  return planner
    .onBar(180, {
      totalMinutes: 390,
      positions: [],
      cm: c150.map((p) => Number((p * (dir === 'LONG' ? 1.004 : 0.996)).toFixed(4))),
      vm: symbols.map(() => 50_000),
      c150,
      valM: allValid,
      val150: allValid,
    })
    .filter((o): o is XenonPlannedEnterOrder => o.action === 'ENTER')
}
const exactLegBp = (fix: Fixture, symbol: string, side: 'LONG' | 'SHORT', shares: bigint, entryLimit: bigint) => {
  const notional = shares * entryLimit
  const entryFees = Result.getOrThrow(
    calculateSessionFees(
      [
        {
          symbol,
          side: side === 'SHORT' ? 'sell' : 'buy',
          quantityAtoms: shares * quantityScale,
          notionalMicros: notional,
        },
      ],
      fix.protocol.executionModel,
      1_000_000n,
      cryptoMaximumTakerFeeBps,
      fix.snapshot.manifest.rangeEndAt,
    ),
  ).cashMicros
  return (side === 'SHORT' ? (notional * 3n + 1n) / 2n : notional) + entryFees
}

describe('V60 P2 sizing and reservation correctness', () => {
  test('stop-limit risk cap releases stranded P2 budget to ETF and preserves V59/1x identity', () => {
    const policy = Result.getOrThrow(makeXenonIntradayCorePolicy('v2d_2phase'))
    const baseIdentity = Result.getOrThrow(xenonIntradayCoreIdentity(policy))

    const legacy80k = runP2Planner({
      equityMicros: 80_000_000_000n,
      riskMultiplier: XENON_TRIPLE_RISK_MULTIPLIER,
      useStopLimitBracketRiskCapForP2: false,
    })
    const fixed80k = runP2Planner({
      equityMicros: 80_000_000_000n,
      riskMultiplier: XENON_TRIPLE_RISK_MULTIPLIER,
      useStopLimitBracketRiskCapForP2: true,
    })
    const legacyEtf80k = legacy80k.find((o) => o.tag === 'P2_MID_ETF')!
    const fixedEtf80k = fixed80k.find((o) => o.tag === 'P2_MID_ETF')!
    expect(legacyEtf80k.notionalMicros).toBe(14_400_000_000n)
    expect(fixedEtf80k.notionalMicros).toBeGreaterThan(42_000_000_000n)
    expect(fixed80k.reduce((s, o) => s + o.notionalMicros, 0n)).toBeLessThanOrEqual((80_000_000_000n * 288n) / 100n)
    for (const o of fixed80k) {
      const perShare = o.bracketMicros.entryLimitPriceMicros - o.bracketMicros.stopLimitPriceMicros
      expect((o.notionalMicros / o.bracketMicros.entryLimitPriceMicros) * perShare).toBeLessThanOrEqual(
        (80_000_000_000n * 210n) / 10_000n,
      )
    }

    const intcSymbols = makeSymbols({
      INTC: { baseHalfSpreadBps: 0.5, tobUsd: 100_000 },
      NVDA: { baseHalfSpreadBps: 0.5, tobUsd: 100_000 },
    })
    const intcRefPx = 15 / 0.996
    const fixedIntc = runP2Planner({
      equityMicros: 92_500_000_000n,
      riskMultiplier: 3,
      useStopLimitBracketRiskCapForP2: true,
      symbols: intcSymbols,
      priceBySymbol: { INTC: intcRefPx },
      direction: 'SHORT',
    }).find((o) => o.symbol === 'INTC')!
    expect(fixedIntc.bracketMicros.entryLimitPriceMicros).toBe(14_990_000n)
    expect(fixedIntc.bracketMicros.stopLimitPriceMicros).toBe(15_270_000n)
    expect(fixedIntc.notionalMicros).toBe(103_985_630_000n)

    const legacy30k = runP2Planner({
      equityMicros: 30_000_000_000n,
      riskMultiplier: 3,
      useStopLimitBracketRiskCapForP2: false,
      symbols: intcSymbols,
      priceBySymbol: { INTC: intcRefPx },
      direction: 'SHORT',
    })
    const fixed30k = runP2Planner({
      equityMicros: 30_000_000_000n,
      riskMultiplier: 3,
      useStopLimitBracketRiskCapForP2: true,
      symbols: intcSymbols,
      priceBySymbol: { INTC: intcRefPx },
      direction: 'SHORT',
    })
    expect(legacy30k.find((o) => o.tag === 'P2_MID_ETF')).toBeUndefined()
    expect(fixed30k.find((o) => o.tag === 'P2_MID_ETF')!.notionalMicros).toBeGreaterThan(15_000_000_000n)

    expect(
      runP2Planner({
        equityMicros: 92_500_000_000n,
        riskMultiplier: XENON_BASE_RISK_MULTIPLIER,
        useStopLimitBracketRiskCapForP2: false,
      }),
    ).toEqual(runP2Planner({ equityMicros: 92_500_000_000n, riskMultiplier: XENON_BASE_RISK_MULTIPLIER }))
    expect(Result.getOrThrow(xenonIntradayCoreIdentity(policy))).toEqual(baseIdentity)
    expect(v60EquityPolicyHash).toBe('1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab')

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

  test('P2 SHORT caps shares by volume/bid depth while keeping V59 and F1_MEGA_HEDGE fail-closed', async () => {
    const thinFix = makeScaleFixture({ minute: 180, shortAllowed: true, decliningP2: true, barVolume: 1_200 })
    const thinOrder = makeOrder('QQQ', 'SHORT', 100, 108_000_000_000n, 'P2_MID_ETF')
    const cap = capOf(thinFix)
    const funded = fundLeg(obsOf(thinFix), thinOrder, cap, 180, 100)!
    expect(sharesOf(funded)).toBe(300n)
    expect(funded.shortLiquidityGateDecision?.mode).toBe(ShortLiquidityGateMode.MegaCapTradeTapeParticipation)

    for (const badVol of [0, 3]) {
      const badFix = makeScaleFixture({ minute: 180, shortAllowed: true, decliningP2: true, barVolume: badVol })
      expect(fundLeg(obsOf(badFix), thinOrder, cap, 180, 100)).toBeNull()
    }
    const staleIso = new Date(Date.parse(thinFix.snapshot.manifest.observedAt) - 35_000).toISOString()
    const staleObs = {
      ...obsOf(thinFix),
      snapshot: {
        ...thinFix.snapshot,
        trades: thinFix.snapshot.trades.map((t) =>
          t.symbol === 'QQQ' ? { ...t, eventAt: staleIso, ingestedAt: staleIso } : t,
        ),
        latestQuotes: {
          ...thinFix.snapshot.latestQuotes,
          QQQ: { ...thinFix.snapshot.latestQuotes['QQQ']!, bidPrice: 99.9, askPrice: 100.1 },
        },
      },
    }
    expect(fundLeg(staleObs, thinOrder, cap, 180, 100)).toBeNull()

    const cohrOrder = makeOrder('COHR', 'SHORT', 100, 50_000_000_000n, 'P2_MID_SEMI')
    const cohrObs = (bidSize: number) => ({
      ...obsOf(thinFix),
      snapshot: {
        ...thinFix.snapshot,
        latestQuotes: {
          ...thinFix.snapshot.latestQuotes,
          COHR: { ...thinFix.snapshot.latestQuotes['COHR']!, bidSize },
        },
      },
    })
    const cohrPartial = fundLeg(cohrObs(150), cohrOrder, cap, 180, 100)!
    expect(sharesOf(cohrPartial)).toBe(150n)
    expect(cohrPartial.shortLiquidityGateDecision?.mode).toBe(ShortLiquidityGateMode.LegacyIexBidDepth90Pct)
    expect(fundLeg(cohrObs(0), cohrOrder, cap, 180, 100)).toBeNull()

    const v59Fix = makeScaleFixture({
      minute: 180,
      shortAllowed: true,
      decliningP2: true,
      barVolume: 1_200,
      protocolDocument: candidateJevProtocolV59Document,
    })
    expect(fundLeg(obsOf(v59Fix), thinOrder, capOf(v59Fix, TRIPLE_RISK_FLAGS), 180, 100, false)).toBeNull()

    // F1 opening hedge must fail closed under thin liquidity rather than shrinking one side of a hedge.
    const f1Fix = makeScaleFixture({ minute: 1, shortAllowed: true, barVolume: 50_000 })
    const f1Hedge = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(f1Fix.owned.verified, { graceMinutes: 2, featureFlags: TRIPLE_RISK_FLAGS }),
    ).fullOriginatingOrders.find((o): o is XenonPlannedEnterOrder => o.action === 'ENTER' && o.tag === 'F1_MEGA_HEDGE')!
    expect(fundLeg(patchBarVolume(f1Fix, f1Hedge.symbol, 1_200), f1Hedge, capOf(f1Fix), 1, 100.2)).toBeNull()

    // Multi-leg basket recovery + V8 execution document approval for the 300-share thin short.
    const bFix = makeScaleFixture({
      minute: 180,
      shortAllowed: true,
      decliningP2: true,
      barVolume: 50_000,
      buyingPowerMicros: '250000000000',
    })
    const bPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(bFix.owned.verified, { graceMinutes: 2, featureFlags: TRIPLE_RISK_FLAGS }),
    )
    const thinSym = bPlan.featureContexts[0]!.order.symbol
    const bRes = Result.getOrThrow(
      selectFundedXenonBasket(
        patchBarVolume(bFix, thinSym, 1_200),
        capOf(bFix),
        bPlan,
        lookupFrom(await buildBatchResultForFixture(bFix, TRIPLE_RISK_FLAGS)),
        { featureFlags: TRIPLE_RISK_FLAGS },
      ),
    )
    expect(BigInt(bRes.selected[0]!.exitPlan.maximumQuantityAtoms) / quantityScale).toBe(300n)

    const docBatch = await buildBatchResultForFixture(thinFix, TRIPLE_RISK_FLAGS)
    const docTarget = Result.getOrThrow(decideJevEntry(docBatch.evidence, { featureFlags: TRIPLE_RISK_FLAGS }))
    const docCompiled = Result.getOrThrow(
      compileJevEntry(
        docTarget,
        thinFix.snapshot,
        thinFix.makePricingSnapshot(
          docTarget.selectedSymbols,
          new Date(Date.parse(docBatch.decidedAt) + 10).toISOString(),
        ),
        { featureFlags: TRIPLE_RISK_FLAGS },
      ),
    )
    const doc = await buildAndDecodeExecutionDoc(thinFix, docCompiled)
    expect(doc.dispatchable).toBe(true)
    expect(doc.deltaRisk[0]?.evaluation.decision.outcome).toBe(RiskOutcome.Approved)
    expect(BigInt(doc.targetPlan.intentTargets[0]!.quantityAtoms) / quantityScale).toBe(300n)
  })

  test('basket probe does not strand headroom or double-floor exact tick/share boundaries', async () => {
    const baseFix = makeScaleFixture({
      minute: 180,
      shortAllowed: false,
      barVolume: 50_000,
      equityMicros: '100000000000',
      buyingPowerMicros: '400000000000',
    })
    const fullPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(baseFix.owned.verified, { graceMinutes: 2, featureFlags: TRIPLE_RISK_FLAGS }),
    )
    const [ctxA, ctxB] = fullPlan.featureContexts
    const orderA = makeOrder(ctxA!.order.symbol, 'LONG', 100.2, 120_000_000_000n, 'P2_MID_SEMI')
    const orderB = makeOrder(ctxB!.order.symbol, 'LONG', 100.2, 117_500_000_000n, 'P2_MID_ETF')
    const standaloneA = fundLeg(obsOf(baseFix), orderA, capOf(baseFix), 180, 100.2)!
    const standaloneB = fundLeg(obsOf(baseFix), orderB, capOf(baseFix), 180, 100.2)!
    const exactExecBp =
      BigInt('acquisitionCostMicros' in standaloneA.exitPlan ? standaloneA.exitPlan.acquisitionCostMicros : '0') +
      BigInt('acquisitionCostMicros' in standaloneB.exitPlan ? standaloneB.exitPlan.acquisitionCostMicros : '0')
    expect(exactExecBp).toBeLessThan(orderA.notionalMicros + orderB.notionalMicros)

    const tightFix = makeScaleFixture({
      minute: 180,
      shortAllowed: false,
      barVolume: 50_000,
      equityMicros: '100000000000',
      buyingPowerMicros: exactExecBp.toString(),
    })
    const twoLegRes = Result.getOrThrow(
      selectFundedXenonBasket(
        obsOf(tightFix),
        capOf(tightFix),
        {
          ...fullPlan,
          fullOriginatingOrders: [orderA, orderB],
          featureContexts: [
            { ...ctxA!, order: orderA },
            { ...ctxB!, order: orderB },
          ],
        },
        lookupFrom(await buildBatchResultForFixture(tightFix, TRIPLE_RISK_FLAGS)),
        { featureFlags: TRIPLE_RISK_FLAGS },
      ),
    )
    expect(BigInt(twoLegRes.selected[0]!.exitPlan.maximumQuantityAtoms) / quantityScale).toBe(sharesOf(standaloneA))

    // Exact 1-share and 100-share $650 LONG/SHORT boundaries (probe double-floor previously dropped $650.00 -> $649.99).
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
        const order = makeOrder(leg.order.symbol, side, pxUsd, targetShares * 650_000_000n + 20_000_000n, 'P2_MID_SEMI')
        const exactBp = exactLegBp(
          bFix,
          leg.order.symbol,
          side,
          targetShares,
          side === 'LONG' ? 650_020_000n : 649_980_000n,
        )
        const exactFix = makeScaleFixture({
          minute: 180,
          shortAllowed: true,
          decliningP2: side === 'SHORT',
          quotePriceUsd: pxUsd,
          barVolume: 50_000,
          equityMicros: '100000000000',
          buyingPowerMicros: exactBp.toString(),
        })
        const shortFix = makeScaleFixture({
          minute: 180,
          shortAllowed: true,
          decliningP2: side === 'SHORT',
          quotePriceUsd: pxUsd,
          barVolume: 50_000,
          equityMicros: '100000000000',
          buyingPowerMicros: (exactBp - 1n).toString(),
        })
        const lookup = lookupFrom(await buildBatchResultForFixture(exactFix, TRIPLE_RISK_FLAGS))
        const oneLegPlan = {
          ...bPlan,
          fullOriginatingOrders: [order],
          featureContexts: [{ ...leg, order, originatingBarCloseMicros: usdToMicros(pxUsd) }],
        }
        const exactRes = Result.getOrThrow(
          selectFundedXenonBasket(patchBarPrice(exactFix, pxUsd), capOf(exactFix), oneLegPlan, lookup, {
            featureFlags: TRIPLE_RISK_FLAGS,
          }),
        )
        expect(BigInt(exactRes.selected[0]!.exitPlan.maximumQuantityAtoms) / quantityScale).toBe(targetShares)
        const shortRes = Result.getOrThrow(
          selectFundedXenonBasket(patchBarPrice(shortFix, pxUsd), capOf(shortFix), oneLegPlan, lookup, {
            featureFlags: TRIPLE_RISK_FLAGS,
          }),
        )
        if (targetShares === 1n) expect(shortRes.selected).toEqual([])
        else expect(BigInt(shortRes.selected[0]!.exitPlan.maximumQuantityAtoms) / quantityScale).toBe(targetShares - 1n)
      }
    }
  })

  test('heldCapPpb stays deterministic on full stop-limit and partial short fills, and enforces slot/cluster limits', async () => {
    // 1. Full stop-limit ETF fill does not shrink follow-on Core leg.
    const baseFix = makeScaleFixture({ minute: 180, shortAllowed: false, barVolume: 50_000 })
    const fullPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(baseFix.owned.verified, { graceMinutes: 2, featureFlags: TRIPLE_RISK_FLAGS }),
    )
    const etfCtx = fullPlan.featureContexts.find((c) => c.order.tag === 'P2_MID_ETF')!
    const coreCtx = fullPlan.featureContexts.find((c) => c.order.tag !== 'P2_MID_ETF')!
    const etfOrder = makeOrder(etfCtx.order.symbol, 'LONG', 100.2, 135_000_000_000n, 'P2_MID_ETF')
    const coreOrder = makeOrder(coreCtx.order.symbol, 'LONG', 100.2, 108_000_000_000n, coreCtx.order.tag)
    const etfStandalone = fundLeg(obsOf(baseFix), etfOrder, capOf(baseFix), 180, 100.2)!
    const coreStandalone = fundLeg(obsOf(baseFix), coreOrder, capOf(baseFix), 180, 100.2)!
    const etfEntry = entryPriceOf(etfStandalone)
    const followFix = makeScaleFixture({
      minute: 180,
      shortAllowed: false,
      barVolume: 50_000,
      heldPositions: [
        {
          symbol: etfOrder.symbol,
          quantityAtoms: (sharesOf(etfStandalone) * quantityScale).toString(),
          marketPriceMicros: etfEntry.toString(),
          averageEntryPriceMicros: etfEntry.toString(),
          stopPriceMicros: etfStandalone.exitPlan.levels.stopPriceMicros,
          stopLimitPriceMicros: etfStandalone.exitPlan.levels.stopLimitPriceMicros,
          profitLimitPriceMicros: etfStandalone.exitPlan.levels.profitLimitPriceMicros,
        },
      ],
      xenonFilledSymbols: [etfOrder.symbol],
    })
    const followRes = Result.getOrThrow(
      selectFundedXenonBasket(
        obsOf(followFix),
        capOf(followFix),
        {
          ...fullPlan,
          fullOriginatingOrders: [etfOrder, coreOrder],
          featureContexts: [
            { ...etfCtx, order: etfOrder },
            { ...coreCtx, order: coreOrder },
          ],
        },
        lookupFrom(await buildBatchResultForFixture(followFix, TRIPLE_RISK_FLAGS)),
        { featureFlags: TRIPLE_RISK_FLAGS },
      ),
    )
    expect(followRes.selected[0]!.symbol).toBe(coreOrder.symbol)
    expect(BigInt(followRes.selected[0]!.exitPlan.maximumQuantityAtoms) / quantityScale).toBe(sharesOf(coreStandalone))

    // 2. 50% partial fill on held P2 SHORT keeps heldCapPpb ceiling even when bar volume drops.
    const shortFix = makeScaleFixture({ minute: 180, shortAllowed: true, decliningP2: true, barVolume: 50_000 })
    const shortPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(shortFix.owned.verified, { graceMinutes: 2, featureFlags: TRIPLE_RISK_FLAGS }),
    )
    const [leadCtx, sibCtx] = shortPlan.featureContexts
    const leadFull = fundLeg(obsOf(shortFix), leadCtx!.order, capOf(shortFix), 180, 100)!
    const sibFull = fundLeg(obsOf(shortFix), sibCtx!.order, capOf(shortFix), 180, 100)!
    const leadEntry = entryPriceOf(leadFull)
    const heldShortFix = makeScaleFixture({
      minute: 180,
      shortAllowed: true,
      decliningP2: true,
      barVolume: 50_000,
      heldPositions: [
        {
          symbol: leadCtx!.order.symbol,
          quantityAtoms: (-((sharesOf(leadFull) / 2n) * quantityScale)).toString(),
          marketPriceMicros: leadEntry.toString(),
          averageEntryPriceMicros: leadEntry.toString(),
          stopPriceMicros: leadFull.exitPlan.levels.stopPriceMicros,
          stopLimitPriceMicros: leadFull.exitPlan.levels.stopLimitPriceMicros,
          profitLimitPriceMicros: leadFull.exitPlan.levels.profitLimitPriceMicros,
        },
      ],
      xenonFilledSymbols: [leadCtx!.order.symbol],
    })
    const shortRes = Result.getOrThrow(
      selectFundedXenonBasket(
        patchBarVolume(heldShortFix, leadCtx!.order.symbol, 400),
        capOf(heldShortFix),
        { ...shortPlan, fullOriginatingOrders: [leadCtx!.order, sibCtx!.order], featureContexts: [leadCtx!, sibCtx!] },
        lookupFrom(await buildBatchResultForFixture(heldShortFix, TRIPLE_RISK_FLAGS)),
        { featureFlags: TRIPLE_RISK_FLAGS },
      ),
    )
    const sibShares = BigInt(shortRes.selected[0]!.exitPlan.maximumQuantityAtoms) / quantityScale
    expect(sibShares).toBeLessThanOrEqual((sharesOf(sibFull) * 55n) / 100n)
    expect(sibShares).toBeGreaterThan((sharesOf(sibFull) * 45n) / 100n)

    // 3. Slot (3 held / max 4) and cluster (1 held SEMICONDUCTORS:LONG) limits reject illegal multi-leg choices.
    const heldStub = (symbol: string): HeldPositionSpec => ({
      symbol,
      quantityAtoms: (50n * quantityScale).toString(),
      marketPriceMicros: '100200000',
      stopPriceMicros: '98700000',
      stopLimitPriceMicros: '98500000',
      profitLimitPriceMicros: '115000000',
    })
    const batch = lookupFrom(await buildBatchResultForFixture(baseFix, TRIPLE_RISK_FLAGS))
    const threeHeldFix = makeScaleFixture({
      minute: 180,
      shortAllowed: false,
      barVolume: 50_000,
      heldPositions: ['AAPL', 'MSFT', 'GOOGL'].map(heldStub),
    })
    const threePending = fullPlan.featureContexts.filter((c) => !['AAPL', 'MSFT', 'GOOGL'].includes(c.order.symbol))
    const threeRes = Result.getOrThrow(
      selectFundedXenonBasket(
        obsOf(threeHeldFix),
        capOf(threeHeldFix),
        { ...fullPlan, fullOriginatingOrders: threePending.map((c) => c.order), featureContexts: threePending },
        batch,
        { featureFlags: TRIPLE_RISK_FLAGS },
      ),
    )
    expect(BigInt(threeRes.selected[0]!.exitPlan.maximumQuantityAtoms) / quantityScale).toBe(
      sharesOf(
        fundLeg(
          obsOf(threeHeldFix),
          threePending.find((c) => c.order.symbol === threeRes.selected[0]!.symbol)!.order,
          capOf(threeHeldFix),
          180,
          100.2,
        )!,
      ),
    )

    const semiHeldFix = makeScaleFixture({
      minute: 180,
      shortAllowed: false,
      barVolume: 50_000,
      heldPositions: [heldStub('AMD')],
    })
    const semiPending = fullPlan.featureContexts.filter(
      (c) => portfolioRiskClusterForSymbol(c.order.symbol) === 'SEMICONDUCTORS' && c.order.symbol !== 'AMD',
    )
    const semiRes = Result.getOrThrow(
      selectFundedXenonBasket(
        obsOf(semiHeldFix),
        capOf(semiHeldFix),
        { ...fullPlan, fullOriginatingOrders: semiPending.map((c) => c.order), featureContexts: semiPending },
        batch,
        { featureFlags: TRIPLE_RISK_FLAGS },
      ),
    )
    expect(BigInt(semiRes.selected[0]!.exitPlan.maximumQuantityAtoms) / quantityScale).toBe(
      sharesOf(
        fundLeg(
          obsOf(semiHeldFix),
          semiPending.find((c) => c.order.symbol === semiRes.selected[0]!.symbol)!.order,
          capOf(semiHeldFix),
          180,
          100.2,
        )!,
      ),
    )

    // 4. Cold replay, compile, and V8 execution document approval at $80k equity.
    const docFix = makeScaleFixture({
      minute: 180,
      shortAllowed: false,
      barVolume: 50_000,
      equityMicros: '80000000000',
      buyingPowerMicros: '320000000000',
    })
    const docBatch = await buildBatchResultForFixture(docFix, TRIPLE_RISK_FLAGS)
    const coldTarget = Schema.decodeUnknownSync(JevEntryTargetSchema)(
      JSON.parse(
        JSON.stringify(Result.getOrThrow(decideJevEntry(docBatch.evidence, { featureFlags: TRIPLE_RISK_FLAGS }))),
      ),
    )
    const docCompiled = Result.getOrThrow(
      compileJevEntry(
        coldTarget,
        docFix.snapshot,
        docFix.makePricingSnapshot(
          coldTarget.selectedSymbols,
          new Date(Date.parse(docBatch.decidedAt) + 10).toISOString(),
        ),
        { featureFlags: TRIPLE_RISK_FLAGS },
      ),
    )
    const doc = await buildAndDecodeExecutionDoc(docFix, docCompiled)
    expect(doc.dispatchable).toBe(true)
    expect(doc.deltaRisk[0]?.evaluation.decision.outcome).toBe(RiskOutcome.Approved)
    const docPlan = coldTarget.exitPolicy.plans[coldTarget.selectedSymbols[0]!]!
    expect(
      'collateralMicros' in docPlan
        ? -BigInt(docPlan.estimatedStopPnlMicros)
        : BigInt(docPlan.acquisitionCostMicros) - BigInt(docPlan.estimatedStopNetMicros),
    ).toBeLessThanOrEqual((80_000_000_000n * 210n) / 10_000n)
  })
})
