import { describe, expect, test } from 'bun:test'
import { Effect, Layer, Option, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { CycleState } from '../cycle/model'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { retryableOperationalError } from '../errors'
import { OrderSide, OrderStatus, OrderType, TimeInForce } from '../execution/contracts'
import { decidePositionProtection, type ProtectionOrderState } from '../execution/position-protection'
import {
  defaultBaynFeatureFlags,
  formatRecordedEntryFeatureFlags,
  resolveBaynFeatureFlagsOverride,
} from '../feature-flags'
import {
  IntradaySnapshotFailure,
  IntradaySnapshotPurpose,
  type IntradayMarketDataService,
} from '../market-data/intraday/model'
import { regularEquitySessions } from '../market-hours'
import { CandidateObservationStore } from '../observe-composition/candidate-observation'
import { quantityScale } from '../quantity'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { entryCapacity } from './entry-capacity'
import { decideJevExit, jevBasketExitReason, JevExitReason, JevExitTargetSchema, xenonExitCheckpoint } from './exit'
import { nativeJevFixture } from './native.test-support'
import { makeJevEntryQuery } from './observation-query'
import { decodeJevPortfolio, JevPositionStore, JevPurpose } from './portfolio'
import {
  candidateJevProtocolV55Document,
  candidateJevProtocolV58Document,
  candidateJevProtocolV59Document,
  candidateJevProtocolV60Document,
  decodeJevProtocol,
} from './protocol'
import {
  evaluateJevPositionManagement,
  jevBreadthRegimeQuery,
  jevPricingQuery,
  loadNativeEntryObservation,
} from './runtime'
import { v52CandidateSymbols } from './v47-equity-policy'
import { selectFundedXenonBasket } from './xenon-basket'
import { evaluateXenonPlanWithFullBasket, originatingXenonDecisionMinute, xenonOrders } from './xenon-signals'

const v58 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV58Document))
const v59 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV59Document))
const v60 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV60Document))
const { calendar, sessionDate } = streamingFixtureRequest()
const session = regularEquitySessions(calendar).find((day) => day.date === sessionDate)!
const at = (minute: number, seconds = 2) =>
  new Date(Date.parse(session.openAt) + minute * 60_000 + seconds * 1000).toISOString()

const history = Array.from({ length: 10 }, (_, index) => ({
  sessionDate: new Date(Date.parse('2026-08-03T00:00:00Z') + (index + Math.floor(index / 5) * 2) * 86_400_000)
    .toISOString()
    .slice(0, 10) as `${number}-${number}-${number}`,
  symbols: Object.fromEntries(
    v60.candidateSymbols.map((symbol) => [symbol, { close: 100, rangeBps: 200, volume: 50_000 }]),
  ),
}))

type HeldSpec = {
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly shares?: bigint
}

const makeManagedF3Portfolio = (input: {
  readonly minute: number
  readonly symbol: string
  readonly held: readonly HeldSpec[]
  readonly protocol?: typeof v60 | typeof v59 | typeof v58
  readonly tag?: 'F3_W1A_L' | 'F3_W1A_S'
  readonly sourceEnd?: number
  readonly fillMinute?: number
  readonly seconds?: number
  readonly equityMicros?: string
  readonly buyingPowerMicros?: string
  readonly purpose?: JevPurpose
  readonly xenonOpeningEntryOnly?: boolean
  readonly isolatedStopOnly?: boolean
  readonly marketPriceMicros?: string
}) => {
  const protocol = input.protocol ?? v60
  const observedAt = at(input.minute, input.seconds ?? 2)
  const sourceEnd = input.sourceEnd ?? 2
  const fillMinute = input.fillMinute ?? sourceEnd
  const tag = input.tag ?? 'F3_W1A_L'
  const fixture = nativeJevFixture(JevPurpose.Manage, observedAt, 'paper', candidateJevProtocolV60Document)
  const original = fixture.portfolio
  if (original.purpose !== JevPurpose.Manage) throw new Error('Expected managed fixture')
  const base = original.exitPolicy.plans['AAPL']
  if (base?.schemaVersion !== 'bayn.jev-funded-exit-plan.v4') throw new Error('Expected funded long plan')
  const managedSpec = input.held.find((spec) => spec.symbol === input.symbol) ?? {
    symbol: input.symbol,
    side: 'LONG' as const,
  }
  const isShort = managedSpec.side === 'SHORT'
  const basePlan = {
    ...base,
    levels: {
      ...base.levels,
      symbol: input.symbol,
      source: { setup: 'XENON_V2D' as const, tag, targetBasis: 'PROTECTIVE_BRACKET' as const },
      sourceStartAt: session.openAt,
      sourceEndAt: at(sourceEnd, 0),
      maximumHoldingMinutes: 119,
    },
  }
  const plan = isShort
    ? (() => {
        const { maximumEntryPriceMicros: _price, ...levels } = basePlan.levels
        return {
          schemaVersion: 'bayn.jev-short-funded-exit-plan.v1' as const,
          levels: {
            ...levels,
            schemaVersion: 'bayn.jev-short-strategy-exit-plan.v1' as const,
            positionSide: 'SHORT' as const,
            minimumEntryPriceMicros: '99000000',
            stopPriceMicros: '110000000',
            stopLimitPriceMicros: '111000000',
            profitLimitPriceMicros: '90000000',
          },
          maximumQuantityAtoms: base.maximumQuantityAtoms,
          collateralMicros: '500000000',
          saleNetProceedsMicros: '500000000',
          estimatedStopPnlMicros: '-50000000',
          estimatedTargetPnlMicros: '50000000',
        }
      })()
    : basePlan
  const state = original.brokerState
  const templatePos = state.positions[0]!
  const templateQtyAbs =
    BigInt(templatePos.quantityAtoms) < 0n ? -BigInt(templatePos.quantityAtoms) : BigInt(templatePos.quantityAtoms)
  const orders = input.isolatedStopOnly
    ? [
        {
          ...state.orders[0]!,
          symbol: input.symbol,
          side: isShort ? OrderSide.Sell : OrderSide.Buy,
        },
        {
          ...state.orders[0]!,
          brokerOrderId: 'isolated-stop',
          clientOrderId: 'isolated-stop-client',
          symbol: input.symbol,
          side: isShort ? OrderSide.Buy : OrderSide.Sell,
          orderType: OrderType.StopLimit,
          timeInForce: TimeInForce.Day,
          stopPriceMicros: plan.levels.stopPriceMicros,
          limitPriceMicros: plan.levels.stopLimitPriceMicros,
          quantityAtoms: templateQtyAbs.toString(),
          filledQuantityAtoms: '0',
          status: OrderStatus.New,
        },
      ]
    : state.orders.map((order) => ({
        ...order,
        symbol: input.symbol,
        side: isShort ? OrderSide.Sell : OrderSide.Buy,
      }))
  const positions = input.held.map((spec) => {
    const qtyAbs = spec.symbol === input.symbol ? templateQtyAbs : (spec.shares ?? 100n) * quantityScale
    const qty = spec.side === 'SHORT' ? -qtyAbs : qtyAbs
    if (spec.symbol === input.symbol && !isShort && input.marketPriceMicros === undefined) {
      return { ...templatePos, symbol: spec.symbol }
    }
    const priceMicros = BigInt(input.marketPriceMicros ?? '100000000')
    const marketValue = (qty * priceMicros) / quantityScale
    return {
      ...templatePos,
      symbol: spec.symbol,
      quantityAtoms: qty.toString(),
      marketPriceMicros: priceMicros.toString(),
      marketValueMicros: marketValue.toString(),
      costBasisMicros: ((qty * 100_000_000n) / quantityScale).toString(),
      averageEntryPriceMicros: '100000000',
      unrealizedPnlMicros: ((qty * (priceMicros - 100_000_000n)) / quantityScale).toString(),
    }
  })
  const account = {
    ...state.account,
    ...(input.equityMicros === undefined ? {} : { equityMicros: input.equityMicros }),
    ...(input.buyingPowerMicros === undefined ? {} : { buyingPowerMicros: input.buyingPowerMicros }),
  }
  const nextState = { ...state, account, positions, orders }
  const hash = Result.getOrThrow(reconciledStateHash(nextState))
  const entryFills = original.entryFills.map((fill) => ({
    ...fill,
    symbol: input.symbol,
    side: isShort ? OrderSide.Sell : OrderSide.Buy,
    occurredAt: at(fillMinute, 40),
  }))
  const basePortfolio = {
    ...original,
    concurrentDisjointPositions: true as const,
    ...(input.xenonOpeningEntryOnly ? { xenonOpeningEntryOnly: true as const } : {}),
    ...(input.isolatedStopOnly ? { protectionIntentIds: [orders[0]!.intentId] } : {}),
    brokerState: {
      ...nextState,
      reconciliation: { ...state.reconciliation, expectedHash: hash, observedHash: hash },
    },
    xenonHistory: history,
    entryFills,
    exitPolicy: {
      ...original.exitPolicy,
      maximumHoldingMinutes: protocol.maximumHoldingMinutes,
      plans: { [input.symbol]: plan },
    },
  }
  const portfolio = Result.getOrThrow(decodeJevPortfolio(basePortfolio))
  if (portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
  return { fixture, plan, portfolio, observedAt, protocol }
}

const makeBreadthSnapshot = (input: {
  readonly fixture: ReturnType<typeof nativeJevFixture>
  readonly protocol: typeof v60 | typeof v59 | typeof v58
  readonly observedAt: string
  readonly bar0CloseBySymbol?: Readonly<Record<string, number>>
  readonly driftUp?: boolean
  readonly barOverride?: (bar: ReturnType<typeof makeIntradayMomentumTestSnapshot>['bars'][number]) => number
  readonly barFilter?: (bar: ReturnType<typeof makeIntradayMomentumTestSnapshot>['bars'][number]) => boolean
}) => {
  const q = Result.getOrThrow(jevBreadthRegimeQuery(input.fixture.draft, input.protocol, calendar, input.observedAt))
  const raw = makeIntradayMomentumTestSnapshot(input.protocol, { ...q, archiveWatermarks: [] })
  const bars = raw.bars
    .filter((bar) => (input.barFilter === undefined ? true : input.barFilter(bar)))
    .map((bar) => {
      const close = input.barOverride
        ? input.barOverride(bar)
        : bar.eventAt === session.openAt
          ? (input.bar0CloseBySymbol?.[bar.symbol] ?? 100.0)
          : input.driftUp === false
            ? 99.4
            : 100.6
      const open = bar.eventAt === session.openAt ? 100.0 : close
      return {
        ...bar,
        open,
        close,
        high: Math.max(bar.high, open, close),
        low: Math.min(bar.low, open, close),
      }
    })
  return streamingFixtureFromRaw({ ...raw, bars }, q).snapshot
}

const makePricingSnapshot = (
  fixture: ReturnType<typeof nativeJevFixture>,
  protocol: typeof v60 | typeof v59 | typeof v58,
  observedAt: string,
  symbol: string,
  bidOverride?: number,
  askOverride?: number,
  quoteAgeMs?: number,
) => {
  const pricingQuery = Result.getOrThrow(
    jevPricingQuery(fixture.draft, protocol, calendar, observedAt, [symbol], IntradaySnapshotPurpose.Liquidation),
  )
  const raw = makeIntradayMomentumTestSnapshot(protocol, { ...pricingQuery, archiveWatermarks: [] })
  const effectiveAsk = askOverride ?? (bidOverride === undefined ? undefined : bidOverride + 0.1)
  const staleAt = quoteAgeMs === undefined ? undefined : new Date(Date.parse(observedAt) - quoteAgeMs).toISOString()
  const customized =
    bidOverride === undefined && effectiveAsk === undefined && staleAt === undefined
      ? raw
      : {
          ...raw,
          quotes: raw.quotes.map((quote) =>
            quote.symbol === symbol
              ? {
                  ...quote,
                  ...(bidOverride === undefined ? {} : { bidPrice: bidOverride }),
                  ...(effectiveAsk === undefined ? {} : { askPrice: effectiveAsk }),
                  ...(staleAt === undefined ? {} : { eventAt: staleAt, ingestedAt: staleAt }),
                }
              : quote,
          ),
          latestQuotes: {
            ...raw.latestQuotes,
            [symbol]: {
              ...raw.latestQuotes[symbol]!,
              ...(bidOverride === undefined ? {} : { bidPrice: bidOverride }),
              ...(effectiveAsk === undefined ? {} : { askPrice: effectiveAsk }),
              ...(staleAt === undefined ? {} : { eventAt: staleAt, ingestedAt: staleAt }),
            },
          },
        }
  return streamingFixtureFromRaw(customized, pricingQuery).snapshot
}

const runManagement = (input: {
  readonly fixture: ReturnType<typeof nativeJevFixture>
  readonly portfolio: ReturnType<typeof makeManagedF3Portfolio>['portfolio']
  readonly protocol: typeof v60 | typeof v59 | typeof v58
  readonly observedAt: string
  readonly symbol: string
  readonly marketData: IntradayMarketDataService
}) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(input.observedAt))
      return yield* evaluateJevPositionManagement({
        cycle: {
          ...input.fixture.draft,
          state: CycleState.Active,
          bindings: { decisionHash: input.portfolio.entryDecisionHash },
          stateVersion: 1,
          createdAt: input.observedAt,
          updatedAt: input.observedAt,
        },
        entryDecisionHash: input.portfolio.entryDecisionHash,
        authorityGenerationHash: '1'.repeat(64),
        protocol: input.protocol,
        calendar,
        brokerState: input.portfolio.brokerState,
        symbol: input.symbol,
        marketData: input.marketData,
      })
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(JevPositionStore, { read: () => Effect.succeed(input.portfolio) }),
          TestClock.layer(),
        ),
      ),
    ),
  )

