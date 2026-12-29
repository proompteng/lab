import { describe, expect, test } from 'bun:test'
import { Effect, Layer, Result, Schema } from 'effect'

import { TestClock } from 'effect/testing'

import { CycleState } from '../cycle/model'
import { OrderSide, OrderStatus, OrderType, TimeInForce } from '../execution/contracts'
import { decidePositionProtection } from '../execution/position-protection'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import { persistIntradayRecordRows } from '../market-data/intraday/verification'
import type { VerifiedStrategyMarketSnapshot } from '../market-data/streaming/snapshot'
import { regularEquitySessions } from '../market-hours'
import { liquidationReasonUrgency } from '../observe-composition/multi-symbol-protection-machine'
import { reconciledStateHash } from '../reconciliation/broker-model'
import { makeIntradayMomentumTestSnapshot } from '../strategy/intraday-momentum/test-support'
import { streamingFixtureFromRaw, streamingFixtureRequest } from '../testing/streaming-market-fixture'
import { decideJevExit, JevExitReason, JevExitTargetSchema, validateJevPositionEvidence } from './exit'
import { decideJevPositionHold } from './hold'
import { nativeJevFixture } from './native.test-support'
import { decodeJevPortfolio, JevPositionStore, JevPurpose, type JevManagedPortfolio } from './portfolio'
import {
  candidateJevProtocolV55Document,
  candidateJevProtocolV58Document,
  candidateJevProtocolV59Document,
  candidateJevProtocolV59Identity,
  candidateJevProtocolV60Document,
  candidateJevProtocolV60Identity,
  candidateJevProtocolV60RollingThesisExitDocument,
  candidateJevProtocolV60RollingThesisExitIdentity,
  decodeJevProtocol,
  matchesQualifyingJevProtocolIdentity,
  sourceJevProtocolDocument,
  usesReconciledXenonBaskets,
  usesXenonRollingThesisInvalidation,
  v59EquityPolicyHash,
  v60EquityPolicyHash,
  v60RollingThesisExitEquityPolicyHash,
} from './protocol'
import { evaluateJevPositionManagement, jevBreadthRegimeQuery, jevPricingQuery } from './runtime'
import { evaluateXenonRollingThesisInvalidation } from './xenon-rolling-thesis-exit'

const v58 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV58Document))
const v59 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV59Document))
const v60 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV60Document))
const v60Thesis = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV60RollingThesisExitDocument))

const { calendar, sessionDate } = streamingFixtureRequest()
const session = regularEquitySessions(calendar).find((day) => day.date === sessionDate)!
const openMs = Date.parse(session.openAt)
const at = (minute: number, seconds = 0) => new Date(openMs + minute * 60_000 + seconds * 1000).toISOString()

const xenonHistory = Array.from({ length: 10 }, (_, index) => ({
  sessionDate: new Date(Date.parse('2026-08-03T00:00:00Z') + (index + Math.floor(index / 5) * 2) * 86_400_000)
    .toISOString()
    .slice(0, 10),
  symbols: Object.fromEntries(
    v60.candidateSymbols.map((symbol) => [symbol, { close: 100, rangeBps: 200, volume: 50_000 }]),
  ),
}))

