import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { OrderSide, OrderType, RiskOutcome, TimeInForce } from '../../execution/contracts'
import { deriveExecutionIntentPricing } from '../../execution/intent-pricing'
import { bracketEntryRisk } from '../../execution/mutation-authority/bracket-risk'
import { decideJevEntry } from '../../jev/decision'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from '../../jev/native.test-support'
import { makeJevObservation, ownJevObservation } from '../../jev/observation'
import { decodeJevPortfolio, JevPurpose } from '../../jev/portfolio'
import { candidateJevProtocolV59Document, candidateJevProtocolV60Document } from '../../jev/protocol'
import { v59EquityPolicyHash, v60EquityPolicyHash } from '../../jev/protocol-schema'
import { compileJevEntry, jevPricingQuery } from '../../jev/runtime'
import { v59SessionFixture } from '../../jev/v59-xenon-cutover.test-support'
import { fundXenonEntry, priceXenonEntry, type XenonFundingObservation } from '../../jev/xenon-orders'
import {
  buildAndDecodeExecutionDoc,
  buildBatchResultForFixture,
  makeScaleFixture,
  PAPER_ACCOUNT_BP_MICROS,
  PAPER_ACCOUNT_EQUITY_MICROS,
  TRIPLE_RISK_FLAGS,
} from '../../jev/xenon-risk.test-support'
import { originatingXenonDecisionMinute } from '../../jev/xenon-signals'
import { protectiveStopLimitSlippageBps, v58SafetyTakeProfitBps } from '../../jev/v47-equity-policy'
import { IntradaySnapshotPurpose } from '../../market-data/intraday/model'
import { regularEquitySessions } from '../../market-hours'
import { quantityScale } from '../../quantity'
import { reconciledStateHash } from '../../reconciliation/broker-model'
import {
  decodeExecutionDecisionDocument,
  decodeRegisteredJevExecutionDecisionDocument,
  type ExecutionDecisionDocument,
} from '../../shadow-decision-contract'
import { makeIntradayMomentumTestSnapshot } from '../../strategy/intraday-momentum/test-support'
import {
  planXenonProtectiveBracket,
  usdToMicros,
  type XenonPlannedEnterOrder,
} from '../../strategy/xenon-intraday-core/signals'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../../testing/streaming-market-fixture'

const PINNED_V59_POLICY_HASH = '4434dd22b49c179c597ed344c88618c0d60e03bfb1ae90ed79fb452bcf4e9d89'
const PINNED_V60_POLICY_HASH = '1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab'

const makeCustomPricingSnapshot = (
  fixture: ReturnType<typeof makeScaleFixture>,
  symbols: readonly string[],
  quoteFor: (symbol: string) => {
    readonly bidPrice: number
    readonly askPrice: number
    readonly bidSize?: number
    readonly askSize?: number
    readonly tradePrice?: number
  },
  pricingAt = new Date(Date.parse(fixture.observedAt) + 500).toISOString(),
) => {
  const pricingQuery = Result.getOrThrow(
    jevPricingQuery(
      fixture.draft,
      fixture.protocol,
      fixture.calendar,
      pricingAt,
      symbols,
      IntradaySnapshotPurpose.EntryPricing,
    ),
  )
  const endMs = Date.parse(pricingQuery.rangeEndAt)
  const eventAt = new Date(endMs).toISOString()
  const quotes = symbols.map((symbol) => {
    const base = fixture.snapshot.latestQuotes[symbol]!
    const override = quoteFor(symbol)
    return {
      ...base,
      eventAt,
      ingestedAt: eventAt,
      bidPrice: override.bidPrice,
      askPrice: override.askPrice,
      bidSize: override.bidSize ?? 5_000,
      askSize: override.askSize ?? 5_000,
    }
  })
  const trades = symbols.flatMap((symbol) => {
    const trade = fixture.snapshot.trades.find((entry) => entry.symbol === symbol)!
    const override = quoteFor(symbol)
    const price = override.tradePrice ?? Number(((override.bidPrice + override.askPrice) / 2).toFixed(4))
    const print = (offset: number, relativeMs: number) => {
      const ts = new Date(endMs + relativeMs).toISOString()
      return { ...trade, sourceOffset: String(offset), eventAt: ts, ingestedAt: ts, price }
    }
    return [print(1, -2_000), print(2, 100)]
  })
  return streamingFixtureFromRaw({ bars: [], quotes, trades }, pricingQuery).snapshot
}

