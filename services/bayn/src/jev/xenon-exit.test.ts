import { expect, test } from 'bun:test'
import { Effect, Fiber, Layer, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { CycleState } from '../cycle/model'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { retryableOperationalError } from '../errors'
import { OrderSide, OrderStatus, OrderType, TimeInForce } from '../execution/contracts'
import {
  IntradaySnapshotFailure,
  IntradaySnapshotPurpose,
  type IntradayMarketDataService,
} from '../market-data/intraday/model'
import type { VerifiedStrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { regularEquitySessions } from '../market-hours'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import {
  decideJevExit,
  JevExitReason,
  JevExitTargetSchema,
  jevMaximumHoldSchedule,
  xenonExitCheckpoint,
  xenonWinnerHoldWindow,
} from './exit'
import { decideJevPositionHold, JevPositionHoldSchema } from './hold'
import { nativeJevFixture } from './native.test-support'
import { decodeJevPortfolio, JevPositionStore, JevPurpose } from './portfolio'
import {
  candidateJevProtocolV55Document,
  candidateJevProtocolV58Document,
  candidateJevProtocolV59Document,
  decodeJevProtocol,
  retainedReconciledV59Document,
  retainedVetoV59Document,
} from './protocol'
import { evaluateJevPositionManagement, jevBreadthRegimeQuery, jevPricingQuery, jevWinnerHoldQuery } from './runtime'
import { intradayRegimePolicyForProtocol } from './v47-equity-policy'

const v58 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV58Document))
const v59 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV59Document))
const { calendar, sessionDate } = streamingFixtureRequest()
const session = regularEquitySessions(calendar).find((day) => day.date === sessionDate)!
const at = (minute: number, seconds = 2) =>
  new Date(Date.parse(session.openAt) + minute * 60_000 + seconds * 1000).toISOString()
