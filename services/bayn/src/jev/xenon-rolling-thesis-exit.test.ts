import { describe, expect, test } from 'bun:test'
import { Effect, Layer, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { OrderStatus as BrokerOrderStatus } from '../broker/alpaca/model'
import { CycleState } from '../cycle/model'
import { be30CostBuffer, makeBe30Command } from '../execution/be30'
import { OrderSide, OrderStatus, OrderType, TimeInForce, type Order } from '../execution/contracts'
import type { FundedEntryExitPlan } from '../strategy/funded-exit-plan'
import {
  armedNativeProtectionRequiresStopCancellation,
  decidePositionProtection,
} from '../execution/position-protection'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { persistIntradayRecordRows } from '../market-data/intraday/verification'
import type { VerifiedStrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { regularEquitySessions } from '../market-hours'
import { liquidationReasonUrgency } from '../observe-composition/multi-symbol-protection-machine'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import {
  decideJevExit,
  JevExitReason,
  JevExitTargetSchema,
  jevProtectiveStopCrossed,
  validateJevPositionEvidence,
} from './exit'
import { decideJevPositionHold } from './hold'
import { nativeJevFixture } from './native.test-support'
import {
  be30CommandForPlan,
  decodeJevPortfolio,
  JevPositionStore,
  JevPurpose,
  type JevManagedPortfolio,
} from './portfolio'
import {
  candidateJevProtocolV55Document,
  candidateJevProtocolV58Document,
  candidateJevProtocolV59Document,
  candidateJevProtocolV59Identity,
  candidateJevProtocolV60Document,
  candidateJevProtocolV60Identity,
  candidateJevProtocolV60RollingThesisExitDocument,
  candidateJevProtocolV60RollingThesisExitIdentity,
  decodeJevProtocol,
  matchesQualifyingJevProtocolIdentity,
  reconciledXenonEquityPolicyHashes,
  sourceJevProtocolDocument,
  usesReconciledXenonBaskets,
  usesXenonRollingThesisInvalidation,
  v59EquityPolicyHash,
  v60EquityPolicyHash,
  v60RollingThesisExitEquityPolicyHash,
} from './protocol'
import { evaluateJevPositionManagement, jevBreadthRegimeQuery, jevPricingQuery } from './runtime'
import { v51ProtectiveStopLimitSlippageBps, v52Be20Policy } from './v47-equity-policy'
import { evaluateXenonRollingThesisInvalidation } from './xenon-rolling-thesis-exit'

const v58 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV58Document))
const v59 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV59Document))
const v60 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV60Document))
const v60Thesis = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV60RollingThesisExitDocument))

const { calendar, sessionDate } = streamingFixtureRequest()
const session = regularEquitySessions(calendar).find((day) => day.date === sessionDate)!
const openMs = Date.parse(session.openAt)
const at = (minute: number, seconds = 0) => new Date(openMs + minute * 60_000 + seconds * 1000).toISOString()

const xenonHistory = Array.from({ length: 10 }, (_, index) => ({
  sessionDate: new Date(Date.parse('2026-08-03T00:00:00Z') + (index + Math.floor(index / 5) * 2) * 86_400_000)
    .toISOString()
    .slice(0, 10),
  symbols: Object.fromEntries(
    v60.candidateSymbols.map((symbol) => [symbol, { close: 100, rangeBps: 200, volume: 50_000 }]),
  ),
}))

const makePlan = (options: {
  readonly basePlan: Extract<FundedEntryExitPlan, { readonly schemaVersion: 'bayn.jev-funded-exit-plan.v4' }>
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly tag: 'P2_MID_SEMI' | 'P2_MID_ETF' | 'F3_W1A_L' | 'F3_W1B_ETF'
  readonly entryMinute: number
  readonly holdMinutes: number
  readonly qtyAtoms: bigint
  readonly entryPriceMicros: bigint
  readonly stopPriceMicros: bigint
  readonly stopLimitPriceMicros: bigint
  readonly profitLimitPriceMicros: bigint
}) => {
  const { basePlan, symbol, side, tag, entryMinute, holdMinutes, qtyAtoms, entryPriceMicros } = options
  const absCostMicros = (qtyAtoms * entryPriceMicros) / 1_000_000_000n
  const sourceEndAt = at(entryMinute + 1, 0)
  return side === 'SHORT'
    ? {
        schemaVersion: 'bayn.jev-short-funded-exit-plan.v1' as const,
        levels: {
          schemaVersion: 'bayn.jev-short-strategy-exit-plan.v1' as const,
          positionSide: 'SHORT' as const,
          rule: 'source-anchored-complete-plan' as const,
          proposalId: basePlan.levels.proposalId,
          source: { setup: 'XENON_V2D' as const, tag, targetBasis: 'PROTECTIVE_BRACKET' as const },
          symbol,
          sourceStartAt: session.openAt,
          sourceEndAt,
          maximumHoldingMinutes: holdMinutes,
          minimumEntryPriceMicros: entryPriceMicros.toString(),
          stopPriceMicros: options.stopPriceMicros.toString(),
          stopLimitPriceMicros: options.stopLimitPriceMicros.toString(),
          profitLimitPriceMicros: options.profitLimitPriceMicros.toString(),
        },
        maximumQuantityAtoms: qtyAtoms.toString(),
        saleNetProceedsMicros: absCostMicros.toString(),
        collateralMicros: ((absCostMicros * 3n) / 2n).toString(),
        estimatedStopPnlMicros: '-10000000',
        estimatedTargetPnlMicros: '50000000',
      }
    : {
        schemaVersion: 'bayn.jev-funded-exit-plan.v4' as const,
        levels: {
          ...basePlan.levels,
          source: { setup: 'XENON_V2D' as const, tag, targetBasis: 'PROTECTIVE_BRACKET' as const },
          symbol,
          sourceStartAt: session.openAt,
          sourceEndAt,
          maximumHoldingMinutes: holdMinutes,
          maximumEntryPriceMicros: entryPriceMicros.toString(),
          stopPriceMicros: options.stopPriceMicros.toString(),
          stopLimitPriceMicros: options.stopLimitPriceMicros.toString(),
          profitLimitPriceMicros: options.profitLimitPriceMicros.toString(),
        },
        maximumQuantityAtoms: qtyAtoms.toString(),
        acquisitionCostMicros: absCostMicros.toString(),
        estimatedStopNetMicros: (absCostMicros - 10_000_000n).toString(),
        estimatedTargetNetMicros: (absCostMicros + 50_000_000n).toString(),
      }
}

