import { describe, expect, test } from 'bun:test'
import { Effect, Option, Result } from 'effect'
import { TestClock } from 'effect/testing'

import {
  AssetClass,
  AssetExchange,
  OrderClass,
  OrderSide as BrokerOrderSide,
  OrderStatus as BrokerOrderStatus,
  OrderType as BrokerOrderType,
  PositionSide,
  TimeInForce as BrokerTimeInForce,
  type Order as BrokerOrder,
  type Position as BrokerPosition,
} from '../broker/alpaca/model'
import { BrokerEnvironment } from '../broker/identity'
import {
  IntentState,
  KillState,
  OrderSide,
  OrderStatus,
  OrderType,
  RiskOutcome,
  TimeInForce,
  intentPlanSchemaVersion,
  type Intent,
  type Order,
  type Position,
} from '../execution/contracts'
import { planExecutionIntent, type StoredIntent } from '../execution/intents/domain'
import {
  armedNativeProtectionRequiresStopCancellation,
  decidePositionProtection,
} from '../execution/position-protection'
import { readProtectionRelease, type ProtectionReleaseBasis } from '../execution/protection-release'
import { makeV8PaperExecutionRiskPolicy } from '../execution/risk-policy'
import { BaynFeatureFlagsStatic } from '../feature-flags/service'
import { canonicalHashV1Result } from '../hash'
import { decideAccountProtection } from '../jev/account-protection'
import { decideJevExit, JevExitReason, type JevExitTarget } from '../jev/exit'
import { jevPositionExitPolicy } from '../jev/exit-policy'
import { nativeJevFixture } from '../jev/native.test-support'
import { decodeJevPortfolio, JevPositionStore, JevPurpose, jevManagedExitPlan } from '../jev/portfolio'
import { candidateJevProtocolV60Document, decodeJevProtocol } from '../jev/protocol'
import { jevPricingQuery } from '../jev/runtime'
import { shortNativeEntryFixture } from '../jev/short-entry.test-support'
import { IntradaySnapshotPurpose, type IntradayMarketDataService } from '../market-data/intraday/model'
import { persistIntradayRecordRows } from '../market-data/intraday/verification'
import { regularEquitySessions } from '../market-hours'
import { quantityScale } from '../quantity'
import type { ReconciliationPassResult } from '../reconciler'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { BrokerMode, evaluate, Reason, type State } from '../risk'
import type { FundedEntryExitPlan } from '../strategy/funded-exit-plan'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { defaultXenonIntradayCorePolicy } from '../strategy/xenon-intraday-core/policy'
import { v58SafetyTakeProfitBps } from '../jev/v47-equity-policy'
import { withFixtureIntentStore, withFixtureMutationStore } from '../testing/execution-stores.test-support'
import { fixtureRuntime } from '../testing/runtime-fixtures'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import { utcInstantFromEpochMillis } from '../time'

import { selectClosingSymbolPass } from './decision-builder/closing'
import { executionCycleCloseSchedule, resolveExecutionCycleCloseWindow } from './execution-window'
import { buildJevV7Fixture } from './jev-v7-protection.test-support'
import { classifyApprovedProtectionIntent } from './multi-symbol-protection-machine'
import { sandboxExecutionProgram } from './observe-composition-harness.test-support'
import { advancePositionProtection } from './position-protection-interpreter'
import { buildLongStopTarget } from './position-protection.test-support'

