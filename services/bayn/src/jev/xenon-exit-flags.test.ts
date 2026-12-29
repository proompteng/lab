import { describe, expect, test } from 'bun:test'
import { Effect, Layer, Result, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { BrokerEnvironment } from '../broker/identity'
import { CycleState } from '../cycle/model'
import { retryableOperationalError } from '../errors'
import { OrderSide, OrderStatus, OrderType, TimeInForce } from '../execution/contracts'
import { BaynFeatureFlagsService } from '../feature-flags/service'
import { IntradaySnapshotPurpose, type IntradayMarketDataService } from '../market-data/intraday/model'
import { persistIntradayRecordRows } from '../market-data/intraday/verification'
import { regularEquitySessions } from '../market-hours'
import { liquidationReasonUrgency } from '../observe-composition/multi-symbol-protection-machine'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import {
  decideJevExit,
  effectiveMaximumHoldScheduleFromEvidence,
  isXenonPaperFlagEligibleProtocol,
  JevExitReason,
  JevExitTargetSchema,
  jevEffectiveMaximumHoldSchedule,
  jevMaximumHoldDueAt,
  jevMaximumHoldSchedule,
  jevProfitTargetHoldingDeadlineAt,
  jevProfitTargetLimitCeilings,
  jevProfitTargetLimitFloors,
  resolveEffectiveExitFeatureFlags,
  validateJevPositionEvidence,
  xenonExitCheckpoint,
  xenonMatureGivebackCrossed,
  xenonWinnerHoldWindow,
  type RecordedExitFeatureFlags,
} from './exit'
import { decideJevPositionHold, JevPositionHoldSchema } from './hold'
import { nativeJevFixture } from './native.test-support'
import { decodeJevPortfolio, JevPositionStore, JevPurpose } from './portfolio'
import {
  candidateJevProtocolV55Document,
  candidateJevProtocolV58Document,
  candidateJevProtocolV59Document,
  decodeJevProtocol,
} from './protocol'
import { evaluateJevPositionManagement, jevBreadthRegimeQuery, jevPricingQuery, jevSymbolBarsQuery } from './runtime'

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
    v59.candidateSymbols.map((symbol) => [symbol, { close: 100, rangeBps: 200, volume: 50000 }]),
  ),
}))

type XenonTag =
  | 'F1_MEGA_HEDGE'
  | 'F1_DIR_SEMI'
  | 'F1_DIR_ETF'
  | 'F3_W1A_L'
  | 'F3_W1A_S'
  | 'P2_MID_SEMI'
  | 'P2_MID_ETF'
  | 'F3_W1B_ETF'

