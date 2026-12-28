import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'
import fc from 'fast-check'

import {
  CENT_MICROS,
  planXenonProtectiveBracket,
  usdToNotionalMicros,
  type XenonHistorySnapshot,
  type XenonPlannedEnterOrder,
} from '../strategy/xenon-intraday-core/signals'
import { checkProperty } from '../testing/property-test-support'
import { allocateXenonMarginalBasket, defaultXenonMarginalAllocationPolicy } from './xenon-allocation'

const makeOrder = (symbol: string, side: 'LONG' | 'SHORT', notionalUsd: number): XenonPlannedEnterOrder => ({
  action: 'ENTER',
  symbol,
  side,
  tag: symbol === 'QQQ' ? 'P2_MID_ETF' : 'P2_MID_SEMI',
  notionalUsd,
  notionalMicros: usdToNotionalMicros(notionalUsd),
  stopPrice: side === 'LONG' ? 98.5 : 101.5,
  maxHoldMinutes: 149,
  bracketMicros: planXenonProtectiveBracket({
    symbol,
    side,
    refPriceMicros: 100_000_000n,
    stopBps: 150,
    stopLimitSlippageBps: 20,
    entryLimitSlippageBps: 10,
  })!,
})

const emptyHistory: XenonHistorySnapshot = { histCloses: [], histRanges: [], histDvols: [], lastSymbols: [] }

describe('xenon-allocation properties', () => {
  test('property: exact BigInt cash, 1.5x short collateral, TOB, risk, and cent-quantization invariants never overshoot', () => {
    checkProperty(
      'xenon-allocation-exact-caps',
      fc.property(
        fc.integer({ min: 20_000, max: 200_000 }),
        fc.integer({ min: 0, max: 200_000 }),
        fc.integer({ min: 0, max: 5_000 }),
        fc.constantFrom<'LONG' | 'SHORT'>('LONG', 'SHORT'),
        fc.integer({ min: 0, max: 50_000 }),
        fc.integer({ min: 0, max: 50_000 }),
        fc.integer({ min: 0, max: 80_000 }),
        (equityUsd, cashUsd, riskUsd, side, tobNvda, tobSmh, tobQqq) => {
          const equityMicros = BigInt(equityUsd) * 1_000_000n
          const availableCashMicros = BigInt(cashUsd) * 1_000_000n
          const remainingOpenRiskMicros = BigInt(riskUsd) * 1_000_000n
          const tobMap = {
            NVDA: BigInt(tobNvda) * 1_000_000n,
            SMH: BigInt(tobSmh) * 1_000_000n,
            QQQ: BigInt(tobQqq) * 1_000_000n,
          }
          const orders = [
            makeOrder('NVDA', side, 36_000),
            makeOrder('SMH', side, 36_000),
            makeOrder('QQQ', side, 45_000),
          ]
          const r1 = Result.getOrThrow(
            allocateXenonMarginalBasket({
              orders,
              equityMicros,
              availableCashMicros,
              remainingOpenRiskMicros,
              history: emptyHistory,
              tobDepthMicrosBySymbol: tobMap,
            }),
          )
          const r2 = Result.getOrThrow(
            allocateXenonMarginalBasket({
              orders,
              equityMicros,
              availableCashMicros,
              remainingOpenRiskMicros,
              history: emptyHistory,
              tobDepthMicrosBySymbol: tobMap,
            }),
          )
          expect(r1.decisionHash).toBe(r2.decisionHash)
          const reserveLimit =
            ((availableCashMicros * BigInt(10_000 - defaultXenonMarginalAllocationPolicy.cashReserveBps)) /
              10_000n /
              CENT_MICROS) *
            CENT_MICROS
          let cashUsed = 0n
          let riskUsed = 0n
          for (const ord of r1.allocatedOrders) {
            expect(ord.notionalMicros % CENT_MICROS).toBe(0n)
            expect(ord.notionalMicros).toBeGreaterThanOrEqual(
              BigInt(defaultXenonMarginalAllocationPolicy.minOrderNotionalMicros),
            )
            expect(ord.notionalMicros).toBeLessThanOrEqual(tobMap[ord.symbol as keyof typeof tobMap])
            cashUsed += ord.side === 'SHORT' ? (ord.notionalMicros * 3n + 1n) / 2n : ord.notionalMicros
            riskUsed += (ord.notionalMicros * BigInt(ord.bracketMicros.stopDistanceBps) + 9_999n) / 10_000n
          }
          expect(cashUsed).toBeLessThanOrEqual(reserveLimit)
          expect(riskUsed).toBeLessThanOrEqual(remainingOpenRiskMicros)
        },
      ),
    )
  })
})
