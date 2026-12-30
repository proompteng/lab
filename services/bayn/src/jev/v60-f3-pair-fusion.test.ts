import { describe, expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import { RiskOutcome } from '../execution/contracts'
import { defaultBaynFeatureFlags, type BaynFeatureFlags } from '../feature-flags'
import { canonicalHashV1Result } from '../hash'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { regularEquitySessions } from '../market-hours'
import { quantityScale } from '../quantity'
import { decodeExecutionDecisionDocument } from '../shadow-decision-contract'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import type { XenonPlannedEnterOrder } from '../strategy/xenon-intraday-core/signals'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { decideJevEntry, JevEntryTargetSchema } from './decision'
import { entryCapacity } from './entry-capacity'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from './native.test-support'
import { makeJevObservation, ownJevObservation } from './observation'
import { decodeJevPortfolio, JevPurpose } from './portfolio'
import { candidateJevProtocolV59Document, candidateJevProtocolV60Document } from './protocol'
import { compileJevEntry, jevPricingQuery } from './runtime'
import { v59SessionFixture } from './v59-xenon-cutover.test-support'
import { selectFundedXenonBasket } from './xenon-basket'
import { conservativeXenonEntryEconomics } from './xenon-economics'
import {
  buildAndDecodeExecutionDoc,
  buildBatchResultForFixture,
  normalizedXenonHoldings,
  OBSERVED_TRIPLE_RISK_FLAGS,
  PAPER_ACCOUNT_BP_MICROS,
  PAPER_ACCOUNT_EQUITY_MICROS,
  TRIPLE_RISK_FLAGS,
  type HeldPositionSpec,
} from './xenon-risk.test-support'
import { evaluateXenonPlanWithFullBasket } from './xenon-signals'
import { effectiveXenonHoldMinutes } from '../strategy/xenon-intraday-core/policy'
import { reconciledStateHash } from '../reconciliation/broker-model'

const absBigInt = (value: bigint): bigint => (value < 0n ? -value : value)

interface FusionFixtureOptions {
  readonly minute?: number
  readonly protocolDocument?: typeof candidateJevProtocolV60Document | typeof candidateJevProtocolV59Document
  readonly equityMicros?: string
  readonly buyingPowerMicros?: string
  readonly cashMicros?: string
  readonly prices?: Readonly<Record<string, number>>
  readonly bar0Closes?: Readonly<Record<string, number>>
  readonly defaultPrice?: number
  readonly postOpenClose?: number
  readonly barVolume?: number
  readonly barVolumeOverrides?: Readonly<Record<string, number>>
  readonly quoteOverrides?: Readonly<
    Record<
      string,
      {
        readonly bidPrice?: number
        readonly askPrice?: number
        readonly bidSize?: number
        readonly askSize?: number
        readonly halfSpreadUsd?: number
      }
    >
  >
  readonly easyToBorrow?: Readonly<Record<string, boolean>>
  readonly defaultEasyToBorrow?: boolean
  readonly heldPositions?: readonly HeldPositionSpec[]
  readonly xenonFilledSymbols?: readonly string[]
}

const makeFusionFixture = (options: FusionFixtureOptions = {}) => {
  const minute = options.minute ?? 1
  const document = options.protocolDocument ?? candidateJevProtocolV60Document
  const { calendar, sessionDate } = streamingFixtureRequest()
  const session = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!
  const openMs = Date.parse(session.openAt)
  const totalMinutes = (Date.parse(session.closeAt) - openMs) / 60_000
  const observedAt = new Date(openMs + (minute + 1) * 60_000 + 1_000).toISOString()
  const basePortfolio = xenonOpeningPortfolioAt(observedAt)
  const accountId = basePortfolio.brokerState.account.accountId
  const equityMicros = options.equityMicros ?? PAPER_ACCOUNT_EQUITY_MICROS
  const cashMicros = options.cashMicros ?? equityMicros
  const buyingPowerMicros = options.buyingPowerMicros ?? PAPER_ACCOUNT_BP_MICROS
  const defaultPrice = options.defaultPrice ?? 100
  const defaultEasyToBorrow = options.defaultEasyToBorrow ?? true
  const holdings = normalizedXenonHoldings(options.heldPositions ?? [], accountId, observedAt)

  const brokerStateBase = {
    ...basePortfolio.brokerState,
    account: {
      ...basePortfolio.brokerState.account,
      equityMicros,
      cashMicros,
      buyingPowerMicros,
      observedAt,
    },
    positions: holdings.positions,
    positionsObservedAt: observedAt,
    orders: holdings.orders,
    ordersObservedAt: observedAt,
    unknownOrderCount: 0,
  }
  const stateHash = Result.getOrThrow(reconciledStateHash(brokerStateBase))
  const brokerState = {
    ...brokerStateBase,
    reconciliation: {
      ...brokerStateBase.reconciliation,
      expectedHash: stateHash,
      observedHash: stateHash,
      reconciledAt: observedAt,
    },
  }
  const portfolio = Result.getOrThrow(
    decodeJevPortfolio({ purpose: JevPurpose.Entry, brokerState, concurrentDisjointPositions: true }),
  )
  const { protocol, query } = nativeJevMarketInputs(JevPurpose.Entry, observedAt, document)
  const perSymbol = <T>(get: (symbol: string) => T) =>
    Object.fromEntries(query.candidateSymbols.map((symbol) => [symbol, get(symbol)]))
  const raw = makeIntradayMomentumTestSnapshot(
    protocol,
    query,
    perSymbol(() => 0),
    defaultPrice,
    perSymbol(() => 10_000),
  )

  const priceFor = (symbol: string) => options.prices?.[symbol] ?? defaultPrice
  const bar0CloseFor = (symbol: string) => {
    if (options.bar0Closes?.[symbol] !== undefined) return options.bar0Closes[symbol]!
    const px = priceFor(symbol)
    const idx = query.candidateSymbols.indexOf(symbol)
    const rel = (idx - 8) * 0.0005
    return Number((px * (1 + rel)).toFixed(4))
  }
  const quoteFor = (symbol: string) => {
    const px = options.postOpenClose ?? priceFor(symbol)
    const ov = options.quoteOverrides?.[symbol]
    const hs = ov?.halfSpreadUsd ?? 0.01
    return {
      bidPrice: ov?.bidPrice ?? Number((px - hs).toFixed(2)),
      askPrice: ov?.askPrice ?? Number((px + hs).toFixed(2)),
      bidSize: ov?.bidSize ?? 5_000,
      askSize: ov?.askSize ?? 5_000,
    }
  }

  const rawBars = raw.bars.map((bar) => {
    const barMinute = Math.round((Date.parse(bar.eventAt) - openMs) / 60_000)
    const openPx = priceFor(bar.symbol)
    const close = barMinute === 0 ? bar0CloseFor(bar.symbol) : (options.postOpenClose ?? openPx)
    const high = Math.max(openPx, close) + 0.05
    const low = Math.min(openPx, close) - 0.05
    return {
      ...bar,
      open: openPx,
      close,
      high,
      low,
      vwap: Number(((high + low) / 2).toFixed(4)),
      volume: options.barVolumeOverrides?.[bar.symbol] ?? options.barVolume ?? 50_000,
    }
  })
  const rawQuotes = raw.quotes.map((quote) => ({ ...quote, ...quoteFor(quote.symbol) }))
  const rawTrades = raw.trades.map((trade) => ({
    ...trade,
    price: Number((options.postOpenClose ?? priceFor(trade.symbol)).toFixed(2)),
  }))
  const { snapshot } = streamingFixtureFromRaw({ ...raw, bars: rawBars, quotes: rawQuotes, trades: rawTrades }, query)

  const baseSession = v59SessionFixture(
    query.candidateSymbols,
    accountId,
    observedAt,
    openMs,
    defaultEasyToBorrow,
    false,
  )
  const xenonHistory = baseSession.xenonHistory.map((day, i) => ({
    ...day,
    symbols: perSymbol((symbol) => {
      const basePx = priceFor(symbol)
      return {
        close: basePx,
        volume: 100_000,
        rangeBps: 180,
        ...(i === 9
          ? {
              closingBars: Array.from(
                { length: 30 },
                (_, j) => [30 - j, basePx, basePx * 1.01, basePx * 0.99, basePx, 1000] as const,
              ),
            }
          : {}),
      }
    }),
  }))
  const equityShortEligibility = perSymbol((symbol) => ({
    ...baseSession.equityShortEligibility[symbol]!,
    easyToBorrow: options.easyToBorrow?.[symbol] ?? defaultEasyToBorrow,
  }))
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
      ...(options.xenonFilledSymbols === undefined || options.xenonFilledSymbols.length === 0
        ? {}
        : { xenonFilledSymbols: [...options.xenonFilledSymbols] }),
    }),
  )
  const owned = Result.getOrThrow(ownJevObservation(observation.payload))

  const makePricingSnapshot = (symbols: readonly string[], pricingAt: string) => {
    const pricingQuery = Result.getOrThrow(
      jevPricingQuery(draft, protocol, calendar, pricingAt, symbols, IntradaySnapshotPurpose.EntryPricing),
    )
    const endMs = Date.parse(pricingQuery.rangeEndAt)
    const quotes = symbols.map((symbol) => {
      const q = snapshot.latestQuotes[symbol]!
      const eventAt = new Date(endMs).toISOString()
      return { ...q, eventAt, ingestedAt: eventAt }
    })
    const trades = symbols.flatMap((symbol) => {
      const t = snapshot.trades.find((entry) => entry.symbol === symbol)!
      const px = Number((options.postOpenClose ?? priceFor(symbol)).toFixed(2))
      const print = (offset: number, relativeMs: number) => {
        const eventAt = new Date(endMs + relativeMs).toISOString()
        return { ...t, sourceOffset: String(offset), eventAt, ingestedAt: eventAt, price: px }
      }
      return [print(1, -2_000), print(2, 100)]
    })
    return streamingFixtureFromRaw({ bars: [], quotes, trades }, pricingQuery).snapshot
  }

  return {
    snapshot,
    observation,
    owned,
    portfolio,
    protocol,
    draft,
    observedAt,
    openMs,
    totalMinutes,
    calendar,
    sessionDate,
    protectionGroups: holdings.protectionGroups,
    makePricingSnapshot,
  }
}