const makeManagedP2 = (options?: {
  readonly side?: 'LONG' | 'SHORT'
  readonly tag?: 'P2_MID_SEMI' | 'P2_MID_ETF' | 'F3_W1A_L' | 'F3_W1B_ETF'
  readonly entryMinute?: number
  readonly observedMinute?: number
  readonly observedSeconds?: number
  readonly fillMinute?: number
  readonly fillSeconds?: number
  readonly entryPriceMicros?: bigint
  readonly stopPriceMicros?: bigint
  readonly stopLimitPriceMicros?: bigint
  readonly profitLimitPriceMicros?: bigint
  readonly shares?: bigint
  readonly includeHistory?: boolean
  readonly exitRequestedAt?: string | null
  readonly extraFillAt?: string
  readonly entryFeeMicros?: string
  readonly symbol?: string
  readonly holdMinutes?: number
}) => {
  const side = options?.side ?? 'LONG'
  const short = side === 'SHORT'
  const symbol = options?.symbol ?? 'AAPL'
  const tag = options?.tag ?? 'P2_MID_SEMI'
  const entryMinute = options?.entryMinute ?? 45
  const observedMinute = options?.observedMinute ?? 61
  const observedSeconds = options?.observedSeconds ?? 2
  const fillMinute = options?.fillMinute ?? entryMinute + 1
  const fillSeconds = options?.fillSeconds ?? 20
  const holdMinutes = options?.holdMinutes ?? (tag === 'F3_W1B_ETF' ? 90 : tag.startsWith('P2_') ? 149 : 119)
  const shares = options?.shares ?? 5n
  const entryPriceMicros = options?.entryPriceMicros ?? 100_000_000n
  const stopPriceMicros = options?.stopPriceMicros ?? (short ? 101_500_000n : 98_500_000n)
  const stopLimitPriceMicros = options?.stopLimitPriceMicros ?? (short ? 101_703_000n : 98_303_000n)
  const profitLimitPriceMicros = options?.profitLimitPriceMicros ?? (short ? 85_000_000n : 115_000_000n)
  const observedAt = at(observedMinute, observedSeconds)

  const fixture = nativeJevFixture(JevPurpose.Manage, observedAt, 'paper', candidateJevProtocolV55Document)
  const original = fixture.portfolio
  if (original.purpose !== JevPurpose.Manage) throw new Error('Expected held portfolio')
  const basePlan = original.exitPolicy.plans['AAPL']
  if (basePlan?.schemaVersion !== 'bayn.jev-funded-exit-plan.v4') throw new Error('Expected long base plan')

  const qtyAtoms = shares * 1_000_000_000n
  const absCostMicros = shares * entryPriceMicros
  const sourceEndAt = at(entryMinute + 1, 0)
  const entryFeeMicros = options?.entryFeeMicros ?? '0'

  const baseEntryOrder = original.brokerState.orders[0]!
  const entryOrder = {
    ...baseEntryOrder,
    symbol,
    side: short ? OrderSide.Sell : OrderSide.Buy,
    quantityAtoms: qtyAtoms.toString(),
    filledQuantityAtoms: qtyAtoms.toString(),
    limitPriceMicros: entryPriceMicros.toString(),
    status: OrderStatus.Filled,
  }
  const stopOrder = {
    ...entryOrder,
    brokerOrderId: 'stop-1',
    clientOrderId: 'stop-client-1',
    side: short ? OrderSide.Buy : OrderSide.Sell,
    orderType: OrderType.StopLimit,
    timeInForce: TimeInForce.Day,
    stopPriceMicros: stopPriceMicros.toString(),
    limitPriceMicros: stopLimitPriceMicros.toString(),
    quantityAtoms: qtyAtoms.toString(),
    filledQuantityAtoms: '0',
    status: OrderStatus.New,
  }
  const orders = [entryOrder, stopOrder]

  const basePos = original.brokerState.positions[0]!
  const position = {
    ...basePos,
    symbol,
    quantityAtoms: (short ? -qtyAtoms : qtyAtoms).toString(),
    averageEntryPriceMicros: entryPriceMicros.toString(),
    costBasisMicros: (short ? -absCostMicros : absCostMicros).toString(),
    marketPriceMicros: entryPriceMicros.toString(),
    marketValueMicros: (short ? -absCostMicros : absCostMicros).toString(),
    unrealizedPnlMicros: '0',
  }

  const baseFill = original.entryFills[0]!
  const firstFillAtoms = options?.extraFillAt === undefined ? qtyAtoms : qtyAtoms - 1_000_000_000n
  const entryFills = [
    {
      ...baseFill,
      symbol,
      side: entryOrder.side,
      quantityAtoms: firstFillAtoms.toString(),
      priceAtoms: (entryPriceMicros * 1_000n).toString(),
      feeMicros: entryFeeMicros,
      occurredAt: at(fillMinute, fillSeconds),
    },
    ...(options?.extraFillAt === undefined
      ? []
      : [
          {
            ...baseFill,
            fillId: 'fill-late-2',
            symbol,
            side: entryOrder.side,
            quantityAtoms: '1000000000',
            priceAtoms: (entryPriceMicros * 1_000n).toString(),
            feeMicros: '0',
            occurredAt: options.extraFillAt,
          },
        ]),
  ]

  const plan = short
    ? {
        schemaVersion: 'bayn.jev-short-funded-exit-plan.v1' as const,
        levels: {
          schemaVersion: 'bayn.jev-short-strategy-exit-plan.v1' as const,
          positionSide: 'SHORT' as const,
          rule: 'source-anchored-complete-plan' as const,
          proposalId: basePlan.levels.proposalId,
          source: { setup: 'XENON_V2D' as const, tag, targetBasis: 'PROTECTIVE_BRACKET' as const },
          symbol,
          sourceStartAt: session.openAt,
          sourceEndAt,
          maximumHoldingMinutes: holdMinutes,
          minimumEntryPriceMicros: entryPriceMicros.toString(),
          stopPriceMicros: stopPriceMicros.toString(),
          stopLimitPriceMicros: stopLimitPriceMicros.toString(),
          profitLimitPriceMicros: profitLimitPriceMicros.toString(),
        },
        maximumQuantityAtoms: qtyAtoms.toString(),
        saleNetProceedsMicros: absCostMicros.toString(),
        collateralMicros: ((absCostMicros * 3n) / 2n).toString(),
        estimatedStopPnlMicros: '-10000000',
        estimatedTargetPnlMicros: '50000000',
      }
    : {
        schemaVersion: 'bayn.jev-funded-exit-plan.v4' as const,
        levels: {
          ...basePlan.levels,
          source: { setup: 'XENON_V2D' as const, tag, targetBasis: 'PROTECTIVE_BRACKET' as const },
          symbol,
          sourceStartAt: session.openAt,
          sourceEndAt,
          maximumHoldingMinutes: holdMinutes,
          maximumEntryPriceMicros: entryPriceMicros.toString(),
          stopPriceMicros: stopPriceMicros.toString(),
          stopLimitPriceMicros: stopLimitPriceMicros.toString(),
          profitLimitPriceMicros: profitLimitPriceMicros.toString(),
        },
        maximumQuantityAtoms: qtyAtoms.toString(),
        acquisitionCostMicros: absCostMicros.toString(),
        estimatedStopNetMicros: (absCostMicros - 10_000_000n).toString(),
        estimatedTargetNetMicros: (absCostMicros + 50_000_000n).toString(),
      }

  const brokerStateBase = {
    ...original.brokerState,
    positions: [position],
    orders,
  }
  const hash = Result.getOrThrow(reconciledStateHash(brokerStateBase))
  const portfolio = Result.getOrThrow(
    decodeJevPortfolio({
      ...original,
      concurrentDisjointPositions: true,
      protectionIntentIds: [entryOrder.intentId],
      exitRequestedAt: options?.exitRequestedAt ?? null,
      brokerState: {
        ...brokerStateBase,
        reconciliation: {
          ...original.brokerState.reconciliation,
          expectedHash: hash,
          observedHash: hash,
        },
      },
      ...(options?.includeHistory === false ? {} : { xenonHistory }),
      entryFills,
      entryInventoryDebit: { quantityAtoms: '0', costBasisMicros: '0' },
      protectionDisposals: { quantityAtoms: '0', costBasisMicros: '0' },
      exitPolicy: {
        ...original.exitPolicy,
        maximumHoldingMinutes: v60.maximumHoldingMinutes,
        plans: { [symbol]: plan },
      },
    }),
  )
  if (portfolio.purpose !== JevPurpose.Manage) throw new Error('Expected managed portfolio')
  return { fixture, portfolio, plan, observedAt, symbol }
}

