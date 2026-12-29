import { describe, expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import {
  AssetClass,
  MarketCalendarObservationSchema,
  OrderClass,
  OrderSide as BrokerOrderSide,
  OrderStatus as BrokerOrderStatus,
  OrderType as BrokerOrderType,
  TimeInForce as BrokerTimeInForce,
  type BrokerReadShape,
  type Order as BrokerOrder,
} from '../broker/alpaca/model'
import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import { buildAtomicStopReplaceRequest, verifyReplacedStopLineage } from '../broker/alpaca/replace-order'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../broker/identity'
import { cryptoMaximumTakerFeeBps } from '../broker/crypto-fees'
import { AutonomousCycleSchema, CycleState, type AutonomousCycle } from '../cycle/model'
import { canonicalHashV1Result } from '../hash'
import { verifyReplayReplacement } from '../intraday-replay/be30-broker'
import { jevPositionExitPolicy } from '../jev/exit-policy'
import { JevExitReason, activeBe30CommandForSymbol, jevProtectiveStopCrossed, type JevExitTarget } from '../jev/exit'
import { decideJevPositionHold } from '../jev/hold'
import { nativeJevCycleDraft } from '../jev/native.test-support'
import { jevBehaviorHash } from '../jev/protocol'
import { JevPurpose, decodeJevPortfolio, type JevManagedPortfolio } from '../jev/portfolio'
import {
  candidateJevProtocolV52Document,
  candidateJevProtocolV52Identity,
  candidateJevProtocolV59Identity,
  candidateJevProtocolV60Document,
  candidateJevProtocolV60Identity,
  candidateJevProtocolV61Document,
  candidateJevProtocolV61Identity,
  decodeJevProtocol,
  isJevProtocolV60,
  isJevProtocolV60OrNewer,
  isJevProtocolV61,
  matchesQualifyingJevProtocolIdentity,
  v59EquityPolicyHash,
  v60EquityPolicyHash,
  v61EquityPolicy,
  v61EquityPolicyHash,
} from '../jev/protocol'
import { hasBreakevenRatchetProtocol } from '../jev/protocol-features'
import { jevPricingQuery } from '../jev/runtime'
import { isV60PaperXenonProtocol, isXenonV60LineagePaperProtocol } from '../jev/xenon-rolling-flags'
import { IntradaySnapshotPurpose, type IntradayMarketDataService } from '../market-data/intraday/model'
import { advanceBe30 } from '../observe-composition/be30'
import { quantityScale } from '../quantity'
import type { ReconciledProtectionGroup } from '../reconciliation/broker-reconciler-model'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { IsoDateSchema } from '../schemas'
import { calculateSessionFees } from '../strategy/execution-model/fees'
import type { FundedEntryExitPlan } from '../strategy/funded-exit-plan'
import { planXenonProtectiveBracket } from '../strategy/xenon-intraday-core/signals'
import { resolveExecutionOrderTerms } from '../system-assessment/execution-order-terms'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import {
  persistIntradayRecordRows,
  verifyIntradaySnapshotQuery,
  verifyIntradaySnapshotRequest,
} from '../market-data/intraday/verification'
import { decodeIntradayQuoteRows } from '../market-data/intraday/rows'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import {
  be30ConfigForProtocol,
  be30CostBuffer,
  decodeBe30Command,
  makeBe30Command,
  reproduceBe30Plan,
  v52Be20Config,
  v61CloseTrail50Config,
  type Be30Command,
} from './be30'
import { reconcileBe30 } from './be30-reconciliation'
import { be30Basis, be30Snapshot } from './be30.test-support'
import {
  BrokerAccess,
  grantedCapitalAuthority,
  makeExecutionAuthority,
  type ExecutionStrategyIdentity,
} from './authority'
import { makeBrokerStateCache } from './broker-state-cache'
import {
  AccountStatus,
  OrderSide,
  OrderStatus,
  OrderType,
  ReconciliationStatus,
  TimeInForce,
  type Fill,
  type Order,
  type Position,
} from './contracts'
import {
  closeTrail50SessionHoldDynamicExitPolicy,
  closeTrail50SessionHoldDynamicExitPolicyHash,
  evaluateDynamicExitPolicy,
  type DynamicExitSnapshot,
} from './dynamic-exit-policy'
import { armedNativeProtectionRequiresStopCancellation, decidePositionProtection } from './position-protection'
import { makeV8PaperExecutionRiskPolicy } from './risk-policy'
import { makeExecutionProgram } from './runtime-program'
import { intentStoreFixture, mutationStoreFixture } from '../testing/execution-stores.test-support'

const entry = 100_000_000n
const collar20Bps = 200_000n
const feeBuffer5Bps = 50_000n
const initialStopDist = 1_500_000n
const filledAt = '2026-12-29T15:00:15.000Z'
const asOf = '2026-12-29T15:05:02.000Z'
const throughAt = '2026-12-29T15:05:00.000Z'
const accountId = 'e6fe16f3-64a4-4921-8928-cadf02f92f98'
const generationHash = 'a'.repeat(64)
const intentId = '1'.repeat(64)
const entryDecisionHash = '2'.repeat(64)
const parentBrokerOrderId = '10000000-0000-4000-8000-000000000001'
const stopBrokerOrderId = '20000000-0000-4000-8000-000000000002'
const profitBrokerOrderId = '30000000-0000-4000-8000-000000000003'
const replacementStopBrokerOrderId = '40000000-0000-4000-8000-000000000004'
const shares = 100n
const quantityAtoms = (shares * quantityScale).toString()

const makeCloseTrailSnapshot = (
  side: 'LONG' | 'SHORT',
  input: {
    readonly peakMoveMicros: bigint
    readonly marketMoveMicros?: bigint
    readonly entryPriceMicros?: bigint
    readonly initialStopDistMicros?: bigint
    readonly offsetMicros?: bigint
    readonly feeBufferMicros?: bigint
    readonly symbol?: string
    readonly stopPriceMicros?: bigint
    readonly stopLimitPriceMicros?: bigint
  },
): DynamicExitSnapshot => {
  const dir = side === 'LONG' ? 1n : -1n
  const entryPrice = input.entryPriceMicros ?? entry
  const initialStop = entryPrice - dir * (input.initialStopDistMicros ?? initialStopDist)
  const offset = input.offsetMicros ?? collar20Bps
  const market = entryPrice + dir * (input.marketMoveMicros ?? input.peakMoveMicros)
  return {
    symbol: input.symbol ?? 'NVDA',
    side,
    asOf: '2026-12-29T15:05:00.000Z',
    feeSlippageBufferMicros: input.feeBufferMicros ?? feeBuffer5Bps,
    entry: {
      filledAt: '2026-12-29T15:00:00.000Z',
      priceMicros: entryPrice,
      status: BrokerOrderStatus.Filled,
      orderedQuantityAtoms: quantityScale * shares,
      filledQuantityAtoms: quantityScale * shares,
    },
    protection: {
      observedAt: '2026-12-29T15:05:00.000Z',
      openQuantityAtoms: quantityScale * shares,
      stopQuantityAtoms: quantityScale * shares,
      stopFilledQuantityAtoms: 0n,
      stopStatus: BrokerOrderStatus.New,
      initialStopPriceMicros: initialStop,
      stopPriceMicros: input.stopPriceMicros ?? initialStop,
      stopLimitPriceMicros: input.stopLimitPriceMicros ?? initialStop - dir * offset,
    },
    quote: {
      symbol: input.symbol ?? 'NVDA',
      observedAt: '2026-12-29T15:05:00.000Z',
      bidMicros: market,
      askMicros: market,
    },
    completedBarMfe: {
      throughAt: '2026-12-29T15:05:00.000Z',
      peakPriceMicros: entryPrice + dir * input.peakMoveMicros,
    },
  }
}

const runAtObservedTime = <A, E>(effect: Effect.Effect<A, E>, instant = asOf) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(instant))
      return yield* effect
    }).pipe(Effect.provide(TestClock.layer())),
  )

const unusedBrokerRead: BrokerReadShape = {
  account: Effect.die('unused'),
  accountConfiguration: Effect.die('unused'),
  assetBySymbol: () => Effect.die('unused'),
  positions: Effect.die('unused'),
  orders: () => Effect.die('unused'),
  orderById: () => Effect.die('unused'),
  orderByClientId: () => Effect.die('unused'),
  feeActivities: () => Effect.die('unused'),
  fillActivities: () => Effect.die('unused'),
  marketCalendar: () => Effect.die('unused'),
}

const makeCalendar = () => {
  const date = Schema.decodeUnknownSync(IsoDateSchema)('2026-12-29')
  return Schema.decodeUnknownSync(MarketCalendarObservationSchema)(
    Result.getOrThrow(
      normalizeMarketCalendarResult(
        [{ session_open: '0400', session_close: '2000', date, open: '09:30', close: '16:00' }],
        {
          start: date,
          end: date,
        },
      ),
    ),
  )
}

const makeBarSeries = (
  symbol: string,
  side: 'LONG' | 'SHORT',
  barsSpec: readonly {
    readonly minuteOffset: number
    readonly high: number
    readonly low: number
    readonly close: number
  }[],
) =>
  barsSpec.map((spec) => ({
    symbol,
    eventAt: new Date(Date.parse('2026-12-29T15:01:00.000Z') + spec.minuteOffset * 60_000).toISOString(),
    ingestedAt: new Date(Date.parse('2026-12-29T15:02:00.500Z') + spec.minuteOffset * 60_000).toISOString(),
    open: 100,
    high: spec.high,
    low: spec.low,
    close: spec.close,
    volume: 10_000,
    tradeCount: '100',
    vwap: spec.close,
    final: true,
    feed: 'iex' as const,
    side,
  }))

