import { describe, expect, test } from 'bun:test'
import { Effect, Option, Result } from 'effect'

import { MutationOperation } from '../broker/alpaca-mutations/model'
import {
  AccountStatus,
  AssetClass,
  AssetExchange,
  OrderClass,
  OrderSide as BrokerOrderSide,
  OrderStatus as BrokerOrderStatus,
  OrderType as BrokerOrderType,
  PositionSide,
  TimeInForce as BrokerTimeInForce,
  type Account,
  type Order as BrokerOrder,
  type Position as BrokerPosition,
} from '../broker/alpaca/model'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../broker/identity'
import {
  BrokerAccess,
  grantedCapitalAuthority,
  makeExecutionAuthority,
  type ExecutionCapitalLimits,
} from '../execution/authority'
import {
  IntentState,
  OrderSide,
  OrderStatus,
  OrderType,
  ReconciliationStatus,
  RiskOutcome,
  TimeInForce,
  type Intent,
  type NativeProtection,
} from '../execution/contracts'
import { IntentStore } from '../execution/intents/domain'
import {
  evaluateEntryRiskBudget,
  heldBracketRisk,
  heldBracketRiskBreakdown,
  jevBracketRiskBudgets,
  validateBracketRisk,
} from '../execution/mutation-authority/bracket-risk'
import { validateExecutionCapitalLimits } from '../execution/mutation-authority/evaluation'
import type { ExecutionCapitalLimitContext, ExecutionCapitalSnapshot } from '../execution/mutation-authority/types'
import { makeV8PaperExecutionRiskPolicy } from '../execution/risk-policy'
import { entryFeatureFlagsVersion } from '../feature-flags/catalog'
import { canonicalHashV1Result } from '../hash'
import {
  constrainAllocationCapitalByBracketRisk,
  inspectBracketRiskBudget,
} from '../observe-composition/decision-builder/bracket-risk-sizing'
import { resolveClosingPricingForProtocol } from '../observe-composition/decision-builder/closing'
import { resolveExecutionEntryLimitSlippageBps } from '../observe-composition/decision-builder/planning'
import {
  effectiveEntryOrderExpiresAt,
  effectiveRestingEntryOrderExpiresAt,
  partialFillCancelDueAtForEntry,
  prepareMutationIntent,
} from '../observe-composition/mutation-intent-interpreter'
import {
  acceptedSubmit,
  executionLifecycleFixture,
  reconciliationResultAt,
  storedIntent,
} from '../observe-composition/observe-composition-harness.test-support'
import { quantityScale } from '../quantity'
import type { ReconciliationPassResult } from '../reconciler'
import { reconciledStateHash } from '../reconciliation/broker-model'
import {
  deriveRiskExpiry,
  deriveV62BrokerRestingExpiry,
  type DerivedRiskMetrics,
  type RiskFacts,
} from '../risk/exposure'
import { v8PaperLimits } from '../risk/paper-limits'
import type { ExecutionDecisionDocument } from '../shadow-decision-contract'
import { loadActiveStrategyProtocol } from '../strategy'
import { intentStoreFixture, noProtection, withFixtureMutationStore } from '../testing/execution-stores.test-support'
import { utcInstantFromEpochMillis } from '../time'
import { entryCapacity } from './entry-capacity'
import { evaluateJevEntryEvidenceDrift } from './entry-invalidation'
import { JevExitReason } from './exit'
import { heldStopRisk, heldStopRiskBreakdown } from './held-stop-risk'
import { xenonOpeningPortfolioAt } from './native.test-support'
import { decodeJevPortfolio, JevPurpose } from './portfolio'
import { activeJevProtocolDocument, candidateJevProtocolV61Document, candidateJevProtocolV61Identity } from './protocol'
import { isJevProtocolV61OrNewer, isJevProtocolV62, isJevProtocolV62OrNewer } from './protocol-features'
import { incumbentJevServingPolicy } from './serving-policy'
import { computeV62NonAnchoredEntryLimitMicros, TradeAnchoredEntrySide } from './trade-anchored-entry'
import {
  computeV62AdaptiveEntryCollarBps,
  computeV62AdaptiveStopCollar,
  computeV62BrokerRestingExpiresAt,
  computeV62PartialFillCancelDueAt,
  computeV62PreSubmitApprovalExpiresAt,
  entryDriftLimitsForV62Symbol,
  evaluateV62OpeningEquityDailyLossState,
  isV62HedgeNettingEligibleTag,
  isV62PassiveTimedEligibleClose,
  netOpposingStopRiskMicros,
  netV62SleeveStopRiskMicros,
  resolveV62ClosingPricingPlan,
  v62AdaptiveStopCollarPolicyForProtocol,
  v62EntryDriftPolicy,
  v62ExecutionTimingPolicy,
  v62OpeningEquityDailyLossLimitMicros,
  v62PortfolioRiskPolicy,
  v62RiskPolicyHash,
} from './v62-risk-policy'
import { committedTripleRisk, xenonPaperEntryLimits } from './xenon-capital'

const PINNED_V61_SERVING_POLICY_HASH = '36c77ef11436cbefdbcbfd7cda1bca1490c07a914e1e4ecae4c1b39a04bc0095'
const PINNED_V61_BEHAVIOR_HASH = '5391a8924c304f3efe9f8dde23cc434519dca848239d11a416bb18c86bbade43'
const PINNED_V61_PARAMETER_HASH = '737305a19b3943ef6e19dbebeadd474fa17f64855dc2beaf33eedace449da5a3'
const PINNED_V61_EQUITY_POLICY_HASH = 'dcb760b786dc4da8eefc04bf1e54f9a319eccf121f96d7ded7b9f5fa49acc2e6'
const PINNED_V61_PROTOCOL_HASH = '24e173bff0adce949b41a4603b266055395c6685fc8a60548d2aa53c538d366e'

const DORMANT_V62_SCHEMA_VERSION = 'bayn.jev.protocol.v62' as const

const dormantV62Protocol = Object.freeze({
  ...candidateJevProtocolV61Document,
  schemaVersion: DORMANT_V62_SCHEMA_VERSION,
})

const accountId = 'e6fe16f3-64a4-4921-8928-cadf02f92f98'
const authorityGenerationHash = '1'.repeat(64)
const cycleId = 'b'.repeat(64)
const decisionHash = 'c'.repeat(64)
const activeAt = '2026-12-30T15:30:00.000Z'
const equity100k = '100000000000' // $100,000

const v8Policy = Result.getOrThrow(makeV8PaperExecutionRiskPolicy(accountId, candidateJevProtocolV61Document.universe))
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

const makeAuthorityForVersion = (parameterSchemaVersion: string) => {
  const auth = Result.getOrThrow(
    makeExecutionAuthority({
      brokerIdentity,
      brokerAccess: BrokerAccess.Mutation,
      capitalAuthority: grantedCapitalAuthority(authorityGenerationHash),
      strategy: {
        name: 'jev',
        behaviorHash: '2'.repeat(64),
        parameterHash: '3'.repeat(64),
        parameterSchemaVersion,
      },
      observedAt: activeAt,
    }),
  )
  if (auth.brokerAccess !== BrokerAccess.Mutation) throw new Error('expected mutation authority')
  return auth
}

const v61Authority = makeAuthorityForVersion('bayn.jev.protocol.v61')
const v62Authority = makeAuthorityForVersion(DORMANT_V62_SCHEMA_VERSION)

const makeAccount = (overrides: Partial<Account> = {}): Account => ({
  cryptoStatus: null,
  cryptoFeeTier: null,
  cashReportingQuantumMicros: '1' as const,
  nonMarginableBuyingPowerMicros: '400000000000',
  shortingEnabled: true,
  id: accountId,
  status: AccountStatus.Active,
  currency: 'USD',
  cashMicros: equity100k,
  equityMicros: equity100k,
  lastEquityMicros: equity100k,
  buyingPowerMicros: '400000000000',
  accountBlocked: false,
  tradingBlocked: false,
  tradeSuspendedByUser: false,
  observedAt: activeAt,
  ...overrides,
})