describe('V60 F3 morning rebalance boundaries and drop selection', () => {
  test('respects exact minute boundaries: m=28 holds, m=29 drops only weakest opposite leg, m=37 post-restart replays [open, open+30m)', async () => {
    const bar0CloseBySymbol: Record<string, number> = {
      AAPL: 100.5, // frozen F3_W1A_L #1 (stronger)
      NVDA: 100.2, // frozen F3_W1A_L #2 (weaker -> must drop when dAm = -1)
      TSLA: 99.6, // frozen F3_W1A_S #1
      META: 99.5, // frozen F3_W1A_S #2
    }
    const held: readonly HeldSpec[] = [
      { symbol: 'AAPL', side: 'LONG' },
      { symbol: 'NVDA', side: 'LONG' },
      { symbol: 'TSLA', side: 'SHORT' },
      { symbol: 'META', side: 'SHORT' },
    ]

    // m=28: no rebalance checkpoint yet
    const m28 = makeManagedF3Portfolio({ minute: 29, symbol: 'NVDA', held })
    expect(xenonExitCheckpoint(v60, m28.plan, calendar, sessionDate, m28.observedAt, m28.portfolio)).toBeUndefined()

    // m=29: drops ONLY NVDA (weakest LONG), NOT AAPL, TSLA, or META
    for (const spec of held) {
      const m29 = makeManagedF3Portfolio({
        minute: 30,
        symbol: spec.symbol,
        held,
        tag: spec.side === 'SHORT' ? 'F3_W1A_S' : 'F3_W1A_L',
      })
      const breadth = makeBreadthSnapshot({
        fixture: m29.fixture,
        protocol: v60,
        observedAt: m29.observedAt,
        bar0CloseBySymbol,
        driftUp: true, // mktEr > 0 => dAm = -1 (drop weakest LONG)
      })
      const reason = Result.getOrThrow(jevBasketExitReason(v60, m29.plan, m29.portfolio, breadth))
      expect(reason).toBe(spec.symbol === 'NVDA' ? JevExitReason.XenonRebalance : undefined)
    }

    // m=30..31 grace & m=32 expiry window check
    expect(originatingXenonDecisionMinute(29, 2, v60, 390)).toBe(29)
    expect(originatingXenonDecisionMinute(30, 2, v60, 390)).toBe(29)
    expect(originatingXenonDecisionMinute(31, 2, v60, 390)).toBe(29)
    expect(originatingXenonDecisionMinute(32, 2, v60, 390)).toBeNull()

    // m=37 post-restart: still emits XenonRebalance for NVDA replaying [open, open+30m) and rejects post-m30 fills
    const m37 = makeManagedF3Portfolio({ minute: 38, symbol: 'NVDA', held })
    const breadth37 = makeBreadthSnapshot({
      fixture: m37.fixture,
      protocol: v60,
      observedAt: m37.observedAt,
      barOverride: (bar) =>
        bar.eventAt === session.openAt
          ? (bar0CloseBySymbol[bar.symbol] ?? 100.0)
          : bar.eventAt >= at(30, 0)
            ? 99.0 // post-cutoff collapse must be ignored
            : 100.6,
    })
    const pricing37 = makePricingSnapshot(m37.fixture, v60, m37.observedAt, 'NVDA')
    const out37 = await runManagement({
      fixture: m37.fixture,
      portfolio: m37.portfolio,
      protocol: v60,
      observedAt: m37.observedAt,
      symbol: 'NVDA',
      marketData: {
        check: Effect.void,
        loadSnapshot: (q) =>
          Effect.succeed(q.purpose === IntradaySnapshotPurpose.BreadthRegime ? breadth37 : pricing37),
        verifyReference: () => Effect.die('unused'),
      },
    })
    expect(out37._tag).toBe('Exit')
    if (out37._tag !== 'Exit') throw new Error('Expected overdue XenonRebalance exit')
    expect(out37.target.reason).toBe(JevExitReason.XenonRebalance)
    expect(Result.getOrThrow(Schema.decodeUnknownResult(JevExitTargetSchema)(out37.target))).toEqual(out37.target)

    const lateFillPortfolio = {
      ...m37.portfolio,
      entryFills: m37.portfolio.entryFills.map((fill) => ({ ...fill, occurredAt: at(31, 0) })),
    }
    expect(Result.isFailure(decideJevExit({ ...out37.target.evidence, portfolio: lateFillPortfolio }))).toBe(true)
  })

  test('V60 uses bar0Sc fallback for non-frozen F3_W1A replacement leg (COHR stronger than NVDA) while preserving V58/V59', () => {
    // COHR has baseHalfSpreadBps=2.5 > maxF3HalfSpreadBps=2.05, so frozen onBar(1) omits COHR from w1aScores.
    // Under live V60 observed ranking, COHR enters LONG with the highest bar0Sc (+1.5 range).
    const bar0CloseBySymbol = {
      COHR: 101.2, // strongest bar0Sc, NOT in frozen w1aScores
      AAPL: 100.5, // frozen F3_W1A_L #1
      NVDA: 100.2, // frozen F3_W1A_L #2 (WEAKER than COHR -> must be dropped!)
      TSLA: 99.6,
      META: 99.5,
    }
    const held: readonly HeldSpec[] = [
      { symbol: 'COHR', side: 'LONG' },
      { symbol: 'NVDA', side: 'LONG' },
      { symbol: 'TSLA', side: 'SHORT' },
      { symbol: 'META', side: 'SHORT' },
    ]
    const cohrV60 = makeManagedF3Portfolio({ minute: 30, symbol: 'COHR', held, protocol: v60 })
    const nvdaV60 = makeManagedF3Portfolio({ minute: 30, symbol: 'NVDA', held, protocol: v60 })
    const breadthV60 = makeBreadthSnapshot({
      fixture: cohrV60.fixture,
      protocol: v60,
      observedAt: cohrV60.observedAt,
      bar0CloseBySymbol,
      driftUp: true,
    })

    // V60 MUST keep COHR (stronger bar0Sc) and drop NVDA (weaker bar0Sc).
    expect(Result.getOrThrow(jevBasketExitReason(v60, cohrV60.plan, cohrV60.portfolio, breadthV60))).toBeUndefined()
    expect(Result.getOrThrow(jevBasketExitReason(v60, nvdaV60.plan, nvdaV60.portfolio, breadthV60))).toBe(
      JevExitReason.XenonRebalance,
    )

    // V58 and V59 historical replay keep legacy bars-only behavior (missing from w1aScores => score 0.0 => drops COHR).
    for (const legacyProtocol of [v58, v59] as const) {
      const cohrLegacy = makeManagedF3Portfolio({ minute: 30, symbol: 'COHR', held, protocol: legacyProtocol })
      const nvdaLegacy = makeManagedF3Portfolio({ minute: 30, symbol: 'NVDA', held, protocol: legacyProtocol })
      const breadthLegacy = makeBreadthSnapshot({
        fixture: cohrLegacy.fixture,
        protocol: legacyProtocol,
        observedAt: cohrLegacy.observedAt,
        bar0CloseBySymbol,
        driftUp: true,
      })
      expect(
        Result.getOrThrow(jevBasketExitReason(legacyProtocol, cohrLegacy.plan, cohrLegacy.portfolio, breadthLegacy)),
      ).toBe(JevExitReason.XenonRebalance)
      expect(
        Result.getOrThrow(jevBasketExitReason(legacyProtocol, nvdaLegacy.plan, nvdaLegacy.portfolio, breadthLegacy)),
      ).toBeUndefined()
    }
  })

  test('V60 drop selection is invariant to brokerState.positions order on tied non-frozen opposite legs', () => {
    // Both COHR and MRVL have baseHalfSpreadBps=2.5 > 2.05 (neither in w1aScores) and identical bar0 returns.
    const bar0CloseBySymbol = {
      COHR: 100.8,
      MRVL: 100.8,
      AAPL: 100.4,
      NVDA: 100.2,
      TSLA: 99.6,
      META: 99.5,
    }
    const orderA: readonly HeldSpec[] = [
      { symbol: 'COHR', side: 'LONG' },
      { symbol: 'MRVL', side: 'LONG' },
      { symbol: 'TSLA', side: 'SHORT' },
      { symbol: 'META', side: 'SHORT' },
    ]
    const orderB: readonly HeldSpec[] = [
      { symbol: 'MRVL', side: 'LONG' },
      { symbol: 'COHR', side: 'LONG' },
      { symbol: 'TSLA', side: 'SHORT' },
      { symbol: 'META', side: 'SHORT' },
    ]
    const dropsFor = (held: readonly HeldSpec[]) =>
      ['COHR', 'MRVL'].filter((symbol) => {
        const m = makeManagedF3Portfolio({ minute: 30, symbol, held, protocol: v60 })
        const breadth = makeBreadthSnapshot({
          fixture: m.fixture,
          protocol: v60,
          observedAt: m.observedAt,
          bar0CloseBySymbol,
          driftUp: true,
        })
        return (
          Result.getOrThrow(jevBasketExitReason(v60, m.plan, m.portfolio, breadth)) === JevExitReason.XenonRebalance
        )
      })
    const dropsA = dropsFor(orderA)
    const dropsB = dropsFor(orderB)
    expect(dropsA).toHaveLength(1)
    expect(dropsB).toEqual(dropsA)
  })
})