const history = Array.from({ length: 10 }, (_, index) => ({
  sessionDate: new Date(Date.parse('2026-08-03T00:00:00Z') + (index + Math.floor(index / 5) * 2) * 86_400_000)
    .toISOString()
    .slice(0, 10),
  symbols: Object.fromEntries(
    v58.candidateSymbols.map((symbol) => [symbol, { close: 100, rangeBps: 200, volume: 50000 }]),
  ),
}))
const managed = (
  minute: number,
  tag: 'F1_MEGA_HEDGE' | 'F1_DIR_SEMI' | 'F1_DIR_ETF' | 'F3_W1A_L' | 'F3_W1A_S' | 'P2_MID_SEMI' | 'F3_W1B_ETF',
  hold: number,
  sourceEnd: number,
  seconds = 2,
) => {
  const observedAt = at(minute, seconds)
  const fixture = nativeJevFixture(JevPurpose.Manage, observedAt, 'paper', candidateJevProtocolV55Document)
  const original = fixture.portfolio
  if (original.purpose !== JevPurpose.Manage) throw new Error('Expected held entry')
  const base = original.exitPolicy.plans['AAPL']
  if (base?.schemaVersion !== 'bayn.jev-funded-exit-plan.v4') throw new Error('Expected long plan')
  const plan = {
    ...base,
    levels: {
      ...base.levels,
      source: { setup: 'XENON_V2D' as const, tag, targetBasis: 'PROTECTIVE_BRACKET' as const },
      sourceStartAt: session.openAt,
      sourceEndAt: at(sourceEnd, 0),
      maximumHoldingMinutes: hold,
    },
  }
  const state = original.brokerState
  const positions =
    tag === 'F3_W1A_L' ? [...state.positions, { ...state.positions[0]!, symbol: 'AMZN' }] : state.positions
  const hash = Result.getOrThrow(reconciledStateHash({ ...state, positions }))
  const portfolio = Result.getOrThrow(
    decodeJevPortfolio({
      ...original,
      concurrentDisjointPositions: true,
      brokerState: {
        ...state,
        positions,
        reconciliation: { ...state.reconciliation, expectedHash: hash, observedHash: hash },
      },
      xenonHistory: history,
      entryFills: original.entryFills.map((fill) => ({ ...fill, occurredAt: at(sourceEnd, 40) })),
      exitPolicy: { ...original.exitPolicy, maximumHoldingMinutes: v58.maximumHoldingMinutes, plans: { AAPL: plan } },
    }),
  )
  if (portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
  return { fixture, plan, portfolio, observedAt }
}

test('Xenon holds stay bound to each wave, with native close lead and no v55 breadth overlay', () => {
  expect(intradayRegimePolicyForProtocol(v58)).toBeUndefined()
  for (const [tag, hold, start] of [
    ['F3_W1A_L', 119, 2],
    ['F3_W1B_ETF', 90, 30],
    ['P2_MID_SEMI', 149, 181],
  ] as const) {
    const { plan, portfolio } = managed(start + 5, tag, hold, start)
    expect(jevMaximumHoldSchedule(at(start, 40), plan, v58)).toEqual({
      maximumHoldDueAt: at(start + hold, 40),
      maximumHoldExitAt: at(start + hold, 10),
    })
    expect(
      Result.isFailure(
        decodeJevPortfolio({
          ...portfolio,
          exitPolicy: {
            ...portfolio.exitPolicy,
            plans: { AAPL: { ...plan, levels: { ...plan.levels, maximumHoldingMinutes: hold - 1 } } },
          },
        }),
      ),
    ).toBe(true)
    if (tag === 'P2_MID_SEMI') {
      expect(xenonExitCheckpoint(v58, plan, calendar, sessionDate, at(329))).toBeUndefined()
      expect(xenonExitCheckpoint(v58, plan, calendar, sessionDate, at(330))).toBe(JevExitReason.XenonPhaseClose)
    }
    if (tag === 'F3_W1A_L') {
      expect(xenonExitCheckpoint(v58, plan, calendar, sessionDate, at(29))).toBeUndefined()
    }
  }
})

test.each([
  ['F3_W1A_L', 119, 2, 30, JevExitReason.XenonRebalance],
  ['F3_W1A_L', 119, 2, 37, JevExitReason.XenonRebalance],
  ['P2_MID_SEMI', 149, 181, 330, JevExitReason.XenonPhaseClose],
] as const)(
  'reproduces %s with a %i minute hold from minute %i at minute %i',
  async (tag, hold, start, minute, expected) => {
    const { portfolio, observedAt, fixture } = managed(minute, tag, hold, start)
    const pricingQuery = Result.getOrThrow(
      jevPricingQuery(fixture.draft, v58, calendar, observedAt, ['AAPL'], IntradaySnapshotPurpose.Liquidation),
    )
    const pricing = streamingFixtureFromRaw(
      makeIntradayMomentumTestSnapshot(v58, { ...pricingQuery, archiveWatermarks: [] }),
      pricingQuery,
    ).snapshot
    const breadth = () => {
      if (tag !== 'F3_W1A_L') throw new Error('Unexpected breadth request')
      const q = Result.getOrThrow(jevBreadthRegimeQuery(fixture.draft, v58, calendar, observedAt))
      const raw = makeIntradayMomentumTestSnapshot(v58, { ...q, archiveWatermarks: [] })
      const bars = raw.bars.map((bar) => ({
        ...bar,
        close:
          bar.eventAt === session.openAt
            ? bar.symbol === 'AMZN'
              ? 100.4
              : bar.symbol === 'AAPL'
                ? 100.2
                : 100
            : bar.eventAt >= at(30, 0)
              ? 99.3
              : 100.6,
      }))
      return streamingFixtureFromRaw({ ...raw, bars }, q).snapshot
    }
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(observedAt))
        return yield* evaluateJevPositionManagement({
          cycle: {
            ...fixture.draft,
            state: CycleState.Active,
            bindings: { decisionHash: portfolio.entryDecisionHash },
            stateVersion: 1,
            createdAt: observedAt,
            updatedAt: observedAt,
          },
          entryDecisionHash: portfolio.entryDecisionHash,
          authorityGenerationHash: '1'.repeat(64),
          protocol: v58,
          calendar,
          brokerState: portfolio.brokerState,
          symbol: 'AAPL',
          marketData: {
            check: Effect.void,
            loadSnapshot: (q) =>
              Effect.succeed(q.purpose === IntradaySnapshotPurpose.BreadthRegime ? breadth() : pricing),
            verifyReference: () => Effect.die('unused'),
          },
        })
      }).pipe(
        Effect.provide(
          Layer.mergeAll(Layer.succeed(JevPositionStore, { read: () => Effect.succeed(portfolio) }), TestClock.layer()),
        ),
      ),
    )
    expect(result._tag).toBe('Exit')
    if (result._tag !== 'Exit') throw new Error('Expected exit')
    expect(result.target.reason).toBe(expected)
    expect(Result.getOrThrow(Schema.decodeUnknownResult(JevExitTargetSchema)(result.target))).toEqual(result.target)
    const { evidence } = result.target
    if (minute === 37) {
      const lateFills = portfolio.entryFills.map((fill) => ({ ...fill, occurredAt: at(31) }))
      expect(Result.isFailure(decideJevExit({ ...evidence, portfolio: { ...portfolio, entryFills: lateFills } }))).toBe(
        true,
      )
    }
    expect(
      Result.isFailure(
        decideJevExit({ ...evidence, trigger: { ...evidence.trigger, reason: JevExitReason.RegimeFlipExit } }),
      ),
    ).toBe(true)
  },
)

const runPositionManagement = (
  fixture: ReturnType<typeof managed>['fixture'],
  portfolio: ReturnType<typeof managed>['portfolio'],
  observedAt: string,
  marketData: IntradayMarketDataService,
  protocol = v58,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(observedAt))
      return yield* evaluateJevPositionManagement({
        cycle: {
          ...fixture.draft,
          state: CycleState.Active,
          bindings: { decisionHash: portfolio.entryDecisionHash },
          stateVersion: 1,
          createdAt: observedAt,
          updatedAt: observedAt,
        },
        entryDecisionHash: portfolio.entryDecisionHash,
        authorityGenerationHash: '1'.repeat(64),
        protocol,
        calendar,
        brokerState: portfolio.brokerState,
        symbol: 'AAPL',
        marketData,
      })
    }).pipe(
      Effect.provide(
        Layer.mergeAll(Layer.succeed(JevPositionStore, { read: () => Effect.succeed(portfolio) }), TestClock.layer()),
      ),
    ),
  )

const makePricingSnapshotAt = (
  fixture: ReturnType<typeof managed>['fixture'],
  observedAt: string,
  customize?: (
    raw: ReturnType<typeof makeIntradayMomentumTestSnapshot>,
  ) => ReturnType<typeof makeIntradayMomentumTestSnapshot>,
  protocol = v58,
) => {
  const pricingQuery = Result.getOrThrow(
    jevPricingQuery(fixture.draft, protocol, calendar, observedAt, ['AAPL'], IntradaySnapshotPurpose.Liquidation),
  )
  const raw = makeIntradayMomentumTestSnapshot(protocol, { ...pricingQuery, archiveWatermarks: [] })
  return streamingFixtureFromRaw(customize ? customize(raw) : raw, pricingQuery).snapshot
}

