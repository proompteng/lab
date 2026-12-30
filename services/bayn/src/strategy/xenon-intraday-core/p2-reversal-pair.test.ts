import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { entryCapacity } from '../../jev/entry-capacity'
import { portfolioRiskClusterForSymbol } from '../../jev/portfolio-risk-allocator'
import { candidateJevProtocolV60Document } from '../../jev/protocol'
import { applyV59BasketHedgePolicy, type V59XenonFilterDecision } from '../../jev/v59-xenon-filter'
import { v52CandidateSymbols } from '../../jev/v47-equity-policy'
import { xenonV59RequestFromObservation } from '../../jev/trading-signals'
import { buildV59XenonJevRequestFromEntryInput } from '../../jev/v59-xenon-candidate-request'
import { selectFundedXenonBasket } from '../../jev/xenon-basket'
import { makeObservedEntryFixture, xenonTestSession } from '../../jev/xenon-observed.test-support'
import { OBSERVED_ON_FLAGS } from '../../jev/xenon-risk.test-support'
import { evaluateXenonPlanWithFullBasket, observedRollingReversalRejection } from '../../jev/xenon-signals'
import { rollingEntryRejection } from '../../jev/rolling-entry-confirmation'
import { makeV59Response } from '../../jev/v59-xenon-cutover.test-support'
import {
  observedP2ReversalGraceRejection,
  P2_REVERSAL_PAIR_SPEC,
  planP2ReversalBalancedPairShares,
  planP2ReversalPartnerShares,
  selectObservedP2ReversalPair,
  type P2PairLegCandidate,
} from './p2-reversal-pair'
import type { XenonObservedBarWindowStats, XenonObservedQuote } from './observed-ranking'
import {
  defaultXenonFrozenRankingInputs,
  defaultXenonIntradayCorePolicy as policy,
  XENON_BASE_RISK_MULTIPLIER,
} from './policy'
import { XenonIntradayCorePlanner, type XenonPlannedEnterOrder, type XenonSymbolMeta } from './signals'

const symbols: readonly XenonSymbolMeta[] = v52CandidateSymbols.map((symbol) => {
  const [baseHalfSpreadBps, tobUsd] = defaultXenonFrozenRankingInputs[symbol]
  return {
    symbol,
    baseHalfSpreadBps,
    tobUsd,
    cluster: portfolioRiskClusterForSymbol(symbol) ?? 'OTHER',
  }
})

const makeQuote = (
  midPrice: number,
  spreadBps: number,
  bidNotionalUsd = 50_000,
  askNotionalUsd = 50_000,
): XenonObservedQuote => {
  const half = (midPrice * spreadBps) / 20_000
  return {
    bidPrice: midPrice - half,
    askPrice: midPrice + half,
    midPrice,
    spreadBps,
    bidNotionalUsd,
    askNotionalUsd,
  }
}

const makeStats = (overrides?: Partial<XenonObservedBarWindowStats>): XenonObservedBarWindowStats => ({
  retRecentBps: 0,
  windowVwap: 100,
  windowDollarVolumeUsd: 2_000_000,
  pathEfficiency: 0.6,
  ...overrides,
})