const buildEndToEndFixture = (input: {
  readonly protocol: typeof candidateJevProtocolV60Document | typeof candidateJevProtocolV61Document
  readonly side: 'LONG' | 'SHORT'
  readonly barsSpec: readonly {
    readonly minuteOffset: number
    readonly high: number
    readonly low: number
    readonly close: number
  }[]
  readonly quotePriceDollars: number
  readonly quoteEventAt?: string
  readonly protectionObservedAt?: string
  readonly partialFill?: boolean
  readonly exitRequestedAt?: string | null
  readonly observedAtOverride?: string
  readonly filledAtOverride?: string
  readonly tagOverride?: 'F1_DIR_SEMI' | 'P2_MID_SEMI'
  readonly captureExcursionQuery?: (query: Parameters<IntradayMarketDataService['loadSnapshot']>[0]) => void
}) => {
  const { protocol, side } = input
  const short = side === 'SHORT'
  const symbol = 'NVDA'
  const calendar = makeCalendar()
  const entryFilledAt = input.filledAtOverride ?? filledAt
  const observedAt = input.observedAtOverride ?? asOf
  const quoteEventAt = input.quoteEventAt ?? observedAt
  const protectionObservedAt = input.protectionObservedAt ?? observedAt
  const tag = input.tagOverride ?? 'F1_DIR_SEMI'
  const maximumHoldingMinutes = tag === 'P2_MID_SEMI' ? 149 : 119
  const bracket = planXenonProtectiveBracket({
    symbol,
    side,
    refPriceMicros: entry,
    stopBps: 150,
    stopLimitSlippageBps: 20,
    entryLimitSlippageBps: 10,
    safetyTakeProfitBps: 1500,
  })
  if (bracket === null || bracket.safetyTakeProfitPriceMicros === null) {
    throw new Error('Expected valid Xenon bracket')
  }
  const stopPriceMicros = bracket.stopPriceMicros.toString()
  const stopLimitPriceMicros = bracket.stopLimitPriceMicros.toString()
  const profitLimitPriceMicros = bracket.safetyTakeProfitPriceMicros.toString()
  const entryNotionalMicros = (shares * entry).toString()
  const maxEntryPrice = entry.toString()
  const exitPlan: FundedEntryExitPlan = short
    ? {
        schemaVersion: 'bayn.jev-short-funded-exit-plan.v1' as const,
        levels: {
          schemaVersion: 'bayn.jev-short-strategy-exit-plan.v1' as const,
          positionSide: 'SHORT' as const,
          rule: 'source-anchored-complete-plan' as const,
          proposalId: '5'.repeat(64),
          source: {
            setup: 'XENON_V2D' as const,
            tag,
            targetBasis: 'PROTECTIVE_BRACKET' as const,
          },
          symbol,
          sourceStartAt: '2026-12-29T14:30:00.000Z',
          sourceEndAt: '2026-12-29T15:00:00.000Z',
          maximumHoldingMinutes,
          minimumEntryPriceMicros: maxEntryPrice,
          stopPriceMicros,
          stopLimitPriceMicros,
          profitLimitPriceMicros,
        },
        maximumQuantityAtoms: quantityAtoms,
        saleNetProceedsMicros: (shares * entry - 10_000n).toString(),
        collateralMicros: ((shares * entry * 3n) / 2n).toString(),
        estimatedStopPnlMicros: (-shares * (bracket.stopLimitPriceMicros - entry) - 10_000n).toString(),
        estimatedTargetPnlMicros: (shares * (entry - bracket.safetyTakeProfitPriceMicros) - 10_000n).toString(),
      }
    : {
        schemaVersion: 'bayn.jev-funded-exit-plan.v4' as const,
        levels: {
          schemaVersion: 'bayn.jev-strategy-exit-plan.v4' as const,
          rule: 'source-anchored-complete-plan' as const,
          proposalId: '5'.repeat(64),
          source: {
            setup: 'XENON_V2D' as const,
            tag,
            targetBasis: 'PROTECTIVE_BRACKET' as const,
          },
          symbol,
          sourceStartAt: '2026-12-29T14:30:00.000Z',
          sourceEndAt: '2026-12-29T15:00:00.000Z',
          maximumHoldingMinutes,
          maximumEntryPriceMicros: maxEntryPrice,
          stopPriceMicros,
          stopLimitPriceMicros,
          profitLimitPriceMicros,
        },
        maximumQuantityAtoms: quantityAtoms,
        acquisitionCostMicros: (shares * entry + 10_000n).toString(),
        estimatedStopNetMicros: (shares * bracket.stopLimitPriceMicros - 10_000n).toString(),
        estimatedTargetNetMicros: (shares * bracket.safetyTakeProfitPriceMicros - 10_000n).toString(),
      }
  const draft = nativeJevCycleDraft(protocol, calendar, accountId, '3'.repeat(64))
  const parameterHash =
    protocol.schemaVersion === 'bayn.jev.protocol.v61'
      ? candidateJevProtocolV61Identity.parameterHash
      : candidateJevProtocolV60Identity.parameterHash
  const cycleId = draft.identity.cycleId
  const cycle: AutonomousCycle = Schema.decodeUnknownSync(AutonomousCycleSchema)({
    ...draft,
    bindings: {
      snapshotId: '6'.repeat(64),
      decisionHash: entryDecisionHash,
    },
    state: CycleState.Active,
    stateVersion: 1,
    createdAt: entryFilledAt,
    updatedAt: observedAt,
  })
  const entryFilledQty = input.partialFill ? (50n * quantityScale).toString() : quantityAtoms
  const parentOrder: Order = {
    schemaVersion: 'bayn.order.v3',
    accountId,
    brokerOrderId: parentBrokerOrderId,
    clientOrderId: 'parent-client-v61',
    intentId,
    symbol,
    side: short ? OrderSide.Sell : OrderSide.Buy,
    orderType: OrderType.Limit,
    timeInForce: TimeInForce.Day,
    quantityAtoms,
    filledQuantityAtoms: entryFilledQty,
    limitPriceMicros: entry.toString(),
    status: input.partialFill ? OrderStatus.PartiallyFilled : OrderStatus.Filled,
    observedAt: protectionObservedAt,
  }
  const profitOrder: Order = {
    schemaVersion: 'bayn.order.v3',
    accountId,
    brokerOrderId: profitBrokerOrderId,
    clientOrderId: 'profit-client-v61',
    intentId,
    parentBrokerOrderId,
    symbol,
    side: short ? OrderSide.Buy : OrderSide.Sell,
    orderType: OrderType.Limit,
    timeInForce: TimeInForce.Day,
    quantityAtoms,
    filledQuantityAtoms: '0',
    limitPriceMicros: profitLimitPriceMicros,
    status: OrderStatus.New,
    observedAt: protectionObservedAt,
  }
  const stopOrder: Order = {
    schemaVersion: 'bayn.order.v3',
    accountId,
    brokerOrderId: stopBrokerOrderId,
    clientOrderId: 'stop-client-v61',
    intentId,
    parentBrokerOrderId,
    symbol,
    side: short ? OrderSide.Buy : OrderSide.Sell,
    orderType: OrderType.StopLimit,
    timeInForce: TimeInForce.Day,
    quantityAtoms,
    filledQuantityAtoms: '0',
    stopPriceMicros,
    limitPriceMicros: stopLimitPriceMicros,
    status: OrderStatus.New,
    observedAt: protectionObservedAt,
  }
  const positionQty = (short ? -1n : 1n) * BigInt(entryFilledQty)
  const marketPriceMicros = BigInt(Math.round(input.quotePriceDollars * 1_000_000))
  const positions: readonly Position[] = [
    {
      schemaVersion: 'bayn.position.v2',
      accountId,
      symbol,
      quantityAtoms: positionQty.toString(),
      costBasisMicros: ((positionQty * entry) / quantityScale).toString(),
      marketPriceMicros: marketPriceMicros.toString(),
      marketValueMicros: ((positionQty * marketPriceMicros) / quantityScale).toString(),
      unrealizedPnlMicros: ((positionQty * (marketPriceMicros - entry)) / quantityScale).toString(),
      averageEntryPriceMicros: entry.toString(),
      observedAt: protectionObservedAt,
    },
  ]
  const entryFills: readonly Fill[] = [
    {
      schemaVersion: 'bayn.fill.v2',
      accountId,
      fillId: '7'.repeat(64),
      brokerOrderId: parentBrokerOrderId,
      clientOrderId: parentOrder.clientOrderId,
      intentId,
      symbol,
      side: short ? OrderSide.Sell : OrderSide.Buy,
      quantityAtoms: entryFilledQty,
      priceAtoms: (entry * 1_000n).toString(),
      feeMicros: '0',
      occurredAt: entryFilledAt,
    },
  ]
  const orders: readonly Order[] = [parentOrder, profitOrder, stopOrder]
  const rawState = {
    account: {
      schemaVersion: 'bayn.paper-account-snapshot.v2' as const,
      accountId,
      status: AccountStatus.Active,
      currency: 'USD' as const,
      cashMicros: '100000000000',
      buyingPowerMicros: '200000000000',
      equityMicros: '100000000000',
      cryptoFeeTier: null,
      observedAt: protectionObservedAt,
    },
    positions,
    positionsObservedAt: protectionObservedAt,
    orders,
    ordersObservedAt: protectionObservedAt,
    accountingHash: '8'.repeat(64),
    unknownOrderCount: 0 as const,
  }
  const reconHash = Result.getOrThrow(reconciledStateHash(rawState))
  const brokerState = {
    ...rawState,
    reconciliation: {
      schemaVersion: 'bayn.paper-reconciliation.v1' as const,
      reconciliationId: reconHash,
      accountId,
      expectedHash: reconHash,
      observedHash: reconHash,
      contentHash: reconHash,
      status: ReconciliationStatus.Exact,
      discrepancies: [],
      reconciledAt: protectionObservedAt,
    },
  }
  const portfolio = Result.getOrThrow(
    decodeJevPortfolio({
      purpose: JevPurpose.Manage,
      concurrentDisjointPositions: true,
      brokerState,
      entryDecisionHash,
      exitPolicy: jevPositionExitPolicy(protocol, { [symbol]: exitPlan }),
      protectionIntentIds: [intentId],
      exitRequestedAt: input.exitRequestedAt ?? null,
      profitExitRequested: false,
      entryIntentIds: [intentId],
      entryFills,
      entryInventoryDebit: { quantityAtoms: '0', costBasisMicros: '0' },
      protectionDisposals: { quantityAtoms: '0', costBasisMicros: '0' },
    }),
  ) as JevManagedPortfolio

  const liqQuery = Result.getOrThrow(
    jevPricingQuery(cycle, protocol, calendar, observedAt, [symbol], IntradaySnapshotPurpose.Liquidation),
  )
  const rawLiq = makeIntradayMomentumTestSnapshot(protocol, { ...liqQuery, archiveWatermarks: [] }, {})
  const lastRawQuote = rawLiq.quotes.findLast((q) => q.symbol === symbol) ?? rawLiq.quotes[0]!
  const liqQuote = {
    ...lastRawQuote,
    symbol,
    bidPrice: input.quotePriceDollars,
    askPrice: Number((input.quotePriceDollars + 0.01).toFixed(2)),
    bidSize: 500,
    askSize: 500,
    eventAt: quoteEventAt,
    ingestedAt: quoteEventAt,
    feed: 'iex' as const,
  }
  const liqSnap = streamingFixtureFromRaw(
    {
      bars: rawLiq.bars.filter((bar) => bar.symbol === symbol),
      trades: rawLiq.trades.filter((trade) => trade.symbol === symbol),
      quotes: [liqQuote],
    },
    liqQuery,
  ).snapshot
  const liqRows = Result.getOrThrow(persistIntradayRecordRows(liqSnap))
  const hold = Result.getOrThrow(
    decideJevPositionHold({
      cycleId,
      sessionDate: '2026-12-29',
      protocol,
      portfolio,
      observedAt,
      symbol,
      authorityGenerationHash: generationHash,
      source: { manifest: liqSnap.manifest, rows: liqRows },
    }),
  )

  const commonBrokerOrder = {
    accountId,
    assetId: '30000000-0000-4000-8000-000000000099',
    symbol,
    quantityAtoms,
    createdAt: entryFilledAt,
    submittedAt: entryFilledAt,
    updatedAt: protectionObservedAt,
    observedAt: protectionObservedAt,
    extendedHours: false,
    timeInForce: BrokerTimeInForce.Day,
    assetClass: AssetClass.UsEquity,
    orderClass: OrderClass.Bracket,
  } as const
  const takeProfitBrokerLeg: BrokerOrder = {
    ...commonBrokerOrder,
    brokerOrderId: profitBrokerOrderId,
    clientOrderId: profitOrder.clientOrderId,
    parentBrokerOrderId,
    side: short ? BrokerOrderSide.Buy : BrokerOrderSide.Sell,
    orderType: BrokerOrderType.Limit,
    limitPriceMicros: profitLimitPriceMicros,
    filledQuantityAtoms: '0',
    status: BrokerOrderStatus.New,
  }
  const stopBrokerLeg: BrokerOrder = {
    ...takeProfitBrokerLeg,
    brokerOrderId: stopBrokerOrderId,
    clientOrderId: stopOrder.clientOrderId,
    orderType: BrokerOrderType.StopLimit,
    stopPriceMicros,
    limitPriceMicros: stopLimitPriceMicros,
  }
  const parentBrokerOrder: BrokerOrder = {
    ...commonBrokerOrder,
    brokerOrderId: parentBrokerOrderId,
    clientOrderId: parentOrder.clientOrderId,
    side: short ? BrokerOrderSide.Sell : BrokerOrderSide.Buy,
    orderType: BrokerOrderType.Limit,
    limitPriceMicros: entry.toString(),
    filledQuantityAtoms: entryFilledQty,
    filledAveragePriceMicros: entry.toString(),
    status: input.partialFill ? BrokerOrderStatus.PartiallyFilled : BrokerOrderStatus.Filled,
    legs: [takeProfitBrokerLeg, stopBrokerLeg],
  }
  const evidence = {
    requestId: 'req-v61',
    contentHash: '9'.repeat(64),
    status: 200,
    observedAt: protectionObservedAt,
  }
  const group: ReconciledProtectionGroup = {
    intentId,
    symbol,
    quantityAtoms,
    protection: {
      _tag: short ? 'EquityShortBracket' : 'Bracket',
      stopPriceMicros,
      stopLimitPriceMicros,
      profitLimitPriceMicros,
    },
    parent: { value: parentBrokerOrder, evidence },
  }

  const barSpecRows = makeBarSeries(symbol, side, input.barsSpec)
  const marketData: IntradayMarketDataService = {
    check: Effect.void,
    verifyReference: () => Effect.die('unused'),
    loadSnapshot: (query) => {
      input.captureExcursionQuery?.(query)
      const raw = makeIntradayMomentumTestSnapshot(protocol, { ...query, archiveWatermarks: [] }, {})
      const symBars = raw.bars.filter((bar) => bar.symbol === symbol)
      const bars = barSpecRows.map((spec, idx) => {
        const template = symBars[idx] ?? symBars[0]!
        return {
          ...template,
          symbol,
          eventAt: spec.eventAt,
          ingestedAt: spec.ingestedAt,
          open: spec.open,
          high: spec.high,
          low: spec.low,
          close: spec.close,
          volume: spec.volume,
          tradeCount: spec.tradeCount,
          vwap: spec.vwap,
          final: true,
          feed: 'iex' as const,
        }
      })
      return Effect.succeed(
        streamingFixtureFromRaw(
          {
            bars,
            trades: raw.trades.filter((trade) => trade.symbol === symbol),
            quotes: raw.quotes.filter((quote) => quote.symbol === symbol),
          },
          query,
        ).snapshot,
      )
    },
  }

  const strategyIdentity: ExecutionStrategyIdentity = {
    name: 'jev',
    behaviorHash: jevBehaviorHash,
    parameterHash,
    parameterSchemaVersion: protocol.schemaVersion,
  }
  const authority = Result.getOrThrow(
    makeExecutionAuthority({
      brokerIdentity: Result.getOrThrow(
        makeBrokerIdentity({
          schemaVersion: 'bayn.broker-identity.v2',
          provider: BrokerProvider.Alpaca,
          environment: BrokerEnvironment.Sandbox,
          accountId,
        }),
      ),
      brokerAccess: BrokerAccess.Mutation,
      capitalAuthority: grantedCapitalAuthority(generationHash),
      strategy: strategyIdentity,
      observedAt,
    }),
  )
  const riskPolicy = Result.getOrThrow(makeV8PaperExecutionRiskPolicy(accountId, protocol.universe))
  const patches: { command: Be30Command; priorStop: BrokerOrder; replacementStop: BrokerOrder }[] = []
  const reservedCommands: Be30Command[] = []
  const baseIntentStore = intentStoreFixture({})
  const program = Result.getOrThrow(
    makeExecutionProgram(authority, {
      brokerStateCache: makeBrokerStateCache(accountId, generationHash),
      brokerRead: unusedBrokerRead,
      brokerMutation: {
        submit: () => Effect.die('submit forbidden'),
        cancel: () => Effect.die('cancel forbidden'),
        replaceStopOrder: (replaceInput) =>
          Effect.sync(() => {
            const request = Result.getOrThrow(buildAtomicStopReplaceRequest(replaceInput.request))
            const priorStop: BrokerOrder = {
              ...stopBrokerLeg,
              status: BrokerOrderStatus.Replaced,
              replacedBy: replacementStopBrokerOrderId,
              replacedAt: observedAt,
            }
            const replacementStop: BrokerOrder = {
              ...stopBrokerLeg,
              brokerOrderId: replacementStopBrokerOrderId,
              clientOrderId: request.clientOrderId,
              replaces: stopBrokerOrderId,
              stopPriceMicros: request.stopPriceMicros.toString(),
              limitPriceMicros: request.stopLimitPriceMicros.toString(),
              status: BrokerOrderStatus.New,
            }
            const lineage = Result.getOrThrow(
              verifyReplacedStopLineage({
                request,
                priorStop,
                replacementStop,
                expectedQuantityAtoms: quantityAtoms,
                takeProfitLeg: takeProfitBrokerLeg,
                priorTakeProfitLeg: takeProfitBrokerLeg,
              }),
            )
            if (replaceInput.be30 !== undefined) {
              patches.push({ command: replaceInput.be30, priorStop, replacementStop })
            }
            return {
              request,
              priorStop,
              replacementStop,
              takeProfitLeg: takeProfitBrokerLeg,
              lineage,
              patchEvidence: evidence,
              priorReadbackEvidence: evidence,
              parentReadbackEvidence: evidence,
            }
          }),
      },
      intentStore: {
        ...baseIntentStore,
        transmitBe30: (command, transmit) =>
          Effect.gen(function* () {
            reservedCommands.push(command)
            return yield* transmit
          }),
      },
      mutationStore: mutationStoreFixture({}),
      writerFence: { transaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect } as never,
      riskPolicy,
      verifyBrokerStateVersion: () => Effect.die('unused'),
      readFinalExecutionRiskContext: () => Effect.die('unused'),
      persistedCapitalGrants: { read: () => Effect.die('unused'), lockForSubmit: () => Effect.die('unused') },
      currentUtcInstant: Effect.succeed(observedAt),
    }),
  )

  return {
    cycle,
    calendar,
    hold,
    group,
    marketData,
    program,
    patches,
    reservedCommands,
    parentBrokerOrder,
    takeProfitBrokerLeg,
    stopBrokerLeg,
    bracket,
    exitPlan,
    portfolio,
    entryNotionalMicros,
  }
}

