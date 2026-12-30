import { describe, expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import { MarketCalendarObservationSchema } from '@/src/broker/alpaca/model'
import { normalizeMarketCalendarResult } from '@/src/broker/alpaca/normalizers'
import { BAYN_FEATURE_FLAG_CATALOG } from '@/src/feature-flags/catalog'
import type { FundedEntryExitPlan } from '@/src/strategy/funded-exit-plan'
import { streamingFixtureRequest } from '@/src/testing/streaming-market-fixture'
import { JevExitReason, xenonExitCheckpoint } from './exit'
import { candidateJevProtocolV60Document, candidateJevProtocolV60Identity, decodeJevProtocol } from './protocol'
import { v59EquityPolicyHash, v60EquityPolicyHash } from './protocol-schema'
import { v52CandidateSymbols } from './v47-equity-policy'
import {
  XENON_CONVERSION_POLICY_SCHEMA_VERSION,
  admitsXenonPlannedOrderUnderConversionPolicy,
  decodeXenonConversionPolicy,
  evaluateXenonWinnerHoldAtMaxHold,
  evaluateXenonMaximumHoldConversion,
  evaluateXenonConversionBasket,
  xenonConversionCheckpoint,
  filterXenonPlannedOrdersByConversionPolicy,
  legacyV60XenonConversionPolicy,
  legacyV60XenonConversionPolicyHash,
  openingCoreWinnerHoldConversionPolicy,
  openingCoreWinnerHoldConversionPolicyHash,
  xenonConversionPolicyHash,
} from './xenon-conversion-policy'
import { evaluateXenonPlanWithFullBasket } from './xenon-signals'

const { calendar, sessionDate } = streamingFixtureRequest()
const open = '2026-09-04T13:30:00.000Z'
const at = (minute: number) => new Date(Date.parse(open) + minute * 60_000).toISOString()

const priorDates = [
  '2026-08-21',
  '2026-08-24',
  '2026-08-25',
  '2026-08-26',
  '2026-08-27',
  '2026-08-28',
  '2026-08-31',
  '2026-09-01',
  '2026-09-02',
  '2026-09-03',
] as const

const makeXenonFixture = (m: number, trending = true, protocol?: typeof candidateJevProtocolV60Document) => ({
  ...(protocol === undefined ? {} : { protocol }),
  xenonHistory: priorDates.map((date, index) => ({
    sessionDate: date,
    symbols: Object.fromEntries(
      v52CandidateSymbols.map((symbol) => [
        symbol,
        { close: trending ? 91 + index : 100, rangeBps: 200, volume: symbol === 'QQQ' ? 20_000 : 10_000 },
      ]),
    ),
  })),
  portfolio: { brokerState: { account: { equityMicros: '92905770000' }, positions: [] } },
  snapshot: {
    manifest: { calendar, sessionDate, rangeStartAt: open, rangeEndAt: at(m + 1) },
    bars: v52CandidateSymbols.flatMap((symbol, i) =>
      [0, 1, 29, 45, 75, 150, 180].map((index) => ({
        symbol,
        final: true,
        eventAt: at(index),
        open: 100,
        close: index === 0 ? 100 + i / 100 : index === 150 || index === 45 ? 100 : 101,
        volume: 500,
      })),
    ),
  },
})

const heldPos = (symbol: string, short = false) => ({
  symbol,
  quantityAtoms: short ? '-100000000000' : '100000000000',
  marketPriceMicros: '101000000',
})

const makeEquityCalendar = (date: string, close = '16:00') =>
  Schema.decodeUnknownSync(MarketCalendarObservationSchema)(
    Result.getOrThrow(
      normalizeMarketCalendarResult(
        [
          {
            session_open: '0400',
            session_close: '2000',
            date: date as `${number}-${number}-${number}`,
            open: '09:30',
            close,
          },
        ],
        { start: date as `${number}-${number}-${number}`, end: date as `${number}-${number}-${number}` },
      ),
    ),
  )

const makeExitPlan = (
  symbol: string,
  tag: string,
  side: 'LONG' | 'SHORT',
  maximumHoldingMinutes = 119,
  setup = 'XENON_V2D',
): FundedEntryExitPlan => {
  const levels = {
    symbol,
    source: { setup, tag, targetBasis: 'PROTECTIVE_BRACKET' },
    sourceStartAt: '2026-09-04T13:30:00.000Z',
    sourceEndAt: '2026-09-04T13:32:00.000Z',
    maximumHoldingMinutes,
    stopPriceMicros: side === 'SHORT' ? '101500000' : '98500000',
    stopLimitPriceMicros: side === 'SHORT' ? '101700000' : '98300000',
    profitLimitPriceMicros: side === 'SHORT' ? '85000000' : '115000000',
    proposalId: '0'.repeat(64),
    rule: 'source-anchored-complete-plan',
  }
  if (side === 'SHORT') {
    return {
      schemaVersion: 'bayn.jev-short-funded-exit-plan.v1',
      levels: {
        ...levels,
        schemaVersion: 'bayn.jev-short-strategy-exit-plan.v1',
        positionSide: 'SHORT',
        minimumEntryPriceMicros: '100000000',
      },
      maximumQuantityAtoms: '100000000000',
      saleNetProceedsMicros: '9999000000',
      collateralMicros: '15000000000',
      estimatedStopPnlMicros: '-171000000',
      estimatedTargetPnlMicros: '1499000000',
    } as unknown as FundedEntryExitPlan
  }
  return {
    schemaVersion: 'bayn.jev-funded-exit-plan.v4',
    levels: {
      ...levels,
      schemaVersion: 'bayn.jev-strategy-exit-plan.v4',
      maximumEntryPriceMicros: '100000000',
    },
    maximumQuantityAtoms: '100000000000',
    acquisitionCostMicros: '10001000000',
    estimatedStopNetMicros: '9829000000',
    estimatedTargetNetMicros: '11499000000',
  } as unknown as FundedEntryExitPlan
}

describe('bayn.xenon-conversion-policy.v1', () => {
  test('validates presets, canonical hashes, and rejects invalid policy mutations', () => {
    const decodedLegacy = Result.getOrThrow(decodeXenonConversionPolicy(legacyV60XenonConversionPolicy))
    const decodedOpening = Result.getOrThrow(decodeXenonConversionPolicy(openingCoreWinnerHoldConversionPolicy))

    expect(decodedLegacy).toEqual(legacyV60XenonConversionPolicy)
    expect(decodedOpening).toEqual(openingCoreWinnerHoldConversionPolicy)
    expect(Object.isFrozen(decodedOpening)).toBe(true)
    expect(Object.isFrozen(decodedOpening.winnerHoldAtMaxHold)).toBe(true)
    expect(Object.isFrozen(decodedOpening.winnerHoldAtMaxHold.eligibleTagPrefixes)).toBe(true)

    expect(Result.getOrThrow(xenonConversionPolicyHash(decodedLegacy))).toBe(legacyV60XenonConversionPolicyHash)
    expect(Result.getOrThrow(xenonConversionPolicyHash(decodedOpening))).toBe(openingCoreWinnerHoldConversionPolicyHash)
    expect(legacyV60XenonConversionPolicyHash).not.toBe(openingCoreWinnerHoldConversionPolicyHash)
    expect(decodedOpening.schemaVersion).toBe(XENON_CONVERSION_POLICY_SCHEMA_VERSION)

    const invalidInputs: readonly unknown[] = [
      { ...openingCoreWinnerHoldConversionPolicy, extra: true },
      { ...openingCoreWinnerHoldConversionPolicy, schemaVersion: 'bayn.xenon-conversion-policy.v99' },
      {
        ...openingCoreWinnerHoldConversionPolicy,
        winnerHoldAtMaxHold: { ...openingCoreWinnerHoldConversionPolicy.winnerHoldAtMaxHold, requireFreshQuote: false },
      },
      {
        ...openingCoreWinnerHoldConversionPolicy,
        winnerHoldAtMaxHold: {
          ...openingCoreWinnerHoldConversionPolicy.winnerHoldAtMaxHold,
          eligibleTagPrefixes: ['F1_', 'F1_'],
        },
      },
      {
        ...openingCoreWinnerHoldConversionPolicy,
        winnerHoldAtMaxHold: {
          ...openingCoreWinnerHoldConversionPolicy.winnerHoldAtMaxHold,
          eligibleTagPrefixes: ['P2_MID_'],
        },
      },
      {
        ...openingCoreWinnerHoldConversionPolicy,
        winnerHoldAtMaxHold: {
          ...openingCoreWinnerHoldConversionPolicy.winnerHoldAtMaxHold,
          minimumUnrealizedPnlBps: -1,
        },
      },
      {
        ...openingCoreWinnerHoldConversionPolicy,
        winnerHoldAtMaxHold: {
          ...openingCoreWinnerHoldConversionPolicy.winnerHoldAtMaxHold,
          flattenLeadMinutes: 0,
        },
      },
    ]
    for (const bad of invalidInputs) {
      expect(Result.isFailure(decodeXenonConversionPolicy(bad))).toBe(true)
    }
  })

  test('filters all 11 Xenon tags deterministically under legacy and opening-core policies', () => {
    const allOrders = [
      { action: 'ENTER', tag: 'F1_DIR_SEMI' },
      { action: 'ENTER', tag: 'F1_DIR_ETF' },
      { action: 'ENTER', tag: 'F1_MEGA_HEDGE' },
      { action: 'ENTER', tag: 'F3_W1A_L' },
      { action: 'ENTER', tag: 'F3_W1A_S' },
      { action: 'ENTER', tag: 'F3_W1B_ETF' },
      { action: 'EXIT', tag: 'F3_W1B_DROP' },
      { action: 'ENTER', tag: 'P2_MID_SEMI' },
      { action: 'ENTER', tag: 'P2_MID_MEGA' },
      { action: 'ENTER', tag: 'P2_MID_ETF' },
      { action: 'EXIT', tag: 'P2_EXIT' },
    ] as const

    const legacyFiltered = filterXenonPlannedOrdersByConversionPolicy(allOrders, legacyV60XenonConversionPolicy)
    expect(legacyFiltered.admittedOrders).toHaveLength(11)
    expect(legacyFiltered.suppressedOrders).toHaveLength(0)
    expect(legacyFiltered.suppressionCounts).toEqual({ P2_MID_RETIRED: 0, MORNING_REBALANCE_RETIRED: 0 })

    const openingFiltered = filterXenonPlannedOrdersByConversionPolicy(allOrders, openingCoreWinnerHoldConversionPolicy)
    expect(openingFiltered.admittedOrders.map((o) => o.tag)).toEqual([
      'F1_DIR_SEMI',
      'F1_DIR_ETF',
      'F1_MEGA_HEDGE',
      'F3_W1A_L',
      'F3_W1A_S',
      'P2_EXIT',
    ])
    expect(openingFiltered.suppressionCounts).toEqual({
      P2_MID_RETIRED: 3,
      MORNING_REBALANCE_RETIRED: 2,
    })
    expect(
      admitsXenonPlannedOrderUnderConversionPolicy(
        { action: 'ENTER', tag: 'F3_W1B_ETF' },
        openingCoreWinnerHoldConversionPolicy,
      ),
    ).toEqual({ admitted: false, reason: 'MORNING_REBALANCE_RETIRED' })
    expect(
      admitsXenonPlannedOrderUnderConversionPolicy(
        { action: 'EXIT', tag: 'P2_EXIT' },
        openingCoreWinnerHoldConversionPolicy,
      ),
    ).toEqual({ admitted: true, reason: 'ADMITTED' })
  })

  test('evaluates Winner-Hold strictly in bigint micros and fails closed on every safety boundary', () => {
    const base = {
      side: 'LONG' as const,
      tag: 'F1_DIR_SEMI',
      setup: 'XENON_V2D',
      entryPriceMicros: 100_000_000n,
      closingMarkPriceMicros: 100_010_000n,
      quoteFresh: true,
      checkpointAt: '2026-09-04T15:31:00.000Z',
      observedAt: '2026-09-04T15:31:00.000Z',
      sessionCloseAt: '2026-09-04T20:00:00.000Z',
      flattenBeforeCloseMinutes: 5,
      policy: openingCoreWinnerHoldConversionPolicy,
    }

    // LONG winner extends to EOD flatten (19:55:00Z)
    expect(evaluateXenonWinnerHoldAtMaxHold(base)).toEqual({
      action: 'EXTEND_TO_FLATTEN',
      reason: 'WINNER_HOLD_EXTENDED',
      extendedDueAt: '2026-09-04T19:55:00.000Z',
      unrealizedBpsMicros: '1000000',
    })

    // SHORT winner extends to EOD flatten
    expect(
      evaluateXenonWinnerHoldAtMaxHold({
        ...base,
        side: 'SHORT',
        tag: 'F3_W1A_S',
        closingMarkPriceMicros: 99_990_000n,
      }),
    ).toEqual({
      action: 'EXTEND_TO_FLATTEN',
      reason: 'WINNER_HOLD_EXTENDED',
      extendedDueAt: '2026-09-04T19:55:00.000Z',
      unrealizedBpsMicros: '1000000',
    })

    // Flat (0bp) and losing (-1 micro) exit immediately
    expect(evaluateXenonWinnerHoldAtMaxHold({ ...base, closingMarkPriceMicros: 100_000_000n })).toEqual({
      action: 'EXIT_MAXIMUM_HOLD',
      reason: 'NON_POSITIVE_UNREALIZED_PNL',
      extendedDueAt: null,
      unrealizedBpsMicros: '0',
    })
    expect(evaluateXenonWinnerHoldAtMaxHold({ ...base, closingMarkPriceMicros: 99_999_999n }).action).toBe(
      'EXIT_MAXIMUM_HOLD',
    )
    expect(
      evaluateXenonWinnerHoldAtMaxHold({ ...base, side: 'SHORT', closingMarkPriceMicros: 100_000_001n }).reason,
    ).toBe('NON_POSITIVE_UNREALIZED_PNL')

    // Disabled policy exits
    expect(evaluateXenonWinnerHoldAtMaxHold({ ...base, policy: legacyV60XenonConversionPolicy })).toEqual({
      action: 'EXIT_MAXIMUM_HOLD',
      reason: 'POLICY_DISABLED',
      extendedDueAt: null,
      unrealizedBpsMicros: null,
    })

    // Before due stays in window
    expect(evaluateXenonWinnerHoldAtMaxHold({ ...base, observedAt: '2026-09-04T15:30:59.999Z' })).toEqual({
      action: 'HOLD_WITHIN_WINDOW',
      reason: 'BEFORE_MAXIMUM_HOLD_DUE',
      extendedDueAt: null,
      unrealizedBpsMicros: null,
    })

    // Half-day (2026-12-24 13:00 ET = 18:00 UTC): caps at 17:55 UTC, exits at/past flatten
    expect(
      evaluateXenonWinnerHoldAtMaxHold({
        ...base,
        checkpointAt: '2026-12-24T16:31:00.000Z',
        observedAt: '2026-12-24T16:31:00.000Z',
        sessionCloseAt: '2026-12-24T18:00:00.000Z',
      }),
    ).toEqual({
      action: 'EXTEND_TO_FLATTEN',
      reason: 'WINNER_HOLD_EXTENDED',
      extendedDueAt: '2026-12-24T17:55:00.000Z',
      unrealizedBpsMicros: '1000000',
    })
    expect(
      evaluateXenonWinnerHoldAtMaxHold({
        ...base,
        checkpointAt: '2026-12-24T16:31:00.000Z',
        observedAt: '2026-12-24T17:55:00.000Z',
        sessionCloseAt: '2026-12-24T18:00:00.000Z',
      }).reason,
    ).toBe('AT_OR_PAST_FLATTEN')

    // Stale/missing/zero quote or invalid entry price fails closed
    expect(evaluateXenonWinnerHoldAtMaxHold({ ...base, quoteFresh: false }).reason).toBe('STALE_OR_MISSING_QUOTE')
    expect(evaluateXenonWinnerHoldAtMaxHold({ ...base, closingMarkPriceMicros: null }).reason).toBe(
      'STALE_OR_MISSING_QUOTE',
    )
    expect(evaluateXenonWinnerHoldAtMaxHold({ ...base, closingMarkPriceMicros: 0n }).reason).toBe(
      'STALE_OR_MISSING_QUOTE',
    )
    expect(evaluateXenonWinnerHoldAtMaxHold({ ...base, entryPriceMicros: 0n }).reason).toBe('STALE_OR_MISSING_QUOTE')

    // Ineligible tag or setup fails closed
    expect(evaluateXenonWinnerHoldAtMaxHold({ ...base, tag: 'P2_MID_SEMI' }).reason).toBe('INELIGIBLE_TAG')
    expect(evaluateXenonWinnerHoldAtMaxHold({ ...base, tag: 'F3_W1B_ETF' }).reason).toBe('INELIGIBLE_TAG')
    expect(evaluateXenonWinnerHoldAtMaxHold({ ...base, setup: 'OTHER' }).reason).toBe('INELIGIBLE_TAG')

    expect(evaluateXenonWinnerHoldAtMaxHold({ ...base, tag: 'F1_UNREGISTERED' }).reason).toBe('INELIGIBLE_TAG')

    expect(evaluateXenonWinnerHoldAtMaxHold({ ...base, tag: 'F3_W1A_S' }).reason).toBe('INELIGIBLE_TAG')
    // Exact minimumUnrealizedPnlBps boundary: == threshold fails closed, +1 micro extends
    const minBpsPolicy = Result.getOrThrow(
      decodeXenonConversionPolicy({
        ...openingCoreWinnerHoldConversionPolicy,
        winnerHoldAtMaxHold: {
          ...openingCoreWinnerHoldConversionPolicy.winnerHoldAtMaxHold,
          minimumUnrealizedPnlBps: 10,
        },
      }),
    )
    expect(
      evaluateXenonWinnerHoldAtMaxHold({ ...base, policy: minBpsPolicy, closingMarkPriceMicros: 100_100_000n }).reason,
    ).toBe('NON_POSITIVE_UNREALIZED_PNL')
    expect(
      evaluateXenonWinnerHoldAtMaxHold({ ...base, policy: minBpsPolicy, closingMarkPriceMicros: 100_100_001n }).action,
    ).toBe('EXTEND_TO_FLATTEN')
  })

  test('integrates opt-in with evaluateXenonPlanWithFullBasket without altering default V60 behavior', () => {
    const v60 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV60Document))

    // m=1 opening F1 basket stays intact under openingCoreWinnerHoldConversionPolicy
    const openObs = makeXenonFixture(1, true, candidateJevProtocolV60Document)
    const defaultOpen = Result.getOrThrow(evaluateXenonPlanWithFullBasket(openObs))
    const convertedOpen = Result.getOrThrow(
      evaluateXenonConversionBasket(openObs, openingCoreWinnerHoldConversionPolicy),
    )
    expect(convertedOpen.orders).toEqual(defaultOpen.orders)
    expect(convertedOpen.orders.map((o) => o.tag)).toEqual([
      'F1_MEGA_HEDGE',
      'F1_DIR_SEMI',
      'F1_DIR_SEMI',
      'F1_DIR_ETF',
    ])

    // m=29 F3_W1B rebalance is emitted by default, suppressed when retireMorningRebalance=true
    const f3Open = Result.getOrThrow(
      evaluateXenonPlanWithFullBasket(makeXenonFixture(1, false, candidateJevProtocolV60Document)),
    )
    const w1bObs = makeXenonFixture(29, false, candidateJevProtocolV60Document)
    const w1bWithPositions = {
      ...w1bObs,
      portfolio: {
        brokerState: {
          ...w1bObs.portfolio.brokerState,
          positions: f3Open.orders.map((o) =>
            o.action === 'ENTER' ? heldPos(o.symbol, o.side === 'SHORT') : heldPos(o.symbol),
          ),
        },
      },
    }
    const defaultW1b = Result.getOrThrow(evaluateXenonPlanWithFullBasket(w1bWithPositions))
    expect(defaultW1b.orders.map((o) => o.tag)).toEqual(['F3_W1B_DROP', 'F3_W1B_ETF'])
    const retiredW1b = Result.getOrThrow(
      evaluateXenonConversionBasket(w1bWithPositions, openingCoreWinnerHoldConversionPolicy),
    )
    expect(retiredW1b.orders).toEqual([])
    expect(retiredW1b.fullOriginatingOrders).toEqual([])

    // m=75 rolling P2_MID and m=180 P2_MID emitted by default, suppressed when retireP2Mid=true
    for (const minute of [75, 180]) {
      const p2Obs = makeXenonFixture(minute, true, v60 as typeof candidateJevProtocolV60Document)
      const defaultP2 = Result.getOrThrow(evaluateXenonPlanWithFullBasket(p2Obs))
      expect(defaultP2.orders.length).toBeGreaterThan(0)
      expect(defaultP2.orders.every((o) => o.tag.startsWith('P2_MID'))).toBe(true)
      const retiredP2 = Result.getOrThrow(evaluateXenonConversionBasket(p2Obs, openingCoreWinnerHoldConversionPolicy))
      expect(retiredP2.orders).toEqual([])
      expect(retiredP2.fullOriginatingOrders).toEqual([])
      expect(retiredP2.featureContexts).toEqual([])
    }
  })

  test('requires the position, closing depth and received quote at the first scheduled exit', () => {
    const protocol = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV60Document))
    const quote = {
      symbol: 'NVDA',
      eventAt: '2026-09-04T15:30:29.000Z',
      ingestedAt: '2026-09-04T15:30:29.500Z',
      bidPrice: 100.25,
      bidSize: 100,
      askPrice: 100.27,
      askSize: 110,
    }
    const input = {
      protocol,
      plan: makeExitPlan('NVDA', 'F1_DIR_SEMI', 'LONG', 119),
      position: { symbol: 'NVDA', quantityAtoms: '100000000000', averageEntryPriceMicros: '100000000' },
      calendar: makeEquityCalendar('2026-09-04'),
      sessionDate: '2026-09-04',
      firstFillAt: '2026-09-04T13:32:00.000Z',
      observedAt: '2026-09-04T15:30:30.000Z',
      conversionPolicy: openingCoreWinnerHoldConversionPolicy,
      closingQuote: quote,
    }
    expect(() => evaluateXenonMaximumHoldConversion({ ...input, firstFillAt: 'invalid' })).toThrow(
      'Invalid first fill timestamp',
    )
    const valid = evaluateXenonMaximumHoldConversion(input)
    expect(valid.schedule.maximumHoldExitAt).toBe(input.observedAt)
    expect(valid.decision.action).toBe('EXTEND_TO_FLATTEN')
    for (const bad of [
      { closingQuote: { ...quote, bidSize: 99 } },
      { closingQuote: { ...quote, bidPrice: 116, askPrice: 117 } },
      { protocol: { ...protocol, schemaVersion: 'bayn.jev.protocol.v59' } },

      { closingQuote: { ...quote, askSize: 0 } },
      { closingQuote: { ...quote, symbol: 'MSFT' } },
      { closingQuote: { ...quote, eventAt: 'invalid' } },
      { closingQuote: { ...quote, ingestedAt: '2026-09-04T15:30:30.000000001Z' } },
      { closingQuote: { ...quote, ingestedAt: '2026-09-04T15:30:28.999Z' } },
      { position: { ...input.position, quantityAtoms: '-100000000000' } },
      { position: { ...input.position, quantityAtoms: '0' } },
      { position: { ...input.position, symbol: 'MSFT' } },
      { position: { ...input.position, quantityAtoms: '100000000001' } },
      { firstFillAt: '2026-09-03T13:32:00.000Z' },
      { observedAt: '2026-09-04T15:30:30.001Z' },
      { observedAt: '2026-09-04T15:30:30.000000001Z' },
    ]) {
      const result = evaluateXenonMaximumHoldConversion({ ...input, ...bad })
      expect(result.decision.action).toBe('EXIT_MAXIMUM_HOLD')
      expect(result.effectiveMaximumHoldDueAt).toBe(result.schedule.maximumHoldDueAt)
    }
  })

  test('integrates opt-in with xenonExitCheckpoint and evaluateXenonMaximumHoldConversion', () => {
    const v60 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV60Document))
    const regularCal = makeEquityCalendar('2026-09-04', '16:00')
    const f3Plan = makeExitPlan('NVDA', 'F3_W1A_L', 'LONG', 119)
    const p2Plan = makeExitPlan('NVDA', 'P2_MID_SEMI', 'LONG', 149)

    // F3_W1B_DROP checkpoint suppressed only when conversionPolicy.retireMorningRebalance=true
    expect(xenonExitCheckpoint(v60, f3Plan, regularCal, '2026-09-04', '2026-09-04T14:00:00.000Z')).toBe(
      JevExitReason.XenonRebalance,
    )
    expect(
      xenonConversionCheckpoint(
        openingCoreWinnerHoldConversionPolicy,
        v60,
        f3Plan,
        regularCal,
        '2026-09-04',
        '2026-09-04T14:00:00.000Z',
      ),
    ).toBeUndefined()

    // Retiring new entries must preserve an existing position’s scheduled exit.
    expect(xenonExitCheckpoint(v60, p2Plan, regularCal, '2026-09-04', '2026-09-04T19:00:00.000Z')).toBe(
      JevExitReason.XenonPhaseClose,
    )
    expect(
      xenonConversionCheckpoint(
        openingCoreWinnerHoldConversionPolicy,
        v60,
        p2Plan,
        regularCal,
        '2026-09-04',
        '2026-09-04T19:00:00.000Z',
      ),
    ).toBe(JevExitReason.XenonPhaseClose)

    // Managed LONG winner extends to 19:55:00Z
    const longWin = evaluateXenonMaximumHoldConversion({
      protocol: v60,
      plan: makeExitPlan('NVDA', 'F1_DIR_SEMI', 'LONG', 119),
      position: { symbol: 'NVDA', quantityAtoms: '100000000000', averageEntryPriceMicros: '100000000' },
      calendar: regularCal,
      sessionDate: '2026-09-04',
      firstFillAt: '2026-09-04T13:32:00.000Z',
      observedAt: '2026-09-04T15:30:30.000Z',
      closingQuote: {
        symbol: 'NVDA',
        ingestedAt: '2026-09-04T15:30:29.500Z',
        eventAt: '2026-09-04T15:30:29.000Z',
        bidPrice: 100.25,
        bidSize: 100,
        askPrice: 100.27,
        askSize: 100,
      },
      conversionPolicy: openingCoreWinnerHoldConversionPolicy,
    })
    expect(longWin.decision.action).toBe('EXTEND_TO_FLATTEN')
    expect(longWin.effectiveMaximumHoldDueAt).toBe('2026-09-04T19:55:00.000Z')

    // Managed SHORT winner checks ask side (ask=99.90 < entry=100.00 => winner)
    const shortWin = evaluateXenonMaximumHoldConversion({
      protocol: v60,
      plan: makeExitPlan('NVDA', 'F3_W1A_S', 'SHORT', 119),
      position: { symbol: 'NVDA', quantityAtoms: '-100000000000', averageEntryPriceMicros: '100000000' },
      calendar: regularCal,
      sessionDate: '2026-09-04',
      firstFillAt: '2026-09-04T13:32:00.000Z',
      observedAt: '2026-09-04T15:30:30.000Z',
      closingQuote: {
        symbol: 'NVDA',
        ingestedAt: '2026-09-04T15:30:29.500Z',
        eventAt: '2026-09-04T15:30:29.000Z',
        bidPrice: 99.85,
        bidSize: 100,
        askPrice: 99.9,
        askSize: 100,
      },
      conversionPolicy: openingCoreWinnerHoldConversionPolicy,
    })
    expect(shortWin.decision.action).toBe('EXTEND_TO_FLATTEN')
    expect(shortWin.effectiveMaximumHoldDueAt).toBe('2026-09-04T19:55:00.000Z')

    // Crossed quote, zero closing size, and stale quote fail closed to EXIT_MAXIMUM_HOLD
    const crossedLong = evaluateXenonMaximumHoldConversion({
      protocol: v60,
      plan: makeExitPlan('NVDA', 'F1_DIR_SEMI', 'LONG', 119),
      position: { symbol: 'NVDA', quantityAtoms: '100000000000', averageEntryPriceMicros: '100000000' },
      calendar: regularCal,
      sessionDate: '2026-09-04',
      firstFillAt: '2026-09-04T13:32:00.000Z',
      observedAt: '2026-09-04T15:30:30.000Z',
      closingQuote: {
        symbol: 'NVDA',
        ingestedAt: '2026-09-04T15:30:29.500Z',
        eventAt: '2026-09-04T15:30:29.000Z',
        bidPrice: 100.3,
        bidSize: 100,
        askPrice: 100.2,
        askSize: 100,
      },
      conversionPolicy: openingCoreWinnerHoldConversionPolicy,
    })
    expect(crossedLong.decision).toMatchObject({ action: 'EXIT_MAXIMUM_HOLD', reason: 'STALE_OR_MISSING_QUOTE' })

    const zeroBidSize = evaluateXenonMaximumHoldConversion({
      protocol: v60,
      plan: makeExitPlan('NVDA', 'F1_DIR_SEMI', 'LONG', 119),
      position: { symbol: 'NVDA', quantityAtoms: '100000000000', averageEntryPriceMicros: '100000000' },
      calendar: regularCal,
      sessionDate: '2026-09-04',
      firstFillAt: '2026-09-04T13:32:00.000Z',
      observedAt: '2026-09-04T15:30:30.000Z',
      closingQuote: {
        symbol: 'NVDA',
        ingestedAt: '2026-09-04T15:30:29.500Z',
        eventAt: '2026-09-04T15:30:29.000Z',
        bidPrice: 100.25,
        bidSize: 0,
        askPrice: 100.27,
        askSize: 100,
      },
      conversionPolicy: openingCoreWinnerHoldConversionPolicy,
    })
    expect(zeroBidSize.decision).toMatchObject({ action: 'EXIT_MAXIMUM_HOLD', reason: 'STALE_OR_MISSING_QUOTE' })

    const staleQuote = evaluateXenonMaximumHoldConversion({
      protocol: v60,
      plan: makeExitPlan('NVDA', 'F1_DIR_SEMI', 'LONG', 119),
      position: { symbol: 'NVDA', quantityAtoms: '100000000000', averageEntryPriceMicros: '100000000' },
      calendar: regularCal,
      sessionDate: '2026-09-04',
      firstFillAt: '2026-09-04T13:32:00.000Z',
      observedAt: '2026-09-04T15:30:30.000Z',
      closingQuote: {
        symbol: 'NVDA',
        ingestedAt: '2026-09-04T15:30:29.500Z',
        eventAt: '2026-09-04T15:30:00.000Z',
        bidPrice: 100.25,
        bidSize: 100,
        askPrice: 100.27,
        askSize: 100,
      },
      conversionPolicy: openingCoreWinnerHoldConversionPolicy,
    })
    expect(staleQuote.decision).toMatchObject({ action: 'EXIT_MAXIMUM_HOLD', reason: 'STALE_OR_MISSING_QUOTE' })

    // Invalid entry price string fails closed without throwing
    const badEntry = evaluateXenonMaximumHoldConversion({
      protocol: v60,
      plan: makeExitPlan('NVDA', 'F1_DIR_SEMI', 'LONG', 119),
      position: { symbol: 'NVDA', quantityAtoms: '100000000000', averageEntryPriceMicros: 'not-a-number' },
      calendar: regularCal,
      sessionDate: '2026-09-04',
      firstFillAt: '2026-09-04T13:32:00.000Z',
      observedAt: '2026-09-04T15:30:30.000Z',
      closingQuote: {
        symbol: 'NVDA',
        ingestedAt: '2026-09-04T15:30:29.500Z',
        eventAt: '2026-09-04T15:30:29.000Z',
        bidPrice: 100.25,
        bidSize: 100,
        askPrice: 100.27,
        askSize: 100,
      },
      conversionPolicy: openingCoreWinnerHoldConversionPolicy,
    })
    expect(badEntry.decision).toMatchObject({ action: 'EXIT_MAXIMUM_HOLD', reason: 'STALE_OR_MISSING_QUOTE' })

    // Half-day session caps extension at 12:55 ET (17:55 UTC)
    const halfDayCal = makeEquityCalendar('2026-12-24', '13:00')
    const halfDayWin = evaluateXenonMaximumHoldConversion({
      protocol: v60,
      plan: makeExitPlan('NVDA', 'F1_DIR_SEMI', 'LONG', 119),
      position: { symbol: 'NVDA', quantityAtoms: '100000000000', averageEntryPriceMicros: '100000000' },
      calendar: halfDayCal,
      sessionDate: '2026-12-24',
      firstFillAt: '2026-12-24T14:32:00.000Z',
      observedAt: '2026-12-24T16:30:30.000Z',
      closingQuote: {
        symbol: 'NVDA',
        ingestedAt: '2026-12-24T16:30:29.500Z',
        eventAt: '2026-12-24T16:30:29.000Z',
        bidPrice: 100.25,
        bidSize: 100,
        askPrice: 100.27,
        askSize: 100,
      },
      conversionPolicy: openingCoreWinnerHoldConversionPolicy,
    })
    expect(halfDayWin.decision.action).toBe('EXTEND_TO_FLATTEN')
    expect(halfDayWin.effectiveMaximumHoldDueAt).toBe('2026-12-24T17:55:00.000Z')
  })

  test('preserves sealed V59/V60 protocol hashes and Flipt catalog parity invariants', () => {
    expect(v59EquityPolicyHash).toBe('4434dd22b49c179c597ed344c88618c0d60e03bfb1ae90ed79fb452bcf4e9d89')
    expect(v60EquityPolicyHash).toBe('1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab')
    expect(candidateJevProtocolV60Identity.protocolHash).toBe(
      'bbf18055a5feab8c4529f7dd0a6eebeb5659e5cdc7c4bc67ec427bcb0d5933d9',
    )
    expect(BAYN_FEATURE_FLAG_CATALOG.map((entry) => entry.flagKey)).toEqual([
      'bayn_xenon_triple_risk_enabled',
      'bayn_xenon_observed_ranking_enabled',
    ])
  })
})