describe('V60 F3 pending breadth, short-circuit, and preemption', () => {
  test('pending breadth with sameSideHeldCount >= 2 waits with readiness (not JEV_POSITION_HELD) and keeps hold deadlines', async () => {
    const held: readonly HeldSpec[] = [
      { symbol: 'AAPL', side: 'LONG' },
      { symbol: 'NVDA', side: 'LONG' },
      { symbol: 'TSLA', side: 'SHORT' },
    ]
    const m = makeManagedF3Portfolio({ minute: 30, symbol: 'NVDA', held, protocol: v60 })
    const pricing = makePricingSnapshot(m.fixture, v60, m.observedAt, 'NVDA')
    let breadthReads = 0
    const result = await runManagement({
      fixture: m.fixture,
      portfolio: m.portfolio,
      protocol: v60,
      observedAt: m.observedAt,
      symbol: 'NVDA',
      marketData: {
        check: Effect.void,
        loadSnapshot: (q) => {
          if (q.purpose === IntradaySnapshotPurpose.BreadthRegime) {
            breadthReads += 1
            return Effect.fail(
              retryableOperationalError({
                component: 'market-data',
                operation: 'load-snapshot',
                message: 'breadth snapshot not ready',
                cause: new IntradaySnapshotFailure({ reason: 'not-ready', message: 'breadth not ready' }),
              }),
            )
          }
          return Effect.succeed(pricing)
        },
        verifyReference: () => Effect.die('unused'),
      },
    })
    expect(breadthReads).toBe(1)
    expect(result).toMatchObject({
      _tag: 'Wait',
      details: {
        readiness: { reason: DecisionReadinessReason.SnapshotStale },
        maximumHoldExitAt: at(121, 10),
        maximumHoldDueAt: at(121, 40),
        maximumHoldEvaluatedAt: at(30, 2),
      },
    })
    expect(result._tag === 'Wait' && result.details.waitReason).toBeUndefined()
  })

  test('sameSideHeldCount < 2 skips BreadthRegime load and returns JEV_POSITION_HELD immediately', async () => {
    const workingPair: readonly HeldSpec[] = [
      { symbol: 'AAPL', side: 'LONG' },
      { symbol: 'TSLA', side: 'SHORT' },
    ]
    const m = makeManagedF3Portfolio({ minute: 30, symbol: 'AAPL', held: workingPair, protocol: v60 })
    const pricing = makePricingSnapshot(m.fixture, v60, m.observedAt, 'AAPL')
    const result = await runManagement({
      fixture: m.fixture,
      portfolio: m.portfolio,
      protocol: v60,
      observedAt: m.observedAt,
      symbol: 'AAPL',
      marketData: {
        check: Effect.void,
        loadSnapshot: (q) =>
          q.purpose === IntradaySnapshotPurpose.BreadthRegime
            ? Effect.die('Must not load BreadthRegime when sameSideHeldCount < 2')
            : Effect.succeed(pricing),
        verifyReference: () => Effect.die('unused'),
      },
    })
    expect(result).toMatchObject({
      _tag: 'Wait',
      details: { waitReason: 'JEV_POSITION_HELD' },
    })
  })

  test('ProtectiveStop and MaximumHold preempt XenonRebalance even when BreadthRegime is pending', async () => {
    const held: readonly HeldSpec[] = [
      { symbol: 'AAPL', side: 'LONG' },
      { symbol: 'NVDA', side: 'LONG' },
      { symbol: 'TSLA', side: 'SHORT' },
    ]
    const mStop = makeManagedF3Portfolio({ minute: 30, symbol: 'NVDA', held, protocol: v60 })
    const stopPrice = Number(mStop.plan.levels.stopPriceMicros) / 1_000_000
    const stoppedPricing = makePricingSnapshot(mStop.fixture, v60, mStop.observedAt, 'NVDA', stopPrice - 0.1)
    const stopRes = await runManagement({
      fixture: mStop.fixture,
      portfolio: mStop.portfolio,
      protocol: v60,
      observedAt: mStop.observedAt,
      symbol: 'NVDA',
      marketData: {
        check: Effect.void,
        loadSnapshot: (q) =>
          q.purpose === IntradaySnapshotPurpose.BreadthRegime
            ? Effect.die('ProtectiveStop must win before breadth lookup')
            : Effect.succeed(stoppedPricing),
        verifyReference: () => Effect.die('unused'),
      },
    })
    expect(stopRes._tag === 'Exit' && stopRes.target.reason).toBe(JevExitReason.ProtectiveStop)

    const mHold = makeManagedF3Portfolio({ minute: 121, seconds: 10, symbol: 'NVDA', held, protocol: v60 })
    const holdRes = await runManagement({
      fixture: mHold.fixture,
      portfolio: mHold.portfolio,
      protocol: v60,
      observedAt: mHold.observedAt,
      symbol: 'NVDA',
      marketData: {
        check: Effect.void,
        loadSnapshot: () => Effect.die('MaximumHold must bypass snapshot loading'),
        verifyReference: () => Effect.die('unused'),
      },
    })
    expect(holdRes._tag === 'Exit' && holdRes.target.reason).toBe(JevExitReason.MaximumHold)
  })
})

