import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import {
  AssetClass,
  AssetExchange,
  OrderSide as BrokerOrderSide,
  OrderStatus as BrokerOrderStatus,
  PositionSide,
  type Position,
} from '../../broker/alpaca/model'
import { validateBracketRisk, jevBracketRiskBudgets } from '../../execution/mutation-authority/bracket-risk'
import { reconciledOpenProtectionOrders } from '../../execution/reconciled-protection-orders'
import { portfolioRiskPolicyForProtocol } from '../../jev/v47-equity-policy'
import type { ReconciliationPassResult } from '../../reconciler'
import { normalizeSnapshot } from '../../reconciliation/broker-normalization'
import { normalizationFixture } from '../../reconciliation/broker-normalization.test-support'
import { cachedBrokerStateFixture, nativeBrokerStateFixture } from '../../execution/broker-state-cache.fixture'
import { desiredQuantityAtoms } from '../../strategy/execution-model/fixed-point'
import type { ProtectedEntryTarget } from '../../strategy/runtime-decision'
import { constrainAllocationCapitalByBracketRisk } from './bracket-risk-sizing'

const makeHeldReconciliation = (input: {
  readonly equityMicros: string
  readonly dayStartEquityMicros: string
  readonly peakEquityMicros: string
  readonly heldPriceMicros?: string
  readonly stopPriceMicros?: string
  readonly stopLimitPriceMicros?: string
  readonly profitLimitPriceMicros?: string
  readonly heldStatus?: BrokerOrderStatus
  readonly activeStatus?: BrokerOrderStatus
  readonly withProtectionGroups?: boolean
}): ReconciliationPassResult => {
  const seed = normalizationFixture(1)
  const bindings = seed.bindings.map((binding) => ({
    ...binding,
    symbol: 'NVDA',
    protection: {
      _tag: 'Bracket' as const,
      stopPriceMicros: input.stopPriceMicros ?? '137810000',
      stopLimitPriceMicros: input.stopLimitPriceMicros ?? '137530000',
      profitLimitPriceMicros: input.profitLimitPriceMicros ?? '161050000',
    },
  }))
  const rows = seed.snapshot.history.orders.rows.map((observed) => {
    const children = (observed.value.legs ?? []).map((child, j) => ({
      ...child,
      symbol: 'NVDA',
      side: BrokerOrderSide.Sell,
      status: j === 0 ? (input.heldStatus ?? BrokerOrderStatus.Held) : (input.activeStatus ?? BrokerOrderStatus.New),
      limitPriceMicros:
        j === 0 ? (input.stopLimitPriceMicros ?? '137530000') : (input.profitLimitPriceMicros ?? '161050000'),
      ...(j === 0 ? { stopPriceMicros: input.stopPriceMicros ?? '137810000' } : {}),
    }))
    return {
      ...observed,
      value: { ...observed.value, symbol: 'NVDA', side: BrokerOrderSide.Buy, legs: children },
    }
  })
  const snapshot = {
    ...seed.snapshot,
    history: { ...seed.snapshot.history, orders: { ...seed.snapshot.history.orders, rows } },
  }
  const normalized = Result.getOrThrow(normalizeSnapshot(snapshot, bindings))
  const account = {
    ...snapshot.account.value,
    equityMicros: input.equityMicros,
    lastEquityMicros: input.dayStartEquityMicros,
  }
  const mark = input.heldPriceMicros ?? '140000000'
  const positions: readonly Position[] = [
    {
      accountId: account.id,
      assetId: 'asset-0',
      symbol: 'NVDA',
      exchange: AssetExchange.Nasdaq,
      assetClass: AssetClass.UsEquity,
      side: PositionSide.Long,
      quantityAtoms: '1000000000',
      averageEntryPriceMicros: '140000000',
      costBasisMicros: '140000000',
      marketPriceMicros: mark,
      marketValueMicros: mark,
      unrealizedPnlMicros: (BigInt(mark) - 140_000_000n).toString(),
      observedAt: account.observedAt,
    },
  ]
  const base = nativeBrokerStateFixture(cachedBrokerStateFixture(account, positions))
  return {
    ...base,
    brokerState: {
      ...base.brokerState,
      orders: normalized.orderEvents.map((event) => event.order),
    },
    riskContext: {
      ...base.riskContext,
      dayStartEquityMicros: input.dayStartEquityMicros,
      peakEquityMicros: input.peakEquityMicros,
    },
    protectionGroups: input.withProtectionGroups === false ? [] : normalized.protectionGroups,
  }
}

