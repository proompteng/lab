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
import { regularEquitySessions } from '../market-hours'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { decideJevEntry, JevEntryTargetSchema } from './decision'
import { entryCapacity } from './entry-capacity'
import { compileJevEntry } from './runtime'
import { nativeJevDecisionEvidence, nativeJevMarketInputs, xenonOpeningPortfolioAt } from './native.test-support'
import { makeJevObservation, makeOwnedJevObservation } from './observation'
import { JevPurpose } from './portfolio'
import { candidateJevProtocolV59Document } from './protocol'
import { ShortLiquidityGateMode } from './short-liquidity-gate'
import { TradeAnchoredEntrySide } from './trade-anchored-entry'
import { JevBatchPlanVersion, JevCandidatePlanStatus } from './batch'
import { prepareJevTradingSignalBatch } from './trading-signals'
import { buildV59XenonJevRequestFromEntryInput } from './v59-xenon-candidate-request'
import { V59XenonJevRequestSchema, type V59XenonJevRequest } from './v59-xenon-jev-questions'
import { makeV59Response, v59SessionFixture } from './v59-xenon-cutover.test-support'
import { selectFundedXenonBasket } from './xenon-basket'
import { xenonEntryFixture } from './xenon-entry.test-support'
import {
  compareXenonEntryExecutionShadow,
  evaluateXenonGraceAntiChaseGuard,
  fundXenonEntry,
  v59MarketableTightEntryShadowCandidate,
  v59MarketableTightTradeAnchoredEntryPolicy,
} from './xenon-orders'
import { evaluateXenonPlanWithFullBasket, xenonEntryOrders } from './xenon-signals'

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

test('paired shadow comparator exposes unclamped tight-quote headroom without mutating control', () => {
  const { fundingObservation, signalObservation } = fixtureFunding(true, 1, 1000)
  const longOrder = Result.getOrThrow(xenonEntryOrders(signalObservation)).find((o) => o.side === 'LONG')!
  const symbol = longOrder.symbol
  const quote = fundingObservation.snapshot.latestQuotes[symbol]!
  const tightSnapshot = {
    ...fundingObservation.snapshot,
    latestQuotes: {
      ...fundingObservation.snapshot.latestQuotes,
      [symbol]: { ...quote, bidPrice: 100.18, askPrice: 100.2, bidSize: 200, askSize: 200 },
    },
    trades: fundingObservation.snapshot.trades.map((trade) =>
      trade.symbol === symbol ? { ...trade, price: 100.19 } : trade,
    ),
  }
  const tightObservation = { ...fundingObservation, snapshot: tightSnapshot }
  const first = Result.getOrThrow(
    compareXenonEntryExecutionShadow(tightObservation, longOrder, plentyOfShares, {
      executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
    }),
  )
  const second = Result.getOrThrow(
    compareXenonEntryExecutionShadow(tightObservation, longOrder, plentyOfShares, {
      executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
    }),
  )
  expect(first.comparison.contentHash).toBe(second.comparison.contentHash)
  expect(first.comparison.grantsLiveCapitalAuthority).toBe(false)
  expect(first.comparison.mode).toBe('shadow')
  expect(first.comparison.candidatePolicyHash).toBe(v59MarketableTightEntryShadowCandidate.policyHash)
  expect(first.comparison.controlAdmitted).toBe(true)
  expect(first.comparison.candidateAdmitted).toBe(true)
  // Control clamps 100.19 + 10bp down to pre-Jev ask 100.20; candidate preserves 100.20 + 10bp = 100.30.
  expect(first.comparison.controlClampedToDisplayedQuote).toBe(true)
  expect(first.comparison.candidateClampedToDisplayedQuote).toBe(false)
  expect(first.comparison.controlEntryLimitMicros).toBe('100200000')
  expect(first.comparison.candidateEntryLimitMicros).toBe('100300000')
  expect(first.comparison.diverged).toBe(true)
  expect(BigInt(first.comparison.limitHeadroomGainBpsMicros!)).toBeGreaterThan(9_000_000n)

  // Standalone control fundXenonEntry must match comparison.control byte-for-byte.
  const controlOnly = Result.getOrThrow(
    fundXenonEntry(tightObservation, longOrder, plentyOfShares, {
      executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
    }),
  )
  expect(first.control).toEqual(controlOnly)
  expect(v59MarketableTightTradeAnchoredEntryPolicy.clampTightQuoteToDisplayedTouch).toBe(false)

  // Omitting options defaults to v59_bundle_l1_l2t10_l3_g2 and yields the identical comparison hash.
  const omittedMode = Result.getOrThrow(compareXenonEntryExecutionShadow(tightObservation, longOrder, plentyOfShares))
  expect(omittedMode.comparison).toEqual(first.comparison)

  // Explicitly passing v58_legacy fails closed instead of silently skipping the candidate policy.
  const legacyMode = compareXenonEntryExecutionShadow(tightObservation, longOrder, plentyOfShares, {
    executionParityMode: 'v58_legacy',
  })
  expect(Result.isFailure(legacyMode)).toBe(true)
  if (Result.isFailure(legacyMode)) {
    expect(legacyMode.failure.message).toContain('v59_bundle_l1_l2t10_l3_g2')
  }
})