interface SnapshotOptions {
  readonly protocol?: typeof v60
  readonly observedAt: string
  readonly symbol?: string
  readonly direction?: 'down' | 'up' | 'flat'
  readonly targetCloseAtCheckpoint?: number
  readonly targetEntryClose?: number
  readonly targetBid?: number
  readonly targetAsk?: number
  readonly targetBidSize?: number
  readonly targetAskSize?: number
  readonly quoteEventAt?: string
  readonly quoteIngestedAt?: string
  readonly otherCloseAtCheckpoint?: number
  readonly preEntrySpike?: boolean
  readonly snapbackRecent?: boolean
  readonly omitTargetQuote?: boolean
}

const makeBreadthSnapshot = (fixture: ReturnType<typeof makeManagedP2>['fixture'], opts: SnapshotOptions) => {
  const protocol = opts.protocol ?? v60Thesis
  const symbol = opts.symbol ?? 'AAPL'
  const direction = opts.direction ?? 'down'
  const observedAt = opts.observedAt
  const endMs = Math.floor(Date.parse(observedAt) / 60_000) * 60_000
  const checkpointMinute = (endMs - openMs) / 60_000 - 1
  const entryMinute = 45
  const otherTarget = opts.otherCloseAtCheckpoint ?? (direction === 'down' ? 99.5 : direction === 'up' ? 100.5 : 100.0)
  const targetCheckpoint =
    opts.targetCloseAtCheckpoint ?? (direction === 'down' ? 99.4 : direction === 'up' ? 100.6 : 100.0)
  const targetEntryClose = opts.targetEntryClose ?? 100.0

  const closeAt = (sym: string, minute: number): number => {
    if (minute <= 30) return 100.0
    if (minute <= entryMinute) {
      if (opts.preEntrySpike && sym === symbol) {
        const t = (minute - 30) / (entryMinute - 30)
        return 100.0 + t * (targetCheckpoint - 100.0)
      }
      return sym === symbol ? targetEntryClose : 100.0
    }
    if (opts.preEntrySpike && sym === symbol) return targetCheckpoint
    const t = Math.min(1, (minute - entryMinute) / Math.max(1, checkpointMinute - entryMinute))
    const final = sym === symbol ? targetCheckpoint : otherTarget
    const start = sym === symbol ? targetEntryClose : 100.0
    if (opts.snapbackRecent && sym === symbol && minute >= checkpointMinute - 4) {
      const snap = (minute - (checkpointMinute - 5)) / 5
      const peak = start + 0.85 * (final - start)
      return peak - snap * 0.5 * (final - start)
    }
    return start + t * (final - start)
  }

  const q = Result.getOrThrow(jevBreadthRegimeQuery(fixture.draft, protocol, calendar, observedAt))
  const raw = makeIntradayMomentumTestSnapshot(protocol, { ...q, archiveWatermarks: [] })

  const bars = raw.bars.map((bar) => {
    const minute = Math.round((Date.parse(bar.eventAt) - openMs) / 60_000)
    const c = closeAt(bar.symbol, minute)
    const prevC = closeAt(bar.symbol, Math.max(0, minute - 1))
    const o = prevC
    const h = Math.max(o, c) + 0.01
    const l = Math.min(o, c) - 0.01
    return {
      ...bar,
      open: Number(o.toFixed(4)),
      close: Number(c.toFixed(4)),
      high: Number(h.toFixed(4)),
      low: Number(l.toFixed(4)),
      vwap: Number(((o + c) / 2).toFixed(4)),
      volume: 10_000,
      final: true,
    }
  })

  const defaultQuoteEventAt = new Date(Date.parse(observedAt) - 1_000).toISOString()
  const quoteEventAt = opts.quoteEventAt ?? defaultQuoteEventAt
  const quoteIngestedAt = opts.quoteIngestedAt ?? quoteEventAt

  const quotes = raw.quotes
    .filter((quote) => !(opts.omitTargetQuote === true && quote.symbol === symbol))
    .map((quote) => {
      const c = closeAt(quote.symbol, checkpointMinute)
      const isTarget = quote.symbol === symbol
      const bidPrice = isTarget && opts.targetBid !== undefined ? opts.targetBid : Number((c - 0.005).toFixed(4))
      const askPrice = isTarget && opts.targetAsk !== undefined ? opts.targetAsk : Number((c + 0.005).toFixed(4))
      const bidSize = isTarget && opts.targetBidSize !== undefined ? opts.targetBidSize : 500
      const askSize = isTarget && opts.targetAskSize !== undefined ? opts.targetAskSize : 500
      return {
        ...quote,
        feed: 'iex' as const,
        bidPrice,
        askPrice,
        bidSize,
        askSize,
        eventAt: isTarget ? quoteEventAt : defaultQuoteEventAt,
        ingestedAt: isTarget ? quoteIngestedAt : defaultQuoteEventAt,
      }
    })

  return streamingFixtureFromRaw({ ...raw, bars, quotes }, q).snapshot
}