const makeEntryDecision = (
  symbol: string,
  entryPriceMicros: string,
  stopPriceMicros: string,
  stopLimitPriceMicros: string,
) =>
  ({
    selectedSymbols: [symbol],
    exitPolicy: {
      plans: {
        [symbol]: {
          levels: {
            symbol,
            maximumEntryPriceMicros: entryPriceMicros,
            stopPriceMicros,
            stopLimitPriceMicros,
            profitLimitPriceMicros: '780000000',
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

describe('constrainAllocationCapitalByBracketRisk', () => {
  test('leaves allocation capital unchanged when the planned basket fits all budgets', () => {
    const reconciliation = makeHeldReconciliation({
      equityMicros: '93005280000',
      dayStartEquityMicros: '93005280000',
      peakEquityMicros: '93005280000',
    })
    const entryDecision = makeEntryDecision('QQQ', '677130000', '666680000', '665340000')
    const capital = constrainAllocationCapitalByBracketRisk({
      allocationCapitalMicros: 93_005_280_000n,
      equityMicros: 93_005_280_000n,
      protocolSchemaVersion: 'bayn.jev.protocol.v59',
      maxDailyLossMicros: '4000000000',
      maxDrawdownMicros: '10000000000',
      reconciliation,
      entryDecision,
      planningTargetWeights: { QQQ: 0.32 },
      bidPriceMicros: { QQQ: '677100000' },
      askPriceMicros: { QQQ: '677130000' },
      maximumBuyQuantityAtoms: { QQQ: '100000000000' },
      maximumSellQuantityAtoms: { QQQ: '0' },
      entryLimitSlippageBps: 0,
      precision,
    })
    expect(capital).toEqual(Result.succeed(93_005_280_000n))
  })

  test('sizes down allocation capital smoothly so final bracket check passes instead of killing authority', () => {
    // Losing day: dayStart=$93,005.28, equity=$89,092.75 (lost $3,912.53).
    // Daily budget remaining = $4,000 - $3,912.53 = $87.47.
    // Held 1 NVDA at $140 -> stopLimit $137.53 = $2.47 risk.
    // Remaining budget for QQQ = $85.00!
    // QQQ entry $677.13 -> stopLimit $665.34 = $11.79/share.
    // Max admissible whole shares = floor(85.00 / 11.79) = 7 shares ($82.53 risk <= $85.00).
    const reconciliation = makeHeldReconciliation({
      equityMicros: '89092750000',
      dayStartEquityMicros: '93005280000',
      peakEquityMicros: '93005280000',
      heldPriceMicros: '140000000',
      stopPriceMicros: '137810000',
      stopLimitPriceMicros: '137530000',
    })
    const entryDecision = makeEntryDecision('QQQ', '677130000', '666680000', '665340000')
    const sized = constrainAllocationCapitalByBracketRisk({
      allocationCapitalMicros: 89_092_750_000n,
      equityMicros: 89_092_750_000n,
      protocolSchemaVersion: 'bayn.jev.protocol.v59',
      maxDailyLossMicros: '4000000000',
      maxDrawdownMicros: '10000000000',
      reconciliation,
      entryDecision,
      planningTargetWeights: { QQQ: 0.33 },
      bidPriceMicros: { QQQ: '677100000' },
      askPriceMicros: { QQQ: '677130000' },
      maximumBuyQuantityAtoms: { QQQ: '100000000000' },
      maximumSellQuantityAtoms: { QQQ: '0' },
      entryLimitSlippageBps: 0,
      precision,
    })
    expect(Result.isSuccess(sized)).toBe(true)
    if (Result.isFailure(sized)) throw new Error(sized.failure)
    expect(sized.success).toBeLessThan(89_092_750_000n)

    const qty = Result.getOrThrow(desiredQuantityAtoms(sized.success, 0.33, 677_130_000n, { precision }))
    expect(qty).toBe(7_000_000_000n)

    // Verify exact pass at the final validateBracketRisk fence!
    const openOrders = reconciledOpenProtectionOrders(reconciliation)
    if (openOrders === null) throw new Error('expected valid protection orders')
    const { maxAggregateOpenRiskBps } = portfolioRiskPolicyForProtocol({ schemaVersion: 'bayn.jev.protocol.v59' })
    const budgets = jevBracketRiskBudgets({
      equityMicros: 89_092_750_000n,
      maxAggregateOpenRiskBps,
      maxDailyLossMicros: 4_000_000_000n,
      dailyAnchorEquityMicros: 93_005_280_000n,
      maxDrawdownMicros: 10_000_000_000n,
      peakEquityMicros: 93_005_280_000n,
    })
    const fence = validateBracketRisk(
      {
        account: {
          ...reconciliation.brokerState.account,
          id: reconciliation.brokerState.account.accountId,
          status: 'ACTIVE' as never,
          accountBlocked: false,
          tradingBlocked: false,
          tradeSuspendedByUser: false,
          cashReportingQuantumMicros: '1' as const,
          cryptoStatus: null,
          nonMarginableBuyingPowerMicros: null,
          lastEquityMicros: '93005280000',
        },
        positions: reconciliation.brokerState.positions.map((p) => ({
          ...p,
          assetId: 'asset-0',
          exchange: AssetExchange.Nasdaq,
          assetClass: AssetClass.UsEquity,
          side: PositionSide.Long,
        })),
        openOrders,
      },
      { symbol: 'QQQ', quantityAtoms: qty.toString(), limitPriceMicros: '677130000' },
      {
        _tag: 'Bracket',
        stopPriceMicros: '666680000',
        stopLimitPriceMicros: '665340000',
        profitLimitPriceMicros: '780000000',
      },
      budgets,
    )
    expect(Result.isSuccess(fence)).toBe(true)
  })

  test('uses max(dayStartEquityMicros, lastEquityMicros) when lastEquityMicros exceeds dayStartEquityMicros', () => {
    // Overnight loss: dayStart ($90,000) < lastEquity ($93,005.28).
    // With equity $89,092.75 and maxDailyLoss $4,000, true daily budget is $87.47 ($85.00 after NVDA $2.47 held).
    // Using dayStart alone would falsely leave $3,090.28 and pass 43 shares ($506.97 risk) that fail the final fence.
    const reconciliation = makeHeldReconciliation({
      equityMicros: '89092750000',
      dayStartEquityMicros: '90000000000',
      peakEquityMicros: '93005280000',
    })
    const entryDecision = makeEntryDecision('QQQ', '677130000', '666680000', '665340000')
    const baseInput = {
      allocationCapitalMicros: 89_092_750_000n,
      equityMicros: 89_092_750_000n,
      protocolSchemaVersion: 'bayn.jev.protocol.v59',
      maxDailyLossMicros: '4000000000',
      maxDrawdownMicros: '10000000000',
      reconciliation,
      entryDecision,
      planningTargetWeights: { QQQ: 0.33 },
      bidPriceMicros: { QQQ: '677100000' },
      askPriceMicros: { QQQ: '677130000' },
      maximumBuyQuantityAtoms: { QQQ: '100000000000' },
      maximumSellQuantityAtoms: { QQQ: '0' },
      entryLimitSlippageBps: 0,
      precision,
    }
    const withoutLastEquity = constrainAllocationCapitalByBracketRisk(baseInput)
    expect(Result.isSuccess(withoutLastEquity)).toBe(true)
    expect(Result.getOrThrow(withoutLastEquity)).toBe(89_092_750_000n)

    const withLastEquity = constrainAllocationCapitalByBracketRisk({
      ...baseInput,
      lastEquityMicros: '93005280000',
    })
    expect(Result.isSuccess(withLastEquity)).toBe(true)
    const sizedCapital = Result.getOrThrow(withLastEquity)
    expect(sizedCapital).toBeLessThan(89_092_750_000n)

    const sizedQty = Result.getOrThrow(desiredQuantityAtoms(sizedCapital, 0.33, 677_130_000n, { precision }))
    const oversizedQty = Result.getOrThrow(desiredQuantityAtoms(89_092_750_000n, 0.33, 677_130_000n, { precision }))
    expect(sizedQty).toBe(7_000_000_000n)
    expect(oversizedQty).toBe(43_000_000_000n)

    const openOrders = reconciledOpenProtectionOrders(reconciliation)
    if (openOrders === null) throw new Error('expected valid protection orders')
    const { maxAggregateOpenRiskBps } = portfolioRiskPolicyForProtocol({ schemaVersion: 'bayn.jev.protocol.v59' })
    const budgets = jevBracketRiskBudgets({
      equityMicros: 89_092_750_000n,
      maxAggregateOpenRiskBps,
      maxDailyLossMicros: 4_000_000_000n,
      dailyAnchorEquityMicros: 93_005_280_000n,
      maxDrawdownMicros: 10_000_000_000n,
      peakEquityMicros: 93_005_280_000n,
    })
    const snapshot = {
      account: {
        ...reconciliation.brokerState.account,
        id: reconciliation.brokerState.account.accountId,
        status: 'ACTIVE' as never,
        accountBlocked: false,
        tradingBlocked: false,
        tradeSuspendedByUser: false,
        cashReportingQuantumMicros: '1' as const,
        cryptoStatus: null,
        nonMarginableBuyingPowerMicros: null,
        lastEquityMicros: '93005280000',
      },
      positions: reconciliation.brokerState.positions.map((p) => ({
        ...p,
        assetId: 'asset-0',
        exchange: AssetExchange.Nasdaq as const,
        assetClass: AssetClass.UsEquity as const,
        side: PositionSide.Long as const,
      })),
      openOrders,
    }
    const protection = {
      _tag: 'Bracket' as const,
      stopPriceMicros: '666680000',
      stopLimitPriceMicros: '665340000',
      profitLimitPriceMicros: '780000000',
    }
    expect(
      Result.isSuccess(
        validateBracketRisk(
          snapshot,
          { symbol: 'QQQ', quantityAtoms: sizedQty.toString(), limitPriceMicros: '677130000' },
          protection,
          budgets,
        ),
      ),
    ).toBe(true)
    expect(
      validateBracketRisk(
        snapshot,
        { symbol: 'QQQ', quantityAtoms: oversizedQty.toString(), limitPriceMicros: '677130000' },
        protection,
        budgets,
      ),
    ).toMatchObject({
      _tag: 'Failure',
      failure: { _tag: 'ProjectedEntryRiskExceeded', budget: 'daily' },
    })
  })

  test('abstains when remaining budget cannot fund 1 whole share, is exhausted, or protection is unverified', () => {
    const entryDecision = makeEntryDecision('QQQ', '677130000', '666680000', '665340000')
    const baseInput = {
      protocolSchemaVersion: 'bayn.jev.protocol.v59',
      maxDailyLossMicros: '4000000000',
      maxDrawdownMicros: '10000000000',
      entryDecision,
      planningTargetWeights: { QQQ: 0.33 },
      bidPriceMicros: { QQQ: '677100000' },
      askPriceMicros: { QQQ: '677130000' },
      maximumBuyQuantityAtoms: { QQQ: '100000000000' },
      maximumSellQuantityAtoms: { QQQ: '0' },
      entryLimitSlippageBps: 0,
      precision,
    }

    // Only $10.00 remaining (needs $11.79 for 1 share of QQQ).
    const tooTight = makeHeldReconciliation({
      equityMicros: '89017750000',
      dayStartEquityMicros: '93005280000',
      peakEquityMicros: '93005280000',
    })
    expect(
      Result.isFailure(
        constrainAllocationCapitalByBracketRisk({
          ...baseInput,
          allocationCapitalMicros: 89_017_750_000n,
          equityMicros: 89_017_750_000n,
          reconciliation: tooTight,
        }),
      ),
    ).toBe(true)

    // Unverified protection groups fail cleanly.
    const unverifiedGroups = makeHeldReconciliation({
      equityMicros: '93005280000',
      dayStartEquityMicros: '93005280000',
      peakEquityMicros: '93005280000',
      withProtectionGroups: false,
    })
    expect(
      Result.isFailure(
        constrainAllocationCapitalByBracketRisk({
          ...baseInput,
          allocationCapitalMicros: 93_005_280_000n,
          equityMicros: 93_005_280_000n,
          reconciliation: unverifiedGroups,
        }),
      ),
    ).toBe(true)

    // Breached held stop limit fails cleanly.
    const breached = makeHeldReconciliation({
      equityMicros: '93005280000',
      dayStartEquityMicros: '93005280000',
      peakEquityMicros: '93005280000',
      heldPriceMicros: '137000000',
    })
    expect(
      Result.isFailure(
        constrainAllocationCapitalByBracketRisk({
          ...baseInput,
          allocationCapitalMicros: 93_005_280_000n,
          equityMicros: 93_005_280_000n,
          reconciliation: breached,
        }),
      ),
    ).toBe(true)
  })
})