const verifyColdReplay = (
  document: ExecutionDecisionDocument,
  protocol: ReturnType<typeof makeScaleFixture>['protocol'],
) => {
  const wire = JSON.parse(JSON.stringify(document)) as unknown
  expect(Result.isSuccess(decodeExecutionDecisionDocument(wire))).toBe(true)
  expect(Result.isSuccess(decodeRegisteredJevExecutionDecisionDocument(wire, protocol))).toBe(true)
}

const planEntryBoundMicros = (document: ExecutionDecisionDocument, symbol: string): bigint => {
  if (document.strategyDecision?.schemaVersion !== 'bayn.jev-entry-target.v7') {
    throw new Error('Expected bayn.jev-entry-target.v7 strategy decision')
  }
  const plan = document.strategyDecision.exitPolicy.plans[symbol]
  if (plan === undefined) throw new Error(`Missing exit plan for ${symbol}`)
  return BigInt(
    'minimumEntryPriceMicros' in plan.levels
      ? plan.levels.minimumEntryPriceMicros
      : plan.levels.maximumEntryPriceMicros,
  )
}

const makeFallbackFixture = (options: {
  readonly protocolDocument: typeof candidateJevProtocolV59Document | typeof candidateJevProtocolV60Document
  readonly minute?: number
  readonly decliningP2?: boolean
  readonly priceUsd?: number
  readonly bidPrice: number
  readonly askPrice: number
  readonly omitTrades?: boolean
}) => {
  const minute = options.minute ?? 180
  const document = options.protocolDocument
  const origin = originatingXenonDecisionMinute(minute, 2, document) ?? minute
  const priceUsd = options.priceUsd ?? 100
  const targetSymbol = 'QQQ'
  const { calendar, sessionDate } = streamingFixtureRequest()
  const open = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!.openAt
  const openMs = Date.parse(open)
  const observedAt = new Date(openMs + (minute + 1) * 60_000 + 1_000).toISOString()
  const basePortfolio = xenonOpeningPortfolioAt(observedAt)
  const accountId = basePortfolio.brokerState.account.accountId
  const brokerStateBase = {
    ...basePortfolio.brokerState,
    account: {
      ...basePortfolio.brokerState.account,
      equityMicros: PAPER_ACCOUNT_EQUITY_MICROS,
      cashMicros: PAPER_ACCOUNT_EQUITY_MICROS,
      buyingPowerMicros: PAPER_ACCOUNT_BP_MICROS,
      observedAt,
    },
    positionsObservedAt: observedAt,
    ordersObservedAt: observedAt,
  }
  const stateHash = Result.getOrThrow(reconciledStateHash(brokerStateBase))
  const portfolio = Result.getOrThrow(
    decodeJevPortfolio({
      ...basePortfolio,
      brokerState: {
        ...brokerStateBase,
        reconciliation: {
          ...brokerStateBase.reconciliation,
          expectedHash: stateHash,
          observedHash: stateHash,
          reconciledAt: observedAt,
        },
      },
    }),
  )
  const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, document)
  const perSymbol = <T>(get: (symbol: string) => T) =>
    Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
  const raw = makeIntradayMomentumTestSnapshot(
    protocol,
    query,
    perSymbol(() => 0.002),
    priceUsd,
    perSymbol(() => 10_000),
  )
  const rawBars = raw.bars.map((bar) => {
    const barMinute = Math.round((Date.parse(bar.eventAt) - openMs) / 60_000)
    const close = options.decliningP2
      ? barMinute <= origin - 30
        ? Number((priceUsd * 1.004).toFixed(4))
        : priceUsd
      : barMinute === origin - 30
        ? Number((priceUsd * 0.998).toFixed(4))
        : priceUsd
    return {
      ...bar,
      open: close,
      close,
      high: Number((close + 0.05).toFixed(4)),
      low: Number((close - 0.05).toFixed(4)),
      vwap: close,
      volume: 500_000,
    }
  })
  const rawQuotes = raw.quotes.map((quote) =>
    quote.symbol !== targetSymbol
      ? { ...quote, bidPrice: priceUsd - 0.02, askPrice: priceUsd + 0.02, bidSize: 5_000, askSize: 5_000 }
      : { ...quote, bidPrice: options.bidPrice, askPrice: options.askPrice, bidSize: 5_000, askSize: 5_000 },
  )
  const rawTrades = options.omitTrades
    ? raw.trades.filter((trade) => trade.symbol !== targetSymbol)
    : raw.trades.map((trade) => (trade.symbol !== targetSymbol ? trade : { ...trade, price: priceUsd }))
  const { snapshot } = streamingFixtureFromRaw({ ...raw, bars: rawBars, quotes: rawQuotes, trades: rawTrades }, query)
  const { xenonHistory, equityShortEligibility } = v59SessionFixture(
    query.candidateSymbols,
    accountId,
    observedAt,
    openMs,
    true,
    true,
  )
  const draft = nativeJevCycleDraft(protocol, calendar, accountId, 'a'.repeat(64))
  const observation = Result.getOrThrow(
    makeJevObservation({
      cycleId: draft.identity.cycleId,
      authorityGenerationHash: 'b'.repeat(64),
      portfolio,
      protocol,
      snapshot,
      xenonHistory,
      equityShortEligibility,
    }),
  )
  const owned = Result.getOrThrow(ownJevObservation(observation.payload))
  return { minute, origin, protocol, snapshot, portfolio, equityShortEligibility, observation, owned }
}

