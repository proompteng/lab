import { describe, expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import { OrderSide as BrokerOrderSide, OrderStatus as BrokerOrderStatus } from '../broker/alpaca/model'
import { RiskOutcome } from '../execution/contracts'
import { defaultBaynFeatureFlags, type BaynFeatureFlags } from '../feature-flags'
import { canonicalHashV1Result } from '../hash'
import { regularEquitySessions } from '../market-hours'
import { quantityScale } from '../quantity'
import { normalizeSnapshot } from '../reconciliation/broker-normalization'
import { normalizationFixture } from '../reconciliation/broker-normalization.test-support'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { decodeExecutionDecisionDocument } from '../shadow-decision-contract'
import type { FundedEntryExitPlan } from '../strategy/funded-exit-plan'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import type { XenonPlannedEnterOrder } from '../strategy/xenon-intraday-core/signals'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { decideJevEntry, JevEntryTargetSchema } from './decision'
import { entryCapacity } from './entry-capacity'
import { JevExitReason, xenonExitCheckpoint } from './exit'
import { jevPositionExitPolicy } from './exit-policy'
import { nativeJevCycleDraft, nativeJevMarketInputs, xenonOpeningPortfolioAt } from './native.test-support'
import { makeJevObservation, ownJevObservation } from './observation'
import { decodeJevPortfolio, JevPurpose, type JevManagedPortfolio } from './portfolio'
import { candidateJevProtocolV59Document, candidateJevProtocolV60Document } from './protocol'
import { isJevProtocolV60 } from './protocol-features'
import { compileJevEntry, jevPricingQuery } from './runtime'
import { v8PaperLimits } from '../risk/paper-limits'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { v59SessionFixture } from './v59-xenon-cutover.test-support'
import { selectFundedXenonBasket } from './xenon-basket'
import {
  buildAndDecodeExecutionDoc,
  buildBatchResultForFixture,
  OBSERVED_TRIPLE_RISK_FLAGS,
  PAPER_ACCOUNT_BP_MICROS,
  PAPER_ACCOUNT_EQUITY_MICROS,
  TRIPLE_RISK_FLAGS,
  type HeldPositionSpec,
} from './xenon-risk.test-support'
import { evaluateXenonPlanWithFullBasket } from './xenon-signals'

const absBigInt = (v: bigint): bigint => (v < 0n ? -v : v)

interface F3FixtureOptions {
  readonly minute?: number
  readonly protocolDocument?: typeof candidateJevProtocolV60Document | typeof candidateJevProtocolV59Document
  readonly equityMicros?: string
  readonly buyingPowerMicros?: string
  readonly cashMicros?: string
  readonly prices?: Readonly<Record<string, number>>
  readonly bar0Closes?: Readonly<Record<string, number>>
  readonly defaultPrice?: number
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
  readonly stopBps?: number
  readonly includeEntryRiskBudget?: boolean
}

const makeF3Fixture = (options: F3FixtureOptions = {}) => {
  const minute = options.minute ?? 1
  const document = options.protocolDocument ?? candidateJevProtocolV60Document
  const { calendar, sessionDate } = streamingFixtureRequest()
  const open = regularEquitySessions(calendar).find((entry) => entry.date === sessionDate)!.openAt
  const openMs = Date.parse(open)
  const observedAt = new Date(openMs + (minute + 1) * 60_000 + 1_000).toISOString()
  const basePortfolio = xenonOpeningPortfolioAt(observedAt)
  const accountId = basePortfolio.brokerState.account.accountId
  const equityMicros = options.equityMicros ?? PAPER_ACCOUNT_EQUITY_MICROS
  const cashMicros = options.cashMicros ?? equityMicros
  const buyingPowerMicros = options.buyingPowerMicros ?? PAPER_ACCOUNT_BP_MICROS
  const defaultPrice = options.defaultPrice ?? 100
  const defaultEasyToBorrow = options.defaultEasyToBorrow ?? true
  const held = options.heldPositions ?? []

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
              quantityAtoms: absBigInt(qty).toString(),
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
            const absQty = absBigInt(qty).toString()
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
      cashMicros,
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
  const includeEntryRiskBudget = options.includeEntryRiskBudget ?? isJevProtocolV60(document)
  const portfolio = Result.getOrThrow(
    decodeJevPortfolio({
      purpose: JevPurpose.Entry,
      brokerState,
      concurrentDisjointPositions: true,
      ...(includeEntryRiskBudget
        ? {
            entryRiskBudget: {
              sessionDrawdown: {
                highWaterEquityMicros: equityMicros,
                maxDrawdownBpsFloor: 0,
                priorDenial: false,
              },
              dayStartEquityMicros: equityMicros,
              peakEquityMicros: equityMicros,
              maxDailyLossMicros: v8PaperLimits.maxDailyLossMicros.toString(),
              maxDrawdownMicros: v8PaperLimits.maxDrawdownMicros.toString(),
              lastEquityMicros: equityMicros,
            },
          }
        : {}),
    }),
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
    const px = priceFor(symbol)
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
    const close = barMinute === 0 ? bar0CloseFor(bar.symbol) : openPx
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
  const rawQuotes = raw.quotes.map((quote) => ({
    ...quote,
    ...quoteFor(quote.symbol),
  }))
  const rawTrades = raw.trades.map((trade) => ({
    ...trade,
    price: Number(priceFor(trade.symbol).toFixed(2)),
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

  const makePricingSnapshot = (
    symbols: readonly string[],
    pricingAt: string,
    overrideQuote?: (symbol: string) => {
      readonly bidPrice: number
      readonly askPrice: number
      readonly bidSize?: number
      readonly askSize?: number
    },
  ) => {
    const pricingQuery = Result.getOrThrow(
      jevPricingQuery(draft, protocol, calendar, pricingAt, symbols, IntradaySnapshotPurpose.EntryPricing),
    )
    const endMs = Date.parse(pricingQuery.rangeEndAt)
    const quotes = symbols.map((symbol) => {
      const q = snapshot.latestQuotes[symbol]!
      const ov = overrideQuote?.(symbol)
      const eventAt = new Date(endMs).toISOString()
      return {
        ...q,
        eventAt,
        ingestedAt: eventAt,
        ...(ov === undefined
          ? {}
          : {
              bidPrice: ov.bidPrice,
              askPrice: ov.askPrice,
              ...(ov.bidSize === undefined ? {} : { bidSize: ov.bidSize }),
              ...(ov.askSize === undefined ? {} : { askSize: ov.askSize }),
            }),
      }
    })
    const trades = symbols.flatMap((symbol) => {
      const t = snapshot.trades.find((entry) => entry.symbol === symbol)!
      const ov = overrideQuote?.(symbol)
      const px =
        ov !== undefined ? Number(((ov.bidPrice + ov.askPrice) / 2).toFixed(2)) : Number(priceFor(symbol).toFixed(2))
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
    calendar,
    sessionDate,
    protectionGroups: normalizedHeld?.protectionGroups,
    makePricingSnapshot,
  }
}

const plannedF3Orders = (fixture: ReturnType<typeof makeF3Fixture>, featureFlags: BaynFeatureFlags) =>
  Result.getOrThrow(
    evaluateXenonPlanWithFullBasket(fixture.owned.verified, { graceMinutes: 2, featureFlags }),
  ).fullOriginatingOrders.filter((o): o is XenonPlannedEnterOrder => o.action === 'ENTER')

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

const executeStep = async (
  fixture: ReturnType<typeof makeF3Fixture>,
  featureFlags: BaynFeatureFlags,
  vetoSymbols?: ReadonlySet<string>,
  overridePricingQuote?: Parameters<ReturnType<typeof makeF3Fixture>['makePricingSnapshot']>[2],
) => {
  const batch = await buildBatchResultForFixture(fixture, featureFlags, vetoSymbols)
  const target = Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags }))
  if (target.selectedSymbols.length === 0) return { batch, target, compiled: undefined, doc: undefined }
  const symbol = target.selectedSymbols[0]!
  const pricing = fixture.makePricingSnapshot(
    [symbol],
    new Date(Date.parse(batch.decidedAt) + 10).toISOString(),
    overridePricingQuote,
  )
  const compiled = Result.getOrThrow(compileJevEntry(target, fixture.snapshot, pricing, { featureFlags }))
  const doc = await buildAndDecodeExecutionDoc(fixture, compiled)
  expect(doc.dispatchable).toBe(true)
  expect(doc.deltaRisk[0]?.evaluation.decision.outcome).toBe(RiskOutcome.Approved)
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
    entryLimitNotionalMicros: shares * entryLimitMicros,
    plan,
  }
}

const makeIsolatedManagedPortfolio = (
  fixture: ReturnType<typeof makeF3Fixture>,
  order: XenonPlannedEnterOrder,
  shares: bigint,
  priceMicros: bigint,
) => {
  const heldSpec = makeHeld(order, shares, priceMicros)
  const heldFixture = makeF3Fixture({
    minute: 21,
    heldPositions: [heldSpec],
    xenonFilledSymbols: [order.symbol],
    prices: { [order.symbol]: Number(priceMicros) / 1_000_000 },
  })
  const state = heldFixture.portfolio.brokerState
  const entryFillOrder = state.orders.find(
    (o) => o.symbol === order.symbol && o.side === (order.side === 'SHORT' ? 'SELL' : 'BUY'),
  )!
  const stopOrder = state.orders.find((o) => o.symbol === order.symbol && o.orderType === 'STOP_LIMIT')!
  const commonLevels = {
    symbol: order.symbol,
    source: { setup: 'XENON_V2D' as const, tag: order.tag, targetBasis: 'PROTECTIVE_BRACKET' as const },
    sourceStartAt: new Date(fixture.openMs).toISOString(),
    sourceEndAt: new Date(fixture.openMs + 120_000).toISOString(),
    maximumHoldingMinutes: 119,
    stopPriceMicros: order.bracketMicros.stopPriceMicros.toString(),
    stopLimitPriceMicros: order.bracketMicros.stopLimitPriceMicros.toString(),
    profitLimitPriceMicros: heldSpec.profitLimitPriceMicros,
    rule: 'source-anchored-complete-plan' as const,
    proposalId: '3'.repeat(64),
  }
  const exitPlan: FundedEntryExitPlan =
    order.side === 'SHORT'
      ? {
          schemaVersion: 'bayn.jev-short-funded-exit-plan.v1',
          levels: {
            ...commonLevels,
            schemaVersion: 'bayn.jev-short-strategy-exit-plan.v1',
            positionSide: 'SHORT',
            minimumEntryPriceMicros: priceMicros.toString(),
          },
          maximumQuantityAtoms: (shares * quantityScale).toString(),
          saleNetProceedsMicros: (shares * priceMicros).toString(),
          collateralMicros: ((shares * priceMicros * 3n + 1n) / 2n).toString(),
          estimatedStopPnlMicros: '-1000000',
          estimatedTargetPnlMicros: '1000000',
        }
      : {
          schemaVersion: 'bayn.jev-funded-exit-plan.v4',
          levels: {
            ...commonLevels,
            schemaVersion: 'bayn.jev-strategy-exit-plan.v4',
            maximumEntryPriceMicros: priceMicros.toString(),
          },
          maximumQuantityAtoms: (shares * quantityScale).toString(),
          acquisitionCostMicros: (shares * priceMicros).toString(),
          estimatedStopNetMicros: (shares * priceMicros - 1_000_000n).toString(),
          estimatedTargetNetMicros: (shares * priceMicros + 1_000_000n).toString(),
        }
  const managed = Result.getOrThrow(
    decodeJevPortfolio({
      purpose: JevPurpose.Manage,
      brokerState: state,
      entryDecisionHash: '4'.repeat(64),
      exitPolicy: jevPositionExitPolicy(fixture.protocol, { [order.symbol]: exitPlan }),
      xenonOpeningEntryOnly: true,
      protectionIntentIds: [stopOrder.intentId!],
      exitRequestedAt: null,
      profitExitRequested: false,
      entryIntentIds: [entryFillOrder.intentId!],
      entryFills: [
        {
          schemaVersion: 'bayn.fill.v2',
          accountId: state.account.accountId,
          fillId: 'fill-1',
          brokerOrderId: entryFillOrder.brokerOrderId,
          clientOrderId: entryFillOrder.clientOrderId,
          intentId: entryFillOrder.intentId!,
          symbol: order.symbol,
          side: entryFillOrder.side,
          quantityAtoms: (shares * quantityScale).toString(),
          priceAtoms: (priceMicros * 1_000n).toString(),
          feeMicros: '0',
          occurredAt: new Date(fixture.openMs + 130_000).toISOString(),
        },
      ],
      entryInventoryDebit: {
        quantityAtoms: '0',
        costBasisMicros: '0',
      },
      protectionDisposals: {
        quantityAtoms: '0',
        costBasisMicros: '0',
      },
    }),
  ) as JevManagedPortfolio
  return { managed, exitPlan, observedAt: new Date(fixture.openMs + 21 * 60_000).toISOString() }
}

describe('V60 F3_W1A post-selection pair dollar matching', () => {
  const flags = TRIPLE_RISK_FLAGS

  test('3x LONG-first partial fill sizes SHORT partner to committed marketValueMicros across mark refreshes without inflating above planned notional', async () => {
    const base = makeF3Fixture()
    const planned = plannedF3Orders(base, flags)
    const longs = planned.filter((o) => o.tag === 'F3_W1A_L')
    const shorts = planned.filter((o) => o.tag === 'F3_W1A_S')
    expect(longs).toHaveLength(2)
    expect(shorts).toHaveLength(2)
    const veto = new Set([longs[1]!.symbol, shorts[1]!.symbol])
    const legL = longs[0]!
    const legS = shorts[0]!
    const entryMicros = 100_000_000n

    // Partial fill of 200 shares ($20k) marked up to $105 ($21k real committed exposure).
    const markUpFixture = makeF3Fixture({
      minute: 2,
      heldPositions: [makeHeld(legL, 200n, entryMicros, 105_000_000n)],
      xenonFilledSymbols: [legL.symbol],
    })
    const markUp = await executeStep(markUpFixture, flags, veto)
    expect(markUp.symbol).toBe(legS.symbol)
    expect(markUp.side).toBe('SHORT')
    expect(markUp.shares).toBe(210n)
    expect(absBigInt(markUp.touchNotionalMicros! - 21_000_000_000n)).toBeLessThanOrEqual(markUp.touchMicros!)
    expect(markUp.plan!.levels.source).toMatchObject({ setup: 'XENON_V2D', tag: 'F3_W1A_S' })
    expect(markUp.plan!.levels.stopPriceMicros).toBe(legS.bracketMicros.stopPriceMicros.toString())

    // Mark down to $98 ($19.6k real committed exposure, staying above the 300bp stop) shrinks partner to 196 shares.
    const markDownFixture = makeF3Fixture({
      minute: 2,
      heldPositions: [makeHeld(legL, 200n, entryMicros, 98_000_000n)],
      xenonFilledSymbols: [legL.symbol],
    })
    const markDown = await executeStep(markDownFixture, flags, veto)
    expect(markDown.symbol).toBe(legS.symbol)
    expect(markDown.shares).toBe(196n)
    expect(absBigInt(markDown.touchNotionalMicros! - 19_600_000_000n)).toBeLessThanOrEqual(markDown.touchMicros!)

    // Unratcheted 620 sh @ $110 carries ~$8.2k mark-to-stop-limit risk (> $3,720.21 400bp session cap):
    // pre-Jev entryCapacity rejects cleanly without calling Jev, and legacy sizing without entryRiskBudget
    // is still rejected by planning's session budget check.
    const overCapInfeasibleFixture = makeF3Fixture({
      minute: 2,
      heldPositions: [makeHeld(legL, 620n, entryMicros, 110_000_000n)],
      xenonFilledSymbols: [legL.symbol],
    })
    expect(entryCapacity(overCapInfeasibleFixture.owned.verified, { featureFlags: flags })).toBeNull()
    expect((await executeStep(overCapInfeasibleFixture, flags, veto)).target.selectedSymbols).toEqual([])
    const overCapLegacyFixture = makeF3Fixture({
      minute: 2,
      includeEntryRiskBudget: false,
      heldPositions: [makeHeld(legL, 620n, entryMicros, 110_000_000n)],
      xenonFilledSymbols: [legL.symbol],
    })
    await expect(executeStep(overCapLegacyFixture, flags, veto)).rejects.toThrow(
      'Remaining session risk budget is exhausted',
    )

    // With a trailed protective stop inside the 400bp session budget, 620 sh @ $110 ($68.2k > planned notional)
    // still caps the SHORT partner at planned notional without inflating.
    const overCapFixture = makeF3Fixture({
      minute: 2,
      heldPositions: [
        {
          ...makeHeld(legL, 620n, entryMicros, 110_000_000n),
          stopPriceMicros: '108500000',
          stopLimitPriceMicros: '108300000',
        },
      ],
      xenonFilledSymbols: [legL.symbol],
    })
    const overCap = await executeStep(overCapFixture, flags, veto)
    expect(overCap.symbol).toBe(legS.symbol)
    expect(overCap.touchNotionalMicros!).toBeLessThanOrEqual(legS.notionalMicros)
    expect(overCap.doc!.dispatchable).toBe(true)
  })

  test('3x SHORT-first partial fill sizes LONG partner to committed marketValueMicros across mark refreshes', async () => {
    const base = makeF3Fixture()
    const planned = plannedF3Orders(base, flags)
    const longs = planned.filter((o) => o.tag === 'F3_W1A_L')
    const shorts = planned.filter((o) => o.tag === 'F3_W1A_S')
    const veto = new Set([longs[1]!.symbol, shorts[1]!.symbol])
    const legL = longs[0]!
    const legS = shorts[0]!

    // Held SHORT 200 sh @ $100 marked down to $102 ($20.4k real committed exposure, safely below 300bp short stop).
    const fixture = makeF3Fixture({
      minute: 2,
      heldPositions: [makeHeld(legS, 200n, 100_000_000n, 102_000_000n)],
      xenonFilledSymbols: [legS.symbol],
    })
    const res = await executeStep(fixture, flags, veto)
    expect(res.symbol).toBe(legL.symbol)
    expect(res.side).toBe('LONG')
    expect(res.shares).toBe(204n)
    expect(absBigInt(res.touchNotionalMicros! - 20_400_000_000n)).toBeLessThanOrEqual(res.touchMicros!)
    expect(res.plan!.levels.source).toMatchObject({ setup: 'XENON_V2D', tag: 'F3_W1A_L' })
  })

  test('unequal shortable depth caps both mega-cap and non-mega-cap (COHR) pairs symmetrically, and denies when short permission is false', async () => {
    // 1. Mega-cap prior1mVolume = 800 shares -> 25% cap = 200 shares ($20k).
    const base = makeF3Fixture()
    const planned = plannedF3Orders(base, flags)
    const longs = planned.filter((o) => o.tag === 'F3_W1A_L')
    const shorts = planned.filter((o) => o.tag === 'F3_W1A_S')
    const veto = new Set([longs[1]!.symbol, shorts[1]!.symbol])
    const legL = longs[0]!
    const legS = shorts[0]!

    const tightVolFixture = makeF3Fixture({
      barVolumeOverrides: { [legS.symbol]: 800 },
    })
    const leg1 = await executeStep(tightVolFixture, flags, veto)
    expect(leg1.symbol).toBeDefined()
    // SHORT cap is 200 * $99.99 = $19,998.00; LONG ask is $100.01 -> floor($19,998 / $100.01) = 199 shares.
    expect(leg1.shares).toBe(199n)

    const leg2Fixture = makeF3Fixture({
      minute: 2,
      barVolumeOverrides: { [legS.symbol]: 800 },
      heldPositions: [makeHeld(leg1.symbol === legL.symbol ? legL : legS, leg1.shares!, 100_000_000n)],
      xenonFilledSymbols: [leg1.symbol!],
    })
    const leg2 = await executeStep(leg2Fixture, flags, veto)
    expect(leg2.shares).toBe(199n)
    expect(absBigInt(leg1.touchNotionalMicros! - leg2.touchNotionalMicros!)).toBeLessThanOrEqual(100_000_000n)

    // 2. Short permission denied fails closed.
    const deniedFixture = makeF3Fixture({
      easyToBorrow: { [legS.symbol]: false },
    })
    const denied = await executeStep(deniedFixture, flags, veto)
    expect(denied.target.selectedSymbols).toEqual([])

    // 3. Non-mega-cap COHR under observed ranking with displayed bidSize = 200 ($20k).
    const cohrBase = makeF3Fixture({
      bar0Closes: { COHR: 98.0, [legL.symbol]: 102.0 },
      quoteOverrides: { COHR: { bidSize: 200, askSize: 5_000, halfSpreadUsd: 0.01 } },
    })
    const cohrPlanned = plannedF3Orders(cohrBase, OBSERVED_TRIPLE_RISK_FLAGS)
    const cohrShort = cohrPlanned.find((o) => o.symbol === 'COHR' && o.tag === 'F3_W1A_S')
    expect(cohrShort).toBeDefined()
    const cohrLongs = cohrPlanned.filter((o) => o.tag === 'F3_W1A_L')
    const cohrOtherShorts = cohrPlanned.filter((o) => o.tag === 'F3_W1A_S' && o.symbol !== 'COHR')
    const cohrVeto = new Set([...cohrLongs.slice(1).map((o) => o.symbol), ...cohrOtherShorts.map((o) => o.symbol)])

    const cohrLeg1 = await executeStep(cohrBase, OBSERVED_TRIPLE_RISK_FLAGS, cohrVeto)
    // COHR bid cap is 200 * $99.99 = $19,998.00; LONG ask is $100.01 -> floor($19,998 / $100.01) = 199 shares.
    expect(cohrLeg1.shares).toBe(199n)
    const cohrLeg2Fixture = makeF3Fixture({
      minute: 2,
      bar0Closes: { COHR: 98.0, [legL.symbol]: 102.0 },
      quoteOverrides: { COHR: { bidSize: 200, askSize: 5_000, halfSpreadUsd: 0.01 } },
      heldPositions: [
        makeHeld(cohrLeg1.symbol === cohrShort!.symbol ? cohrShort! : cohrLongs[0]!, cohrLeg1.shares!, 100_000_000n),
      ],
      xenonFilledSymbols: [cohrLeg1.symbol!],
    })
    const cohrLeg2 = await executeStep(cohrLeg2Fixture, OBSERVED_TRIPLE_RISK_FLAGS, cohrVeto)
    expect(cohrLeg2.shares).toBe(199n)
  })

  test('high-priced stock touch does not lose a whole share at compileJevEntry and cheaper leg matches whole-lot notional', async () => {
    const base = makeF3Fixture()
    const planned = plannedF3Orders(base, flags)
    const legL = planned.filter((o) => o.tag === 'F3_W1A_L')[0]!
    const legS = planned.filter((o) => o.tag === 'F3_W1A_S')[0]!

    // $900 SHORT vs $100 LONG.
    const hpFixture = makeF3Fixture({
      prices: { [legS.symbol]: 900, [legL.symbol]: 100 },
      bar0Closes: { [legL.symbol]: 102, [legS.symbol]: 882 },
      quoteOverrides: {
        [legS.symbol]: { bidPrice: 899.95, askPrice: 900.05, bidSize: 5_000, askSize: 5_000 },
        [legL.symbol]: { bidPrice: 99.99, askPrice: 100.01, bidSize: 5_000, askSize: 5_000 },
      },
      barVolume: 50_000,
    })
    const hpPlanned = plannedF3Orders(hpFixture, flags)
    const hpL = hpPlanned.find((o) => o.symbol === legL.symbol)!
    const hpS = hpPlanned.find((o) => o.symbol === legS.symbol)!
    expect(hpS.side).toBe('SHORT')
    const hpVeto = new Set(
      hpPlanned.filter((o) => o.symbol !== hpL.symbol && o.symbol !== hpS.symbol).map((o) => o.symbol),
    )

    // Pre-fill SHORT must not lose a $900 share between fundXenonEntry and compileJevEntry.
    const heldLFixture = makeF3Fixture({
      minute: 2,
      prices: { [legS.symbol]: 900, [legL.symbol]: 100 },
      bar0Closes: { [legL.symbol]: 102, [legS.symbol]: 882 },
      quoteOverrides: {
        [legS.symbol]: { bidPrice: 899.95, askPrice: 900.05, bidSize: 5_000, askSize: 5_000 },
        [legL.symbol]: { bidPrice: 99.99, askPrice: 100.01, bidSize: 5_000, askSize: 5_000 },
      },
      barVolume: 50_000,
      heldPositions: [makeHeld(hpL, 180n, 100_010_000n)],
      xenonFilledSymbols: [hpL.symbol],
    })
    const sRes = await executeStep(heldLFixture, flags, hpVeto)
    const plannedShortShares = BigInt(sRes.plan!.maximumQuantityAtoms) / quantityScale
    expect(sRes.symbol).toBe(hpS.symbol)
    expect(sRes.shares).toBe(plannedShortShares)
    expect(sRes.shares).toBe(20n)

    // Symmetric whole-lot match: 1 share of $900 ($899.95) -> LONG gets 9 shares ($900.09), not 10 or 8.
    const heldSFixture = makeF3Fixture({
      minute: 2,
      prices: { [legS.symbol]: 900, [legL.symbol]: 100 },
      bar0Closes: { [legL.symbol]: 102, [legS.symbol]: 882 },
      quoteOverrides: {
        [legS.symbol]: { bidPrice: 899.95, askPrice: 900.05, bidSize: 5_000, askSize: 5_000 },
        [legL.symbol]: { bidPrice: 99.99, askPrice: 100.01, bidSize: 5_000, askSize: 5_000 },
      },
      barVolume: 50_000,
      heldPositions: [makeHeld(hpS, 20n, 899_950_000n)],
      xenonFilledSymbols: [hpS.symbol],
    })
    const lRes = await executeStep(heldSFixture, flags, hpVeto)
    expect(lRes.shares).toBe(180n)
  })

  test('subminimum depth or partial fill fails closed without inflating and preserves isolatedOpeningLeg exit', async () => {
    const base = makeF3Fixture()
    const planned = plannedF3Orders(base, flags)
    const longs = planned.filter((o) => o.tag === 'F3_W1A_L')
    const shorts = planned.filter((o) => o.tag === 'F3_W1A_S')
    const legL = longs[0]!
    const legS = shorts[0]!
    const veto = new Set([longs[1]!.symbol, shorts[1]!.symbol])

    // 1. Pre-fill shortable depth $2,000 (prior1mVolume = 80 -> 25% = 20 sh @ $100) < $3,000 min.
    const preSubMin = makeF3Fixture({ barVolumeOverrides: { [legS.symbol]: 80 } })
    expect((await executeStep(preSubMin, flags, veto)).target.selectedSymbols).toEqual([])

    // 2. Post-fill LONG partial fill $1,500 (15 sh) must NOT inflate partner to $3,000.
    const postLongSub = makeF3Fixture({
      minute: 2,
      heldPositions: [makeHeld(legL, 15n, 100_000_000n)],
      xenonFilledSymbols: [legL.symbol],
    })
    expect((await executeStep(postLongSub, flags, veto)).target.selectedSymbols).toEqual([])
    const isoL = makeIsolatedManagedPortfolio(base, legL, 15n, 100_000_000n)
    expect(
      xenonExitCheckpoint(base.protocol, isoL.exitPlan, base.calendar, base.sessionDate, isoL.observedAt, isoL.managed),
    ).toBe(JevExitReason.XenonUnmatchedOpening)

    // 3. Post-fill SHORT partial fill $1,500 must NOT inflate partner to $3,000.
    const postShortSub = makeF3Fixture({
      minute: 2,
      heldPositions: [makeHeld(legS, 15n, 100_000_000n)],
      xenonFilledSymbols: [legS.symbol],
    })
    expect((await executeStep(postShortSub, flags, veto)).target.selectedSymbols).toEqual([])

    // 4. Post-fill LONG $60k + SHORT depth drops to $2,000 (< $3,000) must NOT submit a $2k stub.
    const postDepthDrop = makeF3Fixture({
      minute: 2,
      barVolumeOverrides: { [legS.symbol]: 80 },
      heldPositions: [makeHeld(legL, 600n, 100_000_000n)],
      xenonFilledSymbols: [legL.symbol],
    })
    expect((await executeStep(postDepthDrop, flags, veto)).target.selectedSymbols).toEqual([])
    const isoLarge = makeIsolatedManagedPortfolio(base, legL, 600n, 100_000_000n)
    expect(
      xenonExitCheckpoint(
        base.protocol,
        isoLarge.exitPlan,
        base.calendar,
        base.sessionDate,
        isoLarge.observedAt,
        isoLarge.managed,
      ),
    ).toBe(JevExitReason.XenonUnmatchedOpening)
  })

  test('4-leg F3_W1A neutralizes partial-fill residual and rejects mismatched side tags', async () => {
    const base = makeF3Fixture()
    const planned = plannedF3Orders(base, flags)
    const [l1, l2] = planned.filter((o) => o.tag === 'F3_W1A_L')
    const [s1, s2] = planned.filter((o) => o.tag === 'F3_W1A_S')

    // Original L1 = 200 sh ($20k), S1 = 600 sh ($60k) holds ~$2.57k stop risk; even the smallest balanced
    // completion (L2 + S2 >= $3k) exceeds the $3,720.21 400bp session ceiling, so pre-Jev fails closed without
    // submitting an unneutralizable stub leg.
    const infeasibleResidualFixture = makeF3Fixture({
      minute: 2,
      heldPositions: [makeHeld(l1!, 200n, 100_000_000n), makeHeld(s1!, 600n, 100_000_000n)],
      xenonFilledSymbols: [l1!.symbol, s1!.symbol],
    })
    expect((await executeStep(infeasibleResidualFixture, flags)).target.selectedSymbols).toEqual([])

    // Feasible 1:3 imbalance inside the 400bp session ceiling: held L1 = 100 sh ($10k), S1 = 300 sh ($30k)
    // leaves ~$2.44k headroom so L2 neutralizes the $20k residual and reserves room for S2 within <= 1 share.
    const residualFixture = makeF3Fixture({
      minute: 2,
      heldPositions: [makeHeld(l1!, 100n, 100_000_000n), makeHeld(s1!, 300n, 100_000_000n)],
      xenonFilledSymbols: [l1!.symbol, s1!.symbol],
    })
    const res1 = await executeStep(residualFixture, flags)
    expect(res1.symbol).toBe(l2!.symbol)
    expect(res1.shares).toBeGreaterThan(300n)
    const res2Fixture = makeF3Fixture({
      minute: 2,
      heldPositions: [
        makeHeld(l1!, 100n, 100_000_000n),
        makeHeld(s1!, 300n, 100_000_000n),
        makeHeld(l2!, res1.shares!, 100_000_000n),
      ],
      xenonFilledSymbols: [l1!.symbol, s1!.symbol, l2!.symbol],
    })
    const res2 = await executeStep(res2Fixture, flags)
    expect(res2.symbol).toBe(s2!.symbol)
    const totalLongMicros = 10_000_000_000n + res1.shares! * 100_000_000n
    const totalShortMicros = 30_000_000_000n + res2.touchNotionalMicros!
    expect(absBigInt(totalLongMicros - totalShortMicros)).toBeLessThanOrEqual(res2.touchMicros!)

    // Wrong side for F3_W1A_L tag is rejected by selectFundedXenonBasket.
    const plan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(base.owned.verified, { graceMinutes: 2, featureFlags: flags }),
    )
    const badOrders = plan.fullOriginatingOrders.map((o) =>
      o.action === 'ENTER' && o.symbol === l1!.symbol ? { ...o, side: 'SHORT' as const } : o,
    )
    const batch = await buildBatchResultForFixture(base, flags)
    const capacity = entryCapacity(base.owned.verified, { featureFlags: flags })!
    const badResult = Result.getOrThrow(
      selectFundedXenonBasket(
        base.owned.verified,
        capacity,
        { ...plan, fullOriginatingOrders: badOrders },
        (symbol) => {
          const req = batch.requestsBySymbol.get(symbol)
          const rawResponse = batch.responsesBySymbol.get(symbol)
          return req && rawResponse ? { request: req, rawResponse } : undefined
        },
        { featureFlags: flags },
      ),
    )
    expect(badResult.selected).toEqual([])
  })

  test('cold JSON replay verifies exact hashes and rejects tampering while V59 F3_W1A stays bit-identical', async () => {
    const v60Fixture = makeF3Fixture()
    const v60Planned = plannedF3Orders(v60Fixture, flags)
    const veto = new Set([
      v60Planned.filter((o) => o.tag === 'F3_W1A_L')[1]!.symbol,
      v60Planned.filter((o) => o.tag === 'F3_W1A_S')[1]!.symbol,
    ])
    const v60Res = await executeStep(v60Fixture, flags, veto)
    const serializedTarget = JSON.parse(JSON.stringify(v60Res.target))
    const decodedTarget = Result.getOrThrow(Schema.decodeUnknownResult(JevEntryTargetSchema)(serializedTarget))
    expect(Result.getOrThrow(canonicalHashV1Result(decodedTarget))).toBe(
      Result.getOrThrow(canonicalHashV1Result(v60Res.target)),
    )
    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(JevEntryTargetSchema)({
          ...serializedTarget,
          featureFlags: { xenonTripleRisk: false },
        }),
      ),
    ).toBe(true)
    const serializedDoc = JSON.parse(JSON.stringify(v60Res.doc))
    expect(Result.isSuccess(decodeExecutionDecisionDocument(serializedDoc))).toBe(true)

    // V59 F3_W1A remains bit-identical with or without triple-risk flag.
    const v59Fixture = makeF3Fixture({ protocolDocument: candidateJevProtocolV59Document })
    const v59Batch = await buildBatchResultForFixture(v59Fixture)
    const v59Off = Result.getOrThrow(decideJevEntry(v59Batch.evidence, { featureFlags: defaultBaynFeatureFlags }))
    const v59On = Result.getOrThrow(decideJevEntry(v59Batch.evidence, { featureFlags: TRIPLE_RISK_FLAGS }))
    const { evidence: _e1, ...offMat } = v59Off
    const { evidence: _e2, ...onMat } = v59On
    expect(Result.getOrThrow(canonicalHashV1Result(onMat))).toBe(Result.getOrThrow(canonicalHashV1Result(offMat)))
  })
})