const makePosition = (symbol: string, shares: bigint, markMicros: bigint): BrokerPosition => ({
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

const makeBrokerOrder = (overrides: Partial<BrokerOrder> = {}): BrokerOrder => ({
  accountId,
  brokerOrderId: 'ord-1',
  clientOrderId: 'cid-1',
  createdAt: activeAt,
  submittedAt: activeAt,
  assetId: 'asset-NVDA',
  symbol: 'NVDA',
  assetClass: AssetClass.UsEquity,
  quantityAtoms: (100n * quantityScale).toString(),
  filledQuantityAtoms: '0',
  orderClass: OrderClass.Bracket,
  orderType: BrokerOrderType.Limit,
  side: BrokerOrderSide.Buy,
  timeInForce: BrokerTimeInForce.Day,
  status: BrokerOrderStatus.New,
  extendedHours: false,
  limitPriceMicros: '100000000',
  observedAt: activeAt,
  ...overrides,
})

const makeArmedOcoExit = (input: {
  readonly symbol: string
  readonly shares: bigint
  readonly short?: boolean
  readonly stopPriceMicros: bigint
  readonly stopLimitMicros: bigint
  readonly profitLimitMicros: bigint
  readonly parentId?: string
}): readonly BrokerOrder[] => {
  const parentId = input.parentId ?? `oco-${input.symbol}`
  const exitSide = input.short === true ? BrokerOrderSide.Buy : BrokerOrderSide.Sell
  const qty = (input.shares * quantityScale).toString()
  return [
    makeBrokerOrder({
      brokerOrderId: parentId,
      clientOrderId: `cid-${parentId}-profit`,
      assetId: `asset-${input.symbol}`,
      symbol: input.symbol,
      side: exitSide,
      orderType: BrokerOrderType.Limit,
      orderClass: OrderClass.OneCancelsOther,
      status: BrokerOrderStatus.New,
      quantityAtoms: qty,
      limitPriceMicros: input.profitLimitMicros.toString(),
    }),
    makeBrokerOrder({
      brokerOrderId: `${parentId}-stop`,
      clientOrderId: `cid-${parentId}-stop`,
      parentBrokerOrderId: parentId,
      assetId: `asset-${input.symbol}`,
      symbol: input.symbol,
      side: exitSide,
      orderType: BrokerOrderType.StopLimit,
      orderClass: OrderClass.OneCancelsOther,
      status: BrokerOrderStatus.Held,
      quantityAtoms: qty,
      stopPriceMicros: input.stopPriceMicros.toString(),
      limitPriceMicros: input.stopLimitMicros.toString(),
    }),
  ]
}

const makeBracketIntent = (input: {
  readonly symbol: string
  readonly shares: bigint
  readonly entryLimitMicros: bigint
  readonly stopPriceMicros: bigint
  readonly stopLimitMicros: bigint
  readonly profitLimitMicros: bigint
  readonly short?: boolean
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

const makeLimitContext = (overrides: Partial<ExecutionCapitalLimitContext> = {}): ExecutionCapitalLimitContext => ({
  closeOnly: false,
  maxBrokerStateAgeMs: 60_000,
  riskPolicySchemaVersion: v8Policy.schemaVersion,
  committedXenonTripleRisk: true,
  currentDailyTradedNotionalMicros: '0',
  maxDailyTradedNotionalMicros: v8Policy.maxDailyTradedNotionalMicros,
  dayStartEquityMicros: equity100k,
  peakEquityMicros: equity100k,
  maxDrawdownMicros: v8Policy.maxDrawdownMicros,
  maxNetExposureMicros: v8Policy.maxNetExposureMicros,
  sessionDrawdown: {
    highWaterEquityMicros: equity100k,
    maxDrawdownBpsFloor: 0,
    priorDenial: false,
  },
  ...overrides,
})

const priceSnapshot = (snapshot: ExecutionCapitalSnapshot, intent: Intent) =>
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
  readonly account?: Account
  readonly positions?: readonly BrokerPosition[]
  readonly openOrders?: readonly BrokerOrder[]
  readonly dayStartEquityMicros?: string
  readonly peakEquityMicros?: string
  readonly sessionDrawdown?: {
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

const makeEntryPortfolio = (input: {
  readonly equityMicros: string
  readonly dayStartEquityMicros: string
  readonly highWaterEquityMicros: string
  readonly maxDrawdownBpsFloor: number
  readonly priorDenial?: boolean
  readonly positions?: readonly {
    readonly symbol: string
    readonly shares: bigint
    readonly markMicros: bigint
    readonly stopPriceMicros: bigint
    readonly stopLimitMicros: bigint
    readonly profitLimitMicros: bigint
  }[]
}) => {
  const basePortfolio = xenonOpeningPortfolioAt(activeAt)
  const positions = (input.positions ?? []).map((p) => ({
    schemaVersion: 'bayn.position.v2' as const,
    accountId: basePortfolio.brokerState.account.accountId,
    symbol: p.symbol,
    quantityAtoms: (p.shares * quantityScale).toString(),
    averageEntryPriceMicros: p.markMicros.toString(),
    costBasisMicros: (p.shares * p.markMicros).toString(),
    marketPriceMicros: p.markMicros.toString(),
    marketValueMicros: (p.shares * p.markMicros).toString(),
    unrealizedPnlMicros: '0',
    observedAt: activeAt,
  }))
  const orders = (input.positions ?? []).flatMap((p) => {
    const short = p.shares < 0n
    const absShares = short ? -p.shares : p.shares
    const qty = (absShares * quantityScale).toString()
    const exitSide = short ? OrderSide.Buy : OrderSide.Sell
    const parentId = `oco-${p.symbol}`
    const intentId = 'd'.repeat(64)
    return [
      {
        schemaVersion: 'bayn.order.v3' as const,
        accountId: basePortfolio.brokerState.account.accountId,
        brokerOrderId: parentId,
        clientOrderId: `cid-${parentId}-tp`,
        intentId,
        symbol: p.symbol,
        side: exitSide,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: qty,
        filledQuantityAtoms: '0',
        limitPriceMicros: p.profitLimitMicros.toString(),
        status: OrderStatus.New,
        observedAt: activeAt,
      },
      {
        schemaVersion: 'bayn.order.v3' as const,
        accountId: basePortfolio.brokerState.account.accountId,
        brokerOrderId: `${parentId}-stop`,
        parentBrokerOrderId: parentId,
        clientOrderId: `cid-${parentId}-stop`,
        intentId,
        symbol: p.symbol,
        side: exitSide,
        orderType: OrderType.StopLimit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: qty,
        filledQuantityAtoms: '0',
        stopPriceMicros: p.stopPriceMicros.toString(),
        limitPriceMicros: p.stopLimitMicros.toString(),
        status: OrderStatus.Pending,
        observedAt: activeAt,
      },
    ]
  })
  const ambiguousOrders = orders.filter(
    (order) => order.status === OrderStatus.Pending || order.status === OrderStatus.PartiallyFilled,
  )
  const protectionActivity = Object.fromEntries(ambiguousOrders.map((order) => [order.brokerOrderId, 'HELD' as const]))
  const brokerStateBase = {
    ...basePortfolio.brokerState,
    account: {
      ...basePortfolio.brokerState.account,
      equityMicros: input.equityMicros,
      cashMicros: input.equityMicros,
      buyingPowerMicros: '400000000000',
      observedAt: activeAt,
    },
    positions,
    positionsObservedAt: activeAt,
    orders,
    ordersObservedAt: activeAt,
  }
  const hash = Result.getOrThrow(reconciledStateHash(brokerStateBase))
  return Result.getOrThrow(
    decodeJevPortfolio({
      ...basePortfolio,
      ...(positions.length === 0 ? {} : { concurrentDisjointPositions: true as const }),
      ...(ambiguousOrders.length === 0 ? {} : { protectionActivity }),
      entryRiskBudget: {
        dayStartEquityMicros: input.dayStartEquityMicros,
        lastEquityMicros: input.dayStartEquityMicros,
        peakEquityMicros: input.highWaterEquityMicros,
        maxDailyLossMicros: v8PaperLimits.maxDailyLossMicros.toString(),
        maxDrawdownMicros: v8PaperLimits.maxDrawdownMicros.toString(),
        sessionDrawdown: {
          highWaterEquityMicros: input.highWaterEquityMicros,
          maxDrawdownBpsFloor: input.maxDrawdownBpsFloor,
          priorDenial: input.priorDenial ?? false,
        },
      },
      brokerState: {
        ...brokerStateBase,
        reconciliation: {
          ...brokerStateBase.reconciliation,
          expectedHash: hash,
          observedHash: hash,
          reconciledAt: activeAt,
        },
      },
    }),
  )
}

describe('dormant bayn.jev.protocol.v62 feature flag, risk envelope, entry collar, TTL, and exit pricing', () => {
  test('live v61 remains sole active serving protocol with 100% byte-identical identity and hashes', () => {
    const active = Result.getOrThrow(loadActiveStrategyProtocol())
    expect(active.schemaVersion).toBe('bayn.jev.protocol.v61')
    expect(activeJevProtocolDocument).toBe(candidateJevProtocolV61Document)
    expect(incumbentJevServingPolicy.policyHash).toBe(PINNED_V61_SERVING_POLICY_HASH)
    expect(candidateJevProtocolV61Identity).toEqual({
      schemaVersion: 'bayn.jev.protocol.v61',
      behaviorHash: PINNED_V61_BEHAVIOR_HASH,
      parameterHash: PINNED_V61_PARAMETER_HASH,
      equityPolicyHash: PINNED_V61_EQUITY_POLICY_HASH,
      protocolHash: PINNED_V61_PROTOCOL_HASH,
    })
    expect(v62RiskPolicyHash).toMatch(/^[0-9a-f]{64}$/)
  })

  test('isJevProtocolV62OrNewer cleanly gates v62+ without activating v61 or malformed ids', () => {
    expect(isJevProtocolV62OrNewer('bayn.jev.protocol.v62')).toBe(true)
    expect(isJevProtocolV62OrNewer({ schemaVersion: 'bayn.jev.protocol.v62' })).toBe(true)
    expect(isJevProtocolV62OrNewer('bayn.jev.protocol.v63')).toBe(true)
    expect(isJevProtocolV62OrNewer('bayn.jev.protocol.v100')).toBe(true)
    expect(isJevProtocolV62('bayn.jev.protocol.v62')).toBe(true)
    expect(isJevProtocolV62('bayn.jev.protocol.v63')).toBe(false)

    expect(isJevProtocolV62OrNewer('bayn.jev.protocol.v61')).toBe(false)
    expect(isJevProtocolV62OrNewer({ schemaVersion: 'bayn.jev.protocol.v61' })).toBe(false)
    expect(isJevProtocolV62OrNewer('bayn.jev.protocol.v60')).toBe(false)
    expect(isJevProtocolV62OrNewer('bayn.jev.protocol.v59')).toBe(false)
    expect(isJevProtocolV62OrNewer('bayn.jev.protocol.v62-beta')).toBe(false)
    expect(isJevProtocolV62OrNewer('unknown')).toBe(false)
    expect(isJevProtocolV62OrNewer('')).toBe(false)

    expect(isJevProtocolV61OrNewer('bayn.jev.protocol.v60')).toBe(false)
    expect(isJevProtocolV61OrNewer('bayn.jev.protocol.v61')).toBe(true)
    expect(isJevProtocolV61OrNewer('bayn.jev.protocol.v62')).toBe(true)
    expect(isJevProtocolV61OrNewer('bayn.jev.protocol.v63')).toBe(true)
  })

  test('v62 decouples 1,125 bp open-stop budget from 400 bp starvation so two and four 210 bp legs coexist at $0 loss', () => {
    expect(v62PortfolioRiskPolicy.maxAggregateOpenRiskBps).toBe(1_125)
    expect(v62PortfolioRiskPolicy.riskBudgetBps).toBe(210)
    expect(v62OpeningEquityDailyLossLimitMicros).toBe(v8PaperLimits.maxDailyLossMicros)
    expect(v62OpeningEquityDailyLossLimitMicros).toBe(12_000_000_000n)

    const tripleFlags = {
      schemaVersion: entryFeatureFlagsVersion,
      xenonTripleRisk: true,
      xenonObservedRanking: false,
    } as const

    // 1) entryCapacity at $0 session loss: v62 unlocks full 1,125 bp ($11,250) vs v61 clamped to 400 bp ($3,999.999999).
    const flatPortfolio = makeEntryPortfolio({
      equityMicros: equity100k,
      dayStartEquityMicros: equity100k,
      highWaterEquityMicros: equity100k,
      maxDrawdownBpsFloor: 0,
    })
    const capV61 = entryCapacity(
      { protocol: candidateJevProtocolV61Document, portfolio: flatPortfolio },
      { featureFlags: tripleFlags },
    )!
    const capV62 = entryCapacity(
      { protocol: dormantV62Protocol as unknown as typeof candidateJevProtocolV61Document, portfolio: flatPortfolio },
      { featureFlags: tripleFlags },
    )!
    expect(capV61.remainingOpenRiskMicros).toBe(3_999_999_999n)
    expect(capV62.remainingOpenRiskMicros).toBe(11_250_000_000n)
    expect(capV62.sessionRiskBudgetMicros).toBe(11_250_000_000n)

    // 2) Two and four 210 bp LONG legs (~$2,050 each = $4,100 for 2 legs, $8,200 for 4 legs) fit cleanly under v62
    //    inside 1,125 bp ($11,250), whereas v61 rejects the 2nd 210 bp leg at 400 bp ($3,999.999999)!
    const leg1Pos = makePosition('NVDA', 1_000n, 100_000_000n) // ~$2,000 stop loss (+ small fees)
    const leg1Oco = makeArmedOcoExit({
      symbol: 'NVDA',
      shares: 1_000n,
      stopPriceMicros: 98_100_000n,
      stopLimitMicros: 98_000_000n,
      profitLimitMicros: 115_000_000n,
    })
    const leg2Pos = makePosition('AMD', 1_000n, 100_000_000n)
    const leg2Oco = makeArmedOcoExit({
      symbol: 'AMD',
      shares: 1_000n,
      stopPriceMicros: 98_100_000n,
      stopLimitMicros: 98_000_000n,
      profitLimitMicros: 115_000_000n,
    })
    const leg3Pos = makePosition('MSFT', 1_000n, 100_000_000n)
    const leg3Oco = makeArmedOcoExit({
      symbol: 'MSFT',
      shares: 1_000n,
      stopPriceMicros: 98_100_000n,
      stopLimitMicros: 98_000_000n,
      profitLimitMicros: 115_000_000n,
    })
    const leg2Intent = makeBracketIntent({
      symbol: 'AMD',
      shares: 1_000n,
      entryLimitMicros: 100_000_000n,
      stopPriceMicros: 98_100_000n,
      stopLimitMicros: 98_000_000n,
      profitLimitMicros: 115_000_000n,
    })
    const leg4Intent = makeBracketIntent({
      symbol: 'AVGO',
      shares: 1_000n,
      entryLimitMicros: 100_000_000n,
      stopPriceMicros: 98_100_000n,
      stopLimitMicros: 98_000_000n,
      profitLimitMicros: 115_000_000n,
    })

    const snapWith1Leg: ExecutionCapitalSnapshot = {
      account: makeAccount({ buyingPowerMicros: '400000000000' }),
      positions: [leg1Pos],
      openOrders: leg1Oco,
    }
    const ctx = makeLimitContext()

    // 2nd 210bp leg: v61 blocks at 400bp session ceiling; v62 admits cleanly!
    const v61TwoLegs = validateExecutionCapitalLimits(
      v61Authority,
      v8Limits,
      leg2Intent,
      snapWith1Leg,
      (s) => priceSnapshot(s, leg2Intent),
      ctx,
    )
    expect(v61TwoLegs).toMatchObject({
      _tag: 'Failure',
      failure: { _tag: 'ProjectedEntryRiskExceeded', budget: 'session' },
    })
    const v62TwoLegs = validateExecutionCapitalLimits(
      v62Authority,
      v8Limits,
      leg2Intent,
      snapWith1Leg,
      (s) => priceSnapshot(s, leg2Intent),
      ctx,
    )
    expect(Result.isSuccess(v62TwoLegs)).toBe(true)

    // 4th 210bp leg (with 3 already held, total ~800bp < 1,125bp): v62 admits cleanly inside 1,125bp budget!
    // Use $65k per position to stay inside v8PaperLimits $278,717 gross/net cap while each leg carries ~200bp ($2,000) risk!
    const scaledPos = (sym: string) => makePosition(sym, 650n, 100_000_000n)
    const scaledOco = (sym: string) =>
      makeArmedOcoExit({
        symbol: sym,
        shares: 650n,
        stopPriceMicros: 97_000_000n,
        stopLimitMicros: 96_900_000n, // $3.10/sh * 650 = $2,015 (~202bp)
        profitLimitMicros: 115_000_000n,
      })
    const snapWith3Legs: ExecutionCapitalSnapshot = {
      account: makeAccount({ buyingPowerMicros: '400000000000' }),
      positions: [scaledPos('NVDA'), scaledPos('AMD'), scaledPos('MSFT')],
      openOrders: [...scaledOco('NVDA'), ...scaledOco('AMD'), ...scaledOco('MSFT')],
    }
    const leg4Scaled = makeBracketIntent({
      symbol: 'AVGO',
      shares: 650n,
      entryLimitMicros: 100_000_000n,
      stopPriceMicros: 97_000_000n,
      stopLimitMicros: 96_900_000n,
      profitLimitMicros: 115_000_000n,
    })
    const v62FourLegs = validateExecutionCapitalLimits(
      v62Authority,
      v8Limits,
      leg4Scaled,
      snapWith3Legs,
      (s) => priceSnapshot(s, leg4Scaled),
      ctx,
    )
    expect(Result.isSuccess(v62FourLegs)).toBe(true)

    // And pre-commit bracket-risk-sizing confirms full 4-leg 210bp basket is NOT clipped under v62!
    const recFlat = makeReconciliation({
      account: makeAccount(),
      dayStartEquityMicros: equity100k,
      peakEquityMicros: equity100k,
      sessionDrawdown: { highWaterEquityMicros: equity100k, maxDrawdownBpsFloor: 0, priorDenial: false },
    })
    const fourLegEntryDecision = {
      schemaVersion: 'bayn.jev-entry-target.v7',
      selectedSymbols: ['NVDA', 'AMD', 'MSFT', 'AVGO'],
      exitPolicy: {
        plans: Object.fromEntries(
          ['NVDA', 'AMD', 'MSFT', 'AVGO'].map((sym) => [
            sym,
            {
              kind: 'equity-bracket',
              levels: {
                source: { setup: 'XENON_V2D', tag: 'P2_MID_SEMI', targetBasis: 'PROTECTIVE_BRACKET' },
                maximumEntryPriceMicros: '100000000',
                stopPriceMicros: '97000000',
                stopLimitPriceMicros: '96900000',
                profitLimitPriceMicros: '115000000',
              },
            },
          ]),
        ),
      },
      evidence: { observation: { protocol: dormantV62Protocol } },
      featureFlags: tripleFlags,
    }
    expect(committedTripleRisk(fourLegEntryDecision as never)).toBe(true)
    const inspectedV62 = Result.getOrThrow(
      inspectBracketRiskBudget({
        equityMicros: 100_000_000_000n,
        protocolSchemaVersion: DORMANT_V62_SCHEMA_VERSION,
        riskPolicySchemaVersion: v8Policy.schemaVersion,
        maxDailyLossMicros: v8Policy.maxDailyLossMicros,
        maxDrawdownMicros: v8Policy.maxDrawdownMicros,
        reconciliation: recFlat,
        entryDecision: fourLegEntryDecision as never,
      }),
    )
    expect(inspectedV62.bindingAggregateBudget).toBe('open')
    expect(inspectedV62.bindingAggregateLimitMicros).toBe(11_250_000_000n)
    expect(inspectedV62.maxOrderRiskMicros).toBe(2_100_000_000n)

    const unclippedCapital = Result.getOrThrow(
      constrainAllocationCapitalByBracketRisk({
        allocationCapitalMicros: 260_000_000_000n, // $65k * 4 legs -> ~806bp total risk
        equityMicros: 100_000_000_000n,
        protocolSchemaVersion: DORMANT_V62_SCHEMA_VERSION,
        riskPolicySchemaVersion: v8Policy.schemaVersion,
        maxDailyLossMicros: v8Policy.maxDailyLossMicros,
        maxDrawdownMicros: v8Policy.maxDrawdownMicros,
        reconciliation: recFlat,
        entryDecision: fourLegEntryDecision as never,
        planningTargetWeights: { NVDA: 0.25, AMD: 0.25, MSFT: 0.25, AVGO: 0.25 },
        bidPriceMicros: { NVDA: '99990000', AMD: '99990000', MSFT: '99990000', AVGO: '99990000' },
        askPriceMicros: { NVDA: '100000000', AMD: '100000000', MSFT: '100000000', AVGO: '100000000' },
        maximumBuyQuantityAtoms: {
          NVDA: '1000000000000',
          AMD: '1000000000000',
          MSFT: '1000000000000',
          AVGO: '1000000000000',
        },
        maximumSellQuantityAtoms: { NVDA: '0', AMD: '0', MSFT: '0', AVGO: '0' },
        entryLimitSlippageBps: 0,
        precision: {
          quantityIncrementAtoms: quantityScale.toString(),
          priceIncrementMicros: '10000',
          minimumBuyNotionalMicros: '1000000',
        },
      }),
    )
    expect(unclippedCapital).toBe(260_000_000_000n)

    // Unused references sanity check
    expect(leg2Pos.symbol).toBe('AMD')
    expect(leg2Oco.length).toBe(2)
    expect(leg3Pos.symbol).toBe('MSFT')
    expect(leg3Oco.length).toBe(2)
    expect(leg4Intent.symbol).toBe('AVGO')
  })

  test('v62 opening-equity daily loss ignores +250bp -> 0bp unrealized HWM retracement + -150bp stop, but halts at $12,000 loss', () => {
    // Morning equity opens at $100,000, rises +250bp unrealized to $102,500 (HWM), retraces to $100,000,
    // then hits a -150bp stop -> equity = $98,500 (or $98,400 = 400bp below HWM!).
    const openingEquity = '100000000000' // $100,000
    const unrealizedHwm = '102500000000' // $102,500 (+250bp)
    const afterStopEquity = '98400000000' // $98,400 (-160bp from open, 400bp exact below HWM!)

    const dailyState = Result.getOrThrow(
      evaluateV62OpeningEquityDailyLossState({
        openingEquityMicros: openingEquity,
        currentEquityMicros: afterStopEquity,
        maxDailyLossMicros: v8PaperLimits.maxDailyLossMicros,
        priorDenial: false,
        symbol: 'NVDA',
      }),
    )
    expect(dailyState.halted).toBe(false)
    expect(dailyState.incurredDailyLossMicros).toBe(1_600_000_000n)
    expect(dailyState.observedLossBpsFloor).toBe(160)
    expect(dailyState.remainingDailyLossBudgetMicros).toBe(10_400_000_000n)

    // Compare live authority evaluation: v61 HALTS with SessionDrawdownHalted (400bp HWM breach);
    // v62 stays ACTIVE and admits a fresh 150bp entry!
    const snapshotAfterStop: ExecutionCapitalSnapshot = {
      account: makeAccount({ equityMicros: afterStopEquity, lastEquityMicros: openingEquity }),
      positions: [],
      openOrders: [],
    }
    const freshEntry = makeBracketIntent({
      symbol: 'AAPL',
      shares: 750n,
      entryLimitMicros: 100_000_000n,
      stopPriceMicros: 98_100_000n,
      stopLimitMicros: 98_000_000n,
      profitLimitMicros: 112_000_000n,
    })
    const retracedCtx = makeLimitContext({
      dayStartEquityMicros: openingEquity,
      peakEquityMicros: unrealizedHwm,
      sessionDrawdown: {
        highWaterEquityMicros: unrealizedHwm,
        maxDrawdownBpsFloor: 400,
        priorDenial: false,
      },
    })

    const v61Halted = validateExecutionCapitalLimits(
      v61Authority,
      v8Limits,
      freshEntry,
      snapshotAfterStop,
      (s) => priceSnapshot(s, freshEntry),
      retracedCtx,
    )
    expect(v61Halted).toMatchObject({
      _tag: 'Failure',
      failure: { _tag: 'SessionDrawdownHalted', limitBps: 400, observedBpsFloor: 400 },
    })

    const v62Allowed = validateExecutionCapitalLimits(
      v62Authority,
      v8Limits,
      freshEntry,
      snapshotAfterStop,
      (s) => priceSnapshot(s, freshEntry),
      retracedCtx,
    )
    expect(Result.isSuccess(v62Allowed)).toBe(true)

    // entryCapacity also stays open under v62 while returning null under v61!
    const retracedPortfolio = makeEntryPortfolio({
      equityMicros: afterStopEquity,
      dayStartEquityMicros: openingEquity,
      highWaterEquityMicros: unrealizedHwm,
      maxDrawdownBpsFloor: 400,
    })
    const tripleFlags = {
      schemaVersion: entryFeatureFlagsVersion,
      xenonTripleRisk: true,
      xenonObservedRanking: false,
    } as const
    expect(
      entryCapacity(
        { protocol: candidateJevProtocolV61Document, portfolio: retracedPortfolio },
        { featureFlags: tripleFlags },
      ),
    ).toBeNull()
    const v62Cap = entryCapacity(
      {
        protocol: dormantV62Protocol as unknown as typeof candidateJevProtocolV61Document,
        portfolio: retracedPortfolio,
      },
      { featureFlags: tripleFlags },
    )
    expect(v62Cap).not.toBeNull()
    expect(v62Cap!.remainingOpenRiskMicros).toBe(10_400_000_000n)

    // When actual opening-equity loss hits $12,000 (equity = $88,000), v62 MUST halt!
    const breachEquity = '88000000000'
    const v62Breached = validateExecutionCapitalLimits(
      v62Authority,
      v8Limits,
      freshEntry,
      {
        account: makeAccount({ equityMicros: breachEquity, lastEquityMicros: openingEquity }),
        positions: [],
        openOrders: [],
      },
      (s) => priceSnapshot(s, freshEntry),
      makeLimitContext({
        dayStartEquityMicros: openingEquity,
        peakEquityMicros: openingEquity,
        sessionDrawdown: {
          highWaterEquityMicros: openingEquity,
          maxDrawdownBpsFloor: 1_200,
          priorDenial: false,
        },
      }),
    )
    expect(v62Breached).toMatchObject({
      _tag: 'Failure',
      failure: {
        _tag: 'DailyLossLimitExceeded',
        limitMicros: '12000000000',
        observedMicros: '12000000000',
      },
    })
  })

  test('F1 and F3 opposing hedged legs net stop risk under v62 while same-direction legs remain additive and v61 stays gross', () => {
    expect(isV62HedgeNettingEligibleTag('F1_DIR_SEMI')).toBe(true)
    expect(isV62HedgeNettingEligibleTag('F1_MEGA_HEDGE')).toBe(true)
    expect(isV62HedgeNettingEligibleTag('F3_W1A_L')).toBe(true)
    expect(isV62HedgeNettingEligibleTag('F3_W1A_S')).toBe(true)
    expect(isV62HedgeNettingEligibleTag('P2_MID_SEMI')).toBe(false)

    // Direct netting math: F3 opposing pair ($2,100 L + $2,100 S) -> netted $2,100 vs gross $4,200.
    const f3Net = netV62SleeveStopRiskMicros([
      { side: 'LONG', riskMicros: 2_100_000_000n, tag: 'F3_W1A_L' },
      { side: 'SHORT', riskMicros: 2_100_000_000n, tag: 'F3_W1A_S' },
    ])
    expect(f3Net.grossRiskMicros).toBe(4_200_000_000n)
    expect(f3Net.nettedRiskMicros).toBe(2_100_000_000n)

    // F1 basket: 3 LONG directionals ($6,300) + 1 SHORT F1_MEGA_HEDGE ($2,100) -> netted $6,300 vs gross $8,400.
    const f1Net = netV62SleeveStopRiskMicros([
      { side: 'LONG', riskMicros: 2_100_000_000n, tag: 'F1_DIR_SEMI' },
      { side: 'LONG', riskMicros: 2_100_000_000n, tag: 'F1_DIR_SEMI' },
      { side: 'LONG', riskMicros: 2_100_000_000n, tag: 'F1_DIR_ETF' },
      { side: 'SHORT', riskMicros: 2_100_000_000n, tag: 'F1_MEGA_HEDGE' },
    ])
    expect(f1Net.grossRiskMicros).toBe(8_400_000_000n)
    expect(f1Net.nettedRiskMicros).toBe(6_300_000_000n)

    // Same-side P2_MID legs remain strictly additive.
    const p2SameSide = netV62SleeveStopRiskMicros([
      { side: 'LONG', riskMicros: 2_100_000_000n, tag: 'P2_MID_SEMI' },
      { side: 'LONG', riskMicros: 2_100_000_000n, tag: 'P2_MID_ETF' },
    ])
    expect(p2SameSide.nettedRiskMicros).toBe(4_200_000_000n)
    expect(netOpposingStopRiskMicros({ longRiskMicros: 3_000n, shortRiskMicros: 2_000n }).nettedRiskMicros).toBe(3_000n)

    // Held opposing LONG NVDA + SHORT MSFT positions: heldStopRisk & heldBracketRisk net under v62, gross under v61.
    const longPos = makePosition('NVDA', 500n, 100_000_000n) // ~$1,500 stop risk
    const longOco = makeArmedOcoExit({
      symbol: 'NVDA',
      shares: 500n,
      stopPriceMicros: 97_100_000n,
      stopLimitMicros: 97_000_000n,
      profitLimitMicros: 115_000_000n,
    })
    const shortPos = makePosition('MSFT', -500n, 100_000_000n) // ~$1,500 stop risk
    const shortOco = makeArmedOcoExit({
      symbol: 'MSFT',
      shares: 500n,
      short: true,
      stopPriceMicros: 102_900_000n,
      stopLimitMicros: 103_000_000n,
      profitLimitMicros: 85_000_000n,
    })
    const v61Held = Result.getOrThrow(
      heldBracketRisk([longPos, shortPos], [...longOco, ...shortOco], activeAt, 'bayn.jev.protocol.v61'),
    )
    const v62Breakdown = Result.getOrThrow(
      heldBracketRiskBreakdown([longPos, shortPos], [...longOco, ...shortOco], activeAt, DORMANT_V62_SCHEMA_VERSION),
    )
    expect(v61Held).toBe(v62Breakdown.grossRiskMicros)
    expect(v62Breakdown.effectiveRiskMicros).toBe(v62Breakdown.nettedRiskMicros)
    expect(v62Breakdown.effectiveRiskMicros).toBeLessThan(v61Held)
    expect(v62Breakdown.effectiveRiskMicros).toBe(
      v62Breakdown.longRiskMicros > v62Breakdown.shortRiskMicros
        ? v62Breakdown.longRiskMicros
        : v62Breakdown.shortRiskMicros,
    )

    // Also verify heldStopRisk directly with protocolSchemaVersion override.
    const contractOrders = [...longOco, ...shortOco].map((o) => ({
      brokerOrderId: o.brokerOrderId,
      ...(o.parentBrokerOrderId === undefined ? {} : { parentBrokerOrderId: o.parentBrokerOrderId }),
      symbol: o.symbol,
      side: o.side === BrokerOrderSide.Buy ? OrderSide.Buy : OrderSide.Sell,
      orderType: o.orderType === BrokerOrderType.StopLimit ? OrderType.StopLimit : OrderType.Limit,
      ...(o.quantityAtoms === undefined ? {} : { quantityAtoms: o.quantityAtoms }),
      filledQuantityAtoms: o.filledQuantityAtoms,
      ...(o.stopPriceMicros === undefined ? {} : { stopPriceMicros: o.stopPriceMicros }),
      ...(o.limitPriceMicros === undefined ? {} : { limitPriceMicros: o.limitPriceMicros }),
      group: o.parentBrokerOrderId ?? o.brokerOrderId,
      activity: o.status === BrokerOrderStatus.Held ? ('HELD' as const) : ('WORKING' as const),
    }))
    const directV62 = Result.getOrThrow(
      heldStopRisk([longPos, shortPos], contractOrders, {
        protocol: candidateJevProtocolV61Document,
        protocolSchemaVersion: DORMANT_V62_SCHEMA_VERSION,
        feeAt: activeAt,
      }),
    )
    expect(directV62).toBe(v62Breakdown.nettedRiskMicros)
    expect(
      Result.getOrThrow(
        heldStopRiskBreakdown([longPos, shortPos], contractOrders, {
          protocol: candidateJevProtocolV61Document,
          feeAt: activeAt,
        }),
      ).effectiveRiskMicros,
    ).toBe(v62Breakdown.grossRiskMicros)

    // Tight aggregate open-stop budget ($2,200) with $1,500 LONG held:
    // - Adding an opposing SHORT F1 hedge ($1,500) FAILS under v61 ($3,000 > $2,200)
    // - Adding the same opposing SHORT F1 hedge SUCCEEDS under v62 (max($1,500, $1,500) = $1,500 <= $2,200)!
    const shortHedgeIntent = makeBracketIntent({
      symbol: 'MSFT',
      shares: 500n,
      short: true,
      entryLimitMicros: 100_000_000n,
      stopPriceMicros: 102_900_000n,
      stopLimitMicros: 103_000_000n,
      profitLimitMicros: 85_000_000n,
    })
    const tightBudgets = jevBracketRiskBudgets({
      equityMicros: 100_000_000_000n,
      maxAggregateOpenRiskBps: 220, // $2,200 aggregate cap
      maxDailyLossMicros: 12_000_000_000n,
      dailyAnchorEquityMicros: 100_000_000_000n,
      maxDrawdownMicros: 16_867_370_000n,
      peakEquityMicros: 100_000_000_000n,
    })
    const snapLongOnly: ExecutionCapitalSnapshot = {
      account: makeAccount(),
      positions: [longPos],
      openOrders: longOco,
    }
    expect(
      validateBracketRisk(
        snapLongOnly,
        shortHedgeIntent,
        shortHedgeIntent.protection as Extract<NativeProtection, { _tag: 'EquityShortBracket' }>,
        tightBudgets,
        {
          maxOrderRiskMicros: 2_100_000_000n,
          openingFundingMicros: 0n,
          referencePriceMicros: 100_000_000n,
          protocol: 'bayn.jev.protocol.v61',
        },
      ),
    ).toMatchObject({ _tag: 'Failure', failure: { _tag: 'ProjectedEntryRiskExceeded', budget: 'open' } })
    expect(
      Result.isSuccess(
        validateBracketRisk(
          snapLongOnly,
          shortHedgeIntent,
          shortHedgeIntent.protection as Extract<NativeProtection, { _tag: 'EquityShortBracket' }>,
          tightBudgets,
          {
            maxOrderRiskMicros: 2_100_000_000n,
            openingFundingMicros: 0n,
            referencePriceMicros: 100_000_000n,
            protocol: DORMANT_V62_SCHEMA_VERSION,
          },
        ),
      ),
    ).toBe(true)

    // Pre-commit F3 pair sizing: $2,100 LONG + $2,100 SHORT fits inside a $2,500 remaining daily budget under v62!
    const recTightDaily = makeReconciliation({
      account: makeAccount({ equityMicros: '90500000000', lastEquityMicros: equity100k }), // -$9,500 loss -> $2,500 daily left
      dayStartEquityMicros: equity100k,
      peakEquityMicros: equity100k,
      sessionDrawdown: { highWaterEquityMicros: equity100k, maxDrawdownBpsFloor: 950, priorDenial: false },
    })
    const f3Decision = {
      schemaVersion: 'bayn.jev-entry-target.v7',
      selectedSymbols: ['NVDA', 'AMD'],
      exitPolicy: {
        plans: {
          NVDA: {
            schemaVersion: 'bayn.jev-funded-exit-plan.v1',
            levels: {
              source: { setup: 'XENON_V2D', tag: 'F3_W1A_L', targetBasis: 'PROTECTIVE_BRACKET' },
              maximumEntryPriceMicros: '100000000',
              stopPriceMicros: '97100000',
              stopLimitPriceMicros: '97000000',
              profitLimitPriceMicros: '115000000',
            },
          },
          AMD: {
            schemaVersion: 'bayn.jev-short-funded-exit-plan.v1',
            levels: {
              source: { setup: 'XENON_V2D', tag: 'F3_W1A_S', targetBasis: 'PROTECTIVE_BRACKET' },
              minimumEntryPriceMicros: '100000000',
              stopPriceMicros: '102900000',
              stopLimitPriceMicros: '103000000',
              profitLimitPriceMicros: '85000000',
            },
          },
        },
      },
      evidence: { observation: { protocol: dormantV62Protocol } },
      featureFlags: { schemaVersion: entryFeatureFlagsVersion, xenonTripleRisk: true, xenonObservedRanking: false },
    }
    // Each leg $60k (600 sh @ $100) has ~$1,800 stop risk (< $1,900 210bp order cap on $90.5k equity).
    // Gross = $3,600 > $2,500 remaining daily budget, but netted max($1,800, $1,800) = $1,800 <= $2,500 -> unclipped!
    const f3Sized = Result.getOrThrow(
      constrainAllocationCapitalByBracketRisk({
        allocationCapitalMicros: 120_000_000_000n,
        equityMicros: 90_500_000_000n,
        protocolSchemaVersion: DORMANT_V62_SCHEMA_VERSION,
        riskPolicySchemaVersion: v8Policy.schemaVersion,
        maxDailyLossMicros: v8Policy.maxDailyLossMicros,
        maxDrawdownMicros: v8Policy.maxDrawdownMicros,
        reconciliation: recTightDaily,
        entryDecision: f3Decision as never,
        planningTargetWeights: { NVDA: 0.5, AMD: -0.5 },
        bidPriceMicros: { NVDA: '99990000', AMD: '100000000' },
        askPriceMicros: { NVDA: '100000000', AMD: '100010000' },
        maximumBuyQuantityAtoms: { NVDA: '1000000000000', AMD: '0' },
        maximumSellQuantityAtoms: { NVDA: '0', AMD: '1000000000000' },
        entryLimitSlippageBps: 0,
        precision: {
          quantityIncrementAtoms: quantityScale.toString(),
          priceIncrementMicros: '10000',
          minimumBuyNotionalMicros: '1000000',
        },
      }),
    )
    expect(f3Sized).toBe(120_000_000_000n)

    // entryCapacity directional headroom: when LONG side holds risk, opposing SHORT hedge still gets full directional room!
    const longHeldPortfolio = makeEntryPortfolio({
      equityMicros: equity100k,
      dayStartEquityMicros: equity100k,
      highWaterEquityMicros: equity100k,
      maxDrawdownBpsFloor: 0,
      positions: [
        {
          symbol: 'NVDA',
          shares: 1_000n,
          markMicros: 100_000_000n,
          stopPriceMicros: 90_100_000n,
          stopLimitMicros: 90_000_000n, // $10,000 long stop risk (only $1,250 left for LONG)
          profitLimitMicros: 120_000_000n,
        },
      ],
    })
    const capWithLongHeld = entryCapacity(
      {
        protocol: dormantV62Protocol as unknown as typeof candidateJevProtocolV61Document,
        portfolio: longHeldPortfolio,
      },
      {
        featureFlags: {
          xenonTripleRisk: true,
          xenonObservedRanking: false,
        },
      },
    )!
    const additionalLongShares = capWithLongHeld.availableSharesFor('LONG', 100_000_000n, 98_000_000n)
    const opposingShortShares = capWithLongHeld.availableSharesFor('SHORT', 100_000_000n, 102_000_000n)
    // Only ~$1,245 remains on LONG side (~622 sh), while opposing SHORT hedge gets full 210bp order budget ($2,100 -> 1,050 sh)!
    expect(additionalLongShares).toBeLessThan(650n)
    expect(opposingShortShares).toBe(1_050n)

    // Verify evaluateEntryRiskBudget exposes directional breakdown under v62 without altering v61 shape.
    const evalV61 = Result.getOrThrow(
      evaluateEntryRiskBudget({
        positions: [longPos],
        openOrders: longOco,
        v60FeeAt: activeAt,
        protocol: 'bayn.jev.protocol.v61',
        budgets: tightBudgets,
      }),
    )
    expect(evalV61.heldLongRiskMicros).toBeUndefined()
    const evalV62 = Result.getOrThrow(
      evaluateEntryRiskBudget({
        positions: [longPos],
        openOrders: longOco,
        v60FeeAt: activeAt,
        protocol: DORMANT_V62_SCHEMA_VERSION,
        budgets: tightBudgets,
      }),
    )
    expect(evalV62.heldLongRiskMicros).toBeGreaterThan(1_500_000_000n)
    expect(evalV62.heldShortRiskMicros).toBe(0n)
  })

  test('planning.ts adds 0 extra slippage when allTradeAnchored===true and bounded 2-5 bp on non-anchored v62 entries', () => {
    const makeEntryTarget = (protocol: {
      readonly schemaVersion: string
      readonly maximumEntryLimitSlippageBps: number
    }) =>
      ({
        schemaVersion: 'bayn.jev-entry-target.v7',
        selectedSymbols: ['MSFT'],
        evidence: {
          observation: {
            protocol: { ...candidateJevProtocolV61Document, ...protocol },
          },
        },
      }) as never

    // 1) v62 with allTradeAnchored === true -> ALWAYS 0 extra slippage (never double-slipped!).
    expect(
      resolveExecutionEntryLimitSlippageBps({
        documentMode: 'PAPER' as never,
        maxAdverseSlippageBps: 25,
        entryDecision: makeEntryTarget({ schemaVersion: DORMANT_V62_SCHEMA_VERSION, maximumEntryLimitSlippageBps: 10 }),
        tradeAnchoredDecisions: { MSFT: { admitted: true, entryLimitPriceMicros: '100100000' } as never },
        bidPriceMicros: { MSFT: '99980000' },
        askPriceMicros: { MSFT: '100020000' },
      }),
    ).toBe(0)

    // 2) v62 with !allTradeAnchored -> bounded 2-5 bp adaptive collar scaled by spread.
    expect(
      resolveExecutionEntryLimitSlippageBps({
        documentMode: 'PAPER' as never,
        maxAdverseSlippageBps: 25,
        entryDecision: makeEntryTarget({ schemaVersion: DORMANT_V62_SCHEMA_VERSION, maximumEntryLimitSlippageBps: 10 }),
        bidPriceMicros: { MSFT: '99995000' },
        askPriceMicros: { MSFT: '100005000' }, // 1 bp spread -> floor 2 bp
      }),
    ).toBe(2)

    expect(
      resolveExecutionEntryLimitSlippageBps({
        documentMode: 'PAPER' as never,
        maxAdverseSlippageBps: 25,
        entryDecision: makeEntryTarget({ schemaVersion: DORMANT_V62_SCHEMA_VERSION, maximumEntryLimitSlippageBps: 10 }),
        bidPriceMicros: { MSFT: '99985000' },
        askPriceMicros: { MSFT: '100015000' }, // 3 bp spread -> 3 bp
      }),
    ).toBe(3)

    expect(
      resolveExecutionEntryLimitSlippageBps({
        documentMode: 'PAPER' as never,
        maxAdverseSlippageBps: 25,
        entryDecision: makeEntryTarget({ schemaVersion: DORMANT_V62_SCHEMA_VERSION, maximumEntryLimitSlippageBps: 10 }),
        bidPriceMicros: { MSFT: '99960000' },
        askPriceMicros: { MSFT: '100040000' }, // 8 bp spread -> capped at 5 bp
      }),
    ).toBe(5)

    // 3) Never exceeds protocol maximumEntryLimitSlippageBps or policy maxAdverseSlippageBps.
    expect(
      resolveExecutionEntryLimitSlippageBps({
        documentMode: 'PAPER' as never,
        maxAdverseSlippageBps: 25,
        entryDecision: makeEntryTarget({ schemaVersion: DORMANT_V62_SCHEMA_VERSION, maximumEntryLimitSlippageBps: 3 }),
        bidPriceMicros: { MSFT: '99960000' },
        askPriceMicros: { MSFT: '100040000' },
      }),
    ).toBe(3)
    expect(
      computeV62AdaptiveEntryCollarBps({
        allTradeAnchored: false,
        maximumEntryLimitSlippageBps: 4,
        maxAdverseSlippageBps: 25,
        displayedSpreadBps: 10,
      }),
    ).toBe(4)

    // 4) trade-anchored-entry helper computes exact quantized limit micros for non-anchored LONG & SHORT.
    const longNonAnchored = computeV62NonAnchoredEntryLimitMicros({
      symbol: 'MSFT',
      side: TradeAnchoredEntrySide.Long,
      bidPriceMicros: 99_985_000n,
      askPriceMicros: 100_015_000n, // 3 bp spread
      allTradeAnchored: false,
      maximumEntryLimitSlippageBps: 10,
      maxAdverseSlippageBps: 25,
    })
    expect(longNonAnchored.collarBps).toBe(3)
    expect(longNonAnchored.limitPriceMicros).toBe(100_040_000n)

    const longTradeAnchored = computeV62NonAnchoredEntryLimitMicros({
      symbol: 'MSFT',
      side: TradeAnchoredEntrySide.Long,
      bidPriceMicros: 99_985_000n,
      askPriceMicros: 100_015_000n,
      allTradeAnchored: true,
      maximumEntryLimitSlippageBps: 10,
      maxAdverseSlippageBps: 25,
    })
    expect(longTradeAnchored.collarBps).toBe(0)

    // 5) v61 non-anchored entry remains 0 bp (100% unchanged!).
    expect(
      resolveExecutionEntryLimitSlippageBps({
        documentMode: 'PAPER' as never,
        maxAdverseSlippageBps: 25,
        entryDecision: makeEntryTarget({ schemaVersion: 'bayn.jev.protocol.v61', maximumEntryLimitSlippageBps: 10 }),
        bidPriceMicros: { MSFT: '99985000' },
        askPriceMicros: { MSFT: '100015000' },
      }),
    ).toBe(0)
  })

  test('v62 decouples 10s pre-submit approval TTL from 15-20s broker resting TTL and waits 3-5s on 1-share partial fills', async () => {
    expect(v62ExecutionTimingPolicy.preSubmitQuoteApprovalTtlMs).toBe(10_000)
    expect(v62ExecutionTimingPolicy.minBrokerRestingTtlMs).toBe(15_000)
    expect(v62ExecutionTimingPolicy.defaultBrokerRestingTtlMs).toBe(18_000)
    expect(v62ExecutionTimingPolicy.maxBrokerRestingTtlMs).toBe(20_000)
    expect(v62ExecutionTimingPolicy.minPartialFillGraceMs).toBe(3_000)
    expect(v62ExecutionTimingPolicy.defaultPartialFillGraceMs).toBe(4_000)
    expect(v62ExecutionTimingPolicy.maxPartialFillGraceMs).toBe(5_000)

    // 1) risk/exposure.ts: pre-submit approval TTL capped at 10s under v62, decoupled from 15-20s broker resting TTL.
    const t0Ms = Date.parse('2026-12-30T14:32:00.000Z')
    const t0 = utcInstantFromEpochMillis(t0Ms)
    const fakeFacts = {
      evaluatedAt: t0Ms,
      intentCreatedAt: t0Ms,
      submissionCutoffAt: t0Ms + 300_000,
      policy: { decisionTtlMs: 300_000, maxIntentAgeMs: 300_000 },
      state: { evaluatedAt: t0, closeOnly: false },
    } as unknown as RiskFacts
    const fakeMetrics = {
      brokerFreshUntil: t0Ms + 300_000,
      marketFreshUntil: t0Ms + 300_000,
    } as unknown as DerivedRiskMetrics

    const v61ApprovalExpiry = deriveRiskExpiry(fakeFacts, fakeMetrics, RiskOutcome.Approved, {
      protocolSchemaVersion: 'bayn.jev.protocol.v61',
    })
    const v62ApprovalExpiry = deriveRiskExpiry(fakeFacts, fakeMetrics, RiskOutcome.Approved, {
      protocolSchemaVersion: DORMANT_V62_SCHEMA_VERSION,
    })
    expect(Date.parse(v61ApprovalExpiry) - t0Ms).toBe(300_000)
    expect(Date.parse(v62ApprovalExpiry) - t0Ms).toBe(10_000)

    const acceptedAt = utcInstantFromEpochMillis(t0Ms + 4_000)
    const v62RestingExpiry = deriveV62BrokerRestingExpiry({
      acceptedAt,
      submissionCutoffAt: utcInstantFromEpochMillis(t0Ms + 300_000),
    })
    expect(Date.parse(v62RestingExpiry) - Date.parse(acceptedAt)).toBe(18_000)
    expect(Date.parse(v62RestingExpiry)).toBeGreaterThan(Date.parse(v62ApprovalExpiry))
    expect(
      computeV62BrokerRestingExpiresAt({
        acceptedAt,
        submissionCutoffAt: utcInstantFromEpochMillis(t0Ms + 300_000),
        restingTtlMs: 12_000, // clamped up to min 15s
      }),
    ).toBe(utcInstantFromEpochMillis(Date.parse(acceptedAt) + 15_000))
    expect(
      computeV62BrokerRestingExpiresAt({
        acceptedAt,
        submissionCutoffAt: utcInstantFromEpochMillis(t0Ms + 300_000),
        restingTtlMs: 25_000, // clamped down to max 20s
      }),
    ).toBe(utcInstantFromEpochMillis(Date.parse(acceptedAt) + 20_000))
    expect(
      computeV62PreSubmitApprovalExpiresAt({
        evaluatedAt: t0,
        submissionCutoffAt: utcInstantFromEpochMillis(t0Ms + 300_000),
      }),
    ).toBe(utcInstantFromEpochMillis(t0Ms + 10_000))

    // 2) Full prepareMutationIntent integration test: 1-share partial fill waits 4s under v62, cancels immediately under v61,
    //    and 0-fill resting order survives past 10s approval TTL until 18s resting TTL under v62!
    const baseFixture = await executionLifecycleFixture()
    const baseDoc = baseFixture.document
    const createdMs = Date.parse(baseDoc.createdAt)
    const decisionExpiresAt = utcInstantFromEpochMillis(createdMs + 10_000) // 10s pre-submit approval TTL
    const acceptedAtIso = utcInstantFromEpochMillis(createdMs + 3_000) // Accepted at T+3s

    const makeVersionedDoc = (schemaVersion: string): ExecutionDecisionDocument => {
      const strategyDecision =
        baseDoc.strategyDecision?.schemaVersion === 'bayn.jev-entry-target.v7'
          ? {
              ...baseDoc.strategyDecision,
              evidence: {
                ...baseDoc.strategyDecision.evidence,
                observation: {
                  ...baseDoc.strategyDecision.evidence.observation,
                  protocol: {
                    ...baseDoc.strategyDecision.evidence.observation.protocol,
                    schemaVersion,
                  },
                  manifest: {
                    ...baseDoc.strategyDecision.evidence.observation.manifest,
                    rangeEndAt: utcInstantFromEpochMillis(createdMs),
                  },
                },
              },
            }
          : baseDoc.strategyDecision
      return {
        ...baseDoc,
        ...(strategyDecision === undefined
          ? {}
          : { strategyDecision: strategyDecision as NonNullable<ExecutionDecisionDocument['strategyDecision']> }),
        deltaRisk: baseDoc.deltaRisk.map((binding) => ({
          ...binding,
          evaluation: {
            ...binding.evaluation,
            decision: {
              ...binding.evaluation.decision,
              expiresAt: decisionExpiresAt,
            },
          },
        })),
      }
    }

    const v61Doc = makeVersionedDoc('bayn.jev.protocol.v61')
    const v62Doc = makeVersionedDoc(DORMANT_V62_SCHEMA_VERSION)
    const cutoff = baseFixture.boundCycle.window.submissionCutoffAt

    // Pre-submit TTL is 10s for both, while resting TTL is decoupled to acceptedAt + 18s (T+21s) for v62!
    expect(effectiveEntryOrderExpiresAt(v62Doc, cutoff, decisionExpiresAt)).toBe(decisionExpiresAt)
    expect(effectiveRestingEntryOrderExpiresAt(v62Doc, cutoff, decisionExpiresAt, acceptedAtIso)).toBe(
      utcInstantFromEpochMillis(Date.parse(acceptedAtIso) + 18_000),
    )
    expect(effectiveRestingEntryOrderExpiresAt(v61Doc, cutoff, decisionExpiresAt, acceptedAtIso)).toBe(
      decisionExpiresAt,
    )

    const runPendingStep = (input: {
      readonly doc: ExecutionDecisionDocument
      readonly evaluatedAt: string
      readonly filledShares: bigint
      readonly firstFillAt?: string
    }) => {
      const intent = baseFixture.intent
      const submitEvent = acceptedSubmit(intent, 'broker-ord-v62', acceptedAtIso)
      const baseRec = reconciliationResultAt(input.evaluatedAt)
      const brokerOrderId = submitEvent.brokerOrderId!
      const openOrder = {
        schemaVersion: 'bayn.order.v3' as const,
        accountId: intent.accountId,
        brokerOrderId,
        clientOrderId: intent.clientOrderId,
        intentId: intent.intentId,
        symbol: intent.symbol,
        side: intent.side,
        orderType: intent.orderType,
        timeInForce: intent.timeInForce,
        quantityAtoms: intent.quantityAtoms,
        filledQuantityAtoms: (input.filledShares * quantityScale).toString(),
        limitPriceMicros: intent.limitPriceMicros,
        status: input.filledShares > 0n ? OrderStatus.PartiallyFilled : OrderStatus.New,
        observedAt: input.evaluatedAt,
      }
      const reconciliation: ReconciliationPassResult = {
        ...baseRec,
        brokerState: {
          ...baseRec.brokerState,
          orders: [openOrder],
        },
        ...(input.firstFillAt === undefined
          ? {}
          : {
              sessionFills: [
                {
                  schemaVersion: 'bayn.fill.v2' as const,
                  fillId: 'fill-partial-1',
                  accountId: intent.accountId,
                  brokerOrderId,
                  clientOrderId: intent.clientOrderId,
                  intentId: intent.intentId,
                  symbol: intent.symbol,
                  side: intent.side,
                  quantityAtoms: (input.filledShares * quantityScale).toString(),
                  priceAtoms: (BigInt(intent.limitPriceMicros) * 1000n).toString(),
                  feeMicros: '0',
                  occurredAt: input.firstFillAt,
                },
              ],
            }),
      }
      const stored = storedIntent(intent, IntentState.Acknowledged, acceptedAtIso)
      return Effect.runPromise(
        prepareMutationIntent(
          {
            accountId: intent.accountId,
            authorityGenerationHash: input.doc.bindings.authorityGenerationHash,
          },
          baseFixture.preparation,
          baseFixture.policy,
          baseFixture.boundCycle,
          input.doc,
          Effect.succeed(reconciliation),
          true,
          false,
          {
            now: Effect.succeed(input.evaluatedAt),
            readFacts: () =>
              Effect.succeed({
                snapshot: {
                  contentHash: input.doc.bindings.snapshotContentHash,
                  finalizedAt: input.doc.bindings.snapshotFinalizedAt,
                },
                reconciliation,
                authority: baseRec.riskContext.authority!,
                evaluatedAt: input.evaluatedAt,
              }),
            restrictAuthority: () => Effect.void,
          },
        ).pipe(
          Effect.provideService(
            IntentStore,
            intentStoreFixture({
              ...noProtection,
              commit: () => Effect.succeed({ record: stored, deduplicated: true }),
              read: (intentId) =>
                Effect.succeed(intentId === stored.intent.intentId ? Option.some(stored) : Option.none()),
            }),
          ),
          withFixtureMutationStore({
            latest: (intentId, operation) =>
              Effect.succeed(
                intentId === intent.intentId && operation === MutationOperation.Submit ? submitEvent : undefined,
              ),
          }),
        ),
      )
    }

    // Scenario A: 1-share partial fill at T+5s ->
    //   At T+7s (2s after partial fill): v62 WAITS until T+9s (+4s grace); v61 CANCELS immediately!
    const fillAtT5 = utcInstantFromEpochMillis(createdMs + 5_000)
    const evalAtT7 = utcInstantFromEpochMillis(createdMs + 7_000)
    const evalAtT9 = utcInstantFromEpochMillis(createdMs + 9_000)

    const v61PartialAt2s = await runPendingStep({
      doc: v61Doc,
      evaluatedAt: evalAtT7,
      filledShares: 1n,
      firstFillAt: fillAtT5,
    })
    expect(v61PartialAt2s).toMatchObject({ _tag: 'Execute', action: 'CANCEL' })

    const v62PartialAt2s = await runPendingStep({
      doc: v62Doc,
      evaluatedAt: evalAtT7,
      filledShares: 1n,
      firstFillAt: fillAtT5,
    })
    expect(v62PartialAt2s).toMatchObject({
      _tag: 'Wait',
      waitReason: 'intent-nonterminal',
      entryExpiryDueAt: evalAtT9,
    })

    //   At T+9s (4s after partial fill): v62 now cancels residual shares cleanly!
    const v62PartialAt4s = await runPendingStep({
      doc: v62Doc,
      evaluatedAt: evalAtT9,
      filledShares: 1n,
      firstFillAt: fillAtT5,
    })
    expect(v62PartialAt4s).toMatchObject({ _tag: 'Execute', action: 'CANCEL' })

    // Scenario B: 0-fill resting order at T+12s (past 10s pre-submit decision.expiresAt, inside 18s resting TTL from T+3s -> T+21s)
    //   v61 CANCELS at T+12s; v62 KEEPS RESTING until T+21s!
    const evalAtT12 = utcInstantFromEpochMillis(createdMs + 12_000)
    const evalAtT21 = utcInstantFromEpochMillis(createdMs + 21_000)

    const v61RestingAt12s = await runPendingStep({
      doc: v61Doc,
      evaluatedAt: evalAtT12,
      filledShares: 0n,
    })
    expect(v61RestingAt12s).toMatchObject({ _tag: 'Execute', action: 'CANCEL' })

    const v62RestingAt12s = await runPendingStep({
      doc: v62Doc,
      evaluatedAt: evalAtT12,
      filledShares: 0n,
    })
    expect(v62RestingAt12s).toMatchObject({
      _tag: 'Wait',
      waitReason: 'intent-nonterminal',
      entryExpiryDueAt: evalAtT21,
    })

    const v62RestingAt21s = await runPendingStep({
      doc: v62Doc,
      evaluatedAt: evalAtT21,
      filledShares: 0n,
    })
    expect(v62RestingAt21s).toMatchObject({ _tag: 'Execute', action: 'CANCEL' })

    // Verify helper clamping of grace window [3s, 5s] and cap by resting expiry.
    expect(
      computeV62PartialFillCancelDueAt({
        anchorObservedAt: fillAtT5,
        restingExpiresAt: evalAtT21,
        graceMs: 1_000, // clamped to 3s min
      }),
    ).toBe(utcInstantFromEpochMillis(Date.parse(fillAtT5) + 3_000))
    expect(
      computeV62PartialFillCancelDueAt({
        anchorObservedAt: fillAtT5,
        restingExpiresAt: evalAtT21,
        graceMs: 9_000, // clamped to 5s max
      }),
    ).toBe(utcInstantFromEpochMillis(Date.parse(fillAtT5) + 5_000))
    expect(
      partialFillCancelDueAtForEntry({
        document: v61Doc,
        brokerOrderId: 'ord-1',
        symbol: 'MSFT',
        orderObservedAt: fillAtT5,
        restingExpiresAt: decisionExpiresAt,
      }),
    ).toBeUndefined()
  })

  test('v62EntryDriftPolicy is semi-calibrated (15bp standard / 20bp semiconductors) and integrated with drift evaluation', () => {
    expect(v62EntryDriftPolicy.maximumChaseDriftBps).toBe(15)
    expect(v62EntryDriftPolicy.semiconductorMaximumChaseDriftBps).toBe(20)
    expect(entryDriftLimitsForV62Symbol('QQQ').maximumChaseDriftBps).toBe(15)
    expect(entryDriftLimitsForV62Symbol('MSFT').maximumChaseDriftBps).toBe(15)
    expect(entryDriftLimitsForV62Symbol('NVDA').maximumChaseDriftBps).toBe(20)
    expect(entryDriftLimitsForV62Symbol('AMD').maximumChaseDriftBps).toBe(20)

    // 14 bp post-observation chase on NVDA: rejected under v61 (10 bp cap), admitted under v62 (20 bp semi cap)!
    const obsQuote = {
      schemaVersion: 'bayn.intraday-quote.v1' as const,
      symbol: 'NVDA',
      eventAt: activeAt,
      ingestedAt: activeAt,
      bidPrice: 99.99,
      askPrice: 100.01,
      bidSize: 500,
      askSize: 500,
      sourceOffset: '1',
      sourcePartition: 0,
      sourceTopic: 'quotes',
      feed: 'iex',
    }
    const chased14bpQuote = {
      ...obsQuote,
      bidPrice: 100.13,
      askPrice: 100.15,
    }
    const chased25bpQuote = {
      ...obsQuote,
      bidPrice: 100.24,
      askPrice: 100.26,
    }
    const v61Check = Result.getOrThrow(
      evaluateJevEntryEvidenceDrift({
        short: false,
        maximumChaseDriftBps: 10,
        maximumReversalDriftBps: 10,
        observationQuote: obsQuote as never,
        pricingQuote: chased14bpQuote as never,
      }),
    )
    expect(v61Check.valid).toBe(false)
    expect(v61Check.kind).toBe('POST_OBSERVATION_CHASE')

    const v62Limits = entryDriftLimitsForV62Symbol('NVDA')
    const v62Check14bp = Result.getOrThrow(
      evaluateJevEntryEvidenceDrift({
        short: false,
        maximumChaseDriftBps: v62Limits.maximumChaseDriftBps,
        maximumReversalDriftBps: v62Limits.maximumReversalDriftBps,
        observationQuote: obsQuote as never,
        pricingQuote: chased14bpQuote as never,
      }),
    )
    expect(v62Check14bp.valid).toBe(true)

    const v62Check25bp = Result.getOrThrow(
      evaluateJevEntryEvidenceDrift({
        short: false,
        maximumChaseDriftBps: v62Limits.maximumChaseDriftBps,
        maximumReversalDriftBps: v62Limits.maximumReversalDriftBps,
        observationQuote: obsQuote as never,
        pricingQuote: chased25bpQuote as never,
      }),
    )
    expect(v62Check25bp.valid).toBe(false)
    expect(v62Check25bp.kind).toBe('POST_OBSERVATION_CHASE')
  })

  test('adaptiveStopCollar scales 8-35 bp with ATR14 and stepped PASSIVE_TIMED applies only to scheduled/profit closes', () => {
    expect(v62AdaptiveStopCollarPolicyForProtocol('bayn.jev.protocol.v61')).toBeUndefined()
    expect(v62AdaptiveStopCollarPolicyForProtocol(DORMANT_V62_SCHEMA_VERSION)).toBeDefined()

    // ATR14 scaling across [8, 35] bp for LONG and SHORT stops:
    const lowAtr = Result.getOrThrow(
      computeV62AdaptiveStopCollar({
        symbol: 'QQQ',
        positionSide: 'LONG',
        stopPriceMicros: 100_000_000n,
        atr14Bps: 5,
        displayedSpreadBps: 2,
      }),
    )
    expect(lowAtr.effectiveCollarBps).toBe(8)
    expect(lowAtr.collarDriver).toBe('base')
    expect(lowAtr.stopPriceMicros).toBe(100_000_000n)
    expect(lowAtr.stopLimitPriceMicros).toBe(99_920_000n)

    const midAtr = Result.getOrThrow(
      computeV62AdaptiveStopCollar({
        symbol: 'NVDA',
        positionSide: 'LONG',
        stopPriceMicros: 100_000_000n,
        atr14Bps: 20, // ceil(20 * 0.75) = 15 bp
        displayedSpreadBps: 2,
      }),
    )
    expect(midAtr.effectiveCollarBps).toBe(15)
    expect(midAtr.collarDriver).toBe('volatility')
    expect(midAtr.stopLimitPriceMicros).toBe(99_850_000n)

    const highAtrShort = Result.getOrThrow(
      computeV62AdaptiveStopCollar({
        symbol: 'AMD',
        positionSide: 'SHORT',
        stopPriceMicros: 100_000_000n,
        atr14Bps: 80, // ceil(80 * 0.75) = 60 -> capped at 35 bp
        displayedSpreadBps: 2,
      }),
    )
    expect(highAtrShort.effectiveCollarBps).toBe(35)
    expect(highAtrShort.collarDriver).toBe('volatility')
    expect(highAtrShort.stopLimitPriceMicros).toBe(100_350_000n)

    // Stepped PASSIVE_TIMED eligibility:
    expect(isV62PassiveTimedEligibleClose({ exitReason: JevExitReason.MaximumHold, isEodFlatten: false })).toBe(true)
    expect(isV62PassiveTimedEligibleClose({ exitReason: JevExitReason.XenonPhaseClose, isEodFlatten: false })).toBe(
      true,
    )
    expect(isV62PassiveTimedEligibleClose({ exitReason: JevExitReason.XenonRebalance, isEodFlatten: false })).toBe(true)
    expect(isV62PassiveTimedEligibleClose({ exitReason: JevExitReason.ProfitTarget, isEodFlatten: false })).toBe(true)
    expect(
      isV62PassiveTimedEligibleClose({
        exitReason: JevExitReason.ProtectionReleased,
        profitExitRequested: true,
        isEodFlatten: false,
      }),
    ).toBe(true)

    // Stop-gap rescues and EOD flattens are NEVER PASSIVE_TIMED (keep 25 bp rescue collar!).
    expect(isV62PassiveTimedEligibleClose({ exitReason: JevExitReason.ProtectiveStop, isEodFlatten: false })).toBe(
      false,
    )
    expect(
      isV62PassiveTimedEligibleClose({
        exitReason: JevExitReason.ProtectionReleased,
        profitExitRequested: false,
        isEodFlatten: false,
      }),
    ).toBe(false)
    expect(
      isV62PassiveTimedEligibleClose({ exitReason: JevExitReason.XenonUnmatchedOpening, isEodFlatten: false }),
    ).toBe(false)
    expect(isV62PassiveTimedEligibleClose({ exitReason: JevExitReason.MaximumHold, isEodFlatten: true })).toBe(false)
    expect(isV62PassiveTimedEligibleClose({ isEodFlatten: true })).toBe(false)

    // Stepped PASSIVE_TIMED progression (0 bp -> 3 bp -> 8 bp -> 15 bp) via closing.ts resolver:
    const exitStartMs = Date.parse('2026-12-30T18:00:00.000Z')
    const exitStart = utcInstantFromEpochMillis(exitStartMs)
    const stepAt = (elapsedMs: number) =>
      resolveClosingPricingForProtocol({
        protocol: DORMANT_V62_SCHEMA_VERSION,
        policyMaxAdverseSlippageBps: 25,
        exitTarget: {
          reason: JevExitReason.MaximumHold,
          observedAt: exitStart,
          evidence: { portfolio: { purpose: JevPurpose.Manage, profitExitRequested: false } } as never,
        },
        evaluatedAt: utcInstantFromEpochMillis(exitStartMs + elapsedMs),
        isEodFlatten: false,
      })

    expect(stepAt(0)).toMatchObject({
      limitSlippageBps: 0,
      v62Plan: { mode: 'PASSIVE_TIMED_STEPPED', urgency: 'PASSIVE_TIMED', stepIndex: 0 },
    })
    expect(stepAt(12_000)).toMatchObject({
      limitSlippageBps: 3,
      v62Plan: { mode: 'PASSIVE_TIMED_STEPPED', urgency: 'PASSIVE_TIMED', stepIndex: 1 },
    })
    expect(stepAt(24_000)).toMatchObject({
      limitSlippageBps: 8,
      v62Plan: { mode: 'PASSIVE_TIMED_STEPPED', urgency: 'PASSIVE_TIMED', stepIndex: 2 },
    })
    expect(stepAt(35_000)).toMatchObject({
      limitSlippageBps: 15,
      v62Plan: { mode: 'PASSIVE_TIMED_STEPPED', urgency: 'URGENT_CLOSE', stepIndex: 3 },
    })

    // Stop-gap rescue and EOD flatten keep full 25 bp rescue collar under v62:
    const stopRescue = resolveClosingPricingForProtocol({
      protocol: DORMANT_V62_SCHEMA_VERSION,
      policyMaxAdverseSlippageBps: 25,
      exitTarget: {
        reason: JevExitReason.ProtectiveStop,
        observedAt: exitStart,
        evidence: { portfolio: { purpose: JevPurpose.Manage, profitExitRequested: false } } as never,
      },
      evaluatedAt: exitStart,
      isEodFlatten: false,
    })
    expect(stopRescue).toMatchObject({
      limitSlippageBps: 25,
      v62Plan: { mode: 'RESCUE_URGENT', urgency: 'URGENT_CLOSE', stepIndex: null },
    })

    const eodFlatten = resolveClosingPricingForProtocol({
      protocol: DORMANT_V62_SCHEMA_VERSION,
      policyMaxAdverseSlippageBps: 25,
      exitTarget: {
        reason: JevExitReason.MaximumHold,
        observedAt: exitStart,
        evidence: { portfolio: { purpose: JevPurpose.Manage, profitExitRequested: false } } as never,
      },
      evaluatedAt: exitStart,
      isEodFlatten: true,
    })
    expect(eodFlatten).toMatchObject({
      limitSlippageBps: 25,
      v62Plan: { mode: 'RESCUE_URGENT', urgency: 'URGENT_CLOSE', stepIndex: null },
    })

    // Direct resolver caps cleanly by policyMaxAdverseSlippageBps.
    expect(
      resolveV62ClosingPricingPlan({
        exitReason: JevExitReason.ProtectiveStop,
        isEodFlatten: false,
        policyMaxAdverseSlippageBps: 10,
      }).limitSlippageBps,
    ).toBe(10)

    // v61 closing pricing stays 100% unchanged (25 bp policy cap, no adaptive stop collar).
    expect(
      resolveClosingPricingForProtocol({
        protocol: 'bayn.jev.protocol.v61',
        policyMaxAdverseSlippageBps: 25,
        exitTarget: {
          reason: JevExitReason.MaximumHold,
          observedAt: exitStart,
          evidence: { portfolio: { purpose: JevPurpose.Manage, profitExitRequested: false } } as never,
        },
        evaluatedAt: exitStart,
        isEodFlatten: false,
      }),
    ).toEqual({
      limitSlippageBps: 25,
      adaptiveStopCollarPolicy: undefined,
      guardedExitPolicy: undefined,
      v62Plan: undefined,
    })
  })

  test('xenonPaperEntryLimits preserves v61 limits identically and binds v62 3x policy when v62 protocol is passed', () => {
    const v61Limits = xenonPaperEntryLimits(100_000_000_000n, true, 'bayn.jev.protocol.v61')
    const defaultLimits = xenonPaperEntryLimits(100_000_000_000n, true)
    const v62Limits = xenonPaperEntryLimits(100_000_000_000n, true, DORMANT_V62_SCHEMA_VERSION)
    expect(v61Limits).toEqual(defaultLimits)
    expect(v62Limits.maxDailyLossMicros).toBe(12_000_000_000n)
    expect(v62Limits.maxOrderRiskMicros).toBe(2_100_000_000n)
    expect(v62Limits.maxGrossExposureMicros).toBe(v8PaperLimits.maxGrossExposureMicros)
  })
})
