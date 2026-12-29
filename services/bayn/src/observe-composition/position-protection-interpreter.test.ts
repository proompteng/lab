import { describe, expect, test } from 'bun:test'
import { Effect, Option, Result } from 'effect'
import { TestClock } from 'effect/testing'

import { canonicalHashV1Result } from '../hash'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { persistIntradayRecordRows } from '../market-data/intraday/verification'
import { IntentState, OrderSide, OrderStatus, OrderType, TimeInForce, type Order } from '../execution/contracts'
import type { StoredIntent } from '../execution/intents/domain'
import { makeV8PaperExecutionRiskPolicy } from '../execution/risk-policy'
import { decideJevExit, JevExitReason } from '../jev/exit'
import { jevPositionExitPolicy } from '../jev/exit-policy'
import { nativeJevFixture } from '../jev/native.test-support'
import { decodeJevPortfolio, JevPositionStore, JevPurpose, jevManagedExitPlan } from '../jev/portfolio'
import { candidateJevProtocolV60Document, decodeJevProtocol } from '../jev/protocol'
import { jevPricingQuery } from '../jev/runtime'
import { shortNativeEntryFixture } from '../jev/short-entry.test-support'
import { quantityScale } from '../quantity'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { withFixtureIntentStore, withFixtureMutationStore } from '../testing/execution-stores.test-support'
import { fixtureRuntime } from '../testing/runtime-fixtures'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import {
  armedNativeProtectionRequiresStopCancellation,
  decidePositionProtection,
} from '../execution/position-protection'

import { buildJevV7Fixture } from './jev-v7-protection.test-support'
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
    }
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
                      evidence: { requestId: 'cancel', status: 204, contentHash: 'c'.repeat(64), observedAt: fx.baseAt },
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
          latest: () => Effect.succeed(undefined),
        }),
        Effect.provideService(JevPositionStore, {
          read: () => Effect.succeed(portfolio),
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
