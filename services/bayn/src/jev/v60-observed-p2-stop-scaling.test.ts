import { describe, expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import { OrderSide as BrokerOrderSide, OrderStatus as BrokerOrderStatus } from '../broker/alpaca/model'
import {
  armedNativeProtectionRequiresStopCancellation,
  decidePositionProtection,
} from '../execution/position-protection'
import { resolveBaynFeatureFlagsOverride } from '../feature-flags'
import { regularEquitySessions } from '../market-hours'
import { quantityScale } from '../quantity'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { IsoDateSchema } from '../schemas'
import {
  computeObservedP2StopBps,
  effectiveObservedP2HoldMinutes,
  OBSERVED_P2_STOP_SCALING_CONFIG,
  type XenonObservedBarWindowStats,
  type XenonObservedQuote,
} from '../strategy/xenon-intraday-core/observed-ranking'
import {
  defaultXenonFrozenRankingInputs,
  defaultXenonIntradayCorePolicy as policy,
  XENON_BASE_RISK_MULTIPLIER,
  XENON_TRIPLE_RISK_MULTIPLIER,
} from '../strategy/xenon-intraday-core/policy'
import {
  planXenonProtectiveBracket,
  usdToMicros,
  XenonIntradayCorePlanner,
  type XenonPlannedEnterOrder,
  type XenonSymbolMeta,
} from '../strategy/xenon-intraday-core/signals'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { entryCapacity } from './entry-capacity'
import { JevExitReason, type JevExitTarget } from './exit'
import { nativeJevMarketInputs, xenonOpeningPortfolioAt } from './native.test-support'
import { decodeJevPortfolio, JevPurpose } from './portfolio'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import {
  candidateJevProtocolV58Document,
  candidateJevProtocolV59Document,
  candidateJevProtocolV60Document,
  v60EquityPolicy,
  v60EquityPolicyHash,
} from './protocol'
import { resolveXenonV59LiveSignalOptions } from './trading-signals'
import { v52CandidateSymbols } from './v47-equity-policy'
import { v59SessionFixture } from './v59-xenon-cutover.test-support'
import { fundXenonEntry, priceXenonEntry } from './xenon-orders'
import { OBSERVED_OFF_FLAGS, OBSERVED_ON_FLAGS, OBSERVED_TRIPLE_RISK_FLAGS } from './xenon-risk.test-support'
import { xenonEntryOrdersWithFeatures } from './xenon-signals'

const symbols: readonly XenonSymbolMeta[] = v52CandidateSymbols.map((symbol) => {
  const [baseHalfSpreadBps, tobUsd] = defaultXenonFrozenRankingInputs[symbol]
  return {
    symbol,
    baseHalfSpreadBps,
    tobUsd,
    cluster: portfolioRiskClusterForSymbol(symbol) ?? 'OTHER',
  }
})

const makeQuote = (midPrice: number, spreadBps: number, notionalUsd = 60_000): XenonObservedQuote => {
  const half = (midPrice * spreadBps) / 20_000
  return {
    bidPrice: midPrice - half,
    askPrice: midPrice + half,
    midPrice,
    spreadBps,
    bidNotionalUsd: notionalUsd,
    askNotionalUsd: notionalUsd,
  }
}

const makeStats = (retRecentBps: number, px: number, dir: 1 | -1): XenonObservedBarWindowStats => ({
  retRecentBps,
  windowVwap: px * (1 - dir * 0.001),
  windowDollarVolumeUsd: 2_000_000,
  pathEfficiency: 0.75,
})

const makePlanner = (atrBps: number, riskMultiplier: 1 | 3 = XENON_BASE_RISK_MULTIPLIER, totalMinutes = 390) => {
  const planner = new XenonIntradayCorePlanner(policy, { riskMultiplier })
  const atr = symbols.map(() => atrBps)
  const dvol = symbols.map((s) => (s.symbol === 'QQQ' ? 500_000_000 : s.symbol === 'IWM' ? 300_000_000 : 100_000_000))
  planner.importHistory({
    histCloses: Array.from({ length: 10 }, (_, d) => symbols.map(() => 90 + d)),
    histRanges: Array.from({ length: 10 }, () => [...atr]),
    histDvols: Array.from({ length: 10 }, () => [...dvol]),
    lastSymbols: v52CandidateSymbols,
  })
  planner.onSessionStart({
    date: '2026-09-04',
    equityUsd: 93_005.28,
    totalMinutes,
    flattenBeforeCloseMinutes: 5,
    symbols,
    hasPrevDay: true,
    prevDay: { close: symbols.map(() => 99), rangeBps: [...atr] },
  })
  return planner
}

const makeObservedBarInput = (input: {
  readonly totalMinutes: number
  readonly atrBps: number
  readonly defaultRet30Bps?: number
  readonly ret30Bps?: Readonly<Record<string, number>>
  readonly spreadBpsBySymbol?: Readonly<Record<string, number>>
  readonly priceBySymbol?: Readonly<Record<string, number>>
}) => {
  const defaultRet = input.defaultRet30Bps ?? 15
  const c150 = symbols.map((s) => input.priceBySymbol?.[s.symbol] ?? 100)
  const cm = symbols.map((s, i) => c150[i]! * (1 + (input.ret30Bps?.[s.symbol] ?? defaultRet) / 10_000))
  const vm = symbols.map(() => 1_000)
  const val150 = symbols.map(() => true)
  const valM = symbols.map(() => true)
  const quotes = symbols.map((s, i) => makeQuote(cm[i]!, input.spreadBpsBySymbol?.[s.symbol] ?? 2))
  const windowStats = symbols.map((s, i) => {
    const ret = input.ret30Bps?.[s.symbol] ?? defaultRet
    const dir: 1 | -1 = ret >= 0 ? 1 : -1
    return makeStats(dir * Math.min(Math.abs(ret) * 0.25, 20), cm[i]!, dir)
  })
  return { totalMinutes: input.totalMinutes, positions: [], cm, vm, c150, valM, val150, observedRanking: { quotes, windowStats } }
}

const makeLiveP2Fixture = (input: {
  readonly protocol?: typeof candidateJevProtocolV60Document | typeof candidateJevProtocolV59Document
  readonly minute: number
  readonly atrBps: number
  readonly priceUsd?: number
  readonly ret30Bps?: Readonly<Record<string, number>>
  readonly spreadBps?: number
  readonly equityMicros?: string
  readonly driftQuoteBps?: number
  readonly shortAllowed?: boolean
  readonly barCloseAtMinuteUsd?: number
  readonly totalMinutes?: number
}) => {
  const protocolDoc = input.protocol ?? candidateJevProtocolV60Document
  const { calendar, sessionDate } = streamingFixtureRequest()
  const session = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!
  const openMs = Date.parse(session.openAt)
  const m = input.minute
  const observedAt = new Date(openMs + (m + 1) * 60_000 + 1_000).toISOString()
  const priceUsd = input.priceUsd ?? 100
  const halfSpreadUsd = ((input.spreadBps ?? 1) * priceUsd) / 20_000
  const driftMult = 1 + (input.driftQuoteBps ?? 0) / 10_000

  const basePortfolio = xenonOpeningPortfolioAt(observedAt)
  const accountId = basePortfolio.brokerState.account.accountId
  const equityMicros = input.equityMicros ?? '93005280000'
  const brokerStateBase = {
    ...basePortfolio.brokerState,
    account: {
      ...basePortfolio.brokerState.account,
      equityMicros,
      cashMicros: equityMicros,
      buyingPowerMicros: '372021120000',
      observedAt,
    },
    positions: [],
    positionsObservedAt: observedAt,
    orders: [],
    ordersObservedAt: observedAt,
    unknownOrderCount: 0,
  }
  const stateHash = Result.getOrThrow(reconciledStateHash(brokerStateBase))
  const portfolio = Result.getOrThrow(
    decodeJevPortfolio({
      purpose: JevPurpose.Entry,
      brokerState: {
        ...brokerStateBase,
        reconciliation: {
          ...brokerStateBase.reconciliation,
          expectedHash: stateHash,
          observedHash: stateHash,
          reconciledAt: observedAt,
        },
      },
      concurrentDisjointPositions: true,
    }),
  )

  const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, protocolDoc)
  const perSymbol = <T>(get: (symbol: string) => T) =>
    Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
  const raw = makeIntradayMomentumTestSnapshot(
    protocol,
    query,
    perSymbol(() => 0.002),
    priceUsd,
    perSymbol(() => 10_000),
  )
  const startMin = m - 30
  const rawBars = raw.bars.map((bar) => {
    const t = Math.round((Date.parse(bar.eventAt) - openMs) / 60_000)
    const ret = input.ret30Bps?.[bar.symbol] ?? 20
    const endPx = input.barCloseAtMinuteUsd ?? priceUsd * (1 + ret / 10_000)
    let close = priceUsd
    if (t >= startMin) {
      const frac = (t - startMin) / Math.max(1, m - startMin)
      close = priceUsd + (endPx - priceUsd) * frac
    }
    const high = close * 1.001
    const low = close * 0.999
    return {
      ...bar,
      open: close,
      high,
      low,
      close,
      vwap: close,
      volume: 10_000,
    }
  })
  const rawQuotes = raw.quotes.map((quote) => {
    const ret = input.ret30Bps?.[quote.symbol] ?? 20
    const mid = priceUsd * (1 + ret / 10_000) * driftMult
    const hs = ((input.spreadBps ?? 1) * mid) / 20_000
    return {
      ...quote,
      bidPrice: Number((mid - hs).toFixed(2)),
      askPrice: Number((mid + hs).toFixed(2)),
      bidSize: 1_000,
      askSize: 1_000,
    }
  })
  const rawTrades = raw.trades.map((trade) => {
    const ret = input.ret30Bps?.[trade.symbol] ?? 20
    const px = priceUsd * (1 + ret / 10_000) * driftMult
    return {
      ...trade,
      price: Number(px.toFixed(2)),
      size: 100,
    }
  })
  const snapshot = streamingFixtureFromRaw(
    {
      ...raw,
      bars: rawBars,
      quotes: rawQuotes,
      trades: rawTrades,
    },
    query,
  ).snapshot
  const sessionFx = v59SessionFixture(v52CandidateSymbols, accountId, observedAt, openMs, input.shortAllowed ?? true)
  const xenonHistory = Array.from({ length: 10 }, (_, idx) => {
    const d = Schema.decodeUnknownSync(IsoDateSchema)(
      new Date(openMs - (15 - idx) * 86_400_000).toISOString().slice(0, 10),
    )
    return {
      sessionDate: d,
      symbols: Object.fromEntries(
        v52CandidateSymbols.map((sym) => [sym, { close: priceUsd, rangeBps: input.atrBps, volume: 100_000 }]),
      ),
    }
  })
  return {
    protocol,
    snapshot,
    portfolio,
    xenonHistory,
    equityShortEligibility: sessionFx.equityShortEligibility,
    openMs,
    sessionDate,
    observedAt,
    halfSpreadUsd,
  }
}

