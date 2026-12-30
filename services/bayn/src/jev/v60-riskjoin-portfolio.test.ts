import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { OrderSide, OrderStatus, OrderType, RiskOutcome, type Order } from '../execution/contracts'
import { defaultBaynFeatureFlags, type BaynFeatureFlags } from '../feature-flags'
import { canonicalHashV1Result } from '../hash'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { regularEquitySessions } from '../market-hours'
import { quantityScale } from '../quantity'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import type { XenonPlannedEnterOrder } from '../strategy/xenon-intraday-core/signals'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { JevBatchPlanVersion } from './batch'
import { decideJevEntry } from './decision'
import { entryCapacity } from './entry-capacity'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from './native.test-support'
import { makeJevObservation, ownJevObservation } from './observation'
import { decodeJevPortfolio, JevPurpose } from './portfolio'
import { candidateJevProtocolV59Document, candidateJevProtocolV60Document } from './protocol'
import { compileJevEntry, jevObservedP2BasisQuery, jevPricingQuery } from './runtime'
import type { SessionClosedRoundTrip } from './session-reentry-policy'
import { prepareJevTradingSignalBatch, resolveXenonV59LiveSignalOptions, type JevTradingSignalOptions } from './trading-signals'
import { v59SessionFixture } from './v59-xenon-cutover.test-support'
import { selectFundedXenonBasket } from './xenon-basket'
import { conservativeXenonEntryEconomics } from './xenon-economics'
import { requestedCandidateSymbols, xenonTestSession } from './xenon-observed.test-support'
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

const absBigInt = (value: bigint): bigint => (value < 0n ? -value : value)

// Disjoint 5bp pulses at odd steps preserve bar endpoints and ranking.
// With 8 pulses: '++++++++' vs '+++++++-' has correlation 0.75 (>= 0.70 crowded floor);
// '++++++++' vs '+-+-+-+-' and '++--++--' have correlation 0.0 (independent).
const pulseBps = (signs: string, step: number) => {
  const sign = step % 2 === 1 ? signs[Math.floor(step / 2)] : undefined
  return sign === '+' ? 5 : sign === '-' ? -5 : 0
}

interface RiskJoinFixtureOptions {
  readonly minute?: number
  readonly protocolDocument?: typeof candidateJevProtocolV60Document | typeof candidateJevProtocolV59Document
  readonly equityMicros?: string
  readonly cashMicros?: string
  readonly buyingPowerMicros?: string
  readonly shortAllowed?: boolean
  readonly trending?: boolean
  readonly prices?: Readonly<Record<string, number>>
  readonly bar0Closes?: Readonly<Record<string, number>>
  readonly specs?: Readonly<Record<string, { readonly retBps: number; readonly signs?: string }>>
  readonly defaultRetBps?: number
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
  readonly heldPositions?: readonly HeldPositionSpec[]
  readonly mutateOrders?: (orders: readonly Order[]) => readonly Order[]
  readonly xenonFilledSymbols?: readonly string[]
  readonly sessionClosedRoundTrips?: readonly SessionClosedRoundTrip[]
}