describe('CLOSE_TRAIL_BPS net-of-costs floor and cross-symbol command scoping', () => {
  for (const side of ['LONG', 'SHORT'] as const) {
    const dir = side === 'LONG' ? 1n : -1n

    test(`${side} holds at +50bp and +75bp close when stop-limit fails to clear entry + cost buffer`, () => {
      for (const peakMoveMicros of [500_000n, 750_000n]) {
        const decision = Result.getOrThrow(
          evaluateDynamicExitPolicy(
            closeTrail50SessionHoldDynamicExitPolicy,
            makeCloseTrailSnapshot(side, { peakMoveMicros }),
          ),
        )
        expect(decision).toEqual({
          initialRiskMicros: initialStopDist,
          kind: 'HOLD',
          reason: 'NO_TIGHTENING',
        })
      }
    })

    test(`${side} ratchets at +80bp and +100bp close with stop-limit strictly clearing entry + cost buffer`, () => {
      for (const peakMoveMicros of [800_000n, 1_000_000n]) {
        const decision = Result.getOrThrow(
          evaluateDynamicExitPolicy(
            closeTrail50SessionHoldDynamicExitPolicy,
            makeCloseTrailSnapshot(side, { peakMoveMicros }),
          ),
        )
        expect(decision.kind).toBe('RATCHET')
        if (decision.kind === 'RATCHET') {
          expect(dir * (decision.stopLimitPriceMicros - entry)).toBeGreaterThan(feeBuffer5Bps)
        }
      }
    })

    test(`${side} activeBe30CommandForSymbol and jevProtectiveStopCrossed scope by symbol, decision, intent, and replacement lineage`, () => {
      const aaplSnap = be30Snapshot(side)
      const aaplCommand = Result.getOrThrow(makeBe30Command(be30Basis, aaplSnap))
      expect(aaplCommand).not.toBeNull()
      if (aaplCommand === null) throw new Error('Expected AAPL command')
      const closeSide = side === 'SHORT' ? OrderSide.Buy : OrderSide.Sell
      const qtyStr = aaplSnap.entry.filledQuantityAtoms.toString()
      const profitOrder: Order = {
        schemaVersion: 'bayn.order.v3',
        accountId: aaplCommand.accountId,
        brokerOrderId: aaplCommand.profitBrokerOrderId,
        clientOrderId: aaplCommand.profitClientOrderId,
        intentId: aaplCommand.intentId,
        parentBrokerOrderId: aaplCommand.parentBrokerOrderId,
        symbol: 'AAPL',
        side: closeSide,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: qtyStr,
        filledQuantityAtoms: '0',
        limitPriceMicros: aaplSnap.protection.takeProfit!.priceMicros.toString(),
        status: OrderStatus.New,
        observedAt: aaplSnap.asOf,
      }
      const priorOrder: Order = {
        ...profitOrder,
        brokerOrderId: aaplSnap.protection.identity!.brokerOrderId,
        clientOrderId: aaplSnap.protection.identity!.currentClientOrderId,
        orderType: OrderType.StopLimit,
        stopPriceMicros: aaplSnap.protection.stopPriceMicros.toString(),
        limitPriceMicros: aaplSnap.protection.stopLimitPriceMicros.toString(),
        status: OrderStatus.Replaced,
      }
      const successorOrder: Order = {
        ...priorOrder,
        brokerOrderId: 'successor-broker-id',
        clientOrderId: aaplCommand.replacementClientOrderId,
        stopPriceMicros: aaplCommand.stopPriceMicros,
        limitPriceMicros: aaplCommand.stopLimitPriceMicros,
        status: OrderStatus.New,
      }
      const makePortfolio = (overrides?: {
        readonly entryDecisionHash?: string
        readonly protectionIntentIds?: readonly string[]
        readonly orders?: readonly Order[]
      }) =>
        ({
          purpose: JevPurpose.Manage,
          entryDecisionHash: overrides?.entryDecisionHash ?? aaplCommand.entryDecisionHash,
          protectionIntentIds: overrides?.protectionIntentIds ?? [aaplCommand.intentId],
          be30Command: aaplCommand,
          brokerState: {
            orders: overrides?.orders ?? [profitOrder, priorOrder, successorOrder],
          },
        }) as unknown as JevManagedPortfolio

      const nvdaPlan = {
        symbol: 'NVDA',
        stopPriceMicros: (entry - dir * initialStopDist).toString(),
        ...(side === 'SHORT' ? { positionSide: 'SHORT' as const } : {}),
      }
      const aaplPlan = { ...nvdaPlan, symbol: 'AAPL' }
      const noSymbolPlan = {
        stopPriceMicros: (entry - dir * initialStopDist).toString(),
        ...(side === 'SHORT' ? { positionSide: 'SHORT' as const } : {}),
      }
      const validPortfolio = makePortfolio()
      // Matching symbol with verified 3-order lineage uses ratcheted stop.
      expect(activeBe30CommandForSymbol(validPortfolio, 'AAPL')).toBe(aaplCommand)
      expect(jevProtectiveStopCrossed(entry, aaplPlan, validPortfolio)).toBe(true)
      // Wrong symbol ignores be30Command and falls back to initial stop.
      expect(activeBe30CommandForSymbol(validPortfolio, 'NVDA')).toBeUndefined()
      expect(jevProtectiveStopCrossed(entry, nvdaPlan, validPortfolio)).toBe(false)
      // Missing symbol fails safe to initial stop instead of reusing another symbol's command.
      expect(activeBe30CommandForSymbol(validPortfolio, undefined)).toBeUndefined()
      expect(jevProtectiveStopCrossed(entry, noSymbolPlan, validPortfolio)).toBe(false)
      // Stale entryDecisionHash or foreign intentId ignores be30Command.
      const staleDecision = makePortfolio({ entryDecisionHash: 'f'.repeat(64) })
      expect(activeBe30CommandForSymbol(staleDecision, 'AAPL')).toBeUndefined()
      expect(jevProtectiveStopCrossed(entry, aaplPlan, staleDecision)).toBe(false)
      const foreignIntent = makePortfolio({ protectionIntentIds: ['e'.repeat(64)] })
      expect(activeBe30CommandForSymbol(foreignIntent, 'AAPL')).toBeUndefined()
      expect(jevProtectiveStopCrossed(entry, aaplPlan, foreignIntent)).toBe(false)
      // Broken replacement lineage (prior not Replaced, missing successor, wrong clientOrderId/stopPriceMicros) fails safe.
      for (const badOrders of [
        [profitOrder, { ...priorOrder, status: OrderStatus.New }, successorOrder],
        [profitOrder, priorOrder],
        [profitOrder, priorOrder, { ...successorOrder, clientOrderId: 'wrong-client-id' }],
        [profitOrder, priorOrder, { ...successorOrder, stopPriceMicros: '1' }],
      ]) {
        const broken = makePortfolio({ orders: badOrders })
        expect(activeBe30CommandForSymbol(broken, 'AAPL')).toBeUndefined()
        expect(jevProtectiveStopCrossed(entry, aaplPlan, broken)).toBe(false)
      }
    })
  }
})