const makeRebalanceBreadthSnapshot = (
  fixture: ReturnType<typeof managed>['fixture'],
  observedAt: string,
  drop: boolean,
) => {
  const q = Result.getOrThrow(jevBreadthRegimeQuery(fixture.draft, v58, calendar, observedAt))
  const raw = makeIntradayMomentumTestSnapshot(v58, { ...q, archiveWatermarks: [] })
  const bars = raw.bars.map((bar) => {
    const close = drop
      ? bar.eventAt === session.openAt
        ? bar.symbol === 'AMZN'
          ? 100.4
          : bar.symbol === 'AAPL'
            ? 100.2
            : 100
        : 100.6
      : bar.eventAt === session.openAt
        ? 100.6
        : 100
    return {
      ...bar,
      open: drop ? bar.open : 100.6,
      close,
      high: Math.max(bar.high, drop ? bar.open : 100.6, close),
      low: Math.min(bar.low, drop ? bar.open : 100.6, close),
    }
  })
  return streamingFixtureFromRaw({ ...raw, bars }, q).snapshot
}

const mutatePricingSnapshotQuote = (
  snapshot: VerifiedStrategyMarketSnapshot,
  observedAt: string,
  kind: 'missing' | 'stale' | 'zero-bid',
): VerifiedStrategyMarketSnapshot => {
  if (kind === 'missing') {
    const { AAPL: _removed, ...rest } = snapshot.latestQuotes
    return {
      ...snapshot,
      latestQuotes: rest,
      quotes: snapshot.quotes.filter((quote) => quote.symbol !== 'AAPL'),
    } as VerifiedStrategyMarketSnapshot
  }
  if (kind === 'stale') {
    const staleAt = new Date(Date.parse(observedAt) - v58.maximumQuoteAgeMs - 1_000).toISOString()
    return {
      ...snapshot,
      quotes: snapshot.quotes.map((quote) =>
        quote.symbol === 'AAPL' ? { ...quote, eventAt: staleAt, ingestedAt: staleAt } : quote,
      ),
      latestQuotes: {
        ...snapshot.latestQuotes,
        AAPL: { ...snapshot.latestQuotes['AAPL']!, eventAt: staleAt, ingestedAt: staleAt },
      },
    } as VerifiedStrategyMarketSnapshot
  }
  return {
    ...snapshot,
    quotes: snapshot.quotes.map((quote) => (quote.symbol === 'AAPL' ? { ...quote, bidSize: 0 } : quote)),
    latestQuotes: { ...snapshot.latestQuotes, AAPL: { ...snapshot.latestQuotes['AAPL']!, bidSize: 0 } },
  } as VerifiedStrategyMarketSnapshot
}

const openingLeg = (
  tag: 'F1_MEGA_HEDGE' | 'F1_DIR_SEMI' | 'F1_DIR_ETF' | 'F3_W1A_L' | 'F3_W1A_S',
  seconds = 21,
  sibling?: OrderStatus | 'held',
) => {
  const { portfolio, plan, fixture, observedAt } = managed(
    5,
    tag,
    119,
    tag === 'F1_MEGA_HEDGE' ? 2 : tag === 'F1_DIR_ETF' ? 4 : 3,
    seconds,
  )
  const state = portfolio.brokerState
  const short = tag === 'F3_W1A_S'
  const position = state.positions[0]!
  const entry = { ...state.orders[0]!, side: short ? OrderSide.Sell : OrderSide.Buy }
  const { maximumEntryPriceMicros: _price, ...levels } = plan.levels
  const heldPlan = short
    ? {
        schemaVersion: 'bayn.jev-short-funded-exit-plan.v1',
        levels: {
          ...levels,
          schemaVersion: 'bayn.jev-short-strategy-exit-plan.v1',
          positionSide: 'SHORT',
          minimumEntryPriceMicros: '99000000',
          stopPriceMicros: '110000000',
          stopLimitPriceMicros: '111000000',
          profitLimitPriceMicros: '90000000',
        },
        maximumQuantityAtoms: '10000000000',
        collateralMicros: '500000000',
        saleNetProceedsMicros: '500000000',
        estimatedStopPnlMicros: '-50000000',
        estimatedTargetPnlMicros: '50000000',
      }
    : plan
  const orders = [
    entry,
    {
      ...entry,
      brokerOrderId: 'stop',
      clientOrderId: 'stop-client',
      side: short ? OrderSide.Buy : OrderSide.Sell,
      orderType: OrderType.StopLimit,
      timeInForce: TimeInForce.Day,
      stopPriceMicros: heldPlan.levels.stopPriceMicros,
      limitPriceMicros: heldPlan.levels.stopLimitPriceMicros,
      quantityAtoms: entry.filledQuantityAtoms,
      filledQuantityAtoms: '0',
      status: OrderStatus.New,
    },
  ]
  const positions = [
    short
      ? {
          ...position,
          quantityAtoms: '-5000000000',
          costBasisMicros: '-500000000',
          marketValueMicros: '-510000000',
          unrealizedPnlMicros: '-10000000',
        }
      : position,
  ]
  if (sibling === 'held') positions.push({ ...position, symbol: 'AMZN' })
  else if (sibling !== undefined)
    orders.push({
      ...entry,
      symbol: 'AMZN',
      brokerOrderId: 'other',
      clientOrderId: 'other-client',
      intentId: '2'.repeat(64),
      filledQuantityAtoms: sibling === OrderStatus.PartiallyFilled ? '1000000000' : '0',
      status: sibling,
    })
  const hash = Result.getOrThrow(reconciledStateHash({ ...state, orders, positions }))
  const held = Result.getOrThrow(
    decodeJevPortfolio({
      ...portfolio,
      entryFills: portfolio.entryFills.map((fill) => ({ ...fill, side: entry.side })),
      exitPolicy: { ...portfolio.exitPolicy, plans: { AAPL: heldPlan } },
      protectionIntentIds: [entry.intentId],
      xenonOpeningEntryOnly: true,
      brokerState: {
        ...state,
        orders,
        positions,
        reconciliation: { ...state.reconciliation, observedHash: hash, expectedHash: hash },
      },
    }),
  )
  if (held.purpose !== JevPurpose.Manage) throw new Error('Expected a managed opening leg')
  return { fixture, observedAt, portfolio: held }
}