test('unclamped tight-quote candidate applies grace anti-chase guard to displayed touch reference', () => {
  const { fundingObservation, signalObservation } = fixtureFunding(true, 1, 1000)
  const longOrder = Result.getOrThrow(xenonEntryOrders(signalObservation)).find((o) => o.side === 'LONG')!
  const symbol = longOrder.symbol
  const quote = fundingObservation.snapshot.latestQuotes[symbol]!
  const divergedQuoteSnapshot = {
    ...fundingObservation.snapshot,
    latestQuotes: {
      ...fundingObservation.snapshot.latestQuotes,
      [symbol]: { ...quote, bidPrice: 100.28, askPrice: 100.3, bidSize: 200, askSize: 200 },
    },
    trades: fundingObservation.snapshot.trades.map((trade) =>
      trade.symbol === symbol ? { ...trade, price: 100.2 } : trade,
    ),
  }
  const graceObservation = { ...fundingObservation, snapshot: divergedQuoteSnapshot }
  const graceOrder: XenonPlannedEnterOrder = {
    ...longOrder,
    bracketMicros: planXenonProtectiveBracket({
      symbol,
      side: 'LONG',
      refPriceMicros: 100_000_000n,
      stopBps: longOrder.bracketMicros.stopDistanceBps,
      stopLimitSlippageBps: 20,
      entryLimitSlippageBps: v59MarketableTightTradeAnchoredEntryPolicy.maximumEntryLimitOffsetBps,
    })!,
  }
  // Same snapshot is admitted outside the grace window (proving rejection is specifically grace anti-chase).
  const nonGraceCandidate = Result.getOrThrow(
    fundXenonEntry(graceObservation, graceOrder, plentyOfShares, {
      executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
      minute: 1,
      originatingMinute: 1,
      originatingBarCloseMicros: 100_000_000n,
      tradeAnchoredEntryPolicy: v59MarketableTightTradeAnchoredEntryPolicy,
    }),
  )
  expect(nonGraceCandidate).not.toBeNull()

  // Control anchors anti-chase to the $100.20 trade (+20bp <= 25bp) and admits clamped at $100.30.
  const controlGrace = Result.getOrThrow(
    fundXenonEntry(graceObservation, graceOrder, plentyOfShares, {
      executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
      minute: 2,
      originatingMinute: 1,
      originatingBarCloseMicros: 100_000_000n,
    }),
  )
  expect(controlGrace).not.toBeNull()

  // Candidate prices off the $100.30 displayed ask (+30bp > 25bp) and must fail closed on grace anti-chase.
  const candidateGrace = Result.getOrThrow(
    fundXenonEntry(graceObservation, graceOrder, plentyOfShares, {
      executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
      minute: 2,
      originatingMinute: 1,
      originatingBarCloseMicros: 100_000_000n,
      tradeAnchoredEntryPolicy: v59MarketableTightTradeAnchoredEntryPolicy,
    }),
  )
  expect(candidateGrace).toBeNull()
})