describe('bayn.jev.protocol.v61 identity preserves v59/v60 immutability', () => {
  test('registers v61 with CLOSE_TRAIL_BPS while leaving v59 and v60 hashes unchanged', () => {
    expect(v59EquityPolicyHash).toBe('4434dd22b49c179c597ed344c88618c0d60e03bfb1ae90ed79fb452bcf4e9d89')
    expect(candidateJevProtocolV59Identity.protocolHash).toBe(
      'f6b0f64f33020871a350e2e053285d614e4d85f695616bf78362b6578673d452',
    )
    expect(v60EquityPolicyHash).toBe('1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab')
    expect(candidateJevProtocolV60Identity.protocolHash).toBe(
      'bbf18055a5feab8c4529f7dd0a6eebeb5659e5cdc7c4bc67ec427bcb0d5933d9',
    )
    expect(v61EquityPolicyHash).not.toBe(v60EquityPolicyHash)
    expect(v61EquityPolicy.profitLock.policyHash).toBe(closeTrail50SessionHoldDynamicExitPolicyHash)
    expect(v61EquityPolicy.profitLock.maxReplacementsPerIntent).toBe(1)
    expect(v61CloseTrail50Config.maxReplacementsPerIntent).toBe(1)
    expect(Result.isSuccess(decodeJevProtocol(candidateJevProtocolV61Document))).toBe(true)
    expect(
      matchesQualifyingJevProtocolIdentity(
        candidateJevProtocolV61Document,
        candidateJevProtocolV61Identity.protocolHash,
      ),
    ).toBe(true)
    expect(
      matchesQualifyingJevProtocolIdentity(
        candidateJevProtocolV61Document,
        candidateJevProtocolV60Identity.protocolHash,
      ),
    ).toBe(false)
    expect(isJevProtocolV60(candidateJevProtocolV61Document)).toBe(false)
    expect(isJevProtocolV61(candidateJevProtocolV61Document)).toBe(true)
    expect(isJevProtocolV60OrNewer(candidateJevProtocolV61Document)).toBe(true)
    expect(isV60PaperXenonProtocol(candidateJevProtocolV61Document)).toBe(false)
    expect(isXenonV60LineagePaperProtocol(candidateJevProtocolV61Document)).toBe(true)
    expect(isXenonV60LineagePaperProtocol(candidateJevProtocolV60Document)).toBe(true)
    expect(hasBreakevenRatchetProtocol(candidateJevProtocolV60Document)).toBe(false)
    expect(hasBreakevenRatchetProtocol(candidateJevProtocolV61Document)).toBe(true)
    expect(be30ConfigForProtocol(candidateJevProtocolV61Document)).toBe(v61CloseTrail50Config)
    expect(be30ConfigForProtocol(candidateJevProtocolV52Document)).toBe(v52Be20Config)
  })
})

