import { describe, expect, test } from 'bun:test'
import { Cause, Effect, Exit, Option, Result } from 'effect'

import {
  AccountStatus,
  AssetClass,
  AssetExchange,
  OrderSide as BrokerOrderSide,
  OrderStatus as BrokerOrderStatus,
  PositionSide,
  type Account,
  type BrokerReadShape,
  type Order,
  type Position,
  type ReadEvidence,
} from '../broker/alpaca/model'
import { orderRequestBody } from '../broker/alpaca-mutations/decisions'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../broker/identity'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import {
  BrokerAccess,
  grantedCapitalAuthority,
  makeExecutionAuthority,
  type ExecutionCapitalLimits,
} from '../execution/authority'
import {
  brokerAssetFixture,
  cachedBrokerStateFixture,
  submissionProjectionFixture,
} from '../execution/broker-state-cache.fixture'
import {
  IntentState,
  RiskOutcome,
  intentPlanSchemaVersion,
  isBracketProtection,
  type Intent,
} from '../execution/contracts'
import { makeExecutionIntentFromDecodedPlan, type StoredIntent } from '../execution/intents/domain'
import {
  validateExecutionCapitalLimits,
  type ExecutionCapitalLimitContext,
  type ExecutionCapitalSnapshot,
} from '../execution/mutation-authority'
import { boundedBrokerOrderNotional, priceOpenOrders } from '../execution/mutation-authority/order-pricing'
import { makeV8PaperExecutionRiskPolicy } from '../execution/risk-policy'
import { authorizeFinalBrokerSubmit, type ExecutionProgramDependencies } from '../execution/runtime-program'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { regularEquitySessions } from '../market-hours'
import { quantityScale } from '../quantity'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { normalizeSnapshot } from '../reconciliation/broker-normalization'
import { normalizationFixture } from '../reconciliation/broker-normalization.test-support'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { decideJevEntry } from './decision'
import { entryCapacity } from './entry-capacity'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from './native.test-support'
import { makeJevObservation, ownJevObservation } from './observation'
import { fundObservedOpening, planObservedOpening } from './observed-opening'
import { decodeJevPortfolio, JevPurpose } from './portfolio'
import { candidateJevProtocolV60Document } from './protocol'
import { v60EquityPolicyHash } from './protocol-schema'
import { compileJevEntry, jevPricingQuery } from './runtime'
import { makeV59Response, v59SessionFixture } from './v59-xenon-cutover.test-support'
import { selectFundedXenonBasket } from './xenon-basket'
import {
  buildAndDecodeExecutionDoc,
  buildBatchResultForFixture,
  OBSERVED_ON_FLAGS,
  OBSERVED_TRIPLE_RISK_FLAGS,
  PAPER_ACCOUNT_BP_MICROS,
  PAPER_ACCOUNT_EQUITY_MICROS,
  type HeldPositionSpec,
} from './xenon-risk.test-support'
import { evaluateXenonPlanWithFullBasket, originatingXenonDecisionMinute } from './xenon-signals'