const managed = (
  minute: number,
  tag: XenonTag,
  hold: number,
  sourceEnd: number,
  options?: {
    readonly seconds?: number
    readonly short?: boolean
    readonly entryPriceMicros?: string
    readonly protocolDoc?: typeof candidateJevProtocolV59Document
    readonly exitRequestedAt?: string | null
  },
) => {
  const seconds = options?.seconds ?? 2
  const short = options?.short ?? false
  const entryPriceMicros = options?.entryPriceMicros ?? '100000000'
  const observedAt = at(minute, seconds)
  const fixture = nativeJevFixture(JevPurpose.Manage, observedAt, 'paper', candidateJevProtocolV55Document)
  const original = fixture.portfolio
  if (original.purpose !== JevPurpose.Manage) throw new Error('Expected held entry')
  const base = original.exitPolicy.plans['AAPL']
  if (base?.schemaVersion !== 'bayn.jev-funded-exit-plan.v4') throw new Error('Expected long plan')
  const longPlan = {
    ...base,
    levels: {
      ...base.levels,
      source: { setup: 'XENON_V2D' as const, tag, targetBasis: 'PROTECTIVE_BRACKET' as const },
      sourceStartAt: session.openAt,
      sourceEndAt: at(sourceEnd, 0),
      maximumHoldingMinutes: hold,
      stopPriceMicros: '95000000',
      stopLimitPriceMicros: '94000000',
      profitLimitPriceMicros: '110000000',
    },
  }
  const { maximumEntryPriceMicros: _price, ...levels } = longPlan.levels
  const plan = short
    ? {
        schemaVersion: 'bayn.jev-short-funded-exit-plan.v1' as const,
        levels: {
          ...levels,
          schemaVersion: 'bayn.jev-short-strategy-exit-plan.v1' as const,
          positionSide: 'SHORT' as const,
          minimumEntryPriceMicros: '99000000',
          stopPriceMicros: '105000000',
          stopLimitPriceMicros: '106000000',
          profitLimitPriceMicros: '90000000',
        },
        maximumQuantityAtoms: '10000000000',
        collateralMicros: '500000000',
        saleNetProceedsMicros: '500000000',
        estimatedStopPnlMicros: '-50000000',
        estimatedTargetPnlMicros: '50000000',
      }
    : longPlan

  const state = original.brokerState
  const entrySide = short ? OrderSide.Sell : OrderSide.Buy
  const entryOrder = { ...state.orders[0]!, side: entrySide }
  const orders = short
    ? [
        entryOrder,
        {
          ...entryOrder,
          brokerOrderId: 'stop',
          clientOrderId: 'stop-client',
          side: OrderSide.Buy,
          orderType: OrderType.StopLimit,
          timeInForce: TimeInForce.Day,
          stopPriceMicros: plan.levels.stopPriceMicros,
          limitPriceMicros: plan.levels.stopLimitPriceMicros,
          quantityAtoms: entryOrder.filledQuantityAtoms,
          filledQuantityAtoms: '0',
          status: OrderStatus.New,
        },
      ]
    : state.orders
  const positions = state.positions.map((position) => ({
    ...position,
    averageEntryPriceMicros: entryPriceMicros,
    ...(short
      ? {
          quantityAtoms: '-5000000000',
          costBasisMicros: '-500000000',
          marketValueMicros: '-500000000',
          unrealizedPnlMicros: '0',
        }
      : {}),
  }))
  const hash = Result.getOrThrow(reconciledStateHash({ ...state, orders, positions }))
  const portfolio = Result.getOrThrow(
    decodeJevPortfolio({
      ...original,
      concurrentDisjointPositions: true,
      exitRequestedAt: options?.exitRequestedAt ?? null,
      ...(short && entryOrder.intentId !== undefined ? { protectionIntentIds: [entryOrder.intentId] } : {}),
      brokerState: {
        ...state,
        orders,
        positions,
        reconciliation: { ...state.reconciliation, expectedHash: hash, observedHash: hash },
      },
      xenonHistory: history,
      entryFills: original.entryFills.map((fill) => ({
        ...fill,
        side: entrySide,
        occurredAt: at(sourceEnd, 40),
      })),
      exitPolicy: { ...original.exitPolicy, maximumHoldingMinutes: v59.maximumHoldingMinutes, plans: { AAPL: plan } },
    }),
  )
  if (portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
  const cycle = {
    ...fixture.draft,
    state: CycleState.Active,
    bindings: { decisionHash: portfolio.entryDecisionHash },
    stateVersion: 1,
    createdAt: observedAt,
    updatedAt: observedAt,
  }
  return { fixture, cycle, plan, portfolio, observedAt }
}

const retimePortfolio = (portfolio: ReturnType<typeof managed>['portfolio'], observedAt: string) => {
  const state = portfolio.brokerState
  const retimedState = {
    ...state,
    account: { ...state.account, observedAt },
    positions: state.positions.map((pos) => ({ ...pos, observedAt })),
    positionsObservedAt: observedAt,
    orders: state.orders.map((order) => ({ ...order, observedAt })),
    ordersObservedAt: observedAt,
  }
  const hash = Result.getOrThrow(reconciledStateHash(retimedState))
  return Result.getOrThrow(
    decodeJevPortfolio({
      ...portfolio,
      brokerState: {
        ...retimedState,
        reconciliation: {
          ...state.reconciliation,
          reconciledAt: observedAt,
          expectedHash: hash,
          observedHash: hash,
        },
      },
    }),
  )
}

const makePricingSnapshot = (
  fixture: ReturnType<typeof managed>['fixture'],
  observedAt: string,
  price = 100.2,
  protocol = v59,
) => {
  const q = Result.getOrThrow(
    jevPricingQuery(fixture.draft, protocol, calendar, observedAt, ['AAPL'], IntradaySnapshotPurpose.Liquidation),
  )
  const raw = makeIntradayMomentumTestSnapshot(protocol, { ...q, archiveWatermarks: [] })
  return streamingFixtureFromRaw(
    {
      ...raw,
      quotes: raw.quotes.map((quote) =>
        quote.symbol === 'AAPL' ? { ...quote, bidPrice: price, askPrice: price + 0.02 } : quote,
      ),
    },
    q,
  ).snapshot
}

const makeBarsSnapshot = (
  fixture: ReturnType<typeof managed>['fixture'],
  observedAt: string,
  mode: 'single-symbol' | 'breadth',
  barCloseFor: (symbol: string, barMinute: number) => number | null,
  protocol = v59,
  customCalendar = calendar,
) => {
  const q = Result.getOrThrow(
    mode === 'single-symbol'
      ? jevSymbolBarsQuery(fixture.draft, protocol, customCalendar, observedAt, 'AAPL')
      : jevBreadthRegimeQuery(fixture.draft, protocol, customCalendar, observedAt),
  )
  const raw = makeIntradayMomentumTestSnapshot(protocol, { ...q, archiveWatermarks: [] })
  const openMs = Date.parse(session.openAt)
  const bars = raw.bars.flatMap((bar) => {
    const barMinute = Math.round((Date.parse(bar.eventAt) - openMs) / 60_000)
    const close = barCloseFor(bar.symbol, barMinute)
    if (close === null) return []
    return [
      {
        ...bar,
        open: close,
        high: close,
        low: close,
        close,
        vwap: close,
      },
    ]
  })
  return streamingFixtureFromRaw({ ...raw, bars }, q).snapshot
}

const makeWinnerHoldExtension = (
  fixture: ReturnType<typeof managed>['fixture'],
  plan: ReturnType<typeof managed>['plan'],
  portfolio: ReturnType<typeof managed>['portfolio'],
  observedAt: string,
  checkpointClose: number,
  protocol = v59,
  mode: 'single-symbol' | 'breadth' = 'single-symbol',
) => {
  const firstFill = portfolio.entryFills[0]!
  const window = xenonWinnerHoldWindow(protocol, plan, firstFill.occurredAt, calendar, sessionDate)
  if (window === undefined) throw new Error('Expected winner hold window')
  const snap = makeBarsSnapshot(
    fixture,
    observedAt,
    mode,
    (_symbol, minute) => (minute === window.checkpointMinute ? checkpointClose : 100),
    protocol,
  )
  return {
    window,
    snapshot: snap,
    extension: {
      alreadyExtended: true as const,
      extendedMaximumHoldDueAt: window.flattenDueAt,
      manifest: snap.manifest,
      rows: Result.getOrThrow(persistIntradayRecordRows(snap)),
    },
  }
}

const runManagement = (input: {
  readonly fixture: ReturnType<typeof managed>['fixture']
  readonly cycle: ReturnType<typeof managed>['cycle']
  readonly portfolio: ReturnType<typeof managed>['portfolio']
  readonly observedAt: string
  readonly marketData: IntradayMarketDataService
  readonly protocol?: typeof v59
  readonly featureFlags?: RecordedExitFeatureFlags
  readonly brokerEnvironment?: BrokerEnvironment
  readonly serviceLayer?: Layer.Layer<BaynFeatureFlagsService>
}) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(input.observedAt))
      return yield* evaluateJevPositionManagement({
        cycle: input.cycle,
        entryDecisionHash: input.portfolio.entryDecisionHash,
        authorityGenerationHash: '1'.repeat(64),
        protocol: input.protocol ?? v59,
        calendar,
        brokerState: input.portfolio.brokerState,
        symbol: 'AAPL',
        marketData: input.marketData,
        ...(input.featureFlags === undefined ? {} : { featureFlags: input.featureFlags }),
        brokerEnvironment: input.brokerEnvironment ?? BrokerEnvironment.Sandbox,
      })
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(JevPositionStore, { read: () => Effect.succeed(input.portfolio) }),
          TestClock.layer(),
          ...(input.serviceLayer === undefined ? [] : [input.serviceLayer]),
        ),
      ),
    ),
  )