const makeManagedP2 = (options?: {
  readonly side?: 'LONG' | 'SHORT'
  readonly tag?: 'P2_MID_SEMI' | 'P2_MID_ETF' | 'F3_W1A_L' | 'F3_W1B_ETF'
  readonly entryMinute?: number
  readonly observedMinute?: number
  readonly observedSeconds?: number
  readonly fillMinute?: number
  readonly fillSeconds?: number
  readonly entryPriceMicros?: bigint
  readonly stopPriceMicros?: bigint
  readonly stopLimitPriceMicros?: bigint
  readonly profitLimitPriceMicros?: bigint
  readonly shares?: bigint
  readonly heldShares?: bigint
  readonly positionCostBasisOverrideMicros?: bigint
  readonly protectionDisposalShares?: bigint
  readonly includeHistory?: boolean
  readonly exitRequestedAt?: string | null
  readonly extraFillAt?: string
  readonly entryFeeMicros?: string
  readonly symbol?: string
  readonly holdMinutes?: number
  readonly extraOrders?: readonly Order[]
  readonly siblingClosed?: { readonly symbol: string; readonly shares: bigint; readonly priceMicros: bigint }
}) => {
  const side = options?.side ?? 'LONG'
  const short = side === 'SHORT'
  const symbol = options?.symbol ?? 'AAPL'
  const tag = options?.tag ?? 'P2_MID_SEMI'
  const entryMinute = options?.entryMinute ?? 45
  const observedMinute = options?.observedMinute ?? 61
  const observedSeconds = options?.observedSeconds ?? 2
  const fillMinute = options?.fillMinute ?? entryMinute + 1
  const fillSeconds = options?.fillSeconds ?? 20
  const holdMinutes = options?.holdMinutes ?? (tag === 'F3_W1B_ETF' ? 90 : tag.startsWith('P2_') ? 149 : 119)
  const shares = options?.shares ?? 100n
  const heldShares = options?.heldShares ?? shares
  const entryPriceMicros = options?.entryPriceMicros ?? 100_000_000n
  const stopPriceMicros = options?.stopPriceMicros ?? (short ? 101_500_000n : 98_500_000n)
  const stopLimitPriceMicros = options?.stopLimitPriceMicros ?? (short ? 101_703_000n : 98_303_000n)
  const profitLimitPriceMicros = options?.profitLimitPriceMicros ?? (short ? 85_000_000n : 115_000_000n)
  const observedAt = at(observedMinute, observedSeconds)

  const fixture = nativeJevFixture(JevPurpose.Manage, observedAt, 'paper', candidateJevProtocolV55Document)
  const original = fixture.portfolio
  if (original.purpose !== JevPurpose.Manage) throw new Error('Expected held portfolio')
  const basePlan = original.exitPolicy.plans['AAPL']
  if (basePlan?.schemaVersion !== 'bayn.jev-funded-exit-plan.v4') throw new Error('Expected long base plan')

  const qtyAtoms = shares * 1_000_000_000n
  const heldQtyAtoms = heldShares * 1_000_000_000n
  const heldAbsCost = options?.positionCostBasisOverrideMicros ?? heldShares * entryPriceMicros
  const entryFeeMicros = options?.entryFeeMicros ?? '0'
  const baseEntryOrder = original.brokerState.orders[0]!
  const basePos = original.brokerState.positions[0]!
  const baseFill = original.entryFills[0]!

  const entryOrder: Order = {
    ...baseEntryOrder,
    symbol,
    side: short ? OrderSide.Sell : OrderSide.Buy,
    quantityAtoms: qtyAtoms.toString(),
    filledQuantityAtoms: qtyAtoms.toString(),
    limitPriceMicros: entryPriceMicros.toString(),
    status: OrderStatus.Filled,
  }
  const stopOrder: Order = {
    ...entryOrder,
    brokerOrderId: 'stop-1',
    clientOrderId: 'stop-client-1',
    side: short ? OrderSide.Buy : OrderSide.Sell,
    orderType: OrderType.StopLimit,
    timeInForce: TimeInForce.Day,
    stopPriceMicros: stopPriceMicros.toString(),
    limitPriceMicros: stopLimitPriceMicros.toString(),
    quantityAtoms: heldQtyAtoms.toString(),
    filledQuantityAtoms: '0',
    status: OrderStatus.New,
  }
  const position = {
    ...basePos,
    symbol,
    quantityAtoms: (short ? -heldQtyAtoms : heldQtyAtoms).toString(),
    averageEntryPriceMicros: entryPriceMicros.toString(),
    costBasisMicros: (short ? -heldAbsCost : heldAbsCost).toString(),
    marketPriceMicros: entryPriceMicros.toString(),
    marketValueMicros: (short ? -heldAbsCost : heldAbsCost).toString(),
    unrealizedPnlMicros: '0',
  }

  const firstFillAtoms = options?.extraFillAt === undefined ? qtyAtoms : qtyAtoms - 1_000_000_000n
  const entryFills = [
    {
      ...baseFill,
      symbol,
      side: entryOrder.side,
      quantityAtoms: firstFillAtoms.toString(),
      priceAtoms: (entryPriceMicros * 1_000n).toString(),
      feeMicros: entryFeeMicros,
      occurredAt: at(fillMinute, fillSeconds),
    },
    ...(options?.extraFillAt === undefined
      ? []
      : [
          {
            ...baseFill,
            fillId: 'fill-late-2',
            symbol,
            side: entryOrder.side,
            quantityAtoms: '1000000000',
            priceAtoms: (entryPriceMicros * 1_000n).toString(),
            feeMicros: '0',
            occurredAt: options.extraFillAt,
          },
        ]),
  ]

  const plan = makePlan({
    basePlan,
    symbol,
    side,
    tag,
    entryMinute,
    holdMinutes,
    qtyAtoms,
    entryPriceMicros,
    stopPriceMicros,
    stopLimitPriceMicros,
    profitLimitPriceMicros,
  })
  const plans: Record<string, unknown> = { [symbol]: plan }
  const orders: Order[] = [entryOrder, stopOrder, ...(options?.extraOrders ?? [])]
  const entryIntentIds = [entryOrder.intentId!]
  let disposalAtoms = (options?.protectionDisposalShares ?? 0n) * 1_000_000_000n
  let disposalCostMicros = (options?.protectionDisposalShares ?? 0n) * entryPriceMicros

  if (options?.siblingClosed !== undefined) {
    const sib = options.siblingClosed
    const sibQtyAtoms = sib.shares * 1_000_000_000n
    const sibIntentId = '5'.repeat(64)
    const sibEntry: Order = {
      ...baseEntryOrder,
      intentId: sibIntentId,
      brokerOrderId: 'sib-entry-1',
      clientOrderId: 'sib-entry-client-1',
      symbol: sib.symbol,
      side: OrderSide.Buy,
      quantityAtoms: sibQtyAtoms.toString(),
      filledQuantityAtoms: sibQtyAtoms.toString(),
      limitPriceMicros: sib.priceMicros.toString(),
      status: OrderStatus.Filled,
    }
    const sibExit: Order = {
      ...sibEntry,
      brokerOrderId: 'sib-exit-1',
      clientOrderId: 'sib-exit-client-1',
      side: OrderSide.Sell,
    }
    orders.push(sibEntry, sibExit)
    entryIntentIds.push(sibIntentId)
    entryFills.push({
      ...baseFill,
      fillId: 'sib-fill-1',
      intentId: sibIntentId,
      brokerOrderId: sibEntry.brokerOrderId,
      clientOrderId: sibEntry.clientOrderId,
      symbol: sib.symbol,
      side: OrderSide.Buy,
      quantityAtoms: sibQtyAtoms.toString(),
      priceAtoms: (sib.priceMicros * 1_000n).toString(),
      feeMicros: '0',
      occurredAt: at(fillMinute, fillSeconds),
    })
    plans[sib.symbol] = makePlan({
      basePlan,
      symbol: sib.symbol,
      side: 'LONG',
      tag,
      entryMinute,
      holdMinutes,
      qtyAtoms: sibQtyAtoms,
      entryPriceMicros: sib.priceMicros,
      stopPriceMicros: sib.priceMicros - 1_500_000n,
      stopLimitPriceMicros: sib.priceMicros - 1_700_000n,
      profitLimitPriceMicros: sib.priceMicros + 15_000_000n,
    })
    disposalAtoms += sibQtyAtoms
    disposalCostMicros += sib.shares * sib.priceMicros
  }

  const brokerStateBase = { ...original.brokerState, positions: [position], orders }
  const hash = Result.getOrThrow(reconciledStateHash(brokerStateBase))
  const portfolio = Result.getOrThrow(
    decodeJevPortfolio({
      ...original,
      concurrentDisjointPositions: true,
      protectionIntentIds: [entryOrder.intentId],
      entryIntentIds,
      exitRequestedAt: options?.exitRequestedAt ?? null,
      brokerState: {
        ...brokerStateBase,
        reconciliation: { ...original.brokerState.reconciliation, expectedHash: hash, observedHash: hash },
      },
      ...(options?.includeHistory === false ? {} : { xenonHistory }),
      entryFills,
      entryInventoryDebit: { quantityAtoms: '0', costBasisMicros: '0' },
      protectionDisposals: { quantityAtoms: disposalAtoms.toString(), costBasisMicros: disposalCostMicros.toString() },
      exitPolicy: { ...original.exitPolicy, maximumHoldingMinutes: v60.maximumHoldingMinutes, plans },
    }),
  )
  if (portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
  return { fixture, portfolio, plan, observedAt, symbol }
}

interface SnapshotOptions {
  readonly protocol?: typeof v60
  readonly observedAt: string
  readonly symbol?: string
  readonly entryMinute?: number
  readonly direction?: 'down' | 'up' | 'flat'
  readonly targetCloseAtCheckpoint?: number
  readonly targetEntryClose?: number
  readonly targetBid?: number
  readonly targetAsk?: number
  readonly targetBidSize?: number
  readonly targetAskSize?: number
  readonly quoteEventAt?: string
  readonly quoteIngestedAt?: string
  readonly otherCloseAtCheckpoint?: number
  readonly preEntrySpike?: boolean
  readonly snapbackRecent?: boolean
  readonly omitTargetQuote?: boolean
}

const makeBreadthSnapshot = (fixture: ReturnType<typeof makeManagedP2>['fixture'], opts: SnapshotOptions) => {
  const protocol = opts.protocol ?? v60Thesis
  const symbol = opts.symbol ?? 'AAPL'
  const direction = opts.direction ?? 'down'
  const observedAt = opts.observedAt
  const endMs = Math.floor(Date.parse(observedAt) / 60_000) * 60_000
  const checkpointMinute = (endMs - openMs) / 60_000 - 1
  const entryMinute = opts.entryMinute ?? 45
  const otherTarget = opts.otherCloseAtCheckpoint ?? (direction === 'down' ? 99.5 : direction === 'up' ? 100.5 : 100.0)
  const targetCheckpoint =
    opts.targetCloseAtCheckpoint ?? (direction === 'down' ? 99.4 : direction === 'up' ? 100.6 : 100.0)
  const targetEntryClose = opts.targetEntryClose ?? 100.0

  const closeAt = (sym: string, minute: number): number => {
    if (minute <= Math.max(0, entryMinute - 15)) return 100.0
    if (minute <= entryMinute) {
      if (opts.preEntrySpike && sym === symbol) {
        const start = Math.max(0, entryMinute - 15)
        const t = (minute - start) / Math.max(1, entryMinute - start)
        return 100.0 + t * (targetCheckpoint - 100.0)
      }
      return sym === symbol ? targetEntryClose : 100.0
    }
    if (opts.preEntrySpike && sym === symbol) return targetCheckpoint
    const t = Math.min(1, (minute - entryMinute) / Math.max(1, checkpointMinute - entryMinute))
    const final = sym === symbol ? targetCheckpoint : otherTarget
    const start = sym === symbol ? targetEntryClose : 100.0
    if (opts.snapbackRecent && sym === symbol && minute >= checkpointMinute - 4) {
      const snap = (minute - (checkpointMinute - 5)) / 5
      const peak = start + 0.85 * (final - start)
      return peak - snap * 0.5 * (final - start)
    }
    return start + t * (final - start)
  }

  const q = Result.getOrThrow(jevBreadthRegimeQuery(fixture.draft, protocol, calendar, observedAt))
  const raw = makeIntradayMomentumTestSnapshot(protocol, { ...q, archiveWatermarks: [] })
  const bars = raw.bars.map((bar) => {
    const minute = Math.round((Date.parse(bar.eventAt) - openMs) / 60_000)
    const c = closeAt(bar.symbol, minute)
    const o = closeAt(bar.symbol, Math.max(0, minute - 1))
    return {
      ...bar,
      open: Number(o.toFixed(4)),
      close: Number(c.toFixed(4)),
      high: Number((Math.max(o, c) + 0.01).toFixed(4)),
      low: Number((Math.min(o, c) - 0.01).toFixed(4)),
      vwap: Number(((o + c) / 2).toFixed(4)),
      volume: 10_000,
      final: true,
    }
  })

  const defaultQuoteEventAt = new Date(Date.parse(observedAt) - 1_000).toISOString()
  const quoteEventAt = opts.quoteEventAt ?? defaultQuoteEventAt
  const quoteIngestedAt = opts.quoteIngestedAt ?? quoteEventAt
  const quotes = raw.quotes
    .filter((quote) => !(opts.omitTargetQuote === true && quote.symbol === symbol))
    .map((quote) => {
      const c = closeAt(quote.symbol, checkpointMinute)
      const isTarget = quote.symbol === symbol
      return {
        ...quote,
        feed: 'iex' as const,
        bidPrice: isTarget && opts.targetBid !== undefined ? opts.targetBid : Number((c - 0.005).toFixed(4)),
        askPrice: isTarget && opts.targetAsk !== undefined ? opts.targetAsk : Number((c + 0.005).toFixed(4)),
        bidSize: isTarget && opts.targetBidSize !== undefined ? opts.targetBidSize : 500,
        askSize: isTarget && opts.targetAskSize !== undefined ? opts.targetAskSize : 500,
        eventAt: isTarget ? quoteEventAt : defaultQuoteEventAt,
        ingestedAt: isTarget ? quoteIngestedAt : defaultQuoteEventAt,
      }
    })

  return streamingFixtureFromRaw({ ...raw, bars, quotes }, q).snapshot
}

const makeLiquidationSnapshot = (
  fixture: ReturnType<typeof makeManagedP2>['fixture'],
  protocol: typeof v60,
  observedAt: string,
  symbol: string,
  bidPrice: number,
  askPrice: number,
) => {
  const q = Result.getOrThrow(
    jevPricingQuery(fixture.draft, protocol, calendar, observedAt, [symbol], IntradaySnapshotPurpose.Liquidation),
  )
  const raw = makeIntradayMomentumTestSnapshot(protocol, { ...q, archiveWatermarks: [] })
  const quoteEventAt = new Date(Date.parse(observedAt) - 1_000).toISOString()
  const quotes = raw.quotes.map((quote) =>
    quote.symbol === symbol
      ? { ...quote, bidPrice, askPrice, bidSize: 500, askSize: 500, eventAt: quoteEventAt, ingestedAt: quoteEventAt }
      : quote,
  )
  return streamingFixtureFromRaw({ ...raw, quotes }, q).snapshot
}

const evalThesis = (
  held: ReturnType<typeof makeManagedP2>,
  snapshot: VerifiedStrategyMarketSnapshot,
  portfolioOverride: JevManagedPortfolio = held.portfolio,
) =>
  Result.getOrThrow(
    evaluateXenonRollingThesisInvalidation({
      protocol: v60Thesis,
      plan: held.plan,
      portfolio: portfolioOverride,
      snapshot,
      sessionDate,
      observedAt: held.observedAt,
      symbol: held.symbol,
    }),
  )

const runManagement = (
  fixture: ReturnType<typeof makeManagedP2>['fixture'],
  portfolio: JevManagedPortfolio,
  protocol: typeof v60,
  observedAt: string,
  symbol: string,
  pricing: VerifiedStrategyMarketSnapshot,
  breadth: VerifiedStrategyMarketSnapshot | (() => never),
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(observedAt))
      return yield* evaluateJevPositionManagement({
        cycle: {
          ...fixture.draft,
          state: CycleState.Active,
          bindings: { decisionHash: portfolio.entryDecisionHash },
          stateVersion: 1,
          createdAt: observedAt,
          updatedAt: observedAt,
        },
        entryDecisionHash: portfolio.entryDecisionHash,
        authorityGenerationHash: '1'.repeat(64),
        protocol,
        calendar,
        brokerState: portfolio.brokerState,
        symbol,
        marketData: {
          check: Effect.void,
          loadSnapshot: (query) =>
            query.purpose === IntradaySnapshotPurpose.BreadthRegime
              ? typeof breadth === 'function'
                ? Effect.die('unexpected breadth')
                : Effect.succeed(breadth)
              : Effect.succeed(pricing),
          verifyReference: () => Effect.die('unused'),
        },
      })
    }).pipe(
      Effect.provide(
        Layer.mergeAll(Layer.succeed(JevPositionStore, { read: () => Effect.succeed(portfolio) }), TestClock.layer()),
      ),
    ),
  )