describe('end-to-end causal PAPER profit lock comparison (v60 vs v61)', () => {
  for (const side of ['LONG', 'SHORT'] as const) {
    const short = side === 'SHORT'
    const dir = short ? -1n : 1n
    const expectedNewStop = short ? 99_500_000n : 100_490_000n
    const expectedNewLimit = short ? 99_690_000n : 100_290_000n

    test(`${side}: v61 ignores wicks, holds net-losing closes, locks profit at +100bp close, reconciles lineage, and beats v60 net of fees`, async () => {
      // Bar 1: +120bp wick, +30bp close -> ignored (wick immunity).
      const wickOnly = buildEndToEndFixture({
        protocol: candidateJevProtocolV61Document,
        side,
        barsSpec: [
          {
            minuteOffset: 0,
            high: short ? 100.1 : 101.2,
            low: short ? 98.8 : 99.9,
            close: short ? 99.7 : 100.3,
          },
        ],
        quotePriceDollars: short ? 99.7 : 100.3,
      })
      const wickOutcome = await runAtObservedTime(
        advanceBe30({
          openSymbolStopOrderCount: 1,
          cycle: wickOnly.cycle,
          calendar: wickOnly.calendar,
          hold: wickOnly.hold,
          group: wickOnly.group,
          marketData: wickOnly.marketData,
          replace: wickOnly.program.ratchetProtectionStopOrder!,
        }),
      )
      expect(wickOutcome).toEqual({ _tag: 'NotTriggered', reason: 'below-threshold' })
      expect(wickOnly.patches).toHaveLength(0)

      // Bar 2: +50bp and +75bp close -> still below net-of-costs floor.
      for (const bpsClose of [0.5, 0.75]) {
        const subFloor = buildEndToEndFixture({
          protocol: candidateJevProtocolV61Document,
          side,
          barsSpec: [
            {
              minuteOffset: 0,
              high: short ? 100 : 100 + bpsClose,
              low: short ? 100 - bpsClose : 100,
              close: short ? 100 - bpsClose : 100 + bpsClose,
            },
          ],
          quotePriceDollars: short ? 100 - bpsClose : 100 + bpsClose,
        })
        const subOutcome = await runAtObservedTime(
          advanceBe30({
            openSymbolStopOrderCount: 1,
            cycle: subFloor.cycle,
            calendar: subFloor.calendar,
            hold: subFloor.hold,
            group: subFloor.group,
            marketData: subFloor.marketData,
            replace: subFloor.program.ratchetProtectionStopOrder!,
          }),
        )
        expect(subOutcome).toEqual({ _tag: 'NotTriggered', reason: 'below-threshold' })
        expect(subFloor.patches).toHaveLength(0)
      }

      // Bar 3: +100bp close ($101.00 LONG / $99.00 SHORT), quote at +90bp ($100.90 / $99.10).
      const bars100 = [
        {
          minuteOffset: 0,
          high: short ? 100.05 : 101.05,
          low: short ? 98.95 : 99.95,
          close: short ? 99.0 : 101.0,
        },
      ]
      const v60Fix = buildEndToEndFixture({
        protocol: candidateJevProtocolV60Document,
        side,
        barsSpec: bars100,
        quotePriceDollars: short ? 99.1 : 100.9,
      })
      const v60Outcome = await runAtObservedTime(
        advanceBe30({
          openSymbolStopOrderCount: 1,
          cycle: v60Fix.cycle,
          calendar: v60Fix.calendar,
          hold: v60Fix.hold,
          group: v60Fix.group,
          marketData: v60Fix.marketData,
          replace: v60Fix.program.ratchetProtectionStopOrder!,
        }),
      )
      expect(v60Outcome).toEqual({ _tag: 'NotTriggered', reason: 'ineligible-group' })
      expect(v60Fix.patches).toHaveLength(0)

      const v61Fix = buildEndToEndFixture({
        protocol: candidateJevProtocolV61Document,
        side,
        barsSpec: bars100,
        quotePriceDollars: short ? 99.1 : 100.9,
      })
      const v61Outcome = await runAtObservedTime(
        advanceBe30({
          openSymbolStopOrderCount: 1,
          cycle: v61Fix.cycle,
          calendar: v61Fix.calendar,
          hold: v61Fix.hold,
          group: v61Fix.group,
          marketData: v61Fix.marketData,
          replace: v61Fix.program.ratchetProtectionStopOrder!,
        }),
      )
      expect(v61Outcome._tag).toBe('Triggered')
      expect(v61Fix.reservedCommands).toHaveLength(1)
      expect(v61Fix.patches).toHaveLength(1)
      const { command, priorStop, replacementStop } = v61Fix.patches[0]!
      expect(command.ratchetKind).toBe('CLOSE_TRAIL_BPS')
      expect(command.triggerBps).toBe(50)
      expect(command.trailBps).toBe(50)
      expect(command.limitSlippageBps).toBe(20)
      expect(BigInt(command.stopPriceMicros)).toBe(expectedNewStop)
      expect(BigInt(command.stopLimitPriceMicros)).toBe(expectedNewLimit)
      expect(dir * (expectedNewLimit - entry)).toBeGreaterThan(be30CostBuffer(entry))

      // Reconcile the post-PATCH bracket group and prove sealed take-profit stayed untouched.
      const afterParent: BrokerOrder = {
        ...v61Fix.parentBrokerOrder,
        legs: [v61Fix.takeProfitBrokerLeg, replacementStop],
      }
      const reconciled = Result.getOrThrow(reconcileBe30(afterParent, v61Fix.group, command, [{ value: priorStop }]))
      expect(reconciled?.verifiedRatchet?.activeStopPriceMicros).toBe(expectedNewStop)
      expect(reconciled?.verifiedRatchet?.activeStopLimitPriceMicros).toBe(expectedNewLimit)
      expect(reconciled?.verifiedRatchet?.profitLeg.limitPriceMicros).toBe(
        v61Fix.bracket.safetyTakeProfitPriceMicros!.toString(),
      )

      // decidePositionProtection accepts the verified tightened stop without cancel/rearm churn.
      const protAction = decidePositionProtection({
        plan: v61Fix.exitPlan,
        entry: { _tag: 'Settled' },
        quantityAtoms: dir * BigInt(quantityAtoms),
        protection: {
          _tag: 'Armed',
          intentId,
          method: 'BRACKET',
          quantityAtoms: BigInt(quantityAtoms),
          stopPriceMicros: expectedNewStop,
          stopLimitPriceMicros: expectedNewLimit,
          profitLimitPriceMicros: v61Fix.bracket.safetyTakeProfitPriceMicros!,
        },
        exitDue: false,
        observedAt: asOf,
        regularCloseAt: '2026-12-29T21:00:00.000Z',
        verifiedRatchet: reconciled!.verifiedRatchet!,
      })
      expect(protAction).toEqual({ _tag: 'Wait', reason: 'PROTECTED' })

      // Replay broker verification succeeds with identical command and timestamps.
      const replayPrior = {
        ...priorStop,
        orderType: BrokerOrderType.StopLimit as const,
        timeInForce: BrokerTimeInForce.Day as const,
        limitPriceMicros: priorStop.limitPriceMicros ?? v61Fix.bracket.stopLimitPriceMicros.toString(),
        quantityAtoms,
        submittedAt: filledAt,
        firstArrivedAt: filledAt,
        updatedAt: asOf,
        replacedAt: asOf,
      }
      const replaySuccessor = {
        ...replacementStop,
        orderType: BrokerOrderType.StopLimit as const,
        timeInForce: BrokerTimeInForce.Day as const,
        limitPriceMicros: replacementStop.limitPriceMicros ?? expectedNewLimit.toString(),
        quantityAtoms,
        submittedAt: asOf,
        updatedAt: asOf,
        firstArrivedAt: asOf,
      }
      const replayParent = {
        ...v61Fix.parentBrokerOrder,
        orderType: BrokerOrderType.Limit as const,
        timeInForce: BrokerTimeInForce.Day as const,
        limitPriceMicros: entry.toString(),
        quantityAtoms,
        submittedAt: filledAt,
        updatedAt: filledAt,
        nativeProtection: v61Fix.group.protection,
        filledAt,
      }
      const replayVerified = verifyReplayReplacement(replayParent, [
        {
          order: {
            ...v61Fix.takeProfitBrokerLeg,
            orderType: BrokerOrderType.Limit as const,
            timeInForce: BrokerTimeInForce.Day as const,
            limitPriceMicros: v61Fix.bracket.safetyTakeProfitPriceMicros!.toString(),
            quantityAtoms,
            submittedAt: filledAt,
            updatedAt: filledAt,
            firstArrivedAt: filledAt,
          },
          requestHash: 'a'.repeat(64),
        },
        { order: replayPrior, requestHash: 'b'.repeat(64) },
        { order: replaySuccessor, requestHash: command.requestHash, be30: command },
      ])
      expect(Result.isSuccess(replayVerified)).toBe(true)

      // Order terms verifier binds parent, profit, prior stop, and successor stop.
      const plan = {
        intentId,
        decisionId: entryDecisionHash,
        target: {
          symbol: 'NVDA',
          side: short ? OrderSide.Sell : OrderSide.Buy,
          orderType: OrderType.Limit as const,
          timeInForce: TimeInForce.Day as const,
          quantityAtoms,
        },
        risk: {
          limitPriceMicros: entry.toString(),
          protection: v61Fix.group.protection,
        },
        document: {
          bindings: {
            accountId,
            authorityGenerationHash: generationHash,
            cycleId: v61Fix.cycle.identity.cycleId,
          },
        },
      }
      const toReceipt = (order: BrokerOrder, extraBe30?: Be30Command) => ({
        intentId,
        decisionId: entryDecisionHash,
        authorityGenerationHash: generationHash,
        order: {
          schemaVersion: 'bayn.order.v3' as const,
          accountId,
          brokerOrderId: order.brokerOrderId,
          clientOrderId: order.clientOrderId,
          intentId,
          ...(order.parentBrokerOrderId === undefined ? {} : { parentBrokerOrderId: order.parentBrokerOrderId }),
          symbol: order.symbol,
          side: short
            ? order.side === BrokerOrderSide.Buy
              ? OrderSide.Buy
              : OrderSide.Sell
            : order.side === BrokerOrderSide.Sell
              ? OrderSide.Sell
              : OrderSide.Buy,
          orderType: order.orderType === BrokerOrderType.StopLimit ? OrderType.StopLimit : OrderType.Limit,
          timeInForce: TimeInForce.Day,
          quantityAtoms: order.quantityAtoms ?? quantityAtoms,
          filledQuantityAtoms: order.filledQuantityAtoms,
          ...(order.limitPriceMicros === undefined ? {} : { limitPriceMicros: order.limitPriceMicros }),
          ...(order.stopPriceMicros === undefined ? {} : { stopPriceMicros: order.stopPriceMicros }),
          status:
            order.status === BrokerOrderStatus.Replaced
              ? OrderStatus.Replaced
              : order.status === BrokerOrderStatus.Filled
                ? OrderStatus.Filled
                : OrderStatus.New,
          observedAt: asOf,
        },
        ...(extraBe30 === undefined ? {} : { be30: extraBe30 }),
      })
      const rootReceipt = toReceipt(v61Fix.parentBrokerOrder)
      const childReceipts = [
        toReceipt(v61Fix.takeProfitBrokerLeg),
        toReceipt(priorStop, command),
        toReceipt(replacementStop),
      ]
      for (const receipt of [rootReceipt, ...childReceipts]) {
        expect(
          Result.getOrThrow(resolveExecutionOrderTerms(receipt.order.brokerOrderId, rootReceipt, childReceipts, plan))
            ._tag,
        ).toBe('Bound')
      }

      // Causal reversal PnL comparison net of real calculateSessionFees:
      const v60ExitPrice = v60Fix.bracket.stopLimitPriceMicros
      const v61ExitPrice = expectedNewLimit
      const computeNetPnlMicros = (exitPriceMicros: bigint) => {
        const fees = Result.getOrThrow(
          calculateSessionFees(
            [
              {
                symbol: 'NVDA',
                side: short ? 'sell' : 'buy',
                quantityAtoms: shares * quantityScale,
                notionalMicros: shares * entry,
              },
              {
                symbol: 'NVDA',
                side: short ? 'buy' : 'sell',
                quantityAtoms: shares * quantityScale,
                notionalMicros: shares * exitPriceMicros,
              },
            ],
            candidateJevProtocolV61Document.executionModel,
            1_000_000n,
            cryptoMaximumTakerFeeBps,
            asOf,
          ),
        )
        return shares * dir * (exitPriceMicros - entry) - fees.totalMicros
      }
      const v60Net = computeNetPnlMicros(v60ExitPrice)
      const v61Net = computeNetPnlMicros(v61ExitPrice)
      expect(v60Net).toBeLessThan(0n)
      expect(v61Net).toBeGreaterThan(0n)
    })
  }
})