const bothFlagsOn: RecordedExitFeatureFlags = {
  xenonWinnerHoldExtension: true,
  xenonMatureGivebackExit: true,
}
const winnerHoldOnly: RecordedExitFeatureFlags = {
  xenonWinnerHoldExtension: true,
  xenonMatureGivebackExit: false,
}
const matureGivebackOnly: RecordedExitFeatureFlags = {
  xenonWinnerHoldExtension: false,
  xenonMatureGivebackExit: true,
}
const bothFlagsOff: RecordedExitFeatureFlags = {
  xenonWinnerHoldExtension: false,
  xenonMatureGivebackExit: false,
}

describe('protocol eligibility and effective exit feature flag resolution', () => {
  test('only Xenon sandboxOnly v59+ PAPER protocols are eligible', () => {
    expect(isXenonPaperFlagEligibleProtocol(v59)).toBe(true)
    expect(isXenonPaperFlagEligibleProtocol(v58)).toBe(false)
    expect(isXenonPaperFlagEligibleProtocol(candidateJevProtocolV55Document)).toBe(false)
    expect(isXenonPaperFlagEligibleProtocol({})).toBe(false)
    expect(isXenonPaperFlagEligibleProtocol({ schemaVersion: 'bayn.jev.protocol.unknown' })).toBe(false)

    expect(resolveEffectiveExitFeatureFlags(bothFlagsOn, { protocol: v59 })).toEqual(bothFlagsOff)
    expect(
      resolveEffectiveExitFeatureFlags(bothFlagsOn, {
        protocol: v59,
        brokerEnvironment: BrokerEnvironment.Sandbox,
      }),
    ).toEqual(bothFlagsOn)
    expect(
      resolveEffectiveExitFeatureFlags(bothFlagsOn, {
        protocol: v59,
        brokerEnvironment: BrokerEnvironment.Live,
      }),
    ).toEqual(bothFlagsOff)
    expect(
      resolveEffectiveExitFeatureFlags(bothFlagsOn, {
        protocol: v58,
        brokerEnvironment: BrokerEnvironment.Sandbox,
      }),
    ).toEqual(bothFlagsOff)
  })
})

