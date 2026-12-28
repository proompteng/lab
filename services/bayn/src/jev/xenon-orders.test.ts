import { expect, test } from 'bun:test'
import { Result, Schema } from 'effect'
import { OrderSide, OrderType, TimeInForce } from '../execution/contracts'
import { deriveExecutionIntentPricing } from '../execution/intent-pricing'
import { protectedEntryBuyPriceCeilings, protectedEntrySellPriceFloors } from '../strategy/runtime-decision'
import {
  planXenonProtectiveBracket,
  usdToMicros,
  usdToNotionalMicros,
  type XenonPlannedEnterOrder,
} from '../strategy/xenon-intraday-core/signals'
import { decideJevEntry, JevEntryTargetSchema } from './decision'
import { compileJevEntry } from './runtime'
import { nativeJevDecisionEvidence } from './native.test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { regularEquitySessions } from '../market-hours'
import { ShortLiquidityGateMode } from './short-liquidity-gate'
import { TradeAnchoredEntrySide } from './trade-anchored-entry'
import { xenonEntryFixture } from './xenon-entry.test-support'
import { evaluateXenonGraceAntiChaseGuard, fundXenonEntry } from './xenon-orders'
import { xenonEntryOrders } from './xenon-signals'

const fixture = (shortAllowed: boolean, minute = 1, bidSize = 1_000) => {
  const { snapshot, observation, protocol } = xenonEntryFixture(shortAllowed, minute, bidSize)
  const evidence = nativeJevDecisionEvidence({ observation, protocol })
  const target = Result.getOrThrow(decideJevEntry(evidence))
  return { snapshot, target }
}

for (const short of [false, true]) {
  test(`Jev v58 restores a deterministic Xenon ${short ? 'short' : 'long'} and compiles its funded bracket`, () => {
    const { snapshot, target } = fixture(short)
    expect(target.evidence.batchPlan.candidates.every((candidate) => candidate.status === 'EXCLUDED')).toBe(true)
    expect(target.selectedSymbols).toHaveLength(1)
    const symbol = target.selectedSymbols[0]!
    const plan = target.exitPolicy.plans[symbol]!
    expect(plan.levels.source.setup).toBe('XENON_V2D')
    expect(plan.levels.maximumHoldingMinutes).toBe(119)
    expect(Math.sign(target.targetWeights[symbol]!)).toBe(short ? -1 : 1)
    const parsed = Schema.decodeUnknownSync(JevEntryTargetSchema)(JSON.parse(JSON.stringify(target)))
    const compiled = Result.getOrThrow(compileJevEntry(parsed, snapshot, snapshot))
    const quantity = BigInt((short ? compiled.maximumSellQuantityAtoms : compiled.maximumBuyQuantityAtoms)[symbol]!)
    expect(quantity).toBeGreaterThan(0n)
    expect(quantity).toBeLessThanOrEqual(BigInt(plan.maximumQuantityAtoms))
    const limit = (short ? protectedEntrySellPriceFloors(parsed) : protectedEntryBuyPriceCeilings(parsed))[symbol]!
    expect(limit).toBe(short ? 100_150_000n : 100_250_000n)
    const pricing = Result.getOrThrow(
      deriveExecutionIntentPricing({
        symbol,
        side: short ? OrderSide.Sell : OrderSide.Buy,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: quantity,
        referencePriceMicros: BigInt((short ? compiled.bidPriceMicros : compiled.askPriceMicros)[symbol]!),
        limitSlippageBps: BigInt(parsed.evidence.observation.protocol.maximumEntryLimitSlippageBps),
        ...(short ? { minimumSellPriceMicros: limit } : { maximumBuyPriceMicros: limit }),
      }),
    )
    expect(pricing.expectedExecutionPriceMicros).toBe(limit)
    expect((quantity * limit) / 1_000_000_000n).toBeLessThanOrEqual(36_000_000_000n)
    expect(BigInt(plan.levels.stopPriceMicros) > limit).toBe(short)
    expect(BigInt(plan.levels.profitLimitPriceMicros) > limit).toBe(!short)
    const quote = snapshot.latestQuotes[symbol]!
    const drift = short ? -0.07 : 0.07
    const drifted = {
      ...snapshot,
      latestQuotes: {
        ...snapshot.latestQuotes,
        [symbol]: { ...quote, bidPrice: quote.bidPrice + drift, askPrice: quote.askPrice + drift },
      },
    }
    expect(compileJevEntry(parsed, snapshot, drifted)).toMatchObject({
      failure: { message: expect.stringContaining('Xenon entry quote drift') },
    })
    const tampered = JSON.parse(JSON.stringify(target))
    tampered.exitPolicy.plans[symbol].levels.source.tag = 'P2_MID_ETF'
    expect(Result.isFailure(Schema.decodeUnknownResult(JevEntryTargetSchema)(tampered))).toBe(true)
  })
}

