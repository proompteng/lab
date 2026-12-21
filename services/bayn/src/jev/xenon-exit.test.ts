import { expect, test } from 'bun:test'
import { Effect, Layer, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { CycleState } from '../cycle/model'
import { jevExitReasonToUrgency } from '../execution/guarded-exit-intent'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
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
const managed = (minute: number, tag: 'F3_W1A_L' | 'P2_MID_SEMI' | 'F3_W1B_ETF', hold: number, sourceEnd: number) => {
  const observedAt = at(minute)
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
