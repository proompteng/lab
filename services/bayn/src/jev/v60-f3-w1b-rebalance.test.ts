import { describe, expect, test } from 'bun:test'
import { Effect, Layer, Option, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { CycleState } from '../cycle/model'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { retryableOperationalError } from '../errors'
import { OrderSide, OrderStatus, OrderType, TimeInForce } from '../execution/contracts'
import { defaultBaynFeatureFlags } from '../feature-flags'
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
  const orders = state.orders.map((order) => ({
    ...order,
    symbol: input.symbol,
    side: isShort ? OrderSide.Sell : OrderSide.Buy,
  }))
  const templateQtyAbs =
    BigInt(templatePos.quantityAtoms) < 0n ? -BigInt(templatePos.quantityAtoms) : BigInt(templatePos.quantityAtoms)
  const positions = input.held.map((spec) => {
    const qtyAbs = spec.symbol === input.symbol ? templateQtyAbs : (spec.shares ?? 100n) * quantityScale
    const qty = spec.side === 'SHORT' ? -qtyAbs : qtyAbs
    if (spec.symbol === input.symbol && !isShort) {
      return { ...templatePos, symbol: spec.symbol }
    }
    const marketValue = (qty * 100_000_000n) / quantityScale
    return {
      ...templatePos,
      symbol: spec.symbol,
      quantityAtoms: qty.toString(),
      marketPriceMicros: '100000000',
      marketValueMicros: marketValue.toString(),
      costBasisMicros: marketValue.toString(),
      averageEntryPriceMicros: '100000000',
      unrealizedPnlMicros: '0',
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
}) => {
  const q = Result.getOrThrow(jevBreadthRegimeQuery(input.fixture.draft, input.protocol, calendar, input.observedAt))
  const raw = makeIntradayMomentumTestSnapshot(input.protocol, { ...q, archiveWatermarks: [] })
  const bars = raw.bars.map((bar) => {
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
) => {
  const pricingQuery = Result.getOrThrow(
    jevPricingQuery(fixture.draft, protocol, calendar, observedAt, [symbol], IntradaySnapshotPurpose.Liquidation),
  )
  const raw = makeIntradayMomentumTestSnapshot(protocol, { ...pricingQuery, archiveWatermarks: [] })
  const customized =
    bidOverride === undefined
      ? raw
      : {
          ...raw,
          quotes: raw.quotes.map((quote) =>
            quote.symbol === symbol ? { ...quote, bidPrice: bidOverride, askPrice: bidOverride + 0.1 } : quote,
          ),
          latestQuotes: {
            ...raw.latestQuotes,
            [symbol]: { ...raw.latestQuotes[symbol]!, bidPrice: bidOverride, askPrice: bidOverride + 0.1 },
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