test('Jev v58 reaches the afternoon Xenon basket using completed bars and a 149 minute hold', () => {
  const { snapshot, target } = fixture(false, 180)
  expect(target.selectedSymbols).toHaveLength(1)
  const symbol = target.selectedSymbols[0]!
  const plan = target.exitPolicy.plans[symbol]!
  expect(plan.levels.source).toMatchObject({ setup: 'XENON_V2D', tag: 'P2_MID_SEMI' })
  expect(plan.levels.maximumHoldingMinutes).toBe(149)
  const compiled = Result.getOrThrow(compileJevEntry(target, snapshot, snapshot))
  expect(BigInt(compiled.maximumBuyQuantityAtoms[symbol]!)).toBeGreaterThan(0n)
})

test('Jev v58 cannot open a new cycle from a prior minute of Xenon signals', () => {
  const { target } = fixture(true, 2)
  expect(target.selectedSymbols).toEqual([])
  expect(target.exitPolicy.plans).toEqual({})
})

test('Jev v58 excludes the short hedge when the broker quote lacks depth', () => {
  const { target } = fixture(true, 1, 1)
  const symbol = target.selectedSymbols[0]!
  expect(target.targetWeights[symbol]).toBeGreaterThan(0)
  expect(Object.values(target.entryPlanRejections)).toContain('NO_FUNDED_CANDIDATES')
})

const plentyOfShares = () => 1_000_000n

const fixtureFunding = (shortAllowed: boolean, minute = 1, bidSize = 1_000) => {
  const { snapshot, observation, portfolio, protocol } = xenonEntryFixture(shortAllowed, minute, bidSize)
  const fundingObservation = {
    protocol,
    snapshot,
    portfolio,
    ...(observation.payload.equityShortEligibility === undefined
      ? {}
      : { equityShortEligibility: observation.payload.equityShortEligibility }),
  }
  const signalObservation = {
    snapshot,
    portfolio,
    ...(observation.payload.xenonHistory === undefined ? {} : { xenonHistory: observation.payload.xenonHistory }),
  }
  return { snapshot, observation, portfolio, protocol, fundingObservation, signalObservation }
}

const makeSparseCohrShortOrder = (refPriceUsd = 100.2, notionalUsd = 20_000): XenonPlannedEnterOrder => {
  const bracketMicros = planXenonProtectiveBracket({
    symbol: 'COHR',
    side: 'SHORT',
    refPriceMicros: usdToMicros(refPriceUsd),
    stopBps: 150,
    stopLimitSlippageBps: 20,
    entryLimitSlippageBps: 10,
  })!
  return {
    action: 'ENTER',
    symbol: 'COHR',
    side: 'SHORT',
    notionalUsd,
    notionalMicros: usdToNotionalMicros(notionalUsd),
    stopPrice: refPriceUsd * 1.015,
    maxHoldMinutes: 119,
    tag: 'F1_DIR_SEMI',
    bracketMicros,
  }
}

test('v58_legacy executionParityMode stays 100% byte-identical to default fundXenonEntry', () => {
  const { fundingObservation, signalObservation } = fixtureFunding(true, 1, 1_000)
  const orders = Result.getOrThrow(xenonEntryOrders(signalObservation))
  const shortOrder = orders.find((o) => o.side === 'SHORT')!
  const defaultResult = Result.getOrThrow(fundXenonEntry(fundingObservation, shortOrder, plentyOfShares))
  const explicitLegacy = Result.getOrThrow(
    fundXenonEntry(fundingObservation, shortOrder, plentyOfShares, { executionParityMode: 'v58_legacy' }),
  )
  expect(explicitLegacy).toEqual(defaultResult)
  expect(Object.keys(explicitLegacy!).toSorted()).toEqual(['exitPlan', 'symbol', 'weight'])

  // Low displayed bid depth still rejects under v58_legacy
  const lowDepth = fixtureFunding(true, 1, 1)
  expect(
    Result.getOrThrow(
      fundXenonEntry(lowDepth.fundingObservation, shortOrder, plentyOfShares, { executionParityMode: 'v58_legacy' }),
    ),
  ).toBeNull()
})