const makeScenario = (options?: {
  readonly ret30Bps?: Readonly<Record<string, number>>
  readonly quotes?: Readonly<Record<string, XenonObservedQuote | null>>
  readonly stats?: Readonly<Record<string, XenonObservedBarWindowStats | null>>
  readonly atrBps?: number
  readonly atrBySymbol?: Readonly<Record<string, number>>
  readonly defaultRet30Bps?: number
  readonly defaultSpreadBps?: number
  readonly defaultSideNotionalUsd?: number
  readonly equityUsd?: number
}) => {
  const defaultRet = options?.defaultRet30Bps ?? 10
  const defaultSpread = options?.defaultSpreadBps ?? 2
  const defaultNotional = options?.defaultSideNotionalUsd ?? 60_000
  const c150 = symbols.map(() => 100)
  const cm = symbols.map((s) => 100 * (1 + (options?.ret30Bps?.[s.symbol] ?? defaultRet) / 10_000))
  const vm = symbols.map(() => 1_000)
  const val150 = symbols.map(() => true)
  const valM = symbols.map(() => true)
  const quotes = symbols.map((s, i) => {
    if (options?.quotes !== undefined && Object.hasOwn(options.quotes, s.symbol)) {
      return options.quotes[s.symbol] ?? null
    }
    return makeQuote(cm[i]!, defaultSpread, defaultNotional, defaultNotional)
  })
  const windowStats = symbols.map((s) => {
    if (options?.stats !== undefined && Object.hasOwn(options.stats, s.symbol)) {
      return options.stats[s.symbol] ?? null
    }
    return makeStats()
  })
  const atr = symbols.map((s) => options?.atrBySymbol?.[s.symbol] ?? options?.atrBps ?? 200)
  const dvol = symbols.map(() => 100_000_000)

  const makePlanner = (p2Mode: 'continuation' | 'reversal_pair' = 'reversal_pair') => {
    const planner = new XenonIntradayCorePlanner(policy, {
      riskMultiplier: XENON_BASE_RISK_MULTIPLIER,
      p2Mode,
    })
    planner.importHistory({
      histCloses: Array.from({ length: 10 }, (_, d) => symbols.map(() => 90 + d)),
      histRanges: Array.from({ length: 10 }, () => [...atr]),
      histDvols: Array.from({ length: 10 }, () => [...dvol]),
      lastSymbols: v52CandidateSymbols,
    })
    planner.onSessionStart({
      date: '2026-09-04',
      equityUsd: options?.equityUsd ?? 93_005.28,
      totalMinutes: 390,
      flattenBeforeCloseMinutes: 5,
      symbols,
      hasPrevDay: true,
      prevDay: { close: symbols.map(() => 99), rangeBps: [...atr] },
    })
    return planner
  }

  return { c150, cm, vm, val150, valM, quotes, windowStats, atr, dvol, makePlanner }
}

const makeDecision = (symbol: string, side: 'LONG' | 'SHORT', admitted: boolean): V59XenonFilterDecision => ({
  symbol,
  tag: 'P2_MID_SEMI',
  side,
  admitted,
  rejectionReason: admitted ? null : 'RED_FLAG_VETO',
  tier: admitted ? 'HIGH_CONVICTION' : null,
  catalystBand: admitted ? 'YES' : 'NO',
  excursionBand: admitted ? 'YES' : 'NO',
  redFlagBand: admitted ? 'NO' : 'YES',
  maxRedFlagMicros: admitted ? 100_000n : 900_000n,
  maxScoreLowerTailMicros: 50_000n,
  compositeQualityMicros: admitted ? 800_000n : 200_000n,
})

