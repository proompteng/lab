import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { persistIntradayRecordRows } from '../market-data/intraday/verification'
import { OrderSide } from '../execution/contracts'
import { decideJevExit, JevExitReason } from '../jev/exit'
import { nativeJevFixture } from '../jev/native.test-support'
import { decodeJevPortfolio, JevPurpose, jevManagedExitPlan } from '../jev/portfolio'
import { jevPricingQuery } from '../jev/runtime'
import { shortNativeEntryFixture } from '../jev/short-entry.test-support'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw } from '../testing/streaming-market-fixture'
import {
  armedNativeProtectionRequiresStopCancellation,
  decidePositionProtection,
} from '../execution/position-protection'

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