test('v59 LONG falls back to tight fresh quote on stale IEX trade while SHORT and all safety guards fail closed', () => {
  const { fundingObservation, signalObservation, snapshot } = fixtureFunding(true, 1, 1)
  const orders = Result.getOrThrow(xenonEntryOrders(signalObservation))
  const longOrder = orders.find((o) => o.side === 'LONG')!
  const shortOrder = orders.find((o) => o.side === 'SHORT')!
  const observedAtMs = Date.parse(snapshot.manifest.observedAt)
  const stale33s = new Date(observedAtMs - 33_100).toISOString()
  const staleQuote11s = new Date(observedAtMs - 11_000).toISOString()
  const future1s = new Date(observedAtMs + 1_000).toISOString()
  const invertedBeforeStale = new Date(observedAtMs - 34_100).toISOString()
  const freshTrade1s = new Date(observedAtMs - 1_000).toISOString()

  const liquidBars = snapshot.bars.map((bar) => (bar.symbol === shortOrder.symbol ? { ...bar, volume: 5_000 } : bar))
  const withPatch = (
    targetSymbol: string,
    quotePatch: Partial<(typeof snapshot.latestQuotes)[string]>,
    tradePatch: Partial<(typeof snapshot.trades)[number]>,
    barsOverride = liquidBars,
  ) => ({
    ...fundingObservation,
    snapshot: {
      ...snapshot,
      bars: barsOverride,
      latestQuotes: {
        ...snapshot.latestQuotes,
        [targetSymbol]: { ...snapshot.latestQuotes[targetSymbol]!, ...quotePatch },
      },
      trades: snapshot.trades.map((trade) => (trade.symbol === targetSymbol ? { ...trade, ...tradePatch } : trade)),
    },
  })

  // LONG tight fresh quote (1bp <= 5bp, positive displayed size) + stale 33.1s IEX trade recovers.
  const longRecovered = Result.getOrThrow(
    fundXenonEntry(
      withPatch(
        longOrder.symbol,
        { bidPrice: 100.19, askPrice: 100.2, bidSize: 320, askSize: 80 },
        { eventAt: stale33s, ingestedAt: stale33s },
      ),
      longOrder,
      plentyOfShares,
      { executionParityMode: 'v59_bundle_l1_l2t10_l3_g2' },
    ),
  )
  expect(longRecovered).not.toBeNull()
  expect(longRecovered!.tradeAnchoredEntryDecision).toBeUndefined()
  // 100.20 * 1.0010 = 100.3002 -> quantized DOWN to 100.30.
  expect(longRecovered!.exitPlan.levels.schemaVersion).toBe('bayn.jev-strategy-exit-plan.v4')
  if (longRecovered!.exitPlan.levels.schemaVersion === 'bayn.jev-strategy-exit-plan.v4') {
    expect(longRecovered!.exitPlan.levels.maximumEntryPriceMicros).toBe('100300000')
  }

  // SHORT with the same stale 33.1s IEX trade + tight fresh quote MUST stay fail-closed (no stale-trade fallback).
  expect(
    Result.getOrThrow(
      fundXenonEntry(
        withPatch(
          shortOrder.symbol,
          { bidPrice: 100.19, askPrice: 100.2, bidSize: 320, askSize: 320 },
          { eventAt: stale33s, ingestedAt: stale33s },
        ),
        shortOrder,
        plentyOfShares,
        { executionParityMode: 'v59_bundle_l1_l2t10_l3_g2' },
      ),
    ),
  ).toBeNull()

  // LONG fail-closed guards when paired with stale 33.1s trade:
  // (a) wide spread (> 5bp)
  expect(
    Result.getOrThrow(
      fundXenonEntry(
        withPatch(
          longOrder.symbol,
          { bidPrice: 100.1, askPrice: 100.2, bidSize: 320, askSize: 80 },
          { eventAt: stale33s, ingestedAt: stale33s },
        ),
        longOrder,
        plentyOfShares,
        { executionParityMode: 'v59_bundle_l1_l2t10_l3_g2' },
      ),
    ),
  ).toBeNull()
  // (b) stale quote (> 10s)
  expect(
    Result.getOrThrow(
      fundXenonEntry(
        withPatch(
          longOrder.symbol,
          { bidPrice: 100.19, askPrice: 100.2, bidSize: 320, askSize: 80, eventAt: staleQuote11s },
          { eventAt: stale33s, ingestedAt: stale33s },
        ),
        longOrder,
        plentyOfShares,
        { executionParityMode: 'v59_bundle_l1_l2t10_l3_g2' },
      ),
    ),
  ).toBeNull()
  // (c) zero displayed size (bidSize === 0 or askSize === 0)
  for (const zeroSize of [{ bidSize: 0 }, { askSize: 0 }]) {
    expect(
      Result.getOrThrow(
        fundXenonEntry(
          withPatch(
            longOrder.symbol,
            { bidPrice: 100.19, askPrice: 100.2, bidSize: 320, askSize: 80, ...zeroSize },
            { eventAt: stale33s, ingestedAt: stale33s },
          ),
          longOrder,
          plentyOfShares,
          { executionParityMode: 'v59_bundle_l1_l2t10_l3_g2' },
        ),
      ),
    ).toBeNull()
  }
  // (d) hair-trigger stop (< 15bp from executable ask)
  const tightStopLongOrder: XenonPlannedEnterOrder = {
    ...longOrder,
    bracketMicros: planXenonProtectiveBracket({
      symbol: longOrder.symbol,
      side: 'LONG',
      refPriceMicros: 100_200_000n,
      stopBps: 150,
      stopLimitSlippageBps: 20,
      entryLimitSlippageBps: 10,
    })!,
  }
  const hairAsk = Number((Number(tightStopLongOrder.bracketMicros.stopPriceMicros) / 1_000_000 + 0.1).toFixed(2))
  expect(
    Result.getOrThrow(
      fundXenonEntry(
        withPatch(
          longOrder.symbol,
          { bidPrice: Number((hairAsk - 0.02).toFixed(2)), askPrice: hairAsk, bidSize: 320, askSize: 80 },
          { eventAt: stale33s, ingestedAt: stale33s },
        ),
        tightStopLongOrder,
        plentyOfShares,
        { executionParityMode: 'v59_bundle_l1_l2t10_l3_g2' },
      ),
    ),
  ).toBeNull()
  // (e) grace anti-chase (> 25bp from originating bar close)
  const graceOrder: XenonPlannedEnterOrder = {
    ...longOrder,
    bracketMicros: planXenonProtectiveBracket({
      symbol: longOrder.symbol,
      side: 'LONG',
      refPriceMicros: 99_900_000n,
      stopBps: longOrder.bracketMicros.stopDistanceBps,
      stopLimitSlippageBps: 20,
      entryLimitSlippageBps: 10,
    })!,
  }
  expect(
    Result.getOrThrow(
      fundXenonEntry(
        withPatch(
          longOrder.symbol,
          { bidPrice: 100.19, askPrice: 100.2, bidSize: 320, askSize: 80 },
          { eventAt: stale33s, ingestedAt: stale33s },
        ),
        graceOrder,
        plentyOfShares,
        {
          executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
          minute: 2,
          originatingMinute: 1,
          originatingBarCloseMicros: 99_900_000n,
        },
      ),
    ),
  ).toBeNull()
  // (f) future trade timestamp, (g) inverted trade provenance, (h) fresh drifted trade (> 25bp)
  for (const badTrade of [
    { eventAt: future1s, ingestedAt: future1s },
    { eventAt: stale33s, ingestedAt: invertedBeforeStale },
    { eventAt: freshTrade1s, ingestedAt: freshTrade1s, price: 101.0 },
  ]) {
    expect(
      Result.getOrThrow(
        fundXenonEntry(
          withPatch(longOrder.symbol, { bidPrice: 100.19, askPrice: 100.2, bidSize: 320, askSize: 80 }, badTrade),
          longOrder,
          plentyOfShares,
          { executionParityMode: 'v59_bundle_l1_l2t10_l3_g2' },
        ),
      ),
    ).toBeNull()
  }
})

