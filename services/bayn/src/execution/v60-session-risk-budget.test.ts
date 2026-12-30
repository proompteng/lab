import { describe, expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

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
  type Order,
  type Position,
} from '../broker/alpaca/model'
import { BrokerEnvironment, BrokerProvider, makeBrokerIdentity } from '../broker/identity'
import {
  entryFeatureFlagsVersion,
  RecordedEntryFeatureFlagsSchema,
  resolveBaynFeatureFlagsOverride,
} from '../feature-flags/catalog'
import { candidateJevProtocolV60Document, candidateJevProtocolV60OrderFlowDocument } from '../jev/protocol'
import { v60EquityPolicyHash, v60OrderFlowEquityPolicyHash } from '../jev/protocol-schema'
import { portfolioRiskPolicyHash } from '../jev/portfolio-risk-allocator'
import { v60PortfolioRiskPolicy } from '../jev/v47-equity-policy'
import { committedTripleRisk } from '../jev/xenon-capital'
import {
  constrainAllocationCapitalByBracketRisk,
  inspectBracketRiskBudget,
} from '../observe-composition/decision-builder/bracket-risk-sizing'
import { quantityScale } from '../quantity'
import type { ReconciliationPassResult } from '../reconciler'
import { normalizeSnapshot } from '../reconciliation/broker-normalization'
import { normalizationFixture } from '../reconciliation/broker-normalization.test-support'
import { cachedBrokerStateFixture, nativeBrokerStateFixture } from './broker-state-cache.fixture'
import { IntentState, OrderSide, OrderType, TimeInForce, type Intent } from './contracts'
import { BrokerAccess, grantedCapitalAuthority, makeExecutionAuthority, type ExecutionCapitalLimits } from './authority'
import {
  evaluateEntryRiskBudget,
  evaluateSessionDrawdownState,
  heldBracketRiskBreakdown,
  jevBracketRiskBudgets,
  validateBracketRisk,
} from './mutation-authority/bracket-risk'
import { validateExecutionCapitalLimits } from './mutation-authority/evaluation'
import {
  existingOpeningOrderFundingMicros,
  flattenOpenOrders,
  ocoOrderGroupKey,
  priceOpenOrders,
  validatePendingSellCoverage,
  verifiedWorkingOpeningBracketSets,
} from './mutation-authority/order-pricing'
import { reconciledOpenProtectionOrders } from './reconciled-protection-orders'
import { makeV8PaperExecutionRiskPolicy } from './risk-policy'
import { SubmissionDenialReason, submissionDenialReason } from './submission-denial'
import type { ProtectedEntryTarget } from '../strategy/runtime-decision'

const activeAt = '2026-12-30T15:30:00.000Z'
const accountId = 'paper-account-1'
const authorityGenerationHash = 'a'.repeat(64)
const cycleId = 'b'.repeat(64)
const decisionHash = 'c'.repeat(64)
const v8Policy = Result.getOrThrow(
  makeV8PaperExecutionRiskPolicy(accountId, candidateJevProtocolV60Document.candidateSymbols),
)
const v8PolicyHash = 'd'.repeat(64)

const v8Limits: ExecutionCapitalLimits = {
  maxGrossNotionalMicros: v8Policy.maxGrossExposureMicros,
  maxOrderNotionalMicros: v8Policy.maxOrderNotionalMicros,
  maxPositionNotionalMicros: v8Policy.maxSymbolExposureMicros,
  maxDailyLossMicros: v8Policy.maxDailyLossMicros,
  maxOpenOrders: 10,
}

const makeAccount = (overrides: Partial<Account> = {}): Account => ({
  id: accountId,
  status: AccountStatus.Active,
  currency: 'USD',
  cryptoStatus: null,
  cryptoFeeTier: null,
  cashReportingQuantumMicros: '1' as const,
  nonMarginableBuyingPowerMicros: '400000000000',
  shortingEnabled: true,
  cashMicros: '100000000000',
  equityMicros: '100000000000',
  lastEquityMicros: '100000000000',
  buyingPowerMicros: '400000000000',
  accountBlocked: false,
  tradingBlocked: false,
  tradeSuspendedByUser: false,
  observedAt: activeAt,
  ...overrides,
})

const makePosition = (
  symbol: string,
  shares: bigint,
  marketPriceMicros: bigint,
  overrides: Partial<Position> = {},
): Position => {
  const qtyAtoms = shares * quantityScale
  const value = shares * marketPriceMicros
  return {
    accountId,
    assetId: `asset-${symbol}`,
    symbol,
    exchange: AssetExchange.Nasdaq,
    assetClass: AssetClass.UsEquity,
    side: shares >= 0n ? PositionSide.Long : PositionSide.Short,
    quantityAtoms: qtyAtoms.toString(),
    averageEntryPriceMicros: marketPriceMicros.toString(),
    costBasisMicros: (value < 0n ? -value : value).toString(),
    marketPriceMicros: marketPriceMicros.toString(),
    marketValueMicros: value.toString(),
    unrealizedPnlMicros: '0',
    observedAt: activeAt,
    ...overrides,
  }
}