test('v59 L1 recovers mega-cap shorts with thin IEX depth and enforces 25% prior-1m vol cap', () => {
  const { fundingObservation, signalObservation, snapshot } = fixtureFunding(true, 1, 1)
  const orders = Result.getOrThrow(xenonEntryOrders(signalObservation))
  const shortOrder = orders.find((o) => o.side === 'SHORT')!
  expect(shortOrder.symbol).toBe('AAPL')

  // Default fixture bar volume is 1_000; AAPL ~359 shares exceeds 25% cap (250 shares) so it rejects fail-closed
  expect(
    Result.getOrThrow(
      fundXenonEntry(fundingObservation, shortOrder, plentyOfShares, {
        executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
      }),
    ),
  ).toBeNull()

  // With realistic 5_000-share prior-1m volume (359 / 5000 = 7.2% <= 25%), fresh-trade confirmation recovers AAPL short even with bidSize=1
  const liquidSnapshot = {
    ...snapshot,
    bars: snapshot.bars.map((bar) => (bar.symbol === 'AAPL' ? { ...bar, volume: 5_000 } : bar)),
  }
  const liquidObs = { ...fundingObservation, snapshot: liquidSnapshot }
  const recovered = Result.getOrThrow(
    fundXenonEntry(liquidObs, shortOrder, plentyOfShares, {
      executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
    }),
  )
  expect(recovered).not.toBeNull()
  expect(recovered!.symbol).toBe('AAPL')
  expect(recovered!.weight).toBeLessThan(0)
  expect(recovered!.shortLiquidityGateDecision?.admitted).toBe(true)
  expect(recovered!.shortLiquidityGateDecision?.mode).toBe(ShortLiquidityGateMode.MegaCapTradeTapeParticipation)
  expect(recovered!.shortLiquidityGateDecision?.usedTightQuoteFallback).toBe(false)
  expect(recovered!.tradeAnchoredEntryDecision?.admitted).toBe(true)

  // Tight <=5bp fresh quote fallback recovers when snapshot.trades is empty
  const noTradesObs = { ...liquidObs, snapshot: { ...liquidSnapshot, trades: [] } }
  const fallback = Result.getOrThrow(
    fundXenonEntry(noTradesObs, shortOrder, plentyOfShares, {
      executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
    }),
  )
  expect(fallback).not.toBeNull()
  expect(fallback!.shortLiquidityGateDecision?.usedTightQuoteFallback).toBe(true)
  expect(fallback!.tradeAnchoredEntryDecision).toBeUndefined()

  // Tight <=5bp fresh quote fallback rejects hair-trigger stop measured at executable ask/bid (not just offset limit)
  const {
    fundingObservation: longObs,
    signalObservation: longSigObs,
    snapshot: longSnap,
  } = fixtureFunding(true, 1, 1000)
  const longBase = Result.getOrThrow(xenonEntryOrders(longSigObs)).find((o) => o.side === 'LONG')!
  const tightStopLongOrder: XenonPlannedEnterOrder = {
    ...longBase,
    bracketMicros: planXenonProtectiveBracket({
      symbol: longBase.symbol,
      side: 'LONG',
      refPriceMicros: 100_200_000n,
      stopBps: 150,
      stopLimitSlippageBps: 20,
      entryLimitSlippageBps: 10,
    })!,
  }
  // stopPriceMicros is ~98.69; ask=98.79 is ~10.1bp above stop while limit=98.88 is ~19.2bp above stop -> must reject
  const longStopMicros = Number(tightStopLongOrder.bracketMicros.stopPriceMicros) / 1_000_000
  const hairTriggerAsk = Number((longStopMicros + 0.1).toFixed(2))
  const hairTriggerBid = Number((hairTriggerAsk - 0.02).toFixed(2))
  const hairTriggerLongObs = {
    ...longObs,
    snapshot: {
      ...longSnap,
      trades: [],
      latestQuotes: {
        ...longSnap.latestQuotes,
        [longBase.symbol]: {
          ...longSnap.latestQuotes[longBase.symbol]!,
          bidPrice: hairTriggerBid,
          askPrice: hairTriggerAsk,
          bidSize: 500,
          askSize: 500,
        },
      },
    },
  }
  expect(
    Result.getOrThrow(
      fundXenonEntry(hairTriggerLongObs, tightStopLongOrder, plentyOfShares, {
        executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
      }),
    ),
  ).toBeNull()

  // Same worst-case bid-side stop distance check for SHORT no-trade tight-quote fallback
  const shortStopMicros = Number(shortOrder.bracketMicros.stopPriceMicros) / 1_000_000
  const hairTriggerShortBid = Number((shortStopMicros - 0.1).toFixed(2))
  const hairTriggerShortAsk = Number((hairTriggerShortBid + 0.02).toFixed(2))
  const hairTriggerShortObs = {
    ...liquidObs,
    snapshot: {
      ...liquidSnapshot,
      trades: [],
      latestQuotes: {
        ...liquidSnapshot.latestQuotes,
        AAPL: {
          ...liquidSnapshot.latestQuotes['AAPL']!,
          bidPrice: hairTriggerShortBid,
          askPrice: hairTriggerShortAsk,
          bidSize: 500,
          askSize: 500,
        },
      },
    },
  }
  expect(
    Result.getOrThrow(
      fundXenonEntry(hairTriggerShortObs, shortOrder, plentyOfShares, {
        executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
      }),
    ),
  ).toBeNull()

  // Exceeding 25% prior-1m volume participation rejects fail-closed
  const thinBarObs = {
    ...fundingObservation,
    snapshot: {
      ...snapshot,
      bars: snapshot.bars.map((bar) => (bar.symbol === 'AAPL' ? { ...bar, volume: 200 } : bar)),
    },
  }
  expect(
    Result.getOrThrow(
      fundXenonEntry(thinBarObs, shortOrder, plentyOfShares, {
        executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
      }),
    ),
  ).toBeNull()
})

