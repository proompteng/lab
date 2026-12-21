import { expect, test } from 'bun:test'
import { Effect, Fiber, Layer, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { CycleState } from '../cycle/model'
import { DecisionReadinessReason } from '../cycle/runner/readiness'
import { retryableOperationalError } from '../errors'
import { jevExitReasonToUrgency } from '../execution/guarded-exit-intent'
import {
  IntradaySnapshotFailure,
  IntradaySnapshotPurpose,
  type IntradayMarketDataService,
} from '../market-data/intraday/model'
import type { VerifiedStrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { regularEquitySessions } from '../market-hours'
import { reconciledStateHash } from '../simulation-reconciliation/broker-model'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { decideJevExit, JevExitReason, JevExitTargetSchema, jevMaximumHoldSchedule, xenonExitCheckpoint } from './exit'
import { nativeJevFixture } from './native.test-support'
import { decodeJevPortfolio, JevPositionStore, JevPurpose } from './portfolio'
import { candidateJevProtocolV55Document, candidateJevProtocolV58Document, decodeJevProtocol } from './protocol'
import { evaluateJevPositionManagement, jevBreadthRegimeQuery, jevPricingQuery } from './runtime'
import { intradayRegimePolicyForProtocol } from './v47-equity-policy'

const v58 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV58Document))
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
  tag: 'F3_W1A_L' | 'P2_MID_SEMI' | 'F3_W1B_ETF',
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
    expect(jevExitReasonToUrgency(expected)).toBe('URGENT_CLOSE')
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
        protocol: v58,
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
) => {
  const pricingQuery = Result.getOrThrow(
    jevPricingQuery(fixture.draft, v58, calendar, observedAt, ['AAPL'], IntradaySnapshotPurpose.Liquidation),
  )
  const raw = makeIntradayMomentumTestSnapshot(v58, { ...pricingQuery, archiveWatermarks: [] })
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
  expect(jevExitReasonToUrgency(result.target.reason)).toBe('URGENT_CLOSE')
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
    expect(jevExitReasonToUrgency(result.target.reason)).toBe('URGENT_CLOSE')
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
  expect(jevExitReasonToUrgency(result.target.reason)).toBe('URGENT_CLOSE')
  expect(Result.getOrThrow(Schema.decodeUnknownResult(JevExitTargetSchema)(result.target))).toEqual(result.target)
})