const makeHeld = (
  order: XenonPlannedEnterOrder,
  shares: bigint,
  avgEntryPriceMicros: bigint,
  marketPriceMicros = avgEntryPriceMicros,
): HeldPositionSpec => ({
  symbol: order.symbol,
  quantityAtoms: ((order.side === 'SHORT' ? -shares : shares) * quantityScale).toString(),
  averageEntryPriceMicros: avgEntryPriceMicros.toString(),
  marketPriceMicros: marketPriceMicros.toString(),
  stopPriceMicros: order.bracketMicros.stopPriceMicros.toString(),
  stopLimitPriceMicros: order.bracketMicros.stopLimitPriceMicros.toString(),
  profitLimitPriceMicros: (order.side === 'SHORT'
    ? (avgEntryPriceMicros * 85n) / 100n
    : (avgEntryPriceMicros * 115n) / 100n
  ).toString(),
})

const plannedEnterOrders = (fixture: ReturnType<typeof makeFusionFixture>, featureFlags: BaynFeatureFlags) =>
  Result.getOrThrow(
    evaluateXenonPlanWithFullBasket(fixture.owned.verified, { graceMinutes: 2, featureFlags }),
  ).fullOriginatingOrders.filter((o): o is XenonPlannedEnterOrder => o.action === 'ENTER')

