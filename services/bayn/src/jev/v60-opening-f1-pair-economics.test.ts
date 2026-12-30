import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { RiskOutcome } from '../execution/contracts'
import type { BaynFeatureFlags } from '../feature-flags'
import { quantityScale } from '../quantity'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { regularEquitySessions } from '../market-hours'
import { decideJevEntry } from './decision'
import { entryCapacity } from './entry-capacity'
import { makeJevObservation, ownJevObservation } from './observation'
import { fundObservedOpening, planObservedOpening } from './observed-opening'
import { decodeJevPortfolio, JevPurpose } from './portfolio'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import { candidateJevProtocolV60Document } from './protocol'
import { compileJevEntry, jevPricingQuery } from './runtime'
import { v52CandidateSymbols } from './v47-equity-policy'
import { makeV59Response, v59SessionFixture } from './v59-xenon-cutover.test-support'
import { selectFundedXenonBasket } from './xenon-basket'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from './native.test-support'
import {
  buildAndDecodeExecutionDoc,
  buildBatchResultForFixture,
  makeScaleFixture,
  OBSERVED_ON_FLAGS,
  OBSERVED_TRIPLE_RISK_FLAGS,
  PAPER_ACCOUNT_BP_MICROS,
  PAPER_ACCOUNT_EQUITY_MICROS,
  type HeldPositionSpec,
} from './xenon-risk.test-support'
import { evaluateXenonPlanWithFullBasket, originatingXenonDecisionMinute } from './xenon-signals'
import { normalizeSnapshot } from '../reconciliation/broker-normalization'
import { normalizationFixture } from '../reconciliation/broker-normalization.test-support'
import { OrderSide as BrokerOrderSide, OrderStatus as BrokerOrderStatus } from '../broker/alpaca/model'
import { reconciledStateHash } from '../reconciliation/broker-model'

const clusterSymbols = (cluster: ReturnType<typeof portfolioRiskClusterForSymbol>) =>
  v52CandidateSymbols.filter((symbol) => portfolioRiskClusterForSymbol(symbol) === cluster)

const megacaps = clusterSymbols('MEGACAP_TECH')
const semis = clusterSymbols('SEMICONDUCTORS')
const etfs = clusterSymbols('BROAD_INDEX')

