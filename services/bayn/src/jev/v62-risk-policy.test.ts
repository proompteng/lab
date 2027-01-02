import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { describe, expect, test } from 'bun:test'
import { Cause, Clock, Effect, Exit, Option, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { MutationOperation } from '../broker/alpaca-mutations/model'
import {
  AccountStatus,
  AssetClass,
  AssetExchange,
  BrokerRead,
  OrderClass,
  OrderSide as BrokerOrderSide,
  OrderStatus as BrokerOrderStatus,
  OrderType as BrokerOrderType,
  PositionSide,
  TimeInForce as BrokerTimeInForce,
  type Account,
  type BrokerReadShape,
  type Order as BrokerOrder,
  type Position as BrokerPosition,
  type ReadEvidence,
} from '../broker/alpaca/model'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../broker/identity'
import { PRIOR_SESSION_HALT_DENIAL_REASONS } from '../db/reconciliation/risk-context'
import { makeRuntimeProvenanceResult, makeStrategyProtocolHashResult } from '../contracts'
import { AutonomousCycleSchema, CycleState } from '../cycle/model'
import { DecisionConstruction, type DecisionConstructionShape } from '../decision-construction'
import { atTestTime } from '../effect-test-support'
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
  Authority,
  intentPlanSchemaVersion,
  IntentState,
  KillState,
  OrderSide,
  OrderStatus,
  OrderType,
  ReconciliationStatus,
  RiskOutcome,
  TimeInForce,
  type AuthorityState,
  type Intent,
  type NativeProtection,
  type RiskDecision,
} from '../execution/contracts'
import { deriveExecutionIntentPricing } from '../execution/intent-pricing'
import { IntentStore, planExecutionIntent, type StoredIntent } from '../execution/intents/domain'
import {
  evaluateEntryRiskBudget,
  heldBracketRisk,
  heldBracketRiskBreakdown,
  jevBracketRiskBudgets,
  validateBracketRisk,
} from '../execution/mutation-authority/bracket-risk'
import { validateExecutionCapitalLimits } from '../execution/mutation-authority/evaluation'
import type { ExecutionCapitalLimitContext, ExecutionCapitalSnapshot } from '../execution/mutation-authority/types'
import { MutationEventType } from '../execution/mutations/model'
import { resolveProtocolEntryBracketProtection } from '../execution/position-protection'
import { makeV8PaperExecutionRiskPolicy, strategyExecutionRiskPolicy } from '../execution/risk-policy'
import { authorizeFinalBrokerSubmit, type ExecutionProgramDependencies } from '../execution/runtime-program'
import { SubmissionDenialReason, submissionDenialReason } from '../execution/submission-denial'
import { entryFeatureFlagsVersion } from '../feature-flags/catalog'
import { canonicalHashV1Result } from '../hash'
import {
  IntradaySnapshotPurpose,
  type IntradayMarketDataService,
  type IntradaySnapshotQuery,
} from '../market-data/intraday/model'
import { KafkaBootstrapTimestampPolicy } from '../market-data/streaming/bootstrap'
import {
  emptyStreamingProjection,
  incorporateMarketRecord,
  incorporateRecordedMarketValue,
} from '../market-data/streaming/projection'
import { constructStreamingSnapshot } from '../market-data/streaming/snapshot'
import { isContinuousMarket } from '../market-hours'
import { CandidateObservationStore } from '../observe-composition/candidate-observation'
import {
  constrainAllocationCapitalByBracketRisk,
  inspectBracketRiskBudget,
} from '../observe-composition/decision-builder/bracket-risk-sizing'
import {
  prepareClosingExecutionCycleDecision,
  prepareProtectionClosingExecutionCycleDecision,
  resolveClosingPricingForProtocol,
} from '../observe-composition/decision-builder/closing'
import { buildMutationShadowCycleDecision } from '../observe-composition/decision-builder'
import {
  resolveExecutionEntryLimitSlippageBps,
  resolveExecutionEntryLimitSlippageBpsBySymbol,
} from '../observe-composition/decision-builder/planning'
import { adverseClosingQuotePrices } from '../observe-composition/intraday-market-data'
import {
  effectiveEntryOrderExpiresAt,
  effectiveRestingEntryOrderExpiresAt,
  makePartialFillObservationTracker,
  partialFillCancelDueAtForEntry,
  PartialFillObservationAnchors,
  prepareMutationIntent,
  readPreparedExecutionIntents,
} from '../observe-composition/mutation-intent-interpreter'
import {
  acceptedSubmit,
  executionLifecycleFixture,
  reconciliationResultAt,
  storedIntent,
} from '../observe-composition/observe-composition-harness.test-support'
import { prepareObserveStartup } from '../observe-composition/startup'
import { quantityScale } from '../quantity'
import type { ReconciliationPassResult } from '../reconciler'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { evaluate } from '../risk/entry-evaluation'
import {
  deriveRiskExpiry,
  deriveV62BrokerRestingExpiry,
  type DerivedRiskMetrics,
  type RiskFacts,
} from '../risk/exposure'
import { v8PaperLimits } from '../risk/paper-limits'
import { strictParseOptions } from '../schemas'
import type { ExecutionDecisionInput } from '../shadow-decision'
import { constructExecutionDecision, constructObserveShadowDecision } from '../shadow-decision'
import { isSnapshotExecutionMarketDataBinding, type ExecutionDecisionDocument } from '../shadow-decision-contract'
import { quoteBoundLiquidationSnapshotIssues } from '../shadow-decision-contract/streaming-pricing-verification'
import { PersistedCloseCorroborationSnapshotSchema } from '../shadow-decision-contract/types'
import { loadActiveStrategyProtocol, makeJevStrategyRuntime } from '../strategy'
import { longEntryBrokerReads } from '../testing/entry-broker-reads.test-support'
import { intentStoreFixture, noProtection, withFixtureMutationStore } from '../testing/execution-stores.test-support'
import { makeJevMarketTestSnapshot } from '../testing/jev-market-fixture'
import { fixtureRuntime } from '../testing/runtime-fixtures'
import { fixtureStreamingReference, streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { intradayMomentumFeatureTopic } from '../strategy/intraday-momentum/protocol'
import { compareCodePoint } from '../compare'
import { currentUtcInstant, utcInstantFromEpochMillis } from '../time'
import { JevBatchStore } from './batch-evaluation'
import { JevClient } from './client'
import { entryCapacity } from './entry-capacity'
import { entryInferenceFixtureLayer, entryProviderFixture } from './entry-inference.test-support'
import { JevEvaluationStore } from './evaluation'
import { evaluateJevEntryEvidenceDrift } from './entry-invalidation'
import { decideJevExit, JevExitReason } from './exit'
import { heldStopRisk } from './held-stop-risk'
import { nativeJevBatchResult, nativeJevFixture, xenonOpeningPortfolioAt } from './native.test-support'
import { decodeJevPortfolio, JevPositionStore, JevPurpose } from './portfolio'
import {
  activeJevProtocolDocument,
  candidateJevProtocolV61Document,
  candidateJevProtocolV61Identity,
  jevBehaviorHashForProtocol,
} from './protocol'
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
  evaluateV62DualRiskBudgets,
  evaluateV62OpeningEquityDailyLossState,
  isV62HedgeNettingEligibleTag,
  isV62PassiveTimedEligibleClose,
  netOpposingStopRiskMicros,
  netV62SleeveStopRiskMicros,
  resolveV62ClosingPricingPlan,
  v62AdaptiveStopCollarPolicyForProtocol,
  v62AvailableRiskHeadroomMicros,
  v62EntryDriftPolicy,
  v62ExecutionTimingPolicy,
  v62HedgeNettingPolicy,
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

  test('v62 opening-equity daily loss ignores +250bp -> 0bp unrealized HWM retracement + -150bp stop, but halts at $12,000 loss', async () => {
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

    // When actual opening-equity loss hits $12,000 (equity = $88,000), v62 MUST halt with
    // SessionDrawdownHalted so submissionDenialReason persists SESSION_DRAWDOWN_HALTED — the exact
    // canonical halt marker read by priorSessionHaltQuery across recovery and restart!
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
        _tag: 'SessionDrawdownHalted',
        limitBps: 1_200,
        observedBpsFloor: 1_200,
      },
    })
    if (Result.isFailure(v62Breached)) {
      expect(submissionDenialReason(v62Breached.failure)).toBe(SubmissionDenialReason.SessionDrawdownHalted)
    }

    // Missing sessionDrawdown fails closed under v62 PAPER (never silently drops priorDenial).
    const { sessionDrawdown: _omittedSessionDrawdown, ...missingSessionBase } = makeLimitContext({
      dayStartEquityMicros: openingEquity,
      peakEquityMicros: openingEquity,
    })
    const v62MissingSession = validateExecutionCapitalLimits(
      v62Authority,
      v8Limits,
      freshEntry,
      {
        account: makeAccount({ equityMicros: openingEquity, lastEquityMicros: openingEquity }),
        positions: [],
        openOrders: [],
      },
      (s) => priceSnapshot(s, freshEntry),
      missingSessionBase,
    )
    expect(v62MissingSession).toMatchObject({
      _tag: 'Failure',
      failure: { _tag: 'EntryProtectionUnverified', symbol: freshEntry.symbol },
    })

    // End-to-end authorizeFinalBrokerSubmit latch:
    // 1) First breach under v62 PAPER returns SessionDrawdownHalted (-> SESSION_DRAWDOWN_HALTED) and queries committed entry context.
    // 2) After equity recovers to opening balance ($100,000) and restart reloads priorDenial: true,
    //    authorizeFinalBrokerSubmit, validateExecutionCapitalLimits, inspectBracketRiskBudget,
    //    constrainAllocationCapitalByBracketRisk, and entryCapacity ALL stay halted!
    const submitReadEvidence: ReadEvidence = {
      requestId: 'req-v62-halt',
      status: 200,
      contentHash: 'd'.repeat(64),
      observedAt: activeAt,
    }
    const makeSubmitDeps = (input: {
      readonly equityMicros: string
      readonly priorDenial: boolean
      readonly maxDrawdownBpsFloor?: number
      readonly onRiskContextCall: (intentId: string | undefined) => void
    }): ExecutionProgramDependencies => {
      const account = makeAccount({ equityMicros: input.equityMicros, lastEquityMicros: openingEquity })
      const decision: RiskDecision = {
        schemaVersion: 'bayn.paper-risk-decision.v1',
        decisionId: freshEntry.riskDecisionId!,
        inputHash: '7'.repeat(64),
        intentId: freshEntry.intentId,
        policyHash: freshEntry.policyHash,
        outcome: RiskOutcome.Approved,
        reasonCodes: [],
        decidedAt: activeAt,
        expiresAt: '2026-12-30T18:00:00.000Z',
      }
      const stored: StoredIntent = {
        intent: { ...freshEntry, state: IntentState.IoStarted },
        decision,
        stateVersion: 1,
        updatedAt: activeAt,
      }
      const observed = <A>(value: A) => ({ value, evidence: submitReadEvidence })
      const brokerRead: BrokerReadShape = submissionProjectionFixture({
        account: Effect.succeed(observed(account)),
        accountConfiguration: Effect.die('unused'),
        assetBySymbol: (symbol) => Effect.succeed(observed(brokerAssetFixture(symbol, activeAt))),
        positions: Effect.succeed(observed([])),
        orders: () => Effect.succeed(observed([])),
        orderById: () => Effect.die('unused'),
        orderByClientId: () => Effect.die('unused'),
        feeActivities: () => Effect.die('unused'),
        fillActivities: () => Effect.die('unused'),
        marketCalendar: () => Effect.die('unused'),
      })
      return {
        brokerStateCache: {
          record: () => Effect.void,
          invalidate: Effect.void,
          take: () => Effect.succeed(cachedBrokerStateFixture(account, [], [])),
        },
        verifyBrokerStateVersion: () => Effect.succeed(null),
        brokerRead,
        brokerMutation: {
          submit: () => Effect.die('unused'),
          cancel: () => Effect.die('unused'),
        },
        intentStore: {
          read: () => Effect.succeed(Option.some(stored)),
        } as unknown as ExecutionProgramDependencies['intentStore'],
        mutationStore: {
          authorizeSubmit: () => Effect.void,
          beginSubmit: () => Effect.die('unused'),
          submitAccepted: () => Effect.die('unused'),
          submitDenied: () => Effect.die('unused'),
          submitRejected: () => Effect.die('unused'),
          submitUnknown: () => Effect.die('unused'),
        } as unknown as ExecutionProgramDependencies['mutationStore'],
        writerFence: { check: Effect.void, transaction: (effect) => effect },
        riskPolicy: v8Policy,
        readFinalExecutionRiskContext: (_observedAt, committedEntryIntentId) => {
          input.onRiskContextCall(committedEntryIntentId)
          return Effect.succeed({
            dailyTradedNotionalMicros: '0',
            dayStartEquityMicros: openingEquity,
            peakEquityMicros: openingEquity,
            committedXenonTripleRisk: true,
            sessionDrawdown: {
              highWaterEquityMicros: openingEquity,
              maxDrawdownBpsFloor: input.maxDrawdownBpsFloor ?? 0,
              priorDenial: input.priorDenial,
            },
          })
        },
        persistedCapitalGrants: {
          lockForSubmit: () => Effect.die('unused'),
          read: () => Effect.die('unused'),
        },
        currentUtcInstant: Effect.succeed(activeAt),
        entrySubmitExpiresAt: decision.expiresAt,
        closeSubmitExpiresAt: decision.expiresAt,
      }
    }

    const firstRiskContextCalls: (string | undefined)[] = []
    let posts = 0
    const firstSubmitExit = await Effect.runPromise(
      authorizeFinalBrokerSubmit(
        v62Authority,
        freshEntry,
        Effect.sync(() => {
          posts += 1
        }),
        makeSubmitDeps({
          equityMicros: breachEquity,
          priorDenial: false,
          onRiskContextCall: (intentId) => firstRiskContextCalls.push(intentId),
        }),
        undefined,
        undefined,
        '2026-12-30T21:00:00.000Z',
      ).pipe(Effect.exit),
    )
    expect(posts).toBe(0)
    expect(firstRiskContextCalls).toEqual([freshEntry.intentId])
    expect(Exit.isFailure(firstSubmitExit)).toBe(true)
    if (Exit.isFailure(firstSubmitExit)) {
      const cause = Cause.squash(firstSubmitExit.cause)
      expect(cause).toMatchObject({ _tag: 'SessionDrawdownHalted', limitBps: 1_200, observedBpsFloor: 1_200 })
      expect(submissionDenialReason(cause)).toBe(SubmissionDenialReason.SessionDrawdownHalted)
    }

    // Recovery & restart with equity fully back to $100,000 and priorDenial: true loaded from mutation_events:
    const restartRiskContextCalls: (string | undefined)[] = []
    const afterRecoveryExit = await Effect.runPromise(
      authorizeFinalBrokerSubmit(
        v62Authority,
        freshEntry,
        Effect.sync(() => {
          posts += 1
        }),
        makeSubmitDeps({
          equityMicros: openingEquity,
          priorDenial: true,
          onRiskContextCall: (intentId) => restartRiskContextCalls.push(intentId),
        }),
        undefined,
        undefined,
        '2026-12-30T21:00:00.000Z',
      ).pipe(Effect.exit),
    )
    expect(posts).toBe(0)
    expect(restartRiskContextCalls).toEqual([freshEntry.intentId])
    expect(Exit.isFailure(afterRecoveryExit)).toBe(true)
    if (Exit.isFailure(afterRecoveryExit)) {
      expect(Cause.squash(afterRecoveryExit.cause)).toMatchObject({
        _tag: 'SessionDrawdownHalted',
        limitBps: 1_200,
        observedBpsFloor: null,
      })
    }

    const v62RecoveredHalted = validateExecutionCapitalLimits(
      v62Authority,
      v8Limits,
      freshEntry,
      {
        account: makeAccount({ equityMicros: openingEquity, lastEquityMicros: openingEquity }),
        positions: [],
        openOrders: [],
      },
      (s) => priceSnapshot(s, freshEntry),
      makeLimitContext({
        dayStartEquityMicros: openingEquity,
        peakEquityMicros: openingEquity,
        sessionDrawdown: {
          highWaterEquityMicros: openingEquity,
          maxDrawdownBpsFloor: 0,
          priorDenial: true,
        },
      }),
    )
    expect(v62RecoveredHalted).toMatchObject({
      _tag: 'Failure',
      failure: { _tag: 'SessionDrawdownHalted', limitBps: 1_200, observedBpsFloor: null },
    })

    const v62LatchedEntryDecision = {
      schemaVersion: 'bayn.jev-entry-target.v7',
      selectedSymbols: ['AAPL'],
      exitPolicy: {
        plans: {
          AAPL: {
            kind: 'equity-bracket',
            levels: {
              source: { setup: 'XENON_V2D', tag: 'P2_MID_SEMI', targetBasis: 'PROTECTIVE_BRACKET' },
              maximumEntryPriceMicros: '100000000',
              stopPriceMicros: '98100000',
              stopLimitPriceMicros: '98000000',
              profitLimitPriceMicros: '112000000',
            },
          },
        },
      },
      evidence: { observation: { protocol: dormantV62Protocol } },
      featureFlags: tripleFlags,
    }
    const recMissingSession = makeReconciliation({
      account: makeAccount({ equityMicros: openingEquity, lastEquityMicros: openingEquity }),
      dayStartEquityMicros: openingEquity,
      peakEquityMicros: openingEquity,
    })
    expect(
      Result.isFailure(
        inspectBracketRiskBudget({
          equityMicros: BigInt(openingEquity),
          protocolSchemaVersion: DORMANT_V62_SCHEMA_VERSION,
          riskPolicySchemaVersion: v8Policy.schemaVersion,
          maxDailyLossMicros: v8Policy.maxDailyLossMicros,
          maxDrawdownMicros: v8Policy.maxDrawdownMicros,
          reconciliation: recMissingSession,
          entryDecision: v62LatchedEntryDecision as never,
        }),
      ),
    ).toBe(true)

    const recRecoveredLatched = makeReconciliation({
      account: makeAccount({ equityMicros: openingEquity, lastEquityMicros: openingEquity }),
      dayStartEquityMicros: openingEquity,
      peakEquityMicros: openingEquity,
      sessionDrawdown: { highWaterEquityMicros: openingEquity, maxDrawdownBpsFloor: 0, priorDenial: true },
    })
    expect(
      Result.isFailure(
        inspectBracketRiskBudget({
          equityMicros: BigInt(openingEquity),
          protocolSchemaVersion: DORMANT_V62_SCHEMA_VERSION,
          riskPolicySchemaVersion: v8Policy.schemaVersion,
          maxDailyLossMicros: v8Policy.maxDailyLossMicros,
          maxDrawdownMicros: v8Policy.maxDrawdownMicros,
          reconciliation: recRecoveredLatched,
          entryDecision: v62LatchedEntryDecision as never,
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        constrainAllocationCapitalByBracketRisk({
          allocationCapitalMicros: 50_000_000_000n,
          equityMicros: BigInt(openingEquity),
          protocolSchemaVersion: DORMANT_V62_SCHEMA_VERSION,
          riskPolicySchemaVersion: v8Policy.schemaVersion,
          maxDailyLossMicros: v8Policy.maxDailyLossMicros,
          maxDrawdownMicros: v8Policy.maxDrawdownMicros,
          reconciliation: recRecoveredLatched,
          entryDecision: v62LatchedEntryDecision as never,
          planningTargetWeights: { AAPL: 0.5 },
          bidPriceMicros: { AAPL: '99990000' },
          askPriceMicros: { AAPL: '100000000' },
          maximumBuyQuantityAtoms: { AAPL: '1000000000000' },
          maximumSellQuantityAtoms: { AAPL: '0' },
          entryLimitSlippageBps: 0,
          precision: {
            quantityIncrementAtoms: quantityScale.toString(),
            priceIncrementMicros: '10000',
            minimumBuyNotionalMicros: '1000000',
          },
        }),
      ),
    ).toBe(true)

    const recoveredLatchedPortfolio = makeEntryPortfolio({
      equityMicros: openingEquity,
      dayStartEquityMicros: openingEquity,
      highWaterEquityMicros: openingEquity,
      maxDrawdownBpsFloor: 0,
      priorDenial: true,
    })
    expect(
      entryCapacity(
        {
          protocol: dormantV62Protocol as unknown as typeof candidateJevProtocolV61Document,
          portfolio: recoveredLatchedPortfolio,
        },
        { featureFlags: tripleFlags },
      ),
    ).toBeNull()
  })

  test('F1 and F3 opposing hedged legs net open-stop risk with 25% residual under v62, never net untagged/P2_MID or daily/drawdown caps, and agree across all 3 risk layers', () => {
    expect(v62HedgeNettingPolicy.opposingHedgeResidualRiskBps).toBe(2_500)
    expect(isV62HedgeNettingEligibleTag('F1_DIR_SEMI')).toBe(true)
    expect(isV62HedgeNettingEligibleTag('F1_MEGA_HEDGE')).toBe(true)
    expect(isV62HedgeNettingEligibleTag('F3_W1A_L')).toBe(true)
    expect(isV62HedgeNettingEligibleTag('F3_W1A_S')).toBe(true)
    expect(isV62HedgeNettingEligibleTag('P2_MID_SEMI')).toBe(false)
    expect(isV62HedgeNettingEligibleTag(undefined)).toBe(false)

    // 1) Proven F3 opposing pair ($2,100 L + $2,100 S): netted = $2,100 + 25% * $2,100 = $2,625 vs gross $4,200.
    const f3Net = netV62SleeveStopRiskMicros([
      { side: 'LONG', riskMicros: 2_100_000_000n, tag: 'F3_W1A_L' },
      { side: 'SHORT', riskMicros: 2_100_000_000n, tag: 'F3_W1A_S' },
    ])
    expect(f3Net.grossRiskMicros).toBe(4_200_000_000n)
    expect(f3Net.nettedRiskMicros).toBe(2_625_000_000n)

    // 2) Proven F1 basket: 3 LONG directionals ($6,300) + 1 SHORT F1_MEGA_HEDGE ($2,100) -> $6,300 + 25% * $2,100 = $6,825 vs gross $8,400.
    const f1Net = netV62SleeveStopRiskMicros([
      { side: 'LONG', riskMicros: 2_100_000_000n, tag: 'F1_DIR_SEMI' },
      { side: 'LONG', riskMicros: 2_100_000_000n, tag: 'F1_DIR_SEMI' },
      { side: 'LONG', riskMicros: 2_100_000_000n, tag: 'F1_DIR_ETF' },
      { side: 'SHORT', riskMicros: 2_100_000_000n, tag: 'F1_MEGA_HEDGE' },
    ])
    expect(f1Net.grossRiskMicros).toBe(8_400_000_000n)
    expect(f1Net.nettedRiskMicros).toBe(6_825_000_000n)

    // 3) Untagged AND P2_MID opposing LONG + SHORT are STRICTLY ADDITIVE (ZERO netting!).
    const untaggedOpposing = netV62SleeveStopRiskMicros([
      { side: 'LONG', riskMicros: 2_900_000_000n },
      { side: 'SHORT', riskMicros: 2_900_000_000n },
    ])
    expect(untaggedOpposing.hedgedLongRiskMicros).toBe(0n)
    expect(untaggedOpposing.hedgedShortRiskMicros).toBe(0n)
    expect(untaggedOpposing.unhedgedRiskMicros).toBe(5_800_000_000n)
    expect(untaggedOpposing.nettedRiskMicros).toBe(5_800_000_000n)

    const p2Opposing = netV62SleeveStopRiskMicros([
      { side: 'LONG', riskMicros: 2_900_000_000n, tag: 'P2_MID_SEMI' },
      { side: 'SHORT', riskMicros: 2_900_000_000n, tag: 'P2_MID_ETF' },
    ])
    expect(p2Opposing.nettedRiskMicros).toBe(5_800_000_000n)
    expect(netOpposingStopRiskMicros({ longRiskMicros: 3_000n, shortRiskMicros: 2_000n }).nettedRiskMicros).toBe(3_500n)

    // 4) P0 REGRESSION: Account down $9,000 ($3,000 remaining daily cap) holding $2,900 LONG MU
    //    MUST REJECT $2,900 SHORT TSLA under binding daily cap (even if tagged F1/F3!), so double
    //    stop-out can NEVER breach -$14,800 > $12,000 daily loss!
    const down9kDailyLimit = 3_000_000_000n // $3,000 remaining daily loss budget
    const dualDown9k = evaluateV62DualRiskBudgets({
      legs: [
        { side: 'LONG', riskMicros: 2_900_000_000n, tag: 'F3_W1A_L' },
        { side: 'SHORT', riskMicros: 2_900_000_000n, tag: 'F3_W1A_S' },
      ],
      openLimitMicros: 11_250_000_000n,
      dailyLimitMicros: down9kDailyLimit,
      drawdownLimitMicros: 16_867_370_000n,
    })
    expect(dualDown9k.fitsOpen).toBe(true)
    expect(dualDown9k.fitsDaily).toBe(false)
    expect(dualDown9k.fits).toBe(false)
    expect(dualDown9k.failedBudget).toBe('daily')
    expect(dualDown9k.failedProjectedMicros).toBe(5_800_000_000n)

    const muLongPos = makePosition('MU', 580n, 100_000_000n) // ~$2,900 stop risk (580 sh * $5)
    const muLongOco = makeArmedOcoExit({
      symbol: 'MU',
      shares: 580n,
      stopPriceMicros: 95_100_000n,
      stopLimitMicros: 95_000_000n,
      profitLimitMicros: 120_000_000n,
    })
    const tslaShortIntent = makeBracketIntent({
      symbol: 'TSLA',
      shares: 580n,
      short: true,
      entryLimitMicros: 100_000_000n,
      stopPriceMicros: 104_900_000n,
      stopLimitMicros: 105_000_000n,
      profitLimitMicros: 80_000_000n,
    })
    const snapDown9k: ExecutionCapitalSnapshot = {
      account: makeAccount({ equityMicros: '91000000000', lastEquityMicros: equity100k }), // -$9,000 loss -> $3,000 daily left
      positions: [muLongPos],
      openOrders: muLongOco,
    }
    const down9kBudgets = jevBracketRiskBudgets({
      equityMicros: 91_000_000_000n,
      maxAggregateOpenRiskBps: 1_125,
      maxDailyLossMicros: 12_000_000_000n,
      dailyAnchorEquityMicros: 100_000_000_000n,
      maxDrawdownMicros: 16_867_370_000n,
      peakEquityMicros: 100_000_000_000n,
    })
    expect(
      validateBracketRisk(
        snapDown9k,
        tslaShortIntent,
        tslaShortIntent.protection as Extract<NativeProtection, { _tag: 'EquityShortBracket' }>,
        down9kBudgets,
        {
          maxOrderRiskMicros: 3_000_000_000n,
          openingFundingMicros: 0n,
          referencePriceMicros: 100_000_000n,
          protocol: DORMANT_V62_SCHEMA_VERSION,
          hedgeEligibleSymbols: new Set(['MU']),
          candidateHedgeEligible: true,
        },
      ),
    ).toMatchObject({ _tag: 'Failure', failure: { _tag: 'ProjectedEntryRiskExceeded', budget: 'daily' } })

    // Also prove validateExecutionCapitalLimits rejects the exact same down-$9k MU+TSLA whipsaw pair!
    expect(
      validateExecutionCapitalLimits(
        v62Authority,
        v8Limits,
        tslaShortIntent,
        snapDown9k,
        (s) => priceSnapshot(s, tslaShortIntent),
        makeLimitContext({
          dayStartEquityMicros: equity100k,
          peakEquityMicros: equity100k,
          committedShortBidMicros: 100_000_000n,
          committedHedgeEligibleSymbols: ['MU'],
          committedCandidateHedgeEligible: true,
        }),
      ),
    ).toMatchObject({ _tag: 'Failure', failure: { _tag: 'ProjectedEntryRiskExceeded', budget: 'daily' } })

    // 5) Held opposing LONG NVDA + SHORT MSFT:
    //    - Untagged: strictly gross additive even under v62!
    //    - Proven F1/F3 hedge-eligible: nets with 25% residual under v62, gross under v61 and omitted-protocol default (P2 #7)!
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
    const omittedProtocolHeld = Result.getOrThrow(
      heldBracketRisk([longPos, shortPos], [...longOco, ...shortOco], activeAt),
    )
    expect(omittedProtocolHeld).toBe(v61Held) // P2 #7: omitting protocol preserves historical v60 gross behavior!

    const v62UntaggedBreakdown = Result.getOrThrow(
      heldBracketRiskBreakdown([longPos, shortPos], [...longOco, ...shortOco], activeAt, DORMANT_V62_SCHEMA_VERSION),
    )
    expect(v62UntaggedBreakdown.effectiveRiskMicros).toBe(v62UntaggedBreakdown.grossRiskMicros)
    expect(v62UntaggedBreakdown.hedgedLongRiskMicros).toBe(0n)
    expect(v62UntaggedBreakdown.hedgedShortRiskMicros).toBe(0n)

    const v62HedgedBreakdown = Result.getOrThrow(
      heldBracketRiskBreakdown([longPos, shortPos], [...longOco, ...shortOco], activeAt, DORMANT_V62_SCHEMA_VERSION, {
        hedgeEligibleSymbols: new Set(['NVDA', 'MSFT']),
      }),
    )
    expect(v61Held).toBe(v62HedgedBreakdown.grossRiskMicros)
    expect(v62HedgedBreakdown.effectiveRiskMicros).toBe(v62HedgedBreakdown.nettedRiskMicros)
    expect(v62HedgedBreakdown.effectiveRiskMicros).toBeLessThan(v61Held)
    const expectedHedgedNet = netOpposingStopRiskMicros({
      longRiskMicros: v62HedgedBreakdown.longRiskMicros,
      shortRiskMicros: v62HedgedBreakdown.shortRiskMicros,
    }).nettedRiskMicros
    expect(v62HedgedBreakdown.effectiveRiskMicros).toBe(expectedHedgedNet)

    // Also verify heldStopRisk directly with protocolSchemaVersion override + explicit hedgeEligibleSymbols.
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
    const directV62Untagged = Result.getOrThrow(
      heldStopRisk([longPos, shortPos], contractOrders, {
        protocol: candidateJevProtocolV61Document,
        protocolSchemaVersion: DORMANT_V62_SCHEMA_VERSION,
        feeAt: activeAt,
      }),
    )
    expect(directV62Untagged).toBe(v62HedgedBreakdown.grossRiskMicros)
    const directV62Hedged = Result.getOrThrow(
      heldStopRisk([longPos, shortPos], contractOrders, {
        protocol: candidateJevProtocolV61Document,
        protocolSchemaVersion: DORMANT_V62_SCHEMA_VERSION,
        feeAt: activeAt,
        symbolTags: { NVDA: 'F1_DIR_SEMI', MSFT: 'F1_MEGA_HEDGE' },
      }),
    )
    expect(directV62Hedged).toBe(v62HedgedBreakdown.nettedRiskMicros)

    // 6) Tight open-stop budget ($2,200) with $12,000 daily budget and $1,500 LONG held:
    //    - Adding an opposing SHORT ($1,500):
    //      * v61: FAILS ($3,000 > $2,200)
    //      * v62 UNTAGGED / P2_MID: FAILS ($3,000 > $2,200)
    //      * v62 PROVEN F1 HEDGE: SUCCEEDS ($1,500 + 25%*$1,500 = $1,875 <= $2,200; gross $3,000 <= $12,000 daily)!
    const shortHedgeIntent = makeBracketIntent({
      symbol: 'MSFT',
      shares: 500n,
      short: true,
      entryLimitMicros: 100_000_000n,
      stopPriceMicros: 102_900_000n,
      stopLimitMicros: 103_000_000n,
      profitLimitMicros: 85_000_000n,
    })
    const tightOpenBudgets = jevBracketRiskBudgets({
      equityMicros: 100_000_000_000n,
      maxAggregateOpenRiskBps: 220, // $2,200 open cap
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
        tightOpenBudgets,
        {
          maxOrderRiskMicros: 2_100_000_000n,
          openingFundingMicros: 0n,
          referencePriceMicros: 100_000_000n,
          protocol: 'bayn.jev.protocol.v61',
        },
      ),
    ).toMatchObject({ _tag: 'Failure', failure: { _tag: 'ProjectedEntryRiskExceeded', budget: 'open' } })
    expect(
      validateBracketRisk(
        snapLongOnly,
        shortHedgeIntent,
        shortHedgeIntent.protection as Extract<NativeProtection, { _tag: 'EquityShortBracket' }>,
        tightOpenBudgets,
        {
          maxOrderRiskMicros: 2_100_000_000n,
          openingFundingMicros: 0n,
          referencePriceMicros: 100_000_000n,
          protocol: DORMANT_V62_SCHEMA_VERSION,
          // No hedgeEligibleSymbols / candidateHedgeEligible -> treated as unhedged P2_MID -> REJECTED!
        },
      ),
    ).toMatchObject({ _tag: 'Failure', failure: { _tag: 'ProjectedEntryRiskExceeded', budget: 'open' } })
    expect(
      Result.isSuccess(
        validateBracketRisk(
          snapLongOnly,
          shortHedgeIntent,
          shortHedgeIntent.protection as Extract<NativeProtection, { _tag: 'EquityShortBracket' }>,
          tightOpenBudgets,
          {
            maxOrderRiskMicros: 2_100_000_000n,
            openingFundingMicros: 0n,
            referencePriceMicros: 100_000_000n,
            protocol: DORMANT_V62_SCHEMA_VERSION,
            hedgeEligibleSymbols: new Set(['NVDA']),
            candidateHedgeEligible: true,
          },
        ),
      ),
    ).toBe(true)

    // 7) Pre-commit F3 pair sizing under v62:
    //    - When daily budget is tight ($2,500 left on -$9,500 loss), F3 pair ($1,800 L + $1,800 S = $3,600 gross)
    //      MUST BE SIZED DOWN so gross <= $2,500 (never bypassing daily cap)!
    //    - When daily budget is full ($12,000 left) and open cap is tight, F3 pair nets with 25% residual!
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
    const f3TightDailySized = Result.getOrThrow(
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
    // Sized down cleanly so gross stop risk (L + S) <= $2,500 remaining daily cap!
    expect(f3TightDailySized).toBeLessThan(85_000_000_000n)
    expect(f3TightDailySized).toBeGreaterThan(75_000_000_000n)

    // 8) Cross-layer agreement across entryCapacity, constrainAllocationCapitalByBracketRisk, and validateBracketRisk:
    //    Account at $100k ($0 loss: $11,250 open cap, $12,000 daily cap) holding $9,500 LONG NVDA (F1_DIR_SEMI):
    //    - Untagged / P2_MID opposing SHORT candidate gets only $1,750 open headroom (875 sh @ $2/sh stop).
    //    - Proven F1 opposing SHORT hedge candidate gets min(gross headroom = $2,500, open headroom = $7,000) = $2,500,
    //      capped by per-order 210bp ($2,100 -> 1,050 sh)!
    //    - Same-direction LONG candidate gets only $1,750 open headroom (~872 sh after fees).
    const longHeldPortfolio = makeEntryPortfolio({
      equityMicros: equity100k,
      dayStartEquityMicros: equity100k,
      highWaterEquityMicros: equity100k,
      maxDrawdownBpsFloor: 0,
      positions: [
        {
          symbol: 'NVDA',
          shares: 950n,
          markMicros: 100_000_000n,
          stopPriceMicros: 90_100_000n,
          stopLimitMicros: 90_000_000n, // ~$9,500 long stop risk ($1,750 open left; $2,500 daily left)
          profitLimitMicros: 120_000_000n,
        },
      ],
    })
    const capHedged = entryCapacity(
      {
        protocol: dormantV62Protocol as unknown as typeof candidateJevProtocolV61Document,
        portfolio: longHeldPortfolio,
      },
      {
        featureFlags: { xenonTripleRisk: true, xenonObservedRanking: false },
        symbolTags: { NVDA: 'F1_DIR_SEMI' },
      },
    )!
    const additionalLongShares = capHedged.availableSharesFor('LONG', 100_000_000n, 98_000_000n, 100_000_000n, true)
    const untaggedShortShares = capHedged.availableSharesFor('SHORT', 100_000_000n, 102_000_000n, 100_000_000n, false)
    const hedgedShortShares = capHedged.availableSharesFor('SHORT', 100_000_000n, 102_000_000n, 100_000_000n, true)
    expect(additionalLongShares).toBeLessThan(880n)
    expect(untaggedShortShares).toBe(additionalLongShares) // Unhedged SHORT gets NO netting!
    expect(hedgedShortShares).toBe(1_050n) // Proven F1 hedge SHORT gets full 210bp order cap ($2,100 <= $2,500 daily gross)!

    // Verify exact closed-form headroom matches evaluateV62DualRiskBudgets to the single micro!
    const exactHeadroom = v62AvailableRiskHeadroomMicros({
      held: {
        grossRiskMicros: 9_500_000_000n,
        hedgedLongRiskMicros: 9_500_000_000n,
        hedgedShortRiskMicros: 0n,
        unhedgedRiskMicros: 0n,
        nettedRiskMicros: 9_500_000_000n,
      },
      openLimitMicros: 11_250_000_000n,
      dailyLimitMicros: 20_000_000_000n,
      drawdownLimitMicros: 20_000_000_000n,
      candidateSide: 'SHORT',
      candidateHedgeEligible: true,
    })
    expect(exactHeadroom).toBe(7_000_000_000n) // $9,500 + 25% * $7,000 = $11,250 exact!
    expect(
      evaluateV62DualRiskBudgets({
        legs: [
          { side: 'LONG', riskMicros: 9_500_000_000n, hedgeEligible: true },
          { side: 'SHORT', riskMicros: exactHeadroom, hedgeEligible: true },
        ],
        openLimitMicros: 11_250_000_000n,
        dailyLimitMicros: 20_000_000_000n,
        drawdownLimitMicros: 20_000_000_000n,
      }).fits,
    ).toBe(true)
    expect(
      evaluateV62DualRiskBudgets({
        legs: [
          { side: 'LONG', riskMicros: 9_500_000_000n, hedgeEligible: true },
          { side: 'SHORT', riskMicros: exactHeadroom + 1n, hedgeEligible: true },
        ],
        openLimitMicros: 11_250_000_000n,
        dailyLimitMicros: 20_000_000_000n,
        drawdownLimitMicros: 20_000_000_000n,
      }).fits,
    ).toBe(false)

    // Verify evaluateEntryRiskBudget exposes directional breakdown under v62 without altering v61 shape.
    const evalV61 = Result.getOrThrow(
      evaluateEntryRiskBudget({
        positions: [longPos],
        openOrders: longOco,
        v60FeeAt: activeAt,
        protocol: 'bayn.jev.protocol.v61',
        budgets: tightOpenBudgets,
      }),
    )
    expect(evalV61.heldLongRiskMicros).toBeUndefined()
    const evalV62 = Result.getOrThrow(
      evaluateEntryRiskBudget({
        positions: [longPos],
        openOrders: longOco,
        v60FeeAt: activeAt,
        protocol: DORMANT_V62_SCHEMA_VERSION,
        budgets: tightOpenBudgets,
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
      readonly sessionFills?: readonly {
        readonly schemaVersion: 'bayn.fill.v2'
        readonly fillId: string
        readonly accountId: string
        readonly brokerOrderId: string
        readonly clientOrderId: string
        readonly intentId: string
        readonly symbol: string
        readonly side: OrderSide
        readonly quantityAtoms: string
        readonly priceAtoms: string
        readonly feeMicros: string
        readonly occurredAt: string
      }[]
      readonly orderObservedAt?: string
      readonly acceptedAtOverride?: string
      readonly tracker?: ReturnType<typeof makePartialFillObservationTracker>
    }) => {
      const intent = baseFixture.intent
      const submitEvent = acceptedSubmit(intent, 'broker-ord-v62', input.acceptedAtOverride ?? acceptedAtIso)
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
        observedAt: input.orderObservedAt ?? input.evaluatedAt,
      }
      const reconciliation: ReconciliationPassResult = {
        ...baseRec,
        brokerState: {
          ...baseRec.brokerState,
          orders: [openOrder],
        },
        ...(input.sessionFills !== undefined
          ? { sessionFills: input.sessionFills }
          : input.firstFillAt === undefined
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
      const stored = storedIntent(intent, IntentState.Acknowledged, input.acceptedAtOverride ?? acceptedAtIso)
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
          Effect.provideService(PartialFillObservationAnchors, input.tracker),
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

    // Scenario C (Defect 3 regression): order submitted at T+0 (resting expiry T+18s), first partially
    // fills at T+10s with missing sessionFills (undefined AND empty array).
    // Grace MUST anchor to first partial fill T+10s -> T+14s (never submission T+0s -> T+4s, never sliding forward!).
    const submitAtT0 = utcInstantFromEpochMillis(createdMs)
    const evalAtT10 = utcInstantFromEpochMillis(createdMs + 10_000)
    const evalAtT12Missing = utcInstantFromEpochMillis(createdMs + 12_000)
    const evalAtT13 = utcInstantFromEpochMillis(createdMs + 13_000)
    const evalAtT14 = utcInstantFromEpochMillis(createdMs + 14_000)
    const evalAtT16 = utcInstantFromEpochMillis(createdMs + 16_000)
    const evalAtT18 = utcInstantFromEpochMillis(createdMs + 18_000)
    const tracker = makePartialFillObservationTracker()

    // v61 control: immediate cancel on partial fill with missing sessionFills.
    expect(
      await runPendingStep({
        doc: v61Doc,
        evaluatedAt: evalAtT10,
        orderObservedAt: evalAtT10,
        acceptedAtOverride: submitAtT0,
        filledShares: 1n,
        tracker,
      }),
    ).toMatchObject({ _tag: 'Execute', action: 'CANCEL' })

    // v62 with sessionFills: undefined at T+10s -> WAITS with deadline T+14s (not immediate cancel at T+4s!).
    expect(
      await runPendingStep({
        doc: v62Doc,
        evaluatedAt: evalAtT10,
        orderObservedAt: evalAtT10,
        acceptedAtOverride: submitAtT0,
        filledShares: 1n,
        tracker,
      }),
    ).toMatchObject({
      _tag: 'Wait',
      waitReason: 'intent-nonterminal',
      entryExpiryDueAt: evalAtT14,
    })

    // v62 at T+12s with sessionFills: undefined still missing -> anchor stays pinned at T+10s (deadline stays T+14s, never slides to T+16s!).
    expect(
      await runPendingStep({
        doc: v62Doc,
        evaluatedAt: evalAtT12Missing,
        orderObservedAt: evalAtT12Missing,
        acceptedAtOverride: submitAtT0,
        filledShares: 1n,
        tracker,
      }),
    ).toMatchObject({
      _tag: 'Wait',
      waitReason: 'intent-nonterminal',
      entryExpiryDueAt: evalAtT14,
    })

    // v62 at T+12s with sessionFills: [] (fill not yet extracted) -> still anchored to T+10s (deadline T+14s).
    expect(
      await runPendingStep({
        doc: v62Doc,
        evaluatedAt: evalAtT12Missing,
        orderObservedAt: evalAtT12Missing,
        acceptedAtOverride: submitAtT0,
        filledShares: 1n,
        sessionFills: [],
        tracker,
      }),
    ).toMatchObject({
      _tag: 'Wait',
      waitReason: 'intent-nonterminal',
      entryExpiryDueAt: evalAtT14,
    })

    // v62 at T+14s with sessionFills still missing -> CANCELS cleanly after full 4s grace.
    expect(
      await runPendingStep({
        doc: v62Doc,
        evaluatedAt: evalAtT14,
        orderObservedAt: evalAtT14,
        acceptedAtOverride: submitAtT0,
        filledShares: 1n,
        tracker,
      }),
    ).toMatchObject({ _tag: 'Execute', action: 'CANCEL' })

    // Late-arriving sessionFills with an earlier occurredAt (T+9s) tightens the deadline to T+13s.
    const lateTracker = makePartialFillObservationTracker()
    expect(
      await runPendingStep({
        doc: v62Doc,
        evaluatedAt: evalAtT10,
        orderObservedAt: evalAtT10,
        acceptedAtOverride: submitAtT0,
        filledShares: 1n,
        tracker: lateTracker,
      }),
    ).toMatchObject({
      _tag: 'Wait',
      waitReason: 'intent-nonterminal',
      entryExpiryDueAt: evalAtT14,
    })
    const fillAtT9 = utcInstantFromEpochMillis(createdMs + 9_000)
    expect(
      await runPendingStep({
        doc: v62Doc,
        evaluatedAt: evalAtT12Missing,
        orderObservedAt: evalAtT12Missing,
        acceptedAtOverride: submitAtT0,
        filledShares: 1n,
        firstFillAt: fillAtT9,
        tracker: lateTracker,
      }),
    ).toMatchObject({
      _tag: 'Wait',
      waitReason: 'intent-nonterminal',
      entryExpiryDueAt: evalAtT13,
    })
    expect(
      await runPendingStep({
        doc: v62Doc,
        evaluatedAt: evalAtT13,
        orderObservedAt: evalAtT13,
        acceptedAtOverride: submitAtT0,
        filledShares: 1n,
        firstFillAt: fillAtT9,
        tracker: lateTracker,
      }),
    ).toMatchObject({ _tag: 'Execute', action: 'CANCEL' })

    // Resting expiry cap: first partial fill at T+16s caps deadline at resting expiry T+18s (not T+20s).
    const capTracker = makePartialFillObservationTracker()
    expect(
      await runPendingStep({
        doc: v62Doc,
        evaluatedAt: evalAtT16,
        orderObservedAt: evalAtT16,
        acceptedAtOverride: submitAtT0,
        filledShares: 1n,
        tracker: capTracker,
      }),
    ).toMatchObject({
      _tag: 'Wait',
      waitReason: 'intent-nonterminal',
      entryExpiryDueAt: evalAtT18,
    })
    expect(
      await runPendingStep({
        doc: v62Doc,
        evaluatedAt: evalAtT18,
        orderObservedAt: evalAtT18,
        acceptedAtOverride: submitAtT0,
        filledShares: 1n,
        tracker: capTracker,
      }),
    ).toMatchObject({ _tag: 'Execute', action: 'CANCEL' })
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

    // v61 closing pricing stays 100% unchanged (25 bp policy cap, no v62Plan or guarded override).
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
      guardedExitPolicy: undefined,
      v62Plan: undefined,
    })

    // P1 #6 Hook C: resolveProtocolEntryBracketProtection applies ATR14-scaled 8-35 bp collar under v62, static under v61.
    const samplePlan = {
      schemaVersion: 'bayn.jev-funded-exit-plan.v1' as const,
      levels: {
        symbol: 'NVDA',
        stopPriceMicros: '100000000',
        stopLimitPriceMicros: '99900000',
        profitLimitPriceMicros: '110000000',
      },
    } as never
    const v61Bracket = Result.getOrThrow(
      resolveProtocolEntryBracketProtection({
        protocol: 'bayn.jev.protocol.v61',
        symbol: 'NVDA',
        quantityAtoms: (10n * quantityScale).toString(),
        observedAt: activeAt,
        plan: samplePlan,
        atr14Bps: 40,
        displayedSpreadBps: 3,
      }),
    )
    expect(v61Bracket?.stopLimitPriceMicros).toBe('99900000')
    const v62Bracket = Result.getOrThrow(
      resolveProtocolEntryBracketProtection({
        protocol: DORMANT_V62_SCHEMA_VERSION,
        symbol: 'NVDA',
        quantityAtoms: (10n * quantityScale).toString(),
        observedAt: activeAt,
        plan: samplePlan,
        atr14Bps: 40, // ceil(40 * 0.75) = 30 bp -> $99.70
        displayedSpreadBps: 3,
      }),
    )
    expect(v62Bracket?.stopPriceMicros).toBe('100000000')
    expect(v62Bracket?.stopLimitPriceMicros).toBe('99700000')
  })

  test('P0 #2 + P1 #6A: v62 preserves 20 bp quote-only LIQUIDATION spread cap & snapshot maximumQuoteAgeMs, and rests PASSIVE_TIMED closes at midpoint', () => {
    const exitStartMs = Date.parse('2026-12-30T18:00:00.000Z')
    const exitStart = utcInstantFromEpochMillis(exitStartMs)
    const quoteEventAt = utcInstantFromEpochMillis(exitStartMs - 12_000) // 12s old quote (> 10s default, <= 15s snapshot manifest!)
    const makeQuoteOnlyLiquidationSnapshot = (bidPrice: number, askPrice: number) =>
      ({
        manifest: {
          observedAt: exitStart,
          maximumQuoteAgeMs: 15_000,
          feed: 'iex',
        },
        latestQuotes: {
          MU: {
            symbol: 'MU',
            bidPrice,
            askPrice,
            bidSize: 400,
            askSize: 400,
            eventAt: quoteEventAt,
            ingestedAt: quoteEventAt,
          },
        },
        trades: [],
        bars: [],
      }) as never

    // 14 bp IEX spread ($100.00 x $100.14) with 12s quote age under 15s manifest limit:
    const snap14bp = makeQuoteOnlyLiquidationSnapshot(100.0, 100.14)

    // 1) EOD flatten succeeds under v62 (NOT blocked by 5 bp tightSpreadThresholdBps or 10s clamp!).
    const eodPricing = resolveClosingPricingForProtocol({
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
    expect(eodPricing.guardedExitPolicy?.tightSpreadThresholdBps).toBe(20)
    const eodQuotes = Result.getOrThrow(
      adverseClosingQuotePrices(snap14bp, ['MU'], {
        positionSides: { MU: 'LONG' },
        urgency: eodPricing.v62Plan!.urgency,
        policy: eodPricing.guardedExitPolicy!,
      }),
    )
    expect(eodQuotes.bidPriceMicros['MU']).toBe('100000000')
    expect(eodQuotes.askPriceMicros['MU']).toBe('100140000')

    // 2) Stop-gap rescue succeeds under v62 on 14 bp quote-only LIQUIDATION snapshot!
    const rescuePricing = resolveClosingPricingForProtocol({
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
    expect(rescuePricing.v62Plan?.urgency).toBe('URGENT_CLOSE')
    const rescueQuotes = Result.getOrThrow(
      adverseClosingQuotePrices(snap14bp, ['MU'], {
        positionSides: { MU: 'SHORT' },
        urgency: rescuePricing.v62Plan!.urgency,
        policy: rescuePricing.guardedExitPolicy!,
      }),
    )
    expect(rescueQuotes.askPriceMicros['MU']).toBe('100140000')

    // 3) Wide 45 bp stub quote STILL fails closed with MISSING_VERIFIED_ANCHOR!
    const snap45bp = makeQuoteOnlyLiquidationSnapshot(100.0, 100.45)
    const wideResult = adverseClosingQuotePrices(snap45bp, ['MU'], {
      positionSides: { MU: 'LONG' },
      urgency: rescuePricing.v62Plan!.urgency,
      policy: rescuePricing.guardedExitPolicy!,
    })
    expect(Result.isFailure(wideResult)).toBe(true)

    // 4) Scheduled close in initial PASSIVE_TIMED window (step 0) actually submits at PASSIVE MIDPOINT ($100.07),
    //    NOT crossing the spread at $100.00 bid / $100.14 ask!
    const passivePricing = resolveClosingPricingForProtocol({
      protocol: DORMANT_V62_SCHEMA_VERSION,
      policyMaxAdverseSlippageBps: 25,
      exitTarget: {
        reason: JevExitReason.MaximumHold,
        observedAt: exitStart,
        evidence: { portfolio: { purpose: JevPurpose.Manage, profitExitRequested: false } } as never,
      },
      evaluatedAt: utcInstantFromEpochMillis(exitStartMs + 2_000),
      isEodFlatten: false,
    })
    expect(passivePricing.v62Plan?.urgency).toBe('PASSIVE_TIMED')
    expect(passivePricing.limitSlippageBps).toBe(0)

    const passiveLongQuotes = Result.getOrThrow(
      adverseClosingQuotePrices(snap14bp, ['MU'], {
        positionSides: { MU: 'LONG' },
        urgency: passivePricing.v62Plan!.urgency,
        policy: passivePricing.guardedExitPolicy!,
      }),
    )
    expect(passiveLongQuotes.bidPriceMicros['MU']).toBe('100070000') // exact midpoint!
    const passiveLongOrder = Result.getOrThrow(
      deriveExecutionIntentPricing({
        symbol: 'MU',
        side: OrderSide.Sell,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: 10n * quantityScale,
        referencePriceMicros: BigInt(passiveLongQuotes.bidPriceMicros['MU']!),
        limitSlippageBps: BigInt(passivePricing.limitSlippageBps),
      }),
    )
    expect(passiveLongOrder.expectedExecutionPriceMicros).toBe(100_070_000n) // rests passively at midpoint, not $100.00!

    const passiveShortQuotes = Result.getOrThrow(
      adverseClosingQuotePrices(snap14bp, ['MU'], {
        positionSides: { MU: 'SHORT' },
        urgency: passivePricing.v62Plan!.urgency,
        policy: passivePricing.guardedExitPolicy!,
      }),
    )
    expect(passiveShortQuotes.askPriceMicros['MU']).toBe('100070000')
    const passiveShortOrder = Result.getOrThrow(
      deriveExecutionIntentPricing({
        symbol: 'MU',
        side: OrderSide.Buy,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: 10n * quantityScale,
        referencePriceMicros: BigInt(passiveShortQuotes.askPriceMicros['MU']!),
        limitSlippageBps: BigInt(passivePricing.limitSlippageBps),
      }),
    )
    expect(passiveShortOrder.expectedExecutionPriceMicros).toBe(100_070_000n) // rests passively at midpoint, not $100.14!
  })

  test('P1 #3 + P1 #4 + P1 #5 + P1 #6B + P2 #8 + P2 #9: DB halt latch, lagging sessionFills, mixed 2-leg collar, evaluate 10s expiry, RecoveryFound anchor, and risk->jev layering', async () => {
    // 1) P1 #3: DB halt latch covers DAILY_LOSS_EXCEEDED and persists across equity recovery.
    expect(PRIOR_SESSION_HALT_DENIAL_REASONS).toEqual(['SESSION_DRAWDOWN_HALTED', 'DAILY_LOSS_EXCEEDED'])
    expect(
      submissionDenialReason({
        _tag: 'DailyLossLimitExceeded',
        limitMicros: '12000000000',
        observedMicros: '12000000000',
      }),
    ).toBe(SubmissionDenialReason.DailyLossLimitExceeded)
    const intentSmall = makeBracketIntent({
      symbol: 'MSFT',
      shares: 100n,
      entryLimitMicros: 100_000_000n,
      stopPriceMicros: 99_100_000n,
      stopLimitMicros: 99_000_000n,
      profitLimitMicros: 105_000_000n,
    })
    const recoveredSnap: ExecutionCapitalSnapshot = {
      account: makeAccount({ equityMicros: '103000000000', lastEquityMicros: equity100k }), // recovered +$3k above open!
      positions: [],
      openOrders: [],
    }
    const latchedAfterRecovery = validateExecutionCapitalLimits(
      v62Authority,
      v8Limits,
      intentSmall,
      recoveredSnap,
      (s) => priceSnapshot(s, intentSmall),
      makeLimitContext({
        dayStartEquityMicros: equity100k,
        peakEquityMicros: '103000000000',
        sessionDrawdown: { highWaterEquityMicros: '103000000000', maxDrawdownBpsFloor: 0, priorDenial: true },
      }),
    )
    expect(latchedAfterRecovery).toMatchObject({ _tag: 'Failure', failure: { _tag: 'SessionDrawdownHalted' } })

    // 2) P1 #5: Mixed 2-leg v62 basket (NVDA trade-anchored with wide 80 bp stub quote + MSFT tight-quoted 3 bp spread):
    //    NVDA MUST get 0 bp extra slippage, and MSFT MUST get 3 bp unpolluted by NVDA's wide 80 bp quote!
    const mixedTarget = {
      schemaVersion: 'bayn.jev-entry-target.v7',
      selectedSymbols: ['NVDA', 'MSFT'],
      evidence: {
        observation: {
          protocol: {
            ...candidateJevProtocolV61Document,
            schemaVersion: DORMANT_V62_SCHEMA_VERSION,
            maximumEntryLimitSlippageBps: 10,
          },
        },
      },
    } as never
    const perSymbolSlippage = resolveExecutionEntryLimitSlippageBpsBySymbol({
      documentMode: 'PAPER' as never,
      maxAdverseSlippageBps: 25,
      entryDecision: mixedTarget,
      tradeAnchoredDecisions: { NVDA: { admitted: true, entryLimitPriceMicros: '100050000' } as never },
      bidPriceMicros: { NVDA: '99500000', MSFT: '99985000' }, // NVDA has 55-80bp stub spread; MSFT has 3bp tight spread
      askPriceMicros: { NVDA: '100050000', MSFT: '100015000' },
    })
    expect(perSymbolSlippage).toEqual({ NVDA: 0, MSFT: 3 })
    expect(
      resolveExecutionEntryLimitSlippageBps({
        documentMode: 'PAPER' as never,
        maxAdverseSlippageBps: 25,
        entryDecision: mixedTarget,
        tradeAnchoredDecisions: { NVDA: { admitted: true, entryLimitPriceMicros: '100050000' } as never },
        bidPriceMicros: { NVDA: '99500000', MSFT: '99985000' },
        askPriceMicros: { NVDA: '100050000', MSFT: '100015000' },
      }),
    ).toBe(3) // Scalar fallback ALSO unpolluted by NVDA's wide stub spread!

    // 3) P1 #4 + P2 #8: Late T+10s partial fill with empty sessionFills gets full 4s grace (T+10s -> T+14s, NOT immediate cancel),
    //    fractional vs whole-second timestamp ordering is exact, and RecoveryFound at T+12s does NOT stretch resting TTL to T+30s!
    const baseFixture = await executionLifecycleFixture()
    const baseDoc = baseFixture.document
    const createdMs = Date.parse(baseDoc.createdAt)
    const cutoff = baseFixture.boundCycle.window.submissionCutoffAt
    const decisionExpiresAt = utcInstantFromEpochMillis(createdMs + 10_000)
    const v62Doc: ExecutionDecisionDocument = {
      ...baseDoc,
      strategyDecision:
        baseDoc.strategyDecision?.schemaVersion === 'bayn.jev-entry-target.v7'
          ? ({
              ...baseDoc.strategyDecision,
              evidence: {
                ...baseDoc.strategyDecision.evidence,
                observation: {
                  ...baseDoc.strategyDecision.evidence.observation,
                  protocol: {
                    ...baseDoc.strategyDecision.evidence.observation.protocol,
                    schemaVersion: DORMANT_V62_SCHEMA_VERSION,
                  },
                  manifest: {
                    ...baseDoc.strategyDecision.evidence.observation.manifest,
                    rangeEndAt: utcInstantFromEpochMillis(createdMs),
                  },
                },
              },
            } as unknown as NonNullable<ExecutionDecisionDocument['strategyDecision']>)
          : baseDoc.strategyDecision!,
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

    // P2 #8: RecoveryFound at T+12s must anchor to firstTransmitAt (or document.createdAt), NEVER T+12s + 18s = T+30s!
    const recoveryAtT12 = utcInstantFromEpochMillis(createdMs + 12_000)
    const restingAfterRecoveryNoFirstTransmit = effectiveRestingEntryOrderExpiresAt(v62Doc, cutoff, decisionExpiresAt, {
      latestSubmit: { eventType: MutationEventType.RecoveryFound, occurredAt: recoveryAtT12 },
    })
    expect(restingAfterRecoveryNoFirstTransmit).toBe(utcInstantFromEpochMillis(createdMs + 18_000))
    const restingAfterRecoveryWithFirstTransmit = effectiveRestingEntryOrderExpiresAt(
      v62Doc,
      cutoff,
      decisionExpiresAt,
      {
        latestSubmit: { eventType: MutationEventType.RecoveryFound, occurredAt: recoveryAtT12 },
        firstTransmitAt: utcInstantFromEpochMillis(createdMs + 1_000),
      },
    )
    expect(restingAfterRecoveryWithFirstTransmit).toBe(utcInstantFromEpochMillis(createdMs + 19_000))

    // P1 #4 Bug B: fractional vs whole-second ordering ('.' < 'Z' breaks raw string compare, compareIntradayInstants fixes it!).
    const restingAtT20 = utcInstantFromEpochMillis(createdMs + 20_000)
    const wholeSec = utcInstantFromEpochMillis(createdMs + 5_000).replace('.000Z', 'Z') // e.g. ...:07Z
    const fracSec = utcInstantFromEpochMillis(createdMs + 5_500) // e.g. ...:07.500Z
    const dueWithFractionalCompare = partialFillCancelDueAtForEntry({
      document: v62Doc,
      brokerOrderId: 'ord-frac',
      symbol: 'MSFT',
      orderObservedAt: utcInstantFromEpochMillis(createdMs + 6_000),
      sessionFills: [
        { brokerOrderId: 'ord-frac', symbol: 'MSFT', occurredAt: fracSec },
        { brokerOrderId: 'ord-frac', symbol: 'MSFT', occurredAt: wholeSec },
      ],
      restingExpiresAt: restingAtT20,
    })
    expect(dueWithFractionalCompare).toBe(utcInstantFromEpochMillis(createdMs + 9_000)) // anchored to wholeSec (T+5s) + 4s = T+9s!

    // P1 #4 Bug A: T+10s partial fill with empty sessionFills gets full 4s grace (T+10s -> T+14s), stays monotonic at T+12s, cancels at T+14s!
    const intent = baseFixture.intent
    const acceptedAtT0 = utcInstantFromEpochMillis(createdMs)
    const submitAtT0 = acceptedSubmit(intent, 'broker-ord-lagging-fills', acceptedAtT0)
    const stored = storedIntent(intent, IntentState.Acknowledged, acceptedAtT0)
    const laggingFillTracker = makePartialFillObservationTracker()
    const runLaggingPartialStep = (evaluatedAt: string) => {
      const baseRec = reconciliationResultAt(evaluatedAt)
      const openOrder = {
        schemaVersion: 'bayn.order.v3' as const,
        accountId: intent.accountId,
        brokerOrderId: submitAtT0.brokerOrderId!,
        clientOrderId: intent.clientOrderId,
        intentId: intent.intentId,
        symbol: intent.symbol,
        side: intent.side,
        orderType: intent.orderType,
        timeInForce: intent.timeInForce,
        quantityAtoms: intent.quantityAtoms,
        filledQuantityAtoms: (1n * quantityScale).toString(),
        limitPriceMicros: intent.limitPriceMicros,
        status: OrderStatus.PartiallyFilled,
        observedAt: evaluatedAt,
      }
      const reconciliation: ReconciliationPassResult = {
        ...baseRec,
        brokerState: { ...baseRec.brokerState, orders: [openOrder] },
        // sessionFills intentionally omitted/empty to simulate lagging fill extraction!
      }
      return Effect.runPromise(
        prepareMutationIntent(
          { accountId: intent.accountId, authorityGenerationHash: v62Doc.bindings.authorityGenerationHash },
          baseFixture.preparation,
          baseFixture.policy,
          baseFixture.boundCycle,
          v62Doc,
          Effect.succeed(reconciliation),
          true,
          false,
          {
            now: Effect.succeed(evaluatedAt),
            readFacts: () =>
              Effect.succeed({
                snapshot: {
                  contentHash: v62Doc.bindings.snapshotContentHash,
                  finalizedAt: v62Doc.bindings.snapshotFinalizedAt,
                },
                reconciliation,
                authority: baseRec.riskContext.authority!,
                evaluatedAt,
              }),
            restrictAuthority: () => Effect.void,
          },
        ).pipe(
          Effect.provideService(PartialFillObservationAnchors, laggingFillTracker),
          Effect.provideService(
            IntentStore,
            intentStoreFixture({
              ...noProtection,
              commit: () => Effect.succeed({ record: stored, deduplicated: true }),
              read: (id) => Effect.succeed(id === stored.intent.intentId ? Option.some(stored) : Option.none()),
            }),
          ),
          withFixtureMutationStore({
            latest: (id, op) =>
              Effect.succeed(id === intent.intentId && op === MutationOperation.Submit ? submitAtT0 : undefined),
          }),
        ),
      )
    }
    const evalT10 = utcInstantFromEpochMillis(createdMs + 10_000)
    const evalT12 = utcInstantFromEpochMillis(createdMs + 12_000)
    const evalT14 = utcInstantFromEpochMillis(createdMs + 14_000)
    expect(await runLaggingPartialStep(evalT10)).toMatchObject({
      _tag: 'Wait',
      waitReason: 'intent-nonterminal',
      entryExpiryDueAt: evalT14, // 4s grace from T+10s, NOT immediate cancel from T+0s + 4s!
    })
    expect(await runLaggingPartialStep(evalT12)).toMatchObject({
      _tag: 'Wait',
      waitReason: 'intent-nonterminal',
      entryExpiryDueAt: evalT14, // monotonic anchor retained at T+10s -> still T+14s!
    })
    expect(await runLaggingPartialStep(evalT14)).toMatchObject({
      _tag: 'Execute',
      action: 'CANCEL',
    })

    // 4) P1 #6 Hook B: evaluate() in src/risk/entry-evaluation.ts enforces 10s pre-submit TTL when state.protocolSchemaVersion is v62,
    //    while keeping v61 / omitted protocolSchemaVersion 100% byte-identical!
    const riskBinding0 = baseDoc.deltaRisk[0]!
    const state0 = riskBinding0.facts!.state
    const plannerOrders = baseFixture.document.plannerInput?.brokerState?.orders ?? []
    const fullState = { ...state0, orders: state0.orders === 'PLANNER' ? plannerOrders : state0.orders }
    const v61Eval = Result.getOrThrow(
      evaluate({
        intent: { ...baseFixture.intent, state: IntentState.Planned },
        state: fullState,
        policy: baseFixture.policy,
        proposedPositions: riskBinding0.facts!.proposedPositions,
      }),
    )
    const v62Eval = Result.getOrThrow(
      evaluate({
        intent: { ...baseFixture.intent, state: IntentState.Planned },
        state: { ...fullState, protocolSchemaVersion: DORMANT_V62_SCHEMA_VERSION },
        policy: baseFixture.policy,
        proposedPositions: riskBinding0.facts!.proposedPositions,
      }),
    )
    expect(v61Eval.decision.outcome).toBe(RiskOutcome.Approved)
    expect(v62Eval.decision.outcome).toBe(RiskOutcome.Approved)
    expect(Date.parse(v62Eval.decision.expiresAt) - Date.parse(fullState.evaluatedAt)).toBeLessThanOrEqual(10_000)
    expect(v61Eval.decision.decisionId).toBe(riskBinding0.evaluation.decision.decisionId)

    // 5) P2 #9: Verify zero src/risk/ -> src/jev/ back-edge in risk/exposure.ts and risk/v62-timing.ts!
    const exposureSrc = readFileSync(new URL('../risk/exposure.ts', import.meta.url), 'utf8')
    const timingSrc = readFileSync(new URL('../risk/v62-timing.ts', import.meta.url), 'utf8')
    expect(exposureSrc).not.toContain('../jev/')
    expect(timingSrc).not.toContain('../jev/')
  })

  test('v62 PASSIVE_TIMED closing urgency and guarded midpoint limit reach actual order construction while v61 stays urgent', async () => {
    const decodeFixtureCycle = Schema.decodeUnknownSync(AutonomousCycleSchema, strictParseOptions)
    const runWithConstruction = <A, E>(program: Effect.Effect<A, E, DecisionConstruction>) =>
      Effect.runPromise(
        program.pipe(
          Effect.provideService(DecisionConstruction, {
            observe: constructObserveShadowDecision,
            execution: constructExecutionDecision,
          }),
        ),
      )

    const native = nativeJevFixture(
      JevPurpose.Entry,
      undefined,
      'jev-native-test',
      fixtureRuntime.definition.parameters,
    )
    const managed = nativeJevFixture(
      JevPurpose.Manage,
      undefined,
      'jev-native-test',
      fixtureRuntime.definition.parameters,
    ).portfolio
    const fixtureAccountId = native.portfolio.brokerState.account.accountId
    const entryAt = native.query.observedAt
    const symbol = 'AAPL'
    const closeGenHash = 'b'.repeat(64)

    const makeQuoteMarket = (bidPrice: number, askPrice: number): IntradayMarketDataService => ({
      check: Effect.void,
      loadSnapshot: (query) =>
        Effect.sync(() => {
          const raw = makeJevMarketTestSnapshot(
            native.protocol,
            { ...query, archiveWatermarks: [] },
            { [symbol]: 0.02 },
            10,
          )
          return streamingFixtureFromRaw(
            {
              ...raw,
              quotes: raw.quotes.map((quote) => (quote.symbol === symbol ? { ...quote, bidPrice, askPrice } : quote)),
            },
            query,
          ).snapshot
        }),
      verifyReference: fixtureStreamingReference,
    })

    // 1) Direct adverseClosingQuotePrices regression on tight $100.00 x $100.04 quote (4 bp spread):
    //    - PASSIVE_TIMED LONG returns midpoint $100.02 in bidPriceMicros (leaving ask = $100.04).
    //    - PASSIVE_TIMED SHORT returns midpoint $100.02 in askPriceMicros (leaving bid = $100.00).
    //    - Omitted urgency (v61) and URGENT_CLOSE return raw $100.00 / $100.04.
    const tightMarket = makeQuoteMarket(100.0, 100.04)
    const {
      candidateEvidencePolicy: _dropCandidatePolicy,
      candidateSymbols: _dropCandidateSymbols,
      ...baseNativeQuery
    } = native.query
    const tightSnap = await Effect.runPromise(
      tightMarket.loadSnapshot({
        ...baseNativeQuery,
        symbols: [symbol],
        purpose: 'LIQUIDATION',
      } as never),
    )
    const passiveLong = Result.getOrThrow(
      adverseClosingQuotePrices(tightSnap, [symbol], {
        positionSides: { [symbol]: 'LONG' },
        urgency: 'PASSIVE_TIMED',
      }),
    )
    expect(passiveLong.bidPriceMicros[symbol]).toBe('100020000')
    expect(passiveLong.askPriceMicros[symbol]).toBe('100040000')

    const passiveShort = Result.getOrThrow(
      adverseClosingQuotePrices(tightSnap, [symbol], {
        positionSides: { [symbol]: 'SHORT' },
        urgency: 'PASSIVE_TIMED',
      }),
    )
    expect(passiveShort.bidPriceMicros[symbol]).toBe('100000000')
    expect(passiveShort.askPriceMicros[symbol]).toBe('100020000')

    const urgentControl = Result.getOrThrow(
      adverseClosingQuotePrices(tightSnap, [symbol], {
        positionSides: { [symbol]: 'LONG' },
        urgency: 'URGENT_CLOSE',
      }),
    )
    expect(urgentControl.bidPriceMicros[symbol]).toBe('100000000')
    expect(urgentControl.askPriceMicros[symbol]).toBe('100040000')

    const v61Default = Result.getOrThrow(
      adverseClosingQuotePrices(tightSnap, [symbol], {
        positionSides: { [symbol]: 'LONG' },
      }),
    )
    expect(v61Default).toEqual(urgentControl)

    // 2) End-to-end prepareClosingExecutionCycleDecision -> readPreparedExecutionIntents regression:
    const makeEmptyFacts = (observedAt: string): ReconciliationPassResult => {
      const source = native.portfolio.brokerState
      const state = {
        ...source,
        account: { ...source.account, observedAt },
        positions: [],
        positionsObservedAt: observedAt,
        orders: [],
        ordersObservedAt: observedAt,
      }
      const hash = Result.getOrThrow(reconciledStateHash(state))
      const reconciliation = {
        ...source.reconciliation,
        reconciledAt: observedAt,
        expectedHash: hash,
        observedHash: hash,
      }
      return {
        report: {
          reconciliation,
          metrics: {
            brokerPollAgeMs: 0,
            oldestUnknownMutationAgeMs: 0,
            cashDifferenceMicros: '0',
            positionDifferenceMicros: '0',
            equityDifferenceMicros: '0',
            accountingExact: true,
            discrepancyCount: 0,
          },
        },
        brokerState: { ...state, reconciliation },
        riskContext: {
          tradingDate: native.query.sessionDate,
          authority: {
            schemaVersion: 'bayn.paper-authority.v1',
            generationHash: closeGenHash,
            maximum: Authority.Execution,
            effective: Authority.Execution,
            kill: KillState.Clear,
            version: 1,
            updatedAt: observedAt,
          },
          authorityObservedAt: observedAt,
          unknownMutationCount: 0,
          dailyTradedNotionalMicros: '0',
          dayStartEquityMicros: state.account.equityMicros,
          peakEquityMicros: state.account.equityMicros,
        },
      }
    }

    const makeHeldFacts = (observedAt: string, quantityAtoms: string): ReconciliationPassResult => {
      const source = managed.brokerState
      const qty = BigInt(quantityAtoms)
      const mark = 100_020_000n
      const marketValueMicros = ((qty * mark) / quantityScale).toString()
      const state = {
        ...source,
        account: { ...source.account, observedAt },
        positions: [
          {
            schemaVersion: 'bayn.position.v2' as const,
            accountId: fixtureAccountId,
            symbol,
            quantityAtoms,
            averageEntryPriceMicros: mark.toString(),
            costBasisMicros: marketValueMicros,
            marketPriceMicros: mark.toString(),
            marketValueMicros,
            unrealizedPnlMicros: '0',
            observedAt,
          },
        ],
        positionsObservedAt: observedAt,
        orders: [],
        ordersObservedAt: observedAt,
      }
      const hash = Result.getOrThrow(reconciledStateHash(state))
      const reconciliation = {
        ...source.reconciliation,
        reconciledAt: observedAt,
        expectedHash: hash,
        observedHash: hash,
      }
      return {
        report: {
          reconciliation,
          metrics: {
            brokerPollAgeMs: 0,
            oldestUnknownMutationAgeMs: 0,
            cashDifferenceMicros: '0',
            positionDifferenceMicros: '0',
            equityDifferenceMicros: '0',
            accountingExact: true,
            discrepancyCount: 0,
          },
        },
        brokerState: { ...state, reconciliation },
        riskContext: {
          tradingDate: native.query.sessionDate,
          authority: {
            schemaVersion: 'bayn.paper-authority.v1',
            generationHash: closeGenHash,
            maximum: Authority.Execution,
            effective: Authority.Execution,
            kill: KillState.Clear,
            version: 1,
            updatedAt: observedAt,
          },
          authorityObservedAt: observedAt,
          unknownMutationCount: 0,
          dailyTradedNotionalMicros: '0',
          dayStartEquityMicros: state.account.equityMicros,
          peakEquityMicros: state.account.equityMicros,
        },
      }
    }

    const baseEntryMarket: IntradayMarketDataService = {
      check: Effect.void,
      loadSnapshot: (query) =>
        Effect.sync(
          () =>
            streamingFixtureFromRaw(
              makeJevMarketTestSnapshot(native.protocol, { ...query, archiveWatermarks: [] }, { [symbol]: 0.02 }, 10),
              query,
            ).snapshot,
        ),
      verifyReference: fixtureStreamingReference,
    }
    const baseInput = {
      accountId: fixtureAccountId,
      authorityGenerationHash: closeGenHash,
      pollIntervalMs: 30_000,
      reconciliationIntervalMs: 30_000,
      reconciliationPassTimeoutMs: 30_000,
      strategy: fixtureRuntime,
      intradayMarketData: baseEntryMarket,
    }
    const basePrep = Result.getOrThrow(prepareObserveStartup(baseInput))
    const basePolicy = await runWithConstruction(
      Effect.fromResult(strategyExecutionRiskPolicy(fixtureAccountId, fixtureRuntime)),
    )
    const unused = Effect.die(new Error('Unexpected fixture I/O'))
    const broker: BrokerReadShape = {
      ...longEntryBrokerReads(native.portfolio.brokerState.account, entryAt),
      positions: unused,
      orders: () => unused,
      orderById: () => unused,
      orderByClientId: () => unused,
      feeActivities: () => unused,
      fillActivities: () => unused,
      marketCalendar: () =>
        Effect.succeed({
          value: native.query.calendar,
          evidence: {
            requestId: 'fixture',
            status: 200,
            contentHash: 'f'.repeat(64),
            observedAt: entryAt,
          },
        }),
    }
    const entryCycle = decodeFixtureCycle({
      ...native.draft,
      state: CycleState.Active,
      bindings: {},
      stateVersion: 1,
      createdAt: entryAt,
      updatedAt: entryAt,
    })
    const entryDocument = await runWithConstruction(
      atTestTime(Date.parse(entryAt), () =>
        buildMutationShadowCycleDecision({
          authorityGenerationHash: closeGenHash,
          cycle: entryCycle,
          executionModel: basePrep.executionModel,
          policy: basePolicy,
          reconcile: Effect.succeed(makeEmptyFacts(entryAt)),
          strategy: fixtureRuntime,
          intradayMarketData: baseEntryMarket,
        }),
      ).pipe(
        Effect.provideService(BrokerRead, broker),
        Effect.provideService(CandidateObservationStore, {
          record: () => Effect.void,
          latestJevWindowEnd: () => Effect.succeed(Option.none()),
        }),
        Effect.provideService(JevBatchStore, {
          read: () => unused,
          pending: () => Effect.succeed([]),
          begin: ({ plan }) =>
            Clock.currentTimeMillis.pipe(
              Effect.map((now) => ({
                plan,
                dispatches: [],
                result: nativeJevBatchResult(plan, new Date(now).toISOString(), (s) => s === symbol),
              })),
            ),
          complete: () => unused,
          finish: () => unused,
        }),
        Effect.provideService(JevEvaluationStore, {
          read: () => unused,
          recordAll: () => unused,
          abandon: () => unused,
        }),
        Effect.provide(entryInferenceFixtureLayer),
        Effect.provideService(JevClient, entryProviderFixture({ evaluate: () => unused })),
        Effect.provideService(JevPositionStore, { read: () => unused }),
        Effect.provide(TestClock.layer()),
      ),
    )

    const v62RuntimeProtocol = Object.freeze({
      ...fixtureRuntime.definition.parameters,
      schemaVersion: DORMANT_V62_SCHEMA_VERSION,
    })
    const v62Provenance = Result.getOrThrow(
      makeRuntimeProvenanceResult({
        sourceRevision: fixtureRuntime.provenance.sourceRevision,
        image: fixtureRuntime.provenance.image,
        strategy: {
          name: 'jev',
          behaviorHash: jevBehaviorHashForProtocol(fixtureRuntime.definition.parameters),
          parameterHash: Result.getOrThrow(canonicalHashV1Result(v62RuntimeProtocol)),
          parameterSchemaVersion: DORMANT_V62_SCHEMA_VERSION,
        },
      }),
    )
    const v62Strategy = makeJevStrategyRuntime(
      v62RuntimeProtocol as unknown as typeof fixtureRuntime.definition.parameters,
      v62Provenance,
    )
    const v62StrategyInput = {
      ...baseInput,
      strategy: v62Strategy,
      intradayMarketData: tightMarket,
    }
    const v62Prep = {
      ...basePrep,
      strategyProtocolHash: Result.getOrThrow(makeStrategyProtocolHashResult(v62Provenance.strategy)),
    }
    const { cycleId: _v61CycleId, ...baseIdentityMaterial } = entryCycle.identity
    const v62IdentityMaterial = {
      ...baseIdentityMaterial,
      strategyProtocolHash: v62Prep.strategyProtocolHash,
    }
    const v62BoundCycle = decodeFixtureCycle({
      ...entryCycle,
      identity: {
        ...v62IdentityMaterial,
        cycleId: Result.getOrThrow(canonicalHashV1Result(v62IdentityMaterial)),
      },
      bindings: { snapshotId: entryDocument.bindings.snapshotId, decisionHash: entryDocument.contentHash },
      stateVersion: 2,
      updatedAt: entryDocument.createdAt,
    })
    const v61BoundCycle = decodeFixtureCycle({
      ...entryCycle,
      bindings: { snapshotId: entryDocument.bindings.snapshotId, decisionHash: entryDocument.contentHash },
      stateVersion: 2,
      updatedAt: entryDocument.createdAt,
    })

    const entryTarget = entryDocument.strategyDecision!
    if (entryTarget.schemaVersion !== 'bayn.jev-entry-target.v7') {
      throw new Error(`expected bayn.jev-entry-target.v7, got ${entryTarget.schemaVersion}`)
    }
    const entryPlan = entryTarget.exitPolicy.plans[symbol]!
    const entryHoldMinutes = entryPlan.levels.maximumHoldingMinutes ?? entryTarget.exitPolicy.maximumHoldingMinutes
    const entryFillAt = entryDocument.createdAt
    const entryIntentId = entryDocument.orderedIntentIds[0]!
    const protectionIntentId = 'a'.repeat(64)
    const entryPrice = entryDocument.deltaRisk[0]!.limitPriceMicros

    // 2) Full v61 control via real constructExecutionDecision -> readPreparedExecutionIntents:
    const runRealV61Close = async () => {
      const minHoldDueMs = Date.parse(entryFillAt) + entryHoldMinutes * 60_000
      const closeAtMs = minHoldDueMs + 5_000
      const exitObservedAt = utcInstantFromEpochMillis(closeAtMs)
      const baseFacts = makeHeldFacts(exitObservedAt, (10n * quantityScale).toString())
      const absQty = (10n * quantityScale).toString()
      const entryOrder = {
        schemaVersion: 'bayn.order.v3' as const,
        accountId: fixtureAccountId,
        brokerOrderId: 'entry-order-1',
        clientOrderId: 'entry-client-1',
        intentId: entryIntentId,
        symbol,
        side: OrderSide.Buy,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: absQty,
        filledQuantityAtoms: absQty,
        limitPriceMicros: entryPrice,
        status: OrderStatus.Filled,
        observedAt: exitObservedAt,
      }
      const stopLeg = {
        schemaVersion: 'bayn.order.v3' as const,
        accountId: fixtureAccountId,
        brokerOrderId: 'prot-leg-1',
        clientOrderId: 'prot-leg-1-client',
        intentId: protectionIntentId,
        symbol,
        side: OrderSide.Sell,
        orderType: OrderType.StopLimit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: absQty,
        filledQuantityAtoms: '0',
        stopPriceMicros: entryPlan.levels.stopPriceMicros,
        limitPriceMicros: entryPlan.levels.stopLimitPriceMicros,
        status: OrderStatus.New,
        observedAt: exitObservedAt,
      }
      const profitLeg = {
        schemaVersion: 'bayn.order.v3' as const,
        accountId: fixtureAccountId,
        brokerOrderId: 'prot-leg-2',
        clientOrderId: 'prot-leg-2-client',
        intentId: protectionIntentId,
        symbol,
        side: OrderSide.Sell,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: absQty,
        filledQuantityAtoms: '0',
        limitPriceMicros: entryPlan.levels.profitLimitPriceMicros,
        status: OrderStatus.Canceled,
        observedAt: exitObservedAt,
      }
      const exitBrokerStateBase = {
        ...baseFacts.brokerState,
        orders: [entryOrder, profitLeg, stopLeg].sort((a, b) => (a.brokerOrderId < b.brokerOrderId ? -1 : 1)),
        ordersObservedAt: exitObservedAt,
      }
      const exitBrokerHash = Result.getOrThrow(reconciledStateHash(exitBrokerStateBase))
      const exitBrokerState = {
        ...exitBrokerStateBase,
        reconciliation: {
          ...exitBrokerStateBase.reconciliation,
          expectedHash: exitBrokerHash,
          observedHash: exitBrokerHash,
        },
      }
      const portfolio = Result.getOrThrow(
        decodeJevPortfolio({
          purpose: JevPurpose.Manage,
          entryDecisionHash: entryDocument.contentHash,
          exitPolicy: entryTarget.exitPolicy,
          brokerState: exitBrokerState,
          protectionIntentIds: [protectionIntentId],
          entryIntentIds: [entryIntentId],
          entryFills: [
            {
              schemaVersion: 'bayn.fill.v2',
              accountId: fixtureAccountId,
              fillId: 'fill-1',
              brokerOrderId: 'entry-order-1',
              clientOrderId: 'entry-client-1',
              intentId: entryIntentId,
              symbol,
              side: OrderSide.Buy,
              quantityAtoms: absQty,
              priceAtoms: String(BigInt(entryPrice) * 1000n),
              feeMicros: '0',
              occurredAt: entryFillAt,
            },
          ],
          entryInventoryDebit: { quantityAtoms: '0', costBasisMicros: '0' },
          protectionDisposals: { quantityAtoms: '0', costBasisMicros: '0' },
          exitRequestedAt: null,
          profitExitRequested: false,
        }),
      )
      const exitTarget = Result.getOrThrow(
        decideJevExit({
          cycleId: v61BoundCycle.identity.cycleId,
          sessionDate: v61BoundCycle.identity.executionSessionDate,
          protocol: fixtureRuntime.definition.parameters,
          portfolio,
          observedAt: exitObservedAt,
          trigger: { reason: JevExitReason.MaximumHold },
        }),
      )
      const res = await runWithConstruction(
        atTestTime(closeAtMs, () =>
          prepareClosingExecutionCycleDecision({
            input: { ...baseInput, intradayMarketData: tightMarket },
            preparation: basePrep,
            policy: basePolicy,
            cycle: v61BoundCycle,
            entryDocument,
            closeExpiresAt: v61BoundCycle.window.executionCloseAt,
            exitTarget,
            reconcile: currentUtcInstant.pipe(Effect.map((now) => makeHeldFacts(now, absQty))),
          }),
        ).pipe(Effect.provide(entryInferenceFixtureLayer), Effect.provide(TestClock.layer())),
      )
      const [preparedIntent] = await Effect.runPromise(
        readPreparedExecutionIntents(res.document).pipe(
          Effect.provideService(
            IntentStore,
            intentStoreFixture({
              ...noProtection,
              read: () => Effect.succeed(Option.none()),
            }),
          ),
          withFixtureMutationStore({
            latest: () => Effect.as(Effect.void, undefined),
          }),
        ),
      )
      return { document: res.document, intent: preparedIntent!.intent, exitTarget }
    }

    const v61Long = await runRealV61Close()
    expect(basePolicy.maxAdverseSlippageBps).toBe(10)
    expect(v61Long.document.closeLimitSlippageBps).toBe(10)
    expect(v61Long.document.targetPlan.targets[0]?.referencePriceMicros).toBe('100000000')
    expect(v61Long.document.deltaRisk[0]?.limitPriceMicros).toBe('99900000')
    expect(v61Long.intent.side).toBe(OrderSide.Sell)
    expect(v61Long.intent.limitPriceMicros).toBe('99900000')

    // 3) End-to-end v62 closing order construction (keeping v62 strictly dormant / unregistered in protocol-registry.ts):
    //    Captures the exact ExecutionDecisionInput built by prepareClosingExecutionCycleDecision (REAL planTargets,
    //    REAL reduceRiskInputs / deriveExecutionIntentPricing, REAL executionMarketData & decisionMarketDataRows)
    //    and constructs the real Intent via planExecutionIntent!
    const runV62CloseCapture = async (params: {
      readonly quantityAtoms: string
      readonly exitReason: JevExitReason.MaximumHold | JevExitReason.ProtectionReleased | JevExitReason.ProtectiveStop
      readonly elapsedMs: number
      readonly atMs?: number
    }) => {
      const minHoldDueMs = Date.parse(entryFillAt) + entryHoldMinutes * 60_000
      const closeAtMs = params.atMs ?? minHoldDueMs + params.elapsedMs + 5_000
      const exitObservedAt = utcInstantFromEpochMillis(closeAtMs - params.elapsedMs)
      const exitTarget = {
        schemaVersion: 'bayn.jev-exit-target.v5' as const,
        strategyName: 'jev' as const,
        cycleId: v62BoundCycle.identity.cycleId,
        entryDecisionHash: entryDocument.contentHash,
        sessionDate: v62BoundCycle.identity.executionSessionDate,
        symbols: [symbol],
        targetWeights: { [symbol]: 0 as const },
        reason: params.exitReason,
        observedAt: exitObservedAt,
        commitDeadlineAt: utcInstantFromEpochMillis(closeAtMs + 60_000),
        evidence: {
          cycleId: v62BoundCycle.identity.cycleId,
          sessionDate: v62BoundCycle.identity.executionSessionDate,
          protocol: v62RuntimeProtocol,
          portfolio: {
            ...v61Long.exitTarget.evidence.portfolio,
            profitExitRequested: false,
            exitRequestedAt: params.exitReason === JevExitReason.ProtectionReleased ? exitObservedAt : null,
          },
          observedAt: exitObservedAt,
          trigger: { reason: params.exitReason },
        },
      }
      let capturedInput: ExecutionDecisionInput | undefined
      const capturingConstruction: DecisionConstructionShape = {
        observe: constructObserveShadowDecision,
        execution: (input) => {
          capturedInput = input
          return Effect.succeed({
            ...v61Long.document,
            closeLimitSlippageBps: input.closeLimitSlippageBps,
            targetPlan: input.targetPlan,
          } as ExecutionDecisionDocument)
        },
      }
      await Effect.runPromise(
        atTestTime(closeAtMs, () =>
          prepareClosingExecutionCycleDecision({
            input: v62StrategyInput,
            preparation: v62Prep,
            policy: basePolicy,
            cycle: v62BoundCycle,
            entryDocument,
            closeExpiresAt: v62BoundCycle.window.executionCloseAt,
            exitTarget: exitTarget as never,
            reconcile: currentUtcInstant.pipe(Effect.map((now) => makeHeldFacts(now, params.quantityAtoms))),
          }),
        ).pipe(
          Effect.provideService(DecisionConstruction, capturingConstruction),
          Effect.provide(entryInferenceFixtureLayer),
          Effect.provide(TestClock.layer()),
        ),
      )
      if (capturedInput === undefined) throw new Error('expected closing.ts to invoke DecisionConstruction.execution')
      const targetIntent = capturedInput.targetPlan.intentTargets[0]!
      const plannedTarget = capturedInput.targetPlan.targets[0]!
      const riskInput = capturedInput.riskInputs[0]!
      const slippageBps = capturedInput.closeLimitSlippageBps ?? 0
      const reproducedPricing = Result.getOrThrow(
        deriveExecutionIntentPricing({
          symbol: targetIntent.symbol,
          side: targetIntent.side,
          orderType: targetIntent.orderType,
          timeInForce: targetIntent.timeInForce,
          quantityAtoms: BigInt(targetIntent.quantityAtoms),
          referencePriceMicros: BigInt(plannedTarget.referencePriceMicros),
          limitSlippageBps: BigInt(slippageBps),
        }),
      )
      expect(reproducedPricing.expectedExecutionPriceMicros.toString()).toBe(riskInput.limitPriceMicros)
      expect(reproducedPricing.notionalLimitMicros.toString()).toBe(riskInput.notionalLimitMicros)
      const authorityState: AuthorityState = {
        schemaVersion: 'bayn.paper-authority.v1',
        generationHash: closeGenHash,
        maximum: Authority.Execution,
        effective: Authority.Execution,
        kill: KillState.Clear,
        version: 1,
        updatedAt: capturedInput.plannerInput.observedAt,
      }
      const intent = await Effect.runPromise(
        planExecutionIntent(
          {
            schemaVersion: intentPlanSchemaVersion,
            ...targetIntent,
            notionalLimitMicros: riskInput.notionalLimitMicros,
            limitPriceMicros: riskInput.limitPriceMicros,
            createdAt: capturedInput.plannerInput.observedAt,
          },
          { authority: authorityState },
        ),
      )
      return { capturedInput, plannedTarget, riskInput, intent, exitTarget }
    }

    // v62 LONG scheduled close (step 0, elapsed = 0ms): sells at midpoint $100.02 (NOT raw bid $100.00)!
    const v62LongStep0 = await runV62CloseCapture({
      quantityAtoms: (10n * quantityScale).toString(),
      exitReason: JevExitReason.MaximumHold,
      elapsedMs: 0,
    })
    expect(v62LongStep0.capturedInput.closeLimitSlippageBps).toBe(0)
    expect(v62LongStep0.plannedTarget.referencePriceMicros).toBe('100020000')
    expect(v62LongStep0.riskInput.limitPriceMicros).toBe('100020000')
    expect(v62LongStep0.intent.side).toBe(OrderSide.Sell)
    expect(v62LongStep0.intent.limitPriceMicros).toBe('100020000')

    // v62 SHORT scheduled close (step 0, elapsed = 0ms): covers at midpoint $100.02 (NOT raw ask $100.04)!
    const v62ShortStep0 = await runV62CloseCapture({
      quantityAtoms: (-10n * quantityScale).toString(),
      exitReason: JevExitReason.MaximumHold,
      elapsedMs: 0,
    })
    expect(v62ShortStep0.capturedInput.closeLimitSlippageBps).toBe(0)
    expect(v62ShortStep0.plannedTarget.referencePriceMicros).toBe('100020000')
    expect(v62ShortStep0.riskInput.limitPriceMicros).toBe('100020000')
    expect(v62ShortStep0.intent.side).toBe(OrderSide.Buy)
    expect(v62ShortStep0.intent.limitPriceMicros).toBe('100020000')

    // v62 step 1 (elapsed = 12s): PASSIVE_TIMED midpoint $100.02 with 3 bp slippage -> SELL $99.99!
    const v62LongStep1 = await runV62CloseCapture({
      quantityAtoms: (10n * quantityScale).toString(),
      exitReason: JevExitReason.MaximumHold,
      elapsedMs: 12_000,
    })
    expect(v62LongStep1.capturedInput.closeLimitSlippageBps).toBe(3)
    expect(v62LongStep1.plannedTarget.referencePriceMicros).toBe('100020000')
    expect(v62LongStep1.intent.limitPriceMicros).toBe('99990000')

    // v62 step 3 (elapsed = 35s): escalates to URGENT_CLOSE at raw bid $100.00 (15 bp capped by policy 10 bp) -> SELL $99.90!
    const v62LongStep3 = await runV62CloseCapture({
      quantityAtoms: (10n * quantityScale).toString(),
      exitReason: JevExitReason.MaximumHold,
      elapsedMs: 35_000,
    })
    expect(v62LongStep3.capturedInput.closeLimitSlippageBps).toBe(10)
    expect(v62LongStep3.plannedTarget.referencePriceMicros).toBe('100000000')
    expect(v62LongStep3.intent.limitPriceMicros).toBe('99900000')

    // v62 stop-gap rescue: URGENT_CLOSE at raw bid $100.00 (25 bp rescue collar capped by policy 10 bp) -> SELL $99.90!
    const v62StopRescue = await runV62CloseCapture({
      quantityAtoms: (10n * quantityScale).toString(),
      exitReason: JevExitReason.ProtectiveStop,
      elapsedMs: 0,
    })
    expect(v62StopRescue.capturedInput.closeLimitSlippageBps).toBe(10)
    expect(v62StopRescue.plannedTarget.referencePriceMicros).toBe('100000000')
    expect(v62StopRescue.intent.limitPriceMicros).toBe('99900000')

    // v62 non-profit ProtectionReleased rescue: URGENT_CLOSE at raw bid $100.00 (25 bp capped by policy 10 bp) -> SELL $99.90!
    const v62Rescue = await runV62CloseCapture({
      quantityAtoms: (10n * quantityScale).toString(),
      exitReason: JevExitReason.ProtectionReleased,
      elapsedMs: 0,
    })
    expect(v62Rescue.capturedInput.closeLimitSlippageBps).toBe(10)
    expect(v62Rescue.plannedTarget.referencePriceMicros).toBe('100000000')
    expect(v62Rescue.intent.limitPriceMicros).toBe('99900000')

    // v62 EOD flatten: URGENT_CLOSE at raw bid $100.00 (25 bp capped by policy 10 bp) -> SELL $99.90!
    const eodCloseMs =
      Date.parse(v62BoundCycle.window.executionCloseAt) -
      v62Strategy.definition.parameters.flattenBeforeCloseMinutes * 60_000 +
      2_000
    const v62EodFlatten = await runV62CloseCapture({
      quantityAtoms: (10n * quantityScale).toString(),
      exitReason: JevExitReason.MaximumHold,
      elapsedMs: 0,
      atMs: eodCloseMs,
    })
    expect(v62EodFlatten.capturedInput.closeLimitSlippageBps).toBe(10)
    expect(v62EodFlatten.plannedTarget.referencePriceMicros).toBe('100000000')
    expect(v62EodFlatten.intent.limitPriceMicros).toBe('99900000')

    // 4) Durable contract verification regression (quoteBoundLiquidationSnapshotIssues):
    const makeVerificationMaterial = (
      captured: Awaited<ReturnType<typeof runV62CloseCapture>>,
      protocolOverride?: typeof v62RuntimeProtocol | typeof fixtureRuntime.definition.parameters,
      priceOverride?: {
        readonly bidPriceMicros: Readonly<Record<string, string>>
        readonly askPriceMicros: Readonly<Record<string, string>>
        readonly priceMicros: Readonly<Record<string, string>>
      },
    ) => {
      const binding = captured.capturedInput.executionMarketData!
      if (!isSnapshotExecutionMarketDataBinding(binding)) {
        throw new Error('expected snapshot execution market-data binding')
      }
      return {
        binding,
        material: {
          createdAt: captured.capturedInput.plannerInput.observedAt,
          executionSession: captured.capturedInput.executionSession,
          riskPolicy: captured.capturedInput.policy,
          strategyDecision: {
            ...captured.exitTarget,
            evidence: {
              ...captured.exitTarget.evidence,
              protocol: protocolOverride ?? v62RuntimeProtocol,
            },
          },
          decisionMarketDataRows: captured.capturedInput.decisionMarketDataRows,
          plannerInput:
            priceOverride === undefined
              ? captured.capturedInput.plannerInput
              : {
                  ...captured.capturedInput.plannerInput,
                  referencePrices: {
                    ...captured.capturedInput.plannerInput.referencePrices,
                    ...priceOverride,
                  },
                },
        } as unknown as Parameters<typeof quoteBoundLiquidationSnapshotIssues>[0],
      }
    }

    // Valid: v62 LONG passive midpoint ($100.02 / $100.04) and v62 SHORT passive midpoint ($100.00 / $100.02).
    const longMat = makeVerificationMaterial(v62LongStep0)
    expect(quoteBoundLiquidationSnapshotIssues(longMat.material, longMat.binding)).toEqual([])
    const shortMat = makeVerificationMaterial(v62ShortStep0)
    expect(quoteBoundLiquidationSnapshotIssues(shortMat.material, shortMat.binding)).toEqual([])

    // Invalid: v62 PASSIVE_TIMED claiming raw bid ($100.00) instead of passive midpoint ($100.02).
    const v62RawBidMat = makeVerificationMaterial(v62LongStep0, v62RuntimeProtocol, {
      bidPriceMicros: { [symbol]: '100000000' },
      askPriceMicros: { [symbol]: '100040000' },
      priceMicros: { [symbol]: '100040000' },
    })
    expect(quoteBoundLiquidationSnapshotIssues(v62RawBidMat.material, v62RawBidMat.binding).length).toBeGreaterThan(0)

    // Invalid: v61 claiming passive midpoint ($100.02) instead of raw bid ($100.00).
    const v61PassiveMat = makeVerificationMaterial(v62LongStep0, fixtureRuntime.definition.parameters)
    expect(quoteBoundLiquidationSnapshotIssues(v61PassiveMat.material, v61PassiveMat.binding).length).toBeGreaterThan(0)
  })

  test('v62 passive close construction and verification match across Webull MQTT anchors and supplemental ENTRY_PRICING retries', async () => {
    const WEBULL_TOPIC = 'dorvud.webull.raw.v1'
    const SESSION_ID = '55555555-5555-4555-8555-555555555555'
    const encodeVarint = (value: number | bigint): number[] => {
      let remaining = BigInt(value)
      const out: number[] = []
      while (remaining >= 0x80n) {
        out.push(Number((remaining & 0x7fn) | 0x80n))
        remaining >>= 7n
      }
      out.push(Number(remaining))
      return out
    }
    const pbBytes = (fieldNumber: number, payload: Uint8Array): Buffer =>
      Buffer.concat([
        Buffer.from(encodeVarint((fieldNumber << 3) | 2)),
        Buffer.from(encodeVarint(payload.byteLength)),
        Buffer.from(payload),
      ])
    const pbString = (fieldNumber: number, value: string): Buffer => pbBytes(fieldNumber, Buffer.from(value, 'utf-8'))
    const makeMqttRecord = (input: {
      readonly offset: string
      readonly topic: 'tick' | 'quote'
      readonly symbol: string
      readonly providerMessageAtMs: number
      readonly receivedAtMs: number
      readonly price?: string
      readonly volume?: string
      readonly side?: string
      readonly bid?: readonly [string, string]
      readonly ask?: readonly [string, string]
    }) => {
      const basic = Buffer.concat([
        pbString(1, input.symbol),
        pbString(2, `inst-${input.symbol}`),
        pbString(3, String(input.providerMessageAtMs)),
        pbString(4, 'RTH'),
      ])
      const level = (fieldNumber: number, pair: readonly [string, string]) =>
        pbBytes(fieldNumber, Buffer.concat([pbString(1, pair[0]), pbString(2, pair[1])]))
      const payload =
        input.topic === 'tick'
          ? Buffer.concat([
              pbBytes(1, basic),
              pbString(2, '12:30:00'),
              pbString(3, input.price ?? '100.05'),
              pbString(4, input.volume ?? '100'),
              ...(input.side === undefined ? [] : [pbString(5, input.side)]),
            ])
          : Buffer.concat([
              pbBytes(1, basic),
              ...(input.ask ? [level(2, input.ask)] : []),
              ...(input.bid ? [level(3, input.bid)] : []),
            ])
      return {
        topic: WEBULL_TOPIC,
        partition: 0,
        offset: input.offset,
        timestampMs: input.receivedAtMs,
        value: JSON.stringify({
          version: 1,
          provider: 'webull',
          feed: 'nasdaq_basic',
          captureId: `8e8cfeb4-538f-42bd-b2bf-${input.offset.padStart(12, '0')}`,
          receivedAt: new Date(input.receivedAtMs).toISOString(),
          source: { type: 'mqtt', sessionId: SESSION_ID, topic: input.topic },
          payloadBase64: payload.toString('base64'),
          payloadSha256: createHash('sha256').update(payload).digest('hex'),
        }),
      }
    }

    const native = nativeJevFixture(
      JevPurpose.Entry,
      undefined,
      'jev-native-test',
      fixtureRuntime.definition.parameters,
    )
    const managed = nativeJevFixture(
      JevPurpose.Manage,
      undefined,
      'jev-native-test',
      fixtureRuntime.definition.parameters,
    ).portfolio
    const fixtureAccountId = native.portfolio.brokerState.account.accountId
    const closeGenHash = 'e'.repeat(64)
    const entryAt = native.query.observedAt
    const symbol = 'AAPL'
    const decodeFixtureCycle = Schema.decodeUnknownSync(AutonomousCycleSchema, strictParseOptions)
    const runWithConstruction = <A, E>(program: Effect.Effect<A, E, DecisionConstruction>) =>
      Effect.runPromise(
        program.pipe(
          Effect.provideService(DecisionConstruction, {
            observe: constructObserveShadowDecision,
            execution: constructExecutionDecision,
          }),
        ),
      )

    const buildCustomSnapshot = (
      query: IntradaySnapshotQuery,
      options: {
        readonly bidPrice: number
        readonly askPrice: number
        readonly includeIexTradePrice?: number
        readonly webullTickPrice?: string
        readonly webullQuote?: { readonly bid: string; readonly ask: string }
      },
    ) => {
      const raw = makeJevMarketTestSnapshot(
        native.protocol,
        { ...query, archiveWatermarks: [] },
        { [symbol]: 0.02 },
        10,
      )
      const observedMs = Date.parse(query.observedAt)
      const quoteTemplate = raw.quotes.find((q) => q.symbol === symbol) ?? raw.quotes[0]!
      const { bidPrice: _bp, askPrice: _ap, bidSize: _bs, askSize: _as, ...idTemplate } = quoteTemplate
      const trades =
        options.includeIexTradePrice === undefined
          ? raw.trades.filter((t) => t.symbol !== symbol)
          : [
              ...raw.trades.filter((t) => t.symbol !== symbol),
              {
                ...idTemplate,
                symbol,
                price: options.includeIexTradePrice,
                size: 100,
                eventAt: new Date(observedMs - 1_500).toISOString(),
                ingestedAt: new Date(observedMs - 1_450).toISOString(),
                sourceTopic: query.sourceTopics.trades,
                sourcePartition: 0,
                sourceOffset: '99999',
              },
            ]
      const quotes = raw.quotes.map((q) =>
        q.symbol === symbol
          ? { ...q, bidPrice: options.bidPrice, askPrice: options.askPrice, bidSize: 100, askSize: 100 }
          : q,
      )
      const hasWebull = options.webullTickPrice !== undefined || options.webullQuote !== undefined
      const universe = {
        universeId: query.universeId,
        universeSymbolHash: query.universeSymbolHash,
        symbols: query.universe,
        topics: {
          ...query.sourceTopics,
          features: intradayMomentumFeatureTopic,
          ...(hasWebull ? { webullBars: WEBULL_TOPIC } : {}),
        },
      }
      let projection = emptyStreamingProjection('fixture-epoch')
      for (const record of [...raw.bars, ...quotes, ...trades].sort(
        (a, b) =>
          compareCodePoint(a.sourceTopic, b.sourceTopic) || Number(BigInt(a.sourceOffset) - BigInt(b.sourceOffset)),
      )) {
        projection = incorporateRecordedMarketValue(projection, record, universe, observedMs)
      }
      let mqttCount = 0
      const providerMessageAtMs = observedMs - 1_500
      const receivedAtMs = providerMessageAtMs + 40
      const availableAtMs = receivedAtMs + 10
      if (options.webullTickPrice !== undefined) {
        projection = incorporateMarketRecord(
          projection,
          makeMqttRecord({
            offset: String(mqttCount++),
            topic: 'tick',
            symbol,
            providerMessageAtMs,
            receivedAtMs,
            price: options.webullTickPrice,
            volume: '200',
            side: 'B',
          }),
          universe,
          availableAtMs,
        )
      }
      if (options.webullQuote !== undefined) {
        projection = incorporateMarketRecord(
          projection,
          makeMqttRecord({
            offset: String(mqttCount++),
            topic: 'quote',
            symbol,
            providerMessageAtMs,
            receivedAtMs,
            bid: [options.webullQuote.bid, '300'],
            ask: [options.webullQuote.ask, '300'],
          }),
          universe,
          availableAtMs,
        )
      }
      const positions = Object.values(universe.topics)
        .sort()
        .map((topic) => ({
          topic,
          partition: 0,
          offset: String(BigInt(projection.offsets.get(`${topic}:0`) ?? '-1') + 1n),
        }))
      const cut = {
        projection,
        consumerSequence: raw.bars.length + quotes.length + trades.length + mqttCount,
        positions,
        deliveredPositions: positions,
        bootstrap: {
          schemaVersion: 'bayn.kafka-bootstrap.v1' as const,
          epoch: projection.epoch,
          observedAtMs: observedMs - 1_000,
          lowerTimestampMs: Math.min(Date.parse(query.rangeStartAt) - 5_000, providerMessageAtMs - 1_000),
          timestampPolicy: KafkaBootstrapTimestampPolicy.ProducerClock,
          partitions: positions.map((position) => ({
            topic: position.topic,
            partition: position.partition,
            logStartOffset: '0',
            startOffset: '0',
            endOffset: position.offset,
          })),
        },
      }
      if (isContinuousMarket(query.calendar)) throw new Error('expected equity calendar')
      return Result.getOrThrow(constructStreamingSnapshot(cut, { ...query, calendar: query.calendar }))
    }

    const makeEmptyFacts = (observedAt: string): ReconciliationPassResult => {
      const source = native.portfolio.brokerState
      const state = {
        ...source,
        account: { ...source.account, observedAt },
        positions: [],
        positionsObservedAt: observedAt,
        orders: [],
        ordersObservedAt: observedAt,
      }
      const hash = Result.getOrThrow(reconciledStateHash(state))
      const reconciliation = {
        ...source.reconciliation,
        reconciledAt: observedAt,
        expectedHash: hash,
        observedHash: hash,
      }
      return {
        report: {
          reconciliation,
          metrics: {
            brokerPollAgeMs: 0,
            oldestUnknownMutationAgeMs: 0,
            cashDifferenceMicros: '0',
            positionDifferenceMicros: '0',
            equityDifferenceMicros: '0',
            accountingExact: true,
            discrepancyCount: 0,
          },
        },
        brokerState: { ...state, reconciliation },
        riskContext: {
          tradingDate: native.query.sessionDate,
          authority: {
            schemaVersion: 'bayn.paper-authority.v1',
            generationHash: closeGenHash,
            maximum: Authority.Execution,
            effective: Authority.Execution,
            kill: KillState.Clear,
            version: 1,
            updatedAt: observedAt,
          },
          authorityObservedAt: observedAt,
          unknownMutationCount: 0,
          dailyTradedNotionalMicros: '0',
          dayStartEquityMicros: state.account.equityMicros,
          peakEquityMicros: state.account.equityMicros,
        },
      }
    }

    const makeHeldFacts = (
      observedAt: string,
      quantityAtoms: string,
      markMicros = 100_050_000n,
    ): ReconciliationPassResult => {
      const source = managed.brokerState
      const qty = BigInt(quantityAtoms)
      const marketValueMicros = ((qty * markMicros) / quantityScale).toString()
      const state = {
        ...source,
        account: { ...source.account, observedAt },
        positions: [
          {
            schemaVersion: 'bayn.position.v2' as const,
            accountId: fixtureAccountId,
            symbol,
            quantityAtoms,
            averageEntryPriceMicros: markMicros.toString(),
            costBasisMicros: marketValueMicros,
            marketPriceMicros: markMicros.toString(),
            marketValueMicros,
            unrealizedPnlMicros: '0',
            observedAt,
          },
        ],
        positionsObservedAt: observedAt,
        orders: [],
        ordersObservedAt: observedAt,
      }
      const hash = Result.getOrThrow(reconciledStateHash(state))
      const reconciliation = {
        ...source.reconciliation,
        reconciledAt: observedAt,
        expectedHash: hash,
        observedHash: hash,
      }
      return {
        report: {
          reconciliation,
          metrics: {
            brokerPollAgeMs: 0,
            oldestUnknownMutationAgeMs: 0,
            cashDifferenceMicros: '0',
            positionDifferenceMicros: '0',
            equityDifferenceMicros: '0',
            accountingExact: true,
            discrepancyCount: 0,
          },
        },
        brokerState: { ...state, reconciliation },
        riskContext: {
          tradingDate: native.query.sessionDate,
          authority: {
            schemaVersion: 'bayn.paper-authority.v1',
            generationHash: closeGenHash,
            maximum: Authority.Execution,
            effective: Authority.Execution,
            kill: KillState.Clear,
            version: 1,
            updatedAt: observedAt,
          },
          authorityObservedAt: observedAt,
          unknownMutationCount: 0,
          dailyTradedNotionalMicros: '0',
          dayStartEquityMicros: state.account.equityMicros,
          peakEquityMicros: state.account.equityMicros,
        },
      }
    }

    const baseEntryMarket: IntradayMarketDataService = {
      check: Effect.void,
      loadSnapshot: (query) =>
        Effect.sync(
          () =>
            streamingFixtureFromRaw(
              makeJevMarketTestSnapshot(native.protocol, { ...query, archiveWatermarks: [] }, { [symbol]: 0.02 }, 10),
              query,
            ).snapshot,
        ),
      verifyReference: fixtureStreamingReference,
    }
    const baseInput = {
      accountId: fixtureAccountId,
      authorityGenerationHash: closeGenHash,
      pollIntervalMs: 30_000,
      reconciliationIntervalMs: 30_000,
      reconciliationPassTimeoutMs: 30_000,
      strategy: fixtureRuntime,
      intradayMarketData: baseEntryMarket,
    }
    const basePrep = Result.getOrThrow(prepareObserveStartup(baseInput))
    const basePolicy = await runWithConstruction(
      Effect.fromResult(strategyExecutionRiskPolicy(fixtureAccountId, fixtureRuntime)),
    )
    const unused = Effect.die(new Error('Unexpected fixture I/O'))
    const broker: BrokerReadShape = {
      ...longEntryBrokerReads(native.portfolio.brokerState.account, entryAt),
      positions: unused,
      orders: () => unused,
      orderById: () => unused,
      orderByClientId: () => unused,
      feeActivities: () => unused,
      fillActivities: () => unused,
      marketCalendar: () =>
        Effect.succeed({
          value: native.query.calendar,
          evidence: {
            requestId: 'fixture',
            status: 200,
            contentHash: 'f'.repeat(64),
            observedAt: entryAt,
          },
        }),
    }
    const entryCycle = decodeFixtureCycle({
      ...native.draft,
      state: CycleState.Active,
      bindings: {},
      stateVersion: 1,
      createdAt: entryAt,
      updatedAt: entryAt,
    })
    const entryDocument = await runWithConstruction(
      atTestTime(Date.parse(entryAt), () =>
        buildMutationShadowCycleDecision({
          authorityGenerationHash: closeGenHash,
          cycle: entryCycle,
          executionModel: basePrep.executionModel,
          policy: basePolicy,
          reconcile: Effect.succeed(makeEmptyFacts(entryAt)),
          strategy: fixtureRuntime,
          intradayMarketData: baseEntryMarket,
        }),
      ).pipe(
        Effect.provideService(BrokerRead, broker),
        Effect.provideService(CandidateObservationStore, {
          record: () => Effect.void,
          latestJevWindowEnd: () => Effect.succeed(Option.none()),
        }),
        Effect.provideService(JevBatchStore, {
          read: () => unused,
          pending: () => Effect.succeed([]),
          begin: ({ plan }) =>
            Clock.currentTimeMillis.pipe(
              Effect.map((now) => ({
                plan,
                dispatches: [],
                result: nativeJevBatchResult(plan, new Date(now).toISOString(), (s) => s === symbol),
              })),
            ),
          complete: () => unused,
          finish: () => unused,
        }),
        Effect.provideService(JevEvaluationStore, {
          read: () => unused,
          recordAll: () => unused,
          abandon: () => unused,
        }),
        Effect.provide(entryInferenceFixtureLayer),
        Effect.provideService(JevClient, entryProviderFixture({ evaluate: () => unused })),
        Effect.provideService(JevPositionStore, { read: () => unused }),
        Effect.provide(TestClock.layer()),
      ),
    )

    const v62RuntimeProtocol = Object.freeze({
      ...fixtureRuntime.definition.parameters,
      schemaVersion: DORMANT_V62_SCHEMA_VERSION,
    })
    const v62Provenance = Result.getOrThrow(
      makeRuntimeProvenanceResult({
        sourceRevision: fixtureRuntime.provenance.sourceRevision,
        image: fixtureRuntime.provenance.image,
        strategy: {
          name: 'jev',
          behaviorHash: jevBehaviorHashForProtocol(fixtureRuntime.definition.parameters),
          parameterHash: Result.getOrThrow(canonicalHashV1Result(v62RuntimeProtocol)),
          parameterSchemaVersion: DORMANT_V62_SCHEMA_VERSION,
        },
      }),
    )
    const v62Strategy = makeJevStrategyRuntime(
      v62RuntimeProtocol as unknown as typeof fixtureRuntime.definition.parameters,
      v62Provenance,
    )
    const v62Prep = {
      ...basePrep,
      strategyProtocolHash: Result.getOrThrow(makeStrategyProtocolHashResult(v62Provenance.strategy)),
    }
    const { cycleId: _v61CycleId, ...baseIdentityMaterial } = entryCycle.identity
    const v62IdentityMaterial = {
      ...baseIdentityMaterial,
      strategyProtocolHash: v62Prep.strategyProtocolHash,
    }
    const v62BoundCycle = decodeFixtureCycle({
      ...entryCycle,
      identity: {
        ...v62IdentityMaterial,
        cycleId: Result.getOrThrow(canonicalHashV1Result(v62IdentityMaterial)),
      },
      bindings: { snapshotId: entryDocument.bindings.snapshotId, decisionHash: entryDocument.contentHash },
      stateVersion: 2,
      updatedAt: entryDocument.createdAt,
    })
    const v61BoundCycle = decodeFixtureCycle({
      ...entryCycle,
      bindings: { snapshotId: entryDocument.bindings.snapshotId, decisionHash: entryDocument.contentHash },
      stateVersion: 2,
      updatedAt: entryDocument.createdAt,
    })

    const entryTarget = entryDocument.strategyDecision!
    if (entryTarget.schemaVersion !== 'bayn.jev-entry-target.v7') {
      throw new Error(`expected bayn.jev-entry-target.v7, got ${entryTarget.schemaVersion}`)
    }
    const entryPlan = entryTarget.exitPolicy.plans[symbol]!
    const entryHoldMinutes = entryPlan.levels.maximumHoldingMinutes ?? entryTarget.exitPolicy.maximumHoldingMinutes
    const entryFillAt = entryDocument.createdAt
    const entryIntentId = entryDocument.orderedIntentIds[0]!
    const protectionIntentId = 'a'.repeat(64)
    const entryPrice = entryDocument.deltaRisk[0]!.limitPriceMicros
    const minHoldDueMs = Date.parse(entryFillAt) + entryHoldMinutes * 60_000
    const closeAtMs = minHoldDueMs + 5_000
    const exitObservedAt = utcInstantFromEpochMillis(closeAtMs)

    const buildExitPortfolio = (quantityAtoms: string, profitExitRequested: boolean, release: boolean) => {
      const baseFacts = makeHeldFacts(exitObservedAt, quantityAtoms)
      const short = BigInt(quantityAtoms) < 0n
      const absQty = (short ? -BigInt(quantityAtoms) : BigInt(quantityAtoms)).toString()
      const entryOrder = {
        schemaVersion: 'bayn.order.v3' as const,
        accountId: fixtureAccountId,
        brokerOrderId: 'entry-order-1',
        clientOrderId: 'entry-client-1',
        intentId: entryIntentId,
        symbol,
        side: short ? OrderSide.Sell : OrderSide.Buy,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: absQty,
        filledQuantityAtoms: absQty,
        limitPriceMicros: entryPrice,
        status: OrderStatus.Filled,
        observedAt: exitObservedAt,
      }
      const stopLeg = {
        schemaVersion: 'bayn.order.v3' as const,
        accountId: fixtureAccountId,
        brokerOrderId: 'prot-leg-1',
        clientOrderId: 'prot-leg-1-client',
        intentId: protectionIntentId,
        symbol,
        side: short ? OrderSide.Buy : OrderSide.Sell,
        orderType: OrderType.StopLimit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: absQty,
        filledQuantityAtoms: '0',
        stopPriceMicros: entryPlan.levels.stopPriceMicros,
        limitPriceMicros: entryPlan.levels.stopLimitPriceMicros,
        status: OrderStatus.New,
        observedAt: exitObservedAt,
      }
      const profitLeg = {
        schemaVersion: 'bayn.order.v3' as const,
        accountId: fixtureAccountId,
        brokerOrderId: 'prot-leg-2',
        clientOrderId: 'prot-leg-2-client',
        intentId: protectionIntentId,
        symbol,
        side: short ? OrderSide.Buy : OrderSide.Sell,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: absQty,
        filledQuantityAtoms: '0',
        limitPriceMicros: entryPlan.levels.profitLimitPriceMicros,
        status: OrderStatus.Canceled,
        observedAt: exitObservedAt,
      }
      const exitBrokerStateBase = {
        ...baseFacts.brokerState,
        orders: [entryOrder, profitLeg, stopLeg].sort((a, b) => (a.brokerOrderId < b.brokerOrderId ? -1 : 1)),
        ordersObservedAt: exitObservedAt,
      }
      const exitBrokerHash = Result.getOrThrow(reconciledStateHash(exitBrokerStateBase))
      const exitBrokerState = {
        ...exitBrokerStateBase,
        reconciliation: {
          ...exitBrokerStateBase.reconciliation,
          expectedHash: exitBrokerHash,
          observedHash: exitBrokerHash,
        },
      }
      return {
        facts: {
          ...baseFacts,
          report: { ...baseFacts.report, reconciliation: exitBrokerState.reconciliation },
          brokerState: exitBrokerState,
        },
        portfolio: {
          purpose: JevPurpose.Manage,
          entryDecisionHash: entryDocument.contentHash,
          exitPolicy: entryTarget.exitPolicy,
          brokerState: exitBrokerState,
          protectionIntentIds: [protectionIntentId],
          entryIntentIds: [entryIntentId],
          entryFills: [
            {
              schemaVersion: 'bayn.fill.v2' as const,
              accountId: fixtureAccountId,
              fillId: 'fill-1',
              brokerOrderId: 'entry-order-1',
              clientOrderId: 'entry-client-1',
              intentId: entryIntentId,
              symbol,
              side: short ? OrderSide.Sell : OrderSide.Buy,
              quantityAtoms: absQty,
              priceAtoms: String(BigInt(entryPrice) * 1000n),
              feeMicros: '0',
              occurredAt: entryFillAt,
            },
          ],
          entryInventoryDebit: { quantityAtoms: '0', costBasisMicros: '0' },
          protectionDisposals: { quantityAtoms: '0', costBasisMicros: '0' },
          exitRequestedAt: release ? exitObservedAt : null,
          profitExitRequested,
        },
      }
    }

    const captureV62Close = async (params: {
      readonly marketData: IntradayMarketDataService
      readonly quantityAtoms: string
      readonly release?: boolean
      readonly profitExitRequested?: boolean
      readonly exitReason?: JevExitReason.MaximumHold | JevExitReason.ProtectionReleased
    }) => {
      const release = params.release ?? false
      const exitReason = params.exitReason ?? (release ? JevExitReason.ProtectionReleased : JevExitReason.MaximumHold)
      const built = buildExitPortfolio(params.quantityAtoms, params.profitExitRequested ?? false, release)
      const exitTarget = {
        schemaVersion: 'bayn.jev-exit-target.v5' as const,
        strategyName: 'jev' as const,
        cycleId: v62BoundCycle.identity.cycleId,
        entryDecisionHash: entryDocument.contentHash,
        sessionDate: v62BoundCycle.identity.executionSessionDate,
        symbols: [symbol],
        targetWeights: { [symbol]: 0 as const },
        reason: exitReason,
        observedAt: exitObservedAt,
        commitDeadlineAt: utcInstantFromEpochMillis(closeAtMs + 60_000),
        evidence: {
          cycleId: v62BoundCycle.identity.cycleId,
          sessionDate: v62BoundCycle.identity.executionSessionDate,
          protocol: v62RuntimeProtocol,
          portfolio: built.portfolio,
          observedAt: exitObservedAt,
          trigger: { reason: exitReason },
        },
      }
      let capturedInput: ExecutionDecisionInput | undefined
      const capturingConstruction: DecisionConstructionShape = {
        observe: constructObserveShadowDecision,
        execution: (input) => {
          capturedInput = input
          return Effect.succeed({
            ...entryDocument,
            closeLimitSlippageBps: input.closeLimitSlippageBps,
            targetPlan: input.targetPlan,
            ...(input.closeCorroborationSnapshot === undefined
              ? {}
              : { closeCorroborationSnapshot: input.closeCorroborationSnapshot }),
          } as ExecutionDecisionDocument)
        },
      }
      const protectionClose = {
        proofId: '3'.repeat(64),
        accountId: fixtureAccountId,
        cycleId: v62BoundCycle.identity.cycleId,
        reconciliationId: built.facts.brokerState.reconciliation.reconciliationId,
        authorityGenerationHash: closeGenHash,
        protectionIntentId,
        symbol,
        signedQuantityAtoms: params.quantityAtoms,
        checkedAt: exitObservedAt,
        releasedOrderIds: ['prot-leg-1', 'prot-leg-2'] as [string, string],
      }
      const program = release
        ? prepareProtectionClosingExecutionCycleDecision(
            {
              input: { ...baseInput, strategy: v62Strategy, intradayMarketData: params.marketData },
              preparation: v62Prep,
              policy: basePolicy,
              cycle: v62BoundCycle,
              entryDocument,
              closeExpiresAt: v62BoundCycle.window.executionCloseAt,
              exitTarget: exitTarget as never,
            },
            { _tag: 'ProtectionRelease', reconciliation: built.facts, protectionClose },
          )
        : prepareClosingExecutionCycleDecision({
            input: { ...baseInput, strategy: v62Strategy, intradayMarketData: params.marketData },
            preparation: v62Prep,
            policy: basePolicy,
            cycle: v62BoundCycle,
            entryDocument,
            closeExpiresAt: v62BoundCycle.window.executionCloseAt,
            exitTarget: exitTarget as never,
            reconcile: currentUtcInstant.pipe(Effect.map((now) => makeHeldFacts(now, params.quantityAtoms))),
          })
      await Effect.runPromise(
        atTestTime(closeAtMs, () => program).pipe(
          Effect.provideService(DecisionConstruction, capturingConstruction),
          Effect.provide(entryInferenceFixtureLayer),
          Effect.provide(TestClock.layer()),
        ),
      )
      if (capturedInput === undefined) throw new Error('expected closing.ts to invoke DecisionConstruction.execution')
      return { capturedInput, exitTarget, protectionClose }
    }

    const toVerificationMaterial = (
      captured: Awaited<ReturnType<typeof captureV62Close>>,
      options?: {
        readonly protocol?: typeof v62RuntimeProtocol | typeof fixtureRuntime.definition.parameters
        readonly closeCorroborationSnapshot?: ExecutionDecisionInput['closeCorroborationSnapshot'] | 'OMIT'
        readonly omitProtectionClose?: boolean
        readonly compactPlannerBrokerState?: boolean
        readonly referencePrices?: {
          readonly bidPriceMicros: Readonly<Record<string, string>>
          readonly askPriceMicros: Readonly<Record<string, string>>
          readonly priceMicros: Readonly<Record<string, string>>
        }
        readonly binding?: ExecutionDecisionInput['executionMarketData']
      },
    ) => {
      const binding = options?.binding ?? captured.capturedInput.executionMarketData!
      if (!isSnapshotExecutionMarketDataBinding(binding)) {
        throw new Error('expected snapshot execution market-data binding')
      }
      const corroboration =
        options?.closeCorroborationSnapshot === 'OMIT'
          ? undefined
          : (options?.closeCorroborationSnapshot ?? captured.capturedInput.closeCorroborationSnapshot)
      const {
        brokerState: _omitBrokerState,
        protectionClose: _omitProtectionClose,
        ...plannerWithoutBroker
      } = captured.capturedInput.plannerInput
      const plannerInputBase = options?.compactPlannerBrokerState
        ? {
            ...plannerWithoutBroker,
            ...(options.omitProtectionClose
              ? {}
              : { protectionClose: captured.capturedInput.plannerInput.protectionClose }),
          }
        : options?.omitProtectionClose
          ? {
              ...plannerWithoutBroker,
              brokerState: captured.capturedInput.plannerInput.brokerState,
            }
          : captured.capturedInput.plannerInput
      const rawMaterial = {
        createdAt: captured.capturedInput.plannerInput.observedAt,
        executionSession: captured.capturedInput.executionSession,
        riskPolicy: captured.capturedInput.policy,
        strategyDecision: {
          ...captured.exitTarget,
          evidence: {
            ...captured.exitTarget.evidence,
            protocol: options?.protocol ?? v62RuntimeProtocol,
          },
        },
        decisionMarketDataRows: captured.capturedInput.decisionMarketDataRows,
        ...(corroboration === undefined ? {} : { closeCorroborationSnapshot: corroboration }),
        plannerInput:
          options?.referencePrices === undefined
            ? plannerInputBase
            : {
                ...plannerInputBase,
                referencePrices: {
                  ...captured.capturedInput.plannerInput.referencePrices,
                  ...options.referencePrices,
                },
              },
      }
      return {
        binding: JSON.parse(JSON.stringify(binding)) as typeof binding,
        material: JSON.parse(JSON.stringify(rawMaterial)) as Parameters<typeof quoteBoundLiquidationSnapshotIssues>[0],
      }
    }

    // --- Path 1a: Webull MQTT tick in bound LIQUIDATION streaming manifest (LONG & SHORT) ---
    const webullLongTickMarket: IntradayMarketDataService = {
      check: Effect.void,
      loadSnapshot: (query) =>
        Effect.sync(() => buildCustomSnapshot(query, { bidPrice: 100.0, askPrice: 101.0, webullTickPrice: '100.05' })),
      verifyReference: fixtureStreamingReference,
    }
    const longMqttTick = await captureV62Close({
      marketData: webullLongTickMarket,
      quantityAtoms: (10n * quantityScale).toString(),
    })
    expect(longMqttTick.capturedInput.closeLimitSlippageBps).toBe(0)
    expect(longMqttTick.capturedInput.targetPlan.targets[0]?.referencePriceMicros).toBe('100050000')
    expect(longMqttTick.capturedInput.closeCorroborationSnapshot).toBeUndefined()
    const longMqttMat = toVerificationMaterial(longMqttTick)
    expect(quoteBoundLiquidationSnapshotIssues(longMqttMat.material, longMqttMat.binding)).toEqual([])

    const webullShortTickMarket: IntradayMarketDataService = {
      check: Effect.void,
      loadSnapshot: (query) =>
        Effect.sync(() => buildCustomSnapshot(query, { bidPrice: 99.0, askPrice: 100.0, webullTickPrice: '99.95' })),
      verifyReference: fixtureStreamingReference,
    }
    const shortMqttTick = await captureV62Close({
      marketData: webullShortTickMarket,
      quantityAtoms: (-10n * quantityScale).toString(),
    })
    expect(shortMqttTick.capturedInput.closeLimitSlippageBps).toBe(0)
    expect(shortMqttTick.capturedInput.targetPlan.targets[0]?.referencePriceMicros).toBe('99950000')
    expect(shortMqttTick.capturedInput.closeCorroborationSnapshot).toBeUndefined()
    const shortMqttMat = toVerificationMaterial(shortMqttTick)
    expect(quoteBoundLiquidationSnapshotIssues(shortMqttMat.material, shortMqttMat.binding)).toEqual([])

    // Negative: tampered referencePrices (raw bid $100.00 or shifted $100.06) fail closed.
    const tamperedRawBid = toVerificationMaterial(longMqttTick, {
      referencePrices: {
        bidPriceMicros: { [symbol]: '100000000' },
        askPriceMicros: { [symbol]: '101000000' },
        priceMicros: { [symbol]: '101000000' },
      },
    })
    expect(quoteBoundLiquidationSnapshotIssues(tamperedRawBid.material, tamperedRawBid.binding).length).toBeGreaterThan(
      0,
    )
    const tamperedShifted = toVerificationMaterial(longMqttTick, {
      referencePrices: {
        bidPriceMicros: { [symbol]: '100060000' },
        askPriceMicros: { [symbol]: '101000000' },
        priceMicros: { [symbol]: '101000000' },
      },
    })
    expect(
      quoteBoundLiquidationSnapshotIssues(tamperedShifted.material, tamperedShifted.binding).length,
    ).toBeGreaterThan(0)

    // Negative: tampered Webull MQTT capture payload/hash in binding fails closed.
    const tamperedMqttBinding = structuredClone(longMqttTick.capturedInput.executionMarketData!)
    if (
      isSnapshotExecutionMarketDataBinding(tamperedMqttBinding) &&
      tamperedMqttBinding.schemaVersion === 'bayn.execution-market-data-binding.v3' &&
      tamperedMqttBinding.streaming.webull?.mqtt !== undefined
    ) {
      const cap = tamperedMqttBinding.streaming.webull.mqtt.captures[0]!
      const parsedVal = JSON.parse(cap.record.value) as Record<string, unknown>
      parsedVal['payloadSha256'] = '0'.repeat(64)
      ;(tamperedMqttBinding.streaming.webull.mqtt.captures[0] as { record: { value: string } }).record.value =
        JSON.stringify(parsedVal)
    } else {
      throw new Error('expected webull mqtt capture in binding')
    }
    const tamperedMqttMat = toVerificationMaterial(longMqttTick, { binding: tamperedMqttBinding })
    expect(
      quoteBoundLiquidationSnapshotIssues(tamperedMqttMat.material, tamperedMqttMat.binding).length,
    ).toBeGreaterThan(0)

    // Negative: missing Webull MQTT anchor (wide quote only, no IEX trade, no Webull MQTT) fails closed.
    const noAnchorMarket: IntradayMarketDataService = {
      check: Effect.void,
      loadSnapshot: (query) => Effect.sync(() => buildCustomSnapshot(query, { bidPrice: 100.0, askPrice: 101.0 })),
      verifyReference: fixtureStreamingReference,
    }
    const noAnchorSnap = await Effect.runPromise(
      noAnchorMarket.loadSnapshot({
        sessionDate: native.query.sessionDate,
        calendar: native.query.calendar,
        observedAt: exitObservedAt,
        purpose: IntradaySnapshotPurpose.Liquidation,
        rangeStartAt: utcInstantFromEpochMillis(Math.floor(closeAtMs / 60_000) * 60_000 - 60_000),
        rangeEndAt: utcInstantFromEpochMillis(Math.floor(closeAtMs / 60_000) * 60_000),
        universeId: native.query.universeId,
        universeSymbolHash: native.query.universeSymbolHash,
        universe: native.query.universe,
        symbols: [symbol],
        feed: native.query.feed,
        delayClass: native.query.delayClass,
        sourceTopics: native.query.sourceTopics,
        maximumQuoteAgeMs: native.protocol.maximumQuoteAgeMs,
        minimumWatermarkLagMs: 0,
      }),
    )
    expect(
      Result.isFailure(
        adverseClosingQuotePrices(noAnchorSnap, [symbol], {
          positionSides: { [symbol]: 'LONG' },
          urgency: 'PASSIVE_TIMED',
        }),
      ),
    ).toBe(true)

    // --- Path 1b: Webull MQTT tight quote midpoint succeeds; wide Webull MQTT quote fails closed ---
    const tightMqttQuoteMarket: IntradayMarketDataService = {
      check: Effect.void,
      loadSnapshot: (query) =>
        Effect.sync(() =>
          buildCustomSnapshot(query, {
            bidPrice: 100.0,
            askPrice: 101.0,
            webullQuote: { bid: '100.04', ask: '100.06' },
          }),
        ),
      verifyReference: fixtureStreamingReference,
    }
    const tightMqttQuote = await captureV62Close({
      marketData: tightMqttQuoteMarket,
      quantityAtoms: (10n * quantityScale).toString(),
    })
    expect(tightMqttQuote.capturedInput.closeLimitSlippageBps).toBe(0)
    expect(tightMqttQuote.capturedInput.targetPlan.targets[0]?.referencePriceMicros).toBe('100050000')
    expect(tightMqttQuote.capturedInput.closeCorroborationSnapshot).toBeUndefined()
    const tightMqttQuoteMat = toVerificationMaterial(tightMqttQuote)
    expect(quoteBoundLiquidationSnapshotIssues(tightMqttQuoteMat.material, tightMqttQuoteMat.binding)).toEqual([])

    const wideMqttQuoteSnap = buildCustomSnapshot(
      {
        sessionDate: native.query.sessionDate,
        calendar: native.query.calendar,
        observedAt: exitObservedAt,
        purpose: IntradaySnapshotPurpose.Liquidation,
        rangeStartAt: utcInstantFromEpochMillis(Math.floor(closeAtMs / 60_000) * 60_000 - 60_000),
        rangeEndAt: utcInstantFromEpochMillis(Math.floor(closeAtMs / 60_000) * 60_000),
        universeId: native.query.universeId,
        universeSymbolHash: native.query.universeSymbolHash,
        universe: native.query.universe,
        symbols: [symbol],
        feed: native.query.feed,
        delayClass: native.query.delayClass,
        sourceTopics: native.query.sourceTopics,
        maximumQuoteAgeMs: native.protocol.maximumQuoteAgeMs,
        minimumWatermarkLagMs: 0,
      },
      {
        bidPrice: 100.0,
        askPrice: 101.0,
        webullQuote: { bid: '100.00', ask: '100.25' },
      },
    )
    const wideMqttQuoteRes = adverseClosingQuotePrices(wideMqttQuoteSnap, [symbol], {
      positionSides: { [symbol]: 'LONG' },
      urgency: 'PASSIVE_TIMED',
      policy: resolveV62ClosingPricingPlan({
        exitReason: JevExitReason.MaximumHold,
        isEodFlatten: false,
        elapsedCloseMs: 0,
        policyMaxAdverseSlippageBps: 10,
      }).guardedExitPolicy,
    })
    expect(Result.isFailure(wideMqttQuoteRes)).toBe(true)
    if (Result.isFailure(wideMqttQuoteRes)) {
      expect(wideMqttQuoteRes.failure.message).toContain('MISSING_VERIFIED_ANCHOR')
    }

    // --- v61 control: same wide quote + Webull MQTT tick returns raw bid $100.00 and zero corroboration snapshot ---
    const v61Built = buildExitPortfolio((10n * quantityScale).toString(), false, false)
    const v61ExitTarget = Result.getOrThrow(
      decideJevExit({
        cycleId: v61BoundCycle.identity.cycleId,
        sessionDate: v61BoundCycle.identity.executionSessionDate,
        protocol: fixtureRuntime.definition.parameters,
        portfolio: Result.getOrThrow(decodeJevPortfolio(v61Built.portfolio)),
        observedAt: exitObservedAt,
        trigger: { reason: JevExitReason.MaximumHold },
      }),
    )
    const v61Close = await runWithConstruction(
      atTestTime(closeAtMs, () =>
        prepareClosingExecutionCycleDecision({
          input: { ...baseInput, intradayMarketData: webullLongTickMarket },
          preparation: basePrep,
          policy: basePolicy,
          cycle: v61BoundCycle,
          entryDocument,
          closeExpiresAt: v61BoundCycle.window.executionCloseAt,
          exitTarget: v61ExitTarget,
          reconcile: currentUtcInstant.pipe(Effect.map((now) => makeHeldFacts(now, (10n * quantityScale).toString()))),
        }),
      ).pipe(Effect.provide(entryInferenceFixtureLayer), Effect.provide(TestClock.layer())),
    )
    expect(v61Close.document.targetPlan.targets[0]?.referencePriceMicros).toBe('100000000')
    expect(v61Close.document.closeCorroborationSnapshot).toBeUndefined()
    const v61Binding = v61Close.document.bindings.executionMarketData!
    if (!isSnapshotExecutionMarketDataBinding(v61Binding)) throw new Error('expected snapshot binding')
    expect(quoteBoundLiquidationSnapshotIssues(JSON.parse(JSON.stringify(v61Close.document)), v61Binding)).toEqual([])

    // --- Path 2a: Supplemental ENTRY_PRICING snapshot retry (fresh IEX trade at $200.00) ---
    const loadedPurposesIex: string[] = []
    const supplementalIexMarket: IntradayMarketDataService = {
      check: Effect.void,
      loadSnapshot: (query) =>
        Effect.sync(() => {
          loadedPurposesIex.push(query.purpose ?? 'signal')
          if (query.purpose === IntradaySnapshotPurpose.EntryPricing) {
            return buildCustomSnapshot(query, {
              bidPrice: 199.9,
              askPrice: 204.5,
              includeIexTradePrice: 200.0,
            })
          }
          return buildCustomSnapshot(query, { bidPrice: 199.9, askPrice: 204.5 })
        }),
      verifyReference: fixtureStreamingReference,
    }
    const suppIex = await captureV62Close({
      marketData: supplementalIexMarket,
      quantityAtoms: (10n * quantityScale).toString(),
      release: true,
      profitExitRequested: true,
    })
    expect(loadedPurposesIex).toEqual(['LIQUIDATION', 'ENTRY_PRICING'])
    expect(suppIex.capturedInput.closeLimitSlippageBps).toBe(0)
    expect(suppIex.capturedInput.targetPlan.targets[0]?.referencePriceMicros).toBe('200000000')
    expect(suppIex.capturedInput.closeCorroborationSnapshot).toBeDefined()
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(
          PersistedCloseCorroborationSnapshotSchema,
          strictParseOptions,
        )(JSON.parse(JSON.stringify(suppIex.capturedInput.closeCorroborationSnapshot))),
      ),
    ).toBe(true)
    const suppIexMat = toVerificationMaterial(suppIex)
    expect(quoteBoundLiquidationSnapshotIssues(suppIexMat.material, suppIexMat.binding)).toEqual([])

    // --- Path 2b: Supplemental ENTRY_PRICING snapshot retry (zero IEX trades, Webull MQTT tick at $200.00) ---
    const loadedPurposesMqtt: string[] = []
    const supplementalMqttMarket: IntradayMarketDataService = {
      check: Effect.void,
      loadSnapshot: (query) =>
        Effect.sync(() => {
          loadedPurposesMqtt.push(query.purpose ?? 'signal')
          if (query.purpose === IntradaySnapshotPurpose.EntryPricing) {
            return buildCustomSnapshot(query, {
              bidPrice: 199.9,
              askPrice: 204.5,
              webullTickPrice: '200.00',
            })
          }
          return buildCustomSnapshot(query, { bidPrice: 199.9, askPrice: 204.5 })
        }),
      verifyReference: fixtureStreamingReference,
    }
    const suppMqtt = await captureV62Close({
      marketData: supplementalMqttMarket,
      quantityAtoms: (10n * quantityScale).toString(),
      release: true,
      profitExitRequested: true,
    })
    expect(loadedPurposesMqtt).toEqual(['LIQUIDATION', 'ENTRY_PRICING'])
    expect(suppMqtt.capturedInput.closeLimitSlippageBps).toBe(0)
    expect(suppMqtt.capturedInput.targetPlan.targets[0]?.referencePriceMicros).toBe('200000000')
    expect(suppMqtt.capturedInput.closeCorroborationSnapshot).toBeDefined()
    const suppMqttMat = toVerificationMaterial(suppMqtt)
    expect(quoteBoundLiquidationSnapshotIssues(suppMqttMat.material, suppMqttMat.binding)).toEqual([])

    // --- Path 2c: SHORT protection-release close with compacted plannerInput (brokerState omitted) ---
    const suppShortMarket: IntradayMarketDataService = {
      check: Effect.void,
      loadSnapshot: (query) =>
        Effect.sync(() => {
          if (query.purpose === IntradaySnapshotPurpose.EntryPricing) {
            return buildCustomSnapshot(query, {
              bidPrice: 195.5,
              askPrice: 200.1,
              webullTickPrice: '200.00',
            })
          }
          return buildCustomSnapshot(query, { bidPrice: 195.5, askPrice: 200.1 })
        }),
      verifyReference: fixtureStreamingReference,
    }
    const suppShort = await captureV62Close({
      marketData: suppShortMarket,
      quantityAtoms: (-10n * quantityScale).toString(),
      release: true,
      profitExitRequested: true,
    })
    expect(suppShort.capturedInput.targetPlan.targets[0]?.referencePriceMicros).toBe('200000000')
    const suppShortCompactedMat = toVerificationMaterial(suppShort, { compactPlannerBrokerState: true })
    expect(quoteBoundLiquidationSnapshotIssues(suppShortCompactedMat.material, suppShortCompactedMat.binding)).toEqual(
      [],
    )

    // --- Fail-closed negative cases for Path 2 ---
    // 1. Omitted closeCorroborationSnapshot
    const omittedCorr = toVerificationMaterial(suppIex, { closeCorroborationSnapshot: 'OMIT' })
    expect(quoteBoundLiquidationSnapshotIssues(omittedCorr.material, omittedCorr.binding).length).toBeGreaterThan(0)

    // 2. Tampered trade price in closeCorroborationSnapshot.rows
    const tamperedRowsCorr = structuredClone(suppIex.capturedInput.closeCorroborationSnapshot!)
    const tradeRow = tamperedRowsCorr.rows.trades.find(
      (r) => typeof r === 'object' && r !== null && (r as { symbol?: string }).symbol === symbol,
    ) as { price: number } | undefined
    if (tradeRow === undefined) throw new Error('expected trade row in corroboration snapshot')
    tradeRow.price = 200.05
    const tamperedRowsMat = toVerificationMaterial(suppIex, { closeCorroborationSnapshot: tamperedRowsCorr })
    expect(
      quoteBoundLiquidationSnapshotIssues(tamperedRowsMat.material, tamperedRowsMat.binding).length,
    ).toBeGreaterThan(0)

    // 3. Tampered closeCorroborationSnapshot.binding (observedAt / purpose / symbols)
    const tamperedBindingCorr = structuredClone(suppIex.capturedInput.closeCorroborationSnapshot!)
    const tamperedBindingMat = toVerificationMaterial(suppIex, {
      closeCorroborationSnapshot: {
        ...tamperedBindingCorr,
        binding: {
          ...tamperedBindingCorr.binding,
          purpose: IntradaySnapshotPurpose.Liquidation,
        },
      },
    })
    expect(
      quoteBoundLiquidationSnapshotIssues(tamperedBindingMat.material, tamperedBindingMat.binding).length,
    ).toBeGreaterThan(0)

    // 4. Tampered referencePrices
    const tamperedSuppPrices = toVerificationMaterial(suppIex, {
      referencePrices: {
        bidPriceMicros: { [symbol]: '199900000' },
        askPriceMicros: { [symbol]: '204500000' },
        priceMicros: { [symbol]: '204500000' },
      },
    })
    expect(
      quoteBoundLiquidationSnapshotIssues(tamperedSuppPrices.material, tamperedSuppPrices.binding).length,
    ).toBeGreaterThan(0)

    // 5. closeCorroborationSnapshot attached when protectionClose is omitted
    const noProtectionCloseMat = toVerificationMaterial(suppIex, { omitProtectionClose: true })
    expect(
      quoteBoundLiquidationSnapshotIssues(noProtectionCloseMat.material, noProtectionCloseMat.binding).length,
    ).toBeGreaterThan(0)

    // 6. closeCorroborationSnapshot attached when primary liquidation snapshot already has a Webull anchor
    const primaryHasAnchorMat = toVerificationMaterial(longMqttTick, {
      closeCorroborationSnapshot: suppIex.capturedInput.closeCorroborationSnapshot,
    })
    expect(
      quoteBoundLiquidationSnapshotIssues(primaryHasAnchorMat.material, primaryHasAnchorMat.binding).length,
    ).toBeGreaterThan(0)

    // 7. closeCorroborationSnapshot attached on a v61 close
    const v61WithCorrMat = toVerificationMaterial(suppIex, {
      protocol: fixtureRuntime.definition.parameters,
    })
    expect(quoteBoundLiquidationSnapshotIssues(v61WithCorrMat.material, v61WithCorrMat.binding).length).toBeGreaterThan(
      0,
    )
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