const makeLiquidationSnapshot = (
  fixture: ReturnType<typeof makeManagedP2>['fixture'],
  protocol: typeof v60,
  observedAt: string,
  symbol: string,
  bidPrice: number,
  askPrice: number,
) => {
  const q = Result.getOrThrow(
    jevPricingQuery(fixture.draft, protocol, calendar, observedAt, [symbol], IntradaySnapshotPurpose.Liquidation),
  )
  const raw = makeIntradayMomentumTestSnapshot(protocol, { ...q, archiveWatermarks: [] })
  const quoteEventAt = new Date(Date.parse(observedAt) - 1_000).toISOString()
  const quotes = raw.quotes.map((quote) =>
    quote.symbol === symbol
      ? { ...quote, bidPrice, askPrice, bidSize: 500, askSize: 500, eventAt: quoteEventAt, ingestedAt: quoteEventAt }
      : quote,
  )
  return streamingFixtureFromRaw({ ...raw, quotes }, q).snapshot
}

const runManagement = (
  fixture: ReturnType<typeof makeManagedP2>['fixture'],
  portfolio: JevManagedPortfolio,
  protocol: typeof v60,
  observedAt: string,
  symbol: string,
  pricing: VerifiedStrategyMarketSnapshot,
  breadth: VerifiedStrategyMarketSnapshot | (() => never),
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
        symbol,
        marketData: {
          check: Effect.void,
          loadSnapshot: (query) => {
            if (query.purpose === IntradaySnapshotPurpose.BreadthRegime) {
              return typeof breadth === 'function' ? Effect.die('unexpected breadth') : Effect.succeed(breadth)
            }
            return Effect.succeed(pricing)
          },
          verifyReference: () => Effect.die('unused'),
        },
      })
    }).pipe(
      Effect.provide(
        Layer.mergeAll(Layer.succeed(JevPositionStore, { read: () => Effect.succeed(portfolio) }), TestClock.layer()),
      ),
    ),
  )