describe('adverse cases and fail-closed safety invariants', () => {
  for (const side of ['LONG', 'SHORT'] as const) {
    const short = side === 'SHORT'
    const expectedNewLimit = short ? 99_690_000n : 100_290_000n
    const expectedNewStop = short ? 99_500_000n : 100_490_000n

    test(`${side}: dual-source gap-through past ratcheted stop-limit triggers cancellation while single-sided IEX stub holds`, () => {
      const fix = buildEndToEndFixture({
        protocol: candidateJevProtocolV61Document,
        side,
        barsSpec: [
          {
            minuteOffset: 0,
            high: short ? 100.05 : 101.05,
            low: short ? 98.95 : 99.95,
            close: short ? 99.0 : 101.0,
          },
        ],
        quotePriceDollars: short ? 99.1 : 100.9,
      })
      const command = Result.getOrThrow(
        makeBe30Command(
          {
            intentId,
            accountId,
            cycleId: fix.cycle.identity.cycleId,
            entryDecisionHash,
            authorityGenerationHash: generationHash,
            reconciliationId: fix.portfolio.brokerState.reconciliation.reconciliationId,
            excursionContentHash: 'c'.repeat(64),
            validUntil: '2026-12-29T15:05:10.000Z',
            parentBrokerOrderId,
            profitBrokerOrderId,
            profitClientOrderId: 'profit-client-v61',
          },
          {
            symbol: 'NVDA',
            side,
            asOf,
            feeSlippageBufferMicros: be30CostBuffer(entry),
            entry: {
              filledAt,
              priceMicros: entry,
              status: BrokerOrderStatus.Filled,
              orderedQuantityAtoms: BigInt(quantityAtoms),
              filledQuantityAtoms: BigInt(quantityAtoms),
            },
            protection: {
              observedAt: asOf,
              openQuantityAtoms: BigInt(quantityAtoms),
              stopQuantityAtoms: BigInt(quantityAtoms),
              stopFilledQuantityAtoms: 0n,
              stopStatus: BrokerOrderStatus.New,
              initialStopPriceMicros: fix.bracket.stopPriceMicros,
              stopPriceMicros: fix.bracket.stopPriceMicros,
              stopLimitPriceMicros: fix.bracket.stopLimitPriceMicros,
              takeProfit: {
                priceMicros: fix.bracket.safetyTakeProfitPriceMicros!,
                quantityAtoms: BigInt(quantityAtoms),
                filledQuantityAtoms: 0n,
                status: BrokerOrderStatus.New,
              },
              identity: {
                brokerOrderId: stopBrokerOrderId,
                currentClientOrderId: 'stop-client-v61',
                existingClientOrderIds: ['parent-client-v61', 'profit-client-v61'],
              },
            },
            quote: {
              symbol: 'NVDA',
              observedAt: asOf,
              bidMicros: short ? 99_090_000n : 100_900_000n,
              askMicros: short ? 99_100_000n : 100_910_000n,
            },
            completedBarMfe: {
              throughAt,
              peakPriceMicros: short ? 99_000_000n : 101_000_000n,
            },
          },
          v61CloseTrail50Config.limitSlippageBps,
          v61CloseTrail50Config.policy.trailingStop.activateFavorableBps,
          'CLOSE_TRAIL_BPS',
          v61CloseTrail50Config.policy.trailingStop.trailDistanceBps,
        ),
      )
      expect(command).not.toBeNull()
      // Resting STOP_LIMIT gap-through: gap price ($99.80 LONG / $100.50 SHORT) violates limit price (no fill guaranteed).
      const gapPriceDollars = short ? 100.5 : 99.8
      const gapPriceMicros = BigInt(Math.round(gapPriceDollars * 1_000_000))
      const limitFillable = short ? gapPriceMicros <= expectedNewLimit : gapPriceMicros >= expectedNewLimit
      expect(limitFillable).toBe(false)

      const quoteRow = {
        provider: 'alpaca' as const,
        universe_id: 'xenon-test',
        universe_symbol_hash: '0'.repeat(64),
        feed: 'iex' as const,
        market_session: 'regular' as const,
        delay_class: 'real_time_exchange_only' as const,
        symbol: 'NVDA',
        event_at: asOf,
        ingested_at: asOf,
        source_topic: 'alpaca.iex.quotes',
        source_partition: 0,
        source_offset: '1',
        schema_version: 1 as const,
        bid_price: short ? '99.00' : gapPriceDollars.toFixed(2),
        bid_size: '100',
        ask_price: short ? gapPriceDollars.toFixed(2) : '100.60',
        ask_size: '100',
      }
      expect(Result.isSuccess(decodeIntradayQuoteRows([quoteRow]))).toBe(true)

      const makeTarget = (brokerMarkMicros: bigint, ordersOverride?: readonly Order[]): JevExitTarget => {
        const baseOrders = fix.portfolio.brokerState.orders
        const closeSide = short ? OrderSide.Buy : OrderSide.Sell
        const profitOrder = baseOrders.find((order) => order.brokerOrderId === profitBrokerOrderId)!
        const priorOrder: Order = {
          ...baseOrders.find((order) => order.brokerOrderId === stopBrokerOrderId)!,
          status: OrderStatus.Replaced,
        }
        const successorOrder: Order = {
          ...priorOrder,
          brokerOrderId: replacementStopBrokerOrderId,
          clientOrderId: command!.replacementClientOrderId,
          side: closeSide,
          stopPriceMicros: command!.stopPriceMicros,
          limitPriceMicros: command!.stopLimitPriceMicros,
          status: OrderStatus.New,
        }
        return {
          reason: JevExitReason.ProtectiveStop,
          evidence: {
            portfolio: {
              purpose: JevPurpose.Manage,
              entryDecisionHash,
              protectionIntentIds: [intentId],
              be30Command: command,
              brokerState: {
                orders: ordersOverride ?? [profitOrder, priorOrder, successorOrder],
                positions: [
                  {
                    symbol: 'NVDA',
                    quantityAtoms: short ? `-${quantityAtoms}` : quantityAtoms,
                    marketPriceMicros: brokerMarkMicros.toString(),
                  },
                ],
              },
            },
            trigger: {
              reason: JevExitReason.ProtectiveStop,
              manifest: { feed: 'iex' },
              rows: {
                quotes: [quoteRow],
              },
            },
          },
        } as unknown as JevExitTarget
      }

      // Single-sided IEX stub quote while broker mark remains safely inside ratcheted stop -> HOLD native protection.
      expect(
        armedNativeProtectionRequiresStopCancellation(
          makeTarget(expectedNewStop + (short ? -100_000n : 100_000n)),
          fix.exitPlan,
        ),
      ).toBe(false)
      // Dual-source gap-through (IEX quote + broker mark strictly past ratcheted stop-limit) -> CANCEL native protection.
      expect(armedNativeProtectionRequiresStopCancellation(makeTarget(gapPriceMicros), fix.exitPlan)).toBe(true)
      // Broken replacement lineage ignores be30Command and falls back to initial stop-limit (no cancel at gapPrice).
      expect(armedNativeProtectionRequiresStopCancellation(makeTarget(gapPriceMicros, []), fix.exitPlan)).toBe(false)
    })

    test(`${side}: intra-minute retrace through target stop before PATCH preserves existing stop`, async () => {
      const fix = buildEndToEndFixture({
        protocol: candidateJevProtocolV61Document,
        side,
        barsSpec: [
          {
            minuteOffset: 0,
            high: short ? 100.05 : 101.05,
            low: short ? 98.95 : 99.95,
            close: short ? 99.0 : 101.0,
          },
        ],
        // Retraced to within $0.00 of target stop ($100.49 LONG / $99.50 SHORT) before PATCH.
        quotePriceDollars: short ? 99.5 : 100.49,
      })
      const outcome = await runAtObservedTime(
        advanceBe30({
          openSymbolStopOrderCount: 1,
          cycle: fix.cycle,
          calendar: fix.calendar,
          hold: fix.hold,
          group: fix.group,
          marketData: fix.marketData,
          replace: fix.program.ratchetProtectionStopOrder!,
        }),
      )
      expect(outcome).toEqual({ _tag: 'NotTriggered', reason: 'below-threshold' })
      expect(fix.patches).toHaveLength(0)

      // Direct dynamic-exit evaluation reports RETRACE_EXIT_CHECK (RATCHET_TOO_CLOSE_TO_MARKET).
      const direct = Result.getOrThrow(
        evaluateDynamicExitPolicy(
          closeTrail50SessionHoldDynamicExitPolicy,
          makeCloseTrailSnapshot(side, {
            peakMoveMicros: 1_000_000n,
            marketMoveMicros: short ? 500_000n : 495_000n,
          }),
        ),
      )
      expect(direct).toEqual({
        initialRiskMicros: initialStopDist,
        kind: 'RETRACE_EXIT_CHECK',
        reason: 'RATCHET_TOO_CLOSE_TO_MARKET',
      })
    })
  }

  test('fails closed on stale quote, stale protection observation, partial fill, exit pending, and command/protocol mismatches', async () => {
    const bars100 = [{ minuteOffset: 0, high: 101.05, low: 99.95, close: 101.0 }]

    // Stale quote predating completed bar close.
    const staleQuoteFix = buildEndToEndFixture({
      protocol: candidateJevProtocolV61Document,
      side: 'LONG',
      barsSpec: bars100,
      quotePriceDollars: 100.9,
      quoteEventAt: '2026-12-29T15:04:55.000Z',
    })
    expect(
      await runAtObservedTime(
        advanceBe30({
          openSymbolStopOrderCount: 1,
          cycle: staleQuoteFix.cycle,
          calendar: staleQuoteFix.calendar,
          hold: staleQuoteFix.hold,
          group: staleQuoteFix.group,
          marketData: staleQuoteFix.marketData,
          replace: staleQuoteFix.program.ratchetProtectionStopOrder!,
        }),
      ),
    ).toEqual({ _tag: 'StaleQuote', reason: 'stale-quote' })
    expect(staleQuoteFix.patches).toHaveLength(0)

    // Stale protection observation predating completed bar close.
    const staleProtFix = buildEndToEndFixture({
      protocol: candidateJevProtocolV61Document,
      side: 'LONG',
      barsSpec: bars100,
      quotePriceDollars: 100.9,
      protectionObservedAt: '2026-12-29T15:04:55.000Z',
    })
    expect(
      await runAtObservedTime(
        advanceBe30({
          openSymbolStopOrderCount: 1,
          cycle: staleProtFix.cycle,
          calendar: staleProtFix.calendar,
          hold: staleProtFix.hold,
          group: staleProtFix.group,
          marketData: staleProtFix.marketData,
          replace: staleProtFix.program.ratchetProtectionStopOrder!,
        }),
      ),
    ).toEqual({ _tag: 'StaleQuote', reason: 'stale-protection-observation' })

    // Partial fill blocks stop replacement (clone a settled fixture since decodeJevPortfolio rejects unsettled entries).
    const partialFix = buildEndToEndFixture({
      protocol: candidateJevProtocolV61Document,
      side: 'LONG',
      barsSpec: bars100,
      quotePriceDollars: 100.9,
    })
    const partialQty = (50n * quantityScale).toString()
    const partialHold = {
      ...partialFix.hold,
      evidence: {
        ...partialFix.hold.evidence,
        portfolio: {
          ...partialFix.hold.evidence.portfolio,
          brokerState: {
            ...partialFix.hold.evidence.portfolio.brokerState,
            orders: partialFix.hold.evidence.portfolio.brokerState.orders.map((order) =>
              order.brokerOrderId === partialFix.parentBrokerOrder.brokerOrderId
                ? { ...order, status: OrderStatus.PartiallyFilled, filledQuantityAtoms: partialQty }
                : order,
            ),
          },
        },
      },
    }
    const partialGroup = {
      ...partialFix.group,
      parent: {
        ...partialFix.group.parent,
        value: {
          ...partialFix.group.parent.value,
          status: BrokerOrderStatus.PartiallyFilled,
          filledQuantityAtoms: partialQty,
        },
      },
    }
    expect(
      await runAtObservedTime(
        advanceBe30({
          openSymbolStopOrderCount: 1,
          cycle: partialFix.cycle,
          calendar: partialFix.calendar,
          hold: partialHold,
          group: partialGroup,
          marketData: partialFix.marketData,
          replace: partialFix.program.ratchetProtectionStopOrder!,
        }),
      ),
    ).toEqual({ _tag: 'NotTriggered', reason: 'ineligible-orders' })

    // Exit pending blocks stop replacement.
    const exitPendingFix = buildEndToEndFixture({
      protocol: candidateJevProtocolV61Document,
      side: 'LONG',
      barsSpec: bars100,
      quotePriceDollars: 100.9,
    })
    const exitPendingHold = {
      ...exitPendingFix.hold,
      evidence: {
        ...exitPendingFix.hold.evidence,
        portfolio: {
          ...exitPendingFix.hold.evidence.portfolio,
          exitRequestedAt: asOf,
        },
      },
    }
    expect(
      await runAtObservedTime(
        advanceBe30({
          openSymbolStopOrderCount: 1,
          cycle: exitPendingFix.cycle,
          calendar: exitPendingFix.calendar,
          hold: exitPendingHold,
          group: exitPendingFix.group,
          marketData: exitPendingFix.marketData,
          replace: exitPendingFix.program.ratchetProtectionStopOrder!,
        }),
      ),
    ).toEqual({ _tag: 'NotTriggered', reason: 'ineligible-group' })

    // Direct v60 ratchetProtectionStopOrder rejects with FatalContract.
    const v60Fix = buildEndToEndFixture({
      protocol: candidateJevProtocolV60Document,
      side: 'LONG',
      barsSpec: bars100,
      quotePriceDollars: 100.9,
    })
    const v60DirectErr = await Effect.runPromise(
      v60Fix.program.ratchetProtectionStopOrder!({
        config: v61CloseTrail50Config,
        parent: v60Fix.parentBrokerOrder,
        expectedGroup: v60Fix.group,
        positionQuantityAtoms: BigInt(quantityAtoms),
        entryPriceMicros: entry,
        peakFavorablePriceMicros: 101_000_000n,
        observedAt: asOf,
        openSymbolStopOrderCount: 1,
      }).pipe(Effect.result),
    )
    expect(Result.isFailure(v60DirectErr)).toBe(true)
    if (Result.isFailure(v60DirectErr)) {
      expect('message' in v60DirectErr.failure ? v60DirectErr.failure.message : '').toContain('bayn.jev.protocol.v60')
    }

    // Invalid makeBe30Command parameter pairings fail closed.
    const snap100 = be30Snapshot('LONG', 100)
    expect(Result.isFailure(makeBe30Command(be30Basis, snap100, 20, 50))).toBe(true)
    expect(Result.isFailure(makeBe30Command(be30Basis, snap100, 20, 50, 'CLOSE_TRAIL_BPS'))).toBe(true)
    expect(Result.isFailure(makeBe30Command(be30Basis, snap100, 5, 50, 'CLOSE_TRAIL_BPS', 50))).toBe(true)
    expect(Result.isFailure(makeBe30Command(be30Basis, snap100, 20, 20, 'CLOSE_TRAIL_BPS', 50))).toBe(true)

    // v61 rejects a BE20 command on ratchetProtectionStopOrder; v61 round-trips its own CLOSE_TRAIL_BPS command hash.
    const v61Cmd = Result.getOrThrow(makeBe30Command(be30Basis, snap100, 20, 50, 'CLOSE_TRAIL_BPS', 50))
    expect(v61Cmd).not.toBeNull()
    const v61Hash = Result.getOrThrow(canonicalHashV1Result(v61Cmd!))
    expect(Result.getOrThrow(decodeBe30Command(v61Cmd!, v61Hash))).toEqual(v61Cmd!)
    expect(Result.isSuccess(reproduceBe30Plan(v61Cmd!))).toBe(true)

    const v52Cmd = Result.getOrThrow(makeBe30Command(be30Basis, snap100, 20, 20))
    expect(v52Cmd).not.toBeNull()
    const v61Fix = buildEndToEndFixture({
      protocol: candidateJevProtocolV61Document,
      side: 'LONG',
      barsSpec: bars100,
      quotePriceDollars: 100.9,
    })
    const mismatch = await Effect.runPromise(
      v61Fix.program.ratchetProtectionStopOrder!({
        config: v61CloseTrail50Config,
        be30: v52Cmd!,
        parent: v61Fix.parentBrokerOrder,
        expectedGroup: v61Fix.group,
        positionQuantityAtoms: BigInt(quantityAtoms),
        entryPriceMicros: entry,
        peakFavorablePriceMicros: 101_000_000n,
        observedAt: asOf,
        openSymbolStopOrderCount: 1,
      }).pipe(Effect.result),
    )
    expect(Result.isFailure(mismatch)).toBe(true)

    // v52 rejects a CLOSE_TRAIL_BPS command on ratchetProtectionStopOrder.
    const v52Authority = Result.getOrThrow(
      makeExecutionAuthority({
        brokerIdentity: Result.getOrThrow(
          makeBrokerIdentity({
            schemaVersion: 'bayn.broker-identity.v2',
            provider: BrokerProvider.Alpaca,
            environment: BrokerEnvironment.Sandbox,
            accountId,
          }),
        ),
        brokerAccess: BrokerAccess.Mutation,
        capitalAuthority: grantedCapitalAuthority(generationHash),
        strategy: {
          name: 'jev',
          behaviorHash: jevBehaviorHash,
          parameterHash: candidateJevProtocolV52Identity.parameterHash,
          parameterSchemaVersion: candidateJevProtocolV52Document.schemaVersion,
        },
        observedAt: asOf,
      }),
    )
    const v52Program = Result.getOrThrow(
      makeExecutionProgram(v52Authority, {
        brokerStateCache: makeBrokerStateCache(accountId, generationHash),
        brokerRead: unusedBrokerRead,
        brokerMutation: {
          submit: () => Effect.die('unused'),
          cancel: () => Effect.die('unused'),
          replaceStopOrder: () => Effect.die('v52 must reject CLOSE_TRAIL_BPS before broker call'),
        },
        intentStore: {
          ...intentStoreFixture({}),
          transmitBe30: () => Effect.die('v52 must reject CLOSE_TRAIL_BPS before reserving'),
        },
        mutationStore: mutationStoreFixture({}),
        writerFence: { transaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect } as never,
        riskPolicy: Result.getOrThrow(
          makeV8PaperExecutionRiskPolicy(accountId, candidateJevProtocolV61Document.universe),
        ),
        verifyBrokerStateVersion: () => Effect.die('unused'),
        readFinalExecutionRiskContext: () => Effect.die('unused'),
        persistedCapitalGrants: { read: () => Effect.die('unused'), lockForSubmit: () => Effect.die('unused') },
        currentUtcInstant: Effect.succeed(asOf),
      }),
    )
    const v52Rejected = await Effect.runPromise(
      v52Program.ratchetProtectionStopOrder!({
        config: v61CloseTrail50Config,
        be30: v61Cmd!,
        parent: v61Fix.parentBrokerOrder,
        expectedGroup: v61Fix.group,
        positionQuantityAtoms: BigInt(quantityAtoms),
        entryPriceMicros: entry,
        peakFavorablePriceMicros: 101_000_000n,
        observedAt: asOf,
        openSymbolStopOrderCount: 1,
      }).pipe(Effect.result),
    )
    expect(Result.isFailure(v52Rejected)).toBe(true)
  })

  test('enforces conservative sub-dollar ($0.0001) and >=$1 ($0.01) tick rounding and monotonic tightening', () => {
    for (const side of ['LONG', 'SHORT'] as const) {
      const dir = side === 'LONG' ? 1n : -1n
      // Sub-dollar entry $0.80 (800_000 micros), 20bp collar (1_600 micros), 5bp buffer (400 micros).
      const subEntry = 800_000n
      const subPeak = 10_000n // +125bp ($0.81 LONG / $0.79 SHORT)
      const subDecision = Result.getOrThrow(
        evaluateDynamicExitPolicy(
          closeTrail50SessionHoldDynamicExitPolicy,
          makeCloseTrailSnapshot(side, {
            entryPriceMicros: subEntry,
            initialStopDistMicros: 12_000n,
            peakMoveMicros: subPeak,
            marketMoveMicros: 16_000n,
            offsetMicros: 1_600n,
            feeBufferMicros: 400n,
          }),
        ),
      )
      expect(subDecision.kind).toBe('RATCHET')
      if (subDecision.kind === 'RATCHET') {
        expect(subDecision.stopPriceMicros % 100n).toBe(0n)
        expect(subDecision.stopLimitPriceMicros % 100n).toBe(0n)
        // LONG rounds stop DOWN ($0.80595 -> $0.8059); SHORT rounds stop UP ($0.79395 -> $0.7940).
        expect(subDecision.stopPriceMicros).toBe(side === 'LONG' ? 805_900n : 794_000n)
        expect(dir * (subDecision.stopLimitPriceMicros - subEntry)).toBeGreaterThan(400n)
      }

      // >= $1.00 entry ($100.00): successive bars tighten strictly monotonically and never loosen on smaller peak.
      const step1 = Result.getOrThrow(
        evaluateDynamicExitPolicy(
          closeTrail50SessionHoldDynamicExitPolicy,
          makeCloseTrailSnapshot(side, { peakMoveMicros: 1_000_000n }),
        ),
      )
      expect(step1.kind).toBe('RATCHET')
      if (step1.kind !== 'RATCHET') throw new Error('Expected step1 RATCHET')
      expect(step1.stopPriceMicros % 10_000n).toBe(0n)
      expect(step1.stopLimitPriceMicros % 10_000n).toBe(0n)

      const step2 = Result.getOrThrow(
        evaluateDynamicExitPolicy(
          closeTrail50SessionHoldDynamicExitPolicy,
          makeCloseTrailSnapshot(side, {
            peakMoveMicros: 1_500_000n,
            stopPriceMicros: step1.stopPriceMicros,
            stopLimitPriceMicros: step1.stopLimitPriceMicros,
          }),
        ),
      )
      expect(step2.kind).toBe('RATCHET')
      if (step2.kind !== 'RATCHET') throw new Error('Expected step2 RATCHET')
      expect(dir * (step2.stopPriceMicros - step1.stopPriceMicros)).toBeGreaterThan(0n)
      expect(step2.stopPriceMicros % 10_000n).toBe(0n)

      // Smaller MFE after tighter stop holds instead of loosening.
      const stepBack = Result.getOrThrow(
        evaluateDynamicExitPolicy(
          closeTrail50SessionHoldDynamicExitPolicy,
          makeCloseTrailSnapshot(side, {
            peakMoveMicros: 1_000_000n,
            marketMoveMicros: 1_100_000n,
            stopPriceMicros: step2.stopPriceMicros,
            stopLimitPriceMicros: step2.stopLimitPriceMicros,
          }),
        ),
      )
      expect(stepBack).toEqual({
        initialRiskMicros: initialStopDist,
        kind: 'HOLD',
        reason: 'NO_TIGHTENING',
      })
    }
  })
})