describe('P2 cross-sectional reversal pair specification and selection', () => {
  test('freezes precommitted zero-tuned-parameter spec', () => {
    expect(P2_REVERSAL_PAIR_SPEC.sign).toBe(-1)
    expect(P2_REVERSAL_PAIR_SPEC.minValidUniverseSymbols).toBe(4)
    expect(P2_REVERSAL_PAIR_SPEC.minNetSignalBps).toBe(10)
    expect(P2_REVERSAL_PAIR_SPEC.minVolNormNetSignal).toBe(0.05)
    expect(P2_REVERSAL_PAIR_SPEC.maxObservedSpreadBps).toBe(25)
    expect(P2_REVERSAL_PAIR_SPEC.minObservedSideTobUsd).toBe(5_000)
    expect(P2_REVERSAL_PAIR_SPEC.maxQuoteToBarDriftBps).toBe(35)
    expect(P2_REVERSAL_PAIR_SPEC.maxAdverseQuoteDriftBps).toBe(10)
    expect(P2_REVERSAL_PAIR_SPEC.stopBps).toBe(policy.p2StopBps)
    expect(P2_REVERSAL_PAIR_SPEC.holdMinutes).toBe(policy.p2MidHoldMinutes)
  })

  test('computes cross-sectional median over non-BROAD_INDEX names only and fades loser LONG vs winner SHORT', () => {
    const scenario = makeScenario({
      defaultRet30Bps: 10,
      ret30Bps: {
        // Extreme BROAD_INDEX moves must NOT move the median or be selected as legs
        QQQ: 500,
        IWM: -500,
        // Biggest non-BROAD_INDEX loser -> LONG; biggest non-BROAD_INDEX winner -> SHORT
        INTC: -80,
        AMD: 90,
      },
      atrBps: 200,
    })
    const selected = selectObservedP2ReversalPair({
      policy,
      symbols,
      cm: scenario.cm,
      c150: scenario.c150,
      valM: scenario.valM,
      val150: scenario.val150,
      atr: scenario.atr,
      observed: { quotes: scenario.quotes, windowStats: scenario.windowStats },
    })

    expect(selected.universeMedianRetBps).toBeCloseTo(10, 6)
    expect(selected.longLeg?.sym).toBe('INTC')
    expect(selected.shortLeg?.sym).toBe('AMD')
    expect(selected.longLeg?.sym).not.toBe(selected.shortLeg?.sym)
    expect(selected.shortEligibilitySymbols).toContain('AMD')
    expect(selected.netSignalBpsBySymbol.get('INTC') ?? 0).toBeGreaterThan(0)
    expect(selected.netSignalBpsBySymbol.get('AMD') ?? 0).toBeLessThan(0)
  })

  test('fails closed on fewer than 4 valid non-ETF names, weak displacement, wide spread, thin TOB, or no eligible short', () => {
    // < 4 valid non-BROAD_INDEX symbols (only 3: AMD, INTC, NVDA; QQQ/IWM are BROAD_INDEX)
    const sparse = makeScenario({ ret30Bps: { AMD: 90, INTC: -80 } })
    const sparseValM = symbols.map((s) => ['QQQ', 'IWM', 'AMD', 'INTC', 'NVDA'].includes(s.symbol))
    expect(
      selectObservedP2ReversalPair({
        policy,
        symbols,
        cm: sparse.cm,
        c150: sparse.c150,
        valM: sparseValM,
        val150: sparse.val150,
        atr: sparse.atr,
        observed: { quotes: sparse.quotes, windowStats: sparse.windowStats },
      }).longLeg,
    ).toBeNull()

    // Weak displacement (< 10bp net after 2*spread)
    const weak = makeScenario({ defaultRet30Bps: 10, ret30Bps: { AMD: 18, INTC: 2 } })
    const weakSel = selectObservedP2ReversalPair({
      policy,
      symbols,
      cm: weak.cm,
      c150: weak.c150,
      valM: weak.valM,
      val150: weak.val150,
      atr: weak.atr,
      observed: { quotes: weak.quotes, windowStats: weak.windowStats },
    })
    expect(weakSel.longLeg).toBeNull()
    expect(weakSel.shortLeg).toBeNull()

    // Wide spread (> 25bp) and thin TOB (< $5k) exclude extreme winner
    const wideThin = makeScenario({
      defaultRet30Bps: 10,
      ret30Bps: { AMD: 90, INTC: -80, NVDA: 60 },
      quotes: {
        AMD: makeQuote(100.9, 26, 60_000, 60_000),
        NVDA: makeQuote(100.6, 2, 4_000, 60_000),
      },
    })
    const wideSel = selectObservedP2ReversalPair({
      policy,
      symbols,
      cm: wideThin.cm,
      c150: wideThin.c150,
      valM: wideThin.valM,
      val150: wideThin.val150,
      atr: wideThin.atr,
      observed: { quotes: wideThin.quotes, windowStats: wideThin.windowStats },
    })
    expect(wideSel.longLeg).toBeNull()
    expect(wideSel.shortLeg).toBeNull()

    // No eligible SHORT emits NO orphan LONG
    const noShort = makeScenario({ defaultRet30Bps: 10, ret30Bps: { AMD: 90, INTC: -80 } })
    const noShortSel = selectObservedP2ReversalPair({
      policy,
      symbols,
      cm: noShort.cm,
      c150: noShort.c150,
      valM: noShort.valM,
      val150: noShort.val150,
      atr: noShort.atr,
      observed: { quotes: noShort.quotes, windowStats: noShort.windowStats },
      eligibleCandidate: (_sym, side) => side === 'LONG',
    })
    expect(noShortSel.longLeg).toBeNull()
    expect(noShortSel.shortLeg).toBeNull()
  })

  test('normalizes displacement by max(atr10Bps, 50)', () => {
    const scenario = makeScenario({
      defaultRet30Bps: 0,
      ret30Bps: {
        AMD: 80, // raw +80, atr 400 -> z = -0.20
        MSFT: 40, // raw +40, atr 80 -> z = -0.50 (should win SHORT slot)
        INTC: -80, // raw -80, atr 400 -> z = +0.20
        NVDA: -40, // raw -40, atr 80 -> z = +0.50 (should win LONG slot)
      },
      atrBySymbol: { AMD: 400, MSFT: 80, INTC: 400, NVDA: 80 },
    })
    const sel = selectObservedP2ReversalPair({
      policy,
      symbols,
      cm: scenario.cm,
      c150: scenario.c150,
      valM: scenario.valM,
      val150: scenario.val150,
      atr: scenario.atr,
      observed: { quotes: scenario.quotes, windowStats: scenario.windowStats },
    })
    expect(sel.longLeg?.sym).toBe('NVDA')
    expect(sel.shortLeg?.sym).toBe('MSFT')
  })
})