describe('armed native protection IEX stop confirmation', () => {
  const buildShortStopTarget = (
    quoteTransform: (stopPrice: number) => {
      readonly feed?: 'iex' | 'sip'
      readonly bidPrice: number
      readonly askPrice: number
      readonly bidSize?: number
      readonly askSize?: number
    },
  ) => {
    const opening = Result.getOrThrow(shortNativeEntryFixture('jev-native-test'))
    const entryAt = opening.observation.observedAt
    const at = new Date(Date.parse(entryAt) + 60_000).toISOString()
    const managed = nativeJevFixture(JevPurpose.Manage, at)
    if (managed.portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
    const plan = opening.decision.exitPolicy.plans['AAPL']
    if (plan?.schemaVersion !== 'bayn.jev-short-funded-exit-plan.v1') throw new Error('Expected short exit plan')
    const price = BigInt(plan.levels.minimumEntryPriceMicros)
    const value = price * 5n
    const previous = managed.portfolio.brokerState
    const state = {
      ...previous,
      account: { ...previous.account, cashMicros: (BigInt(previous.account.equityMicros) + value).toString() },
      positions: previous.positions.map((position) => ({
        ...position,
        quantityAtoms: '-5000000000',
        averageEntryPriceMicros: price.toString(),
        costBasisMicros: (-value).toString(),
        marketPriceMicros: price.toString(),
        marketValueMicros: (-value).toString(),
        unrealizedPnlMicros: '0',
      })),
      orders: previous.orders.map((order) => ({ ...order, side: OrderSide.Sell })),
    }
    const hash = Result.getOrThrow(reconciledStateHash(state))
    const portfolio = Result.getOrThrow(
      decodeJevPortfolio({
        ...managed.portfolio,
        entryDecisionHash: Result.getOrThrow(canonicalHashV1Result(opening.decision)),
        exitPolicy: opening.decision.exitPolicy,
        entryFills: managed.portfolio.entryFills.map((fill) => ({
          ...fill,
          side: OrderSide.Sell,
          priceAtoms: (price * 1000n).toString(),
          occurredAt: entryAt,
        })),
        brokerState: {
          ...state,
          reconciliation: {
            ...previous.reconciliation,
            expectedHash: hash,
            observedHash: hash,
          },
        },
      }),
    )
    const query = Result.getOrThrow(
      jevPricingQuery(
        managed.draft,
        managed.protocol,
        managed.snapshot.manifest.calendar,
        at,
        ['AAPL'],
        IntradaySnapshotPurpose.Liquidation,
      ),
    )
    const raw = makeIntradayMomentumTestSnapshot(managed.protocol, { ...query, archiveWatermarks: [] }, { AAPL: 0.05 })
    const stopPrice = Number(plan.levels.stopPriceMicros) / 1_000_000
    const nextRaw = {
      ...raw,
      quotes: raw.quotes.map((quote) => {
        const next = quoteTransform(stopPrice)
        return {
          ...quote,
          ...(next.feed === undefined ? {} : { feed: next.feed }),
          bidPrice: next.bidPrice,
          askPrice: next.askPrice,
          ...(next.bidSize === undefined ? {} : { bidSize: next.bidSize }),
          ...(next.askSize === undefined ? {} : { askSize: next.askSize }),
        }
      }),
    }
    const snapshot = streamingFixtureFromRaw(nextRaw, query).snapshot
    const target = Result.getOrThrow(
      decideJevExit({
        cycleId: managed.draft.identity.cycleId,
        sessionDate: managed.snapshot.manifest.sessionDate,
        protocol: managed.protocol,
        portfolio,
        observedAt: at,
        trigger: {
          reason: JevExitReason.ProtectiveStop,
          manifest: snapshot.manifest,
          rows: Result.getOrThrow(persistIntradayRecordRows(snapshot)),
        },
      }),
    )
    return { plan, target }
  }

  test('defers canceling armed long protection for wide single-sided IEX bid excursions below stop', () => {
    const { plan, target } = buildLongStopTarget((bid, stopPrice) => ({
      bidPrice: Math.min(bid, stopPrice - 0.1),
      askPrice: stopPrice + 0.15,
    }))
    expect(armedNativeProtectionRequiresStopCancellation(target, plan)).toBe(false)
  })

  test('defers canceling armed long protection when narrow IEX bid touches stop while ask remains above stop', () => {
    const { plan, target } = buildLongStopTarget((_bid, stopPrice) => ({
      bidPrice: stopPrice,
      askPrice: stopPrice + 0.01,
    }))
    expect(armedNativeProtectionRequiresStopCancellation(target, plan)).toBe(false)
  })

  test('cancels armed long protection when both IEX bid and ask cross stop in a genuine break/gap', () => {
    const { plan, target } = buildLongStopTarget((_bid, stopPrice) => ({
      bidPrice: stopPrice - 0.15,
      askPrice: stopPrice - 0.05,
    }))
    expect(armedNativeProtectionRequiresStopCancellation(target, plan)).toBe(true)
  })

  test('preserves nanosecond instant ordering across mixed millisecond and nanosecond quote timestamps', () => {
    const { plan, target } = buildLongStopTarget((_bid, stopPrice) => ({
      bidPrice: stopPrice - 0.15,
      askPrice: stopPrice + 0.15,
    }))
    const trigger = target.evidence.trigger
    if (trigger.reason !== JevExitReason.ProtectiveStop) throw new Error('Expected protective stop trigger')
    const baseQuote = trigger.rows.quotes[0] as Record<string, unknown>
    const stopPrice = Number(plan.levels.stopPriceMicros) / 1_000_000
    const earlierMillisecond = {
      ...baseQuote,
      event_at: '2026-09-04T14:30:31.123Z',
      bid_price: stopPrice - 0.15,
      ask_price: stopPrice + 0.15,
    }
    const laterNanosecond = {
      ...baseQuote,
      event_at: '2026-09-04T14:30:31.123000001Z',
      bid_price: stopPrice - 0.15,
      ask_price: stopPrice - 0.05,
    }
    for (const quotes of [
      [earlierMillisecond, laterNanosecond],
      [laterNanosecond, earlierMillisecond],
    ]) {
      const mixedTarget = {
        ...target,
        evidence: {
          ...target.evidence,
          trigger: {
            ...trigger,
            rows: {
              ...trigger.rows,
              quotes,
            },
          },
        },
      }
      expect(armedNativeProtectionRequiresStopCancellation(mixedTarget, plan)).toBe(true)
    }
  })

  test('zero opposite IEX size cannot authorize removing healthy native protection', () => {
    const { plan, target } = buildLongStopTarget((_bid, stopPrice) => ({
      bidPrice: stopPrice - 0.1,
      askPrice: stopPrice + 0.15,
      askSize: 0,
    }))
    expect(armedNativeProtectionRequiresStopCancellation(target, plan)).toBe(false)
    const quantityAtoms = BigInt(plan.maximumQuantityAtoms)
    const facts = {
      plan,
      entry: { _tag: 'Settled' as const },
      protection: {
        _tag: 'Armed' as const,
        intentId: 'native-stop',
        method: 'BRACKET' as const,
        quantityAtoms,
        stopPriceMicros: BigInt(plan.levels.stopPriceMicros),
        stopLimitPriceMicros: BigInt(plan.levels.stopLimitPriceMicros),
        profitLimitPriceMicros: BigInt(plan.levels.profitLimitPriceMicros),
      },
      quantityAtoms,
      exitDue: false,
      exitTarget: target,
      observedAt: target.observedAt,
    }
    expect(decidePositionProtection(facts)).toEqual({ _tag: 'Wait', reason: 'IEX_STOP_UNCONFIRMED' })
    expect(decidePositionProtection({ ...facts, exitDue: true })).toEqual({
      _tag: 'CancelProtection',
      intentId: 'native-stop',
    })
  })

  test('defers canceling armed short protection for wide single-sided IEX ask spikes while bid stays below stop', () => {
    const { plan, target } = buildShortStopTarget((stopPrice) => ({
      bidPrice: stopPrice - 0.15,
      askPrice: stopPrice + 0.15,
    }))
    expect(armedNativeProtectionRequiresStopCancellation(target, plan)).toBe(false)
  })

  test('cancels armed short protection when both IEX bid and ask cross above stop', () => {
    const { plan, target } = buildShortStopTarget((stopPrice) => ({
      bidPrice: stopPrice + 0.05,
      askPrice: stopPrice + 0.15,
    }))
    expect(armedNativeProtectionRequiresStopCancellation(target, plan)).toBe(true)
  })

  test('never suppresses profit-target exits', () => {
    const held = nativeJevFixture(JevPurpose.Manage, '2026-09-04T14:30:32.000Z')
    if (held.portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
    const plan = Result.getOrThrow(jevManagedExitPlan(held.portfolio))
    const observedAt = held.observation.payload.observedAt
    const query = Result.getOrThrow(
      jevPricingQuery(
        held.draft,
        held.protocol,
        held.snapshot.manifest.calendar,
        observedAt,
        ['AAPL'],
        IntradaySnapshotPurpose.Liquidation,
      ),
    )
    const raw = makeIntradayMomentumTestSnapshot(held.protocol, { ...query, archiveWatermarks: [] }, { AAPL: 0.051 })
    const snapshot = streamingFixtureFromRaw(
      { ...raw, quotes: raw.quotes.map((quote) => ({ ...quote, eventAt: observedAt, ingestedAt: observedAt })) },
      query,
    ).snapshot
    const profitTarget = Result.getOrThrow(
      decideJevExit({
        cycleId: held.draft.identity.cycleId,
        sessionDate: held.snapshot.manifest.sessionDate,
        protocol: held.protocol,
        portfolio: held.portfolio,
        observedAt,
        trigger: {
          reason: JevExitReason.ProfitTarget,
          manifest: snapshot.manifest,
          rows: Result.getOrThrow(persistIntradayRecordRows(snapshot)),
        },
      }),
    )
    expect(armedNativeProtectionRequiresStopCancellation(profitTarget, plan)).toBe(true)
  })

  test('confirms gap-through past stopLimitPriceMicros when fresh IEX executable side and broker mark both blow past limit', () => {
    const withBrokerMark = (target: ReturnType<typeof buildLongStopTarget>['target'], marketPriceMicros: bigint) => {
      const portfolio = target.evidence.portfolio
      const prev = portfolio.brokerState
      const positions = prev.positions.map((pos) => {
        const qty = BigInt(pos.quantityAtoms)
        const value = (qty * marketPriceMicros) / 1_000_000_000n
        const basis = BigInt(pos.costBasisMicros)
        return {
          ...pos,
          marketPriceMicros: marketPriceMicros.toString(),
          marketValueMicros: value.toString(),
          unrealizedPnlMicros: (value - basis).toString(),
        }
      })
      const nextState = { ...prev, positions }
      const hash = Result.getOrThrow(reconciledStateHash(nextState))
      const nextPortfolio = Result.getOrThrow(
        decodeJevPortfolio({
          ...portfolio,
          brokerState: {
            ...nextState,
            reconciliation: { ...prev.reconciliation, expectedHash: hash, observedHash: hash },
          },
        }),
      )
      return {
        ...target,
        evidence: {
          ...target.evidence,
          portfolio: nextPortfolio,
        },
      }
    }

    // LONG: bid gaps strictly below stopLimit while ask stays wide above stop (or askSize=0).
    const longBase = buildLongStopTarget((_bid, stopPrice) => ({
      bidPrice: stopPrice - 1.5,
      askPrice: stopPrice + 1.5,
      bidSize: 100,
      askSize: 0,
    }))
    const longStopLimitMicros = BigInt(longBase.plan.levels.stopLimitPriceMicros)
    const longGappedTarget = withBrokerMark(longBase.target, longStopLimitMicros - 500_000n)
    expect(armedNativeProtectionRequiresStopCancellation(longGappedTarget, longBase.plan)).toBe(true)

    const longQty = BigInt(longBase.plan.maximumQuantityAtoms)
    expect(
      decidePositionProtection({
        plan: longBase.plan,
        entry: { _tag: 'Settled' },
        protection: {
          _tag: 'Armed',
          intentId: 'native-long-stop',
          method: 'BRACKET',
          quantityAtoms: longQty,
          stopPriceMicros: BigInt(longBase.plan.levels.stopPriceMicros),
          stopLimitPriceMicros: longStopLimitMicros,
          profitLimitPriceMicros: BigInt(longBase.plan.levels.profitLimitPriceMicros),
        },
        quantityAtoms: longQty,
        exitDue: false,
        exitTarget: longGappedTarget,
        observedAt: longGappedTarget.observedAt,
      }),
    ).toEqual({ _tag: 'CancelProtection', intentId: 'native-long-stop' })

    // Adaptive stop-limit override tighter/wider than static plan.levels.stopLimitPriceMicros.
    const adaptiveLongLimit = longStopLimitMicros - 200_000n
    const adaptiveLongTarget = withBrokerMark(longBase.target, adaptiveLongLimit - 10_000n)
    const longBidInsideAdaptive = buildLongStopTarget(() => ({
      bidPrice: Number(adaptiveLongLimit) / 1_000_000,
      askPrice: Number(longBase.plan.levels.stopPriceMicros) / 1_000_000 + 1.0,
      bidSize: 100,
      askSize: 100,
    }))
    const longBidInsideAdaptiveWithMark = withBrokerMark(longBidInsideAdaptive.target, adaptiveLongLimit - 10_000n)
    expect(
      armedNativeProtectionRequiresStopCancellation(longBidInsideAdaptiveWithMark, longBase.plan, adaptiveLongLimit),
    ).toBe(false)
    expect(armedNativeProtectionRequiresStopCancellation(adaptiveLongTarget, longBase.plan, adaptiveLongLimit)).toBe(
      true,
    )

    // Negative controls LONG: broker mark safe, OR IEX bid at/above stopLimit, OR IEX bidSize=0.
    const longSafeMark = withBrokerMark(longBase.target, longStopLimitMicros)
    expect(armedNativeProtectionRequiresStopCancellation(longSafeMark, longBase.plan)).toBe(false)
    const longBidRecovered = buildLongStopTarget(() => ({
      bidPrice: Number(longStopLimitMicros) / 1_000_000,
      askPrice: Number(longBase.plan.levels.stopPriceMicros) / 1_000_000 + 1.0,
      bidSize: 100,
      askSize: 100,
    }))
    expect(
      armedNativeProtectionRequiresStopCancellation(
        withBrokerMark(longBidRecovered.target, longStopLimitMicros - 500_000n),
        longBase.plan,
      ),
    ).toBe(false)
    const longTrigger = longGappedTarget.evidence.trigger
    if (longTrigger.reason !== JevExitReason.ProtectiveStop) throw new Error('Expected protective stop trigger')
    const longZeroBidSize = {
      ...longGappedTarget,
      evidence: {
        ...longGappedTarget.evidence,
        trigger: {
          ...longTrigger,
          rows: {
            ...longTrigger.rows,
            quotes: longTrigger.rows.quotes.map((row) => ({ ...(row as Record<string, unknown>), bid_size: 0 })),
          },
        },
      },
    }
    expect(armedNativeProtectionRequiresStopCancellation(longZeroBidSize, longBase.plan)).toBe(false)

    // SHORT: ask gaps strictly above stopLimit while bid stays wide below stop (or bidSize=0).
    const shortBase = buildShortStopTarget((stopPrice) => ({
      bidPrice: stopPrice - 1.5,
      askPrice: stopPrice + 1.5,
      bidSize: 0,
      askSize: 100,
    }))
    const shortStopLimitMicros = BigInt(shortBase.plan.levels.stopLimitPriceMicros)
    const shortGappedTarget = withBrokerMark(shortBase.target, shortStopLimitMicros + 500_000n)
    expect(armedNativeProtectionRequiresStopCancellation(shortGappedTarget, shortBase.plan)).toBe(true)

    const shortQty = BigInt(shortBase.plan.maximumQuantityAtoms)
    expect(
      decidePositionProtection({
        plan: shortBase.plan,
        entry: { _tag: 'Settled' },
        protection: {
          _tag: 'Armed',
          intentId: 'native-short-stop',
          method: 'BRACKET',
          quantityAtoms: shortQty,
          stopPriceMicros: BigInt(shortBase.plan.levels.stopPriceMicros),
          stopLimitPriceMicros: shortStopLimitMicros,
          profitLimitPriceMicros: BigInt(shortBase.plan.levels.profitLimitPriceMicros),
        },
        quantityAtoms: -shortQty,
        exitDue: false,
        exitTarget: shortGappedTarget,
        observedAt: shortGappedTarget.observedAt,
      }),
    ).toEqual({ _tag: 'CancelProtection', intentId: 'native-short-stop' })

    // Negative controls SHORT: broker mark safe, OR IEX ask at/below stopLimit, OR IEX askSize=0.
    const shortSafeMark = withBrokerMark(shortBase.target, shortStopLimitMicros)
    expect(armedNativeProtectionRequiresStopCancellation(shortSafeMark, shortBase.plan)).toBe(false)
    const shortAskRecovered = buildShortStopTarget(() => ({
      bidPrice: Number(shortBase.plan.levels.stopPriceMicros) / 1_000_000 - 1.0,
      askPrice: Number(shortStopLimitMicros) / 1_000_000,
      bidSize: 100,
      askSize: 100,
    }))
    expect(
      armedNativeProtectionRequiresStopCancellation(
        withBrokerMark(shortAskRecovered.target, shortStopLimitMicros + 500_000n),
        shortBase.plan,
      ),
    ).toBe(false)
    const shortTrigger = shortGappedTarget.evidence.trigger
    if (shortTrigger.reason !== JevExitReason.ProtectiveStop) throw new Error('Expected protective stop trigger')
    const shortZeroAskSize = {
      ...shortGappedTarget,
      evidence: {
        ...shortGappedTarget.evidence,
        trigger: {
          ...shortTrigger,
          rows: {
            ...shortTrigger.rows,
            quotes: shortTrigger.rows.quotes.map((row) => ({ ...(row as Record<string, unknown>), ask_size: 0 })),
          },
        },
      },
    }
    expect(armedNativeProtectionRequiresStopCancellation(shortZeroAskSize, shortBase.plan)).toBe(false)
  })
})

describe('equity protection timeInForce drift', () => {
  test('treats non-Day GTC equity protection order as orphaned and cancels it', async () => {
    const fx = await buildJevV7Fixture({
      symbol: 'NFLX',
      short: false,
      totalShares: 120,
      partialShares: 120n * quantityScale,
      accountId: 'v60-gtc-drift-acct',
    })
    const protocol = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV60Document))
    const v8Policy = Result.getOrThrow(makeV8PaperExecutionRiskPolicy(fx.accountId, protocol.universe))
    const qtyAtoms = 120n * quantityScale
    const plan = {
      ...fx.plan,
      levels: { ...fx.plan.levels, maximumHoldingMinutes: protocol.maximumHoldingMinutes },
    } as FundedEntryExitPlan
    const exitPolicy = jevPositionExitPolicy(protocol, { NFLX: plan })
    const document = {
      ...fx.document,
      strategyDecision: { ...fx.document.strategyDecision, exitPolicy },
    } as typeof fx.document
    const ocoIntent = fx.makeOcoIntent(qtyAtoms, IntentState.Acknowledged, 'oco-gtc-drift', 'a'.repeat(64))
    const protective: StoredIntent[] = [
      {
        intent: ocoIntent,
        decision: { ...fx.entryDecision, intentId: ocoIntent.intentId },
        stateVersion: 1,
        updatedAt: fx.baseAt,
      },
    ]
    const profitOrder: Order = {
      schemaVersion: 'bayn.order.v3',
      accountId: fx.accountId,
      brokerOrderId: 'oco-gtc-tp',
      clientOrderId: ocoIntent.clientOrderId,
      intentId: ocoIntent.intentId,
      symbol: 'NFLX',
      side: OrderSide.Sell,
      orderType: OrderType.Limit,
      timeInForce: TimeInForce.GoodUntilCanceled,
      quantityAtoms: qtyAtoms.toString(),
      filledQuantityAtoms: '0',
      limitPriceMicros: fx.plan.levels.profitLimitPriceMicros,
      status: OrderStatus.New,
      observedAt: fx.baseAt,
    }
    const stopOrder: Order = {
      schemaVersion: 'bayn.order.v3',
      accountId: fx.accountId,
      brokerOrderId: 'oco-gtc-sl',
      clientOrderId: `${ocoIntent.clientOrderId}-sl`,
      intentId: ocoIntent.intentId,
      parentBrokerOrderId: profitOrder.brokerOrderId,
      symbol: 'NFLX',
      side: OrderSide.Sell,
      orderType: OrderType.StopLimit,
      timeInForce: TimeInForce.GoodUntilCanceled,
      quantityAtoms: qtyAtoms.toString(),
      filledQuantityAtoms: '0',
      stopPriceMicros: fx.plan.levels.stopPriceMicros,
      limitPriceMicros: fx.plan.levels.stopLimitPriceMicros,
      status: OrderStatus.New,
      observedAt: fx.baseAt,
    }
    const entryOrder = fx.makeEntryOrder(fx.entryAt, OrderStatus.Filled, qtyAtoms)
    const recon = fx.makeRecon(fx.baseAt, [fx.makePosition(fx.baseAt, qtyAtoms)], [entryOrder, profitOrder, stopOrder])
    const basePortfolio = fx.makePortfolio(
      fx.makeRecon(fx.baseAt, [fx.makePosition(fx.baseAt, qtyAtoms)], [entryOrder]),
      qtyAtoms,
    )
    const portfolio = Result.getOrThrow(
      decodeJevPortfolio({
        ...basePortfolio,
        exitPolicy,
        brokerState: recon.brokerState,
        protectionIntentIds: [ocoIntent.intentId],
      }),
    )
    const cancels: string[] = []
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(fx.baseAt))
        return yield* advancePositionProtection({
          input: {
            accountId: fx.accountId,
            authorityGenerationHash: fx.generationHash,
            reconciliationIntervalMs: 30_000,
            reconciliationPassTimeoutMs: 30_000,
            strategy: fixtureRuntime,
            intradayMarketData: {
              check: Effect.void,
              verifyReference: () => Effect.die(new Error('unexpected verifyReference')),
              loadSnapshot: (query) =>
                Effect.sync(() => {
                  const raw = makeIntradayMomentumTestSnapshot(
                    protocol,
                    { ...query, archiveWatermarks: [] },
                    { NFLX: 0 },
                  )
                  return streamingFixtureFromRaw(
                    {
                      ...raw,
                      quotes: raw.quotes.map((quote) => ({
                        ...quote,
                        feed: 'iex' as const,
                        bidPrice: fx.entryMid,
                        askPrice: fx.entryMid + 0.05,
                        bidSize: 500,
                        askSize: 500,
                        eventAt: fx.baseAt,
                        ingestedAt: fx.baseAt,
                      })),
                    },
                    query,
                  ).snapshot
                }),
            },
          },
          cycle: fx.cycle,
          document,
          policy: v8Policy,
          protocol,
          reconciliation: recon,
          capability: {
            _tag: 'Mutation',
            executionProgram: {
              ...sandboxExecutionProgram(fx.generationHash),
              cancelProtectionOrder: (intentId, brokerOrderId) =>
                Effect.sync(() => {
                  cancels.push(`${intentId}:${brokerOrderId}`)
                  return {
                    _tag: 'Accepted' as const,
                    phase: 'Fresh' as const,
                    receipt: {
                      command: { intentId, brokerOrderId, accountId: fx.accountId, requestedAt: fx.baseAt },
                      requestHash: 'f'.repeat(64),
                      evidence: {
                        requestId: 'cancel',
                        status: 204,
                        contentHash: 'c'.repeat(64),
                        observedAt: fx.baseAt,
                      },
                    },
                  }
                }),
            },
          },
          closeDue: false,
          closeExpiresAt: fx.cycle.window.executionCloseAt,
        })
      }).pipe(
        withFixtureIntentStore({
          read: (id) => Effect.succeed(Option.fromUndefinedOr(protective.find((r) => r.intent.intentId === id))),
          protectionForCycle: () => Effect.succeed(protective),
        }),
        withFixtureMutationStore({
          latest: () => Effect.as(Effect.void, undefined),
        }),
        Effect.provideService(JevPositionStore, {
          read: () => {
            if (portfolio.purpose !== JevPurpose.Manage) {
              return Effect.die(new Error('expected managed portfolio'))
            }
            return Effect.succeed(portfolio)
          },
        }),
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(cancels).toEqual([`${ocoIntent.intentId}:${profitOrder.brokerOrderId}`])
    expect(result).toMatchObject({
      _tag: 'PostMutationReconciliation',
      logContext: { intentId: ocoIntent.intentId, mutationAction: 'CANCEL', mutationPhase: 'CLOSE' },
    })
  })
})