const evaluateOpening = ({ fixture, portfolio, observedAt }: ReturnType<typeof openingLeg>, stale = false) => {
  const snapshot = makePricingSnapshotAt(fixture, observedAt, undefined, v59)
  return runPositionManagement(
    fixture,
    portfolio,
    observedAt,
    {
      check: Effect.void,
      loadSnapshot: () => Effect.succeed(stale ? mutatePricingSnapshotQuote(snapshot, observedAt, 'stale') : snapshot),
      verifyReference: () => Effect.die('unused'),
    },
    v59,
  )
}

test.each(['F3_W1A_L', 'F3_W1A_S', 'F1_MEGA_HEDGE', 'F1_DIR_SEMI', 'F1_DIR_ETF'] as const)(
  '%s closes only its reconciled residual after final opening admission and pricing expire',
  async (tag) => {
    const leg = openingLeg(tag, 21, OrderStatus.Canceled)
    const result = await evaluateOpening(leg)
    expect(result._tag).toBe('Exit')
    if (result._tag !== 'Exit') throw new Error('Expected an unmatched opening exit')
    expect(result.target).toMatchObject({
      reason: 'XENON_UNMATCHED_OPENING',
      symbols: ['AAPL'],
      targetWeights: { AAPL: 0 },
    })
    expect(Result.getOrThrow(Schema.decodeUnknownResult(JevExitTargetSchema)(result.target))).toEqual(result.target)
    const { trigger, ...evidence } = result.target.evidence
    if (!('manifest' in trigger)) throw new Error('Expected a quote-bound exit')
    const hold = {
      ...evidence,
      authorityGenerationHash: '1'.repeat(64),
      source: { manifest: trigger.manifest, rows: trigger.rows },
    }
    expect(Result.isFailure(decideJevPositionHold(hold))).toBe(true)
    expect(Result.isFailure(decideJevExit({ ...evidence, trigger, protocol: v58 }))).toBe(true)
    expect(Result.isFailure(decideJevExit({ ...evidence, trigger, protocol: retainedVetoV59Document }))).toBe(true)
    expect(Result.isSuccess(decideJevPositionHold({ ...hold, protocol: retainedVetoV59Document }))).toBe(true)
    expect(
      Result.isFailure(decideJevExit({ ...evidence, trigger, portfolio: openingLeg(tag, 21, 'held').portfolio })),
    ).toBe(true)
  },
)

test('a naturally exited partner or missing fill history prevents an opening unwind', async () => {
  const leg = openingLeg('F3_W1A_L')
  const { xenonOpeningEntryOnly: _proof, ...portfolio } = leg.portfolio
  expect(await evaluateOpening({ ...leg, portfolio })).toMatchObject({
    _tag: 'Wait',
    details: { waitReason: 'JEV_POSITION_HELD' },
  })
  const plan = portfolio.exitPolicy.plans['AAPL']!
  expect(xenonExitCheckpoint(v59, plan, calendar, sessionDate, at(30), leg.portfolio)).toBe(
    JevExitReason.XenonRebalance,
  )
  const alreadyRequested = { ...leg.portfolio, exitRequestedAt: leg.observedAt }
  expect(await evaluateOpening({ ...leg, portfolio: alreadyRequested })).toMatchObject({
    _tag: 'Exit',
    target: { reason: JevExitReason.ProtectionReleased },
  })
})

test('an opening exit requires the exact armed stop and leaves other waves alone', async () => {
  const { portfolio, fixture, observedAt } = managed(5, 'F1_MEGA_HEDGE', 119, 2, 21)
  expect(
    await evaluateOpening({ fixture, observedAt, portfolio: { ...portfolio, xenonOpeningEntryOnly: true } }),
  ).toMatchObject({
    _tag: 'Wait',
    details: { waitReason: 'JEV_POSITION_HELD' },
  })
  for (const [tag, hold, minute] of [
    ['F3_W1B_ETF', 90, 30],
    ['P2_MID_SEMI', 149, 181],
  ] as const) {
    const wave = managed(minute + 5, tag, hold, minute)
    expect(await evaluateOpening(wave)).toMatchObject({
      _tag: 'Wait',
      details: { waitReason: 'JEV_POSITION_HELD' },
    })
  }
})

test.each([OrderStatus.Pending, OrderStatus.New, OrderStatus.PartiallyFilled, 'held'] as const)(
  'a second position or unresolved order (%s) cannot authorize an unmatched opening close',
  async (sibling) => {
    expect(await evaluateOpening(openingLeg('F3_W1A_L', 21, sibling))).toMatchObject({
      _tag: 'Wait',
      details: { waitReason: 'JEV_POSITION_HELD' },
    })
  },
)