const makeBracketOrders = (input: {
  readonly idPrefix: string
  readonly symbol: string
  readonly short?: boolean
  readonly shares: bigint
  readonly filledShares?: bigint
  readonly entryLimitMicros: bigint
  readonly stopTriggerMicros: bigint
  readonly stopLimitMicros: bigint
  readonly profitLimitMicros: bigint
  readonly parentStatus?: BrokerOrderStatus
  readonly stopStatus?: BrokerOrderStatus
  readonly profitStatus?: BrokerOrderStatus
  readonly nested?: boolean
}): readonly Order[] => {
  const short = input.short === true
  const qty = (input.shares * quantityScale).toString()
  const filled = ((input.filledShares ?? 0n) * quantityScale).toString()
  const exitSide = short ? BrokerOrderSide.Buy : BrokerOrderSide.Sell
  const stop: Order = {
    accountId,
    brokerOrderId: `${input.idPrefix}-stop`,
    clientOrderId: `${input.idPrefix}-stop-client`,
    parentBrokerOrderId: `${input.idPrefix}-parent`,
    createdAt: activeAt,
    submittedAt: activeAt,
    assetId: `asset-${input.symbol}`,
    symbol: input.symbol,
    assetClass: AssetClass.UsEquity,
    quantityAtoms: qty,
    filledQuantityAtoms: '0',
    orderClass: OrderClass.Bracket,
    orderType: BrokerOrderType.StopLimit,
    side: exitSide,
    timeInForce: BrokerTimeInForce.Day,
    status: input.stopStatus ?? BrokerOrderStatus.Held,
    extendedHours: false,
    stopPriceMicros: input.stopTriggerMicros.toString(),
    limitPriceMicros: input.stopLimitMicros.toString(),
    observedAt: activeAt,
  }
  const profit: Order = {
    accountId,
    brokerOrderId: `${input.idPrefix}-tp`,
    clientOrderId: `${input.idPrefix}-tp-client`,
    parentBrokerOrderId: `${input.idPrefix}-parent`,
    createdAt: activeAt,
    submittedAt: activeAt,
    assetId: `asset-${input.symbol}`,
    symbol: input.symbol,
    assetClass: AssetClass.UsEquity,
    quantityAtoms: qty,
    filledQuantityAtoms: '0',
    orderClass: OrderClass.Bracket,
    orderType: BrokerOrderType.Limit,
    side: exitSide,
    timeInForce: BrokerTimeInForce.Day,
    status:
      input.profitStatus ?? (input.filledShares === input.shares ? BrokerOrderStatus.New : BrokerOrderStatus.Held),
    extendedHours: false,
    limitPriceMicros: input.profitLimitMicros.toString(),
    observedAt: activeAt,
  }
  const parent: Order = {
    accountId,
    brokerOrderId: `${input.idPrefix}-parent`,
    clientOrderId: `${input.idPrefix}-parent-client`,
    createdAt: activeAt,
    submittedAt: activeAt,
    assetId: `asset-${input.symbol}`,
    symbol: input.symbol,
    assetClass: AssetClass.UsEquity,
    quantityAtoms: qty,
    filledQuantityAtoms: filled,
    orderClass: OrderClass.Bracket,
    orderType: BrokerOrderType.Limit,
    side: short ? BrokerOrderSide.Sell : BrokerOrderSide.Buy,
    timeInForce: BrokerTimeInForce.Day,
    status:
      input.parentStatus ??
      (input.filledShares === input.shares
        ? BrokerOrderStatus.Filled
        : (input.filledShares ?? 0n) > 0n
          ? BrokerOrderStatus.PartiallyFilled
          : BrokerOrderStatus.New),
    extendedHours: false,
    limitPriceMicros: input.entryLimitMicros.toString(),
    observedAt: activeAt,
    ...(input.nested === true ? { legs: [stop, profit] } : {}),
  }
  if (input.nested === true) return [parent]
  return input.filledShares === input.shares ? [stop, profit] : [parent, stop, profit]
}

const makeSandboxAuth = () => {
  const auth = Result.getOrThrow(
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
      capitalAuthority: grantedCapitalAuthority(authorityGenerationHash),
      strategy: {
        name: 'jev',
        behaviorHash: '2'.repeat(64),
        parameterHash: '3'.repeat(64),
        parameterSchemaVersion: 'bayn.jev.protocol.v60',
      },
      observedAt: activeAt,
    }),
  )
  if (auth.brokerAccess !== BrokerAccess.Mutation) throw new Error('expected mutation authority')
  return auth
}

const makeIntent = (input: {
  readonly symbol: string
  readonly shares: bigint
  readonly entryMicros: bigint
  readonly stopTriggerMicros: bigint
  readonly stopLimitMicros: bigint
  readonly profitLimitMicros: bigint
  readonly short?: boolean
}): Intent => ({
  schemaVersion: 'bayn.execution-intent.v5',
  intentId: '1'.repeat(64),
  authorityGenerationHash,
  riskDecisionId: '2'.repeat(64),
  strategyName: 'jev',
  cycleId,
  decisionHash,
  policyHash: v8PolicyHash,
  accountId,
  clientOrderId: `c-${input.symbol.toLowerCase()}`,
  symbol: input.symbol,
  side: input.short === true ? OrderSide.Sell : OrderSide.Buy,
  orderType: OrderType.Limit,
  timeInForce: TimeInForce.Day,
  quantityAtoms: (input.shares * quantityScale).toString(),
  limitPriceMicros: input.entryMicros.toString(),
  notionalLimitMicros: (input.shares * input.entryMicros).toString(),
  state: IntentState.Approved,
  createdAt: activeAt,
  protection: {
    _tag: input.short === true ? 'EquityShortBracket' : 'Bracket',
    stopPriceMicros: input.stopTriggerMicros.toString(),
    stopLimitPriceMicros: input.stopLimitMicros.toString(),
    profitLimitPriceMicros: input.profitLimitMicros.toString(),
  },
})