describe('ProtectionExcursion full-session windows (46m, 79m, 149m) and resumed-hold one-shot semantics', () => {
  for (const side of ['LONG', 'SHORT'] as const) {
    const short = side === 'SHORT'
    const dir = short ? -1n : 1n
    const expectedNewStop = short ? 99_500_000n : 100_490_000n
    const expectedNewLimit = short ? 99_690_000n : 100_290_000n

    test(`${side}: advanceBe30 verifies and ratchets untruncated 46m, 79m, and P2_MID 148m hold windows`, async () => {
      const cases = [
        {
          label: '46m',
          tag: 'F1_DIR_SEMI' as const,
          filledAt: '2026-12-29T15:00:05.000Z',
          observedAt: '2026-12-29T15:47:05.000Z',
          windowMinutes: 46,
          qualifyOffset: 45,
        },
        {
          label: '79m',
          tag: 'F1_DIR_SEMI' as const,
          filledAt: '2026-12-29T15:00:30.000Z',
          observedAt: '2026-12-29T16:20:05.000Z',
          windowMinutes: 79,
          qualifyOffset: 78,
        },
        {
          label: '148m-p2-mid',
          tag: 'P2_MID_SEMI' as const,
          filledAt: '2026-12-29T15:00:05.000Z',
          observedAt: '2026-12-29T17:29:02.000Z',
          windowMinutes: 148,
          qualifyOffset: 147,
        },
      ] as const

      for (const tc of cases) {
        const captured: Parameters<IntradayMarketDataService['loadSnapshot']>[0][] = []
        const fix = buildEndToEndFixture({
          protocol: candidateJevProtocolV61Document,
          side,
          tagOverride: tc.tag,
          filledAtOverride: tc.filledAt,
          observedAtOverride: tc.observedAt,
          barsSpec: [
            {
              minuteOffset: 0,
              high: short ? 100.1 : 100.2,
              low: short ? 99.8 : 99.9,
              close: short ? 99.9 : 100.1,
            },
            {
              minuteOffset: tc.qualifyOffset,
              high: short ? 100.05 : 101.05,
              low: short ? 98.95 : 99.95,
              close: short ? 99.0 : 101.0,
            },
          ],
          quotePriceDollars: short ? 99.1 : 100.9,
          captureExcursionQuery: (query) => captured.push(query),
        })
        const outcome = await runAtObservedTime(
          advanceBe30({
            openSymbolStopOrderCount: 1,
            cycle: fix.cycle,
            calendar: fix.calendar,
            hold: fix.hold,
            group: fix.group,
            marketData: fix.marketData,
            replace: fix.program.ratchetProtectionStopOrder!,
          }),
          tc.observedAt,
        )
        expect(outcome._tag).toBe('Triggered')
        expect(fix.patches).toHaveLength(1)
        expect(captured).toHaveLength(1)
        const query = captured[0]!
        expect(query.purpose).toBe(IntradaySnapshotPurpose.ProtectionExcursion)
        expect(query.rangeStartAt).toBe('2026-12-29T15:01:00.000Z')
        expect((Date.parse(query.rangeEndAt) - Date.parse(query.rangeStartAt)) / 60_000).toBe(tc.windowMinutes)
        expect(Result.isSuccess(verifyIntradaySnapshotQuery(query))).toBe(true)
        const archiveWatermarks = Object.values(query.sourceTopics)
          .toSorted()
          .map((sourceTopic) => ({ sourceTopic, sourcePartition: 0, inclusiveLastOffset: '1000' }))
        expect(Result.isSuccess(verifyIntradaySnapshotRequest({ ...query, archiveWatermarks }))).toBe(true)
        expect(BigInt(fix.patches[0]!.command.stopPriceMicros)).toBe(expectedNewStop)
        expect(BigInt(fix.patches[0]!.command.stopLimitPriceMicros)).toBe(expectedNewLimit)
      }
    })

    test(`${side}: exact 149m ProtectionExcursion snapshot verifies untruncated through streaming fixture`, () => {
      const calendar = makeCalendar()
      const protocol = candidateJevProtocolV61Document
      const draft = nativeJevCycleDraft(protocol, calendar, accountId, '3'.repeat(64))
      const rangeStartAt = '2026-12-29T15:01:00.000Z'
      const rangeEndAt = '2026-12-29T17:30:00.000Z'
      const observedAt = '2026-12-29T17:30:05.000Z'
      const baseQuery = Result.getOrThrow(
        jevPricingQuery(draft, protocol, calendar, observedAt, ['NVDA'], IntradaySnapshotPurpose.ProtectionExcursion),
      )
      const query = {
        ...baseQuery,
        rangeStartAt,
        rangeEndAt,
        allowSparseExcursionBars: true as const,
      }
      expect((Date.parse(query.rangeEndAt) - Date.parse(query.rangeStartAt)) / 60_000).toBe(149)
      expect(Result.isSuccess(verifyIntradaySnapshotQuery(query))).toBe(true)
      const archiveWatermarks = Object.values(query.sourceTopics)
        .toSorted()
        .map((sourceTopic) => ({ sourceTopic, sourcePartition: 0, inclusiveLastOffset: '1000' }))
      expect(Result.isSuccess(verifyIntradaySnapshotRequest({ ...query, archiveWatermarks }))).toBe(true)
      const raw = makeIntradayMomentumTestSnapshot(protocol, { ...query, archiveWatermarks: [] }, {})
      const symBars = raw.bars.filter((bar) => bar.symbol === 'NVDA')
      const bars = [0, 148].map((offset, idx) => ({
        ...(symBars[idx] ?? symBars[0]!),
        symbol: 'NVDA',
        eventAt: new Date(Date.parse(rangeStartAt) + offset * 60_000).toISOString(),
        ingestedAt: new Date(Date.parse(rangeStartAt) + (offset + 1) * 60_000 + 500).toISOString(),
        open: 100,
        high: short ? 100.05 : 101.05,
        low: short ? 98.95 : 99.95,
        close: short ? 99.0 : 101.0,
        volume: 10_000,
        tradeCount: '100',
        vwap: short ? 99.0 : 101.0,
        final: true,
        feed: 'iex' as const,
      }))
      const snap = streamingFixtureFromRaw(
        {
          bars,
          trades: raw.trades.filter((trade) => trade.symbol === 'NVDA'),
          quotes: raw.quotes.filter((quote) => quote.symbol === 'NVDA'),
        },
        query,
      ).snapshot
      expect(snap.manifest.rangeStartAt).toBe(rangeStartAt)
      expect(snap.manifest.rangeEndAt).toBe(rangeEndAt)
      expect(snap.bars).toHaveLength(2)
    })

    test(`${side}: resumed hold after first ratchet is explicit, safe, non-blocking, and skips excursion loads`, async () => {
      const firstFix = buildEndToEndFixture({
        protocol: candidateJevProtocolV61Document,
        side,
        barsSpec: [
          {
            minuteOffset: 0,
            high: short ? 100.05 : 101.05,
            low: short ? 98.95 : 99.95,
            close: short ? 99.0 : 101.0,
          },
        ],
        quotePriceDollars: short ? 99.1 : 100.9,
      })
      const firstOutcome = await runAtObservedTime(
        advanceBe30({
          openSymbolStopOrderCount: 1,
          cycle: firstFix.cycle,
          calendar: firstFix.calendar,
          hold: firstFix.hold,
          group: firstFix.group,
          marketData: firstFix.marketData,
          replace: firstFix.program.ratchetProtectionStopOrder!,
        }),
      )
      expect(firstOutcome._tag).toBe('Triggered')
      const { command, priorStop, replacementStop } = firstFix.patches[0]!
      const afterParent: BrokerOrder = {
        ...firstFix.parentBrokerOrder,
        legs: [firstFix.takeProfitBrokerLeg, replacementStop],
      }
      const reconciled = Result.getOrThrow(reconcileBe30(afterParent, firstFix.group, command, [{ value: priorStop }]))
      expect(reconciled?.verifiedRatchet).toBeDefined()

      // Re-decode managed portfolio with verified post-PATCH orders and be30Command at a later minute.
      const resumedAt = '2026-12-29T15:06:02.000Z'
      const baseOrders = firstFix.portfolio.brokerState.orders
      const parentOrder = baseOrders.find((order) => order.brokerOrderId === parentBrokerOrderId)!
      const profitOrder = baseOrders.find((order) => order.brokerOrderId === profitBrokerOrderId)!
      const priorOrder: Order = {
        ...baseOrders.find((order) => order.brokerOrderId === stopBrokerOrderId)!,
        status: OrderStatus.Replaced,
        observedAt: resumedAt,
      }
      const successorOrder: Order = {
        ...priorOrder,
        brokerOrderId: replacementStopBrokerOrderId,
        clientOrderId: command.replacementClientOrderId,
        stopPriceMicros: command.stopPriceMicros,
        limitPriceMicros: command.stopLimitPriceMicros,
        status: OrderStatus.New,
        observedAt: resumedAt,
      }
      const rawResumedState = {
        ...firstFix.portfolio.brokerState,
        account: { ...firstFix.portfolio.brokerState.account, observedAt: resumedAt },
        positions: firstFix.portfolio.brokerState.positions.map((pos) => ({ ...pos, observedAt: resumedAt })),
        positionsObservedAt: resumedAt,
        orders: [
          { ...parentOrder, observedAt: resumedAt },
          { ...profitOrder, observedAt: resumedAt },
          priorOrder,
          successorOrder,
        ],
        ordersObservedAt: resumedAt,
      }
      const resumedHash = Result.getOrThrow(reconciledStateHash(rawResumedState))
      const resumedPortfolio = Result.getOrThrow(
        decodeJevPortfolio({
          purpose: JevPurpose.Manage,
          concurrentDisjointPositions: true,
          brokerState: {
            ...rawResumedState,
            reconciliation: {
              ...rawResumedState.reconciliation,
              reconciliationId: resumedHash,
              expectedHash: resumedHash,
              observedHash: resumedHash,
              contentHash: resumedHash,
              reconciledAt: resumedAt,
            },
          },
          entryDecisionHash,
          exitPolicy: firstFix.portfolio.exitPolicy,
          be30Command: command,
          protectionIntentIds: [intentId],
          exitRequestedAt: null,
          profitExitRequested: false,
          entryIntentIds: [intentId],
          entryFills: firstFix.portfolio.entryFills,
          entryInventoryDebit: { quantityAtoms: '0', costBasisMicros: '0' },
          protectionDisposals: { quantityAtoms: '0', costBasisMicros: '0' },
        }),
      ) as JevManagedPortfolio
      const liqQuery = Result.getOrThrow(
        jevPricingQuery(
          firstFix.cycle,
          candidateJevProtocolV61Document,
          firstFix.calendar,
          resumedAt,
          ['NVDA'],
          IntradaySnapshotPurpose.Liquidation,
        ),
      )
      const rawLiq = makeIntradayMomentumTestSnapshot(
        candidateJevProtocolV61Document,
        { ...liqQuery, archiveWatermarks: [] },
        {},
      )
      const quotePrice = short ? 98.5 : 101.5
      const lastQuote = rawLiq.quotes.findLast((q) => q.symbol === 'NVDA') ?? rawLiq.quotes[0]!
      const liqSnap = streamingFixtureFromRaw(
        {
          bars: rawLiq.bars.filter((bar) => bar.symbol === 'NVDA'),
          trades: rawLiq.trades.filter((trade) => trade.symbol === 'NVDA'),
          quotes: [
            {
              ...lastQuote,
              symbol: 'NVDA',
              bidPrice: quotePrice,
              askPrice: Number((quotePrice + 0.01).toFixed(2)),
              bidSize: 500,
              askSize: 500,
              eventAt: resumedAt,
              ingestedAt: resumedAt,
              feed: 'iex' as const,
            },
          ],
        },
        liqQuery,
      ).snapshot
      const resumedHold = Result.getOrThrow(
        decideJevPositionHold({
          cycleId: firstFix.cycle.identity.cycleId,
          sessionDate: '2026-12-29',
          protocol: candidateJevProtocolV61Document,
          portfolio: resumedPortfolio,
          observedAt: resumedAt,
          symbol: 'NVDA',
          authorityGenerationHash: generationHash,
          source: { manifest: liqSnap.manifest, rows: Result.getOrThrow(persistIntradayRecordRows(liqSnap)) },
        }),
      )

      // Position protection remains PROTECTED (non-blocking).
      expect(
        decidePositionProtection({
          plan: firstFix.exitPlan,
          entry: { _tag: 'Settled' },
          quantityAtoms: dir * BigInt(quantityAtoms),
          protection: {
            _tag: 'Armed',
            intentId,
            method: 'BRACKET',
            quantityAtoms: BigInt(quantityAtoms),
            stopPriceMicros: expectedNewStop,
            stopLimitPriceMicros: expectedNewLimit,
            profitLimitPriceMicros: firstFix.bracket.safetyTakeProfitPriceMicros!,
          },
          exitDue: false,
          observedAt: resumedAt,
          regularCloseAt: '2026-12-29T21:00:00.000Z',
          verifiedRatchet: reconciled!.verifiedRatchet!,
        }),
      ).toEqual({ _tag: 'Wait', reason: 'PROTECTED' })

      let excursionLoads = 0
      const failOnLoadMarket: IntradayMarketDataService = {
        check: Effect.void,
        verifyReference: () => Effect.die('unused'),
        loadSnapshot: () => {
          excursionLoads += 1
          return Effect.die('excursion must not be loaded when already ratcheted')
        },
      }
      const verifiedGroup: ReconciledProtectionGroup = {
        ...firstFix.group,
        parent: { value: afterParent, evidence: { ...firstFix.group.parent.evidence, observedAt: resumedAt } },
        be30: {
          _tag: 'Verified',
          stopPriceMicros: command.stopPriceMicros,
          stopLimitPriceMicros: command.stopLimitPriceMicros,
        },
        verifiedRatchet: reconciled!.verifiedRatchet!,
      }
      expect(
        await runAtObservedTime(
          advanceBe30({
            openSymbolStopOrderCount: 1,
            cycle: firstFix.cycle,
            calendar: firstFix.calendar,
            hold: resumedHold,
            group: verifiedGroup,
            marketData: failOnLoadMarket,
            replace: () => Effect.die('second PATCH forbidden'),
          }),
          resumedAt,
        ),
      ).toEqual({ _tag: 'NotTriggered', reason: 'already-ratcheted' })

      // Reserved be30 and already-replaced stop leg also return already-ratcheted without loading excursion.
      const reservedGroup: ReconciledProtectionGroup = {
        ...firstFix.group,
        be30: { _tag: 'Reserved' },
      }
      expect(
        await runAtObservedTime(
          advanceBe30({
            openSymbolStopOrderCount: 1,
            cycle: firstFix.cycle,
            calendar: firstFix.calendar,
            hold: firstFix.hold,
            group: reservedGroup,
            marketData: failOnLoadMarket,
            replace: () => Effect.die('second PATCH forbidden'),
          }),
        ),
      ).toEqual({ _tag: 'NotTriggered', reason: 'already-ratcheted' })

      const replacedLegGroup: ReconciledProtectionGroup = {
        ...firstFix.group,
        parent: {
          ...firstFix.group.parent,
          value: {
            ...firstFix.parentBrokerOrder,
            legs: [firstFix.takeProfitBrokerLeg, { ...firstFix.stopBrokerLeg, replaces: 'prior-stop-id' }],
          },
        },
      }
      expect(
        await runAtObservedTime(
          advanceBe30({
            openSymbolStopOrderCount: 1,
            cycle: firstFix.cycle,
            calendar: firstFix.calendar,
            hold: firstFix.hold,
            group: replacedLegGroup,
            marketData: failOnLoadMarket,
            replace: () => Effect.die('second PATCH forbidden'),
          }),
        ),
      ).toEqual({ _tag: 'NotTriggered', reason: 'already-ratcheted' })
      expect(excursionLoads).toBe(0)
    })
  }
})