describe('PAPER v60 3-leg V8 execution protection invariants', () => {
  const v60 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV60Document))
  const sh = (count: number) => BigInt(count) * quantityScale
  const priceWithBps = (priceMicros: bigint, bps: number) => (priceMicros * BigInt(10_000 + bps)) / 10_000n

  const makePositionRecord = (
    accountId: string,
    symbol: string,
    signedShares: number,
    priceMicros: bigint,
    observedAt: string,
  ): Position => {
    const qtyAtoms = sh(signedShares)
    const marketValueMicros = (qtyAtoms * priceMicros) / quantityScale
    return {
      schemaVersion: 'bayn.position.v2',
      accountId,
      symbol,
      quantityAtoms: qtyAtoms.toString(),
      averageEntryPriceMicros: priceMicros.toString(),
      costBasisMicros: marketValueMicros.toString(),
      marketPriceMicros: priceMicros.toString(),
      marketValueMicros: marketValueMicros.toString(),
      unrealizedPnlMicros: '0',
      observedAt,
    }
  }

  const makeMarketService = (
    symbol: string,
    bidPrice: number,
    askPrice: number,
    observedAt: string,
    opts?: { readonly sessionOpenAt?: string; readonly checkpointMinute?: number; readonly barClose?: number },
  ): IntradayMarketDataService => ({
    check: Effect.void,
    verifyReference: () => Effect.die(new Error('unexpected verifyReference')),
    loadSnapshot: (query) =>
      Effect.sync(() => {
        const raw = makeIntradayMomentumTestSnapshot(v60, { ...query, archiveWatermarks: [] }, { [symbol]: 0 })
        const openMs = opts?.sessionOpenAt === undefined ? undefined : Date.parse(opts.sessionOpenAt)
        const bars =
          openMs === undefined || opts?.barClose === undefined
            ? raw.bars
            : raw.bars.map((bar) => {
                const barMinute = Math.round((Date.parse(bar.eventAt) - openMs) / 60_000)
                const close =
                  opts.checkpointMinute === undefined || barMinute === opts.checkpointMinute
                    ? opts.barClose!
                    : bar.close
                return { ...bar, open: close, high: close, low: close, close, vwap: close }
              })
        return streamingFixtureFromRaw(
          {
            ...raw,
            bars,
            quotes: raw.quotes.map((quote) => ({
              ...quote,
              feed: 'iex' as const,
              bidPrice,
              askPrice,
              bidSize: 500,
              askSize: 500,
              eventAt: observedAt,
              ingestedAt: observedAt,
            })),
          },
          query,
        ).snapshot
      }),
  })

  const buildV60Scenario = async (options: {
    readonly symbol?: 'NFLX' | 'INTC'
    readonly short?: boolean
    readonly totalShares: number
    readonly filledShares: number
    readonly accountId: string
    readonly entryPriceMicros: bigint
    readonly stopBps?: number
    readonly profitBps?: number
    readonly xenonTag?: 'F1_DIR_SEMI' | 'P2_MID_SEMI'
  }) => {
    const symbol = options.symbol ?? 'NFLX'
    const short = options.short ?? false
    const fx = await buildJevV7Fixture({
      symbol,
      short,
      totalShares: options.totalShares,
      partialShares: sh(options.filledShares),
      accountId: options.accountId,
    })
    const entryMicros = options.entryPriceMicros
    const stopPriceMicros = priceWithBps(entryMicros, short ? (options.stopBps ?? 150) : -(options.stopBps ?? 150))
    const stopLimitPriceMicros = priceWithBps(stopPriceMicros, short ? 20 : -20)
    const profitLimitPriceMicros = priceWithBps(
      entryMicros,
      short ? -(options.profitBps ?? v58SafetyTakeProfitBps) : (options.profitBps ?? v58SafetyTakeProfitBps),
    )
    const plan = {
      ...fx.plan,
      maximumQuantityAtoms: sh(options.totalShares).toString(),
      levels: {
        ...fx.plan.levels,
        symbol,
        maximumHoldingMinutes:
          options.xenonTag === undefined
            ? v60.maximumHoldingMinutes
            : options.xenonTag.startsWith('P2_')
              ? defaultXenonIntradayCorePolicy.p2MidHoldMinutes
              : defaultXenonIntradayCorePolicy.preNoonHoldMinutes,
        stopPriceMicros: stopPriceMicros.toString(),
        stopLimitPriceMicros: stopLimitPriceMicros.toString(),
        profitLimitPriceMicros: profitLimitPriceMicros.toString(),
        ...(short
          ? { minimumEntryPriceMicros: entryMicros.toString() }
          : { maximumEntryPriceMicros: entryMicros.toString() }),
        ...(options.xenonTag === undefined
          ? {}
          : {
              source: {
                setup: 'XENON_V2D' as const,
                tag: options.xenonTag,
                targetBasis: 'PROTECTIVE_BRACKET' as const,
              },
            }),
      },
    } as FundedEntryExitPlan
    const v8Policy = Result.getOrThrow(makeV8PaperExecutionRiskPolicy(fx.accountId, v60.universe))
    const v8PolicyHash = Result.getOrThrow(canonicalHashV1Result(v8Policy))
    const exitPolicy = jevPositionExitPolicy(v60, { [symbol]: plan })
    const entryIntent: Intent = {
      ...fx.entryIntent,
      policyHash: v8PolicyHash,
      quantityAtoms: sh(options.totalShares).toString(),
      limitPriceMicros: entryMicros.toString(),
      notionalLimitMicros: (BigInt(options.totalShares) * entryMicros).toString(),
      protection: {
        _tag: short ? 'EquityShortBracket' : 'Bracket',
        stopPriceMicros: stopPriceMicros.toString(),
        stopLimitPriceMicros: stopLimitPriceMicros.toString(),
        profitLimitPriceMicros: profitLimitPriceMicros.toString(),
      },
    }
    const document = {
      ...fx.document,
      orderedIntentIds: [entryIntent.intentId],
      bindings: { ...fx.document.bindings, policyHash: v8PolicyHash },
      strategyDecision: { ...fx.document.strategyDecision, exitPolicy },
    } as typeof fx.document
    const makeEntry = (observedAt: string, status: OrderStatus, filledShares: number): Order => ({
      ...fx.makeEntryOrder(observedAt, status, sh(filledShares)),
      quantityAtoms: sh(options.totalShares).toString(),
      limitPriceMicros: entryMicros.toString(),
    })
    const makeBracketOrders = (observedAt: string, filledShares: number, tif: TimeInForce = TimeInForce.Day) => {
      const parent = makeEntry(observedAt, OrderStatus.Filled, filledShares)
      const exitSide = short ? OrderSide.Buy : OrderSide.Sell
      const profit: Order = {
        schemaVersion: 'bayn.order.v3',
        accountId: fx.accountId,
        brokerOrderId: `${symbol.toLowerCase()}-tp`,
        clientOrderId: `${entryIntent.clientOrderId}-tp`,
        intentId: entryIntent.intentId,
        parentBrokerOrderId: parent.brokerOrderId,
        symbol,
        side: exitSide,
        orderType: OrderType.Limit,
        timeInForce: tif,
        quantityAtoms: sh(filledShares).toString(),
        filledQuantityAtoms: '0',
        limitPriceMicros: profitLimitPriceMicros.toString(),
        status: OrderStatus.New,
        observedAt,
      }
      const stop: Order = {
        schemaVersion: 'bayn.order.v3',
        accountId: fx.accountId,
        brokerOrderId: `${symbol.toLowerCase()}-sl`,
        clientOrderId: `${entryIntent.clientOrderId}-sl`,
        intentId: entryIntent.intentId,
        parentBrokerOrderId: parent.brokerOrderId,
        symbol,
        side: exitSide,
        orderType: OrderType.StopLimit,
        timeInForce: tif,
        quantityAtoms: sh(filledShares).toString(),
        filledQuantityAtoms: '0',
        stopPriceMicros: stopPriceMicros.toString(),
        limitPriceMicros: stopLimitPriceMicros.toString(),
        status: OrderStatus.New,
        observedAt,
      }
      return { parent, profit, stop }
    }
    const makeReconV8 = (
      observedAt: string,
      positions: readonly Position[],
      orders: readonly Order[],
      overrides?: {
        readonly equityMicros?: string
        readonly dayStartEquityMicros?: string
        readonly peakEquityMicros?: string
        readonly buyingPowerMicros?: string
        readonly kill?: KillState
      },
    ) => {
      const base = fx.makeRecon(observedAt, positions, orders)
      const account = {
        ...base.brokerState.account,
        equityMicros: overrides?.equityMicros ?? '93514660000',
        buyingPowerMicros: overrides?.buyingPowerMicros ?? '374058640000',
        observedAt,
      }
      const sortedOrders = orders.toSorted((a, b) => a.brokerOrderId.localeCompare(b.brokerOrderId))
      const hash = Result.getOrThrow(
        reconciledStateHash({
          account,
          positions,
          positionsObservedAt: observedAt,
          orders: sortedOrders,
          ordersObservedAt: observedAt,
          accountingHash: base.brokerState.accountingHash,
        }),
      )
      const reconciliation = { ...base.brokerState.reconciliation, expectedHash: hash, observedHash: hash }
      return {
        ...base,
        report: { ...base.report, reconciliation },
        brokerState: { ...base.brokerState, account, orders: sortedOrders, reconciliation },
        riskContext: {
          ...base.riskContext,
          dayStartEquityMicros: overrides?.dayStartEquityMicros ?? '93514660000',
          peakEquityMicros: overrides?.peakEquityMicros ?? '100080975000',
          authority: {
            ...base.riskContext.authority!,
            kill: overrides?.kill ?? KillState.Clear,
            updatedAt: observedAt,
          },
        },
      }
    }
    const makePortfolioFor = (
      recon: ReturnType<typeof makeReconV8>,
      filledShares: number,
      protectionIntentIds: readonly string[],
      extraOrders: readonly Order[] = [],
    ) => {
      const portfolioState = {
        ...recon.brokerState,
        orders: [...recon.brokerState.orders, ...extraOrders],
      }
      const pHash = Result.getOrThrow(
        reconciledStateHash({
          account: portfolioState.account,
          positions: portfolioState.positions,
          positionsObservedAt: portfolioState.positionsObservedAt,
          orders: portfolioState.orders,
          ordersObservedAt: portfolioState.ordersObservedAt,
          accountingHash: portfolioState.accountingHash,
        }),
      )
      const pRecon = {
        ...portfolioState,
        reconciliation: { ...portfolioState.reconciliation, expectedHash: pHash, observedHash: pHash },
      }
      const decoded = Result.getOrThrow(
        decodeJevPortfolio({
          purpose: JevPurpose.Manage,
          brokerState: pRecon,
          entryDecisionHash: document.contentHash,
          exitPolicy,
          protectionIntentIds: [...protectionIntentIds],
          exitRequestedAt: null,
          profitExitRequested: false,
          entryIntentIds: [entryIntent.intentId],
          entryFills: [
            {
              schemaVersion: 'bayn.fill.v2',
              accountId: fx.accountId,
              fillId: `${symbol.toLowerCase()}-entry-fill`,
              brokerOrderId: `${symbol.toLowerCase()}-entry-parent`,
              clientOrderId: entryIntent.clientOrderId,
              intentId: entryIntent.intentId,
              symbol,
              side: entryIntent.side,
              quantityAtoms: sh(filledShares).toString(),
              priceAtoms: (entryMicros * 1_000n).toString(),
              feeMicros: '0',
              occurredAt: fx.entryAt,
            },
          ],
          entryInventoryDebit: { quantityAtoms: '0', costBasisMicros: '0' },
          protectionDisposals: { quantityAtoms: '0', costBasisMicros: '0' },
        }),
      )
      if (decoded.purpose !== JevPurpose.Manage) throw new Error('expected managed portfolio')
      return decoded
    }
    return {
      fx,
      symbol,
      short,
      plan,
      v8Policy,
      v8PolicyHash,
      exitPolicy,
      entryIntent,
      document,
      entryMicros,
      stopPriceMicros,
      stopLimitPriceMicros,
      profitLimitPriceMicros,
      makeEntry,
      makeBracketOrders,
      makeReconV8,
      makePortfolioFor,
    }
  }

  const runAdvance = async (params: {
    readonly sc: Awaited<ReturnType<typeof buildV60Scenario>>
    readonly at: string
    readonly recon: ReturnType<Awaited<ReturnType<typeof buildV60Scenario>>['makeReconV8']>
    readonly protective: readonly StoredIntent[]
    readonly portfolio?: ReturnType<Awaited<ReturnType<typeof buildV60Scenario>>['makePortfolioFor']>
    readonly marketData: IntradayMarketDataService
    readonly closeDue?: boolean
    readonly closeExpiresAt?: string
    readonly flags?: {
      readonly xenonTripleRisk?: boolean
    }
    readonly commits?: Intent[]
    readonly cancels?: string[]
    readonly canceledTargets?: (JevExitTarget | undefined)[]
    readonly onUnconfirmedStopLimitGap?: () => void
  }) => {
    const { sc, at, recon, protective, commits, cancels, canceledTargets } = params
    return Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(at))
        return yield* advancePositionProtection({
          input: {
            accountId: sc.fx.accountId,
            authorityGenerationHash: sc.fx.generationHash,
            brokerEnvironment: BrokerEnvironment.Sandbox,
            reconciliationIntervalMs: 30_000,
            reconciliationPassTimeoutMs: 30_000,
            strategy: fixtureRuntime,
            intradayMarketData: params.marketData,
          },
          cycle: sc.fx.cycle,
          document: sc.document,
          policy: sc.v8Policy,
          protocol: v60,
          reconciliation: recon as unknown as ReconciliationPassResult,
          capability: {
            _tag: 'Mutation',
            executionProgram: {
              ...sandboxExecutionProgram(sc.fx.generationHash),
              cancelProtectionOrder: (intentId, brokerOrderId, exitTarget) =>
                Effect.sync(() => {
                  if (!cancels) throw new Error('unexpected protection cancel')
                  cancels.push(`${intentId}:${brokerOrderId}`)
                  canceledTargets?.push(exitTarget)
                  return {
                    _tag: 'Accepted' as const,
                    phase: 'Fresh' as const,
                    receipt: {
                      command: { intentId, brokerOrderId, accountId: sc.fx.accountId, requestedAt: at },
                      requestHash: 'f'.repeat(64),
                      evidence: { requestId: 'cancel', status: 204, contentHash: 'c'.repeat(64), observedAt: at },
                    },
                  }
                }),
            },
          },
          closeDue: params.closeDue ?? false,
          closeExpiresAt: params.closeExpiresAt ?? sc.fx.cycle.window.executionCloseAt,
          ...(params.onUnconfirmedStopLimitGap === undefined
            ? {}
            : { onUnconfirmedStopLimitGap: params.onUnconfirmedStopLimitGap }),
        })
      }).pipe(
        withFixtureIntentStore({
          read: (id) => Effect.succeed(Option.fromUndefinedOr(protective.find((r) => r.intent.intentId === id))),
          protectionForCycle: () => Effect.succeed(protective),
          commitClosing: (planned, risk) =>
            Effect.sync(() => {
              if (!commits) throw new Error('unexpected protection commit')
              commits.push(planned)
              return {
                record: {
                  intent: { ...planned, state: IntentState.Approved, riskDecisionId: risk.decisionId },
                  decision: risk,
                  stateVersion: 1,
                  updatedAt: at,
                },
                deduplicated: false,
              }
            }),
        }),
        withFixtureMutationStore({ latest: () => Effect.as(Effect.void, undefined) }),
        Effect.provideService(JevPositionStore, {
          read: () => {
            if (!params.portfolio) return Effect.die(new Error('unexpected portfolio read'))
            return Effect.succeed(params.portfolio)
          },
        }),
        Effect.provide(BaynFeatureFlagsStatic(params.flags)),
        Effect.provide(TestClock.layer()),
      ),
    )
  }

  test('enlarged 3x full bracket holds, partial fill re-arms exact Day OCO (never 3x), and closing pass uses exact filled qty', async () => {
    const sc = await buildV60Scenario({
      symbol: 'NFLX',
      totalShares: 360,
      filledShares: 210,
      accountId: 'v60-3leg-exact-qty',
      entryPriceMicros: 250_000_000n,
    })
    const fullOrders = sc.makeBracketOrders(sc.fx.baseAt, 360)
    const fullPositions = [
      makePositionRecord(sc.fx.accountId, 'NFLX', 360, 250_000_000n, sc.fx.baseAt),
      makePositionRecord(sc.fx.accountId, 'NVDA', 750, 120_000_000n, sc.fx.baseAt),
      makePositionRecord(sc.fx.accountId, 'AAPL', -400, 225_000_000n, sc.fx.baseAt),
    ]
    const fullRecon = sc.makeReconV8(sc.fx.baseAt, fullPositions, [
      fullOrders.parent,
      fullOrders.profit,
      fullOrders.stop,
    ])
    const fullProtective: StoredIntent[] = [
      {
        intent: sc.entryIntent,
        decision: { ...sc.fx.entryDecision, intentId: sc.entryIntent.intentId, policyHash: sc.v8PolicyHash },
        stateVersion: 1,
        updatedAt: sc.fx.entryAt,
      },
    ]
    const fullSingleRecon = sc.makeReconV8(
      sc.fx.baseAt,
      [makePositionRecord(sc.fx.accountId, 'NFLX', 360, 250_000_000n, sc.fx.baseAt)],
      [fullOrders.parent, fullOrders.profit, fullOrders.stop],
    )
    const held = await runAdvance({
      sc,
      at: sc.fx.baseAt,
      recon: fullSingleRecon,
      protective: fullProtective,
      portfolio: sc.makePortfolioFor(fullSingleRecon, 360, [sc.entryIntent.intentId]),
      marketData: makeMarketService('NFLX', 250, 250.05, sc.fx.baseAt),
      flags: { xenonTripleRisk: true },
    })
    expect(held).toMatchObject({ _tag: 'Step', step: { _tag: 'Wait', waitReason: 'JEV_POSITION_HELD' } })
    expect(
      fullPositions.reduce(
        (sum, p) =>
          sum + (BigInt(p.marketValueMicros) < 0n ? -BigInt(p.marketValueMicros) : BigInt(p.marketValueMicros)),
        0n,
      ),
    ).toBe(270_000_000_000n)

    // Partial fill: 210 of 360 filled -> re-arm exact 210-share Day OCO (never 360, never 3x multiplied).
    const partialEntry = sc.makeEntry(sc.fx.baseAt, OrderStatus.Canceled, 210)
    const partialRecon = sc.makeReconV8(
      sc.fx.baseAt,
      [makePositionRecord(sc.fx.accountId, 'NFLX', 210, 250_000_000n, sc.fx.baseAt)],
      [partialEntry],
    )
    const commits: Intent[] = []
    const rearm = await runAdvance({
      sc,
      at: sc.fx.baseAt,
      recon: partialRecon,
      protective: fullProtective,
      portfolio: sc.makePortfolioFor(partialRecon, 210, []),
      marketData: makeMarketService('NFLX', 250, 250.05, sc.fx.baseAt),
      flags: { xenonTripleRisk: true },
      commits,
    })
    expect(rearm).toMatchObject({ _tag: 'Step', step: { _tag: 'Execute', action: 'SUBMIT' } })
    expect(commits).toHaveLength(1)
    expect(commits[0]?.quantityAtoms).toBe(sh(210).toString())
    expect(commits[0]?.timeInForce).toBe(TimeInForce.Day)
    expect(commits[0]?.protection?._tag).toBe('Oco')

    // Closing pass selects only exact held symbols from the 3-leg book without multiplying quantities.
    const closing = selectClosingSymbolPass(fullRecon.brokerState.positions, v60.universe, ['AAPL', 'NFLX', 'NVDA'])
    expect(closing).toEqual({ kind: 'quote-bound', symbols: ['AAPL', 'NFLX', 'NVDA'] })

    // Short leg partial fill (250 of 400): re-arms exact 250-share Day EquityShortOco (never 400, never 3x).
    const scShort = await buildV60Scenario({
      symbol: 'INTC',
      short: true,
      totalShares: 400,
      filledShares: 250,
      accountId: 'v60-short-exact-qty',
      entryPriceMicros: 225_000_000n,
    })
    const shortRecon = scShort.makeReconV8(
      scShort.fx.baseAt,
      [makePositionRecord(scShort.fx.accountId, 'INTC', -250, 225_000_000n, scShort.fx.baseAt)],
      [scShort.makeEntry(scShort.fx.baseAt, OrderStatus.Canceled, 250)],
    )
    const shortCommits: Intent[] = []
    const shortRearm = await runAdvance({
      sc: scShort,
      at: scShort.fx.baseAt,
      recon: shortRecon,
      protective: [
        {
          intent: scShort.entryIntent,
          decision: {
            ...scShort.fx.entryDecision,
            intentId: scShort.entryIntent.intentId,
            policyHash: scShort.v8PolicyHash,
          },
          stateVersion: 1,
          updatedAt: scShort.fx.entryAt,
        },
      ],
      portfolio: scShort.makePortfolioFor(shortRecon, 250, []),
      marketData: makeMarketService('INTC', 224.95, 225, scShort.fx.baseAt),
      flags: { xenonTripleRisk: true },
      commits: shortCommits,
    })
    expect(shortRearm).toMatchObject({ _tag: 'Step', step: { _tag: 'Execute', action: 'SUBMIT' } })
    expect(shortCommits).toHaveLength(1)
    expect(shortCommits[0]?.quantityAtoms).toBe(sh(250).toString())
    expect(shortCommits[0]?.timeInForce).toBe(TimeInForce.Day)
    expect(shortCommits[0]?.protection?._tag).toBe('EquityShortOco')

    // Conflicting partial stop fill lag (position still 360 while stop filled 50) waits for reconciliation.
    const laggingStopOrders = sc.makeBracketOrders(sc.fx.baseAt, 360)
    const laggingStopRecon = sc.makeReconV8(
      sc.fx.baseAt,
      [makePositionRecord(sc.fx.accountId, 'NFLX', 360, 250_000_000n, sc.fx.baseAt)],
      [
        laggingStopOrders.parent,
        { ...laggingStopOrders.profit, status: OrderStatus.Canceled },
        { ...laggingStopOrders.stop, status: OrderStatus.PartiallyFilled, filledQuantityAtoms: sh(50).toString() },
      ],
    )
    const lagRes = await runAdvance({
      sc,
      at: sc.fx.baseAt,
      recon: laggingStopRecon,
      protective: fullProtective,
      marketData: makeMarketService('NFLX', 250, 250.05, sc.fx.baseAt),
      flags: { xenonTripleRisk: true },
    })
    expect(lagRes).toMatchObject({
      _tag: 'Step',
      step: { _tag: 'Wait', waitReason: 'PROTECTION_AWAITING_RECONCILIATION' },
    })
  })

  test('v60 flatten waits for crossed fills, then cancels the resized stop before releasing the balance', async () => {
    const sc = await buildV60Scenario({
      totalShares: 360,
      filledShares: 360,
      accountId: 'v60-crossed-flatten',
      entryPriceMicros: 250_000_000n,
    })
    const at = utcInstantFromEpochMillis(
      Date.parse(sc.fx.cycle.window.executionCloseAt) - v60.flattenBeforeCloseMinutes * 60_000,
    )
    const { parent, profit, stop } = sc.makeBracketOrders(at, 360)
    const cancels: string[] = []
    const advance = (visible: number, status: OrderStatus) =>
      runAdvance({
        sc,
        at,
        closeDue: true,
        recon: sc.makeReconV8(
          at,
          [makePositionRecord(sc.fx.accountId, sc.symbol, visible, sc.entryMicros, at)],
          [
            parent,
            { ...profit, quantityAtoms: sh(310).toString(), filledQuantityAtoms: sh(10).toString(), status },
            { ...stop, quantityAtoms: sh(350).toString(), filledQuantityAtoms: sh(50).toString(), status },
          ],
        ),
        protective: [{ intent: sc.entryIntent, stateVersion: 1, updatedAt: sc.fx.entryAt }],
        marketData: makeMarketService(sc.symbol, 250, 250.05, at),
        flags: { xenonTripleRisk: true },
        cancels,
      })

    expect(await advance(310, OrderStatus.PartiallyFilled)).toMatchObject({
      _tag: 'Step',
      step: { _tag: 'Wait', waitReason: 'PROTECTION_AWAITING_RECONCILIATION' },
    })
    expect(cancels).toEqual([])
    expect(await advance(300, OrderStatus.PartiallyFilled)).toMatchObject({ _tag: 'PostMutationReconciliation' })
    expect(cancels).toEqual([`${sc.entryIntent.intentId}:${stop.brokerOrderId}`])
    expect(await advance(300, OrderStatus.Canceled)).toEqual({ _tag: 'Ready' })
    expect(cancels).toHaveLength(1)
  })

  test('over-limit entry stops block new Entry via decideAccountProtection but never block V8 OCO re-arm or flatten', async () => {
    const sc = await buildV60Scenario({
      symbol: 'NFLX',
      totalShares: 600,
      filledShares: 600,
      accountId: 'v60-over-limit-close',
      entryPriceMicros: 250_000_000n, // $150,000 > $139,358; +15% TP = $172,500
    })
    const overLimitPos = [
      makePositionRecord(sc.fx.accountId, 'AAPL', -400, 225_000_000n, sc.fx.baseAt),
      makePositionRecord(sc.fx.accountId, 'NFLX', 600, 250_000_000n, sc.fx.baseAt),
      makePositionRecord(sc.fx.accountId, 'NVDA', 750, 120_000_000n, sc.fx.baseAt),
    ]
    const overLimitRecon = sc.makeReconV8(
      sc.fx.baseAt,
      overLimitPos,
      [sc.makeEntry(sc.fx.baseAt, OrderStatus.Filled, 600)],
      {
        equityMicros: '80080975000', // drawdown = $20,000 > $16,867.37
        dayStartEquityMicros: '95080975000', // daily loss = $15,000 > $12,000
        peakEquityMicros: '100080975000',
      },
    )
    const flatRecon = sc.makeReconV8(sc.fx.baseAt, [], [], {
      equityMicros: '80080975000',
      dayStartEquityMicros: '95080975000',
      peakEquityMicros: '100080975000',
    })
    const entryBlock = decideAccountProtection(
      {
        schemaVersion: 'bayn.account-protection-inputs.v2',
        observedAt: sc.fx.baseAt,
        portfolio: { purpose: JevPurpose.Entry, brokerState: flatRecon.brokerState },
        policy: sc.v8Policy,
        authority: flatRecon.riskContext.authority!,
        authorityObservedAt: flatRecon.riskContext.authorityObservedAt!,
        reconciliation: flatRecon.report.reconciliation,
        accountingExact: true,
        tradingDate: flatRecon.riskContext.tradingDate,
        unknownMutationCount: 0,
        dayStartEquityMicros: flatRecon.riskContext.dayStartEquityMicros,
        peakEquityMicros: flatRecon.riskContext.peakEquityMicros,
        dailyTradedNotionalMicros: '0',
      },
      sc.fx.generationHash,
    )
    expect(entryBlock?.reasons).toEqual([Reason.DailyLossExceeded, Reason.DrawdownExceeded])

    const singleOverLimitRecon = sc.makeReconV8(
      sc.fx.baseAt,
      [makePositionRecord(sc.fx.accountId, 'NFLX', 600, 250_000_000n, sc.fx.baseAt)],
      [sc.makeEntry(sc.fx.baseAt, OrderStatus.Filled, 600)],
      {
        equityMicros: '80080975000',
        dayStartEquityMicros: '95080975000',
        peakEquityMicros: '100080975000',
      },
    )
    const protective: StoredIntent[] = [
      {
        intent: sc.entryIntent,
        decision: { ...sc.fx.entryDecision, intentId: sc.entryIntent.intentId, policyHash: sc.v8PolicyHash },
        stateVersion: 1,
        updatedAt: sc.fx.entryAt,
      },
    ]
    const commits: Intent[] = []
    const ocoArm = await runAdvance({
      sc,
      at: sc.fx.baseAt,
      recon: singleOverLimitRecon,
      protective,
      portfolio: sc.makePortfolioFor(singleOverLimitRecon, 600, []),
      marketData: makeMarketService('NFLX', 250, 250.05, sc.fx.baseAt),
      flags: { xenonTripleRisk: true },
      commits,
    })
    expect(ocoArm).toMatchObject({ _tag: 'Step', step: { _tag: 'Execute', action: 'SUBMIT' } })
    expect(commits[0]?.quantityAtoms).toBe(sh(600).toString())

    // Close-only V8 evaluation also approves flattening the $150k leg ($330k gross) under $15k loss & $20k drawdown.
    const flattenIntent = await Effect.runPromise(
      planExecutionIntent(
        {
          schemaVersion: intentPlanSchemaVersion,
          strategyName: 'jev',
          cycleId: sc.fx.cycle.identity.cycleId,
          decisionHash: sc.fx.cycle.bindings.decisionHash!,
          policyHash: sc.v8PolicyHash,
          accountId: sc.fx.accountId,
          symbol: 'NFLX',
          side: OrderSide.Sell,
          orderType: OrderType.Limit,
          timeInForce: TimeInForce.Day,
          quantityAtoms: sh(600).toString(),
          limitPriceMicros: '250000000',
          notionalLimitMicros: (600n * 250_000_000n).toString(),
          replanGenerationHash: 'e'.repeat(64),
          createdAt: sc.fx.baseAt,
        },
        { authority: overLimitRecon.riskContext.authority! },
      ),
    )
    const { unknownOrderCount: _u, ...riskStateBase } = overLimitRecon.brokerState
    const closeState: State = {
      ...(sc.document.deltaRisk[0]!.facts!.state as State),
      ...riskStateBase,
      brokerMode: BrokerMode.Execution,
      authority: overLimitRecon.riskContext.authority!,
      authorityObservedAt: overLimitRecon.riskContext.authorityObservedAt!,
      unknownMutationCount: 0,
      dailyTradedNotionalMicros: '0',
      dayStartEquityMicros: overLimitRecon.riskContext.dayStartEquityMicros,
      peakEquityMicros: overLimitRecon.riskContext.peakEquityMicros,
      marketDataHash: 'd'.repeat(64),
      executionMarketDataHash: 'd'.repeat(64),
      marketDataObservedAt: sc.fx.baseAt,
      referencePriceMicros: '250000000',
      expectedExecutionPriceMicros: '250000000',
      marketDataSymbol: 'NFLX',
      reservedBuyingPowerMicros: '0',
      evaluatedAt: sc.fx.baseAt,
      closeOnly: true,
      closeOnlyExpiresAt: sc.fx.cycle.window.executionCloseAt,
    }
    const closeEval = Result.getOrThrow(evaluate({ intent: flattenIntent, state: closeState, policy: sc.v8Policy }))
    expect(closeEval.decision.outcome).toBe(RiskOutcome.Approved)
    expect(closeEval.decision.reasonCodes).toEqual([])
  })

  test('v60 time-based MaximumHold and outside-RTH APPLICATION_ONLY protection work end-to-end', async () => {
    const sc = await buildV60Scenario({
      symbol: 'NFLX',
      totalShares: 120,
      filledShares: 120,
      accountId: 'v60-time-based',
      entryPriceMicros: 250_000_000n,
      xenonTag: 'F1_DIR_SEMI',
    })
    const protective: StoredIntent[] = [
      {
        intent: sc.entryIntent,
        decision: { ...sc.fx.entryDecision, intentId: sc.entryIntent.intentId, policyHash: sc.v8PolicyHash },
        stateVersion: 1,
        updatedAt: sc.fx.entryAt,
      },
    ]
    const calendar = sc.fx.native.snapshot.manifest.calendar
    const session = regularEquitySessions(calendar).find(
      (day) => day.date === sc.fx.cycle.identity.executionSessionDate,
    )!
    const holdAt = utcInstantFromEpochMillis(
      Date.parse(sc.fx.entryAt) + sc.plan.levels.maximumHoldingMinutes * 60_000 + 2_000,
    )
    const holdOrders = sc.makeBracketOrders(holdAt, 120)
    const holdRecon = sc.makeReconV8(
      holdAt,
      [makePositionRecord(sc.fx.accountId, 'NFLX', 120, 250_000_000n, holdAt)],
      [holdOrders.parent, holdOrders.profit, holdOrders.stop],
    )
    const holdPortfolio = sc.makePortfolioFor(holdRecon, 120, [sc.entryIntent.intentId])

    // At nominal MaximumHold -> cancels armed bracket for timed exit.
    const cancels: string[] = []
    const cancelRes = await runAdvance({
      sc,
      at: holdAt,
      recon: holdRecon,
      protective,
      portfolio: holdPortfolio,
      marketData: makeMarketService('NFLX', 255, 255.05, holdAt, {
        sessionOpenAt: session.openAt,
        barClose: 255,
      }),
      cancels,
    })
    expect(cancels).toEqual([`${sc.entryIntent.intentId}:${holdOrders.profit.brokerOrderId}`])
    expect(cancelRes).toMatchObject({ _tag: 'PostMutationReconciliation' })

    // Outside regular hours: Absent -> APPLICATION_ONLY; Armed RTH bracket -> CancelProtection; exitDue -> Liquidate.
    const afterHoursAt = utcInstantFromEpochMillis(Date.parse(session.closeAt) + 60_000)
    const common = {
      plan: sc.plan,
      entry: { _tag: 'Settled' as const },
      quantityAtoms: sh(120),
      observedAt: afterHoursAt,
      regularCloseAt: session.closeAt,
    }
    expect(decidePositionProtection({ ...common, protection: { _tag: 'Absent' }, exitDue: false })).toEqual({
      _tag: 'Wait',
      reason: 'APPLICATION_ONLY',
    })
    expect(decidePositionProtection({ ...common, protection: { _tag: 'Absent' }, exitDue: true })).toEqual({
      _tag: 'Liquidate',
      quantityAtoms: sh(120),
    })
    expect(
      decidePositionProtection({
        ...common,
        protection: {
          _tag: 'Armed',
          intentId: sc.entryIntent.intentId,
          method: 'BRACKET',
          quantityAtoms: sh(120),
          stopPriceMicros: sc.stopPriceMicros,
          stopLimitPriceMicros: sc.stopLimitPriceMicros,
          profitLimitPriceMicros: sc.profitLimitPriceMicros,
        },
        exitDue: false,
      }),
    ).toEqual({ _tag: 'CancelProtection', intentId: sc.entryIntent.intentId })
  })

  test('close/overnight cutoff, KillState.Active emergency flatten, non-viable residual, and changed 3x flag mid-position', async () => {
    const sc = await buildV60Scenario({
      symbol: 'NFLX',
      totalShares: 360,
      filledShares: 360,
      accountId: 'v60-cutoff-emergency-toggle',
      entryPriceMicros: 250_000_000n,
    })
    const protective: StoredIntent[] = [
      {
        intent: sc.entryIntent,
        decision: { ...sc.fx.entryDecision, intentId: sc.entryIntent.intentId, policyHash: sc.v8PolicyHash },
        stateVersion: 1,
        updatedAt: sc.fx.entryAt,
      },
    ]

    // 1. v60 close schedule: 5m flatten lead, 1m submit cutoff.
    const schedule = executionCycleCloseSchedule(sc.fx.cycle, sc.document, v60)
    const win = Result.getOrThrow(
      resolveExecutionCycleCloseWindow({
        ...schedule,
        observedAt: sc.fx.baseAt,
        recoveryExpiresAt: null,
      }),
    )
    expect(Date.parse(win.expiresAt) - Date.parse(win.startAt)).toBe(v60.flattenBeforeCloseMinutes * 60_000)
    expect(Date.parse(win.expiresAt) - Date.parse(win.submitCutoffAt)).toBe(v60.hardFlatBeforeCloseMinutes * 60_000)
    expect(
      classifyApprovedProtectionIntent({
        closeDue: true,
        observedAt: win.startAt,
        closeExpiresAt: win.expiresAt,
        decisionExpiresAt: win.expiresAt,
        recoveryOnly: false,
      }),
    ).toEqual({ _tag: 'Skip', reason: 'close-due' })

    // 2. Changed 3x switch mid-position (entered 3x -> flag toggled OFF): stays covered & re-arms exact 3x qty without Block.
    const fullOrders = sc.makeBracketOrders(sc.fx.baseAt, 360)
    const recon3x = sc.makeReconV8(
      sc.fx.baseAt,
      [makePositionRecord(sc.fx.accountId, 'NFLX', 360, 250_000_000n, sc.fx.baseAt)],
      [fullOrders.parent, fullOrders.profit, fullOrders.stop],
    )
    const heldAfterToggleOff = await runAdvance({
      sc,
      at: sc.fx.baseAt,
      recon: recon3x,
      protective,
      portfolio: sc.makePortfolioFor(recon3x, 360, [sc.entryIntent.intentId]),
      marketData: makeMarketService('NFLX', 250, 250.05, sc.fx.baseAt),
      flags: { xenonTripleRisk: false },
    })
    expect(heldAfterToggleOff).toMatchObject({ _tag: 'Step', step: { _tag: 'Wait', waitReason: 'JEV_POSITION_HELD' } })

    // 2b. Changed 3x switch mid-position (entered 1x -> flag toggled ON): stays covered & re-arms exact 1x qty (never 3x).
    const sc1x = await buildV60Scenario({
      symbol: 'NFLX',
      totalShares: 120,
      filledShares: 120,
      accountId: 'v60-1x-to-3x-toggle',
      entryPriceMicros: 250_000_000n,
    })
    const protective1x: StoredIntent[] = [
      {
        intent: sc1x.entryIntent,
        decision: { ...sc1x.fx.entryDecision, intentId: sc1x.entryIntent.intentId, policyHash: sc1x.v8PolicyHash },
        stateVersion: 1,
        updatedAt: sc1x.fx.entryAt,
      },
    ]
    const orders1x = sc1x.makeBracketOrders(sc1x.fx.baseAt, 120)
    const recon1x = sc1x.makeReconV8(
      sc1x.fx.baseAt,
      [makePositionRecord(sc1x.fx.accountId, 'NFLX', 120, 250_000_000n, sc1x.fx.baseAt)],
      [orders1x.parent, orders1x.profit, orders1x.stop],
    )
    const held1xAfterToggleOn = await runAdvance({
      sc: sc1x,
      at: sc1x.fx.baseAt,
      recon: recon1x,
      protective: protective1x,
      portfolio: sc1x.makePortfolioFor(recon1x, 120, [sc1x.entryIntent.intentId]),
      marketData: makeMarketService('NFLX', 250, 250.05, sc1x.fx.baseAt),
      flags: { xenonTripleRisk: true },
    })
    expect(held1xAfterToggleOn).toMatchObject({ _tag: 'Step', step: { _tag: 'Wait', waitReason: 'JEV_POSITION_HELD' } })
    const rearm1xCommits: Intent[] = []
    const recon1xUncovered = sc1x.makeReconV8(
      sc1x.fx.baseAt,
      [makePositionRecord(sc1x.fx.accountId, 'NFLX', 120, 250_000_000n, sc1x.fx.baseAt)],
      [sc1x.makeEntry(sc1x.fx.baseAt, OrderStatus.Filled, 120)],
    )
    const rearm1x = await runAdvance({
      sc: sc1x,
      at: sc1x.fx.baseAt,
      recon: recon1xUncovered,
      protective: protective1x,
      portfolio: sc1x.makePortfolioFor(recon1xUncovered, 120, []),
      marketData: makeMarketService('NFLX', 250, 250.05, sc1x.fx.baseAt),
      flags: { xenonTripleRisk: true },
      commits: rearm1xCommits,
    })
    expect(rearm1x).toMatchObject({ _tag: 'Step', step: { _tag: 'Execute', action: 'SUBMIT' } })
    expect(rearm1xCommits[0]?.quantityAtoms).toBe(sh(120).toString())

    // 3. Past closeExpiresAt refuses arming new protection (no overnight carry).
    const uncoveredRecon = sc.makeReconV8(
      sc.fx.baseAt,
      [makePositionRecord(sc.fx.accountId, 'NFLX', 360, 250_000_000n, sc.fx.baseAt)],
      [sc.makeEntry(sc.fx.baseAt, OrderStatus.Filled, 360)],
    )
    const expiredArm = await runAdvance({
      sc,
      at: sc.fx.baseAt,
      recon: uncoveredRecon,
      protective,
      portfolio: sc.makePortfolioFor(uncoveredRecon, 360, []),
      marketData: makeMarketService('NFLX', 250, 250.05, sc.fx.baseAt),
      closeExpiresAt: sc.fx.baseAt,
      flags: { xenonTripleRisk: false },
    })
    expect(expiredArm).toMatchObject({
      _tag: 'Step',
      step: { _tag: 'Wait', waitReason: 'PROTECTION_AUTHORITY_UNAVAILABLE' },
    })

    // 4. Emergency flatten under KillState.Active cancels protection then reaches Ready.
    const killRecon = sc.makeReconV8(
      sc.fx.baseAt,
      [makePositionRecord(sc.fx.accountId, 'NFLX', 360, 250_000_000n, sc.fx.baseAt)],
      [fullOrders.parent, fullOrders.profit, fullOrders.stop],
      { kill: KillState.Active },
    )
    const cancels: string[] = []
    const killCancel = await runAdvance({
      sc,
      at: sc.fx.baseAt,
      recon: killRecon,
      protective,
      marketData: makeMarketService('NFLX', 250, 250.05, sc.fx.baseAt),
      closeDue: true,
      cancels,
    })
    expect(cancels).toEqual([`${sc.entryIntent.intentId}:${fullOrders.profit.brokerOrderId}`])
    expect(killCancel).toMatchObject({ _tag: 'PostMutationReconciliation' })
    const killReady = await runAdvance({
      sc,
      at: sc.fx.baseAt,
      recon: sc.makeReconV8(
        sc.fx.baseAt,
        [makePositionRecord(sc.fx.accountId, 'NFLX', 360, 250_000_000n, sc.fx.baseAt)],
        [sc.makeEntry(sc.fx.baseAt, OrderStatus.Filled, 360)],
        { kill: KillState.Active },
      ),
      protective,
      marketData: makeMarketService('NFLX', 250, 250.05, sc.fx.baseAt),
      closeDue: true,
    })
    expect(killReady).toEqual({ _tag: 'Ready' })

    // 5. Non-viable fractional short residual immediately signals liquidationRequired.
    const scShort = await buildV60Scenario({
      symbol: 'INTC',
      short: true,
      totalShares: 300,
      filledShares: 1,
      accountId: 'v60-short-frac-residual',
      entryPriceMicros: 50_000_000n,
    })
    const fracPos: Position = {
      ...makePositionRecord(scShort.fx.accountId, 'INTC', -1, 50_000_000n, scShort.fx.baseAt),
      quantityAtoms: '-500000000',
      costBasisMicros: '-25000000',
      marketValueMicros: '-25000000',
    }
    const fracRecon = scShort.makeReconV8(
      scShort.fx.baseAt,
      [fracPos],
      [
        {
          ...scShort.makeEntry(scShort.fx.baseAt, OrderStatus.Canceled, 1),
          filledQuantityAtoms: '500000000',
        },
      ],
    )
    const fracPortfolio = Result.getOrThrow(
      decodeJevPortfolio({
        purpose: JevPurpose.Manage,
        brokerState: fracRecon.brokerState,
        entryDecisionHash: scShort.document.contentHash,
        exitPolicy: scShort.exitPolicy,
        protectionIntentIds: [],
        exitRequestedAt: null,
        profitExitRequested: false,
        entryIntentIds: [scShort.entryIntent.intentId],
        entryFills: [
          {
            schemaVersion: 'bayn.fill.v2',
            accountId: scShort.fx.accountId,
            fillId: 'intc-frac-fill',
            brokerOrderId: 'intc-entry-parent',
            clientOrderId: scShort.entryIntent.clientOrderId,
            intentId: scShort.entryIntent.intentId,
            symbol: 'INTC',
            side: OrderSide.Sell,
            quantityAtoms: '500000000',
            priceAtoms: (50_000_000n * 1_000n).toString(),
            feeMicros: '0',
            occurredAt: scShort.fx.entryAt,
          },
        ],
        entryInventoryDebit: { quantityAtoms: '0', costBasisMicros: '0' },
        protectionDisposals: { quantityAtoms: '0', costBasisMicros: '0' },
      }),
    )
    if (fracPortfolio.purpose !== JevPurpose.Manage) throw new Error('expected managed portfolio')
    const fracRes = await runAdvance({
      sc: scShort,
      at: scShort.fx.baseAt,
      recon: fracRecon,
      protective: [
        {
          intent: scShort.entryIntent,
          decision: {
            ...scShort.fx.entryDecision,
            intentId: scShort.entryIntent.intentId,
            policyHash: scShort.v8PolicyHash,
          },
          stateVersion: 1,
          updatedAt: scShort.fx.entryAt,
        },
      ],
      portfolio: fracPortfolio,
      marketData: makeMarketService('INTC', 50, 50.05, scShort.fx.baseAt),
      flags: { xenonTripleRisk: true },
    })
    expect(fracRes).toEqual({ _tag: 'Ready', liquidationRequired: true })
  })

  test.each([false, true])(
    'signals onUnconfirmedStopLimitGap only on unconfirmed executable-side stop-limit breach (short=%s)',
    async (short) => {
      const sc = await buildV60Scenario({
        symbol: short ? 'INTC' : 'NFLX',
        short,
        totalShares: 100,
        filledShares: 100,
        accountId: short ? 'v60-gap-cb-short' : 'v60-gap-cb-long',
        entryPriceMicros: short ? 50_000_000n : 250_000_000n,
      })
      const { parent: entryOrder, profit, stop } = sc.makeBracketOrders(sc.fx.baseAt, 100)
      const stopPx = Number(sc.stopPriceMicros) / 1_000_000
      const limitPx = Number(sc.stopLimitPriceMicros) / 1_000_000
      const safeMark = sc.entryMicros
      const recon = sc.makeReconV8(
        sc.fx.baseAt,
        [makePositionRecord(sc.fx.accountId, sc.symbol, short ? -100 : 100, safeMark, sc.fx.baseAt)],
        [entryOrder, profit, stop],
      )
      const portfolio = sc.makePortfolioFor(recon, 100, [sc.entryIntent.intentId])
      const protective: StoredIntent[] = [
        {
          intent: sc.entryIntent,
          decision: { ...sc.fx.entryDecision, intentId: sc.entryIntent.intentId, policyHash: sc.v8PolicyHash },
          stateVersion: 1,
          updatedAt: sc.fx.entryAt,
        },
      ]

      // 1. Executable side strictly past stopLimit while opposite side stays clear and broker mark is safe -> fires callback.
      let gapSignals = 0
      const gapRes = await runAdvance({
        sc,
        at: sc.fx.baseAt,
        recon,
        protective,
        portfolio,
        marketData: makeMarketService(
          sc.symbol,
          short ? stopPx - 1.0 : limitPx - 0.5,
          short ? limitPx + 0.5 : stopPx + 1.0,
          sc.fx.baseAt,
        ),
        flags: { xenonTripleRisk: true },
        onUnconfirmedStopLimitGap: () => {
          gapSignals += 1
        },
      })
      expect(gapSignals).toBe(1)
      expect(gapRes).toMatchObject({ _tag: 'Step', step: { _tag: 'Wait', waitReason: 'JEV_POSITION_HELD' } })

      // 2. Executable side between stopPrice and stopLimitPrice -> does not fire callback.
      let betweenSignals = 0
      const betweenRes = await runAdvance({
        sc,
        at: sc.fx.baseAt,
        recon,
        protective,
        portfolio,
        marketData: makeMarketService(
          sc.symbol,
          short ? stopPx - 0.5 : stopPx - 0.05,
          short ? stopPx + 0.05 : stopPx + 0.5,
          sc.fx.baseAt,
        ),
        flags: { xenonTripleRisk: true },
        onUnconfirmedStopLimitGap: () => {
          betweenSignals += 1
        },
      })
      expect(betweenSignals).toBe(0)
      expect(betweenRes).toMatchObject({ _tag: 'Step', step: { _tag: 'Wait', waitReason: 'JEV_POSITION_HELD' } })

      // 3. Confirmed dual-source gap (broker mark also past stopLimit) -> cancels without firing callback.
      let confirmedSignals = 0
      const cancels: string[] = []
      const gappedMark = short ? sc.stopLimitPriceMicros + 500_000n : sc.stopLimitPriceMicros - 500_000n
      const confirmedRecon = sc.makeReconV8(
        sc.fx.baseAt,
        [makePositionRecord(sc.fx.accountId, sc.symbol, short ? -100 : 100, gappedMark, sc.fx.baseAt)],
        [entryOrder, profit, stop],
      )
      const confirmedRes = await runAdvance({
        sc,
        at: sc.fx.baseAt,
        recon: confirmedRecon,
        protective,
        portfolio: sc.makePortfolioFor(confirmedRecon, 100, [sc.entryIntent.intentId]),
        marketData: makeMarketService(
          sc.symbol,
          short ? stopPx - 1.0 : limitPx - 0.5,
          short ? limitPx + 0.5 : stopPx + 1.0,
          sc.fx.baseAt,
        ),
        flags: { xenonTripleRisk: true },
        cancels,
        onUnconfirmedStopLimitGap: () => {
          confirmedSignals += 1
        },
      })
      expect(confirmedSignals).toBe(0)
      expect(cancels.length).toBe(1)
      expect(confirmedRes).toMatchObject({ _tag: 'PostMutationReconciliation' })
    },
  )

  test.each([false, true])(
    'unconfirmed IEX stop crossing coinciding with P2_EXIT falls through and cancels with P2_EXIT (short=%s)',
    async (short) => {
      const entryPriceMicros = short ? 50_000_000n : 250_000_000n
      const sc = await buildV60Scenario({
        symbol: short ? 'INTC' : 'NFLX',
        short,
        totalShares: 100,
        filledShares: 100,
        accountId: short ? 'v60-iex-p2-priority-short' : 'v60-iex-p2-priority-long',
        entryPriceMicros,
        xenonTag: 'P2_MID_SEMI',
      })
      const calendar = sc.fx.native.snapshot.manifest.calendar
      const session = regularEquitySessions(calendar).find(
        (day) => day.date === sc.fx.cycle.identity.executionSessionDate,
      )!
      const p2At = utcInstantFromEpochMillis(Date.parse(session.openAt) + 330 * 60_000 + 32_000)
      const entryAt = utcInstantFromEpochMillis(Date.parse(p2At) - 5 * 60_000)
      const { parent: entryOrder, profit, stop } = sc.makeBracketOrders(p2At, 100)
      const stopPx = Number(sc.stopPriceMicros) / 1_000_000
      const limitPx = Number(sc.stopLimitPriceMicros) / 1_000_000
      const recon = sc.makeReconV8(
        p2At,
        [makePositionRecord(sc.fx.accountId, sc.symbol, short ? -100 : 100, sc.entryMicros, p2At)],
        [entryOrder, profit, stop],
      )
      const basePortfolio = sc.makePortfolioFor(recon, 100, [sc.entryIntent.intentId])
      const portfolio = {
        ...basePortfolio,
        entryFills: basePortfolio.entryFills.map((fill) => ({ ...fill, occurredAt: entryAt })),
      }
      const protective: StoredIntent[] = [
        {
          intent: sc.entryIntent,
          decision: { ...sc.fx.entryDecision, intentId: sc.entryIntent.intentId, policyHash: sc.v8PolicyHash },
          stateVersion: 1,
          updatedAt: entryAt,
        },
      ]
      const barClose = Number(entryPriceMicros) / 1_000_000

      // Adverse negative control: before P2_EXIT and before MaximumHold due, unconfirmed IEX stop preserves armed protection.
      const beforeDueAt = utcInstantFromEpochMillis(Date.parse(session.openAt) + 328 * 60_000 + 32_000)
      const beforeOrders = sc.makeBracketOrders(beforeDueAt, 100)
      const beforeRecon = sc.makeReconV8(
        beforeDueAt,
        [makePositionRecord(sc.fx.accountId, sc.symbol, short ? -100 : 100, sc.entryMicros, beforeDueAt)],
        [beforeOrders.parent, beforeOrders.profit, beforeOrders.stop],
      )
      const beforeBase = sc.makePortfolioFor(beforeRecon, 100, [sc.entryIntent.intentId])
      const beforePortfolio = {
        ...beforeBase,
        entryFills: beforeBase.entryFills.map((fill) => ({ ...fill, occurredAt: entryAt })),
      }
      const beforeCancels: string[] = []
      const beforeRes = await runAdvance({
        sc,
        at: beforeDueAt,
        recon: beforeRecon,
        protective,
        portfolio: beforePortfolio,
        marketData: makeMarketService(
          sc.symbol,
          short ? stopPx - 0.5 : stopPx - 0.05,
          short ? stopPx + 0.05 : stopPx + 0.5,
          beforeDueAt,
          { sessionOpenAt: session.openAt, barClose },
        ),
        flags: { xenonTripleRisk: true },
        cancels: beforeCancels,
      })
      expect(beforeCancels, 'before-due').toEqual([])
      expect(beforeRes, 'before-due').toMatchObject({
        _tag: 'Step',
        step: { _tag: 'Wait', waitReason: 'JEV_POSITION_HELD' },
      })

      // At P2_EXIT due: both between-stop-and-limit and past-stop-limit-no-refresh-callback cancel with P2_EXIT.
      for (const [label, bidPrice, askPrice] of [
        ['between-stop-and-limit', short ? stopPx - 0.5 : stopPx - 0.05, short ? stopPx + 0.05 : stopPx + 0.5],
        [
          'past-stop-limit-no-refresh-callback',
          short ? stopPx - 1.0 : limitPx - 0.5,
          short ? limitPx + 0.5 : stopPx + 1.0,
        ],
      ] as const) {
        const cancels: string[] = []
        const canceledTargets: (JevExitTarget | undefined)[] = []
        const res = await runAdvance({
          sc,
          at: p2At,
          recon,
          protective,
          portfolio,
          marketData: makeMarketService(sc.symbol, bidPrice, askPrice, p2At, {
            sessionOpenAt: session.openAt,
            barClose,
          }),
          flags: { xenonTripleRisk: true },
          cancels,
          canceledTargets,
        })
        expect(cancels, label).toEqual([`${sc.entryIntent.intentId}:${profit.brokerOrderId}`])
        expect(canceledTargets[0]?.reason, label).toBe(JevExitReason.XenonPhaseClose)
        expect(res, label).toMatchObject({ _tag: 'PostMutationReconciliation' })
      }
    },
  )

  test.each([false, true])(
    'unconfirmed IEX stop crossing when MaximumHold is already due never demotes to JEV_POSITION_HELD (short=%s)',
    async (short) => {
      const { evaluateJevPositionManagement } = await import('../jev/runtime')
      const entryPriceMicros = short ? 50_000_000n : 250_000_000n
      const sc = await buildV60Scenario({
        symbol: short ? 'INTC' : 'NFLX',
        short,
        totalShares: 100,
        filledShares: 100,
        accountId: short ? 'v60-iex-maxhold-short' : 'v60-iex-maxhold-long',
        entryPriceMicros,
      })
      const entryMs = Date.parse(sc.fx.entryAt)
      const dueMs = entryMs + sc.plan.levels.maximumHoldingMinutes * 60_000
      const maxHoldAt = utcInstantFromEpochMillis(dueMs - 29_000)
      const { parent: entryOrder, profit, stop } = sc.makeBracketOrders(maxHoldAt, 100)
      const recon = sc.makeReconV8(
        maxHoldAt,
        [makePositionRecord(sc.fx.accountId, sc.symbol, short ? -100 : 100, sc.entryMicros, maxHoldAt)],
        [entryOrder, profit, stop],
      )
      const portfolio = sc.makePortfolioFor(recon, 100, [sc.entryIntent.intentId])
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(maxHoldAt))
          return yield* evaluateJevPositionManagement({
            cycle: sc.fx.cycle,
            entryDecisionHash: sc.document.contentHash,
            authorityGenerationHash: sc.fx.generationHash,
            protocol: v60,
            calendar: sc.fx.native.snapshot.manifest.calendar,
            brokerState: recon.brokerState,
            marketData: {
              check: Effect.void,
              verifyReference: () => Effect.die(new Error('unexpected verifyReference')),
              loadSnapshot: () => Effect.die(new Error('MaximumHold must bypass snapshot loading')),
            },
            symbol: sc.symbol,
            suppressProtectiveStop: true,
          })
        }).pipe(
          Effect.provideService(JevPositionStore, { read: () => Effect.succeed(portfolio) }),
          Effect.provide(TestClock.layer()),
        ),
      )
      expect(result).toMatchObject({ _tag: 'Exit', target: { reason: JevExitReason.MaximumHold } })
    },
  )

  test('readProtectionRelease fails closed on conflicting partial fill, GTC bracket leg, and standalone GTC stop', async () => {
    const accountId = 'v60-release-guard'
    const cycleId = '1'.repeat(64)
    const entryHash = '2'.repeat(64)
    const requestedAt = '2026-09-04T15:00:00.000Z'
    const acceptedAt = '2026-09-04T15:00:01.000Z'
    const checkedAt = '2026-09-04T15:00:02.000Z'
    const commitDeadlineAt = '2026-09-04T15:00:30.000Z'
    const makeBrokerOrder = (
      id: string,
      symbol: string,
      side: BrokerOrderSide,
      orderType: BrokerOrderType,
      status: BrokerOrderStatus,
      qty: string,
      filled: string,
      opts?: {
        readonly parent?: string
        readonly orderClass?: OrderClass
        readonly tif?: BrokerTimeInForce
        readonly legs?: BrokerOrder[]
        readonly limitPriceMicros?: string
        readonly stopPriceMicros?: string
        readonly observedAt?: string
      },
    ): BrokerOrder => ({
      brokerOrderId: id,
      clientOrderId: `cid-${id}`,
      ...(opts?.parent === undefined ? {} : { parentBrokerOrderId: opts.parent }),
      accountId,
      assetId: `asset-${symbol}`,
      assetClass: AssetClass.UsEquity,
      symbol,
      side,
      orderClass: opts?.orderClass ?? OrderClass.Simple,
      orderType,
      timeInForce: opts?.tif ?? BrokerTimeInForce.Day,
      extendedHours: false,
      quantityAtoms: qty,
      filledQuantityAtoms: filled,
      ...(opts?.limitPriceMicros === undefined ? {} : { limitPriceMicros: opts.limitPriceMicros }),
      ...(opts?.stopPriceMicros === undefined ? {} : { stopPriceMicros: opts.stopPriceMicros }),
      ...(opts?.legs === undefined ? {} : { legs: opts.legs }),
      status,
      createdAt: requestedAt,
      updatedAt: opts?.observedAt ?? checkedAt,
      ...(status === BrokerOrderStatus.Canceled ? { canceledAt: checkedAt } : {}),
      observedAt: opts?.observedAt ?? checkedAt,
    })
    const makeBasisAndRead = (
      mode: 'gtc-leg' | 'racing-fill' | 'standalone-gtc' | 'late-filled-at' | 'valid-filled-at',
    ) => {
      const intentId = 'a'.repeat(64)
      const isPartial = mode === 'late-filled-at' || mode === 'valid-filled-at'
      const tp = makeBrokerOrder(
        'tp-1',
        'NFLX',
        BrokerOrderSide.Sell,
        BrokerOrderType.Limit,
        BrokerOrderStatus.Canceled,
        sh(120).toString(),
        mode === 'racing-fill' || isPartial ? sh(10).toString() : '0',
        {
          parent: 'p-1',
          tif: mode === 'gtc-leg' ? BrokerTimeInForce.GoodUntilCanceled : BrokerTimeInForce.Day,
          limitPriceMicros: '287500000',
        },
      )
      if (isPartial) {
        ;(tp as { filledAt?: string }).filledAt = mode === 'late-filled-at' ? '2026-09-04T15:00:00.001Z' : requestedAt
      }
      const sl = makeBrokerOrder(
        'sl-1',
        'NFLX',
        BrokerOrderSide.Sell,
        BrokerOrderType.StopLimit,
        BrokerOrderStatus.Canceled,
        sh(120).toString(),
        '0',
        {
          parent: 'p-1',
          limitPriceMicros: '245750000',
          stopPriceMicros: '246250000',
        },
      )
      const parent = makeBrokerOrder(
        'p-1',
        'NFLX',
        BrokerOrderSide.Buy,
        BrokerOrderType.Limit,
        BrokerOrderStatus.Filled,
        sh(120).toString(),
        sh(120).toString(),
        {
          orderClass: OrderClass.Bracket,
          limitPriceMicros: '250000000',
          legs: [tp, sl],
        },
      )
      const priorOrder = {
        schemaVersion: 'bayn.order.v3' as const,
        accountId,
        brokerOrderId: 'p-1',
        clientOrderId: 'cid-p-1',
        intentId,
        symbol: 'NFLX',
        side: OrderSide.Buy,
        orderType: OrderType.Limit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: sh(120).toString(),
        filledQuantityAtoms: sh(120).toString(),
        limitPriceMicros: '250000000',
        status: OrderStatus.Filled,
        observedAt: requestedAt,
      }
      const priorTp = {
        ...priorOrder,
        brokerOrderId: 'tp-1',
        clientOrderId: 'cid-tp-1',
        parentBrokerOrderId: 'p-1',
        side: OrderSide.Sell,
        filledQuantityAtoms: mode === 'late-filled-at' || mode === 'valid-filled-at' ? sh(10).toString() : '0',
        limitPriceMicros: '287500000',
        status: mode === 'late-filled-at' || mode === 'valid-filled-at' ? OrderStatus.PartiallyFilled : OrderStatus.New,
      }
      const priorSl = {
        ...priorTp,
        brokerOrderId: 'sl-1',
        clientOrderId: 'cid-sl-1',
        orderType: OrderType.StopLimit,
        filledQuantityAtoms: '0',
        status: OrderStatus.New,
        limitPriceMicros: '245750000',
        stopPriceMicros: '246250000',
      }
      const position = makePositionRecord(
        accountId,
        'NFLX',
        mode === 'late-filled-at' || mode === 'valid-filled-at' ? 110 : 120,
        250_000_000n,
        requestedAt,
      )
      const basis: ProtectionReleaseBasis = {
        command: { accountId, intentId, brokerOrderId: 'tp-1', requestedAt },
        acceptedAt,
        protectionIntent: {
          schemaVersion: 'bayn.execution-intent.v5',
          intentId,
          authorityGenerationHash: 'b'.repeat(64),
          strategyName: 'jev',
          cycleId,
          decisionHash: 'c'.repeat(64),
          policyHash: 'd'.repeat(64),
          accountId,
          clientOrderId: 'cid-p-1',
          symbol: 'NFLX',
          side: mode === 'standalone-gtc' ? OrderSide.Sell : OrderSide.Buy,
          orderType: mode === 'standalone-gtc' ? OrderType.StopLimit : OrderType.Limit,
          timeInForce: mode === 'standalone-gtc' ? TimeInForce.GoodUntilCanceled : TimeInForce.Day,
          quantityAtoms: sh(120).toString(),
          limitPriceMicros: '250000000',
          notionalLimitMicros: (120n * 250_000_000n).toString(),
          protection:
            mode === 'standalone-gtc'
              ? { _tag: 'StopLimit', stopPriceMicros: '246250000', entryDecisionHash: entryHash }
              : {
                  _tag: 'Bracket',
                  stopPriceMicros: '246250000',
                  stopLimitPriceMicros: '245750000',
                  profitLimitPriceMicros: '287500000',
                },
          state: IntentState.Acknowledged,
          createdAt: requestedAt,
        },
        retainedIntents: [],
        postedFills:
          mode === 'late-filled-at' || mode === 'valid-filled-at'
            ? [
                { orderId: 'p-1', filledQuantityAtoms: sh(120).toString(), signedQuantityAtoms: sh(120).toString() },
                { orderId: 'tp-1', filledQuantityAtoms: sh(10).toString(), signedQuantityAtoms: (-sh(10)).toString() },
              ]
            : [{ orderId: 'p-1', filledQuantityAtoms: sh(120).toString(), signedQuantityAtoms: sh(120).toString() }],
        trigger: {
          cycleId,
          symbols: ['NFLX'],
          observedAt: requestedAt,
          commitDeadlineAt,
          evidence: {
            portfolio: {
              purpose: JevPurpose.Manage,
              protectionIntentIds: [intentId],
              brokerState: {
                account: {
                  accountId,
                  cashMicros: '0',
                  equityMicros: '93514660000',
                  buyingPowerMicros: '0',
                  observedAt: requestedAt,
                },
                positions: [position],
                positionsObservedAt: requestedAt,
                orders: [priorOrder, priorTp, priorSl],
                ordersObservedAt: requestedAt,
                reconciliation: { reconciledAt: requestedAt },
              },
            },
          },
        } as unknown as ProtectionReleaseBasis['trigger'],
      }
      const ev = (requestId: string) => ({ requestId, status: 200, observedAt: checkedAt, contentHash: 'e'.repeat(64) })
      const read = {
        orderByClientId: () => Effect.succeed({ value: parent, evidence: ev('client') }),
        orderById: () => Effect.die(new Error('unexpected orderById')),
        orders: () => Effect.succeed({ value: [], evidence: ev('orders') }),
        positions: Effect.succeed({
          value: [
            {
              accountId,
              assetId: 'asset-NFLX',
              exchange: AssetExchange.Nasdaq,
              assetClass: AssetClass.UsEquity,
              symbol: 'NFLX',
              side: PositionSide.Long,
              quantityAtoms: sh(isPartial ? 110 : 120).toString(),
              marketValueMicros: (BigInt(isPartial ? 110 : 120) * 250_000_000n).toString(),
              costBasisMicros: (BigInt(isPartial ? 110 : 120) * 250_000_000n).toString(),
              unrealizedPnlMicros: '0',
              averageEntryPriceMicros: '250000000',
              marketPriceMicros: '250000000',
              observedAt: checkedAt,
            } satisfies BrokerPosition,
          ],
          evidence: ev('positions'),
        }),
        account: Effect.succeed({
          value: {
            id: accountId,
            status: 'ACTIVE',
            currency: 'USD',
            cashMicros: '0',
            cashReportingQuantumMicros: '10000',
            cryptoStatus: null,
            cryptoFeeTier: null,
            equityMicros: '93514660000',
            buyingPowerMicros: '0',
            lastEquityMicros: '93514660000',
            nonMarginableBuyingPowerMicros: '0',
            accountBlocked: false,
            tradingBlocked: false,
            tradeSuspendedByUser: false,
            shortingEnabled: true,
            observedAt: checkedAt,
          },
          evidence: ev('account'),
        }),
      } as unknown as Parameters<typeof readProtectionRelease>[0]
      return { basis, read }
    }

    const runRelease = (mode: 'gtc-leg' | 'racing-fill' | 'standalone-gtc' | 'late-filled-at' | 'valid-filled-at') => {
      const { basis, read } = makeBasisAndRead(mode)
      return Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse(checkedAt))
          return yield* readProtectionRelease(read, basis, 60_000)
        }).pipe(Effect.provide(TestClock.layer())),
      )
    }

    expect(await runRelease('gtc-leg')).toEqual({ _tag: 'Unproven', reason: 'broker-group' })
    expect(await runRelease('racing-fill')).toEqual({ _tag: 'Unproven', reason: 'changed-group' })
    expect(await runRelease('standalone-gtc')).toEqual({ _tag: 'Unproven', reason: 'cancel-binding' })
    expect(await runRelease('late-filled-at')).toEqual({ _tag: 'Unproven', reason: 'changed-group' })
    expect(await runRelease('valid-filled-at')).toMatchObject({ _tag: 'VerifiedProtectionRelease' })
  })
})