test('selectFundedXenonBasket admits paid VETO_ONLY LONG candidate with co-held peers, tight fresh quote, and stale 33.1s IEX trade', () => {
  const minute = 180
  const { calendar, sessionDate } = streamingFixtureRequest()
  const openMs = Date.parse(regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!.openAt)
  const observedAt = new Date(openMs + (minute + 1) * 60_000 + 1_000).toISOString()
  const stale33s = new Date(Date.parse(observedAt) - 33_100).toISOString()

  const buildP2Obs = (
    targetSymbol: string | undefined,
    filledSymbols: readonly string[],
    quotePatch: Partial<{ bidPrice: number; askPrice: number; bidSize: number; askSize: number }> = {},
  ) => {
    const portfolio = xenonOpeningPortfolioAt(observedAt, {
      filledSymbol: filledSymbols[0],
      filledSide: 'LONG',
    })
    const accountId = portfolio.brokerState.account.accountId
    const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, candidateJevProtocolV59Document)
    const perSymbol = <T>(get: (symbol: string) => T) =>
      Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
    const raw = makeIntradayMomentumTestSnapshot(
      protocol,
      query,
      perSymbol(() => 0.002),
      100,
      perSymbol(() => 1_000),
    )
    const { snapshot } = streamingFixtureFromRaw(
      {
        ...raw,
        bars: raw.bars.map((bar) => ({
          ...bar,
          close: Date.parse(bar.eventAt) === openMs + 150 * 60_000 ? 100 : 100.2,
          volume: 5_000,
        })),
        quotes: raw.quotes.map((quote) =>
          quote.symbol === targetSymbol
            ? { ...quote, bidPrice: 100.19, askPrice: 100.2, bidSize: 320, askSize: 80, ...quotePatch }
            : quote,
        ),
        trades: raw.trades.map((trade) =>
          trade.symbol === targetSymbol ? { ...trade, eventAt: stale33s, ingestedAt: stale33s } : trade,
        ),
      },
      query,
    )
    const { xenonHistory, equityShortEligibility } = v59SessionFixture(
      query.candidateSymbols,
      accountId,
      observedAt,
      openMs,
      false,
      false,
    )
    const obs = Result.getOrThrow(
      makeJevObservation({
        cycleId: 'a'.repeat(64),
        authorityGenerationHash: 'b'.repeat(64),
        portfolio,
        protocol,
        snapshot,
        xenonHistory,
        equityShortEligibility,
        ...(filledSymbols.length === 0 ? {} : { xenonFilledSymbols: [...filledSymbols] }),
      }),
    )
    const owned = Result.getOrThrow(makeOwnedJevObservation({ ...obs.payload, snapshot }))
    return { owned, portfolio, protocol }
  }

  const base = buildP2Obs(undefined, [])
  const basePlan = Result.getOrThrow(evaluateXenonPlanWithFullBasket(base.owned.verified, { graceMinutes: 2 }))
  const longs = basePlan.featureContexts.filter((ctx) => ctx.order.side === 'LONG').map((ctx) => ctx.order.symbol)
  expect(longs.length).toBeGreaterThanOrEqual(2)
  const coHeld = longs[0]!
  const target = longs[1]!

  const expiresAt = new Date(Date.parse(observedAt) + base.protocol.inferenceValidityMs).toISOString()
  const tightScenario = buildP2Obs(target, [coHeld])
  const tightPlan = Result.getOrThrow(
    evaluateXenonPlanWithFullBasket(tightScenario.owned.verified, { graceMinutes: 2 }),
  )
  const batch = Result.getOrThrow(prepareJevTradingSignalBatch(tightScenario.owned, expiresAt, JevBatchPlanVersion.V8))
  const reqCandidate = batch.plan.candidates.find(
    (candidate) => candidate.status === JevCandidatePlanStatus.Requested && candidate.symbol === target,
  )
  expect(reqCandidate).toBeDefined()
  if (reqCandidate?.status !== JevCandidatePlanStatus.Requested) throw new Error('Expected requested target candidate')
  const request: V59XenonJevRequest = Schema.decodeUnknownSync(V59XenonJevRequestSchema)(
    Result.getOrThrow(buildV59XenonJevRequestFromEntryInput(reqCandidate.request.request)).jevRequest,
  )
  const rawResponse = makeV59Response(request)
  const lookup = (symbol: string) => (symbol === target ? { request, rawResponse } : undefined)

  // Tight fresh quote (<= 5bp) with stale 33.1s IEX trade admits the paid VETO_ONLY LONG candidate.
  const tightCapacity = entryCapacity({ protocol: tightScenario.protocol, portfolio: tightScenario.portfolio })!
  const admitted = Result.getOrThrow(
    selectFundedXenonBasket(
      { ...tightScenario.owned.verified, xenonFilledSymbols: [coHeld] },
      tightCapacity,
      tightPlan,
      lookup,
    ),
  )
  expect(admitted.selected).toHaveLength(1)
  expect(admitted.selected[0]?.symbol).toBe(target)
  expect(admitted.entryPlanRejections[target]).toBeUndefined()

  // Wide quote (> 5bp) with the same stale 33.1s IEX trade and paid answer still fails closed with NO_FUNDED_CANDIDATES.
  const wideScenario = buildP2Obs(target, [coHeld], { bidPrice: 100.1, askPrice: 100.2 })
  const widePlan = Result.getOrThrow(evaluateXenonPlanWithFullBasket(wideScenario.owned.verified, { graceMinutes: 2 }))
  const wideCapacity = entryCapacity({ protocol: wideScenario.protocol, portfolio: wideScenario.portfolio })!
  const rejected = Result.getOrThrow(
    selectFundedXenonBasket(
      { ...wideScenario.owned.verified, xenonFilledSymbols: [coHeld] },
      wideCapacity,
      widePlan,
      lookup,
    ),
  )
  expect(rejected.selected).toEqual([])
  expect(rejected.entryPlanRejections[target]).toBe('NO_FUNDED_CANDIDATES')
})