test('v59 L1 preserves strict 90% IEX bid-depth for sparse COHR shorts', () => {
  const { fundingObservation, snapshot } = fixtureFunding(true, 1, 1)
  const cohrOrder = makeSparseCohrShortOrder(100.2, 20_000)
  const quote = snapshot.latestQuotes['COHR']!
  // Planned shares at 100.20 with $20k notional is ~199 shares; 170 bidSize < 90% (179.1), 190 >= 90%.
  const withBidSize = (bidSize: number) => ({
    ...fundingObservation,
    snapshot: {
      ...snapshot,
      latestQuotes: {
        ...snapshot.latestQuotes,
        COHR: { ...quote, bidSize },
      },
    },
  })

  expect(
    Result.getOrThrow(
      fundXenonEntry(withBidSize(170), cohrOrder, plentyOfShares, {
        executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
      }),
    ),
  ).toBeNull()

  const admitted = Result.getOrThrow(
    fundXenonEntry(withBidSize(190), cohrOrder, plentyOfShares, {
      executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
    }),
  )
  expect(admitted).not.toBeNull()
  expect(admitted!.shortLiquidityGateDecision?.admitted).toBe(true)
  expect(admitted!.shortLiquidityGateDecision?.mode).toBe(ShortLiquidityGateMode.LegacyIexBidDepth90Pct)
})