describe('observed P2 holding-period volatility stop scaling', () => {
  test('config and policy hash bind stopScaling explicitly inside v60EquityPolicy.observedRanking', () => {
    expect(OBSERVED_P2_STOP_SCALING_CONFIG.schemaVersion).toBe('bayn.observed-p2-stop-scaling.v1')
    expect(OBSERVED_P2_STOP_SCALING_CONFIG.rangeToSigmaDivisor).toBeCloseTo(Math.sqrt(4 * Math.LN2), 12)
    expect(OBSERVED_P2_STOP_SCALING_CONFIG.canonicalSessionMinutes).toBe(390)
    expect(OBSERVED_P2_STOP_SCALING_CONFIG.holdingSigmaMultiple).toBe(2)
    expect(OBSERVED_P2_STOP_SCALING_CONFIG.absoluteMinStopBps).toBe(35)
    expect(v60EquityPolicy.observedRanking.stopScaling).toEqual(OBSERVED_P2_STOP_SCALING_CONFIG)
    expect(v60EquityPolicyHash).not.toBe('1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab')
  })

  test('computes effective hold minutes across full sessions and 210m half-days', () => {
    // Full day: totalMinutes=390, flattenMin=385, p2ExitMinute=329
    expect(effectiveObservedP2HoldMinutes(policy, 180, 385)).toBe(149)
    expect(effectiveObservedP2HoldMinutes(policy, 45, 385)).toBe(149)
    expect(effectiveObservedP2HoldMinutes(policy, 240, 385)).toBe(89)
    expect(effectiveObservedP2HoldMinutes(policy, 315, 385)).toBe(14)
    expect(effectiveObservedP2HoldMinutes(policy, 329, 385)).toBe(1)
    // Half day: totalMinutes=210, flattenMin=205, p2ExitMinute=200
    expect(effectiveObservedP2HoldMinutes(policy, 120, 200)).toBe(75)
    expect(effectiveObservedP2HoldMinutes(policy, 165, 200)).toBe(30)
  })

  test('tightens low-vol ETFs, caps high-vol stocks at 150bp, respects hold decay, spread, tick floor, and fails closed', () => {
    // Low-vol ETF (QQQ/SPY-like atr=80bp, $500, spread=0.8bp, H=149) -> tightened strictly below 150bp
    const lowVol = computeObservedP2StopBps({
      atr10Bps: 80,
      refPriceMicros: 500_000_000n,
      spreadBps: 0.8,
      holdMinutes: 149,
      maxStopBps: 150,
      entryOffsetBps: 10,
    })
    expect(lowVol).toBe(71)
    expect(lowVol).toBeLessThan(150)

    // High-vol stock (atr=450bp) -> capped at 150bp (never widens)
    const highVol = computeObservedP2StopBps({
      atr10Bps: 450,
      refPriceMicros: 150_000_000n,
      spreadBps: 2,
      holdMinutes: 149,
      maxStopBps: 150,
      entryOffsetBps: 10,
    })
    expect(highVol).toBe(150)

    // Holding duration decay: shorter remaining hold produces strictly tighter or equal stop
    const longHold = computeObservedP2StopBps({
      atr10Bps: 150,
      refPriceMicros: 200_000_000n,
      spreadBps: 1.5,
      holdMinutes: 149,
      maxStopBps: 150,
      entryOffsetBps: 10,
    })
    const shortHold = computeObservedP2StopBps({
      atr10Bps: 150,
      refPriceMicros: 200_000_000n,
      spreadBps: 1.5,
      holdMinutes: 30,
      maxStopBps: 150,
      entryOffsetBps: 10,
    })
    expect(shortHold).toBeLessThan(longHold)

    // Low-price tick-size floor ($20 stock -> tickBps = 5bp; floor >= 10+15+2*2+4*5 = 49bp)
    const lowPrice = computeObservedP2StopBps({
      atr10Bps: 25,
      refPriceMicros: 20_000_000n,
      spreadBps: 2,
      holdMinutes: 10,
      maxStopBps: 150,
      entryOffsetBps: 10,
    })
    expect(lowPrice).toBe(49)

    // Wide spread cushion widens floor without exceeding maxStopBps
    const wideSpread = computeObservedP2StopBps({
      atr10Bps: 30,
      refPriceMicros: 200_000_000n,
      spreadBps: 20,
      holdMinutes: 15,
      maxStopBps: 150,
      entryOffsetBps: 10,
    })
    expect(wideSpread).toBe(67) // ceil(10 + 15 + 2*20 + 4*0.5) = 67

    // Fail-closed on invalid/missing inputs -> maxStopBps (150)
    expect(computeObservedP2StopBps({ atr10Bps: undefined, refPriceMicros: 100_000_000n, spreadBps: 1, holdMinutes: 60, maxStopBps: 150, entryOffsetBps: 10 })).toBe(150)
    expect(computeObservedP2StopBps({ atr10Bps: Number.NaN, refPriceMicros: 100_000_000n, spreadBps: 1, holdMinutes: 60, maxStopBps: 150, entryOffsetBps: 10 })).toBe(150)
    expect(computeObservedP2StopBps({ atr10Bps: 0, refPriceMicros: 100_000_000n, spreadBps: 1, holdMinutes: 60, maxStopBps: 150, entryOffsetBps: 10 })).toBe(150)
    expect(computeObservedP2StopBps({ atr10Bps: 80, refPriceMicros: 100_000_000n, spreadBps: undefined, holdMinutes: 60, maxStopBps: 150, entryOffsetBps: 10 })).toBe(150)
    expect(computeObservedP2StopBps({ atr10Bps: 80, refPriceMicros: 0n, spreadBps: 1, holdMinutes: 60, maxStopBps: 150, entryOffsetBps: 10 })).toBe(150)
    expect(computeObservedP2StopBps({ atr10Bps: 80, refPriceMicros: 100_000_000n, spreadBps: 1, holdMinutes: 0, maxStopBps: 150, entryOffsetBps: 10 })).toBe(150)
  })

  test('XenonIntradayCorePlanner tightens observed P2 stops ONLY without enlarging notional/shares (1x and 3x)', () => {
    for (const riskMultiplier of [XENON_BASE_RISK_MULTIPLIER, XENON_TRIPLE_RISK_MULTIPLIER] as const) {
      const obsPlanner = makePlanner(80, riskMultiplier)
      const ordersObs = obsPlanner.onBar(
        180,
        makeObservedBarInput({
          totalMinutes: 390,
          atrBps: 80,
          ret30Bps: { QQQ: 30, IWM: 45, AMD: 100, MSFT: 90 },
          spreadBpsBySymbol: { QQQ: 0.8, IWM: 0.8, AMD: 1.5, MSFT: 1.5 },
        }),
      )
      const entersObs = ordersObs.filter((o): o is XenonPlannedEnterOrder => o.action === 'ENTER')
      expect(entersObs.length).toBeGreaterThan(0)
      for (const o of entersObs) {
        expect(o.tag.startsWith('P2_MID')).toBe(true)
        expect(o.bracketMicros.stopDistanceBps).toBeLessThan(150)
        // Notional must never exceed the flat-150bp cap for this leg!
        const baseCap = o.tag === 'P2_MID_ETF' ? policy.etfCapUsd * riskMultiplier : policy.p2EquityCapUsd * riskMultiplier
        const flat150RiskCap = ((policy.riskBudgetBps * riskMultiplier) / 10_000) * 93_005.28 / (150 / 10_000)
        expect(o.notionalUsd).toBeLessThanOrEqual(Math.min(baseCap, flat150RiskCap) + 0.01)
      }

      // Non-observed P2 stays flat 150bp
      const legPlanner = makePlanner(80, riskMultiplier)
      const cm = symbols.map(() => 100.4)
      const c150 = symbols.map(() => 100)
      const ordersLegacy = legPlanner.onBar(180, {
        totalMinutes: 390,
        positions: [],
        cm,
        vm: symbols.map(() => 1_000),
        c150,
        valM: symbols.map(() => true),
        val150: symbols.map(() => true),
      })
      const entersLegacy = ordersLegacy.filter((o): o is XenonPlannedEnterOrder => o.action === 'ENTER')
      expect(entersLegacy.length).toBeGreaterThan(0)
      for (const o of entersLegacy) {
        expect(o.bracketMicros.stopDistanceBps).toBe(150)
      }

      // Compare exact share/notional ceiling between tightened stop and flat 150bp for same leg
      const etfObs = entersObs.find((o) => o.tag === 'P2_MID_ETF')!
      const etfLegacy = entersLegacy.find((o) => o.tag === 'P2_MID_ETF')!
      expect(etfObs.notionalMicros).toBeLessThanOrEqual(etfLegacy.notionalMicros)
    }
  })

  test('fundXenonEntry never increases shares on tightened observed P2 stop when risk budget binds (LONG and SHORT, 1x and 3x)', () => {
    for (const side of ['LONG', 'SHORT'] as const) {
      for (const flags of [OBSERVED_ON_FLAGS, OBSERVED_TRIPLE_RISK_FLAGS] as const) {
        const ret = side === 'LONG' ? 30 : -30
        const fx = makeLiveP2Fixture({
          minute: 180,
          atrBps: 60,
          priceUsd: 100,
          ret30Bps: { QQQ: ret, IWM: ret, AMD: ret * 2, MSFT: ret * 2 },
          spreadBps: 1,
          equityMicros: '10000000000', // $10,000 so perOrderRiskBudget binds sharply!
          shortAllowed: true,
        })
        const cap = entryCapacity(
          { protocol: fx.protocol, portfolio: fx.portfolio },
          { featureFlags: flags },
        )!
        const refCloseMicros = usdToMicros(100.3)
        const tightStopBps = computeObservedP2StopBps({
          atr10Bps: 60,
          refPriceMicros: refCloseMicros,
          spreadBps: 1,
          holdMinutes: 149,
          maxStopBps: 150,
          entryOffsetBps: 10,
        })
        expect(tightStopBps).toBeLessThan(100)

        const makeOrder = (stopBps: number): XenonPlannedEnterOrder => {
          const bracketMicros = planXenonProtectiveBracket({
            symbol: 'QQQ',
            side,
            refPriceMicros: refCloseMicros,
            stopBps,
            stopLimitSlippageBps: 20,
            entryLimitSlippageBps: 10,
          })!
          return {
            action: 'ENTER',
            symbol: 'QQQ',
            side,
            notionalUsd: 15_000,
            notionalMicros: 15_000_000_000n,
            stopPrice: Number(bracketMicros.stopPriceMicros) / 1_000_000,
            maxHoldMinutes: 149,
            tag: 'P2_MID_ETF',
            bracketMicros,
          }
        }
        const obsFunding = {
          protocol: fx.protocol,
          snapshot: fx.snapshot,
          portfolio: fx.portfolio,
          equityShortEligibility: fx.equityShortEligibility,
        }
        const baseFunded = Result.getOrThrow(
          fundXenonEntry(obsFunding, makeOrder(150), cap.availableSharesFor, {
            executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
            minute: 180,
            originatingMinute: 180,
            originatingBarCloseMicros: refCloseMicros,
            featureFlags: flags,
            remainingOpenRiskMicros: cap.remainingOpenRiskMicros,
            buyingPowerMicros: cap.buyingPowerMicros,
          }),
        )
        const tightFunded = Result.getOrThrow(
          fundXenonEntry(obsFunding, makeOrder(tightStopBps), cap.availableSharesFor, {
            executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
            minute: 180,
            originatingMinute: 180,
            originatingBarCloseMicros: refCloseMicros,
            featureFlags: flags,
            remainingOpenRiskMicros: cap.remainingOpenRiskMicros,
            buyingPowerMicros: cap.buyingPowerMicros,
          }),
        )
        expect(baseFunded).not.toBeNull()
        expect(tightFunded).not.toBeNull()
        expect(BigInt(tightFunded!.exitPlan.maximumQuantityAtoms)).toBe(
          BigInt(baseFunded!.exitPlan.maximumQuantityAtoms),
        )
        // Actual sealed stop uses the tightened stop price, NOT 150bp!
        const tightStopExpected = planXenonProtectiveBracket({
          symbol: 'QQQ',
          side,
          refPriceMicros: refCloseMicros,
          stopBps: tightStopBps,
          stopLimitSlippageBps: 20,
          entryLimitSlippageBps: 10,
        })!
        expect(tightFunded!.exitPlan.levels.stopPriceMicros).toBe(tightStopExpected.stopPriceMicros.toString())
        expect(tightFunded!.exitPlan.levels.stopLimitPriceMicros).toBe(
          tightStopExpected.stopLimitPriceMicros.toString(),
        )
      }
    }
  })

  test('enforces >=15bp effective stop at worse entry during grace drift (LONG and SHORT)', () => {
    for (const side of ['LONG', 'SHORT'] as const) {
      // Drift TOWARD the stop (DOWN for LONG, UP for SHORT) by 24bp from originating bar close $100.
      // Combined with 10bp entry offset / quote rounding, a 35bp stop collapses below 15bp (rejected),
      // while a 55bp stop maintains >= 15bp effective distance (admitted).
      const fx = makeLiveP2Fixture({
        minute: 181,
        atrBps: 30,
        priceUsd: 100,
        ret30Bps: { QQQ: 0 },
        spreadBps: 1,
        driftQuoteBps: side === 'LONG' ? -24 : 24,
        barCloseAtMinuteUsd: side === 'LONG' ? 99.76 : 100.24,
      })
      const originCloseMicros = usdToMicros(100)
      const lastBar = fx.snapshot.bars.findLast((b) => b.symbol === 'QQQ')!
      // Tightened 35bp stop with 24bp drift toward stop leaves ~11bp (<15bp) -> rejected!
      const rejected = Result.getOrThrow(
        priceXenonEntry({
          protocol: fx.protocol,
          snapshot: fx.snapshot,
          symbol: 'QQQ',
          side,
          stopBps: 35,
          lastBar,
          originatingBarCloseMicros: originCloseMicros,
          minute: 181,
          originatingMinute: 180,
        }),
      )
      expect(rejected).toBeNull()

      // Admissible 55bp stop leaves >= 15bp even at worse entry
      const admitted = Result.getOrThrow(
        priceXenonEntry({
          protocol: fx.protocol,
          snapshot: fx.snapshot,
          symbol: 'QQQ',
          side,
          stopBps: 55,
          lastBar,
          originatingBarCloseMicros: originCloseMicros,
          minute: 181,
          originatingMinute: 180,
        }),
      )
      expect(admitted).not.toBeNull()
      const effDist =
        side === 'LONG'
          ? admitted!.entry - admitted!.stopPriceMicros
          : admitted!.stopPriceMicros - admitted!.entry
      expect(effDist * 10_000n).toBeGreaterThanOrEqual(15n * admitted!.entry)
    }
  })

  test('broker stop-limit gap-through non-fill and residual exit recovery work on tightened observed P2 brackets (LONG and SHORT)', () => {
    for (const short of [false, true]) {
      const side = short ? 'SHORT' : 'LONG'
      const refMicros = 200_000_000n
      const tightStopBps = computeObservedP2StopBps({
        atr10Bps: 80,
        refPriceMicros: refMicros,
        spreadBps: 1,
        holdMinutes: 90,
        maxStopBps: 150,
        entryOffsetBps: 10,
      })
      expect(tightStopBps).toBeLessThan(100)
      const bracket = planXenonProtectiveBracket({
        symbol: 'QQQ',
        side,
        refPriceMicros: refMicros,
        stopBps: tightStopBps,
        stopLimitSlippageBps: 20,
        entryLimitSlippageBps: 10,
        safetyTakeProfitBps: 1500,
      })!
      const stopPrice = Number(bracket.stopPriceMicros) / 1_000_000
      const stopLimit = bracket.stopLimitPriceMicros
      const gappedMark = short ? stopLimit + 500_000n : stopLimit - 500_000n
      const observedAt = '2026-09-04T16:30:00.000Z'
      const plan = {
        schemaVersion: short ? ('bayn.jev-short-funded-exit-plan.v1' as const) : ('bayn.jev-funded-exit-plan.v4' as const),
        levels: {
          schemaVersion: short
            ? ('bayn.jev-short-strategy-exit-plan.v1' as const)
            : ('bayn.jev-strategy-exit-plan.v4' as const),
          proposalId: 'a'.repeat(64),
          symbol: 'QQQ',
          source: { setup: 'XENON_V2D' as const, tag: 'P2_MID_ETF' as const, targetBasis: 'PROTECTIVE_BRACKET' as const },
          sourceStartAt: '2026-09-04T13:30:00.000Z',
          sourceEndAt: '2026-09-04T16:00:00.000Z',
          maximumHoldingMinutes: 149,
          stopPriceMicros: bracket.stopPriceMicros.toString(),
          stopLimitPriceMicros: bracket.stopLimitPriceMicros.toString(),
          profitLimitPriceMicros: bracket.safetyTakeProfitPriceMicros!.toString(),
          rule: 'source-anchored-complete-plan' as const,
          ...(short
            ? { positionSide: 'SHORT' as const, minimumEntryPriceMicros: refMicros.toString() }
            : { maximumEntryPriceMicros: refMicros.toString() }),
        },
        maximumQuantityAtoms: (100n * quantityScale).toString(),
        ...(short
          ? {
              saleNetProceedsMicros: '19999000000',
              collateralMicros: '30000000000',
              estimatedStopPnlMicros: '-100000000',
              estimatedTargetPnlMicros: '3000000000',
            }
          : {
              acquisitionCostMicros: '20001000000',
              estimatedStopNetMicros: '19900000000',
              estimatedTargetNetMicros: '23000000000',
            }),
      } as Parameters<typeof decidePositionProtection>[0]['plan']

      const makeTarget = (quote: { bid: number; ask: number; bidSize: number; askSize: number }, mark: bigint): JevExitTarget =>
        ({
          reason: JevExitReason.ProtectiveStop,
          symbols: ['QQQ'],
          evidence: {
            trigger: {
              reason: JevExitReason.ProtectiveStop,
              manifest: { feed: 'iex' },
              rows: {
                quotes: [
                  {
                    provider: 'alpaca',
                    universe_id: 'torghut-core-equity-v3',
                    universe_symbol_hash: '0'.repeat(64),
                    feed: 'iex',
                    market_session: 'regular',
                    delay_class: 'real_time_exchange_only',
                    symbol: 'QQQ',
                    event_at: observedAt,
                    ingested_at: observedAt,
                    source_topic: 'alpaca.quotes.iex',
                    source_partition: 0,
                    source_offset: '1',
                    schema_version: 1,
                    bid_price: quote.bid,
                    ask_price: quote.ask,
                    bid_size: quote.bidSize,
                    ask_size: quote.askSize,
                  },
                ],
              },
            },
            portfolio: {
              purpose: JevPurpose.Manage,
              brokerState: {
                positions: [
                  {
                    symbol: 'QQQ',
                    quantityAtoms: ((short ? -100n : 100n) * quantityScale).toString(),
                    marketPriceMicros: mark.toString(),
                  },
                ],
              },
            },
          },
        }) as unknown as JevExitTarget

      // (i) Wide single-exchange IEX stub while consolidated mark holds above stop -> Wait(IEX_STOP_UNCONFIRMED)
      const stubTarget = makeTarget(
        { bid: stopPrice - 1, ask: stopPrice + 1, bidSize: short ? 0 : 100, askSize: short ? 100 : 0 },
        refMicros,
      )
      expect(armedNativeProtectionRequiresStopCancellation(stubTarget, plan, stopLimit)).toBe(false)
      expect(
        decidePositionProtection({
          plan,
          entry: { _tag: 'Settled' },
          quantityAtoms: (short ? -100n : 100n) * quantityScale,
          protection: {
            _tag: 'Armed',
            intentId: 'i1',
            method: 'BRACKET',
            quantityAtoms: 100n * quantityScale,
            stopPriceMicros: bracket.stopPriceMicros,
            stopLimitPriceMicros: stopLimit,
            profitLimitPriceMicros: bracket.safetyTakeProfitPriceMicros!,
          },
          exitDue: false,
          exitTarget: stubTarget,
          observedAt,
        }),
      ).toEqual({ _tag: 'Wait', reason: 'IEX_STOP_UNCONFIRMED' })

      // (ii) Dual-source gap-through strictly past tightened stopLimitPriceMicros -> CancelProtection
      const gapTarget = makeTarget(
        { bid: short ? stopPrice - 1.5 : Number(gappedMark) / 1_000_000, ask: short ? Number(gappedMark) / 1_000_000 : stopPrice + 1.5, bidSize: short ? 0 : 200, askSize: short ? 200 : 0 },
        gappedMark,
      )
      expect(armedNativeProtectionRequiresStopCancellation(gapTarget, plan, stopLimit)).toBe(true)
      expect(
        decidePositionProtection({
          plan,
          entry: { _tag: 'Settled' },
          quantityAtoms: (short ? -100n : 100n) * quantityScale,
          protection: {
            _tag: 'Armed',
            intentId: 'i1',
            method: 'BRACKET',
            quantityAtoms: 100n * quantityScale,
            stopPriceMicros: bracket.stopPriceMicros,
            stopLimitPriceMicros: stopLimit,
            profitLimitPriceMicros: bracket.safetyTakeProfitPriceMicros!,
          },
          exitDue: false,
          exitTarget: gapTarget,
          observedAt,
        }),
      ).toEqual({ _tag: 'CancelProtection', intentId: 'i1' })

      // (iii) After stop cancel settles with partial 40-share fill -> Liquidate exact 60-share residual
      expect(
        decidePositionProtection({
          plan,
          entry: { _tag: 'Settled' },
          quantityAtoms: (short ? -60n : 60n) * quantityScale,
          protection: { _tag: 'Absent' },
          exitDue: true,
          observedAt,
        }),
      ).toEqual({ _tag: 'Liquidate', quantityAtoms: 60n * quantityScale })

      // Sanity: broker orders with expected statuses compile cleanly
      expect(BrokerOrderSide.Sell).toBeDefined()
      expect(BrokerOrderStatus.Canceled).toBeDefined()
    }
  })

  test('V59/V58 and non-observed V60 P2 remain flat 150bp, and pricedP2Sides uses tightened observed stop', () => {
    const fx = makeLiveP2Fixture({
      minute: 180,
      atrBps: 80,
      priceUsd: 100,
      ret30Bps: { QQQ: 30, IWM: 45, AMD: 100, MSFT: 90 },
      spreadBps: 1,
    })
    // Observed V60 P2 tightens
    const obsV60 = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(fx, { featureFlags: OBSERVED_ON_FLAGS }),
    )
    expect(obsV60.length).toBeGreaterThan(0)
    for (const ctx of obsV60) {
      expect(ctx.stopBps).toBeLessThan(150)
    }
    // Non-observed V60 P2 stays flat 150bp
    const offV60 = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(fx, { featureFlags: OBSERVED_OFF_FLAGS }),
    )
    for (const ctx of offV60) {
      expect(ctx.stopBps).toBe(150)
    }
    // V59 & V58 stay flat 150bp even with flag ON
    const v59 = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(
        { ...fx, protocol: candidateJevProtocolV59Document },
        { featureFlags: resolveBaynFeatureFlagsOverride({ xenonObservedRanking: true }) },
      ),
    )
    for (const ctx of v59) {
      expect(ctx.stopBps).toBe(150)
    }
    const v58 = Result.getOrThrow(
      xenonEntryOrdersWithFeatures(
        { ...fx, protocol: candidateJevProtocolV58Document },
        { featureFlags: resolveBaynFeatureFlagsOverride({ xenonObservedRanking: true }) },
      ),
    )
    for (const ctx of v58) {
      expect(ctx.stopBps).toBe(150)
    }

    // pricedP2Sides (via resolveXenonV59LiveSignalOptions) uses the exact same tightened stop distance.
    // Set originating bar t=180 close=$100, t=181 close=$99.78, quote/trade mid=$99.78 (0bp trade-to-bar drift,
    // 22bp drift from t=180 toward LONG stop). Under atr=25 -> stopBps=35 -> stop=$99.65 -> ~13bp (<15bp) -> rejected!
    // Under atr=400 -> stopBps=150 -> stop=$98.50 -> ~129bp (>=15bp) -> admitted!
    const makeDriftFx = (atrBps: number) => {
      const fx = makeLiveP2Fixture({
        minute: 181,
        atrBps,
        priceUsd: 100,
        ret30Bps: { QQQ: 0, IWM: 0, AMD: 0, MSFT: 0 },
        spreadBps: 1,
        driftQuoteBps: -22,
        barCloseAtMinuteUsd: 100,
      })
      const t181Ms = fx.openMs + 181 * 60_000
      const lastBarClose = 99.78
      const updatedBars = fx.snapshot.bars.map((bar) =>
        Date.parse(bar.eventAt) === t181Ms
          ? { ...bar, open: lastBarClose, high: lastBarClose + 0.05, low: lastBarClose - 0.05, close: lastBarClose, vwap: lastBarClose }
          : bar,
      )
      return {
        ...fx,
        snapshot: { ...fx.snapshot, bars: updatedBars },
      }
    }
    const tightDriftFx = makeDriftFx(25)
    const tightOpts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(
        {
          protocol: tightDriftFx.protocol,
          snapshot: tightDriftFx.snapshot,
          portfolio: tightDriftFx.portfolio,
          xenonHistory: tightDriftFx.xenonHistory,
          equityShortEligibility: tightDriftFx.equityShortEligibility,
        },
        undefined,
        { featureFlags: OBSERVED_ON_FLAGS },
      ),
    )
    expect(tightOpts.eligibleCandidate?.('QQQ', 'LONG')).toBe(false)
    const wideDriftFx = makeDriftFx(400)
    const wideOpts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(
        {
          protocol: wideDriftFx.protocol,
          snapshot: wideDriftFx.snapshot,
          portfolio: wideDriftFx.portfolio,
          xenonHistory: wideDriftFx.xenonHistory,
          equityShortEligibility: wideDriftFx.equityShortEligibility,
        },
        undefined,
        { featureFlags: OBSERVED_ON_FLAGS },
      ),
    )
    expect(wideOpts.eligibleCandidate?.('QQQ', 'LONG')).toBe(true)
  })
})
