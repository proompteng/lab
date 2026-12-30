import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { regularEquitySessions } from '../market-hours'
import { quantityScale } from '../quantity'
import { normalizeSnapshot } from '../reconciliation/broker-normalization'
import { normalizationFixture } from '../reconciliation/broker-normalization.test-support'
import { OrderSide as BrokerOrderSide, OrderStatus as BrokerOrderStatus } from '../broker/alpaca/model'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { entryCapacity } from './entry-capacity'
import { makeJevObservation, ownJevObservation } from './observation'
import { decodeJevPortfolio, JevPurpose } from './portfolio'
import { candidateJevProtocolV60Document } from './protocol'
import { v60EquityPolicyHash } from './protocol-schema'
import { makeV59Response, v59SessionFixture } from './v59-xenon-cutover.test-support'
import { selectFundedXenonBasket } from './xenon-basket'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from './native.test-support'
import {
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
    bidPrice: Number((px - 0.01).toFixed(2)),
    askPrice: Number((px + 0.01).toFixed(2)),
    bidSize: 5_000,
    askSize: 5_000,
  }))
  const rawTrades = raw.trades.map((trade) => ({ ...trade, price: Number(px.toFixed(2)) }))
  const { snapshot } = streamingFixtureFromRaw({ ...raw, bars: rawBars, quotes: rawQuotes, trades: rawTrades }, query)
  const baseSession = v59SessionFixture(query.candidateSymbols, accountId, observedAt, openMs, true, true)
  const xenonHistory = baseSession.xenonHistory.map((day, i) => ({
    ...day,
    symbols: perSymbol((symbol) => {
      // Deterministic non-degenerate varying returns per symbol so covariance matrix is well-conditioned.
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
  return {
    observation,
    owned,
    snapshot,
    protocol,
    observedAt,
    origin: originatingXenonDecisionMinute(minute, 2, document) ?? 1,
  }
}

describe('V60 F1 neutral-risk integration and partial-fill non-reversal', () => {
  test('preserves v60EquityPolicyHash unchanged (no incompatible smuggling under V60)', () => {
    expect(v60EquityPolicyHash).toBe('1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab')
  })

  test('adverse mark drop on partial directional fill prevents unfilled hedge from reversing net direction', async () => {
    const initial = makeF1Fixture({ direction: 1 })
    const plan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(initial.owned.verified, { graceMinutes: 2, featureFlags: OBSERVED_ON_FLAGS }),
    )
    const hedgeOrder = plan.fullOriginatingOrders.find(
      (o): o is Extract<typeof o, { readonly action: 'ENTER' }> => o.action === 'ENTER' && o.tag === 'F1_MEGA_HEDGE',
    )!
    const dirOrders = plan.fullOriginatingOrders.filter(
      (o): o is Extract<typeof o, { readonly action: 'ENTER' }> => o.action === 'ENTER' && o.tag !== 'F1_MEGA_HEDGE',
    )
    // Partial fill: 100 sh filled at $100.20 ($10,020 fill notional) whose current mark dropped to $98.00 ($9,800 mv)
    // Wait: make the adverse mark drop sharp enough to expose fill-vs-mark discrepancy against unscaled hedge.
    // 100 sh @ $100.20 entry, current mark $98.80 (above stop $98.69): mv = $9,880.
    // With 2 remaining dir legs vetoed by Jev, if hedge were scaled only by entry notional ($10,020)
    // it would be larger than $9,880 if hedge > dir, or larger than proportional mark ratio.
    const grace = makeF1Fixture({
      minute: 2,
      direction: 1,
      xenonFilledSymbols: [dirOrders[0]!.symbol],
      heldPositions: [
        {
          symbol: dirOrders[0]!.symbol,
          quantityAtoms: (100n * quantityScale).toString(),
          averageEntryPriceMicros: '100200000',
          marketPriceMicros: '98800000',
          stopPriceMicros: dirOrders[0]!.bracketMicros.stopPriceMicros.toString(),
          stopLimitPriceMicros: dirOrders[0]!.bracketMicros.stopLimitPriceMicros.toString(),
          profitLimitPriceMicros: '115000000',
        },
      ],
    })
    const gracePlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(grace.owned.verified, { graceMinutes: 2, featureFlags: OBSERVED_ON_FLAGS }),
    )
    const batch = await buildBatchResultForFixture(grace, OBSERVED_ON_FLAGS, {
      responseFor: (sym, req) =>
        makeV59Response(
          req,
          sym === dirOrders[1]!.symbol || sym === dirOrders[2]!.symbol ? { brokenTape: 0.95 } : undefined,
        ),
    })
    const lookup = (symbol: string) => {
      const request = batch.requestsBySymbol.get(symbol)
      const rawResponse = batch.responsesBySymbol.get(symbol)
      return request && rawResponse ? { request, rawResponse } : undefined
    }
    const capacity = entryCapacity(grace.owned.verified, { featureFlags: OBSERVED_ON_FLAGS })!
    const funded = Result.getOrThrow(
      selectFundedXenonBasket(grace.owned.verified, capacity, gracePlan, lookup, { featureFlags: OBSERVED_ON_FLAGS }),
    )
    if (funded.selected.length > 0) {
      const sel = funded.selected[0]!
      expect(sel.symbol).toBe(hedgeOrder.symbol)
      const shares = BigInt(sel.exitPlan.maximumQuantityAtoms) / quantityScale
      const levels = sel.exitPlan.levels
      const entryPx = BigInt(
        'minimumEntryPriceMicros' in levels ? levels.minimumEntryPriceMicros : levels.maximumEntryPriceMicros,
      )
      const hedgeNotional = shares * entryPx
      const heldMv = 100n * 98_800_000n
      expect(hedgeNotional).toBeLessThan(heldMv)
    }
    // Check that when partial directional fill is scaled at mark value, baseline hedge scaling is strictly bounded.
    // Specifically: test with full-size 360sh filled dir ($35,568 mv) where ALL dir legs are held (only hedge pending)
    // and verify the planned hedge scales down proportionally to mark ($98.80) rather than fill ($100.20).
    const fullDirGrace = makeF1Fixture({
      minute: 2,
      direction: 1,
      xenonFilledSymbols: [dirOrders[0]!.symbol],
      heldPositions: [
        {
          symbol: dirOrders[0]!.symbol,
          quantityAtoms: (350n * quantityScale).toString(),
          averageEntryPriceMicros: '100200000',
          marketPriceMicros: '98800000',
          stopPriceMicros: dirOrders[0]!.bracketMicros.stopPriceMicros.toString(),
          stopLimitPriceMicros: dirOrders[0]!.bracketMicros.stopLimitPriceMicros.toString(),
          profitLimitPriceMicros: '115000000',
        },
      ],
    })
    const fullDirPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fullDirGrace.owned.verified, {
        graceMinutes: 2,
        featureFlags: OBSERVED_ON_FLAGS,
      }),
    )
    const fullDirBatch = await buildBatchResultForFixture(fullDirGrace, OBSERVED_ON_FLAGS)
    const fullDirLookup = (symbol: string) => {
      const request = fullDirBatch.requestsBySymbol.get(symbol)
      const rawResponse = fullDirBatch.responsesBySymbol.get(symbol)
      return request && rawResponse ? { request, rawResponse } : undefined
    }
    const fullDirCap = entryCapacity(fullDirGrace.owned.verified, { featureFlags: OBSERVED_ON_FLAGS })!
    const fullDirFunded = Result.getOrThrow(
      selectFundedXenonBasket(fullDirGrace.owned.verified, fullDirCap, fullDirPlan, fullDirLookup, {
        featureFlags: OBSERVED_ON_FLAGS,
      }),
    )
    expect(fullDirFunded.selected).toHaveLength(1)
    expect(fullDirFunded.selected[0]!.symbol).toBe(hedgeOrder.symbol)
    const fullHedgeShares = BigInt(fullDirFunded.selected[0]!.exitPlan.maximumQuantityAtoms) / quantityScale
    // Held fill notional = 350 * 100.20 = $35,070; held exposure = 350 * 98.80 = $34,580.
    // Planned dir = ~$108k => hedge ratio ~0.31. Under mark-bounded scaling, max hedge scales by min(fill, mv)/planned!
    // Verify the exact bound: hedgeShares * entryLimit <= floor(heldMv * hedgePlanned / dirPlanned)
    const fullLevels = fullDirFunded.selected[0]!.exitPlan.levels
    const fullEntryPx = BigInt(
      'minimumEntryPriceMicros' in fullLevels ? fullLevels.minimumEntryPriceMicros : fullLevels.maximumEntryPriceMicros,
    )
    const fullPlannedDir = dirOrders.reduce((s, o) => s + o.notionalMicros, 0n)
    const markScaledCapMicros = (350n * 98_800_000n * hedgeOrder.notionalMicros) / fullPlannedDir
    expect(fullHedgeShares * fullEntryPx).toBeLessThanOrEqual(markScaledCapMicros)
  })

  test('xenon-signals threads f1AllocationMode neutral_risk inside V8 gross envelope and leaves default unchanged', () => {
    const fixture = makeF1Fixture({ direction: 1 })
    const defaultPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fixture.owned.verified, {
        graceMinutes: 2,
        featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
      }),
    )
    const neutralPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fixture.owned.verified, {
        graceMinutes: 2,
        featureFlags: OBSERVED_TRIPLE_RISK_FLAGS,
        f1AllocationMode: 'neutral_risk',
      }),
    )
    expect(neutralPlan.fullOriginatingOrders.length).toBe(defaultPlan.fullOriginatingOrders.length)
    const neutralGross = neutralPlan.fullOriginatingOrders.reduce(
      (s, o) => s + (o.action === 'ENTER' ? o.notionalUsd : 0),
      0,
    )
    expect(neutralGross).toBeLessThanOrEqual(278_717.01)
    expect(neutralPlan.fullOriginatingOrders.map((o) => (o.action === 'ENTER' ? o.notionalMicros : 0n))).not.toEqual(
      defaultPlan.fullOriginatingOrders.map((o) => (o.action === 'ENTER' ? o.notionalMicros : 0n)),
    )
  })
})