describe('P2 reversal grace confirmation', () => {
  test('admits intact reversal displacement and rejects collapsed, flipped, wide-spread, or drifting quotes', () => {
    const ok = observedP2ReversalGraceRejection({
      symbol: 'INTC',
      side: 'LONG',
      startClose: 100,
      endClose: 99.2, // -80bp vs median 0 -> +80bp reversal
      universeMedianRetBps: 0,
      quote: makeQuote(99.2, 2),
      windowStats: makeStats(),
      atrBps: 200,
    })
    expect(ok).toBeUndefined()

    const collapsed = observedP2ReversalGraceRejection({
      symbol: 'INTC',
      side: 'LONG',
      startClose: 100,
      endClose: 99.9, // -10bp vs median 0 - 4bp spread = +6bp < 10bp
      universeMedianRetBps: 0,
      quote: makeQuote(99.9, 2),
      windowStats: makeStats(),
      atrBps: 200,
    })
    expect(collapsed).toBeDefined()

    const wide = observedP2ReversalGraceRejection({
      symbol: 'INTC',
      side: 'LONG',
      startClose: 100,
      endClose: 99.2,
      universeMedianRetBps: 0,
      quote: makeQuote(99.2, 26),
      windowStats: makeStats(),
      atrBps: 200,
    })
    expect(wide).toBeDefined()

    const adverseDrift = observedP2ReversalGraceRejection({
      symbol: 'INTC',
      side: 'LONG',
      startClose: 100,
      endClose: 99.2,
      universeMedianRetBps: 0,
      quote: makeQuote(99.05, 2), // -15bp adverse for LONG
      windowStats: makeStats(),
      atrBps: 200,
    })
    expect(adverseDrift).toBeDefined()
  })
})