test('v59 L2 anchors to fresh trade +/- 10bp with 250bp wide-IEX bypass for mega-caps only', () => {
  const { fundingObservation, signalObservation, snapshot } = fixtureFunding(true, 1, 1000)
  const orders = Result.getOrThrow(xenonEntryOrders(signalObservation))
  const longOrder = orders.find((o) => o.side === 'LONG')!
  const symbol = longOrder.symbol
  const quote = snapshot.latestQuotes[symbol]!

  const withSpread = (targetSymbol: string, bidPrice: number, askPrice: number) => ({
    ...fundingObservation,
    snapshot: {
      ...snapshot,
      latestQuotes: {
        ...snapshot.latestQuotes,
        [targetSymbol]: { ...snapshot.latestQuotes[targetSymbol]!, bidPrice, askPrice },
      },
    },
  })

  // 120bp wide IEX spread (<= 250bp) on mega-cap recovers anchored to freshTrade 100.20 + 10bp = 100.3002 (rounded UP to 100.31)
  const wide120 = Result.getOrThrow(
    fundXenonEntry(withSpread(symbol, 99.6, 100.8), longOrder, plentyOfShares, {
      executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
    }),
  )
  expect(wide120).not.toBeNull()
  expect(wide120!.tradeAnchoredEntryDecision?.recoveredFromWideIexSpread).toBe(true)
  expect(wide120!.tradeAnchoredEntryDecision?.entryLimitPriceMicros).toBe('100310000')
  expect(wide120!.exitPlan.levels.schemaVersion).toBe('bayn.jev-strategy-exit-plan.v4')
  if (wide120!.exitPlan.levels.schemaVersion === 'bayn.jev-strategy-exit-plan.v4') {
    expect(wide120!.exitPlan.levels.maximumEntryPriceMicros).toBe('100310000')
  }

  // > 250bp wide IEX spread rejects even for mega-cap
  expect(
    Result.getOrThrow(
      fundXenonEntry(withSpread(symbol, 98.8, 101.6), longOrder, plentyOfShares, {
        executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
      }),
    ),
  ).toBeNull()

  // Sparse COHR rejects wide IEX spread (20bp > 5bp)
  const cohrOrder = makeSparseCohrShortOrder(100.2, 20_000)
  const cohrWide = {
    ...fundingObservation,
    snapshot: {
      ...snapshot,
      latestQuotes: {
        ...snapshot.latestQuotes,
        COHR: { ...quote, symbol: 'COHR', bidPrice: 100.1, askPrice: 100.3, bidSize: 500, askSize: 500 },
      },
    },
  }
  expect(
    Result.getOrThrow(
      fundXenonEntry(cohrWide, cohrOrder, plentyOfShares, {
        executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
      }),
    ),
  ).toBeNull()
})