describe('V60 F3_W1B_ETF admission and funding gate on unsettled F3_W1B_DROP', () => {
  const makeW1bObservation = (held: readonly HeldSpec[], trending = false) => {
    const observedAt = at(30, 2)
    const entryFixture = nativeJevFixture(JevPurpose.Entry, observedAt, 'paper', candidateJevProtocolV55Document)
    const entryBase = entryFixture.portfolio
    if (entryBase.purpose !== JevPurpose.Entry) throw new Error('Expected entry fixture')
    const baseState = entryBase.brokerState
    const managePosTemplate = nativeJevFixture(JevPurpose.Manage, observedAt, 'paper', candidateJevProtocolV55Document)
      .portfolio.brokerState.positions[0]!
    const manageOrderTemplate = nativeJevFixture(
      JevPurpose.Manage,
      observedAt,
      'paper',
      candidateJevProtocolV55Document,
    ).portfolio.brokerState.orders[0]!
    const positions = held.map((spec) => {
      const shares = spec.shares ?? 100n
      const qty = spec.side === 'SHORT' ? -(shares * quantityScale) : shares * quantityScale
      const mv = (qty * 101_000_000n) / quantityScale
      return {
        ...managePosTemplate,
        symbol: spec.symbol,
        quantityAtoms: qty.toString(),
        marketPriceMicros: '101000000',
        marketValueMicros: mv.toString(),
        costBasisMicros: mv.toString(),
        averageEntryPriceMicros: '101000000',
        unrealizedPnlMicros: '0',
      }
    })
    const orders = held.map((spec, idx) => {
      const shares = spec.shares ?? 100n
      const qty = shares * quantityScale
      const isShort = spec.side === 'SHORT'
      return {
        ...manageOrderTemplate,
        brokerOrderId: `stop-${idx}`,
        clientOrderId: `stop-c-${idx}`,
        intentId: (idx + 1).toString(16).padStart(64, '0'),
        symbol: spec.symbol,
        side: isShort ? OrderSide.Buy : OrderSide.Sell,
        orderType: OrderType.StopLimit,
        timeInForce: TimeInForce.Day,
        quantityAtoms: qty.toString(),
        filledQuantityAtoms: '0',
        stopPriceMicros: isShort ? '104000000' : '98000000',
        limitPriceMicros: isShort ? '104250000' : '97750000',
        status: OrderStatus.New,
      }
    })
    const rawState = {
      ...baseState,
      account: {
        ...baseState.account,
        equityMicros: '100000000000',
        cashMicros: '100000000000',
        buyingPowerMicros: '400000000000',
        observedAt,
      },
      positions,
      orders,
      positionsObservedAt: observedAt,
      ordersObservedAt: observedAt,
    }
    const recHash = Result.getOrThrow(reconciledStateHash(rawState))
    const portfolio = Result.getOrThrow(
      decodeJevPortfolio({
        ...entryBase,
        concurrentDisjointPositions: true as const,
        brokerState: {
          ...rawState,
          reconciliation: {
            ...baseState.reconciliation,
            reconciledAt: observedAt,
            expectedHash: recHash,
            observedHash: recHash,
          },
        },
      }),
    )
    const entryQuery = makeJevEntryQuery({
      protocol: v60,
      calendar,
      sessionDate,
      observedAtMs: Date.parse(observedAt),
      candidates: v60.candidateSymbols,
    })
    const raw = makeIntradayMomentumTestSnapshot(v60, { ...entryQuery, archiveWatermarks: [] })
    const rawBars = raw.bars.map((bar) => {
      const i = v52CandidateSymbols.indexOf(bar.symbol as (typeof v52CandidateSymbols)[number])
      const index = Math.round((Date.parse(bar.eventAt) - Date.parse(session.openAt)) / 60_000)
      const close = trending
        ? 100 + (index >= 29 ? 1.5 : index >= 1 ? 0.5 : 0.1)
        : index === 0
          ? 100 + Math.max(0, i) / 100
          : 101
      const open = index === 0 ? 100 : Math.min(close, 100)
      return {
        ...bar,
        open,
        close,
        high: Math.max(open, close) + 0.05,
        low: Math.min(open, close) - 0.05,
        volume: 50_000,
      }
    })
    const rawQuotes = raw.quotes.map((quote) => ({
      ...quote,
      bidPrice: 100.99,
      askPrice: 101.01,
      bidSize: 500,
      askSize: 500,
      eventAt: at(30, 1),
      ingestedAt: at(30, 1),
    }))
    const snapshot = streamingFixtureFromRaw(
      {
        ...raw,
        bars: rawBars,
        quotes: rawQuotes,
      },
      entryQuery,
    ).snapshot
    const w1bHistory = history.map((day, idx) => ({
      ...day,
      symbols: Object.fromEntries(
        v52CandidateSymbols.map((symbol) => [
          symbol,
          { close: trending ? 91 + idx : 100, rangeBps: 200, volume: symbol === 'QQQ' ? 20_000 : 10_000 },
        ]),
      ),
    }))
    return {
      observation: {
        protocol: v60,
        snapshot,
        portfolio,
        xenonHistory: w1bHistory,
      },
      observedAt,
      snapshot,
      portfolio,
      w1bHistory,
    }
  }

  test('unsettled F3_W1B_DROP blocks loadNativeEntryObservation before eligibility/record and blocks selectFundedXenonBasket', async () => {
    // On this F3 fixture, mktEr > 0 => dAm = -1 => drops weakest LONG from the 2 held LONGs.
    const opening = Result.getOrThrow(
      xenonOrders({
        snapshot: makeW1bObservation([], false).snapshot,
        portfolio: makeW1bObservation([], false).portfolio,
        xenonHistory: makeW1bObservation([], false).w1bHistory,
      }),
    )
    expect(opening.map((o) => o.action)).toEqual(['ENTER'])
    const w1aLongs = v52CandidateSymbols.slice(-2) // AAPL/TSLA are earlier; compute real F3_W1A from m=1
    const f3Bars = v52CandidateSymbols.flatMap((symbol, i) =>
      [0, 1, 29].map((index) => ({
        symbol,
        final: true,
        eventAt: at(index, 0),
        open: 100,
        close: index === 0 ? 100 + i / 100 : 101,
        volume: 50_000,
      })),
    )
    const m1 = Result.getOrThrow(
      xenonOrders({
        snapshot: {
          manifest: { calendar, sessionDate, rangeStartAt: session.openAt, rangeEndAt: at(2, 0) },
          bars: f3Bars,
        },
        portfolio: makeW1bObservation([], false).portfolio,
        xenonHistory: makeW1bObservation([], false).w1bHistory,
      }),
    )
    const longs = m1.filter((o) => o.action === 'ENTER' && o.side === 'LONG')
    const shorts = m1.filter((o) => o.action === 'ENTER' && o.side === 'SHORT')
    expect(longs).toHaveLength(2)
    expect(shorts).toHaveLength(2)
    expect(w1aLongs).toHaveLength(2)

    const preDropHeld: readonly HeldSpec[] = [
      { symbol: longs[0]!.symbol, side: 'LONG' },
      { symbol: longs[1]!.symbol, side: 'LONG' },
      { symbol: shorts[0]!.symbol, side: 'SHORT' },
    ]
    const w1bPending = makeW1bObservation(preDropHeld, false)
    const planPending = Result.getOrThrow(evaluateXenonPlanWithFullBasket(w1bPending.observation, { graceMinutes: 2 }))
    expect(planPending.orders.some((o) => o.action === 'EXIT' && o.tag === JevExitReason.XenonRebalance)).toBe(true)
    expect(planPending.orders.some((o) => o.action === 'ENTER' && o.tag === 'F3_W1B_ETF')).toBe(true)

    // 1) loadNativeEntryObservation must fail with DecisionPending BEFORE eligibility or CandidateObservationStore.record
    let eligibilityCalls = 0
    let recordCalls = 0
    const exit = await Effect.runPromise(
      TestClock.setTime(Date.parse(w1bPending.observedAt)).pipe(
        Effect.andThen(
          loadNativeEntryObservation(
            {
              cycleId: 'a'.repeat(64),
              authorityGenerationHash: 'b'.repeat(64),
              protocol: v60,
              portfolio: w1bPending.portfolio as never,
              xenonHistory: w1bPending.w1bHistory,
            },
            at(30, 0),
            Effect.succeed(w1bPending.snapshot),
            () =>
              Effect.sync(() => {
                eligibilityCalls += 1
                return undefined
              }),
            { calendar, sessionDate },
          ),
        ),
        Effect.result,
        Effect.provideService(CandidateObservationStore, {
          latestJevWindowEnd: () => Effect.succeed(Option.none()),
          record: () =>
            Effect.sync(() => {
              recordCalls += 1
              return undefined as never
            }),
        }),
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(Result.isFailure(exit)).toBe(true)
    if (Result.isFailure(exit)) {
      expect(exit.failure._tag).toBe('JevAwaitingEvidence')
      if (exit.failure._tag === 'JevAwaitingEvidence') {
        expect(exit.failure.readiness).toBe(DecisionReadinessReason.DecisionPending)
      }
    }
    expect(eligibilityCalls).toBe(0)
    expect(recordCalls).toBe(0)

    // 2) selectFundedXenonBasket must fail closed with selected: [] while F3_W1B_DROP is present
    const capPending = entryCapacity(w1bPending.observation as never, { featureFlags: defaultBaynFeatureFlags })
    expect(capPending).not.toBeNull()
    const basketPending = Result.getOrThrow(
      selectFundedXenonBasket(
        w1bPending.observation as never,
        capPending!,
        planPending,
        () => {
          throw new Error('Must not query Jev verdict while F3_W1B_DROP is pending')
        },
        { featureFlags: defaultBaynFeatureFlags },
      ),
    )
    expect(basketPending.selected).toEqual([])

    // 3) Once dropSym is removed, W1B plan has NO EXIT and flat control admits cleanly
    const dropSym = planPending.orders.find((o) => o.action === 'EXIT')!.symbol
    const postDropHeld = preDropHeld.filter((h) => h.symbol !== dropSym)
    const w1bReady = makeW1bObservation(postDropHeld, false)
    const planReady = Result.getOrThrow(evaluateXenonPlanWithFullBasket(w1bReady.observation, { graceMinutes: 2 }))
    expect(planReady.orders.some((o) => o.action === 'EXIT')).toBe(false)
    expect(planReady.orders.map((o) => o.tag)).toEqual(['F3_W1B_ETF'])

    // Flat control: F3 flat day admits W1B; F1 flat day suppresses W1B
    const flatF3 = makeW1bObservation([], false)
    expect(
      Result.getOrThrow(evaluateXenonPlanWithFullBasket(flatF3.observation, { graceMinutes: 2 })).orders.map(
        (o) => o.tag,
      ),
    ).toEqual(['F3_W1B_ETF'])
    const flatF1 = makeW1bObservation([], true)
    expect(Result.getOrThrow(evaluateXenonPlanWithFullBasket(flatF1.observation, { graceMinutes: 2 })).orders).toEqual(
      [],
    )
  })
})

describe('V60 30th-minute real command choice across held states, price protection, and hold bounds', () => {
  const protectionIntentId = 'f'.repeat(64)
  const defaultBar0CloseBySymbol: Record<string, number> = {
    AAPL: 100.5, // frozen F3_W1A_L #1 (stronger LONG)
    NVDA: 100.2, // frozen F3_W1A_L #2 (weaker LONG -> dropped when dAm = -1)
    TSLA: 99.6, // frozen F3_W1A_S #1 (stronger SHORT)
    META: 99.5, // frozen F3_W1A_S #2 (weaker SHORT -> dropped when dAm = +1)
  }

  const signedQtyAtoms = (
    portfolio: ReturnType<typeof makeManagedF3Portfolio>['portfolio'],
    symbol: string,
  ): bigint => {
    const pos = portfolio.brokerState.positions.find((entry) => entry.symbol === symbol)
    if (pos === undefined) throw new Error(`Missing position for ${symbol}`)
    return BigInt(pos.quantityAtoms)
  }

  const armedProtectionFor = (
    plan: ReturnType<typeof makeManagedF3Portfolio>['plan'],
    quantityAtoms: bigint,
  ): ProtectionOrderState => ({
    _tag: 'Armed',
    intentId: protectionIntentId,
    method: 'BRACKET',
    quantityAtoms: quantityAtoms < 0n ? -quantityAtoms : quantityAtoms,
    stopPriceMicros: BigInt(plan.levels.stopPriceMicros),
    stopLimitPriceMicros: BigInt(plan.levels.stopLimitPriceMicros),
    profitLimitPriceMicros: BigInt(plan.levels.profitLimitPriceMicros),
  })

  const commandFor = (
    managed: ReturnType<typeof makeManagedF3Portfolio>,
    management: Awaited<ReturnType<typeof runManagement>>,
    protection: ProtectionOrderState,
  ) => {
    const quantityAtoms = signedQtyAtoms(managed.portfolio, managed.plan.levels.symbol)
    return decidePositionProtection({
      plan: managed.plan,
      prices: managed.plan.levels,
      entry: { _tag: 'Settled' },
      quantityAtoms,
      protection,
      exitDue: false,
      ...(management._tag === 'Exit' ? { exitTarget: management.target } : {}),
      observedAt: managed.observedAt,
      regularCloseAt: session.closeAt,
    })
  }

  const evaluateLegWithBreadth = async (input: {
    readonly symbol: string
    readonly held: readonly HeldSpec[]
    readonly driftUp: boolean
    readonly bar0CloseBySymbol?: Readonly<Record<string, number>>
    readonly barOverride?: (bar: ReturnType<typeof makeIntradayMomentumTestSnapshot>['bars'][number]) => number
    readonly barFilter?: (bar: ReturnType<typeof makeIntradayMomentumTestSnapshot>['bars'][number]) => boolean
    readonly minute?: number
    readonly fillMinute?: number
    readonly seconds?: number
    readonly marketPriceMicros?: string
    readonly bidOverride?: number
    readonly askOverride?: number
    readonly forbidBreadth?: boolean
    readonly stalePricing?: boolean
    readonly xenonOpeningEntryOnly?: boolean
    readonly isolatedStopOnly?: boolean
  }) => {
    const spec = input.held.find((entry) => entry.symbol === input.symbol) ?? { symbol: input.symbol, side: 'LONG' }
    const managed = makeManagedF3Portfolio({
      minute: input.minute ?? 30,
      seconds: input.seconds ?? 2,
      symbol: input.symbol,
      held: input.held,
      tag: spec.side === 'SHORT' ? 'F3_W1A_S' : 'F3_W1A_L',
      fillMinute: input.fillMinute ?? 2,
      protocol: v60,
      ...(input.marketPriceMicros === undefined ? {} : { marketPriceMicros: input.marketPriceMicros }),
      ...(input.xenonOpeningEntryOnly ? { xenonOpeningEntryOnly: true } : {}),
      ...(input.isolatedStopOnly ? { isolatedStopOnly: true } : {}),
    })
    const breadth = makeBreadthSnapshot({
      fixture: managed.fixture,
      protocol: v60,
      observedAt: managed.observedAt,
      bar0CloseBySymbol: input.bar0CloseBySymbol ?? defaultBar0CloseBySymbol,
      driftUp: input.driftUp,
      ...(input.barOverride === undefined ? {} : { barOverride: input.barOverride }),
      ...(input.barFilter === undefined ? {} : { barFilter: input.barFilter }),
    })
    const pricing = makePricingSnapshot(
      managed.fixture,
      v60,
      managed.observedAt,
      input.symbol,
      input.bidOverride,
      input.askOverride,
      input.stalePricing ? 11_000 : undefined,
    )
    const management = await runManagement({
      fixture: managed.fixture,
      portfolio: managed.portfolio,
      protocol: v60,
      observedAt: managed.observedAt,
      symbol: input.symbol,
      marketData: {
        check: Effect.void,
        loadSnapshot: (q) => {
          if (q.purpose === IntradaySnapshotPurpose.BreadthRegime) {
            if (input.forbidBreadth) return Effect.die('BreadthRegime must not be loaded for this case')
            return Effect.succeed(breadth)
          }
          return Effect.succeed(pricing)
        },
        verifyReference: () => Effect.die('unused'),
      },
    })
    return { managed, breadth, management }
  }

  test.each([
    { label: 'mktEr > 0 (dAm = -1)', driftUp: true, dropSym: 'NVDA', expectedEtfSide: 'SHORT' as const },
    { label: 'mktEr < 0 (dAm = +1)', driftUp: false, dropSym: 'TSLA', expectedEtfSide: 'LONG' as const },
  ])(
    'fully held 4-leg pair under $label chooses exact commands and preserves hold bounds',
    async ({ driftUp, dropSym, expectedEtfSide }) => {
      const held: readonly HeldSpec[] = [
        { symbol: 'AAPL', side: 'LONG' },
        { symbol: 'NVDA', side: 'LONG' },
        { symbol: 'TSLA', side: 'SHORT' },
        { symbol: 'META', side: 'SHORT' },
      ]
      const bar0CloseBySymbol: Record<string, number> = driftUp
        ? defaultBar0CloseBySymbol
        : {
            AAPL: 100.5,
            NVDA: 100.2,
            TSLA: 99.8, // weaker SHORT (-score) -> dropped when dAm = +1
            META: 99.2, // stronger SHORT (-score) -> kept when dAm = +1
          }
      let sampleBreadth: Awaited<ReturnType<typeof evaluateLegWithBreadth>>['breadth'] | undefined
      let samplePortfolio: ReturnType<typeof makeManagedF3Portfolio>['portfolio'] | undefined
      for (const spec of held) {
        const { managed, breadth, management } = await evaluateLegWithBreadth({
          symbol: spec.symbol,
          held,
          driftUp,
          bar0CloseBySymbol,
        })
        sampleBreadth ??= breadth
        samplePortfolio ??= managed.portfolio
        const qty = signedQtyAtoms(managed.portfolio, spec.symbol)
        const armed = armedProtectionFor(managed.plan, qty)
        if (spec.symbol === dropSym) {
          expect(management._tag).toBe('Exit')
          if (management._tag !== 'Exit') throw new Error(`Expected exit for ${dropSym}`)
          expect(management.target.reason).toBe(JevExitReason.XenonRebalance)
          expect(commandFor(managed, management, armed)).toEqual({
            _tag: 'CancelProtection',
            intentId: protectionIntentId,
          })
          expect(commandFor(managed, management, { _tag: 'Absent' })).toEqual({
            _tag: 'Liquidate',
            quantityAtoms: qty < 0n ? -qty : qty,
          })
        } else {
          expect(management._tag).toBe('Wait')
          if (management._tag !== 'Wait') throw new Error(`Expected hold for ${spec.symbol}`)
          expect(management.details.waitReason).toBe('JEV_POSITION_HELD')
          expect(management.details.maximumHoldDueAt).toBe(at(121, 40))
          expect(management.details.maximumHoldExitAt).toBe(at(121, 10))
          expect(management.details.positionHold).toBeDefined()
          expect(Date.parse(management.details.positionHold!.validUntil)).toBeLessThanOrEqual(Date.parse(at(121, 10)))
          expect(commandFor(managed, management, armed)).toEqual({
            _tag: 'Wait',
            reason: 'PROTECTED',
          })
        }
      }

      const postDrop = makeManagedF3Portfolio({
        minute: 30,
        symbol: held.find((h) => h.symbol !== dropSym)!.symbol,
        held: held.filter((h) => h.symbol !== dropSym),
        protocol: v60,
      })
      const plan = Result.getOrThrow(
        evaluateXenonPlanWithFullBasket({
          protocol: v60,
          snapshot: {
            manifest: { ...sampleBreadth!.manifest, rangeEndAt: at(30, 0) },
            bars: sampleBreadth!.bars.filter((bar) => bar.eventAt < at(30, 0)),
          },
          portfolio: { ...samplePortfolio!, brokerState: postDrop.portfolio.brokerState },
          xenonHistory: history,
        }),
      )
      expect(plan.orders.some((o) => o.action === 'EXIT')).toBe(false)
      const etfOrder = plan.orders.find((o) => o.action === 'ENTER' && o.tag === 'F3_W1B_ETF')
      expect(etfOrder).toBeDefined()
      if (etfOrder?.action !== 'ENTER') throw new Error('Expected F3_W1B_ETF enter order')
      expect(etfOrder.side).toBe(expectedEtfSide)
      expect(etfOrder.maxHoldMinutes).toBeLessThanOrEqual(90)
      expect(etfOrder.maxHoldMinutes).toBe(90)
    },
  )

  test('partly filled baskets at m=29 handle 2-opp+1-dom, 2-dom+1-opp, and 1-pair partial fills', async () => {
    // 2 opposite + 1 dominant (mktEr > 0 => dAm = -1): drops weakest LONG (NVDA), holds AAPL and TSLA
    const twoOppOneDom: readonly HeldSpec[] = [
      { symbol: 'AAPL', side: 'LONG' },
      { symbol: 'NVDA', side: 'LONG' },
      { symbol: 'TSLA', side: 'SHORT' },
    ]
    for (const spec of twoOppOneDom) {
      const { managed, management } = await evaluateLegWithBreadth({
        symbol: spec.symbol,
        held: twoOppOneDom,
        driftUp: true,
      })
      const qty = signedQtyAtoms(managed.portfolio, spec.symbol)
      const armed = armedProtectionFor(managed.plan, qty)
      if (spec.symbol === 'NVDA') {
        expect(management._tag === 'Exit' && management.target.reason).toBe(JevExitReason.XenonRebalance)
        expect(commandFor(managed, management, armed)).toEqual({
          _tag: 'CancelProtection',
          intentId: protectionIntentId,
        })
        expect(commandFor(managed, management, { _tag: 'Absent' })).toEqual({
          _tag: 'Liquidate',
          quantityAtoms: qty < 0n ? -qty : qty,
        })
      } else {
        expect(management._tag).toBe('Wait')
        if (management._tag === 'Wait') {
          expect(management.details.waitReason).toBe('JEV_POSITION_HELD')
          expect(management.details.maximumHoldDueAt).toBe(at(121, 40))
          expect(management.details.maximumHoldExitAt).toBe(at(121, 10))
        }
        expect(commandFor(managed, management, armed)).toEqual({ _tag: 'Wait', reason: 'PROTECTED' })
      }
    }

    // 2 dominant + 1 opposite (mktEr > 0 => dAm = -1): no F3_W1B_DROP, all 3 legs hold, W1B emits ETF only
    const twoDomOneOpp: readonly HeldSpec[] = [
      { symbol: 'AAPL', side: 'LONG' },
      { symbol: 'TSLA', side: 'SHORT' },
      { symbol: 'META', side: 'SHORT' },
    ]
    let domOppBreadth: Awaited<ReturnType<typeof evaluateLegWithBreadth>>['breadth'] | undefined
    let domOppPortfolio: ReturnType<typeof makeManagedF3Portfolio>['portfolio'] | undefined
    for (const spec of twoDomOneOpp) {
      const { managed, breadth, management } = await evaluateLegWithBreadth({
        symbol: spec.symbol,
        held: twoDomOneOpp,
        driftUp: true,
      })
      domOppBreadth ??= breadth
      domOppPortfolio ??= managed.portfolio
      expect(management._tag).toBe('Wait')
      if (management._tag === 'Wait') {
        expect(management.details.waitReason).toBe('JEV_POSITION_HELD')
        expect(management.details.maximumHoldDueAt).toBe(at(121, 40))
        expect(management.details.maximumHoldExitAt).toBe(at(121, 10))
      }
      expect(
        commandFor(
          managed,
          management,
          armedProtectionFor(managed.plan, signedQtyAtoms(managed.portfolio, spec.symbol)),
        ),
      ).toEqual({
        _tag: 'Wait',
        reason: 'PROTECTED',
      })
    }
    const domOppPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket({
        protocol: v60,
        snapshot: {
          manifest: { ...domOppBreadth!.manifest, rangeEndAt: at(30, 0) },
          bars: domOppBreadth!.bars.filter((bar) => bar.eventAt < at(30, 0)),
        },
        portfolio: domOppPortfolio!,
        xenonHistory: history,
      }),
    )
    expect(domOppPlan.orders.map((o) => o.tag)).toEqual(['F3_W1B_ETF'])

    // 1 LONG + 1 SHORT: sameSideHeldCount < 2 skips BreadthRegime, holds both, emits ETF only
    const onePair: readonly HeldSpec[] = [
      { symbol: 'AAPL', side: 'LONG' },
      { symbol: 'TSLA', side: 'SHORT' },
    ]
    for (const spec of onePair) {
      const { managed, management } = await evaluateLegWithBreadth({
        symbol: spec.symbol,
        held: onePair,
        driftUp: true,
        forbidBreadth: true,
      })
      expect(management._tag).toBe('Wait')
      if (management._tag === 'Wait') {
        expect(management.details.waitReason).toBe('JEV_POSITION_HELD')
        expect(management.details.maximumHoldDueAt).toBe(at(121, 40))
        expect(management.details.maximumHoldExitAt).toBe(at(121, 10))
      }
      expect(
        commandFor(
          managed,
          management,
          armedProtectionFor(managed.plan, signedQtyAtoms(managed.portfolio, spec.symbol)),
        ),
      ).toEqual({
        _tag: 'Wait',
        reason: 'PROTECTED',
      })
    }
    const onePairPortfolio = makeManagedF3Portfolio({ minute: 30, symbol: 'AAPL', held: onePair, protocol: v60 })
    const onePairPlan = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket({
        protocol: v60,
        snapshot: {
          manifest: { ...domOppBreadth!.manifest, rangeEndAt: at(30, 0) },
          bars: domOppBreadth!.bars.filter((bar) => bar.eventAt < at(30, 0)),
        },
        portfolio: onePairPortfolio.portfolio,
        xenonHistory: history,
      }),
    )
    expect(onePairPlan.orders.map((o) => o.tag)).toEqual(['F3_W1B_ETF'])
  })

  test('a sparse opening drop uses the same completed paths in management and entry selection', async () => {
    const held: HeldSpec[] = [
      { symbol: 'NVDA', side: 'SHORT' },
      { symbol: 'AVGO', side: 'SHORT' },
      { symbol: 'AAPL', side: 'LONG' },
    ]
    const featureFlags = resolveBaynFeatureFlagsOverride({ xenonObservedRanking: true, xenonTripleRisk: true })
    const entryFeatureFlags = formatRecordedEntryFeatureFlags(featureFlags)
    const minute = (eventAt: string) => (Date.parse(eventAt) - Date.parse(session.openAt)) / 60_000
    const incomplete = (symbol: string) => symbol === 'COHR' || symbol === 'SMH'
    for (const { symbol } of held.filter((leg) => leg.side === 'SHORT')) {
      const managed = makeManagedF3Portfolio({ minute: 30, symbol, held, tag: 'F3_W1A_S' })
      const breadth = makeBreadthSnapshot({
        fixture: managed.fixture,
        protocol: v60,
        observedAt: managed.observedAt,
        barFilter: (bar) => !incomplete(bar.symbol) || minute(bar.eventAt) !== 15,
        barOverride: (bar) => {
          const m = minute(bar.eventAt)
          // Forward-filling even one missing bar gives two rising names enough weight to reverse the ETF direction.
          const wave = m === 29 ? 0 : m % 2 === 0 ? 0.35 : -0.35
          return incomplete(bar.symbol) ? 100 + (1.5 * (m + 1)) / 30 : 100 - (0.15 * (m + 1)) / 30 + wave
        },
      })
      const portfolio = { ...managed.portfolio, entryFeatureFlags }
      const planned = Result.getOrThrow(
        evaluateXenonPlanWithFullBasket(
          { protocol: v60, snapshot: breadth, portfolio, xenonHistory: history },
          { featureFlags },
        ),
      )
      const drop = planned.orders.find((order) => order.action === 'EXIT' && order.tag === 'F3_W1B_DROP')
      expect(drop).toBeDefined()
      expect(['AVGO', 'NVDA']).toContain(drop!.symbol)
      expect(Result.getOrThrow(jevBasketExitReason(v60, managed.plan, managed.portfolio, breadth))).toBeUndefined()
      expect(Result.getOrThrow(jevBasketExitReason(v60, managed.plan, portfolio, breadth))).toBe(
        drop!.symbol === symbol ? JevExitReason.XenonRebalance : undefined,
      )
      const pricing = makePricingSnapshot(managed.fixture, v60, managed.observedAt, symbol)
      const result = await runManagement({
        ...managed,
        portfolio,
        symbol,
        marketData: {
          check: Effect.void,
          loadSnapshot: (q) => Effect.succeed(q.purpose === IntradaySnapshotPurpose.BreadthRegime ? breadth : pricing),
          verifyReference: () => Effect.die('unused'),
        },
      })
      expect(result._tag).toBe(drop!.symbol === symbol ? 'Exit' : 'Wait')
      if (result._tag === 'Exit') {
        expect(result.target.reason).toBe(JevExitReason.XenonRebalance)
        expect(Result.getOrThrow(Schema.decodeUnknownResult(JevExitTargetSchema)(result.target))).toEqual(result.target)
        expect(
          Result.isFailure(
            Schema.decodeUnknownResult(JevExitTargetSchema)({
              ...result.target,
              evidence: { ...result.target.evidence, portfolio: managed.portfolio },
            }),
          ),
        ).toBe(true)
      }
    }
  })

  test('late fills, sparse or flat breadth, and isolated opening leg choose safe non-rebalance commands', async () => {
    const held: readonly HeldSpec[] = [
      { symbol: 'AAPL', side: 'LONG' },
      { symbol: 'NVDA', side: 'LONG' },
      { symbol: 'TSLA', side: 'SHORT' },
    ]

    // Late fill (at(30, 40) >= open + 30m) at m=31 must not emit XenonRebalance or stall on pending breadth
    const lateManaged = makeManagedF3Portfolio({
      minute: 31,
      symbol: 'NVDA',
      held,
      fillMinute: 30,
      protocol: v60,
    })
    const latePricing = makePricingSnapshot(lateManaged.fixture, v60, lateManaged.observedAt, 'NVDA')
    const lateMgmt = await runManagement({
      fixture: lateManaged.fixture,
      portfolio: lateManaged.portfolio,
      protocol: v60,
      observedAt: lateManaged.observedAt,
      symbol: 'NVDA',
      marketData: {
        check: Effect.void,
        loadSnapshot: (q) =>
          q.purpose === IntradaySnapshotPurpose.BreadthRegime
            ? Effect.fail(
                retryableOperationalError({
                  component: 'market-data',
                  operation: 'load-snapshot',
                  message: 'breadth pending',
                  cause: new IntradaySnapshotFailure({ reason: 'not-ready', message: 'pending' }),
                }),
              )
            : Effect.succeed(latePricing),
        verifyReference: () => Effect.die('unused'),
      },
    })
    expect(lateMgmt._tag).toBe('Wait')
    if (lateMgmt._tag === 'Wait') {
      expect(lateMgmt.details.waitReason).toBe('JEV_POSITION_HELD')
      expect(lateMgmt.details.maximumHoldDueAt).toBe(at(149, 40))
      expect(lateMgmt.details.maximumHoldExitAt).toBe(at(149, 10))
    }
    expect(
      commandFor(
        lateManaged,
        lateMgmt,
        armedProtectionFor(lateManaged.plan, signedQtyAtoms(lateManaged.portfolio, 'NVDA')),
      ),
    ).toEqual({ _tag: 'Wait', reason: 'PROTECTED' })

    // Sparse breadth bars (missing bar 29) and flat bars (mktEr === 0) suppress both F3_W1B_DROP and F3_W1B_ETF
    for (const opts of [
      {
        barFilter: (bar: ReturnType<typeof makeIntradayMomentumTestSnapshot>['bars'][number]) =>
          bar.eventAt !== at(29, 0),
      },
      { barOverride: () => 100.0 },
    ]) {
      const { managed, breadth, management } = await evaluateLegWithBreadth({
        symbol: 'NVDA',
        held,
        driftUp: true,
        ...opts,
      })
      expect(management._tag).toBe('Wait')
      if (management._tag === 'Wait') {
        expect(management.details.waitReason).toBe('JEV_POSITION_HELD')
        expect(management.details.maximumHoldDueAt).toBe(at(121, 40))
        expect(management.details.maximumHoldExitAt).toBe(at(121, 10))
      }
      expect(
        commandFor(managed, management, armedProtectionFor(managed.plan, signedQtyAtoms(managed.portfolio, 'NVDA'))),
      ).toEqual({ _tag: 'Wait', reason: 'PROTECTED' })
      const sparsePlan = Result.getOrThrow(
        evaluateXenonPlanWithFullBasket({
          protocol: v60,
          snapshot: {
            manifest: { ...breadth.manifest, rangeEndAt: at(30, 0) },
            bars: breadth.bars.filter((bar) => bar.eventAt < at(30, 0)),
          },
          portfolio: managed.portfolio,
          xenonHistory: history,
        }),
      )
      expect(sparsePlan.orders).toEqual([])
    }

    // Isolated unmatched opening leg prior to open+30m cutoff emits XenonUnmatchedOpening without loading BreadthRegime
    const isolated = await evaluateLegWithBreadth({
      symbol: 'AAPL',
      held: [{ symbol: 'AAPL', side: 'LONG' }],
      driftUp: true,
      minute: 29,
      forbidBreadth: true,
      xenonOpeningEntryOnly: true,
      isolatedStopOnly: true,
    })
    expect(
      xenonExitCheckpoint(
        v60,
        isolated.managed.plan,
        calendar,
        sessionDate,
        isolated.managed.observedAt,
        isolated.managed.portfolio,
      ),
    ).toBe(JevExitReason.XenonUnmatchedOpening)
    expect(isolated.management._tag).toBe('Exit')
    if (isolated.management._tag !== 'Exit') throw new Error('Expected XenonUnmatchedOpening exit')
    expect(isolated.management.target.reason).toBe(JevExitReason.XenonUnmatchedOpening)
    const isolatedQty = signedQtyAtoms(isolated.managed.portfolio, 'AAPL')
    expect(
      commandFor(isolated.managed, isolated.management, armedProtectionFor(isolated.managed.plan, isolatedQty)),
    ).toEqual({
      _tag: 'CancelProtection',
      intentId: protectionIntentId,
    })
    expect(commandFor(isolated.managed, isolated.management, { _tag: 'Absent' })).toEqual({
      _tag: 'Liquidate',
      quantityAtoms: isolatedQty,
    })
  })

  test('price protection, stale quotes, and maximum hold enforce exact priority at m=29', async () => {
    const held: readonly HeldSpec[] = [
      { symbol: 'AAPL', side: 'LONG' },
      { symbol: 'NVDA', side: 'LONG' },
      { symbol: 'TSLA', side: 'SHORT' },
    ]
    const base = makeManagedF3Portfolio({ minute: 30, symbol: 'NVDA', held, protocol: v60 })
    const stopPrice = Number(base.plan.levels.stopPriceMicros) / 1_000_000
    const profitPrice = Number(base.plan.levels.profitLimitPriceMicros) / 1_000_000

    // 1) Confirmed ProtectiveStop (bid & ask <= stop): preempts rebalance without breadth load -> CancelProtection
    const confirmedStop = await evaluateLegWithBreadth({
      symbol: 'NVDA',
      held,
      driftUp: true,
      forbidBreadth: true,
      bidOverride: stopPrice - 0.1,
      askOverride: stopPrice - 0.05,
    })
    expect(confirmedStop.management._tag).toBe('Exit')
    if (confirmedStop.management._tag !== 'Exit') throw new Error('Expected ProtectiveStop')
    expect(confirmedStop.management.target.reason).toBe(JevExitReason.ProtectiveStop)
    const nvdaQty = signedQtyAtoms(confirmedStop.managed.portfolio, 'NVDA')
    expect(
      commandFor(
        confirmedStop.managed,
        confirmedStop.management,
        armedProtectionFor(confirmedStop.managed.plan, nvdaQty),
      ),
    ).toEqual({ _tag: 'CancelProtection', intentId: protectionIntentId })

    // 2) Unconfirmed single-sided IEX stop (bid <= stop, ask > stop, broker mark > stopLimit): keeps Armed stop
    const unconfirmedStop = await evaluateLegWithBreadth({
      symbol: 'NVDA',
      held,
      driftUp: true,
      forbidBreadth: true,
      bidOverride: stopPrice - 0.1,
      askOverride: stopPrice + 0.5,
      marketPriceMicros: '100000000',
    })
    expect(unconfirmedStop.management._tag).toBe('Exit')
    if (unconfirmedStop.management._tag !== 'Exit') throw new Error('Expected ProtectiveStop')
    expect(unconfirmedStop.management.target.reason).toBe(JevExitReason.ProtectiveStop)
    expect(
      commandFor(
        unconfirmedStop.managed,
        unconfirmedStop.management,
        armedProtectionFor(unconfirmedStop.managed.plan, nvdaQty),
      ),
    ).toEqual({ _tag: 'Wait', reason: 'IEX_STOP_UNCONFIRMED' })

    // 3) ProfitTarget at m=29: preempts rebalance without breadth load -> CancelProtection / Liquidate
    const profit = await evaluateLegWithBreadth({
      symbol: 'NVDA',
      held,
      driftUp: true,
      forbidBreadth: true,
      bidOverride: profitPrice + 0.1,
      askOverride: profitPrice + 0.2,
    })
    expect(profit.management._tag).toBe('Exit')
    if (profit.management._tag !== 'Exit') throw new Error('Expected ProfitTarget')
    expect(profit.management.target.reason).toBe(JevExitReason.ProfitTarget)
    expect(commandFor(profit.managed, profit.management, armedProtectionFor(profit.managed.plan, nvdaQty))).toEqual({
      _tag: 'CancelProtection',
      intentId: protectionIntentId,
    })
    expect(commandFor(profit.managed, profit.management, { _tag: 'Absent' })).toEqual({
      _tag: 'Liquidate',
      quantityAtoms: nvdaQty,
    })

    // 4) Stale quote (11s > 10s maxQuoteAgeMs): dropSym still exits XenonRebalance; survivor waits SnapshotStale
    const staleDrop = await evaluateLegWithBreadth({
      symbol: 'NVDA',
      held,
      driftUp: true,
      seconds: 12,
      stalePricing: true,
    })
    expect(staleDrop.management._tag).toBe('Exit')
    if (staleDrop.management._tag !== 'Exit') throw new Error('Expected XenonRebalance on stale quote')
    expect(staleDrop.management.target.reason).toBe(JevExitReason.XenonRebalance)
    expect(
      commandFor(staleDrop.managed, staleDrop.management, armedProtectionFor(staleDrop.managed.plan, nvdaQty)),
    ).toEqual({
      _tag: 'CancelProtection',
      intentId: protectionIntentId,
    })
    expect(commandFor(staleDrop.managed, staleDrop.management, { _tag: 'Absent' })).toEqual({
      _tag: 'Liquidate',
      quantityAtoms: nvdaQty,
    })

    const staleSurvivor = await evaluateLegWithBreadth({
      symbol: 'AAPL',
      held,
      driftUp: true,
      seconds: 12,
      stalePricing: true,
    })
    expect(staleSurvivor.management._tag).toBe('Wait')
    if (staleSurvivor.management._tag === 'Wait') {
      expect(staleSurvivor.management.details.waitReason).toBeUndefined()
      expect(staleSurvivor.management.details.readiness?.reason).toBe(DecisionReadinessReason.SnapshotStale)
      expect(staleSurvivor.management.details.maximumHoldDueAt).toBe(at(121, 40))
      expect(staleSurvivor.management.details.maximumHoldExitAt).toBe(at(121, 10))
    }

    // 5) MaximumHold due: bypasses snapshots completely -> CancelProtection / Liquidate (zero holding extension)
    const maxHoldManaged = makeManagedF3Portfolio({ minute: 121, seconds: 10, symbol: 'AAPL', held, protocol: v60 })
    const maxHoldMgmt = await runManagement({
      fixture: maxHoldManaged.fixture,
      portfolio: maxHoldManaged.portfolio,
      protocol: v60,
      observedAt: maxHoldManaged.observedAt,
      symbol: 'AAPL',
      marketData: {
        check: Effect.void,
        loadSnapshot: () => Effect.die('MaximumHold must bypass snapshot loading'),
        verifyReference: () => Effect.die('unused'),
      },
    })
    expect(maxHoldMgmt._tag).toBe('Exit')
    if (maxHoldMgmt._tag !== 'Exit') throw new Error('Expected MaximumHold')
    expect(maxHoldMgmt.target.reason).toBe(JevExitReason.MaximumHold)
    const aaplQty = signedQtyAtoms(maxHoldManaged.portfolio, 'AAPL')
    expect(commandFor(maxHoldManaged, maxHoldMgmt, armedProtectionFor(maxHoldManaged.plan, aaplQty))).toEqual({
      _tag: 'CancelProtection',
      intentId: protectionIntentId,
    })
    expect(commandFor(maxHoldManaged, maxHoldMgmt, { _tag: 'Absent' })).toEqual({
      _tag: 'Liquidate',
      quantityAtoms: aaplQty,
    })
  })
})