const makeBe30ForLeg = (input: {
  readonly held: ReturnType<typeof makeManagedP2>
  readonly symbol: string
  readonly intentId: string
  readonly parentBrokerOrderId: string
  readonly stopBrokerOrderId: string
  readonly stopClientOrderId: string
  readonly profitBrokerOrderId: string
  readonly profitClientOrderId: string
  readonly entryPriceMicros: bigint
  readonly stopPriceMicros: bigint
  readonly stopLimitPriceMicros: bigint
  readonly profitLimitPriceMicros: bigint
  readonly qtyAtoms: bigint
  readonly asOf: string
}) =>
  Result.getOrThrow(
    makeBe30Command(
      {
        intentId: input.intentId,
        entryDecisionHash: input.held.portfolio.entryDecisionHash,
        authorityGenerationHash: '1'.repeat(64),
        cycleId: input.held.fixture.draft.identity.cycleId,
        accountId: input.held.portfolio.brokerState.account.accountId,
        reconciliationId: '7'.repeat(64),
        excursionContentHash: '8'.repeat(64),
        validUntil: new Date(Date.parse(input.asOf) + 60_000).toISOString(),
        parentBrokerOrderId: input.parentBrokerOrderId,
        profitBrokerOrderId: input.profitBrokerOrderId,
        profitClientOrderId: input.profitClientOrderId,
      },
      {
        symbol: input.symbol,
        side: 'LONG',
        asOf: input.asOf,
        feeSlippageBufferMicros: be30CostBuffer(input.entryPriceMicros),
        entry: {
          filledAt: input.held.portfolio.entryFills.at(-1)!.occurredAt,
          priceMicros: input.entryPriceMicros,
          status: BrokerOrderStatus.Filled,
          orderedQuantityAtoms: input.qtyAtoms,
          filledQuantityAtoms: input.qtyAtoms,
        },
        protection: {
          observedAt: input.asOf,
          openQuantityAtoms: input.qtyAtoms,
          stopQuantityAtoms: input.qtyAtoms,
          stopFilledQuantityAtoms: 0n,
          stopStatus: BrokerOrderStatus.New,
          initialStopPriceMicros: input.stopPriceMicros,
          stopPriceMicros: input.stopPriceMicros,
          stopLimitPriceMicros: input.stopLimitPriceMicros,
          takeProfit: {
            priceMicros: input.profitLimitPriceMicros,
            quantityAtoms: input.qtyAtoms,
            filledQuantityAtoms: 0n,
            status: BrokerOrderStatus.New,
          },
          identity: { brokerOrderId: input.stopBrokerOrderId, currentClientOrderId: input.stopClientOrderId },
        },
        quote: {
          symbol: input.symbol,
          observedAt: input.asOf,
          bidMicros: input.entryPriceMicros + 250_000n,
          askMicros: input.entryPriceMicros + 260_000n,
        },
        completedBarMfe: {
          throughAt: input.asOf,
          peakPriceMicros: input.entryPriceMicros + 300_000n,
        },
      },
      v51ProtectiveStopLimitSlippageBps,
      v52Be20Policy.ratchet.triggerBps,
    ),
  )!