describe('P2 reversal funded pair share matching (reusing #17921 bigint micros invariants)', () => {
  const mkLeg = (
    symbol: string,
    side: 'LONG' | 'SHORT',
    tag: 'P2_MID_SEMI' | 'P2_MID_MEGA',
    touchUsd: number,
    maxExecutableShares: bigint,
    plannedUsd = 36_000,
  ): P2PairLegCandidate => ({
    symbol,
    side,
    tag,
    plannedNotionalMicros: BigInt(Math.round(plannedUsd * 1_000_000)),
    entryPriceMicros: BigInt(Math.round(touchUsd * 1_000_000)),
    touchPriceMicros: BigInt(Math.round(touchUsd * 1_000_000)),
    maxExecutableShares,
  })

  test('produces near-zero initial net dollars and scales down LONG when SHORT liquidity binds', () => {
    const legL = mkLeg('INTC', 'LONG', 'P2_MID_SEMI', 25.0, 2_000n)
    const legS = mkLeg('AMD', 'SHORT', 'P2_MID_SEMI', 120.0, 100n) // max $12k short
    const plan = planP2ReversalBalancedPairShares({
      heldLongExposureMicros: 0n,
      heldShortExposureMicros: 0n,
      longLeg: legL,
      shortLeg: legS,
      minOrderNotionalMicros: 3_000_000_000n,
    })
    expect(plan).not.toBeNull()
    const sL = plan!.get('INTC')!
    const sS = plan!.get('AMD')!
    const nL = sL * legL.touchPriceMicros
    const nS = sS * legS.touchPriceMicros
    const diff = nL > nS ? nL - nS : nS - nL
    expect(diff <= legL.touchPriceMicros || diff <= legS.touchPriceMicros).toBe(true)
    expect(sS).toBe(100n)
  })

  test('partner matching matches leg 2 to leg 1 realized exposure and fails closed below min notional', () => {
    const legS = mkLeg('AMD', 'SHORT', 'P2_MID_SEMI', 100.0, 500n)
    const matched = planP2ReversalPartnerShares({
      heldLongExposureMicros: 15_000_000_000n,
      heldShortExposureMicros: 0n,
      unfilledLeg: legS,
      minOrderNotionalMicros: 3_000_000_000n,
    })
    expect(matched?.get('AMD')).toBe(150n)

    const tooSmall = planP2ReversalPartnerShares({
      heldLongExposureMicros: 2_000_000_000n,
      heldShortExposureMicros: 0n,
      unfilledLeg: legS,
      minOrderNotionalMicros: 3_000_000_000n,
    })
    expect(tooSmall).toBeNull()
  })
})