const makeRiskJoinFixture = (options: RiskJoinFixtureOptions = {}) => {
  const minute = options.minute ?? 1
  const document = options.protocolDocument ?? candidateJevProtocolV60Document
  const { calendar, sessionDate } = streamingFixtureRequest()
  const session = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!
  const openMs = Date.parse(session.openAt)
  const observedAt = new Date(openMs + (minute + 1) * 60_000 + 1_000).toISOString()
  const basePortfolio = xenonOpeningPortfolioAt(observedAt)
  const accountId = basePortfolio.brokerState.account.accountId
  const equityMicros = options.equityMicros ?? PAPER_ACCOUNT_EQUITY_MICROS
  const cashMicros = options.cashMicros ?? equityMicros
  const buyingPowerMicros = options.buyingPowerMicros ?? PAPER_ACCOUNT_BP_MICROS
  const shortAllowed = options.shortAllowed ?? true
  const trending = options.trending ?? true
  const defaultPrice = options.defaultPrice ?? 100
  const holdings = normalizedXenonHoldings(options.heldPositions ?? [], accountId, observedAt)
  const orders = options.mutateOrders ? options.mutateOrders(holdings.orders) : holdings.orders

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
    orders,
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

  const origin = minute >= 45 ? minute - (minute % 15) : minute >= 29 ? 29 : 1
  const startMin = Math.max(0, origin - 30)
  const priceFor = (symbol: string) => options.prices?.[symbol] ?? defaultPrice
  const endCloseFor = (symbol: string) => {
    const px = priceFor(symbol)
    if (options.specs !== undefined) {
      const retBps = options.specs[symbol]?.retBps ?? options.defaultRetBps ?? 5
      return Number((px * (1 + retBps / 10_000)).toFixed(4))
    }
    return options.postOpenClose ?? px
  }
  const bar0CloseFor = (symbol: string) => {
    if (options.bar0Closes?.[symbol] !== undefined) return options.bar0Closes[symbol]!
    const px = priceFor(symbol)
    const idx = query.candidateSymbols.indexOf(symbol)
    const rel = (idx - 8) * 0.0005
    return Number((px * (1 + rel)).toFixed(4))
  }

  const rawBars = raw.bars.map((bar) => {
    const barMinute = Math.round((Date.parse(bar.eventAt) - openMs) / 60_000)
    const openPx = priceFor(bar.symbol)
    let close: number
    if (options.specs !== undefined) {
      const spec = options.specs[bar.symbol]
      const retBps = spec?.retBps ?? options.defaultRetBps ?? 5
      const step = barMinute - startMin
      if (barMinute <= startMin) {
        close = openPx
      } else if (barMinute >= origin) {
        close = Number((openPx * (1 + retBps / 10_000)).toFixed(4))
      } else {
        const progress = Math.min(1, Math.max(0, step / Math.max(1, origin - startMin)))
        const pulse = spec?.signs ? pulseBps(spec.signs, step) : 0
        close = Number((openPx * (1 + (retBps * progress + pulse) / 10_000)).toFixed(4))
      }
    } else if (barMinute === 0) {
      close = bar0CloseFor(bar.symbol)
    } else {
      close = options.postOpenClose ?? openPx
    }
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
  const rawQuotes = raw.quotes.map((quote) => {
    const px = endCloseFor(quote.symbol)
    const ov = options.quoteOverrides?.[quote.symbol]
    const hs = ov?.halfSpreadUsd ?? 0.01
    return {
      ...quote,
      bidPrice: ov?.bidPrice ?? Number((px - hs).toFixed(2)),
      askPrice: ov?.askPrice ?? Number((px + hs).toFixed(2)),
      bidSize: ov?.bidSize ?? 5_000,
      askSize: ov?.askSize ?? 5_000,
    }
  })
  const rawTrades = raw.trades.map((trade) => ({
    ...trade,
    price: Number(endCloseFor(trade.symbol).toFixed(2)),
  }))
  const { snapshot } = streamingFixtureFromRaw({ ...raw, bars: rawBars, quotes: rawQuotes, trades: rawTrades }, query)

  const baseSession = v59SessionFixture(
    query.candidateSymbols,
    accountId,
    observedAt,
    openMs,
    shortAllowed,
    trending,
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
  const draft = nativeJevCycleDraft(protocol, calendar, accountId, 'a'.repeat(64))
  const observation = Result.getOrThrow(
    makeJevObservation({
      cycleId: draft.identity.cycleId,
      authorityGenerationHash: 'b'.repeat(64),
      portfolio,
      protocol,
      snapshot,
      xenonHistory,
      equityShortEligibility: baseSession.equityShortEligibility,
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
      const px = Number(endCloseFor(symbol).toFixed(2))
      const print = (offset: number, relativeMs: number) => {
        const eventAt = new Date(endMs + relativeMs).toISOString()
        return { ...t, sourceOffset: String(offset), eventAt, ingestedAt: eventAt, price: px }
      }
      return [print(1, -2_000), print(2, 100)]
    })
    return streamingFixtureFromRaw({ bars: [], quotes, trades }, pricingQuery).snapshot
  }

  const makeBasisSnapshot = (pricingAt: string) => {
    const basisQuery = Result.getOrThrow(jevObservedP2BasisQuery(draft, protocol, calendar, pricingAt))
    const endMs = Date.parse(basisQuery.rangeEndAt)
    const basisSymbols = basisQuery.symbols ?? basisQuery.universe
    const quotes = basisSymbols.map((symbol) => {
      const q = snapshot.latestQuotes[symbol]!
      const eventAt = new Date(endMs).toISOString()
      return { ...q, eventAt, ingestedAt: eventAt }
    })
    let tradeOffset = 1
    const trades = basisSymbols.flatMap((symbol) => {
      const t = snapshot.trades.find((entry) => entry.symbol === symbol)!
      const px = Number(endCloseFor(symbol).toFixed(2))
      const print = (relativeMs: number) => {
        const eventAt = new Date(endMs + relativeMs).toISOString()
        return { ...t, sourceOffset: String(tradeOffset++), eventAt, ingestedAt: eventAt, price: px }
      }
      return [print(-2_000), print(100)]
    })
    return streamingFixtureFromRaw({ bars: [], quotes, trades }, basisQuery).snapshot
  }

  return {
    minute,
    snapshot,
    observation,
    owned,
    portfolio,
    protocol,
    draft,
    observedAt,
    openMs,
    calendar,
    sessionDate,
    protectionGroups: holdings.protectionGroups,
    makePricingSnapshot,
    makeBasisSnapshot,
  }
}

const makeHeld = (
  symbol: string,
  side: 'LONG' | 'SHORT',
  shares: bigint,
  priceMicros: bigint,
  overrides?: {
    readonly marketPriceMicros?: bigint
    readonly stopPriceMicros?: bigint
    readonly stopLimitPriceMicros?: bigint
    readonly profitLimitPriceMicros?: bigint
  },
): HeldPositionSpec => {
  const short = side === 'SHORT'
  const market = overrides?.marketPriceMicros ?? priceMicros
  return {
    symbol,
    quantityAtoms: ((short ? -shares : shares) * quantityScale).toString(),
    averageEntryPriceMicros: priceMicros.toString(),
    marketPriceMicros: market.toString(),
    stopPriceMicros: (
      overrides?.stopPriceMicros ?? (short ? (priceMicros * 1030n) / 1000n : (priceMicros * 970n) / 1000n)
    ).toString(),
    stopLimitPriceMicros: (
      overrides?.stopLimitPriceMicros ?? (short ? (priceMicros * 1032n) / 1000n : (priceMicros * 968n) / 1000n)
    ).toString(),
    profitLimitPriceMicros: (
      overrides?.profitLimitPriceMicros ?? (short ? (priceMicros * 850n) / 1000n : (priceMicros * 1150n) / 1000n)
    ).toString(),
  }
}

const runPipeline = async (
  fixture: ReturnType<typeof makeRiskJoinFixture>,
  featureFlags: BaynFeatureFlags,
  extra?: {
    readonly vetoSymbols?: ReadonlySet<string>
    readonly signalOptions?: Omit<JevTradingSignalOptions, 'featureFlags'>
  },
) => {
  const signalOptions = { featureFlags, ...extra?.signalOptions }
  const batch = await buildBatchResultForFixture(fixture, featureFlags, {
    ...(extra?.vetoSymbols === undefined ? {} : { vetoSymbols: extra.vetoSymbols }),
    ...(extra?.signalOptions === undefined ? {} : { signalOptions: extra.signalOptions }),
  })
  const target = Result.getOrThrow(decideJevEntry(batch.evidence, signalOptions))
  if (target.selectedSymbols.length === 0) {
    return { batch, target, compiled: undefined, doc: undefined }
  }
  const pricing = fixture.makePricingSnapshot(target.selectedSymbols, target.decidedAt)
  const basisSnapshot = fixture.makeBasisSnapshot(target.decidedAt)
  const compiled = Result.getOrThrow(
    compileJevEntry(target, fixture.snapshot, pricing, { ...signalOptions, basisSnapshot }),
  )
  const doc = await buildAndDecodeExecutionDoc(fixture, compiled)
  return { batch, target, compiled, doc }
}

const prepareOnly = (
  fixture: ReturnType<typeof makeRiskJoinFixture>,
  featureFlags: BaynFeatureFlags,
  extra?: Omit<JevTradingSignalOptions, 'featureFlags'>,
) => {
  const expiresAt = new Date(Date.parse(fixture.observedAt) + fixture.protocol.inferenceValidityMs).toISOString()
  return Result.getOrThrow(
    prepareJevTradingSignalBatch(fixture.owned, expiresAt, JevBatchPlanVersion.V8, {
      featureFlags,
      ...extra,
    }),
  )
}

const protectiveMutations: readonly {
  readonly name: string
  readonly mutate: (orders: readonly Order[]) => readonly Order[]
}[] = [
  {
    name: 'missing stop order',
    mutate: () => [],
  },
  {
    name: 'partial stop coverage',
    mutate: (orders) =>
      orders.map((order) =>
        order.orderType === OrderType.StopLimit && order.quantityAtoms !== undefined
          ? { ...order, quantityAtoms: (BigInt(order.quantityAtoms) / 2n).toString() }
          : order,
      ),
  },
  {
    name: 'held stop without active working profit sibling',
    mutate: (orders) =>
      orders
        .filter((order) => order.orderType !== OrderType.Limit)
        .map((order) =>
          order.orderType === OrderType.StopLimit ? { ...order, status: OrderStatus.Pending } : order,
        ),
  },
]

describe('V60 joined portfolio selection (F3 pair funding + peer substitution + protection + reentry)', () => {
  test('F3_W1A funds risk-weighted matched pair, respects sequential residual capacity, and enforces no-orphan', async () => {
    const baseFix = makeRiskJoinFixture({ minute: 1 })
    const basePlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(baseFix.owned.verified, {
        graceMinutes: 2,
        featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
      }),
    )
    const planned = basePlan.fullOriginatingOrders.filter((o): o is XenonPlannedEnterOrder => o.action === 'ENTER')
    const legL = planned.find((o) => o.tag === 'F3_W1A_L')!
    const legS = planned.find((o) => o.tag === 'F3_W1A_S')!
    expect(planned).toHaveLength(2)

    // 1. Initial minute-1 leg compiles inside 210bp risk cap and approves through execution doc.
    const opening = await runPipeline(baseFix, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(opening.target.selectedSymbols).toEqual([legL.symbol])
    expect(opening.doc!.dispatchable).toBe(true)
    expect(opening.doc!.deltaRisk.map((r) => r.evaluation.decision.outcome)).toEqual([RiskOutcome.Approved])
    const leg1Plan = opening.target.exitPolicy.plans[legL.symbol]!
    const leg1Shares = BigInt(leg1Plan.maximumQuantityAtoms) / quantityScale
    const leg1Intent = opening.doc!.targetPlan.intentTargets.find((t) => t.symbol === legL.symbol)!
    expect(BigInt(leg1Intent.quantityAtoms) / quantityScale).toBe(leg1Shares)
    const leg1Econ = Result.getOrThrow(
      conservativeXenonEntryEconomics({
        protocol: baseFix.protocol,
        symbol: legL.symbol,
        side: 'LONG',
        feeAt: baseFix.snapshot.manifest.rangeEndAt,
        entryPriceMicros: BigInt(
          'maximumEntryPriceMicros' in leg1Plan.levels
            ? leg1Plan.levels.maximumEntryPriceMicros
            : leg1Plan.levels.minimumEntryPriceMicros,
        ),
        exposurePriceMicros: BigInt(
          'maximumEntryPriceMicros' in leg1Plan.levels
            ? leg1Plan.levels.maximumEntryPriceMicros
            : leg1Plan.levels.minimumEntryPriceMicros,
        ),
        stopLimitPriceMicros: BigInt(leg1Plan.levels.stopLimitPriceMicros),
        shares: leg1Shares,
      }),
    )
    const perOrderRiskCap = (BigInt(PAPER_ACCOUNT_EQUITY_MICROS) * 210n) / 10_000n
    expect(leg1Econ.conservativeStopLossMicros).toBeLessThanOrEqual(perOrderRiskCap)

    // 2. Sequential residual capacity: held legL (200sh @ $100 = $20k) matches legS normally,
    //    and tight residual buying power ($15k -> $10k short cap) scales legS down below leg1 notional.
    const matchedFix = makeRiskJoinFixture({
      minute: 2,
      heldPositions: [makeHeld(legL.symbol, 'LONG', 200n, 100_000_000n)],
      xenonFilledSymbols: [legL.symbol],
    })
    const matchedRes = await runPipeline(matchedFix, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(matchedRes.target.selectedSymbols).toEqual([legS.symbol])
    expect(matchedRes.doc!.deltaRisk.map((r) => r.evaluation.decision.outcome)).toEqual([RiskOutcome.Approved])
    const matchedShortShares = BigInt(matchedRes.target.exitPolicy.plans[legS.symbol]!.maximumQuantityAtoms) / quantityScale
    const matchedIntent = matchedRes.doc!.targetPlan.intentTargets.find((t) => t.symbol === legS.symbol)!
    expect(BigInt(matchedIntent.quantityAtoms) / quantityScale).toBe(matchedShortShares)
    expect(absBigInt(matchedShortShares * 99_990_000n - 20_000_000_000n)).toBeLessThanOrEqual(99_990_000n)

    const tightBpFix = makeRiskJoinFixture({
      minute: 2,
      buyingPowerMicros: '15000000000', // $15k BP -> max $10k short notional
      heldPositions: [makeHeld(legL.symbol, 'LONG', 200n, 100_000_000n)],
      xenonFilledSymbols: [legL.symbol],
    })
    const tightBpRes = await runPipeline(tightBpFix, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(tightBpRes.target.selectedSymbols).toEqual([legS.symbol])
    const tightShortShares = BigInt(tightBpRes.target.exitPolicy.plans[legS.symbol]!.maximumQuantityAtoms) / quantityScale
    expect(tightShortShares).toBeGreaterThan(0n)
    expect(tightShortShares).toBeLessThan(matchedShortShares)
    expect(tightShortShares * 99_990_000n).toBeLessThanOrEqual(10_000_000_000n)

    // 3. Adverse no-orphan: partner short liquidity below $3k minimum -> selected: [].
    const f3Cap = entryCapacity(baseFix.owned.verified, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS })!
    const illiquidPartnerFix = makeRiskJoinFixture({
      minute: 1,
      barVolumeOverrides: { [legS.symbol]: 20 },
      quoteOverrides: { [legS.symbol]: { bidPrice: 99.99, askPrice: 100.01, bidSize: 20, askSize: 5_000 } },
    })
    const illiquidPartnerBatch = await buildBatchResultForFixture(baseFix, OBSERVED_TRIPLE_RISK_FLAGS)
    const illiquidPartnerBasket = Result.getOrThrow(
      selectFundedXenonBasket(
        illiquidPartnerFix.owned.verified,
        f3Cap,
        basePlan,
        (symbol) => {
          const req = illiquidPartnerBatch.requestsBySymbol.get(symbol)
          const rawResponse = illiquidPartnerBatch.responsesBySymbol.get(symbol)
          return req === undefined || rawResponse === undefined ? undefined : { request: req, rawResponse }
        },
        { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS },
      ),
    )
    expect(illiquidPartnerBasket.selected).toEqual([])
    expect(illiquidPartnerBasket.entryPlanRejections).toEqual({
      [legL.symbol]: 'NO_FUNDED_CANDIDATES',
      [legS.symbol]: 'NO_FUNDED_CANDIDATES',
    })

    // 4. Adverse no-orphan: partner rejected by Jev -> selected: [].
    const vetoedPartnerRes = await runPipeline(baseFix, OBSERVED_TRIPLE_RISK_FLAGS, {
      vetoSymbols: new Set([legS.symbol]),
    })
    expect(vetoedPartnerRes.target.selectedSymbols).toEqual([])

    // 5. Adverse no-orphan: minute 3 last grace tick blocks fresh 2-leg pair, still completes 1-leg partner.
    const min3Fresh = makeRiskJoinFixture({ minute: 3 })
    const min3FreshRes = await runPipeline(min3Fresh, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(min3FreshRes.target.selectedSymbols).toEqual([])

    const min3Complete = makeRiskJoinFixture({
      minute: 3,
      heldPositions: [makeHeld(legL.symbol, 'LONG', 200n, 100_000_000n)],
      xenonFilledSymbols: [legL.symbol],
    })
    const min3CompleteRes = await runPipeline(min3Complete, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(min3CompleteRes.target.selectedSymbols).toEqual([legS.symbol])
  })

  test('P3 peer substitution holds after P2 reentry rejection and during W1B grace minute 30', async () => {
    // 1. P2 minute 61: held MSFT crowds NVDA (rank 1); AVGO (rank 2, independent) blocked by reentry loss -> AMD (rank 3).
    const p2Fix = makeRiskJoinFixture({
      minute: 61,
      shortAllowed: false,
      heldPositions: [makeHeld('MSFT', 'LONG', 10n, 100_000_000n)],
      xenonFilledSymbols: ['MSFT'],
      specs: {
        MSFT: { retBps: 140, signs: '++++++++' },
        NVDA: { retBps: 130, signs: '+++++++-' },
        AVGO: { retBps: 110, signs: '+-+-+-+-' },
        AMD: { retBps: 95, signs: '++--++--' },
        QQQ: { retBps: 45, signs: '++++----' },
      },
    })
    const closedRoundTrips: readonly SessionClosedRoundTrip[] = [
      { symbol: 'AVGO', side: 'LONG', netPnlMicros: '-25000000', closedAt: xenonTestSession.at(40) },
    ]
    const p2Batch = prepareOnly(p2Fix, OBSERVED_TRIPLE_RISK_FLAGS, { sessionClosedRoundTrips: closedRoundTrips })
    expect(requestedCandidateSymbols(p2Batch.plan)).toEqual(['AMD', 'QQQ'])
    const p2Res = await runPipeline(p2Fix, OBSERVED_TRIPLE_RISK_FLAGS, {
      signalOptions: { sessionClosedRoundTrips: closedRoundTrips },
    })
    expect(p2Res.target.selectedSymbols).toEqual(['AMD'])
    expect(p2Res.doc!.deltaRisk.map((r) => r.evaluation.decision.outcome)).toEqual([RiskOutcome.Approved])

    // 2. W1B grace minute 30: proves w1bExecutionEligibility preserves preferIndependent during grace.
    const w1bFix = makeRiskJoinFixture({
      minute: 30,
      shortAllowed: false,
      defaultRetBps: -40,
      heldPositions: [makeHeld('NVDA', 'LONG', 10n, 100_000_000n)],
      specs: {
        NVDA: { retBps: -140, signs: '++++++++' },
        QQQ: { retBps: -120, signs: '+++++++-' },
        IWM: { retBps: -100, signs: '+-+-+-+-' },
      },
    })
    const w1bSignalOpts = Result.getOrThrow(
      resolveXenonV59LiveSignalOptions(w1bFix.owned.verified, undefined, {
        featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
      }),
    )
    expect(w1bSignalOpts.peerIndexFor).toBeDefined()
    const w1bPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(w1bFix.owned.verified, {
        ...w1bSignalOpts,
        featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
      }),
    )
    const w1bEnters = w1bPlan.orders.filter((o): o is XenonPlannedEnterOrder => o.action === 'ENTER')
    expect(w1bEnters.map((o) => o.symbol)).toEqual(['IWM'])

    // 3. Adverse W1B: pending F3_W1B_DROP blocks selection without querying Jev verdicts.
    const w1bCap = entryCapacity(w1bFix.owned.verified, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS })!
    const dropBlocked = Result.getOrThrow(
      selectFundedXenonBasket(
        w1bFix.owned.verified,
        w1bCap,
        {
          ...w1bPlan,
          fullOriginatingOrders: [
            { action: 'EXIT', symbol: 'NVDA', tag: 'F3_W1B_DROP' },
            ...w1bPlan.fullOriginatingOrders,
          ],
        },
        () => {
          throw new Error('Must not query Jev verdict while F3_W1B_DROP is pending')
        },
        { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS },
      ),
    )
    expect(dropBlocked.selected).toEqual([])
  })

  test('normalized protection rejection prevents scorer from allocating imaginary capacity on P2 and F3_W1A', async () => {
    // Baseline P2 control (valid normalized protection).
    const p2BaseOpts: RiskJoinFixtureOptions = {
      minute: 61,
      shortAllowed: false,
      heldPositions: [makeHeld('MSFT', 'LONG', 10n, 100_000_000n)],
      xenonFilledSymbols: ['MSFT'],
      specs: {
        MSFT: { retBps: 140, signs: '++++++++' },
        AVGO: { retBps: 110, signs: '+-+-+-+-' },
        QQQ: { retBps: 45, signs: '++--++--' },
      },
    }
    const p2Control = makeRiskJoinFixture(p2BaseOpts)
    expect(entryCapacity(p2Control.owned.verified, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS })).not.toBeNull()
    const p2ControlRes = await runPipeline(p2Control, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(p2ControlRes.target.selectedSymbols.length).toBe(1)

    // Baseline F3_W1A partner control (valid normalized protection).
    const f3BasePlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(makeRiskJoinFixture({ minute: 1 }).owned.verified, {
        graceMinutes: 2,
        featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
      }),
    )
    const legL = f3BasePlan.fullOriginatingOrders.find(
      (o): o is XenonPlannedEnterOrder => o.action === 'ENTER' && o.tag === 'F3_W1A_L',
    )!
    const f3BaseOpts: RiskJoinFixtureOptions = {
      minute: 2,
      heldPositions: [makeHeld(legL.symbol, 'LONG', 200n, 100_000_000n)],
      xenonFilledSymbols: [legL.symbol],
    }
    const f3Control = makeRiskJoinFixture(f3BaseOpts)
    expect(entryCapacity(f3Control.owned.verified, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS })).not.toBeNull()
    const f3ControlRes = await runPipeline(f3Control, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(f3ControlRes.target.selectedSymbols.length).toBe(1)

    for (const { name, mutate } of protectiveMutations) {
      const p2Bad = makeRiskJoinFixture({ ...p2BaseOpts, mutateOrders: mutate })
      expect(entryCapacity(p2Bad.owned.verified, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS }), name).toBeNull()
      const p2BadBatch = prepareOnly(p2Bad, OBSERVED_TRIPLE_RISK_FLAGS)
      expect(requestedCandidateSymbols(p2BadBatch.plan), name).toEqual([])
      const p2BadDecision = await runPipeline(p2Bad, OBSERVED_TRIPLE_RISK_FLAGS)
      expect(p2BadDecision.target.selectedSymbols, name).toEqual([])

      const f3Bad = makeRiskJoinFixture({ ...f3BaseOpts, mutateOrders: mutate })
      expect(entryCapacity(f3Bad.owned.verified, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS }), name).toBeNull()
      const f3BadDecision = await runPipeline(f3Bad, OBSERVED_TRIPLE_RISK_FLAGS)
      expect(f3BadDecision.target.selectedSymbols, name).toEqual([])
    }

    // 5th adverse protection failure: unverified extra open order in the book.
    // decodeJevPortfolio rejects unsettled orders directly; entryCapacity also returns null if bypassed.
    const extraOpenOrder = (orders: readonly Order[]): readonly Order[] => {
      const template = orders.find((order) => order.orderType === OrderType.Limit)!
      return [
        ...orders,
        {
          ...template,
          brokerOrderId: 'unverified-extra-open-order',
          clientOrderId: 'unverified-extra-open-client',
          symbol: 'IWM',
          side: OrderSide.Buy,
          status: OrderStatus.New,
        },
      ]
    }
    expect(() => makeRiskJoinFixture({ ...p2BaseOpts, mutateOrders: extraOpenOrder })).toThrow()
    expect(
      entryCapacity(
        {
          protocol: p2Control.protocol,
          portfolio: {
            ...p2Control.portfolio,
            brokerState: {
              ...p2Control.portfolio.brokerState,
              orders: extraOpenOrder(p2Control.portfolio.brokerState.orders),
            },
          },
        },
        { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS },
      ),
    ).toBeNull()
    expect(
      entryCapacity(
        {
          protocol: f3Control.protocol,
          portfolio: {
            ...f3Control.portfolio,
            brokerState: {
              ...f3Control.portfolio.brokerState,
              orders: extraOpenOrder(f3Control.portfolio.brokerState.orders),
            },
          },
        },
        { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS },
      ),
    ).toBeNull()

    // 6th adverse protection failure: mark price gapped through stop limit.
    const p2Gapped = makeRiskJoinFixture({
      ...p2BaseOpts,
      heldPositions: [makeHeld('MSFT', 'LONG', 10n, 100_000_000n, { marketPriceMicros: 95_000_000n })],
    })
    expect(entryCapacity(p2Gapped.owned.verified, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS })).toBeNull()
    expect(requestedCandidateSymbols(prepareOnly(p2Gapped, OBSERVED_TRIPLE_RISK_FLAGS).plan)).toEqual([])
    expect((await runPipeline(p2Gapped, OBSERVED_TRIPLE_RISK_FLAGS)).target.selectedSymbols).toEqual([])

    const f3Gapped = makeRiskJoinFixture({
      ...f3BaseOpts,
      heldPositions: [makeHeld(legL.symbol, 'LONG', 200n, 100_000_000n, { marketPriceMicros: 95_000_000n })],
    })
    expect(entryCapacity(f3Gapped.owned.verified, { featureFlags: OBSERVED_TRIPLE_RISK_FLAGS })).toBeNull()
    expect((await runPipeline(f3Gapped, OBSERVED_TRIPLE_RISK_FLAGS)).target.selectedSymbols).toEqual([])
  })

  test('V60 reentry blocks losing F3_W1A symbol without orphan leg and V59 ignores both V60 flags', async () => {
    const baseFix = makeRiskJoinFixture({ minute: 1 })
    const basePlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(baseFix.owned.verified, {
        graceMinutes: 2,
        featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
      }),
    )
    const legL = basePlan.fullOriginatingOrders.find(
      (o): o is XenonPlannedEnterOrder => o.action === 'ENTER' && o.tag === 'F3_W1A_L',
    )!
    const closedRoundTrips: readonly SessionClosedRoundTrip[] = [
      { symbol: legL.symbol, side: 'LONG', netPnlMicros: '-25000000', closedAt: xenonTestSession.at(0) },
    ]
    const reentryRes = await runPipeline(baseFix, OBSERVED_TRIPLE_RISK_FLAGS, {
      signalOptions: { sessionClosedRoundTrips: closedRoundTrips },
    })
    expect(reentryRes.target.selectedSymbols).not.toContain(legL.symbol)
    if (reentryRes.target.selectedSymbols.length > 0) {
      const surviving = reentryRes.batch.plan.candidates
        .filter((c) => c.status === 'REQUESTED')
        .map((c) => c.symbol)
      expect(surviving).not.toContain(legL.symbol)
      expect(surviving.length).toBe(2)
    }

    const v59Fix = makeRiskJoinFixture({ minute: 1, protocolDocument: candidateJevProtocolV59Document })
    const v59Batch = await buildBatchResultForFixture(v59Fix)
    const materialHash = (flags: BaynFeatureFlags) => {
      const decided = Result.getOrThrow(decideJevEntry(v59Batch.evidence, { featureFlags: flags }))
      const { evidence: _evidence, ...material } = decided
      return Result.getOrThrow(canonicalHashV1Result(material))
    }
    const offHash = materialHash(defaultBaynFeatureFlags)
    expect(materialHash(TRIPLE_RISK_FLAGS)).toBe(offHash)
    expect(materialHash(OBSERVED_TRIPLE_RISK_FLAGS)).toBe(offHash)
  })
})