describe('xenonWinnerHoldExtension P1 validation, hold/exit durability, and bounds', () => {
  test.each([
    { tag: 'F1_DIR_SEMI' as const, hold: 119, sourceEnd: 3, short: false, checkpointClose: 100.5, heldMinute: 150 },
    { tag: 'P2_MID_SEMI' as const, hold: 149, sourceEnd: 181, short: false, checkpointClose: 100.5, heldMinute: 350 },
    { tag: 'F1_DIR_ETF' as const, hold: 119, sourceEnd: 3, short: true, checkpointClose: 99.5, heldMinute: 150 },
  ])(
    'P1: %s (short=%s) extends past nominal deadline, validates holds and final flatten exit, and cold-decodes',
    ({ tag, hold, sourceEnd, short, checkpointClose, heldMinute }) => {
      const heldScenario = managed(heldMinute, tag, hold, sourceEnd, { short })
      const { extension, window } = makeWinnerHoldExtension(
        heldScenario.fixture,
        heldScenario.plan,
        heldScenario.portfolio,
        heldScenario.observedAt,
        checkpointClose,
      )
      expect(window.flattenDueAt).toBe(at(385, 0))
      expect(window.flattenExitAt).toBe(at(384, 30))

      const pricing = makePricingSnapshot(heldScenario.fixture, heldScenario.observedAt, short ? 99.6 : 100.4)
      const holdInput = {
        cycleId: heldScenario.cycle.identity.cycleId,
        sessionDate,
        protocol: v59,
        portfolio: heldScenario.portfolio,
        observedAt: heldScenario.observedAt,
        symbol: 'AAPL',
        exitFeatureFlags: winnerHoldOnly,
        winnerHoldExtension: extension,
        authorityGenerationHash: '1'.repeat(64),
        source: {
          manifest: pricing.manifest,
          rows: Result.getOrThrow(persistIntradayRecordRows(pricing)),
        },
      }
      const holdResult = Result.getOrThrow(decideJevPositionHold(holdInput))
      expect(Date.parse(holdResult.validUntil)).toBeLessThanOrEqual(Date.parse(window.flattenExitAt!))
      // Cold decode must succeed even when live flags are off (no external flag context needed).
      expect(Result.getOrThrow(Schema.decodeUnknownResult(JevPositionHoldSchema)(holdResult))).toEqual(holdResult)

      // Hold MUST be rejected at/after flattenExitAt when maximumHoldExitAt is passed and at flattenDueAt.
      const atFlattenExit = managed(384, tag, hold, sourceEnd, { seconds: 30, short })
      const atFlattenPricing = makePricingSnapshot(
        atFlattenExit.fixture,
        atFlattenExit.observedAt,
        short ? 99.6 : 100.4,
      )
      const atFlattenHoldInput = {
        ...holdInput,
        portfolio: atFlattenExit.portfolio,
        observedAt: atFlattenExit.observedAt,
        maximumHoldExitAt: window.flattenExitAt,
        source: {
          manifest: atFlattenPricing.manifest,
          rows: Result.getOrThrow(persistIntradayRecordRows(atFlattenPricing)),
        },
      }
      expect(Result.isFailure(decideJevPositionHold(atFlattenHoldInput))).toBe(true)

      // Extended MaximumHold exit succeeds at flattenExitAt with maximumHoldExitAt and cold-decodes.
      const exitAtFlattenLead = Result.getOrThrow(
        decideJevExit({
          cycleId: atFlattenExit.cycle.identity.cycleId,
          sessionDate,
          protocol: v59,
          portfolio: atFlattenExit.portfolio,
          observedAt: atFlattenExit.observedAt,
          symbol: 'AAPL',
          maximumHoldExitAt: window.flattenExitAt,
          exitFeatureFlags: winnerHoldOnly,
          winnerHoldExtension: extension,
          trigger: { reason: JevExitReason.MaximumHold },
        }),
      )
      expect(exitAtFlattenLead.reason).toBe(JevExitReason.MaximumHold)
      expect(Result.getOrThrow(Schema.decodeUnknownResult(JevExitTargetSchema)(exitAtFlattenLead))).toEqual(
        exitAtFlattenLead,
      )

      // Tampered maximumHoldExitAt is rejected.
      expect(
        Result.isFailure(
          decideJevExit({
            cycleId: atFlattenExit.cycle.identity.cycleId,
            sessionDate,
            protocol: v59,
            portfolio: atFlattenExit.portfolio,
            observedAt: atFlattenExit.observedAt,
            symbol: 'AAPL',
            maximumHoldExitAt: at(384, 29),
            exitFeatureFlags: winnerHoldOnly,
            winnerHoldExtension: extension,
            trigger: { reason: JevExitReason.MaximumHold },
          }),
        ),
      ).toBe(true)

      // Extended MaximumHold exit succeeds at flattenDueAt without maximumHoldExitAt.
      const atFlattenDueObservedAt = at(385, 0)
      const atFlattenDuePortfolio = retimePortfolio(heldScenario.portfolio, atFlattenDueObservedAt)
      const exitAtFlattenDue = Result.getOrThrow(
        decideJevExit({
          cycleId: heldScenario.cycle.identity.cycleId,
          sessionDate,
          protocol: v59,
          portfolio: atFlattenDuePortfolio,
          observedAt: atFlattenDueObservedAt,
          symbol: 'AAPL',
          exitFeatureFlags: winnerHoldOnly,
          winnerHoldExtension: extension,
          trigger: { reason: JevExitReason.MaximumHold },
        }),
      )
      expect(exitAtFlattenDue.reason).toBe(JevExitReason.MaximumHold)

      // Profit-target deadline helpers honor the extended deadline.
      const { maximumHoldExitAt: _exitAt, ...profitEvidence } = exitAtFlattenLead.evidence
      const profitExitTarget = {
        ...exitAtFlattenLead,
        reason: JevExitReason.ProfitTarget,
        evidence: {
          ...profitEvidence,
          observedAt: heldScenario.observedAt,
        },
      }
      expect(Result.getOrThrow(jevProfitTargetHoldingDeadlineAt(profitExitTarget))).toBe(window.flattenDueAt)
      if (short) {
        expect(
          Result.getOrThrow(
            jevProfitTargetLimitCeilings(profitExitTarget, heldScenario.observedAt, [
              { symbol: 'AAPL', referencePriceMicros: '99600000' },
            ]),
          ),
        ).toEqual({ AAPL: BigInt(heldScenario.plan.levels.profitLimitPriceMicros) })
      } else {
        expect(
          Result.getOrThrow(
            jevProfitTargetLimitFloors(profitExitTarget, heldScenario.observedAt, [
              { symbol: 'AAPL', referencePriceMicros: '100400000' },
            ]),
          ),
        ).toEqual({ AAPL: BigInt(heldScenario.plan.levels.profitLimitPriceMicros) })
      }

      // Effective schedule helper preserves extended deadline from evidence.
      const eff = effectiveMaximumHoldScheduleFromEvidence(
        { winnerHoldExtension: extension },
        heldScenario.portfolio.entryFills[0]!.occurredAt,
        heldScenario.plan,
        v59,
      )
      expect(eff).toEqual({
        maximumHoldDueAt: window.flattenDueAt,
        ...(window.flattenExitAt === undefined ? {} : { maximumHoldExitAt: window.flattenExitAt }),
      })

      // Second extension is strictly disallowed (alreadyExtended: true).
      const second = jevEffectiveMaximumHoldSchedule(
        heldScenario.portfolio.entryFills[0]!.occurredAt,
        heldScenario.plan,
        v59,
        {
          featureFlags: winnerHoldOnly,
          winnerHoldContext: {
            calendar,
            sessionDate,
            observedAt: heldScenario.observedAt,
            entryPriceMicros: BigInt(100_000_000),
            completedBarCloseMicros: BigInt(short ? 99_000_000 : 101_000_000),
            alreadyExtended: true,
          },
        },
      )
      expect(second.extendedToFlatten).toBe(false)
      expect(second.maximumHoldDueAt).toBe(
        jevMaximumHoldSchedule(heldScenario.portfolio.entryFills[0]!.occurredAt, heldScenario.plan, v59)
          .maximumHoldDueAt,
      )
    },
  )

  test('validateJevPositionEvidence rejects invalid winnerHoldExtension claims', () => {
    const s = managed(150, 'F1_DIR_SEMI', 119, 3)
    const { extension, window } = makeWinnerHoldExtension(s.fixture, s.plan, s.portfolio, s.observedAt, 100.5)
    const baseEvidence = {
      cycleId: s.cycle.identity.cycleId,
      sessionDate,
      protocol: v59,
      portfolio: s.portfolio,
      observedAt: s.observedAt,
      symbol: 'AAPL',
      exitFeatureFlags: winnerHoldOnly,
      winnerHoldExtension: extension,
    }

    // Missing/false recorded flag.
    expect(Result.isFailure(validateJevPositionEvidence({ ...baseEvidence, exitFeatureFlags: bothFlagsOff }))).toBe(
      true,
    )
    // Live flag turned off when caller explicitly passes options.featureFlags.
    expect(Result.isFailure(validateJevPositionEvidence(baseEvidence, { featureFlags: bothFlagsOff }))).toBe(true)
    // Unprofitable checkpoint bar.
    const loser = makeWinnerHoldExtension(s.fixture, s.plan, s.portfolio, s.observedAt, 99.8)
    expect(
      Result.isFailure(validateJevPositionEvidence({ ...baseEvidence, winnerHoldExtension: loser.extension })),
    ).toBe(true)
    // Wrong extended deadline.
    expect(
      Result.isFailure(
        validateJevPositionEvidence({
          ...baseEvidence,
          winnerHoldExtension: { ...extension, extendedMaximumHoldDueAt: at(380, 0) },
        }),
      ),
    ).toBe(true)
    // Before nominal deadline.
    const early = managed(100, 'F1_DIR_SEMI', 119, 3)
    expect(
      Result.isFailure(
        validateJevPositionEvidence({
          ...baseEvidence,
          portfolio: early.portfolio,
          observedAt: early.observedAt,
        }),
      ),
    ).toBe(true)
    // Non-eligible protocol v58.
    expect(Result.isFailure(validateJevPositionEvidence({ ...baseEvidence, protocol: v58 }))).toBe(true)
    // Non-directional tag.
    const nonDir = managed(150, 'F3_W1A_L', 119, 3)
    expect(
      Result.isFailure(
        validateJevPositionEvidence({
          ...baseEvidence,
          portfolio: nonDir.portfolio,
          observedAt: nonDir.observedAt,
        }),
      ),
    ).toBe(true)
    // Ensure nominal window baseline sanity.
    expect(window.checkpointMinute).toBe(121)
  })

  test('restart durability: extension depends strictly on immutable checkpoint bar, not current price', async () => {
    // Winner at checkpoint (minute 121 = 100.5), later dips to 99.7 (still above stop 95) at minute 160.
    const winnerRestart = managed(160, 'F1_DIR_SEMI', 119, 3)
    const winnerBars = makeBarsSnapshot(winnerRestart.fixture, winnerRestart.observedAt, 'single-symbol', (_s, m) =>
      m === 121 ? 100.5 : 99.7,
    )
    const winnerQuote = makePricingSnapshot(winnerRestart.fixture, winnerRestart.observedAt, 99.7)
    const winnerRes = await runManagement({
      ...winnerRestart,
      featureFlags: winnerHoldOnly,
      marketData: {
        check: Effect.void,
        loadSnapshot: (q) =>
          Effect.succeed(q.purpose === IntradaySnapshotPurpose.BreadthRegime ? winnerBars : winnerQuote),
        verifyReference: () => Effect.die('unused'),
      },
    })
    expect(winnerRes._tag).toBe('Wait')
    if (winnerRes._tag === 'Wait') {
      expect(winnerRes.details.waitReason).toBe('JEV_POSITION_HELD')
      expect(winnerRes.details.maximumHoldDueAt).toBe(at(385, 0))
      expect(winnerRes.details.positionHold?.evidence.winnerHoldExtension?.alreadyExtended).toBe(true)
    }

    // Loser at checkpoint (minute 121 = 99.5), later bounces to 101.0 at minute 160 -> MUST NOT extend!
    const loserRestart = managed(160, 'F1_DIR_SEMI', 119, 3)
    const loserBars = makeBarsSnapshot(loserRestart.fixture, loserRestart.observedAt, 'single-symbol', (_s, m) =>
      m === 121 ? 99.5 : 101.0,
    )
    const loserQuote = makePricingSnapshot(loserRestart.fixture, loserRestart.observedAt, 101.0)
    const loserRes = await runManagement({
      ...loserRestart,
      featureFlags: winnerHoldOnly,
      marketData: {
        check: Effect.void,
        loadSnapshot: (q) =>
          Effect.succeed(q.purpose === IntradaySnapshotPurpose.BreadthRegime ? loserBars : loserQuote),
        verifyReference: () => Effect.die('unused'),
      },
    })
    expect(loserRes._tag).toBe('Exit')
    if (loserRes._tag === 'Exit') {
      expect(loserRes.target.reason).toBe(JevExitReason.MaximumHold)
    }
  })

  test('toggle off emits nominal MaximumHold cleanly without JevContractError', async () => {
    const s = managed(150, 'F1_DIR_SEMI', 119, 3)
    const res = await runManagement({
      ...s,
      featureFlags: bothFlagsOff,
      marketData: {
        check: Effect.void,
        loadSnapshot: () => Effect.die('should not load bars when flag is off'),
        verifyReference: () => Effect.die('unused'),
      },
    })
    expect(res._tag).toBe('Exit')
    if (res._tag === 'Exit') {
      expect(res.target.reason).toBe(JevExitReason.MaximumHold)
    }
  })

  test('shortened session caps winner hold extension strictly at half-day close - 5m', () => {
    const halfDayCloseAt = new Date(Date.parse(session.openAt) + 210 * 60_000).toISOString()
    const halfDayCalendar = {
      ...calendar,
      sessions: calendar.sessions.map((day) => (day.date === sessionDate ? { ...day, closeAt: halfDayCloseAt } : day)),
      providerSessions: calendar.providerSessions.map((day) =>
        day.date === sessionDate ? { ...day, regularCloseAt: halfDayCloseAt } : day,
      ),
    }
    const s = managed(150, 'F1_DIR_SEMI', 119, 3)
    const window = xenonWinnerHoldWindow(
      v59,
      s.plan,
      s.portfolio.entryFills[0]!.occurredAt,
      halfDayCalendar,
      sessionDate,
    )
    expect(window).toBeDefined()
    expect(window!.flattenMinute).toBe(205)
    expect(window!.flattenDueAt).toBe(at(205, 0))
    expect(window!.flattenExitAt).toBe(at(204, 30))
  })

  test('protective exits never delay when feature flag service defects or throws', async () => {
    const brokenFlags = Layer.succeed(BaynFeatureFlagsService, {
      evaluateBoolean: () => Effect.die(new Error('flipt exploded')),
      snapshot: Effect.die(new Error('flipt exploded')),
    })

    // ProtectionReleased fast-path.
    const released = managed(100, 'F1_DIR_SEMI', 119, 3, { exitRequestedAt: at(99, 0) })
    const releasedRes = await runManagement({
      ...released,
      serviceLayer: brokenFlags,
      marketData: {
        check: Effect.void,
        loadSnapshot: () => Effect.die('unused'),
        verifyReference: () => Effect.die('unused'),
      },
    })
    expect(releasedRes._tag).toBe('Exit')
    if (releasedRes._tag === 'Exit') expect(releasedRes.target.reason).toBe(JevExitReason.ProtectionReleased)

    // ProtectiveStop during extended window when flag service fails.
    const stopped = managed(150, 'F1_DIR_SEMI', 119, 3)
    const stopPricing = makePricingSnapshot(stopped.fixture, stopped.observedAt, 94.5)
    const stoppedRes = await runManagement({
      ...stopped,
      serviceLayer: brokenFlags,
      marketData: {
        check: Effect.void,
        loadSnapshot: () => Effect.succeed(stopPricing),
        verifyReference: () => Effect.die('unused'),
      },
    })
    expect(stoppedRes._tag).toBe('Exit')
    if (stoppedRes._tag === 'Exit') expect(stoppedRes.target.reason).toBe(JevExitReason.MaximumHold)

    // Missing/failing checkpoint snapshot fails closed to nominal MaximumHold.
    const missingBars = await runManagement({
      ...stopped,
      featureFlags: winnerHoldOnly,
      marketData: {
        check: Effect.void,
        loadSnapshot: () => Effect.die(new Error('bars unavailable')),
        verifyReference: () => Effect.die('unused'),
      },
    })
    expect(missingBars._tag).toBe('Exit')
    if (missingBars._tag === 'Exit') expect(missingBars.target.reason).toBe(JevExitReason.MaximumHold)

    // ProtectiveStop still triggers immediately DURING an extended hold (checkpoint winner, later stops out).
    const extendedStop = managed(150, 'F1_DIR_SEMI', 119, 3)
    const winnerBars = makeBarsSnapshot(extendedStop.fixture, extendedStop.observedAt, 'single-symbol', (_s, m) =>
      m === 121 ? 100.5 : 94.5,
    )
    const extendedStopRes = await runManagement({
      ...extendedStop,
      featureFlags: winnerHoldOnly,
      marketData: {
        check: Effect.void,
        loadSnapshot: (q) =>
          Effect.succeed(q.purpose === IntradaySnapshotPurpose.BreadthRegime ? winnerBars : stopPricing),
        verifyReference: () => Effect.die('unused'),
      },
    })
    expect(extendedStopRes._tag).toBe('Exit')
    if (extendedStopRes._tag === 'Exit') {
      expect(extendedStopRes.target.reason).toBe(JevExitReason.ProtectiveStop)
      expect(extendedStopRes.target.evidence.winnerHoldExtension?.alreadyExtended).toBe(true)
    }

    // ProtectiveStop before nominal deadline never even calls the broken flag service.
    const preDeadlineStop = managed(100, 'F1_DIR_SEMI', 119, 3)
    const preDeadlinePricing = makePricingSnapshot(preDeadlineStop.fixture, preDeadlineStop.observedAt, 94.5)
    const preDeadlineRes = await runManagement({
      ...preDeadlineStop,
      serviceLayer: brokenFlags,
      marketData: {
        check: Effect.void,
        loadSnapshot: () => Effect.succeed(preDeadlinePricing),
        verifyReference: () => Effect.die('unused'),
      },
    })
    expect(preDeadlineRes._tag).toBe('Exit')
    if (preDeadlineRes._tag === 'Exit') {
      expect(preDeadlineRes.target.reason).toBe(JevExitReason.ProtectiveStop)
    }
  })
})