describe('Planner, Jev basket hedge policy, and grace integration', () => {
  test('planner emits equal-dollar 1L+1S reversal pair under observedRanking without increasing gross', () => {
    const scenario = makeScenario({ defaultRet30Bps: 10, ret30Bps: { AMD: 90, INTC: -80 } })
    const orders = scenario.makePlanner().onBar(180, {
      totalMinutes: 390,
      positions: [],
      cm: scenario.cm,
      vm: scenario.vm,
      c150: scenario.c150,
      valM: scenario.valM,
      val150: scenario.val150,
      observedRanking: { quotes: scenario.quotes, windowStats: scenario.windowStats },
    })
    expect(orders).toHaveLength(2)
    const enters = orders.filter((o): o is XenonPlannedEnterOrder => o.action === 'ENTER')
    expect(enters.map((o) => `${o.symbol}:${o.side}`)).toEqual(['INTC:LONG', 'AMD:SHORT'])
    expect(enters[0]!.notionalMicros).toBe(enters[1]!.notionalMicros)
    expect(enters[0]!.bracketMicros.stopDistanceBps).toBe(policy.p2StopBps)
    expect(enters[1]!.bracketMicros.stopDistanceBps).toBe(policy.p2StopBps)
    const grossUsd = enters[0]!.notionalUsd + enters[1]!.notionalUsd
    expect(grossUsd).toBeLessThanOrEqual(0.96 * 93_005.28)
  })

  test('applyV59BasketHedgePolicy rejects both legs with VETO_UNPAIRED_P2_REVERSAL_PAIR if Jev vetoes either leg', () => {
    const scenario = makeScenario({ defaultRet30Bps: 10, ret30Bps: { AMD: 90, INTC: -80 } })
    const orders = scenario.makePlanner().onBar(180, {
      totalMinutes: 390,
      positions: [],
      cm: scenario.cm,
      vm: scenario.vm,
      c150: scenario.c150,
      valM: scenario.valM,
      val150: scenario.val150,
      observedRanking: { quotes: scenario.quotes, windowStats: scenario.windowStats },
    })

    const vetoed = applyV59BasketHedgePolicy({
      orders,
      decisionsBySymbol: {
        INTC: makeDecision('INTC', 'LONG', true),
        AMD: makeDecision('AMD', 'SHORT', false),
      },
      equityMicros: 93_005_280_000n,
    })
    expect(vetoed.admittedOrders).toHaveLength(0)
    expect(vetoed.droppedReasons['INTC']).toBe('VETO_UNPAIRED_P2_REVERSAL_PAIR')
    expect(vetoed.unhedgedEmitted).toBe(false)

    const bothPass = applyV59BasketHedgePolicy({
      orders,
      decisionsBySymbol: {
        INTC: makeDecision('INTC', 'LONG', true),
        AMD: makeDecision('AMD', 'SHORT', true),
      },
      equityMicros: 93_005_280_000n,
    })
    expect(bothPass.admittedOrders).toHaveLength(2)
  })

  test('final grace tick cannot start a fresh unpaired P2 reversal pair and single held leg filters to missing side', () => {
    const retAt = (symbol: string, t: number) => {
      if (t <= 15) return 100
      if (symbol === 'AMD') return 100.9
      if (symbol === 'INTC') return 99.2
      return 100.1
    }
    const fixtureFresh = makeObservedEntryFixture({
      minute: 47, // originatingMinute=45 + graceMinutes=2
      protocolDocument: candidateJevProtocolV60Document,
      closeAtMinute: retAt,
    })
    const freshPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fixtureFresh.owned.verified, {
        graceMinutes: 2,
        featureFlags: OBSERVED_ON_FLAGS,
        p2Mode: 'reversal_pair',
      }),
    )
    expect(freshPlan.fullOriginatingOrders).toHaveLength(2)
    expect(freshPlan.orders).toHaveLength(0)

    const fixtureHeld = makeObservedEntryFixture({
      minute: 47,
      protocolDocument: candidateJevProtocolV60Document,
      closeAtMinute: retAt,
      heldPosition: { symbol: 'INTC', side: 'LONG' },
      xenonFilledSymbols: ['INTC'],
    })
    const heldPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fixtureHeld.owned.verified, {
        graceMinutes: 2,
        featureFlags: OBSERVED_ON_FLAGS,
        p2Mode: 'reversal_pair',
      }),
    )
    expect(heldPlan.orders).toHaveLength(1)
    expect(heldPlan.orders[0]?.action === 'ENTER' && heldPlan.orders[0].symbol).toBe('AMD')
    expect(heldPlan.orders[0]?.action === 'ENTER' && heldPlan.orders[0].side).toBe('SHORT')

    expect(typeof rollingEntryRejection).toBe('function')
  })

  test('default p2Mode preserves existing V60 continuation behavior without smuggling reversal pair', () => {
    const scenario = makeScenario({
      defaultRet30Bps: 15,
      ret30Bps: { QQQ: 40, AMD: 90, MSFT: 80, INTC: -80 },
    })
    const defaultOrders = scenario.makePlanner('continuation').onBar(180, {
      totalMinutes: 390,
      positions: [],
      cm: scenario.cm,
      vm: scenario.vm,
      c150: scenario.c150,
      valM: scenario.valM,
      val150: scenario.val150,
      observedRanking: { quotes: scenario.quotes, windowStats: scenario.windowStats },
    })
    const enters = defaultOrders.filter((o): o is XenonPlannedEnterOrder => o.action === 'ENTER')
    expect(enters.length).toBeGreaterThan(0)
    expect(enters.every((o) => o.side === 'LONG')).toBe(true)
    expect(enters.some((o) => o.symbol === 'AMD')).toBe(true)
    expect(enters.some((o) => o.symbol === 'INTC')).toBe(false)
  })

  test('selectFundedXenonBasket enforces paired Jev admission and matched-dollar funding for reversal pair', () => {
    const retAt = (symbol: string, t: number) => {
      if (t <= 15) return 100
      if (symbol === 'AMD') return 100.9
      if (symbol === 'INTC') return 99.2
      return 100.1
    }
    const fixture = makeObservedEntryFixture({
      minute: 45,
      protocolDocument: candidateJevProtocolV60Document,
      closeAtMinute: retAt,
      transformQuote: (quote, close) => ({
        ...quote,
        bidPrice: close * 0.9999,
        askPrice: close * 1.0001,
        bidSize: 1_000,
        askSize: 1_000,
      }),
    })
    const plan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fixture.owned.verified, {
        graceMinutes: 2,
        featureFlags: OBSERVED_ON_FLAGS,
        p2Mode: 'reversal_pair',
      }),
    )
    expect(plan.orders).toHaveLength(2)
    const cap = entryCapacity(fixture.owned.verified, { featureFlags: OBSERVED_ON_FLAGS })!
    expect(cap).not.toBeNull()

    const builtMap = new Map<
      string,
      ReturnType<typeof buildV59XenonJevRequestFromEntryInput> extends Result.Result<infer T, infer _> ? T : never
    >()
    for (const ctx of plan.featureContexts) {
      const entryInput = Result.getOrThrow(xenonV59RequestFromObservation(fixture.owned.verified, ctx))
      builtMap.set(ctx.order.symbol, Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(entryInput.input)))
    }

    // Both legs admitted -> funded first leg with balanced pair sizing
    const bothOk = Result.getOrThrow(
      selectFundedXenonBasket(
        fixture.owned.verified,
        cap,
        plan,
        (symbol) => {
          const built = builtMap.get(symbol)
          if (built === undefined) return undefined
          return {
            request: built.jevRequest,
            rawResponse: makeV59Response(built.jevRequest),
          }
        },
        { featureFlags: OBSERVED_ON_FLAGS },
      ),
    )
    expect(bothOk.selected).toHaveLength(1)

    // One leg vetoed -> zero selected (no unhedged orphan)
    const oneVetoed = Result.getOrThrow(
      selectFundedXenonBasket(
        fixture.owned.verified,
        cap,
        plan,
        (symbol) => {
          const built = builtMap.get(symbol)
          if (built === undefined) return undefined
          return {
            request: built.jevRequest,
            rawResponse: makeV59Response(built.jevRequest, symbol === 'AMD' ? { exhaustionChase: 0.9 } : undefined),
          }
        },
        { featureFlags: OBSERVED_ON_FLAGS },
      ),
    )
    expect(oneVetoed.selected).toHaveLength(0)

    // Live rolling reversal grace helper admits intact loser LONG and rejects collapsed return
    const intactGrace = observedRollingReversalRejection({
      symbol: 'INTC',
      side: 'LONG',
      protocol: fixture.owned.verified.protocol,
      manifest: fixture.owned.verified.snapshot.manifest,
      bars: fixture.owned.verified.snapshot.bars,
      latestQuotes: fixture.owned.verified.snapshot.latestQuotes,
      ...(fixture.owned.verified.xenonHistory === undefined
        ? {}
        : { xenonHistory: fixture.owned.verified.xenonHistory }),
      open: xenonTestSession.openMs,
      minute: 45,
      originatingMinute: 45,
    })
    expect(intactGrace).toBeUndefined()

    const collapsedBars = fixture.owned.verified.snapshot.bars.map((bar) =>
      bar.symbol === 'INTC' && Date.parse(bar.eventAt) === xenonTestSession.openMs + 45 * 60_000
        ? { ...bar, open: 100.05, high: 100.1, low: 100.0, close: 100.05 }
        : bar,
    )
    const collapsedGrace = observedRollingReversalRejection({
      symbol: 'INTC',
      side: 'LONG',
      protocol: fixture.owned.verified.protocol,
      manifest: fixture.owned.verified.snapshot.manifest,
      bars: collapsedBars,
      latestQuotes: {
        ...fixture.owned.verified.snapshot.latestQuotes,
        INTC: {
          ...fixture.owned.verified.snapshot.latestQuotes['INTC']!,
          bidPrice: 100.04,
          askPrice: 100.06,
        },
      },
      ...(fixture.owned.verified.xenonHistory === undefined
        ? {}
        : { xenonHistory: fixture.owned.verified.xenonHistory }),
      open: xenonTestSession.openMs,
      minute: 45,
      originatingMinute: 45,
    })
    expect(collapsedGrace).toBeDefined()
  })
})