const makeOpeningFixture = (options?: {
  readonly minute?: number
  readonly direction?: 1 | -1
  readonly defaultObBps?: number
  readonly obBpsOverrides?: Readonly<Record<string, number>>
  readonly halfSpreadUsd?: number
  readonly halfSpreadOverrides?: Readonly<Record<string, number>>
  readonly shortAllowed?: boolean
  readonly shortEligibilityOverrides?: Readonly<Record<string, boolean>>
  readonly equityMicros?: string
  readonly buyingPowerMicros?: string
  readonly heldPositions?: readonly HeldPositionSpec[]
  readonly xenonFilledSymbols?: readonly string[]
}) => {
  const minute = options?.minute ?? 1
  const direction = options?.direction ?? 1
  const defaultObBps = options?.defaultObBps ?? direction * 20
  const halfSpreadUsd = options?.halfSpreadUsd ?? 0.01
  const shortAllowed = options?.shortAllowed ?? true
  const document = candidateJevProtocolV60Document
  const { calendar, sessionDate } = streamingFixtureRequest()
  const open = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!.openAt
  const openMs = Date.parse(open)
  const observedAt = new Date(openMs + (minute + 1) * 60_000 + 1_000).toISOString()
  const basePortfolio = xenonOpeningPortfolioAt(observedAt)
  const accountId = basePortfolio.brokerState.account.accountId
  const equityMicros = options?.equityMicros ?? PAPER_ACCOUNT_EQUITY_MICROS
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
  const origin = originatingXenonDecisionMinute(minute, 2, document) ?? 1
  const closeFor = (symbol: string) => {
    const bps =
      options?.obBpsOverrides !== undefined && Object.hasOwn(options.obBpsOverrides, symbol)
        ? options.obBpsOverrides[symbol]!
        : defaultObBps
    return Number((100 * (1 + bps / 10_000)).toFixed(4))
  }
  const rawBars = raw.bars.map((bar) => {
    const barMinute = Math.round((Date.parse(bar.eventAt) - openMs) / 60_000)
    const finalClose = closeFor(bar.symbol)
    const openPx = 100
    const close = barMinute === 0 ? Number(((openPx + finalClose) / 2).toFixed(4)) : finalClose
    const high = Math.max(openPx, close) + 0.05
    const low = Math.min(openPx, close) - 0.05
    return { ...bar, open: openPx, close, high, low, vwap: Number(((high + low) / 2).toFixed(4)), volume: 50_000 }
  })
  const rawQuotes = raw.quotes.map((quote) => {
    const px = Number(closeFor(quote.symbol).toFixed(2))
    const hs =
      options?.halfSpreadOverrides !== undefined && Object.hasOwn(options.halfSpreadOverrides, quote.symbol)
        ? options.halfSpreadOverrides[quote.symbol]!
        : halfSpreadUsd
    return {
      ...quote,
      bidPrice: Number((px - hs).toFixed(2)),
      askPrice: Number((px + hs).toFixed(2)),
      bidSize: 5_000,
      askSize: 5_000,
    }
  })
  const rawTrades = raw.trades.map((trade) => ({ ...trade, price: Number(closeFor(trade.symbol).toFixed(2)) }))
  const { snapshot } = streamingFixtureFromRaw({ ...raw, bars: rawBars, quotes: rawQuotes, trades: rawTrades }, query)
  const baseSession = v59SessionFixture(query.candidateSymbols, accountId, observedAt, openMs, shortAllowed, true)
  const xenonHistory = baseSession.xenonHistory.map((day, i) => ({
    ...day,
    symbols: perSymbol(() => ({
      close: 100 + direction * i,
      volume: 100_000,
      openingDollarVolume2m: 1_000_000,
      rangeBps: 180,
      ...(i === 9
        ? {
            closingBars: Array.from(
              { length: 30 },
              (_, j) =>
                [
                  30 - j,
                  100 + direction * 9,
                  101 + direction * 9,
                  99 + direction * 9,
                  100 + direction * 9,
                  1000,
                ] as const,
            ),
          }
        : {}),
    })),
  }))
  const equityShortEligibility = perSymbol((symbol) => ({
    ...baseSession.equityShortEligibility[symbol]!,
    easyToBorrow:
      options?.shortEligibilityOverrides !== undefined && Object.hasOwn(options.shortEligibilityOverrides, symbol)
        ? options.shortEligibilityOverrides[symbol]!
        : shortAllowed,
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
      const px = Number(closeFor(symbol).toFixed(2))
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
    origin,
    calendar,
    sessionDate,
    protectionGroups: normalizedHeld?.protectionGroups,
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
  priceMicros: bigint,
): HeldPositionSpec => {
  const isShort = order.side === 'SHORT'
  return {
    symbol: order.symbol,
    quantityAtoms: ((isShort ? -shares : shares) * quantityScale).toString(),
    marketPriceMicros: priceMicros.toString(),
    averageEntryPriceMicros: priceMicros.toString(),
    stopPriceMicros: order.bracketMicros.stopPriceMicros.toString(),
    stopLimitPriceMicros: order.bracketMicros.stopLimitPriceMicros.toString(),
    profitLimitPriceMicros: isShort ? '85000000' : '115000000',
  }
}

const buildAllPositiveLookup = async (
  fixture: ReturnType<typeof makeOpeningFixture>,
  featureFlags: BaynFeatureFlags,
  responseFor?: (symbol: string, request: Parameters<typeof makeV59Response>[0]) => unknown,
) => {
  const batch = await buildBatchResultForFixture(
    fixture,
    featureFlags,
    responseFor !== undefined ? { responseFor } : undefined,
  )
  const lookup = (symbol: string) => {
    const request = batch.requestsBySymbol.get(symbol)
    const rawResponse = batch.responsesBySymbol.get(symbol)
    if (request === undefined || rawResponse === undefined) return undefined
    return { request, rawResponse }
  }
  return { batch, lookup }
}

describe('V60 opening F1 pair invariants and safe underfill sizing', () => {
  for (const [label, featureFlags] of [
    ['1x', OBSERVED_ON_FLAGS],
    ['3x', OBSERVED_TRIPLE_RISK_FLAGS],
  ] as const) {
    test.each([1, -1] as const)(
      `no unhedged directional orders when megacap half-spreads exceed 1.5bp or are short-ineligible (dir=%d, ${label})`,
      async (direction) => {
        const wideMegaFixture = makeOpeningFixture({
          direction,
          halfSpreadOverrides: Object.fromEntries(megacaps.map((m) => [m, 0.02])),
        })
        const wideBatch = await buildBatchResultForFixture(wideMegaFixture, featureFlags)
        expect(wideBatch.calledSymbols).toEqual([])
        expect(Result.getOrThrow(decideJevEntry(wideBatch.evidence, { featureFlags })).selectedSymbols).toEqual([])

        if (direction === 1) {
          const ineligibleMegaFixture = makeOpeningFixture({ direction, shortAllowed: false })
          const ineligibleBatch = await buildBatchResultForFixture(ineligibleMegaFixture, featureFlags)
          expect(ineligibleBatch.calledSymbols).toEqual([])
          expect(Result.getOrThrow(decideJevEntry(ineligibleBatch.evidence, { featureFlags })).selectedSymbols).toEqual(
            [],
          )
        }
      },
    )

    test.each([1, -1] as const)(
      `no orphan hedge when all semis (> 1.25bp half-spread) and ETFs are unusable (dir=%d, ${label})`,
      async (direction) => {
        const fixture = makeOpeningFixture({
          direction,
          halfSpreadOverrides: Object.fromEntries([...semis.map((s) => [s, 0.02]), ...etfs.map((e) => [e, 0.25])]),
        })
        const batch = await buildBatchResultForFixture(fixture, featureFlags)
        expect(batch.calledSymbols).toEqual([])
        expect(Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags })).selectedSymbols).toEqual([])
      },
    )

    test(`single borrow-eligible directional short is preserved and funded with rescaled hedge (${label})`, async () => {
      const survivingShort = semis[0]!
      const shortEligibilityOverrides = Object.fromEntries([
        ...megacaps.map((m) => [m, true]),
        ...semis.map((s) => [s, s === survivingShort]),
        ...etfs.map((e) => [e, false]),
      ])
      const fixture = makeOpeningFixture({
        direction: -1,
        shortAllowed: false,
        shortEligibilityOverrides,
      })
      const batch = await buildBatchResultForFixture(fixture, featureFlags)
      expect(batch.calledSymbols.length).toBeGreaterThanOrEqual(2)
      const target = Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags }))
      expect(target.selectedSymbols).toHaveLength(1)
      const pricing = fixture.makePricingSnapshot(
        target.selectedSymbols,
        new Date(Date.parse(batch.decidedAt) + 10).toISOString(),
      )
      const compiled = Result.getOrThrow(compileJevEntry(target, fixture.snapshot, pricing, { featureFlags }))
      const doc = await buildAndDecodeExecutionDoc(fixture, compiled)
      expect(doc.dispatchable).toBe(true)
      expect(doc.deltaRisk[0]?.evaluation.decision.outcome).toBe(RiskOutcome.Approved)
    })

    test.each([1, -1] as const)(
      `held hedge + small partial fill on dir[0] does not shrink remaining directional legs (dir=%d, ${label})`,
      async (direction) => {
        const initial = makeOpeningFixture({ direction, shortAllowed: true })
        const plan = Result.getOrThrow(
          evaluateXenonPlanWithFullBasket(initial.owned.verified, { graceMinutes: 2, featureFlags }),
        )
        const hedgeOrder = plan.fullOriginatingOrders.find(
          (o): o is Extract<typeof o, { readonly action: 'ENTER' }> =>
            o.action === 'ENTER' && o.tag === 'F1_MEGA_HEDGE',
        )!
        const dirOrders = plan.fullOriginatingOrders.filter(
          (o): o is Extract<typeof o, { readonly action: 'ENTER' }> =>
            o.action === 'ENTER' && o.tag !== 'F1_MEGA_HEDGE',
        )
        expect(dirOrders).toHaveLength(3)
        const pxMicros = 100_200_000n
        const hedgeShares = label === '3x' ? 600n : hedgeOrder.notionalMicros / pxMicros
        const smallDirShares = 20n
        const grace = makeOpeningFixture({
          minute: 2,
          direction,
          shortAllowed: true,
          xenonFilledSymbols: [hedgeOrder.symbol, dirOrders[0]!.symbol],
          heldPositions: [
            makeHeldFromOrder(hedgeOrder, hedgeShares, pxMicros),
            makeHeldFromOrder(dirOrders[0]!, smallDirShares, pxMicros),
          ],
        })
        const gracePlan = Result.getOrThrow(
          evaluateXenonPlanWithFullBasket(grace.owned.verified, { graceMinutes: 2, featureFlags }),
        )
        const { lookup } = await buildAllPositiveLookup(grace, featureFlags)
        const capacity = entryCapacity(grace.owned.verified, { featureFlags })!
        const funded = Result.getOrThrow(
          selectFundedXenonBasket(grace.owned.verified, capacity, gracePlan, lookup, { featureFlags }),
        )
        expect(funded.selected).toHaveLength(1)
        const chosenShares = BigInt(funded.selected[0]!.exitPlan.maximumQuantityAtoms) / quantityScale
        expect(chosenShares).toBeGreaterThan(100n)
      },
    )

    test.each([1, -1] as const)(
      `rejects overweight held hedge that zeroes or reverses net exposure (dir=%d, ${label})`,
      async (direction) => {
        const initial = makeOpeningFixture({ direction, shortAllowed: true })
        const plan = Result.getOrThrow(
          evaluateXenonPlanWithFullBasket(initial.owned.verified, { graceMinutes: 2, featureFlags }),
        )
        const hedgeOrder = plan.fullOriginatingOrders.find(
          (o): o is Extract<typeof o, { readonly action: 'ENTER' }> =>
            o.action === 'ENTER' && o.tag === 'F1_MEGA_HEDGE',
        )!
        const dirOrders = plan.fullOriginatingOrders.filter(
          (o): o is Extract<typeof o, { readonly action: 'ENTER' }> =>
            o.action === 'ENTER' && o.tag !== 'F1_MEGA_HEDGE',
        )
        const pxMicros = 100_200_000n
        const overweightHedgeShares = label === '3x' ? 1_400n : 600n
        const grace = makeOpeningFixture({
          minute: 2,
          direction,
          shortAllowed: true,
          xenonFilledSymbols: [hedgeOrder.symbol],
          heldPositions: [makeHeldFromOrder(hedgeOrder, overweightHedgeShares, pxMicros)],
        })
        const gracePlan = Result.getOrThrow(
          evaluateXenonPlanWithFullBasket(grace.owned.verified, { graceMinutes: 2, featureFlags }),
        )
        const { lookup } = await buildAllPositiveLookup(grace, featureFlags, (sym, req) =>
          makeV59Response(
            req,
            sym === dirOrders[0]!.symbol || sym === dirOrders[1]!.symbol ? { brokenTape: 0.95 } : undefined,
          ),
        )
        const capacity = entryCapacity(grace.owned.verified, { featureFlags })!
        const funded = Result.getOrThrow(
          selectFundedXenonBasket(grace.owned.verified, capacity, gracePlan, lookup, { featureFlags }),
        )
        expect(funded.selected).toEqual([])
      },
    )

    test.each([1, -1] as const)(
      `rejects unfilled hedge clipped below shipped $3,000 min notional and admits >= $3,000 reducing hedge (dir=%d, ${label})`,
      async (direction) => {
        const initial = makeOpeningFixture({ direction, shortAllowed: true })
        const plan = Result.getOrThrow(
          evaluateXenonPlanWithFullBasket(initial.owned.verified, { graceMinutes: 2, featureFlags }),
        )
        const hedgeOrder = plan.fullOriginatingOrders.find(
          (o): o is Extract<typeof o, { readonly action: 'ENTER' }> =>
            o.action === 'ENTER' && o.tag === 'F1_MEGA_HEDGE',
        )!
        const dirOrders = plan.fullOriginatingOrders.filter(
          (o): o is Extract<typeof o, { readonly action: 'ENTER' }> =>
            o.action === 'ENTER' && o.tag !== 'F1_MEGA_HEDGE',
        )
        const pxMicros = 100_200_000n
        const filledDirShares = 350n
        // Tiny BP allows ~$500-$2,000 unfilled hedge (< $3,000 shipped minOrderNotionalUsd).
        const tinyBp = hedgeOrder.side === 'SHORT' ? '2000000000' : '1500000000'
        const blockedGrace = makeOpeningFixture({
          minute: 2,
          direction,
          shortAllowed: true,
          buyingPowerMicros: tinyBp,
          xenonFilledSymbols: [dirOrders[0]!.symbol],
          heldPositions: [makeHeldFromOrder(dirOrders[0]!, filledDirShares, pxMicros)],
        })
        const blockedPlan = Result.getOrThrow(
          evaluateXenonPlanWithFullBasket(blockedGrace.owned.verified, { graceMinutes: 2, featureFlags }),
        )
        const { lookup: blockedLookup } = await buildAllPositiveLookup(blockedGrace, featureFlags)
        const blockedCapacity = entryCapacity(blockedGrace.owned.verified, { featureFlags })!
        const blocked = Result.getOrThrow(
          selectFundedXenonBasket(blockedGrace.owned.verified, blockedCapacity, blockedPlan, blockedLookup, {
            featureFlags,
          }),
        )
        expect(blocked.selected).toEqual([])

        // ~$4,000 hedge BP (< 50% of planned ~30.8% ratio against $35k held dir, yet >= $3,000 minOrderNotionalUsd) is admitted.
        const smallValidBp = hedgeOrder.side === 'SHORT' ? '6300000000' : '4200000000'
        const admittedGrace = makeOpeningFixture({
          minute: 2,
          direction,
          shortAllowed: true,
          buyingPowerMicros: smallValidBp,
          xenonFilledSymbols: [dirOrders[0]!.symbol],
          heldPositions: [makeHeldFromOrder(dirOrders[0]!, filledDirShares, pxMicros)],
        })
        const admittedPlan = Result.getOrThrow(
          evaluateXenonPlanWithFullBasket(admittedGrace.owned.verified, { graceMinutes: 2, featureFlags }),
        )
        const { lookup: admittedLookup } = await buildAllPositiveLookup(admittedGrace, featureFlags)
        const admittedCapacity = entryCapacity(admittedGrace.owned.verified, { featureFlags })!
        const admitted = Result.getOrThrow(
          selectFundedXenonBasket(admittedGrace.owned.verified, admittedCapacity, admittedPlan, admittedLookup, {
            featureFlags,
          }),
        )
        expect(admitted.selected).toHaveLength(1)
        expect(admitted.selected[0]!.symbol).toBe(hedgeOrder.symbol)
      },
    )

    test.each([1, -1] as const)(
      `multiple uneven held directional fills scale unfilled hedge to aggregate held directional exposure (dir=%d, ${label})`,
      async (direction) => {
        const initial = makeOpeningFixture({ direction, shortAllowed: true })
        const plan = Result.getOrThrow(
          evaluateXenonPlanWithFullBasket(initial.owned.verified, { graceMinutes: 2, featureFlags }),
        )
        const hedgeOrder = plan.fullOriginatingOrders.find(
          (o): o is Extract<typeof o, { readonly action: 'ENTER' }> =>
            o.action === 'ENTER' && o.tag === 'F1_MEGA_HEDGE',
        )!
        const dirOrders = plan.fullOriginatingOrders.filter(
          (o): o is Extract<typeof o, { readonly action: 'ENTER' }> =>
            o.action === 'ENTER' && o.tag !== 'F1_MEGA_HEDGE',
        )
        const pxMicros = 100_200_000n
        const s0 = 300n
        const s1 = 60n
        const grace = makeOpeningFixture({
          minute: 2,
          direction,
          shortAllowed: true,
          xenonFilledSymbols: [dirOrders[0]!.symbol, dirOrders[1]!.symbol],
          heldPositions: [
            makeHeldFromOrder(dirOrders[0]!, s0, pxMicros),
            makeHeldFromOrder(dirOrders[1]!, s1, pxMicros),
          ],
        })
        const gracePlan = Result.getOrThrow(
          evaluateXenonPlanWithFullBasket(grace.owned.verified, { graceMinutes: 2, featureFlags }),
        )
        const { lookup } = await buildAllPositiveLookup(grace, featureFlags, (sym, req) =>
          makeV59Response(req, sym === dirOrders[2]!.symbol ? { brokenTape: 0.95 } : undefined),
        )
        const capacity = entryCapacity(grace.owned.verified, { featureFlags })!
        const funded = Result.getOrThrow(
          selectFundedXenonBasket(grace.owned.verified, capacity, gracePlan, lookup, { featureFlags }),
        )
        expect(funded.selected).toHaveLength(1)
        expect(funded.selected[0]!.symbol).toBe(hedgeOrder.symbol)
        const hedgeShares = BigInt(funded.selected[0]!.exitPlan.maximumQuantityAtoms) / quantityScale
        const ratio = Number(hedgeShares) / Number(s0 + s1)
        expect(ratio).toBeGreaterThan(0.25)
        expect(ratio).toBeLessThan(0.36)
      },
    )
  }

  test('fundObservedOpening uses basket-only directional exposure when unrelated positions exist and rejects reversed/zero net', () => {
    const base = makeOpeningFixture({ direction: 1, shortAllowed: true })
    const openingPlan = Result.getOrThrow(planObservedOpening(base.owned.verified))
    const hedgeOrder = openingPlan.orders.find((o) => o.tag === 'F1_MEGA_HEDGE')!
    const dirOrder = openingPlan.orders.find((o) => o.tag !== 'F1_MEGA_HEDGE')!
    const unrelatedSymbol =
      v52CandidateSymbols.find(
        (sym) => !openingPlan.orders.some((o) => o.symbol === sym) && portfolioRiskClusterForSymbol(sym) === undefined,
      ) ?? 'TSLA'
    const pxMicros = 100_200_000n

    // Valid basket ($5k SHORT hedge vs $36k LONG dir) with unrelated $20k LONG position held outside basket.
    // Pass the unrelated position into fundObservedOpening via observation so heldNetMicros includes it
    // while basket-only hedge/dir exposure excludes it.
    const heldHedgeOnly = makeOpeningFixture({
      minute: 3,
      direction: 1,
      shortAllowed: true,
      xenonFilledSymbols: [hedgeOrder.symbol],
      heldPositions: [makeHeldFromOrder(hedgeOrder, 50n, pxMicros)],
    })
    const heldHedgePlan = Result.getOrThrow(planObservedOpening(heldHedgeOnly.owned.verified))
    const withUnrelated = makeOpeningFixture({
      minute: 3,
      direction: 1,
      shortAllowed: true,
      xenonFilledSymbols: [hedgeOrder.symbol],
      heldPositions: [
        makeHeldFromOrder(hedgeOrder, 50n, pxMicros),
        {
          symbol: unrelatedSymbol,
          quantityAtoms: (200n * quantityScale).toString(),
          marketPriceMicros: pxMicros.toString(),
          averageEntryPriceMicros: pxMicros.toString(),
          stopPriceMicros: '98500000',
          stopLimitPriceMicros: '98200000',
          profitLimitPriceMicros: '115000000',
        },
      ],
    })
    const admitted = Result.getOrThrow(
      fundObservedOpening({ ...heldHedgePlan, observation: withUnrelated.owned.verified }, new Set([dirOrder.symbol])),
    )
    expect(admitted.funded.map((leg) => leg.order.symbol)).toEqual([dirOrder.symbol])

    // Overweight held hedge reversing net exposure is still rejected.
    const overweight = makeOpeningFixture({
      minute: 3,
      direction: 1,
      shortAllowed: true,
      xenonFilledSymbols: [hedgeOrder.symbol],
      heldPositions: [makeHeldFromOrder(hedgeOrder, 450n, pxMicros)],
    })
    const overweightPlan = Result.getOrThrow(planObservedOpening(overweight.owned.verified))
    const blocked = Result.getOrThrow(fundObservedOpening(overweightPlan, new Set([dirOrder.symbol])))
    expect(blocked.funded).toEqual([])
    expect(blocked.rejected[dirOrder.symbol]).toBe('hedge_does_not_reduce_net')

    // Wrong-side held fill (with valid LONG stop protection so entryCapacity succeeds) is rejected by fundObservedOpening.
    const wrongSide = makeOpeningFixture({
      minute: 3,
      direction: 1,
      shortAllowed: true,
      xenonFilledSymbols: [hedgeOrder.symbol],
      heldPositions: [
        makeHeldFromOrder(
          {
            symbol: hedgeOrder.symbol,
            side: 'LONG',
            bracketMicros: { stopPriceMicros: 98_700_000n, stopLimitPriceMicros: 98_200_000n },
          },
          50n,
          pxMicros,
        ),
      ],
    })
    const wrongSideBlocked = Result.getOrThrow(
      fundObservedOpening({ ...heldHedgePlan, observation: wrongSide.owned.verified }, new Set([dirOrder.symbol])),
    )
    expect(wrongSideBlocked.funded).toEqual([])
    expect(wrongSideBlocked.rejected[dirOrder.symbol]).toBe('wrong_side_fill')

    // Zero-net held hedge (359 sh @ $100.21 === 359 sh NVDA @ $100.21 entry) is rejected as hedge_does_not_reduce_net.
    const zeroNetHedge = makeOpeningFixture({
      minute: 3,
      direction: 1,
      shortAllowed: true,
      xenonFilledSymbols: [hedgeOrder.symbol],
      heldPositions: [makeHeldFromOrder(hedgeOrder, 359n, 100_210_000n)],
    })
    const zeroNetBlocked = Result.getOrThrow(
      fundObservedOpening({ ...heldHedgePlan, observation: zeroNetHedge.owned.verified }, new Set([dirOrder.symbol])),
    )
    expect(zeroNetBlocked.funded).toEqual([])
    expect(zeroNetBlocked.rejected[dirOrder.symbol]).toBe('hedge_does_not_reduce_net')
  })

  test('valid independent P2_MID opportunity executes when opening F1 is no-trade due to wide spreads', async () => {
    const f1 = makeOpeningFixture({ direction: 1, halfSpreadUsd: 0.02 })
    const f1Batch = await buildBatchResultForFixture(f1, OBSERVED_ON_FLAGS)
    expect(f1Batch.calledSymbols).toEqual([])
    expect(
      Result.getOrThrow(decideJevEntry(f1Batch.evidence, { featureFlags: OBSERVED_ON_FLAGS })).selectedSymbols,
    ).toEqual([])

    const p2 = makeScaleFixture({ minute: 60, shortAllowed: false })
    const p2Batch = await buildBatchResultForFixture(p2, OBSERVED_ON_FLAGS)
    expect(p2Batch.calledSymbols.length).toBeGreaterThan(0)
    const p2Target = Result.getOrThrow(decideJevEntry(p2Batch.evidence, { featureFlags: OBSERVED_ON_FLAGS }))
    expect(p2Target.selectedSymbols).toHaveLength(1)
  })

  test('pinned directional fill NVDA with missing megacap quotes preserves originating evidence with zero fresh submissions', () => {
    const pxMicros = 100_200_000n
    const nvdaLong = makeHeldFromOrder(
      {
        symbol: 'NVDA',
        side: 'LONG',
        bracketMicros: { stopPriceMicros: 98_700_000n, stopLimitPriceMicros: 98_200_000n },
      },
      100n,
      pxMicros,
    )
    const fixture = makeOpeningFixture({
      minute: 2,
      direction: 1,
      shortAllowed: true,
      halfSpreadOverrides: Object.fromEntries(megacaps.map((m) => [m, 0.02])),
      xenonFilledSymbols: ['NVDA'],
      heldPositions: [nvdaLong],
    })
    const planned = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fixture.owned.verified, {
        graceMinutes: 2,
        featureFlags: OBSERVED_ON_FLAGS,
        eligibleF1Hedge: () => false,
      }),
    )
    expect(planned.fullOriginatingOrders.map((o) => (o.action === 'ENTER' ? o.symbol : ''))).toEqual(['NVDA'])
    expect(planned.orders).toEqual([])
    expect(planned.featureContexts).toEqual([])
  })

  test('pinned hedge fill with all directional legs blocked by session reentry preserves originating evidence with zero fresh submissions', () => {
    const initial = makeOpeningFixture({ direction: 1, shortAllowed: true })
    const basePlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(initial.owned.verified, { graceMinutes: 2, featureFlags: OBSERVED_ON_FLAGS }),
    )
    const hedgeOrder = basePlan.fullOriginatingOrders.find(
      (o): o is Extract<typeof o, { readonly action: 'ENTER' }> => o.action === 'ENTER' && o.tag === 'F1_MEGA_HEDGE',
    )!
    const pxMicros = 100_200_000n
    const fixture = makeOpeningFixture({
      minute: 2,
      direction: 1,
      shortAllowed: true,
      xenonFilledSymbols: [hedgeOrder.symbol],
      heldPositions: [makeHeldFromOrder(hedgeOrder, 100n, pxMicros)],
    })
    const closedAt = new Date(Date.parse(fixture.snapshot.manifest.rangeEndAt) - 5_000).toISOString()
    const blockedDirs = [...semis, ...etfs].map((symbol) => ({
      symbol,
      side: 'LONG' as const,
      netPnlMicros: '-5000000',
      closedAt,
    }))
    const planned = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fixture.owned.verified, {
        graceMinutes: 2,
        featureFlags: OBSERVED_ON_FLAGS,
        sessionClosedRoundTrips: blockedDirs,
      }),
    )
    expect(planned.fullOriginatingOrders.map((o) => (o.action === 'ENTER' ? o.symbol : ''))).toEqual([
      hedgeOrder.symbol,
    ])
    expect(planned.orders).toEqual([])
    expect(planned.featureContexts).toEqual([])
  })

  test('unpinned opening blocks standalone hedge when all directional legs fail session reentry and rotates reentry-blocked top megacap', () => {
    const fixture = makeOpeningFixture({ direction: 1, shortAllowed: true })
    const basePlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fixture.owned.verified, { graceMinutes: 2, featureFlags: OBSERVED_ON_FLAGS }),
    )
    const topHedge = basePlan.fullOriginatingOrders.find(
      (o): o is Extract<typeof o, { readonly action: 'ENTER' }> => o.action === 'ENTER' && o.tag === 'F1_MEGA_HEDGE',
    )!
    const closedAt = new Date(Date.parse(fixture.snapshot.manifest.rangeEndAt) - 5_000).toISOString()

    // All directional legs blocked by session reentry -> no standalone fresh hedge.
    const noStandalone = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fixture.owned.verified, {
        graceMinutes: 2,
        featureFlags: OBSERVED_ON_FLAGS,
        eligibleF1Hedge: () => true,
        sessionClosedRoundTrips: [...semis, ...etfs].map((symbol) => ({
          symbol,
          side: 'LONG' as const,
          netPnlMicros: '-5000000',
          closedAt,
        })),
      }),
    )
    expect(noStandalone.fullOriginatingOrders).toEqual([])
    expect(noStandalone.orders).toEqual([])

    // Top megacap blocked by session reentry with eligibleF1Hedge provided -> rotates cleanly to another megacap.
    const rotated = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(fixture.owned.verified, {
        graceMinutes: 2,
        featureFlags: OBSERVED_ON_FLAGS,
        eligibleF1Hedge: () => true,
        sessionClosedRoundTrips: [
          {
            symbol: topHedge.symbol,
            side: topHedge.side,
            netPnlMicros: '-5000000',
            closedAt,
          },
        ],
      }),
    )
    const rotatedHedge = rotated.fullOriginatingOrders.find(
      (o): o is Extract<typeof o, { readonly action: 'ENTER' }> => o.action === 'ENTER' && o.tag === 'F1_MEGA_HEDGE',
    )
    expect(rotatedHedge).toBeDefined()
    expect(rotatedHedge!.symbol).not.toBe(topHedge.symbol)
    expect(rotated.orders.some((o) => o.action === 'ENTER' && o.tag === 'F1_MEGA_HEDGE')).toBe(true)
    expect(rotated.orders.some((o) => o.action === 'ENTER' && o.tag !== 'F1_MEGA_HEDGE')).toBe(true)
  })
})