test('v59 L3 anti-chase grace guard enforces <= 25bp adverse drift fail-closed', () => {
  const orig = 100_000_000n
  // Originating minute never triggers grace chase rejection
  expect(
    evaluateXenonGraceAntiChaseGuard({
      side: TradeAnchoredEntrySide.Long,
      minute: 1,
      originatingMinute: 1,
      originatingBarCloseMicros: orig,
      referencePriceMicros: 105_000_000n,
    }),
  ).toMatchObject({ admitted: true, isGraceContinuation: false, rejectionReason: null })

  // Exact 25bp adverse drift passes for LONG and SHORT
  expect(
    evaluateXenonGraceAntiChaseGuard({
      side: 'LONG',
      minute: 2,
      originatingMinute: 1,
      originatingBarCloseMicros: orig,
      referencePriceMicros: 100_250_000n,
    }),
  ).toMatchObject({ admitted: true, isGraceContinuation: true, adverseDriftBpsMicros: '25000000' })
  expect(
    evaluateXenonGraceAntiChaseGuard({
      side: 'SHORT',
      minute: 2,
      originatingMinute: 1,
      originatingBarCloseMicros: orig,
      referencePriceMicros: 99_750_000n,
    }),
  ).toMatchObject({ admitted: true, isGraceContinuation: true, adverseDriftBpsMicros: '25000000' })

  // 26bp adverse drift rejects for both LONG and SHORT
  expect(
    evaluateXenonGraceAntiChaseGuard({
      side: 'LONG',
      minute: 2,
      originatingMinute: 1,
      originatingBarCloseMicros: orig,
      referencePriceMicros: 100_260_000n,
    }),
  ).toMatchObject({ admitted: false, rejectionReason: 'GRACE_ANTI_CHASE_DRIFT_EXCEEDS_CAP' })
  expect(
    evaluateXenonGraceAntiChaseGuard({
      side: 'SHORT',
      minute: 3,
      originatingMinute: 1,
      originatingBarCloseMicros: orig,
      referencePriceMicros: 99_740_000n,
    }),
  ).toMatchObject({ admitted: false, rejectionReason: 'GRACE_ANTI_CHASE_DRIFT_EXCEEDS_CAP' })

  // Favorable moves pass on grace continuation
  expect(
    evaluateXenonGraceAntiChaseGuard({
      side: 'LONG',
      minute: 2,
      originatingMinute: 1,
      originatingBarCloseMicros: orig,
      referencePriceMicros: 99_000_000n,
    }),
  ).toMatchObject({ admitted: true, isGraceContinuation: true, adverseDriftBpsMicros: '0' })

  // Missing originating close or invalid minute ordering fails closed
  expect(
    evaluateXenonGraceAntiChaseGuard({
      side: 'LONG',
      minute: 2,
      originatingMinute: 1,
      originatingBarCloseMicros: null,
      referencePriceMicros: orig,
    }),
  ).toMatchObject({ admitted: false, rejectionReason: 'MISSING_ORIGINATING_BAR_CLOSE' })
  expect(
    evaluateXenonGraceAntiChaseGuard({
      side: 'LONG',
      minute: 1,
      originatingMinute: 2,
      originatingBarCloseMicros: orig,
      referencePriceMicros: orig,
    }),
  ).toMatchObject({ admitted: false, rejectionReason: 'INVALID_GRACE_MINUTE_WINDOW' })
  expect(
    evaluateXenonGraceAntiChaseGuard({
      side: 'LONG',
      minute: 4,
      originatingMinute: 1,
      originatingBarCloseMicros: orig,
      referencePriceMicros: orig,
    }),
  ).toMatchObject({ admitted: false, rejectionReason: 'INVALID_GRACE_MINUTE_WINDOW' })

  // End-to-end grace continuation via fundXenonEntry at minute 2 anchored to minute 1 bar close
  const { fundingObservation, signalObservation } = fixtureFunding(true, 1, 1000)
  const longOrder = Result.getOrThrow(xenonEntryOrders(signalObservation)).find((o) => o.side === 'LONG')!
  const withOriginatingClose = (origCloseMicros: bigint): XenonPlannedEnterOrder => ({
    ...longOrder,
    bracketMicros: planXenonProtectiveBracket({
      symbol: longOrder.symbol,
      side: longOrder.side,
      refPriceMicros: origCloseMicros,
      stopBps: longOrder.bracketMicros.stopDistanceBps,
      stopLimitSlippageBps: 20,
      entryLimitSlippageBps: 10,
    })!,
  })
  // Fresh trade is 100.20 (+20bp from 100.00 -> admitted; +30bp from 99.90 -> rejected)
  const admittedGrace = Result.getOrThrow(
    fundXenonEntry(fundingObservation, withOriginatingClose(100_000_000n), plentyOfShares, {
      executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
      minute: 2,
      originatingMinute: 1,
      originatingBarCloseMicros: 100_000_000n,
    }),
  )
  expect(admittedGrace).not.toBeNull()

  const chasedGrace = Result.getOrThrow(
    fundXenonEntry(fundingObservation, withOriginatingClose(99_900_000n), plentyOfShares, {
      executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
      minute: 2,
      originatingMinute: 1,
      originatingBarCloseMicros: 99_900_000n,
    }),
  )
  expect(chasedGrace).toBeNull()
})