test('the final opening decision can finish before an isolated leg is unwound, and pricing must be fresh', async () => {
  const before = openingLeg('F3_W1A_L', 20)
  const due = openingLeg('F3_W1A_L')
  expect(await evaluateOpening(before)).toMatchObject({ _tag: 'Wait', details: { waitReason: 'JEV_POSITION_HELD' } })
  expect(await evaluateOpening({ ...due, portfolio: before.portfolio })).toMatchObject({
    _tag: 'Wait',
    details: { waitReason: 'JEV_POSITION_HELD' },
  })
  expect(await evaluateOpening(due, true)).toMatchObject({
    _tag: 'Wait',
    details: { readiness: { reason: DecisionReadinessReason.SnapshotStale } },
  })
})

test.each(['missing', 'stale', 'zero-bid'] as const)(
  'P2_MID with %s quote waits with SnapshotStale and preserves MaximumHold deadline metadata',
  async (kind) => {
    const { portfolio, observedAt, fixture } = managed(330, 'P2_MID_SEMI', 149, 181)
    const pricing = mutatePricingSnapshotQuote(makePricingSnapshotAt(fixture, observedAt), observedAt, kind)
    const result = await runPositionManagement(fixture, portfolio, observedAt, {
      check: Effect.void,
      loadSnapshot: () => Effect.succeed(pricing),
      verifyReference: () => Effect.die('unused'),
    })
    expect(result).toMatchObject({
      _tag: 'Wait',
      details: {
        readiness: { reason: DecisionReadinessReason.SnapshotStale },
        maximumHoldExitAt: at(330, 10),
        maximumHoldDueAt: at(330, 40),
        maximumHoldEvaluatedAt: at(330, 2),
      },
    })
  },
)

test('P2_MID recovers to XenonPhaseClose when a fresh quote arrives before maximumHoldExitAt', async () => {
  const { portfolio, observedAt, fixture } = managed(330, 'P2_MID_SEMI', 149, 181, 6)
  const pricing = makePricingSnapshotAt(fixture, observedAt)
  expect(observedAt).toBe(at(330, 6))
  const result = await runPositionManagement(fixture, portfolio, observedAt, {
    check: Effect.void,
    loadSnapshot: () => Effect.succeed(pricing),
    verifyReference: () => Effect.die('unused'),
  })
  expect(result._tag).toBe('Exit')
  if (result._tag !== 'Exit') throw new Error('Expected XenonPhaseClose exit')
  expect(result.target.reason).toBe(JevExitReason.XenonPhaseClose)
  expect(Result.getOrThrow(Schema.decodeUnknownResult(JevExitTargetSchema)(result.target))).toEqual(result.target)
})

test('P2_MID emits MaximumHold at maximumHoldExitAt with zero market-data snapshot reads', async () => {
  const exitAt = at(330, 10)
  const { portfolio, fixture } = managed(330, 'P2_MID_SEMI', 149, 181)
  const result = await runPositionManagement(fixture, portfolio, exitAt, {
    check: Effect.void,
    loadSnapshot: () => Effect.die('MaximumHold must bypass snapshot loading'),
    verifyReference: () => Effect.die('unused'),
  })
  expect(result._tag).toBe('Exit')
  if (result._tag !== 'Exit') throw new Error('Expected MaximumHold exit')
  expect(result.target.reason).toBe(JevExitReason.MaximumHold)
  expect(Result.getOrThrow(Schema.decodeUnknownResult(JevExitTargetSchema)(result.target))).toEqual(result.target)
})

test('P2_MID transitions to MaximumHold in the same pass when quote load hangs past maximumHoldExitAt', async () => {
  const startAt = at(330, 9)
  const { portfolio, fixture } = managed(330, 'P2_MID_SEMI', 149, 181)
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(startAt))
      const fiber = yield* evaluateJevPositionManagement({
        cycle: {
          ...fixture.draft,
          state: CycleState.Active,
          bindings: { decisionHash: portfolio.entryDecisionHash },
          stateVersion: 1,
          createdAt: startAt,
          updatedAt: startAt,
        },
        entryDecisionHash: portfolio.entryDecisionHash,
        authorityGenerationHash: '1'.repeat(64),
        protocol: v58,
        calendar,
        brokerState: portfolio.brokerState,
        symbol: 'AAPL',
        marketData: {
          check: Effect.void,
          loadSnapshot: () => Effect.never,
          verifyReference: () => Effect.die('unused'),
        },
      }).pipe(Effect.forkChild({ startImmediately: true }))
      yield* TestClock.adjust(1_000)
      return yield* Fiber.join(fiber)
    }).pipe(
      Effect.provide(
        Layer.mergeAll(Layer.succeed(JevPositionStore, { read: () => Effect.succeed(portfolio) }), TestClock.layer()),
      ),
    ),
  )
  expect(result._tag).toBe('Exit')
  if (result._tag !== 'Exit') throw new Error('Expected MaximumHold exit after timeout')
  expect(result.target.reason).toBe(JevExitReason.MaximumHold)
  expect(Result.getOrThrow(Schema.decodeUnknownResult(JevExitTargetSchema)(result.target))).toEqual(result.target)
})

test.each(['missing', 'stale', 'zero-bid', 'pending-pricing'] as const)(
  'F3_W1A still emits XenonRebalance from breadth snapshot when quote is %s',
  async (kind) => {
    const { portfolio, observedAt, fixture } = managed(30, 'F3_W1A_L', 119, 2)
    const breadth = makeRebalanceBreadthSnapshot(fixture, observedAt, true)
    const pricingEffect =
      kind === 'pending-pricing'
        ? Effect.fail(
            retryableOperationalError({
              component: 'market-data',
              operation: 'load-snapshot',
              message: 'pricing quote pending',
              cause: new IntradaySnapshotFailure({
                reason: 'not-ready',
                message: 'quote snapshot not ready',
              }),
            }),
          )
        : Effect.succeed(mutatePricingSnapshotQuote(makePricingSnapshotAt(fixture, observedAt), observedAt, kind))
    const result = await runPositionManagement(fixture, portfolio, observedAt, {
      check: Effect.void,
      loadSnapshot: (q) =>
        q.purpose === IntradaySnapshotPurpose.BreadthRegime ? Effect.succeed(breadth) : pricingEffect,
      verifyReference: () => Effect.die('unused'),
    })
    expect(result._tag).toBe('Exit')
    if (result._tag !== 'Exit') throw new Error('Expected XenonRebalance exit')
    expect(result.target.reason).toBe(JevExitReason.XenonRebalance)
    expect(Result.getOrThrow(Schema.decodeUnknownResult(JevExitTargetSchema)(result.target))).toEqual(result.target)
  },
)