const makeOrder = (input: {
  readonly protocol: ReturnType<typeof makeFallbackFixture>['protocol']
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly refPriceUsd: number
  readonly stopBps: number
}): XenonPlannedEnterOrder => {
  const bracketMicros = planXenonProtectiveBracket({
    symbol: input.symbol,
    side: input.side,
    refPriceMicros: usdToMicros(input.refPriceUsd),
    stopBps: input.stopBps,
    stopLimitSlippageBps: protectiveStopLimitSlippageBps(input.protocol),
    entryLimitSlippageBps: 10,
    safetyTakeProfitBps: v58SafetyTakeProfitBps,
  })!
  return {
    action: 'ENTER',
    symbol: input.symbol,
    side: input.side,
    notionalMicros: 20_000_000_000n,
    notionalUsd: 20_000,
    stopPrice: Number(bracketMicros.stopPriceMicros) / 1_000_000,
    maxHoldMinutes: 149,
    tag: 'P2_MID_ETF',
    bracketMicros,
  }
}

describe('V60 executable entry limit pricing without chasing or double slippage', () => {
  test('clamps tight-quote favorable LONG and SHORT entries to live touch instead of inflating by +10bp', async () => {
    for (const side of ['LONG', 'SHORT'] as const) {
      const short = side === 'SHORT'
      const fixture = makeScaleFixture({
        minute: 180,
        shortAllowed: short,
        decliningP2: short,
        quotePriceUsd: short ? 100.0 : 100.2,
        barVolume: 500_000,
      })
      const batch = await buildBatchResultForFixture(fixture, TRIPLE_RISK_FLAGS)
      const target = Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags: TRIPLE_RISK_FLAGS }))
      const symbol = target.selectedSymbols[0]!
      expect(symbol).toBeDefined()
      const origPlan = target.exitPolicy.plans[symbol]!
      const origBoundMicros = BigInt(
        'minimumEntryPriceMicros' in origPlan.levels
          ? origPlan.levels.minimumEntryPriceMicros
          : origPlan.levels.maximumEntryPriceMicros,
      )
      const favorableBid = 100.08
      const favorableAsk = 100.12
      const pricingSnapshot = makeCustomPricingSnapshot(
        fixture,
        target.selectedSymbols,
        () => ({
          bidPrice: favorableBid,
          askPrice: favorableAsk,
        }),
        new Date(Date.parse(batch.decidedAt) + 10).toISOString(),
      )
      const compiled = Result.getOrThrow(
        compileJevEntry(target, fixture.snapshot, pricingSnapshot, { featureFlags: TRIPLE_RISK_FLAGS }),
      )
      expect(compiled.tradeAnchoredDecisions).toBeUndefined()
      const doc = await buildAndDecodeExecutionDoc(fixture, compiled)
      expect(doc.entryLimitSlippageBps).toBe(0)
      expect(doc.dispatchable).toBe(true)
      const intentIndex = doc.targetPlan.intentTargets.findIndex((entry) => entry.symbol === symbol)
      const risk = doc.deltaRisk[intentIndex]!
      const intent = doc.targetPlan.intentTargets[intentIndex]!
      const expectedTouch = short ? '100080000' : '100120000'
      expect(risk.evaluation.decision.outcome).toBe(RiskOutcome.Approved)
      expect(risk.limitPriceMicros).toBe(expectedTouch)
      if (short) {
        expect(BigInt(risk.limitPriceMicros)).toBeGreaterThan(origBoundMicros)
      } else {
        expect(BigInt(risk.limitPriceMicros)).toBeLessThan(origBoundMicros)
      }
      const oldPricing = Result.getOrThrow(
        deriveExecutionIntentPricing({
          symbol,
          side: short ? OrderSide.Sell : OrderSide.Buy,
          orderType: OrderType.Limit,
          timeInForce: TimeInForce.Day,
          quantityAtoms: BigInt(intent.quantityAtoms),
          referencePriceMicros: BigInt(expectedTouch),
          limitSlippageBps: 10n,
          ...(short ? { minimumSellPriceMicros: origBoundMicros } : { maximumBuyPriceMicros: origBoundMicros }),
        }),
      )
      const protection = risk.protection as Extract<
        typeof risk.protection,
        { readonly _tag: 'Bracket' | 'EquityShortBracket' }
      >
      const newStopRisk = Result.getOrThrow(
        bracketEntryRisk(
          { symbol, quantityAtoms: intent.quantityAtoms, limitPriceMicros: risk.limitPriceMicros },
          protection,
        ),
      )
      const oldStopRisk = Result.getOrThrow(
        bracketEntryRisk(
          {
            symbol,
            quantityAtoms: intent.quantityAtoms,
            limitPriceMicros: oldPricing.expectedExecutionPriceMicros.toString(),
          },
          protection,
        ),
      )
      expect(newStopRisk).toBeLessThan(oldStopRisk)
      if (short) {
        expect(BigInt(risk.notionalLimitMicros)).toBeGreaterThan(oldPricing.notionalLimitMicros)
      } else {
        expect(BigInt(risk.notionalLimitMicros)).toBeLessThan(oldPricing.notionalLimitMicros)
      }
      verifyColdReplay(doc, fixture.protocol)
    }
  })

  test('preserves origination cap/floor on tight-quote flat and adverse moves with zero extra cancellations', async () => {
    for (const side of ['LONG', 'SHORT'] as const) {
      const short = side === 'SHORT'
      const fixture = makeScaleFixture({
        minute: 180,
        shortAllowed: short,
        decliningP2: short,
        quotePriceUsd: short ? 100.0 : 100.2,
        barVolume: 500_000,
      })
      const batch = await buildBatchResultForFixture(fixture, TRIPLE_RISK_FLAGS)
      const target = Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags: TRIPLE_RISK_FLAGS }))
      const symbol = target.selectedSymbols[0]!
      const origPlan = target.exitPolicy.plans[symbol]!
      const origBoundMicros = BigInt(
        'minimumEntryPriceMicros' in origPlan.levels
          ? origPlan.levels.minimumEntryPriceMicros
          : origPlan.levels.maximumEntryPriceMicros,
      )
      const origBoundUsd = Number(origBoundMicros) / 1_000_000
      for (const driftUsd of [0, 0.03] as const) {
        const pricingSnapshot = makeCustomPricingSnapshot(
          fixture,
          target.selectedSymbols,
          () =>
            short
              ? {
                  bidPrice: Number((origBoundUsd - driftUsd).toFixed(2)),
                  askPrice: Number((origBoundUsd - driftUsd + 0.04).toFixed(2)),
                }
              : {
                  bidPrice: Number((origBoundUsd + driftUsd - 0.04).toFixed(2)),
                  askPrice: Number((origBoundUsd + driftUsd).toFixed(2)),
                },
          new Date(Date.parse(batch.decidedAt) + 10).toISOString(),
        )
        const compiled = Result.getOrThrow(
          compileJevEntry(target, fixture.snapshot, pricingSnapshot, { featureFlags: TRIPLE_RISK_FLAGS }),
        )
        const doc = await buildAndDecodeExecutionDoc(fixture, compiled)
        expect(doc.entryLimitSlippageBps).toBe(0)
        const riskIndex = doc.targetPlan.intentTargets.findIndex((entry) => entry.symbol === symbol)
        const risk = doc.deltaRisk[riskIndex]!
        expect(risk.evaluation.decision.outcome).toBe(RiskOutcome.Approved)
        expect(risk.limitPriceMicros).toBe(origBoundMicros.toString())
        verifyColdReplay(doc, fixture.protocol)
      }
    }
  })

  test('avoids double slippage on wide trade-anchored V60 LONG and SHORT entries and bounds by origination plan', async () => {
    for (const side of ['LONG', 'SHORT'] as const) {
      const short = side === 'SHORT'
      const fixture = makeScaleFixture({
        minute: 180,
        shortAllowed: short,
        decliningP2: short,
        quotePriceUsd: short ? 100.0 : 100.2,
        barVolume: 500_000,
      })
      const batch = await buildBatchResultForFixture(fixture, TRIPLE_RISK_FLAGS)
      const target = Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags: TRIPLE_RISK_FLAGS }))
      const symbol = target.selectedSymbols[0]!
      const plan = target.exitPolicy.plans[symbol]!
      const boundMicros = BigInt(
        'minimumEntryPriceMicros' in plan.levels
          ? plan.levels.minimumEntryPriceMicros
          : plan.levels.maximumEntryPriceMicros,
      )
      const pricingSnapshot = makeCustomPricingSnapshot(
        fixture,
        target.selectedSymbols,
        () =>
          short
            ? { bidPrice: 99.7, askPrice: 100.3, tradePrice: 100.0 }
            : { bidPrice: 99.9, askPrice: 100.5, tradePrice: 100.2 },
        new Date(Date.parse(batch.decidedAt) + 10).toISOString(),
      )
      const compiled = Result.getOrThrow(
        compileJevEntry(target, fixture.snapshot, pricingSnapshot, { featureFlags: TRIPLE_RISK_FLAGS }),
      )
      expect(compiled.tradeAnchoredDecisions?.[symbol]).toBeDefined()
      const anchoredMicros = BigInt(compiled.tradeAnchoredDecisions![symbol]!.entryLimitPriceMicros!)
      const doc = await buildAndDecodeExecutionDoc(fixture, compiled)
      expect(doc.entryLimitSlippageBps).toBe(0)
      const riskIndex = doc.targetPlan.intentTargets.findIndex((entry) => entry.symbol === symbol)
      const risk = doc.deltaRisk[riskIndex]!
      const expectedLimit = short
        ? anchoredMicros > boundMicros
          ? anchoredMicros
          : boundMicros
        : anchoredMicros < boundMicros
          ? anchoredMicros
          : boundMicros
      expect(risk.limitPriceMicros).toBe(expectedLimit.toString())
      expect(planEntryBoundMicros(doc, symbol)).toBe(boundMicros)
      verifyColdReplay(doc, fixture.protocol)
    }
  })

  test('normalizes V60 tight-quote no-trade fallback to quantized touch and preserves v59 legacy fallback', () => {
    for (const side of ['LONG', 'SHORT'] as const) {
      const short = side === 'SHORT'
      const v60Fixture = makeFallbackFixture({
        protocolDocument: candidateJevProtocolV60Document,
        decliningP2: short,
        bidPrice: short ? 99.996 : 99.98,
        askPrice: short ? 100.02 : 100.004,
        omitTrades: true,
      })
      const v60Order = makeOrder({
        protocol: v60Fixture.protocol,
        symbol: 'QQQ',
        side,
        refPriceUsd: 100,
        stopBps: 150,
      })
      const lastBar = v60Fixture.snapshot.bars.findLast((bar) => bar.symbol === 'QQQ' && bar.final)!
      const obs: XenonFundingObservation = {
        protocol: v60Fixture.protocol,
        snapshot: v60Fixture.snapshot,
        portfolio: v60Fixture.portfolio,
        equityShortEligibility: v60Fixture.equityShortEligibility,
      }
      const priced = Result.getOrThrow(
        priceXenonEntry({
          protocol: v60Fixture.protocol,
          snapshot: v60Fixture.snapshot,
          symbol: 'QQQ',
          side,
          stopBps: 150,
          lastBar,
          originatingBarCloseMicros: usdToMicros(100),
          minute: v60Fixture.minute,
          originatingMinute: v60Fixture.origin,
        }),
      )
      expect(priced).not.toBeNull()
      const expectedTouch = short ? 99_990_000n : 100_010_000n
      expect(priced!.entry).toBe(expectedTouch)

      const funded = Result.getOrThrow(
        fundXenonEntry(obs, v60Order, () => 1_000n, {
          executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
          minute: v60Fixture.minute,
          originatingMinute: v60Fixture.origin,
          originatingBarCloseMicros: usdToMicros(100),
          featureFlags: TRIPLE_RISK_FLAGS,
          remainingOpenRiskMicros: 5_000_000_000n,
          buyingPowerMicros: BigInt(PAPER_ACCOUNT_BP_MICROS),
        }),
      )
      expect(funded).not.toBeNull()
      const fundedEntry = BigInt(
        'minimumEntryPriceMicros' in funded!.exitPlan.levels
          ? funded!.exitPlan.levels.minimumEntryPriceMicros
          : funded!.exitPlan.levels.maximumEntryPriceMicros,
      )
      expect(fundedEntry).toBe(expectedTouch)

      // Sub-cent thin stop (15bp boundary): quantized touch violates minimumEffectiveStopDistanceBps=15.
      const thinFixture = makeFallbackFixture({
        protocolDocument: candidateJevProtocolV60Document,
        decliningP2: short,
        priceUsd: short ? 99.98 : 100.02,
        bidPrice: short ? 99.996 : 99.98,
        askPrice: short ? 100.02 : 100.004,
        omitTrades: true,
      })
      const thinOrder = makeOrder({
        protocol: thinFixture.protocol,
        symbol: 'QQQ',
        side,
        refPriceUsd: short ? 99.98 : 100.02,
        stopBps: 15,
      })
      expect(
        Result.getOrThrow(
          fundXenonEntry(
            {
              protocol: thinFixture.protocol,
              snapshot: thinFixture.snapshot,
              portfolio: thinFixture.portfolio,
              equityShortEligibility: thinFixture.equityShortEligibility,
            },
            thinOrder,
            () => 1_000n,
            {
              executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
              minute: thinFixture.minute,
              originatingMinute: thinFixture.origin,
              originatingBarCloseMicros: usdToMicros(short ? 99.98 : 100.02),
              featureFlags: TRIPLE_RISK_FLAGS,
              remainingOpenRiskMicros: 5_000_000_000n,
              buyingPowerMicros: BigInt(PAPER_ACCOUNT_BP_MICROS),
            },
          ),
        ),
      ).toBeNull()

      // v59 retains legacy quoteLimit() fallback (+10bp / -10bp).
      const v59Fixture = makeFallbackFixture({
        protocolDocument: candidateJevProtocolV59Document,
        decliningP2: short,
        bidPrice: short ? 99.996 : 99.98,
        askPrice: short ? 100.02 : 100.004,
        omitTrades: true,
      })
      const v59LastBar = v59Fixture.snapshot.bars.findLast((bar) => bar.symbol === 'QQQ' && bar.final)!
      const v59Priced = Result.getOrThrow(
        priceXenonEntry({
          protocol: v59Fixture.protocol,
          snapshot: v59Fixture.snapshot,
          symbol: 'QQQ',
          side,
          stopBps: 150,
          lastBar: v59LastBar,
          originatingBarCloseMicros: usdToMicros(100),
          minute: v59Fixture.minute,
          originatingMinute: v59Fixture.origin,
        }),
      )
      expect(v59Priced).not.toBeNull()
      expect(v59Priced!.entry).toBe(short ? 99_900_000n : 100_100_000n)
    }
  })

  test('preserves v59 entryLimitSlippageBps=10 and pinned v59/v60 policy hashes', async () => {
    expect(v59EquityPolicyHash).toBe(PINNED_V59_POLICY_HASH)
    expect(v60EquityPolicyHash).toBe(PINNED_V60_POLICY_HASH)

    const v59Fixture = makeScaleFixture({
      protocolDocument: candidateJevProtocolV59Document,
      minute: 180,
      quotePriceUsd: 100.2,
      barVolume: 500_000,
    })
    const batch = await buildBatchResultForFixture(v59Fixture)
    const target = Result.getOrThrow(decideJevEntry(batch.evidence))
    const pricingSnapshot = makeCustomPricingSnapshot(
      v59Fixture,
      target.selectedSymbols,
      () => ({
        bidPrice: 100.08,
        askPrice: 100.12,
      }),
      new Date(Date.parse(batch.decidedAt) + 10).toISOString(),
    )
    const compiled = Result.getOrThrow(compileJevEntry(target, v59Fixture.snapshot, pricingSnapshot))
    const doc = await buildAndDecodeExecutionDoc(v59Fixture, compiled)
    expect(doc.entryLimitSlippageBps).toBe(10)
    expect(BigInt(doc.targetPlan.intentTargets[0]!.quantityAtoms)).toBeGreaterThanOrEqual(quantityScale)
    verifyColdReplay(doc, v59Fixture.protocol)
  })
})