describe('V60 versioned rolling P2 thesis invalidation exit', () => {
  test('keeps pinned V60, V59, and V58 immutable and exposes a distinct versioned identity', () => {
    expect(v60EquityPolicyHash).toBe('1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab')
    expect(v59EquityPolicyHash).toBe('4434dd22b49c179c597ed344c88618c0d60e03bfb1ae90ed79fb452bcf4e9d89')
    expect(candidateJevProtocolV60Identity.protocolHash).toBe(
      'bbf18055a5feab8c4529f7dd0a6eebeb5659e5cdc7c4bc67ec427bcb0d5933d9',
    )
    expect(candidateJevProtocolV59Identity.protocolHash).toBe(
      'f6b0f64f33020871a350e2e053285d614e4d85f695616bf78362b6578673d452',
    )

    expect(v60RollingThesisExitEquityPolicyHash).not.toBe(v60EquityPolicyHash)
    expect(candidateJevProtocolV60RollingThesisExitIdentity.protocolHash).not.toBe(
      candidateJevProtocolV60Identity.protocolHash,
    )
    expect(usesXenonRollingThesisInvalidation(v58)).toBe(false)
    expect(usesXenonRollingThesisInvalidation(v59)).toBe(false)
    expect(usesXenonRollingThesisInvalidation(v60)).toBe(false)
    expect(usesXenonRollingThesisInvalidation(v60Thesis)).toBe(true)
    expect(usesReconciledXenonBaskets(v60Thesis)).toBe(true)
    expect(sourceJevProtocolDocument(v60Thesis)).toBe(candidateJevProtocolV60RollingThesisExitDocument)
    expect(
      matchesQualifyingJevProtocolIdentity(v60Thesis, candidateJevProtocolV60RollingThesisExitIdentity.protocolHash),
    ).toBe(true)
    expect(matchesQualifyingJevProtocolIdentity(v60Thesis, candidateJevProtocolV60Identity.protocolHash)).toBe(false)
  })

  test('causal LONG comparison: pinned V60 holds through overturned thesis while versioned V60 exits early with strictly smaller loss', async () => {
    const held = makeManagedP2({ side: 'LONG', shares: 100n, entryPriceMicros: 100_000_000n })
    const pricing = makeLiquidationSnapshot(held.fixture, v60Thesis, held.observedAt, held.symbol, 99.39, 99.4)
    const breadth = makeBreadthSnapshot(held.fixture, {
      protocol: v60Thesis,
      observedAt: held.observedAt,
      direction: 'down',
      targetBid: 99.39,
      targetAsk: 99.4,
    })

    // Prior V60 / V59 / V58 hold through the exact same flipped evidence and reject forged triggers.
    for (const legacy of [v58, v59, v60]) {
      const legacyPricing = makeLiquidationSnapshot(held.fixture, legacy, held.observedAt, held.symbol, 99.39, 99.4)
      const legacyResult = await runManagement(
        held.fixture,
        held.portfolio,
        legacy,
        held.observedAt,
        held.symbol,
        legacyPricing,
        () => {
          throw new Error('legacy protocol must not request breadth for thesis invalidation')
        },
      )
      expect(legacyResult).toMatchObject({ _tag: 'Wait', details: { waitReason: 'JEV_POSITION_HELD' } })

      const forged = decideJevExit({
        cycleId: held.fixture.draft.identity.cycleId,
        sessionDate,
        protocol: legacy,
        portfolio: held.portfolio,
        observedAt: held.observedAt,
        symbol: held.symbol,
        trigger: {
          reason: JevExitReason.XenonThesisInvalidation,
          manifest: breadth.manifest,
          rows: Result.getOrThrow(persistIntradayRecordRows(breadth)),
        },
      })
      expect(Result.isFailure(forged)).toBe(true)
    }

    // Versioned V60 exits cleanly at the scheduled rolling checkpoint.
    const result = await runManagement(
      held.fixture,
      held.portfolio,
      v60Thesis,
      held.observedAt,
      held.symbol,
      pricing,
      breadth,
    )
    expect(result._tag).toBe('Exit')
    if (result._tag !== 'Exit') throw new Error('Expected XenonThesisInvalidation exit')
    expect(result.target.reason).toBe(JevExitReason.XenonThesisInvalidation)
    expect(result.target.symbols).toEqual([held.symbol])
    expect(result.target.targetWeights).toEqual({ [held.symbol]: 0 })
    expect(Result.getOrThrow(Schema.decodeUnknownResult(JevExitTargetSchema)(result.target))).toEqual(result.target)

    const symbolQuote = breadth.latestQuotes[held.symbol]!
    expect(result.target.commitDeadlineAt).toBe(
      new Date(Date.parse(symbolQuote.eventAt) + v60Thesis.maximumQuoteAgeMs).toISOString(),
    )

    // Paired causal economics: early liquidation beats armed stop-limit fill by > 80bp on 100 shares.
    const earlyProceeds = 99.39 * (1 - 10 / 10_000) * 100
    const stopLimitProceeds = 98.303 * 100
    expect(earlyProceeds).toBeLessThan(100 * 100)
    expect(earlyProceeds).toBeGreaterThan(stopLimitProceeds)

    // Urgency and position-protection wiring preserve native stop cancellation order.
    expect(liquidationReasonUrgency(JevExitReason.XenonThesisInvalidation)).toBe(
      liquidationReasonUrgency(JevExitReason.RegimeFlipExit),
    )
    expect(liquidationReasonUrgency(JevExitReason.XenonThesisInvalidation)).toBeGreaterThan(
      liquidationReasonUrgency(JevExitReason.ProtectiveStop),
    )
    expect(liquidationReasonUrgency(JevExitReason.XenonThesisInvalidation)).toBeLessThan(
      liquidationReasonUrgency(JevExitReason.XenonPhaseClose),
    )
    const protectionAction = decidePositionProtection({
      plan: held.plan,
      entry: { _tag: 'Settled' },
      quantityAtoms: 100_000_000_000n,
      protection: {
        _tag: 'Armed',
        intentId: 'stop-intent',
        method: 'BRACKET',
        quantityAtoms: 100_000_000_000n,
        stopPriceMicros: 98_500_000n,
        stopLimitPriceMicros: 98_303_000n,
        profitLimitPriceMicros: 115_000_000n,
      },
      exitDue: false,
      exitTarget: result.target,
      observedAt: held.observedAt,
    })
    expect(protectionAction).toEqual({ _tag: 'CancelProtection', intentId: 'stop-intent' })
  })

  test('SHORT P2_MID thesis invalidation exits cleanly when upside overturns the short case', async () => {
    const held = makeManagedP2({ side: 'SHORT', shares: 100n, entryPriceMicros: 100_000_000n })
    const pricing = makeLiquidationSnapshot(held.fixture, v60Thesis, held.observedAt, held.symbol, 100.6, 100.61)
    const breadth = makeBreadthSnapshot(held.fixture, {
      protocol: v60Thesis,
      observedAt: held.observedAt,
      direction: 'up',
      targetBid: 100.6,
      targetAsk: 100.61,
    })

    const result = await runManagement(
      held.fixture,
      held.portfolio,
      v60Thesis,
      held.observedAt,
      held.symbol,
      pricing,
      breadth,
    )
    expect(result._tag).toBe('Exit')
    if (result._tag !== 'Exit') throw new Error('Expected SHORT XenonThesisInvalidation exit')
    expect(result.target.reason).toBe(JevExitReason.XenonThesisInvalidation)
    expect(Result.getOrThrow(Schema.decodeUnknownResult(JevExitTargetSchema)(result.target))).toEqual(result.target)

    const symbolQuote = breadth.latestQuotes[held.symbol]!
    expect(result.target.commitDeadlineAt).toBe(
      new Date(Date.parse(symbolQuote.eventAt) + v60Thesis.maximumQuoteAgeMs).toISOString(),
    )

    // Profitable short hold must NOT exit even when direction flips against it.
    const winningShort = makeManagedP2({
      side: 'SHORT',
      shares: 100n,
      entryPriceMicros: 102_000_000n,
      stopPriceMicros: 103_530_000n,
      stopLimitPriceMicros: 103_737_000n,
    })
    const evalWin = Result.getOrThrow(
      evaluateXenonRollingThesisInvalidation({
        protocol: v60Thesis,
        plan: winningShort.plan,
        portfolio: winningShort.portfolio,
        snapshot: breadth,
        sessionDate,
        observedAt: winningShort.observedAt,
        symbol: winningShort.symbol,
      }),
    )
    expect(evalWin.invalidated).toBe(false)
    expect(evalWin.reason).toBe('not-underwater-gross')
  })

  test('adverse cases fail closed and hold position without spurious early exits', async () => {
    const held = makeManagedP2({ side: 'LONG', shares: 100n, entryPriceMicros: 100_000_000n })

    // 1. Red mark without counter-direction benchmark flip.
    const redMarkNoFlip = makeBreadthSnapshot(held.fixture, {
      protocol: v60Thesis,
      observedAt: held.observedAt,
      direction: 'down',
      otherCloseAtCheckpoint: 100.05,
      targetBid: 99.39,
      targetAsk: 99.4,
    })
    expect(
      Result.getOrThrow(
        evaluateXenonRollingThesisInvalidation({
          protocol: v60Thesis,
          plan: held.plan,
          portfolio: held.portfolio,
          snapshot: redMarkNoFlip,
          sessionDate,
          observedAt: held.observedAt,
          symbol: held.symbol,
        }),
      ).invalidated,
    ).toBe(false)

    // 2. Pre-entry move with flat post-entry bar close.
    const preEntrySpike = makeBreadthSnapshot(held.fixture, {
      protocol: v60Thesis,
      observedAt: held.observedAt,
      direction: 'down',
      preEntrySpike: true,
      targetBid: 99.39,
      targetAsk: 99.4,
    })
    const preEntryEval = Result.getOrThrow(
      evaluateXenonRollingThesisInvalidation({
        protocol: v60Thesis,
        plan: held.plan,
        portfolio: held.portfolio,
        snapshot: preEntrySpike,
        sessionDate,
        observedAt: held.observedAt,
        symbol: held.symbol,
      }),
    )
    expect(preEntryEval.invalidated).toBe(false)
    expect(preEntryEval.reason).toBe('no-post-entry-adverse-move')

    // 3. Profitable LONG hold even when universe flips down.
    const winner = makeManagedP2({
      side: 'LONG',
      shares: 100n,
      entryPriceMicros: 98_000_000n,
      stopPriceMicros: 96_530_000n,
      stopLimitPriceMicros: 96_337_000n,
    })
    const downBreadth = makeBreadthSnapshot(winner.fixture, {
      protocol: v60Thesis,
      observedAt: winner.observedAt,
      direction: 'down',
      targetBid: 99.39,
      targetAsk: 99.4,
    })
    expect(
      Result.getOrThrow(
        evaluateXenonRollingThesisInvalidation({
          protocol: v60Thesis,
          plan: winner.plan,
          portfolio: winner.portfolio,
          snapshot: downBreadth,
          sessionDate,
          observedAt: winner.observedAt,
          symbol: winner.symbol,
        }),
      ),
    ).toMatchObject({ invalidated: false, reason: 'not-underwater-gross' })

    // 4. Recent 5m snapback fails observed counter-direction reversal check.
    const snapback = makeBreadthSnapshot(held.fixture, {
      protocol: v60Thesis,
      observedAt: held.observedAt,
      direction: 'down',
      snapbackRecent: true,
      targetBid: 99.39,
      targetAsk: 99.4,
    })
    expect(
      Result.getOrThrow(
        evaluateXenonRollingThesisInvalidation({
          protocol: v60Thesis,
          plan: held.plan,
          portfolio: held.portfolio,
          snapshot: snapback,
          sessionDate,
          observedAt: held.observedAt,
          symbol: held.symbol,
        }),
      ).invalidated,
    ).toBe(false)

    // 5. Quote quality and ambiguity failures.
    for (const badQuoteOpts of [
      { quoteEventAt: new Date(Date.parse(held.observedAt) - v60Thesis.maximumQuoteAgeMs - 1_000).toISOString() },
      { omitTargetQuote: true },
      { targetBidSize: 0 },
      { targetAskSize: 0 },
      { targetBid: 99.41, targetAsk: 99.4 },
      { targetBid: 99.0, targetAsk: 99.8 },
      { targetBid: 99.39, targetAsk: 99.4, targetBidSize: 10 },
    ]) {
      const snap = makeBreadthSnapshot(held.fixture, {
        protocol: v60Thesis,
        observedAt: held.observedAt,
        direction: 'down',
        ...badQuoteOpts,
      })
      const evaluated = Result.getOrThrow(
        evaluateXenonRollingThesisInvalidation({
          protocol: v60Thesis,
          plan: held.plan,
          portfolio: held.portfolio,
          snapshot: snap,
          sessionDate,
          observedAt: held.observedAt,
          symbol: held.symbol,
        }),
      )
      expect(evaluated.invalidated).toBe(false)
    }
    const validSnap = makeBreadthSnapshot(held.fixture, {
      protocol: v60Thesis,
      observedAt: held.observedAt,
      direction: 'down',
      targetBid: 99.39,
      targetAsk: 99.4,
    })
    const sipMutated = {
      ...validSnap,
      latestQuotes: {
        ...validSnap.latestQuotes,
        [held.symbol]: { ...validSnap.latestQuotes[held.symbol]!, feed: 'sip' as const },
      },
    } as VerifiedStrategyMarketSnapshot
    expect(
      Result.getOrThrow(
        evaluateXenonRollingThesisInvalidation({
          protocol: v60Thesis,
          plan: held.plan,
          portfolio: held.portfolio,
          snapshot: sipMutated,
          sessionDate,
          observedAt: held.observedAt,
          symbol: held.symbol,
        }),
      ),
    ).toMatchObject({ invalidated: false, reason: 'unverified-symbol-quote' })

    // 6. Bar ambiguity: duplicate bar, future-ingested bar, missing entry bar.
    const dupBar = validSnap.bars.find((bar) => bar.symbol === held.symbol && bar.eventAt === at(60, 0))!
    const badBarsCases: readonly (readonly [VerifiedStrategyMarketSnapshot, string])[] = [
      [
        {
          ...validSnap,
          bars: [...validSnap.bars, { ...dupBar, sourceOffset: String(BigInt(dupBar.sourceOffset) + 1_000_000n) }],
        } as VerifiedStrategyMarketSnapshot,
        'ambiguous-bars',
      ],
      [
        {
          ...validSnap,
          bars: validSnap.bars.map((bar) =>
            bar.symbol === held.symbol && bar.eventAt === at(60, 0)
              ? { ...bar, ingestedAt: new Date(Date.parse(held.observedAt) + 5_000).toISOString() }
              : bar,
          ),
        } as VerifiedStrategyMarketSnapshot,
        'missing-post-entry-bars',
      ],
      [
        {
          ...validSnap,
          bars: validSnap.bars.filter((bar) => !(bar.symbol === held.symbol && bar.eventAt === at(45, 0))),
        } as VerifiedStrategyMarketSnapshot,
        'missing-post-entry-bars',
      ],
    ]
    for (const [badSnap, expectedReason] of badBarsCases) {
      const evaluated = Result.getOrThrow(
        evaluateXenonRollingThesisInvalidation({
          protocol: v60Thesis,
          plan: held.plan,
          portfolio: held.portfolio,
          snapshot: badSnap,
          sessionDate,
          observedAt: held.observedAt,
          symbol: held.symbol,
        }),
      )
      expect(evaluated).toMatchObject({ invalidated: false, reason: expectedReason })
    }

    // 7. Missing xenonHistory fails closed.
    const noHistory = makeManagedP2({ side: 'LONG', includeHistory: false })
    expect(
      Result.getOrThrow(
        evaluateXenonRollingThesisInvalidation({
          protocol: v60Thesis,
          plan: noHistory.plan,
          portfolio: noHistory.portfolio,
          snapshot: makeBreadthSnapshot(noHistory.fixture, {
            protocol: v60Thesis,
            observedAt: noHistory.observedAt,
            direction: 'down',
            targetBid: 99.39,
            targetAsk: 99.4,
          }),
          sessionDate,
          observedAt: noHistory.observedAt,
          symbol: noHistory.symbol,
        }),
      ),
    ).toMatchObject({ invalidated: false, reason: 'missing-xenon-history' })

    // 8. Zero/unusable rangeBps history fails closed (no fabricated 240bp ATR fallback).
    const zeroRangeHistory = xenonHistory.map((day) => ({
      ...day,
      symbols: Object.fromEntries(Object.entries(day.symbols).map(([sym, stats]) => [sym, { ...stats, rangeBps: 0 }])),
    }))
    const badAtrPortfolio = { ...held.portfolio, xenonHistory: zeroRangeHistory } as JevManagedPortfolio
    expect(
      Result.getOrThrow(
        evaluateXenonRollingThesisInvalidation({
          protocol: v60Thesis,
          plan: held.plan,
          portfolio: badAtrPortfolio,
          snapshot: validSnap,
          sessionDate,
          observedAt: held.observedAt,
          symbol: held.symbol,
        }),
      ),
    ).toMatchObject({ invalidated: false, reason: 'target-not-qualified' })

    // 9. P2_MID_ETF exits on verified counter-direction flip and holds when profitable.
    const etfHeld = makeManagedP2({ side: 'LONG', symbol: 'QQQ', tag: 'P2_MID_ETF' })
    expect(
      Result.getOrThrow(
        evaluateXenonRollingThesisInvalidation({
          protocol: v60Thesis,
          plan: etfHeld.plan,
          portfolio: etfHeld.portfolio,
          snapshot: makeBreadthSnapshot(etfHeld.fixture, {
            protocol: v60Thesis,
            observedAt: etfHeld.observedAt,
            symbol: 'QQQ',
            direction: 'down',
            targetBid: 99.39,
            targetAsk: 99.4,
          }),
          sessionDate,
          observedAt: etfHeld.observedAt,
          symbol: 'QQQ',
        }),
      ),
    ).toMatchObject({ invalidated: true, reason: 'thesis-invalidated' })
    const etfWinner = makeManagedP2({
      side: 'LONG',
      symbol: 'QQQ',
      tag: 'P2_MID_ETF',
      entryPriceMicros: 98_500_000n,
      stopPriceMicros: 97_000_000n,
      stopLimitPriceMicros: 96_800_000n,
    })
    expect(
      Result.getOrThrow(
        evaluateXenonRollingThesisInvalidation({
          protocol: v60Thesis,
          plan: etfWinner.plan,
          portfolio: etfWinner.portfolio,
          snapshot: makeBreadthSnapshot(etfWinner.fixture, {
            protocol: v60Thesis,
            observedAt: etfWinner.observedAt,
            symbol: 'QQQ',
            direction: 'down',
            targetBid: 99.39,
            targetAsk: 99.4,
          }),
          sessionDate,
          observedAt: etfWinner.observedAt,
          symbol: 'QQQ',
        }),
      ),
    ).toMatchObject({ invalidated: false, reason: 'not-underwater-gross' })

    // 10. No strict economic improvement vs armed stop-limit (tightened stop above executable exit).
    const tightStop = makeManagedP2({
      side: 'LONG',
      shares: 100n,
      entryPriceMicros: 100_000_000n,
      stopPriceMicros: 99_350_000n,
      stopLimitPriceMicros: 99_340_000n,
    })
    expect(
      Result.getOrThrow(
        evaluateXenonRollingThesisInvalidation({
          protocol: v60Thesis,
          plan: tightStop.plan,
          portfolio: tightStop.portfolio,
          snapshot: makeBreadthSnapshot(tightStop.fixture, {
            protocol: v60Thesis,
            observedAt: tightStop.observedAt,
            direction: 'down',
            targetBid: 99.39,
            targetAsk: 99.4,
          }),
          sessionDate,
          observedAt: tightStop.observedAt,
          symbol: tightStop.symbol,
        }),
      ),
    ).toMatchObject({ invalidated: false, reason: 'no-loss-reduction-vs-stop-limit' })
  })

  test('enforces rolling checkpoint schedule, decision delay, post-final-fill, and priority order', async () => {
    // Non-checkpoint minute makes zero breadth reads.
    const offGrid = makeManagedP2({ observedMinute: 62, observedSeconds: 2 })
    const offGridPricing = makeLiquidationSnapshot(
      offGrid.fixture,
      v60Thesis,
      offGrid.observedAt,
      offGrid.symbol,
      99.39,
      99.4,
    )
    expect(
      await runManagement(
        offGrid.fixture,
        offGrid.portfolio,
        v60Thesis,
        offGrid.observedAt,
        offGrid.symbol,
        offGridPricing,
        () => {
          throw new Error('off-grid minute must not query breadth')
        },
      ),
    ).toMatchObject({ _tag: 'Wait', details: { waitReason: 'JEV_POSITION_HELD' } })

    // Before decision delay makes zero breadth reads.
    const beforeDelay = makeManagedP2({ observedMinute: 61, observedSeconds: 0.5 })
    const beforeDelayPricing = makeLiquidationSnapshot(
      beforeDelay.fixture,
      v60Thesis,
      beforeDelay.observedAt,
      beforeDelay.symbol,
      99.39,
      99.4,
    )
    expect(
      await runManagement(
        beforeDelay.fixture,
        beforeDelay.portfolio,
        v60Thesis,
        beforeDelay.observedAt,
        beforeDelay.symbol,
        beforeDelayPricing,
        () => {
          throw new Error('before decision delay must not query breadth')
        },
      ),
    ).toMatchObject({ _tag: 'Wait', details: { waitReason: 'JEV_POSITION_HELD' } })

    // Late partial fill inside the checkpoint bar defers invalidation to next checkpoint.
    const lateFill = makeManagedP2({
      observedMinute: 61,
      observedSeconds: 2,
      extraFillAt: at(61, 1),
    })
    const lateFillPricing = makeLiquidationSnapshot(
      lateFill.fixture,
      v60Thesis,
      lateFill.observedAt,
      lateFill.symbol,
      99.39,
      99.4,
    )
    expect(
      await runManagement(
        lateFill.fixture,
        lateFill.portfolio,
        v60Thesis,
        lateFill.observedAt,
        lateFill.symbol,
        lateFillPricing,
        () => {
          throw new Error('checkpoint prior to final fill must not query breadth')
        },
      ),
    ).toMatchObject({ _tag: 'Wait', details: { waitReason: 'JEV_POSITION_HELD' } })

    // Non-P2 wave untouched.
    const opening = makeManagedP2({ tag: 'F3_W1B_ETF', entryMinute: 30, observedMinute: 61, observedSeconds: 2 })
    const openingPricing = makeLiquidationSnapshot(
      opening.fixture,
      v60Thesis,
      opening.observedAt,
      opening.symbol,
      99.39,
      99.4,
    )
    expect(
      await runManagement(
        opening.fixture,
        opening.portfolio,
        v60Thesis,
        opening.observedAt,
        opening.symbol,
        openingPricing,
        () => {
          throw new Error('non-P2 wave must not query breadth for thesis invalidation')
        },
      ),
    ).toMatchObject({ _tag: 'Wait', details: { waitReason: 'JEV_POSITION_HELD' } })

    // ProtectiveStop wins before breadth lookup.
    const held = makeManagedP2({ side: 'LONG', shares: 100n, entryPriceMicros: 100_000_000n })
    const stoppedPricing = makeLiquidationSnapshot(held.fixture, v60Thesis, held.observedAt, held.symbol, 98.4, 98.45)
    const stoppedResult = await runManagement(
      held.fixture,
      held.portfolio,
      v60Thesis,
      held.observedAt,
      held.symbol,
      stoppedPricing,
      () => {
        throw new Error('ProtectiveStop must win before breadth lookup')
      },
    )
    expect(stoppedResult).toMatchObject({ _tag: 'Exit', target: { reason: JevExitReason.ProtectiveStop } })

    // MaximumHold wins with zero snapshot reads.
    const maxHold = makeManagedP2({ entryMinute: 45, observedMinute: 46 + 149, observedSeconds: 20 })
    const maxHoldResult = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(maxHold.observedAt))
        return yield* evaluateJevPositionManagement({
          cycle: {
            ...maxHold.fixture.draft,
            state: CycleState.Active,
            bindings: { decisionHash: maxHold.portfolio.entryDecisionHash },
            stateVersion: 1,
            createdAt: maxHold.observedAt,
            updatedAt: maxHold.observedAt,
          },
          entryDecisionHash: maxHold.portfolio.entryDecisionHash,
          authorityGenerationHash: '1'.repeat(64),
          protocol: v60Thesis,
          calendar,
          brokerState: maxHold.portfolio.brokerState,
          symbol: maxHold.symbol,
          marketData: {
            check: Effect.void,
            loadSnapshot: () => Effect.die('MaximumHold must bypass snapshot reads'),
            verifyReference: () => Effect.die('unused'),
          },
        })
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(JevPositionStore, { read: () => Effect.succeed(maxHold.portfolio) }),
            TestClock.layer(),
          ),
        ),
      ),
    )
    expect(maxHoldResult).toMatchObject({ _tag: 'Exit', target: { reason: JevExitReason.MaximumHold } })

    // ProtectionReleased wins immediately when exitRequestedAt is already set.
    const released = makeManagedP2({ exitRequestedAt: held.observedAt })
    const releasedResult = await runManagement(
      released.fixture,
      released.portfolio,
      v60Thesis,
      released.observedAt,
      released.symbol,
      stoppedPricing,
      () => {
        throw new Error('ProtectionReleased must win before snapshot reads')
      },
    )
    expect(releasedResult).toMatchObject({ _tag: 'Exit', target: { reason: JevExitReason.ProtectionReleased } })

    // Normal valid hold still passes decideJevPositionHold without breaking existing contract.
    expect(
      Result.isSuccess(
        validateJevPositionEvidence({
          cycleId: held.fixture.draft.identity.cycleId,
          sessionDate,
          protocol: v60Thesis,
          portfolio: held.portfolio,
          observedAt: held.observedAt,
          symbol: held.symbol,
        }),
      ),
    ).toBe(true)
    const pricing = makeLiquidationSnapshot(held.fixture, v60Thesis, held.observedAt, held.symbol, 99.39, 99.4)
    expect(
      Result.isSuccess(
        decideJevPositionHold({
          cycleId: held.fixture.draft.identity.cycleId,
          sessionDate,
          protocol: v60Thesis,
          portfolio: held.portfolio,
          observedAt: held.observedAt,
          symbol: held.symbol,
          authorityGenerationHash: '1'.repeat(64),
          source: {
            manifest: pricing.manifest,
            rows: Result.getOrThrow(persistIntradayRecordRows(pricing)),
          },
        }),
      ),
    ).toBe(true)
  })
})