test('F3_W1A with missing quote waits with SnapshotStale when breadth rebalance does not fire', async () => {
  const { portfolio, observedAt, fixture } = managed(30, 'F3_W1A_L', 119, 2)
  const breadth = makeRebalanceBreadthSnapshot(fixture, observedAt, false)
  const missingQuote = mutatePricingSnapshotQuote(makePricingSnapshotAt(fixture, observedAt), observedAt, 'missing')
  const result = await runPositionManagement(fixture, portfolio, observedAt, {
    check: Effect.void,
    loadSnapshot: (q) => Effect.succeed(q.purpose === IntradaySnapshotPurpose.BreadthRegime ? breadth : missingQuote),
    verifyReference: () => Effect.die('unused'),
  })
  expect(result).toMatchObject({
    _tag: 'Wait',
    details: { readiness: { reason: DecisionReadinessReason.SnapshotStale } },
  })
})

test('F3_W1A prioritizes ProtectiveStop over XenonRebalance when a fresh quote crosses the stop', async () => {
  const { portfolio, plan, observedAt, fixture } = managed(30, 'F3_W1A_L', 119, 2)
  const stopPrice = Number(plan.levels.stopPriceMicros) / 1_000_000
  const stoppedQuote = makePricingSnapshotAt(fixture, observedAt, (raw) => ({
    ...raw,
    quotes: raw.quotes.map((quote) =>
      quote.symbol === 'AAPL' ? { ...quote, bidPrice: stopPrice - 0.1, askPrice: stopPrice } : quote,
    ),
    latestQuotes: {
      ...raw.latestQuotes,
      AAPL: { ...raw.latestQuotes['AAPL']!, bidPrice: stopPrice - 0.1, askPrice: stopPrice },
    },
  }))
  const result = await runPositionManagement(fixture, portfolio, observedAt, {
    check: Effect.void,
    loadSnapshot: (q) =>
      q.purpose === IntradaySnapshotPurpose.BreadthRegime
        ? Effect.die('ProtectiveStop must win before breadth lookup')
        : Effect.succeed(stoppedQuote),
    verifyReference: () => Effect.die('unused'),
  })
  expect(result._tag).toBe('Exit')
  if (result._tag !== 'Exit') throw new Error('Expected ProtectiveStop exit')
  expect(result.target.reason).toBe(JevExitReason.ProtectiveStop)
  expect(Result.getOrThrow(Schema.decodeUnknownResult(JevExitTargetSchema)(result.target))).toEqual(result.target)
})

const makeWinnerHoldSnapshot = (
  fixture: ReturnType<typeof managed>['fixture'],
  observedAt: string,
  checkpointClose: number,
  laterClose = checkpointClose,
) => {
  const q = Result.getOrThrow(jevWinnerHoldQuery(fixture.draft, v59, calendar, observedAt, 'AAPL'))
  const raw = makeIntradayMomentumTestSnapshot(v59, { ...q, archiveWatermarks: [] })
  const bars = raw.bars.map((bar) => {
    const minuteEndMs = Date.parse(bar.eventAt) + 60_000
    const isLater = minuteEndMs > Date.parse(at(121, 0))
    const close = isLater ? laterClose : checkpointClose
    return {
      ...bar,
      open: close,
      close,
      high: Math.max(close, bar.open),
      low: Math.min(close, bar.open),
    }
  })
  return streamingFixtureFromRaw({ ...raw, bars }, q).snapshot
}