describe('xenonMatureGivebackExit real BreadthRegime evidence and zero false positives', () => {
  test.each([
    { tag: 'F1_DIR_SEMI' as const, hold: 119, sourceEnd: 3, minute: 85, short: false, peak: 101.0, latest: 100.4 },
    { tag: 'P2_MID_SEMI' as const, hold: 149, sourceEnd: 181, minute: 265, short: false, peak: 100.8, latest: 100.3 },
    { tag: 'F1_DIR_ETF' as const, hold: 119, sourceEnd: 3, minute: 85, short: true, peak: 99.0, latest: 99.6 },
  ])(
    'fires XenonMatureGiveback for %s (short=%s) and cold-decodes cleanly',
    async ({ tag, hold, sourceEnd, minute, short, peak, latest }) => {
      const s = managed(minute, tag, hold, sourceEnd, { short })
      const breadth = makeBarsSnapshot(s.fixture, s.observedAt, 'breadth', (symbol, barMinute) => {
        if (symbol !== 'AAPL') return 100
        if (barMinute === sourceEnd + 10) return peak
        if (barMinute === minute - 1) return latest
        return 100
      })
      const pricing = makePricingSnapshot(s.fixture, s.observedAt, short ? latest : latest)
      const res = await runManagement({
        ...s,
        featureFlags: matureGivebackOnly,
        marketData: {
          check: Effect.void,
          loadSnapshot: (q) => Effect.succeed(q.purpose === IntradaySnapshotPurpose.BreadthRegime ? breadth : pricing),
          verifyReference: () => Effect.die('unused'),
        },
      })
      expect(res._tag).toBe('Exit')
      if (res._tag !== 'Exit') throw new Error('Expected mature giveback exit')
      expect(res.target.reason).toBe(JevExitReason.XenonMatureGiveback)
      expect(Result.getOrThrow(Schema.decodeUnknownResult(JevExitTargetSchema)(res.target))).toEqual(res.target)
      expect(liquidationReasonUrgency(JevExitReason.ProtectiveStop)).toBeLessThan(
        liquidationReasonUrgency(JevExitReason.XenonMatureGiveback),
      )
      expect(liquidationReasonUrgency(JevExitReason.MaximumHold)).toBeLessThan(
        liquidationReasonUrgency(JevExitReason.XenonMatureGiveback),
      )
    },
  )

  test('zero false positives: wall-clock 75m vs completed 74m, missing latest bar, sub-50bp peak, sub-50% giveback, flag off, v58, LIVE, non-directional', () => {
    // Wall-clock hold is 75m (firstFill = 3:40, observedAt = 78:45), completed bar minuteEnd = 78:00 -> completedHoldMinutes = 74 < 75.
    const almostMature = managed(78, 'F1_DIR_SEMI', 119, 3, { seconds: 45 })
    const almostBreadth = makeBarsSnapshot(almostMature.fixture, almostMature.observedAt, 'breadth', (sym, m) =>
      sym === 'AAPL' && m === 15 ? 101.0 : sym === 'AAPL' && m === 77 ? 100.2 : 100,
    )
    expect(
      Result.getOrThrow(
        xenonMatureGivebackCrossed({
          protocol: v59,
          plan: almostMature.plan,
          portfolio: almostMature.portfolio,
          snapshot: almostBreadth,
          observedAt: almostMature.observedAt,
          featureFlags: matureGivebackOnly,
        }),
      ),
    ).toBe(false)

    // Missing latest completed bar -> false.
    const s = managed(85, 'F1_DIR_SEMI', 119, 3)
    const missingLatest = makeBarsSnapshot(s.fixture, s.observedAt, 'breadth', (sym, m) => {
      if (sym !== 'AAPL') return 100
      if (m === 84) return null
      if (m === 15) return 101.0
      return 100.2
    })
    expect(
      Result.getOrThrow(
        xenonMatureGivebackCrossed({
          protocol: v59,
          plan: s.plan,
          portfolio: s.portfolio,
          snapshot: missingLatest,
          observedAt: s.observedAt,
          featureFlags: matureGivebackOnly,
        }),
      ),
    ).toBe(false)

    // Peak < 50bp -> false.
    const lowPeak = makeBarsSnapshot(s.fixture, s.observedAt, 'breadth', (sym, m) =>
      sym === 'AAPL' && m === 15 ? 100.4 : sym === 'AAPL' && m === 84 ? 100.1 : 100,
    )
    expect(
      Result.getOrThrow(
        xenonMatureGivebackCrossed({
          protocol: v59,
          plan: s.plan,
          portfolio: s.portfolio,
          snapshot: lowPeak,
          observedAt: s.observedAt,
          featureFlags: matureGivebackOnly,
        }),
      ),
    ).toBe(false)

    // Giveback < 50% of peak -> false.
    const smallGiveback = makeBarsSnapshot(s.fixture, s.observedAt, 'breadth', (sym, m) =>
      sym === 'AAPL' && m === 15 ? 101.0 : sym === 'AAPL' && m === 84 ? 100.6 : 100,
    )
    expect(
      Result.getOrThrow(
        xenonMatureGivebackCrossed({
          protocol: v59,
          plan: s.plan,
          portfolio: s.portfolio,
          snapshot: smallGiveback,
          observedAt: s.observedAt,
          featureFlags: matureGivebackOnly,
        }),
      ),
    ).toBe(false)

    // Flag off, v58, non-directional tag -> false.
    const validGiveback = makeBarsSnapshot(s.fixture, s.observedAt, 'breadth', (sym, m) =>
      sym === 'AAPL' && m === 15 ? 101.0 : sym === 'AAPL' && m === 84 ? 100.4 : 100,
    )
    expect(
      Result.getOrThrow(
        xenonMatureGivebackCrossed({
          protocol: v59,
          plan: s.plan,
          portfolio: s.portfolio,
          snapshot: validGiveback,
          observedAt: s.observedAt,
          featureFlags: bothFlagsOff,
        }),
      ),
    ).toBe(false)
    expect(
      Result.getOrThrow(
        xenonMatureGivebackCrossed({
          protocol: v58,
          plan: s.plan,
          portfolio: s.portfolio,
          snapshot: validGiveback,
          observedAt: s.observedAt,
          featureFlags: matureGivebackOnly,
        }),
      ),
    ).toBe(false)

    // Non-directional tag.
    const nonDir = managed(85, 'F3_W1B_ETF', 90, 3)
    expect(
      Result.getOrThrow(
        xenonMatureGivebackCrossed({
          protocol: v59,
          plan: nonDir.plan,
          portfolio: nonDir.portfolio,
          snapshot: validGiveback,
          observedAt: nonDir.observedAt,
          featureFlags: matureGivebackOnly,
        }),
      ),
    ).toBe(false)

    // decideJevExit rejects tampered feed / universe / missing exitFeatureFlags.
    expect(
      Result.isFailure(
        decideJevExit({
          cycleId: s.cycle.identity.cycleId,
          sessionDate,
          protocol: v59,
          portfolio: s.portfolio,
          observedAt: s.observedAt,
          symbol: 'AAPL',
          trigger: {
            reason: JevExitReason.XenonMatureGiveback,
            manifest: validGiveback.manifest,
            rows: Result.getOrThrow(persistIntradayRecordRows(validGiveback)),
          },
        }),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        decideJevExit({
          cycleId: s.cycle.identity.cycleId,
          sessionDate,
          protocol: v59,
          portfolio: s.portfolio,
          observedAt: s.observedAt,
          symbol: 'AAPL',
          exitFeatureFlags: matureGivebackOnly,
          trigger: {
            reason: JevExitReason.XenonMatureGiveback,
            manifest: { ...validGiveback.manifest, feed: 'sip' },
            rows: Result.getOrThrow(persistIntradayRecordRows(validGiveback)),
          },
        }),
      ),
    ).toBe(true)
  })

  test('BreadthRegime unavailable falls through cleanly to JevPositionHold and ProtectiveStop wins priority', async () => {
    const s = managed(85, 'F1_DIR_SEMI', 119, 3)
    const pricing = makePricingSnapshot(s.fixture, s.observedAt, 100.2)
    const heldRes = await runManagement({
      ...s,
      featureFlags: matureGivebackOnly,
      marketData: {
        check: Effect.void,
        loadSnapshot: (q) =>
          q.purpose === IntradaySnapshotPurpose.BreadthRegime
            ? Effect.fail(
                retryableOperationalError({
                  component: 'market-data',
                  operation: 'load-snapshot',
                  message: 'breadth temporarily unavailable',
                }),
              )
            : Effect.succeed(pricing),
        verifyReference: () => Effect.die('unused'),
      },
    })
    expect(heldRes._tag).toBe('Wait')
    if (heldRes._tag === 'Wait') {
      expect(heldRes.details.waitReason).toBe('JEV_POSITION_HELD')
    }

    // ProtectiveStop takes priority over mature giveback.
    const stopPricing = makePricingSnapshot(s.fixture, s.observedAt, 94.5)
    const stopRes = await runManagement({
      ...s,
      featureFlags: matureGivebackOnly,
      marketData: {
        check: Effect.void,
        loadSnapshot: (q) =>
          q.purpose === IntradaySnapshotPurpose.BreadthRegime
            ? Effect.die('ProtectiveStop must win before breadth read')
            : Effect.succeed(stopPricing),
        verifyReference: () => Effect.die('unused'),
      },
    })
    expect(stopRes._tag).toBe('Exit')
    if (stopRes._tag === 'Exit') {
      expect(stopRes.target.reason).toBe(JevExitReason.ProtectiveStop)
    }
  })

  test('xenonExitCheckpoint suppresses P2_EXIT only when winnerHoldExtended is true and strictly before flatten', () => {
    const s = managed(330, 'P2_MID_SEMI', 149, 181)
    expect(xenonExitCheckpoint(v59, s.plan, calendar, sessionDate, at(330), s.portfolio)).toBe(
      JevExitReason.XenonPhaseClose,
    )
    expect(
      xenonExitCheckpoint(v59, s.plan, calendar, sessionDate, at(330), s.portfolio, {
        winnerHoldExtended: true,
      }),
    ).toBeUndefined()
    // At flatten (minute 385), P2_EXIT is no longer suppressed even if winnerHoldExtended is set.
    expect(
      xenonExitCheckpoint(v59, s.plan, calendar, sessionDate, at(386), s.portfolio, {
        winnerHoldExtended: true,
      }),
    ).toBe(JevExitReason.XenonPhaseClose)
    expect(jevMaximumHoldDueAt(s.portfolio.entryFills[0]!.occurredAt, 149)).toBe(at(330, 40))
  })
})
