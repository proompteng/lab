import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'
import fc from 'fast-check'

import { executionMandateAllocationCapitalMicros, type ExecutionMandateAllocationFacts } from '../execution/mandate'
import {
  planXenonProtectiveBracket,
  usdToNotionalMicros,
  type XenonOrderTag,
  type XenonPlannedEnterOrder,
} from '../strategy/xenon-intraday-core/signals'
import { checkProperty } from '../testing/property-test-support'
import { type V59BasketHedgeMode } from './v59-xenon-features'
import { applyV59BasketHedgePolicy, type V59XenonFilterDecision } from './v59-xenon-filter'
import { evaluateXenonGraceAntiChaseGuard } from './xenon-orders'
import { xenonEntryWindow } from './xenon-window'
import { originatingXenonDecisionMinute } from './xenon-signals'

const makeOrder = (
  symbol: string,
  side: 'LONG' | 'SHORT',
  tag: XenonOrderTag,
  notionalUsd: number,
): XenonPlannedEnterOrder => ({
  action: 'ENTER',
  symbol,
  side,
  tag,
  notionalUsd,
  notionalMicros: usdToNotionalMicros(notionalUsd),
  stopPrice: side === 'LONG' ? 98.5 : 101.5,
  maxHoldMinutes: 119,
  bracketMicros: planXenonProtectiveBracket({
    symbol,
    side,
    refPriceMicros: 100_000_000n,
    stopBps: 150,
    stopLimitSlippageBps: 25,
    entryLimitSlippageBps: 10,
    safetyTakeProfitBps: 450,
  })!,
})

const makeDecision = (
  admitted: boolean,
  quality = 800_000n,
): Pick<V59XenonFilterDecision, 'admitted' | 'rejectionReason' | 'compositeQualityMicros'> => ({
  admitted,
  rejectionReason: admitted ? null : 'RED_FLAG_VETO',
  compositeQualityMicros: quality,
})

const baseMandateFacts = (
  overrides: Partial<ExecutionMandateAllocationFacts> = {},
): ExecutionMandateAllocationFacts => ({
  accountEquityMicros: 100_000_000_000n,
  dailyTradedNotionalMicros: 0n,
  maxGrossExposureMicros: 100_000_000_000n,
  maxNetExposureMicros: 50_000_000_000n,
  maxDailyTradedNotionalMicros: 200_000_000_000n,
  maxAdverseSlippageBps: 10n,
  targetWeights: { NVDA: 0.2, AAPL: 0.2 },
  signedTargetWeights: { NVDA: 0.2, AAPL: -0.2 },
  disjointEntry: true,
  positions: [],
  openOrders: [],
  referencePriceMicros: { NVDA: '100000000', AAPL: '200000000' },
  ...overrides,
})