test('active v59 extends profitable F1_DIR_SEMI past MaximumHold, keeps stop active, and stays held after pullback', async () => {
  const entry = managed(122, 'F1_DIR_SEMI', 119, 2, 10)
  const entryPx = Number(entry.portfolio.brokerState.positions[0]!.averageEntryPriceMicros) / 1_000_000
  const profitableClose = entryPx + 0.5
  const pullbackClose = entryPx - 0.1
  const winnerSnap = makeWinnerHoldSnapshot(entry.fixture, entry.observedAt, profitableClose, pullbackClose)
  const pricing = makePricingSnapshotAt(
    entry.fixture,
    entry.observedAt,
    (raw) => ({
      ...raw,
      quotes: raw.quotes.map((quote) =>
        quote.symbol === 'AAPL' ? { ...quote, bidPrice: pullbackClose, askPrice: pullbackClose + 0.02 } : quote,
      ),
      latestQuotes: {
        ...raw.latestQuotes,
        AAPL: { ...raw.latestQuotes['AAPL']!, bidPrice: pullbackClose, askPrice: pullbackClose + 0.02 },
      },
    }),
    v59,
  )
  const result = await runPositionManagement(
    entry.fixture,
    entry.portfolio,
    entry.observedAt,
    {
      check: Effect.void,
      loadSnapshot: (q) => Effect.succeed(q.purpose === IntradaySnapshotPurpose.BreadthRegime ? winnerSnap : pricing),
      verifyReference: () => Effect.die('unused'),
    },
    v59,
  )
  expect(result._tag).toBe('Wait')
  if (result._tag !== 'Wait') throw new Error('Expected extended hold')
  expect(result.details.waitReason).toBe('JEV_POSITION_HELD')
  const hold = result.details.positionHold
  if (hold === undefined) throw new Error('Expected positionHold receipt')
  expect(hold.evidence.winnerHoldSource).toBeDefined()
  expect(Result.getOrThrow(Schema.decodeUnknownResult(JevPositionHoldSchema)(hold))).toEqual(hold)
  expect(Date.parse(hold.validUntil)).toBeLessThanOrEqual(Date.parse(at(385, 0)))

  const stopPrice = Number(entry.plan.levels.stopPriceMicros) / 1_000_000
  const stoppedQuote = makePricingSnapshotAt(
    entry.fixture,
    entry.observedAt,
    (raw) => ({
      ...raw,
      quotes: raw.quotes.map((quote) =>
        quote.symbol === 'AAPL' ? { ...quote, bidPrice: stopPrice - 0.1, askPrice: stopPrice } : quote,
      ),
      latestQuotes: {
        ...raw.latestQuotes,
        AAPL: { ...raw.latestQuotes['AAPL']!, bidPrice: stopPrice - 0.1, askPrice: stopPrice },
      },
    }),
    v59,
  )
  const stopped = await runPositionManagement(
    entry.fixture,
    entry.portfolio,
    entry.observedAt,
    {
      check: Effect.void,
      loadSnapshot: (q) =>
        q.purpose === IntradaySnapshotPurpose.BreadthRegime
          ? Effect.die('ProtectiveStop must win before winner hold bar lookup')
          : Effect.succeed(stoppedQuote),
      verifyReference: () => Effect.die('unused'),
    },
    v59,
  )
  expect(stopped._tag).toBe('Exit')
  if (stopped._tag !== 'Exit') throw new Error('Expected ProtectiveStop exit')
  expect(stopped.target.reason).toBe(JevExitReason.ProtectiveStop)
})

test('active v59 extends profitable P2_MID_SEMI at XenonPhaseClose and exits unprofitable or missing-bar legs', async () => {
  const p2 = managed(330, 'P2_MID_SEMI', 149, 181, 6)
  const entryPx = Number(p2.portfolio.brokerState.positions[0]!.averageEntryPriceMicros) / 1_000_000
  const pricing = makePricingSnapshotAt(p2.fixture, p2.observedAt, undefined, v59)
  const profitableBars = makeWinnerHoldSnapshot(p2.fixture, p2.observedAt, entryPx + 0.5)
  const held = await runPositionManagement(
    p2.fixture,
    p2.portfolio,
    p2.observedAt,
    {
      check: Effect.void,
      loadSnapshot: (q) =>
        Effect.succeed(q.purpose === IntradaySnapshotPurpose.BreadthRegime ? profitableBars : pricing),
      verifyReference: () => Effect.die('unused'),
    },
    v59,
  )
  expect(held._tag).toBe('Wait')
  if (held._tag !== 'Wait') throw new Error('Expected P2_MID_SEMI winner hold')
  const p2Hold = held.details.positionHold
  if (p2Hold === undefined) throw new Error('Expected P2_MID_SEMI positionHold receipt')
  expect(Result.getOrThrow(Schema.decodeUnknownResult(JevPositionHoldSchema)(p2Hold))).toEqual(p2Hold)

  const losingBars = makeWinnerHoldSnapshot(p2.fixture, p2.observedAt, entryPx)
  const exitedPhase = await runPositionManagement(
    p2.fixture,
    p2.portfolio,
    p2.observedAt,
    {
      check: Effect.void,
      loadSnapshot: (q) => Effect.succeed(q.purpose === IntradaySnapshotPurpose.BreadthRegime ? losingBars : pricing),
      verifyReference: () => Effect.die('unused'),
    },
    v59,
  )
  expect(exitedPhase._tag).toBe('Exit')
  if (exitedPhase._tag !== 'Exit') throw new Error('Expected XenonPhaseClose exit for flat/losing P2 leg')
  expect(exitedPhase.target.reason).toBe(JevExitReason.XenonPhaseClose)

  const f1Loss = managed(122, 'F1_DIR_SEMI', 119, 2, 10)
  const f1Pricing = makePricingSnapshotAt(f1Loss.fixture, f1Loss.observedAt, undefined, v59)
  const f1LosingBars = makeWinnerHoldSnapshot(f1Loss.fixture, f1Loss.observedAt, entryPx - 0.01)
  const exitedMaxHold = await runPositionManagement(
    f1Loss.fixture,
    f1Loss.portfolio,
    f1Loss.observedAt,
    {
      check: Effect.void,
      loadSnapshot: (q) =>
        Effect.succeed(q.purpose === IntradaySnapshotPurpose.BreadthRegime ? f1LosingBars : f1Pricing),
      verifyReference: () => Effect.die('unused'),
    },
    v59,
  )
  expect(exitedMaxHold._tag).toBe('Exit')
  if (exitedMaxHold._tag !== 'Exit') throw new Error('Expected MaximumHold exit for losing directional leg')
  expect(exitedMaxHold.target.reason).toBe(JevExitReason.MaximumHold)

  const staleFailClosed = await runPositionManagement(
    f1Loss.fixture,
    f1Loss.portfolio,
    f1Loss.observedAt,
    {
      check: Effect.void,
      loadSnapshot: (q) =>
        q.purpose === IntradaySnapshotPurpose.BreadthRegime
          ? Effect.fail(
              retryableOperationalError({
                component: 'market-data',
                operation: 'load-snapshot',
                message: 'bar snapshot missing',
                cause: new IntradaySnapshotFailure({ reason: 'not-ready', message: 'missing bar' }),
              }),
            )
          : Effect.succeed(mutatePricingSnapshotQuote(f1Pricing, f1Loss.observedAt, 'stale')),
      verifyReference: () => Effect.die('unused'),
    },
    v59,
  )
  expect(staleFailClosed._tag).toBe('Exit')
  if (staleFailClosed._tag !== 'Exit') throw new Error('Expected fail-closed MaximumHold exit')
  expect(staleFailClosed.target.reason).toBe(JevExitReason.MaximumHold)
})