const compileAndApprove = async (fixture: ReturnType<typeof makeFusionFixture>, featureFlags: BaynFeatureFlags) => {
  const batch = await buildBatchResultForFixture(fixture, featureFlags)
  const target = Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags }))
  if (target.selectedSymbols.length === 0) return { batch, target, compiled: undefined, doc: undefined }
  const symbol = target.selectedSymbols[0]!
  const pricing = fixture.makePricingSnapshot([symbol], new Date(Date.parse(batch.decidedAt) + 10).toISOString())
  const compiled = Result.getOrThrow(compileJevEntry(target, fixture.snapshot, pricing, { featureFlags }))
  const doc = await buildAndDecodeExecutionDoc(fixture, compiled)
  expect(doc.dispatchable).toBe(true)
  expect(doc.deltaRisk.map((r) => r.evaluation.decision.outcome)).toEqual([RiskOutcome.Approved])
  const intent = doc.targetPlan.intentTargets[0]!
  const shares = BigInt(intent.quantityAtoms) / quantityScale
  const plan = target.exitPolicy.plans[symbol]!
  const isShort = 'minimumEntryPriceMicros' in plan.levels
  const quote = pricing.latestQuotes[symbol]!
  const touchMicros = BigInt(Math.round((isShort ? quote.bidPrice : quote.askPrice) * 1_000_000))
  const entryLimitMicros = BigInt(isShort ? plan.levels.minimumEntryPriceMicros : plan.levels.maximumEntryPriceMicros)
  return {
    batch,
    target,
    compiled,
    doc,
    symbol,
    side: (isShort ? 'SHORT' : 'LONG') as 'LONG' | 'SHORT',
    shares,
    touchMicros,
    touchNotionalMicros: shares * touchMicros,
    entryLimitMicros,
    plan,
  }
}