describe('Xenon multi-tick windows, basket hedge validity, grace retry, and mandate allocation', () => {
  test('property: applyV59BasketHedgePolicy rejects invalid F1 hedges regardless of whether reconciledFills is passed', () => {
    const modeArb: fc.Arbitrary<V59BasketHedgeMode> = fc.constantFrom(
      'STRICT_HEDGE_PRESERVING',
      'NET_CAPPED_HEDGE_PRESERVING',
      'INDEPENDENT_PER_LEG',
    )
    const invalidKindArb = fc.constantFrom<'same_side' | 'same_symbol' | 'duplicate_hedge'>(
      'same_side',
      'same_symbol',
      'duplicate_hedge',
    )
    checkProperty(
      'xenon-invalid-f1-hedge-always-vetoed',
      fc.property(
        modeArb,
        invalidKindArb,
        fc.constantFrom<'LONG' | 'SHORT'>('LONG', 'SHORT'),
        fc.boolean(),
        fc.integer({ min: 50_000, max: 200_000 }),
        (mode, invalidKind, dirSide, passReconciledFills, equityUsd) => {
          const oppSide = dirSide === 'LONG' ? 'SHORT' : 'LONG'
          const orders: XenonPlannedEnterOrder[] =
            invalidKind === 'same_side'
              ? [makeOrder('NVDA', dirSide, 'F1_DIR_SEMI', 25_000), makeOrder('AAPL', dirSide, 'F1_MEGA_HEDGE', 25_000)]
              : invalidKind === 'same_symbol'
                ? [
                    makeOrder('NVDA', dirSide, 'F1_DIR_SEMI', 25_000),
                    makeOrder('NVDA', oppSide, 'F1_MEGA_HEDGE', 25_000),
                  ]
                : [
                    makeOrder('NVDA', dirSide, 'F1_DIR_SEMI', 25_000),
                    makeOrder('AAPL', oppSide, 'F1_MEGA_HEDGE', 25_000),
                    makeOrder('MSFT', oppSide, 'F1_MEGA_HEDGE', 25_000),
                  ]
          const decisionsBySymbol = Object.fromEntries(orders.map((o) => [o.symbol, makeDecision(true)]))
          const res = applyV59BasketHedgePolicy({
            orders,
            decisionsBySymbol,
            mode,
            equityUsd,
            minOrderNotionalUsd: 3_000,
            ...(passReconciledFills ? { reconciledFills: new Set<string>() } : {}),
          })
          // Independent oracle: for hedge-preserving modes, invalid F1 hedges MUST NEVER be admitted
          if (mode !== 'INDEPENDENT_PER_LEG') {
            expect(res.admittedOrders).toEqual([])
            for (const o of orders) {
              expect(res.droppedReasons[o.symbol]).toBe('VETO_INVALID_HEDGE')
            }
          }
        },
      ),
    )
  })

  test('regression: applyV59BasketHedgePolicy vetoes same-side, same-symbol, and duplicate F1 hedges even without reconciledFills', () => {
    const sameSide = applyV59BasketHedgePolicy({
      orders: [makeOrder('NVDA', 'LONG', 'F1_DIR_SEMI', 25_000), makeOrder('AAPL', 'LONG', 'F1_MEGA_HEDGE', 25_000)],
      decisionsBySymbol: { NVDA: makeDecision(true), AAPL: makeDecision(true) },
      mode: 'STRICT_HEDGE_PRESERVING',
    })
    expect(sameSide.admittedOrders).toEqual([])
    expect(sameSide.droppedReasons['NVDA']).toBe('VETO_INVALID_HEDGE')
    expect(sameSide.droppedReasons['AAPL']).toBe('VETO_INVALID_HEDGE')

    const dupHedge = applyV59BasketHedgePolicy({
      orders: [
        makeOrder('NVDA', 'LONG', 'F1_DIR_SEMI', 25_000),
        makeOrder('AAPL', 'SHORT', 'F1_MEGA_HEDGE', 25_000),
        makeOrder('MSFT', 'SHORT', 'F1_MEGA_HEDGE', 25_000),
      ],
      decisionsBySymbol: { NVDA: makeDecision(true), AAPL: makeDecision(true), MSFT: makeDecision(true) },
      mode: 'NET_CAPPED_HEDGE_PRESERVING',
      equityUsd: 100_000,
    })
    expect(dupHedge.admittedOrders).toEqual([])
    expect(dupHedge.droppedReasons['AAPL']).toBe('VETO_INVALID_HEDGE')
  })

  test('property: executionMandateAllocationCapitalMicros never throws on adversarial signedTargetWeights and returns bounded non-negative capital', () => {
    const adversarialWeightArb = fc.oneof(
      fc.constant(Number.NaN),
      fc.constant(Number.POSITIVE_INFINITY),
      fc.constant(Number.NEGATIVE_INFINITY),
      fc.constant(1e25),
      fc.constant(-1e25),
      fc.double({ min: -2, max: 2, noNaN: true, noDefaultInfinity: true }),
    )
    checkProperty(
      'mandate-allocation-signed-weights-safe',
      fc.property(adversarialWeightArb, adversarialWeightArb, (w1, w2) => {
        const facts = baseMandateFacts({
          signedTargetWeights: { NVDA: w1, AAPL: w2 },
        })
        // Must NEVER throw an uncaught RangeError/TypeError
        const res = executionMandateAllocationCapitalMicros(facts)
        if (!Number.isFinite(w1) || !Number.isFinite(w2) || Math.abs(w1) > 1e10 || Math.abs(w2) > 1e10) {
          // Non-finite or absurd values should fail cleanly rather than throw or succeed with nonsense
          if (Result.isSuccess(res)) {
            expect(res.success >= 0n).toBe(true)
          } else {
            expect(res.failure._tag).toBe('InvalidTargetWeight')
          }
        } else if (Result.isSuccess(res)) {
          expect(res.success >= 0n).toBe(true)
          expect(res.success <= facts.accountEquityMicros).toBe(true)
        }
      }),
    )
  })

  test('regression: executionMandateAllocationCapitalMicros returns InvalidTargetWeight instead of throwing RangeError for NaN/Infinity signedTargetWeights', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const res = executionMandateAllocationCapitalMicros(
        baseMandateFacts({ signedTargetWeights: { NVDA: bad, AAPL: -0.2 } }),
      )
      expect(Result.isFailure(res)).toBe(true)
      if (Result.isFailure(res)) {
        expect(res.failure._tag).toBe('InvalidTargetWeight')
      }
    }
  })

  test('property: xenonEntryWindow and originatingXenonDecisionMinute stay monotonic and respect session close across regular (390m) and early-close (210m) sessions', () => {
    const protocol = { schemaVersion: 'bayn.jev.protocol.v59' } as unknown as Parameters<typeof xenonEntryWindow>[1]
    checkProperty(
      'xenon-entry-window-session-bounds',
      fc.property(fc.constantFrom(210, 390), fc.integer({ min: 0, max: 400 }), (totalMinutes, minute) => {
        const openMs = Date.parse('2026-12-23T14:30:00.000Z')
        const closeMs = openMs + totalMinutes * 60_000
        const session = {
          date: '2026-12-23',
          openAt: new Date(openMs).toISOString(),
          closeAt: new Date(closeMs).toISOString(),
        } as unknown as Parameters<typeof xenonEntryWindow>[0]
        const rangeEndAt = new Date(openMs + (minute + 1) * 60_000).toISOString()
        const win = xenonEntryWindow(session, protocol, rangeEndAt)
        const origin = originatingXenonDecisionMinute(minute, 2, protocol, totalMinutes)
        if (origin === null) {
          expect(win).toBeNull()
        } else {
          expect(win).not.toBeNull()
          expect(win!.startAt <= win!.endAt).toBe(true)
          expect(win!.endAt <= win!.lastRangeEndAt).toBe(true)
          expect(win!.lastRangeEndAt <= session.closeAt).toBe(true)
          expect(minute - origin).toBeLessThanOrEqual(2)
          expect(minute - origin).toBeGreaterThanOrEqual(0)
        }
        // Check grace anti-chase consistency within window
        if (origin !== null && minute > origin) {
          const antiChase = evaluateXenonGraceAntiChaseGuard({
            side: 'LONG',
            minute,
            originatingMinute: origin,
            originatingBarCloseMicros: 100_000_000n,
            referencePriceMicros: 100_000_000n,
          })
          expect(antiChase.admitted).toBe(true)
          expect(antiChase.isGraceContinuation).toBe(true)
        }
      }),
    )
  })
})
