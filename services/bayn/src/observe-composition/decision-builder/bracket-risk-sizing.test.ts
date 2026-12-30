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
import { OrderSide, OrderType, TimeInForce } from '../../execution/contracts'
import { deriveExecutionIntentPricing } from '../../execution/intent-pricing'
import {
  bracketEntryRisk,
  heldBracketRisk,
  validateBracketRisk,
  jevBracketRiskBudgets,
} from '../../execution/mutation-authority/bracket-risk'
import { reconciledOpenProtectionOrders } from '../../execution/reconciled-protection-orders'
import { canonicalHashV1Result } from '../../hash'
import { portfolioRiskPolicyForProtocol } from '../../jev/v47-equity-policy'
import type { ReconciliationPassResult } from '../../reconciler'
import { reconciledStateHash } from '../../reconciliation/broker-model'
import { normalizeSnapshot } from '../../reconciliation/broker-normalization'
import { normalizationFixture } from '../../reconciliation/broker-normalization.test-support'
import { cachedBrokerStateFixture, nativeBrokerStateFixture } from '../../execution/broker-state-cache.fixture'
import { desiredQuantityAtoms } from '../../strategy/execution-model/fixed-point'
import type { ProtectedEntryTarget } from '../../strategy/runtime-decision'
import { planTargets, quoteBoundTargetPlannerInputSchemaVersion, TargetPlanStatus } from '../../target-planner/index'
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
      sessionDrawdown: {
        highWaterEquityMicros:
          BigInt(input.dayStartEquityMicros) > BigInt(input.equityMicros)
            ? input.dayStartEquityMicros
            : input.equityMicros,
        maxDrawdownBpsFloor: 0,
        priorDenial: false,
      },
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

  test('guards multi-symbol long+short baskets when scaling rounds the short leg to zero and passes planTargets + broker fence when both legs stay >= 1 share', () => {
    const makeFlatReconciliation = (input: {
      readonly equityMicros: string
      readonly dayStartEquityMicros: string
      readonly peakEquityMicros: string
    }): ReconciliationPassResult => {
      const seed = normalizationFixture(0)
      const account = {
        ...seed.snapshot.account.value,
        equityMicros: input.equityMicros,
        lastEquityMicros: input.dayStartEquityMicros,
        buyingPowerMicros: '200000000000',
        cashMicros: input.equityMicros,
      }
      const base = nativeBrokerStateFixture(cachedBrokerStateFixture(account, []))
      const stateHash = Result.getOrThrow(reconciledStateHash(base.brokerState))
      return {
        ...base,
        brokerState: {
          ...base.brokerState,
          reconciliation: {
            ...base.brokerState.reconciliation,
            expectedHash: stateHash,
            observedHash: stateHash,
          },
        },
        riskContext: {
          ...base.riskContext,
          dayStartEquityMicros: input.dayStartEquityMicros,
          peakEquityMicros: input.peakEquityMicros,
        },
        protectionGroups: [],
      }
    }

    const makeLongShortDecision = () =>
      ({
        selectedSymbols: ['AMD', 'QQQ'],
        exitPolicy: {
          plans: {
            AMD: {
              levels: {
                symbol: 'AMD',
                maximumEntryPriceMicros: '100000000',
                stopPriceMicros: '98000000',
                stopLimitPriceMicros: '97000000',
                profitLimitPriceMicros: '115000000',
              },
            },
            QQQ: {
              schemaVersion: 'bayn.jev-short-funded-exit-plan.v1',
              levels: {
                symbol: 'QQQ',
                minimumEntryPriceMicros: '500000000',
                stopPriceMicros: '510000000',
                stopLimitPriceMicros: '515000000',
                profitLimitPriceMicros: '450000000',
              },
            },
          },
        },
      }) as unknown as ProtectedEntryTarget

    const makePlannerInput = (
      reconciliation: ReconciliationPassResult,
      allocationCapitalMicros: bigint,
      weights: Record<string, number>,
      prices: { bid: Record<string, string>; ask: Record<string, string> },
      shortSymbols: readonly string[],
    ) => {
      const account = reconciliation.brokerState.account
      const observedAt = account.observedAt
      const priceMaterial = {
        schemaVersion: 'bayn.intraday-snapshot-reference-prices.v1' as const,
        signalDate: observedAt.slice(0, 10),
        observedAt,
        snapshotId: '8'.repeat(64),
        snapshotContentHash: '6'.repeat(64),
        priceReference: 'verified-adverse-quote-boundary' as const,
        priceMicros: prices.ask,
        bidPriceMicros: prices.bid,
        askPriceMicros: prices.ask,
      }
      const equityShortEntries = Object.fromEntries(
        shortSymbols.map((symbol) => [
          symbol,
          {
            schemaVersion: 'bayn.equity-short-eligibility.v1' as const,
            accountId: account.accountId,
            symbol,
            accountHash: '1'.repeat(64),
            configurationHash: '2'.repeat(64),
            assetHash: '3'.repeat(64),
            accountObservedAt: observedAt,
            configurationObservedAt: observedAt,
            assetObservedAt: observedAt,
            accountActive: true,
            shortingEnabled: true,
            noShorting: false,
            assetActive: true,
            tradable: true,
            marginable: true,
            shortable: true,
            easyToBorrow: true,
          },
        ]),
      )
      return {
        schemaVersion: quoteBoundTargetPlannerInputSchemaVersion,
        strategyName: 'jev',
        cycleId: '7'.repeat(64),
        decisionHash: '4'.repeat(64),
        policyHash: '5'.repeat(64),
        accountId: account.accountId,
        signalDate: observedAt.slice(0, 10),
        targetWeights: weights,
        brokerState: reconciliation.brokerState,
        precision,
        maximumInputAgeMs: 60_000,
        submissionCutoffAt: '2099-01-01T00:00:00.000Z',
        observedAt,
        referencePrices: {
          ...priceMaterial,
          contentHash: Result.getOrThrow(canonicalHashV1Result(priceMaterial)),
        },
        allocationCapitalMicros: allocationCapitalMicros.toString(),
        executionTerms: {
          orderType: OrderType.Limit,
          timeInForce: TimeInForce.Day,
          priceReference: 'verified-adverse-quote-boundary' as const,
          snapshotId: '8'.repeat(64),
          snapshotContentHash: '6'.repeat(64),
          maximumBuyQuantityAtoms: { AMD: '100000000000', QQQ: '0' },
          maximumSellQuantityAtoms: { AMD: '0', QQQ: '100000000000' },
          equityShortEntries,
        },
      }
    }

    // Case 1: Scaling down leaves AMD >= 1 share ($3/sh risk) but rounds QQQ short ($15/sh risk) to 0 shares.
    // Daily remaining budget = $4,000 - $3,990 = $10 -> AMD gets 1+ shares while QQQ gets 0.
    // Without the zero-short guard, planTargets would reject the resulting negative-weight-at-0 Planned plan.
    const zeroShortRec = makeFlatReconciliation({
      equityMicros: '89010000000',
      dayStartEquityMicros: '93000000000',
      peakEquityMicros: '93000000000',
    })
    const lsDecision = makeLongShortDecision()
    const weights = { AMD: 0.3, QQQ: -0.3 }
    const prices = {
      bid: { AMD: '99990000', QQQ: '500000000' },
      ask: { AMD: '100000000', QQQ: '500010000' },
    }
    const zeroShortAttempt = constrainAllocationCapitalByBracketRisk({
      allocationCapitalMicros: 89_010_000_000n,
      equityMicros: 89_010_000_000n,
      protocolSchemaVersion: 'bayn.jev.protocol.v59',
      maxDailyLossMicros: '4000000000',
      maxDrawdownMicros: '10000000000',
      reconciliation: zeroShortRec,
      entryDecision: lsDecision,
      planningTargetWeights: weights,
      bidPriceMicros: prices.bid,
      askPriceMicros: prices.ask,
      maximumBuyQuantityAtoms: { AMD: '100000000000', QQQ: '0' },
      maximumSellQuantityAtoms: { AMD: '0', QQQ: '100000000000' },
      entryLimitSlippageBps: 0,
      precision,
    })
    expect(Result.isFailure(zeroShortAttempt)).toBe(true)
    // Confirm planTargets indeed rejects a capital that funds AMD=3 shares while rounding QQQ short to 0.
    expect(
      Result.isFailure(planTargets(makePlannerInput(zeroShortRec, 1_000_000_000n, weights, prices, ['QQQ']))),
    ).toBe(true)

    // Case 2: Both legs remain >= 1 whole share after scaling down -> planTargets AND validateBracketRisk pass.
    // Daily remaining budget = $4,000 - $3,940 = $60.
    // At capital $2,000: AMD floor(600 / 100) = 6 ($18 risk), QQQ floor(600 / 500) = 1 ($15 risk), total = $33 <= $60.
    // At capital $3,333.33: AMD 10 ($30 risk), QQQ 2 ($30 risk), total = $60 (exact boundary!).
    const bothLegsRec = makeFlatReconciliation({
      equityMicros: '89060000000',
      dayStartEquityMicros: '93000000000',
      peakEquityMicros: '93000000000',
    })
    const bothSized = constrainAllocationCapitalByBracketRisk({
      allocationCapitalMicros: 89_060_000_000n,
      equityMicros: 89_060_000_000n,
      protocolSchemaVersion: 'bayn.jev.protocol.v59',
      maxDailyLossMicros: '4000000000',
      maxDrawdownMicros: '10000000000',
      reconciliation: bothLegsRec,
      entryDecision: lsDecision,
      planningTargetWeights: weights,
      bidPriceMicros: prices.bid,
      askPriceMicros: prices.ask,
      maximumBuyQuantityAtoms: { AMD: '100000000000', QQQ: '0' },
      maximumSellQuantityAtoms: { AMD: '0', QQQ: '100000000000' },
      entryLimitSlippageBps: 0,
      precision,
    })
    expect(Result.isSuccess(bothSized)).toBe(true)
    const sizedCapital = Result.getOrThrow(bothSized)
    const plan = Result.getOrThrow(planTargets(makePlannerInput(bothLegsRec, sizedCapital, weights, prices, ['QQQ'])))
    expect(plan.status).toBe(TargetPlanStatus.Planned)
    expect(plan.intentTargets).toHaveLength(2)

    let totalRisk = 0n
    for (const target of plan.intentTargets) {
      const refPrice = BigInt(plan.targets.find((t) => t.symbol === target.symbol)!.referencePriceMicros)
      const pricing = Result.getOrThrow(
        deriveExecutionIntentPricing({
          symbol: target.symbol,
          side: target.side,
          orderType: OrderType.Limit,
          timeInForce: TimeInForce.Day,
          quantityAtoms: BigInt(target.quantityAtoms),
          referencePriceMicros: refPrice,
          limitSlippageBps: 0n,
        }),
      )
      const isBuy = target.side === OrderSide.Buy
      const legPlan = lsDecision.exitPolicy.plans[target.symbol]!
      const legRisk = Result.getOrThrow(
        bracketEntryRisk(
          {
            symbol: target.symbol,
            quantityAtoms: target.quantityAtoms,
            limitPriceMicros: pricing.expectedExecutionPriceMicros.toString(),
          },
          {
            _tag: isBuy ? 'Bracket' : 'EquityShortBracket',
            stopPriceMicros: legPlan.levels.stopPriceMicros,
            stopLimitPriceMicros: legPlan.levels.stopLimitPriceMicros,
            profitLimitPriceMicros: legPlan.levels.profitLimitPriceMicros,
          },
        ),
      )
      totalRisk += legRisk
    }
    expect(totalRisk).toBeLessThanOrEqual(60_000_000n)
    expect(totalRisk).toBeGreaterThan(0n)
    // Exact boundary: AMD=10 ($30) + QQQ=2 ($30) = $60.00.
    expect(totalRisk).toBe(60_000_000n)
  })

  test('sizes short entries under open/drawdown/daily budgets including lastEquityMicros > dayStartEquityMicros', () => {
    const shortDecision = {
      selectedSymbols: ['QQQ'],
      exitPolicy: {
        plans: {
          QQQ: {
            schemaVersion: 'bayn.jev-short-funded-exit-plan.v1',
            levels: {
              symbol: 'QQQ',
              minimumEntryPriceMicros: '500000000',
              stopPriceMicros: '510000000',
              stopLimitPriceMicros: '515000000',
              profitLimitPriceMicros: '450000000',
            },
          },
        },
      },
    } as unknown as ProtectedEntryTarget

    const reconciliation = makeHeldReconciliation({
      equityMicros: '89092750000',
      dayStartEquityMicros: '90000000000',
      peakEquityMicros: '93005280000',
    })
    const sized = constrainAllocationCapitalByBracketRisk({
      allocationCapitalMicros: 89_092_750_000n,
      equityMicros: 89_092_750_000n,
      lastEquityMicros: '93005280000',
      protocolSchemaVersion: 'bayn.jev.protocol.v59',
      maxDailyLossMicros: '4000000000',
      maxDrawdownMicros: '10000000000',
      reconciliation,
      entryDecision: shortDecision,
      planningTargetWeights: { QQQ: -0.33 },
      bidPriceMicros: { QQQ: '500000000' },
      askPriceMicros: { QQQ: '500010000' },
      maximumBuyQuantityAtoms: { QQQ: '0' },
      maximumSellQuantityAtoms: { QQQ: '100000000000' },
      entryLimitSlippageBps: 0,
      precision,
    })
    expect(Result.isSuccess(sized)).toBe(true)
    const capital = Result.getOrThrow(sized)
    // Remaining budget = $4,000 - ($93,005.28 - $89,092.75) - $2.47 = $85.00.
    // Short QQQ risk/share = $515 - $500 = $15/share -> floor(85 / 15) = 5 shares ($75 <= $85; 6 shares = $90 > $85).
    const qty = Result.getOrThrow(desiredQuantityAtoms(capital, 0.33, 500_000_000n, { precision }))
    expect(qty).toBe(5_000_000_000n)

    const openOrders = reconciledOpenProtectionOrders(reconciliation)!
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
    const shortProtection = {
      _tag: 'EquityShortBracket' as const,
      stopPriceMicros: '510000000',
      stopLimitPriceMicros: '515000000',
      profitLimitPriceMicros: '450000000',
    }
    expect(
      Result.isSuccess(
        validateBracketRisk(
          snapshot,
          { symbol: 'QQQ', quantityAtoms: qty.toString(), limitPriceMicros: '500000000' },
          shortProtection,
          budgets,
        ),
      ),
    ).toBe(true)
    expect(
      validateBracketRisk(
        snapshot,
        { symbol: 'QQQ', quantityAtoms: (qty + 1_000_000_000n).toString(), limitPriceMicros: '500000000' },
        shortProtection,
        budgets,
      ),
    ).toMatchObject({
      _tag: 'Failure',
      failure: { _tag: 'ProjectedEntryRiskExceeded', budget: 'daily' },
    })
  })

  test('credits winning-day unrealized gains above daily anchor while enforcing open 375bp and drawdown caps', () => {
    // Winning day: dayStart=lastEquity=$100,000, equity=$102,000 (+$2,000 unrealized gain).
    // Held 1 NVDA at $2,140 -> stopLimit $137.53 = $2,002.47 held mark-to-stop-limit risk.
    // Daily remaining = $4,000 + ($102,000 - $100,000) - $2,002.47 = $3,997.53.
    // Drawdown remaining = $10,000 - $0 - $2,002.47 = $7,997.53.
    // Open (375 bp) cap = floor($102,000 * 375 / 10000) = $3,825.00 -> remaining = $1,822.53 (tightest!).
    const reconciliation = makeHeldReconciliation({
      equityMicros: '102000000000',
      dayStartEquityMicros: '100000000000',
      peakEquityMicros: '102000000000',
      heldPriceMicros: '2140000000',
      stopPriceMicros: '137810000',
      stopLimitPriceMicros: '137530000',
    })
    const entryDecision = makeEntryDecision('QQQ', '677130000', '666680000', '665340000')
    const sized = constrainAllocationCapitalByBracketRisk({
      allocationCapitalMicros: 102_000_000_000n,
      equityMicros: 102_000_000_000n,
      lastEquityMicros: '100000000000',
      protocolSchemaVersion: 'bayn.jev.protocol.v59',
      maxDailyLossMicros: '4000000000',
      maxDrawdownMicros: '10000000000',
      reconciliation,
      entryDecision,
      planningTargetWeights: { QQQ: 1.5 },
      maximumSymbolWeight: 1.5,
      bidPriceMicros: { QQQ: '677100000' },
      askPriceMicros: { QQQ: '677130000' },
      maximumBuyQuantityAtoms: { QQQ: '500000000000' },
      maximumSellQuantityAtoms: { QQQ: '0' },
      entryLimitSlippageBps: 0,
      precision,
    })
    expect(Result.isSuccess(sized)).toBe(true)
    const capital = Result.getOrThrow(sized)
    const qty = Result.getOrThrow(
      desiredQuantityAtoms(capital, 1.5, 677_130_000n, { precision }, { maximumWeight: 1.5 }),
    )
    // Open remaining = $1,822.53; QQQ risk/sh = $11.79 -> floor(1822.53 / 11.79) = 154 shares ($1,815.66 <= $1,822.53; 155 shares = $1,827.45 > $1,822.53).
    expect(qty).toBe(154_000_000_000n)

    const heldRisk = Result.getOrThrow(
      heldBracketRisk(reconciliation.brokerState.positions, reconciledOpenProtectionOrders(reconciliation)!),
    )
    expect(heldRisk).toBe(2_002_470_000n)
  })

  test('rejects exit-plan side mismatch and already-held selected symbol cleanly', () => {
    const reconciliation = makeHeldReconciliation({
      equityMicros: '93005280000',
      dayStartEquityMicros: '93005280000',
      peakEquityMicros: '93005280000',
    })
    const baseInput = {
      allocationCapitalMicros: 93_005_280_000n,
      equityMicros: 93_005_280_000n,
      protocolSchemaVersion: 'bayn.jev.protocol.v59',
      maxDailyLossMicros: '4000000000',
      maxDrawdownMicros: '10000000000',
      reconciliation,
      bidPriceMicros: { NVDA: '139990000', QQQ: '677100000' },
      askPriceMicros: { NVDA: '140000000', QQQ: '677130000' },
      maximumBuyQuantityAtoms: { NVDA: '100000000000', QQQ: '100000000000' },
      maximumSellQuantityAtoms: { NVDA: '100000000000', QQQ: '100000000000' },
      entryLimitSlippageBps: 0,
      precision,
    }
    // Already-held symbol NVDA.
    const heldAttempt = constrainAllocationCapitalByBracketRisk({
      ...baseInput,
      entryDecision: makeEntryDecision('NVDA', '140000000', '137000000', '136000000'),
      planningTargetWeights: { NVDA: 0.2 },
    })
    expect(heldAttempt).toEqual(Result.fail('Selected symbol NVDA already has an open broker position'))

    // Long exit plan paired with negative target weight.
    const mismatchAttempt = constrainAllocationCapitalByBracketRisk({
      ...baseInput,
      entryDecision: makeEntryDecision('QQQ', '677130000', '666680000', '665340000'),
      planningTargetWeights: { QQQ: -0.2 },
    })
    expect(mismatchAttempt).toEqual(Result.fail('Selected symbol QQQ exit plan side disagrees with target weight'))
  })
})
