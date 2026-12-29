import { describe, expect, test } from 'bun:test'
import fc from 'fast-check'

import { isRollingXenonMinute, rollingXenonSchedule } from '../strategy/xenon-intraday-core/policy'
import {
  planXenonProtectiveBracket,
  usdToNotionalMicros,
  type XenonOrderTag,
  type XenonPlannedEnterOrder,
} from '../strategy/xenon-intraday-core/signals'
import { checkProperty } from '../testing/property-test-support'
import { applyV59BasketHedgePolicy, type V59XenonFilterDecision } from './v59-xenon-jev-questions'
import { evaluateXenonGraceAntiChaseGuard } from './xenon-orders'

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

const makeFilterDecision = (
  admitted: boolean,
  compositeQualityMicros = 800_000n,
): Pick<V59XenonFilterDecision, 'admitted' | 'rejectionReason' | 'compositeQualityMicros'> => ({
  admitted,
  rejectionReason: admitted ? null : 'RED_FLAG_VETO',
  compositeQualityMicros,
})

describe('v59 Xenon basket, grace, and rolling-schedule properties', () => {
  test('F1 rejects a hedge on the same side as the directional leg', () => {
    const result = applyV59BasketHedgePolicy({
      orders: [makeOrder('NVDA', 'LONG', 'F1_DIR_SEMI', 25_000), makeOrder('AAPL', 'LONG', 'F1_MEGA_HEDGE', 25_000)],
      decisionsBySymbol: { NVDA: makeFilterDecision(true), AAPL: makeFilterDecision(true) },
      reconciledFills: new Set(),
    })
    expect(result.admittedOrders).toEqual([])
  })

  test('an existing F3 leg occupies its pair even if a higher-ranked replacement is available', () => {
    const orders = [
      makeOrder('NVDA', 'LONG', 'F3_W1A_L', 20_000),
      makeOrder('AVGO', 'LONG', 'F3_W1A_L', 20_000),
      makeOrder('MSFT', 'SHORT', 'F3_W1A_S', 20_000),
    ]
    const input = {
      orders,
      decisionsBySymbol: { AVGO: makeFilterDecision(true, 1_000_000n), MSFT: makeFilterDecision(true) },
      reconciledFills: new Set(['NVDA']),
    }
    const result = applyV59BasketHedgePolicy(input)
    expect(result.admittedOrders.map((order) => order.symbol)).toEqual(['NVDA', 'MSFT'])
    expect(result.droppedReasons).toEqual({ AVGO: 'VETO_UNPAIRED_F3_EXCESS_LONG' })

    const twoPairs = applyV59BasketHedgePolicy({
      ...input,
      orders: [...orders, makeOrder('GOOGL', 'SHORT', 'F3_W1A_S', 20_000)],
      decisionsBySymbol: { ...input.decisionsBySymbol, GOOGL: makeFilterDecision(true, 900_000n) },
    })
    expect(twoPairs.admittedOrders.map((order) => order.symbol)).toEqual(['NVDA', 'GOOGL', 'AVGO', 'MSFT'])
  })

  test('F1 preserves an already-filled hedge instead of dropping it on minimum scaled notional', () => {
    const result = applyV59BasketHedgePolicy({
      orders: [
        makeOrder('NVDA', 'LONG', 'F1_DIR_SEMI', 36_000),
        makeOrder('AMD', 'LONG', 'F1_DIR_SEMI', 36_000),
        makeOrder('SMH', 'LONG', 'F1_DIR_ETF', 45_000),
        makeOrder('AAPL', 'SHORT', 'F1_MEGA_HEDGE', 4_000),
      ],
      decisionsBySymbol: {
        NVDA: makeFilterDecision(true, 850_000n),
        AMD: makeFilterDecision(false),
        SMH: makeFilterDecision(false),
      },
      reconciledFills: new Set(['AAPL']),
      equityUsd: 100_000,
      minOrderNotionalUsd: 3_000,
      mode: 'STRICT_HEDGE_PRESERVING',
    })
    expect(result.admittedOrders.map((order) => order.symbol)).toEqual(['AAPL', 'NVDA'])
    expect(result.admittedOrders.find((order) => order.symbol === 'AAPL')?.notionalMicros).toBe(
      usdToNotionalMicros(4_000),
    )
    expect(result.droppedReasons['AAPL']).toBeUndefined()
  })

  test('property: applyV59BasketHedgePolicy never emits an orphan F1 hedge and caps unhedged F1 notional at 50% equity', () => {
    checkProperty(
      'xenon-basket-f1-hedge-and-cap',
      fc.property(
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.integer({ min: 50_000, max: 250_000 }),
        (admitSemi1, admitSemi2, admitEtf, admitHedge, equityUsd) => {
          const orders = [
            makeOrder('NVDA', 'LONG', 'F1_DIR_SEMI', 25_000),
            makeOrder('AMD', 'LONG', 'F1_DIR_SEMI', 25_000),
            makeOrder('SMH', 'LONG', 'F1_DIR_ETF', 35_000),
            makeOrder('AAPL', 'SHORT', 'F1_MEGA_HEDGE', 25_000),
          ]
          const decisionsBySymbol = {
            NVDA: makeFilterDecision(admitSemi1, 860_000n),
            AMD: makeFilterDecision(admitSemi2, 820_000n),
            SMH: makeFilterDecision(admitEtf, 790_000n),
            AAPL: makeFilterDecision(admitHedge, 810_000n),
          }
          const strictResult = applyV59BasketHedgePolicy({
            orders,
            decisionsBySymbol,
            equityUsd,
            minOrderNotionalUsd: 3_000,
            mode: 'STRICT_HEDGE_PRESERVING',
          })
          const strictDirs = strictResult.admittedOrders.filter((o) => o.tag.startsWith('F1_DIR_'))
          const strictHedges = strictResult.admittedOrders.filter((o) => o.tag === 'F1_MEGA_HEDGE')
          if (strictDirs.length === 0) {
            expect(strictHedges).toHaveLength(0)
          }
          if (strictHedges.length === 0) {
            expect(strictDirs).toHaveLength(0)
          }

          const netCappedResult = applyV59BasketHedgePolicy({
            orders,
            decisionsBySymbol,
            equityUsd,
            minOrderNotionalUsd: 3_000,
            mode: 'NET_CAPPED_HEDGE_PRESERVING',
          })
          const netCappedDirs = netCappedResult.admittedOrders.filter((o) => o.tag.startsWith('F1_DIR_'))
          const netCappedHedges = netCappedResult.admittedOrders.filter((o) => o.tag === 'F1_MEGA_HEDGE')
          if (netCappedDirs.length === 0) {
            expect(netCappedHedges).toHaveLength(0)
          }
          if (netCappedHedges.length === 0 && netCappedDirs.length > 0) {
            const totalDir = netCappedDirs.reduce((sum, o) => sum + o.notionalUsd, 0)
            const totalDirMicros = netCappedDirs.reduce((sum, o) => sum + o.notionalMicros, 0n)
            const equityMicros = usdToNotionalMicros(equityUsd)
            expect(totalDirMicros * 2n <= equityMicros).toBe(true)
            expect(totalDir).toBeLessThanOrEqual(equityUsd * 0.5)
          }
        },
      ),
    )
  })

  test('property: applyV59BasketHedgePolicy enforces exact F3_W1A long/short pair balance', () => {
    checkProperty(
      'xenon-basket-f3-pair-balance',
      fc.property(fc.boolean(), fc.boolean(), fc.boolean(), fc.boolean(), (l1, l2, s1, s2) => {
        const orders = [
          makeOrder('NVDA', 'LONG', 'F3_W1A_L', 20_000),
          makeOrder('AVGO', 'LONG', 'F3_W1A_L', 20_000),
          makeOrder('META', 'SHORT', 'F3_W1A_S', 20_000),
          makeOrder('MSFT', 'SHORT', 'F3_W1A_S', 20_000),
        ]
        const decisionsBySymbol = {
          NVDA: makeFilterDecision(l1, 860_000n),
          AVGO: makeFilterDecision(l2, 810_000n),
          META: makeFilterDecision(s1, 850_000n),
          MSFT: makeFilterDecision(s2, 800_000n),
        }
        const result = applyV59BasketHedgePolicy({
          orders,
          decisionsBySymbol,
          equityUsd: 100_000,
          minOrderNotionalUsd: 3_000,
        })
        const longs = result.admittedOrders.filter((o) => o.tag === 'F3_W1A_L')
        const shorts = result.admittedOrders.filter((o) => o.tag === 'F3_W1A_S')
        expect(longs.length).toBe(shorts.length)
        const expectedPairs = Math.min([l1, l2].filter(Boolean).length, [s1, s2].filter(Boolean).length)
        expect(longs.length).toBe(expectedPairs)
      }),
    )
  })

  test('property: evaluateXenonGraceAntiChaseGuard always admits favorable moves and enforces exact drift boundary', () => {
    checkProperty(
      'xenon-grace-anti-chase-drift-boundary',
      fc.property(
        fc.constantFrom<'LONG' | 'SHORT'>('LONG', 'SHORT'),
        fc.bigInt({ min: 1_000_000n, max: 500_000_000n }),
        fc.bigInt({ min: 1_000_000n, max: 500_000_000n }),
        fc.integer({ min: 1, max: 100 }),
        (side, origMicros, curMicros, maxDriftBps) => {
          const result = evaluateXenonGraceAntiChaseGuard({
            side,
            originatingMinute: 1,
            minute: 2,
            originatingBarCloseMicros: origMicros,
            referencePriceMicros: curMicros,
            maxDriftBps,
          })
          const adverse =
            side === 'LONG'
              ? curMicros > origMicros
                ? curMicros - origMicros
                : 0n
              : origMicros > curMicros
                ? origMicros - curMicros
                : 0n
          expect(result.admitted).toBe(adverse * 10_000n <= origMicros * BigInt(maxDriftBps))
          if (adverse === 0n) expect(result.admitted).toBe(true)
        },
      ),
    )
  })

  test('property: applyV59BasketHedgePolicy enforces SINGLE_LEG_PER_WINDOW invariants for P2_MID baskets', () => {
    const p2Symbols = ['NVDA', 'SMH', 'QQQ'] as const
    checkProperty(
      'xenon-basket-p2-single-leg-concentration',
      fc.property(
        fc.array(fc.constantFrom<'ADMIT' | 'REJECT' | 'MISSING'>('ADMIT', 'REJECT', 'MISSING'), {
          minLength: 3,
          maxLength: 3,
        }),
        fc.array(fc.boolean(), { minLength: 3, maxLength: 3 }),
        (states, filledFlags) => {
          const orders = [
            makeOrder('NVDA', 'LONG', 'P2_MID_SEMI', 26_000),
            makeOrder('SMH', 'LONG', 'P2_MID_SEMI', 26_000),
            makeOrder('QQQ', 'LONG', 'P2_MID_ETF', 32_000),
          ]
          const decisionsBySymbol: Record<string, ReturnType<typeof makeFilterDecision>> = {}
          const reconciledFills = new Set<string>()
          p2Symbols.forEach((sym, idx) => {
            if (filledFlags[idx]) reconciledFills.add(sym)
            if (states[idx] === 'ADMIT') decisionsBySymbol[sym] = makeFilterDecision(true)
            else if (states[idx] === 'REJECT') decisionsBySymbol[sym] = makeFilterDecision(false)
          })
          const result = applyV59BasketHedgePolicy({
            orders,
            decisionsBySymbol,
            reconciledFills,
            p2ConcentrationPolicy: 'SINGLE_LEG_PER_WINDOW',
          })
          const admittedSet = new Set(result.admittedOrders.map((o) => o.symbol))
          // Every filled leg is preserved fail-closed
          for (const sym of reconciledFills) {
            expect(admittedSet.has(sym)).toBe(true)
          }
          // Never admit a rejected or missing unfilled leg
          p2Symbols.forEach((sym, idx) => {
            if (!reconciledFills.has(sym) && states[idx] !== 'ADMIT') {
              expect(admittedSet.has(sym)).toBe(false)
            }
          })
          if (reconciledFills.size > 0) {
            expect(admittedSet).toEqual(reconciledFills)
            p2Symbols.forEach((sym, idx) => {
              if (!reconciledFills.has(sym) && states[idx] === 'ADMIT') {
                expect(result.droppedReasons[sym]).toBe('VETO_UNHEDGED_P2_CONCENTRATION')
              }
            })
          } else {
            const firstAdmitted = p2Symbols.find((_, idx) => states[idx] === 'ADMIT')
            expect(result.admittedOrders.map((o) => o.symbol)).toEqual(
              firstAdmitted === undefined ? [] : [firstAdmitted],
            )
            p2Symbols.forEach((sym, idx) => {
              if (states[idx] === 'ADMIT' && sym !== firstAdmitted) {
                expect(result.droppedReasons[sym]).toBe('VETO_UNHEDGED_P2_CONCENTRATION')
              }
            })
          }
        },
      ),
    )
  })

  test('property: isRollingXenonMinute honors flatten margin across all regular and early-close session lengths', () => {
    checkProperty(
      'xenon-rolling-minute-flatten-margin',
      fc.property(fc.integer({ min: 0, max: 400 }), fc.constantFrom(210, 240, 300, 390), (minute, totalMinutes) => {
        const admitted = isRollingXenonMinute(minute, totalMinutes)
        if (admitted) {
          expect(minute).toBeGreaterThanOrEqual(rollingXenonSchedule.firstMinute)
          expect(minute % rollingXenonSchedule.intervalMinutes).toBe(0)
          expect(minute + rollingXenonSchedule.minimumMinutesBeforeFlatten).toBeLessThan(totalMinutes - 5)
          expect(minute).toBeLessThan(329)
        }
      }),
    )
  })

  test('property: plannedF1DirNotionalMicros bounds F1 hedge scaling even when directional legs are omitted from orders', () => {
    checkProperty(
      'xenon-basket-f1-planned-dir-scaling-bound',
      fc.property(
        fc.integer({ min: 5_000, max: 40_000 }),
        fc.integer({ min: 5_000, max: 40_000 }),
        fc.integer({ min: 5_000, max: 40_000 }),
        fc.integer({ min: 5_000, max: 40_000 }),
        (filledDirUsd, omittedDir1Usd, omittedDir2Usd, hedgeUsd) => {
          const filledDir = makeOrder('NVDA', 'LONG', 'F1_DIR_SEMI', filledDirUsd)
          const hedge = makeOrder('AAPL', 'SHORT', 'F1_MEGA_HEDGE', hedgeUsd)
          const plannedTotalMicros =
            usdToNotionalMicros(filledDirUsd) +
            usdToNotionalMicros(omittedDir1Usd) +
            usdToNotionalMicros(omittedDir2Usd)
          const res = applyV59BasketHedgePolicy({
            orders: [filledDir, hedge],
            decisionsBySymbol: { AAPL: makeFilterDecision(true) },
            reconciledFills: new Set(['NVDA']),
            plannedF1DirNotionalMicros: plannedTotalMicros,
            equityUsd: 100_000,
            minOrderNotionalUsd: 3_000,
            mode: 'STRICT_HEDGE_PRESERVING',
          })
          const admittedHedge = res.admittedOrders.find((o) => o.tag === 'F1_MEGA_HEDGE')
          if (admittedHedge !== undefined) {
            const expectedExact = (hedge.notionalMicros * filledDir.notionalMicros) / plannedTotalMicros
            // Half-to-even rounding to cents adds at most 1 cent (10_000n micros).
            expect(admittedHedge.notionalMicros <= expectedExact + 10_000n).toBe(true)
            expect(admittedHedge.notionalMicros < hedge.notionalMicros).toBe(true)
          } else {
            expect(res.admittedOrders).toEqual([])
          }
        },
      ),
    )
  })
})