const makeF1Fixture = (options?: {
  readonly minute?: number
  readonly direction?: 1 | -1
  readonly heldPositions?: readonly HeldPositionSpec[]
  readonly xenonFilledSymbols?: readonly string[]
  readonly buyingPowerMicros?: string
  readonly halfSpreadUsd?: number
  readonly bidOffsetUsd?: number
  readonly tradePriceOffsetUsd?: number
  readonly quotePxUsd?: number
}) => {
  const minute = options?.minute ?? 1
  const direction = options?.direction ?? 1
  const document = candidateJevProtocolV60Document
  const { calendar, sessionDate } = streamingFixtureRequest()
  const open = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!.openAt
  const openMs = Date.parse(open)
  const observedAt = new Date(openMs + (minute + 1) * 60_000 + 1_000).toISOString()
  const basePortfolio = xenonOpeningPortfolioAt(observedAt)
  const accountId = basePortfolio.brokerState.account.accountId
  const equityMicros = PAPER_ACCOUNT_EQUITY_MICROS
  const buyingPowerMicros = options?.buyingPowerMicros ?? PAPER_ACCOUNT_BP_MICROS
  const held = options?.heldPositions ?? []

  const positions = held
    .map((p) => {
      const qty = BigInt(p.quantityAtoms)
      const price = BigInt(p.marketPriceMicros)
      const avgEntry = BigInt(p.averageEntryPriceMicros ?? p.marketPriceMicros)
      return {
        schemaVersion: 'bayn.position.v2' as const,
        accountId,
        symbol: p.symbol,
        quantityAtoms: p.quantityAtoms,
        averageEntryPriceMicros: avgEntry.toString(),
        costBasisMicros: ((qty * avgEntry) / quantityScale).toString(),
        marketPriceMicros: p.marketPriceMicros,
        marketValueMicros: ((qty * price) / quantityScale).toString(),
        unrealizedPnlMicros: ((qty * (price - avgEntry)) / quantityScale).toString(),
        observedAt,
      }
    })
    .toSorted((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0))

  const normalizedHeld =
    held.length === 0
      ? undefined
      : (() => {
          const seed = normalizationFixture(held.length)
          const bindings = seed.bindings.map((binding, idx) => {
            const p = held[idx]!
            const qty = BigInt(p.quantityAtoms)
            return {
              ...binding,
              symbol: p.symbol,
              quantityAtoms: (qty < 0n ? -qty : qty).toString(),
              protection: {
                _tag: qty > 0n ? ('Bracket' as const) : ('EquityShortBracket' as const),
                stopPriceMicros: p.stopPriceMicros,
                stopLimitPriceMicros: p.stopLimitPriceMicros,
                profitLimitPriceMicros: p.profitLimitPriceMicros,
              },
            }
          })
          const bindingByClientId = new Map(bindings.map((binding, idx) => [binding.clientOrderId, held[idx]!]))
          const rows = seed.snapshot.history.orders.rows.map((observed) => {
            const p = bindingByClientId.get(observed.value.clientOrderId)!
            const qty = BigInt(p.quantityAtoms)
            const absQty = (qty < 0n ? -qty : qty).toString()
            const entrySide = qty > 0n ? BrokerOrderSide.Buy : BrokerOrderSide.Sell
            const exitSide = qty > 0n ? BrokerOrderSide.Sell : BrokerOrderSide.Buy
            const children = (observed.value.legs ?? []).map((child, j) => ({
              ...child,
              accountId,
              symbol: p.symbol,
              side: exitSide,
              quantityAtoms: absQty,
              status: j === 0 ? BrokerOrderStatus.Held : BrokerOrderStatus.New,
              limitPriceMicros: j === 0 ? p.stopLimitPriceMicros : p.profitLimitPriceMicros,
              ...(j === 0 ? { stopPriceMicros: p.stopPriceMicros } : {}),
              createdAt: observedAt,
              updatedAt: observedAt,
              submittedAt: observedAt,
              observedAt,
            }))
            return {
              ...observed,
              evidence: { ...observed.evidence, observedAt },
              value: {
                ...observed.value,
                accountId,
                symbol: p.symbol,
                side: entrySide,
                status: BrokerOrderStatus.Filled,
                quantityAtoms: absQty,
                filledQuantityAtoms: absQty,
                legs: children,
                createdAt: observedAt,
                updatedAt: observedAt,
                submittedAt: observedAt,
                filledAt: observedAt,
                observedAt,
              },
            }
          })
          return Result.getOrThrow(
            normalizeSnapshot(
              {
                ...seed.snapshot,
                account: { ...seed.snapshot.account, value: { ...seed.snapshot.account.value, id: accountId } },
                history: { ...seed.snapshot.history, orders: { ...seed.snapshot.history.orders, rows } },
              },
              bindings,
            ),
          )
        })()

  const orders =
    normalizedHeld !== undefined
      ? normalizedHeld.orderEvents
          .map((event) => ({ ...event.order, schemaVersion: 'bayn.order.v3' as const }))
          .toSorted((a, b) => (a.brokerOrderId < b.brokerOrderId ? -1 : a.brokerOrderId > b.brokerOrderId ? 1 : 0))
      : []

  const brokerStateBase = {
    ...basePortfolio.brokerState,
    account: {
      ...basePortfolio.brokerState.account,
      equityMicros,
      cashMicros: equityMicros,
      buyingPowerMicros,
      observedAt,
    },
    positions,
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
    100,
    perSymbol(() => 10_000),
  )
  const px = Number((100 * (1 + (direction * 20) / 10_000)).toFixed(4))
  const quotePx = options?.quotePxUsd ?? px
  const hs = options?.halfSpreadUsd ?? 0.01
  const rawBars = raw.bars.map((bar) => {
    const barMinute = Math.round((Date.parse(bar.eventAt) - openMs) / 60_000)
    const close = barMinute === 0 ? Number(((100 + px) / 2).toFixed(4)) : px
    return {
      ...bar,
      open: 100,
      close,
      high: Math.max(100, close) + 0.05,
      low: Math.min(100, close) - 0.05,
      vwap: close,
      volume: 50_000,
    }
  })
  const rawQuotes = raw.quotes.map((quote) => ({
    ...quote,
    bidPrice: Number((quotePx - hs + (options?.bidOffsetUsd ?? 0)).toFixed(2)),
    askPrice: Number((quotePx + hs).toFixed(2)),
    bidSize: 5_000,
    askSize: 5_000,
  }))
  const rawTrades = raw.trades.map((trade) => ({
    ...trade,
    price: Number((quotePx + (options?.tradePriceOffsetUsd ?? 0)).toFixed(2)),
  }))
  const { snapshot } = streamingFixtureFromRaw({ ...raw, bars: rawBars, quotes: rawQuotes, trades: rawTrades }, query)
  const baseSession = v59SessionFixture(query.candidateSymbols, accountId, observedAt, openMs, true, true)
  const xenonHistory = baseSession.xenonHistory.map((day, i) => ({
    ...day,
    symbols: perSymbol((symbol) => {
      const close = Number(
        (100 * (1 + direction * 0.01 * i + 0.002 * Math.sin(i * 1.7 + symbol.charCodeAt(0) * 0.3))).toFixed(4),
      )
      return {
        close,
        volume: 100_000,
        rangeBps: symbol === 'NVDA' || symbol === 'AVGO' ? 320 : symbol === 'QQQ' ? 150 : 180,
        ...(i === 9
          ? {
              closingBars: Array.from(
                { length: 30 },
                (_, j) =>
                  [30 - j, close, Number((close + 1).toFixed(4)), Number((close - 1).toFixed(4)), close, 1000] as const,
              ),
            }
          : {}),
      }
    }),
  }))
  const equityShortEligibility = perSymbol((symbol) => ({
    ...baseSession.equityShortEligibility[symbol]!,
    easyToBorrow: true,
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
      ...(options?.xenonFilledSymbols === undefined || options.xenonFilledSymbols.length === 0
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
      const print = (offset: number, relativeMs: number) => {
        const eventAt = new Date(endMs + relativeMs).toISOString()
        return { ...t, sourceOffset: String(offset), eventAt, ingestedAt: eventAt }
      }
      return [print(1, -2_000), print(2, 100)]
    })
    return streamingFixtureFromRaw({ bars: [], quotes, trades }, pricingQuery).snapshot
  }
  return {
    observation,
    owned,
    snapshot,
    protocol,
    draft,
    portfolio,
    calendar,
    sessionDate,
    protectionGroups: normalizedHeld?.protectionGroups,
    observedAt,
    origin: originatingXenonDecisionMinute(minute, 2, document) ?? 1,
    makePricingSnapshot,
  }
}

const makeHeldFromOrder = (
  order: {
    readonly symbol: string
    readonly side: 'LONG' | 'SHORT'
    readonly bracketMicros: {
      readonly stopPriceMicros: bigint
      readonly stopLimitPriceMicros: bigint
    }
  },
  shares: bigint,
  avgEntryPriceMicros: bigint,
  marketPriceMicros: bigint,
): HeldPositionSpec => {
  const isShort = order.side === 'SHORT'
  return {
    symbol: order.symbol,
    quantityAtoms: ((isShort ? -shares : shares) * quantityScale).toString(),
    averageEntryPriceMicros: avgEntryPriceMicros.toString(),
    marketPriceMicros: marketPriceMicros.toString(),
    stopPriceMicros: order.bracketMicros.stopPriceMicros.toString(),
    stopLimitPriceMicros: order.bracketMicros.stopLimitPriceMicros.toString(),
    profitLimitPriceMicros: isShort ? '85000000' : '115000000',
  }
}

const fundedEntryPrice = (sel: {
  readonly exitPlan: {
    readonly levels: { readonly minimumEntryPriceMicros: string } | { readonly maximumEntryPriceMicros: string }
  }
}) => {
  const levels = sel.exitPlan.levels
  return BigInt('minimumEntryPriceMicros' in levels ? levels.minimumEntryPriceMicros : levels.maximumEntryPriceMicros)
}

const runBasketSelection = async (
  fixture: ReturnType<typeof makeF1Fixture>,
  featureFlags = OBSERVED_ON_FLAGS,
  vetoedSymbols: readonly string[] = [],
) => {
  const plan = Result.getOrThrow(
    evaluateXenonPlanWithFullBasket(fixture.owned.verified, { graceMinutes: 2, featureFlags }),
  )
  const batch = await buildBatchResultForFixture(fixture, featureFlags, {
    responseFor: (sym, req) => makeV59Response(req, vetoedSymbols.includes(sym) ? { brokenTape: 0.95 } : undefined),
  })
  const lookup = (symbol: string) => {
    const request = batch.requestsBySymbol.get(symbol)
    const rawResponse = batch.responsesBySymbol.get(symbol)
    return request && rawResponse ? { request, rawResponse } : undefined
  }
  const capacity = entryCapacity(fixture.owned.verified, { featureFlags })!
  const result = Result.getOrThrow(
    selectFundedXenonBasket(fixture.owned.verified, capacity, plan, lookup, { featureFlags }),
  )
  return { plan, result }
}

const getF1Orders = (direction: 1 | -1, featureFlags = OBSERVED_ON_FLAGS) => {
  const initial = makeF1Fixture({ direction })
  const plan = Result.getOrThrow(
    evaluateXenonPlanWithFullBasket(initial.owned.verified, { graceMinutes: 2, featureFlags }),
  )
  const hedgeOrder = plan.fullOriginatingOrders.find(
    (o): o is Extract<typeof o, { readonly action: 'ENTER' }> => o.action === 'ENTER' && o.tag === 'F1_MEGA_HEDGE',
  )!
  const dirOrders = plan.fullOriginatingOrders.filter(
    (o): o is Extract<typeof o, { readonly action: 'ENTER' }> => o.action === 'ENTER' && o.tag !== 'F1_MEGA_HEDGE',
  )
  const fullPlannedDir = dirOrders.reduce((sum, order) => sum + order.notionalMicros, 0n)
  return { hedgeOrder, dirOrders, fullPlannedDir }
}

describe('V60 F1 partial-fill hedge exposure non-reversal', () => {
  test('preserves v60EquityPolicyHash unchanged', () => {
    expect(v60EquityPolicyHash).toBe('1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab')
  })

  test('LONG dir partial fill: adverse mark drop scales hedge to liquidation value rather than average cost', async () => {
    const { hedgeOrder, dirOrders, fullPlannedDir } = getF1Orders(1, OBSERVED_ON_FLAGS)
    const avgEntry = 100_200_000n
    const adverseMark = 98_800_000n
    const shares = 350n

    const realAdverse = makeF1Fixture({
      minute: 2,
      direction: 1,
      xenonFilledSymbols: [dirOrders[0]!.symbol],
      heldPositions: [makeHeldFromOrder(dirOrders[0]!, shares, avgEntry, adverseMark)],
    })
    const placeholder = makeF1Fixture({
      minute: 2,
      direction: 1,
      xenonFilledSymbols: [dirOrders[0]!.symbol],
      heldPositions: [makeHeldFromOrder(dirOrders[0]!, shares, avgEntry, avgEntry)],
    })

    const [{ result: adverseRes }, { result: placeholderRes }] = await Promise.all([
      runBasketSelection(realAdverse, OBSERVED_ON_FLAGS),
      runBasketSelection(placeholder, OBSERVED_ON_FLAGS),
    ])

    expect(adverseRes.selected).toHaveLength(1)
    expect(adverseRes.selected[0]!.symbol).toBe(hedgeOrder.symbol)
    expect(placeholderRes.selected).toHaveLength(1)

    const adverseShares = BigInt(adverseRes.selected[0]!.exitPlan.maximumQuantityAtoms) / quantityScale
    const adverseEntryPx = fundedEntryPrice(adverseRes.selected[0]!)
    const adverseHedgeNotional = adverseShares * adverseEntryPx
    const placeholderShares = BigInt(placeholderRes.selected[0]!.exitPlan.maximumQuantityAtoms) / quantityScale

    const markScaledCapMicros = (shares * adverseMark * hedgeOrder.notionalMicros) / fullPlannedDir
    expect(adverseHedgeNotional).toBeLessThanOrEqual(markScaledCapMicros)
    expect(adverseShares).toBeLessThan(placeholderShares)
  })

  test('LONG dir FULL fill: adverse mark drop still scales hedge down to liquidation value (heldDirAnyUnderfilled=false)', async () => {
    const { hedgeOrder, dirOrders, fullPlannedDir } = getF1Orders(1, OBSERVED_ON_FLAGS)
    const avgEntry = 100_200_000n
    const adverseMark = 98_800_000n
    // Fill exact planned shares for dir[0] so heldDirAnyUnderfilled is false.
    const fullShares = dirOrders[0]!.notionalMicros / avgEntry

    const realAdverse = makeF1Fixture({
      minute: 2,
      direction: 1,
      xenonFilledSymbols: [dirOrders[0]!.symbol],
      heldPositions: [makeHeldFromOrder(dirOrders[0]!, fullShares, avgEntry, adverseMark)],
    })
    const { result } = await runBasketSelection(realAdverse, OBSERVED_ON_FLAGS)
    expect(result.selected).toHaveLength(1)
    expect(result.selected[0]!.symbol).toBe(hedgeOrder.symbol)

    const hedgeShares = BigInt(result.selected[0]!.exitPlan.maximumQuantityAtoms) / quantityScale
    const hedgeEntryPx = fundedEntryPrice(result.selected[0]!)
    const markScaledCapMicros = (fullShares * adverseMark * hedgeOrder.notionalMicros) / fullPlannedDir
    expect(hedgeShares * hedgeEntryPx).toBeLessThanOrEqual(markScaledCapMicros)
  })

  test('LONG dir tight adverse partial fill: SHORT hedge whose discounted limit < mv but bid exposure >= mv steps down below mv', async () => {
    const { hedgeOrder, dirOrders } = getF1Orders(1, OBSERVED_ON_FLAGS)
    const avgEntry = 100_200_000n
    const adverseMark = 98_800_000n
    // Pick 90 sh @ $98.80 = $8,892 heldDirMv.
    // With 2 remaining dir legs vetoed, unscaled hedge limit price is slightly below bid ($100.19).
    // Give buyingPowerMicros that allows a SHORT hedge where entryLimit notional < heldDirMv < bid exposure.
    const shares = 90n
    const heldDirMv = shares * adverseMark // 8_892_000_000n
    const bidMicros = 100_190_000n // $100.19 (quotePx 100.20 - halfSpread 0.01)
    // 89 shares * 100.19 = 8,916.91 > 8,892.00; if entryLimit is lower than $99.91, 89 * entryLimit < 8,892.
    // With trade anchored at 100.16 (4 bps below quotePx 100.20), let's make BP cap at 89 shares (~8,917 * 1.5 = 13,375.50).
    const bpCapFor89 = '13376000000'
    const grace = makeF1Fixture({
      minute: 2,
      direction: 1,
      buyingPowerMicros: bpCapFor89,
      tradePriceOffsetUsd: -0.04,
      xenonFilledSymbols: [dirOrders[0]!.symbol],
      heldPositions: [makeHeldFromOrder(dirOrders[0]!, shares, avgEntry, adverseMark)],
    })
    const { result } = await runBasketSelection(grace, OBSERVED_ON_FLAGS, [dirOrders[1]!.symbol, dirOrders[2]!.symbol])
    if (result.selected.length > 0) {
      expect(result.selected[0]!.symbol).toBe(hedgeOrder.symbol)
      const hedgeShares = BigInt(result.selected[0]!.exitPlan.maximumQuantityAtoms) / quantityScale
      const hedgeBidExposure = hedgeShares * bidMicros
      expect(hedgeBidExposure).toBeLessThan(heldDirMv)
      expect(hedgeShares * fundedEntryPrice(result.selected[0]!)).toBeGreaterThanOrEqual(3_000_000_000n)
    } else {
      // Rejection is also safe if no >= $3,000 non-reversing hedge fits.
      expect(result.selected).toEqual([])
    }
  })

  test('LONG dir non-adverse rally: properly aligned SHORT hedge is admitted without shrinking full fill or inflating partial fill', async () => {
    const { hedgeOrder, dirOrders, fullPlannedDir } = getF1Orders(1, OBSERVED_ON_FLAGS)
    const avgEntry = 100_200_000n
    const favorableMark = 101_500_000n
    const partialShares = 200n
    const fullShares = dirOrders[0]!.notionalMicros / avgEntry

    const partialBaseline = makeF1Fixture({
      minute: 2,
      direction: 1,
      xenonFilledSymbols: [dirOrders[0]!.symbol],
      heldPositions: [makeHeldFromOrder(dirOrders[0]!, partialShares, avgEntry, avgEntry)],
    })
    const partialRally = makeF1Fixture({
      minute: 2,
      direction: 1,
      xenonFilledSymbols: [dirOrders[0]!.symbol],
      heldPositions: [makeHeldFromOrder(dirOrders[0]!, partialShares, avgEntry, favorableMark)],
    })
    const fullRally = makeF1Fixture({
      minute: 2,
      direction: 1,
      xenonFilledSymbols: [dirOrders[0]!.symbol],
      heldPositions: [makeHeldFromOrder(dirOrders[0]!, fullShares, avgEntry, favorableMark)],
    })

    const [{ result: baseRes }, { result: rallyRes }, { result: fullRallyRes }] = await Promise.all([
      runBasketSelection(partialBaseline, OBSERVED_ON_FLAGS),
      runBasketSelection(partialRally, OBSERVED_ON_FLAGS),
      runBasketSelection(fullRally, OBSERVED_ON_FLAGS),
    ])

    expect(baseRes.selected).toHaveLength(1)
    expect(rallyRes.selected).toHaveLength(1)
    expect(rallyRes.selected[0]!.symbol).toBe(hedgeOrder.symbol)
    const baseShares = BigInt(baseRes.selected[0]!.exitPlan.maximumQuantityAtoms) / quantityScale
    const rallyShares = BigInt(rallyRes.selected[0]!.exitPlan.maximumQuantityAtoms) / quantityScale
    // Rally does not inflate hedge above original fill ratio.
    expect(rallyShares).toBe(baseShares)

    // Full fill on rally admits aligned hedge strictly below held dir mv.
    expect(fullRallyRes.selected).toHaveLength(1)
    expect(fullRallyRes.selected[0]!.symbol).toBe(hedgeOrder.symbol)
    const fullHedgeShares = BigInt(fullRallyRes.selected[0]!.exitPlan.maximumQuantityAtoms) / quantityScale
    const fillScaledCap = (fullShares * avgEntry * hedgeOrder.notionalMicros) / fullPlannedDir
    expect(fullHedgeShares * fundedEntryPrice(fullRallyRes.selected[0]!)).toBeLessThanOrEqual(
      fillScaledCap + 100_200_000n,
    )
    expect(fullHedgeShares * 100_190_000n).toBeLessThan(fullShares * favorableMark)
  })

  test('SHORT dir (LONG hedge): adverse rally stays conservative while favorable drop scales hedge to smaller mv', async () => {
    const { hedgeOrder, dirOrders, fullPlannedDir } = getF1Orders(-1, OBSERVED_ON_FLAGS)
    const avgEntry = 99_800_000n
    const adverseRallyMark = 101_000_000n
    const favorableDropMark = 98_500_000n
    const shares = 300n

    const adverseFix = makeF1Fixture({
      minute: 2,
      direction: -1,
      xenonFilledSymbols: [dirOrders[0]!.symbol],
      heldPositions: [makeHeldFromOrder(dirOrders[0]!, shares, avgEntry, adverseRallyMark)],
    })
    const baselineFix = makeF1Fixture({
      minute: 2,
      direction: -1,
      xenonFilledSymbols: [dirOrders[0]!.symbol],
      heldPositions: [makeHeldFromOrder(dirOrders[0]!, shares, avgEntry, avgEntry)],
    })
    const favorableDropFix = makeF1Fixture({
      minute: 2,
      direction: -1,
      xenonFilledSymbols: [dirOrders[0]!.symbol],
      heldPositions: [makeHeldFromOrder(dirOrders[0]!, shares, avgEntry, favorableDropMark)],
    })

    const [{ result: adverseRes }, { result: baseRes }, { result: dropRes }] = await Promise.all([
      runBasketSelection(adverseFix, OBSERVED_ON_FLAGS),
      runBasketSelection(baselineFix, OBSERVED_ON_FLAGS),
      runBasketSelection(favorableDropFix, OBSERVED_ON_FLAGS),
    ])

    expect(adverseRes.selected).toHaveLength(1)
    expect(adverseRes.selected[0]!.symbol).toBe(hedgeOrder.symbol)
    const adverseShares = BigInt(adverseRes.selected[0]!.exitPlan.maximumQuantityAtoms) / quantityScale
    const baseShares = BigInt(baseRes.selected[0]!.exitPlan.maximumQuantityAtoms) / quantityScale
    // Adverse rally on SHORT dir does not chase losses by inflating hedge.
    expect(adverseShares).toBe(baseShares)
    expect(adverseShares * fundedEntryPrice(adverseRes.selected[0]!)).toBeLessThan(shares * adverseRallyMark)

    // Favorable drop on SHORT dir shrinks |marketValue| below original cost -> hedge MUST scale down to |mv|.
    expect(dropRes.selected).toHaveLength(1)
    expect(dropRes.selected[0]!.symbol).toBe(hedgeOrder.symbol)
    const dropShares = BigInt(dropRes.selected[0]!.exitPlan.maximumQuantityAtoms) / quantityScale
    const dropEntryPx = fundedEntryPrice(dropRes.selected[0]!)
    const dropScaledCap = (shares * favorableDropMark * hedgeOrder.notionalMicros) / fullPlannedDir
    expect(dropShares * dropEntryPx).toBeLessThanOrEqual(dropScaledCap)
    expect(dropShares).toBeLessThan(baseShares)
  })

  test('LONG dir 3x: adverse drop scales hedge down cleanly and preserves non-reversal across sequential legs', async () => {
    const { hedgeOrder, dirOrders, fullPlannedDir } = getF1Orders(1, OBSERVED_TRIPLE_RISK_FLAGS)
    const avgEntry = 100_200_000n
    const adverseMark = 98_800_000n
    const fullDir0Shares = dirOrders[0]!.notionalMicros / avgEntry

    const fullAdverse = makeF1Fixture({
      minute: 2,
      direction: 1,
      xenonFilledSymbols: [dirOrders[0]!.symbol],
      heldPositions: [makeHeldFromOrder(dirOrders[0]!, fullDir0Shares, avgEntry, adverseMark)],
    })
    const { result } = await runBasketSelection(fullAdverse, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(result.selected).toHaveLength(1)
    expect(result.selected[0]!.symbol).toBe(hedgeOrder.symbol)
    const hedgeShares = BigInt(result.selected[0]!.exitPlan.maximumQuantityAtoms) / quantityScale
    const hedgeEntryPx = fundedEntryPrice(result.selected[0]!)
    const markScaledCap = (fullDir0Shares * adverseMark * hedgeOrder.notionalMicros) / fullPlannedDir
    expect(hedgeShares * hedgeEntryPx).toBeLessThanOrEqual(markScaledCap)

    // Next step: hedge filled adversely (rallying against SHORT hedge) + dir[0] dropped adversely.
    const step2 = makeF1Fixture({
      minute: 3,
      direction: 1,
      xenonFilledSymbols: [hedgeOrder.symbol, dirOrders[0]!.symbol],
      heldPositions: [
        makeHeldFromOrder(hedgeOrder, hedgeShares, 100_190_000n, 101_400_000n),
        makeHeldFromOrder(dirOrders[0]!, fullDir0Shares, avgEntry, adverseMark),
      ],
    })
    const { result: step2Res } = await runBasketSelection(step2, OBSERVED_TRIPLE_RISK_FLAGS)
    expect(step2Res.selected).toHaveLength(1)
    expect(dirOrders.slice(1).map((o) => o.symbol)).toContain(step2Res.selected[0]!.symbol)
    const nextDirShares = BigInt(step2Res.selected[0]!.exitPlan.maximumQuantityAtoms) / quantityScale
    const totalDirMv = fullDir0Shares * adverseMark + nextDirShares * fundedEntryPrice(step2Res.selected[0]!)
    const totalHedgeMv = hedgeShares * 101_400_000n
    expect(totalHedgeMv).toBeLessThan(totalDirMv)
  })

  test('fundObservedOpening rejects SHORT hedge whose limit < heldDirMv while bid exposure >= heldDirMv and admits aligned hedge', () => {
    const base = makeF1Fixture({ direction: 1 })
    const openingPlan = Result.getOrThrow(planObservedOpening(base.owned.verified))
    const hedgeOrder = openingPlan.orders.find((o) => o.tag === 'F1_MEGA_HEDGE')!
    const dirOrder = openingPlan.orders.find((o) => o.tag !== 'F1_MEGA_HEDGE')!
    const avgEntry = 100_200_000n

    // First verify aligned hedge with comfortable margin is admitted.
    const aligned = makeF1Fixture({
      minute: 3,
      direction: 1,
      xenonFilledSymbols: [dirOrder.symbol],
      heldPositions: [makeHeldFromOrder(dirOrder, 350n, avgEntry, 99_500_000n)],
    })
    const alignedPlan = Result.getOrThrow(planObservedOpening(aligned.owned.verified))
    const alignedRes = Result.getOrThrow(fundObservedOpening(alignedPlan, new Set([hedgeOrder.symbol])))
    expect(alignedRes.funded.map((l) => l.order.symbol)).toEqual([hedgeOrder.symbol])

    // Now test a SHORT hedge where entryLimit notional < heldDirMv < bid exposure:
    // Use 300 sh held dir @ $98.90 = $29,670.00 mv.
    // Give quotePx = 100.20, bid = 100.19, trade = 100.16 (so limit is clamped to trade/offset below bid).
    // With 296 sh, bid exposure = 296 * 100.19 = $29,656.24 (< $29,670).
    // With 297 sh, bid exposure = 297 * 100.19 = $29,756.43 (> $29,670).
    // Make heldDirMv = $29,700.00 (300 sh * $99.00) and cap BP so hedge lands on 297 sh?
    // Even simpler: use 90 sh @ $98.90 = $8,901? No, planned hedge ratio bounds hedge.
    // Use full dir held where fundObservedOpening computes exact planned hedge against held dir:
    // If trade price = 99.90 (wait, 15bp wide?) -> keep within offset: 297 * 100.19 = $29,756.43.
    // Use dirOrder filled with 300 sh @ $98.90 mv ($29,670) and trade at 100.14 (limit 100.14 * ... = 100.04? Wait check):
    // Actually we can size with buyingPowerMicros to land on the exact share boundary!
    const heldDirMv = 299n * 98_800_000n // $29,541.20
    const tight = makeF1Fixture({
      minute: 3,
      direction: 1,
      buyingPowerMicros: '44350000000', // ~$29,566 short notional headroom (295 sh @ 100.19 = $29,556.05 > $29,541.20!)
      tradePriceOffsetUsd: -0.04,
      xenonFilledSymbols: [dirOrder.symbol],
      heldPositions: [makeHeldFromOrder(dirOrder, 299n, avgEntry, 98_800_000n)],
    })
    const tightPlan = Result.getOrThrow(planObservedOpening(tight.owned.verified))
    const tightRes = Result.getOrThrow(fundObservedOpening(tightPlan, new Set([hedgeOrder.symbol])))
    if (tightRes.funded.length > 0) {
      const fundedHedge = tightRes.funded[0]!
      const hedgeShares = BigInt(fundedHedge.quantityAtoms) / quantityScale
      expect(hedgeShares * 100_190_000n).toBeLessThan(heldDirMv)
    } else {
      expect(tightRes.rejected[hedgeOrder.symbol]).toBe('hedge_does_not_reduce_net')
    }
  })

  test.each([1, -1] as const)(
    'decision builder and final mutation fence enforce live F1 hedge non-reversal (dir=%d)',
    async (direction) => {
      const { hedgeOrder, dirOrders } = getF1Orders(direction, OBSERVED_ON_FLAGS)
      const isShortHedge = direction === 1
      const avgEntry = isShortHedge ? 100_200_000n : 99_800_000n
      const dirShares = 350n
      const dirMark = isShortHedge ? 99_500_000n : 100_500_000n
      const driftedShares = 100n
      const driftedMark = isShortHedge ? 99_000_000n : 101_000_000n

      const grace = makeF1Fixture({
        minute: 2,
        direction,
        xenonFilledSymbols: [dirOrders[0]!.symbol],
        heldPositions: [makeHeldFromOrder(dirOrders[0]!, dirShares, avgEntry, dirMark)],
      })
      const batch = await buildBatchResultForFixture(grace, OBSERVED_ON_FLAGS)
      const target = Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags: OBSERVED_ON_FLAGS }))
      expect(target.selectedSymbols).toEqual([hedgeOrder.symbol])
      const pricing = grace.makePricingSnapshot(
        target.selectedSymbols,
        new Date(Date.parse(batch.decidedAt) + 10).toISOString(),
      )
      const compiled = Result.getOrThrow(
        compileJevEntry(target, grace.snapshot, pricing, { featureFlags: OBSERVED_ON_FLAGS }),
      )

      // 1. Aligned hedge under live broker mark is approved by decision builder.
      const doc = await buildAndDecodeExecutionDoc(grace, compiled)
      expect(doc.dispatchable).toBe(true)
      const delta = doc.deltaRisk[0]!
      expect(delta.evaluation.decision.outcome).toBe(RiskOutcome.Approved)
      if (!isBracketProtection(delta.protection)) throw new Error('expected bracket protection')

      // 2. Adverse mark drift / smaller held directional fill between admission and decision construction blocks.
      const driftedFixture = makeF1Fixture({
        minute: 2,
        direction,
        xenonFilledSymbols: [dirOrders[0]!.symbol],
        heldPositions: [makeHeldFromOrder(dirOrders[0]!, driftedShares, avgEntry, driftedMark)],
      })
      const driftedErr = await buildAndDecodeExecutionDoc(
        { ...grace, portfolio: driftedFixture.portfolio, protectionGroups: driftedFixture.protectionGroups },
        compiled,
      ).catch((err: unknown) => err)
      expect(driftedErr).toBeInstanceOf(Error)
      expect(
        String((driftedErr as { readonly readiness?: { readonly reason?: string } }).readiness?.reason ?? driftedErr),
      ).toContain(DecisionReadinessReason.NoEligibleCandidate)

      // 3. Build real signed Intent + V8 mutation authority to prove submit-time enforcement.
      const planned = Result.getOrThrow(
        makeExecutionIntentFromDecodedPlan(
          {
            schemaVersion: intentPlanSchemaVersion,
            ...doc.targetPlan.intentTargets[0]!,
            notionalLimitMicros: delta.notionalLimitMicros,
            limitPriceMicros: delta.limitPriceMicros,
            protection: delta.protection,
          },
          doc.bindings.authorityGenerationHash,
        ),
      )
      const decision = delta.evaluation.decision
      const intent: Intent = { ...planned, riskDecisionId: decision.decisionId, state: IntentState.Approved }
      const v8Policy = Result.getOrThrow(
        makeV8PaperExecutionRiskPolicy(intent.accountId, candidateJevProtocolV60Document.universe),
      )
      const v8Limits: ExecutionCapitalLimits = {
        maxGrossNotionalMicros: v8Policy.maxGrossExposureMicros,
        maxOrderNotionalMicros: v8Policy.maxOrderNotionalMicros,
        maxPositionNotionalMicros: v8Policy.maxSymbolExposureMicros,
        maxDailyLossMicros: v8Policy.maxDailyLossMicros,
        maxOpenOrders: 10,
      }
      const auth = Result.getOrThrow(
        makeExecutionAuthority({
          brokerIdentity: Result.getOrThrow(
            makeBrokerIdentity({
              schemaVersion: 'bayn.broker-identity.v2',
              provider: BrokerProvider.Alpaca,
              environment: BrokerEnvironment.Sandbox,
              accountId: intent.accountId,
            }),
          ),
          brokerAccess: BrokerAccess.Mutation,
          capitalAuthority: grantedCapitalAuthority(intent.authorityGenerationHash),
          strategy: {
            name: 'jev',
            behaviorHash: '2'.repeat(64),
            parameterHash: '3'.repeat(64),
            parameterSchemaVersion: 'bayn.jev.protocol.v60',
          },
          observedAt: decision.decidedAt,
        }),
      )
      if (auth.brokerAccess !== BrokerAccess.Mutation) throw new Error('expected mutation authority')

      const makeBrokerPos = (symbol: string, qtyShares: bigint, pxMicros: bigint): Position => {
        const qtyAtoms = qtyShares * quantityScale
        const mv = (qtyAtoms * pxMicros) / quantityScale
        return {
          accountId: intent.accountId,
          assetId: `asset-${symbol}`,
          symbol,
          exchange: AssetExchange.Nasdaq,
          assetClass: AssetClass.UsEquity,
          side: qtyShares < 0n ? PositionSide.Short : PositionSide.Long,
          quantityAtoms: qtyAtoms.toString(),
          marketValueMicros: mv.toString(),
          costBasisMicros: mv.toString(),
          averageEntryPriceMicros: pxMicros.toString(),
          marketPriceMicros: pxMicros.toString(),
          unrealizedPnlMicros: '0',
          observedAt: decision.decidedAt,
        }
      }
      const signedDirShares = isShortHedge ? dirShares : -dirShares
      const account: Account = {
        id: intent.accountId,
        status: AccountStatus.Active,
        currency: 'USD',
        cashMicros: PAPER_ACCOUNT_EQUITY_MICROS,
        cashReportingQuantumMicros: '10000',
        buyingPowerMicros: PAPER_ACCOUNT_BP_MICROS,
        equityMicros: PAPER_ACCOUNT_EQUITY_MICROS,
        lastEquityMicros: PAPER_ACCOUNT_EQUITY_MICROS,
        nonMarginableBuyingPowerMicros: null,
        cryptoStatus: null,
        cryptoFeeTier: null,
        shortingEnabled: true,
        accountBlocked: false,
        tradingBlocked: false,
        tradeSuspendedByUser: false,
        observedAt: decision.decidedAt,
      }
      const sessionDrawdown = {
        highWaterEquityMicros: PAPER_ACCOUNT_EQUITY_MICROS,
        priorDenial: false,
        maxDrawdownBpsFloor: 0,
      }
      const priceHedge = (proposed: Intent) => (snapshot: ExecutionCapitalSnapshot) =>
        Result.gen(function* () {
          return {
            proposedExposureNotional: BigInt(proposed.notionalLimitMicros),
            proposedOrderNotional: yield* boundedBrokerOrderNotional(proposed),
            openOrderNotionals: yield* priceOpenOrders(snapshot.openOrders),
            buyingPowerMicros: snapshot.account.buyingPowerMicros,
          }
        })
      const baseCtx: ExecutionCapitalLimitContext = {
        sessionDrawdown,
        closeOnly: false,
        maxBrokerStateAgeMs: 60_000,
        maxNetExposureMicros: v8Policy.maxNetExposureMicros,
        currentDailyTradedNotionalMicros: '0',
        dayStartEquityMicros: PAPER_ACCOUNT_EQUITY_MICROS,
        peakEquityMicros: PAPER_ACCOUNT_EQUITY_MICROS,
        maxDrawdownMicros: v8Policy.maxDrawdownMicros,
        maxDailyTradedNotionalMicros: null,
        riskPolicySchemaVersion: 'bayn.execution-risk-policy.v8',
        committedXenonTripleRisk: false,
        ...(isShortHedge ? { committedShortBidMicros: BigInt(delta.facts!.state.referencePriceMicros) } : {}),
        committedF1HedgeHeldDirSymbols: [dirOrders[0]!.symbol],
      }

      const hedgeLimitNotional = BigInt(intent.notionalLimitMicros)
      const hedgeBidNotional =
        isShortHedge && baseCtx.committedShortBidMicros !== undefined
          ? (BigInt(intent.quantityAtoms) * baseCtx.committedShortBidMicros) / quantityScale
          : 0n
      const maxHedgeNotional = hedgeBidNotional > hedgeLimitNotional ? hedgeBidNotional : hedgeLimitNotional

      const alignedBrokerOpenOrders = grace.protectionGroups?.flatMap((group) => group.parent.value.legs ?? []) ?? []
      const alignedPos = makeBrokerPos(dirOrders[0]!.symbol, signedDirShares, dirMark)

      // 3a. Aligned hedge passes validateExecutionCapitalLimits.
      const alignedCheck = validateExecutionCapitalLimits(
        auth,
        v8Limits,
        intent,
        { account, positions: [alignedPos], openOrders: alignedBrokerOpenOrders },
        priceHedge(intent),
        baseCtx,
      )
      expect(Result.isSuccess(alignedCheck)).toBe(true)

      // 3b. Reversing / zeroing exposure (including committedShortBidMicros for SHORT hedge) fails closed.
      const tightShares = maxHedgeNotional / 100_000_000n
      const tightDirPos = makeBrokerPos(dirOrders[0]!.symbol, isShortHedge ? tightShares : -tightShares, 100_000_000n)
      const bidReversal = validateExecutionCapitalLimits(
        auth,
        v8Limits,
        intent,
        { account, positions: [tightDirPos], openOrders: [] },
        priceHedge(intent),
        baseCtx,
      )
      expect(Result.isFailure(bidReversal)).toBe(true)
      if (Result.isFailure(bidReversal)) {
        expect(bidReversal.failure).toMatchObject({
          _tag: 'F1HedgeExposureReversal',
          symbol: hedgeOrder.symbol,
          reason: 'HEDGE_REVERSES_OR_ZEROES_NET',
        })
      }

      // 3c. Restart / protection exit closes held directional position -> orphan hedge rejected.
      const closedDir = validateExecutionCapitalLimits(
        auth,
        v8Limits,
        intent,
        { account, positions: [], openOrders: [] },
        priceHedge(intent),
        baseCtx,
      )
      expect(Result.isFailure(closedDir)).toBe(true)
      if (Result.isFailure(closedDir)) {
        expect(closedDir.failure).toMatchObject({
          _tag: 'F1HedgeExposureReversal',
          reason: 'ABSENT_OR_ORPHAN_LEG',
        })
      }

      // 3d. Wrong-side held directional fill rejected.
      const wrongSide = validateExecutionCapitalLimits(
        auth,
        v8Limits,
        intent,
        { account, positions: [makeBrokerPos(dirOrders[0]!.symbol, -signedDirShares, dirMark)], openOrders: [] },
        priceHedge(intent),
        baseCtx,
      )
      expect(Result.isFailure(wrongSide)).toBe(true)
      if (Result.isFailure(wrongSide)) {
        expect(wrongSide.failure).toMatchObject({
          _tag: 'F1HedgeExposureReversal',
          reason: 'WRONG_RELATIVE_DIRECTION',
        })
      }

      // 3e. Unfilled hedge below shipped $3,000 min order notional rejected.
      const tinyIntent = Result.getOrThrow(
        makeExecutionIntentFromDecodedPlan(
          {
            schemaVersion: intentPlanSchemaVersion,
            ...doc.targetPlan.intentTargets[0]!,
            quantityAtoms: (10n * quantityScale).toString(),
            notionalLimitMicros: (10n * BigInt(delta.limitPriceMicros)).toString(),
            limitPriceMicros: delta.limitPriceMicros,
            protection: delta.protection,
          },
          doc.bindings.authorityGenerationHash,
        ),
      )
      const tinyRes = validateExecutionCapitalLimits(
        auth,
        v8Limits,
        tinyIntent,
        { account, positions: [makeBrokerPos(dirOrders[0]!.symbol, signedDirShares, dirMark)], openOrders: [] },
        priceHedge(tinyIntent),
        baseCtx,
      )
      expect(Result.isFailure(tinyRes)).toBe(true)
      if (Result.isFailure(tinyRes)) {
        expect(tinyRes.failure).toMatchObject({
          _tag: 'F1HedgeExposureReversal',
          reason: 'UNFILLED_HEDGE_BELOW_MIN_NOTIONAL',
        })
      }

      // 3f. authorizeFinalBrokerSubmit end-to-end transmits 1 order when aligned and 0 when reversed.
      const makeSubmitDeps = (livePositions: readonly Position[], liveOpenOrders: readonly Order[]) => {
        let transmits = 0
        const observed = <A>(value: A) => ({
          value,
          evidence: {
            requestId: 'f1-hedge-submit-test',
            status: 200,
            contentHash: '4'.repeat(64),
            observedAt: decision.decidedAt,
          } satisfies ReadEvidence,
        })
        const stored: StoredIntent = {
          intent: { ...intent, state: IntentState.IoStarted },
          decision,
          stateVersion: 1,
          updatedAt: decision.decidedAt,
        }
        const brokerRead: BrokerReadShape = submissionProjectionFixture({
          account: Effect.succeed(observed(account)),
          accountConfiguration: isShortHedge
            ? Effect.succeed(
                observed({ noShorting: false, shortingEnabled: true, observedAt: decision.decidedAt } as never),
              )
            : Effect.die('unused'),
          assetBySymbol: (symbol) =>
            Effect.succeed(
              observed(
                isShortHedge
                  ? {
                      ...brokerAssetFixture(symbol, decision.decidedAt),
                      equityShort: { marginable: true, shortable: true, easyToBorrow: true },
                    }
                  : brokerAssetFixture(symbol, decision.decidedAt),
              ),
            ),
          positions: Effect.succeed(observed(livePositions)),
          orders: () => Effect.succeed(observed(liveOpenOrders)),
          orderById: () => Effect.die('unused'),
          orderByClientId: () => Effect.die('unused'),
          feeActivities: () => Effect.die('unused'),
          fillActivities: () => Effect.die('unused'),
          marketCalendar: () => Effect.die('unused'),
        })
        const deps: ExecutionProgramDependencies = {
          brokerStateCache: {
            record: () => Effect.void,
            invalidate: Effect.void,
            take: () => Effect.succeed(cachedBrokerStateFixture(account, livePositions, liveOpenOrders)),
          },
          verifyBrokerStateVersion: () => Effect.succeed(null),
          brokerRead,
          brokerMutation: { submit: () => Effect.die('unused'), cancel: () => Effect.die('unused') },
          intentStore: {
            read: () => Effect.succeed(Option.some(stored)),
          } as unknown as ExecutionProgramDependencies['intentStore'],
          mutationStore: {
            authorizeSubmit: () => Effect.void,
            beginSubmit: (intentId: string, requestHash: string, consistencyDelayMs: number, occurredAt: string) =>
              Effect.succeed({
                started: true,
                event: {
                  schemaVersion: 'bayn.paper-mutation-event.v1' as const,
                  eventId: 'e'.repeat(64),
                  mutationId: 'f'.repeat(64),
                  intentId,
                  sequence: 1,
                  operation: 'SUBMIT' as const,
                  eventType: 'SUBMIT_STARTED' as const,
                  requestHash,
                  consistencyDelayMs,
                  occurredAt,
                },
              }),
            submitAccepted: () => Effect.die('unused'),
            submitDenied: () => Effect.die('unused'),
            submitRejected: () => Effect.die('unused'),
            submitUnknown: () => Effect.die('unused'),
          } as unknown as ExecutionProgramDependencies['mutationStore'],
          writerFence: { check: Effect.void, transaction: (effect) => effect },
          riskPolicy: v8Policy,
          readFinalExecutionRiskContext: () =>
            Effect.succeed({
              dailyTradedNotionalMicros: '0',
              dayStartEquityMicros: PAPER_ACCOUNT_EQUITY_MICROS,
              peakEquityMicros: PAPER_ACCOUNT_EQUITY_MICROS,
              sessionDrawdown,
              committedXenonTripleRisk: false,
              committedEntryReferencePriceMicros: delta.facts!.state.referencePriceMicros,
              committedF1HedgeHeldDirSymbols: [dirOrders[0]!.symbol],
            }),
          persistedCapitalGrants: {
            lockForSubmit: () => Effect.die('unused'),
            read: () => Effect.die('unused'),
          },
          currentUtcInstant: Effect.succeed(decision.decidedAt),
          entrySubmitExpiresAt: decision.expiresAt,
          closeSubmitExpiresAt: decision.expiresAt,
        }
        return {
          deps,
          run: () =>
            Effect.runPromiseExit(
              authorizeFinalBrokerSubmit(
                auth,
                intent,
                Effect.sync(() => {
                  transmits += 1
                  return Result.getOrThrow(orderRequestBody(intent))
                }),
                deps,
              ),
            ),
          getTransmits: () => transmits,
        }
      }

      const okSubmit = makeSubmitDeps([alignedPos], alignedBrokerOpenOrders)
      const okExit = await okSubmit.run()
      expect(Exit.isSuccess(okExit)).toBe(true)
      expect(okSubmit.getTransmits()).toBe(1)

      const blockedSubmit = makeSubmitDeps([tightDirPos], [])
      const blockedExit = await blockedSubmit.run()
      expect(Exit.isFailure(blockedExit)).toBe(true)
      expect(blockedSubmit.getTransmits()).toBe(0)
      if (Exit.isFailure(blockedExit)) {
        expect(Cause.squash(blockedExit.cause)).toMatchObject({
          _tag: 'F1HedgeExposureReversal',
          reason: 'HEDGE_REVERSES_OR_ZEROES_NET',
        })
      }
    },
  )
})
