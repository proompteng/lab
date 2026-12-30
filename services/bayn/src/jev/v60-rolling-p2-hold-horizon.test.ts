import { describe, expect, test } from 'bun:test'
import { Effect, Fiber, Layer, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { MarketCalendarObservationSchema } from '../broker/alpaca/model'
import { normalizeMarketCalendarResult } from '../broker/alpaca/normalizers'
import { CycleState } from '../cycle/model'
import { type Fill, OrderSide } from '../execution/contracts'
import { legacyFillSchemaVersion } from '../execution/legacy-wire'
import { BAYN_FEATURE_FLAG_CATALOG, resolveBaynFeatureFlagsOverride } from '../feature-flags/catalog'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { regularEquitySessions } from '../market-hours'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { IsoDateSchema } from '../schemas'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { rollingXenonHoldMinutes, rollingXenonReentryCooldownMinutes } from '../strategy/xenon-intraday-core/policy'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { decideJevEntry } from './decision'
import {
  decideJevExit,
  JevExitReason,
  JevExitTargetSchema,
  jevMaximumHoldSchedule,
  validateJevPositionEvidence,
  xenonExitCheckpoint,
} from './exit'
import { nativeJevFixture } from './native.test-support'
import { decodeJevPortfolio, JevPositionStore, JevPurpose } from './portfolio'
import {
  candidateJevProtocolV58Document,
  candidateJevProtocolV58Identity,
  candidateJevProtocolV59Document,
  candidateJevProtocolV59Identity,
  candidateJevProtocolV60Document,
  candidateJevProtocolV60Identity,
  v58EquityPolicyHash,
  v59EquityPolicyHash,
  v60EquityPolicy,
  v60EquityPolicyHash,
} from './protocol'
import { evaluateJevPositionManagement, jevPricingQuery } from './runtime'
import {
  defaultSessionReentryPolicy,
  defaultSessionReentryPolicyHash,
  evaluateSessionReentryGate,
  sessionReentryPolicyForXenonTag,
  v60RollingSessionReentryPolicy,
} from './session-reentry-policy'
import { v52CandidateSymbols } from './v47-equity-policy'
import {
  buildBatchResultForFixture,
  makeScaleFixture,
  OBSERVED_OFF_FLAGS,
  OBSERVED_ON_FLAGS,
  OBSERVED_TRIPLE_RISK_FLAGS,
  TRIPLE_RISK_FLAGS,
} from './xenon-risk.test-support'
import { xenonRollingP2HoldMinutes } from './xenon-rolling-flags'
import { evaluateXenonPlanWithFullBasket, xenonEntryOrders } from './xenon-signals'

const PREVIOUS_V60_EQUITY_POLICY_HASH = '1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab'
const PREVIOUS_V60_PROTOCOL_HASH = 'bbf18055a5feab8c4529f7dd0a6eebeb5659e5cdc7c4bc67ec427bcb0d5933d9'
const IMMUTABLE_V58_EQUITY_POLICY_HASH = '206ec854bea5c3b8b35ed1d3a6c15832f8348b8d2a416ee5943754a26d994d8c'
const IMMUTABLE_V59_EQUITY_POLICY_HASH = '4434dd22b49c179c597ed344c88618c0d60e03bfb1ae90ed79fb452bcf4e9d89'

const { calendar, sessionDate } = streamingFixtureRequest()
const session = regularEquitySessions(calendar).find((day) => day.date === sessionDate)!
const openMs = Date.parse(session.openAt)
const at = (minute: number, seconds = 2) => new Date(openMs + minute * 60_000 + seconds * 1000).toISOString()

const makeEquityCalendar = (date: typeof IsoDateSchema.Type, close = '16:00') =>
  Schema.decodeUnknownSync(MarketCalendarObservationSchema)(
    Result.getOrThrow(
      normalizeMarketCalendarResult([{ session_open: '0400', session_close: '2000', date, open: '09:30', close }], {
        start: date,
        end: date,
      }),
    ),
  )

const history = Array.from({ length: 10 }, (_, index) => ({
  sessionDate: new Date(Date.parse('2026-08-03T00:00:00Z') + (index + Math.floor(index / 5) * 2) * 86_400_000)
    .toISOString()
    .slice(0, 10),
  symbols: Object.fromEntries(
    v52CandidateSymbols.map((symbol) => [symbol, { close: 100, rangeBps: 200, volume: 50_000 }]),
  ),
}))

const makeManagedP2 = (input: {
  readonly minute: number
  readonly seconds?: number
  readonly holdMinutes: number
  readonly fillMinute: number
  readonly fillSeconds?: number
  readonly protocolDocument?:
    | typeof candidateJevProtocolV58Document
    | typeof candidateJevProtocolV59Document
    | typeof candidateJevProtocolV60Document
  readonly tag?: 'P2_MID_SEMI' | 'P2_MID_MEGA' | 'P2_MID_ETF'
}) => {
  const protocolDocument = input.protocolDocument ?? candidateJevProtocolV60Document
  const tag = input.tag ?? 'P2_MID_SEMI'
  const observedAt = at(input.minute, input.seconds ?? 2)
  const fixture = nativeJevFixture(JevPurpose.Manage, observedAt, 'paper', protocolDocument)
  const original = fixture.portfolio
  if (original.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
  const base = original.exitPolicy.plans['AAPL']
  if (base?.schemaVersion !== 'bayn.jev-funded-exit-plan.v4') throw new Error('Expected long plan')
  const plan = {
    ...base,
    levels: {
      ...base.levels,
      source: { setup: 'XENON_V2D' as const, tag, targetBasis: 'PROTECTIVE_BRACKET' as const },
      sourceStartAt: session.openAt,
      sourceEndAt: at(input.fillMinute, 0),
      maximumHoldingMinutes: input.holdMinutes,
    },
  }
  const state = original.brokerState
  const hash = Result.getOrThrow(reconciledStateHash(state))
  const portfolio = Result.getOrThrow(
    decodeJevPortfolio({
      ...original,
      concurrentDisjointPositions: true,
      brokerState: {
        ...state,
        reconciliation: { ...state.reconciliation, expectedHash: hash, observedHash: hash },
      },
      xenonHistory: history,
      entryFills: original.entryFills.map((fill) => ({
        ...fill,
        occurredAt: at(input.fillMinute, input.fillSeconds ?? 40),
      })),
      exitPolicy: {
        ...original.exitPolicy,
        maximumHoldingMinutes: protocolDocument.maximumHoldingMinutes,
        plans: { AAPL: plan },
      },
    }),
  )
  if (portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
  return { fixture, plan, portfolio, observedAt, protocol: fixture.protocol }
}

const makePricingSnapshot = (
  fixture: ReturnType<typeof makeManagedP2>['fixture'],
  protocol: ReturnType<typeof makeManagedP2>['protocol'],
  observedAt: string,
  bidOverride?: number,
) => {
  const pricingQuery = Result.getOrThrow(
    jevPricingQuery(fixture.draft, protocol, calendar, observedAt, ['AAPL'], IntradaySnapshotPurpose.Liquidation),
  )
  const raw = makeIntradayMomentumTestSnapshot(protocol, { ...pricingQuery, archiveWatermarks: [] })
  const mutated =
    bidOverride === undefined
      ? raw
      : {
          ...raw,
          quotes: raw.quotes.map((quote) =>
            quote.symbol === 'AAPL' ? { ...quote, bidPrice: bidOverride, askPrice: bidOverride + 0.05 } : quote,
          ),
          latestQuotes: {
            ...raw.latestQuotes,
            AAPL: { ...raw.latestQuotes['AAPL']!, bidPrice: bidOverride, askPrice: bidOverride + 0.05 },
          },
        }
  return streamingFixtureFromRaw(mutated, pricingQuery).snapshot
}

const makeWinFillPair = (input: {
  readonly accountId: string
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly openedAt: string
  readonly closedAt: string
  readonly suffix: string
}): readonly Fill[] => {
  const entrySide = input.side === 'LONG' ? OrderSide.Buy : OrderSide.Sell
  const exitSide = input.side === 'LONG' ? OrderSide.Sell : OrderSide.Buy
  const entryPriceAtoms = input.side === 'LONG' ? '100000000000' : '102000000000'
  const exitPriceAtoms = input.side === 'LONG' ? '102000000000' : '100000000000'
  return [
    {
      schemaVersion: legacyFillSchemaVersion,
      accountId: input.accountId,
      fillId: `open-${input.suffix}`,
      brokerOrderId: `order-open-${input.suffix}`,
      clientOrderId: `client-open-${input.suffix}`,
      symbol: input.symbol,
      side: entrySide,
      quantityAtoms: '10000000000',
      priceAtoms: entryPriceAtoms,
      feeMicros: '0',
      occurredAt: input.openedAt,
    },
    {
      schemaVersion: legacyFillSchemaVersion,
      accountId: input.accountId,
      fillId: `close-${input.suffix}`,
      brokerOrderId: `order-close-${input.suffix}`,
      clientOrderId: `client-close-${input.suffix}`,
      symbol: input.symbol,
      side: exitSide,
      quantityAtoms: '10000000000',
      priceAtoms: exitPriceAtoms,
      feeMicros: '0',
      occurredAt: input.closedAt,
    },
  ]
}

const makeLossFillPair = (input: {
  readonly accountId: string
  readonly symbol: string
  readonly side: 'LONG' | 'SHORT'
  readonly openedAt: string
  readonly closedAt: string
  readonly suffix: string
}): readonly Fill[] => {
  const entrySide = input.side === 'LONG' ? OrderSide.Buy : OrderSide.Sell
  const exitSide = input.side === 'LONG' ? OrderSide.Sell : OrderSide.Buy
  const entryPriceAtoms = input.side === 'LONG' ? '102000000000' : '100000000000'
  const exitPriceAtoms = input.side === 'LONG' ? '100000000000' : '102000000000'
  return [
    {
      schemaVersion: legacyFillSchemaVersion,
      accountId: input.accountId,
      fillId: `loss-open-${input.suffix}`,
      brokerOrderId: `loss-order-open-${input.suffix}`,
      clientOrderId: `loss-client-open-${input.suffix}`,
      symbol: input.symbol,
      side: entrySide,
      quantityAtoms: '10000000000',
      priceAtoms: entryPriceAtoms,
      feeMicros: '0',
      occurredAt: input.openedAt,
    },
    {
      schemaVersion: legacyFillSchemaVersion,
      accountId: input.accountId,
      fillId: `loss-close-${input.suffix}`,
      brokerOrderId: `loss-order-close-${input.suffix}`,
      clientOrderId: `loss-client-close-${input.suffix}`,
      symbol: input.symbol,
      side: exitSide,
      quantityAtoms: '10000000000',
      priceAtoms: exitPriceAtoms,
      feeMicros: '0',
      occurredAt: input.closedAt,
    },
  ]
}

describe('V60 rolling P2 30-minute return-formation hold challenger', () => {
  test('rotates signed V60 identity, preserves v58/v59 immutability, and keeps exactly 2 feature flags', () => {
    expect(rollingXenonHoldMinutes).toBe(30)
    expect(rollingXenonReentryCooldownMinutes).toBe(15)
    expect(xenonRollingP2HoldMinutes(candidateJevProtocolV60Document)).toBe(30)
    expect(xenonRollingP2HoldMinutes(candidateJevProtocolV59Document)).toBe(149)
    expect(xenonRollingP2HoldMinutes(candidateJevProtocolV58Document)).toBe(149)

    expect(v60EquityPolicy.rollingP2Hold).toEqual({
      schemaVersion: 'bayn.xenon-rolling-p2-hold-policy.v1',
      holdMinutes: 30,
      horizonBasis: 'SINGLE_RETURN_FORMATION_HORIZON',
      anchor: 'FIRST_FILL_EXECUTION',
      reentryCooldownMinutes: 15,
    })
    expect(v60EquityPolicyHash).not.toBe(PREVIOUS_V60_EQUITY_POLICY_HASH)
    expect(candidateJevProtocolV60Identity.protocolHash).not.toBe(PREVIOUS_V60_PROTOCOL_HASH)

    expect(v58EquityPolicyHash).toBe(IMMUTABLE_V58_EQUITY_POLICY_HASH)
    expect(v59EquityPolicyHash).toBe(IMMUTABLE_V59_EQUITY_POLICY_HASH)
    expect(candidateJevProtocolV58Identity.protocolHash).toBe(
      'f1ec5f74f0bb27bf231862177dd52d8977f8be0666668cbb739bb296cd929d40',
    )
    expect(candidateJevProtocolV59Identity.protocolHash).toBe(
      'f6b0f64f33020871a350e2e053285d614e4d85f695616bf78362b6578673d452',
    )

    expect(BAYN_FEATURE_FLAG_CATALOG.map((entry) => entry.field)).toEqual(['xenonTripleRisk', 'xenonObservedRanking'])
  })

  test('V60 rolling P2 emits and seals 30m hold across minutes, ranking modes, sizing scales, and sides while preserving opening holds', async () => {
    for (const minute of [45, 60, 180, 315] as const) {
      for (const side of ['LONG', 'SHORT'] as const) {
        const decl = side === 'SHORT'
        for (const flags of [OBSERVED_OFF_FLAGS, TRIPLE_RISK_FLAGS, OBSERVED_ON_FLAGS, OBSERVED_TRIPLE_RISK_FLAGS]) {
          const fx = makeScaleFixture({
            minute,
            shortAllowed: decl,
            decliningP2: decl,
            trending: false,
            quotePriceUsd: decl ? 100.0 : 100.2,
          })
          const planned = Result.getOrThrow(
            evaluateXenonPlanWithFullBasket(fx.owned.verified, { graceMinutes: 2, featureFlags: flags }),
          )
          const p2Orders = planned.orders.filter(
            (o): o is Extract<typeof o, { readonly action: 'ENTER' }> =>
              o.action === 'ENTER' && o.tag.startsWith('P2_MID'),
          )
          if (p2Orders.length === 0) continue
          for (const order of p2Orders) {
            expect(order.maxHoldMinutes).toBe(30)
          }
          if (minute === 180 && side === 'LONG' && flags === OBSERVED_OFF_FLAGS) {
            const batch = await buildBatchResultForFixture(fx, flags)
            const target = Result.getOrThrow(decideJevEntry(batch.evidence, { featureFlags: flags }))
            expect(target.selectedSymbols.length).toBeGreaterThan(0)
            for (const sym of target.selectedSymbols) {
              expect(target.exitPolicy.plans[sym]?.levels.maximumHoldingMinutes).toBe(30)
            }
          }
        }
      }
    }

    // Opening sleeves stay unchanged (F1_* = 119, F3_W1A_* = 119, F3_W1B_ETF = 90)
    const f1Fx = makeScaleFixture({ minute: 1, shortAllowed: true, trending: true })
    const f1Orders = Result.getOrThrow(
      xenonEntryOrders(f1Fx.owned.verified, { graceMinutes: 2, featureFlags: TRIPLE_RISK_FLAGS }),
    )
    expect(f1Orders.length).toBeGreaterThan(0)
    expect(f1Orders.every((o) => o.maxHoldMinutes === 119)).toBe(true)

    const w1aFx = makeScaleFixture({ minute: 1, shortAllowed: true, trending: false })
    const w1aOrders = Result.getOrThrow(
      xenonEntryOrders(w1aFx.owned.verified, { graceMinutes: 2, featureFlags: TRIPLE_RISK_FLAGS }),
    )
    expect(w1aOrders.length).toBeGreaterThan(0)
    expect(w1aOrders.every((o) => o.maxHoldMinutes === 119)).toBe(true)

    // Historical v58 and v59 preserve 149m rolling P2 hold
    for (const [doc, minutes] of [
      [candidateJevProtocolV58Document, [180]],
      [candidateJevProtocolV59Document, [45, 180]],
    ] as const) {
      for (const minute of minutes) {
        const fx = makeScaleFixture({
          minute,
          shortAllowed: false,
          trending: false,
          protocolDocument: doc as typeof candidateJevProtocolV59Document,
        })
        const orders = Result.getOrThrow(xenonEntryOrders(fx.owned.verified, { graceMinutes: 2 }))
        const p2 = orders.filter((o) => o.tag.startsWith('P2_MID'))
        expect(p2.length).toBeGreaterThan(0)
        expect(p2.every((o) => o.maxHoldMinutes === 149)).toBe(true)
      }
    }
  })

  test('computes 30m hold from first fill, fires MaximumHold at 29m30s lead, preserves phase cap, half-day hold, and stop priority', async () => {
    // 1. Exact 30m schedule from firstFill.occurredAt (m=46:40 -> due 76:40, exit 76:10)
    const { fixture, plan, portfolio, protocol } = makeManagedP2({
      minute: 76,
      seconds: 10,
      holdMinutes: 30,
      fillMinute: 46,
      fillSeconds: 40,
    })
    expect(jevMaximumHoldSchedule(at(46, 40), plan, protocol)).toEqual({
      maximumHoldDueAt: at(76, 40),
      maximumHoldExitAt: at(76, 10),
    })

    // Terminal ownership: MaximumHold fires at maximumHoldExitAt without reading quotes
    const exitResult = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(at(76, 10)))
        return yield* evaluateJevPositionManagement({
          cycle: {
            ...fixture.draft,
            state: CycleState.Active,
            bindings: { decisionHash: portfolio.entryDecisionHash },
            stateVersion: 1,
            createdAt: at(76, 10),
            updatedAt: at(76, 10),
          },
          entryDecisionHash: portfolio.entryDecisionHash,
          authorityGenerationHash: '1'.repeat(64),
          protocol,
          calendar,
          brokerState: portfolio.brokerState,
          symbol: 'AAPL',
          marketData: {
            check: Effect.void,
            loadSnapshot: () => Effect.die('MaximumHold must bypass snapshot loading'),
            verifyReference: () => Effect.die('unused'),
          },
        })
      }).pipe(
        Effect.provide(
          Layer.mergeAll(Layer.succeed(JevPositionStore, { read: () => Effect.succeed(portfolio) }), TestClock.layer()),
        ),
      ),
    )
    expect(exitResult._tag).toBe('Exit')
    if (exitResult._tag !== 'Exit') throw new Error('Expected MaximumHold exit')
    expect(exitResult.target.reason).toBe(JevExitReason.MaximumHold)
    expect(Result.getOrThrow(Schema.decodeUnknownResult(JevExitTargetSchema)(exitResult.target))).toEqual(
      exitResult.target,
    )

    // Hanging quote transitions to MaximumHold in the same pass at maximumHoldExitAt
    const hangResult = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(at(76, 9)))
        const fiber = yield* evaluateJevPositionManagement({
          cycle: {
            ...fixture.draft,
            state: CycleState.Active,
            bindings: { decisionHash: portfolio.entryDecisionHash },
            stateVersion: 1,
            createdAt: at(76, 9),
            updatedAt: at(76, 9),
          },
          entryDecisionHash: portfolio.entryDecisionHash,
          authorityGenerationHash: '1'.repeat(64),
          protocol,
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
    expect(hangResult._tag).toBe('Exit')
    if (hangResult._tag !== 'Exit') throw new Error('Expected MaximumHold exit after timeout')
    expect(hangResult.target.reason).toBe(JevExitReason.MaximumHold)

    // 2. Earlier phase cap preserved: late m=315 entry (filled m=316) exits via P2_EXIT at m=330 (14m < 30m)
    const late = makeManagedP2({ minute: 330, seconds: 2, holdMinutes: 30, fillMinute: 316 })
    expect(xenonExitCheckpoint(late.protocol, late.plan, calendar, sessionDate, at(329))).toBeUndefined()
    expect(xenonExitCheckpoint(late.protocol, late.plan, calendar, sessionDate, at(330))).toBe(
      JevExitReason.XenonPhaseClose,
    )

    // 3. Shortened 210m half-day (13:00 ET close): m=165 entry (filled m=166) has 30m hold at m=196 before flatten-5=200
    const halfDayCal = makeEquityCalendar(sessionDate, '13:00')
    expect(xenonExitCheckpoint(late.protocol, late.plan, halfDayCal, sessionDate, at(196))).toBeUndefined()
    expect(xenonExitCheckpoint(late.protocol, late.plan, halfDayCal, sessionDate, at(201))).toBe(
      JevExitReason.XenonPhaseClose,
    )

    // 4. Protective stop takes precedence over 30m hold
    const stopPrice = Number(plan.levels.stopPriceMicros) / 1_000_000
    const stopAt = at(50, 2)
    const stopped = makeManagedP2({ minute: 50, seconds: 2, holdMinutes: 30, fillMinute: 46, fillSeconds: 40 })
    const stoppedSnap = makePricingSnapshot(stopped.fixture, stopped.protocol, stopAt, stopPrice - 0.1)
    const stopRes = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(stopAt))
        return yield* evaluateJevPositionManagement({
          cycle: {
            ...stopped.fixture.draft,
            state: CycleState.Active,
            bindings: { decisionHash: stopped.portfolio.entryDecisionHash },
            stateVersion: 1,
            createdAt: stopAt,
            updatedAt: stopAt,
          },
          entryDecisionHash: stopped.portfolio.entryDecisionHash,
          authorityGenerationHash: '1'.repeat(64),
          protocol: stopped.protocol,
          calendar,
          brokerState: stopped.portfolio.brokerState,
          symbol: 'AAPL',
          marketData: {
            check: Effect.void,
            loadSnapshot: () => Effect.succeed(stoppedSnap),
            verifyReference: () => Effect.die('unused'),
          },
        })
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(JevPositionStore, { read: () => Effect.succeed(stopped.portfolio) }),
            TestClock.layer(),
          ),
        ),
      ),
    )
    expect(stopRes._tag).toBe('Exit')
    if (stopRes._tag !== 'Exit') throw new Error('Expected ProtectiveStop')
    expect(stopRes.target.reason).toBe(JevExitReason.ProtectiveStop)
  })

  test('enforces protocol-bound P2 hold mismatch rejection and rejects invalid holds', () => {
    // V60 rejects 149m P2 hold
    const v60Bad = makeManagedP2({
      minute: 185,
      holdMinutes: 149,
      fillMinute: 181,
      protocolDocument: candidateJevProtocolV60Document,
    })
    expect(
      Result.isFailure(
        validateJevPositionEvidence({
          cycleId: v60Bad.fixture.draft.identity.cycleId,
          sessionDate,
          protocol: v60Bad.protocol,
          portfolio: v60Bad.portfolio,
          observedAt: v60Bad.observedAt,
          symbol: 'AAPL',
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decideJevExit({
          cycleId: v60Bad.fixture.draft.identity.cycleId,
          sessionDate,
          protocol: v60Bad.protocol,
          portfolio: v60Bad.portfolio,
          observedAt: v60Bad.observedAt,
          symbol: 'AAPL',
          trigger: { reason: JevExitReason.MaximumHold },
        }),
      ),
    ).toBe(true)

    // V58 and V59 reject 30m P2 hold
    for (const doc of [candidateJevProtocolV58Document, candidateJevProtocolV59Document]) {
      const bad = makeManagedP2({ minute: 185, holdMinutes: 30, fillMinute: 181, protocolDocument: doc })
      expect(
        Result.isFailure(
          validateJevPositionEvidence({
            cycleId: bad.fixture.draft.identity.cycleId,
            sessionDate,
            protocol: bad.protocol,
            portfolio: bad.portfolio,
            observedAt: bad.observedAt,
            symbol: 'AAPL',
          }),
        ),
      ).toBe(true)
    }

    // Portfolio decoder rejects arbitrary hold minutes (29, 148)
    const validV60 = makeManagedP2({ minute: 50, holdMinutes: 30, fillMinute: 46 })
    for (const badHold of [29, 148]) {
      expect(
        Result.isFailure(
          decodeJevPortfolio({
            ...validV60.portfolio,
            exitPolicy: {
              ...validV60.portfolio.exitPolicy,
              plans: {
                AAPL: { ...validV60.plan, levels: { ...validV60.plan.levels, maximumHoldingMinutes: badHold } },
              },
            },
          }),
        ),
      ).toBe(true)
    }
  })

  test('enforces 15m same-symbol rolling P2 anti-churn cooldown while allowing peer recycling and >=15m winning reentry', () => {
    // Pure gate contract
    expect(defaultSessionReentryPolicy.minimumCooldownMinutes).toBeUndefined()
    expect(defaultSessionReentryPolicyHash).toMatch(/^[0-9a-f]{64}$/)
    expect(v60RollingSessionReentryPolicy).toEqual({
      ...defaultSessionReentryPolicy,
      minimumCooldownMinutes: 15,
    })
    expect(sessionReentryPolicyForXenonTag(candidateJevProtocolV60Document, true)).toBe(v60RollingSessionReentryPolicy)
    expect(sessionReentryPolicyForXenonTag(candidateJevProtocolV60Document, false)).toBe(defaultSessionReentryPolicy)
    expect(sessionReentryPolicyForXenonTag(candidateJevProtocolV59Document, true)).toBe(defaultSessionReentryPolicy)

    const closedAt75 = at(75, 36)
    const winningTrip = [{ symbol: 'NVDA', side: 'LONG' as const, netPnlMicros: '250000000', closedAt: closedAt75 }]
    // 25s after close -> REENTRY_COOLDOWN_ACTIVE
    expect(
      evaluateSessionReentryGate({
        symbol: 'NVDA',
        side: 'LONG',
        evaluatedAt: at(76, 1),
        closedRoundTrips: winningTrip,
        policy: v60RollingSessionReentryPolicy,
      }),
    ).toMatchObject({ admitted: false, reason: 'REENTRY_COOLDOWN_ACTIVE' })

    // 14m59s after close -> still blocked
    expect(
      evaluateSessionReentryGate({
        symbol: 'NVDA',
        side: 'LONG',
        evaluatedAt: at(90, 35),
        closedRoundTrips: winningTrip,
        policy: v60RollingSessionReentryPolicy,
      }),
    ).toMatchObject({ admitted: false, reason: 'REENTRY_COOLDOWN_ACTIVE' })

    // Different symbol (peer recycling) is immediately admitted at m=76
    expect(
      evaluateSessionReentryGate({
        symbol: 'INTC',
        side: 'LONG',
        evaluatedAt: at(76, 1),
        closedRoundTrips: winningTrip,
        policy: v60RollingSessionReentryPolicy,
      }),
    ).toMatchObject({ admitted: true, reason: null })

    // Exactly 15m after close -> admitted for winning same-side <2 trips
    expect(
      evaluateSessionReentryGate({
        symbol: 'NVDA',
        side: 'LONG',
        evaluatedAt: at(90, 36),
        closedRoundTrips: winningTrip,
        policy: v60RollingSessionReentryPolicy,
      }),
    ).toMatchObject({ admitted: true, reason: null })

    // Minute-only cutoff also enforces >=15m
    const winningMinTrip = [{ symbol: 'NVDA', side: 'LONG' as const, netPnlMicros: '250000000', closedMinute: 75 }]
    expect(
      evaluateSessionReentryGate({
        symbol: 'NVDA',
        side: 'LONG',
        evaluatedMinute: 89,
        closedRoundTrips: winningMinTrip,
        policy: v60RollingSessionReentryPolicy,
      }),
    ).toMatchObject({ admitted: false, reason: 'REENTRY_COOLDOWN_ACTIVE' })
    expect(
      evaluateSessionReentryGate({
        symbol: 'NVDA',
        side: 'LONG',
        evaluatedMinute: 90,
        closedRoundTrips: winningMinTrip,
        policy: v60RollingSessionReentryPolicy,
      }),
    ).toMatchObject({ admitted: true, reason: null })

    // Loss, opposite side, and 2nd trip remain blocked even >=15m later
    expect(
      evaluateSessionReentryGate({
        symbol: 'NVDA',
        side: 'SHORT',
        evaluatedAt: at(90, 36),
        closedRoundTrips: winningTrip,
        policy: v60RollingSessionReentryPolicy,
      }),
    ).toMatchObject({ admitted: false, reason: 'OPPOSITE_SIDE_REENTRY_BLOCKED' })

    const losingTrip = [{ symbol: 'NVDA', side: 'LONG' as const, netPnlMicros: '-1000000', closedAt: closedAt75 }]
    expect(
      evaluateSessionReentryGate({
        symbol: 'NVDA',
        side: 'LONG',
        evaluatedAt: at(120, 0),
        closedRoundTrips: losingTrip,
        policy: v60RollingSessionReentryPolicy,
      }),
    ).toMatchObject({ admitted: false, reason: 'PRIOR_CLOSE_NON_POSITIVE' })

    // Live V60 signal wiring: after winning close at m=75:36, m=75..77 blocks same symbol while m=90 admits it
    const probe75 = makeScaleFixture({ minute: 75, shortAllowed: false, trending: false })
    const initial = Result.getOrThrow(
      xenonEntryOrders(probe75.owned.verified, { graceMinutes: 2, featureFlags: TRIPLE_RISK_FLAGS }),
    )
    const firstSym = initial[0]!.symbol
    const accountId = probe75.owned.verified.portfolio.brokerState.account.accountId
    const winFills = makeWinFillPair({
      accountId,
      symbol: firstSym,
      side: 'LONG',
      openedAt: at(46, 6),
      closedAt: at(75, 36),
      suffix: 'win-p2',
    })
    for (const m of [75, 76, 77] as const) {
      const fx = makeScaleFixture({ minute: m, shortAllowed: false, trending: false })
      const orders = Result.getOrThrow(
        xenonEntryOrders(fx.owned.verified, {
          graceMinutes: 2,
          featureFlags: TRIPLE_RISK_FLAGS,
          sessionFills: winFills,
        }),
      )
      expect(orders.some((o) => o.symbol === firstSym)).toBe(false)
      // Other qualifying peers remain eligible for capital recycling
      expect(orders.length).toBeGreaterThan(0)
    }

    const fx90 = makeScaleFixture({ minute: 90, shortAllowed: false, trending: false })
    const orders90 = Result.getOrThrow(
      xenonEntryOrders(fx90.owned.verified, {
        graceMinutes: 2,
        featureFlags: resolveBaynFeatureFlagsOverride({ xenonTripleRisk: true }),
        sessionFills: winFills,
      }),
    )
    expect(orders90.some((o) => o.symbol === firstSym)).toBe(true)

    // Losing close at m=75:36 stays blocked at m=90
    const lossFills = makeLossFillPair({
      accountId,
      symbol: firstSym,
      side: 'LONG',
      openedAt: at(46, 6),
      closedAt: at(75, 36),
      suffix: 'loss-p2',
    })
    const orders90AfterLoss = Result.getOrThrow(
      xenonEntryOrders(fx90.owned.verified, {
        graceMinutes: 2,
        featureFlags: TRIPLE_RISK_FLAGS,
        sessionFills: lossFills,
      }),
    )
    expect(orders90AfterLoss.some((o) => o.symbol === firstSym)).toBe(false)
  })
})
