import { describe, expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import { EntrySetup } from '../jev/entry-proposals'
import { JevExitReason } from '../jev/exit'
import { JevFundedExitPlanSchema, type JevFundedExitPlan } from '../jev/strategy-exit-plan'
import { ShortEntrySetup } from '../jev/short-entry'
import { ShortFundedExitPlanSchema, type ShortFundedExitPlan } from '../jev/short-exit-plan'
import { OrderSide, OrderType, TimeInForce } from './contracts'
import {
  applyAdaptiveStopCollarToExitPlan,
  deriveGuardedExitExecutionIntent,
  jevExitReasonToUrgency,
} from './guarded-exit-intent'

const NOW = '2026-12-18T15:32:54.000Z'
const FRESH_TS = '2026-12-18T15:32:52.000Z'
const PROPOSAL_ID = 'a'.repeat(64)
const BAR_ID_1 = 'b'.repeat(64)
const BAR_ID_2 = 'c'.repeat(64)

const longPlan = (overrides: Partial<JevFundedExitPlan['levels']> = {}): JevFundedExitPlan => ({
  schemaVersion: 'bayn.jev-funded-exit-plan.v4',
  levels: {
    schemaVersion: 'bayn.jev-strategy-exit-plan.v4',
    rule: 'source-anchored-complete-plan',
    proposalId: PROPOSAL_ID,
    source: {
      setup: EntrySetup.SupportRecovery,
      supportBarId: BAR_ID_1,
      resistanceBarId: BAR_ID_2,
      targetBasis: 'OBSERVED_RESISTANCE',
    },
    symbol: 'AMZN',
    sourceStartAt: '2026-12-18T15:00:00.000Z',
    sourceEndAt: '2026-12-18T15:30:00.000Z',
    maximumHoldingMinutes: 30,
    maximumEntryPriceMicros: '267000000',
    stopPriceMicros: '265000000',
    stopLimitPriceMicros: '264600000',
    profitLimitPriceMicros: '270000000',
    ...overrides,
  },
  maximumQuantityAtoms: '70000000000',
  acquisitionCostMicros: '18690000000',
  estimatedStopNetMicros: '18522000000',
  estimatedTargetNetMicros: '18900000000',
})

const shortPlan = (overrides: Partial<ShortFundedExitPlan['levels']> = {}): ShortFundedExitPlan => ({
  schemaVersion: 'bayn.jev-short-funded-exit-plan.v1',
  levels: {
    schemaVersion: 'bayn.jev-short-strategy-exit-plan.v1',
    positionSide: 'SHORT',
    rule: 'source-anchored-complete-plan',
    proposalId: PROPOSAL_ID,
    source: {
      setup: ShortEntrySetup.ResistanceRejection,
      resistanceBarId: BAR_ID_1,
      supportBarId: BAR_ID_2,
      targetBasis: 'OBSERVED_SUPPORT',
    },
    symbol: 'MU',
    sourceStartAt: '2026-12-18T15:00:00.000Z',
    sourceEndAt: '2026-12-18T15:30:00.000Z',
    maximumHoldingMinutes: 30,
    minimumEntryPriceMicros: '767000000',
    stopPriceMicros: '772000000',
    stopLimitPriceMicros: '773160000',
    profitLimitPriceMicros: '760000000',
    ...overrides,
  },
  maximumQuantityAtoms: '16000000000',
  saleNetProceedsMicros: '12272000000',
  collateralMicros: '12500000000',
  estimatedStopPnlMicros: '-98560000',
  estimatedTargetPnlMicros: '112000000',
})

describe('jevExitReasonToUrgency', () => {
  test('maps every JevExitReason deterministically', () => {
    expect(jevExitReasonToUrgency(JevExitReason.ProfitTarget)).toBe('PROFIT_TARGET')
    expect(jevExitReasonToUrgency(JevExitReason.MaximumHold)).toBe('PASSIVE_TIMED')
    expect(jevExitReasonToUrgency(JevExitReason.ProtectiveStop)).toBe('URGENT_CLOSE')
    expect(jevExitReasonToUrgency(JevExitReason.ProtectionReleased)).toBe('URGENT_CLOSE')
    expect(jevExitReasonToUrgency(JevExitReason.OppositeBandExit)).toBe('URGENT_CLOSE')
    expect(jevExitReasonToUrgency(JevExitReason.RegimeFlipExit)).toBe('URGENT_CLOSE')
  })
})

describe('deriveGuardedExitExecutionIntent', () => {
  test('anchors urgent LONG protective stop against stub bid using fresh trade and derives Day Sell Limit', () => {
    const intent = Result.getOrThrow(
      deriveGuardedExitExecutionIntent({
        plan: longPlan(),
        reason: JevExitReason.ProtectiveStop,
        quantityAtoms: 70_000_000_000n,
        observedAt: NOW,
        quote: {
          bidPriceMicros: 254_470_000n,
          askPriceMicros: 267_400_000n,
          eventAt: FRESH_TS,
          ingestedAt: FRESH_TS,
        },
        trade: {
          priceMicros: 267_300_000n,
          eventAt: FRESH_TS,
          ingestedAt: FRESH_TS,
        },
        priorBarCloseMicros: 267_280_000n,
      }),
    )

    expect(intent.symbol).toBe('AMZN')
    expect(intent.positionSide).toBe('LONG')
    expect(intent.side).toBe(OrderSide.Sell)
    expect(intent.orderType).toBe(OrderType.Limit)
    expect(intent.timeInForce).toBe(TimeInForce.Day)
    expect(intent.decision.anchorSource).toBe('trade-anchored')
    expect(intent.pricing.expectedExecutionPriceMicros).toBe(267_040_000n)
    expect(intent.pricing.notionalLimitMicros).toBe(70n * 267_040_000n)
  })

  test('defaults PROFIT_TARGET floor from LONG plan profitLimitPriceMicros', () => {
    const intent = Result.getOrThrow(
      deriveGuardedExitExecutionIntent({
        plan: longPlan({ profitLimitPriceMicros: '270000000' }),
        reason: JevExitReason.ProfitTarget,
        quantityAtoms: 10_000_000_000n,
        observedAt: NOW,
        quote: {
          bidPriceMicros: 269_980_000n,
          askPriceMicros: 270_020_000n,
          eventAt: FRESH_TS,
          ingestedAt: FRESH_TS,
        },
        trade: {
          priceMicros: 270_000_000n,
          eventAt: FRESH_TS,
          ingestedAt: FRESH_TS,
        },
      }),
    )

    expect(intent.decision.urgency).toBe('PROFIT_TARGET')
    expect(intent.pricing.expectedExecutionPriceMicros).toBeGreaterThanOrEqual(270_000_000n)
    expect(intent.side).toBe(OrderSide.Sell)
  })

  test('defaults PROFIT_TARGET ceiling from SHORT plan profitLimitPriceMicros and emits Buy Limit', () => {
    const intent = Result.getOrThrow(
      deriveGuardedExitExecutionIntent({
        plan: shortPlan({ profitLimitPriceMicros: '760000000' }),
        reason: JevExitReason.ProfitTarget,
        quantityAtoms: 16_000_000_000n,
        observedAt: NOW,
        quote: {
          bidPriceMicros: 759_950_000n,
          askPriceMicros: 760_050_000n,
          eventAt: FRESH_TS,
          ingestedAt: FRESH_TS,
        },
        trade: {
          priceMicros: 760_000_000n,
          eventAt: FRESH_TS,
          ingestedAt: FRESH_TS,
        },
      }),
    )

    expect(intent.positionSide).toBe('SHORT')
    expect(intent.side).toBe(OrderSide.Buy)
    expect(intent.decision.urgency).toBe('PROFIT_TARGET')
    expect(intent.pricing.expectedExecutionPriceMicros).toBeLessThanOrEqual(760_000_000n)
  })

  test('maps MaximumHold to PASSIVE_TIMED with bounded passive window and adverse escalation trigger', () => {
    const intent = Result.getOrThrow(
      deriveGuardedExitExecutionIntent({
        plan: longPlan(),
        reason: JevExitReason.MaximumHold,
        quantityAtoms: 25_000_000_000n,
        observedAt: NOW,
        quote: {
          bidPriceMicros: 267_280_000n,
          askPriceMicros: 267_320_000n,
          eventAt: FRESH_TS,
          ingestedAt: FRESH_TS,
        },
        trade: {
          priceMicros: 267_300_000n,
          eventAt: FRESH_TS,
          ingestedAt: FRESH_TS,
        },
      }),
    )

    expect(intent.decision.urgency).toBe('PASSIVE_TIMED')
    expect(intent.decision.maxPassiveWindowMs).toBeGreaterThan(0)
    expect(intent.decision.maxPassiveWindowMs).toBeLessThanOrEqual(120_000)
    expect(intent.decision.escalationTriggerPriceMicros).not.toBeNull()
  })
})

describe('applyAdaptiveStopCollarToExitPlan', () => {
  test('widens LONG stopLimitPriceMicros under elevated bar range without altering stopPriceMicros or profitLimitPriceMicros', () => {
    const base = longPlan({ stopPriceMicros: '265000000', stopLimitPriceMicros: '264600000' })
    const updated = Result.getOrThrow(
      applyAdaptiveStopCollarToExitPlan(base, {
        priorBarRangeBps: 80,
        displayedSpreadBps: 4,
      }),
    )

    expect(updated.collar.collarDriver).toBe('volatility')
    expect(updated.plan.levels.stopPriceMicros).toBe(base.levels.stopPriceMicros)
    expect(updated.plan.levels.profitLimitPriceMicros).toBe(base.levels.profitLimitPriceMicros)
    expect(updated.plan.levels.maximumEntryPriceMicros).toBe(base.levels.maximumEntryPriceMicros)
    expect(BigInt(updated.plan.levels.stopLimitPriceMicros)).toBe(updated.collar.stopLimitPriceMicros)
    expect(BigInt(updated.plan.levels.stopLimitPriceMicros)).toBeLessThan(BigInt(base.levels.stopPriceMicros))
    expect(Schema.decodeUnknownSync(JevFundedExitPlanSchema)(updated.plan)).toEqual(updated.plan)
  })

  test('widens SHORT stopLimitPriceMicros upward under wide displayed spread without altering stop trigger', () => {
    const base = shortPlan({ stopPriceMicros: '772000000', stopLimitPriceMicros: '773160000' })
    const updated = Result.getOrThrow(
      applyAdaptiveStopCollarToExitPlan(base, {
        priorBarRangeBps: 10,
        displayedSpreadBps: 40,
      }),
    )

    expect(updated.collar.collarDriver).toBe('spread')
    expect(updated.plan.levels.stopPriceMicros).toBe(base.levels.stopPriceMicros)
    expect(updated.plan.levels.profitLimitPriceMicros).toBe(base.levels.profitLimitPriceMicros)
    expect(BigInt(updated.plan.levels.stopLimitPriceMicros)).toBe(updated.collar.stopLimitPriceMicros)
    expect(BigInt(updated.plan.levels.stopLimitPriceMicros)).toBeGreaterThan(BigInt(base.levels.stopPriceMicros))
    expect(Schema.decodeUnknownSync(ShortFundedExitPlanSchema)(updated.plan)).toEqual(updated.plan)
  })
})