test('non-directional tags, EOD flatten, and retained protocols never activate winner hold', async () => {
  const reconciled = Result.getOrThrow(decodeJevProtocol(retainedReconciledV59Document))
  const f1 = managed(122, 'F1_DIR_SEMI', 119, 2, 10)
  expect(xenonWinnerHoldWindow(v58, f1.plan, at(2, 40), calendar, sessionDate)).toBeUndefined()
  expect(xenonWinnerHoldWindow(reconciled, f1.plan, at(2, 40), calendar, sessionDate)).toBeUndefined()
  for (const tag of ['F1_MEGA_HEDGE', 'F3_W1A_L', 'F3_W1B_ETF'] as const) {
    const leg = managed(122, tag, tag === 'F3_W1B_ETF' ? 90 : 119, 2, 10)
    expect(xenonWinnerHoldWindow(v59, leg.plan, at(2, 40), calendar, sessionDate)).toBeUndefined()
  }
  const atFlatten = managed(384, 'F1_DIR_SEMI', 119, 2, 50)
  const exitedAtFlatten = await runPositionManagement(
    atFlatten.fixture,
    atFlatten.portfolio,
    at(385, 0),
    {
      check: Effect.void,
      loadSnapshot: () => Effect.die('EOD flatten must bypass snapshot loading'),
      verifyReference: () => Effect.die('unused'),
    },
    v59,
  )
  expect(exitedAtFlatten._tag).toBe('Exit')
  if (exitedAtFlatten._tag !== 'Exit') throw new Error('Expected MaximumHold at flatten boundary')
  expect(exitedAtFlatten.target.reason).toBe(JevExitReason.MaximumHold)
})

test('active v59 binds early-lead winner hold to maximumHoldExitAt and declines missing exact checkpoint bars', async () => {
  const early = managed(121, 'F1_DIR_SEMI', 119, 2, 15)
  const entryPx = Number(early.portfolio.brokerState.positions[0]!.averageEntryPriceMicros) / 1_000_000
  const profitableClose = entryPx + 0.5
  const earlyPricing = makePricingSnapshotAt(early.fixture, early.observedAt, undefined, v59)
  const earlyBars = makeWinnerHoldSnapshot(early.fixture, early.observedAt, profitableClose)
  const earlyHeld = await runPositionManagement(
    early.fixture,
    early.portfolio,
    early.observedAt,
    {
      check: Effect.void,
      loadSnapshot: (q) =>
        q.purpose === IntradaySnapshotPurpose.BreadthRegime ? Effect.succeed(earlyBars) : Effect.succeed(earlyPricing),
      verifyReference: () => Effect.die('unused'),
    },
    v59,
  )
  expect(earlyHeld._tag).toBe('Wait')
  if (earlyHeld._tag !== 'Wait') throw new Error('Expected early-lead winner hold')
  const earlyHold = earlyHeld.details.positionHold
  if (earlyHold === undefined) throw new Error('Expected early-lead positionHold receipt')
  expect(earlyHold.evidence.maximumHoldExitAt).toBe(at(121, 10))
  expect(earlyHold.evidence.winnerHoldSource).toBeDefined()
  expect(Result.getOrThrow(Schema.decodeUnknownResult(JevPositionHoldSchema)(earlyHold))).toEqual(earlyHold)

  const afterDue = managed(122, 'F1_DIR_SEMI', 119, 2, 10)
  const q = Result.getOrThrow(jevWinnerHoldQuery(afterDue.fixture.draft, v59, calendar, afterDue.observedAt, 'AAPL'))
  const raw = makeIntradayMomentumTestSnapshot(v59, { ...q, archiveWatermarks: [] })
  const missingCheckpointMs = Date.parse(at(121, 0))
  const sparseBars = raw.bars
    .filter((bar) => Date.parse(bar.eventAt) + 60_000 !== missingCheckpointMs)
    .map((bar) => ({
      ...bar,
      open: profitableClose,
      close: profitableClose,
      high: Math.max(profitableClose, bar.open),
      low: Math.min(profitableClose, bar.open),
    }))
  const sparseSnapshot = streamingFixtureFromRaw({ ...raw, bars: sparseBars }, q).snapshot
  const afterPricing = makePricingSnapshotAt(afterDue.fixture, afterDue.observedAt, undefined, v59)
  const declined = await runPositionManagement(
    afterDue.fixture,
    afterDue.portfolio,
    afterDue.observedAt,
    {
      check: Effect.void,
      loadSnapshot: (query) =>
        Effect.succeed(query.purpose === IntradaySnapshotPurpose.BreadthRegime ? sparseSnapshot : afterPricing),
      verifyReference: () => Effect.die('unused'),
    },
    v59,
  )
  expect(declined._tag).toBe('Exit')
  if (declined._tag !== 'Exit') throw new Error('Expected MaximumHold when exact checkpoint bar is missing')
  expect(declined.target.reason).toBe(JevExitReason.MaximumHold)
})