describe('V60 F3_W1A pair fusion integration at final compiled quantities', () => {
  test('observed 3x F3_W1A executes 1 matched pair (2 Jev calls) under mega-cap vol and COHR displayed bid caps with #17883 hold bound and unified sell-fee economics', async () => {
    // 1. Mega-cap SHORT constrained by prior-1m volume = 800 shares -> 25% = 200 shares.
    const base = makeFusionFixture({ minute: 1 })
    const planned = plannedEnterOrders(base, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(planned).toHaveLength(2)
    const legL = planned.find((o) => o.tag === 'F3_W1A_L')!
    const legS = planned.find((o) => o.tag === 'F3_W1A_S')!

    const megaFixture = makeFusionFixture({
      minute: 1,
      barVolumeOverrides: { [legS.symbol]: 800 },
    })
    const megaLeg1 = await compileAndApprove(megaFixture, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(megaLeg1.batch.calledSymbols.toSorted()).toEqual([legL.symbol, legS.symbol].toSorted())
    expect(megaLeg1.shares).toBe(199n)
    const megaSource = megaLeg1.plan!.levels.source
    expect('tag' in megaSource).toBe(true)
    const expectedHold = effectiveXenonHoldMinutes({
      tag: 'tag' in megaSource ? megaSource.tag : '',
      effectiveMinute: 1,
      totalMinutes: megaFixture.totalMinutes,
    })
    expect(megaLeg1.plan!.levels.maximumHoldingMinutes).toBe(expectedHold)

    const heldMega1 = megaLeg1.symbol === legL.symbol ? legL : legS
    const megaLeg2Fixture = makeFusionFixture({
      minute: 2,
      barVolumeOverrides: { [legS.symbol]: 800 },
      heldPositions: [makeHeld(heldMega1, megaLeg1.shares!, megaLeg1.touchMicros!)],
      xenonFilledSymbols: [megaLeg1.symbol!],
    })
    const megaLeg2 = await compileAndApprove(megaLeg2Fixture, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(megaLeg2.batch.calledSymbols).toEqual([megaLeg1.symbol === legL.symbol ? legS.symbol : legL.symbol])
    expect(megaLeg2.shares).toBe(199n)
    expect(absBigInt(megaLeg1.touchNotionalMicros! - megaLeg2.touchNotionalMicros!)).toBeLessThanOrEqual(
      megaLeg1.touchMicros! > megaLeg2.touchMicros! ? megaLeg1.touchMicros! : megaLeg2.touchMicros!,
    )

    // Verify unified conservativeXenonEntryEconomics matches compiled SHORT exit plan (fees at collateral).
    const shortRes = megaLeg1.side === 'SHORT' ? megaLeg1 : megaLeg2
    const shortEcon = Result.getOrThrow(
      conservativeXenonEntryEconomics({
        protocol: megaFixture.protocol,
        symbol: shortRes.symbol!,
        side: 'SHORT',
        feeAt: megaFixture.snapshot.manifest.rangeEndAt,
        entryPriceMicros: shortRes.entryLimitMicros!,
        exposurePriceMicros: shortRes.touchMicros!,
        stopLimitPriceMicros: BigInt(shortRes.plan!.levels.stopLimitPriceMicros),
        shares: shortRes.shares!,
      }),
    )
    if ('collateralMicros' in shortRes.plan! && shortEcon.side === 'SHORT') {
      expect(BigInt(shortRes.plan.collateralMicros)).toBe(shortEcon.collateralMicros)
      expect(BigInt(shortRes.plan.saleNetProceedsMicros)).toBe(shortEcon.saleNetProceedsMicros)
      expect(BigInt(shortRes.plan.estimatedStopPnlMicros)).toBe(-shortEcon.conservativeStopLossMicros)
    } else {
      throw new Error('Expected SHORT funded exit plan')
    }

    // 2. Non-mega-cap COHR SHORT constrained by displayed bidSize = 200 shares under observed 3x.
    const cohrFixture = makeFusionFixture({
      minute: 1,
      bar0Closes: { COHR: 98.0, [legL.symbol]: 102.0 },
      quoteOverrides: { COHR: { bidSize: 200, askSize: 5_000, halfSpreadUsd: 0.01 } },
    })
    const cohrPlanned = plannedEnterOrders(cohrFixture, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(cohrPlanned.map((o) => `${o.tag}:${o.symbol}`).toSorted()).toEqual(
      [`F3_W1A_L:${legL.symbol}`, 'F3_W1A_S:COHR'].toSorted(),
    )
    const cohrLeg1 = await compileAndApprove(cohrFixture, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(cohrLeg1.batch.calledSymbols.toSorted()).toEqual([legL.symbol, 'COHR'].toSorted())
    expect(cohrLeg1.shares).toBe(199n)
    const cohrLeg1Order = cohrPlanned.find((o) => o.symbol === cohrLeg1.symbol)!
    const cohrLeg2Fixture = makeFusionFixture({
      minute: 2,
      bar0Closes: { COHR: 98.0, [legL.symbol]: 102.0 },
      quoteOverrides: { COHR: { bidSize: 200, askSize: 5_000, halfSpreadUsd: 0.01 } },
      heldPositions: [makeHeld(cohrLeg1Order, cohrLeg1.shares!, cohrLeg1.touchMicros!)],
      xenonFilledSymbols: [cohrLeg1.symbol!],
    })
    const cohrLeg2 = await compileAndApprove(cohrLeg2Fixture, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(cohrLeg2.shares).toBe(199n)
    expect(absBigInt(cohrLeg1.touchNotionalMicros! - cohrLeg2.touchNotionalMicros!)).toBeLessThanOrEqual(
      cohrLeg1.touchMicros! > cohrLeg2.touchMicros! ? cohrLeg1.touchMicros! : cohrLeg2.touchMicros!,
    )
  })

  test('enforces observed pending-leg coverage, grace cutoff, mark-refreshed partial fill, and fails closed on subminimum/gray fills', async () => {
    const base = makeFusionFixture({ minute: 1 })
    const planned = plannedEnterOrders(base, OBSERVED_TRIPLE_RISK_FLAGS)
    const legL = planned.find((o) => o.tag === 'F3_W1A_L')!
    const legS = planned.find((o) => o.tag === 'F3_W1A_S')!

    // m=2 with 0 fills: maxF3PendingLegs = 2, funds and compiles Leg 1.
    const m2Empty = await compileAndApprove(makeFusionFixture({ minute: 2 }), OBSERVED_TRIPLE_RISK_FLAGS)
    expect(m2Empty.shares).toBeGreaterThan(550n)

    // m=3 with 0 fills: maxF3PendingLegs = 1, fails closed (zero orphan).
    const m3Empty = await compileAndApprove(makeFusionFixture({ minute: 3 }), OBSERVED_TRIPLE_RISK_FLAGS)
    expect(m3Empty.target.selectedSymbols).toEqual([])

    // m=3 with 1 partial fill (200 sh @ $100 marked up to $105 = $21k real exposure): completes SHORT at 210 sh.
    const m3Partial = await compileAndApprove(
      makeFusionFixture({
        minute: 3,
        heldPositions: [makeHeld(legL, 200n, 100_000_000n, 105_000_000n)],
        xenonFilledSymbols: [legL.symbol],
      }),
      OBSERVED_TRIPLE_RISK_FLAGS,
    )
    expect(m3Partial.symbol).toBe(legS.symbol)
    expect(m3Partial.side).toBe('SHORT')
    expect(m3Partial.shares).toBe(210n)
    expect(absBigInt(m3Partial.touchNotionalMicros! - 21_000_000_000n)).toBeLessThanOrEqual(m3Partial.touchMicros!)

    // Adverse: subminimum partial fill (15 sh = $1,500 < $3,000) fails closed without inflating partner.
    const subMin = await compileAndApprove(
      makeFusionFixture({
        minute: 3,
        heldPositions: [makeHeld(legL, 15n, 100_000_000n)],
        xenonFilledSymbols: [legL.symbol],
      }),
      OBSERVED_TRIPLE_RISK_FLAGS,
    )
    expect(subMin.target.selectedSymbols).toEqual([])

    // Adverse: gray fill (symbol recorded in xenonFilledSymbols with no broker position) fails closed at both
    // observation verification and basket selection.
    expect(() =>
      makeFusionFixture({
        minute: 2,
        heldPositions: [],
        xenonFilledSymbols: [legL.symbol],
      }),
    ).toThrow(/cannot be reproduced/)
    const grayBase = makeFusionFixture({ minute: 2 })
    const grayPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(
        { ...grayBase.owned.verified, xenonFilledSymbols: [legL.symbol] },
        { graceMinutes: 2, featureFlags: OBSERVED_TRIPLE_RISK_FLAGS },
      ),
    )
    const grayCap = entryCapacity(grayBase.owned.verified, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS })!
    const grayBasket = Result.getOrThrow(
      selectFundedXenonBasket(
        { ...grayBase.owned.verified, xenonFilledSymbols: [legL.symbol] },
        grayCap,
        grayPlan,
        () => {
          throw new Error('Must not query Jev verdict on unreconciled gray fill')
        },
        { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS },
      ),
    )
    expect(grayBasket.selected).toEqual([])
  })

  test('preserves exact high-priced SHORT compiled shares when bid > entry and keeps non-F3_W1A paths unconstrained by F3_W1A pairing', async () => {
    const base = makeFusionFixture({ minute: 1 })
    const planned = plannedEnterOrders(base, OBSERVED_TRIPLE_RISK_FLAGS)
    const legL = planned.find((o) => o.tag === 'F3_W1A_L')!
    const legS = planned.find((o) => o.tag === 'F3_W1A_S')!

    // High-priced $900 SHORT vs $100 LONG: held 180 sh LONG ($18k) -> SHORT compiles exact 20 shares (never drops to 19).
    const hpFixture = makeFusionFixture({
      minute: 2,
      prices: { [legS.symbol]: 900, [legL.symbol]: 100 },
      bar0Closes: { [legL.symbol]: 102, [legS.symbol]: 882 },
      quoteOverrides: {
        [legS.symbol]: { bidPrice: 899.95, askPrice: 900.05, bidSize: 5_000, askSize: 5_000 },
        [legL.symbol]: { bidPrice: 99.99, askPrice: 100.01, bidSize: 5_000, askSize: 5_000 },
      },
      heldPositions: [makeHeld(legL, 180n, 100_010_000n)],
      xenonFilledSymbols: [legL.symbol],
    })
    const hpRes = await compileAndApprove(hpFixture, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(hpRes.symbol).toBe(legS.symbol)
    expect(hpRes.shares).toBe(BigInt(hpRes.plan!.maximumQuantityAtoms) / quantityScale)
    expect(hpRes.shares).toBe(20n)

    // Non-F3_W1A (F3_W1B_ETF) with pending F3_W1B_DROP blocks selection; once drop clears, single directional ETF compiles.
    const w1bFixture = makeFusionFixture({ minute: 29, postOpenClose: 101 })
    const w1bPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(w1bFixture.owned.verified, {
        graceMinutes: 2,
        featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
      }),
    )
    const etfOrder = w1bPlan.fullOriginatingOrders.find((o) => o.action === 'ENTER' && o.tag === 'F3_W1B_ETF')
    expect(etfOrder).toBeDefined()
    const w1bCap = entryCapacity(w1bFixture.owned.verified, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS })!
    const blocked = Result.getOrThrow(
      selectFundedXenonBasket(
        w1bFixture.owned.verified,
        w1bCap,
        {
          ...w1bPlan,
          fullOriginatingOrders: [
            { action: 'EXIT', symbol: legL.symbol, tag: 'F3_W1B_DROP' },
            ...w1bPlan.fullOriginatingOrders,
          ],
        },
        () => {
          throw new Error('Must not query Jev verdict while F3_W1B_DROP is pending')
        },
        { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS },
      ),
    )
    expect(blocked.selected).toEqual([])

    const w1bRes = await compileAndApprove(w1bFixture, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(w1bRes.symbol).toBe(etfOrder!.symbol)
    expect(w1bRes.shares).toBeGreaterThan(0n)
  })

  test('verifies cold JSON replay hash integrity, rejects tampered feature flags, and keeps V59 F3_W1A bit-identical', async () => {
    const v60Res = await compileAndApprove(makeFusionFixture({ minute: 1 }), OBSERVED_TRIPLE_RISK_FLAGS)
    expect(v60Res.target.selectedSymbols).toHaveLength(1)
    const serializedTarget = JSON.parse(JSON.stringify(v60Res.target))
    const decodedTarget = Result.getOrThrow(Schema.decodeUnknownResult(JevEntryTargetSchema)(serializedTarget))
    expect(Result.getOrThrow(canonicalHashV1Result(decodedTarget))).toBe(
      Result.getOrThrow(canonicalHashV1Result(v60Res.target)),
    )
    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(JevEntryTargetSchema)({
          ...serializedTarget,
          featureFlags: { xenonTripleRisk: false, xenonObservedRanking: true },
        }),
      ),
    ).toBe(true)
    expect(Result.isSuccess(decodeExecutionDecisionDocument(JSON.parse(JSON.stringify(v60Res.doc))))).toBe(true)

    const v59Fixture = makeFusionFixture({ minute: 1, protocolDocument: candidateJevProtocolV59Document })
    const v59Batch = await buildBatchResultForFixture(v59Fixture)
    const v59Off = Result.getOrThrow(decideJevEntry(v59Batch.evidence, { featureFlags: defaultBaynFeatureFlags }))
    const v59On = Result.getOrThrow(decideJevEntry(v59Batch.evidence, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS }))
    const v59TripleOnly = Result.getOrThrow(decideJevEntry(v59Batch.evidence, { featureFlags: TRIPLE_RISK_FLAGS }))
    const { evidence: _e1, ...offMat } = v59Off
    const { evidence: _e2, ...onMat } = v59On
    const { evidence: _e3, ...tripleMat } = v59TripleOnly
    const offHash = Result.getOrThrow(canonicalHashV1Result(offMat))
    expect(Result.getOrThrow(canonicalHashV1Result(onMat))).toBe(offHash)
    expect(Result.getOrThrow(canonicalHashV1Result(tripleMat))).toBe(offHash)
  })
})