describe('V60 versioned rolling P2 thesis invalidation exit', () => {
  test('keeps pinned V60, V59, and V58 immutable and exposes a distinct versioned identity', () => {
    expect(v60EquityPolicyHash).toBe('1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab')
    expect(v59EquityPolicyHash).toBe('4434dd22b49c179c597ed344c88618c0d60e03bfb1ae90ed79fb452bcf4e9d89')
    expect(candidateJevProtocolV60Identity.protocolHash).toBe(
      'bbf18055a5feab8c4529f7dd0a6eebeb5659e5cdc7c4bc67ec427bcb0d5933d9',
    )
    expect(candidateJevProtocolV59Identity.protocolHash).toBe(
      'f6b0f64f33020871a350e2e053285d614e4d85f695616bf78362b6578673d452',
    )
    expect(v60RollingThesisExitEquityPolicyHash).not.toBe(v60EquityPolicyHash)
    expect(reconciledXenonEquityPolicyHashes).toEqual([
      v59EquityPolicyHash,
      v60EquityPolicyHash,
      v60RollingThesisExitEquityPolicyHash,
    ])
    expect(candidateJevProtocolV60RollingThesisExitIdentity.protocolHash).not.toBe(
      candidateJevProtocolV60Identity.protocolHash,
    )
    expect(usesXenonRollingThesisInvalidation(v58)).toBe(false)
    expect(usesXenonRollingThesisInvalidation(v59)).toBe(false)
    expect(usesXenonRollingThesisInvalidation(v60)).toBe(false)
    expect(usesXenonRollingThesisInvalidation(v60Thesis)).toBe(true)
    expect(usesReconciledXenonBaskets(v60Thesis)).toBe(true)
    expect(sourceJevProtocolDocument(v60Thesis)).toBe(candidateJevProtocolV60RollingThesisExitDocument)
    expect(
      matchesQualifyingJevProtocolIdentity(v60Thesis, candidateJevProtocolV60RollingThesisExitIdentity.protocolHash),
    ).toBe(true)
    expect(matchesQualifyingJevProtocolIdentity(v60Thesis, candidateJevProtocolV60Identity.protocolHash)).toBe(false)
  })

  test('causal LONG, SHORT, and P2_MID_ETF exits reproduce through streaming snapshots and beat stop-limit economics', async () => {
    const held = makeManagedP2({ side: 'LONG', shares: 100n, entryPriceMicros: 100_000_000n })
    const pricing = makeLiquidationSnapshot(held.fixture, v60Thesis, held.observedAt, held.symbol, 99.39, 99.4)
    const breadth = makeBreadthSnapshot(held.fixture, {
      protocol: v60Thesis,
      observedAt: held.observedAt,
      direction: 'down',
      targetBid: 99.39,
      targetAsk: 99.4,
    })

    for (const legacy of [v58, v59, v60]) {
      const legacyPricing = makeLiquidationSnapshot(held.fixture, legacy, held.observedAt, held.symbol, 99.39, 99.4)
      expect(
        await runManagement(held.fixture, held.portfolio, legacy, held.observedAt, held.symbol, legacyPricing, () => {
          throw new Error('legacy protocol must not request breadth for thesis invalidation')
        }),
      ).toMatchObject({ _tag: 'Wait', details: { waitReason: 'JEV_POSITION_HELD' } })
      const forged = decideJevExit({
        cycleId: held.fixture.draft.identity.cycleId,
        sessionDate,
        protocol: legacy,
        portfolio: held.portfolio,
        observedAt: held.observedAt,
        symbol: held.symbol,
        trigger: {
          reason: JevExitReason.XenonThesisInvalidation,
          manifest: breadth.manifest,
          rows: Result.getOrThrow(persistIntradayRecordRows(breadth)),
        },
      })
      expect(Result.isFailure(forged)).toBe(true)
    }

    const result = await runManagement(
      held.fixture,
      held.portfolio,
      v60Thesis,
      held.observedAt,
      held.symbol,
      pricing,
      breadth,
    )
    expect(result._tag).toBe('Exit')
    if (result._tag !== 'Exit') throw new Error('Expected XenonThesisInvalidation exit')
    expect(result.target.reason).toBe(JevExitReason.XenonThesisInvalidation)
    expect(Result.getOrThrow(Schema.decodeUnknownResult(JevExitTargetSchema)(result.target))).toEqual(result.target)
    expect(result.target.commitDeadlineAt).toBe(
      new Date(Date.parse(breadth.latestQuotes[held.symbol]!.eventAt) + v60Thesis.maximumQuoteAgeMs).toISOString(),
    )
    // Early liquidation strictly beats the armed stop-limit fill on 100 shares.
    expect(99.39 * (1 - 10 / 10_000) * 100).toBeGreaterThan(98.303 * 100)

    // Streaming snapshot verification rejects tampered rows, wrong purpose, and missing symbol fills.
    const validRows = Result.getOrThrow(persistIntradayRecordRows(breadth))
    const tamperedRows = {
      ...validRows,
      quotes: validRows.quotes.map((row) =>
        typeof row === 'object' && row !== null && 'symbol' in row && row.symbol === held.symbol
          ? { ...row, bid_price: 99.0 }
          : row,
      ),
    }
    expect(
      Result.isFailure(
        decideJevExit({
          ...result.target.evidence,
          trigger: {
            reason: JevExitReason.XenonThesisInvalidation,
            manifest: breadth.manifest,
            rows: tamperedRows,
          },
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decideJevExit({
          ...result.target.evidence,
          trigger: {
            reason: JevExitReason.XenonThesisInvalidation,
            manifest: pricing.manifest,
            rows: Result.getOrThrow(persistIntradayRecordRows(pricing)),
          },
        }),
      ),
    ).toBe(true)
    const noMatchingSymbolFills = {
      ...held.portfolio,
      entryFills: held.portfolio.entryFills.map((fill) => ({ ...fill, symbol: 'NVDA' })),
    } as JevManagedPortfolio
    expect(
      Result.isFailure(
        decideJevExit({
          ...result.target.evidence,
          portfolio: noMatchingSymbolFills,
        }),
      ),
    ).toBe(true)

    expect(liquidationReasonUrgency(JevExitReason.XenonThesisInvalidation)).toBe(
      liquidationReasonUrgency(JevExitReason.RegimeFlipExit),
    )
    expect(
      decidePositionProtection({
        plan: held.plan,
        entry: { _tag: 'Settled' },
        quantityAtoms: 100_000_000_000n,
        protection: {
          _tag: 'Armed',
          intentId: 'stop-intent',
          method: 'BRACKET',
          quantityAtoms: 100_000_000_000n,
          stopPriceMicros: 98_500_000n,
          stopLimitPriceMicros: 98_303_000n,
          profitLimitPriceMicros: 115_000_000n,
        },
        exitDue: false,
        exitTarget: result.target,
        observedAt: held.observedAt,
      }),
    ).toEqual({ _tag: 'CancelProtection', intentId: 'stop-intent' })

    // SHORT P2_MID exits cleanly when upside overturns short thesis; profitable SHORT holds.
    const shortHeld = makeManagedP2({ side: 'SHORT', shares: 100n, entryPriceMicros: 100_000_000n })
    const shortPricing = makeLiquidationSnapshot(
      shortHeld.fixture,
      v60Thesis,
      shortHeld.observedAt,
      shortHeld.symbol,
      100.6,
      100.61,
    )
    const shortBreadth = makeBreadthSnapshot(shortHeld.fixture, {
      protocol: v60Thesis,
      observedAt: shortHeld.observedAt,
      direction: 'up',
      targetBid: 100.6,
      targetAsk: 100.61,
    })
    const shortResult = await runManagement(
      shortHeld.fixture,
      shortHeld.portfolio,
      v60Thesis,
      shortHeld.observedAt,
      shortHeld.symbol,
      shortPricing,
      shortBreadth,
    )
    expect(shortResult).toMatchObject({ _tag: 'Exit', target: { reason: JevExitReason.XenonThesisInvalidation } })
    const winningShort = makeManagedP2({
      side: 'SHORT',
      shares: 100n,
      entryPriceMicros: 102_000_000n,
      stopPriceMicros: 103_530_000n,
      stopLimitPriceMicros: 103_737_000n,
    })
    expect(evalThesis(winningShort, shortBreadth)).toMatchObject({
      invalidated: false,
      reason: 'not-underwater-gross',
    })

    // P2_MID_ETF exits on counter-direction flip and holds when profitable.
    const etfHeld = makeManagedP2({ side: 'LONG', symbol: 'QQQ', tag: 'P2_MID_ETF' })
    const etfBreadth = makeBreadthSnapshot(etfHeld.fixture, {
      protocol: v60Thesis,
      observedAt: etfHeld.observedAt,
      symbol: 'QQQ',
      direction: 'down',
      targetBid: 99.39,
      targetAsk: 99.4,
    })
    expect(evalThesis(etfHeld, etfBreadth)).toMatchObject({ invalidated: true, reason: 'thesis-invalidated' })
    const etfWinner = makeManagedP2({
      side: 'LONG',
      symbol: 'QQQ',
      tag: 'P2_MID_ETF',
      entryPriceMicros: 98_500_000n,
      stopPriceMicros: 97_000_000n,
      stopLimitPriceMicros: 96_800_000n,
    })
    expect(evalThesis(etfWinner, etfBreadth)).toMatchObject({ invalidated: false, reason: 'not-underwater-gross' })
  })

  test('scopes inventory, cost basis, fills, and checkpoint to the second round trip and still-held legs', async () => {
    const baseEntry = nativeJevFixture(
      JevPurpose.Manage,
      at(106, 2),
      'paper',
      candidateJevProtocolV55Document,
    ).portfolio
    if (baseEntry.purpose !== JevPurpose.Manage) throw new Error('Expected managed fixture')
    const baseOrder = baseEntry.brokerState.orders[0]!
    // Terminal orders from an earlier closed round trip #1 at minute 45 ($105 entry) must not leak into round trip #2.
    const closedRoundTrip1Orders: readonly Order[] = [
      {
        ...baseOrder,
        intentId: '4'.repeat(64),
        brokerOrderId: 'rt1-entry',
        clientOrderId: 'rt1-entry-client',
        symbol: 'AAPL',
        side: OrderSide.Buy,
        limitPriceMicros: '105000000',
        quantityAtoms: '100000000000',
        filledQuantityAtoms: '100000000000',
        status: OrderStatus.Filled,
      },
      {
        ...baseOrder,
        intentId: '4'.repeat(64),
        brokerOrderId: 'rt1-exit',
        clientOrderId: 'rt1-exit-client',
        symbol: 'AAPL',
        side: OrderSide.Sell,
        limitPriceMicros: '104000000',
        quantityAtoms: '100000000000',
        filledQuantityAtoms: '100000000000',
        status: OrderStatus.Filled,
      },
    ]

    const rt2 = makeManagedP2({
      side: 'LONG',
      shares: 100n,
      entryMinute: 90,
      observedMinute: 106,
      observedSeconds: 2,
      entryPriceMicros: 100_000_000n,
      extraOrders: closedRoundTrip1Orders,
    })
    const rt2Breadth = makeBreadthSnapshot(rt2.fixture, {
      protocol: v60Thesis,
      observedAt: rt2.observedAt,
      entryMinute: 90,
      direction: 'down',
      targetBid: 99.39,
      targetAsk: 99.4,
    })
    const rt2Pricing = makeLiquidationSnapshot(rt2.fixture, v60Thesis, rt2.observedAt, rt2.symbol, 99.39, 99.4)
    const rt2Result = await runManagement(
      rt2.fixture,
      rt2.portfolio,
      v60Thesis,
      rt2.observedAt,
      rt2.symbol,
      rt2Pricing,
      rt2Breadth,
    )
    expect(rt2Result).toMatchObject({ _tag: 'Exit', target: { reason: JevExitReason.XenonThesisInvalidation } })

    // Price dropped from RT1's $105 entry, but rose above RT2's $100 entry -> must HOLD.
    const rt2PostEntryUp = makeBreadthSnapshot(rt2.fixture, {
      protocol: v60Thesis,
      observedAt: rt2.observedAt,
      entryMinute: 90,
      direction: 'down',
      targetEntryClose: 100.0,
      targetCloseAtCheckpoint: 100.2,
      targetBid: 100.19,
      targetAsk: 100.2,
    })
    expect(evalThesis(rt2, rt2PostEntryUp)).toMatchObject({
      invalidated: false,
      reason: 'no-post-entry-adverse-move',
    })

    // Broker cost basis leaking RT1's $105 entry basis fails closed before any breadth query.
    const leakedBasis = makeManagedP2({
      side: 'LONG',
      shares: 100n,
      entryMinute: 90,
      observedMinute: 106,
      observedSeconds: 2,
      entryPriceMicros: 100_000_000n,
      positionCostBasisOverrideMicros: 10_500_000_000n,
      extraOrders: closedRoundTrip1Orders,
    })
    expect(evalThesis(leakedBasis, rt2Breadth)).toMatchObject({
      invalidated: false,
      reason: 'not-eligible-checkpoint',
    })

    // Accounted partial disposal on held leg exits cleanly; unexplained qty reduction fails closed.
    const partialAccounted = makeManagedP2({
      side: 'LONG',
      shares: 100n,
      heldShares: 60n,
      protectionDisposalShares: 40n,
    })
    const validSnap = makeBreadthSnapshot(partialAccounted.fixture, {
      protocol: v60Thesis,
      observedAt: partialAccounted.observedAt,
      direction: 'down',
      targetBid: 99.39,
      targetAsk: 99.4,
    })
    expect(evalThesis(partialAccounted, validSnap)).toMatchObject({
      invalidated: true,
      reason: 'thesis-invalidated',
    })
    const unexplainedQtyPortfolio = {
      ...partialAccounted.portfolio,
      protectionDisposals: { quantityAtoms: '0', costBasisMicros: '0' },
    } as JevManagedPortfolio
    expect(evalThesis(partialAccounted, validSnap, unexplainedQtyPortfolio)).toMatchObject({
      invalidated: false,
      reason: 'not-eligible-checkpoint',
    })

    // Multi-leg cycle with earlier closed sibling leg (NVDA closed, AAPL still held).
    const multiLeg = makeManagedP2({
      side: 'LONG',
      symbol: 'AAPL',
      shares: 100n,
      siblingClosed: { symbol: 'NVDA', shares: 50n, priceMicros: 120_000_000n },
    })
    const multiSnap = makeBreadthSnapshot(multiLeg.fixture, {
      protocol: v60Thesis,
      observedAt: multiLeg.observedAt,
      direction: 'down',
      targetBid: 99.39,
      targetAsk: 99.4,
    })
    expect(evalThesis(multiLeg, multiSnap)).toMatchObject({ invalidated: true, reason: 'thesis-invalidated' })
    const closedNvdaPlan = multiLeg.portfolio.exitPolicy.plans['NVDA']!
    expect(
      Result.getOrThrow(
        evaluateXenonRollingThesisInvalidation({
          protocol: v60Thesis,
          plan: closedNvdaPlan,
          portfolio: multiLeg.portfolio,
          snapshot: multiSnap,
          sessionDate,
          observedAt: multiLeg.observedAt,
          symbol: 'NVDA',
        }),
      ),
    ).toMatchObject({ invalidated: false, reason: 'not-eligible-checkpoint' })
  })

  test('isolates foreign BE30 stop replacement commands from another leg while honoring same-leg BE30', async () => {
    const held = makeManagedP2({
      side: 'LONG',
      shares: 100n,
      entryPriceMicros: 100_000_000n,
      stopPriceMicros: 98_500_000n,
      stopLimitPriceMicros: 98_300_000n,
    })
    const breadth = makeBreadthSnapshot(held.fixture, {
      protocol: v60Thesis,
      observedAt: held.observedAt,
      direction: 'down',
      targetBid: 99.39,
      targetAsk: 99.4,
    })
    const entryOrder = held.portfolio.brokerState.orders[0]!
    const nvdaBe30 = makeBe30ForLeg({
      held,
      symbol: 'NVDA',
      intentId: '6'.repeat(64),
      parentBrokerOrderId: 'nvda-parent',
      stopBrokerOrderId: 'nvda-stop',
      stopClientOrderId: 'nvda-stop-client',
      profitBrokerOrderId: 'nvda-profit',
      profitClientOrderId: 'nvda-profit-client',
      entryPriceMicros: 100_000_000n,
      stopPriceMicros: 98_500_000n,
      stopLimitPriceMicros: 98_300_000n,
      profitLimitPriceMicros: 115_000_000n,
      qtyAtoms: 100_000_000_000n,
      asOf: at(50, 0),
    })
    // Simulate foreign BE30 leaking into AAPL's portfolio container; leg-scoping must ignore it everywhere.
    const withForeignBe30 = { ...held.portfolio, be30Command: nvdaBe30 } as JevManagedPortfolio
    expect(be30CommandForPlan(held.plan.levels, withForeignBe30)).toBeUndefined()
    expect(jevProtectiveStopCrossed(99_390_000n, held.plan.levels, withForeignBe30)).toBe(false)
    expect(evalThesis(held, breadth, withForeignBe30)).toMatchObject({
      invalidated: true,
      reason: 'thesis-invalidated',
    })

    const withMarketPrice = (p: JevManagedPortfolio, marketPriceMicros: string): JevManagedPortfolio => {
      const state = {
        ...p.brokerState,
        positions: p.brokerState.positions.map((pos) => ({ ...pos, marketPriceMicros })),
      }
      const hash = Result.getOrThrow(reconciledStateHash(state))
      return {
        ...p,
        brokerState: { ...state, reconciliation: { ...state.reconciliation, expectedHash: hash, observedHash: hash } },
      } as JevManagedPortfolio
    }
    // Bid below AAPL stop (98.50) with ask above (98.55) and mark 98.40 above AAPL stop-limit (98.30):
    // foreign NVDA BE30 (ratcheted > 99.80) must NOT trigger stop cancellation for AAPL.
    const stopSnap = makeLiquidationSnapshot(held.fixture, v60Thesis, held.observedAt, held.symbol, 98.4, 98.55)
    const exitTarget = Result.getOrThrow(
      decideJevExit({
        cycleId: held.fixture.draft.identity.cycleId,
        sessionDate,
        protocol: v60Thesis,
        portfolio: withMarketPrice(held.portfolio, '98400000'),
        observedAt: held.observedAt,
        symbol: held.symbol,
        trigger: {
          reason: JevExitReason.ProtectiveStop,
          manifest: stopSnap.manifest,
          rows: Result.getOrThrow(persistIntradayRecordRows(stopSnap)),
        },
      }),
    )
    const foreignStopTarget = {
      ...exitTarget,
      evidence: {
        ...exitTarget.evidence,
        portfolio: withMarketPrice(withForeignBe30, '98400000'),
      },
    }
    expect(armedNativeProtectionRequiresStopCancellation(foreignStopTarget, held.plan)).toBe(false)

    // Same-leg BE30 command IS honored for stop trigger, thesis invalidation, and stop-limit gap cancellation.
    const aaplBe30 = makeBe30ForLeg({
      held,
      symbol: 'AAPL',
      intentId: entryOrder.intentId!,
      parentBrokerOrderId: entryOrder.brokerOrderId,
      stopBrokerOrderId: 'stop-1',
      stopClientOrderId: 'stop-client-1',
      profitBrokerOrderId: 'profit-1',
      profitClientOrderId: 'profit-client-1',
      entryPriceMicros: 100_000_000n,
      stopPriceMicros: 98_500_000n,
      stopLimitPriceMicros: 98_300_000n,
      profitLimitPriceMicros: 115_000_000n,
      qtyAtoms: 100_000_000_000n,
      asOf: at(50, 0),
    })
    const withSameLegBe30 = { ...held.portfolio, be30Command: aaplBe30 } as JevManagedPortfolio
    expect(be30CommandForPlan(held.plan.levels, withSameLegBe30)).toEqual(aaplBe30)
    expect(jevProtectiveStopCrossed(99_390_000n, held.plan.levels, withSameLegBe30)).toBe(true)
    expect(evalThesis(held, breadth, withSameLegBe30)).toMatchObject({
      invalidated: false,
      reason: 'stop-already-crossed',
    })
    // Quote at 99.80/100.10 with mark 99.80 is above the original 98.30 stop-limit (and ask above stop),
    // but below the ratcheted BE30 stop-limit -> cancellation required ONLY due to same-leg BE30.
    expect(BigInt(aaplBe30.stopLimitPriceMicros)).toBeGreaterThan(99_800_000n)
    const gapBelowRatchet = makeLiquidationSnapshot(held.fixture, v60Thesis, held.observedAt, held.symbol, 99.8, 100.1)
    const gapTarget = {
      ...exitTarget,
      evidence: {
        ...exitTarget.evidence,
        portfolio: withMarketPrice(withSameLegBe30, '99800000'),
        trigger: {
          reason: JevExitReason.ProtectiveStop as const,
          manifest: gapBelowRatchet.manifest,
          rows: Result.getOrThrow(persistIntradayRecordRows(gapBelowRatchet)),
        },
      },
    }
    expect(armedNativeProtectionRequiresStopCancellation(gapTarget, held.plan)).toBe(true)
  })

  test('adverse cases fail closed and respect checkpoint schedule, decision delay, late fills, and exit priority', async () => {
    const held = makeManagedP2({ side: 'LONG', shares: 100n, entryPriceMicros: 100_000_000n })
    const validSnap = makeBreadthSnapshot(held.fixture, {
      protocol: v60Thesis,
      observedAt: held.observedAt,
      direction: 'down',
      targetBid: 99.39,
      targetAsk: 99.4,
    })

    // Red mark without benchmark flip, pre-entry spike, profitable LONG, recent snapback.
    expect(
      evalThesis(
        held,
        makeBreadthSnapshot(held.fixture, {
          protocol: v60Thesis,
          observedAt: held.observedAt,
          direction: 'down',
          otherCloseAtCheckpoint: 100.05,
          targetBid: 99.39,
          targetAsk: 99.4,
        }),
      ).invalidated,
    ).toBe(false)
    expect(
      evalThesis(
        held,
        makeBreadthSnapshot(held.fixture, {
          protocol: v60Thesis,
          observedAt: held.observedAt,
          direction: 'down',
          preEntrySpike: true,
          targetBid: 99.39,
          targetAsk: 99.4,
        }),
      ),
    ).toMatchObject({ invalidated: false, reason: 'no-post-entry-adverse-move' })
    const winner = makeManagedP2({
      side: 'LONG',
      shares: 100n,
      entryPriceMicros: 98_000_000n,
      stopPriceMicros: 96_530_000n,
      stopLimitPriceMicros: 96_337_000n,
    })
    expect(evalThesis(winner, validSnap)).toMatchObject({ invalidated: false, reason: 'not-underwater-gross' })
    expect(
      evalThesis(
        held,
        makeBreadthSnapshot(held.fixture, {
          protocol: v60Thesis,
          observedAt: held.observedAt,
          direction: 'down',
          snapbackRecent: true,
          targetBid: 99.39,
          targetAsk: 99.4,
        }),
      ).invalidated,
    ).toBe(false)

    // Quote quality failures including SIP feed mutation.
    for (const badQuoteOpts of [
      { quoteEventAt: new Date(Date.parse(held.observedAt) - v60Thesis.maximumQuoteAgeMs - 1_000).toISOString() },
      { omitTargetQuote: true },
      { targetBidSize: 0 },
      { targetAskSize: 0 },
      { targetBid: 99.41, targetAsk: 99.4 },
      { targetBid: 99.0, targetAsk: 99.8 },
      { targetBid: 99.39, targetAsk: 99.4, targetBidSize: 10 },
    ]) {
      expect(
        evalThesis(
          held,
          makeBreadthSnapshot(held.fixture, {
            protocol: v60Thesis,
            observedAt: held.observedAt,
            direction: 'down',
            ...badQuoteOpts,
          }),
        ).invalidated,
      ).toBe(false)
    }
    expect(
      evalThesis(held, {
        ...validSnap,
        latestQuotes: {
          ...validSnap.latestQuotes,
          [held.symbol]: { ...validSnap.latestQuotes[held.symbol]!, feed: 'sip' as const },
        },
      } as VerifiedStrategyMarketSnapshot),
    ).toMatchObject({ invalidated: false, reason: 'unverified-symbol-quote' })

    // Duplicate bar, future-ingested bar, missing entry bar.
    const dupBar = validSnap.bars.find((bar) => bar.symbol === held.symbol && bar.eventAt === at(60, 0))!
    for (const [badSnap, reason] of [
      [
        {
          ...validSnap,
          bars: [...validSnap.bars, { ...dupBar, sourceOffset: String(BigInt(dupBar.sourceOffset) + 1_000_000n) }],
        } as VerifiedStrategyMarketSnapshot,
        'ambiguous-bars',
      ],
      [
        {
          ...validSnap,
          bars: validSnap.bars.map((bar) =>
            bar.symbol === held.symbol && bar.eventAt === at(60, 0)
              ? { ...bar, ingestedAt: new Date(Date.parse(held.observedAt) + 5_000).toISOString() }
              : bar,
          ),
        } as VerifiedStrategyMarketSnapshot,
        'missing-post-entry-bars',
      ],
      [
        {
          ...validSnap,
          bars: validSnap.bars.filter((bar) => !(bar.symbol === held.symbol && bar.eventAt === at(45, 0))),
        } as VerifiedStrategyMarketSnapshot,
        'missing-post-entry-bars',
      ],
    ] as const) {
      expect(evalThesis(held, badSnap)).toMatchObject({ invalidated: false, reason })
    }

    // Missing, current-date, and zero-rangeBps xenonHistory fail closed (no 240bp ATR fallback).
    const noHistory = makeManagedP2({ side: 'LONG', includeHistory: false })
    expect(
      evalThesis(
        noHistory,
        makeBreadthSnapshot(noHistory.fixture, {
          protocol: v60Thesis,
          observedAt: noHistory.observedAt,
          direction: 'down',
          targetBid: 99.39,
          targetAsk: 99.4,
        }),
      ),
    ).toMatchObject({ invalidated: false, reason: 'missing-xenon-history' })
    const zeroRangeHistory = xenonHistory.map((day) => ({
      ...day,
      symbols: Object.fromEntries(Object.entries(day.symbols).map(([sym, stats]) => [sym, { ...stats, rangeBps: 0 }])),
    }))
    expect(
      evalThesis(held, validSnap, { ...held.portfolio, xenonHistory: zeroRangeHistory } as JevManagedPortfolio),
    ).toMatchObject({
      invalidated: false,
      reason: 'target-not-qualified',
    })
    const currentDateHistory = [...xenonHistory.slice(1), { ...xenonHistory.at(-1)!, sessionDate }]
    expect(
      evalThesis(held, validSnap, { ...held.portfolio, xenonHistory: currentDateHistory } as JevManagedPortfolio),
    ).toMatchObject({ invalidated: false, reason: 'incomplete-xenon-history' })

    // No loss reduction vs tightened plan stop-limit.
    const tightStop = makeManagedP2({
      side: 'LONG',
      shares: 100n,
      entryPriceMicros: 100_000_000n,
      stopPriceMicros: 99_350_000n,
      stopLimitPriceMicros: 99_340_000n,
    })
    expect(evalThesis(tightStop, validSnap)).toMatchObject({
      invalidated: false,
      reason: 'no-loss-reduction-vs-stop-limit',
    })

    // Schedule, decision delay, late partial fill, non-P2 wave, and exit priority.
    const noBreadth = () => {
      throw new Error('unexpected breadth lookup')
    }
    for (const caseHeld of [
      makeManagedP2({ observedMinute: 62, observedSeconds: 2 }),
      makeManagedP2({ observedMinute: 61, observedSeconds: 0.5 }),
      makeManagedP2({ observedMinute: 61, observedSeconds: 2, extraFillAt: at(61, 1) }),
      makeManagedP2({ tag: 'F3_W1B_ETF', entryMinute: 30, observedMinute: 61, observedSeconds: 2 }),
    ]) {
      const p = makeLiquidationSnapshot(caseHeld.fixture, v60Thesis, caseHeld.observedAt, caseHeld.symbol, 99.39, 99.4)
      expect(
        await runManagement(
          caseHeld.fixture,
          caseHeld.portfolio,
          v60Thesis,
          caseHeld.observedAt,
          caseHeld.symbol,
          p,
          noBreadth,
        ),
      ).toMatchObject({ _tag: 'Wait', details: { waitReason: 'JEV_POSITION_HELD' } })
    }

    const stoppedPricing = makeLiquidationSnapshot(held.fixture, v60Thesis, held.observedAt, held.symbol, 98.4, 98.45)
    expect(
      await runManagement(
        held.fixture,
        held.portfolio,
        v60Thesis,
        held.observedAt,
        held.symbol,
        stoppedPricing,
        noBreadth,
      ),
    ).toMatchObject({ _tag: 'Exit', target: { reason: JevExitReason.ProtectiveStop } })

    const maxHold = makeManagedP2({ entryMinute: 45, observedMinute: 46 + 149, observedSeconds: 20 })
    const maxHoldResult = await runManagement(
      maxHold.fixture,
      maxHold.portfolio,
      v60Thesis,
      maxHold.observedAt,
      maxHold.symbol,
      noBreadth as unknown as VerifiedStrategyMarketSnapshot,
      noBreadth,
    )
    expect(maxHoldResult).toMatchObject({ _tag: 'Exit', target: { reason: JevExitReason.MaximumHold } })

    const released = makeManagedP2({ exitRequestedAt: held.observedAt })
    expect(
      await runManagement(
        released.fixture,
        released.portfolio,
        v60Thesis,
        released.observedAt,
        released.symbol,
        stoppedPricing,
        noBreadth,
      ),
    ).toMatchObject({ _tag: 'Exit', target: { reason: JevExitReason.ProtectionReleased } })

    expect(
      Result.isSuccess(
        validateJevPositionEvidence({
          cycleId: held.fixture.draft.identity.cycleId,
          sessionDate,
          protocol: v60Thesis,
          portfolio: held.portfolio,
          observedAt: held.observedAt,
          symbol: held.symbol,
        }),
      ),
    ).toBe(true)
    const pricing = makeLiquidationSnapshot(held.fixture, v60Thesis, held.observedAt, held.symbol, 99.39, 99.4)
    expect(
      Result.isSuccess(
        decideJevPositionHold({
          cycleId: held.fixture.draft.identity.cycleId,
          sessionDate,
          protocol: v60Thesis,
          portfolio: held.portfolio,
          observedAt: held.observedAt,
          symbol: held.symbol,
          authorityGenerationHash: '1'.repeat(64),
          source: { manifest: pricing.manifest, rows: Result.getOrThrow(persistIntradayRecordRows(pricing)) },
        }),
      ),
    ).toBe(true)
  })
})
