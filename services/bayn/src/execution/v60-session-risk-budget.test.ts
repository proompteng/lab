import { describe, expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import {
  AccountStatus,
  AssetClass,
  AssetExchange,
  OrderClass,
  OrderSide as BrokerOrderSide,
  OrderStatus,
  OrderType as BrokerOrderType,
  PositionSide,
  TimeInForce as BrokerTimeInForce,
  type Account,
  type Order,
  type Position,
} from '../broker/alpaca/model'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../broker/identity'
import {
  defaultBaynFeatureFlags,
  entryFeatureFlagsVersion,
  RecordedEntryFeatureFlagsSchema,
} from '../feature-flags/catalog'
import { canonicalHashV1Result } from '../hash'
import { entryCapacity } from '../jev/entry-capacity'
import { xenonOpeningPortfolioAt } from '../jev/native.test-support'
import { decodeJevPortfolio, JevPurpose } from '../jev/portfolio'
import { candidateJevProtocolV60Document } from '../jev/protocol'
import { v60EquityPolicyHash, v60OrderFlowEquityPolicyHash } from '../jev/protocol-schema'
import { v60PortfolioRiskPolicy } from '../jev/v47-equity-policy'
import { xenonPaperEntryLimits } from '../jev/xenon-capital'
import { reconciledStateHash } from '../reconciliation/broker-model'
import {
  constrainAllocationCapitalByBracketRisk,
  inspectBracketRiskBudget,
} from '../observe-composition/decision-builder/bracket-risk-sizing'
import { quantityScale } from '../quantity'
import type { ReconciliationPassResult } from '../reconciler'
import { BrokerAccess, grantedCapitalAuthority, makeExecutionAuthority, type ExecutionCapitalLimits } from './authority'
import {
  IntentState,
  OrderSide,
  OrderStatus as ContractOrderStatus,
  OrderType,
  ReconciliationStatus,
  TimeInForce,
  type Intent,
  type NativeProtection,
} from './contracts'
import {
  evaluateEntryRiskBudget,
  evaluateSessionDrawdownState,
  heldBracketRisk,
  jevBracketRiskBudgets,
  priceBracketEntry,
  validateBracketRisk,
} from './mutation-authority/bracket-risk'
import { validateExecutionCapitalLimits } from './mutation-authority/evaluation'
import { validatePendingSellCoverage } from './mutation-authority/order-pricing'
import type { ExecutionCapitalLimitContext, ExecutionCapitalSnapshot } from './mutation-authority/types'
import { reconciledOpenProtectionOrders } from './reconciled-protection-orders'
import { makeV8PaperExecutionRiskPolicy } from './risk-policy'
import { SubmissionDenialReason } from './submission-denial'

const accountId = 'e6fe16f3-64a4-4921-8928-cadf02f92f98'
const authorityGenerationHash = '1'.repeat(64)
const cycleId = 'b'.repeat(64)
const decisionHash = 'c'.repeat(64)
const activeAt = '2026-12-30T15:30:00.000Z'
const equityMicros = '100000000000' // $100,000

const v8Policy = Result.getOrThrow(makeV8PaperExecutionRiskPolicy(accountId, candidateJevProtocolV60Document.universe))
const v8PolicyHash = Result.getOrThrow(canonicalHashV1Result(v8Policy))

const v8Limits: ExecutionCapitalLimits = {
  maxGrossNotionalMicros: v8Policy.maxGrossExposureMicros,
  maxOrderNotionalMicros: v8Policy.maxOrderNotionalMicros,
  maxPositionNotionalMicros: v8Policy.maxSymbolExposureMicros,
  maxDailyLossMicros: v8Policy.maxDailyLossMicros,
  maxOpenOrders: 50,
}

const brokerIdentity = Result.getOrThrow(
  makeBrokerIdentity({
    schemaVersion: 'bayn.broker-identity.v2',
    provider: BrokerProvider.Alpaca,
    environment: BrokerEnvironment.Sandbox,
    accountId,
  }),
)

const makeAuthority = () => {
  const auth = Result.getOrThrow(
    makeExecutionAuthority({
      brokerIdentity,
      brokerAccess: BrokerAccess.Mutation,
      capitalAuthority: grantedCapitalAuthority(authorityGenerationHash),
      strategy: {
        name: 'jev',
        behaviorHash: '2'.repeat(64),
        parameterHash: '3'.repeat(64),
        parameterSchemaVersion: candidateJevProtocolV60Document.schemaVersion,
      },
      observedAt: activeAt,
    }),
  )
  if (auth.brokerAccess !== BrokerAccess.Mutation) throw new Error('expected mutation authority')
  return auth
}

const authority = makeAuthority()

const makeAccount = (overrides: Partial<Account> = {}): Account => ({
  cryptoStatus: null,
  cryptoFeeTier: null,
  cashReportingQuantumMicros: '1' as const,
  nonMarginableBuyingPowerMicros: '400000000000',
  shortingEnabled: true,
  id: accountId,
  status: AccountStatus.Active,
  currency: 'USD',
  cashMicros: equityMicros,
  equityMicros,
  lastEquityMicros: equityMicros,
  buyingPowerMicros: '400000000000',
  accountBlocked: false,
  tradingBlocked: false,
  tradeSuspendedByUser: false,
  observedAt: activeAt,
  ...overrides,
})

const makePosition = (symbol: string, shares: bigint, markMicros: bigint): Position => ({
  accountId,
  assetId: `asset-${symbol}`,
  symbol,
  exchange: AssetExchange.Nasdaq,
  assetClass: AssetClass.UsEquity,
  side: shares >= 0n ? PositionSide.Long : PositionSide.Short,
  quantityAtoms: (shares * quantityScale).toString(),
  averageEntryPriceMicros: markMicros.toString(),
  costBasisMicros: (shares * markMicros).toString(),
  marketPriceMicros: markMicros.toString(),
  marketValueMicros: (shares * markMicros).toString(),
  unrealizedPnlMicros: '0',
  observedAt: activeAt,
})

const makeOrder = (overrides: Partial<Order> = {}): Order => ({
  accountId,
  brokerOrderId: 'ord-1',
  clientOrderId: 'cid-1',
  createdAt: activeAt,
  submittedAt: activeAt,
  assetId: 'asset-IWM',
  symbol: 'IWM',
  assetClass: AssetClass.UsEquity,
  quantityAtoms: (100n * quantityScale).toString(),
  filledQuantityAtoms: '0',
  orderClass: OrderClass.Bracket,
  orderType: BrokerOrderType.Limit,
  side: BrokerOrderSide.Buy,
  timeInForce: BrokerTimeInForce.Day,
  status: OrderStatus.New,
  extendedHours: false,
  limitPriceMicros: '200000000',
  observedAt: activeAt,
  ...overrides,
})

const makeArmedOcoExit = (input: {
  symbol: string
  shares: bigint
  short?: boolean
  stopPriceMicros: bigint
  stopLimitMicros: bigint
  profitLimitMicros: bigint
  parentId?: string
}): readonly Order[] => {
  const parentId = input.parentId ?? `oco-${input.symbol}`
  const exitSide = input.short === true ? BrokerOrderSide.Buy : BrokerOrderSide.Sell
  const qty = (input.shares * quantityScale).toString()
  return [
    makeOrder({
      brokerOrderId: parentId,
      clientOrderId: `cid-${parentId}-profit`,
      assetId: `asset-${input.symbol}`,
      symbol: input.symbol,
      side: exitSide,
      orderType: BrokerOrderType.Limit,
      orderClass: OrderClass.OneCancelsOther,
      status: OrderStatus.New,
      quantityAtoms: qty,
      limitPriceMicros: input.profitLimitMicros.toString(),
    }),
    makeOrder({
      brokerOrderId: `${parentId}-stop`,
      clientOrderId: `cid-${parentId}-stop`,
      parentBrokerOrderId: parentId,
      assetId: `asset-${input.symbol}`,
      symbol: input.symbol,
      side: exitSide,
      orderType: BrokerOrderType.StopLimit,
      orderClass: OrderClass.OneCancelsOther,
      status: OrderStatus.Held,
      quantityAtoms: qty,
      stopPriceMicros: input.stopPriceMicros.toString(),
      limitPriceMicros: input.stopLimitMicros.toString(),
    }),
  ]
}

const makeOpeningBracket = (input: {
  id: string
  symbol: string
  shares: bigint
  filledShares?: bigint
  short?: boolean
  entryLimitMicros: bigint
  stopPriceMicros: bigint
  stopLimitMicros: bigint
  profitLimitMicros: bigint
  childStatus?: OrderStatus
}): readonly Order[] => {
  const entrySide = input.short === true ? BrokerOrderSide.Sell : BrokerOrderSide.Buy
  const exitSide = input.short === true ? BrokerOrderSide.Buy : BrokerOrderSide.Sell
  const qty = (input.shares * quantityScale).toString()
  const filled = ((input.filledShares ?? 0n) * quantityScale).toString()
  const childStatus = input.childStatus ?? OrderStatus.Held
  return [
    makeOrder({
      brokerOrderId: input.id,
      clientOrderId: `cid-${input.id}`,
      assetId: `asset-${input.symbol}`,
      symbol: input.symbol,
      side: entrySide,
      orderType: BrokerOrderType.Limit,
      orderClass: OrderClass.Bracket,
      status: (input.filledShares ?? 0n) > 0n ? OrderStatus.PartiallyFilled : OrderStatus.New,
      quantityAtoms: qty,
      filledQuantityAtoms: filled,
      limitPriceMicros: input.entryLimitMicros.toString(),
    }),
    makeOrder({
      brokerOrderId: `${input.id}-profit`,
      clientOrderId: `cid-${input.id}-profit`,
      parentBrokerOrderId: input.id,
      assetId: `asset-${input.symbol}`,
      symbol: input.symbol,
      side: exitSide,
      orderType: BrokerOrderType.Limit,
      orderClass: OrderClass.Bracket,
      status: childStatus,
      quantityAtoms: qty,
      filledQuantityAtoms: '0',
      limitPriceMicros: input.profitLimitMicros.toString(),
    }),
    makeOrder({
      brokerOrderId: `${input.id}-stop`,
      clientOrderId: `cid-${input.id}-stop`,
      parentBrokerOrderId: input.id,
      assetId: `asset-${input.symbol}`,
      symbol: input.symbol,
      side: exitSide,
      orderType: BrokerOrderType.StopLimit,
      orderClass: OrderClass.Bracket,
      status: childStatus,
      quantityAtoms: qty,
      filledQuantityAtoms: '0',
      stopPriceMicros: input.stopPriceMicros.toString(),
      limitPriceMicros: input.stopLimitMicros.toString(),
    }),
  ]
}

const makeBracketIntent = (input: {
  symbol: string
  shares: bigint
  entryLimitMicros: bigint
  stopPriceMicros: bigint
  stopLimitMicros: bigint
  profitLimitMicros: bigint
  short?: boolean
}): Intent => {
  const short = input.short === true
  const protection: NativeProtection = short
    ? {
        _tag: 'EquityShortBracket',
        stopPriceMicros: input.stopPriceMicros.toString(),
        stopLimitPriceMicros: input.stopLimitMicros.toString(),
        profitLimitPriceMicros: input.profitLimitMicros.toString(),
      }
    : {
        _tag: 'Bracket',
        stopPriceMicros: input.stopPriceMicros.toString(),
        stopLimitPriceMicros: input.stopLimitMicros.toString(),
        profitLimitPriceMicros: input.profitLimitMicros.toString(),
      }
  return {
    schemaVersion: 'bayn.execution-intent.v5',
    intentId: 'a'.repeat(64),
    authorityGenerationHash,
    riskDecisionId: '6'.repeat(64),
    strategyName: 'jev',
    cycleId,
    decisionHash,
    policyHash: v8PolicyHash,
    accountId,
    clientOrderId: `cid-${input.symbol}-${input.shares}`,
    symbol: input.symbol,
    side: short ? OrderSide.Sell : OrderSide.Buy,
    orderType: OrderType.Limit,
    timeInForce: TimeInForce.Day,
    quantityAtoms: (input.shares * quantityScale).toString(),
    limitPriceMicros: input.entryLimitMicros.toString(),
    notionalLimitMicros: (input.shares * input.entryLimitMicros).toString(),
    state: IntentState.Approved,
    createdAt: activeAt,
    protection,
  }
}

const makeSnapshot = (
  account: Account,
  positions: readonly Position[] = [],
  openOrders: readonly Order[] = [],
): ExecutionCapitalSnapshot => ({
  account,
  positions,
  openOrders,
})

const baseContext = (overrides: Partial<ExecutionCapitalLimitContext> = {}): ExecutionCapitalLimitContext => ({
  closeOnly: false,
  maxBrokerStateAgeMs: 60_000,
  riskPolicySchemaVersion: v8Policy.schemaVersion,
  committedXenonTripleRisk: true,
  currentDailyTradedNotionalMicros: '0',
  maxDailyTradedNotionalMicros: v8Policy.maxDailyTradedNotionalMicros,
  dayStartEquityMicros: equityMicros,
  peakEquityMicros: equityMicros,
  maxDrawdownMicros: v8Policy.maxDrawdownMicros,
  maxNetExposureMicros: v8Policy.maxNetExposureMicros,
  sessionDrawdown: {
    highWaterEquityMicros: equityMicros,
    maxDrawdownBpsFloor: 0,
    priorDenial: false,
  },
  ...overrides,
})

const priceFromSnapshot = (snapshot: ExecutionCapitalSnapshot, intent: Intent) =>
  Result.succeed({
    proposedExposureNotional: BigInt(intent.notionalLimitMicros),
    proposedOrderNotional: BigInt(intent.notionalLimitMicros),
    openOrderNotionals: new Map(
      snapshot.openOrders.map((order) => [
        order.brokerOrderId,
        ((BigInt(order.quantityAtoms ?? '0') - BigInt(order.filledQuantityAtoms)) *
          BigInt(order.limitPriceMicros ?? order.stopPriceMicros ?? '0')) /
          quantityScale,
      ]),
    ),
    buyingPowerMicros: snapshot.account.buyingPowerMicros,
  })

const makeReconciliation = (input: {
  account?: Account
  positions?: readonly Position[]
  openOrders?: readonly Order[]
  dayStartEquityMicros?: string
  peakEquityMicros?: string
  sessionDrawdown?: {
    readonly highWaterEquityMicros: string
    readonly maxDrawdownBpsFloor: number
    readonly priorDenial: boolean
  }
}): ReconciliationPassResult => {
  const account = input.account ?? makeAccount()
  const positions = input.positions ?? []
  const openOrders = input.openOrders ?? []
  return {
    status: ReconciliationStatus.Exact,
    brokerState: { account, positions, orders: openOrders },
    riskContext: {
      observedAt: account.observedAt,
      unknownMutationCount: 0,
      dailyTradedNotionalMicros: '0',
      dayStartEquityMicros: input.dayStartEquityMicros ?? account.lastEquityMicros,
      peakEquityMicros: input.peakEquityMicros ?? account.equityMicros,
      ...(input.sessionDrawdown === undefined ? {} : { sessionDrawdown: input.sessionDrawdown }),
    },
    protectionGroups: [],
    divergences: [],
    sessionStoppedSides: [],
  } as unknown as ReconciliationPassResult
}

describe('V60 PAPER authoritative 4% session risk budget', () => {
  test('enforces exact 1-micro 400bp session headroom, high-water ratchet, and halt latch persistence', () => {
    const exactBelowHalt = Result.getOrThrow(
      evaluateSessionDrawdownState({
        equityMicros: '96000000001',
        recorded: { highWaterEquityMicros: equityMicros, maxDrawdownBpsFloor: 399, priorDenial: false },
        hardHaltDrawdownBps: 400,
        symbol: 'AAPL',
      }),
    )
    expect(exactBelowHalt.halted).toBe(false)
    expect(exactBelowHalt.remainingHeadroomMicros).toBe(0n)

    const oneMicroRoom = Result.getOrThrow(
      evaluateSessionDrawdownState({
        equityMicros: '96000000002',
        recorded: { highWaterEquityMicros: equityMicros, maxDrawdownBpsFloor: 399, priorDenial: false },
        hardHaltDrawdownBps: 400,
        symbol: 'AAPL',
      }),
    )
    expect(oneMicroRoom.halted).toBe(false)
    expect(oneMicroRoom.remainingHeadroomMicros).toBe(1n)

    const atHalt = Result.getOrThrow(
      evaluateSessionDrawdownState({
        equityMicros: '96000000000',
        recorded: { highWaterEquityMicros: equityMicros, maxDrawdownBpsFloor: 399, priorDenial: false },
        hardHaltDrawdownBps: 400,
        symbol: 'AAPL',
      }),
    )
    expect(atHalt.halted).toBe(true)
    expect(atHalt.remainingHeadroomMicros).toBe(0n)

    // Winning-day high-water ratchet uses live equity above recorded high-water.
    const ratcheted = Result.getOrThrow(
      evaluateSessionDrawdownState({
        equityMicros: '110000000000',
        recorded: { highWaterEquityMicros: equityMicros, maxDrawdownBpsFloor: 0, priorDenial: false },
        hardHaltDrawdownBps: 400,
        symbol: 'AAPL',
      }),
    )
    expect(ratcheted.highWaterEquityMicros).toBe(110_000_000_000n)
    expect(ratcheted.remainingHeadroomMicros).toBe(4_399_999_999n)

    // Persisted prior denial stays halted even after equity recovers.
    const latched = Result.getOrThrow(
      evaluateSessionDrawdownState({
        equityMicros: '105000000000',
        recorded: { highWaterEquityMicros: equityMicros, maxDrawdownBpsFloor: 0, priorDenial: true },
        hardHaltDrawdownBps: 400,
        symbol: 'AAPL',
      }),
    )
    expect(latched.halted).toBe(true)
    expect(latched.observedBpsFloor).toBeNull()
    expect(latched.remainingHeadroomMicros).toBe(0n)
  })

  test('applies exact 210bp/70bp ceiling with zero extra proportional haircut across drawdown grid', () => {
    const highWater = 100_000_000_000n
    for (const triple of [false, true]) {
      const orderBps = triple ? 210 : 70
      const openBps = triple ? 1_125 : 375
      for (const drawdownBps of [0, 50, 100, 150, 190, 200, 250, 300, 350, 390, 399]) {
        const equity = highWater - (highWater * BigInt(drawdownBps)) / 10_000n
        const limits = xenonPaperEntryLimits(equity, triple)
        const sessionState = Result.getOrThrow(
          evaluateSessionDrawdownState({
            equityMicros: equity.toString(),
            recorded: {
              highWaterEquityMicros: highWater.toString(),
              maxDrawdownBpsFloor: drawdownBps,
              priorDenial: false,
            },
            hardHaltDrawdownBps: v60PortfolioRiskPolicy.hardHaltDrawdownBps,
            symbol: 'MSFT',
          }),
        )
        const budgets = jevBracketRiskBudgets({
          equityMicros: equity,
          maxAggregateOpenRiskBps: openBps,
          maxDailyLossMicros: limits.maxDailyLossMicros,
          dailyAnchorEquityMicros: equity,
          maxDrawdownMicros: limits.maxDrawdownMicros,
          peakEquityMicros: highWater,
          sessionHeadroomMicros: sessionState.remainingHeadroomMicros,
        })
        const evalRes = Result.getOrThrow(
          evaluateEntryRiskBudget({
            positions: [],
            openOrders: [],
            budgets,
            sessionDrawdown: sessionState,
            maxOrderRiskMicros: limits.maxOrderRiskMicros,
          }),
        )
        const minAggregate = [
          budgets.open,
          budgets.daily,
          budgets.drawdown,
          sessionState.remainingHeadroomMicros,
        ].reduce((a, b) => (b < a ? b : a))
        const expectedOrderCap = (equity * BigInt(orderBps)) / 10_000n
        const expectedEffective = expectedOrderCap < minAggregate ? expectedOrderCap : minAggregate
        expect(evalRes.maxOrderRiskMicros).toBe(expectedOrderCap)
        expect(evalRes.effectiveSingleOrderBudgetMicros).toBe(expectedEffective)
        if (sessionState.remainingHeadroomMicros >= expectedOrderCap && minAggregate >= expectedOrderCap) {
          expect(evalRes.effectiveSingleOrderBudgetMicros).toBe(expectedOrderCap)
          expect(evalRes.bindingOrderBudget).toBe('order')
        }
      }
    }
  })

  test('Wednesday overlapping IWM + INTC + MSFT breach returns non-latching ProjectedEntryRiskExceeded', () => {
    // Equity after 131bp MSFT stop-limit loss on $100k high-water = $98,690.
    // Remaining 4% session headroom = $2,689.999999.
    const account = makeAccount({
      equityMicros: '98690000000',
      lastEquityMicros: equityMicros,
    })
    const iwm = makePosition('IWM', 440n, 200_000_000n) // 88bp held risk ($880 to stop limit)
    const iwmExit = makeArmedOcoExit({
      symbol: 'IWM',
      shares: 440n,
      stopPriceMicros: 198_100_000n,
      stopLimitMicros: 198_000_000n,
      profitLimitMicros: 220_000_000n,
    })
    const intc = makePosition('INTC', 1_120n, 25_000_000n) // 112bp held risk ($1,120 to stop limit)
    const intcExit = makeArmedOcoExit({
      symbol: 'INTC',
      shares: 1_120n,
      stopPriceMicros: 24_050_000n,
      stopLimitMicros: 24_000_000n,
      profitLimitMicros: 30_000_000n,
    })
    const snapshot = makeSnapshot(account, [iwm, intc], [...iwmExit, ...intcExit])
    const ctx = baseContext({
      sessionDrawdown: {
        highWaterEquityMicros: equityMicros,
        maxDrawdownBpsFloor: 131,
        priorDenial: false,
      },
    })

    // Oversized 80bp order breaches remaining session headroom (~68.9bp left after fees).
    const oversized = makeBracketIntent({
      symbol: 'AMD',
      shares: 400n,
      entryLimitMicros: 100_000_000n,
      stopPriceMicros: 98_100_000n,
      stopLimitMicros: 98_000_000n,
      profitLimitMicros: 115_000_000n,
    })
    const refused = validateExecutionCapitalLimits(
      authority,
      v8Limits,
      oversized,
      snapshot,
      (s) => priceFromSnapshot(s, oversized),
      ctx,
    )
    expect(refused).toMatchObject({
      _tag: 'Failure',
      failure: {
        _tag: 'ProjectedEntryRiskExceeded',
        budget: 'session',
        remainingMicros: '2689999999',
      },
    })

    // Smaller admissible entry (40bp) passes immediately afterward because refusal did not latch a halt.
    const admissible = makeBracketIntent({
      symbol: 'AMD',
      shares: 200n,
      entryLimitMicros: 100_000_000n,
      stopPriceMicros: 98_100_000n,
      stopLimitMicros: 98_000_000n,
      profitLimitMicros: 115_000_000n,
    })
    const allowed = validateExecutionCapitalLimits(
      authority,
      v8Limits,
      admissible,
      snapshot,
      (s) => priceFromSnapshot(s, admissible),
      ctx,
    )
    expect(Result.isSuccess(allowed)).toBe(true)
  })

  test('preserves lower open/daily/drawdown/order budgets and reports binding budget via inspectBracketRiskBudget', () => {
    const rec = makeReconciliation({
      account: makeAccount(),
      sessionDrawdown: {
        highWaterEquityMicros: equityMicros,
        maxDrawdownBpsFloor: 0,
        priorDenial: false,
      },
    })
    const target = {
      selectedSymbols: ['AAPL'],
      exitPolicy: { plans: {} },
      featureFlags: defaultBaynFeatureFlags,
    }
    const inspected = Result.getOrThrow(
      inspectBracketRiskBudget({
        equityMicros: BigInt(equityMicros),
        protocolSchemaVersion: candidateJevProtocolV60Document.schemaVersion,
        riskPolicySchemaVersion: v8Policy.schemaVersion,
        maxDailyLossMicros: v8Policy.maxDailyLossMicros,
        maxDrawdownMicros: v8Policy.maxDrawdownMicros,
        reconciliation: rec,
        entryDecision: target as never,
      }),
    )
    // 1x open budget (375bp = $3,750) is tighter than 400bp session headroom ($3,999.999999).
    expect(inspected.bindingAggregateBudget).toBe('open')
    expect(inspected.bindingAggregateLimitMicros).toBe(3_750_000_000n)
    // 1x order ceiling (70bp = $700) binds for a single order.
    expect(inspected.bindingOrderBudget).toBe('order')
    expect(inspected.effectiveSingleOrderBudgetMicros).toBe(700_000_000n)
  })

  test('fails closed on unresolved working/partial opening brackets and bare uncovered sells per Alpaca contract', () => {
    // Alpaca keeps bracket children INACTIVE/HELD until the opening parent completely fills.
    const workingLongBracket = makeOpeningBracket({
      id: 'open-long',
      symbol: 'IWM',
      shares: 100n,
      entryLimitMicros: 200_000_000n,
      stopPriceMicros: 195_000_000n,
      stopLimitMicros: 194_000_000n,
      profitLimitMicros: 220_000_000n,
    })
    const partialLongBracket = makeOpeningBracket({
      id: 'partial-long',
      symbol: 'IWM',
      shares: 100n,
      filledShares: 40n,
      entryLimitMicros: 200_000_000n,
      stopPriceMicros: 195_000_000n,
      stopLimitMicros: 194_000_000n,
      profitLimitMicros: 220_000_000n,
    })
    const workingShortBracket = makeOpeningBracket({
      id: 'open-short',
      symbol: 'AMD',
      shares: 50n,
      short: true,
      entryLimitMicros: 100_000_000n,
      stopPriceMicros: 102_000_000n,
      stopLimitMicros: 102_500_000n,
      profitLimitMicros: 90_000_000n,
    })

    expect(Result.isFailure(heldBracketRisk([], workingLongBracket, activeAt))).toBe(true)
    expect(
      Result.isFailure(heldBracketRisk([makePosition('IWM', 40n, 198_000_000n)], partialLongBracket, activeAt)),
    ).toBe(true)
    expect(Result.isFailure(heldBracketRisk([], workingShortBracket, activeAt))).toBe(true)

    const toContractStatus = (status: OrderStatus): ContractOrderStatus =>
      status === OrderStatus.PartiallyFilled
        ? ContractOrderStatus.PartiallyFilled
        : status === OrderStatus.Held
          ? ContractOrderStatus.Pending
          : ContractOrderStatus.New
    const pass = makeReconciliation({
      openOrders: workingLongBracket.map((order) => ({ ...order, status: toContractStatus(order.status) })) as never,
    })
    expect(reconciledOpenProtectionOrders(pass)).toBeNull()
    const partialPass = makeReconciliation({
      positions: [makePosition('IWM', 40n, 198_000_000n)],
      openOrders: partialLongBracket.map((order) => ({ ...order, status: toContractStatus(order.status) })) as never,
    })
    expect(reconciledOpenProtectionOrders(partialPass)).toBeNull()

    const intent = makeBracketIntent({
      symbol: 'AAPL',
      shares: 10n,
      entryLimitMicros: 100_000_000n,
      stopPriceMicros: 98_000_000n,
      stopLimitMicros: 97_900_000n,
      profitLimitMicros: 110_000_000n,
    })
    const rejected = validateBracketRisk(
      makeSnapshot(makeAccount(), [], partialLongBracket),
      intent,
      intent.protection as Extract<NativeProtection, { _tag: 'Bracket' }>,
      { open: 10_000_000_000n, daily: 4_000_000_000n, drawdown: 10_000_000_000n, session: 3_999_999_999n },
      { maxOrderRiskMicros: 2_100_000_000n, openingFundingMicros: 0n, referencePriceMicros: 100_000_000n },
    )
    expect(rejected).toMatchObject({ _tag: 'Failure', failure: { _tag: 'EntryProtectionUnverified' } })

    // Bare uncovered sell still fails PendingSellUncovered.
    const bareSell = makeOrder({
      brokerOrderId: 'bare-sell',
      assetId: 'asset-AAPL',
      symbol: 'AAPL',
      side: BrokerOrderSide.Sell,
      orderClass: OrderClass.Simple,
      limitPriceMicros: '100000000',
    })
    expect(validatePendingSellCoverage(makeSnapshot(makeAccount(), [], [bareSell]))).toMatchObject({
      _tag: 'Failure',
      failure: { _tag: 'PendingSellUncovered', symbol: 'AAPL' },
    })

    // Armed OCO exits for held long and short positions are counted once without double counting.
    const longPos = makePosition('IWM', 100n, 200_000_000n)
    const shortPos = makePosition('AMD', -100n, 100_000_000n)
    const ocoOrders = [
      ...makeArmedOcoExit({
        symbol: 'IWM',
        shares: 100n,
        stopPriceMicros: 196_000_000n,
        stopLimitMicros: 195_000_000n,
        profitLimitMicros: 220_000_000n,
      }),
      ...makeArmedOcoExit({
        symbol: 'AMD',
        shares: 100n,
        short: true,
        stopPriceMicros: 104_000_000n,
        stopLimitMicros: 105_000_000n,
        profitLimitMicros: 85_000_000n,
      }),
    ]
    const totalHeld = Result.getOrThrow(heldBracketRisk([longPos, shortPos], ocoOrders, activeAt))
    // Price distance alone is $500 + $500 = $1,000; fees push it strictly higher.
    expect(totalHeld).toBeGreaterThan(1_000_000_000n)
    expect(totalHeld).toBeLessThan(1_050_000_000n)
  })

  test('constrainAllocationCapitalByBracketRisk counts same-cycle multi-leg risk once and clips before submit', () => {
    const rec = makeReconciliation({
      account: makeAccount({ equityMicros: '97500000000', lastEquityMicros: equityMicros }),
      dayStartEquityMicros: equityMicros,
      peakEquityMicros: equityMicros,
      sessionDrawdown: {
        highWaterEquityMicros: equityMicros,
        maxDrawdownBpsFloor: 250,
        priorDenial: false,
      },
    })
    // Remaining 4% session headroom = $1,499.999999.
    const clipped = Result.getOrThrow(
      constrainAllocationCapitalByBracketRisk({
        allocationCapitalMicros: 90_000_000_000n,
        equityMicros: 97_500_000_000n,
        protocolSchemaVersion: candidateJevProtocolV60Document.schemaVersion,
        riskPolicySchemaVersion: v8Policy.schemaVersion,
        maxDailyLossMicros: v8Policy.maxDailyLossMicros,
        maxDrawdownMicros: v8Policy.maxDrawdownMicros,
        reconciliation: rec,
        entryDecision: {
          selectedSymbols: ['AAPL', 'MSFT'],
          exitPolicy: {
            plans: {
              AAPL: {
                kind: 'equity-bracket',
                levels: {
                  source: { setup: 'XENON_V2D', tag: 'P2_MID_L', targetBasis: 'PROTECTIVE_BRACKET' },
                  stopPriceMicros: '97100000',
                  stopLimitPriceMicros: '97000000',
                  profitLimitPriceMicros: '110000000',
                },
              },
              MSFT: {
                kind: 'equity-bracket',
                levels: {
                  source: { setup: 'XENON_V2D', tag: 'P2_MID_L', targetBasis: 'PROTECTIVE_BRACKET' },
                  stopPriceMicros: '97100000',
                  stopLimitPriceMicros: '97000000',
                  profitLimitPriceMicros: '110000000',
                },
              },
            },
          },
          featureFlags: { schemaVersion: entryFeatureFlagsVersion, xenonTripleRisk: true, xenonObservedRanking: false },
        } as never,
        planningTargetWeights: { AAPL: 0.5, MSFT: 0.5 },
        bidPriceMicros: { AAPL: '99950000', MSFT: '99950000' },
        askPriceMicros: { AAPL: '100000000', MSFT: '100000000' },
        maximumBuyQuantityAtoms: { AAPL: '1000000000000', MSFT: '1000000000000' },
        maximumSellQuantityAtoms: { AAPL: '0', MSFT: '0' },
        entryLimitSlippageBps: 0,
        precision: {
          quantityIncrementAtoms: quantityScale.toString(),
          priceIncrementMicros: '10000',
          minimumBuyNotionalMicros: '1000000',
        },
      }),
    )
    expect(clipped).toBeGreaterThan(0n)
    expect(clipped).toBeLessThan(90_000_000_000n)
    const sharesPerLeg = clipped / 2n / 100_000_000n
    const perLegRisk = Result.getOrThrow(
      priceBracketEntry(
        { symbol: 'AAPL', quantityAtoms: (sharesPerLeg * quantityScale).toString(), limitPriceMicros: '100000000' },
        {
          _tag: 'Bracket',
          stopPriceMicros: '97100000',
          stopLimitPriceMicros: '97000000',
          profitLimitPriceMicros: '110000000',
        },
        activeAt,
        100_000_000n,
      ),
    ).lossMicros
    expect(perLegRisk * 2n).toBeLessThanOrEqual(1_499_999_999n)
  })

  test('preserves sealed V60 protocol hashes and v3 historical replay while denying projected-refusal latch', () => {
    expect(v60EquityPolicyHash).toBe('1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab')
    expect(v60OrderFlowEquityPolicyHash).toHaveLength(64)
    for (const xenonTripleRisk of [false, true]) {
      const decoded = Schema.decodeUnknownSync(RecordedEntryFeatureFlagsSchema)({
        schemaVersion: entryFeatureFlagsVersion,
        xenonTripleRisk,
        xenonObservedRanking: false,
      })
      expect(decoded.xenonTripleRisk).toBe(xenonTripleRisk)
    }
    expect(SubmissionDenialReason.ProjectedEntryRiskExceeded).not.toBe(SubmissionDenialReason.SessionDrawdownHalted)
  })

  test('entryCapacity with entryRiskBudget matches inspectBracketRiskBudget across open/daily/drawdown/session and halted states while preserving legacy 1125bp replay', () => {
    const flags = { xenonTripleRisk: true, xenonObservedRanking: false }
    const makePortfolio = (input: {
      readonly equityMicros: string
      readonly entryRiskBudget?: {
        readonly sessionDrawdown: {
          readonly priorDenial: boolean
          readonly highWaterEquityMicros: string
          readonly maxDrawdownBpsFloor: number
        }
        readonly dayStartEquityMicros: string
        readonly peakEquityMicros: string
        readonly maxDailyLossMicros: string
        readonly maxDrawdownMicros: string
        readonly lastEquityMicros?: string
      }
    }) => {
      const basePortfolio = xenonOpeningPortfolioAt(activeAt)
      const account = {
        ...basePortfolio.brokerState.account,
        accountId,
        equityMicros: input.equityMicros,
        cashMicros: input.equityMicros,
        buyingPowerMicros: '400000000000',
        observedAt: activeAt,
      }
      const baseState = {
        ...basePortfolio.brokerState,
        account,
        positions: [],
        positionsObservedAt: activeAt,
        orders: [],
        ordersObservedAt: activeAt,
        unknownOrderCount: 0 as const,
      }
      const stateHash = Result.getOrThrow(reconciledStateHash(baseState))
      return Result.getOrThrow(
        decodeJevPortfolio({
          purpose: JevPurpose.Entry,
          concurrentDisjointPositions: true,
          brokerState: {
            ...baseState,
            reconciliation: {
              ...baseState.reconciliation,
              accountId,
              status: ReconciliationStatus.Exact as const,
              expectedHash: stateHash,
              observedHash: stateHash,
              reconciledAt: activeAt,
            },
          },
          ...(input.entryRiskBudget === undefined ? {} : { entryRiskBudget: input.entryRiskBudget }),
        }),
      )
    }

    // Legacy observation without entryRiskBudget preserves raw 1,125bp capacity for historical cold replay.
    const legacy = makePortfolio({ equityMicros })
    expect(
      entryCapacity({ protocol: candidateJevProtocolV60Document, portfolio: legacy }, { featureFlags: flags })
        ?.remainingOpenRiskMicros,
    ).toBe(11_250_000_000n)

    // Session-bound observation matches inspectBracketRiskBudget exact micro-for-micro.
    const scenarios = [
      {
        label: 'flat session cap',
        equity: '100000000000',
        highWater: '100000000000',
        dayStart: '100000000000',
        peak: '100000000000',
        expectedBinding: 'session' as const,
        expectedMicros: 3_999_999_999n,
      },
      {
        label: 'intraday high-water drawdown shrinks session headroom',
        equity: '98000000000',
        highWater: '100000000000',
        dayStart: '100000000000',
        peak: '100000000000',
        expectedBinding: 'session' as const,
        expectedMicros: 1_999_999_999n,
      },
      {
        label: 'tight daily loss budget binds before session',
        equity: '100000000000',
        highWater: '100000000000',
        dayStart: '100000000000',
        peak: '100000000000',
        maxDailyLossMicros: '1500000000',
        expectedBinding: 'daily' as const,
        expectedMicros: 1_500_000_000n,
      },
      {
        label: 'tight drawdown budget binds before session',
        equity: '99000000000',
        highWater: '99000000000',
        dayStart: '99000000000',
        peak: '100000000000',
        maxDrawdownMicros: '2000000000',
        expectedBinding: 'drawdown' as const,
        expectedMicros: 1_000_000_000n,
      },
    ]
    for (const s of scenarios) {
      const budget = {
        sessionDrawdown: { highWaterEquityMicros: s.highWater, maxDrawdownBpsFloor: 0, priorDenial: false },
        dayStartEquityMicros: s.dayStart,
        peakEquityMicros: s.peak,
        maxDailyLossMicros: s.maxDailyLossMicros ?? v8Policy.maxDailyLossMicros,
        maxDrawdownMicros: s.maxDrawdownMicros ?? v8Policy.maxDrawdownMicros,
        lastEquityMicros: s.dayStart,
      }
      const portfolio = makePortfolio({ equityMicros: s.equity, entryRiskBudget: budget })
      const cap = entryCapacity({ protocol: candidateJevProtocolV60Document, portfolio }, { featureFlags: flags })
      const rec = makeReconciliation({
        account: makeAccount({ equityMicros: s.equity, lastEquityMicros: s.dayStart }),
        dayStartEquityMicros: s.dayStart,
        peakEquityMicros: s.peak,
        sessionDrawdown: budget.sessionDrawdown,
      })
      const inspected = Result.getOrThrow(
        inspectBracketRiskBudget({
          equityMicros: BigInt(s.equity),
          protocolSchemaVersion: candidateJevProtocolV60Document.schemaVersion,
          riskPolicySchemaVersion: v8Policy.schemaVersion,
          maxDailyLossMicros: budget.maxDailyLossMicros,
          maxDrawdownMicros: budget.maxDrawdownMicros,
          reconciliation: rec,
          entryDecision: {
            schemaVersion: 'bayn.jev-entry-target.v7',
            selectedSymbols: ['AAPL'],
            exitPolicy: { plans: {} },
            evidence: { observation: { protocol: candidateJevProtocolV60Document } },
            featureFlags: {
              schemaVersion: entryFeatureFlagsVersion,
              xenonTripleRisk: true,
              xenonObservedRanking: false,
            },
          } as never,
        }),
      )
      expect(inspected.bindingAggregateBudget, s.label).toBe(s.expectedBinding)
      expect(inspected.remainingAggregateRiskMicros, s.label).toBe(s.expectedMicros)
      expect(cap?.remainingOpenRiskMicros, s.label).toBe(inspected.remainingAggregateRiskMicros)
    }

    // Halted session drawdown fails closed in entryCapacity (zero Jev calls).
    const halted = makePortfolio({
      equityMicros: '96000000000',
      entryRiskBudget: {
        sessionDrawdown: { highWaterEquityMicros: '100000000000', maxDrawdownBpsFloor: 400, priorDenial: false },
        dayStartEquityMicros: '100000000000',
        peakEquityMicros: '100000000000',
        maxDailyLossMicros: v8Policy.maxDailyLossMicros,
        maxDrawdownMicros: v8Policy.maxDrawdownMicros,
      },
    })
    expect(
      entryCapacity({ protocol: candidateJevProtocolV60Document, portfolio: halted }, { featureFlags: flags }),
    ).toBeNull()
  })

  test('constrainAllocationCapitalByBracketRisk rejects F3_W1A LONG and SHORT clipped below $3,000', () => {
    // At equity=$96,500 and highWater=$100,000, remaining 4% session headroom = $499.999999.
    // Stop distance $25/sh (plus fees) caps both LONG and SHORT to <= 19 shares ($1,900 < $3,000 minOrderNotionalUsd).
    const rec = makeReconciliation({
      account: makeAccount({ equityMicros: '96500000000', lastEquityMicros: equityMicros }),
      dayStartEquityMicros: equityMicros,
      peakEquityMicros: equityMicros,
      sessionDrawdown: { highWaterEquityMicros: equityMicros, maxDrawdownBpsFloor: 350, priorDenial: false },
    })
    for (const [tag, weight, schemaVersion, planLevels] of [
      [
        'F3_W1A_L',
        1,
        'bayn.jev-funded-exit-plan.v4',
        {
          maximumEntryPriceMicros: '100000000',
          stopPriceMicros: '75100000',
          stopLimitPriceMicros: '75000000',
          profitLimitPriceMicros: '120000000',
        },
      ],
      [
        'F3_W1A_S',
        -1,
        'bayn.jev-short-funded-exit-plan.v1',
        {
          positionSide: 'SHORT' as const,
          minimumEntryPriceMicros: '99950000',
          stopPriceMicros: '124900000',
          stopLimitPriceMicros: '125000000',
          profitLimitPriceMicros: '80000000',
        },
      ],
    ] as const) {
      const res = constrainAllocationCapitalByBracketRisk({
        allocationCapitalMicros: 20_000_000_000n,
        equityMicros: 96_500_000_000n,
        protocolSchemaVersion: candidateJevProtocolV60Document.schemaVersion,
        riskPolicySchemaVersion: v8Policy.schemaVersion,
        maxDailyLossMicros: v8Policy.maxDailyLossMicros,
        maxDrawdownMicros: v8Policy.maxDrawdownMicros,
        reconciliation: rec,
        entryDecision: {
          schemaVersion: 'bayn.jev-entry-target.v7',
          selectedSymbols: ['AAPL'],
          exitPolicy: {
            plans: {
              AAPL: {
                schemaVersion,
                levels: {
                  ...planLevels,
                  source: { setup: 'XENON_V2D', tag, targetBasis: 'PROTECTIVE_BRACKET' },
                },
              },
            },
          },
          evidence: { observation: { protocol: candidateJevProtocolV60Document } },
          featureFlags: { schemaVersion: entryFeatureFlagsVersion, xenonTripleRisk: true, xenonObservedRanking: false },
        } as never,
        planningTargetWeights: { AAPL: weight },
        bidPriceMicros: { AAPL: '99950000' },
        askPriceMicros: { AAPL: '100000000' },
        maximumBuyQuantityAtoms: { AAPL: '1000000000000' },
        maximumSellQuantityAtoms: { AAPL: '1000000000000' },
        entryLimitSlippageBps: 0,
        precision: {
          quantityIncrementAtoms: quantityScale.toString(),
          priceIncrementMicros: '10000',
          minimumBuyNotionalMicros: '1000000',
        },
      })
      expect(Result.isFailure(res), tag).toBe(true)
      if (Result.isFailure(res)) {
        expect(res.failure, tag).toContain('cannot fund a minimum whole-share entry')
      }
    }
  })
})