test('v59 stale prior-session IEX trade falls back to tight fresh quote while staying fail-closed on bad quotes and trades', () => {
  const { fundingObservation, signalObservation, snapshot } = fixtureFunding(true, 1, 1)
  const orders = Result.getOrThrow(xenonEntryOrders(signalObservation))
  const longOrder = orders.find((o) => o.side === 'LONG')!
  const shortOrder = orders.find((o) => o.side === 'SHORT')!
  const observedAtMs = Date.parse(snapshot.manifest.observedAt)
  const stale45s = new Date(observedAtMs - 45_000).toISOString()
  const staleQuote11s = new Date(observedAtMs - 11_000).toISOString()
  const fresh10s = new Date(observedAtMs - 10_000).toISOString()
  const future1s = new Date(observedAtMs + 1_000).toISOString()
  const invertedBeforeStale = new Date(observedAtMs - 46_000).toISOString()
  const invertedBeforeLongQuote = new Date(
    Date.parse(snapshot.latestQuotes[longOrder.symbol]!.eventAt) - 1_000,
  ).toISOString()
  const invertedBeforeShortQuote = new Date(
    Date.parse(snapshot.latestQuotes[shortOrder.symbol]!.eventAt) - 1_000,
  ).toISOString()

  const liquidBars = snapshot.bars.map((bar) =>
    bar.symbol === shortOrder.symbol || bar.symbol === longOrder.symbol ? { ...bar, volume: 5_000 } : bar,
  )
  const withStaleTrade = (
    overrides?: Partial<{
      readonly tradeEventAt: string
      readonly tradeIngestedAt: string
      readonly tradePrice: number
      readonly quoteEventAt: string
      readonly quoteIngestedAt: string
      readonly bidPrice: number
      readonly askPrice: number
      readonly bidSize: number
      readonly askSize: number
    }>,
  ) => ({
    ...fundingObservation,
    snapshot: {
      ...snapshot,
      bars: liquidBars,
      trades: snapshot.trades.map((trade) =>
        trade.symbol === shortOrder.symbol || trade.symbol === longOrder.symbol
          ? {
              ...trade,
              eventAt: overrides?.tradeEventAt ?? stale45s,
              ingestedAt: overrides?.tradeIngestedAt ?? overrides?.tradeEventAt ?? stale45s,
              price: overrides?.tradePrice ?? trade.price,
            }
          : trade,
      ),
      latestQuotes: {
        ...snapshot.latestQuotes,
        [longOrder.symbol]: {
          ...snapshot.latestQuotes[longOrder.symbol]!,
          ...(overrides?.quoteEventAt === undefined ? {} : { eventAt: overrides.quoteEventAt }),
          ...(overrides?.quoteIngestedAt === undefined ? {} : { ingestedAt: overrides.quoteIngestedAt }),
          ...(overrides?.bidPrice === undefined ? {} : { bidPrice: overrides.bidPrice }),
          ...(overrides?.askPrice === undefined ? {} : { askPrice: overrides.askPrice }),
          ...(overrides?.bidSize === undefined ? {} : { bidSize: overrides.bidSize }),
          ...(overrides?.askSize === undefined ? {} : { askSize: overrides.askSize }),
        },
        [shortOrder.symbol]: {
          ...snapshot.latestQuotes[shortOrder.symbol]!,
          ...(overrides?.quoteEventAt === undefined ? {} : { eventAt: overrides.quoteEventAt }),
          ...(overrides?.quoteIngestedAt === undefined ? {} : { ingestedAt: overrides.quoteIngestedAt }),
          ...(overrides?.bidPrice === undefined ? {} : { bidPrice: overrides.bidPrice }),
          ...(overrides?.askPrice === undefined ? {} : { askPrice: overrides.askPrice }),
          ...(overrides?.bidSize === undefined ? {} : { bidSize: overrides.bidSize }),
          ...(overrides?.askSize === undefined ? {} : { askSize: overrides.askSize }),
        },
      },
    },
  })

  const run = (obs: ReturnType<typeof withStaleTrade>, order: XenonPlannedEnterOrder) =>
    Result.getOrThrow(
      fundXenonEntry(obs, order, plentyOfShares, {
        executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
      }),
    )

  // Stale prior-session trade (45s old, valid provenance) + tight fresh quote recovers BOTH LONG and SHORT
  const longRecovered = run(withStaleTrade(), longOrder)
  expect(longRecovered).not.toBeNull()
  expect(longRecovered!.tradeAnchoredEntryDecision).toBeUndefined()

  const shortRecovered = run(withStaleTrade(), shortOrder)
  expect(shortRecovered).not.toBeNull()
  expect(shortRecovered!.tradeAnchoredEntryDecision).toBeUndefined()
  expect(shortRecovered!.shortLiquidityGateDecision?.admitted).toBe(true)
  expect(shortRecovered!.shortLiquidityGateDecision?.usedTightQuoteFallback).toBe(true)

  // Stale trade + wide quote (20bp > 5bp) rejects both LONG and SHORT
  const wide = withStaleTrade({ bidPrice: 100.1, askPrice: 100.3 })
  expect(run(wide, longOrder)).toBeNull()
  expect(run(wide, shortOrder)).toBeNull()

  // Stale trade + stale/future/inverted quote rejects both LONG and SHORT
  for (const badQuote of [
    withStaleTrade({ quoteEventAt: staleQuote11s, quoteIngestedAt: staleQuote11s }),
    withStaleTrade({ quoteEventAt: future1s, quoteIngestedAt: future1s }),
  ]) {
    expect(run(badQuote, longOrder)).toBeNull()
    expect(run(badQuote, shortOrder)).toBeNull()
  }
  expect(run(withStaleTrade({ quoteIngestedAt: invertedBeforeLongQuote }), longOrder)).toBeNull()
  expect(run(withStaleTrade({ quoteIngestedAt: invertedBeforeShortQuote }), shortOrder)).toBeNull()

  // Future trade, inverted trade provenance, or fresh drifted trade NEVER falls back to tight fresh quote
  for (const badTrade of [
    withStaleTrade({ tradeEventAt: future1s, tradeIngestedAt: future1s }),
    withStaleTrade({ tradeEventAt: stale45s, tradeIngestedAt: invertedBeforeStale }),
    withStaleTrade({ tradeEventAt: fresh10s, tradeIngestedAt: fresh10s, tradePrice: 100.5 }), // 30bp drift
  ]) {
    expect(run(badTrade, longOrder)).toBeNull()
    expect(run(badTrade, shortOrder)).toBeNull()
  }

  // Real streaming projection boundary: selectStreamingInputs retains the 45s-old trade in snapshot.trades
  // (after 09:31 ET snapshot.trades is never empty), and fundXenonEntry still recovers via tight fresh quote.
  const { calendar, sessionDate } = streamingFixtureRequest()
  const open = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!.openAt
  const streamObservedAt = new Date(Date.parse(open) + 2 * 60_000 + 1_000).toISOString()
  const streamStaleTradeAt = new Date(Date.parse(streamObservedAt) - 45_000).toISOString()
  const { protocol } = fundingObservation
  const query = snapshot.manifest
  const streamQuery = {
    sessionDate: query.sessionDate,
    calendar: query.calendar,
    rangeStartAt: query.rangeStartAt,
    rangeEndAt: query.rangeEndAt,
    observedAt: streamObservedAt,
    universeId: query.universeId,
    universeSymbolHash: query.universeSymbolHash,
    universe: query.universe,
    symbols: query.symbols,
    ...(query.candidateSymbols === undefined ? {} : { candidateSymbols: query.candidateSymbols }),
    ...(query.candidateEvidencePolicy === undefined ? {} : { candidateEvidencePolicy: query.candidateEvidencePolicy }),
    feed: query.feed,
    delayClass: query.delayClass,
    sourceTopics: query.sourceTopics,
    maximumQuoteAgeMs: query.maximumQuoteAgeMs,
    minimumWatermarkLagMs: query.minimumWatermarkLagMs,
    archiveWatermarks: Object.values(query.sourceTopics)
      .toSorted()
      .map((sourceTopic) => ({
        sourceTopic,
        sourcePartition: 0,
        inclusiveLastOffset: '1000',
      })),
  }
  const perSymbol = <T>(get: (symbol: string) => T) =>
    Object.fromEntries(query.candidateSymbols!.map((symbol) => [symbol, get(symbol)]))
  const raw = makeIntradayMomentumTestSnapshot(
    protocol,
    streamQuery,
    perSymbol(() => 0.002),
    100,
    perSymbol(() => 1),
  )
  const { snapshot: streamed } = streamingFixtureFromRaw(
    {
      ...raw,
      bars: raw.bars.map((bar) => ({
        ...bar,
        close: Date.parse(bar.eventAt) === Date.parse(open) + 150 * 60_000 ? 100 : 100.2,
        volume: 5_000,
      })),
      trades: raw.trades.map((trade) => ({
        ...trade,
        eventAt: streamStaleTradeAt,
        ingestedAt: streamStaleTradeAt,
        price: 100.9,
      })),
    },
    streamQuery,
  )
  expect(streamed.trades.some((t) => t.symbol === shortOrder.symbol && t.eventAt === streamStaleTradeAt)).toBe(true)
  const streamedRecovered = Result.getOrThrow(
    fundXenonEntry({ ...fundingObservation, snapshot: streamed }, shortOrder, plentyOfShares, {
      executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
    }),
  )
  expect(streamedRecovered).not.toBeNull()
  expect(streamedRecovered!.shortLiquidityGateDecision?.usedTightQuoteFallback).toBe(true)
})