const makeV60EntryDecision = (
  symbol: string,
  entryMicros: string,
  stopTriggerMicros: string,
  stopLimitMicros: string,
  profitLimitMicros: string,
  triple = true,
) =>
  ({
    schemaVersion: 'bayn.jev-entry-target.v7',
    selectedSymbols: [symbol],
    ...(triple
      ? {
          featureFlags: {
            schemaVersion: entryFeatureFlagsVersion,
            xenonTripleRisk: true,
            xenonObservedRanking: false,
          },
        }
      : {}),
    evidence: { observation: { protocol: candidateJevProtocolV60Document } },
    exitPolicy: {
      plans: {
        [symbol]: {
          levels: {
            symbol,
            maximumEntryPriceMicros: entryMicros,
            stopPriceMicros: stopTriggerMicros,
            stopLimitPriceMicros: stopLimitMicros,
            profitLimitPriceMicros: profitLimitMicros,
          },
        },
      },
    },
  }) as unknown as ProtectedEntryTarget

const precision = {
  quantityIncrementAtoms: '1000000000',
  priceIncrementMicros: '10000',
  minimumBuyNotionalMicros: '1000000',
}

describe('V60 PAPER authoritative session high-water risk budget', () => {
  test('computes exact 1-micro integer session headroom, winning-day high-water ratchet, and linear drawdown throttle', () => {
    // At 0bp drawdown on $100,000 high-water mark, exact headroom is $4,000 minus 1 micro.
    const atPeak = Result.getOrThrow(
      evaluateSessionDrawdownState({
        equityMicros: '100000000000',
        recorded: { highWaterEquityMicros: '100000000000', maxDrawdownBpsFloor: 0, priorDenial: false },
        hardHaltDrawdownBps: 400,
        symbol: 'MSFT',
      }),
    )
    expect(atPeak.halted).toBe(false)
    expect(atPeak.incurredLossMicros).toBe(0n)
    expect(atPeak.remainingHeadroomMicros).toBe(3_999_999_999n)
    expect(atPeak.remainingHeadroomMicros * 10_000n < atPeak.highWaterEquityMicros * 400n).toBe(true)
    expect((atPeak.remainingHeadroomMicros + 1n) * 10_000n >= atPeak.highWaterEquityMicros * 400n).toBe(true)

    // Winning-day high-water ratchet raises H above recorded high-water mark.
    const winning = Result.getOrThrow(
      evaluateSessionDrawdownState({
        equityMicros: '105000000000',
        recorded: { highWaterEquityMicros: '100000000000', maxDrawdownBpsFloor: 0, priorDenial: false },
        hardHaltDrawdownBps: 400,
        symbol: 'MSFT',
      }),
    )
    expect(winning.highWaterEquityMicros).toBe(105_000_000_000n)
    expect(winning.remainingHeadroomMicros).toBe(4_199_999_999n)

    // Halfway drawdown (200bp): per-order 210bp ceiling throttles linearly to exact 105bp of current equity.
    const halfDrawdown = Result.getOrThrow(
      evaluateSessionDrawdownState({
        equityMicros: '98000000000',
        recorded: { highWaterEquityMicros: '100000000000', maxDrawdownBpsFloor: 0, priorDenial: false },
        hardHaltDrawdownBps: 400,
        symbol: 'MSFT',
      }),
    )
    const evalHalf = Result.getOrThrow(
      evaluateEntryRiskBudget({
        equityMicros: 98_000_000_000n,
        positions: [],
        openOrders: [],
        budgets: jevBracketRiskBudgets({
          equityMicros: 98_000_000_000n,
          maxAggregateOpenRiskBps: 1_125,
          maxDailyLossMicros: 12_000_000_000n,
          dailyAnchorEquityMicros: 100_000_000_000n,
          maxDrawdownMicros: 16_867_370_000n,
          peakEquityMicros: 100_000_000_000n,
          sessionHeadroomMicros: halfDrawdown.remainingHeadroomMicros,
        }),
        sessionDrawdown: halfDrawdown,
        entryRiskBudgetBps: 210,
        baseMaxOrderRiskMicros: (98_000_000_000n * 210n) / 10_000n,
      }),
    )
    expect(evalHalf.bindingAggregateBudget).toBe('session')
    expect(evalHalf.maxOrderRiskMicros).toBe((98_000_000_000n * 105n) / 10_000n)
    expect(evalHalf.bindingOrderBudget).toBe('order')

    // At 0bp drawdown, full 210bp per-order ceiling is preserved (no accidental over-restriction).
    const evalZero = Result.getOrThrow(
      evaluateEntryRiskBudget({
        equityMicros: 100_000_000_000n,
        positions: [],
        openOrders: [],
        budgets: jevBracketRiskBudgets({
          equityMicros: 100_000_000_000n,
          maxAggregateOpenRiskBps: 1_125,
          maxDailyLossMicros: 12_000_000_000n,
          dailyAnchorEquityMicros: 100_000_000_000n,
          maxDrawdownMicros: 16_867_370_000n,
          peakEquityMicros: 100_000_000_000n,
          sessionHeadroomMicros: atPeak.remainingHeadroomMicros,
        }),
        sessionDrawdown: atPeak,
        entryRiskBudgetBps: 210,
        baseMaxOrderRiskMicros: 2_100_000_000n,
      }),
    )
    expect(evalZero.maxOrderRiskMicros).toBe(2_100_000_000n)

    // Lower existing limits still win: 1x open (375bp < 400bp), daily, and lifetime drawdown.
    const oneXOpen = Result.getOrThrow(
      evaluateEntryRiskBudget({
        equityMicros: 100_000_000_000n,
        positions: [],
        openOrders: [],
        budgets: jevBracketRiskBudgets({
          equityMicros: 100_000_000_000n,
          maxAggregateOpenRiskBps: 375,
          maxDailyLossMicros: 4_000_000_000n,
          dailyAnchorEquityMicros: 100_000_000_000n,
          maxDrawdownMicros: 10_000_000_000n,
          peakEquityMicros: 100_000_000_000n,
          sessionHeadroomMicros: atPeak.remainingHeadroomMicros,
        }),
        sessionDrawdown: atPeak,
        entryRiskBudgetBps: 70,
        baseMaxOrderRiskMicros: 700_000_000n,
      }),
    )
    expect(oneXOpen.bindingAggregateBudget).toBe('open')
    expect(oneXOpen.bindingAggregateLimitMicros).toBe(3_750_000_000n)

    const tightDaily = Result.getOrThrow(
      evaluateEntryRiskBudget({
        equityMicros: 100_000_000_000n,
        positions: [],
        openOrders: [],
        budgets: jevBracketRiskBudgets({
          equityMicros: 100_000_000_000n,
          maxAggregateOpenRiskBps: 1_125,
          maxDailyLossMicros: 1_500_000_000n,
          dailyAnchorEquityMicros: 100_000_000_000n,
          maxDrawdownMicros: 10_000_000_000n,
          peakEquityMicros: 100_000_000_000n,
          sessionHeadroomMicros: atPeak.remainingHeadroomMicros,
        }),
        sessionDrawdown: atPeak,
      }),
    )
    expect(tightDaily.bindingAggregateBudget).toBe('daily')

    const tightDrawdown = Result.getOrThrow(
      evaluateEntryRiskBudget({
        equityMicros: 100_000_000_000n,
        positions: [],
        openOrders: [],
        budgets: jevBracketRiskBudgets({
          equityMicros: 100_000_000_000n,
          maxAggregateOpenRiskBps: 1_125,
          maxDailyLossMicros: 12_000_000_000n,
          dailyAnchorEquityMicros: 100_000_000_000n,
          maxDrawdownMicros: 1_200_000_000n,
          peakEquityMicros: 100_000_000_000n,
          sessionHeadroomMicros: atPeak.remainingHeadroomMicros,
        }),
        sessionDrawdown: atPeak,
      }),
    )
    expect(tightDrawdown.bindingAggregateBudget).toBe('drawdown')
  })

  test('Wednesday overlapping PAPER scenario: clips MSFT inside remaining 4% headroom and never latches on projected refusal', () => {
    // IWM ~88bp ($880) + INTC ~112bp ($1,120) held = 200bp ($2,000) marked risk on $100k equity.
    const iwmPos = makePosition('IWM', 440n, 200_000_000n)
    const iwmOrders = makeBracketOrders({
      idPrefix: 'iwm',
      symbol: 'IWM',
      shares: 440n,
      filledShares: 440n,
      entryLimitMicros: 200_000_000n,
      stopTriggerMicros: 198_100_000n,
      stopLimitMicros: 198_000_000n,
      profitLimitMicros: 210_000_000n,
    })
    const intcPos = makePosition('INTC', 560n, 20_000_000n)
    const intcOrders = makeBracketOrders({
      idPrefix: 'intc',
      symbol: 'INTC',
      shares: 560n,
      filledShares: 560n,
      entryLimitMicros: 20_000_000n,
      stopTriggerMicros: 18_100_000n,
      stopLimitMicros: 18_000_000n,
      profitLimitMicros: 25_000_000n,
    })
    const auth = makeSandboxAuth()
    // Propose MSFT entry that would exceed remaining headroom when broker marks widen adversely.
    const msftIntent = makeIntent({
      symbol: 'MSFT',
      shares: 100n,
      entryMicros: 400_000_000n,
      stopTriggerMicros: 381_000_000n,
      stopLimitMicros: 380_000_000n, // $2,000 risk + fees -> pushes total over $3,999.999999
      profitLimitMicros: 430_000_000n,
    })
    const checkWithPositions = (positions: readonly Position[], openOrders: readonly Order[]) => {
      const notionals = Result.getOrThrow(priceOpenOrders(openOrders))
      return validateExecutionCapitalLimits(
        auth,
        v8Limits,
        msftIntent,
        { account: makeAccount(), positions, openOrders },
        () =>
          Result.succeed({
            proposedExposureNotional: BigInt(msftIntent.notionalLimitMicros),
            proposedOrderNotional: BigInt(msftIntent.notionalLimitMicros),
            openOrderNotionals: notionals,
            buyingPowerMicros: '400000000000',
          }),
        {
          closeOnly: false,
          maxBrokerStateAgeMs: 300_000,
          maxNetExposureMicros: v8Policy.maxNetExposureMicros,
          currentDailyTradedNotionalMicros: '0',
          dayStartEquityMicros: '100000000000',
          maxDailyTradedNotionalMicros: null,
          peakEquityMicros: '100000000000',
          maxDrawdownMicros: v8Policy.maxDrawdownMicros,
          riskPolicySchemaVersion: 'bayn.execution-risk-policy.v8',
          committedXenonTripleRisk: true,
          sessionDrawdown: { highWaterEquityMicros: '100000000000', maxDrawdownBpsFloor: 0, priorDenial: false },
        },
      )
    }

    const refused = checkWithPositions([iwmPos, intcPos], [...iwmOrders, ...intcOrders])
    expect(Result.isFailure(refused)).toBe(true)
    if (Result.isFailure(refused)) {
      expect(refused.failure).toMatchObject({
        _tag: 'ProjectedEntryRiskExceeded',
        budget: 'session',
        remainingMicros: '3999999999',
      })
      // Projected refusal MUST map to PROJECTED_ENTRY_RISK_EXCEEDED, never SESSION_DRAWDOWN_HALTED.
      expect(submissionDenialReason(refused.failure)).toBe(SubmissionDenialReason.ProjectedEntryRiskExceeded)
    }

    // With slightly smaller MSFT size (99 shares), the order still trades cleanly (no over-restriction / no latch).
    const smallerMsft = {
      ...msftIntent,
      quantityAtoms: (99n * quantityScale).toString(),
      notionalLimitMicros: (99n * 400_000_000n).toString(),
    }
    const notionals = Result.getOrThrow(priceOpenOrders([...iwmOrders, ...intcOrders]))
    const allowed = validateExecutionCapitalLimits(
      auth,
      v8Limits,
      smallerMsft,
      { account: makeAccount(), positions: [iwmPos, intcPos], openOrders: [...iwmOrders, ...intcOrders] },
      () =>
        Result.succeed({
          proposedExposureNotional: BigInt(smallerMsft.notionalLimitMicros),
          proposedOrderNotional: BigInt(smallerMsft.notionalLimitMicros),
          openOrderNotionals: notionals,
          buyingPowerMicros: '400000000000',
        }),
      {
        closeOnly: false,
        maxBrokerStateAgeMs: 300_000,
        maxNetExposureMicros: v8Policy.maxNetExposureMicros,
        currentDailyTradedNotionalMicros: '0',
        dayStartEquityMicros: '100000000000',
        maxDailyTradedNotionalMicros: null,
        peakEquityMicros: '100000000000',
        maxDrawdownMicros: v8Policy.maxDrawdownMicros,
        riskPolicySchemaVersion: 'bayn.execution-risk-policy.v8',
        committedXenonTripleRisk: true,
        sessionDrawdown: { highWaterEquityMicros: '100000000000', maxDrawdownBpsFloor: 0, priorDenial: false },
      },
    )
    expect(Result.isSuccess(allowed)).toBe(true)
  })

  test('prices unfilled and partially filled LONG and SHORT opening brackets without OCO double counting', () => {
    // 1. Unfilled working opening LONG bracket + unfilled working opening SHORT bracket (nested & flat).
    const openLongFlat = makeBracketOrders({
      idPrefix: 'ol',
      symbol: 'IWM',
      shares: 100n,
      filledShares: 0n,
      entryLimitMicros: 200_000_000n,
      stopTriggerMicros: 195_500_000n,
      stopLimitMicros: 195_000_000n, // $500 price risk
      profitLimitMicros: 215_000_000n,
    })
    const openShortNested = makeBracketOrders({
      idPrefix: 'os',
      symbol: 'AMD',
      short: true,
      shares: 50n,
      filledShares: 0n,
      entryLimitMicros: 100_000_000n,
      stopTriggerMicros: 104_500_000n,
      stopLimitMicros: 105_000_000n, // $250 price risk
      profitLimitMicros: 90_000_000n,
      nested: true,
    })

    const combined = [...openLongFlat, ...openShortNested]
    const breakdown = Result.getOrThrow(heldBracketRiskBreakdown([], combined, activeAt))
    expect(breakdown.heldMarkedRiskMicros).toBe(0n)
    expect(breakdown.openReservationRiskMicros).toBeGreaterThan(750_000_000n)
    expect(breakdown.openReservationRiskMicros).toBeLessThan(760_000_000n)
    expect(breakdown.totalRiskMicros).toBe(breakdown.openReservationRiskMicros)

    // Contingent exit children do not fail PendingSellUncovered or inflate opening funding.
    const flat = Result.getOrThrow(flattenOpenOrders(combined))
    const sets = verifiedWorkingOpeningBracketSets(flat)
    expect(sets.parentIds.size).toBe(2)
    expect(sets.shortParentIds.has('os-parent')).toBe(true)
    expect(sets.contingentChildIds.size).toBe(4)

    expect(
      Result.isSuccess(
        validatePendingSellCoverage(
          { account: makeAccount(), positions: [], openOrders: combined },
          { allowOpeningShortBrackets: true },
        ),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        validatePendingSellCoverage(
          { account: makeAccount(), positions: [], openOrders: combined },
          { allowOpeningShortBrackets: false },
        ),
      ),
    ).toBe(true)

    const priced = Result.getOrThrow(priceOpenOrders(flat))
    const nonChildPending = flat
      .filter((order) => !sets.contingentChildIds.has(order.brokerOrderId))
      .map((order) => ({
        symbol: order.symbol,
        side: order.side === BrokerOrderSide.Buy ? ('BUY' as const) : ('SELL' as const),
        amount: (() => {
          const v = priced.get(order.brokerOrderId)!
          return v < 0n ? -v : v
        })(),
        group: ocoOrderGroupKey(order),
        remainingAtoms: BigInt(order.quantityAtoms!) - BigInt(order.filledQuantityAtoms),
      }))
    // Long 100 * $200 = $20,000 + short collateral 1.5 * 50 * $100 = $7,500 => exact $27,500.
    expect(existingOpeningOrderFundingMicros([], nonChildPending)).toBe(27_500_000_000n)

    // 2. Partially filled LONG (40 filled / 100 total, mark moved to $199) and SHORT (20 filled / 60 total, mark $101).
    const partialLongPos = makePosition('IWM', 40n, 199_000_000n)
    const partialLongOrders = makeBracketOrders({
      idPrefix: 'pl',
      symbol: 'IWM',
      shares: 100n,
      filledShares: 40n,
      entryLimitMicros: 200_000_000n,
      stopTriggerMicros: 195_500_000n,
      stopLimitMicros: 195_000_000n, // filled: 40 * $4 = $160; unfilled: 60 * $5 = $300
      profitLimitMicros: 215_000_000n,
    })
    const partialShortPos = makePosition('AMD', -20n, 101_000_000n)
    const partialShortOrders = makeBracketOrders({
      idPrefix: 'ps',
      symbol: 'AMD',
      short: true,
      shares: 60n,
      filledShares: 20n,
      entryLimitMicros: 100_000_000n,
      stopTriggerMicros: 104_500_000n,
      stopLimitMicros: 105_000_000n, // filled: 20 * $4 = $80; unfilled: 40 * $5 = $200
      profitLimitMicros: 90_000_000n,
    })
    const partialBreakdown = Result.getOrThrow(
      heldBracketRiskBreakdown(
        [partialLongPos, partialShortPos],
        [...partialLongOrders, ...partialShortOrders],
        undefined,
      ),
    )
    expect(partialBreakdown.heldMarkedRiskMicros).toBe(240_000_000n)
    expect(partialBreakdown.openReservationRiskMicros).toBe(500_000_000n)
    expect(partialBreakdown.totalRiskMicros).toBe(740_000_000n)

    // 3. Fail-closed: bare order, missing child, breached partial mark, missing position for partial fill.
    const bareOrder = makeBracketOrders({
      idPrefix: 'bare',
      symbol: 'NVDA',
      shares: 10n,
      filledShares: 0n,
      entryLimitMicros: 100_000_000n,
      stopTriggerMicros: 95_000_000n,
      stopLimitMicros: 94_000_000n,
      profitLimitMicros: 110_000_000n,
    })[0]!
    expect(Result.isFailure(heldBracketRiskBreakdown([], [bareOrder]))).toBe(true)
    expect(Result.isFailure(heldBracketRiskBreakdown([], partialLongOrders.slice(0, 2)))).toBe(true)
    expect(
      Result.isFailure(heldBracketRiskBreakdown([makePosition('IWM', 40n, 194_000_000n)], partialLongOrders)),
    ).toBe(true)
    expect(Result.isFailure(heldBracketRiskBreakdown([], partialLongOrders))).toBe(true)

    // 4. Bare uncovered sell still fails PendingSellUncovered.
    expect(
      Result.isFailure(
        validatePendingSellCoverage(
          { account: makeAccount(), positions: [], openOrders: [{ ...bareOrder, side: BrokerOrderSide.Sell }] },
          { allowOpeningShortBrackets: true },
        ),
      ),
    ).toBe(true)
  })

  test('reconciledOpenProtectionOrders keeps default strict and admits unfilled opening brackets only when opted in', () => {
    const seed = normalizationFixture(1)
    const bindings = seed.bindings.map((binding) => ({
      ...binding,
      symbol: 'NVDA',
      protection: {
        _tag: 'Bracket' as const,
        stopPriceMicros: '137810000',
        stopLimitPriceMicros: '137530000',
        profitLimitPriceMicros: '161050000',
      },
    }))
    const rows = seed.snapshot.history.orders.rows.map((observed) => {
      const children = (observed.value.legs ?? []).map((child, j) => ({
        ...child,
        symbol: 'NVDA',
        side: BrokerOrderSide.Sell,
        status: BrokerOrderStatus.Held,
        filledQuantityAtoms: '0',
        limitPriceMicros: j === 0 ? '137530000' : '161050000',
        ...(j === 0 ? { stopPriceMicros: '137810000' } : {}),
      }))
      return {
        ...observed,
        value: {
          ...observed.value,
          symbol: 'NVDA',
          side: BrokerOrderSide.Buy,
          status: BrokerOrderStatus.New,
          filledQuantityAtoms: '0',
          limitPriceMicros: '140000000',
          legs: children,
        },
      }
    })
    const snapshot = {
      ...seed.snapshot,
      history: { ...seed.snapshot.history, orders: { ...seed.snapshot.history.orders, rows } },
    }
    const normalized = Result.getOrThrow(normalizeSnapshot(snapshot, bindings))
    const base = nativeBrokerStateFixture(cachedBrokerStateFixture(snapshot.account.value, []))
    const pass: ReconciliationPassResult = {
      ...base,
      brokerState: {
        ...base.brokerState,
        orders: normalized.orderEvents.map((event) => event.order),
      },
      protectionGroups: normalized.protectionGroups,
    }
    expect(reconciledOpenProtectionOrders(pass)).toBeNull()
    const admitted = reconciledOpenProtectionOrders(pass, { includeOpeningBracketReservations: true })
    expect(admitted).not.toBeNull()
    expect(admitted).toHaveLength(3)
  })

  test('inspectBracketRiskBudget exposes binding limit and clips planning when session drawdown headroom shrinks', () => {
    const base = nativeBrokerStateFixture(cachedBrokerStateFixture(makeAccount(), []))
    const pass: ReconciliationPassResult = {
      ...base,
      riskContext: {
        ...base.riskContext,
        dayStartEquityMicros: '100000000000',
        peakEquityMicros: '100000000000',
        sessionDrawdown: {
          highWaterEquityMicros: '100000000000',
          maxDrawdownBpsFloor: 200,
          priorDenial: false,
        },
      },
    }
    const decision = makeV60EntryDecision('MSFT', '400000000', '390000000', '389000000', '440000000', true)
    const inspected = Result.getOrThrow(
      inspectBracketRiskBudget({
        equityMicros: 98_000_000_000n,
        protocolSchemaVersion: 'bayn.jev.protocol.v60',
        riskPolicySchemaVersion: 'bayn.execution-risk-policy.v8',
        maxDailyLossMicros: v8Policy.maxDailyLossMicros,
        maxDrawdownMicros: v8Policy.maxDrawdownMicros,
        reconciliation: pass,
        entryDecision: decision,
      }),
    )
    expect(inspected.evaluation.bindingAggregateBudget).toBe('session')
    expect(inspected.evaluation.bindingOrderBudget).toBe('order')
    expect(inspected.evaluation.existingRisk.totalRiskMicros).toBe(0n)
    expect(inspected.evaluation.remainingAggregateRiskMicros).toBe(1_999_999_999n)
    expect(inspected.evaluation.maxOrderRiskMicros).toBe(1_029_000_000n)

    const sized = Result.getOrThrow(
      constrainAllocationCapitalByBracketRisk({
        allocationCapitalMicros: 60_000_000_000n, // ~150 shares * $11 stop-limit = ~$1,650 > $1,029 throttled cap
        equityMicros: 98_000_000_000n,
        protocolSchemaVersion: 'bayn.jev.protocol.v60',
        riskPolicySchemaVersion: 'bayn.execution-risk-policy.v8',
        maxDailyLossMicros: v8Policy.maxDailyLossMicros,
        maxDrawdownMicros: v8Policy.maxDrawdownMicros,
        reconciliation: pass,
        entryDecision: decision,
        planningTargetWeights: { MSFT: 1 },
        bidPriceMicros: { MSFT: '399900000' },
        askPriceMicros: { MSFT: '400000000' },
        maximumBuyQuantityAtoms: { MSFT: '500000000000' },
        maximumSellQuantityAtoms: { MSFT: '500000000000' },
        entryLimitSlippageBps: 0,
        precision,
      }),
    )
    expect(sized).toBeGreaterThan(0n)
    expect(sized).toBeLessThan(60_000_000_000n)
  })

  test('same-cycle multi-leg proposal sums risk across all legs inside remaining 4% session headroom', () => {
    const seed = normalizationFixture(1)
    const bindings = seed.bindings.map((binding) => ({
      ...binding,
      symbol: 'IWM',
      quantityAtoms: (440n * quantityScale).toString(),
      protection: {
        _tag: 'Bracket' as const,
        stopPriceMicros: '198100000',
        stopLimitPriceMicros: '198000000',
        profitLimitPriceMicros: '210000000',
      },
    }))
    const rows = seed.snapshot.history.orders.rows.map((observed) => {
      const children = (observed.value.legs ?? []).map((child, j) => ({
        ...child,
        symbol: 'IWM',
        side: BrokerOrderSide.Sell,
        status: j === 0 ? BrokerOrderStatus.Held : BrokerOrderStatus.New,
        limitPriceMicros: j === 0 ? '198000000' : '210000000',
        ...(j === 0 ? { stopPriceMicros: '198100000' } : {}),
      }))
      return {
        ...observed,
        value: {
          ...observed.value,
          symbol: 'IWM',
          side: BrokerOrderSide.Buy,
          quantityAtoms: (440n * quantityScale).toString(),
          filledQuantityAtoms: (440n * quantityScale).toString(),
          status: BrokerOrderStatus.Filled,
          legs: children.map((child) => ({ ...child, quantityAtoms: (440n * quantityScale).toString() })),
        },
      }
    })
    const snapshot = {
      ...seed.snapshot,
      history: { ...seed.snapshot.history, orders: { ...seed.snapshot.history.orders, rows } },
    }
    const normalized = Result.getOrThrow(normalizeSnapshot(snapshot, bindings))
    const heldIwm = makePosition('IWM', 440n, 200_000_000n, { accountId: snapshot.account.value.id })
    const acct = { ...snapshot.account.value, equityMicros: '99500000000', lastEquityMicros: '100000000000' }
    const base = nativeBrokerStateFixture(cachedBrokerStateFixture(acct, [heldIwm]))
    const pass: ReconciliationPassResult = {
      ...base,
      brokerState: {
        ...base.brokerState,
        orders: normalized.orderEvents.map((event) => event.order),
      },
      protectionGroups: normalized.protectionGroups,
      riskContext: {
        ...base.riskContext,
        dayStartEquityMicros: '100000000000',
        peakEquityMicros: '100000000000',
        sessionDrawdown: {
          highWaterEquityMicros: '100000000000', // $500 incurred loss -> ~$3,500 left, minus ~$880 held => ~$2,620 left
          maxDrawdownBpsFloor: 50,
          priorDenial: false,
        },
      },
    }
    const multiLegDecision = {
      schemaVersion: 'bayn.jev-entry-target.v7',
      selectedSymbols: ['MSFT', 'AMD'],
      featureFlags: {
        schemaVersion: entryFeatureFlagsVersion,
        xenonTripleRisk: true,
        xenonObservedRanking: false,
      },
      evidence: { observation: { protocol: candidateJevProtocolV60Document } },
      exitPolicy: {
        plans: {
          MSFT: {
            levels: {
              symbol: 'MSFT',
              maximumEntryPriceMicros: '400000000',
              stopPriceMicros: '390000000',
              stopLimitPriceMicros: '389000000', // $11/share
              profitLimitPriceMicros: '440000000',
            },
          },
          AMD: {
            schemaVersion: 'bayn.jev-short-funded-exit-plan.v1',
            levels: {
              symbol: 'AMD',
              minimumEntryPriceMicros: '100000000',
              stopPriceMicros: '104500000',
              stopLimitPriceMicros: '105000000', // $5/share short
              profitLimitPriceMicros: '85000000',
            },
          },
        },
      },
    } as unknown as ProtectedEntryTarget
    const inspected = Result.getOrThrow(
      inspectBracketRiskBudget({
        equityMicros: 99_500_000_000n,
        protocolSchemaVersion: 'bayn.jev.protocol.v60',
        riskPolicySchemaVersion: 'bayn.execution-risk-policy.v8',
        maxDailyLossMicros: v8Policy.maxDailyLossMicros,
        maxDrawdownMicros: v8Policy.maxDrawdownMicros,
        reconciliation: pass,
        entryDecision: multiLegDecision,
      }),
    )
    expect(inspected.evaluation.bindingAggregateBudget).toBe('session')
    expect(inspected.evaluation.existingRisk.heldMarkedRiskMicros).toBeGreaterThan(880_000_000n)
    expect(inspected.evaluation.existingRisk.openReservationRiskMicros).toBe(0n)
    expect(inspected.evaluation.remainingAggregateRiskMicros).toBeLessThan(2_620_000_000n)
    expect(inspected.evaluation.remainingAggregateRiskMicros).toBeGreaterThan(2_600_000_000n)

    const sized = Result.getOrThrow(
      constrainAllocationCapitalByBracketRisk({
        allocationCapitalMicros: 120_000_000_000n, // oversized raw basket -> clips both legs together
        equityMicros: 99_500_000_000n,
        protocolSchemaVersion: 'bayn.jev.protocol.v60',
        riskPolicySchemaVersion: 'bayn.execution-risk-policy.v8',
        maxDailyLossMicros: v8Policy.maxDailyLossMicros,
        maxDrawdownMicros: v8Policy.maxDrawdownMicros,
        reconciliation: pass,
        entryDecision: multiLegDecision,
        planningTargetWeights: { MSFT: 0.5, AMD: -0.5 },
        bidPriceMicros: { MSFT: '399900000', AMD: '100000000' },
        askPriceMicros: { MSFT: '400000000', AMD: '100100000' },
        maximumBuyQuantityAtoms: { MSFT: '500000000000', AMD: '500000000000' },
        maximumSellQuantityAtoms: { MSFT: '500000000000', AMD: '500000000000' },
        entryLimitSlippageBps: 0,
        precision,
      }),
    )
    expect(sized).toBeGreaterThan(0n)
    expect(sized).toBeLessThan(120_000_000_000n)
  })

  test('preserves sealed V60 hashes and historical 1x/3x v3 receipt replay semantics', () => {
    expect(v60EquityPolicyHash).toBe('1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab')
    expect(v60OrderFlowEquityPolicyHash).toBe(candidateJevProtocolV60OrderFlowDocument.equityPolicyHash)
    expect(Result.isSuccess(portfolioRiskPolicyHash(v60PortfolioRiskPolicy))).toBe(true)

    const decodeV3 = Schema.decodeUnknownSync(RecordedEntryFeatureFlagsSchema)
    expect(
      decodeV3({ schemaVersion: entryFeatureFlagsVersion, xenonTripleRisk: false, xenonObservedRanking: false }),
    ).toEqual({ schemaVersion: entryFeatureFlagsVersion, xenonTripleRisk: false, xenonObservedRanking: false })
    expect(
      decodeV3({ schemaVersion: entryFeatureFlagsVersion, xenonTripleRisk: true, xenonObservedRanking: false }),
    ).toEqual({ schemaVersion: entryFeatureFlagsVersion, xenonTripleRisk: true, xenonObservedRanking: false })

    const oneX = makeV60EntryDecision('MSFT', '400000000', '390000000', '389000000', '440000000', false)
    const oneXExplicit = {
      ...oneX,
      featureFlags: {
        schemaVersion: entryFeatureFlagsVersion,
        ...resolveBaynFeatureFlagsOverride({ xenonTripleRisk: false, xenonObservedRanking: false }),
      },
    }
    const threeX = makeV60EntryDecision('MSFT', '400000000', '390000000', '389000000', '440000000', true)
    expect(committedTripleRisk(oneX)).toBe(false)
    expect(committedTripleRisk(oneXExplicit)).toBe(false)
    expect(committedTripleRisk(threeX)).toBe(true)
    expect(
      validateBracketRisk(
        { account: makeAccount(), positions: [], openOrders: [] },
        makeIntent({
          symbol: 'MSFT',
          shares: 1n,
          entryMicros: 400_000_000n,
          stopTriggerMicros: 390_000_000n,
          stopLimitMicros: 389_000_000n,
          profitLimitMicros: 440_000_000n,
        }),
        {
          _tag: 'Bracket',
          stopPriceMicros: '390000000',
          stopLimitPriceMicros: '389000000',
          profitLimitPriceMicros: '440000000',
        },
        jevBracketRiskBudgets({
          equityMicros: 100_000_000_000n,
          maxAggregateOpenRiskBps: 1_125,
          maxDailyLossMicros: 12_000_000_000n,
          dailyAnchorEquityMicros: 100_000_000_000n,
          maxDrawdownMicros: 16_867_370_000n,
          peakEquityMicros: 100_000_000_000n,
          sessionHeadroomMicros: 3_999_999_999n,
        }),
      ),
    ).toEqual(Result.succeed(undefined))
  })
})
